import { createHash, randomUUID } from "node:crypto";
import { constants, realpathSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { z } from "zod";
import type { BackendNativeStoreLease } from "../module.js";
import { sidecarProcessOwnership, type SidecarProcessIdentity, type SidecarTargetLifetime } from "../../sidecar/sidecar-process-ownership.js";
import type { SidecarLaunchIntent, SidecarLaunchRecorder } from "../../sidecar/sidecar-launch-ledger.js";
import { recoverOwnedProcessGroup, type OwnedProcessGroup } from "../../runtime/owned-process-group.js";
import { OpenCodeRuntimeError } from "./opencode-release.js";

export interface OpenCodeRuntimeOwnershipAuthority {
  readonly tenantId: string;
  readonly principalId: string;
  readonly backendInstanceId: string;
  readonly executionEnvironmentId: string;
}
const authoritySchema = z.strictObject({
  tenantId: z.string().min(1).max(256), principalId: z.string().min(1).max(256),
  backendInstanceId: z.string().min(1).max(256), executionEnvironmentId: z.string().min(1).max(256),
});
export function openCodeRuntimeAuthorityKey(authority: OpenCodeRuntimeOwnershipAuthority): string {
  const admitted = authoritySchema.parse(authority);
  // Keep the existing lock address. Changing the record shape must never let
  // a successor bypass an incompatible or unrecovered lease.
  return createHash("sha256").update(JSON.stringify(["sedes.opencode.runtime-owner.v1",
    admitted.tenantId, admitted.principalId, admitted.backendInstanceId, admitted.executionEnvironmentId])).digest("hex");
}

/** Host-account ownership is independent of the provider's database and launch
 * environment. Provider HOME/XDG overrides must not move a runtime's fence. */
export function defaultOpenCodeOwnershipDirectory(): string {
  const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return canonicalOwnershipDirectory(path.join(state, "sedes", "opencode-owners"));
}

/** Resolve host-account aliases before creating state, but never resolve the
 * final ownership directory: that directory itself must remain a real inode. */
function canonicalOwnershipDirectory(directory: string): string {
  if (!path.posix.isAbsolute(directory) || path.posix.normalize(directory) !== directory || directory.includes("\0")) {
    throw new OpenCodeRuntimeError("opencode_runtime_owner_target_invalid");
  }
  const missing = [path.basename(directory)];
  let ancestor = path.dirname(directory);
  for (;;) {
    try { return path.join(realpathSync(ancestor), ...missing); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || ancestor === path.dirname(ancestor)) {
        throw new OpenCodeRuntimeError("opencode_runtime_owner_directory_invalid");
      }
      missing.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
  }
}

export interface OpenCodeRuntimeOwnershipLease extends BackendNativeStoreLease {
  readonly authorityKey: string;
  readonly ownership: "owned" | "external";
  readonly hostIncarnation: string;
  armLaunch(kind: OpenCodeLaunchKind): Promise<{
    recordSpawn(group: OwnedProcessGroup): Promise<void>;
    complete(): Promise<void>;
  }>;
}
export interface OpenCodeRuntimeOwnershipLifecycle {
  readonly authorityKey: string;
  readonly ownershipDirectory: string;
  readonly label: string;
  acquire(): Promise<OpenCodeRuntimeOwnershipLease>;
}
export interface OpenCodeRuntimeOwnerTarget {
  readonly authorityKey: string;
  readonly ownershipDirectory?: string;
}
function ownerTarget(input: OpenCodeRuntimeOwnerTarget): { authorityKey: string; ownershipDirectory: string } {
  const ownershipDirectory = input.ownershipDirectory ?? defaultOpenCodeOwnershipDirectory();
  if (!/^[a-f0-9]{64}$/u.test(input.authorityKey) || !path.posix.isAbsolute(ownershipDirectory) ||
      path.posix.normalize(ownershipDirectory) !== ownershipDirectory || ownershipDirectory.includes("\0")) {
    throw new OpenCodeRuntimeError("opencode_runtime_owner_target_invalid");
  }
  return { authorityKey: input.authorityKey, ownershipDirectory: canonicalOwnershipDirectory(ownershipDirectory) };
}
async function assertOwnershipDirectory(directory: string): Promise<void> {
  try {
    const metadata = await lstat(directory, { bigint: true });
    if (await realpath(directory) !== directory || !metadata.isDirectory() ||
        metadata.uid !== BigInt(process.getuid!()) || (metadata.mode & 0o777n) !== 0o700n) throw new Error();
  } catch {
    throw new OpenCodeRuntimeError("opencode_runtime_owner_directory_invalid");
  }
}

const OWNER_MAXIMUM_BYTES = 8_192;
const launchKind = z.enum(["probe", "serve"]);
type OpenCodeLaunchKind = z.infer<typeof launchKind>;
const launchSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("armed"), kind: launchKind }),
  z.strictObject({ state: z.literal("identified"), kind: launchKind,
    group: z.strictObject({ pid: z.number().int().min(2).max(2_147_483_647), startTime: z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/u) }),
    digest: z.string().regex(/^[a-f0-9]{64}$/u) }),
]);
const ownerIdentitySchema = z.strictObject({
  version: z.literal(2), token: z.uuid(), authorityKey: z.string().regex(/^[a-f0-9]{64}$/u),
  authority: authoritySchema, ownership: z.enum(["owned", "external"]),
  hostIncarnation: z.string().min(1).max(256),
  process: z.custom<SidecarProcessIdentity>(sidecarProcessOwnership.validProcess),
  lifetime: z.custom<SidecarTargetLifetime>(sidecarProcessOwnership.validLifetime),
  installationId: z.string().min(1).max(160).nullable(),
});
// Bind recorded signal authority to this exact lease, including its service
// and target. A copied or partially rewritten launch must fail inspection.
function launchDigest(owner: z.infer<typeof ownerIdentitySchema>, kind: OpenCodeLaunchKind, group: OwnedProcessGroup["identity"]) {
  return createHash("sha256").update(JSON.stringify([owner.token, owner.authorityKey, owner.hostIncarnation,
    owner.installationId, owner.process, owner.lifetime, kind, group.pid, group.startTime])).digest("hex");
}
const ownerSchema = ownerIdentitySchema.extend({ launch: launchSchema.nullable() }).refine(record => {
  if (record.process.pid > 2_147_483_647 || !sidecarProcessOwnership.lifetimeMatchesProcess(record.lifetime, record.process) ||
      (record.ownership === "external" && record.launch !== null)) return false;
  const launch = record.launch;
  return launch?.state !== "identified" || (launch.group.pid !== record.process.pid &&
    BigInt(launch.group.startTime) >= BigInt(record.process.startTime) &&
    launch.digest === launchDigest(record, launch.kind, launch.group));
});
export type OpenCodeRuntimeOwnerRecord = z.infer<typeof ownerSchema>;
export interface OpenCodeRuntimeOwnerInspection {
  readonly record: OpenCodeRuntimeOwnerRecord;
  /** Exact file/directory inode, token and bytes; required by explicit recovery. */
  readonly fingerprint: string;
}

function lockPath(target: ReturnType<typeof ownerTarget>): string {
  return path.join(target.ownershipDirectory, `${target.authorityKey}.lock`);
}
async function syncDirectory(directory: string): Promise<void> {
  const descriptor = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await descriptor.sync(); } finally { await descriptor.close(); }
}
function ownerFingerprint(identity: BigIntStats, metadata: BigIntStats, serialized: string): string {
  return createHash("sha256").update(JSON.stringify([identity.dev.toString(), identity.ino.toString(),
    metadata.dev.toString(), metadata.ino.toString(), serialized])).digest("hex");
}
async function readOwner(target: ReturnType<typeof ownerTarget>, filename = "owner.json"): Promise<OpenCodeRuntimeOwnerInspection> {
  const directory = lockPath(target);
  try {
    await assertOwnershipDirectory(target.ownershipDirectory);
    const identity = await lstat(directory, { bigint: true });
    if (!identity.isDirectory() || identity.uid !== BigInt(process.getuid!()) || (identity.mode & 0o777n) !== 0o700n) throw new Error();
    const entries = await readdir(directory);
    if (entries.length !== 1 || entries[0] !== filename) throw new Error();
    const descriptor = await open(path.join(directory, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const metadata = await descriptor.stat({ bigint: true });
      if (!metadata.isFile() || metadata.nlink !== 1n || metadata.uid !== BigInt(process.getuid!()) ||
          (metadata.mode & 0o777n) !== 0o600n || metadata.size > BigInt(OWNER_MAXIMUM_BYTES)) throw new Error();
      const bytes = Buffer.alloc(OWNER_MAXIMUM_BYTES + 1);
      const { bytesRead } = await descriptor.read(bytes, 0, bytes.length, 0);
      if (bytesRead > OWNER_MAXIMUM_BYTES || BigInt(bytesRead) !== metadata.size) throw new Error();
      const serialized = bytes.subarray(0, bytesRead).toString("utf8"), record = ownerSchema.parse(JSON.parse(serialized));
      if (record.authorityKey !== target.authorityKey || record.authorityKey !== openCodeRuntimeAuthorityKey(record.authority)) throw new Error();
      const currentDirectory = await lstat(directory, { bigint: true }), currentOwner = await lstat(path.join(directory, filename), { bigint: true });
      if (currentDirectory.dev !== identity.dev || currentDirectory.ino !== identity.ino ||
          currentOwner.dev !== metadata.dev || currentOwner.ino !== metadata.ino ||
          currentOwner.mtimeNs !== metadata.mtimeNs || currentOwner.ctimeNs !== metadata.ctimeNs) throw new Error();
      return { record, fingerprint: ownerFingerprint(identity, metadata, serialized) };
    } finally { await descriptor.close(); }
  } catch (error) {
    if (error instanceof OpenCodeRuntimeError && error.code === "opencode_runtime_owner_directory_invalid") throw error;
    throw new OpenCodeRuntimeError("opencode_runtime_owner_recovery_required");
  }
}

/** Read-only inspection does not confer permission to signal the owner. */
export function inspectOpenCodeRuntimeOwner(input: OpenCodeRuntimeOwnerTarget): Promise<OpenCodeRuntimeOwnerInspection> {
  return readOwner(ownerTarget(input));
}

async function retireOwner(target: ReturnType<typeof ownerTarget>, inspection: OpenCodeRuntimeOwnerInspection): Promise<void> {
  const lock = lockPath(target);
  // Pin the directory, as for the sidecar startup lock. Two reclaimers may
  // both have verified the dead owner before either reaches rename. Only one
  // can move this inode's owner.json, even if a new lease now owns the path.
  try {
    const directory = await open(lock, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const pinned = await directory.stat({ bigint: true });
      const verify = async (filename: string) => {
        const current = await lstat(lock, { bigint: true });
        if (current.dev !== pinned.dev || current.ino !== pinned.ino ||
            (await readOwner(target, filename)).fingerprint !== inspection.fingerprint) throw new Error();
      };
      const retired = `released-${inspection.record.token}`;
      const base = `/proc/self/fd/${directory.fd}`;
      await verify("owner.json");
      await rename(path.join(base, "owner.json"), path.join(base, retired));
      await verify(retired);
      await unlink(path.join(base, retired));
      await rmdir(lock);
      await syncDirectory(target.ownershipDirectory);
    } finally { await directory.close(); }
  } catch {
    throw new OpenCodeRuntimeError("opencode_runtime_owner_release_unproved");
  }
}

/** Host-local operator recovery requires the exact inspected record. A dead
 * Sedes PID alone never authorizes removing an owned process's fence. */
export async function recoverOpenCodeRuntimeOwner(input: OpenCodeRuntimeOwnerTarget & {
  readonly expectedInspectionFingerprint: string;
  readonly terminateOwnedGroup: boolean;
}): Promise<void> {
  const target = ownerTarget(input), inspection = await readOwner(target), record = inspection.record;
  if (inspection.fingerprint !== input.expectedInspectionFingerprint) throw new OpenCodeRuntimeError("opencode_runtime_owner_recovery_changed");
  const assertDeadOwner = async () => {
    const lifetime = await sidecarProcessOwnership.readTargetLifetime();
    // A changed namespace or time namespace cannot grant signal authority in
    // another process tree. Keep its fence for explicit host repair.
    if (!sidecarProcessOwnership.sameLifetime(lifetime, record.lifetime)) throw new OpenCodeRuntimeError("opencode_runtime_owner_recovery_required");
    if (await sidecarProcessOwnership.processMatches(record.process)) throw new OpenCodeRuntimeError("opencode_runtime_owner_already_owned");
    const current = await readOwner(target);
    if (current.fingerprint !== inspection.fingerprint) throw new OpenCodeRuntimeError("opencode_runtime_owner_recovery_changed");
  };
  await assertDeadOwner();
  if (record.launch) {
    try {
      if (record.launch.state !== "identified") throw new Error();
      const group = recoverOwnedProcessGroup(record.launch.group);
      if (input.terminateOwnedGroup) {
        await group.stop({ gracefulCloseMilliseconds: 0, terminateMilliseconds: 5_000, killMilliseconds: 3_000,
          beforeSignal: assertDeadOwner });
      }
      if (!group.gone()) throw new Error();
    } catch { throw new OpenCodeRuntimeError("opencode_runtime_owner_recovery_required"); }
  }
  await assertDeadOwner(); await retireOwner(target, inspection);
}

/** The probe and resident server never overlap. Cover each independently. */
export function createOpenCodeRuntimeOwnershipLifecycle(input: {
  readonly authority: OpenCodeRuntimeOwnershipAuthority;
  readonly ownershipDirectory?: string;
  readonly label: string;
  readonly ownership: "owned" | "external";
  readonly hostIncarnation: string;
  readonly launchRecorder?: Pick<SidecarLaunchRecorder, "owner" | "armOwnedProcess">;
}): OpenCodeRuntimeOwnershipLifecycle {
  const authority = authoritySchema.parse(input.authority);
  const target = ownerTarget({ authorityKey: openCodeRuntimeAuthorityKey(authority), ownershipDirectory: input.ownershipDirectory });
  const { authorityKey, ownershipDirectory } = target;
  return {
    authorityKey, ownershipDirectory, label: input.label,
    acquire: async () => {
      if (process.platform !== "linux") throw new OpenCodeRuntimeError("opencode_platform_unsupported");
      const parent = ownershipDirectory;
      try { await mkdir(parent, { recursive: true, mode: 0o700 }); }
      catch { throw new OpenCodeRuntimeError("opencode_runtime_owner_directory_invalid"); }
      await assertOwnershipDirectory(parent);
      const ownerProcess = await sidecarProcessOwnership.readProcess(process.pid);
      const lifetime = await sidecarProcessOwnership.readTargetLifetime();
      const recorder = input.launchRecorder;
      const service = recorder?.owner;
      if (service && (service.serviceIncarnation !== input.hostIncarnation ||
          service.scope.tenantId !== authority.tenantId || service.scope.principalId !== authority.principalId ||
          service.scope.executionEnvironmentId !== authority.executionEnvironmentId ||
          !sidecarProcessOwnership.sameProcess(ownerProcess, service.process) ||
          !sidecarProcessOwnership.sameLifetime(lifetime, service.lifetime))) {
        throw new OpenCodeRuntimeError("opencode_runtime_owner_lease_mismatch");
      }
      const token = randomUUID(), installationId = service?.scope.installationId ?? null;
      const record = ownerSchema.parse({ version: 2, token, authorityKey, authority, installationId,
        ownership: input.ownership, hostIncarnation: input.hostIncarnation, process: ownerProcess, lifetime, launch: null });
      const lock = lockPath(target);
      try { await mkdir(lock, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new OpenCodeRuntimeError("opencode_runtime_owner_already_owned");
        const existing = await readOwner(target);
        if (existing.record.installationId !== installationId) throw new OpenCodeRuntimeError("opencode_runtime_owner_already_owned");
        await recoverOpenCodeRuntimeOwner({ ...target,
          expectedInspectionFingerprint: existing.fingerprint, terminateOwnedGroup: false });
        try { await mkdir(lock, { mode: 0o700 }); }
        catch { throw new OpenCodeRuntimeError("opencode_runtime_owner_already_owned"); }
      }
      let identity: BigIntStats;
      try { identity = await lstat(lock, { bigint: true }); }
      catch { throw new OpenCodeRuntimeError("opencode_runtime_owner_initialization_unproved"); }
      const owner = path.join(lock, "owner.json");
      const serialized = JSON.stringify(record);
      let ownerIdentity: BigIntStats | undefined;
      try {
        const descriptor = await open(owner, "wx", 0o600);
        try {
          ownerIdentity = await descriptor.stat({ bigint: true });
          await descriptor.writeFile(serialized); await descriptor.sync();
        }
        finally { await descriptor.close(); }
        await syncDirectory(lock); await syncDirectory(parent);
      } catch {
        // No native process has started. Remove only the exact directory and
        // partial owner record created here; unknown identities/remnants retain
        // the no-steal fence just like an uncertain running-owner shutdown.
        try {
          const verifyPartial = async (directory: string) => {
            const current = await lstat(directory, { bigint: true });
            if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino ||
                current.uid !== BigInt(process.getuid!()) || (current.mode & 0o077n) !== 0n) throw new Error();
            const entries = await readdir(directory);
            if (entries.length === 0 && !ownerIdentity) return;
            if (entries.length !== 1 || entries[0] !== "owner.json" || !ownerIdentity) throw new Error();
            const descriptor = await open(path.join(directory, "owner.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
              const metadata = await descriptor.stat({ bigint: true });
              if (!metadata.isFile() || metadata.dev !== ownerIdentity.dev || metadata.ino !== ownerIdentity.ino ||
                  metadata.nlink !== 1n || metadata.uid !== BigInt(process.getuid!()) ||
                  (metadata.mode & 0o077n) !== 0n || metadata.size > BigInt(Buffer.byteLength(serialized))) throw new Error();
              const bytes = Buffer.alloc(Buffer.byteLength(serialized) + 1);
              const { bytesRead } = await descriptor.read(bytes, 0, bytes.length, 0);
              if (!Buffer.from(serialized).subarray(0, bytesRead).equals(bytes.subarray(0, bytesRead))) throw new Error();
            } finally { await descriptor.close(); }
          };
          await verifyPartial(lock);
          const retired = `${lock}.failed-${token}`;
          await rename(lock, retired);
          await verifyPartial(retired);
          if (ownerIdentity) await unlink(path.join(retired, "owner.json"));
          await rmdir(retired);
        } catch {
          await mkdir(lock, { mode: 0o700 }).catch(() => undefined);
          throw new OpenCodeRuntimeError("opencode_runtime_owner_initialization_unproved");
        }
        throw new OpenCodeRuntimeError("opencode_runtime_owner_write_failed");
      }
      let inspection: OpenCodeRuntimeOwnerInspection = { record, fingerprint: ownerFingerprint(identity, ownerIdentity!, serialized) };
      const publish = async (launch: OpenCodeRuntimeOwnerRecord["launch"]) => {
        const next = ownerSchema.parse({ ...record, launch });
        const bytes = JSON.stringify(next);
        if (Buffer.byteLength(bytes) > OWNER_MAXIMUM_BYTES) throw new OpenCodeRuntimeError("opencode_runtime_owner_write_failed");
        const temporary = `${lock}.pending-${randomUUID()}`;
        const directory = await open(lock, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        let pending = false;
        try {
          const pinned = await directory.stat({ bigint: true });
          if (pinned.dev !== identity.dev || pinned.ino !== identity.ino) throw new Error();
          const file = await open(temporary, "wx", 0o600);
          pending = true;
          try {
            await file.writeFile(bytes); await file.sync();
            const metadata = await file.stat({ bigint: true });
            if ((await readOwner(target)).fingerprint !== inspection.fingerprint) throw new Error();
            await rename(temporary, `/proc/self/fd/${directory.fd}/owner.json`);
            pending = false;
            inspection = { record: next, fingerprint: ownerFingerprint(identity, metadata, bytes) };
            await directory.sync();
          } finally { await file.close(); }
        } catch { throw new OpenCodeRuntimeError("opencode_runtime_owner_write_failed"); }
        finally {
          await directory.close();
          if (pending) await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
        }
      };

      let active = false, retiring = false, release: Promise<void> | undefined;
      return {
        authorityKey, ownership: record.ownership, hostIncarnation: record.hostIncarnation,
        async armLaunch(kind) {
          if (active || retiring || record.ownership !== "owned") throw new OpenCodeRuntimeError("opencode_runtime_owner_lease_mismatch");
          active = true;
          let sidecar: SidecarLaunchIntent | undefined;
          try {
            await publish({ state: "armed", kind });
            sidecar = await recorder?.armOwnedProcess();
          } catch (error) {
            active = false; // No child could have launched.
            throw error;
          }
          let group: OwnedProcessGroup | undefined;
          let recording: Promise<void> | undefined, completing: Promise<void> | undefined;
          const complete = async () => {
            await recording?.catch(() => undefined);
            if (group && !group.gone()) throw new OpenCodeRuntimeError("opencode_runtime_owner_release_unproved");
            await sidecar?.complete();
            sidecar = undefined;
            await publish(null);
            active = false;
          };
          return {
            recordSpawn(owned) {
              if (recording || completing) return Promise.reject(new OpenCodeRuntimeError("opencode_runtime_owner_lease_mismatch"));
              group = owned;
              // The sidecar samples the direct child before any await. Let
              // both writes settle before a failed launch can clear either.
              return recording = Promise.allSettled([sidecar?.recordSpawn(owned.identity.pid), publish({
                state: "identified", kind, group: owned.identity, digest: launchDigest(record, kind, owned.identity),
              })]).then(results => {
                if (results.some(result => result.status === "rejected")) throw new OpenCodeRuntimeError("opencode_runtime_owner_write_failed");
              });
            },
            complete: () => completing ??= complete().catch(error => { completing = undefined; throw error; }),
          };
        },
        release() {
          if (active) return Promise.reject(new OpenCodeRuntimeError("opencode_runtime_owner_release_unproved"));
          retiring = true;
          return release ??= retireOwner(target, inspection).catch(error => { release = undefined; throw error; });
        },
      };
    },
  };
}
