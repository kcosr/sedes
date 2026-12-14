import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  NotificationPayload,
  NotificationTestResult,
} from "../../shared/protocol/notification.js";
import { spawnWindowsOwnedProcess } from "../execution/windows-owned-process.js";
import { WINDOWS_ACCOUNT_ENVIRONMENT_NAMES } from "../sidecar/sanitized-sidecar-environment.js";
import { commandEnvironment, waitForPosixCommand } from "./command-execution.js";
import { assertOwnedProcessGroupTarget } from "./owned-process-group.js";

const WINDOWS_CLEANUP_TIMEOUT_MS = 5_000;

type NotificationScriptInput = {
  readonly scriptPath: string;
  readonly arguments: readonly string[];
  readonly timeoutSeconds: number;
  readonly payload: NotificationPayload;
  readonly signal?: AbortSignal;
  readonly cwd?: string;
};

/** One local, best-effort invocation. Results are ephemeral, never receipts. */
export async function executeNotificationScript(input: NotificationScriptInput): Promise<NotificationTestResult> {
  const failure = (error: string): NotificationTestResult => ({
    success: false,
    exitCode: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    error,
  });
  if (input.signal?.aborted) return failure("Notification script cancelled.");
  if (process.platform === "win32") return executeWindowsNotificationScript(input);

  let child: ReturnType<typeof spawn>;
  let json: string;
  try {
    json = JSON.stringify(input.payload) + "\n";
    assertOwnedProcessGroupTarget();
    child = spawn(input.scriptPath, [...input.arguments], {
      cwd: input.cwd ?? process.cwd(),
      env: commandEnvironment(process.env),
      detached: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    return failure("Notification script could not be started.");
  }

  const end = waitForPosixCommand(child, {
    timeoutMilliseconds: input.timeoutSeconds * 1_000,
    signal: input.signal,
  });
  let stdinError: string | null = null;
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);

  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdout.length < 16_384) {
      stdout = Buffer.concat([
        stdout,
        chunk.subarray(0, 16_384 - stdout.length),
      ]);
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 4_096) {
      stderr = Buffer.concat([
        stderr,
        chunk.subarray(0, 4_096 - stderr.length),
      ]);
    }
  });

  child.stdin?.on("error", () => {
    // A script may intentionally ignore stdin. Its exit status decides success.
    stdinError = "Notification script could not read its input.";
  });
  if (child.pid && !child.stdin?.destroyed) child.stdin?.end(json, "utf8");
  try {
    const { reason } = await end;
    const timedOut = reason === "timed_out";
    const cancelled = reason === "cancelled";
    const exitCode = child.exitCode;
    return {
      success: !cancelled && !timedOut && exitCode === 0,
      exitCode,
      timedOut,
      stdout: stdout.toString("utf8"),
      stderr: stderr.toString("utf8"),
      error: cancelled
        ? "Notification script cancelled."
        : timedOut
          ? "Notification script timed out."
          : exitCode === 0 ? null : (stdinError ?? "Notification script failed."),
    };
  } catch (cause) {
    return failure(cause instanceof Error && cause.message === "environment_owned_process_cleanup_unconfirmed"
      ? "Notification script cleanup could not be confirmed."
      : "Notification script could not be started.");
  }
}

/** The Job owns descendants even after their leader exits or retains pipes. */
async function executeWindowsNotificationScript(
  input: NotificationScriptInput,
): Promise<NotificationTestResult> {
  let timedOut = false;
  let cancelled = false;
  let exitCode: number | null = null;
  let error: string | null = null;
  let stdinError: string | null = null;
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  let owned: Awaited<ReturnType<typeof spawnWindowsOwnedProcess>> | undefined;
  let verifyingCleanup = false;
  const controller = new AbortController();
  const stopped = new Promise<void>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const onAbort = () => {
    cancelled = true;
    controller.abort();
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, input.timeoutSeconds * 1_000);
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  try {
    const json = JSON.stringify(input.payload) + "\n";
    if (!path.isAbsolute(input.scriptPath)) throw new Error("notification_script_path_invalid");
    const preflight = async () => {
      const executable = await realpath(input.scriptPath);
      if (!(await stat(executable)).isFile()) throw new Error("notification_script_executable_invalid");
      await access(executable, constants.X_OK);
      return executable;
    };
    const executable = await Promise.race([
      preflight(),
      stopped.then(() => { throw controller.signal.reason; }),
    ]);
    const environment: Record<string, string> = {};
    for (const [name, value] of Object.entries(commandEnvironment(process.env))) {
      if (value !== undefined) environment[name] = value;
    }
    // Account/system locations are required by native tools. Provider secrets,
    // NODE_OPTIONS and inherited PowerShell module paths remain excluded.
    for (const name of WINDOWS_ACCOUNT_ENVIRONMENT_NAMES) {
      const value = process.env[name];
      if (value !== undefined) environment[name] = value;
    }
    controller.signal.throwIfAborted();
    owned = await spawnWindowsOwnedProcess({
      executable,
      arguments: input.arguments,
      cwd: input.cwd ?? process.cwd(),
      environment,
      signal: controller.signal,
    });
    owned.child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 16_384) {
        stdout = Buffer.concat([stdout, chunk.subarray(0, 16_384 - stdout.length)]);
      }
    });
    owned.child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4_096) {
        stderr = Buffer.concat([stderr, chunk.subarray(0, 4_096 - stderr.length)]);
      }
    });
    owned.child.stdin.on("error", () => {
      stdinError = "Notification script could not read its input.";
    });
    if (!controller.signal.aborted) owned.child.stdin.end(json, "utf8");
    await Promise.race([owned.closed, stopped]);
    // close verifies the Job's empty-process receipt. A leader's exit or a
    // timeout alone must not be presented as successful descendant cleanup.
    verifyingCleanup = true;
    await owned.close(WINDOWS_CLEANUP_TIMEOUT_MS);
    const closure = await owned.closed;
    exitCode = closure.exitCode;
    if (closure.reason !== "exit") error = "Notification script could not be started.";
  } catch (cause) {
    const unconfirmed = verifyingCleanup ||
      (cause instanceof Error && cause.message === "windows_job_open_cleanup_unconfirmed");
    if (unconfirmed) error = "Notification script cleanup could not be confirmed.";
    else if (!cancelled && !timedOut) error = "Notification script could not be started.";
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", onAbort);
    if (owned && !verifyingCleanup) {
      try { await owned.close(WINDOWS_CLEANUP_TIMEOUT_MS); }
      catch { error = "Notification script cleanup could not be confirmed."; }
    }
    owned?.child.stdin.destroy();
    owned?.child.stdout.destroy();
    owned?.child.stderr.destroy();
  }
  return {
    success: !cancelled && !timedOut && error === null && exitCode === 0,
    exitCode,
    timedOut,
    stdout: stdout.toString("utf8"),
    stderr: stderr.toString("utf8"),
    error: error ?? (cancelled
      ? "Notification script cancelled."
      : timedOut
        ? "Notification script timed out."
        : exitCode === 0 ? null : (stdinError ?? "Notification script failed.")),
  };
}
