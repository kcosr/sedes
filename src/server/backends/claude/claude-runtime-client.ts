import type { ClaudeAccountUsageObservation } from "./worker/claude-runtime-v5.js";
export type { ClaudeAccountUsageObservation } from "./worker/claude-runtime-v5.js";
import type { InterruptConversationInput, PrepareConversationArchiveInput } from "../contracts.js";
import type { ClaudeRuntimeCompactDisposition, ClaudeRuntimeCompactInput, ClaudeRuntimeCompactResult } from "./claude-compact-operation.js";
export { ClaudeRuntimeCompactError, type ClaudeRuntimeCompactDisposition, type ClaudeRuntimeCompactInput, type ClaudeRuntimeCompactResult, type ClaudeCompactUsageReceipt } from "./claude-compact-operation.js";
import type { ResolvedEnvironmentVariables } from "../../environment-variables/runtime-environment.js";
import type { BackgroundActivity } from "../../../shared/protocol/background-activity.js";
import type { ClaudeContextUsage } from "./claude-context-usage.js";
import { ClaudeHistoryPager, readClaudeSessionHistory, type ClaudeHistoryPage, type ClaudeHistoryPageOptions } from "./claude-session-history.js";
import type {
  EffortLevel,
  PermissionMode,
  SDKControlInterruptResponse,
  SDKMessage,
  SDKUserMessage,
  SessionMessage,
  SDKSessionInfo,
  ListSessionsOptions,
  GetSessionInfoOptions,
  GetSessionMessagesOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ClaudePermissionResponseIdentity,
  ClaudeSdkSessionInitialization,
} from "./claude-sdk-session.js";
import type {
  ClaudeCliAuthStatus,
  ClaudeSdkFacade,
} from "./claude-sdk-facade.js";
import { ClaudeSdkSession } from "./claude-sdk-session.js";
import type { ClaudeSafeSkill } from "./claude-skills.js";
import type {
  ClaudeRuntimeVersionWarning,
  VerifiedClaudeRuntimeVersion,
} from "./claude-release-guard.js";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeRuntimeAgentToolMcp } from "./worker/claude-runtime-v5.js";
import {
  runClaudeForkLaunch,
  type ClaudeRuntimeForkOptions,
  type ClaudeRuntimeForkResult,
} from "./claude-fork-launch.js";

export type { ClaudeRuntimeForkOptions, ClaudeRuntimeForkResult };

export interface ClaudeRuntimeProbeInput {
  readonly executablePath: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /**
   * Controls whether a generation-scoped runtime probe cache may satisfy this
   * request. Defaults to `"bypass"` so health checks and explicit refreshes
   * always probe live; `"allow"` permits reuse within a live worker generation.
   */
  readonly cache?: "allow" | "bypass";
  readonly onNewerVersion?: (warning: ClaudeRuntimeVersionWarning) => void;
  readonly onVersionAssessment?: (
    assessment: VerifiedClaudeRuntimeVersion,
  ) => void;
}

export interface ClaudeRuntimeProbeResult {
  readonly cliRelease: string;
  readonly account: ClaudeSdkSessionInitialization["account"];
  readonly models: ClaudeSdkSessionInitialization["models"];
  readonly commands: ClaudeSdkSessionInitialization["commands"];
  readonly skillNames: readonly string[];
  readonly terminalCommandNames: readonly string[];
}

export type ClaudeArchiveSnapshotSink = (
  snapshot: import("../../../shared/protocol/backend.js").BackendConversationSnapshot,
  completedTurnIds: readonly string[],
) => void;

export interface ClaudeRuntimeSessionOptions {
  /** Host authority checked after worker initialization, before opening the native query. */
  readonly assertLaunchAdmission?: () => void;
  /** The durable Sedes binding for an application-owned query. Native callers
   * without an application binding retain their exact launch authority. */
  readonly applicationThreadId?: string;
  readonly executionEnvironment?: ResolvedEnvironmentVariables;
  readonly executablePath: string;
  readonly initializationTimeoutMs: number;
  readonly sessionId: string;
  readonly cwd: string;
  readonly launch: "new" | "resume" | "fork";
  readonly sourceSessionId?: string;
  readonly resumeSessionAt?: string;
  readonly title?: string;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly permissionMode?: PermissionMode;
  readonly allowDangerouslySkipPermissions?: true;
  readonly canUseTool?: CanUseTool;
  readonly onPermissionResponseDelivered?: (
    response: ClaudePermissionResponseIdentity,
  ) => void | Promise<void>;
  readonly onPermissionResponseDeliveryFailed?: (
    response: ClaudePermissionResponseIdentity & { readonly error: unknown },
  ) => void | Promise<void>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Native Sedes tools; exclusive with CLI variables in `environment`. */
  readonly agentToolMcp?: ClaudeRuntimeAgentToolMcp;
  readonly onNewerVersion?: (warning: ClaudeRuntimeVersionWarning) => void;
  readonly onVersionAssessment?: (
    assessment: VerifiedClaudeRuntimeVersion,
  ) => void;
  readonly onVersionAssessmentFailed?: () => void;
  readonly onMessage: (message: SDKMessage, evidence?: {
    readonly archiveOwnerEvent?: boolean;
    /** This frame cannot attest a continuously observed background launch or wake. */
    readonly incompleteReplyObservation?: true;
    readonly consumedTurnRootUuid?: string;
    /** Retained delivery captured before this main-side attachment was live. */
    readonly completionProvenance?: "recovered";
  }) => void | false | Promise<void | false>;
  readonly onFailure?: (error: unknown) => void;
  /** Contiguous observation of this parent query ended, even if the same worker can be reattached. */
  readonly onObservationLost?: () => void;
  /** A retained client attached to a newly created native query owner. */
  readonly onControlAuthorityChanged?: () => void;
}

/**
 * What a service-owned delivery owner knows about one input. `cancelled`:
 * Claude admitted it, then withdrew it with a `cancelled` lifecycle frame
 * before it started, so it never ran. `not_sent`: it never reached Claude.
 */
export type ClaudeSubmissionDisposition =
  | "submitted" | "session_ended" | "not_sent" | "cancelled" | "unknown";

/** Provider-private live query contract implemented identically over local and SSH workers. */
export interface ClaudeRuntimeSession {
  readonly closed: boolean;
  /**
   * In-process sessions only: false while no Claude Code query exists, so a
   * failed start that leaves it false launched no provider process.
   */
  readonly launched?: boolean;
  /** A service-owned query and CLI ingress survive individual SSH carriers. */
  readonly lifetime?: "persistent_service";
  /** True when start attached to a service-owned query already running. */
  readonly reattached?: boolean;
  /** Current inventory observed by the persistent owner, including known empty startup. */
  readonly backgroundActivity?: BackgroundActivity;
  /** Runtime-private task identities awaiting their terminal notification. */
  readonly pendingBackgroundTaskIds?: readonly string[];
  /** Last effort successfully applied by the owning runtime, when known. */
  readonly confirmedEffort?: EffortLevel | null;
  /** Wait for replay delivered before the initial application snapshot. */
  flushMessages?(): Promise<void>;
  readonly initialization: ClaudeSdkSessionInitialization | undefined;
  readonly startupProbeUuid: string | undefined;
  readonly safeSkills: readonly ClaudeSafeSkill[];
  start(): Promise<ClaudeSdkSessionInitialization>;
  /** Await transport admission when asynchronous; native acceptance still requires correlated output. */
  send(input: {
    readonly operationId: string;
    readonly content: SDKUserMessage["message"]["content"];
    readonly shouldQuery?: boolean;
    readonly priority?: "next";
  }): void | Promise<void>;
  /** A dedicated native local command, never an ordinary user turn. */
  compact(input: ClaudeRuntimeCompactInput): Promise<ClaudeRuntimeCompactResult>;
  /** Exact retained operation evidence; never reissues the command. */
  reconcileCompact(input: ClaudeRuntimeCompactInput): Promise<ClaudeRuntimeCompactDisposition>;
  /**
   * A service-owned session's owner first withdraws every Sedes input it holds
   * that Claude has not started, as Stop requires, including inputs an earlier
   * main attachment sent. Otherwise this interrupts only.
   */
  interrupt(input: InterruptConversationInput): Promise<SDKControlInterruptResponse | undefined>;
  reconcileInterrupt?(input: InterruptConversationInput): Promise<"accepted" | "unknown">;
  /**
   * Asks Claude to withdraw one input it admitted but has not started. Claude
   * closes a withdrawn input with a `command_lifecycle` `cancelled` frame
   * before any `started`; only that frame is evidence. The boolean is Claude's
   * own answer and proves nothing: `false` also covers an input it will still
   * withdraw at dequeue, one it is folding into the turn, or one it started.
   *
   * Present exactly when the caller owns the query's inputs
   * ({@link ClaudeOwnedRuntimeSession}), so Stop withdraws them itself before
   * the interrupt. A service-owned session omits it: its owner outlives main's
   * attachments and withdraws on `interrupt`.
   */
  cancelQueuedInput?(operationId: string, input?: Pick<InterruptConversationInput, "deadlineAt" | "signal">): Promise<boolean>;
  setModel(model?: string): Promise<void>;
  setEffort(effort?: EffortLevel): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  contextUsage(signal?: AbortSignal): Promise<ClaudeContextUsage>;
  close(options?: { readonly reason: "evicted" }): Promise<void>;
}

/**
 * A query whose inputs its caller owns, so the caller withdraws unstarted
 * inputs itself on Stop: a local query lives exactly as long as the handle
 * that opened it, and a persistent owner holds the queries it serves.
 */
export interface ClaudeOwnedRuntimeSession extends ClaudeRuntimeSession {
  cancelQueuedInput(operationId: string, input?: Pick<InterruptConversationInput, "deadlineAt" | "signal">): Promise<boolean>;
}

/** Read-only replay using one already admitted query and its scoped history. */
export interface ClaudeArchiveRecoveryCut {
  createSession(options: ClaudeRuntimeSessionOptions): ClaudeRuntimeSession;
  readHistory(): Promise<readonly SessionMessage[]>;
}

/** Only an explicit quota refresh can wake a worker without a live conversation. */
export interface ClaudeQuotaRefresh {
  readonly onDemand: true;
  readonly assertAdmission?: () => void;
}

/**
 * Semantic Claude runtime boundary. Implementations may cross a process or SSH
 * carrier, but SDK Query objects, callbacks, streams, and filesystem helpers do
 * not cross this interface.
 */
export interface ClaudeRuntimeClient {
  /** Apply only the pinned, unloaded owner’s exact retained cut before ordinary delivery. */
  recoverArchiveBeforeOpen?(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly applicationThreadId: string;
    apply(cut: ClaudeArchiveRecoveryCut, settle: ClaudeArchiveSnapshotSink): Promise<void>;
  }): Promise<void>;
  /** Observe and apply only an existing application-bound query on its original host. */
  prepareArchive?(input: {
    readonly sessionId: string;
    readonly applicationThreadId: string;
    readonly cwd: string;
    readonly signal: AbortSignal;
    readonly retainedOwner: string | undefined;
    readonly onStage?: PrepareConversationArchiveInput["onStage"];
    markObserved(): void;
    markRetained(owner: string): void;
    markSettled(owner: string): void;
    apply(cut: ClaudeArchiveRecoveryCut): Promise<void>;
  }): Promise<"released" | "busy" | "offline">;
  /** An observation ID only rechecks membership against the resident worker’s unexpired sample. */
  readAccountUsage(signal: AbortSignal, observationId?: string, refresh?: ClaudeQuotaRefresh): Promise<ClaudeAccountUsageObservation | null>;
  startupEnvironmentState?(): Promise<"not_started" | "started" | "unknown">;
  submissionDisposition?(input: {
    readonly sessionId: string;
    readonly operationId: string;
    readonly cwd: string;
  }): Promise<ClaudeSubmissionDisposition>;
  probe(input: ClaudeRuntimeProbeInput): Promise<ClaudeRuntimeProbeResult>;
  /**
   * Service-owned runtimes only: retire a query no attachment attends, unless
   * work is outstanding. Local queries never outlive their handle.
   */
  retireSession?(input: { readonly sessionId: string; readonly cwd: string }): Promise<"retired" | "absent" | "busy" | "undelivered">;
  createSession(options: ClaudeRuntimeSessionOptions): ClaudeRuntimeSession;
  /**
   * One locked-down fork launch that copies the retained source prefix into
   * the reserved child and exits before returning. It is never adopted as a
   * conversation runtime; failures carry `claude-fork-launch.ts` codes.
   */
  forkSession(options: ClaudeRuntimeForkOptions): Promise<ClaudeRuntimeForkResult>;
  listSessions(
    options: ListSessionsOptions,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<SDKSessionInfo[]>;
  getSessionInfo(
    sessionId: string,
    options: GetSessionInfoOptions,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<SDKSessionInfo | undefined>;
  getSessionMessages(
    sessionId: string,
    options: GetSessionMessagesOptions,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<SessionMessage[]>;
  getSessionMessagesPage(
    sessionId: string,
    options: ClaudeHistoryPageOptions,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<ClaudeHistoryPage>;
  /**
   * Native existence, independent of session metadata: the SDK reports no
   * info for a transcript holding only Sedes' startup message.
   */
  hasSessionTranscript(
    sessionId: string,
    options: { readonly dir: string },
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<boolean>;
  renameSession(
    sessionId: string,
    title: string,
    options: { readonly dir: string },
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<void>;
}

/** A runtime whose queries' inputs their caller owns: local workers, including the one a persistent owner runs. */
export interface ClaudeOwnedRuntimeClient extends ClaudeRuntimeClient {
  /** True only after no native generation, pending operation or history acquisition can survive disposal. */
  emptyAfterCleanup?(): boolean;
  disposeEmpty?(): void;
  createSession(options: ClaudeRuntimeSessionOptions): ClaudeOwnedRuntimeSession;
}

/**
 * Direct-SDK adapter for worker-host code and provider fakes. Production Sedes
 * composition uses the managed worker client, never this adapter.
 */
export class ClaudeSdkRuntimeAdapter implements ClaudeRuntimeClient {
  readonly #sdk: ClaudeSdkFacade;
  readonly #history = new ClaudeHistoryPager();

  constructor(sdk: ClaudeSdkFacade) {
    this.#sdk = sdk;
  }

  async readAccountUsage(_signal: AbortSignal, _observationId?: string): Promise<ClaudeAccountUsageObservation | null> {
    // The direct adapter has no configured backend worker or startup environment.
    return null;
  }

  async probe(
    input: ClaudeRuntimeProbeInput,
  ): Promise<ClaudeRuntimeProbeResult> {
    const { probeClaudeSdkDirect } = await import("./claude-sdk-probe.js");
    return await probeClaudeSdkDirect({ sdk: this.#sdk, ...input });
  }

  createSession(options: ClaudeRuntimeSessionOptions): ClaudeRuntimeSession {
    return new ClaudeSdkSession({ sdk: this.#sdk, ...options });
  }

  forkSession(options: ClaudeRuntimeForkOptions): Promise<ClaudeRuntimeForkResult> {
    return runClaudeForkLaunch((session) => this.createSession(session), options);
  }

  listSessions(
    options: ListSessionsOptions,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<SDKSessionInfo[]> {
    return this.#sdk.listSessions(options, environment);
  }

  getSessionInfo(
    sessionId: string,
    options: GetSessionInfoOptions,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<SDKSessionInfo | undefined> {
    return this.#sdk.getSessionInfo(sessionId, options, environment);
  }

  getSessionMessages(
    sessionId: string,
    options: GetSessionMessagesOptions,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<SessionMessage[]> {
    return readClaudeSessionHistory(page => this.getSessionMessagesPage(sessionId, page, environment), options);
  }

  async getSessionMessagesPage(
    sessionId: string, options: ClaudeHistoryPageOptions,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<ClaudeHistoryPage> {
    const { offset: _offset, limit: _limit, cursor: _cursor, maintenance: _maintenance, ...nativeOptions } = options;
    const scope = JSON.stringify([sessionId, Object.entries(environment).sort(([left], [right]) => left.localeCompare(right))]);
    return this.#history.getPage(scope, options, async () => structuredClone(
      await this.#sdk.getSessionMessages(sessionId, nativeOptions, environment),
    ));
  }

  hasSessionTranscript(
    sessionId: string,
    options: { readonly dir: string },
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<boolean> {
    return this.#sdk.hasSessionTranscript(sessionId, options, environment);
  }

  renameSession(
    sessionId: string,
    title: string,
    options: { readonly dir: string },
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<void> {
    return this.#sdk.renameSession(sessionId, title, options, environment);
  }
}

export type { ClaudeCliAuthStatus };
