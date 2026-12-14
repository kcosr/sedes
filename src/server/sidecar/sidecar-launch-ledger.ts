import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { sidecarServiceScopeSchema } from "../../internal/sidecar-protocol/service-management-v1.js";
import { prepareDarwinSidecarLaunchHelper } from "./sidecar-darwin-platform.js";
import { sidecarProcessOwnership, type SidecarProcessIdentity, type SidecarTargetLifetime } from "./sidecar-process-ownership.js";

export const sidecarLaunchOwnerSchema = z.strictObject({
  scope: sidecarServiceScopeSchema,
  serviceIncarnation: z.string().min(1).max(160),
  process: z.custom<SidecarProcessIdentity>(sidecarProcessOwnership.validProcess),
  lifetime: z.custom<SidecarTargetLifetime>(sidecarProcessOwnership.validLifetime),
}).refine(owner => sidecarProcessOwnership.lifetimeMatchesProcess(owner.lifetime, owner.process));
export type SidecarLaunchOwner = z.infer<typeof sidecarLaunchOwnerSchema>;

export interface SidecarLaunchIntent {
  /** Only the designated managed worker receives its own nested ledger. */
  readonly workerLedger?: string;
  /** Call synchronously after spawn, before libuv can reap the child. */
  recordSpawn(pid: number): Promise<void>;
  /** Only after no spawn, or after verified shutdown and reaping. */
  complete(): Promise<void>;
}

export interface SidecarLaunchRecorder {
  readonly serviceDirectory: string;
  readonly owner: SidecarLaunchOwner;
  armOwnedProcess(options?: { readonly managedWorker?: boolean }): Promise<SidecarLaunchIntent>;
  markUnsupported(kind: string): Promise<void>;
  /** Final fence after admission and all resource participants have stopped. */
  finish(): Promise<void>;
}

export interface SidecarWorkerLaunchRecorder {
  armOwnedProcess(): { recordSpawn(pid: number): void; complete(): void };
}

type Launch = {
  readonly id: string;
  readonly kind: "worker" | "group";
} & ({ readonly state: "armed" } | {
  readonly state: "identified";
  readonly process: SidecarProcessIdentity;
  readonly groupId: number;
  readonly sessionId: number | null;
});

interface Inventory {
  readonly launches: readonly Launch[];
  readonly unsupported: readonly string[];
}

type Ownership = Pick<typeof sidecarProcessOwnership, "validProcess" | "processMatches" | "readGroupLeaderStart" | "readTargetLifetime" | "lifetimeMatchesProcess">;

/** Also serialized into the SSH management carrier. Reads evidence but never publishes retirement. */
export function createSidecarLaunchProof(files: typeof fs, paths: typeof path, hash: typeof createHash, ownership: Ownership) {
  const invalid = () => new Error("sidecar_service_launch_evidence_invalid");
  const failed = () => new Error("sidecar_service_inspection_failed");
  const hasCode = (error: unknown, code: string) => typeof error === "object" && error !== null && "code" in error && error.code === code;
  const directory = (serviceDirectory: string, incarnation: string) =>
    paths.join(serviceDirectory, "launch-" + hash("sha256").update(incarnation).digest("hex"));
  // Canonical order is independent of JSON property order in a descriptor or Codex lock.
  const lifetimeKey = (v: SidecarTargetLifetime) => [v.bootId, v.pidNamespace, v.namespaceInitStartTime, v.boottimeOffset.seconds, v.boottimeOffset.nanoseconds];
  const ownerBytes = (owner: SidecarLaunchOwner) => JSON.stringify({
    version: 2, scope: [owner.scope.installationId, owner.scope.tenantId, owner.scope.principalId, owner.scope.executionEnvironmentId],
    incarnation: owner.serviceIncarnation, process: [owner.process.pid, owner.process.startTime, owner.process.bootId, owner.process.pidNamespace],
    lifetime: lifetimeKey(owner.lifetime),
  });
  const retirementBytes = (owner: SidecarLaunchOwner) => JSON.stringify({ version: 2, retiredOwner: JSON.parse(ownerBytes(owner)) });
  const privateDirectory = async (name: string) => {
    const m = await files.lstat(name);
    if (!m.isDirectory() || m.uid !== process.getuid?.() || (m.mode & 0o777) !== 0o700) throw invalid();
  };
  const read = async (name: string, limit = 8192) => {
    const handle = await files.open(name, files.constants.O_RDONLY | files.constants.O_NOFOLLOW | files.constants.O_NONBLOCK);
    try {
      const m = await handle.stat({ bigint: true });
      if (!m.isFile() || m.uid !== BigInt(process.getuid!()) || m.nlink !== 1n || (m.mode & 0o777n) !== 0o600n || m.size < 1n || m.size > BigInt(limit)) throw invalid();
      const buffer = Buffer.alloc(Number(m.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (length !== Number(m.size) || after.ctimeNs !== m.ctimeNs || after.mtimeNs !== m.mtimeNs) throw invalid();
      return buffer.toString("utf8", 0, length);
    } finally { await handle.close(); }
  };
  // One atomic inventory per writer. Removing any subset of its records,
  // mixing worker generations or copying it to another owner invalidates it.
  const filename = (worker: string | null) => worker === null ? "launches.json" : "worker-" + worker + ".json";
  const inventoryBytes = (owner: SidecarLaunchOwner, worker: string | null, inventory: Inventory) => {
    const payload = JSON.stringify({ owner: ownerBytes(owner), worker, launches: inventory.launches, unsupported: inventory.unsupported });
    const bytes = JSON.stringify({ digest: hash("sha256").update(payload).digest("hex"), payload });
    if (Buffer.byteLength(bytes) > 512 * 1024) throw invalid();
    return bytes;
  };
  const parse = (bytes: string) => {
    try { return JSON.parse(bytes); } catch { throw invalid(); }
  };
  const readInventory = async (dir: string, owner: SidecarLaunchOwner, worker: string | null): Promise<Inventory> => {
    let bytes;
    try { bytes = await read(paths.join(dir, filename(worker)), 512 * 1024); }
    catch (error) { if (hasCode(error, "ENOENT")) throw invalid(); throw error; }
    const envelope = parse(bytes);
    if (typeof envelope?.payload !== "string") throw invalid();
    const value = parse(envelope.payload);
    if (!Array.isArray(value?.launches) || !Array.isArray(value.unsupported) ||
        inventoryBytes(owner, worker, value) !== bytes || (worker && value.unsupported.length)) throw invalid();
    for (const kind of value.unsupported) if (typeof kind !== "string" || !/^[a-zA-Z0-9_.:-]{1,120}$/u.test(kind)) throw invalid();
    const ids = new Set<string>();
    for (const r of value.launches) {
      if (typeof r?.id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(r.id) || ids.has(r.id) ||
          (r.kind !== "group" && (worker !== null || r.kind !== "worker"))) throw invalid();
      ids.add(r.id);
      const fields = Object.keys(r).sort().join(",");
      if (r.state === "armed" && fields === "id,kind,state") continue;
      if (r.state !== "identified" || fields !== "groupId,id,kind,process,sessionId,state" ||
          !ownership.validProcess(r.process) || !ownership.lifetimeMatchesProcess(owner.lifetime, r.process) ||
          r.process.pid <= 1 || r.process.pid > 2147483647 || r.process.pid === owner.process.pid ||
          (r.sessionId !== r.process.pid && !(process.platform === "darwin" && r.sessionId === null)) || r.groupId !== r.process.pid ||
          (process.platform === "linux" && (!/^(?:0|[1-9]\d{0,19})$/u.test(r.process.startTime) ||
            BigInt(r.process.startTime) < BigInt(owner.process.startTime)))) throw invalid();
    }
    return { launches: value.launches, unsupported: value.unsupported };
  };
  // No process enumeration, and no signal authority in the crash inspector.
  // A private session reserves its leader PID while any group member remains.
  // A positive replacement identity therefore proves the old group is gone.
  const assertGroupGone = async (identity: SidecarProcessIdentity) => {
    if (identity.pid <= 1 || identity.pid > 2147483647) throw invalid();
    try { process.kill(-identity.pid, 0); }
    catch (error) {
      if (hasCode(error, "ESRCH")) return;
      // A replacement group can be owned by root. EPERM alone proves
      // nothing, but readable start ticks can still prove positive reuse.
      if (!hasCode(error, "EPERM")) throw failed();
    }
    const start = await ownership.readGroupLeaderStart(identity.pid);
    if (start !== undefined) {
      if (start !== identity.startTime) return;
      throw new Error("sidecar_service_live_child");
    }
    // A leaderless group might be the original or a later occupant. Either
    // way an id by itself cannot authorize a signal or a replacement.
    throw new Error("sidecar_service_containment_unproven");
  };
  const inspect = async (dir: string, owner: SidecarLaunchOwner, worker: string | null) => {
    const inventory = await readInventory(dir, owner, worker);
    if (inventory.unsupported.length) throw new Error("sidecar_service_unsupported_launch_kind");
    for (const launch of inventory.launches) {
      if (launch.state === "armed") throw new Error("sidecar_service_launch_identity_unrecorded");
      await assertGroupGone(launch.process);
    }
    return inventory;
  };
  const assertRetired = async (serviceDirectory: string, owner: SidecarLaunchOwner) => {
    try {
      if (process.platform !== "linux" && process.platform !== "darwin") throw new Error("sidecar_service_orphan_cleanup_unproven");
      const current = await ownership.readTargetLifetime();
      if (JSON.stringify(lifetimeKey(current)) !== JSON.stringify(lifetimeKey(owner.lifetime))) throw failed();
      if (!ownership.validProcess(owner.process) || !ownership.lifetimeMatchesProcess(current, owner.process)) throw invalid();
      if (await ownership.processMatches(owner.process)) throw new Error("sidecar_service_owner_unreachable");
      const dir = directory(serviceDirectory, owner.serviceIncarnation);
      try { await privateDirectory(dir); }
      catch (error) { if (hasCode(error, "ENOENT")) throw new Error("sidecar_service_orphan_cleanup_unproven"); throw error; }
      // Inspect writers before the inventories they can still mutate. The
      // inner worker shares its outer supervisor's private group.
      const inventory = await inspect(dir, owner, null);
      const expected = new Set(["launches.json", "maintenance.json", "retired.json"]);
      for (const launch of inventory.launches) {
        if (launch.kind !== "worker") continue;
        expected.add(filename(launch.id));
        await inspect(dir, owner, launch.id);
      }
      const entries = await files.readdir(dir);
      for (const name of entries) {
        if (expected.has(name) || /^codex-claim-[a-f0-9-]{36}\.json$/u.test(name) || /^\.[a-f0-9-]{36}$/u.test(name)) continue;
        // Completion removes a verified worker from the root inventory
        // before unlinking its nested record. A crash between those writes
        // leaves the same obligation to prove every CLI group has ended.
        const worker = /^worker-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.json$/u.exec(name)?.[1];
        if (!worker || inventory.launches.some(row => row.id === worker)) throw invalid();
        await inspect(dir, owner, worker);
      }
      if (entries.includes("retired.json") && await read(paths.join(dir, "retired.json")) !== retirementBytes(owner)) throw invalid();
      const maintenance = parse(await read(paths.join(dir, "maintenance.json")));
      if (maintenance?.owner !== ownerBytes(owner)) throw invalid();
      if (process.platform === "linux" && maintenance.kind === "procfs" && Object.keys(maintenance).length === 2) return;
      if (process.platform !== "darwin" || maintenance.kind !== "inherited_group" ||
          Object.keys(maintenance).length !== 3 || maintenance.privateGroup !== owner.process.pid) {
        throw new Error("sidecar_service_containment_unproven");
      }
      await assertGroupGone(owner.process);
    } catch (error) {
      if (error instanceof Error && /^sidecar_service_(?:launch_evidence_invalid|owner_unreachable|orphan_cleanup_unproven|unsupported_launch_kind|launch_identity_unrecorded|live_child|containment_unproven|inspection_failed)$/u.test(error.message)) throw error;
      throw failed();
    }
  };
  return { directory, ownerBytes, retirementBytes, privateDirectory, read, filename, inventoryBytes, readInventory, inspect, assertGroupGone, assertRetired };
}

const proof = createSidecarLaunchProof(fs, path, createHash, sidecarProcessOwnership);
export const sidecarLaunchLedgerDirectory = proof.directory;
export const assertSidecarLaunchesRetired = proof.assertRetired;

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function publish(directory: string, name: string, bytes: string): Promise<void> {
  const temporary = path.join(directory, "." + randomUUID());
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temporary, path.join(directory, name));
    await syncDirectory(directory);
  } finally { await fs.rm(temporary, { force: true }); }
}

/** Sample while JS still owns the direct child and libuv cannot reap or reuse its PID. */
function processFacts(pid: number, darwinHelper: string | undefined) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) throw new Error("sidecar_service_inspection_failed");
  if (darwinHelper) {
    const row = execFileSync(darwinHelper, [String(pid)], {
      encoding: "utf8", timeout: 5000, maxBuffer: 4096, env: { LC_ALL: "C" },
    }).trim();
    const match = /^(\d+) (\d+) ([01]) ([01]) (\d{7,26})$/u.exec(row);
    if (!match) throw new Error("sidecar_service_inspection_failed");
    return { parentPid: Number(match[1]), groupId: Number(match[2]), sessionLeader: match[3] === "1",
      dead: match[4] === "1", startTime: match[5]!, pidNamespace: "macos" };
  }
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (!/^\d+$/u.test(fields[19] ?? "") || !/^\d+$/u.test(fields[3] ?? "")) throw new Error("sidecar_service_inspection_failed");
  return { parentPid: Number(fields[1]), groupId: Number(fields[2]), sessionLeader: Number(fields[3]) === pid,
    dead: fields[0] === "Z" || fields[0] === "X", startTime: fields[19]!, pidNamespace: readlinkSync("/proc/" + pid + "/ns/pid") };
}

function identifyLaunch(launch: Launch, pid: number, owner: SidecarLaunchOwner, darwinHelper?: string): Launch {
  const facts = processFacts(pid, darwinHelper);
  // Darwin can clear the session-leader flag on an unreaped zombie.
  // Still require its exact private group, and record only observed facts.
  if (facts.parentPid !== process.pid || facts.pidNamespace !== owner.process.pidNamespace ||
      facts.groupId !== pid || (!facts.sessionLeader && !(darwinHelper && facts.dead))) throw new Error("sidecar_service_inspection_failed");
  const child = { pid, startTime: facts.startTime, bootId: owner.process.bootId, pidNamespace: facts.pidNamespace };
  return { id: launch.id, kind: launch.kind, state: "identified", process: child, groupId: pid, sessionId: facts.sessionLeader ? pid : null };
}

const empty: Inventory = { launches: [], unsupported: [] };
function update(inventory: Inventory, id: string, launch?: Launch): Inventory {
  if (!inventory.launches.some(item => item.id === id)) throw new Error("sidecar_service_launch_evidence_invalid");
  const launches = launch ? inventory.launches.map(item => item.id === id ? launch : item)
    : inventory.launches.filter(item => item.id !== id);
  return { ...inventory, launches };
}

export async function createSidecarLaunchLedger(serviceDirectory: string, descriptor: SidecarLaunchOwner): Promise<SidecarLaunchRecorder> {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("sidecar_service_platform_unsupported");
  const { scope, serviceIncarnation, process: identity, lifetime } = descriptor;
  const owner = sidecarLaunchOwnerSchema.parse({ scope, serviceIncarnation, process: identity, lifetime });
  const directory = proof.directory(serviceDirectory, serviceIncarnation);
  const darwinHelper = process.platform === "darwin" ? await prepareDarwinSidecarLaunchHelper() : undefined;
  // Exclusive creation, including when an earlier generation lost evidence.
  await fs.mkdir(directory, { mode: 0o700 });
  const maintenance = { owner: proof.ownerBytes(owner), kind: "procfs" };
  if (darwinHelper) {
    const daemon = processFacts(owner.process.pid, darwinHelper);
    const privateGroup = daemon.startTime === owner.process.startTime && daemon.pidNamespace === owner.process.pidNamespace &&
      !daemon.dead && daemon.groupId === owner.process.pid && daemon.sessionLeader ? owner.process.pid : null;
    await publish(directory, "maintenance.json", JSON.stringify({ ...maintenance, kind: "inherited_group", privateGroup }));
  } else {
    await publish(directory, "maintenance.json", JSON.stringify(maintenance));
  }
  const name = proof.filename(null);
  let inventory = empty;
  let bytes = proof.inventoryBytes(owner, null, inventory);
  await publish(directory, name, bytes);
  await syncDirectory(serviceDirectory);
  let pending = Promise.resolve();
  let closed = false;
  // Serialize root mutations, including overlapping probes and failed starts.
  // Never write a stale in-memory snapshot over changed or missing evidence.
  const change = (mutate: (current: Inventory) => Inventory) => {
    const result = pending.then(async () => {
      const next = mutate(inventory);
      if (next === inventory) return;
      const replacement = proof.inventoryBytes(owner, null, next);
      await proof.privateDirectory(directory);
      if (await proof.read(path.join(directory, name), 512 * 1024) !== bytes) throw new Error("sidecar_service_launch_evidence_invalid");
      await publish(directory, name, replacement);
      inventory = next;
      bytes = replacement;
    });
    pending = result.catch(() => undefined);
    return result;
  };
  const admissions = new Set<Promise<void>>();
  const admit = () => {
    if (closed || owner.process.pid !== process.pid) throw new Error("sidecar_service_not_accepting_work");
  };
  return {
    owner, serviceDirectory,
    async markUnsupported(kind) {
      admit();
      if (!/^[a-zA-Z0-9_.:-]{1,120}$/u.test(kind)) throw new Error("sidecar_service_unsupported_launch_kind");
      await change(current => current.unsupported.includes(kind) ? current : { ...current, unsupported: [...current.unsupported, kind] });
      admit();
    },
    async armOwnedProcess(options) {
      admit();
      const id = randomUUID();
      const armed: Launch = { id, kind: options?.managedWorker ? "worker" : "group", state: "armed" };
      let workerLedger: string | undefined;
      const admission = (async () => {
        await change(current => ({ ...current, launches: [...current.launches, armed] }));
        try {
          if (armed.kind === "worker") {
            await publish(directory, proof.filename(id), proof.inventoryBytes(owner, id, empty));
            workerLedger = Buffer.from(JSON.stringify({ serviceDirectory, owner, id })).toString("base64url");
          }
          admit();
        } catch (error) {
          // The caller has not received authority to spawn. Roll back only
          // this intent, including a concurrent shutdown during publication.
          await change(current => update(current, id));
          if (armed.kind === "worker") await fs.rm(path.join(directory, proof.filename(id)), { force: true });
          throw error;
        }
      })();
      admissions.add(admission);
      try { await admission; } finally { admissions.delete(admission); }
      let identified: Launch | undefined;
      let completing: Promise<void> | undefined;
      const complete = async () => {
        // A caller can also settle a proven no-spawn, or a failed record
        // after the original direct child and group have been cleaned up.
        if (identified?.state === "identified") await proof.assertGroupGone(identified.process);
        if (workerLedger) await proof.inspect(directory, owner, id);
        await change(current => update(current, id));
        if (workerLedger) {
          await fs.unlink(path.join(directory, proof.filename(id)));
          await syncDirectory(directory);
        }
      };
      return {
        ...(workerLedger && { workerLedger }),
        async recordSpawn(pid) {
          if (identified || completing) throw new Error("sidecar_service_launch_evidence_invalid");
          const launch = identifyLaunch(armed, pid, owner, darwinHelper);
          identified = launch;
          await change(current => update(current, id, launch));
        },
        complete: () => completing ??= complete().catch(error => { completing = undefined; throw error; }),
      };
    },
    async finish() {
      closed = true;
      await Promise.allSettled([...admissions]);
      await pending;
      // Unsupported operations are fenced on *crash*. Their participants have
      // their own positive cleanup contract on an orderly service stop.
      await proof.privateDirectory(directory);
      if (inventory.launches.length || await proof.read(path.join(directory, name), 512 * 1024) !== bytes) {
        throw new Error("sidecar_service_cleanup_unproven");
      }
    },
  };
}

const delegation = z.strictObject({ serviceDirectory: z.string().min(1).max(4096), owner: sidecarLaunchOwnerSchema, id: z.uuid() });

/** One inner managed worker writes this inventory. Its SDK spawn callback
 * is synchronous, so no child can run before its intent reaches disk. */
export async function openSidecarWorkerLaunchLedger(encoded: string): Promise<SidecarWorkerLaunchRecorder> {
  const invalid = () => new Error("sidecar_service_launch_evidence_invalid");
  if (encoded.length > 16_384) throw invalid();
  const { owner, serviceDirectory, id } = delegation.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
  if (!path.isAbsolute(serviceDirectory) || await fs.realpath(serviceDirectory) !== serviceDirectory ||
      await sidecarProcessOwnership.lifetimeEnded(owner.lifetime)) throw invalid();
  const dir = proof.directory(serviceDirectory, owner.serviceIncarnation);
  await proof.privateDirectory(dir);
  const helper = process.platform === "darwin" ? await prepareDarwinSidecarLaunchHelper() : undefined;
  const parent = process.ppid;
  const worker = processFacts(process.pid, helper);
  if (parent <= 1 || worker.groupId !== parent || worker.pidNamespace !== owner.process.pidNamespace) throw invalid();
  const leader = processFacts(parent, helper);
  if (leader.parentPid !== owner.process.pid || leader.groupId !== parent || !leader.sessionLeader || leader.dead ||
      !await sidecarProcessOwnership.processMatches(owner.process)) throw invalid();
  // The worker can start while recordSpawn is still syncing. It may not
  // delegate any further launches until its own exact identity is durable.
  const deadline = performance.now() + 8_000;
  const manifest = path.join(dir, proof.filename(null));
  for (;;) {
    // A normal rename can drop our open file's link count to zero. Retry
    // only a proven replacement, never an invalid file that stayed put.
    const before = await fs.lstat(manifest, { bigint: true });
    let current: Inventory | undefined;
    try { current = await proof.readInventory(dir, owner, null); }
    catch (error) {
      const after = await fs.lstat(manifest, { bigint: true });
      if (after.dev === before.dev && after.ino === before.ino) throw error;
    }
    if (current) {
      const root = current.launches.find(item => item.id === id);
      if (root?.kind !== "worker") throw invalid();
      if (root.state === "identified") {
        if (root.process.pid !== parent || root.process.startTime !== leader.startTime) throw invalid();
        break;
      }
    }
    if (performance.now() >= deadline) throw invalid();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const name = proof.filename(id);
  const filename = path.join(dir, name);
  let inventory = empty;
  let bytes = proof.inventoryBytes(owner, id, inventory);
  if (await proof.read(filename) !== bytes) throw invalid();
  const commit = (next: Inventory) => {
    const replacement = proof.inventoryBytes(owner, id, next);
    const temporary = path.join(dir, "." + randomUUID());
    const descriptor = openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const metadata = fstatSync(descriptor);
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 ||
          (metadata.mode & 0o777) !== 0o600 || metadata.size !== Buffer.byteLength(bytes) ||
          readFileSync(descriptor, "utf8") !== bytes) throw invalid();
    } finally { closeSync(descriptor); }
    const handle = openSync(temporary, "wx", 0o600);
    try {
      try { writeFileSync(handle, replacement); fsyncSync(handle); } finally { closeSync(handle); }
      renameSync(temporary, filename);
      const directory = openSync(dir, "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
      inventory = next;
      bytes = replacement;
    } finally { rmSync(temporary, { force: true }); }
  };
  return {
    armOwnedProcess() {
      const armed: Launch = { id: randomUUID(), kind: "group", state: "armed" };
      commit({ ...inventory, launches: [...inventory.launches, armed] });
      let recorded = false;
      return {
        recordSpawn(pid) {
          if (recorded) throw invalid();
          recorded = true;
          commit(update(inventory, armed.id, identifyLaunch(armed, pid, owner, helper)));
        },
        complete() { commit(update(inventory, armed.id)); },
      };
    },
  };
}

export async function recordSidecarLaunchRetirement(serviceDirectory: string, owner: SidecarLaunchOwner, revalidateDescriptor?: () => Promise<void>): Promise<void> {
  await assertSidecarLaunchesRetired(serviceDirectory, owner);
  const directory = proof.directory(serviceDirectory, owner.serviceIncarnation);
  // The startup lock serializes writers, including a successor after a crash.
  // Only identical bytes may exist at this incarnation's receipt path.
  const filename = path.join(directory, "retired.json");
  const receipt = proof.retirementBytes(owner);
  const recorded = await proof.read(filename).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  if (recorded !== undefined && recorded !== receipt) throw new Error("sidecar_service_launch_evidence_invalid");
  await revalidateDescriptor?.();
  if (recorded === undefined) await publish(directory, "retired.json", receipt);
}

export async function assertSidecarLaunchRetirementRecorded(serviceDirectory: string, owner: SidecarLaunchOwner): Promise<void> {
  await assertSidecarLaunchesRetired(serviceDirectory, owner);
  const filename = path.join(proof.directory(serviceDirectory, owner.serviceIncarnation), "retired.json");
  const recorded = await proof.read(filename).catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === "ENOENT" ? "sidecar_service_launch_evidence_invalid" : "sidecar_service_inspection_failed", { cause: error });
  });
  if (recorded !== proof.retirementBytes(owner)) {
    throw new Error("sidecar_service_launch_evidence_invalid");
  }
}

/** Call only after this daemon has fenced admission, completed cleanup and published stopped. */
export async function cleanupStoppedSidecarLaunchLedger(serviceDirectory: string, owner: SidecarLaunchOwner): Promise<void> {
  if (owner.process.pid !== process.pid || !await sidecarProcessOwnership.processMatches(owner.process)) return;
  const directory = proof.directory(serviceDirectory, owner.serviceIncarnation);
  await proof.privateDirectory(directory);
  const entries = await fs.readdir(directory);
  // Any store claim, retirement receipt or unrecognised file preserves it.
  if (entries.sort().join(",") !== "launches.json,maintenance.json") return;
  if (JSON.parse(await proof.read(path.join(directory, "maintenance.json")))?.owner !== proof.ownerBytes(owner)) return;
  const inventory = await proof.readInventory(directory, owner, null);
  if (inventory.launches.length) return;
  await fs.unlink(path.join(directory, "launches.json"));
  await fs.unlink(path.join(directory, "maintenance.json"));
  await fs.rmdir(directory);
  await syncDirectory(serviceDirectory);
}
