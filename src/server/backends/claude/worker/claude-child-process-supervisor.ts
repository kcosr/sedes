import type {
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter } from "node:events";
import type { Writable } from "node:stream";
import path from "node:path";
import {
  captureOwnedProcessGroup,
  destroyOwnedProcessPipes,
  stopUnverifiedProcess,
  type OwnedProcessGroup,
} from "../../../runtime/owned-process-group.js";
import type { SidecarWorkerLaunchRecorder } from "../../../sidecar/sidecar-launch-ledger.js";
import type { ClaudeProcessGroupRegistrar } from "./claude-worker-supervision-ipc.js";

const DEFAULT_GRACEFUL_CLOSE_MILLISECONDS = 2_250;
const DEFAULT_TERMINATE_MILLISECONDS = 1_000;
const DEFAULT_KILL_MILLISECONDS = 1_000;
const PIPE_DRAIN_MILLISECONDS = 500;
const MAXIMUM_PROBE_OUTPUT_BYTES = 4_096;
// FD 3 is a one-shot gate independent of buffered SDK stdin. EOF on worker
// death before registration makes the gate exit without running the CLI.
const CLAUDE_GATE_SOURCE = 'IFS= read -r ack <&3 && [ "$ack" = run ] || exit 1; exec 3<&-; exec "$@"';

interface TrackedClaudeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly group: OwnedProcessGroup;
  readonly gate: Writable;
  readonly launch?: ReturnType<SidecarWorkerLaunchRecorder["armOwnedProcess"]>;
  readonly drained: Promise<void>;
  readonly removeAbortListener: () => void;
  killRequested: boolean;
  registeredWithParent: boolean;
  registrationSettled: Promise<void>;
  cleanupPromise?: Promise<void>;
}

export interface ClaudeChildProcessSupervisorOptions {
  readonly gracefulCloseMilliseconds?: number;
  readonly terminateMilliseconds?: number;
  readonly killMilliseconds?: number;
  readonly launchRecorder?: SidecarWorkerLaunchRecorder;
  readonly processGroupRegistrar: ClaudeProcessGroupRegistrar;
  /** Automatic record cleanup uncertainty is fatal to the worker generation. */
  readonly onCleanupFailure?: (error: unknown) => void;
}

/**
 * The SDK owns its tools. Sedes owns each registered CLI group independently
 * of its query, the other groups and the managed worker's own group.
 */
export class ClaudeChildProcessSupervisor {
  readonly #gracefulCloseMilliseconds: number;
  readonly #terminateMilliseconds: number;
  readonly #killMilliseconds: number;
  readonly #launchRecorder?: SidecarWorkerLaunchRecorder;
  readonly #failedLaunches = new Set<Promise<void>>();
  readonly #tracked = new Set<TrackedClaudeProcess>();
  readonly #records = new WeakMap<SpawnedProcess, TrackedClaudeProcess>();
  readonly #processGroupRegistrar: ClaudeProcessGroupRegistrar;
  readonly #onCleanupFailure: (error: unknown) => void;
  #closePromise: Promise<void> | undefined;
  #closed = false;

  constructor(options: ClaudeChildProcessSupervisorOptions) {
    this.#gracefulCloseMilliseconds = boundedDuration(
      options.gracefulCloseMilliseconds,
      DEFAULT_GRACEFUL_CLOSE_MILLISECONDS,
    );
    this.#terminateMilliseconds = boundedDuration(
      options.terminateMilliseconds,
      DEFAULT_TERMINATE_MILLISECONDS,
    );
    this.#killMilliseconds = boundedDuration(
      options.killMilliseconds,
      DEFAULT_KILL_MILLISECONDS,
    );
    this.#launchRecorder = options.launchRecorder;
    this.#processGroupRegistrar = options.processGroupRegistrar;
    this.#onCleanupFailure = options.onCleanupFailure ?? (() => undefined);
    if (process.platform === "win32") {
      throw new Error("claude_worker_process_groups_unsupported");
    }
  }

  get trackedProcessCount(): number {
    return this.#tracked.size;
  }

  spawnClaudeCodeProcess = (options: SpawnOptions): SpawnedProcess => {
    return this.spawn(options);
  };

  /** The caller already asked the SDK to close its query. Bound that grace period. */
  processCleanup(spawned: SpawnedProcess): Promise<void> {
    const record = this.#records.get(spawned);
    if (!record) return Promise.reject(new Error("claude_worker_process_unknown"));
    return this.#cleanupRecord(record);
  }

  spawn(options: SpawnOptions): SpawnedProcess {
    if (this.#closed) throw new Error("claude_worker_supervisor_closed");
    validateSpawnOptions(options);
    options.signal.throwIfAborted();
    const launch = this.#launchRecorder?.armOwnedProcess();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        "/bin/sh",
        ["-c", CLAUDE_GATE_SOURCE, "sedes-claude-process-gate", options.command, ...options.args],
        {
          cwd: options.cwd,
          env: { ...options.env },
          detached: true,
          shell: false,
          stdio: ["pipe", "pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      ) as ChildProcessWithoutNullStreams;
    } catch (error) {
      launch?.complete();
      throw error;
    }
    if (!child.pid) {
      child.once("error", () => undefined);
      launch?.complete();
      throw new Error("claude_worker_child_pid_unavailable");
    }
    const gate = child.stdio[3];
    let group: OwnedProcessGroup;
    try {
      if (!gate || !("end" in gate)) throw new Error("claude_worker_child_gate_unavailable");
      group = captureOwnedProcessGroup(child);
      launch?.recordSpawn(child.pid);
    } catch (cause) {
      child.once("error", () => undefined);
      gate?.destroy();
      // The synchronous SDK hook must throw now. Keep ownership through
      // verified cleanup, even if the worker is closed in this same turn.
      const pending = stopUnverifiedProcess(child, this.#killMilliseconds).then(() => launch?.complete());
      this.#failedLaunches.add(pending);
      void pending.then(() => this.#failedLaunches.delete(pending), error => this.#onCleanupFailure(error));
      throw new Error("claude_worker_process_gate_unproven", { cause });
    }
    child.stderr.resume();
    // Closing before ACK races the gate write. Exit and group proof remain
    // authoritative even when the child has already broken this pipe.
    gate.on("error", () => undefined);
    const events = new EventEmitter();
    // The SDK may remove its handlers on cancellation before a late child
    // error or failed ACK arrives. Emitting an unobserved "error" would throw.
    const reportError = (error: Error) => {
      if (events.listenerCount("error")) events.emit("error", error);
    };
    const record: TrackedClaudeProcess = {
      child, group, gate, launch,
      drained: new Promise<void>(resolve => child.once("close", () => resolve())),
      removeAbortListener: () => options.signal.removeEventListener("abort", abort),
      killRequested: false,
      registeredWithParent: false,
      registrationSettled: Promise.resolve(),
    };
    const cleanup = () => {
      if (record.cleanupPromise) return;
      void this.#cleanupRecord(record).catch(error => {
        const failure = new Error("claude_worker_closed_leader_cleanup_failed", { cause: error });
        this.#onCleanupFailure(failure);
        reportError(failure);
      });
    };
    const kill = (signal: NodeJS.Signals) => {
      record.killRequested = true;
      try {
        return group.signal(signal);
      } catch {
        return false;
      } finally {
        cleanup();
      }
    };
    // The SDK forwards its abort only after its own EOF grace window.
    const abort = () => { kill("SIGTERM"); };
    child.on("error", reportError);
    child.once("exit", (code, signal) => {
      // A member or detached tool may still hold the pipes. Never wait for
      // 'close' to begin group cleanup.
      cleanup();
      events.emit("exit", code, signal);
    });
    this.#tracked.add(record);
    options.signal.addEventListener("abort", abort, { once: true });
    const registration = async () => {
      await this.#processGroupRegistrar.register(group.identity);
      record.registeredWithParent = true;
      if (this.#closed || record.killRequested || record.cleanupPromise) {
        gate.destroy();
        return;
      }
      gate.end("run\n");
    };
    record.registrationSettled = registration().catch(cause => {
      kill("SIGKILL");
      reportError(new Error("claude_worker_process_group_registration_failed", { cause }));
    });
    if (options.signal.aborted) abort();

    const spawned: SpawnedProcess = {
      stdin: child.stdin,
      stdout: child.stdout,
      get killed() {
        return record.killRequested || child.killed;
      },
      get exitCode() {
        return child.exitCode;
      },
      get signalCode() {
        return child.signalCode;
      },
      kill,
      on: (event, listener) => {
        events.on(event, listener);
      },
      once: (event, listener) => {
        events.once(event, listener);
      },
      off: (event, listener) => {
        events.off(event, listener);
      },
    };
    this.#records.set(spawned, record);
    return spawned;
  }

  async executeProbe(input: {
    readonly executablePath: string;
    readonly arguments: readonly string[];
    readonly cwd?: string;
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly timeoutMilliseconds: number;
    readonly signal?: AbortSignal;
  }): Promise<string> {
    if (
      !path.isAbsolute(input.executablePath) ||
      input.arguments.length > 16 ||
      input.arguments.some(
        (value) =>
          value.length === 0 ||
          value.length > 512 ||
          /[\u0000-\u001f\u007f]/u.test(value),
      )
    ) {
      throw new Error("claude_worker_probe_invalid");
    }
    const timeout = boundedDuration(input.timeoutMilliseconds, input.timeoutMilliseconds);
    input.signal?.throwIfAborted();
    const abortController = new AbortController();
    const abortFromCaller = () => abortController.abort(input.signal?.reason);
    input.signal?.addEventListener("abort", abortFromCaller, { once: true });
    if (input.signal?.aborted) abortFromCaller();
    let process: SpawnedProcess;
    try {
      process = this.spawn({
        command: input.executablePath,
        args: [...input.arguments],
        ...(input.cwd ? { cwd: input.cwd } : {}),
        env: { ...(input.environment ?? {}) },
        signal: abortController.signal,
      });
    } catch (error) {
      input.signal?.removeEventListener("abort", abortFromCaller);
      throw error;
    }
    let output = Buffer.alloc(0);
    let outputTooLarge = false;
    process.stdout.on("data", (chunk: Buffer) => {
      if (outputTooLarge) return;
      if (output.byteLength + chunk.byteLength > MAXIMUM_PROBE_OUTPUT_BYTES) {
        outputTooLarge = true;
        abortController.abort(
          new Error("claude_worker_probe_output_too_large"),
        );
        return;
      }
      output = Buffer.concat([output, chunk]);
    });
    try {
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => abortController.abort(new Error("claude_worker_probe_timeout")), timeout);
        timer.unref?.();
        const aborted = () => {
          clearTimeout(timer);
          reject(abortController.signal.reason);
        };
        abortController.signal.addEventListener("abort", aborted, { once: true });
        if (abortController.signal.aborted) aborted();
        process.once("error", error => {
          clearTimeout(timer);
          reject(new Error("claude_worker_probe_failed", { cause: error }));
        });
        // 'exit' proves neither pipe drainage nor a complete probe result.
        const { child } = this.#records.get(process)!;
        child.once("close", (code, signal) => {
          clearTimeout(timer);
          abortController.signal.removeEventListener("abort", aborted);
          if (code !== 0 || signal !== null || !child.stdout.readableEnded) {
            reject(new Error("claude_worker_probe_failed"));
          } else {
            resolve(output.toString("utf8"));
          }
        });
      });
    } finally {
      input.signal?.removeEventListener("abort", abortFromCaller);
      await this.processCleanup(process);
    }
  }

  close(): Promise<void> {
    this.#closed = true;
    return (this.#closePromise ??= this.#closeAll());
  }

  async #closeAll(): Promise<void> {
    const records = [...this.#tracked];
    const results = await Promise.allSettled([
      ...records.map(record => this.#cleanupRecord(record)),
      ...this.#failedLaunches,
    ]);
    await this.#processGroupRegistrar.close();
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) {
      throw new Error("claude_worker_child_cleanup_unproven", {
        cause: failed.reason,
      });
    }
  }

  #cleanupRecord(record: TrackedClaudeProcess): Promise<void> {
    return (record.cleanupPromise ??= this.#performRecordCleanup(record));
  }

  async #performRecordCleanup(record: TrackedClaudeProcess): Promise<void> {
    record.removeAbortListener();
    record.gate.destroy();
    record.child.stdin.end();
    try {
      await record.group.stop({
        gracefulCloseMilliseconds: record.killRequested ? this.#terminateMilliseconds : this.#gracefulCloseMilliseconds,
        terminateMilliseconds: this.#terminateMilliseconds,
        killMilliseconds: this.#killMilliseconds,
      });
      // Drain already-written stdout before closing handles retained by a
      // detached tool. A truncated probe must never qualify a runtime.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          record.drained,
          new Promise<void>(resolve => { timer = setTimeout(resolve, PIPE_DRAIN_MILLISECONDS); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } catch (cause) {
      throw new Error("claude_worker_child_cleanup_unproven", { cause });
    } finally {
      destroyOwnedProcessPipes(record.child);
    }
    // An exit can race an outstanding ACK. Do not unregister a different
    // incarnation, or let close disconnect the registrar before this settles.
    await record.registrationSettled;
    if (record.registeredWithParent) this.#processGroupRegistrar.unregister(record.group.identity);
    record.launch?.complete();
    this.#tracked.delete(record);
  }
}

/** Initiates bounded child cleanup whenever the owning carrier disappears. */
export function bindClaudeSupervisorToWorkerLifetime(input: {
  readonly supervisor: ClaudeChildProcessSupervisor;
  readonly carrier: NodeJS.ReadableStream;
  readonly onCleanupFailure?: (error: unknown) => void;
}): () => void {
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    void input.supervisor
      .close()
      .catch((error) => input.onCleanupFailure?.(error));
  };
  input.carrier.once("end", stop);
  input.carrier.once("close", stop);
  input.carrier.once("error", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return () => {
    input.carrier.removeListener("end", stop);
    input.carrier.removeListener("close", stop);
    input.carrier.removeListener("error", stop);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  };
}

function validateSpawnOptions(options: SpawnOptions): void {
  if (
    !path.isAbsolute(options.command) ||
    (options.cwd !== undefined && !path.isAbsolute(options.cwd)) ||
    options.args.length > 512 ||
    options.args.some(
      (value) => value.length > 32_768 || /[\u0000\r\n]/u.test(value),
    ) ||
    Object.entries(options.env).some(
      ([key, value]) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ||
        (value !== undefined &&
          (value.length > 131_072 || /\u0000/u.test(value))),
    )
  ) {
    throw new Error("claude_worker_spawn_options_invalid");
  }
}

function boundedDuration(value: number | undefined, fallback: number): number {
  const duration = value ?? fallback;
  if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 60_000) {
    throw new Error("claude_worker_cleanup_duration_invalid");
  }
  return duration;
}
