import { TurnSummaryRepository } from "../../src/server/db/repositories/turn-summary-repository.js";
import { MAXIMUM_THREAD_INPUT_BYTES } from "../../src/shared/protocol/context-excerpts.js";
import { MAXIMUM_DRAFT_REQUEST_BYTES, bulkInventoryImpactSchema } from "../../src/shared/protocol/api.js";
import { ClientControlService } from "../../src/server/domain/client-control-service.js";
import { AuthenticationAdmission } from "../../src/server/authentication/authentication-admission.js";
import { AuthenticationRepository } from "../../src/server/authentication/authentication-repository.js";
import { ClientResponseCompression } from "../../src/server/http/response-compression.js";
import { scriptDelivery } from "../support/notification-settings.js";
import { largeDirectInputText } from "../support/large-direct-input.js";
import { UsageService } from "../../src/server/usage/usage-service.js";
import { ScopedThreadEventHubRegistry } from "../../src/server/events/thread-runtime-coordinator.js";
import { NotificationRepository } from "../../src/server/db/repositories/notification-repository.js";
import { NotificationService } from "../../src/server/domain/notification-service.js";
import { TurnReplySpeechService } from "../../src/server/domain/turn-reply-speech-service.js";
import { QuestionRequestService } from "../../src/server/domain/question-request-service.js";
import { QuestionRequestRepository } from "../../src/server/db/repositories/question-request-repository.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { DatabaseThreadApplicationQueueReader } from "../../src/server/conversations/database-conversation-adapters.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import { ConversationDraftRepository } from "../../src/server/db/repositories/conversation-draft-repository.js";
import { DirectInputRepository } from "../../src/server/db/repositories/direct-input-repository.js";
import { ThreadActivityService } from "../../src/server/conversations/thread-activity-service.js";
import { MAX_DIRECT_INPUT_REQUEST_BYTES, type DirectInputRequest,
} from "../../src/shared/protocol/thread-input.js";
import { createHash, randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import type { Server } from "node:http";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Request as ExpressRequest } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SEDES_CLIENT_PROTOCOL_VERSION,
  type NormalizedApplicationSnapshot,
} from "../../src/shared/protocol/application.js";
import { SEDES_VERSION } from "../../src/shared/version.js";
import {
  normalizedThreadSnapshotSchema,
  type NormalizedThreadSnapshot,
} from "../../src/shared/protocol/conversation.js";
import { COMPOSER_ATTACHMENT_POLICY } from "../../src/shared/protocol/composer-attachments.js";
import type { NormalizedImage } from "../../src/shared/protocol/output-artifacts.js";
import type { RealtimeVoiceEndResponse } from "../../src/shared/protocol/realtime-voice.js";
import {
  WORKSPACE_FILE_MAX_CONTENT_BYTES,
  WORKSPACE_FILE_MAX_DOWNLOAD_BYTES,
  WORKSPACE_FILE_MAX_IMAGE_CONTENT_BYTES,
} from "../../src/shared/protocol/workspace-files.js";
import { createNormalizedApp, type NormalizedAppDependencies,
} from "../../src/server/normalized-app.js";
import {
  locationConflictErrorSchema,
  projectRemovalBlockedErrorSchema,
  restoreProjectResultSchema,
} from "../../src/shared/protocol/projects.js";
import type { TerminalService } from "../../src/server/terminals/terminal-service.js";
import { TerminalServiceError } from "../../src/server/terminals/terminal-service-error.js";
import type { TerminalAdmissionTokens } from "../../src/server/terminals/terminal-carrier.js";
import { BackendError } from "../../src/server/backends/contracts.js";
import {
  ApplicationDrainController,
  HttpRequestOperationGate,
} from "../../src/server/runtime/application-shutdown.js";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { databaseSnapshotFixture } from "../support/database-snapshot.js";
import {
  CAPACITOR_ANDROID_ORIGIN,
  CAPACITOR_ELECTRON_ORIGIN,
  type AppConfig,
  type PackagedClientOrigin,
} from "../../src/server/config/config.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { ConversationTurnBookmarkRepository } from "../../src/server/db/repositories/conversation-turn-bookmark-repository.js";
import { CannedPromptRepository } from "../../src/server/db/repositories/canned-prompt-repository.js";
import { ThreadGroupRepository } from "../../src/server/db/repositories/thread-group-repository.js";
import { ThreadForceResetRepository } from "../../src/server/db/repositories/thread-force-reset-repository.js";
import { DelegationRepository } from "../../src/server/db/repositories/delegation-repository.js";
import { ThreadAgentToolPolicyRepository } from "../../src/server/db/repositories/thread-agent-tool-policy-repository.js";
import { requestTools } from "../../src/shared/protocol/delegation.js";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { PrincipalApplicationPreferenceRepository } from "../../src/server/db/repositories/principal-application-preference-repository.js";
import { WorkspaceFileRootRepository } from "../../src/server/db/repositories/workspace-file-root-repository.js";
import { WorkspaceFileLinkedWorktreeRepository } from "../../src/server/db/repositories/workspace-file-linked-worktree-repository.js";
import { WorkspaceDiffReviewRepository } from "../../src/server/db/repositories/workspace-diff-review-repository.js";
import { TaskRepository } from "../../src/server/db/repositories/task-repository.js";
import { ThreadLineageRepository } from "../../src/server/db/repositories/thread-lineage-repository.js";
import { OverlayRepository } from "../support/schema9/overlay-repository.js";
import { AutomationRepository } from "../../src/server/db/repositories/automation-repository.js";
import { executionPolicyRoots, writeExecutionPolicy } from "../../src/server/configuration-admin/configuration-execution-policy.js";
import { convertLegacyConfiguration } from "../../src/server/config/legacy-configuration-import.js";
import { openOverlayDatabase } from "../../src/server/db/database.js";
import { searchThreads } from "../../src/server/application/thread-search.js";
import type { ThreadSearchRequest } from "../../src/shared/protocol/thread-search.js";
import {
  applyBackendNormalizationMigration,
  applyDatabaseMigrations,
  backendNormalizedMigrations,
} from "../../src/server/db/migrate.js";
import { AutomationService } from "../../src/server/domain/automation-service.js";
import { DomainError, threadPayloadTooLarge } from "../../src/server/domain/errors.js";
import { InventoryService } from "../../src/server/domain/inventory-service.js";
import { ConversationTurnBookmarkService } from "../../src/server/domain/conversation-turn-bookmark-service.js";
import { CannedPromptService } from "../../src/server/domain/canned-prompt-service.js";
import { TaskService } from "../../src/server/domain/task-service.js";
import { WorkspaceFileService } from "../../src/server/domain/workspace-file-service.js";
import { WorkspaceDiffReviewService } from "../../src/server/domain/workspace-diff-review-service.js";
import { ThreadArchiveService } from "../../src/server/domain/thread-archive-service.js";
import { ThreadBulkInventoryService } from "../../src/server/domain/thread-bulk-inventory-service.js";
import { ThreadForceResetService } from "../../src/server/domain/thread-force-reset-service.js";
import { ThreadGroupService } from "../../src/server/domain/thread-group-service.js";
import { directThreadExecutionWorkspaceLifecycle } from "../../src/server/pi-sandbox/pi-sandbox-lifecycle-service.js";
import { PrincipalApplicationPreferenceService } from "../../src/server/domain/principal-application-preference-service.js";
import { ThreadInventoryService } from "../support/schema9/thread-inventory-service.js";
import { ScopedApplicationEventHubs } from "../../src/server/events/application-event-hub.js";
import { ThreadEventHub } from "../../src/server/events/thread-event-hub.js";
import { LocalExecutionEnvironment } from "../../src/server/execution/local-execution-environment.js";
import { LocalWorkspaceFileProvider } from "../../src/server/workspace-files/local-workspace-file-provider.js";
import type { WorkspaceFileProvider } from "../../src/server/workspace-files/contracts.js";
import type {
  IdentityProvider,
  RequestScope,
} from "../../src/server/identity/identity-provider.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";

import {
  ApplicationSnapshotPublicationBoundary,
  type ApplicationSnapshotService,
  type ApplicationTaskReader,
} from "../../src/server/application/application-snapshot-service.js";
import { presentAssociatedTask } from "../../src/server/application/task-presentation.js";
import type { ConversationLifecycleService } from "../../src/server/conversations/conversation-lifecycle-service.js";
import type { ThreadApplicationService } from "../../src/server/conversations/thread-application-service.js";
import type { ThreadAttentionService } from "../../src/server/domain/thread-attention-service.js";
import type { AutomationPrecheckExecutor } from "../../src/server/runtime/automation-precheck-executor.js";
import type { ThreadRuntimeCoordinator, ThreadRuntimeObservation,
} from "../../src/server/events/thread-runtime-coordinator.js";
import type { ThreadSnapshotPublisher } from "../../src/server/events/thread-snapshot-publisher.js";
import { unavailableAgentToolRouterDependencies } from "../support/agent-tool-http.js";
import { SEDES_AGENT_TOOL_SOURCE_CAPABILITY_HEADER } from "../../src/server/agent-tools/http/agent-tool-http-contracts.js";
import type { AgentToolRouterDependencies } from "../../src/server/agent-tools/http/agent-tool-router.js";
import { ToolClientCreationConflictError } from "../../src/server/agent-tools/application/principal-agent-tool-client-service.js";
import type { ToolClient } from "../../src/shared/protocol/tool-clients.js";
import type { ComposerAttachmentService } from "../../src/server/composer-attachments/service.js";
import type { OutputArtifactService } from "../../src/server/output-artifacts/service.js";
import { OutputArtifactStorageError } from "../../src/server/output-artifacts/blob-store.js";
import { ComposerAttachmentStorageError } from "../../src/server/composer-attachments/blob-store.js";

function renamedEnvironment(revision: number, environmentId: string) {
  return {
    id: environmentId,
    kind: "local" as const,
    label: { text: `Environment ${revision}` },
    available: true as const,
    directoryBrowsing: "available" as const,
  };
}

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const configuration = parseResolvedBackendConfiguration({
  schemaVersion: 10,
  executionEnvironments: [
    {
      id: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      kind: "local",
      label: "Local",
    },
  ],
  backends: [
    {
      id: "pi-primary",
      kind: "pi",
      label: "Primary Pi",
      enabled: true,
      modelPolicy: { type: "catalog" },
    },
  ],
  targets: [
    {
      id: "local-primary",
      kind: "pi_sdk",
      label: "Local Pi",
      backendInstanceId: "pi-primary",
      executionEnvironmentId: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      enabled: true,
    },
  ],
  defaultTargetId: "local-primary",
});

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function summary(
  repository: InventoryRepository,
  scope: RequestScope,
  threadId: string,
) {
  const { thread, inventory } = repository.getThread(scope, threadId);
  const replyViewPreference = repository.getReplyViewPreference(scope, threadId);
  const groupAssignment = new ThreadGroupRepository(
    repository.database,
  ).getAssignment(scope, threadId);
  return {
    id: thread.id,
    ...(replyViewPreference.revision > 0 ? { replyViewPreference } : {}),
    workspaceId: thread.workspaceId,
    targetId: thread.connectionProfileId,
    title: { text: thread.title },
    backend: { label: { text: "Primary Pi" }, brand: "pi" as const },
    backingState: thread.backingState,
    inventoryState: inventory.inventoryState,
    inventoryRevision: inventory.inventoryRevision,
    preferredWorktreeRevision: 0,
    preferredWorktree: null,
    pinned: inventory.pinned === 1,
    pinRevision: inventory.pinRevision,
    bookmarkRevision: inventory.bookmarkRevision,
    turnBookmarkCount: 0,
    nonArchivedWorkpadCount: 0,
    groupId: groupAssignment.groupId,
    groupAssignmentRevision: groupAssignment.revision,
    threadRevision: thread.revision,
    runState: "idle" as const,
    terminalSummary: { runningCount: 0, retainedCount: 0 },
    queuedInputCount: 0,
    stashedPromptCount: 0,
    pendingQuestionCount: 0,
    available: thread.availability === "available",
    lastActivityAt: new Date(thread.lastActivityAt).toISOString(),
    stateChangedAt: new Date(inventory.stateChangedAt).toISOString(),
    ...(inventory.snoozedUntil === null
      ? {}
      : { snoozedUntil: new Date(inventory.snoozedUntil).toISOString() }),
    automations: {
      totalCount: 0,
      enabledCount: 0,
      pausedCount: 0,
      exhaustedCount: 0,
      inFlightCount: 0,
      attentionCount: 0,
      revision: 0,
    },
  };
}

function threadSnapshot(
  repository: InventoryRepository,
  scope: RequestScope,
  threadId: string,
  canCloneOnRun = true,
  activitySecret?: string,
  outputImage?: NormalizedImage,
): NormalizedThreadSnapshot {
  const { thread, draft, inventory } = repository.getThread(scope, threadId);
  const {
    stashedPromptCount: _stashedPromptCount,
    nonArchivedWorkpadCount: _nonArchivedWorkpadCount,
    pendingQuestionCount: _pendingQuestionCount,
    pinned: _pinned,
    pinRevision: _pinRevision,
    preferredWorktreeRevision: _preferredWorktreeRevision,
    preferredWorktree: _preferredWorktree,
    bookmarkRevision: _bookmarkRevision,
    turnBookmarkCount: _turnBookmarkCount,
    terminalSummary: _terminalSummary,
    groupId: _groupId,
    groupAssignmentRevision: _groupAssignmentRevision,
    ...threadSummary
  } = summary(repository, scope, threadId);
  const workspace = repository.getWorkspace(scope, thread.workspaceId);
  const environment = repository.getEnvironment(scope, thread.environmentId);
  return normalizedThreadSnapshotSchema.parse({
    thread: threadSummary,
    executionWorkspace: { kind: "direct" },
    workspace: {
      id: workspace.id,
      environmentId: workspace.environmentId,
      projectId: workspace.projectId,
      label: { text: workspace.displayName },
      displayPath: { text: workspace.canonicalPath },
      available: workspace.availability === "available",
    },
    environment: {
      id: environment.id,
      kind: environment.kind,
      label: { text: environment.label },
      available: environment.availability === "available",
      directoryBrowsing: "available",
    },
    draft: {
      text: draft.text,
      ...(draft.selectedSkillId === null
        ? {}
        : { selectedSkillId: draft.selectedSkillId }),
      contextExcerpts: [],
      taskReferences: draft.taskReferences,
      attachments: draft.attachments,
      revision: draft.revision,
      updatedAt: new Date(draft.updatedAt).toISOString(),
    },
    stashes: repository.listStashes(scope, threadId).map((stash) => ({
      id: stash.id,
      text: stash.text,
      ...(stash.selectedSkillId === null
        ? {}
        : { selectedSkillId: stash.selectedSkillId }),
      contextExcerpts: [],
      taskReferences: stash.taskReferences,
      attachments: stash.attachments,
      createdAt: new Date(stash.createdAt).toISOString(),
    })),
    composerCommands: [],
    agentTools: {
      policySet: null,
      runtimeAvailability: { availability: "available" },
      enabled: false,
      resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
      groups: [
        {
          id: "context",
          label: { text: "Context" },
          description: { text: "Inspect source context." },
          order: 10,
          tools: [
            {
              id: "agent.context",
              label: { text: "Sedes agent context" },
              order: 10,
              effects: {
                application: "read",
                modelUsage: "none",
                external: "none",
              },
              enabled: false,
              available: true,
            },
          ],
        },
        {
          id: "threads",
          label: { text: "Threads" },
          description: { text: "Inspect threads." },
          order: 20,
          tools: [
            {
              id: "thread.status",
              label: { text: "Sedes thread status" },
              order: 10,
              effects: {
                application: "read",
                modelUsage: "none",
                external: "none",
              },
              enabled: false,
              available: true,
            },
          ],
        },
      ],
      presentation: { surface: "native", mode: "individual" },
      presentationOptions: [
        { surface: "native", modes: ["progressive", "individual"] },
        { surface: "cli", modes: ["progressive", "individual"] },
      ],
      revision: 0,
    },
    orderedTurnIds: activitySecret
      ? ["turn-activity"]
      : outputImage
        ? ["turn-output-image"]
        : [],
    turnsById: activitySecret
      ? {
          "turn-activity": {
            id: "turn-activity",
            revision: 1,
            status: "completed",
            endedBy: "agent_settled",
            orderedItemIds: ["reasoning-activity", "reasoning-without-summary"],
          },
        }
      : outputImage
        ? {
            "turn-output-image": {
              id: "turn-output-image",
              revision: 1,
              status: "completed",
              endedBy: "agent_settled",
              orderedItemIds: ["output-image"],
            },
          }
        : {},
    forkSource: {
      selectedCompletedTurn: {
        available: false,
        unavailableReason: { text: "No completed turn is available." },
      },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: { text: "Provider snapshots are unavailable." },
      },
    },
    summariesByTurnId: {},
    forksByTurnId: activitySecret
      ? {
          "turn-activity": {
            sourceTurnId: "turn-activity",
            expectedTurnRevision: 1,
            available: false,
            unavailableReason: { text: "Forking is unavailable." },
          },
        }
      : outputImage
        ? {
            "turn-output-image": {
              sourceTurnId: "turn-output-image",
              expectedTurnRevision: 1,
              available: false,
              unavailableReason: { text: "Forking is unavailable." },
            },
          }
        : {},
    itemsById: activitySecret
      ? {
          "reasoning-activity": {
            id: "reasoning-activity",
            turnId: "turn-activity",
            kind: "reasoning",
            status: "completed",
            revision: 1,
            summaryParts: [
              { text: "Preparing normalized activity projection" },
              { text: "Checking browser disclosure boundaries" },
            ],
            markdown: { text: activitySecret },
          },
          "reasoning-without-summary": {
            id: "reasoning-without-summary",
            turnId: "turn-activity",
            kind: "reasoning",
            status: "completed",
            revision: 1,
            markdown: { text: `${activitySecret}:without-summary` },
          },
        }
      : outputImage
        ? {
            "output-image": {
              id: "output-image",
              turnId: "turn-output-image",
              kind: "image",
              origin: { kind: "generated" },
              status: "completed",
              revision: 1,
              image: outputImage,
            },
          }
        : {},
    history: { hasOlder: false },
    runState: "idle",
    queue: [],
    capabilities: {
      revision: `test-${thread.revision}-${inventory.inventoryRevision}`,
      backend: { label: { text: "Pi" } },
      interactionMode: "interactive",
      runState: "idle",
      operations: [
        {
          id: "interrupt",
          label: { text: "Stop" },
          destructive: false,
          available: true,
          parameters: { kind: "none" },
        },
      ],
      deliveryModes: [],
      settings: [],
      composerActions: [],
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: true },
      composerAttachments: {
        fileStaging: { availability: "available" },
        nativeImage: { availability: "available" },
        policy: COMPOSER_ATTACHMENT_POLICY,
      },
      interactions: [],
      providerFeatures: [],
      history: { available: false, paginated: false },
      automation: {
        available: true,
        canAttach: true,
        canRunNow: true,
        canCloneOnRun,
      },
    },
    settings: { revision: 0, values: [] },
    providerFeatures: [],
    usage: {},
    interactions: [],
    attention: {
      automationContexts: [],
      ...(inventory.wokeAt !== null &&
      (inventory.wakeAcknowledgedAt === null ||
        inventory.wakeAcknowledgedAt < inventory.wokeAt)
        ? {
            wake: {
              wokeAt: new Date(inventory.wokeAt).toISOString(),
              ...(inventory.wakeReminderText === null
                ? {}
                : { text: { text: inventory.wakeReminderText } }),
            },
          }
        : {}),
    },
  });
}

async function closeHttpTestServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // Pi's Undici dependency can preconnect replacement sockets after fetch aborts.
  // They have no HTTP request for close() to classify as idle. Retire these
  // test-owned sockets after stream assertions and after stopping new accepts.
  server.closeAllConnections();
  await closed;
}

async function readFirstSseEvent(
  server: Server,
  pathname: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<{
  readonly event: string;
  readonly data: unknown;
  readonly corsOrigin: string | null;
  readonly contentEncoding: string | null;
  readonly vary: string | null;
}> {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test_server_address_invalid");
  }
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${address.port}${pathname}`, {
    headers: { Host: "127.0.0.1:4783", ...headers },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (!buffered.includes("\n\n")) {
      const next = await reader.read();
      if (next.done) break;
      buffered += decoder.decode(next.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  const event = /^event: (.+)$/m.exec(buffered)?.[1];
  const data = /^data: (.+)$/m.exec(buffered)?.[1];
  if (!event || !data) throw new Error("test_sse_event_missing");
  return {
    event,
    data: JSON.parse(data),
    corsOrigin: response.headers.get("access-control-allow-origin"),
    contentEncoding: response.headers.get("content-encoding"),
    vary: response.headers.get("vary"),
  };
}

async function readThreadSseHandshake(
  server: Server,
  pathname: string,
): Promise<readonly { readonly event: string; readonly data: unknown }[]> {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test_server_address_invalid");
  }
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${address.port}${pathname}`, {
    headers: { Host: "127.0.0.1:4783" },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (!buffered.includes("event: thread-live\n")) {
      const next = await reader.read();
      if (next.done) break;
      buffered += decoder.decode(next.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  return buffered.split("\n\n").flatMap((frame) => {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    return event && data ? [{ event, data: JSON.parse(data) }] : [];
  });
}

/** Raw frames, so tests can assert which lines (such as `id:`) each frame carries. */
async function readSseFramesUntil(
  server: Server,
  pathname: string,
  done: (frame: string) => boolean,
): Promise<readonly string[]> {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test_server_address_invalid");
  }
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${address.port}${pathname}`, {
    headers: { Host: "127.0.0.1:4783" },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: string[] = [];
  let buffered = "";
  try {
    while (!frames.some(done)) {
      const next = await reader.read();
      if (next.done) break;
      buffered += decoder.decode(next.value, { stream: true });
      let end: number;
      while ((end = buffered.indexOf("\n\n")) !== -1) {
        frames.push(buffered.slice(0, end));
        buffered = buffered.slice(end + 2);
      }
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  return frames;
}

const migratedDatabase = databaseSnapshotFixture((through: number = Number.POSITIVE_INFINITY) => {
  const database = openOverlayDatabase(":memory:");
  const seededIdentity = new SingleUserIdentityProvider(database);
  const owner = seededIdentity.getScope();
  const legacy = new ThreadInventoryService(new OverlayRepository(database));
  const legacyEnvironment = legacy.getLocalEnvironment(owner);
  applyBackendNormalizationMigration(database, {
    configuration,
    quiescentCutoverConfirmed: true,
    appliedAt: Date.now(),
  });
  applyDatabaseMigrations(database, backendNormalizedMigrations.filter(migration => migration.version <= through));
  return { database, data: { owner, legacyEnvironment: { id: legacyEnvironment.id } } };
});

async function fixture(
  options: {
    readonly packagedClientOrigins?: readonly PackagedClientOrigin[];
    readonly forkManualGate?: Promise<void>;
    readonly composerAttachments?: ComposerAttachmentService;
    readonly outputArtifacts?: OutputArtifactService;
    readonly workspaceFileProvider?: (
      delegate: LocalWorkspaceFileProvider,
    ) => WorkspaceFileProvider;
    readonly activitySecret?: string;
    readonly outputImage?: NormalizedImage;
    readonly runtimeAcquireError?: unknown;
    readonly snapshotError?: DomainError;
    readonly agentTools?: AgentToolRouterDependencies;
    readonly providerPulseEnabled?: boolean;
    readonly experimentalUsageEnabled?: boolean;
    readonly clientResponseCompression?: boolean;
    readonly authentication?: AuthenticationAdmission;
    readonly terminals?: NormalizedAppDependencies["terminals"];
    readonly realtimeVoice?: NormalizedAppDependencies["realtimeVoice"];
  } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "sedes-normalized-http-"));
  roots.push(root);
  const workspacePath = path.join(root, "workspace");
  await mkdir(workspacePath);
  const supplementalPath = path.join(root, "supplemental");
  await mkdir(supplementalPath);
  const secondWorkspacePath = path.join(workspacePath, "second");
  await mkdir(secondWorkspacePath);
  const stateDirectory = path.join(root, "state");
  const {
    database,
    data: { owner, legacyEnvironment },
  } = migratedDatabase();
  const {document} = convertLegacyConfiguration({configuration, localWorkspaceRoots: [root], sourceLabel: "http-fixture"});
  database.transaction(() => writeExecutionPolicy(database, owner, legacyEnvironment.id, document))();
  const foreignPrincipalId = randomUUID();
  database
    .prepare(
      `INSERT INTO principals(tenant_id, id, kind, created_at)
       VALUES (?, ?, 'local_human', ?)`,
    )
    .run(owner.tenantId, foreignPrincipalId, Date.now());
  const profile = database
    .prepare(
      `
        SELECT id
        FROM agent_connection_profiles
        WHERE tenant_id = ? AND owner_principal_id = ?
          AND template_id = 'local-primary'
      `,
    )
    .get(owner.tenantId, owner.principalId) as { readonly id: string };
  const repository = new InventoryRepository(database);
  const threadGroupRepository = new ThreadGroupRepository(database);
  const lineageRepository = new ThreadLineageRepository(database);
  const taskRepository = new TaskRepository(database);
  let inventory!: InventoryService;
  const bindings = new ConversationBindingRepository(database);
  const applicationHubs = new ScopedApplicationEventHubs();
  const quietHubs = new ScopedThreadEventHubRegistry();
  const boundHubs = new Map<string, ThreadEventHub>();
  const runtimeEstablishmentCaptures = vi.fn();
  const runtimeReplacementCaptures = vi.fn();
  const threadSnapshotPublications = vi.fn();
  const operationCalls: Array<{ threadId: string; operation: unknown }> = [];
  const attentionCalls: Array<{ threadId: string; request: unknown }> = [];
  const historyCalls: Array<{
    threadId: string;
    cursor: string;
    limit: number;
  }> = [];
  const historySeekCalls: Array<{ threadId: string; turnId: string }> = [];
  const discoveryCalls: string[] = [];
  const forkCalls: unknown[] = [];
  const placementCalls: unknown[] = [];
  const descendantCalls: unknown[] = [];
  let canCloneOnRun = true;
  const identity: IdentityProvider<ExpressRequest> = {
    async resolve(incoming) {
      if (incoming.header("X-Test-Foreign-Principal") === "yes") {
        return {
          tenantId: owner.tenantId,
          principalId: foreignPrincipalId,
        };
      }
      return owner;
    },
  };
  const execution = new LocalExecutionEnvironment({
    environmentId: legacyEnvironment.id,
    scope: owner,
    allowedRoots: [root],
    readWorkspaceRoots: () => executionPolicyRoots(database, owner, legacyEnvironment.id),
    workspaceTrusted: () => true,
    configurationRevision: 0,
    activeConfigurationRevision: () => 0,
  });
  const directInputs = new DirectInputRepository(database);
  // Real durable activity authority; no conversation runtime is ever observed here.
  const inputActivity = new ThreadActivityService({
    database,
    actors: { observeInputRuntime: () => undefined, isInputRuntimeInitializing: () => false, isInputRuntimeDormant: () => true, subscribeInputActivity: () => () => undefined,
    },
    presentation: { readCached: async () => ({
      revision: "input-presentation", backend: { label: { text: "Input fixture" } },
      interactionMode: "interactive", inputTargetAvailable: true,
      settings: { revision: 0, values: [] }, settingDescriptors: [],
      providerFeatureCapabilities: [], providerFeatureStates: [], composerCommands: [], skills: [],
    }),
    },
  });
  const snapshots = {
    async skills(scope: RequestScope, threadId: string) {
      repository.getThread(scope, threadId);
      return { skills: [] };
    },
    inputContext(scope: RequestScope, threadId: string) {
      return inputActivity.capture(scope, threadId);
    },
    readInputReceipt(scope: RequestScope, mutationId: string) {
      return directInputs.lookup(scope, mutationId);
    },
    readAbandonedInputOperations(scope: RequestScope, threadId: string, operationIds: readonly string[]) {
      repository.getThread(scope, threadId);
      return { threadId, abandonedOperationIds: new ConversationOperationRepository(database).listAbandonedOperations(scope, threadId, operationIds) };
    },
    readQueuedInput(scope: RequestScope, threadId: string, queuedInputId: string,
    ) {
      return new DatabaseThreadApplicationQueueReader(new QueuedInputRepository(database),
      )
        .read(scope, threadId, queuedInputId);
    },
    // Queue-mode admission over the real receipt and queue repositories.
    async admitInput(scope: RequestScope, threadId: string, input: DirectInputRequest,
    ) {
      const current = repository.getThread(scope, threadId);
      const replay = directInputs.replay(scope, threadId, input);
      if (replay) return directInputs.present(scope, replay);
      return database.transaction(() => {
        const queued = new QueuedInputRepository(database).enqueue(scope, threadId, {
          mutationId: input.mutationId, text: input.text, origin: input.origin,
          contextExcerpts: [], attachmentIds: [], taskReferences: [],
          source: { kind: "direct_input", resolvedDeliveryMode: "queue", expectedThreadRevision: current.thread.revision,
            },
          now: Date.now(),
        },
        );
        return directInputs.present(scope, directInputs.record(scope, threadId, input, {
          admittedMode: "queue", queuedInputId: queued.item.id, now: Date.now(),
        }),
        );
      })();
    },
    async snapshot(scope: RequestScope, threadId: string) {
      if (options.snapshotError) throw options.snapshotError;
      return threadSnapshot(
        repository,
        scope,
        threadId,
        canCloneOnRun,
        options.activitySecret,
        options.outputImage,
      );
    },
    async automationCapability(scope: RequestScope, threadId: string) {
      return (await this.snapshot(scope, threadId)).capabilities.automation;
    },
    async snapshotFromActorCapture(scope: RequestScope, threadId: string) {
      return threadSnapshot(
        repository,
        scope,
        threadId,
        canCloneOnRun,
        options.activitySecret,
        options.outputImage,
      );
    },
    async mutate(scope: RequestScope, threadId: string, operation: unknown) {
      repository.getThread(scope, threadId);
      operationCalls.push({ threadId, operation });
      if ((operation as { kind?: string }).kind === "move_draft") {
        const move = operation as {
          workspaceId: string;
          expectedThreadRevision: number;
          mutationId: string;
        };
        bindings.moveUnboundThreadWorkspace(scope, threadId, {
          workspaceId: move.workspaceId,
          expectedThreadRevision: move.expectedThreadRevision,
          mutationId: move.mutationId,
          now: Date.now(),
        });
        await threadSnapshots.publish(scope, threadId);
        return { status: "completed" as const };
      }
      if ((operation as { kind?: string }).kind === "deliver") {
        if (
          (operation as { mutationId?: string }).mutationId ===
          "20202020-2020-4020-8020-202020202020"
        ) {
          return {
            status: "delivery_pending_materialization" as const,
            operationId: "20202020-2020-4020-8020-202020202020",
            resolvedDeliveryMode: "steer" as const,
            threadRevision: 1,
            draft: {
              text: "Retained pending steer",
              contextExcerpts: [] as const,
              taskReferences: [] as const,
              attachments: [] as const,
              revision: 0,
              updatedAt: "2026-08-07T07:00:00.000Z",
            },
          };
        }
        if (
          (operation as { mutationId?: string }).mutationId ===
          "19191919-1919-4191-8191-191919191919"
        ) {
          return {
            status: "recovery_required" as const,
            retryable: false,
            draft: {
              text: "Retained server draft",
              contextExcerpts: [] as const,
              taskReferences: [] as const,
              attachments: [] as const,
              revision: 0,
              updatedAt: "2026-08-07T07:00:00.000Z",
            },
          };
        }
        return {
          status: "delivery_accepted" as const,
          operationId: "operation-accepted",
          resolvedDeliveryMode: "submit" as const,
          threadRevision: 1,
          draft: {
            text: "" as const,
            contextExcerpts: [] as const,
            taskReferences: [] as const,
            attachments: [] as const,
            revision: 1,
            updatedAt: "2026-08-07T07:00:00.000Z",
          },
        };
      }
      return (operation as { kind?: string }).kind === "interrupt"
        ? { status: "aborted" as const }
        : { status: "accepted" as const, operationId: "operation-accepted" };
    },
  };
  const lifecycle = {
    async createServerDraft(
      scope: RequestScope,
      input: {
        workspaceId: string;
        connectionProfileId: string;
        title: string;
      },
    ) {
      const created = bindings.createUnboundThread(scope, {
        workspaceId: input.workspaceId,
        connectionProfileId: input.connectionProfileId,
        title: input.title,
        now: Date.now(),
      });
      return {
        applicationThreadId: created.id,
        draft: repository.getDraft(scope, created.id),
      };
    },
  };
  const application = {
    captureMetadata: new WeakMap<NormalizedApplicationSnapshot, ReadonlyMap<string, boolean>>(),
    tasks: taskRepository as ApplicationTaskReader,
    async readThreadSummary(scope: RequestScope, threadId: string) {
      return summary(repository, scope, threadId);
    },
    searchThreads(scope: RequestScope, input: ThreadSearchRequest) {
      return searchThreads(database, scope, input);
    },
    async capture(scope: RequestScope): Promise<NormalizedApplicationSnapshot> {
      const environment = repository.getLocalEnvironment(scope);
      const workspaces = repository.listWorkspaces(scope);
      const threads = repository
        .listThreadIdsForEnvironment(scope, environment.id)
        .map((threadId) => ({
          ...summary(repository, scope, threadId),
          attention: {
            wake: null,
            automationContext: null,
            unseenCompletion: null,
            queueFailure: false,
          },
        }));
      const snapshot: NormalizedApplicationSnapshot = {
        environments: [
          {
            id: environment.id,
            kind: environment.kind,
            label: { text: environment.label },
            available: environment.availability === "available",
            directoryBrowsing: "available",
          },
        ],
        projects: repository.listActiveProjects(scope).map((project) => ({
          id: project.id,
          name: project.name,
          revision: project.revision,
        })),
        workspaces: workspaces.map((workspace) => ({
          id: workspace.id,
          environmentId: workspace.environmentId,
          projectId: workspace.projectId,
          label: { text: workspace.displayName },
          displayPath: { text: workspace.canonicalPath },
          available: workspace.availability === "available",
        })),
        threads,
        groups: threadGroupRepository.list(scope).map((group) => ({
          id: group.id,
          name: group.name,
          revision: group.revision,
          mainThreadId: group.mainThreadId,
          memberCount: group.memberCount,
          activeMemberCount: group.activeMemberCount,
        })),
        forkOrigins: [],
        lineagePlacements: [],
        lineageFamilies: [],
        executionTargets: [
          {
            backendInstanceId: "backend-1",
            id: profile.id,
            environmentId: environment.id,
            label: { text: "Local Pi SDK" },
            backend: { label: { text: "Primary Pi" }, brand: "pi" },
            workspaceExecution: { kind: "direct_only" },
            available: true,
          },
        ],
        advisories: [],
        accountUsages: [],
        defaultNewThreadTargetId: profile.id,
        tasks: taskRepository.listAssociated(scope).map(presentAssociatedTask),
      };
      this.captureMetadata.set(snapshot, new Map([[environment.id, false]]));
      return snapshot;
    },
  };
  const applicationSnapshots = new ApplicationSnapshotPublicationBoundary(
    application as ApplicationSnapshotService,
    applicationHubs,
  );
  const threadGroups = new ThreadGroupService(
    threadGroupRepository,
    applicationSnapshots,
  );
  const threadRuntimes = {
    dismissNotice(scope: RequestScope, threadId: string, body: import("../../src/shared/protocol/api.js").DismissRuntimeNoticeRequest) {
      repository.getThread(scope, threadId);
      boundHubs.get(threadId)?.dismissNotice(body);
      quietHubs.dismissNotice(scope, threadId, body);
    },
    async captureLoadedState() {
      return undefined;
    },
    observeRuntimes(
      _scope: RequestScope,
      threadIds: readonly string[],
    ): ReadonlyMap<string, ThreadRuntimeObservation> {
      return new Map(
        threadIds.flatMap((threadId) => {
          const snapshot = boundHubs.get(threadId)?.snapshot;
          return snapshot
            ? [[threadId, {
                kind: "loaded" as const,
                runState: snapshot.runState,
                retirable: snapshot.runState === "idle" || snapshot.runState === "failed",
              },
                ] as const,
              ]
            : [];
        }),
      );
    },
    async commitWithRuntimesObserved<Result>(
      scope: RequestScope,
      threadIds: readonly string[],
      commit: (runtimes: ReadonlyMap<string, ThreadRuntimeObservation>,
      ) => Result,
    ): Promise<Result> {
      return commit(this.observeRuntimes(scope, threadIds));
    },
    async runWithRuntimeRetired<Result>(
      _scope: RequestScope,
      _threadId: string,
      operation: () => Promise<Result>,
    ): Promise<Result> {
      return operation();
    },
    async releaseProviderResidency() {},
    async captureLoadedRuntime(_scope: RequestScope, threadId: string) {
      const hub = boundHubs.get(threadId);
      const snapshot = hub?.snapshot;
      const generation = hub?.projectionGeneration;
      if (!snapshot || !generation) return undefined;
      return {
        kind: "conversation_runtime" as const,
        threadId,
        generation,
        runState: snapshot.runState,
        ...(snapshot.activeTurnId
          ? { activeTurnId: snapshot.activeTurnId }
          : {}),
      };
    },
    async forceResetLoadedRuntime(
      scope: RequestScope,
      threadId: string,
      expected: {
        generation: string;
        runState: string;
        activeTurnId?: string;
      },
    ) {
      const hub = boundHubs.get(threadId);
      if (
        !hub?.snapshot ||
        hub.projectionGeneration !== expected.generation ||
        hub.snapshot.runState !== expected.runState ||
        hub.snapshot.activeTurnId !== expected.activeTurnId
      ) {
        return false;
      }
      runtimeReplacementCaptures();
      hub.publish({
        type: "snapshot",
        generation: `projection-${threadId}-reset`,
        snapshot: await snapshots.snapshotFromActorCapture(scope, threadId),
      });
      return true;
    },
    quiet(scope: RequestScope, threadId: string) {
      repository.getThread(scope, threadId);
      const lease = quietHubs.acquire(scope, threadId);
      const hub = lease.hub;
      return {
        hub,
        generation: `application-${threadId}`,
        publishIfUnowned: (snapshot: NormalizedThreadSnapshot) =>
          hub.publish({
            type: "snapshot",
            generation: `application-${threadId}`,
            snapshot,
          }),
        release: lease.release,
      };
    },
    async acquire(scope: RequestScope, threadId: string) {
      const state = repository.getThread(scope, threadId);
      if (state.thread.backingState !== "bound") {
        throw new Error("bound_runtime_expected");
      }
      if (options.runtimeAcquireError) throw options.runtimeAcquireError;
      let hub = boundHubs.get(threadId);
      if (!hub) {
        runtimeEstablishmentCaptures();
        hub = new ThreadEventHub();
        hub.publish({
          type: "snapshot",
          generation: `projection-${threadId}`,
          snapshot: await snapshots.snapshotFromActorCapture(scope, threadId),
        });
        boundHubs.set(threadId, hub);
      }
      const runtimeHub = hub;
      return {
        actor: {},
        hub: runtimeHub,
        publishAuthoritativeReplacement: async () => {
          runtimeReplacementCaptures();
          return runtimeHub.publish({
            type: "snapshot",
            generation: `projection-${threadId}`,
            snapshot: await snapshots.snapshotFromActorCapture(scope, threadId),
          });
        },
        release: () => undefined,
      };
    },
    async publishAuthoritativeReplacementIfLoaded(
      scope: RequestScope,
      threadId: string,
    ) {
      const hub = boundHubs.get(threadId);
      if (!hub) return false;
      runtimeReplacementCaptures();
      hub.publish({
        type: "snapshot",
        generation: `projection-${threadId}`,
        snapshot: await snapshots.snapshotFromActorCapture(scope, threadId),
      });
      return true;
    },
  };
  const threadSnapshots = {
    schedule(scope: RequestScope, threadId: string) {
      void this.publish(scope, threadId);
    },
    scheduleMany(scope: RequestScope, threadIds: readonly string[]) {
      for (const threadId of threadIds) this.schedule(scope, threadId);
    },
    async publishAuthoritativeReplacement(
      scope: RequestScope,
      threadId: string,
    ) {
      const quiet = threadRuntimes.quiet(scope, threadId);
      try {
        return quiet.publishIfUnowned(await snapshots.snapshot(scope, threadId),
        )!;
      } finally {
        quiet.release();
      }
    },
    async publish(scope: RequestScope, threadId: string) {
      threadSnapshotPublications(scope, threadId);
      await this.publishAuthoritativeReplacement(scope, threadId);
    },
    async publishMany(scope: RequestScope, threadIds: readonly string[]) {
      for (const threadId of threadIds) await this.publish(scope, threadId);
      await applicationSnapshots.publishAuthoritativeReplacement(scope);
    },
  };
  inventory = new InventoryService(repository, {
    publishMany: (scope, states) =>
      threadSnapshots.publishMany(
        scope,
        states.map(({ threadId }) => threadId),
      ),
    publishApplicationThread: async (scope) => {
      await applicationSnapshots.publishAuthoritativeReplacement(scope);
    },
  });
  const threadArchives = new ThreadArchiveService({
    inventory: repository,
    lineage: lineageRepository,
    summaries: {
      listByIds: (scope, threadIds) =>
        threadIds.map((threadId) => ({
          ...summary(repository, scope, threadId),
          attention: {
            wake: null,
            automationContext: null,
            unseenCompletion: null,
            queueFailure: false,
          },
        })),
    },
    runtimes: threadRuntimes,
    publications: inventory,
    tasks: taskRepository,
    taskPublications: applicationSnapshots,
    executionWorkspaces: directThreadExecutionWorkspaceLifecycle,
  });
  const threadBulkInventory = new ThreadBulkInventoryService({
    inventory: repository,
    summaries: {
      listByIds: (scope, threadIds) =>
        threadIds.map((threadId) => ({
          ...summary(repository, scope, threadId),
          attention: {
            wake: null,
            automationContext: null,
            unseenCompletion: null,
            queueFailure: false,
          },
        })),
    },
    runtimes: threadRuntimes,
    inventoryService: inventory,
    tasks: taskRepository,
    taskPublications: applicationSnapshots,
  });
  const tasks = new TaskService(taskRepository, applicationSnapshots);
  const threadForceResets = new ThreadForceResetService({
    repository: new ThreadForceResetRepository(database),
    interactions: {
      listPending: () => [],
      abandonPending: async () => undefined,
    },
    runtimes: threadRuntimes,
    scheduleThreadPublications: (eventScope, threadIds) => {
      for (const affectedThreadId of threadIds) {
        threadSnapshots.schedule(eventScope, affectedThreadId);
      }
    },
    publishTaskChange: (eventScope, taskId) =>
      tasks.publishTaskChange(eventScope, taskId),
  });
  const automationRepository = new AutomationRepository(database);
  const automations = new AutomationService({
    repository: automationRepository,
    inventory: repository,
    publisher: {
      async publish(scope, threadId) {
        await threadSnapshots.publish(scope, threadId);
        await applicationSnapshots.publishThreadChange(scope, threadId);
      },
    },
    executionPolicy: { assertCanAutomate: () => undefined },
  });
  automations.bindDispatcher({
    dispatch: vi.fn().mockResolvedValue(undefined),
  } as never);
  const automationPrechecks = {
    test: vi.fn().mockResolvedValue({
      decision: "invoke",
      exitCode: 0,
      stdoutPreview: "ready",
      stderrPreview: "",
      stdoutWillBeIncluded: true,
      stdoutTruncated: false,
      stderrTruncated: false,
      effectivePromptBytes: 12,
    }),
  };
  const attention = {
    async dismiss(
      scope: RequestScope,
      threadId: string,
      attentionRequest: unknown,
    ) {
      repository.getThread(scope, threadId);
      attentionCalls.push({ threadId, request: attentionRequest });
    },
  };
  const config: AppConfig = {
    experimentalUsageEnabled: options.experimentalUsageEnabled ?? false,
    authenticationRequired: true, clientResponseCompression: options.clientResponseCompression ?? true,
    host: "127.0.0.1",
    port: 4783,
    stateDirectory,
    allowedTailscaleHosts: [],
    packagedClientOrigins: options.packagedClientOrigins ?? [],
    conversationRetentionMilliseconds: 600_000,
    conversationRuntimeBudget: 8,
  };
  const drain = new ApplicationDrainController();
  const requestOperations = new HttpRequestOperationGate();
  const unavailableSavedAgentRoute = () => {
    throw new Error("saved_agent_route_not_configured_in_fixture");
  };
  const workspaceFileRoots = new WorkspaceFileRootRepository(database);
  const questionDispatch = vi.fn(async () => undefined);
  const questions = new QuestionRequestService({
    repository: new QuestionRequestRepository(database, repository),
    inventory: repository,
    queue: new QueuedInputRepository(database),
    dispatch: { dispatchAdmitted: questionDispatch },
    gateway: { withConversation: async () => { throw new Error("runtime unavailable"); },
    },
    publish: () => undefined,
    onOpened: () => undefined,
  });
  const clientControls = new ClientControlService();
  const notifications = new NotificationService({
    repository: new NotificationRepository(database),
  });
  const app = createNormalizedApp({
    ...(options.authentication ? { authentication: options.authentication } : {}),
    clientControls,
    delegation: new DelegationRepository(
      repository,
      new ThreadAgentToolPolicyRepository(database, {
        eligibleToolIds: new Set(requestTools),
        presentationOptions: () => [{ surface: "native", modes: ["progressive", "individual"] }],
      }),
      new ConversationOperationRepository(database),
      () => {},
    ),
    ...(options.realtimeVoice ? { realtimeVoice: options.realtimeVoice } : {}),
    ...(options.terminals ? { terminals: options.terminals } : {}),
    usage: new UsageService(database, {enabled: options.experimentalUsageEnabled ?? false,
    }),
    workpads: {} as never,
    questions,
    cannedPrompts: new CannedPromptService(
      new CannedPromptRepository(database),
    ),
    turnSummaries: new TurnSummaryRepository(database, repository),
    turnBookmarks: new ConversationTurnBookmarkService(
      new ConversationTurnBookmarkRepository(database, repository),
      {
        handoffThreadChange: () => undefined,
      },
    ),
    config,
    csrfToken: "normalized-csrf",
    identity,
    ...(options.providerPulseEnabled === undefined
      ? {}
      : {
          providerPulse: {
            enabled: options.providerPulseEnabled,
            readStatus: async () => {
              throw new Error("provider_pulse_not_used");
            },
            checkAccount: async () => {
              throw new Error("provider_pulse_not_used");
            },
            checkAll: async () => {
              throw new Error("provider_pulse_not_used");
            },
            snapshot: async () => {
              throw new Error("provider_pulse_not_used");
            },
          },
        }),
    agentTools: options.agentTools ?? unavailableAgentToolRouterDependencies(),
    executionTargets: {
      read: async () => ({
        executionTargets: [
          {
            backendInstanceId: "backend-1",
            id: profile.id,
            environmentId: legacyEnvironment.id,
            label: { text: "Local Pi SDK" },
            backend: { label: { text: "Primary Pi" }, brand: "pi" },
            workspaceExecution: { kind: "direct_only" },
            available: true,
          },
        ],
        defaultTargetId: profile.id,
      }),
      requireSelectable: async (_scope, targetId) => {
        if (targetId !== profile.id) {
          throw new DomainError(
            "not_found",
            "The selected agent target is not available.",
          );
        }
      },
    },
    savedAgents: {
      list: unavailableSavedAgentRoute,
      get: unavailableSavedAgentRoute,
      createAgent: unavailableSavedAgentRoute,
      updateAgent: unavailableSavedAgentRoute,
      deleteAgent: unavailableSavedAgentRoute,
      options: unavailableSavedAgentRoute,
      resolveAgent: unavailableSavedAgentRoute,
      async createThread(
        scope: RequestScope,
        body: {
          workspaceId: string;
          title: string;
          configuration: { targetId?: string };
        },
      ) {
        const targetId = body.configuration.targetId;
        if (!targetId) {
          throw new DomainError(
            "not_found",
            "The selected agent target is not available.",
          );
        }
        if (targetId !== profile.id) {
          throw new DomainError(
            "not_found",
            "The selected agent target is not available.",
          );
        }
        const created = await lifecycle.createServerDraft(scope, {
          workspaceId: body.workspaceId,
          connectionProfileId: targetId,
          title: body.title,
        });
        return {
          threadId: created.applicationThreadId,
          workspaceId: body.workspaceId,
          targetId,
        };
      },
    } as never,
    threadTemplates: {} as never,
    applicationSnapshots,
    threadGroups,
    notifications,
    turnReplySpeech: new TurnReplySpeechService({
      inventory: repository,
      completions: new SubmissionCompletionRepository(database),
      notifications,
    }),
    principalPreferences: new PrincipalApplicationPreferenceService({
      repository: new PrincipalApplicationPreferenceRepository(database),
      now: () => 1_700_000_000_000,
    }),
    threads: snapshots as unknown as ThreadApplicationService,
    history: {
      async loadOlder(
        scope: RequestScope,
        threadId: string,
        cursor: string,
        limit: number,
      ) {
        repository.getThread(scope, threadId);
        historyCalls.push({ threadId, cursor, limit });
        const activityPage = options.activitySecret
          ? {
              orderedTurnIds: ["turn-history-activity"],
              turnsById: {
                "turn-history-activity": {
                  id: "turn-history-activity",
                  revision: 1,
                  status: "completed" as const,
                  endedBy: "agent_settled" as const,
                  orderedItemIds: [
                    "reasoning-history-activity",
                    "tool-history-activity",
                  ],
                },
              },
              summariesByTurnId: {},
              forksByTurnId: {
                "turn-history-activity": {
                  sourceTurnId: "turn-history-activity",
                  expectedTurnRevision: 1,
                  available: false,
                  unavailableReason: { text: "Forking is unavailable." },
                },
              },
              itemsById: {
                "reasoning-history-activity": {
                  id: "reasoning-history-activity",
                  turnId: "turn-history-activity",
                  kind: "reasoning" as const,
                  status: "completed" as const,
                  revision: 1,
                  summaryParts: [
                    { text: "Reviewing older normalized activity" },
                  ],
                  markdown: { text: options.activitySecret },
                },
                "tool-history-activity": {
                  id: "tool-history-activity",
                  turnId: "turn-history-activity",
                  kind: "tool" as const,
                  status: "completed" as const,
                  revision: 1,
                  phase: "completed" as const,
                  toolName: { text: options.activitySecret },
                  title: { text: options.activitySecret },
                  category: "other" as const,
                  arguments: { text: options.activitySecret },
                  result: {
                    content: [
                      {
                        kind: "text" as const,
                        value: { text: options.activitySecret },
                      },
                    ],
                    isError: false,
                  },
                },
              },
            }
          : options.outputImage
            ? {
                orderedTurnIds: ["turn-history-output-image"],
                turnsById: {
                  "turn-history-output-image": {
                    id: "turn-history-output-image",
                    revision: 1,
                    status: "completed" as const,
                    endedBy: "agent_settled" as const,
                    orderedItemIds: ["history-output-image"],
                  },
                },
                summariesByTurnId: {},
                forksByTurnId: {
                  "turn-history-output-image": {
                    sourceTurnId: "turn-history-output-image",
                    expectedTurnRevision: 1,
                    available: false,
                    unavailableReason: { text: "Forking is unavailable." },
                  },
                },
                itemsById: {
                  "history-output-image": {
                    id: "history-output-image",
                    turnId: "turn-history-output-image",
                    kind: "image" as const,
                    origin: { kind: "generated" as const },
                    status: "completed" as const,
                    revision: 1,
                    image: options.outputImage,
                  },
                },
              }
            : {
                orderedTurnIds: [],
                turnsById: {},
                summariesByTurnId: {},
                forksByTurnId: {},
                itemsById: {},
              };
        return {
          eventId: "10000000-0000-4000-8000-000000000099.1",
          projectionGeneration: "projection-1",
          event: {
            type: "history_prepend",
            generation: "projection-1",
            page: {
              ...activityPage,
              forkSource: {
                selectedCompletedTurn: {
                  available: false,
                  unavailableReason: { text: "No turns are loaded." },
                },
                latestProviderSnapshot: {
                  available: false,
                  unavailableReason: {
                    text: "Provider snapshots are unavailable.",
                  },
                },
              },
            },
          },
        };
      },
      async seekTurn(scope: RequestScope, threadId: string, turnId: string) {
        repository.getThread(scope, threadId);
        historySeekCalls.push({ threadId, turnId });
        if (options.activitySecret) {
          const snapshot = threadSnapshot(
            repository,
            scope,
            threadId,
            canCloneOnRun,
            options.activitySecret,
            options.outputImage,
          );
          return {
            status: "found" as const,
            targetTurnId: "turn-activity",
            page: {
              orderedTurnIds: ["turn-activity"],
              turnsById: {
                "turn-activity": snapshot.turnsById["turn-activity"]!,
              },
              forkSource: snapshot.forkSource,
              summariesByTurnId: {},
              forksByTurnId: {
                "turn-activity": snapshot.forksByTurnId["turn-activity"]!,
              },
              itemsById: {
                "reasoning-activity": snapshot.itemsById["reasoning-activity"]!,
                "reasoning-without-summary":
                  snapshot.itemsById["reasoning-without-summary"]!,
              },
            },
          };
        }
        return { status: "not_found" as const, targetTurnId: turnId };
      },
    } as never,
    threadRuntimes: threadRuntimes as unknown as ThreadRuntimeCoordinator,
    threadSnapshots: threadSnapshots as unknown as ThreadSnapshotPublisher,
    lifecycle: lifecycle as unknown as ConversationLifecycleService,
    inventory,
    composerAttachments:
      options.composerAttachments ??
      ({
        upload: async () => {
          throw new Error(
            "composer_attachment_route_not_configured_in_fixture",
          );
        },
        openContent: async () => {
          throw new Error(
            "composer_attachment_route_not_configured_in_fixture",
          );
        },
      } as unknown as ComposerAttachmentService),
    outputArtifacts:
      options.outputArtifacts ??
      ({
        openImage: async () => {
          throw new Error("output_artifact_route_not_configured_in_fixture");
        },
      } as unknown as OutputArtifactService),
    threadArchives,
    threadBulkInventory,
    threadExecutionWorkspaces: directThreadExecutionWorkspaceLifecycle,
    threadForceResets,
    tasks,
    workspaceFiles: new WorkspaceFileService(
      repository,
      workspaceFileRoots,
      new WorkspaceFileLinkedWorktreeRepository(database),
      execution,
      options.workspaceFileProvider?.(
        new LocalWorkspaceFileProvider({
          scope: owner,
          environmentId: legacyEnvironment.id,
        }),
      ) ??
        new LocalWorkspaceFileProvider({
          scope: owner,
          environmentId: legacyEnvironment.id,
        }),
      { publishApplicationThreadChanges: async () => undefined },
    ),
    workspaceDiffReviews: new WorkspaceDiffReviewService(
      repository,
      workspaceFileRoots,
      new WorkspaceFileLinkedWorktreeRepository(database),
      new WorkspaceDiffReviewRepository(database),
    ),
    attention: attention as unknown as ThreadAttentionService,
    execution,
    automations,
    automationPrechecks:
      automationPrechecks as unknown as AutomationPrecheckExecutor,
    drain,
    requestOperations,
    lineage: {
      forkManual: async (input) => {
        forkCalls.push(input);
        await options.forkManualGate;
        repository.listWorkspaces(input.scope);
        if (input.mutationId === "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee") {
          return {
            status: "recovery_required" as const,
            childThreadId: "11111111-1111-4111-8111-111111111111",
            retryable: false,
            uncertaintyKind: "fork_unknown" as const,
            diagnostic: "Provider creation outcome is unknown.",
          };
        }
        if (input.mutationId === "ffffffff-ffff-4fff-8fff-ffffffffffff") {
          return {
            status: "aborted" as const,
            childThreadId: "11111111-1111-4111-8111-111111111111",
            diagnostic: "Provider proved the fork was not created.",
            restartable: false,
          };
        }
        return {
          status: "created" as const,
          childThreadId: "11111111-1111-4111-8111-111111111111",
        };
      },
      updatePlacement: async (input) => {
        placementCalls.push(input);
        return {
          childThreadId: input.childThreadId,
          mode: input.mode,
          revision: input.expectedRevision + 1,
          updatedAt: new Date(2_000).toISOString(),
        };
      },
      listDescendants: async (input) => {
        descendantCalls.push(input);
        return { descendants: [] };
      },
    },
    discoverWorkspace: async (_scope, workspaceId) => {
      discoveryCalls.push(workspaceId);
    },
  });
  const withHost = (test: request.Test) => test.set("Host", "127.0.0.1:4783");
  const mutate = (test: request.Test) =>
    withHost(test).set("X-CSRF-Token", "normalized-csrf");
  return {
    app,
    notifications,
    applicationSnapshots,
    questions,
    questionDispatch,
    drain,
    requestOperations,
    owner,
    profile,
    database,
    repository,
    inventory,
    workspacePath,
    supplementalPath,
    secondWorkspacePath,
    environmentId: legacyEnvironment.id,
    operationCalls,
    attentionCalls,
    historyCalls,
    historySeekCalls,
    discoveryCalls,
    forkCalls,
    placementCalls,
    descendantCalls,
    applicationHubs,
    quietHubs,
    runtimeEstablishmentCaptures,
    runtimeReplacementCaptures,
    threadSnapshotPublications,
    async loadBoundHub(threadId: string) {
      const runtime = await threadRuntimes.acquire(owner, threadId);
      runtime.release();
      return runtime.hub;
    },
    disableCloneAutomation() {
      canCloneOnRun = false;
    },
    bindThread(threadId: string) {
      database.transaction(() => {
        database
          .prepare(
            `
              UPDATE application_threads
              SET backing_state = 'bound'
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
            `,
          )
          .run(owner.tenantId, owner.principalId, threadId);
        database
          .prepare(
            `
              INSERT INTO conversation_bindings(
                tenant_id, owner_principal_id, application_thread_id,
                backend_instance_id, connection_profile_id,
                execution_environment_id, backend_conversation_id, created_at
              )
              SELECT tenant_id, owner_principal_id, id, backend_instance_id,
                connection_profile_id, environment_id, ?, ?
              FROM application_threads
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
            `,
          )
          .run(
            `backend-${threadId}`,
            Date.now(),
            owner.tenantId,
            owner.principalId,
            threadId,
          );
      })();
    },
    withHost,
    mutate,
    close() {
      clientControls.close();
      inputActivity.close();
      execution.close();
      database.close();
    },
  };
}

describe("normalized HTTP application contract", () => {
  it("admits Realtime negotiation only from the current scoped packaged client", async () => {
    const realtimeVoice = {
      status: vi.fn(() => ({ available: true, call: null })),
      start: vi.fn(async () => ({ answerSdp: "v=0\r\n", leaseMilliseconds: 15_000 })),
      heartbeat: vi.fn(() => ({ leaseMilliseconds: 15_000, standby: true })),
      camera: vi.fn(async () => {}),
      end: vi.fn<() => RealtimeVoiceEndResponse>(() => ({ reason: "inactivity" })),
    };
    const current = await fixture({ realtimeVoice });
    try {
      const status = () => current.withHost(request(current.app).get("/api/realtime-voice/status"));
      const register = async (platform: "android" | "browser" | "electron") =>
        (await current.mutate(request(current.app).post("/api/client-registration")).send({
          platform,
          capabilities: { navigate: true, openUrl: platform === "android", voice: platform !== "browser", voiceSettings: platform !== "browser" },
          state: { runtime: { foreground: true, voiceReady: false, interactionActive: false }, settings: null },
        }).expect(200)).body as { clientId: string; connectionToken: string };
      await status().expect(409);
      const browser = await register("browser");
      await status().set("X-Sedes-Client", browser.connectionToken).expect(403);
      const device = await register("android");
      const threadId = randomUUID();
      const input = { callId: randomUUID(), target: { kind: "thread", threadId }, offerSdp: "v=0\r\n" };
      const callsPath = "/api/realtime-voice/calls";
      const post = (path: string) =>
        current.mutate(request(current.app).post(path)).set("X-Sedes-Client", device.connectionToken);
      await status().set("X-Sedes-Client", device.connectionToken).expect(200, { available: true, call: null });
      await post(callsPath).set("X-Test-Foreign-Principal", "yes").send(input).expect(409);
      await post(callsPath).send({ ...input, clientId: browser.clientId }).expect(400);
      await post(callsPath).send({ ...input, target: undefined, threadId }).expect(400);
      for (const target of [
        { kind: "thread" },
        { kind: "thread", threadId: "invalid" },
        { kind: "responses", threadId },
        { kind: "responses", model: "gpt-6-sol" },
      ]) {
        await post(callsPath).send({ ...input, target }).expect(400);
      }
      expect(realtimeVoice.start).not.toHaveBeenCalled();
      await post(callsPath).send(input).expect(200, { answerSdp: "v=0\r\n", leaseMilliseconds: 15_000 });
      expect(realtimeVoice.start).toHaveBeenCalledWith(current.owner, {
        ...input, clientId: device.clientId, deviceName: "Anonymous android", platform: "android",
      }, expect.any(AbortSignal));
      const call = `${callsPath}/${input.callId}`;
      await post(`${call}/heartbeat`).send({ mediaConnected: true }).expect(200, { leaseMilliseconds: 15_000, standby: true });
      expect(realtimeVoice.heartbeat).toHaveBeenCalledWith(current.owner, device.clientId, input.callId, true);
      const camera = `${call}/camera`;
      const change = { revision: 1, pauseRevision: 0, sharing: true };
      await post(camera).set("X-Test-Foreign-Principal", "yes").send(change).expect(409);
      const desktop = await register("electron");
      await post(camera).set("X-Sedes-Client", desktop.connectionToken).send(change).expect(403);
      for (const invalid of [{ revision: 0 }, { revision: 1.5 }, { pauseRevision: -1 }, { sharing: "true" },
        { clientId: device.clientId }, { image: "pixels" }, { instructions: "hello" }]) {
        await post(camera).send({ ...change, ...invalid }).expect(400);
      }
      expect(realtimeVoice.camera).not.toHaveBeenCalled();
      await post(camera).send(change).expect(200, change);
      expect(realtimeVoice.camera).toHaveBeenCalledWith(current.owner, device.clientId, input.callId, change);
      const reason = "The default thread’s backend is unavailable.";
      realtimeVoice.heartbeat.mockImplementationOnce(() => { throw new DomainError("realtime_reply_runtime_unavailable", reason); });
      await post(`${call}/heartbeat`).send({ mediaConnected: true }).expect(409, {
        error: { code: "realtime_reply_runtime_unavailable", message: reason, retryable: false },
      });
      await post(`${call}/end`).send({}).expect(200, { reason: "inactivity" });
      expect(realtimeVoice.end).toHaveBeenCalledWith(current.owner, device.clientId, input.callId);

      const gptInput = { ...input, callId: randomUUID(), target: { kind: "responses" } };
      await post(callsPath).send(gptInput).expect(200, { answerSdp: "v=0\r\n", leaseMilliseconds: 15_000 });
      expect(realtimeVoice.start).toHaveBeenLastCalledWith(current.owner, {
        ...gptInput, clientId: device.clientId, deviceName: "Anonymous android", platform: "android",
      }, expect.any(AbortSignal));
      const gptCall = `${callsPath}/${gptInput.callId}`;
      realtimeVoice.heartbeat.mockImplementationOnce(() => {
        throw new DomainError("realtime_responses_unavailable", "The GPT call model is unavailable.");
      });
      await post(`${gptCall}/heartbeat`).send({ mediaConnected: true }).expect(503, {
        error: { code: "realtime_responses_unavailable", message: "The GPT call model is unavailable.", retryable: false },
      });
      realtimeVoice.end.mockReturnValueOnce({ reason: "responses_unavailable" });
      await post(`${gptCall}/end`).send({}).expect(200, { reason: "responses_unavailable" });
    } finally { current.close(); }
  });

  it("dismisses only authorized in-memory notices without attaching or capturing a runtime", async () => {
    const current = await fixture();
    try {
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" } }).expect(201);
      const created = await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id }, executionWorkspace: { kind: "direct" }, title: "Notices" }).expect(201);
      const threadId = created.body.threadId;
      const endpoint = `/api/threads/${threadId}/notices/dismiss`;
      await current.mutate(request(current.app).post(endpoint)).send({ generation: "gone", noticeId: "gone" }).expect(204);
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
      current.bindThread(threadId);
      const hub = await current.loadBoundHub(threadId);
      hub.publish({ type: "notice", generation: hub.projectionGeneration!, notice: { id: "provider-notice", tone: "warning",
        message: { text: "Provider warning" }, createdAt: "2026-10-17T12:00:00.000Z" } });
      const body = { generation: hub.projectionGeneration!, noticeId: hub.currentCheckpoint()!.notices[0]!.id };
      current.runtimeEstablishmentCaptures.mockClear(); current.runtimeReplacementCaptures.mockClear(); current.threadSnapshotPublications.mockClear();
      await current.withHost(request(current.app).post(endpoint)).send(body).expect(403); // Missing CSRF.
      await current.mutate(request(current.app).post(endpoint)).set("X-Test-Foreign-Principal", "yes").send(body).expect(404);
      await current.mutate(request(current.app).post(`/api/threads/${randomUUID()}/notices/dismiss`)).send(body).expect(404);
      await current.mutate(request(current.app).post(endpoint)).send({ ...body, principalId: current.owner.principalId }).expect(400);
      await current.mutate(request(current.app).post(endpoint)).send({ noticeId: body.noticeId }).expect(400);
      expect(hub.currentCheckpoint()!.notices).toHaveLength(1);
      await current.mutate(request(current.app).post(endpoint)).send({ ...body, generation: "stale" }).expect(204);
      expect(hub.currentCheckpoint()!.notices).toHaveLength(1);
      await current.mutate(request(current.app).post(endpoint)).send(body).expect(204);
      expect(hub.currentCheckpoint()!.notices).toEqual([]);
      const watermark = hub.watermark;
      await current.mutate(request(current.app).post(endpoint)).send(body).expect(204);
      expect(hub.watermark).toBe(watermark);
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
      expect(current.runtimeReplacementCaptures).not.toHaveBeenCalled();
      expect(current.threadSnapshotPublications).not.toHaveBeenCalled();
    } finally { current.close(); }
  });

  it("reads an authorized thread summary without establishing a runtime", async () => {
    const current = await fixture();
    try {
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" },
        }).expect(201);
      const created = await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id }, executionWorkspace: { kind: "direct" }, title: "Default thread",
        }).expect(201);
      const threadId = created.body.threadId;
      const result = await current.withHost(request(current.app).get(`/api/threads/${threadId}/summary`)).expect(200);
      expect(result.body).toMatchObject({ id: threadId, title: { text: "Default thread" }, available: true,
      });
      expect(result.headers["cache-control"]).toBe("no-store");
      await current.withHost(request(current.app).get(`/api/threads/${threadId}/summary`)).set("X-Test-Foreign-Principal", "yes").expect(404);
      await current.withHost(request(current.app).get(`/api/threads/${randomUUID()}/summary`),
        ).expect(404);
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
    } finally { current.close(); }
  });

  it("searches saved summaries under the authenticated scope without attaching history", async () => {
    const authRoot = await mkdtemp(path.join(os.tmpdir(), "sedes-thread-search-auth-"));
    roots.push(authRoot);
    const authRepository = new AuthenticationRepository(authRoot);
    const authentication = new AuthenticationAdmission(authRepository, authRoot);
    const device = authRepository.exchangePairing({
      token: authRepository.createPairing({ kind: "management" }).token,
      clientName: "Thread search fixture",
      kind: "device",
    })!;
    const current = await fixture({ authentication });
    try {
      const authenticated = (test: request.Test) => current.withHost(test)
        .auth(device.credential, { type: "bearer" });
      const session = await authenticated(request(current.app).get("/api/application/session")).expect(200);
      const mutate = (test: request.Test) => authenticated(test).set("X-CSRF-Token", session.body.csrfToken);
      const workspace = await mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "Search project" },
        }).expect(201);
      const created = await mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "First conversation",
        }).expect(201);
      const threadId = created.body.threadId;
      const { tenantId, principalId } = current.owner;
      current.database.prepare(`INSERT INTO turn_summaries
        (tenant_id, principal_id, thread_id, turn_id, source_digest, revision, summary_text, origin)
        VALUES (?, ?, ?, ?, ?, 1, ?, 'manual')`)
        .run(tenantId, principalId, threadId, "turn-old", "0".repeat(64), "Reviewed Multiplexing for the event stream.");
      current.database.prepare(`UPDATE thread_principal_state SET inventory_state='archived', state_changed_at=?
        WHERE tenant_id=? AND principal_id=? AND thread_id=?`)
        .run(Date.now(), tenantId, principalId, threadId);

      const endpoint = "/api/threads/search";
      const input = { query: " multiplexing ", lifecycle: "archived" };
      const search = () => mutate(request(current.app).post(endpoint));
      const result = await search().send(input).expect(200).expect("Cache-Control", "no-store");
      expect(result.body.items).toHaveLength(1);
      expect(result.body.items[0]).toMatchObject({
        thread: { id: threadId, title: "First conversation", lifecycle: "archived" },
        summary: { turnId: "turn-old", revision: 1, excerpt: { match: "Multiplexing" } },
      });
      await search().set("X-Test-Foreign-Principal", "yes").send(input).expect(200, { items: [] });
      await search().send({ ...input, principalId }).expect(400);
      await current.withHost(request(current.app).post(endpoint)).send(input).expect(401);
      await authenticated(request(current.app).post(endpoint)).send(input).expect(403);
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
      expect(current.historyCalls).toHaveLength(0);
      expect(current.historySeekCalls).toHaveLength(0);
    } finally {
      current.close();
      authentication.close();
      authRepository.close();
    }
  });

  it("disables all experimental usage reports by default before parsing or reading accounting", async () => {
    const current = await fixture();
    const reads = vi.spyOn(UsageService.prototype, "read");
    const availability = vi.spyOn(UsageService.prototype, "availability");
    const analytics = vi.spyOn(UsageService.prototype, "analytics");
    const facets = vi.spyOn(UsageService.prototype, "facets");
    try {
      const session = await current.withHost(request(current.app).get("/api/application/session")).expect(200);
      expect(session.body.experimentalUsageEnabled).toBe(false);
      const id = "00000000-0000-4000-8000-000000000099";
      const responses = [
        await current.withHost(request(current.app).get(`/api/threads/${id}/usage`)).expect(403),
        await current.withHost(request(current.app).get(`/api/threads/${id}/usage/turns/turn`),
          ).expect(403),
        await current.mutate(request(current.app).post(`/api/threads/${id}/usage/turn-availability`,
            ),
          ).send({invalid:true}).expect(403),
        await current.mutate(request(current.app).post("/api/usage/analytics")).send({invalid:true}).expect(403),
        await current.mutate(request(current.app).post("/api/usage/facets")).send({invalid:true}).expect(403),
      ];
      for (const response of responses) expect(response.body).toMatchObject({error:{code:"experimental_usage_disabled",message:"Experimental usage accounting is disabled on this server.",retryable:false,
          },
        });
      expect(reads).not.toHaveBeenCalled(); expect(availability).not.toHaveBeenCalled(); expect(analytics).not.toHaveBeenCalled();
      expect(facets).not.toHaveBeenCalled();
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
    } finally { reads.mockRestore(); availability.mockRestore(); analytics.mockRestore(); facets.mockRestore(); await current.close(); }
  });
  it("reads durable usage and known empty turns without acquiring a provider", async () => {
    const current=await fixture({experimentalUsageEnabled: true});
    try {
      const workspace=await current.mutate(request(current.app).post("/api/workspaces/open")).send({environmentId:current.environmentId,path:current.workspacePath,project:{kind:"new",name:"workspace"},
        }).expect(201);
      const created=await current.mutate(request(current.app).post("/api/threads")).send({workspaceId:workspace.body.id,configuration:{kind:"custom",targetId:current.profile.id},executionWorkspace:{kind:"direct"},title:"Usage",
        }).expect(201);
      const threadId=created.body.threadId;
      const usage=new UsageService(current.database, {enabled: true});
      usage.registerVisibleTurns(current.owner,threadId,[{id:"known-turn",revision:1,status:"completed",orderedItemIds:[],
        },
      ]);
      const session=await current.withHost(request(current.app).get(`/api/threads/${threadId}/usage`)).expect(200);
      expect(session.headers["cache-control"]).toBe("no-store");
      expect(session.body.state).toBe("unavailable");
      expect(session.body.summary.metrics.input.value).toBeNull();
      const turn=await current.withHost(request(current.app).get(`/api/threads/${threadId}/usage/turns/known-turn`,
          ),
        ).expect(200);
      expect(turn.body.turnState).toBe("completed");
      await current.withHost(request(current.app).get(`/api/threads/${threadId}/usage/turns/foreign-turn`,
          ),
        ).expect(404);
      await current.withHost(request(current.app).get(`/api/threads/00000000-0000-4000-8000-000000000099/usage`,
          ),
        ).expect(404);
      const availability=await current.mutate(request(current.app).post(`/api/threads/${threadId}/usage/turn-availability`,
          ),
        ).send({turnIds:["known-turn","foreign-turn"]}).expect(200);
      expect(availability.headers["cache-control"]).toBe("no-store");
      expect(availability.body.turns).toEqual([{turnId:"known-turn",available:false},{turnId:"foreign-turn",available:false},
      ]);
      await current.mutate(request(current.app).post(`/api/threads/${threadId}/usage/turn-availability`,
          ),
        ).send({turnIds:["known-turn"],principalId:"forged"}).expect(400);
      await current.mutate(request(current.app).post(`/api/threads/00000000-0000-4000-8000-000000000099/usage/turn-availability`,
          ),
        ).send({turnIds:["known-turn"]}).expect(404);
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
    } finally {await current.close();}
  });

  it("reads a turn's reply speech by server-derived scope and the principal's current phases", async () => {
    const current = await fixture();
    try {
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const threadId = (await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" }, title: "Reply speech",
          })
        .expect(201)).body.threadId as string;
      current.bindThread(threadId);
      const completions = new SubmissionCompletionRepository(current.database);
      const observe = (acceptedAt: number, turnId: string, final: string | null,
      ) => {
        const operationId = randomUUID();
        completions.recordAccepted(current.owner, threadId, { operationId, acceptedAt, backendCorrelation: operationId,
        });
        completions.observeCompletion(current.owner, threadId, operationId, {
          completionIdentity: `completion-${operationId}`, observedAt: acceptedAt, createAttention: false,
          finalized: { applicationTurnId: turnId, outcome: "completed", result: { text: "Whole reply" },
            classifiedResult: final === null ? null : { partial: null, provisional: { text: "Looking." }, final: { text: final }, unclassified: null,
                  },
          },
        });
      };
      // A steer gives one turn two classified observations; the later accepted one is read.
      observe(1_000, "turn-steered", "Before the steer.");
      observe(2_000, "turn-steered", "After the steer.");
      observe(3_000, "turn-legacy", null);
      const read = (turnId: string, targetThreadId = threadId) => current
        .withHost(request(current.app).get(`/api/threads/${targetThreadId}/turns/${turnId}/reply-speech`,
          ),
        );

      const fresh = await read("turn-steered").expect(200).expect("Cache-Control", "no-store");
      expect(fresh.body).toEqual({ assistantResult: { final: { text: "After the steer." }, unclassified: null,
        },
      });
      const { silenced: _silenced, revision, ...settings } = (await current
        .withHost(request(current.app).get("/api/application/notifications")).expect(200)).body;
      await current.mutate(request(current.app).put("/api/application/notifications"))
        .send({ ...settings, assistantResultPhases: ["provisional", "final"], expectedRevision: revision,
        })
        .expect(200);
      expect((await read("turn-steered").expect(200)).body)
        .toEqual({ assistantResult: { provisional: { text: "Looking." }, final: { text: "After the steer." },
        },
      });
      // Without a classification the stored whole reply is read; null means nothing was stored.
      expect((await read("turn-legacy").expect(200)).body).toEqual({ assistantResult: { unclassified: { text: "Whole reply" } },
      });
      expect((await read("turn-missing").expect(200).expect("Cache-Control", "no-store")).body,
      )
        .toEqual({ assistantResult: null });

      await read("turn-steered").set("X-Test-Foreign-Principal", "yes").expect(404)
        .expect(({ body }) => expect(body.error.code).toBe("not_found"));
      await read("turn-steered", randomUUID()).expect(404);
      await read("not-a-thread", "not-a-thread").expect(400);
      await read("t".repeat(161)).expect(400);
      expect((await read("t".repeat(160)).expect(200)).body).toEqual({ assistantResult: null,
      });
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
      expect(current.operationCalls).toHaveLength(0);
    } finally {
      current.close();
    }
  });

  it("aggregates principal usage analytics with labels from the real schema", async () => {
    const current=await fixture({experimentalUsageEnabled: true});
    try {
      const workspace=await current.mutate(request(current.app).post("/api/workspaces/open")).send({environmentId:current.environmentId,path:current.workspacePath,project:{kind:"new",name:"workspace"},
        }).expect(201);
      const created=await current.mutate(request(current.app).post("/api/threads")).send({workspaceId:workspace.body.id,configuration:{kind:"custom",targetId:current.profile.id},executionWorkspace:{kind:"direct"},title:"Analytics",
        }).expect(201);
      const threadId=created.body.threadId as string;
      const thread=current.database.prepare("SELECT backend_instance_id AS backend, environment_id AS environment FROM application_threads WHERE id=?",
        ).get(threadId) as {backend:string;environment:string};
      const db=current.database;
      db.prepare("INSERT INTO usage_thread_state(tenant_id,principal_id,thread_id) VALUES(?,?,?)",
      ).run(current.owner.tenantId,current.owner.principalId,threadId);
      db.prepare(`INSERT INTO usage_sources(id,tenant_id,principal_id,thread_id,backend_id,environment_id,workspace_id,native_namespace,native_session,epoch,normalization_version,baseline,capture_state)
        VALUES('analytics-source',?,?,?,?,?,?,'store','native','epoch','v1','unknown','idle')`,
      ).run(current.owner.tenantId,current.owner.principalId,threadId,thread.backend,thread.environment,workspace.body.id,
      );
      db.prepare(`INSERT INTO usage_observations(source_id,observation_id,revision,fingerprint,evidence_json,normalization_version,occurred_at,received_at)
        VALUES('analytics-source','entry','1','fingerprint','{"facts":[]}','v1','2026-09-02T12:00:00.000Z','2026-09-02T12:00:01.000Z')`,
      ).run();
      db.prepare(`INSERT INTO usage_increments(tenant_id,principal_id,thread_id,source_id,fact_id,observation_id,observation_revision,backend_id,backend_kind,environment_id,workspace_id,
          agent_role,activity,provider,model,effort,placement,occurred_at,input,output,cost_units,currency,cost_kind,costed)
        VALUES(?,?,?,'analytics-source','fact','entry','1',?,'pi',?,?,'main','model','anthropic','claude','high','reported','2026-09-02T12:00:00.000Z',120,30,2500000000000,'USD','estimated',1)`,
      )
        .run(current.owner.tenantId,current.owner.principalId,threadId,thread.backend,thread.environment,workspace.body.id,
      );
      const body={from:"2026-09-01T00:00:00.000Z",to:"2026-09-03T00:00:00.000Z",timeZone:"America/Chicago",bucket:"auto",filters:{effort:["high"]},groupBy:"thread",
        matrix:{rows:"thread",columns:"model"},breakdownLimit:10,breakdownDimensions:["thread","workspace","environment","backend"],includeHeatmap:false,includeCoverage:false,
      };
      await current.withHost(request(current.app).post("/api/usage/analytics")).send(body).expect(403);
      const response=await current.mutate(request(current.app).post("/api/usage/analytics")).send(body).expect(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).toMatchObject({bucket:"hour",totals:{tokens:"150",costs:[{currency:"USD",amount:"2.5",kind:"estimated"}],
        },
        timeline:{series:[{key:threadId,totals:{input:"120"}}]},matrix:{cells:[{row:threadId,column:"claude"}]},
      });
      expect(response.body.labels.thread[threadId]).toMatchObject({label:"Analytics",kind:"pi",retired:false,workspaceId:workspace.body.id,
      });
      expect(response.body.labels.workspace[workspace.body.id].label).toBe(db.prepare("SELECT display_name FROM workspaces WHERE id=?").pluck().get(workspace.body.id),
      );
      expect(response.body.labels.environment[thread.environment].label,
      ).toBeTruthy();
      expect(response.body.labels.backend[thread.backend]).toMatchObject({kind:"pi",
      });
      expect(Object.keys(response.body.breakdowns).sort()).toEqual(["backend","environment","thread","workspace"]);
      expect(response.body.heatmap).toBeNull();
      expect(response.body.coverage).toBeNull();
      expect(response.body).not.toHaveProperty("facets");
      const facetBody={from:body.from,to:body.to,timeZone:body.timeZone,bucket:body.bucket,filters:body.filters,dimension:"thread",search:"Analytics"};
      await current.withHost(request(current.app).post("/api/usage/facets")).send(facetBody).expect(403);
      const choices=await current.mutate(request(current.app).post("/api/usage/facets")).send(facetBody).expect(200);
      expect(choices.headers["cache-control"]).toBe("no-store");
      expect(choices.body).toMatchObject({from:response.body.from,to:response.body.to,dimension:"thread",choices:[{key:threadId,tokens:"150"}]});
      expect(choices.body.labels[threadId]).toEqual(response.body.labels.thread[threadId]);
      expect(choices.body).not.toHaveProperty("totals");
      await current.mutate(request(current.app).post("/api/usage/facets")).send({...facetBody,principalId:"forged"}).expect(400);
      await current.mutate(request(current.app).post("/api/usage/facets")).send({...facetBody,dimension:"effort"}).expect(400);
      await current.mutate(request(current.app).post("/api/usage/facets")).send({...facetBody,timeZone:"Nowhere/Invalid"}).expect(400);
      const filtered=await current.mutate(request(current.app).post("/api/usage/analytics")).send({...body,filters:{effort:[null]}}).expect(200);
      expect(filtered.body.totals.increments).toBe("0");
      await current.mutate(request(current.app).post("/api/usage/analytics")).send({...body,principalId:"forged"}).expect(400);
      await current.mutate(request(current.app).post("/api/usage/analytics")).send({...body,timeZone:"Nowhere/Invalid"}).expect(400);
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
    } finally {await current.close();}
  });

  it("manages locations and restores the same identity through Add project", async () => {
    const current = await fixture();
    try {
      const newProject = { kind: "new", name: "workspace" };
      const opened = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: newProject,
        }).expect(201);
      const id = opened.body.id;
      const projectId = opened.body.projectId;
      expect(opened.body).toEqual({ id, projectId: current.repository.getWorkspace(current.owner, id).projectId,
      });
      await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath,
        }).expect(400);
      await current.withHost(request(current.app).get("/api/workspaces")).expect(404);
      const listed = await current.withHost(request(current.app).get("/api/projects")).expect(200);
      const project = listed.body.projects.find((entry: { id: string }) => entry.id === projectId,
      );
      expect(project).toMatchObject({ name: "workspace", removed: false, locations: [{ id, removed: false, removedWithProject: false, path: current.workspacePath, environmentId: current.environmentId,
          },
        ],
      });
      const location = project.locations[0];
      await current.withHost(request(current.app).post(`/api/workspaces/${id}/remove`))
        .send({ expectedRevision: location.revision }).expect(403);
      await current.mutate(request(current.app).post(`/api/workspaces/${id}/remove`))
        .send({ expectedRevision: location.revision, principalId: "forged" }).expect(400);
      await current.mutate(request(current.app).post(`/api/workspaces/${id}/remove`))
        .send({ expectedRevision: location.revision + 1 }).expect(409);
      const removed = await current.mutate(request(current.app).post(`/api/workspaces/${id}/remove`))
        .send({ expectedRevision: location.revision }).expect(200);
      expect(removed.body).toMatchObject({ id: projectId, removed: false, locations: [{ id, removed: true }],
      });
      const snapshot = await current.withHost(request(current.app).get("/api/application/snapshot")).expect(200);
      expect(snapshot.body.workspaces.some((entry: { id: string }) => entry.id === id,
        ),
      ).toBe(false);
      // The emptied project stays active and listed.
      expect(snapshot.body.projects).toContainEqual(expect.objectContaining({ id: projectId, name: "workspace" }),
      );
      const restored = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: newProject,
        }).expect(201);
      expect(restored.body).toEqual({ id, projectId });
      const repeated = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: newProject,
        }).expect(201);
      expect(repeated.body).toEqual({ id, projectId });
      expect(current.repository.listProjects(current.owner).flatMap(({ locations }) => locations).filter((entry) => entry.id === id),
      ).toHaveLength(1);
      const reopened = await current.mutate(request(current.app).post(`/api/workspaces/${id}/open`)).expect(200);
      expect(reopened.body).toEqual({ id, projectId });
    } finally { current.close(); }
  });

  it("serves project rename, move, merge, removal blockers, and per-location restore", async () => {
    const current = await fixture();
    try {
      const open = async (directory: string, project: unknown) => (await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: directory, project,
            }).expect(201)).body as { id: string; projectId: string };
      const projects = async () => (await current.withHost(request(current.app).get("/api/projects")).expect(200)).body.projects as Array<{
        id: string; name: string; revision: number; membershipRevision: number; removed: boolean;
        locations: Array<{ id: string; revision: number; removed: boolean; removedWithProject: boolean;
          }>;
      }>;
      const projectOf = async (projectId: string) => (await projects()).find(({ id }) => id === projectId)!;
      const primary = await open(current.workspacePath, { kind: "new", name: "  Primary  ",
      });
      const second = await open(current.secondWorkspacePath, { kind: "existing", projectId: primary.projectId,
      });
      expect(second.projectId).toBe(primary.projectId);
      const supplemental = await open(current.supplementalPath, { kind: "new", name: "Supplemental",
      });
      // A known directory keeps its project; naming another one is a conflict, never a move.
      // The conflict names the location and its project, so Add project can offer the move.
      const elsewhere = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.secondWorkspacePath, project: { kind: "existing", projectId: supplemental.projectId },
        })
        .expect(409);
      const primaryListing = await projectOf(primary.projectId);
      expect(elsewhere.body).toEqual({
        error: { code: "conflict", message: "This directory already belongs to another project. Move it instead.", retryable: false,
        },
        conflict: {
          reason: "other_project", workspaceId: second.id,
          locationRevision: primaryListing.locations.find(({ id }) => id === second.id,
          )!.revision, locationRemoved: false,
          projectId: primary.projectId, projectName: "Primary", projectRevision: primaryListing.revision,
        },
      });
      expect(locationConflictErrorSchema.safeParse(elsewhere.body).success,
      ).toBe(true);
      await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: " " },
        })
        .expect(400);

      let project = await projectOf(primary.projectId);
      expect(project.name).toBe("Primary");
      await current.mutate(request(current.app).patch(`/api/projects/${project.id}`))
        .send({ name: "Renamed", expectedRevision: project.revision + 1 }).expect(409);
      const renamed = await current.mutate(request(current.app).patch(`/api/projects/${project.id}`))
        .send({ name: " Renamed ", expectedRevision: project.revision }).expect(200);
      expect(renamed.body).toMatchObject({ id: project.id, name: "Renamed", revision: project.revision + 1,
      });
      expect((await current.withHost(request(current.app).get("/api/application/snapshot")).expect(200)).body.projects,
      )
        .toContainEqual({ id: project.id, name: "Renamed", revision: project.revision + 1,
      });

      // Moving a location into a new project splits it off.
      const secondLocation = (await projectOf(primary.projectId)).locations.find(({ id }) => id === second.id)!;
      await current.mutate(request(current.app).post(`/api/workspaces/${second.id}/move`))
        .send({ target: { kind: "new", name: "Split" }, expectedRevision: secondLocation.revision + 1,
        }).expect(409);
      const split = await current.mutate(request(current.app).post(`/api/workspaces/${second.id}/move`))
        .send({ target: { kind: "new", name: "Split" }, expectedRevision: secondLocation.revision,
        }).expect(200);
      expect(split.body).toMatchObject({ name: "Split", locations: [{ id: second.id }],
      });

      // Merging moves every location and deletes the source.
      const source = await projectOf(split.body.id);
      const target = await projectOf(supplemental.projectId);
      const merged = await current.mutate(request(current.app).post(`/api/projects/${source.id}/merge`))
        .send({ targetProjectId: target.id, expectedSourceMembershipRevision: source.membershipRevision, expectedTargetMembershipRevision: target.membershipRevision,
        })
        .expect(200);
      expect(merged.body.locations.map(({ id }: { id: string }) => id).sort(),
      ).toEqual([second.id, supplemental.id].sort());
      expect((await projects()).some(({ id }) => id === source.id)).toBe(false);

      // Every blocker across the project's locations is reported together.
      const thread = (await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: second.id, configuration: { kind: "custom", targetId: current.profile.id }, executionWorkspace: { kind: "direct" }, title: "Queued",
          })
        .expect(201)).body.threadId as string;
      current.bindThread(thread);
      new QueuedInputRepository(current.database).enqueue(current.owner, thread, {
        mutationId: randomUUID(), text: "Queued", contextExcerpts: [], attachmentIds: [], taskReferences: [],
        source: { kind: "agent_control", resolvedDeliveryMode: "queue", expectedThreadRevision: current.repository.getThread(current.owner, thread,
            ).thread.revision, initiatingAgentThreadId: thread,
          },
        now: Date.now(),
      },
      );
      // A loaded runtime with a turn in progress is reported alongside.
      const running = (await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: supplemental.id, configuration: { kind: "custom", targetId: current.profile.id }, executionWorkspace: { kind: "direct" }, title: "Running",
          })
        .expect(201)).body.threadId as string;
      current.bindThread(running);
      const runningHub = await current.loadBoundHub(running);
      runningHub.publish({ type: "run_state", generation: runningHub.projectionGeneration!, state: "running",
      });
      project = await projectOf(target.id);
      const blocked = await current.mutate(request(current.app).post(`/api/projects/${project.id}/remove`))
        .send({ expectedRevision: project.revision, expectedMembershipRevision: project.membershipRevision,
        }).expect(400);
      const blockersByLocation = {
        [second.id]: { locationId: second.id, environmentId: current.environmentId, kind: "durable_work", threadIds: [thread],
        },
        [supplemental.id]: { locationId: supplemental.id, environmentId: current.environmentId, kind: "busy_runtime", threadIds: [running],
        },
      };
      expect(blocked.body).toEqual({
        error: { code: "invalid_transition", message: expect.stringContaining("before removing it"), retryable: false,
        },
        blockers: [second.id, supplemental.id].sort().map((id) => blockersByLocation[id]),
      });
      expect(projectRemovalBlockedErrorSchema.safeParse(blocked.body).success,
      ).toBe(true);
      await current.mutate(request(current.app).post(`/api/projects/${project.id}/remove`))
        .send({ expectedRevision: project.revision, expectedMembershipRevision: project.membershipRevision + 1,
        }).expect(409);

      // An unblocked project is removed with its locations and restored per location.
      project = await projectOf(primary.projectId);
      const removed = await current.mutate(request(current.app).post(`/api/projects/${project.id}/remove`))
        .send({ expectedRevision: project.revision, expectedMembershipRevision: project.membershipRevision,
        }).expect(200);
      expect(removed.body).toMatchObject({ removed: true, locations: [{ id: primary.id, removed: true, removedWithProject: true },
        ],
      });
      expect((await current.withHost(request(current.app).get("/api/application/snapshot")).expect(200)).body.projects
        .some(({ id }: { id: string }) => id === project.id),
      ).toBe(false);
      // Restoring the location alone reports a plain error; adding its directory again names the removed project.
      expect((await current.mutate(request(current.app).post(`/api/workspaces/${primary.id}/open`),
            ).expect(400)).body,
      )
        .toEqual({ error: { code: "invalid_transition", message: expect.any(String), retryable: false,
        },
      });
      const again = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "Again" },
        }).expect(400);
      expect(again.body).toEqual({
        error: { code: "invalid_transition", message: "The project was removed. Restore it before restoring its locations.", retryable: false,
        },
        conflict: {
          reason: "project_removed", workspaceId: primary.id,
          locationRevision: removed.body.locations[0].revision, locationRemoved: true,
          projectId: project.id, projectName: "Renamed", projectRevision: removed.body.revision,
        },
      });
      // A removed project takes precedence over a request naming another project.
      expect((await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "existing", projectId: target.id },
            })
        .expect(400)).body.conflict,
      ).toMatchObject({ reason: "project_removed", projectId: project.id });
      await current.mutate(request(current.app).post(`/api/projects/${project.id}/restore`),
        )
        .send({ expectedRevision: removed.body.revision, locationIds: [second.id],
        }).expect(400);
      await current.mutate(request(current.app).post(`/api/projects/${project.id}/restore`),
        )
        .send({ expectedRevision: removed.body.revision, locationIds: [primary.id, primary.id],
        }).expect(400);
      await rm(current.workspacePath, { recursive: true, force: true });
      const failed = await current.mutate(request(current.app).post(`/api/projects/${project.id}/restore`),
        )
        .send({ expectedRevision: removed.body.revision, locationIds: [primary.id],
        }).expect(200);
      expect(failed.body).toEqual({
        project: expect.objectContaining({ id: project.id, removed: false }),
        locations: [{ id: primary.id, status: "failed", error: { code: expect.any(String), message: expect.any(String), retryable: expect.any(Boolean),
            },
          },
        ],
      });
      expect(restoreProjectResultSchema.safeParse(failed.body).success).toBe(true,
      );
      await mkdir(current.workspacePath);
      const reopened = await current.mutate(request(current.app).post(`/api/workspaces/${primary.id}/open`)).expect(200);
      expect(reopened.body).toEqual({ id: primary.id, projectId: project.id });
    } finally { current.close(); }
  });

  it("returns terminal fence conflicts from location and project removal as conflicts", async () => {
    const runWithWorkspaceRetired = vi.fn(async () => {
      throw new TerminalServiceError("conflict", "Terminal admission is already suspended for this project.", true,
      );
    });
    const current = await fixture({
      terminals: { service: { runWithWorkspaceRetired } as unknown as TerminalService, admissions: {} as TerminalAdmissionTokens,
      },
    });
    try {
      const opened = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" },
        }).expect(201);
      const project = current.repository.getProject(current.owner, opened.body.projectId,
      );
      const terminalConflict = { error: { code: "conflict", message: "Terminal admission is already suspended for this project.", retryable: true,
        },
      };
      expect((await current.mutate(request(current.app).post(`/api/workspaces/${opened.body.id}/remove`,
              ),
            )
        .send({ expectedRevision: project.locations[0]!.revision }).expect(409)).body,
      ).toEqual(terminalConflict);
      expect((await current.mutate(request(current.app).post(`/api/projects/${project.id}/remove`),
            )
        .send({ expectedRevision: project.revision, expectedMembershipRevision: project.membershipRevision,
            }).expect(409)).body,
      ).toEqual(terminalConflict);
      expect(current.repository.isWorkspaceRemoved(current.owner, opened.body.id),
      ).toBe(false);
    } finally { current.close(); }
  });

  it("scopes delegation to the signed-in user, validates revisions and rejects extra authority", async () => {
    const current = await fixture();
    try {
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open")).send({
        environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" },
      }).expect(201);
      const create = async (title: string) => (await current.mutate(request(current.app).post("/api/threads")).send({
        workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id },
        executionWorkspace: { kind: "direct" }, title,
      }).expect(201)).body.threadId as string;
      const threadId = await create("Coordinator");
      const endpoint = `/api/threads/${threadId}/delegation`;
      const settings = { mode: "off", revision: 0, missingTools: requestTools, recent: [] };
      const changed = { ...settings, mode: "notify", revision: 1 };
      const input = { mode: "notify", expectedRevision: 0 };
      await current.withHost(request(current.app).get(endpoint)).expect("Cache-Control", "no-store").expect(200, settings);
      await current.withHost(request(current.app).put(endpoint)).send(input).expect(403);
      for (const invalid of [
        { ...input, principalId: current.owner.principalId },
        { ...input, tenantId: current.owner.tenantId },
        { ...input, threadId },
        { ...input, missingTools: [] },
        { ...input, expectedRevision: -1 },
        { ...input, mode: "always" },
        { mode: "decide" },
      ]) {
        await current.mutate(request(current.app).put(endpoint)).send(invalid).expect(400);
      }
      await current.withHost(request(current.app).get(endpoint)).set("X-Test-Foreign-Principal", "yes").expect(404);
      await current.mutate(request(current.app).put(endpoint)).set("X-Test-Foreign-Principal", "yes").send(input).expect(404);
      const disabled = await current.mutate(request(current.app).put(endpoint)).send({ ...input, mode: "decide" }).expect(400);
      expect(disabled.body.error.code).toBe("invalid_transition");
      await current.mutate(request(current.app).put(endpoint)).send(input).expect("Cache-Control", "no-store").expect(200, changed);
      await current.mutate(request(current.app).put(endpoint)).send({ mode: "off", expectedRevision: 0 }).expect(409);
      await current.withHost(request(current.app).get(endpoint)).expect(200, changed);
      await current.withHost(request(current.app).get(`/api/threads/${await create("Peer")}/delegation`)).expect(200, settings);
      await current.mutate(request(current.app).put(endpoint)).send({ mode: "off", expectedRevision: 1 })
        .expect(200, { ...settings, revision: 2 });
    } finally { current.close(); }
  });

  it("lists, dismisses, and responds to scoped questions without changing the composer", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const threadIds: string[] = [];
      for (const title of ["Questions", "Other thread"]) {
        const created = await current
          .mutate(request(current.app).post("/api/threads"))
          .send({
            workspaceId: workspace.body.id,
            configuration: { kind: "custom", targetId: current.profile.id },
            executionWorkspace: { kind: "direct" },
            title,
          })
          .expect(201);
        threadIds.push(created.body.threadId);
      }
      const threadId = threadIds[0]!;
      current.bindThread(threadId);
      const endpoint = `/api/threads/${threadId}/questions`;
      current.questions.observe(current.owner, threadId, "question-tool-1", {
        questions: [{ title: "Which color?", options: ["Blue", "Green"] }],
      });
      const listed = await current
        .withHost(request(current.app).get(endpoint))
        .expect(200);
      expect(listed.body.requests).toHaveLength(1);
      const question = listed.body.requests[0];
      expect(question.questions[0].title).toBe("Which color?");
      await current
        .withHost(
          request(current.app).get(`/api/threads/${randomUUID()}/questions`),
        )
        .expect(404);
      await current
        .withHost(
          request(current.app).post(`${endpoint}/${question.id}/dismiss`),
        )
        .send({ revision: 1 })
        .expect(403);
      await current
        .mutate(request(current.app).post(`${endpoint}/${question.id}/dismiss`))
        .send({ revision: 2 })
        .expect(409);
      await current
        .mutate(request(current.app).post(`${endpoint}/${question.id}/respond`))
        .send({ revision: 1, answers: [{ questionIndex: 0, answer: " " }] })
        .expect(400);
      await current
        .mutate(
          request(current.app).post(
            `/api/threads/${threadIds[1]}/questions/${question.id}/respond`,
          ),
        )
        .send({ revision: 1, answers: [{ questionIndex: 0, answer: "Blue" }] })
        .expect(409);
      expect(
        current.questions.list(current.owner, threadId).requests,
      ).toHaveLength(1);
      const dismissed = await current
        .mutate(request(current.app).post(`${endpoint}/${question.id}/dismiss`))
        .send({ revision: 1 })
        .expect(200);
      expect(dismissed.body.requests).toEqual([]);
      expect(current.questionDispatch).not.toHaveBeenCalled();

      current.questions.observe(current.owner, threadId, "question-tool-2", {
        questions: [{ title: "Which size?", options: null }],
      });
      const pending = current.questions.list(current.owner, threadId)
        .requests[0]!;
      const drafts = new ConversationDraftRepository(current.database);
      const draft = new InventoryRepository(current.database).saveDraft(current.owner, threadId, {
        text: "Unfinished message",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: drafts.get(current.owner, threadId).revision,
        now: Date.now(),
      });
      const answered = await current
        .mutate(request(current.app).post(`${endpoint}/${pending.id}/respond`))
        .send({ revision: 1, answers: [{ questionIndex: 0, answer: "Large" }] })
        .expect(200);
      expect(answered.body.requests).toEqual([]);
      const statuses = await current
        .mutate(request(current.app).post(`/api/threads/${threadId}/question-statuses`,
          ),
        )
        .send({ sourceItemIds: ["question-tool-1", "question-tool-2", "unknown"],
        })
        .expect(200);
      expect(statuses.body.statuses).toEqual([
        { sourceItemId: "question-tool-1", questions: [{ index: 0, status: "dismissed" }],
        },
        { sourceItemId: "question-tool-2", questions: [{ index: 0, status: "answered" }],
        },
      ]);
      await current
        .mutate(request(current.app).post(`/api/threads/${threadId}/question-statuses`,
          ),
        )
        .send({ sourceItemIds: Array(101).fill("question-tool-1") })
        .expect(400);
      const unrelatedStatuses = await current
        .mutate(request(current.app).post(`/api/threads/${threadIds[1]}/question-statuses`,
          ),
        )
        .send({ sourceItemIds: ["question-tool-1"] }).expect(200);
      expect(unrelatedStatuses.body.statuses).toEqual([]);
      expect(answered.body).toMatchObject({
        deliveryOperationId: `question:${pending.id}:1`,
        queuedInput: {
          deliveryOperationId: `question:${pending.id}:1`,
          state: "pending",
          inputOrigin: { kind: "question_response", requestId: pending.id },
        },
      });
      expect(drafts.get(current.owner, threadId)).toEqual(draft);
      expect(
        new QueuedInputRepository(current.database).list(
          current.owner,
          threadId,
        ),
      ).toMatchObject([
        {
          text: "User responded to a question:\nQuestion: Which size?\nAnswer: Large",
          triggerKind: "user",
          inputOrigin: {
            kind: "question_response",
            requestId: pending.id,
            sourceItemId: "question-tool-2",
            answers: [
              { questionIndex: 0, question: "Which size?", answer: "Large" },
            ],
          },
          state: "pending",
        },
      ]);
      expect(current.questionDispatch).toHaveBeenCalledWith(
        current.owner,
        threadId,
      );
    } finally {
      current.close();
    }
  });

  it("creates, filters through snapshots, preserves, and explicitly deletes thread groups", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const createdThread = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Design thread",
        })
        .expect(201);
      const threadId = createdThread.body.threadId as string;
      const createdGroup = await current
        .mutate(request(current.app).patch(`/api/threads/${threadId}/group`))
        .send({
          action: "create",
          name: "Design",
          members: [{ threadId, expectedRevision: 0 }],
          mutationId: randomUUID(),
        })
        .expect(200);
      const groupId = createdGroup.body.groupId as string;

      const grouped = await current
        .withHost(request(current.app).get("/api/application/snapshot"))
        .expect(200);
      expect(grouped.body.groups).toEqual([
        expect.objectContaining({
          id: groupId,
          name: "Design",
          mainThreadId: threadId,
          memberCount: 1,
          activeMemberCount: 1,
        }),
      ]);
      expect(
        grouped.body.threads.find(
          (thread: { id: string }) => thread.id === threadId,
        ),
      ).toMatchObject({ groupId, groupAssignmentRevision: 1 });

      await current
        .mutate(request(current.app).patch(`/api/threads/${threadId}/group`))
        .send({
          action: "remove",
          expectedRevision: 1,
          mutationId: randomUUID(),
        })
        .expect(200);
      const empty = await current
        .withHost(request(current.app).get("/api/application/snapshot"))
        .expect(200);
      expect(empty.body.groups).toEqual([
        expect.objectContaining({ id: groupId, mainThreadId: null, memberCount: 0 }),
      ]);

      await current
        .mutate(request(current.app).patch(`/api/thread-groups/${groupId}`))
        .send({
          action: "rename",
          name: "Persistent design",
          expectedRevision: 1,
          mutationId: randomUUID(),
        })
        .expect(200);
      await current
        .mutate(request(current.app).patch(`/api/thread-groups/${groupId}`))
        .send({
          action: "delete",
          expectedRevision: 2,
          expectedMemberCount: 0,
          mutationId: randomUUID(),
        })
        .expect(200);
      const deleted = await current
        .withHost(request(current.app).get("/api/application/snapshot"))
        .expect(200);
      expect(deleted.body.groups).toEqual([]);
    } finally {
      current.close();
    }
  });

  it("retains only output-artifact image metadata in full and summary snapshot, history, and SSE", async () => {
    const image = {
      representation: "artifact" as const,
      artifactId: randomUUID(),
      mimeType: "image/png" as const,
      byteSize: 9,
      sha256: "a".repeat(64),
      alt: { text: "Generated chart" },
      fileName: { text: "generated.png" },
    };
    const current = await fixture({ outputImage: image });
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Output image projection",
        })
        .expect(201);
      const threadId = created.body.threadId as string;
      const assertMetadataOnly = (value: unknown) => {
        const serialized = JSON.stringify(value);
        expect(serialized).not.toContain("dataBase64");
        expect(serialized).not.toContain("savedPath");
        expect(serialized).not.toContain("providerUrl");
      };

      for (const activityDetail of ["full", "summary"] as const) {
        const snapshot = await current
          .withHost(
            request(current.app).get(
              `/api/threads/${threadId}?activityDetail=${activityDetail}`,
            ),
          )
          .expect(200);
        expect(snapshot.body.itemsById["output-image"]).toEqual({
          id: "output-image",
          turnId: "turn-output-image",
          kind: "image",
          origin: { kind: "generated" },
          status: "completed",
          revision: 1,
          image,
        });
        assertMetadataOnly(snapshot.body);

        const history = await current
          .mutate(request(current.app).post(`/api/threads/${threadId}/history`))
          .send({
            cursor: "history_application_cursor",
            limit: 10,
            activityDetail,
          })
          .expect(200);
        expect(
          history.body.event.page.itemsById["history-output-image"].image,
        ).toEqual(image);
        assertMetadataOnly(history.body);
      }

      const sse = await readFirstSseEvent(
        server,
        `/api/threads/${threadId}/events?activityDetail=summary`,
      );
      const sseData = sse.data as {
        snapshot: { itemsById: Record<string, { image?: unknown }> };
      };
      expect(sse.event).toBe("thread-checkpoint");
      expect(sseData.snapshot.itemsById["output-image"]?.image).toEqual(
        image);
      assertMetadataOnly(sseData);
    } finally {
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("preserves explicit reasoning summaries while omitting raw activity detail from snapshot, history, seek, and SSE", async () => {
    const secret = "HTTP_ACTIVITY_DETAIL_MUST_NOT_REACH_BROWSER";
    const current = await fixture({ activitySecret: secret });
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Activity projection",
        })
        .expect(201);
      const threadId = created.body.threadId as string;

      const summarySnapshot = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${threadId}?activityDetail=summary`,
          ),
        )
        .expect(200);
      expect(summarySnapshot.text).not.toContain(secret);
      expect(
        summarySnapshot.body.itemsById["reasoning-activity"],
      ).toMatchObject({
        kind: "activity_summary",
        activityKind: "reasoning",
        summaryParts: [
          { text: "Preparing normalized activity projection" },
          { text: "Checking browser disclosure boundaries" },
        ],
      });
      expect(
        summarySnapshot.body.itemsById["reasoning-without-summary"],
      ).toEqual(
        expect.objectContaining({
          kind: "activity_summary",
          activityKind: "reasoning",
        }),
      );
      expect(
        summarySnapshot.body.itemsById["reasoning-without-summary"],
      ).not.toHaveProperty("summaryParts");
      const fullSnapshot = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${threadId}?activityDetail=full`,
          ),
        )
        .expect(200);
      expect(fullSnapshot.text).toContain(secret);
      expect(fullSnapshot.body.itemsById["reasoning-activity"]).toMatchObject({
        kind: "reasoning",
        markdown: { text: secret },
        summaryParts: [
          { text: "Preparing normalized activity projection" },
          { text: "Checking browser disclosure boundaries" },
        ],
      });

      const history = await current
        .mutate(request(current.app).post(`/api/threads/${threadId}/history`))
        .send({
          cursor: "history_application_cursor",
          limit: 10,
          activityDetail: "summary",
        })
        .expect(200);
      expect(history.text).not.toContain(secret);
      expect(
        history.body.event.page.itemsById["reasoning-history-activity"],
      ).toMatchObject({
        kind: "activity_summary",
        activityKind: "reasoning",
        summaryParts: [{ text: "Reviewing older normalized activity" }],
      });
      expect(
        history.body.event.page.itemsById["tool-history-activity"],
      ).toMatchObject({ kind: "activity_summary", activityKind: "tool" });
      expect(
        history.body.event.page.itemsById["tool-history-activity"],
      ).not.toHaveProperty("toolName");
      expect(
        history.body.event.page.itemsById["tool-history-activity"],
      ).not.toHaveProperty("title");
      expect(
        history.body.event.page.itemsById["tool-history-activity"],
      ).not.toHaveProperty("arguments");
      expect(
        history.body.event.page.itemsById["tool-history-activity"],
      ).not.toHaveProperty("result");

      const fullHistory = await current
        .mutate(request(current.app).post(`/api/threads/${threadId}/history`))
        .send({
          cursor: "history_application_cursor",
          limit: 10,
          activityDetail: "full",
        })
        .expect(200);
      expect(fullHistory.text).toContain(secret);
      expect(
        fullHistory.body.event.page.itemsById["reasoning-history-activity"],
      ).toMatchObject({
        kind: "reasoning",
        markdown: { text: secret },
        summaryParts: [{ text: "Reviewing older normalized activity" }],
      });
      expect(
        fullHistory.body.event.page.itemsById["tool-history-activity"],
      ).toMatchObject({
        kind: "tool",
        toolName: { text: secret },
        title: { text: secret },
        arguments: { text: secret },
        result: {
          content: [{ kind: "text", value: { text: secret } }],
        },
      });

      const seek = await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/history/seek`),
        )
        .send({ turnId: "turn-activity", activityDetail: "summary" })
        .expect(200);
      expect(seek.text).not.toContain(secret);
      expect(seek.body.page.itemsById["reasoning-activity"]).toMatchObject({
        kind: "activity_summary",
        activityKind: "reasoning",
        summaryParts: [
          { text: "Preparing normalized activity projection" },
          { text: "Checking browser disclosure boundaries" },
        ],
      });
      expect(
        seek.body.page.itemsById["reasoning-without-summary"],
      ).not.toHaveProperty("summaryParts");

      const sse = await readFirstSseEvent(
        server,
        `/api/threads/${threadId}/events?activityDetail=summary`,
      );
      expect(JSON.stringify(sse.data)).not.toContain(secret);
      expect(sse.event).toBe("thread-checkpoint");
      expect(sse.data).toMatchObject({
        snapshot: {
            itemsById: {
              "reasoning-activity": {
                kind: "activity_summary",
                activityKind: "reasoning",
                summaryParts: [
                  { text: "Preparing normalized activity projection" },
                  { text: "Checking browser disclosure boundaries" },
                ],
              },
              "reasoning-without-summary": {
                kind: "activity_summary",
                activityKind: "reasoning",
              },
            },
        },
      });
      expect(
        (
          sse.data as {
            snapshot: { itemsById: Record<string, unknown> };
          }
        ).snapshot.itemsById["reasoning-without-summary"],
      ).not.toHaveProperty("summaryParts");
    } finally {
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("browses bounded execution-environment directories through the normalized route", async () => {
    const current = await fixture();
    try {
      await mkdir(path.join(current.workspacePath, "alpha"));
      await mkdir(path.join(current.workspacePath, "bravo"));
      const first = await current
        .mutate(
          request(current.app).post(
            `/api/execution-environments/${current.environmentId}/directories/browse`,
          ),
        )
        .send({
          location: { kind: "directory", path: current.workspacePath },
          pageSize: 1,
        })
        .expect(200);
      expect(first.body).toMatchObject({
        location: {
          kind: "directory",
          path: current.workspacePath,
          parentPath: path.dirname(current.workspacePath),
        },
        entries: [
          { name: "alpha", path: path.join(current.workspacePath, "alpha") },
        ],
        truncated: false,
      });
      expect(first.body.nextCursor).toEqual(expect.any(String));

      const second = await current
        .mutate(
          request(current.app).post(
            `/api/execution-environments/${current.environmentId}/directories/browse`,
          ),
        )
        .send({
          location: { kind: "directory", path: current.workspacePath },
          pageSize: 1,
          cursor: first.body.nextCursor,
        })
        .expect(200);
      expect(second.body).toMatchObject({
        location: {
          kind: "directory",
          path: current.workspacePath,
          parentPath: path.dirname(current.workspacePath),
        },
        entries: [
          { name: "bravo", path: path.join(current.workspacePath, "bravo") },
        ],
        truncated: false,
      });
      expect(second.body.nextCursor).toEqual(expect.any(String));
    } finally {
      current.close();
    }
  });

  it("normalizes denied paths, stale cursors, and wrong-scope browsing", async () => {
    const current = await fixture();
    try {
      const endpoint = `/api/execution-environments/${current.environmentId}/directories/browse`;
      await current
        .mutate(request(current.app).post(endpoint))
        .send({
          location: { kind: "directory", path: os.tmpdir() },
          pageSize: 50,
        })
        .expect(400)
        .expect({
          error: {
            code: "invalid_transition",
            message:
              "The directory cannot be browsed in this execution environment.",
            retryable: false,
          },
        });
      await current
        .mutate(request(current.app).post(endpoint))
        .send({
          location: { kind: "directory", path: current.workspacePath },
          pageSize: 50,
          cursor: "not-a-valid-cursor",
        })
        .expect(409)
        .expect({
          error: {
            code: "cursor_invalid",
            message:
              "The directory page changed or its continuation is no longer valid.",
            retryable: false,
          },
        });
      await current
        .mutate(
          request(current.app)
            .post(endpoint)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({ location: { kind: "roots" }, pageSize: 50 })
        .expect(503)
        .expect({
          error: {
            code: "runtime_unavailable",
            message:
              "The execution environment could not complete the operation.",
            retryable: true,
          },
        });
    } finally {
      current.close();
    }
  });

  it("cancels an in-flight workspace comparison when the HTTP client disconnects", async () => {
    let observedSignal: AbortSignal | undefined;
    let started!: () => void;
    const operationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const current = await fixture({
      workspaceFileProvider: (delegate) =>
        new Proxy(delegate, {
          get(target, property, receiver) {
            if (property === "diffRepositories") {
              return async (
                _scope: RequestScope,
                _root: unknown,
                signal?: AbortSignal,
              ) => {
                observedSignal = signal;
                started();
                return await new Promise((_resolve, reject) => {
                  signal?.addEventListener(
                    "abort",
                    () => reject(signal.reason),
                    { once: true },
                  );
                });
              };
            }
            const value = Reflect.get(target, property, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
    });
    try {
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const httpRequest = current.withHost(
        request(current.app).get(
          `/api/workspaces/${workspaceId}/file-roots/primary/diff/repositories`,
        ),
      );
      const pending = httpRequest.then(
        () => undefined,
        () => undefined,
      );

      await operationStarted;
      httpRequest.abort();
      await pending;

      await vi.waitFor(() => expect(observedSignal?.aborted).toBe(true));
      expect(observedSignal?.reason).toMatchObject({
        message: "workspace_file_http_request_closed",
      });
    } finally {
      current.close();
    }
  });

  it("cancels an in-flight workspace file download when the HTTP client disconnects", async () => {
    let observedSignal: AbortSignal | undefined;
    let started!: () => void;
    const operationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const current = await fixture({
      workspaceFileProvider: (delegate) =>
        new Proxy(delegate, {
          get(target, property, receiver) {
            if (property === "withDownload") {
              return async (
                _scope: RequestScope,
                _root: unknown,
                input: { path: string; expectedRevision: string },
                operation: (source: {
                  path: string;
                  fileName: string;
                  sizeBytes: number;
                  revision: string;
                  stream(
                    write: (chunk: Uint8Array) => Promise<void>,
                    signal?: AbortSignal,
                  ): Promise<void>;
                }) => Promise<unknown>,
                signal?: AbortSignal,
              ) => {
                observedSignal = signal;
                return operation({
                  path: input.path,
                  fileName: "blocked.bin",
                  sizeBytes: 1024,
                  revision: input.expectedRevision,
                  stream: async (_write, streamSignal = signal) => {
                    started();
                    return await new Promise((_resolve, reject) => {
                      streamSignal?.addEventListener(
                        "abort",
                        () => reject(streamSignal.reason),
                        { once: true },
                      );
                    });
                  },
                });
              };
            }
            const value = Reflect.get(target, property, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
    });
    try {
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const httpRequest = current.withHost(
        request(current.app)
          .get(`/api/workspaces/${workspaceId}/files/download`)
          .query({
            rootId: "primary",
            path: "blocked.bin",
            expectedRevision: "revision-1",
          }),
      );
      const pending = httpRequest.then(
        () => undefined,
        () => undefined,
      );
      await operationStarted;
      httpRequest.abort();
      await pending;
      await vi.waitFor(() => expect(observedSignal?.aborted).toBe(true));
      expect(observedSignal?.reason).toMatchObject({
        message: "workspace_file_http_request_closed",
      });
    } finally {
      current.close();
    }
  });

  it("streams an immutable raw attachment upload behind Host and CSRF guards", async () => {
    const attachmentId = randomUUID();
    const threadId = randomUUID();
    const uploaded = Buffer.from("raw\0attachment");
    const upload = vi.fn(async (input: { body: AsyncIterable<Buffer> }) => {
      const chunks: Buffer[] = [];
      for await (const chunk of input.body) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks)).toEqual(uploaded);
      return {
        id: attachmentId,
        fileName: "payload.bin",
        kind: "file" as const,
        mediaType: "application/octet-stream" as const,
        byteSize: uploaded.byteLength,
      };
    });
    const current = await fixture({
      composerAttachments: {
        upload,
      } as unknown as ComposerAttachmentService,
    });
    try {
      await current
        .withHost(
          request(current.app)
            .put(
              `/api/threads/${threadId}/composer-attachments/${attachmentId}?fileName=payload.bin`,
            )
            .set("Content-Type", "application/octet-stream")
            .send(uploaded),
        )
        .expect(403)
        .expect(({ body }) =>
          expect(body.error.code).toBe("csrf_token_invalid"),
        );

      await current
        .mutate(
          request(current.app)
            .put(
              `/api/threads/${threadId}/composer-attachments/${attachmentId}?fileName=payload.bin`,
            )
            .set("Content-Type", "application/octet-stream")
            .send(uploaded),
        )
        .expect(201)
        .expect({
          attachment: {
            id: attachmentId,
            fileName: "payload.bin",
            kind: "file",
            mediaType: "application/octet-stream",
            byteSize: uploaded.byteLength,
          },
        });
      expect(upload).toHaveBeenCalledOnce();
      expect(upload.mock.calls[0]![0]).toMatchObject({
        threadId,
        attachmentId,
        fileName: "payload.bin",
        contentLength: uploaded.byteLength,
      });
    } finally {
      current.close();
    }
  });

  it("rejects mislabeled or encoded attachment uploads before the service", async () => {
    const upload = vi.fn();
    const current = await fixture({
      composerAttachments: {
        upload,
      } as unknown as ComposerAttachmentService,
    });
    const route = `/api/threads/${randomUUID()}/composer-attachments/${randomUUID()}?fileName=file.bin`;
    try {
      await current
        .mutate(request(current.app).put(route))
        .send({ binary: false })
        .expect(415);
      await current
        .mutate(
          request(current.app)
            .put(route)
            .set("Content-Type", "application/octet-stream")
            .set("Content-Encoding", "gzip")
            .send(Buffer.from("bytes")),
        )
        .expect(415);
      expect(upload).not.toHaveBeenCalled();
    } finally {
      current.close();
    }
  });

  it("reports the normalized attachment payload limit with HTTP 413", async () => {
    const upload = vi.fn(async () => {
      throw new ComposerAttachmentStorageError(
        "attachment_too_large",
        "The attachment exceeded the file size limit.",
      );
    });
    const current = await fixture({
      composerAttachments: {
        upload,
      } as unknown as ComposerAttachmentService,
    });
    try {
      await current
        .mutate(
          request(current.app)
            .put(
              `/api/threads/${randomUUID()}/composer-attachments/${randomUUID()}?fileName=large.bin`,
            )
            .set("Content-Type", "application/octet-stream")
            .send(Buffer.from("bytes")),
        )
        .expect(413)
        .expect(({ body }) => {
          expect(body.error).toMatchObject({
            code: "attachment_payload_too_large",
            retryable: false,
          });
        });
    } finally {
      current.close();
    }
  });

  it("serves only service-authorized image bytes for GET and HEAD", async () => {
    const contentRoot = await mkdtemp(
      path.join(os.tmpdir(), "sedes-attachment-http-"),
    );
    roots.push(contentRoot);
    const contentPath = path.join(contentRoot, "preview.png");
    const bytes = Buffer.from("image bytes");
    await writeFile(contentPath, bytes);
    const attachmentId = randomUUID();
    const threadId = randomUUID();
    const openContent = vi.fn(async () => ({
      descriptor: {
        id: attachmentId,
        fileName: "preview.png",
        kind: "image" as const,
        mediaType: "image/png" as const,
        byteSize: bytes.byteLength,
      },
      handle: await open(contentPath, "r"),
    }));
    const current = await fixture({
      composerAttachments: {
        openContent,
      } as unknown as ComposerAttachmentService,
    });
    const route = `/api/threads/${threadId}/composer-attachments/${attachmentId}/content`;
    try {
      const fetched = await current
        .withHost(request(current.app).get(route))
        .expect(200)
        .expect("Content-Type", "image/png")
        .expect("Content-Length", String(bytes.byteLength))
        .expect(bytes);
      const contentSecurityPolicy = fetched.headers[
        "content-security-policy"
      ] as string;
      expect(contentSecurityPolicy).toContain("img-src 'self' data: blob:");
      expect(contentSecurityPolicy).toContain("connect-src 'self' data:");
      expect(contentSecurityPolicy).not.toContain(
        "connect-src 'self' data: blob:",
      );
      expect(fetched.headers["cache-control"]).toBe(
        "private, max-age=3600, immutable",
      );
      expect(fetched.headers.etag).toBe(
        `"attachment-${attachmentId}-${bytes.byteLength}"`,
      );
      expect(fetched.headers["content-disposition"]).toBe(
        `inline; filename="preview.png"; filename*=UTF-8''preview.png`,
      );
      expect(fetched.headers["x-content-type-options"]).toBe("nosniff");
      await current
        .withHost(request(current.app).head(route))
        .expect(200)
        .expect("Content-Type", "image/png")
        .expect("Content-Length", String(bytes.byteLength));
      expect(openContent).toHaveBeenCalledTimes(2);
    } finally {
      current.close();
    }
  });

  it("downloads live-owned generic files opaquely with safe immutable headers", async () => {
    const contentRoot = await mkdtemp(
      path.join(os.tmpdir(), "sedes-attachment-download-"),
    );
    roots.push(contentRoot);
    const contentPath = path.join(contentRoot, "opaque.bin");
    const bytes = Buffer.from([0, 1, 2, 3, 255]);
    await writeFile(contentPath, bytes);
    const attachmentId = randomUUID();
    const threadId = randomUUID();
    const descriptor = {
      id: attachmentId,
      fileName: "évidence.bin",
      kind: "file" as const,
      mediaType: "application/octet-stream" as const,
      byteSize: bytes.byteLength,
    };
    const openContent = vi.fn(async () => ({
      descriptor,
      handle: await open(contentPath, "r"),
    }));
    const current = await fixture({
      composerAttachments: {
        openContent,
      } as unknown as ComposerAttachmentService,
    });
    const route = `/api/threads/${threadId}/composer-attachments/${attachmentId}/content`;
    try {
      const downloaded = await current
        .withHost(request(current.app).get(route))
        .expect(200)
        .expect("Content-Type", "application/octet-stream")
        .expect("Content-Length", String(bytes.byteLength))
        .expect(bytes);
      expect(downloaded.headers["content-disposition"]).toBe(
        `attachment; filename="e_vidence.bin"; filename*=UTF-8''%C3%A9vidence.bin`,
      );
      expect(downloaded.headers["x-content-type-options"]).toBe("nosniff");
      const etag = downloaded.headers.etag as string;
      await current
        .withHost(request(current.app).head(route))
        .set("If-None-Match", etag)
        .expect(304)
        .expect("ETag", etag);
      expect(openContent).toHaveBeenCalledTimes(2);
    } finally {
      current.close();
    }
  });

  it("serves immutable output images by server-derived scope and thread", async () => {
    const contentRoot = await mkdtemp(
      path.join(os.tmpdir(), "sedes-output-artifact-content-"),
    );
    roots.push(contentRoot);
    const contentPath = path.join(contentRoot, "generated.png");
    const bytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
    ]);
    await writeFile(contentPath, bytes);
    const threadId = randomUUID();
    const artifactId = randomUUID();
    const descriptor = {
      artifactId,
      mediaType: "image/png" as const,
      byteSize: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const closeHandles: Array<ReturnType<typeof vi.spyOn>> = [];
    const openImage = vi.fn(
      async (
        _scope: RequestScope,
        requestedThreadId: string,
        requestedArtifactId: string,
      ) => {
        if (
          requestedThreadId !== threadId ||
          requestedArtifactId !== artifactId
        ) {
          throw new DomainError(
            "not_found",
            "The output artifact was not found.",
          );
        }
        const handle = await open(contentPath, "r");
        closeHandles.push(vi.spyOn(handle, "close"));
        return { descriptor, handle };
      },
    );
    const current = await fixture({
      outputArtifacts: { openImage } as unknown as OutputArtifactService,
    });
    const route = `/api/threads/${threadId}/output-artifacts/${artifactId}/content`;
    try {
      const fetched = await current
        .withHost(request(current.app).get(route))
        .expect(200)
        .expect("Content-Type", "image/png")
        .expect("Content-Length", String(bytes.byteLength))
        .expect(bytes);
      expect(fetched.headers["cache-control"]).toBe(
        "private, max-age=3600, immutable",
      );
      expect(fetched.headers.etag).toBe(`"sha256-${descriptor.sha256}"`);
      expect(fetched.headers["content-disposition"]).toBe(
        `inline; filename="${artifactId}.png"; filename*=UTF-8''${artifactId}.png`,
      );
      expect(fetched.headers["x-content-type-options"]).toBe("nosniff");

      await current
        .withHost(request(current.app).head(route))
        .expect(200)
        .expect("Content-Type", "image/png")
        .expect("Content-Length", String(bytes.byteLength));
      await current
        .withHost(
          request(current.app)
            .get(route)
            .set("If-None-Match", `"sha256-${descriptor.sha256}"`),
        )
        .expect(304)
        .expect("ETag", `"sha256-${descriptor.sha256}"`);
      await current
        .withHost(
          request(current.app).get(
            `/api/threads/${randomUUID()}/output-artifacts/${artifactId}/content`,
          ),
        )
        .expect(404)
        .expect(({ body }) => {
          expect(body.error.code).toBe("not_found");
        });
      expect(openImage).toHaveBeenCalledTimes(4);
      expect(openImage.mock.calls[0]?.[0]).toEqual(current.owner);
      expect(closeHandles).toHaveLength(3);
      for (const closeHandle of closeHandles) {
        expect(closeHandle).toHaveBeenCalled();
      }
    } finally {
      current.close();
    }
  });

  it("reports retained output-artifact corruption as a generic server failure", async () => {
    const current = await fixture({
      outputArtifacts: {
        openImage: async () => {
          throw new OutputArtifactStorageError(
            "artifact_blob_corrupt",
            "private artifact storage detail",
          );
        },
      } as unknown as OutputArtifactService,
    });
    try {
      const response = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${randomUUID()}/output-artifacts/${randomUUID()}/content`,
          ),
        )
        .expect(500);
      expect(response.body).toEqual({
        error: {
          code: "internal_error",
          message: "The output artifact failed its integrity check.",
          retryable: false,
        },
      });
      expect(response.text).not.toContain("private artifact storage detail");
    } finally {
      current.close();
    }
  });

  it("maps missing retained output-artifact bytes to a scoped not-found response", async () => {
    const openImage = vi.fn(
      async (_scope: RequestScope, _threadId: string, _artifactId: string) => {
        throw new OutputArtifactStorageError(
          "artifact_blob_missing",
          "private artifact storage detail",
        );
      },
    );
    const current = await fixture({
      outputArtifacts: { openImage } as unknown as OutputArtifactService,
    });
    const route = `/api/threads/${randomUUID()}/output-artifacts/${randomUUID()}/content`;
    try {
      const fetched = await current
        .withHost(request(current.app).get(route))
        .expect(404);
      expect(fetched.body).toEqual({
        error: {
          code: "not_found",
          message: "The output artifact was not found.",
          retryable: false,
        },
      });
      expect(fetched.text).not.toContain("private artifact storage detail");
      await current.withHost(request(current.app).head(route)).expect(404);
      expect(openImage).toHaveBeenCalledTimes(2);
      for (const [requestedScope] of openImage.mock.calls) {
        expect(requestedScope).toEqual(current.owner);
      }
    } finally {
      current.close();
    }
  });

  it("shares thread playback overrides within the owner scope and resets only the confirmed revision", async () => {
    const current = await fixture();
    const api = request(current.app);
    const base = "/api/application/thread-playback";
    const read = () => current.withHost(api.get(base));
    const reset = (expectedRevision: number) => current.mutate(api.delete(base)).send({ expectedRevision });
    const override = { readAloud: "messages", announceEvents: false };
    const sent: string[] = [];
    const unsubscribe = current.notifications.subscribe(current.owner, frame => sent.push(frame));
    try {
      await read().expect("Cache-Control", "no-store").expect(200, { revision: 0, overrides: {} });
      const workspace = await current.mutate(api.post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" } })
        .expect(201);
      const thread = async (title: string) => (await current.mutate(api.post("/api/threads")).send({
        workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id },
        executionWorkspace: { kind: "direct" }, title,
      }).expect(201)).body.threadId as string;
      const first = await thread("Summarizer");
      const second = await thread("Project");
      const put = (id: string, expectedRevision: number, value: typeof override | null = override) =>
        current.mutate(api.put(`${base}/${id}`)).send({ expectedRevision, override: value });
      await current.withHost(api.put(`${base}/${first}`)).send({ expectedRevision: 0, override }).expect(403);
      await current.withHost(api.delete(base)).send({ expectedRevision: 0 }).expect(403);
      await put(randomUUID(), 0).expect(404);
      await put("invalid", 0).expect(400);
      await put(first, 0, { readAloud: "typo", announceEvents: false }).expect(400);
      const firstSnapshot = { revision: 1, overrides: { [first]: override } };
      await put(first, 0).expect(200, firstSnapshot);
      await put(first, 1).expect(200, firstSnapshot);
      await read().expect(200, firstSnapshot);
      await read().set("X-Test-Foreign-Principal", "yes").expect(200, { revision: 0, overrides: {} });
      await put(first, 0).set("X-Test-Foreign-Principal", "yes").expect(404);
      await reset(0).set("X-Test-Foreign-Principal", "yes").expect(200, { revision: 0, overrides: {} });

      await put(second, 1).expect(200);
      await reset(1).expect(409);
      await put(first, 1, null).expect(409);
      await put(first, 2, null).expect(200, { revision: 3, overrides: { [second]: override } });
      await put(first, 3).expect(200);
      await reset(4).expect(200, { revision: 5, overrides: {} });
      await reset(5).expect(200, { revision: 5, overrides: {} });

      const changes = sent.filter(frame => frame.startsWith("event: thread_playback_changed\n"))
        .map(frame => JSON.parse(frame.split("\n")[1]!.slice("data: ".length)));
      expect(changes).toEqual([
        { revision: 1, threadId: first }, { revision: 2, threadId: second }, { revision: 3, threadId: first },
        { revision: 4, threadId: first }, { revision: 5, threadId: null },
      ]);
      expect(sent.filter(frame => frame.startsWith("event: notification_policy\n"))).toHaveLength(1);
    } finally { unsubscribe(); current.close(); }
  });

  it("scopes notification configuration and silence, rejects stale edits and requires CSRF", async () => {
    const current = await fixture();
    const route = "/api/application/notifications";
    try {
      const initial = await current
        .withHost(request(current.app).get(route))
        .expect(200);
      expect(initial.headers["cache-control"]).toBe("no-store");
      expect(initial.body).toMatchObject({
        enabled: false,
        silenced: false,
        revision: 0,
      });
      const config = {
        recipientThreadId: null, allowRecipientVoice: false, defaultReplyView: "full" as const,
        enabled: true,
        assistantResultPhases: [],
        scriptPath: "/usr/local/bin/sedes-notify",
        arguments: ["--mobile"],
        timeoutSeconds: 15,
        delivery: scriptDelivery(["turn.completed", "automation.started"]),
        expectedRevision: 0,
      };
      await current
        .withHost(request(current.app).put(route))
        .send(config)
        .expect(403);
      const saved = await current
        .mutate(request(current.app).put(route))
        .send(config)
        .expect(200);
      expect(saved.body).toMatchObject({
        enabled: true,
        silenced: false,
        revision: 1,
      });
      await current
        .mutate(request(current.app).put(route))
        .send(config)
        .expect(409);
      await current
        .mutate(request(current.app).put(route))
        .send({ ...config, expectedRevision: 1, principalId: "foreign" })
        .expect(400);
      await current
        .mutate(request(current.app).put(route))
        .send({ ...config, expectedRevision: 1, scriptPath: "relative-script" })
        .expect(400);
      await current
        .mutate(request(current.app).put(route))
        .send({ ...config, expectedRevision: 1, delivery: { ...scriptDelivery([]), "read.receipt": { script: true, sendToThread: false, sendToThreadMainOnly: false, voice: "none" },
          },
        })
        .expect(400);
      await current
        .withHost(request(current.app).put(`${route}/silence`))
        .send({ silenced: true })
        .expect(403);
      const silenced = await current
        .mutate(request(current.app).put(`${route}/silence`))
        .send({ silenced: true })
        .expect(200);
      expect(silenced.body).toMatchObject({
        enabled: true,
        silenced: true,
        scriptPath: config.scriptPath,
      });
      const foreign = await current
        .withHost(
          request(current.app)
            .get(route)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .expect(200);
      expect(foreign.body).toMatchObject({
        enabled: false,
        silenced: false,
        scriptPath: "",
      });
      await current
        .withHost(request(current.app).post(`${route}/test`))
        .send({ scriptPath: "/bin/cat", arguments: [], timeoutSeconds: 1 })
        .expect(403);
      await current
        .mutate(request(current.app).post(`${route}/test`))
        .send({ scriptPath: "relative", arguments: [], timeoutSeconds: 1 })
        .expect(400);
      const tested = await current
        .mutate(request(current.app).post(`${route}/test`))
        .send({ scriptPath: "/bin/cat", arguments: [], timeoutSeconds: 1 })
        .expect(200);
      expect(tested.body).toMatchObject({
        success: true,
        exitCode: 0,
        timedOut: false,
      });
      const afterTest = await current
        .withHost(request(current.app).get(route))
        .expect(200);
      expect(afterTest.body).toEqual(silenced.body);
    } finally {
      current.close();
    }
  });

  it("upgrades saved color-only rules in order without changing their revision or enabled state", () => {
    const { database, data: { owner } } = migratedDatabase(208);
    try {
      const rules = [
        { enabled: false, color: "violet", terms: ["review needed", "PAY-*"] },
        { enabled: true, color: "green", terms: ["Opus", "café"] },
      ];
      database.prepare(`
        INSERT INTO principal_text_highlights (tenant_id, owner_principal_id, enabled, rules_json, revision)
        VALUES (?, ?, 0, ?, 7)
      `).run(owner.tenantId, owner.principalId, JSON.stringify(rules));
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      const repository = new PrincipalApplicationPreferenceRepository(database);
      const upgraded = repository.readTextHighlights(owner);
      expect(upgraded).toEqual({ enabled: false, revision: 7, rules: rules.map(rule => ({ ...rule, bold: false })) });
      const edited = repository.updateTextHighlights(owner, {
        expectedRevision: upgraded.revision, enabled: true,
        rules: upgraded.rules.map((rule, index) => ({ ...rule, bold: index === 1 })),
      });
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      expect(repository.readTextHighlights(owner)).toEqual(edited);
      expect(edited.revision).toBe(8);
    } finally {
      database.close();
    }
  });

  it("saves text highlights independently and only notifies the owner's clients of committed revisions", async () => {
    const current = await fixture();
    const api = request(current.app);
    const route = "/api/application/text-highlights";
    const read = () => current.withHost(api.get(route));
    const put = () => current.mutate(api.put(route));
    const defaults = { revision: 0, enabled: true, rules: [] };
    const rules = [
      { enabled: true, color: "blue", bold: true, terms: ["staging", "PAY-*"] },
      { enabled: false, color: "amber", bold: false, terms: ["needs attention"] },
    ];
    const first = { enabled: true, rules, expectedRevision: 0 };
    const sent: string[] = [];
    const unsubscribe = current.notifications.subscribe(current.owner, frame => sent.push(frame));
    try {
      await read().expect("Cache-Control", "no-store").expect(200, defaults);
      await current.withHost(api.put(route)).send(first).expect(403);
      await put().send({ ...first, principalId: "other" }).expect(400);
      await put().send({ ...first, tenantId: "other" }).expect(400);
      await put().send({ ...first, rules: [{ ...rules[0], color: "#ee3344" }] }).expect(400);
      await put().send({ ...first, rules: [{ ...rules[0], bold: "false" }] }).expect(400);
      await put().send({ ...first, rules: [{ enabled: true, color: "blue", terms: ["staging"] }] }).expect(400);
      await put().send({ ...first, rules: [{ ...rules[0], terms: ["*"] }] }).expect(400);
      await put().send({ ...first, expectedRevision: 1 }).expect(409);

      await put().send(first).expect("Cache-Control", "no-store").expect(200, { enabled: true, rules, revision: 1 });
      await put().send(first).expect(409);
      await read().set("X-Test-Foreign-Principal", "yes").expect(200, defaults);
      await put().set("X-Test-Foreign-Principal", "yes").send({ ...first, expectedRevision: 1 }).expect(409);
      await put().set("X-Test-Foreign-Principal", "yes").send({ ...first, enabled: false, rules: [] }).expect(200);
      await read().expect(200, { enabled: true, rules, revision: 1 });

      const updated = { enabled: false, rules: rules.toReversed() };
      await put().send({ ...updated, expectedRevision: 1 }).expect(200, { ...updated, revision: 2 });
      await put().send({ ...first, expectedRevision: 1 }).expect(409);
      await read().expect(200, { ...updated, revision: 2 });
      await read().set("X-Test-Foreign-Principal", "yes").expect(200, { enabled: false, rules: [], revision: 1 });
      const persisted = new PrincipalApplicationPreferenceRepository(current.database);
      expect(persisted.readTextHighlights(current.owner)).toEqual({ ...updated, revision: 2 });
      expect(persisted.readTextHighlights({ ...current.owner, tenantId: randomUUID() })).toEqual(defaults);
      const preferences = await current.withHost(api.get("/api/application/preferences")).expect(200);
      expect(preferences.body.revision).toBe(0);
      const changes = sent.filter(frame => frame.startsWith("event: text_highlights_changed\n"))
        .map(frame => JSON.parse(frame.split("\n")[1]!.slice("data: ".length)));
      expect(changes).toEqual([{ revision: 1 }, { revision: 2 }]);
    } finally {
      unsubscribe();
      current.close();
    }
  });

  it("persists application preferences per authenticated principal with revision checks", async () => {
    const current = await fixture();
    const defaults = {
      showOpenAIComposerSkills: false,
      showDelegatedUnread: false,
      autoRetryModelFailures: true,
      realtimeDelegationSpeech: "latest_utterance",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "automatic",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-luna",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 5,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "quiet",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
    };
    const selected = {
      showOpenAIComposerSkills: true,
      showDelegatedUnread: true,
      autoRetryModelFailures: false,
      realtimeDelegationSpeech: "all_since_last_delegation",
      realtimeAnswerCasualQuestions: true,
      realtimeReplyMode: "agent_tool",
      realtimeHandoffAcknowledgment: true,
      realtimeResponsesModel: "gpt-6.2-sol",
      realtimeResponsesReasoningEffort: "xhigh",
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "low",
      realtimeCallStartup: "greet",
      realtimeCallVoice: "cedar",
      realtimeConversationalTone: "warm",
      realtimeStandbyEnabled: false, realtimeStandbySeconds: 25,
    };
    const otherSelected = {
      ...selected, realtimeResponsesModel: "gpt-6.1-terra", realtimeResponsesReasoningEffort: "none", realtimeSpeechEagerness: "high",
      realtimeDelegationSpeech: "intelligent",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "halo",
      realtimeConversationalTone: "upbeat",
    };
    const republish = vi.spyOn(current.applicationSnapshots, "handoffAuthoritativeReplacement");
    try {
      await current
        .withHost(request(current.app).get("/api/application/preferences"))
        .expect(200)
        .expect({ ...defaults, revision: 0 });

      await current
        .withHost(request(current.app).put("/api/application/preferences"))
        .send({ ...selected, expectedRevision: 0 })
        .expect(403);

      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ showOpenAIComposerSkills: true, autoRetryModelFailures: false, expectedRevision: 0 })
        .expect(400);
      for (const showDelegatedUnread of [undefined, null, "true", 1]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, showDelegatedUnread, expectedRevision: 0 })
          .expect(400);
      }
      for (const realtimeDelegationSpeech of [undefined, null, "invalid", "Intelligent"]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeDelegationSpeech, expectedRevision: 0 })
          .expect(400);
      }
      for (const realtimeAnswerCasualQuestions of [undefined, "true"]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeAnswerCasualQuestions, expectedRevision: 0 })
          .expect(400);
      }
      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ ...selected, realtimeReplyMode: "invalid", expectedRevision: 0 })
        .expect(400);
      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ ...selected, realtimeHandoffAcknowledgment: "true", expectedRevision: 0 })
        .expect(400);
      for (const realtimeResponsesModel of [undefined, "unsupported"]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeResponsesModel, expectedRevision: 0 })
          .expect(400);
      }
      for (const realtimeResponsesReasoningEffort of [undefined, "none", "minimal", "max"]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeResponsesReasoningEffort, expectedRevision: 0 })
          .expect(400);
      }
      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ ...selected, realtimeInactivityMinutes: 0, expectedRevision: 0 })
        .expect(400);
      for (const realtimeSpeechEagerness of [undefined, null, "default", "xhigh"]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeSpeechEagerness, expectedRevision: 0 })
          .expect(400);
      }
      for (const realtimeCallStartup of [undefined, null, "invalid", "Greet", true]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeCallStartup, expectedRevision: 0 })
          .expect(400);
      }
      for (const realtimeCallVoice of [undefined, null, "unknown", "Marin", { id: "custom" }]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeCallVoice, expectedRevision: 0 })
          .expect(400);
      }
      for (const realtimeConversationalTone of [undefined, null, "Warm", "other", { instructions: "custom" }]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeConversationalTone, expectedRevision: 0 })
          .expect(400);
      }
      for (const realtimeStandbySeconds of [0, 4, 5.5, 61]) {
        await current
          .mutate(request(current.app).put("/api/application/preferences"))
          .send({ ...selected, realtimeStandbySeconds, expectedRevision: 0 })
          .expect(400);
      }
      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ ...selected, expectedRevision: 0, principalId: "other" })
        .expect(400);

      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ ...selected, expectedRevision: 0 })
        .expect(200)
        .expect({ ...selected, revision: 1 });

      expect(republish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        principalId: current.owner.principalId, tenantId: current.owner.tenantId,
      }));

      await current
        .withHost(
          request(current.app)
            .get("/api/application/preferences")
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .expect(200)
        .expect({ ...defaults, revision: 0 });

      await current
        .mutate(
          request(current.app)
            .put("/api/application/preferences")
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({ ...otherSelected, expectedRevision: 0 })
        .expect(200)
        .expect({ ...otherSelected, revision: 1 });

      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ ...defaults, expectedRevision: 1 })
        .expect(200)
        .expect({ ...defaults, revision: 2 });

      await current
        .withHost(
          request(current.app)
            .get("/api/application/preferences")
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .expect(200)
        .expect({ ...otherSelected, revision: 1 });

      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ ...selected, expectedRevision: 1 })
        .expect(409)
        .expect(({ body }) => expect(body.error.code).toBe("conflict"));
      await current
        .mutate(request(current.app).put("/api/application/preferences"))
        .send({ ...defaults, autoRetryModelFailures: false, expectedRevision: 2 })
        .expect(200);
      expect(republish).toHaveBeenCalledTimes(3);
    } finally {
      current.close();
    }
  });

  it("discovers linked Git worktrees and routes thread-relative files through the preferred root", async () => {
    const current = await fixture();
    try {
      const linkedWorktreePath = path.join(
        path.dirname(current.workspacePath),
        "workspace-feature",
      );
      await mkdir(path.join(current.workspacePath, "src"));
      await writeFile(
        path.join(current.workspacePath, "src", "choice.ts"),
        "export const choice = 'primary';\n",
      );
      await execFile("git", ["init", "-b", "main"], {
        cwd: current.workspacePath,
      });
      await execFile("git", ["config", "user.email", "test@example.invalid"], {
        cwd: current.workspacePath,
      });
      await execFile("git", ["config", "user.name", "Sedes Test"], {
        cwd: current.workspacePath,
      });
      await execFile("git", ["add", "src/choice.ts"], {
        cwd: current.workspacePath,
      });
      await execFile("git", ["commit", "-m", "initial"], {
        cwd: current.workspacePath,
      });
      await execFile(
        "git",
        [
          "worktree",
          "add",
          "-b",
          "feature/http-preference",
          linkedWorktreePath,
        ],
        { cwd: current.workspacePath },
      );
      await writeFile(
        path.join(linkedWorktreePath, "src", "choice.ts"),
        "export const choice = 'linked';\n",
      );

      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const createdThread = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Linked worktree files",
        })
        .expect(201);
      const threadId = createdThread.body.threadId as string;

      const roots = await current
        .withHost(
          request(current.app).get(`/api/workspaces/${workspaceId}/file-roots`),
        )
        .expect(200);
      const linkedRoot = roots.body.roots.find(
        (root: { kind: string }) => root.kind === "linked_worktree",
      ) as
        | {
            rootId: string;
            kind: string;
            branch: string | null;
            availability: string;
            revision: number;
          }
        | undefined;
      expect(linkedRoot).toMatchObject({
        kind: "linked_worktree",
        branch: "feature/http-preference",
        availability: "available",
      });
      expect(linkedRoot?.rootId).toBeTypeOf("string");
      const linkedRootId = linkedRoot?.rootId as string;

      await current
        .mutate(
          request(current.app).put(
            `/api/threads/${threadId}/preferred-worktree`,
          ),
        )
        .send({
          rootId: linkedRootId,
          expectedRevision: 0,
          mutationId: randomUUID(),
        })
        .expect(200)
        .expect({ preference: { rootId: linkedRootId, revision: 1 } });

      const preferred = await current
        .mutate(
          request(current.app).post(
            `/api/threads/${threadId}/file-links/resolve`,
          ),
        )
        .send({
          reference: { kind: "workspace_relative", path: "src/choice.ts" },
        })
        .expect(200);
      expect(preferred.body).toEqual({
        status: "resolved",
        rootId: linkedRootId,
        path: "src/choice.ts",
        rootVisibility: "listed",
      });
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: linkedRootId, path: "src/choice.ts" }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.content).toBe("export const choice = 'linked';\n");
        });

      await current
        .mutate(
          request(current.app).put(
            `/api/threads/${threadId}/preferred-worktree`,
          ),
        )
        .send({
          rootId: null,
          expectedRevision: 1,
          mutationId: randomUUID(),
        })
        .expect(200)
        .expect({ preference: { rootId: null, revision: 2 } });

      const primary = await current
        .mutate(
          request(current.app).post(
            `/api/threads/${threadId}/file-links/resolve`,
          ),
        )
        .send({
          reference: { kind: "workspace_relative", path: "src/choice.ts" },
        })
        .expect(200);
      expect(primary.body).toEqual({
        status: "resolved",
        rootId: "primary",
        path: "src/choice.ts",
        rootVisibility: "listed",
      });
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "src/choice.ts" }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.content).toBe("export const choice = 'primary';\n");
        });

      await current
        .mutate(
          request(current.app).delete(
            `/api/workspaces/${workspaceId}/linked-worktrees/${linkedRootId}`,
          ),
        )
        .send({
          expectedRevision: linkedRoot!.revision,
          mutationId: randomUUID(),
          confirmation: true,
        })
        .expect(409)
        .expect(({ body }) => expect(body.error.code).toBe("conflict"));
      await execFile("git", ["checkout", "--", "src/choice.ts"], {
        cwd: linkedWorktreePath,
      });
      await current
        .mutate(
          request(current.app).delete(
            `/api/workspaces/${workspaceId}/linked-worktrees/${linkedRootId}`,
          ),
        )
        .send({
          expectedRevision: linkedRoot!.revision,
          mutationId: randomUUID(),
          confirmation: true,
        })
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            rootId: linkedRootId,
            outcome: "removed",
            clearedThreadIds: [],
          });
        });
      await expect(stat(linkedWorktreePath)).rejects.toThrow();
    } finally {
      current.close();
    }
  });

  it("attaches, addresses, resolves, and removes a supplemental file root", async () => {
    const current = await fixture();
    try {
      await writeFile(
        path.join(current.supplementalPath, "notes.md"),
        "context\n",
      );
      await writeFile(
        path.join(current.workspacePath, "README.md"),
        "primary\n",
      );
      const linkedWorktreePath = path.join(
        path.dirname(current.workspacePath),
        "linked-worktree",
      );
      await mkdir(path.join(linkedWorktreePath, ".git"), { recursive: true });
      await mkdir(path.join(linkedWorktreePath, "src"));
      await writeFile(
        path.join(linkedWorktreePath, "src", "linked.ts"),
        "export const linked = true;\n",
      );
      const linkedDirectoryPath = path.join(
        path.dirname(current.workspacePath),
        "linked-directory",
      );
      await mkdir(linkedDirectoryPath);
      await writeFile(
        path.join(linkedDirectoryPath, "copied.ts"),
        "export const copied = true;\n",
      );
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      await current
        .withHost(
          request(current.app).get(`/api/workspaces/${workspaceId}/file-roots`),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.roots).toEqual([
            expect.objectContaining({ rootId: "primary", revision: 0 }),
          ]);
        });
      const attachMutationId = randomUUID();
      const attachBody = {
        mutationId: attachMutationId,
        path: current.supplementalPath,
        displayLabel: "Context",
      };
      const attached = await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-roots`,
          ),
        )
        .send(attachBody)
        .expect(201);
      const rootId = attached.body.root.rootId as string;
      expect(attached.body.root).toMatchObject({
        availability: "available",
        displayLabel: "Context",
      });
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/file-roots`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .expect(404);
      await current
        .mutate(
          request(current.app)
            .post(`/api/workspaces/${workspaceId}/file-roots`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send(attachBody)
        .expect(404);
      await current
        .mutate(
          request(current.app)
            .delete(`/api/workspaces/${workspaceId}/file-roots/${rootId}`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({
          mutationId: randomUUID(),
          expectedRevision: attached.body.root.revision,
        })
        .expect(404);
      await current
        .mutate(
          request(current.app)
            .post(`/api/workspaces/${workspaceId}/file-links/resolve`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({
          reference: {
            kind: "absolute",
            path: path.join(current.supplementalPath, "notes.md"),
          },
        })
        .expect(404);
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/events`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .expect(404);
      const deleteMutationId = randomUUID();
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files`)
            .query({ rootId }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({ rootId, entries: ["notes.md"] });
        });
      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({
          reference: {
            kind: "absolute",
            path: path.join(current.supplementalPath, "notes.md"),
          },
        })
        .expect(200)
        .expect({
          status: "resolved",
          rootId,
          path: "notes.md",
          rootVisibility: "listed",
        });
      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({
          reference: {
            kind: "root_relative",
            rootId,
            path: "notes.md",
          },
        })
        .expect(200)
        .expect({
          status: "resolved",
          rootId,
          path: "notes.md",
          rootVisibility: "listed",
        });
      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({
          reference: {
            kind: "root_relative",
            rootId: "root-from-another-workspace",
            path: "notes.md",
          },
        })
        .expect(200)
        .expect({ status: "not_found" });
      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({
          reference: { kind: "workspace_relative", path: "README.md" },
        })
        .expect(200)
        .expect({
          status: "resolved",
          rootId: "primary",
          path: "README.md",
          rootVisibility: "listed",
        });
      const linked = await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({
          reference: {
            kind: "absolute",
            path: path.join(linkedWorktreePath, "src", "linked.ts"),
          },
        })
        .expect(200);
      expect(linked.body).toMatchObject({
        status: "resolved",
        rootId: expect.stringMatching(/^link-/),
        path: "src/linked.ts",
        rootVisibility: "link_only",
      });
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: linked.body.rootId, path: linked.body.path }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            availability: "available",
            rootId: linked.body.rootId,
            path: "src/linked.ts",
            content: "export const linked = true;\n",
          });
        });
      const copied = await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({
          reference: {
            kind: "absolute",
            path: path.join(linkedDirectoryPath, "copied.ts"),
          },
        })
        .expect(200);
      expect(copied.body).toMatchObject({
        status: "resolved",
        rootId: expect.stringMatching(/^link-/),
        path: "copied.ts",
        rootVisibility: "link_only",
      });
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: copied.body.rootId, path: copied.body.path }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            availability: "available",
            rootId: copied.body.rootId,
            path: "copied.ts",
            content: "export const copied = true;\n",
          });
        });
      await current
        .withHost(
          request(current.app).get(`/api/workspaces/${workspaceId}/file-roots`),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(
            body.roots.map(
              ({ rootId: candidate }: { rootId: string }) => candidate,
            ),
          ).toEqual(["primary", rootId]);
        });
      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({ path: path.join(current.supplementalPath, "notes.md") })
        .expect(400);
      await current
        .mutate(
          request(current.app).delete(
            `/api/workspaces/${workspaceId}/file-roots/${rootId}`,
          ),
        )
        .send({
          mutationId: deleteMutationId,
          expectedRevision: attached.body.root.revision,
        })
        .expect(200)
        .expect({ rootId });
      await current
        .mutate(
          request(current.app)
            .delete(`/api/workspaces/${workspaceId}/file-roots/${rootId}`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({
          mutationId: deleteMutationId,
          expectedRevision: attached.body.root.revision,
        })
        .expect(404);
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files`)
            .query({ rootId }),
        )
        .expect(404);
      const dotDotDataPath = path.join(
        path.dirname(current.workspacePath),
        "..data",
      );
      await mkdir(dotDotDataPath);
      const dotDotAttached = await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-roots`,
          ),
        )
        .send({ mutationId: randomUUID(), path: dotDotDataPath })
        .expect(201)
        .expect(({ body }) => {
          expect(body.root).toMatchObject({ displayLabel: "..data" });
        });
      await current
        .withHost(
          request(current.app).get(`/api/workspaces/${workspaceId}/file-roots`),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.roots).toContainEqual(
            expect.objectContaining({
              rootId: dotDotAttached.body.root.rootId,
              availability: "available",
            }),
          );
        });
    } finally {
      current.close();
    }
  });

  it("attaches an ancestor root and resolves overlapping links through the most-specific root", async () => {
    const current = await fixture();
    try {
      const ancestorPath = path.dirname(current.workspacePath);
      await writeFile(
        path.join(current.workspacePath, "README.md"),
        "primary\n",
      );
      await writeFile(path.join(ancestorPath, "home-note.md"), "home\n");
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const attached = await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-roots`,
          ),
        )
        .send({
          mutationId: randomUUID(),
          path: ancestorPath,
          displayLabel: "Home",
        })
        .expect(201);
      const ancestorRootId = attached.body.root.rootId as string;

      await current
        .withHost(
          request(current.app).get(`/api/workspaces/${workspaceId}/file-roots`),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.roots).toEqual([
            expect.objectContaining({
              rootId: "primary",
              availability: "available",
            }),
            expect.objectContaining({
              rootId: ancestorRootId,
              displayLabel: "Home",
              availability: "available",
            }),
          ]);
        });
      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({
          reference: {
            kind: "absolute",
            path: path.join(current.workspacePath, "README.md"),
          },
        })
        .expect(200)
        .expect({
          status: "resolved",
          rootId: "primary",
          path: "README.md",
          rootVisibility: "listed",
        });
      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-links/resolve`,
          ),
        )
        .send({
          reference: {
            kind: "absolute",
            path: path.join(ancestorPath, "home-note.md"),
          },
        })
        .expect(200)
        .expect({
          status: "resolved",
          rootId: ancestorRootId,
          path: "home-note.md",
          rootVisibility: "listed",
        });
    } finally {
      current.close();
    }
  });

  it("keeps workspace comparisons root-qualified, strict, and fail-closed", async () => {
    const current = await fixture();
    try {
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const prefix = `/api/workspaces/${workspaceId}/file-roots/primary/diff`;

      await current
        .withHost(request(current.app).get(`${prefix}/repositories`))
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            status: "available",
            repositories: [],
          });
          expect(JSON.stringify(body)).not.toContain(current.workspacePath);
        });
      await current
        .withHost(
          request(current.app).get(`${prefix}/refs`).query({
            repositoryId: "repository-opaque",
            pageSize: 25,
            unexpected: "rejected",
          }),
        )
        .expect(400);
      await current
        .mutate(request(current.app).post(`${prefix}/comparisons`))
        .send({
          repositoryId: "repository-opaque",
          mode: "direct",
          base: { kind: "revision", revisionId: "revision-opaque" },
          head: { kind: "working_tree" },
          rawRevisionExpression: "HEAD^",
        })
        .expect(400);
      await current
        .withHost(
          request(current.app).get(
            `/api/workspaces/${workspaceId}/file-roots/root-from-another-workspace/diff/repositories`,
          ),
        )
        .expect(404);
      await current
        .withHost(request(current.app).get(`${prefix}/repositories`))
        .set("X-Test-Foreign-Principal", "yes")
        .expect(404);
    } finally {
      current.close();
    }
  });

  it("persists workspace diff reviews using only engine-validated identities", async () => {
    const current = await fixture();
    try {
      await execFile("git", ["init", "-q", current.workspacePath]);
      await execFile("git", [
        "-C",
        current.workspacePath,
        "config",
        "user.name",
        "Review Test",
      ]);
      await execFile("git", [
        "-C",
        current.workspacePath,
        "config",
        "user.email",
        "review@example.invalid",
      ]);
      await writeFile(path.join(current.workspacePath, "review.ts"), "one\n");
      await execFile("git", ["-C", current.workspacePath, "add", "review.ts"]);
      await execFile("git", [
        "-C",
        current.workspacePath,
        "commit",
        "-qm",
        "initial",
      ]);
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const prefix = `/api/workspaces/${workspaceId}/file-roots/primary/diff`;
      const repositories = await current
        .withHost(request(current.app).get(`${prefix}/repositories`))
        .expect(200);
      const repositoryId = repositories.body.repositories[0]
        .repositoryId as string;
      const refs = await current
        .withHost(
          request(current.app)
            .get(`${prefix}/refs`)
            .query({ repositoryId, pageSize: 100 }),
        )
        .expect(200);
      const revisionId = refs.body.revisions[0].revisionId as string;
      await writeFile(path.join(current.workspacePath, "review.ts"), "two\n");
      const comparisonResponse = await current
        .mutate(request(current.app).post(`${prefix}/comparisons`))
        .send({
          repositoryId,
          mode: "direct",
          base: { kind: "revision", revisionId },
          head: { kind: "working_tree" },
        })
        .expect(201);
      const comparison = comparisonResponse.body.comparison as {
        comparisonId: string;
        fingerprint: string;
      };
      const files = await current
        .withHost(
          request(current.app).get(`${prefix}/files`).query({
            comparisonId: comparison.comparisonId,
            fingerprint: comparison.fingerprint,
            pageSize: 25,
          }),
        )
        .expect(200);
      const fileId = files.body.files[0].fileId as string;
      const reviewResponse = await current
        .mutate(request(current.app).post(`${prefix}/reviews`))
        .send({
          comparisonId: comparison.comparisonId,
          fingerprint: comparison.fingerprint,
          title: "Current review",
          mutationId: randomUUID(),
        })
        .expect(201);
      expect(reviewResponse.body).not.toHaveProperty("tenantId");
      expect(reviewResponse.body).not.toHaveProperty("repositoryKey");
      const reviewId = reviewResponse.body.id as string;

      await current
        .withHost(
          request(current.app)
            .get(`${prefix}/review-history`)
            .query({ repositoryId }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.reviews).toMatchObject([{ id: reviewId }]);
        });
      await current
        .withHost(
          request(current.app).get(`${prefix}/reviews`).query({
            comparisonId: comparison.comparisonId,
            fingerprint: comparison.fingerprint,
          }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.reviews).toMatchObject([{ id: reviewId }]);
        });
      const commentResponse = await current
        .mutate(
          request(current.app).post(`${prefix}/reviews/${reviewId}/comments`),
        )
        .send({
          comparisonId: comparison.comparisonId,
          fingerprint: comparison.fingerprint,
          fileId,
          side: "new",
          startLine: 1,
          endLine: 1,
          body: "Check this change",
          expectedReviewRevision: reviewResponse.body.revision,
          mutationId: randomUUID(),
        })
        .expect(201);
      expect(commentResponse.body.comment).toMatchObject({
        oldPath: "review.ts",
        newPath: "review.ts",
        selectedText: "two",
        body: "Check this change",
      });
      expect(commentResponse.body.comment).not.toHaveProperty("oldContentId");
      const reviewedResponse = await current
        .mutate(
          request(current.app).put(
            `${prefix}/reviews/${reviewId}/reviewed-files`,
          ),
        )
        .send({
          comparisonId: comparison.comparisonId,
          fingerprint: comparison.fingerprint,
          fileId,
          reviewed: true,
          expectedReviewRevision: commentResponse.body.review.revision,
          expectedFileRevision: null,
          mutationId: randomUUID(),
        })
        .expect(200);
      expect(reviewedResponse.body.file).toMatchObject({
        filePath: "review.ts",
        reviewed: true,
      });
      await current
        .withHost(
          request(current.app).get(
            `/api/workspace-diff-reviews/${reviewId}/reviewed-files`,
          ),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.files).toMatchObject([{ reviewed: true }]);
        });
      await current
        .withHost(
          request(current.app).get(
            `/api/workspace-diff-reviews/${reviewId}/comments`,
          ),
        )
        .set("X-Test-Foreign-Principal", "yes")
        .expect(404);
      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspaceId}/file-roots/root-from-another-workspace/diff/reviews/${reviewId}/comments`,
          ),
        )
        .send({
          comparisonId: comparison.comparisonId,
          fingerprint: comparison.fingerprint,
          fileId,
          side: "new",
          startLine: 1,
          endLine: 1,
          body: "Must not cross roots",
          expectedReviewRevision: reviewedResponse.body.review.revision,
          mutationId: randomUUID(),
        })
        .expect(404);
    } finally {
      current.close();
    }
  });

  it("lists and reads workspace files while denying wrong-scope and invalid paths", async () => {
    const current = await fixture();
    try {
      await writeFile(
        path.join(current.workspacePath, "hello.ts"),
        "export const hello = true;\n",
      );
      await writeFile(
        path.join(current.workspacePath, ".env"),
        "TOKEN=secret\n",
      );
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;

      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files`)
            .query({ rootId: "primary" }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            availability: "available",
            rootId: "primary",
            entries: ["hello.ts"],
            scanTruncated: false,
          });
        });
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "hello.ts" }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            availability: "available",
            rootId: "primary",
            path: "hello.ts",
            contentKind: "text",
            content: "export const hello = true;\n",
            editable: true,
            revision: expect.any(String),
          });
        });
      const editable = await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "hello.ts" }),
        )
        .expect(200);
      const saved = await current
        .mutate(
          request(current.app).put(
            `/api/workspaces/${workspaceId}/files/content`,
          ),
        )
        .send({
          rootId: "primary",
          path: "hello.ts",
          content: "export const hello = false;\n",
          expectedRevision: editable.body.revision,
        })
        .expect(200);
      expect(saved.body).toMatchObject({
        availability: "available",
        rootId: "primary",
        path: "hello.ts",
        sizeBytes: 28,
        revision: expect.any(String),
      });
      const pngSignature = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      const pngBytes = Buffer.concat([pngSignature, Buffer.from("http-image")]);
      await writeFile(
        path.join(current.workspacePath, "preview.PNG"),
        pngBytes,
      );
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "preview.PNG" }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            availability: "available",
            rootId: "primary",
            path: "preview.PNG",
            contentKind: "image",
            previewState: "available",
            mediaType: "image/png",
            contentEncoding: "base64",
            content: pngBytes.toString("base64"),
            sizeBytes: pngBytes.byteLength,
            editable: false,
            revision: expect.any(String),
          });
          expect(body).not.toHaveProperty("truncation");
        });
      const oversizedPng = Buffer.alloc(
        WORKSPACE_FILE_MAX_IMAGE_CONTENT_BYTES + 1,
        0x61,
      );
      pngSignature.copy(oversizedPng);
      await writeFile(
        path.join(current.workspacePath, "oversized.png"),
        oversizedPng,
      );
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "oversized.png" }),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            contentKind: "image",
            previewState: "too_large",
            mediaType: "image/png",
            sizeBytes: WORKSPACE_FILE_MAX_IMAGE_CONTENT_BYTES + 1,
            editable: false,
          });
          expect(body).not.toHaveProperty("content");
          expect(body).not.toHaveProperty("contentEncoding");
          expect(body).not.toHaveProperty("truncation");
        });
      for (const fixtureFile of [
        { path: "nul.bin", bytes: Buffer.from([0x61, 0x00, 0x62]) },
        { path: "invalid.bin", bytes: Buffer.from([0xc3, 0x28]) },
      ]) {
        const filename = path.join(current.workspacePath, fixtureFile.path);
        await writeFile(filename, fixtureFile.bytes);
        const binary = await current
          .withHost(
            request(current.app)
              .get(`/api/workspaces/${workspaceId}/files/content`)
              .query({ rootId: "primary", path: fixtureFile.path }),
          )
          .expect(200);
        expect(binary.body).toMatchObject({
          contentKind: "binary",
          editable: false,
          revision: expect.any(String),
        });
        await current
          .mutate(
            request(current.app).put(
              `/api/workspaces/${workspaceId}/files/content`,
            ),
          )
          .send({
            rootId: "primary",
            path: fixtureFile.path,
            content: "replacement text",
            expectedRevision: binary.body.revision,
          })
          .expect(404);
        await expect(readFile(filename)).resolves.toEqual(fixtureFile.bytes);
      }
      await current
        .mutate(
          request(current.app).put(
            `/api/workspaces/${workspaceId}/files/content`,
          ),
        )
        .send({
          rootId: "primary",
          path: "hello.ts",
          content: "stale\n",
          expectedRevision: editable.body.revision,
        })
        .expect(409)
        .expect(({ body }) => {
          expect(body).toEqual({
            error: {
              code: "workspace_file_revision_conflict",
              message: "The workspace file changed before it could be saved.",
              retryable: false,
            },
          });
        });
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: ".env" }),
        )
        .expect(404);
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "../outside" }),
        )
        .expect(400);
      await current
        .mutate(
          request(current.app)
            .put(`/api/workspaces/${workspaceId}/files/content`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({
          rootId: "primary",
          path: "hello.ts",
          content: "denied\n",
          expectedRevision: saved.body.revision,
        })
        .expect(404);
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files`)
            .query({ rootId: "primary" })
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .expect(404);
    } finally {
      current.close();
    }
  });

  it("returns one scoped HTML preview and source without the optional Pages service", async () => {
    const current = await fixture();
    try {
      const input = { rootId: "primary", path: "report.HTM" };
      const location = path.join(current.workspacePath, input.path);
      const content = "<script>window.rendered = true</script><p>Saved report</p>";
      await writeFile(location, content);
      const opened = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        }).expect(201);
      const endpoint = `/api/workspaces/${opened.body.id}/files/html-preview`;
      const preview = () => current.mutate(request(current.app).post(endpoint));
      await current.withHost(request(current.app).post(endpoint)).send(input).expect(403);
      await preview().set("X-Test-Foreign-Principal", "yes").send(input).expect(404);
      await preview().send({ ...input, path: "report.txt" }).expect(400);
      await preview().send({ ...input, content }).expect(400);
      const result = await preview().send(input).expect("Cache-Control", "no-store").expect(200);
      expect(result.body.file).toMatchObject({ ...input, content, revision: expect.any(String) });
      expect(result.body.preview.kind).toBe("ready");
      const url = result.body.preview.url as string;

      // The URL still names the original revision even after the file is edited.
      const changed = '<link rel="stylesheet" href="report.css">';
      await writeFile(location, changed);
      await preview().send({ ...input, expectedRevision: result.body.file.revision }).expect(409)
        .expect(({ body }) => expect(body.error.code).toBe("workspace_file_revision_conflict"));
      await preview().send(input).expect(200).expect(({ body }) => {
        expect(body.file.content).toBe(changed);
        expect(body.preview).toMatchObject({ kind: "unavailable", reason: "unsupported", message: expect.stringContaining("stylesheet") });
      });
      await current.withHost(request(current.app).head(url)).expect(200);
      const responses = await Promise.all([0, 1].map(() => current.withHost(request(current.app).get(url))));
      expect(responses.map(response => response.status).sort()).toEqual([200, 404]);
      const rendered = responses.find(response => response.status === 200)!;
      expect(rendered.headers["cache-control"]).toBe("no-store");
      expect(rendered.headers["content-security-policy"]).toContain("sandbox allow-scripts");
      expect(rendered.headers["content-security-policy"]).toContain("connect-src 'none'");
      expect(rendered.text).toContain("window.rendered = true");
      expect(rendered.text).not.toContain("report.css");
      expect(rendered.text).not.toContain("onSubmit");
    } finally {
      current.close();
    }
  });

  it("streams exact workspace-file downloads with revision and HTTP safety", async () => {
    const current = await fixture();
    try {
      const bytes = Buffer.alloc(WORKSPACE_FILE_MAX_CONTENT_BYTES + 1, 0x5a);
      bytes[0] = 0;
      await writeFile(path.join(current.workspacePath, "large.bin"), bytes);
      await writeFile(path.join(current.workspacePath, ".env"), "secret");
      const unusualName = 'odd\n"é.bin';
      await writeFile(path.join(current.workspacePath, unusualName), "safe");
      await symlink("large.bin", path.join(current.workspacePath, "link.bin"));
      await mkdir(path.join(current.workspacePath, "directory"));
      const oversizedPath = path.join(current.workspacePath, "oversized.bin");
      await writeFile(oversizedPath, "");
      await truncate(oversizedPath, WORKSPACE_FILE_MAX_DOWNLOAD_BYTES + 1);
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const content = await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "large.bin" }),
        )
        .expect(200);
      const revision = content.body.revision as string;
      const query = {
        rootId: "primary",
        path: "large.bin",
        expectedRevision: revision,
      };
      await current
        .withHost(
          request(current.app)
            .head(`/api/workspaces/${workspaceId}/files/download`)
            .query(query),
        )
        .expect(200)
        .expect("Content-Type", "application/octet-stream")
        .expect("Content-Length", String(bytes.byteLength))
        .expect("Cache-Control", "private, no-store")
        .expect("X-Content-Type-Options", "nosniff")
        .expect("X-Sedes-Download-Revision", revision)
        .expect(
          "Content-Disposition",
          "attachment; filename=\"large.bin\"; filename*=UTF-8''large.bin",
        );
      const unusualContent = await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: unusualName }),
        )
        .expect(200);
      const unusualHead = await current
        .withHost(
          request(current.app)
            .head(`/api/workspaces/${workspaceId}/files/download`)
            .query({
              rootId: "primary",
              path: unusualName,
              expectedRevision: unusualContent.body.revision,
            }),
        )
        .expect(200);
      expect(unusualHead.headers["content-disposition"]).toBe(
        "attachment; filename=\"odd__e_.bin\"; filename*=UTF-8''odd%0A%22%C3%A9.bin",
      );
      const downloaded = await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/download`)
            .query(query)
            .buffer(true),
        )
        .expect(200);
      expect(Buffer.isBuffer(downloaded.body)).toBe(true);
      expect((downloaded.body as Buffer).byteLength).toBe(bytes.byteLength);
      expect(createHash("sha256").update(downloaded.body).digest("hex")).toBe(
        createHash("sha256").update(bytes).digest("hex"),
      );
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/download`)
            .query({ ...query, expectedRevision: "stale" }),
        )
        .expect(409)
        .expect(({ body }) => {
          expect(body.error.code).toBe("workspace_file_revision_conflict");
        });
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/download`)
            .set("Range", "bytes=0-1")
            .query(query),
        )
        .expect(416)
        .expect(({ body }) => {
          expect(body.error.code).toBe("range_not_supported");
        });
      for (const deniedPath of [".env", "link.bin", "directory"]) {
        await current
          .withHost(
            request(current.app)
              .get(`/api/workspaces/${workspaceId}/files/download`)
              .query({
                rootId: "primary",
                path: deniedPath,
                expectedRevision: revision,
              }),
          )
          .expect(404);
      }
      await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/download`)
            .set("X-Test-Foreign-Principal", "yes")
            .query(query),
        )
        .expect(404);
      const oversized = await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "oversized.bin" }),
        )
        .expect(200);
      await current
        .withHost(
          request(current.app)
            .head(`/api/workspaces/${workspaceId}/files/download`)
            .query({
              rootId: "primary",
              path: "oversized.bin",
              expectedRevision: oversized.body.revision,
            }),
        )
        .expect(413);
    } finally {
      current.close();
    }
  });

  it("terminates an incomplete HTTP download when the opened source mutates after headers", async () => {
    let mutationOccurred = false;
    const current = await fixture({
      workspaceFileProvider: (delegate) =>
        new Proxy(delegate, {
          get(target, property, receiver) {
            if (property === "withDownload") {
              return async (
                scope: RequestScope,
                root: {
                  canonicalPath: string;
                },
                input: { path: string; expectedRevision: string },
                operation: Parameters<WorkspaceFileProvider["withDownload"]>[3],
                signal?: AbortSignal,
              ) =>
                delegate.withDownload(
                  scope,
                  root as never,
                  input,
                  async (source) =>
                    operation({
                      ...source,
                      stream: async (write, streamSignal = signal) =>
                        source.stream(async (chunk) => {
                          await write(chunk);
                          if (mutationOccurred) return;
                          mutationOccurred = true;
                          await writeFile(
                            path.join(root.canonicalPath, input.path),
                            Buffer.alloc(600 * 1_024, 0x62),
                          );
                        }, streamSignal),
                    }),
                  signal,
                );
            }
            const value = Reflect.get(target, property, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
    });
    try {
      await writeFile(
        path.join(current.workspacePath, "mutating.bin"),
        Buffer.alloc(600 * 1_024, 0x61),
      );
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const content = await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "mutating.bin" }),
        )
        .expect(200);
      const outcome = await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/download`)
            .query({
              rootId: "primary",
              path: "mutating.bin",
              expectedRevision: content.body.revision,
            }),
        )
        .then(
          () => ({ completed: true as const }),
          (error: unknown) => ({ completed: false as const, error }),
        );
      expect(mutationOccurred).toBe(true);
      expect(outcome.completed).toBe(false);
      if (outcome.completed) throw new Error("expected incomplete response");
      expect(outcome.error).toBeInstanceOf(Error);
    } finally {
      current.close();
    }
  });

  it("accepts a maximum-byte save whose control characters expand in JSON", async () => {
    const current = await fixture();
    try {
      const filename = path.join(current.workspacePath, "maximum.txt");
      await writeFile(filename, "initial");
      const opened = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const workspaceId = opened.body.id as string;
      const read = await current
        .withHost(
          request(current.app)
            .get(`/api/workspaces/${workspaceId}/files/content`)
            .query({ rootId: "primary", path: "maximum.txt" }),
        )
        .expect(200);
      const content = "\n".repeat(WORKSPACE_FILE_MAX_CONTENT_BYTES);
      await current
        .mutate(
          request(current.app).put(
            `/api/workspaces/${workspaceId}/files/content`,
          ),
        )
        .send({
          rootId: "primary",
          path: "maximum.txt",
          content,
          expectedRevision: read.body.revision,
        })
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            availability: "available",
            sizeBytes: WORKSPACE_FILE_MAX_CONTENT_BYTES,
          });
        });
      await expect(readFile(filename, "utf8")).resolves.toBe(content);
    } finally {
      current.close();
    }
  });

  it("mounts the required agent-tool router behind CSRF and drain admission", async () => {
    const value = await fixture();
    const sourceCapability = "test_source_capability_0000000000000001";

    await request(value.app)
      .get("/api/agent-tool-csrf")
      .set("Host", "127.0.0.1:4783")
      .expect("Cache-Control", "no-store")
      .expect(200)
      .expect({ csrfToken: "normalized-csrf" });

    await request(value.app)
      .get("/api/agent-tools")
      .set("Host", "127.0.0.1:4783")
      .set(SEDES_AGENT_TOOL_SOURCE_CAPABILITY_HEADER, sourceCapability)
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe("not_found"));

    await request(value.app)
      .post("/api/agent-tool-invocations")
      .set("Host", "127.0.0.1:4783")
      .set(SEDES_AGENT_TOOL_SOURCE_CAPABILITY_HEADER, sourceCapability)
      .send({
        toolId: "agent.context",
        schemaVersion: 5,
        requestId: "request-1",
        input: {},
      })
      .expect(403)
      .expect(({ body }) => expect(body.error.code).toBe("csrf_token_invalid"));

    value.drain.beginDrain();
    await request(value.app)
      .get("/api/agent-tools")
      .set("Host", "127.0.0.1:4783")
      .set(SEDES_AGENT_TOOL_SOURCE_CAPABILITY_HEADER, sourceCapability)
      .expect(503)
      .expect(({ body }) =>
        expect(body.error.code).toBe("application_draining"),
      );
  });

  it("saves, stashes and restores full-limit escaped composer text with a bounded draft-only JSON envelope", async () => {
    const current = await fixture();
    try {
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "Large composer" },
        })
        .expect(201);
      const created = await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" }, title: "Large composer",
        }).expect(201);
      const threadId = created.body.threadId as string;
      const value = { text: "\u0001".repeat(MAXIMUM_THREAD_INPUT_BYTES), contextExcerpts: [],
        attachmentIds: [], taskReferenceIds: [], expectedRevision: 0,
      };
      const save = (body: typeof value) => current.mutate(request(current.app).put(`/api/threads/${threadId}/draft`)).send(body);
      expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(MAXIMUM_DRAFT_REQUEST_BYTES,
      );
      const saved = await save(value).expect(200);
      expect(saved.body).toMatchObject({ text: value.text, revision: 1 });
      await save({ ...value, text: value.text + "x", expectedRevision: 1,
      }).expect(400);
      const oversizedEnvelope = { ...value, text: "\u0001".repeat(Math.ceil(MAXIMUM_DRAFT_REQUEST_BYTES / 6) + 1), expectedRevision: 1,
      };
      expect(Buffer.byteLength(JSON.stringify(oversizedEnvelope)),
      ).toBeGreaterThan(MAXIMUM_DRAFT_REQUEST_BYTES);
      await save(oversizedEnvelope).expect(413);
      await current.mutate(request(current.app).post(`/api/threads/${threadId}/operations`),
        ).send(value).expect(413);
      const stashed = await current.mutate(request(current.app).post(`/api/threads/${threadId}/stashes`))
        .send({ expectedDraftRevision: 1, mutationId: randomUUID() }).expect(201);
      expect(stashed.body).toMatchObject({ draft: { text: "", revision: 2 }, stashes: [{ text: value.text }],
      });
      const restored = await current.mutate(request(current.app).post(`/api/threads/${threadId}/stashes/${stashed.body.stashes[0].id}/restore`,
          ),
        )
        .send({ expectedDraftRevision: 2, mutationId: randomUUID() }).expect(200);
      expect(restored.body).toMatchObject({ draft: { text: value.text, revision: 3 }, stashes: [],
      });
    } finally { current.close(); }
  });

  it("reads only exact scoped abandonment evidence without provider hydration", async () => {
    const current = await fixture({ runtimeAcquireError: new Error("Abandonment lookup must not acquire a provider.") });
    try {
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" } }).expect(201);
      const create = async () => (await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id }, executionWorkspace: { kind: "direct" }, title: "Abandonment lookup" }).expect(201)).body.threadId as string;
      const threadId = await create();
      const otherThreadId = await create();
      current.bindThread(threadId);
      current.questions.observe(current.owner, threadId, "lookup-question", {
        questions: [{ title: "Continue?", options: ["Yes", "No"] }],
      });
      const question = current.questions.list(current.owner, threadId).requests[0]!;
      const reply = await current.questions.respond(current.owner, threadId, question.id, {
        revision: question.revision, answers: [{ questionIndex: 0, answer: "Yes" }],
      });
      const questionOperationId = `question:${question.id}:${question.revision}`;
      expect(reply.deliveryOperationId).toBe(questionOperationId);
      const resets = new ThreadForceResetRepository(current.database);
      resets.forceReset(current.owner, threadId, {
        expectedBlockerFingerprint: resets.impact(current.owner, threadId).blockerFingerprint,
        mutationId: randomUUID(), now: Date.now(),
      });
      const ids = { abandoned: randomUUID(), accepted: randomUUID(), pending: randomUUID(), foreign: randomUUID(), missing: randomUUID() };
      const insert = current.database.prepare(`INSERT INTO mutation_receipts(
        tenant_id, principal_id, thread_id, mutation_id, operation_kind, request_fingerprint, result_code, result_json, replayable, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 0, 100)`);
      for (const [operationId, state, ownerThread] of [
        [ids.abandoned, "abandoned", threadId], [ids.accepted, "accepted", threadId],
        [ids.pending, "pending_materialization", threadId], [ids.foreign, "abandoned", otherThreadId],
      ]) insert.run(current.owner.tenantId, current.owner.principalId, ownerThread!, operationId!, "conversation_steer", "a".repeat(64), state!);
      const nonInputIds = ["conversation_interrupt", "conversation_rename", "conversation_settings", "conversation_interaction_response"].map(kind => {
        const operationId = randomUUID();
        insert.run(current.owner.tenantId, current.owner.principalId, threadId, operationId, kind, "a".repeat(64), "abandoned");
        // Native cleanup keeps its generic operation-abandonment contract.
        expect(new ConversationOperationRepository(current.database).isOperationAbandoned(current.owner, threadId, operationId)).toBe(true);
        return operationId;
      });
      const path = `/api/threads/${threadId}/abandoned-input-operations`;
      const body = { operationIds: [ids.abandoned, questionOperationId, `question:${question.id}:${question.revision + 1}`,
        ids.accepted, ids.pending, ids.foreign, ids.missing, ...nonInputIds] };
      await current.withHost(request(current.app).post(path)).send(body).expect(403);
      const response = await current.mutate(request(current.app).post(path)).send(body).expect(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).toEqual({ threadId, abandonedOperationIds: [ids.abandoned, questionOperationId] });
      await current.mutate(request(current.app).post(path)).set("X-Test-Foreign-Principal", "yes").send(body).expect(404);
      await current.mutate(request(current.app).post(`/api/threads/${randomUUID()}/abandoned-input-operations`)).send(body).expect(404);
      for (const invalid of [{ operationIds: [] }, { operationIds: [""] }, { operationIds: ["x".repeat(161)] },
        { operationIds: [ids.missing, ids.missing] }, { operationIds: Array.from({ length: 101 }, () => randomUUID()) }, { ...body, tenantId: current.owner.tenantId }]) {
        await current.mutate(request(current.app).post(path)).send(invalid).expect(400);
      }
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
    } finally { current.close(); }
  });

  it.each(["cancel", "restore", "dismiss", "retry"] as const)("reads explicit queue withdrawal performed by another client: %s", async action => {
    const current = await fixture({ runtimeAcquireError: new Error("Withdrawal lookup must not acquire a provider.") });
    try {
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" } }).expect(201);
      const create = async () => (await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" }, title: "Withdrawal lookup" }).expect(201)).body.threadId as string;
      const threadId = await create();
      const otherThreadId = await create();
      current.bindThread(threadId);
      const queue = new QueuedInputRepository(current.database);
      const revision = () => current.repository.getThread(current.owner, threadId).thread.revision;
      const enqueue = (text: string) => queue.enqueue(current.owner, threadId, {
        mutationId: randomUUID(), text, contextExcerpts: [], taskReferences: [], attachmentIds: [],
        source: { kind: "direct_input", resolvedDeliveryMode: "queue", expectedThreadRevision: revision() }, now: Date.now(),
      }).item;
      const accepted = enqueue("Already accepted input");
      expect(queue.claimHead(current.owner, threadId, "accepted-input-anchor", Date.now())?.id).toBe(accepted.id);
      queue.markAccepted(current.owner, threadId, accepted.id, { expectedState: "dispatching", acceptedAt: Date.now() });
      const withdrawn = enqueue("Input withdrawn in another browser");
      const withdrawalMutationId = randomUUID();
      const ids = [withdrawn.mutationId, accepted.mutationId, withdrawalMutationId, randomUUID()];
      const lookup = async (targetThreadId = threadId) => (await current.mutate(request(current.app)
        .post(`/api/threads/${targetThreadId}/abandoned-input-operations`)).send({ operationIds: ids }).expect(200)).body;
      // Queue ownership, acceptance, and absence are not withdrawal evidence.
      expect(await lookup()).toEqual({ threadId, abandonedOperationIds: [] });
      if (action === "dismiss" || action === "retry") {
        expect(queue.claimHead(current.owner, threadId, "failed-input-anchor", Date.now())?.id).toBe(withdrawn.id);
        queue.handleCleanFailure(current.owner, threadId, withdrawn.id, {
          expectedState: "dispatching", retryable: false, diagnostic: "Provider failure alone is not withdrawal.", now: Date.now(),
          retryPolicy: { maximumRetries: 1, baseDelayMilliseconds: 100, maximumDelayMilliseconds: 1_000 },
        });
        expect(await lookup()).toEqual({ threadId, abandonedOperationIds: [] });
      }
      // A separate repository represents an action made by another client;
      // the observer only receives a later read, with no intermediate queue row.
      const otherClient = new QueuedInputRepository(current.database);
      if (action === "cancel") otherClient.cancelIdempotently(current.owner, threadId, withdrawn.id, {
        mutationId: withdrawalMutationId, expectedThreadRevision: revision(), now: Date.now(),
      });
      else if (action === "restore") otherClient.restoreIdempotently(current.owner, threadId, withdrawn.id, {
        mutationId: withdrawalMutationId, expectedThreadRevision: revision(),
        expectedDraftRevision: new ConversationDraftRepository(current.database).get(current.owner, threadId).revision, now: Date.now(),
      });
      else if (action === "dismiss") otherClient.acknowledgeFailure(current.owner, threadId, withdrawn.id, Date.now());
      else otherClient.retryFailed(current.owner, threadId, withdrawn.id, { mutationId: withdrawalMutationId, now: Date.now() });
      expect(await lookup()).toEqual({ threadId, abandonedOperationIds: [withdrawn.mutationId] });
      expect(await lookup(otherThreadId)).toEqual({ threadId: otherThreadId, abandonedOperationIds: [] });
      await current.mutate(request(current.app).post(`/api/threads/${threadId}/abandoned-input-operations`))
        .set("X-Test-Foreign-Principal", "yes").send({ operationIds: ids }).expect(404);
      const operations = new ConversationOperationRepository(current.database);
      expect(operations.listAbandonedOperations({ ...current.owner, tenantId: "foreign" }, threadId, ids)).toEqual([]);
      // Presentation withdrawal does not authorize native operation cleanup.
      expect(operations.isOperationAbandoned(current.owner, threadId, withdrawn.mutationId)).toBe(false);
      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
    } finally { current.close(); }
  });

  it("admits direct input with its own body limit, CSRF, and principal-wide receipts", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const createThread = async (title: string) => (await current
        .mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" }, title,
            })
        .expect(201)).body.threadId as string;
      const threadId = await createThread("Direct input");
      const otherThreadId = await createThread("Other direct input");
      const unboundThreadId = await createThread("Unbound direct input");
      current.bindThread(threadId);
      current.bindThread(otherThreadId);
      const registration = { platform: "android", capabilities: { navigate: true, openUrl: true, voice: true, voiceSettings: true },
        state: { runtime: { foreground: true, voiceReady: false, interactionActive: false,
          }, settings: null,
        },
      };
      const register = async () => (await current.mutate(request(current.app).post("/api/client-registration")).send(registration).expect(200)).body;
      const client = await register();
      const input = (text = "Spoken input",
      ): Omit<DirectInputRequest, "origin"> => ({
        mutationId: randomUUID(), text, runningPolicy: { mode: "queue" },
      });
      const post = (target: string, body: Omit<DirectInputRequest, "origin">) =>
        current.mutate(request(current.app).post(`/api/threads/${target}/inputs`)).set("X-Sedes-Client", client.connectionToken).send(body);
      const receipt = (mutationId: string, foreign = false) => {
        const read = current.withHost(request(current.app).get(`/api/input-receipts/${mutationId}`),
        );
        return foreign ? read.set("X-Test-Foreign-Principal", "yes") : read;
      };

      const unprotected = input();
      const unregistered = input();
      await current.mutate(request(current.app).post(`/api/threads/${threadId}/inputs`)).send(unregistered)
        .expect(409).expect(({ body }) => expect(body.error).toMatchObject({ code: "client_registration_required", retryable: true,
          }),
        );
      expect((await receipt(unregistered.mutationId).expect(200)).body).toEqual({ status: "notObserved" },
      );
      await current
        .withHost(request(current.app).post(`/api/threads/${threadId}/inputs`))
        .send(unprotected)
        .expect(403)
        .expect(({ body }) => expect(body.error.code).toBe("csrf_token_invalid"),
        );
      const missing = await receipt(unprotected.mutationId).expect(200);
      expect(missing.headers["cache-control"]).toBe("no-store");
      expect(missing.body).toEqual({ status: "notObserved" });

      const first = input();
      const admitted = await post(threadId, first).expect(200);
      expect(admitted.headers["cache-control"]).toBe("no-store");
      expect(admitted.body).toEqual({
        mutationId: first.mutationId, threadId, operationId: first.mutationId, admittedMode: "queue",
        currentMode: "queue", status: "queued", queuedInputId: expect.any(String),
      });
      expect((await post(threadId, first).expect(200)).body).toEqual(admitted.body,
      );
      for (const [target, changed] of [
        [threadId, { ...first, text: "Different spoken input" }],
        [otherThreadId, first],
      ] as const) {
        await post(target, changed)
          .expect(409)
          .expect(({ body }) => expect(body.error.code).toBe("conflict"));
      }
      const otherClient = await register();
      await current.mutate(request(current.app).post(`/api/threads/${threadId}/inputs`))
        .set("X-Sedes-Client", otherClient.connectionToken).send(first).expect(409);
      await current.mutate(request(current.app).post(`/api/threads/${threadId}/inputs`))
        .set("X-Sedes-Client", client.connectionToken).send({ ...input(), origin: { clientId: otherClient.clientId } }).expect(400);
      await current.mutate(request(current.app).post(`/api/threads/${threadId}/inputs`)).send(input())
        .expect(409).expect(({ body }) => expect(body.error.code).toBe("client_registration_required"),
        );
      const found = await receipt(first.mutationId).expect(200);
      expect(found.headers["cache-control"]).toBe("no-store");
      expect(found.body).toEqual({ status: "found", receipt: admitted.body });
      await receipt(first.mutationId, true).expect(200, { status: "notObserved",
      });
      await receipt("not-a-mutation-id").expect(400);

      // Worst-case JSON escaping still admits every byte of a 256 KiB recording.
      const escaped = input("\u0001".repeat(MAXIMUM_THREAD_INPUT_BYTES));
      expect(Buffer.byteLength(JSON.stringify(escaped))).toBeGreaterThan(256 * 1024,
      );
      expect(Buffer.byteLength(JSON.stringify(escaped))).toBeLessThan(MAX_DIRECT_INPUT_REQUEST_BYTES,
      );
      expect((await post(threadId, escaped).expect(200)).body).toMatchObject({ mutationId: escaped.mutationId, status: "queued",
      });
      const overParser = input("\u0001".repeat(350_000));
      expect(Buffer.byteLength(JSON.stringify(overParser))).toBeGreaterThan(MAX_DIRECT_INPUT_REQUEST_BYTES,
      );
      await post(threadId, overParser)
        .expect(413)
        .expect(({ body }) => expect(body.error.code).toBe("bad_request"));
      const atTextLimit = input("é".repeat(MAXIMUM_THREAD_INPUT_BYTES / 2));
      expect(Buffer.byteLength(atTextLimit.text)).toBe(MAXIMUM_THREAD_INPUT_BYTES,
      );
      await post(threadId, atTextLimit).expect(200);
      const overText = input(atTextLimit.text + "e");
      await post(threadId, overText)
        .expect(400)
        .expect(({ body }) => expect(body.error.code).toBe("bad_request"));
      for (const rejected of [overParser, overText]) {
        await receipt(rejected.mutationId).expect(200, { status: "notObserved",
        });
      }

      const context = await current
        .withHost(request(current.app).get(`/api/threads/${threadId}/input-context`),
        )
        .expect(200);
      expect(context.headers["cache-control"]).toBe("no-store");
      expect(context.body).toEqual({
        threadId, threadTitle: "Direct input", activityToken: expect.any(String), userInputRevision: 3, authority: "unavailable", runState: null,
        progressMuted: false, progressParkRevision: 0,
        automaticListenEligible: false, manualListenStatus: "ready", steer: { availability: "unavailable" },
      });
      expect((await current
        .withHost(request(current.app).get(`/api/threads/${threadId}/input-context`,
              ),
            )
        .expect(200)).body.activityToken,
      ).toBe(context.body.activityToken);
      expect((await current
        .withHost(request(current.app).get(`/api/threads/${unboundThreadId}/input-context`,
              ),
            )
        .expect(200)).body,
      ).toMatchObject({ threadId: unboundThreadId, threadTitle: "Unbound direct input", userInputRevision: 0, authority: "unbound", automaticListenEligible: false,
      });
      const renameTime = Date.now();
      current.repository.markDiscoveredAvailable(current.owner, threadId, {
        title: "Renamed direct input", updatedAt: renameTime, now: renameTime,
      });
      expect((await current
        .withHost(request(current.app).get(`/api/threads/${threadId}/input-context`,
              ),
            )
        .expect(200)).body,
      ).toEqual({ ...context.body, threadTitle: "Renamed direct input" });
      await current
        .withHost(request(current.app).get(`/api/threads/${threadId}/input-context`),
        )
        .set("X-Test-Foreign-Principal", "yes")
        .expect(404);
    } finally {
      current.close();
    }
  });

  it("reads full scoped 256 KiB queued input, including not-sent failure, without attaching a runtime", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const threadId = (await current
        .mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" }, title: "Queued input read",
          })
        .expect(201)).body.threadId as string;
      current.bindThread(threadId);
      const queue = new QueuedInputRepository(current.database);
      const originalDraft = current.repository.getDraft(current.owner, threadId,
      );
      const text = largeDirectInputText;
      const enqueue = () => queue.enqueue(current.owner, threadId, {
        mutationId: randomUUID(), text, contextExcerpts: [], attachmentIds: [], taskReferences: [],
        source: { kind: "direct_input", resolvedDeliveryMode: "submit",
          expectedThreadRevision: current.repository.getThread(current.owner, threadId,
            ).thread.revision,
          },
        now: Date.now(),
      }).item;
      const first = enqueue();
      const read = (id: string, targetThreadId = threadId) => current
        .withHost(request(current.app).get(`/api/threads/${targetThreadId}/queued-inputs/${id}`,
          ),
        );
      const totalChanges = () => current.database.prepare("SELECT total_changes() AS count").get();
      const beforeRead = totalChanges();
      const pending = await read(first.id).expect(200).expect("Cache-Control", "no-store");
      expect(pending.body).toEqual({
        threadId, threadRevision: current.repository.getThread(current.owner, threadId).thread.revision,
        queuedInputId: first.id, deliveryOperationId: first.mutationId,
        createdAt: new Date(first.createdAt).toISOString(), state: "pending",
        resolvedDeliveryMode: "submit", origin: "user", content: [{ kind: "text", text: { text } }],
      });
      expect(totalChanges()).toEqual(beforeRead);
      expect(current.runtimeEstablishmentCaptures).toHaveLength(0);
      expect(current.runtimeReplacementCaptures).toHaveLength(0);
      expect(current.operationCalls).toHaveLength(0);
      expect(current.repository.getDraft(current.owner, threadId)).toEqual(originalDraft,
      );
      await read(first.id).set("X-Test-Foreign-Principal", "yes").expect(404);
      await read(first.id, randomUUID()).expect(404);
      await read("missing").expect(404);
      await read(first.id, "not-a-thread").expect(400);

      queue.claimHead(current.owner, threadId, "private-retry-anchor", Date.now(),
      );
      const sending = await read(first.id).expect(200);
      expect(sending.body).toMatchObject({ state: "dispatching", deliveryOperationId: first.mutationId,
      });
      expect(sending.body.threadRevision).toBeGreaterThan(pending.body.threadRevision,
      );
      expect(JSON.stringify(sending.body)).not.toContain("private-retry-anchor",
      );
      queue.markAccepted(current.owner, threadId, first.id, {
        expectedState: "dispatching", acceptedAt: Date.now(), backendCorrelation: first.mutationId,
      });
      const accepted = await read(first.id).expect(200);
      expect(accepted.body).toMatchObject({ state: "accepted", deliveryOperationId: first.mutationId, content: pending.body.content,
      });
      expect(accepted.body.threadRevision).toBeGreaterThan(sending.body.threadRevision,
      );

      const cancelled = enqueue();
      queue.cancelIdempotently(current.owner, threadId, cancelled.id, {
        mutationId: randomUUID(), now: Date.now(),
        expectedThreadRevision: current.repository.getThread(current.owner, threadId,
        ).thread.revision,
      });
      expect((await read(cancelled.id).expect(200)).body).toMatchObject({ state: "cancelled", deliveryOperationId: cancelled.mutationId,
      });

      const steered = enqueue();
      const steerOperationId = randomUUID();
      queue.reserveHeadForSteer(current.owner, threadId, steered.id, {
        steerOperationId, expectedThreadRevision: current.repository.getThread(current.owner, threadId,
        ).thread.revision,
        now: Date.now(),
      });
      expect((await read(steered.id).expect(200)).body.deliveryOperationId,
      ).toBe(steerOperationId);
      const acceptedAt = Date.now();
      new SubmissionCompletionRepository(current.database).recordAccepted(current.owner, threadId, {
        operationId: steerOperationId, backendCorrelation: steerOperationId, acceptedAt,
      },
      );
      queue.acceptSteered(current.owner, threadId, steered.id, {
        steerOperationId, expectedState: "dispatching", backendCorrelation: steerOperationId, acceptedAt,
      });
      expect((await read(steered.id).expect(200)).body).toMatchObject({ state: "accepted", deliveryOperationId: steerOperationId,
      });

      const failed = enqueue();
      queue.claimHead(current.owner, threadId, "private-failure-anchor", Date.now(),
      );
      queue.handleCleanFailure(current.owner, threadId, failed.id, {
        expectedState: "dispatching", retryable: false, failureReason: "not_sent",
        diagnostic: "No input reached the provider.", now: Date.now(),
        retryPolicy: { maximumRetries: 0, baseDelayMilliseconds: 100, maximumDelayMilliseconds: 100,
        },
      });
      const beforeFailedRead = totalChanges();
      expect((await read(failed.id).expect(200)).body).toMatchObject({ state: "failed",
        content: [{ kind: "text", text: { text } }],
      });
      expect(queue.get(current.owner, threadId, failed.id)).toMatchObject({ state: "failed", failureReason: "not_sent", text,
      });
      expect(totalChanges()).toEqual(beforeFailedRead);
      expect(current.runtimeEstablishmentCaptures).toHaveLength(0);
      expect(current.operationCalls).toHaveLength(0);

      // A stored provider correlation alone cannot become a browser operation identity.
      current.database.prepare("UPDATE queued_inputs SET backend_correlation = ? WHERE id = ?",
        )
        .run("private-native-correlation", steered.id);
      await read(steered.id).expect(500).expect(({ body }) => expect(body.error.code).toBe("internal_error"));
      expect(current.repository.getDraft(current.owner, threadId)).toEqual(originalDraft,
      );
    } finally { current.close(); }
  });

  it("reports unpresentable input receipts and contexts as server faults", async () => {
    const current = await fixture();
    const capture = vi.spyOn(ThreadActivityService.prototype, "capture");
    try {
      const mutationId = randomUUID();
      current.database.prepare(`INSERT INTO direct_input_receipts (tenant_id, owner_principal_id, mutation_id,
        application_thread_id, request_fingerprint, admitted_mode, creation_attempt_id, created_at)
        VALUES (?, ?, ?, 'not-a-thread-id', ?, 'submit', 'attempt', 1)`,
        )
        .run(current.owner.tenantId, current.owner.principalId, mutationId, "0".repeat(64),
        );
      await current
        .withHost(request(current.app).get(`/api/input-receipts/${mutationId}`))
        .expect(500)
        .expect(({ body }) => expect(body.error.code).toBe("internal_error"));
      capture.mockResolvedValue({ threadId: "not-a-thread-id" } as never);
      await current
        .withHost(request(current.app).get(`/api/threads/${randomUUID()}/input-context`,
          ),
        )
        .expect(500)
        .expect(({ body }) => expect(body.error.code).toBe("internal_error"));
    } finally {
      capture.mockRestore();
      current.close();
    }
  });

  it("admits bounded native voice streams per authenticated principal without control registration", async () => {
    const current = await fixture();
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
      const voiceStreamId = randomUUID();
      const route = `/api/application/events?voiceStreamId=${voiceStreamId}`;
      const subscribe = vi.spyOn(current.notifications, "subscribe");
      await readFirstSseEvent(server, route);
      expect(subscribe).toHaveBeenCalledWith(current.owner, expect.any(Function), expect.objectContaining({ voiceStreamId }),
      );
      await vi.waitFor(() => {
        const probes = [];
        try { for (let index = 0; index < 128; index++) probes.push(current.notifications.reserveVoiceStream(current.owner, randomUUID(),
              ),
            ); }
        finally { for (const probe of probes) probe.release(); }
      });
      for (const invalid of ["bad", `${voiceStreamId}&voiceStreamId=${randomUUID()}`,
      ]) {
        await current.withHost(request(current.app).get(`/api/application/events?voiceStreamId=${invalid}`,
            ),
          ).expect(400);
      }
      const reservations = Array.from({ length: 128 }, () => current.notifications.reserveVoiceStream(current.owner, randomUUID()),
      );
      try {
        await current.withHost(request(current.app).get(route)).expect(503)
          .expect(({ headers, body }) => { expect(headers["content-type"]).toContain("application/json"); expect(body.error.code).toBe("runtime_unavailable"); });
        reservations[0]!.release(); reservations[0]!.release();
        await readFirstSseEvent(server, route);
      } finally { for (const reservation of reservations) reservation.release(); }
    } finally {
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("updates early speech interest only for the authenticated, identified SSE reservation", async () => {
    const current = await fixture();
    const server = current.app.listen(0, "127.0.0.1");
    const abort = new AbortController();
    try {
      await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test_server_address_invalid");
      const id = randomUUID();
      const streamRoute = `/api/application/events?voiceStreamId=${id}&earlyReply=off&earlyRevision=3`;
      const response = await fetch(`http://127.0.0.1:${address.port}${streamRoute}`, {
        headers: {Host: "127.0.0.1:4783"}, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let frames = "";
      let handshake: RegExpExecArray | null;
      while (!(handshake = /event: voice_early_session\ndata: (.+)\n\n/u.exec(frames))) {
        const {done, value} = await reader.read();
        if (done) throw new Error("early session handshake missing");
        frames += decoder.decode(value, {stream: true});
      }
      const {token, voiceStreamId, revision} = JSON.parse(handshake[1]!);
      expect(voiceStreamId).toBe(id);
      expect(revision).toBe(3);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(frames.indexOf("event: notification_policy")).toBeLessThan(handshake.index);
      await current.withHost(request(current.app).get(streamRoute)).expect(409);
      await current.withHost(request(current.app).get("/api/application/events?earlyReply=on&earlyRevision=3")).expect(400);
      await current.withHost(request(current.app).get(`/api/application/events?voiceStreamId=${id}&earlyReply=on`)).expect(400);
      const putRoute = `/api/application/voice-streams/${id}/early-reply`;
      const on = {enabled: true, revision: 4, token};
      await current.withHost(request(current.app).put(putRoute)).send(on).expect(403);
      await current.mutate(request(current.app).put(putRoute)).set("X-Test-Foreign-Principal", "yes").send(on).expect(404);
      await current.mutate(request(current.app).put(putRoute)).send({...on, extra: 0}).expect(400);
      await current.mutate(request(current.app).put(putRoute)).send({...on, token: "x".repeat(43)}).expect(404);
      await current.mutate(request(current.app).put(putRoute)).send(on).expect(204);
      await current.mutate(request(current.app).put(putRoute)).send(on).expect(204);
      await current.mutate(request(current.app).put(putRoute)).send({...on, enabled: false}).expect(409);
      await current.mutate(request(current.app).put(putRoute)).send({...on, revision: 2}).expect(409);
      abort.abort();
      await reader.cancel().catch(() => {});
      await vi.waitFor(async () => {
        await current.mutate(request(current.app).put(putRoute)).send(on).expect(404);
      });
    } finally {
      abort.abort();
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("releases a native stream reservation when application stream setup fails", async () => {
    const current = await fixture();
    try {
      vi.spyOn(current.applicationSnapshots, "hub").mockImplementationOnce(() => { throw new Error("setup failed"); },
      );
      await current.withHost(request(current.app).get(`/api/application/events?voiceStreamId=${randomUUID()}`,
          ),
        ).expect(500);
      const reservations = Array.from({ length: 128 }, () => current.notifications.reserveVoiceStream(current.owner, randomUUID()),
      );
      for (const reservation of reservations) reservation.release();
    } finally { current.close(); }
  });

  it("keeps a native notification stream delivering while its control registration is replaced", async () => {
    const current = await fixture();
    const server = current.app.listen(0, "127.0.0.1");
    const abort = new AbortController();
    try {
      await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
      const { revision, silenced: _silenced, ...settings } = current.notifications.read(current.owner);
      current.notifications.update(current.owner, { ...settings, enabled: true, expectedRevision: revision,
        delivery: { ...settings.delivery, "turn.completed": { script: false, sendToThread: false, sendToThreadMainOnly: false, voice: "speak" },
        },
      });
      const input = { platform: "android", capabilities: { navigate: true, openUrl: true, voice: true, voiceSettings: true },
        state: { runtime: { foreground: false, voiceReady: true, interactionActive: false,
          }, settings: null,
        },
      };
      const native = (await current.mutate(request(current.app).post("/api/client-registration")).send(input).expect(200)).body;
      const voiceStreamId = randomUUID();
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test_server_address_invalid");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/application/events?voiceStreamId=${voiceStreamId}`, {
        headers: { Host: "127.0.0.1:4783" }, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
      },
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      while (!received.includes("event: notification_policy\n")) received += decoder.decode((await reader.read()).value, { stream: true,
        });
      const watermark = current.notifications.captureSubscriberWatermark();
      await current.mutate(request(current.app).post("/api/client-registration")).send({ ...input, resumeToken: native.resumeToken }).expect(200);
      const publication = await current.notifications.emit(current.owner, { event: "turn.completed", occurredAt: new Date().toISOString(),
        title: "Done", message: "Done", thread: { id: randomUUID(), title: "Example" }, turn: { id: "turn", outcome: "completed" },
        },
        "after-control-replacement", "live", undefined, undefined, watermark, { userInputRevision: 0, superseded: false },
      );
      expect(publication?.voiceStreamIds).toEqual([voiceStreamId]);
      while (!received.includes("event: notification\n")) received += decoder.decode((await reader.read()).value, { stream: true,
        });
      expect(received).toContain(publication!.sourceEventId);
      abort.abort(); await reader.cancel().catch(() => undefined);
    } finally {
      abort.abort();
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("opens the authenticated application stream with its principal's notification policy and no replay id", async () => {
    const current = await fixture();
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const route = "/api/application/notifications";
      const { silenced: _silenced, revision, ...settings } = (await current
        .withHost(request(current.app).get(route))
        .expect(200)).body;
      await current
        .mutate(request(current.app).put(route))
        .send({ ...settings, enabled: true, expectedRevision: revision })
        .expect(200);
      const isPolicy = (frame: string) => frame.startsWith("event: notification_policy\n");
      const frames = await readSseFramesUntil(server, "/api/application/events", isPolicy,
      );
      const policy = frames.find(isPolicy)!;
      // Unlike the replayable inventory lane, policy is transient and carries no cursor.
      expect(policy).not.toMatch(/^id:/mu);
      expect(frames.find((frame) => /^event: application$/mu.test(frame)),
      ).toMatch(/^id: /mu);
      expect(JSON.parse(/^data: (.+)$/mu.exec(policy)![1]!)).toMatchObject({
        settings: { enabled: true, revision: 1 }, generation: expect.any(Number),
      });
    } finally {
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("preflights and archives a family through the normalized inventory route", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Archive family root",
        })
        .expect(201);
      created.body.id = created.body.threadId;

      const impact = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.id}/inventory/archive-impact`,
          ),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body).toEqual({
            descendantCount: 0,
            pendingQuestions: { root: 0, descendants: 0 },
            stashedPrompts: { root: 0, descendants: 0 },
            openTasks: {
              familySnapshot: expect.stringMatching(/^[a-f0-9]{64}$/),
              root: { snapshot: expect.stringMatching(/^[a-f0-9]{64}$/), items: [], total: 0, omitted: 0,
              },
              descendants: { snapshot: expect.stringMatching(/^[a-f0-9]{64}$/), items: [], total: 0, omitted: 0,
              },
            },
            executionWorkspace: { kind: "direct" },
            archiveOnly: { available: true },
            archiveAll: { available: true },
          });
        });
      await current
        .withHost(
          request(current.app)
            .get(`/api/threads/${created.body.id}/inventory/archive-impact`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .expect(404);
      await current
        .mutate(
          request(current.app)
            .patch(`/api/threads/${created.body.id}/inventory`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({
          action: "archive_family",
          expectedPendingQuestionCount: 0,
          expectedOpenTaskSnapshot: impact.body.openTasks.familySnapshot,
          expectedRevision: 0,
          expectedStashedPromptCount: 0,
          executionWorkspaceDisposition: { kind: "keep" },
          mutationId: randomUUID(),
        })
        .expect(404);
      expect(
        current.repository.getInventory(current.owner, created.body.id)
          .inventoryState,
      ).toBe("active");
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "archive_family",
          expectedPendingQuestionCount: 0,
          expectedOpenTaskSnapshot: impact.body.openTasks.familySnapshot,
          expectedRevision: 0,
          expectedStashedPromptCount: 0,
          executionWorkspaceDisposition: { kind: "keep" },
          mutationId: randomUUID(),
        })
        .expect(200)
        .expect(({ body }) => {
          expect(body.archivedThreadIds).toEqual([created.body.id]);
        });
      expect(
        current.repository.getInventory(current.owner, created.body.id),
      ).toMatchObject({ inventoryState: "archived", inventoryRevision: 1 });
    } finally {
      current.close();
    }
  });

  it("settles and reopens a thread through the revision-checked inventory route", async () => {
    const current = await fixture();
    try {
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" } })
        .expect(201);
      const thread = await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" }, title: "Merge completed" })
        .expect(201);
      const threadId = thread.body.threadId;
      const patch = () => current.mutate(request(current.app).patch(`/api/threads/${threadId}/inventory`));
      const settle = { action: "settle", expectedRevision: 0, mutationId: randomUUID() };
      await patch().set("X-Test-Foreign-Principal", "yes").send(settle).expect(404);
      await patch().send(settle).expect(204);
      await patch().send(settle).expect(204);
      expect(current.repository.getInventory(current.owner, threadId)).toMatchObject({ inventoryState: "settled", inventoryRevision: 1 });
      await patch().send({ action: "unsettle", expectedRevision: 0, mutationId: randomUUID() }).expect(409);
      await patch().send({ action: "unsettle", expectedRevision: 1, mutationId: randomUUID() }).expect(204);
      expect(current.repository.getInventory(current.owner, threadId)).toMatchObject({ inventoryState: "active", inventoryRevision: 2 });
    } finally {
      current.close();
    }
  });

  it("previews and applies park, settle and unsettle to an explicit visible stack", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const threadIds: string[] = [];
      for (const title of ["Bulk first", "Bulk second"]) {
        const created = await current
          .mutate(request(current.app).post("/api/threads"))
          .send({
            workspaceId: workspace.body.id,
            configuration: { kind: "custom", targetId: current.profile.id },
            executionWorkspace: { kind: "direct" },
            title,
          })
          .expect(201);
        threadIds.push(created.body.threadId);
      }

      const impact = await current
        .mutate(request(current.app).post("/api/thread-inventory/bulk-impact"))
        .send({ action: "park", threadIds })
        .expect(200);
      const targets = threadIds.map((threadId) => ({ threadId, expectedRevision: 0 }));
      expect(impact.body).toMatchObject({
        action: "park",
        targets: targets.map((target) => ({ ...target, inventoryState: "active" })),
        targetCount: 2,
        affectedCount: 2,
        unchangedCount: 0,
        blockers: { items: [], total: 0, omitted: 0 },
        openTasks: { items: [], total: 0, omitted: 0 },
        stashedPromptCount: 0,
        pendingQuestionCount: 0,
        available: true,
      });

      await current
        .mutate(
          request(current.app)
            .post("/api/thread-inventory/bulk")
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({
          action: "park",
          targets,
          expectedStashedPromptCount: 0,
          mutationId: randomUUID(),
        })
        .expect(404);
      expect(
        threadIds.map(
          (threadId) =>
            current.repository.getInventory(current.owner, threadId)
              .inventoryState,
        ),
      ).toEqual(["active", "active"]);

      await current
        .mutate(request(current.app).post("/api/thread-inventory/bulk"))
        .send({
          action: "park",
          targets,
          expectedStashedPromptCount: 0,
          mutationId: randomUUID(),
        })
        .expect(200)
        .expect(({ body }) => expect(body.changedThreadIds).toEqual(threadIds));
      for (const threadId of threadIds) {
        expect(
          current.repository.getInventory(current.owner, threadId),
        ).toMatchObject({ inventoryState: "parked", inventoryRevision: 1 });
      }

      await current
        .mutate(request(current.app).post("/api/thread-inventory/bulk-impact"))
        .send({ action: "park", threadIds })
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            affectedCount: 0,
            unchangedCount: 2,
            available: false,
          });
        });

      // A separate manual decision leaves only the first thread eligible for bulk Settle.
      await current.mutate(request(current.app).patch(`/api/threads/${threadIds[1]}/inventory`))
        .send({ action: "settle", expectedRevision: 1, mutationId: randomUUID() }).expect(204);
      for (const action of ["settle", "unsettle"] as const) {
        const result = await current.mutate(request(current.app).post("/api/thread-inventory/bulk-impact"))
          .send({ action, threadIds }).expect(200);
        const preview = bulkInventoryImpactSchema.parse(result.body);
        const settling = action === "settle";
        expect(preview.targets.map(target => target.inventoryState)).toEqual(
          settling ? ["parked", "settled"] : ["settled", "settled"],
        );
        expect(preview.affectedCount).toBe(settling ? 1 : 2);
        const mutation = {
          action, mutationId: randomUUID(),
          targets: preview.targets.map(({ threadId, expectedRevision }) => ({ threadId, expectedRevision })),
        };
        await current.mutate(request(current.app).post("/api/thread-inventory/bulk"))
          .send(mutation).expect(200)
          .expect(({ body }) => expect(body.changedThreadIds).toEqual(settling ? [threadIds[0]] : threadIds));
      }
      expect(threadIds.map(id => current.repository.getInventory(current.owner, id).inventoryState))
        .toEqual(["active", "active"]);
    } finally {
      current.close();
    }
  });

  it("pins an archived principal-owned thread through the normalized route", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Pin route target",
        })
        .expect(201);
      const threadId = created.body.threadId;
      await current
        .mutate(request(current.app).patch(`/api/threads/${threadId}/pin`))
        .send({
          pinned: true,
          expectedRevision: 0,
          mutationId: randomUUID(),
          unexpected: true,
        })
        .expect(400);
      await current
        .mutate(request(current.app).patch(`/api/threads/${threadId}/pin`))
        .send({ expectedRevision: 0, mutationId: randomUUID() })
        .expect(400);
      const impact = await current.withHost(request(current.app)
        .get(`/api/threads/${threadId}/inventory/archive-impact`)).expect(200);
      await current
        .mutate(
          request(current.app).patch(`/api/threads/${threadId}/inventory`),
        )
        .send({
          action: "archive",
          expectedRevision: 0,
          expectedPendingQuestionCount: 0,
          expectedOpenTaskSnapshot: impact.body.openTasks.root.snapshot,
          expectedStashedPromptCount: 0,
          executionWorkspaceDisposition: { kind: "keep" },
          mutationId: randomUUID(),
        })
        .expect(200, { archivedThreadIds: [threadId] });

      const mutationId = randomUUID();
      await current
        .mutate(
          request(current.app)
            .patch(`/api/threads/${threadId}/pin`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({ pinned: true, expectedRevision: 0, mutationId })
        .expect(404);
      await current
        .mutate(request(current.app).patch(`/api/threads/${threadId}/pin`))
        .send({ pinned: true, expectedRevision: 0, mutationId })
        .expect(204);
      expect(
        current.repository.getInventory(current.owner, threadId),
      ).toMatchObject({
        inventoryState: "archived",
        inventoryRevision: 1,
        pinned: 1,
        pinRevision: 1,
      });
      await current
        .mutate(request(current.app).patch(`/api/threads/${threadId}/pin`))
        .send({ pinned: true, expectedRevision: 0, mutationId })
        .expect(204);
      await current
        .mutate(request(current.app).patch(`/api/threads/${threadId}/pin`))
        .send({
          pinned: false,
          expectedRevision: 0,
          mutationId: randomUUID(),
        })
        .expect(409)
        .expect(({ body }) =>
          expect(body.error.code).toBe("pin_revision_conflict"),
        );
    } finally {
      current.close();
    }
  });

  it("updates and publishes a principal-owned reply view without changing notification settings", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Reply view route target",
        })
        .expect(201);
      const threadId = created.body.threadId as string;
      const path = `/api/threads/${threadId}/reply-view-preference`;
      const save = () => current.mutate(request(current.app).patch(path));
      const initialNotifications = await current
        .withHost(request(current.app).get("/api/application/notifications"))
        .expect(200);
      expect(current.repository.getReplyViewPreference(current.owner, threadId)).toEqual({ view: "default", revision: 0 });
      current.threadSnapshotPublications.mockClear();

      await save().send({ view: "invalid", expectedRevision: 0 }).expect(400);
      await save().send({ view: "summary", expectedRevision: 0, principalId: current.owner.principalId }).expect(400);
      await save().set("X-Test-Foreign-Principal", "yes").send({ view: "summary", expectedRevision: 0 }).expect(404);
      expect(current.threadSnapshotPublications).not.toHaveBeenCalled();

      await save().send({ view: "summary", expectedRevision: 0 }).expect(200, { view: "summary", revision: 1 });
      await save().send({ view: "summary", expectedRevision: 0 }).expect(200, { view: "summary", revision: 1 });
      await save().send({ view: "full", expectedRevision: 0 }).expect(409);
      expect(current.threadSnapshotPublications).toHaveBeenCalledWith(current.owner, threadId);
      await save().send({ view: "full", expectedRevision: 1 }).expect(200, { view: "full", revision: 2 });
      await save().send({ view: "default", expectedRevision: 2 }).expect(200, { view: "default", revision: 3 });
      expect(current.repository.getReplyViewPreference(current.owner, threadId)).toEqual({ view: "default", revision: 3 });
      await current
        .withHost(request(current.app).get("/api/application/notifications"))
        .expect(200, initialNotifications.body);
    } finally {
      current.close();
    }
  });

  it("reads principal-owned turn summaries and explicitly sets turn bookmarks", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Bookmark route target",
        })
        .expect(201);
      const threadId = created.body.threadId as string;
      const summaries = `/api/threads/${threadId}/turn-summaries`;
      const bodies = () => current.mutate(request(current.app).post(`${summaries}/bodies`));
      const wanted = { turnId: "turn-durable-one", revision: 1 };
      const readOne = { turns: [wanted] };
      await bodies().send(readOne).expect(200, { results: [{ status: "stale", ...wanted,
        current: { revision: 0, available: false, origin: null } }] });
      for (const turns of [[], [wanted, wanted], [{ ...wanted, revision: 0 }],
        Array.from({ length: 13 }, (_, i) => ({ turnId: String(i), revision: 1 }))]) {
        await bodies().send({ turns }).expect(400);
      }
      const upsert = current.database.prepare(`
        INSERT INTO turn_summaries(tenant_id,principal_id,thread_id,turn_id,source_digest,origin,revision,summary_text)
        VALUES(?,?,?,?,?,'manual',?,?)`);
      const seed = (turnId: string, revision: number, text: string | null) =>
        upsert.run(current.owner.tenantId, current.owner.principalId, threadId, turnId, "0".repeat(64), revision, text);
      seed("superseded", 3, "Different revision");
      seed("cleared", 4, null);
      const maxText = "\\".repeat(16_383);
      const batch = Array.from({ length: 12 }, (_, i) => ({ turnId: `large-${i}`, revision: i + 1 }));
      for (const turn of batch) seed(turn.turnId, turn.revision, maxText);
      await bodies().send({ turns: batch }).expect(200).expect(({ body, text }) => {
        expect(body.results).toEqual(batch.map(turn => ({ status: "found", ...turn, text: maxText })));
        expect(Buffer.byteLength(text)).toBeLessThan(512 * 1_024);
      });
      await bodies().send({ turns: [{ turnId: "superseded", revision: 1 }, batch[0], { turnId: "cleared", revision: 4 }] })
        .expect(200, { results: [
          { status: "stale", turnId: "superseded", revision: 1, current: { available: true, origin: "manual", revision: 3 } },
          { status: "found", ...batch[0], text: maxText },
          { status: "stale", turnId: "cleared", revision: 4, current: { available: false, origin: "manual", revision: 4 } },
        ] });
      await bodies().set("X-Test-Foreign-Principal", "yes").send(readOne).expect(404);
      await current.mutate(request(current.app).post(`${summaries}/query`)).send({ turnIds: [wanted.turnId] }).expect(404);
      await current.withHost(request(current.app).get(`${summaries}/${wanted.turnId}`)).expect(404);
      const mutationId = randomUUID();
      const body = {
        bookmarked: true,
        expectedRevision: 0,
        mutationId,
        userPreview: "Can I return to this prompt?",
        assistantPreview: "Yes, the enclosing turn is durable.",
        responseState: "responded",
      };
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${threadId}/bookmarks/turn-durable-one`,
          ),
        )
        .send({ ...body, unexpected: true })
        .expect(400);
      const bookmark = await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${threadId}/bookmarks/turn-durable-one`,
          ),
        )
        .send(body)
        .expect(200);
      expect(bookmark.body).toMatchObject({
        revision: 1,
        replayed: false,
        bookmark: {
          turnId: "turn-durable-one",
          userPreview: body.userPreview,
          assistantPreview: body.assistantPreview,
          responseState: "responded",
        },
      });
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${threadId}/bookmarks/turn-durable-one`,
          ),
        )
        .send(body)
        .expect(200)
        .expect(({ body: replay }) => expect(replay.replayed).toBe(true));
      await current
        .withHost(
          request(current.app).get(`/api/threads/${threadId}/bookmarks`),
        )
        .expect(200)
        .expect(({ body: list }) => {
          expect(list.revision).toBe(1);
          expect(list.bookmarks).toEqual([bookmark.body.bookmark]);
        });
      await current
        .mutate(
          request(current.app)
            .patch(`/api/threads/${threadId}/bookmarks/turn-durable-one`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .send({
          bookmarked: false,
          expectedRevision: 1,
          mutationId: randomUUID(),
        })
        .expect(404);
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${threadId}/bookmarks/turn-durable-one`,
          ),
        )
        .send({
          bookmarked: false,
          expectedRevision: 0,
          mutationId: randomUUID(),
        })
        .expect(409)
        .expect(({ body: conflict }) =>
          expect(conflict.error.code).toBe("bookmark_revision_conflict"),
        );
      current.database.prepare(`
        UPDATE thread_principal_state SET inventory_state='archived'
        WHERE tenant_id=? AND principal_id=? AND thread_id=?`).run(current.owner.tenantId, current.owner.principalId, threadId);
      await bodies().send({ turns: [batch[0]] }).expect(200, { results: [{ status: "found", ...batch[0], text: maxText }] });
    } finally {
      current.close();
    }
  });

  it("bookmarks a reply-only turn by its reply", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Reply-only bookmark target",
        })
        .expect(201);
      const threadId = created.body.threadId as string;
      const route = `/api/threads/${threadId}/bookmarks/turn-reply-only`;
      for (const responseState of ["responded", "no_response"]) {
        await current
          .mutate(request(current.app).patch(route))
          .send({
            bookmarked: true,
            expectedRevision: 0,
            mutationId: randomUUID(),
            userPreview: null,
            assistantPreview: null,
            responseState,
          })
          .expect(400)
          .expect(({ body }) => expect(body.error.code).toBe("bad_request"));
      }
      const bookmark = await current
        .mutate(request(current.app).patch(route))
        .send({
          bookmarked: true,
          expectedRevision: 0,
          mutationId: randomUUID(),
          userPreview: null,
          assistantPreview: "Continued after the background task finished.",
          responseState: "responded",
        })
        .expect(200);
      expect(bookmark.body).toEqual({
        revision: 1,
        replayed: false,
        bookmark: {
          turnId: "turn-reply-only",
          userPreview: null,
          assistantPreview: "Continued after the background task finished.",
          responseState: "responded",
          createdAt: expect.any(Number),
        },
      });
      await current
        .withHost(
          request(current.app).get(`/api/threads/${threadId}/bookmarks`),
        )
        .expect(200)
        .expect(({ body: list }) =>
          expect(list).toEqual({
            revision: 1,
            bookmarks: [bookmark.body.bookmark],
          }),
        );
    } finally {
      current.close();
    }
  });

  it("previews and commits a scoped user-authoritative force reset", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Force reset target",
        })
        .expect(201);
      created.body.id = created.body.threadId;
      current.bindThread(created.body.id);
      current.database
        .prepare(
          `INSERT INTO mutation_receipts(
             tenant_id, principal_id, thread_id, mutation_id, operation_kind,
             request_fingerprint, result_code, result_json, replayable,
             created_at
           ) VALUES (?, ?, ?, ?, 'conversation_interrupt', ?, 'uncertain',
             ?, 0, ?)`,
        )
        .run(
          current.owner.tenantId,
          current.owner.principalId,
          created.body.id,
          randomUUID(),
          "0".repeat(64),
          JSON.stringify({
            version: 1,
            applicationOperationId: randomUUID(),
            expectedActiveTurnId: "turn-1",
          }),
          Date.now(),
        );

      const loadedHub = await current.loadBoundHub(created.body.id);
      loadedHub.publish({
        type: "run_state",
        generation: loadedHub.projectionGeneration!,
        state: "running",
        activeTurnId: "stale-turn",
      });
      expect(loadedHub.snapshot).toMatchObject({
        runState: "running",
        activeTurnId: "stale-turn",
      });

      const impact = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.id}/force-reset-impact`,
          ),
        )
        .expect(200);
      expect(impact.body).toMatchObject({
        resettable: true,
        blockers: [
          { kind: "conversation_operation", count: 1 },
          { kind: "conversation_runtime", count: 1 },
        ],
        affectedThreads: [{ threadId: created.body.id, title: expect.any(String), runtime: expect.any(Object),
          },
        ],
      });
      expect(
        impact.body.warnings.map(({ code }: { code: string }) => code),
      ).toEqual(
        expect.arrayContaining([
          "provider_side_effects_may_remain",
          "provider_activity_may_reappear",
        ]),
      );
      await current
        .withHost(
          request(current.app)
            .get(`/api/threads/${created.body.id}/force-reset-impact`)
            .set("X-Test-Foreign-Principal", "yes"),
        )
        .expect(404);

      const mutationId = randomUUID();
      const reset = await current
        .mutate(
          request(current.app).post(
            `/api/threads/${created.body.id}/force-reset`,
          ),
        )
        .send({
          expectedBlockerFingerprint: impact.body.blockerFingerprint,
          mutationId,
        })
        .expect(200);
      expect(reset.body).toMatchObject({
        blockerFingerprint: impact.body.blockerFingerprint,
        resetBlockers: [
          { kind: "conversation_operation", count: 1 },
          { kind: "conversation_runtime", count: 1 },
        ],
        affectedThreadIds: [created.body.id],
      });
      expect(loadedHub.snapshot).toMatchObject({
        runState: "idle",
      });
      expect(loadedHub.snapshot?.activeTurnId).toBeUndefined();
      expect(current.runtimeReplacementCaptures).toHaveBeenCalledOnce();
      await current
        .mutate(
          request(current.app).post(
            `/api/threads/${created.body.id}/force-reset`,
          ),
        )
        .send({
          expectedBlockerFingerprint: impact.body.blockerFingerprint,
          mutationId,
        })
        .expect(200)
        .expect(reset.body);
      await current
        .mutate(
          request(current.app).post(
            `/api/threads/${created.body.id}/force-reset`,
          ),
        )
        .send({
          expectedBlockerFingerprint: impact.body.blockerFingerprint,
          mutationId: randomUUID(),
        })
        .expect(409)
        .expect(({ body }) => expect(body.error.code).toBe("conflict"));

      const runtimeOnlyImpact = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.id}/force-reset-impact`,
          ),
        )
        .expect(200);
      expect(runtimeOnlyImpact.body).toMatchObject({
        resettable: true,
        blockers: [{ kind: "conversation_runtime", count: 1 }],
      });
      await current
        .mutate(
          request(current.app).post(
            `/api/threads/${created.body.id}/force-reset`,
          ),
        )
        .send({
          expectedBlockerFingerprint: runtimeOnlyImpact.body.blockerFingerprint,
          mutationId: randomUUID(),
        })
        .expect(200)
        .expect(({ body }) =>
          expect(body.resetBlockers).toEqual([
            { kind: "conversation_runtime", count: 1 },
          ]),
        );
      expect(current.runtimeReplacementCaptures).toHaveBeenCalledTimes(2);

      await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.id}/inventory/archive-impact`,
          ),
        )
        .expect(200)
        .expect(({ body }) =>
          expect(body.archiveOnly).toEqual({ available: true }),
        );
    } finally {
      current.close();
    }
  });

  it("identifies the running build in the health response", async () => {
    const current = await fixture();
    try {
      await current
        .withHost(request(current.app).get("/api/health"))
        .expect(200)
        .expect({ status: "ok", version: SEDES_VERSION });
    } finally {
      current.close();
    }
  });

  it("reports drain health and rejects new work consistently", async () => {
    const current = await fixture();
    try {
      current.drain.beginDrain();
      await current
        .withHost(request(current.app).get("/api/health"))
        .expect(503)
        .expect({ status: "draining", version: SEDES_VERSION });
      await current
        .withHost(request(current.app).get("/api/application/session"))
        .expect(503)
        .expect({
          error: {
            code: "application_draining",
            message: "The application is shutting down.",
            retryable: true,
          },
        });
    } finally {
      current.close();
    }
  });

  it.each([
    ["Android", CAPACITOR_ANDROID_ORIGIN],
    ["Electron", CAPACITOR_ELECTRON_ORIGIN],
  ])(
    "serves session, preflight, and SSE to the opted-in %s origin",
    async (_platform, origin) => {
      const current = await fixture({ packagedClientOrigins: [origin] });
      let server: Server | undefined;
      try {
        const session = await current
          .withHost(request(current.app).get("/api/application/session"))
          .set("Origin", origin)
          .set("Sec-Fetch-Site", "cross-site")
          .expect(200);
        expect(session.headers["access-control-allow-origin"]).toBe(origin);
        expect(session.headers.vary).toContain("Origin");
        expect(session.body.clientProtocolVersion).toBe(
          SEDES_CLIENT_PROTOCOL_VERSION,
        );
        expect(session.body.providerPulseEnabled).toBe(true);

        const preflight = await current
          .withHost(request(current.app).options("/api/threads"))
          .set("Origin", origin)
          .set("Sec-Fetch-Site", "cross-site")
          .set("Access-Control-Request-Method", "POST")
          .set("Access-Control-Request-Headers", "content-type, x-csrf-token")
          .expect(204);
        expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
        expect(
          preflight.headers["access-control-allow-credentials"],
        ).toBeUndefined();

        server = await new Promise<Server>((resolve) => {
          const listening = current.app.listen(0, "127.0.0.1", () =>
            resolve(listening),
          );
        });
        const event = await readFirstSseEvent(
          server,
          "/api/application/events",
          {
            Origin: origin,
            "Sec-Fetch-Site": "cross-site",
          },
        );
        expect(event.event).toBe("application");
        expect(event.corsOrigin).toBe(origin);
      } finally {
        if (server) {
          await new Promise<void>((resolve, reject) =>
            server!.close((error) => (error ? reject(error) : resolve())),
          );
        }
        current.close();
      }
    },
  );

  it("exposes only normalized lineage identifiers and forwards fork, placement, and descendant requests", async () => {
    const current = await fixture();
    try {
      const sourceThreadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const sourceTurnId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const forkBody = {
        boundary: "selected_completed_turn" as const,
        sourceTurnId,
        expectedTurnRevision: 7,
        mutationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      };
      await current
        .mutate(
          request(current.app).post(`/api/threads/${sourceThreadId}/forks`),
        )
        .send({
          ...forkBody,
          backendConversationId: "provider-identity-must-not-cross-http",
        })
        .expect(400);
      expect(current.forkCalls).toEqual([]);

      await current
        .mutate(
          request(current.app).post(`/api/threads/${sourceThreadId}/forks`),
        )
        .send(forkBody)
        .expect(201)
        .expect({
          status: "created",
          childThreadId: "11111111-1111-4111-8111-111111111111",
        });
      expect(current.forkCalls).toEqual([
        {
          scope: current.owner,
          sourceThreadId,
          ...forkBody,
        },
      ]);

      const latestSnapshotBody = {
        boundary: "latest_provider_snapshot" as const,
        mutationId: "abababab-abab-4bab-8bab-abababababab",
      };
      await current
        .mutate(
          request(current.app).post(`/api/threads/${sourceThreadId}/forks`),
        )
        .send(latestSnapshotBody)
        .expect(201)
        .expect({
          status: "created",
          childThreadId: "11111111-1111-4111-8111-111111111111",
        });
      expect(current.forkCalls.at(-1)).toEqual({
        scope: current.owner,
        sourceThreadId,
        ...latestSnapshotBody,
      });

      for (const invalidBody of [
        {
          ...latestSnapshotBody,
          sourceTurnId,
          expectedTurnRevision: 7,
        },
        {
          sourceTurnId,
          expectedTurnRevision: 7,
          mutationId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
        },
      ]) {
        await current
          .mutate(
            request(current.app).post(`/api/threads/${sourceThreadId}/forks`),
          )
          .send(invalidBody)
          .expect(400);
      }
      expect(current.forkCalls).toHaveLength(2);

      await current
        .mutate(
          request(current.app).post(`/api/threads/${sourceThreadId}/forks`),
        )
        .send({
          ...forkBody,
          mutationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        })
        .expect(202)
        .expect({
          status: "recovery_required",
          childThreadId: "11111111-1111-4111-8111-111111111111",
          retryable: false,
          uncertaintyKind: "fork_unknown",
          diagnostic: "Provider creation outcome is unknown.",
        });
      await current
        .mutate(
          request(current.app).post(`/api/threads/${sourceThreadId}/forks`),
        )
        .send({
          ...forkBody,
          mutationId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        })
        .expect(200)
        .expect({
          status: "aborted",
          childThreadId: "11111111-1111-4111-8111-111111111111",
          diagnostic: "Provider proved the fork was not created.",
          restartable: false,
        });

      const childThreadId = "11111111-1111-4111-8111-111111111111";
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${childThreadId}/lineage/placement`,
          ),
        )
        .send({
          mode: "top_level",
          expectedRevision: 2,
          mutationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        })
        .expect(200)
        .expect({
          childThreadId,
          mode: "top_level",
          revision: 3,
          updatedAt: new Date(2_000).toISOString(),
        });
      expect(current.placementCalls).toEqual([
        {
          scope: current.owner,
          childThreadId,
          mode: "top_level",
          expectedRevision: 2,
          mutationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        },
      ]);

      await current
        .withHost(
          request(current.app)
            .get(`/api/threads/${sourceThreadId}/descendants`)
            .query({ cursor: "opaque-cursor", pageSize: 2 }),
        )
        .expect(200)
        .expect({ descendants: [] });
      expect(current.descendantCalls).toEqual([
        {
          scope: current.owner,
          sourceThreadId,
          cursor: "opaque-cursor",
          pageSize: 2,
        },
      ]);
    } finally {
      current.close();
    }
  });

  it("owns a fork handler after its client socket is destroyed", async () => {
    let releaseFork!: () => void;
    const forkGate = new Promise<void>((resolve) => {
      releaseFork = resolve;
    });
    const current = await fixture({ forkManualGate: forkGate });
    let closed = false;
    try {
      const sourceThreadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const pendingRequest = current
        .mutate(
          request(current.app).post(`/api/threads/${sourceThreadId}/forks`),
        )
        .send({
          boundary: "selected_completed_turn",
          sourceTurnId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          expectedTurnRevision: 7,
          mutationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        });
      const requestOutcome = pendingRequest.then(
        () => undefined,
        () => undefined,
      );
      await vi.waitFor(() => expect(current.forkCalls).toHaveLength(1));

      pendingRequest.abort();
      let requestDrainSettled = false;
      const shutdown = current.requestOperations.close().then(() => {
        requestDrainSettled = true;
        current.close();
        closed = true;
      });
      await Promise.resolve();
      expect(requestDrainSettled).toBe(false);

      releaseFork();
      await shutdown;
      await requestOutcome;
      expect(requestDrainSettled).toBe(true);
    } finally {
      releaseFork();
      if (!closed) current.close();
    }
  });

  it("rejects an unselectable target before creating a draft", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);

      await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: "foreign-target" },
          executionWorkspace: { kind: "direct" },
          title: "Unavailable target",
        })
        .expect(404)
        .expect({
          error: {
            code: "not_found",
            message: "The selected agent target is not available.",
            retryable: false,
          },
        });
      expect(
        current.repository.listThreadIdsForEnvironment(
          current.owner,
          current.environmentId,
        ),
      ).toEqual([]);
    } finally {
      current.close();
    }
  });

  it("rejects missing and overlong create titles without creating a draft", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      for (const body of [
        {
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
        },
        {
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "x".repeat(241),
        },
      ]) {
        await current
          .mutate(request(current.app).post("/api/threads"))
          .send(body)
          .expect(400);
      }
      expect(
        current.repository.listThreadIdsForEnvironment(
          current.owner,
          current.environmentId,
        ),
      ).toEqual([]);
    } finally {
      current.close();
    }
  });

  it("reports disabled Provider Pulse availability in the strict session", async () => {
    const current = await fixture({ providerPulseEnabled: false });
    try {
      const session = await current
        .withHost(request(current.app).get("/api/application/session"))
        .expect(200);

      expect(session.body.providerPulseEnabled).toBe(false);
    } finally {
      current.close();
    }
  });

  it("persists server drafts, stashes, and inventory after workspace discovery and reopen", async () => {
    const current = await fixture();
    try {
      const [initialSession, initialSnapshot] = await Promise.all([
        current
          .withHost(request(current.app).get("/api/application/session"))
          .expect(200),
        current
          .withHost(request(current.app).get("/api/application/snapshot"))
          .expect(200),
      ]);
      expect(initialSession.body).toMatchObject({
        clientProtocolVersion: SEDES_CLIENT_PROTOCOL_VERSION,
        version: SEDES_VERSION,
        csrfToken: "normalized-csrf",
        providerPulseEnabled: true,
      });
      expect(initialSnapshot.body).toMatchObject({
        workspaces: [],
        threads: [],
      });

      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      expect(current.discoveryCalls).toEqual([workspace.body.id]);

      await current
        .mutate(
          request(current.app).post(
            `/api/workspaces/${workspace.body.id}/open`,
          ),
        )
        .expect(200);
      expect(current.discoveryCalls).toEqual([
        workspace.body.id,
        workspace.body.id,
      ]);

      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);
      created.body.id = created.body.threadId;
      expect(created.body.id).toEqual(expect.any(String));
      expect(
        current.repository.getThread(current.owner, created.body.id),
      ).toMatchObject({
        thread: {
          backingState: "unbound",
          title: "New thread",
        },
        draft: { text: "", revision: 0 },
        inventory: { inventoryState: "active", inventoryRevision: 0 },
      });

      const named = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "  Custom draft\nname  ",
        })
        .expect(201);
      named.body.id = named.body.threadId;
      expect(
        current.repository.getThread(current.owner, named.body.id),
      ).toMatchObject({
        thread: {
          backingState: "unbound",
          title: "Custom draft name",
        },
      });

      const secondWorkspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.secondWorkspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const moveMutationId = randomUUID();
      await current
        .mutate(
          request(current.app).post(
            `/api/threads/${created.body.id}/operations`,
          ),
        )
        .send({
          kind: "move_draft",
          workspaceId: secondWorkspace.body.id,
          expectedThreadRevision: 0,
          mutationId: moveMutationId,
        })
        .expect(200)
        .expect({ status: "completed" });
      expect(
        current.repository.getThread(current.owner, created.body.id).thread,
      ).toMatchObject({
        backingState: "unbound",
        workspaceId: secondWorkspace.body.id,
        revision: 1,
      });
      await current
        .mutate(
          request(current.app).post(
            `/api/threads/${created.body.id}/operations`,
          ),
        )
        .send({
          kind: "move_draft",
          workspaceId: secondWorkspace.body.id,
          expectedThreadRevision: 0,
          mutationId: moveMutationId,
        })
        .expect(200);
      expect(
        current.repository.getThread(current.owner, created.body.id).thread
          .revision,
      ).toBe(1);

      await current
        .mutate(
          request(current.app).put(`/api/threads/${created.body.id}/draft`),
        )
        .send({
          text: "Queued idea",
          selectedSkillId: "opaque-skill-1",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferenceIds: [],
          expectedRevision: 0,
        })
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            text: "Queued idea",
            selectedSkillId: "opaque-skill-1",
            revision: 1,
          });
        });
      for (const refresh of [false, true]) {
        await current
          .withHost(request(current.app).get(`/api/threads/${created.body.id}/skills?refresh=${refresh}`))
          .expect(200)
          .expect("Cache-Control", "no-store")
          .expect({ skills: [] });
      }
      for (const query of ["", "?refresh=invalid", "?refresh=true&extra=true"]) {
        await current
          .withHost(request(current.app).get(`/api/threads/${created.body.id}/skills${query}`))
          .expect(400);
      }
      const stashed = await current
        .mutate(
          request(current.app).post(`/api/threads/${created.body.id}/stashes`),
        )
        .send({
          expectedDraftRevision: 1,
          mutationId: randomUUID(),
        })
        .expect(201);
      expect(stashed.body).toMatchObject({
        draft: { text: "", revision: 2 },
        stashes: [{ text: "Queued idea", selectedSkillId: "opaque-skill-1" }],
      });
      current.threadSnapshotPublications.mockClear();

      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "park",
          expectedRevision: 0,
          expectedStashedPromptCount: 1,
          mutationId: randomUUID(),
        })
        .expect(204);
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "unpark",
          expectedRevision: 1,
          mutationId: randomUUID(),
        })
        .expect(204);
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "remind",
          wakeReminder: "Review this now",
          expectedRevision: 2,
          mutationId: randomUUID(),
        })
        .expect(400);
      expect(
        current.repository.getThread(current.owner, created.body.id).inventory,
      ).toMatchObject({
        inventoryState: "active",
        inventoryRevision: 2,
        wokeAt: null,
        wakeReason: null,
        wakeReminderText: null,
      });
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "snooze",
          snoozedUntil: "2099-07-30T12:00:00.000Z",
          wakeReminder: "Review the queued idea",
          expectedRevision: 2,
          mutationId: randomUUID(),
        })
        .expect(204);
      expect(
        current.repository.getThread(current.owner, created.body.id).inventory,
      ).toMatchObject({
        inventoryState: "snoozed",
        wakeReminderText: "Review the queued idea",
      });
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "wake",
          expectedRevision: 3,
          mutationId: randomUUID(),
        })
        .expect(204);
      // A manual wake keeps the snooze's reminder as dismissible attention.
      expect(
        current.repository.getThread(current.owner, created.body.id).inventory,
      ).toMatchObject({
        inventoryState: "active",
        snoozedAt: null,
        snoozedUntil: null,
        wakeReason: "manual",
        wakeAcknowledgedAt: null,
        wakeReminderText: "Review the queued idea",
      });
      const impact = await current.withHost(request(current.app)
        .get(`/api/threads/${created.body.id}/inventory/archive-impact`)).expect(200);
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "archive",
          expectedRevision: 4,
          expectedPendingQuestionCount: 0,
          expectedOpenTaskSnapshot: impact.body.openTasks.root.snapshot,
          expectedStashedPromptCount: 1,
          executionWorkspaceDisposition: { kind: "keep" },
          mutationId: randomUUID(),
        })
        .expect(200, { archivedThreadIds: [created.body.id] });
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "restore",
          expectedRevision: 5,
          mutationId: randomUUID(),
        })
        .expect(204);
      await current
        .mutate(
          request(current.app).patch(
            `/api/threads/${created.body.id}/inventory`,
          ),
        )
        .send({
          action: "park",
          expectedRevision: 6,
          expectedStashedPromptCount: 1,
          mutationId: randomUUID(),
        })
        .expect(204);
      expect(current.threadSnapshotPublications).toHaveBeenCalledTimes(7);
      expect(
        current.repository.getThread(current.owner, created.body.id).inventory
          .inventoryState,
      ).toBe("parked");

      const restartedInventory = new InventoryService(current.repository, {
        publishMany() {},
        publishApplicationThread() {},
      });
      expect(
        restartedInventory.repository.getThread(current.owner, created.body.id),
      ).toMatchObject({
        draft: { text: "", revision: 2 },
        inventory: { inventoryState: "parked" },
      });
      expect(
        restartedInventory.repository.listStashes(
          current.owner,
          created.body.id,
        ),
      ).toMatchObject([{ text: "Queued idea" }]);
    } finally {
      current.close();
    }
  });

  it("does not disclose foreign threads and routes normalized operations, Stop, attention, and automations", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);
      const threadId = created.body.threadId as string;

      await current
        .withHost(
          request(current.app).get(
            `/api/threads/${threadId}?activityDetail=full`,
          ),
        )
        .set("X-Test-Foreign-Principal", "yes")
        .expect(404);
      await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/operations`),
        )
        .set("X-Test-Foreign-Principal", "yes")
        .send({ kind: "interrupt", operationId: "stop-foreign" })
        .expect(404);
      await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/history/seek`),
        )
        .set("X-Test-Foreign-Principal", "yes")
        .send({ turnId: "private-turn", activityDetail: "full" })
        .expect(404);
      await current
        .withHost(
          request(current.app).get(`/api/automations/${threadId}`))
        .set("X-Test-Foreign-Principal", "yes")
        .expect(404);
      expect(current.operationCalls).toHaveLength(0);
      expect(current.historySeekCalls).toHaveLength(0);

      await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/operations`),
        )
        .send({
          kind: "deliver",
          mode: "submit",
          mutationId: randomUUID(),
          expectedThreadRevision: 0,
          expectedDraftRevision: 0,
        })
        .expect(200)
        .expect({
          status: "delivery_accepted",
          operationId: "operation-accepted",
          resolvedDeliveryMode: "submit",
          threadRevision: 1,
          draft: {
            text: "",
            contextExcerpts: [],
            taskReferences: [],
            attachments: [],
            revision: 1,
            updatedAt: "2026-08-07T07:00:00.000Z",
          },
        });

      await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/operations`),
        )
        .send({
          kind: "deliver",
          mode: "submit",
          mutationId: "19191919-1919-4191-8191-191919191919",
          expectedThreadRevision: 0,
          expectedDraftRevision: 0,
        })
        .expect(200)
        .expect({
          status: "recovery_required",
          retryable: false,
          draft: {
            text: "Retained server draft",
            contextExcerpts: [],
            taskReferences: [],
            attachments: [],
            revision: 0,
            updatedAt: "2026-08-07T07:00:00.000Z",
          },
        });
      await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/operations`),
        )
        .send({
          kind: "deliver",
          mode: "steer",
          mutationId: "20202020-2020-4020-8020-202020202020",
          expectedThreadRevision: 0,
          expectedDraftRevision: 0,
          steerTarget: { kind: "turn", turnId: "active-turn" },
        })
        .expect(200)
        .expect({
          status: "delivery_pending_materialization",
          operationId: "20202020-2020-4020-8020-202020202020",
          resolvedDeliveryMode: "steer",
          threadRevision: 1,
          draft: {
            text: "Retained pending steer",
            contextExcerpts: [],
            taskReferences: [],
            attachments: [],
            revision: 0,
            updatedAt: "2026-08-07T07:00:00.000Z",
          },
        });
      await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/operations`),
        )
        .send({
          kind: "interrupt", operationId: "stop-operation" })
        .expect(200)
        .expect({
          status: "aborted" });
      await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/history`))
        .send({ cursor: "history_application_cursor", activityDetail: "full" })
        .expect(400);
      await current
        .mutate(request(current.app).post(`/api/threads/${threadId}/history`))
        .send({ cursor: "history_application_cursor",
          limit: 11,
          activityDetail: "full",
        })
        .expect(400);
      expect(current.historyCalls).toHaveLength(0);
      await current
        .mutate(request(current.app).post(`/api/threads/${threadId}/history`))
        .send({
          cursor: "history_application_cursor",
          limit: 10,
          activityDetail: "full",
        })
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            eventId: expect.any(String),
            event: { type: "history_prepend" },
          });
        });
      expect(current.historyCalls).toEqual([
        {
          threadId,
          cursor: "history_application_cursor",
          limit: 10,
        },
      ]);
      await current
        .mutate(request(current.app).post(`/api/threads/${threadId}/history/seek`),
        )
        .send({
          turnId: "turn-outside-live-window",
          activityDetail: "full",
        })
        .expect(200)
        .expect({
          status: "not_found",
          targetTurnId: "turn-outside-live-window",
        });
      expect(current.historySeekCalls).toEqual([
        { threadId, turnId: "turn-outside-live-window" },
      ]);
      expect(
        current.operationCalls.map(({ operation }) => operation),
      ).toMatchObject([
        { kind: "deliver", mode: "submit" },
        { kind: "deliver", mode: "submit" },
        { kind: "deliver", mode: "steer" },
        { kind: "interrupt", operationId: "stop-operation" },
      ]);
      await current
        .mutate(
          request(current.app).post(`/api/threads/${threadId}/attention/dismiss`,
          ),
        )
        .send({
          kind: "unseen_completion",
          operationId: "completed-turn",
          mutationId: randomUUID(),
        })
        .expect(204);
      expect(current.attentionCalls).toMatchObject([
        {
          threadId,
          request: {
            kind: "unseen_completion",
            operationId: "completed-turn",
          },
        },
      ]);

      current.threadSnapshotPublications.mockClear();
      const definition = await current
        .mutate(request(current.app).post("/api/automations"))
        .send({
          threadId,
          name: "Scheduled checks",
          initialState: "paused",
          prompt: "Run scheduled checks",
          runMode: "same_thread",
          schedule: {
            kind: "date_time",
            runAt: "2099-07-30T12:00:00.000Z",
          },
          misfirePolicy: null,
          precheck: null,
          mutationId: randomUUID(),
        })
        .expect(201);
      expect(definition.body).toMatchObject({
        prompt: "Run scheduled checks",
        runMode: "same_thread",
        status: "paused",
      });
      await vi.waitFor(() =>
        expect(current.threadSnapshotPublications).toHaveBeenCalledWith(
          current.owner,
          threadId,
        ),
      );
      await current
        .withHost(
          request(current.app).get(`/api/automations/${definition.body.id}`),
        )
        .expect(200)
        .expect(({ body }) => {
          expect(body.id).toBe(definition.body.id);
        });

      await current
        .mutate(
          request(current.app).post(
            `/api/threads/${threadId}/automations/precheck/test`,
          ),
        )
        .send({
          prompt: "Run scheduled checks",
          precheck: {
            command: "printf ready",
            timeoutSeconds: 5,
            includeStdout: true,
          },
        })
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            decision: "invoke",
            exitCode: 0,
            stdoutPreview: "ready",
          });
        });
    } finally {
      current.close();
    }
  });

  it("creates independent named automations and pages the identity collection without singleton routes", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "Automation project" },
        })
        .expect(201);
      const thread = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Assistant",
        })
        .expect(201);
      const threadId = thread.body.threadId as string;
      const dailyInput = {
        threadId,
        name: "Daily update",
        initialState: "enabled",
        prompt: "Send my update",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: "2099-07-30T12:00:00.000Z",
          everySeconds: 86400,
        },
        misfirePolicy: "coalesce",
        precheck: null,
          mutationId: randomUUID(),
        };
      const daily = await current
        .mutate(request(current.app).post("/api/automations"))
        .send(dailyInput)
        .expect(201);
      const reminder = await current
        .mutate(request(current.app).post("/api/automations"))
        .send({
          threadId,
          name: "Dentist reminder",
          initialState: "enabled",
          prompt: "Remind me",
          runMode: "same_thread",
          schedule: { kind: "date_time", runAt: "2099-07-30T14:00:00.000Z" },
          misfirePolicy: null,
          precheck: null,
          mutationId: randomUUID(),
        })
        .expect(201);
      expect(daily.body).toMatchObject({
        threadId,
        name: "Daily update",
        status: "enabled",
        nextRunAt: expect.any(String),
      });
      expect(reminder.body.id).not.toBe(daily.body.id);
      const replay = await current
        .mutate(request(current.app).post("/api/automations"))
        .send(dailyInput)
        .expect(201);
      expect(replay.body.id).toBe(daily.body.id);
      await current
        .mutate(request(current.app).post("/api/automations"))
        .send({ ...dailyInput, name: "Different work" })
        .expect(409);
      const first = await current
        .withHost(request(current.app).get("/api/automations?pageSize=1"))
        .expect(200);
      expect(first.body.items).toHaveLength(1);
      const next = await current
        .withHost(
          request(current.app).get(
            `/api/automations?pageSize=1&cursor=${encodeURIComponent(first.body.nextCursor as string)}`,
          ),
        )
        .expect(200);
      expect(next.body.nextCursor).toBeNull();
      expect(new Set([first.body.items[0].id, next.body.items[0].id])).toEqual(
        new Set([daily.body.id, reminder.body.id]),
      );
      const own = await current
        .withHost(
          request(current.app).get(`/api/automations?threadId=${threadId}`),
        )
        .expect(200);
      expect(own.body.items).toHaveLength(2);
      await current
        .withHost(request(current.app).get(`/api/automations/${daily.body.id}`))
        .set("X-Test-Foreign-Principal", "yes")
        .expect(404);
      await current
        .withHost(
          request(current.app).get(`/api/threads/${threadId}/automation`),
        )
        .expect(404);
      await current
        .mutate(
          request(current.app).delete(`/api/automations/${reminder.body.id}`),
        )
        .send({
          expectedRevision: reminder.body.revision,
          mutationId: randomUUID(),
        })
        .expect(200);
      await current
        .withHost(request(current.app).get(`/api/automations/${daily.body.id}`))
        .expect(200)
        .expect(({ body }) =>
        expect(body.name).toBe("Daily update"));
      const remaining = await current
        .withHost(
          request(current.app).get(`/api/automations?threadId=${threadId}`),
        )
        .expect(200);
      expect(
        remaining.body.items.map((item: { id: string }) => item.id),
      ).toEqual([daily.body.id]);
    } finally {
      current.close();
    }
  });

  it("rejects clone-mode automation when the thread capability allows only same-thread runs", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);
      const threadId = created.body.threadId as string;

      const baseDefinition = {
        name: "Scheduled checks",
        prompt: "Run scheduled checks",
        schedule: {
          kind: "date_time" as const,
          runAt: "2099-07-30T12:00:00.000Z",
        },
        misfirePolicy: null,
        precheck: null,
      };
      const originalForkInput = {
          ...baseDefinition,
        threadId,
        initialState: "paused",
        runMode: "clone",
          mutationId: randomUUID(),
        };
      const originalFork = await current
        .mutate(
          request(current.app).post("/api/automations"))
        .send(originalForkInput)
        .expect(201);
      current.disableCloneAutomation();
      const replayedFork = await current
        .mutate(request(current.app).post("/api/automations"))
        .send(originalForkInput)
        .expect(201);
      expect(replayedFork.body.id).toBe(originalFork.body.id);
      const editedExistingFork = await current
        .mutate(request(current.app).patch(`/api/automations/${originalFork.body.id}`))
        .send({ ...baseDefinition, name: "Renamed existing Fork", prompt: "New Fork prompt", runMode: "clone", expectedRevision: originalFork.body.revision, mutationId: randomUUID() })
        .expect(200);
      expect(editedExistingFork.body).toMatchObject({ name: "Renamed existing Fork", prompt: "New Fork prompt", runMode: "clone" });
      await current
        .mutate(request(current.app).post("/api/automations"))
        .send({
          threadId,
          initialState: "paused",
          ...baseDefinition,
          runMode: "clone",
          mutationId: randomUUID(),
        })
        .expect(400)
        .expect({
          error: {
            code: "invalid_transition",
            message: "Clone-mode automation is not available for this thread.",
            retryable: false,
          },
        });

      const sameThread = await current
        .mutate(request(current.app).post("/api/automations"))
        .send({
          threadId,
          initialState: "paused",
          ...baseDefinition,
          runMode: "same_thread",
          mutationId: randomUUID(),
        })
        .expect(201);
      await current
        .mutate(
          request(current.app).patch(`/api/automations/${sameThread.body.id}`),
        )
        .send({
          ...baseDefinition,
          runMode: "clone",
          expectedRevision: sameThread.body.revision,
          mutationId: randomUUID(),
        })
        .expect(400)
        .expect({
          error: {
            code: "invalid_transition",
            message: "Clone-mode automation is not available for this thread.",
            retryable: false,
          },
        });
    } finally {
      current.close();
    }
  });

  it("previews a schedule's occurrences after now or after a later instant", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);
      const previewPath = `/api/threads/${created.body.threadId as string}/automations/preview`;
      const schedule = {
        kind: "interval",
        anchorAt: "2026-01-01T00:00:00.000Z",
        everySeconds: 300,
      };
      const step = 300_000;
      const now = Date.now();

      const fromNow = await current
        .mutate(request(current.app).post(previewPath))
        .send({ schedule, count: 3 })
        .expect(200);
      const first = Date.parse(fromNow.body.occurrences[0]);
      expect(first).toBeGreaterThan(now);
      expect(first - now).toBeLessThanOrEqual(step + 60_000);

      // A day ahead holds far more than ten five-minute occurrences.
      const wake = new Date(Math.ceil((now + 86_400_000) / step) * step + 60_000,
      );
      const afterWake = await current
        .mutate(request(current.app).post(previewPath))
        .send({ schedule, count: 3, after: wake.toISOString() })
        .expect(200);
      expect(afterWake.body.occurrences).toEqual(
        [1, 2, 3].map((index) => new Date(wake.getTime() - 60_000 + index * step).toISOString(),
        ),
      );

      // An instant already past previews from now.
      const past = await current
        .mutate(request(current.app).post(previewPath))
        .send({ schedule, count: 1, after: "2026-01-01T00:00:00.000Z" })
        .expect(200);
      expect(Date.parse(past.body.occurrences[0])).toBeGreaterThan(now);

      await current
        .mutate(request(current.app).post(previewPath))
        .send({ schedule, count: 1, after: "tomorrow" })
        .expect(400);
    } finally {
      current.close();
    }
  });

  it("replays an exact update after that update retires its dismissed one-shot", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "Reminder replay" },
        })
        .expect(201);
      const thread = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Reminder replay",
        })
        .expect(201);
      const threadId = thread.body.threadId as string;
      const repository = new AutomationRepository(current.database);
      const scheduledFor = Date.now() - 60_000;
      const definition = repository.createDefinition(current.owner, {
        id: randomUUID(),
        anchorThreadId: threadId,
        name: "Replayable reminder",
        prompt: "Remind me",
        precheck: null,
        runMode: "same_thread",
        enabled: true,
        schedule: { kind: "date_time", runAt: scheduledFor },
        misfirePolicy: null,
        nextRunAt: scheduledFor,
        now: scheduledFor - 1_000,
      });
      const delivered = repository.claimScheduledOccurrence(
        current.owner,
        definition.id,
        {
          occurrenceKey: `scheduled:${scheduledFor}`,
          scheduledFor,
          lastScheduledAt: scheduledFor,
          nextRunAt: null,
          coalescedCount: 0,
          claimToken: randomUUID(),
          leaseExpiresAt: scheduledFor + 60_000,
          dispatchMutationId: randomUUID(),
          now: scheduledFor,
        },
      ).run;
      repository.updateRunState(current.owner, definition.id, delivered.id, {
        expectedState: "claimed",
        state: "dispatching",
        claimToken: delivered.claimToken!,
        retainPromptSnapshot: true,
        now: scheduledFor + 1,
      });
      repository.updateRunState(current.owner, definition.id, delivered.id, {
        expectedState: "dispatching",
        state: "completed",
        claimToken: delivered.claimToken!,
        completeDefinition: true,
        now: scheduledFor + 2,
      });
      const waiting = repository.createManualRun(current.owner, definition.id, {
        runId: randomUUID(),
        occurrenceKey: `manual:${randomUUID()}`,
        scheduledFor: scheduledFor + 3,
        claimToken: randomUUID(),
        leaseExpiresAt: scheduledFor + 60_000,
        dispatchMutationId: randomUUID(),
        now: scheduledFor + 3,
      }).run;
      repository.deferRun(current.owner, definition.id, waiting.id, {
        expectedState: "claimed",
        claimToken: waiting.claimToken!,
        reason: "source_busy",
        eligibleAt: null,
        now: scheduledFor + 4,
      });
      repository.settleRunTurn(
        current.owner,
        threadId,
        delivered.dispatchMutationId,
        {
          turnId: `turn-${delivered.id}`,
          outcome: "completed",
          settledAt: scheduledFor + 5,
          startedAt: scheduledFor + 1,
          endedAt: scheduledFor + 5,
        },
      );
      repository.acknowledgeRun(
        current.owner,
        definition.id,
        delivered.id,
        scheduledFor + 6,
      );
      const beforeUpdate = repository.getDefinition(
        current.owner,
        definition.id,
      );
      expect(beforeUpdate.deletedAt).toBeNull();
      const automationPath = `/api/automations/${definition.id}`;
      await current.withHost(request(current.app).get(automationPath)).expect(200);

      const body = {
        name: "Finished reminder",
        prompt: "Remind me",
        runMode: "clone",
        schedule: {
          kind: "date_time",
          runAt: new Date(scheduledFor).toISOString(),
        },
        misfirePolicy: null,
        precheck: null,
        expectedRevision: beforeUpdate.revision,
        mutationId: randomUUID(),
      };
      const updated = await current
        .mutate(request(current.app).patch(automationPath))
        .send(body)
        .expect(200);
      const retired = repository.getDefinition(current.owner, definition.id);
      expect(retired.deletedAt).not.toBeNull();
      expect(
        repository.getRun(current.owner, definition.id, waiting.id),
      ).toMatchObject({
        state: "cancelled",
        errorCode: "automation_superseded",
      });
      expect(
        repository.getMutationReceipt(current.owner, body.mutationId),
      ).toMatchObject({
        automationId: definition.id,
        mutationKind: "update",
        resultRevision: retired.revision,
      });
      await current.withHost(request(current.app).get(automationPath)).expect(404);

      current.disableCloneAutomation();
      await current
        .mutate(request(current.app).patch(automationPath))
        .send(body)
        .expect(200)
        .expect(({ body: replay }) => expect(replay).toEqual(updated.body));
      await current
        .mutate(request(current.app).patch(automationPath))
        .send({ ...body, name: "Different reminder" })
        .expect(409)
        .expect(({ body: conflict }) =>
          expect(conflict.error.code).toBe("conflict"),
        );
      await current
        .mutate(request(current.app).patch(automationPath))
        .set("X-Test-Foreign-Principal", "yes")
        .send(body)
        .expect(404);
      expect(repository.getDefinition(current.owner, definition.id)).toEqual(
        retired,
      );
      expect(
        repository.listRuns(current.owner, definition.id, { limit: 10 }),
      ).toHaveLength(2);
    } finally {
      current.close();
    }
  });

  it("serves the thread automation capability whether or not an automation exists", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);
      const threadId = created.body.threadId as string;

      const capabilityPath = `/api/threads/${threadId}/automations/capability`;

      await current
        .withHost(request(current.app).get(capabilityPath))
        .expect(200)
        .expect({
          available: true,
          canAttach: true,
          canRunNow: true,
          canCloneOnRun: true,
        });
      await current
        .withHost(request(current.app).get(capabilityPath))
        .set("X-Test-Foreign-Principal", "yes")
        .expect(404);
      await current
        .withHost(request(current.app).get(`${capabilityPath}?detail=full`))
        .expect(400);
      current.disableCloneAutomation();
      await current
        .withHost(request(current.app).get(capabilityPath))
        .expect(200)
        .expect(({ body }) => expect(body.canCloneOnRun).toBe(false));

      await current
        .mutate(
          request(current.app).post("/api/automations"))
        .send({
          threadId,
          name: "Scheduled checks",
          initialState: "paused",
          prompt: "Run scheduled checks",
          runMode: "same_thread",
          schedule: {
            kind: "interval",
            anchorAt: "2099-07-30T12:00:00.000Z",
            everySeconds: 3_600,
          },
          misfirePolicy: "coalesce",
          precheck: null,
          mutationId: randomUUID(),
        })
        .expect(201);
      await current
        .withHost(request(current.app).get(capabilityPath))
        .expect(200)
        .expect(({ body }) =>
          expect(body).toMatchObject({ available: true, canRunNow: true }),
        );
    } finally {
      current.close();
    }
  });

  it("filters run history with first-page counts and resolves with resume", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);
      const threadId = created.body.threadId as string;

      const definition = await current
        .mutate(
          request(current.app).post("/api/automations"))
        .send({
          threadId,
          name: "Scheduled checks",
          initialState: "paused",
          prompt: "Run scheduled checks",
          runMode: "same_thread",
          schedule: {
            kind: "interval",
            anchorAt: "2099-07-30T12:00:00.000Z",
            everySeconds: 3_600,
          },
          misfirePolicy: "coalesce",
          precheck: null,
          mutationId: randomUUID(),
        })
        .expect(201);
      const automations = new AutomationRepository(current.database);
      const automationId = definition.body.id as string;
      const claim = (now: number) =>
        automations.createManualRun(current.owner, automationId, {
          runId: randomUUID(),
          occurrenceKey: `manual:${now}`,
          scheduledFor: now,
          claimToken: `claim-${now}`,
          leaseExpiresAt: now + 60_000,
          dispatchMutationId: randomUUID(),
          now,
        }).run;
      const finish = (
        run: ReturnType<typeof claim>,
        state: "skipped" | "failed",
        now: number,
      ) =>
        automations.updateRunState(current.owner, automationId, run.id, {
          expectedState: "claimed",
          state,
          claimToken: run.claimToken!,
          errorCode: `automation_${state}`,
          now,
        });
      const dispatch = (run: ReturnType<typeof claim>, now: number) =>
        automations.updateRunState(current.owner, automationId, run.id, {
          expectedState: "claimed",
          state: "dispatching",
          claimToken: run.claimToken!,
          retainPromptSnapshot: true,
          now,
        });
      const skipped = finish(claim(1_000), "skipped", 1_100);
      const failed = finish(claim(2_000), "failed", 2_100);
      const delivered = dispatch(claim(3_000), 3_050);
      automations.updateRunState(current.owner, automationId, delivered.id, {
        expectedState: "dispatching",
        state: "completed",
        claimToken: delivered.claimToken!,
        now: 3_100,
      });
      const unknown = dispatch(claim(4_000), 4_050);
      automations.markRunUncertainAndPause(
        current.owner,
        automationId,
        unknown.id,
        {
          expectedState: "dispatching",
          claimToken: unknown.claimToken!,
          errorCode: "automation_dispatch_uncertain",
          errorDiagnostic: "Acceptance could not be proven.",
          now: 4_100,
        },
      );
      const runsPath = `/api/automations/${automationId}/runs`;

      const firstProblems = await current
        .withHost(
          request(current.app).get(`${runsPath}?filter=problems&pageSize=1`),
        )
        .expect(200);
      expect(firstProblems.body).toMatchObject({
        items: [
          {
            id: unknown.id,
            state: "uncertain",
            definitionRevision: definition.body.revision,
          },
        ],
        nextCursor: expect.any(String),
        counts: { all: 4, problems: 2, skipped: 1 },
      });
      const secondProblems = await current
        .withHost(
          request(current.app).get(
            `${runsPath}?filter=problems&pageSize=1&cursor=${firstProblems.body.nextCursor}`,
          ),
        )
        .expect(200);
      expect(secondProblems.body).toEqual({
        items: [expect.objectContaining({ id: failed.id, state: "failed" })],
        nextCursor: null,
      });
      // The filter is bound into the cursor fingerprint.
      await current
        .withHost(
          request(current.app).get(
            `${runsPath}?filter=all&pageSize=1&cursor=${firstProblems.body.nextCursor}`,
          ),
        )
        .expect(409)
        .expect(({ body }) => expect(body.error.code).toBe("cursor_invalid"));
      await current
        .withHost(request(current.app).get(`${runsPath}?filter=skipped`))
        .expect(200)
        .expect(({ body }) =>
          expect(body).toEqual({
            items: [expect.objectContaining({ id: skipped.id })],
            nextCursor: null,
            counts: { all: 4, problems: 2, skipped: 1 },
          }),
        );
      await current
        .withHost(request(current.app).get(runsPath))
        .expect(200)
        .expect(({ body }) =>
          expect(body.items.map(({ id }: { id: string }) => id)).toEqual([
            unknown.id,
            delivered.id,
            failed.id,
            skipped.id,
          ]),
        );
      await current
        .withHost(request(current.app).get(`${runsPath}?filter=failed`))
        .expect(400);

      const resolved = await current
        .mutate(
          request(current.app).post(`${runsPath}/${unknown.id}/resolve`))
        .send({ action: "mark_failed", resume: true })
        .expect(200);
      expect(resolved.body).toMatchObject({
        run: {
          id: unknown.id,
          state: "failed",
          errorCode: "automation_uncertain_resolved",
        },
        automation: {
          status: "enabled",
          nextRunAt: "2099-07-30T12:00:00.000Z",
          lastRun: { id: unknown.id, state: "failed" },
        },
      });
      // A replay reports the current state without enabling again.
      await current
        .mutate(
          request(current.app).post(`${runsPath}/${unknown.id}/resolve`))
        .send({ action: "mark_failed" })
        .expect(200)
        .expect(({ body }) => expect(body).toEqual(resolved.body));
    } finally {
      current.close();
    }
  });

  it("presents settled run turns and lists failed, not interrupted, turns as problems", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);
      const threadId = created.body.threadId as string;
      const definition = await current
        .mutate(
          request(current.app).post("/api/automations"))
        .send({
          threadId,
          name: "Scheduled checks",
          initialState: "paused",
          prompt: "Run scheduled checks",
          runMode: "same_thread",
          schedule: {
            kind: "interval",
            anchorAt: "2099-07-30T12:00:00.000Z",
            everySeconds: 3_600,
          },
          misfirePolicy: "coalesce",
          precheck: null,
          mutationId: randomUUID(),
        })
        .expect(201);
      const automations = new AutomationRepository(current.database);
      const automationId = definition.body.id as string;
      const deliver = (now: number) => {
        const run = automations.createManualRun(current.owner, automationId, {
          runId: randomUUID(),
          occurrenceKey: `manual:${now}`,
          scheduledFor: now,
          claimToken: `claim-${now}`,
          leaseExpiresAt: now + 60_000,
          dispatchMutationId: randomUUID(),
          now,
        }).run;
        automations.updateRunState(current.owner, automationId, run.id, {
          expectedState: "claimed",
          state: "dispatching",
          claimToken: run.claimToken!,
          retainPromptSnapshot: true,
          now: now + 10,
        });
        return automations.updateRunState(current.owner, automationId, run.id, {
          expectedState: "dispatching",
          state: "completed",
          claimToken: run.claimToken!,
          now: now + 20,
        });
      };
      const settle = (
        run: ReturnType<typeof deliver>,
        outcome: "completed" | "interrupted" | "failed",
        endedAt: number,
      ) =>
        automations.settleRunTurn(
          current.owner,
          threadId,
          run.dispatchMutationId,
          {
            turnId: `turn_${run.id}`,
            outcome,
            settledAt: endedAt + 5,
            startedAt: endedAt - 490,
            endedAt,
          },
        );
      const automationPath = `/api/automations/${automationId}`;
      const historyRevision = async () =>
        (
          await current
            .withHost(request(current.app).get(automationPath))
            .expect(200)
        ).body.runsRevision as number;
      const failedTurn = deliver(1_000);
      const beforeSettlement = await historyRevision();
      settle(failedTurn, "failed", 1_500);
      // Each run change, including a turn settling, advances the revision.
      expect(await historyRevision()).toBe(beforeSettlement + 1);
      const interrupted = deliver(2_000);
      settle(interrupted, "interrupted", 2_500);
      const delivered = deliver(3_000);
      const finished = deliver(4_000);
      settle(finished, "completed", 4_500);
      const runsPath = `/api/automations/${automationId}/runs`;

      await current
        .withHost(request(current.app).get(`${runsPath}?filter=problems`))
        .expect(200)
        .expect(({ body }) =>
          expect(body).toEqual({
            items: [
              expect.objectContaining({
                id: failedTurn.id,
                state: "completed",
                turn: {
                  id: `turn_${failedTurn.id}`,
                  outcome: "failed",
                  settledAt: new Date(1_505).toISOString(),
                  startedAt: new Date(1_010).toISOString(),
                  endedAt: new Date(1_500).toISOString(),
                },
              }),
            ],
            nextCursor: null,
            counts: { all: 4, problems: 1, skipped: 0 },
          }),
        );
      await current
        .withHost(request(current.app).get(runsPath))
        .expect(200)
        .expect(({ body }) => {
          expect(
            body.items.map(
              ({ id, turn }: { id: string; turn?: { outcome: string } }) => [
                id,
                turn?.outcome ?? null,
              ],
            ),
          ).toEqual([
            [finished.id, "completed"],
            [delivered.id, null],
            [interrupted.id, "interrupted"],
            [failedTurn.id, "failed"],
          ]);
        });
      await current
        .withHost(
          request(current.app).get(`/api/automations/${definition.body.id}`),
        )
        .expect(200)
        .expect(({ body }) =>
          expect(body.lastRun).toEqual({
            id: finished.id,
            state: "completed",
            occurrence: "manual",
            scheduledFor: new Date(4_000).toISOString(),
            finishedAt: new Date(4_020).toISOString(),
            resultThreadId: threadId,
            turn: {
              outcome: "completed",
              endedAt: new Date(4_500).toISOString(),
            },
          }),
        );
    } finally {
      current.close();
    }
  });

  it("disables compression for JSON reads and both normalized SSE routes", async () => {
    const current = await fixture({ clientResponseCompression: false });
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>(resolve => server.once("listening", resolve));
      const workspace = await current.mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" } }).expect(201);
      const created = await current.mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id }, executionWorkspace: { kind: "direct" }, title: "Uncompressed reads" }).expect(201);
      const json = await current.withHost(request(current.app).get("/api/application/snapshot"))
        .set("Accept-Encoding", "gzip").expect(200);
      expect(Buffer.byteLength(json.text, "utf8")).toBeGreaterThan(1_024);
      expect(json.headers["content-encoding"]).toBeUndefined();
      expect(json.headers.vary).toContain("Accept-Encoding");
      expect(json.body.threads).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.body.threadId })]));
      for (const route of ["/api/application/events", `/api/threads/${created.body.threadId}/events?activityDetail=full`]) {
        const stream = await readFirstSseEvent(server, route, { "Accept-Encoding": "gzip" });
        expect(stream.contentEncoding).toBeNull();
        expect(stream.vary).toContain("Accept-Encoding");
      }
    } finally {
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("releases compressed application and thread streams when their authenticated client is revoked", async () => {
    const authRoot = await mkdtemp(path.join(os.tmpdir(), "sedes-compression-auth-"));
    roots.push(authRoot);
    const repository = new AuthenticationRepository(authRoot);
    const authentication = new AuthenticationAdmission(repository, authRoot);
    const device = repository.exchangePairing({ token: repository.createPairing({ kind: "management" }).token,
      clientName: "Compression fixture", kind: "device" })!;
    const policies = new Set<ClientResponseCompression>();
    const trySse = ClientResponseCompression.prototype.trySse;
    const admission = vi.spyOn(ClientResponseCompression.prototype, "trySse").mockImplementation(function (this: ClientResponseCompression) {
      policies.add(this);
      return trySse.call(this);
    });
    const current = await fixture({ authentication });
    const server = current.app.listen(0, "127.0.0.1");
    const controllers: AbortController[] = [];
    try {
      await new Promise<void>(resolve => server.once("listening", resolve));
      const session = await current.withHost(request(current.app).get("/api/application/session"))
        .auth(device.credential, { type: "bearer" }).expect(200);
      const mutate = (test: request.Test) => current.withHost(test)
        .auth(device.credential, { type: "bearer" }).set("X-CSRF-Token", session.body.csrfToken);
      const workspace = await mutate(request(current.app).post("/api/workspaces/open"))
        .send({ environmentId: current.environmentId, path: current.workspacePath, project: { kind: "new", name: "workspace" } }).expect(201);
      const created = await mutate(request(current.app).post("/api/threads"))
        .send({ workspaceId: workspace.body.id, configuration: { kind: "custom", targetId: current.profile.id }, executionWorkspace: { kind: "direct" }, title: "Revoked streams" }).expect(201);
      current.bindThread(created.body.threadId);
      const threadHub = await current.loadBoundHub(created.body.threadId);
      const applicationHub = current.applicationHubs.application(current.owner);
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test_server_address_invalid");
      const openStream = async (route: string) => {
        const controller = new AbortController();
        controllers.push(controller);
        const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
          headers: { Host: "127.0.0.1:4783", Authorization: `Bearer ${device.credential}`, "Accept-Encoding": "gzip" },
          signal: controller.signal,
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-encoding")).toBe("gzip");
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let text = "";
        let closed = false;
        const finished = (async () => {
          try {
            for (;;) {
              const next = await reader.read();
              if (next.done) break;
              text += decoder.decode(next.value, { stream: true });
            }
          } catch {
            // Revocation destroys the response, including its incomplete gzip member.
          } finally {
            closed = true;
            reader.releaseLock();
          }
        })();
        return { get text() { return text; }, get closed() { return closed; }, finished };
      };
      const application = await openStream("/api/application/events");
      const thread = await openStream(`/api/threads/${created.body.threadId}/events?activityDetail=full`);
      await vi.waitFor(() => {
        expect(application.text).toContain("event: application-live\n");
        expect(thread.text).toContain("event: thread-live\n");
      });
      expect(policies.size).toBe(1);
      const policy = [...policies][0]!;
      expect(policy.sseStreams).toBe(2);
      expect(applicationHub.subscriberCount).toBe(1);
      expect(threadHub.subscriberCount).toBe(1);
      authentication.revokeClient(device.client.id);
      await vi.waitFor(() => {
        expect(application.closed).toBe(true);
        expect(thread.closed).toBe(true);
        expect(policy.sseStreams).toBe(0);
        expect(applicationHub.subscriberCount).toBe(0);
        expect(threadHub.subscriberCount).toBe(0);
      });
      await Promise.all([application.finished, thread.finished]);
    } finally {
      for (const controller of controllers) controller.abort();
      await closeHttpTestServer(server);
      current.close();
      authentication.close();
      repository.close();
      admission.mockRestore();
    }
  });

  it("serves normalized application and thread handshake events", async () => {
    const current = await fixture();
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);

      const applicationEvent = await readFirstSseEvent(
        server,
        "/api/application/events?handshake=authoritative_replacement",
      );
      expect(applicationEvent).toMatchObject({
        event: "application",
        data: {
          event: {
            type: "snapshot",
            snapshot: {
              threads: [{ id: created.body.threadId }],
            },
          },
        },
      });
      const workspaceFilesEvent = await readFirstSseEvent(
        server,
        `/api/workspaces/${workspace.body.id}/files/events`,
      );
      expect(workspaceFilesEvent).toMatchObject({
        event: "workspace-files-invalidated",
        data: {},
      });
      const threadEvent = await readFirstSseEvent(
        server,
        `/api/threads/${created.body.threadId}/events?activityDetail=full`,
      );
      expect(threadEvent).toMatchObject({
        event: "thread-checkpoint",
        data: {
          snapshot: {
            thread: { id: created.body.threadId },
            capabilities: {
              operations: [{ id: "interrupt", label: { text: "Stop" } }],
            },
          },
        },
      });
      await vi.waitFor(() => expect(current.quietHubs.size).toBe(0));
      current.repository.renameThread(current.owner, created.body.threadId, {
        title: "Fresh after reconnect",
        mutationId: randomUUID(),
        now: Date.now(),
      });
      const reloaded = await readFirstSseEvent(
        server,
        `/api/threads/${created.body.threadId}/events?activityDetail=full`,
      );
      expect(reloaded).toMatchObject({
        event: "thread-checkpoint",
        data: {
          snapshot: { thread: { title: { text: "Fresh after reconnect" } } },
        },
      });
      await vi.waitFor(() => expect(current.quietHubs.size).toBe(0));
    } finally {
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it.each([
    { error: new DomainError("workspace_missing", "Workspace missing"), status: 404 },
    { error: threadPayloadTooLarge(), status: 413 },
  ])("reports a snapshot failure consistently over HTTP ($status) and SSE and releases its quiet hub", async ({ error, status }) => {
    const current = await fixture({ snapshotError: error });
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Snapshot failure",
        })
        .expect(201);
      const expected = { code: error.code, message: error.message, retryable: false };
      await current.withHost(request(current.app).get(`/api/threads/${created.body.threadId}?activityDetail=full`))
        .expect(status, { error: expected });
      const response = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.threadId}/events?activityDetail=full`,
          ),
        )
        .expect(200);
      expect(response.text).toContain("event: thread-load-error");
      expect(response.text).toContain(JSON.stringify(expected));
      expect(response.text).not.toContain("event: thread-live");
      await vi.waitFor(() => expect(current.quietHubs.size).toBe(0));
    } finally {
      current.close();
    }
  });

  it("resumes the scoped application stream from an explicit retained cursor", async () => {
    const current = await fixture();
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const initial = await readFirstSseEvent(
        server,
        "/api/application/events",
      );
      const baseline = initial.data as {
        readonly eventId: string;
        readonly applicationGeneration: string;
      };
      const ownerHub = current.applicationHubs.application(current.owner);
      await vi.waitFor(() => expect(ownerHub.subscriberCount).toBe(0));
      const update = ownerHub.publish({
        type: "environment_upsert",
        generation: ownerHub.generation,
        environment: renamedEnvironment(1, current.environmentId),
      });
      const watermarkBeforeSnapshotRead = ownerHub.watermark;
      await current
        .withHost(request(current.app).get("/api/application/snapshot"))
        .expect(200);
      expect(ownerHub.watermark).toBe(watermarkBeforeSnapshotRead);

      const resumed = await readFirstSseEvent(
        server,
        `/api/application/events?replayCursor=${encodeURIComponent(baseline.eventId)}`,
      );
      expect(resumed).toMatchObject({ event: "application", data: update });

      const watermarkBeforeCursorlessRead = ownerHub.watermark;
      const cursorless = await readFirstSseEvent(
        server,
        "/api/application/events",
      );
      expect(cursorless).toMatchObject({
        event: "application",
        data: {
          eventId: ownerHub.eventIdAt(watermarkBeforeCursorlessRead),
          event: { type: "snapshot", snapshot: { environments: expect.arrayContaining([renamedEnvironment(1, current.environmentId)]) } },
        },
      });
      expect(ownerHub.watermark).toBe(watermarkBeforeCursorlessRead);

      for (let revision = 2; revision <= 500; revision++) ownerHub.publish({
        type: "environment_upsert", generation: ownerHub.generation,
        environment: renamedEnvironment(revision, current.environmentId),
      });
      const longGap = await readFirstSseEvent(server, `/api/application/events?replayCursor=${encodeURIComponent(baseline.eventId)}`,
      );
      expect(longGap).toMatchObject({ event: "application", data: {
        eventId: ownerHub.eventIdAt(ownerHub.watermark),
        event: { type: "snapshot", snapshot: { environments: expect.arrayContaining([renamedEnvironment(500, current.environmentId)]) } },
      },
      });

      const watermarkBeforeReplacement = ownerHub.watermark;
      const replaced = await readFirstSseEvent(
        server,
        "/api/application/events?handshake=authoritative_replacement",
      );
      expect(replaced).toMatchObject({
        event: "application",
        data: {
          eventId: ownerHub.eventIdAt(watermarkBeforeReplacement + 1),
          event: { type: "snapshot" },
        },
      });
      expect(ownerHub.watermark).toBe(watermarkBeforeReplacement + 1);
    } finally {
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("rejects malformed application replay queries before opening SSE", async () => {
    const current = await fixture();
    try {
      const validCursor = "10000000-0000-4000-8000-000000000001.1";
      for (const query of [
        "replayCursor=not-an-event-id",
        `replayCursor=${"a".repeat(241)}`,
        `replayCursor=${validCursor}&replayCursor=${validCursor}`,
        "handshake=fresh",
        "handshake=authoritative_replacement&handshake=authoritative_replacement",
        `replayCursor=${validCursor}&handshake=authoritative_replacement`,
        `replayCursor=${validCursor}&unexpected=yes`,
      ]) {
        await current
          .withHost(
            request(current.app).get(`/api/application/events?${query}`),
          )
          .expect(400);
      }
      expect(current.applicationHubs.retainedHubCount).toBe(0);
    } finally {
      current.close();
    }
  });

  it("uses a current runtime checkpoint for initial SSE without provider recapture", async () => {
    const current = await fixture();
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "New thread",
        })
        .expect(201);
      current.bindThread(created.body.threadId);

      const events = await readThreadSseHandshake(
        server,
        `/api/threads/${created.body.threadId}/events?activityDetail=full&diagnostics=thread_load`,
      );

      expect(events[0]).toEqual({
        event: "thread-handshake-diagnostic",
        data: {
          format: "sedes-thread-handshake-server-v1",
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
          routeSetupMilliseconds: expect.any(Number),
          runtimeAcquireMilliseconds: expect.any(Number),
          requestToHeadersMilliseconds: expect.any(Number),
        },
      });
      expect(events[1]).toMatchObject({
        event: "thread-checkpoint",
        data: {
          snapshot: { thread: { id: created.body.threadId } },
        },
      });
      expect(events[2]).toMatchObject({
        event: "thread-load-diagnostic",
        data: {
          format: "sedes-thread-load-server-v1",
          handshake: "current_checkpoint",
          turnCount: expect.any(Number),
          itemCount: expect.any(Number),
          snapshotFrameBytes: expect.any(Number),
        },
      });
      expect(events[3]).toEqual({ event: "thread-live", data: {} });

      const anchorEventId = (events[1]?.data as { readonly eventId?: string })
        .eventId;
      expect(anchorEventId).toEqual(expect.any(String));
      const hub = await current.loadBoundHub(created.body.threadId);
      const update = hub.publish({
        type: "run_state",
        generation: `projection-${created.body.threadId}`,
        state: "running",
      });
      const resumed = await readThreadSseHandshake(
        server,
        `/api/threads/${created.body.threadId}/events?activityDetail=full&diagnostics=thread_load&replayCursor=${encodeURIComponent(anchorEventId!)}`,
      );
      expect(resumed[0]).toMatchObject({
        event: "thread-handshake-diagnostic",
        data: { format: "sedes-thread-handshake-server-v1" },
      });
      expect(resumed.slice(1)).toEqual([
        {
          event: "thread",
          data: update,
        },
        {
          event: "thread-replay-diagnostic",
          data: {
            format: "sedes-thread-replay-server-v1",
            cursorSource: "explicit_query",
            outcome: "replayed",
            replayedEventCount: 1,
          },
        },
        { event: "thread-live", data: {} },
      ]);

      await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.threadId}/events?activityDetail=full&diagnostics=unknown`,
          ),
        )
        .expect(200)
        .expect((response) => {
          expect(response.text).toContain("event: thread-load-error");
          expect(response.text).toContain('\"code\":\"bad_request\"');
        });
      expect(current.runtimeEstablishmentCaptures).toHaveBeenCalledOnce();
      expect(current.runtimeReplacementCaptures).not.toHaveBeenCalled();
    } finally {
      await closeHttpTestServer(server);
      current.close();
    }
  });

  it("logs correlated bounded thread runtime acquisition diagnostics when enabled", async () => {
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const current = await fixture();
    const server = current.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Thread load diagnostic success",
        })
        .expect(201);
      current.bindThread(created.body.threadId);

      await readFirstSseEvent(
        server,
        `/api/threads/${created.body.threadId}/events?activityDetail=full`,
      );

      const records = consoleError.mock.calls.map(([record]) => String(record));
      const loadRecords = records.filter((record) =>
        record.startsWith("[delivery-thread-load] "),
      );
      expect(loadRecords).toHaveLength(2);
      expect(loadRecords[0]).toMatch(
        new RegExp(
          `^\\[delivery-thread-load\\] request=[0-9a-f-]+ thread=${created.body.threadId} phase=runtime_acquire_start route_ms=\\d+(?:\\.\\d+)?$`,
        ),
      );
      expect(loadRecords[1]).toMatch(
        new RegExp(
          `^\\[delivery-thread-load\\] request=[0-9a-f-]+ thread=${created.body.threadId} phase=runtime_acquire_complete ok=1 ms=\\d+(?:\\.\\d+)?$`,
        ),
      );
      expect(loadRecords[1]!.split(" request=")[1]!.split(" ")[0]).toBe(
        loadRecords[0]!.split(" request=")[1]!.split(" ")[0],
      );
      const streamRecords = records.filter((record) =>
        record.startsWith("[delivery-stream] "),
      );
      expect(streamRecords).toHaveLength(1);
      expect(streamRecords[0]).toMatch(
        new RegExp(
          `^\\[delivery-stream\\] thread=${created.body.threadId} open handshake=current_checkpoint ms=\\d+ snapshotBytes=\\d+$`,
        ),
      );
      await vi.waitFor(() => {
        const closeRecord = consoleError.mock.calls
          .map(([record]) => String(record))
          .find((record) =>
            record.startsWith(
              `[delivery-stream] thread=${created.body.threadId} close `,
            ),
          );
        expect(closeRecord).toMatch(
          new RegExp(
            `^\\[delivery-stream\\] thread=${created.body.threadId} close reason=client_closed live=1 pendingEvents=\\d+ pendingBytes=\\d+$`,
          ),
        );
      });
    } finally {
      await closeHttpTestServer(server);
      current.close();
      consoleError.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("returns a classified SSE error when a bound workspace is missing", async () => {
    const current = await fixture({
      runtimeAcquireError: new DomainError(
        "workspace_missing",
        "The workspace directory was moved or removed.",
      ),
    });
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Moved workspace",
        })
        .expect(201);
      current.bindThread(created.body.threadId);

      const response = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.threadId}/events?activityDetail=full`,
          ),
        )
        .expect(200)
        .expect("Content-Type", /text\/event-stream/);

      expect(response.text).toContain("event: thread-load-error");
      expect(response.text).toContain(
        JSON.stringify({
          format: "sedes-thread-load-error-v1",
          requestId: response.headers["x-request-id"],
          error: {
            code: "workspace_missing",
            message: "The workspace directory was moved or removed.",
            retryable: false,
          },
        }),
      );
      expect(response.text).not.toContain("thread-live");
    } finally {
      current.close();
    }
  });

  it("preserves retryability in a transient runtime load error", async () => {
    const current = await fixture({
      runtimeAcquireError: new BackendError({
        category: "overloaded",
        retryable: true,
        crossedSubmissionBoundary: false,
        safeMessage: "The backend is temporarily overloaded.",
        backendCode: "private_overload_code",
      }),
    });
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Transient runtime failure",
        })
        .expect(201);
      current.bindThread(created.body.threadId);

      const response = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.threadId}/events?activityDetail=full`,
          ),
        )
        .expect(200);
      expect(response.text).toContain(
        JSON.stringify({
          format: "sedes-thread-load-error-v1",
          requestId: response.headers["x-request-id"],
          error: {
            code: "backend_overloaded",
            message: "The backend is temporarily overloaded.",
            retryable: true,
          },
        }),
      );
      expect(response.text).not.toContain("private_overload_code");
      expect(response.text).not.toContain("thread-live");
    } finally {
      current.close();
    }
  });

  it("logs safe correlated runtime acquisition failures without exception content", async () => {
    const activitySecret = "provider prompt and /private/provider/path";
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const primaryError = new BackendError({
      category: "unavailable",
      retryable: false,
      crossedSubmissionBoundary: false,
      safeMessage: "This thread is too large to display safely.",
      backendCode: "history_too_large",
    });
    const current = await fixture({
      runtimeAcquireError: new AggregateError(
        [primaryError, new Error(activitySecret)],
        "Runtime acquisition and cleanup failed.",
        { cause: primaryError },
      ),
    });
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Thread load diagnostic failure",
        })
        .expect(201);
      current.bindThread(created.body.threadId);

      const response = await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.threadId}/events?activityDetail=full`,
          ),
        )
        .expect(200)
        .expect("Content-Type", /text\/event-stream/);

      const event = /^event: (.+)$/m.exec(response.text)?.[1];
      const data = JSON.parse(
        /^data: (.+)$/m.exec(response.text)?.[1] ?? "null",
      ) as unknown;
      expect(event).toBe("thread-load-error");
      expect(data).toEqual({
        format: "sedes-thread-load-error-v1",
        requestId: response.headers["x-request-id"],
        error: {
          code: "backend_unavailable",
          message: "This thread is too large to display safely.",
          retryable: false,
        },
      });
      expect(response.text).not.toContain("thread-live");
      expect(response.text).not.toContain(activitySecret);

      const records = consoleError.mock.calls.map(([record]) => String(record));
      expect(records).toHaveLength(2);
      expect(records[0]).toContain(
        `request=${response.headers["x-request-id"]} thread=${created.body.threadId} phase=runtime_acquire_start`,
      );
      expect(records[1]).toContain(
        `request=${response.headers["x-request-id"]} thread=${created.body.threadId} phase=runtime_acquire_complete ok=0`,
      );
      expect(records[1]).toContain(
        "AggregateError[count=2,errors=BackendError[category=unavailable,code=history_too_large,retryable=0]|Error[code=unavailable]]",
      );
      expect(records.join("\n")).not.toContain(activitySecret);
      expect(records.join("\n")).not.toContain("/private/provider/path");
    } finally {
      current.close();
      consoleError.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("keeps thread runtime acquisition diagnostics silent when disabled", async () => {
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const current = await fixture({
      runtimeAcquireError: new Error("thread_runtime_failure_secret"),
    });
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Thread load diagnostics disabled",
        })
        .expect(201);
      current.bindThread(created.body.threadId);

      await current
        .withHost(
          request(current.app).get(
            `/api/threads/${created.body.threadId}/events?activityDetail=full`,
          ),
        )
        .expect(200)
        .expect((response) => {
          expect(response.text).toContain("event: thread-load-error");
          expect(response.text).toContain('\"code\":\"internal_error\"');
          expect(response.text).not.toContain("thread_runtime_failure_secret");
        });

      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      current.close();
      consoleError.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("serves the bounded tool-client management contract with no-store responses", async () => {
    const clientId = "11111111-1111-4111-8111-111111111111";
    const requestId = "22222222-2222-4222-8222-222222222222";
    const environmentId = "019196f7-a0a8-7bc4-a89b-8cf013978405";
    const client: ToolClient = {
      id: clientId,
      creationRequestId: requestId,
      name: "External CLI",
      state: "enabled",
      availability: "available",
      toolIds: ["thread.status"],
      tools: [{ id: "thread.status", available: true }],
      defaultEnvironmentId: environmentId,
      allowedEnvironmentIds: [environmentId],
      environments: [{ id: environmentId, available: true }],
      defaultWorkspaceId: null,
      defaultWorkspaceAvailable: null,
      defaultThreadId: null,
      defaultThreadAvailable: null,
      policyRevision: 1,
      credentialGeneration: 1,
      createdAt: "2026-08-15T12:00:00.000Z",
      updatedAt: "2026-08-15T12:00:00.000Z",
      lastUsedAt: null,
      revokedAt: null,
    };
    const credential = `hatc1_${clientId}_1_${"A".repeat(43)}`;
    const agentTools = unavailableAgentToolRouterDependencies();
    const options = vi.fn(() => ({
      environments: [
        {
          id: environmentId,
          label: "Local",
          kind: "local" as const,
          available: true,
        },
      ],
      groups: [
        {
          id: "threads",
          label: "Threads",
          description: "Thread tools",
          order: 10,
          tools: [
            {
              id: "thread.status",
              label: "Thread status",
              description: "Reads current thread status.",
              order: 10,
              effects: {
                application: "read" as const,
                modelUsage: "none" as const,
                external: "none" as const,
              },
              available: true,
            },
          ],
        },
      ],
    }));
    const list = vi.fn(() => ({ items: [client] }));
    const get = vi.fn(() => client);
    const createForManagement = vi
      .fn()
      .mockReturnValueOnce({ client, credential })
      .mockImplementationOnce(() => {
        throw new ToolClientCreationConflictError(client);
      });
    const replaceForManagement = vi.fn(() => ({
      ...client,
      state: "disabled" as const,
      policyRevision: 2,
    }));
    const rotateForManagement = vi.fn(() => ({
      client: { ...client, policyRevision: 2, credentialGeneration: 2 },
      credential: `hatc1_${clientId}_2_${"B".repeat(43)}`,
    }));
    const revokeForManagement = vi.fn(() => ({
      ...client,
      state: "revoked" as const,
      availability: "available" as const,
      toolIds: [],
      tools: [],
      defaultEnvironmentId: null,
      allowedEnvironmentIds: [],
      environments: [],
      policyRevision: 2,
      revokedAt: "2026-08-15T12:01:00.000Z",
    }));
    Object.assign(agentTools.clients, {
      options,
      list,
      get,
      createForManagement,
      replaceForManagement,
      rotateForManagement,
      revokeForManagement,
    });
    const current = await fixture({ agentTools });
    const noStore = (response: request.Response) => {
      expect(response.headers["cache-control"]).toBe("no-store");
    };
    try {
      await current
        .withHost(request(current.app).get("/api/tool-clients/options"))
        .expect(200)
        .expect(noStore);
      await current
        .withHost(
          request(current.app).get(
            `/api/tool-clients?creationRequestId=${requestId}`,
          ),
        )
        .expect(200)
        .expect(noStore);
      expect(list).toHaveBeenCalledWith(current.owner, {
        creationRequestId: requestId,
        pageSize: 50,
      });
      await current
        .withHost(request(current.app).get(`/api/tool-clients/${clientId}`))
        .expect(200)
        .expect(noStore)
        .expect(({ body }) => expect(body).toEqual(client));
      expect(get).toHaveBeenCalledWith(current.owner, clientId);
      await current
        .withHost(
          request(current.app).get(
            `/api/tool-clients?creationRequestId=${requestId}&cursor=cursor`,
          ),
        )
        .expect(400)
        .expect(noStore);
      await current
        .withHost(request(current.app).get("/api/tool-clients/not-a-client"))
        .expect(400)
        .expect(noStore);
      const createBody = {
        requestId,
        name: "External CLI",
        toolIds: ["thread.status"],
        defaultEnvironmentId: environmentId,
        allowedEnvironmentIds: [environmentId],
      };
      await current
        .mutate(request(current.app).post("/api/tool-clients"))
        .send(createBody)
        .expect(201)
        .expect(noStore)
        .expect(({ body }) => expect(body).toEqual({ client, credential }));
      await current
        .mutate(request(current.app).post("/api/tool-clients"))
        .send(createBody)
        .expect(409)
        .expect(noStore)
        .expect(({ body }) => expect(body.client).toEqual(client));
      await current
        .mutate(request(current.app).put(`/api/tool-clients/${clientId}`))
        .send({
          name: "External CLI",
          toolIds: ["thread.status"],
          defaultEnvironmentId: environmentId,
          allowedEnvironmentIds: [environmentId],
          enabled: false,
          expectedRevision: 1,
        })
        .expect(200)
        .expect(noStore)
        .expect(({ body }) => expect(body.state).toBe("disabled"));
      await current
        .mutate(
          request(current.app).post(`/api/tool-clients/${clientId}/rotate`),
        )
        .send({ expectedRevision: 1 })
        .expect(200)
        .expect(noStore)
        .expect(({ body }) => expect(body.client.credentialGeneration).toBe(2));
      await current
        .mutate(
          request(current.app).post(`/api/tool-clients/${clientId}/revoke`),
        )
        .send({ expectedRevision: 1 })
        .expect(200)
        .expect(noStore)
        .expect(({ body }) => expect(body.state).toBe("revoked"));
      await current
        .withHost(request(current.app).post("/api/tool-clients"))
        .send(createBody)
        .expect(403)
        .expect(noStore);
      expect(options).toHaveBeenCalledWith(current.owner);
    } finally {
      current.close();
    }
  });

  it("rejects malformed thread replay queries before acquiring a bound runtime", async () => {
    const current = await fixture();
    try {
      const workspace = await current
        .mutate(request(current.app).post("/api/workspaces/open"))
        .send({
          environmentId: current.environmentId,
          path: current.workspacePath,
          project: { kind: "new", name: "workspace" },
        })
        .expect(201);
      const created = await current
        .mutate(request(current.app).post("/api/threads"))
        .send({
          workspaceId: workspace.body.id,
          configuration: { kind: "custom", targetId: current.profile.id },
          executionWorkspace: { kind: "direct" },
          title: "Replay validation",
        })
        .expect(201);
      current.bindThread(created.body.threadId);
      const validCursor = "10000000-0000-4000-8000-000000000001.1";

      for (const query of [
        "activityDetail=full&replayCursor=not-an-event-id",
        `activityDetail=full&replayCursor=${"a".repeat(241)}`,
        `activityDetail=full&replayCursor=${validCursor}&replayCursor=${validCursor}`,
        `activityDetail=full&replayCursor=${validCursor}&unexpected=yes`,
        "activityDetail=full&diagnostics=unknown",
      ]) {
        await current
          .withHost(
            request(current.app).get(
              `/api/threads/${created.body.threadId}/events?${query}`,
            ),
          )
          .expect(200)
          .expect((response) => {
            expect(response.text).toContain("event: thread-load-error");
            expect(response.text).toContain('\"code\":\"bad_request\"');
          });
      }

      expect(current.runtimeEstablishmentCaptures).not.toHaveBeenCalled();
      expect(current.runtimeReplacementCaptures).not.toHaveBeenCalled();
    } finally {
      current.close();
    }
  });
});
