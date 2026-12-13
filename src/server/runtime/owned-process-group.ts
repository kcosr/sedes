import type { ChildProcess } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { readProcessEntrySync, type ProcessTableEntry } from "./process-table.js";

/** Host-private identity. Persisted callers must first verify their owner and target lifetime. */
export interface OwnedProcessGroupIdentity {
  readonly pid: number;
  readonly startTime: string;
}

export interface OwnedProcessGroupCleanup {
  readonly gracefulCloseMilliseconds: number;
  readonly terminateMilliseconds: number;
  readonly killMilliseconds: number;
  /** Revalidate durable, caller-specific authority immediately before each escalation. */
  readonly beforeSignal?: () => Promise<void>;
}

export interface OwnedProcessGroup {
  readonly identity: OwnedProcessGroupIdentity;
  /** Once retired, this handle never reacquires the numeric group. */
  gone(): boolean;
  /** Returns false on retirement. Uncertain authority or delivery throws. */
  signal(signal: NodeJS.Signals): boolean;
  /** Ask the provider to stop first. The group owner performs bounded escalation and verification. */
  stop(policy: OwnedProcessGroupCleanup): Promise<void>;
}

function unavailable(cause?: unknown): Error {
  return new Error("environment_owned_process_ownership_unavailable", { cause });
}

function assertPid(pid: number | undefined): asserts pid is number {
  // Negative one broadcasts. Reject coercion, truncation and pid_t overflow too.
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || pid > 0x7fff_ffff || pid === process.pid) {
    throw unavailable();
  }
}

export function assertOwnedProcessGroupTarget(): void {
  if (process.platform === "darwin") return;
  if (process.platform !== "linux" || statfsSync("/proc").type !== 0x9fa0) throw unavailable();
  const ids = /^NSpid:[ \t]+([0-9\t ]+)$/mu.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
  if (ids?.trim() !== String(process.pid)) throw unavailable();
}

function assertPrivate(leader: ProcessTableEntry, pid: number): void {
  if (leader.pid !== pid || leader.processGroupId !== pid ||
      (process.platform === "linux" && leader.sessionId !== pid)) throw unavailable();
}

/** ESRCH is the only absence result. EPERM, invalid input and inaccessible evidence fail closed. */
function deliver(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw unavailable(cause);
  }
}

async function waitUntil(milliseconds: number, done: () => boolean): Promise<boolean> {
  const deadline = performance.now() + milliseconds;
  while (!done()) {
    const left = deadline - performance.now();
    if (left <= 0) return false;
    await delay(Math.min(20, left));
  }
  return true;
}

function reaped(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Capture synchronously, before libuv can reap even a short-lived probe. */
export function captureOwnedProcessGroup(child: ChildProcess): OwnedProcessGroup {
  try {
    const pid = child.pid;
    assertPid(pid);
    assertOwnedProcessGroupTarget();
    const leader = readProcessEntrySync(pid);
    if (!leader || leader.parentPid !== process.pid || reaped(child)) throw unavailable();
    const group = new ProcessGroup({ pid, startTime: leader.startTime }, child);
    // Darwin can clear a zombie's group fields before libuv reaps it. Accept
    // missing topology only for this exact child and an already empty group.
    if (process.platform === "darwin" && leader.exited && group.gone()) return group;
    assertPrivate(leader, pid);
    return group;
  } catch (cause) {
    throw unavailable(cause);
  }
}

/**
 * node-pty may return from forkpty before the child has called setsid, and
 * its native wait thread can reap before JS receives onExit. Bind the first
 * parent and start observation before waiting for that same child to finish
 * terminal setup. An already empty launch never acquires signal authority.
 */
export async function captureOwnedPtyGroup(pid: number): Promise<OwnedProcessGroup | undefined> {
  assertPid(pid);
  assertOwnedProcessGroupTarget();
  let startTime: string | undefined;
  let group: ProcessGroup | undefined;
  const ready = await waitUntil(1_000, () => {
    const leader = readProcessEntrySync(pid);
    if (!leader) {
      if (deliver(pid, 0)) throw unavailable();
      assertUnverifiedPtyGroupGone(pid);
      return true;
    }
    startTime ??= leader.startTime;
    if (leader.pid !== pid || leader.parentPid !== process.pid || leader.startTime !== startTime) throw unavailable();
    if (leader.processGroupId !== pid) return false;
    assertPrivate(leader, pid);
    group = new ProcessGroup({ pid, startTime });
    group.monitorRegistration();
    return true;
  });
  if (!ready) throw unavailable();
  return group;
}

/** After node-pty reports exit, an unverified launch can only prove absence. */
export function assertUnverifiedPtyGroupGone(pid: number): void {
  assertPid(pid);
  if (deliver(-pid, 0)) throw unavailable();
}

/** The verified direct owner hands a nested launch to its own supervisor over authenticated IPC. */
export function registerOwnedProcessGroup(identity: OwnedProcessGroupIdentity, parentPid: number): OwnedProcessGroup {
  assertOwnedProcessGroupTarget();
  const group = new ProcessGroup(identity);
  const { pid, startTime } = group.identity;
  const leader = readProcessEntrySync(pid);
  if (!leader) {
    if (!group.gone()) throw unavailable();
    return group;
  }
  if (!Number.isSafeInteger(parentPid) || parentPid < 1 ||
      leader.parentPid !== parentPid || leader.startTime !== startTime) throw unavailable();
  assertPrivate(leader, pid);
  group.monitorRegistration();
  return group;
}

/** An old record alone cannot authorize a signal to a leaderless group. */
export function recoverOwnedProcessGroup(identity: OwnedProcessGroupIdentity): OwnedProcessGroup {
  // Only the Linux recovery path records these exact kernel start ticks.
  // Darwin's durable evidence uses libproc, never second-resolution ps times.
  if (process.platform !== "linux") throw unavailable();
  assertOwnedProcessGroupTarget();
  return new ProcessGroup(identity);
}

// The kernel reserves a group ID while at least one member remains. Observe a
// live launch through shutdown, latch the first absence/reuse, and refuse to
// resume signalling a leaderless number after losing observation continuity.
const MAX_OBSERVATION_GAP_MS = 500;

class ProcessGroup implements OwnedProcessGroup {
  readonly identity: OwnedProcessGroupIdentity;
  readonly #child?: ChildProcess;
  #lastObserved = -Infinity;
  #leaderGone = false;
  #retired = false;
  #monitor?: NodeJS.Timeout;
  #stopping?: Promise<void>;

  constructor(identity: OwnedProcessGroupIdentity, child?: ChildProcess) {
    const { pid, startTime } = identity;
    assertPid(pid);
    if (typeof startTime !== "string" || startTime.length < 1 || startTime.length > 80 ||
        (process.platform === "linux" && !/^(?:0|[1-9]\d{0,19})$/u.test(startTime))) throw unavailable();
    this.identity = Object.freeze({ pid, startTime });
    this.#child = child;
    if (child) {
      this.#lastObserved = performance.now();
      child.once("exit", () => {
        // The unreaped direct child pins the identifier up to this callback.
        // Observe before a delayed caller can try to close an already empty group.
        this.#lastObserved = performance.now();
        this.#leaderGone = true;
        try { this.gone(); } catch { this.#lastObserved = -Infinity; }
      });
    }
  }

  monitorRegistration(): void {
    // Unlike a direct child we have no libuv exit event for registered groups.
    this.#lastObserved = performance.now();
    this.#monitor = setInterval(() => {
      try { this.gone(); } catch { this.#lastObserved = -Infinity; }
    }, 100);
    this.#monitor.unref();
  }

  #retire(): "gone" {
    clearInterval(this.#monitor);
    this.#retired = true;
    return "gone";
  }

  #inspect(): "owned" | "unproven" | "gone" {
    const { pid, startTime } = this.identity;
    if (this.#retired || !deliver(-pid, 0)) return this.#retire();
    const leader = readProcessEntrySync(pid);
    if (leader) {
      // A different creator at this PID proves that the old group ended first.
      if (this.#leaderGone || leader.startTime !== startTime) return this.#retire();
      assertPrivate(leader, pid);
    } else {
      // A hidden PID is not evidence of leader exit. After a crash or a gap,
      // signal zero can prove absence but cannot establish continuity.
      if (deliver(pid, 0)) return "unproven";
      this.#leaderGone = true;
      if (performance.now() - this.#lastObserved > MAX_OBSERVATION_GAP_MS) return "unproven";
    }
    this.#lastObserved = performance.now();
    return "owned";
  }

  gone(): boolean {
    return this.#inspect() === "gone";
  }

  signal(signal: NodeJS.Signals): boolean {
    const state = this.#inspect();
    if (state === "gone") return false;
    if (state === "unproven") throw unavailable();
    if (deliver(-this.identity.pid, signal)) return true;
    this.#retire();
    return false;
  }

  stop(policy: OwnedProcessGroupCleanup): Promise<void> {
    return this.#stopping ??= this.#stop(policy).catch(error => {
      this.#stopping = undefined;
      throw error;
    });
  }

  async #stop(policy: OwnedProcessGroupCleanup): Promise<void> {
    if (![policy.gracefulCloseMilliseconds, policy.terminateMilliseconds, policy.killMilliseconds]
      .every(ms => Number.isSafeInteger(ms) && ms >= 0)) throw unavailable();
    clearInterval(this.#monitor);
    const done = () => this.gone() && (!this.#child || reaped(this.#child));
    if (await waitUntil(policy.gracefulCloseMilliseconds, done)) return;
    for (const [signal, timeout] of [
      ["SIGTERM", policy.terminateMilliseconds], ["SIGKILL", policy.killMilliseconds],
    ] as const) {
      await policy.beforeSignal?.();
      this.signal(signal);
      if (await waitUntil(timeout, done)) return;
    }
    throw new Error("environment_owned_process_group_survived");
  }
}

export function destroyOwnedProcessPipes(child: ChildProcess): void {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** On failed capture, only the direct unreaped child handle has signal authority. */
export async function stopUnverifiedProcess(child: ChildProcess, killMilliseconds: number): Promise<void> {
  destroyOwnedProcessPipes(child);
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    assertPid(pid);
    if (!reaped(child)) child.kill("SIGKILL");
    if (await waitUntil(killMilliseconds, () => reaped(child) && !deliver(-pid, 0))) return;
  } catch (cause) {
    throw new Error("environment_owned_process_cleanup_unconfirmed", { cause });
  }
  throw new Error("environment_owned_process_cleanup_unconfirmed");
}
