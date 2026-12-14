import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { captureOwnedProcessGroup, destroyOwnedProcessPipes, stopUnverifiedProcess, type OwnedProcessGroup } from "../../runtime/owned-process-group.js";
import type { OpenCodeRuntimeOwnershipLease } from "./opencode-runtime-ownership.js";
import { OpenCodeRuntimeError } from "./opencode-release.js";

/** Keep the original handle for retry. Never reconstruct signal authority from a PID. */
export class OpenCodeOwnedCleanupUnprovedError extends OpenCodeRuntimeError {
  constructor(readonly retryCleanup: () => Promise<void>) { super("opencode_owned_cleanup_unproved"); }
}

export interface OpenCodeLaunchControls {
  readonly ownershipLease: OpenCodeRuntimeOwnershipLease;
  readonly assertLaunchAdmission?: () => void;
  readonly signal?: AbortSignal;
}

/** Arm before exec, capture before libuv can reap, and fence the next launch
 * until both the direct child and its independent group have settled. */
export async function launchOpenCodeProcess(
  input: OpenCodeLaunchControls,
  kind: "probe" | "serve",
  spawn: () => ChildProcessWithoutNullStreams,
  readStartup: (child: ChildProcessWithoutNullStreams, signal: AbortSignal) => Promise<string>,
) {
  const assertActive = () => { if (input.signal?.aborted) throw new OpenCodeRuntimeError("opencode_request_aborted"); };
  const cleanup = { gracefulCloseMilliseconds: 0, terminateMilliseconds: 5_000, killMilliseconds: 3_000 };
  assertActive();
  const launch = await input.ownershipLease.armLaunch(kind);
  const lifetime = new AbortController();
  let child: ChildProcessWithoutNullStreams | undefined;
  let group: OwnedProcessGroup | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    lifetime.abort();
    if (child) {
      child.stdin?.end();
      try {
        if (group) await group.stop({ ...cleanup, gracefulCloseMilliseconds:
          kind === "serve" && child.exitCode === null && child.signalCode === null ? 5_000 : 0 });
        else await stopUnverifiedProcess(child, cleanup.killMilliseconds);
      } finally { destroyOwnedProcessPipes(child); }
    }
    await launch.complete();
  })().catch(error => { stopping = undefined; throw error; });

  try {
    assertActive();
    input.assertLaunchAdmission?.();
    assertActive();
    child = spawn();
    // EMFILE/ENFILE can leave a ChildProcess with no PID or stdio.
    // Its error event is still delivered asynchronously.
    child.on("error", () => {});
    if (!child.pid) throw new OpenCodeRuntimeError(kind === "probe" ? "opencode_version_probe_failed" : "opencode_owned_start_failed");
    child.stdin.on("error", () => {});
    child.stderr.on("error", () => {});
    child.stderr.resume();
    group = captureOwnedProcessGroup(child);
    const recording = launch.recordSpawn(group);
    const signal = input.signal ? AbortSignal.any([input.signal, lifetime.signal]) : lifetime.signal;
    const startup = readStartup(child, signal);
    const exited = new Promise<void>(resolve => {
      child!.once("exit", () => {
        resolve();
        // Descendants can retain the protocol pipes after leader exit. Start
        // group cleanup immediately. Let the bounded probe reader drain stdout.
        if (kind === "probe") void group!.stop(cleanup).catch(() => undefined);
        else void stop().catch(() => undefined);
      });
    });
    const [value] = await Promise.all([startup, recording]);
    assertActive();
    if (kind === "serve" && (child.exitCode !== null || child.signalCode !== null)) {
      throw new OpenCodeRuntimeError("opencode_startup_exited");
    }
    return { value, pid: child.pid, exited, stop };
  } catch (error) {
    try { await stop(); }
    catch { throw new OpenCodeOwnedCleanupUnprovedError(stop); }
    throw error instanceof OpenCodeRuntimeError ? error : new OpenCodeRuntimeError("opencode_owned_start_failed");
  }
}
