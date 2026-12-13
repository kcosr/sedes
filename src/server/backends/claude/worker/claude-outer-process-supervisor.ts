import {
  registerOwnedProcessGroup,
  type OwnedProcessGroup,
  type OwnedProcessGroupIdentity,
} from "../../../runtime/owned-process-group.js";
import type { ClaudeProcessGroupRegistrar } from "./claude-worker-supervision-ipc.js";

/** Outer status proving an abnormal worker generation left no Claude groups. */
export const CLAUDE_RUNTIME_WORKER_CLEANUP_PROVEN_FAILURE_EXIT_CODE = 72;

/** Retains every admitted CLI group independently of the inner worker's lifetime. */
export class ClaudeOuterProcessSupervisor implements ClaudeProcessGroupRegistrar {
  readonly #processGroups = new Map<number, OwnedProcessGroup>();
  readonly #workerPid: number;
  readonly #gracefulMilliseconds: number;
  readonly #terminateMilliseconds: number;
  readonly #killMilliseconds: number;
  #closePromise: Promise<void> | undefined;

  constructor(options: {
    readonly workerPid: number;
    readonly gracefulMilliseconds?: number;
    readonly terminateMilliseconds?: number;
    readonly killMilliseconds?: number;
  }) {
    this.#workerPid = options.workerPid;
    this.#gracefulMilliseconds = duration(options.gracefulMilliseconds, 2_500);
    this.#terminateMilliseconds = duration(options.terminateMilliseconds, 1_000);
    this.#killMilliseconds = duration(options.killMilliseconds, 1_000);
  }

  get registeredProcessGroupCount(): number {
    return this.#processGroups.size;
  }

  register(group: OwnedProcessGroupIdentity): void {
    if (this.#closePromise || this.#processGroups.has(group.pid)) {
      throw new Error("claude_runtime_worker_process_group_registration_invalid");
    }
    // The gate cannot exec until we have independently verified its identity
    // and parent and acknowledged this exact registration.
    try {
      this.#processGroups.set(group.pid, registerOwnedProcessGroup(group, this.#workerPid));
    } catch (cause) {
      throw new Error("claude_runtime_worker_process_group_registration_invalid", { cause });
    }
  }

  unregister(group: OwnedProcessGroupIdentity): void {
    const registered = this.#processGroups.get(group.pid);
    if (!registered || registered.identity.startTime !== group.startTime || !registered.gone()) {
      throw new Error("claude_runtime_worker_process_group_unregistration_invalid");
    }
    this.#processGroups.delete(group.pid);
  }

  close(): Promise<void> {
    return (this.#closePromise ??= this.#closeAll());
  }

  async #closeAll(): Promise<void> {
    // The inner worker's exit closes each CLI stdin. Give all registered groups
    // that opportunity concurrently, including groups whose leaders exited.
    const results = await Promise.allSettled([...this.#processGroups.values()].map(async group => {
      await group.stop({
        gracefulCloseMilliseconds: this.#gracefulMilliseconds,
        terminateMilliseconds: this.#terminateMilliseconds,
        killMilliseconds: this.#killMilliseconds,
      });
      this.#processGroups.delete(group.identity.pid);
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed) {
      throw new Error("claude_runtime_outer_child_cleanup_unproven", { cause: failed.reason });
    }
  }
}

function duration(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0 || result > 60_000) {
    throw new Error("claude_runtime_worker_cleanup_duration_invalid");
  }
  return result;
}
