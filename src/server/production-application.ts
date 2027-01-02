import { recordProviderReplyDiagnostic } from "./conversations/provider-started-reply.js";
import { captureProviderReplyInputPolicy, notificationTurnPolicy, providerReplyCanRoute } from "./db/repositories/notification-turn-policy.js";
import { ThreadNotificationRouter } from "./domain/thread-notification-router.js";
import { createThreadTurnSummaries } from "./events/thread-turn-summary-delivery.js";
import { TurnSummaryRepository } from "./db/repositories/turn-summary-repository.js";
import { recoverTurnActions, type TurnActionRetry } from "./conversations/turn-action-recovery.js";
import { storedFileRootBinding } from "./db/repositories/workspace-file-root-authority.js";
import { canonicalLocalWorkspaceRoots } from "./execution/local-workspace-roots.js";
import { ThreadAppliedToolPolicySetRepository } from "./db/repositories/thread-applied-tool-policy-set-repository.js";
import { ToolPolicyRepository } from "./db/repositories/tool-policy-repository.js";
import { ToolPolicyService } from "./tool-policies/tool-policy-service.js";
import type { BackendConversationSnapshot } from "../shared/protocol/backend.js";
import { settleArchiveSnapshot } from "./conversations/archive-snapshot-settlement.js";
import { ThreadArchiveObligationRepository } from "./db/repositories/thread-archive-obligation-repository.js";
import { performCompletionFollowUp } from "./conversations/authoritative-completion-follow-up.js";
import type { AutomaticModelRetryService } from "./conversations/automatic-model-retry-service.js";
import { createAutomaticModelRetryRuntime } from "./conversations/automatic-model-retry-runtime.js";
import { showAutomaticModelRetryNotice } from "./events/automatic-model-retry-notice.js";
import { AutomationForkTargetResolver } from "./runtime/automation-fork-target.js";
import { ImageShowRepository } from "./db/repositories/image-show-repository.js";
import { ImageShowService } from "./output-artifacts/image-show-service.js";
import { ImageShowAgentToolService } from "./agent-tools/tools/image-show-agent-tool-service.js";
import { ClientControlToolService } from "./agent-tools/tools/client-control-tools.js";
import { ClientControlService } from "./domain/client-control-service.js";
import { RealtimeVoiceService } from "./domain/realtime-voice-service.js";
import { REALTIME_VOICE_REPLY_TOOL_IDS } from "./domain/realtime-voice-reply-tools-port.js";
import { createOpenAiLiveProvider } from "./domain/realtime-voice-provider.js";
import { RealtimeVoiceThreadService } from "./conversations/realtime-voice-thread.js";
import { loadRealtimeVoiceKey } from "./config/realtime-voice.js";
import type { BackendRuntimeDiagnostic } from "./backends/module.js";
import { backendLifecycleActions } from "./configuration-admin/configuration-backend-lifecycle.js";
import { UsageService } from "./usage/usage-service.js";
import { providerStartupEnvironmentVariables } from "./backends/provider-launch-digest.js";
import { EnvironmentVariablesService } from "./environment-variables/environment-variables-service.js";
import { antigravityOwners } from "./configuration-admin/configuration-ownership.js";
import { fencePriorLifecycleForStop } from "./configuration-admin/configuration-lifecycle-fencing.js";
import { QuestionRequestService } from "./domain/question-request-service.js";
import { DelegatedRequestService } from "./domain/delegated-request-service.js";
import { DelegationRepository } from "./db/repositories/delegation-repository.js";
import { randomUUID } from "node:crypto";
import { QuestionRequestRepository } from "./db/repositories/question-request-repository.js";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Request as ExpressRequest } from "express";
import type Database from "better-sqlite3";
import type {
  AgentBackendInstance,
  AgentConnectionProfile,
} from "./backends/contracts.js";
import type { AgentToolCliAvailability, BackendModuleRuntime } from "./backends/module.js";
import { BackendRuntimeControlRejectedError } from "./backends/runtime-control.js";
import { SIDECAR_WIRE_VERSION } from "../internal/sidecar-protocol/index.js";
import { deferAgentToolAutomationShutdown } from "./agent-tools/application/agent-tool-shutdown.js";
import { AgentBackendRegistry } from "./backends/registry.js";
import { compiledBackendModuleCatalog } from "./backends/compiled-module-catalog.js";
import { BackendAutomationExecutionPolicyRouter } from "./runtime/automation-execution-policy.js";
import {
  ApplicationSnapshotPublicationBoundary,
  ApplicationSnapshotService,
  ApplicationThreadChangePublisher,
} from "./application/application-snapshot-service.js";
import { DatabaseApplicationThreadSummaryReader } from "./application/database-application-summary-reader.js";
import { DatabaseApplicationLineageSummaryReader } from "./application/database-application-lineage-summary-reader.js";
import { DatabaseExecutionTargetReader } from "./application/execution-target-reader.js";
import { CompositeAccountUsageReader } from "./application/account-usage-reader.js";
import {
  CompositeInstallationAdvisoryReader,
  NO_ACTIVE_APPLICATION_INSTALLATION_ADVISORIES,
  subscribeInstallationAdvisoryPublication,
  type InstallationAdvisoryBackendEnvironment,
} from "./application/installation-advisory-reader.js";
import { SavedAgentApplicationService } from "./application/saved-agent-application-service.js";
import { ThreadTemplateApplicationService } from "./application/thread-template-application-service.js";
import { WorkspaceApplicationService } from "./application/workspace-application-service.js";
import { loadBootstrapConfigurationFile, resolveDatabaseBackendConfiguration, resolveBackendConfigurationFilename } from "./config/backend-configuration.js";
import { loadConfig } from "./config/config.js";
import { SidecarServiceManagementError, SidecarServiceStagingError } from "./sidecar/sidecar-provisioner.js";
import { sidecarOwnershipRecoveryCode, sidecarOwnershipRecoveryMessage, type SidecarOwnershipRecoveryCode } from "./sidecar/sidecar-ownership-recovery-diagnostic.js";
import { commitWithConfigurationRemovalGuard } from "./configuration-admin/configuration-removal-guard.js";
import { ConfigurationOperationRecoveryService } from "./configuration-admin/configuration-operation-recovery-service.js";
import { SidecarOperationRecoveryClient } from "./sidecar/sidecar-operation-recovery-client.js";
import { ConfigurationRepository } from "./configuration-admin/configuration-repository.js";
import { HostPairingRepository } from "./host-pairing/host-pairing-repository.js";
import type { HostPairingAdministration } from "./configuration-admin/host-pairing-routes.js";
import { OutboundConnectionRegistry } from "./outbound/outbound-connection-registry.js";
import { attachOutboundCarrier } from "./outbound/outbound-carrier.js";
import { WebSocketUpgradeRouter } from "./http/websocket-upgrade-router.js";
import { OutboundSidecarProvisioner } from "./sidecar/outbound-sidecar-provisioner.js";
import { ConfigurationAdminService, type ConfigurationRuntimeAdapter } from "./configuration-admin/configuration-admin-service.js";
import { ConfigurationProjection } from "./configuration-admin/configuration-projection.js";
import { configurationFingerprint } from "./config/configuration-fingerprint.js";
import { workspaceRootGrant } from "./execution/workspace-root-grant.js";
import { ExecutionHostQueue } from "./runtime/execution-host-queue.js";
import type { ConfigurationEnvironment, ConfigurationRuntimeState } from "../shared/protocol/configuration-admin.js";
import { blocksSidecarUpgrade, type SidecarServiceStatus } from "../internal/sidecar-protocol/service-management-v1.js";
import {
  ConversationActorManager,
  type AuthoritativeCompletionObserver,
} from "./conversations/conversation-actor-manager.js";
import {
  BackendDiscoveryService,
  EXHAUSTIVE_DISCOVERY_SCAN,
  type BackendDiscoveryScanPolicy,
} from "./conversations/backend-discovery-service.js";
import { ConversationLifecycleService } from "./conversations/conversation-lifecycle-service.js";
import { ThreadForkService } from "./conversations/thread-fork-service.js";
import {
  DatabaseActorTargetResolver,
  DatabaseConversationTargetStore,
  DatabaseLifecycleTargetResolver,
  DatabaseThreadApplicationQueueReader,
  DatabaseThreadApplicationRecoveryReader,
} from "./conversations/database-conversation-adapters.js";
import {
  DatabaseThreadApplicationInventoryReader,
  DatabaseThreadApplicationPresentationReader,
} from "./conversations/database-thread-application-readers.js";
import { BlockingRequestInventory, pendingBlockingRequests } from "./conversations/blocking-request-inventory.js";
import { InteractionBroker } from "./conversations/interaction-broker.js";
import { RuntimeBackedQueuedInputConversationGateway } from "./conversations/queued-input-conversation-gateway.js";
import { QueuedInputDispatcher } from "./conversations/queued-input-dispatcher.js";
import { ThreadCompletionCallbackDispatcher } from "./conversations/thread-completion-callback-dispatcher.js";
import { reportBackgroundError } from "./report-background-error.js";
import { attachRetainedThreads } from "./runtime/retained-provider-work.js";
import { describeBackgroundActivity, describeRuntimeActivity } from "./configuration-admin/runtime-activity-description.js";
import { hasOutstandingBackgroundActivity } from "../shared/protocol/background-activity.js";
import {
  ActorBackedThreadApplicationConversationReader,
  ThreadApplicationService,
} from "./conversations/thread-application-service.js";
import { ThreadHistoryService } from "./conversations/thread-history-service.js";
import { ThreadMutationGateway } from "./conversations/thread-mutation-gateway.js";
import { ThreadMessagesService } from "./conversations/thread-messages-service.js";
import {
  createPrincipalAgentToolClientEligibility,
  createThreadAgentToolPolicyDependencies,
} from "./conversations/thread-agent-tool-policy-dependencies.js";
import { DatabaseThreadAgentToolRuntimeAvailabilityReader } from "./conversations/thread-agent-tool-runtime-availability.js";
import { prepareBackendNormalizedDatabase } from "./db/backend-normalized-startup.js";
import { DATABASE_OPTIMIZE_INTERVAL_MILLISECONDS, optimizeDatabase } from "./db/database.js";
import { AutomationRepository } from "./db/repositories/automation-repository.js";
import { BackendCheckpointRepository } from "./db/repositories/backend-checkpoint-repository.js";
import { BackendConfigurationRepository } from "./db/repositories/backend-configuration-repository.js";
import { ConversationBindingRepository } from "./db/repositories/conversation-binding-repository.js";
import { ConversationCreationRepository } from "./db/repositories/conversation-creation-repository.js";
import { ConversationDraftRepository } from "./db/repositories/conversation-draft-repository.js";
import { ConversationOperationRepository } from "./db/repositories/conversation-operation-repository.js";
import { DeliveryInputSnapshotRepository } from "./db/repositories/delivery-input-snapshot-repository.js";
import { InventoryRepository } from "./db/repositories/inventory-repository.js";
import { UserInputRevisionRepository } from "./db/repositories/user-input-revision-repository.js";
import { ConversationTurnBookmarkRepository } from "./db/repositories/conversation-turn-bookmark-repository.js";
import { CannedPromptRepository } from "./db/repositories/canned-prompt-repository.js";
import { ThreadGroupRepository } from "./db/repositories/thread-group-repository.js";
import { ThreadForceResetRepository } from "./db/repositories/thread-force-reset-repository.js";
import { NotificationRepository } from "./db/repositories/notification-repository.js";
import { NotificationLifecycleObserver } from "./domain/notification-lifecycle-observer.js";
import { TurnVoiceCompletion } from "./domain/turn-voice-completion.js";
import { captureTurnEarlyReply } from "./domain/capture-turn-early-reply.js";
import { NotificationService } from "./domain/notification-service.js";
import { TurnReplySpeechService } from "./domain/turn-reply-speech-service.js";
import { PrincipalApplicationPreferenceRepository } from "./db/repositories/principal-application-preference-repository.js";
import { WorkspaceFileRootRepository } from "./db/repositories/workspace-file-root-repository.js";
import { WorkspaceFileLinkedWorktreeRepository } from "./db/repositories/workspace-file-linked-worktree-repository.js";
import { WorkspaceDiffReviewRepository } from "./db/repositories/workspace-diff-review-repository.js";
import { TaskRepository } from "./db/repositories/task-repository.js";
import { DEFAULT_QUEUE_RETRY_POLICY, QueuedInputRepository } from "./db/repositories/queued-input-repository.js";
import { SubmissionCompletionRepository, type SubmissionCompletionObservationResult, type UnresolvedSubmissionThread } from "./db/repositories/submission-completion-repository.js";
import { ThreadLineageRepository } from "./db/repositories/thread-lineage-repository.js";
import { ThreadCompletionCallbackRepository } from "./db/repositories/thread-completion-callback-repository.js";
import { ThreadAgentToolPolicyRepository } from "./db/repositories/thread-agent-tool-policy-repository.js";
import { PrincipalAgentToolClientRepository } from "./db/repositories/principal-agent-tool-client-repository.js";
import { ComposerAttachmentRepository } from "./db/repositories/composer-attachment-repository.js";
import { OutputImageArtifactRepository } from "./db/repositories/output-image-artifact-repository.js";
import { SavedAgentRepository } from "./db/repositories/saved-agent-repository.js";
import { ThreadTemplateRepository } from "./db/repositories/thread-template-repository.js";
import { LateBoundBackendAgentToolFacade, BackendAgentToolRequestError, type BackendAgentToolAccessDecisionAuthority,
  type TrustedAgentToolSource } from "./agent-tools/adapters/backend-facade.js";
import { AgentManagementService } from "./agent-tools/application/agent-management-service.js";
import { AgentThreadControlService } from "./agent-tools/application/agent-thread-control-service.js";
import { AgentThreadInventoryControlService } from "./agent-tools/application/agent-thread-inventory-control-service.js";
import { DatabaseAgentToolApplicationReader } from "./agent-tools/application/database-agent-tool-application-reader.js";
import { DatabaseAgentToolSourceAuthority } from "./agent-tools/application/database-agent-tool-source-authority.js";
import { ExecutionManagementAccess } from "./agent-tools/application/execution-management-access.js";
import { ExecutionConfigurationTools } from "./agent-tools/execution/execution-configuration-tools.js";
import { CanonicalInlineAgentToolService } from "./agent-tools/invocation/canonical-inline-agent-tool-service.js";
import { SourceScopedAgentToolService } from "./agent-tools/application/source-scoped-agent-tool-service.js";
import { PrincipalAgentToolClientService } from "./agent-tools/application/principal-agent-tool-client-service.js";
import { AgentToolEnvironmentAuthorityResolver } from "./agent-tools/environment/environment-authority.js";
import { PolicyCheckedAgentToolHttpService } from "./agent-tools/http/agent-tool-http-service.js";
import { AutomationAgentToolService } from "./agent-tools/tools/automation-agent-tool-service.js";
import { ThreadWorktreeAgentToolService } from "./agent-tools/tools/thread-worktree-agent-tool-service.js";
import { QuotaAgentToolService } from "./agent-tools/tools/quota-agent-tool-service.js";
import { RuntimeAgentToolService } from "./agent-tools/tools/runtime-agent-tool-service.js";
import { PolicyManagementAgentToolService } from "./agent-tools/tools/policy-management-agent-tool-service.js";
import { CodexCliWebSearchProvider } from "./web-search/codex-cli-web-search-provider.js";
import type { WebSearchProviderAvailability } from "./web-search/web-search-provider.js";
import { WebSearchService } from "./web-search/web-search-service.js";
import { AutomationService } from "./domain/automation-service.js";
import { DurableScheduler } from "./domain/durable-scheduler.js";
import { InventoryService } from "./domain/inventory-service.js";
import { ConversationTurnBookmarkService } from "./domain/conversation-turn-bookmark-service.js";
import { CannedPromptService } from "./domain/canned-prompt-service.js";
import { TaskService } from "./domain/task-service.js";
import { WorkpadService } from "./domain/workpad-service.js";
import { WorkpadRepository } from "./db/repositories/workpad-repository.js";
import { PageRepository } from "./db/repositories/page-repository.js";
import { PageService } from "./pages/page-service.js";
import { PageAgentToolService } from "./agent-tools/tools/page-agent-tool-service.js";
import { PagePreviewBrowser, PagePreviewError } from "./pages/preview-browser.js";
import { WorkpadAgentToolService } from "./agent-tools/tools/workpad-agent-tool-service.js";
import { WorkspaceFileService } from "./domain/workspace-file-service.js";
import { WorkspaceDiffReviewService } from "./domain/workspace-diff-review-service.js";
import { ComposerAttachmentBlobStore } from "./composer-attachments/blob-store.js";
import { ComposerAttachmentService } from "./composer-attachments/service.js";
import { ComposerAttachmentDeliveryService } from "./composer-attachments/composer-attachment-delivery-service.js";
import { ViewedImageCaptureService } from "./output-artifacts/viewed-image-capture.js";
import { OutputArtifactBlobStore } from "./output-artifacts/blob-store.js";
import { OutputArtifactService } from "./output-artifacts/service.js";
import { PiSandboxAllocationRepository } from "./pi-sandbox/pi-sandbox-allocation-repository.js";
import { PiSandboxExecutionWorkspaceReader } from "./pi-sandbox/pi-sandbox-presentation.js";
import { PiSandboxMaterializer } from "./pi-sandbox/pi-sandbox-materializer.js";
import { PiSandboxLifecycleService } from "./pi-sandbox/pi-sandbox-lifecycle-service.js";
import type { ThreadWorkspaceIsolationResolver } from "./execution/thread-workspace-isolation.js";
import { CompositeExecutionAttachmentStager } from "./composer-attachments/composite-execution-attachment-stager.js";
import type { ExecutionAttachmentStager } from "./composer-attachments/execution-attachment-stager.js";
import { ThreadArchiveService } from "./domain/thread-archive-service.js";
import { ThreadNativeArchiveService } from "./domain/thread-native-archive-service.js";
import { NativeArchiveOperationRepository } from "./db/repositories/native-archive-operation-repository.js";
import { ThreadBulkInventoryService } from "./domain/thread-bulk-inventory-service.js";
import { DomainError } from "./domain/errors.js";
import { BackendError } from "./backends/contracts.js";
import { ThreadForceResetService } from "./domain/thread-force-reset-service.js";
import { PrincipalApplicationPreferenceService } from "./domain/principal-application-preference-service.js";
import { ThreadAttentionService } from "./domain/thread-attention-service.js";
import { ThreadGroupService } from "./domain/thread-group-service.js";
import { SavedAgentService } from "./domain/saved-agent-service.js";
import { ScopedApplicationEventHubs } from "./events/application-event-hub.js";
import { ConversationEventBridge } from "./events/conversation-event-bridge.js";
import { ThreadEventPresentation } from "./events/thread-event-presentation.js";
import {
  ScopedThreadEventHubRegistry,
  ThreadRuntimeCoordinator,
  ThreadRuntimeNotIdleError,
} from "./events/thread-runtime-coordinator.js";
import { ThreadSnapshotPublisher } from "./events/thread-snapshot-publisher.js";
import { CompositeExecutionEnvironment } from "./execution/composite-execution-environment.js";
import type { ExecutionEnvironmentProvider } from "./execution/contracts.js";
import type { RequestScope } from "./identity/identity-provider.js";
import type { ExecutionEnvironmentChannelProvider } from "./execution/environment-channel.js";
import type { InteractiveTerminalEnvironmentProvider } from "./execution/interactive-terminal.js";
import { type EnvironmentOperations } from "./execution/environment-operations.js";
import {
  loadSidecarArtifactRegistration,
  type SidecarArtifactRegistration,
} from "./sidecar/sidecar-artifact.js";
import { SidecarClientSession } from "./sidecar/sidecar-client-session.js";
import { SidecarRuntimeOwner } from "./sidecar/sidecar-runtime.js";
import { CompositeWorkspaceFileProvider } from "./workspace-files/composite-workspace-file-provider.js";
import { WORKSPACE_FILE_LINK_CANDIDATE_ROOT_ID, type WorkspaceFileProvider } from "./workspace-files/contracts.js";
import { SingleUserIdentityProvider } from "./identity/identity-provider.js";
import { AuthenticationRepository } from "./authentication/authentication-repository.js";
import { AuthenticationAdmission, deriveClientNavigationNamespace } from "./authentication/authentication-admission.js";
import { createNormalizedApp } from "./normalized-app.js";
import {
  AutomationQueueRunObserver,
  AutomationTurnSettlementObserver,
  LifecycleAutomationConversationGateway,
} from "./runtime/automation-conversation-gateway.js";
import { ConversationLifecycleAutomationFirstInput } from "./runtime/conversation-lifecycle-automation.js";
import { AutomationDispatcher } from "./runtime/automation-dispatcher.js";
import { AutomationPrecheckExecutor } from "./runtime/automation-precheck-executor.js";
import { PrincipalBackendRuntimeCollection, type BackendRuntimeRetirementAuthority, type BackendRuntimePlan, type BackendRuntimeStartup } from "./runtime/principal-backend-runtime-collection.js";
import { createExecutionEnvironmentRuntime, type ExecutionEnvironmentRuntime } from "./runtime/execution-environment-runtime.js";
import {
  managedSshAgentToolCliAvailability,
  resolveLocalAgentToolCliAvailability,
} from "./runtime/agent-tool-cli-availability.js";
import { groupBackendDiscoveryProfiles } from "./runtime/backend-discovery-groups.js";
import { StartupResourceStack } from "./runtime/startup-resource-stack.js";
import {
  ApplicationDrainController,
  DetachedOperationDrainGate,
  HttpRequestOperationGate,
  LongLivedHttpConnectionRegistry,
  closeHttpServerBounded,
} from "./runtime/application-shutdown.js";
import { acquireStateDirectoryLock } from "./security/locks.js";
import { createCsrfToken } from "./security/http-security.js";
import {
  ManagedTerminalAdmissionTokens,
  attachManagedTerminalCarrier,
} from "./terminal/managed-terminal-carrier.js";
import { ProductionManagedTerminalAuthority } from "./terminal/production-managed-terminal-authority.js";
import { TerminalRepository } from "./terminals/terminal-repository.js";
import { TerminalJournalStore } from "./terminals/terminal-journal.js";
import { TerminalService } from "./terminals/terminal-service.js";
import { TerminalServiceError } from "./terminals/terminal-service-error.js";
import {
  TerminalAdmissionTokens,
  attachTerminalCarrier,
} from "./terminals/terminal-carrier.js";
import { deriveLineageCursorSigningKey, deriveSidecarInstallationIdentity, loadOrCreateToolProvenanceKey } from "./security/installation-secret.js";

export interface RunningApplication {
  readonly authenticationRequired: boolean;
  createManagementPairing(): { token: string; expiresAt: string };
  createManagedLocalPairing(): { token: string; expiresAt: string };
  readonly server: Server;
  readonly listening: {
    readonly host: "127.0.0.1" | "0.0.0.0";
    readonly port: number;
  };
  close(): Promise<void>;
}

export interface ProductionApplicationDependencies {
  /** Test-only release registration override; production loads the bundled manifest. */
  readonly sidecarArtifactRegistration?: SidecarArtifactRegistration;
  /** Test-only passwd-home seam for disposable sshd running as the current uid. */
  readonly sidecarAccountHomeForTests?: string;
}

async function loadProductionSidecarArtifact(): Promise<SidecarArtifactRegistration> {
  // Both source execution (`src/server`) and compiled execution (`dist/server`)
  // resolve through the repository/build root to this same release artifact.
  const manifestPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../dist/sidecar/manifest.json",
  );
  try {
    return await loadSidecarArtifactRegistration(manifestPath);
  } catch (error) {
    throw new Error(
      "production_sidecar_artifact_startup_failed: run npm run build:sidecar and verify dist/sidecar/manifest.json",
      { cause: error },
    );
  }
}

/**
 * Owns production follow-up work that must begin only after the current
 * authoritative observer promise has returned. The setImmediate boundary is
 * deliberate: a microtask can run before the observer chain's await
 * continuation and recreate the same-actor eviction cycle.
 */
export class DeferredProductionOperations {
  readonly #onError: (error: unknown) => void;
  readonly #operations = new Set<Promise<void>>();
  #closing = false;

  constructor(onError: (error: unknown) => void) {
    this.#onError = onError;
  }

  defer(operation: () => void | Promise<void>): void {
    if (this.#closing) return;
    const completion = new Promise<void>((resolve) => setImmediate(resolve))
      .then(operation)
      .catch(this.#onError);
    this.#operations.add(completion);
    void completion.then(
      () => this.#operations.delete(completion),
      () => this.#operations.delete(completion),
    );
  }

  async close(): Promise<void> {
    this.#closing = true;
    while (this.#operations.size > 0) {
      await Promise.allSettled([...this.#operations]);
    }
  }
}

/**
 * Force-reset follow-up for the affected threads. Retirement reconciliation
 * and publication fail independently: a reconciliation failure is reported
 * on its own and never leaves the reset threads unpublished, while a
 * publication failure still reaches the reset's post-commit reporter.
 */
export function forceResetThreadPublications(input: {
  readonly reconcileRetirements: (
    scope: RequestScope,
    threadIds: readonly string[],
  ) => void;
  readonly onReconcileError: (error: unknown) => void;
  readonly schedulePublications: (
    scope: RequestScope,
    threadIds: readonly string[],
  ) => void;
}): (scope: RequestScope, threadIds: readonly string[]) => void {
  return (scope, threadIds) => {
    try {
      input.reconcileRetirements(scope, threadIds);
    } catch (error) {
      input.onReconcileError(error);
    }
    input.schedulePublications(scope, threadIds);
  };
}

function backendInstance(
  record: ReturnType<BackendConfigurationRepository["getBackend"]>,
): AgentBackendInstance {
  return {
    id: record.id,
    tenantId: record.tenantId,
    kind: record.kind,
    label: record.label,
    enabled: record.enabled === 1,
    configurationRevision: record.configurationRevision,
    protocolRelease: record.protocolRelease,
  };
}

function connectionProfile(
  record: ReturnType<BackendConfigurationRepository["getProfile"]>,
): AgentConnectionProfile {
  return {
    id: record.id,
    tenantId: record.tenantId,
    ownerPrincipalId: record.ownerPrincipalId,
    templateId: record.templateId,
    kind: record.kind,
    backendInstanceId: record.backendInstanceId,
    executionEnvironmentId: record.executionEnvironmentId,
    label: record.label,
    enabled: record.enabled === 1,
    configurationRevision: record.configurationRevision,
  };
}

function environmentTransportFingerprint(environment: ConfigurationEnvironment): string {
  switch (environment.kind) {
    case "ssh": return configurationFingerprint({kind: environment.kind, hostAlias: environment.hostAlias});
    case "outbound": return configurationFingerprint({kind: environment.kind, pairingId: environment.pairingId, platform: environment.platform});
    case "local": return configurationFingerprint({kind: environment.kind, workspaceIsolation: environment.workspaceIsolation});
  }
}

/**
 * End-state production composition. Production always owns the configured Pi
 * SDK backend through the normalized registry and actor boundaries; fake
 * drivers remain test-only dependencies of isolated services.
 */
export async function startProductionApplication(
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: ProductionApplicationDependencies = {},
): Promise<RunningApplication> {
  const configurationFilename =
    resolveBackendConfigurationFilename(environment);
  const bootstrapConfiguration = await loadBootstrapConfigurationFile(
    configurationFilename,
  );
  const config = loadConfig(environment, bootstrapConfiguration);
  const realtimeVoiceKey = await loadRealtimeVoiceKey(environment);
  const resources = new StartupResourceStack();
  const drain = new ApplicationDrainController();
  const discoveryOperations = new DetachedOperationDrainGate();
  const requestOperations = new HttpRequestOperationGate();
  const longLivedConnections = new LongLivedHttpConnectionRegistry();
  const threadRuntimeFollowUp = new DeferredProductionOperations(
    reportBackgroundError("Thread runtime follow-up"),
  );
  let database: Database.Database | undefined;
  let server: Server | undefined;
  let scheduler: DurableScheduler | undefined;
  let requestAutomationReadmission: (() => void) | undefined;
  let automationDispatcher: AutomationDispatcher | undefined;
  let queueDispatcher: QueuedInputDispatcher | undefined;
  let mutations: ThreadMutationGateway | undefined;
  let realtimeVoiceThread: RealtimeVoiceThreadService | undefined;
  let observeAutomationTurns: AutomationTurnSettlementObserver | undefined;
  let runtimes: ThreadRuntimeCoordinator | undefined;
  let interactions: InteractionBroker | undefined;
  let actors: ConversationActorManager | undefined;
  let automaticModelRetries: AutomaticModelRetryService | undefined;
  let execution: CompositeExecutionEnvironment | undefined;
  let applicationSnapshots: ApplicationSnapshotPublicationBoundary | undefined;
  let threadSnapshots: ThreadSnapshotPublisher | undefined;

  try {
    const stateLock = await acquireStateDirectoryLock(config.stateDirectory);
    resources.defer("state directory lock", () => stateLock.release());
    const startup = await prepareBackendNormalizedDatabase({
      stateDirectory: config.stateDirectory,
      locksHeld: true,
      quiescentCutoverConfirmed:
        environment.SEDES_QUIESCENT_CUTOVER_CONFIRMED === "1",
    });
    database = startup.database;
    const applicationDatabase = database;
    // Planner statistics are advisory: a failed refresh changes no application state.
    const optimize = (phase: "opened" | "periodic" | "closing") => {
      try {
        optimizeDatabase(applicationDatabase, phase);
      } catch {
        // The next refresh retries; queries remain correct without statistics.
      }
    };
    optimize("opened");
    const optimizeTimer = setInterval(() => optimize("periodic"), DATABASE_OPTIMIZE_INTERVAL_MILLISECONDS);
    optimizeTimer.unref();
    resources.defer("application database", () => {
      clearInterval(optimizeTimer);
      if (applicationDatabase.open && !applicationDatabase.inTransaction) optimize("closing");
      database?.close();
    });
    // This is the final publication gate. It is registered before every
    // producer so LIFO shutdown closes all of them first, yet after SQLite so
    // admitted publications retain their durable dependency until drained.
    resources.defer(
      "application snapshot publication boundary",
      () => applicationSnapshots?.close(),
      { mode: "ownership_critical" },
    );
    const toolProvenanceKey = await loadOrCreateToolProvenanceKey(
      config.stateDirectory,
    );
    const lineageCursorSigningKey =
      deriveLineageCursorSigningKey(toolProvenanceKey);

    const identity = new SingleUserIdentityProvider<ExpressRequest>(database);
    const scope = identity.getScope();
    const archiveObligations = new ThreadArchiveObligationRepository(database);
    const usage = new UsageService(database, { enabled: config.experimentalUsageEnabled });
    if (usage.enabled) {
      usage.recoverInterruptedCapture();
      resources.defer("usage timeline backfill", usage.startTimelineBackfill());
      resources.defer("usage revision subscription", usage.subscribe((scope, threadId, revision) => runtimes?.publishUsageRevisionIfLoaded(scope, threadId, revision)));
    }
    const authenticationRepository = new AuthenticationRepository(config.stateDirectory);
    resources.defer("authentication database", () => authenticationRepository.close());
    const csrfToken = createCsrfToken();
    const authentication = new AuthenticationAdmission(authenticationRepository, config.stateDirectory, {
      required: config.authenticationRequired,
      navigationNamespace: deriveClientNavigationNamespace(toolProvenanceKey, scope),
      canEnrollSidecar: connectorId => {
        if (authenticationRepository.hasConnectorIdentity(connectorId)) return true;
        const existing = hostPairings.list(scope);
        return ![...existing.pairings, ...existing.registrations].some(record => record.connectorId === connectorId);
      },
    });
    resources.defer("authentication connections", () => authentication.close());
    const configurationRepository = new ConfigurationRepository(database);
    const environmentVariables = new EnvironmentVariablesService(database, configurationRepository);
    let desiredConfiguration = configurationRepository.get(scope);
    const configurationProjection = new ConfigurationProjection(database, compiledBackendModuleCatalog.protocolReleases());
    database.transaction(() => configurationProjection.project(scope, desiredConfiguration.configuration))();
    let backendConfigurationFile = resolveDatabaseBackendConfiguration(
      desiredConfiguration.configuration,
      compiledBackendModuleCatalog,
    );
    const sidecarInstallationId = deriveSidecarInstallationIdentity(toolProvenanceKey);
    const hostPairings = new HostPairingRepository(database, configurationRepository, {
      project: (candidate, document) => configurationProjection.project(candidate, document),
    });
    const outboundConnections = new OutboundConnectionRegistry({
      repository: hostPairings,
      installationId: sidecarInstallationId,
      environmentRevision(candidate, environmentId) {
        const snapshot = configurationRepository.get(candidate);
        const definition = snapshot.configuration.executionEnvironments.find(item => item.id === environmentId && item.kind === "outbound");
        // Lifecycle preference/receipt revisions do not change the host's
        // configuration. A command must retain management access after its
        // intent is committed, and unrelated hosts must stay connected.
        return definition ? environmentTransportFingerprint(definition) : undefined;
      },
    });
    resources.defer("outbound connection registry", () => outboundConnections.close());
    const piSandboxAllocations = new PiSandboxAllocationRepository(database);
    piSandboxAllocations.reconcileInterruptedOperations(scope, {
      now: Date.now(),
    });
    const piSandboxMaterializer = new PiSandboxMaterializer(
      piSandboxAllocations,
      { allocationRoot: path.join(config.stateDirectory, "thread-workspaces") },
    );
    const piSandboxExecutionWorkspaces = new PiSandboxExecutionWorkspaceReader(
      piSandboxAllocations,
    );
    const composerAttachmentRepository = new ComposerAttachmentRepository(
      database,
    );
    const composerAttachments = new ComposerAttachmentService(
      new ComposerAttachmentBlobStore(config.stateDirectory),
      composerAttachmentRepository,
    );
    await composerAttachments.initialize();
    const outputArtifacts = new OutputArtifactService(
      new OutputArtifactBlobStore(config.stateDirectory),
      new OutputImageArtifactRepository(database),
    );
    await outputArtifacts.initialize();
    let threadNotifications: ThreadNotificationRouter | undefined;
    let delegatedRequests: DelegatedRequestService | undefined;
    const notificationRepository = new NotificationRepository(database);
    const notifications = new NotificationService({
      repository: notificationRepository,
      routedPolicy: (eventScope, threadId, turnId, correlations) => {
        const observed = actors?.observeInputRuntime(eventScope, threadId, turnId);
        return notificationTurnPolicy(notificationRepository.database,eventScope,threadId,turnId ?? observed?.activeTurnId,observed,correlations);
      },
      route: (eventScope, event, key, dispatch, revision, providerReply) => {
        const recipient = dispatch.settings.recipientThreadId;
        if (event.thread && event.interaction && recipient &&
            delegatedRequests?.coversNotification(eventScope, event.thread.id, event.interaction.id, recipient)) return;
        return threadNotifications?.automatic(
          eventScope, event, key, dispatch, revision,
          !providerReply && event.thread && event.turn
            ? mutations?.activity.originForTurn(eventScope, event.thread.id, event.turn.id) ?? null : null,
          providerReply);
      },

      onError: (message) =>
        reportBackgroundError("Notification script")(new Error(message)),
    });
    resources.defer("notification scripts", () => notifications.close(), {
      mode: "ownership_critical",
    });
    const principalPreferences = new PrincipalApplicationPreferenceService({
      repository: new PrincipalApplicationPreferenceRepository(database),
      onChanged: () => automaticModelRetries?.cancelDisabled(),
    });
    const cannedPrompts = new CannedPromptService(
      new CannedPromptRepository(database),
    );
    const backendConfiguration = new BackendConfigurationRepository(database);
    const registry = new AgentBackendRegistry();
    const agentTools = new LateBoundBackendAgentToolFacade();
    resources.defer("backend agent tools", () => agentTools.close());
    const unavailableAccessDecisionAuthority: BackendAgentToolAccessDecisionAuthority = {
      acquire: async () => { throw new BackendAgentToolRequestError({ code: "permission_denied", message: "Interactive approval is unavailable for this input and must not be retried.", retryable: false }); },
    };
    let resolveSourceAccessDecisionAuthority = (_source: TrustedAgentToolSource): BackendAgentToolAccessDecisionAuthority | undefined => unavailableAccessDecisionAuthority;
    const agentToolSources = new DatabaseAgentToolSourceAuthority(
      database,
      toolProvenanceKey,
      source => resolveSourceAccessDecisionAuthority(source),
    );
    let webSearchConfiguration = backendConfigurationFile.webSearch;
    const webSearchProvider = new CodexCliWebSearchProvider({
      workDirectory: path.join(
        config.stateDirectory,
        "web-search",
        "workspace",
      ),
      ...(webSearchConfiguration?.codexHome
        ? { codexHome: webSearchConfiguration.codexHome }
        : {}),
      environment,
    });
    const webSearchAvailability = webSearchConfiguration
      ? await webSearchProvider.checkAvailability()
      : {available: false, reason: "Web search is not configured."};
    const webSearch = new WebSearchService(
      webSearchProvider,
      webSearchAvailability,
    );
    const agentToolRuntimeAvailability = new Map<string, WebSearchProviderAvailability>([
      ["research.web_search", webSearchAvailability] as const,
    ]);
    const agentToolPolicyDependencies = createThreadAgentToolPolicyDependencies(
      agentToolRuntimeAvailability,
    );
    const appliedToolPolicySets = new ThreadAppliedToolPolicySetRepository(database);
    const agentToolPolicies = new ThreadAgentToolPolicyRepository(
      database,
      agentToolPolicyDependencies.eligibility,
      appliedToolPolicySets,
    );
    const principalAgentToolClients = new PrincipalAgentToolClientRepository(
      database,
      createPrincipalAgentToolClientEligibility(),
    );
    const configuredProfiles = () => {
      // Removed profiles remain in storage for historical thread bindings, but
      // must not participate in current runtime construction or recovery.
      const targetIds = new Set(backendConfigurationFile.targets.map(target => target.id));
      return backendConfiguration.listProfiles(scope)
        .filter(profile => targetIds.has(profile.templateId))
        .map(connectionProfile);
    };
    let profiles = configuredProfiles();
    const currentInventoryTurn = (eventScope: RequestScope, threadId: string) => actors?.currentInventoryTurn(eventScope, threadId);
    const inventoryRepository = new InventoryRepository(database, currentInventoryTurn);
    const userInputs = new UserInputRevisionRepository(database);
    const clientControls = new ClientControlService();
    resources.defer("client controls", () => clientControls.close());
    const notificationLifecycle = new NotificationLifecycleObserver(
      inventoryRepository,
      (eventScope, payload, eventKey, provenance, assistantResult, recognitionThreadId, subscriberWatermark, responseVoice, correlations, expectedGeneration, sourceOrigin) => {
        // Captured only after dedup, policy and recipient checks admit voice delivery.
        return notifications.emit(eventScope, payload, eventKey, provenance, assistantResult, () => {
          const target = recognitionThreadId === undefined ? payload.thread?.id : recognitionThreadId;
          const context = target ? mutations?.activity.notificationContext(eventScope, target, payload.turn?.id) : undefined;
          const subjectId = payload.interaction?.id ?? payload.question?.id ??
            (payload.event === "thread.woke" ? payload.occurredAt : undefined);
          return { ...context, ...(sourceOrigin === undefined ? {} : {origin:sourceOrigin ?? undefined}), ...(subjectId ? { subjectId } : {}) };
        }, subscriberWatermark, responseVoice, correlations, expectedGeneration);
      },
    );
    const terminalVoice = new TurnVoiceCompletion(notifications, clientControls);
    resources.defer("turn voice completion", () => terminalVoice.close());
    const turnBookmarkRepository = new ConversationTurnBookmarkRepository(
      database,
      inventoryRepository,
    );
    const threadGroupRepository = new ThreadGroupRepository(database);
    const executionEnvironments = new Map<string, ExecutionEnvironmentProvider>();
    const environmentChannels = new Map<string, ExecutionEnvironmentChannelProvider>();
    const workspaceFileProviders = new Map<string, WorkspaceFileProvider>();
    const attachmentStagers = new Map<string, ExecutionAttachmentStager>();
    const terminalProviders = new Map<string, InteractiveTerminalEnvironmentProvider>();
    const environmentOperations = new Map<string, EnvironmentOperations>();
    const workspaceIsolations = new Map<string, ThreadWorkspaceIsolationResolver>();
    const advertisedWorkspaceIsolationNetworkProfiles = new Map<string, readonly ("isolated" | "execution_host")[]>();
    const environmentRuntimes = new Map<string, ExecutionEnvironmentRuntime>();
    const appliedEnvironmentRevisions = new Map<string, number>();
    const appliedEnvironmentFingerprints = new Map<string, string>();
    const environmentPreparationFailures = new Map<string, unknown>();
    const environmentRuntimeFingerprint = (id: string) => {
      const found = desiredConfiguration.configuration.executionEnvironments.find(item => item.id === id);
      return found ? environmentTransportFingerprint(found) : undefined;
    };
    let onHostPolicyChange: ((environmentId: string) => void) | undefined;
    let reconcileProviderOutcomes: ((environmentId: string, incarnation: string, signal: AbortSignal) => Promise<boolean>) | undefined;
    const agentToolSidecarRuntimes = new Map<string, SidecarRuntimeOwner<SidecarClientSession>>();
    let sidecarArtifactPromise: Promise<SidecarArtifactRegistration> | undefined;
    const sidecarArtifact = (): Promise<SidecarArtifactRegistration> => {
      sidecarArtifactPromise ??= dependencies.sidecarArtifactRegistration
        ? Promise.resolve(dependencies.sidecarArtifactRegistration)
        : loadProductionSidecarArtifact();
      return sidecarArtifactPromise;
    };
    let publishExecutionEnvironmentChange: ((environmentId: string) => void) | undefined;
    const reportRemoteAvailability = async (environmentId: string, available: boolean, diagnosticCode?: string): Promise<void> => {
      // Late positive provider observations cannot re-enable a detached host.
      if (available && configurationRepository.runtime(scope, "environment", environmentId).preference !== "automatic") return;
      const before = inventoryRepository.getEnvironment(scope, environmentId);
      const after = inventoryRepository.updateEnvironmentAvailability(scope, environmentId, {
        available, ...(diagnosticCode ? { diagnosticCode } : {}), now: Date.now(),
      });
      if (after.revision !== before.revision && !drain.isDraining) publishExecutionEnvironmentChange?.(environmentId);
    };
    // Commands, recovered receipts and maintenance can each provide the
    // first confirmation. An older receipt cannot hide a reconnected host.
    const reportHostDetached = async (id: string): Promise<void> => {
      if (configurationRepository.runtime(scope, "environment", id).preference === "automatic") return;
      await reportRemoteAvailability(id, false, "sidecar_automatic_connection_disabled");
    };
    const createEnvironmentRuntime = async (environmentId: string): Promise<ExecutionEnvironmentRuntime> => {
      const configured = desiredConfiguration.configuration.executionEnvironments.find(item => item.id === environmentId);
      if (!configured) throw new Error("execution_environment_configuration_missing");
      const record = inventoryRepository.getEnvironment(scope, environmentId);
      const localPiBackendInstanceIds = [...new Set(profiles.filter(profile => profile.enabled &&
        profile.kind === "pi_sdk" && profile.executionEnvironmentId === environmentId).map(profile => profile.backendInstanceId))];
      return await createExecutionEnvironmentRuntime({
        configured, record, scope, stateDirectory: config.stateDirectory, environment,
        toolProvenanceKey, installationId: sidecarInstallationId,
        authorizedRuntimeCapabilities: [{capabilityId: "environment_variables", majorVersion: 1, operations: ["variables.resolve"]}, ...compiledBackendModuleCatalog.remoteRuntimeCapabilities()],
        readWorkspaceBinding: (id, rootId) => {
          if (rootId && rootId !== "primary") return storedFileRootBinding(inventoryRepository.database, scope, id, rootId);
          const workspace = inventoryRepository.getWorkspace(scope, id);
          return {authorityRootId: workspace.authorityRootId ?? undefined, authorityRevision: workspace.environmentConfigurationRevision};
        },
        readWorkspaceRoots: () => configurationProjection.hostPolicy(scope, environmentId)?.snapshot.roots ?? [],
        ...(configured.kind !== "local" ? {
          policyRecovery: configurationProjection.policyRecovery(scope, environmentId),
          readDesiredPolicy: () => {
            const policy = configurationProjection.hostPolicy(scope, environmentId);
            if (!policy) throw new Error("execution_environment_configuration_missing");
            return policy;
          },
          onPolicyChanged: () => onHostPolicyChange?.(environmentId),
          reconcileForUpgrade: async (incarnation, signal) => await reconcileProviderOutcomes?.(environmentId, incarnation, signal) ?? false,
        } : {}),
        activeEnvironmentRecord: () => inventoryRepository.getEnvironment(scope, environmentId),
        automaticConnectionEnabled: () => configurationRepository.runtime(scope, "environment", environmentId).preference === "automatic",
        connectionCompression: () => {
          const current = configurationRepository.get(scope).configuration.executionEnvironments.find(item => item.id === environmentId);
          if (!current || current.kind === "local") throw new Error("remote_execution_environment_configuration_missing");
          return current.connectionCompression;
        },
        reportAvailability: (available, diagnosticCode) => reportRemoteAvailability(environmentId, available, diagnosticCode),
        ...(configured.kind === "outbound" ? {outboundConnection: {
          createProvisioner: (options: Omit<ConstructorParameters<typeof OutboundSidecarProvisioner>[0], "registry">) =>
            new OutboundSidecarProvisioner({...options, registry: outboundConnections}),
          isConnected: () => outboundConnections.isConnected(scope, environmentId),
          subscribe: (listener: (connected: boolean) => void) => outboundConnections.subscribe(event => {
            if (event.scope.tenantId === scope.tenantId && event.scope.principalId === scope.principalId && event.environmentId === environmentId) {
              listener(event.connected && outboundConnections.isConnected(scope, environmentId));
            }
          }),
        }} : {}),
        sidecarArtifact, agentToolSources, agentTools, localPiBackendInstanceIds,
        piSandbox: {allocations: piSandboxAllocations, materializer: piSandboxMaterializer},
        onBackgroundError: reportBackgroundError("Execution environment runtime"),
        ...(dependencies.sidecarAccountHomeForTests ? {sidecarAccountHomeForTests: dependencies.sidecarAccountHomeForTests} : {}),
      });
    };
    const publishEnvironmentRuntime = (runtime: ExecutionEnvironmentRuntime): void => {
      const id = runtime.environmentId;
      environmentRuntimes.set(id, runtime);
      executionEnvironments.set(id, runtime.provider);
      environmentChannels.set(id, runtime.channels);
      workspaceFileProviders.set(id, runtime.workspaceFiles);
      attachmentStagers.set(id, runtime.attachments);
      environmentOperations.set(id, runtime.operations);
      if (runtime.terminal) terminalProviders.set(id, runtime.terminal);
      else terminalProviders.delete(id);
      if (runtime.agentToolCliRuntime) agentToolSidecarRuntimes.set(id, runtime.agentToolCliRuntime);
      else agentToolSidecarRuntimes.delete(id);
      for (const [backendId, isolation] of runtime.workspaceIsolations) workspaceIsolations.set(backendId, isolation);
      for (const [backendId, profiles] of runtime.networkProfiles) advertisedWorkspaceIsolationNetworkProfiles.set(backendId, profiles);
      const desired = configurationRepository.runtime(scope, "environment", id);
      appliedEnvironmentRevisions.set(id, desired.desiredRevision);
      appliedEnvironmentFingerprints.set(id, environmentRuntimeFingerprint(id)!);
      if (desiredConfiguration.configuration.executionEnvironments.find(item => item.id === id)?.kind === "local") {
        inventoryRepository.updateEnvironmentAvailability(scope, id, {available: true, now: Date.now()});
      } else if (desired.preference !== "automatic" && inventoryRepository.getEnvironment(scope, id).availability === "available") {
        inventoryRepository.updateEnvironmentAvailability(scope, id, {
          available: false, diagnosticCode: "sidecar_automatic_connection_disabled", now: Date.now(),
        });
      }
      environmentPreparationFailures.delete(id);
    };
    for (const configured of desiredConfiguration.configuration.executionEnvironments) {
      try { publishEnvironmentRuntime(await createEnvironmentRuntime(configured.id)); }
      catch (error) { environmentPreparationFailures.set(configured.id, error); }
    }
    resources.defer("execution environment runtimes", async () => {
      const results = await Promise.allSettled([...environmentRuntimes.values()].map(runtime => runtime.close()));
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Execution environment cleanup failed.");
    }, {mode: "ownership_critical"});
    execution = new CompositeExecutionEnvironment({scope, environments: executionEnvironments});
    const executionAttachmentStager = new CompositeExecutionAttachmentStager({
      scope,
      providers: attachmentStagers,
    });
    resources.defer("execution attachment stagers", () =>
      executionAttachmentStager.close(),
    );
    const attachmentDelivery = new ComposerAttachmentDeliveryService(
      composerAttachments,
      executionAttachmentStager,
      composerAttachmentRepository,
    );
    const workspaceFileRoots = new WorkspaceFileRootRepository(database);
    const workspaceFileLinkedWorktrees =
      new WorkspaceFileLinkedWorktreeRepository(database);
    let inventory!: InventoryService;
    const workspaceFileRouter = new CompositeWorkspaceFileProvider({scope, providers: workspaceFileProviders});
    const workspaceFiles = new WorkspaceFileService(
      inventoryRepository,
      workspaceFileRoots,
      workspaceFileLinkedWorktrees,
      execution,
      workspaceFileRouter,
      {
        publishApplicationThreadChanges: (eventScope, applicationThreadIds) =>
          inventory.publishApplicationThreadChanges(
            eventScope,
            applicationThreadIds,
          ),
      },
      (candidate, workspace, target) => {
        const host = environmentRuntimes.get(target.environmentId);
        const owner = host?.sidecarRuntime;
        const grants = () => owner ? owner.acquirableWorkspaceRoots() :
          canonicalLocalWorkspaceRoots(configurationProjection.hostPolicy(candidate, target.environmentId)?.snapshot.roots ?? []);
        const feature = () => owner ? owner.acquirableCapabilityGeneration("workspace_files") : 0;
        const binding = target.rootId === "primary" ? {authorityRootId: workspace.authorityRootId ?? undefined,
          authorityRevision: workspace.environmentConfigurationRevision} : storedFileRootBinding(inventoryRepository.database, candidate, workspace.id, target.rootId);
        const grant = target.rootId === WORKSPACE_FILE_LINK_CANDIDATE_ROOT_ID ? workspaceRootGrant(grants(), target.canonicalPath) :
          binding && workspaceRootGrant(grants(), target.canonicalPath, binding);
        const generation = feature();
        return () => {
          if (!host || environmentRuntimes.get(target.environmentId) !== host || generation === undefined ||
              generation !== feature() || !grant || !workspaceRootGrant(grants(), target.canonicalPath,
                {authorityRootId: grant.id, authorityRevision: grant.generation})) {
            throw new DomainError("conflict", "The Files grant changed during capture.");
          }
        };
      },
    );
    const workspaceDiffReviews = new WorkspaceDiffReviewService(
      inventoryRepository,
      workspaceFileRoots,
      workspaceFileLinkedWorktrees,
      new WorkspaceDiffReviewRepository(database),
    );
    resources.defer("workspace file watchers", () => workspaceFiles.close());
    const bindings = new ConversationBindingRepository(database);
    const imageShowRepository = new ImageShowRepository(database);
    const images = new ImageShowService({ repository: imageShowRepository, artifacts: outputArtifacts,
      files: workspaceFiles, inventory: inventoryRepository, bindings,
      onShown: (eventScope, threadId) => actors!.refreshApplicationPublications(eventScope, threadId) });
    resources.defer("shown image capture", () => images.close(), { mode: "ownership_critical" });
    const viewedImageCapture = new ViewedImageCaptureService({
      artifacts: outputArtifacts, files: workspaceFiles, bindings, inventory: inventoryRepository,
    });
    // Capture publication and blob cleanup still use SQLite; close only after it settles.
    resources.defer("viewed image capture", () => viewedImageCapture.close(), {
      mode: "ownership_critical",
    });
    const resolvedLocalAgentToolCli = await resolveLocalAgentToolCliAvailability({
      endpoint: `http://127.0.0.1:${config.port}`,
      inheritedPath: environment.PATH,
    });
    const localAgentToolCli: AgentToolCliAvailability = resolvedLocalAgentToolCli.availability === "available"
      ? Object.freeze({ ...resolvedLocalAgentToolCli, get endpoint() {
          const address = server?.address();
          const port = address && typeof address !== "string" ? address.port : config.port;
          if (!port) throw new Error("agent_tool_listener_not_ready");
          return `http://127.0.0.1:${port}`;
        } })
      : resolvedLocalAgentToolCli;
    const agentToolCli = new Map<string, AgentToolCliAvailability>(
      backendConfigurationFile.executionEnvironments.map((configured) => [
        configured.id,
        configured.kind === "local"
          ? localAgentToolCli
          : agentToolSidecarRuntimes.has(configured.id)
            ? managedSshAgentToolCliAvailability({
                scope,
                executionEnvironmentId: configured.id,
                runtime: agentToolSidecarRuntimes.get(configured.id)!,
              })
            : {
                availability: "unavailable" as const,
                reason: "remote_environment" as const,
              },
      ]),
    );
    const backendStartupAbort = new AbortController();
    const targetGeneration = (profile: AgentConnectionProfile): number | undefined => {
      const owner = environmentRuntimes.get(profile.executionEnvironmentId)?.sidecarRuntime;
      if (owner) return owner.acquirableTargetGeneration(profile.backendInstanceId, profile.templateId);
      return configurationProjection.hostPolicy(scope, profile.executionEnvironmentId)?.snapshot.backends
        .find(backend => backend.id === profile.backendInstanceId)?.targets.find(target => target.id === profile.templateId)?.generation;
    };
    const runtimeModules = new PrincipalBackendRuntimeCollection({scope, registry,
      connectionGeneration: targetGeneration,
      withConnectionAuthorization: (profile, generation, operation, signal) => {
        const owner = environmentRuntimes.get(profile.executionEnvironmentId)?.sidecarRuntime;
        return owner ? owner.withTargetAuthorization(profile.backendInstanceId, profile.templateId, generation, operation, signal) : operation();
      },
      desiredInstanceRevision: id => backendConfiguration.getBackend(scope, id).configurationRevision,
    });
    resources.defer("backend runtime collection", () => runtimeModules.close(), {
      mode: "ownership_critical",
    });
    let retireBackendRuntime: BackendRuntimeRetirementAuthority = {
      async run() { throw new Error("backend_retirement_authority_unavailable"); },
    };
    // Management confirmed a ready successor to the module's provider service.
    let retireReplacedBackendRuntime = retireBackendRuntime;
    const backendPreparationFailures = new Map<string, unknown>();
    const localBackendCleanupProofs = new Map<string, unknown>();
    const clearBackendPreparationFailure = (id: string): void => {
      backendPreparationFailures.delete(id); localBackendCleanupProofs.delete(id);
    };
    const backendDiagnostic = (backendId: string, error: unknown): BackendRuntimeDiagnostic | undefined => {
      const definition = backendConfigurationFile.backends.find(item => item.id === backendId);
      const diagnostic = definition ? compiledBackendModuleCatalog.requireModule(definition.kind).runtimeDiagnostic?.(error) : undefined;
      if (diagnostic?.recoveryAction === "stop" && localBackendCleanupProofs.has(backendId) &&
          localBackendCleanupProofs.get(backendId) === error && !runtimeModules.runtimes.has(backendId) &&
          runtimeModules.failures.get(backendId)?.cleanupPending === false) {
        return { connectionState: "unknown", message: "Backend startup failed, but cleanup of its local owned resources completed. Use backend Connect or Start to retry startup; automatic retries remain enabled." };
      }
      return diagnostic;
    };
    const appliedBackendRevisions = new Map<string, number>();
    const appliedBackendFingerprints = new Map<string, string>();
    const backendIncarnations = new Map<string, string>();
    // Each module's remote authority is pinned by its first provider lease.
    // Carrier/epoch changes preserve it; a replacement service needs a new
    // module, after the ordinary actor and provider retirement checks pass.
    const backendSidecarBindings = new WeakMap<BackendModuleRuntime, { serviceIncarnation?: string }>();
    const appliedStartupEnvironmentFingerprints = new Map<string, string>();
    const startupEnvironmentFingerprint = (id: string): string => {
      const document = desiredConfiguration.configuration;
      const backend = document.backends.find(item => item.id === id);
      if (!backend) return configurationFingerprint({});
      const target = document.targets.find(item => item.backendInstanceId === id && item.enabled);
      const host = document.executionEnvironments.find(item => item.id === target?.executionEnvironmentId);
      return configurationFingerprint(providerStartupEnvironmentVariables(backend, host?.environmentVariables?.startup));
    };
    const backendHost = (id: string): string | undefined =>
      desiredConfiguration.configuration.targets.find(target => target.backendInstanceId === id)?.executionEnvironmentId ??
      runtimeModules.executionEnvironmentId(id);
    // A Stop request alone is insufficient. Unconfirmed shutdowns still need
    // reconciliation. Read the durable result inside the host queue.
    const sshStopConfirmed = (id: string | undefined): boolean => {
      if (!id || !desiredConfiguration.configuration.executionEnvironments.some(item => item.id === id && item.kind === "ssh")) return false;
      const runtime = configurationRepository.runtime(scope, "environment", id);
      return runtime.preference === "stopped" && runtime.connectionState === "stopped";
    };
    const desiredBackendPolicy = (id: string) => {
      const host = backendHost(id);
      return host && desiredConfiguration.configuration.executionEnvironments.some(item => item.id === host)
        ? configurationProjection.hostPolicy(scope, host)?.snapshot.backends.find(backend => backend.id === id)
        : undefined;
    };
    const backendRuntimeFingerprint = (id: string): string => configurationFingerprint({
      id, environment: backendHost(id) ?? null, launch: desiredBackendPolicy(id)?.launchDigest ?? null,
    });
    const startupEnvironmentPending = (id: string): boolean => appliedStartupEnvironmentFingerprints.has(id) &&
      appliedStartupEnvironmentFingerprints.get(id) !== startupEnvironmentFingerprint(id);

    type BackendStartupOutcome = "applied" | "failed" | "superseded";
    type BackendStartupAttempt = {
      readonly handle: BackendRuntimeStartup;
      readonly fingerprint: string;
      readonly environmentId: string;
      readonly environmentRuntime: ExecutionEnvironmentRuntime;
      readonly localProvider: boolean;
      readonly startupFingerprint: string;
      readonly sidecarBinding: { serviceIncarnation?: string };
      completion: Promise<BackendStartupOutcome>;
      cancelled: boolean;
    };
    const backendStartups = new Map<string, BackendStartupAttempt>();
    const backendStartupTasks = new Set<Promise<BackendStartupOutcome>>();
    const backendStartupBackoff = new Map<string, { fingerprint: string; failures: number; retryAt: number }>();
    const recordBackendStartupFailure = (id: string, fingerprint: string, error: unknown, localProvider = false): void => {
      // The collection retains the original startup/cleanup evidence. A later
      // admission refusal cannot replace it with a generic cleanup-pending error.
      const retained = runtimeModules.failures.get(id);
      backendPreparationFailures.set(id, retained?.cleanupPending || error instanceof Error && error.message === "backend_runtime_cleanup_pending"
        ? retained?.error ?? error : error);
      localBackendCleanupProofs.delete(id);
      // A remote module close only releases the carrier. Only the original
      // local startup authority can prove provider cleanup after launch failed.
      if (localProvider && retained?.cleanupPending === false && !runtimeModules.runtimes.has(id)) {
        localBackendCleanupProofs.set(id, backendPreparationFailures.get(id));
      }
      const previous = backendStartupBackoff.get(id);
      const failures = previous?.fingerprint === fingerprint ? previous.failures + 1 : 1;
      backendStartupBackoff.set(id, { fingerprint, failures,
        retryAt: Date.now() + Math.min(60_000, 5_000 * 2 ** Math.min(failures - 1, 4)) });
    };
    // Assigned once main serves requests; modules admitted earlier are swept then.
    let onBackendApplied: (id: string) => void = () => undefined;
    const recordBackendApplied = (id: string, revision: number, fingerprint: string, startupFingerprint: string): void => {
      clearBackendPreparationFailure(id); backendStartupBackoff.delete(id);
      appliedBackendRevisions.set(id, revision); appliedBackendFingerprints.set(id, fingerprint);
      appliedStartupEnvironmentFingerprints.set(id, startupFingerprint); backendIncarnations.set(id, randomUUID());
      onBackendApplied(id);
    };
    const cancelBackendStartup = (id: string): void => {
      const attempt = backendStartups.get(id);
      if (attempt) { attempt.cancelled = true; attempt.handle.cancel(); }
    };
    const backendStartupIsCurrent = (id: string, attempt: BackendStartupAttempt): boolean => {
      const snapshot = configurationRepository.get(scope);
      const definition = snapshot.configuration.backends.find(item => item.id === id);
      const record = snapshot.runtimes.find(item => item.resourceKind === "backend" && item.resourceId === id);
      return !attempt.cancelled && !backendStartupAbort.signal.aborted && definition?.enabled === true &&
        record?.preference === "automatic" &&
        backendRuntimeFingerprint(id) === attempt.fingerprint &&
        environmentRuntimes.get(attempt.environmentId) === attempt.environmentRuntime;
    };
    const finishBackendStartup = async (id: string, attempt: BackendStartupAttempt): Promise<BackendStartupOutcome> => {
      const started = await attempt.handle.completion;
      let outcome: BackendStartupOutcome = "superseded";
      let discard = false;
      let publicationError: unknown;
      let publishSnapshot = false;
      try {
        await hostQueue.run([attempt.environmentId], async () => {
          if (backendStartups.get(id) !== attempt || !backendStartupIsCurrent(id, attempt)) { discard = true; return; }
          if (started.status === "failed") {
            recordBackendStartupFailure(id, attempt.fingerprint, started.error, attempt.localProvider); outcome = "failed";
          } else {
            await attempt.handle.publish();
            const runtime = runtimeModules.runtimes.get(id);
            if (runtime) backendSidecarBindings.set(runtime, attempt.sidecarBinding);
            runtimeModules.updateConnections(id, profiles.filter(profile => profile.backendInstanceId === id),
              desiredConfiguration.configuration.targets.filter(target => target.backendInstanceId === id));
            recordBackendApplied(id, configurationRepository.runtime(scope, "backend", id).desiredRevision, attempt.fingerprint, attempt.startupFingerprint);
            observationFailures.delete(`backend:${id}`); outcome = "applied";
          }
          backendStartups.delete(id);
          publishSnapshot = !refreshBackendContributions();
        });
      } catch (error) {
        discard = true;
        publicationError = error;
        outcome = "failed";
      }
      if (discard) {
        let cleanupError: unknown;
        try { await attempt.handle.discard(); } catch (error) { cleanupError = error; }
        await hostQueue.run([attempt.environmentId], async () => {
          const current = backendStartups.get(id) === attempt;
          if (publicationError !== undefined && current && backendStartupIsCurrent(id, attempt)) {
            recordBackendStartupFailure(id, attempt.fingerprint, publicationError, attempt.localProvider);
          }
          if (current) backendStartups.delete(id);
          if (cleanupError !== undefined) recordBackendStartupFailure(id, attempt.fingerprint, cleanupError, attempt.localProvider);
          if (!backendStartupAbort.signal.aborted) scheduleHostReconciliation(attempt.environmentId);
        });
      }
      if (publishSnapshot && !drain.isDraining) await activeApplicationSnapshots.publishAuthoritativeReplacement(scope)
        .catch(reportBackgroundError(`Backend ${id} startup publication`));
      return outcome;
    };
    const applyBackendRuntime = async (backendId: string, explicit = false, retirement = retireBackendRuntime): Promise<void> => {
      const configured = backendConfigurationFile.backends.find(item => item.id === backendId);
      if (!configured || !configured.enabled) {
        cancelBackendStartup(backendId);
        await runtimeModules.remove(backendId, retireBackendRuntime);
        backendStartups.delete(backendId); backendStartupBackoff.delete(backendId);
        appliedBackendRevisions.delete(backendId); appliedBackendFingerprints.delete(backendId); backendIncarnations.delete(backendId);
        return;
      }
      if (!explicit && sshStopConfirmed(backendHost(backendId))) return;
      const fingerprint = backendRuntimeFingerprint(backendId);
      const pending = backendStartups.get(backendId);
      if (pending) { if (!backendStartupIsCurrent(backendId, pending)) cancelBackendStartup(backendId); return; }
      if (runtimeModules.failures.get(backendId)?.cleanupPending ||
          backendDiagnostic(backendId, backendPreparationFailures.get(backendId))?.recoveryAction === "stop") return;
      const backoff = backendStartupBackoff.get(backendId);
      if (!explicit && backoff?.fingerprint === fingerprint && backoff.retryAt > Date.now()) return;
      if (explicit) backendStartupBackoff.delete(backendId);
      try {
        const connections = profiles.filter(profile => profile.backendInstanceId === backendId);
        const environmentIds = new Set(connections.filter(profile => profile.enabled).map(profile => profile.executionEnvironmentId));
        if (environmentIds.size !== 1) throw new Error("backend_runtime_execution_environment_invalid");
        const environmentId = [...environmentIds][0]!;
        const environmentChannel = environmentChannels.get(environmentId);
        const operations = environmentOperations.get(environmentId);
        const environmentRuntime = environmentRuntimes.get(environmentId);
        if (configured.kind === "pi" && environmentRuntime?.ensureLocalPiBackend) {
          await environmentRuntime.ensureLocalPiBackend(backendId);
          const isolation = environmentRuntime.workspaceIsolations.get(backendId);
          if (isolation) workspaceIsolations.set(backendId, isolation);
          const networks = environmentRuntime.networkProfiles.get(backendId);
          if (networks) advertisedWorkspaceIsolationNetworkProfiles.set(backendId, networks);
        }
        const cli = environmentRuntime?.agentToolCliRuntime
          ? managedSshAgentToolCliAvailability({scope, executionEnvironmentId: environmentId, runtime: environmentRuntime.agentToolCliRuntime, backendInstanceId: backendId})
          : agentToolCli.get(environmentId);
        if (!environmentChannel || !operations || !cli) throw new Error("backend_runtime_environment_unavailable");
        const prepared = compiledBackendModuleCatalog.prepare({
          backends: [configured],
          readCurrentBackend: () => desiredConfiguration.configuration.backends.find(item => item.id === backendId),
          connections: backendConfigurationFile.targets.filter(target => target.backendInstanceId === backendId),
          executionEnvironments: backendConfigurationFile.executionEnvironments,
          environment,
        })[0];
        if (!prepared) throw new Error("backend_runtime_preparation_missing");
        const workspaceIsolation = workspaceIsolations.get(backendId);
        const owner = environmentRuntimes.get(environmentId)?.sidecarRuntime;
        const sidecarBinding: { serviceIncarnation?: string } = {};
        const plan: BackendRuntimePlan = {
          prepared,
          context: {
            database: database!, scope, usage,
            settleRetainedArchiveSnapshot(threadId, owner, snapshot, turns) {
              if (archiveObligations.read(scope, threadId)?.retainedOwner !== owner) return;
              if (bindings.getBinding(scope, threadId)?.backendInstanceId !== backendId) {
                throw new Error("archive_settlement_unavailable");
              }
              applyArchiveSnapshot(scope, threadId, snapshot, turns, "ordinary");
            },
            assertNativeOwner: ownerId => configurationRepository.assertNativeOwner(scope, environmentId, "antigravity", ownerId),
            confirmNativeOwner: (ownerId, expectedOwner) => configurationRepository.confirmNativeOwner(scope, environmentId, "antigravity", ownerId, expectedOwner),
            executionEnvironmentVariables: (threadId) => environmentVariables.effective(scope, threadId),
            instance: backendInstance(backendConfiguration.getBackend(scope, backendId)),
            connections, environmentChannel, environmentOperations: operations,
            ...(workspaceIsolation ? { workspaceIsolation } : {}),
            toolProvenanceKey, agentTools, outputArtifacts, viewedImageCapture,
            agentToolSourceCapabilities: agentToolSources, agentToolCli: cli,
            ...(owner ? {
              readCurrentLaunchConfiguration: () => {
                const document = desiredConfiguration.configuration;
                const backend = document.backends.find(item => item.id === backendId);
                const host = document.executionEnvironments.find(item => item.id === environmentId);
                if (!backend?.enabled || backend.kind !== configured.kind || !host ||
                    !document.targets.some(target => target.enabled && target.backendInstanceId === backendId && target.executionEnvironmentId === environmentId) ||
                    configurationRepository.runtime(scope, "backend", backendId).preference !== "automatic" ||
                    configurationRepository.runtime(scope, "environment", environmentId).preference !== "automatic") return undefined;
                return { backend, startupEnvironmentVariables: providerStartupEnvironmentVariables(backend, host.environmentVariables?.startup) };
              },
              sidecarRuntime: {
                async acquireExisting(signal = new AbortController().signal) {
                  const lease = await owner.acquireExisting(scope, environmentId, signal);
                  sidecarBinding.serviceIncarnation ??= lease.serviceStatus.serviceIncarnation;
                  return {channel: lease.session.runtimeChannel,
                    controllerEpoch: lease.serviceStatus.controllerEpoch,
                    serviceIncarnation: lease.serviceStatus.serviceIncarnation,
                    closed: lease.session.closed, release: () => lease.release()};
                },
                async acquire(signal = new AbortController().signal, options = {}) {
                  const lease = options.existingOnly
                    ? await owner.acquireRetainedRecovery(scope, environmentId, signal)
                    : await owner.acquireOperation(scope, environmentId, signal);
                  sidecarBinding.serviceIncarnation ??= lease.serviceStatus.serviceIncarnation;
                  return {channel: lease.session.runtimeChannel,
                    ...(options.existingOnly ? {} : {
                      async acquireOpenCodeRoute(id: string, routeSignal?: AbortSignal) {
                        const generation = owner.policyRouteGeneration(id);
                        if (id !== backendId || generation === undefined) throw new DomainError("runtime_unavailable", "The backend tool route is unavailable.");
                        const route = await lease.session.acquireOpenCodeRoute(id, generation, routeSignal);
                        if (owner.policyRouteGeneration(id) !== generation) throw new DomainError("runtime_unavailable", "The backend tool route changed.");
                        return route.generation;
                      },
                    }),
                    controllerEpoch: lease.serviceStatus.controllerEpoch,
                    serviceIncarnation: lease.serviceStatus.serviceIncarnation,
                    closed: lease.session.closed, release: () => lease.release()};
                },
              },
            } : {}),
          },
        };
        const revision = configurationRepository.runtime(scope, "backend", backendId).desiredRevision;
        const startupFingerprint = startupEnvironmentFingerprint(backendId);
        if (prepared.module.startupPolicy === "connect_provider") {
          const handle = await runtimeModules.reserveStartup(plan, retirement,
            { signal: backendStartupAbort.signal, startupTimeoutMs: 90_000 });
          const attempt: BackendStartupAttempt = { handle, fingerprint, environmentId,
            environmentRuntime: environmentRuntimes.get(environmentId)!, startupFingerprint,
            sidecarBinding,
            localProvider: inventoryRepository.getEnvironment(scope, environmentId).kind === "local",
            completion: Promise.resolve("superseded"), cancelled: false };
          backendStartups.set(backendId, attempt); clearBackendPreparationFailure(backendId);
          attempt.completion = finishBackendStartup(backendId, attempt);
          backendStartupTasks.add(attempt.completion);
          void attempt.completion.catch(reportBackgroundError(`Backend ${backendId} startup`))
            .finally(() => backendStartupTasks.delete(attempt.completion));
          return;
        }
        const result = await runtimeModules.apply(plan, retirement);
        if (result.status === "failed") throw result.error;
        backendSidecarBindings.set(result.runtime, sidecarBinding);
        recordBackendApplied(backendId, revision, fingerprint, startupFingerprint);
      } catch (error) {
        if (error instanceof ThreadRuntimeNotIdleError) { clearBackendPreparationFailure(backendId); return; }
        recordBackendStartupFailure(backendId, fingerprint, error);
      }
    };
    let hasDeferredBackendStartup = false;
    for (const configured of backendConfigurationFile.backends) {
      const preference = desiredConfiguration.runtimes.find(item => item.resourceKind === "backend" && item.resourceId === configured.id)?.preference;
      if (!preference || preference === "automatic") {
        // An ephemeral local endpoint is not known until listen completes.
        // Runtime composition may legitimately snapshot its CLI environment
        // (Codex does), so defer it rather than exposing port0 or throwing from
        // a late getter before the listener has acquired its actual address.
        const needsBoundLocalEndpoint = config.port === 0 && resolvedLocalAgentToolCli.availability === "available" &&
          backendConfigurationFile.targets.some(target => target.backendInstanceId === configured.id && target.enabled &&
            environmentOperations.get(target.executionEnvironmentId)?.environmentKind === "local");
        if (needsBoundLocalEndpoint || compiledBackendModuleCatalog.requireModule(configured.kind).startupPolicy === "connect_provider") hasDeferredBackendStartup = true;
        else await applyBackendRuntime(configured.id);
      }
    }
    const moduleRuntimes = runtimeModules.runtimes;
    resolveSourceAccessDecisionAuthority = source => {
      const target = agentToolSources.database.prepare(`SELECT backend_instance_id AS backendInstanceId FROM application_threads
        WHERE tenant_id=? AND owner_principal_id=? AND id=? AND workspace_id=? AND environment_id=?`)
        .get(source.scope.tenantId, source.scope.principalId, source.sourceThreadId, source.sourceWorkspaceId, source.sourceEnvironmentId) as
          { backendInstanceId: string } | undefined;
      const runtime = target ? moduleRuntimes.get(target.backendInstanceId) : undefined;
      if (!runtime || runtime.scope.tenantId !== source.scope.tenantId || runtime.scope.principalId !== source.scope.principalId ||
          runtime.instance.kind !== source.backendKind) return unavailableAccessDecisionAuthority;
      return runtime.agentToolAccessDecisionAuthority?.(source);
    };
    const bindingPersistence = runtimeModules.threadPersistence;
    const bindingDetails = runtimeModules.bindingDetails;
    const presentationProviders = runtimeModules.presentation;
    const actionPersistence = runtimeModules.actionPersistence;
    const discoveryPersistence = runtimeModules.discoveryPersistence;
    const creation = new ConversationCreationRepository(database);
    const drafts = new ConversationDraftRepository(database);
    const completion = new SubmissionCompletionRepository(database);
    const deliveryInputSnapshots = new DeliveryInputSnapshotRepository(
      database,
    );
    const queueRepository = new QueuedInputRepository(database);
    const completionCallbacks = new ThreadCompletionCallbackRepository(
      database,
    );
    const operationRepository = new ConversationOperationRepository(database);
    const lineageRepository = new ThreadLineageRepository(database);
    const automationRepository = new AutomationRepository(database);
    const terminalRepository = new TerminalRepository(database);
    const targets = new DatabaseConversationTargetStore({
      database,
      bindings,
      bindingDetails,
      registry,
      environments: execution,
    });
    const actorTargets = new DatabaseActorTargetResolver(targets);
    // This phase runs after ordinary application-summary producers close but
    // before backend runtimes and environment channels. It drains any capture
    // that can depend on those runtimes while leaving admission open for the
    // final availability observations emitted by their teardown.
    resources.defer(
      "application snapshot publication producer drain",
      () => applicationSnapshots?.flush(),
      { mode: "ownership_critical" },
    );
    const questionRepository = new QuestionRequestRepository(database, inventoryRepository);
    let questions: QuestionRequestService | undefined;
    const blockingRequests = new BlockingRequestInventory(inventoryRepository, (eventScope, state) => {
      threadRuntimeFollowUp.defer(() => inventory.publishCommitted(eventScope, [state], state.stateChangedAt));
    });
    let observeAuthoritativeCompletion:
      AuthoritativeCompletionObserver | undefined;
    const pageRepository = new PageRepository(database);
    const pendingActionChecks = new Set<string>();
    let checkActionsAfterControlChange: ((backendId: string, threadId: string) => void) | undefined;
    let publishApplicationThread: ApplicationThreadChangePublisher | undefined;
    actors = new ConversationActorManager({
      captureProviderReplyContext: (eventScope, threadId) => ({
        inputPolicy: captureProviderReplyInputPolicy(notificationRepository.database, eventScope, threadId),
        dispatchGeneration: notificationRepository.readDispatch(eventScope).generation,
        userInputRevision: userInputs.capture(eventScope, threadId, []).userInputRevision,
      }),
      onProviderStartedReply(eventScope, threadId, input) {
        const event = notificationLifecycle.terminalEvent(eventScope, threadId, input.applicationTurnId,
          "completed", input.observedAt);
        const decision = notifications.emitProviderReply(eventScope, event, {
          expectedGeneration: input.dispatchGeneration,
          userInputRevision: input.userInputRevision,
          expectedSource: input.expectedSource,
          canRoute: phase => !!actors?.providerReplySourceCurrent(eventScope, threadId, input, phase) &&
            providerReplyCanRoute(notificationRepository.database, eventScope, threadId, input),
        });
        recordProviderReplyDiagnostic(threadId, input.applicationTurnId, decision);
      },
      onInventoryTurnChanged: (eventScope, id) => {
        void publishApplicationThread?.publish(eventScope, id).catch(() => undefined);
      },
      onControlChanged: (backendId, threadId) => checkActionsAfterControlChange?.(backendId, threadId),
      observeTurnSettlement(eventScope, threadId, outcomeForTurn) {
        // Publication can re-enter the actor, so dispatch it outside this observer.
        const now = Date.now();
        const state = inventoryRepository.finishTurnAction(eventScope, threadId, outcomeForTurn, now,
          () => inventory.hasRuntimeWorkPreventingSettle(eventScope, threadId));
        if (state) threadRuntimeFollowUp.defer(() => inventory.publishCommitted(eventScope, [state], now));
      },
      onModelFeedback: (eventScope, threadId, input) => automaticModelRetries?.onModelFeedback(eventScope, threadId, input.identity, input.automaticRetry),
      applicationPublications: (eventScope, threadId, turnIds) => [
        ...pageRepository.publications(eventScope, threadId, turnIds), ...imageShowRepository.publications(eventScope, threadId, turnIds)],
      onLiveProgress: (eventScope, threadId, input) => {
        const publication = notificationLifecycle.progress(eventScope, threadId, input);
        if (input.phase === "provisional") notifications.finishEarlyProgress(
          eventScope, threadId, input.applicationTurnId, input.applicationItemId, publication);
      },
      onLiveProgressSkipped: (eventScope, threadId, turnId, itemId) =>
        notifications.finishEarlyProgress(eventScope, threadId, turnId, itemId),
      readProgressParkRevision: (eventScope, threadId) => notifications.readProgressParkRevision(eventScope, threadId),
      captureEarlyReply: (eventScope, threadId, source) => captureTurnEarlyReply(
        notifications, inventoryRepository, completion, userInputs, mutations?.activity, eventScope, threadId, source),
      environments: execution,
      attachmentDelivery,
      deliveryInputSnapshots,
      retentionMilliseconds: config.conversationRetentionMilliseconds,
      runtimeBudget: config.conversationRuntimeBudget,
      onBlockingRequest: (eventScope, threadId, interaction) => {
        blockingRequests.observeUnbound(interactions, eventScope, threadId, interaction);
        if (!interactions?.hasActiveBindingForThread(eventScope, threadId) && delegatedRequests) {
          completionCallbackDispatcher.onWorkerRequestsChanged(eventScope, threadId);
        }
      },
      onHistoricalQuestion: (eventScope, threadId, sourceItemId) =>
        questions?.remember(eventScope, threadId, sourceItemId),
      onNonblockingQuestions: (eventScope, threadId, sourceItemId, payload, turnId) =>
        questions?.observe(eventScope, threadId, sourceItemId, payload, turnId),
      onSteerStatusChanged: (eventScope, threadId, input) => {
        // Publishing a queue transition may reacquire the actor.
        threadRuntimeFollowUp.defer(async () => {
          await queueDispatcher?.onSteerStatusChanged(eventScope, threadId, input.backendCorrelation);
        });
      },
      onAuthoritativeSubmission: (eventScope, applicationThreadId, input) =>
        mutations?.observeAuthoritativeSubmission(
          eventScope,
          applicationThreadId,
          input.backendCorrelation,
        ),
      captureResponseVoiceContext: (eventScope, threadId, backendCorrelations) => ({
        ...userInputs.capture(eventScope, threadId, backendCorrelations),
        subscriberWatermark: notifications.captureSubscriberWatermark(),
      }),
      onAuthoritativeCompletion: (eventScope, applicationThreadId, input) =>
        observeAuthoritativeCompletion?.(
          eventScope,
          applicationThreadId,
          input,
        ),
    });
    resources.defer("conversation actors", () => actors?.close(), {
      mode: "ownership_critical",
    });
    const lifecycleTargets = new DatabaseLifecycleTargetResolver(targets);
    const lifecycle = new ConversationLifecycleService({
      scheduleSettleRefresh,
      onThreadPlaybackChanged: (scope, threadId, revision) => notifications.threadPlaybackChanged(scope, threadId, revision),
      environmentVariables,
      registry,
      targets: lifecycleTargets,
      backendPersistence: bindingPersistence,
      bindings,
      creation,
      drafts,
      completion,
      actors,
      attachmentDelivery,
    });
    const applicationThreadSummaries =
      new DatabaseApplicationThreadSummaryReader({
        inventory: inventoryRepository,
        queue: queueRepository,
        completion,
      });
    const automationExecutionPolicy =
      new BackendAutomationExecutionPolicyRouter(
        database,
        runtimeModules.automationExecutionPolicy,
      );
    const forks = new ThreadForkService({
      scheduleSettleRefresh,
      onThreadPlaybackRemoved: (scope, threadId, revision) => notifications.threadPlaybackChanged(scope, threadId, revision),
      toolPolicies: agentToolPolicies,
      principalToolClients: principalAgentToolClients,
      environmentVariables,
      database,
      targets,
      actors,
      backendPersistence: bindingPersistence,
      bindings,
      creation,
      checkpoints: new BackendCheckpointRepository(database),
      lineage: lineageRepository,
      inventory: inventoryRepository,
      operations: operationRepository,
      deliveryInputSnapshots,
      outputArtifacts,
      automations: automationRepository,
      automationExecutionPolicy,
      descendantTerminalSummaries: terminalRepository,
      executionWorkspaces: {
        copySelection(
          eventScope,
          sourceApplicationThreadId,
          childApplicationThreadId,
        ) {
          const source = piSandboxAllocations.getForThread(
            eventScope,
            sourceApplicationThreadId,
          );
          if (!source) return;
          const sourceBinding = bindings.getBinding(
            eventScope,
            sourceApplicationThreadId,
          );
          if (
            !sourceBinding ||
            sourceBinding.executionEnvironmentId !==
              source.executionEnvironmentId ||
            !advertisedWorkspaceIsolationNetworkProfiles
              .get(sourceBinding.backendInstanceId)
              ?.includes(source.networkProfile)
          ) {
            throw new DomainError(
              "runtime_unavailable",
              "The source thread's isolated workspace policy is no longer admitted.",
              true,
            );
          }
          piSandboxMaterializer.reserve(eventScope, {
            applicationThreadId: childApplicationThreadId,
            executionEnvironmentId: source.executionEnvironmentId,
            sourceWorkspaceId: source.sourceWorkspaceId,
            sourceCanonicalPath: source.sourceCanonicalPath,
            workspaceAccess: source.workspaceAccess,
            networkProfile: source.networkProfile,
          });
        },
      },
      descendantSummaries: applicationThreadSummaries,
      lineageCursorSigningKey,
    });

    const threadHubs = new ScopedThreadEventHubRegistry();
    function scheduleSettleRefresh(eventScope: RequestScope, threadId: string): void {
      threadHubs.scheduleSettleRefresh(eventScope, threadId, () => !inventory.hasWorkPreventingSettle(eventScope, threadId));
    }
    const applicationHubs = new ScopedApplicationEventHubs();
    interactions = new InteractionBroker({
      onOpened(eventScope, interaction, requestIdentity) {
        try {
          blockingRequests.observe(eventScope, interaction.threadId, requestIdentity);
        } finally {
          notificationLifecycle.interactionOpened(eventScope, interaction);
          if (delegatedRequests) completionCallbackDispatcher.onWorkerRequestsChanged(eventScope, interaction.threadId);
        }
      },
      onDelegationChanged(eventScope, interaction) {
        if (delegatedRequests) completionCallbackDispatcher.onWorkerRequestsChanged(eventScope, interaction.threadId);
      },
      onResolved(eventScope, threadId) {
        if (delegatedRequests) completionCallbackDispatcher.onWorkerRequestsChanged(eventScope, threadId);
      },
    });
    resources.defer(
      "interaction broker",
      () => {
        interactions?.detachForShutdown();
        return interactions?.close();
      },
      { mode: "ownership_critical" },
    );
    const threadAgentToolRuntimeAvailability = new DatabaseThreadAgentToolRuntimeAvailabilityReader({
      inventory: inventoryRepository,
      runtimes: runtimeModules.runtimes,
      executionWorkspaces: piSandboxExecutionWorkspaces,
    });
    const threadInventory = new DatabaseThreadApplicationInventoryReader({
      inventory: inventoryRepository,
      queue: queueRepository,
      completion,
      agentTools: agentToolPolicies,
      agentToolCatalog: agentToolPolicyDependencies.catalog,
      agentToolRuntimeAvailability: threadAgentToolRuntimeAvailability,
      directoryBrowsingAvailability: (requestScope, environmentId) =>
        execution!.directoryBrowsingAvailability(requestScope, environmentId),
      executionWorkspaces: piSandboxExecutionWorkspaces,
    });
    const threadPresentation = new DatabaseThreadApplicationPresentationReader({
      targets,
      providers: presentationProviders,
    });
    const threads = new ThreadApplicationService({
      hasWorkPreventingSettle: (eventScope, threadId) => inventory.hasWorkPreventingSettle(eventScope, threadId),
      isAutomaticModelRetryPending: (eventScope, threadId) => automaticModelRetries?.isPending(eventScope, threadId) === true,
      usage,
      inventory: threadInventory,
      conversations: new ActorBackedThreadApplicationConversationReader({
        actors,
        targets: actorTargets,
      }),
      queue: new DatabaseThreadApplicationQueueReader(queueRepository),
      presentation: threadPresentation,
      recovery: new DatabaseThreadApplicationRecoveryReader({
        creation,
        operations: operationRepository,
        targets: lifecycleTargets,
        registry,
        forks,
      }),
      interactions,
      actionPersistence,
      attachmentDelivery,
    });
    const turnSummaries = createThreadTurnSummaries(new TurnSummaryRepository(database, inventoryRepository), threadHubs, threads, {
      async source(eventScope, threadId, turnId) {
        inventoryRepository.getInventory(eventScope, threadId);
        if (!runtimes) throw new DomainError("runtime_unavailable", "Turn history is unavailable.");
        const runtime = await runtimes.acquire(eventScope, threadId);
        try { return await runtime.actor.readSummarySource(turnId); } finally { runtime.release(); }
      },
      assertPublishEnabled(eventScope, threadId) {
        const policy = agentToolPolicies.getDurable(eventScope, threadId);
        if (!policy.enabled || !policy.enabledToolIds.includes("turn.publish_summary")) {
          throw new DomainError("not_found", "Summary publication is disabled for this agent.");
        }
      },
      canDeliverOriginalReading: notifications.canDeliverOriginalReading.bind(notifications),
      dispatchGeneration: eventScope => notificationRepository.readDispatch(eventScope).generation,
      summaryVoiceCurrent: async (eventScope, threadId, turnId, revision) =>
        mutations?.activity.summaryVoiceCurrent(eventScope, threadId, turnId, revision) ?? false,
      onLiveSummary: (eventScope, summary) => notificationLifecycle.summaryPublished(eventScope, summary),
      onError: reportBackgroundError("Turn summary publication"),
    });
    const history = new ThreadHistoryService({ usage, inventory: threadInventory, turnSummaries: threadHubs.projectTurnSummaries.bind(threadHubs) });
    threads.bindHistory(history);
    const agentToolApplication = new DatabaseAgentToolApplicationReader(
      database,
      identity,
      threads,
      agentToolSources,
    );

    function applyArchiveSnapshot(
      scope: RequestScope,
      threadId: string,
      snapshot: BackendConversationSnapshot,
      recoveredCompletionTurnIds: readonly string[],
      purpose: "archive" | "ordinary" = "archive",
    ): void {
      const queue = queueDispatcher;
      const gateway = mutations;
      const automation = observeAutomationTurns;
      if (!queue || !gateway || !automation) throw new Error("archive_settlement_unavailable");
      settleArchiveSnapshot({
        bindings, completion, questions: questionRepository, usage,
        recordSubmission: correlation => {
          if (!queue.recordObservedSubmission(scope, threadId, correlation)) {
            gateway.recordObservedDraftSteer(scope, threadId, correlation);
          }
        },
        settleAutomation: (record, turn, afterCommit) => automation.observe(scope, threadId, record, turn,
          purpose === "archive" ? "archive" : undefined, afterCommit),
        publishCompletion: (input, observation) => {
          const resolveVoice = terminalVoice.observe(scope, threadId, input);
          publishAuthoritativeCompletion(scope, threadId, input, observation, resolveVoice);
          queue.schedulePendingDispatch(scope, threadId);
        },
      }, scope, threadId, snapshot, recoveredCompletionTurnIds, purpose);
    }
    runtimes = new ThreadRuntimeCoordinator({
      archiveObligations,
      hasDurableArchiveWork: (scope, threadId, releaseEvidence) => {
        const binding = bindings.getBinding(scope, threadId);
        if (!binding) return releaseEvidence !== undefined;
        const { kind } = backendConfiguration.getBackend(scope, binding.backendInstanceId);
        return compiledBackendModuleCatalog.requireModule(kind).hasDurableArchiveWork?.(bindings.database, scope, threadId, releaseEvidence) ??
          (releaseEvidence !== undefined);
      },
      settleArchiveSnapshot: async (scope, threadId, snapshot, turns) => applyArchiveSnapshot(scope, threadId, snapshot, turns),
      isAutomaticModelRetryPending: (eventScope, threadId) => automaticModelRetries?.isPending(eventScope, threadId) === true,
      actors,
      targets: actorTargets,
      bridge: new ConversationEventBridge(new ThreadEventPresentation(threads), (scope, threadId, turns) => usage.registerVisibleTurns(scope, threadId, turns)),
      interactions,
      hubs: threadHubs,
      retentionMilliseconds: config.conversationRetentionMilliseconds,
      onThreadChanged: (eventScope, applicationThreadId) => {
        return publishApplicationThread?.publish(eventScope, applicationThreadId);
      },
      onAuthoritativeSettled: async (eventScope, applicationThreadId) => {
        requestAutomationReadmission?.();
        await mutations?.onAuthoritativeSettled(
          eventScope,
          applicationThreadId,
        );
        await queueDispatcher!.onAuthoritativeSettled(
          eventScope,
          applicationThreadId,
        );
      },
    });
    actors.bindPressureReclaimer((request) =>
      runtimes?.tryReclaimOldestIdleRuntime(request),
    );
    const piSandboxLifecycle = new PiSandboxLifecycleService({
      allocations: piSandboxAllocations,
      materializer: piSandboxMaterializer,
      runtimeRetirement: runtimes,
    });
    resources.defer("thread runtimes", () => runtimes?.closeForShutdown(), {
      mode: "ownership_critical",
    });
    resources.defer(
      "thread snapshot publications",
      () => threadSnapshots?.close(),
      { mode: "ownership_critical" },
    );
    forks.bindDescendantRunStates(runtimes);
    history.bindRuntimes(runtimes);
    const queueGateway = new RuntimeBackedQueuedInputConversationGateway({
      runtimes,
      targets: actorTargets,
      attachmentDelivery,
    });
    let observeAutomationQueue: AutomationQueueRunObserver | undefined;
    queueDispatcher = new QueuedInputDispatcher({
      listAgentRequests: (eventScope, workerId) => delegatedRequests?.listAgentRequests(eventScope, workerId),
      onWorkerRequestsChanged: (eventScope, workerId) => completionCallbackDispatcher.onWorkerRequestsChanged(eventScope, workerId),
      repository: queueRepository,
      gateway: queueGateway,
      onQueueSettling: (eventScope, threadId) => completionCallbackDispatcher.admitOnSettlement(eventScope, threadId),
      onDurableQueueChanged: (eventScope, threadId) => {
        completionCallbackDispatcher.onInputStateChanged(eventScope, threadId);
        automaticModelRetries?.onQueueChanged(eventScope, threadId);
        notifications.checkEarlyReplyFreshness(eventScope, threadId);
      },
      onDurableInputChanged: (eventScope, applicationThreadId, item) => {
        if (item.initiatingAgentThreadId && (item.state === "cancelled" || item.state === "failed")) {
          scheduleSettleRefresh(eventScope, item.initiatingAgentThreadId);
        }
        automaticModelRetries?.onInputChanged(eventScope, applicationThreadId, item);
        observeAutomationQueue?.observe(eventScope, applicationThreadId, item);
      },
      publisher: {
        publish(eventScope, applicationThreadId, event) {
          requestAutomationReadmission?.();
          threadHubs.thread(eventScope, applicationThreadId).publish(event);
          void publishApplicationThread
            ?.publish(eventScope, applicationThreadId)
            .catch(() => undefined);
          try {
            threadSnapshots?.schedule(eventScope, applicationThreadId);
          } catch {
            // Queue state is durable and will be present in the next snapshot.
          }
        },
      },
      retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
      isDispatchBlocked: (eventScope, applicationThreadId, purpose, exceptSteerId) =>
        inventoryRepository.isWorkspaceRemoved(eventScope, inventoryRepository.getThread(eventScope, applicationThreadId).thread.workspaceId) ||
        operationRepository.hasBlockingThreadOperation(
          eventScope,
          applicationThreadId,
          purpose,
          exceptSteerId,
        ),
    });
    const automaticRetryNotices = new Map<string, () => void>();
    automaticModelRetries = createAutomaticModelRetryRuntime({
      database: applicationDatabase, bindings, inventory: inventoryRepository, queueRepository,
      operations: operationRepository, actors, runtimes, interactions, queueDispatcher,
      onPendingChanged(eventScope, threadId, pending) {
        const key = JSON.stringify([eventScope.tenantId, eventScope.principalId, threadId]);
        automaticRetryNotices.get(key)?.();
        automaticRetryNotices.delete(key);
        if (pending) {
          automaticRetryNotices.set(key, showAutomaticModelRetryNotice(threadHubs.thread(eventScope, threadId)));
        }
        // Retry is an application-owned run-state overlay. An ordinary
        // application delta intentionally preserves the retained native state.
        threadRuntimeFollowUp.defer(async () => {
          await runtimes?.publishAuthoritativeReplacementIfLoaded(eventScope, threadId);
          await publishApplicationThread?.publish(eventScope, threadId);
        });
      },
    });
    const unsubscribeAutomaticRetryActivity = actors.subscribeInputActivity((eventScope, threadId) => {
      if (!automaticModelRetries?.isPending(eventScope, threadId)) return;
      const observed = actors!.observeInputRuntime(eventScope, threadId);
      if (!observed?.authoritative || observed.sourceTurnStatus !== "failed" || observed.blockingInteractionIds.length > 0) {
        automaticModelRetries.cancel(eventScope, threadId);
      }
    });
    resources.defer("automatic retry activity subscription", unsubscribeAutomaticRetryActivity);
    questions = new QuestionRequestService({
      onAdmitted: (eventScope, request, turnId) => delegatedRequests?.associateQuestion(eventScope, request, turnId),
      repository: questionRepository,
      inventory: inventoryRepository,
      queue: queueRepository,
    gateway: queueGateway,
      dispatch: queueDispatcher,
      publish(eventScope, threadId, result, changedInventory) {
        scheduleSettleRefresh(eventScope, threadId);
        if (changedInventory) {
          threadRuntimeFollowUp.defer(() => inventory.publishCommitted(eventScope, [changedInventory], changedInventory.stateChangedAt));
        } else {
          void publishApplicationThread?.publish(eventScope, threadId).catch(reportBackgroundError("Question summary publication"));
        }
        const hub = threadHubs.thread(eventScope, threadId);
        if (hub.projectionGeneration) {
          hub.publish({
            type: "questions_changed",
            generation: hub.projectionGeneration,
            ...result,
          });
        }
      },
      onOpened(eventScope, request) {
        notificationLifecycle.questionOpened(eventScope, {
          ...request,
          questionCount: request.questions.length,
        });
      },
    });
    const completionCallbackDispatcher = new ThreadCompletionCallbackDispatcher(
      {
        async acquireRequestWorker(eventScope, workerId) {
          return delegatedRequests?.acquireRequestWorker(eventScope, workerId);
        },
        listAgentRequests: (eventScope, workerId) => delegatedRequests?.listAgentRequests(eventScope, workerId),
        scheduleSettleRefresh,
        onResultDelivered(eventScope, { callback, applicationTurnId, outcome }) {
          const id = callback.targetThreadId;
          // A dormant target must first pass the independent history checks.
          if (!actors || actors.isInputRuntimeDormant(eventScope, id) ||
              actors.ownsInventoryTurn(eventScope, id, applicationTurnId)) return;
          const now = Date.now();
          const changed = inventoryRepository.finishTurnAction(eventScope, id,
            turn => turn === applicationTurnId ? outcome : undefined, now,
            () => inventory.hasRuntimeWorkPreventingSettle(eventScope, id));
          if (changed) threadRuntimeFollowUp.defer(() => inventory.publishCommitted(eventScope, [changed], now));
        },
        callbacks: completionCallbacks,
        inventory: inventoryRepository,
        repository: queueRepository,
        gateway: queueGateway,
        queue: queueDispatcher,
        onRetryError: reportBackgroundError("Thread completion callback retry"),
      },
    );
    const unsubscribeDeliveryActivity = actors.subscribeInputActivity((eventScope, threadId) => {
      completionCallbackDispatcher.onInputStateChanged(eventScope, threadId);
      queueDispatcher?.onInputStateChanged(eventScope, threadId);
    });
    resources.defer("queued input dispatcher", () => queueDispatcher?.close(), {
      mode: "ownership_critical",
    });
    resources.defer("automatic model retries", () => automaticModelRetries?.close(), { mode: "ownership_critical" });
    resources.defer(
      "thread completion callback dispatcher",
      () => completionCallbackDispatcher.close(),
      { mode: "ownership_critical" },
    );
    resources.defer("input delivery activity subscription", unsubscribeDeliveryActivity);

    const executionTargets = new DatabaseExecutionTargetReader({
      configuration: backendConfiguration,
      registry,
      targetAdmission: profile => {
        const owner = environmentRuntimes.get(profile.executionEnvironmentId)?.sidecarRuntime;
        const eligible = moduleRuntimes.has(profile.backendInstanceId) && targetGeneration(connectionProfile(profile)) !== undefined;
        if (!owner) return {eligible};
        return {
          eligible: eligible && !backendPreparationFailures.has(profile.backendInstanceId),
          confirmRemote: (signal: AbortSignal) => owner.confirmTargetSelection(profile.backendInstanceId, profile.templateId, signal),
        };
      },
      environmentOperations,
      workspaceIsolationNetworkProfiles:
        advertisedWorkspaceIsolationNetworkProfiles,
      defaultTargetTemplateId: backendConfigurationFile.defaultTargetId,
      onHealthError: (error, profile) =>
        reportBackgroundError(
          `Backend health for target ${profile.templateId}`,
        )(error),
    });
    const backendThreadIds = (backendId: string): string[] => (database!.prepare(`SELECT id FROM application_threads
      WHERE tenant_id = ? AND owner_principal_id = ? AND backend_instance_id = ? ORDER BY id`)
      .all(scope.tenantId, scope.principalId, backendId) as {id: string}[]).map(row => row.id);
    const backendRetirement = (purpose?: "provider_replaced"): BackendRuntimeRetirementAuthority => ({
      async run<Result>(runtime: BackendModuleRuntime, change: () => Promise<Result>): Promise<Result> {
        if (runtime.scope.tenantId !== scope.tenantId || runtime.scope.principalId !== scope.principalId) {
          throw new DomainError("not_found", "The runtime is unavailable in this scope.");
        }
        const admission = registry.suspend(scope, runtime.instance.id);
        executionTargets.invalidateHealth();
        try {
          await admission.drained;
          let operation = change;
          for (const id of backendThreadIds(runtime.instance.id).reverse()) {
            viewedImageCapture.cancelThread(scope, id);
            images.cancelThread(scope, id);
            const next = operation;
            operation = () => runtimes!.runWithRuntimeRetired(scope, id, next, purpose ? {purpose} : undefined);
          }
          return await operation();
        } finally {
          executionTargets.invalidateHealth();
          admission.release();
        }
      },
    });
    retireBackendRuntime = backendRetirement();
    retireReplacedBackendRuntime = backendRetirement("provider_replaced");
    const savedAgentAdapters = runtimeModules.savedAgentAdapters;
    const savedAgentRepository = new SavedAgentRepository(database);
    const savedAgentDomain = new SavedAgentService(
      savedAgentRepository,
      savedAgentAdapters,
    );
    const policySets = new ToolPolicyService(new ToolPolicyRepository(database), configurationRepository, agentToolPolicyDependencies.catalog, backendId => savedAgentAdapters.findByBackendInstanceId(backendId)?.typeId);
    const savedAgents = new SavedAgentApplicationService({
      principalToolClients: principalAgentToolClients,
      policySets,
      environmentVariables,
      agents: savedAgentDomain,
      repository: savedAgentRepository,
      adapters: savedAgentAdapters,
      configuration: backendConfiguration,
      inventory: inventoryRepository,
      targets,
      targetHealth: executionTargets,
      registry,
      lifecycle,
      toolPolicies: agentToolPolicies,
      toolEligibility: agentToolPolicyDependencies.eligibility,
      toolCatalog: agentToolPolicyDependencies.catalog,
      executionWorkspaces: {
        assertAvailable({
          backendInstanceId,
          executionEnvironmentId,
          networkProfile,
        }) {
          const profilesForBackend = profiles.filter(
            (profile) =>
              profile.backendInstanceId === backendInstanceId &&
              profile.executionEnvironmentId === executionEnvironmentId,
          );
          if (
            profilesForBackend.length === 0 ||
            !advertisedWorkspaceIsolationNetworkProfiles
              .get(backendInstanceId)
              ?.includes(networkProfile)
          ) {
            throw new DomainError(
              "runtime_unavailable",
              "Isolated workspace execution is unavailable.",
              true,
            );
          }
        },
        selection(eventScope, applicationThreadId) {
          const allocation = piSandboxAllocations.getForThread(
            eventScope,
            applicationThreadId,
          );
          return allocation
            ? {
                kind: "isolated" as const,
                workspaceAccess: allocation.workspaceAccess,
                networkProfile: allocation.networkProfile,
              }
            : { kind: "direct" as const };
        },
        reserve: (eventScope, input) =>
          piSandboxMaterializer.reserve(eventScope, input),
      },
      publications: {
        handoffThreadChange(eventScope, applicationThreadId) {
          if (!applicationSnapshots) {
            throw new Error("saved_agent_publication_boundary_unavailable");
          }
          applicationSnapshots.handoffThreadChange(
            eventScope,
            applicationThreadId,
          );
        },
      },
    });
    const threadTemplates = new ThreadTemplateApplicationService({
      repository: new ThreadTemplateRepository(database),
      savedAgents,
    });
    const taskRepository = new TaskRepository(database);
    const environmentRecords = new Map(
      inventoryRepository
        .listEnvironments(scope)
        .map((record) => [record.id, record]),
    );
    const backendAdvisoryEnvironments = new Map<
      string,
      InstallationAdvisoryBackendEnvironment
    >();
    for (const [backendInstanceId] of moduleRuntimes) {
      const environmentIds = [
        ...new Set(
          profiles
            .filter(
              (profile) =>
                profile.enabled &&
                profile.backendInstanceId === backendInstanceId,
            )
            .map((profile) => profile.executionEnvironmentId),
        ),
      ];
      if (environmentIds.length !== 1) {
        throw new Error("installation_advisory_backend_environment_invalid");
      }
      const environmentId = environmentIds[0]!;
      const environmentRecord = environmentRecords.get(environmentId);
      if (!environmentRecord) {
        throw new Error("installation_advisory_backend_environment_invalid");
      }
      backendAdvisoryEnvironments.set(backendInstanceId, {
        id: environmentRecord.id,
        kind: environmentRecord.kind,
        label: environmentRecord.label,
      });
    }
    const installationAdvisories = new CompositeInstallationAdvisoryReader({
      scope,
      application: NO_ACTIVE_APPLICATION_INSTALLATION_ADVISORIES,
      runtimes: moduleRuntimes,
      backendEnvironments: backendAdvisoryEnvironments,
    });
    const accountUsages = new CompositeAccountUsageReader({
      scope, runtimes: moduleRuntimes,
      environmentId: id => runtimeModules.executionEnvironmentId(id),
    });
    const application = new ApplicationSnapshotService(
      inventoryRepository,
      applicationThreadSummaries,
      runtimes,
      executionTargets,
      new DatabaseApplicationLineageSummaryReader(lineageRepository),
      taskRepository,
      threadGroupRepository,
      (requestScope, environmentId) =>
        execution!.directoryBrowsingAvailability(requestScope, environmentId),
      terminalRepository,
      installationAdvisories,
      accountUsages,
    );
    const activeApplicationSnapshots =
      new ApplicationSnapshotPublicationBoundary(application, applicationHubs);
    applicationSnapshots = activeApplicationSnapshots;
    resources.defer("account usage publication subscription", accountUsages.subscribe(scope, () => {
      void activeApplicationSnapshots.publishAccountUsagesChange(scope)
        .catch(reportBackgroundError("Account usage publication"));
    }));
    targets.bindWorkspacePublications(activeApplicationSnapshots);
    const unsubscribeInstallationAdvisories =
      subscribeInstallationAdvisoryPublication(
        installationAdvisories,
        scope,
        () => activeApplicationSnapshots.publishAuthoritativeReplacement(scope),
        reportBackgroundError("Installation advisory publication"),
      );
    resources.defer(
      "installation advisory publication subscription",
      unsubscribeInstallationAdvisories,
    );
    const threadGroups = new ThreadGroupService(
      threadGroupRepository,
      activeApplicationSnapshots,
    );
    publishExecutionEnvironmentChange = (environmentId) => {
      requestAutomationReadmission?.();
      activeApplicationSnapshots.handoffEnvironmentChange(scope, environmentId);
    };
    forks.bindApplicationSnapshots(activeApplicationSnapshots);
    publishApplicationThread = new ApplicationThreadChangePublisher(
      activeApplicationSnapshots,
    );
    const activeThreadSnapshots = new ThreadSnapshotPublisher(
      bindings,
      threads,
      runtimes,
      (eventScope, applicationThreadId) =>
        publishApplicationThread!.publish(eventScope, applicationThreadId),
      reportBackgroundError("Thread snapshot publication"),
    );
    threadSnapshots = activeThreadSnapshots;
    const nativeArchive = new ThreadNativeArchiveService({
      inventory: inventoryRepository,
      bindings,
      targets: actorTargets,
      operations: new NativeArchiveOperationRepository(database),
      onError: (threadId, error) =>
        reportBackgroundError(`Native archive synchronization for thread ${threadId}`)(error),
      onResult: (threadId, action, result) => {
        console.info(`[native-archive] ${JSON.stringify({ threadId, action, ...result })}`);
      },
    });
    const inventoryRuntimes = runtimes;
    inventory = new InventoryService(
      inventoryRepository,
      {
        onParked(eventScope, threadId) {
          notifications.progressParked(eventScope, threadId);
        },
        onTurnActionPending(eventScope, threadId) {
          const binding = bindings.getBinding(eventScope, threadId);
          if (binding) pendingActionChecks.add(binding.backendInstanceId);
        },
        publishMany(eventScope, states) {
          requestAutomationReadmission?.();
          scheduler?.rearm();
          activeApplicationSnapshots.handoffStructuralThreadChanges(eventScope, states.map(({ threadId }) => threadId));
          activeThreadSnapshots.scheduleMany(
            eventScope,
            states.map(({ threadId }) => threadId),
          );
        },
        onRetryPending: () => scheduler?.rearm(),
        publishApplicationThread: (eventScope, applicationThreadId) =>
          activeApplicationSnapshots.publishThreadChange(
            eventScope,
            applicationThreadId,
          ),
      },
      (eventScope, state) =>
        notificationLifecycle.deadlineWake(eventScope, state),
      {
        run: (eventScope, threadId, operation) =>
          inventoryRuntimes.runWithRuntimeRetired(eventScope, threadId, async () => {
            const committed = await operation();
            await nativeArchive.restore(eventScope, threadId);
            return committed;
          }),
      },
      pendingBlockingRequests(interactions, actors),
      (eventScope, threadId) => actors!.hasWorkPreventingSettle(eventScope, threadId) ||
        automaticModelRetries?.isPending(eventScope, threadId) === true,
    );
    const turnBookmarks = new ConversationTurnBookmarkService(
      turnBookmarkRepository,
      {
        handoffThreadChange: (eventScope, applicationThreadId) =>
          activeApplicationSnapshots.handoffThreadChange(
            eventScope,
            applicationThreadId,
          ),
      },
    );
    const tasks = new TaskService(
      taskRepository,
      activeApplicationSnapshots,
      () => scheduler?.rearm(),
    );
    const workpads = new WorkpadService(
      new WorkpadRepository(database),
      activeApplicationSnapshots,
      () => scheduler?.rearm(),
    );
    const pagePreview = new PagePreviewBrowser();
    resources.defer("page preview browser", () => pagePreview.close(), {
      mode: "ownership_critical",
    });
    const pages = new PageService({
      repository: pageRepository, files: workspaceFiles, inventory: inventoryRepository,
      onPublished: (eventScope, page) => actors!.refreshApplicationPublications(eventScope, page.threadId),
    });
    forks.bindPromotionPublications({ tasks, workpads });
    const threadArchives = new ThreadArchiveService({
      inventory: inventoryRepository,
      lineage: lineageRepository,
      summaries: applicationThreadSummaries,
      runtimes,
      publications: inventory,
      nativeArchive,
      tasks: taskRepository,
      taskPublications: tasks,
      executionWorkspaces: piSandboxLifecycle,
    });
    const threadBulkInventory = new ThreadBulkInventoryService({
      inventory: inventoryRepository,
      summaries: applicationThreadSummaries,
      runtimes,
      inventoryService: inventory,
      nativeArchive,
      tasks: taskRepository,
      taskPublications: tasks,
    });
    const threadForceResets = new ThreadForceResetService({
      repository: new ThreadForceResetRepository(database),
      interactions,
      runtimes,
      scheduleThreadPublications: forceResetThreadPublications({
        reconcileRetirements: (eventScope, threadIds) =>
          automations.reconcileRetirementsForThreads(eventScope, threadIds),
        onReconcileError: reportBackgroundError(
          "Thread force-reset automation retirement",
        ),
        schedulePublications: (eventScope, threadIds) =>
          activeThreadSnapshots.scheduleMany(eventScope, threadIds),
      }),
      publishTaskChange: (eventScope, taskId) =>
        tasks.publishTaskChange(eventScope, taskId),
      onPostCommitError: reportBackgroundError(
        "Thread force-reset publication",
      ),
    });
    const reportAutomationTurnError = reportBackgroundError(
      "Automation turn settlement",
    );
    observeAuthoritativeCompletion = async (
      eventScope,
      applicationThreadId,
      input,
    ) => {
      const resolveVoice = terminalVoice.observe(eventScope, applicationThreadId, input);
      let observation: Awaited<ReturnType<QueuedInputDispatcher["onAuthoritativeCompletion"]>>;
      try {
        observation = await queueDispatcher!.onAuthoritativeCompletion(eventScope, applicationThreadId, input);
      } catch (error) {
        resolveVoice();
        throw error;
      }
      publishAuthoritativeCompletion(eventScope, applicationThreadId, input, observation, resolveVoice);
      if (observation) {
        try {
          observeAutomationTurns?.observe(eventScope, applicationThreadId, observation.record, input);
        } catch (error) {
          reportAutomationTurnError(error);
        }
      }
    };
    function publishAuthoritativeCompletion(
      eventScope: RequestScope, applicationThreadId: string, input: Parameters<AuthoritativeCompletionObserver>[2],
      observation: SubmissionCompletionObservationResult | undefined, resolveVoice: ReturnType<TurnVoiceCompletion["observe"]>,
    ): void {
      const observed = observation?.record;
      resolveVoice(observed ? () => notificationLifecycle.completion(eventScope, observed, input.provenance,
        input.voiceSubscriberWatermark, input.responseVoice, input.backendCorrelations) : undefined);
      if (observation ? observation.changed : input.nativeRecovery) {
        automaticModelRetries?.onCompletion(eventScope, applicationThreadId, input);
      }
      if (!observation || !observed) return;
      realtimeVoiceThread?.observeCompletion(eventScope, applicationThreadId, observed.operationId);
      threadRuntimeFollowUp.defer(() => performCompletionFollowUp({
        deliverCallbacks: () => completionCallbackDispatcher.deliverReady(eventScope),
        publishCompletion: () => activeThreadSnapshots.publishChanged(eventScope, applicationThreadId, observation.changed),
        recoverThread: () => mutations?.recoverThread(eventScope, applicationThreadId),
        wakeThread: () => inventory.wakeForRuntimeSignal(
          eventScope,
          applicationThreadId,
          {
            kind: "submission_completion",
            acceptedAt: observed.acceptedAt,
            completionObservedAt: observed.completionObservedAt,
            outcome: input.outcome,
          },
        ),
      }));
    }
    const attention = new ThreadAttentionService({
      acknowledgeAutomationRun: (scope, threadId, runId, outcome) => {
        automations.acknowledgeThreadRun(scope, threadId, runId, outcome);
      },
      inventory: inventoryRepository,
      completions: completion,
      queue: queueDispatcher,
      publish: (eventScope, applicationThreadId) => {
        activeThreadSnapshots.schedule(eventScope, applicationThreadId);
      },
    });
    mutations = new ThreadMutationGateway({
      onInteractionResponseSettled: (eventScope, threadId) => completionCallbackDispatcher.onInputStateChanged(eventScope, threadId),
      isAutomaticModelRetryPending: (eventScope, threadId) => automaticModelRetries?.isPending(eventScope, threadId) === true,
      cancelAutomaticModelRetry: (eventScope, threadId, mode) => {
        if (mode === "native_only") return automaticModelRetries?.cancelNativeRecovery(eventScope, threadId) ?? false;
        if (!automaticModelRetries?.isPending(eventScope, threadId)) return false;
        automaticModelRetries.cancel(eventScope, threadId);
        return true;
      },
      bindings,
      actors,
      inventory: inventoryRepository,
      lifecycle,
      forks,
      queue: queueDispatcher,
      operations: operationRepository,
      completions: completion,
      queueGateway,
      runtimes,
      interactions,
      presentation: threadPresentation,
      agentToolPolicies,
      actionPersistence,
      publishThreadSnapshot: (eventScope, applicationThreadId, options) =>
        activeThreadSnapshots.publish(eventScope, applicationThreadId, options),
      onPublicationError: reportBackgroundError("Thread mutation publication"),
      onThreadChanged: (eventScope, applicationThreadId) => {
        requestAutomationReadmission?.();
        return publishApplicationThread!.publish(eventScope, applicationThreadId);
      },
    });
    threadNotifications = new ThreadNotificationRouter({notifications:notificationRepository, inventory:inventoryRepository,
      queue:queueRepository, lifecycle, mutations, summaries:turnSummaries});
    resources.defer("thread mutations", () => mutations?.close(), {
      mode: "ownership_critical",
    });
    resources.defer(
      "thread runtime follow-up",
      () => threadRuntimeFollowUp.close(),
      { mode: "ownership_critical" },
    );
    threads.bindMutations(mutations);
    realtimeVoiceThread = new RealtimeVoiceThreadService({ mutations, completions: completion, queue: queueDispatcher });
    const realtimeVoice = new RealtimeVoiceService({
      thread: realtimeVoiceThread,
      agentReplies: {
        thread: realtimeVoiceThread,
        unavailableReason: (scope, threadId) => {
          try {
            const policy = agentToolPolicies.get(scope, threadId);
            if (!policy.enabled || !REALTIME_VOICE_REPLY_TOOL_IDS.every(id => policy.enabledToolIds.includes(id))) {
              return {
                code: "realtime_reply_tools_unavailable",
                message: "Enable List pending voice requests and Submit voice result in the default thread’s Agent tools.",
              };
            }
            const runtime = threadAgentToolRuntimeAvailability.read(scope, threadId, policy.presentation);
            return runtime.availability === "available" ? null : {
              code: "realtime_reply_runtime_unavailable", message: runtime.reason.text,
            };
          } catch (error) {
            if (!(error instanceof DomainError) || error.code !== "not_found") throw error;
            return { code: "realtime_reply_runtime_unavailable", message: "The default thread is unavailable." };
          }
        },
      },
      readPreferences: scope => principalPreferences.read(scope),
      ...(realtimeVoiceKey ? { provider: createOpenAiLiveProvider(realtimeVoiceKey) } : {}),
      ...(authentication.required ? { trackOwner: (id, revoke) => authentication.trackClient(id, revoke) } : {}),
    });
    resources.defer("Realtime voice calls", () => realtimeVoice.close(), { mode: "ownership_critical" });

    const automations = new AutomationService({
      repository: automationRepository,
      inventory: inventoryRepository,
      // Automation state is part of both the open thread projection and the
      // application inventory. ThreadSnapshotPublisher updates the loaded
      // thread first, then publishes the matching application summary.
      publisher: {
        publish: (eventScope, threadId) => activeThreadSnapshots.publish(eventScope, threadId),
        publishAutomation: (eventScope, change) => activeApplicationSnapshots.publishAutomationChange(eventScope, change),
      },
      onChanged: () => scheduler?.rearm(),
      onReconcileError: reportBackgroundError("Automation reconciliation"),
      onRunLifecycle: (eventScope, input) =>
        notificationLifecycle.automation(eventScope, input),
      executionPolicy: automationExecutionPolicy,
    });
    requestAutomationReadmission = () => automations.requestDeferredReconcile(Date.now());
    const automationPrechecks = new AutomationPrecheckExecutor(
      inventoryRepository,
      execution,
    );

    const automationFirstInput = new ConversationLifecycleAutomationFirstInput(
      lifecycle,
    );
    const automationGateway = new LifecycleAutomationConversationGateway({
      threads: {
        read(eventScope, applicationThreadId) {
          const thread = inventoryRepository.getThread(
            eventScope,
            applicationThreadId,
          ).thread;
          return {
            backingState: thread.backingState,
            revision: thread.revision,
            creationForceReset: inventoryRepository.isThreadCreationForceReset(eventScope, applicationThreadId),
          };
        },
      },
      queue: queueDispatcher,
      queueRepository,
      firstInput: automationFirstInput,
      branches: forks,
      forkTargets: new AutomationForkTargetResolver({
        automations: automationRepository, bindings, creation, inventory: inventoryRepository, savedAgents,
        policy: automationExecutionPolicy,
      }),
      executionPolicy: automationExecutionPolicy,
    });
    observeAutomationQueue = new AutomationQueueRunObserver({
      repository: automationRepository,
      queue: queueRepository,
      publisher: automations,
    });
    automationDispatcher = new AutomationDispatcher({
      repository: automationRepository,
      gateway: automationGateway,
      queueObserver: observeAutomationQueue,
      inventory: inventoryRepository,
      service: automations,
      prechecks: automationPrechecks,
    });
    automations.bindDispatcher(automationDispatcher);
    const workspaceManagement = new WorkspaceApplicationService({
      inventory: inventoryRepository,
      execution,
      publications: {
        handoffAuthoritativeReplacement(eventScope) {
          requestAutomationReadmission?.();
          activeApplicationSnapshots.handoffAuthoritativeReplacement(eventScope);
        },
      },
      projectAuthority: agentToolSources,
      discoverWorkspace: discoverOpenedWorkspace,
    });
    const managementAgentTools = new AgentManagementService({
      database,
      inventory: inventoryRepository,
      threadSummaries: applicationThreadSummaries,
      runtimes,
      workspaces: workspaceManagement,
      taskRepository,
      tasks,
      authorityReader: agentToolSources,
    });
    const automationAgentTools = new AutomationAgentToolService({
      toolPolicies: agentToolPolicies,
      principalToolClients: principalAgentToolClients,
      automations,
      mutationRecords: automationRepository,
      threads,
      inventory: inventoryRepository,
    });
    const threadControlAgentTools = {
      messages: new ThreadMessagesService({
        sendRecords: { queue: queueRepository, creation, completions: completion },
        inventory: threadInventory,
        runtimes,
      }),
      conversations: new AgentThreadControlService(mutations, inventoryRepository),
      forks,
      inventory: new AgentThreadInventoryControlService({
        inventory: inventoryRepository,
        threads: inventoryRepository,
        lineage: lineageRepository,
        archives: threadArchives,
        groupAssignments: threadGroupRepository,
        groups: threadGroups,
        transitions: inventory,
      }),
    };
    // One reply-text source for the turn footer's speaker route and client.replay_turn.
    const turnReplySpeech = new TurnReplySpeechService({
      inventory: inventoryRepository,
      completions: completion,
      notifications,
    });
    const clientControlTools = new ClientControlToolService(clientControls, actors, mutations.activity, agentToolSources, turnReplySpeech);
    const executionManagementAccess = new ExecutionManagementAccess(agentToolSources, agentToolPolicies);
    // Quota probes use ordinary automatic provider admission. They cannot
    // override a lifecycle preference, apply a pending edit or replace a runtime.
    const quotaAdmitted = (backendId: string, environmentId: string) =>
      !drain.isDraining && profiles.some(profile => profile.enabled &&
        profile.backendInstanceId === backendId && profile.executionEnvironmentId === environmentId) &&
      configurationRepository.runtime(scope, "backend", backendId).preference === "automatic" &&
      configurationRepository.runtime(scope, "environment", environmentId).preference === "automatic" &&
      environmentRuntimes.has(environmentId) &&
      appliedEnvironmentFingerprints.get(environmentId) === environmentRuntimeFingerprint(environmentId);
    const quota = new QuotaAgentToolService({
      scope, access: executionManagementAccess, installationKey: toolProvenanceKey,
      configuration: () => desiredConfiguration.configuration,
      resolve({ backendId, environmentId, kind }) {
        if (!quotaAdmitted(backendId, environmentId)) return "blocked";
        const runtime = moduleRuntimes.get(backendId);
        if (!runtime) return "unavailable";
        if (runtime.scope.tenantId !== scope.tenantId || runtime.scope.principalId !== scope.principalId ||
            runtime.instance.tenantId !== scope.tenantId || runtime.instance.id !== backendId || runtime.instance.kind !== kind ||
            runtimeModules.executionEnvironmentId(backendId) !== environmentId || startupEnvironmentPending(backendId) ||
            appliedBackendFingerprints.get(backendId) !== backendRuntimeFingerprint(backendId)) return "blocked";
        return runtime.accountUsage;
      },
      async prepare({ backendId, environmentId }, signal, authorize) {
        await hostQueue.run([environmentId], async () => {
          signal.throwIfAborted();
          authorize();
          if (!quotaAdmitted(backendId, environmentId) || moduleRuntimes.has(backendId) || backendStartups.has(backendId)) return;
          await applyBackendRuntime(backendId);
          if (moduleRuntimes.has(backendId)) refreshBackendContributions();
        });
        // Publication of a connecting module also runs on the host queue.
        await backendStartups.get(backendId)?.completion;
      },
      async threadModel(threadId) {
        const presentation = await threadPresentation.readCached(scope, threadId);
        if (!presentation.inputTargetAvailable) throw new Error("quota_thread_unavailable");
        return presentation.quotaModelId;
      },
    });
    const delegation = new DelegationRepository(inventoryRepository, agentToolPolicies, operationRepository,
      eventScope => threadRuntimeFollowUp.defer(() => completionCallbackDispatcher.deliverReady(eventScope)));
    delegatedRequests = new DelegatedRequestService({
      settings: delegation, inventory: inventoryRepository, interactions, actors, runtimes,
      questions, mutations, installationKey: toolProvenanceKey,
    });
    const canonicalAgentTools = new CanonicalInlineAgentToolService({
      delegatedRequests,
      quota,
      turnSummaries,
      clientControls: clientControlTools,
      realtimeVoiceReplies: realtimeVoice,
      workpads: new WorkpadAgentToolService({ workpads, authorityReader: agentToolSources }),
      images: new ImageShowAgentToolService({ images,
        capturePublication: (eventScope, threadId) => actors!.captureApplicationPublication(eventScope, threadId) }),
      pages: new PageAgentToolService({
        pages,
        capturePublication: (eventScope, threadId) => actors!.captureApplicationPublication(eventScope, threadId),
        preview: async (input) => {
          try {
            const { png, imageWidth, imageHeight, ...result } = await pagePreview.render(input);
            return {
              ...result,
              screenshot: {
                mimeType: "image/png" as const,
                data: png.toString("base64"),
                width: imageWidth,
                height: imageHeight,
              },
            };
          } catch (error) {
            if (error instanceof PagePreviewError) throw new DomainError("runtime_unavailable", error.message);
            throw error;
          }
        },
      }),
      application: agentToolApplication,
      management: managementAgentTools,
      // Administration is composed below once its runtime adapter is ready.
      // Tool construction only retains these references; invocation resolves
      // the same live service used by Settings after startup has completed.
      executionConfiguration: new ExecutionConfigurationTools({
        configuration: () => configurationAdmin,
        access: executionManagementAccess,
      }),
      executionRuntime: new RuntimeAgentToolService(() => configurationAdmin, executionManagementAccess),
      policyManagement: new PolicyManagementAgentToolService({
        policySets,
        templates: threadTemplates,
        toolPolicies: agentToolPolicies,
        principalToolClients: principalAgentToolClients,
        authorityReader: agentToolSources,
        mutations,
      }),
      automations: automationAgentTools,
      savedAgents,
      threadCreation: savedAgents,
      threadGroupDirectory: threadGroupRepository,
      threadControl: threadControlAgentTools,
      webSearch,
      threadWorktrees: new ThreadWorktreeAgentToolService(
        workspaceFiles,
        inventory,
      ),
      isToolAvailable: (toolId) =>
        agentToolRuntimeAvailability.get(toolId)?.available ?? true,
    });
    deferAgentToolAutomationShutdown(resources, {
      closeCanonical: () => canonicalAgentTools.close(),
      disposeDispatcher: () => automationDispatcher?.dispose(),
    });
    const agentToolEnvironmentAuthority =
      new AgentToolEnvironmentAuthorityResolver(agentToolSources);
    const sourceScopedAgentTools = new SourceScopedAgentToolService(
      canonicalAgentTools,
      agentToolPolicies,
      agentToolEnvironmentAuthority,
      agentToolSources,
      runtimes, clientControlTools, currentInventoryTurn,
    );
    const principalClientAgentTools = new PrincipalAgentToolClientService(
      toolProvenanceKey,
      database,
      principalAgentToolClients,
      canonicalAgentTools,
      agentToolEnvironmentAuthority,
      Date.now,
      {},
      agentToolPolicyDependencies.catalog,
    );
    const httpAgentTools = new PolicyCheckedAgentToolHttpService(
      sourceScopedAgentTools,
    );
    observeAutomationTurns = new AutomationTurnSettlementObserver({
      repository: automationRepository,
      publisher: automations,
    });

    scheduler = new DurableScheduler(
      [
        automations,
        {
          getNearestDeadline: () => inventory.getNearestDeadline(),
          reconcileDue: (now) => inventory.wakeDue(now).then(() => undefined),
        },
        {
          getNearestDeadline: () => tasks.getNearestDeadline(),
          reconcileDue: (now) => tasks.reconcileDue(now),
        },
        {
          getNearestDeadline: () => workpads.getNearestDeadline(),
          reconcileDue: (now) => workpads.reconcileDue(now),
        },
      ],
      { onError: reportBackgroundError("Durable scheduling") },
    );

    const createDiscoveryServices = () => {
    const discoveryProfiles = groupBackendDiscoveryProfiles(
      profiles.filter(profile => profile.enabled && moduleRuntimes.has(profile.backendInstanceId)).map((profile) => {
        const runtime = moduleRuntimes.get(profile.backendInstanceId);
        if (!runtime) throw new Error("backend_runtime_missing");
        return {
          profile,
          isDefault: profile.templateId === backendConfigurationFile.defaultTargetId,
          nativeNamespaceKey: runtime.discovery.nativeNamespaceKey(profile),
        };
      }),
    );
    return discoveryProfiles.map(
      ({ profile, connectionProfileIds }) => ({
        executionEnvironmentId: profile.executionEnvironmentId,
        service: new BackendDiscoveryService({
          targets,
          inventory: inventoryRepository,
          bindings,
          lineage: lineageRepository,
          forks,
          persistence: discoveryPersistence,
          connectionProfileId: profile.id,
          connectionProfileIds,
          onAncestryReconciliationConflict: (
            _eventScope,
            error,
            childThreadId,
          ) =>
            reportBackgroundError(
              `Native ancestry reconciliation for thread ${childThreadId}`,
            )(error),
          onForkReconciliationError: (
            _eventScope,
            error,
            applicationOperationId,
          ) =>
            reportBackgroundError(
              `Fork reconciliation for operation ${applicationOperationId}`,
            )(error),
          onThreadChanged: (eventScope, applicationThreadId) => {
            requestAutomationReadmission?.();
            return activeThreadSnapshots.publish(eventScope, applicationThreadId);
          },
        }),
      }),
    );
    };
    let discoveryServices = createDiscoveryServices();
    async function discoverWorkspace(
      eventScope: typeof scope,
      workspaceId: string,
      policy: BackendDiscoveryScanPolicy,
      signal: AbortSignal,
    ) {
      if (inventoryRepository.isWorkspaceRemoved(eventScope, workspaceId)) return;
      const workspace = inventoryRepository.getWorkspace(
        eventScope,
        workspaceId,
      );
      const results = await Promise.allSettled(
        discoveryServices
          .filter(
            ({ executionEnvironmentId }) =>
              executionEnvironmentId === workspace.environmentId,
          )
          .map(({ service }) =>
            service.discoverWorkspace(eventScope, workspaceId, policy, signal),
          ),
      );
      const failures = results
        .filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        )
        .map(({ reason }) => reason);
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          "One or more backend discovery scans failed.",
        );
      }
    }

    async function discoverOpenedWorkspace(
      eventScope: typeof scope,
      workspaceId: string,
    ): Promise<void> {
      await (discoveryOperations.admit(async (signal) => {
        try {
          await discoverWorkspace(
            eventScope,
            workspaceId,
            EXHAUSTIVE_DISCOVERY_SCAN,
            signal,
          );
        } catch (error) {
          reportBackgroundError("Conversation discovery")(error);
        }
      }) ?? Promise.resolve());
    }

    const discoverRecentWorkspaces = async (signal: AbortSignal) => {
      const byEnvironment = new Map<
        string,
        ReturnType<typeof inventoryRepository.listWorkspaces>
      >();
      for (const workspace of inventoryRepository.listWorkspaces(scope)) {
        if (workspace.availability !== "available") continue;
        const group = byEnvironment.get(workspace.environmentId) ?? [];
        group.push(workspace);
        byEnvironment.set(workspace.environmentId, group);
      }
      await Promise.all(
        [...byEnvironment.values()].map(async (workspaces) => {
          for (const workspace of workspaces) {
            if (signal.aborted) return;
            try {
              await discoverWorkspace(
                scope,
                workspace.id,
                {
                  kind: "bounded_recent",
                  maximumPages: 1,
                },
                signal,
              );
            } catch (error) {
              reportBackgroundError(
                `Conversation discovery for ${workspace.canonicalPath}`,
              )(error);
            }
          }
        }),
      );
    };
    resources.defer("durable scheduler", () => scheduler?.stop(), {
      mode: "ownership_critical",
    });
    // Registered after every discovery dependency so LIFO shutdown drains
    // detached scans before disposing runtimes or the application database.
    resources.defer(
      "detached discovery operations",
      () => discoveryOperations.close(),
      { mode: "ownership_critical" },
    );

    const managedTerminalAuthority = new ProductionManagedTerminalAuthority({
      targets,
      runtimes: moduleRuntimes,
    });
    const managedTerminalAdmissions = new ManagedTerminalAdmissionTokens(
      managedTerminalAuthority,
    );
    const terminalService = new TerminalService({
      environmentVariables: (candidate, environmentId) => environmentVariables.environmentDefaults(candidate, environmentId),
      inventory: inventoryRepository,
      repository: terminalRepository,
      journal: new TerminalJournalStore({
        stateDirectory: config.stateDirectory,
      }),
      providers: terminalProviders,
      onTerminalSummaryChanged: (changedScope, changedThreadId) => {
        void activeApplicationSnapshots
          .publishThreadChange(changedScope, changedThreadId, {
            forcePublication: true,
          })
          .catch(reportBackgroundError("Terminal summary publication"));
      },
    });
    terminalService.recover(scope);
    resources.defer("application terminals", () => terminalService.close(), {
      mode: "ownership_critical",
    });
    const managementAbort = new AbortController();
    const managementSignal = () => AbortSignal.any([managementAbort.signal, AbortSignal.timeout(10_000)]);
    // Staging (30s), owned-process shutdown and replacement have a separate
    // budget from read-only status probes and HTTP acknowledgement.
    const lifecycleSignal = () => AbortSignal.any([managementAbort.signal, AbortSignal.timeout(90_000)]);
    // Background reconnection shares the configuration queue with every other
    // operation; a slow or absent host must not stall them for a full budget.
    const maintenanceSignal = () => AbortSignal.any([managementAbort.signal, AbortSignal.timeout(40_000)]);
    const observedServices = new Map<string, SidecarServiceStatus | null>();
    const backendPresence = new Map<string, boolean>();
    const observedBackends = new Map<string, Awaited<ReturnType<NonNullable<BackendModuleRuntime["administration"]>["inspect"]>>>();
    const remoteBackendObservations = new WeakMap<BackendModuleRuntime, { serviceIdentity: string; refreshing: boolean }>();
    const observationFailures = new Map<string, "unreachable" | SidecarOwnershipRecoveryCode | BackendRuntimeDiagnostic>();
    const requiresOwnershipRecovery = (error: unknown): boolean => sidecarOwnershipRecoveryCode(error) !== undefined;
    const observationFailure = (error: unknown, backendId?: string) => sidecarOwnershipRecoveryCode(error) ??
      (backendId ? backendDiagnostic(backendId, error) : undefined) ?? "unreachable" as const;
    const ownershipRecovery = (key: string, preparationError: unknown): SidecarOwnershipRecoveryCode | undefined => {
      const failure = observationFailures.get(key);
      return typeof failure === "string" && failure !== "unreachable" ? failure : sidecarOwnershipRecoveryCode(preparationError);
    };
    // A host that answered but refused or could not start an attachment is not
    // unreachable. Its management status stays observable and its reason is shown.
    const sidecarReportedCode = (error: unknown): string | undefined => {
      for (let depth = 0; error instanceof Error && depth < 8; depth++, error = error.cause) {
        if (error instanceof SidecarServiceManagementError) return error.code;
        if (/^sidecar_(revision_changed|automatic_connection_disabled|intentionally_disconnected|runtime_closed|transport_unavailable)$/u.test(error.message)) return error.message;
      }
      return undefined;
    };
    const attachmentBlocks = new Map<string, string>();
    const unadmittedSince = new Map<string, number>();
    const attachmentBlockMessage = (code: string): string | null => {
      switch (code) {
        case "sidecar_service_upgrade_blocked": return "A newer sidecar is staged, but active resources block an automatic upgrade. Use Upgrade and restart to interrupt them, or wait until the host is idle.";
        case "sidecar_runtime_upgrade_required": return "The installed sidecar is incompatible with this server. Upgrade and restart it to restore remote operations.";
        case "sidecar_service_cleanup_unproven": return "Resource cleanup is unconfirmed; replacement is blocked. Stop the service to retry its cleanup.";
        case "sidecar_resource_handoff_pending": case "sidecar_service_not_ready": return "Final terminal history or operation outcomes must be recovered before this service can stop.";
        case "sidecar_service_confirmation_stale": return "The sidecar's resources changed during an automatic upgrade attempt. It is retried automatically.";
        case "sidecar_revision_changed": return "Saved configuration changes are pending. Restart the sidecar to apply them.";
        case "sidecar_service_retirement_in_progress": return "The previous sidecar is still exiting. Retry shortly.";
        case "sidecar_service_startup_locked": return "Another sidecar start is in progress on the host. Retry shortly.";
        case "sidecar_automatic_connection_disabled": case "sidecar_intentionally_disconnected": case "sidecar_runtime_closed": case "sidecar_transport_unavailable": return null;
        default: return `The sidecar could not be started on the host (${code}). Retry, or inspect the host.`;
      }
    };
    const hostQueue = new ExecutionHostQueue();
    const resourceHost = (resource: Pick<ConfigurationRuntimeState, "resourceKind" | "resourceId">): string =>
      resource.resourceKind === "environment" ? resource.resourceId : backendHost(resource.resourceId) ?? `backend:${resource.resourceId}`;
    const assertManagementScope = (candidate: RequestScope): void => {
      if (candidate.tenantId !== scope.tenantId || candidate.principalId !== scope.principalId) {
        throw new DomainError("not_found", "Configuration is unavailable in this scope.");
      }
      configurationRepository.assertPrincipal(candidate);
    };
    const backendThreads = async (backendId: string) => {
      const loaded = await Promise.all(backendThreadIds(backendId).map(id => runtimes!.captureLoadedRuntime(scope, id)));
      return loaded.filter((item): item is NonNullable<typeof item> => item !== undefined);
    };
    const backendHasRemoteProvider = (id: string): boolean => {
      const configured = backendConfigurationFile.backends.find(item => item.id === id);
      const environmentId = profiles.find(profile => profile.backendInstanceId === id)?.executionEnvironmentId;
      return Boolean(configured && environmentId && inventoryRepository.getEnvironment(scope, environmentId).kind !== "local" && compiledBackendModuleCatalog.requireModule(configured.kind).remoteRuntimeCapabilities?.length);
    };
    // Migration candidates keep their original host/instance identity even if a saved definition was removed.
    // Management "absent" and a successful exact retained lookup are evidence. A failed connection is not.
    const inspectAntigravityOwners = async (environmentId: string, candidates: readonly string[]) => {
      const probe = compiledBackendModuleCatalog.requireModule("antigravity").inspectRetainedOwner;
      const owner = environmentRuntimes.get(environmentId)?.sidecarRuntime;
      if (!owner || !probe) throw new DomainError("runtime_unavailable", "Connect the original execution host to inspect its retained Antigravity runtimes.", true);
      const signal = managementSignal();
      let incumbent: string | undefined;
      try {
        const service = await owner.inspectService(signal);
        if (service) {
          if (service.scope.tenantId !== scope.tenantId || service.scope.principalId !== scope.principalId ||
              service.scope.executionEnvironmentId !== environmentId) {
            throw new DomainError("conflict", "The retained execution host scope changed.");
          }
          if (service.state !== "ready") throw new DomainError("conflict", "Finish the execution host's outstanding cleanup before resolving Antigravity ownership.");
          const borrowed = await owner.acquireRecovery(scope, environmentId, signal);
          try {
            if (borrowed.serviceStatus.serviceIncarnation !== service.serviceIncarnation) {
              throw new DomainError("conflict", "The retained sidecar changed during ownership inspection.");
            }
            const lease = {
              channel: borrowed.session.runtimeChannel,
              closed: borrowed.session.closed,
              controllerEpoch: borrowed.serviceStatus.controllerEpoch,
              serviceIncarnation: borrowed.serviceStatus.serviceIncarnation,
              release: () => borrowed.release(),
            };
            for (const id of candidates) {
              if (!await probe(lease, id, signal)) continue;
              if (incumbent) throw new DomainError("conflict", "The execution host reported conflicting retained Antigravity owners.");
              incumbent = id;
            }
          } finally {
            borrowed.release();
          }
        }
        signal.throwIfAborted();
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw new DomainError("runtime_unavailable", "Could not verify retained Antigravity ownership. Reconnect the original execution host and try again.", true);
      }
      if (incumbent) {
        configurationRepository.confirmNativeOwner(scope, environmentId, "antigravity", incumbent);
      } else {
        for (const id of candidates) configurationRepository.confirmNativeOwner(scope, environmentId, "antigravity", null, id);
      }
    };

    const confirmHostRetirement = (environmentId: string) => {
      if (configurationRepository.unresolvedAntigravityCandidates(scope, environmentId).length ||
          configurationRepository.retainedAntigravityOwner(scope, environmentId)) {
        configurationRepository.confirmNativeOwner(scope, environmentId, "antigravity", null);
      }
    };

    const recoverBackendAdministration = async (id: string, isCurrent = () => true) => {
      const connections = profiles.filter(profile => profile.backendInstanceId === id);
      const environmentId = connections[0]?.executionEnvironmentId;
      if (!environmentId || connections.some(profile => profile.executionEnvironmentId !== environmentId)) throw new DomainError("runtime_unavailable", "The backend execution identity cannot be recovered.", true);
      const environmentRuntime = environmentRuntimes.get(environmentId);
      const remote = backendHasRemoteProvider(id);
      if (!remote) return moduleRuntimes.get(id)?.administration;
      const owner = environmentRuntime?.sidecarRuntime;
      if (!owner) throw new DomainError("runtime_unavailable", "The execution host is unavailable for backend recovery.", true);
      const service = await owner.inspectService(managementSignal());
      if (!isCurrent()) return undefined;
      observedServices.set(environmentId, service ?? null);
      if (!service) { backendPresence.set(id, false); observedBackends.delete(id); return undefined; }
      const configured = backendConfigurationFile.backends.find(item => item.id === id);
      if (!configured) throw new DomainError("runtime_unavailable", "The retained backend configuration is unavailable.", true);
      const prepared = compiledBackendModuleCatalog.prepare({
        readCurrentBackend: () => desiredConfiguration.configuration.backends.find(item => item.id === id),
        backends: [configured], connections: backendConfigurationFile.targets.filter(target => target.backendInstanceId === id),
        executionEnvironments: backendConfigurationFile.executionEnvironments, environment,
      })[0];
      if (!prepared?.recoverAdministration) throw new DomainError("runtime_unavailable", "This backend does not support detached administration.", true);
      const administration = await prepared.recoverAdministration({
        assertNativeOwner: ownerId => configurationRepository.assertNativeOwner(scope, environmentId, "antigravity", ownerId),
        confirmNativeOwner: (ownerId, expectedOwner) => configurationRepository.confirmNativeOwner(scope, environmentId, "antigravity", ownerId, expectedOwner),
        database: database!, scope, instance: backendInstance(backendConfiguration.getBackend(scope, id)), connections,
        sidecarRuntime: {async acquireRecovery(signal = managementSignal()) {
          const lease = await owner.acquireRecovery(scope, environmentId, signal);
          return {channel: lease.session.runtimeChannel, controllerEpoch: lease.serviceStatus.controllerEpoch,
            serviceIncarnation: lease.serviceStatus.serviceIncarnation, closed: lease.session.closed, release: () => lease.release()};
        }},
      });
      if (!isCurrent()) return undefined;
      backendPresence.set(id, administration !== undefined);
      if (!administration) observedBackends.delete(id);
      return administration;
    };
    // Provider work that outlived main (or a lost connection) in a
    // service-owned runtime is attached when an observation reports it, so
    // its output is applied and acknowledged instead of accumulating. A pass
    // cut short at the runtime budget retries at the next observation.
    // Replacement modules get their own pass even while an older module's
    // in-flight acquisition is still settling. Its finalizer cannot clear the
    // replacement's admission marker.
    const retainedAttachments = new WeakMap<BackendModuleRuntime, Promise<void>>();
    // Existing-only inspection also runs while Settings has detached the
    // backend or its environment. Do not create actors without admission:
    // their transient generations would invalidate the inspection's own
    // lifecycle confirmation fence and implicitly undo Disconnect. Recheck
    // the same module and admission before every acquisition.
    const backendAttachmentAdmission = (backendId: string, module: BackendModuleRuntime | undefined) => {
      const environmentId = profiles.find(profile => profile.backendInstanceId === backendId)?.executionEnvironmentId;
      return () => module !== undefined && moduleRuntimes.get(backendId) === module &&
        environmentId !== undefined && profiles.some(profile => profile.backendInstanceId === backendId && profile.executionEnvironmentId === environmentId) &&
        configurationRepository.runtime(scope, "backend", backendId).preference === "automatic" &&
        configurationRepository.runtime(scope, "environment", environmentId).preference === "automatic";
    };
    reconcileProviderOutcomes = async (environmentId, incarnation, signal) => {
      let inspected = false;
      for (const [id, module] of moduleRuntimes) {
        const admin = module.administration;
        if (!admin?.reconcileForUpgrade || backendHost(id) !== environmentId ||
          !backendAttachmentAdmission(id, module)() || !backendHasRemoteProvider(id)) continue;
        const bound = backendSidecarBindings.get(module)?.serviceIncarnation;
        if (bound && bound !== incarnation) continue;
        signal.throwIfAborted();
        await admin.reconcileForUpgrade(signal);
        inspected = true;
      }
      return inspected;
    };
    const attachAdmittedThreads = async (
      backendId: string, threadIds: readonly string[], signal: AbortSignal, isAdmitted: () => boolean, coordinator: ThreadRuntimeCoordinator,
      reportable: (error: unknown) => boolean = () => true,
    ) => {
      const detached = new AbortController();
      return await attachRetainedThreads({ threadIds, signal: AbortSignal.any([signal, detached.signal]),
        acquire: threadId => {
          if (!isAdmitted()) {
            detached.abort();
            return Promise.reject(new DOMException("Retained work attachment was detached", "AbortError"));
          }
          return coordinator.acquire(scope, threadId);
        },
        report: (context, error) => { if (reportable(error)) reportBackgroundError(`Backend ${backendId}: ${context}`)(error); } });
    };
    // A Sedes-accepted submission whose terminal outcome main never observed
    // may still be running in a runtime that outlived main, or may have ended
    // while main was away, without any runtime reporting it. Once main serves
    // requests, open those threads in the background so the sidebar shows
    // running work and an ended turn's unread completion without waiting for
    // the user to open each thread. Ordinary attachment observes only
    // authenticated provider evidence; it never resends input or infers an
    // outcome. Rows can stay unresolved (history outside the attached window,
    // unreadable provider state), so each module generation opens a thread at
    // most once and skips one that failed until its connection is
    // re-established. A module can be applied before its provider connection
    // is ready, so a retryable unavailability or the runtime budget defers the
    // thread instead, and the pass retries with bounded backoff.
    const UNRESOLVED_SUBMISSION_RECOVERY_WINDOW_MILLISECONDS = 24 * 60 * 60 * 1000;
    const UNRESOLVED_SUBMISSION_RECOVERY_PAGE_SIZE = 16;
    const UNRESOLVED_SUBMISSION_RECOVERY_RETRY_MILLISECONDS = [1_000, 2_000, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000] as const;
    const retryableAttachmentFailure = (error: unknown): boolean =>
      (error instanceof DomainError || error instanceof BackendError) && error.retryable;
    const unresolvedSubmissionRecovery = new WeakMap<BackendModuleRuntime, {
      readonly attempted: Set<string>; readonly failed: Set<string>; running: boolean; rerun: boolean; retries: number;
    }>();
    const unresolvedSubmissionRetryTimers = new Set<NodeJS.Timeout>();
    resources.defer("unresolved submission recovery retries", () => {
      for (const timer of unresolvedSubmissionRetryTimers) clearTimeout(timer);
      unresolvedSubmissionRetryTimers.clear();
    });
    let unresolvedSubmissionRecoveryReady = false;
    // Startup and module admission can precede any inspection. Complete the
    // same existing-only inspection a lifecycle preview performs first, so
    // provider-retained work attaches ahead of database candidates. Inspection
    // never launches a provider; a failure leaves recovery to proceed.
    const inspectRetainedWork = async (backendId: string): Promise<void> => {
      try {
        await hostQueue.run([resourceHost({ resourceKind: "backend", resourceId: backendId })], async () => {
          const control = backendHasRemoteProvider(backendId) ? await recoverBackendAdministration(backendId) : moduleRuntimes.get(backendId)?.administration;
          if (!control) return;
          observedBackends.set(backendId, await control.inspect());
          attachProviderRetainedWork(backendId);
        });
      } catch { /* Recovery candidates do not depend on a provider inventory. */ }
    };
    const recoverUnresolvedSubmissions = (backendId: string, options: { readonly retryFailed?: boolean; readonly inspectFirst?: boolean } = {}): void => {
      const module = moduleRuntimes.get(backendId);
      if (!unresolvedSubmissionRecoveryReady || drain.isDraining || !runtimes || module?.unresolvedSubmissionRecovery !== "attach") return;
      const isAdmitted = backendAttachmentAdmission(backendId, module);
      if (!isAdmitted()) return;
      let state = unresolvedSubmissionRecovery.get(module);
      if (!state) {
        state = { attempted: new Set(), failed: new Set(), running: false, rerun: false, retries: 0 };
        unresolvedSubmissionRecovery.set(module, state);
      }
      if (options.retryFailed) {
        for (const threadId of state.failed) state.attempted.delete(threadId);
        state.failed.clear();
        state.retries = 0;
      }
      if (state.running) { state.rerun = true; return; }
      const current = state;
      const coordinator = runtimes;
      current.running = true;
      let deferred = false;
      const admitted = discoveryOperations.admit(async signal => {
        // Inspect only when there is something to recover, so an ordinary
        // restart adds no remote round trip.
        if (options.inspectFirst && completion.listUnresolvedSubmissionThreads(scope, {
          backendInstanceId: backendId, acceptedSince: Date.now() - UNRESOLVED_SUBMISSION_RECOVERY_WINDOW_MILLISECONDS,
          limit: UNRESOLVED_SUBMISSION_RECOVERY_PAGE_SIZE,
        }).some(candidate => !current.attempted.has(candidate.threadId))) await inspectRetainedWork(backendId);
        do {
          current.rerun = false;
          deferred = false;
          // One cutoff per pass keeps the keyset traversal stable.
          const acceptedSince = Date.now() - UNRESOLVED_SUBMISSION_RECOVERY_WINDOW_MILLISECONDS;
          let after: UnresolvedSubmissionThread | undefined;
          while (!signal.aborted && isAdmitted()) {
            const page = completion.listUnresolvedSubmissionThreads(scope, {
              backendInstanceId: backendId, acceptedSince, ...(after ? { after } : {}), limit: UNRESOLVED_SUBMISSION_RECOVERY_PAGE_SIZE,
            });
            after = page.at(-1);
            const threadIds = page.map(candidate => candidate.threadId).filter(threadId => !current.attempted.has(threadId));
            if (threadIds.length > 0) {
              // Provider-reported retained work keeps priority for runtime
              // slots: its buffered output must be acknowledged before the
              // owner's retention bound fills.
              await retainedAttachments.get(module);
              if (signal.aborted || !isAdmitted()) break;
              const result = await attachAdmittedThreads(backendId, threadIds, signal, isAdmitted, coordinator,
                error => !retryableAttachmentFailure(error));
              for (const threadId of result.attachedThreadIds) current.attempted.add(threadId);
              for (const { threadId, error } of result.failures) {
                if (retryableAttachmentFailure(error)) { deferred = true; continue; }
                current.attempted.add(threadId);
                current.failed.add(threadId);
              }
              if (!result.complete) { deferred = !signal.aborted; break; }
            }
            if (page.length < UNRESOLVED_SUBMISSION_RECOVERY_PAGE_SIZE) break;
            // Detached work still shares the event loop with request handling.
            await new Promise<void>(resolve => setImmediate(resolve));
          }
        } while (current.rerun && !deferred && !signal.aborted && isAdmitted());
      });
      if (!admitted) { current.running = false; return; }
      void admitted.catch(reportBackgroundError(`Backend ${backendId} unresolved submission recovery`))
        .finally(() => {
          current.running = false;
          if (!deferred) { current.retries = 0; return; }
          const delay = UNRESOLVED_SUBMISSION_RECOVERY_RETRY_MILLISECONDS[current.retries];
          if (delay === undefined || drain.isDraining) return;
          current.retries += 1;
          const timer = setTimeout(() => {
            unresolvedSubmissionRetryTimers.delete(timer);
            try { recoverUnresolvedSubmissions(backendId); }
            catch (error) { reportBackgroundError(`Backend ${backendId} unresolved submission recovery`)(error); }
          }, delay);
          timer.unref();
          unresolvedSubmissionRetryTimers.add(timer);
        });
    };
    // A pending action can belong to a provider-originated turn or Pi SDK. Neither an
    // accepted submission nor permission to start an execution owner is needed
    // to inspect its canonical history. A pending read never launches a turn.
    const turnActionPasses = new WeakSet<BackendModuleRuntime>();
    const turnActionRetries = new WeakMap<BackendModuleRuntime, Map<string, TurnActionRetry>>();
    const checkTurnActions = (backendId: string): void => {
      const module = moduleRuntimes.get(backendId);
      pendingActionChecks.delete(backendId);
      if (!unresolvedSubmissionRecoveryReady || !module || drain.isDraining) return;
      if (turnActionPasses.has(module)) { pendingActionChecks.add(backendId); return; }
      const isAdmitted = backendAttachmentAdmission(backendId, module);
      const retries = turnActionRetries.get(module) ?? new Map<string, TurnActionRetry>();
      turnActionRetries.set(module, retries);
      const admitted = discoveryOperations.admit(async signal => {
        const remaining = await recoverTurnActions({
          scope, backendInstanceId: backendId, inventory: inventoryRepository, targets: actorTargets, signal, retries,
          isAdmitted: () => !drain.isDraining && isAdmitted(),
          hasLiveTurn: (threadId, turnId) => actors?.ownsInventoryTurn(scope, threadId, turnId) === true,
          runtimePreventsSettle: id => inventory.hasRuntimeWorkPreventingSettle(scope, id),
          publish: state => inventory.publishCommitted(scope, [state], Date.now()),
          onError: (threadId, error) => reportBackgroundError(`Backend ${backendId}: turn action recovery for ${threadId}`)(error),
        });
        if (remaining && !signal.aborted && isAdmitted()) pendingActionChecks.add(backendId);
      });
      if (admitted) {
        turnActionPasses.add(module);
        void admitted.catch(error => {
          if (!drain.isDraining && moduleRuntimes.get(backendId) === module) pendingActionChecks.add(backendId);
          reportBackgroundError(`Backend ${backendId}: turn action recovery`)(error);
        }).finally(() => turnActionPasses.delete(module));
      }
    };
    const attachProviderRetainedWork = (backendId: string): void => {
      const threadIds = observedBackends.get(backendId)?.retainedThreadIds ?? [];
      const module = moduleRuntimes.get(backendId);
      const isAdmitted = backendAttachmentAdmission(backendId, module);
      if (!module || threadIds.length === 0 || retainedAttachments.has(module) || !runtimes || !isAdmitted()) return;
      const coordinator = runtimes;
      const admitted = discoveryOperations.admit(async signal => {
        if (!isAdmitted()) return;
        const result = await attachAdmittedThreads(backendId, threadIds, signal, isAdmitted, coordinator);
        if (!result.complete && isAdmitted()) remoteBackendObservations.delete(module);
      });
      if (!admitted) return;
      const settled: Promise<void> = admitted.catch(reportBackgroundError(`Backend ${backendId} retained work attachment`))
        .finally(() => { if (retainedAttachments.get(module) === settled) retainedAttachments.delete(module); });
      retainedAttachments.set(module, settled);
    };
    const attachRetainedWork = (backendId: string): void => {
      // An existing module can be readmitted without applying a new module.
      // The timer already owns a pass for each backend with a pending park.
      if (!pendingActionChecks.has(backendId)) checkTurnActions(backendId);
      attachProviderRetainedWork(backendId);
      recoverUnresolvedSubmissions(backendId);
    };
    const confirmedHostPolicy = (environmentId: string) => {
      const owner = environmentRuntimes.get(environmentId)?.sidecarRuntime;
      const observed = owner?.policyStatus();
      const desired = configurationProjection.hostPolicy(scope, environmentId);
      if (!owner || !desired || !observed?.installed || observed.installed.revision !== desired.revision ||
          observed.installed.digest !== desired.digest || owner.conflictsWithDesiredPolicy(observed.incarnation)) return undefined;
      return { desired, observed };
    };
    const captureAdministrativeResource = async (record: ConfigurationRuntimeState, refresh: boolean, refreshProvider = true) => {
      const current = configurationRepository.get(scope);
      const id = record.resourceId;
      const key = `${record.resourceKind}:${id}`;
      const interruptions: string[] = [];
      let runtime: ConfigurationRuntimeState;
      let service: SidecarServiceStatus | undefined;
      let administration: BackendModuleRuntime["administration"];
      let remoteBackendAbsenceConfirmed = false;
      let recoveryAction: "stop" | undefined;
      let backendObservation: Awaited<ReturnType<NonNullable<BackendModuleRuntime["administration"]>["inspect"]>> | undefined;
      if (record.resourceKind === "environment") {
        const definition = current.configuration.executionEnvironments.find(item => item.id === id);
        const owner = environmentRuntimes.get(id)?.sidecarRuntime;
        const hostBackends = current.configuration.backends.filter(backend => current.configuration.targets.some(target =>
          target.backendInstanceId === backend.id && target.executionEnvironmentId === id));
        if (refresh && owner) {
          // Refresh backend-owned native inventory before binding an environment
          // impact token. The independent management status still works when a
          // provider runtime cannot be recovered or speaks an older dialect.
          for (const backend of refreshProvider ? hostBackends : []) {
            try { const control = backendHasRemoteProvider(backend.id) ? await recoverBackendAdministration(backend.id) : moduleRuntimes.get(backend.id)?.administration; if (control) { observedBackends.set(backend.id, await control.inspect()); attachRetainedWork(backend.id); } }
            catch { /* Stable management inventory remains authoritative below. */ }
          }
          try { observedServices.set(id, await owner.inspectService(managementSignal()) ?? null); observationFailures.delete(key); }
          catch (error) { observationFailures.set(key, observationFailure(error)); }
        }
        const recoveryRequired = ownershipRecovery(key, environmentPreparationFailures.get(id));
        const replacementReady = recoveryRequired === "sidecar_service_replacement_ready";
        service = replacementReady ? undefined : observedServices.get(id) ?? undefined;
        const terminalImpact = terminalService.impact(scope, id);
        const blockers = service?.resources.filter(blocksSidecarUpgrade) ?? [];
        const blockedResources = blockers.map(item => {
          const backend = item.kind === "provider" && hostBackends.find(backend => {
            const incarnation = observedBackends.get(backend.id)?.incarnation;
            return incarnation && (item.resourceId === incarnation || item.resourceId === `${backend.kind}:${incarnation}`);
          });
          const label = backend ? `${backend.label} (${item.resourceId})` : item.resourceId;
          return `${item.kind} ${label} (${item.state}): ${item.blockers.join(", ") || "no additional blockers"}`;
        });
        interruptions.push(...blockedResources);
        // Provider-reported work, including conversations nobody has open.
        for (const backend of hostBackends) {
          const activity = describeRuntimeActivity(observedBackends.get(backend.id)?.activity);
          if (activity) interruptions.push(`${backend.label}: ${activity}.`);
        }
        if (terminalImpact.liveCount) interruptions.push(`${terminalImpact.liveCount} live terminal(s) will be interrupted.`);
        if (terminalImpact.unknownCount) interruptions.push(`${terminalImpact.unknownCount} terminal(s) have unconfirmed process state.`);
        const remote = definition !== undefined && definition.kind !== "local";
        const outboundOffline = definition?.kind === "outbound" && !outboundConnections.isConnected(scope, id);
        const revokedOutbound = outboundOffline && hostPairings.getPairing(scope, definition.pairingId).state === "revoked";
        const pausedOutbound = outboundOffline && record.preference === "disconnected";
        const observed = observedServices.has(id);
        const disconnected = record.preference === "disconnected" && observed && !service?.attached && !observationFailures.has(key);
        // A failed impact preview must not resume background polling. Keep the
        // last confirmed Stop across restarts, while surfacing the failed check
        // in applyState and lastError. A live service supersedes older proof.
        const stopped = record.preference === "stopped" && (!service || service.state === "stopped") &&
          ((observed && !observationFailures.has(key)) || (definition?.kind === "ssh" && record.connectionState === "stopped"));
        const policyStatus = owner?.policyStatus();
        const installedPolicy = policyStatus?.installed;
        const desiredPolicy = remote && definition ? configurationProjection.hostPolicy(scope, id) : undefined;
        // Only a successfully identified, quarantined incarnation is eligible for
        // policy recovery. Cached inventory must never override an ownership failure.
        const incarnation = service?.serviceIncarnation ?? policyStatus?.incarnation;
        const quarantined = incarnation && owner?.conflictsWithDesiredPolicy(incarnation);
        const policyConflict = quarantined && service && service.state !== "stopped" && !outboundOffline && !recoveryRequired && !observationFailures.has(key);
        const policyConfirmed = desiredPolicy && installedPolicy?.revision === desiredPolicy.revision && installedPolicy.digest === desiredPolicy.digest &&
          policyStatus?.incarnation === incarnation && !quarantined;
        const prepared = appliedEnvironmentFingerprints.get(id) === environmentRuntimeFingerprint(id) && appliedEnvironmentRevisions.get(id) === record.desiredRevision;
        const applied = definition === undefined
          ? !environmentRuntimes.has(id)
          : remote
            ? prepared && (stopped || (disconnected && !service) || Boolean(policyConfirmed && (record.preference !== "disconnected" || disconnected)))
            : prepared;
        const upgradeState = !remote ? "current" : !service || !owner ? "unknown" : service.artifactSha256 === owner.artifact.artifactSha256 ? "current" : service.runtimeWireVersion === SIDECAR_WIRE_VERSION ? "pending" : "required";
        const attachmentCode = !service?.attached ? attachmentBlocks.get(id) : undefined;
        const upgradeBlock = upgradeState === "pending" && record.preference === "automatic" && blockedResources.length
          ? `Automatic upgrade is waiting for ${blockedResources.slice(0, 2).join(" and ")}. ${blockedResources.length > 2 ? `See ${blockedResources.length - 2} more in the impact preview. ` : ""}Use Upgrade and restart to review the impact.` : null;
        // Disconnect only detaches this controller. An offline connector
        // can still be paused without claiming its service stopped.
        const supportedActions: ConfigurationRuntimeState["supportedActions"] =
          !owner || !definition || revokedOutbound || pausedOutbound ? [] :
          outboundOffline ? ["disconnect"] :
          policyConflict ? ["restart", "stop", "disconnect"] :
          replacementReady ? ["connect", "disconnect", "start"] :
          ["connect", "disconnect", "start", "stop", "restart", "upgrade"];
        runtime = {...record,
          effectiveRevision: applied ? record.desiredRevision : record.effectiveRevision,
          applyState: policyConflict || outboundOffline || observationFailures.has(key) || environmentPreparationFailures.has(id) ? "unavailable" : applied ? "applied" : "pending",
          connectionState: outboundOffline ? "unreachable" : policyConflict ? "policy_conflict" : replacementReady ? "disconnected" : recoveryRequired ? "recovery_required" : stopped ? "stopped" : disconnected ? "disconnected" : observationFailures.has(key) ? "unreachable" : remote ? service?.attached ? "connected" : observed ? "disconnected" : "unknown" : environmentRuntimes.has(id) ? "connected" : "stopped",
          incarnation: service?.serviceIncarnation ?? (remote ? null : environmentRuntimes.has(id) ? `local:${sidecarInstallationId}:${id}` : null),
          softwareVersion: service?.buildId ?? null,
          upgradeState,
          activeResources: Math.max(blockers.length, terminalImpact.liveCount + terminalImpact.unknownCount),
          supportedActions,
          lastError: policyConflict ? "The running service has a conflicting execution policy. Inspect its active work before restarting the service to recover."
            : revokedOutbound ? "The host pairing was revoked. Reapprove the pairing to allow this host to reconnect."
            : pausedOutbound ? "Automatic attachment is paused. When the host connector is online, select Connect to resume."
            : outboundOffline ? "The host connector is offline. Start it on the host or wait for it to reconnect; retained work has not been discarded."
            : recoveryRequired ? sidecarOwnershipRecoveryMessage(recoveryRequired) : observationFailures.has(key) ? "The execution host is unreachable; retained work has not been discarded." : environmentPreparationFailures.has(id) ? "The environment could not apply its configuration. Check its settings and installed sidecar artifacts." : service?.state === "handoff_pending" ? "Final terminal history or operation outcomes must be recovered before this service can stop." : service?.state === "cleanup_unproven" ? "Resource cleanup is unconfirmed; replacement is blocked. Stop the service to retry its cleanup." : attachmentCode && (attachmentCode !== "sidecar_service_upgrade_blocked" || !upgradeBlock) ? attachmentBlockMessage(attachmentCode) : upgradeBlock,
        };
      } else {
        const definition = current.configuration.backends.find(item => item.id === id);
        const owned = moduleRuntimes.get(id);
        const remote = backendHasRemoteProvider(id);
        const serviceIdentity = () => {
          const environmentId = profiles.find(profile => profile.backendInstanceId === id)?.executionEnvironmentId;
          const observed = environmentId ? observedServices.get(environmentId) : undefined;
          return configurationFingerprint(observed ? { incarnation: observed.serviceIncarnation, epoch: observed.controllerEpoch, attached: observed.attached } : null);
        };
        const cached = owned && remote ? remoteBackendObservations.get(owned) : undefined;
        // Local administration reads the current owned runtime without opening
        // it. Keep lazy startup transitions visible without requiring an impact
        // preview; remote inspection remains cached by service identity.
        if (refresh || (!remote && owned?.administration) || (owned && remote && !cached?.refreshing && cached?.serviceIdentity !== serviceIdentity() && !sshStopConfirmed(backendHost(id)))) {
          // A passive poll serves cached data while an explicit lifecycle inspection is in flight.
          const observation = { serviceIdentity: serviceIdentity(), refreshing: refresh };
          // Module preparation knows desired startup settings, not those of a
          // retained remote process. Recover its applied fingerprint once per
          // module/attachment using existing-only administration, never ensure.
          if (owned && remote) remoteBackendObservations.set(owned, observation);
          const isCurrent = () => !owned || !remote ||
            (moduleRuntimes.get(id) === owned && remoteBackendObservations.get(owned) === observation);
          const pending = (async () => {
            try {
              const control = remote ? await recoverBackendAdministration(id, isCurrent) : owned?.administration;
              const inventory = await control?.inspect();
              if (!isCurrent()) return;
              if (refresh) {
                administration = control;
                backendObservation = inventory;
                remoteBackendAbsenceConfirmed = remote && control === undefined;
              }
              if (inventory) { observedBackends.set(id, inventory); attachRetainedWork(id); }
              observationFailures.delete(key);
            } catch (error) {
              if (!isCurrent()) return;
              observationFailures.set(key, observationFailure(error, id));
              if (owned && remote) remoteBackendObservations.delete(owned);
            } finally {
              observation.serviceIdentity = serviceIdentity();
              observation.refreshing = false;
            }
          })();
          // Snapshot reads serve cached carrier evidence. Explicit impact and
          // lifecycle checks await fresh evidence on their host's queue.
          if (refresh || !remote) await pending;
        }
        const loaded = await backendThreads(id);
        if (!refresh) backendObservation = observedBackends.get(id);
        if (backendObservation?.startupEnvironmentFingerprint) {
          appliedStartupEnvironmentFingerprints.set(id, backendObservation.startupEnvironmentFingerprint);
        }
        // Background work outlives a settled turn and still ends with its runtime.
        const active = loaded.filter(item => item.runState !== "idle" || hasOutstandingBackgroundActivity(item.backgroundActivity));
        interruptions.push(...active.map(item => {
          const background = describeBackgroundActivity(item.backgroundActivity);
          return `Thread ${item.threadId}: ${item.runState}${background ? `; ${background}` : ""}`;
        }));
        interruptions.push(...(backendObservation?.blockers ?? []).map(blocker => `Provider resource: ${blocker}`));
        const providerActivity = describeRuntimeActivity(backendObservation?.activity);
        if (providerActivity) interruptions.push(`Provider activity: ${providerActivity}.`);
        const intentionallyAbsent = !definition?.enabled || record.preference !== "automatic";
        const recoveryRequired = ownershipRecovery(key, backendPreparationFailures.get(id));
        const observedFailure = observationFailures.get(key);
        const diagnostic = owned?.runtimeDiagnostic?.() ?? backendDiagnostic(id, backendPreparationFailures.get(id)) ??
          (typeof observedFailure === "object" ? observedFailure : undefined);
        recoveryAction = diagnostic?.recoveryAction;
        const providerHost = remote ? backendHost(id) : undefined;
        const policy = providerHost ? confirmedHostPolicy(providerHost) : undefined;
        const grant = policy?.desired.snapshot.backends.find(backend => backend.id === id);
        const observedLaunch = grant && policy?.observed.readiness.find(item =>
          item.id === `backend:${id}` && item.generation === grant.generation)?.observedLaunchDigest;
        // The current host's process evidence supersedes the existing main module's startup snapshot.
        const launchPending = typeof observedLaunch === "string" ? observedLaunch !== grant?.launchDigest :
          startupEnvironmentPending(id) || (appliedBackendFingerprints.has(id) && appliedBackendFingerprints.get(id) !== backendRuntimeFingerprint(id));
        const applied = intentionallyAbsent ? !owned && (record.preference !== "stopped" || !remote || backendPresence.get(id) === false) : appliedBackendRevisions.get(id) === record.desiredRevision && Boolean(owned) && !launchPending &&
          !diagnostic && !observationFailures.has(key) && (!owned?.administration ||
            (backendObservation ? backendObservation.state !== "unknown" : observedLaunch !== undefined));
        const starting = backendStartups.has(id);
        runtime = {...record,
          effectiveRevision: applied ? record.desiredRevision : record.effectiveRevision,
          applyState: starting ? "pending" : diagnostic || backendPreparationFailures.has(id) || observationFailures.has(key) ? "unavailable" : applied ? "applied" : "pending",
          startupEnvironmentPending: observedLaunch !== null && (Boolean(owned) || Boolean(backendObservation)) && launchPending,
          connectionState: starting ? "reconciling" : recoveryRequired ? "recovery_required" : diagnostic?.connectionState ?? (observationFailures.has(key) ? "unreachable" : record.preference === "disconnected" && !owned ? "disconnected" : !owned ? remote && backendPresence.get(id) !== false ? backendPresence.get(id) === true ? "disconnected" : "unknown" : "stopped" : owned.administration && !backendObservation ? "unknown" : "connected"),
          incarnation: backendObservation?.incarnation ?? (remote ? null : backendIncarnations.get(id) ?? null),
          softwareVersion: null,
          upgradeState: "current",
          activeResources: Math.max(active.length, backendObservation?.state === "active" || backendObservation?.state === "unknown" ? 1 : 0),
          supportedActions: backendLifecycleActions(definition, remote),
          lastError: starting ? null : recoveryRequired ? sidecarOwnershipRecoveryMessage(recoveryRequired) : diagnostic?.message ?? (backendPreparationFailures.has(id) ? "This backend could not apply its configuration. Check its settings and execution environment." : observationFailures.has(key) ? "Provider state is unavailable; active work and retained outcomes may still exist." : null),
        };
        if (definition?.kind === "antigravity" && !definition.enabled && !remote) {
          const hostId = backendHost(id);
          if (hostId && current.configuration.executionEnvironments.some(host => host.id === hostId && host.kind === "local") &&
              configurationRepository.unresolvedAntigravityCandidates(scope, hostId).includes(id)) {
            const host = inventoryRepository.getEnvironment(scope, hostId);
            const idle = !owned && !starting && !active.length && !backendObservation && !observedFailure &&
              !runtimeModules.failures.has(id) && !backendPreparationFailures.has(id);
            runtime = {
              ...runtime, connectionState: "unknown", applyState: "pending", effectiveRevision: null,
              supportedActions: idle ? ["confirm_retirement"] : runtime.supportedActions.filter(action => action === "stop"),
              lastError: idle ? "Verify this previous local Antigravity runtime is retired, then confirm its retirement."
                : "Resolve current backend work or uncertain cleanup before confirming local retirement.",
            };
            if (idle) interruptions.push(`Confirm that all previous native processes for backend ${definition.label} (${id}) on ${host.label} (${hostId}) have been stopped.`);
          }
        }
      }
      return {runtime, service, backendObservation, administration, remoteBackendAbsenceConfirmed, recoveryAction, interruptions: interruptions.length > 128 ? [...interruptions.slice(0, 127), `${interruptions.length - 127} additional affected resources.`] : interruptions,
        fence: configurationFingerprint({resourceKind: record.resourceKind, id, incarnation: runtime.incarnation, policyConflict: runtime.connectionState === "policy_conflict",
          service: service ? {epoch: service.controllerEpoch, state: service.state, resources: service.resourcesFingerprint, configuration: service.desiredConfiguration} : null,
          backend: backendObservation?.revision ?? null, localRetirement: runtime.supportedActions.includes("confirm_retirement"),
          loaded: record.resourceKind === "backend" ? await backendThreads(id) : null}),
      };
    };
    const withdrawEnvironmentRuntime = async (id: string): Promise<void> => {
      viewedImageCapture.cancelEnvironment(scope, id);
      images.cancelEnvironment(scope, id);
      const current = environmentRuntimes.get(id);
      if (!current) return;
      await terminalService.detachEnvironment(scope, id);
      await current.close();
      environmentRuntimes.delete(id);
      execution!.remove(scope, id);
      workspaceFileRouter.remove(scope, id);
      executionAttachmentStager.remove(scope, id);
      executionEnvironments.delete(id); environmentChannels.delete(id); workspaceFileProviders.delete(id);
      attachmentStagers.delete(id); terminalProviders.delete(id); environmentOperations.delete(id);
      agentToolSidecarRuntimes.delete(id); agentToolCli.delete(id);
      for (const backendId of current.workspaceIsolations.keys()) workspaceIsolations.delete(backendId);
      for (const backendId of current.networkProfiles.keys()) advertisedWorkspaceIsolationNetworkProfiles.delete(backendId);
      appliedEnvironmentRevisions.delete(id); appliedEnvironmentFingerprints.delete(id);
    };
    const reconciliationFingerprint = () => configurationFingerprint({
      configurationRevision: desiredConfiguration.revision,
      environments: [...appliedEnvironmentRevisions],
      backends: [...appliedBackendRevisions],
      environmentFailures: [...environmentPreparationFailures.keys()],
      backendFailures: [...backendPreparationFailures.keys()],
      backendStartups: [...backendStartups].map(([id, attempt]) => [id, attempt.fingerprint, attempt.cancelled]),
    });
    const refreshBackendContributions = (): boolean => {
      backendAdvisoryEnvironments.clear();
      for (const [id] of moduleRuntimes) {
        const profile = profiles.find(profile => profile.enabled && profile.backendInstanceId === id);
        if (profile) {
          const record = inventoryRepository.getEnvironment(scope, profile.executionEnvironmentId);
          backendAdvisoryEnvironments.set(id, { id: record.id, kind: record.kind, label: record.label });
        }
      }
      executionTargets.invalidateHealth(); discoveryServices = createDiscoveryServices();
      accountUsages.replaceRuntimes(scope, moduleRuntimes);
      return installationAdvisories.replaceRuntimes(scope, moduleRuntimes);
    };
    const replaceEnvironmentIfIdle = async (id: string, definition: ConfigurationEnvironment | undefined): Promise<void> => {
      try {
        const record = configurationRepository.runtime(scope, "environment", id);
        const removedRevokedHost = !definition && hostPairings.pairingForEnvironment(scope, id)?.state === "revoked";
        // Removal already passed the main-side resource guards. A revoked
        // host cannot supply another remote observation; withdraw only its
        // local attachment, without claiming the daemon has stopped.
        if (!removedRevokedHost) {
          const evidence = await captureAdministrativeResource(record, true);
          if (evidence.runtime.activeResources > 0 || evidence.service?.resources.some(item => item.blockers.length > 0) || observationFailures.has(`environment:${id}`)) return;
        }
        const boundBackends = [...new Set([...moduleRuntimes.keys(), ...backendStartups.keys()])].filter(backendId =>
          profiles.some(profile => profile.backendInstanceId === backendId && profile.executionEnvironmentId === id) ||
          backendStartups.get(backendId)?.environmentId === id);
        // Check every main-side actor before withdrawing any sibling runtime.
        const loaded = await Promise.all(boundBackends.map(backendThreads));
        if (loaded.some(threads => threads.some(thread => thread.runState !== "idle"))) {
          environmentPreparationFailures.delete(id);
          return;
        }
        for (const backendId of boundBackends) {
          cancelBackendStartup(backendId);
          await runtimeModules.remove(backendId, retireBackendRuntime);
          backendStartups.delete(backendId);
          appliedBackendFingerprints.delete(backendId); appliedBackendRevisions.delete(backendId);
        }
        await withdrawEnvironmentRuntime(id);
        if (definition) {
          const runtime = await createEnvironmentRuntime(id);
          publishEnvironmentRuntime(runtime);
          execution!.set(scope, id, runtime.provider);
          workspaceFileRouter.set(scope, id, runtime.workspaceFiles);
          executionAttachmentStager.set(scope, id, runtime.attachments);
          agentToolCli.set(id, definition.kind === "local" ? localAgentToolCli : runtime.agentToolCliRuntime ? managedSshAgentToolCliAvailability({scope, executionEnvironmentId: id, runtime: runtime.agentToolCliRuntime}) : {availability: "unavailable", reason: "remote_environment"});
        }
      } catch (error) {
        if (error instanceof ThreadRuntimeNotIdleError) environmentPreparationFailures.delete(id);
        else environmentPreparationFailures.set(id, error);
      }
    };
    const synchronizeHostPolicy = async (id: string, signal: AbortSignal, force = false): Promise<void> => {
      const owner = environmentRuntimes.get(id)?.sidecarRuntime;
      if (!owner || configurationRepository.runtime(scope, "environment", id).preference !== "automatic") return;
      if (force) await owner.retryPolicy(signal);
      else await owner.synchronizePolicy(signal);
      const policy = confirmedHostPolicy(id);
      if (!policy) return;
      const { desired, observed } = policy;
      const readiness = new Map(observed.readiness.map(item => [item.id, item]));
      const launches = new Map<string, string | null>();
      for (const grant of desired.snapshot.backends) {
        const subject = readiness.get(`backend:${grant.id}`);
        if (subject?.generation !== grant.generation || subject.observedLaunchDigest === undefined) continue;
        launches.set(grant.id, subject.observedLaunchDigest);
        const runtime = moduleRuntimes.get(grant.id);
        if (!runtime || subject.observedLaunchDigest !== grant.launchDigest) continue;
        const incarnation = backendSidecarBindings.get(runtime)?.serviceIncarnation;
        if (incarnation && incarnation !== observed.incarnation) continue;
        const fingerprint = backendRuntimeFingerprint(grant.id);
        const startupFingerprint = startupEnvironmentFingerprint(grant.id);
        if (appliedBackendFingerprints.get(grant.id) === fingerprint && appliedStartupEnvironmentFingerprints.get(grant.id) === startupFingerprint) continue;
        // Both the cached inventory and any unfinished inspection belong to the previous launch.
        appliedBackendFingerprints.set(grant.id, fingerprint);
        appliedStartupEnvironmentFingerprints.set(grant.id, startupFingerprint);
        observedBackends.delete(grant.id);
        remoteBackendObservations.delete(runtime);
      }
      configurationRepository.observeHostPolicy(scope, id, desired,
        new Map(observed.readiness.map(item => [item.id, item.state])),
        {incarnation: observed.incarnation, epoch: observed.controllerEpoch, launchDigests: launches});
    };
    // A policy-changing save wakes a detached automatic host once. Display-only
    // saves and readiness notifications do not request a fresh attachment.
    const savedPolicyDeliveries = new Set<string>();
    const reconcileHost = async (environmentId: string): Promise<void> => {
      const before = reconciliationFingerprint();
      const previousEnvironments = new Map(environmentRuntimes);
      const previousBackends = new Map(moduleRuntimes);
      const id = environmentId;
      if (desiredConfiguration.configuration.executionEnvironments.some(host => host.id === id) || environmentRuntimes.has(id)) {
        const definition = desiredConfiguration.configuration.executionEnvironments.find(item => item.id === id);
        if (!definition || appliedEnvironmentFingerprints.get(id) !== environmentRuntimeFingerprint(id)) {
          await replaceEnvironmentIfIdle(id, definition);
        }
        if (definition && appliedEnvironmentFingerprints.get(id) === environmentRuntimeFingerprint(id)) {
          appliedEnvironmentRevisions.set(id, configurationRepository.runtime(scope, "environment", id).desiredRevision);
          await synchronizeHostPolicy(id, maintenanceSignal(), savedPolicyDeliveries.delete(id))
            .catch(reportBackgroundError(`Execution host ${id} policy delivery`));
        }
      }
      for (const id of new Set([...moduleRuntimes.keys(), ...backendStartups.keys(), ...desiredConfiguration.configuration.backends.map(item => item.id)])) {
        if ((backendHost(id) ?? `backend:${id}`) !== environmentId) continue;
        const definition = desiredConfiguration.configuration.backends.find(item => item.id === id);
        const record = configurationRepository.runtime(scope, "backend", id);
        if (!definition?.enabled || record.preference !== "automatic") {
          if (!moduleRuntimes.has(id) && !backendStartups.has(id) && !runtimeModules.failures.has(id)) continue;
          cancelBackendStartup(id);
          try { await runtimeModules.remove(id, retireBackendRuntime); backendStartups.delete(id); appliedBackendFingerprints.delete(id); appliedBackendRevisions.delete(id); }
          catch (error) {
            if (error instanceof ThreadRuntimeNotIdleError) clearBackendPreparationFailure(id);
            else backendPreparationFailures.set(id, error);
          }
          continue;
        }
        // An environment-only edit also advances the desired backend revision.
        // Keep its old effective revision until every bound environment applies.
        if (profiles.some(profile => profile.enabled && profile.backendInstanceId === id &&
          appliedEnvironmentFingerprints.get(profile.executionEnvironmentId) !== environmentRuntimeFingerprint(profile.executionEnvironmentId))) continue;
        const fingerprint = backendRuntimeFingerprint(id);
        const existing = moduleRuntimes.get(id);
        const boundService = existing && backendSidecarBindings.get(existing)?.serviceIncarnation;
        const observedService = observedServices.get(environmentId);
        const replacedService = backendHasRemoteProvider(id) && boundService !== undefined &&
          observedService?.state === "ready" && observedService.configurationState === "applied" &&
          observedService.serviceIncarnation !== boundService;
        if (!replacedService && fingerprint === appliedBackendFingerprints.get(id)) { appliedBackendRevisions.set(id, record.desiredRevision); continue; }
        // A startup edit is desired state only. Saving must never restart a
        // running process, even when it currently has no active thread.
        if (existing && !replacedService && await existing.startupEnvironmentState?.() !== "not_started") continue;
        if (existing) {
          const observed = await captureAdministrativeResource(record, Boolean(existing.administration));
          if (observed.backendObservation?.blockers.length || observationFailures.has(`backend:${id}`)) continue;
          // The successor retired every process of the replaced service. A
          // thread that replacement left disconnected is not active work when
          // its handle can release locally and nothing remains unresolved.
          if (replacedService
            ? observed.backendObservation?.state === "active" || observed.backendObservation?.state === "unknown" ||
              runtimes!.providerReplacementBlockers(scope, backendThreadIds(id)).length > 0
            : observed.runtime.activeResources > 0) continue;
        }
        await applyBackendRuntime(id, false, replacedService ? retireReplacedBackendRuntime : retireBackendRuntime);
      }
      backendAdvisoryEnvironments.clear();
      for (const [id] of moduleRuntimes) {
        const profile = profiles.find(profile => profile.enabled && profile.backendInstanceId === id);
        if (profile) {
          const record = inventoryRepository.getEnvironment(scope, profile.executionEnvironmentId);
          backendAdvisoryEnvironments.set(id, {id: record.id, kind: record.kind, label: record.label});
        }
      }
      const runtimesChanged = previousEnvironments.size !== environmentRuntimes.size ||
        [...environmentRuntimes].some(([id, runtime]) => previousEnvironments.get(id) !== runtime) ||
        previousBackends.size !== moduleRuntimes.size ||
        [...moduleRuntimes].some(([id, runtime]) => previousBackends.get(id) !== runtime);
      const changed = runtimesChanged || before !== reconciliationFingerprint();
      if (changed) {
        executionTargets.invalidateHealth();
        discoveryServices = createDiscoveryServices();
      }
      // Replacing advisory sources publishes through their existing subscriber.
      const advisoryRuntimesChanged = installationAdvisories.replaceRuntimes(scope, moduleRuntimes);
      accountUsages.replaceRuntimes(scope, moduleRuntimes);
      if (changed && !advisoryRuntimesChanged) await activeApplicationSnapshots.publishAuthoritativeReplacement(scope);
    };
    const pendingHosts = new Set<string>();
    const dirtyHosts = new Set<string>();
    const scheduleHostReconciliation = (id: string): void => {
      dirtyHosts.add(id);
      if (pendingHosts.has(id) || managementAbort.signal.aborted) return;
      pendingHosts.add(id);
      void hostQueue.run([id], async () => {
        dirtyHosts.delete(id);
        if (!sshStopConfirmed(id)) await reconcileHost(id);
      }).catch(reportBackgroundError(`Execution host ${id} settings`)).finally(() => {
        pendingHosts.delete(id);
        if (dirtyHosts.has(id)) scheduleHostReconciliation(id);
      });
    };
    onHostPolicyChange = id => {
      if (managementAbort.signal.aborted) return;
      executionTargets.invalidateHealth();
      scheduleHostReconciliation(id);
      void activeApplicationSnapshots.publishAuthoritativeReplacement(scope).catch(reportBackgroundError("Execution host policy publication"));
    };
    const refreshWebSearch = async (): Promise<void> => {
      if (configurationFingerprint(webSearchConfiguration ?? null) !== configurationFingerprint(backendConfigurationFile.webSearch ?? null)) {
        webSearchConfiguration = backendConfigurationFile.webSearch;
        const selectedConfiguration = webSearchConfiguration;
        const provider = new CodexCliWebSearchProvider({
          workDirectory: path.join(config.stateDirectory, "web-search", "workspace"),
          ...(webSearchConfiguration?.codexHome ? {codexHome: webSearchConfiguration.codexHome} : {}), environment,
        });
        const availability = webSearchConfiguration ? await provider.checkAvailability() : {available: false, reason: "Web search is not configured."};
        if (webSearchConfiguration !== selectedConfiguration) return;
        webSearch.reconfigure(provider, availability);
        agentToolRuntimeAvailability.set("research.web_search", availability);
      }
    };
    const policyRevisions = new Map(desiredConfiguration.configuration.executionEnvironments
      .filter(host => host.kind !== "local")
      .map(host => [host.id, configurationProjection.hostPolicy(scope, host.id)?.revision] as const));
    let publishedConfigurationRevision = desiredConfiguration.revision;
    const scheduleLiveConfiguration = (snapshot = configurationRepository.get(scope), force = false): void => {
      const previous = desiredConfiguration;
      if (snapshot.revision < previous.revision || (!force && snapshot.revision === publishedConfigurationRevision)) return;
      desiredConfiguration = snapshot;
      backendConfigurationFile = resolveDatabaseBackendConfiguration(desiredConfiguration.configuration, compiledBackendModuleCatalog);
      profiles = configuredProfiles();
      // Publish main-side withdrawals and new target metadata before any
      // remote wait. Newly granted targets still require the host's generation.
      for (const id of moduleRuntimes.keys()) {
        runtimeModules.updateConnections(id, profiles.filter(profile => profile.backendInstanceId === id),
          desiredConfiguration.configuration.targets.filter(target => target.backendInstanceId === id));
      }
      for (const [id, attempt] of backendStartups) if (!backendStartupIsCurrent(id, attempt)) cancelBackendStartup(id);
      executionTargets.setDefaultTargetTemplateId(backendConfigurationFile.defaultTargetId);
      executionTargets.invalidateHealth();
      discoveryServices = createDiscoveryServices();
      void refreshWebSearch().catch(reportBackgroundError("Web search configuration"));
      const touched = new Set<string>();
      for (const host of previous.configuration.executionEnvironments) {
        if (!desiredConfiguration.configuration.executionEnvironments.some(current => current.id === host.id)) touched.add(host.id);
      }
      for (const record of desiredConfiguration.runtimes) {
        if (force || record.desiredRevision > publishedConfigurationRevision) touched.add(resourceHost(record));
      }
      for (const id of touched) {
        const definition = snapshot.configuration.executionEnvironments.find(host => host.id === id);
        if (definition && definition.kind !== "local") {
          const revision = configurationProjection.hostPolicy(scope, id)?.revision;
          if (revision !== undefined && revision !== policyRevisions.get(id)) savedPolicyDeliveries.add(id);
          policyRevisions.set(id, revision);
        } else {
          policyRevisions.delete(id);
          savedPolicyDeliveries.delete(id);
        }
        scheduleHostReconciliation(id);
      }
      if (previous.revision !== desiredConfiguration.revision && !drain.isDraining) {
        void activeApplicationSnapshots.publishAuthoritativeReplacement(scope).catch(reportBackgroundError("Execution settings publication"));
      }
      publishedConfigurationRevision = snapshot.revision;
    };
    const detachBackend = async (id: string, effect?: () => Promise<void>): Promise<void> => {
      cancelBackendStartup(id);
      const rows = database!.prepare(`SELECT id FROM application_threads WHERE tenant_id = ? AND owner_principal_id = ? AND backend_instance_id = ? ORDER BY id`)
        .all(scope.tenantId, scope.principalId, id) as {id: string}[];
      const previews = await Promise.all(rows.map(async row => ({id: row.id, evidence: await runtimes!.captureLoadedRuntime(scope, row.id)})));
      const retirement: BackendRuntimeRetirementAuthority = {
        async run<Result>(_runtime: BackendModuleRuntime, change: () => Promise<Result>): Promise<Result> {
          const admission = registry.suspend(scope, id);
          executionTargets.invalidateHealth();
          try {
            await admission.drained;
            let operation = async () => { await effect?.(); return change(); };
            for (const preview of previews.reverse()) {
              viewedImageCapture.cancelThread(scope, preview.id);
              images.cancelThread(scope, preview.id);
              const next = operation;
              operation = () => runtimes!.runWithRuntimeDetached(scope, preview.id, preview.evidence, next);
            }
            return await operation();
          } finally { admission.release(); executionTargets.invalidateHealth(); }
        },
      };
      if (moduleRuntimes.has(id) || backendStartups.has(id) || runtimeModules.failures.has(id)) await runtimeModules.remove(id, retirement);
      else await effect?.();
      backendStartups.delete(id); clearBackendPreparationFailure(id); backendStartupBackoff.delete(id);
      appliedBackendFingerprints.delete(id); appliedBackendRevisions.delete(id); backendIncarnations.delete(id); observedBackends.delete(id);
    };
    class BackendStopCleanupError extends AggregateError {
      constructor(readonly commandError: unknown, failures: readonly unknown[]) {
        super([commandError, ...failures], "Backend command and runtime cleanup failed.");
      }
    }
    // Explicit Stop fences every selected backend before closing actors. Remote
    // shutdown completes before handle detachment, so an outstanding provider
    // call cannot make its own shutdown wait forever for a borrowed connection.
    const stopBackends = async (ids: readonly string[], effect: () => Promise<{
      environmentId: string; status: SidecarServiceStatus | undefined;
    } | void>): Promise<SidecarServiceStatus | undefined> => {
      const selected = [...new Set(ids)];
      if (!selected.length) return (await effect())?.status;
      for (const id of selected) cancelBackendStartup(id);
      // Cancel independent reads before actor shutdown or a remote Stop can
      // yield; a later transport close must not leave its poll timer running.
      for (const id of selected) moduleRuntimes.get(id)?.accountUsage.close();
      const admissions = selected.map(id => registry.suspend(scope, id));
      executionTargets.invalidateHealth();
      try {
        const groups = selected.map(id => {
          const runtime = moduleRuntimes.get(id);
          return {id, threadIds: backendThreadIds(id), runtime, environmentId: runtimeModules.executionEnvironmentId(id),
            incarnation: runtime?.boundServiceIncarnation};
        });
        for (const {threadIds} of groups) for (const threadId of threadIds) {
          viewedImageCapture.cancelThread(scope, threadId); images.cancelThread(scope, threadId);
        }
        // Run the command once after every backend has fenced its actors. Keep
        // separate maintenance promises so one unproved close cannot poison
        // unrelated threads or prevent retirement of a stopped sibling module.
        let remaining = groups.length;
        let begin!: () => void;
        let cancel!: (reason: unknown) => void;
        const ready = new Promise<void>((resolve, reject) => { begin = resolve; cancel = reject; });
        let effectSucceeded = false;
        const command = ready.then(async () => {
          let confirmed: Awaited<ReturnType<typeof effect>> = undefined;
          try {
            confirmed = await effect();
            effectSucceeded = true;
            return confirmed?.status;
          } finally {
            // Actor cleanup also runs after a rejected host command. Retire
            // provider connections first so it cannot emit late responses on
            // an external server which the command deliberately left running.
            // A fresh absence or successor proves the pinned service gone.
            // Only attest the exact binding fenced before this command.
            const results = await Promise.allSettled(groups.map(async group => {
              const runtime = moduleRuntimes.get(group.id);
              const retired = confirmed && confirmed.environmentId === group.environmentId &&
                runtime === group.runtime && confirmed.status?.serviceIncarnation !== group.incarnation;
              await runtime?.stopBeforeConversationCleanup?.(retired ? group.incarnation : undefined);
            }));
            const failures = results.flatMap((result, index) => {
              if (result.status !== "rejected") return [];
              reportBackgroundError(`Backend ${selected[index]} connection retirement`)(result.reason);
              return [result.reason];
            });
            if (effectSucceeded && failures.length) throw new AggregateError(failures, "Backend connection retirement failed");
          }
        });
        const retirements = groups.map(({id, threadIds}, index) =>
          runtimes!.runWithRuntimesStopped(scope, threadIds, async () => {
            if (--remaining === 0) begin();
            await command;
          }, async () => {
            await admissions[index]!.drained;
            await runtimeModules.remove(id, {run: (_runtime, change) => change()});
            backendStartups.delete(id); clearBackendPreparationFailure(id);
            appliedBackendFingerprints.delete(id); appliedBackendRevisions.delete(id);
            // A rejected remote command still retires the now-closed local
            // module, but does not prove the provider host stopped.
            if (effectSucceeded) {
              backendStartupBackoff.delete(id);
              backendIncarnations.delete(id); observedBackends.delete(id); backendPresence.set(id, false);
            }
          }).catch(error => {
            // Shutdown can reject a fence before it joins the command.
            cancel(error);
            throw error;
          }));
        const [result, ...settled] = await Promise.allSettled([command, ...retirements] as const);
        const failures = settled.flatMap(outcome => outcome.status === "rejected" &&
          (result.status === "fulfilled" || outcome.reason !== result.reason) ? [outcome.reason] : []);
        if (result.status === "rejected" && failures.length) throw new BackendStopCleanupError(result.reason, failures);
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, "Backend runtime cleanup failed.");
        if (result.status === "rejected") throw result.reason;
        return result.value;
      } finally { for (const admission of admissions) admission.release(); executionTargets.invalidateHealth(); }
    };
    const environmentBackendIds = (environmentId: string): string[] => [...new Set(
      configurationRepository.get(scope).configuration.targets.filter(target => target.executionEnvironmentId === environmentId)
        .map(target => target.backendInstanceId))];
    const recoverLifecycleReceipt: NonNullable<ConfigurationRuntimeAdapter["recoverLifecycle"]> = async (candidate, input) => {
      assertManagementScope(candidate);
      const {request, result} = input;
      if (request.resourceKind === "backend") {
        if (!backendHasRemoteProvider(request.resourceId) || !["stop", "restart"].includes(request.action)) return undefined;
        try {
          const administration = await recoverBackendAdministration(request.resourceId);
          const observation = administration ? await administration.inspect() : undefined;
          if (request.action === "stop" ? observation !== undefined : !observation || observation.incarnation === request.expectedIncarnation || observation.state === "unknown") return undefined;
          if (observation) observedBackends.set(request.resourceId, observation);
          const runtime = (await captureAdministrativeResource(result.runtime, false)).runtime;
          return {...result, state: "applied", runtime: {...runtime, effectiveRevision: result.runtime.desiredRevision,
            applyState: "applied", lastError: null, ...(!observation ? {connectionState: "stopped", incarnation: null, activeResources: 0} : {})}};
        } catch { return undefined; }
      }
      const owner = environmentRuntimes.get(request.resourceId)?.sidecarRuntime;
      if (!owner) return undefined;
      const settledRuntime = async () => {
        if (request.action === "disconnect" || request.action === "stop") await reportHostDetached(request.resourceId);
        const runtime = (await captureAdministrativeResource(result.runtime, false)).runtime;
        return {...runtime, effectiveRevision: result.runtime.desiredRevision, applyState: "applied" as const, lastError: null};
      };
      if (!["stop", "restart", "upgrade"].includes(request.action)) {
        // Connect, start and disconnect leave no remote receipt; the current
        // attachment state is their entire outcome.
        try {
          const service = await owner.inspectService(managementSignal());
          observedServices.set(request.resourceId, service ?? null);
          observationFailures.delete(`environment:${request.resourceId}`);
          const attached = Boolean(service?.attached);
          if (request.action === "disconnect" ? attached : !attached) {
            const runtime = (await captureAdministrativeResource(result.runtime, false)).runtime;
            return {...result, state: "unavailable", runtime: {...runtime, lastError: runtime.lastError ?? "The connection command did not complete. Select the action again."}};
          }
          return {...result, state: "applied", runtime: await settledRuntime()};
        } catch { return undefined; }
      }
      try {
        let receipt = await owner.inspectServiceReceipt(request.mutationId, managementSignal());
        if (!receipt) {
          // The command was never admitted remotely. An unchanged confirmed
          // service proves nothing happened; a reached end state settles it.
          const service = await owner.inspectService(managementSignal());
          observedServices.set(request.resourceId, service ?? null);
          observationFailures.delete(`environment:${request.resourceId}`);
          if (request.action === "stop" ? !service || service.state === "stopped" : service && service.serviceIncarnation !== request.expectedIncarnation &&
            service.state === "ready" && service.configurationState === "applied" && service.artifactSha256 === owner.artifact.artifactSha256) {
            return {...result, state: "applied", runtime: {...await settledRuntime(), ...(request.action === "stop" && !service ? {connectionState: "stopped", incarnation: null, activeResources: 0} : {})}};
          }
          if (!service || service.serviceIncarnation !== request.expectedIncarnation || service.state !== "ready") return undefined;
          // Request bytes may still be in flight for a short while after the
          // acknowledgement was lost, and the service admits them whenever
          // they land. After repeated null observations the mutation id is
          // withdrawn remotely: a late arrival is then refused, so "nothing
          // changed" is truthful. An admission that raced ahead is returned
          // instead and settles like any other receipt.
          const firstSeen = unadmittedSince.get(request.mutationId) ?? Date.now();
          unadmittedSince.set(request.mutationId, firstSeen);
          if (Date.now() - firstSeen < 60_000) return undefined;
          receipt = await owner.withdrawServiceReceipt(request.mutationId, service.serviceIncarnation, managementSignal());
          unadmittedSince.delete(request.mutationId);
          if (!receipt) return undefined;
        }
        if (receipt.serviceIncarnation !== request.expectedIncarnation) return undefined;
        // A definite refusal finishes this command even if a later status
        // probe fails. Handoff requires a fresh action after result recovery;
        // the old mutation will never resume merely by polling its receipt.
        if (receipt.state === "withdrawn" || receipt.state === "failed" || receipt.state === "handoff_pending") return {...result, state: "rejected", runtime: {
          ...(receipt.state === "withdrawn" ? (await captureAdministrativeResource(result.runtime, false)).runtime : result.runtime),
          lastError: receipt.state === "withdrawn"
            ? `The ${request.action} command never reached the sidecar; nothing changed. Select the action again.`
            : receipt.state === "handoff_pending"
            ? "The sidecar requires final history or operation outcomes to be recovered before stopping. Recover retained work, then retry the lifecycle action."
            : receipt.code === "sidecar_management_requester_gone"
            ? `The connection was lost before the sidecar acted on the ${request.action} command; nothing changed. Select the action again.`
            : `The sidecar rejected the ${request.action} operation (${receipt.code ?? "sidecar_management_failed"}). Inspect its current state before retrying.`}};
        const service = await owner.inspectService(managementSignal());
        observedServices.set(request.resourceId, service ?? null);
        observationFailures.delete(`environment:${request.resourceId}`);
        const runtime = (await captureAdministrativeResource(result.runtime, false)).runtime;
        if (receipt.state !== "completed") return undefined;
        if (request.action !== "stop" && (!service || service.serviceIncarnation === request.expectedIncarnation || service.state !== "ready" || service.configurationState !== "applied" || service.artifactSha256 !== owner.artifact.artifactSha256)) return undefined;
        if (request.action === "stop" && (!service || service.state === "stopped")) await reportHostDetached(request.resourceId);
        return {...result, state: "applied", runtime: {...runtime,
          effectiveRevision: result.runtime.desiredRevision, applyState: "applied", lastError: null,
          ...(request.action === "stop" && !service ? {connectionState: "stopped", incarnation: null, activeResources: 0} : {}),
        }};
      } catch { return undefined; }
    };
    const configurationRuntime: ConfigurationRuntimeAdapter = {
      recoverLifecycle(candidate, input) { return hostQueue.run([resourceHost(input.request)], () => recoverLifecycleReceipt(candidate, input)); },
      async observe(candidate, snapshot) {
        assertManagementScope(candidate);
        return Promise.all(snapshot.runtimes.map(async record => (await captureAdministrativeResource(record, false)).runtime));
      },
      async reconcile(candidate) { assertManagementScope(candidate); outboundConnections.refresh(candidate); scheduleLiveConfiguration(); },
      async commitConfiguration(candidate, previous, next, commit) {
        assertManagementScope(candidate);
        const nextTargets = new Set(next.targets.map(target => target.id));
        const nextHosts = new Set(next.executionEnvironments.map(host => host.id));
        const droppedHosts = previous.configuration.executionEnvironments.filter(host => !nextHosts.has(host.id)).map(host => host.id);
        for (const target of previous.configuration.targets) if (!nextTargets.has(target.id)) droppedHosts.push(target.executionEnvironmentId);
        const previousOwners = antigravityOwners(previous.configuration);
        const ownershipChecks = new Map<string, string[]>();
        for (const [hostId, [desired]] of antigravityOwners(next)) {
          if (!desired || previousOwners.get(hostId)?.includes(desired) || next.executionEnvironments.find(host => host.id === hostId)?.kind === "local") continue;
          const known = configurationRepository.retainedAntigravityOwner(scope, hostId);
          const candidates = known ? (known === desired ? [] : [known]) : configurationRepository.unresolvedAntigravityCandidates(scope, hostId);
          if (candidates.length) ownershipChecks.set(hostId, candidates);
        }
        const guardedCommit = () => commitWithConfigurationRemovalGuard({
          previous: previous.configuration, next,
          commit() {
            const snapshot = commit();
            // Publish durable admission changes before releasing deletion fences
            // or yielding to another operation on this principal.
            try { scheduleLiveConfiguration(snapshot); }
            catch (error) { reportBackgroundError("Publishing committed execution settings")(error); }
            return snapshot;
          },
          async withBackendStopped(id, callback) {
            const admission = registry.suspend(scope, id);
            try {
              await admission.drained;
              if (backendStartups.has(id) || runtimeModules.failures.get(id)?.cleanupPending) {
                cancelBackendStartup(id);
                await runtimeModules.remove(id, retireBackendRuntime);
                backendStartups.delete(id); clearBackendPreparationFailure(id);
              }
              if (moduleRuntimes.has(id) || (await backendThreads(id)).length > 0) throw new DomainError("conflict", "Stop the backend and recover retained outcomes before removing its definition or target.");
              if (backendHasRemoteProvider(id) && await recoverBackendAdministration(id)) throw new DomainError("conflict", "The remote backend still owns resources. Stop it and recover retained outcomes before removal.");
              const hostId = backendHost(id);
              const legacyCandidate = hostId && configurationRepository.unresolvedAntigravityCandidates(scope, hostId).includes(id);
              const losesBinding = !next.targets.some(target => target.backendInstanceId === id && target.executionEnvironmentId === hostId);
              if (hostId && losesBinding && (legacyCandidate || configurationRepository.retainedAntigravityOwner(scope, hostId) === id)) {
                if (inventoryRepository.getEnvironment(scope, hostId).kind === "local") {
                  throw new DomainError("conflict", "Confirm retirement of the prior local Antigravity backend before removing its definition or target.");
                }
                await inspectAntigravityOwners(hostId, [id]);
              }
              if (hostId && losesBinding && configurationRepository.retainedAntigravityOwner(scope, hostId) === id) {
                throw new DomainError("conflict", "Stop the retained Antigravity owner before removing its definition or target.");
              }
              const value = await callback();
              backendStartupBackoff.delete(id);
              return value;
            } catch (error) {
              if (error instanceof DomainError) throw error;
              throw new DomainError("conflict", "Backend shutdown could not be confirmed. Keep its definition until the execution host is reachable and retained work is recovered.");
            } finally { admission.release(); }
          },
          async withEnvironmentStopped(id, callback) {
            try {
              return await terminalService.runWithEnvironmentRetired(scope, id, async () => {
                // Attempts retain their original environment even if a target
                // moves in the candidate document. Drain that ownership before
                // deleting the host authority needed to administer failures.
                const retainedBackends = new Set([...backendStartups.keys(), ...runtimeModules.failures.keys()]);
                for (const backendId of retainedBackends) {
                  if (runtimeModules.executionEnvironmentId(backendId) !== id) continue;
                  cancelBackendStartup(backendId);
                  await runtimeModules.remove(backendId, retireBackendRuntime);
                  backendStartups.delete(backendId); clearBackendPreparationFailure(backendId);
                }
                const owner = environmentRuntimes.get(id)?.sidecarRuntime;
                const definition = previous.configuration.executionEnvironments.find(item => item.id === id);
                const revokedOutbound = definition?.kind === "outbound" && hostPairings.getPairing(scope, definition.pairingId).state === "revoked";
                // Revocation has already removed remote authority. Removing
                // the desired definition retains history and is not a remote
                // cleanup claim; existing main-side resource guards still run.
                if (definition && definition.kind !== "local" && !revokedOutbound) {
                  if (!owner) throw new DomainError("conflict", "Execution host shutdown cannot be confirmed. Restore its runtime configuration before removal.");
                  const service = await owner.inspectService(managementSignal());
                  if (service && service.state !== "stopped") throw new DomainError("conflict", "Stop the execution service and recover retained work before removing this environment.");
                }
                return await callback();
              });
            } catch (error) {
              if (error instanceof DomainError) throw error;
              throw new DomainError("conflict", error instanceof TerminalServiceError ? error.message : "Execution host shutdown could not be confirmed. Keep its definition until retained work is recovered.");
            }
          },
        });
        return hostQueue.run([...droppedHosts, ...ownershipChecks.keys()], async () => {
          for (const [hostId, candidates] of ownershipChecks) await inspectAntigravityOwners(hostId, candidates);
          return guardedCommit();
        });
      },
      async impact(candidate, _request, record) {
        assertManagementScope(candidate);
        return hostQueue.run([resourceHost(record)], () => captureAdministrativeResource(record, true));
      },
      async execute(candidate, input) {
        assertManagementScope(candidate);
        const dispatched = await hostQueue.run([resourceHost(input.request)], async () => {
          const {request} = input;
          const evidence = await captureAdministrativeResource(input.runtime, true, false);
          const result = (state: "applied" | "rejected" | "unavailable" | "unknown", runtime = evidence.runtime) => ({mutationId: request.mutationId, state, runtime});
          if (configurationRepository.get(scope).revision !== input.runtime.desiredRevision ||
              request.expectedIncarnation !== evidence.runtime.incarnation ||
            (input.expectedFence !== null && input.expectedFence !== evidence.fence)) {
            return result("rejected", {...evidence.runtime, lastError: "Resource state changed. Inspect the current impact and confirm a new action."});
          }
          const id = request.resourceId;
          const key = `${request.resourceKind}:${id}`;
          let startupCompletion: Promise<BackendStartupOutcome> | undefined;
          // A receipt must describe the command that was admitted even when a
          // later save or command has already advanced the live runtime record.
          const admitted = (): ConfigurationRuntimeState => ({...configurationRepository.runtime(scope, request.resourceKind, id),
            desiredRevision: input.runtime.desiredRevision, preference: input.runtime.preference});
          if (request.action === "confirm_retirement") {
            if (request.resourceKind !== "backend" || !input.expectedFence || !evidence.runtime.supportedActions.includes(request.action)) return result("rejected");
            return database!.transaction(() => {
              configurationRepository.confirmLocalAntigravityRetirement(scope, resourceHost(request), id);
              const refreshed = configurationRepository.runtime(scope, "backend", id);
              // The candidate and its action receipt settle together. A crash cannot replay this attestation.
              return configurationRepository.completeLifecycle(scope, request, result("applied", {
                ...refreshed, connectionState: "stopped", supportedActions: [], lastError: null,
                effectiveRevision: refreshed.desiredRevision, applyState: "applied",
              }));
            })();
          }
          // Retry proved-clean startup after host repair, or retry retained
          // cleanup with Stop. Neither path clears a sidecar ownership fence.
          const failedBackend = runtimeModules.failures.get(id);
          const sidecarRecovery = ownershipRecovery(key, backendPreparationFailures.get(id));
          const cleanupRecovery = request.resourceKind === "backend" && evidence.recoveryAction === "stop";
          const retryFailedBackend = request.resourceKind === "backend" && sidecarRecovery === undefined &&
            (cleanupRecovery && request.action === "stop" || !moduleRuntimes.has(id) &&
              (failedBackend?.cleanupPending === false && !cleanupRecovery && (request.action === "connect" || request.action === "start") ||
               failedBackend?.cleanupPending === true && request.action === "stop"));
          if (cleanupRecovery && ["connect", "start", "restart"].includes(request.action)) return result("unavailable");
          if (evidence.runtime.connectionState === "policy_conflict" && !evidence.runtime.supportedActions.includes(request.action)) return result("unavailable");
          if (evidence.runtime.connectionState === "recovery_required" && request.action !== "disconnect" &&
              !retryFailedBackend) return result("unavailable");
          if (["stop", "restart", "upgrade"].includes(request.action) && observationFailures.has(key)) return result("unavailable");
          if (request.resourceKind === "backend" && (request.action === "stop" || request.action === "restart") && backendHasRemoteProvider(id) &&
              (!evidence.administration || !evidence.backendObservation) && !evidence.remoteBackendAbsenceConfirmed) {
            return result("unavailable", {...evidence.runtime, lastError: "Could not confirm the remote provider's state. Inspect its current impact and try again."});
          }
          const receiptOwner = request.resourceKind === "environment" ? environmentRuntimes.get(id)?.sidecarRuntime : undefined;
          const priorFence = await fencePriorLifecycleForStop({
            request, pending: configurationRepository.pendingLifecycle(scope),
            priorHasRemoteExecutor: request.resourceKind === "backend" ? backendHasRemoteProvider(id) :
              configurationRepository.get(scope).configuration.executionEnvironments.some(environment => environment.id === id && environment.kind !== "local"),
            ...(receiptOwner ? { management: {
              inspectServiceReceipt: mutationId => receiptOwner.inspectServiceReceipt(mutationId, managementSignal()),
              withdrawServiceReceipt: (mutationId, incarnation) => receiptOwner.withdrawServiceReceipt(mutationId, incarnation, managementSignal()),
              inspectService: () => receiptOwner.inspectService(managementSignal()),
            } } : {}),
            recover: previous => recoverLifecycleReceipt(scope, previous),
            complete: (previous, settled) => { configurationRepository.completeLifecycle(scope, previous.request, settled); },
          });
          if (!priorFence.allowed) return result("rejected", {...evidence.runtime, lastError: priorFence.message});
          let effectConfirmed = false;
          if (request.resourceKind === "environment") {
            const owner = environmentRuntimes.get(id)?.sidecarRuntime;
            if (!owner) return result("unavailable");
            // Reconciliation may have replaced the owner with the saved revision;
            // always attach through the current one.
            const attach = async (): Promise<{refused: "rejected" | "unavailable" | undefined; runtime: ConfigurationRuntimeState}> => {
              const current = environmentRuntimes.get(id)?.sidecarRuntime;
              if (!current) return {refused: "unavailable", runtime: (await captureAdministrativeResource(admitted(), false)).runtime};
              try {
                observedServices.set(id, await current.connect(lifecycleSignal()));
                attachmentBlocks.delete(id);
                observationFailures.delete(key);
                await terminalService.reconcileRemote(scope, id);
                return {refused: undefined, runtime: (await captureAdministrativeResource(admitted(), false)).runtime};
              } catch (error) {
                reportBackgroundError(`Execution environment ${id} attachment (${request.action})`)(error);
                const code = requiresOwnershipRecovery(error) ? undefined : sidecarReportedCode(error);
                if (code) {
                  attachmentBlocks.set(id, code);
                  try { observedServices.set(id, await current.inspectService(managementSignal()) ?? null); observationFailures.delete(key); }
                  catch (probe) { observationFailures.set(key, observationFailure(probe)); }
                } else observationFailures.set(key, observationFailure(error));
                const runtime = (await captureAdministrativeResource(admitted(), false)).runtime;
                return {refused: code && !observationFailures.has(key) ? "rejected" : "unavailable", runtime};
              }
            };
            if (request.action === "connect" || request.action === "start") {
              await reconcileHost(id);
              const attached = await attach();
              if (attached.refused) return result(attached.refused, attached.runtime);
              effectConfirmed = true;
            } else if (request.action === "disconnect") {
              await terminalService.detachEnvironment(scope, id);
              await owner.disconnect();
              attachmentBlocks.delete(id);
              effectConfirmed = true;
            } else {
              const service = evidence.service;
              try {
                const status = service
                  ? await owner.controlService({operation: request.action as "stop" | "restart" | "upgrade", mutationId: request.mutationId,
                    expectedServiceIncarnation: service.serviceIncarnation, controllerEpoch: service.controllerEpoch,
                    expectedConfiguration: service.desiredConfiguration, expectedResourcesFingerprint: service.resourcesFingerprint,
                    force: true}, lifecycleSignal(), async effect => {
                      await terminalService.detachEnvironment(scope, id);
                      return stopBackends(environmentBackendIds(id), async () => ({ environmentId: id, status: await effect() }));
                    })
                  : await stopBackends(environmentBackendIds(id), async () => {
                      // The impact observation predates the admission fence.
                      const current = await owner.inspectService(managementSignal());
                      if (current) throw new SidecarServiceManagementError("sidecar_service_confirmation_stale", current, "rejected");
                      return { environmentId: id, status: undefined };
                    });
                observedServices.set(id, status ?? null);
                attachmentBlocks.delete(id);
              } catch (failure) {
                const error = failure instanceof BackendStopCleanupError ? failure.commandError : failure;
                const cleanup = failure instanceof BackendStopCleanupError ? "Local cleanup remains unconfirmed." : "Local conversation connections were closed.";
                if (error instanceof SidecarServiceStagingError) {
                  return result("unavailable", {...evidence.runtime, lastError:
                    "The new sidecar could not be staged. No shutdown command was sent; the existing service was left in place. Retry the upgrade after checking the remote installation."});
                }
                let status = error instanceof SidecarServiceManagementError ? error.status : undefined;
                if (!status) {
                  try { status = await owner.inspectService(managementSignal()); }
                  catch {
                    if (!(error instanceof SidecarServiceManagementError && error.outcome === "rejected")) throw failure;
                  }
                }
                observedServices.set(id, status ?? null);
                // A returned refusal bypasses the outer lifecycle reporter.
                const rejected = (lastError: string) => {
                  if (failure instanceof BackendStopCleanupError) reportBackgroundError(`Execution environment ${id} lifecycle ${request.action}`)(failure);
                  return result("rejected", {...evidence.runtime, lastError});
                };
                if (error instanceof SidecarServiceManagementError && error.code === "sidecar_service_confirmation_stale") {
                  return rejected(`Resource state changed during confirmation. ${cleanup} Remote work may still be running. Refresh the current impact before trying again.`);
                }
                if (status?.state === "handoff_pending") {
                  const note = failure instanceof BackendStopCleanupError ? ` ${cleanup}` : "";
                  try { await terminalService.reconcileRemote(scope, id, {recoveryOnly: true}); }
                  catch { return rejected(`Final history or operation outcomes could not be recovered.${note} Recover retained work, then retry the lifecycle action.`); }
                  return rejected(`Final terminal history was recovered.${note} Inspect retained operation outcomes and confirm a new lifecycle action.`);
                }
                if (error instanceof SidecarServiceManagementError && error.outcome === "rejected") {
                  return rejected(status?.state === "cleanup_unproven" ? "The sidecar could not finish stopping its owned resources. Cleanup remains unconfirmed." :
                    `The sidecar rejected the ${request.action} operation (${error.code}). ${cleanup} Refresh the host status before retrying.`);
                }
                throw failure;
              }
              effectConfirmed = true;
              confirmHostRetirement(id);
              if (request.action !== "stop") {
                // The old service is gone, so a pending saved revision can now
                // replace the owner before the replacement service attaches.
                await reconcileHost(id);
                const attached = await attach();
                if (attached.refused) return result(service ? "applied" : attached.refused, attached.runtime);
              }
            }
          } else {
            if (request.action === "disconnect") await detachBackend(id);
            else if (request.action === "stop" || request.action === "restart") {
              try {
                await stopBackends([id], async () => {
                  if (evidence.administration && evidence.backendObservation) {
                    await evidence.administration.stop({expectedRevision: evidence.backendObservation.revision, force: true});
                  } else if (evidence.remoteBackendAbsenceConfirmed) {
                    // A missing provider alone cannot prove service retirement.
                    // Check the host even if automatic attachment is disabled.
                    const host = resourceHost(request);
                    const owner = environmentRuntimes.get(host)?.sidecarRuntime;
                    if (owner) return { environmentId: host, status: await owner.inspectService(managementSignal()) };
                  }
                });
              } catch (failure) {
                const error = failure instanceof BackendStopCleanupError ? failure.commandError : failure;
                if (!(error instanceof BackendRuntimeControlRejectedError)) throw failure;
                reportBackgroundError(`Backend ${id} lifecycle ${request.action}`)(failure);
                const after = await captureAdministrativeResource(admitted(), false, false);
                const reason = error.reason === "confirmation_stale"
                  ? "Resource state changed during confirmation."
                  : error.reason === "cleanup_unproven"
                    ? "The provider could not confirm cleanup of its owned resources."
                    : "The provider refused shutdown because retained work still blocks it.";
                return result("rejected", {...after.runtime, lastError:
                  `${reason} ${failure instanceof BackendStopCleanupError ? "Local cleanup remains unconfirmed." : "Local conversation connections were closed."} Remote work may still be running. Refresh the current impact and retry Stop.`});
              }
              backendPresence.set(id, false);
            }
            if (["connect", "start", "restart"].includes(request.action)) {
              if (request.action === "connect" && evidence.runtime.effects?.some(effect =>
                effect.component === "host_policy" && effect.state === "awaiting_host")) {
                try {
                  await synchronizeHostPolicy(resourceHost(request), lifecycleSignal(), true);
                } catch (error) {
                  reportBackgroundError(`Backend ${id} host policy retry`)(error);
                  const after = await captureAdministrativeResource(admitted(), false);
                  return result("unavailable", {...after.runtime, lastError: "The host could not confirm the saved settings."});
                }
              }
              await applyBackendRuntime(id, true);
              startupCompletion = backendStartups.get(id)?.completion;
            }
          }
          const finish = async (superseded = false) => {
            if (request.resourceKind === "environment" && appliedEnvironmentFingerprints.get(id) === environmentRuntimeFingerprint(id)) {
              appliedEnvironmentRevisions.set(id, configurationRepository.runtime(scope, "environment", id).desiredRevision);
            }
            if (!effectConfirmed) observationFailures.delete(key);
            const confirmedHost = request.resourceKind === "environment" && effectConfirmed;
            if (confirmedHost && (request.action === "disconnect" || request.action === "stop")) {
              await reportHostDetached(id);
            }
            // The service may go offline between an acknowledged Stop and this probe.
            const after = await captureAdministrativeResource(confirmedHost && request.action === "stop"
              ? {...admitted(), connectionState: "stopped"} : admitted(), true);
            await activeApplicationSnapshots.publishAuthoritativeReplacement(scope);
            if (superseded) return result("rejected", { ...after.runtime,
              lastError: "Configuration changed during backend startup. Inspect the current runtime before retrying." });
            // Confirmed remote effects stay applied even when a later probe fails.
            return result(!effectConfirmed && after.runtime.applyState === "unavailable" ? "unavailable" : "applied", after.runtime);
          };
          if (startupCompletion) {
            const completion = startupCompletion;
            return async () => {
              const outcome = await completion;
              return hostQueue.run([resourceHost(request)], () => finish(outcome === "superseded"));
            };
          }
          return finish();
        });
        return typeof dispatched === "function" ? dispatched() : dispatched;
      },
    };
    const configurationAdmin = new ConfigurationAdminService(configurationRepository, {
      authorize: assertManagementScope, projection: configurationProjection, runtime: configurationRuntime,
      onLifecycleError: (error, operation) => reportBackgroundError(
        `Lifecycle ${operation.action} ${operation.resourceKind} ${operation.resourceId} (${operation.mutationId})`)(error),
      authorizeSecretReference: candidate => assertManagementScope(candidate),
    });
    const applyPairingMutation = async <Result>(candidate: RequestScope, commit: () => Result): Promise<Result> => {
      assertManagementScope(candidate);
      const result = commit();
      // Fence revoked carriers before scheduling the host's runtime update.
      outboundConnections.refresh(candidate);
      scheduleLiveConfiguration();
      return result;
    };
    const hostPairingAdmin: HostPairingAdministration = {
      async list(candidate) {
        assertManagementScope(candidate);
        const result = hostPairings.list(candidate);
        const observed = <T extends {connectorId: string; lastSeenAt: string}>(record: T) => {
          const presence = outboundConnections.presence(candidate, record.connectorId);
          return {...record, connected: presence.connected, lastSeenAt: presence.lastSeenAt ?? record.lastSeenAt};
        };
        return {registrations: result.registrations.map(observed), pairings: result.pairings.map(observed)};
      },
      accept: (candidate, request) => applyPairingMutation(candidate, () => hostPairings.accept(candidate, request)),
      async deny(candidate, request) {
        assertManagementScope(candidate);
        const result = hostPairings.deny(candidate, request);
        outboundConnections.refresh(candidate);
        return result;
      },
      revoke: (candidate, request) => applyPairingMutation(candidate, () => {
        const result = hostPairings.revoke(candidate, request);
        authentication.revokeConnector(result.pairing.connectorId);
        viewedImageCapture.cancelEnvironment(candidate, result.pairing.executionEnvironmentId);
        images.cancelEnvironment(candidate, result.pairing.executionEnvironmentId);
        return result;
      }),
      reapprove: (candidate, request) => applyPairingMutation(candidate, () => hostPairings.reapprove(candidate, request)),
    };
    const unsubscribeOutboundReconciliation = outboundConnections.subscribe(event => {
      if (event.scope.tenantId !== scope.tenantId || event.scope.principalId !== scope.principalId ||
        !event.connected || !event.environmentId || drain.isDraining) return;
      for (const profile of profiles.filter(item => item.executionEnvironmentId === event.environmentId)) {
        backendStartupBackoff.delete(profile.backendInstanceId);
      }
      const id = event.environmentId;
      void hostQueue.run([id], async () => {
        if (!outboundConnections.isConnected(scope, id)) return;
        if (configurationRepository.runtime(scope, "environment", id).preference !== "automatic") return;
        const owner = environmentRuntimes.get(id)?.sidecarRuntime;
        if (owner) {
          observedServices.set(id, await owner.connect(maintenanceSignal(), {retryPolicy: false}));
          await terminalService.reconcileRemote(scope, id);
        }
        await reconcileHost(id);
        for (const backend of environmentBackendIds(id)) {
          // A re-established connection may make previously failed threads openable.
          const module = moduleRuntimes.get(backend);
          if (module) turnActionRetries.delete(module);
          checkTurnActions(backend);
          recoverUnresolvedSubmissions(backend, { retryFailed: true });
          attachRetainedWork(backend);
        }
      }).catch(reportBackgroundError("Outbound host reconnection"));
    });
    resources.defer("outbound configuration subscription", unsubscribeOutboundReconciliation);
    const configurationOperationRecovery = new ConfigurationOperationRecoveryService({
      authorize: assertManagementScope,
      kinds(candidate, environmentId) {
        assertManagementScope(candidate);
        const definition = configurationRepository.get(candidate).configuration.executionEnvironments.find(item => item.id === environmentId);
        if (!definition || definition.kind === "local") throw new DomainError("not_found", "Remote operation recovery is unavailable in this environment.");
        // Retained outcomes remain recoverable after their normal capability is removed.
        return ["file", "workspace", "shell"];
      },
      async acquire(candidate, environmentId) {
        assertManagementScope(candidate);
        const owner = environmentRuntimes.get(environmentId)?.sidecarRuntime;
        if (!owner) throw new DomainError("runtime_unavailable", "The execution host is unavailable for operation recovery.", true);
        const lease = await owner.acquireRecovery(candidate, environmentId, managementSignal(), [
          {capabilityId: "workspace_files", majorVersion: 8},
          {capabilityId: "workspace_tools", majorVersion: 2},
          {capabilityId: "workspace_context", majorVersion: 1},
        ]);
        return {client: new SidecarOperationRecoveryClient(lease.session),
          serviceIncarnation: lease.serviceStatus.serviceIncarnation, release: () => lease.release()};
      },
    });
    const maintenanceHosts = new Set<string>();
    const maintenanceTimer = setInterval(() => {
      if (managementAbort.signal.aborted) return;
      const records = configurationRepository.get(scope).runtimes;
      for (const id of new Set(records.map(resourceHost))) {
        if (maintenanceHosts.has(id)) continue;
        maintenanceHosts.add(id);
        void hostQueue.run([id], async () => {
          if (sshStopConfirmed(id)) return;
          await reconcileHost(id);
          await Promise.all(configurationRepository.get(scope).runtimes.filter(record => resourceHost(record) === id).map(async record => {
            const key = `${record.resourceKind}:${record.resourceId}`;
            const owner = record.resourceKind === "environment" ? environmentRuntimes.get(record.resourceId)?.sidecarRuntime : undefined;
            if (record.preference !== "automatic") {
              // Continue observing Disconnect and shutdowns awaiting confirmation.
              if (!owner) return;
              try { observedServices.set(record.resourceId, await owner.inspectService(managementSignal()) ?? null); observationFailures.delete(key); }
              catch (error) { observationFailures.set(key, observationFailure(error)); }
              const observed = configurationRepository.observe(scope, (await captureAdministrativeResource(record, false)).runtime);
              if (observed.connectionState === "stopped" && observed.preference === "stopped") await reportHostDetached(id);
              return;
            }
            if (owner) {
              try {
                // Owner admission performs an idle-only upgrade using authoritative service blockers.
                observedServices.set(record.resourceId, await owner.connect(maintenanceSignal(), {retryPolicy: false}));
                attachmentBlocks.delete(record.resourceId);
                await terminalService.reconcileRemote(scope, record.resourceId);
                observationFailures.delete(key);
              } catch (error) {
                const code = requiresOwnershipRecovery(error) ? undefined : sidecarReportedCode(error);
                // A sleeping or disconnected outbound host is expected; its
                // offline state is already exposed by the administration view.
                if (code !== "sidecar_transport_unavailable") {
                  reportBackgroundError(`Execution environment ${record.resourceId} attachment (automatic)`)(error);
                }
                if (code) {
                  attachmentBlocks.set(record.resourceId, code);
                  try { observedServices.set(record.resourceId, await owner.inspectService(managementSignal()) ?? null); observationFailures.delete(key); }
                  catch (probe) { observationFailures.set(key, observationFailure(probe)); }
                } else observationFailures.set(key, observationFailure(error));
              }
            }
            configurationRepository.observe(scope, (await captureAdministrativeResource(record, false)).runtime);
          }));
          const pending = configurationRepository.pendingLifecycle(scope).filter(entry =>
            entry.result.runtime.preference === "automatic" && resourceHost(entry.request) === id);
          for (const entry of pending) {
            const recovered = await recoverLifecycleReceipt(scope, entry);
            if (recovered) configurationRepository.completeLifecycle(scope, entry.request, recovered);
          }
        }).catch(reportBackgroundError(`Execution host ${id} maintenance`)).finally(() => maintenanceHosts.delete(id));
      }
    }, 30_000);
    maintenanceTimer.unref();
    resources.defer("execution configuration maintenance", async () => {
      clearInterval(maintenanceTimer); managementAbort.abort(); await hostQueue.drain(); await configurationAdmin.settleLifecycleOperations();
    }, {mode: "ownership_critical"});
    resources.defer("backend startup work", async () => {
      backendStartupAbort.abort();
      while (backendStartupTasks.size) await Promise.allSettled([...backendStartupTasks]);
    }, { mode: "ownership_critical" });
    const terminalAdmissions = new TerminalAdmissionTokens(terminalService);
    // HTTP transport closure can destroy a client socket while its async route
    // handler continues committing durable state. Drain those handler promises
    // before any service producer, runtime, publication boundary, or SQLite.
    resources.defer(
      "HTTP request operations",
      () => requestOperations.close(),
      {
        mode: "ownership_critical",
      },
    );
    // Recovered turns, callbacks and due automations may invoke management
    // tools immediately. Publish the facade and dispatch startup work only
    // after all tool services and their cleanup boundaries are ready.
    agentTools.bind(sourceScopedAgentTools);
    await queueDispatcher.recover(scope);
    await completionCallbackDispatcher.deliverReady(scope);
    await mutations.recoverUncertain(scope);
    observeAutomationQueue.recover();
    observeAutomationTurns.recover();
    scheduler.start();
    const app = createNormalizedApp({
      usage,
      environmentVariables,
      authentication,
      hostPairingAdmin,
      outboundArtifact: sidecarArtifact,
      outboundConnectorDirectory: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/connector"),
      configurationAdmin,
      configurationOperationRecovery,
      workpads,
      pages,
      tasks,
      workspaceFiles,
      workspaceDiffReviews,
      config,
      csrfToken,
      identity,
      executionTargets,
      savedAgents,
      policySets,
      threadTemplates,
      applicationSnapshots: activeApplicationSnapshots,
      principalPreferences,
      notifications,
      clientControls,
      realtimeVoice,
      questions,
      delegation,
      cannedPrompts,
      threads,
      history,
      threadRuntimes: runtimes,
      threadSnapshots: activeThreadSnapshots,
      lifecycle,
      inventory,
      turnBookmarks,
      threadNotifications,
      turnSummaries,
      turnReplySpeech,
      threadGroups,
      threadArchives,
      threadBulkInventory,
      threadExecutionWorkspaces: piSandboxLifecycle,
      threadForceResets,
      attention,
      execution,
      automations,
      automationPrechecks,
      agentTools: {
        sources: agentToolApplication,
        tools: httpAgentTools,
        clients: principalClientAgentTools,
      },
      drain,
      requestOperations,
      longLivedConnections,
      managedTerminalAdmissions,
      terminals: {
        service: terminalService,
        admissions: terminalAdmissions,
      },
      composerAttachments,
      outputArtifacts,
      lineage: forks,
      discoverWorkspace: discoverOpenedWorkspace,
      clientDirectory: path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../client",
      ),
    });
    const listeningServer = app.listen(config.port, config.host);
    server = listeningServer;
    resources.defer(
      "HTTP server",
      () => closeHttpServerBounded(server, longLivedConnections),
      { deadlineMilliseconds: 12_000 },
    );
    const upgrades = new WebSocketUpgradeRouter(listeningServer);
    const outboundCarrier = attachOutboundCarrier(upgrades, {
      authentication,
      config, identity, registry: outboundConnections, connections: longLivedConnections, drain,
    });
    resources.defer("outbound host carrier", () => outboundCarrier.close());
    const managedTerminalCarrier = attachManagedTerminalCarrier(
      upgrades,
      {
        authentication,
        config,
        identity,
        admissions: managedTerminalAdmissions,
        authority: managedTerminalAuthority,
        connections: longLivedConnections,
        drain,
      },
    );
    // Registered after HTTP so LIFO shutdown first rejects new upgrades and
    // closes upgraded viewers, then drains SSE and ordinary HTTP sockets.
    resources.defer("managed terminal carrier", () =>
      managedTerminalCarrier.close(),
    );
    const terminalCarrier = attachTerminalCarrier(upgrades, {
      authentication,
      config,
      identity,
      admissions: terminalAdmissions,
      service: terminalService,
      connections: longLivedConnections,
      drain,
    });
    resources.defer("application terminal carrier", () =>
      terminalCarrier.close(),
    );
    await new Promise<void>((resolve, reject) => {
      listeningServer.once("listening", resolve);
      listeningServer.once("error", reject);
    });
    const listeningAddress = listeningServer.address();
    if (!listeningAddress || typeof listeningAddress === "string") {
      throw new Error("production_listening_address_invalid");
    }
    const listening = Object.freeze({
      host: config.host,
      port: listeningAddress.port,
    });
    process.stdout.write(
      `Sedes listening on http://${listening.host}:${listening.port}\n`,
    );
    // Provider connection startup requires listening host carriers and must not
    // delay HTTP or Settings. Reconciliation publishes only completed modules.
    if (hasDeferredBackendStartup) scheduleLiveConfiguration(desiredConfiguration, true);
    // Recovery opens threads after startup recovery has made completion
    // observation available, and never delays serving requests.
    unresolvedSubmissionRecoveryReady = true;
    checkActionsAfterControlChange = (id, threadId) => {
      const module = moduleRuntimes.get(id);
      if (module) turnActionRetries.get(module)?.delete(threadId);
      if (module && (pendingActionChecks.has(id) || turnActionPasses.has(module))) {
        threadRuntimeFollowUp.defer(() => checkTurnActions(id));
      }
    };
    onBackendApplied = id => {
      checkTurnActions(id);
      recoverUnresolvedSubmissions(id, { inspectFirst: true });
    };
    for (const backendId of moduleRuntimes.keys()) onBackendApplied(backendId);
    // History can still be incomplete on the first read, or the live owner
    // can lose authority after parking. Recheck without requiring a UI visit.
    const turnActionTimer = setInterval(() => {
      for (const backendId of [...pendingActionChecks]) checkTurnActions(backendId);
    }, 30_000);
    turnActionTimer.unref();
    resources.defer("turn action recovery timer", () => clearInterval(turnActionTimer));
    // Fork recovery can launch providers; it never delays serving requests.
    void forks
      .recoverInterruptedForks(scope)
      .catch(reportBackgroundError("Startup fork recovery"));
    void discoveryOperations
      .admit((signal) => discoverRecentWorkspaces(signal))
      ?.catch(reportBackgroundError("Startup conversation discovery"));
    let closePromise: Promise<void> | undefined;
    return {
      authenticationRequired: config.authenticationRequired,
      createManagementPairing: () => authenticationRepository.createPairing({ kind: "management" }),
      createManagedLocalPairing: () => authenticationRepository.createPairing({ kind: "management", managedLocal: true }),
      server: listeningServer,
      listening,
      close: () => {
        // A teardown-induced availability transition remains durable for the
        // next bootstrap, but there are no authoritative live clients after
        // drain begins. Stop this producer before the publication boundary is
        // closed so runtime/channel teardown cannot enqueue into a closed SSE
        // generation.
        drain.beginDrain();
        backendStartupAbort.abort();
        void automaticModelRetries?.close().catch(reportBackgroundError("Automatic retry shutdown"));
        // Stop new previews and abort active renderers before tool shutdown
        // waits for admitted calls. The resource stack awaits the same close
        // promise and keeps dependent resources alive through browser cleanup.
        void pagePreview.close().catch(() => undefined);
        // Stop detached admission at the same boundary as HTTP mutation
        // admission, rather than waiting for the resource stack to reach it.
        void discoveryOperations.close().catch(() => undefined);
        closePromise ??= resources.dispose();
        return closePromise;
      },
    };
  } catch (error) {
    await resources.dispose(error);
    throw error;
  }
}
