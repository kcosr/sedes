import type { UsageSink } from "../../usage/contracts.js";
import type { ClaudeAccountUsageSource } from "./claude-account-usage-source.js";
import type { ThreadEnvironmentResolver } from "../../environment-variables/runtime-environment.js";
import { normalizedAbsolutePath } from "../../../shared/absolute-path.js";
import { createHash } from "node:crypto";
import type {
  EffortLevel,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { boundDisplayText } from "../../conversations/payload-policy.js";
import type { ValidatedWorkspace } from "../../execution/contracts.js";
import {
  BackendError,
  type AgentBackendInstance,
  type AgentConnectionProfile,
  type AttachConversationInput,
  type BackendCatalog,
  type BackendCatalogContext,
  type BackendCheckpointRef,
  type BackendHealth,
  type BranchConversationInput,
  type ConversationBackendDriver,
  type ConversationHandle,
  type ConversationHistoryReader,
  type CreateConversationInput,
  type CreateConversationResult,
  type DiscoverConversationsInput,
  type DiscoveredConversationPage,
  type ReadConversationInput,
  type ReconcileSubmissionInput,
  type ReleaseConversationResidencyInput,
  type PrepareConversationArchiveInput,
  type ConversationArchivePreparation,
  type ResolveBranchCheckpointInput,
  type SubmissionReconciliation,
} from "../contracts.js";
import {
  parseClaudeBindingDetail,
  serializeClaudeBindingDetail,
} from "./claude-binding-codec.js";
import { captureClaudeChildEnvironment } from "./claude-child-environment.js";
import {
  copyClaudeForkBoundaryKey,
  type ClaudeForkBoundaryAuthentication,
} from "./claude-fork-context-boundary.js";
import { ClaudeConversationHandle } from "./claude-conversation-handle.js";
import { ClaudeHistoryReader } from "./claude-history-reader.js";
import {
  ClaudeViewedImagePublications,
} from "./claude-viewed-images.js";
import type { OutputArtifactPublisher } from "../../output-artifacts/contracts.js";
import {
  assertClaudeHistorySession,
  claudeResumableHistoryStart,
  ClaudeHistoryProjectionError,
  projectClaudeHistory,
  type ClaudeHistoryAuthentication,
  type ClaudeHistoryProjection,
} from "./claude-history-projector.js";
import type {
  ClaudeArchiveRecoveryCut,
  ClaudeRuntimeClient,
  ClaudeRuntimeSession,
} from "./claude-runtime-client.js";
import type { ClaudeThreadRepository } from "./claude-thread-repository.js";
import {
  claudeForkLaunchFailureCode,
  claudeForkLaunchRefused,
  type ClaudeForkLaunchFailureCode,
} from "./claude-fork-launch.js";
import {
  claudeForkCarriedTaskReceipts,
  ClaudeForkHistoryMismatchError,
  claudeTranscriptContentFingerprint,
  verifyClaudeForkChild,
  type ClaudeForkChildVerification,
} from "./claude-fork-lineage.js";
import type { AgentToolCliAvailability } from "../module.js";
import type { AgentToolSourceCapabilityIssuer } from "../../agent-tools/application/database-agent-tool-source-authority.js";
import type { BackendAgentToolFacade } from "../../agent-tools/adapters/backend-facade.js";
import {
  claudePermissionPolicyAllowsBypass,
  isClaudePermissionMode,
  isClaudePermissionModeAllowed,
  type ClaudePermissionMode,
  type ClaudePermissionPolicy,
} from "./claude-permission-policy.js";
import type { CompiledBackendModelPolicy } from "../model-policy.js";
import {
  claudeSkillComposerCommands,
  resolveClaudeSafeSkills,
} from "./claude-skills.js";
import type {
  ClaudeRuntimeVersionObservation,
  ClaudeRuntimeVersionObservationSource,
} from "./claude-runtime-installation-advisories.js";

const MAXIMUM_DISCOVERY_PAGE = 100;
const MAXIMUM_DISCOVERY_OFFSET = 10_000;
const MAXIMUM_CURSOR_BYTES = 2_048;
const MAXIMUM_RETRY_ANCHOR_BYTES = 4_096;
const MAXIMUM_BRANCH_CHECKPOINT_BYTES = 4_096;
const uuidSchema = z.string().uuid();
const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
const discoveryCursorSchema = z
  .object({
    version: z.literal(1),
    workspaceDigest: z.string().length(43),
    offset: z.number().int().positive().max(MAXIMUM_DISCOVERY_OFFSET),
    prefixDigest: z.string().length(43),
  })
  .strict();
const retryAnchorSchema = z
  .object({
    version: z.literal(1),
    messageCount: z.number().int().nonnegative(),
    lastMessageUuid: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[^\u0000-\u001f\u007f]+$/u)
      .nullable(),
    transcriptFingerprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.messageCount === 0 && value.lastMessageUuid !== null) ||
      (value.messageCount > 0 && value.lastMessageUuid === null)
    ) {
      context.addIssue({
        code: "custom",
        message: "Claude retry anchor count and leaf identity disagree.",
      });
    }
  });
const branchCheckpointSchema = z
  .object({
    version: z.literal(1),
    sourceSessionId: z.string().uuid(),
    backendTurnId: z.string().min(1).max(512),
    retainedLeafUuid: z.string().uuid(),
    retainedPrefixCount: z.number().int().positive(),
    retainedPrefixDigest: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    retainedContentDigest: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  })
  .strict();

export interface ClaudeConversationDriverInput {
  readonly usage: UsageSink;
  readonly accountUsage?: Pick<ClaudeAccountUsageSource, "retain">;
  readonly nativeNamespace: string;
  readonly resolveThreadEnvironment?: ThreadEnvironmentResolver;
  readonly instance: AgentBackendInstance;
  readonly connection: AgentConnectionProfile;
  readonly runtimeClient: ClaudeRuntimeClient;
  readonly executablePath: string;
  readonly initializationTimeoutMs: number;
  readonly probeDirectory: string;
  readonly settings: ClaudeThreadRepository;
  readonly permissionPolicy: ClaudePermissionPolicy;
  readonly modelPolicy: CompiledBackendModelPolicy;
  readonly attachmentProvenanceKey: Uint8Array;
  /** Publishes the in-band images Claude's reads return. */
  readonly outputArtifacts: OutputArtifactPublisher;
  readonly agentToolCli?: AgentToolCliAvailability;
  readonly agentToolSourceCapabilities: AgentToolSourceCapabilityIssuer;
  readonly agentTools: BackendAgentToolFacade;
  readonly toolProvenanceKey: Uint8Array;
  readonly childEnvironment: Readonly<Record<string, string | undefined>>;
  readonly beginVersionObservation?: (
    source: ClaudeRuntimeVersionObservationSource,
  ) => ClaudeRuntimeVersionObservation;
  /** Runtime-wide admission is shared by every profile for one backend. */
  readonly acquireSession?: (sessionId: string) => () => void;
  readonly now?: () => string;
}

/** Local, subscription-backed Claude Code conversation driver. */
export class ClaudeConversationBackendDriver implements ConversationBackendDriver {
  readonly instance: AgentBackendInstance;
  readonly connection: AgentConnectionProfile;
  readonly #usage: UsageSink;
  readonly #accountUsage: ClaudeConversationDriverInput["accountUsage"];
  readonly #nativeNamespace: string;
  readonly #resolveThreadEnvironment: ThreadEnvironmentResolver;
  readonly #runtimeClient: ClaudeRuntimeClient;
  readonly #executablePath: string;
  readonly #initializationTimeoutMs: number;
  readonly #probeDirectory: string;
  readonly #settings: ClaudeThreadRepository;
  readonly #permissionPolicy: ClaudePermissionPolicy;
  readonly #modelPolicy: CompiledBackendModelPolicy;
  readonly #attachmentProvenanceKey: Uint8Array;
  readonly #outputArtifacts: OutputArtifactPublisher;
  readonly #agentToolCli: AgentToolCliAvailability;
  readonly #agentToolSourceCapabilities: AgentToolSourceCapabilityIssuer;
  readonly #agentTools: BackendAgentToolFacade;
  readonly #childEnvironment: Readonly<Record<string, string | undefined>>;
  readonly #forkBoundaryAuthentication: ClaudeForkBoundaryAuthentication;
  readonly #acquireSession: (sessionId: string) => () => void;
  readonly #now: () => string;
  readonly #beginVersionObservation:
    | ((
        source: ClaudeRuntimeVersionObservationSource,
      ) => ClaudeRuntimeVersionObservation)
    | undefined;
  readonly #handles = new Set<ClaudeConversationHandle>();
  /** Passive acquisitions, closed with the backend even when a caller is waiting. */
  readonly #historyReaders = new Set<ConversationHistoryReader>();
  #closed = false;
  #nextQueryGeneration = 0;

  constructor(input: ClaudeConversationDriverInput) {
    this.#usage = input.usage;
    this.#accountUsage = input.accountUsage;
    this.#nativeNamespace = input.nativeNamespace;
    this.#resolveThreadEnvironment = input.resolveThreadEnvironment ?? (async () => Object.freeze({}));
    this.instance = input.instance;
    this.connection = input.connection;
    this.#runtimeClient = input.runtimeClient;
    this.#executablePath = input.executablePath;
    this.#initializationTimeoutMs = input.initializationTimeoutMs;
    this.#probeDirectory = input.probeDirectory;
    this.#settings = input.settings;
    this.#permissionPolicy = input.permissionPolicy;
    this.#modelPolicy = input.modelPolicy;
    this.#attachmentProvenanceKey = new Uint8Array(
      input.attachmentProvenanceKey,
    );
    this.#outputArtifacts = input.outputArtifacts;
    this.#agentToolCli =
      input.agentToolCli ??
      Object.freeze({
        availability: "unavailable" as const,
        reason: "cli_unavailable" as const,
      });
    this.#agentToolSourceCapabilities = input.agentToolSourceCapabilities;
    this.#agentTools = input.agentTools;
    this.#childEnvironment = captureClaudeChildEnvironment(
      input.childEnvironment,
    );
    this.#forkBoundaryAuthentication = Object.freeze({
      installationKey: copyClaudeForkBoundaryKey(input.toolProvenanceKey),
      tenantId: this.connection.tenantId,
      principalId: this.connection.ownerPrincipalId,
      backendInstanceId: this.instance.id,
    });
    this.#acquireSession = input.acquireSession ?? (() => () => undefined);
    this.#beginVersionObservation = input.beginVersionObservation;
    this.#now = input.now ?? (() => new Date().toISOString());
    if (
      input.instance.kind !== "claude_agent_sdk" ||
      input.connection.kind !== "claude_agent_sdk" ||
      input.instance.id !== input.connection.backendInstanceId ||
      input.instance.tenantId !== input.connection.tenantId ||
      !input.connection.ownerPrincipalId ||
      (input.executablePath !== "claude" &&
        !normalizedAbsolutePath(input.executablePath)) ||
      !normalizedAbsolutePath(input.probeDirectory) ||
      !Number.isSafeInteger(input.initializationTimeoutMs) ||
      input.initializationTimeoutMs < 1_000 ||
      this.#attachmentProvenanceKey.byteLength !== 32
    ) {
      throw new Error("claude_driver_configuration_invalid");
    }
  }

  async health(): Promise<BackendHealth> {
    if (!this.instance.enabled || !this.connection.enabled) {
      return {
        available: false,
        checkedAt: this.#now(),
        diagnostic: boundDisplayText("The Claude backend is disabled."),
      };
    }
    try {
      await this.#probe(this.#probeDirectory);
      return { available: true, checkedAt: this.#now() };
    } catch {
      return {
        available: false,
        checkedAt: this.#now(),
        diagnostic: boundDisplayText(
          "The externally authenticated Claude subscription CLI is unavailable.",
        ),
      };
    }
  }

  async catalog(context: BackendCatalogContext): Promise<BackendCatalog> {
    this.#assertScope(context.scope);
    this.#assertWorkspace(context.workspace);
    this.#assertEnabled();
    try {
      const result = await this.#probe(
        context.workspace.canonicalPath,
        context.purpose === "skill_picker" ? "bypass" : "allow",
      );
      const models: BackendCatalog["models"][number][] = [];
      const modelGroups = new Map<string, typeof result.models>();
      for (const model of result.models) {
        const id = model.resolvedModel ?? model.value;
        modelGroups.set(id, [...(modelGroups.get(id) ?? []), model]);
      }
      for (const [id, aliases] of modelGroups) {
        // The moving default alias can carry stale presentation metadata.
        // Keep one exact identity and take model/effort metadata from an
        // explicit row when available; conflicting explicit rows remain
        // ambiguous and are omitted fail-closed.
        const model =
          aliases.find(({ value }) => value !== "default") ?? aliases[0]!;
        const effortSignature = (candidate: (typeof aliases)[number]) =>
          JSON.stringify(
            candidate.supportsEffort
              ? (candidate.supportedEffortLevels ?? [])
              : [],
          );
        const explicitAliases = aliases.filter(
          ({ value }) => value !== "default",
        );
        if (
          explicitAliases.some(
            (candidate) =>
              effortSignature(candidate) !== effortSignature(model),
          )
        ) {
          continue;
        }
        const identity = { modelId: id };
        const advertisedEfforts =
          model.supportsEffort && model.supportedEffortLevels?.length
            ? [...model.supportedEffortLevels]
            : [];
        const efforts = this.#modelPolicy.filterReasoningEfforts(
          identity,
          advertisedEfforts,
        );
        if (
          advertisedEfforts.length > 0
            ? efforts.length === 0
            : !this.#modelPolicy.isModelWithoutReasoningEffortAllowed(identity)
        ) {
          continue;
        }
        models.push({
          provider: this.connection.id,
          id,
          label: boundDisplayText(model.displayName).text,
          inputModalities: ["text", "image"],
          ...(aliases.some(({ value }) => value === "default")
            ? { isDefault: true as const }
            : {}),
          ...(efforts.length ? { supportedReasoningEfforts: efforts } : {}),
        });
      }
      const skills = resolveClaudeSafeSkills({
        commands: result.commands,
        skillNames: result.skillNames,
        terminalCommandNames: result.terminalCommandNames,
      });
      return {
        models,
        commands: claudeSkillComposerCommands(skills, result.commands),
        skills,
        notices: [],
      };
    } catch (error) {
      throw mapClaudeReadError(error);
    }
  }

  async discover(
    input: DiscoverConversationsInput,
  ): Promise<DiscoveredConversationPage> {
    input.signal.throwIfAborted();
    this.#assertScope(input.scope);
    this.#assertWorkspace(input.workspace);
    this.#assertEnabled();
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > MAXIMUM_DISCOVERY_PAGE
    ) {
      throw claudeError(
        "rejected",
        "The requested Claude discovery page size is invalid.",
        "claude_discovery_page_limit_invalid",
      );
    }
    const workspaceDigest = digest(input.workspace.canonicalPath);
    const cursor = input.cursor
      ? parseDiscoveryCursor(input.cursor, workspaceDigest)
      : undefined;
    const offset = cursor?.offset ?? 0;
    if (offset + input.limit > MAXIMUM_DISCOVERY_OFFSET) {
      throw claudeError(
        "rejected",
        "The Claude discovery cursor exceeds the supported snapshot bound.",
        "claude_discovery_offset_too_large",
      );
    }
    try {
      // Always reread the prefix. This detects reorder/insertion drift between
      // pages instead of silently importing an incoherent mutable offset view.
      const sessions = await this.#runtimeClient.listSessions(
        {
          dir: input.workspace.canonicalPath,
          limit: offset + input.limit + 1,
          offset: 0,
          includeWorktrees: false,
          includeProgrammatic: true,
        },
        this.#childEnvironment,
      );
      input.signal.throwIfAborted();
      if (
        cursor &&
        cursor.prefixDigest !== discoveryPrefixDigest(sessions.slice(0, offset))
      ) {
        throw claudeError(
          "unavailable",
          "Claude sessions changed while this discovery snapshot was being paged. Restart discovery.",
          "claude_discovery_snapshot_changed",
          true,
        );
      }
      const page = sessions.slice(offset, offset + input.limit);
      const ids = new Set<string>();
      const conversations = page.map((session) => {
        input.signal.throwIfAborted();
        const sessionId = uuidSchema.parse(session.sessionId);
        if (ids.has(sessionId)) {
          throw new Error("claude_discovery_duplicate_session");
        }
        ids.add(sessionId);
        if (
          session.cwd !== undefined &&
          session.cwd !== input.workspace.canonicalPath
        ) {
          throw new Error("claude_discovery_workspace_mismatch");
        }
        if (
          !Number.isSafeInteger(session.lastModified) ||
          session.lastModified < 0
        ) {
          throw new Error("claude_discovery_timestamp_invalid");
        }
        const title = (session.customTitle ?? session.summary).trim();
        return {
          backendConversationId: sessionId,
          canonicalWorkspacePath: input.workspace.canonicalPath,
          ...(title ? { title: boundDisplayText(title).text } : {}),
          updatedAt: new Date(session.lastModified).toISOString(),
          opaqueBindingDetail: serializeClaudeBindingDetail({
            version: 1,
            sessionId,
          }),
        };
      });
      const nextOffset = offset + page.length;
      return {
        conversations,
        ...(sessions.length > nextOffset
          ? {
              nextCursor: serializeDiscoveryCursor({
                version: 1,
                workspaceDigest,
                offset: nextOffset,
                prefixDigest: discoveryPrefixDigest(
                  sessions.slice(0, nextOffset),
                ),
              }),
            }
          : {}),
      };
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason;
      throw mapClaudeReadError(error);
    }
  }

  async create(
    input: CreateConversationInput,
  ): Promise<CreateConversationResult> {
    this.#assertScope(input.scope);
    this.#assertWorkspace(input.workspace);
    this.#assertEnabled();
    const sessionId = uuidSchema.safeParse(
      input.requestedBackendConversationId,
    );
    if (
      !sessionId.success ||
      !uuidSchema.safeParse(input.applicationOperationId).success ||
      input.creationCorrelation !== undefined
    ) {
      throw claudeError(
        "rejected",
        "Claude creation requires one application-assigned conversation UUID.",
        "claude_create_identity_invalid",
      );
    }
    return {
      backendConversationId: sessionId.data,
      reconciliationToken: digest(
        `claude-create\0${input.applicationOperationId}\0${sessionId.data}`,
      ),
      opaqueBindingDetail: serializeClaudeBindingDetail({
        version: 1,
        sessionId: sessionId.data,
      }),
    };
  }

  async attach(input: AttachConversationInput): Promise<ConversationHandle> {
    this.#assertAttach(input);
    await this.#runtimeClient.recoverArchiveBeforeOpen?.({
      sessionId: input.binding.backendConversationId,
      applicationThreadId: input.binding.applicationThreadId,
      cwd: input.workspace.canonicalPath,
      apply: (cut, settle) => this.#applyArchiveCut(input, cut, settle, AbortSignal.timeout(15_000)),
    });
    return this.#attach(input);
  }

  async #attach(input: AttachConversationInput, recovery?: ClaudeArchiveRecoveryCut): Promise<ClaudeConversationHandle> {
    this.#assertAttach(input);
    this.#assertEnabled();
    const sessionId = input.binding.backendConversationId;
    const releaseAdmission = this.#acquireSession(sessionId);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      releaseAdmission();
    };
    try {
      const exists = recovery ? true : await this.#sessionExists(sessionId, input.workspace);
      if (!recovery) {
        const priorSettings = this.#settings.get(
          input.scope,
          input.binding.applicationThreadId,
        );
        this.#settings.markEffectiveUnknown(
          input.scope,
          input.binding.applicationThreadId,
          {
            expectedRevision: priorSettings.revision,
            now: Date.parse(this.#now()),
          },
        );
      }
      const queryGeneration = this.#allocateQueryGeneration();
      const agentToolSource = {
        scope: input.scope,
        sourceThreadId: input.binding.applicationThreadId,
        sourceWorkspaceId: input.workspace.summary.id,
        sourceEnvironmentId: input.workspace.summary.environmentId,
        backendKind: "claude_agent_sdk" as const,
      };
      const agentToolPolicy =
        !recovery && this.#agentToolCli.availability !== "unavailable"
          ? this.#agentTools.readPolicy(agentToolSource)
          : undefined;
      const cliPresentation =
        agentToolPolicy?.presentation.surface === "cli";
      // Native presentation runs `sedes mcp` through the same CLI runtime.
      const mcpPresentation =
        agentToolPolicy?.presentation.surface === "native";
      const sourceCapability =
        (cliPresentation || mcpPresentation) &&
        this.#agentToolCli.availability !== "unavailable"
          ? this.#agentToolSourceCapabilities.issue(
              agentToolSource,
              this.#agentToolCli.availability === "managed"
                ? "execution_environment_sidecar"
                : "management_http",
              mcpPresentation ? "mcp" : "cli",
            )
          : undefined;
      let handle: ClaudeConversationHandle | undefined;
      const versionObservation = this.#newVersionObservation(
        "conversation_session",
      );
      handle = await ClaudeConversationHandle.create({
        usage: this.#usage,
        accountUsage: recovery ? undefined : this.#accountUsage,
        nativeNamespace: this.#nativeNamespace,
        binding: input.binding,
        canonicalWorkspacePath: input.workspace.canonicalPath,
        workspaceId: input.workspace.summary.id,
        opaqueBindingDetail: input.opaqueBindingDetail,
        runtimeClient: this.#runtimeClient,
        archiveRecovery: recovery,
        executablePath: this.#executablePath,
        initializationTimeoutMs: this.#initializationTimeoutMs,
        settings: this.#settings,
        permissionPolicy: this.#permissionPolicy,
        modelPolicy: this.#modelPolicy,
        queryGeneration,
        allowDangerouslySkipPermissions: claudePermissionPolicyAllowsBypass(
          this.#permissionPolicy,
        )
          ? true
          : undefined,
        onPermissionModeEvidence: recovery ? undefined : (evidence) =>
          this.#recordPermissionModeEvidence(
            input.binding.applicationThreadId,
            evidence,
          ),
        onModelEvidence: recovery ? undefined : (evidence) =>
          this.#recordModelEvidence(
            input.binding.applicationThreadId,
            evidence,
          ),
        onEffortEvidence: recovery ? undefined : (evidence) =>
          this.#recordEffortEvidence(
            input.binding.applicationThreadId,
            evidence,
          ),
        onQueryGenerationLost: recovery ? undefined : (generation) =>
          this.#recordQueryGenerationLost(
            input.binding.applicationThreadId,
            generation,
          ),
        onEffectiveAxisUnknown: recovery ? undefined : (generation, axis) =>
          this.#recordEffectiveAxisUnknown(
            input.binding.applicationThreadId,
            generation,
            axis,
          ),
        attachmentProvenanceKey: this.#attachmentProvenanceKey,
        outputArtifacts: this.#outputArtifacts,
        ...(cliPresentation || mcpPresentation
          ? { agentToolCli: this.#agentToolCli }
          : {}),
        ...(cliPresentation
          ? { agentToolCliMode: agentToolPolicy!.presentation.mode }
          : {}),
        ...(mcpPresentation
          ? { agentToolMcpMode: agentToolPolicy!.presentation.mode }
          : {}),
        ...(sourceCapability ? { sourceCapability } : {}),
        childEnvironment: this.#childEnvironment,
        executionEnvironment: recovery ? undefined : await this.#resolveThreadEnvironment(input.binding.applicationThreadId),
        onVersionAssessment: versionObservation.observeVersionAssessment,
        onVersionAssessmentFailed: versionObservation.failed,
        forkBoundaryAuthentication: this.#forkBoundaryAuthentication,
        // Read only after start: a reattached remote query holds its replay
        // until this history is installed. The read resolves through the
        // startup message this launch just persisted.
        onControlReady: recovery ? undefined : input.onControlReady,
        loadInitialMessages: async () => {
          if (recovery) {
            const messages = await recovery.readHistory();
            assertClaudeHistorySession(messages, sessionId);
            return messages;
          }
          if (!exists) return [];
          const messages = await this.#runtimeClient.getSessionMessages(
            sessionId,
            { dir: input.workspace.canonicalPath },
            this.#childEnvironment,
          );
          try {
            assertClaudeHistorySession(messages, sessionId);
          } catch (error) {
            throw mapClaudeReadError(error);
          }
          return messages;
        },
        resumeSession: exists,
        releaseSession: () => {
          if (handle) this.#handles.delete(handle);
          release();
        },
        now: () => Date.parse(this.#now()),
      });
      if (!released) this.#handles.add(handle);
      return handle;
    } catch (error) {
      release();
      throw mapClaudeReadError(error);
    }
  }

  async openHistory(input: ReadConversationInput): Promise<ConversationHistoryReader> {
    input.signal?.throwIfAborted();
    this.#assertAttach(input);
    this.#assertEnabled();
    if (this.#closed) throw claudeError("unavailable", "Claude is shutting down.", "claude_driver_closed", true);
    const viewedImages = new ClaudeViewedImagePublications({
      outputArtifacts: this.#outputArtifacts,
      scope: input.scope,
      applicationThreadId: input.binding.applicationThreadId,
    });
    const reader = new ClaudeHistoryReader({
      load: () => this.#readMessages(input.binding.backendConversationId, input.workspace),
      terminalReceipts: this.#settings.listTerminalReceipts(input.scope, input.binding.applicationThreadId),
      authentication: {
        ...this.#historyAuthentication(input.scope, input.binding.applicationThreadId, input.binding.backendConversationId),
        viewedImages,
      },
      viewedImages,
      mapError: mapClaudeReadError,
      onClosed: () => { this.#historyReaders.delete(reader); },
    });
    this.#historyReaders.add(reader);
    return reader;
  }

  async resolveBranchCheckpoint(
    input: ResolveBranchCheckpointInput,
  ): Promise<BackendCheckpointRef> {
    this.#assertAttach(input);
    this.#assertEnabled();
    if (input.selection.kind === "latest_provider_snapshot") {
      throw claudeError(
        "invalid_state",
        "Claude does not support forking the provider's latest in-flight snapshot.",
        "claude_provider_snapshot_fork_unsupported",
      );
    }
    try {
      const messages = await this.#readMessages(
        input.binding.backendConversationId,
        input.workspace,
      );
      const projection = projectClaudeHistory(
        messages,
        this.#settings.listTerminalReceipts(
          input.scope,
          input.binding.applicationThreadId,
        ),
        this.#historyAuthentication(
          input.scope,
          input.binding.applicationThreadId,
          input.binding.backendConversationId,
        ),
      );
      // The newest successfully completed turn, chosen exactly as the actor
      // chose the application turn it records. An unforkable turn fails with
      // its reason; the fork never falls back to an older turn.
      const selection = input.selection;
      const selectedTurn =
        selection.kind === "selected_completed_turn"
          ? projection.usageTurns.find(
              (turn) => turn.backendTurnId === selection.backendTurnId,
            )
          : projection.usageTurns.findLast(
              (turn) =>
                turn.status === "completed" && turn.endedBy === "agent_settled",
            );
      if (selection.kind === "latest_completed" && selectedTurn !== undefined &&
          selectedTurn.backendTurnId !== selection.backendTurnId) {
        throw claudeError(
          "invalid_state",
          "The latest completed Claude turn changed before it could be forked.",
          "claude_fork_latest_turn_changed",
          true,
        );
      }
      if (selectedTurn?.forkUnavailableReason !== undefined) {
        throw claudeError(
          "invalid_state",
          selectedTurn.forkUnavailableReason.text,
          "claude_fork_checkpoint_unavailable",
        );
      }
      const backendTurnId = selectedTurn ? selection.backendTurnId : undefined;
      const retainedLeafUuid = backendTurnId
        ? projection.terminalCheckpointUuidByBackendTurnId.get(backendTurnId)
        : undefined;
      const retainedLeafIndex = retainedLeafUuid
        ? messages.findIndex((message) => message.uuid === retainedLeafUuid)
        : -1;
      const resumableStart = claudeResumableHistoryStart(messages);
      if (!backendTurnId || !retainedLeafUuid || retainedLeafIndex < resumableStart) {
        throw claudeError(
          "invalid_state",
          "The selected Claude turn is not a durable successfully completed fork boundary.",
          "claude_fork_checkpoint_unavailable",
        );
      }
      // The child holds only what Claude Code resumes: history from the latest compaction.
      const prefix = messages.slice(resumableStart, retainedLeafIndex + 1);
      return {
        backendInstanceId: this.instance.id,
        kind: "conversation_leaf",
        opaqueReference: serializeBranchCheckpoint({
          version: 1,
          sourceSessionId: input.binding.backendConversationId,
          backendTurnId,
          retainedLeafUuid,
          retainedPrefixCount: prefix.length,
          retainedPrefixDigest: transcriptFingerprint(prefix),
          retainedContentDigest: claudeTranscriptContentFingerprint(prefix),
        }),
      };
    } catch (error) {
      throw mapClaudeForkReadError(error);
    }
  }

  async branchConversation(
    input: BranchConversationInput,
  ): Promise<CreateConversationResult> {
    this.#assertScope(input.scope);
    this.#assertWorkspace(input.workspace);
    this.#assertEnabled();
    this.#assertBinding(
      input.sourceBinding,
      input.workspace,
      input.sourceOpaqueBindingDetail,
    );
    if (
      input.sourceCheckpoint.backendInstanceId !== this.instance.id ||
      input.sourceCheckpoint.kind !== "conversation_leaf" ||
      !uuidSchema.safeParse(input.requestedBackendConversationId).success ||
      input.requestedBackendConversationId ===
        input.sourceBinding.backendConversationId ||
      input.creationCorrelation !== undefined ||
      !uuidSchema.safeParse(input.applicationOperationId).success
    ) {
      throw claudeError(
        "rejected",
        "The Claude fork reservation is invalid.",
        "claude_fork_reservation_invalid",
      );
    }
    const checkpoint = parseBranchCheckpoint(
      input.sourceCheckpoint.opaqueReference,
    );
    if (
      checkpoint.sourceSessionId !== input.sourceBinding.backendConversationId
    ) {
      throw bindingMismatch();
    }
    const childSettings = this.#settings.freezeOperationSnapshot(input.scope, {
      applicationThreadId: input.childApplicationThreadId,
      applicationOperationId: input.applicationOperationId,
      now: Date.parse(this.#now()),
    });
    this.#assertPermissionModeAllowed(childSettings.permissionMode);
    if (
      !childSettings.model ||
      input.inheritedSettings?.model?.provider !== this.connection.id ||
      input.inheritedSettings.model.id !== childSettings.model ||
      (input.inheritedSettings.thinkingLevel ?? null) !== childSettings.effort
    ) {
      throw claudeError(
        "invalid_state",
        "The Claude fork settings do not match the durable source snapshot.",
        "claude_fork_settings_mismatch",
      );
    }
    const childSessionId = input.requestedBackendConversationId!;
    // An earlier attempt may have created the reserved child. Until its
    // existence is known, a failure cannot prove that no child exists.
    let existingChild: boolean;
    let sourceMessages: SessionMessage[];
    try {
      existingChild = await this.#sessionExists(childSessionId, input.workspace);
      sourceMessages = await this.#readMessages(
        input.sourceBinding.backendConversationId,
        input.workspace,
      );
    } catch (error) {
      throw claudeForkOutcomeUnknown(
        "Claude history could not be read, so this fork's outcome is not yet known.",
        error,
      );
    }
    const retainedLeafIndex = sourceMessages.findIndex(
      ({ uuid }) => uuid === checkpoint.retainedLeafUuid,
    );
    // The recorded prefix starts at the latest compaction before its leaf. A
    // compaction of the source after the leaf does not move it, so a child an
    // earlier attempt created still verifies against the durable digests.
    const resumableStart = claudeResumableHistoryStart(
      sourceMessages.slice(0, retainedLeafIndex + 1),
    );
    const prefix = sourceMessages.slice(resumableStart, retainedLeafIndex + 1);
    if (
      retainedLeafIndex < 0 ||
      prefix.length !== checkpoint.retainedPrefixCount ||
      transcriptFingerprint(prefix) !== checkpoint.retainedPrefixDigest ||
      claudeTranscriptContentFingerprint(prefix) !== checkpoint.retainedContentDigest
    ) {
      throw claudeError(
        "invalid_state",
        "The durable Claude fork checkpoint no longer matches the source history.",
        "claude_fork_checkpoint_changed",
      );
    }
    const sourceAuthentication = this.#historyAuthentication(
      input.scope,
      input.sourceBinding.applicationThreadId,
      input.sourceBinding.backendConversationId,
    );
    const retainedProjection = projectClaudeHistory(prefix, [], sourceAuthentication);
    const sourceProjection = resumableStart === 0
      ? retainedProjection
      : projectClaudeHistory(sourceMessages.slice(0, retainedLeafIndex + 1), [], sourceAuthentication);
    const adoptChild = (childMessages: readonly SessionMessage[]): CreateConversationResult => {
      let verification: ClaudeForkChildVerification;
      try {
        verification = verifyClaudeForkChild({
          childMessages,
          sourcePrefix: prefix,
          retainedContentDigest: checkpoint.retainedContentDigest,
        });
      } catch (error) {
        if (!(error instanceof ClaudeForkHistoryMismatchError)) throw error;
        throw claudeForkFailed(
          existingChild
            ? "An earlier attempt of this fork already created its Claude session, but that history does not match the selected turn."
            : "Claude created the fork, but its history does not match the selected turn.",
          "claude_fork_history_mismatch",
          { retryable: false, futile: !existingChild, cause: error },
        );
      }
      const retained = childMessages.slice(0, prefix.length);
      this.#settings.copyOperationSnapshotsForFork(input.scope, {
        sourceApplicationThreadId: input.sourceBinding.applicationThreadId,
        childApplicationThreadId: input.childApplicationThreadId,
        applicationOperationIds:
          retainedProjection.authenticatedTaskContextOperationIds,
      });
      const nativeUserMessageMappings = prefix.flatMap((sourceMessage, index) => {
        const childMessage = retained[index];
        return sourceMessage.type === "user" && childMessage?.type === "user"
          ? [{ sourceUuid: sourceMessage.uuid, childUuid: childMessage.uuid }]
          : [];
      });
      const evidence = {
        sourceApplicationThreadId: input.sourceBinding.applicationThreadId,
        childApplicationThreadId: input.childApplicationThreadId,
        nativeUserMessageMappings,
      };
      this.#settings.copySkillInvocationsForFork(input.scope, evidence);
      this.#settings.copySteerOperationsForFork(input.scope, evidence);
      this.#settings.copyTaskLifecycleReceiptsForFork(input.scope, {
        sourceApplicationThreadId: input.sourceBinding.applicationThreadId,
        childApplicationThreadId: input.childApplicationThreadId,
        childNativeSessionId: childSessionId,
        receipts: claudeForkCarriedTaskReceipts({
          sourcePrefix: prefix,
          receipts: this.#settings.listTaskLifecycleReceipts(
            input.scope,
            input.sourceBinding.applicationThreadId,
            input.sourceBinding.backendConversationId,
          ).filter(({ nativeToolUseId }) => retainedProjection.nativeToolUseIds.has(nativeToolUseId)),
          omittedTasks: verification.omittedTasks,
        }),
      });
      // The child's copy of the prefix projects to the same turns in the same
      // order as the source prefix; map them by position. Name each by the
      // turn the source's own history puts its first item in: a prefix that
      // starts at a compaction summary opens a turn of its own, while in the
      // source the summary belongs to the turn Claude compacted.
      const sourceTurnByItemId = new Map(sourceProjection.usageTurns.flatMap(({ backendTurnId, orderedBackendItemIds }) =>
        orderedBackendItemIds.map((itemId) => [itemId, backendTurnId] as const)));
      const sourceTurnIds = retainedProjection.usageTurns.map(({ orderedBackendItemIds }) =>
        sourceTurnByItemId.get(orderedBackendItemIds[0] ?? ""));
      const childTurnIds = projectClaudeHistory(retained, [], this.#historyAuthentication(
        input.scope, input.childApplicationThreadId, childSessionId,
      )).usageTurns.map(({ backendTurnId }) => backendTurnId);
      const inheritedTurns = childTurnIds.length === sourceTurnIds.length &&
          sourceTurnIds.every((id) => id !== undefined) && new Set(sourceTurnIds).size === sourceTurnIds.length
        ? childTurnIds.map((backendTurnId, index) => ({ backendTurnId, sourceBackendTurnId: sourceTurnIds[index]! }))
        : [];
      const now = Date.parse(this.#now());
      this.#settings.recordForkChild(input.scope, {
        childApplicationThreadId: input.childApplicationThreadId,
        childNativeSessionId: childSessionId,
        forkOperationId: input.applicationOperationId,
        inheritedTurns,
        omittedTasks: verification.omittedTasks.map((task, index) => ({
          nativeMessageUuid: verification.omittedTaskNotificationUuids[index]!,
          nativeTaskId: task.taskId,
        })),
        now,
      });
      this.#settings.copyTerminalReceiptsForFork(input.scope, {
        sourceApplicationThreadId: input.sourceBinding.applicationThreadId,
        childApplicationThreadId: input.childApplicationThreadId,
        turns: inheritedTurns,
        now,
      });
      return {
        backendConversationId: childSessionId,
        reconciliationToken: digest(
          `claude-fork\0${input.applicationOperationId}\0${childSessionId}`,
        ),
        opaqueBindingDetail: serializeClaudeBindingDetail({
          version: 1,
          sessionId: childSessionId,
        }),
      };
    };
    const readChild = async (): Promise<SessionMessage[]> => {
      try {
        return await this.#readMessages(childSessionId, input.workspace);
      } catch (error) {
        throw claudeForkOutcomeUnknown(
          "Claude may have created the fork, but its history could not be read.",
          error,
        );
      }
    };
    if (existingChild) return adoptChild(await readChild());
    // Claude Code resumes only from its latest compaction, so it can no
    // longer resume at a leaf the source compacted after.
    if (claudeResumableHistoryStart(sourceMessages) > retainedLeafIndex) {
      throw claudeError(
        "invalid_state",
        "Claude compacted the source conversation after this turn, so it can no longer fork from it.",
        "claude_fork_checkpoint_changed",
      );
    }
    this.#assertModelPolicyAllowed(childSettings.model, childSettings.effort);
    const versionObservation = this.#newVersionObservation(
      "conversation_session",
    );
    const releaseAdmission = this.#acquireSession(childSessionId);
    try {
      try {
        await this.#runtimeClient.forkSession({
          executionEnvironment: await this.#resolveThreadEnvironment(input.childApplicationThreadId),
          executablePath: this.#executablePath,
          initializationTimeoutMs: this.#initializationTimeoutMs,
          sessionId: childSessionId,
          sourceSessionId: input.sourceBinding.backendConversationId,
          resumeSessionAt: checkpoint.retainedLeafUuid,
          cwd: input.workspace.canonicalPath,
          ...(input.title ? { title: input.title } : {}),
          model: childSettings.model,
          ...(childSettings.effort
            ? { effort: effortSchema.parse(childSettings.effort) as EffortLevel }
            : {}),
          environment: this.#childEnvironment,
          onVersionAssessment: versionObservation.observeVersionAssessment,
          onVersionAssessmentFailed: versionObservation.failed,
        });
      } catch (error) {
        const code = claudeForkLaunchFailureCode(error);
        if (code === undefined || code === "claude_fork_launch_cleanup_unproven") {
          throw claudeForkOutcomeUnknown(
            "Claude fork creation crossed the provider boundary without a verified outcome.",
            error,
          );
        }
        if (claudeForkLaunchRefused(code)) throw claudeForkLaunchRefusal(code, error);
        // The launch started and its exit is proven: its child is final.
        let created: boolean;
        try {
          created = await this.#sessionExists(childSessionId, input.workspace);
        } catch (readError) {
          throw claudeForkOutcomeUnknown(
            "Claude fork creation failed, and whether it created the child could not be read.",
            new AggregateError([error, readError], "claude_fork_launch_outcome_unread"),
          );
        }
        if (code === "claude_fork_launch_failed" && created) return adoptChild(await readChild());
        throw claudeForkLaunchFailed(code, created, error);
      }
      return adoptChild(await readChild());
    } finally {
      releaseAdmission();
    }
  }

  async reconcileSubmission(
    input: ReconcileSubmissionInput,
  ): Promise<SubmissionReconciliation> {
    this.#assertScope(input.scope);
    this.#assertWorkspace(input.workspace);
    if (!input.binding || !input.opaqueBindingDetail) {
      return unresolved(
        "Claude submission reconciliation is missing its durable binding.",
      );
    }
    try {
      this.#assertBinding(
        input.binding,
        input.workspace,
        input.opaqueBindingDetail,
      );
      uuidSchema.parse(input.applicationOperationId);
      const messages = await this.#readMessages(
        input.binding.backendConversationId,
        input.workspace,
      );
      const projection = projectClaudeHistory(
        messages,
        this.#settings.listTerminalReceipts(
          input.scope,
          input.binding.applicationThreadId,
        ),
        this.#historyAuthentication(
          input.scope,
          input.binding.applicationThreadId,
          input.binding.backendConversationId,
        ),
      );
      const reconciliation = reconcileProjectedSubmission(
        projection,
        messages,
        input.applicationOperationId,
        input.retryAnchor,
      );
      if (reconciliation.status === "accepted") return reconciliation;
      const steerOperations = this.#settings.listSteerOperations(input.scope, input.binding.applicationThreadId);
      if (this.#runtimeClient.submissionDisposition) {
        // Enqueue and consumption are distinct. Ask the owner even without an
        // idle-submit anchor, but never invent not_sent from a missing journal.
        const disposition = await this.#runtimeClient.submissionDisposition({
          sessionId: input.binding.backendConversationId,
          operationId: input.applicationOperationId,
          cwd: input.workspace.canonicalPath,
        });
        if (disposition === "session_ended") {
          if (typeof this.#settings.listSteerOperations(input.scope, input.binding.applicationThreadId).get(input.applicationOperationId) === "string") {
            return unresolved("Claude retained consumption evidence while its delivery owner was being checked.");
          }
          for (const handle of this.#handles) {
            if (handle.binding.applicationThreadId === input.binding.applicationThreadId &&
                handle.binding.backendConversationId === input.binding.backendConversationId &&
                !handle.endSubmissionObservation(input.applicationOperationId)) {
              return unresolved("Claude consumed this input while its delivery owner was being checked.");
            }
          }
          // A native row with this input's identity that no turn correlates
          // is not proof of absence.
          if (!steerOperations.has(input.applicationOperationId) &&
              messages.some(message => message.type === "user" && message.uuid === input.applicationOperationId)) {
            return unresolved("Claude's history holds this message, but no turn could be identified for it.");
          }
          // The owner can report nothing more, and the tip-verified history
          // read above shows no acceptance. Tracking is terminal; whether
          // Claude consumed the input stays unknown and is never retried.
          return { status: "failed_unknown", diagnostic: boundDisplayText(steerOperations.has(input.applicationOperationId)
            ? "Claude's delivery owner ended before this steering message could be confirmed. Claude may have received it. Review the conversation before explicitly restoring or sending it again."
            : "Claude's delivery owner ended before this message could be confirmed, and Claude's history shows no acceptance. Claude may still have received it. Review the conversation before explicitly sending it again.",
          ) };
        }
        if (disposition === "not_sent" || disposition === "cancelled") {
          if (messages.some(message => message.type === "user" && message.uuid === input.applicationOperationId) ||
              typeof this.#settings.listSteerOperations(input.scope, input.binding.applicationThreadId).get(input.applicationOperationId) === "string") {
            return unresolved("Claude's non-admission evidence conflicts with retained native input evidence.");
          }
          for (const handle of this.#handles) {
            if (handle.binding.applicationThreadId === input.binding.applicationThreadId &&
                handle.binding.backendConversationId === input.binding.backendConversationId) {
              if (!handle.forgetProvenUnsentSubmission(input.applicationOperationId)) {
                return unresolved("Claude consumed this input while its admission status was being checked.");
              }
            }
          }
          this.#settings.forgetUnconsumedSteerOperation(input.scope, input.binding.applicationThreadId, input.applicationOperationId);
          return disposition === "cancelled" ? claudeWithdrawnReconciliation() : { status: "not_accepted", retryable: true };
        }
        if (disposition === "submitted" && steerOperations.get(input.applicationOperationId) === null) {
          return { status: "pending_materialization" };
        }
        return unresolved(
          disposition === "submitted"
            ? "The remote Claude runtime retained this submission, but native history has not yet established its outcome."
            : "The remote Claude runtime cannot prove this submission was not sent.",
        );
      }
      const bindingHandles = [...this.#handles].filter(handle =>
        handle.binding.applicationThreadId === input.binding!.applicationThreadId &&
        handle.binding.backendConversationId === input.binding!.backendConversationId);
      if (bindingHandles.some(handle => handle.withdrewSubmission(input.applicationOperationId))) {
        // Claude's exact `cancelled` before `started`. History above holds no
        // turn with it; a native row or consumption stamp would contradict it.
        if (messages.some(message => message.type === "user" && message.uuid === input.applicationOperationId) ||
            typeof steerOperations.get(input.applicationOperationId) === "string") {
          return unresolved("Claude's withdrawal of this input conflicts with retained native input evidence.");
        }
        this.#settings.forgetUnconsumedSteerOperation(input.scope, input.binding.applicationThreadId, input.applicationOperationId);
        return claudeWithdrawnReconciliation();
      }
      if (steerOperations.has(input.applicationOperationId)) {
        if (typeof steerOperations.get(input.applicationOperationId) === "string") {
          return unresolved("Claude retained exact steering consumption evidence, but its history has not materialized yet.");
        }
        if (bindingHandles.some(handle => handle.hasAdmittedSteer(input.applicationOperationId))) {
          return { status: "pending_materialization" };
        }
        if (bindingHandles.some(handle => handle.hasPendingSubmissionObservation(input.applicationOperationId))) {
          return unresolved("Claude is still tracking this queued steering message; consumption has not been confirmed.");
        }
        if (bindingHandles.some(handle => !handle.endSubmissionObservation(input.applicationOperationId))) {
          return unresolved("Claude consumed this input while its delivery owner was being checked.");
        }
        // Local SDK observers cannot reattach after their owning handle/process
        // ends. This ends delivery tracking, not a claim that an orphaned CLI
        // stopped or that the message was never consumed. Preserve its identity
        // for late exact evidence, and never authorize an automatic retry.
        return { status: "failed_unknown", diagnostic: boundDisplayText(
          "Local Claude delivery tracking ended before this steering message could be confirmed. Claude may have received it. Review the conversation before explicitly restoring or sending it again.",
        ) };
      }
      const unconfirmedObservers = bindingHandles.filter(handle =>
        handle.hasUnconfirmedSubmission(input.applicationOperationId));
      if (unconfirmedObservers.length > 0) {
        for (const handle of unconfirmedObservers) {
          if (!handle.hasPendingSubmissionObservation(input.applicationOperationId)) {
            handle.endSubmissionObservation(input.applicationOperationId);
          }
        }
        // The old transcript anchor cannot prove that an input retained by the
        // live session was never sent. Only exact owner not_sent proof above
        // may clear this waiter and authorize another native submission.
        return unresolved("Claude still has unconfirmed submission evidence; unchanged history does not prove this input was not sent.");
      }
      return reconciliation;
    } catch (error) {
      if (error instanceof BackendError && error.category === "not_found") {
        return unresolved(
          "Claude has not exposed the session yet, so submission acceptance cannot be distinguished from native-store persistence lag.",
        );
      }
      return unresolved(
        "Claude could not authoritatively reconcile the submission.",
      );
    }
  }

  async prepareArchive(input: PrepareConversationArchiveInput): Promise<ConversationArchivePreparation> {
    this.#assertAttach(input);
    const sessionId = input.binding.backendConversationId;
    if ([...this.#handles].some(handle => handle.binding.backendConversationId === sessionId)) {
      input.markObserved();
      return { outcome: "busy", reason: "Claude still has an attachment to this thread." };
    }
    if (!this.#runtimeClient.prepareArchive) return { outcome: "released" }; // Local Claude exits with its handle.
    const outcome = await this.#runtimeClient.prepareArchive({
      sessionId, cwd: input.workspace.canonicalPath, applicationThreadId: input.binding.applicationThreadId,
      signal: input.signal, onStage: input.onStage, retainedOwner: input.retainedOwner, markObserved: () => input.markObserved(),
      markRetained: owner => input.markRetained(owner), markSettled: owner => input.markSettled(owner),
      apply: recovery => this.#applyArchiveCut(input, recovery, input.settle, input.signal),

    });
    return { outcome };
  }

  async #applyArchiveCut(input: AttachConversationInput, recovery: ClaudeArchiveRecoveryCut,
    settle: (snapshot: Parameters<PrepareConversationArchiveInput["settle"]>[0], turns: readonly string[]) => void | Promise<void>,
    signal: AbortSignal): Promise<void> {
    const handle = await this.#attach(input, recovery);
    try {
      await handle.establishProjection({ signal });
      signal.throwIfAborted();
      for (const { snapshot, completed } of handle.archiveSettlement()) await settle(snapshot, completed);
    } finally { await handle.close(); }
  }

  async releaseConversationResidency(
    input: ReleaseConversationResidencyInput,
  ): Promise<"released" | "busy" | "undelivered"> {
    this.#assertAttach(input);
    const retire = this.#runtimeClient.retireSession;
    if (!retire) return "released";
    const sessionId = input.binding.backendConversationId;
    if ([...this.#handles].some((handle) => handle.binding.backendConversationId === sessionId)) {
      return "busy";
    }
    const request = { sessionId, cwd: input.workspace.canonicalPath };
    let outcome = await retire.call(this.#runtimeClient, request);
    if (outcome === "undelivered") {
      // Only output no main has applied holds the query. Attaching applies
      // and acknowledges it, as opening the thread would; a failed query
      // drains the same way before its hydration fails and evicts it.
      try {
        const handle = await this.attach(input);
        try { await handle.establishProjection({ signal: AbortSignal.timeout(15_000) }); }
        finally { await handle.close({ reason: "evicted" }); }
      } catch (error) {
        console.warn("claude_residency_drain_failed", {
          sessionId, reason: error instanceof Error ? error.message.slice(0, 240) : "unknown",
        });
      }
      outcome = await retire.call(this.#runtimeClient, request);
    }
    return outcome === "retired" || outcome === "absent" ? "released" : outcome;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled([...this.#historyReaders].map(reader => reader.close()));
    this.#historyReaders.clear();
    const handles = [...this.#handles];
    await Promise.allSettled(
      handles.map(async (handle) => await handle.close()),
    );
    this.#handles.clear();
  }

  #recordPermissionModeEvidence(
    applicationThreadId: string,
    evidence: {
      readonly generation: number;
      readonly mode: import("@anthropic-ai/claude-agent-sdk").PermissionMode;
      readonly source: "init" | "setter" | "status";
    },
  ): void {
    const scope = {
      tenantId: this.connection.tenantId,
      principalId: this.connection.ownerPrincipalId,
    };
    const current = this.#settings.get(scope, applicationThreadId);
    if (
      evidence.source === "init" &&
      current.permissionMode === null &&
      isClaudePermissionMode(evidence.mode) &&
      isClaudePermissionModeAllowed(evidence.mode, this.#permissionPolicy)
    ) {
      this.#settings.adoptImportedPermissionMode(scope, applicationThreadId, {
        expectedRevision: current.revision,
        permissionMode: evidence.mode,
        queryGeneration: evidence.generation,
        now: Date.parse(this.#now()),
      });
      return;
    }
    const latest = this.#settings.get(scope, applicationThreadId);
    this.#settings.confirmEffectivePermissionMode(scope, applicationThreadId, {
      expectedRevision: latest.revision,
      permissionMode: isClaudePermissionMode(evidence.mode)
        ? evidence.mode
        : null,
      classification: isClaudePermissionMode(evidence.mode)
        ? "recognized"
        : "external_custom",
      queryGeneration: evidence.generation,
      now: Date.parse(this.#now()),
    });
  }

  #recordModelEvidence(
    applicationThreadId: string,
    evidence: { readonly generation: number; readonly model: string },
  ): void {
    const scope = {
      tenantId: this.connection.tenantId,
      principalId: this.connection.ownerPrincipalId,
    };
    const current = this.#settings.get(scope, applicationThreadId);
    this.#settings.confirmEffectiveModel(scope, applicationThreadId, {
      expectedRevision: current.revision,
      model: evidence.model,
      queryGeneration: evidence.generation,
      now: Date.parse(this.#now()),
    });
  }

  #recordEffortEvidence(
    applicationThreadId: string,
    evidence: { readonly generation: number; readonly effort: string | null },
  ): void {
    const scope = {
      tenantId: this.connection.tenantId,
      principalId: this.connection.ownerPrincipalId,
    };
    const current = this.#settings.get(scope, applicationThreadId);
    this.#settings.confirmEffectiveEffort(scope, applicationThreadId, {
      expectedRevision: current.revision,
      effort: evidence.effort,
      queryGeneration: evidence.generation,
      now: Date.parse(this.#now()),
    });
  }

  #recordQueryGenerationLost(
    applicationThreadId: string,
    generation: number,
  ): void {
    const scope = {
      tenantId: this.connection.tenantId,
      principalId: this.connection.ownerPrincipalId,
    };
    const current = this.#settings.get(scope, applicationThreadId);
    if (
      current.effectiveModelGeneration !== generation &&
      current.effectiveEffortGeneration !== generation &&
      current.effectivePermissionGeneration !== generation
    ) {
      return;
    }
    this.#settings.markEffectiveUnknown(scope, applicationThreadId, {
      expectedRevision: current.revision,
      now: Date.parse(this.#now()),
    });
  }

  #recordEffectiveAxisUnknown(
    applicationThreadId: string,
    generation: number,
    axis: "model" | "effort" | "permission",
  ): void {
    const scope = {
      tenantId: this.connection.tenantId,
      principalId: this.connection.ownerPrincipalId,
    };
    const current = this.#settings.get(scope, applicationThreadId);
    const effectiveGeneration =
      axis === "model"
        ? current.effectiveModelGeneration
        : axis === "effort"
          ? current.effectiveEffortGeneration
          : current.effectivePermissionGeneration;
    if (effectiveGeneration !== generation) return;
    this.#settings.markEffectiveAxisUnknown(scope, applicationThreadId, {
      expectedRevision: current.revision,
      axis,
      queryGeneration: generation,
      now: Date.parse(this.#now()),
    });
  }

  #allocateQueryGeneration(): number {
    if (this.#nextQueryGeneration >= Number.MAX_SAFE_INTEGER) {
      throw new Error("claude_query_generation_exhausted");
    }
    this.#nextQueryGeneration += 1;
    return this.#nextQueryGeneration;
  }

  #assertPermissionModeAllowed(mode: ClaudePermissionMode): void {
    if (isClaudePermissionModeAllowed(mode, this.#permissionPolicy)) return;
    throw claudeError(
      "rejected",
      "The selected Claude permission mode is no longer allowed.",
      "claude_permission_mode_rejected",
    );
  }

  #assertModelPolicyAllowed(model: string, effort: string | null): void {
    if (
      effort === null
        ? this.#modelPolicy.isModelWithoutReasoningEffortAllowed({
            modelId: model,
          })
        : this.#modelPolicy.isSelectionAllowed({
            modelId: model,
            reasoningEffort: effort,
          })
    ) {
      return;
    }
    throw claudeError(
      "rejected",
      "This model or reasoning effort is not allowed by the backend policy.",
      "model_policy_rejected",
    );
  }

  #historyAuthentication(
    scope: Readonly<{ tenantId: string; principalId: string }>,
    applicationThreadId: string,
    nativeSessionId: string,
  ): ClaudeHistoryAuthentication {
    const permittedByOperationId = new Map<string, boolean>();
    const skillByNativeUserUuid = new Map<string, string | null>();
    const forkChild = this.#settings.findForkChild(scope, applicationThreadId);
    return {
      ...(forkChild?.nativeSessionId === nativeSessionId
        ? { forkOmittedTaskNotifications: forkChild.omittedTaskNotificationUuids }
        : {}),
      steerOperations: this.#settings.listSteerOperations(scope, applicationThreadId),
      taskLifecycleReceipts: this.#settings.listTaskLifecycleReceipts(scope, applicationThreadId, nativeSessionId),
      attachmentProvenanceKey: this.#attachmentProvenanceKey,
      forkBoundaryAuthentication: this.#forkBoundaryAuthentication,
      isApplicationInputOperation: (applicationOperationId) => {
        const cached = permittedByOperationId.get(applicationOperationId);
        if (cached !== undefined) return cached;
        const permitted = this.#settings.hasOperationSnapshot(scope, {
          applicationThreadId,
          applicationOperationId,
        });
        permittedByOperationId.set(applicationOperationId, permitted);
        return permitted;
      },
      resolveSkillName: (nativeUserMessageUuid) => {
        if (skillByNativeUserUuid.has(nativeUserMessageUuid)) {
          return skillByNativeUserUuid.get(nativeUserMessageUuid) ?? undefined;
        }
        const skillName = this.#settings.findSkillInvocation(
          scope,
          applicationThreadId,
          nativeUserMessageUuid,
        )?.skillName;
        skillByNativeUserUuid.set(nativeUserMessageUuid, skillName ?? null);
        return skillName;
      },
    };
  }

  async #probe(cwd: string, cache: "allow" | "bypass" = "bypass") {
    const versionObservation = this.#newVersionObservation("health_probe");
    try {
      return await this.#runtimeClient.probe({
        executablePath: this.#executablePath,
        cwd,
        timeoutMs: this.#initializationTimeoutMs,
        environment: this.#childEnvironment,
        cache,
        onVersionAssessment: versionObservation.observeVersionAssessment,
      });
    } catch (error) {
      versionObservation.failed();
      throw error;
    }
  }

  #newVersionObservation(
    source: ClaudeRuntimeVersionObservationSource,
  ): ClaudeRuntimeVersionObservation {
    return (
      this.#beginVersionObservation?.(source) ??
      Object.freeze({
        source,
        generation: 0,
        observeVersionAssessment: () => undefined,
        failed: () => undefined,
      })
    );
  }

  /**
   * Claude Code persists Sedes' startup message on every launch, but the SDK
   * reports session info only once a transcript has a prompt or title. A
   * transcript holding only startup messages still exists natively: it must
   * be resumed, because a fresh launch reusing its ID is rejected, and it
   * reads as an empty history.
   */
  async #sessionExists(
    sessionId: string,
    workspace: ValidatedWorkspace,
  ): Promise<boolean> {
    const info = await this.#runtimeClient.getSessionInfo(
      sessionId,
      { dir: workspace.canonicalPath },
      this.#childEnvironment,
    );
    if (!info) {
      return await this.#runtimeClient.hasSessionTranscript(
        sessionId,
        { dir: workspace.canonicalPath },
        this.#childEnvironment,
      );
    }
    if (info.sessionId !== sessionId) {
      throw sessionIdentityMismatch();
    }
    if (info.cwd && info.cwd !== workspace.canonicalPath) {
      throw new Error("claude_session_workspace_mismatch");
    }
    return true;
  }

  /** Native history through the transcript's true tip. */
  async #readMessages(
    sessionId: string,
    workspace: ValidatedWorkspace,
  ): Promise<SessionMessage[]> {
    if (!(await this.#sessionExists(sessionId, workspace))) {
      throw claudeError(
        "not_found",
        "The Claude session was not found.",
        "claude_session_not_found",
      );
    }
    const messages = await this.#runtimeClient.getSessionMessages(
      sessionId,
      { dir: workspace.canonicalPath },
      this.#childEnvironment,
    );
    assertClaudeHistorySession(messages, sessionId);
    return messages;
  }

  #assertAttach(
    input: AttachConversationInput | ReadConversationInput | ReleaseConversationResidencyInput,
  ): void {
    this.#assertScope(input.scope);
    this.#assertWorkspace(input.workspace);
    this.#assertBinding(
      input.binding,
      input.workspace,
      input.opaqueBindingDetail,
    );
  }

  #assertBinding(
    binding: AttachConversationInput["binding"],
    workspace: ValidatedWorkspace,
    opaqueBindingDetail: string,
  ): void {
    let detail;
    try {
      detail = parseClaudeBindingDetail(opaqueBindingDetail);
    } catch {
      throw bindingMismatch();
    }
    if (
      binding.tenantId !== this.connection.tenantId ||
      binding.ownerPrincipalId !== this.connection.ownerPrincipalId ||
      binding.backendInstanceId !== this.instance.id ||
      binding.connectionProfileId !== this.connection.id ||
      binding.executionEnvironmentId !==
        this.connection.executionEnvironmentId ||
      workspace.summary.environmentId !== binding.executionEnvironmentId ||
      detail.sessionId !== binding.backendConversationId
    ) {
      throw bindingMismatch();
    }
  }

  #assertScope(scope: {
    readonly tenantId: string;
    readonly principalId: string;
  }): void {
    if (
      scope.tenantId !== this.connection.tenantId ||
      scope.principalId !== this.connection.ownerPrincipalId
    ) {
      throw bindingMismatch();
    }
  }

  #assertWorkspace(workspace: ValidatedWorkspace): void {
    if (
      workspace.summary.environmentId !==
        this.connection.executionEnvironmentId ||
      !normalizedAbsolutePath(workspace.canonicalPath)
    ) {
      throw bindingMismatch();
    }
  }

  #assertEnabled(): void {
    if (!this.instance.enabled || !this.connection.enabled) {
      throw claudeError(
        "unavailable",
        "The Claude backend is disabled.",
        "claude_backend_disabled",
      );
    }
  }
}

/**
 * Claude withdrew the input before starting it (Stop cancels queued input),
 * so it never ran. It is returned to the user and never resent automatically.
 */
function claudeWithdrawnReconciliation(): SubmissionReconciliation {
  return { status: "not_accepted", retryable: false, diagnostic: boundDisplayText(
    "Claude withdrew this message before starting it, as it does on Stop, so it was not sent. Nothing was resent. Restore it to send it again, or dismiss it.",
  ) };
}

function reconcileProjectedSubmission(
  projection: ClaudeHistoryProjection,
  messages: readonly SessionMessage[],
  operationId: string,
  retryAnchor: string | undefined,
): SubmissionReconciliation {
  // Search every turn, not just the latest snapshot window: an accepted input
  // can scroll out of it behind later turns, including turns Claude started.
  const matches = projection.usageTurns.filter(
    (turn) => turn.completionCorrelations?.includes(operationId),
  );
  if (matches.length === 0) {
    const anchor = parseRetryAnchor(retryAnchor);
    if (!anchor || !retryAnchorMatches(anchor, messages)) {
      return unresolved(
        "Claude did not expose the submission identity, but the durable pre-submit transcript anchor is missing, invalid, or no longer current.",
      );
    }
    return { status: "not_accepted", retryable: true };
  }
  if (matches.length !== 1) {
    return unresolved(
      "Claude exposed duplicate user-message identities for this submission.",
    );
  }
  const backendTurn = matches[0]!;
  return {
    status: "accepted",
    backendTurn,
    ...(backendTurn.status === "completed" ||
    backendTurn.status === "interrupted" ||
    backendTurn.status === "failed"
      ? { completionIdentity: `${backendTurn.backendTurnId}:${backendTurn.status}` }
      : {}),
  };
}

function parseRetryAnchor(
  value: string | undefined,
): z.infer<typeof retryAnchorSchema> | undefined {
  if (
    value === undefined ||
    Buffer.byteLength(value, "utf8") > MAXIMUM_RETRY_ANCHOR_BYTES
  ) {
    return undefined;
  }
  try {
    return retryAnchorSchema.parse(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function retryAnchorMatches(
  anchor: z.infer<typeof retryAnchorSchema>,
  messages: readonly SessionMessage[],
): boolean {
  return (
    anchor.messageCount === messages.length &&
    anchor.lastMessageUuid === (messages.at(-1)?.uuid ?? null) &&
    anchor.transcriptFingerprint === transcriptFingerprint(messages)
  );
}

function transcriptFingerprint(messages: readonly SessionMessage[]): string {
  const hash = createHash("sha256");
  for (const message of messages) hash.update(message.uuid).update("\0");
  return hash.digest("base64url");
}

function serializeBranchCheckpoint(
  input: z.infer<typeof branchCheckpointSchema>,
): string {
  return Buffer.from(
    JSON.stringify(branchCheckpointSchema.parse(input)),
  ).toString("base64url");
}

function parseBranchCheckpoint(
  value: string,
): z.infer<typeof branchCheckpointSchema> {
  if (Buffer.byteLength(value, "utf8") > MAXIMUM_BRANCH_CHECKPOINT_BYTES) {
    throw invalidBranchCheckpoint();
  }
  try {
    return branchCheckpointSchema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
  } catch {
    throw invalidBranchCheckpoint();
  }
}

function invalidBranchCheckpoint(): BackendError {
  return claudeError(
    "rejected",
    "The Claude fork checkpoint is invalid.",
    "claude_fork_checkpoint_invalid",
  );
}

function discoveryPrefixDigest(
  sessions: readonly {
    readonly sessionId: string;
    readonly lastModified: number;
  }[],
): string {
  return digest(
    sessions
      .map(({ sessionId, lastModified }) => `${sessionId}\0${lastModified}`)
      .join("\n"),
  );
}

function serializeDiscoveryCursor(
  input: z.infer<typeof discoveryCursorSchema>,
): string {
  return Buffer.from(
    JSON.stringify(discoveryCursorSchema.parse(input)),
  ).toString("base64url");
}

function parseDiscoveryCursor(
  value: string,
  workspaceDigest: string,
): z.infer<typeof discoveryCursorSchema> {
  if (Buffer.byteLength(value, "utf8") > MAXIMUM_CURSOR_BYTES) {
    throw claudeError(
      "rejected",
      "The Claude discovery cursor is invalid.",
      "claude_discovery_cursor_invalid",
    );
  }
  try {
    const parsed = discoveryCursorSchema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
    if (parsed.workspaceDigest !== workspaceDigest)
      throw new Error("workspace");
    return parsed;
  } catch (error) {
    if (error instanceof BackendError) throw error;
    throw claudeError(
      "rejected",
      "The Claude discovery cursor is invalid.",
      "claude_discovery_cursor_invalid",
    );
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function bindingMismatch(): BackendError {
  return claudeError(
    "permission_denied",
    "The Claude conversation binding does not match this execution scope.",
    "claude_binding_mismatch",
  );
}

function unresolved(diagnostic: string): SubmissionReconciliation {
  return { status: "unresolved", diagnostic: boundDisplayText(diagnostic) };
}

function claudeError(
  category: ConstructorParameters<typeof BackendError>[0]["category"],
  safeMessage: string,
  backendCode: string,
  retryable = false,
  cause?: unknown,
): BackendError {
  return new BackendError({
    category,
    retryable,
    crossedSubmissionBoundary: false,
    safeMessage,
    backendCode,
  }, cause === undefined ? undefined : { cause });
}

function claudeForkOutcomeUnknown(safeMessage: string, cause: unknown): BackendError {
  return new BackendError(
    {
      category: "submission_unknown",
      retryable: false,
      crossedSubmissionBoundary: true,
      safeMessage,
      backendCode: "claude_fork_outcome_unknown",
    },
    { cause },
  );
}

/** A definite fork failure: the reserved child is not, and will not be, adopted. */
function claudeForkFailed(
  safeMessage: string,
  backendCode: string,
  options: { readonly retryable: boolean; readonly futile: boolean; readonly cause?: unknown },
): BackendError {
  return new BackendError(
    {
      category: options.retryable ? "unavailable" : "invalid_state",
      retryable: options.retryable,
      crossedSubmissionBoundary: false,
      safeMessage,
      backendCode,
      ...(options.futile ? { forkRestart: "futile" as const } : {}),
    },
    options.cause === undefined ? undefined : { cause: options.cause },
  );
}

function claudeForkLaunchRefusal(code: ClaudeForkLaunchFailureCode, cause: unknown): BackendError {
  switch (code) {
    case "claude_fork_launch_refused_version":
      return claudeForkFailed("Claude did not start the fork: this Claude Code version is not supported.", code, { retryable: false, futile: true, cause });
    case "claude_fork_launch_refused_login":
      return claudeForkFailed("Claude did not start the fork: the Claude subscription login is unavailable.", code, { retryable: false, futile: true, cause });
    case "claude_fork_launch_refused_capacity":
      return claudeForkFailed("Claude did not start the fork: the remote Claude runtime already holds its maximum of 32 sessions. Close or archive idle Claude threads there and try again.", code, { retryable: true, futile: false, cause });
    default:
      return claudeForkFailed("Claude did not start the fork. Nothing was created.", code, { retryable: true, futile: false, cause });
  }
}

function claudeForkLaunchFailed(code: ClaudeForkLaunchFailureCode, created: boolean, cause: unknown): BackendError {
  // The child transcript stays on disk; an aborted fork only hides it from discovery.
  const outcome = created ? "The child session it created will not be used." : "No child was created.";
  switch (code) {
    case "claude_fork_effective_settings_mismatch":
      return claudeForkFailed(`Claude did not start the fork with the child's model. ${outcome}`, code, { retryable: false, futile: true, cause });
    case "claude_fork_effort_unconfirmed":
      return claudeForkFailed(`Claude did not accept the child's effort setting. ${outcome}`, code, { retryable: false, futile: true, cause });
    case "claude_fork_launch_started_turn":
      return claudeForkFailed(`Claude began a model turn while creating the fork, so it was stopped. ${outcome}`, code, { retryable: false, futile: true, cause });
    default:
      return claudeForkFailed(`Claude could not create the fork. ${outcome}`, code, { retryable: true, futile: false, cause });
  }
}

function mapClaudeForkReadError(error: unknown): BackendError {
  if (error instanceof BackendError) return error;
  return mapClaudeReadError(error);
}

function sessionIdentityMismatch(): BackendError {
  return claudeError(
    "incompatible_protocol",
    "Claude returned session data for another native conversation.",
    "claude_session_identity_mismatch",
  );
}

function mapClaudeReadError(error: unknown): BackendError {
  if (error instanceof BackendError) return error;
  if (
    error instanceof Error &&
    error.message === "claude_session_workspace_mismatch"
  ) {
    return claudeError(
      "invalid_state",
      "The Claude session belongs to another workspace.",
      "claude_session_workspace_mismatch",
    );
  }
  if (error instanceof ClaudeHistoryProjectionError) {
    if (error.code === "claude_message_payload_too_large") {
      return claudeError(
        "incompatible_protocol",
        "Claude returned conversation content that exceeds the supported message size.",
        error.code,
        false,
        error,
      );
    }
    if (error.code === "claude_history_session_identity_mismatch") {
      return sessionIdentityMismatch();
    }
    if (error.code === "history_too_large") {
      return claudeError(
        "unavailable",
        "This Claude thread is too large to display safely.",
        error.code,
      );
    }
    if (error.code === "claude_history_cursor_invalid") {
      return claudeError(
        "rejected",
        "The Claude history cursor is invalid.",
        error.code,
      );
    }
    return claudeError(
      "incompatible_protocol",
      "Claude returned incomplete or invalid session history.",
      error.code,
    );
  }
  return claudeError(
    "unavailable",
    "Claude session data is temporarily unavailable.",
    "claude_sdk_read_failed",
    true,
    error,
  );
}
