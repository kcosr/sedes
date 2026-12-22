import { attachmentDiagnostic } from "../../../diagnostics/attachment-diagnostics.js";
import type { EnvironmentVariableOverrides } from "../../../../shared/protocol/environment-variables.js";
import { ClaudeHistoryPager } from "../claude-session-history.js";
import { mergeResolvedEnvironment, type ResolvedEnvironmentVariables } from "../../../environment-variables/runtime-environment.js";
import type {
  CanUseTool,
  PermissionResult,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { constants as fsConstants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import {
  SidecarOperationError,
  type SidecarOperationDefinition,
} from "../../../../internal/sidecar-protocol/operation-registry.js";
import { SidecarProtocolDeliveryError } from "../../../../internal/sidecar-protocol/contracts.js";
import { claudeConfigDirectory, resolveClaudeExecutable, type ClaudeChildEnvironment } from "../claude-child-environment.js";
import { snapshotBoundedJson } from "../../../provider-protocol/json/bounded-json-snapshot.js";
import { withAbort } from "../../../runtime/with-abort.js";
import type { ClaudeSdkFacade } from "../claude-sdk-facade.js";
import { ClaudeAccountUsageCache, readClaudeAccountUsage } from "../claude-account-usage-probe.js";
import { probeClaudeSdkDirect } from "../claude-sdk-probe.js";
import { ClaudeSdkSession } from "../claude-sdk-session.js";
import { ClaudeRuntimeCompactError } from "../claude-compact-operation.js";
import {
  CLAUDE_QUERY_NOT_LAUNCHED_CODE_PREFIX,
  claudeLaunchRefusal,
} from "../claude-launch-refusal.js";
import {
  CLAUDE_RUNTIME_CAPABILITY_ID,
  CLAUDE_RUNTIME_MAJOR_VERSION,
  CLAUDE_RUNTIME_MAXIMUM_JSON_BYTES,
  CLAUDE_RUNTIME_MAXIMUM_QUERIES,
  claudeRuntimeCanUseToolOperation,
  claudeRuntimeCanUseToolRequestSchema,
  claudeRuntimeCanUseToolResponseSchema,
  claudeRuntimePermissionResponseAckOperation,
  claudeRuntimeQueryFailedEventSchema,
  claudeRuntimeQueryMessageEventSchema,
  type ClaudeAccountUsageObservation,
  type ClaudeRuntimeV5WorkerHandlers,
} from "./claude-runtime-v5.js";
import type { ClaudeQueryProcessScope } from "./tracked-claude-sdk-facade.js";

export interface ClaudeRuntimeWorkerProtocolPeer {
  call<Request, Response>(
    definition: SidecarOperationDefinition<Request, Response>,
    request: Request,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Response>;
  sendEvent<Payload>(input: {
    readonly capabilityId: string;
    readonly majorVersion: number;
    readonly event: string;
    readonly payload: Payload;
    readonly schema: import("zod").z.ZodType<Payload>;
  }): Promise<void>;
  close(reason: string): Promise<void>;
}

export interface ClaudeRuntimeWorkerHostOptions {
  readonly sdk: ClaudeSdkFacade;
  readonly peer: ClaudeRuntimeWorkerProtocolPeer;
  readonly maximumQueries?: number;
  /**
   * Scopes the processes each query launches. A query's native session stays
   * reserved until its scope settles. Omit only for an SDK that launches no
   * owned processes.
   */
  readonly queryProcessScope?: () => ClaudeQueryProcessScope;
}

type ActiveQuery = {
  readonly queryId: string;
  readonly sessionId: string;
  readonly launch: "new" | "resume" | "fork";
  readonly session: ClaudeSdkSession;
  readonly processes: Pick<ClaudeQueryProcessScope, "close">;
  retired?: Promise<void>;
};

type RuntimeConfiguration = {
  readonly startupEnvironmentVariables?: EnvironmentVariableOverrides;
  readonly startupEnvironment?: ResolvedEnvironmentVariables;
  readonly requestedExecutablePath: string;
  readonly requestedConfigDirectory?: string;
  readonly executablePath: string;
  readonly initializationTimeoutMs: number;
  readonly environment: ClaudeChildEnvironment;
  readonly configDirectory: string;
};

/**
 * Provider-private owner for all SDK and native-store work in one worker
 * generation. The main server communicates with this host only through the
 * closed claude_runtime@5 binding.
 */
export class ClaudeRuntimeWorkerHost {
  readonly handlers: ClaudeRuntimeV5WorkerHandlers;
  readonly #sdk: ClaudeSdkFacade;
  readonly #history = new ClaudeHistoryPager<Awaited<ReturnType<ClaudeRuntimeV5WorkerHandlers["getSessionMessages"]>>["messages"][number]>();
  readonly #peer: ClaudeRuntimeWorkerProtocolPeer;
  readonly #maximumQueries: number;
  readonly #queries = new Map<string, ActiveQuery>();
  /** Native session reservations, held until the owning query's processes are gone. */
  readonly #queryBySessionId = new Map<string, string>();
  readonly #retirements = new Map<string, Promise<void>>();
  readonly #queryProcessScope: () => ClaudeQueryProcessScope;
  readonly #closeController = new AbortController();
  readonly #accountUsageCache = new ClaudeAccountUsageCache();
  #accountRead?: { onDemand: boolean; signal: AbortSignal; promise: Promise<ClaudeAccountUsageObservation | null> };
  #configuration: RuntimeConfiguration | undefined;
  #initializing: Promise<RuntimeConfiguration> | undefined;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: ClaudeRuntimeWorkerHostOptions) {
    const maximumQueries =
      options.maximumQueries ?? CLAUDE_RUNTIME_MAXIMUM_QUERIES;
    if (
      !Number.isSafeInteger(maximumQueries) ||
      maximumQueries <= 0 ||
      maximumQueries > CLAUDE_RUNTIME_MAXIMUM_QUERIES
    ) {
      throw new Error("claude_runtime_query_limit_invalid");
    }
    this.#sdk = options.sdk;
    this.#queryProcessScope =
      options.queryProcessScope ??
      (() => ({ sdk: options.sdk, close: async () => undefined }));
    this.#peer = options.peer;
    this.#maximumQueries = maximumQueries;
    const handlers: ClaudeRuntimeV5WorkerHandlers = {
      initialize: async (request, context) =>
        await this.#initialize(request, context.signal),
      accountUsage: async ({ observationId, onDemand }, context) => ({
        observation: await this.#readAccountUsage(context.signal, observationId, onDemand),
      }),
      probe: async ({ cwd }, context) => await this.#probe(cwd, context.signal),
      listSessions: async (request) => await this.#listSessions(request),
      getSessionInfo: async (request) => await this.#getSessionInfo(request),
      getSessionMessages: async (request) =>
        await this.#getSessionMessages(request),
      hasSessionTranscript: async (request) => {
        this.#assertOpen();
        return {
          present: await this.#sdk.hasSessionTranscript(
            request.sessionId,
            { dir: request.dir },
            this.#configured().environment,
          ),
        };
      },
      renameSession: async (request) => await this.#renameSession(request),
      openQuery: async (request, context) =>
        await this.#openQuery(request, context.signal),
      sendQuery: (request) => this.#sendQuery(request),
      compactQuery: async ({ queryId, ...input }) => {
        try {
          const result = await this.#query(queryId).session.compact(input);
          return result;
        } catch (error) {
          if (!(error instanceof ClaudeRuntimeCompactError)) throw error;
          return { outcome: "failed" as const, code: error.backendCode ?? "claude_compact_failed",
            crossedSubmissionBoundary: error.crossedSubmissionBoundary,
            ...(error.nativeResult ? { nativeResult: error.nativeResult } : {}) };
        }
      },
      compactDisposition: async ({ queryId, ...input }) => this.#query(queryId).session.reconcileCompact(input),
      interruptQuery: async (request, context) => {
        context.signal.throwIfAborted();
        return await this.#interruptQuery(request);
      },
      interruptDisposition: async ({ queryId, operationId }) => ({
        outcome: await this.#query(queryId).session.reconcileInterrupt({ applicationOperationId: operationId, deadlineAt: Date.now() }),
      }),
      cancelQueryInput: async ({ queryId, operationId }, context) => {
        context.signal.throwIfAborted();
        this.#assertOpen();
        return { cancelled: await this.#query(queryId).session.cancelQueuedInput(operationId) };
      },
      setQueryModel: async ({ queryId, model }) => {
        await this.#query(queryId).session.setModel(model ?? undefined);
        return { updated: true as const };
      },
      contextUsage: async ({ queryId }, context) => this.#query(queryId).session.contextUsage(context.signal),
      setQueryEffort: async ({ queryId, effort }) => {
        await this.#query(queryId).session.setEffort(effort ?? undefined);
        return { updated: true as const };
      },
      setQueryPermissionMode: async ({ queryId, permissionMode }) => {
        await this.#query(queryId).session.setPermissionMode(permissionMode);
        return { updated: true as const };
      },
      closeQuery: async ({ queryId }) => {
        await this.#closeQuery(queryId);
        return { closed: true as const };
      },
    };
    this.handlers = Object.freeze(handlers);
  }

  get activeQueryCount(): number {
    return this.#queries.size;
  }

  close(): Promise<void> {
    this.#closed = true;
    this.#history.close();
    this.#accountUsageCache.clear();
    this.#closeController.abort();
    this.#closePromise ??= Promise.allSettled([
      ...[...this.#queries.values()].map(({ session }) => session.close()), this.#accountRead?.promise,
    ]).then(() => {
      this.#queries.clear();
      this.#queryBySessionId.clear();
      this.#retirements.clear();
    });
    return this.#closePromise;
  }

  async #readAccountUsage(signal: AbortSignal, observationId?: string, onDemand = false): Promise<ClaudeAccountUsageObservation | null> {
    this.#assertOpen();
    signal.throwIfAborted();
    if (!onDemand && ![...this.#queries.values()].some(({ session, launch }) =>
      launch !== "fork" && session.initialization && !session.closed)) return null;
    if (observationId !== undefined) return await this.#accountUsageCache.observe(observationId, this.#queries.values());
    const active = this.#accountRead;
    if (active) {
      // A passive probe relies on an admitted conversation for CLI version
      // checks. Drain it before starting a separately verified explicit read.
      const needsReleaseCheck = onDemand && !active.onDemand;
      const observation = await withAbort(active.promise.catch(error => {
        if (!needsReleaseCheck && !active.signal.aborted) throw error;
        return null;
      }), signal);
      signal.throwIfAborted();
      if (needsReleaseCheck || active.signal.aborted) return this.#readAccountUsage(signal, undefined, onDemand);
      // A query may have attached since the first caller's membership check.
      return observation && this.#accountUsageCache.observe(observation.observationId, this.#queries.values());
    }
    const owner = AbortSignal.any([signal, this.#closeController.signal]);
    const promise = this.#sampleAccountUsage(owner, onDemand).finally(() => { this.#accountRead = undefined; });
    this.#accountRead = { onDemand, signal: owner, promise };
    return promise;
  }

  async #sampleAccountUsage(signal: AbortSignal, onDemand: boolean) {
    this.#accountUsageCache.clear();
    const configuration = this.#configured();
    const processes = this.#queryProcessScope();
    // Both attached and on-demand reads use the worker's configured login.
    // A conversation's workspace, tools and stream never participate.
    const sample = await readClaudeAccountUsage({
      sdk: processes.sdk, executablePath: configuration.executablePath, environment: configuration.environment,
      onDemand, signal,
    }).finally(() => processes.close());
    if (this.#closed || signal.aborted || !sample) return null;
    const id = this.#accountUsageCache.store(sample);
    return withAbort(this.#accountUsageCache.observe(id, this.#queries.values()), signal);
  }

  async #probe(cwd: string, signal: AbortSignal) {
    this.#assertOpen();
    const configuration = this.#configured();
    const processes = this.#queryProcessScope();
    const result = await probeClaudeSdkDirect({
      sdk: processes.sdk,
      executablePath: configuration.executablePath,
      cwd,
      timeoutMs: configuration.initializationTimeoutMs,
      environment: configuration.environment,
      signal,
    }).finally(() => processes.close());
    return {
      cliRelease: result.cliRelease,
      account: projectAccount(result.account),
      models: result.models.map(projectModel),
      commands: result.commands.map(projectCommand),
      skillNames: [...result.skillNames],
      terminalCommandNames: [...result.terminalCommandNames],
    };
  }

  async #listSessions(
    request: Parameters<ClaudeRuntimeV5WorkerHandlers["listSessions"]>[0],
  ) {
    this.#assertOpen();
    const sessions = await this.#sdk.listSessions(
      { ...request },
      this.#configured().environment,
    );
    return { sessions: sessions.map(projectSessionInfo) };
  }

  async #getSessionInfo(
    request: Parameters<ClaudeRuntimeV5WorkerHandlers["getSessionInfo"]>[0],
  ) {
    this.#assertOpen();
    const session = await this.#sdk.getSessionInfo(
      request.sessionId,
      request.dir ? { dir: request.dir } : {},
      this.#configured().environment,
    );
    return { session: session ? projectSessionInfo(session) : null };
  }

  async #getSessionMessages(
    request: Parameters<ClaudeRuntimeV5WorkerHandlers["getSessionMessages"]>[0],
  ) {
    this.#assertOpen();
    const { sessionId, offset: _offset, limit: _limit, cursor: _cursor, maintenance: _maintenance, ...options } = request;
    return this.#history.getPage(sessionId, request, async () => {
      const messages = await this.#sdk.getSessionMessages(
        sessionId,
        { ...options },
        this.#configured().environment,
      );
      const projected = messages.map((message) => ({
        type: message.type,
        uuid: message.uuid,
        session_id: message.session_id,
        message: snapshotJson(message.message),
        parent_tool_use_id: message.parent_tool_use_id,
        parent_agent_id: message.parent_agent_id,
        ...(message.type === "assistant" && "thinkingDisplay" in message && message.thinkingDisplay === "updates"
          ? { thinkingDisplay: "updates" as const }
          : {}),
        ...("origin" in message && message.origin !== undefined
          ? { origin: snapshotJson(message.origin) }
          : {}),
        ...("is_meta" in message && message.is_meta === true
          ? { is_meta: true as const }
          : {}),
        ...("sedesAbsorbedMidTurn" in message && message.sedesAbsorbedMidTurn === true
          ? { sedesAbsorbedMidTurn: true as const }
          : {}),
        ...("timestamp" in message && typeof message.timestamp === "string"
          ? { timestamp: message.timestamp }
          : {}),
        ...("isCompactSummary" in message && message.isCompactSummary === true
          ? { isCompactSummary: true as const }
          : {}),
        ...("isQueuedCommand" in message && message.isQueuedCommand === true
          ? { isQueuedCommand: true as const }
          : {}),
      }));
      return projected;
    });
  }

  async #renameSession(
    request: Parameters<ClaudeRuntimeV5WorkerHandlers["renameSession"]>[0],
  ) {
    this.#assertOpen();
    await this.#sdk.renameSession(
      request.sessionId,
      request.title,
      { dir: request.dir },
      this.#configured().environment,
    );
    return { renamed: true as const };
  }

  async #openQuery(
    request: Parameters<ClaudeRuntimeV5WorkerHandlers["openQuery"]>[0],
    signal: AbortSignal,
  ) {
    this.#assertOpen();
    signal.throwIfAborted();
    const retirement = this.#retirements.get(request.sessionId);
    if (retirement) {
      // A retired query's Claude process may still be writing this native
      // session. Never start a second writer before its group is proven gone.
      try {
        await raceAgainstAbort(retirement, signal);
      } catch (error) {
        signal.throwIfAborted();
        throw new SidecarOperationError(
          "claude_runtime_session_cleanup_unproven",
          false,
          { cause: error },
        );
      }
      this.#assertOpen();
      signal.throwIfAborted();
    }
    if (
      this.#queries.has(request.queryId) ||
      this.#queryBySessionId.has(request.sessionId)
    ) {
      throw new SidecarOperationError("claude_runtime_query_duplicate");
    }
    if (this.#queries.size >= this.#maximumQueries) {
      throw new SidecarOperationError(
        "claude_runtime_query_capacity_exceeded",
        true,
      );
    }
    const queryId = request.queryId;
    const configuration = this.#configured();
    const executionEnvironment = mergeResolvedEnvironment(configuration.environment, request.executionEnvironment ?? {});
    let query!: ActiveQuery;
    const processes = this.#queryProcessScope();
    const permissionResponseAdoption = new Map<string, boolean>();
    const canUseTool = request.enableCanUseTool
      ? this.#remoteCanUseTool(queryId, permissionResponseAdoption)
      : undefined;
    const session = new ClaudeSdkSession({
      sdk: processes.sdk,
      executablePath: configuration.executablePath,
      initializationTimeoutMs: configuration.initializationTimeoutMs,
      sessionId: request.sessionId,
      cwd: request.cwd,
      launch: request.launch,
      ...(request.launch === "fork"
        ? {
            sourceSessionId: request.sourceSessionId,
            resumeSessionAt: request.resumeSessionAt,
          }
        : {}),
      ...(request.title ? { title: request.title } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.permissionMode
        ? { permissionMode: request.permissionMode }
        : {}),
      ...(request.allowDangerouslySkipPermissions
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      ...(canUseTool ? { canUseTool } : {}),
      ...(canUseTool
        ? {
            onPermissionResponseDelivered: async (identity) => {
              const key = permissionResponseKey(
                identity.requestId,
                identity.toolUseID,
              );
              const adopted = permissionResponseAdoption.get(key) ?? true;
              permissionResponseAdoption.delete(key);
              try {
                await this.#peer.call(
                  claudeRuntimePermissionResponseAckOperation,
                  {
                    queryId,
                    requestId: identity.requestId,
                    toolUseID: identity.toolUseID,
                    adopted,
                  },
                );
              } catch (error) {
                await this.#peer
                  .close("claude_runtime_permission_acknowledgement_failed")
                  .catch(() => undefined);
                throw error;
              }
            },
          }
        : {}),
      environment: Object.freeze({
        ...executionEnvironment,
        ...request.environment,
        ...(request.environment.PATH
          ? { PATH: request.environment.PATH.split(path.delimiter)[0]! + (executionEnvironment.PATH ? path.delimiter + executionEnvironment.PATH : "") }
          : {}),
      }),
      ...(request.agentToolMcp ? { agentToolMcp: request.agentToolMcp } : {}),
      onMessage: async (message) => {
        await this.#peer.sendEvent({
          capabilityId: CLAUDE_RUNTIME_CAPABILITY_ID,
          majorVersion: CLAUDE_RUNTIME_MAJOR_VERSION,
          event: "query.message",
          schema: claudeRuntimeQueryMessageEventSchema,
          payload: {
            queryId,
            message,
          } as unknown as Parameters<
            typeof claudeRuntimeQueryMessageEventSchema.parse
          >[0] &
            ReturnType<typeof claudeRuntimeQueryMessageEventSchema.parse>,
        });
      },
      onFailure: (error) => {
        attachmentDiagnostic("claude_worker_query_failed", { pid: process.pid, parentPid: process.ppid, nativeSessionId: request.sessionId }, error);
        if (this.#queries.get(queryId) !== query) return;
        void this.#retireQuery(query).catch(() => {
          // Unproven cleanup keeps the session reserved and is worker-fatal.
        });
        void this.#peer
          .sendEvent({
            capabilityId: CLAUDE_RUNTIME_CAPABILITY_ID,
            majorVersion: CLAUDE_RUNTIME_MAJOR_VERSION,
            event: "query.failed",
            schema: claudeRuntimeQueryFailedEventSchema,
            payload: { queryId, code: "claude_runtime_query_failed" },
          })
          .catch(() =>
            this.#peer.close("claude_runtime_event_delivery_failed"),
          );
      },
    });
    query = { queryId, sessionId: request.sessionId, launch: request.launch, session, processes };
    this.#queries.set(queryId, query);
    this.#queryBySessionId.set(request.sessionId, queryId);
    try {
      const initialization = await raceAgainstAbort(session.start(), signal);
      signal.throwIfAborted();
      const startupProbeUuid = session.startupProbeUuid;
      if (!startupProbeUuid) {
        throw new Error("claude_runtime_startup_probe_identity_missing");
      }
      return {
        queryId,
        startupProbeUuid,
        initialization: {
          models: initialization.models.map(projectModel),
          commands: initialization.commands.map(projectCommand),
          skillNames: [...initialization.skillNames],
          terminalCommandNames: [...initialization.terminalCommandNames],
          account: projectAccount(initialization.account),
          ...(initialization.actualModel
            ? { actualModel: initialization.actualModel }
            : {}),
          actualPermissionMode: initialization.actualPermissionMode,
          cliRelease: initialization.cliRelease,
        },
      };
    } catch (error) {
      void this.#retireQuery(query).catch(() => undefined);
      await session.close().catch(() => undefined);
      // Closing settles a pending start. If no query exists by then, the
      // failure preceded any Claude Code launch and wrote no transcript.
      if (!session.launched) {
        throw new SidecarOperationError(
          `${CLAUDE_QUERY_NOT_LAUNCHED_CODE_PREFIX}_${claudeLaunchRefusal(error)}`,
          false,
          { cause: error },
        );
      }
      throw error;
    }
  }

  async #sendQuery(
    request: Parameters<ClaudeRuntimeV5WorkerHandlers["sendQuery"]>[0],
  ) {
    this.#assertOpen();
    if (
      typeof request.content !== "string" &&
      !Array.isArray(request.content)
    ) {
      throw new SidecarOperationError("claude_runtime_query_content_invalid");
    }
    await this.#query(request.queryId).session.send({
      operationId: request.operationId,
      ...(request.priority ? { priority: request.priority } : {}),
      content: request.content as SDKUserMessage["message"]["content"],
      ...(request.shouldQuery !== undefined
        ? { shouldQuery: request.shouldQuery }
        : {}),
    });
    return { accepted: true as const };
  }

  async #interruptQuery(request: { queryId: string; operationId: string; timeoutMilliseconds: number }) {
    this.#assertOpen();
    const receipt = await this.#query(request.queryId).session.interrupt({
      applicationOperationId: request.operationId, deadlineAt: Date.now() + request.timeoutMilliseconds,
    });
    return {
      receipt: receipt
        ? {
            still_queued: [...receipt.still_queued],
            ...(receipt.cancelled ? { cancelled: [...receipt.cancelled] } : {}),
          }
        : null,
    };
  }

  async #closeQuery(queryId: string): Promise<void> {
    this.#assertOpen();
    const query = this.#queries.get(queryId);
    if (!query) return;
    await this.#retireQuery(query);
  }

  #remoteCanUseTool(
    queryId: string,
    permissionResponseAdoption: Map<string, boolean>,
  ): CanUseTool {
    return async (toolName, input, options): Promise<PermissionResult> => {
      try {
        // Provenance is descriptive, not permission authority. Omit invalid
        // labels before transport rather than taking down the worker peer.
        const mcpServer = claudeRuntimeCanUseToolRequestSchema.shape.options.shape
          .mcpServer.safeParse(options.mcpServer);
        const request = claudeRuntimeCanUseToolRequestSchema.parse({
          queryId,
          toolName,
          input,
          options: {
            ...(options.suggestions
              ? { suggestions: options.suggestions }
              : {}),
            ...(options.blockedPath
              ? { blockedPath: options.blockedPath }
              : {}),
            ...(options.decisionReason
              ? { decisionReason: options.decisionReason }
              : {}),
            ...(options.defaultToNo !== undefined
              ? { defaultToNo: options.defaultToNo }
              : {}),
            ...(options.suppressAlwaysAllowRule !== undefined
              ? { suppressAlwaysAllowRule: options.suppressAlwaysAllowRule }
              : {}),
            ...(mcpServer.success && mcpServer.data
              ? { mcpServer: mcpServer.data }
              : {}),
            ...(options.title ? { title: options.title } : {}),
            ...(options.displayName
              ? { displayName: options.displayName }
              : {}),
            ...(options.description
              ? { description: options.description }
              : {}),
            toolUseID: options.toolUseID,
            ...(options.agentID ? { agentID: options.agentID } : {}),
            requestId: options.requestId,
            ...(options.matchedAskRule
              ? { matchedAskRule: options.matchedAskRule }
              : {}),
          },
        });
        const response = await this.#peer.call(
          claudeRuntimeCanUseToolOperation,
          request,
          { signal: options.signal },
        );
        return claudeRuntimeCanUseToolResponseSchema.parse(
          response,
        ) as PermissionResult;
      } catch (error) {
        permissionResponseAdoption.set(
          permissionResponseKey(options.requestId, options.toolUseID),
          false,
        );
        if (!isSignalCancellation(error, options.signal)) {
          void this.#peer.close("claude_runtime_permission_delivery_failed");
        }
        return {
          behavior: "deny",
          message: "Permission request unavailable.",
          toolUseID: options.toolUseID,
          decisionClassification: "user_reject",
        };
      }
    };
  }

  #query(queryId: string): ActiveQuery {
    this.#assertOpen();
    const query = this.#queries.get(queryId);
    if (!query) {
      throw new SidecarOperationError("claude_runtime_query_not_found");
    }
    return query;
  }

  async #initialize(
    request: Parameters<ClaudeRuntimeV5WorkerHandlers["initialize"]>[0],
    signal: AbortSignal,
  ): Promise<{ readonly initialized: true; readonly configDirectory: string }> {
    this.#assertOpen();
    signal.throwIfAborted();
    const existing = this.#configuration;
    if (existing) {
      assertSameConfiguration(existing, request);
      return {
        initialized: true as const,
        configDirectory: existing.configDirectory,
      };
    }
    if (!this.#initializing) {
      let initializing!: Promise<RuntimeConfiguration>;
      initializing = verifyRuntimeConfiguration(request).catch((error) => {
        if (this.#initializing === initializing) this.#initializing = undefined;
        throw error;
      });
      this.#initializing = initializing;
    }
    const configuration = await raceAgainstAbort(this.#initializing, signal);
    signal.throwIfAborted();
    assertSameConfiguration(configuration, request);
    this.#configuration ??= configuration;
    const configOverride = configuration.environment.CLAUDE_CONFIG_DIR;
    if (configOverride === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configOverride;
    return {
      initialized: true as const,
      configDirectory: configuration.configDirectory,
    };
  }

  #configured(): RuntimeConfiguration {
    const configuration = this.#configuration;
    if (!configuration) {
      throw new SidecarOperationError("claude_runtime_not_initialized");
    }
    return configuration;
  }

  /**
   * Makes the query unaddressable now, closes it, and releases its native
   * session only after each registered group is proven gone. Unproven
   * cleanup keeps the session reserved for the rest of this generation.
   */
  #retireQuery(query: ActiveQuery): Promise<void> {
    if (this.#queries.get(query.queryId) === query) {
      this.#queries.delete(query.queryId);
    }
    if (query.retired) return query.retired;
    const retired = query.session
      .close()
      .finally(() => query.processes.close());
    query.retired = retired;
    if (this.#queryBySessionId.get(query.sessionId) === query.queryId) {
      this.#retirements.set(query.sessionId, retired);
    }
    retired.then(
      () => {
        if (this.#queryBySessionId.get(query.sessionId) === query.queryId) {
          this.#queryBySessionId.delete(query.sessionId);
        }
        if (this.#retirements.get(query.sessionId) === retired) {
          this.#retirements.delete(query.sessionId);
        }
      },
      () => undefined,
    );
    return retired;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new SidecarOperationError("claude_runtime_worker_closed");
    }
  }
}

function permissionResponseKey(requestId: string, toolUseID: string): string {
  return JSON.stringify([requestId, toolUseID]);
}

function isSignalCancellation(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  return (
    error === signal.reason ||
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof SidecarProtocolDeliveryError &&
      error.message === "sidecar_request_cancelled")
  );
}

async function verifyRuntimeConfiguration(request: {
  readonly executablePath: string;
  readonly configDirectory?: string;
  readonly initializationTimeoutMs: number;
  readonly startupEnvironmentVariables?: EnvironmentVariableOverrides;
  readonly startupEnvironment?: ResolvedEnvironmentVariables;
}): Promise<RuntimeConfiguration> {
  // Native defaults resolve inside the execution-host worker. The desired
  // omission remains distinct from an explicit override after initialization.
  const configOverride = request.configDirectory ?? process.env.CLAUDE_CONFIG_DIR;
  const requestedConfigDirectory = request.configDirectory ?? claudeConfigDirectory(process.env);
  const executablePath = await resolveClaudeExecutable(request.executablePath);
  const [executableMetadata, configRealPath] = await Promise.all([
    lstat(executablePath).catch(() => undefined),
    realpath(requestedConfigDirectory).catch(() => ""),
  ]);
  // Canonicalize native defaults for ownership checks without turning them
  // into an explicit override: Claude's native default behavior depends on
  // CLAUDE_CONFIG_DIR remaining unset. Explicit overrides must be canonical.
  const configMetadata = await lstat(configRealPath).catch(() => undefined);
  if (!executableMetadata?.isFile() || executableMetadata.isSymbolicLink()) {
    throw new SidecarOperationError("claude_runtime_executable_invalid");
  }
  try {
    await access(executablePath, fsConstants.X_OK);
  } catch {
    throw new SidecarOperationError("claude_runtime_executable_invalid");
  }
  const uid = process.getuid?.();
  if (
    !Number.isSafeInteger(uid) ||
    uid! < 0 ||
    (request.configDirectory !== undefined && configRealPath !== request.configDirectory) ||
    !configMetadata?.isDirectory() ||
    configMetadata.isSymbolicLink() ||
    configMetadata.uid !== uid ||
    (configMetadata.mode & 0o002) !== 0
  ) {
    throw new SidecarOperationError("claude_runtime_config_directory_invalid");
  }
  return Object.freeze({
    startupEnvironmentVariables: request.startupEnvironmentVariables,
    requestedExecutablePath: request.executablePath,
    ...(request.configDirectory === undefined ? {} : { requestedConfigDirectory: request.configDirectory }),
    executablePath,
    initializationTimeoutMs: request.initializationTimeoutMs,
    environment: mergeResolvedEnvironment(workerBaseEnvironment(configOverride === undefined ? undefined : configRealPath), request.startupEnvironment ?? {}),
    configDirectory: configRealPath,
  });
}

function workerBaseEnvironment(
  configDirectory: string | undefined,
): ClaudeChildEnvironment {
  const result: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const name of [
    "HOME",
    "PATH",
    "LANG",
    "TMPDIR",
    "USER",
    "LOGNAME",
  ] as const) {
    const value = process.env[name];
    if (
      value !== undefined &&
      value.length <= 16_384 &&
      !/[\u0000\r\n]/u.test(value)
    ) {
      result[name] = value;
    }
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (
      name.startsWith("LC_") &&
      value !== undefined &&
      value.length <= 128 &&
      /^[A-Za-z0-9_@.+-]*$/u.test(value)
    ) {
      result[name] = value;
    }
  }
  if (configDirectory !== undefined) result.CLAUDE_CONFIG_DIR = configDirectory;
  return Object.freeze(result);
}

function assertSameConfiguration(
  configuration: RuntimeConfiguration,
  request: {
    readonly executablePath: string;
    readonly configDirectory?: string;
    readonly initializationTimeoutMs: number;
    readonly startupEnvironmentVariables?: EnvironmentVariableOverrides;
    readonly startupEnvironment?: ResolvedEnvironmentVariables;
  },
): void {
  if (
    configuration.requestedExecutablePath !== request.executablePath ||
    configuration.requestedConfigDirectory !== request.configDirectory ||
    configuration.initializationTimeoutMs !== request.initializationTimeoutMs ||
    JSON.stringify(configuration.startupEnvironmentVariables ?? {}) !== JSON.stringify(request.startupEnvironmentVariables ?? {})
  ) {
    throw new SidecarOperationError("claude_runtime_initialization_mismatch");
  }
}

function projectAccount(account: {
  readonly subscriptionType?: string;
  readonly tokenSource?: string;
  readonly apiKeySource?: string;
  readonly apiProvider?:
    | "firstParty"
    | "bedrock"
    | "vertex"
    | "foundry"
    | "anthropicAws"
    | "anthropicGoogleCloud"
    | "mantle"
    | "gateway";
}) {
  return {
    ...(account.subscriptionType
      ? { subscriptionType: account.subscriptionType }
      : {}),
    ...(account.tokenSource ? { tokenSource: account.tokenSource } : {}),
    ...(account.apiKeySource ? { apiKeySource: account.apiKeySource } : {}),
    ...(account.apiProvider ? { apiProvider: account.apiProvider } : {}),
  };
}

function projectModel(model: {
  readonly value: string;
  readonly resolvedModel?: string;
  readonly displayName: string;
  readonly description: string;
  readonly supportsEffort?: boolean;
  readonly supportedEffortLevels?: readonly (
    "low" | "medium" | "high" | "xhigh" | "max"
  )[];
  readonly supportsAdaptiveThinking?: boolean;
  readonly supportedDialogKinds?: readonly string[];
}) {
  return {
    value: model.value,
    ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
    displayName: model.displayName,
    description: model.description,
    ...(model.supportsEffort !== undefined
      ? { supportsEffort: model.supportsEffort }
      : {}),
    ...(model.supportedEffortLevels
      ? { supportedEffortLevels: [...model.supportedEffortLevels] }
      : {}),
    ...(model.supportsAdaptiveThinking !== undefined
      ? { supportsAdaptiveThinking: model.supportsAdaptiveThinking }
      : {}),
    ...(model.supportedDialogKinds
      ? { supportedDialogKinds: [...model.supportedDialogKinds] }
      : {}),
  };
}

function projectCommand(command: {
  readonly name: string;
  readonly description: string;
  readonly argumentHint: string;
  readonly aliases?: readonly string[];
  readonly builtin?: boolean;
}) {
  return {
    name: command.name,
    description: command.description,
    argumentHint: command.argumentHint,
    ...(command.aliases ? { aliases: [...command.aliases] } : {}),
    ...(command.builtin !== undefined ? { builtin: command.builtin } : {}),
  };
}

function projectSessionInfo(session: {
  readonly sessionId: string;
  readonly summary: string;
  readonly lastModified: number;
  readonly fileSize?: number;
  readonly customTitle?: string;
  readonly firstPrompt?: string;
  readonly gitBranch?: string;
  readonly cwd?: string;
  readonly tag?: string;
  readonly createdAt?: number;
}) {
  return {
    sessionId: session.sessionId,
    summary: session.summary,
    lastModified: session.lastModified,
    ...(session.fileSize !== undefined ? { fileSize: session.fileSize } : {}),
    ...(session.customTitle ? { customTitle: session.customTitle } : {}),
    ...(session.firstPrompt ? { firstPrompt: session.firstPrompt } : {}),
    ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
    ...(session.cwd ? { cwd: session.cwd } : {}),
    ...(session.tag ? { tag: session.tag } : {}),
    ...(session.createdAt !== undefined
      ? { createdAt: session.createdAt }
      : {}),
  };
}

function snapshotJson(value: unknown) {
  return snapshotBoundedJson(value, {
    maximumDepth: 64,
    maximumObjectProperties: 16_384,
    maximumArrayItems: 262_144,
    maximumStringBytes: 64 * 1024 * 1024,
    maximumTotalNodes: 1_000_000,
    maximumEncodedBytes: CLAUDE_RUNTIME_MAXIMUM_JSON_BYTES,
  });
}

async function raceAgainstAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("operation_aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
