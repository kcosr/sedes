import type { ThreadNotificationOrigin } from "../../shared/protocol/thread-notifications.js";
import { assertAutomationDispatchClaim } from "../db/repositories/automation-dispatch-claim.js";
import type { AutomationThreadCopyIdentity } from "../db/repositories/conversation-binding-repository.js";
import type { EnvironmentVariablesService, PreparedThreadEnvironmentVariables } from "../environment-variables/environment-variables-service.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  AgentConnectionProfile,
  ConversationBinding,
  BackendCatalog,
  ConversationBackendDriver,
  ConversationCreationIdentity,
  ConversationSubmissionSource,
  CreateConversationResult,
  RegisteredBackendActionInput,
} from "../backends/contracts.js";
import type { BackendEffectiveSettings } from "../../shared/protocol/backend.js";
import {
  hasDeliverableComposerInput,
  type DeliveryInputOrigin,
} from "../../shared/protocol/conversation.js";
import { BackendError } from "../backends/contracts.js";
import type { AgentBackendRegistry } from "../backends/registry.js";
import {
  ConversationCreationTransaction,
  type ResolvedSavedAgentBackendConfiguration,
  type SavedAgentBackendAdapter,
} from "../backends/saved-agent-adapter.js";
import type { ConversationBindingRecord } from "../db/repositories/conversation-binding-repository.js";
import type { ConversationBindingRepository } from "../db/repositories/conversation-binding-repository.js";
import type {
  ConversationCreationAttemptRecord,
  ConversationCreationRepository,
} from "../db/repositories/conversation-creation-repository.js";
import type {
  ConversationDraftRecord,
  ConversationDraftRepository,
} from "../db/repositories/conversation-draft-repository.js";
import type { SubmissionCompletionRepository } from "../db/repositories/submission-completion-repository.js";
import { DomainError } from "../domain/errors.js";
import type { ValidatedWorkspace } from "../execution/contracts.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { ToolInitiator } from "../agent-tools/contracts/tool-initiator.js";
import type { ConversationActorManager } from "./conversation-actor-manager.js";
import type { ComposerAttachmentDeliveryService } from "../composer-attachments/composer-attachment-delivery-service.js";
import { ThreadCompletionCallbackRepository } from "../db/repositories/thread-completion-callback-repository.js";
import { boundDisplayText } from "./payload-policy.js";
import type { ClientOrigin, DirectInputRequest } from "../../shared/protocol/thread-input.js";
import { DirectInputRepository } from "../db/repositories/direct-input-repository.js";
import { initializeDelegatedThreadPlayback } from "../db/repositories/notification-repository.js";

export interface ResolvedLifecycleTarget {
  readonly connection: AgentConnectionProfile;
  readonly workspace: ValidatedWorkspace;
  readonly title?: string;
}

export interface ConversationLifecycleTargetResolver {
  resolveNew(
    scope: RequestScope,
    input: {
      readonly connectionProfileId: string;
      readonly workspaceId: string;
    },
    signal?: AbortSignal,
  ): Promise<ResolvedLifecycleTarget>;
  resolve(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<ResolvedLifecycleTarget>;
}

export interface ResolvedNewThreadBootstrap {
  readonly backendAdapter: SavedAgentBackendAdapter;
  readonly backendConfiguration: ResolvedSavedAgentBackendConfiguration;
  /** Durable revision/configuration fences, evaluated inside the create transaction. */
  readonly assertDurableFences: (
    transaction: ConversationCreationTransaction,
  ) => void;
  /** Optional Sedes-tool policy replacement for the trigger-created default. */
  readonly initializeAgentTools?: (input: {
    readonly transaction: ConversationCreationTransaction;
    readonly applicationThreadId: string;
    readonly now: number;
  }) => void;
}

/**
 * Provider-specific persistence participates in the SQLite transaction opened
 * by the lifecycle service. Implementations must not perform external calls
 * and must replay identical initialize/detail/intent writes idempotently.
 */
export interface BackendThreadPersistenceAdapter {
  readonly database: Database.Database;
  initializeThread(
    scope: RequestScope,
    applicationThreadId: string,
    connection: AgentConnectionProfile,
  ): void;
  initializeForkThread(
    scope: RequestScope,
    sourceApplicationThreadId: string,
    childApplicationThreadId: string,
    connection: AgentConnectionProfile,
    effectiveSettings: BackendEffectiveSettings,
  ): void;
  readForkSettings(
    scope: RequestScope,
    childApplicationThreadId: string,
  ): BackendEffectiveSettings;
  initializeNewThread(
    scope: RequestScope,
    applicationThreadId: string,
    connection: AgentConnectionProfile,
    catalog: BackendCatalog,
  ): void;
  validateInitialization(
    scope: RequestScope,
    applicationThreadId: string,
    catalog: BackendCatalog,
  ): void;
  initializationActions(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
  ): readonly RegisteredBackendActionInput[];
  recordSubmissionIntent(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    input: {
      readonly applicationOperationId: string;
      readonly mutationId: string;
      readonly reconciliationToken: string;
    },
  ): void;
  hasSubmissionIntent(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    applicationOperationId: string,
  ): boolean;
  saveBoundBindingDetail(
    scope: RequestScope,
    applicationThreadId: string,
    opaqueBindingDetail: string,
  ): void;
}

export type LifecycleBoundResult = {
  readonly status: "bound";
  readonly binding: ConversationBindingRecord;
};

export type LifecycleRecoveryResult = {
  readonly status: "recovery_required";
  readonly attempt: ConversationCreationAttemptRecord;
  readonly retryable: boolean;
};

export type LifecycleAbortedResult = {
  readonly status: "aborted";
  readonly attempt: ConversationCreationAttemptRecord;
  readonly settingsRejection?: string;
};

export type FirstSendResult =
  LifecycleBoundResult | LifecycleRecoveryResult | LifecycleAbortedResult;

type ToolFirstSendIdentity = {
  readonly attemptId?: string;
  readonly prompt: string;
  readonly mutationId: string;
} & (
  | { readonly sourceKind: "agent_control"; readonly initiatingAgentThreadId: string;
      readonly completionCallback?: { readonly id: string; readonly callerThreadId: string } }
  | { readonly sourceKind: "principal_client"; readonly initiatingToolClientId: string }
);

type InFlightAttemptOperation = {
  readonly promise: Promise<FirstSendResult>;
  readonly retryMutationId?: string;
};

export class ConversationLifecycleService {
  readonly #scheduleSettleRefresh?: (scope: RequestScope, threadId: string) => void;
  readonly #onThreadPlaybackChanged?: (scope: RequestScope, threadId: string, revision: number) => void;
  readonly #registry: AgentBackendRegistry;
  readonly #targets: ConversationLifecycleTargetResolver;
  readonly #backendPersistence: ReadonlyMap<
    string,
    BackendThreadPersistenceAdapter
  >;
  readonly #bindings: ConversationBindingRepository;
  readonly #creation: ConversationCreationRepository;
  readonly #drafts: ConversationDraftRepository;
  readonly #completion: SubmissionCompletionRepository;
  readonly #actors: ConversationActorManager;
  readonly #attachmentDelivery?: ComposerAttachmentDeliveryService;
  readonly #callbacks: ThreadCompletionCallbackRepository;
  readonly #environmentVariables?: EnvironmentVariablesService;
  readonly #now: () => number;
  readonly #id: () => string;
  readonly #inFlightFirstSends = new Map<string, Promise<FirstSendResult>>();
  readonly #inFlightAttemptOperations = new Map<
    string,
    InFlightAttemptOperation
  >();

  constructor(input: {
    readonly environmentVariables?: EnvironmentVariablesService;
    readonly registry: AgentBackendRegistry;
    readonly targets: ConversationLifecycleTargetResolver;
    readonly backendPersistence: ReadonlyMap<
      string,
      BackendThreadPersistenceAdapter
    >;
    readonly bindings: ConversationBindingRepository;
    readonly creation: ConversationCreationRepository;
    readonly drafts: ConversationDraftRepository;
    readonly completion: SubmissionCompletionRepository;
    readonly actors: ConversationActorManager;
    readonly attachmentDelivery?: ComposerAttachmentDeliveryService;
    readonly scheduleSettleRefresh?: (scope: RequestScope, threadId: string) => void;
    readonly onThreadPlaybackChanged?: (scope: RequestScope, threadId: string, revision: number) => void;
    readonly now?: () => number;
    readonly id?: () => string;
  }) {
    if (
      input.bindings.database !== input.creation.database ||
      input.bindings.database !== input.drafts.database ||
      input.bindings.database !== input.completion.database ||
      [...input.backendPersistence.values()].some(
        ({ database }) => database !== input.bindings.database,
      )
    ) {
      throw new Error(
        "Conversation lifecycle repositories must share one database connection.",
      );
    }
    this.#scheduleSettleRefresh = input.scheduleSettleRefresh;
    this.#onThreadPlaybackChanged = input.onThreadPlaybackChanged;
    this.#environmentVariables = input.environmentVariables;
    this.#registry = input.registry;
    this.#targets = input.targets;
    this.#backendPersistence = input.backendPersistence;
    this.#bindings = input.bindings;
    this.#creation = input.creation;
    this.#drafts = input.drafts;
    this.#completion = input.completion;
    this.#actors = input.actors;
    this.#attachmentDelivery = input.attachmentDelivery;
    this.#callbacks = new ThreadCompletionCallbackRepository(
      input.bindings.database,
    );
    this.#now = input.now ?? Date.now;
    this.#id = input.id ?? randomUUID;
  }

  #agentMessageOrigin(
    scope: RequestScope,
    sourceThreadId: string,
  ): DeliveryInputOrigin {
    const source = this.#bindings.findThreadDefinition(scope, sourceThreadId);
    if (!source) {
      throw new DomainError(
        "not_found",
        "The initiating agent thread was not found.",
      );
    }
    return {
      kind: "agent_message",
      sourceThreadId,
      sourceThreadLabel: boundDisplayText(source.title),
    };
  }

  findThreadConfigurationCopy(
    scope: RequestScope,
    input: {
      readonly sourceApplicationThreadId: string;
      readonly title: string;
      readonly mutationId: string;
      readonly automation?: AutomationThreadCopyIdentity;
    },
  ):
    | {
        readonly applicationThreadId: string;
        readonly workspaceId: string;
        readonly targetId: string;
        readonly draft: ConversationDraftRecord;
      }
    | undefined {
    const receipt = this.#bindings.findThreadConfigurationCopyReceipt(
      scope,
      input,
    );
    return receipt
      ? {
          ...receipt,
          draft: this.#drafts.get(scope, receipt.applicationThreadId),
        }
      : undefined;
  }

  async createServerDraft(
    scope: RequestScope,
    input: {
      readonly id?: string;
      readonly workspaceId: string;
      readonly connectionProfileId: string;
      readonly title: string;
      readonly initialText?: string;
      readonly environmentVariables?: PreparedThreadEnvironmentVariables;
      readonly bootstrap?: ResolvedNewThreadBootstrap;
      /** Application-owned SQLite initialization in the same create transaction. */
      readonly initializeApplicationThread?: (input: {
        readonly transaction: ConversationCreationTransaction;
        readonly applicationThreadId: string;
        readonly target: ResolvedLifecycleTarget;
        readonly now: number;
      }) => void;
      readonly savedAgentOrigin?: {
        readonly agentId: string;
        readonly agentRevision: number;
        readonly agentName: string;
      };
      readonly toolCreationOrigin?: {
        readonly initiator: ToolInitiator;
        readonly mutationId: string;
      };
      readonly configurationCopy?: {
        readonly sourceApplicationThreadId: string;
        readonly mutationId: string;
        readonly automation?: AutomationThreadCopyIdentity;
      };
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly applicationThreadId: string;
    readonly draft: ConversationDraftRecord;
  }> {
    if (input.id && input.bootstrap) {
      throw new Error(
        "Saved Agent thread creation does not accept a caller-selected draft ID.",
      );
    }
    if (input.id && input.toolCreationOrigin) {
      throw new Error(
        "Tool-created drafts require a server-selected thread ID.",
      );
    }
    if (input.configurationCopy && (!input.bootstrap || input.id)) {
      throw new Error(
        "Thread configuration copies require resolved bootstrap settings and a server-selected ID.",
      );
    }
    if (input.savedAgentOrigin && !input.bootstrap) {
      throw new Error(
        "Saved Agent thread origin requires resolved bootstrap settings.",
      );
    }
    if (input.savedAgentOrigin && (input.id || input.configurationCopy)) {
      throw new Error(
        "Saved Agent thread origin requires a new non-copy thread.",
      );
    }
    if (input.configurationCopy) {
      const replay = this.#bindings.findThreadConfigurationCopyReceipt(scope, {
        ...input.configurationCopy,
        title: input.title,
      });
      if (replay) {
        return {
          applicationThreadId: replay.applicationThreadId,
          draft: this.#drafts.get(scope, replay.applicationThreadId),
        };
      }
    }
    if (input.id) {
      const existing = this.#bindings.findThreadDefinition(scope, input.id);
      if (existing) {
        const draft = this.#drafts.find(scope, input.id);
        if (
          existing.workspaceId !== input.workspaceId ||
          existing.connectionProfileId !== input.connectionProfileId ||
          existing.title !== input.title ||
          existing.backingState !== "unbound" ||
          !draft ||
          draft.text !== (input.initialText ?? "")
        ) {
          throw new DomainError(
            "conflict",
            "The requested draft ID is already used by different state.",
          );
        }
        return { applicationThreadId: input.id, draft };
      }
    }
    signal?.throwIfAborted();
    const now = this.#now();
    const resolved = await this.#targets.resolveNew(
      scope,
      {
        connectionProfileId: input.connectionProfileId,
        workspaceId: input.workspaceId,
      },
      signal,
    );
    signal?.throwIfAborted();
    if (resolved.connection.id !== input.connectionProfileId) {
      throw new DomainError(
        "conflict",
        "The resolved connection does not match the requested target.",
      );
    }
    if (
      resolved.connection.tenantId !== scope.tenantId ||
      resolved.connection.ownerPrincipalId !== scope.principalId ||
      resolved.workspace.summary.id !== input.workspaceId ||
      resolved.workspace.summary.environmentId !==
        resolved.connection.executionEnvironmentId
    ) {
      throw new DomainError(
        "conflict",
        "The resolved draft target does not match the requested scope and workspace.",
      );
    }
    const variables = input.environmentVariables ?? this.#environmentVariables?.prepare(scope, input.connectionProfileId);
    let catalog: BackendCatalog | undefined;
    if (!input.bootstrap) {
      try {
        catalog = await this.#registry
          .driver(resolved.connection)
          .catalog({ scope, workspace: resolved.workspace });
        signal?.throwIfAborted();
      } catch {
        signal?.throwIfAborted();
        catalog = { models: [], commands: [], skills: [], notices: [] };
      }
    }
    signal?.throwIfAborted();
    const { applicationThreadId, draft, playbackRevision } = this.#bindings.database.transaction(() => {
      if (input.configurationCopy) {
        const replay = this.#bindings.findThreadConfigurationCopyReceipt(
          scope,
          {
            ...input.configurationCopy,
            title: input.title,
          },
        );
        if (replay) {
          return {
            applicationThreadId: replay.applicationThreadId,
            draft: this.#drafts.get(scope, replay.applicationThreadId),
          };
        }
      }
      const transaction = ConversationCreationTransaction.fromActiveDatabase(
        this.#bindings.database,
      );
      input.bootstrap?.assertDurableFences(transaction);
      const created = this.#bindings.createUnboundThread(scope, {
        ...(input.id ? { id: input.id } : {}),
        workspaceId: input.workspaceId,
        connectionProfileId: input.connectionProfileId,
        title: input.title,
        ...(input.initialText !== undefined
          ? { initialText: input.initialText }
          : {}),
        now,
      });
      if (variables) this.#environmentVariables?.initialize(scope, created.id, variables);
      let playbackRevision: number | undefined;
      if (input.toolCreationOrigin) {
        const { initiator, mutationId } = input.toolCreationOrigin;
        this.#bindings.database
          .prepare(
            `INSERT INTO thread_tool_creation_origins(
               tenant_id, owner_principal_id, thread_id, initiator_kind,
               initiating_agent_thread_id, initiating_tool_client_id,
               creation_mutation_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            scope.tenantId,
            scope.principalId,
            created.id,
            initiator.kind,
            initiator.kind === "thread_agent" ? initiator.sourceThreadId : null,
            initiator.kind === "principal_client" ? initiator.clientId : null,
            mutationId,
            now,
          );
        if (initiator.kind === "thread_agent") {
          playbackRevision = initializeDelegatedThreadPlayback(transaction, scope, created.id);
        }
      }
      if (input.savedAgentOrigin) {
        this.#bindings.database
          .prepare(
            `INSERT INTO thread_saved_agent_origins(
               tenant_id, owner_principal_id, thread_id, agent_id,
               agent_revision, agent_name, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            scope.tenantId,
            scope.principalId,
            created.id,
            input.savedAgentOrigin.agentId,
            input.savedAgentOrigin.agentRevision,
            input.savedAgentOrigin.agentName,
            now,
          );
      }
      if (
        created.target.backendInstanceId !==
          resolved.connection.backendInstanceId ||
        created.target.connectionProfileId !== resolved.connection.id ||
        created.target.executionEnvironmentId !==
          resolved.connection.executionEnvironmentId
      ) {
        throw new DomainError(
          "conflict",
          "The materialized thread target changed while its draft was created.",
        );
      }
      if (input.bootstrap) {
        input.bootstrap.backendAdapter.initializeNewThread({
          transaction,
          scope,
          applicationThreadId: created.id,
          connection: resolved.connection,
          resolved: input.bootstrap.backendConfiguration,
        });
        input.bootstrap.initializeAgentTools?.({
          transaction,
          applicationThreadId: created.id,
          now,
        });
      } else {
        this.#persistenceForThread(scope, created.id).initializeNewThread(
          scope,
          created.id,
          resolved.connection,
          catalog!,
        );
      }
      if (input.configurationCopy) {
        this.#bindings.recordThreadConfigurationCopyReceipt(scope, created.id, {
          ...input.configurationCopy,
          workspaceId: input.workspaceId,
          targetId: input.connectionProfileId,
          title: input.title,
          now,
        });
      }
      input.initializeApplicationThread?.({
        transaction,
        applicationThreadId: created.id,
        target: resolved,
        now,
      });
      return {
        applicationThreadId: created.id,
        draft: this.#drafts.get(scope, created.id),
        playbackRevision,
      };
    })();
    if (playbackRevision !== undefined) {
      this.#onThreadPlaybackChanged?.(scope, applicationThreadId, playbackRevision);
    }
    return { applicationThreadId, draft };
  }

  startFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly attemptId?: string;
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly expectedDraftRevision: number;
      readonly origin?: ClientOrigin;
    },
  ): Promise<FirstSendResult> {
    const key = operationKey(scope, applicationThreadId, input.mutationId);
    const existing = this.#inFlightFirstSends.get(key);
    if (existing) return existing;
    const operation = this.#startFirstSend(
      scope,
      applicationThreadId,
      input,
    ).finally(() => {
      if (this.#inFlightFirstSends.get(key) === operation) {
        this.#inFlightFirstSends.delete(key);
      }
    });
    this.#inFlightFirstSends.set(key, operation);
    return operation;
  }

  hasFirstInputMutation(scope: RequestScope, mutationId: string): boolean {
    return (
      this.#creation.findByMutationId(scope, mutationId)?.creationKind ===
      "first_input"
    );
  }

  isBoundFirstInputMutation(scope: RequestScope, mutationId: string): boolean {
    const attempt = this.#creation.findByMutationId(scope, mutationId);
    return attempt?.creationKind === "first_input" && attempt.phase === "bound";
  }

  /** Prepare content and its principal-wide receipt atomically before any provider mutation. */
  async startDirectFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    request: DirectInputRequest,
    /**
     * Revalidates admission inside the transaction and returns the revision the
     * caller validated; a stale revision fails the prepare fence. It may throw
     * to roll the reservation back.
     */
    assertAdmission: () => number,
  ): Promise<FirstSendResult> {
    const receipts = new DirectInputRepository(this.#bindings.database);
    const existing = receipts.replay(scope, applicationThreadId, request);
    if (existing) {
      if (existing.creationAttemptId === null) {
        throw new DomainError("conflict", "This input was admitted through the durable queue.");
      }
      return this.recoverFirstSend(scope, applicationThreadId, existing.creationAttemptId);
    }
    await this.#validateInitialization(scope, applicationThreadId);
    const backendCreationCorrelation = await this.#reserveCreationCorrelation(scope, applicationThreadId);
    const attempt = this.#bindings.database.transaction(() => {
      const replay = receipts.replay(scope, applicationThreadId, request);
      if (replay) {
        if (replay.creationAttemptId === null) throw new DomainError("conflict", "This input was already queued.");
        return this.#creation.get(scope, applicationThreadId, replay.creationAttemptId);
      }
      // Initialization can await provider work. Inventory/recovery authority
      // must still be current at the atomic first-send admission boundary.
      const expectedThreadRevision = assertAdmission();
      const prepared = this.#creation.prepare(scope, applicationThreadId, {
        attemptId: this.#id(), mutationId: request.mutationId,
        expectedThreadRevision, creationKind: "first_input", sourceKind: "direct_input",
        initialInputText: request.text, initialAttachmentIds: [], origin: request.origin,
        backendCreationCorrelation, now: this.#now(),
      });
      receipts.record(scope, applicationThreadId, request, {
        admittedMode: "submit", creationAttemptId: prepared.attemptId, now: this.#now(),
      });
      return prepared;
    })();
    return this.recoverFirstSend(scope, applicationThreadId, attempt.attemptId);
  }

  /** Commit route provenance and the optional publication grant before the provider sees the first input. */
  async startNotificationFirstSend(
    scope: RequestScope, threadId: string, input: {
      readonly mutationId: string; readonly text: string; readonly inputOrigin: ThreadNotificationOrigin;
      readonly expectedThreadRevision: number; readonly onAdmission: () => void;
    },
  ): Promise<FirstSendResult> {
    await this.#validateInitialization(scope, threadId);
    const correlation = await this.#reserveCreationCorrelation(scope, threadId);
    const attempt = this.#bindings.database.transaction(() => {
      input.onAdmission();
      return this.#creation.prepare(scope, threadId, {
        attemptId: this.#id(), mutationId: input.mutationId, expectedThreadRevision: input.expectedThreadRevision,
        creationKind: "first_input", sourceKind: "direct_input", notificationOrigin: input.inputOrigin,
        initialInputText: input.text, initialAttachmentIds: [], backendCreationCorrelation: correlation, now: this.#now(),
      });
    })();
    return this.recoverFirstSend(scope, threadId, attempt.attemptId);
  }

  /** Look up an unfinished notification first send without starting its recovery. */
  notificationFirstSendRecovery(scope: RequestScope, threadId: string, deliveryId: string): (() => Promise<FirstSendResult>) | undefined {
    const attempt = this.#creation.findByMutationId(scope, deliveryId);
    if (!attempt) return;
    if (attempt.applicationThreadId !== threadId || attempt.notificationOrigin?.deliveryId !== deliveryId)
      throw new DomainError("conflict", "The notification mutation does not match its durable first send.");
    if (attempt.phase === "bound") return;
    return () => this.recoverFirstSend(scope, threadId, attempt.attemptId);
  }

  startAutomationFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly attemptId?: string;
      readonly automationId: string;
      readonly automationRunId: string;
      readonly prompt: string;
      readonly mutationId: string;
      readonly claimToken: string;
    },
  ): Promise<FirstSendResult> {
    const key = operationKey(scope, applicationThreadId, input.mutationId);
    const existing = this.#inFlightFirstSends.get(key);
    if (existing) return existing;
    const operation = this.#startAutomationFirstSend(
      scope,
      applicationThreadId,
      input,
    ).finally(() => {
      if (this.#inFlightFirstSends.get(key) === operation) {
        this.#inFlightFirstSends.delete(key);
      }
    });
    this.#inFlightFirstSends.set(key, operation);
    return operation;
  }

  #abortedResult(scope: RequestScope, attempt: ConversationCreationAttemptRecord): LifecycleAbortedResult {
    if (attempt.initiatingAgentThreadId) this.#scheduleSettleRefresh?.(scope, attempt.initiatingAgentThreadId);
    return { status: "aborted", attempt };
  }

  startAgentControlFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly attemptId?: string;
      readonly initiatingAgentThreadId: string;
      readonly completionCallback?: {
        readonly id: string;
        readonly callerThreadId: string;
      };
      readonly prompt: string;
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly assertAdmission?: () => void;
    },
  ): Promise<FirstSendResult> {
    const key = operationKey(scope, applicationThreadId, input.mutationId);
    const existing = this.#inFlightFirstSends.get(key);
    if (existing) return existing;
    const operation = this.#startToolFirstSend(scope, applicationThreadId, {
      ...input,
      sourceKind: "agent_control",
    }).finally(() => {
      if (this.#inFlightFirstSends.get(key) === operation) {
        this.#inFlightFirstSends.delete(key);
      }
    });
    this.#inFlightFirstSends.set(key, operation);
    return operation;
  }

  startPrincipalClientFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly attemptId?: string;
      readonly initiatingToolClientId: string;
      readonly prompt: string;
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly assertAdmission?: () => void;
    },
  ): Promise<FirstSendResult> {
    const key = operationKey(scope, applicationThreadId, input.mutationId);
    const existing = this.#inFlightFirstSends.get(key);
    if (existing) return existing;
    const operation = this.#startToolFirstSend(scope, applicationThreadId, {
      ...input,
      sourceKind: "principal_client",
    }).finally(() => {
      if (this.#inFlightFirstSends.get(key) === operation) {
        this.#inFlightFirstSends.delete(key);
      }
    });
    this.#inFlightFirstSends.set(key, operation);
    return operation;
  }

  toolFirstSendReplay(scope: RequestScope, applicationThreadId: string, input: ToolFirstSendIdentity):
    { result: FirstSendResult } | { resumeFirstSend: () => Promise<FirstSendResult> } | undefined {
    const replay = this.#creation.findByMutationId(scope, input.mutationId);
    if (!replay) return;
    const callback = this.#callbacks.findForTargetOperation(
      scope,
      applicationThreadId,
      input.mutationId,
    );
    if (
      replay.applicationThreadId !== applicationThreadId ||
      (input.attemptId !== undefined &&
        replay.attemptId !== input.attemptId) ||
      replay.creationKind !== "first_input" ||
      replay.sourceKind !== input.sourceKind ||
      replay.initiatingAgentThreadId !==
        (input.sourceKind === "agent_control"
          ? input.initiatingAgentThreadId
          : null) ||
      replay.initiatingToolClientId !==
        (input.sourceKind === "principal_client"
          ? input.initiatingToolClientId
          : null) ||
      replay.initialInputText !== input.prompt ||
      (callback?.callerThreadId ?? null) !==
        (input.sourceKind === "agent_control"
          ? (input.completionCallback?.callerThreadId ?? null)
          : null) ||
      (input.sourceKind === "agent_control" &&
        input.completionCallback !== undefined &&
        callback?.id !== input.completionCallback.id)
    ) {
      throw new DomainError(
        "conflict",
        "The tool-control mutation ID was reused with different input.",
      );
    }
    const settled = this.#settledFirstSend(scope, applicationThreadId, replay);
    return settled ? {result: settled} :
      {resumeFirstSend: () => this.recoverFirstSend(scope, applicationThreadId, replay.attemptId)};
  }

  async #startToolFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    input: ToolFirstSendIdentity & {readonly expectedThreadRevision: number; readonly assertAdmission?: () => void},
  ): Promise<FirstSendResult> {
    const replay = this.toolFirstSendReplay(scope, applicationThreadId, input);
    if (replay) return "result" in replay ? replay.result : replay.resumeFirstSend();
    if (
      !hasDeliverableComposerInput({
        text: input.prompt,
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
      })
    ) {
      throw new DomainError(
        "invalid_transition",
        "The tool-control prompt is empty.",
      );
    }
    // The initiating thread is trusted invocation context, but still must
    // resolve inside the same server-derived principal scope before it is
    // retained as durable provenance.
    if (input.sourceKind === "agent_control") {
      this.#bindings.getTarget(scope, input.initiatingAgentThreadId);
    }
    await this.#validateInitialization(scope, applicationThreadId);
    let attempt: ConversationCreationAttemptRecord;
    try {
      const backendCreationCorrelation = await this.#reserveCreationCorrelation(scope, applicationThreadId);
      attempt = this.#creation.database.transaction(() => {
        input.assertAdmission?.();
        return this.#creation.prepare(scope, applicationThreadId, {
          attemptId: input.attemptId ?? this.#id(),
          mutationId: input.mutationId,
          expectedThreadRevision: input.expectedThreadRevision,
          creationKind: "first_input",
          ...(input.sourceKind === "agent_control"
            ? {
                sourceKind: "agent_control" as const,
                initiatingAgentThreadId: input.initiatingAgentThreadId,
                ...(input.completionCallback === undefined
                  ? {}
                  : { completionCallback: input.completionCallback }),
              }
            : {
                sourceKind: "principal_client" as const,
                initiatingToolClientId: input.initiatingToolClientId,
              }),
          initialInputText: input.prompt,
          initialAttachmentIds: [],
          backendCreationCorrelation,
          now: this.#now(),
        });
      })();
    } catch (error) {
      const concurrent = this.#creation.findByMutationId(
        scope,
        input.mutationId,
      );
      const callback = this.#callbacks.findForTargetOperation(
        scope,
        applicationThreadId,
        input.mutationId,
      );
      if (
        !concurrent ||
        concurrent.applicationThreadId !== applicationThreadId ||
        concurrent.creationKind !== "first_input" ||
        concurrent.sourceKind !== input.sourceKind ||
        concurrent.initiatingAgentThreadId !==
          (input.sourceKind === "agent_control"
            ? input.initiatingAgentThreadId
            : null) ||
        concurrent.initiatingToolClientId !==
          (input.sourceKind === "principal_client"
            ? input.initiatingToolClientId
            : null) ||
        concurrent.initialInputText !== input.prompt ||
        (input.attemptId !== undefined &&
          concurrent.attemptId !== input.attemptId) ||
        (callback?.callerThreadId ?? null) !==
          (input.sourceKind === "agent_control"
            ? (input.completionCallback?.callerThreadId ?? null)
            : null) ||
        (input.sourceKind === "agent_control" &&
          input.completionCallback !== undefined &&
          callback?.id !== input.completionCallback.id)
      ) {
        throw error;
      }
      attempt = concurrent;
    }
    if (attempt.phase !== "prepared") {
      return this.#runAttemptOperation(
        scope,
        applicationThreadId,
        attempt.attemptId,
        () =>
          this.#recoverFirstSend(scope, applicationThreadId, attempt.attemptId),
      );
    }
    return this.#runAttemptOperation(
      scope,
      applicationThreadId,
      attempt.attemptId,
      () => this.#beginCreate(scope, attempt),
    );
  }

  async #startAutomationFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly attemptId?: string;
      readonly automationId: string;
      readonly automationRunId: string;
      readonly prompt: string;
      readonly mutationId: string;
      readonly claimToken: string;
    },
  ): Promise<FirstSendResult> {
    const replay = this.#creation.findByMutationId(scope, input.mutationId);
    if (replay) {
      if (
        replay.applicationThreadId !== applicationThreadId ||
        (input.attemptId !== undefined &&
          replay.attemptId !== input.attemptId) ||
        replay.creationKind !== "first_input" ||
        replay.sourceKind !== "automation" ||
        replay.sourceAutomationId !== input.automationId ||
        replay.sourceAutomationRunId !== input.automationRunId ||
        replay.initialInputText !== input.prompt
      ) {
        throw new DomainError(
          "conflict",
          "The automation mutation ID was reused with different input.",
        );
      }
      return this.#runAttemptOperation(
        scope,
        applicationThreadId,
        replay.attemptId,
        () =>
          this.#recoverFirstSend(scope, applicationThreadId, replay.attemptId),
      );
    }
    if (input.prompt.length === 0) {
      throw new DomainError(
        "invalid_transition",
        "The automation prompt is empty.",
      );
    }
    await this.#validateInitialization(scope, applicationThreadId);
    let attempt: ConversationCreationAttemptRecord;
    try {
      const correlation = await this.#reserveCreationCorrelation(scope, applicationThreadId);
      attempt = this.#bindings.database.transaction(() => {
        assertAutomationDispatchClaim(this.#bindings.database, scope, { ...input, targetThreadId: applicationThreadId });
        return this.#creation.prepare(scope, applicationThreadId, {
        attemptId: input.attemptId ?? this.#id(),
        mutationId: input.mutationId,
        expectedThreadRevision: (this.#bindings.database.prepare("SELECT revision FROM application_threads WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?").get(scope.tenantId, scope.principalId, applicationThreadId) as { revision: number }).revision,
        creationKind: "first_input",
        sourceKind: "automation",
        sourceAutomationId: input.automationId,
        sourceAutomationRunId: input.automationRunId,
        initialInputText: input.prompt,
        initialAttachmentIds: [],
        backendCreationCorrelation: correlation,
        now: this.#now(),
      });
      })();
    } catch (error) {
      const concurrent = this.#creation.findByMutationId(
        scope,
        input.mutationId,
      );
      if (
        !concurrent ||
        concurrent.applicationThreadId !== applicationThreadId ||
        concurrent.creationKind !== "first_input" ||
        concurrent.sourceKind !== "automation" ||
        concurrent.sourceAutomationId !== input.automationId ||
        concurrent.sourceAutomationRunId !== input.automationRunId ||
        concurrent.initialInputText !== input.prompt ||
        (input.attemptId !== undefined &&
          concurrent.attemptId !== input.attemptId)
      ) {
        throw error;
      }
      attempt = concurrent;
    }
    if (attempt.phase !== "prepared") {
      return this.#runAttemptOperation(
        scope,
        applicationThreadId,
        attempt.attemptId,
        () =>
          this.#recoverFirstSend(scope, applicationThreadId, attempt.attemptId),
      );
    }
    return this.#runAttemptOperation(
      scope,
      applicationThreadId,
      attempt.attemptId,
      () => this.#beginCreate(scope, attempt),
    );
  }

  async #startFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly attemptId?: string;
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly expectedDraftRevision: number;
      readonly origin?: ClientOrigin;
    },
  ): Promise<FirstSendResult> {
    const replay = this.#creation.findByMutationId(scope, input.mutationId);
    if (replay) {
      if (
        replay.applicationThreadId !== applicationThreadId ||
        (input.attemptId !== undefined &&
          replay.attemptId !== input.attemptId) ||
        replay.creationKind !== "first_input" ||
        replay.sourceKind !== "composer" ||
        replay.consumedDraftRevision !== input.expectedDraftRevision + 1
      ) {
        throw new DomainError(
          "conflict",
          "The first-send mutation ID was reused with different input.",
        );
      }
      new DirectInputRepository(this.#bindings.database).recordOrigin(scope, applicationThreadId, input.mutationId, input.origin);
      return this.#runAttemptOperation(
        scope,
        applicationThreadId,
        replay.attemptId,
        () =>
          this.#recoverFirstSend(scope, applicationThreadId, replay.attemptId),
      );
    }
    const draft = this.#drafts.get(scope, applicationThreadId);
    if (
      draft.revision !== input.expectedDraftRevision ||
      !hasDeliverableComposerInput(draft)
    ) {
      throw new DomainError(
        "draft_revision_conflict",
        "The server draft changed or is empty.",
      );
    }
    await this.#validateInitialization(
      scope,
      applicationThreadId,
      draft.selectedSkillId ?? undefined,
    );
    let attempt: ConversationCreationAttemptRecord;
    {
      try {
        attempt = this.#creation.prepare(scope, applicationThreadId, {
          attemptId: input.attemptId ?? this.#id(),
          mutationId: input.mutationId,
          expectedThreadRevision: input.expectedThreadRevision,
          creationKind: "first_input",
          sourceKind: "composer",
          ...(input.origin ? { origin: input.origin } : {}),
          initialInputText: draft.text,
          ...(draft.selectedSkillId === null
            ? {}
            : { initialSkillId: draft.selectedSkillId }),
          initialContextExcerpts: draft.contextExcerpts,
          initialAttachmentIds: draft.attachments.map(({ id }) => id),
          initialTaskReferences: draft.taskReferences,
          expectedDraftRevision: input.expectedDraftRevision,
          backendCreationCorrelation: await this.#reserveCreationCorrelation(scope, applicationThreadId),
          now: this.#now(),
        });
      } catch (error) {
        const concurrent = this.#creation.findByMutationId(
          scope,
          input.mutationId,
        );
        if (
          !concurrent ||
          concurrent.applicationThreadId !== applicationThreadId ||
          concurrent.creationKind !== "first_input" ||
          concurrent.sourceKind !== "composer" ||
          concurrent.initialInputText !== draft.text ||
          concurrent.initialSkillId !== draft.selectedSkillId ||
          JSON.stringify(concurrent.initialContextExcerpts) !==
            JSON.stringify(draft.contextExcerpts) ||
          JSON.stringify(concurrent.initialAttachments) !==
            JSON.stringify(draft.attachments) ||
          JSON.stringify(concurrent.initialTaskContexts.map(({ id }) => id)) !==
            JSON.stringify(draft.taskReferences.map(({ taskId }) => taskId)) ||
          (input.attemptId !== undefined &&
            concurrent.attemptId !== input.attemptId)
        ) {
          throw error;
        }
        attempt = concurrent;
      }
    }
    if (attempt.phase !== "prepared") {
      return this.#runAttemptOperation(
        scope,
        applicationThreadId,
        attempt.attemptId,
        () =>
          this.#recoverFirstSend(scope, applicationThreadId, attempt.attemptId),
      );
    }
    return this.#runAttemptOperation(
      scope,
      applicationThreadId,
      attempt.attemptId,
      () => this.#beginCreate(scope, attempt),
    );
  }

  async #validateInitialization(
    scope: RequestScope,
    applicationThreadId: string,
    selectedSkillId?: string,
  ): Promise<void> {
    const resolved = await this.#targets.resolve(scope, applicationThreadId);
    const catalog = await this.#registry
      .driver(resolved.connection)
      .catalog({ scope, workspace: resolved.workspace });
    if (
      selectedSkillId !== undefined &&
      !catalog.skills.some(({ id }) => id === selectedSkillId)
    ) {
      throw new DomainError(
        "invalid_transition",
        "The selected skill is no longer available in this workspace.",
      );
    }
    this.#persistenceForThread(
      scope,
      applicationThreadId,
    ).validateInitialization(scope, applicationThreadId, catalog);
  }

  recoverFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
  ): Promise<FirstSendResult> {
    return this.#runAttemptOperation(
      scope,
      applicationThreadId,
      attemptId,
      () => this.#recoverFirstSend(scope, applicationThreadId, attemptId),
    );
  }

  recoverActiveFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<FirstSendResult> | undefined {
    const attempt = this.#creation.findActiveForThread(
      scope,
      applicationThreadId,
    );
    if (!attempt || attempt.creationKind !== "first_input") return undefined;
    return this.recoverFirstSend(scope, applicationThreadId, attempt.attemptId);
  }

  /**
   * A replayed direct first send recovers its own unfinished reservation as
   * the same operation, as a composer retry does. Terminal and force-reset
   * attempts are only presented; no other attempt is ever driven.
   */
  resumeDirectFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
  ): Promise<FirstSendResult> | undefined {
    const attempt = this.#creation.findActiveForThread(scope, applicationThreadId);
    if (attempt?.attemptId !== attemptId || attempt.sourceKind !== "direct_input") return undefined;
    return this.recoverFirstSend(scope, applicationThreadId, attemptId);
  }

  /** Finalize only the exact post-submission attempt; never enter effectful recovery branches. */
  async observeAuthoritativeSubmission(scope: RequestScope, applicationThreadId: string,
    backendCorrelation: string): Promise<boolean> {
    let attempt = this.#creation.findActiveForThread(scope, applicationThreadId);
    if (!attempt || attempt.creationKind !== "first_input" || attempt.mutationId !== backendCorrelation) return false;
    // A provider may notify before submit() persists its uncertain outcome.
    // Wait for that operation, then re-read instead of coalescing with its result.
    while (true) {
      const firstSend = this.#inFlightFirstSends.get(operationKey(scope, applicationThreadId, backendCorrelation));
      const recovery = this.#inFlightAttemptOperations.get(operationKey(scope, applicationThreadId, attempt.attemptId))?.promise;
      if (!firstSend && !recovery) break;
      await Promise.allSettled([firstSend, recovery]);
    }
    const current = this.#creation.findActiveForThread(scope, applicationThreadId);
    if (!current || current.attemptId !== attempt.attemptId || current.creationKind !== "first_input" ||
        current.mutationId !== backendCorrelation || current.phase !== "recovery_required" ||
        current.forceResetAt !== null || current.provisionalBackendConversationId === null ||
        current.provisionalOpaqueBindingDetail === null || current.retryAnchor === null ||
        this.#isPreSubmissionRecovery(scope, applicationThreadId, current)) return false;
    const reconciliationToken = current.retryMutationId === null ? current.reconciliationToken : current.retryReconciliationToken;
    if (!reconciliationToken) return false;
    const acceptedAt = this.#now();
    this.#bindings.database.transaction(() => {
      this.#creation.markAcceptedUnpersisted(scope, applicationThreadId, current.attemptId, {
        expected: "recovery_required", acceptedAt, reconciliationToken, backendCorrelation,
      });
      this.#finalizeAccepted(scope, applicationThreadId, current.attemptId, acceptedAt);
    }).immediate();
    await this.#actors.replayRetainedCompletion(scope, applicationThreadId, backendCorrelation);
    return true;
  }

  #settledFirstSend(scope: RequestScope, applicationThreadId: string, attempt: ConversationCreationAttemptRecord):
    LifecycleBoundResult | LifecycleAbortedResult | undefined {
    if (attempt.phase === "bound") {
      const binding = this.#bindings.getBinding(scope, applicationThreadId);
      if (!binding) {
        throw new DomainError(
          "materialization_unresolved",
          "The bound creation attempt has no conversation binding.",
        );
      }
      return { status: "bound", binding };
    }
    if (attempt.phase === "aborted_unpersisted") {
      attempt = this.#creation.ensureAbortedCompletionCallbackCancelled(
        scope,
        applicationThreadId,
        attempt.attemptId,
        this.#now(),
      );
      return this.#abortedResult(scope, attempt);
    }
  }

  async #recoverFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
  ): Promise<FirstSendResult> {
    let attempt = this.#creation.get(scope, applicationThreadId, attemptId);
    const settled = this.#settledFirstSend(scope, applicationThreadId, attempt);
    if (settled) return settled;
    if (attempt.phase === "accepted_unpersisted") {
      if (attempt.acceptedAt === null) {
        throw new DomainError(
          "materialization_unresolved",
          "The accepted attempt has no acceptance anchor.",
        );
      }
      return this.#finalizeRecoveredAcceptance(scope, attempt, attempt.acceptedAt);
    }
    if (attempt.phase === "prepared") {
      return this.#beginCreate(scope, attempt);
    }
    if (
      attempt.phase === "external_call_started" ||
      (attempt.phase === "recovery_required" &&
        attempt.provisionalBackendConversationId === null)
    ) {
      const identity = await this.#creationIdentityForAttempt(scope, attempt);
      if (identity.createReplay === "never") {
        if (attempt.phase === "external_call_started") {
          return this.#requireRecovery(
            scope,
            applicationThreadId,
            attemptId,
            "external_call_started",
            new BackendError({
              category: "submission_unknown",
              retryable: false,
              crossedSubmissionBoundary: true,
              safeMessage:
                "Provider-assigned creation cannot be replayed after the external boundary was crossed; an empty native conversation may exist.",
            }),
          );
        }
        return {
          status: "recovery_required",
          attempt,
          retryable: false,
        };
      }
      return this.#replayCreate(scope, attempt, attempt.phase);
    }
    if (attempt.phase === "conversation_identified") {
      return this.#submitIdentified(scope, attempt);
    }
    if (attempt.phase === "first_submission_started") {
      attempt = this.#creation.markRecoveryRequired(
        scope,
        applicationThreadId,
        attemptId,
        {
          expected: "first_submission_started",
          ...(attempt.reconciliationToken
            ? { reconciliationToken: attempt.reconciliationToken }
            : {}),
          diagnostic: "Restarted before first-send acceptance was persisted.",
          now: this.#now(),
        },
      );
    }
    if (attempt.phase !== "recovery_required") {
      throw new DomainError(
        "invalid_transition",
        `Creation attempt in phase ${attempt.phase} cannot be recovered.`,
      );
    }
    if (this.#isPreSubmissionRecovery(scope, applicationThreadId, attempt)) {
      let identified;
      try {
        identified = this.#creation.recordConversationIdentified(
          scope,
          applicationThreadId,
          attemptId,
          {
            expected: "recovery_required",
            backendConversationId: attempt.provisionalBackendConversationId!,
            opaqueBindingDetail: attempt.provisionalOpaqueBindingDetail!,
            ...(attempt.reconciliationToken
              ? { reconciliationToken: attempt.reconciliationToken }
              : {}),
            now: this.#now(),
          },
        );
      } catch (error) {
        return this.#resumeConcurrentTransition(
          scope,
          applicationThreadId,
          attemptId,
          "recovery_required",
          error,
        );
      }
      return this.#submitIdentified(scope, identified);
    }
    if (
      attempt.retryAuthorizedAt !== null &&
      attempt.retryMutationId === null
    ) {
      return {
        status: "recovery_required",
        attempt,
        retryable: true,
      };
    }
    const reconciliationToken =
      attempt.retryMutationId === null
        ? attempt.reconciliationToken
        : attempt.retryReconciliationToken;
    if (!reconciliationToken) {
      return {
        status: "recovery_required",
        attempt: this.#creation.refreshRecoveryRequired(
          scope,
          applicationThreadId,
          attemptId,
          {
            diagnostic:
              "Recovery requires an operator-resolvable backend token.",
            now: this.#now(),
          },
        ),
        retryable: false,
      };
    }

    const resolved = await this.#resolveAttemptTarget(scope, attempt);
    const driver = this.#registry.driver(resolved.connection);
    const binding =
      attempt.provisionalBackendConversationId === null
        ? undefined
        : this.#bindingForAttempt(
            scope,
            attempt,
            attempt.provisionalBackendConversationId,
          );
    let result;
    try {
      const attachmentEvidence =
        attempt.initialAttachments.length === 0
          ? []
          : this.#attachmentDelivery?.resolveCanonicalEvidence(
              scope,
              applicationThreadId,
              attempt.initialAttachments,
            );
      if (attachmentEvidence === undefined) {
        throw new Error("composer_attachment_reconciliation_unavailable");
      }
      result = await driver.reconcileSubmission({
        scope,
        ...(binding ? { binding } : {}),
        ...(binding && attempt.provisionalOpaqueBindingDetail
          ? { opaqueBindingDetail: attempt.provisionalOpaqueBindingDetail }
          : {}),
        workspace: resolved.workspace,
        applicationOperationId: attempt.mutationId,
        reconciliationToken,
        ...(attempt.retryAnchor ? { retryAnchor: attempt.retryAnchor } : {}),
        ...(attachmentEvidence.length > 0 ? { attachmentEvidence } : {}),
      });
    } catch (error) {
      return {
        status: "recovery_required",
        attempt: this.#creation.refreshRecoveryRequired(
          scope,
          applicationThreadId,
          attemptId,
          { diagnostic: diagnostic(error), now: this.#now() },
        ),
        retryable: false,
      };
    }
    if (result.status === "accepted") {
      if (!attempt.provisionalBackendConversationId) {
        return {
          status: "recovery_required",
          attempt: this.#creation.refreshRecoveryRequired(
            scope,
            applicationThreadId,
            attemptId,
            {
              diagnostic:
                "The backend proved acceptance without a recoverable conversation identity.",
              now: this.#now(),
            },
          ),
          retryable: false,
        };
      }
      const acceptedAt = this.#now();
      const backendCorrelation = attempt.mutationId;
      try {
        const acceptance = this.#bindings.database
          .transaction(() => {
            this.#creation.markAcceptedUnpersisted(
              scope,
              applicationThreadId,
              attemptId,
              {
                expected: "recovery_required",
                acceptedAt,
                reconciliationToken,
                backendCorrelation,
                ...(result.completionIdentity
                  ? { completionIdentity: result.completionIdentity }
                  : {}),
              },
            );
            return { mismatch: undefined };
          })
          .immediate();
        if (acceptance.mismatch) {
          return {
            status: "recovery_required",
            attempt: acceptance.mismatch,
            retryable: false,
          };
        }
      } catch (error) {
        return this.#resumeConcurrentTransition(
          scope,
          applicationThreadId,
          attemptId,
          "recovery_required",
          error,
        );
      }
      return this.#finalizeRecoveredAcceptance(scope, attempt, acceptedAt);
    }
    if (result.status === "not_accepted" && result.delivery === "not_sent" &&
        this.#registry.creationIdentity(resolved.connection).bindBeforeFirstSubmission) {
      // Verify and settle the exact attempt before releasing its actor. A
      // late receipt must not clear a newer retry's delivery snapshot.
      const aborted = this.#returnUnsentFirstInput(scope, attempt,
        result.diagnostic?.text ?? "The first message was not sent. Restore it to send it again.");
      await this.#actors.reconcileRetainedUnsentInput(scope, applicationThreadId, attempt.mutationId);
      return aborted;
    }
    if (result.status === "not_accepted" && result.retryable) {
      let authorized;
      try {
        authorized = this.#creation.authorizeRetry(
          scope,
          applicationThreadId,
          attemptId,
          {
            expectedRetryMutationId: attempt.retryMutationId,
            diagnostic:
              "The first submission was proven not accepted and may be retried.",
            now: this.#now(),
          },
        );
      } catch (error) {
        return this.#resumeConcurrentTransition(
          scope,
          applicationThreadId,
          attemptId,
          "recovery_required",
          error,
        );
      }
      return {
        status: "recovery_required",
        attempt: authorized,
        retryable: true,
      };
    }
    const safeDiagnostic =
      result.status === "unresolved" || result.status === "failed_unknown"
        ? result.diagnostic.text
        : result.status === "not_accepted"
          ? "The first submission was not accepted."
          : "The backend could not confirm the first submission.";
    return {
      status: "recovery_required",
      attempt: this.#creation.refreshRecoveryRequired(
        scope,
        applicationThreadId,
        attemptId,
        { diagnostic: safeDiagnostic, now: this.#now() },
      ),
      retryable: false,
    };
  }

  retryFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    retryMutationId: string,
  ): Promise<FirstSendResult> {
    return this.#runAttemptOperation(
      scope,
      applicationThreadId,
      attemptId,
      () =>
        this.#retryFirstSend(
          scope,
          applicationThreadId,
          attemptId,
          retryMutationId,
        ),
      retryMutationId,
    );
  }

  async #retryFirstSend(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    retryMutationId: string,
  ): Promise<FirstSendResult> {
    let attempt = this.#creation.get(scope, applicationThreadId, attemptId);
    if (
      attempt.phase !== "recovery_required" ||
      !attempt.provisionalBackendConversationId ||
      attempt.initialInputText === null
    ) {
      throw new DomainError(
        "invalid_transition",
        "The creation attempt cannot retry its first submission.",
      );
    }
    if (attempt.retryMutationId !== null) {
      if (attempt.retryMutationId !== retryMutationId) {
        throw new DomainError(
          "conflict",
          "A different first-submission retry is already in flight.",
        );
      }
      return this.#recoverFirstSend(scope, applicationThreadId, attemptId);
    }
    if (attempt.retryAuthorizedAt === null) {
      throw new DomainError(
        "invalid_transition",
        "The first submission has not been proven safe to retry.",
      );
    }
    const persistence = this.#persistenceForThread(scope, applicationThreadId);
    const detail = attempt.provisionalOpaqueBindingDetail;
    if (!detail) {
      throw new DomainError(
        "materialization_unresolved",
        "The creation attempt has no durable backend binding detail.",
      );
    }
    const resolved = await this.#resolveAttemptTarget(scope, attempt);
    const driver = this.#registry.driver(resolved.connection);
    const binding = this.#bindingForAttempt(
      scope,
      attempt,
      attempt.provisionalBackendConversationId,
    );
    let acquired;
    try {
      acquired = await this.#actors.acquire(
        {
          scope,
          binding,
          workspace: resolved.workspace,
          opaqueBindingDetail: detail,
          driver,
        },
        { idleRelease: "retain" },
      );
    } catch (error) {
      return {
        status: "recovery_required",
        attempt: this.#creation.refreshRecoveryRequired(
          scope,
          applicationThreadId,
          attemptId,
          { diagnostic: diagnostic(error), now: this.#now() },
        ),
        retryable: error instanceof BackendError && error.retryable,
      };
    }
    let newlyClaimed = false;
    try {
      await this.#applyInitializationActions(
        scope,
        applicationThreadId,
        attemptId,
        acquired.actor,
      );
    } catch (error) {
      acquired.release();
      return {
        status: "recovery_required",
        attempt: this.#creation.refreshRecoveryRequired(
          scope,
          applicationThreadId,
          attemptId,
          {
            diagnostic: diagnostic(error),
            now: this.#now(),
          },
        ),
        retryable: error instanceof BackendError && error.retryable,
      };
    }
    let attachmentDelivery;
    try {
      attachmentDelivery = await acquired.actor.materializeAttachments(
        attempt.initialAttachments,
      );
    } catch (error) {
      acquired.release();
      return {
        status: "recovery_required",
        attempt: this.#creation.refreshRecoveryRequired(
          scope,
          applicationThreadId,
          attemptId,
          { diagnostic: diagnostic(error), now: this.#now() },
        ),
        retryable: error instanceof BackendError && error.retryable,
      };
    }
    try {
      const retryAnchor = await acquired.actor.captureSubmissionRetryAnchor();
      this.#bindings.database.transaction(() => {
        const reconciliationToken = retryMutationId;
        persistence.recordSubmissionIntent(
          scope,
          applicationThreadId,
          attemptId,
          {
            applicationOperationId: attempt.mutationId,
            mutationId: retryMutationId,
            reconciliationToken,
          },
        );
        const claim = this.#creation.claimRetry(
          scope,
          applicationThreadId,
          attemptId,
          {
            retryMutationId,
            reconciliationToken,
            retryAnchor,
            now: this.#now(),
          },
        );
        attempt = claim.attempt;
        newlyClaimed = claim.newlyClaimed;
      })();
    } catch (error) {
      acquired.release();
      const recovered = this.#bindings.database
        .transaction(() => {
          const refreshed = this.#creation.refreshRecoveryRequired(
            scope,
            applicationThreadId,
            attemptId,
            { diagnostic: diagnostic(error), now: this.#now() },
          );
          return refreshed;
        })
        .immediate();
      return {
        status: "recovery_required",
        attempt: recovered,
        retryable: error instanceof BackendError && error.retryable,
      };
    }
    if (!newlyClaimed) {
      acquired.release();
      return this.#recoverFirstSend(scope, applicationThreadId, attemptId);
    }
    let accepted;
    try {
      accepted = await acquired.actor.submit({
        applicationOperationId: attempt.mutationId,
        mutationId: retryMutationId,
        source: submissionSource(attempt),
        reconciliationToken: attempt.retryReconciliationToken!,
        text: attempt.initialInputText,
        ...(attempt.hasThreadReferenceBody ? { hasThreadReferenceBody: true } : {}),
        ...(attempt.initialSkillId === null
          ? {}
          : { selectedSkillId: attempt.initialSkillId }),
        contextExcerpts: attempt.initialContextExcerpts,
        attachments: attachmentDelivery.attachments,
        ...(attachmentDelivery.attachments.length > 0
          ? {
              attachmentBytes: attachmentDelivery.canonicalBytes,
              attachmentEvidence: attachmentDelivery.canonicalEvidence,
            }
          : {}),
        taskContexts: attempt.initialTaskContexts,
        ...(attempt.notificationOrigin
          ? { inputOrigin: attempt.notificationOrigin }
          : attempt.initiatingAgentThreadId === null
          ? {}
          : {
              inputOrigin: this.#agentMessageOrigin(
                scope,
                attempt.initiatingAgentThreadId,
              ),
            }),
      });
      if (
        accepted.reconciliationToken !== attempt.retryReconciliationToken ||
        accepted.completionCorrelation !== attempt.mutationId
      ) {
        throw new BackendError({
          category: "submission_unknown",
          retryable: false,
          crossedSubmissionBoundary: true,
          safeMessage:
            "The backend did not echo the durable reconciliation identity.",
        });
      }
    } catch (error) {
      acquired.release();
      if (isProvenUnsent(error) && this.#registry.creationIdentity(resolved.connection).bindBeforeFirstSubmission) {
        return this.#returnUnsentFirstInput(scope, attempt, diagnostic(error));
      }
      const recovered = this.#bindings.database
        .transaction(() => {
          const refreshed = this.#creation.refreshRecoveryRequired(
            scope,
            applicationThreadId,
            attemptId,
            { diagnostic: diagnostic(error), now: this.#now() },
          );
          return refreshed;
        })
        .immediate();
      return {
        status: "recovery_required",
        attempt: recovered,
        retryable: false,
      };
    }
    try {
      const acceptedAt = this.#now();
      const acceptance = this.#bindings.database
        .transaction(() => {
          this.#creation.markAcceptedUnpersisted(
            scope,
            applicationThreadId,
            attemptId,
            {
              expected: "recovery_required",
              acceptedAt,
              reconciliationToken: accepted.reconciliationToken,
              backendCorrelation: accepted.completionCorrelation,
            },
          );
          return { mismatch: undefined };
        })
        .immediate();
      if (acceptance.mismatch) {
        return {
          status: "recovery_required",
          attempt: acceptance.mismatch,
          retryable: false,
        };
      }
      const result = this.#finalizeAccepted(
        scope,
        applicationThreadId,
        attemptId,
        acceptedAt,
      );
      await acquired.actor.replayAuthoritativeCompletions();
      return result;
    } finally {
      acquired.release();
    }
  }

  async #beginCreate(
    scope: RequestScope,
    attempt: ConversationCreationAttemptRecord,
  ): Promise<FirstSendResult> {
    let resolved: ResolvedLifecycleTarget;
    let driver: ConversationBackendDriver;
    try {
      resolved = await this.#resolveAttemptTarget(scope, attempt);
      driver = this.#registry.driver(resolved.connection);
    } catch (error) {
      const aborted = this.#creation.abortProvenUnpersisted(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        {
          expected: "prepared",
          diagnostic: diagnostic(error),
          now: this.#now(),
        },
      );
      return this.#abortedResult(scope, aborted);
    }
    let started;
    try {
      started = this.#creation.markExternalCallStarted(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        this.#now(),
      );
    } catch (error) {
      return this.#resumeConcurrentTransition(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        "prepared",
        error,
      );
    }
    return this.#replayCreate(scope, started, "external_call_started", {
      resolved,
      driver,
    });
  }

  async moveServerDraftWorkspace(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly workspaceId: string;
      readonly expectedThreadRevision: number;
      readonly mutationId: string;
    },
  ): Promise<void> {
    if (
      this.#bindings.isUnboundThreadWorkspaceMoveReplay(
        scope,
        applicationThreadId,
        input,
      )
    ) {
      return;
    }
    const current = this.#bindings.getTarget(scope, applicationThreadId);
    if (current.backingState !== "unbound") {
      throw new DomainError(
        "invalid_transition",
        "Only an unbound draft thread can change workspaces.",
      );
    }
    if (current.workspaceId === input.workspaceId) {
      this.#bindings.moveUnboundThreadWorkspace(scope, applicationThreadId, {
        ...input,
        now: this.#now(),
      });
      return;
    }
    const resolved = await this.#targets.resolveNew(scope, {
      connectionProfileId: current.connectionProfileId,
      workspaceId: input.workspaceId,
    });
    if (
      resolved.connection.tenantId !== scope.tenantId ||
      resolved.connection.ownerPrincipalId !== scope.principalId ||
      resolved.connection.id !== current.connectionProfileId ||
      resolved.connection.backendInstanceId !== current.backendInstanceId ||
      resolved.connection.executionEnvironmentId !==
        current.executionEnvironmentId ||
      resolved.workspace.summary.id !== input.workspaceId ||
      resolved.workspace.summary.environmentId !==
        current.executionEnvironmentId
    ) {
      throw new DomainError(
        "conflict",
        "The destination workspace does not match the draft execution target.",
      );
    }
    this.#bindings.moveUnboundThreadWorkspace(scope, applicationThreadId, {
      ...input,
      now: this.#now(),
    });
  }

  async #replayCreate(
    scope: RequestScope,
    attempt: ConversationCreationAttemptRecord,
    expected: "external_call_started" | "recovery_required",
    prepared?: {
      readonly resolved: ResolvedLifecycleTarget;
      readonly driver: ConversationBackendDriver;
    },
  ): Promise<FirstSendResult> {
    const resolved =
      prepared?.resolved ?? (await this.#resolveAttemptTarget(scope, attempt));
    const driver =
      prepared?.driver ?? this.#registry.driver(resolved.connection);
    const identity = this.#registry.creationIdentity(resolved.connection);
    let created: CreateConversationResult;
    try {
      created = await driver.create({
        scope,
        applicationThreadId: attempt.applicationThreadId,
        applicationOperationId: attempt.mutationId,
        source: submissionSource(attempt),
        workspace: resolved.workspace,
        ...(identity.assignment === "application"
          ? {
              requestedBackendConversationId:
                attempt.backendCreationCorrelation,
            }
          : {
              creationCorrelation: attempt.backendCreationCorrelation,
            }),
        ...(resolved.title ? { title: resolved.title } : {}),
      });
      if (
        identity.assignment === "application" &&
        created.backendConversationId !== attempt.backendCreationCorrelation
      ) {
        throw new BackendError({
          category: "internal",
          retryable: false,
          crossedSubmissionBoundary: true,
          safeMessage:
            "The backend returned a different conversation identity than requested.",
        });
      }
    } catch (error) {
      if (error instanceof BackendError && !error.crossedSubmissionBoundary) {
        const aborted = this.#creation.abortProvenUnpersisted(
          scope,
          attempt.applicationThreadId,
          attempt.attemptId,
          {
            expected,
            diagnostic: diagnostic(error),
            now: this.#now(),
          },
        );
        const result = this.#abortedResult(scope, aborted);
        return isProvenUnsent(error) && !error.retryable ? { ...result, settingsRejection: diagnostic(error) } : result;
      }
      if (expected === "recovery_required") {
        return {
          status: "recovery_required",
          attempt: this.#creation.refreshRecoveryRequired(
            scope,
            attempt.applicationThreadId,
            attempt.attemptId,
            {
              diagnostic: diagnostic(error),
              now: this.#now(),
            },
          ),
          retryable: false,
        };
      }
      return this.#requireRecovery(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        expected,
        error,
      );
    }

    try {
      this.#bindings.database.transaction(() => {
        this.#creation.recordConversationIdentified(
          scope,
          attempt.applicationThreadId,
          attempt.attemptId,
          {
            expected,
            backendConversationId: created.backendConversationId,
            opaqueBindingDetail: created.opaqueBindingDetail,
            reconciliationToken: created.reconciliationToken,
            now: this.#now(),
          },
        );
        if (identity.bindBeforeFirstSubmission) {
          // Bind the native identity before the first prompt while leaving the
          // provisional binding detail in place until first-send acceptance
          // finalizes the attempt.
          this.#bindings.bindProviderAssignedConversation(
            scope,
            attempt.applicationThreadId,
            {
              attemptId: attempt.attemptId,
              backendConversationId: created.backendConversationId,
              boundAt: this.#now(),
            },
          );
        }
      })();
    } catch (error) {
      const current = this.#creation.get(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
      );
      if (current.phase === expected) {
        if (expected === "recovery_required") {
          this.#creation.refreshRecoveryRequired(
            scope,
            attempt.applicationThreadId,
            attempt.attemptId,
            {
              reconciliationToken: created.reconciliationToken,
              diagnostic: diagnostic(error),
              now: this.#now(),
            },
          );
        } else {
          this.#creation.markRecoveryRequired(
            scope,
            attempt.applicationThreadId,
            attempt.attemptId,
            {
              expected,
              reconciliationToken: created.reconciliationToken,
              diagnostic: diagnostic(error),
              now: this.#now(),
            },
          );
        }
      }
      return {
        status: "recovery_required",
        attempt: this.#creation.get(
          scope,
          attempt.applicationThreadId,
          attempt.attemptId,
        ),
        retryable: false,
      };
    }
    return this.#submitIdentified(
      scope,
      this.#creation.get(scope, attempt.applicationThreadId, attempt.attemptId),
    );
  }

  async #reserveCreationCorrelation(scope: RequestScope, applicationThreadId: string): Promise<string> {
    const resolved = await this.#targets.resolve(scope, applicationThreadId);
    const identity = this.#registry.creationIdentity(resolved.connection);
    const seed = this.#id();
    const value = identity.assignment === "application"
      ? identity.reserveBackendConversationId(seed) : seed;
    if (typeof value !== "string" || value.length < 1 || value.length > 128 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
      throw new DomainError("invalid_transition", "The backend reserved an invalid conversation identity.");
    }
    return value;
  }

  async #creationIdentityForAttempt(
    scope: RequestScope,
    attempt: ConversationCreationAttemptRecord,
  ): Promise<ConversationCreationIdentity> {
    const resolved = await this.#resolveAttemptTarget(scope, attempt);
    return this.#registry.creationIdentity(resolved.connection);
  }

  async #submitIdentified(
    scope: RequestScope,
    attempt: ConversationCreationAttemptRecord,
  ): Promise<FirstSendResult> {
    if (
      attempt.phase !== "conversation_identified" ||
      attempt.provisionalBackendConversationId === null ||
      attempt.initialInputText === null
    ) {
      throw new DomainError(
        "invalid_transition",
        "The identified conversation cannot accept its first input.",
      );
    }
    const persistence = this.#persistenceForThread(
      scope,
      attempt.applicationThreadId,
    );
    const detail = attempt.provisionalOpaqueBindingDetail;
    if (!detail) {
      return this.#requireRecovery(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        "conversation_identified",
        new Error("The provisional backend binding detail is missing."),
      );
    }
    const resolved = await this.#resolveAttemptTarget(scope, attempt);
    const driver = this.#registry.driver(resolved.connection);
    const binding = this.#bindingForAttempt(
      scope,
      attempt,
      attempt.provisionalBackendConversationId,
    );
    let acquired;
    try {
      acquired = await this.#actors.acquire(
        {
          scope,
          binding,
          workspace: resolved.workspace,
          opaqueBindingDetail: detail,
          driver,
        },
        { idleRelease: "retain" },
      );
    } catch (error) {
      return this.#requireRecovery(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        "conversation_identified",
        error,
      );
    }
    try {
      await this.#applyInitializationActions(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        acquired.actor,
      );
    } catch (error) {
      acquired.release();
      return this.#requirePreSubmissionRecovery(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        error,
      );
    }
    let attachmentDelivery;
    try {
      attachmentDelivery = await acquired.actor.materializeAttachments(
        attempt.initialAttachments,
      );
    } catch (error) {
      acquired.release();
      return this.#requirePreSubmissionRecovery(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        error,
      );
    }
    try {
      const retryAnchor = await acquired.actor.captureSubmissionRetryAnchor();
      this.#bindings.database.transaction(() => {
        const reconciliationToken = attempt.mutationId;
        persistence.recordSubmissionIntent(
          scope,
          attempt.applicationThreadId,
          attempt.attemptId,
          {
            applicationOperationId: attempt.mutationId,
            mutationId: attempt.mutationId,
            reconciliationToken,
          },
        );
        attempt = this.#creation.markFirstSubmissionStarted(
          scope,
          attempt.applicationThreadId,
          attempt.attemptId,
          {
            reconciliationToken,
            retryAnchor,
            now: this.#now(),
          },
        );
      })();
    } catch (error) {
      acquired.release();
      return this.#requireRecovery(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        "conversation_identified",
        error,
      );
    }
    let accepted;
    try {
      accepted = await acquired.actor.submit({
        applicationOperationId: attempt.mutationId,
        mutationId: attempt.mutationId,
        source: submissionSource(attempt),
        reconciliationToken: attempt.reconciliationToken!,
        text: attempt.initialInputText,
        ...(attempt.hasThreadReferenceBody ? { hasThreadReferenceBody: true } : {}),
        ...(attempt.initialSkillId === null
          ? {}
          : { selectedSkillId: attempt.initialSkillId }),
        contextExcerpts: attempt.initialContextExcerpts,
        attachments: attachmentDelivery.attachments,
        ...(attachmentDelivery.attachments.length > 0
          ? {
              attachmentBytes: attachmentDelivery.canonicalBytes,
              attachmentEvidence: attachmentDelivery.canonicalEvidence,
            }
          : {}),
        taskContexts: attempt.initialTaskContexts,
        ...(attempt.notificationOrigin
          ? { inputOrigin: attempt.notificationOrigin }
          : attempt.initiatingAgentThreadId === null
          ? {}
          : {
              inputOrigin: this.#agentMessageOrigin(
                scope,
                attempt.initiatingAgentThreadId,
              ),
            }),
      });
      if (
        accepted.reconciliationToken !== attempt.reconciliationToken ||
        accepted.completionCorrelation !== attempt.mutationId
      ) {
        throw new BackendError({
          category: "submission_unknown",
          retryable: false,
          crossedSubmissionBoundary: true,
          safeMessage:
            "The backend did not echo the durable reconciliation identity.",
        });
      }
    } catch (error) {
      acquired.release();
      if (isProvenUnsent(error) && this.#registry.creationIdentity(resolved.connection).bindBeforeFirstSubmission) {
        return this.#returnUnsentFirstInput(scope, attempt, diagnostic(error));
      }
      return this.#requireRecovery(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        "first_submission_started",
        error,
      );
    }
    try {
      const acceptedAt = this.#now();
      const acceptance = this.#bindings.database
        .transaction(() => {
          this.#creation.markAcceptedUnpersisted(
            scope,
            attempt.applicationThreadId,
            attempt.attemptId,
            {
              expected: "first_submission_started",
              acceptedAt,
              reconciliationToken: accepted.reconciliationToken,
              backendCorrelation: accepted.completionCorrelation,
            },
          );
          return { mismatch: undefined };
        })
        .immediate();
      if (acceptance.mismatch) {
        return {
          status: "recovery_required",
          attempt: acceptance.mismatch,
          retryable: false,
        };
      }
      const result = this.#finalizeAccepted(
        scope,
        attempt.applicationThreadId,
        attempt.attemptId,
        acceptedAt,
      );
      await acquired.actor.replayAuthoritativeCompletions();
      return result;
    } finally {
      acquired.release();
    }
  }

  async #applyInitializationActions(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    actor: Awaited<ReturnType<ConversationActorManager["acquire"]>>["actor"],
  ): Promise<void> {
    const actions = this.#persistenceForThread(
      scope,
      applicationThreadId,
    ).initializationActions(scope, applicationThreadId, attemptId);
    const operationIds = new Set<string>();
    for (const action of actions) {
      if (
        action.applicationOperationId.length === 0 ||
        operationIds.has(action.applicationOperationId)
      ) {
        throw new DomainError(
          "conflict",
          "The backend initialization plan contains an invalid operation identity.",
        );
      }
      operationIds.add(action.applicationOperationId);
      if (action.action === "rename") {
        await this.#applyInitialRename(scope, applicationThreadId, attemptId, actor, action);
        continue;
      }
      const reconciliation = await actor.reconcileAction(action);
      if (reconciliation.outcome === "accepted") continue;
      if (reconciliation.outcome === "unknown") {
        throw new BackendError({
          category: "submission_unknown",
          retryable: true,
          crossedSubmissionBoundary: true,
          safeMessage:
            "The backend initialization action outcome is still unknown.",
        });
      }
      await actor.perform(action);
    }
  }

  async #applyInitialRename(
    scope: RequestScope, threadId: string, attemptId: string,
    actor: Awaited<ReturnType<ConversationActorManager["acquire"]>>["actor"],
    planned: Extract<RegisteredBackendActionInput, { action: "rename" }>,
  ): Promise<void> {
    const receipt = this.#creation.captureInitialRename(scope, threadId, attemptId, planned);
    if (receipt.state === "accepted") return;
    const action = { ...planned, title: receipt.title };
    const transition = (expected: "not_sent" | "uncertain", next: "not_sent" | "uncertain" | "accepted") =>
      this.#creation.transitionInitialRename(scope, threadId, attemptId, action.applicationOperationId, expected, next);
    if (receipt.state === "uncertain") {
      const reconciliation = await actor.reconcileAction(action);
      if (reconciliation.outcome === "accepted") {
        transition("uncertain", "accepted");
        return;
      }
      if (reconciliation.outcome !== "not_applied") {
        throw new BackendError({
          category: "submission_unknown", retryable: false, crossedSubmissionBoundary: true,
          safeMessage: "The backend cannot confirm the original title change. The first message is still unsent. Use Force reset to abandon this creation, then start a new thread.",
        });
      }
      transition("uncertain", "not_sent");
    }
    transition("not_sent", "uncertain");
    try {
      await actor.perform(action);
    } catch (error) {
      if (error instanceof BackendError && !error.crossedSubmissionBoundary) transition("uncertain", "not_sent");
      throw error;
    }
    transition("uncertain", "accepted");
  }

  async #finalizeRecoveredAcceptance(
    scope: RequestScope,
    attempt: ConversationCreationAttemptRecord,
    acceptedAt: number,
  ): Promise<LifecycleBoundResult> {
    const result = this.#finalizeAccepted(scope, attempt.applicationThreadId, attempt.attemptId, acceptedAt);
    await this.#actors.replayRetainedCompletion(scope, attempt.applicationThreadId, attempt.mutationId);
    return result;
  }

  #finalizeAccepted(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    acceptedAt: number,
  ): LifecycleBoundResult {
    const attempt = this.#creation.get(scope, applicationThreadId, attemptId);
    if (!attempt.provisionalBackendConversationId) {
      throw new DomainError(
        "materialization_unresolved",
        "The accepted attempt has no backend conversation identity.",
      );
    }
    const persistence = this.#persistenceForThread(scope, applicationThreadId);
    const detail = attempt.provisionalOpaqueBindingDetail;
    if (!detail) {
      throw new DomainError(
        "materialization_unresolved",
        "The accepted attempt has no durable backend binding detail.",
      );
    }
    return this.#bindings.database.transaction(() => {
      const existing = this.#bindings.getBinding(scope, applicationThreadId);
      const binding =
        existing &&
        existing.backendConversationId ===
          attempt.provisionalBackendConversationId
          ? this.#bindings.completeProviderAssignedFirstSend(
              scope,
              applicationThreadId,
              {
                attemptId,
                backendConversationId:
                  attempt.provisionalBackendConversationId!,
                acceptedAt,
              },
            )
          : this.#bindings.bindCreatedConversation(scope, applicationThreadId, {
              attemptId,
              backendConversationId: attempt.provisionalBackendConversationId!,
              acceptedAt,
            });
      persistence.saveBoundBindingDetail(scope, applicationThreadId, detail);
      this.#completion.recordAccepted(scope, applicationThreadId, {
        operationId: attempt.mutationId,
        acceptedAt,
        ...(attempt.backendCorrelation
          ? { backendCorrelation: attempt.backendCorrelation }
          : {}),
        attachmentIds: attempt.initialAttachments.map(({ id }) => id),
      });
      if (attempt.completionIdentity) {
        this.#completion.observeCompletion(
          scope,
          applicationThreadId,
          attempt.mutationId,
          {
            completionIdentity: attempt.completionIdentity,
            observedAt: acceptedAt,
            createAttention: true,
          },
        );
      }
      return { status: "bound" as const, binding };
    })();
  }

  #returnUnsentFirstInput(
    scope: RequestScope,
    attempt: ConversationCreationAttemptRecord,
    reason: string,
  ): LifecycleAbortedResult {
    const { applicationThreadId, provisionalOpaqueBindingDetail } = attempt;
    const aborted = this.#bindings.database.transaction(() => {
      if (!provisionalOpaqueBindingDetail || this.#completion.find(scope, applicationThreadId, attempt.mutationId)) {
        throw new DomainError("conflict", "The first submission cannot be returned as unsent.");
      }
      const result = this.#creation.abortUnsentFirstInput(scope, attempt, reason.slice(0, 500), this.#now());
      this.#persistenceForThread(scope, applicationThreadId)
        .saveBoundBindingDetail(scope, applicationThreadId, provisionalOpaqueBindingDetail);
      return result;
    }).immediate();
    return this.#abortedResult(scope, aborted);
  }

  #requireRecovery(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    expected:
      | "external_call_started"
      | "conversation_identified"
      | "first_submission_started",
    error: unknown,
    reconciliationToken?: string,
  ): LifecycleRecoveryResult {
    const attempt = this.#bindings.database
      .transaction(() => {
        const transitioned = this.#creation.markRecoveryRequired(
          scope,
          applicationThreadId,
          attemptId,
          {
            expected,
            ...(reconciliationToken ? { reconciliationToken } : {}),
            diagnostic: diagnostic(error),
            now: this.#now(),
          },
        );
        return transitioned;
      })
      .immediate();
    return { status: "recovery_required", attempt, retryable: false };
  }

  #requirePreSubmissionRecovery(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    error: unknown,
  ): LifecycleRecoveryResult {
    return {
      status: "recovery_required",
      attempt: this.#creation.markRecoveryRequired(
        scope,
        applicationThreadId,
        attemptId,
        {
          expected: "conversation_identified",
          diagnostic: diagnostic(error),
          now: this.#now(),
        },
      ),
      retryable: error instanceof BackendError && error.retryable,
    };
  }

  #isPreSubmissionRecovery(
    scope: RequestScope,
    applicationThreadId: string,
    attempt: ConversationCreationAttemptRecord,
  ): boolean {
    return (
      attempt.phase === "recovery_required" &&
      attempt.provisionalBackendConversationId !== null &&
      attempt.retryAnchor === null &&
      attempt.acceptedAt === null &&
      attempt.backendCorrelation === null &&
      attempt.retryAuthorizedAt === null &&
      attempt.retryMutationId === null &&
      !this.#persistenceForThread(
        scope,
        applicationThreadId,
      ).hasSubmissionIntent(
        scope,
        applicationThreadId,
        attempt.attemptId,
        attempt.mutationId,
      )
    );
  }

  #assertTarget(
    attempt: ConversationCreationAttemptRecord,
    connection: AgentConnectionProfile,
  ): void {
    if (
      connection.tenantId !== attempt.tenantId ||
      connection.ownerPrincipalId !== attempt.ownerPrincipalId ||
      connection.id !== attempt.connectionProfileId ||
      connection.backendInstanceId !== attempt.backendInstanceId ||
      connection.executionEnvironmentId !== attempt.executionEnvironmentId
    ) {
      throw new DomainError(
        "conflict",
        "The resolved backend target does not match the durable creation attempt.",
      );
    }
  }

  async #resumeConcurrentTransition(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    expectedPhase: ConversationCreationAttemptRecord["phase"],
    error: unknown,
  ): Promise<FirstSendResult> {
    const current = this.#creation.get(scope, applicationThreadId, attemptId);
    if (current.phase === expectedPhase) {
      throw error;
    }
    return this.#recoverFirstSend(scope, applicationThreadId, attemptId);
  }

  #runAttemptOperation(
    scope: RequestScope,
    applicationThreadId: string,
    attemptId: string,
    run: () => Promise<FirstSendResult>,
    retryMutationId?: string,
  ): Promise<FirstSendResult> {
    const key = operationKey(scope, applicationThreadId, attemptId);
    const existing = this.#inFlightAttemptOperations.get(key);
    if (existing) {
      if (
        retryMutationId !== undefined &&
        existing.retryMutationId !== retryMutationId
      ) {
        return Promise.reject(
          new DomainError(
            "conflict",
            existing.retryMutationId === undefined
              ? "First-submission recovery is already in flight."
              : "A different first-submission retry is already in flight.",
          ),
        );
      }
      return existing.promise;
    }

    let promise!: Promise<FirstSendResult>;
    promise = Promise.resolve()
      .then(run)
      .finally(() => {
        if (this.#inFlightAttemptOperations.get(key)?.promise === promise) {
          this.#inFlightAttemptOperations.delete(key);
        }
      });
    this.#inFlightAttemptOperations.set(key, {
      promise,
      ...(retryMutationId === undefined ? {} : { retryMutationId }),
    });
    return promise;
  }

  async #resolveAttemptTarget(
    scope: RequestScope,
    attempt: ConversationCreationAttemptRecord,
  ): Promise<ResolvedLifecycleTarget> {
    const resolved = await this.#targets.resolve(
      scope,
      attempt.applicationThreadId,
    );
    this.#assertTarget(attempt, resolved.connection);
    const target = this.#bindings.getTarget(scope, attempt.applicationThreadId);
    const canonicalPath = this.#bindings.getWorkspaceCanonicalPath(
      scope,
      target.workspaceId,
      target.executionEnvironmentId,
    );
    if (
      resolved.workspace.summary.id !== target.workspaceId ||
      resolved.workspace.summary.environmentId !==
        target.executionEnvironmentId ||
      resolved.workspace.canonicalPath !== canonicalPath
    ) {
      throw new DomainError(
        "conflict",
        "The resolved workspace does not match the durable conversation target.",
      );
    }
    return resolved;
  }

  #bindingForAttempt(
    scope: RequestScope,
    attempt: ConversationCreationAttemptRecord,
    backendConversationId: string,
  ): ConversationBinding {
    const persisted = this.#bindings.getBinding(
      scope,
      attempt.applicationThreadId,
    );
    if (persisted) {
      if (
        persisted.backendInstanceId !== attempt.backendInstanceId ||
        persisted.connectionProfileId !== attempt.connectionProfileId ||
        persisted.executionEnvironmentId !== attempt.executionEnvironmentId ||
        persisted.backendConversationId !== backendConversationId
      ) {
        throw new DomainError(
          "conflict",
          "The creation attempt no longer matches its durable conversation binding.",
        );
      }
      // Provider-assigned conversations can be bound before the first prompt.
      // Handles and reconciliation must share that durable binding incarnation.
      return {
        ...persisted,
        createdAt: new Date(persisted.createdAt).toISOString(),
      };
    }
    // Application-assigned creation remains provisional until acceptance.
    return {
      tenantId: scope.tenantId,
      ownerPrincipalId: scope.principalId,
      applicationThreadId: attempt.applicationThreadId,
      backendInstanceId: attempt.backendInstanceId,
      connectionProfileId: attempt.connectionProfileId,
      executionEnvironmentId: attempt.executionEnvironmentId,
      backendConversationId,
      createdAt: new Date(attempt.preparedAt).toISOString(),
    };
  }

  #persistenceForThread(
    scope: RequestScope,
    applicationThreadId: string,
  ): BackendThreadPersistenceAdapter {
    const thread = this.#bindings.findThreadDefinition(
      scope,
      applicationThreadId,
    );
    const persistence = thread
      ? this.#backendPersistence.get(thread.backendInstanceId)
      : undefined;
    if (!persistence) {
      throw new DomainError(
        "invalid_transition",
        "The thread backend persistence provider is unavailable.",
      );
    }
    return persistence;
  }
}

function submissionSource(
  attempt: ConversationCreationAttemptRecord,
): ConversationSubmissionSource {
  if (attempt.sourceKind !== "automation") return { kind: "user" };
  if (!attempt.sourceAutomationId || !attempt.sourceAutomationRunId) {
    throw new DomainError("invalid_transition", "The automation submission source is incomplete.");
  }
  return { kind: "automation", automationId: attempt.sourceAutomationId,
    automationRunId: attempt.sourceAutomationRunId };
}

function operationKey(
  scope: RequestScope,
  applicationThreadId: string,
  operationId: string,
): string {
  return JSON.stringify([
    scope.tenantId,
    scope.principalId,
    applicationThreadId,
    operationId,
  ]);
}

function isProvenUnsent(error: unknown): boolean {
  return error instanceof BackendError && (error.category === "rejected" || error.category === "unavailable") &&
    !error.crossedSubmissionBoundary && error.delivery === "not_sent";
}

function diagnostic(error: unknown): string {
  const message =
    error instanceof BackendError
      ? error.safeMessage
      : error instanceof Error
        ? error.message
        : "Unknown backend lifecycle failure.";
  return message.length <= 500 ? message : message.slice(0, 500);
}
