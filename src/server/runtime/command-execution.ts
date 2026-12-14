import { spawn, type ChildProcess } from "node:child_process";
import type { ExecutionCommandResult } from "../execution/contracts.js";
import {
  assertOwnedProcessGroupTarget,
  captureOwnedProcessGroup,
  destroyOwnedProcessPipes,
  stopUnverifiedProcess,
} from "./owned-process-group.js";

const STDOUT_PREVIEW_LIMIT = 16_384;
const STDERR_PREVIEW_LIMIT = 4_096;
const TERMINATION_GRACE_MS = 250;
const KILL_TIMEOUT_MS = 1_000;
const PIPE_DRAIN_MS = 250;

type CommandEnd = "exited" | "timed_out" | "cancelled";

/**
 * Call in the spawn tick for a detached Unix job. Its leader can exit while
 * group members still run, or an escaped process still holds an output pipe.
 */
export async function waitForPosixCommand(
  child: ChildProcess,
  options: {
    readonly timeoutMilliseconds: number;
    readonly signal?: AbortSignal;
    readonly terminateMilliseconds?: number;
  },
): Promise<{ reason: CommandEnd; outputComplete: boolean }> {
  let finish!: (reason: CommandEnd) => void;
  const ended = new Promise<CommandEnd>((resolve) => {
    finish = resolve;
  });
  let childError: Error | undefined;
  child.once("error", (error) => {
    childError = error;
    finish("exited");
  });
  child.once("exit", () => finish("exited"));
  const closed = new Promise<boolean>((resolve) => {
    child.once("close", () => resolve(true));
  });
  const cancel = () => finish("cancelled");
  const timeout = setTimeout(
    () => finish("timed_out"),
    options.timeoutMilliseconds,
  );
  timeout.unref();
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  let drain: NodeJS.Timeout | undefined;
  let finalPoll: NodeJS.Immediate | undefined;
  try {
    // Descriptor exhaustion can leave no stdio, exit or close event.
    if (!child.pid) {
      await ended;
      throw childError ?? new Error("environment_owned_process_spawn_failed");
    }
    let group;
    try {
      group = captureOwnedProcessGroup(child);
    } catch (error) {
      await stopUnverifiedProcess(child, KILL_TIMEOUT_MS);
      throw error;
    }
    const reason = await ended;
    try {
      await group.stop({
        gracefulCloseMilliseconds: 0,
        terminateMilliseconds:
          options.terminateMilliseconds ?? TERMINATION_GRACE_MS,
        killMilliseconds: KILL_TIMEOUT_MS,
      });
    } catch (cause) {
      if (child.exitCode === null && child.signalCode === null) {
        await stopUnverifiedProcess(child, KILL_TIMEOUT_MS);
      }
      throw new Error("environment_owned_process_cleanup_unconfirmed", { cause });
    }
    if (childError) throw childError;
    const outputComplete = await Promise.race([
      closed,
      new Promise<boolean>((resolve) => {
        drain = setTimeout(() => {
          // After an event-loop stall the deadline can beat an already queued
          // EOF. Give ready pipes one poll before reporting incomplete output.
          finalPoll = setImmediate(() =>
            resolve(Boolean(child.stdout?.readableEnded && child.stderr?.readableEnded)),
          );
        }, PIPE_DRAIN_MS);
      }),
    ]);
    // The caller can still cancel while group cleanup or pipe drain is pending.
    return {
      reason: reason === "exited" && options.signal?.aborted ? "cancelled" : reason,
      outputComplete,
    };
  } finally {
    clearTimeout(timeout);
    clearTimeout(drain);
    if (finalPoll) clearImmediate(finalPoll);
    options.signal?.removeEventListener("abort", cancel);
    destroyOwnedProcessPipes(child);
  }
}

export function commandEnvironment(
  source: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LOGNAME",
    "PATH",
    "SHELL",
    "TMPDIR",
    "TZ",
    "USER",
  ]) {
    const value = source[key];
    if (value !== undefined) environment[key] = value;
  }
  environment.PATH ??= "/usr/local/bin:/usr/bin:/bin";
  return environment;
}

export async function executePosixShellCommand(input: {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMilliseconds: number;
  readonly environment: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<ExecutionCommandResult> {
  const startedAt = Date.now();
  if (input.signal?.aborted) {
    return {
      kind: "cancelled",
      diagnosticCode: "automation_precheck_cancelled",
      stdoutPreview: new Uint8Array(),
      stderrPreview: new Uint8Array(),
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMilliseconds: 0,
    };
  }
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let stdoutRetained = 0;
  let stderrRetained = 0;

  assertOwnedProcessGroupTarget();
  const child = spawn("/bin/sh", ["-lc", input.command], {
    cwd: input.cwd,
    env: input.environment,
    detached: true,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pending = waitForPosixCommand(child, input);
  const retain = (
    chunk: Buffer,
    destination: Buffer[],
    retained: number,
    limit: number,
  ): number => {
    if (retained >= limit) return retained;
    const slice = chunk.subarray(0, limit - retained);
    destination.push(slice);
    return retained + slice.byteLength;
  };

  child.stdout?.on("data", (value: Buffer) => {
    stdoutBytes += value.byteLength;
    stdoutRetained = retain(
      value,
      stdout,
      stdoutRetained,
      STDOUT_PREVIEW_LIMIT,
    );
  });
  child.stderr?.on("data", (value: Buffer) => {
    stderrBytes += value.byteLength;
    stderrRetained = retain(
      value,
      stderr,
      stderrRetained,
      STDERR_PREVIEW_LIMIT,
    );
  });

  const end = await pending.catch(() => undefined);
  const common = {
    stdoutPreview: Buffer.concat(stdout),
    stderrPreview: Buffer.concat(stderr),
    stdoutBytes,
    stderrBytes,
    stdoutTruncated:
      stdoutBytes > stdoutRetained ||
      (end?.outputComplete === false && !child.stdout?.readableEnded),
    stderrTruncated:
      stderrBytes > stderrRetained ||
      (end?.outputComplete === false && !child.stderr?.readableEnded),
    durationMilliseconds: Math.max(0, Date.now() - startedAt),
  };
  if (end?.reason === "cancelled" || end?.reason === "timed_out") {
    return {
      kind: end.reason,
      diagnosticCode:
        end.reason === "cancelled"
          ? "automation_precheck_cancelled"
          : "automation_precheck_timed_out",
      ...common,
    };
  }
  if (!end?.outputComplete || child.exitCode === null) {
    return {
      kind: "unavailable",
      diagnosticCode: end?.outputComplete
        ? "automation_precheck_signalled"
        : "automation_precheck_unavailable",
      ...common,
    };
  }
  return { kind: "exited", exitCode: child.exitCode, ...common };
}
