import type { Options, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import path from "node:path";
import {
  ClaudeCliProbes,
  type ClaudeQueryInput,
  type ClaudeSdkFacade,
} from "../claude-sdk-facade.js";
import type { ClaudeChildEnvironment } from "../claude-child-environment.js";
import type { ClaudeChildProcessSupervisor } from "./claude-child-process-supervisor.js";

/** Processes launched for one SDK query, with the facade that launches them. */
export interface ClaudeQueryProcessScope {
  readonly sdk: ClaudeSdkFacade;
  /** Wait for bounded shutdown of every CLI group in this scope. */
  close(): Promise<void>;
}

/** Adds owned-process supervision to the official SDK facade used in a worker. */
export class TrackedClaudeSdkFacade extends ClaudeCliProbes implements ClaudeSdkFacade {
  readonly #delegate: ClaudeSdkFacade;
  readonly #supervisor: ClaudeChildProcessSupervisor;

  constructor(input: {
    readonly delegate: ClaudeSdkFacade;
    readonly supervisor: ClaudeChildProcessSupervisor;
  }) {
    super(input.supervisor.executeProbe.bind(input.supervisor));
    this.#delegate = input.delegate;
    this.#supervisor = input.supervisor;
  }

  createQuery(input: ClaudeQueryInput) {
    return this.#createQuery(input, this.#supervisor.spawnClaudeCodeProcess);
  }

  /** Returns a facade whose query processes can be awaited as one scope. */
  createQueryScope(): ClaudeQueryProcessScope {
    const processes: SpawnedProcess[] = [];
    let closed = false;
    const sdk: ClaudeSdkFacade = {
      readCliRelease: (...input) => this.readCliRelease(...input),
      readCliAuthStatus: (...input) => this.readCliAuthStatus(...input),
      createQuery: input => this.#createQuery(input, options => {
        // A late SDK callback must not launch another writer after the query
        // has released its session reservation.
        if (closed) throw new Error("claude_worker_query_scope_closed");
        const process = this.#supervisor.spawnClaudeCodeProcess(options);
        processes.push(process);
        return process;
      }),
      listSessions: (...input) => this.listSessions(...input),
      getSessionInfo: (...input) => this.getSessionInfo(...input),
      getSessionMessages: (...input) => this.getSessionMessages(...input),
      hasSessionTranscript: (...input) => this.hasSessionTranscript(...input),
      renameSession: (...input) => this.renameSession(...input),
    };
    const cleanup = async () => {
      closed = true;
      await Promise.all(processes.map(spawned => this.#supervisor.processCleanup(spawned)));
    };
    return Object.freeze({ sdk, close: cleanup });
  }

  #createQuery(
    input: ClaudeQueryInput,
    spawn: NonNullable<Options["spawnClaudeCodeProcess"]>,
  ) {
    const executablePath = input.options.pathToClaudeCodeExecutable;
    if (
      typeof executablePath !== "string" ||
      !path.isAbsolute(executablePath) ||
      input.options.spawnClaudeCodeProcess !== undefined
    ) {
      throw new Error("claude_worker_query_executable_invalid");
    }
    const options: Options = {
      ...input.options,
      spawnClaudeCodeProcess: (spawnOptions) => {
        if (
          spawnOptions.command !== executablePath &&
          spawnOptions.args.filter((value) => value === executablePath)
            .length !== 1
        ) {
          throw new Error("claude_worker_query_executable_mismatch");
        }
        return spawn(spawnOptions);
      },
    };
    return this.#delegate.createQuery({ ...input, options });
  }

  listSessions(...input: Parameters<ClaudeSdkFacade["listSessions"]>) {
    return this.#delegate.listSessions(...input);
  }

  getSessionInfo(...input: Parameters<ClaudeSdkFacade["getSessionInfo"]>) {
    return this.#delegate.getSessionInfo(...input);
  }

  getSessionMessages(
    ...input: Parameters<ClaudeSdkFacade["getSessionMessages"]>
  ) {
    return this.#delegate.getSessionMessages(...input);
  }

  hasSessionTranscript(...input: Parameters<ClaudeSdkFacade["hasSessionTranscript"]>) {
    return this.#delegate.hasSessionTranscript(...input);
  }

  renameSession(...input: Parameters<ClaudeSdkFacade["renameSession"]>) {
    return this.#delegate.renameSession(...input);
  }
}
