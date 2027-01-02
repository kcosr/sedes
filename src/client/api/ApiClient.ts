import {
  threadPlaybackOverridesSchema, setThreadPlaybackOverrideSchema, resetThreadPlaybackOverridesSchema,
  type ThreadPlaybackOverride, type ThreadPlaybackOverrides,
} from "../../shared/protocol/thread-playback.js";
import { readTurnSummaryBodiesRequestSchema, readTurnSummaryBodiesResultSchema, type ReadTurnSummaryBodiesRequest } from "../../shared/protocol/turn-summaries.js";
import { threadSearchPageSchema, threadSearchRequestSchema, type ThreadSearchInput } from "../../shared/protocol/thread-search.js";
import { notifyTurnRequestSchema, notifyTurnResultSchema } from "../../shared/protocol/thread-notifications.js";
import { threadDeliveryPreferenceSchema, threadReplyViewPreferenceSchema } from "../../shared/protocol/conversation.js";
import {
  toolPolicySetListSchema, toolPolicySetSchema, toolPolicySetMutationResultSchema, toolPolicyOptionsSchema,
  deleteToolPolicySetResultSchema, toolPolicySelectionListSchema,
  toolPolicySelectionMutationResultSchema, toolPolicyPreviewSchema,
  type ToolPolicyDefinition, type ToolPolicySelection, type ToolPolicySelectionTarget,
  type ToolPolicySet, type ToolPolicySelectionSetting, type ToolPolicyPreview,
} from "../../shared/protocol/tool-policies.js";
import { usageReportSchema, usageAvailabilitySchema, usageAvailabilityRequestSchema, type UsageAvailability, type UsageReport } from "../../shared/protocol/usage-accounting.js";
import {
  usageAnalyticsRequestSchema, usageAnalyticsResponseSchema, usageFacetRequestSchema, usageFacetResponseSchema,
  type UsageAnalyticsRequest, type UsageAnalyticsResponse, type UsageFacetRequest, type UsageFacetResponse,
} from "../../shared/protocol/usage-analytics.js";
import { turnReplySpeechSchema, type TurnReplySpeech } from "../../shared/protocol/turn-reply-speech.js";
import {
  directInputReceiptSchema, directInputReceiptLookupSchema, directInputRequestBodySchema,
  abandonedInputOperationsRequestSchema, abandonedInputOperationsResultSchema,
  type AbandonedInputOperationsResult,
  type DirectInputRequest, type DirectInputReceipt, type DirectInputReceiptLookup,
} from "../../shared/protocol/thread-input.js";
import {
  pageRevisionPageSchema,
  pageRevisionSchema,
  type PageRevision,
  type PageRevisionPage,
} from "../../shared/protocol/pages.js";
import { PAGE_DOWNLOAD_MAX_BYTES, pageDownloadFileName } from "../../shared/page-download.js";
import { attachmentContentDisposition, SEDES_DOWNLOAD_REVISION_HEADER } from "../../shared/downloads.js";
import {
  delegationSettingsSchema,
  updateDelegationSchema,
  type DelegationSettings,
  type UpdateDelegation,
} from "../../shared/protocol/delegation.js";
import {
  environmentVariablesPreviewQuerySchema,
  environmentVariablesPreviewResultSchema,
  threadEnvironmentVariablesResultSchema,
  type EnvironmentVariablesPreviewQuery,
  type EnvironmentVariablesPreviewResult,
  type ThreadEnvironmentVariablesResult,
} from "../../shared/protocol/environment-variables.js";
import { listProjectsResultSchema, locationConflictErrorSchema, mergeProjectRequestSchema,
  moveLocationRequestSchema, openWorkspaceRequestSchema, openWorkspaceResultSchema,
  projectRemovalBlockedErrorSchema, projectSummarySchema, removeLocationRequestSchema,
  removeProjectRequestSchema, renameProjectRequestSchema, restoreProjectRequestSchema,
  restoreProjectResultSchema, type ListProjectsResult, type LocationConflict,
  type MergeProjectRequest, type MoveLocationRequest, type OpenWorkspaceResult, type ProjectAssignment,
  type ProjectRemovalBlocker, type ProjectSummary, type RemoveLocationRequest,
  type RemoveProjectRequest, type RenameProjectRequest, type RestoreProjectRequest,
  type RestoreProjectResult } from "../../shared/index.js";
import { authenticatedFetch } from "../authentication/auth-transport.js";
import {
  workpadSchema, workpadRevisionSchema, workpadDraftSchema, workpadListPageSchema, workpadRevisionPageSchema,
  workpadCountsSchema,
  type CreateWorkpadRequest, type UpdateWorkpadRequest, type ListWorkpadsRequest, type WorkpadCountsRequest,
  type SaveWorkpadDraftRequest, type CommitWorkpadDraftRequest,
} from "../../shared/protocol/workpads.js";
import {
  queuedInputPresentationSchema,
  respondToQuestionResultSchema,
  type InventoryTransitionRequest,
  type ListComposerSkillsQuery,
  type QueuedInputPresentation,
  type RespondToQuestionResult,
} from "../../shared/protocol/api.js";
import {
  questionRequestsResultSchema,
  questionStatusesResultSchema,
  type QuestionStatusesResult,
  type QuestionRequestsResult,
  type RespondToQuestionRequest,
  type DismissQuestionRequest,
} from "../../shared/protocol/questions.js";
import {
  notificationSettingsSchema,
  notificationTestResultSchema,
  updateNotificationSettingsRequestSchema,
  testNotificationRequestSchema,
  type NotificationSettings,
  type UpdateNotificationSettingsRequest,
  type TestNotificationRequest,
  type NotificationTestResult,
} from "../../shared/protocol/notification.js";
import { z } from "zod";
import {
  hostPairingListSchema, hostRegistrationSchema, acceptHostRegistrationRequestSchema,
  denyHostRegistrationRequestSchema, changeHostPairingRequestSchema,
  acceptHostRegistrationResultSchema, changeHostPairingResultSchema,
  type HostPairingList, type HostRegistration, type AcceptHostRegistrationRequest,
  type DenyHostRegistrationRequest, type ChangeHostPairingRequest,
  type AcceptHostRegistrationResult, type ChangeHostPairingResult,
} from "../../shared/protocol/host-pairing.js";
import {
  configurationSnapshotSchema,
  saveConfigurationRequestSchema,
  configurationLifecycleImpactRequestSchema,
  configurationLifecycleImpactSchema,
  configurationLifecycleRequestSchema,
  configurationLifecycleResultSchema,
  type ConfigurationSnapshot,
  type SaveConfigurationRequest,
  type ConfigurationLifecycleImpactRequest,
  type ConfigurationLifecycleImpact,
  type ConfigurationLifecycleRequest,
  type ConfigurationLifecycleResult,
} from "../../shared/protocol/configuration-admin.js";
import {
  configurationOperationRecoveryReferenceSchema,
  configurationOperationRecoveryListSchema,
  configurationOperationRecoveryInspectionSchema,
  configurationOperationRecoveryAcknowledgeRequestSchema,
  configurationOperationRecoveryAcknowledgmentSchema,
  type ConfigurationOperationRecoveryReference,
  type ConfigurationOperationRecoverySummary,
  type ConfigurationOperationRecoveryInspection,
  type ConfigurationOperationRecoveryAcknowledgeRequest,
} from "../../shared/protocol/configuration-operation-recovery.js";
import {
  automationPrecheckTestResultSchema,
  threadAutomationDefinitionSchema,
  threadAutomationDefinitionPageSchema,
  threadAutomationRunPageSchema,
  threadAutomationRunResolutionSchema,
  threadAutomationRunSchema,
  threadAutomationSchedulePreviewSchema,
  type ThreadAutomationRunPage,
  type ThreadAutomationRunResolution,
} from "../../shared/protocol/automation-presentation.js";
import {
  apiErrorSchema,
  savedAgentDeleteResultSchema,
  savedAgentListPageSchema,
  savedAgentMutationResultSchema,
  savedAgentOptionsResultSchema,
  savedAgentSchema,
  threadTemplateDeleteResultSchema,
  threadTemplateListPageSchema,
  threadTemplateMutationResultSchema,
  threadTemplateSchema,
  resolveSavedAgentResultSchema,
  createThreadRequestSchema,
  createThreadFromSettingsRequestSchema,
  createThreadResultSchema,
  composerSkillCatalogSchema,
  normalizedApplicationSessionSchema,
  normalizedApplicationThreadSummarySchema,
  mentionCandidatePageSchema,
  type ListMentionCandidatesQuery,
  normalizedThreadDescendantsPageSchema,
  normalizedThreadLineagePlacementSchema,
  normalizedDraftSchema,
  normalizedThreadSnapshotSchema,
  normalizedStashSchema,
  putComposerAttachmentResultSchema,
  forkThreadRequestSchema,
  forkThreadResultSchema,
  threadEventEnvelopeSchema,
  threadHistorySeekResultSchema,
  threadApplicationMutationResultSchema,
  threadDeliveryMutationResultSchema,
  threadQueueMutationResultSchema,
  dismissQueueFailureResultSchema,
  threadApplicationOperationSchema,
  threadArchiveImpactSchema,
  bulkInventoryImpactRequestSchema,
  bulkInventoryImpactSchema,
  bulkInventoryMutationRequestSchema,
  bulkInventoryMutationResultSchema,
  threadExecutionWorkspaceResourceSchema,
  deleteThreadExecutionWorkspaceRequestSchema,
  deleteThreadExecutionWorkspaceResultSchema,
  importThreadExecutionWorkspaceRequestSchema,
  importThreadExecutionWorkspaceResultSchema,
  handoffThreadExecutionWorkspaceRequestSchema,
  handoffThreadExecutionWorkspaceResultSchema,
  threadForceResetImpactSchema,
  threadForceResetRequestSchema,
  threadForceResetResultSchema,
  threadArchiveMutationResultSchema,
  SEDES_CLIENT_PROTOCOL_VERSION,
  type ActivityDetailMode,
  type NormalizedApplicationSession,
  type NormalizedApplicationThreadSummary,
  type CreateThreadRequest,
  type CreateThreadFromSettingsRequest,
  type CreateThreadResult,
  type DismissRuntimeNoticeRequest,
  type CreateSavedAgentRequest,
  type DeleteSavedAgentRequest,
  type ResolveSavedAgentRequest,
  type ResolveSavedAgentResult,
  type SavedAgent,
  type SavedAgentBackendTypeId,
  type SavedAgentDeleteResult,
  type SavedAgentListPage,
  type SavedAgentOptionsRequest,
  type SavedAgentOptionsResult,
  type CreateThreadTemplateRequest,
  type DeleteThreadTemplateRequest,
  type ThreadTemplate,
  type ThreadTemplateDeleteResult,
  type ThreadTemplateListPage,
  type UpdateThreadTemplateRequest,
  type UpdateSavedAgentRequest,
  type NormalizedThreadDescendantsPage,
  type NormalizedThreadLineagePlacement,
  type NormalizedDraft,
  type NormalizedStash,
  type ComposerAttachmentDescriptor,
  type ComposerSkillCatalog,
  type ForkThreadRequest,
  type ForkThreadResult,
  type ThreadEventEnvelope,
  type ThreadHistorySeekResult,
  type ThreadApplicationMutationResult,
  type ThreadApplicationOperation,
  type ThreadArchiveImpact,
  type BulkInventoryImpactRequest,
  type BulkInventoryImpact,
  type BulkInventoryMutationRequest,
  type BulkInventoryMutationResult,
  type ThreadExecutionWorkspaceResource,
  type DeleteThreadExecutionWorkspaceRequest,
  type DeleteThreadExecutionWorkspaceResult,
  type ImportThreadExecutionWorkspaceRequest,
  type ImportThreadExecutionWorkspaceResult,
  type HandoffThreadExecutionWorkspaceRequest,
  type HandoffThreadExecutionWorkspaceResult,
  type ThreadForceResetImpact,
  type ThreadForceResetResult,
  type ThreadArchiveMutationResult,
  type ListTurnBookmarksResult,
  type SetTurnBookmarkRequest,
  type SetTurnBookmarkResult,
  type LoadThreadHistoryRequest,
  type UpdateThreadDeliveryPreferenceRequest,
  type UpdateThreadReplyViewPreferenceRequest,
  type UpdateThreadPinRequest,
  type UpdateThreadGroupAssignmentRequest,
  type UpdateThreadGroupRequest,
  type ThreadGroupMutationResult,
  threadGroupMutationResultSchema,
  listTurnBookmarksResultSchema,
  setTurnBookmarkResultSchema,
  taskMutationResultSchema,
  workspaceFileContentResultSchema,
  workspaceHtmlPreviewRequestSchema,
  workspaceHtmlPreviewResultSchema,
  workspaceFileLinkResolveRequestSchema,
  workspaceFileLinkResolveResultSchema,
  workspaceFileListResultSchema,
  workspaceFileDirectoryResultSchema,
  workspaceFileRootCreateRequestSchema,
  workspaceFileRootCreateResultSchema,
  workspaceFileRootDeleteRequestSchema,
  workspaceFileRootDeleteResultSchema,
  workspaceFileRootsResultSchema,
  workspaceFileStatusResultSchema,
  workspaceFileWriteRequestSchema,
  workspaceFileWriteResultSchema,
  workspaceDiffChangedFilesQuerySchema,
  workspaceDiffChangedFilesResultSchema,
  workspaceDiffComparisonCreateRequestSchema,
  workspaceDiffComparisonCreateResultSchema,
  workspaceDiffFileContentRequestSchema,
  workspaceDiffFileContentResultSchema,
  workspaceDiffFileRequestSchema,
  workspaceDiffPatchResultSchema,
  workspaceDiffRefCatalogQuerySchema,
  workspaceDiffRefCatalogResultSchema,
  workspaceDiffRepositoriesResultSchema,
  threadPreferredWorktreeUpdateRequestSchema,
  threadPreferredWorktreeUpdateResultSchema,
  workspaceLinkedWorktreeDeleteRequestSchema,
  workspaceLinkedWorktreeDeleteResultSchema,
  workspaceDiffReviewCommentCreateRequestSchema,
  workspaceDiffReviewCommentDeleteRequestSchema,
  workspaceDiffReviewCommentUpdateRequestSchema,
  workspaceDiffReviewCommentsResultSchema,
  workspaceDiffReviewListQuerySchema,
  workspaceDiffReviewListResultSchema,
  workspaceDiffReviewMutationResultSchema,
  workspaceDiffReviewOpenRequestSchema,
  workspaceDiffReviewSchema,
  workspaceDiffReviewUpdateRequestSchema,
  workspaceDiffReviewedFileMutationResultSchema,
  workspaceDiffReviewedFileSetRequestSchema,
  workspaceDiffReviewedFilesResultSchema,
  workspaceDiffReviewRepositoryListQuerySchema,
  providerPulseCheckAllResultSchema,
  providerPulseOperationReceiptSchema,
  providerPulseSnapshotResultSchema,
  providerPulseStatusSchema,
  type ProviderPulseOperationReceipt,
  type ProviderPulseStatus,
  type CreateTaskRequest,
  type MoveTaskRequest,
  directoryBrowseRequestSchema,
  directoryBrowseResultSchema,
  type DirectoryBrowseRequest,
  type DirectoryBrowseResult,
  type Task,
  type UpdateTaskRequest,
  type WorkspaceFileContentResult,
  type WorkspaceHtmlPreviewRequest,
  type WorkspaceHtmlPreviewResult,
  type WorkspaceFileLinkReference,
  type WorkspaceFileLinkResolveResult,
  type WorkspaceFileListResult,
  type WorkspaceFileDirectoryPath,
  type WorkspaceFileDirectoryResult,
  type WorkspaceFileRootCreateRequest,
  type WorkspaceFileRootCreateResult,
  type WorkspaceFileRootDeleteRequest,
  type WorkspaceFileRootDeleteResult,
  type WorkspaceFileRootId,
  type WorkspaceFileSupplementalRootId,
  type WorkspaceFileRootsResult,
  type WorkspaceFileStatusResult,
  type WorkspaceFileWriteRequest,
  type WorkspaceFileWriteResult,
  type ThreadPreferredWorktreeUpdateRequest,
  type ThreadPreferredWorktreeUpdateResult,
  type WorkspaceFileLinkedWorktreeRootId,
  type WorkspaceLinkedWorktreeDeleteRequest,
  type WorkspaceLinkedWorktreeDeleteResult,
  type WorkspaceDiffChangedFilesQuery,
  type WorkspaceDiffChangedFilesResult,
  type WorkspaceDiffComparisonCreateRequest,
  type WorkspaceDiffComparisonCreateResult,
  type WorkspaceDiffFileContentRequest,
  type WorkspaceDiffFileContentResult,
  type WorkspaceDiffFileRequest,
  type WorkspaceDiffPatchResult,
  type WorkspaceDiffRefCatalogQuery,
  type WorkspaceDiffRefCatalogResult,
  type WorkspaceDiffRepositoriesResult,
  type WorkspaceDiffReview,
  type WorkspaceDiffReviewCommentCreateRequest,
  type WorkspaceDiffReviewCommentDeleteRequest,
  type WorkspaceDiffReviewCommentUpdateRequest,
  type WorkspaceDiffReviewCommentsResult,
  type WorkspaceDiffReviewListQuery,
  type WorkspaceDiffReviewListResult,
  type WorkspaceDiffReviewMutationResult,
  type WorkspaceDiffReviewOpenRequest,
  type WorkspaceDiffReviewUpdateRequest,
  type WorkspaceDiffReviewedFileMutationResult,
  type WorkspaceDiffReviewedFileSetRequest,
  type WorkspaceDiffReviewedFilesResult,
  type WorkspaceDiffReviewRepositoryListQuery,
  createToolClientRequestSchema,
  replaceToolClientRequestSchema,
  toolClientCreationConflictSchema,
  toolClientCredentialResultSchema,
  toolClientListPageSchema,
  toolClientOptionsSchema,
  toolClientRevisionRequestSchema,
  toolClientSchema,
  type CreateToolClientRequest,
  type ReplaceToolClientRequest,
  type ToolClient,
  type ToolClientCredentialResult,
  type ToolClientListPage,
  type ToolClientOptions,
  TERMINAL_WEBSOCKET_PATH,
  createTerminalRequestSchema,
  createTerminalAdmissionRequestSchema,
  renameTerminalRequestSchema,
  terminalAdmissionSchema,
  terminalListResultSchema,
  terminalMutationRequestSchema,
  terminalMutationResultSchema,
  terminalResourceSchema,
  type CreateTerminalAdmissionRequest,
  type CreateTerminalRequest,
  type TerminalAdmission,
  type TerminalListResult,
  type TerminalResource,
} from "../../shared/index.js";
import {
  automationCapabilitySchema,
  type AutomationCapability,
} from "../../shared/protocol/conversation.js";
import { WORKSPACE_FILE_MAX_DOWNLOAD_BYTES } from "../../shared/workspace-file-limits.js";
import { SEDES_VERSION } from "../../shared/version.js";
import {
  applicationPreferencesSchema,
  updateApplicationPreferencesRequestSchema,
  type ApplicationPreferences,
  type UpdateApplicationPreferencesRequest,
} from "../../shared/protocol/application-preferences.js";
import {
  textHighlightSettingsSchema,
  updateTextHighlightsRequestSchema,
  type TextHighlightSettings,
  type UpdateTextHighlightsRequest,
} from "../../shared/protocol/text-highlights.js";
import {
  cannedPromptLibrarySchema,
  cannedPromptMutationResultSchema,
  createCannedPromptRequestSchema,
  deleteCannedPromptRequestSchema,
  reorderCannedPromptsRequestSchema,
  updateCannedPromptRequestSchema,
  type CannedPromptLibrary,
  type CannedPromptMutationResult,
  type CreateCannedPromptRequest,
  type DeleteCannedPromptRequest,
  type ReorderCannedPromptsRequest,
  type UpdateCannedPromptRequest,
} from "../../shared/protocol/canned-prompts.js";
import type {
  AutomationPrecheck,
  AutomationPrecheckTestResult,
  ThreadAutomationDefinition,
  ThreadAutomationRun,
  ThreadAutomationSchedulePreview,
} from "../types.js";
import type { AutomationSchedule } from "../../shared/protocol/automation.js";
import type { RegisteredClient } from "../../shared/protocol/client-controls.js";
import type {
  AutomationMisfirePolicy,
  AutomationRunFilter,
  AutomationRunMode,
} from "../../shared/protocol/domain.js";
import {
  endpointUsesCrossOriginTransport,
  resolveSedesServerUrl,
  resolveSedesServerWebSocketUrl,
  sameOriginSedesServer,
  type SedesServerEndpoint,
} from "../app/server-endpoint.js";

/** The Fetch standard's in-flight keepalive body quota. */
const KEEPALIVE_BODY_LIMIT_BYTES = 64 * 1024;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    retryable: boolean,
    details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

/** A project removal refused with every blocker across its active locations. */
export class ProjectRemovalBlockedApiError extends ApiError {
  readonly blockers: readonly ProjectRemovalBlocker[];

  constructor(
    status: number,
    message: string,
    retryable: boolean,
    blockers: readonly ProjectRemovalBlocker[],
  ) {
    super(status, "invalid_transition", message, retryable);
    this.name = "ProjectRemovalBlockedApiError";
    this.blockers = blockers;
  }
}

/**
 * An added directory that is already a location of another project, or of a
 * removed one; the conflict names the location and its project.
 */
export class LocationConflictApiError extends ApiError {
  readonly conflict: LocationConflict;

  constructor(
    status: number,
    code: string,
    message: string,
    retryable: boolean,
    conflict: LocationConflict,
  ) {
    super(status, code, message, retryable);
    this.name = "LocationConflictApiError";
    this.conflict = conflict;
  }
}

function workspaceFileDownloadPreflightError(status: number): ApiError {
  if (status === 409) {
    return new ApiError(
      status,
      "workspace_file_revision_conflict",
      "The file changed on disk. Refresh it before downloading.",
      false,
    );
  }
  if (status === 413) {
    return new ApiError(
      status,
      "workspace_file_download_too_large",
      "This file is larger than the download limit.",
      false,
    );
  }
  return new ApiError(
    status,
    "workspace_file_download_unavailable",
    "The file could not be prepared for download.",
    status >= 500,
  );
}

const compositionResponseSchema = z.strictObject({
  draft: normalizedDraftSchema,
  stashes: z.array(normalizedStashSchema),
});
const stashesResponseSchema = z.strictObject({
  stashes: z.array(normalizedStashSchema),
});
/**
 * Diagnostic probe for an application-session body this build could not parse.
 * It is deliberately not the normalized session contract: it reads only the
 * two fields needed to render an actionable protocol-mismatch remedy, and the
 * server version stays optional because a server older than this field reports
 * none.
 */
const clientProtocolVersionResponseSchema = z.object({
  clientProtocolVersion: z.number().int(),
  version: z.string().min(1).max(64).optional(),
});
const codexTuiAdmissionSchema = z.strictObject({
  token: z
    .string()
    .min(32)
    .max(2_048)
    .regex(/^[A-Za-z0-9_-]+$/u),
  expiresAt: z.iso.datetime(),
  resourceGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

export type CodexTuiAdmission = z.infer<typeof codexTuiAdmissionSchema>;

export interface PreparedDownload {
  /** Exact GET URL validated by the preflight request. */
  readonly url: string;
  readonly serverOrigin: string;
  readonly contentDisposition: string;
  readonly contentLength: number;
  readonly revision: string;
}

export interface PreparedPageDownload extends PreparedDownload {
  readonly suggestedFileName: string;
}

export interface PageRenderAdmission {
  /** A document-only URL: it contains no pairing or client credential. */
  readonly url: string;
  readonly expiresAt: string;
}

export interface PageListOptions {
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export class ApiClient {
  readonly #endpoint: SedesServerEndpoint;
  readonly #credentialOverride: string | null | undefined;
  #csrfToken = "";
  #sessionSequence = 0;
  #appliedSessionSequence = 0;
  #sessionPromise?: Promise<NormalizedApplicationSession>;

  readonly #clientOrigin: () => Pick<RegisteredClient, "clientId" | "connectionToken"> | undefined;

  /** `clientOrigin` is read at each delivery, so an origin that arrives or changes later never requires a new client. */
  constructor(endpoint: SedesServerEndpoint = sameOriginSedesServer, credentialOverride?: string | null,
    clientOrigin: () => Pick<RegisteredClient, "clientId" | "connectionToken"> | undefined = () => undefined) {
    this.#endpoint = endpoint;
    this.#credentialOverride = credentialOverride;
    this.#clientOrigin = clientOrigin;
  }

  #fetch(path: string, init: RequestInit): Promise<Response> {
    const client = this.#clientOrigin();
    if (!client) return authenticatedFetch(this.#endpoint, path, init, this.#credentialOverride);
    const headers = new Headers(init.headers);
    headers.set("X-Sedes-Client", client.connectionToken);
    return authenticatedFetch(this.#endpoint, path, { ...init, headers }, this.#credentialOverride);
  }

  session(options?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<NormalizedApplicationSession> {
    if (options?.refresh || !this.#sessionPromise) {
      const sequence = ++this.#sessionSequence;
      this.#sessionPromise = this.#request(
        "/api/application/session",
        { signal: options?.signal },
        normalizedApplicationSessionSchema,
      ).then((session) => {
        if (sequence > this.#appliedSessionSequence) {
          this.#csrfToken = session.csrfToken;
          this.#appliedSessionSequence = sequence;
        }
        return session;
      });
    }
    return this.#sessionPromise;
  }

  readProviderPulseStatus(signal?: AbortSignal): Promise<ProviderPulseStatus> {
    return this.#request(
      "/api/provider-pulse/status",
      { signal },
      providerPulseStatusSchema,
    );
  }

  checkProviderPulseAccount(
    accountId: string,
  ): Promise<ProviderPulseOperationReceipt> {
    return this.#mutation(
      `/api/provider-pulse/accounts/${encodeURIComponent(accountId)}/check`,
      providerPulseOperationReceiptSchema,
      { method: "POST", body: "{}" },
    );
  }

  checkAllProviderPulseAccounts(): Promise<{
    receipts: readonly ProviderPulseOperationReceipt[];
  }> {
    return this.#mutation(
      "/api/provider-pulse/check-all",
      providerPulseCheckAllResultSchema,
      { method: "POST", body: "{}" },
    );
  }

  snapshotProviderPulseUsage(): Promise<{
    usageBaseline: ProviderPulseStatus["usageBaseline"];
  }> {
    return this.#mutation(
      "/api/provider-pulse/snapshot",
      providerPulseSnapshotResultSchema,
      { method: "POST", body: "{}" },
    );
  }

  readThreadPlaybackOverrides(signal?: AbortSignal): Promise<ThreadPlaybackOverrides> {
    return this.#request("/api/application/thread-playback", { signal }, threadPlaybackOverridesSchema);
  }

  setThreadPlaybackOverride(threadId: string, override: ThreadPlaybackOverride | null, expectedRevision: number): Promise<ThreadPlaybackOverrides> {
    const request = setThreadPlaybackOverrideSchema.parse({ override, expectedRevision });
    return this.#mutation(`/api/application/thread-playback/${encodeURIComponent(threadId)}`, threadPlaybackOverridesSchema,
      { method: "PUT", body: JSON.stringify(request) });
  }

  resetThreadPlaybackOverrides(expectedRevision: number): Promise<ThreadPlaybackOverrides> {
    const request = resetThreadPlaybackOverridesSchema.parse({ expectedRevision });
    return this.#mutation("/api/application/thread-playback", threadPlaybackOverridesSchema,
      { method: "DELETE", body: JSON.stringify(request) });
  }

  readNotificationSettings(
    signal?: AbortSignal,
  ): Promise<NotificationSettings> {
    return this.#request(
      "/api/application/notifications",
      { signal },
      notificationSettingsSchema,
    );
  }

  updateNotificationSettings(
    input: UpdateNotificationSettingsRequest,
  ): Promise<NotificationSettings> {
    const request = updateNotificationSettingsRequestSchema.parse(input);
    return this.#mutation(
      "/api/application/notifications",
      notificationSettingsSchema,
      { method: "PUT", body: JSON.stringify(request) },
    );
  }

  setNotificationSilenced(silenced: boolean): Promise<NotificationSettings> {
    return this.#mutation(
      "/api/application/notifications/silence",
      notificationSettingsSchema,
      { method: "PUT", body: JSON.stringify({ silenced }) },
    );
  }

  testNotification(
    input: TestNotificationRequest,
  ): Promise<NotificationTestResult> {
    const request = testNotificationRequestSchema.parse(input);
    return this.#mutation(
      "/api/application/notifications/test",
      notificationTestResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  readTextHighlights(signal?: AbortSignal): Promise<TextHighlightSettings> {
    const timeout = AbortSignal.timeout(30_000);
    return this.#request("/api/application/text-highlights",
      { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, textHighlightSettingsSchema);
  }

  updateTextHighlights(input: UpdateTextHighlightsRequest): Promise<TextHighlightSettings> {
    const request = updateTextHighlightsRequestSchema.parse(input);
    return this.#mutation("/api/application/text-highlights", textHighlightSettingsSchema,
      { method: "PUT", body: JSON.stringify(request), signal: AbortSignal.timeout(30_000) });
  }

  readApplicationPreferences(): Promise<ApplicationPreferences> {
    return this.#request(
      "/api/application/preferences",
      {},
      applicationPreferencesSchema,
    );
  }

  outboundConnectorSetup(): { readonly serverUrl: string; readonly downloadUrl: string } {
    return { serverUrl: this.#endpoint.baseUrl ?? window.location.origin,
      downloadUrl: resolveSedesServerUrl(this.#endpoint, "/api/outbound/connector/sedes-sidecar.mjs") };
  }

  listHostRegistrations(signal?: AbortSignal): Promise<HostPairingList> {
    return this.#request("/api/host-registrations", { signal }, hostPairingListSchema);
  }

  acceptHostRegistration(input: AcceptHostRegistrationRequest, signal?: AbortSignal): Promise<AcceptHostRegistrationResult> {
    const request = acceptHostRegistrationRequestSchema.parse(input);
    return this.#mutation("/api/host-registrations/accept", acceptHostRegistrationResultSchema,
      { method: "POST", body: JSON.stringify(request), signal });
  }

  denyHostRegistration(input: DenyHostRegistrationRequest, signal?: AbortSignal): Promise<HostRegistration> {
    const request = denyHostRegistrationRequestSchema.parse(input);
    return this.#mutation("/api/host-registrations/deny", hostRegistrationSchema,
      { method: "POST", body: JSON.stringify(request), signal });
  }

  revokeHostPairing(input: ChangeHostPairingRequest, signal?: AbortSignal): Promise<ChangeHostPairingResult> {
    const request = changeHostPairingRequestSchema.parse(input);
    return this.#mutation("/api/host-pairings/revoke", changeHostPairingResultSchema,
      { method: "POST", body: JSON.stringify(request), signal });
  }

  reapproveHostPairing(input: ChangeHostPairingRequest, signal?: AbortSignal): Promise<ChangeHostPairingResult> {
    const request = changeHostPairingRequestSchema.parse(input);
    return this.#mutation("/api/host-pairings/reapprove", changeHostPairingResultSchema,
      { method: "POST", body: JSON.stringify(request), signal });
  }

  readConfiguration(signal?: AbortSignal): Promise<ConfigurationSnapshot> {
    return this.#request("/api/configuration", { signal }, configurationSnapshotSchema);
  }

  saveConfiguration(input: SaveConfigurationRequest, signal?: AbortSignal): Promise<ConfigurationSnapshot> {
    const request = saveConfigurationRequestSchema.parse(input);
    return this.#mutation("/api/configuration", configurationSnapshotSchema,
      { method: "PUT", body: JSON.stringify(request), signal });
  }

  configurationLifecycleImpact(input: ConfigurationLifecycleImpactRequest, signal?: AbortSignal): Promise<ConfigurationLifecycleImpact> {
    const request = configurationLifecycleImpactRequestSchema.parse(input);
    return this.#mutation("/api/configuration/lifecycle/impact", configurationLifecycleImpactSchema,
      { method: "POST", body: JSON.stringify(request), signal });
  }

  configurationLifecycle(input: ConfigurationLifecycleRequest, signal?: AbortSignal): Promise<ConfigurationLifecycleResult> {
    const request = configurationLifecycleRequestSchema.parse(input);
    return this.#mutation("/api/configuration/lifecycle", configurationLifecycleResultSchema,
      { method: "POST", body: JSON.stringify(request), signal });
  }

  getLifecycleReceipt(mutationId: string, signal?: AbortSignal): Promise<ConfigurationLifecycleResult> {
    const id = configurationLifecycleRequestSchema.shape.mutationId.parse(mutationId);
    return this.#request(`/api/configuration/lifecycle/${id}`, { signal }, configurationLifecycleResultSchema);
  }

  listConfigurationOperations(environmentId: string, signal?: AbortSignal): Promise<{ receipts: ConfigurationOperationRecoverySummary[] }> {
    return this.#request(`/api/configuration/environments/${encodeURIComponent(environmentId)}/operations`, { signal }, configurationOperationRecoveryListSchema);
  }

  inspectConfigurationOperation(environmentId: string, input: ConfigurationOperationRecoveryReference, signal?: AbortSignal): Promise<ConfigurationOperationRecoveryInspection> {
    const reference = configurationOperationRecoveryReferenceSchema.parse(input);
    return this.#request(`/api/configuration/environments/${encodeURIComponent(environmentId)}/operations/${reference.kind}/${reference.receiptId}`,
      { signal }, configurationOperationRecoveryInspectionSchema);
  }

  acknowledgeConfigurationOperation(environmentId: string, input: ConfigurationOperationRecoveryReference, rawRequest: ConfigurationOperationRecoveryAcknowledgeRequest, signal?: AbortSignal): Promise<{ acknowledged: boolean }> {
    const reference = configurationOperationRecoveryReferenceSchema.parse(input);
    const request = configurationOperationRecoveryAcknowledgeRequestSchema.parse(rawRequest);
    return this.#mutation(`/api/configuration/environments/${encodeURIComponent(environmentId)}/operations/${reference.kind}/${reference.receiptId}/acknowledge`,
      configurationOperationRecoveryAcknowledgmentSchema, { method: "POST", body: JSON.stringify(request), signal });
  }

  updateApplicationPreferences(
    rawRequest: UpdateApplicationPreferencesRequest,
  ): Promise<ApplicationPreferences> {
    const request = updateApplicationPreferencesRequestSchema.parse(rawRequest);
    return this.#mutation(
      "/api/application/preferences",
      applicationPreferencesSchema,
      { method: "PUT", body: JSON.stringify(request) },
    );
  }

  listCannedPrompts(signal?: AbortSignal): Promise<CannedPromptLibrary> {
    return this.#request(
      "/api/application/canned-prompts",
      { signal },
      cannedPromptLibrarySchema,
    );
  }

  createCannedPrompt(
    rawRequest: CreateCannedPromptRequest,
    signal?: AbortSignal,
  ): Promise<CannedPromptMutationResult> {
    const request = createCannedPromptRequestSchema.parse(rawRequest);
    return this.#mutation(
      "/api/application/canned-prompts",
      cannedPromptMutationResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  updateCannedPrompt(
    promptId: string,
    rawRequest: UpdateCannedPromptRequest,
    signal?: AbortSignal,
  ): Promise<CannedPromptMutationResult> {
    const request = updateCannedPromptRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/application/canned-prompts/${encodeURIComponent(promptId)}`,
      cannedPromptMutationResultSchema,
      { method: "PUT", body: JSON.stringify(request), signal },
    );
  }

  deleteCannedPrompt(
    promptId: string,
    rawRequest: DeleteCannedPromptRequest,
    signal?: AbortSignal,
  ): Promise<CannedPromptMutationResult> {
    const request = deleteCannedPromptRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/application/canned-prompts/${encodeURIComponent(promptId)}`,
      cannedPromptMutationResultSchema,
      { method: "DELETE", body: JSON.stringify(request), signal },
    );
  }

  reorderCannedPrompts(
    rawRequest: ReorderCannedPromptsRequest,
    signal?: AbortSignal,
  ): Promise<CannedPromptMutationResult> {
    const request = reorderCannedPromptsRequestSchema.parse(rawRequest);
    return this.#mutation(
      "/api/application/canned-prompts/order",
      cannedPromptMutationResultSchema,
      { method: "PUT", body: JSON.stringify(request), signal },
    );
  }

  getToolClientOptions(signal?: AbortSignal): Promise<ToolClientOptions> {
    return this.#request(
      "/api/tool-clients/options",
      { signal },
      toolClientOptionsSchema,
    );
  }

  listToolClients(
    input: {
      readonly creationRequestId?: string;
      readonly cursor?: string;
      readonly pageSize?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ToolClientListPage> {
    const query = new URLSearchParams();
    if (input.creationRequestId) {
      query.set("creationRequestId", input.creationRequestId);
    }
    if (input.cursor) query.set("cursor", input.cursor);
    if (input.pageSize !== undefined) {
      query.set("pageSize", String(input.pageSize));
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.#request(
      `/api/tool-clients${suffix}`,
      { signal: input.signal },
      toolClientListPageSchema,
    );
  }

  getToolClient(clientId: string, signal?: AbortSignal): Promise<ToolClient> {
    return this.#request(
      `/api/tool-clients/${encodeURIComponent(clientId)}`,
      { signal },
      toolClientSchema,
    );
  }

  createToolClient(
    rawRequest: CreateToolClientRequest,
  ): Promise<ToolClientCredentialResult> {
    const request = createToolClientRequestSchema.parse(rawRequest);
    return this.#mutation(
      "/api/tool-clients",
      toolClientCredentialResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  replaceToolClient(
    clientId: string,
    rawRequest: ReplaceToolClientRequest,
  ): Promise<ToolClient> {
    const request = replaceToolClientRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/tool-clients/${encodeURIComponent(clientId)}`,
      toolClientSchema,
      { method: "PUT", body: JSON.stringify(request) },
    );
  }

  rotateToolClient(
    clientId: string,
    expectedRevision: number,
  ): Promise<ToolClientCredentialResult> {
    const request = toolClientRevisionRequestSchema.parse({ expectedRevision });
    return this.#mutation(
      `/api/tool-clients/${encodeURIComponent(clientId)}/rotate`,
      toolClientCredentialResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  revokeToolClient(
    clientId: string,
    expectedRevision: number,
  ): Promise<ToolClient> {
    const request = toolClientRevisionRequestSchema.parse({ expectedRevision });
    return this.#mutation(
      `/api/tool-clients/${encodeURIComponent(clientId)}/revoke`,
      toolClientSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  createCodexTuiAdmission(threadId: string): Promise<CodexTuiAdmission> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/provider-features/codex.tui/terminal-admission`,
      codexTuiAdmissionSchema,
      { method: "POST", body: "{}" },
    );
  }

  getToolPolicyOptions(signal?: AbortSignal) {
    return this.#request("/api/tool-policies/options", { signal }, toolPolicyOptionsSchema);
  }

  async listToolPolicySets(signal?: AbortSignal): Promise<{ items: ToolPolicySet[] }> {
    const items = new Map<string,ToolPolicySet>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const page = await this.#request(`/api/tool-policies${query}`, { signal }, toolPolicySetListSchema);
      for (const policy of page.items) items.set(policy.id,policy);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error("The tool policy list did not advance.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return {items:[...items.values()]};
  }

  getToolPolicySet(policySetId: string, signal?: AbortSignal): Promise<ToolPolicySet> {
    return this.#request(`/api/tool-policies/${encodeURIComponent(policySetId)}`, { signal }, toolPolicySetSchema);
  }

  createToolPolicySet(input: ToolPolicyDefinition): Promise<{ policySet: ToolPolicySet }> {
    return this.#mutation("/api/tool-policies", toolPolicySetMutationResultSchema, { method: "POST", body: JSON.stringify(input) });
  }

  updateToolPolicySet(policySetId: string, input: ToolPolicyDefinition & { expectedRevision: number }): Promise<{ policySet: ToolPolicySet }> {
    return this.#mutation(`/api/tool-policies/${encodeURIComponent(policySetId)}`, toolPolicySetMutationResultSchema, { method: "PATCH", body: JSON.stringify(input) });
  }

  deleteToolPolicySet(policySetId: string, input: { expectedRevision: number }): Promise<{ deleted: true }> {
    return this.#mutation(`/api/tool-policies/${encodeURIComponent(policySetId)}`, deleteToolPolicySetResultSchema, { method: "DELETE", body: JSON.stringify(input) });
  }

  listToolPolicySelections(signal?: AbortSignal): Promise<{ items: ToolPolicySelectionSetting[] }> {
    return this.#request("/api/tool-policy-selections", { signal }, toolPolicySelectionListSchema);
  }

  setToolPolicySelection(input: { target: ToolPolicySelectionTarget; selection: ToolPolicySelection; expectedRevision: number }): Promise<{ setting: ToolPolicySelectionSetting }> {
    return this.#mutation("/api/tool-policy-selections", toolPolicySelectionMutationResultSchema, { method: "PUT", body: JSON.stringify(input) });
  }

  resolveToolPolicy(input: { targetId: string; agentId?: string; agentSelection?: ToolPolicySelection; threadSelection?: ToolPolicySelection }, signal?: AbortSignal): Promise<ToolPolicyPreview> {
    return this.#mutation("/api/tool-policies/resolve", toolPolicyPreviewSchema, { method: "POST", body: JSON.stringify(input), signal });
  }

  listSavedAgents(
    input: {
      readonly backendTypeId?: SavedAgentBackendTypeId;
      readonly targetId?: string;
      readonly nameSearch?: string;
      readonly cursor?: string;
      readonly pageSize?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<SavedAgentListPage> {
    const query = new URLSearchParams();
    if (input.backendTypeId) query.set("backendTypeId", input.backendTypeId);
    if (input.targetId) query.set("targetId", input.targetId);
    if (input.nameSearch) query.set("nameSearch", input.nameSearch);
    if (input.cursor) query.set("cursor", input.cursor);
    if (input.pageSize !== undefined) {
      query.set("pageSize", String(input.pageSize));
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.#request(
      `/api/agents${suffix}`,
      { signal: input.signal },
      savedAgentListPageSchema,
    );
  }

  getSavedAgent(agentId: string, signal?: AbortSignal): Promise<SavedAgent> {
    return this.#request(
      `/api/agents/${encodeURIComponent(agentId)}`,
      { signal },
      savedAgentSchema,
    );
  }

  getSavedAgentOptions(
    input: SavedAgentOptionsRequest,
    signal?: AbortSignal,
  ): Promise<SavedAgentOptionsResult> {
    return this.#mutation(
      "/api/agents/options",
      savedAgentOptionsResultSchema,
      {
        method: "POST",
        body: JSON.stringify(input),
        signal,
      },
    );
  }

  resolveSavedAgent(
    agentId: string,
    input: ResolveSavedAgentRequest,
    signal?: AbortSignal,
  ): Promise<ResolveSavedAgentResult> {
    return this.#mutation(
      `/api/agents/${encodeURIComponent(agentId)}/resolve`,
      resolveSavedAgentResultSchema,
      { method: "POST", body: JSON.stringify(input), signal },
    );
  }

  async createSavedAgent(input: CreateSavedAgentRequest): Promise<SavedAgent> {
    const result = await this.#mutation(
      "/api/agents",
      savedAgentMutationResultSchema,
      { method: "POST", body: JSON.stringify(input) },
    );
    return result.agent;
  }

  async updateSavedAgent(
    agentId: string,
    input: UpdateSavedAgentRequest,
  ): Promise<SavedAgent> {
    const result = await this.#mutation(
      `/api/agents/${encodeURIComponent(agentId)}`,
      savedAgentMutationResultSchema,
      { method: "PATCH", body: JSON.stringify(input) },
    );
    return result.agent;
  }

  deleteSavedAgent(
    agentId: string,
    input: DeleteSavedAgentRequest,
  ): Promise<SavedAgentDeleteResult> {
    return this.#mutation(
      `/api/agents/${encodeURIComponent(agentId)}`,
      savedAgentDeleteResultSchema,
      { method: "DELETE", body: JSON.stringify(input) },
    );
  }

  listThreadTemplates(
    input: {
      readonly cursor?: string;
      readonly pageSize?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ThreadTemplateListPage> {
    const query = new URLSearchParams();
    if (input.cursor) query.set("cursor", input.cursor);
    if (input.pageSize !== undefined)
      query.set("pageSize", String(input.pageSize));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.#request(
      `/api/thread-templates${suffix}`,
      { signal: input.signal },
      threadTemplateListPageSchema,
    );
  }

  getThreadTemplate(
    templateId: string,
    signal?: AbortSignal,
  ): Promise<ThreadTemplate> {
    return this.#request(
      `/api/thread-templates/${encodeURIComponent(templateId)}`,
      { signal },
      threadTemplateSchema,
    );
  }

  getEnvironmentVariablePreview(input: EnvironmentVariablesPreviewQuery, signal?: AbortSignal): Promise<EnvironmentVariablesPreviewResult> {
    const query = environmentVariablesPreviewQuerySchema.parse(input);
    const parameters = new URLSearchParams({ targetId: query.targetId });
    if (query.agentId) parameters.set("agentId", query.agentId);
    return this.#request(`/api/environment-variables/preview?${parameters}`, { signal }, environmentVariablesPreviewResultSchema);
  }

  async readTurnSummaryBodies(threadId: string, turns: ReadTurnSummaryBodiesRequest["turns"], signal: AbortSignal) {
    const body = readTurnSummaryBodiesRequestSchema.parse({ turns });
    const response = await this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/turn-summaries/bodies`, readTurnSummaryBodiesResultSchema,
      { method: "POST", body: JSON.stringify(body), signal },
    );
    if (response.results.length !== turns.length || response.results.some((row, index) =>
      row.turnId !== turns[index]!.turnId || row.revision !== turns[index]!.revision)) {
      throw new Error("The summary response did not match the requested turns and revisions.");
    }
    return response;
  }

  notifyTurn(threadId: string, turnId: string, expectedRecipientThreadId: string, mutationId: string) {
    const body = notifyTurnRequestSchema.parse({ mutationId, expectedRecipientThreadId });
    return this.#mutation(`/api/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/notify`,
      notifyTurnResultSchema, { method: "POST", body: JSON.stringify(body) });
  }

  getUsageAvailability(threadId: string, turnIds: readonly string[], signal?: AbortSignal): Promise<UsageAvailability> {
    const body=usageAvailabilityRequestSchema.parse({turnIds});
    return this.#mutation(`/api/threads/${encodeURIComponent(threadId)}/usage/turn-availability`,usageAvailabilitySchema,
      {method:"POST",body:JSON.stringify(body),signal});
  }

  getUsage(threadId: string, turnId: string | null = null, signal?: AbortSignal): Promise<UsageReport> {
    const suffix = turnId === null ? "" : `/turns/${encodeURIComponent(turnId)}`;
    return this.#request(`/api/threads/${encodeURIComponent(threadId)}/usage${suffix}`, { signal }, usageReportSchema);
  }

  /** One ended turn's stored completion text, filtered by the principal's current completion phases, for native voice replay. */
  readTurnReplySpeech(threadId: string, turnId: string, signal?: AbortSignal): Promise<TurnReplySpeech> {
    return this.#request(`/api/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/reply-speech`, { signal }, turnReplySpeechSchema);
  }

  /** Principal-wide usage aggregates; a database-only read sent as POST for its bounded body. */
  getUsageAnalytics(request: UsageAnalyticsRequest, signal?: AbortSignal): Promise<UsageAnalyticsResponse> {
    const body = usageAnalyticsRequestSchema.parse(request);
    return this.#mutation("/api/usage/analytics", usageAnalyticsResponseSchema, {method: "POST", body: JSON.stringify(body), signal});
  }

  /** One usage filter's choices, without recomputing the report. */
  getUsageFacets(request: UsageFacetRequest, signal?: AbortSignal): Promise<UsageFacetResponse> {
    const body = usageFacetRequestSchema.parse(request);
    return this.#mutation("/api/usage/facets", usageFacetResponseSchema, {method: "POST", body: JSON.stringify(body), signal});
  }

  getThreadDelegation(threadId: string, signal?: AbortSignal): Promise<DelegationSettings> {
    return this.#request(`/api/threads/${encodeURIComponent(threadId)}/delegation`, { signal }, delegationSettingsSchema);
  }

  setThreadDelegation(threadId: string, input: UpdateDelegation): Promise<DelegationSettings> {
    return this.#mutation(`/api/threads/${encodeURIComponent(threadId)}/delegation`, delegationSettingsSchema,
      { method: "PUT", body: JSON.stringify(updateDelegationSchema.parse(input)) });
  }

  getThreadEnvironmentVariables(threadId: string, signal?: AbortSignal): Promise<ThreadEnvironmentVariablesResult> {
    return this.#request(`/api/threads/${encodeURIComponent(threadId)}/environment-variables`, { signal }, threadEnvironmentVariablesResultSchema);
  }

  async createThreadTemplate(
    input: CreateThreadTemplateRequest,
  ): Promise<ThreadTemplate> {
    const result = await this.#mutation(
      "/api/thread-templates",
      threadTemplateMutationResultSchema,
      { method: "POST", body: JSON.stringify(input) },
    );
    return result.template;
  }

  async updateThreadTemplate(
    templateId: string,
    input: UpdateThreadTemplateRequest,
  ): Promise<ThreadTemplate> {
    const result = await this.#mutation(
      `/api/thread-templates/${encodeURIComponent(templateId)}`,
      threadTemplateMutationResultSchema,
      { method: "PATCH", body: JSON.stringify(input) },
    );
    return result.template;
  }

  deleteThreadTemplate(
    templateId: string,
    input: DeleteThreadTemplateRequest,
  ): Promise<ThreadTemplateDeleteResult> {
    return this.#mutation(
      `/api/thread-templates/${encodeURIComponent(templateId)}`,
      threadTemplateDeleteResultSchema,
      { method: "DELETE", body: JSON.stringify(input) },
    );
  }

  listWorkspaceFiles(
    workspaceId: string,
    input: {
      readonly rootId: WorkspaceFileRootId;
      readonly cursor?: string;
      readonly pageSize?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<WorkspaceFileListResult> {
    const parameters = new URLSearchParams({ rootId: input.rootId });
    if (input.cursor) parameters.set("cursor", input.cursor);
    if (input.pageSize !== undefined)
      parameters.set("pageSize", String(input.pageSize));
    const query = parameters.size > 0 ? `?${parameters.toString()}` : "";
    return this.#request(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files${query}`,
      { signal: input.signal },
      workspaceFileListResultSchema,
    );
  }

  listWorkspaceFileDirectory(
    workspaceId: string,
    input: {
      readonly rootId: WorkspaceFileRootId;
      readonly directory?: WorkspaceFileDirectoryPath;
      readonly cursor?: string;
      readonly pageSize?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<WorkspaceFileDirectoryResult> {
    const parameters = new URLSearchParams({
      rootId: input.rootId,
      directory: input.directory ?? "",
    });
    if (input.cursor) parameters.set("cursor", input.cursor);
    if (input.pageSize !== undefined)
      parameters.set("pageSize", String(input.pageSize));
    return this.#request(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/directory?${parameters.toString()}`,
      { signal: input.signal },
      workspaceFileDirectoryResultSchema,
    );
  }

  readWorkspaceFile(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    path: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileContentResult> {
    const parameters = new URLSearchParams({ rootId, path });
    return this.#request(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/content?${parameters.toString()}`,
      { signal },
      workspaceFileContentResultSchema,
    );
  }

  async prepareWorkspaceHtmlPreview(
    workspaceId: string,
    { signal, ...input }: WorkspaceHtmlPreviewRequest & { readonly signal?: AbortSignal },
  ): Promise<WorkspaceHtmlPreviewResult> {
    const request = workspaceHtmlPreviewRequestSchema.parse(input);
    const { file, preview } = await this.#mutation(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/html-preview`,
      workspaceHtmlPreviewResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
    if (file.rootId !== request.rootId || (file.availability === "available" &&
        (file.path !== request.path || (request.expectedRevision !== undefined &&
          file.revision !== request.expectedRevision)))) {
      throw new ApiError(502, "invalid_response", "The preview did not match the requested file.", true);
    }
    if (preview.kind === "ready" && this.#endpoint.baseUrl) {
      return { file, preview: { ...preview, url: new URL(preview.url, this.#endpoint.baseUrl).toString() } };
    }
    return { file, preview };
  }

  async prepareWorkspaceFileDownload(
    workspaceId: string,
    input: {
      readonly rootId: WorkspaceFileRootId;
      readonly path: string;
      readonly expectedRevision: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<PreparedDownload> {
    const parameters = new URLSearchParams({
      rootId: input.rootId,
      path: input.path,
      expectedRevision: input.expectedRevision,
    });
    const path = `/api/workspaces/${encodeURIComponent(workspaceId)}/files/download?${parameters.toString()}`;
    const url = resolveSedesServerUrl(this.#endpoint, path);
    const response = await this.#fetch(path, {
      method: "HEAD",
      credentials: endpointUsesCrossOriginTransport(this.#endpoint)
        ? "omit"
        : "same-origin",
      redirect: "error",
      headers: { Accept: "application/octet-stream" },
      signal: input.signal,
    });
    if (!response.ok) {
      throw workspaceFileDownloadPreflightError(response.status);
    }

    const contentDisposition = response.headers.get("Content-Disposition");
    const contentLengthText = response.headers.get("Content-Length");
    const contentType = response.headers.get("Content-Type");
    const revision = response.headers.get(SEDES_DOWNLOAD_REVISION_HEADER);
    const contentLength =
      contentLengthText === null ? Number.NaN : Number(contentLengthText);
    if (
      !contentDisposition ||
      contentDisposition.length > 2_048 ||
      !Number.isSafeInteger(contentLength) ||
      contentLength < 0 ||
      contentLength > WORKSPACE_FILE_MAX_DOWNLOAD_BYTES ||
      contentType !== "application/octet-stream" ||
      revision !== input.expectedRevision
    ) {
      throw new ApiError(
        502,
        "invalid_response",
        "The server returned invalid file download metadata.",
        true,
      );
    }
    return {
      url,
      serverOrigin: this.#endpoint.baseUrl ?? window.location.origin,
      contentDisposition,
      contentLength,
      revision,
    };
  }

  workspaceFileStatus(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileStatusResult> {
    return this.#request(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/status`,
      { signal },
      workspaceFileStatusResultSchema,
    );
  }

  saveWorkspaceFile(
    workspaceId: string,
    rawRequest: WorkspaceFileWriteRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileWriteResult> {
    const request = workspaceFileWriteRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/content`,
      workspaceFileWriteResultSchema,
      { method: "PUT", body: JSON.stringify(request), signal },
    );
  }

  listWorkspaceFileRoots(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileRootsResult> {
    return this.#request(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/file-roots`,
      { signal },
      workspaceFileRootsResultSchema,
    );
  }

  attachWorkspaceFileRoot(
    workspaceId: string,
    rawRequest: WorkspaceFileRootCreateRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileRootCreateResult> {
    const request = workspaceFileRootCreateRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/file-roots`,
      workspaceFileRootCreateResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  removeWorkspaceFileRoot(
    workspaceId: string,
    rootId: WorkspaceFileSupplementalRootId,
    rawRequest: WorkspaceFileRootDeleteRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileRootDeleteResult> {
    const request = workspaceFileRootDeleteRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/file-roots/${encodeURIComponent(rootId)}`,
      workspaceFileRootDeleteResultSchema,
      { method: "DELETE", body: JSON.stringify(request), signal },
    );
  }

  resolveWorkspaceFileLink(
    workspaceId: string,
    reference: WorkspaceFileLinkReference,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileLinkResolveResult> {
    const request = workspaceFileLinkResolveRequestSchema.parse({ reference });
    return this.#mutation(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/file-links/resolve`,
      workspaceFileLinkResolveResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  resolveThreadWorkspaceFileLink(
    threadId: string,
    reference: WorkspaceFileLinkReference,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileLinkResolveResult> {
    const request = workspaceFileLinkResolveRequestSchema.parse({ reference });
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/file-links/resolve`,
      workspaceFileLinkResolveResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  updateThreadPreferredWorktree(
    threadId: string,
    rawRequest: ThreadPreferredWorktreeUpdateRequest,
    signal?: AbortSignal,
  ): Promise<ThreadPreferredWorktreeUpdateResult> {
    const request =
      threadPreferredWorktreeUpdateRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/preferred-worktree`,
      threadPreferredWorktreeUpdateResultSchema,
      { method: "PUT", body: JSON.stringify(request), signal },
    );
  }

  deleteLinkedWorktree(
    workspaceId: string,
    rootId: WorkspaceFileLinkedWorktreeRootId,
    rawRequest: WorkspaceLinkedWorktreeDeleteRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceLinkedWorktreeDeleteResult> {
    const request =
      workspaceLinkedWorktreeDeleteRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/linked-worktrees/${encodeURIComponent(rootId)}`,
      workspaceLinkedWorktreeDeleteResultSchema,
      { method: "DELETE", body: JSON.stringify(request), signal },
    );
  }

  listWorkspaceDiffRepositories(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffRepositoriesResult> {
    return this.#request(
      this.#workspaceDiffUrl(workspaceId, rootId, "repositories"),
      { signal },
      workspaceDiffRepositoriesResultSchema,
    );
  }

  listWorkspaceDiffRefs(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    rawQuery: WorkspaceDiffRefCatalogQuery,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffRefCatalogResult> {
    const query = workspaceDiffRefCatalogQuerySchema.parse(rawQuery);
    const parameters = new URLSearchParams({
      repositoryId: query.repositoryId,
      pageSize: String(query.pageSize),
    });
    if (query.history) parameters.set("history", query.history);
    if (query.resolveRef) parameters.set("resolveRef", query.resolveRef);
    if (query.resolveCommit) parameters.set("resolveCommit", query.resolveCommit);
    return this.#request(
      `${this.#workspaceDiffUrl(workspaceId, rootId, "refs")}?${parameters.toString()}`,
      { signal },
      workspaceDiffRefCatalogResultSchema,
    );
  }

  createWorkspaceDiffComparison(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    rawRequest: WorkspaceDiffComparisonCreateRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffComparisonCreateResult> {
    const request =
      workspaceDiffComparisonCreateRequestSchema.parse(rawRequest);
    return this.#mutation(
      this.#workspaceDiffUrl(workspaceId, rootId, "comparisons"),
      workspaceDiffComparisonCreateResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  listWorkspaceDiffChangedFiles(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    rawQuery: WorkspaceDiffChangedFilesQuery,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffChangedFilesResult> {
    const query = workspaceDiffChangedFilesQuerySchema.parse(rawQuery);
    const parameters = new URLSearchParams({
      comparisonId: query.comparisonId,
      fingerprint: query.fingerprint,
      pageSize: String(query.pageSize),
    });
    if (query.after) parameters.set("after", query.after);
    return this.#request(
      `${this.#workspaceDiffUrl(workspaceId, rootId, "files")}?${parameters.toString()}`,
      { signal },
      workspaceDiffChangedFilesResultSchema,
    );
  }

  readWorkspaceDiffPatch(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    rawRequest: WorkspaceDiffFileRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffPatchResult> {
    const request = workspaceDiffFileRequestSchema.parse(rawRequest);
    const parameters = new URLSearchParams(request);
    return this.#request(
      `${this.#workspaceDiffUrl(workspaceId, rootId, "patch")}?${parameters.toString()}`,
      { signal },
      workspaceDiffPatchResultSchema,
    );
  }

  readWorkspaceDiffFileContent(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    rawRequest: WorkspaceDiffFileContentRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffFileContentResult> {
    const request = workspaceDiffFileContentRequestSchema.parse(rawRequest);
    const parameters = new URLSearchParams(request);
    return this.#request(
      `${this.#workspaceDiffUrl(workspaceId, rootId, "content")}?${parameters.toString()}`,
      { signal },
      workspaceDiffFileContentResultSchema,
    );
  }

  listWorkspaceDiffReviews(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    rawQuery: WorkspaceDiffReviewListQuery,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReviewListResult> {
    const query = workspaceDiffReviewListQuerySchema.parse(rawQuery);
    const parameters = new URLSearchParams(query);
    return this.#request(
      `${this.#workspaceDiffUrl(workspaceId, rootId, "reviews")}?${parameters.toString()}`,
      { signal },
      workspaceDiffReviewListResultSchema,
    );
  }

  listWorkspaceDiffReviewHistory(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    rawQuery: WorkspaceDiffReviewRepositoryListQuery,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReviewListResult> {
    const query = workspaceDiffReviewRepositoryListQuerySchema.parse(rawQuery);
    const parameters = new URLSearchParams(query);
    return this.#request(
      `${this.#workspaceDiffUrl(workspaceId, rootId, "review-history")}?${parameters.toString()}`,
      { signal },
      workspaceDiffReviewListResultSchema,
    );
  }

  openWorkspaceDiffReview(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    rawRequest: WorkspaceDiffReviewOpenRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReview> {
    const request = workspaceDiffReviewOpenRequestSchema.parse(rawRequest);
    return this.#mutation(
      this.#workspaceDiffUrl(workspaceId, rootId, "reviews"),
      workspaceDiffReviewSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  updateWorkspaceDiffReview(
    reviewId: string,
    rawRequest: WorkspaceDiffReviewUpdateRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReview> {
    const request = workspaceDiffReviewUpdateRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/workspace-diff-reviews/${encodeURIComponent(reviewId)}`,
      workspaceDiffReviewSchema,
      { method: "PATCH", body: JSON.stringify(request), signal },
    );
  }

  listWorkspaceDiffReviewComments(
    reviewId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReviewCommentsResult> {
    return this.#request(
      `/api/workspace-diff-reviews/${encodeURIComponent(reviewId)}/comments`,
      { signal },
      workspaceDiffReviewCommentsResultSchema,
    );
  }

  createWorkspaceDiffReviewComment(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    reviewId: string,
    rawRequest: WorkspaceDiffReviewCommentCreateRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReviewMutationResult> {
    const request =
      workspaceDiffReviewCommentCreateRequestSchema.parse(rawRequest);
    return this.#mutation(
      `${this.#workspaceDiffUrl(workspaceId, rootId, "reviews")}/${encodeURIComponent(reviewId)}/comments`,
      workspaceDiffReviewMutationResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  updateWorkspaceDiffReviewComment(
    reviewId: string,
    commentId: string,
    rawRequest: WorkspaceDiffReviewCommentUpdateRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReviewMutationResult> {
    const request =
      workspaceDiffReviewCommentUpdateRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/workspace-diff-reviews/${encodeURIComponent(reviewId)}/comments/${encodeURIComponent(commentId)}`,
      workspaceDiffReviewMutationResultSchema,
      { method: "PATCH", body: JSON.stringify(request), signal },
    );
  }

  deleteWorkspaceDiffReviewComment(
    reviewId: string,
    commentId: string,
    rawRequest: WorkspaceDiffReviewCommentDeleteRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReviewMutationResult> {
    const request =
      workspaceDiffReviewCommentDeleteRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/workspace-diff-reviews/${encodeURIComponent(reviewId)}/comments/${encodeURIComponent(commentId)}`,
      workspaceDiffReviewMutationResultSchema,
      { method: "DELETE", body: JSON.stringify(request), signal },
    );
  }

  listWorkspaceDiffReviewedFiles(
    reviewId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReviewedFilesResult> {
    return this.#request(
      `/api/workspace-diff-reviews/${encodeURIComponent(reviewId)}/reviewed-files`,
      { signal },
      workspaceDiffReviewedFilesResultSchema,
    );
  }

  setWorkspaceDiffReviewedFile(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    reviewId: string,
    rawRequest: WorkspaceDiffReviewedFileSetRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffReviewedFileMutationResult> {
    const request = workspaceDiffReviewedFileSetRequestSchema.parse(rawRequest);
    return this.#mutation(
      `${this.#workspaceDiffUrl(workspaceId, rootId, "reviews")}/${encodeURIComponent(reviewId)}/reviewed-files`,
      workspaceDiffReviewedFileMutationResultSchema,
      { method: "PUT", body: JSON.stringify(request), signal },
    );
  }

  #workspaceDiffUrl(
    workspaceId: string,
    rootId: WorkspaceFileRootId,
    operation:
      | "repositories"
      | "refs"
      | "comparisons"
      | "files"
      | "patch"
      | "content"
      | "reviews"
      | "review-history",
  ): string {
    return `/api/workspaces/${encodeURIComponent(workspaceId)}/file-roots/${encodeURIComponent(rootId)}/diff/${operation}`;
  }

  codexTuiWebSocketUrl(): string {
    return resolveSedesServerWebSocketUrl(
      this.#endpoint,
      "/api/provider-feature-terminal",
    );
  }

  terminalWebSocketUrl(): string {
    return resolveSedesServerWebSocketUrl(
      this.#endpoint,
      TERMINAL_WEBSOCKET_PATH,
    );
  }

  listTerminals(
    threadId: string,
    signal?: AbortSignal,
  ): Promise<TerminalListResult> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/terminals`,
      { signal },
      terminalListResultSchema,
    );
  }

  createTerminal(
    threadId: string,
    rawRequest: CreateTerminalRequest,
    signal?: AbortSignal,
  ): Promise<{ readonly terminal: TerminalResource | null }> {
    const request = createTerminalRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/terminals`,
      terminalMutationResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  readTerminal(
    terminalId: string,
    signal?: AbortSignal,
  ): Promise<TerminalResource> {
    return this.#request(
      `/api/terminals/${encodeURIComponent(terminalId)}`,
      { signal },
      terminalResourceSchema,
    );
  }

  createTerminalAdmission(
    terminalId: string,
    rawRequest: CreateTerminalAdmissionRequest,
    signal?: AbortSignal,
  ): Promise<TerminalAdmission> {
    const request = createTerminalAdmissionRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/terminals/${encodeURIComponent(terminalId)}/admissions`,
      terminalAdmissionSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  renameTerminal(
    terminalId: string,
    rawRequest: {
      readonly mutationId: string;
      readonly expectedRevision: number;
      readonly displayName: string;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly terminal: TerminalResource | null }> {
    const request = renameTerminalRequestSchema.parse(rawRequest);
    return this.#terminalMutation(terminalId, "rename", request, signal);
  }

  endTerminal(
    terminalId: string,
    rawRequest: {
      readonly mutationId: string;
      readonly expectedRevision: number;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly terminal: TerminalResource | null }> {
    const request = terminalMutationRequestSchema.parse(rawRequest);
    return this.#terminalMutation(terminalId, "end", request, signal);
  }

  deleteTerminal(
    terminalId: string,
    rawRequest: {
      readonly mutationId: string;
      readonly expectedRevision: number;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly terminal: TerminalResource | null }> {
    const request = terminalMutationRequestSchema.parse(rawRequest);
    return this.#terminalMutation(terminalId, "delete", request, signal);
  }

  #terminalMutation(
    terminalId: string,
    action: "rename" | "end" | "delete",
    request: unknown,
    signal?: AbortSignal,
  ): Promise<{ readonly terminal: TerminalResource | null }> {
    return this.#mutation(
      `/api/terminals/${encodeURIComponent(terminalId)}/actions/${action}`,
      terminalMutationResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  operateThread(
    threadId: string,
    rawOperation: Exclude<ThreadApplicationOperation, { kind: "deliver" | "resume_queue" }>
      | Omit<Extract<ThreadApplicationOperation, { kind: "deliver" }>, "origin">
      | Omit<Extract<ThreadApplicationOperation, { kind: "resume_queue" }>, "origin">,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ThreadApplicationMutationResult> {
    if ("origin" in rawOperation) return Promise.reject(new ApiError(400, "bad_request", "Input attribution comes from client registration.", false));
    const operation = threadApplicationOperationSchema.parse(rawOperation);
    return this.#mutation<ThreadApplicationMutationResult>(
      `/api/threads/${encodeURIComponent(threadId)}/operations`,
      operation.kind === "deliver" || (operation.kind === "resume_queue" && operation.action === "append")
        ? threadDeliveryMutationResultSchema
        : operation.kind === "cancel_queued_input" ||
            operation.kind === "retry_agent_result" ||
            operation.kind === "steer_queued_input"
          ? threadQueueMutationResultSchema
          : threadApplicationMutationResultSchema,
      { method: "POST", body: JSON.stringify(operation), signal: options.signal },
    );
  }

  readQueuedInput(
    threadId: string,
    queuedInputId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<QueuedInputPresentation> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/queued-inputs/${encodeURIComponent(queuedInputId)}`,
      { signal: options?.signal },
      queuedInputPresentationSchema,
    );
  }

  listSkills(threadId: string, options: ListComposerSkillsQuery): Promise<ComposerSkillCatalog> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/skills?refresh=${options.refresh}`,
      { cache: "no-store" },
      composerSkillCatalogSchema,
    );
  }

  forkThread(
    threadId: string,
    rawRequest: ForkThreadRequest,
  ): Promise<ForkThreadResult> {
    const request = forkThreadRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/forks`,
      forkThreadResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  updateThreadLineagePlacement(
    threadId: string,
    input: {
      readonly mode: "nested_under_source" | "top_level";
      readonly expectedRevision: number;
      readonly mutationId: string;
    },
  ): Promise<NormalizedThreadLineagePlacement> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/lineage/placement`,
      normalizedThreadLineagePlacementSchema,
      { method: "PATCH", body: JSON.stringify(input) },
    );
  }

  async readThread(threadId: string, signal?: AbortSignal) {
    const snapshot = await this.#request(
      `/api/threads/${encodeURIComponent(threadId)}?activityDetail=summary`,
      { signal, cache: "no-store" },
      normalizedThreadSnapshotSchema,
    );
    if (snapshot.thread.id !== threadId) throw new Error("The returned thread did not match the requested thread.");
    return snapshot;
  }

  async readThreadSummary(threadId: string, signal?: AbortSignal): Promise<NormalizedApplicationThreadSummary> {
    const summary = await this.#request(`/api/threads/${encodeURIComponent(threadId)}/summary`, { signal }, normalizedApplicationThreadSummarySchema);
    if (summary.id !== threadId) throw new Error("The returned summary did not match the requested thread.");
    return summary;
  }

  searchThreads(input: ThreadSearchInput, signal: AbortSignal) {
    const body = threadSearchRequestSchema.parse(input);
    return this.#mutation("/api/threads/search", threadSearchPageSchema, {
      method: "POST", cache: "no-store", body: JSON.stringify(body), signal,
    });
  }

  listMentionCandidates(threadId: string, input: ListMentionCandidatesQuery, signal?: AbortSignal) {
    const parameters = new URLSearchParams({ scope: input.scope });
    if (input.query) parameters.set("query", input.query);
    if (input.cursor) parameters.set("cursor", input.cursor);
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/mention-candidates?${parameters}`,
      { signal, cache: "no-store" },
      mentionCandidatePageSchema,
    );
  }

  listThreadDescendants(
    threadId: string,
    input: { readonly cursor?: string; readonly pageSize?: number } = {},
    signal?: AbortSignal,
  ): Promise<NormalizedThreadDescendantsPage> {
    const parameters = new URLSearchParams();
    if (input.cursor) parameters.set("cursor", input.cursor);
    parameters.set("pageSize", String(input.pageSize ?? 50));
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/descendants?${parameters.toString()}`,
      { signal, cache: "no-store" },
      normalizedThreadDescendantsPageSchema,
    );
  }

  loadOlderHistory(
    threadId: string,
    cursor: string,
    limit: LoadThreadHistoryRequest["limit"],
    activityDetail: ActivityDetailMode,
  ): Promise<ThreadEventEnvelope> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/history`,
      threadEventEnvelopeSchema,
      {
        method: "POST",
        body: JSON.stringify({ cursor, limit, activityDetail }),
      },
    );
  }

  async seekHistoryTurn(
    threadId: string,
    turnId: string,
    activityDetail: ActivityDetailMode,
  ): Promise<ThreadHistorySeekResult> {
    const result = await this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/history/seek`,
      threadHistorySeekResultSchema,
      {
        method: "POST",
        body: JSON.stringify({ turnId, activityDetail }),
      },
    );
    if (result.targetTurnId !== turnId) {
      throw new Error(
        "The targeted history response did not match the requested turn.",
      );
    }
    return result;
  }

  listQuestionRequests(
    threadId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<QuestionRequestsResult> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/questions`,
      options?.signal ? { signal: options.signal } : {},
      questionRequestsResultSchema,
    );
  }

  listQuestionStatuses(
    threadId: string,
    sourceItemIds: string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<QuestionStatusesResult> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/question-statuses`,
      questionStatusesResultSchema,
      {
        method: "POST",
        body: JSON.stringify({ sourceItemIds }),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
  }

  respondToQuestion(
    threadId: string,
    questionId: string,
    input: RespondToQuestionRequest,
  ): Promise<RespondToQuestionResult> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/questions/${encodeURIComponent(questionId)}/respond`,
      respondToQuestionResultSchema,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  dismissQuestion(
    threadId: string,
    questionId: string,
    input: DismissQuestionRequest,
  ): Promise<QuestionRequestsResult> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/questions/${encodeURIComponent(questionId)}/dismiss`,
      questionRequestsResultSchema,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  listTurnBookmarks(
    threadId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ListTurnBookmarksResult> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/bookmarks`,
      options?.signal ? { signal: options.signal } : {},
      listTurnBookmarksResultSchema,
    );
  }

  setTurnBookmark(
    threadId: string,
    turnId: string,
    input: SetTurnBookmarkRequest,
  ): Promise<SetTurnBookmarkResult> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/bookmarks/${encodeURIComponent(turnId)}`,
      setTurnBookmarkResultSchema,
      { method: "PATCH", body: JSON.stringify(input) },
    );
  }

  listProjects(signal?: AbortSignal): Promise<ListProjectsResult> {
    return this.#request("/api/projects", { signal }, listProjectsResultSchema);
  }

  renameProject(projectId: string, input: RenameProjectRequest): Promise<ProjectSummary> {
    const request = renameProjectRequestSchema.parse(input);
    return this.#mutation(`/api/projects/${encodeURIComponent(projectId)}`, projectSummarySchema,
      { method: "PATCH", body: JSON.stringify(request) });
  }

  /**
   * Removes the project with every active location. A refusal lists every
   * blocker as a {@link ProjectRemovalBlockedApiError}.
   */
  removeProject(projectId: string, input: RemoveProjectRequest): Promise<ProjectSummary> {
    const request = removeProjectRequestSchema.parse(input);
    return this.#mutation(`/api/projects/${encodeURIComponent(projectId)}/remove`, projectSummarySchema,
      { method: "POST", body: JSON.stringify(request) });
  }

  /** Restores the project, then each requested location, reporting each one. */
  restoreProject(projectId: string, input: RestoreProjectRequest): Promise<RestoreProjectResult> {
    const request = restoreProjectRequestSchema.parse(input);
    return this.#mutation(`/api/projects/${encodeURIComponent(projectId)}/restore`, restoreProjectResultSchema,
      { method: "POST", body: JSON.stringify(request) });
  }

  /** Moves every location into the target and deletes the source; the response is the target. */
  mergeProject(projectId: string, input: MergeProjectRequest): Promise<ProjectSummary> {
    const request = mergeProjectRequestSchema.parse(input);
    return this.#mutation(`/api/projects/${encodeURIComponent(projectId)}/merge`, projectSummarySchema,
      { method: "POST", body: JSON.stringify(request) });
  }

  /** Removes one location; the response is its project. */
  removeLocation(workspaceId: string, input: RemoveLocationRequest): Promise<ProjectSummary> {
    const request = removeLocationRequestSchema.parse(input);
    return this.#mutation(`/api/workspaces/${encodeURIComponent(workspaceId)}/remove`, projectSummarySchema,
      { method: "POST", body: JSON.stringify(request) });
  }

  /** Moves one location into another or a new project; the response is its new project. */
  moveLocation(workspaceId: string, input: MoveLocationRequest): Promise<ProjectSummary> {
    const request = moveLocationRequestSchema.parse(input);
    return this.#mutation(`/api/workspaces/${encodeURIComponent(workspaceId)}/move`, projectSummarySchema,
      { method: "POST", body: JSON.stringify(request) });
  }

  /**
   * Adds a directory as a location, or selects or restores the location it
   * already is. A directory in another or a removed project is refused with a
   * {@link LocationConflictApiError}.
   */
  openWorkspace(path: string, environmentId: string, project: ProjectAssignment): Promise<OpenWorkspaceResult> {
    const request = openWorkspaceRequestSchema.parse({ path, environmentId, project });
    return this.#mutation(
      "/api/workspaces/open",
      openWorkspaceResultSchema,
      {
        method: "POST",
        body: JSON.stringify(request),
      },
    );
  }

  browseExecutionEnvironmentDirectories(
    environmentId: string,
    rawRequest: DirectoryBrowseRequest,
    signal?: AbortSignal,
  ): Promise<DirectoryBrowseResult> {
    const request = directoryBrowseRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/execution-environments/${encodeURIComponent(environmentId)}/directories/browse`,
      directoryBrowseResultSchema,
      { method: "POST", body: JSON.stringify(request), signal },
    );
  }

  /** Restores or revalidates a known location; it never changes project. */
  reopenWorkspace(workspaceId: string): Promise<OpenWorkspaceResult> {
    return this.#mutation(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/open`,
      openWorkspaceResultSchema,
      { method: "POST" },
    );
  }

  createThread(rawRequest: CreateThreadRequest): Promise<CreateThreadResult> {
    const request = createThreadRequestSchema.parse(rawRequest);
    return this.#mutation("/api/threads", createThreadResultSchema, {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  createThreadFromSettings(
    sourceThreadId: string,
    rawRequest: CreateThreadFromSettingsRequest,
  ): Promise<CreateThreadResult> {
    const request = createThreadFromSettingsRequestSchema.parse(rawRequest);
    return this.#mutation(
      `/api/threads/${encodeURIComponent(sourceThreadId)}/configuration-copies`,
      createThreadResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  /**
   * `keepalive` lets a save issued while the page is being hidden or unloaded
   * outlive the document. Browsers cap keepalive bodies at 64 KiB, so a larger
   * draft is sent as an ordinary request.
   */
  saveDraft(
    threadId: string,
    draft: NormalizedDraft,
    options: { readonly keepalive?: boolean } = {},
  ): Promise<NormalizedDraft> {
    const body = JSON.stringify({
      text: draft.text,
      ...(draft.selectedSkillId
        ? { selectedSkillId: draft.selectedSkillId }
        : {}),
      contextExcerpts: draft.contextExcerpts,
      attachmentIds: draft.attachments.map(({ id }) => id),
      taskReferenceIds: draft.taskReferences.map(({ taskId }) => taskId),
      expectedRevision: draft.revision,
    });
    const keepalive =
      options.keepalive === true &&
      new TextEncoder().encode(body).byteLength <= KEEPALIVE_BODY_LIMIT_BYTES;
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/draft`,
      normalizedDraftSchema,
      { method: "PUT", body, ...(keepalive ? { keepalive: true } : {}) },
    );
  }

  uploadComposerAttachment(
    threadId: string,
    attachmentId: string,
    file: File,
    signal?: AbortSignal,
  ): Promise<ComposerAttachmentDescriptor> {
    const query = new URLSearchParams({ fileName: file.name });
    if (file.type) query.set("declaredMediaType", file.type);
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/composer-attachments/${encodeURIComponent(attachmentId)}?${query.toString()}`,
      putComposerAttachmentResultSchema,
      {
        method: "PUT",
        body: file,
        headers: { "Content-Type": "application/octet-stream" },
        signal,
      },
    ).then(({ attachment }) => attachment);
  }

  async loadComposerAttachmentContent(
    threadId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    return this.#loadImageContent(
      `/api/threads/${encodeURIComponent(threadId)}/composer-attachments/${encodeURIComponent(attachmentId)}/content`,
      signal,
    );
  }

  async loadOutputArtifactContent(
    threadId: string,
    artifactId: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    return this.#loadImageContent(
      `/api/threads/${encodeURIComponent(threadId)}/output-artifacts/${encodeURIComponent(artifactId)}/content`,
      signal,
    );
  }

  listThreadPages(threadId: string, options: PageListOptions = {}): Promise<PageRevisionPage> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/pages${pageListQuery(options)}`,
      { signal: options.signal }, pageRevisionPageSchema,
    );
  }

  listPageRevisions(threadId: string, pageId: string, options: PageListOptions = {}): Promise<PageRevisionPage> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/pages/${encodeURIComponent(pageId)}/revisions${pageListQuery(options)}`,
      { signal: options.signal }, pageRevisionPageSchema,
    );
  }

  async getPageRevision(threadId: string, pageId: string, revision: number, signal?: AbortSignal): Promise<PageRevision> {
    const result = await this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/pages/${encodeURIComponent(pageId)}/revisions/${revision}`,
      { signal }, z.strictObject({ page: pageRevisionSchema }),
    );
    return result.page;
  }

  async preparePageDownload(threadId: string, page: PageRevision, signal?: AbortSignal): Promise<PreparedPageDownload> {
    if (page.threadId !== threadId)
      throw new Error("This page does not belong to the selected thread.");
    const path = `/api/threads/${encodeURIComponent(threadId)}/pages/${encodeURIComponent(page.pageId)}/revisions/${page.revision}/download`;
    const response = await this.#fetch(path, {
      method: "HEAD",
      credentials: endpointUsesCrossOriginTransport(this.#endpoint) ? "omit" : "same-origin",
      redirect: "error",
      headers: { Accept: "application/octet-stream" },
      signal,
    });
    if (!response.ok)
      throw new ApiError(response.status, "page_download_unavailable", "This page could not be prepared for download.", response.status >= 500);
    const contentDisposition = response.headers.get("Content-Disposition");
    const contentLengthText = response.headers.get("Content-Length");
    const contentLength = contentLengthText === null ? Number.NaN : Number(contentLengthText);
    const revision = response.headers.get(SEDES_DOWNLOAD_REVISION_HEADER);
    const suggestedFileName = pageDownloadFileName(page.title, page.revision);
    if (response.status !== 200 || response.redirected ||
        !contentDisposition || contentDisposition.length > 1_024 ||
        contentDisposition !== attachmentContentDisposition("attachment", suggestedFileName) ||
        !/^(?:0|[1-9][0-9]*)$/.test(contentLengthText ?? "") ||
        !Number.isSafeInteger(contentLength) || contentLength !== page.byteSize + 3 ||
        contentLength > PAGE_DOWNLOAD_MAX_BYTES ||
        response.headers.get("Content-Type") !== "application/octet-stream" ||
        revision !== page.sha256)
      throw new ApiError(502, "invalid_response", "The server returned invalid HTML download metadata.", true);
    return {
      url: resolveSedesServerUrl(this.#endpoint, path),
      serverOrigin: this.#endpoint.baseUrl ?? window.location.origin,
      suggestedFileName,
      contentDisposition,
      contentLength,
      revision,
    };
  }

  async createPageRenderAdmission(threadId: string, pageId: string, revision: number, signal?: AbortSignal): Promise<PageRenderAdmission> {
    const result = await this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/pages/${encodeURIComponent(pageId)}/revisions/${revision}/render-token`,
      z.strictObject({ url: z.string().regex(/^\/page-render\/[A-Za-z0-9_-]+$/), expiresAt: z.iso.datetime() }),
      { method: "POST", body: "{}", signal },
    );
    return {
      ...result,
      url: this.#endpoint.baseUrl ? new URL(result.url, this.#endpoint.baseUrl).toString() : result.url,
    };
  }

  async submitDirectInput(threadId: string, request: Omit<DirectInputRequest, "origin">, signal?: AbortSignal): Promise<DirectInputReceipt> {
    const body = directInputRequestBodySchema.parse(request);
    const receipt = await this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/inputs`, directInputReceiptSchema,
      { method: "POST", body: JSON.stringify(body), signal },
    );
    if (receipt.threadId !== threadId || receipt.mutationId !== request.mutationId)
      throw new ApiError(502, "invalid_response", "The input receipt did not match this response.", true);
    return receipt;
  }

  async readDirectInputReceipt(threadId: string, mutationId: string, signal?: AbortSignal): Promise<DirectInputReceiptLookup> {
    const result = await this.#request(
      `/api/input-receipts/${encodeURIComponent(mutationId)}`, { signal }, directInputReceiptLookupSchema,
    );
    if (result.status === "found" && (result.receipt.threadId !== threadId || result.receipt.mutationId !== mutationId))
      throw new ApiError(502, "invalid_response", "The input receipt did not match this response.", true);
    return result;
  }

  async readAbandonedInputOperations(threadId: string, operationIds: readonly string[], signal?: AbortSignal): Promise<AbandonedInputOperationsResult> {
    const body = abandonedInputOperationsRequestSchema.parse({ operationIds });
    const result = await this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/abandoned-input-operations`, abandonedInputOperationsResultSchema,
      { method: "POST", body: JSON.stringify(body), signal },
    );
    if (result.threadId !== threadId || result.abandonedOperationIds.some(id => !body.operationIds.includes(id))) {
      throw new ApiError(502, "invalid_response", "The abandoned input operations did not match this lookup.", true);
    }
    return result;
  }

  async #loadImageContent(path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.#fetch(path, {
      method: "GET",
      credentials: endpointUsesCrossOriginTransport(this.#endpoint)
        ? "omit"
        : "same-origin",
      redirect: "error",
      headers: {
        Accept: "image/png, image/jpeg, image/gif, image/webp",
      },
      signal,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => undefined)) as unknown;
      const parsed = apiErrorSchema.safeParse(body);
      if (!parsed.success) {
        throw new ApiError(
          response.status,
          "invalid_response",
          "The server returned an invalid normalized error response.",
          true,
          parsed.error.flatten(),
        );
      }
      throw new ApiError(
        response.status,
        parsed.data.error.code,
        parsed.data.error.message,
        parsed.data.error.retryable,
        parsed.data.error.toolPolicyIssue,
      );
    }
    return response.blob();
  }

  createStash(
    threadId: string,
    expectedDraftRevision: number,
    mutationId: string,
  ): Promise<{ draft: NormalizedDraft; stashes: NormalizedStash[] }> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/stashes`,
      compositionResponseSchema,
      {
        method: "POST",
        body: JSON.stringify({ expectedDraftRevision, mutationId }),
      },
    );
  }

  restoreStash(
    threadId: string,
    stashId: string,
    expectedDraftRevision: number,
    mutationId: string,
  ): Promise<{ draft: NormalizedDraft; stashes: NormalizedStash[] }> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/stashes/${encodeURIComponent(stashId)}/restore`,
      compositionResponseSchema,
      {
        method: "POST",
        body: JSON.stringify({ expectedDraftRevision, mutationId }),
      },
    );
  }

  deleteStash(
    threadId: string,
    stashId: string,
  ): Promise<{ stashes: NormalizedStash[] }> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/stashes/${encodeURIComponent(stashId)}`,
      stashesResponseSchema,
      { method: "DELETE" },
    );
  }

  listWorkpads(request: ListWorkpadsRequest) {
    const query = new URLSearchParams({ scopeKind: request.scope.kind });
    if (request.scope.kind === "project") query.set("projectId", request.scope.projectId);
    if (request.scope.kind === "thread") query.set("threadId", request.scope.threadId);
    for (const key of ["scopeMode", "query", "archived", "limit", "cursor"] as const) {
      if (request[key] !== undefined) query.set(key, String(request[key]));
    }
    // The server's default (most recently updated first) needs no parameter,
    // so a default list request reads as it always has.
    if (request.sort !== undefined && request.sort !== "updated") query.set("sort", request.sort);
    return this.#request(`/api/workpads?${query}`, {}, workpadListPageSchema);
  }

  /** Active and archived counts for each Workpads view of a thread and its project. */
  getWorkpadCounts(request: WorkpadCountsRequest) {
    const query = new URLSearchParams();
    if (request.threadId !== undefined) query.set("threadId", request.threadId);
    if (request.projectId !== undefined) query.set("projectId", request.projectId);
    const search = query.toString();
    return this.#request(`/api/workpads/counts${search ? `?${search}` : ""}`, {}, workpadCountsSchema);
  }

  async getWorkpad(id: string) {
    return (await this.#request(`/api/workpads/${encodeURIComponent(id)}`, {}, z.object({ workpad: workpadSchema }))).workpad;
  }

  async createWorkpad(request: CreateWorkpadRequest) {
    return (await this.#mutation("/api/workpads", z.object({ workpad: workpadSchema }), { method: "POST", body: JSON.stringify(request) })).workpad;
  }

  async updateWorkpad(id: string, request: UpdateWorkpadRequest) {
    return (await this.#mutation(`/api/workpads/${encodeURIComponent(id)}`, z.object({ workpad: workpadSchema }), { method: "PATCH", body: JSON.stringify(request) })).workpad;
  }

  /** Permanently deletes a workpad with its revisions and draft. */
  async deleteWorkpad(id: string): Promise<void> {
    await this.#mutation(`/api/workpads/${encodeURIComponent(id)}`, z.unknown(), { method: "DELETE" });
  }

  listWorkpadRevisions(id: string, cursor?: string) {
    return this.#request(`/api/workpads/${encodeURIComponent(id)}/revisions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, {}, workpadRevisionPageSchema);
  }

  async getWorkpadRevision(id: string, revision: number) {
    return (await this.#request(`/api/workpads/${encodeURIComponent(id)}/revisions/${revision}`, {}, z.object({ revision: workpadRevisionSchema }))).revision;
  }

  async getWorkpadDraft(id: string) {
    return (await this.#request(`/api/workpads/${encodeURIComponent(id)}/draft`, {}, z.object({ draft: workpadDraftSchema }))).draft;
  }

  async saveWorkpadDraft(id: string, request: SaveWorkpadDraftRequest) {
    return (await this.#mutation(`/api/workpads/${encodeURIComponent(id)}/draft`, z.object({ draft: workpadDraftSchema }), { method: "PUT", body: JSON.stringify(request) })).draft;
  }

  async discardWorkpadDraft(id: string, expectedRevision: number) {
    return (await this.#mutation(`/api/workpads/${encodeURIComponent(id)}/draft`, z.object({ draft: workpadDraftSchema }), { method: "DELETE", body: JSON.stringify({ expectedRevision }) })).draft;
  }

  commitWorkpadDraft(id: string, request: CommitWorkpadDraftRequest) {
    return this.#mutation(`/api/workpads/${encodeURIComponent(id)}/draft/commit`, z.object({ workpad: workpadSchema, draft: workpadDraftSchema }), { method: "POST", body: JSON.stringify(request) });
  }

  async createTask(request: CreateTaskRequest): Promise<Task> {
    const result = await this.#mutation(
      "/api/tasks",
      taskMutationResultSchema,
      {
        method: "POST",
        body: JSON.stringify(request),
      },
    );
    return result.task;
  }

  async updateTask(taskId: string, request: UpdateTaskRequest): Promise<Task> {
    const result = await this.#mutation(
      `/api/tasks/${encodeURIComponent(taskId)}`,
      taskMutationResultSchema,
      { method: "PATCH", body: JSON.stringify(request) },
    );
    return result.task;
  }

  async moveTask(taskId: string, request: MoveTaskRequest): Promise<Task> {
    const result = await this.#mutation(
      `/api/tasks/${encodeURIComponent(taskId)}/move`,
      taskMutationResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
    return result.task;
  }

  async deleteTask(taskId: string): Promise<void> {
    await this.#mutation(
      `/api/tasks/${encodeURIComponent(taskId)}`,
      z.unknown(),
      { method: "DELETE" },
    );
  }

  async mutateInventory(threadId: string, mutation: unknown): Promise<void> {
    await this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/inventory`,
      z.unknown(),
      { method: "PATCH", body: JSON.stringify(mutation) },
    );
  }

  getBulkInventoryImpact(
    rawRequest: BulkInventoryImpactRequest,
  ): Promise<BulkInventoryImpact> {
    const request = bulkInventoryImpactRequestSchema.parse(rawRequest);
    return this.#mutation(
      "/api/thread-inventory/bulk-impact",
      bulkInventoryImpactSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  mutateBulkInventory(
    rawRequest: BulkInventoryMutationRequest,
  ): Promise<BulkInventoryMutationResult> {
    const request = bulkInventoryMutationRequestSchema.parse(rawRequest);
    return this.#mutation(
      "/api/thread-inventory/bulk",
      bulkInventoryMutationResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  setThreadDeliveryPreference(threadId: string, update: UpdateThreadDeliveryPreferenceRequest) {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/delivery-preference`,
      threadDeliveryPreferenceSchema, { method: "PATCH", body: JSON.stringify(update) },
    );
  }

  setThreadReplyViewPreference(threadId: string, update: UpdateThreadReplyViewPreferenceRequest) {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/reply-view-preference`,
      threadReplyViewPreferenceSchema,
      { method: "PATCH", body: JSON.stringify(update) },
    );
  }

  async mutateThreadPin(
    threadId: string,
    mutation: UpdateThreadPinRequest,
  ): Promise<void> {
    await this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/pin`,
      z.unknown(),
      { method: "PATCH", body: JSON.stringify(mutation) },
    );
  }

  mutateThreadGroup(
    threadId: string,
    mutation: UpdateThreadGroupAssignmentRequest,
  ): Promise<ThreadGroupMutationResult> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/group`,
      threadGroupMutationResultSchema,
      { method: "PATCH", body: JSON.stringify(mutation) },
    );
  }

  mutateGroup(
    groupId: string,
    mutation: UpdateThreadGroupRequest,
  ): Promise<ThreadGroupMutationResult> {
    return this.#mutation(
      `/api/thread-groups/${encodeURIComponent(groupId)}`,
      threadGroupMutationResultSchema,
      { method: "PATCH", body: JSON.stringify(mutation) },
    );
  }

  getThreadArchiveImpact(threadId: string): Promise<ThreadArchiveImpact> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/inventory/archive-impact`,
      {},
      threadArchiveImpactSchema,
    );
  }

  getThreadExecutionWorkspace(
    threadId: string,
  ): Promise<ThreadExecutionWorkspaceResource> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/execution-workspace`,
      {},
      threadExecutionWorkspaceResourceSchema,
    );
  }

  deleteThreadExecutionWorkspace(
    threadId: string,
    input: DeleteThreadExecutionWorkspaceRequest,
  ): Promise<DeleteThreadExecutionWorkspaceResult> {
    const request = deleteThreadExecutionWorkspaceRequestSchema.parse(input);
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/execution-workspace`,
      deleteThreadExecutionWorkspaceResultSchema,
      { method: "DELETE", body: JSON.stringify(request) },
    );
  }

  importThreadExecutionWorkspace(
    threadId: string,
    input: ImportThreadExecutionWorkspaceRequest,
  ): Promise<ImportThreadExecutionWorkspaceResult> {
    const request = importThreadExecutionWorkspaceRequestSchema.parse(input);
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/execution-workspace/import`,
      importThreadExecutionWorkspaceResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  handoffThreadExecutionWorkspace(
    threadId: string,
    input: HandoffThreadExecutionWorkspaceRequest,
  ): Promise<HandoffThreadExecutionWorkspaceResult> {
    const request = handoffThreadExecutionWorkspaceRequestSchema.parse(input);
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/execution-workspace/handoff`,
      handoffThreadExecutionWorkspaceResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  getThreadForceResetImpact(threadId: string): Promise<ThreadForceResetImpact> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/force-reset-impact`,
      {},
      threadForceResetImpactSchema,
    );
  }

  forceResetThread(
    threadId: string,
    expectedBlockerFingerprint: string,
    mutationId: string,
  ): Promise<ThreadForceResetResult> {
    const request = threadForceResetRequestSchema.parse({
      expectedBlockerFingerprint,
      mutationId,
    });
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/force-reset`,
      threadForceResetResultSchema,
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  archiveThreads(
    threadId: string,
    mutation: Extract<InventoryTransitionRequest, { action: "archive" | "archive_family" }>,
  ): Promise<ThreadArchiveMutationResult> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/inventory`,
      threadArchiveMutationResultSchema,
      { method: "PATCH", body: JSON.stringify(mutation) },
    );
  }

  async dismissRuntimeNotice(
    threadId: string,
    request: DismissRuntimeNoticeRequest,
  ): Promise<void> {
    await this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/notices/dismiss`,
      z.unknown(),
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  async dismissThreadAttention(
    threadId: string,
    attention:
      | { kind: "wake"; wokeAt: string }
      | { kind: "automation_context"; runId: string; outcome: "triggered" | "interrupted" | "failed" }
      | { kind: "unseen_completion"; operationId: string }
      | { kind: "queue_failure"; queuedInputId: string },
    mutationId: string,
  ) {
    const path = `/api/threads/${encodeURIComponent(threadId)}/attention/dismiss`;
    const options = { method: "POST" as const, body: JSON.stringify({ ...attention, mutationId }) };
    if (attention.kind === "queue_failure") {
      return this.#mutation(path, dismissQueueFailureResultSchema, options);
    }
    await this.#mutation(path, z.unknown(), options);
  }

  listAutomations(input: { threadId?: string; cursor?: string; limit?: number; signal?: AbortSignal } = {}) {
    const query = new URLSearchParams({ pageSize: String(input.limit ?? 100) });
    if (input.threadId) query.set("threadId", input.threadId);
    if (input.cursor) query.set("cursor", input.cursor);
    return this.#request(`/api/automations?${query}`, { signal: input.signal }, threadAutomationDefinitionPageSchema);
  }

  getAutomation(
    automationId: string,
    signal?: AbortSignal,
  ): Promise<ThreadAutomationDefinition> {
    return this.#request(
      `/api/automations/${encodeURIComponent(automationId)}`,
      { signal },
      threadAutomationDefinitionSchema,
    );
  }

  createAutomation(
    threadId: string,
    input: {
      name: string;
      initialState: "enabled" | "paused";
      prompt: string;
      runMode: AutomationRunMode;
      schedule: AutomationSchedule;
      misfirePolicy: AutomationMisfirePolicy | null;
      precheck: AutomationPrecheck | null;
      mutationId: string;
    },
  ): Promise<ThreadAutomationDefinition> {
    return this.#mutation(
      "/api/automations",
      threadAutomationDefinitionSchema,
      { method: "POST", body: JSON.stringify({ ...input, threadId }) },
    );
  }

  updateAutomation(
    automationId: string,
    input: {
      name: string;
      prompt: string;
      runMode: AutomationRunMode;
      schedule: AutomationSchedule;
      misfirePolicy: AutomationMisfirePolicy | null;
      precheck: AutomationPrecheck | null;
      expectedRevision: number;
      mutationId: string;
    },
  ): Promise<ThreadAutomationDefinition> {
    return this.#mutation(
      `/api/automations/${encodeURIComponent(automationId)}`,
      threadAutomationDefinitionSchema,
      { method: "PATCH", body: JSON.stringify(input) },
    );
  }

  setAutomationState(
    automationId: string,
    action: "enable" | "pause",
    expectedRevision: number,
    mutationId: string,
  ): Promise<ThreadAutomationDefinition> {
    return this.#mutation(
      `/api/automations/${encodeURIComponent(automationId)}/state`,
      threadAutomationDefinitionSchema,
      {
        method: "PATCH",
        body: JSON.stringify({ action, expectedRevision, mutationId }),
      },
    );
  }

  deleteAutomation(
    automationId: string,
    expectedRevision: number,
    mutationId: string,
  ): Promise<{ deleted: true }> {
    return this.#mutation(
      `/api/automations/${encodeURIComponent(automationId)}`,
      z.strictObject({ deleted: z.literal(true) }),
      {
        method: "DELETE",
        body: JSON.stringify({ expectedRevision, mutationId }),
      },
    );
  }

  runAutomationNow(
    automationId: string,
    mutationId: string,
  ): Promise<ThreadAutomationRun> {
    return this.#mutation(
      `/api/automations/${encodeURIComponent(automationId)}/run-now`,
      threadAutomationRunSchema,
      { method: "POST", body: JSON.stringify({ mutationId }) },
    );
  }

  getThreadAutomationCapability(
    threadId: string,
    signal?: AbortSignal,
  ): Promise<AutomationCapability> {
    return this.#request(
      `/api/threads/${encodeURIComponent(threadId)}/automations/capability`,
      { signal },
      automationCapabilitySchema,
    );
  }

  /** The first page (no cursor) also carries whole-history `counts`. */
  listAutomationRuns(
    automationId: string,
    input: {
      cursor?: string;
      limit?: number;
      filter?: AutomationRunFilter;
      signal?: AbortSignal;
    } = {},
  ): Promise<ThreadAutomationRunPage> {
    const parameters = new URLSearchParams();
    if (input.cursor) parameters.set("cursor", input.cursor);
    parameters.set("pageSize", String(input.limit ?? 50));
    if (input.filter) parameters.set("filter", input.filter);
    return this.#request(
      `/api/automations/${encodeURIComponent(automationId)}/runs?${parameters.toString()}`,
      { signal: input.signal },
      threadAutomationRunPageSchema,
    );
  }

  /** `resume` also enables the definition, in the same server transaction. */
  resolveAutomationRun(
    automationId: string,
    runId: string,
    input: { resume?: boolean } = {},
  ): Promise<ThreadAutomationRunResolution> {
    return this.#mutation(
      `/api/automations/${encodeURIComponent(automationId)}/runs/${encodeURIComponent(runId)}/resolve`,
      threadAutomationRunResolutionSchema,
      {
        method: "POST",
        body: JSON.stringify({
          action: "mark_failed",
          resume: input.resume ?? false,
        }),
      },
    );
  }

  acknowledgeAutomationRun(automationId: string, runId: string): Promise<ThreadAutomationRunResolution> {
    return this.#mutation(`/api/automations/${encodeURIComponent(automationId)}/runs/${encodeURIComponent(runId)}/acknowledge`, threadAutomationRunResolutionSchema, { method: "POST", body: "{}" });
  }

  /** Occurrences after now, or after `after` when that is later (a snooze's wake time). */
  previewThreadAutomationSchedule(
    threadId: string,
    schedule: AutomationSchedule,
    input: {
      count?: number;
      after?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<ThreadAutomationSchedulePreview> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/automations/preview`,
      threadAutomationSchedulePreviewSchema,
      {
        method: "POST",
        body: JSON.stringify({
          schedule,
          count: input.count ?? 5,
          ...(input.after === undefined ? {} : { after: input.after }),
        }),
        signal: input.signal,
      },
    );
  }

  testThreadAutomationPrecheck(
    threadId: string,
    prompt: string,
    precheck: AutomationPrecheck,
    signal?: AbortSignal,
  ): Promise<AutomationPrecheckTestResult> {
    return this.#mutation(
      `/api/threads/${encodeURIComponent(threadId)}/automations/precheck/test`,
      automationPrecheckTestResultSchema,
      {
        method: "POST",
        body: JSON.stringify({ prompt, precheck }),
        signal,
      },
    );
  }

  async #mutation<T>(
    path: string,
    schema: z.ZodType<T>,
    init: RequestInit,
  ): Promise<T> {
    if (!this.#csrfToken) await this.session();
    try {
      return await this.#request(path, this.#mutationInit(init), schema);
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.status === 403 &&
        error.code === "csrf_token_invalid"
      ) {
        await this.session({ refresh: true });
        return this.#request(path, this.#mutationInit(init), schema);
      }
      throw error;
    }
  }

  #mutationInit(init: RequestInit): RequestInit {
    return {
      ...init,
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": this.#csrfToken,
        ...init.headers,
      },
    };
  }

  async #request<T>(
    path: string,
    init: RequestInit,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const response = await this.#fetch(path, {
      credentials: endpointUsesCrossOriginTransport(this.#endpoint)
        ? "omit"
        : "same-origin",
      redirect: "error",
      ...init,
      headers: { Accept: "application/json", ...init.headers },
    });
    const body = (await response.json().catch(() => undefined)) as unknown;
    if (!response.ok) {
      const removalBlocked = projectRemovalBlockedErrorSchema.safeParse(body);
      if (removalBlocked.success) {
        throw new ProjectRemovalBlockedApiError(
          response.status,
          removalBlocked.data.error.message,
          removalBlocked.data.error.retryable,
          removalBlocked.data.blockers,
        );
      }
      const locationConflict = locationConflictErrorSchema.safeParse(body);
      if (locationConflict.success) {
        throw new LocationConflictApiError(
          response.status,
          locationConflict.data.error.code,
          locationConflict.data.error.message,
          locationConflict.data.error.retryable,
          locationConflict.data.conflict,
        );
      }
      if (response.status === 409) {
        const creationConflict =
          toolClientCreationConflictSchema.safeParse(body);
        if (creationConflict.success) {
          throw new ApiError(
            response.status,
            creationConflict.data.error.code,
            creationConflict.data.error.message,
            creationConflict.data.error.retryable,
            { client: creationConflict.data.client },
          );
        }
      }
      const parsed = apiErrorSchema.safeParse(body);
      if (!parsed.success) {
        throw new ApiError(
          response.status,
          "invalid_response",
          "The server returned an invalid normalized error response.",
          true,
          parsed.error.flatten(),
        );
      }
      throw new ApiError(
        response.status,
        parsed.data.error.code,
        parsed.data.error.message,
        parsed.data.error.retryable,
        parsed.data.error.toolPolicyIssue,
      );
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      if (path === "/api/application/session") {
        const protocolVersion =
          clientProtocolVersionResponseSchema.safeParse(body);
        if (
          protocolVersion.success &&
          protocolVersion.data.clientProtocolVersion !==
            SEDES_CLIENT_PROTOCOL_VERSION
        ) {
          const serverVersion = protocolVersion.data.version;
          throw new ApiError(
            502,
            "client_protocol_mismatch",
            `This app (Sedes ${SEDES_VERSION}) and the Sedes server (${serverVersion ? `Sedes ${serverVersion}` : "version not reported"}) use incompatible protocol versions. Update the app or server so their versions match.`,
            false,
            {
              expected: SEDES_CLIENT_PROTOCOL_VERSION,
              received: protocolVersion.data.clientProtocolVersion,
              clientVersion: SEDES_VERSION,
              ...(serverVersion ? { serverVersion } : {}),
            },
          );
        }
      }
      throw new ApiError(
        502,
        "invalid_response",
        "The server returned an invalid normalized response.",
        true,
        parsed.error.flatten(),
      );
    }
    return parsed.data;
  }
}

function pageListQuery(options: PageListOptions): string {
  const query = new URLSearchParams();
  if (options.cursor !== undefined) query.set("cursor", options.cursor);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  return query.size ? `?${query}` : "";
}
