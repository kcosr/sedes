import { ConversationActorManager, type AuthoritativeCompletionObserver } from "../../src/server/conversations/conversation-actor-manager.js";
import type { ExecutionEnvironmentProvider } from "../../src/server/execution/contracts.js";
import { CodexGoalRecoveryReceipts } from "../../src/server/backends/codex/codex-goal-recovery-receipts.js";
import { largeDirectInputText } from "../support/large-direct-input.js";
import { readConversationHistory } from "../helpers/read-conversation-history.js";
import { historyConversationHandle } from "../../src/server/conversations/history-conversation-handle.js";
import { usageSubagentRecoveryIndexesMigration } from "../../src/server/db/migrations/114-usage-subagent-recovery-indexes.js";
import Database from "better-sqlite3";
import { durableUsageAccountingMigration } from "../../src/server/db/migrations/110-durable-usage-accounting.js";
import { usageSubagentsMigration } from "../../src/server/db/migrations/112-usage-subagents.js";
import { usageTimelineMigration } from "../../src/server/db/migrations/113-usage-timeline.js";
import { usageGapSessionScopeMigration } from "../../src/server/db/migrations/111-usage-gap-session-scope.js";
import { UsageService } from "../../src/server/usage/usage-service.js";
import { applicationTurnIdForBackendTurn } from "../../src/server/conversations/conversation-projector.js";
import { type UsageSink, type UsageObservation, NO_USAGE_SINK } from "../../src/server/usage/contracts.js";
import { RetainedRuntimeLifecycle } from "../../src/server/backends/retained-runtime-lifecycle.js";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import type {
  BackendConversationEvent,
  SequencedBackendEvent,
} from "../../src/shared/protocol/backend.js";
import { MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES, serializedUtf8Bytes } from "../../src/shared/protocol/payload.js";
import type {
  AgentBackendInstance,
  AgentConnectionProfile,
  ConversationBinding,
  ConversationHandle,
} from "../../src/server/backends/contracts.js";
import { BackendError } from "../../src/server/backends/contracts.js";
import { MAXIMUM_RESIDENT_OPERATION_RECEIPTS } from "../../src/server/backends/bounded-receipts.js";
import { USER_FORK_CONTEXT_BOUNDARY } from "../../src/server/backends/fork-context-boundary.js";
import {
  CODEX_C1_MAX_ITEMS_PER_TURN,
  codexThreadReadMethod,
  codexThreadResumeMethod,
  type CodexThread,
  type CodexTurn,
} from "../../src/server/backends/codex/codex-c1-protocol.js";
import {
  CodexSharedClientFacade,
  type CodexPersistentSessionAccess,
  type CodexReadyClientGeneration,
} from "../../src/server/backends/codex/codex-client-facade.js";
import {
  CodexConversationBackendDriver,
  CodexConversationOwnershipRegistry,
} from "../../src/server/backends/codex/codex-conversation-driver.js";
import {
  CodexConversationHandle,
  type CodexExecutionSettingsProvider,
} from "../../src/server/backends/codex/codex-conversation-handle.js";
import { codexObservedExecutionSettings } from "../../src/server/backends/codex/codex-observed-execution-settings.js";
import { serializeCodexSubmissionRetryAnchor } from "../../src/server/backends/codex/codex-submission-retry-anchor.js";
import type { CodexForkSettingsEligibility } from "../../src/server/backends/codex/codex-fork-settings-eligibility.js";
import {
  codexClientUserMessageId,
  codexForkContextBoundaryHookRunId,
  codexForkCreationMarker,
  codexSubmissionReconciliationClientUserMessageIds,
} from "../../src/server/backends/codex/codex-submission-correlation.js";
import { codexBackendTurnId } from "../../src/server/backends/codex/codex-history-projector.js";
import { CodexBackendDriverFactory } from "../../src/server/backends/codex/codex-driver-factory.js";
import {
  compileBackendModelPolicy,
  type BackendModelPolicy,
  type CompiledBackendModelPolicy,
} from "../../src/server/backends/model-policy.js";
import { CodexServerRequestRouter } from "../../src/server/backends/codex/codex-server-request-router.js";
import { CodexGoalSessionRegistry } from "../../src/server/backends/codex/codex-goal-session.js";
import { CODEX_GOAL_FEATURE_REF } from "../../src/server/backends/codex/codex-goal-feature.js";
import { CodexFastModeSessionRegistry } from "../../src/server/backends/codex/codex-fast-mode-session.js";
import { CodexExecutionSettingsRepositoryAdapter } from "../../src/server/backends/codex/codex-backend-module.js";
import { CodexThreadActionPersistence } from "../../src/server/backends/codex/codex-thread-action-persistence.js";
import {
  CodexThreadExecutionSettingsRepository,
  type CodexExecutionSettingsTuple,
} from "../../src/server/backends/codex/codex-thread-execution-settings-repository.js";
import { CodexHistoryReader } from "../../src/server/backends/codex/codex-history-reader.js";
import { ProviderFeatureMutationRepository } from "../../src/server/db/repositories/provider-feature-mutation-repository.js";
import { CodexManagedTuiController } from "../../src/server/backends/codex/codex-managed-tui-controller.js";
import { CodexRuntimeManagedTuiRegistry } from "../../src/server/backends/codex/runtime/codex-runtime-managed-tui.js";
import type { SidecarRuntimeChannel } from "../../src/server/sidecar/runtime-channel.js";
import type { SidecarRuntimeBody } from "../../src/server/sidecar/runtime-body-channel.js";
import {
  codexSkillId,
  type CodexComposerSkillPreferenceReader,
} from "../../src/server/backends/codex/codex-skills.js";
import { inspectCodexContextExcerptCarrier } from "../../src/server/backends/codex/codex-context-excerpts.js";
import { inspectStagedAttachmentManifest } from "../../src/server/backends/staged-attachment-manifest.js";
import {
  parseCodexBindingDetail,
  serializeCodexBindingDetail,
} from "../../src/server/backends/codex/codex-binding-codec.js";
import type {
  CodexInboundServerRequest,
  CodexRpcMethod,
  CodexRpcRequestOptions,
  CodexRpcRequestReceipt,
  CodexRpcUndecodableNotification,
} from "../../src/server/backends/codex/rpc/codex-rpc-client.js";
import { CODEX_RPC_UNDECODABLE_NOTIFICATION_CODE } from "../../src/server/backends/codex/rpc/codex-rpc-client.js";
import {
  CodexRpcDeliveryError,
  CodexRpcProtocolError,
  CodexRpcRemoteError,
} from "../../src/server/backends/codex/rpc/errors.js";
import { ConversationProjector } from "../../src/server/conversations/conversation-projector.js";
import { ConversationActor } from "../../src/server/conversations/conversation-actor.js";
import type { ComposerAttachmentDeliveryService } from "../../src/server/composer-attachments/composer-attachment-delivery-service.js";
import type { OutputArtifactPublisher } from "../../src/server/output-artifacts/contracts.js";
import { renderTaskContextsForModel } from "../../src/server/conversations/delivery-input-projection.js";
import { codexTaskContextCarrier } from "../../src/server/backends/codex/codex-task-contexts.js";
import { parseStoredTaskContexts } from "../../src/server/db/composer-tasks-json.js";
import {
  unavailableCodexAgentToolCliEnvironmentProvider,
  type CodexAgentToolCliEnvironmentProvider,
} from "../../src/server/backends/codex/codex-agent-tool-cli-environment.js";
import {
  CodexAppServerBindingError,
  decodeCodexServerNotificationEnvelope,
  decodeCodexServerNotificationParams,
  decodeCodexServerRequestParams,
  type CodexServerRequestMethod,
} from "../../src/server/provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import { createInMemoryOutputArtifactPublisher } from "../helpers/output-artifact-publisher.js";
import * as codexBindingModule from "../../src/server/provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import { codexServerNotificationRegistry } from "../../src/server/provider-protocol/bindings/codex-app-server/generated/0.172.0/route-registry.js";

const scope = { tenantId: "tenant-1", principalId: "principal-1" };
const instance: AgentBackendInstance = {
  id: "codex-1",
  tenantId: scope.tenantId,
  kind: "codex_app_server",
  label: "Codex",
  enabled: true,
  configurationRevision: 1,
  protocolRelease: "0.172.0",
};
const toolProvenanceKey = new Uint8Array(32).fill(0x43);
const agentToolSourceCapability =
  "m3-test-capability-7Qx2P9vK4nR8sT6wY1aD5fH0jL3cB";
const scrubbedAgentToolShellEnvironmentPolicy = {
  exclude: [
    "SEDES_AGENT_TOOL_ENDPOINT",
    "SEDES_AGENT_TOOL_SOURCE_CAPABILITY",
    "SEDES_AGENT_TOOL_CLIENT_TOKEN",
    "SEDES_AGENT_TOOL_CLI_MODE",
  ],
};
const catalogModelPolicy = compileBackendModelPolicy(
  { type: "catalog" },
  "model_effort",
);
const taskContext = {
  id: "84f9a3b0-9c14-456d-b08d-58d325d869d0",
  scope: { kind: "global" as const },
  title: "Add prompt from tasks should include ID",
  details: "Preserve exact task identity.",
  pinned: false,
  files: ["/workspace/src/client/components/tasks/TasksPanel.tsx"],
  completedAt: null,
  revision: 7,
  createdAt: "2026-08-11T12:00:00.000Z",
  updatedAt: "2026-08-11T13:00:00.000Z",
};
const stagedAttachment = {
  id: "a66788c8-d80d-49f5-846d-e18dc8e925a4",
  kind: "file" as const,
  fileName: "task-notes.txt",
  mediaType: "application/octet-stream" as const,
  byteSize: 128,
  sha256: "a".repeat(64),
  agentPath: "/workspace/.sedes-attachments/task-notes.txt",
};
const generatedPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const changedGeneratedPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const connection = connectionProfile("profile-1", "template-1");
const workspace = {
  authorityRevision: 1,
  summary: {
    id: "workspace-1",
    environmentId: "environment-1",
    displayName: "Workspace",
    displayPath: "/workspace",
    availability: "available" as const,
    trustState: "trusted" as const,
    revision: 1,
  },
  canonicalPath: "/workspace",
};

function connectionProfile(
  id: string,
  templateId: string,
): AgentConnectionProfile {
  return {
    id,
    tenantId: scope.tenantId,
    ownerPrincipalId: scope.principalId,
    templateId,
    kind: "codex_app_server",
    backendInstanceId: instance.id,
    executionEnvironmentId: "environment-1",
    label: id,
    enabled: true,
    configurationRevision: 1,
  };
}

function nativeTurn(index: number) {
  return {
    id: `turn-${index}`,
    items: [
      {
        type: "userMessage" as const,
        id: `item-${index}`,
        clientId: null,
        content: [
          {
            type: "text" as const,
            text: `message ${index}`,
            text_elements: [],
          },
        ],
      },
    ],
    rootTurnId: null,
    itemsView: "full" as const,
    status: "completed" as const,
    error: null,
    startedAt: 1_700_000_000 + index,
    completedAt: 1_700_000_001 + index,
    durationMs: 1_000,
  };
}

function nativeCommandTurn(index: number) {
  return {
    ...nativeTurn(index),
    items: [
      ...nativeTurn(index).items,
      {
        type: "commandExecution" as const,
        id: `command-${index}`,
        pluginId: null,
        scriptPath: null,
        command: "npm test",
        cwd: "/workspace",
        processId: "4242",
        source: "agent" as const,
        status: "completed" as const,
        commandActions: [],
        aggregatedOutput: "all tests passed",
        exitCode: 0,
        durationMs: 250,
      },
    ],
  };
}

function nativeGeneratedImage(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    type: "imageGeneration" as const,
    generationId: null,
    id: "generated-image-1",
    status: "completed" as const,
    revisedPrompt: "A tiny blue square",
    result: generatedPngBase64,
    transparentBackground: false,
    failure: null,
    savedPath: "/provider/private/generated.png",
    ...overrides,
  };
}

function nativeThread(
  overrides: Readonly<Record<string, unknown>> = {},
): CodexThread {
  return codexThreadReadMethod.decodeResult({
    thread: {
      environments: null,
      originator: null,
      daybreakEnabled: null,
      id: "thread-1",
      extra: {},
      sessionId: "session-1",
      forkedFromId: null,
      parentThreadId: null,
      attachedToThreadId: null,
      preview: "A thread",
      ephemeral: false,
      section: null,
      sectionEnteredAt: null,
      projectId: null,
      historyMode: "legacy",
      modelProvider: "openai",
      model: null,
      reasoningEffort: null,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_100,
      recencyAt: 1_700_000_100,
      status: { type: "idle" },
      path: "/private/rollout.jsonl",
      cwd: "/workspace",
      cliVersion: "0.172.0",
      source: "appServer",
      canAcceptDirectInput: true,
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: "Fixture",
      turns: [nativeTurn(0)],
      ...overrides,
    },
  }).thread;
}

function legacySubmissionRetryAnchor(thread: CodexThread): string {
  const current = serializeCodexSubmissionRetryAnchor(thread);
  const prefix = "codex-retry-anchor:";
  const anchor = JSON.parse(
    Buffer.from(current.slice(prefix.length), "base64url").toString("utf8"),
  ) as { terminalIdentityDigest: string };
  const terminal = thread.turns.at(-1);
  const hash = createHash("sha256").update(
    "harness.codex-terminal-identity.v1\0",
  );
  if (!terminal) {
    anchor.terminalIdentityDigest = hash.update("empty").digest("base64url");
  } else {
    hash
      .update(terminal.id)
      .update("\0")
      .update(terminal.status)
      .update("\0")
      .update(terminal.error?.message ?? "");
    for (const item of terminal.items) {
      hash
        .update("\0")
        .update(item.type)
        .update("\0")
        .update(item.id)
        .update("\0");
      if ("status" in item && typeof item.status === "string") {
        hash.update(item.status);
      }
    }
    anchor.terminalIdentityDigest = hash.digest("base64url");
  }
  return `${prefix}${Buffer.from(JSON.stringify(anchor), "utf8").toString("base64url")}`;
}

function overLimitNativeThread(): CodexThread {
  return nativeThread({
    turns: Array.from({ length: 1_001 }, (_, turnIndex) => ({
      ...nativeTurn(turnIndex),
      items: Array.from({ length: 11 }, (_, itemIndex) => ({
        ...nativeTurn(turnIndex).items[0],
        id: `item-${turnIndex}-${itemIndex}`,
        content: [
          {
            type: "text" as const,
            text: `${turnIndex}:${itemIndex}:${"x".repeat(1_400)}`,
            text_elements: [],
          },
        ],
      })),
    })),
  });
}

function resumeResult(thread = nativeThread()) {
  return {
    disabledPluginIds: [],
    collaborationMode: null,
    thread,
    model: "gpt-5.6",
    modelProvider: "openai",
    serviceTier: "default",
    cwd: thread.cwd,
    runtimeWorkspaceRoots: [thread.cwd],
    instructionSources: [],
    approvalPolicy: "never" as const,
    approvalsReviewer: "user" as const,
    sandbox: { type: "readOnly" as const, networkAccess: false },
    activePermissionProfile: {
      id: ":read-only",
      extends: null,
    },
    reasoningEffort: "low",
    multiAgentMode: "explicitRequestOnly" as const,
    initialTurnsPage: null,
    turnsBackwardsCursor: null,
    itemsBackwardsCursor: null,
  };
}

/** The actor's `latest_completed` selection: the newest completed turn it resolved. */
function latestCompleted(nativeTurnId: string) {
  return { kind: "latest_completed" as const, backendTurnId: codexBackendTurnId("thread-1", nativeTurnId) };
}

function paginatedThread(
  overrides: Readonly<Record<string, unknown>> = {},
): CodexThread {
  return nativeThread({ historyMode: "paginated", turns: [], ...overrides });
}

function notLoadedTurn(index: number) {
  return { ...nativeTurn(index), items: [], itemsView: "notLoaded" as const };
}

function paginatedResumeResult(input: {
  readonly shells: readonly CodexTurn[];
  readonly nextCursor?: string | null;
  readonly thread?: CodexThread;
  readonly itemsBackwardsCursor?: string | null;
}) {
  const thread = input.thread ?? paginatedThread();
  const hasDurableHistory = input.shells.some(
    ({ status }) => status !== "inProgress",
  );
  const backwardsCursor = hasDurableHistory ? "turns-head" : null;
  return {
    ...resumeResult(thread),
    thread,
    initialTurnsPage: {
      data: input.shells,
      nextCursor: input.nextCursor ?? null,
      backwardsCursor,
    },
    turnsBackwardsCursor: backwardsCursor,
    itemsBackwardsCursor:
      input.itemsBackwardsCursor === undefined
        ? hasDurableHistory
          ? "item-head"
          : null
        : input.itemsBackwardsCursor,
  };
}

function paginatedItems(index: number) {
  return {
    data: nativeTurn(index).items.map((item) => ({
      startedAtMs: null,
      completedAtMs: null,
      turnId: `turn-${index}`,
      item,
    })),
    nextCursor: null,
    backwardsCursor: "item-head",
  };
}

function timedPaginatedItems(index: number) {
  return {
    ...paginatedItems(index),
    data: paginatedItems(index).data.map(entry => ({
      ...entry, startedAtMs: 1_700_000_002_000, completedAtMs: 1_700_000_002_500,
    })),
  };
}

function hiddenBoundaryTurn(index: number): CodexTurn {
  return {
    ...notLoadedTurn(index),
    id: `hidden-boundary-${index}`,
  };
}

function hiddenBoundaryItems(index: number) {
  return {
    data: [
      {
        startedAtMs: null,
        completedAtMs: null,
        turnId: `hidden-boundary-${index}`,
        item: {
          type: "hookPrompt" as const,
          id: `hidden-boundary-item-${index}`,
          fragments: [
            {
              text: USER_FORK_CONTEXT_BOUNDARY.content,
              hookRunId: codexForkContextBoundaryHookRunId({
                toolProvenanceKey,
                tenantId: scope.tenantId,
                principalId: scope.principalId,
                backendInstanceId: instance.id,
                nativeThreadId: "thread-1",
                correlationAncestorThreadIds: [],
                applicationOperationId: `hidden-boundary-${index}`,
              }),
            },
          ],
        },
      },
    ],
    nextCursor: null,
    backwardsCursor: "item-head",
  };
}

function enqueueCompleteLegacyRead(
  harness: RpcHarness,
  thread: CodexThread,
): void {
  harness.enqueue(
    "thread/read",
    { thread: { ...thread, turns: [] } },
    { thread },
  );
}

function threadStartResult(thread = paginatedThread()) {
  const {
    initialTurnsPage: _initialTurnsPage,
    turnsBackwardsCursor: _turnsBackwardsCursor,
    itemsBackwardsCursor: _itemsBackwardsCursor,
    collaborationMode: _collaborationMode,
    ...result
  } = resumeResult(thread);
  return result;
}

function attestedServerRequest<Method extends CodexServerRequestMethod>(
  request: Omit<CodexInboundServerRequest<Method>, "params"> & {
    readonly params: unknown;
  },
): CodexInboundServerRequest<Method> {
  return {
    ...request,
    params: decodeCodexServerRequestParams(request.method, request.params),
  };
}

function nativeModel(overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    id: "gpt-5.6",
    model: "gpt-5.6",
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    displayName: "GPT-5.6",
    description: "General-purpose model",
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast" },
      { reasoningEffort: "high", description: "Thorough" },
    ],
    defaultReasoningEffort: "low",
    inputModalities: ["text"],
    supportsPersonality: false,
    multiAgentVersion: null,
    additionalSpeedTiers: [],
    serviceTiers: [],
    defaultServiceTier: null,
    isDefault: true,
    ...overrides,
  };
}

function nativeSkillCatalog(name: string, cwd = "/workspace") {
  return { data: [{ cwd, skills: [{ name, description: `Run ${name}`,
    path: `${cwd}/.agents/skills/${name}/SKILL.md`, scope: "repo", enabled: true }], errors: [] }] };
}

function fastModeFeatures(enabled: boolean, ultrafastEnabled = enabled) {
  return {
    data: [{
      name: "ultrafast_mode", stage: "stable", displayName: "Ultrafast mode", description: null, announcement: null, enabled: ultrafastEnabled, defaultEnabled: false,
    }, {
      name: "fast_mode",
      stage: "stable",
      displayName: "Fast mode",
      description: null,
      announcement: null,
      enabled,
      defaultEnabled: false,
    }],
    nextCursor: null,
  };
}

function binding(
  profile = connection,
  threadId = "thread-1",
): ConversationBinding {
  return {
    tenantId: scope.tenantId,
    ownerPrincipalId: scope.principalId,
    applicationThreadId: `application-${profile.id}`,
    backendConversationId: threadId,
    backendInstanceId: instance.id,
    connectionProfileId: profile.id,
    executionEnvironmentId: profile.executionEnvironmentId,
    createdAt: "2026-07-31T00:00:00.000Z",
  };
}

type QueuedResponse =
  | unknown
  | ((params: unknown, harness: RpcHarness) => unknown | Promise<unknown>);

class RpcHarness {
  generation = 1;
  sequence = 0;
  /** Overrides for the unqueued default `model/list` model. */
  defaultModelOverrides: Readonly<Record<string, unknown>> = {};
  readonly calls: { method: string; params: unknown }[] = [];
  readonly requestOptions: {
    method: string;
    options: CodexRpcRequestOptions;
  }[] = [];
  readonly queues = new Map<string, QueuedResponse[]>();
  readonly afterReceipt = new Map<
    string,
    ((receiptSequence: number) => void)[]
  >();
  readonly retirements: number[] = [];
  readonly facade: CodexSharedClientFacade;
  initialization?: Promise<void>;
  readonly serverRequests = new CodexServerRequestRouter();
  readonly readyClient: CodexReadyClientGeneration;

  constructor(persistentSessions?: CodexPersistentSessionAccess, residency?: RetainedRuntimeLifecycle) {
    const harness = this;
    this.readyClient = {
      get generation() {
        return harness.generation;
      },
      async request<Params, Result>(
        specification: CodexRpcMethod<Params, Result>,
        params: Params,
        options: CodexRpcRequestOptions,
      ): Promise<Result> {
        harness.requestOptions.push({ method: specification.method, options });
        const generation = harness.generation;
        return await harness.execute(specification, params, generation);
      },
      async requestWithReceipt<Params, Result>(
        specification: CodexRpcMethod<Params, Result>,
        params: Params,
        options: CodexRpcRequestOptions,
      ): Promise<CodexRpcRequestReceipt<Result>> {
        harness.requestOptions.push({ method: specification.method, options });
        const generation = harness.generation;
        const result = await harness.execute(specification, params, generation);
        const inboundSequence = ++harness.sequence;
        harness.afterReceipt.get(specification.method)?.shift()?.(
          inboundSequence,
        );
        return { result, generation, inboundSequence };
      },
    };
    this.facade = new CodexSharedClientFacade({
      pendingInitialization: () => this.initialization,
      ...(residency ? { residency } : {}),
      ...(persistentSessions ? { persistentSessions } : {}),
      current: () => this.readyClient,
      latestGeneration: () => this.generation,
      retireGeneration: async (generation) => {
        this.retirements.push(generation);
        if (generation === this.generation) {
          this.lifecycle("unavailable", generation);
        }
      },
    });
    this.facade.updateLifecycle({
      state: "ready",
      generation: this.generation,
    });
    this.serverRequests.activateGeneration(this.generation);
  }

  enqueue(method: string, ...responses: QueuedResponse[]): void {
    const queue = this.queues.get(method) ?? [];
    queue.push(...responses);
    this.queues.set(method, queue);
  }

  after(method: string, callback: (receiptSequence: number) => void): void {
    const queue = this.afterReceipt.get(method) ?? [];
    queue.push(callback);
    this.afterReceipt.set(method, queue);
  }

  lifecycle(
    state:
      | "unavailable"
      | "starting"
      | "reconciling"
      | "ready"
      | "circuit_open"
      | "closing"
      | "closed",
    generation = this.generation,
  ): void {
    const previousGeneration = this.generation;
    if (state === "ready" && generation > previousGeneration) {
      this.serverRequests.activateGeneration(generation);
    } else if (
      state === "unavailable" ||
      state === "circuit_open" ||
      state === "closing" ||
      state === "closed"
    ) {
      this.serverRequests.invalidateGeneration(
        previousGeneration,
        "fake_codex_generation_unavailable",
      );
    }
    this.generation = generation;
    this.facade.updateLifecycle({ state, generation });
  }

  notify(
    method:
      | "thread/tokenUsage/updated"
      | "thread/status/changed"
      | "thread/settings/updated"
      | "warning"
      | "modelProvider/authRecoveryStarted"
      | "modelProvider/authRecoveryCompleted"
      | "turn/moderationMetadata"
      | "model/verification"
      | "model/safetyBuffering/updated"
      | "thread/prediction/updated"
      | "thread/readState/changed"
      | "thread/section/changed"
      | "model/rerouted"
      | "thread/compacted"
      | "thread/goal/cleared"
      | "thread/goal/updated"
      | "skills/changed"
      | "mcpServer/startupStatus/updated"
      | "thread/started"
      | "turn/started"
      | "turn/completed"
      | "turn/diff/updated"
      | "turn/plan/updated"
      | "item/started"
      | "item/completed"
      | "item/agentMessage/delta"
      | "item/plan/delta"
      | "item/commandExecution/outputDelta"
      | "item/fileChange/outputDelta"
      | "item/fileChange/patchUpdated"
      | "item/mcpToolCall/progress"
      | "item/reasoning/summaryPartAdded"
      | "item/reasoning/summaryTextDelta"
      | "item/reasoning/textDelta"
      | "error"
      | "serverRequest/resolved",
    params: unknown,
    sequence = ++this.sequence,
    attest = true,
  ): void {
    let attestedParams = params;
    try {
      if (!attest) throw new Error("test_fixture_unattested");
      attestedParams = decodeCodexServerNotificationEnvelope(method, params);
    } catch {
      // Deliberately malformed fixtures still reach the semantic consumer so
      // tests can prove missing structural attestation fails closed.
    }
    this.facade.forwardNotification(this.generation, {
      kind: "decoded_notification",
      generation: this.generation,
      sequence,
      method,
      params: attestedParams,
    });
  }

  notifyUndecodable(
    method: CodexRpcUndecodableNotification["method"],
    nativeThreadId: string,
    sequence = ++this.sequence,
  ): void {
    this.facade.forwardNotification(this.generation, {
      kind: "undecodable_notification",
      generation: this.generation,
      sequence,
      method,
      nativeThreadId,
      code: CODEX_RPC_UNDECODABLE_NOTIFICATION_CODE,
    });
  }

  async execute<Params, Result>(
    specification: CodexRpcMethod<Params, Result>,
    params: Params,
    generation: number,
  ): Promise<Result> {
    if (generation !== this.generation) {
      throw new CodexRpcDeliveryError({
        code: "codex_generation_closed",
        delivery: "sent_outcome_unknown",
        generation,
        method: specification.method,
      });
    }
    const encoded = specification.encodeParams(params);
    this.calls.push({ method: specification.method, params: encoded });
    const queued = this.queues.get(specification.method)?.shift();
    if (queued instanceof Error) throw queued;
    if (queued === undefined && specification.method === "model/list") {
      return specification.decodeResult({
        data: [nativeModel(this.defaultModelOverrides)],
        nextCursor: null,
      });
    }
    if (queued === undefined && specification.method === "skills/list") {
      return specification.decodeResult({
        data: [{ cwd: "/workspace", skills: [], errors: [] }],
      });
    }
    if (queued === undefined) {
      throw new Error(`missing_fake_response:${specification.method}`);
    }
    const raw =
      typeof queued === "function" ? await queued(encoded, this) : queued;
    return specification.decodeResult(raw);
  }
}

function executionSettingsProvider(
  overrides: Partial<CodexExecutionSettingsProvider> = {},
): CodexExecutionSettingsProvider {
  const desiredSettings =
    overrides.desiredSettings ?? (() => executionSettingsTuple());
  const resolveUnavailableServiceTier =
    overrides.resolveUnavailableServiceTier ??
    ((providerScope, input) => {
      const desired = desiredSettings(providerScope, input.applicationThreadId);
      return desired && desired.serviceTier !== "standard"
        ? { ...desired, serviceTier: "standard" }
        : desired;
    });
  return {
    assertExecutionPolicyAllowed: () => undefined,
    desiredRevision: () => 0,
    isSedesCreated: () => true,
    subscribeDesiredSettingsChanged: () => () => undefined,
    forkSettingsEligibility: () => ({
      availability: "available",
      settingsRevision: 1,
      settings: executionSettingsTuple(),
    }),
    freezeOperationSnapshot: () => ({
      settings: executionSettingsTuple(),
    }),
    observeEffective: () => undefined,
    markEffectiveUnknown: () => undefined,
    ...overrides,
    desiredSettings,
    resolveUnavailableServiceTier,
  };
}

function executionSettingsTuple(
  overrides: Partial<CodexExecutionSettingsTuple> = {},
): CodexExecutionSettingsTuple {
  return {
    model: "gpt-5.6",
    reasoningEffort: "low",
    serviceTier: "standard",
    sandboxMode: "read-only",
    networkAccess: "disabled",
    approvalPolicy: "never",
    approvalReviewer: "user",
    ...overrides,
  };
}

function executionSettingsPersistenceFixture(desired: CodexExecutionSettingsTuple) {
  // Minimal unrelated application tables; the real repositories and action
  // persistence below own the settings write, durable receipt and notification.
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE application_threads(tenant_id TEXT, owner_principal_id TEXT, id TEXT, backend_instance_id TEXT,
      connection_profile_id TEXT, backing_state TEXT, revision INTEGER, updated_at INTEGER);
    CREATE TABLE agent_backend_instances(tenant_id TEXT, id TEXT, kind TEXT);
    CREATE TABLE principal_generations(tenant_id TEXT, principal_id TEXT, inventory_generation INTEGER);
    CREATE TABLE automation_definitions(tenant_id TEXT, owner_principal_id TEXT, anchor_thread_id TEXT, enabled INTEGER, deleted_at INTEGER);
    CREATE TABLE codex_thread_execution_settings(
      tenant_id TEXT, owner_principal_id TEXT, application_thread_id TEXT,
      desired_model TEXT, desired_reasoning_effort TEXT, desired_service_tier TEXT, desired_sandbox_mode TEXT,
      desired_network_access TEXT, desired_approval_policy TEXT, desired_approval_reviewer TEXT,
      effective_model TEXT, effective_reasoning_effort TEXT, effective_service_tier TEXT, effective_service_tier_classification TEXT,
      effective_sandbox_mode TEXT, effective_sandbox_classification TEXT, effective_network_access TEXT, effective_network_classification TEXT,
      effective_approval_policy TEXT, effective_approval_policy_classification TEXT, effective_approval_reviewer TEXT,
      effective_approval_reviewer_classification TEXT, effective_daemon_generation INTEGER, effective_confirmation_state TEXT,
      revision INTEGER, desired_revision INTEGER NOT NULL DEFAULT 0, created_at INTEGER, updated_at INTEGER, PRIMARY KEY(tenant_id,owner_principal_id,application_thread_id));
    CREATE TABLE provider_feature_mutation_receipts(
      tenant_id TEXT, owner_principal_id TEXT, application_thread_id TEXT, mutation_id TEXT, feature_id TEXT, schema_version INTEGER,
      action_id TEXT, request_fingerprint TEXT, expected_thread_revision INTEGER, expected_mutation_revision INTEGER,
      state TEXT, desired_postcondition_json TEXT, result_json TEXT, created_at INTEGER, updated_at INTEGER, force_reset_at INTEGER);
    INSERT INTO application_threads VALUES('tenant-1','principal-1','application-profile-1','codex-1','profile-1','bound',0,0);
    INSERT INTO agent_backend_instances VALUES('tenant-1','codex-1','codex_app_server');
    INSERT INTO principal_generations VALUES('tenant-1','principal-1',0);
  `);
  const repository = new CodexThreadExecutionSettingsRepository(database);
  repository.initialize(scope, { applicationThreadId: "application-profile-1", desired, now: 1 });
  const executionPolicy = { allowedSandboxModes: ["read-only"], allowedNetworkAccess: ["disabled", "enabled"],
    allowedApprovalPolicies: ["never"], allowedApprovalReviewers: ["user"] } as const;
  const adapter = new CodexExecutionSettingsRepositoryAdapter(repository, executionPolicy, catalogModelPolicy);
  vi.spyOn(adapter, "isSedesCreated").mockReturnValue(true);
  const persistence = new CodexThreadActionPersistence({ database, scope, backendInstanceId: "codex-1", settings: repository,
    desiredSettingsChanged: (changedScope, applicationThreadId) => adapter.notifyDesiredSettingsChanged(changedScope, applicationThreadId),
    featureMutations: new ProviderFeatureMutationRepository(database), executionPolicy, modelPolicy: catalogModelPolicy,
    defaultExecutionPolicyByConnectionId: new Map(),
  });
  return { database, repository, adapter, persistence };
}

function driver(
  harness: RpcHarness,
  profile = connection,
  ownership = new CodexConversationOwnershipRegistry(),
  modelPolicy:
    BackendModelPolicy | CompiledBackendModelPolicy = catalogModelPolicy,
  settingsProvider = executionSettingsProvider(),
  goalSessions?: CodexGoalSessionRegistry,
  managedTui?: CodexManagedTuiController,
  agentToolCliEnvironment: CodexAgentToolCliEnvironmentProvider = unavailableCodexAgentToolCliEnvironmentProvider,
  fastModeSessions = new CodexFastModeSessionRegistry(),
  composerSkillPreferences?: CodexComposerSkillPreferenceReader,
  onError?: (error: unknown) => void,
  outputArtifacts = createInMemoryOutputArtifactPublisher(),
  usageSink: UsageSink = NO_USAGE_SINK,
  viewedImageCapture: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCapture = { capture: async () => undefined },
) {
  return new CodexConversationBackendDriver({
    viewedImageCapture,
    usageSink,
    nativeNamespace: "test-codex-store",
    instance,
    connection: profile,
    client: harness.facade,
    serverRequests: harness.serverRequests,
    ownership,
    toolProvenanceKey,
    modelPolicy:
      "isSelectionAllowed" in modelPolicy
        ? modelPolicy
        : compileBackendModelPolicy(modelPolicy, "model_effort"),
    executionSettings: settingsProvider,
    outputArtifacts,
    fastModeSessions,
    agentToolCliEnvironment,
    ...(composerSkillPreferences ? { composerSkillPreferences } : {}),
    ...(goalSessions ? { goalSessions } : {}),
    ...(managedTui ? { managedTui } : {}),
    ...(onError ? { onError } : {}),
    now: () => "2026-07-31T00:00:00.000Z",
  });
}

function driverWithOutputArtifacts(
  harness: RpcHarness,
  outputArtifacts: OutputArtifactPublisher,
  viewedImageCapture: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCapture = { capture: async () => undefined },
) {
  return driver(
    harness,
    connection,
    new CodexConversationOwnershipRegistry(),
    catalogModelPolicy,
    executionSettingsProvider(),
    undefined,
    undefined,
    unavailableCodexAgentToolCliEnvironmentProvider,
    new CodexFastModeSessionRegistry(),
    undefined,
    undefined,
    outputArtifacts,
    NO_USAGE_SINK,
    viewedImageCapture,
  );
}

function driverWithComposerSkillPreferences(
  harness: RpcHarness,
  composerSkillPreferences: CodexComposerSkillPreferenceReader,
) {
  return driver(
    harness,
    connection,
    new CodexConversationOwnershipRegistry(),
    { type: "catalog" },
    executionSettingsProvider(),
    undefined,
    undefined,
    unavailableCodexAgentToolCliEnvironmentProvider,
    new CodexFastModeSessionRegistry(),
    composerSkillPreferences,
  );
}

function availableAgentToolCliEnvironment(): CodexAgentToolCliEnvironmentProvider {
  return {
    acquire: async (_scope, _applicationThreadId) => ({
      availability: "available",
      endpoint: "http://127.0.0.1:4784",
      executableDirectory: "/opt/sedes/bin",
      inheritedPath: "/usr/bin",
      sourceCapability: agentToolSourceCapability,
      surface: "cli" as const,
      mode: "progressive",
      closed: new Promise(() => undefined),
      release: () => undefined,
    }),
  };
}

function attachInput(profile = connection, threadId = "thread-1") {
  return {
    scope,
    binding: binding(profile, threadId),
    workspace,
    opaqueBindingDetail: serializeCodexBindingDetail({
      threadId,
      sessionId: null,
      nativeAncestry: null,
      correlationAncestorThreadIds: [],
    }),
  };
}

function expectBackendError(
  error: unknown,
  category: BackendError["category"],
  backendCode: string,
): void {
  expect(error).toBeInstanceOf(BackendError);
  expect(error).toMatchObject({ category, backendCode });
}

async function attachIdle(
  harness: RpcHarness,
  target = driver(harness),
): Promise<CodexConversationHandle> {
  return (await target.attach(
    attachInput(target.connection),
  )) as CodexConversationHandle;
}

async function establish(
  harness: RpcHarness,
  handle: ConversationHandle,
  thread = nativeThread(),
) {
  harness.enqueue("thread/read", {
    thread: nativeThread({
      id: thread.id,
      cwd: thread.cwd,
      ephemeral: thread.ephemeral,
      parentThreadId: thread.parentThreadId,
      source: thread.source,
      turns: [],
    }),
  });
  harness.enqueue("thread/resume", resumeResult(thread));
  return await handle.establishProjection({
    signal: new AbortController().signal,
  });
}

async function startSubagentParentTurn(harness: RpcHarness, handle: ConversationHandle): Promise<void> {
  harness.enqueue("turn/start", { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded",
    status: "inProgress", completedAt: null } });
  await handle.submit({ applicationOperationId: "subagent-parent-start", source: { kind: "user" },
    mutationId: "subagent-parent-start", reconciliationToken: "subagent-parent-start-token",
    taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
}

describe("Codex Speed turn-start ownership", () => {
  const activeTurn = () => ({ ...nativeTurn(1), items: [], itemsView: "notLoaded" as const,
    status: "inProgress" as const, completedAt: null, durationMs: null });

  async function fixture(historyMode: "legacy" | "paginated" = "legacy", persistentSessions?: CodexPersistentSessionAccess) {
    const harness = new RpcHarness(persistentSessions);
    const speeds = new CodexFastModeSessionRegistry();
    const handle = await attachIdle(harness, driver(harness, connection, undefined, undefined,
      undefined, undefined, undefined, undefined, speeds));
    const fastFeatures = fastModeFeatures(true);
    const features = { ...fastFeatures, data: [...fastFeatures.data, {
      name: "step_model_switching", stage: "underDevelopment", displayName: null,
      description: null, announcement: null, enabled: true, defaultEnabled: false,
    }] };
    harness.enqueue("experimentalFeature/list", features);
    if (historyMode === "legacy") await establish(harness, handle);
    else {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      await handle.establishProjection({ signal: new AbortController().signal });
    }
    const speed = speeds.controller(scope, binding().applicationThreadId)!;
    return { harness, handle, speed, features,
      submit: (operationId = "speed-start") => handle.submit({ applicationOperationId: operationId, source: { kind: "user" },
        mutationId: `${operationId}-mutation`, reconciliationToken: `${operationId}-token`,
        taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" }),
      close: async () => {
        harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
        await handle.close();
      },
    };
  }

  function enqueueActiveRefresh(f: Awaited<ReturnType<typeof fixture>>, mode: "legacy" | "paginated",
    turn = activeTurn(), duringHydration?: () => void) {
    const thread = nativeThread({ historyMode: mode, status: { type: "active", activeFlags: [] }, turns: [] });
    const resumed = mode === "legacy" ? resumeResult({ ...thread, turns: [{ ...turn, itemsView: "full" }] })
      : paginatedResumeResult({ thread, shells: [turn, notLoadedTurn(0)] });
    f.harness.enqueue("thread/read", { thread });
    f.harness.enqueue("thread/resume", resumed);
    f.harness.enqueue("experimentalFeature/list", f.features);
    if (mode === "paginated") {
      f.harness.enqueue("thread/turns/list", { data: [turn], nextCursor: "after-active", backwardsCursor: "turns-head" });
      f.harness.enqueue("thread/items/list", () => {
        duringHydration?.();
        const items = paginatedItems(1);
        return { ...items, data: items.data.map(item => ({ ...item, turnId: turn.id })) };
      }, paginatedItems(0));
    }
    return codexThreadResumeMethod.decodeResult(resumed);
  }

  it.each(["legacy", "paginated", "persistent"] as const)("preserves active Speed through a %s history refresh", async mode => {
    const persistent = { reattachThread: vi.fn<CodexPersistentSessionAccess["reattachThread"]>(), detachThread: vi.fn() };
    const historyMode = mode === "legacy" ? "legacy" : "paginated";
    const f = await fixture(historyMode, mode === "persistent" ? persistent : undefined);
    try {
      f.harness.enqueue("turn/start", { turn: activeTurn() });
      await f.submit();
      const before = f.speed.currentRun();
      expect(before?.target).toMatchObject({ turnId: expect.any(String), activationId: expect.any(String) });
      f.harness.enqueue("turn/settings/update", { status: "applied" });
      await expect(f.speed.publish({ arguments: { selection: "fast", currentRunTarget: before!.target! },
        backendTurnId: codexBackendTurnId("thread-1", "turn-1"), operationId: "before-refresh",
        dispatching: () => {} })).resolves.toMatchObject({ status: "published" });
      const published = f.speed.currentRun();
      const resumed = enqueueActiveRefresh(f, historyMode, activeTurn(), () => {
        expect(f.speed.currentRun()).toEqual(published);
      });
      f.harness.after("thread/read", () => expect(f.speed.currentRun()).toEqual(published));
      if (mode === "persistent") {
        persistent.reattachThread.mockImplementationOnce(async () => {
          expect(f.speed.currentRun()).toEqual(published);
          return { result: resumed, generation: f.harness.generation, inboundSequence: ++f.harness.sequence };
        });
      } else f.harness.after("thread/resume", () => expect(f.speed.currentRun()).toEqual(published));
      await f.handle.establishProjection({ signal: new AbortController().signal });
      expect(f.speed.currentRun()).toEqual(published);
      f.harness.enqueue("turn/settings/update", { status: "applied" });
      await expect(f.speed.publish({ arguments: { selection: "ultrafast", currentRunTarget: before!.target! },
        backendTurnId: codexBackendTurnId("thread-1", "turn-1"), operationId: "after-refresh",
        dispatching: () => {} })).resolves.toMatchObject({ status: "published" });
      expect(f.harness.calls.filter(call => call.method === "turn/settings/update")).toHaveLength(2);
      if (mode === "persistent") expect(f.harness.calls.filter(call => call.method === "thread/resume")).toHaveLength(1);
    } finally { await f.close(); }
  });

  it.each(["legacy", "paginated"] as const)("rejects the old Speed activation when %s recovered history identifies another active turn", async mode => {
    const f = await fixture(mode);
    try {
      f.harness.enqueue("turn/start", { turn: activeTurn() });
      await f.submit();
      const target = f.speed.currentRun()!.target!;
      expect(target).not.toBeNull();
      enqueueActiveRefresh(f, mode, { ...activeTurn(), id: "turn-2" });
      await f.handle.establishProjection({ signal: new AbortController().signal });
      expect(f.speed.currentRun()?.target ?? null).toBeNull();
      // Even an older snapshot returning to the original identity cannot
      // recreate the activation that the conflicting history invalidated.
      enqueueActiveRefresh(f, mode);
      await f.handle.establishProjection({ signal: new AbortController().signal });
      expect(f.speed.currentRun()?.target ?? null).toBeNull();
      await expect(f.speed.publish({ arguments: { selection: "fast", currentRunTarget: target },
        backendTurnId: codexBackendTurnId("thread-1", "turn-1"), operationId: "stale-refresh",
        dispatching: () => {} })).resolves.not.toMatchObject({ status: "published" });
      expect(f.harness.calls.some(call => call.method === "turn/settings/update")).toBe(false);
    } finally { await f.close(); }
  });

  it.each(["completion", "idle", "another_turn"] as const)("does not overwrite %s observed during paginated hydration", async event => {
    const f = await fixture("paginated");
    try {
      f.harness.enqueue("turn/start", { turn: activeTurn() });
      await f.submit();
      expect(f.speed.currentRun()?.target).not.toBeNull();
      enqueueActiveRefresh(f, "paginated", activeTurn(), () => {
        if (event === "completion") f.harness.notify("turn/completed", { threadId: "thread-1", turn: nativeTurn(1) });
        else if (event === "idle") f.harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "idle" } });
        else f.harness.notify("turn/started", { threadId: "thread-1", turn: { ...activeTurn(), id: "turn-2" } });
      });
      await f.handle.establishProjection({ signal: new AbortController().signal });
      expect(f.speed.currentRun()?.target ?? null).toBeNull();
      expect(f.harness.calls.some(call => call.method === "turn/settings/update")).toBe(false);
    } finally { await f.close(); }
  });

  it.each(["imported", "same_generation_reconnect", "new_generation", "invalidated"] as const)("does not create a Speed activation from %s history", async previous => {
    const f = await fixture("paginated");
    try {
      if (previous !== "imported") {
        f.harness.enqueue("turn/start", { turn: activeTurn() });
        await f.submit();
        expect(f.speed.currentRun()?.target).not.toBeNull();
        if (previous === "invalidated") f.harness.notifyUndecodable("turn/started", "thread-1");
        else if (previous === "same_generation_reconnect") {
          // A carrier interruption can retain the native runtime/router's
          // generation while ending this handle's control lifetime.
          f.harness.facade.updateLifecycle({ state: "unavailable", generation: 1 });
          f.harness.facade.updateLifecycle({ state: "ready", generation: 1 });
        } else {
          f.harness.lifecycle("unavailable");
          f.harness.lifecycle("ready", 2);
        }
      }
      enqueueActiveRefresh(f, "paginated");
      await f.handle.establishProjection({ signal: new AbortController().signal });
      expect(f.speed.currentRun()?.target ?? null).toBeNull();
      expect(f.harness.calls.some(call => call.method === "turn/settings/update")).toBe(false);
    } finally { await f.close(); }
  });

  it.each(["before_receipt", "after_receipt_before_continuation"] as const)("retains accepted Speed ownership when active status arrives %s and turn/started is delayed", async timing => {
    const f = await fixture();
    try {
      const activeStatus = () => {
        f.harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "active", activeFlags: [] } });
        expect(f.speed.currentRun()?.target).toBeNull();
      };
      f.harness.enqueue("turn/start", () => {
        if (timing === "before_receipt") activeStatus();
        return { turn: activeTurn() };
      });
      // `after` runs after receipt sequence allocation but before the caller's
      // awaiting continuation can grant ownership from that receipt.
      if (timing === "after_receipt_before_continuation") f.harness.after("turn/start", activeStatus);
      await expect(f.submit()).resolves.toMatchObject({ accepted: true });
      const run = f.speed.currentRun();
      expect(run?.target).toEqual({
        turnId: applicationTurnIdForBackendTurn({ backendInstanceId: instance.id,
          sourceApplicationThreadId: binding().applicationThreadId, backendTurnId: codexBackendTurnId("thread-1", "turn-1") }),
        activationId: expect.any(String),
      });
      f.harness.notify("turn/started", { threadId: "thread-1", turn: activeTurn() });
      expect(f.speed.currentRun()).toEqual(run);
      f.harness.enqueue("turn/settings/update", { status: "applied" });
      await expect(f.speed.publish({ arguments: { selection: "fast", currentRunTarget: run!.target! },
        backendTurnId: codexBackendTurnId("thread-1", "turn-1"), operationId: "speed-publication",
        dispatching: () => {} })).resolves.toMatchObject({ status: "published" });
      expect(f.harness.calls.filter(call => call.method === "turn/settings/update")).toEqual([
        { method: "turn/settings/update", params: { threadId: "thread-1", turnId: "turn-1", serviceTier: "priority" } },
      ]);
    } finally { await f.close(); }
  });

  it.each(["started_then_active", "active_then_started"] as const)("retains accepted Speed ownership when matching notifications arrive %s before the receipt", async order => {
    const f = await fixture();
    try {
      f.harness.enqueue("turn/start", () => {
        const started = () => f.harness.notify("turn/started", { threadId: "thread-1", turn: activeTurn() });
        const active = () => f.harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "active", activeFlags: [] } });
        for (const notify of order === "started_then_active" ? [started, active] : [active, started]) notify();
        expect(f.speed.currentRun()?.target).toBeNull();
        return { turn: activeTurn() };
      });
      await expect(f.submit()).resolves.toMatchObject({ accepted: true });
      expect(f.speed.currentRun()?.target).toMatchObject({ turnId: expect.any(String), activationId: expect.any(String) });
    } finally { await f.close(); }
  });

  const fences = [
    { name: "terminal turn/started", notify: (h: RpcHarness) => h.notify("turn/started", { threadId: "thread-1", turn: nativeTurn(1) }) },
    { name: "matching completion", notify: (h: RpcHarness) => h.notify("turn/completed", { threadId: "thread-1", turn: nativeTurn(1) }) },
    { name: "idle status", notify: (h: RpcHarness) => h.notify("thread/status/changed", { threadId: "thread-1", status: { type: "idle" } }) },
    { name: "unloaded status", notify: (h: RpcHarness) => h.notify("thread/status/changed", { threadId: "thread-1", status: { type: "notLoaded" } }) },
    { name: "another turn", notify: (h: RpcHarness) => h.notify("turn/started", { threadId: "thread-1", turn: { ...activeTurn(), id: "turn-2" } }) },
    { name: "invalidated notification", notify: (h: RpcHarness) => h.notifyUndecodable("turn/started", "thread-1") },
    { name: "matching reroute", notify: (h: RpcHarness) => h.notify("model/rerouted", { threadId: "thread-1", turnId: "turn-1",
      fromModel: "gpt-5.6", toModel: "gpt-5.6-mini", reason: "highRiskCyberActivity" }) },
  ];
  const stickyFences = fences.filter(fence => ["matching completion", "idle status", "invalidated notification", "matching reroute"].includes(fence.name))
    .map(fence => ({ name: `${fence.name} followed by the accepted turn`, notify: (h: RpcHarness) => {
      fence.notify(h);
      h.notify("turn/started", { threadId: "thread-1", turn: activeTurn() });
    } }));
  it.each([...fences, ...stickyFences].flatMap(fence => ["before_receipt", "after_receipt_before_continuation"].map(timing => ({ ...fence, timing }))))(
    "does not grant Speed ownership after $name $timing", async ({ notify, timing }) => {
      const f = await fixture();
      try {
        const notifyFence = () => {
          // The accepted ID was already observed. A later invalidation must
          // remain authoritative even when its successful start reply arrives.
          f.harness.notify("turn/started", { threadId: "thread-1", turn: activeTurn() });
          notify(f.harness);
        };
        f.harness.enqueue("turn/start", () => {
          if (timing === "before_receipt") notifyFence();
          return { turn: activeTurn() };
        });
        if (timing === "after_receipt_before_continuation") f.harness.after("turn/start", notifyFence);
        await expect(f.submit()).resolves.toMatchObject({ accepted: true });
        expect(f.speed.currentRun()?.target ?? null).toBeNull();
        expect(f.harness.calls.some(call => call.method === "turn/settings/update")).toBe(false);
      } finally { await f.close(); }
    },
  );

  it.each(["same_generation_reconnect", "new_generation"] as const)("does not restore Speed ownership after %s during turn/start", async transition => {
    const f = await fixture();
    try {
      f.harness.enqueue("turn/start", { turn: activeTurn() });
      f.harness.after("turn/start", () => {
        f.harness.notify("turn/started", { threadId: "thread-1", turn: activeTurn() });
        f.harness.lifecycle("unavailable");
        f.harness.lifecycle("ready", transition === "new_generation" ? 2 : 1);
      });
      if (transition === "new_generation") {
        await expect(f.submit()).rejects.toMatchObject({ crossedSubmissionBoundary: true });
      } else {
        // Delivery is confirmed, but the interrupted control lifetime cannot
        // authorize publishing settings into that accepted native turn.
        await expect(f.submit()).resolves.toMatchObject({ accepted: true });
      }
      expect(f.speed.currentRun()?.target ?? null).toBeNull();
      expect(f.harness.calls.some(call => call.method === "turn/settings/update")).toBe(false);
    } finally { await f.close(); }
  });

  it("does not grant Speed ownership for a terminal turn/start receipt", async () => {
    const f = await fixture();
    try {
      f.harness.enqueue("turn/start", { turn: nativeTurn(1) });
      await expect(f.submit()).resolves.toMatchObject({ accepted: true });
      expect(f.speed.currentRun()?.target ?? null).toBeNull();
      expect(f.harness.calls.some(call => call.method === "turn/settings/update")).toBe(false);
    } finally { await f.close(); }
  });

  it("clears a failed start fence before a subsequent accepted Speed activation", async () => {
    const f = await fixture();
    try {
      f.harness.enqueue("turn/start", () => {
        f.harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "idle" } });
        throw new CodexRpcRemoteError({ code: -32600, message: "turn rejected", generation: 1, method: "turn/start" });
      });
      await expect(f.submit()).rejects.toMatchObject({ category: "rejected", crossedSubmissionBoundary: false });
      expect(f.speed.currentRun()?.target ?? null).toBeNull();
      f.harness.enqueue("turn/start", () => {
        f.harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "active", activeFlags: [] } });
        return { turn: activeTurn() };
      });
      await expect(f.submit("speed-start-retry")).resolves.toMatchObject({ accepted: true });
      expect(f.speed.currentRun()?.target).toMatchObject({ turnId: expect.any(String), activationId: expect.any(String) });
      expect(f.harness.calls.filter(call => call.method === "turn/start")).toHaveLength(2);
    } finally { await f.close(); }
  });
});

describe("Codex Goal Speed preflight", () => {
  it.each(["create", "resume"] as const)("preserves Goal %s during an active Sedes run", async actionId => {
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry();
    const speeds = new CodexFastModeSessionRegistry();
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(),
      catalogModelPolicy, executionSettingsProvider(), goals, undefined, unavailableCodexAgentToolCliEnvironmentProvider, speeds));
    const goal = { threadId: "thread-1", objective: "Keep working", status: "paused", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    harness.enqueue("thread/goal/get", { goal: actionId === "create" ? null : goal });
    await establish(harness, handle);
    handle.setProviderFeatureCoordinator({ run: async () => undefined as never, isIdle: () => false, subscribeIdle: () => () => {} });
    await startSubagentParentTurn(harness, handle);
    const sync = vi.spyOn(speeds.controller(scope, binding().applicationThreadId)!, "syncDefaults");
    harness.enqueue("thread/goal/set", { goal: { ...goal, status: "active", updatedAt: 2 } });
    await expect(handle.mutateProviderFeature({ ...CODEX_GOAL_FEATURE_REF, actionId,
      arguments: actionId === "create" ? { objective: "Keep working" } : {} })).resolves.toMatchObject({ outcome: "accepted" });
    expect(sync).not.toHaveBeenCalled();
    expect(harness.calls.filter(call => call.method === "thread/goal/set")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" }); await handle.close();
  });
  it("returns a clean rejection if idle default convergence throws before Goal starts", async () => {
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry();
    const speeds = new CodexFastModeSessionRegistry();
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(),
      catalogModelPolicy, executionSettingsProvider(), goals, undefined, unavailableCodexAgentToolCliEnvironmentProvider, speeds));
    harness.enqueue("thread/goal/get", { goal: null }); await establish(harness, handle);
    handle.setProviderFeatureCoordinator({ run: async () => undefined as never, isIdle: () => true, subscribeIdle: () => () => {} });
    vi.spyOn(speeds.controller(scope, binding().applicationThreadId)!, "syncDefaults").mockRejectedValueOnce(new Error("native readback failed"));
    await expect(handle.mutateProviderFeature({ ...CODEX_GOAL_FEATURE_REF, actionId: "create", arguments: { objective: "Keep working" } }))
      .resolves.toMatchObject({ outcome: "rejected", safeMessage: expect.stringContaining("Saved Speed could not be confirmed") });
    expect(harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" }); await handle.close();
  });
  it("gives Goal Resume actionable recovery after the default-write budget is exhausted", async () => {
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry();
    const speeds = new CodexFastModeSessionRegistry();
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(),
      catalogModelPolicy, executionSettingsProvider(), goals, undefined, unavailableCodexAgentToolCliEnvironmentProvider, speeds));
    const goal = { threadId: "thread-1", objective: "Keep working", status: "paused", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    harness.enqueue("thread/goal/get", { goal }); await establish(harness, handle);
    handle.setProviderFeatureCoordinator({ run: async () => undefined as never, isIdle: () => true, subscribeIdle: () => () => {} });
    const idleThread = nativeThread({ status: { type: "idle" }, turns: [] });
    harness.enqueue("thread/goal/get", { goal }, { goal });
    harness.enqueue("thread/read", { thread: idleThread }, { thread: idleThread });
    harness.enqueue("thread/resume", { ...resumeResult(idleThread), serviceTier: "priority" }, { ...resumeResult(idleThread), serviceTier: "priority" });
    harness.enqueue("thread/settings/update", new Error("write rejected"));
    expect(await speeds.controller(scope, binding().applicationThreadId)!.syncDefaults()).toBe("not_convergent");
    await expect(handle.mutateProviderFeature({ ...CODEX_GOAL_FEATURE_REF, actionId: "resume", arguments: {} }))
      .resolves.toMatchObject({ outcome: "rejected", safeMessage: "Codex did not accept saved Speed as the thread default. Select a different Speed or reconnect before starting Goal." });
    expect(harness.calls.filter(call => call.method === "thread/settings/update")).toHaveLength(1);
    expect(harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" }); await handle.close();
  });
  it("asks for an available Speed when policy defers Goal Resume", async () => {
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry();
    const speeds = new CodexFastModeSessionRegistry();
    let settings = executionSettingsTuple();
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(),
      catalogModelPolicy, executionSettingsProvider({ desiredSettings: () => settings }), goals, undefined, unavailableCodexAgentToolCliEnvironmentProvider, speeds));
    const goal = { threadId: "thread-1", objective: "Keep working", status: "paused", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    harness.enqueue("thread/goal/get", { goal }); await establish(harness, handle);
    handle.setProviderFeatureCoordinator({ run: async () => undefined as never, isIdle: () => true, subscribeIdle: () => () => {} });
    settings = { ...settings, serviceTier: "fast" };
    vi.spyOn(speeds, "projection").mockReturnValue({ revision: 1, availability: "available", fastEnabled: false, ultrafastEnabled: false, stepSwitchingEnabled: true });
    await expect(handle.mutateProviderFeature({ ...CODEX_GOAL_FEATURE_REF, actionId: "resume", arguments: {} }))
      .resolves.toMatchObject({ outcome: "rejected", safeMessage: "Saved Speed is unavailable for this Codex session. Select an available Speed before starting Goal." });
    expect(harness.calls.some(call => call.method === "thread/settings/update" || call.method === "thread/goal/set")).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" }); await handle.close();
  });
});

describe("Codex handle Goal notifications and Speed defaults", () => {
  async function fixture(initialStatus: "unset" | "paused" | "active") {
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry();
    const speeds = new CodexFastModeSessionRegistry();
    const errors: unknown[] = [];
    let goal = initialStatus === "unset" ? null : {
      threadId: "thread-1", objective: "Keep working", status: initialStatus,
      tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const handle = await attachIdle(harness, driver(harness, connection,
      new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), goals,
      undefined, unavailableCodexAgentToolCliEnvironmentProvider, speeds, undefined, error => errors.push(error)));
    harness.enqueue("thread/goal/get", { goal });
    harness.enqueue("experimentalFeature/list", fastModeFeatures(true));
    await establish(harness, handle);
    harness.calls.length = 0;

    // Keep every metadata resume capable of producing another delayed native
    // snapshot. A feedback loop must fail the RPC-count assertions rather than
    // stop merely because the fixture has exhausted its responses.
    const respondContinuously = (method: string, response: () => unknown) => {
      const next = () => {
        harness.enqueue(method, next);
        return response();
      };
      harness.enqueue(method, next);
    };
    const notifyGoal = () => {
      if (goal) harness.notify("thread/goal/updated", { threadId: "thread-1", turnId: null, goal });
      else harness.notify("thread/goal/cleared", { threadId: "thread-1" });
    };
    let settingsAfterNextResume = false;
    let nativeEffort = "low";
    respondContinuously("thread/goal/get", () => ({ goal }));
    respondContinuously("thread/read", () => ({ thread: nativeThread({ turns: [] }) }));
    respondContinuously("thread/resume", () => {
      const notifySettings = settingsAfterNextResume;
      settingsAfterNextResume = false;
      setTimeout(() => {
        notifyGoal();
        if (notifySettings) {
          nativeEffort = "high";
          harness.notify("thread/settings/updated", {
            threadId: "thread-1",
            threadSettings: {
              cwd: workspace.canonicalPath, approvalPolicy: "never", approvalsReviewer: "user",
              sandboxPolicy: { type: "readOnly", networkAccess: false }, activePermissionProfile: null,
              model: "gpt-5.6", modelProvider: "openai", serviceTier: "default", effort: nativeEffort, summary: null,
              collaborationMode: { mode: "default", settings: {
                model: "gpt-5.6", reasoning_effort: nativeEffort, developer_instructions: null,
              } },
              multiAgentMode: "explicitRequestOnly", personality: null,
            },
          });
        }
      }, 1);
      return { ...resumeResult(nativeThread({ turns: [] })), reasoningEffort: nativeEffort };
    });
    const events: BackendConversationEvent[] = [];
    handle.subscribe(event => events.push(event));
    return {
      harness, handle, goals, errors, events, notifyGoal,
      speed: speeds.controller(scope, binding().applicationThreadId)!,
      notifySettingsAfterNextResume: () => { settingsAfterNextResume = true; },
      pause: async () => {
        harness.enqueue("thread/goal/set", () => {
          goal = { ...goal!, status: "paused", updatedAt: 2 };
          return { goal };
        });
        return await handle.mutateProviderFeature({ ...CODEX_GOAL_FEATURE_REF, actionId: "pause", arguments: {} });
      },
      close: async () => {
        harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
        await handle.close();
      },
    };
  }

  it.each(["unset", "paused"] as const)("settles delayed unchanged %s Goal snapshots after a settings notification", async status => {
    vi.useFakeTimers();
    const f = await fixture(status);
    try {
      f.notifySettingsAfterNextResume();
      f.handle.setProviderFeatureCoordinator({ run: operation => operation(), isIdle: () => true, subscribeIdle: () => () => {} });
      // Each fake native snapshot is delayed by one millisecond, beyond its
      // resume's completion. Ten milliseconds permits several loop cycles.
      await vi.advanceTimersByTimeAsync(10);
      expect(f.speed.defaultState).toBe("confirmed");
      expect(f.harness.calls.filter(call => call.method === "thread/resume")).toHaveLength(2);
      expect(f.harness.calls.filter(call => call.method === "thread/read")).toHaveLength(2);
      expect(f.harness.calls.filter(call => call.method === "thread/goal/get")).toHaveLength(4);
      expect(f.events.filter(event => event.type === "capabilities_changed").length).toBeGreaterThanOrEqual(2);
      expect(f.errors).toEqual([]);
      const settledCalls = [...f.harness.calls];
      await vi.advanceTimersByTimeAsync(10);
      expect(f.harness.calls).toEqual(settledCalls);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await f.close();
      vi.useRealTimers();
    }
  });

  it.each([false, true])("retains a Goal pause already published before its notification (prior check settling: %s)", async holdCompletion => {
    vi.useFakeTimers();
    const f = await fixture("active");
    let markChecked!: () => void;
    let release!: () => void;
    const checked = new Promise<void>(resolve => { markChecked = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let checks = 0;
    try {
      f.handle.setProviderFeatureCoordinator({
        run: async operation => {
          const check = ++checks;
          const result = await operation();
          if (check === 1) {
            markChecked();
            if (holdCompletion) await released;
          }
          return result;
        },
        isIdle: () => true,
        subscribeIdle: () => () => {},
      });
      await checked;
      await vi.advanceTimersByTimeAsync(0);
      expect(f.speed.defaultState).toBe("deferred");
      expect(f.harness.calls.some(call => call.method === "thread/resume")).toBe(false);

      // The actual Goal action publishes its accepted response before the
      // delayed native notification. Comparing store revisions only across
      // the invalidation reread would miss this active-to-paused transition.
      expect(await f.pause()).toMatchObject({ outcome: "accepted" });
      expect(f.goals.projection(scope, binding().applicationThreadId)?.state).toMatchObject({ state: "set", status: "paused" });
      f.notifyGoal();
      await vi.advanceTimersByTimeAsync(0);
      release();
      await vi.advanceTimersByTimeAsync(10);
      expect(checks).toBe(2);
      expect(f.speed.defaultState).toBe("confirmed");
      expect(f.harness.calls.filter(call => call.method === "thread/resume")).toHaveLength(1);
      expect(f.harness.calls.filter(call => call.method === "thread/read")).toHaveLength(1);
      expect(f.errors).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      await f.close();
      vi.useRealTimers();
    }
  });
});

describe("CodexConversationBackendDriver", () => {
  it("joins native initialization only for an explicit selection and releases the wait on failure or cancellation", async () => {
    const harness = new RpcHarness();
    const backend = driver(harness);
    const controller = new AbortController();
    const select = () => backend.health({waitForInitialization: controller.signal});
    harness.lifecycle("reconciling");
    await expect(backend.health()).resolves.toMatchObject({available: false});
    let finish!: () => void;
    harness.initialization = new Promise(resolve => {finish = resolve;});
    const pending = select();
    harness.lifecycle("unavailable"); // Child client exists before its host snapshot arrives.
    harness.lifecycle("ready");
    finish();
    await expect(pending).resolves.toMatchObject({available: true});

    harness.lifecycle("circuit_open");
    harness.initialization = undefined;
    await expect(select()).resolves.toMatchObject({available: false});
    harness.lifecycle("reconciling");
    harness.initialization = Promise.reject(new Error("native initialization failed"));
    await expect(select()).rejects.toThrow("native initialization failed");
    harness.initialization = new Promise(resolve => {finish = resolve;});
    const cancelled = select();
    controller.abort(new Error("selection_cancelled"));
    await expect(cancelled).rejects.toThrow("selection_cancelled");
    finish();
  });

  it.each([
    { model: "gpt-5.6", reasoningEffort: "low", suffix: "" },
    { model: "gpt-5.6", reasoningEffort: "ultra", suffix: " · gpt-5.6 · ultra" },
    { model: "gpt-6.1-sol", reasoningEffort: "low", suffix: " · gpt-6.1-sol · low" },
  ])("compares live subagent creation settings with the confirmed spawning tuple: $model/$reasoningEffort", async ({ model, reasoningEffort, suffix }) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    await startSubagentParentTurn(harness, handle);
    harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", completedAtMs: 1_700_000_002_000,
      item: { type: "subAgentActivity", id: "child-started", kind: "started",
        agentThreadId: "private-child", agentPath: "/root/reviewer", model, reasoningEffort } });
    const marker = Object.values((await handle.readCurrent()).snapshot.itemsById)
      .find(item => item.semanticKind === "collaboration");
    expect(marker).toMatchObject({ summary: { text: `Started \`/root/reviewer\`${suffix}` } });
    expect(JSON.stringify(marker)).not.toContain("private-child");
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("retains the creation comparison after the spawning agent changes reasoning", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    await startSubagentParentTurn(harness, handle);
    const child = { type: "subAgentActivity", id: "child-started", kind: "started",
      agentThreadId: "private-child", agentPath: "/root/reviewer", model: "gpt-5.6", reasoningEffort: "low" };
    harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", item: child, completedAtMs: 1_700_000_002_000 });
    await new Promise<void>(resolve => setImmediate(resolve));
    harness.notify("thread/settings/updated", { threadId: "thread-1", threadSettings: {
      cwd: workspace.canonicalPath, approvalPolicy: "never", approvalsReviewer: "user",
      sandboxPolicy: { type: "readOnly", networkAccess: false }, activePermissionProfile: null,
      model: "gpt-5.6", modelProvider: "openai", serviceTier: "default", effort: "high", summary: null,
      collaborationMode: { mode: "default", settings: {
        model: "gpt-5.6", reasoning_effort: "high", developer_instructions: null,
      } }, multiAgentMode: "explicitRequestOnly", personality: null,
    } });
    await new Promise<void>(resolve => setImmediate(resolve));
    harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", completedAtMs: 1_700_000_003_000,
      item: { ...child, id: "child-completed", kind: "completed" } });
    const markers = Object.values((await handle.readCurrent()).snapshot.itemsById)
      .filter(item => item.semanticKind === "collaboration");
    expect(markers.map(item => item.summary?.text)).toEqual([
      "Started `/root/reviewer`", "Completed `/root/reviewer`",
    ]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    { effort: "low", approvalPolicy: "never", suffix: "" },
    { effort: "low", approvalPolicy: "on-request", suffix: "" },
    { effort: "high", approvalPolicy: "never", suffix: " · gpt-5.6 · high" },
  ])("uses running-turn evidence after a midturn settings observation: $effort/$approvalPolicy", async ({ effort, approvalPolicy, suffix }) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    await startSubagentParentTurn(harness, handle);
    harness.notify("thread/settings/updated", { threadId: "thread-1", threadSettings: {
      cwd: workspace.canonicalPath, approvalPolicy, approvalsReviewer: "user",
      sandboxPolicy: { type: "readOnly", networkAccess: false }, activePermissionProfile: null,
      model: "gpt-5.6", modelProvider: "openai", serviceTier: "default", effort, summary: null,
      collaborationMode: { mode: "default", settings: {
        model: "gpt-5.6", reasoning_effort: effort, developer_instructions: null,
      } }, multiAgentMode: "explicitRequestOnly", personality: null,
    } });
    await new Promise<void>(resolve => setImmediate(resolve));
    harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", completedAtMs: 1_700_000_002_000,
      item: { type: "subAgentActivity", id: "child-after-settings", kind: "started",
        agentThreadId: "private-child", agentPath: "/root/reviewer", model: "gpt-5.6", reasoningEffort: effort } });
    const marker = Object.values((await handle.readCurrent()).snapshot.itemsById)
      .find(item => item.semanticKind === "collaboration");
    expect(marker).toMatchObject({ summary: { text: `Started \`/root/reviewer\`${suffix}` } });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps subagent settings visible while a changed spawning tuple awaits its start receipt", async () => {
    const harness = new RpcHarness();
    const settings = executionSettingsProvider({ freezeOperationSnapshot: () => ({
      settings: executionSettingsTuple({ reasoningEffort: "high" }),
    }) });
    const handle = await attachIdle(harness, driver(harness, connection, undefined, undefined, settings));
    await establish(harness, handle);
    const startedTurn = { ...nativeTurn(1), items: [], itemsView: "notLoaded",
      status: "inProgress", completedAt: null };
    harness.enqueue("turn/start", async () => {
      harness.notify("turn/started", { threadId: "thread-1", turn: startedTurn });
      await new Promise<void>(resolve => setImmediate(resolve));
      harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", completedAtMs: 1_700_000_002_000,
        item: { type: "subAgentActivity", id: "child-before-receipt", kind: "started",
          agentThreadId: "private-child", agentPath: "/root/reviewer", model: "gpt-5.6", reasoningEffort: "low" } });
      await new Promise<void>(resolve => setImmediate(resolve));
      return { turn: startedTurn };
    });
    await handle.submit({ applicationOperationId: "subagent-tuple-change", source: { kind: "user" },
      mutationId: "subagent-tuple-change", reconciliationToken: "subagent-tuple-comparison-token",
      taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
    const marker = Object.values((await handle.readCurrent()).snapshot.itemsById)
      .find(item => item.semanticKind === "collaboration");
    expect(marker).toMatchObject({ summary: { text: "Started `/root/reviewer` · gpt-5.6 · low" } });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("shows historical child settings when matching current parent settings lack creation evidence", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const history = nativeThread({ turns: [{ ...nativeTurn(1), items: [{
      type: "subAgentActivity", id: "historic-child", kind: "started",
      agentThreadId: "private-child", agentPath: "/root/reviewer", model: "gpt-5.6", reasoningEffort: "low",
    }] }] });
    const established = await establish(harness, handle, history);
    expect(Object.values(established.snapshot.itemsById)).toEqual([
      expect.objectContaining({ summary: { text: "Started `/root/reviewer` · gpt-5.6 · low" } }),
    ]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([false, true])("keeps imported active turn settings unknown for a child (already in history: %s)", async alreadyPresent => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const item = { type: "subAgentActivity", id: "historic-child", kind: "started",
      agentThreadId: "private-child", agentPath: "/root/reviewer", model: "gpt-5.6", reasoningEffort: "low" };
    await establish(harness, handle, nativeThread({ status: { type: "active", activeFlags: [] },
      turns: [{ ...nativeTurn(1), status: "inProgress", completedAt: null, items: alreadyPresent ? [item] : [] }] }));
    harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", item,
      completedAtMs: 1_700_000_002_000 });
    expect(Object.values((await handle.readCurrent()).snapshot.itemsById)).toEqual([
      expect.objectContaining({ summary: { text: "Started `/root/reviewer` · gpt-5.6 · low" } }),
    ]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not retain spawning-turn authority across a generation change", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    await startSubagentParentTurn(harness, handle);
    harness.lifecycle("unavailable", 1);
    harness.lifecycle("ready", 2);
    await establish(harness, handle, nativeThread({ status: { type: "active", activeFlags: [] },
      turns: [{ ...nativeTurn(1), status: "inProgress", completedAt: null, items: [] }] }));
    harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", completedAtMs: 1_700_000_002_000,
      item: { type: "subAgentActivity", id: "child-new-generation", kind: "started",
        agentThreadId: "private-child", agentPath: "/root/reviewer", model: "gpt-5.6", reasoningEffort: "low" } });
    expect(Object.values((await handle.readCurrent()).snapshot.itemsById)).toEqual([
      expect.objectContaining({ summary: { text: "Started `/root/reviewer` · gpt-5.6 · low" } }),
    ]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not reuse spawning-turn settings for a later externally started turn", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    await startSubagentParentTurn(harness, handle);
    harness.notify("turn/completed", { threadId: "thread-1", turn: { ...nativeTurn(1), items: [] } });
    await new Promise<void>(resolve => setImmediate(resolve));
    harness.notify("turn/started", { threadId: "thread-1", turn: { ...nativeTurn(2), items: [],
      status: "inProgress", completedAt: null } });
    await new Promise<void>(resolve => setImmediate(resolve));
    harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-2", completedAtMs: 1_700_000_003_000,
      item: { type: "subAgentActivity", id: "external-turn-child", kind: "started",
        agentThreadId: "private-child", agentPath: "/root/reviewer", model: "gpt-5.6", reasoningEffort: "low" } });
    const marker = Object.values((await handle.readCurrent()).snapshot.itemsById)
      .find(item => item.semanticKind === "collaboration");
    expect(marker).toMatchObject({ summary: { text: "Started `/root/reviewer` · gpt-5.6 · low" } });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not extra-parse foreign, large unrelated, or cached subagent notifications", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const handle = await attachIdle(harness, target);
    const other = await target.attach(attachInput(connection, "other-thread"));
    await establish(harness, handle, nativeThread({ status: { type: "active", activeFlags: [] },
      turns: [{ ...nativeTurn(1), status: "inProgress", completedAt: null, items: [] }] }));
    await establish(harness, other, nativeThread({ id: "other-thread" }));
    const parse = vi.spyOn(codexBindingModule, "assertCodexAttestedServerNotificationParams");
    const item = { type: "agentMessage", moderation: null, id: "large-message", text: "x".repeat(128 * 1_024),
      phase: "commentary", memoryCitation: null, delivery: null, questions: null };
    const countItemParses = () => parse.mock.calls.filter(([method]) => method === "item/completed").length;
    try {
      harness.notify("item/completed", { threadId: "foreign-thread", turnId: "turn-1", item,
        completedAtMs: 1_700_000_002_000 });
      expect(countItemParses()).toBe(0);
      harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", item,
        completedAtMs: 1_700_000_002_000 });
      expect(countItemParses()).toBe(1);
      await new Promise<void>(resolve => setImmediate(resolve));
      parse.mockClear();
      const child = { type: "subAgentActivity", id: "cached-child", kind: "started",
        agentThreadId: "private-child", agentPath: "/root/reviewer", model: "gpt-5.6", reasoningEffort: "low" };
      harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", item: child,
        completedAtMs: 1_700_000_003_000 });
      expect(countItemParses()).toBe(2);
      await new Promise<void>(resolve => setImmediate(resolve));
      parse.mockClear();
      harness.notify("item/completed", { threadId: "thread-1", turnId: "turn-1", item: child,
        completedAtMs: 1_700_000_003_000 });
      expect(countItemParses()).toBe(1);
    } finally {
      parse.mockRestore();
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" }, { status: "unsubscribed" });
      await handle.close();
      await other.close();
    }
  });

  it("gracefully interrupts only the cached active turn during owned runtime Stop without rereading inventory", async () => {
    const harness = new RpcHarness();
    const ownership = new CodexConversationOwnershipRegistry();
    const handle = await attachIdle(harness, driver(harness, connection, ownership));
    await establish(harness, handle, nativeThread({ status: { type: "active", activeFlags: [] }, turns: [{ ...nativeTurn(1), status: "inProgress", completedAt: null }] }));
    harness.calls.length = 0;
    harness.enqueue("turn/interrupt", {});
    await ownership.interruptOwnedActiveTurns();
    expect(harness.calls).toEqual([{ method: "turn/interrupt", params: { threadId: "thread-1", turnId: nativeTurn(1).id } }]);
    expect(harness.requestOptions.at(-1)).toMatchObject({ method: "turn/interrupt", options: { timeoutMilliseconds: 1_000 } });
    harness.lifecycle("closed", harness.generation);
    await handle.close();
  });

  it.each(["idle", "stale_generation"] as const)("does not interrupt %s cached work during owned runtime Stop", async state => {
    const harness = new RpcHarness();
    const ownership = new CodexConversationOwnershipRegistry();
    const handle = await attachIdle(harness, driver(harness, connection, ownership));
    await establish(harness, handle, state === "idle" ? nativeThread() : nativeThread({ status: { type: "active", activeFlags: [] }, turns: [{ ...nativeTurn(1), status: "inProgress", completedAt: null }] }));
    if (state === "stale_generation") harness.lifecycle("ready", harness.generation + 1);
    harness.calls.length = 0;
    await ownership.interruptOwnedActiveTurns();
    expect(harness.calls).toEqual([]);
    harness.lifecycle("closed", harness.generation);
    await handle.close();
  });

  it("validates consumed thread fields while ignoring additive response metadata", () => {
    const actualShape = resumeResult();
    const decoded = codexThreadResumeMethod.decodeResult(actualShape);
    expect(decoded).toMatchObject({
      thread: {
        extra: {},
        historyMode: "legacy",
        canAcceptDirectInput: true,
      },
      runtimeWorkspaceRoots: ["/workspace"],
      activePermissionProfile: { id: ":read-only", extends: null },
      multiAgentMode: "explicitRequestOnly",
    });
    expect(
      codexThreadResumeMethod.decodeResult({
        ...actualShape,
        futureResponseMetadata: true,
        thread: {
          ...actualShape.thread,
          futureThreadMetadata: { revision: 2 },
        },
      }),
    ).toEqual(decoded);
    expect(
      codexThreadResumeMethod.decodeResult({
        ...actualShape,
        thread: { ...actualShape.thread, historyMode: "paginated" },
      }).thread.historyMode,
    ).toBe("paginated");
  });

  it("accepts nullable image detail from the Codex 0.147 thread history contract", () => {
    const actualShape = resumeResult();
    const decoded = codexThreadResumeMethod.decodeResult({
      ...actualShape,
      thread: {
        ...actualShape.thread,
        turns: [
          {
            ...nativeTurn(0),
            items: [
              {
                ...nativeTurn(0).items[0],
                content: [
                  {
                    type: "image",
                    detail: null,
                    url: "https://example.invalid/image.png",
                  },
                  {
                    type: "localImage",
                    detail: null,
                    path: "/workspace/image.png",
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    expect(decoded.thread.turns[0]?.items[0]).toMatchObject({
      type: "userMessage",
      content: [
        { type: "image", detail: null },
        { type: "localImage", detail: null },
      ],
    });
  });

  it("reads a bounded visible model catalog from stable model/list pagination", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [
        nativeModel({ futureModelMetadata: { family: "codex" } }),
        nativeModel({
          id: "hidden-model",
          model: "hidden-model",
          displayName: "Hidden",
          hidden: true,
          isDefault: false,
        }),
      ],
      nextCursor: "models-page-2",
      futureResponseMetadata: { revision: 2 },
    });
    harness.enqueue("model/list", {
      data: [
        nativeModel({
          id: "gpt-5.6-codex",
          model: "gpt-5.6-codex",
          displayName: "C".repeat(5_000),
          isDefault: false,
        }),
      ],
      nextCursor: null,
    });

    const catalog = await driver(harness).catalog({ scope, workspace });

    expect(catalog.commands).toEqual([]);
    expect(catalog.notices).toEqual([]);
    expect(catalog.models).toEqual([
      {
        provider: connection.id,
        id: "gpt-5.6",
        label: "GPT-5.6",
        isDefault: true,
        inputModalities: ["text"],
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
      },
      {
        provider: connection.id,
        id: "gpt-5.6-codex",
        label: expect.stringMatching(/^C+…$/u),
        inputModalities: ["text"],
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
      },
    ]);
    expect(
      Buffer.byteLength(catalog.models[1]!.label, "utf8"),
    ).toBeLessThanOrEqual(4_096);
    expect(harness.calls).toEqual([
      {
        method: "model/list",
        params: {
          limit: 1_000,
          includeHidden: false,
        },
      },
      {
        method: "model/list",
        params: {
          cursor: "models-page-2",
          limit: 998,
          includeHidden: false,
        },
      },
      {
        method: "skills/list",
        params: { cwds: ["/workspace"] },
      },
    ]);
  });

  it("accepts an absolute Windows workspace path", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [nativeModel()],
      nextCursor: null,
    });

    await expect(
      driver(harness).catalog({
        scope,
        workspace: {
          ...workspace,
          summary: {
            ...workspace.summary,
            displayPath: "C:\\",
          },
          canonicalPath: "C:\\",
        },
      }),
    ).resolves.toEqual(expect.objectContaining({ models: expect.any(Array) }));
  });

  it("normalizes Fast and Ultrafast from the Codex service-tier catalog", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [
        nativeModel({
          // Native order does not decide Sedes order.
          serviceTiers: [
            {
              id: "ultrafast",
              name: "Ultrafast",
              description: "The fastest available responses.",
            },
            {
              id: "priority",
              name: "Fast",
              description: " Faster responses with higher usage. ",
            },
          ],
          defaultServiceTier: "ultrafast",
        }),
        nativeModel({
          id: "gpt-5.6-mini",
          model: "gpt-5.6-mini",
          displayName: "GPT-5.6 Mini",
          isDefault: false,
          serviceTiers: [
            { id: "priority", name: "Fast", description: "  " },
          ],
          defaultServiceTier: "priority",
        }),
        nativeModel({
          id: "gpt-5.6-nano",
          model: "gpt-5.6-nano",
          displayName: "GPT-5.6 Nano",
          isDefault: false,
          serviceTiers: [],
          defaultServiceTier: null,
        }),
      ],
      nextCursor: null,
    });

    const catalog = await driver(harness).catalog({ scope, workspace });

    expect(catalog.models).toEqual([
      {
        provider: connection.id,
        id: "gpt-5.6",
        label: "GPT-5.6",
        isDefault: true,
        inputModalities: ["text"],
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
        serviceTiers: {
          offered: [
            {
              selection: "fast",
              description: "Faster responses with higher usage.",
            },
            {
              selection: "ultrafast",
              description: "The fastest available responses.",
            },
          ],
          defaultSelection: "ultrafast",
        },
      },
      {
        provider: connection.id,
        id: "gpt-5.6-mini",
        label: "GPT-5.6 Mini",
        inputModalities: ["text"],
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
        serviceTiers: {
          offered: [{ selection: "fast" }],
          defaultSelection: "fast",
        },
      },
      {
        provider: connection.id,
        id: "gpt-5.6-nano",
        label: "GPT-5.6 Nano",
        inputModalities: ["text"],
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
      },
    ]);
  });

  it("bounds catalog speed descriptions to the Speed state limit", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [
        nativeModel({
          serviceTiers: [
            { id: "ultrafast", name: "Ultrafast", description: "é".repeat(400) },
          ],
          defaultServiceTier: null,
        }),
      ],
      nextCursor: null,
    });

    const [model] = (await driver(harness).catalog({ scope, workspace }))
      .models;
    const description = model?.serviceTiers?.offered[0]?.description ?? "";
    expect(Buffer.byteLength(description, "utf8")).toBeLessThanOrEqual(240);
    expect(description.length).toBeGreaterThan(100);
    expect(model?.serviceTiers?.defaultSelection).toBe("standard");
  });

  it("rejects duplicate and unknown catalog service tiers", async () => {
    const invalidModels = [
      {
        serviceTiers: [
          { id: "priority", name: "Fast", description: "Fast" },
          { id: "priority", name: "Fast again", description: "Fast" },
        ],
        defaultServiceTier: "priority",
        backendCode: "codex_model_catalog_service_tier_duplicate",
      },
      {
        serviceTiers: [{ id: "flex", name: "Flex", description: "Flexible" }],
        defaultServiceTier: "flex",
        backendCode: "codex_model_catalog_service_tier_unknown",
      },
    ] as const;

    for (const invalid of invalidModels) {
      const harness = new RpcHarness();
      harness.enqueue("model/list", {
        data: [
          nativeModel({
            serviceTiers: invalid.serviceTiers,
            defaultServiceTier: invalid.defaultServiceTier,
          }),
        ],
        nextCursor: null,
      });
      await expect(
        driver(harness).catalog({ scope, workspace }),
      ).rejects.toMatchObject({
        category: "incompatible_protocol",
        backendCode: invalid.backendCode,
      });
    }
  });

  it("treats an unrecognized catalog default as Standard", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [
        nativeModel({
          serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
          defaultServiceTier: "future-default",
        }),
      ],
      nextCursor: null,
    });

    await expect(
      driver(harness).catalog({ scope, workspace }),
    ).resolves.toMatchObject({
      models: [
        expect.objectContaining({
          serviceTiers: {
            offered: [{ selection: "fast", description: "Fast" }],
            defaultSelection: "standard",
          },
        }),
      ],
    });
  });

  it("normalizes enabled non-system workspace skills without exposing native metadata and refreshes on invalidation", async () => {
    const harness = new RpcHarness();
    harness.enqueue("skills/list", {
      data: [
        {
          cwd: "/workspace",
          skills: [
            {
              name: "review",
              description: "Review the current changes",
              shortDescription: "Review changes",
              interface: { displayName: "Review Changes" },
              path: "/private/codex/skills/review/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "repository-review",
              description: "Review this repository",
              path: "/workspace/.agents/skills/repository-review/SKILL.md",
              scope: "repo",
              enabled: true,
            },
            {
              name: "admin-policy",
              description: "Apply the administrator policy",
              path: "/etc/codex/skills/admin-policy/SKILL.md",
              scope: "admin",
              enabled: true,
            },
            {
              name: "openai-templates:pitch-deck",
              description: "Create an OpenAI template",
              path: "/private/plugins/openai-templates/pitch-deck/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "sites:sites-building",
              description: "Build a site",
              path: "/private/plugins/sites/sites-building/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "visualize:visualize",
              description: "Create a visualization",
              path: "/private/plugins/visualize/visualize/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "acme:review",
              description: "Review with a third-party plugin",
              path: "/private/plugins/acme/review/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "skill-creator",
              description: "Create Codex skills",
              path: "/private/codex/skills/.system/skill-creator/SKILL.md",
              scope: "system",
              enabled: true,
            },
            {
              name: "disabled-user-skill",
              description: "A disabled user skill",
              path: "/private/codex/skills/disabled/SKILL.md",
              scope: "user",
              enabled: false,
            },
          ],
          errors: [],
        },
      ],
    });
    const target = driver(harness);

    const first = await target.catalog({ scope, workspace });
    expect(first.skills).toEqual([
      {
        id: expect.stringMatching(/^codex_skill_/u),
        name: "review",
        displayName: "Review Changes",
        reference: "$review",
        description: "Review changes",
      },
      {
        id: expect.stringMatching(/^codex_skill_/u),
        name: "repository-review",
        reference: "$repository-review",
        description: "Review this repository",
      },
      {
        id: expect.stringMatching(/^codex_skill_/u),
        name: "admin-policy",
        reference: "$admin-policy",
        description: "Apply the administrator policy",
      },
      {
        id: expect.stringMatching(/^codex_skill_/u),
        name: "acme:review",
        reference: "$acme:review",
        description: "Review with a third-party plugin",
      },
    ]);
    expect(JSON.stringify(first)).not.toContain("/private/");
    expect(JSON.stringify(first)).not.toContain("/etc/codex/");
    expect(JSON.stringify(first)).not.toContain('"scope"');

    harness.enqueue("model/list", {
      data: [nativeModel()],
      nextCursor: null,
    });
    harness.enqueue("skills/list", {
      data: [
        {
          cwd: "/workspace",
          skills: [],
          errors: [],
        },
      ],
    });
    harness.notify("skills/changed", {});
    const refreshed = await target.catalog({ scope, workspace });
    expect(refreshed.skills).toEqual([]);
    expect(
      harness.calls.filter(({ method }) => method === "skills/list"),
    ).toHaveLength(2);
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(1);
  });

  it("refreshes only skills when the principal enables OpenAI composer skills", async () => {
    const harness = new RpcHarness();
    let preferences = {
      showOpenAIComposerSkills: false, autoRetryModelFailures: true,
      revision: 0,
    };
    const preferenceReader = { read: () => preferences };
    const nativeSkills = [
      {
        name: "review",
        description: "Review changes",
        path: "/private/codex/skills/review/SKILL.md",
        scope: "user",
        enabled: true,
      },
      {
        name: "openai-templates:pitch-deck",
        description: "Create an OpenAI template",
        path: "/private/plugins/openai-templates/pitch-deck/SKILL.md",
        scope: "user",
        enabled: true,
      },
      {
        name: "sites:sites-building",
        description: "Build a site",
        path: "/private/plugins/sites/sites-building/SKILL.md",
        scope: "user",
        enabled: true,
      },
      {
        name: "visualize:visualize",
        description: "Create a visualization",
        path: "/private/plugins/visualize/visualize/SKILL.md",
        scope: "user",
        enabled: true,
      },
    ];
    harness.enqueue("skills/list", {
      data: [{ cwd: "/workspace", skills: nativeSkills, errors: [] }],
    });
    const target = driverWithComposerSkillPreferences(
      harness,
      preferenceReader,
    );

    const hidden = await target.catalog({ scope, workspace });
    expect(hidden.skills.map(({ name }) => name)).toEqual(["review"]);

    preferences = { showOpenAIComposerSkills: true, autoRetryModelFailures: true, revision: 1 };
    harness.enqueue("model/list", { data: [nativeModel()], nextCursor: null });
    harness.enqueue("skills/list", {
      data: [{ cwd: "/workspace", skills: nativeSkills, errors: [] }],
    });
    const shown = await target.catalog({ scope, workspace });
    expect(shown.skills.map(({ name }) => name)).toEqual([
      "review",
      "openai-templates:pitch-deck",
      "sites:sites-building",
      "visualize:visualize",
    ]);
    expect(
      harness.calls.filter(({ method }) => method === "skills/list"),
    ).toHaveLength(2);
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(1);
  });

  it("rescans skills for each picker open while retaining the model catalog", async () => {
    const harness = new RpcHarness();
    harness.enqueue("skills/list", nativeSkillCatalog("before"), nativeSkillCatalog("after"),
      { data: [{ cwd: "/workspace", skills: [], errors: [] }] });
    const target = driver(harness);
    expect((await target.catalog({ scope, workspace })).skills[0]?.name).toBe("before");
    expect((await target.catalog({ scope, workspace, purpose: "skill_picker" })).skills[0]?.name).toBe("after");
    expect((await target.catalog({ scope, workspace })).skills[0]?.name).toBe("after");
    expect((await target.catalog({ scope, workspace, purpose: "skill_picker" })).skills).toEqual([]);
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(1);
    expect(harness.calls.filter(({ method }) => method === "skills/list").map(({ params }) => params)).toEqual([
      { cwds: ["/workspace"] },
      { cwds: ["/workspace"], forceReload: true },
      { cwds: ["/workspace"], forceReload: true },
    ]);
  });

  it("coalesces simultaneous picker refreshes and makes ordinary reads join them", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    await target.catalog({ scope, workspace });
    let release!: () => void;
    harness.enqueue("skills/list", async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return nativeSkillCatalog("refreshed");
    });
    const first = target.catalog({ scope, workspace, purpose: "skill_picker" });
    const second = target.catalog({ scope, workspace, purpose: "skill_picker" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const ordinary = target.catalog({ scope, workspace });
    release();
    for (const catalog of await Promise.all([first, second, ordinary])) {
      expect(catalog.skills[0]?.name).toBe("refreshed");
    }
    expect(harness.calls.filter(({ method }) => method === "skills/list")).toHaveLength(2);
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(1);
  });

  it.each(["resolve", "reject"])("replaces a late ordinary skill read when it later %s", async (outcome) => {
    const harness = new RpcHarness();
    let release!: () => void;
    harness.enqueue("skills/list", async () => {
      await new Promise<void>(resolve => { release = resolve; });
      if (outcome === "reject") throw new Error("obsolete read failed");
      return nativeSkillCatalog("obsolete");
    }, nativeSkillCatalog("fresh"));
    const target = driver(harness);
    const ordinary = target.catalog({ scope, workspace });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect((await target.catalog({ scope, workspace, purpose: "skill_picker" })).skills[0]?.name).toBe("fresh");
    release();
    expect((await ordinary).skills[0]?.name).toBe("fresh");
    expect((await target.catalog({ scope, workspace })).skills[0]?.name).toBe("fresh");
    expect(harness.calls.filter(({ method }) => method === "skills/list")).toHaveLength(2);
  });

  it("rejects failed picker refreshes and retries without refetching models", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    await target.catalog({ scope, workspace });
    harness.enqueue("skills/list", new Error("read failed"), nativeSkillCatalog("recovered"));
    await expect(target.catalog({ scope, workspace, purpose: "skill_picker" })).rejects.toMatchObject({
      backendCode: "codex_read_internal",
    });
    expect((await target.catalog({ scope, workspace, purpose: "skill_picker" })).skills[0]?.name).toBe("recovered");
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(1);
  });

  it("fences a picker read across daemon generations without replacing the new cache", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    await target.catalog({ scope, workspace });
    let release!: () => void;
    harness.enqueue("skills/list", async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return nativeSkillCatalog("old-generation");
    }, nativeSkillCatalog("new-generation"));
    const stale = target.catalog({ scope, workspace, purpose: "skill_picker" });
    const rejection = expect(stale).rejects.toMatchObject({ backendCode: "codex_generation_changed" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    harness.lifecycle("ready", 2);
    expect((await target.catalog({ scope, workspace, purpose: "skill_picker" })).skills[0]?.name).toBe("new-generation");
    release();
    await rejection;
    expect((await target.catalog({ scope, workspace })).skills[0]?.name).toBe("new-generation");
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(2);
  });

  it("isolates picker refreshes between workspaces", async () => {
    const harness = new RpcHarness();
    const other = { ...workspace, canonicalPath: "/other-workspace" };
    harness.enqueue("skills/list", nativeSkillCatalog("first"), nativeSkillCatalog("other", "/other-workspace"), nativeSkillCatalog("updated"));
    const target = driver(harness);
    await target.catalog({ scope, workspace });
    await target.catalog({ scope, workspace: other });
    await target.catalog({ scope, workspace, purpose: "skill_picker" });
    expect((await target.catalog({ scope, workspace: other })).skills[0]?.name).toBe("other");
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(1);
    expect(harness.calls.filter(({ method }) => method === "skills/list")).toHaveLength(3);
  });

  it.each(["unavailable", "starting", "closed"] as const)("does not start a %s daemon for a picker refresh", async state => {
    const harness = new RpcHarness();
    const target = driver(harness);
    harness.lifecycle(state);
    await expect(target.catalog({ scope, workspace, purpose: "skill_picker" })).rejects.toMatchObject({ backendCode: "codex_daemon_not_ready" });
    expect(harness.calls).toEqual([]);
  });

  it("rejects a wrong-owner picker read before provider requests", async () => {
    const harness = new RpcHarness();
    await expect(driver(harness).catalog({
      scope: { ...scope, principalId: "someone-else" }, workspace, purpose: "skill_picker",
    })).rejects.toMatchObject({ category: "permission_denied" });
    expect(harness.calls).toEqual([]);
  });

  it("keeps models available and retries when Codex skill discovery fails", async () => {
    const harness = new RpcHarness();
    harness.enqueue(
      "skills/list",
      new Error("skills temporarily unavailable"),
      {
        data: [
          {
            cwd: "/workspace",
            skills: [
              {
                name: "review",
                description: "Review the current changes",
                shortDescription: "Review changes",
                interface: { displayName: "Review Changes" },
                path: "/private/codex/skills/review/SKILL.md",
                scope: "user",
                enabled: true,
              },
            ],
            errors: [],
          },
        ],
      },
    );
    const target = driver(harness);

    const catalog = await target.catalog({ scope, workspace });

    expect(catalog.models).toHaveLength(1);
    expect(catalog.skills).toEqual([]);
    expect(catalog.notices).toEqual([
      { text: "Codex skills are temporarily unavailable." },
    ]);

    const recovered = await target.catalog({ scope, workspace });
    expect(recovered.skills).toEqual([
      expect.objectContaining({
        name: "review",
        displayName: "Review Changes",
      }),
    ]);
    expect(
      harness.calls.filter(({ method }) => method === "skills/list"),
    ).toHaveLength(2);
  });

  it("rejects a generation race during Codex skill discovery", async () => {
    const harness = new RpcHarness();
    harness.after("skills/list", () => harness.lifecycle("ready", 2));

    await expect(
      driver(harness).catalog({ scope, workspace }),
    ).rejects.toMatchObject({
      category: "unavailable",
      backendCode: "codex_generation_changed",
      retryable: true,
    });
  });

  it("intersects the provider catalog with the configured model allowlist without substitution", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [
        nativeModel(),
        nativeModel({
          id: "gpt-5.6-codex",
          model: "gpt-5.6-codex",
          displayName: "GPT-5.6 Codex",
          isDefault: false,
        }),
      ],
      nextCursor: null,
    });

    const catalog = await driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      {
        type: "allowlist",
        allowed: [
          { modelIds: ["gpt-5.6-codex", "configured-but-unavailable"] },
        ],
      },
    ).catalog({ scope, workspace });

    expect(catalog.models).toEqual([
      {
        provider: connection.id,
        id: "gpt-5.6-codex",
        label: "GPT-5.6 Codex",
        inputModalities: ["text"],
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
      },
    ]);
    expect(catalog.models).not.toContainEqual(
      expect.objectContaining({ id: "configured-but-unavailable" }),
    );
  });

  it("rejects malformed, duplicate, cyclic, and oversized model catalogs", async () => {
    const malformed = new RpcHarness();
    const invalidModel = nativeModel();
    delete (invalidModel as { description?: unknown }).description;
    malformed.enqueue("model/list", {
      data: [invalidModel],
      nextCursor: null,
    });
    await expect(
      driver(malformed).catalog({ scope, workspace }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_c1_protocol_invalid",
    });

    const duplicate = new RpcHarness();
    duplicate.enqueue("model/list", {
      data: [nativeModel()],
      nextCursor: "next",
    });
    duplicate.enqueue("model/list", {
      data: [nativeModel()],
      nextCursor: null,
    });
    await expect(
      driver(duplicate).catalog({ scope, workspace }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_model_catalog_duplicate_id",
    });

    const cyclic = new RpcHarness();
    cyclic.enqueue("model/list", {
      data: [],
      nextCursor: "same",
    });
    cyclic.enqueue("model/list", {
      data: [],
      nextCursor: "same",
    });
    await expect(
      driver(cyclic).catalog({ scope, workspace }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_model_catalog_cursor_invalid",
    });

    const oversized = new RpcHarness();
    oversized.enqueue("model/list", {
      data: Array.from({ length: 1_000 }, (_unused, index) =>
        nativeModel({
          id: `model-${index}`,
          model: `model-${index}`,
          displayName: `Model ${index}`,
          isDefault: index === 0,
        }),
      ),
      nextCursor: "overflow",
    });
    await expect(
      driver(oversized).catalog({ scope, workspace }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_model_catalog_too_large",
    });
  });

  it("rejects a model catalog response when the daemon generation changes", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [nativeModel()],
      nextCursor: null,
    });
    harness.after("model/list", () => harness.lifecycle("ready", 2));

    await expect(
      driver(harness).catalog({ scope, workspace }),
    ).rejects.toMatchObject({
      category: "unavailable",
      backendCode: "codex_generation_changed",
      retryable: true,
    });
  });

  it("caches the model catalog within one daemon lifecycle generation", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [nativeModel()],
      nextCursor: null,
    });
    const target = driver(harness);

    const first = await target.catalog({ scope, workspace });
    const second = await target.catalog({ scope, workspace });

    expect(second).toEqual(first);
    expect(
      harness.calls.filter(({ method }) => method === "model/list"),
    ).toHaveLength(1);
  });

  it("applies a tightened and then relaxed policy to the same warm model catalog", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", { data: [nativeModel()], nextCursor: null });
    let allowed = ["low", "high"];
    const policy: CompiledBackendModelPolicy = { ...catalogModelPolicy,
      filterReasoningEfforts: (_model, efforts) => efforts.filter(effort => allowed.includes(effort)),
    };
    const target = driver(harness, connection, undefined, policy);
    const models = async () => (await target.catalog({ scope, workspace })).models;
    expect((await models())[0]).toMatchObject({ isDefault: true, defaultReasoningEffort: "low" });
    allowed = ["high"];
    const restricted = (await models())[0];
    expect(restricted?.supportedReasoningEfforts).toEqual(["high"]);
    expect(restricted).not.toHaveProperty("defaultReasoningEffort");
    expect(restricted).not.toHaveProperty("isDefault");
    allowed = [];
    expect(await models()).toEqual([]);
    allowed = ["low", "high"];
    expect((await models())[0]).toMatchObject({ isDefault: true, supportedReasoningEfforts: ["low", "high"] });
    expect(harness.calls.filter(call => call.method === "model/list")).toHaveLength(1);
  });

  it("refetches the model catalog when the daemon lifecycle generation changes", async () => {
    const harness = new RpcHarness();
    harness.enqueue("model/list", {
      data: [nativeModel()],
      nextCursor: null,
    });
    harness.enqueue("model/list", {
      data: [
        nativeModel({
          id: "gpt-5.6-codex",
          model: "gpt-5.6-codex",
          displayName: "GPT-5.6 Codex",
          isDefault: true,
        }),
      ],
      nextCursor: null,
    });
    const target = driver(harness);

    const first = await target.catalog({ scope, workspace });
    harness.lifecycle("ready", harness.generation + 1);
    const second = await target.catalog({ scope, workspace });

    expect(first.models[0]?.id).toBe("gpt-5.6");
    expect(second.models[0]?.id).toBe("gpt-5.6-codex");
    expect(
      harness.calls.filter(({ method }) => method === "model/list"),
    ).toHaveLength(2);
  });

  it("does not cache a failed model catalog fetch", async () => {
    const harness = new RpcHarness();
    harness.enqueue(
      "model/list",
      new CodexRpcDeliveryError({
        code: "codex_rpc_request_timeout",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "model/list",
      }),
    );
    const target = driver(harness);

    await expect(target.catalog({ scope, workspace })).rejects.toMatchObject({
      category: "unavailable",
    });

    harness.enqueue("model/list", {
      data: [nativeModel()],
      nextCursor: null,
    });
    const catalog = await target.catalog({ scope, workspace });
    expect(catalog.models).toHaveLength(1);
    expect(
      harness.calls.filter(({ method }) => method === "model/list"),
    ).toHaveLength(2);
  });

  it("keeps bound-provider presentation catalogs separate from the default and other providers", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    harness.enqueue("model/list", { data: [nativeModel({ id: "default-model", model: "default-model" })], nextCursor: null });
    expect((await target.catalog({ scope, workspace })).models[0]?.id).toBe("default-model");
    for (const [nativeProvider, modelId] of [["provider-a", "a-model"], ["provider-b", "b-model"]]) {
      harness.enqueue("thread/read", { thread: nativeThread({ modelProvider: nativeProvider }) });
      harness.enqueue("model/list", (params: { modelProvider?: string }) => {
        expect(params.modelProvider).toBe(nativeProvider);
        return { data: [nativeModel({ id: modelId, model: modelId })], nextCursor: null };
      });
      expect((await target.catalog({ scope, workspace, binding: binding() })).models[0]?.id).toBe(modelId);
    }
    harness.enqueue("thread/read", { thread: nativeThread({ modelProvider: "provider-a" }) });
    expect((await target.catalog({ scope, workspace, binding: binding() })).models[0]?.id).toBe("a-model");
    expect((await target.catalog({ scope, workspace })).models[0]?.id).toBe("default-model");
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(3);
    harness.lifecycle("ready", 2);
    harness.enqueue("thread/read", { thread: nativeThread({ modelProvider: "provider-a" }) });
    harness.enqueue("model/list", { data: [nativeModel({ id: "a-model-updated", model: "a-model-updated" })], nextCursor: null });
    expect((await target.catalog({ scope, workspace, binding: binding() })).models[0]?.id).toBe("a-model-updated");
    expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(4);
  });

  it("rejects bound catalog identity errors and never substitutes the default on stale metadata", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    await expect(target.catalog({ scope, workspace, binding: { ...binding(), ownerPrincipalId: "other" } }))
      .rejects.toMatchObject({ backendCode: "codex_thread_binding_mismatch" });
    expect(harness.calls).toEqual([]);
    harness.enqueue("thread/read", () => {
      harness.lifecycle("ready", 2);
      return { thread: nativeThread({ modelProvider: "provider-a" }) };
    });
    await expect(target.catalog({ scope, workspace, binding: binding() }))
      .rejects.toMatchObject({ category: "unavailable" });
    expect(harness.calls.map(({ method }) => method)).toEqual(["thread/read"]);
  });

  it("bounds concurrent provider presentation catalog reads before starting another model request", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    harness.enqueue("thread/read", ...Array.from({ length: 257 }, () => (params: { threadId: string }) => ({
      thread: nativeThread({ id: params.threadId, modelProvider: `provider-${params.threadId}` }),
    })));
    harness.enqueue("model/list", ...Array.from({ length: 256 }, () => async () => {
      await gate;
      return { data: [nativeModel()], nextCursor: null };
    }));
    const pending = Array.from({ length: 256 }, (_, index) => target.catalog({ scope, workspace,
      binding: { ...binding(), backendConversationId: `provider-thread-${index}` } }));
    try {
      await vi.waitFor(() => expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(256));
      await expect(target.catalog({ scope, workspace,
        binding: { ...binding(), backendConversationId: "provider-thread-excess" } }))
        .rejects.toMatchObject({ backendCode: "codex_model_catalog_too_many_providers" });
      expect(harness.calls.filter(({ method }) => method === "model/list")).toHaveLength(256);
    } finally { release(); await Promise.all(pending); }
  });

  it("shares one in-flight model catalog fetch between concurrent callers", async () => {
    const harness = new RpcHarness();
    let release!: () => void;
    harness.enqueue("model/list", async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { data: [nativeModel()], nextCursor: null };
    });
    const target = driver(harness);

    const first = target.catalog({ scope, workspace });
    const second = target.catalog({ scope, workspace });
    release();

    const [firstCatalog, secondCatalog] = await Promise.all([first, second]);
    expect(secondCatalog).toEqual(firstCatalog);
    expect(
      harness.calls.filter(({ method }) => method === "model/list"),
    ).toHaveLength(1);
  });

  it("does not issue a discovery RPC when cancellation is already requested", async () => {
    const harness = new RpcHarness();
    const cancellation = new Error("shutdown");
    const controller = new AbortController();
    controller.abort(cancellation);

    await expect(
      driver(harness).discover({
        scope,
        workspace,
        signal: controller.signal,
        limit: 20,
      }),
    ).rejects.toBe(cancellation);
    expect(harness.calls).toEqual([]);
  });

  it("scopes discovery to the workspace and filters child, ephemeral, and custom sources", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/list", {
      data: [
        nativeThread(),
        nativeThread({
          id: "native-fork",
          forkedFromId: "native-parent",
          sessionId: "native-session-tree",
        }),
        nativeThread({ id: "child", parentThreadId: "thread-1" }),
        nativeThread({ id: "ephemeral", ephemeral: true }),
        nativeThread({ id: "wrong-cwd", cwd: "/other" }),
        nativeThread({ id: "subagent", source: { subAgent: "review" } }),
        nativeThread({ id: "custom", source: { custom: "integration" } }),
      ],
      nextCursor: "provider-page-2",
      backwardsCursor: null,
    });

    const page = await driver(harness).discover({
      scope,
      workspace,
      signal: new AbortController().signal,
      limit: 20,
    });

    expect(page.conversations).toHaveLength(2);
    expect(page.conversations[0]).toMatchObject({
      backendConversationId: "thread-1",
      canonicalWorkspacePath: "/workspace",
      title: "Fixture",
    });
    expect(page.conversations[1]).toMatchObject({
      backendConversationId: "native-fork",
      nativeAncestry: {
        method: "provider_native",
        parentBackendConversationId: "native-parent",
      },
    });
    expect(
      parseCodexBindingDetail(page.conversations[1]!.opaqueBindingDetail),
    ).toEqual({
      version: 2,
      threadId: "native-fork",
      sessionId: "native-session-tree",
      nativeAncestry: {
        forkedFromThreadId: "native-parent",
        sourceTurnId: null,
      },
      correlationAncestorThreadIds: ["native-parent"],
    });
    expect(harness.calls[0]).toEqual({
      method: "thread/list",
      params: expect.objectContaining({
        cwd: "/workspace",
        archived: false,
        useStateDbOnly: true,
        sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
      }),
    });
    expect(page.nextCursor).toMatch(/^codex-discovery:/u);
  });

  it("normalizes discovered titles to the durable 240-character boundary", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/list", {
      data: [
        nativeThread({ id: "oversized-title", name: "a".repeat(300) }),
        nativeThread({
          id: "surrogate-boundary-title",
          name: `${"b".repeat(239)}😀tail`,
        }),
        nativeThread({
          id: "normalized-title",
          name: "  first line\r\nsecond line  ",
        }),
        nativeThread({
          id: "preview-title",
          name: " \n ",
          preview: "  preview title  ",
        }),
      ],
      nextCursor: null,
      backwardsCursor: null,
    });

    const page = await driver(harness).discover({
      scope,
      workspace,
      signal: new AbortController().signal,
      limit: 20,
    });

    expect(page.conversations.map(({ title }) => title)).toEqual([
      "a".repeat(240),
      "b".repeat(239),
      "first line second line",
      "preview title",
    ]);
    for (const title of page.conversations.map(({ title }) => title)) {
      expect(title).toBeDefined();
      expect(title!.length).toBeLessThanOrEqual(240);
      expect(title).not.toMatch(/[\uD800-\uDFFF]$/u);
    }
  });

  it("recovers an authenticated native fork across a renumbered inherited boundary but not an ordinary turn", async () => {
    const harness = new RpcHarness();
    const operationId = "recover-unknown-fork";
    const marker = codexForkCreationMarker({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "native-parent",
      correlationAncestorThreadIds: [],
      applicationOperationId: operationId,
    });
    const inheritedBoundary = {
      ...nativeTurn(99),
      id: "parent-inherited-boundary",
      items: [
        {
          type: "hookPrompt" as const,
          id: "inherited-boundary-item",
          fragments: [
            {
              text: USER_FORK_CONTEXT_BOUNDARY.content,
              hookRunId: codexForkContextBoundaryHookRunId({
                toolProvenanceKey,
                tenantId: scope.tenantId,
                principalId: scope.principalId,
                backendInstanceId: instance.id,
                nativeThreadId: "native-parent",
                correlationAncestorThreadIds: [],
                applicationOperationId: "prior-fork-boundary",
              }),
            },
          ],
        },
      ],
    };
    const parent = nativeThread({
      id: "native-parent",
      turns: [
        nativeTurn(0),
        { ...nativeTurn(1), status: "interrupted" as const },
        nativeTurn(2),
        inheritedBoundary,
        nativeTurn(3),
      ],
    });
    const child = nativeThread({
      id: "native-recovered-child",
      forkedFromId: parent.id,
      threadSource: marker,
      turns: [
        nativeTurn(0),
        { ...nativeTurn(1), status: "interrupted" as const },
        nativeTurn(2),
        { ...inheritedBoundary, id: "child-inherited-boundary" },
        { ...nativeTurn(3), id: "renumbered-ordinary-turn" },
      ],
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...child, turns: [] } },
      { thread: { ...parent, turns: [] } },
      { thread: child },
      { thread: parent },
    );

    const discoveryController = new AbortController();
    const page = await driver(harness).discover({
      scope,
      workspace,
      signal: discoveryController.signal,
      limit: 20,
    });

    expect(page.conversations).toEqual([
      expect.objectContaining({
        backendConversationId: child.id,
        nativeAncestry: {
          method: "provider_native",
          parentBackendConversationId: parent.id,
          sourceBackendTurnId: codexBackendTurnId(parent.id, "turn-2"),
          applicationOperationId: operationId,
          childIdentity: "provider_assigned",
          creationRecovery: "potentially_unknown",
        },
      }),
    ]);
    expect(
      parseCodexBindingDetail(page.conversations[0]!.opaqueBindingDetail),
    ).toMatchObject({
      nativeAncestry: {
        forkedFromThreadId: parent.id,
        sourceTurnId: "turn-2",
      },
    });
    const readSignals = harness.requestOptions
      .filter(({ method }) => method === "thread/read")
      .map(({ options }) => options.signal);
    expect(readSignals).toHaveLength(4);
    for (const signal of readSignals) {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(false);
    }
  });

  it("preserves authenticated operation evidence when an active snapshot has no completed source turn", async () => {
    const harness = new RpcHarness();
    const operationId = "quarantine-active-snapshot-orphan";
    const parentTurn = {
      ...nativeTurn(0),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const parent = nativeThread({
      id: "active-snapshot-parent",
      status: { type: "active", activeFlags: [] },
      turns: [parentTurn],
    });
    const child = nativeThread({
      id: "active-snapshot-orphan",
      forkedFromId: parent.id,
      threadSource: codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: parent.id,
        correlationAncestorThreadIds: [],
        applicationOperationId: operationId,
      }),
      turns: [{ ...parentTurn, status: "interrupted" as const }],
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...child, turns: [] } },
      { thread: { ...parent, turns: [] } },
      { thread: child },
      { thread: parent },
    );

    const page = await driver(harness).discover({
      scope,
      workspace,
      signal: new AbortController().signal,
      limit: 20,
    });

    expect(page.conversations[0]?.nativeAncestry).toEqual({
      method: "provider_native",
      parentBackendConversationId: parent.id,
      applicationOperationId: operationId,
      childIdentity: "provider_assigned",
      creationRecovery: "potentially_unknown",
    });
    expect(page.conversations[0]?.nativeAncestry).not.toHaveProperty(
      "sourceBackendTurnId",
    );
    expect(
      parseCodexBindingDetail(page.conversations[0]!.opaqueBindingDetail),
    ).toMatchObject({
      nativeAncestry: {
        forkedFromThreadId: parent.id,
        sourceTurnId: null,
      },
    });
  });

  it("stops native ancestry reads when discovery is cancelled between hops", async () => {
    const harness = new RpcHarness();
    const controller = new AbortController();
    const cancellation = new Error("shutdown");
    const parent = nativeThread({
      id: "cancel-parent",
      forkedFromId: "cancel-ancestor-a",
    });
    const child = nativeThread({
      id: "cancel-child",
      forkedFromId: parent.id,
      threadSource: codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: parent.id,
        correlationAncestorThreadIds: [],
        applicationOperationId: "cancelled-fork-inspection",
      }),
    });
    const ancestorA = nativeThread({
      id: "cancel-ancestor-a",
      forkedFromId: "cancel-ancestor-b",
      turns: [],
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...child, turns: [] } },
      { thread: { ...parent, turns: [] } },
      () => {
        controller.abort(cancellation);
        return { thread: ancestorA };
      },
    );

    await expect(
      driver(harness).discover({
        scope,
        workspace,
        signal: controller.signal,
        limit: 20,
      }),
    ).rejects.toBe(cancellation);
    expect(
      harness.calls.filter(({ method }) => method === "thread/read"),
    ).toHaveLength(3);
  });

  it("recovers deep native fork ancestry with coalesced authenticated boundaries", async () => {
    const harness = new RpcHarness();
    const ancestorA = nativeThread({ id: "ancestor-a", turns: [] });
    const ancestorB = nativeThread({
      id: "ancestor-b",
      forkedFromId: ancestorA.id,
      turns: [],
    });
    const parent = nativeThread({
      id: "deep-parent",
      forkedFromId: ancestorB.id,
      turns: [],
    });
    const operationIds = ["boundary-b", "boundary-c", "boundary-d"];
    const boundaryItems = operationIds.map((applicationOperationId, index) => ({
      type: "hookPrompt" as const,
      id: `deep-boundary-${index}`,
      fragments: [
        {
          text: USER_FORK_CONTEXT_BOUNDARY.content,
          hookRunId: codexForkContextBoundaryHookRunId({
            toolProvenanceKey,
            tenantId: scope.tenantId,
            principalId: scope.principalId,
            backendInstanceId: instance.id,
            nativeThreadId: [ancestorB.id, parent.id, "deep-child"][index]!,
            correlationAncestorThreadIds: [],
            applicationOperationId,
          }),
        },
      ],
    }));
    const visibleTurn = nativeTurn(0);
    const parentBoundaryTurn = {
      ...nativeTurn(99),
      id: "deep-boundary-turn",
      items: boundaryItems.slice(0, 2),
    };
    const parentWithHistory = {
      ...parent,
      turns: [visibleTurn, parentBoundaryTurn],
    };
    const childOperationId = operationIds[2]!;
    const child = nativeThread({
      id: "deep-child",
      forkedFromId: parent.id,
      threadSource: codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: parent.id,
        correlationAncestorThreadIds: [],
        applicationOperationId: childOperationId,
      }),
      turns: [visibleTurn, { ...parentBoundaryTurn, items: boundaryItems }],
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...child, turns: [] } },
      { thread: { ...parentWithHistory, turns: [] } },
      { thread: ancestorB },
      { thread: ancestorA },
      { thread: child },
      { thread: parentWithHistory },
    );

    const page = await driver(harness).discover({
      scope,
      workspace,
      signal: new AbortController().signal,
      limit: 20,
    });

    expect(page.conversations[0]?.nativeAncestry).toMatchObject({
      parentBackendConversationId: parent.id,
      sourceBackendTurnId: codexBackendTurnId(parent.id, visibleTurn.id),
      applicationOperationId: childOperationId,
    });
    expect(
      parseCodexBindingDetail(page.conversations[0]!.opaqueBindingDetail)
        .correlationAncestorThreadIds,
    ).toEqual([ancestorA.id, ancestorB.id, parent.id]);
  });

  it("isolates oversized fork history while discovering the rest of the workspace", async () => {
    const harness = new RpcHarness();
    const operationId = "recover-oversized-fork";
    const parent = nativeThread({
      id: "oversized-parent",
      turns: Array.from({ length: 1_001 }, (_, index) => nativeTurn(index)),
    });
    const child = nativeThread({
      id: "oversized-child",
      forkedFromId: parent.id,
      threadSource: codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: parent.id,
        correlationAncestorThreadIds: [],
        applicationOperationId: operationId,
      }),
      turns: [
        ...parent.turns,
        {
          ...nativeTurn(1_001),
          id: "oversized-boundary",
          items: [
            {
              type: "hookPrompt" as const,
              id: "oversized-boundary-item",
              fragments: [
                {
                  text: USER_FORK_CONTEXT_BOUNDARY.content,
                  hookRunId: codexForkContextBoundaryHookRunId({
                    toolProvenanceKey,
                    tenantId: scope.tenantId,
                    principalId: scope.principalId,
                    backendInstanceId: instance.id,
                    nativeThreadId: "oversized-child",
                    correlationAncestorThreadIds: [],
                    applicationOperationId: operationId,
                  }),
                },
              ],
            },
          ],
        },
      ],
    });
    const ordinary = nativeThread({ id: "ordinary-thread" });
    harness.enqueue("thread/list", {
      data: [child, ordinary],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...child, turns: [] } },
      { thread: { ...parent, turns: [] } },
      { thread: child },
      { thread: parent },
    );

    const page = await driver(harness).discover({
      scope,
      workspace,
      signal: new AbortController().signal,
      limit: 20,
    });

    expect(page.conversations).toHaveLength(2);
    expect(page.conversations[0]?.nativeAncestry).toMatchObject({
      parentBackendConversationId: parent.id,
      sourceBackendTurnId: codexBackendTurnId(parent.id, "turn-1000"),
      applicationOperationId: operationId,
    });
    expect(page.conversations[1]?.backendConversationId).toBe(ordinary.id);
  });

  it("binds discovery cursors to profile, workspace, and daemon generation", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/list", {
      data: [],
      nextCursor: "native",
      backwardsCursor: null,
    });
    const target = driver(harness);
    const first = await target.discover({
      scope,
      workspace,
      signal: new AbortController().signal,
      limit: 1,
    });
    expect(first.nextCursor).toBeDefined();

    await expect(
      target.discover({
        scope,
        workspace: { ...workspace, canonicalPath: "/other" },
        signal: new AbortController().signal,
        cursor: first.nextCursor,
        limit: 1,
      }),
    ).rejects.toSatisfy(
      (error: unknown) => (
        expectBackendError(error, "rejected", "codex_discovery_cursor_invalid"),
        true
      ),
    );
    harness.lifecycle("ready", 2);
    await expect(
      target.discover({
        scope,
        workspace,
        signal: new AbortController().signal,
        cursor: first.nextCursor,
        limit: 1,
      }),
    ).rejects.toMatchObject({
      backendCode: "codex_discovery_cursor_invalid",
    });
  });

  it("rejects a generation race rather than returning a stale discovery page", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/list", {
      data: [nativeThread()],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.after("thread/list", () => harness.lifecycle("ready", 2));
    await expect(
      driver(harness).discover({
        scope,
        workspace,
        signal: new AbortController().signal,
        limit: 1,
      }),
    ).rejects.toMatchObject({
      category: "unavailable",
      backendCode: "codex_generation_changed",
    });
  });

  it("enforces binding scope and excludes unsafe native thread classes on read", async () => {
    const targetHarness = new RpcHarness();
    const target = driver(targetHarness);
    await expect(
      readConversationHistory(target, {
        ...attachInput(),
        scope: { ...scope, principalId: "other" },
      }),
    ).rejects.toMatchObject({
      category: "permission_denied",
      backendCode: "codex_thread_binding_mismatch",
    });
    await expect(
      readConversationHistory(target, {
        ...attachInput(),
        opaqueBindingDetail: "{bad",
      }),
    ).rejects.toMatchObject({
      category: "permission_denied",
      backendCode: "codex_thread_binding_mismatch",
    });

    for (const unsafe of [
      nativeThread({ ephemeral: true }),
      nativeThread({ parentThreadId: "parent" }),
      nativeThread({ source: { subAgent: "review" } }),
    ]) {
      targetHarness.enqueue("thread/read", { thread: unsafe });
      await expect(readConversationHistory(target, attachInput())).rejects.toMatchObject({
        category: "permission_denied",
        backendCode: "codex_thread_binding_mismatch",
      });
    }
  });

  it("attaches an active thread and establishes its truthful running projection", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const liveAgentItem = {
      type: "agentMessage" as const, moderation: null,
      id: "live-agent-item",
      text: "partial answer",
      phase: "commentary" as const,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [
        {
          ...nativeTurn(0),
          items: [...nativeTurn(0).items, liveAgentItem],
          status: "inProgress",
          completedAt: null,
        },
      ],
    });
    const handle = (await target.attach(
      attachInput(),
    )) as CodexConversationHandle;
    const established = await establish(harness, handle, activeThread);
    expect(established.snapshot).toMatchObject({
      runState: "running",
      activeBackendTurnId: expect.any(String),
    });
    expect(
      Object.values(established.snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "assistant_message",
      ),
    ).toMatchObject({ status: "streaming" });

    harness.notify("thread/status/changed", {
      threadId: activeThread.id,
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
    });
    expect(
      Object.values((await handle.readCurrent()).snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "assistant_message",
      ),
    ).toMatchObject({ status: "streaming" });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.notify("error", {
      threadId: activeThread.id,
      turnId: activeThread.turns[0]!.id,
      willRetry: true,
      error: {
        message: "The provider will retry.",
        codexErrorInfo: null,
        additionalDetails: null,
      },
    });
    expect(
      Object.values((await handle.readCurrent()).snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "assistant_message",
      ),
    ).toMatchObject({ status: "streaming" });
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "item_completed" }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "run_state_changed", state: "failed" }),
    );
    harness.notify("item/agentMessage/delta", {
      threadId: activeThread.id,
      turnId: activeThread.turns[0]!.id,
      itemId: liveAgentItem.id,
      delta: " after retry",
    });
    expect(
      Object.values((await handle.readCurrent()).snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "assistant_message",
      ),
    ).toMatchObject({
      status: "streaming",
      markdown: expect.objectContaining({ text: "partial answer after retry" }),
    });
    harness.notify("error", {
      threadId: activeThread.id,
      turnId: activeThread.turns[0]!.id,
      willRetry: false,
      error: {
        message: "The turn failed.",
        codexErrorInfo: null,
        additionalDetails: null,
      },
    });
    expect(events).toContainEqual({
      type: "run_state_changed",
      state: "reconciling",
    });
    expect(events).toContainEqual({
      type: "resnapshot_required",
      reason: "contradictory_state",
    });
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "item_completed" }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "run_state_changed", state: "failed" }),
    );

    const authoritativeFailedThread = {
      ...activeThread,
      status: { type: "systemError" as const },
      turns: activeThread.turns.map((turn) => ({
        ...turn,
        status: "failed" as const,
        completedAt: 1_700_000_003,
        items: turn.items.map((item) =>
          item.id === liveAgentItem.id
            ? { ...liveAgentItem, text: "authoritative failure text" }
            : item,
        ),
      })),
    };
    const recovered = await establish(
      harness,
      handle,
      authoritativeFailedThread,
    );
    expect(recovered.snapshot.runState).toBe("failed");
    expect(
      Object.values(recovered.snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "assistant_message",
      ),
    ).toMatchObject({
      status: "completed",
      markdown: expect.objectContaining({
        text: "authoritative failure text",
      }),
    });
    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      branching: {
        availability: "available",
        method: "provider_native",
        sourceMustBeIdle: false,
        childIdentity: "provider_assigned",
        creationRecovery: "potentially_unknown",
        fidelity: {
          limitations: [
            {
              text: expect.stringMatching(
                /archive.*descendants.*delete.*permanently delete.*top-level/iu,
              ),
            },
          ],
        },
      },
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("invalidates live projection when accumulated JSON-escaped text exceeds the message limit", async () => {
    const harness = new RpcHarness();
    const liveAgentItem = {
      type: "agentMessage" as const, moderation: null, id: "live-oversized-agent", text: "safe prefix",
      phase: "commentary" as const, memoryCitation: null, delivery: null, questions: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [{ ...nativeTurn(0), items: [...nativeTurn(0).items, liveAgentItem],
        status: "inProgress", completedAt: null }],
    });
    const handle = (await driver(harness).attach(attachInput())) as CodexConversationHandle;
    const established = await establish(harness, handle, activeThread);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    // Every provider frame fits. JSON escaping makes the accumulated text
    // exceed the normalized limit during the live overlay's projection flush.
    for (let index = 0; index < 3; index += 1) {
      harness.notify("item/agentMessage/delta", {
        threadId: activeThread.id, turnId: activeThread.turns[0]!.id,
        itemId: liveAgentItem.id, delta: "\u0000".repeat(1024 * 1024),
      });
    }
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: "resnapshot_required",
    })));
    expect(events.filter((event) => event.type === "item_updated").every((event) =>
      Buffer.byteLength(JSON.stringify(event.item)) <= 16 * 1024 * 1024,
    )).toBe(true);
    const count = events.length;
    harness.notify("item/agentMessage/delta", {
      threadId: activeThread.id, turnId: activeThread.turns[0]!.id,
      itemId: liveAgentItem.id, delta: "late text",
    });
    expect(events.slice(count).some((event) => event.type === "item_updated")).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("installs and fences a bounded local failure after error recovery stays noisy", async () => {
    const harness = new RpcHarness();
    const liveAgentItem = {
      type: "agentMessage" as const, moderation: null,
      id: "live-agent-item",
      text: "partial answer",
      phase: "commentary" as const,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    const liveCommandItem = {
      ...nativeCommandTurn(0).items[1]!,
      id: "live-command-item",
      status: "inProgress" as const,
      aggregatedOutput: "partial output",
      exitCode: null,
      durationMs: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [
        {
          ...nativeTurn(0),
          items: [...nativeTurn(0).items, liveCommandItem, liveAgentItem],
          status: "inProgress",
          completedAt: null,
        },
      ],
    });
    const handle = (await driver(harness).attach(
      attachInput(),
    )) as CodexConversationHandle;
    const established = await establish(harness, handle, activeThread);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));

    harness.notify("item/agentMessage/delta", {
      threadId: activeThread.id,
      turnId: activeThread.turns[0]!.id,
      itemId: liveAgentItem.id,
      delta: " with visible progress",
    });
    harness.notify("error", {
      threadId: activeThread.id,
      turnId: activeThread.turns[0]!.id,
      willRetry: false,
      error: {
        message: "The turn failed.",
        codexErrorInfo: null,
        additionalDetails: null,
      },
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      harness.enqueue("thread/read", { thread: activeThread });
      harness.enqueue("thread/resume", resumeResult(activeThread));
      harness.after("thread/resume", (receiptSequence) => {
        harness.notify(
          "item/agentMessage/delta",
          {
            threadId: activeThread.id,
            turnId: activeThread.turns[0]!.id,
            itemId: liveAgentItem.id,
            delta: " ignored recovery race",
          },
          receiptSequence + 1,
        );
      });
    }
    const fallback = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(fallback.snapshot.runState).toBe("failed");
    expect(Object.values(fallback.snapshot.turnsById)).toEqual([
      expect.objectContaining({ status: "failed", endedBy: "failed", failure: { message: { text: "The turn failed." } } }),
    ]);
    expect(
      Object.values(fallback.snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "assistant_message",
      ),
    ).toMatchObject({
      status: "interrupted",
      markdown: expect.objectContaining({
        text: "partial answer with visible progress",
      }),
    });
    expect(
      Object.values(fallback.snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "command",
      ),
    ).toMatchObject({
      status: "failed",
      phase: "failed",
      output: expect.objectContaining({ text: "partial output" }),
    });

    const fencedEvents: BackendConversationEvent[] = [];
    fallback.subscribeFromNext(({ event }) => fencedEvents.push(event));
    harness.notify("item/agentMessage/delta", {
      threadId: activeThread.id,
      turnId: activeThread.turns[0]!.id,
      itemId: liveAgentItem.id,
      delta: " forbidden",
    });
    expect(fencedEvents).toEqual([
      { type: "run_state_changed", state: "reconciling" },
      { type: "resnapshot_required", reason: "contradictory_state" },
    ]);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("hydrates every inferable active overlay and accepts progress without repeated starts", async () => {
    const harness = new RpcHarness();
    const command = {
      ...nativeCommandTurn(0).items[1]!,
      id: "attached-command",
      status: "inProgress" as const,
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    };
    const file = {
      type: "fileChange" as const,
      id: "attached-file",
      changes: [
        {
          path: "src/attached.ts",
          kind: { type: "delete" as const },
          diff: "initial file\n",
        },
      ],
      status: "inProgress" as const,
    };
    const mcp = {
      type: "mcpToolCall" as const,
      id: "attached-mcp",
      mcpAppUi: null,
      server: "files",
      tool: "inspect",
      status: "inProgress" as const,
      arguments: { path: "src/attached.ts" },
      appContext: null,
      pluginId: null,
      readOnlyHint: null,
      result: null,
      error: null,
      durationMs: null,
    };
    const reasoning = {
      type: "reasoning" as const,
      id: "attached-reasoning",
      summary: Array.from(
        { length: 250 },
        (_unused, index) => `summary part ${index}`,
      ),
      content: [] as string[],
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [
        {
          ...nativeTurn(0),
          items: [...nativeTurn(0).items, command, file, mcp, reasoning],
          status: "inProgress",
          completedAt: null,
        },
      ],
    });
    const handle = (await driver(harness).attach(
      attachInput(),
    )) as CodexConversationHandle;
    const established = await establish(harness, handle, activeThread);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const turnId = activeThread.turns[0]!.id;

    harness.notify("thread/status/changed", {
      threadId: activeThread.id,
      status: { type: "active", activeFlags: [] },
    });
    expect(
      Object.values((await handle.readCurrent()).snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "command",
      ),
    ).toMatchObject({ phase: "preflight_or_executing" });
    expect(
      Object.values((await handle.readCurrent()).snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "command",
      ),
    ).not.toHaveProperty("output");

    harness.notify("item/commandExecution/outputDelta", {
      threadId: activeThread.id,
      turnId,
      itemId: command.id,
      delta: " plus output",
    });
    harness.notify("item/fileChange/patchUpdated", {
      threadId: activeThread.id,
      turnId,
      itemId: file.id,
      changes: [{ ...file.changes[0]!, diff: "replacement file\n" }],
    });
    harness.notify("item/mcpToolCall/progress", {
      threadId: activeThread.id,
      turnId,
      itemId: mcp.id,
      message: "attached MCP progress",
    });
    harness.notify("item/reasoning/textDelta", {
      threadId: activeThread.id,
      turnId,
      itemId: reasoning.id,
      contentIndex: 0,
      delta: "attached detail",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 75));

    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    const items = Object.values(
      (await handle.readCurrent()).snapshot.itemsById,
    );
    expect(
      items.find(({ semanticKind }) => semanticKind === "command"),
    ).toMatchObject({
      output: expect.objectContaining({ text: " plus output" }),
    });
    expect(
      items.find(({ semanticKind }) => semanticKind === "file_change"),
    ).toMatchObject({
      diff: expect.objectContaining({
        text: expect.objectContaining({ text: "replacement file\n" }),
      }),
    });
    expect(
      items.find(({ semanticKind }) => semanticKind === "mcp"),
    ).toMatchObject({ result: expect.anything() });
    const projectedReasoning = items.find(
      ({ semanticKind }) => semanticKind === "reasoning",
    );
    expect(projectedReasoning).toMatchObject({
      markdown: expect.objectContaining({
        text: "attached detail",
      }),
    });
    if (
      projectedReasoning?.semanticKind !== "reasoning" ||
      !projectedReasoning.summaryParts
    ) {
      throw new Error("live reasoning summaries missing");
    }
    expect(projectedReasoning.summaryParts).toHaveLength(250);
    expect(projectedReasoning.summaryParts[0]).toEqual({
      text: "summary part 0",
    });
    expect(projectedReasoning.summaryParts.at(-1)).toEqual({
      text: "summary part 249",
    });

    harness.notify("item/completed", {
      threadId: activeThread.id,
      turnId,
      item: {
        ...command,
        status: "completed",
        aggregatedOutput: " plus output",
        exitCode: 0,
        durationMs: 100,
      },
      completedAtMs: 1_700_000_002_500,
    });
    expect(
      Object.values((await handle.readCurrent()).snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "command",
      ),
    ).toMatchObject({
      status: "completed",
      output: expect.objectContaining({ text: " plus output" }),
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("publishes complete assistant progress beyond the former preview ceiling", async () => {
    const harness = new RpcHarness();
    const liveAgentItem = {
      type: "agentMessage" as const, moderation: null,
      id: "bounded-agent",
      text: "Unicode 雪🙂 paragraph.\n\n".repeat(4_000),
      phase: "commentary" as const,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [
        {
          ...nativeTurn(0),
          items: [...nativeTurn(0).items, liveAgentItem],
          status: "inProgress",
          completedAt: null,
        },
      ],
    });
    const handle = (await driver(harness).attach(
      attachInput(),
    )) as CodexConversationHandle;
    const established = await establish(harness, handle, activeThread);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));

    harness.notify("item/agentMessage/delta", {
      threadId: activeThread.id,
      turnId: activeThread.turns[0]!.id,
      itemId: liveAgentItem.id,
      delta: "The final paragraph remains visible.",
    });

    const expectedText = `${liveAgentItem.text}The final paragraph remains visible.`;
    expect(events).toEqual([
      expect.objectContaining({
        type: "item_updated",
        item: expect.objectContaining({ markdown: { text: expectedText } }),
      }),
    ]);
    expect(
      Object.values((await handle.readCurrent()).snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "assistant_message",
      ),
    ).toMatchObject({
      markdown: { text: expectedText },
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("advertises native forking only while effective settings are inheritable", async () => {
    const harness = new RpcHarness();
    let eligibility: CodexForkSettingsEligibility = {
      availability: "unavailable",
      settingsRevision: 4,
      reason: "confirmation_unavailable",
    };
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({
          forkSettingsEligibility: () => eligibility,
        }),
      ),
    );

    const unconfirmed = await handle.backendCapabilities();
    expect(unconfirmed.turnThroughput).toBe("unsupported");
    expect(unconfirmed.branching).toEqual({
      availability: "unavailable",
      reason: {
        text: "Wait for Codex to confirm this thread's effective settings before forking.",
      },
    });

    eligibility = {
      availability: "available",
      settingsRevision: 5,
      settings: executionSettingsTuple(),
    };
    const available = await handle.backendCapabilities();
    expect(available.turnThroughput).toBe("unsupported");
    expect(available.branching).toMatchObject({
      availability: "available",
      boundaries: [
        "latest_completed",
        "selected_completed_turn",
        "latest_provider_snapshot",
      ],
      method: "provider_native",
      settingsInheritance: "application_applied",
    });
    expect(available.revision).not.toBe(unconfirmed.revision);

    eligibility = {
      availability: "unavailable",
      settingsRevision: 6,
      reason: "external_custom",
    };
    const custom = await handle.backendCapabilities();
    expect(custom.branching).toEqual({
      availability: "unavailable",
      reason: {
        text: "This Codex thread uses execution settings Sedes cannot safely inherit.",
      },
    });
    expect(custom.revision).not.toBe(available.revision);
    await handle.close();
  });

  it("normalizes stale in-progress turns behind the live resumed turn", async () => {
    const harness = new RpcHarness();
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
      turns: [
        {
          ...nativeTurn(0),
          status: "inProgress",
          completedAt: null,
          durationMs: null,
        },
        nativeTurn(1),
        {
          ...nativeTurn(2),
          status: "inProgress",
          completedAt: null,
          durationMs: null,
        },
      ],
    });
    const handle = await driver(harness).attach(attachInput());
    const established = await establish(harness, handle, activeThread);
    const [staleTurnId, completedTurnId, activeTurnId] =
      established.snapshot.orderedBackendTurnIds;

    expect(established.snapshot.turnsById[staleTurnId!]).toMatchObject({
      status: "interrupted",
      endedBy: "interrupted",
    });
    expect(established.snapshot.turnsById[completedTurnId!]).toMatchObject({
      status: "completed",
      endedBy: "agent_settled",
    });
    expect(established.snapshot.turnsById[activeTurnId!]).toMatchObject({
      status: "in_progress",
    });
    expect(established.snapshot).toMatchObject({
      runState: "running",
      activeBackendTurnId: activeTurnId,
    });
    expect(activeThread.turns[0]?.status).toBe("inProgress");

    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.notify("thread/status/changed", {
      threadId: "thread-1",
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
    });
    expect(events).toContainEqual({
      type: "run_state_changed",
      state: "running",
      activeBackendTurnId: activeTurnId,
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("vouches for retirement after its execution-host service is replaced only without unresolved receipts", async () => {
    const harness = new RpcHarness();
    const handle = await driver(harness).attach(attachInput());
    await establish(harness, handle, nativeThread());
    // A Stop accepted as an idle no-op is retained authority, not unresolved work.
    const stop = { applicationOperationId: "idle-stop", deadlineAt: Date.now() + 5_000 };
    harness.enqueue("thread/read", { thread: nativeThread() });
    await handle.interrupt(stop);
    await expect(handle.reconcileInterrupt(stop)).resolves.toEqual({ outcome: "accepted" });
    // A ready runtime declares nothing; ordinary settled retirement applies.
    expect(handle.providerServiceReplacementSafe).toBeUndefined();
    harness.facade.updateLifecycle({ state: "unavailable", generation: harness.generation, unavailableReason: "provider_service_replaced" });
    expect(handle.providerServiceReplacementSafe).toBe(true);
    // A durable receipt of the retired runtime still awaits settlement.
    let pending = true;
    Object.defineProperty(harness.facade, "replacedServiceReceiptsPending", { value: () => pending });
    expect(handle.providerServiceReplacementSafe).toBe(false);
    pending = false;
    expect(handle.providerServiceReplacementSafe).toBe(true);
    // An ordinary disconnect is not a replacement.
    harness.facade.updateLifecycle({ state: "unavailable", generation: harness.generation });
    expect(handle.providerServiceReplacementSafe).toBeUndefined();
    await handle.close();
    expect(harness.requestOptions.map(request => request.method)).not.toContain("thread/unsubscribe");
  });

  it("does not authorize a historical in-progress turn as the live turn", async () => {
    const harness = new RpcHarness();
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [
        {
          ...nativeTurn(0),
          status: "inProgress",
          completedAt: null,
          durationMs: null,
        },
        nativeTurn(1),
      ],
    });
    const handle = await driver(harness).attach(attachInput());
    const established = await establish(harness, handle, activeThread);
    const [staleTurnId, completedTurnId] =
      established.snapshot.orderedBackendTurnIds;

    expect(established.snapshot).toMatchObject({ runState: "running" });
    expect(established.snapshot.activeBackendTurnId).toBeUndefined();
    expect(established.snapshot.turnsById[staleTurnId!]).toMatchObject({
      status: "interrupted",
    });
    expect(established.snapshot.turnsById[completedTurnId!]).toMatchObject({
      status: "completed",
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("maps delivery, released-method, protocol, and overload failures to typed BackendError", async () => {
    const cases = [
      {
        error: new CodexRpcDeliveryError({
          code: "closed",
          delivery: "not_sent",
          generation: 1,
          method: "thread/read",
        }),
        category: "unavailable",
        code: "closed",
      },
      {
        error: new CodexRpcRemoteError({
          code: -32001,
          message: "busy",
          generation: 1,
          method: "thread/read",
        }),
        category: "overloaded",
        code: "codex_remote_overloaded",
      },
      {
        error: new CodexRpcRemoteError({
          code: -32602,
          message: "invalid",
          generation: 1,
          method: "thread/read",
        }),
        category: "incompatible_protocol",
        code: "codex_remote_-32602",
      },
      {
        error: new CodexRpcProtocolError("bad_frame", 1),
        category: "incompatible_protocol",
        code: "bad_frame",
      },
    ] as const;
    for (const candidate of cases) {
      const harness = new RpcHarness();
      harness.enqueue("thread/read", candidate.error);
      await expect(readConversationHistory(driver(harness), attachInput())).rejects.toSatisfy(
        (error: unknown) => (
          expectBackendError(error, candidate.category, candidate.code),
          true
        ),
      );
    }
  });

  it("keeps a load raced by shared RPC generation closure retryable", async () => {
    const harness = new RpcHarness();
    harness.enqueue(
      "thread/read",
      new CodexRpcDeliveryError({
        code: "codex_rpc_client_closed",
        delivery: "not_sent",
        generation: 1,
        method: "thread/read",
      }),
    );

    await expect(readConversationHistory(driver(harness), attachInput())).rejects.toMatchObject({
      category: "unavailable",
      backendCode: "codex_rpc_client_closed",
      retryable: true,
    });
  });

  it.each([
    // Delivered before Tasks moved from workspace to project scope.
    [
      "legacy workspace",
      '{"kind":"workspace","workspaceId":"0e7c2b8a-1d4f-4a6e-9b3c-5d8f7a2e1c40"}',
    ],
    [
      "project",
      '{"kind":"project","projectId":"0e7c2b8a-1d4f-4a6e-9b3c-5d8f7a2e1c41"}',
    ],
  ] as const)(
    "reconciles and reads a submission whose authenticated Task carrier has %s scope",
    async (_label, scopeJson) => {
      const harness = new RpcHarness();
      const target = driver(harness);
      const taskJson = `{"id":"84f9a3b0-9c14-456d-b08d-58d325d869d0","scope":${scopeJson},"title":"Carried task","details":"Exact delivered snapshot.","pinned":false,"files":[],"completedAt":null,"revision":7,"createdAt":"2026-08-11T12:00:00.000Z","updatedAt":"2026-08-11T13:00:00.000Z"}`;
      const clientId = codexClientUserMessageId({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: "thread-1",
        correlationAncestorThreadIds: [],
        applicationOperationId: "task-carrier-operation",
        reconciliationToken: "task-carrier-token",
      });
      const carrier = codexTaskContextCarrier({
        toolProvenanceKey,
        clientUserMessageId: clientId,
        taskContexts: parseStoredTaskContexts(`[${taskJson}]`),
      });
      expect(carrier.split("\n")[2]).toBe(`{"taskContexts":[${taskJson}]}`);
      const accepted = nativeThread({
        turns: [
          nativeTurn(0),
          {
            ...nativeTurn(1),
            items: [
              {
                ...nativeTurn(1).items[0],
                clientId,
                content: [
                  { type: "text", text: carrier, text_elements: [] },
                  { type: "text", text: "Work this task.", text_elements: [] },
                ],
              },
            ],
          },
        ],
      });

      enqueueCompleteLegacyRead(harness, accepted);
      const reconciliation = await target.reconcileSubmission({
        scope,
        binding: binding(),
        opaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        applicationOperationId: "task-carrier-operation",
        reconciliationToken: "task-carrier-token",
      });
      // Reconciliation projects the correlated turn through the history projector.
      expect(reconciliation).toMatchObject({
        status: "accepted",
        backendTurn: {
          status: "completed",
          completionCorrelations: ["task-carrier-operation"],
        },
        completionIdentity: expect.stringMatching(/:completed$/u),
      });

      enqueueCompleteLegacyRead(harness, accepted);
      const read = await readConversationHistory(target, attachInput());
      const message = Object.values(read.snapshot.itemsById).find(
        (item) =>
          item.semanticKind === "user_message" &&
          item.deliveryOperationId === "task-carrier-operation",
      );
      expect(
        message?.semanticKind === "user_message" ? message.content : [],
      ).toEqual([
        {
          kind: "task_context",
          task: {
            id: "84f9a3b0-9c14-456d-b08d-58d325d869d0",
            title: "Carried task",
            details: "Exact delivered snapshot.",
            completedAt: null,
            revision: 7,
          },
        },
        { kind: "text", text: { text: "Work this task." } },
      ]);
    },
  );

  it("reconciles 256 KiB submissions after a fresh driver attaches without blind retry", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const baseline = nativeThread();
    const retryAnchor = serializeCodexSubmissionRetryAnchor(baseline);
    const reconcileInput = {
      scope,
      binding: binding(),
      opaqueBindingDetail: attachInput().opaqueBindingDetail,
      workspace,
      applicationOperationId: "submit-operation",
      reconciliationToken: "submit-token",
      retryAnchor,
    };
    enqueueCompleteLegacyRead(harness, baseline);
    await expect(target.reconcileSubmission(reconcileInput)).resolves.toEqual({
      status: "not_accepted",
      retryable: true,
    });

    const clientId = codexClientUserMessageId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "submit-operation",
      reconciliationToken: "submit-token",
    });
    const accepted = nativeThread({
      turns: [
        nativeTurn(0),
        {
          ...nativeTurn(1),
          items: [{ ...nativeTurn(1).items[0], clientId,
            content: [{ type: "text", text: largeDirectInputText, text_elements: [] }] }],
        },
      ],
    });
    const recovered = driver(harness);
    enqueueCompleteLegacyRead(harness, accepted);
    const terminalReconciliation =
      await recovered.reconcileSubmission(reconcileInput);
    expect(terminalReconciliation).toMatchObject({
      status: "accepted",
      backendTurn: { status: "completed" },
    });
    if (
      terminalReconciliation.status !== "accepted" ||
      !terminalReconciliation.backendTurn
    ) {
      throw new Error("expected terminal Codex reconciliation");
    }
    expect(terminalReconciliation).toMatchObject({
      completionIdentity: `${terminalReconciliation.backendTurn.backendTurnId}:completed`,
    });
    enqueueCompleteLegacyRead(harness, accepted);
    await expect(recovered.reconcileSubmission(reconcileInput)).resolves.toEqual(
      terminalReconciliation,
    );

    enqueueCompleteLegacyRead(harness, accepted);
    const history = await readConversationHistory(recovered, attachInput());
    expect(Object.values(history.snapshot.itemsById)).toContainEqual(expect.objectContaining({
      semanticKind: "user_message", deliveryOperationId: reconcileInput.applicationOperationId,
      content: [{ kind: "text", text: { text: largeDirectInputText } }],
    }));
    expect(harness.calls.some(call => call.method === "turn/start" || call.method === "turn/steer")).toBe(false);

    const active = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [
        nativeTurn(0),
        {
          ...nativeTurn(1),
          status: "inProgress",
          completedAt: null,
          durationMs: null,
          items: [{ ...nativeTurn(1).items[0], clientId,
            content: [{ type: "text", text: largeDirectInputText, text_elements: [] }] }],
        },
      ],
    });
    enqueueCompleteLegacyRead(harness, active);
    const activeReconciliation =
      await recovered.reconcileSubmission(reconcileInput);
    expect(activeReconciliation).toMatchObject({
      status: "accepted",
      backendTurn: { status: "in_progress" },
    });
    expect("completionIdentity" in activeReconciliation).toBe(false);

    const anotherTokenClientId = codexClientUserMessageId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "submit-operation",
      reconciliationToken: "another-submit-token",
    });
    enqueueCompleteLegacyRead(
      harness,
      nativeThread({
        turns: [
          nativeTurn(0),
          {
            ...nativeTurn(1),
            items: [
              {
                ...nativeTurn(1).items[0],
                clientId: anotherTokenClientId,
              },
            ],
          },
        ],
      }),
    );
    await expect(
      recovered.reconcileSubmission(reconcileInput),
    ).resolves.toMatchObject({
      status: "unresolved",
      diagnostic: expect.objectContaining({
        text: expect.stringContaining("diverged"),
      }),
    });

    enqueueCompleteLegacyRead(
      harness,
      nativeThread({ turns: [nativeTurn(0), nativeTurn(2)] }),
    );
    await expect(
      recovered.reconcileSubmission(reconcileInput),
    ).resolves.toMatchObject({
      status: "unresolved",
      diagnostic: expect.objectContaining({
        text: expect.stringContaining("diverged"),
      }),
    });
  });

  it("returns a Steer as not sent only once its target turn ended without it", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const steerTurnId = codexBackendTurnId("thread-1", "turn-1");
    const reconcileInput = {
      scope,
      binding: binding(),
      opaqueBindingDetail: attachInput().opaqueBindingDetail,
      workspace,
      applicationOperationId: "steer-operation",
      reconciliationToken: "steer-token",
      steerTarget: { kind: "turn" as const, turnId: steerTurnId },
    };
    const clientId = codexClientUserMessageId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "steer-operation",
      reconciliationToken: "steer-token",
    });
    const unused = {
      status: "not_accepted",
      retryable: false,
      diagnostic: {
        text: "Codex's turn ended before Codex used this steering message, so it was not sent. Nothing was resent. Restore it to send it again, or dismiss it.",
      },
    };

    // The turn is still running: Codex may still drain its pending input.
    enqueueCompleteLegacyRead(
      harness,
      nativeThread({
        status: { type: "active", activeFlags: [] },
        turns: [
          nativeTurn(0),
          {
            ...nativeTurn(1),
            status: "inProgress",
            completedAt: null,
            durationMs: null,
          },
        ],
      }),
    );
    await expect(target.reconcileSubmission(reconcileInput)).resolves.toMatchObject({
      status: "unresolved",
    });

    // Stop cleared the pending input: the final history never recorded it.
    for (const status of ["interrupted", "completed", "failed"] as const) {
      enqueueCompleteLegacyRead(
        harness,
        nativeThread({ turns: [nativeTurn(0), { ...nativeTurn(1), status }] }),
      );
      await expect(target.reconcileSubmission(reconcileInput)).resolves.toEqual(
        unused,
      );
    }

    // A later turn did not start from it either; the target has ended.
    enqueueCompleteLegacyRead(
      harness,
      nativeThread({
        status: { type: "active", activeFlags: [] },
        turns: [
          nativeTurn(0),
          { ...nativeTurn(1), status: "interrupted" },
          {
            ...nativeTurn(2),
            status: "inProgress",
            completedAt: null,
            durationMs: null,
          },
        ],
      }),
    );
    await expect(target.reconcileSubmission(reconcileInput)).resolves.toEqual(
      unused,
    );

    // The steered turn is absent from history: no terminal evidence.
    enqueueCompleteLegacyRead(harness, nativeThread({ turns: [nativeTurn(0)] }));
    await expect(target.reconcileSubmission(reconcileInput)).resolves.toMatchObject({
      status: "unresolved",
    });

    // The exact item recorded before the terminal event keeps it accepted.
    enqueueCompleteLegacyRead(
      harness,
      nativeThread({
        turns: [
          nativeTurn(0),
          {
            ...nativeTurn(1),
            status: "interrupted",
            items: [
              ...nativeTurn(1).items,
              {
                ...nativeTurn(1).items[0],
                id: "steer-item",
                clientId,
              },
            ],
          },
        ],
      }),
    );
    await expect(target.reconcileSubmission(reconcileInput)).resolves.toMatchObject({
      status: "accepted",
      backendTurn: { backendTurnId: steerTurnId, status: "interrupted" },
    });
  });

  it("reconciles several Steers of one stopped turn individually by their own client identity", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const steerTurnId = codexBackendTurnId("thread-1", "turn-1");
    const steers = ["drained", "unused-1", "unused-2"].map((label) => ({
      scope,
      binding: binding(),
      opaqueBindingDetail: attachInput().opaqueBindingDetail,
      workspace,
      applicationOperationId: `steer-${label}`,
      reconciliationToken: `steer-${label}-token`,
      steerTarget: { kind: "turn" as const, turnId: steerTurnId },
    }));
    const clientId = (input: (typeof steers)[number]) =>
      codexClientUserMessageId({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: "thread-1",
        correlationAncestorThreadIds: [],
        applicationOperationId: input.applicationOperationId,
        reconciliationToken: input.reconciliationToken,
      });
    // Codex drained only the first before Stop cleared the turn's pending input.
    const stoppedThread = nativeThread({
      turns: [
        nativeTurn(0),
        {
          ...nativeTurn(1),
          status: "interrupted",
          items: [
            ...nativeTurn(1).items,
            { ...nativeTurn(1).items[0], id: "drained-steer-item", clientId: clientId(steers[0]!) },
          ],
        },
      ],
    });
    for (const _input of steers) enqueueCompleteLegacyRead(harness, stoppedThread);
    await expect(target.reconcileSubmission(steers[0]!)).resolves.toMatchObject({
      status: "accepted",
      backendTurn: { backendTurnId: steerTurnId, status: "interrupted" },
    });
    for (const input of steers.slice(1)) {
      await expect(target.reconcileSubmission(input)).resolves.toMatchObject({
        status: "not_accepted",
        retryable: false,
      });
    }
  });

  it("returns a paginated Steer as not sent only from settled absence cuts", async () => {
    const reconcileInput = {
      scope,
      binding: binding(),
      opaqueBindingDetail: attachInput().opaqueBindingDetail,
      workspace,
      applicationOperationId: "paginated-steer-operation",
      reconciliationToken: "paginated-steer-token",
      steerTarget: {
        kind: "turn" as const,
        turnId: codexBackendTurnId("thread-1", "turn-0"),
      },
    };
    const settledTurns = {
      data: [{ ...notLoadedTurn(0), status: "interrupted" as const }],
      nextCursor: null,
      backwardsCursor: "turns-head",
    };
    const settled = new RpcHarness();
    settled.enqueue(
      "thread/read",
      { thread: paginatedThread() },
      { thread: paginatedThread() },
      { thread: paginatedThread() },
    );
    settled.enqueue("thread/turns/list", settledTurns, settledTurns, settledTurns);
    settled.enqueue(
      "thread/items/list",
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
    );
    await expect(
      driver(settled).reconcileSubmission(reconcileInput),
    ).resolves.toMatchObject({ status: "not_accepted", retryable: false });

    const activeMetadata = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    const active = new RpcHarness();
    active.enqueue(
      "thread/read",
      { thread: activeMetadata },
      { thread: activeMetadata },
    );
    active.enqueue("thread/turns/list", settledTurns, settledTurns);
    active.enqueue(
      "thread/items/list",
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
    );
    await expect(
      driver(active).reconcileSubmission(reconcileInput),
    ).resolves.toMatchObject({ status: "unresolved" });
  });

  it("reconciles exact pre-rename client identities and retry anchors", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const baseline = nativeThread();
    const reconcileInput = {
      scope,
      binding: binding(),
      opaqueBindingDetail: attachInput().opaqueBindingDetail,
      workspace,
      applicationOperationId: "historical-submit-operation",
      reconciliationToken: "historical-submit-token",
      retryAnchor: legacySubmissionRetryAnchor(baseline),
    };
    enqueueCompleteLegacyRead(harness, baseline);
    await expect(target.reconcileSubmission(reconcileInput)).resolves.toEqual({
      status: "not_accepted",
      retryable: true,
    });

    const [currentClientId, legacyClientId] =
      codexSubmissionReconciliationClientUserMessageIds({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: "thread-1",
        correlationAncestorThreadIds: [],
        applicationOperationId: reconcileInput.applicationOperationId,
        reconciliationToken: reconcileInput.reconciliationToken,
      });
    const accepted = nativeThread({
      turns: [
        nativeTurn(0),
        {
          ...nativeTurn(1),
          items: [{ ...nativeTurn(1).items[0], clientId: legacyClientId }],
        },
      ],
    });
    enqueueCompleteLegacyRead(harness, accepted);
    await expect(
      target.reconcileSubmission(reconcileInput),
    ).resolves.toMatchObject({
      status: "accepted",
      backendTurn: { status: "completed" },
    });

    const ambiguous = nativeThread({
      turns: [
        {
          ...nativeTurn(0),
          items: [{ ...nativeTurn(0).items[0], clientId: currentClientId }],
        },
        {
          ...nativeTurn(1),
          items: [{ ...nativeTurn(1).items[0], clientId: legacyClientId }],
        },
      ],
    });
    enqueueCompleteLegacyRead(harness, ambiguous);
    await expect(
      target.reconcileSubmission(reconcileInput),
    ).resolves.toMatchObject({ status: "unresolved" });
  });

  it("reconciles paginated submissions through exact global item evidence without a complete read", async () => {
    const clientId = codexClientUserMessageId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "paginated-submit-operation",
      reconciliationToken: "paginated-submit-token",
    });
    const reconcileInput = {
      scope,
      binding: binding(),
      opaqueBindingDetail: attachInput().opaqueBindingDetail,
      workspace,
      applicationOperationId: "paginated-submit-operation",
      reconciliationToken: "paginated-submit-token",
      retryAnchor: serializeCodexSubmissionRetryAnchor(
        paginatedThread({ turns: [nativeTurn(0)] }),
      ),
    };
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/turns/list",
      {
        data: [notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "turns-head",
      },
      {
        data: [notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "turns-head",
      },
    );
    harness.enqueue(
      "thread/items/list",
      paginatedItems(0),
      {
        data: [
          {
            startedAtMs: null,
            completedAtMs: null,
            turnId: "turn-1",
            item: { ...nativeTurn(1).items[0], clientId },
          },
        ],
        nextCursor: null,
        backwardsCursor: "global-head",
      },
      paginatedItems(0),
      {
        data: [
          {
            startedAtMs: null,
            completedAtMs: null,
            turnId: "turn-1",
            item: { ...nativeTurn(1).items[0], clientId },
          },
        ],
        nextCursor: null,
        backwardsCursor: "global-head",
      },
    );

    await expect(
      driver(harness).reconcileSubmission(reconcileInput),
    ).resolves.toEqual({ status: "accepted" });
    expect(
      harness.calls.filter(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toEqual([]);
    const globalScans = harness.calls.filter(
      ({ method, params }) =>
        method === "thread/items/list" &&
        !("turnId" in (params as Record<string, unknown>)),
    );
    expect(globalScans).toHaveLength(2);
    expect(globalScans[0]?.params).toEqual({
      threadId: "thread-1",
      limit: 100,
      sortDirection: "desc",
    });
  });

  it("rejects a repeated paginated item coordinate beyond the cursor-cycle window", async () => {
    const clientId = codexClientUserMessageId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "paginated-duplicate-operation",
      reconciliationToken: "paginated-duplicate-token",
    });
    const repeated = {
      startedAtMs: null,
      completedAtMs: null,
      turnId: "turn-1",
      item: { ...nativeTurn(1).items[0], clientId },
    };
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "turns-head",
    });
    harness.enqueue(
      "thread/items/list",
      paginatedItems(0),
      ...Array.from({ length: 10 }, (_, index) => ({
        data: [
          index === 0 || index === 9
            ? repeated
            : {
              startedAtMs: null,
              completedAtMs: null,
                turnId: `turn-${index + 10}`,
                item: nativeTurn(index + 10).items[0],
              },
        ],
        nextCursor: index === 9 ? null : `global-page-${index + 1}`,
        backwardsCursor: `global-head-${index}`,
      })),
    );

    await expect(
      driver(harness).reconcileSubmission({
        scope,
        binding: binding(),
        opaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        applicationOperationId: "paginated-duplicate-operation",
        reconciliationToken: "paginated-duplicate-token",
        retryAnchor: serializeCodexSubmissionRetryAnchor(
          paginatedThread({ turns: [nativeTurn(0)] }),
        ),
      }),
    ).resolves.toMatchObject({
      status: "unresolved",
      diagnostic: {
        text: expect.stringContaining("history is unavailable"),
      },
    });
    expect(
      harness.calls.filter(
        ({ method, params }) =>
          method === "thread/items/list" &&
          !("turnId" in (params as Record<string, unknown>)),
      ),
    ).toHaveLength(10);
  });

  it("keeps paginated submission absence unresolved while metadata remains active", async () => {
    const activeMetadata = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    const harness = new RpcHarness();
    harness.enqueue(
      "thread/read",
      { thread: activeMetadata },
      { thread: activeMetadata },
    );
    harness.enqueue(
      "thread/turns/list",
      {
        data: [notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "active-head",
      },
      {
        data: [notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "active-head",
      },
    );
    harness.enqueue(
      "thread/items/list",
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
    );
    const reconciliation = await driver(harness).reconcileSubmission({
      scope,
      binding: binding(),
      opaqueBindingDetail: attachInput().opaqueBindingDetail,
      workspace,
      applicationOperationId: "write-lag-submit-operation",
      reconciliationToken: "write-lag-submit-token",
      retryAnchor: serializeCodexSubmissionRetryAnchor(
        paginatedThread({ turns: [nativeTurn(0)] }),
      ),
    });
    expect(reconciliation).toMatchObject({ status: "unresolved" });
    expect(reconciliation).not.toMatchObject({ status: "not_accepted" });
    expect(
      harness.calls.some(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toBe(false);
  });

  it("restarts paginated submission absence when persistence lands between stable cuts", async () => {
    const clientId = codexClientUserMessageId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "cut-race-submit-operation",
      reconciliationToken: "cut-race-submit-token",
    });
    const oldTurnsPage = {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "old-head",
    };
    const newTurnsPage = {
      data: [notLoadedTurn(1)],
      nextCursor: null,
      backwardsCursor: "new-head",
    };
    const newItemsPage = {
      data: [
        {
          startedAtMs: null,
          completedAtMs: null,
          turnId: "turn-1",
          item: { ...nativeTurn(1).items[0], clientId },
        },
      ],
      nextCursor: null,
      backwardsCursor: "new-item-head",
    };
    const harness = new RpcHarness();
    harness.enqueue(
      "thread/read",
      { thread: paginatedThread() },
      { thread: paginatedThread() },
      { thread: paginatedThread() },
    );
    harness.enqueue(
      "thread/turns/list",
      oldTurnsPage,
      oldTurnsPage,
      newTurnsPage,
      newTurnsPage,
      newTurnsPage,
    );
    harness.enqueue(
      "thread/items/list",
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
      paginatedItems(0),
      newItemsPage,
      newItemsPage,
      newItemsPage,
      newItemsPage,
      newItemsPage,
      newItemsPage,
    );

    await expect(
      driver(harness).reconcileSubmission({
        scope,
        binding: binding(),
        opaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        applicationOperationId: "cut-race-submit-operation",
        reconciliationToken: "cut-race-submit-token",
        retryAnchor: serializeCodexSubmissionRetryAnchor(
          paginatedThread({ turns: [nativeTurn(0)] }),
        ),
      }),
    ).resolves.toEqual({ status: "accepted" });
    expect(
      harness.calls.filter(
        ({ method, params }) =>
          method === "thread/items/list" &&
          !("turnId" in (params as Record<string, unknown>)),
      ),
    ).toHaveLength(5);
    expect(
      harness.calls.map(({ method, params }) =>
        method === "thread/items/list"
          ? "turnId" in (params as Record<string, unknown>)
            ? "turn-items"
            : "global-items"
          : method,
      ),
    ).toEqual([
      "thread/read",
      "thread/turns/list",
      "turn-items",
      "global-items",
      "thread/read",
      "thread/turns/list",
      "turn-items",
      "global-items",
      "thread/read",
      "thread/turns/list",
      "turn-items",
      "global-items",
      "thread/turns/list",
      "turn-items",
      "global-items",
      "thread/turns/list",
      "turn-items",
      "global-items",
    ]);
  });

  it("resolves and forks a paginated completed checkpoint without full history reads", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "checkpoint-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(0));
    const checkpoint = await target.resolveBranchCheckpoint({
      ...attachInput(),
      selection: {
        kind: "selected_completed_turn",
        backendTurnId: codexBackendTurnId("thread-1", "turn-0"),
        boundary: "completed_turn_inclusive",
      },
    });

    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "checkpoint-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(0));
    const forkMarker = codexForkCreationMarker({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "paginated-fork-operation",
    });
    harness.enqueue(
      "thread/fork",
      resumeResult(
        paginatedThread({
          id: "paginated-child",
          sessionId: "paginated-child-session",
          forkedFromId: "thread-1",
          threadSource: forkMarker,
        }),
      ),
    );
    await expect(
      target.branchConversation({
        scope,
        childApplicationThreadId: "paginated-application-child",
        applicationOperationId: "paginated-fork-operation",
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "paginated-fork-correlation",
      }),
    ).resolves.toMatchObject({ backendConversationId: "paginated-child" });
    expect(
      harness.calls.find(({ method }) => method === "thread/fork")?.params,
    ).toMatchObject({
      threadId: "thread-1",
      lastTurnId: "turn-0",
      excludeTurns: true,
    });
    expect(
      harness.calls.filter(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toEqual([]);
  });

  it("forks a child that inherits an offered Ultrafast speed before its runtime exists", async () => {
    const harness = new RpcHarness();
    const ultrafastSettings = executionSettingsTuple({
      serviceTier: "ultrafast",
    });
    const resolveUnavailableServiceTier = vi.fn(() => ultrafastSettings);
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider({
        desiredSettings: () => ultrafastSettings,
        freezeOperationSnapshot: () => ({ settings: ultrafastSettings }),
        resolveUnavailableServiceTier,
      }),
    );
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "checkpoint-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(0));
    const checkpoint = await target.resolveBranchCheckpoint({
      ...attachInput(),
      selection: {
        kind: "selected_completed_turn",
        backendTurnId: codexBackendTurnId("thread-1", "turn-0"),
        boundary: "completed_turn_inclusive",
      },
    });

    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "checkpoint-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(0));
    const ultrafastCatalog = {
      data: [
        nativeModel({
          serviceTiers: [
            { id: "priority", name: "Fast", description: "Fast" },
            { id: "ultrafast", name: "Ultrafast", description: "Fastest" },
          ],
        }),
      ],
      nextCursor: null,
    };
    harness.enqueue("model/list", ultrafastCatalog, ultrafastCatalog);
    const forkMarker = codexForkCreationMarker({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "ultrafast-fork-operation",
    });
    harness.enqueue("thread/fork", {
      ...resumeResult(
        paginatedThread({
          id: "ultrafast-child",
          sessionId: "ultrafast-child-session",
          forkedFromId: "thread-1",
          threadSource: forkMarker,
        }),
      ),
      serviceTier: "ultrafast",
    });
    harness.enqueue("experimentalFeature/list", {
      data: [
        {
          name: "fast_mode",
          stage: "stable",
          displayName: "Fast mode",
          description: null,
          announcement: null,
          enabled: true,
          defaultEnabled: false,
        }, {
          name: "ultrafast_mode",
          stage: "stable",
          displayName: "Ultrafast mode",
          description: null,
          announcement: null,
          enabled: true,
          defaultEnabled: false,
        },
      ],
      nextCursor: null,
    });

    await expect(
      target.branchConversation({
        scope,
        childApplicationThreadId: "ultrafast-application-child",
        applicationOperationId: "ultrafast-fork-operation",
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "ultrafast-fork-correlation",
      }),
    ).resolves.toMatchObject({ backendConversationId: "ultrafast-child" });
    expect(
      harness.calls.find(({ method }) => method === "thread/fork")?.params,
    ).toMatchObject({ serviceTier: "ultrafast" });
    expect(resolveUnavailableServiceTier).not.toHaveBeenCalled();
  });

  it.each(["interrupted", "inProgress"] as const)(
    "skips a newer %s paginated turn when resolving latest completed",
    async (newerStatus) => {
      const harness = new RpcHarness();
      harness.enqueue("thread/read", { thread: paginatedThread() });
      const newer = {
        ...notLoadedTurn(1),
        status: newerStatus,
        ...(newerStatus === "inProgress"
          ? { completedAt: null, durationMs: null }
          : {}),
      };
      harness.enqueue("thread/turns/list", {
        data: [newer, notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "latest-completed-head",
      });
      harness.enqueue(
        "thread/items/list",
        paginatedItems(1),
        paginatedItems(0),
      );

      await expect(
        driver(harness).resolveBranchCheckpoint({
          ...attachInput(),
          selection: latestCompleted("turn-0"),
        }),
      ).resolves.toMatchObject({ kind: "conversation_leaf" });
    },
  );

  it("never forks another turn than the latest completed turn the actor resolved", async () => {
    const harness = new RpcHarness();
    enqueueCompleteLegacyRead(harness, nativeThread({ turns: [nativeTurn(0), nativeTurn(1)] }));
    await expect(driver(harness).resolveBranchCheckpoint({
      ...attachInput(),
      selection: latestCompleted("turn-0"),
    })).rejects.toMatchObject({ category: "invalid_state", retryable: true, backendCode: "codex_fork_latest_turn_changed" });
  });

  it("allows a finite multi-page completed-turn scan to exceed one RPC deadline in aggregate", async () => {
    vi.useFakeTimers();
    try {
      const harness = new RpcHarness();
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue(
        "thread/turns/list",
        () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  data: [
                    {
                      ...notLoadedTurn(1),
                      status: "interrupted",
                    },
                  ],
                  nextCursor: "completed-page",
                  backwardsCursor: "scan-head",
                }),
              6_000,
            );
          }),
        () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  data: [notLoadedTurn(0)],
                  nextCursor: null,
                  backwardsCursor: "completed-head",
                }),
              6_000,
            );
          }),
      );
      harness.enqueue(
        "thread/items/list",
        paginatedItems(1),
        paginatedItems(0),
      );
      const pending = driver(harness).resolveBranchCheckpoint({
        ...attachInput(),
        selection: latestCompleted("turn-0"),
      });
      let settled = false;
      void pending.finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(6_001);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(pending).resolves.toMatchObject({
        kind: "conversation_leaf",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrates only the exact selected turn from a full paginated checkpoint shell page", async () => {
    const harness = new RpcHarness();
    const targetIndex = 0;
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/turns/list", {
      data: Array.from({ length: 100 }, (_, index) =>
        notLoadedTurn(99 - index),
      ),
      nextCursor: null,
      backwardsCursor: "full-checkpoint-shell-page",
    });
    harness.enqueue("thread/items/list", paginatedItems(targetIndex));

    await expect(
      driver(harness).resolveBranchCheckpoint({
        ...attachInput(),
        selection: {
          kind: "selected_completed_turn",
          backendTurnId: codexBackendTurnId("thread-1", `turn-${targetIndex}`),
          boundary: "completed_turn_inclusive",
        },
      }),
    ).resolves.toMatchObject({ kind: "conversation_leaf" });
    expect(
      harness.calls.filter(({ method }) => method === "thread/items/list"),
    ).toHaveLength(1);
  });

  it("treats the metadata-only native fork response as copy authority", async () => {
    const boundaryHookRunId = codexForkContextBoundaryHookRunId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "source-boundary",
    });
    const boundaryTurn = {
      ...nativeTurn(99),
      id: "source-boundary-turn",
      items: [
        {
          type: "hookPrompt" as const,
          id: "source-boundary-item",
          fragments: [
            {
              text: USER_FORK_CONTEXT_BOUNDARY.content,
              hookRunId: boundaryHookRunId,
            },
          ],
        },
      ],
    };
    const source = nativeThread({
      turns: [nativeTurn(0), boundaryTurn, nativeTurn(1)],
    });
    const invalidCopies = [
      {
        name: "ordinary turn wrapper identity",
        turns: [
          { ...nativeTurn(0), id: "renumbered-ordinary-turn" },
          boundaryTurn,
          nativeTurn(1),
        ],
      },
      {
        name: "boundary item identity",
        turns: [
          nativeTurn(0),
          {
            ...boundaryTurn,
            items: [{ ...boundaryTurn.items[0]!, id: "changed-boundary-item" }],
          },
          nativeTurn(1),
        ],
      },
      {
        name: "boundary content",
        turns: [
          nativeTurn(0),
          {
            ...boundaryTurn,
            items: [
              {
                ...boundaryTurn.items[0]!,
                fragments: [
                  {
                    ...boundaryTurn.items[0]!.fragments[0]!,
                    text: "Changed boundary content",
                  },
                ],
              },
            ],
          },
          nativeTurn(1),
        ],
      },
      {
        name: "boundary signature",
        turns: [
          nativeTurn(0),
          {
            ...boundaryTurn,
            items: [
              {
                ...boundaryTurn.items[0]!,
                fragments: [
                  {
                    ...boundaryTurn.items[0]!.fragments[0]!,
                    hookRunId: codexForkContextBoundaryHookRunId({
                      toolProvenanceKey,
                      tenantId: scope.tenantId,
                      principalId: scope.principalId,
                      backendInstanceId: instance.id,
                      nativeThreadId: "unrelated-thread",
                      correlationAncestorThreadIds: [],
                      applicationOperationId: "source-boundary",
                    }),
                  },
                ],
              },
            ],
          },
          nativeTurn(1),
        ],
      },
    ];

    for (const [index, invalidCopy] of invalidCopies.entries()) {
      const harness = new RpcHarness();
      const target = driver(harness);
      enqueueCompleteLegacyRead(harness, source);
      const checkpoint = await target.resolveBranchCheckpoint({
        ...attachInput(),
        selection: latestCompleted("turn-1"),
      });
      const applicationOperationId = `invalid-copy-${index}`;
      const forkMarker = codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: source.id,
        correlationAncestorThreadIds: [],
        applicationOperationId,
      });
      const child = nativeThread({
        id: `invalid-copy-child-${index}`,
        sessionId: `invalid-copy-session-${index}`,
        forkedFromId: source.id,
        threadSource: forkMarker,
        turns: invalidCopy.turns,
      });
      enqueueCompleteLegacyRead(harness, source);
      harness.enqueue(
        "thread/fork",
        resumeResult({ ...child, turns: [], status: { type: "idle" } }),
      );

      await expect(
        target.branchConversation({
          scope,
          childApplicationThreadId: `invalid-copy-application-${index}`,
          applicationOperationId,
          source: { kind: "user" },
          sourceBinding: binding(),
          sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
          workspace,
          sourceCheckpoint: checkpoint,
          creationCorrelation: `invalid-copy-correlation-${index}`,
        }),
        invalidCopy.name,
      ).resolves.toMatchObject({
        backendConversationId: child.id,
      });
      expect(harness.retirements, invalidCopy.name).toEqual([]);
    }
  });

  it("forks an explicit earlier completed turn while a later Codex turn is active", async () => {
    const inheritedBoundaryHookRunId = codexForkContextBoundaryHookRunId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "inherited-source-boundary",
    });
    const inheritedBoundaryTurn = {
      ...nativeTurn(99),
      id: "inherited-boundary-turn",
      items: [
        {
          type: "hookPrompt" as const,
          id: "inherited-boundary-item",
          fragments: [
            {
              text: USER_FORK_CONTEXT_BOUNDARY.content,
              hookRunId: inheritedBoundaryHookRunId,
            },
          ],
        },
      ],
    };
    const source = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [
        nativeTurn(0),
        inheritedBoundaryTurn,
        {
          ...nativeTurn(1),
          status: "inProgress",
          completedAt: null,
          durationMs: null,
        },
      ],
    });
    const discoveryHarness = new RpcHarness();
    const discoveryDriver = driver(discoveryHarness);
    discoveryHarness.enqueue(
      "thread/read",
      { thread: { ...source, turns: [] } },
      { thread: source },
    );
    const sourceRead = await readConversationHistory(discoveryDriver, attachInput());
    const selectedBackendTurnId = sourceRead.snapshot.orderedBackendTurnIds[0]!;

    const harness = new RpcHarness();
    const target = driver(harness);
    enqueueCompleteLegacyRead(harness, source);
    const checkpoint = await target.resolveBranchCheckpoint({
      ...attachInput(),
      selection: {
        kind: "selected_completed_turn",
        backendTurnId: selectedBackendTurnId,
        boundary: "completed_turn_inclusive",
      },
    });
    const forkMarker = codexForkCreationMarker({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: source.id,
      correlationAncestorThreadIds: [],
      applicationOperationId: "fork-active-source",
    });
    const child = nativeThread({
      id: "active-source-child",
      sessionId: "active-source-child-session",
      forkedFromId: source.id,
      threadSource: forkMarker,
      turns: [nativeTurn(0), inheritedBoundaryTurn],
    });
    enqueueCompleteLegacyRead(harness, source);
    harness.enqueue("thread/fork", resumeResult({ ...child, turns: [] }));

    await expect(
      target.branchConversation({
        scope,
        childApplicationThreadId: "application-active-source-child",
        applicationOperationId: "fork-active-source",
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "fork-active-source-correlation",
      }),
    ).resolves.toMatchObject({ backendConversationId: child.id });
    expect(
      harness.calls.find(({ method }) => method === "thread/fork")?.params,
    ).toMatchObject({
      threadId: source.id,
      lastTurnId: "turn-0",
      threadSource: forkMarker,
    });
  });

  it.each([
    { capturedStatus: "interrupted" as const, sourceAdvanced: false },
    { capturedStatus: "completed" as const, sourceAdvanced: true },
  ])(
    "forks the latest provider snapshot with a $capturedStatus captured leaf",
    async ({ capturedStatus, sourceAdvanced }) => {
      const activeTurn = {
        ...nativeTurn(1),
        status: "inProgress" as const,
        completedAt: null,
        durationMs: null,
      };
      const source = nativeThread({
        status: { type: "active", activeFlags: [] },
        turns: [nativeTurn(0), activeTurn],
      });
      const harness = new RpcHarness();
      const target = driver(harness);
      harness.enqueue("thread/read", { thread: { ...source, turns: [] } });
      const checkpoint = await target.resolveBranchCheckpoint({
        ...attachInput(),
        selection: { kind: "latest_provider_snapshot" },
      });
      const applicationOperationId = `fork-latest-snapshot-${capturedStatus}`;
      const forkMarker = codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: source.id,
        correlationAncestorThreadIds: [],
        applicationOperationId,
      });
      const persistedAfterRead = {
        type: "agentMessage" as const, moderation: null,
        id: "latest-snapshot-persisted-agent-item",
        text: "persisted after the checkpoint read",
        phase: "commentary" as const,
        memoryCitation: null,
        delivery: null,
        questions: null,
      };
      const child = nativeThread({
        id: "latest-snapshot-child",
        sessionId: "latest-snapshot-child-session",
        forkedFromId: source.id,
        threadSource: forkMarker,
        turns: [
          nativeTurn(0),
          {
            ...activeTurn,
            items: [
              ...activeTurn.items,
              ...(sourceAdvanced ? [persistedAfterRead] : []),
            ],
            status: capturedStatus,
            completedAt: 1_700_000_003,
            durationMs: 2_000,
          },
        ],
      });
      harness.enqueue("thread/read", { thread: { ...source, turns: [] } });
      harness.enqueue(
        "thread/fork",
        resumeResult({ ...child, turns: [], status: { type: "idle" } }),
      );

      const created = await target.branchConversation({
        scope,
        childApplicationThreadId: "application-latest-snapshot-child",
        applicationOperationId,
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "fork-latest-snapshot-correlation",
      });

      expect(
        harness.calls.find(({ method }) => method === "thread/fork")?.params,
      ).toEqual(expect.not.objectContaining({ lastTurnId: expect.anything() }));
      expect(
        harness.calls.some(({ method }) => method === "turn/interrupt"),
      ).toBe(false);
      expect(
        parseCodexBindingDetail(created.opaqueBindingDetail),
      ).toMatchObject({
        nativeAncestry: {
          forkedFromThreadId: source.id,
          sourceTurnId: null,
        },
      });
    },
  );

  it.each([
    { ids: "disjoint", response: "correct" },
    { ids: "overlapping", response: "correct" },
    { ids: "overlapping", response: "result_mismatch" },
    { ids: "overlapping", response: "child_mismatch" },
  ])("pins a fork to its source provider with $ids IDs and $response readback", async ({ ids, response }) => {
    const harness = new RpcHarness();
    const modelId = ids === "disjoint" ? "provider-a-model" : "shared-model";
    const selected = executionSettingsTuple({ model: modelId, reasoningEffort: "high" });
    harness.defaultModelOverrides = { id: ids === "disjoint" ? "provider-b-model" : modelId,
      model: ids === "disjoint" ? "provider-b-model" : modelId,
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }], defaultReasoningEffort: "low" };
    const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), { type: "catalog" },
      executionSettingsProvider({ desiredSettings: () => selected, freezeOperationSnapshot: () => ({ settings: selected }) }));
    await target.catalog({ scope, workspace });
    const source = nativeThread({ modelProvider: "provider-a", turns: [] });
    harness.enqueue("thread/read", { thread: source });
    const checkpoint = await target.resolveBranchCheckpoint({ ...attachInput(), selection: { kind: "latest_provider_snapshot" } });
    const applicationOperationId = `provider-fork-${ids}-${response}`;
    const forkMarker = codexForkCreationMarker({ toolProvenanceKey, tenantId: scope.tenantId, principalId: scope.principalId,
      backendInstanceId: instance.id, nativeThreadId: source.id, correlationAncestorThreadIds: [], applicationOperationId });
    const child = nativeThread({ id: "provider-fork-child", sessionId: "provider-fork-child-session", turns: [],
      modelProvider: response === "child_mismatch" ? "provider-b" : "provider-a", forkedFromId: source.id, threadSource: forkMarker });
    harness.enqueue("thread/read", { thread: source });
    harness.enqueue("model/list", (params: { modelProvider?: string }) => {
      expect(params.modelProvider).toBe("provider-a");
      return { data: [nativeModel({ id: modelId, model: modelId })], nextCursor: null };
    });
    harness.enqueue("thread/fork", { ...resumeResult(child), model: modelId, reasoningEffort: "high",
      modelProvider: response === "result_mismatch" ? "provider-b" : "provider-a" });
    const result = target.branchConversation({ scope, childApplicationThreadId: "provider-fork-application", applicationOperationId,
      source: { kind: "user" }, sourceBinding: binding(), sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
      workspace, sourceCheckpoint: checkpoint, creationCorrelation: "provider-fork-correlation" });
    if (response === "correct") await expect(result).resolves.toMatchObject({ backendConversationId: child.id });
    else {
      await expect(result).rejects.toMatchObject({ category: "submission_unknown", backendCode: "codex_fork_response_invalid", crossedSubmissionBoundary: true });
      expect(harness.retirements).toEqual([1]);
    }
    expect(harness.calls.find(({ method }) => method === "thread/fork")?.params)
      .toMatchObject({ modelProvider: "provider-a", model: modelId, config: expect.objectContaining({ model_reasoning_effort: "high" }) });
  });

  it("rejects a latest provider snapshot response that leaves the child active", async () => {
    const activeTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const source = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [nativeTurn(0), activeTurn],
    });
    const harness = new RpcHarness();
    const target = driver(harness);
    enqueueCompleteLegacyRead(harness, source);
    const checkpoint = await target.resolveBranchCheckpoint({
      ...attachInput(),
      selection: { kind: "latest_provider_snapshot" },
    });
    const forkMarker = codexForkCreationMarker({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: source.id,
      correlationAncestorThreadIds: [],
      applicationOperationId: "fork-malformed-latest-snapshot",
    });
    const malformedChild = nativeThread({
      id: "malformed-latest-snapshot-child",
      sessionId: "malformed-latest-snapshot-child-session",
      forkedFromId: source.id,
      threadSource: forkMarker,
      status: { type: "active", activeFlags: [] },
      turns: [nativeTurn(0), activeTurn],
    });
    enqueueCompleteLegacyRead(harness, source);
    harness.enqueue("thread/fork", resumeResult(malformedChild));

    await expect(
      target.branchConversation({
        scope,
        childApplicationThreadId: "application-malformed-latest-snapshot",
        applicationOperationId: "fork-malformed-latest-snapshot",
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "fork-malformed-latest-snapshot-correlation",
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      backendCode: "codex_fork_response_invalid",
      crossedSubmissionBoundary: true,
    });
    expect(harness.retirements).toEqual([1]);
  });

  it("classifies lost and malformed fork responses as uncertain and retires the daemon generation", async () => {
    for (const [index, forkResponse] of [
      new CodexRpcDeliveryError({
        code: "fork_unknown",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/fork",
      }),
      resumeResult(
        nativeThread({
          id: "ambiguous-child",
          forkedFromId: null,
          threadSource: "fork-ambiguous",
        }),
      ),
      {
        thread: nativeThread({
          id: "malformed-child",
          forkedFromId: "thread-1",
          threadSource: "fork-ambiguous",
        }),
      },
      new CodexRpcRemoteError({
        code: -32603,
        message: "internal failure after dispatch",
        generation: 1,
        method: "thread/fork",
      }),
      new CodexRpcRemoteError({
        code: -32099,
        message: "unrecognized provider failure",
        generation: 1,
        method: "thread/fork",
      }),
    ].entries()) {
      const harness = new RpcHarness();
      const target = driver(harness);
      enqueueCompleteLegacyRead(harness, nativeThread());
      const checkpoint = await target.resolveBranchCheckpoint({
        ...attachInput(),
        selection: latestCompleted("turn-0"),
      });
      enqueueCompleteLegacyRead(harness, nativeThread());
      harness.enqueue("thread/fork", forkResponse);
      await expect(
        target.branchConversation({
          scope,
          childApplicationThreadId: `application-uncertain-${index}`,
          applicationOperationId: `fork-uncertain-${index}`,
          source: { kind: "user" },
          sourceBinding: binding(),
          sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
          workspace,
          sourceCheckpoint: checkpoint,
          creationCorrelation: index === 0 ? "fork-lost" : "fork-ambiguous",
        }),
      ).rejects.toMatchObject({
        category: "submission_unknown",
        crossedSubmissionBoundary: true,
      });
      expect(harness.facade.lifecycleSnapshot()).toEqual({
        state: "unavailable",
        generation: 1,
      });
    }
  });

  it("fails closed without retrying when a sent native fork reaches its operation-specific timeout", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const source = nativeThread();
    enqueueCompleteLegacyRead(harness, source);
    const checkpoint = await target.resolveBranchCheckpoint({
      ...attachInput(),
      selection: latestCompleted("turn-0"),
    });
    enqueueCompleteLegacyRead(harness, source);
    harness.enqueue(
      "thread/fork",
      new CodexRpcDeliveryError({
        code: "codex_rpc_request_timeout",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/fork",
      }),
    );

    await expect(
      target.branchConversation({
        scope,
        childApplicationThreadId: "application-timeout-child",
        applicationOperationId: "fork-timeout",
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "fork-timeout",
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      backendCode: "codex_rpc_request_timeout",
      crossedSubmissionBoundary: true,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/fork"),
    ).toHaveLength(1);
    expect(
      harness.requestOptions.find(({ method }) => method === "thread/fork")
        ?.options,
    ).toEqual({ timeoutMilliseconds: 60_000, runtimeCorrelation: {
      kind: "fork", applicationOperationId: "fork-timeout", applicationThreadId: "application-timeout-child",
    } });
    expect(harness.retirements).toEqual([1]);
    expect(harness.facade.lifecycleSnapshot()).toEqual({
      state: "unavailable",
      generation: 1,
    });
  });

  it("fences a fork across daemon replacement and retires the generation that carried it", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const source = nativeThread();
    enqueueCompleteLegacyRead(harness, source);
    const checkpoint = await target.resolveBranchCheckpoint({
      ...attachInput(),
      selection: latestCompleted("turn-0"),
    });
    const forkMarker = codexForkCreationMarker({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: source.id,
      correlationAncestorThreadIds: [],
      applicationOperationId: "fork-generation-fence",
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...source, turns: [] } },
      { thread: source },
    );
    harness.enqueue("thread/fork", {
      ...resumeResult(
        nativeThread({
          id: "fork-generation-child",
          forkedFromId: source.id,
          threadSource: forkMarker,
        }),
      ),
      reasoningEffort: "low",
    });
    harness.after("thread/fork", () => harness.lifecycle("ready", 3));

    await expect(
      target.branchConversation({
        scope,
        childApplicationThreadId: "application-generation-child",
        applicationOperationId: "fork-generation-fence",
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "fork-generation-fence",
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      backendCode: "codex_fork_generation_changed",
      crossedSubmissionBoundary: true,
    });
    expect(harness.retirements).toEqual([1]);
    expect(harness.facade.lifecycleSnapshot()).toEqual({
      state: "ready",
      generation: 3,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/fork"),
    ).toHaveLength(1);
  });

  it("treats an explicit invalid-params fork rejection as definitely not created", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    enqueueCompleteLegacyRead(harness, nativeThread());
    const checkpoint = await target.resolveBranchCheckpoint({
      ...attachInput(),
      selection: latestCompleted("turn-0"),
    });
    enqueueCompleteLegacyRead(harness, nativeThread());
    harness.enqueue(
      "thread/fork",
      new CodexRpcRemoteError({
        code: -32602,
        message: "invalid params",
        generation: 1,
        method: "thread/fork",
      }),
    );

    await expect(
      target.branchConversation({
        scope,
        childApplicationThreadId: "application-rejected-child",
        applicationOperationId: "fork-rejected",
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "fork-rejected",
      }),
    ).rejects.toMatchObject({
      category: "rejected",
      crossedSubmissionBoundary: false,
    });
    expect(harness.facade.lifecycleSnapshot()).toEqual({
      state: "ready",
      generation: 1,
    });
  });
});

describe("Codex archived history reader", () => {
  const snapshotInput = () => ({ signal: new AbortController().signal });

  function enqueueHead(harness: RpcHarness, indexes: number[], nextCursor: string | null = null) {
    const metadata = paginatedThread({ status: { type: "notLoaded" } });
    harness.enqueue("thread/read", { thread: metadata }, { thread: metadata });
    harness.enqueue("thread/turns/list", {
      data: indexes.map(notLoadedTurn), nextCursor, backwardsCursor: indexes.length ? "captured-head" : null,
    });
    harness.enqueue("thread/items/list", ...indexes.map(paginatedItems));
    return metadata;
  }

  it("reads and locates legacy history without credentials, execution settings, ownership or native resume", async () => {
    const acquire = vi.fn(async () => { throw new Error("archived_source_thread"); });
    const desiredSettings = vi.fn(() => { throw new Error("execution_settings_must_not_load"); });
    const reattachThread = vi.fn(async () => { throw new Error("native_session_must_not_reattach"); });
    const detachThread = vi.fn(async () => undefined);
    const harness = new RpcHarness({ reattachThread, detachThread });
    const ownership = new CodexConversationOwnershipRegistry();
    const target = driver(harness, connection, ownership, catalogModelPolicy,
      executionSettingsProvider({ desiredSettings }), undefined, undefined, { acquire });
    const reader = await target.openHistory(attachInput());
    expect(harness.calls).toEqual([]);
    enqueueCompleteLegacyRead(harness, nativeThread({ turns: Array.from({ length: 17 }, (_, index) => nativeTurn(index)) }));
    const initial = await reader.readSnapshot(snapshotInput());
    expect(initial.snapshot.orderedBackendTurnIds).toEqual(
      Array.from({ length: 10 }, (_, index) => codexBackendTurnId("thread-1", `turn-${index + 7}`)),
    );
    expect(initial.history.previousCursor).toBeDefined();
    const page = await reader.history({ cursor: initial.history.previousCursor, limit: 3 });
    expect(page.orderedBackendTurnIds).toEqual([4, 5, 6].map(index => codexBackendTurnId("thread-1", `turn-${index}`)));
    const located = await reader.locateTurn({
      matchesBackendTurnId: id => id === codexBackendTurnId("thread-1", "turn-0"), maximumTurnCandidates: 17,
    });
    expect(located).toMatchObject({ status: "found", page: { orderedBackendTurnIds: [codexBackendTurnId("thread-1", "turn-0")] } });
    expect(await reader.locateTurn({ matchesBackendTurnId: () => false, maximumTurnCandidates: 2 })).toEqual({ status: "search_limit_reached" });
    expect(await reader.locateTurn({ matchesBackendTurnId: () => false, maximumTurnCandidates: 17 })).toEqual({ status: "not_found" });
    expect(await reader.backendCapabilities()).toMatchObject({ supportsHistory: true, actions: [], deliveryModes: [], interactionKinds: [] });
    expect(await reader.usage()).toEqual({});
    initial.snapshot.orderedBackendTurnIds.splice(0);
    expect((await reader.readSnapshot(snapshotInput())).snapshot.orderedBackendTurnIds).toHaveLength(10);
    expect(ownership.size()).toBe(0);
    await reader.close();
    await reader.close();
    await expect(reader.history({ limit: 1 })).rejects.toMatchObject({ backendCode: "codex_history_reader_closed" });
    expect(acquire).not.toHaveBeenCalled();
    expect(desiredSettings).not.toHaveBeenCalled();
    expect(reattachThread).not.toHaveBeenCalled();
    expect(detachThread).not.toHaveBeenCalled();
    expect(harness.calls.map(({ method }) => method)).toEqual(["thread/read", "thread/read"]);
  });

  it("does not establish an existing uninitialized execution owner while reading", async () => {
    const harness = new RpcHarness();
    const ownership = new CodexConversationOwnershipRegistry();
    const target = driver(harness, connection, ownership);
    const handle = await target.attach(attachInput());
    enqueueCompleteLegacyRead(harness, nativeThread());
    const reader = await target.openHistory(attachInput());
    await reader.readSnapshot(snapshotInput());
    await reader.close();
    expect(ownership.size()).toBe(1);
    expect(harness.calls.map(({ method }) => method)).toEqual(["thread/read", "thread/read"]);
    await handle.close();
    expect(ownership.size()).toBe(0);
  });

  it("pages and seeks from the captured paginated head with stable normalized identities and opaque cursors", async () => {
    const harness = new RpcHarness();
    const reader = await driver(harness).openHistory(attachInput());
    const metadata = enqueueHead(harness, Array.from({ length: 10 }, (_, index) => 13 - index), "older-3");
    const first = await reader.readSnapshot(snapshotInput());
    expect(first.history.previousCursor).toBeDefined();
    expect(first.history.previousCursor).not.toContain("older-3");
    const cached = await reader.history({ limit: 3 });
    expect(cached.orderedBackendTurnIds).toEqual([11, 12, 13].map(index => codexBackendTurnId("thread-1", `turn-${index}`)));
    harness.enqueue("thread/read", { thread: metadata }, { thread: metadata });
    harness.enqueue("thread/turns/list", { data: [13, 12, 11, 10, 9].map(notLoadedTurn), nextCursor: "older-8", backwardsCursor: "captured-head" });
    harness.enqueue("thread/items/list", paginatedItems(10), paginatedItems(9));
    const insideHead = await reader.history({ cursor: cached.previousCursor, limit: 2 });
    expect(insideHead.orderedBackendTurnIds).toEqual([9, 10].map(index => codexBackendTurnId("thread-1", `turn-${index}`)));
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list").at(-1)?.params).toMatchObject({ cursor: "captured-head", limit: 5 });
    harness.enqueue("thread/read", { thread: metadata }, { thread: metadata });
    harness.enqueue("thread/turns/list", { data: [3, 2].map(notLoadedTurn), nextCursor: "older-1", backwardsCursor: "older-3" });
    harness.enqueue("thread/items/list", paginatedItems(3), paginatedItems(2));
    const older = await reader.history({ cursor: first.history.previousCursor, limit: 2 });
    expect(older.orderedBackendTurnIds).toEqual([2, 3].map(index => codexBackendTurnId("thread-1", `turn-${index}`)));
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list").at(-1)?.params).toMatchObject({ cursor: "older-3", limit: 2 });
    harness.enqueue("thread/read", { thread: metadata }, { thread: metadata });
    harness.enqueue("thread/turns/list", { data: [13, 12, 11, 10, 9, 8, 7].map(notLoadedTurn), nextCursor: "older-6", backwardsCursor: "captured-head" });
    harness.enqueue("thread/items/list", paginatedItems(7));
    const beforeLocate = harness.calls.filter(({ method }) => method === "thread/items/list").length;
    expect(await reader.locateTurn({ matchesBackendTurnId: id => id === codexBackendTurnId("thread-1", "turn-7"), maximumTurnCandidates: 7 }))
      .toMatchObject({ status: "found", page: { orderedBackendTurnIds: [codexBackendTurnId("thread-1", "turn-7")] } });
    expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(beforeLocate + 1);
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list").at(-1)?.params).toMatchObject({ cursor: "captured-head", limit: 7 });
    const beforeRepeat = harness.calls.length;
    expect(await reader.readSnapshot(snapshotInput())).toEqual(first);
    expect(harness.calls).toHaveLength(beforeRepeat);
    await reader.close();
    expect(new Set(harness.calls.map(({ method }) => method))).toEqual(new Set(["thread/read", "thread/turns/list", "thread/items/list"]));
  });

  it("starts larger history requests at the captured head and preserves continuation", async () => {
    const harness = new RpcHarness();
    const reader = await driver(harness).openHistory(attachInput());
    const metadata = enqueueHead(harness, Array.from({ length: 10 }, (_, index) => 13 - index), "older-3");
    await reader.readSnapshot(snapshotInput());
    const indexes = Array.from({ length: 12 }, (_, index) => 13 - index);
    harness.enqueue("thread/read", { thread: metadata }, { thread: metadata });
    harness.enqueue("thread/turns/list", { data: indexes.map(notLoadedTurn), nextCursor: "older-1", backwardsCursor: "captured-head" });
    harness.enqueue("thread/items/list", ...indexes.map(paginatedItems));
    const expanded = await reader.history({ limit: 12 });
    expect(expanded.orderedBackendTurnIds).toHaveLength(12);
    expect(expanded.previousCursor).toBeDefined();
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list").at(-1)?.params).toMatchObject({ cursor: "captured-head", limit: 12 });
    await reader.close();
  });

  it.each(["legacy", "paginated"] as const)("rejects %s cursors from another reader", async mode => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const first = await target.openHistory(attachInput());
    const second = await target.openHistory(attachInput());
    const metadata = paginatedThread({ status: { type: "notLoaded" } });
    const acquire = async (reader: Awaited<ReturnType<typeof target.openHistory>>) => {
      if (mode === "legacy") enqueueCompleteLegacyRead(harness, nativeThread({ turns: Array.from({ length: 12 }, (_, index) => nativeTurn(index)) }));
      else enqueueHead(harness, Array.from({ length: 10 }, (_, index) => 11 - index), "older-1");
      return await reader.readSnapshot(snapshotInput());
    };
    const snapshot = await acquire(first);
    await acquire(second);
    if (mode === "paginated") harness.enqueue("thread/read", { thread: metadata });
    await expect(second.history({ cursor: snapshot.history.previousCursor, limit: 1 })).rejects.toMatchObject({ category: "rejected", backendCode: "codex_history_cursor_invalid" });
    await first.close();
    await second.close();
  });

  it("fails closed when native history changes during acquisition or later paging", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const first = await target.openHistory(attachInput());
    const metadata = enqueueHead(harness, Array.from({ length: 10 }, (_, index) => 11 - index), "older");
    harness.queues.get("thread/read")![1] = { thread: { ...metadata, updatedAt: metadata.updatedAt + 1 } };
    await expect(first.readSnapshot(snapshotInput())).rejects.toMatchObject({ category: "unavailable", retryable: true, backendCode: "codex_history_reconciliation_required" });
    await expect(first.history({ limit: 1 })).rejects.toMatchObject({ backendCode: "codex_history_not_established" });
    await first.close();
    const reader = await target.openHistory(attachInput());
    enqueueHead(harness, Array.from({ length: 10 }, (_, index) => 11 - index), "older");
    const snapshot = await reader.readSnapshot(snapshotInput());
    harness.enqueue("thread/read", { thread: { ...metadata, sessionId: "replacement-session" } });
    await expect(reader.history({ cursor: snapshot.history.previousCursor, limit: 1 })).rejects.toMatchObject({ backendCode: "codex_history_reconciliation_required" });
    const callsBeforeReplacement = harness.calls.length;
    harness.lifecycle("ready", 2);
    await expect(reader.locateTurn({ matchesBackendTurnId: () => true, maximumTurnCandidates: 1 })).rejects.toMatchObject({ backendCode: "codex_history_reconciliation_required" });
    expect(harness.calls).toHaveLength(callsBeforeReplacement);
    await reader.close();
  });

  it("keeps an empty paginated acquisition empty without resuming it", async () => {
    const harness = new RpcHarness();
    const reader = await driver(harness).openHistory(attachInput());
    enqueueHead(harness, []);
    const snapshot = await reader.readSnapshot(snapshotInput());
    expect(snapshot).toMatchObject({ snapshot: { orderedBackendTurnIds: [], runState: "idle" }, history: { operational: true } });
    expect(snapshot.history.previousCursor).toBeUndefined();
    expect((await reader.history({ limit: 500 })).orderedBackendTurnIds).toEqual([]);
    expect(await reader.locateTurn({ matchesBackendTurnId: () => true, maximumTurnCandidates: 1 })).toEqual({ status: "not_found" });
    expect(harness.calls.map(({ method }) => method)).toEqual(["thread/read", "thread/turns/list", "thread/read"]);
    await reader.close();
  });

  it("invalidates its passive handle after a client generation change so the next reader can recover", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const first = historyConversationHandle(binding(), await target.openHistory(attachInput()));
    const invalidated = vi.fn();
    first.subscribe(invalidated);
    enqueueHead(harness, Array.from({ length: 10 }, (_, index) => 11 - index), "older");
    const snapshot = await first.establishProjection(snapshotInput());
    harness.lifecycle("ready", 2);
    await expect(first.history({ cursor: snapshot.history.previousCursor, limit: 1 }))
      .rejects.toMatchObject({ backendCode: "codex_history_reconciliation_required", retryable: true });
    expect(invalidated).toHaveBeenCalledWith({ type: "resnapshot_required", reason: "provider_handle_closed" });
    await first.close();
    const second = historyConversationHandle(binding(), await target.openHistory(attachInput()));
    enqueueHead(harness, [1, 0]);
    try {
      expect((await second.establishProjection(snapshotInput())).snapshot.orderedBackendTurnIds).toHaveLength(2);
      expect((await second.history({ limit: 1 })).orderedBackendTurnIds).toHaveLength(1);
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
    } finally { await second.close(); }
  });

  it.each(["abort", "close"] as const)("settles a blocked read promptly on %s", async action => {
    const harness = new RpcHarness();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    harness.enqueue("thread/read", () => { entered(); return new Promise(() => undefined); });
    const reader = await driver(harness).openHistory(attachInput());
    const controller = new AbortController();
    const pending = reader.readSnapshot({ signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject(action === "close" ? { backendCode: "codex_history_reader_closed" } : { message: "cancelled_read" });
    await started;
    if (action === "close") await reader.close();
    else controller.abort(new Error("cancelled_read"));
    await rejected;
    expect(harness.requestOptions[0]?.options.signal?.aborted).toBe(true);
    await reader.close();
  });
});

describe("CodexConversationHandle", () => {
  it("classifies native execution axes independently", () => {
    expect(
      codexObservedExecutionSettings(
        "gpt-5.6",
        "low",
        "default",
        "on-request",
        "user",
        {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      ),
    ).toEqual({
      model: "gpt-5.6",
      reasoningEffort: "low",
      serviceTier: "standard",
      serviceTierClassification: "recognized",
      sandboxMode: "workspace-write",
      sandboxClassification: "recognized",
      networkAccess: "disabled",
      networkClassification: "recognized",
      approvalPolicy: "on-request",
      approvalPolicyClassification: "recognized",
      approvalReviewer: "user",
      approvalReviewerClassification: "recognized",
      policyObservation: "complete",
    });

    expect(
      codexObservedExecutionSettings(
        "gpt-5.6",
        "high",
        "default",
        {
          granular: {
            sandbox_approval: true,
            rules: true,
            skill_approval: true,
            request_permissions: true,
            mcp_elicitations: true,
          },
        },
        "guardian_subagent",
        {
          type: "workspaceWrite",
          writableRoots: ["/tmp"],
          networkAccess: true,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      ),
    ).toEqual({
      model: "gpt-5.6",
      reasoningEffort: "high",
      serviceTier: "standard",
      serviceTierClassification: "recognized",
      sandboxMode: null,
      sandboxClassification: "external_custom",
      networkAccess: "enabled",
      networkClassification: "recognized",
      approvalPolicy: null,
      approvalPolicyClassification: "external_custom",
      approvalReviewer: null,
      approvalReviewerClassification: "external_custom",
      policyObservation: "complete",
    });

    expect(
      codexObservedExecutionSettings(
        "gpt-5.6",
        "low",
        "default",
        "on-request",
        "auto_review",
        { type: "externalSandbox", networkAccess: "enabled" },
      ),
    ).toEqual({
      model: "gpt-5.6",
      reasoningEffort: "low",
      serviceTier: "standard",
      serviceTierClassification: "recognized",
      sandboxMode: null,
      sandboxClassification: "external_custom",
      networkAccess: "enabled",
      networkClassification: "recognized",
      approvalPolicy: "on-request",
      approvalPolicyClassification: "recognized",
      approvalReviewer: "auto_review",
      approvalReviewerClassification: "recognized",
      policyObservation: "complete",
    });

    expect(
      codexObservedExecutionSettings("gpt-5.6", "low", null, "never", "user", {
        type: "readOnly",
        networkAccess: false,
      }),
    ).toMatchObject({
      serviceTier: null,
      serviceTierClassification: "external_custom",
    });
  });

  it("establishes from one metadata read and projects only the resumed history", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const resumedThread = nativeThread({
      turns: [nativeTurn(0), nativeTurn(1)],
    });
    harness.enqueue("thread/read", {
      thread: nativeThread({ turns: [] }),
    });
    harness.enqueue("thread/resume", resumeResult(resumedThread));

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(2);
    const reads = harness.calls.filter(
      ({ method }) => method === "thread/read",
    );
    expect(reads).toEqual([
      {
        method: "thread/read",
        params: { threadId: "thread-1", includeTurns: false },
      },
    ]);
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);
    expect(
      reads.filter(
        ({ params }) =>
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toEqual([]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("revalidates metadata before resume when the daemon changes during CLI acquisition", async () => {
    const harness = new RpcHarness();
    let acquisitionCount = 0;
    const acquire = vi.fn(async () => {
      acquisitionCount += 1;
      if (acquisitionCount === 1) {
        expect(
          harness.calls
            .filter(
              ({ method }) =>
                method === "thread/read" || method === "thread/resume",
            )
            .map(({ method }) => method),
        ).toEqual(["thread/read"]);
        harness.lifecycle("ready", 2);
      }
      return {
        availability: "unavailable" as const,
        reason: "network_disabled" as const,
      };
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider(),
        undefined,
        undefined,
        { acquire },
      ),
    );
    harness.enqueue(
      "thread/read",
      { thread: nativeThread({ turns: [] }) },
      { thread: nativeThread({ turns: [] }) },
    );
    harness.enqueue("thread/resume", resumeResult());

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(1);
    expect(
      harness.calls
        .filter(
          ({ method }) =>
            method === "thread/read" || method === "thread/resume",
        )
        .map(({ method, params }) => ({ method, params })),
    ).toEqual([
      {
        method: "thread/read",
        params: { threadId: "thread-1", includeTurns: false },
      },
      {
        method: "thread/read",
        params: { threadId: "thread-1", includeTurns: false },
      },
      {
        method: "thread/resume",
        params: {
          threadId: "thread-1",
          model: "gpt-5.6",
          sandbox: "read-only",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          config: {
            model_reasoning_effort: "low",
            "features.step_model_switching": true,
            shell_environment_policy: scrubbedAgentToolShellEnvironmentPolicy,
          },
        },
      },
    ]);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(harness.facade.lifecycleSnapshot()).toEqual({
      state: "ready",
      generation: 2,
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rejects every unsafe native binding before resume", async () => {
    const unsafeThreads = [
      nativeThread({ id: "another-thread" }),
      nativeThread({ cwd: "/other-workspace" }),
      nativeThread({ ephemeral: true }),
      nativeThread({ parentThreadId: "parent-thread" }),
      nativeThread({ source: { custom: "integration" } }),
      nativeThread({ source: { subAgent: "review" } }),
    ];

    for (const unsafeThread of unsafeThreads) {
      const harness = new RpcHarness();
      const target = driver(harness);
      const handle = await attachIdle(harness, target);
      harness.enqueue("thread/read", { thread: unsafeThread });

      await expect(
        handle.establishProjection({
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({
        category: "permission_denied",
        backendCode: "codex_thread_binding_mismatch",
      });
      expect(harness.calls).toEqual([
        {
          method: "thread/read",
          params: { threadId: "thread-1", includeTurns: false },
        },
      ]);
      expect(
        harness.calls.some(({ method }) => method === "thread/resume"),
      ).toBe(false);

      await handle.close();
      const replacement = await target.attach(attachInput());
      await replacement.close();
    }
  });

  it("branches exactly on Codex history mode and hydrates paginated history privately", async () => {
    const metadataHarness = new RpcHarness();
    const metadataHandle = await attachIdle(metadataHarness);
    metadataHarness.enqueue("thread/read", {
      thread: paginatedThread(),
    });
    metadataHarness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: [notLoadedTurn(1), notLoadedTurn(0)],
      }),
    );
    metadataHarness.enqueue(
      "thread/items/list",
      paginatedItems(1),
      paginatedItems(0),
    );
    const established = await metadataHandle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(established.snapshot.orderedBackendTurnIds).toEqual([
      codexBackendTurnId("thread-1", "turn-0"),
      codexBackendTurnId("thread-1", "turn-1"),
    ]);
    expect(
      metadataHarness.calls.filter(({ method }) =>
        [
          "thread/read",
          "thread/resume",
          "thread/turns/list",
          "thread/items/list",
        ].includes(method),
      ),
    ).toEqual([
      {
        method: "thread/read",
        params: { threadId: "thread-1", includeTurns: false },
      },
      {
        method: "thread/resume",
        params: {
          threadId: "thread-1",
          model: "gpt-5.6",
          sandbox: "read-only",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          config: {
            model_reasoning_effort: "low",
            "features.step_model_switching": true,
            shell_environment_policy: scrubbedAgentToolShellEnvironmentPolicy,
          },
          excludeTurns: true,
          initialTurnsPage: {
            limit: 10,
            sortDirection: "desc",
            itemsView: "notLoaded",
          },
        },
      },
      {
        method: "thread/items/list",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          cursor: "item-head",
          limit: 100,
          sortDirection: "desc",
        },
      },
      {
        method: "thread/items/list",
        params: {
          threadId: "thread-1",
          turnId: "turn-0",
          cursor: "item-head",
          limit: 100,
          sortDirection: "desc",
        },
      },
    ]);
    expect(
      metadataHarness.calls.some(
        ({ method }) => method === "thread/turns/list",
      ),
    ).toBe(false);
    metadataHarness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await metadataHandle.close();

    const changedHarness = new RpcHarness();
    const changedHandle = await attachIdle(changedHarness);
    changedHarness.enqueue("thread/read", { thread: nativeThread() });
    changedHarness.enqueue("thread/resume", {
      ...resumeResult(),
      thread: paginatedThread(),
    });
    await expect(
      changedHandle.establishProjection({
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_history_mode_changed",
    });
    changedHarness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await changedHandle.close();

    const reverseHarness = new RpcHarness();
    const reverseHandle = await attachIdle(reverseHarness);
    reverseHarness.enqueue("thread/read", { thread: paginatedThread() });
    reverseHarness.enqueue("thread/resume", resumeResult());
    await expect(
      reverseHandle.establishProjection({
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_history_mode_changed",
    });
    reverseHarness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await reverseHandle.close();
  });

  it("hydrates a paginated resume from its inclusive item boundary in normalized order", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const items = ["oldest", "middle", "boundary"].map((label) => ({
      ...nativeTurn(0).items[0],
      id: `item-${label}`,
      content: [
        {
          type: "text" as const,
          text: label,
          text_elements: [],
        },
      ],
    }));
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: [notLoadedTurn(0)],
        itemsBackwardsCursor: "item-boundary",
      }),
    );
    harness.enqueue(
      "thread/items/list",
      {
        data: [items[2], items[1]].map((item) => ({
          startedAtMs: null,
          completedAtMs: null,
          turnId: "turn-0",
          item,
        })),
        nextCursor: "older-items",
        backwardsCursor: "item-boundary",
      },
      {
        data: [{ startedAtMs: null, completedAtMs: null, turnId: "turn-0", item: items[0] }],
        nextCursor: null,
        backwardsCursor: "older-items",
      },
    );

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const turn =
      established.snapshot.turnsById[codexBackendTurnId("thread-1", "turn-0")]!;
    expect(
      turn.orderedBackendItemIds.flatMap((itemId) => {
        const item = established.snapshot.itemsById[itemId]!;
        return item.semanticKind === "user_message"
          ? item.content.flatMap((part) =>
              part.kind === "text" ? [part.text.text] : [],
            )
          : [];
      }),
    ).toEqual(["oldest", "middle", "boundary"]);
    expect(
      harness.calls
        .filter(({ method }) => method === "thread/items/list")
        .map(({ params }) => params),
    ).toEqual([
      {
        threadId: "thread-1",
        turnId: "turn-0",
        cursor: "item-boundary",
        limit: 100,
        sortDirection: "desc",
      },
      {
        threadId: "thread-1",
        turnId: "turn-0",
        cursor: "older-items",
        limit: 100,
        sortDirection: "desc",
      },
    ]);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not read items when a paginated resume has no durable item boundary", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: [notLoadedTurn(0)],
        itemsBackwardsCursor: null,
      }),
    );

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const turn =
      established.snapshot.turnsById[codexBackendTurnId("thread-1", "turn-0")]!;
    expect(turn.orderedBackendItemIds).toEqual([]);
    expect(
      harness.calls.some(({ method }) => method === "thread/items/list"),
    ).toBe(false);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("locates one legacy turn outside the retained snapshot without provider reads", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const thread = nativeThread({
      turns: Array.from({ length: 12 }, (_, index) => nativeTurn(index)),
    });
    await establish(harness, handle, thread);
    const callsAfterEstablishment = harness.calls.length;
    const targetBackendTurnId = codexBackendTurnId("thread-1", "turn-0");

    await expect(
      handle.locateTurn({
        matchesBackendTurnId: (candidate) => candidate === targetBackendTurnId,
        maximumTurnCandidates: 12,
      }),
    ).resolves.toMatchObject({
      status: "found",
      page: { orderedBackendTurnIds: [targetBackendTurnId] },
    });
    expect(harness.calls).toHaveLength(callsAfterEstablishment);
    await expect(
      handle.locateTurn({
        matchesBackendTurnId: (candidate) => candidate === targetBackendTurnId,
        maximumTurnCandidates: 11,
      }),
    ).resolves.toEqual({ status: "search_limit_reached" });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("scans paginated turn shells and hydrates only the located turn", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from(
      { length: 10 },
      (_, offset) => 11 - offset,
    );
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });
    const itemReadsAfterEstablishment = harness.calls.filter(
      ({ method }) => method === "thread/items/list",
    ).length;
    const abandonedLocatedTurn = {
      ...notLoadedTurn(0),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    harness.enqueue(
      "thread/turns/list",
      {
        data: initialIndexes.map(notLoadedTurn),
        nextCursor: "older-turns",
        backwardsCursor: "turns-head",
      },
      {
        data: [notLoadedTurn(1), abandonedLocatedTurn],
        nextCursor: null,
        backwardsCursor: "older-turns",
      },
    );
    harness.enqueue("thread/items/list", timedPaginatedItems(0));
    const targetBackendTurnId = codexBackendTurnId("thread-1", "turn-0");

    const located = await handle.locateTurn({
        matchesBackendTurnId: (candidate) => candidate === targetBackendTurnId,
        maximumTurnCandidates: 12,
      });
    expect(located).toMatchObject({
      status: "found",
      page: {
        orderedBackendTurnIds: [targetBackendTurnId],
        turnsById: {
          [targetBackendTurnId]: {
            status: "interrupted",
            endedBy: "interrupted",
          },
        },
      },
    });
    if (located.status !== "found") throw new Error("expected located turn");
    expect(Object.values(located.page.itemsById)[0]).toMatchObject({
      startedAt: "2023-11-14T22:13:22.000Z", completedAt: "2023-11-14T22:13:22.500Z",
    });
    expect(
      harness.calls
        .filter(({ method }) => method === "thread/turns/list")
        .slice(-2)
        .map(({ params }) => params),
    ).toEqual([
      {
        threadId: "thread-1",
        limit: 12,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
      {
        threadId: "thread-1",
        cursor: "older-turns",
        limit: 2,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
    ]);
    expect(
      harness.calls.filter(({ method }) => method === "thread/items/list"),
    ).toHaveLength(itemReadsAfterEstablishment + 1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("reports a paginated locate bound without hydrating candidates", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from(
      { length: 10 },
      (_, offset) => 9 - offset,
    );
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });
    const itemReadsAfterEstablishment = harness.calls.filter(
      ({ method }) => method === "thread/items/list",
    ).length;
    harness.enqueue("thread/turns/list", {
      data: initialIndexes.slice(0, 3).map(notLoadedTurn),
      nextCursor: "older-turns",
      backwardsCursor: "turns-head",
    });

    await expect(
      handle.locateTurn({
        matchesBackendTurnId: () => false,
        maximumTurnCandidates: 3,
      }),
    ).resolves.toEqual({ status: "search_limit_reached" });
    expect(
      harness.calls.filter(({ method }) => method === "thread/items/list"),
    ).toHaveLength(itemReadsAfterEstablishment);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("distinguishes paginated absence from a non-progressing provider cursor", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 2 }, (_, offset) => 1 - offset);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });
    const itemReadsAfterEstablishment = harness.calls.filter(
      ({ method }) => method === "thread/items/list",
    ).length;
    harness.enqueue("thread/turns/list", {
      data: initialIndexes.map(notLoadedTurn),
      nextCursor: null,
      backwardsCursor: "turns-head",
    });
    await expect(
      handle.locateTurn({
        matchesBackendTurnId: () => false,
        maximumTurnCandidates: 10,
      }),
    ).resolves.toEqual({ status: "not_found" });

    harness.enqueue(
      "thread/turns/list",
      {
        data: [notLoadedTurn(1)],
        nextCursor: "stalled",
        backwardsCursor: "turns-head",
      },
      {
        data: [notLoadedTurn(0)],
        nextCursor: "stalled",
        backwardsCursor: "stalled",
      },
    );
    await expect(
      handle.locateTurn({
        matchesBackendTurnId: () => false,
        maximumTurnCandidates: 10,
      }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_paginated_turn_cursor_no_progress",
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/items/list"),
    ).toHaveLength(itemReadsAfterEstablishment);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("hydrates a paginated turn beyond the former 2,000-item ceiling", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const items = Array.from({ length: 2_001 }, (_, index) => ({
      type: "agentMessage" as const, moderation: null,
      id: `long-running-item-${index}`,
      text: "progress",
      phase: null,
      memoryCitation: null,
      delivery: null,
      questions: null,
    }));
    const itemPages = Array.from(
      { length: Math.ceil(items.length / 100) },
      (_, pageIndex) => {
        const data = items
          .slice(pageIndex * 100, (pageIndex + 1) * 100)
          .map((item) => ({ startedAtMs: null, completedAtMs: null, turnId: "turn-0", item }));
        return {
          data,
          nextCursor:
            pageIndex === Math.ceil(items.length / 100) - 1
              ? null
              : `long-running-items-${pageIndex + 1}`,
          backwardsCursor: "long-running-items-head",
        };
      },
    );

    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: [notLoadedTurn(0)] }),
    );
    harness.enqueue("thread/items/list", ...itemPages);

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const turn =
      established.snapshot.turnsById[
        established.snapshot.orderedBackendTurnIds[0]!
      ]!;
    expect(turn.orderedBackendItemIds).toHaveLength(items.length);
    expect(established.snapshot.runState).toBe("idle");

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("distinguishes and hydrates a durable active paginated head", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const active = {
      ...notLoadedTurn(1),
      status: "inProgress" as const,
      completedAt: null,
    };
    const activeThread = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        thread: activeThread,
        shells: [active, notLoadedTurn(0)],
      }),
    );
    harness.enqueue("thread/turns/list", {
      data: [active],
      nextCursor: "after-active",
      backwardsCursor: "turns-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(1), paginatedItems(0));

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const newest = await handle.history({ limit: 1 });
    expect(newest.orderedBackendTurnIds).toEqual([
      codexBackendTurnId("thread-1", "turn-1"),
    ]);
    expect(newest.previousCursor).toBeDefined();

    harness.enqueue("thread/turns/list", {
      data: [active, notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "turns-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(0));
    const durableNewest = await handle.history({
      limit: 1,
      cursor: newest.previousCursor,
    });
    expect(durableNewest.orderedBackendTurnIds).toEqual([
      codexBackendTurnId("thread-1", "turn-0"),
    ]);
    expect(durableNewest.previousCursor).toBeUndefined();
    expect(established.snapshot.runState).toBe("running");

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("projects abandoned paginated turns behind the live head as interrupted", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const abandoned = {
      ...notLoadedTurn(0),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const live = {
      ...notLoadedTurn(2),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        thread: activeThread,
        shells: [live, notLoadedTurn(1), abandoned],
      }),
    );
    harness.enqueue("thread/turns/list", {
      data: [live],
      nextCursor: "after-live",
      backwardsCursor: "turns-head",
    });
    harness.enqueue(
      "thread/items/list",
      paginatedItems(2),
      paginatedItems(1),
      paginatedItems(0),
    );

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const abandonedTurnId = codexBackendTurnId("thread-1", "turn-0");
    const liveTurnId = codexBackendTurnId("thread-1", "turn-2");
    expect(established.snapshot.turnsById[abandonedTurnId]).toMatchObject({
      status: "interrupted",
      endedBy: "interrupted",
    });
    expect(established.snapshot.turnsById[liveTurnId]).toMatchObject({
      status: "in_progress",
    });
    expect(established.snapshot).toMatchObject({
      runState: "running",
      activeBackendTurnId: liveTurnId,
    });
    expect(abandoned.status).toBe("inProgress");
    expect(
      harness.calls.some(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toBe(false);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("projects an attached idle paginated head of abandoned turns as interrupted", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const abandoned = [1, 0].map((index) => ({
      ...notLoadedTurn(index),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    }));
    const resumed = paginatedResumeResult({ shells: abandoned });
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", {
      ...resumed,
      initialTurnsPage: {
        ...resumed.initialTurnsPage,
        backwardsCursor: "turns-head",
      },
      turnsBackwardsCursor: "turns-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(1), paginatedItems(0));

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(established.snapshot.runState).toBe("idle");
    expect(established.snapshot.activeBackendTurnId).toBeUndefined();
    expect(
      established.snapshot.orderedBackendTurnIds.map(
        (turnId) => established.snapshot.turnsById[turnId]?.status,
      ),
    ).toEqual(["interrupted", "interrupted"]);
    expect(
      harness.calls.some(({ method }) => method === "thread/turns/list"),
    ).toBe(false);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("retries an overlay-only active paginated resume without item hydration", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const activeThread = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        thread: activeThread,
        shells: [
          {
            ...notLoadedTurn(0),
            status: "inProgress",
            completedAt: null,
          },
        ],
      }),
    );
    harness.enqueue("thread/turns/list", {
      data: [],
      nextCursor: null,
      backwardsCursor: null,
    });

    await expect(
      handle.establishProjection({ signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "codex_paginated_active_overlay_unavailable",
    });
    expect(
      harness.calls.some(({ method }) => method === "thread/items/list"),
    ).toBe(false);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("treats a running paginated head-cursor mismatch as retryable reconciliation", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const active = {
      ...notLoadedTurn(0),
      status: "inProgress" as const,
      completedAt: null,
    };
    const activeThread = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ thread: activeThread, shells: [active] }),
    );
    harness.enqueue("thread/turns/list", {
      data: [active],
      nextCursor: null,
      backwardsCursor: "raced-head",
    });

    await expect(
      handle.establishProjection({ signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "codex_history_reconciliation_required",
    });
    expect(
      harness.calls.some(({ method }) => method === "thread/items/list"),
    ).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("publishes a 10-turn snapshot while paging the complete history by the requested limit", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const handle = await attachIdle(harness, target);
    const thread = nativeThread({
      turns: Array.from({ length: 125 }, (_, index) => nativeTurn(index)),
    });
    const established = await establish(harness, handle, thread);
    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(10);
    expect(established.history).toEqual({
      operational: true,
      previousCursor: expect.stringMatching(/^codex-history:/u),
    });
    const immediatelyOlder = await handle.history({
      limit: 10,
      cursor: established.history.previousCursor,
    });
    expect(immediatelyOlder.orderedBackendTurnIds).toHaveLength(10);
    expect(immediatelyOlder.orderedBackendTurnIds.at(-1)).not.toBe(
      established.snapshot.orderedBackendTurnIds[0],
    );

    const newest = await handle.history({ limit: 7 });
    expect(newest.orderedBackendTurnIds).toHaveLength(7);
    expect(newest.previousCursor).toBeDefined();
    const older = await handle.history({
      limit: 10,
      cursor: newest.previousCursor,
    });
    expect(older.orderedBackendTurnIds).toHaveLength(10);
    expect(
      new Set([...newest.orderedBackendTurnIds, ...older.orderedBackendTurnIds])
        .size,
    ).toBe(17);
    await expect(
      handle.history({ limit: 1, cursor: "codex-history:stale:1" }),
    ).rejects.toMatchObject({
      category: "rejected",
      backendCode: "codex_history_cursor_invalid",
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("pages older paginated turns through request-local item hydration", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 11 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: initialIndexes.map(notLoadedTurn),
        nextCursor: "older-page",
      }),
    );
    harness.enqueue(
      "thread/items/list",
      ...initialIndexes.map(paginatedItems),
      paginatedItems(1),
    );
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(1)],
      nextCursor: null,
      backwardsCursor: "older-head",
    });

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(10);
    expect(established.history.previousCursor).toMatch(
      /^codex-paginated-history:v1:/u,
    );
    expect(established.history.previousCursor).not.toContain("older-page");

    const abandonedOlderTurn = {
      ...notLoadedTurn(0),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(1), abandonedOlderTurn],
      nextCursor: null,
      backwardsCursor: "older-head",
    });
    harness.enqueue("thread/items/list", timedPaginatedItems(1), timedPaginatedItems(0));
    const older = await handle.history({
      limit: 2,
      cursor: established.history.previousCursor,
    });
    expect(older.orderedBackendTurnIds).toEqual([
      codexBackendTurnId("thread-1", "turn-0"),
      codexBackendTurnId("thread-1", "turn-1"),
    ]);
    expect(
      older.turnsById[codexBackendTurnId("thread-1", "turn-0")],
    ).toMatchObject({ status: "interrupted", endedBy: "interrupted" });
    expect(older.previousCursor).toBeUndefined();
    expect(Object.values(older.itemsById)).toHaveLength(2);
    for (const item of Object.values(older.itemsById)) expect(item).toMatchObject({
      startedAt: "2023-11-14T22:13:22.000Z", completedAt: "2023-11-14T22:13:22.500Z",
    });
    expect(
      harness.calls
        .filter(({ method }) => method === "thread/turns/list")
        .map(({ params }) => params),
    ).toEqual([
      {
        threadId: "thread-1",
        cursor: "older-page",
        limit: 1,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
      {
        threadId: "thread-1",
        cursor: "older-page",
        limit: 2,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
    ]);
    expect((await handle.readCurrent()).snapshot).toEqual(established.snapshot);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["turns", "items"] as const)(
    "keeps older paginated history valid when the active turn advances during %s loading",
    async (heldRead) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      const initialIndexes = Array.from({ length: 10 }, (_, index) => 11 - index);
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({
        shells: initialIndexes.map(notLoadedTurn), nextCursor: "older-page",
      }));
      harness.enqueue("thread/turns/list", {
        data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head",
      });
      harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems), paginatedItems(1));
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: SequencedBackendEvent[] = [];
      const unsubscribe = established.subscribeFromNext(event => events.push(event));
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...nativeTurn(12), status: "inProgress", completedAt: null,
      } });
      await vi.waitFor(async () => expect((await handle.readCurrent()).snapshot.runState).toBe("running"));

      let release!: (value: unknown) => void;
      const heldResponse = () => new Promise(resolve => { release = resolve; });
      const turns = { data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head" };
      harness.enqueue("thread/turns/list", heldRead === "turns" ? heldResponse : turns);
      harness.enqueue("thread/items/list", heldRead === "items" ? heldResponse : paginatedItems(1));
      const older = handle.history({ cursor: established.history.previousCursor, limit: 1 });
      await vi.waitFor(() => expect(release).toBeDefined());
      const beforeProgress = events.length;
      harness.notify("thread/status/changed", {
        threadId: "thread-1", status: { type: "active", activeFlags: ["waitingOnApproval"] },
      });
      await vi.waitFor(() => {
        expect(events.length).toBeGreaterThan(beforeProgress);
        expect(events.at(-1)?.event.type).toBe("run_state_changed");
      });
      release(heldRead === "turns" ? turns : paginatedItems(1));

      const page = await older;
      expect(page.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-1")]);
      expect(page.previousCursor).toBeUndefined();
      expect(new Set([...page.orderedBackendTurnIds, ...established.snapshot.orderedBackendTurnIds]).size).toBe(11);
      expect((await handle.readCurrent()).snapshot).toMatchObject({
        runState: "running", activeBackendTurnId: codexBackendTurnId("thread-1", "turn-12"),
      });
      unsubscribe();
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it.each(["same", "replacement"] as const)(
    "rejects a held older page after history is reestablished in the %s daemon generation",
    async (generation) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      const initialIndexes = Array.from({ length: 10 }, (_, index) => 11 - index);
      const enqueueEstablishment = () => {
        harness.enqueue("thread/read", { thread: paginatedThread() });
        harness.enqueue("thread/resume", paginatedResumeResult({
          shells: initialIndexes.map(notLoadedTurn), nextCursor: "older-page",
        }));
        harness.enqueue("thread/turns/list", {
          data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head",
        });
        harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems), paginatedItems(1));
      };
      enqueueEstablishment();
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      let release!: (value: unknown) => void;
      harness.enqueue("thread/turns/list", () => new Promise(resolve => { release = resolve; }));
      const older = handle.history({ cursor: established.history.previousCursor, limit: 1 });
      const rejected = expect(older).rejects.toMatchObject({
        category: "unavailable", retryable: true, backendCode: "codex_history_reconciliation_required",
      });
      await vi.waitFor(() => expect(release).toBeDefined());
      harness.lifecycle("reconciling");
      harness.lifecycle("ready", generation === "same" ? 1 : 2);
      enqueueEstablishment();
      const replacement = await handle.establishProjection({ signal: new AbortController().signal });
      harness.enqueue("thread/items/list", paginatedItems(1));
      release({ data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head" });
      await rejected;
      expect((await handle.readCurrent()).snapshot).toEqual(replacement.snapshot);
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it("suppresses a paginated previous cursor after exhausting hidden-only older turns", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 10 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: initialIndexes.map(notLoadedTurn),
        nextCursor: "hidden-only",
      }),
    );
    harness.enqueue("thread/turns/list", {
      data: [hiddenBoundaryTurn(0)],
      nextCursor: null,
      backwardsCursor: "hidden-only-head",
    });
    harness.enqueue(
      "thread/items/list",
      ...initialIndexes.map(paginatedItems),
      hiddenBoundaryItems(0),
    );
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(10);
    expect(established.history.previousCursor).toBeUndefined();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("suppresses a refreshed previous cursor after exhausting a hidden-only older tail", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });

    const refreshedIndexes = Array.from(
      { length: 10 },
      (_, offset) => 10 - offset,
    );
    harness.enqueue(
      "thread/turns/list",
      {
        data: refreshedIndexes.map(notLoadedTurn),
        nextCursor: "hidden-refresh-tail",
        backwardsCursor: "refreshed-head",
      },
      {
        data: [hiddenBoundaryTurn(0)],
        nextCursor: null,
        backwardsCursor: "hidden-refresh-head",
      },
    );
    harness.enqueue(
      "thread/items/list",
      ...refreshedIndexes.map(paginatedItems),
      hiddenBoundaryItems(0),
    );
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: nativeTurn(10),
    });
    await vi.waitFor(async () => {
      expect(
        harness.calls.filter(({ method }) => method === "thread/turns/list"),
      ).toHaveLength(2);
      const history = await handle.history({ limit: 10 });
      expect(history.orderedBackendTurnIds.at(-1)).toBe(
        codexBackendTurnId("thread-1", "turn-10"),
      );
      expect(history.previousCursor).toBeUndefined();
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rejects an over-returned completion lookahead before hydration or cursor installation", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: SequencedBackendEvent[] = [];
    const unsubscribe = established.subscribeFromNext((event) =>
      events.push(event),
    );

    const refreshedIndexes = Array.from(
      { length: 10 },
      (_, offset) => 10 - offset,
    );
    const lookaheadIndexes = Array.from({ length: 100 }, (_, index) => -index);
    harness.enqueue(
      "thread/turns/list",
      {
        data: refreshedIndexes.map(notLoadedTurn),
        nextCursor: "full-lookahead",
        backwardsCursor: "refreshed-head",
      },
      {
        data: lookaheadIndexes.map(notLoadedTurn),
        nextCursor: "after-full-lookahead",
        backwardsCursor: "full-lookahead-head",
      },
    );
    harness.enqueue(
      "thread/items/list",
      ...refreshedIndexes.map(paginatedItems),
    );
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: nativeTurn(10),
    });
    await vi.waitFor(() =>
      expect(events.map(({ event }) => event.type)).toContain(
        "resnapshot_required",
      ),
    );
    expect(
      harness.calls.filter(({ method }) => method === "thread/items/list"),
    ).toHaveLength(20);
    expect(
      harness.calls.filter(({ method }) => method === "thread/turns/list")[1]
        ?.params,
    ).toMatchObject({ cursor: "full-lookahead", limit: 1 });
    expect((await handle.readCurrent()).snapshot).toEqual(established.snapshot);

    unsubscribe();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("hydrates one compliant visible completion lookahead shell", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });

    const refreshedIndexes = Array.from(
      { length: 10 },
      (_, offset) => 10 - offset,
    );
    harness.enqueue(
      "thread/turns/list",
      {
        data: refreshedIndexes.map(notLoadedTurn),
        nextCursor: "one-lookahead",
        backwardsCursor: "refreshed-head",
      },
      {
        data: [notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "one-lookahead-head",
      },
    );
    harness.enqueue(
      "thread/items/list",
      ...refreshedIndexes.map(paginatedItems),
      paginatedItems(0),
    );
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: nativeTurn(10),
    });
    await vi.waitFor(async () =>
      expect(
        (await handle.history({ limit: 10 })).orderedBackendTurnIds.at(-1),
      ).toBe(codexBackendTurnId("thread-1", "turn-10")),
    );
    expect(
      harness.calls.filter(({ method }) => method === "thread/items/list"),
    ).toHaveLength(21);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    ["completed", "idle"],
    ["interrupted", "idle"],
    // Isolated terminal failed notification (a preceding non-retryable `error`
    // notification from stock Codex still triggers authoritative recovery).
    ["failed", "failed"],
  ] as const)(
    "settles an observed paginated %s turn directly from live notifications without history RPCs",
    async (status, expectedRunState) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(0)] }));
      harness.enqueue("thread/items/list", paginatedItems(0));
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: SequencedBackendEvent[] = [];
      const unsubscribe = established.subscribeFromNext(event => events.push(event));
      const turn = nativeTurn(1);
      const backendTurnId = codexBackendTurnId("thread-1", turn.id);
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...turn, status: "inProgress", completedAt: null, durationMs: null, items: [],
      } });
      const agent = { id: "agent-1", type: "agentMessage" as const, moderation: null, text: "Early text.",
        phase: "final_answer" as const, memoryCitation: null, delivery: null, questions: null };
      harness.notify("item/started", { threadId: "thread-1", turnId: turn.id, item: agent, startedAtMs: 1_700_000_001_000 });
      harness.notify("item/completed", { threadId: "thread-1", turnId: turn.id, item: agent, completedAtMs: 1_700_000_002_000 });
      harness.notify("turn/completed", { threadId: "thread-1", turn: {
        ...turn,
        status,
        ...(status === "failed" ? { error: { message: "provider failed", codexErrorInfo: null, additionalDetails: null } } : {}),
        items: [{ ...agent, text: "Exact terminal correction." }],
      } });
      await vi.waitFor(async () => {
        const current = (await handle.readCurrent()).snapshot;
        expect(current.runState).toBe(expectedRunState);
        expect(current.turnsById[backendTurnId]?.status).toBe(status);
      });
      const settled = (await handle.readCurrent()).snapshot;
      expect(settled.activeBackendTurnId).toBeUndefined();
      expect(Object.values(settled.itemsById)).toContainEqual(expect.objectContaining({
        semanticKind: "assistant_message", markdown: expect.objectContaining({ text: "Exact terminal correction." }),
      }));
      expect(events.filter(({ event }) => event.type === "turn_completed")).toHaveLength(1);
      expect(events.some(({ event }) => event.type === "resnapshot_required")).toBe(false);
      expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toEqual([]);
      expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(1);
      const application = new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId });
      application.replace(established.snapshot, established.handleSequence);
      for (const event of events) {
        expect(application.apply(event).kind).not.toBe("resnapshot_required");
      }
      unsubscribe();
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it.each(["active_status", "active_turn", "completed_successor", "idle_then_active", "active_then_idle"] as const)(
    "preserves newer raw %s evidence queued behind an observed paginated completion",
    async updates => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      const idleEvents = () => events.filter(event => event.type === "run_state_changed" && event.state === "idle");
      const status = (type: "active" | "idle") => harness.notify("thread/status/changed", {
        threadId: "thread-1", status: type === "active" ? { type, activeFlags: [] } : { type },
      });
      const start = (index: number) => harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...nativeTurn(index), status: "inProgress", completedAt: null, durationMs: null,
      } });
      const complete = (index: number) => harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(index) });
      // Enqueue the completion and the immediately newer raw notifications in
      // the same tick so raw activity is already recorded before turn/completed drains.
      start(1);
      complete(1);
      if (updates === "idle_then_active") status("idle");
      const hasSuccessor = updates === "active_turn" || updates === "completed_successor";
      if (hasSuccessor) start(2);
      else status("active");
      if (updates === "completed_successor") complete(2);
      if (updates === "active_then_idle") status("idle");

      if (updates === "active_then_idle" || updates === "completed_successor") {
        await vi.waitFor(() => expect(idleEvents()).toHaveLength(1));
      } else {
        await vi.waitFor(async () => {
          const current = (await handle.readCurrent()).snapshot;
          expect(current.turnsById[codexBackendTurnId("thread-1", "turn-1")]?.status).toBe("completed");
          if (updates === "active_turn") {
            expect(current.turnsById[codexBackendTurnId("thread-1", "turn-2")]?.status).toBe("in_progress");
          }
        });
        expect(idleEvents()).toHaveLength(0);
        expect((await handle.readCurrent()).snapshot.runState).toBe("running");
        if (updates === "active_turn") {
          complete(2);
        } else {
          status("idle");
        }
        await vi.waitFor(() => expect(idleEvents()).toHaveLength(1));
      }
      expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
      expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toEqual([]);
      expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it("adds the first observed visible turn above a hidden-only head without offering an empty older page", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [hiddenBoundaryTurn(0)] }));
    harness.enqueue("thread/items/list", hiddenBoundaryItems(0));
    await handle.establishProjection({ signal: new AbortController().signal });
    const turn = nativeTurn(1);
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...turn, status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(1) });
    await vi.waitFor(async () => {
      const current = (await handle.readCurrent()).snapshot;
      expect(current.runState).toBe("idle");
      expect(current.turnsById[codexBackendTurnId("thread-1", turn.id)]?.status).toBe("completed");
    });
    const page = await handle.history({ limit: 1 });
    expect(page.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", turn.id)]);
    expect(page.previousCursor).toBeUndefined();
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toHaveLength(0);
    expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("pages to an older turn evicted by terminal bytes using the exact predecessor cursor", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    // Each message fits individually. JSON escapes make their combined size
    // exceed the 16 MiB snapshot limit while staying below the turn count limit.
    const text = "\u0000".repeat(1_500_000);
    const largeMessage = (index: number) => ({
      type: "agentMessage" as const, moderation: null, id: `large-${index}`, text, phase: "final_answer" as const,
      memoryCitation: null, delivery: null, questions: null,
    });
    const olderItemPage = {
      ...paginatedItems(0),
      data: [{ turnId: "turn-0", startedAtMs: null, completedAtMs: null, item: largeMessage(0) }],
    };
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(0)] }));
    harness.enqueue("thread/items/list", olderItemPage);
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    let idle = false;
    established.subscribeFromNext(({ event }) => { if (event.type === "run_state_changed" && event.state === "idle") idle = true; });
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...nativeTurn(1), items: [], status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: { ...nativeTurn(1), items: [largeMessage(1)] } });
    await vi.waitFor(() => expect(idle).toBe(true));
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toHaveLength(0);
    const newest = await handle.history({ limit: 10 });
    expect(newest.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-1")]);
    expect(newest.previousCursor).toBeDefined();
    expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(1);
    harness.enqueue("thread/turns/list", { data: [notLoadedTurn(0)], backwardsCursor: "turns-head", nextCursor: null });
    harness.enqueue("thread/items/list", olderItemPage);
    const older = await handle.history({ limit: 10, cursor: newest.previousCursor });
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list").at(-1)?.params).toMatchObject({ cursor: "turns-head" });
    expect(older.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-0")]);
    expect(older.previousCursor).toBeUndefined();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("reuses bootstrap provider cursors across ten consecutive live completions before issuing a lazy cursor", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }));
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });
    // Turns 10..19 evict turns 0..9; turn 10's predecessor is still turn 9 from bootstrap.
    for (let index = 10; index <= 19; index++) {
      const turn = nativeTurn(index);
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...turn, status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(index) });
      await vi.waitFor(async () => {
        const current = (await handle.readCurrent()).snapshot;
        expect(current.runState).toBe("idle");
        expect(current.turnsById[codexBackendTurnId("thread-1", turn.id)]?.status).toBe("completed");
      });
    }
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toHaveLength(0);
    const afterTen = await handle.history({ limit: 10 });
    expect(afterTen.orderedBackendTurnIds[0]).toBe(codexBackendTurnId("thread-1", "turn-10"));
    expect(afterTen.previousCursor).toBeDefined();
    harness.enqueue("thread/turns/list", { data: [notLoadedTurn(9)], backwardsCursor: "turns-head", nextCursor: "older-8" });
    harness.enqueue("thread/items/list", paginatedItems(9));
    const pageAtNine = await handle.history({ limit: 1, cursor: afterTen.previousCursor });
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list").at(-1)?.params).toMatchObject({ cursor: "turns-head" });
    expect(pageAtNine.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-9")]);

    // Turn 20 evicts live-only turn 10; paging now resolves lazily from turn 10.
    const turn20 = nativeTurn(20);
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...turn20, status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(20) });
    await vi.waitFor(async () => {
      const current = (await handle.readCurrent()).snapshot;
      expect(current.runState).toBe("idle");
      expect(current.turnsById[codexBackendTurnId("thread-1", turn20.id)]?.status).toBe("completed");
    });
    const afterEleven = await handle.history({ limit: 10 });
    expect(afterEleven.orderedBackendTurnIds[0]).toBe(codexBackendTurnId("thread-1", "turn-11"));
    const descending = Array.from({ length: 12 }, (_, offset) => notLoadedTurn(20 - offset));
    harness.enqueue("thread/turns/list", {
      data: descending, backwardsCursor: "head-20", nextCursor: "older-8",
    });
    harness.enqueue("thread/items/list", paginatedItems(10));
    const pageAtTen = await handle.history({ limit: 1, cursor: afterEleven.previousCursor });
    expect(pageAtTen.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-10")]);
    expect(pageAtTen.previousCursor).toBeDefined();
    // Next page advances directly to skip=11 on head-20 (turn 9) without skipping turns.
    harness.enqueue("thread/turns/list", {
      data: descending, backwardsCursor: "head-20", nextCursor: "older-8",
    });
    harness.enqueue("thread/items/list", paginatedItems(9));
    const nextOlder = await handle.history({ limit: 1, cursor: pageAtTen.previousCursor });
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list").at(-1)?.params).toMatchObject({ cursor: "head-20", limit: 12 });
    expect(nextOlder.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-9")]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("defers paging cursor resolution across more than one window of live completions until older history is requested", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    await handle.establishProjection({ signal: new AbortController().signal });
    for (let index = 0; index < 12; index++) {
      const turn = nativeTurn(index);
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...turn, status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(index) });
      await vi.waitFor(async () => {
        const current = (await handle.readCurrent()).snapshot;
        expect(current.runState).toBe("idle");
        expect(current.turnsById[codexBackendTurnId("thread-1", turn.id)]?.status).toBe("completed");
      });
    }
    expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(0);
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toHaveLength(0);
    const newest = await handle.history({ limit: 10 });
    expect(newest.orderedBackendTurnIds[0]).toBe(codexBackendTurnId("thread-1", "turn-2"));
    expect(newest.previousCursor).toBeDefined();

    // Additional live turns arriving after cursor issuance must not invalidate the lazy cursor.
    const turn12 = nativeTurn(12);
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...turn12, status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(12) });
    await vi.waitFor(async () => {
      const current = (await handle.readCurrent()).snapshot;
      expect(current.runState).toBe("idle");
      expect(current.turnsById[codexBackendTurnId("thread-1", turn12.id)]?.status).toBe("completed");
    });

    const allDescending = Array.from({ length: 13 }, (_, offset) => notLoadedTurn(12 - offset));
    harness.enqueue("thread/turns/list", {
      data: allDescending, backwardsCursor: "head-12", nextCursor: null,
    });
    harness.enqueue("thread/items/list", paginatedItems(1));
    const older = await handle.history({ limit: 1, cursor: newest.previousCursor });
    expect(older.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-1")]);
    expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(1);
    expect(older.previousCursor).toBeDefined();

    harness.enqueue("thread/turns/list", {
      data: allDescending, backwardsCursor: "head-12", nextCursor: null,
    });
    harness.enqueue("thread/items/list", paginatedItems(0));
    const oldest = await handle.history({ limit: 1, cursor: older.previousCursor });
    expect(oldest.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-0")]);
    expect(oldest.previousCursor).toBeUndefined();
    expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("resolves a lazy cursor across multiple turn-shell pages and hidden boundary turns", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    await handle.establishProjection({ signal: new AbortController().signal });
    for (let index = 0; index < 12; index++) {
      const turn = nativeTurn(index);
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...turn, status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(index) });
      await vi.waitFor(async () => {
        expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
      });
    }
    const newest = await handle.history({ limit: 10 });
    expect(newest.previousCursor).toBeDefined();
    harness.enqueue(
      "thread/turns/list",
      {
        data: [notLoadedTurn(11), notLoadedTurn(10), notLoadedTurn(9)],
        backwardsCursor: "page-1-head",
        nextCursor: "page-2",
      },
      {
        data: [notLoadedTurn(2), notLoadedTurn(1), hiddenBoundaryTurn(0)],
        backwardsCursor: "page-2-head",
        nextCursor: "page-3",
      },
      {
        data: [notLoadedTurn(0)],
        backwardsCursor: "page-3-head",
        nextCursor: null,
      },
    );
    harness.enqueue("thread/items/list", paginatedItems(1), hiddenBoundaryItems(0), paginatedItems(0));
    const older = await handle.history({ limit: 2, cursor: newest.previousCursor });
    expect(older.orderedBackendTurnIds).toEqual([
      codexBackendTurnId("thread-1", "turn-0"),
      codexBackendTurnId("thread-1", "turn-1"),
    ]);
    expect(older.previousCursor).toBeUndefined();
    expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(3);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    ["missing_anchor", "codex_history_reconciliation_required"],
    ["missing_backwards_cursor", "codex_paginated_head_cursor_invalid"],
    ["repeated_cursor", "codex_paginated_turn_cursor_no_progress"],
    ["handoff_cursor_loop", "codex_paginated_turn_cursor_no_progress"],
    ["handoff_full_page_cursor_loop", "codex_paginated_turn_cursor_no_progress"],
    ["matched_partial_page_cursor_loop", "codex_paginated_turn_cursor_no_progress"],
    ["handoff_skipped_newer_turn", "codex_paginated_turn_duplicate"],
  ] as const)(
    "fails closed when lazy cursor resolution encounters %s",
    async (failureKind, expectedCode) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      await handle.establishProjection({ signal: new AbortController().signal });
      for (let index = 0; index < 12; index++) {
        const turn = nativeTurn(index);
        harness.notify("turn/started", { threadId: "thread-1", turn: {
          ...turn, status: "inProgress", completedAt: null, durationMs: null,
        } });
        harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(index) });
        await vi.waitFor(async () => {
          expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
        });
      }
      const newest = await handle.history({ limit: 10 });
      expect(newest.previousCursor).toBeDefined();
      if (failureKind === "missing_anchor") {
        harness.enqueue("thread/turns/list", {
          data: [notLoadedTurn(11), notLoadedTurn(10)],
          backwardsCursor: "head-11",
          nextCursor: null,
        });
      } else if (failureKind === "missing_backwards_cursor") {
        harness.enqueue("thread/turns/list", {
          data: [notLoadedTurn(1)],
          backwardsCursor: null,
          nextCursor: null,
        });
      } else if (failureKind === "repeated_cursor") {
        harness.enqueue(
          "thread/turns/list",
          {
            data: [notLoadedTurn(11)],
            backwardsCursor: "head-11",
            nextCursor: "loop-cursor",
          },
          {
            data: [notLoadedTurn(10)],
            backwardsCursor: "loop-cursor",
            nextCursor: "loop-cursor",
          },
        );
      } else if (failureKind === "handoff_cursor_loop") {
        // Page 1 matches turn-1 (1 visible turn), caller wants limit=2 so it
        // hands off to #loadFromState with nextCursor="page-2", which loops back
        // to page 1's backwardsCursor.
        harness.enqueue(
          "thread/turns/list",
          {
            data: [notLoadedTurn(11), notLoadedTurn(1)],
            backwardsCursor: "head-11",
            nextCursor: "page-2",
          },
          {
            data: [hiddenBoundaryTurn(99)],
            backwardsCursor: "page-2",
            nextCursor: "head-11",
          },
        );
        harness.enqueue("thread/items/list", paginatedItems(1), hiddenBoundaryItems(99));
      } else if (failureKind === "handoff_full_page_cursor_loop") {
        // Page 1 -> page-2 -> page-3 where page-3 fills visibleLimit=2 but its
        // nextCursor loops back to page-2; must fail before issuing a cyclic cursor.
        harness.enqueue(
          "thread/turns/list",
          {
            data: [notLoadedTurn(11)],
            backwardsCursor: "head-11",
            nextCursor: "page-2",
          },
          {
            data: [notLoadedTurn(1)],
            backwardsCursor: "page-2",
            nextCursor: "page-3",
          },
          {
            data: [notLoadedTurn(0)],
            backwardsCursor: "page-3",
            nextCursor: "page-2",
          },
        );
        harness.enqueue("thread/items/list", paginatedItems(1));
      } else if (failureKind === "matched_partial_page_cursor_loop") {
        // Page 1 -> page-2 where page-2 has an uninspected remainder (turn-0)
        // for limit=1 AND a cyclic nextCursor looping back to head-11; must
        // reject immediately instead of deferring the cyclic cursor.
        harness.enqueue(
          "thread/turns/list",
          {
            data: [notLoadedTurn(11)],
            backwardsCursor: "head-11",
            nextCursor: "page-2",
          },
          {
            data: [notLoadedTurn(1), notLoadedTurn(0)],
            backwardsCursor: "page-2",
            nextCursor: "head-11",
          },
        );
      } else {
        // Page 2 uses a fresh cursor but returns turn-11 (already skipped as newer
        // than the anchor on page 1).
        harness.enqueue(
          "thread/turns/list",
          {
            data: [notLoadedTurn(11), notLoadedTurn(1)],
            backwardsCursor: "head-11",
            nextCursor: "page-2",
          },
          {
            data: [notLoadedTurn(11)],
            backwardsCursor: "page-2",
            nextCursor: null,
          },
        );
        harness.enqueue("thread/items/list", paginatedItems(1));
      }
      await expect(
        handle.history({
          limit: failureKind.startsWith("handoff_") ? 2 : 1,
          cursor: newest.previousCursor,
        }),
      ).rejects.toMatchObject({ backendCode: expectedCode });
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it("confirms provider idle before turn/start after a live paginated completion so an in-transit successor is not steered", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    await handle.establishProjection({ signal: new AbortController().signal });
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(0) });
    await vi.waitFor(async () => {
      expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
    });
    expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(1);

    // Codex has already started turn B while its turn/started notification is still in transit.
    harness.enqueue("thread/read", {
      thread: paginatedThread({ status: { type: "active", activeFlags: [] } }),
    });
    await expect(
      handle.submit({
        applicationOperationId: "queued-send-1",
        mutationId: "queued-send-1",
        source: { kind: "user" },
        reconciliationToken: "tok-1",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "follow-up",
      }),
    ).rejects.toMatchObject({
      category: "invalid_state",
      crossedSubmissionBoundary: false,
      backendCode: "codex_turn_already_active",
    });
    expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);

    // Once Codex confirms idle on the retry, turn/start proceeds cleanly.
    harness.enqueue("thread/read", { thread: paginatedThread({ status: { type: "idle" } }) });
    harness.enqueue("turn/start", {
      turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null },
    });
    const accepted = await handle.submit({
      applicationOperationId: "queued-send-1",
      mutationId: "queued-send-1",
      source: { kind: "user" },
      reconciliationToken: "tok-1",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "follow-up",
    });
    expect(accepted.backendTurnId).toBe(codexBackendTurnId("thread-1", "turn-1"));
    expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("confirms provider idle before thread/compact/start after a live paginated completion", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    await handle.establishProjection({ signal: new AbortController().signal });
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(0) });
    await vi.waitFor(async () => {
      expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
    });

    // An in-transit successor turn is already active on the daemon; compact must
    // refuse rather than aborting that turn.
    harness.enqueue("thread/read", {
      thread: paginatedThread({ status: { type: "active", activeFlags: [] } }),
    });
    await expect(
      handle.perform({
        applicationOperationId: "compact-after-live-1",
        action: "compact",
      }),
    ).rejects.toMatchObject({
      category: "invalid_state",
      crossedSubmissionBoundary: false,
      backendCode: "codex_turn_already_active",
    });
    expect(harness.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(0);

    // Once Codex confirms idle, compact proceeds and arms a pending-compaction
    // fence because stock Codex acknowledges Op::Compact while it is still
    // queued (so even a subsequent thread/read may still report idle).
    harness.enqueue("thread/read", { thread: paginatedThread({ status: { type: "idle" } }) });
    harness.enqueue("thread/compact/start", {});
    await expect(
      handle.perform({
        applicationOperationId: "compact-after-live-1",
        action: "compact",
      }),
    ).resolves.toEqual({ accepted: true });
    expect(harness.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(1);

    // An immediate Send or second Compact after accepted compact is fenced even
    // before Codex starts the queued compaction task.
    await expect(
      handle.submit({
        applicationOperationId: "send-during-compaction-1",
        mutationId: "send-during-compaction-1",
        source: { kind: "user" },
        reconciliationToken: "tok-compact-1",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "during compaction",
      }),
    ).rejects.toMatchObject({
      category: "invalid_state",
      crossedSubmissionBoundary: false,
      backendCode: "codex_turn_already_active",
    });
    expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);
    await expect(
      handle.perform({
        applicationOperationId: "compact-after-live-2",
        action: "compact",
      }),
    ).rejects.toMatchObject({
      category: "invalid_state",
      crossedSubmissionBoundary: false,
      backendCode: "codex_turn_already_active",
    });
    expect(harness.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(1);

    // If a successor turn/started notification arrives before compact dispatches
    // (clearing the unconfirmed-idle guard), paginated compact must still refuse.
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...nativeTurn(1), status: "inProgress", completedAt: null, durationMs: null,
    } });
    await expect(
      handle.perform({
        applicationOperationId: "compact-while-known-active",
        action: "compact",
      }),
    ).rejects.toMatchObject({
      category: "invalid_state",
      crossedSubmissionBoundary: false,
      backendCode: "codex_turn_already_active",
    });
    expect(harness.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["systemError", "notLoaded"] as const)(
    "refuses idle confirmation when thread/read returns unexpected %s after a completed live turn",
    async statusType => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      try {
        harness.enqueue("thread/read", { thread: paginatedThread() });
        harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
        await handle.establishProjection({ signal: new AbortController().signal });
        harness.notify("turn/started", { threadId: "thread-1", turn: {
          ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
        } });
        harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(0) });
        await vi.waitFor(async () => {
          expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
        });
        harness.enqueue("thread/read", { thread: paginatedThread({ status: { type: statusType } }) });
        await expect(
          handle.submit({
            applicationOperationId: `unexpected-${statusType}`,
            mutationId: `unexpected-${statusType}`,
            source: { kind: "user" },
            reconciliationToken: `tok-${statusType}`,
            taskContexts: [],
            contextExcerpts: [],
            attachments: [],
            text: "follow-up",
          }),
        ).rejects.toMatchObject({
          category: "unavailable",
          retryable: true,
          crossedSubmissionBoundary: false,
          backendCode: "codex_history_reconciliation_required",
        });
        expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);
      } finally {
        harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
        await handle.close();
      }
    },
  );

  it("preserves Send retries after a known failed live paginated turn when thread/read reports systemError", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    try {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      await handle.establishProjection({ signal: new AbortController().signal });
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: {
        ...notLoadedTurn(0), status: "failed",
      } });
      await vi.waitFor(async () => {
        expect((await handle.readCurrent()).snapshot.runState).toBe("failed");
      });
      harness.enqueue("thread/read", { thread: paginatedThread({ status: { type: "systemError" } }) });
      harness.enqueue("turn/start", {
        turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null },
      });
      await expect(
        handle.submit({
          applicationOperationId: "retry-after-known-failure",
          mutationId: "retry-after-known-failure",
          source: { kind: "user" },
          reconciliationToken: "tok-known-failure",
          taskContexts: [],
          contextExcerpts: [],
          attachments: [],
          text: "retry",
        }),
      ).resolves.toMatchObject({ accepted: true });
      expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    } finally {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it.each(["send", "compact"] as const)(
    "fences %s synchronously if turn/started arrives in the microtask between idle confirmation and dispatch",
    async action => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      try {
        harness.enqueue("thread/read", { thread: paginatedThread() });
        harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
        await handle.establishProjection({ signal: new AbortController().signal });
        harness.notify("turn/started", { threadId: "thread-1", turn: {
          ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
        } });
        harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(0) });
        await vi.waitFor(async () => {
          expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
        });

        const order: string[] = [];
        let afterMetadata = false;
        const originalLifecycle = harness.facade.lifecycleSnapshot.bind(harness.facade);
        const getter = vi.spyOn(harness.facade, "lifecycleSnapshot").mockImplementation(() => {
          const state = originalLifecycle();
          if (afterMetadata) {
            afterMetadata = false;
            queueMicrotask(() => {
              order.push("successor notification");
              harness.notify("turn/started", { threadId: "thread-1", turn: {
                ...notLoadedTurn(1), status: "inProgress", completedAt: null, durationMs: null,
              } });
            });
          }
          return state;
        });
        harness.enqueue("thread/read", { thread: paginatedThread() });
        harness.after("thread/read", () => { afterMetadata = true; });
        harness.enqueue(action === "send" ? "turn/start" : "thread/compact/start", () => {
          order.push("mutation dispatch");
          return action === "send"
            ? { turn: { ...notLoadedTurn(1), status: "inProgress", completedAt: null, durationMs: null } }
            : {};
        });
        if (action === "send") {
          await expect(
            handle.submit({
              applicationOperationId: "microtask-race-send",
              mutationId: "microtask-race-send",
              source: { kind: "user" },
              reconciliationToken: "tok-micro-send",
              taskContexts: [],
              contextExcerpts: [],
              attachments: [],
              text: "follow-up",
            }),
          ).rejects.toMatchObject({ backendCode: "codex_turn_already_active" });
        } else {
          await expect(
            handle.perform({
              action: "compact",
              applicationOperationId: "microtask-race-compact",
            }),
          ).rejects.toMatchObject({ backendCode: "codex_turn_already_active" });
        }
        getter.mockRestore();
        expect(order).toEqual(["successor notification"]);
      } finally {
        harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
        await handle.close();
      }
    },
  );

  it("does not advertise an empty continuation below the oldest live turn above a hidden-only initial thread", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    try {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [hiddenBoundaryTurn(42)] }));
      harness.enqueue("thread/items/list", hiddenBoundaryItems(42));
      await handle.establishProjection({ signal: new AbortController().signal });
      for (let index = 0; index <= 10; index++) {
        const turn = nativeTurn(index);
        harness.notify("turn/started", { threadId: "thread-1", turn: {
          ...turn, status: "inProgress", completedAt: null, durationMs: null,
        } });
        harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(index) });
        await vi.waitFor(async () => {
          expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
        });
      }
      const newest = await handle.history({ limit: 10 });
      expect(newest.previousCursor).toBeDefined();
      const durable = [
        ...Array.from({ length: 11 }, (_, offset) => notLoadedTurn(10 - offset)),
        hiddenBoundaryTurn(42),
      ];
      harness.enqueue("thread/turns/list", {
        data: durable,
        backwardsCursor: "durable-head",
        nextCursor: null,
      });
      harness.enqueue("thread/items/list", paginatedItems(0));
      const oldest = await handle.history({ limit: 1, cursor: newest.previousCursor! });
      expect(oldest.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-0")]);
      expect(oldest.previousCursor).toBeUndefined();
    } finally {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("clamps lazy-seek shell requests to the remaining scan budget so an anchor at position 4096 succeeds even with older rows", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    try {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      await handle.establishProjection({ signal: new AbortController().signal });
      for (let index = 0; index <= 10; index++) {
        const turn = nativeTurn(index);
        harness.notify("turn/started", { threadId: "thread-1", turn: {
          ...turn, status: "inProgress", completedAt: null, durationMs: null,
        } });
        harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(index) });
        await vi.waitFor(async () => {
          expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
        });
      }
      const newest = await handle.history({ limit: 10 });
      expect(newest.previousCursor).toBeDefined();

      const requestedLimits: number[] = [];
      for (let pageIndex = 0; pageIndex < 40; pageIndex++) {
        harness.enqueue("thread/turns/list", (params: unknown) => {
          requestedLimits.push((params as { limit: number }).limit);
          return {
            data: Array.from({ length: 100 }, (_, offset) =>
              notLoadedTurn(20_000 - (pageIndex * 100 + offset)),
            ),
            backwardsCursor: `budget-page-${pageIndex}`,
            nextCursor: `budget-page-${pageIndex + 1}`,
          };
        });
      }
      // Page 40 has 96 remaining turns in budget: 95 newer turns + anchor turn-0
      // at position 4,096, with older rows beyond position 4,096 in the provider.
      const page40AllRows = [
        ...Array.from({ length: 95 }, (_, offset) => notLoadedTurn(16_000 - offset)),
        notLoadedTurn(0),
        notLoadedTurn(99_001),
        notLoadedTurn(99_002),
        notLoadedTurn(99_003),
        notLoadedTurn(99_004),
      ];
      harness.enqueue("thread/turns/list", (params: unknown) => {
        const limit = (params as { limit: number }).limit;
        requestedLimits.push(limit);
        return {
          data: page40AllRows.slice(0, limit),
          backwardsCursor: "budget-page-40",
          nextCursor: limit < page40AllRows.length ? "older-after-4096" : null,
        };
      });
      harness.enqueue("thread/items/list", paginatedItems(0));
      const older = await handle.history({ limit: 1, cursor: newest.previousCursor! });
      expect(requestedLimits.at(-1)).toBe(96);
      expect(older.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-0")]);
      expect(older.previousCursor).toBeUndefined();
    } finally {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("rejects Send immediately when thread/read reports active without stalling on held generated-image publication", async () => {
    const harness = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    let releaseSecondImage!: () => void;
    let publishCount = 0;
    const secondImageGate = new Promise<void>(resolve => { releaseSecondImage = resolve; });
    const artifacts = {
      findImage: () => undefined,
      publishImage: vi.fn(async (input: Parameters<OutputArtifactPublisher["publishImage"]>[0]) => {
        publishCount += 1;
        if (publishCount === 2) await secondImageGate;
        return stored.publishImage(input);
      }),
    };
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts));
    try {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      await handle.establishProjection({ signal: new AbortController().signal });
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", {
        threadId: "thread-1",
        turn: { ...nativeTurn(0), items: [...nativeTurn(0).items, nativeGeneratedImage()] },
      });
      await vi.waitFor(async () => {
        expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
      });

      // Hold thread/read, start a second generated-image publication on
      // #notificationWork while thread/read is in flight, then resolve
      // thread/read -> active. submit() must reject immediately without
      // waiting for releaseSecondImage() so Stop cannot stall behind it.
      let resolveRead!: (value: unknown) => void;
      harness.enqueue("thread/read", () => new Promise(resolve => { resolveRead = resolve; }));
      const pendingSubmit = handle.submit({
        applicationOperationId: "send-while-image-held",
        mutationId: "send-while-image-held",
        source: { kind: "user" },
        reconciliationToken: "tok-image-held",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "must not block on held image",
      });
      await vi.waitFor(() => {
        expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(2);
      });
      harness.notify("item/completed", {
        threadId: "thread-1",
        turnId: "turn-0",
        item: { ...nativeGeneratedImage(), id: "image-gen-2" },
        completedAtMs: 1_700_000_005_000,
      });
      await vi.waitFor(() => expect(publishCount).toBe(2));

      resolveRead({ thread: paginatedThread({ status: { type: "active", activeFlags: [] } }) });
      await expect(pendingSubmit).rejects.toMatchObject({
        category: "invalid_state",
        crossedSubmissionBoundary: false,
        backendCode: "codex_turn_already_active",
      });
      expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);
      releaseSecondImage();
    } finally {
      releaseSecondImage();
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("does not let a late turn/start receipt erase a newer paginated idle guard and blocks fast-path active status during read", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    await handle.establishProjection({ signal: new AbortController().signal });
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(0) });
    await vi.waitFor(async () => {
      expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
    });

    // Submit turn-1: thread/read confirms idle, then while turn/start is in
    // flight, turn-1 starts AND completes via live notifications before the
    // turn/start receipt resolves. The late receipt must not erase turn-1's
    // newer idle guard.
    let resolveTurnStart!: (value: unknown) => void;
    harness.enqueue("thread/read", { thread: paginatedThread({ status: { type: "idle" } }) });
    harness.enqueue("turn/start", () => new Promise(resolve => { resolveTurnStart = resolve; }));
    const firstSubmit = handle.submit({
      applicationOperationId: "late-receipt-1",
      mutationId: "late-receipt-1",
      source: { kind: "user" },
      reconciliationToken: "tok-late-1",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "turn 1",
    });
    await vi.waitFor(() => {
      expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    });
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...nativeTurn(1), status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(1) });
    await vi.waitFor(async () => {
      const current = (await handle.readCurrent()).snapshot;
      expect(current.runState).toBe("idle");
      expect(current.turnsById[codexBackendTurnId("thread-1", "turn-1")]?.status).toBe("completed");
    });
    resolveTurnStart({
      turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null },
    });
    await expect(firstSubmit).resolves.toMatchObject({ accepted: true });

    // Next submit MUST still run thread/read; while that read is in flight, a
    // fast-path thread/status/changed { active } arrives and must block turn/start
    // even if thread/read resolves idle.
    let resolveSecondRead!: (value: unknown) => void;
    harness.enqueue("thread/read", () => new Promise(resolve => { resolveSecondRead = resolve; }));
    const secondSubmit = handle.submit({
      applicationOperationId: "late-receipt-2",
      mutationId: "late-receipt-2",
      source: { kind: "user" },
      reconciliationToken: "tok-late-2",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "turn 2",
    });
    await vi.waitFor(() => {
      expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(3);
    });
    harness.notify("thread/status/changed", {
      threadId: "thread-1",
      status: { type: "active", activeFlags: [] },
    });
    resolveSecondRead({ thread: paginatedThread({ status: { type: "idle" } }) });
    await expect(secondSubmit).rejects.toMatchObject({
      category: "invalid_state",
      crossedSubmissionBoundary: false,
      backendCode: "codex_turn_already_active",
    });
    expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("blocks turn/start when an invalidating notification arrives during idle confirmation and preserves the check across prep failures", async () => {
    const harness = new RpcHarness();
    const settings = executionSettingsProvider();
    const handle = await attachIdle(
      harness,
      driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, settings),
    );
    try {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      await handle.establishProjection({ signal: new AbortController().signal });
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(0) });
      await vi.waitFor(async () => {
        expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
      });

      // A preparation failure before turn/start must not clear the unconfirmed
      // idle flag or waste a thread/read call.
      const freezeSpy = vi
        .spyOn(settings, "freezeOperationSnapshot")
        .mockRejectedValueOnce(new BackendError({
          category: "unavailable",
          retryable: true,
          crossedSubmissionBoundary: false,
          safeMessage: "settings unavailable",
          backendCode: "test_prep_failure",
        }));
      await expect(
        handle.submit({
          applicationOperationId: "prep-fail-1",
          mutationId: "prep-fail-1",
          source: { kind: "user" },
          reconciliationToken: "tok-prep-1",
          taskContexts: [],
          contextExcerpts: [],
          attachments: [],
          text: "first attempt",
        }),
      ).rejects.toMatchObject({ backendCode: "test_prep_failure" });
      freezeSpy.mockRestore();
      expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(1);
      expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);

      // On the next attempt, thread/read STILL runs. Hold thread/read while an
      // invalidating notification (terminal error) arrives, then resolve idle:
      // submit must drain notifications and reject without dispatching turn/start.
      let resolveRead!: (value: unknown) => void;
      harness.enqueue("thread/read", () => new Promise(resolve => { resolveRead = resolve; }));
      const pendingSubmit = handle.submit({
        applicationOperationId: "race-invalidation-1",
        mutationId: "race-invalidation-1",
        source: { kind: "user" },
        reconciliationToken: "tok-race-1",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "second attempt",
      });
      await vi.waitFor(() => {
        expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(2);
      });
      harness.notify("error", {
        threadId: "thread-1",
        turnId: "turn-0",
        willRetry: false,
        error: {
          message: "Provider authority invalidated",
          codexErrorInfo: null,
          additionalDetails: null,
        },
      });
      resolveRead({ thread: paginatedThread({ status: { type: "idle" } }) });
      await expect(pendingSubmit).rejects.toMatchObject({
        category: "unavailable",
        retryable: true,
        crossedSubmissionBoundary: false,
        backendCode: "codex_mutation_reconciliation_required",
      });
      expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);
    } finally {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("maps transient thread/read -32603 failures during idle confirmation to retryable unavailable without poisoning submission receipts", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    await handle.establishProjection({ signal: new AbortController().signal });
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...nativeTurn(0), status: "inProgress", completedAt: null, durationMs: null,
    } });
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(0) });
    await vi.waitFor(async () => {
      expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
    });

    harness.enqueue("thread/read", () => {
      throw new CodexRpcRemoteError({
        code: -32603,
        message: "transient internal error",
        generation: harness.generation,
        method: "thread/read",
      });
    });
    const submitInput = {
      applicationOperationId: "queued-send-transient-read",
      mutationId: "queued-send-transient-read",
      source: { kind: "user" as const },
      reconciliationToken: "tok-transient-read",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "retry after transient read failure",
    };
    await expect(handle.submit(submitInput)).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      crossedSubmissionBoundary: false,
      backendCode: "codex_remote_-32603",
    });
    expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);

    // Same operationId retries cleanly once thread/read succeeds.
    harness.enqueue("thread/read", { thread: paginatedThread({ status: { type: "idle" } }) });
    harness.enqueue("turn/start", {
      turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null },
    });
    const accepted = await handle.submit(submitInput);
    expect(accepted.backendTurnId).toBe(codexBackendTurnId("thread-1", "turn-1"));
    expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rejects repeated skipped prefix turns on partial-page continuations and fails closed past the bounded turn validation limit", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    // Attach with an older turn-900 so turn-0 is not the terminal oldest turn
    // and partial-page continuation walks into page-3.
    harness.enqueue("thread/resume", paginatedResumeResult({
      shells: [notLoadedTurn(900)],
      nextCursor: null,
    }));
    harness.enqueue("thread/items/list", paginatedItems(900));
    await handle.establishProjection({ signal: new AbortController().signal });
    for (let index = 0; index <= 11; index++) {
      const turn = nativeTurn(index);
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...turn, status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(index) });
      await vi.waitFor(async () => {
        expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
      });
    }
    const newest = await handle.history({ limit: 10 });
    expect(newest.previousCursor).toBeDefined();

    // First lazy read resolves anchor turn-1 on page-2 with remainder turn-0
    // (returning limit=1 -> turn-1 and a partial-page continuation cursor at skip=1).
    harness.enqueue(
      "thread/turns/list",
      {
        data: [notLoadedTurn(11)],
        backwardsCursor: "head-11",
        nextCursor: "page-2",
      },
      {
        data: [notLoadedTurn(1), notLoadedTurn(0)],
        backwardsCursor: "page-2",
        nextCursor: "page-3",
      },
    );
    harness.enqueue("thread/items/list", paginatedItems(1));
    const page1 = await handle.history({ limit: 1, cursor: newest.previousCursor });
    expect(page1.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-1")]);
    expect(page1.previousCursor).toBeDefined();

    // Continuing with limit=2 skips turn-1 on page-2, consumes turn-0, then
    // fetches page-3. If page-3 repeats the skipped prefix turn-1, fail closed.
    harness.enqueue(
      "thread/turns/list",
      {
        data: [notLoadedTurn(1), notLoadedTurn(0)],
        backwardsCursor: "page-2",
        nextCursor: "page-3",
      },
      {
        data: [notLoadedTurn(1)],
        backwardsCursor: "page-3",
        nextCursor: null,
      },
    );
    harness.enqueue("thread/items/list", paginatedItems(0));
    await expect(
      handle.history({ limit: 2, cursor: page1.previousCursor }),
    ).rejects.toMatchObject({ backendCode: "codex_paginated_turn_duplicate" });

    // Scanning past 4,096 distinct turns in a lazy seek must fail closed with
    // reconciliation required rather than evicting earlier turns and allowing
    // a previously skipped turn (e.g. #2,200) to be returned as older.
    for (let pageIndex = 0; pageIndex < 42; pageIndex++) {
      harness.enqueue("thread/turns/list", (params: unknown) => {
        const limit = (params as { limit: number }).limit;
        return {
          data: Array.from({ length: Math.min(100, limit) }, (_, offset) =>
            notLoadedTurn(10_000 - (pageIndex * 100 + offset)),
          ),
          backwardsCursor: `deep-page-${pageIndex}`,
          nextCursor: `deep-page-${pageIndex + 1}`,
        };
      });
    }
    await expect(
      handle.history({ limit: 1, cursor: newest.previousCursor }),
    ).rejects.toMatchObject({ backendCode: "codex_history_reconciliation_required" });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps a cursorless paginated history read's continuation cursor across a concurrent live rollover", async () => {
    const harness = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    let releasePublication!: () => void;
    let publicationCalls = 0;
    const publicationGate = new Promise<void>(resolve => { releasePublication = resolve; });
    const artifacts = {
      findImage: () => undefined,
      publishImage: vi.fn(async (input: Parameters<OutputArtifactPublisher["publishImage"]>[0]) => {
        publicationCalls += 1;
        // Gate the cursorless history() publication after live turns have settled.
        if (publicationCalls === 2) await publicationGate;
        return stored.publishImage(input);
      }),
    };
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts));
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    await handle.establishProjection({ signal: new AbortController().signal });
    for (let index = 0; index <= 10; index++) {
      const base = nativeTurn(index);
      const completed = index === 10
        ? { ...base, items: [...base.items, nativeGeneratedImage()] }
        : base;
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...base, status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: completed });
      await vi.waitFor(async () => {
        const current = (await handle.readCurrent()).snapshot;
        expect(current.runState).toBe("idle");
        expect(current.turnsById[codexBackendTurnId("thread-1", base.id)]?.status).toBe("completed");
      });
    }
    // Start a cursorless history read of [turn-1..turn-10] (whose predecessor is turn-0).
    const cursorlessRead = handle.history({ limit: 10 });
    await vi.waitFor(() => expect(publicationCalls).toBe(2));
    // While cursorless history() awaits image publication, turn-11 starts and
    // evicts turn-1 from the retained window (pruning turn-1's predecessor entry).
    harness.notify("turn/started", { threadId: "thread-1", turn: {
      ...nativeTurn(11), status: "inProgress", completedAt: null, durationMs: null,
    } });
    await vi.waitFor(async () => {
      const current = (await handle.readCurrent()).snapshot;
      expect(current.orderedBackendTurnIds[0]).toBe(codexBackendTurnId("thread-1", "turn-2"));
    });
    releasePublication();
    const newest = await cursorlessRead;
    expect(newest.orderedBackendTurnIds[0]).toBe(codexBackendTurnId("thread-1", "turn-1"));
    expect(newest.previousCursor).toBeDefined();

    harness.enqueue("thread/turns/list", {
      data: Array.from({ length: 12 }, (_, offset) => notLoadedTurn(11 - offset)),
      backwardsCursor: "head-11",
      nextCursor: null,
    });
    harness.enqueue("thread/items/list", paginatedItems(0));
    const older = await handle.history({ limit: 1, cursor: newest.previousCursor });
    expect(older.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-0")]);
    expect(older.previousCursor).toBeUndefined();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("handles a 512-character native turn ID evicted into a lazy cursor without exceeding the cursor limit", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const longId = `turn-long-${"a".repeat(502)}`;
    expect(longId).toHaveLength(512);
    const turnFor = (index: number) => {
      const base = nativeTurn(index);
      return index === 0 ? { ...base, id: longId } : base;
    };
    const shellFor = (index: number) => {
      const base = notLoadedTurn(index);
      return index === 0 ? { ...base, id: longId } : base;
    };
    for (let index = 0; index <= 10; index++) {
      const turn = turnFor(index);
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...turn, status: "inProgress", completedAt: null, durationMs: null,
      } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: shellFor(index) });
      await vi.waitFor(async () => {
        const current = (await handle.readCurrent()).snapshot;
        expect(current.runState).toBe("idle");
        expect(current.turnsById[codexBackendTurnId("thread-1", turn.id)]?.status).toBe("completed");
      });
    }
    expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
    const newest = await handle.history({ limit: 10 });
    expect(newest.orderedBackendTurnIds[0]).toBe(codexBackendTurnId("thread-1", "turn-1"));
    expect(newest.previousCursor).toBeDefined();
    expect(newest.previousCursor!.length).toBeLessThanOrEqual(512);

    harness.enqueue("thread/turns/list", {
      data: Array.from({ length: 11 }, (_, offset) => shellFor(10 - offset)),
      backwardsCursor: "head-10",
      nextCursor: null,
    });
    harness.enqueue("thread/items/list", {
      ...paginatedItems(0),
      data: paginatedItems(0).data.map(entry => ({ ...entry, turnId: longId })),
    });
    const older = await handle.history({ limit: 1, cursor: newest.previousCursor });
    expect(older.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", longId)]);
    expect(older.previousCursor).toBeUndefined();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["successor_turn", "active_status"] as const)(
    "keeps runState running when newer %s arrives during paginated terminal generated-image publication",
    async newerActivity => {
      const harness = new RpcHarness();
      const stored = createInMemoryOutputArtifactPublisher();
      let releasePublication!: () => void;
      const publicationGate = new Promise<void>(resolve => { releasePublication = resolve; });
      const artifacts = {
        findImage: stored.findImage,
        publishImage: vi.fn(async (input: Parameters<OutputArtifactPublisher["publishImage"]>[0]) => {
          await publicationGate;
          return stored.publishImage(input);
        }),
      };
      const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts));
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));

      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...nativeTurn(1), status: "inProgress", completedAt: null, durationMs: null,
      } });
      await vi.waitFor(async () => expect((await handle.readCurrent()).snapshot.runState).toBe("running"));

      const completedWithImage = { ...nativeTurn(1), items: [...nativeTurn(1).items, nativeGeneratedImage()] };
      harness.notify("turn/completed", { threadId: "thread-1", turn: completedWithImage });
      await vi.waitFor(() => expect(artifacts.publishImage).toHaveBeenCalledOnce());

      if (newerActivity === "successor_turn") {
        harness.notify("turn/started", { threadId: "thread-1", turn: {
          ...nativeTurn(2), status: "inProgress", completedAt: null, durationMs: null,
        } });
      } else {
        harness.notify("thread/status/changed", {
          threadId: "thread-1", status: { type: "active", activeFlags: [] },
        });
      }
      releasePublication();

      await vi.waitFor(async () => {
        const current = (await handle.readCurrent()).snapshot;
        expect(current.turnsById[codexBackendTurnId("thread-1", "turn-1")]?.status).toBe("completed");
        if (newerActivity === "successor_turn") {
          expect(current.turnsById[codexBackendTurnId("thread-1", "turn-2")]?.status).toBe("in_progress");
        }
      });
      expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
      expect(events.some(event => event.type === "run_state_changed" && event.state === "idle")).toBe(false);
      expect((await handle.readCurrent()).snapshot.runState).toBe("running");
      expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toHaveLength(0);

      if (newerActivity === "successor_turn") {
        harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(2) });
      } else {
        harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "idle" } });
      }
      await vi.waitFor(async () => expect((await handle.readCurrent()).snapshot.runState).toBe("idle"));
      expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
      expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toHaveLength(0);
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it("bounds a stalled paginated completion refresh and requests replacement", async () => {
    vi.useFakeTimers();
    try {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      const initialIndexes = Array.from(
        { length: 10 },
        (_, index) => 9 - index,
      );
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue(
        "thread/resume",
        paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
      );
      harness.enqueue(
        "thread/items/list",
        ...initialIndexes.map(paginatedItems),
      );
      const established = await handle.establishProjection({
        signal: new AbortController().signal,
      });
      const events: SequencedBackendEvent[] = [];
      const unsubscribe = established.subscribeFromNext((event) =>
        events.push(event),
      );
      let resolveRefresh!: (value: unknown) => void;
      harness.enqueue(
        "thread/turns/list",
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      harness.notify("turn/completed", {
        threadId: "thread-1",
        turn: nativeTurn(10),
      });

      await vi.advanceTimersByTimeAsync(1_001);
      await vi.waitFor(() =>
        expect(events.map(({ event }) => event.type)).toContain(
          "resnapshot_required",
        ),
      );
      const eventCountAfterTimeout = events.length;
      const callCountAfterTimeout = harness.calls.length;
      resolveRefresh({
        data: [],
        nextCursor: null,
        backwardsCursor: null,
      });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(events).toHaveLength(eventCountAfterTimeout);
      expect(harness.calls).toHaveLength(callCountAfterTimeout);
      expect((await handle.readCurrent()).snapshot).toEqual(
        established.snapshot,
      );
      unsubscribe();
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reanchors paginated history after more than one live window of completed turns", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });
    for (let index = 10; index <= 20; index += 1) {
      const refreshedIndexes = Array.from(
        { length: 10 },
        (_, offset) => index - offset,
      );
      harness.enqueue(
        "thread/turns/list",
        {
          data: refreshedIndexes.map(notLoadedTurn),
          nextCursor: `older-${index}`,
          backwardsCursor: `head-${index}`,
        },
        {
          data: [notLoadedTurn(index - 10)],
          nextCursor: `older-${index - 1}`,
          backwardsCursor: `older-head-${index}`,
        },
      );
      harness.enqueue(
        "thread/items/list",
        ...refreshedIndexes.map(paginatedItems),
        paginatedItems(index - 10),
      );
      harness.notify("turn/completed", {
        threadId: "thread-1",
        turn: nativeTurn(index),
      });
      await vi.waitFor(async () =>
        expect(
          (await handle.history({ limit: 10 })).orderedBackendTurnIds.at(-1),
        ).toBe(codexBackendTurnId("thread-1", `turn-${index}`)),
      );
    }
    const newest = await handle.history({ limit: 10 });
    expect(newest.orderedBackendTurnIds[0]).toBe(
      codexBackendTurnId("thread-1", "turn-11"),
    );
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(10)],
      nextCursor: "older-10",
      backwardsCursor: "turn-10-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(10));
    const immediatelyOlder = await handle.history({
      limit: 1,
      cursor: newest.previousCursor,
    });
    expect(immediatelyOlder.orderedBackendTurnIds).toEqual([
      codexBackendTurnId("thread-1", "turn-10"),
    ]);
    expect(
      new Set([
        ...immediatelyOlder.orderedBackendTurnIds,
        ...newest.orderedBackendTurnIds,
      ]).size,
    ).toBe(11);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("serializes a held paginated refresh before the following turn start", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });

    let releaseRefresh!: (value: unknown) => void;
    harness.enqueue(
      "thread/turns/list",
      () =>
        new Promise((resolve) => {
          releaseRefresh = resolve;
        }),
    );
    const refreshedIndexes = Array.from(
      { length: 10 },
      (_, offset) => 10 - offset,
    );
    harness.enqueue(
      "thread/items/list",
      ...refreshedIndexes.map(paginatedItems),
    );
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: nativeTurn(10),
    });
    const next = {
      ...nativeTurn(11),
      status: "inProgress" as const,
      completedAt: null,
    };
    harness.notify("turn/started", { threadId: "thread-1", turn: next });
    await vi.waitFor(() =>
      expect(
        harness.calls.some(({ method }) => method === "thread/turns/list"),
      ).toBe(true),
    );
    releaseRefresh({
      data: refreshedIndexes.map(notLoadedTurn),
      nextCursor: "older-10",
      backwardsCursor: "head-10",
    });
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: "older-0",
      backwardsCursor: "older-head-10",
    });
    harness.enqueue("thread/items/list", paginatedItems(0));
    await vi.waitFor(async () =>
      expect((await handle.readCurrent()).snapshot).toMatchObject({
        runState: "running",
        activeBackendTurnId: codexBackendTurnId("thread-1", "turn-11"),
      }),
    );

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not install a held paginated refresh after close and fails refresh request-locally", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    await handle.establishProjection({ signal: new AbortController().signal });
    let releaseRefresh!: (value: unknown) => void;
    harness.enqueue(
      "thread/turns/list",
      () =>
        new Promise((resolve) => {
          releaseRefresh = resolve;
        }),
    );
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: nativeTurn(10),
    });
    await vi.waitFor(() =>
      expect(
        harness.calls.some(({ method }) => method === "thread/turns/list"),
      ).toBe(true),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    const closing = handle.close();
    releaseRefresh({
      data: [notLoadedTurn(10)],
      nextCursor: null,
      backwardsCursor: "head-10",
    });
    await expect(closing).resolves.toBeUndefined();

    const failedHarness = new RpcHarness();
    const failedHandle = await attachIdle(failedHarness);
    failedHarness.enqueue("thread/read", { thread: paginatedThread() });
    failedHarness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    failedHarness.enqueue(
      "thread/items/list",
      ...initialIndexes.map(paginatedItems),
    );
    await failedHandle.establishProjection({
      signal: new AbortController().signal,
    });
    failedHarness.enqueue(
      "thread/turns/list",
      new CodexRpcRemoteError({
        code: -32603,
        message: "refresh failed",
        generation: 1,
        method: "thread/turns/list",
      }),
    );
    failedHarness.notify("turn/completed", {
      threadId: "thread-1",
      turn: nativeTurn(10),
    });
    await vi.waitFor(
      async () =>
        await expect(failedHandle.history({ limit: 1 })).rejects.toMatchObject({
          backendCode: "codex_history_reconciliation_required",
        }),
    );
    failedHarness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await failedHandle.close();
  });

  it("requests an atomic replacement when terminal refresh discovers the next active head", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: SequencedBackendEvent[] = [];
    const unsubscribe = established.subscribeFromNext((event) =>
      events.push(event),
    );
    const activeShell = {
      ...notLoadedTurn(11),
      status: "inProgress" as const,
      completedAt: null,
    };
    const refreshed = [
      activeShell,
      notLoadedTurn(10),
      ...Array.from({ length: 8 }, (_, offset) => notLoadedTurn(9 - offset)),
    ];
    harness.enqueue("thread/turns/list", {
      data: refreshed,
      nextCursor: "older-active",
      backwardsCursor: "head-active",
    });
    harness.enqueue(
      "thread/items/list",
      paginatedItems(11),
      paginatedItems(10),
      ...Array.from({ length: 8 }, (_, offset) => paginatedItems(9 - offset)),
    );
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: nativeTurn(10),
    });
    await vi.waitFor(() =>
      expect(events.map(({ event }) => event.type)).toEqual([
        "resnapshot_required",
      ]),
    );
    const applicationProjector = new ConversationProjector({
      backendInstanceId: instance.id,
      bindingIdentity: binding().applicationThreadId,
    });
    applicationProjector.replace(
      established.snapshot,
      established.handleSequence,
    );
    expect(applicationProjector.apply(events[0]!)).toMatchObject({
      kind: "resnapshot_required",
      reason: "contradictory_state",
    });
    unsubscribe();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["legacy", "paginated"] as const)("settles an earlier %s turn without replacing the observed active head", async historyMode => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    if (historyMode === "paginated") {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(0)] }));
      harness.enqueue("thread/items/list", paginatedItems(0));
    }
    const established = historyMode === "legacy"
      ? await establish(harness, handle)
      : await handle.establishProjection({ signal: new AbortController().signal });
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext(event => events.push(event));
    const earlier = nativeTurn(1);
    const later = nativeTurn(2);
    for (const turn of [earlier, later]) {
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...turn, items: [], status: "inProgress", completedAt: null, durationMs: null,
      } });
    }
    const earlierBackendId = codexBackendTurnId("thread-1", earlier.id);
    const laterBackendId = codexBackendTurnId("thread-1", later.id);
    const callsBeforeCompletion = harness.calls.length;
    harness.notify("turn/completed", { threadId: "thread-1", turn: earlier });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ event: {
      type: "turn_completed", turn: expect.objectContaining({ backendTurnId: earlierBackendId, status: "completed" }),
    } })));
    expect(harness.calls).toHaveLength(callsBeforeCompletion);
    expect((await handle.readCurrent()).snapshot).toMatchObject({
      runState: "running", activeBackendTurnId: laterBackendId,
      turnsById: { [earlierBackendId]: { status: "completed" }, [laterBackendId]: { status: "in_progress" } },
    });
    const application = new ConversationProjector({
      backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId,
    });
    application.replace(established.snapshot, established.handleSequence);
    for (const event of events) expect(application.apply(event).kind).not.toBe("resnapshot_required");

    const approve = harness.serverRequests.handlersForGeneration(1)["item/commandExecution/requestApproval"]!;
    const approval = approve(attestedServerRequest({
      generation: 1, sequence: ++harness.sequence, id: "newer-turn-approval", method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", turnId: later.id, itemId: "newer-command", environmentId: null,
        startedAtMs: Date.parse("2026-07-31T00:00:00.000Z"),
        command: "npm test", cwd: "/workspace", availableDecisions: ["accept", "cancel"] },
      signal: new AbortController().signal,
    } satisfies CodexInboundServerRequest));
    await vi.waitFor(() => expect(events.some(({ event }) => event.type === "interaction_opened")).toBe(true));
    const opened = events.find(({ event }) => event.type === "interaction_opened")?.event;
    if (opened?.type !== "interaction_opened") throw new Error("Newer turn did not retain approval authority");
    const response = handle.respond({ applicationOperationId: "respond-to-newer-turn", interactionId: opened.interaction.backendInteractionId,
      kind: "decision", selectedActionId: "cancel" });
    await expect(approval).resolves.toEqual({ decision: "cancel" });
    harness.notify("serverRequest/resolved", { threadId: "thread-1", requestId: "newer-turn-approval" });
    await expect(response).resolves.toBeUndefined();

    harness.enqueue("turn/interrupt", {});
    await expect(handle.interrupt({ applicationOperationId: "stop-newer-turn", deadlineAt: Date.now() + 30_000 })).resolves.toBeUndefined();
    expect(harness.calls.at(-1)).toEqual({ method: "turn/interrupt", params: { threadId: "thread-1", turnId: later.id } });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps a completed paginated refresh idle despite an abandoned older turn", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn) }),
    );
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems));
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: SequencedBackendEvent[] = [];
    const unsubscribe = established.subscribeFromNext((event) =>
      events.push(event),
    );
    const abandoned = {
      ...notLoadedTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const refreshed: CodexTurn[] = [
      ...Array.from({ length: 9 }, (_, offset) => notLoadedTurn(10 - offset)),
      abandoned,
    ];
    harness.enqueue(
      "thread/turns/list",
      {
        data: refreshed,
        nextCursor: "older-refresh",
        backwardsCursor: "refreshed-head",
      },
      {
        data: [notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "older-refresh-head",
      },
    );
    harness.enqueue(
      "thread/items/list",
      ...Array.from({ length: 9 }, (_, offset) => paginatedItems(10 - offset)),
      paginatedItems(1),
      paginatedItems(0),
    );

    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: nativeTurn(10),
    });
    await vi.waitFor(async () => {
      const snapshot = (await handle.readCurrent()).snapshot;
      expect(snapshot.runState).toBe("idle");
      expect(snapshot.activeBackendTurnId).toBeUndefined();
      expect(
        snapshot.turnsById[codexBackendTurnId("thread-1", "turn-1")],
      ).toMatchObject({ status: "interrupted", endedBy: "interrupted" });
      expect(snapshot.orderedBackendTurnIds.at(-1)).toBe(
        codexBackendTurnId("thread-1", "turn-10"),
      );
    });
    expect(events.map(({ event }) => event.type)).not.toContain(
      "resnapshot_required",
    );
    expect(abandoned.status).toBe("inProgress");

    unsubscribe();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not issue a cursor into a same-segment hidden-only tail", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 10 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: initialIndexes.map(notLoadedTurn),
        nextCursor: "mixed-tail",
      }),
    );
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: "hidden-tail",
      backwardsCursor: "mixed-tail-head",
    });
    harness.enqueue(
      "thread/items/list",
      ...initialIndexes.map(paginatedItems),
      paginatedItems(0),
      paginatedItems(0),
      hiddenBoundaryItems(0),
    );
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0), hiddenBoundaryTurn(0)],
      nextCursor: null,
      backwardsCursor: "mixed-tail-head",
    });
    const older = await handle.history({
      limit: 2,
      cursor: established.history.previousCursor,
    });
    expect(older.orderedBackendTurnIds).toEqual([
      codexBackendTurnId("thread-1", "turn-0"),
    ]);
    expect(older.previousCursor).toBeUndefined();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("continues native paginated reads beyond the provider page maximum", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from(
      { length: 10 },
      (_, index) => 209 - index,
    );
    const firstIndexes = Array.from({ length: 100 }, (_, index) => 199 - index);
    const secondIndexes = Array.from({ length: 25 }, (_, index) => 99 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: initialIndexes.map(notLoadedTurn),
        nextCursor: "page-a",
      }),
    );
    harness.enqueue(
      "thread/turns/list",
      {
        data: [notLoadedTurn(199)],
        nextCursor: "page-b",
        backwardsCursor: "page-a-head",
      },
      {
        data: firstIndexes.map(notLoadedTurn),
        nextCursor: "page-b",
        backwardsCursor: "page-a-head",
      },
      {
        data: secondIndexes.map(notLoadedTurn),
        nextCursor: null,
        backwardsCursor: "page-b-head",
      },
    );
    harness.enqueue(
      "thread/items/list",
      ...initialIndexes
        .concat([199], firstIndexes, secondIndexes)
        .map(paginatedItems),
    );

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const older = await handle.history({
      limit: 125,
      cursor: established.history.previousCursor,
    });
    expect(older.orderedBackendTurnIds).toHaveLength(125);
    expect(older.previousCursor).toBeUndefined();
    expect(
      harness.calls
        .filter(({ method }) => method === "thread/turns/list")
        .map(({ params }) => params),
    ).toEqual([
      {
        threadId: "thread-1",
        cursor: "page-a",
        limit: 1,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
      {
        threadId: "thread-1",
        cursor: "page-a",
        limit: 100,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
      {
        threadId: "thread-1",
        cursor: "page-b",
        limit: 25,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
    ]);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("discards a cross-page hidden-boundary plateau while seeking one visible turn", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 20 - index);
    const hiddenIndexes = Array.from({ length: 120 }, (_, index) => index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: initialIndexes.map(notLoadedTurn),
        nextCursor: "hidden-a",
      }),
    );
    harness.enqueue(
      "thread/turns/list",
      {
        data: [hiddenBoundaryTurn(0)],
        nextCursor: "hidden-b",
        backwardsCursor: "hidden-a-head",
      },
      {
        data: hiddenIndexes.slice(1, 101).map(hiddenBoundaryTurn),
        nextCursor: "hidden-c",
        backwardsCursor: "hidden-b-head",
      },
      {
        data: hiddenIndexes
          .slice(101)
          .map(hiddenBoundaryTurn)
          .concat(notLoadedTurn(0)),
        nextCursor: null,
        backwardsCursor: "hidden-c-head",
      },
      {
        data: [hiddenBoundaryTurn(0)],
        nextCursor: "hidden-b",
        backwardsCursor: "hidden-a-head",
      },
      {
        data: hiddenIndexes.slice(1, 101).map(hiddenBoundaryTurn),
        nextCursor: "hidden-c",
        backwardsCursor: "hidden-b-head",
      },
      {
        data: hiddenIndexes
          .slice(101)
          .map(hiddenBoundaryTurn)
          .concat(notLoadedTurn(0)),
        nextCursor: null,
        backwardsCursor: "hidden-c-head",
      },
    );
    harness.enqueue(
      "thread/items/list",
      ...initialIndexes.map(paginatedItems),
      ...hiddenIndexes.map(hiddenBoundaryItems),
      paginatedItems(0),
      ...hiddenIndexes.map(hiddenBoundaryItems),
      paginatedItems(0),
    );

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const older = await handle.history({
      limit: 1,
      cursor: established.history.previousCursor,
    });
    expect(older.orderedBackendTurnIds).toEqual([
      codexBackendTurnId("thread-1", "turn-0"),
    ]);
    expect(older.previousCursor).toBeUndefined();
    expect(
      harness.calls
        .filter(({ method }) => method === "thread/turns/list")
        .map(({ params }) => (params as { limit: number }).limit),
    ).toEqual([1, 100, 100, 1, 100, 100]);
    expect((await handle.readCurrent()).snapshot).toEqual(established.snapshot);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("loads cold paginated history through slow metadata, resume and multiple item reads", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const slowRead =
      (value: unknown) => (_params: unknown, activeHarness: RpcHarness) => {
        const options = activeHarness.requestOptions.at(-1)!.options;
        expect(options.timeoutMilliseconds).toBe(60_000);
        return new Promise((resolve, reject) => {
          const signal = options.signal;
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", aborted);
            resolve(value);
          }, 12_000);
          const aborted = () => {
            clearTimeout(timer);
            reject(signal!.reason);
          };
          signal?.addEventListener("abort", aborted, { once: true });
        });
      };
    harness.enqueue("thread/read", slowRead({ thread: paginatedThread() }));
    harness.enqueue(
      "thread/resume",
      slowRead(
        paginatedResumeResult({ shells: [notLoadedTurn(1), notLoadedTurn(0)] }),
      ),
    );
    harness.enqueue(
      "thread/items/list",
      slowRead(paginatedItems(1)),
      slowRead(paginatedItems(0)),
    );
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const establishing = handle.establishProjection({
        signal: controller.signal,
      });
      const completed = expect(establishing).resolves.toMatchObject({
        snapshot: {
          orderedBackendTurnIds: [
            codexBackendTurnId("thread-1", "turn-0"),
            codexBackendTurnId("thread-1", "turn-1"),
          ],
        },
      });
      await vi.advanceTimersByTimeAsync(48_000);
      await completed;
      expect(
        harness.requestOptions.filter(
          ({ method }) =>
            method === "thread/read" ||
            method === "thread/resume" ||
            method === "thread/items/list",
        ),
      ).toHaveLength(4);
      expect(controller.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it.each(["legacy", "paginated"] as const)(
    "bounds cold %s establishment across sequential reads by one deadline",
    async (historyMode) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      let resumedSignal: AbortSignal | undefined;
      harness.enqueue("thread/read", () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ thread: nativeThread({ historyMode }) }), 40_000),
        ),
      );
      harness.enqueue(
        "thread/resume",
        (_params: unknown, activeHarness: RpcHarness) => {
          resumedSignal = activeHarness.requestOptions.at(-1)!.options.signal;
          return new Promise((_resolve, reject) =>
            resumedSignal!.addEventListener(
              "abort",
              () => reject(resumedSignal!.reason),
              { once: true },
            ),
          );
        },
      );
      vi.useFakeTimers();
      try {
        const caller = new AbortController();
        const establishing = handle.establishProjection({ signal: caller.signal });
        const rejected = expect(establishing).rejects.toMatchObject({
          category: "unavailable",
          backendCode: "codex_establishment_deadline",
          retryable: true,
        });
        await vi.advanceTimersByTimeAsync(59_999);
        expect(resumedSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await rejected;
        expect(resumedSignal?.aborted).toBe(true);
        expect(caller.signal.aborted).toBe(false);
        expect(harness.calls.filter(({ method }) => method === "thread/resume")).toHaveLength(1);
        expect(harness.calls.some(({ method }) => method === "thread/items/list")).toBe(false);
      } finally {
        vi.useRealTimers();
        await handle.close();
      }
    },
  );

  it("keeps one cold-load deadline across history stabilization retries", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    let secondReadSignal: AbortSignal | undefined;
    harness.enqueue(
      "thread/read",
      () => new Promise((resolve) =>
        setTimeout(() => resolve({ thread: nativeThread() }), 25_000),
      ),
      (_params: unknown, activeHarness: RpcHarness) => {
        secondReadSignal = activeHarness.requestOptions.at(-1)!.options.signal;
        return new Promise((_resolve, reject) =>
          secondReadSignal!.addEventListener(
            "abort", () => reject(secondReadSignal!.reason), { once: true },
          ),
        );
      },
    );
    harness.enqueue("thread/resume", () => new Promise((resolve) =>
      setTimeout(() => resolve(resumeResult()), 25_000),
    ));
    harness.after("thread/resume", (receiptSequence) => {
      harness.notify(
        "turn/completed",
        { threadId: "thread-1", turn: nativeTurn(1) },
        receiptSequence + 1,
      );
    });
    vi.useFakeTimers();
    try {
      const establishing = handle.establishProjection({ signal: new AbortController().signal });
      const rejected = expect(establishing).rejects.toMatchObject({
        backendCode: "codex_establishment_deadline",
        retryable: true,
      });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(secondReadSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(secondReadSignal?.aborted).toBe(true);
      expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("cancels a slow cold metadata read without waiting for its larger deadline", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    let readSignal: AbortSignal | undefined;
    harness.enqueue(
      "thread/read",
      (_params: unknown, activeHarness: RpcHarness) => {
        const options = activeHarness.requestOptions.at(-1)!.options;
        expect(options.timeoutMilliseconds).toBe(60_000);
        readSignal = options.signal;
        if (!readSignal) throw new Error("missing_cold_load_signal");
        return new Promise((_resolve, reject) =>
          readSignal!.addEventListener(
            "abort",
            () => reject(readSignal!.reason),
            { once: true },
          ),
        );
      },
    );
    const controller = new AbortController();
    const establishing = handle.establishProjection({
      signal: controller.signal,
    });
    const rejected = expect(establishing).rejects.toBeDefined();
    await vi.waitFor(() => expect(readSignal).toBeDefined());
    controller.abort(new Error("cancel_cold_load"));
    await rejected;
    expect(readSignal!.aborted).toBe(true);
    expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(
      false,
    );
    await handle.close();
  });

  it("bounds one paginated history acquisition by one deadline and keeps current state healthy", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 10 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: initialIndexes.map(notLoadedTurn),
        nextCursor: "deadline-page",
      }),
    );
    harness.enqueue(
      "thread/items/list",
      ...initialIndexes.map(paginatedItems),
      paginatedItems(0),
    );
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "deadline-page-head",
    });
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    harness.enqueue(
      "thread/turns/list",
      (_params: unknown, activeHarness: RpcHarness) =>
        new Promise((_, reject) => {
          const signal = activeHarness.requestOptions.at(-1)?.options.signal;
          if (!signal) throw new Error("missing paginated deadline signal");
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    );

    vi.useFakeTimers();
    try {
      const pending = handle.history({
        limit: 1,
        cursor: established.history.previousCursor,
      });
      let settled = false;
      void pending.then(
        () => { settled = true; },
        () => { settled = true; },
      );
      const rejected = expect(pending).rejects.toMatchObject({
        category: "unavailable",
        retryable: true,
        backendCode: "codex_paginated_history_deadline",
      });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
    await expect(handle.readCurrent()).resolves.toMatchObject({
      snapshot: established.snapshot,
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("reads a detached paginated head without a full compatibility drain", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const indexes = Array.from({ length: 10 }, (_, index) => 9 - index);
    harness.enqueue("thread/read",
      { thread: paginatedThread({ status: { type: "notLoaded" } }) },
      { thread: paginatedThread({ status: { type: "notLoaded" } }) },
    );
    harness.enqueue("thread/turns/list", {
      data: indexes.map(notLoadedTurn),
      nextCursor: "older",
      backwardsCursor: "turns-head",
    });
    harness.enqueue("thread/items/list", ...indexes.map(paginatedItems));

    const read = await readConversationHistory(target, attachInput());
    expect(read.snapshot.orderedBackendTurnIds).toEqual(
      indexes
        .slice()
        .reverse()
        .map((index) => codexBackendTurnId("thread-1", `turn-${index}`)),
    );
    expect(
      harness.calls.filter(({ method }) => method === "thread/read"),
    ).toEqual([
      { method: "thread/read", params: { threadId: "thread-1", includeTurns: false } },
      { method: "thread/read", params: { threadId: "thread-1", includeTurns: false } },
    ]);
    expect(
      harness.calls.find(({ method }) => method === "thread/turns/list"),
    ).toEqual({
      method: "thread/turns/list",
      params: {
        threadId: "thread-1",
        limit: 10,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
    });

    const activeHarness = new RpcHarness();
    activeHarness.enqueue("thread/read", {
      thread: paginatedThread({
        status: { type: "active", activeFlags: [] },
      }),
    });
    await expect(
      readConversationHistory(driver(activeHarness), attachInput()),
    ).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "codex_paginated_detached_active",
    });
    expect(
      activeHarness.calls.some(
        ({ method }) =>
          method === "thread/turns/list" || method === "thread/items/list",
      ),
    ).toBe(false);

    const systemErrorHarness = new RpcHarness();
    systemErrorHarness.enqueue("thread/read", {
      thread: paginatedThread({ status: { type: "systemError" } }),
    });
    await expect(
      readConversationHistory(driver(systemErrorHarness), attachInput()),
    ).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "codex_paginated_detached_system_error",
    });
    expect(
      systemErrorHarness.calls.some(
        ({ method }) =>
          method === "thread/turns/list" || method === "thread/items/list",
      ),
    ).toBe(false);

    const missingRouteHarness = new RpcHarness();
    missingRouteHarness.enqueue("thread/read", {
      thread: paginatedThread({ status: { type: "notLoaded" } }),
    });
    missingRouteHarness.enqueue(
      "thread/turns/list",
      new CodexRpcRemoteError({
        code: -32601,
        message: "Method not found",
        generation: 1,
        method: "thread/turns/list",
      }),
    );
    await expect(
      readConversationHistory(driver(missingRouteHarness), attachInput()),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      retryable: false,
      backendCode: "codex_remote_-32601",
    });

    const rolloverHarness = new RpcHarness();
    const storedArtifacts = createInMemoryOutputArtifactPublisher();
    const rolloverArtifacts: OutputArtifactPublisher = {
      findImage: (...args) => storedArtifacts.findImage(...args),
      publishImage: async (input) => {
        const published = await storedArtifacts.publishImage(input);
        rolloverHarness.lifecycle("ready", 2);
        return published;
      },
    };
    rolloverHarness.enqueue("thread/read", {
      thread: paginatedThread({ status: { type: "notLoaded" } }),
    });
    rolloverHarness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "turns-head",
    });
    rolloverHarness.enqueue("thread/items/list", {
      data: [{ startedAtMs: null, completedAtMs: null, turnId: "turn-0", item: nativeGeneratedImage() }],
      nextCursor: null,
      backwardsCursor: "item-head",
    });
    await expect(
      readConversationHistory(driverWithOutputArtifacts(rolloverHarness, rolloverArtifacts),
        attachInput(),
      ),
    ).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "codex_history_reconciliation_required",
    });
  });

  it.each(["idle", "notLoaded"] as const)(
    "keeps a detached %s paginated head idle when durable turns were abandoned",
    async (status) => {
      const harness = new RpcHarness();
      const abandoned = [1, 0].map((index) => ({
        ...notLoadedTurn(index),
        status: "inProgress" as const,
        completedAt: null,
        durationMs: null,
      }));
      harness.enqueue("thread/read",
        { thread: paginatedThread({ status: { type: status } }) },
        { thread: paginatedThread({ status: { type: status } }) },
      );
      harness.enqueue("thread/turns/list", {
        data: abandoned,
        nextCursor: null,
        backwardsCursor: "turns-head",
      });
      harness.enqueue(
        "thread/items/list",
        paginatedItems(1),
        paginatedItems(0),
      );

      const read = await readConversationHistory(driver(harness), attachInput());
      expect(read.snapshot).toMatchObject({ runState: "idle" });
      expect(read.snapshot.activeBackendTurnId).toBeUndefined();
      expect(
        read.snapshot.orderedBackendTurnIds.map(
          (turnId) => read.snapshot.turnsById[turnId]?.status,
        ),
      ).toEqual(["interrupted", "interrupted"]);
    },
  );

  it("keeps paginated actions and pending reconciliation paths off complete reads", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: [notLoadedTurn(0)] }),
    );
    harness.enqueue("thread/items/list", paginatedItems(0));
    await handle.establishProjection({ signal: new AbortController().signal });

    const rename = {
      applicationOperationId: "paginated-rename",
      action: "rename" as const,
      title: "Paginated title",
    };
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/name/set", {});
    await expect(handle.perform(rename)).resolves.toEqual({ accepted: true });
    harness.enqueue("thread/read", {
      thread: paginatedThread({ name: rename.title }),
    });
    await expect(handle.reconcileAction(rename)).resolves.toEqual({
      outcome: "accepted",
    });
    harness.enqueue("thread/read", { thread: paginatedThread() });
    await expect(
      handle.reconcileInterrupt({
        applicationOperationId: "paginated-interrupt-reconcile",
        deadlineAt: Date.now() + 30_000,
      }),
    ).resolves.toEqual({ outcome: "unknown" });
    expect(
      harness.calls.some(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toBe(false);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();

    const driverHarness = new RpcHarness();
    driverHarness.enqueue("thread/read", { thread: paginatedThread() });
    driverHarness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "paginated-checkpoint-head",
    });
    driverHarness.enqueue("thread/items/list", paginatedItems(0));
    await expect(
      driver(driverHarness).resolveBranchCheckpoint({
        ...attachInput(),
        selection: latestCompleted("turn-0"),
      }),
    ).resolves.toMatchObject({ kind: "conversation_leaf" });
    expect(
      driverHarness.calls.filter(({ method }) => method === "thread/read"),
    ).toEqual([
      {
        method: "thread/read",
        params: { threadId: "thread-1", includeTurns: false },
      },
    ]);
  });

  it("does not complete-read mixed-mode fork discovery evidence", async () => {
    const harness = new RpcHarness();
    const parent = paginatedThread({ id: "mixed-mode-parent" });
    const child = nativeThread({
      id: "mixed-mode-child",
      forkedFromId: parent.id,
      threadSource: codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: parent.id,
        correlationAncestorThreadIds: [],
        applicationOperationId: "mixed-mode-fork",
      }),
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...child, turns: [] } },
      { thread: parent },
    );

    await expect(
      driver(harness).discover({
        scope,
        workspace,
        signal: new AbortController().signal,
        limit: 20,
      }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_history_mode_changed",
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/read"),
    ).toEqual([
      {
        method: "thread/read",
        params: { threadId: child.id, includeTurns: false },
      },
      {
        method: "thread/read",
        params: { threadId: parent.id, includeTurns: false },
      },
    ]);
  });

  it("discovers paginated native fork evidence through targeted turn hydration", async () => {
    const harness = new RpcHarness();
    const parentId = "paginated-discovery-parent";
    const childId = "paginated-discovery-child";
    const applicationOperationId = "paginated-discovery-fork";
    const marker = codexForkCreationMarker({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: parentId,
      correlationAncestorThreadIds: [],
      applicationOperationId,
    });
    const parent = paginatedThread({ id: parentId });
    const child = paginatedThread({
      id: childId,
      forkedFromId: parentId,
      threadSource: marker,
    });
    const boundaryHookRunId = codexForkContextBoundaryHookRunId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: childId,
      correlationAncestorThreadIds: [parentId],
      applicationOperationId,
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue("thread/read", { thread: child }, { thread: parent });
    harness.enqueue(
      "thread/turns/list",
      {
        data: [notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "child-visible-head",
      },
      {
        data: [notLoadedTurn(0)],
        nextCursor: null,
        backwardsCursor: "parent-visible-head",
      },
      {
        data: [{ ...notLoadedTurn(1), id: "discovery-boundary-turn" }],
        nextCursor: null,
        backwardsCursor: "child-boundary-head",
      },
    );
    harness.enqueue("thread/items/list", paginatedItems(0), paginatedItems(0), {
      data: [
        {
          startedAtMs: null,
          completedAtMs: null,
          turnId: "discovery-boundary-turn",
          item: {
            type: "hookPrompt" as const,
            id: "discovery-boundary-item",
            fragments: [
              {
                text: USER_FORK_CONTEXT_BOUNDARY.content,
                hookRunId: boundaryHookRunId,
              },
            ],
          },
        },
      ],
      nextCursor: null,
      backwardsCursor: "child-boundary-item-head",
    });

    const page = await driver(harness).discover({
      scope,
      workspace,
      signal: new AbortController().signal,
      limit: 20,
    });
    expect(page.conversations[0]?.nativeAncestry).toMatchObject({
      parentBackendConversationId: parentId,
      sourceBackendTurnId: codexBackendTurnId(parentId, "turn-0"),
      applicationOperationId,
    });
    expect(
      harness.calls.some(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toBe(false);
  });

  it("rejects a daemon rollover during native fork ancestry discovery", async () => {
    const harness = new RpcHarness();
    const parent = nativeThread({
      id: "rollover-parent",
      forkedFromId: "rollover-ancestor",
      turns: [],
    });
    const child = nativeThread({
      id: "rollover-child",
      forkedFromId: parent.id,
      threadSource: codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: parent.id,
        correlationAncestorThreadIds: [],
        applicationOperationId: "rollover-ancestry",
      }),
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...child, turns: [] } },
      { thread: parent },
      () => {
        harness.lifecycle("ready", 2);
        return {
          thread: nativeThread({ id: "rollover-ancestor", turns: [] }),
        };
      },
    );

    await expect(
      driver(harness).discover({
        scope,
        workspace,
        signal: new AbortController().signal,
        limit: 20,
      }),
    ).rejects.toMatchObject({
      category: "unavailable",
      backendCode: "codex_generation_changed",
    });
  });

  it("rejects a daemon rollover during complete legacy fork evidence", async () => {
    const harness = new RpcHarness();
    const parent = nativeThread({ id: "legacy-rollover-parent" });
    const child = nativeThread({
      id: "legacy-rollover-child",
      forkedFromId: parent.id,
      threadSource: codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: parent.id,
        correlationAncestorThreadIds: [],
        applicationOperationId: "legacy-rollover-evidence",
      }),
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      { thread: { ...child, turns: [] } },
      { thread: { ...parent, turns: [] } },
      () => {
        harness.lifecycle("ready", 2);
        return { thread: child };
      },
      { thread: parent },
    );

    await expect(
      driver(harness).discover({
        scope,
        workspace,
        signal: new AbortController().signal,
        limit: 20,
      }),
    ).rejects.toMatchObject({
      category: "unavailable",
      backendCode: "codex_generation_changed",
    });
  });

  it("rejects a stale discovery page when missing fork evidence rolls the daemon generation", async () => {
    const harness = new RpcHarness();
    const parent = nativeThread({ id: "missing-rollover-parent" });
    const child = nativeThread({
      id: "missing-rollover-child",
      forkedFromId: parent.id,
      threadSource: codexForkCreationMarker({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: parent.id,
        correlationAncestorThreadIds: [],
        applicationOperationId: "missing-rollover-evidence",
      }),
    });
    harness.enqueue("thread/list", {
      data: [child],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.enqueue(
      "thread/read",
      () => {
        harness.lifecycle("ready", 2);
        throw new BackendError({
          category: "not_found",
          retryable: false,
          crossedSubmissionBoundary: false,
          safeMessage: "The fork child disappeared.",
          backendCode: "codex_thread_not_found",
        });
      },
      { thread: { ...parent, turns: [] } },
    );

    await expect(
      driver(harness).discover({
        scope,
        workspace,
        signal: new AbortController().signal,
        limit: 20,
      }),
    ).rejects.toMatchObject({
      category: "unavailable",
      backendCode: "codex_generation_changed",
    });
  });

  it("bounds the entire native fork ancestry discovery by one deadline", async () => {
    vi.useFakeTimers();
    try {
      const harness = new RpcHarness();
      const parent = nativeThread({
        id: "deadline-parent",
        forkedFromId: "deadline-ancestor",
        turns: [],
      });
      const child = nativeThread({
        id: "deadline-child",
        forkedFromId: parent.id,
        threadSource: codexForkCreationMarker({
          toolProvenanceKey,
          tenantId: scope.tenantId,
          principalId: scope.principalId,
          backendInstanceId: instance.id,
          nativeThreadId: parent.id,
          correlationAncestorThreadIds: [],
          applicationOperationId: "deadline-ancestry",
        }),
      });
      harness.enqueue("thread/list", {
        data: [child],
        nextCursor: null,
        backwardsCursor: null,
      });
      harness.enqueue(
        "thread/read",
        { thread: { ...child, turns: [] } },
        { thread: parent },
        () => new Promise(() => undefined),
      );
      const pending = driver(harness).discover({
        scope,
        workspace,
        signal: new AbortController().signal,
        limit: 20,
      });
      const assertion = expect(pending).rejects.toMatchObject({
        category: "unavailable",
        retryable: true,
        backendCode: "codex_discovery_deadline",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails malformed paginated filters and cursors request-locally", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 10 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        shells: initialIndexes.map(notLoadedTurn),
        nextCursor: "older-page",
      }),
    );
    harness.enqueue(
      "thread/items/list",
      ...initialIndexes.map(paginatedItems),
      paginatedItems(0),
    );
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "older-head",
    });
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const cursor = established.history.previousCursor!;

    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: "older-page",
      backwardsCursor: "older-head",
    });
    await expect(handle.history({ limit: 1, cursor })).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_paginated_turn_cursor_no_progress",
    });
    await expect(
      handle.history({ limit: 1, cursor: "malformed" }),
    ).rejects.toMatchObject({
      category: "rejected",
      backendCode: "codex_history_cursor_invalid",
    });
    expect((await handle.readCurrent()).snapshot).toEqual(established.snapshot);

    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(0)],
      nextCursor: null,
      backwardsCursor: "older-head",
    });
    harness.enqueue("thread/items/list", {
      data: nativeTurn(0).items.map((item) => ({ startedAtMs: null, completedAtMs: null, turnId: "wrong-turn", item })),
      nextCursor: null,
      backwardsCursor: "item-head",
    });
    await expect(handle.history({ limit: 1, cursor })).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_paginated_item_filter_invalid",
    });
    expect((await handle.readCurrent()).snapshot).toEqual(established.snapshot);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not shrink away an oversized message when establishing the latest window", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const turns: ReturnType<typeof nativeThread>["turns"] =
      Array.from({ length: 12 }, (_, index) => nativeTurn(index));
    turns[2] = { ...turns[2]!, items: [{
      type: "agentMessage", moderation: null, id: "oversized-message",
      text: "\u0000".repeat(3 * 1024 * 1024), phase: null,
      memoryCitation: null, delivery: null, questions: null,
    }] };
    await expect(establish(harness, handle, nativeThread({ turns }))).rejects.toMatchObject({
      category: "incompatible_protocol", retryable: false,
      backendCode: "codex_message_payload_too_large",
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("shrinks a local page at whole-turn boundaries and fails only the single oversized turn", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const oversizedTurn = {
      ...nativeTurn(0),
      items: Array.from({ length: 1_000 }, (_, itemIndex) => ({
        type: "agentMessage" as const, moderation: null,
        id: `oversized-agent-message-${itemIndex}`,
        text: "x".repeat(20_000),
        phase: null,
        memoryCitation: null,
        delivery: null,
        questions: null,
      })),
    };
    const thread = nativeThread({
      turns: [
        oversizedTurn,
        ...Array.from({ length: 11 }, (_, index) => nativeTurn(index + 1)),
      ],
    });
    const established = await establish(harness, handle, thread);
    const callsAfterAttach = harness.calls.length;

    const adapted = await handle.history({
      limit: 10,
      cursor: established.history.previousCursor,
    });
    expect(adapted.orderedBackendTurnIds).toHaveLength(1);
    expect(adapted.previousCursor).toBeDefined();
    await expect(
      handle.history({ limit: 10, cursor: adapted.previousCursor }),
    ).rejects.toMatchObject({
      category: "unavailable",
      backendCode: "history_too_large",
    });
    expect(harness.calls).toHaveLength(callsAfterAttach);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  }, 30_000);

  it("maps a malformed older boundary request-locally and keeps the attached handle healthy", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const handle = await attachIdle(harness, target);
    const validHookRunId = codexForkContextBoundaryHookRunId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "malformed-older-boundary",
    });
    const malformedBoundary = {
      ...nativeTurn(0),
      items: [
        {
          type: "hookPrompt" as const,
          id: "malformed-older-boundary-item",
          fragments: [
            {
              text: USER_FORK_CONTEXT_BOUNDARY.content,
              hookRunId: `${validHookRunId.slice(0, -1)}${
                validHookRunId.endsWith("A") ? "B" : "A"
              }`,
            },
          ],
        },
      ],
    };
    const thread = nativeThread({
      turns: [
        malformedBoundary,
        nativeTurn(1),
        ...Array.from({ length: 10 }, (_, index) => nativeTurn(index + 2)),
      ],
    });
    const established = await establish(harness, handle, thread);
    const callsAfterAttach = harness.calls.length;

    await expect(
      handle.history({
        limit: 10,
        cursor: established.history.previousCursor,
      }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_history_invalid",
    });
    await expect(handle.history({ limit: 1 })).resolves.toMatchObject({
      orderedBackendTurnIds: [expect.any(String)],
    });
    await expect(handle.readCurrent()).resolves.toMatchObject({
      snapshot: { runState: "idle" },
    });
    expect(harness.calls).toHaveLength(callsAfterAttach);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    harness.enqueue(
      "thread/read",
      { thread: { ...thread, turns: [] } },
      { thread: { ...thread, turns: thread.turns.slice(0, 10) } },
    );
    await expect(readConversationHistory(target, attachInput())).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "codex_history_invalid",
    });
  });

  it("retains an older generated-image artifact reference without exposing native image data through history pagination", async () => {
    const harness = new RpcHarness();
    const outputArtifacts = createInMemoryOutputArtifactPublisher();
    const handle = await attachIdle(
      harness,
      driverWithOutputArtifacts(harness, outputArtifacts),
    );
    const oldestImageTurn = {
      ...nativeTurn(0),
      items: [nativeGeneratedImage()],
    };
    const thread = nativeThread({
      turns: [
        oldestImageTurn,
        ...Array.from({ length: 11 }, (_, index) => nativeTurn(index + 1)),
      ],
    });
    const established = await establish(harness, handle, thread);
    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(10);
    expect(
      Object.values(established.snapshot.itemsById).some(
        ({ semanticKind }) => semanticKind === "image",
      ),
    ).toBe(false);

    const older = await handle.history({
      limit: 10,
      cursor: established.history.previousCursor,
    });
    const olderImage = Object.values(older.itemsById).find(
      ({ semanticKind }) => semanticKind === "image",
    );
    expect(olderImage).toMatchObject({
      semanticKind: "image",
      image: {
        representation: "artifact",
        mimeType: "image/png",
        byteSize: Buffer.from(generatedPngBase64, "base64").byteLength,
      },
    });
    const newestPage = await handle.history({ limit: 12 });
    expect(
      Object.values(newestPage.itemsById).find(
        ({ semanticKind }) => semanticKind === "image",
      ),
    ).toEqual(olderImage);
    const serialized = JSON.stringify({ older, newestPage });
    expect(serialized).not.toContain(generatedPngBase64);
    expect(serialized).not.toContain("/provider/private/generated.png");

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps native context updates without starting main or child accounting when disabled", async () => {
    const open = vi.fn(() => { throw new Error("disabled accounting opened"); });
    const sink: UsageSink = {...NO_USAGE_SINK, open};
    const harness = new RpcHarness();
    const target = driver(harness, connection, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, sink);
    const handle = await attachIdle(harness, target);
    await establish(harness, handle);
    harness.notify("thread/started", {thread: nativeThread({id:"child",source:{subAgent:{thread_spawn:{
      parent_thread_id:"thread-1",depth:1,agent_path:null,agent_nickname:null,agent_role:null,
    }}}})});
    const total = {inputTokens:42,outputTokens:0,totalTokens:42,cachedInputTokens:0,cacheWriteInputTokens:0,reasoningOutputTokens:0};
    for (const threadId of ["thread-1", "child"]) harness.notify("thread/tokenUsage/updated", {
      threadId,turnId:"turn-0",tokenUsage:{total,last:total,modelContextWindow:1000},
    });
    expect(await handle.usage()).toEqual({context:{usedTokens:42,windowTokens:1000,percent:4.2}});
    expect(open).not.toHaveBeenCalled();
    harness.enqueue("thread/unsubscribe", {status:"unsubscribed"});
    await handle.close();
    expect(open).not.toHaveBeenCalled();
  });

  it("continues child accounting after the parent handle closes", async () => {
    const observations = new Map<string, UsageObservation[]>();
    const sink: UsageSink = { enabled: true, findSubagent: () => null, listSubagentRoots: () => ({bindings:[],nextCursor:null}), listSubagents: () => [], open: input => ({ registerTurns: () => undefined,
      capture: entries => { observations.set(input.nativeSession, [...(observations.get(input.nativeSession) ?? []), ...entries]); return true; },
      reconcile: () => true, gap: () => undefined, seal: () => undefined }) };
    const harness = new RpcHarness();
    const target = driver(harness, connection, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, sink);
    const handle = await attachIdle(harness, target);
    await establish(harness, handle);
    harness.notify("thread/started", { thread: nativeThread({ id: "child", source: { subAgent: { thread_spawn: {
      parent_thread_id: "thread-1", depth: 1, agent_path: null, agent_nickname: null, agent_role: null,
    } } } }) });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    harness.notify("thread/tokenUsage/updated", { threadId: "child", turnId: "child-turn", tokenUsage: {
      total: { inputTokens: 42, outputTokens: 0, totalTokens: 42, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
      last: { inputTokens: 42, outputTokens: 0, totalTokens: 42, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 }, modelContextWindow: 1000,
    } });
    expect(observations.get("child")?.[0]?.facts[0]).toMatchObject({ tokens: { input: "42" }, turn: null });
    expect(observations.get("thread-1")).toBeUndefined();
  });

  it("captures native accounting before presentation and registers visible turns", async () => {
    const observations: UsageObservation[] = [];
    const registerTurns = vi.fn();
    const sink: UsageSink = { enabled: true, findSubagent: () => null, listSubagentRoots: () => ({bindings:[],nextCursor:null}), listSubagents: () => [], open: vi.fn(() => ({ registerTurns,
      capture: (entries: readonly UsageObservation[]) => { observations.push(...entries); return true; }, reconcile: () => true, gap: vi.fn(), seal: vi.fn() })) };
    const harness = new RpcHarness();
    const target = driver(harness, connection, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, sink);
    const handle = await attachIdle(harness, target);
    await establish(harness, handle);
    for (const total of [100, 150]) {
      harness.notify("thread/tokenUsage/updated", {
        threadId: "thread-1", turnId: "turn-0", tokenUsage: {
          total: { inputTokens: total, outputTokens: 0, totalTokens: total,
            cachedInputTokens: 5, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
          last: { inputTokens: 20, outputTokens: 0, totalTokens: 20,
            cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
          modelContextWindow: 1000,
        },
      });
    }
    expect(registerTurns).toHaveBeenCalled();
    expect(observations).toHaveLength(2);
    // The resume reply confirmed the effective tuple for this generation.
    expect(observations[1]!.attribution).toEqual({ model: { provider: "openai", model: "gpt-5.6" }, reasoningEffort: "low" });
    expect(observations[1]!.facts).toContainEqual(expect.objectContaining({ kind: "turn_aggregate",
      sessionContribution: "none", tokens: expect.objectContaining({ input: "50" }) }));
    harness.notify("turn/completed", { threadId: "thread-1", turn: nativeTurn(0) });
    harness.notify("turn/started", { threadId: "thread-1", turn: { ...nativeTurn(1), status: "inProgress", completedAt: null } });
    for (const total of [170, 200]) harness.notify("thread/tokenUsage/updated", {
      threadId: "thread-1", turnId: "turn-1", tokenUsage: {
        total: { inputTokens: total, outputTokens: 0, totalTokens: total, cachedInputTokens: 5, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
        last: { inputTokens: 20, outputTokens: 0, totalTokens: 20, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
        modelContextWindow: 1000,
      },
    });
    await vi.waitFor(() => expect(observations).toHaveLength(4));
    expect(observations.slice(2).flatMap(observation => observation.facts.filter(fact => fact.kind === "turn_aggregate").map(fact => fact.tokens.input))).toEqual(["20", "30"]);
    expect(await handle.usage()).toEqual({ context: { usedTokens: 20, windowTokens: 1000, percent: 2 } });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("attributes nothing to usage processed before a changed turn tuple is confirmed", async () => {
    const observations: UsageObservation[] = [];
    const sink: UsageSink = { enabled: true, findSubagent: () => null, listSubagentRoots: () => ({bindings:[],nextCursor:null}), listSubagents: () => [], open: vi.fn(() => ({ registerTurns: vi.fn(),
      capture: (entries: readonly UsageObservation[]) => { observations.push(...entries); return true; }, reconcile: () => true, gap: vi.fn(), seal: vi.fn() })) };
    const harness = new RpcHarness();
    const settings = executionSettingsProvider({ freezeOperationSnapshot: () => ({ settings: executionSettingsTuple({ reasoningEffort: "high" }) }) });
    const target = driver(harness, connection, undefined, undefined, settings, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, sink);
    const handle = await attachIdle(harness, target);
    await establish(harness, handle);
    const usage = (total: number) => ({ threadId: "thread-1", turnId: "turn-1", tokenUsage: {
      total: { inputTokens: total, outputTokens: 0, totalTokens: total, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
      last: { inputTokens: 10, outputTokens: 0, totalTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
      modelContextWindow: 1000 } });
    harness.enqueue("turn/start", async (_params: unknown, current: RpcHarness) => {
      // The new turn reports usage before the start receipt confirms its tuple.
      current.notify("thread/tokenUsage/updated", usage(100));
      await vi.waitFor(() => expect(observations).toHaveLength(1));
      return { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } };
    });
    await handle.submit({ applicationOperationId: "tuple-change", source: { kind: "user" }, mutationId: "tuple-change-mutation",
      reconciliationToken: "tuple-change-token", taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
    harness.notify("thread/tokenUsage/updated", usage(150));
    await vi.waitFor(() => expect(observations).toHaveLength(2));
    expect(observations[0]!.attribution).toEqual({ model: null, reasoningEffort: null });
    expect(observations[1]!.attribution).toEqual({ model: { provider: "openai", model: "gpt-5.6" }, reasoningEffort: "high" });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([false, true])("does not allocate usage across a malformed native checkpoint (wire rejection=%s)", async wireRejected => {
    const observations: UsageObservation[] = [];
    const gap = vi.fn();
    const sink: UsageSink = { enabled: true, findSubagent: () => null, listSubagentRoots: () => ({bindings:[],nextCursor:null}), listSubagents: () => [], open: () => ({ registerTurns: vi.fn(),
      capture: entries => { observations.push(...entries); return true; },
      reconcile: () => true, gap, seal: vi.fn() }) };
    const harness = new RpcHarness();
    const target = driver(harness, connection, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, sink);
    const handle = await attachIdle(harness, target);
    await establish(harness, handle);
    const counts = (inputTokens: number) => ({ inputTokens, totalTokens: inputTokens,
      outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 });
    const notify = (total: number) => harness.notify("thread/tokenUsage/updated", {
      threadId: "thread-1", turnId: "turn-0",
      tokenUsage: { total: counts(total), last: counts(7), modelContextWindow: 1000 },
    });
    notify(100);
    if (wireRejected) harness.notifyUndecodable("thread/tokenUsage/updated", "thread-1");
    else harness.notify("thread/tokenUsage/updated", {
      threadId: "thread-1", turnId: "turn-0", tokenUsage: { total: { inputTokens: "invalid" } },
    });
    notify(150);
    notify(170);
    expect(gap).toHaveBeenCalledWith("invalid_evidence");
    expect(observations.flatMap(observation => observation.facts.filter(fact => fact.kind === "turn_aggregate")
      .map(fact => fact.tokens.input))).toEqual(["20"]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([false, true])("persists the first reply after idle resume replay without reopening (rate-limit replay=%s)", async rateLimitReplay => {
    const database = new Database(":memory:");
    // Minimal application authority plus the actual production usage migrations.
    database.exec(`
      CREATE TABLE application_threads(tenant_id TEXT, owner_principal_id TEXT, id TEXT, backend_instance_id TEXT, environment_id TEXT, workspace_id TEXT, PRIMARY KEY(tenant_id,owner_principal_id,id));
      CREATE TABLE agent_backend_instances(tenant_id TEXT,id TEXT,kind TEXT);
      CREATE TABLE conversation_bindings(tenant_id TEXT,owner_principal_id TEXT,application_thread_id TEXT,backend_instance_id TEXT,execution_environment_id TEXT,backend_conversation_id TEXT,connection_profile_id TEXT,created_at INTEGER);
      CREATE TABLE claude_usage_ledgers(tenant_id TEXT,owner_principal_id TEXT,application_thread_id TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,request_count INTEGER,updated_at INTEGER);
      INSERT INTO application_threads VALUES('tenant-1','principal-1','application-profile-1','codex-1','environment-1','workspace-1');
      INSERT INTO agent_backend_instances VALUES('tenant-1','codex-1','codex_app_server');
      INSERT INTO conversation_bindings VALUES('tenant-1','principal-1','application-profile-1','codex-1','environment-1','thread-1','profile-1',1790035200000);
    `);
    database.exec(durableUsageAccountingMigration.sql);
    database.exec(usageGapSessionScopeMigration.sql);
    database.exec(usageSubagentsMigration.sql);
    database.exec(usageTimelineMigration.sql); database.exec(usageSubagentRecoveryIndexesMigration.sql);
    const usage = new UsageService(database, {enabled: true});
    const harness = new RpcHarness();
    const target = driver(harness, connection, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, usage);
    const handle = await attachIdle(harness, target);
    const counts = (input: number, output: number) => ({ inputTokens: input, outputTokens: output,
      totalTokens: input + output, cachedInputTokens: 5, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 });
    const notify = (turnId: string, input: number, output: number) => harness.notify("thread/tokenUsage/updated", {
      threadId: "thread-1", turnId, tokenUsage: { total: counts(input, output), last: counts(20, 3), modelContextWindow: 1000 },
    });
    try {
      // The pinned app-server replies to resume, then replays restored counters.
      // The transport delivers replay BEFORE the awaiting resume continuation.
      harness.after("thread/resume", () => notify("turn-0", 100, 10));
      const established = await establish(harness, handle);
      const projector = new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId });
      projector.replace(established.snapshot, established.handleSequence);
      established.subscribeFromNext(event => {
        const projected = projector.apply(event);
        if (projected.kind === "events") for (const changed of projected.events) {
          if (changed.type === "turn_upsert") usage.registerVisibleTurns(scope, binding().applicationThreadId, [changed.turn]);
        }
      });
      harness.notify("turn/started", { threadId: "thread-1", turn: { ...nativeTurn(1), status: "inProgress", completedAt: null } });
      if (rateLimitReplay) notify("turn-1", 100, 10); // Rate-limit update repeats the old call under the new turn ID.
      notify("turn-1", 120, 13);
      notify("turn-1", 120, 13); // Repeated notifications must not double charge.
      harness.notify("turn/completed", { threadId: "thread-1", turn: nativeTurn(1) });
      await vi.waitFor(() => expect(database.prepare("SELECT count(*) AS n FROM usage_observations").get()).toEqual({ n: rateLimitReplay ? 4 : 3 }));
      const turnId = applicationTurnIdForBackendTurn({ backendInstanceId: instance.id,
        sourceApplicationThreadId: binding().applicationThreadId, backendTurnId: codexBackendTurnId("thread-1", "turn-1") });
      const report = usage.read(scope, binding().applicationThreadId, turnId);
      expect(usage.availability(scope, binding().applicationThreadId, [turnId]).turns).toEqual([{ turnId, available: true }]);
      expect(report.summary.metrics.input.value).toBe("20");
      expect(report.summary.metrics.output.value).toBe("3");
      expect(report.summary.reasons).not.toContain("unknown_baseline");
      expect(report).toMatchObject({state: "complete", measurementScope: "main_loop"});
      expect(report.summary.metrics.input.quality).toBe("complete");
      expect(usage.read(scope, binding().applicationThreadId).summary.metrics.input.value).toBe("120");
      expect(usage.read(scope, binding().applicationThreadId).summary.reasons).not.toContain("capture_failed");
    } finally {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
      database.close();
    }
  });

  it("keeps warm paginated resume without native replay unallocated rather than charging earlier turns", async () => {
    const observations: UsageObservation[] = [];
    const sink: UsageSink = { enabled: true, findSubagent: () => null, listSubagentRoots: () => ({bindings:[],nextCursor:null}), listSubagents: () => [], open: () => ({ registerTurns: () => undefined,
      capture: entries => { observations.push(...entries); return true; }, reconcile: () => true,
      gap: () => undefined, seal: () => undefined }) };
    const harness = new RpcHarness();
    const handle = await attachIdle(harness, driver(harness, connection, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, sink));
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(0)] }));
    harness.enqueue("thread/items/list", paginatedItems(0));
    try {
      await handle.establishProjection({ signal: new AbortController().signal });
      expect(harness.calls.find(call => call.method === "thread/resume")?.params).toMatchObject({ excludeTurns: true });
      // Pinned warm metadata-only resume skips token replay even with initialTurnsPage.
      harness.notify("turn/started", { threadId: "thread-1", turn: { ...nativeTurn(1), status: "inProgress", completedAt: null } });
      const counts = { inputTokens: 120, outputTokens: 13, totalTokens: 133,
        cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 };
      harness.notify("thread/tokenUsage/updated", { threadId: "thread-1", turnId: "turn-1",
        tokenUsage: { total: counts, last: counts, modelContextWindow: 1000 } });
      harness.notify("turn/completed", { threadId: "thread-1", turn: nativeTurn(1) });
      await vi.waitFor(() => expect(observations).toHaveLength(1));
      expect(observations[0]!.facts[0]!.tokens.input).toBe("120");
      expect(observations.flatMap(observation => observation.facts).filter(fact => fact.turn !== null)).toEqual([]);
    } finally {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("retains token usage replayed immediately after the resume response", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    harness.after("thread/resume", () => {
      harness.notify("thread/tokenUsage/updated", {
        threadId: "thread-1",
        turnId: "turn-0",
        tokenUsage: {
          total: {
            totalTokens: 30,
            inputTokens: 20,
            cachedInputTokens: 5,
            cacheWriteInputTokens: 2,
            outputTokens: 10,
            reasoningOutputTokens: 3,
          },
          last: {
            totalTokens: 12,
            inputTokens: 8,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 4,
            reasoningOutputTokens: 1,
          },
          modelContextWindow: 100,
        },
      });
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);
    const expectedUsage = {
      context: { usedTokens: 12, windowTokens: 100, percent: 12 },
    };
    expect((await handle.readCurrent()).usage).toMatchObject(expectedUsage);
    expect(await handle.usage()).toMatchObject(expectedUsage);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("publishes MCP startup failures as bounded notices without exposing provider errors", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const snapshot = await handle.readCurrent();
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));

    harness.notify("mcpServer/startupStatus/updated", {
      threadId: "thread-1", name: "node_repl", status: "failed",
      error: "Cannot start C:\\private\\bridge.exe with token=private-secret",
      failureReason: null,
    });

    expect(events).toEqual([{
      type: "notice",
      notice: {
        id: expect.stringMatching(/^codex-mcp-startup:1:/u), tone: "warning",
        message: { text: 'MCP server "node_repl" failed to start. Its tools are unavailable. Check the MCP configuration on the execution host.' },
        createdAt: "2026-07-31T00:00:00.000Z",
      },
    }]);
    expect(JSON.stringify(events)).not.toContain("private");
    expect(await handle.readCurrent()).toEqual(snapshot);
    expect(harness.retirements).toEqual([]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("ignores unrelated, stale, malformed, and successful MCP startup advisories", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const snapshot = await handle.readCurrent();
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const params = { threadId: "thread-1", name: "node_repl", status: "failed", error: null, failureReason: null };
    for (const status of ["starting", "ready", "cancelled"]) {
      harness.notify("mcpServer/startupStatus/updated", { ...params, status });
    }
    for (const threadId of ["unrelated-thread", null]) {
      harness.notify("mcpServer/startupStatus/updated", { ...params, threadId });
    }
    for (const environmentId of ["", "x".repeat(513), 1]) {
      harness.notify("mcpServer/startupStatus/updated", { ...params, environmentId });
    }
    harness.notify("mcpServer/startupStatus/updated", { threadId: "thread-1" });
    harness.notify("mcpServer/startupStatus/updated", params, ++harness.sequence, false);
    harness.notifyUndecodable("mcpServer/startupStatus/updated", "thread-1");
    harness.facade.forwardNotification(1, {
      kind: "decoded_notification", generation: 0, sequence: ++harness.sequence,
      method: "mcpServer/startupStatus/updated",
      params: decodeCodexServerNotificationParams("mcpServer/startupStatus/updated", params),
    });
    expect(events).toEqual([]);
    expect(await handle.readCurrent()).toEqual(snapshot);
    expect(harness.retirements).toEqual([]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("uses a generic MCP startup warning when the configured server name cannot be displayed safely", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const snapshot = await handle.readCurrent();
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const names = ["node repl", "_private", "", "x".repeat(129), "C:\\private\\secret", "node\nrepl"];
    for (const name of names) {
      harness.notify("mcpServer/startupStatus/updated", {
        threadId: "thread-1", name, status: "failed", error: "private-error", failureReason: null,
      });
    }
    expect(events).toHaveLength(names.length);
    for (const event of events) {
      expect(event).toMatchObject({
        type: "notice",
        notice: {
          tone: "warning",
          message: { text: "A configured MCP server failed to start. Its tools are unavailable. Check the MCP configuration on the execution host." },
        },
      });
    }
    expect(JSON.stringify(events)).not.toContain("private");
    expect(await handle.readCurrent()).toEqual(snapshot);
    expect(harness.retirements).toEqual([]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("retains bounded MCP startup failure notices through resume without retrying history", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.after("thread/resume", () => {
      for (let index = 0; index < 40; index += 1) {
        harness.notify("mcpServer/startupStatus/updated", {
          threadId: "thread-1", name: `server_${index}`, status: "failed", error: null, failureReason: null,
        });
      }
      harness.notify("mcpServer/startupStatus/updated", {
        threadId: "thread-1", name: "server_0", status: "ready", error: null, failureReason: null,
      });
      harness.notify("mcpServer/startupStatus/updated", {
        threadId: "thread-1", name: "server_1", status: "failed", error: "private-secret", failureReason: null,
      });
    });
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    expect(events).toEqual([]);
    established.subscribeFromNext(({ event }) => events.push(event));
    expect(events).toHaveLength(31);
    expect(events.every(({ type }) => type === "notice")).toBe(true);
    const messages = events.flatMap((event) => event.type === "notice" ? [event.notice.message.text] : []);
    expect(messages.some((message) => message.includes('"server_0"'))).toBe(false);
    expect(messages.some((message) => message.includes('"server_32"'))).toBe(false);
    expect(JSON.stringify(events)).not.toContain("private-secret");
    expect(harness.calls.filter(({ method }) => method === "thread/resume")).toHaveLength(1);
    expect(harness.retirements).toEqual([]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("tracks same-named MCP startup failures by registration scope during resume", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.after("thread/resume", () => {
      const params = { threadId: "thread-1", name: "node_repl", status: "failed", error: null, failureReason: null };
      for (const environmentId of [null, "private-scope-1", "private-scope-2", "private-scope-3"]) {
        harness.notify("mcpServer/startupStatus/updated", { ...params, environmentId });
      }
      for (const environmentId of [null, "private-scope-1"]) {
        harness.notify("mcpServer/startupStatus/updated", { ...params, environmentId, status: "ready" });
      }
    });
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    expect(events).toHaveLength(2);
    expect(events.every(event => event.type === "notice" && event.notice.message.text.includes('"node_repl"'))).toBe(true);
    expect(JSON.stringify(events)).not.toContain("private-scope");
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("discards pending MCP startup failure notices when the daemon generation changes", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.after("thread/resume", () => {
      harness.notify("mcpServer/startupStatus/updated", {
        threadId: "thread-1", name: "node_repl", status: "failed", error: null, failureReason: null,
      });
    });
    const established = await establish(harness, handle);
    harness.lifecycle("ready", 2);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    expect(events.filter(({ type }) => type === "notice")).toEqual([]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("publishes thread warnings as notices without invalidating the projection", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));

    harness.notify("warning", {
      threadId: "thread-1",
      message: "Code mode is unavailable.",
    });

    expect(events).toEqual([
      {
        type: "notice",
        notice: {
          id: expect.stringMatching(/^codex-warning:1:/u),
          tone: "warning",
          message: { text: "Code mode is unavailable." },
          createdAt: "2026-07-31T00:00:00.000Z",
        },
      },
    ]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("routes authentication recovery to one thread as provider-private transient notices", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const threadA = nativeThread({ id: "thread-a", sessionId: "session-a" });
    const threadB = nativeThread({ id: "thread-b", sessionId: "session-b" });
    const handleA = (await target.attach(
      attachInput(connection, threadA.id),
    )) as CodexConversationHandle;
    const handleB = (await target.attach(
      attachInput(connection, threadB.id),
    )) as CodexConversationHandle;
    const establishedA = await establish(harness, handleA, threadA);
    const establishedB = await establish(harness, handleB, threadB);
    const snapshotBeforeRecovery = await handleA.readCurrent();
    const eventsA: BackendConversationEvent[] = [];
    const eventsB: BackendConversationEvent[] = [];
    establishedA.subscribeFromNext(({ event }) => eventsA.push(event));
    establishedB.subscribeFromNext(({ event }) => eventsB.push(event));

    harness.notify("modelProvider/authRecoveryStarted", {
      threadId: threadA.id,
      turnId: "turn-private",
      provider: "private-provider-id",
      message: "private provider recovery detail",
    });
    harness.notify("modelProvider/authRecoveryCompleted", {
      threadId: threadA.id,
      turnId: "turn-private",
      provider: "private-provider-id",
      message: "private provider recovery completion detail",
    });

    expect(eventsA).toEqual([
      {
        type: "notice",
        notice: {
          id: expect.stringMatching(/^codex-auth-recovery:1:/u),
          tone: "warning",
          message: {
            text: "Codex is recovering model provider authentication.",
          },
          createdAt: "2026-07-31T00:00:00.000Z",
        },
      },
      {
        type: "notice",
        notice: {
          id: expect.stringMatching(/^codex-auth-recovery:1:/u),
          tone: "success",
          message: {
            text: "Codex recovered model provider authentication.",
          },
          createdAt: "2026-07-31T00:00:00.000Z",
        },
      },
    ]);
    expect(eventsB).toEqual([]);
    const serializedEvents = JSON.stringify(eventsA);
    expect(serializedEvents).not.toContain("private-provider-id");
    expect(serializedEvents).not.toContain("turn-private");
    expect(serializedEvents).not.toContain("private provider recovery detail");
    expect(serializedEvents).not.toContain(
      "private provider recovery completion detail",
    );
    expect(await handleA.readCurrent()).toEqual(snapshotBeforeRecovery);
    expect(harness.facade.lifecycleSnapshot()).toEqual({
      state: "ready",
      generation: 1,
    });
    expect(harness.retirements).toEqual([]);

    harness.enqueue(
      "thread/unsubscribe",
      { status: "unsubscribed" },
      { status: "unsubscribed" },
    );
    await handleA.close();
    await handleB.close();
  });

  const conversationAdvisoryFixtures = [
    { method: "turn/moderationMetadata", metadata: { turnId: "turn-1", metadata: { classification: ["reviewed"] } } },
    { method: "model/verification", metadata: { turnId: "turn-1", verifications: ["trustedAccessForCyber"] } },
    { method: "model/safetyBuffering/updated", metadata: {
      turnId: "turn-1", model: "gpt-5.6", useCases: ["coding"], reasons: ["buffering"], showBufferingUi: true, fasterModel: null,
    } },
    { method: "thread/prediction/updated", metadata: { sourceTurnId: "turn-1", result: { type: "completed", text: "Predicted next input" } } },
    { method: "thread/readState/changed", metadata: { readState: { firstUnread: { type: "turn", turnId: "turn-2" }, revision: "receipt-1" } } },
    { method: "thread/section/changed", metadata: { sectionId: "native-section" } },
  ] as const;

  it("covers every generated informational disposition with an advisory behavior regression", () => {
    const informationalMethods = Object.entries(codexServerNotificationRegistry)
      .filter(([, entry]) => entry.use === "ignored_informational")
      .map(([method]) => method)
      .sort();
    expect(conversationAdvisoryFixtures.map(({ method }) => method).sort()).toEqual(informationalMethods);
  });

  it.each(["final_answer", "commentary", "partial_answer", null] as const)(
    "qualifies only an explicit initial commentary or final-answer phase for early observation (%s)", async phase => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      const established = await establish(harness, handle);
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      const active = { ...nativeTurn(2), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null };
      const message = { type: "agentMessage", moderation: null, id: "voice-answer", text: "", phase,
        memoryCitation: null, delivery: null, questions: null };
      harness.notify("turn/started", { threadId: "thread-1", turn: active });
      harness.notify("item/started", { threadId: "thread-1", turnId: active.id, item: message, startedAtMs: 1_700_000_003_000 });
      harness.notify("item/agentMessage/delta", { threadId: "thread-1", turnId: active.id, itemId: message.id, delta: "One sentence." });
      harness.notify("item/completed", { threadId: "thread-1", turnId: active.id,
        item: { ...message, phase: phase ?? "final_answer", text: "One sentence." }, completedAtMs: 1_700_000_004_000 });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "item_completed" })));
      const marked = events.filter(event => event.type === "item_started" && event.liveSpeechStart);
      const expected = phase === "final_answer" ? "final" : phase === "commentary" ? "provisional" : undefined;
      expect(marked).toHaveLength(expected ? 1 : 0);
      if (expected) expect(marked[0]).toMatchObject({ liveSpeechStart: expected, item: { responsePhase: expected, markdown: { text: "" } } });
      expect((await handle.backendCapabilities()).liveSpeechStarts).toEqual({ final: true, provisional: true });
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it.each(conversationAdvisoryFixtures)("keeps repeated $method advisory without history reads or old completion replay", async ({ method, metadata }) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle, nativeThread({ turns: [nativeTurn(1)] }));
    const before = await handle.readCurrent();
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const readsBefore = harness.calls.length;

    for (let index = 0; index < 100; index += 1) {
      harness.notify(method, { threadId: "thread-1", ...metadata });
    }
    expect(await handle.readCurrent()).toEqual(before);
    expect(harness.calls).toHaveLength(readsBefore);
    expect(events).toEqual([]);

    const active = { ...nativeTurn(2), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null };
    const assistant = {
      type: "agentMessage", moderation: null, id: "advisory-assistant", text: "", phase: "final_answer",
      memoryCitation: null, delivery: null, questions: null,
    };
    harness.notify("turn/started", { threadId: "thread-1", turn: active });
    harness.notify("item/started", { threadId: "thread-1", turnId: active.id, item: assistant, startedAtMs: 1_700_000_003_000 });
    harness.notify("item/agentMessage/delta", { threadId: "thread-1", turnId: active.id, itemId: assistant.id, delta: "Still streaming" });
    await vi.waitFor(async () => {
      expect(Object.values((await handle.readCurrent()).snapshot.itemsById)).toContainEqual(
        expect.objectContaining({ semanticKind: "assistant_message", markdown: { text: "Still streaming" } }),
      );
    });
    harness.notify("item/completed", {
      threadId: "thread-1", turnId: active.id, item: { ...assistant, text: "Still streaming" }, completedAtMs: 1_700_000_004_000,
    });
    // Codex publishes read receipts before turn/completed; they must not delay
    // completion, imply a terminal turn or invalidate canonical history.
    harness.notify(method, { threadId: "thread-1", ...metadata });
    harness.notify("turn/completed", { threadId: "thread-1", turn: {
      ...active, status: "completed", completedAt: 1_700_000_004, itemsView: "summary",
    } });
    expect(events.filter(({ type }) => type === "resnapshot_required")).toEqual([]);
    expect(events.filter(({ type }) => type === "turn_completed")).toEqual([
      expect.objectContaining({ turn: expect.objectContaining({ backendTurnId: codexBackendTurnId("thread-1", "turn-2") }) }),
    ]);
    expect(harness.calls).toHaveLength(readsBefore);
    expect(harness.facade.lifecycleSnapshot()).toEqual({ state: "ready", generation: 1 });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("isolates foreign-thread moderation metadata, including malformed routed metadata", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const before = await handle.readCurrent();
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const readsBefore = harness.calls.length;
    harness.notify("turn/moderationMetadata", { threadId: "foreign-thread", turnId: "foreign-turn", metadata: null });
    harness.notifyUndecodable("turn/moderationMetadata", "foreign-thread");
    expect(await handle.readCurrent()).toEqual(before);
    expect(harness.calls).toHaveLength(readsBefore);
    expect(events).toEqual([]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(conversationAdvisoryFixtures)("does not queue $method behind an asynchronous paginated completion", async ({ method, metadata }) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(1)] }));
    harness.enqueue("thread/items/list", paginatedItems(1));
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.enqueue("thread/turns/list", {
      data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "completion-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(1));
    harness.notify(method, { threadId: "thread-1", ...metadata });
    harness.notify("turn/completed", { threadId: "thread-1", turn: { ...nativeTurn(1), items: [], itemsView: "summary" } });
    for (let index = 0; index < 1_100; index += 1) {
      harness.notify(method, { threadId: "thread-1", ...metadata });
    }
    await vi.waitFor(() => expect(events).toContainEqual({ type: "run_state_changed", state: "idle" }));
    expect(events.filter(({ type }) => type === "resnapshot_required" || type === "turn_completed")).toEqual([]);
    expect(harness.calls.filter(({ method }) => method === "thread/turns/list")).toHaveLength(1);
    expect(harness.calls.filter(({ method }) => method === "thread/resume")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    { method: "turn/moderationMetadata", label: "missing metadata", params: { threadId: "thread-1", turnId: "turn-1" }, attest: true },
    { method: "turn/moderationMetadata", label: "invalid turn identity", params: { threadId: "thread-1", turnId: "", metadata: null }, attest: true },
    { method: "turn/moderationMetadata", label: "unattested envelope", params: { threadId: "thread-1", turnId: "turn-1", metadata: null }, attest: false },
    { method: "model/verification", label: "unknown verification", params: { threadId: "thread-1", turnId: "turn-1", verifications: ["unknown"] }, attest: true },
    { method: "model/safetyBuffering/updated", label: "missing buffering state", params: { threadId: "thread-1", turnId: "turn-1" }, attest: true },
    { method: "thread/prediction/updated", label: "invalid source turn identity", params: { threadId: "thread-1", sourceTurnId: "", result: { type: "failed" } }, attest: true },
    { method: "thread/readState/changed", label: "invalid unread turn identity", params: { threadId: "thread-1", readState: { firstUnread: { type: "turn", turnId: "" }, revision: "receipt-1" } }, attest: true },
    { method: "thread/readState/changed", label: "unexpected receipt field", params: { threadId: "thread-1", readState: { firstUnread: null, revision: "receipt-1", unexpected: true } }, attest: true },
    { method: "thread/section/changed", label: "empty section identity", params: { threadId: "thread-1", sectionId: "" }, attest: true },
    { method: "thread/section/changed", label: "oversized section identity", params: { threadId: "thread-1", sectionId: "x".repeat(513) }, attest: true },
    { method: "thread/section/changed", label: "missing section identity", params: { threadId: "thread-1" }, attest: true },
  ] as const)("requires recovery for $method with $label", async ({ method, params, attest }) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.notify(method, params, ++harness.sequence, attest);
    expect(events).toEqual([{ type: "resnapshot_required", reason: "contradictory_state" }]);
    expect(harness.retirements).toEqual([]);
    await establish(harness, handle);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["legacy", "paginated"] as const)("does not destabilize %s history establishment with moderation metadata", async (historyMode) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const notify = () => {
      for (let index = 0; index < 1_100; index += 1) {
        harness.notify("turn/moderationMetadata", { threadId: "thread-1", turnId: "turn-1", metadata: { index } });
      }
    };
    let established;
    if (historyMode === "legacy") {
      harness.after("thread/resume", notify);
      established = await establish(harness, handle, nativeThread({ turns: [nativeTurn(1)] }));
    } else {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(1)] }));
      harness.enqueue("thread/items/list", () => { notify(); return paginatedItems(1); });
      established = await handle.establishProjection({ signal: new AbortController().signal });
    }
    expect(established.snapshot.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-1")]);
    expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(1);
    expect(harness.calls.filter(({ method }) => method === "thread/resume")).toHaveLength(1);
    expect(harness.calls.filter(({ method }) => method === "thread/items/list")).toHaveLength(historyMode === "paginated" ? 1 : 0);
    expect(harness.retirements).toEqual([]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    { method: "model/rerouted", params: { fromModel: "gpt-5.6", toModel: "gpt-5.6-other", reason: "highRiskCyberActivity" } },
    { method: "thread/compacted", params: {} },
  ] as const)("retains genuine recovery for $method after moderation metadata", async ({ method, params }) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.notify("turn/moderationMetadata", { threadId: "thread-1", turnId: "turn-1", metadata: null });
    harness.notify(method, { threadId: "thread-1", turnId: "turn-1", ...params });
    expect(events).toEqual([{ type: "resnapshot_required", reason: "sequence_gap" }]);
    const recovered = await establish(harness, handle, nativeThread({ turns: [nativeTurn(1)] }));
    const recoveredEvents: BackendConversationEvent[] = [];
    recovered.subscribeFromNext(({ event }) => recoveredEvents.push(event));
    harness.notify("turn/moderationMetadata", { threadId: "thread-1", turnId: "turn-1", metadata: {} });
    expect(recoveredEvents).toEqual([]);
    expect(harness.calls.filter(({ method }) => method === "thread/resume")).toHaveLength(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("preserves generation recovery after moderation metadata", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.notify("turn/moderationMetadata", { threadId: "thread-1", turnId: "turn-1", metadata: null });
    harness.lifecycle("unavailable", 1);
    harness.lifecycle("ready", 2);
    expect(events).toContainEqual({ type: "resnapshot_required", reason: "sequence_gap" });
    await establish(harness, handle);
    expect(harness.calls.filter(({ method }) => method === "thread/resume")).toHaveLength(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["turn/started", "turn/moderationMetadata"] as const)("recovers only the matching thread from an attributable undecodable %s notification", async (method) => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const threadA = nativeThread({ id: "thread-a", sessionId: "session-a" });
    const threadB = nativeThread({ id: "thread-b", sessionId: "session-b" });

    const handleA = (await target.attach(
      attachInput(connection, threadA.id),
    )) as CodexConversationHandle;
    const handleB = (await target.attach(
      attachInput(connection, threadB.id),
    )) as CodexConversationHandle;
    const establishedA = await establish(harness, handleA, threadA);
    const establishedB = await establish(harness, handleB, threadB);
    const eventsA: BackendConversationEvent[] = [];
    const eventsB: BackendConversationEvent[] = [];
    establishedA.subscribeFromNext(({ event }) => eventsA.push(event));
    establishedB.subscribeFromNext(({ event }) => eventsB.push(event));

    harness.notifyUndecodable(method, threadA.id);
    expect(eventsA).toEqual([
      { type: "resnapshot_required", reason: "contradictory_state" },
    ]);
    expect(eventsB).toEqual([]);
    expect(harness.facade.lifecycleSnapshot()).toEqual({
      state: "ready",
      generation: 1,
    });
    expect(harness.retirements).toEqual([]);

    harness.notify("warning", {
      threadId: threadB.id,
      message: "Thread B remains connected.",
    });
    expect(eventsA).toHaveLength(1);
    expect(eventsB).toEqual([
      expect.objectContaining({
        type: "notice",
        notice: expect.objectContaining({
          message: { text: "Thread B remains connected." },
        }),
      }),
    ]);

    harness.enqueue(
      "thread/unsubscribe",
      { status: "unsubscribed" },
      { status: "unsubscribed" },
    );
    await handleA.close();
    await handleB.close();
  });

  it("adopts a settings notification that follows resume without retrying stable history", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const settings = executionSettingsProvider({
      observeEffective,
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    harness.after("thread/resume", () => {
      harness.notify("mcpServer/startupStatus/updated", {
        threadId: "thread-1",
      });
      harness.notify("thread/settings/updated", {
        threadId: "thread-1",
        threadSettings: {
          cwd: workspace.canonicalPath,
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
          activePermissionProfile: null,
          model: "gpt-5.6",
          modelProvider: "openai",
          serviceTier: "default",
          effort: "high",
          summary: null,
          collaborationMode: {
            mode: "default",
            settings: {
              model: "gpt-5.6",
              reasoning_effort: "high",
              developer_instructions: null,
            },
          },
          multiAgentMode: "explicitRequestOnly",
          personality: null,
        },
      });
      harness.notify(
        "thread/goal/cleared",
        decodeCodexServerNotificationParams("thread/goal/cleared", {
          threadId: "thread-1",
        }),
      );
    });

    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);
    expect(observeEffective).toHaveBeenLastCalledWith(
      scope,
      expect.objectContaining({
        confirmationGeneration: 1,
        initializeDesired: {
          model: "gpt-5.6",
          reasoningEffort: "high",
          serviceTier: "standard",
          sandboxMode: "danger-full-access",
          networkAccess: "enabled",
          approvalPolicy: "never",
          approvalReviewer: "user",
        },
        settings: expect.objectContaining({
          model: "gpt-5.6",
          reasoningEffort: "high",
          serviceTier: "standard",
          serviceTierClassification: "recognized",
          sandboxMode: "danger-full-access",
          policyObservation: "complete",
        }),
      }),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    {
      sandboxMode: "danger-full-access" as const,
      networkAccess: "enabled" as const,
      approvalPolicy: "never" as const,
      approvalReviewer: "user" as const,
      sandbox: { type: "dangerFullAccess" as const },
      config: {},
    },
    {
      sandboxMode: "read-only" as const,
      networkAccess: "disabled" as const,
      approvalPolicy: "untrusted" as const,
      approvalReviewer: "auto_review" as const,
      sandbox: { type: "readOnly" as const, networkAccess: false },
      config: {},
    },
    {
      sandboxMode: "workspace-write" as const,
      networkAccess: "enabled" as const,
      approvalPolicy: "on-request" as const,
      approvalReviewer: "user" as const,
      sandbox: { type: "workspaceWrite" as const, writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      config: {
        "sandbox_workspace_write.network_access": true,
        "sandbox_workspace_write.exclude_tmpdir_env_var": true,
        "sandbox_workspace_write.exclude_slash_tmp": true,
      },
    },
  ])("restores saved $sandboxMode security through a new native subscription and its next turn", async (policy) => {
    const reattachThread = vi.fn(async () => undefined);
    const harness = new RpcHarness({ reattachThread, detachThread: vi.fn(async () => undefined) });
    let desired = executionSettingsTuple({
      sandboxMode: policy.sandboxMode, networkAccess: policy.networkAccess,
      approvalPolicy: policy.approvalPolicy, approvalReviewer: policy.approvalReviewer,
    });
    const assertExecutionPolicyAllowed = vi.fn();
    const settings = executionSettingsProvider({
      desiredSettings: () => desired,
      assertExecutionPolicyAllowed,
      observeEffective: (_scope, observation) => {
        if (observation.initializeDesired) desired = observation.initializeDesired;
      },
      freezeOperationSnapshot: () => ({ settings: desired }),
    });
    const handle = await attachIdle(harness, driver(harness, connection,
      new CodexConversationOwnershipRegistry(), { type: "catalog" }, settings));
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", {
      ...resumeResult(), approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalReviewer, sandbox: policy.sandbox,
    });
    await handle.establishProjection({ signal: new AbortController().signal });
    expect(reattachThread).toHaveBeenCalledOnce();
    expect(assertExecutionPolicyAllowed).toHaveBeenCalledWith(desired);
    const resume = harness.calls.find(({ method }) => method === "thread/resume")?.params;
    expect(resume).toMatchObject({
      threadId: "thread-1", sandbox: policy.sandboxMode,
      approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalReviewer,
    });
    if (Object.keys(policy.config).length) expect(resume).toMatchObject({ config: policy.config });
    harness.enqueue("turn/start", { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } });
    await handle.submit({ applicationOperationId: "restored-submit", source: { kind: "user" },
      mutationId: "restored-mutation", reconciliationToken: "restored-token", taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
    expect(harness.calls.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalReviewer,
      sandboxPolicy: policy.sandbox,
    });
    await handle.close();
  });

  it.each(["legacy", "paginated"] as const)("restores the saved model and effort on cold %s resume before and after restarting Sedes", async (historyMode) => {
    const saved = executionSettingsTuple({ model: "gpt-6.1-sol", reasoningEffort: "high" });
    const persisted = executionSettingsPersistenceFixture(saved);
    vi.spyOn(persisted.adapter, "freezeOperationSnapshot").mockImplementation((snapshotScope, input) => {
      const record = persisted.repository.find(snapshotScope, input.applicationThreadId);
      if (!record?.desired) throw new Error("expected_saved_execution_settings");
      return {
        tenantId: snapshotScope.tenantId,
        ownerPrincipalId: snapshotScope.principalId,
        applicationThreadId: input.applicationThreadId,
        applicationOperationId: input.applicationOperationId,
        settingsRevision: record.revision,
        settings: record.desired,
        createdAt: input.now,
      };
    });
    try {
      for (let restart = 0; restart < 2; restart++) {
        const harness = new RpcHarness();
        harness.defaultModelOverrides = { id: saved.model, model: saved.model };
        const handle = await attachIdle(harness, driver(harness, connection,
          new CodexConversationOwnershipRegistry(), { type: "catalog" }, persisted.adapter));
        const thread = historyMode === "legacy" ? nativeThread() : paginatedThread();
        harness.enqueue("thread/read", { thread });
        harness.enqueue("thread/resume", (params: { model?: string; config?: { model_reasoning_effort?: string } }) => ({
          ...(historyMode === "legacy" ? resumeResult(thread) : paginatedResumeResult({ shells: [] })),
          // Model the upstream reconstruction from stale local configuration
          // when Sedes fails to supply its durable selection at session start.
          model: params.model ?? "old-local-model",
          reasoningEffort: params.config?.model_reasoning_effort ?? "none",
        }));
        await handle.establishProjection({ signal: new AbortController().signal });
        expect(persisted.adapter.desiredSettings(scope, "application-profile-1")).toEqual(saved);
        harness.enqueue("turn/start", { turn: { ...nativeTurn(restart + 1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } });
        await handle.submit({ applicationOperationId: `saved-effort-${restart}`, source: { kind: "user" },
          mutationId: `saved-effort-${restart}`, reconciliationToken: `saved-effort-${restart}`,
          taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
        expect(harness.calls.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
          model: saved.model, config: { model_reasoning_effort: saved.reasoningEffort },
        });
        expect(harness.calls.find(({ method }) => method === "turn/start")?.params).toMatchObject({
          model: saved.model, effort: saved.reasoningEffort,
        });
        harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
        await handle.close();
      }
    } finally {
      persisted.database.close();
    }
  });

  it.each(["disjoint", "overlapping"] as const)("uses the saved provider catalog for %s model IDs after the daemon default changes", async ids => {
    const harness = new RpcHarness();
    const savedModel = ids === "disjoint" ? "provider-a-model" : "shared-model";
    const defaultModel = ids === "disjoint" ? "provider-b-model" : savedModel;
    const saved = executionSettingsTuple({ model: savedModel, reasoningEffort: "high", serviceTier: "fast" });
    const resolveUnavailableServiceTier = vi.fn(() => saved);
    const observeEffective = vi.fn();
    const settings = executionSettingsProvider({ desiredSettings: () => saved,
      freezeOperationSnapshot: () => ({ settings: saved }), resolveUnavailableServiceTier, observeEffective });
    harness.defaultModelOverrides = { id: defaultModel, model: defaultModel,
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }], defaultReasoningEffort: "low" };
    const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), { type: "catalog" }, settings);
    // A warm default-provider catalog must not authorize or reject provider A.
    expect((await target.catalog({ scope, workspace })).models[0]?.id).toBe(defaultModel);
    const providerModels = (params: { modelProvider?: string }) => ({
      data: [params.modelProvider === "provider-a" ? nativeModel({ id: savedModel, model: savedModel,
        supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }], defaultReasoningEffort: "high",
        inputModalities: ["text", "image"], serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }] })
        : nativeModel(harness.defaultModelOverrides)], nextCursor: null,
    });
    harness.enqueue("model/list", ...Array.from({ length: 8 }, () => providerModels));
    const thread = nativeThread({ modelProvider: "provider-a" });
    const handle = await attachIdle(harness, target);
    try {
      harness.enqueue("thread/read", { thread });
      harness.enqueue("thread/resume", { ...resumeResult(thread), model: savedModel,
        modelProvider: "provider-a", reasoningEffort: "high", serviceTier: "priority" });
      harness.enqueue("experimentalFeature/list", fastModeFeatures(true));
      await handle.establishProjection({ signal: new AbortController().signal });
      expect((await handle.backendCapabilities()).deliveryModes).toContain("submit");
      expect(resolveUnavailableServiceTier).not.toHaveBeenCalled();
      expect(observeEffective).toHaveBeenLastCalledWith(scope, expect.objectContaining({
        initializeDesired: expect.objectContaining({ model: savedModel, reasoningEffort: "high", serviceTier: "fast" }),
      }));
      harness.enqueue("turn/start", { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } });
      await handle.submit({ applicationOperationId: "provider-specific-submit", source: { kind: "user" },
        mutationId: "provider-specific-submit", reconciliationToken: "provider-specific-submit",
        taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
      expect(harness.calls.find(({ method }) => method === "turn/start")?.params).toMatchObject({
        model: savedModel, effort: "high", serviceTier: "priority",
      });
      const selectedCatalogCalls = harness.calls.filter(({ method }) => method === "model/list").slice(1);
      expect(selectedCatalogCalls.length).toBeGreaterThan(2);
      expect(selectedCatalogCalls.every(({ params }) => (params as { modelProvider?: string }).modelProvider === "provider-a")).toBe(true);
    } finally {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("rejects a saved-provider effort even when the default provider offers the same model ID", async () => {
    const harness = new RpcHarness();
    const saved = executionSettingsTuple({ model: "shared-model", reasoningEffort: "high" });
    harness.defaultModelOverrides = { id: saved.model, model: saved.model };
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(),
      { type: "catalog" }, executionSettingsProvider({ desiredSettings: () => saved })));
    const metadata = nativeThread({ modelProvider: "provider-a", turns: [] });
    harness.enqueue("thread/read", { thread: metadata }, { thread: metadata }, { thread: nativeThread({ modelProvider: "provider-a" }) });
    const catalog = (params: { modelProvider?: string }) => ({ data: [nativeModel({ id: saved.model, model: saved.model,
      ...(params.modelProvider === "provider-a" ? {
        supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }], defaultReasoningEffort: "low",
      } : {}) })], nextCursor: null });
    harness.enqueue("model/list", catalog, catalog);
    try {
      await handle.establishProjection({ signal: new AbortController().signal });
      expect((await handle.backendCapabilities()).deliveryModes).toEqual([]);
      expect(harness.calls.some(({ method }) => method === "thread/resume" || method === "turn/start")).toBe(false);
      expect(harness.calls.filter(({ method }) => method === "model/list")).toEqual([
        expect.objectContaining({ params: expect.objectContaining({ modelProvider: "provider-a" }) }),
      ]);
    } finally { await handle.close(); }
  });

  it.each(["unresolved", "stale"] as const)("denies the managed-TUI catalog callback with %s provider evidence", async state => {
    const harness = new RpcHarness();
    const speeds = new CodexFastModeSessionRegistry();
    const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), { type: "catalog" },
      executionSettingsProvider(), undefined, undefined, unavailableCodexAgentToolCliEnvironmentProvider, speeds);
    const handle = await attachIdle(harness, target);
    if (state === "stale") { await establish(harness, handle); harness.lifecycle("ready", 2); }
    const before = harness.calls.length;
    try {
      await expect(speeds.controller(scope, "application-profile-1")!.input.validateSelection(executionSettingsTuple()))
        .rejects.toMatchObject({ backendCode: "codex_thread_model_provider_unresolved", retryable: true, crossedSubmissionBoundary: false });
      expect(harness.calls.slice(before)).toEqual([]);
    } finally { await handle.close(); }
  });

  it("does not cross submission when provider evidence becomes stale during snapshot capture", async () => {
    const harness = new RpcHarness();
    const settings = executionSettingsProvider({ freezeOperationSnapshot: () => {
      harness.lifecycle("ready", 2);
      return { settings: executionSettingsTuple() };
    } });
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(), { type: "catalog" }, settings));
    await establish(harness, handle);
    const before = harness.calls.length;
    try {
      await expect(handle.submit({ applicationOperationId: "stale-provider-submit", source: { kind: "user" },
        mutationId: "stale-provider-submit", reconciliationToken: "stale-provider-submit",
        taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" }))
        .rejects.toMatchObject({ backendCode: "codex_thread_model_provider_unresolved", retryable: true, crossedSubmissionBoundary: false });
      expect(harness.calls.slice(before)).toEqual([]);
    } finally { await handle.close(); }
  });

  it("keeps revoked saved effort out of native resume and wakes after a durable model-policy repair", async () => {
    const persisted = executionSettingsPersistenceFixture(executionSettingsTuple({ reasoningEffort: "high" }));
    vi.spyOn(persisted.adapter, "freezeOperationSnapshot").mockImplementation((snapshotScope, input) => {
      const record = persisted.repository.find(snapshotScope, input.applicationThreadId);
      if (!record?.desired) throw new Error("expected_saved_execution_settings");
      return {
        tenantId: snapshotScope.tenantId,
        ownerPrincipalId: snapshotScope.principalId,
        applicationThreadId: input.applicationThreadId,
        applicationOperationId: input.applicationOperationId,
        settingsRevision: record.revision,
        settings: record.desired,
        createdAt: input.now,
      };
    });
    const harness = new RpcHarness();
    const modelPolicy: BackendModelPolicy = { type: "allowlist", allowed: [{ modelIds: ["gpt-5.6"], reasoningEfforts: ["low"] }] };
    const handle = await attachIdle(harness, driver(harness, connection,
      new CodexConversationOwnershipRegistry(), modelPolicy, persisted.adapter));
    const events: BackendConversationEvent[] = [];
    handle.subscribe(event => events.push(event));
    try {
      const metadata = nativeThread({ turns: [] });
      harness.enqueue("thread/read", { thread: metadata }, { thread: metadata }, { thread: nativeThread() });
      await handle.establishProjection({ signal: new AbortController().signal });
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      expect(persisted.adapter.desiredSettings(scope, "application-profile-1")?.reasoningEffort).toBe("high");
      const submission = { applicationOperationId: "repaired-effort", source: { kind: "user" as const },
        mutationId: "repaired-effort", reconciliationToken: "repaired-effort", taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" };
      await expect(handle.submit(submission)).rejects.toMatchObject({ backendCode: "model_policy_rejected" });
      const current = persisted.repository.find(scope, "application-profile-1")!;
      persisted.repository.updateDesired(scope, "application-profile-1", {
        expectedRevision: current.revision, desired: executionSettingsTuple(), now: 2,
      });
      persisted.adapter.notifyDesiredSettingsChanged(scope, "application-profile-1");
      expect(events).toContainEqual({ type: "resnapshot_required", reason: "contradictory_state" });
      await establish(harness, handle);
      expect(harness.calls.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
        model: "gpt-5.6", config: { model_reasoning_effort: "low" },
      });
      harness.enqueue("turn/start", { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } });
      await handle.submit(submission);
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    } finally {
      persisted.database.close();
    }
  });

  it.each([
    { historyMode: "legacy", rejected: { reasoningEffort: "none" } },
    { historyMode: "paginated", rejected: { reasoningEffort: "none" } },
    { historyMode: "legacy", rejected: { model: "retired-model" } },
    { historyMode: "paginated", rejected: { model: "retired-model" } },
  ] as const)("keeps $historyMode history readable for catalog-rejected $rejected and resumes after repair", async ({ historyMode, rejected }) => {
    const saved = executionSettingsTuple(rejected);
    const persisted = executionSettingsPersistenceFixture(saved);
    vi.spyOn(persisted.adapter, "freezeOperationSnapshot").mockImplementation((snapshotScope, input) => {
      const record = persisted.repository.find(snapshotScope, input.applicationThreadId);
      if (!record?.desired) throw new Error("expected_saved_execution_settings");
      return {
        tenantId: snapshotScope.tenantId,
        ownerPrincipalId: snapshotScope.principalId,
        applicationThreadId: input.applicationThreadId,
        applicationOperationId: input.applicationOperationId,
        settingsRevision: record.revision,
        settings: record.desired,
        createdAt: input.now,
      };
    });
    const observeEffective = vi.spyOn(persisted.adapter, "observeEffective");
    const harness = new RpcHarness();
    const handle = await attachIdle(harness, driver(harness, connection,
      new CodexConversationOwnershipRegistry(), { type: "catalog" }, persisted.adapter));
    const events: BackendConversationEvent[] = [];
    handle.subscribe(event => events.push(event));
    try {
      const metadata = historyMode === "legacy" ? nativeThread({ turns: [] }) : paginatedThread({ status: { type: "idle" } });
      harness.enqueue("thread/read", { thread: metadata }, { thread: metadata });
      if (historyMode === "legacy") harness.enqueue("thread/read", { thread: nativeThread() });
      else {
        harness.enqueue("thread/read", { thread: metadata });
        harness.enqueue("thread/turns/list", { data: [notLoadedTurn(0)], nextCursor: null, backwardsCursor: "head" });
        harness.enqueue("thread/items/list", paginatedItems(0));
      }
      const projection = await handle.establishProjection({ signal: new AbortController().signal });
      expect(projection.snapshot.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-0")]);
      expect((await handle.backendCapabilities()).deliveryModes).toEqual([]);
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      expect(observeEffective).not.toHaveBeenCalled();
      expect(persisted.adapter.desiredSettings(scope, "application-profile-1")).toEqual(saved);
      expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
      const submission = { applicationOperationId: "repaired-catalog", source: { kind: "user" as const },
        mutationId: "repaired-catalog", reconciliationToken: "repaired-catalog", taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" };
      await expect(handle.submit(submission)).rejects.toMatchObject({ backendCode: "codex_execution_settings_catalog_rejected" });
      const current = persisted.repository.find(scope, "application-profile-1")!;
      persisted.repository.updateDesired(scope, "application-profile-1", {
        expectedRevision: current.revision, desired: executionSettingsTuple(), now: 2,
      });
      persisted.adapter.notifyDesiredSettingsChanged(scope, "application-profile-1");
      expect(events).toContainEqual({ type: "resnapshot_required", reason: "contradictory_state" });
      harness.enqueue("thread/read", { thread: metadata });
      if (historyMode === "legacy") harness.enqueue("thread/resume", resumeResult());
      else {
        harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(0)] }));
        harness.enqueue("thread/items/list", paginatedItems(0));
      }
      await handle.establishProjection({ signal: new AbortController().signal });
      expect(harness.calls.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
        model: "gpt-5.6", config: { model_reasoning_effort: "low" },
      });
      harness.enqueue("turn/start", { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } });
      await handle.submit(submission);
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    } finally {
      persisted.database.close();
    }
  });

  it("retries a cold-resume catalog failure without rejecting the saved selection", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: nativeThread({ turns: [] }) });
    harness.enqueue("model/list", new CodexRpcRemoteError({ code: -32001, message: "catalog busy", generation: 1, method: "model/list" }));
    await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toMatchObject({
      backendCode: "codex_remote_overloaded", retryable: true,
    });
    expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
    await establish(harness, handle);
    expect((await handle.backendCapabilities()).deliveryModes).toContain("submit");
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rechecks a desired selection changed while the cold-resume catalog is read", async () => {
    const harness = new RpcHarness();
    let desired = executionSettingsTuple({ reasoningEffort: "none" });
    const handle = await attachIdle(harness, driver(harness, connection,
      new CodexConversationOwnershipRegistry(), { type: "catalog" }, executionSettingsProvider({ desiredSettings: () => desired })));
    harness.enqueue("thread/read", { thread: nativeThread({ turns: [] }) }, { thread: nativeThread({ turns: [] }) });
    harness.enqueue("model/list", () => {
      desired = executionSettingsTuple();
      return { data: [nativeModel()], nextCursor: null };
    });
    harness.enqueue("thread/resume", resumeResult());
    await handle.establishProjection({ signal: new AbortController().signal });
    expect(harness.calls.filter(({ method }) => method === "thread/resume").map(({ params }) => params)).toEqual([
      expect.objectContaining({ model: "gpt-5.6", config: expect.objectContaining({ model_reasoning_effort: "low" }) }),
    ]);
    expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["cancel", "generation"] as const)("does not resume when %s changes during the cold-resume catalog read", async (change) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const controller = new AbortController();
    harness.enqueue("thread/read", { thread: nativeThread({ turns: [] }) });
    harness.enqueue("model/list", () => {
      if (change === "cancel") controller.abort();
      else harness.lifecycle("ready", 2);
      return { data: [nativeModel()], nextCursor: null };
    });
    await expect(handle.establishProjection({ signal: controller.signal })).rejects.toBeInstanceOf(BackendError);
    expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
    await handle.close();
  });

  it.each(["legacy", "paginated"] as const)("keeps %s history readable after policy revocation and resumes after an admitted settings edit", async (historyMode) => {
    const harness = new RpcHarness();
    const rejectedDesired = executionSettingsTuple({ sandboxMode: "danger-full-access", networkAccess: "enabled" });
    const persisted = executionSettingsPersistenceFixture(rejectedDesired);
    const adapter = persisted.adapter;
    const observeEffective = vi.fn(adapter.observeEffective.bind(adapter));
    const acquire = vi.fn(unavailableCodexAgentToolCliEnvironmentProvider.acquire);
    const settings = executionSettingsProvider({ desiredSettings: adapter.desiredSettings.bind(adapter), observeEffective,
      subscribeDesiredSettingsChanged: adapter.subscribeDesiredSettingsChanged.bind(adapter),
      freezeOperationSnapshot: () => ({ settings: adapter.desiredSettings(scope, "application-profile-1")! }),
      assertExecutionPolicyAllowed: adapter.assertExecutionPolicyAllowed.bind(adapter),
    });
    try {
      const handle = await attachIdle(harness, driver(harness, connection,
        new CodexConversationOwnershipRegistry(), { type: "catalog" }, settings, undefined, undefined, { acquire }));
      const metadata = historyMode === "legacy" ? nativeThread({ turns: [] }) : paginatedThread({ status: { type: "idle" } });
      harness.enqueue("thread/read", { thread: metadata }, { thread: metadata });
      if (historyMode === "legacy") harness.enqueue("thread/read", { thread: nativeThread() });
      else {
        harness.enqueue("thread/read", { thread: metadata });
        harness.enqueue("thread/turns/list", { data: [notLoadedTurn(0)], nextCursor: null, backwardsCursor: "head" });
        harness.enqueue("thread/items/list", paginatedItems(0));
      }
      const events: BackendConversationEvent[] = [];
      handle.subscribe(event => events.push(event));
      const actor = new ConversationActor({ handle,
        projector: new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId }),
        attachmentDelivery: {} as ComposerAttachmentDeliveryService,
      });
      await actor.start({ signal: new AbortController().signal });
      const current = await handle.readCurrent();
      expect(current.snapshot.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-0")]);
      expect(current.usage).toEqual({});
      expect((await handle.history({ limit: 1 })).orderedBackendTurnIds).toEqual(current.snapshot.orderedBackendTurnIds);
      expect(actor.peekSnapshotState()?.backendCapabilities).toMatchObject({ supportsHistory: true, deliveryModes: [], actions: [] });
      const submission = { applicationOperationId: "repaired-submit", source: { kind: "user" as const },
        mutationId: "repaired-mutation", reconciliationToken: "repaired-token", taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" };
      await expect(handle.submit(submission)).rejects.toMatchObject({ backendCode: "codex_execution_policy_rejected" });
      await expect(handle.mutateProviderFeature!({ featureId: CODEX_GOAL_FEATURE_REF.featureId,
        schemaVersion: CODEX_GOAL_FEATURE_REF.schemaVersion, actionId: "resume", arguments: null }))
        .rejects.toMatchObject({ backendCode: "codex_execution_policy_rejected" });
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      expect(acquire).not.toHaveBeenCalled();
      expect(observeEffective).not.toHaveBeenCalled();
      expect(settings.desiredSettings(scope, "application-profile-1")).toEqual(rejectedDesired);
      harness.enqueue("thread/read", { thread: metadata });
      if (historyMode === "legacy") harness.enqueue("thread/resume", resumeResult());
      else {
        harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(0)] }));
        harness.enqueue("thread/items/list", paginatedItems(0));
      }
      // Exercise the actual action-persistence route. No capability read wakes
      // the handle: the committed desired edit itself requests a new projection.
      await persisted.persistence.performProviderFeature(scope, "application-profile-1", {
        mutationId: "repair-policy", expectedThreadRevision: 0, now: 2,
        operation: { action: "perform_provider_feature", feature: { featureId: "codex.execution", schemaVersion: 1 },
          actionId: "set_sandbox_read_only", arguments: null, expectedMutationRevision: 0 },
      });
      expect(events).toContainEqual({ type: "resnapshot_required", reason: "contradictory_state" });
      await vi.waitFor(async () => {
        expect((await actor.captureSnapshotState()).backendCapabilities.deliveryModes).toContain("submit");
      });
      harness.enqueue("turn/start", { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } });
      await handle.submit(submission);
      expect(harness.calls.find(({ method }) => method === "turn/start")?.params).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess: false } });
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await actor.close();
    } finally {
      persisted.database.close();
    }
  });

  it("recovers an initial attachment when a durable repair precedes history-reader installation", async () => {
    const persisted = executionSettingsPersistenceFixture(executionSettingsTuple({ sandboxMode: "danger-full-access", networkAccess: "enabled" }));
    const harness = new RpcHarness();
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(),
      { type: "catalog" }, persisted.adapter));
    const actor = new ConversationActor({ handle,
      projector: new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId }),
      attachmentDelivery: {} as ComposerAttachmentDeliveryService,
    });
    const capabilities = CodexHistoryReader.prototype.backendCapabilities;
    const readingCapabilities = vi.spyOn(CodexHistoryReader.prototype, "backendCapabilities").mockImplementationOnce(async function (this: CodexHistoryReader) {
      await persisted.persistence.performProviderFeature(scope, "application-profile-1", {
        mutationId: "repair-during-install", expectedThreadRevision: 0, now: 2,
        operation: { action: "perform_provider_feature", feature: { featureId: "codex.execution", schemaVersion: 1 },
          actionId: "set_sandbox_read_only", arguments: null, expectedMutationRevision: 0 },
      });
      return await capabilities.call(this);
    });
    try {
      harness.enqueue("thread/read", { thread: nativeThread({ turns: [] }) }, { thread: nativeThread({ turns: [] }) },
        { thread: nativeThread() }, { thread: nativeThread({ turns: [] }) });
      harness.enqueue("thread/resume", resumeResult());
      await actor.start({ signal: new AbortController().signal });
      expect(actor.peekSnapshotState()?.backendCapabilities.deliveryModes).toContain("submit");
      expect(harness.calls.filter(({ method }) => method === "thread/resume")).toHaveLength(1);
      expect(persisted.adapter.desiredSettings(scope, "application-profile-1")?.sandboxMode).toBe("read-only");
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await actor.close();
    } finally {
      readingCapabilities.mockRestore();
      persisted.database.close();
    }
  });

  describe("policy-rejected history activity", () => {
    async function rejectedHistoryHandle(harness: RpcHarness, overrides: Partial<CodexExecutionSettingsProvider> = {}) {
      const desired = executionSettingsTuple({ sandboxMode: "danger-full-access", networkAccess: "enabled" });
      const acquire = vi.fn(unavailableCodexAgentToolCliEnvironmentProvider.acquire);
      const settings = executionSettingsProvider({ desiredSettings: () => desired,
        assertExecutionPolicyAllowed: () => { throw new BackendError({ category: "rejected", retryable: false,
          crossedSubmissionBoundary: false, safeMessage: "The selected Codex execution policy is no longer allowed.", backendCode: "codex_execution_policy_rejected" }); },
        ...overrides,
      });
      const handle = await attachIdle(harness, driver(harness, connection,
        new CodexConversationOwnershipRegistry(), { type: "catalog" }, settings, undefined, undefined, { acquire }));
      return { handle, acquire };
    }

    function enqueueDetachedSnapshot(harness: RpcHarness, historyMode: "legacy" | "paginated", index = 0, status: "idle" | "notLoaded" = "idle") {
      const metadata = historyMode === "legacy" ? nativeThread({ turns: [], status: { type: status } }) : paginatedThread({ status: { type: status } });
      const complete = historyMode === "legacy" ? nativeThread({ turns: [nativeTurn(index)], status: { type: status } }) : metadata;
      harness.enqueue("thread/read", { thread: metadata }, { thread: metadata }, { thread: complete });
      if (historyMode === "paginated") {
        harness.enqueue("thread/turns/list", { data: [notLoadedTurn(index)], nextCursor: null, backwardsCursor: "head" });
        harness.enqueue("thread/items/list", paginatedItems(index));
      }
    }

    it.each([
      { historyMode: "legacy", status: "active" }, { historyMode: "paginated", status: "active" },
      { historyMode: "legacy", status: "systemError" }, { historyMode: "paginated", status: "systemError" },
    ] as const)("defers $status $historyMode threads until idle without starting a session", async ({ historyMode, status }) => {
      const harness = new RpcHarness();
      const { handle, acquire } = await rejectedHistoryHandle(harness);
      const nativeStatus = status === "active" ? { type: status, activeFlags: [] } : { type: status };
      harness.enqueue("thread/read", { thread: historyMode === "legacy"
        ? nativeThread({ status: nativeStatus }) : paginatedThread({ status: nativeStatus }) });
      await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toMatchObject({
        category: "unavailable", retryable: true, backendCode: "codex_execution_policy_history_not_idle",
      });
      expect(harness.calls.map(({ method }) => method)).toEqual(["thread/read"]);
      expect(acquire).not.toHaveBeenCalled();

      enqueueDetachedSnapshot(harness, historyMode);
      const projection = await handle.establishProjection({ signal: new AbortController().signal });
      expect(projection.snapshot.runState).toBe("idle");
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      await handle.close();
    });

    it.each(["legacy", "paginated"] as const)("keeps unloaded %s history available without a native session", async historyMode => {
      const harness = new RpcHarness();
      const { handle } = await rejectedHistoryHandle(harness);
      enqueueDetachedSnapshot(harness, historyMode, 0, "notLoaded");
      const projection = await handle.establishProjection({ signal: new AbortController().signal });
      expect(projection.snapshot.runState).toBe("idle");
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      await handle.close();
    });

    it.each([
      { historyMode: "legacy", changedRead: 1 }, { historyMode: "paginated", changedRead: 1 },
      { historyMode: "legacy", changedRead: 2 }, { historyMode: "paginated", changedRead: 2 },
    ] as const)("rechecks $historyMode native activity at detached read $changedRead", async ({ historyMode, changedRead }) => {
      const harness = new RpcHarness();
      const { handle } = await rejectedHistoryHandle(harness);
      enqueueDetachedSnapshot(harness, historyMode);
      harness.queues.get("thread/read")![changedRead] = { thread: historyMode === "legacy"
        ? nativeThread({ status: { type: "active", activeFlags: [] } })
        : paginatedThread({ status: { type: "active", activeFlags: [] } }) };
      await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toMatchObject({
        category: "unavailable", retryable: true, backendCode: "codex_execution_policy_history_not_idle",
      });
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      await handle.close();
    });

    it.each(["thread/status/changed", "turn/started", "turn/completed"] as const)("refreshes detached history on scoped %s evidence", async method => {
      const harness = new RpcHarness();
      const { handle } = await rejectedHistoryHandle(harness);
      enqueueDetachedSnapshot(harness, "legacy");
      const projection = await handle.establishProjection({ signal: new AbortController().signal });
      const events: BackendConversationEvent[] = [];
      projection.subscribeFromNext(({ event }) => events.push(event));
      const params = method === "thread/status/changed"
        ? { threadId: "thread-1", status: { type: "idle" } }
        : { threadId: "thread-1", turn: nativeTurn(1) };
      harness.notify(method, { ...params, threadId: "foreign" });
      harness.facade.forwardNotification(1, { kind: "decoded_notification", generation: 0, sequence: ++harness.sequence, method, params });
      expect(events).toEqual([]);
      harness.notify(method, params);
      harness.notify(method, params);
      expect(events).toEqual([{ type: "resnapshot_required", reason: "contradictory_state" }]);

      enqueueDetachedSnapshot(harness, "legacy", 1);
      const refreshed = await handle.establishProjection({ signal: new AbortController().signal });
      expect(refreshed.snapshot.runState).toBe("idle");
      expect(refreshed.snapshot.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-1")]);
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      await handle.close();
    });

    it.each([
      { historyMode: "legacy", method: "turn/completed" }, { historyMode: "paginated", method: "turn/completed" },
      { historyMode: "legacy", method: "thread/status/changed" }, { historyMode: "paginated", method: "thread/status/changed" },
    ] as const)("retries $method during $historyMode capture and opens refreshed idle history", async ({ historyMode, method }) => {
      const harness = new RpcHarness();
      const { handle, acquire } = await rejectedHistoryHandle(harness);
      enqueueDetachedSnapshot(harness, historyMode, 0, method === "thread/status/changed" ? "notLoaded" : "idle");
      enqueueDetachedSnapshot(harness, historyMode, 1);
      harness.after("thread/read", () => {});
      harness.after("thread/read", () => {});
      harness.after("thread/read", () => harness.notify(method, method === "thread/status/changed"
        ? { threadId: "thread-1", status: { type: "idle" } }
        : { threadId: "thread-1", turn: nativeTurn(1) }));
      const projection = await handle.establishProjection({ signal: new AbortController().signal });
      expect(projection.snapshot.runState).toBe("idle");
      expect(projection.snapshot.orderedBackendTurnIds).toEqual([codexBackendTurnId("thread-1", "turn-1")]);
      expect(harness.calls.filter(({ method: called }) => called === "thread/read")).toHaveLength(6);
      expect((await handle.backendCapabilities()).deliveryModes).toEqual([]);
      expect(harness.calls.some(({ method: called }) => called === "thread/resume")).toBe(false);
      expect(acquire).not.toHaveBeenCalled();
      await handle.close();
    });

    it.each([
      { historyMode: "legacy", status: "active" }, { historyMode: "paginated", status: "active" },
      { historyMode: "legacy", status: "systemError" }, { historyMode: "paginated", status: "systemError" },
    ] as const)("stops $historyMode capture retries when the next inspection is $status", async ({ historyMode, status }) => {
      const harness = new RpcHarness();
      const { handle } = await rejectedHistoryHandle(harness);
      enqueueDetachedSnapshot(harness, historyMode);
      const nativeStatus = status === "active" ? { type: status, activeFlags: [] } : { type: status };
      harness.enqueue("thread/read", { thread: historyMode === "legacy"
        ? nativeThread({ status: nativeStatus }) : paginatedThread({ status: nativeStatus }) });
      harness.after("thread/read", () => {});
      harness.after("thread/read", () => {});
      harness.after("thread/read", () => harness.notify("thread/status/changed", { threadId: "thread-1", status: nativeStatus }));
      await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toMatchObject({
        category: "unavailable", retryable: true, backendCode: "codex_execution_policy_history_not_idle",
      });
      expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(4);
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      await handle.close();
    });

    it.each(["legacy", "paginated"] as const)("bounds repeated activity during %s capture to five attempts", async historyMode => {
      const harness = new RpcHarness();
      const { handle } = await rejectedHistoryHandle(harness);
      for (let attempt = 0; attempt < 5; attempt++) {
        enqueueDetachedSnapshot(harness, historyMode, attempt);
        harness.after("thread/read", () => {});
        harness.after("thread/read", () => {});
        harness.after("thread/read", () => harness.notify("turn/completed", { threadId: "thread-1", turn: nativeTurn(attempt) }));
      }
      await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toMatchObject({
        category: "unavailable", retryable: true, backendCode: "codex_execution_policy_history_changed",
      });
      expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(15);
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      await handle.close();
    });

    it("fences activity arriving after detached capture and before projection publication", async () => {
      const harness = new RpcHarness();
      const { handle } = await rejectedHistoryHandle(harness, {
        markEffectiveUnknown: () => queueMicrotask(() => harness.notify("turn/completed", { threadId: "thread-1", turn: nativeTurn(1) })),
      });
      enqueueDetachedSnapshot(harness, "legacy");
      await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toMatchObject({
        category: "unavailable", retryable: true, backendCode: "codex_execution_policy_history_changed",
      });
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
      await handle.close();
    });
  });

  it.each(["retained", "native"] as const)("preserves live provider model, effort and security authority on %s reattachment", async (kind) => {
    const live = resumeResult();
    const harness = new RpcHarness(kind === "retained" ? {
      reattachThread: async () => ({ result: live, generation: 1, inboundSequence: 2 }),
      detachThread: vi.fn(async () => undefined),
    } : undefined);
    let desired = executionSettingsTuple({ model: "gpt-6.1-sol", reasoningEffort: "high", sandboxMode: "danger-full-access", networkAccess: "enabled" });
    const assertExecutionPolicyAllowed = vi.fn();
    const settings = executionSettingsProvider({
      desiredSettings: () => desired, assertExecutionPolicyAllowed,
      observeEffective: (_scope, observation) => { if (observation.initializeDesired) desired = observation.initializeDesired; },
      freezeOperationSnapshot: () => ({ settings: desired }),
    });
    const handle = await attachIdle(harness, driver(harness, connection,
      new CodexConversationOwnershipRegistry(), { type: "catalog" }, settings));
    harness.enqueue("thread/read", { thread: nativeThread() });
    if (kind === "native") {
      harness.enqueue("model/list", { data: [nativeModel(), nativeModel({ id: "gpt-6.1-sol", model: "gpt-6.1-sol" })], nextCursor: null });
      harness.enqueue("thread/resume", live);
    }
    await handle.establishProjection({ signal: new AbortController().signal });
    expect(desired.sandboxMode).toBe("read-only");
    expect(desired.model).toBe("gpt-5.6");
    expect(desired.reasoningEffort).toBe("low");
    if (kind === "retained") {
      expect(assertExecutionPolicyAllowed).not.toHaveBeenCalled();
      expect(harness.calls.some(({ method }) => method === "thread/resume")).toBe(false);
    } else {
      expect(harness.calls.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
        model: "gpt-6.1-sol", config: { model_reasoning_effort: "high" }, sandbox: "danger-full-access",
      });
    }
    harness.enqueue("turn/start", { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } });
    await handle.submit({ applicationOperationId: "live-submit", source: { kind: "user" }, mutationId: "live-mutation",
      reconciliationToken: "live-token", taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
    expect(harness.calls.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      model: "gpt-5.6", effort: "low", sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    if (kind === "native") harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("uses an imported YOLO tuple unchanged for the first Sedes turn", async () => {
    const harness = new RpcHarness();
    let desired: CodexExecutionSettingsTuple | undefined;
    const settings = executionSettingsProvider({
      desiredSettings: () => desired ?? null,
      observeEffective: (_scope, observation) => {
        if (observation.initializeDesired) {
          desired = observation.initializeDesired;
        }
      },
      freezeOperationSnapshot: () => {
        if (!desired) throw new Error("expected_imported_desired_settings");
        return { settings: desired };
      },
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", {
      ...resumeResult(),
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: { type: "dangerFullAccess" },
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(harness.calls.find(({ method }) => method === "thread/resume")?.params).not.toHaveProperty("sandbox");
    expect(harness.calls.find(({ method }) => method === "thread/resume")?.params).not.toHaveProperty("model");
    expect(harness.calls.find(({ method }) => method === "thread/resume")?.params).not.toHaveProperty("config.model_reasoning_effort");

    expect(desired).toEqual({
      model: "gpt-5.6",
      reasoningEffort: "low",
      serviceTier: "standard",
      sandboxMode: "danger-full-access",
      networkAccess: "enabled",
      approvalPolicy: "never",
      approvalReviewer: "user",
    });

    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    await handle.submit({
      applicationOperationId: "imported-yolo-submit",
      source: { kind: "user" },
      mutationId: "imported-yolo-mutation",
      reconciliationToken: "imported-yolo-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "continue",
    });

    expect(
      harness.calls.find(({ method }) => method === "turn/start")?.params,
    ).toMatchObject({
      model: "gpt-5.6",
      effort: "low",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps resume read-only for Speed and submits the durable Fast tier explicitly", async () => {
    const harness = new RpcHarness();
    harness.defaultModelOverrides = {
      serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
    };
    const observeEffective = vi.fn();
    const fastSettings = executionSettingsTuple({ serviceTier: "fast" });
    const settings = executionSettingsProvider({
      desiredSettings: () => fastSettings,
      freezeOperationSnapshot: () => ({ settings: fastSettings }),
      observeEffective,
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    harness.enqueue("experimentalFeature/list", {
      data: [
        {
          name: "fast_mode",
          stage: "stable",
          displayName: "Fast mode",
          description: null,
          announcement: null,
          enabled: true,
          defaultEnabled: false,
        }, {
          name: "ultrafast_mode",
          stage: "stable",
          displayName: "Ultrafast mode",
          description: null,
          announcement: null,
          enabled: true,
          defaultEnabled: false,
        },
      ],
      nextCursor: null,
    });
    harness.enqueue("thread/settings/update", {});
    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(
      harness.calls.find(({ method }) => method === "experimentalFeature/list")
        ?.params,
    ).toEqual({ threadId: "thread-1", limit: 1_000 });
    expect(
      harness.calls.find(({ method }) => method === "thread/resume")?.params,
    ).not.toHaveProperty("serviceTier");
    expect(
      harness.calls.find(({ method }) => method === "thread/settings/update"),
    ).toBeUndefined();
    expect(observeEffective).toHaveBeenLastCalledWith(
      scope,
      expect.objectContaining({
        initializeDesired: expect.objectContaining({ serviceTier: "fast" }),
        settings: expect.objectContaining({ serviceTier: "standard" }),
      }),
    );
    harness.enqueue("model/list", {
      data: [
        nativeModel({
          serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
        }),
      ],
      nextCursor: null,
    });
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    await handle.submit({
      applicationOperationId: "fast-submit",
      source: { kind: "user" },
      mutationId: "fast-submit-mutation",
      reconciliationToken: "fast-submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "continue quickly",
    });
    expect(
      harness.calls.find(({ method }) => method === "turn/start")?.params,
    ).toMatchObject({ serviceTier: "priority" });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("replays a durable Ultrafast tier only while the catalog offers it", async () => {
    const fastModeFeature = {
      name: "fast_mode",
      stage: "stable",
      displayName: "Fast mode",
      description: null,
      announcement: null,
      enabled: true,
      defaultEnabled: false,
    };
    const ultrafastSettings = executionSettingsTuple({
      serviceTier: "ultrafast",
    });
    const establishUltrafast = async (serviceTierIds: readonly string[]) => {
      const harness = new RpcHarness();
      harness.defaultModelOverrides = {
        serviceTiers: serviceTierIds.map((id) => ({
          id,
          name: id,
          description: id,
        })),
      };
      let desired = ultrafastSettings;
      const resolveUnavailableServiceTier = vi.fn(() => {
        desired = { ...desired, serviceTier: "standard" };
        return desired;
      });
      const settings = executionSettingsProvider({
        desiredSettings: () => desired,
        // Retain a stale frozen operation to verify submission still rechecks it.
        freezeOperationSnapshot: () => ({ settings: ultrafastSettings }),
        resolveUnavailableServiceTier,
      });
      const handle = await attachIdle(
        harness,
        driver(
          harness,
          connection,
          new CodexConversationOwnershipRegistry(),
          { type: "catalog" },
          settings,
        ),
      );
      harness.enqueue("thread/read", { thread: nativeThread() });
      harness.enqueue("thread/resume", resumeResult());
      harness.enqueue("experimentalFeature/list", {
        data: [fastModeFeature, { ...fastModeFeature, name: "ultrafast_mode" }],
        nextCursor: null,
      });
      harness.enqueue("thread/settings/update", {});
      await handle.establishProjection({
        signal: new AbortController().signal,
      });
      return { harness, handle, resolveUnavailableServiceTier };
    };
    const submitInput = (id: string) => ({
      applicationOperationId: `${id}-submit`,
      source: { kind: "user" } as const,
      mutationId: `${id}-mutation`,
      reconciliationToken: `${id}-token`,
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "continue very quickly",
    });
    const nativeTiers = (harness: RpcHarness) =>
      harness.calls
        .filter(
          ({ method }) =>
            method === "thread/resume" ||
            method === "thread/settings/update" ||
            method === "turn/start",
        )
        .map(({ method, params }) => [
          method,
          (params as { serviceTier?: string }).serviceTier,
        ]);

    const offered = await establishUltrafast(["priority", "ultrafast"]);
    offered.harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    await offered.handle.submit(submitInput("ultrafast"));
    expect(nativeTiers(offered.harness)).toEqual([
      ["thread/resume", undefined],
      ["turn/start", "ultrafast"],
    ]);
    expect(offered.resolveUnavailableServiceTier).not.toHaveBeenCalled();
    offered.harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await offered.handle.close();

    // A catalog that withdrew Ultrafast resolves the thread to Standard
    // before resume, so no unsupported tier is ever written natively.
    const withdrawn = await establishUltrafast(["priority"]);
    expect(withdrawn.resolveUnavailableServiceTier).toHaveBeenCalled();
    expect(nativeTiers(withdrawn.harness)).toEqual([
      ["thread/resume", undefined],
    ]);
    await expect(
      withdrawn.handle.submit(submitInput("withdrawn")),
    ).rejects.toMatchObject({
      backendCode: "codex_execution_settings_catalog_rejected",
      crossedSubmissionBoundary: false,
    });
    expect(
      withdrawn.harness.calls.some(({ method }) => method === "turn/start"),
    ).toBe(false);
    withdrawn.harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await withdrawn.handle.close();
  });

  it.each([
    [false, false, "fast"], [false, true, "fast"], [true, false, "fast"], [true, true, "fast"],
    [false, false, "ultrafast"], [false, true, "ultrafast"], [true, false, "ultrafast"], [true, true, "ultrafast"],
  ] as const)("reconciles and submits saved %s/%s flags with %s speed independently", async (fast, ultrafast, selection) => {
    const harness = new RpcHarness();
    harness.defaultModelOverrides = { serviceTiers: ["priority", "ultrafast"].map(id => ({ id, name: id, description: id })) };
    let desired = executionSettingsTuple({ serviceTier: selection });
    const resolveUnavailableServiceTier = vi.fn<CodexExecutionSettingsProvider["resolveUnavailableServiceTier"]>((_scope, input) => {
      if (input.unavailableServiceTiers.includes(desired.serviceTier)) desired = { ...desired, serviceTier: "standard" };
      return desired;
    });
    const settings = executionSettingsProvider({ desiredSettings: () => desired,
      freezeOperationSnapshot: () => ({ settings: desired }), resolveUnavailableServiceTier });
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(), { type: "catalog" }, settings));
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    harness.enqueue("experimentalFeature/list", fastModeFeatures(fast, ultrafast));
    harness.enqueue("thread/settings/update", {});
    try {
      await handle.establishProjection({ signal: new AbortController().signal });
      const allowed = selection === "fast" ? fast : ultrafast;
      expect(desired.serviceTier).toBe(allowed ? selection : "standard");
      expect(resolveUnavailableServiceTier).toHaveBeenCalledTimes(allowed ? 0 : 1);
      const replay = harness.calls.filter(({ method }) => method === "thread/settings/update");
      expect(replay).toEqual([]); // Only the actor-owned default coordinator may write idle defaults.
      harness.enqueue("turn/start", { turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null } });
      await handle.submit({ applicationOperationId: "speed-policy-submit", source: { kind: "user" }, mutationId: "speed-policy-submit", reconciliationToken: "speed-policy-token", taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
      expect(harness.calls.find(({ method }) => method === "turn/start")?.params).toMatchObject({ serviceTier: allowed ? selection === "fast" ? "priority" : "ultrafast" : "default" });
    } finally {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("does not replay a durable Fast tier when the loaded thread disables fast_mode", async () => {
    const harness = new RpcHarness();
    harness.defaultModelOverrides = {
      serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
    };
    const syncSettings = vi.fn(async () => undefined);
    const managedTui = {
      registry: { subscribeState: () => () => undefined },
      syncSettings,
      releaseRuntime: vi.fn(async () => undefined),
    } as unknown as CodexManagedTuiController;
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({
          desiredSettings: () =>
            executionSettingsTuple({ serviceTier: "fast" }),
        }),
        undefined,
        managedTui,
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    harness.enqueue("experimentalFeature/list", {
      data: [
        {
          name: "fast_mode",
          stage: "stable",
          displayName: "Fast mode",
          description: null,
          announcement: null,
          enabled: false,
          defaultEnabled: true,
        }, {
          name: "ultrafast_mode",
          stage: "stable",
          displayName: "Ultrafast mode",
          description: null,
          announcement: null,
          enabled: false,
          defaultEnabled: true,
        },
      ],
      nextCursor: null,
    });

    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(
      harness.calls.some(({ method }) => method === "thread/settings/update"),
    ).toBe(false);
    expect(syncSettings).not.toHaveBeenCalled();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("resolves disabled Fast intent during recovery without writing outside the default coordinator", async () => {
    const harness = new RpcHarness();
    harness.defaultModelOverrides = {
      serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
    };
    let desired = executionSettingsTuple({ serviceTier: "fast" });
    const resolveUnavailableServiceTier = vi.fn(() => {
      if (resolveUnavailableServiceTier.mock.calls.length === 1) {
        throw new Error("simulated settings revision conflict");
      }
      desired = { ...desired, serviceTier: "standard" };
      return desired;
    });
    const syncSettings = vi.fn(async () => {
      if (syncSettings.mock.calls.length === 1) {
        desired = { ...desired, reasoningEffort: "high" };
      }
    });
    const managedTui = {
      registry: { subscribeState: () => () => undefined },
      syncSettings,
      releaseRuntime: vi.fn(async () => undefined),
    } as unknown as CodexManagedTuiController;
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({
          desiredSettings: () => desired,
          resolveUnavailableServiceTier,
        }),
        undefined,
        managedTui,
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", {
      ...resumeResult(),
      serviceTier: "priority",
    });

    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    harness.enqueue("experimentalFeature/list", {
      data: [
        {
          name: "fast_mode",
          stage: "stable",
          displayName: "Fast mode",
          description: null,
          announcement: null,
          enabled: false,
          defaultEnabled: true,
        }, {
          name: "ultrafast_mode",
          stage: "stable",
          displayName: "Ultrafast mode",
          description: null,
          announcement: null,
          enabled: false,
          defaultEnabled: true,
        },
      ],
      nextCursor: null,
    });
    harness.enqueue("thread/settings/update", {});

    await vi.waitFor(() => expect(resolveUnavailableServiceTier).toHaveBeenCalledTimes(2));
    expect(desired.serviceTier).toBe("standard");
    expect(harness.calls.filter(({ method }) => method === "thread/settings/update")).toEqual([]);
    expect(syncSettings).not.toHaveBeenCalled();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("withholds an accelerated tier it cannot confirm for the native model", async () => {
    const fastModeFeature = {
      name: "fast_mode",
      stage: "stable",
      displayName: "Fast mode",
      description: null,
      announcement: null,
      enabled: true,
      defaultEnabled: false,
    };
    const tiers = (...ids: string[]) =>
      ids.map((id) => ({ id, name: id, description: id }));
    const establish = async (input: {
      readonly desired: () => CodexExecutionSettingsTuple;
      readonly prepare: (harness: RpcHarness) => void;
      readonly resumedModel?: string;
    }) => {
      const harness = new RpcHarness();
      input.prepare(harness);
      const resolveUnavailableServiceTier = vi.fn(() => ({
        ...input.desired(),
        serviceTier: "standard" as const,
      }));
      const observeEffective = vi.fn();
      const handle = await attachIdle(
        harness,
        driver(
          harness,
          connection,
          new CodexConversationOwnershipRegistry(),
          { type: "catalog" },
          executionSettingsProvider({
            desiredSettings: () => input.desired(),
            resolveUnavailableServiceTier,
            observeEffective,
          }),
        ),
      );
      harness.enqueue("thread/read", { thread: nativeThread() });
      harness.enqueue("thread/resume", {
        ...resumeResult(),
        ...(input.resumedModel ? { model: input.resumedModel } : {}),
      });
      harness.enqueue("experimentalFeature/list", {
        data: [fastModeFeature, { ...fastModeFeature, name: "ultrafast_mode" }],
        nextCursor: null,
      });
      harness.enqueue("thread/settings/update", {});
      await handle.establishProjection({
        signal: new AbortController().signal,
      });
      const writes = harness.calls
        .filter(
          ({ method }) =>
            method === "thread/resume" || method === "thread/settings/update",
        )
        .map(({ method, params }) => [
          method,
          (params as { serviceTier?: string }).serviceTier,
        ]);
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
      // The tuple establishment adopts from the resumed native settings.
      const imported = observeEffective.mock.calls
        .map(([, observation]) => observation.initializeDesired)
        .filter(Boolean)
        .at(-1);
      return { writes, resolveUnavailableServiceTier, imported };
    };
    const ultrafast = executionSettingsTuple({ serviceTier: "ultrafast" });

    // A catalog read failure keeps the selection but writes no tier.
    const unreadable = await establish({
      desired: () => ultrafast,
      prepare: (harness) =>
        harness.enqueue("model/list", new Error("catalog unavailable")),
    });
    expect(unreadable.writes).toEqual([["thread/resume", undefined]]);
    expect(unreadable.resolveUnavailableServiceTier).not.toHaveBeenCalled();
    expect(unreadable.imported).toMatchObject({
      model: "gpt-5.6",
      serviceTier: "ultrafast",
    });

    // Codex resumed another model that lacks the tier: keep intent, skip the
    // replay onto that model.
    const otherModel = await establish({
      desired: () => ultrafast,
      resumedModel: "gpt-5.6-mini",
      prepare: (harness) => {
        const catalog = {
          data: [
            nativeModel({ serviceTiers: tiers("priority", "ultrafast") }),
            nativeModel({
              id: "gpt-5.6-mini",
              model: "gpt-5.6-mini",
              displayName: "GPT-5.6 Mini",
              isDefault: false,
              serviceTiers: tiers("priority"),
            }),
          ],
          nextCursor: null,
        };
        harness.enqueue("model/list", catalog, catalog, catalog, catalog);
      },
    });
    expect(otherModel.writes).toEqual([["thread/resume", undefined]]);
    expect(otherModel.resolveUnavailableServiceTier).not.toHaveBeenCalled();
    // Importing the resumed model is a model change: its missing tier is
    // retained as Standard, never kept as Ultrafast.
    expect(otherModel.imported).toMatchObject({
      model: "gpt-5.6-mini",
      serviceTier: "standard",
    });

    // A newer selection made during the catalog read is checked again and
    // is never clamped by the stale result.
    let desired = ultrafast;
    const superseded = await establish({
      desired: () => desired,
      prepare: (harness) => {
        harness.defaultModelOverrides = { serviceTiers: tiers("priority") };
        harness.after("model/list", () => {
          desired = executionSettingsTuple({ serviceTier: "fast" });
        });
      },
    });
    expect(superseded.resolveUnavailableServiceTier).not.toHaveBeenCalled();
    expect(superseded.writes).toEqual([
      ["thread/resume", undefined],
    ]);
  });

  it("resolves a withdrawn Ultrafast tier to Standard when fast_mode recovers", async () => {
    const harness = new RpcHarness();
    harness.defaultModelOverrides = {
      serviceTiers: [
        { id: "priority", name: "Fast", description: "Fast" },
        { id: "ultrafast", name: "Ultrafast", description: "Ultrafast" },
      ],
    };
    let desired = executionSettingsTuple({ serviceTier: "ultrafast" });
    const resolveUnavailableServiceTier = vi.fn(() => {
      desired = { ...desired, serviceTier: "standard" };
      return desired;
    });
    const syncSettings = vi.fn(async () => undefined);
    const managedTui = {
      registry: { subscribeState: () => () => undefined },
      syncSettings,
      releaseRuntime: vi.fn(async () => undefined),
    } as unknown as CodexManagedTuiController;
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({
          desiredSettings: () => desired,
          resolveUnavailableServiceTier,
        }),
        undefined,
        managedTui,
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", {
      ...resumeResult(),
      serviceTier: "ultrafast",
    });
    // Feature discovery fails during establishment, leaving recovery pending.
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(resolveUnavailableServiceTier).not.toHaveBeenCalled();

    harness.defaultModelOverrides = {
      serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
    };
    harness.enqueue("experimentalFeature/list", {
      data: [
        {
          name: "fast_mode",
          stage: "stable",
          displayName: "Fast mode",
          description: null,
          announcement: null,
          enabled: true,
          defaultEnabled: true,
        }, {
          name: "ultrafast_mode",
          stage: "stable",
          displayName: "Ultrafast mode",
          description: null,
          announcement: null,
          enabled: true,
          defaultEnabled: true,
        },
      ],
      nextCursor: null,
    });
    harness.enqueue("thread/settings/update", {});

    await vi.waitFor(() => expect(resolveUnavailableServiceTier).toHaveBeenCalledOnce());
    expect(desired.serviceTier).toBe("standard");
    expect(syncSettings).not.toHaveBeenCalled();
    expect(
      harness.calls.some(
        ({ method, params }) =>
          method === "thread/settings/update" &&
          (params as { serviceTier?: string }).serviceTier === "ultrafast",
      ),
    ).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["desired_changed", "closed"] as const)("keeps recovered Speed defaults deferred when %s", async transition => {
    const harness = new RpcHarness();
    harness.defaultModelOverrides = { serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }] };
    let desired = executionSettingsTuple({ serviceTier: "fast" });
    const sessions = new CodexFastModeSessionRegistry({ recoveryDelaysMilliseconds: [0] });
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(),
      { type: "catalog" }, executionSettingsProvider({ desiredSettings: () => desired }), undefined, undefined,
      unavailableCodexAgentToolCliEnvironmentProvider, sessions));
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", { ...resumeResult(), serviceTier: "priority" });
    await handle.establishProjection({ signal: new AbortController().signal });
    desired = { ...desired, serviceTier: "standard" };
    if (transition === "closed") {
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    } else {
      harness.enqueue("experimentalFeature/list", fastModeFeatures(true, true));
      await sessions.refresh({ scope, applicationThreadId: "application-profile-1", nativeThreadId: "thread-1", connectionGeneration: 1, client: harness.facade });
      sessions.syncServiceTier(scope, "application-profile-1", "standard");
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
    expect(harness.calls.filter(({ method }) => method === "thread/settings/update")).toEqual([]);
    expect(harness.calls.filter(({ method }) => method === "turn/settings/update")).toEqual([]);
  });

  it("does not import an unset native service tier as Standard", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({
          desiredSettings: () => null,
          observeEffective,
        }),
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", {
      ...resumeResult(),
      serviceTier: null,
    });
    harness.enqueue("experimentalFeature/list", {
      data: [
        {
          name: "fast_mode",
          stage: "stable",
          displayName: "Fast mode",
          description: null,
          announcement: null,
          enabled: true,
          defaultEnabled: false,
        }, {
          name: "ultrafast_mode",
          stage: "stable",
          displayName: "Ultrafast mode",
          description: null,
          announcement: null,
          enabled: true,
          defaultEnabled: false,
        },
      ],
      nextCursor: null,
    });

    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    const observation = observeEffective.mock.calls.at(-1)?.[1];
    expect(observation).toMatchObject({
      settings: {
        serviceTier: null,
        serviceTierClassification: "external_custom",
      },
    });
    expect(observation).not.toHaveProperty("initializeDesired");
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("uses the catalog default for imported desired reasoning while preserving an observed null effort", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({
          observeEffective,
        }),
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", {
      ...resumeResult(),
      reasoningEffort: null,
    });

    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(observeEffective).toHaveBeenLastCalledWith(
      scope,
      expect.objectContaining({
        initializeDesired: expect.objectContaining({
          model: "gpt-5.6",
          reasoningEffort: "low",
        }),
        settings: expect.objectContaining({
          model: "gpt-5.6",
          reasoningEffort: null,
        }),
      }),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("drains a settings notification that arrives during post-resume Goal refresh", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const settings = executionSettingsProvider({
      observeEffective,
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
        new CodexGoalSessionRegistry(),
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    harness.enqueue(
      "thread/goal/get",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.notify("thread/settings/updated", {
          threadId: "thread-1",
          threadSettings: {
            cwd: workspace.canonicalPath,
            approvalPolicy: "never",
            approvalsReviewer: "user",
            sandboxPolicy: { type: "dangerFullAccess" },
            activePermissionProfile: null,
            model: "gpt-5.6",
            modelProvider: "openai",
            serviceTier: "default",
            effort: "high",
            summary: null,
            collaborationMode: {
              mode: "default",
              settings: {
                model: "gpt-5.6",
                reasoning_effort: "high",
                developer_instructions: null,
              },
            },
            multiAgentMode: "explicitRequestOnly",
            personality: null,
          },
        });
        return { goal: null };
      },
    );

    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(observeEffective).toHaveBeenLastCalledWith(
      scope,
      expect.objectContaining({
        confirmationGeneration: 1,
        settings: expect.objectContaining({
          model: "gpt-5.6",
          reasoningEffort: "high",
          serviceTier: "standard",
          serviceTierClassification: "recognized",
          sandboxMode: "danger-full-access",
          policyObservation: "complete",
        }),
      }),
    );
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("retries history when a turn completes during post-resume Goal refresh", async () => {
    const harness = new RpcHarness();
    const activeTurn = {
      ...nativeTurn(0),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [activeTurn],
    });
    const completedThread = nativeThread();
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider(),
        new CodexGoalSessionRegistry(),
      ),
    );
    harness.enqueue(
      "thread/read",
      { thread: activeThread },
      { thread: completedThread },
    );
    harness.enqueue(
      "thread/resume",
      resumeResult(activeThread),
      resumeResult(completedThread),
    );
    harness.enqueue(
      "thread/goal/get",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.notify("turn/completed", {
          threadId: "thread-1",
          turn: nativeTurn(0),
        });
        return { goal: null };
      },
      { goal: null },
    );

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(established.snapshot.runState).toBe("idle");
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rereads Goal when a Goal notification races establishment refresh", async () => {
    const harness = new RpcHarness();
    const goalSessions = new CodexGoalSessionRegistry();
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider(),
        goalSessions,
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    harness.enqueue(
      "thread/goal/get",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.notify(
          "thread/goal/cleared",
          decodeCodexServerNotificationParams("thread/goal/cleared", {
            threadId: "thread-1",
          }),
        );
        return {
          goal: {
            threadId: "thread-1",
            objective: "Stale goal",
            status: "active",
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            createdAt: 1,
            updatedAt: 2,
          },
        };
      },
      { goal: null },
    );

    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(
      harness.calls.filter(({ method }) => method === "thread/goal/get"),
    ).toHaveLength(2);
    expect(
      goalSessions.projection(scope, binding().applicationThreadId)?.state,
    ).toEqual({ state: "unset" });
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("fails closed on unattested and nested-invalid Goal notifications", async () => {
    const harness = new RpcHarness();
    const goalSessions = new CodexGoalSessionRegistry();
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider(),
        goalSessions,
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    harness.enqueue("thread/goal/get", { goal: null });

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const goalReadsBefore = harness.calls.filter(
      ({ method }) => method === "thread/goal/get",
    ).length;

    harness.notify(
      "thread/goal/cleared",
      {
        threadId: "thread-1",
      },
      undefined,
      false,
    );
    harness.notify(
      "thread/goal/updated",
      decodeCodexServerNotificationParams("thread/goal/updated", {
        threadId: "thread-1",
        turnId: null,
        goal: {
          threadId: "thread-1",
          objective: "Reject malformed Goal notification",
          status: "active",
          tokenBudget: null,
          tokensUsed: Number.MAX_SAFE_INTEGER + 1,
          timeUsedSeconds: 0,
          createdAt: 1,
          updatedAt: 2,
        },
      }),
    );

    expect(
      harness.calls.filter(({ method }) => method === "thread/goal/get"),
    ).toHaveLength(goalReadsBefore);
    expect(
      events.filter(
        (event) =>
          event.type === "resnapshot_required" &&
          event.reason === "contradictory_state",
      ),
    ).toHaveLength(2);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("retries imported desired initialization without resnapshotting when the live catalog changes", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const settings = executionSettingsProvider({
      observeEffective,
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
      ),
    );
    const unresolvedResume = {
      ...resumeResult(),
      model: "unavailable-model",
    };
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", unresolvedResume);
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.enqueue("model/list", {
      data: [
        nativeModel({
          id: "unavailable-model",
          model: "unavailable-model",
          displayName: "Now available",
        }),
      ],
      nextCursor: null,
    });
    const notification = {
      threadId: "thread-1",
      threadSettings: {
        cwd: workspace.canonicalPath,
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        activePermissionProfile: null,
        model: "unavailable-model",
        modelProvider: "openai",
        serviceTier: "default",
        effort: "low",
        summary: null,
        collaborationMode: {
          mode: "default",
          settings: {
            model: "unavailable-model",
            reasoning_effort: "low",
            developer_instructions: null,
          },
        },
        multiAgentMode: "explicitRequestOnly",
        personality: null,
      },
    };

    harness.notify("thread/settings/updated", notification);

    await vi.waitFor(() =>
      expect(observeEffective).toHaveBeenLastCalledWith(
        scope,
        expect.objectContaining({
          initializeDesired: expect.objectContaining({
            model: "unavailable-model",
            reasoningEffort: "low",
          }),
        }),
      ),
    );

    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not confirm imported desired settings after the daemon generation becomes unavailable", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({
          observeEffective,
        }),
      ),
    );
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", {
      ...resumeResult(),
      model: "later-model",
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    let catalogStarted!: () => void;
    const catalogStartedPromise = new Promise<void>((resolve) => {
      catalogStarted = resolve;
    });
    harness.enqueue("model/list", async () => {
      catalogStarted();
      await catalogGate;
      return {
        data: [
          nativeModel({
            id: "later-model",
            model: "later-model",
            displayName: "Later model",
          }),
        ],
        nextCursor: null,
      };
    });
    harness.notify("thread/settings/updated", {
      threadId: "thread-1",
      threadSettings: {
        cwd: workspace.canonicalPath,
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        activePermissionProfile: null,
        model: "later-model",
        modelProvider: "openai",
        serviceTier: "default",
        effort: "low",
        summary: null,
        collaborationMode: {
          mode: "default",
          settings: {
            model: "later-model",
            reasoning_effort: "low",
            developer_instructions: null,
          },
        },
        multiAgentMode: "explicitRequestOnly",
        personality: null,
      },
    });
    await catalogStartedPromise;
    observeEffective.mockClear();
    harness.lifecycle("unavailable", 1);
    releaseCatalog();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(observeEffective).not.toHaveBeenCalled();
    await handle.close();
  });

  it("confirms complete current-generation settings notifications and invalidates them on generation loss", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const markEffectiveUnknown = vi.fn();
    const settings = executionSettingsProvider({
      observeEffective,
      markEffectiveUnknown,
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
      ),
    );
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    observeEffective.mockClear();

    harness.notify("thread/settings/updated", {
      threadId: "thread-1",
      threadSettings: {
        cwd: workspace.canonicalPath,
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
        activePermissionProfile: null,
        model: "gpt-5.6",
        modelProvider: "openai",
        serviceTier: "default",
        effort: "high",
        summary: null,
        collaborationMode: {
          mode: "default",
          settings: {
            model: "gpt-5.6",
            reasoning_effort: "high",
            developer_instructions: null,
          },
        },
        multiAgentMode: "explicitRequestOnly",
        personality: null,
      },
    });
    expect(observeEffective).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        confirmationGeneration: 1,
        settings: {
          model: "gpt-5.6",
          reasoningEffort: "high",
          serviceTier: "standard",
          serviceTierClassification: "recognized",
          sandboxMode: "danger-full-access",
          sandboxClassification: "recognized",
          networkAccess: "enabled",
          networkClassification: "recognized",
          approvalPolicy: "never",
          approvalPolicyClassification: "recognized",
          approvalReviewer: "user",
          approvalReviewerClassification: "recognized",
          policyObservation: "complete",
        },
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "capabilities_changed" }),
    );

    harness.lifecycle("unavailable", 1);
    expect(markEffectiveUnknown).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        applicationThreadId: binding().applicationThreadId,
      }),
    );
    await handle.close();
  });

  it("publishes capabilities_changed when a managed TUI exits asynchronously", async () => {
    const harness = new RpcHarness();
    const managedTui = new CodexManagedTuiController({
      client: harness.facade,
    });
    const output = new PassThrough();
    let resolveClosed!: (status: {
      exitCode: number | null;
      signal: string | null;
    }) => void;
    const closed = new Promise<{
      exitCode: number | null;
      signal: string | null;
    }>((resolve) => {
      resolveClosed = resolve;
    });
    const launcher = {
      launch: async () => ({
        output,
        closed,
        write: async () => undefined,
        resize: async () => undefined,
        close: async () => undefined,
      }),
    };
    managedTui.configure(launcher);
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider(),
        undefined,
        managedTui,
      ),
    );
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    await managedTui.registry.start(
      {
        scope,
        applicationThreadId: binding().applicationThreadId,
        backendInstanceId: binding().backendInstanceId,
        connectionProfileId: binding().connectionProfileId,
        executionEnvironmentId: binding().executionEnvironmentId,
        backendConversationId: binding().backendConversationId,
        workspaceId: workspace.summary.id,
        canonicalWorkspacePath: workspace.canonicalPath,
        opaqueBindingDetail: attachInput().opaqueBindingDetail,
        runtimeLeaseId: "test-runtime-lease",
        appServerGeneration: 1,
      },
      launcher,
    );
    events.length = 0;

    output.end();
    resolveClosed({ exitCode: 17, signal: null });

    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "capabilities_changed",
        }),
      ),
    );
    expect(
      managedTui.presentation(scope, binding().applicationThreadId).state,
    ).toMatchObject({
      lifecycle: "exited",
      resourceGeneration: 1,
      streamAvailable: false,
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    await managedTui.close();
  });

  it("records a detailed custom workspace resume as a complete observation", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({ observeEffective }),
      ),
    );
    const thread = nativeThread();
    harness.enqueue("thread/read", { thread });
    harness.enqueue("thread/resume", {
      ...resumeResult(thread),
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: {
        type: "workspaceWrite",
        writableRoots: ["/tmp"],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    });

    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    expect(observeEffective).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        confirmationGeneration: 1,
        settings: {
          model: "gpt-5.6",
          reasoningEffort: "low",
          serviceTier: "standard",
          serviceTierClassification: "recognized",
          sandboxMode: null,
          sandboxClassification: "external_custom",
          networkAccess: "disabled",
          networkClassification: "recognized",
          approvalPolicy: "on-request",
          approvalPolicyClassification: "recognized",
          approvalReviewer: "user",
          approvalReviewerClassification: "recognized",
          policyObservation: "complete",
        },
      }),
    );
    expect(observeEffective.mock.lastCall?.[1]).not.toHaveProperty(
      "initializeDesired",
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("emits context compaction started and completed with matching normalized identity", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      items: [],
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const compactionItem = {
      type: "contextCompaction" as const,
      id: "compaction-1",
    };

    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: compactionItem,
      startedAtMs: 1_700_000_002_000,
    });
    await vi.waitFor(() => {
      expect(
        events.find(
          (event) =>
            event.type === "item_started" &&
            event.item.semanticKind === "compaction",
        ),
      ).toMatchObject({
        type: "item_started",
        item: { semanticKind: "compaction", status: "streaming" },
      });
    });

    harness.notify("item/completed", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: compactionItem,
      completedAtMs: 1_700_000_002_500,
    });
    await vi.waitFor(() => {
      expect(
        events.find(
          (event) =>
            event.type === "item_completed" &&
            event.item.semanticKind === "compaction",
        ),
      ).toMatchObject({
        type: "item_completed",
        item: { semanticKind: "compaction", status: "completed" },
      });
    });

    const compactionEvents = events.flatMap((event) =>
      (event.type === "item_started" || event.type === "item_completed") &&
      event.item.semanticKind === "compaction"
        ? [{ type: event.type, backendItemId: event.item.backendItemId }]
        : [],
    );
    expect(compactionEvents.map(({ type }) => type)).toEqual([
      "item_started",
      "item_completed",
    ]);
    expect(compactionEvents[0]?.backendItemId).toBe(
      compactionEvents[1]?.backendItemId,
    );

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["envelope", "item"] as const)("retains %s live item timing when persisted history omits it", async (source) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext(event => events.push(event));
    const active = { ...nativeTurn(1), items: [], status: "inProgress" as const, completedAt: null, durationMs: null };
    const item = { type: "contextCompaction" as const, id: "live-timed-item",
      ...(source === "item" ? { startedAtMs: 2_000, completedAtMs: null } : {}) };
    harness.notify("turn/started", { threadId: "thread-1", turn: active });
    harness.notify("item/started", { threadId: "thread-1", turnId: active.id, item, startedAtMs: source === "item" ? 1_000 : 2_000 });
    harness.notify("item/completed", { threadId: "thread-1", turnId: active.id,
      item: source === "item" ? { ...item, completedAtMs: 2_500 } : item,
      completedAtMs: source === "item" ? 1_500 : 2_500 });
    await handle.readCurrent();
    const untimed = { type: "plan" as const, id: "untimed-item", text: "No recorded item timing" };
    const completed = { ...active, status: "completed" as const, completedAt: 1_700_000_003, items: [item, untimed] };
    harness.enqueue("thread/turns/list", { data: [{ ...completed, items: [], itemsView: "notLoaded" }],
      nextCursor: null, backwardsCursor: "turns-head" });
    harness.enqueue("thread/items/list", { data: completed.items.map(item => ({ turnId: active.id, item })),
      nextCursor: null, backwardsCursor: "items-head" });
    harness.notify("turn/completed", { threadId: "thread-1", turn: completed });
    await vi.waitFor(async () => expect(Object.values((await handle.readCurrent()).snapshot.turnsById)[0]?.status).toBe("completed"));
    const current = (await handle.readCurrent()).snapshot;
    expect(Object.values(current.itemsById)[0]).toMatchObject({
      startedAt: "1970-01-01T00:00:02.000Z", completedAt: "1970-01-01T00:00:02.500Z",
    });
    const untimedProjection = Object.values(current.itemsById).find(item => item.semanticKind === "plan");
    expect(untimedProjection).toBeDefined();
    expect(untimedProjection).not.toHaveProperty("startedAt");
    expect(untimedProjection).not.toHaveProperty("completedAt");
    const projector = new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId });
    projector.replace(established.snapshot, established.handleSequence);
    for (const event of events) expect(projector.apply(event)).not.toMatchObject({ kind: "resnapshot_required" });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([1_700_000_002_500, 1_700_000_001_500])(
    "loads paginated history across attach, reload, and detached reads with completion time %i", async (completedAtMs) => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const handle = await attachIdle(harness, target);
    const persisted = timedPaginatedItems(0);
    const items = { ...persisted, data: persisted.data.map(entry => ({ ...entry, completedAtMs })) };
    const establishTimed = async () => {
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(0)] }));
      harness.enqueue("thread/items/list", items);
      return await handle.establishProjection({ signal: new AbortController().signal });
    };
    const initial = await establishTimed();
    const item = Object.values(initial.snapshot.itemsById)[0];
    expect(item).toMatchObject({ startedAt: "2023-11-14T22:13:22.000Z" });
    if (completedAtMs < 1_700_000_002_000) {
      expect(item).not.toHaveProperty("completedAt");
      expect(item).not.toHaveProperty("durationMs");
    } else {
      expect(item).toMatchObject({ completedAt: "2023-11-14T22:13:22.500Z" });
    }
    expect((await establishTimed()).snapshot.itemsById).toEqual(initial.snapshot.itemsById);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    harness.enqueue("thread/read", { thread: paginatedThread() }, { thread: paginatedThread() });
    harness.enqueue("thread/turns/list", { data: [notLoadedTurn(0)], nextCursor: null, backwardsCursor: "turns-head" });
    harness.enqueue("thread/items/list", items);
    const detached = await readConversationHistory(target, attachInput());
    expect(detached.snapshot.itemsById).toEqual(initial.snapshot.itemsById);
  });

  it.each([null, "The model response was interrupted after a provider error."])(
    "preserves interrupted diagnostics consistently in live and loaded history: %j", async (message) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      const established = await establish(harness, handle);
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      const active = { ...nativeTurn(1), items: [], status: "inProgress" as const, completedAt: null, durationMs: null };
      const interrupted = { ...active, status: "interrupted" as const, completedAt: 1_700_000_003,
        error: message === null ? null : { message, codexErrorInfo: null, additionalDetails: null } };
      harness.notify("turn/started", { threadId: "thread-1", turn: active });
      harness.notify("turn/completed", { threadId: "thread-1", turn: interrupted });
      const live = (await handle.readCurrent()).snapshot;
      expect(Object.values(live.turnsById).at(-1)).toMatchObject({ status: "interrupted", endedBy: "interrupted" });
      const notices = Object.values(live.itemsById).filter(item => item.semanticKind === "notice");
      expect(notices).toHaveLength(message === null ? 0 : 1);
      expect(events).not.toContainEqual(expect.objectContaining({ type: "resnapshot_required" }));
      const loaded = await establish(harness, handle, nativeThread({ turns: [nativeTurn(0), interrupted] }));
      expect(loaded.snapshot.itemsById).toEqual(live.itemsById);
      expect(loaded.snapshot.turnsById).toEqual(live.turnsById);
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it.each([true, false])(
    "completes live items after wall-clock rollback and safely merges persisted timing (start persisted: %s)", async (persistedStart) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext(event => events.push(event));
    const active = { ...nativeTurn(1), items: [], status: "inProgress" as const, completedAt: null, durationMs: null };
    const item = { type: "contextCompaction" as const, id: "timed-compaction" };
    harness.notify("turn/started", { threadId: "thread-1", turn: active });
    harness.notify("item/started", { threadId: "thread-1", turnId: active.id, item, startedAtMs: 2_000 });
    await handle.readCurrent();
    harness.notify("item/completed", { threadId: "thread-1", turnId: active.id, item, completedAtMs: 1_000 });
    const liveItem = Object.values((await handle.readCurrent()).snapshot.itemsById)[0];
    expect(liveItem).toMatchObject({ status: "completed", startedAt: "1970-01-01T00:00:02.000Z" });
    expect(liveItem).not.toHaveProperty("completedAt");
    expect(liveItem).not.toHaveProperty("durationMs");

    // Later notifications must still project on the same live handle.
    const nextItem = { type: "contextCompaction" as const, id: "next-compaction" };
    harness.notify("item/started", { threadId: "thread-1", turnId: active.id, item: nextItem, startedAtMs: 3_000 });
    harness.notify("item/completed", { threadId: "thread-1", turnId: active.id, item: nextItem, completedAtMs: 3_500 });
    await handle.readCurrent();
    const completed = { ...active, status: "completed" as const, completedAt: 1_700_000_003, items: [item, nextItem] };
    harness.enqueue("thread/turns/list", { data: [{ ...completed, items: [], itemsView: "notLoaded" }],
      nextCursor: null, backwardsCursor: "turns-head" });
    harness.enqueue("thread/items/list", {
      data: [
        { turnId: active.id, item, ...(persistedStart ? { startedAtMs: 2_000 } : {}), completedAtMs: 1_000 },
        { turnId: active.id, item: nextItem, startedAtMs: 3_000, completedAtMs: 3_500 },
      ],
      nextCursor: null, backwardsCursor: "items-head",
    });
    harness.notify("turn/completed", { threadId: "thread-1", turn: completed });
    await vi.waitFor(async () => expect(Object.values((await handle.readCurrent()).snapshot.turnsById)[0]?.status).toBe("completed"));
    const current = (await handle.readCurrent()).snapshot;
    const projectedItems = Object.values(current.itemsById);
    expect(projectedItems[0]).toEqual(liveItem);
    expect(projectedItems[1]).toMatchObject({
      status: "completed", startedAt: "1970-01-01T00:00:03.000Z", completedAt: "1970-01-01T00:00:03.500Z",
    });
    expect(events.map(({ event }) => event)).not.toContainEqual(expect.objectContaining({ type: "resnapshot_required" }));
    const projector = new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId });
    projector.replace(established.snapshot, established.handleSequence);
    for (const event of events) expect(projector.apply(event)).not.toMatchObject({ kind: "resnapshot_required" });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([["commentary", "provisional"], ["partial_answer", "partial"]] as const)("projects stable %s turn, item, and delta notifications without duplicate authoritative state", async (phase, responsePhase) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: unknown[] = [];
    established.subscribeFromNext((event) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
    };
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    const agentItem = {
      type: "agentMessage" as const, moderation: null,
      id: "agent-1",
      text: "hello",
      phase,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: agentItem,
      startedAtMs: 1_700_000_002_000,
    });
    const streamingSeed = (await handle.readCurrent()).snapshot;
    const streamingSeedSequence = (events.at(-1) as SequencedBackendEvent)
      .handleSequence;
    const streamingUpdateOffset = events.length;
    harness.notify("item/agentMessage/delta", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "agent-1",
      delta: " world",
    });
    harness.notify("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { ...agentItem, text: "authoritative final" },
      completedAtMs: 1_700_000_002_500,
    });
    harness.notify("thread/status/changed", {
      threadId: "thread-1",
      status: { type: "idle" },
    });
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...startedTurn,
        status: "completed",
        completedAt: 1_700_000_003,
        items: [
          ...startedTurn.items,
          { ...agentItem, text: "authoritative final" },
        ],
      },
    });

    await vi.waitFor(async () => {
      const snapshot = (await handle.readCurrent()).snapshot;
      const turn = snapshot.turnsById[snapshot.orderedBackendTurnIds.at(-1)!]!;
      expect(turn.status).toBe("completed");
    });
    const current = (await handle.readCurrent()).snapshot;
    expect(current.runState).toBe("idle");
    expect(current.orderedBackendTurnIds).toHaveLength(2);
    expect(new Set(current.orderedBackendTurnIds).size).toBe(2);
    expect(Object.values(current.itemsById)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          semanticKind: "assistant_message",
          markdown: expect.objectContaining({ text: "authoritative final" }),
          startedAt: "2023-11-14T22:13:22.000Z",
          completedAt: "2023-11-14T22:13:22.500Z",
        }),
      ]),
    );
    const projectedEvents = events.map(
      (entry) =>
        (
          entry as {
            readonly event: BackendConversationEvent;
          }
        ).event,
    );
    const assistantLifecycle = projectedEvents.filter(
      (event) =>
        (event.type === "item_started" ||
          event.type === "item_updated" ||
          event.type === "item_completed") &&
        event.item.semanticKind === "assistant_message",
    );
    expect(assistantLifecycle.filter(event => "liveProgress" in event && event.liveProgress)).toEqual([
      expect.objectContaining({ type: "item_completed", item: expect.objectContaining({ responsePhase }) }),
    ]);
    expect(assistantLifecycle).toEqual([
      expect.objectContaining({
        type: "item_started",
        item: expect.objectContaining({
          status: "streaming",
          markdown: expect.objectContaining({ text: "hello" }),
          startedAt: "2023-11-14T22:13:22.000Z",
        }),
      }),
      expect.objectContaining({
        type: "item_updated",
        item: expect.objectContaining({
          status: "streaming",
          markdown: expect.objectContaining({ text: "hello world" }),
          startedAt: "2023-11-14T22:13:22.000Z",
        }),
      }),
      expect.objectContaining({
        type: "item_completed",
        item: expect.objectContaining({
          status: "completed",
          markdown: expect.objectContaining({ text: "authoritative final" }),
          startedAt: "2023-11-14T22:13:22.000Z",
          completedAt: "2023-11-14T22:13:22.500Z",
        }),
      }),
    ]);
    expect(projectedEvents).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    const applicationProjector = new ConversationProjector({
      backendInstanceId: instance.id,
      bindingIdentity: binding().applicationThreadId,
    });
    applicationProjector.replace(streamingSeed, streamingSeedSequence);
    for (const event of events.slice(
      streamingUpdateOffset,
    ) as SequencedBackendEvent[]) {
      expect(
        applicationProjector.apply(event),
        `application projector rejected ${event.event.type}`,
      ).not.toMatchObject({ kind: "resnapshot_required" });
    }
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: expect.objectContaining({
            type: "run_state_changed",
            state: "running",
          }),
        }),
        expect.objectContaining({
          event: expect.objectContaining({ type: "item_updated" }),
        }),
        expect.objectContaining({
          event: expect.objectContaining({
            type: "turn_completed",
            turn: expect.objectContaining({ status: "completed" }),
          }),
        }),
        expect.objectContaining({
          event: { type: "run_state_changed", state: "idle" },
        }),
      ]),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("captures a viewed image without delaying turn settlement and inserts its stable child before later text", async () => {
    const harness = new RpcHarness();
    const artifacts = createInMemoryOutputArtifactPublisher();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const capture = vi.fn(async (input: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCaptureInput) => {
      await gate;
      return artifacts.publishImage({ scope: input.scope, threadId: input.binding.applicationThreadId,
        publicationKey: input.publicationKey, mediaType: "image/png", bytes: Buffer.from(generatedPngBase64, "base64") });
    });
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts, { capture }));
    const established = await establish(harness, handle);
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext(event => events.push(event));
    const application = new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId });
    application.replace(established.snapshot, established.handleSequence);
    const active = { ...nativeTurn(1), items: [], status: "inProgress" as const, completedAt: null, durationMs: null };
    const viewed = { type: "imageView" as const, id: "viewed-1", path: "/workspace/preview.png" };
    const text = { type: "agentMessage" as const, moderation: null, id: "after-image", text: "The image is ready.", phase: "final_answer" as const, memoryCitation: null, delivery: null, questions: null };
    harness.notify("turn/started", { threadId: "thread-1", turn: active });
    harness.notify("item/started", { threadId: "thread-1", turnId: active.id, item: viewed, startedAtMs: 1_700_000_002_000 });
    harness.notify("item/completed", { threadId: "thread-1", turnId: active.id, item: viewed, completedAtMs: 1_700_000_002_100 });
    harness.notify("item/completed", { threadId: "thread-1", turnId: active.id, item: text, completedAtMs: 1_700_000_002_500 });
    harness.notify("turn/completed", { threadId: "thread-1", turn: { ...active, status: "completed", completedAt: 1_700_000_003,
      items: [viewed, text], itemsView: "full" } });
    await vi.waitFor(async () => {
      const snapshot = (await handle.readCurrent()).snapshot;
      expect(snapshot.turnsById[snapshot.orderedBackendTurnIds.at(-1)!]!.status).toBe("completed");
      expect(capture).toHaveBeenCalledTimes(1);
    });
    const before = (await handle.readCurrent()).snapshot;
    const textBefore = Object.values(before.itemsById).find(item => item.semanticKind === "assistant_message" && item.markdown.text === text.text)!;
    expect(textBefore.sourceOrder).toBe(2);
    release();
    await vi.waitFor(async () => expect(Object.values((await handle.readCurrent()).snapshot.itemsById)
      .some(item => item.semanticKind === "image")).toBe(true));
    const after = (await handle.readCurrent()).snapshot;
    const completedTurn = after.turnsById[after.orderedBackendTurnIds.at(-1)!]!;
    expect(completedTurn.orderedBackendItemIds.map(id => after.itemsById[id]!.semanticKind)).toEqual(["viewed_image", "image", "assistant_message"]);
    expect(after.itemsById[textBefore.backendItemId]).toEqual(textBefore);
    expect(capture).toHaveBeenCalledTimes(1);
    for (const event of events) expect(application.apply(event), event.event.type).not.toMatchObject({ kind: "resnapshot_required" });
    expect(events.some(({ event }) => event.type === "resnapshot_required")).toBe(false);
    const native = nativeThread({ turns: [{ ...active, status: "completed", completedAt: 1_700_000_003, items: [viewed, text] }] });
    const restarted = await establish(harness, handle, native);
    expect(Object.values(restarted.snapshot.itemsById).filter(item => item.semanticKind === "image")).toEqual(
      Object.values(after.itemsById).filter(item => item.semanticKind === "image")
        .map(({ startedAt: _startedAt, completedAt: _completedAt, ...item }) => item));
    expect(capture).toHaveBeenCalledTimes(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("retains a viewed-image completion racing an awaited generated-image publication", async () => {
    const harness = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    let releaseView!: () => void;
    let releaseGenerated!: () => void;
    const viewGate = new Promise<void>(resolve => { releaseView = resolve; });
    const generatedGate = new Promise<void>(resolve => { releaseGenerated = resolve; });
    let viewPersisted = false;
    const capture = vi.fn(async (input: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCaptureInput) => {
      await viewGate;
      const descriptor = await stored.publishImage({ scope: input.scope, threadId: input.binding.applicationThreadId,
        publicationKey: input.publicationKey, mediaType: "image/png", bytes: Buffer.from(generatedPngBase64, "base64") });
      viewPersisted = true;
      return descriptor;
    });
    const artifacts = { findImage: stored.findImage, publishImage: vi.fn(async (input: Parameters<OutputArtifactPublisher["publishImage"]>[0]) => {
      await generatedGate;
      return stored.publishImage(input);
    }) };
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts, { capture }));
    const established = await establish(harness, handle);
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext(event => events.push(event));
    const active = { ...nativeTurn(1), items: [], status: "inProgress" as const, completedAt: null, durationMs: null };
    const viewed = { type: "imageView" as const, id: "view", path: "/workspace/preview.png" };
    harness.notify("turn/started", { threadId: "thread-1", turn: active });
    harness.notify("item/completed", { threadId: "thread-1", turnId: active.id, item: viewed, completedAtMs: 1_700_000_002_100 });
    harness.notify("item/completed", { threadId: "thread-1", turnId: active.id, item: nativeGeneratedImage(), completedAtMs: 1_700_000_002_500 });
    await vi.waitFor(() => expect(artifacts.publishImage).toHaveBeenCalledTimes(1));
    releaseView();
    await vi.waitFor(() => expect(viewPersisted).toBe(true));
    releaseGenerated();
    await vi.waitFor(async () => expect(Object.values((await handle.readCurrent()).snapshot.itemsById)
      .filter(item => item.semanticKind === "image")).toHaveLength(2));
    const projector = new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId });
    projector.replace(established.snapshot, established.handleSequence);
    for (const event of events) expect(projector.apply(event)).not.toMatchObject({ kind: "resnapshot_required" });
    expect(events.filter(({ event }) => event.type === "item_completed" && event.item.semanticKind === "image")).toHaveLength(2);
    expect(events.some(({ event }) => event.type === "resnapshot_required")).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("captures explicit history and targeted reads without replacing the live baseline", async () => {
    const harness = new RpcHarness();
    const artifacts = createInMemoryOutputArtifactPublisher();
    let available = false;
    const capture = vi.fn(async (input: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCaptureInput) => {
      if (!available) return undefined;
      return artifacts.publishImage({ scope: input.scope, threadId: input.binding.applicationThreadId,
        publicationKey: input.publicationKey, mediaType: "image/png", bytes: Buffer.from(generatedPngBase64, "base64") });
    });
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts, { capture }));
    const established = await establish(harness, handle, nativeThread({ turns: [{ ...nativeTurn(0), items: [{ type: "imageView", id: "view", path: "/workspace/preview.png" }] }] }));
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext(event => events.push(event));
    available = true;
    const page = await handle.history({ limit: 1 });
    expect(Object.values(page.itemsById).map(item => item.semanticKind)).toEqual(["viewed_image", "image"]);
    // This page overlaps the live window, which receives the child as an event rather than a replacement.
    const live = (await handle.readCurrent()).snapshot;
    for (const [id, item] of Object.entries(established.snapshot.itemsById)) expect(live.itemsById[id]).toEqual(item);
    expect(Object.values(live.itemsById).filter(item => item.semanticKind === "image")).toEqual(
      Object.values(page.itemsById).filter(item => item.semanticKind === "image"));
    const projector = new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId });
    projector.replace(established.snapshot, established.handleSequence);
    for (const event of events) expect(projector.apply(event), event.event.type).not.toMatchObject({ kind: "resnapshot_required" });
    expect(events.filter(({ event }) => event.type === "item_completed")).toHaveLength(1);
    const located = await handle.locateTurn({ matchesBackendTurnId: id => id === page.orderedBackendTurnIds[0], maximumTurnCandidates: 5 });
    expect(located).toMatchObject({ status: "found", page: { itemsById: page.itemsById } });
    expect(capture).toHaveBeenCalledTimes(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    ["a later turn start", (harness: RpcHarness) => harness.notify("turn/started", { threadId: "thread-1",
      turn: { ...nativeTurn(1), items: [], status: "inProgress" as const, completedAt: null, durationMs: null } })],
    ["an idle status change", (harness: RpcHarness) => harness.notify("thread/status/changed", {
      threadId: "thread-1", status: { type: "idle" } })],
  ])("delivers a viewed image retained by another reader as an event when %s reprojects the live window", async (_, trigger) => {
    const harness = new RpcHarness();
    const artifacts = createInMemoryOutputArtifactPublisher();
    const keys: string[] = [];
    const capture = vi.fn(async (input: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCaptureInput) => {
      keys.push(input.publicationKey);
      return undefined;
    });
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts, { capture }));
    const established = await establish(harness, handle, nativeThread({ turns: [{ ...nativeTurn(0), items: [{ type: "imageView", id: "view", path: "/workspace/preview.png" }] }] }));
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext(event => events.push(event));
    // A detached history read retained the snapshot outside this handle's own capture.
    await artifacts.publishImage({ scope: { tenantId: binding().tenantId, principalId: binding().ownerPrincipalId },
      threadId: binding().applicationThreadId, publicationKey: keys[0]!, mediaType: "image/png",
      bytes: Buffer.from(generatedPngBase64, "base64") });
    trigger(harness);
    await vi.waitFor(async () => expect(Object.values((await handle.readCurrent()).snapshot.itemsById)
      .some(item => item.semanticKind === "image")).toBe(true));
    const projector = new ConversationProjector({ backendInstanceId: instance.id, bindingIdentity: binding().applicationThreadId });
    projector.replace(established.snapshot, established.handleSequence);
    for (const event of events) expect(projector.apply(event), event.event.type).not.toMatchObject({ kind: "resnapshot_required" });
    expect(events.filter(({ event }) => event.type === "item_completed" && event.item.semanticKind === "image")).toHaveLength(1);
    expect(capture).toHaveBeenCalledTimes(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps an older paginated page when a live install lands during its bounded capture wait", async () => {
    const harness = new RpcHarness();
    const artifacts = createInMemoryOutputArtifactPublisher();
    const events: SequencedBackendEvent[] = [];
    const capture = vi.fn(async (input: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCaptureInput) => {
      harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "active", activeFlags: [] } });
      await vi.waitFor(() => expect(events.some(({ event }) => event.type === "run_state_changed")).toBe(true));
      return artifacts.publishImage({ scope: input.scope, threadId: input.binding.applicationThreadId,
        publicationKey: input.publicationKey, mediaType: "image/png", bytes: Buffer.from(generatedPngBase64, "base64") });
    });
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts, { capture }));
    const initialIndexes = Array.from({ length: 10 }, (_, index) => 11 - index);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue("thread/resume", paginatedResumeResult({
      shells: initialIndexes.map(notLoadedTurn), nextCursor: "older-page" }));
    harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems), paginatedItems(1));
    harness.enqueue("thread/turns/list", { data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head" });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    established.subscribeFromNext(event => events.push(event));
    const viewed = { type: "imageView" as const, id: "older-view", path: "/workspace/older.png" };
    harness.enqueue("thread/turns/list", { data: [notLoadedTurn(1), notLoadedTurn(0)], nextCursor: null, backwardsCursor: "older-head" });
    harness.enqueue("thread/items/list", paginatedItems(1), {
      data: [...nativeTurn(0).items, viewed].map(item => ({ startedAtMs: null, completedAtMs: null, turnId: "turn-0", item })),
      nextCursor: null, backwardsCursor: "item-head" });
    const older = await handle.history({ limit: 2, cursor: established.history.previousCursor });
    expect(capture).toHaveBeenCalledTimes(1);
    const olderTurn = older.turnsById[codexBackendTurnId("thread-1", "turn-0")]!;
    expect(olderTurn.orderedBackendItemIds.map(id => older.itemsById[id]!.semanticKind))
      .toEqual(["user_message", "viewed_image", "image"]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["same", "replacement"] as const)(
    "rejects an older page when artifact capture outlives reestablishment in the %s daemon generation",
    async (generation) => {
      const harness = new RpcHarness();
      const artifacts = createInMemoryOutputArtifactPublisher();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const capture = vi.fn(async (input: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCaptureInput) => {
        await gate;
        return artifacts.publishImage({ scope: input.scope, threadId: input.binding.applicationThreadId,
          publicationKey: input.publicationKey, mediaType: "image/png", bytes: Buffer.from(generatedPngBase64, "base64") });
      });
      const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts, { capture }));
      const initialIndexes = Array.from({ length: 10 }, (_, index) => 11 - index);
      const enqueueEstablishment = () => {
        harness.enqueue("thread/read", { thread: paginatedThread() });
        harness.enqueue("thread/resume", paginatedResumeResult({
          shells: initialIndexes.map(notLoadedTurn), nextCursor: "older-page",
        }));
        harness.enqueue("thread/turns/list", {
          data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head",
        });
        harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems), paginatedItems(1));
      };
      enqueueEstablishment();
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      harness.enqueue("thread/turns/list", { data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head" });
      harness.enqueue("thread/items/list", {
        data: [...nativeTurn(1).items, { type: "imageView", id: "older-view", path: "/workspace/older.png" }]
          .map(item => ({ startedAtMs: null, completedAtMs: null, turnId: "turn-1", item })),
        nextCursor: null, backwardsCursor: "item-head",
      });
      const older = handle.history({ limit: 1, cursor: established.history.previousCursor });
      const rejected = expect(older).rejects.toMatchObject({
        category: "unavailable", retryable: true, backendCode: "codex_history_reconciliation_required",
      });
      await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
      harness.lifecycle("reconciling");
      harness.lifecycle("ready", generation === "same" ? 1 : 2);
      enqueueEstablishment();
      const replacement = await handle.establishProjection({ signal: new AbortController().signal });
      release();
      await rejected;
      expect((await handle.readCurrent()).snapshot).toEqual(replacement.snapshot);
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it.each(["same", "replacement"] as const)(
    "does not restore paginated authority after lifecycle invalidation during terminal image publication in the %s generation",
    async (generation) => {
      const harness = new RpcHarness();
      const stored = createInMemoryOutputArtifactPublisher();
      let releasePublication!: () => void;
      const publicationGate = new Promise<void>(resolve => { releasePublication = resolve; });
      const artifacts = { findImage: stored.findImage, publishImage: vi.fn(async (input: Parameters<OutputArtifactPublisher["publishImage"]>[0]) => {
        await publicationGate;
        return stored.publishImage(input);
      }) };
      const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts));
      const initialIndexes = Array.from({ length: 10 }, (_, index) => 11 - index);
      harness.enqueue("thread/read", { thread: paginatedThread() });
      harness.enqueue("thread/resume", paginatedResumeResult({ shells: initialIndexes.map(notLoadedTurn), nextCursor: "older-page" }));
      harness.enqueue("thread/turns/list", { data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head" });
      harness.enqueue("thread/items/list", ...initialIndexes.map(paginatedItems), paginatedItems(1));
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      harness.notify("turn/started", { threadId: "thread-1", turn: {
        ...nativeTurn(12), status: "inProgress", completedAt: null,
      } });
      await vi.waitFor(async () => expect((await handle.readCurrent()).snapshot.runState).toBe("running"));

      let releaseOlder!: (value: unknown) => void;
      harness.enqueue("thread/turns/list", () => new Promise(resolve => { releaseOlder = resolve; }));
      const older = handle.history({ limit: 1, cursor: established.history.previousCursor })
        .then(page => ({ page }), error => ({ error }));
      await vi.waitFor(() => expect(releaseOlder).toBeDefined());
      const completed = { ...nativeTurn(12), items: [...nativeTurn(12).items, nativeGeneratedImage()] };
      const readsBeforeCompletion = harness.calls.length;
      harness.notify("turn/completed", { threadId: "thread-1", turn: completed });
      await vi.waitFor(() => expect(artifacts.publishImage).toHaveBeenCalledOnce());
      // Live-settled paginated completion issues no history RPCs across the turn
      // or its artifact publication, so the call count must stay unchanged.
      expect(harness.calls).toHaveLength(readsBeforeCompletion);
      harness.lifecycle("reconciling");
      harness.lifecycle("ready", generation === "same" ? 1 : 2);
      const invalidated = (await handle.readCurrent()).snapshot;
      releasePublication();
      // This read waits for notification work, proving the terminal publisher
      // settled before checking the live snapshot or releasing the older page.
      const anchor = await handle.captureSubmissionRetryAnchor().then(value => ({ value }), error => ({ error }));
      const afterPublication = (await handle.readCurrent()).snapshot;
      harness.enqueue("thread/items/list", paginatedItems(1));
      releaseOlder({ data: [notLoadedTurn(1)], nextCursor: null, backwardsCursor: "older-head" });
      const outcome = await older;
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();

      expect(anchor).toMatchObject({ error: { backendCode: generation === "same"
        ? "codex_submission_anchor_thread_active" : "codex_submission_anchor_reconciliation_required" } });
      expect(afterPublication).toEqual(invalidated);
      expect(outcome).toMatchObject({ error: { category: "unavailable", retryable: true,
        backendCode: "codex_history_reconciliation_required" } });
    },
  );

  it("releases viewed-image reservations instead of resnapshotting when streaming text fills the page", async () => {
    const harness = new RpcHarness();
    const artifacts = createInMemoryOutputArtifactPublisher();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const capture = vi.fn(async (input: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCaptureInput) => {
      await gate;
      return artifacts.publishImage({ scope: input.scope, threadId: input.binding.applicationThreadId,
        publicationKey: input.publicationKey, mediaType: "image/png", bytes: Buffer.from(generatedPngBase64, "base64") });
    });
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts, { capture }));
    // Codex bounds one native text, so completed history carries most of the page.
    const bulk = (id: string) => ({ type: "agentMessage" as const, moderation: null, id, text: "y".repeat(5 * 1_024 * 1_024),
      phase: "final_answer" as const, memoryCitation: null, delivery: null, questions: null });
    const established = await establish(harness, handle, nativeThread({ turns: [
      { ...nativeTurn(0), items: [...nativeTurn(0).items,
        { type: "imageView", id: "view", path: "/workspace/slow.png" }, bulk("bulk-0")] },
      { ...nativeTurn(1), items: [...nativeTurn(1).items, bulk("bulk-1")] },
    ] }));
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext(event => events.push(event));
    harness.notify("turn/started", { threadId: "thread-1",
      turn: { ...nativeTurn(2), items: [], status: "inProgress" as const, completedAt: null } });
    harness.notify("item/started", { threadId: "thread-1", turnId: "turn-2", startedAtMs: 1_700_000_002_000,
      item: { type: "agentMessage" as const, moderation: null, id: "agent-1", text: "", phase: "commentary" as const,
        memoryCitation: null, delivery: null, questions: null } });
    await vi.waitFor(async () => expect(Object.values((await handle.readCurrent()).snapshot.itemsById)
      .some(item => item.status === "streaming")).toBe(true));
    const seedBytes = serializedUtf8Bytes((await handle.readCurrent()).snapshot);
    // The text fits the page but not the pending notice's reserved preview bytes.
    harness.notify("item/agentMessage/delta", { threadId: "thread-1", turnId: "turn-2", itemId: "agent-1",
      delta: "x".repeat(MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES - seedBytes - 800) });
    await vi.waitFor(async () => expect(serializedUtf8Bytes((await handle.readCurrent()).snapshot))
      .toBeGreaterThan(MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES - 1_024));
    // A capture finishing into reclaimed headroom stays a notice, so later text still fits.
    release();
    await vi.waitFor(() => expect(artifacts.findImage({ tenantId: binding().tenantId, principalId: binding().ownerPrincipalId },
      binding().applicationThreadId, capture.mock.calls[0]![0].publicationKey)).toBeDefined());
    harness.notify("item/agentMessage/delta", { threadId: "thread-1", turnId: "turn-2", itemId: "agent-1", delta: "z".repeat(300) });
    await vi.waitFor(async () => expect(Object.values((await handle.readCurrent()).snapshot.itemsById)
      .some(item => item.semanticKind === "assistant_message" && item.markdown.text.endsWith("z".repeat(300)))).toBe(true));
    expect(Object.values((await handle.readCurrent()).snapshot.itemsById).some(item => item.semanticKind === "image")).toBe(false);
    expect(events.some(({ event }) => event.type === "resnapshot_required")).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("cancels a pending viewed-image subscription when closing without awaiting its bytes", async () => {
    const harness = new RpcHarness();
    const artifacts = createInMemoryOutputArtifactPublisher();
    let captureSignal: AbortSignal | undefined;
    const capture = vi.fn(async (input: import("../../src/server/output-artifacts/viewed-image-capture.js").ViewedImageCaptureInput) => {
      captureSignal = input.signal;
      return await new Promise<undefined>(() => undefined);
    });
    const handle = await attachIdle(harness, driverWithOutputArtifacts(harness, artifacts, { capture }));
    await establish(harness, handle, nativeThread({ turns: [{ ...nativeTurn(0), items: [{ type: "imageView", id: "view", path: "/workspace/preview.png" }] }] }));
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    expect(captureSignal?.aborted).toBe(true);
  });

  it("expands a live Codex image generation into one ordered tool and artifact image without resnapshotting", async () => {
    const harness = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    let releasePublication!: () => void;
    let publicationStarted!: () => void;
    const publicationGate = new Promise<void>((resolve) => {
      releasePublication = resolve;
    });
    const publicationStart = new Promise<void>((resolve) => {
      publicationStarted = resolve;
    });
    const outputArtifacts: OutputArtifactPublisher = {
      findImage: vi.fn(stored.findImage),
      publishImage: vi.fn(async (input) => {
        publicationStarted();
        await publicationGate;
        return await stored.publishImage(input);
      }),
    };
    const handle = await attachIdle(
      harness,
      driverWithOutputArtifacts(harness, outputArtifacts),
    );
    const established = await establish(harness, handle);
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext((event) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      items: [],
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const startedImage = nativeGeneratedImage({
      status: "in_progress",
      revisedPrompt: null,
      result: "",
      transparentBackground: null,
      savedPath: null,
    });
    // Codex can complete with valid in-band bytes even when its convenience
    // copy could not be saved. Sedes must not depend on savedPath.
    const completedImage = nativeGeneratedImage({ savedPath: null });

    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: startedImage,
      startedAtMs: 1_700_000_002_000,
    });
    await vi.waitFor(async () => {
      const snapshot = (await handle.readCurrent()).snapshot;
      expect(
        Object.values(snapshot.itemsById).some(
          (item) =>
            item.semanticKind === "tool" &&
            item.toolName.text === "image_generation",
        ),
      ).toBe(true);
    });
    const streaming = (await handle.readCurrent()).snapshot;
    const streamingTurn =
      streaming.turnsById[streaming.orderedBackendTurnIds.at(-1)!]!;
    expect(
      streamingTurn.orderedBackendItemIds.map(
        (itemId) => streaming.itemsById[itemId]!.semanticKind,
      ),
    ).toEqual(["tool"]);

    harness.notify("item/completed", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: completedImage,
      completedAtMs: 1_700_000_002_500,
    });
    harness.notify("item/completed", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: completedImage,
      completedAtMs: 1_700_000_002_500,
    });
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...startedTurn,
        status: "completed",
        completedAt: 1_700_000_003,
        items: [completedImage],
        rootTurnId: null,
        itemsView: "summary",
      },
    });

    await publicationStart;
    const whilePublishing = (await handle.readCurrent()).snapshot;
    const whilePublishingTurn =
      whilePublishing.turnsById[whilePublishing.orderedBackendTurnIds.at(-1)!]!;
    expect(
      whilePublishingTurn.orderedBackendItemIds.map(
        (itemId) => whilePublishing.itemsById[itemId]!.semanticKind,
      ),
    ).toEqual(["tool"]);
    expect(
      events.some(
        ({ event }) =>
          (event.type === "item_started" ||
            event.type === "item_updated" ||
            event.type === "item_completed") &&
          event.item.semanticKind === "image",
      ),
    ).toBe(false);
    releasePublication();
    await vi.waitFor(async () => {
      const snapshot = (await handle.readCurrent()).snapshot;
      expect(
        Object.values(snapshot.itemsById).some(
          (item) =>
            item.semanticKind === "image" &&
            item.image.representation === "artifact",
        ),
      ).toBe(true);
    });

    const completed = (await handle.readCurrent()).snapshot;
    const completedTurn =
      completed.turnsById[completed.orderedBackendTurnIds.at(-1)!]!;
    expect(
      completedTurn.orderedBackendItemIds.map(
        (itemId) => completed.itemsById[itemId]!.semanticKind,
      ),
    ).toEqual(["tool", "image"]);
    const image = completed.itemsById[completedTurn.orderedBackendItemIds[1]!]!;
    expect(image).toMatchObject({
      semanticKind: "image",
      status: "completed",
      image: {
        representation: "artifact",
        mimeType: "image/png",
        byteSize: Buffer.from(generatedPngBase64, "base64").byteLength,
      },
    });
    expect(outputArtifacts.publishImage).toHaveBeenCalledTimes(1);
    expect(
      events.flatMap(({ event }) => {
        if (
          event.type !== "item_started" &&
          event.type !== "item_updated" &&
          event.type !== "item_completed"
        ) {
          return [];
        }
        if (
          event.item.semanticKind === "tool" &&
          event.item.toolName.text === "image_generation"
        ) {
          return [`${event.type}:tool`];
        }
        return event.item.semanticKind === "image"
          ? [`${event.type}:image`]
          : [];
      }),
    ).toEqual([
      "item_started:tool",
      "item_completed:tool",
      "item_completed:image",
    ]);
    expect(
      events.filter(
        ({ event }) =>
          (event.type === "item_started" ||
            event.type === "item_updated" ||
            event.type === "item_completed") &&
          event.item.semanticKind === "image",
      ),
    ).toHaveLength(1);
    expect(events).not.toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ type: "resnapshot_required" }),
      }),
    );
    const serialized = JSON.stringify({ events, streaming, completed });
    expect(serialized).not.toContain(generatedPngBase64);
    expect(serialized).not.toContain("/provider/private/generated.png");

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps failed and completed-without-data Codex generations truthful without publishing an artifact", async () => {
    const fixtures = [
      {
        label: "failed",
        native: nativeGeneratedImage({
          status: "failed",
          revisedPrompt: null,
          result: "",
          transparentBackground: null,
          savedPath: null,
        }),
        expectedToolStatus: "failed",
        expectedImage: undefined,
      },
      {
        label: "completed without data",
        native: nativeGeneratedImage({
          result: "",
          savedPath: null,
        }),
        expectedToolStatus: "completed",
        expectedImage: {
          representation: "omitted",
          reason: "invalid_data",
        },
      },
    ] as const;

    for (const fixture of fixtures) {
      const harness = new RpcHarness();
      const stored = createInMemoryOutputArtifactPublisher();
      const outputArtifacts: OutputArtifactPublisher = {
        findImage: vi.fn(stored.findImage),
        publishImage: vi.fn(stored.publishImage),
      };
      const handle = await attachIdle(
        harness,
        driverWithOutputArtifacts(harness, outputArtifacts),
      );
      const established = await establish(
        harness,
        handle,
        nativeThread({
          turns: [
            {
              ...nativeTurn(0),
              items: [fixture.native],
            },
          ],
        }),
      );
      const projected = Object.values(established.snapshot.itemsById);
      expect(
        projected.find(({ semanticKind }) => semanticKind === "tool"),
        fixture.label,
      ).toMatchObject({
        semanticKind: "tool",
        status: fixture.expectedToolStatus,
      });
      const image = projected.find(
        ({ semanticKind }) => semanticKind === "image",
      );
      if (fixture.expectedImage) {
        expect(image, fixture.label).toMatchObject({
          semanticKind: "image",
          image: fixture.expectedImage,
        });
      } else {
        expect(image, fixture.label).toBeUndefined();
      }
      expect(outputArtifacts.publishImage).not.toHaveBeenCalled();
      expect(JSON.stringify(established)).not.toContain(
        "/provider/private/generated.png",
      );

      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    }
  });

  it("keeps a completed Codex generation readable when artifact storage fails", async () => {
    const harness = new RpcHarness();
    const outputArtifacts: OutputArtifactPublisher = {
      findImage: vi.fn(() => undefined),
      publishImage: vi.fn(() => {
        throw new Error("private-output-storage-failure");
      }),
    };
    const handle = await attachIdle(
      harness,
      driverWithOutputArtifacts(harness, outputArtifacts),
    );
    const established = await establish(
      harness,
      handle,
      nativeThread({
        turns: [
          {
            ...nativeTurn(0),
            items: [nativeGeneratedImage({ savedPath: null })],
          },
        ],
      }),
    );
    expect(Object.values(established.snapshot.itemsById)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          semanticKind: "tool",
          status: "completed",
        }),
        expect.objectContaining({
          semanticKind: "image",
          image: expect.objectContaining({
            representation: "omitted",
            reason: "unavailable",
          }),
        }),
      ]),
    );
    expect(outputArtifacts.publishImage).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(established);
    expect(serialized).not.toContain(generatedPngBase64);
    expect(serialized).not.toContain("private-output-storage-failure");

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("settles a cancelled image generation from terminal turn evidence when no item completion arrives", async () => {
    const harness = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    const outputArtifacts: OutputArtifactPublisher = {
      findImage: vi.fn(stored.findImage),
      publishImage: vi.fn(stored.publishImage),
    };
    const handle = await attachIdle(
      harness,
      driverWithOutputArtifacts(harness, outputArtifacts),
    );
    const established = await establish(harness, handle);
    const events: SequencedBackendEvent[] = [];
    established.subscribeFromNext((event) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      items: [],
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const startedImage = nativeGeneratedImage({
      status: "in_progress",
      revisedPrompt: null,
      result: "",
      transparentBackground: null,
      savedPath: null,
    });
    const cancelledImage = nativeGeneratedImage({
      status: "failed",
      revisedPrompt: null,
      result: "",
      transparentBackground: null,
      savedPath: null,
    });
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: startedImage,
      startedAtMs: 1_700_000_002_000,
    });
    // The pinned extension can terminate a cancelled generation through the
    // turn without a separate item/completed notification.
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...startedTurn,
        status: "interrupted",
        completedAt: 1_700_000_003,
        items: [cancelledImage],
        rootTurnId: null,
        itemsView: "full",
      },
    });

    await vi.waitFor(async () => {
      const snapshot = (await handle.readCurrent()).snapshot;
      const turn = snapshot.turnsById[snapshot.orderedBackendTurnIds.at(-1)!]!;
      expect(turn.status).toBe("interrupted");
    });
    const current = (await handle.readCurrent()).snapshot;
    const currentTurn =
      current.turnsById[current.orderedBackendTurnIds.at(-1)!]!;
    expect(currentTurn.status).toBe("interrupted");
    expect(
      currentTurn.orderedBackendItemIds.map(
        (itemId) => current.itemsById[itemId]!.semanticKind,
      ),
    ).toEqual(["tool"]);
    expect(
      current.itemsById[currentTurn.orderedBackendItemIds[0]!],
    ).toMatchObject({
      semanticKind: "tool",
      status: "failed",
    });
    expect(outputArtifacts.publishImage).not.toHaveBeenCalled();
    expect(events).not.toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ type: "resnapshot_required" }),
      }),
    );
    expect(
      events.flatMap(({ event }) => {
        if (event.type !== "item_started" && event.type !== "item_completed") {
          return [];
        }
        return event.item.semanticKind === "tool" &&
          event.item.toolName.text === "image_generation"
          ? [`${event.type}:${event.item.status}`]
          : [];
      }),
    ).toEqual(["item_started:streaming", "item_completed:failed"]);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("revalidates durable Codex image publications across replacement and fresh-handle replay", async () => {
    const harness = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    const outputArtifacts: OutputArtifactPublisher = {
      findImage: vi.fn(stored.findImage),
      publishImage: vi.fn(stored.publishImage),
    };
    const completedTurn = {
      ...nativeTurn(0),
      items: [nativeGeneratedImage()],
    };
    const originalThread = nativeThread({ turns: [completedTurn] });
    const handle = await attachIdle(
      harness,
      driverWithOutputArtifacts(harness, outputArtifacts),
    );
    const first = await establish(harness, handle, originalThread);
    const firstImage = Object.values(first.snapshot.itemsById).find(
      ({ semanticKind }) => semanticKind === "image",
    );
    expect(firstImage).toMatchObject({
      semanticKind: "image",
      image: { representation: "artifact" },
    });

    const exactReplacement = await establish(harness, handle, originalThread);
    const replacementImage = Object.values(
      exactReplacement.snapshot.itemsById,
    ).find(({ semanticKind }) => semanticKind === "image");
    expect(replacementImage).toEqual(firstImage);

    const changedThread = nativeThread({
      turns: [
        {
          ...completedTurn,
          items: [
            nativeGeneratedImage({
              result: changedGeneratedPngBase64,
              revisedPrompt: "A changed red square",
              savedPath: "/provider/private/changed.png",
            }),
          ],
        },
      ],
    });
    const changedReplacement = await establish(harness, handle, changedThread);
    expect(
      Object.values(changedReplacement.snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "image",
      ),
    ).toMatchObject({
      semanticKind: "image",
      image: { representation: "omitted", reason: "unavailable" },
    });
    expect(JSON.stringify(changedReplacement)).not.toContain(
      changedGeneratedPngBase64,
    );
    expect(JSON.stringify(changedReplacement)).not.toContain(
      "/provider/private/changed.png",
    );

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();

    const freshHandle = await attachIdle(
      harness,
      driverWithOutputArtifacts(harness, outputArtifacts),
    );
    const replayed = await establish(harness, freshHandle, originalThread);
    expect(
      Object.values(replayed.snapshot.itemsById).find(
        ({ semanticKind }) => semanticKind === "image",
      ),
    ).toEqual(firstImage);
    expect(JSON.stringify(replayed)).not.toContain(generatedPngBase64);
    expect(JSON.stringify(replayed)).not.toContain(
      "/provider/private/generated.png",
    );

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await freshHandle.close();
  });

  it("pins the exact golden event stream for a scripted turn lifecycle", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));

    const startedTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
    };
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    const agentItem = {
      type: "agentMessage" as const, moderation: null,
      id: "agent-1",
      text: "",
      phase: "commentary" as const,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: agentItem,
      startedAtMs: 1_700_000_002_000,
    });
    harness.notify("item/agentMessage/delta", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "agent-1",
      delta: "hello",
    });
    harness.notify("item/agentMessage/delta", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "agent-1",
      delta: " world",
    });
    harness.notify("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { ...agentItem, text: "hello world" },
      completedAtMs: 1_700_000_002_500,
    });
    harness.notify("thread/status/changed", {
      threadId: "thread-1",
      status: { type: "idle" },
    });
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...startedTurn,
        status: "completed",
        completedAt: 1_700_000_003,
        items: [...startedTurn.items, { ...agentItem, text: "hello world" }],
      },
    });

    // Golden pin: the exact normalized event stream for the terminal
    // sequence. Projection-cost work must never reorder, drop, or
    // duplicate these.
    expect(events.map((event) => event.type)).toEqual([
      "turn_started",
      "item_completed",
      "run_state_changed",
      "item_started",
      "turn_updated",
      "item_updated",
      "item_completed",
      "turn_completed",
      "run_state_changed",
    ]);
    const assistantEvents = events.filter(
      (event) =>
        (event.type === "item_started" ||
          event.type === "item_updated" ||
          event.type === "item_completed") &&
        event.item.semanticKind === "assistant_message",
    );
    expect(
      assistantEvents.map((event) =>
        event.type === "item_started" ||
        event.type === "item_updated" ||
        event.type === "item_completed"
          ? {
              type: event.type,
              status: event.item.status,
              text:
                "markdown" in event.item ? event.item.markdown.text : undefined,
            }
          : undefined,
      ),
    ).toEqual([
      { type: "item_started", status: "streaming", text: "" },
      { type: "item_updated", status: "streaming", text: "hello" },
      { type: "item_completed", status: "completed", text: "hello world" },
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "run_state_changed",
      state: "idle",
    });
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("preserves 256 KiB input across a racing turn/start receipt and user-item projection", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      items: [],
      rootTurnId: null,
      itemsView: "notLoaded" as const,
      status: "inProgress" as const,
      completedAt: null,
    };
    harness.enqueue(
      "turn/start",
      (params: unknown, activeHarness: RpcHarness) => {
        const clientUserMessageId = (
          params as { readonly clientUserMessageId: string }
        ).clientUserMessageId;
        activeHarness.notify("turn/started", {
          threadId: "thread-1",
          turn: startedTurn,
        });
        activeHarness.notify("item/started", {
          threadId: "thread-1",
          turnId: startedTurn.id,
          item: {
            type: "userMessage",
            id: "own-user-live",
            clientId: clientUserMessageId,
            content: [{ type: "text", text: largeDirectInputText, text_elements: [] }],
          },
          startedAtMs: 1_700_000_002_000,
        });
        return { turn: startedTurn };
      },
    );

    const submitted = await handle.submit({
      applicationOperationId: "racing-submit-operation",
      source: { kind: "user" },
      mutationId: "racing-submit-mutation",
      reconciliationToken: "racing-submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: largeDirectInputText,
    });

    const current = (await handle.readCurrent()).snapshot;
    const userItems = Object.values(current.itemsById).filter(
      ({ semanticKind }) => semanticKind === "user_message",
    );
    expect(userItems).toHaveLength(2);
    expect(userItems.at(-1)).toMatchObject({
      content: [{ kind: "text", text: { text: largeDirectInputText } }],
    });
    expect(events.filter(({ type }) => type === "turn_started")).toHaveLength(
      1,
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    expect(submitted.backendTurnId).toBe(current.activeBackendTurnId);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["user-before-receipt", "receipt-before-user"] as const)(
    "publishes live commentary after a correlated user item with %s",
    async (order) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      const projector = new ConversationProjector({
        backendInstanceId: instance.id,
        bindingIdentity: binding().applicationThreadId,
      });
      const progress: Array<{ text: string; correlations: readonly string[] }> = [];
      const actor = new ConversationActor({
        handle,
        projector,
        attachmentDelivery: {} as ComposerAttachmentDeliveryService,
        initialObserver: (event) => {
          if (event.type === "live_progress") {
            progress.push({ text: event.text.text, correlations: event.backendCorrelations });
          }
        },
      });
      harness.enqueue("thread/read", { thread: nativeThread({ turns: [] }) });
      harness.enqueue("thread/resume", resumeResult(nativeThread()));
      await actor.start({ signal: new AbortController().signal });
      const startedTurn = {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded" as const,
        status: "inProgress" as const,
        completedAt: null,
      };
      let clientId: string;
      const notifyUser = () => {
        const item = {
          type: "userMessage" as const,
          id: "own-user-live",
          clientId,
          content: [{ type: "text" as const, text: "hello", text_elements: [] }],
        };
        harness.notify("item/started", {
          threadId: "thread-1", turnId: startedTurn.id, item,
          startedAtMs: 1_700_000_002_000,
        });
        harness.notify("item/completed", {
          threadId: "thread-1", turnId: startedTurn.id, item,
          completedAtMs: 1_700_000_002_010,
        });
      };
      try {
        harness.enqueue("turn/start", (params: unknown) => {
          clientId = (params as { clientUserMessageId: string }).clientUserMessageId;
          if (order === "user-before-receipt") {
            harness.notify("turn/started", { threadId: "thread-1", turn: startedTurn });
            notifyUser();
          }
          return { turn: startedTurn };
        });
        const accepted = await handle.submit({
          applicationOperationId: "live-commentary-operation",
          source: { kind: "user" },
          mutationId: "live-commentary-mutation",
          reconciliationToken: "live-commentary-token",
          taskContexts: [], contextExcerpts: [], attachments: [], text: "hello",
        });
        expect(accepted).toMatchObject({
          accepted: true, completionCorrelation: "live-commentary-operation",
        });
        if (order === "receipt-before-user") notifyUser();
        await actor.captureSnapshotState();

        // The handle emits the user item before its correlation-bearing turn
        // update. The item has already appended its ID to the actor's turn,
        // so only the private correlation differs when that update arrives.
        const item = {
          type: "agentMessage" as const, moderation: null,
          id: "first-commentary",
          text: "I am checking the result.",
          phase: "commentary" as const,
          memoryCitation: null, delivery: null, questions: null,
        };
        harness.notify("item/started", {
          threadId: "thread-1", turnId: startedTurn.id, item,
          startedAtMs: 1_700_000_003_000,
        });
        harness.notify("item/completed", {
          threadId: "thread-1", turnId: startedTurn.id, item,
          completedAtMs: 1_700_000_003_500,
        });
        await actor.captureSnapshotState();

        expect(actor.timeline.runState).toBe("running");
        expect(projector.backendTurns().find((turn) => turn.backendTurnId === accepted.backendTurnId))
          .toMatchObject({ status: "in_progress", completionCorrelations: ["live-commentary-operation"] });
        expect(progress).toEqual([{
          text: item.text, correlations: ["live-commentary-operation"],
        }]);

        harness.notify("item/completed", {
          threadId: "thread-1", turnId: startedTurn.id, item,
          completedAtMs: 1_700_000_003_500,
        });
        await actor.captureSnapshotState();
        expect(progress).toHaveLength(1);
        expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(1);
      } finally {
        harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
        await actor.close();
      }
    },
  );

  it("fences a submit receipt before a later paginated projection failure", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: paginatedThread() });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: [notLoadedTurn(0)] }),
    );
    harness.enqueue("thread/items/list", paginatedItems(0));
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    harness.enqueue("turn/start", {
      turn: {
        ...notLoadedTurn(1),
        status: "inProgress",
        completedAt: null,
        durationMs: null,
      },
    });
    harness.after("turn/start", () => {
      // A transient lifecycle invalidation can clear paginated authority after
      // Codex accepted the turn but before the receipt-derived turn installs.
      harness.lifecycle("reconciling");
      harness.lifecycle("ready");
    });

    const submission = {
      applicationOperationId: "post-receipt-projection-operation",
      source: { kind: "user" as const },
      mutationId: "post-receipt-projection-mutation",
      reconciliationToken: "post-receipt-projection-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "hello",
    };
    await expect(handle.submit(submission)).rejects.toMatchObject({
      category: "invalid_state",
      backendCode: "codex_history_not_established",
      crossedSubmissionBoundary: true,
    });
    await expect(handle.submit(submission)).rejects.toMatchObject({
      category: "submission_unknown",
      crossedSubmissionBoundary: true,
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/start"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("streams an externally initiated user and assistant turn from notifications only", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      items: [],
      rootTurnId: null,
      itemsView: "notLoaded" as const,
      status: "inProgress" as const,
      completedAt: null,
    };
    const externalUser = {
      type: "userMessage" as const,
      id: "external-user-live",
      clientId: null,
      content: [
        { type: "text" as const, text: "external hello", text_elements: [] },
      ],
    };
    const assistant = {
      type: "agentMessage" as const, moderation: null,
      id: "external-assistant-live",
      text: "external answer",
      phase: "final_answer" as const,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: externalUser,
      startedAtMs: 1_700_000_002_000,
    });
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: assistant,
      startedAtMs: 1_700_000_002_100,
    });
    const streaming = (await handle.readCurrent()).snapshot;
    const liveTurn = streaming.turnsById[streaming.activeBackendTurnId!]!;
    const liveItemIds = [...liveTurn.orderedBackendItemIds];
    harness.notify("item/completed", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: externalUser,
      completedAtMs: 1_700_000_002_200,
    });
    harness.notify("item/completed", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: assistant,
      completedAtMs: 1_700_000_002_300,
    });
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...startedTurn,
        status: "completed",
        completedAt: 1_700_000_003,
        items: [],
        rootTurnId: null,
        itemsView: "summary",
      },
    });

    const completed = (await handle.readCurrent()).snapshot;
    const completedTurn = completed.turnsById[liveTurn.backendTurnId]!;
    expect(completed.runState).toBe("idle");
    expect(completedTurn.status).toBe("completed");
    expect(completedTurn.orderedBackendItemIds).toEqual(liveItemIds);
    expect(
      completedTurn.orderedBackendItemIds.map(
        (itemId) => completed.itemsById[itemId]!.semanticKind,
      ),
    ).toEqual(["user_message", "assistant_message"]);
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("projects reasoning, file, and MCP progress incrementally through terminal completion", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    const sequencedEvents: SequencedBackendEvent[] = [];
    established.subscribeFromNext((entry) => {
      sequencedEvents.push(entry);
      events.push(entry.event);
    });
    const startedTurn = {
      ...nativeTurn(1),
      items: [],
      rootTurnId: null,
      itemsView: "notLoaded" as const,
      status: "inProgress" as const,
      completedAt: null,
    };
    const reasoning = {
      type: "reasoning" as const,
      id: "reasoning-live",
      summary: [] as string[],
      content: [] as string[],
    };
    const fileChange = {
      type: "fileChange" as const,
      id: "file-live",
      changes: [
        {
          path: "src/live.ts",
          kind: { type: "delete" as const },
          diff: "",
        },
      ],
      status: "inProgress" as const,
    };
    const mcp = {
      type: "mcpToolCall" as const,
      id: "mcp-live",
      mcpAppUi: null,
      server: "files",
      tool: "inspect",
      status: "inProgress" as const,
      arguments: { path: "src/live.ts" },
      appContext: null,
      pluginId: null,
      readOnlyHint: null,
      result: null,
      error: null,
      durationMs: null,
    };
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    for (const item of [reasoning, fileChange, mcp]) {
      harness.notify("item/started", {
        threadId: "thread-1",
        turnId: startedTurn.id,
        item,
        startedAtMs: 1_700_000_002_000,
      });
    }

    harness.notify("item/fileChange/patchUpdated", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: fileChange.id,
      changes: fileChange.changes,
    });
    const earlyFileChange = Object.values(
      (await handle.readCurrent()).snapshot.itemsById,
    ).find((item) => item.semanticKind === "file_change");
    expect(earlyFileChange).not.toHaveProperty("additions");
    expect(earlyFileChange).not.toHaveProperty("deletions");

    harness.notify("item/reasoning/summaryPartAdded", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: reasoning.id,
      summaryIndex: 0,
    });
    harness.notify("item/reasoning/summaryTextDelta", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: reasoning.id,
      summaryIndex: 0,
      delta: "Checking the code",
    });
    harness.notify("item/reasoning/summaryPartAdded", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: reasoning.id,
      summaryIndex: 1,
    });
    harness.notify("item/reasoning/summaryTextDelta", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: reasoning.id,
      summaryIndex: 1,
      delta: "Preparing the result",
    });
    harness.notify("item/reasoning/textDelta", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: reasoning.id,
      contentIndex: 0,
      delta: "Detailed reasoning",
    });
    harness.notify("item/fileChange/patchUpdated", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: fileChange.id,
      changes: [
        {
          ...fileChange.changes[0],
          diff: "const live = true;\nexport {};\n",
        },
      ],
    });
    harness.notify("item/fileChange/outputDelta", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: fileChange.id,
      delta: "Applied patch",
    });
    harness.notify("item/mcpToolCall/progress", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      itemId: mcp.id,
      message: "Inspecting src/live.ts",
    });
    harness.notify("turn/diff/updated", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      diff: "+const live = true;",
    });
    harness.notify("turn/plan/updated", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      explanation: "Validated aggregate plan hint",
      plan: [{ step: "Inspect the file", status: "inProgress" }],
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );

    const progress = (await handle.readCurrent()).snapshot;
    const progressItems = Object.values(progress.itemsById).filter((item) =>
      ["reasoning", "file_change", "mcp"].includes(item.semanticKind),
    );
    expect(progressItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          semanticKind: "reasoning",
          status: "streaming",
          summaryParts: [
            { text: "Checking the code" },
            { text: "Preparing the result" },
          ],
          markdown: expect.objectContaining({
            text: "Detailed reasoning",
          }),
        }),
        expect.objectContaining({
          semanticKind: "file_change",
          status: "streaming",
          additions: 0,
          deletions: 2,
          diff: expect.objectContaining({
            text: expect.objectContaining({
              text: "const live = true;\nexport {};\n",
            }),
          }),
        }),
        expect.objectContaining({
          semanticKind: "mcp",
          status: "streaming",
          result: expect.anything(),
        }),
      ]),
    );
    const progressIds = new Map(
      progressItems.map((item) => [item.semanticKind, item.backendItemId]),
    );
    expect(
      events.filter(
        (event) =>
          event.type === "item_updated" &&
          ["reasoning", "file_change", "mcp"].includes(event.item.semanticKind),
      ),
    ).toHaveLength(4);
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );

    const terminalItems = [
      {
        ...reasoning,
        summary: ["Checking the code", "Preparing the result"],
        content: ["Detailed reasoning"],
      },
      {
        ...fileChange,
        status: "completed" as const,
        changes: [
          {
            ...fileChange.changes[0],
            diff: "const live = true;\nexport {};\n",
          },
        ],
      },
      {
        ...mcp,
        status: "completed" as const,
        result: {
          content: [{ type: "text", text: "Inspection complete" }],
          structuredContent: null,
          _meta: null,
        },
        durationMs: 25,
      },
    ];
    for (const item of terminalItems) {
      harness.notify("item/completed", {
        threadId: "thread-1",
        turnId: startedTurn.id,
        item,
        completedAtMs: 1_700_000_002_500,
      });
    }
    const terminalOnlyAssistant = {
      type: "agentMessage" as const, moderation: null,
      id: "terminal-only-assistant",
      text: "Done",
      phase: "final_answer" as const,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...startedTurn,
        status: "completed",
        completedAt: 1_700_000_003,
        // The terminal full view rewrites MCP output, reorders live items, and
        // adds one item. Published live order/identities must remain stable and
        // only the genuinely new item may append.
        items: [
          {
            ...terminalItems[2],
            result: {
              content: [{ type: "text", text: "Rewritten terminal output" }],
              structuredContent: null,
              _meta: null,
            },
          },
          terminalItems[1],
          terminalItems[0],
          terminalOnlyAssistant,
        ],
        rootTurnId: null,
        itemsView: "full",
      },
    });

    const completed = (await handle.readCurrent()).snapshot;
    for (const item of Object.values(completed.itemsById).filter((item) =>
      ["reasoning", "file_change", "mcp"].includes(item.semanticKind),
    )) {
      expect(item.backendItemId).toBe(progressIds.get(item.semanticKind));
      expect(item.status).toBe("completed");
    }
    expect(
      Object.values(completed.itemsById).find(
        (item) => item.semanticKind === "file_change",
      ),
    ).toMatchObject({ additions: 0, deletions: 2 });
    const completedTurn =
      completed.turnsById[completed.orderedBackendTurnIds.at(-1)!]!;
    expect(completedTurn.orderedBackendItemIds.slice(0, 3)).toEqual(
      progressItems.map((item) => item.backendItemId),
    );
    expect(
      completed.itemsById[completedTurn.orderedBackendItemIds.at(-1)!],
    ).toMatchObject({
      semanticKind: "assistant_message",
      markdown: { text: "Done" },
    });
    expect(
      Object.values(completed.itemsById).find(
        (item) => item.semanticKind === "mcp",
      ),
    ).toMatchObject({
      result: {
        content: [
          { kind: "text", value: { text: "Rewritten terminal output" } },
        ],
      },
    });
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    const applicationProjector = new ConversationProjector({
      backendInstanceId: instance.id,
      bindingIdentity: binding().applicationThreadId,
    });
    applicationProjector.replace(
      established.snapshot,
      established.handleSequence,
    );
    for (const event of sequencedEvents) {
      expect(
        applicationProjector.apply(event),
        `application projector rejected ${event.event.type}`,
      ).not.toMatchObject({ kind: "resnapshot_required" });
    }

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    "/remote/workspace/.sedes-attachments/diagram.png",
    String.raw`C:\Users\example\staged\diagram.png`,
    String.raw`\\fileserver\share\staged\diagram.png`,
  ])("keeps path-native image delivery at %s without reading canonical bytes", async (agentPath) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("model/list", {
      data: [nativeModel({ inputModalities: ["text", "image"] })],
      nextCursor: null,
    });
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const imageAttachment = {
      ...stagedAttachment,
      kind: "image" as const,
      fileName: "diagram.png",
      mediaType: "image/png" as const,
      agentPath,
    };
    const read = vi.fn(async () => Buffer.from("unexpected"));

    await handle.submit({
      applicationOperationId: "path-native-image-submit",
      source: { kind: "user" },
      mutationId: "path-native-image-submit",
      reconciliationToken: "path-native-image-submit",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [imageAttachment],
      attachmentBytes: { read },
      text: "inspect",
    });

    const params = harness.calls.find(({ method }) => method === "turn/start")!
      .params as {
      readonly input: readonly {
        readonly type: string;
        readonly path?: string;
      }[];
    };
    expect(params.input).toEqual(
      expect.arrayContaining([
        { type: "localImage", path: imageAttachment.agentPath },
      ]),
    );
    expect(JSON.stringify(params.input)).not.toContain(
      "sedes-staged-attachments",
    );
    expect(read).not.toHaveBeenCalled();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    { kind: "image" as const, agentPath: "/remote/workspace/.sedes-attachments/diagram.png" },
    { kind: "image" as const, agentPath: String.raw`C:\Users\example\staged\diagram.png` },
    { kind: "image" as const, agentPath: String.raw`\\fileserver\share\staged\diagram.png` },
    { kind: "file" as const, agentPath: String.raw`C:\Users\example\staged\notes.txt` },
    { kind: "file" as const, agentPath: String.raw`\\fileserver\share\staged\notes.txt` },
  ])("retains staged $kind path $agentPath for text-only Codex submit and steer", async ({ kind, agentPath }) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("model/list", {
      data: [nativeModel({ inputModalities: ["text"] })],
      nextCursor: null,
    });
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const imageAttachment = kind === "image" ? {
      ...stagedAttachment, kind, fileName: "diagram.png", mediaType: "image/png" as const, agentPath,
    } : { ...stagedAttachment, agentPath };

    const submitted = await handle.submit({
      applicationOperationId: "text-only-image-submit",
      source: { kind: "user" },
      mutationId: "text-only-image-submit",
      reconciliationToken: "text-only-image-submit",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [imageAttachment],
      text: "",
    });
    harness.enqueue("turn/steer", { turnId: "turn-1" });
    await handle.steer({
      applicationOperationId: "text-only-image-steer",
      mutationId: "text-only-image-steer",
      reconciliationToken: "text-only-image-steer",
      target: { kind: "turn", turnId: submitted.backendTurnId! },
      taskContexts: [],
      contextExcerpts: [],
      attachments: [imageAttachment],
      text: "",
    });

    for (const method of ["turn/start", "turn/steer"] as const) {
      const params = harness.calls.find(
        ({ method: called }) => called === method,
      )!.params as {
        readonly clientUserMessageId: string;
        readonly input: readonly {
          readonly type: string;
          readonly text?: string;
        }[];
      };
      expect(params.input).toHaveLength(1);
      expect(params.input[0]?.type).toBe("text");
      expect(
        inspectStagedAttachmentManifest(params.input[0]!.text!, {
          key: toolProvenanceKey,
          correlation: params.clientUserMessageId,
        }),
      ).toMatchObject({
        type: "authenticated",
        attachments: [
          expect.objectContaining({
            id: imageAttachment.id,
            kind,
            fileName: imageAttachment.fileName,
          }),
        ],
      });
      expect(params.input.some(({ type }) => type === "localImage")).toBe(
        false,
      );
    }
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rejects invalid attachment staging before submit or steer without leaving an uncertain operation", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    const input = {
      applicationOperationId: "invalid-staging-submit", source: { kind: "user" as const },
      mutationId: "invalid-staging-submit", reconciliationToken: "invalid-staging-submit",
      taskContexts: [], contextExcerpts: [], text: "inspect",
      attachments: [{ ...stagedAttachment, agentPath: String.raw`C:staged\notes.txt` }],
    };
    await expect(handle.submit(input)).rejects.toMatchObject({
      category: "rejected", retryable: false, crossedSubmissionBoundary: false,
      backendCode: "staged_attachment_invalid",
    });
    expect(harness.calls.some(({ method }) => method === "turn/start")).toBe(false);
    harness.enqueue("model/list", { data: [nativeModel()], nextCursor: null });
    harness.enqueue("turn/start", {
      turn: { ...nativeTurn(1), items: [], rootTurnId: null, itemsView: "notLoaded", status: "inProgress", completedAt: null },
    });
    const accepted = await handle.submit({
      ...input, attachments: [{ ...stagedAttachment, agentPath: String.raw`C:\Users\example\staged\notes.txt` }],
    });
    await expect(handle.steer({
      ...input, applicationOperationId: "invalid-staging-steer", mutationId: "invalid-staging-steer",
      reconciliationToken: "invalid-staging-steer", target: { kind: "turn", turnId: accepted.backendTurnId! },
    })).rejects.toMatchObject({
      category: "rejected", retryable: false, crossedSubmissionBoundary: false,
    });
    expect(harness.calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    expect(harness.calls.some(({ method }) => method === "turn/steer")).toBe(false);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    {
      name: "empty-to-one",
      initialPaths: [] as string[],
      nextPaths: ["src/a.ts"],
      laterItem: false,
      invalidates: true,
    },
    {
      name: "turn-tail growth",
      initialPaths: ["src/a.ts"],
      nextPaths: ["src/a.ts", "src/b.ts"],
      laterItem: false,
      invalidates: false,
    },
    {
      name: "growth before a later item",
      initialPaths: ["src/a.ts"],
      nextPaths: ["src/a.ts", "src/b.ts"],
      laterItem: true,
      invalidates: true,
    },
    {
      name: "shrink",
      initialPaths: ["src/a.ts", "src/b.ts"],
      nextPaths: ["src/a.ts"],
      laterItem: false,
      invalidates: true,
    },
    {
      name: "reorder",
      initialPaths: ["src/a.ts", "src/b.ts"],
      nextPaths: ["src/b.ts", "src/a.ts"],
      laterItem: false,
      invalidates: true,
    },
  ])(
    "handles live file slice shape: $name",
    async ({ initialPaths, nextPaths, laterItem, invalidates }) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      const established = await establish(harness, handle);
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      const activeTurn = {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded" as const,
        status: "inProgress" as const,
        completedAt: null,
      };
      const changes = (paths: readonly string[]) =>
        paths.map((path) => ({
          path,
          kind: { type: "update" as const, move_path: null },
          diff: `+${path}\n`,
        }));
      const file = {
        type: "fileChange" as const,
        id: "file-shape",
        changes: changes(initialPaths),
        status: "inProgress" as const,
      };
      harness.notify("turn/started", {
        threadId: "thread-1",
        turn: activeTurn,
      });
      harness.notify("item/started", {
        threadId: "thread-1",
        turnId: activeTurn.id,
        item: file,
        startedAtMs: 1_700_000_002_000,
      });
      if (laterItem) {
        harness.notify("item/started", {
          threadId: "thread-1",
          turnId: activeTurn.id,
          item: {
            type: "agentMessage", moderation: null,
            id: "later-assistant",
            text: "",
            phase: "final_answer",
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
          startedAtMs: 1_700_000_002_001,
        });
      }
      const beforePatch = events.length;
      harness.notify("item/fileChange/patchUpdated", {
        threadId: "thread-1",
        turnId: activeTurn.id,
        itemId: file.id,
        changes: changes(nextPaths),
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      const patchEvents = events.slice(beforePatch);

      expect(
        patchEvents.some(({ type }) => type === "resnapshot_required"),
      ).toBe(invalidates);
      if (!invalidates) {
        const current = (await handle.readCurrent()).snapshot;
        const fileItems = Object.values(current.itemsById).filter(
          (item) => item.semanticKind === "file_change",
        );
        expect(fileItems.map(({ sourceOrder }) => sourceOrder)).toEqual([0, 1]);
        expect(
          Object.values(current.itemsById).flatMap((item) =>
            item.semanticKind === "file_change" ? [item.path.text] : [],
          ),
        ).toEqual(nextPaths);
        expect(patchEvents).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "item_started" }),
            expect.objectContaining({ type: "turn_updated" }),
          ]),
        );
      }
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it("keeps the exact live snapshot ledger through tail growth and repeated replacements", async () => {
    const harness = new RpcHarness();
    const errors: unknown[] = [];
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      catalogModelPolicy,
      executionSettingsProvider(),
      undefined,
      undefined,
      unavailableCodexAgentToolCliEnvironmentProvider,
      new CodexFastModeSessionRegistry(),
      undefined,
      (error) => errors.push(error),
    );
    const handle = await attachIdle(harness, target);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const activeTurn = {
      ...nativeTurn(1),
      items: [],
      rootTurnId: null,
      itemsView: "notLoaded" as const,
      status: "inProgress" as const,
      completedAt: null,
    };
    const file = {
      type: "fileChange" as const,
      id: "file-ledger",
      changes: [
        {
          path: "src/a.ts",
          kind: { type: "update" as const, move_path: null },
          diff: "+initial\n",
        },
      ],
      status: "inProgress" as const,
    };
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: activeTurn,
    });
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: activeTurn.id,
      item: file,
      startedAtMs: 1_700_000_002_000,
    });
    harness.notify("item/fileChange/patchUpdated", {
      threadId: "thread-1",
      turnId: activeTurn.id,
      itemId: file.id,
      changes: [
        file.changes[0],
        {
          path: "src/b.ts",
          kind: { type: "add" as const },
          diff: "+tail\n",
        },
      ],
    });
    harness.notify("thread/status/changed", {
      threadId: "thread-1",
      status: { type: "active", activeFlags: [] },
    });
    for (let index = 0; index < 64; index += 1) {
      harness.notify("item/fileChange/patchUpdated", {
        threadId: "thread-1",
        turnId: activeTurn.id,
        itemId: file.id,
        changes: [
          { ...file.changes[0], diff: `+replacement-${index}\n` },
          {
            path: "src/b.ts",
            kind: { type: "add" as const },
            diff: `+tail-${index}\n`,
          },
        ],
      });
      // Each active lifecycle boundary verifies the exact incremental byte
      // ledger before reinstalling the complete authoritative candidate.
      harness.notify("thread/status/changed", {
        threadId: "thread-1",
        status: { type: "active", activeFlags: [] },
      });
    }

    // This lifecycle install compares the incrementally maintained ledger to
    // the complete private snapshot before it can publish the new item.
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: activeTurn.id,
      item: {
        type: "agentMessage", moderation: null,
        id: "ledger-assistant",
        text: "",
        phase: "final_answer",
        memoryCitation: null,
        delivery: null,
        questions: null,
      },
      startedAtMs: 1_700_000_002_001,
    });

    expect(errors).toEqual([]);
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    const snapshot = (await handle.readCurrent()).snapshot;
    expect(
      Object.values(snapshot.itemsById).filter(
        ({ semanticKind }) => semanticKind === "file_change",
      ),
    ).toHaveLength(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([0, 20, 100, 217, 1_000])(
    "coalesces a delta storm independently of %i settled items",
    async (settledItemCount) => {
      const harness = new RpcHarness();
      const activeTurn = {
        ...nativeTurn(2),
        items: [
          {
            type: "agentMessage" as const, moderation: null,
            id: "storm-assistant",
            text: "",
            phase: "final_answer" as const,
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        ],
        status: "inProgress" as const,
        completedAt: null,
      };
      const settledTurn = {
        ...nativeTurn(1),
        items: Array.from({ length: settledItemCount }, (_, index) => ({
          ...nativeTurn(1).items[0]!,
          id: `settled-item-${index}`,
          content: [
            {
              type: "text" as const,
              text: `settled ${index}`,
              text_elements: [],
            },
          ],
        })),
      };
      const activeThread = nativeThread({
        status: { type: "active", activeFlags: [] },
        turns:
          settledItemCount === 0 ? [activeTurn] : [settledTurn, activeTurn],
      });
      const handle = (await driver(harness).attach(
        attachInput(),
      )) as CodexConversationHandle;
      const established = await establish(harness, handle, activeThread);
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      const callsBeforeStorm = harness.calls.length;

      for (let index = 0; index < 100; index += 1) {
        harness.notify("item/agentMessage/delta", {
          threadId: "thread-1",
          turnId: activeTurn.id,
          itemId: "storm-assistant",
          delta: "x",
        });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      expect(harness.calls).toHaveLength(callsBeforeStorm);
      expect(events).not.toContainEqual(
        expect.objectContaining({ type: "resnapshot_required" }),
      );
      expect(
        events.filter(
          (event) =>
            event.type === "item_updated" &&
            event.item.semanticKind === "assistant_message",
        ),
      ).toHaveLength(2);
      expect(
        Object.values((await handle.readCurrent()).snapshot.itemsById).find(
          ({ semanticKind }) => semanticKind === "assistant_message",
        ),
      ).toMatchObject({ markdown: { text: "x".repeat(100) } });
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it("publishes a correlated active-turn update after a steering user item", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
    };
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    const steeringClientId = codexClientUserMessageId({
      toolProvenanceKey,
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      backendInstanceId: instance.id,
      nativeThreadId: "thread-1",
      correlationAncestorThreadIds: [],
      applicationOperationId: "steer-operation",
      reconciliationToken: "steer-token",
    });

    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: {
        type: "userMessage",
        id: "steer-message",
        clientId: steeringClientId,
        content: [
          {
            type: "text",
            text: "clarification",
            text_elements: [],
          },
        ],
      },
      startedAtMs: 1_700_000_002_000,
    });

    const itemIndex = events.findIndex(
      (event) =>
        event.type === "item_completed" &&
        event.item.backendItemId !== undefined,
    );
    const updateIndex = events.findIndex(
      (event) => event.type === "turn_updated",
    );
    expect(itemIndex).toBeGreaterThanOrEqual(0);
    expect(updateIndex).toBeGreaterThan(itemIndex);
    expect(events[updateIndex]).toMatchObject({
      type: "turn_updated",
      turn: {
        status: "in_progress",
        completionCorrelations: ["steer-operation"],
      },
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("merges a partial terminal turn after its item identities were confirmed", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: unknown[] = [];
    established.subscribeFromNext((event) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
    };
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...startedTurn,
        status: "interrupted",
        completedAt: 1_700_000_003,
        items: [startedTurn.items[0]],
        rootTurnId: null,
        itemsView: "summary",
      },
    });

    const current = (await handle.readCurrent()).snapshot;
    const terminalTurn =
      current.turnsById[current.orderedBackendTurnIds.at(-1)!]!;
    expect(current.runState).toBe("idle");
    expect(terminalTurn).toMatchObject({
      status: "interrupted",
      endedBy: "interrupted",
    });
    expect(terminalTurn.orderedBackendItemIds).toHaveLength(1);
    expect(events).not.toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ type: "resnapshot_required" }),
      }),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not fabricate a streamed tool omitted by an interrupted terminal summary", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const startedTurn = {
      ...nativeTurn(1),
      items: [],
      rootTurnId: null,
      itemsView: "notLoaded" as const,
      status: "inProgress" as const,
      completedAt: null,
    };
    const provisionalCommand = {
      ...nativeCommandTurn(1).items[1],
      status: "inProgress" as const,
      aggregatedOutput: "partial output",
      exitCode: null,
      durationMs: null,
    };
    harness.notify("turn/started", {
      threadId: "thread-1",
      turn: startedTurn,
    });
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: startedTurn.id,
      item: provisionalCommand,
      startedAtMs: 1_700_000_002_000,
    });
    // Codex may announce transport-level idle before the interrupted terminal
    // summary. Idle alone is not item-retention evidence.
    harness.notify("thread/status/changed", {
      threadId: "thread-1",
      status: { type: "idle" },
    });
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...startedTurn,
        status: "interrupted",
        completedAt: 1_700_000_003,
        items: [],
        rootTurnId: null,
        itemsView: "summary",
      },
    });

    await vi.waitFor(() => {
      expect(events).toContainEqual({
        type: "resnapshot_required",
        reason: "contradictory_state",
      });
    });
    await expect(
      handle.locateTurn({
        matchesBackendTurnId: () => false,
        maximumTurnCandidates: 10,
      }),
    ).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "codex_history_reconciliation_required",
    });
    const unresolved = (await handle.readCurrent()).snapshot;
    expect(unresolved.runState).toBe("running");
    expect(
      Object.values(unresolved.itemsById).find(
        (item) => item.semanticKind === "command",
      ),
    ).toMatchObject({ status: "streaming" });
    expect(
      Object.values(unresolved.turnsById).find(
        (turn) => turn.backendTurnId === unresolved.activeBackendTurnId,
      ),
    ).toMatchObject({ status: "in_progress" });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("retries an authoritative snapshot when a history mutation races the resume response", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const updated = nativeThread({
      turns: [nativeTurn(0), nativeTurn(1)],
    });
    harness.enqueue(
      "thread/read",
      { thread: nativeThread() },
      { thread: updated },
    );
    harness.enqueue("thread/resume", resumeResult(), resumeResult(updated));
    harness.after("thread/resume", (receiptSequence) => {
      harness.notify(
        "turn/completed",
        { threadId: "thread-1", turn: nativeTurn(1) },
        receiptSequence + 1,
      );
    });
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(2);
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("replays paginated transcript notifications that race boundary hydration without resuming again", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const events: BackendConversationEvent[] = [];
    const active = {
      ...notLoadedTurn(1),
      status: "inProgress" as const,
      completedAt: null,
    };
    const activeThread = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    const agentItem = {
      type: "agentMessage" as const, moderation: null,
      id: "agent-during-hydration",
      text: "",
      phase: "commentary" as const,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        thread: activeThread,
        shells: [active, notLoadedTurn(0)],
      }),
    );
    harness.enqueue("thread/turns/list", {
      data: [active],
      nextCursor: "after-active",
      backwardsCursor: "turns-head",
    });
    harness.enqueue(
      "thread/items/list",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.notify("item/started", {
          threadId: "thread-1",
          turnId: active.id,
          item: agentItem,
          startedAtMs: 1_700_000_002_000,
        });
        activeHarness.notify("item/agentMessage/delta", {
          threadId: "thread-1",
          turnId: active.id,
          itemId: agentItem.id,
          delta: "during hydration",
        });
        return paginatedItems(1);
      },
      paginatedItems(0),
    );

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    harness.notify("item/agentMessage/delta", {
      threadId: "thread-1",
      turnId: active.id,
      itemId: agentItem.id,
      delta: " and gap",
    });
    const unsubscribe = established.subscribeFromNext(({ event }) =>
      events.push(event),
    );
    await vi.waitFor(async () => {
      const assistant = Object.values(
        (await handle.readCurrent()).snapshot.itemsById,
      ).find(({ semanticKind }) => semanticKind === "assistant_message");
      expect(assistant).toMatchObject({
        semanticKind: "assistant_message",
        markdown: { text: "during hydration and gap" },
      });
    });

    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);
    expect(
      events
        .filter(({ type }) =>
          ["item_started", "turn_updated", "item_updated"].includes(type),
        )
        .map(({ type }) => type),
    ).toEqual(["item_started", "turn_updated", "item_updated", "item_updated"]);
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );

    unsubscribe();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("fails paginated establishment retryably when an undecodable notification races boundary hydration", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const thread = paginatedThread();
    const resumed = paginatedResumeResult({ shells: [notLoadedTurn(0)] });
    harness.enqueue("thread/read", { thread });
    harness.enqueue("thread/resume", resumed);
    harness.enqueue("thread/items/list", paginatedItems(0));
    harness.after("thread/items/list", () => {
      harness.notifyUndecodable("turn/started", thread.id);
    });

    await expect(
      handle.establishProjection({
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "codex_paginated_catch_up_unavailable",
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("fails paginated establishment retryably when its bounded catch-up journal overflows", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const thread = paginatedThread();
    const resumed = paginatedResumeResult({ shells: [notLoadedTurn(0)] });
    harness.enqueue("thread/read", { thread });
    harness.enqueue("thread/resume", resumed);
    harness.enqueue(
      "thread/items/list",
      (_params: unknown, activeHarness: RpcHarness) => {
        for (let index = 0; index < 1_001; index += 1) {
          activeHarness.notify("thread/status/changed", {
            threadId: thread.id,
            status: { type: "active", activeFlags: [] },
          });
        }
        return paginatedItems(0);
      },
    );

    await expect(
      handle.establishProjection({
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "codex_paginated_catch_up_unavailable",
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("discards catch-up overflow that the paginated resume boundary supersedes", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const thread = paginatedThread();
    harness.enqueue("thread/read", { thread });
    harness.after("thread/read", () => {
      for (let index = 0; index < 1_001; index += 1) {
        harness.notify("thread/status/changed", {
          threadId: thread.id,
          status: { type: "active", activeFlags: [] },
        });
      }
    });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({ shells: [notLoadedTurn(0)] }),
    );
    harness.enqueue("thread/items/list", paginatedItems(0));

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: BackendConversationEvent[] = [];
    const unsubscribe = established.subscribeFromNext(({ event }) =>
      events.push(event),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "resnapshot_required" }),
    );
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);

    unsubscribe();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("retries establishment when an attributable undecodable notification races the resume receipt", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const thread = nativeThread();
    harness.enqueue("thread/read", { thread }, { thread });
    harness.enqueue(
      "thread/resume",
      resumeResult(thread),
      resumeResult(thread),
    );
    harness.after("thread/resume", () => {
      harness.notifyUndecodable("turn/started", thread.id);
    });

    await expect(
      handle.establishProjection({
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ snapshot: { runState: "idle" } });
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(2);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("refuses pagination evidence without publishing a partial legacy projection", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", {
      ...resumeResult(),
      initialTurnsPage: {
        data: [{ ...nativeTurn(0), items: [], itemsView: "notLoaded" }],
        nextCursor: null,
        backwardsCursor: "older-turns",
      },
      turnsBackwardsCursor: "older-turns",
      itemsBackwardsCursor: null,
    });

    await expect(
      handle.establishProjection({
        signal: new AbortController().signal,
      }),
    ).rejects.toSatisfy(
      (error: unknown) => (
        expectBackendError(
          error,
          "incompatible_protocol",
          "codex_history_incomplete",
        ),
        true
      ),
    );
    await expect(handle.history({ limit: 1 })).rejects.toMatchObject({
      category: "invalid_state",
      backendCode: "codex_history_not_established",
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("attaches, pages, submits, and stops beyond the former cumulative history ceilings without rereading", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const handle = await attachIdle(harness, target);
    const overLimit = overLimitNativeThread();
    expect(serializedUtf8Bytes(overLimit)).toBeGreaterThan(14 * 1024 * 1024);
    const established = await establish(harness, handle, overLimit);
    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(10);
    const older = await handle.history({
      limit: 500,
      cursor: established.history.previousCursor,
    });
    expect(older.orderedBackendTurnIds).toHaveLength(500);

    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1_001),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const submitted = await handle.submit({
      applicationOperationId: "large-history-submit",
      source: { kind: "user" },
      mutationId: "large-history-submit-mutation",
      reconciliationToken: "large-history-submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "continue",
    });
    harness.enqueue("turn/interrupt", {});
    await handle.interrupt({
      applicationOperationId: "large-history-stop",
      deadlineAt: Date.now() + 30_000,
    });

    expect(
      harness.calls.filter(({ method }) => method === "thread/read"),
    ).toHaveLength(1);
    expect(
      harness.calls.filter(({ method }) => method === "thread/resume"),
    ).toHaveLength(1);
    expect(
      harness.calls.some(
        ({ method }) =>
          method === "thread/turns/list" || method === "thread/items/list",
      ),
    ).toBe(false);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    harness.enqueue(
      "thread/read",
      { thread: { ...overLimit, turns: [] } },
      { thread: overLimit },
    );
    const detached = await readConversationHistory(target, attachInput());
    expect(detached.snapshot.orderedBackendTurnIds).toHaveLength(10);
    expect(
      harness.calls.some(
        ({ method }) =>
          method === "thread/turns/list" || method === "thread/items/list",
      ),
    ).toBe(false);
  }, 30_000);

  it("projects disconnect and replacement-generation lifecycle without stale idle or usage", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: unknown[] = [];
    established.subscribeFromNext((event) => events.push(event));
    harness.notify("thread/tokenUsage/updated", {
      threadId: "thread-1",
      turnId: "turn-0",
      tokenUsage: {
        total: {
          totalTokens: 1,
          inputTokens: 1,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        },
        last: {
          totalTokens: 1,
          inputTokens: 1,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 100,
      },
    });
    harness.lifecycle("unavailable", 1);
    expect((await handle.readCurrent()).snapshot.runState).toBe("disconnected");
    harness.lifecycle("ready", 2);
    const current = await handle.readCurrent();
    expect(current.snapshot.runState).toBe("reconciling");
    expect(current.usage).toEqual({});
    expect(await handle.usage()).toEqual({});
    await expect(handle.history({ limit: 1 })).rejects.toMatchObject({
      backendCode: "codex_history_reconciliation_required",
      retryable: true,
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: { type: "run_state_changed", state: "disconnected" },
        }),
        expect.objectContaining({
          event: { type: "run_state_changed", state: "reconciling" },
        }),
        expect.objectContaining({
          event: {
            type: "resnapshot_required",
            reason: "sequence_gap",
          },
        }),
      ]),
    );
    const replacement = nativeThread();
    harness.enqueue("thread/read", { thread: replacement });
    harness.enqueue("thread/resume", resumeResult(replacement));
    const reestablished = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(reestablished.snapshot).toEqual(established.snapshot);
    expect(new Set(reestablished.snapshot.orderedBackendTurnIds).size).toBe(
      reestablished.snapshot.orderedBackendTurnIds.length,
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("signals each newer ready generation to a raw observer during a replacement read", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const reconnects: AbortSignal[] = [];
    handle.subscribe(event => {
      if (event.type === "resnapshot_required" && event.reason === "sequence_gap" && handle.projectionReconnectLifetime) {
        reconnects.push(handle.projectionReconnectLifetime);
      }
    });
    expect(handle.projectionReconnectLifetime).toBeUndefined();
    await establish(harness, handle);
    expect(reconnects).toHaveLength(0);

    harness.lifecycle("unavailable", 1);
    harness.lifecycle("ready", 2);
    harness.lifecycle("ready", 2);
    const second = handle.projectionReconnectLifetime;
    expect(second?.aborted).toBe(false);
    expect(reconnects).toEqual([second]);

    harness.after("thread/read", () => harness.lifecycle("ready", 3));
    await expect(establish(harness, handle)).rejects.toMatchObject({ backendCode: "codex_generation_changed" });
    const third = handle.projectionReconnectLifetime;
    expect(second?.aborted).toBe(true);
    expect(third?.aborted).toBe(false);
    expect(reconnects).toEqual([second, third]);
    harness.lifecycle("unavailable", 3);
    harness.lifecycle("ready", 3);
    expect(third?.aborted).toBe(true);
    expect(handle.projectionReconnectLifetime).toBeUndefined();
    expect(reconnects).toHaveLength(2);

    harness.lifecycle("ready", 4);
    const fourth = handle.projectionReconnectLifetime;
    expect(fourth?.aborted).toBe(false);
    await handle.close();
    expect(fourth?.aborted).toBe(true);
    expect(handle.projectionReconnectLifetime).toBeUndefined();
  });

  it("classifies a transport failure after the resume snapshot as a retryable projection read", async () => {
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry();
    const handle = await attachIdle(harness, driver(harness, connection, undefined, undefined, undefined, goals));
    const failure = new CodexRpcDeliveryError({
      code: "carrier_closed", delivery: "not_sent", generation: 1, method: "thread/goal/get",
    });
    vi.spyOn(goals, "refresh").mockRejectedValueOnce(failure);
    await expect(establish(harness, handle)).rejects.toMatchObject({
      category: "unavailable", retryable: true, backendCode: "carrier_closed", cause: failure,
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("makes projection subscriptions one-shot and rejects stale subscription closures", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const first = await establish(harness, handle);
    const unsubscribe = first.subscribeFromNext(() => undefined);
    expect(() => first.subscribeFromNext(() => undefined)).toThrow(
      expect.objectContaining({
        backendCode: "codex_projection_subscription_claimed",
      }),
    );
    unsubscribe();
    const second = await establish(harness, handle);
    expect(() => first.subscribeFromNext(() => undefined)).toThrow(
      expect.objectContaining({
        backendCode: "codex_projection_subscription_claimed",
      }),
    );
    second.subscribeFromNext(() => undefined)();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("submits and steers 256 KiB input with durable correlation and conversation controls", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle);
    const events: unknown[] = [];
    established.subscribeFromNext((event) => events.push(event));
    harness.enqueue("thread/read", { thread: nativeThread() });
    const retryAnchor = await handle.captureSubmissionRetryAnchor();
    expect(retryAnchor).toMatch(/^codex-retry-anchor:/u);

    harness.enqueue("turn/start", () => {
      return {
        turn: {
          ...nativeTurn(1),
          items: [],
          rootTurnId: null,
          itemsView: "notLoaded",
          status: "inProgress",
          completedAt: null,
        },
      };
    });
    const submitted = await handle.submit({
      applicationOperationId: "submit-operation",
      source: { kind: "user" },
      mutationId: "mutation",
      reconciliationToken: "submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: largeDirectInputText,
    });
    expect(submitted).toMatchObject({
      accepted: true,
      reconciliationToken: "submit-token",
      completionCorrelation: "submit-operation",
      backendTurnId: expect.any(String),
    });
    const startCall = harness.calls.find(
      ({ method }) => method === "turn/start",
    );
    expect(startCall?.params).toMatchObject({
      threadId: "thread-1",
      clientUserMessageId: codexClientUserMessageId({
        toolProvenanceKey,
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        backendInstanceId: instance.id,
        nativeThreadId: "thread-1",
        correlationAncestorThreadIds: [],
        applicationOperationId: "submit-operation",
        reconciliationToken: "submit-token",
      }),
      input: [{ type: "text", text: largeDirectInputText, text_elements: [] }],
      model: "gpt-5.6",
      effort: "low",
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });

    harness.enqueue("turn/steer", (params: unknown) => ({
      turnId: (params as { expectedTurnId: string }).expectedTurnId,
    }));
    const steerInput = {
      applicationOperationId: "steer-operation",
      mutationId: "mutation-2",
      reconciliationToken: "steer-token",
      target: { kind: "turn" as const, turnId: submitted.backendTurnId! },
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: largeDirectInputText,
    };
    // The response only admits the input to Codex's pending input.
    await expect(handle.steer(steerInput)).resolves.toMatchObject({
      status: "pending_materialization",
      reconciliationToken: "steer-token",
      backendTurnId: submitted.backendTurnId,
    });
    harness.notify("item/started", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: {
        type: "userMessage",
        id: "steer-message",
        clientId: codexClientUserMessageId({
          toolProvenanceKey,
          tenantId: scope.tenantId,
          principalId: scope.principalId,
          backendInstanceId: instance.id,
          nativeThreadId: "thread-1",
          correlationAncestorThreadIds: [],
          applicationOperationId: "steer-operation",
          reconciliationToken: "steer-token",
        }),
        content: [{ type: "text", text: largeDirectInputText, text_elements: [] }],
      },
      startedAtMs: 1_700_000_002_000,
    });
    // Its exact item proves consumption without another provider call.
    await expect(handle.steer(steerInput)).resolves.toMatchObject({
      status: "accepted",
      reconciliationToken: "steer-token",
      backendTurnId: submitted.backendTurnId,
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/steer"),
    ).toHaveLength(1);
    // Several later Steers wait in the turn's pending input at once; each
    // resolves only on its own exact item, in any order.
    const laterSteers = ["later-1", "later-2", "later-3"].map((label) => ({
      ...steerInput,
      applicationOperationId: `steer-${label}`,
      mutationId: `mutation-${label}`,
      reconciliationToken: `steer-${label}-token`,
      text: `clarification ${label}`,
    }));
    for (const input of laterSteers) {
      harness.enqueue("turn/steer", (params: unknown) => ({
        turnId: (params as { expectedTurnId: string }).expectedTurnId,
      }));
      await expect(handle.steer(input)).resolves.toMatchObject({
        status: "pending_materialization",
        reconciliationToken: input.reconciliationToken,
      });
    }
    const materialize = (input: (typeof laterSteers)[number]) =>
      harness.notify("item/started", {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          type: "userMessage",
          id: `${input.applicationOperationId}-message`,
          clientId: codexClientUserMessageId({
            toolProvenanceKey,
            tenantId: scope.tenantId,
            principalId: scope.principalId,
            backendInstanceId: instance.id,
            nativeThreadId: "thread-1",
            correlationAncestorThreadIds: [],
            applicationOperationId: input.applicationOperationId,
            reconciliationToken: input.reconciliationToken,
          }),
          content: [{ type: "text", text: input.text, text_elements: [] }],
        },
        startedAtMs: 1_700_000_002_500,
      });
    materialize(laterSteers[1]!);
    await vi.waitFor(async () =>
      expect(await handle.steer(laterSteers[1]!)).toMatchObject({ status: "accepted" }),
    );
    await expect(handle.steer(laterSteers[0]!)).resolves.toMatchObject({ status: "pending_materialization" });
    await expect(handle.steer(laterSteers[2]!)).resolves.toMatchObject({ status: "pending_materialization" });
    materialize(laterSteers[0]!);
    materialize(laterSteers[2]!);
    for (const input of laterSteers) {
      await vi.waitFor(async () =>
        expect(await handle.steer(input)).toMatchObject({ status: "accepted" }),
      );
    }
    expect(
      harness.calls.filter(({ method }) => method === "turn/steer"),
    ).toHaveLength(4);
    harness.enqueue("turn/interrupt", {});
    const interruptInput = {
      applicationOperationId: "interrupt-operation",
      deadlineAt: Date.now() + 30_000,
    };
    await handle.interrupt(interruptInput);
    await handle.interrupt(interruptInput);
    expect(
      harness.calls.filter(({ method }) => method === "turn/interrupt"),
    ).toHaveLength(1);
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/name/set", {});
    await expect(
      handle.perform({
        applicationOperationId: "rename-operation",
        action: "rename",
        title: "Renamed",
      }),
    ).resolves.toEqual({ accepted: true });
    harness.enqueue("thread/compact/start", {});
    await expect(
      handle.perform({
        applicationOperationId: "compact-operation",
        action: "compact",
      }),
    ).resolves.toEqual({ accepted: true });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: expect.objectContaining({ type: "turn_started" }),
        }),
        expect.objectContaining({
          event: {
            type: "run_state_changed",
            state: "running",
            activeBackendTurnId: expect.any(String),
          },
        }),
        expect.objectContaining({
          event: expect.objectContaining({
            type: "run_state_changed",
            state: "stopping",
          }),
        }),
      ]),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not overwrite terminal idle when a turn completes before the interrupt receipt", async () => {
    const harness = new RpcHarness();
    const activeTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [activeTurn],
    });
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle, activeThread);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const input = {
      applicationOperationId: "interrupt-completion-wins",
      deadlineAt: Date.now() + 30_000,
    };
    harness.enqueue("turn/interrupt", () => {
      harness.notify("turn/completed", {
        threadId: activeThread.id,
        turn: {
          ...activeTurn,
          status: "interrupted",
          completedAt: 1_700_000_003,
          durationMs: 2_000,
        },
      });
      return {};
    });

    await expect(handle.interrupt(input)).resolves.toBeUndefined();

    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "run_state_changed", state: "stopping" }),
    );
    expect(events.at(-1)).toEqual({
      type: "run_state_changed",
      state: "idle",
    });
    const current = (await handle.readCurrent()).snapshot;
    expect(current.runState).toBe("idle");
    expect(current).not.toHaveProperty("activeBackendTurnId");

    await expect(handle.interrupt(input)).resolves.toBeUndefined();
    await expect(handle.reconcileInterrupt(input)).resolves.toEqual({
      outcome: "accepted",
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/interrupt"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("publishes stopping before terminal idle when the interrupt receipt wins", async () => {
    const harness = new RpcHarness();
    const activeTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [activeTurn],
    });
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle, activeThread);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.enqueue("turn/interrupt", {});

    await handle.interrupt({
      applicationOperationId: "interrupt-receipt-wins",
      deadlineAt: Date.now() + 30_000,
    });

    expect(events.at(-1)).toEqual({
      type: "run_state_changed",
      state: "stopping",
      activeBackendTurnId: established.snapshot.activeBackendTurnId,
    });
    harness.notify("turn/completed", {
      threadId: activeThread.id,
      turn: {
        ...activeTurn,
        status: "interrupted",
        completedAt: 1_700_000_003,
        durationMs: 2_000,
      },
    });
    const stoppingIndex = events.findIndex(
      (event) =>
        event.type === "run_state_changed" && event.state === "stopping",
    );
    const idleIndex = events.findIndex(
      (event) => event.type === "run_state_changed" && event.state === "idle",
    );
    expect(stoppingIndex).toBeGreaterThanOrEqual(0);
    expect(idleIndex).toBeGreaterThan(stoppingIndex);
    expect((await handle.readCurrent()).snapshot.runState).toBe("idle");

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("settles an interrupted paginated turn directly without emitting stale stopping or reading history", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const activeTurn = {
      ...notLoadedTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        thread: activeThread,
        shells: [activeTurn, notLoadedTurn(0)],
      }),
    );
    harness.enqueue("thread/turns/list", {
      data: [activeTurn],
      nextCursor: "after-active",
      backwardsCursor: "turns-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(1), paginatedItems(0));
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const turnsListCallsBeforeInterrupt = harness.calls.filter(
      ({ method }) => method === "thread/turns/list",
    ).length;
    const itemsListCallsBeforeInterrupt = harness.calls.filter(
      ({ method }) => method === "thread/items/list",
    ).length;
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const completedTurn = {
      ...activeTurn,
      status: "interrupted" as const,
      completedAt: 1_700_000_003,
      durationMs: 2_000,
    };
    // The hydration snapshot is not current control authority. Stop performs
    // one fresh metadata/shell read when no live turn notification was seen.
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue("thread/turns/list", { data: [activeTurn], nextCursor: null, backwardsCursor: null });
    harness.enqueue("turn/interrupt", () => {
      harness.notify("turn/completed", {
        threadId: activeThread.id,
        turn: completedTurn,
      });
      return {};
    });

    await handle.interrupt({
      applicationOperationId: "interrupt-queued-completion",
      deadlineAt: Date.now() + 30_000,
    });

    await vi.waitFor(async () => {
      expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
    });
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "run_state_changed", state: "stopping" }),
    );
    expect(events.at(-1)).toEqual({
      type: "run_state_changed",
      state: "idle",
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/turns/list"),
    ).toHaveLength(turnsListCallsBeforeInterrupt + 1);
    expect(
      harness.calls.filter(({ method }) => method === "thread/items/list"),
    ).toHaveLength(itemsListCallsBeforeInterrupt);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("converges a paginated interrupted completion after publishing stopping without history RPCs", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const activeTurn = {
      ...notLoadedTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = paginatedThread({
      status: { type: "active", activeFlags: [] },
    });
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue(
      "thread/resume",
      paginatedResumeResult({
        thread: activeThread,
        shells: [activeTurn, notLoadedTurn(0)],
      }),
    );
    harness.enqueue("thread/turns/list", {
      data: [activeTurn],
      nextCursor: "after-active",
      backwardsCursor: "turns-head",
    });
    harness.enqueue("thread/items/list", paginatedItems(1), paginatedItems(0));
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const turnsListCallsBeforeInterrupt = harness.calls.filter(
      ({ method }) => method === "thread/turns/list",
    ).length;
    const itemsListCallsBeforeInterrupt = harness.calls.filter(
      ({ method }) => method === "thread/items/list",
    ).length;
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue("thread/turns/list", { data: [activeTurn], nextCursor: null, backwardsCursor: null });
    harness.enqueue("turn/interrupt", {});

    await handle.interrupt({
      applicationOperationId: "interrupt-deferred-completion",
      deadlineAt: Date.now() + 30_000,
    });

    expect(events.at(-1)).toEqual({
      type: "run_state_changed",
      state: "stopping",
      activeBackendTurnId: established.snapshot.activeBackendTurnId,
    });
    harness.notify("turn/completed", {
      threadId: activeThread.id,
      turn: {
        ...activeTurn,
        status: "interrupted" as const,
        completedAt: 1_700_000_003,
        durationMs: 2_000,
      },
    });
    await vi.waitFor(async () => {
      expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
    });
    const stoppingIndex = events.findIndex(
      (event) =>
        event.type === "run_state_changed" && event.state === "stopping",
    );
    const idleIndex = events.findIndex(
      (event) => event.type === "run_state_changed" && event.state === "idle",
    );
    expect(stoppingIndex).toBeGreaterThanOrEqual(0);
    expect(idleIndex).toBeGreaterThan(stoppingIndex);
    expect(
      harness.calls.filter(({ method }) => method === "thread/turns/list"),
    ).toHaveLength(turnsListCallsBeforeInterrupt + 1);
    expect(
      harness.calls.filter(({ method }) => method === "thread/items/list"),
    ).toHaveLength(itemsListCallsBeforeInterrupt);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not label a replacement active turn as stopping", async () => {
    const harness = new RpcHarness();
    const interruptedTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [interruptedTurn],
    });
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle, activeThread);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const replacementTurn = {
      ...nativeTurn(2),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    harness.enqueue("turn/interrupt", () => {
      harness.notify("turn/completed", {
        threadId: activeThread.id,
        turn: {
          ...interruptedTurn,
          status: "interrupted",
          completedAt: 1_700_000_003,
          durationMs: 2_000,
        },
      });
      harness.notify("turn/started", {
        threadId: activeThread.id,
        turn: replacementTurn,
      });
      return {};
    });
    const input = {
      applicationOperationId: "interrupt-replacement-turn",
      deadlineAt: Date.now() + 30_000,
    };

    await handle.interrupt(input);

    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "run_state_changed", state: "stopping" }),
    );
    expect(events.at(-1)).toEqual({
      type: "run_state_changed",
      state: "running",
      activeBackendTurnId: codexBackendTurnId(
        activeThread.id,
        replacementTurn.id,
      ),
    });
    expect((await handle.readCurrent()).snapshot).toMatchObject({
      runState: "running",
      activeBackendTurnId: codexBackendTurnId(
        activeThread.id,
        replacementTurn.id,
      ),
    });
    await expect(handle.interrupt(input)).resolves.toBeUndefined();
    await expect(handle.reconcileInterrupt(input)).resolves.toEqual({
      outcome: "accepted",
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/interrupt"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("does not publish stopping after the projection invalidates during interrupt", async () => {
    const harness = new RpcHarness();
    const activeTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [activeTurn],
    });
    const handle = await attachIdle(harness);
    const established = await establish(harness, handle, activeThread);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    harness.enqueue("turn/interrupt", () => {
      harness.notify("error", {
        threadId: activeThread.id,
        turnId: activeTurn.id,
        willRetry: false,
        error: {
          message: "The turn failed while interrupting.",
          codexErrorInfo: null,
          additionalDetails: null,
        },
      });
      return {};
    });
    const input = {
      applicationOperationId: "interrupt-invalidated-projection",
      deadlineAt: Date.now() + 30_000,
    };

    await expect(handle.interrupt(input)).resolves.toBeUndefined();

    expect(events).toEqual([
      { type: "run_state_changed", state: "reconciling" },
      { type: "resnapshot_required", reason: "contradictory_state" },
    ]);
    await expect(handle.interrupt(input)).resolves.toBeUndefined();
    await expect(handle.reconcileInterrupt(input)).resolves.toEqual({
      outcome: "accepted",
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/interrupt"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("sends signed context, untouched prompt, and native skill as ordered structured input", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    const path = "/private/codex/skills/review/SKILL.md";
    harness.enqueue("skills/list", {
      data: [
        {
          cwd: "/workspace",
          skills: [
            {
              name: "review",
              description: "Review changes",
              path,
              scope: "user",
              enabled: true,
            },
          ],
          errors: [],
        },
      ],
    });
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });

    await handle.submit({
      applicationOperationId: "skill-submit-operation",
      source: { kind: "user" },
      mutationId: "skill-submit-mutation",
      reconciliationToken: "skill-submit-token",
      taskContexts: [],
      contextExcerpts: [
        {
          id: "6757ef12-f5d9-4c31-80c6-4d7460b4ebbd",
          excerpt: "return legacyValue;",
          note: "Replace this legacy path.",
          source: {
            kind: "conversation_message",
            itemId: "normalized-assistant-item-1",
            itemRevision: 5,
          },
          locator: {
            kind: "text_quote",
            prefix: "Before ",
            suffix: " after.",
          },
        },
      ],
      attachments: [stagedAttachment],
      selectedSkillId: codexSkillId("review", path),
      text: renderTaskContextsForModel([taskContext], "please inspect"),
    });

    expect(
      harness.calls.find(({ method }) => method === "skills/list")?.params,
    ).toEqual({ cwds: ["/workspace"], forceReload: true });
    const turnStart = harness.calls.find(
      ({ method }) => method === "turn/start",
    )?.params as {
      readonly clientUserMessageId: string;
      readonly input: readonly {
        readonly type: string;
        readonly text?: string;
        readonly text_elements?: readonly unknown[];
        readonly name?: string;
        readonly path?: string;
      }[];
    };
    expect(turnStart.input).toHaveLength(4);
    expect(turnStart.input[0]).toEqual({
      type: "skill",
      name: "review",
      path,
    });
    expect(
      inspectStagedAttachmentManifest(turnStart.input[1]!.text!, {
        key: toolProvenanceKey,
        correlation: turnStart.clientUserMessageId,
      }),
    ).toMatchObject({
      type: "authenticated",
      attachments: [
        {
          id: stagedAttachment.id,
          fileName: stagedAttachment.fileName,
          kind: "file",
        },
      ],
    });
    expect(
      inspectCodexContextExcerptCarrier(turnStart.input[2]!.text!, {
        toolProvenanceKey,
        clientUserMessageId: turnStart.clientUserMessageId,
      }),
    ).toMatchObject({
      type: "authenticated",
      contextExcerpts: [
        expect.objectContaining({
          excerpt: "return legacyValue;",
          note: "Replace this legacy path.",
        }),
      ],
    });
    expect(turnStart.input[3]).toEqual({
      type: "text",
      text: renderTaskContextsForModel([taskContext], "please inspect"),
      text_elements: [],
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    ["with text", "please inspect", true],
    ["without text", "", false],
    ["with whitespace-only text", " \n ", false],
  ] as const)(
    "resolves a selected skill immediately before submit %s and sends native structured input",
    async (_label, text, includesText) => {
      const harness = new RpcHarness();
      const handle = await attachIdle(harness);
      await establish(harness, handle);
      const path = "/private/codex/skills/review/SKILL.md";
      harness.enqueue("skills/list", {
        data: [
          {
            cwd: "/workspace",
            skills: [
              {
                name: "review",
                description: "Review changes",
                path,
                scope: "user",
                enabled: true,
              },
            ],
            errors: [],
          },
        ],
      });
      harness.enqueue("turn/start", {
        turn: {
          ...nativeTurn(1),
          items: [],
          rootTurnId: null,
          itemsView: "notLoaded",
          status: "inProgress",
          completedAt: null,
        },
      });

      await handle.submit({
        applicationOperationId: `skill-submit-${_label}`,
        source: { kind: "user" },
        mutationId: `skill-submit-${_label}`,
        reconciliationToken: `skill-submit-${_label}`,
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        selectedSkillId: codexSkillId("review", path),
        text,
      });

      expect(
        harness.calls.find(({ method }) => method === "turn/start")?.params,
      ).toMatchObject({
        input: [
          { type: "skill", name: "review", path },
          ...(includesText ? [{ type: "text", text, text_elements: [] }] : []),
        ],
      });
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await handle.close();
    },
  );

  it("rejects a selected system skill before sending a native turn", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    const path = "/private/codex/skills/.system/skill-creator/SKILL.md";
    harness.enqueue("skills/list", {
      data: [
        {
          cwd: "/workspace",
          skills: [
            {
              name: "skill-creator",
              description: "Create Codex skills",
              path,
              scope: "system",
              enabled: true,
            },
          ],
          errors: [],
        },
      ],
    });

    await expect(
      handle.submit({
        applicationOperationId: "system-skill-submit-operation",
        source: { kind: "user" },
        mutationId: "system-skill-submit-mutation",
        reconciliationToken: "system-skill-submit-token",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        selectedSkillId: codexSkillId("skill-creator", path),
        text: "Use the selected skill",
      }),
    ).rejects.toMatchObject({
      category: "rejected",
      backendCode: "codex_skill_unavailable",
    });
    expect(harness.calls.some(({ method }) => method === "turn/start")).toBe(
      false,
    );

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rejects a stale hidden OpenAI skill selection before sending a native turn", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    const path = "/private/plugins/visualize/visualize/SKILL.md";
    harness.enqueue("skills/list", {
      data: [
        {
          cwd: "/workspace",
          skills: [
            {
              name: "visualize:visualize",
              description: "Create a visualization",
              path,
              scope: "user",
              enabled: true,
            },
          ],
          errors: [],
        },
      ],
    });

    await expect(
      handle.submit({
        applicationOperationId: "hidden-skill-submit-operation",
        source: { kind: "user" },
        mutationId: "hidden-skill-submit-mutation",
        reconciliationToken: "hidden-skill-submit-token",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        selectedSkillId: codexSkillId("visualize:visualize", path),
        text: "Use the selected skill",
      }),
    ).rejects.toMatchObject({
      category: "rejected",
      backendCode: "codex_skill_unavailable",
    });
    expect(harness.calls.some(({ method }) => method === "turn/start")).toBe(
      false,
    );

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("omits an empty native text part for an excerpt-only submission", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });

    await handle.submit({
      applicationOperationId: "excerpt-only-submit-operation",
      source: { kind: "user" },
      mutationId: "excerpt-only-submit-mutation",
      reconciliationToken: "excerpt-only-submit-token",
      taskContexts: [],
      contextExcerpts: [
        {
          id: "daac8c45-363a-40be-8626-3994a54da854",
          excerpt: "const legacyValue = readLegacy();",
          note: "Replace this path.",
          source: {
            kind: "workspace_file",
            rootId: "primary",
            path: "src/value.ts",
            revision: "revision-3",
          },
          locator: { kind: "line_range", startLine: 12, endLine: 12 },
        },
      ],
      attachments: [],
      text: "",
    });

    const turnStart = harness.calls.find(
      ({ method }) => method === "turn/start",
    )?.params as {
      readonly clientUserMessageId: string;
      readonly input: readonly {
        readonly type: string;
        readonly text?: string;
      }[];
    };
    expect(turnStart.input).toHaveLength(1);
    expect(
      inspectCodexContextExcerptCarrier(turnStart.input[0]!.text!, {
        toolProvenanceKey,
        clientUserMessageId: turnStart.clientUserMessageId,
      }),
    ).toMatchObject({
      type: "authenticated",
      contextExcerpts: [
        expect.objectContaining({ note: "Replace this path." }),
      ],
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("omits an empty native text part for excerpt-only steering", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const submitted = await handle.submit({
      applicationOperationId: "excerpt-only-steer-submit-operation",
      source: { kind: "user" },
      mutationId: "excerpt-only-steer-submit-mutation",
      reconciliationToken: "excerpt-only-steer-submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "Start the work.",
    });
    harness.enqueue("turn/steer", { turnId: "turn-1" });

    await handle.steer({
      applicationOperationId: "excerpt-only-steer-operation",
      mutationId: "excerpt-only-steer-mutation",
      reconciliationToken: "excerpt-only-steer-token",
      target: { kind: "turn", turnId: submitted.backendTurnId! },
      taskContexts: [],
      contextExcerpts: [
        {
          id: "004dbbb3-f00a-4dbe-b341-c8070b1e32f5",
          excerpt: "return legacyValue;",
          note: "Apply this clarification.",
          source: {
            kind: "conversation_message",
            itemId: "normalized-user-item-2",
            itemRevision: 6,
          },
          locator: {
            kind: "text_quote",
            prefix: "Earlier: ",
            suffix: " Continue.",
          },
        },
      ],
      attachments: [],
      text: "",
    });

    const turnSteer = harness.calls.find(
      ({ method }) => method === "turn/steer",
    )?.params as {
      readonly clientUserMessageId: string;
      readonly input: readonly {
        readonly type: string;
        readonly text?: string;
      }[];
    };
    expect(turnSteer.input).toHaveLength(1);
    expect(
      inspectCodexContextExcerptCarrier(turnSteer.input[0]!.text!, {
        toolProvenanceKey,
        clientUserMessageId: turnSteer.clientUserMessageId,
      }),
    ).toMatchObject({
      type: "authenticated",
      contextExcerpts: [
        expect.objectContaining({ note: "Apply this clarification." }),
      ],
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("classifies only exact Codex stale-target Steer rejections for queue fallback", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const submitted = await handle.submit({
      applicationOperationId: "stale-steer-submit-operation",
      source: { kind: "user" },
      mutationId: "stale-steer-submit-mutation",
      reconciliationToken: "stale-steer-submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "Start the work.",
    });
    const staleCases = [
      {
        message: "no active turn to steer",
        backendCode: "codex_steer_no_active_turn",
      },
      {
        message: "expected active turn id `turn-1` but found `turn-2`",
        backendCode: "codex_steer_expected_turn_mismatch",
      },
    ] as const;

    for (const [index, expected] of staleCases.entries()) {
      harness.enqueue(
        "turn/steer",
        new CodexRpcRemoteError({
          code: -32600,
          message: expected.message,
          generation: 1,
          method: "turn/steer",
        }),
      );
      const rejected = await handle
        .steer({
          applicationOperationId: `stale-steer-operation-${index}`,
          mutationId: `stale-steer-mutation-${index}`,
          reconciliationToken: `stale-steer-token-${index}`,
          target: { kind: "turn", turnId: submitted.backendTurnId! },
          taskContexts: [],
          contextExcerpts: [],
          attachments: [],
          text: "Clarify the active work.",
        })
        .catch((error: unknown) => error);
      expect(rejected).toMatchObject({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        backendCode: expected.backendCode,
        steerRejectionReason: "target_no_longer_active",
      });
    }

    const genericCases = [
      {
        code: -32600,
        method: "turn/steer",
        message: "input must not be empty",
      },
      {
        code: -32600,
        method: "turn/steer",
        message: "expected active turn id `a` but found `b` extra",
      },
      {
        code: -32600,
        method: "turn/steer",
        message: "expected active turn id `a` but found `b\ncontinued`",
      },
      {
        code: -32602,
        method: "turn/steer",
        message: "no active turn to steer",
      },
      {
        code: -32600,
        method: "turn/start",
        message: "no active turn to steer",
      },
    ] as const;

    for (const [index, genericCase] of genericCases.entries()) {
      harness.enqueue(
        "turn/steer",
        new CodexRpcRemoteError({
          ...genericCase,
          generation: 1,
        }),
      );
      const generic = await handle
        .steer({
          applicationOperationId: `generic-steer-operation-${index}`,
          mutationId: `generic-steer-mutation-${index}`,
          reconciliationToken: `generic-steer-token-${index}`,
          target: { kind: "turn", turnId: submitted.backendTurnId! },
          taskContexts: [],
          contextExcerpts: [],
          attachments: [],
          text: "Still nonempty.",
        })
        .catch((error: unknown) => error);
      expect(generic).toMatchObject({
        category: "rejected",
        crossedSubmissionBoundary: false,
        backendCode: `codex_remote_${genericCase.code}`,
      });
      expect((generic as BackendError).steerRejectionReason).toBeUndefined();
    }

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rejects a fully empty submit before crossing the Codex boundary", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);

    await expect(
      handle.submit({
        applicationOperationId: "empty-submit-operation",
        source: { kind: "user" },
        mutationId: "empty-submit-mutation",
        reconciliationToken: "empty-submit-token",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: " \n ",
      }),
    ).rejects.toMatchObject({ backendCode: "codex_submission_empty" });
    expect(harness.calls.some(({ method }) => method === "turn/start")).toBe(
      false,
    );

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("sends trims-to-empty skill steering as one native structured input", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const submitted = await handle.submit({
      applicationOperationId: "skill-steer-start",
      source: { kind: "user" },
      mutationId: "skill-steer-start",
      reconciliationToken: "skill-steer-start",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "start",
    });
    const path = "/private/codex/skills/review/SKILL.md";
    harness.enqueue("skills/list", {
      data: [
        {
          cwd: "/workspace",
          skills: [
            {
              name: "review",
              description: "Review changes",
              path,
              scope: "user",
              enabled: true,
            },
          ],
          errors: [],
        },
      ],
    });
    harness.enqueue("turn/steer", { turnId: "turn-1" });

    await handle.steer({
      applicationOperationId: "skill-steer-operation",
      mutationId: "skill-steer-mutation",
      reconciliationToken: "skill-steer-token",
      target: { kind: "turn", turnId: submitted.backendTurnId! },
      selectedSkillId: codexSkillId("review", path),
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: " \n ",
    });

    expect(
      harness.calls.find(({ method }) => method === "turn/steer")?.params,
    ).toMatchObject({
      input: [{ type: "skill", name: "review", path }],
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("sends the exact workspace model, effort, approval, and sandbox tuple", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const settings = executionSettingsProvider({
      freezeOperationSnapshot: () => ({
        settings: executionSettingsTuple({
          reasoningEffort: "high",
          sandboxMode: "workspace-write",
          networkAccess: "enabled",
          approvalPolicy: "on-request",
        }),
      }),
      observeEffective,
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
      ),
    );
    await establish(harness, handle);
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });

    await handle.submit({
      applicationOperationId: "workspace-submit",
      source: { kind: "user" },
      mutationId: "workspace-mutation",
      reconciliationToken: "workspace-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "work",
    });
    expect(
      harness.calls.find(({ method }) => method === "turn/start")?.params,
    ).toMatchObject({
      model: "gpt-5.6",
      effort: "high",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [],
        networkAccess: true,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      },
    });
    expect(observeEffective).toHaveBeenLastCalledWith(
      scope,
      expect.objectContaining({
        settings: {
          model: "gpt-5.6",
          reasoningEffort: "high",
          serviceTier: "standard",
          serviceTierClassification: "recognized",
          sandboxMode: "workspace-write",
          sandboxClassification: "recognized",
          networkAccess: "enabled",
          networkClassification: "recognized",
          approvalPolicy: "on-request",
          approvalPolicyClassification: "recognized",
          approvalReviewer: "user",
          approvalReviewerClassification: "recognized",
          policyObservation: "complete",
        },
      }),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("publishes receipt-confirmed execution settings that enable branching", async () => {
    const harness = new RpcHarness();
    let acceptReceiptConfirmation = false;
    let confirmed = false;
    let settingsRevision = 1;
    const confirmedSettings = executionSettingsTuple();
    const settings = executionSettingsProvider({
      forkSettingsEligibility: () =>
        confirmed
          ? {
              availability: "available" as const,
              settingsRevision,
              settings: confirmedSettings,
            }
          : {
              availability: "unavailable" as const,
              settingsRevision,
              reason: "confirmation_unavailable" as const,
            },
      observeEffective: () => {
        if (!acceptReceiptConfirmation) return;
        confirmed = true;
        settingsRevision = 2;
      },
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
      ),
    );
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    expect((await handle.backendCapabilities()).branching).toMatchObject({
      availability: "unavailable",
    });

    acceptReceiptConfirmation = true;
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    await handle.submit({
      applicationOperationId: "receipt-confirmed-submit",
      source: { kind: "user" },
      mutationId: "receipt-confirmed-mutation",
      reconciliationToken: "receipt-confirmed-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "work",
    });

    // Execution confirmation and exact Speed activation each publish authority.
    const changes = events.filter(({ type }) => type === "capabilities_changed");
    expect(changes).toHaveLength(2);
    for (const change of changes) expect(change).toEqual(expect.objectContaining({
        type: "capabilities_changed",
        capabilities: expect.objectContaining({
          revision: expect.stringContaining(":available:2"),
          branching: expect.objectContaining({ availability: "available" }),
        }),
      }));

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("prefers a full settings notification that races an accepted turn receipt", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const settings = executionSettingsProvider({
      freezeOperationSnapshot: () => ({
        settings: executionSettingsTuple({
          reasoningEffort: "high",
          sandboxMode: "workspace-write",
          approvalPolicy: "on-request",
        }),
      }),
      observeEffective,
    });
    const handle = await attachIdle(
      harness,
      driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        settings,
      ),
    );
    await establish(harness, handle);
    observeEffective.mockClear();
    harness.enqueue(
      "turn/start",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.notify("thread/settings/updated", {
          threadId: "thread-1",
          threadSettings: {
            cwd: workspace.canonicalPath,
            approvalPolicy: "never",
            approvalsReviewer: "user",
            sandboxPolicy: { type: "dangerFullAccess" },
            activePermissionProfile: null,
            model: "gpt-5.6",
            modelProvider: "openai",
            serviceTier: "default",
            effort: "high",
            summary: null,
            collaborationMode: {
              mode: "default",
              settings: {
                model: "gpt-5.6",
                reasoning_effort: "high",
                developer_instructions: null,
              },
            },
            multiAgentMode: "explicitRequestOnly",
            personality: null,
          },
        });
        return {
          turn: {
            ...nativeTurn(1),
            items: [],
            rootTurnId: null,
            itemsView: "notLoaded",
            status: "inProgress",
            completedAt: null,
          },
        };
      },
    );

    await handle.submit({
      applicationOperationId: "racing-settings-submit",
      source: { kind: "user" },
      mutationId: "racing-settings-mutation",
      reconciliationToken: "racing-settings-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "work",
    });

    // The plain effective confirmation is followed by the desired
    // reconciliation: the recognized native tuple is always offered as an
    // import candidate now, not only when the durable row is empty.
    expect(observeEffective).toHaveBeenCalledTimes(2);
    expect(observeEffective).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        settings: {
          model: "gpt-5.6",
          reasoningEffort: "high",
          serviceTier: "standard",
          serviceTierClassification: "recognized",
          sandboxMode: "danger-full-access",
          sandboxClassification: "recognized",
          networkAccess: "enabled",
          networkClassification: "recognized",
          approvalPolicy: "never",
          approvalPolicyClassification: "recognized",
          approvalReviewer: "user",
          approvalReviewerClassification: "recognized",
          policyObservation: "complete",
        },
      }),
    );
    expect(observeEffective).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        initializeDesired: {
          model: "gpt-5.6",
          reasoningEffort: "high",
          serviceTier: "standard",
          sandboxMode: "danger-full-access",
          networkAccess: "enabled",
          approvalPolicy: "never",
          approvalReviewer: "user",
        },
      }),
    );
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("correlates submit and steer completion across a fresh projection", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(
      harness,
      driverWithComposerSkillPreferences(harness, {
        read: () => ({ showOpenAIComposerSkills: true, autoRetryModelFailures: true, revision: 1 }),
      }),
    );
    const established = await establish(harness, handle);
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));

    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const submitted = await handle.submit({
      applicationOperationId: "submit-operation",
      source: { kind: "user" },
      mutationId: "submit-mutation",
      reconciliationToken: "submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "hello",
    });
    const steerExcerpt = {
      id: "c43be720-4f91-4bdd-ae1c-f0119462943e",
      excerpt: "old implementation",
      note: "Use this clarification.",
      source: {
        kind: "conversation_diff" as const,
        itemId: "file-change-1",
        itemRevision: 3,
        path: "src/value.ts",
      },
      locator: {
        kind: "diff_line_range" as const,
        start: { side: "old" as const, line: 4 },
        end: { side: "new" as const, line: 5 },
      },
    };
    const steerSkillPath = "/private/plugins/visualize/visualize/SKILL.md";
    harness.enqueue("skills/list", {
      data: [
        {
          cwd: "/workspace",
          skills: [
            {
              name: "visualize:visualize",
              description: "Create a visualization",
              path: steerSkillPath,
              scope: "user",
              enabled: true,
            },
          ],
          errors: [],
        },
      ],
    });
    harness.enqueue("turn/steer", { turnId: "turn-1" });
    await handle.steer({
      applicationOperationId: "steer-operation",
      mutationId: "steer-mutation",
      reconciliationToken: "steer-token",
      target: { kind: "turn", turnId: submitted.backendTurnId! },
      selectedSkillId: codexSkillId("visualize:visualize", steerSkillPath),
      taskContexts: [],
      contextExcerpts: [steerExcerpt],
      attachments: [stagedAttachment],
      text: renderTaskContextsForModel([taskContext], "clarification"),
    });

    const submissionClientId = (
      harness.calls.find(({ method }) => method === "turn/start")!.params as {
        clientUserMessageId: string;
      }
    ).clientUserMessageId;
    const steeringParams = harness.calls.find(
      ({ method }) => method === "turn/steer",
    )!.params as {
      clientUserMessageId: string;
      input: Extract<
        CodexThread["turns"][number]["items"][number],
        {
          type: "userMessage";
        }
      >["content"];
    };
    const steeringClientId = steeringParams.clientUserMessageId;
    expect(steeringParams.input).toHaveLength(4);
    expect(steeringParams.input[0]).toEqual({
      type: "skill",
      name: "visualize:visualize",
      path: steerSkillPath,
    });
    const attachmentCarrier = steeringParams.input[1]!;
    if (attachmentCarrier.type !== "text") {
      throw new Error("steering attachment carrier missing");
    }
    expect(
      inspectStagedAttachmentManifest(attachmentCarrier.text, {
        key: toolProvenanceKey,
        correlation: steeringClientId,
      }),
    ).toMatchObject({
      type: "authenticated",
      attachments: [
        {
          id: stagedAttachment.id,
          fileName: stagedAttachment.fileName,
          kind: "file",
        },
      ],
    });
    const excerptCarrier = steeringParams.input[2]!;
    if (excerptCarrier.type !== "text") {
      throw new Error("steering excerpt carrier missing");
    }
    expect(
      inspectCodexContextExcerptCarrier(excerptCarrier.text, {
        toolProvenanceKey,
        clientUserMessageId: steeringClientId,
      }),
    ).toMatchObject({
      type: "authenticated",
      contextExcerpts: [steerExcerpt],
    });
    expect(steeringParams.input[3]).toEqual({
      type: "text",
      text: renderTaskContextsForModel([taskContext], "clarification"),
      text_elements: [],
    });
    harness.notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        ...nativeTurn(1),
        items: [
          {
            type: "userMessage",
            id: "submit-message",
            clientId: submissionClientId,
            content: [{ type: "text", text: "hello", text_elements: [] }],
          },
          {
            type: "userMessage",
            id: "steer-message",
            clientId: steeringClientId,
            content: steeringParams.input,
          },
        ],
      },
    });

    expect(events).toContainEqual({
      type: "turn_completed",
      turn: expect.objectContaining({
        completionCorrelations: ["submit-operation", "steer-operation"],
      }),
    });
    const current = (await handle.readCurrent()).snapshot;
    expect(
      current.turnsById[current.orderedBackendTurnIds.at(-1)!]!
        .completionCorrelations,
    ).toEqual(["submit-operation", "steer-operation"]);
    expect(
      Object.values(current.itemsById).find(
        (item) =>
          item.semanticKind === "user_message" &&
          item.content.some((part) => part.kind === "context_excerpt"),
      ),
    ).toMatchObject({
      semanticKind: "user_message",
      deliveryOperationId: "steer-operation",
      content: [
        { kind: "skill", name: { text: "visualize:visualize" } },
        {
          kind: "attachment",
          attachment: {
            id: stagedAttachment.id,
            fileName: stagedAttachment.fileName,
            kind: "file",
          },
        },
        { kind: "context_excerpt", excerpt: steerExcerpt },
        {
          kind: "text",
          text: {
            text: renderTaskContextsForModel([taskContext], "clarification"),
          },
        },
      ],
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("replays a stored workspace-scope Task snapshot under the same submit identity", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue(
      "turn/start",
      new CodexRpcDeliveryError({
        code: "codex_generation_closed",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "turn/start",
      }),
    );
    // The stored row of a snapshot delivered before Tasks had project scope.
    const storedTaskContextsJson =
      '[{"id":"84f9a3b0-9c14-456d-b08d-58d325d869d0","scope":{"kind":"workspace","workspaceId":"0e7c2b8a-1d4f-4a6e-9b3c-5d8f7a2e1c40"},"title":"Legacy task","details":"Exact delivered snapshot.","pinned":false,"files":[],"completedAt":null,"revision":7,"createdAt":"2026-08-11T12:00:00.000Z","updatedAt":"2026-08-11T13:00:00.000Z"}]';
    const input = {
      applicationOperationId: "legacy-task-operation",
      mutationId: "legacy-task-mutation",
      source: { kind: "user" as const },
      reconciliationToken: "legacy-task-token",
      taskContexts: parseStoredTaskContexts(storedTaskContextsJson),
      contextExcerpts: [],
      attachments: [],
      text: "hello",
    };
    await expect(handle.submit(input)).rejects.toMatchObject({
      category: "submission_unknown",
    });
    // A fresh parse of the same row is the same operation, not a mismatch.
    await expect(
      handle.submit({
        ...input,
        taskContexts: parseStoredTaskContexts(storedTaskContextsJson),
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      crossedSubmissionBoundary: true,
    });
    const [stored] = parseStoredTaskContexts(storedTaskContextsJson);
    await expect(
      handle.submit({
        ...input,
        taskContexts: [
          {
            ...stored!,
            scope: {
              kind: "project",
              projectId: "0e7c2b8a-1d4f-4a6e-9b3c-5d8f7a2e1c41",
            },
          },
        ],
      }),
    ).rejects.toMatchObject({
      category: "rejected",
      backendCode: "codex_submission_replay_mismatch",
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/start"),
    ).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("classifies a lost submit response as crossed-boundary unknown and never retries", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue(
      "turn/start",
      new CodexRpcDeliveryError({
        code: "codex_generation_closed",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "turn/start",
      }),
    );
    const input = {
      applicationOperationId: "submit-operation",
      mutationId: "mutation",
      source: { kind: "user" as const },
      reconciliationToken: "submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "hello",
    };
    await expect(handle.submit(input)).rejects.toMatchObject({
      category: "submission_unknown",
      crossedSubmissionBoundary: true,
      retryable: true,
    });
    await expect(
      handle.submit({
        ...input,
        taskContexts: [taskContext],
        attachments: [],
      }),
    ).rejects.toMatchObject({
      category: "rejected",
      backendCode: "codex_submission_replay_mismatch",
    });
    await expect(handle.submit(input)).rejects.toMatchObject({
      category: "submission_unknown",
      crossedSubmissionBoundary: true,
      retryable: true,
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/start"),
    ).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps a rename retryable when only its metadata read lost a response", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    const action = { applicationOperationId: "preflight-rename", action: "rename" as const, title: "New title" };
    harness.enqueue("thread/read", new CodexRpcDeliveryError({
      code: "codex_response_lost", delivery: "sent_outcome_unknown", generation: 1, method: "thread/read",
    }));
    await expect(handle.perform(action)).rejects.toMatchObject({ crossedSubmissionBoundary: false, retryable: true });
    expect(harness.calls.filter(({ method }) => method === "thread/name/set")).toHaveLength(0);
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/name/set", {});
    await expect(handle.perform(action)).resolves.toEqual({ accepted: true });
    expect(harness.calls.filter(({ method }) => method === "thread/name/set")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each([
    { error: new Error("response processing interrupted"), crossed: true },
    { error: new CodexRpcRemoteError({ code: -32603, message: "internal failure", generation: 1, method: "thread/name/set" }), crossed: true },
    { error: new CodexRpcRemoteError({ code: -32602, message: "invalid params", generation: 1, method: "thread/name/set" }), crossed: false },
  ])("preserves delivery evidence for a rename write reporting $error.message", async ({ error, crossed }) => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    const action = { applicationOperationId: "write-rename", action: "rename" as const, title: "New title" };
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/name/set", error);
    await expect(handle.perform(action)).rejects.toMatchObject({ crossedSubmissionBoundary: crossed });
    expect(harness.calls.filter(({ method }) => method === "thread/name/set")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["requested", "edited", "missing"] as const)("checks a lost rename without repeating it when the current title is %s", async title => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue(
      "thread/name/set",
      new CodexRpcDeliveryError({
        code: "codex_response_lost",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/name/set",
      }),
    );
    const action = {
      applicationOperationId: "lost-rename",
      action: "rename" as const,
      title: "Renamed despite lost response",
    };

    await expect(handle.perform(action)).rejects.toMatchObject({
      crossedSubmissionBoundary: true,
    });
    harness.enqueue("thread/read", {
      thread: nativeThread({ name: title === "requested" ? action.title : title === "edited" ? "Newer title" : null }),
    });
    await expect(handle.reconcileAction(action)).resolves.toEqual({
      outcome: title === "requested" ? "accepted" : "unknown",
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/name/set"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps lost compaction unknown across reattach without repeating it", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const first = await attachIdle(harness, target);
    await establish(harness, first);
    harness.enqueue(
      "thread/compact/start",
      new CodexRpcDeliveryError({
        code: "codex_response_lost",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/compact/start",
      }),
    );
    const action = {
      applicationOperationId: "lost-compact",
      action: "compact" as const,
    };

    await expect(first.perform(action)).rejects.toMatchObject({
      crossedSubmissionBoundary: true,
    });
    await expect(first.reconcileAction(action)).resolves.toEqual({
      outcome: "unknown",
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await first.close();

    const second = await attachIdle(harness, target);
    await establish(harness, second);
    await expect(second.reconcileAction(action)).resolves.toEqual({
      outcome: "unknown",
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/compact/start"),
    ).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await second.close();
  });

  it("bounds accepted compaction receipts on a resident handle but never forgets an unknown one", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness, driver(harness));
    await establish(harness, handle);
    harness.enqueue(
      "thread/compact/start",
      new CodexRpcDeliveryError({
        code: "codex_response_lost",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/compact/start",
      }),
    );
    const lost = { applicationOperationId: "lost-compact", action: "compact" as const };
    await expect(handle.perform(lost)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    const accepted = MAXIMUM_RESIDENT_OPERATION_RECEIPTS + 1;
    for (let index = 0; index < accepted; index += 1) {
      harness.enqueue("thread/compact/start", {});
      await expect(handle.perform({ applicationOperationId: `compact-${index}`, action: "compact" }))
        .resolves.toEqual({ accepted: true });
    }
    const compactions = () => harness.calls.filter(({ method }) => method === "thread/compact/start");
    expect(compactions()).toHaveLength(accepted + 1);
    // The unknown outcome is older than every accepted receipt yet remains.
    await expect(handle.perform(lost)).rejects.toMatchObject({ backendCode: "codex_compact_outcome_unknown" });
    await expect(handle.perform({ applicationOperationId: `compact-${accepted - 1}`, action: "compact" }))
      .resolves.toEqual({ accepted: true });
    await expect(handle.reconcileAction({ applicationOperationId: `compact-${accepted - 1}`, action: "compact" }))
      .resolves.toEqual({ outcome: "accepted" });
    // The retained unknown receipt counts toward the bound, so the two oldest
    // settled acceptances left the resident cache and nothing else did.
    for (const evicted of ["compact-0", "compact-1"]) {
      await expect(handle.reconcileAction({ applicationOperationId: evicted, action: "compact" }))
        .resolves.toEqual({ outcome: "unknown" });
    }
    await expect(handle.reconcileAction({ applicationOperationId: "compact-2", action: "compact" }))
      .resolves.toEqual({ outcome: "accepted" });
    expect(compactions()).toHaveLength(accepted + 1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("evicts pending Steer receipts of an ended turn and keeps those of the running turn", async () => {
    const harness = new RpcHarness();
    const runningTurn = (index: number) => ({
      ...nativeTurn(index),
      items: [],
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    });
    const handle = (await driver(harness).attach(
      attachInput(),
    )) as CodexConversationHandle;
    await establish(
      harness,
      handle,
      nativeThread({ status: { type: "active", activeFlags: [] }, turns: [runningTurn(1)] }),
    );
    const steer = (label: string, nativeTurnId: string) => ({
      applicationOperationId: `steer-${label}`,
      mutationId: `mutation-${label}`,
      reconciliationToken: `steer-${label}-token`,
      target: { kind: "turn" as const, turnId: codexBackendTurnId("thread-1", nativeTurnId) },
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: `clarification ${label}`,
    });
    const admitSteer = () =>
      harness.enqueue("turn/steer", (params: unknown) => ({
        turnId: (params as { expectedTurnId: string }).expectedTurnId,
      }));
    const steers = () => harness.calls.filter(({ method }) => method === "turn/steer");
    const first = steer("first", "turn-1");
    admitSteer();
    await expect(handle.steer(first)).resolves.toMatchObject({ status: "pending_materialization" });
    harness.notify("turn/completed", { threadId: "thread-1", turn: { ...nativeTurn(1), items: [] } });
    await new Promise<void>(resolve => setImmediate(resolve));
    harness.notify("turn/started", { threadId: "thread-1", turn: runningTurn(2) });
    await new Promise<void>(resolve => setImmediate(resolve));
    const later = Array.from(
      { length: MAXIMUM_RESIDENT_OPERATION_RECEIPTS },
      (_, index) => steer(`later-${index}`, "turn-2"),
    );
    for (const input of later) {
      admitSteer();
      await expect(handle.steer(input)).resolves.toMatchObject({ status: "pending_materialization" });
    }
    expect(steers()).toHaveLength(later.length + 1);
    // turn-1 ended without the first Steer, so its receipt left the resident
    // cache; a replay fails closed instead of sending it again.
    await expect(handle.steer(first)).rejects.toMatchObject({
      backendCode: "codex_steer_target_changed",
    });
    // Every Steer still pending on the running turn kept its receipt.
    await expect(handle.steer(later[0]!)).resolves.toMatchObject({ status: "pending_materialization" });
    expect(steers()).toHaveLength(later.length + 1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("keeps a lost interrupt unknown while the exact target remains active", async () => {
    const harness = new RpcHarness();
    const activeTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: [] },
      turns: [activeTurn],
    });
    const handle = (await driver(harness).attach(
      attachInput(),
    )) as CodexConversationHandle;
    const established = await establish(harness, handle, activeThread);
    const input = {
      applicationOperationId: "lost-interrupt",
      deadlineAt: Date.now() + 30_000,
    };
    harness.enqueue(
      "turn/interrupt",
      new CodexRpcDeliveryError({
        code: "codex_response_lost",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "turn/interrupt",
      }),
    );

    await expect(handle.interrupt(input)).rejects.toMatchObject({
      crossedSubmissionBoundary: true,
    });
    harness.enqueue("thread/read", { thread: activeThread });
    await expect(handle.reconcileInterrupt(input)).resolves.toEqual({
      outcome: "unknown",
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/interrupt"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("captures the submission retry anchor from established state without a thread read", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    const callsBefore = harness.calls.length;

    const retryAnchor = await handle.captureSubmissionRetryAnchor();

    // The anchor is computed from the established authoritative thread —
    // no thread/read RPC, and identical bytes to a fresh-read anchor.
    expect(retryAnchor).toBe(
      serializeCodexSubmissionRetryAnchor(nativeThread()),
    );
    expect(harness.calls.slice(callsBefore)).toEqual([]);

    // Submitting through this handle marks the cached thread active; the
    // anchor then fails closed from cached state, again without a read.
    harness.enqueue("turn/start", () => ({
      turn: {
        ...nativeTurn(2),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    }));
    const submitted = await handle.submit({
      applicationOperationId: "anchor-active-submit",
      source: { kind: "user" },
      mutationId: "anchor-active-mutation",
      reconciliationToken: "anchor-active-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "start work",
    });
    expect(submitted.backendTurnId).toBe(
      codexBackendTurnId("thread-1", "turn-2"),
    );
    const callsAfterSubmit = harness.calls.length;
    await expect(handle.captureSubmissionRetryAnchor()).rejects.toMatchObject({
      backendCode: "codex_submission_anchor_thread_active",
    });
    expect(harness.calls.slice(callsAfterSubmit)).toEqual([]);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rejects unknown interactions and every operation after close", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const response = {
      applicationOperationId: "operation",
      interactionId: "interaction",
      kind: "cancel" as const,
    };
    await expect(handle.respond(response)).rejects.toMatchObject({
      backendCode: "codex_interaction_not_pending",
      crossedSubmissionBoundary: false,
    });
    await expect(
      handle.reconcileInteractionResponse(response),
    ).resolves.toEqual({ outcome: "unknown" });
    await handle.close();
    await expect(handle.captureSubmissionRetryAnchor()).rejects.toMatchObject({
      backendCode: "codex_conversation_closed",
    });
  });

  it("owns active native requests and resolves them through the interaction boundary", async () => {
    const harness = new RpcHarness();
    const activeTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
      items: [
        {
          type: "commandExecution" as const,
          id: "item-command",
          pluginId: null,
          scriptPath: null,
          command: "npm test",
          cwd: "/workspace",
          processId: null,
          source: "agent" as const,
          status: "inProgress" as const,
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      ],
    };
    const activeThread = nativeThread({
      status: {
        type: "active",
        activeFlags: ["waitingOnApproval"],
      },
      turns: [activeTurn],
    });
    const handle = await driver(harness).attach(attachInput());
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue("thread/resume", resumeResult(activeThread));
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: BackendConversationEvent[] = [];
    handle.subscribe((event) => events.push(event));

    const serverHandler =
      harness.serverRequests.handlersForGeneration(1)[
        "item/commandExecution/requestApproval"
      ]!;
    const pending = serverHandler(
      attestedServerRequest({
        generation: 1,
        sequence: 20,
        id: "approval-1",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: activeTurn.id,
          itemId: "item-command",
          startedAtMs: Date.parse("2026-07-31T00:00:00.000Z"),
          environmentId: null,
          command: "npm test",
          cwd: "/workspace",
          availableDecisions: ["accept", "cancel"],
        },
        signal: new AbortController().signal,
      } satisfies CodexInboundServerRequest),
    );
    await vi.waitFor(() =>
      expect(events.some(({ type }) => type === "interaction_opened")).toBe(
        true,
      ),
    );
    const opened = events.find((event) => event.type === "interaction_opened");
    if (opened?.type !== "interaction_opened") {
      throw new Error("codex interaction did not open");
    }
    const response = {
      applicationOperationId: "approval-operation",
      interactionId: opened.interaction.backendInteractionId,
      kind: "decision" as const,
      selectedActionId: "accept",
    };
    const confirmation = handle.respond(response);
    await expect(pending).resolves.toEqual({ decision: "accept" });
    expect(events).not.toContainEqual({
      type: "interaction_resolved",
      backendInteractionId: opened.interaction.backendInteractionId,
    });
    await expect(
      handle.reconcileInteractionResponse(response),
    ).resolves.toEqual({ outcome: "unknown" });

    harness.notify("serverRequest/resolved", {
      threadId: "thread-1",
      requestId: "approval-1",
    });
    await expect(confirmation).resolves.toBeUndefined();
    await expect(
      handle.reconcileInteractionResponse(response),
    ).resolves.toEqual({ outcome: "accepted" });
    expect(events).toContainEqual({
      type: "interaction_resolved",
      backendInteractionId: opened.interaction.backendInteractionId,
    });
    expect(await handle.backendCapabilities()).toMatchObject({
      nonblockingQuestions: true,
      providerOutputArtifacts: { nativeImage: true },
      interactionKinds: [
        "choice",
        "confirmation",
        "text_input",
        "editor",
        "decision",
        "questionnaire",
        "form",
      ],
      effectiveSettings: {
        model: {
          provider: connection.id,
          id: "gpt-5.6",
        },
      },
    });

    const interruptedRequest = new AbortController();
    const lostProviderRequest = serverHandler(
      attestedServerRequest({
        generation: 1,
        sequence: 21,
        id: "approval-2",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: activeTurn.id,
          itemId: "item-command",
          startedAtMs: Date.parse("2026-07-31T00:00:01.000Z"),
          environmentId: null,
          command: "npm test",
          cwd: "/workspace",
        },
        signal: interruptedRequest.signal,
      } satisfies CodexInboundServerRequest),
    );
    await vi.waitFor(() =>
      expect(
        events.filter(({ type }) => type === "interaction_opened"),
      ).toHaveLength(2),
    );
    const lostOpened = events.filter(
      (event) => event.type === "interaction_opened",
    )[1];
    if (lostOpened?.type !== "interaction_opened") {
      throw new Error("second Codex interaction did not open");
    }
    const lostResponse = {
      applicationOperationId: "approval-operation-lost",
      interactionId: lostOpened.interaction.backendInteractionId,
      kind: "decision" as const,
      selectedActionId: "decline",
    };
    const lostConfirmation = handle.respond(lostResponse);
    await expect(lostProviderRequest).resolves.toEqual({
      decision: "decline",
    });
    interruptedRequest.abort(new Error("turn interrupted"));
    const lostError = await lostConfirmation.catch((error: unknown) => error);
    expect(lostError).toMatchObject({
      crossedSubmissionBoundary: true,
      backendCode: "codex_interaction_response_confirmation_lost",
    });
    expect(lostError).toBeInstanceOf(BackendError);
    if (!(lostError instanceof BackendError)) {
      throw new Error("expected mapped backend error");
    }
    harness.notify("serverRequest/resolved", {
      threadId: "thread-1",
      requestId: "approval-2",
    });
    await expect(lostError.lateMutationReconciliation).resolves.toEqual({
      outcome: "accepted",
    });
    await expect(
      handle.reconcileInteractionResponse(lostResponse),
    ).resolves.toEqual({ outcome: "accepted" });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("replays a pending approval opened while replacing the projection", async () => {
    const harness = new RpcHarness();
    const staleTurn = {
      ...nativeTurn(0),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
    };
    const activeTurn = {
      ...nativeTurn(2),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
      items: [
        {
          type: "commandExecution" as const,
          id: "item-command",
          pluginId: null,
          scriptPath: null,
          command: "npm test",
          cwd: "/workspace",
          processId: null,
          source: "agent" as const,
          status: "inProgress" as const,
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      ],
    };
    const activeThread = nativeThread({
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
      turns: [staleTurn, nativeTurn(1), activeTurn],
    });
    const handle = await driver(harness).attach(attachInput());
    const initial = await establish(harness, handle, activeThread);
    const unsubscribeInitial = initial.subscribeFromNext(() => undefined);
    const serverHandler =
      harness.serverRequests.handlersForGeneration(1)[
        "item/commandExecution/requestApproval"
      ]!;
    let pending: Promise<unknown> | undefined;
    harness.after("thread/resume", () => {
      pending = Promise.resolve(
        serverHandler(
          attestedServerRequest({
            generation: 1,
            sequence: 20,
            id: "approval-during-resume",
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: "thread-1",
              turnId: activeTurn.id,
              itemId: "item-command",
              startedAtMs: Date.parse("2026-07-31T00:00:00.000Z"),
              environmentId: null,
              command: "npm test",
              cwd: "/workspace",
              availableDecisions: ["accept", "decline"],
            },
            signal: new AbortController().signal,
          } satisfies CodexInboundServerRequest),
        ),
      );
    });

    const replacement = await establish(harness, handle, activeThread);
    unsubscribeInitial();
    const replacementEvents: BackendConversationEvent[] = [];
    replacement.subscribeFromNext(({ event }) => replacementEvents.push(event));

    const opened = replacementEvents.find(
      (event) => event.type === "interaction_opened",
    );
    expect(opened).toMatchObject({ type: "interaction_opened" });
    if (opened?.type !== "interaction_opened" || !pending) {
      throw new Error("pending approval was not replayed");
    }
    const confirmation = handle.respond({
      applicationOperationId: "resume-approval-response",
      interactionId: opened.interaction.backendInteractionId,
      kind: "decision",
      selectedActionId: "decline",
    });
    await expect(pending).resolves.toEqual({ decision: "decline" });
    harness.notify("serverRequest/resolved", {
      threadId: "thread-1",
      requestId: "approval-during-resume",
    });
    await expect(confirmation).resolves.toBeUndefined();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("rejects a legacy approval when the owned thread has no active turn", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);

    await expect(
      harness.serverRequests.handlersForGeneration(1)["execCommandApproval"]!(
        attestedServerRequest({
          generation: 1,
          sequence: 21,
          id: "idle-legacy-exec-approval",
          method: "execCommandApproval",
          params: {
            conversationId: "thread-1",
            callId: "idle-exec-call",
            approvalId: "idle-exec-approval",
            command: ["touch", "/home/example/testfile"],
            cwd: "/workspace",
            reason: "Write outside the workspace",
            parsedCmd: [],
          },
          signal: new AbortController().signal,
        } satisfies CodexInboundServerRequest),
      ),
    ).rejects.toMatchObject({
      code: "codex_server_request_native_identity_unowned",
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("opens an approval that arrives before its native item is projected", async () => {
    const harness = new RpcHarness();
    const activeTurn = {
      ...nativeTurn(1),
      status: "inProgress" as const,
      completedAt: null,
      durationMs: null,
      items: [],
    };
    const activeThread = nativeThread({
      status: {
        type: "active",
        activeFlags: ["waitingOnApproval"],
      },
      turns: [activeTurn],
    });
    const handle = await driver(harness).attach(attachInput());
    harness.enqueue("thread/read", { thread: activeThread });
    harness.enqueue("thread/resume", resumeResult(activeThread));
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: BackendConversationEvent[] = [];
    handle.subscribe((event) => events.push(event));

    const pending = harness.serverRequests.handlersForGeneration(1)[
      "item/permissions/requestApproval"
    ]!(
      attestedServerRequest({
        generation: 1,
        sequence: 22,
        id: "permission-approval-before-item",
        method: "item/permissions/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: activeTurn.id,
          itemId: "nested-custom-tool-item",
          environmentId: null,
          startedAtMs: Date.parse("2026-07-31T00:00:02.000Z"),
          cwd: "/workspace",
          reason: "Write outside the workspace",
          permissions: {
            network: null,
            fileSystem: {
              read: [],
              write: ["/home/example/testfile"],
            },
          },
        },
        signal: new AbortController().signal,
      } satisfies CodexInboundServerRequest),
    );

    await vi.waitFor(() =>
      expect(events.some(({ type }) => type === "interaction_opened")).toBe(
        true,
      ),
    );
    const opened = events.find((event) => event.type === "interaction_opened");
    if (opened?.type !== "interaction_opened") {
      throw new Error("Codex permission interaction did not open");
    }
    const response = {
      applicationOperationId: "deny-before-item-operation",
      interactionId: opened.interaction.backendInteractionId,
      kind: "decision" as const,
      selectedActionId: "deny",
    };
    const confirmation = handle.respond(response);
    await expect(pending).resolves.toEqual({
      permissions: {},
      scope: "turn",
    });
    harness.notify("serverRequest/resolved", {
      threadId: "thread-1",
      requestId: "permission-approval-before-item",
    });
    await expect(confirmation).resolves.toBeUndefined();

    const legacyPending = harness.serverRequests.handlersForGeneration(1)[
      "execCommandApproval"
    ]!(
      attestedServerRequest({
        generation: 1,
        sequence: 23,
        id: "legacy-exec-approval",
        method: "execCommandApproval",
        params: {
          conversationId: "thread-1",
          callId: "nested-exec-call",
          approvalId: "nested-exec-approval",
          command: ["install", "source", "/home/example/testfile"],
          cwd: "/workspace",
          reason: "Write outside the workspace",
          parsedCmd: [],
        },
        signal: new AbortController().signal,
      } satisfies CodexInboundServerRequest),
    );
    await vi.waitFor(() =>
      expect(
        events.filter(({ type }) => type === "interaction_opened"),
      ).toHaveLength(2),
    );
    const legacyOpened = events.filter(
      (event) => event.type === "interaction_opened",
    )[1];
    if (legacyOpened?.type !== "interaction_opened") {
      throw new Error("Legacy Codex command interaction did not open");
    }
    const legacyResponse = {
      applicationOperationId: "legacy-exec-approval-operation",
      interactionId: legacyOpened.interaction.backendInteractionId,
      kind: "decision" as const,
      selectedActionId: "accept",
    };
    const legacyConfirmation = handle.respond(legacyResponse);
    await expect(legacyPending).resolves.toEqual({ decision: "approved" });
    harness.notify("serverRequest/resolved", {
      threadId: "thread-1",
      requestId: "legacy-exec-approval",
    });
    await expect(legacyConfirmation).resolves.toBeUndefined();
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("reconciles an uncertain unsubscribe before releasing cross-profile ownership", async () => {
    const harness = new RpcHarness();
    const ownership = new CodexConversationOwnershipRegistry();
    const firstDriver = driver(harness, connection, ownership);
    const other = connectionProfile("profile-2", "template-2");
    const secondDriver = driver(harness, other, ownership);
    const first = await attachIdle(harness, firstDriver);

    harness.enqueue("thread/read", { thread: nativeThread() });
    await expect(secondDriver.attach(attachInput(other))).rejects.toMatchObject(
      {
        category: "invalid_state",
        backendCode: "codex_thread_already_attached",
      },
    );
    await first.close();

    const second = await secondDriver.attach(attachInput(other));
    await establish(harness, second);
    harness.enqueue(
      "thread/unsubscribe",
      new CodexRpcDeliveryError({
        code: "unsubscribe_lost",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/unsubscribe",
      }),
      { status: "notSubscribed" },
    );
    await second.close();

    expect(
      harness.calls.filter(({ method }) => method === "thread/unsubscribe"),
    ).toHaveLength(2);
    expect(harness.retirements).toEqual([]);
    expect(ownership.size()).toBe(0);

    const replacement = await firstDriver.attach(attachInput());
    await replacement.close();
  });

  it("releases ownership without retiring siblings after bounded unsubscribe uncertainty", async () => {
    const harness = new RpcHarness();
    const ownership = new CodexConversationOwnershipRegistry();
    const reported: unknown[] = [];
    const target = driver(
      harness,
      connection,
      ownership,
      { type: "catalog" },
      executionSettingsProvider(),
      undefined,
      undefined,
      unavailableCodexAgentToolCliEnvironmentProvider,
      new CodexFastModeSessionRegistry(),
      undefined,
      (error) => reported.push(error),
    );
    const handle = await attachIdle(harness, target);
    await establish(harness, handle);
    const unsubscribeFailure = () =>
      new CodexRpcDeliveryError({
        code: "unsubscribe_lost",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/unsubscribe",
      });
    harness.enqueue(
      "thread/unsubscribe",
      unsubscribeFailure(),
      unsubscribeFailure(),
    );

    await handle.close();

    expect(
      harness.calls.filter(({ method }) => method === "thread/unsubscribe"),
    ).toHaveLength(2);
    expect(harness.retirements).toEqual([]);
    expect(ownership.size()).toBe(0);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      category: "unavailable",
      backendCode: "codex_unsubscribe_reconciliation_unproven",
      retryable: true,
    });

    const replacement = await target.attach(attachInput());
    await replacement.close();
  });

  it("releases ownership when the subscribed generation is lost during unsubscribe", async () => {
    const harness = new RpcHarness();
    const ownership = new CodexConversationOwnershipRegistry();
    const target = driver(harness, connection, ownership);
    const handle = await attachIdle(harness, target);
    await establish(harness, handle);
    harness.enqueue(
      "thread/unsubscribe",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.lifecycle("unavailable", 1);
        throw new CodexRpcDeliveryError({
          code: "unsubscribe_lost",
          delivery: "sent_outcome_unknown",
          generation: 1,
          method: "thread/unsubscribe",
        });
      },
    );

    await handle.close();

    expect(
      harness.calls.filter(({ method }) => method === "thread/unsubscribe"),
    ).toHaveLength(1);
    expect(harness.retirements).toEqual([]);
    expect(ownership.size()).toBe(0);
  });

  it("waits for an in-flight resume and unsubscribes before releasing ownership", async () => {
    const harness = new RpcHarness();
    const ownership = new CodexConversationOwnershipRegistry();
    const target = driver(harness, connection, ownership);
    const handle = await attachIdle(harness, target);
    let resolveResume!: (value: unknown) => void;
    const resumed = new Promise<unknown>((resolve) => {
      resolveResume = resolve;
    });
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", () => resumed);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    const establishment = handle.establishProjection({
      signal: new AbortController().signal,
    });
    await vi.waitFor(() =>
      expect(
        harness.calls.some(({ method }) => method === "thread/resume"),
      ).toBe(true),
    );
    const closing = handle.close();
    resolveResume(resumeResult());
    await expect(establishment).rejects.toMatchObject({
      backendCode: "codex_conversation_closed",
    });
    await closing;
    expect(harness.calls.at(-1)?.method).toBe("thread/unsubscribe");
    const replacement = await target.attach(attachInput());
    await replacement.close();
  });

  it("creates a provider-assigned thread without a prompt and single-flights concurrent starts", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const started = paginatedThread({
      id: "created-thread",
      threadSource: "create-correlation-1",
      turns: [],
    });
    let resolveStart!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => {
      resolveStart = resolve;
    });
    harness.enqueue("thread/start", () => pending);

    const first = target.create({
      scope,
      applicationThreadId: "application-create-1",
      applicationOperationId: "mutation-create-1",
      source: { kind: "user" },
      workspace,
      creationCorrelation: "create-correlation-1",
      title: "New thread",
    });
    const second = target.create({
      scope,
      applicationThreadId: "application-create-1",
      applicationOperationId: "mutation-create-1",
      source: { kind: "user" },
      workspace,
      creationCorrelation: "create-correlation-1",
      title: "New thread",
    });
    await vi.waitFor(() =>
      expect(
        harness.calls.some(({ method }) => method === "thread/start"),
      ).toBe(true),
    );
    expect(
      harness.calls.filter(({ method }) => method === "thread/start"),
    ).toHaveLength(1);
    expect(
      harness.calls.find(({ method }) => method === "thread/start")?.params,
    ).toEqual({
      model: "gpt-5.6",
      serviceTier: "default",
      cwd: workspace.canonicalPath,
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "read-only",
      config: {
        "features.step_model_switching": true,
        model_reasoning_effort: "low",
        shell_environment_policy: scrubbedAgentToolShellEnvironmentPolicy,
      },
      ephemeral: false,
      historyMode: "paginated",
      threadSource: "create-correlation-1",
    });
    resolveStart({
      ...threadStartResult(started),
      futureResponseMetadata: { revision: 2 },
      thread: {
        ...started,
        futureThreadMetadata: { family: "codex" },
      },
    });
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({
        backendConversationId: "created-thread",
        opaqueBindingDetail: serializeCodexBindingDetail({
          threadId: "created-thread",
          sessionId: started.sessionId,
          nativeAncestry: null,
          correlationAncestorThreadIds: [],
        }),
      }),
      expect.objectContaining({
        backendConversationId: "created-thread",
      }),
    ]);
    expect(
      harness.calls.filter(({ method }) => method === "thread/start"),
    ).toHaveLength(1);
    expect(
      harness.calls.filter(({ method }) => method === "thread/name/set"),
    ).toHaveLength(0);
  });

  it("does not retry or fall back when Codex rejects paginated thread creation", async () => {
    const harness = new RpcHarness();
    harness.enqueue(
      "thread/start",
      new CodexRpcRemoteError({
        code: -32602,
        message: "paginated history is unavailable for this store",
        generation: 1,
        method: "thread/start",
      }),
    );

    await expect(
      driver(harness).create({
        scope,
        applicationThreadId: "application-create-paginated-rejected",
        applicationOperationId: "mutation-create-paginated-rejected",
        source: { kind: "user" },
        workspace,
        creationCorrelation: "create-paginated-rejected-correlation",
      }),
    ).rejects.toMatchObject({
      category: "rejected",
      backendCode: "codex_remote_-32602",
      crossedSubmissionBoundary: false,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/start"),
    ).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ historyMode: "paginated" }),
      }),
    ]);
    expect(harness.retirements).toEqual([]);
  });

  it("treats a matching create notification followed by remote rejection as an unknown outcome", async () => {
    const harness = new RpcHarness();
    const correlation = "create-notified-then-rejected-correlation";
    harness.enqueue(
      "thread/start",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.notify("thread/started", {
          thread: nativeThread({
            id: "create-notified-then-rejected",
            threadSource: correlation,
            turns: [],
          }),
        });
        throw new CodexRpcRemoteError({
          code: -32602,
          message: "store rejected creation",
          generation: 1,
          method: "thread/start",
        });
      },
    );

    await expect(
      driver(harness).create({
        scope,
        applicationThreadId: "application-create-notified-then-rejected",
        applicationOperationId: "mutation-create-notified-then-rejected",
        source: { kind: "user" },
        workspace,
        creationCorrelation: correlation,
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      backendCode: "codex_create_notification_without_response",
      crossedSubmissionBoundary: true,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/start"),
    ).toHaveLength(1);
    expect(harness.retirements).toEqual([1]);
  });

  it("treats a matching create notification followed by not-sent delivery as an unknown outcome", async () => {
    const harness = new RpcHarness();
    const correlation = "create-notified-then-not-sent-correlation";
    harness.enqueue(
      "thread/start",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.notify("thread/started", {
          thread: paginatedThread({
            id: "create-notified-then-not-sent",
            threadSource: correlation,
            turns: [],
          }),
        });
        throw new CodexRpcDeliveryError({
          code: "create_not_sent_after_notification",
          delivery: "not_sent",
          generation: 1,
          method: "thread/start",
        });
      },
    );

    await expect(
      driver(harness).create({
        scope,
        applicationThreadId: "application-create-notified-then-not-sent",
        applicationOperationId: "mutation-create-notified-then-not-sent",
        source: { kind: "user" },
        workspace,
        creationCorrelation: correlation,
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      backendCode: "codex_create_notification_without_response",
      crossedSubmissionBoundary: true,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/start"),
    ).toHaveLength(1);
    expect(harness.retirements).toEqual([1]);
  });

  it("fails closed when Codex creates a legacy thread after accepting the paginated request", async () => {
    const harness = new RpcHarness();
    const started = nativeThread({
      id: "legacy-create-response",
      threadSource: "legacy-create-response-correlation",
      turns: [],
    });
    harness.enqueue("thread/start", threadStartResult(started));

    await expect(
      driver(harness).create({
        scope,
        applicationThreadId: "application-create-legacy-response",
        applicationOperationId: "mutation-create-legacy-response",
        source: { kind: "user" },
        workspace,
        creationCorrelation: "legacy-create-response-correlation",
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      backendCode: "codex_create_response_invalid",
      crossedSubmissionBoundary: true,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/start"),
    ).toHaveLength(1);
    expect(harness.retirements).toEqual([1]);
  });

  it("uses the authoritative create response when thread/started follows it", async () => {
    const harness = new RpcHarness();
    const correlation = "response-before-create-notification-correlation";
    const responseThread = paginatedThread({
      id: "paginated-create-response",
      threadSource: correlation,
      turns: [],
    });
    harness.enqueue("thread/start", threadStartResult(responseThread));
    harness.after("thread/start", () => {
      harness.notify("thread/started", {
        thread: nativeThread({
          id: responseThread.id,
          threadSource: correlation,
          turns: [],
        }),
      });
    });

    await expect(
      driver(harness).create({
        scope,
        applicationThreadId: "application-create-response-before-notification",
        applicationOperationId: "mutation-create-response-before-notification",
        source: { kind: "user" },
        workspace,
        creationCorrelation: correlation,
      }),
    ).resolves.toMatchObject({
      backendConversationId: responseThread.id,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/start"),
    ).toHaveLength(1);
    expect(harness.retirements).toEqual([]);
  });

  it("resolves a Fast catalog default to Standard when the created thread disables fast_mode", async () => {
    const harness = new RpcHarness();
    let desired = executionSettingsTuple({ serviceTier: "fast" });
    const resolveUnavailableServiceTier = vi.fn(() => {
      desired = { ...desired, serviceTier: "standard" };
      return desired;
    });
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider({
        desiredSettings: () => desired,
        freezeOperationSnapshot: () => ({ settings: desired }),
        resolveUnavailableServiceTier,
      }),
    );
    harness.enqueue("model/list", {
      data: [
        nativeModel({
          serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
          defaultServiceTier: "priority",
        }),
      ],
      nextCursor: null,
    });
    const started = paginatedThread({
      id: "created-fast-disabled",
      threadSource: "create-fast-disabled-correlation",
      turns: [],
    });
    harness.enqueue("thread/start", {
      ...threadStartResult(started),
      serviceTier: "priority",
    });
    harness.enqueue("experimentalFeature/list", {
      data: [
        {
          name: "fast_mode",
          stage: "stable",
          displayName: "Fast mode",
          description: null,
          announcement: null,
          enabled: false,
          defaultEnabled: true,
        }, {
          name: "ultrafast_mode",
          stage: "stable",
          displayName: "Ultrafast mode",
          description: null,
          announcement: null,
          enabled: false,
          defaultEnabled: true,
        },
      ],
      nextCursor: null,
    });

    await target.create({
      scope,
      applicationThreadId: "application-create-fast-disabled",
      applicationOperationId: "mutation-create-fast-disabled",
      source: { kind: "user" },
      workspace,
      creationCorrelation: "create-fast-disabled-correlation",
      title: "New thread",
    });

    expect(
      harness.calls.find(({ method }) => method === "thread/start")?.params,
    ).toMatchObject({ serviceTier: "priority" });
    expect(resolveUnavailableServiceTier).toHaveBeenCalledWith(scope, {
      applicationThreadId: "application-create-fast-disabled",
      unavailableServiceTiers: ["fast", "ultrafast"],
      now: expect.any(Number),
    });
    expect(desired.serviceTier).toBe("standard");
  });

  it("installs isolated CLI context on Sedes-created start and resume", async () => {
    const harness = new RpcHarness();
    const cliEnvironment = availableAgentToolCliEnvironment();
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider(),
      undefined,
      undefined,
      cliEnvironment,
    );
    const started = paginatedThread({
      id: "cli-created-thread",
      threadSource: "cli-create-correlation",
      turns: [],
    });
    harness.enqueue("thread/start", threadStartResult(started));

    await target.create({
      scope,
      applicationThreadId: "application-cli-create",
      applicationOperationId: "mutation-cli-create",
      source: { kind: "user" },
      workspace,
      creationCorrelation: "cli-create-correlation",
    });
    expect(
      harness.calls.find(({ method }) => method === "thread/start")?.params,
    ).toMatchObject({
      config: {
        "features.step_model_switching": true,
        model_reasoning_effort: "low",
        shell_environment_policy: {
          exclude: [
            "SEDES_AGENT_TOOL_ENDPOINT",
            "SEDES_AGENT_TOOL_SOURCE_CAPABILITY",
            "SEDES_AGENT_TOOL_CLIENT_TOKEN",
            "SEDES_AGENT_TOOL_CLI_MODE",
          ],
          set: {
            SEDES_AGENT_TOOL_ENDPOINT: "http://127.0.0.1:4784",
            SEDES_AGENT_TOOL_SOURCE_CAPABILITY: agentToolSourceCapability,
            SEDES_AGENT_TOOL_CLI_MODE: "progressive",
            PATH: "/opt/sedes/bin:/usr/bin",
          },
        },
      },
    });

    const handle = await target.attach(attachInput());
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    await handle.establishProjection({ signal: new AbortController().signal });
    expect(
      harness.calls.find(({ method }) => method === "thread/resume")?.params,
    ).toEqual({
      threadId: "thread-1",
      model: "gpt-5.6",
      sandbox: "read-only",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      config: {
        model_reasoning_effort: "low",
        "features.step_model_switching": true,
        shell_environment_policy: {
          exclude: [
            "SEDES_AGENT_TOOL_ENDPOINT",
            "SEDES_AGENT_TOOL_SOURCE_CAPABILITY",
            "SEDES_AGENT_TOOL_CLIENT_TOKEN",
            "SEDES_AGENT_TOOL_CLI_MODE",
          ],
          set: {
            SEDES_AGENT_TOOL_ENDPOINT: "http://127.0.0.1:4784",
            SEDES_AGENT_TOOL_SOURCE_CAPABILITY: agentToolSourceCapability,
            SEDES_AGENT_TOOL_CLI_MODE: "progressive",
            PATH: "/opt/sedes/bin:/usr/bin",
          },
        },
      },
    });
  });

  it("holds an attached CLI lease through resume and releases it on close", async () => {
    const harness = new RpcHarness();
    const release = vi.fn();
    const acquire = vi.fn(async () => ({
      availability: "available" as const,
      endpoint: "unix:///run/user/1000/sedes-agent-tools.sock",
      executableDirectory: "/opt/sedes/bin",
      inheritedPath: "/usr/bin",
      sourceCapability: agentToolSourceCapability,
      surface: "cli" as const,
      mode: "progressive" as const,
      closed: new Promise(() => undefined),
      release,
    }));
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider(),
      undefined,
      undefined,
      { acquire },
    );

    const handle = await target.attach(attachInput());
    expect(acquire).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();

    await establish(harness, handle);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(
      harness.calls.find(({ method }) => method === "thread/resume")?.params,
    ).toMatchObject({
      config: {
        "features.step_model_switching": true,
        shell_environment_policy: {
          set: {
            SEDES_AGENT_TOOL_ENDPOINT:
              "unix:///run/user/1000/sedes-agent-tools.sock",
          },
        },
      },
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("starts the thread's Sedes MCP server on Native resume without shell context", async () => {
    const harness = new RpcHarness();
    const release = vi.fn();
    const acquire = vi.fn(async () => ({
      availability: "available" as const,
      endpoint: "unix:///run/user/1000/sedes-agent-tools.sock",
      executableDirectory: "/opt/sedes/bin",
      inheritedPath: "/usr/bin",
      sourceCapability: agentToolSourceCapability,
      surface: "native" as const,
      mode: "individual" as const,
      closed: new Promise(() => undefined),
      release,
    }));
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider(),
      undefined,
      undefined,
      { acquire },
    );

    const handle = await target.attach(attachInput());
    await establish(harness, handle);
    const resume = harness.calls.find(({ method }) => method === "thread/resume")
      ?.params as { config: Record<string, unknown> };
    expect(resume.config).toEqual({
      model_reasoning_effort: "low",
      "features.step_model_switching": true,
      shell_environment_policy: {
        exclude: [
          "SEDES_AGENT_TOOL_ENDPOINT",
          "SEDES_AGENT_TOOL_SOURCE_CAPABILITY",
          "SEDES_AGENT_TOOL_CLIENT_TOKEN",
          "SEDES_AGENT_TOOL_CLI_MODE",
        ],
      },
      "mcp_servers.sedes": {
        command: "/opt/sedes/bin/sedes",
        args: ["mcp", "--mode", "individual"],
        env: {
          SEDES_AGENT_TOOL_ENDPOINT:
            "unix:///run/user/1000/sedes-agent-tools.sock",
          SEDES_AGENT_TOOL_SOURCE_CAPABILITY: agentToolSourceCapability,
        },
        startup_timeout_sec: 30,
        tool_timeout_sec: 86_400,
      },
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("reacquires a CLI lease whose sidecar session closes before generation recovery", async () => {
    const harness = new RpcHarness();
    let closeFirst!: () => void;
    const firstClosed = new Promise<void>((resolve) => {
      closeFirst = resolve;
    });
    const releases = [vi.fn(), vi.fn()];
    let acquisition = 0;
    const acquire = vi.fn(async () => {
      const index = acquisition++;
      return {
        availability: "available" as const,
        endpoint: `unix:///run/user/1000/sedes-agent-tools-${index}.sock`,
        executableDirectory: "/opt/sedes/bin",
        inheritedPath: "/usr/bin",
        sourceCapability: agentToolSourceCapability,
        surface: "cli" as const,
        mode: "progressive" as const,
        closed: index === 0 ? firstClosed : new Promise(() => undefined),
        release: releases[index]!,
      };
    });
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider(),
      undefined,
      undefined,
      { acquire },
    );

    const handle = await target.attach(attachInput());
    await establish(harness, handle);
    expect(acquire).toHaveBeenCalledTimes(1);
    closeFirst();
    await firstClosed;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(releases[0]).toHaveBeenCalledTimes(1);

    harness.lifecycle("unavailable", 1);
    harness.lifecycle("ready", 2);
    await establish(harness, handle);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(
      harness.calls.findLast(({ method }) => method === "thread/resume")
        ?.params,
    ).toMatchObject({
      config: {
        "features.step_model_switching": true,
        shell_environment_policy: {
          set: {
            SEDES_AGENT_TOOL_ENDPOINT:
              "unix:///run/user/1000/sedes-agent-tools-1.sock",
          },
        },
      },
    });

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
    expect(releases[1]).toHaveBeenCalledTimes(1);
  });

  it("scrubs CLI context when provisioning fails without poisoning Codex create", async () => {
    const harness = new RpcHarness();
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider(),
      undefined,
      undefined,
      {
        acquire: async () => {
          throw new Error("sidecar unavailable");
        },
      },
    );
    const started = paginatedThread({
      id: "cli-failed-thread",
      threadSource: "cli-failed-correlation",
      turns: [],
    });
    harness.enqueue("thread/start", threadStartResult(started));

    await expect(
      target.create({
        scope,
        applicationThreadId: "application-cli-failed",
        applicationOperationId: "mutation-cli-failed",
        source: { kind: "user" },
        workspace,
        creationCorrelation: "cli-failed-correlation",
      }),
    ).resolves.toMatchObject({ backendConversationId: started.id });
    expect(
      harness.calls.find(({ method }) => method === "thread/start")?.params,
    ).toMatchObject({
      config: {
        "features.step_model_switching": true,
        model_reasoning_effort: "low",
      },
    });
    expect(
      (
        harness.calls.find(({ method }) => method === "thread/start")
          ?.params as {
          config: Record<string, unknown>;
        }
      ).config,
    ).toMatchObject({
      shell_environment_policy: scrubbedAgentToolShellEnvironmentPolicy,
    });
  });

  it("resolves changed CLI eligibility immediately before resume", async () => {
    const harness = new RpcHarness();
    let available = false;
    const acquire = vi.fn(async () =>
      available
        ? availableAgentToolCliEnvironment().acquire(
            scope,
            "application-profile-1",
          )
        : {
            availability: "unavailable" as const,
            reason: "network_disabled" as const,
          },
    );
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider(),
      undefined,
      undefined,
      { acquire },
    );

    const handle = await target.attach(attachInput());
    expect(acquire).not.toHaveBeenCalled();
    available = true;
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());
    await handle.establishProjection({ signal: new AbortController().signal });

    expect(acquire).toHaveBeenCalledWith(scope, "application-profile-1", {
      signal: expect.any(AbortSignal),
    });
    expect(
      harness.calls.find(({ method }) => method === "thread/resume")?.params,
    ).toMatchObject({
      config: {
        "features.step_model_switching": true,
        shell_environment_policy: {
          set: {
            SEDES_AGENT_TOOL_SOURCE_CAPABILITY: agentToolSourceCapability,
          },
        },
      },
    });
  });

  it("scrubs CLI context when current resume eligibility is unavailable", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const handle = await target.attach(attachInput());
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/resume", resumeResult());

    await handle.establishProjection({ signal: new AbortController().signal });

    expect(
      harness.calls.find(({ method }) => method === "thread/resume")?.params,
    ).toEqual({
      threadId: "thread-1",
      model: "gpt-5.6",
      sandbox: "read-only",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      config: {
        model_reasoning_effort: "low",
        "features.step_model_switching": true,
        shell_environment_policy: scrubbedAgentToolShellEnvironmentPolicy,
      },
    });
  });

  it("refuses an empty projection when a failed resume still has materialized history", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const events: BackendConversationEvent[] = [];
    const unsubscribe = handle.subscribe((event) => events.push(event));
    harness.enqueue(
      "thread/read",
      { thread: nativeThread({ turns: [] }) },
      { thread: nativeThread({ turns: [nativeTurn(0)] }) },
    );
    harness.enqueue(
      "thread/resume",
      new CodexRpcRemoteError({
        code: -32600,
        message: "no rollout found for thread id thread-1",
        generation: 1,
        method: "thread/resume",
      }),
    );

    await expect(
      handle.establishProjection({
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(BackendError);

    expect(
      harness.calls
        .filter(
          ({ method }) =>
            method === "thread/read" || method === "thread/resume",
        )
        .map(({ method, params }) => ({ method, params })),
    ).toEqual([
      {
        method: "thread/read",
        params: { threadId: "thread-1", includeTurns: false },
      },
      {
        method: "thread/resume",
        params: {
          threadId: "thread-1",
          model: "gpt-5.6",
          sandbox: "read-only",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          config: {
            model_reasoning_effort: "low",
            "features.step_model_switching": true,
            shell_environment_policy: scrubbedAgentToolShellEnvironmentPolicy,
          },
        },
      },
      {
        method: "thread/read",
        params: { threadId: "thread-1", includeTurns: true },
      },
    ]);
    expect(events).toEqual([]);
    await expect(handle.history({ limit: 1 })).rejects.toMatchObject({
      backendCode: "codex_history_not_established",
    });
    unsubscribe();
    await handle.close();
  });

  it("establishes an empty paginated thread without a compatibility full read", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    harness.enqueue("thread/read", {
      thread: paginatedThread({ status: { type: "notLoaded" } }),
    });
    harness.enqueue(
      "thread/resume",
      new CodexRpcRemoteError({
        code: -32600,
        message: "no rollout found for thread id thread-1",
        generation: 1,
        method: "thread/resume",
      }),
    );

    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(established.snapshot).toMatchObject({
      orderedBackendTurnIds: [],
      runState: "idle",
    });
    expect(established.history.previousCursor).toBeUndefined();
    expect(
      harness.calls.filter(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toEqual([]);
    expect(
      harness.calls.some(
        ({ method }) =>
          method === "thread/turns/list" || method === "thread/items/list",
      ),
    ).toBe(false);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it.each(["legacy", "paginated"] as const)(
    "accepts the first message after a persistent %s session reports unmaterialized history",
    async (historyMode) => {
      const reattachThread = vi.fn(async () => {
        throw new CodexRpcRemoteError({
          code: -32603,
          message: historyMode === "paginated"
            ? "thread empty-persistent-thread is not materialized yet; thread/turns/list is unavailable before first user message"
            : "thread not materialized yet",
          generation: 7,
          method: historyMode === "paginated" ? "thread/turns/list" : "thread/read",
        });
      });
      const detachThread = vi.fn(async () => undefined);
      const harness = new RpcHarness({ reattachThread, detachThread });
      harness.lifecycle("ready", 7);
      const empty = nativeThread({
        id: "empty-persistent-thread",
        historyMode,
        turns: [],
      });
      const handle = await driver(harness).attach(
        attachInput(connection, empty.id),
      );
      harness.enqueue("thread/read", { thread: empty });
      if (historyMode === "legacy") {
        harness.enqueue(
          "thread/read",
          new CodexRpcRemoteError({
            code: -32603,
            message: "thread not materialized yet",
            generation: 7,
            method: "thread/read",
          }),
        );
      }

      try {
        const signal = new AbortController().signal;
        const established = await handle.establishProjection({ signal });
        expect(established.snapshot).toMatchObject({
          orderedBackendTurnIds: [],
          runState: "idle",
        });
        expect(established.history.previousCursor).toBeUndefined();
        expect(reattachThread).toHaveBeenCalledExactlyOnceWith(empty.id, {
          timeoutMilliseconds: 60_000,
          signal: expect.any(AbortSignal),
        });
        expect(
          harness.calls.filter(({ method }) => method === "thread/read"),
        ).toEqual([
          {
            method: "thread/read",
            params: { threadId: empty.id, includeTurns: false },
          },
          ...(historyMode === "legacy"
            ? [
                {
                  method: "thread/read",
                  params: { threadId: empty.id, includeTurns: true },
                },
              ]
            : []),
        ]);
        harness.enqueue("turn/start", {
          turn: {
            ...nativeTurn(1),
            items: [],
            rootTurnId: null,
            itemsView: "notLoaded",
            status: "inProgress",
            completedAt: null,
          },
        });

        await expect(
          handle.submit({
            applicationOperationId: "persistent-first-submit-operation",
            source: { kind: "user" },
            mutationId: "persistent-first-submit-mutation",
            reconciliationToken: "persistent-first-submit-token",
            taskContexts: [],
            contextExcerpts: [],
            attachments: [],
            text: "Start the work.",
          }),
        ).resolves.toMatchObject({
          accepted: true,
          backendTurnId: codexBackendTurnId(empty.id, "turn-1"),
          reconciliationToken: "persistent-first-submit-token",
        });
        expect(
          harness.calls.filter(({ method }) => method === "turn/start"),
        ).toHaveLength(1);
        expect(
          harness.calls.filter(({ method }) => method === "thread/resume"),
        ).toEqual([]);
      } finally {
        await handle.close();
      }
      expect(detachThread).toHaveBeenCalledExactlyOnceWith(empty.id, 7, false);
    },
  );

  it("recovers an empty paginated root with missing source rollout and sends its first Fast turn", async () => {
    const empty = paginatedThread({ id: "empty-missing-source", preview: "" });
    const reattachThread = vi.fn(async () => {
      throw new CodexRpcRemoteError({
        code: -32600,
        message: `invalid paginated history lineage for ${empty.id}: missing source rollout`,
        generation: 7,
        method: "thread/turns/list",
      });
    });
    const harness = new RpcHarness({ reattachThread, detachThread: vi.fn(async () => undefined) });
    harness.lifecycle("ready", 7);
    harness.defaultModelOverrides = {
      serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
    };
    const desired = executionSettingsTuple({ serviceTier: "fast" });
    const observeEffective = vi.fn();
    const handle = await driver(
      harness, connection, new CodexConversationOwnershipRegistry(), { type: "catalog" },
      executionSettingsProvider({
        desiredSettings: () => desired,
        freezeOperationSnapshot: () => ({ settings: desired }),
        observeEffective,
      }),
    ).attach(attachInput(connection, empty.id));
    harness.enqueue("thread/read", { thread: empty }, { thread: empty });
    harness.enqueue("experimentalFeature/list", fastModeFeatures(true));
    try {
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      expect(established.snapshot).toMatchObject({ orderedBackendTurnIds: [], runState: "idle" });
      expect(established.history.previousCursor).toBeUndefined();
      expect(harness.calls.filter(({ method }) => method === "thread/read")).toEqual([
        { method: "thread/read", params: { threadId: empty.id, includeTurns: false } },
        { method: "thread/read", params: { threadId: empty.id, includeTurns: true } },
      ]);
      expect(reattachThread).toHaveBeenCalledExactlyOnceWith(empty.id, {
        timeoutMilliseconds: 60_000,
        signal: expect.any(AbortSignal),
      });
      expect(observeEffective).not.toHaveBeenCalled();
      harness.enqueue("turn/start", {
        turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null },
      });
      await expect(handle.submit({
        applicationOperationId: "missing-source-first-send",
        source: { kind: "user" },
        mutationId: "missing-source-first-send",
        reconciliationToken: "missing-source-first-send",
        taskContexts: [], contextExcerpts: [], attachments: [], text: "Start the work.",
      })).resolves.toMatchObject({ accepted: true });
      expect(harness.calls.filter(({ method }) => method === "turn/start")).toEqual([{
        method: "turn/start",
        params: expect.objectContaining({ threadId: empty.id, serviceTier: "priority", model: desired.model, effort: desired.reasoningEffort }),
      }]);
      expect(harness.calls.filter(({ method }) => method === "thread/resume" || method === "thread/settings/update")).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it("denies missing source rollout recovery after reconnect when earlier history contained turns", async () => {
    const thread = paginatedThread({ id: "lost-history-missing-source" });
    const reattachThread = vi.fn(async () => undefined);
    const harness = new RpcHarness({
      reattachThread,
      detachThread: vi.fn(async () => undefined),
    });
    const handle = await driver(harness).attach(attachInput(connection, thread.id));
    harness.enqueue("thread/read", { thread });
    harness.enqueue("thread/resume", paginatedResumeResult({
      thread,
      shells: [notLoadedTurn(0)],
    }));
    harness.enqueue("thread/items/list", paginatedItems(0));
    try {
      const established = await handle.establishProjection({
        signal: new AbortController().signal,
      });
      expect(established.snapshot.orderedBackendTurnIds).toEqual([
        codexBackendTurnId(thread.id, "turn-0"),
      ]);

      harness.lifecycle("unavailable", 1);
      harness.lifecycle("ready", 2);
      harness.calls.length = 0;
      reattachThread.mockImplementation(async () => {
        throw new CodexRpcRemoteError({
          code: -32600,
          message: `invalid paginated history lineage for ${thread.id}: missing source rollout`,
          generation: 2,
          method: "thread/turns/list",
        });
      });
      const empty = paginatedThread({ id: thread.id, preview: "" });
      harness.enqueue("thread/read", { thread: empty }, { thread: empty });

      await expect(handle.establishProjection({
        signal: new AbortController().signal,
      })).rejects.toMatchObject({ backendCode: "codex_remote_-32600" });
      await expect(handle.history({ limit: 1 })).rejects.toMatchObject({
        backendCode: "codex_history_reconciliation_required",
      });
      expect(reattachThread).toHaveBeenLastCalledWith(thread.id, {
        timeoutMilliseconds: 60_000,
        signal: expect.any(AbortSignal),
      });
      expect(harness.calls).toEqual([{
        method: "thread/read",
        params: { threadId: thread.id, includeTurns: false },
      }]);
    } finally {
      await handle.close();
    }
  });

  it.each([
    { condition: "nonempty preview", overrides: { preview: "Existing conversation" } },
    { condition: "active status", overrides: { status: { type: "active", activeFlags: [] } } },
    { condition: "fork ancestry", overrides: { forkedFromId: "source-thread" } },
    { condition: "parent ancestry", overrides: { parentThreadId: "parent-thread" } },
    { condition: "subagent source", overrides: { source: { subAgent: "review" } } },
    { condition: "existing turns", overrides: { turns: [nativeTurn(0)] } },
  ])("denies missing source rollout recovery for metadata with $condition", async ({ overrides }) => {
    const thread = paginatedThread({ id: "unsafe-missing-source", preview: "", ...overrides });
    const harness = new RpcHarness({
      reattachThread: async () => {
        throw new CodexRpcRemoteError({ code: -32600, message: `invalid paginated history lineage for ${thread.id}: missing source rollout`, generation: 1, method: "thread/turns/list" });
      },
      detachThread: vi.fn(async () => undefined),
    });
    const handle = await driver(harness).attach(attachInput(connection, thread.id));
    harness.enqueue("thread/read", { thread });
    try {
      await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toBeInstanceOf(BackendError);
      await expect(handle.history({ limit: 1 })).rejects.toMatchObject({ backendCode: "codex_history_not_established" });
      expect(harness.calls).toEqual([{ method: "thread/read", params: { threadId: thread.id, includeTurns: false } }]);
    } finally {
      await handle.close();
    }
  });

  it.each([
    { condition: "existing turns", overrides: { turns: [nativeTurn(0)] } },
    { condition: "nonempty preview", overrides: { preview: "Existing conversation" } },
    { condition: "active status", overrides: { status: { type: "active", activeFlags: [] } } },
    { condition: "different native identity", overrides: { id: "different-missing-source-thread" } },
  ])("denies missing source rollout recovery when full history proves $condition", async ({ overrides }) => {
    const empty = paginatedThread({ id: "contradicted-missing-source", preview: "" });
    const harness = new RpcHarness({
      reattachThread: async () => {
        throw new CodexRpcRemoteError({ code: -32600, message: `invalid paginated history lineage for ${empty.id}: missing source rollout`, generation: 1, method: "thread/turns/list" });
      },
      detachThread: vi.fn(async () => undefined),
    });
    const handle = await driver(harness).attach(attachInput(connection, empty.id));
    harness.enqueue("thread/read", { thread: empty }, { thread: paginatedThread({ ...empty, ...overrides }) });
    try {
      await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toBeInstanceOf(BackendError);
      await expect(handle.history({ limit: 1 })).rejects.toMatchObject({ backendCode: "codex_history_not_established" });
      expect(harness.calls).toEqual([
        { method: "thread/read", params: { threadId: empty.id, includeTurns: false } },
        { method: "thread/read", params: { threadId: empty.id, includeTurns: true } },
      ]);
    } finally {
      await handle.close();
    }
  });

  it("denies missing source rollout recovery when the error names another native thread", async () => {
    const empty = paginatedThread({ id: "wrong-error-missing-source", preview: "" });
    const harness = new RpcHarness({
      reattachThread: async () => {
        throw new CodexRpcRemoteError({ code: -32600, message: "invalid paginated history lineage for another-thread: missing source rollout", generation: 1, method: "thread/turns/list" });
      },
      detachThread: vi.fn(async () => undefined),
    });
    const handle = await driver(harness).attach(attachInput(connection, empty.id));
    harness.enqueue("thread/read", { thread: empty });
    try {
      await expect(handle.establishProjection({ signal: new AbortController().signal })).rejects.toMatchObject({ backendCode: "codex_remote_-32600" });
      expect(harness.calls).toEqual([{ method: "thread/read", params: { threadId: empty.id, includeTurns: false } }]);
    } finally {
      await handle.close();
    }
  });

  it("rechecks missing source rollout proof after the full-history read changes generation", async () => {
    const empty = paginatedThread({ id: "generation-missing-source", preview: "" });
    const harness = new RpcHarness({
      reattachThread: async () => {
        throw new CodexRpcRemoteError({ code: -32600, message: `invalid paginated history lineage for ${empty.id}: missing source rollout`, generation: harness.generation, method: "thread/turns/list" });
      },
      detachThread: vi.fn(async () => undefined),
    });
    const handle = await driver(harness).attach(attachInput(connection, empty.id));
    harness.enqueue("thread/read", { thread: empty }, () => {
      harness.lifecycle("ready", 2);
      return { thread: empty };
    }, { thread: empty }, { thread: empty });
    harness.enqueue("experimentalFeature/list", fastModeFeatures(true));
    try {
      await expect(handle.establishProjection({ signal: new AbortController().signal })).resolves.toMatchObject({ snapshot: { orderedBackendTurnIds: [], runState: "idle" } });
      expect(harness.calls.filter(({ method }) => method === "thread/read")).toEqual([
        { method: "thread/read", params: { threadId: empty.id, includeTurns: false } },
        { method: "thread/read", params: { threadId: empty.id, includeTurns: true } },
        { method: "thread/read", params: { threadId: empty.id, includeTurns: false } },
        { method: "thread/read", params: { threadId: empty.id, includeTurns: true } },
      ]);
      expect(harness.calls.filter(({ method }) => method === "experimentalFeature/list")).toHaveLength(1);
      expect(harness.calls.filter(({ method }) => method === "thread/resume" || method === "thread/settings/update")).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it("does not install missing source rollout recovery cancelled during its full-history proof", async () => {
    const empty = paginatedThread({ id: "cancelled-missing-source", preview: "" });
    const harness = new RpcHarness({
      reattachThread: async () => {
        throw new CodexRpcRemoteError({ code: -32600, message: `invalid paginated history lineage for ${empty.id}: missing source rollout`, generation: 1, method: "thread/turns/list" });
      },
      detachThread: vi.fn(async () => undefined),
    });
    const handle = await driver(harness).attach(attachInput(connection, empty.id));
    const controller = new AbortController();
    harness.enqueue("thread/read", { thread: empty }, () => {
      controller.abort(new Error("test_missing_source_proof_cancelled"));
      return { thread: empty };
    });
    try {
      await expect(handle.establishProjection({ signal: controller.signal })).rejects.toMatchObject({ backendCode: "codex_projection_cancelled" });
      await expect(handle.history({ limit: 1 })).rejects.toMatchObject({ backendCode: "codex_history_not_established" });
      expect(harness.calls.filter(({ method }) => method === "experimentalFeature/list" || method === "thread/resume" || method === "thread/settings/update" || method === "turn/start")).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it.each([
    ["legacy", "enabled"],
    ["paginated", "enabled"],
    ["legacy", "disabled"],
    ["paginated", "disabled"],
    ["legacy", "unavailable"],
    ["paginated", "unavailable"],
  ] as const)(
    "refreshes %s empty-thread Fast capability after reconnect when it is %s",
    async (historyMode, featureState) => {
      const reattachThread = vi.fn(async () => {
        throw new CodexRpcRemoteError({
          code: -32600,
          message: "thread not materialized yet",
          generation: 7,
          method: historyMode === "paginated" ? "thread/turns/list" : "thread/read",
        });
      });
      const harness = new RpcHarness({ reattachThread, detachThread: vi.fn(async () => undefined) });
      harness.defaultModelOverrides = {
        serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
      };
      const empty = nativeThread({ id: "empty-fast-recovery", historyMode, turns: [] });
      const applicationThreadId = binding(connection, empty.id).applicationThreadId;
      const fastModeSessions = new CodexFastModeSessionRegistry();
      harness.enqueue("experimentalFeature/list", fastModeFeatures(true));
      await fastModeSessions.refresh({
        scope,
        applicationThreadId,
        nativeThreadId: empty.id,
        connectionGeneration: 1,
        client: harness.facade,
      });
      harness.lifecycle("ready", 7);
      expect(fastModeSessions.projection(scope, applicationThreadId)).toMatchObject({
        availability: "unavailable",
        unavailableReason: "generation_changed",
      });
      let desired = executionSettingsTuple({ serviceTier: "fast" });
      const resolveUnavailableServiceTier = vi.fn(() => {
        desired = { ...desired, serviceTier: "standard" };
        return desired;
      });
      const observeEffective = vi.fn();
      const handle = await driver(
        harness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({
          desiredSettings: () => desired,
          freezeOperationSnapshot: () => ({ settings: desired }),
          resolveUnavailableServiceTier,
          observeEffective,
        }),
        undefined,
        undefined,
        unavailableCodexAgentToolCliEnvironmentProvider,
        fastModeSessions,
      ).attach(attachInput(connection, empty.id));
      harness.enqueue("thread/read", { thread: empty });
      if (historyMode === "legacy") {
        harness.enqueue("thread/read", new CodexRpcRemoteError({
          code: -32600,
          message: "thread not materialized yet",
          generation: 7,
          method: "thread/read",
        }));
      }
      harness.enqueue("experimentalFeature/list", featureState === "unavailable"
        ? new CodexRpcRemoteError({ code: -32001, message: "feature catalog unavailable", generation: 7, method: "experimentalFeature/list" })
        : fastModeFeatures(featureState === "enabled"));

      try {
        const established = await handle.establishProjection({ signal: new AbortController().signal });
        expect(established.snapshot).toMatchObject({ orderedBackendTurnIds: [], runState: "idle" });
        expect(harness.calls.filter(({ method }) => method === "experimentalFeature/list")).toHaveLength(2);
        expect(observeEffective).not.toHaveBeenCalled();
        expect(fastModeSessions.projection(scope, applicationThreadId)).toMatchObject({
          fastEnabled: featureState !== "disabled",
          ultrafastEnabled: featureState !== "disabled",
          availability: featureState === "enabled" ? "available" : "unavailable",
          ...(featureState === "disabled" ? { unavailableReason: "feature_disabled" } : {}),
          ...(featureState === "unavailable" ? { unavailableReason: "feature_unavailable" } : {}),
        });
        if (featureState === "disabled") {
          expect(resolveUnavailableServiceTier).toHaveBeenCalledWith(scope, { applicationThreadId, unavailableServiceTiers: ["fast", "ultrafast"], now: expect.any(Number) });
          expect(desired.serviceTier).toBe("standard");
        } else {
          expect(resolveUnavailableServiceTier).not.toHaveBeenCalled();
          expect(desired.serviceTier).toBe("fast");
        }
        const submission = {
          applicationOperationId: "empty-fast-first-submit",
          source: { kind: "user" as const },
          mutationId: "empty-fast-first-submit",
          reconciliationToken: "empty-fast-first-submit",
          taskContexts: [],
          contextExcerpts: [],
          attachments: [],
          text: "Start the work.",
        };
        if (featureState === "unavailable") {
          await expect(handle.submit(submission)).rejects.toMatchObject({ backendCode: "codex_execution_settings_catalog_rejected" });
          expect(harness.calls.filter(({ method }) => method === "turn/start")).toEqual([]);
        } else {
          harness.enqueue("turn/start", {
            turn: { ...nativeTurn(1), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null },
          });
          await expect(handle.submit(submission)).resolves.toMatchObject({ accepted: true });
          expect(harness.calls.filter(({ method }) => method === "turn/start")).toEqual([{
            method: "turn/start",
            params: expect.objectContaining({ threadId: empty.id, model: desired.model, effort: "low", serviceTier: featureState === "enabled" ? "priority" : "default" }),
          }]);
        }
        expect(harness.calls.filter(({ method }) => method === "thread/resume" || method === "thread/settings/update")).toEqual([]);
      } finally {
        await handle.close();
      }
    },
  );

  it.each(["legacy", "paginated"] as const)(
    "retries %s empty-thread recovery when its generation changes during Fast refresh",
    async (historyMode) => {
      const empty = nativeThread({ id: "empty-fast-generation-race", historyMode, turns: [] });
      const harness = new RpcHarness({
        reattachThread: async () => { throw new CodexRpcRemoteError({ code: -32600, message: "thread not materialized yet", generation: harness.generation, method: "thread/read" }); },
        detachThread: vi.fn(async () => undefined),
      });
      harness.defaultModelOverrides = {
        serviceTiers: [{ id: "priority", name: "Fast", description: "Fast" }],
      };
      const desired = executionSettingsTuple({ serviceTier: "fast" });
      const resolveUnavailableServiceTier = vi.fn(() => ({ ...desired, serviceTier: "standard" as const }));
      const fastModeSessions = new CodexFastModeSessionRegistry();
      const handle = await driver(
        harness, connection, new CodexConversationOwnershipRegistry(), { type: "catalog" },
        executionSettingsProvider({
          desiredSettings: () => desired,
          freezeOperationSnapshot: () => ({ settings: desired }),
          resolveUnavailableServiceTier,
        }),
        undefined, undefined, unavailableCodexAgentToolCliEnvironmentProvider, fastModeSessions,
      ).attach(attachInput(connection, empty.id));
      const readAttempt = () => {
        harness.enqueue("thread/read", { thread: empty });
        if (historyMode === "legacy") harness.enqueue("thread/read", () => { throw new CodexRpcRemoteError({ code: -32600, message: "thread not materialized yet", generation: harness.generation, method: "thread/read" }); });
      };
      readAttempt();
      readAttempt();
      harness.enqueue("experimentalFeature/list", () => {
        harness.lifecycle("ready", 2);
        return fastModeFeatures(false);
      }, fastModeFeatures(true));
      try {
        await expect(handle.establishProjection({ signal: new AbortController().signal })).resolves.toMatchObject({ snapshot: { orderedBackendTurnIds: [], runState: "idle" } });
        expect(harness.calls.filter(({ method }) => method === "thread/read")).toHaveLength(historyMode === "legacy" ? 4 : 2);
        expect(harness.calls.filter(({ method }) => method === "experimentalFeature/list")).toHaveLength(2);
        expect(fastModeSessions.projection(scope, binding(connection, empty.id).applicationThreadId)).toMatchObject({ fastEnabled: true, ultrafastEnabled: true, availability: "available" });
        expect(resolveUnavailableServiceTier).not.toHaveBeenCalled();
      } finally {
        await handle.close();
      }
    },
  );

  it.each(["legacy", "paginated"] as const)(
    "does not install %s empty-thread recovery cancelled during Fast refresh",
    async (historyMode) => {
      const empty = nativeThread({ id: "empty-fast-cancelled", historyMode, turns: [] });
      const harness = new RpcHarness({
        reattachThread: async () => { throw new CodexRpcRemoteError({ code: -32600, message: "thread not materialized yet", generation: 1, method: "thread/read" }); },
        detachThread: vi.fn(async () => undefined),
      });
      const handle = await driver(harness).attach(attachInput(connection, empty.id));
      harness.enqueue("thread/read", { thread: empty });
      if (historyMode === "legacy") harness.enqueue("thread/read", new CodexRpcRemoteError({ code: -32600, message: "thread not materialized yet", generation: 1, method: "thread/read" }));
      const controller = new AbortController();
      harness.enqueue("experimentalFeature/list", () => {
        controller.abort(new Error("test_empty_recovery_cancelled"));
        return fastModeFeatures(true);
      });
      try {
        await expect(handle.establishProjection({ signal: controller.signal })).rejects.toMatchObject({ backendCode: "codex_projection_cancelled" });
        await expect(handle.history({ limit: 1 })).rejects.toMatchObject({ backendCode: "codex_history_not_established" });
        expect(harness.calls.filter(({ method }) => method === "turn/start")).toEqual([]);
      } finally {
        await handle.close();
      }
    },
  );

  it("fails closed on unrelated persistent reattach errors for an empty session", async () => {
    const reattachThread = vi.fn(async () => {
      throw new CodexRpcRemoteError({
        code: -32001,
        message: "server overloaded",
        generation: 1,
        method: "thread/turns/list",
      });
    });
    const harness = new RpcHarness({
      reattachThread,
      detachThread: vi.fn(async () => undefined),
    });
    const handle = await attachIdle(harness);
    const events: BackendConversationEvent[] = [];
    const unsubscribe = handle.subscribe((event) => events.push(event));
    harness.enqueue("thread/read", { thread: paginatedThread() });

    try {
      await expect(
        handle.establishProjection({
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({
        category: "overloaded",
        backendCode: "codex_remote_overloaded",
      });
      await expect(handle.history({ limit: 1 })).rejects.toMatchObject({
        backendCode: "codex_history_not_established",
      });
      expect(events).toEqual([]);
      expect(reattachThread).toHaveBeenCalledTimes(1);
      expect(harness.calls).toEqual([
        {
          method: "thread/read",
          params: { threadId: "thread-1", includeTurns: false },
        },
      ]);
    } finally {
      unsubscribe();
      await handle.close();
    }
  });

  it("keeps fork settings authoritative while reconciling an empty provider-created thread", async () => {
    const harness = new RpcHarness();
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider(),
      undefined,
      undefined,
      availableAgentToolCliEnvironment(),
    );
    const empty = nativeThread({ id: "empty-created-thread", turns: [] });
    const unmaterialized = () =>
      new CodexRpcRemoteError({
        code: -32603,
        message: "thread not materialized yet",
        generation: 1,
        method: "thread/read",
      });

    const handle = await target.attach(attachInput(connection, empty.id));
    harness.enqueue("thread/read", { thread: empty }, unmaterialized());
    harness.enqueue(
      "thread/resume",
      new CodexRpcRemoteError({
        code: -32600,
        message: "no rollout found for thread id empty-created-thread",
        generation: 1,
        method: "thread/resume",
      }),
    );
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(
      harness.calls
        .filter(
          ({ method }) =>
            method === "thread/read" || method === "thread/resume",
        )
        .map(({ method, params }) => ({ method, params })),
    ).toEqual([
      {
        method: "thread/read",
        params: { threadId: empty.id, includeTurns: false },
      },
      {
        method: "thread/resume",
        params: expect.objectContaining({ threadId: empty.id }),
      },
      {
        method: "thread/read",
        params: { threadId: empty.id, includeTurns: true },
      },
    ]);
    expect(
      harness.calls.find(({ method }) => method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: empty.id,
      config: {
        "features.step_model_switching": true,
        shell_environment_policy: {
          set: {
            SEDES_AGENT_TOOL_SOURCE_CAPABILITY: agentToolSourceCapability,
          },
        },
      },
    });
    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      branching: {
        availability: "available",
      },
      effectiveSettings: {
        model: {
          provider: connection.id,
          id: "gpt-5.6",
        },
        thinkingLevel: "low",
      },
    });
    established.subscribeFromNext(() => undefined)();

    const action = {
      applicationOperationId: "initial-title",
      action: "rename" as const,
      title: "Sprint notes",
    };
    harness.enqueue("thread/read", { thread: empty });
    harness.enqueue(
      "thread/name/set",
      new CodexRpcDeliveryError({
        code: "codex_response_lost",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/name/set",
      }),
    );
    await expect(handle.perform(action)).rejects.toMatchObject({
      crossedSubmissionBoundary: true,
    });
    harness.enqueue("thread/read", {
      thread: { ...empty, name: action.title },
    });
    await expect(handle.reconcileAction(action)).resolves.toEqual({
      outcome: "accepted",
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/name/set"),
    ).toHaveLength(1);
    expect(
      harness.calls.filter(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === false,
      ),
    ).toHaveLength(3);
    expect(
      harness.calls.filter(
        ({ method, params }) =>
          method === "thread/read" &&
          (params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("accepts a Codex steer at once when its exact item precedes the response", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const submitted = await handle.submit({
      applicationOperationId: "early-item-submit",
      source: { kind: "user" },
      mutationId: "early-item-submit",
      reconciliationToken: "early-item-submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "Start",
    });
    harness.enqueue("turn/steer", () => {
      harness.notify("item/started", {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          type: "userMessage",
          id: "early-steer-item",
          clientId: codexClientUserMessageId({
            toolProvenanceKey,
            tenantId: scope.tenantId,
            principalId: scope.principalId,
            backendInstanceId: instance.id,
            nativeThreadId: "thread-1",
            correlationAncestorThreadIds: [],
            applicationOperationId: "early-item-steer",
            reconciliationToken: "early-item-steer-token",
          }),
          content: [{ type: "text", text: "Already drained", text_elements: [] }],
        },
        startedAtMs: 1_700_000_002_000,
      });
      return { turnId: "turn-1" };
    });
    await expect(
      handle.steer({
        applicationOperationId: "early-item-steer",
        mutationId: "early-item-steer",
        reconciliationToken: "early-item-steer-token",
        target: { kind: "turn", turnId: submitted.backendTurnId! },
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "Already drained",
      }),
    ).resolves.toMatchObject({
      status: "accepted",
      backendTurnId: submitted.backendTurnId,
    });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("steers the first turn of an initially unmaterialized thread from its accepted settings", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const empty = nativeThread({ id: "empty-created-thread", turns: [] });
    const unmaterialized = () =>
      new CodexRpcRemoteError({
        code: -32603,
        message: "thread not materialized yet",
        generation: 1,
        method: "thread/read",
      });

    const handle = await target.attach(attachInput(connection, empty.id));
    harness.enqueue("thread/read", { thread: empty }, unmaterialized());
    harness.enqueue(
      "thread/resume",
      new CodexRpcRemoteError({
        code: -32600,
        message: "no rollout found for thread id empty-created-thread",
        generation: 1,
        method: "thread/resume",
      }),
    );
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(
      harness.calls
        .filter(
          ({ method }) =>
            method === "thread/read" || method === "thread/resume",
        )
        .map(({ method, params }) => ({ method, params })),
    ).toEqual([
      {
        method: "thread/read",
        params: { threadId: empty.id, includeTurns: false },
      },
      {
        method: "thread/resume",
        params: expect.objectContaining({ threadId: empty.id }),
      },
      {
        method: "thread/read",
        params: { threadId: empty.id, includeTurns: true },
      },
    ]);
    harness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    const submitted = await handle.submit({
      applicationOperationId: "first-submit-operation",
      source: { kind: "user" },
      mutationId: "first-submit-mutation",
      reconciliationToken: "first-submit-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "Start the work.",
    });
    harness.enqueue("turn/steer", { turnId: "turn-1" });

    await expect(
      handle.steer({
        applicationOperationId: "first-steer-operation",
        mutationId: "first-steer-mutation",
        reconciliationToken: "first-steer-token",
        target: { kind: "turn", turnId: submitted.backendTurnId! },
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "Continue with this clarification.",
      }),
    ).resolves.toMatchObject({
      status: "pending_materialization",
      reconciliationToken: "first-steer-token",
    });
    expect(
      harness.calls.filter(({ method }) => method === "turn/steer"),
    ).toHaveLength(1);

    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("propagates durable automation source to create and submit snapshot freezes", async () => {
    const source = {
      kind: "automation" as const,
      automationId: "automation-source-1",
      automationRunId: "automation-run-source-1",
    };
    const automationPolicy = executionSettingsTuple({
      sandboxMode: "workspace-write",
      networkAccess: "enabled",
      approvalPolicy: "on-request",
    });
    const createHarness = new RpcHarness();
    const createFreeze = vi.fn(() => ({
      settings: automationPolicy,
    }));
    const createDriver = driver(
      createHarness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider({ freezeOperationSnapshot: createFreeze }),
    );
    const started = paginatedThread({
      id: "automation-created-thread",
      threadSource: "automation-create-correlation",
      turns: [],
    });
    createHarness.enqueue("thread/start", threadStartResult(started));

    await expect(
      createDriver.create({
        scope,
        applicationThreadId: "automation-created-application-thread",
        applicationOperationId: "automation-create-operation",
        source,
        workspace,
        creationCorrelation: "automation-create-correlation",
      }),
    ).resolves.toMatchObject({
      backendConversationId: "automation-created-thread",
    });
    expect(createFreeze).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        applicationThreadId: "automation-created-application-thread",
        applicationOperationId: "automation-create-operation",
        source,
      }),
    );
    expect(
      createHarness.calls.find(({ method }) => method === "thread/start")
        ?.params,
    ).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      config: {
        "sandbox_workspace_write.network_access": true,
      },
    });

    const submitHarness = new RpcHarness();
    const submitFreeze = vi.fn(() => ({
      settings: automationPolicy,
    }));
    const submitHandle = await attachIdle(
      submitHarness,
      driver(
        submitHarness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        executionSettingsProvider({ freezeOperationSnapshot: submitFreeze }),
      ),
    );
    await establish(submitHarness, submitHandle);
    submitHarness.enqueue("turn/start", {
      turn: {
        ...nativeTurn(1),
        items: [],
        rootTurnId: null,
        itemsView: "notLoaded",
        status: "inProgress",
        completedAt: null,
      },
    });
    await expect(
      submitHandle.submit({
        applicationOperationId: "automation-submit-operation",
        mutationId: "automation-submit-mutation",
        source,
        reconciliationToken: "automation-submit-token",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "run automation",
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(submitFreeze).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        applicationThreadId: binding().applicationThreadId,
        applicationOperationId: "automation-submit-operation",
        source,
      }),
    );
    expect(
      submitHarness.calls.find(({ method }) => method === "turn/start")?.params,
    ).toMatchObject({
      approvalPolicy: "on-request",
      sandboxPolicy: {
        type: "workspaceWrite",
        networkAccess: true,
      },
    });
    submitHarness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await submitHandle.close();
  });

  it("propagates a frozen execution-policy rejection before provider requests", async () => {
    const source = {
      kind: "automation" as const,
      automationId: "automation-policy-1",
      automationRunId: "automation-run-policy-1",
    };
    const rejectedProvider = (policyLabel: "workspace" | "unrestricted") =>
      executionSettingsProvider({
        freezeOperationSnapshot: vi.fn((_scope, input) => {
          expect(input.source).toEqual(source);
          throw new BackendError({
            category: "rejected",
            retryable: false,
            crossedSubmissionBoundary: false,
            safeMessage: `Execution policy rejected for ${policyLabel}.`,
            backendCode: "codex_execution_policy_rejected",
          });
        }),
      });

    const createHarness = new RpcHarness();
    const createDriver = driver(
      createHarness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      rejectedProvider("workspace"),
    );
    await expect(
      createDriver.create({
        scope,
        applicationThreadId: "rejected-automation-create",
        applicationOperationId: "rejected-automation-create-operation",
        source,
        workspace,
        creationCorrelation: "rejected-automation-create-correlation",
      }),
    ).rejects.toMatchObject({
      backendCode: "codex_execution_policy_rejected",
      crossedSubmissionBoundary: false,
    });
    expect(
      createHarness.calls.some(({ method }) => method === "thread/start"),
    ).toBe(false);

    const submitHarness = new RpcHarness();
    const submitHandle = await attachIdle(
      submitHarness,
      driver(
        submitHarness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        rejectedProvider("unrestricted"),
      ),
    );
    await establish(submitHarness, submitHandle);
    await expect(
      submitHandle.submit({
        applicationOperationId: "rejected-automation-submit-operation",
        mutationId: "rejected-automation-submit-mutation",
        source,
        reconciliationToken: "rejected-automation-submit-token",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "reject automation",
      }),
    ).rejects.toMatchObject({
      backendCode: "codex_execution_policy_rejected",
      crossedSubmissionBoundary: false,
    });
    expect(
      submitHarness.calls.some(({ method }) => method === "turn/start"),
    ).toBe(false);
    submitHarness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await submitHandle.close();
  });

  it("rechecks frozen models against current policy and catalog before provider mutation", async () => {
    const removedSettings = executionSettingsProvider({
      freezeOperationSnapshot: () => ({
        settings: executionSettingsTuple({ model: "removed-model" }),
      }),
    });
    const policyHarness = new RpcHarness();
    const policyDriver = driver(
      policyHarness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "allowlist", allowed: [{ modelIds: ["gpt-5.6"] }] },
      removedSettings,
    );
    await expect(
      policyDriver.create({
        scope,
        applicationThreadId: "removed-policy-create",
        applicationOperationId: "removed-policy-operation",
        source: { kind: "user" },
        workspace,
        creationCorrelation: "removed-policy-correlation",
      }),
    ).rejects.toMatchObject({
      backendCode: "codex_execution_settings_policy_rejected",
      crossedSubmissionBoundary: false,
    });
    expect(
      policyHarness.calls.some(
        ({ method }) => method === "model/list" || method === "thread/start",
      ),
    ).toBe(false);

    const catalogHarness = new RpcHarness();
    const catalogHandle = await attachIdle(
      catalogHarness,
      driver(
        catalogHarness,
        connection,
        new CodexConversationOwnershipRegistry(),
        { type: "catalog" },
        removedSettings,
      ),
    );
    await establish(catalogHarness, catalogHandle);
    await expect(
      catalogHandle.submit({
        applicationOperationId: "removed-catalog-submit",
        mutationId: "removed-catalog-mutation",
        source: { kind: "user" },
        reconciliationToken: "removed-catalog-token",
        taskContexts: [],
        contextExcerpts: [],
        attachments: [],
        text: "must not submit",
      }),
    ).rejects.toMatchObject({
      backendCode: "codex_execution_settings_catalog_rejected",
      crossedSubmissionBoundary: false,
    });
    // Establishment checks the resume baseline and the import candidate;
    // submission then rechecks the frozen model.
    expect(
      catalogHarness.calls.filter(({ method }) => method === "model/list"),
    ).toHaveLength(3);
    expect(
      catalogHarness.calls.some(({ method }) => method === "turn/start"),
    ).toBe(false);
    catalogHarness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await catalogHandle.close();
  });

  it("records a detailed custom workspace create response", async () => {
    const harness = new RpcHarness();
    const observeEffective = vi.fn();
    const target = driver(
      harness,
      connection,
      new CodexConversationOwnershipRegistry(),
      { type: "catalog" },
      executionSettingsProvider({
        freezeOperationSnapshot: () => ({
          settings: executionSettingsTuple({
            sandboxMode: "workspace-write",
            networkAccess: "enabled",
            approvalPolicy: "on-request",
          }),
        }),
        observeEffective,
      }),
    );
    const started = paginatedThread({
      id: "created-drifted-thread",
      threadSource: "create-drift-correlation",
      turns: [],
    });
    harness.enqueue("thread/start", {
      ...threadStartResult(started),
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: {
        type: "workspaceWrite",
        writableRoots: ["/tmp"],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    });

    await expect(
      target.create({
        scope,
        applicationThreadId: "application-create-drift",
        applicationOperationId: "mutation-create-drift",
        source: { kind: "user" },
        workspace,
        creationCorrelation: "create-drift-correlation",
      }),
    ).resolves.toMatchObject({
      backendConversationId: "created-drifted-thread",
    });
    expect(
      harness.calls.find(({ method }) => method === "thread/start")?.params,
    ).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      config: {
        "sandbox_workspace_write.network_access": true,
        "sandbox_workspace_write.exclude_tmpdir_env_var": true,
        "sandbox_workspace_write.exclude_slash_tmp": true,
        model_reasoning_effort: "low",
      },
    });
    expect(observeEffective).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        applicationThreadId: "application-create-drift",
        confirmationGeneration: 1,
        settings: {
          model: "gpt-5.6",
          reasoningEffort: "low",
          serviceTier: "standard",
          serviceTierClassification: "recognized",
          sandboxMode: null,
          sandboxClassification: "external_custom",
          networkAccess: "disabled",
          networkClassification: "recognized",
          approvalPolicy: "on-request",
          approvalPolicyClassification: "recognized",
          approvalReviewer: "user",
          approvalReviewerClassification: "recognized",
          policyObservation: "complete",
        },
      }),
    );
  });

  it("does not adopt a matching start notification when the create response is lost", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    const notificationThread = paginatedThread({
      id: "notification-only-thread",
      threadSource: "create-correlation-notification-only",
      turns: [],
    });
    harness.enqueue(
      "thread/start",
      (_params: unknown, activeHarness: RpcHarness) => {
        activeHarness.notify("thread/started", {
          thread: notificationThread,
        });
        throw new CodexRpcDeliveryError({
          code: "create_response_lost_after_notification",
          delivery: "sent_outcome_unknown",
          generation: 1,
          method: "thread/start",
        });
      },
    );

    await expect(
      target.create({
        scope,
        applicationThreadId: "application-create-notification-only",
        applicationOperationId: "mutation-create-notification-only",
        source: { kind: "user" },
        workspace,
        creationCorrelation: "create-correlation-notification-only",
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      backendCode: "create_response_lost_after_notification",
      crossedSubmissionBoundary: true,
    });
    expect(harness.facade.lifecycleSnapshot()).toEqual({
      state: "unavailable",
      generation: 1,
    });
    expect(
      harness.calls.filter(({ method }) => method === "thread/start"),
    ).toHaveLength(1);
  });

  it("rejects application-assigned create identity and missing correlation", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    await expect(
      target.create({
        scope,
        applicationThreadId: "application-create-2",
        applicationOperationId: "mutation-create-2",
        source: { kind: "user" },
        workspace,
        requestedBackendConversationId: "app-assigned",
      }),
    ).rejects.toMatchObject({
      backendCode: "codex_create_requested_id_forbidden",
    });
    await expect(
      target.create({
        scope,
        applicationThreadId: "application-create-3",
        applicationOperationId: "mutation-create-3",
        source: { kind: "user" },
        workspace,
      }),
    ).rejects.toMatchObject({
      backendCode: "codex_create_correlation_invalid",
    });
  });

  it("marks maybe-sent create failures as crossed and not-sent as retryable", async () => {
    const harness = new RpcHarness();
    const target = driver(harness);
    harness.enqueue("thread/start", async () => {
      throw new CodexRpcDeliveryError({
        code: "create_unknown",
        delivery: "sent_outcome_unknown",
        generation: 1,
        method: "thread/start",
      });
    });
    await expect(
      target.create({
        scope,
        applicationThreadId: "application-create-4",
        applicationOperationId: "mutation-create-4",
        source: { kind: "user" },
        workspace,
        creationCorrelation: "create-correlation-unknown",
      }),
    ).rejects.toMatchObject({
      category: "submission_unknown",
      crossedSubmissionBoundary: true,
    });
    expect(harness.facade.lifecycleSnapshot()).toEqual({
      state: "unavailable",
      generation: 1,
    });

    harness.lifecycle("ready", 2);

    harness.enqueue("thread/start", async () => {
      throw new CodexRpcDeliveryError({
        code: "create_not_sent",
        delivery: "not_sent",
        generation: 2,
        method: "thread/start",
      });
    });
    await expect(
      target.create({
        scope,
        applicationThreadId: "application-create-5",
        applicationOperationId: "mutation-create-5",
        source: { kind: "user" },
        workspace,
        creationCorrelation: "create-correlation-not-sent",
      }),
    ).rejects.toMatchObject({
      category: "unavailable",
      crossedSubmissionBoundary: false,
    });
  });

  it("maps bounded binding failures at mutation and create boundaries without exposing provider diagnostics", async () => {
    const mutationHarness = new RpcHarness();
    const handle = await attachIdle(mutationHarness);
    await establish(mutationHarness, handle);
    mutationHarness.enqueue(
      "turn/start",
      new CodexAppServerBindingError({
        code: "codex_app_server_client_request_result_invalid",
        direction: "client_request_result",
        method: "turn/start",
      }),
    );
    const mutation = handle.submit({
      applicationOperationId: "binding-result-submit",
      mutationId: "binding-result-mutation",
      source: { kind: "user" },
      reconciliationToken: "binding-result-token",
      taskContexts: [],
      contextExcerpts: [],
      attachments: [],
      text: "start",
    });
    await expect(mutation).rejects.toMatchObject({
      category: "submission_unknown",
      backendCode: "codex_mutation_response_invalid",
      safeMessage:
        "Codex returned an invalid mutation response; its outcome is unknown.",
      crossedSubmissionBoundary: true,
    });
    mutationHarness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();

    for (const [direction, expected] of [
      [
        "client_request_params",
        {
          category: "rejected",
          backendCode: "codex_create_input_invalid",
          crossedSubmissionBoundary: false,
        },
      ],
      [
        "client_request_result",
        {
          category: "submission_unknown",
          backendCode: "codex_create_response_invalid",
          crossedSubmissionBoundary: true,
        },
      ],
    ] as const) {
      const createHarness = new RpcHarness();
      createHarness.enqueue(
        "thread/start",
        new CodexAppServerBindingError({
          code: `codex_app_server_${direction}_invalid`,
          direction,
          method: "thread/start",
        }),
      );
      const creation = driver(createHarness).create({
        scope,
        applicationThreadId: `application-create-${direction}`,
        applicationOperationId: `mutation-create-${direction}`,
        source: { kind: "user" },
        workspace,
        creationCorrelation: `create-correlation-${direction}`,
      });
      await expect(creation).rejects.toMatchObject(expected);
      expect(createHarness.retirements).toEqual(
        direction === "client_request_result" ? [1] : [],
      );
    }

    const forkHarness = new RpcHarness();
    const forkDriver = driver(forkHarness);
    const source = nativeThread();
    enqueueCompleteLegacyRead(forkHarness, source);
    const checkpoint = await forkDriver.resolveBranchCheckpoint({
      ...attachInput(),
      selection: latestCompleted("turn-0"),
    });
    enqueueCompleteLegacyRead(forkHarness, source);
    forkHarness.enqueue(
      "thread/fork",
      new CodexAppServerBindingError({
        code: "codex_app_server_client_request_params_invalid",
        direction: "client_request_params",
        method: "thread/fork",
      }),
    );
    await expect(
      forkDriver.branchConversation({
        scope,
        childApplicationThreadId: "application-binding-fork-child",
        applicationOperationId: "operation-binding-fork-child",
        source: { kind: "user" },
        sourceBinding: binding(),
        sourceOpaqueBindingDetail: attachInput().opaqueBindingDetail,
        workspace,
        sourceCheckpoint: checkpoint,
        creationCorrelation: "binding-fork-correlation",
      }),
    ).rejects.toMatchObject({
      category: "rejected",
      backendCode: "codex_fork_input_invalid",
      crossedSubmissionBoundary: false,
    });
    expect(forkHarness.retirements).toEqual([]);
  });
});

describe("CodexBackendDriverFactory", () => {
  it.each(["none", "local", "remote"])("shares ownership and stable drivers across profiles with residency=%s", async mode => {
    const retire = vi.fn(async () => {});
    const wake = vi.fn();
    const residency = mode !== "none" ? new RetainedRuntimeLifecycle({ wake, retire }) : undefined;
    const detachThread = vi.fn(async () => {});
    const harness = new RpcHarness(mode === "remote" ? {
      reattachThread: async () => undefined, detachThread,
    } : undefined, residency);
    const factory = new CodexBackendDriverFactory({
    usageSink: NO_USAGE_SINK,
    nativeNamespace: "test-codex-store",
      scope,
      instance,
      client: harness.facade,
      serverRequests: harness.serverRequests,
      toolProvenanceKey,
      modelPolicy: catalogModelPolicy,
      executionSettings: executionSettingsProvider(),
      outputArtifacts: createInMemoryOutputArtifactPublisher(),
      viewedImageCapture: { capture: async () => undefined },
      fastModeSessions: new CodexFastModeSessionRegistry(),
      agentToolCliEnvironment: unavailableCodexAgentToolCliEnvironmentProvider,
      materializedConnections: [
        connection,
        connectionProfile("profile-2", "template-2"),
      ],
      connections: [
        {
          id: "template-1",
          enabled: true,
          configuration: {
            defaults: {
              sandboxMode: "read-only",
              networkAccess: "disabled",
              approvalPolicy: "never",
              approvalReviewer: "user",
              model: { type: "catalogDefault" },
            },
          },
        },
        {
          id: "template-2",
          enabled: true,
          configuration: {
            defaults: {
              sandboxMode: "read-only",
              networkAccess: "disabled",
              approvalPolicy: "never",
              approvalReviewer: "user",
              model: { type: "catalogDefault" },
            },
          },
        },
      ],
    });
    expect(factory.supportsConversationCreation).toBe(true);
    expect(factory.creationIdentity.assignment).toBe("provider");
    expect(() =>
      factory.create({
        ...connection,
        executionEnvironmentId: "forged-environment",
      }),
    ).toThrow("codex_driver_factory_connection_mismatch");
    expect(harness.calls).toEqual([]);
    expect(factory.create(connection)).toBe(factory.create(connection));
    expect(() => factory.create({ ...connection, label: "changed" })).toThrow(
      "codex_driver_factory_connection_mismatch",
    );
    expect(
      factory.create(connectionProfile("profile-2", "template-2")),
    ).not.toBe(factory.create(connection));
    expect(() =>
      factory.create({
        ...connection,
        id: "unknown",
        templateId: "unknown",
      }),
    ).toThrow("codex_driver_factory_connection_mismatch");
    if (residency) {
      harness.facade.updateLifecycle({ state: "idle", generation: harness.generation });
      await expect(factory.create(connection).nativeArchive!({ ...attachInput(), action: "archive" }))
        .rejects.toMatchObject({ backendCode: "codex_daemon_not_ready" });
      expect(wake).not.toHaveBeenCalled();
      expect(harness.calls).toEqual([]);
      harness.lifecycle("ready");
      const previous = residency.retain();
      const created = { backendConversationId: binding().backendConversationId, reconciliationToken: "created", opaqueBindingDetail: attachInput().opaqueBindingDetail };
      const create = vi.spyOn(CodexConversationBackendDriver.prototype, "create").mockImplementationOnce(async () => {
        await previous.release(true);
        return created;
      });
      try {
        const driver = factory.create(connection);
        await driver.create({} as Parameters<typeof driver.create>[0]);
        expect(retire).not.toHaveBeenCalled();
        const handle = await driver.attach(attachInput());
        expect(retire).not.toHaveBeenCalled();
        await handle.close({ reason: "evicted" });
        expect(retire).toHaveBeenCalledTimes(1);
      } finally { create.mockRestore(); }

      retire.mockClear();
      const source = residency.retain();
      const forked = { backendConversationId: "unopened-fork", reconciliationToken: "forked", opaqueBindingDetail: "fork-detail" };
      const fork = vi.spyOn(CodexConversationBackendDriver.prototype, "branchConversation").mockResolvedValueOnce(forked);
      try {
        const driver = factory.create(connection);
        await expect(driver.branchConversation({} as Parameters<typeof driver.branchConversation>[0])).resolves.toEqual(forked);
        expect(retire).not.toHaveBeenCalled();
        if (mode === "remote") expect(detachThread).toHaveBeenCalledWith("unopened-fork", harness.generation, true);
        await source.release(true);
        expect(retire).toHaveBeenCalledOnce();

        // Eviction can also race the fork response. The complete fork operation
        // protects that response, then retires without requiring child attach.
        retire.mockClear();
        const otherSource = residency.retain();
        fork.mockImplementationOnce(async () => { await otherSource.release(true); return forked; });
        if (mode === "remote") detachThread.mockRejectedValueOnce(new Error("release_response_lost"));
        await expect(driver.branchConversation({} as Parameters<typeof driver.branchConversation>[0])).resolves.toEqual(forked);
        expect(retire).toHaveBeenCalledOnce();
      } finally { fork.mockRestore(); }
    }
  });

  it("snapshots the configured model policy before constructing profile drivers", async () => {
    const harness = new RpcHarness();
    const allowed = [{ modelIds: ["gpt-5.6"] }];
    const factory = new CodexBackendDriverFactory({
    usageSink: NO_USAGE_SINK,
    nativeNamespace: "test-codex-store",
      scope,
      instance,
      client: harness.facade,
      serverRequests: harness.serverRequests,
      toolProvenanceKey,
      modelPolicy: compileBackendModelPolicy(
        { type: "allowlist", allowed },
        "model_effort",
      ),
      executionSettings: executionSettingsProvider(),
      outputArtifacts: createInMemoryOutputArtifactPublisher(),
      viewedImageCapture: { capture: async () => undefined },
      fastModeSessions: new CodexFastModeSessionRegistry(),
      agentToolCliEnvironment: unavailableCodexAgentToolCliEnvironmentProvider,
      materializedConnections: [connection],
      connections: [
        {
          id: "template-1",
          enabled: true,
          configuration: {
            defaults: {
              sandboxMode: "read-only",
              networkAccess: "disabled",
              approvalPolicy: "never",
              approvalReviewer: "user",
              model: { type: "catalogDefault" },
            },
          },
        },
      ],
    });
    allowed[0]!.modelIds.push("injected-after-factory-construction");
    harness.enqueue("model/list", {
      data: [
        nativeModel(),
        nativeModel({
          id: "injected-after-factory-construction",
          model: "injected-after-factory-construction",
          displayName: "Injected",
          isDefault: false,
        }),
      ],
      nextCursor: null,
    });

    await expect(
      factory.create(connection).catalog({ scope, workspace }),
    ).resolves.toMatchObject({
      models: [{ provider: connection.id, id: "gpt-5.6", label: "GPT-5.6" }],
    });
  });
});

describe("Codex native archive synchronization", () => {
  const archivedThread = () => nativeThread({ path: "/private/.codex/archived_sessions/rollout.jsonl", status: { type: "notLoaded" } });

  it("uses the first ready normal generation without waking a daemon after restart", async () => {
    const wake = vi.fn(), release = vi.fn(async () => {});
    const harness = new RpcHarness(undefined, new RetainedRuntimeLifecycle({ wake, retire: release }));
    const selected = driver(harness);
    let finish!: () => void;
    harness.lifecycle("reconciling");
    harness.initialization = new Promise(resolve => { finish = resolve; });
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: null });
    harness.enqueue("thread/archive", {});
    const result = selected.nativeArchive({ ...attachInput(), action: "archive" });
    expect(harness.calls).toEqual([]);
    harness.lifecycle("ready", 2);
    finish();
    await expect(result).resolves.toEqual({ state: "archived", changed: true });
    expect(harness.calls.map(call => call.method)).toEqual(["thread/read", "thread/goal/get", "thread/archive"]);
    expect(wake).not.toHaveBeenCalled();
  });

  it("aborts a pending initialization wait without sending a later native archive", async () => {
    const harness = new RpcHarness(), controller = new AbortController();
    harness.lifecycle("reconciling");
    let finish!: () => void;
    harness.initialization = new Promise(resolve => { finish = resolve; });
    const result = driver(harness).nativeArchive({ ...attachInput(), action: "archive", signal: controller.signal });
    controller.abort();
    await expect(result).rejects.toMatchObject({ backendCode: "codex_native_archive_cancelled", crossedSubmissionBoundary: false });
    harness.lifecycle("ready", 2);
    finish();
    expect(harness.calls).toEqual([]);
  });

  it("keeps an actor that attached during native archive initialization", async () => {
    const harness = new RpcHarness(), selected = driver(harness);
    let finish!: () => void;
    harness.lifecycle("reconciling");
    harness.initialization = new Promise(resolve => { finish = resolve; });
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: null });
    const result = selected.nativeArchive({ ...attachInput(), action: "archive" });
    const live = await selected.attach(attachInput());
    try {
      harness.lifecycle("ready");
      finish();
      await expect(result).resolves.toEqual({ state: "busy", changed: false });
      expect(harness.calls.some(call => call.method === "thread/archive")).toBe(false);
    } finally { await live.close(); }
  });

  it("declines native archive on a ready recovery-only connection", async () => {
    const harness = new RpcHarness();
    vi.spyOn(harness.facade, "currentReadyGeneration").mockReturnValue({ ...harness.readyClient, recoveryOnly: true });
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "archive" }))
      .rejects.toMatchObject({ backendCode: "codex_native_archive_recovery_only", crossedSubmissionBoundary: false });
    expect(harness.calls).toEqual([]);
  });

  it("archives an idle known native thread without resuming or reading its transcript", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: null });
    harness.enqueue("thread/archive", {});
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "archive" })).resolves.toEqual({ state: "archived", changed: true });
    expect(harness.calls).toEqual([
      { method: "thread/read", params: { threadId: "thread-1", includeTurns: false } },
      { method: "thread/goal/get", params: { threadId: "thread-1" } },
      { method: "thread/archive", params: { threadId: "thread-1" } },
    ]);
  });

  it("keeps the only in-memory copy when the local archive synchronizes a thread without a rollout", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread({ turns: [], path: null }) });
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "archive" })).resolves.toEqual({ state: "missing", changed: false });
    expect(harness.calls.map(c => c.method)).toEqual(["thread/read"]);
  });

  it.each(["inspect", "archive"] as const)("allows %s on an idle thread when Codex disabled goals", async action => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/goal/get", new CodexRpcRemoteError({ method: "thread/goal/get", generation: 1, code: -32600, message: "goals feature is disabled" }));
    if (action === "archive") harness.enqueue("thread/archive", {});
    await expect(driver(harness).nativeArchive({ ...attachInput(), action })).resolves.toEqual(
      action === "archive" ? { state: "archived", changed: true } : { state: "active", changed: false });
  });

  it.each([
    { method: "thread/goal/get", generation: 2, code: -32600, message: "goals feature is disabled" },
    { method: "thread/read", generation: 1, code: -32600, message: "goals feature is disabled" },
    { method: "thread/goal/get", generation: 1, code: -32601, message: "goals feature is disabled" },
    { method: "thread/goal/get", generation: 1, code: -32600, message: "goals feature is disabled for this account" },
  ])("preserves uncertain goal evidence during archive ($method, $generation, $code, $message)", async failure => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/goal/get", new CodexRpcRemoteError(failure));
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "archive" })).rejects.toThrow();
    expect(harness.calls.some(call => call.method === "thread/archive")).toBe(false);
  });

  it("inspects active and archived native storage without mutating either", async () => {
    const harness = new RpcHarness();
    const selected = driver(harness);
    harness.enqueue("thread/read", { thread: nativeThread() }, { thread: archivedThread() });
    harness.enqueue("thread/goal/get", { goal: null });
    await expect(selected.nativeArchive({ ...attachInput(), action: "inspect" })).resolves.toEqual({ state: "active", changed: false });
    await expect(selected.nativeArchive({ ...attachInput(), action: "inspect" })).resolves.toEqual({ state: "archived", changed: false });
    expect(harness.calls.every(call => ["thread/read", "thread/goal/get"].includes(call.method))).toBe(true);
  });

  it("does not replay native archive for an already archived thread", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: archivedThread() });
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "archive" })).resolves.toEqual({ state: "archived", changed: false });
    expect(harness.calls.map(call => call.method)).toEqual(["thread/read"]);
  });

  it.each(["inspect", "archive", "restore"] as const)("reports an absent native thread during %s without mutation", async action => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", new CodexRpcRemoteError({ code: -32600, message: "thread not loaded: thread-1", generation: 1, method: "thread/read" }));
    await expect(driver(harness).nativeArchive({ ...attachInput(), action })).resolves.toEqual({ state: "missing", changed: false });
    expect(harness.calls.map(call => call.method)).toEqual(["thread/read"]);
  });

  it("restores native storage and validates the returned thread before reporting success", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: archivedThread() });
    harness.enqueue("thread/unarchive", { thread: nativeThread() });
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "restore" })).resolves.toEqual({ state: "active", changed: true });
    expect(harness.calls.map(call => call.method)).toEqual(["thread/read", "thread/unarchive"]);
  });

  it("disables new native archival while preserving inspect and restore", async () => {
    vi.stubEnv("SEDES_CODEX_ARCHIVE_SYNC", "false");
    try {
      const harness = new RpcHarness();
      const selected = driver(harness);
      await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).resolves.toEqual({ state: "disabled", changed: false });
      expect(harness.calls).toEqual([]);
      harness.enqueue("thread/read", { thread: archivedThread() }, { thread: archivedThread() });
      harness.enqueue("thread/unarchive", { thread: nativeThread() });
      await expect(selected.nativeArchive({ ...attachInput(), action: "inspect" })).resolves.toEqual({ state: "archived", changed: false });
      await expect(selected.nativeArchive({ ...attachInput(), action: "restore" })).resolves.toEqual({ state: "active", changed: true });
    } finally { vi.unstubAllEnvs(); }
  });

  it("refuses active native work and native goals without archiving", async () => {
    const harness = new RpcHarness();
    const selected = driver(harness);
    harness.enqueue("thread/read", { thread: nativeThread({ status: { type: "active", activeFlags: [] } }) }, { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: {
      threadId: "thread-1", objective: "Keep working", status: "active", tokenBudget: null,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    } });
    await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).resolves.toEqual({ state: "busy", changed: false });
    await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).resolves.toEqual({ state: "busy", changed: false });
    expect(harness.calls.some(call => call.method === "thread/archive")).toBe(false);
  });

  it("does not archive a native thread still owned by a local actor", async () => {
    const harness = new RpcHarness();
    const selected = driver(harness);
    const handle = await selected.attach(attachInput());
    try {
      await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).resolves.toEqual({ state: "busy", changed: false });
      expect(harness.calls).toEqual([]);
    } finally { await handle.close(); }
  });

  it("refuses a managed TUI even when its actor is not loaded", async () => {
    const harness = new RpcHarness();
    const managedTui = new CodexManagedTuiController({ client: harness.facade });
    const runningAuthority = vi.spyOn(managedTui.registry, "runningAuthority").mockReturnValue({
      scope, applicationThreadId: binding().applicationThreadId, backendInstanceId: binding().backendInstanceId,
      connectionProfileId: binding().connectionProfileId, executionEnvironmentId: binding().executionEnvironmentId,
      backendConversationId: binding().backendConversationId, workspaceId: workspace.summary.id,
      canonicalWorkspacePath: workspace.canonicalPath, opaqueBindingDetail: attachInput().opaqueBindingDetail,
      runtimeLeaseId: "native-archive-tui", appServerGeneration: 1,
    });
    try {
      harness.enqueue("thread/read", { thread: nativeThread() });
      const selected = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), undefined, managedTui);
      await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).resolves.toEqual({ state: "busy", changed: false });
      expect(harness.calls.map(call => call.method)).toEqual(["thread/read"]);
    } finally { runningAuthority.mockRestore(); await managedTui.close(); }
  });

  it("rejects wrong principals, native identities, and canonical workspace paths", async () => {
    const harness = new RpcHarness();
    const selected = driver(harness);
    await expect(selected.nativeArchive({ ...attachInput(), scope: { ...scope, principalId: "foreign" }, action: "archive" })).rejects.toMatchObject({ backendCode: "codex_thread_binding_mismatch" });
    expect(harness.calls).toEqual([]);
    harness.enqueue("thread/read", { thread: nativeThread({ id: "foreign" }) }, { thread: nativeThread({ cwd: "/foreign" }) });
    await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).rejects.toMatchObject({ backendCode: "codex_thread_binding_mismatch" });
    await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).rejects.toMatchObject({ backendCode: "codex_thread_binding_mismatch" });
    expect(harness.calls.every(call => call.method === "thread/read")).toBe(true);
  });

  it("bounds a slow managed terminal inspection and sends nothing after cancellation", async () => {
    const harness = new RpcHarness();
    const managedTui = new CodexManagedTuiController({ client: harness.facade });
    let finish!: () => void;
    const inspecting = new Promise<void>(resolve => { finish = resolve; });
    const consume = vi.spyOn(managedTui, "consumeLifecycle").mockReturnValue(inspecting);
    const controller = new AbortController();
    try {
      harness.enqueue("thread/read", { thread: nativeThread() });
      const selected = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), undefined, managedTui);
      const operation = selected.nativeArchive({ ...attachInput(), action: "archive", signal: controller.signal });
      const rejected = expect(operation).rejects.toMatchObject({ backendCode: "codex_native_archive_cancelled", crossedSubmissionBoundary: false });
      await vi.waitFor(() => expect(consume).toHaveBeenCalledOnce());
      controller.abort();
      await rejected;
      finish();
      await Promise.resolve();
      expect(harness.calls.map(call => call.method)).toEqual(["thread/read"]);
    } finally { finish(); consume.mockRestore(); await managedTui.close(); }
  });

  it("rejects generation changes before native archive dispatch", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: null });
    harness.after("thread/goal/get", () => harness.lifecycle("ready", 2));
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "archive" })).rejects.toMatchObject({ backendCode: "codex_native_archive_generation_changed" });
    expect(harness.calls.some(call => call.method === "thread/archive")).toBe(false);
  });

  it.each(["transport", "provider"] as const)("preserves an uncertain %s archive outcome without blindly resending", async failure => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: null });
    harness.enqueue("thread/archive", failure === "transport"
      ? new CodexRpcDeliveryError({ code: "carrier_closed", delivery: "sent_outcome_unknown", generation: 1, method: "thread/archive" })
      : new CodexRpcRemoteError({ code: -32603, message: "archive failed after native cleanup", generation: 1, method: "thread/archive" }));
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "archive" })).rejects.toMatchObject({
      backendCode: "codex_native_archive_outcome_unknown", crossedSubmissionBoundary: true, retryable: false,
    });
    expect(harness.calls.filter(call => call.method === "thread/archive")).toHaveLength(1);
  });

  it("does not mistake offline delivery or arbitrary remote errors for absence", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", new CodexRpcDeliveryError({ code: "offline", delivery: "not_sent", generation: 1, method: "thread/read" }),
      new CodexRpcRemoteError({ code: -32600, message: "permission denied", generation: 1, method: "thread/read" }));
    const selected = driver(harness);
    await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).rejects.toMatchObject({ category: "unavailable", backendCode: "offline" });
    await expect(selected.nativeArchive({ ...attachInput(), action: "archive" })).rejects.toMatchObject({ category: "unavailable" });
  });

  it("does not accept absence reported by a replaced native generation", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", () => {
      harness.lifecycle("ready", 2);
      throw new CodexRpcRemoteError({ code: -32600, message: "thread not loaded: thread-1", generation: 1, method: "thread/read" });
    });
    await expect(driver(harness).nativeArchive({ ...attachInput(), action: "inspect" })).rejects.toMatchObject({ category: "unavailable" });
  });

  it("reads archived history without restoring or acquiring a persistent session", async () => {
    const persistent = { reattachThread: vi.fn(), detachThread: vi.fn() };
    const harness = new RpcHarness(persistent);
    enqueueCompleteLegacyRead(harness, archivedThread());
    const reader = await driver(harness).openHistory(attachInput());
    try { await reader.readSnapshot({ signal: new AbortController().signal }); }
    finally { await reader.close(); }
    expect(harness.calls.every(call => call.method === "thread/read")).toBe(true);
    expect(persistent.reattachThread).not.toHaveBeenCalled();
  });

  it("unarchives before persistent reattachment even when future archival is disabled", async () => {
    vi.stubEnv("SEDES_CODEX_ARCHIVE_SYNC", "false");
    const persistent = { reattachThread: vi.fn(async () => undefined), detachThread: vi.fn() };
    const harness = new RpcHarness(persistent);
    let handle: ConversationHandle | undefined;
    try {
      handle = await driver(harness).attach(attachInput());
      harness.enqueue("thread/read", { thread: { ...archivedThread(), turns: [] } });
      harness.enqueue("thread/unarchive", () => {
        expect(persistent.reattachThread).not.toHaveBeenCalled();
        return { thread: nativeThread() };
      });
      harness.enqueue("thread/resume", () => {
        expect(persistent.reattachThread).toHaveBeenCalledOnce();
        return resumeResult();
      });
      await handle.establishProjection({ signal: new AbortController().signal });
      expect(harness.calls.findIndex(call => call.method === "thread/unarchive")).toBeLessThan(harness.calls.findIndex(call => call.method === "thread/resume"));
    } finally { await handle?.close(); vi.unstubAllEnvs(); }
  });
});

describe("Codex archive preparation", () => {
  const archive = () => ({ ...attachInput(), signal: AbortSignal.timeout(5_000), retainedOwner: undefined,
    markObserved: vi.fn(), markRetained: vi.fn(), markSettled: vi.fn(), settle: vi.fn(async () => {}) });

  it("leaves an offline daemon asleep and accepts proven absence without opening the conversation", async () => {
    const harness = new RpcHarness();
    const selected = driver(harness), input = archive();
    harness.lifecycle("unavailable");
    await expect(selected.prepareArchive(input)).resolves.toEqual({ outcome: "offline" });
    expect(harness.calls).toHaveLength(0);
    harness.lifecycle("ready");
    harness.enqueue("thread/read", new CodexRpcRemoteError({ method: "thread/read", generation: 1, code: -32600, message: "thread not found: thread-1" }));
    await expect(selected.prepareArchive(input)).resolves.toEqual({ outcome: "released" });
    expect(harness.calls.map(c => c.method)).toEqual(["thread/read"]);
    expect(input.markObserved).not.toHaveBeenCalled();
  });

  it.each(["legacy", "paginated"] as const)("archives an inactive, unmaterialized %s rollout without dropping its only in-memory copy", async historyMode => {
    const harness = new RpcHarness(), input = archive();
    harness.enqueue("thread/read", { thread: nativeThread({ historyMode, turns: [], path: null }) });
    const method = historyMode === "legacy" ? "thread/read" : "thread/turns/list";
    harness.enqueue(method, new CodexRpcRemoteError({ method, generation: 1, code: -32600, message: "thread not materialized yet" }));
    harness.enqueue("thread/goal/get", { goal: null });
    await expect(driver(harness).prepareArchive(input)).resolves.toEqual({ outcome: "released" });
    expect(harness.calls.map(c => c.method)).toEqual(["thread/read", method, "thread/goal/get"]);
    expect(input.markObserved).toHaveBeenCalledOnce();
  });

  it("rejects unmaterialized rollout evidence naming a different thread", async () => {
    const harness = new RpcHarness(), input = archive();
    harness.enqueue("thread/read", { thread: nativeThread({ historyMode: "legacy", turns: [], path: null }) },
      new CodexRpcRemoteError({ method: "thread/read", generation: 1, code: -32600, message: "no rollout found for thread id other-thread" }));
    await expect(driver(harness).prepareArchive(input)).rejects.toThrow();
    expect(harness.calls.map(c => c.method)).toEqual(["thread/read", "thread/read"]);
    expect(input.markObserved).toHaveBeenCalledOnce();
  });

  it.each(["empty", "active", "written"] as const)("rechecks the stock unmaterialized paginated response before archive when the thread is %s", async state => {
    const harness = new RpcHarness(), input = archive();
    const empty = nativeThread({ historyMode: "paginated", turns: [], preview: "" });
    harness.enqueue("thread/read", { thread: empty }, { thread: state === "active"
      ? nativeThread({ status: { type: "active", activeFlags: [] } }) : state === "written" ? nativeThread() : empty });
    harness.enqueue("thread/turns/list", new CodexRpcRemoteError({ method: "thread/turns/list", generation: 1, code: -32601, message: "list_turns is not supported yet" }));
    harness.enqueue("thread/goal/get", new CodexRpcRemoteError({ method: "thread/goal/get", generation: 1, code: -32600, message: "goals feature is disabled" }));
    const result = driver(harness).prepareArchive(input);
    if (state === "written") await expect(result).rejects.toThrow();
    else await expect(result).resolves.toEqual({ outcome: state === "empty" ? "released" : "busy" });
    expect(harness.calls.map(call => call.method)).toEqual([
      "thread/read", "thread/turns/list", "thread/read", ...(state === "empty" ? ["thread/goal/get"] : []),
    ]);
  });

  it.each(["active", "absent"] as const)("preserves an archive refusal and fences uncertain lease cleanup for %s", async status => {
    const harness = new RpcHarness(), input = archive(), selected = driver(harness);
    const release = vi.fn(async () => { throw new Error("idle cleanup unconfirmed"); });
    Object.defineProperty(harness.facade, "residency", { value: { retain: () => ({ release }) } });
    harness.enqueue("thread/read", status === "active" ? { thread: nativeThread({ status: { type: "active", activeFlags: [] } }) } :
      new CodexRpcRemoteError({ method: "thread/read", generation: 1, code: -32600, message: "thread not found: thread-1" }));
    const result = selected.prepareArchive(input);
    if (status === "active") await expect(result).resolves.toEqual({ outcome: "busy" });
    else await expect(result).rejects.toThrow("idle cleanup unconfirmed");
    expect(input.markObserved).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("blocks active work and treats loss after observing the session as inconclusive", async () => {
    const harness = new RpcHarness(), input = archive(), selected = driver(harness);
    harness.enqueue("thread/read", { thread: nativeThread({ status: { type: "active", activeFlags: [] } }) },
      { thread: nativeThread() }, new CodexRpcDeliveryError({ method: "thread/read", code: "carrier_closed", generation: 1, delivery: "not_sent" }));
    await expect(selected.prepareArchive(input)).resolves.toEqual({ outcome: "busy" });
    await expect(selected.prepareArchive(input)).rejects.toMatchObject({ category: "unavailable" });
    expect(input.markObserved).toHaveBeenCalledTimes(2);
    expect(harness.calls.some(c => c.method === "thread/unsubscribe")).toBe(false);
  });
});

describe("Codex provider residency release for tool changes", () => {
  it.each(["starting", "running", "stopping"] as const)("attaches the initially empty remote TUI cache before refusing a retained %s terminal", async lifecycle => {
    const harness = new RpcHarness();
    const retained = {
      authority: {
        scope, applicationThreadId: binding().applicationThreadId,
        backendInstanceId: binding().backendInstanceId, connectionProfileId: binding().connectionProfileId,
        executionEnvironmentId: binding().executionEnvironmentId, backendConversationId: binding().backendConversationId,
        workspaceId: workspace.summary.id, canonicalWorkspacePath: workspace.canonicalPath,
        opaqueBindingDetail: attachInput().opaqueBindingDetail, runtimeLeaseId: "retained-remote-runtime", appServerGeneration: 1,
      },
      revision: 1, state: { lifecycle, resourceGeneration: 1, streamAvailable: lifecycle === "running" },
    };
    const channel = {
      supportsOperation: () => true,
      onEvent: () => () => {},
      encodeBody: async (value: unknown): Promise<SidecarRuntimeBody> => ({ type: "inline", value }),
      decodeBody: async (body: SidecarRuntimeBody) => { if (body.type !== "inline") throw new Error("test_body_invalid"); return body.value; },
      call: vi.fn(async (_operation: unknown, request: SidecarRuntimeBody): Promise<SidecarRuntimeBody> => {
        const command = request.type === "inline" ? request.value as { action: string } : undefined;
        return { type: "inline", value: command?.action === "attach" ? { resources: [retained] } : { ok: true } };
      }),
    } as unknown as SidecarRuntimeChannel;
    let allowAttachment!: () => void;
    const ready = new Promise<void>(resolve => { allowAttachment = resolve; });
    const connect = vi.fn(async () => { await ready; return {
      channel, runtimeId: "retained-remote-runtime", controllerEpoch: 1, providerGeneration: 1, generationOffset: 0, closed: new Promise(() => {}),
    }; });
    const registry = new CodexRuntimeManagedTuiRegistry({ connect });
    const managedTui = new CodexManagedTuiController({ client: harness.facade, registry });
    const selected = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy,
      executionSettingsProvider(), undefined, managedTui);
    try {
      expect(registry.runningAuthority(scope, binding().applicationThreadId)).toBeUndefined();
      const release = selected.releaseConversationResidency(attachInput());
      expect(connect).toHaveBeenCalledOnce();
      expect(harness.calls).toEqual([]);
      allowAttachment();
      await expect(release).resolves.toBe("busy");
      expect(registry.projection(scope, binding().applicationThreadId).state.lifecycle).toBe(lifecycle);
      expect(harness.calls).toEqual([]);
    } finally { allowAttachment(); await managedTui.close(); }
  });

  it.each([true, false])("treats remote TUI attachment failure as unavailable only for supported topology (%s)", async supported => {
    const harness = new RpcHarness();
    const connect = vi.fn(async (): Promise<never> => { throw new Error("sidecar_disconnected"); });
    const registry = new CodexRuntimeManagedTuiRegistry({ connect });
    const managedTui = new CodexManagedTuiController({ client: harness.facade, registry, isRuntimeSupported: () => supported });
    const selected = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy,
      executionSettingsProvider(), undefined, managedTui);
    try {
      if (supported) {
        await expect(selected.releaseConversationResidency(attachInput())).rejects.toMatchObject({
          category: "unavailable", retryable: true, backendCode: "codex_residency_tui_state_unavailable",
        });
        expect(harness.calls).toEqual([]);
      } else {
        harness.enqueue("thread/read", { thread: nativeThread() }, { thread: nativeThread() });
        harness.enqueue("thread/goal/get", { goal: null });
        harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
        await expect(selected.releaseConversationResidency(attachInput())).resolves.toBe("released");
        expect(connect).not.toHaveBeenCalled();
      }
    } finally { await managedTui.close(); }
  });

  it.each(["legacy", "paginated"] as const)("preserves an unmaterialized %s thread instead of dropping its only subscription", async historyMode => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread({ historyMode, turns: [] }) });
    const method = historyMode === "paginated" ? "thread/turns/list" : "thread/read";
    harness.enqueue(method, new CodexRpcRemoteError({ code: -32600, message: "thread not materialized yet", generation: 1, method }));
    await expect(driver(harness).releaseConversationResidency(attachInput())).rejects.toMatchObject({
      category: "invalid_state", backendCode: "codex_residency_history_unmaterialized",
    });
    expect(harness.calls.some(call => call.method === "thread/unsubscribe")).toBe(false);
    expect(harness.retirements).toEqual([]);
  });

  it("uses a bounded page to prove paginated history before releasing the subscription", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread({ historyMode: "paginated", turns: [] }) });
    harness.enqueue("thread/turns/list", { data: [], nextCursor: null, backwardsCursor: null });
    harness.enqueue("thread/goal/get", { goal: null });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await expect(driver(harness).releaseConversationResidency(attachInput())).resolves.toBe("released");
    expect(harness.calls.find(call => call.method === "thread/turns/list")?.params).toEqual({
      threadId: "thread-1", limit: 1, sortDirection: "desc", itemsView: "notLoaded",
    });
  });

  it.each(["idle", "notLoaded", "systemError"] as const)("unsubscribes an %s thread without attaching or changing sibling sessions", async status => {
    const persistent = { reattachThread: vi.fn(), detachThread: vi.fn() };
    const harness = new RpcHarness(persistent);
    harness.enqueue("thread/read", { thread: nativeThread({ status: { type: status } }) }, { thread: nativeThread({ status: { type: status } }) });
    harness.enqueue("thread/goal/get", { goal: null });
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await expect(driver(harness).releaseConversationResidency(attachInput())).resolves.toBe("released");
    expect(harness.calls).toEqual([
      { method: "thread/read", params: { threadId: "thread-1", includeTurns: false } },
      { method: "thread/read", params: { threadId: "thread-1", includeTurns: true } },
      { method: "thread/goal/get", params: { threadId: "thread-1" } },
      { method: "thread/unsubscribe", params: { threadId: "thread-1" } },
    ]);
    expect(persistent.detachThread).not.toHaveBeenCalled();
    expect(persistent.reattachThread).not.toHaveBeenCalled();
    expect(harness.retirements).toEqual([]);
  });

  it("refuses active native work even with no local handle", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread({ status: { type: "active", activeFlags: [] } }) });
    await expect(driver(harness).releaseConversationResidency(attachInput())).resolves.toBe("busy");
    expect(harness.calls.map(call => call.method)).toEqual(["thread/read"]);
  });

  it("refuses a managed TUI that outlives the local conversation handle", async () => {
    const harness = new RpcHarness();
    const managedTui = new CodexManagedTuiController({ client: harness.facade });
    const runningAuthority = vi.spyOn(managedTui.registry, "runningAuthority").mockReturnValue({
      scope, applicationThreadId: binding().applicationThreadId,
      backendInstanceId: binding().backendInstanceId, connectionProfileId: binding().connectionProfileId,
      executionEnvironmentId: binding().executionEnvironmentId, backendConversationId: binding().backendConversationId,
      workspaceId: workspace.summary.id, canonicalWorkspacePath: workspace.canonicalPath,
      opaqueBindingDetail: attachInput().opaqueBindingDetail, runtimeLeaseId: "retired-local-runtime", appServerGeneration: 1,
    });
    try {
      const selected = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy,
        executionSettingsProvider(), undefined, managedTui);
      await expect(selected.releaseConversationResidency(attachInput())).resolves.toBe("busy");
      expect(runningAuthority).toHaveBeenCalledExactlyOnceWith(scope, binding().applicationThreadId);
      expect(harness.calls).toEqual([]);
    } finally { runningAuthority.mockRestore(); await managedTui.close(); }
  });

  it("refuses an active native goal between turns", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread() }, { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: {
      threadId: "thread-1", objective: "Keep working", status: "active", tokenBudget: null,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    } });
    await expect(driver(harness).releaseConversationResidency(attachInput())).resolves.toBe("busy");
    expect(harness.calls.some(call => call.method === "thread/unsubscribe")).toBe(false);
  });

  it("does not detach a locally owned conversation", async () => {
    const harness = new RpcHarness();
    const selected = driver(harness);
    const handle = await selected.attach(attachInput());
    await expect(selected.releaseConversationResidency(attachInput())).resolves.toBe("busy");
    expect(harness.calls).toEqual([]);
    await handle.close();
  });

  it("propagates unsubscribe failure instead of reporting refreshed policy", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread() }, { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: null });
    harness.enqueue("thread/unsubscribe", new CodexRpcDeliveryError({
      code: "carrier_closed", delivery: "sent_outcome_unknown", generation: 1, method: "thread/unsubscribe",
    }));
    await expect(driver(harness).releaseConversationResidency(attachInput())).rejects.toMatchObject({
      category: "unavailable", backendCode: "carrier_closed",
    });
    expect(harness.retirements).toEqual([]);
  });

  it("rejects a generation change during release", async () => {
    const harness = new RpcHarness();
    harness.enqueue("thread/read", { thread: nativeThread() }, { thread: nativeThread() });
    harness.enqueue("thread/goal/get", { goal: null });
    harness.after("thread/goal/get", () => harness.lifecycle("ready", 2));
    await expect(driver(harness).releaseConversationResidency(attachInput())).rejects.toMatchObject({
      backendCode: "codex_residency_release_generation_changed",
    });
    expect(harness.calls.some(call => call.method === "thread/unsubscribe")).toBe(false);
  });

  it("checks principal and native thread identity before unsubscribing", async () => {
    const harness = new RpcHarness();
    const selected = driver(harness);
    await expect(selected.releaseConversationResidency({ ...attachInput(), scope: { ...scope, principalId: "foreign" } })).rejects.toBeInstanceOf(BackendError);
    expect(harness.calls).toEqual([]);
    harness.enqueue("thread/read", { thread: nativeThread({ id: "foreign-thread" }) });
    await expect(selected.releaseConversationResidency(attachInput())).rejects.toBeInstanceOf(BackendError);
    expect(harness.calls.some(call => call.method === "thread/unsubscribe")).toBe(false);
  });
});


describe("Codex existing-owner Stop control", () => {
  it("keeps confirmed Stop control after malformed MCP startup progress without reading metadata", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    const activeTurn = { ...nativeTurn(1), status: "inProgress" as const, completedAt: null, durationMs: null };
    const activeThread = nativeThread({ status: { type: "active", activeFlags: [] }, turns: [activeTurn] });
    await establish(harness, handle, activeThread);
    const callsBeforeProgress = harness.calls.length;
    harness.notifyUndecodable("mcpServer/startupStatus/updated", "thread-1");
    // Metadata is unavailable: Stop must retain the already confirmed turn.
    harness.enqueue("thread/read", new Error("metadata_unavailable"));
    harness.enqueue("turn/interrupt", {});
    await expect(handle.interrupt({
      applicationOperationId: "mcp-advisory-stop", deadlineAt: Date.now() + 30_000,
    })).resolves.toBeUndefined();
    expect(harness.calls.slice(callsBeforeProgress)).toEqual([
      expect.objectContaining({
        method: "turn/interrupt", params: { threadId: "thread-1", turnId: activeTurn.id },
      }),
    ]);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("reads only a current turn shell and pauses Goal while transcript hydration is stalled", async () => {
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry();
    const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), goals);
    let control: import("../../src/server/backends/contracts.js").ConversationControl | undefined;
    const handle = await target.attach({ ...attachInput(), onControlReady: value => { control = value; } });
    const metadata = nativeThread({ status: { type: "active", activeFlags: [] }, turns: [] });
    harness.enqueue("thread/read", { thread: metadata });
    let rejectHistory!: (reason: Error) => void;
    harness.enqueue("thread/resume", () => new Promise((_resolve, reject) => { rejectHistory = reject; }));
    const hydration = handle.establishProjection({ signal: new AbortController().signal });
    const failed = expect(hydration).rejects.toBeDefined();
    await vi.waitFor(() => expect(control).toBeDefined());
    await vi.waitFor(() => expect(rejectHistory).toBeDefined());
    harness.enqueue("thread/read", { thread: metadata });
    harness.enqueue("thread/turns/list", { data: [{ ...notLoadedTurn(4), status: "inProgress", completedAt: null, durationMs: null }], nextCursor: null, backwardsCursor: null });
    harness.enqueue("turn/interrupt", {});
    const input = { applicationOperationId: "control-stop", deadlineAt: Date.now() + 30_000 };
    await control!.interrupt(input);
    expect(harness.calls.find(call => call.method === "thread/turns/list")?.params).toEqual({
      threadId: "thread-1", limit: 1, sortDirection: "desc", itemsView: "notLoaded",
    });
    expect(harness.calls.find(call => call.method === "turn/interrupt")?.params).toEqual({ threadId: "thread-1", turnId: "turn-4" });
    const goal = { threadId: "thread-1", objective: "Keep working", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    harness.enqueue("thread/goal/get", { goal });
    harness.enqueue("thread/goal/set", { goal: { ...goal, status: "paused", updatedAt: 2 } });
    await expect(control!.mutateProviderFeature!({ featureId: "codex.goal", schemaVersion: 1, actionId: "pause", arguments: {} })).resolves.toMatchObject({ outcome: "accepted" });
    expect(harness.calls.filter(call => call.method === "thread/resume")).toHaveLength(1);
    rejectHistory(new Error("history_failed"));
    await failed;
    expect(control!.lifetime.aborted).toBe(false);
    await expect(control!.interrupt(input)).resolves.toBeUndefined();
    expect(harness.calls.filter(call => call.method === "turn/interrupt")).toHaveLength(1);
    await handle.close();
    expect(control!.lifetime.aborted).toBe(true);
  });

  it("accepts an authoritative idle no-op without sending turn/interrupt", async () => {
    const harness = new RpcHarness();
    const handle = await attachIdle(harness);
    await establish(harness, handle);
    harness.enqueue("thread/read", { thread: nativeThread() });
    const input = { applicationOperationId: "idle-stop", deadlineAt: Date.now() + 30_000 };
    await handle.interrupt(input);
    expect(await handle.reconcileInterrupt(input)).toEqual({ outcome: "accepted" });
    expect(harness.calls.filter(call => call.method === "turn/interrupt")).toHaveLength(0);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });

  it("never accepts a lost interrupt merely because its old turn is gone", async () => {
    const harness = new RpcHarness();
    const activeTurn = { ...nativeTurn(1), status: "inProgress" as const, completedAt: null, durationMs: null };
    const activeThread = nativeThread({ status: { type: "active", activeFlags: [] }, turns: [activeTurn] });
    const handle = await attachIdle(harness);
    await establish(harness, handle, activeThread);
    const input = { applicationOperationId: "lost-stop", deadlineAt: Date.now() + 30_000 };
    harness.enqueue("turn/interrupt", new CodexRpcDeliveryError({ code: "codex_response_lost", delivery: "sent_outcome_unknown", generation: 1, method: "turn/interrupt" }));
    await expect(handle.interrupt(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    harness.notify("turn/completed", { threadId: "thread-1", turn: { ...activeTurn, status: "interrupted", completedAt: 1_700_000_003, durationMs: 2_000 } });
    const count = harness.calls.length;
    expect(await handle.reconcileInterrupt(input)).toEqual({ outcome: "unknown" });
    expect(harness.calls).toHaveLength(count);
    await expect(handle.interrupt(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(harness.calls.filter(call => call.method === "turn/interrupt")).toHaveLength(1);
    harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  });
});


it("Codex Stop never chases a replacement after a native stale-target rejection", async () => {
  const harness = new RpcHarness();
  const active = { ...nativeTurn(1), status: "inProgress" as const, completedAt: null, durationMs: null };
  const handle = await attachIdle(harness);
  await establish(harness, handle, nativeThread({ status: { type: "active", activeFlags: [] }, turns: [active] }));
  harness.enqueue("turn/interrupt", () => {
    harness.notify("turn/started", { threadId: "thread-1", turn: { ...active, id: "replacement" } });
    throw new CodexRpcRemoteError({ code: -32600, message: "expected active turn id turn-1 but found replacement", generation: 1, method: "turn/interrupt" });
  });
  const input = { applicationOperationId: "stale-stop", deadlineAt: Date.now() + 30_000 };
  await expect(handle.interrupt(input)).rejects.toMatchObject({ category: "rejected" });
  const calls = harness.calls.filter(call => call.method === "turn/interrupt");
  expect(calls).toEqual([{ method: "turn/interrupt", params: { threadId: "thread-1", turnId: "turn-1" } }]);
  expect(await handle.reconcileInterrupt(input)).toEqual({ outcome: "not_applied" });
  harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
  await handle.close();
});

it("Codex Stop ignores late acknowledgements and revokes control on connection loss", async () => {
  const harness = new RpcHarness();
  let control: import("../../src/server/backends/contracts.js").ConversationControl | undefined;
  const handle = await driver(harness).attach({ ...attachInput(), onControlReady: value => { control = value; } });
  const active = { ...nativeTurn(1), status: "inProgress" as const, completedAt: null, durationMs: null };
  const projection = await establish(harness, handle as CodexConversationHandle, nativeThread({ status: { type: "active", activeFlags: [] }, turns: [active] }));
  const events: BackendConversationEvent[] = [];
  projection.subscribeFromNext(({ event }) => events.push(event));
  let acknowledge!: (value: unknown) => void;
  harness.enqueue("turn/interrupt", () => new Promise(resolve => { acknowledge = resolve; }));
  vi.useFakeTimers();
  try {
    const input = { applicationOperationId: "late-stop", deadlineAt: Date.now() + 20 };
    const failed = expect(control!.interrupt(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    await vi.advanceTimersByTimeAsync(20);
    await failed;
    acknowledge({});
    await vi.advanceTimersByTimeAsync(1);
    expect(await control!.reconcileInterrupt(input)).toEqual({ outcome: "unknown" });
    expect(events.some(event => event.type === "run_state_changed" && event.state === "stopping")).toBe(false);
    harness.lifecycle("unavailable", 1);
    expect(control!.lifetime.aborted).toBe(true);
    await expect(control!.interrupt({ applicationOperationId: "new-stop", deadlineAt: Date.now() + 30_000 })).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    expect(harness.calls.filter(call => call.method === "turn/interrupt")).toHaveLength(1);
  } finally { vi.useRealTimers(); await handle.close(); }
});

it.each([
  { code: -32600, message: "no active turn to interrupt", outcome: "accepted" },
  { code: -32600, message: "turn is not active", outcome: "unknown" },
  { code: -32603, message: "internal error after interrupt", outcome: "unknown" },
])("Codex Stop classifies only proved native outcomes: $message", async ({ code, message, outcome }) => {
  const harness = new RpcHarness();
  const handle = await attachIdle(harness);
  const active = { ...nativeTurn(1), status: "inProgress" as const, completedAt: null, durationMs: null };
  await establish(harness, handle, nativeThread({ status: { type: "active", activeFlags: [] }, turns: [active] }));
  harness.enqueue("turn/interrupt", new CodexRpcRemoteError({ code, message, generation: 1, method: "turn/interrupt" }));
  const input = { applicationOperationId: "classified-stop", deadlineAt: Date.now() + 30_000 };
  if (outcome === "accepted") await expect(handle.interrupt(input)).resolves.toBeUndefined();
  else await expect(handle.interrupt(input)).rejects.toMatchObject({ category: "submission_unknown", crossedSubmissionBoundary: true });
  expect(await handle.reconcileInterrupt(input)).toEqual({ outcome });
  const calls = harness.calls.length;
  if (outcome === "accepted") await expect(handle.interrupt(input)).resolves.toBeUndefined();
  else await expect(handle.interrupt(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
  expect(harness.calls).toHaveLength(calls);
  harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
  await handle.close();
});

it("Codex history installation cannot revive a Stop target completed during paginated hydration", async () => {
  const harness = new RpcHarness();
  const handle = await attachIdle(harness);
  const active = { ...notLoadedTurn(1), status: "inProgress" as const, completedAt: null };
  const activeThread = paginatedThread({ status: { type: "active", activeFlags: [] } });
  harness.enqueue("thread/read", { thread: activeThread });
  harness.enqueue("thread/resume", paginatedResumeResult({ thread: activeThread, shells: [active, notLoadedTurn(0)] }));
  harness.enqueue("thread/turns/list", { data: [active], nextCursor: "after-active", backwardsCursor: "turns-head" });
  harness.enqueue("thread/items/list", () => {
    harness.notify("turn/completed", { threadId: "thread-1", turn: notLoadedTurn(1) });
    harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "idle" } });
    return paginatedItems(1);
  }, paginatedItems(0));
  await handle.establishProjection({ signal: new AbortController().signal });
  harness.enqueue("thread/read", { thread: paginatedThread() });
  const input = { applicationOperationId: "settled-hydration-stop", deadlineAt: Date.now() + 30_000 };
  await expect(handle.interrupt(input)).resolves.toBeUndefined();
  expect(harness.calls.filter(call => call.method === "turn/interrupt")).toHaveLength(0);
  expect(await handle.reconcileInterrupt(input)).toEqual({ outcome: "accepted" });
  harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
  await handle.close();
});

it.each([
  new Error("unclassified interrupt completion failure"),
  Object.assign(new Error("late schema failure"), { name: "ZodError" }),
  new CodexAppServerBindingError({ code: "late_binding_failure", direction: "server_notification", method: "turn/completed" }),
])("Codex keeps unclassified post-dispatch Stop failures uncertain: $message", async failure => {
  const harness = new RpcHarness();
  const handle = await attachIdle(harness);
  const active = { ...nativeTurn(1), status: "inProgress" as const, completedAt: null, durationMs: null };
  await establish(harness, handle, nativeThread({ status: { type: "active", activeFlags: [] }, turns: [active] }));
  harness.enqueue("turn/interrupt", failure);
  const input = { applicationOperationId: "unclassified-stop", deadlineAt: Date.now() + 30_000 };
  await expect(handle.interrupt(input)).rejects.toMatchObject({ category: "submission_unknown", crossedSubmissionBoundary: true });
  expect(await handle.reconcileInterrupt(input)).toEqual({ outcome: "unknown" });
  await expect(handle.interrupt(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
  expect(harness.calls.filter(call => call.method === "turn/interrupt")).toHaveLength(1);
  harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
  await handle.close();
});

it("Codex normalizes cancellation during establishment's Goal refresh and permits a later retry", async () => {
  const harness = new RpcHarness();
  const goals = new CodexGoalSessionRegistry();
  const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), goals));
  const cancellation = new AbortController();
  harness.enqueue("thread/read", { thread: nativeThread() });
  harness.enqueue("thread/resume", resumeResult());
  harness.enqueue("thread/goal/get", () => { cancellation.abort(new Error("caller cancelled history")); throw cancellation.signal.reason; });
  await expect(handle.establishProjection({ signal: cancellation.signal })).rejects.toMatchObject({
    category: "unavailable", backendCode: "codex_projection_cancelled", crossedSubmissionBoundary: false,
  });
  harness.enqueue("thread/goal/get", { goal: null });
  await expect(establish(harness, handle)).resolves.toMatchObject({ snapshot: { runState: "idle" } });
  harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
  await handle.close();
});

it("Codex publishes a confirmed Goal pause even when the Stop budget ends just after its response", async () => {
  const harness = new RpcHarness();
  const goals = new CodexGoalSessionRegistry();
  const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), goals);
  let control: import("../../src/server/backends/contracts.js").ConversationControl | undefined;
  const handle = await target.attach({ ...attachInput(), onControlReady: value => { control = value; } });
  await establish(harness, handle);
  harness.enqueue("thread/read", { thread: nativeThread() });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const input = { applicationOperationId: "goal-stop", deadlineAt: Date.now() + 30_000 };
    await control!.interrupt(input);
    const goal = { threadId: "thread-1", objective: "Keep working", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    harness.enqueue("thread/goal/get", { goal });
    harness.enqueue("thread/goal/set", () => { vi.setSystemTime(input.deadlineAt + 1); return { goal: { ...goal, status: "paused", updatedAt: 2 } }; });
    await expect(control!.mutateProviderFeature!({ featureId: "codex.goal", schemaVersion: 1, actionId: "pause", arguments: {} })).resolves.toMatchObject({ outcome: "accepted", projectedState: { status: "paused" } });
    expect(harness.calls.find(call => call.method === "thread/goal/set")?.params).toMatchObject({ origin: "automatic" });
    const identity = binding();
    expect(goals.projection({ tenantId: identity.tenantId, principalId: identity.ownerPrincipalId }, identity.applicationThreadId)?.state).toMatchObject({ status: "paused" });
  } finally { vi.useRealTimers(); harness.enqueue("thread/unsubscribe", { status: "unsubscribed" }); await handle.close(); }
});

it.each(["confirmed", "uncertain", "uncertain_then_rejected", "uncertain_then_confirmed"] as const)("Codex vetoes provider-replacement retirement only while its automatic Goal pause is unresolved (%s)", async pause => {
  const harness = new RpcHarness();
  const goals = new CodexGoalSessionRegistry();
  const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), goals);
  let control: import("../../src/server/backends/contracts.js").ConversationControl | undefined;
  const handle = await target.attach({ ...attachInput(), onControlReady: value => { control = value; } });
  await establish(harness, handle);
  harness.enqueue("thread/read", { thread: nativeThread() });
  try {
    const input = { applicationOperationId: "goal-stop", deadlineAt: Date.now() + 30_000 };
    await control!.interrupt(input);
    const goal = { threadId: "thread-1", objective: "Keep working", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    harness.enqueue("thread/goal/get", { goal });
    harness.enqueue("thread/goal/set", pause === "confirmed" ? { goal: { ...goal, status: "paused", updatedAt: 2 } } : () => {
      throw new CodexRpcDeliveryError({ code: "goal_response_lost", delivery: "sent_outcome_unknown", generation: 1, method: "thread/goal/set" });
    });
    if (pause !== "confirmed") harness.enqueue("thread/goal/get", new Error("goal_read_failed"));
    await expect(control!.mutateProviderFeature!({ featureId: "codex.goal", schemaVersion: 1, actionId: "pause", arguments: {} }))
      .resolves.toMatchObject({ outcome: pause === "confirmed" ? "accepted" : "uncertain" });
    if (pause === "uncertain_then_rejected" || pause === "uncertain_then_confirmed") {
      // A later Stop's pause: a failed preflight is a pre-boundary rejection;
      // an accepted pause proves the goal paused.
      harness.enqueue("thread/read", { thread: nativeThread() });
      await control!.interrupt({ applicationOperationId: "second-stop", deadlineAt: Date.now() + 30_000 });
      if (pause === "uncertain_then_rejected") harness.enqueue("thread/goal/get", new Error("goal_read_failed"));
      else {
        harness.enqueue("thread/goal/get", { goal });
        harness.enqueue("thread/goal/set", { goal: { ...goal, status: "paused", updatedAt: 3 } });
      }
      await expect(control!.mutateProviderFeature!({ featureId: "codex.goal", schemaVersion: 1, actionId: "pause", arguments: {} }))
        .resolves.toMatchObject({ outcome: pause === "uncertain_then_rejected" ? "rejected" : "accepted" });
    }
    harness.facade.updateLifecycle({ state: "unavailable", generation: harness.generation, unavailableReason: "provider_service_replaced" });
    // The accepted Stop alone never vetoes; its unresolved Goal pause does.
    expect(handle.providerServiceReplacementSafe).toBe(pause === "confirmed" || pause === "uncertain_then_confirmed");
  } finally { await handle.close(); }
});

it.each([true, false])("Codex replaces stale Goal state after an uncertain pause crosses the Stop deadline (observed=%s)", async observed => {
  const harness = new RpcHarness();
  const goals = new CodexGoalSessionRegistry();
  const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), goals);
  let control: import("../../src/server/backends/contracts.js").ConversationControl | undefined;
  const handle = await target.attach({ ...attachInput(), onControlReady: value => { control = value; } });
  await establish(harness, handle);
  harness.enqueue("thread/read", { thread: nativeThread() });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const input = { applicationOperationId: "uncertain-goal-stop", deadlineAt: Date.now() + 30_000 };
    await control!.interrupt(input);
    const goal = { threadId: "thread-1", objective: "Keep working", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    harness.enqueue("thread/goal/get", { goal });
    harness.enqueue("thread/goal/set", () => {
      vi.setSystemTime(input.deadlineAt + 1);
      if (observed) return { goal: { ...goal, objective: "Native objective changed", updatedAt: 2 } };
      throw new CodexRpcDeliveryError({ code: "goal_response_lost", delivery: "sent_outcome_unknown", generation: 1, method: "thread/goal/set" });
    });
    await expect(control!.mutateProviderFeature!({ featureId: "codex.goal", schemaVersion: 1, actionId: "pause", arguments: {} })).resolves.toMatchObject({ outcome: "uncertain" });
    const identity = binding();
    const projection = goals.projection({ tenantId: identity.tenantId, principalId: identity.ownerPrincipalId }, identity.applicationThreadId);
    expect(projection).toMatchObject(observed ? { availability: "available", state: { status: "active", objective: "Native objective changed" } } : { availability: "unavailable" });
    // The original budget does not authorize a post-deadline recovery RPC.
    expect(harness.calls.filter(call => call.method === "thread/goal/get")).toHaveLength(2);
  } finally { vi.useRealTimers(); harness.enqueue("thread/unsubscribe", { status: "unsubscribed" }); await handle.close(); }
});

it.each([true, false])("Codex uncertain Goal pause cannot replace a newer control generation (observed=%s)", async observed => {
  const harness = new RpcHarness();
  const goals = new CodexGoalSessionRegistry();
  const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, executionSettingsProvider(), goals);
  let control: import("../../src/server/backends/contracts.js").ConversationControl | undefined;
  const handle = await target.attach({ ...attachInput(), onControlReady: value => { control = value; } });
  await establish(harness, handle);
  harness.enqueue("thread/read", { thread: nativeThread() });
  const identity = binding();
  const goalScope = { tenantId: identity.tenantId, principalId: identity.ownerPrincipalId };
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const input = { applicationOperationId: "replaced-goal-stop", deadlineAt: Date.now() + 30_000 };
    await control!.interrupt(input);
    const goal = { threadId: "thread-1", objective: "Keep working", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    harness.enqueue("thread/goal/get", { goal });
    harness.enqueue("thread/goal/set", () => {
      vi.setSystemTime(input.deadlineAt + 1);
      harness.lifecycle("ready", 2);
      goals.publishObserved({ scope: goalScope, applicationThreadId: identity.applicationThreadId, nativeThreadId: "thread-1", connectionGeneration: 2, state: { state: "unset" } });
      if (observed) return { goal: { ...goal, tokensUsed: 7, updatedAt: 2 } };
      throw new CodexRpcDeliveryError({ code: "goal_response_lost", delivery: "sent_outcome_unknown", generation: 1, method: "thread/goal/set" });
    });
    await expect(control!.mutateProviderFeature!({ featureId: "codex.goal", schemaVersion: 1, actionId: "pause", arguments: {} })).rejects.toMatchObject({ category: "unavailable" });
    expect(goals.projection(goalScope, identity.applicationThreadId)).toMatchObject({ availability: "available", connectionGeneration: 2, state: { state: "unset" } });
  } finally { vi.useRealTimers(); await handle.close(); }
});


describe("Codex automatic Goal recovery", () => {
  async function fixture(initialStatus: "active" | "paused" = "active") {
    const storage = executionSettingsPersistenceFixture(executionSettingsTuple());
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry({ recoveryReceipts: new CodexGoalRecoveryReceipts(storage.database) });
    const speeds = new CodexFastModeSessionRegistry();
    const handle = await attachIdle(harness, driver(harness, connection, new CodexConversationOwnershipRegistry(),
      catalogModelPolicy, storage.adapter, goals, undefined, unavailableCodexAgentToolCliEnvironmentProvider, speeds));
    const goal = { threadId: "thread-1", objective: "Complete the work", status: initialStatus,
      tokenBudget: 10000, tokensUsed: 1200, timeUsedSeconds: 30, createdAt: 1, updatedAt: 2 };
    harness.enqueue("thread/goal/get", { goal });
    await establish(harness, handle);
    const sync = vi.spyOn(speeds.controller(scope, binding().applicationThreadId)!, "syncDefaults").mockResolvedValue("confirmed");
    handle.setProviderFeatureCoordinator({ run: async () => undefined as never, isIdle: () => true, subscribeIdle: () => () => {} });
    const active = { ...nativeTurn(10), status: "inProgress" as const, completedAt: null, durationMs: null };
    const failed = { ...active, status: "failed" as const, completedAt: 123, durationMs: 10 };
    async function fail() {
      harness.notify("turn/started", { threadId: "thread-1", turn: active });
      await vi.waitFor(async () => expect((await handle.readCurrent()).snapshot.runState).toBe("running"));
      if (initialStatus === "active") {
        const blocked = { ...goal, status: "blocked", updatedAt: 3 };
        harness.enqueue("thread/goal/get", { goal: blocked });
        harness.notify("thread/goal/updated", decodeCodexServerNotificationParams("thread/goal/updated", { threadId: "thread-1", turnId: active.id, goal: blocked }));
        await vi.waitFor(() => expect(goals.projection(scope, binding().applicationThreadId)?.state).toMatchObject({ status: "blocked" }));
      }
      harness.notify("turn/completed", { threadId: "thread-1", turn: failed });
      await vi.waitFor(async () => expect((await handle.readCurrent()).snapshot.runState).toBe("failed"));
      harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "idle" } });
    }
    return { ...storage, harness, goals, handle, goal, active, failed, sync, fail,
      request: () => ({ backendTurnId: codexBackendTurnId("thread-1", active.id), mutationId: "auto-goal-recovery", isCurrent: () => true, onAdmitted: vi.fn() }),
      close: async () => { harness.enqueue("thread/unsubscribe", { status: "unsubscribed" }); await handle.close(); storage.database.close(); },
    };
  }

  it("resumes an active goal after its autonomous turn fails without sending text", async () => {
    const f = await fixture();
    try {
      await f.fail();
      let current = true;
      const request = { ...f.request(), isCurrent: () => current, onAdmitted: vi.fn(() => { current = false; }) };
      expect(f.handle.isNativeRecoveryTurn(request.backendTurnId)).toBe(true);
      f.harness.enqueue("thread/goal/get", { goal: { ...f.goal, status: "blocked" } }, { goal: { ...f.goal, status: "blocked" } });
      f.harness.enqueue("thread/goal/set", { goal: { ...f.goal, status: "active" } });
      await expect(f.handle.recoverModelFailure(request)).resolves.toBe("accepted");
      expect(request.onAdmitted).toHaveBeenCalledOnce();
      expect(f.sync).toHaveBeenCalled();
      expect(f.harness.calls.filter(call => call.method === "thread/goal/set")).toEqual([
        { method: "thread/goal/set", params: { threadId: "thread-1", status: "active", origin: "automatic" } },
      ]);
      expect(f.harness.calls.some(call => call.method === "turn/start")).toBe(false);
      expect(new ProviderFeatureMutationRepository(f.database).find(scope, request.mutationId)?.state).toBe("accepted");
    } finally { await f.close(); }
  });

  it("retains live goal failure evidence through terminal-error history reconciliation", async () => {
    const f = await fixture();
    try {
      f.harness.notify("turn/started", { threadId: "thread-1", turn: f.active });
      await vi.waitFor(async () => expect((await f.handle.readCurrent()).snapshot.runState).toBe("running"));
      f.harness.notify("error", { threadId: "thread-1", turnId: f.active.id, willRetry: false,
        error: { message: "Model capacity exhausted", codexErrorInfo: null, additionalDetails: null } });
      const blocked = { ...f.goal, status: "blocked", updatedAt: 3 };
      f.harness.enqueue("thread/goal/get", { goal: blocked });
      f.harness.notify("thread/goal/updated", decodeCodexServerNotificationParams("thread/goal/updated", { threadId: "thread-1", turnId: f.active.id, goal: blocked }));
      await vi.waitFor(() => expect(f.goals.projection(scope, binding().applicationThreadId)?.state).toMatchObject({ status: "blocked" }));
      f.harness.enqueue("thread/goal/get", { goal: blocked });
      const reconciled = await establish(f.harness, f.handle, nativeThread({ status: { type: "systemError" }, turns: [f.failed] }));
      expect(reconciled.snapshot.runState).toBe("failed");
      expect(f.handle.isNativeRecoveryTurn(f.request().backendTurnId)).toBe(true);
      f.harness.enqueue("thread/goal/get", { goal: blocked }, { goal: blocked });
      f.harness.enqueue("thread/goal/set", { goal: { ...f.goal, status: "active" } });
      await expect(f.handle.recoverModelFailure(f.request())).resolves.toBe("accepted");
      expect(f.harness.calls.filter(call => call.method === "thread/goal/set")).toHaveLength(1);
      expect(f.harness.calls.some(call => call.method === "turn/start")).toBe(false);
    } finally { await f.close(); }
  });

  it("publishes one native-recovery completion through the manager after terminal-error resnapshot", async () => {
    const storage = executionSettingsPersistenceFixture(executionSettingsTuple());
    const harness = new RpcHarness();
    const goals = new CodexGoalSessionRegistry({ recoveryReceipts: new CodexGoalRecoveryReceipts(storage.database) });
    const speeds = new CodexFastModeSessionRegistry();
    const target = driver(harness, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy,
      storage.adapter, goals, undefined, unavailableCodexAgentToolCliEnvironmentProvider, speeds);
    const complete = vi.fn<AuthoritativeCompletionObserver>();
    const manager = new ConversationActorManager({
      environments: { acquireLease: async () => ({ scope, workspace,
        environment: { id: "environment-1", label: "Test", availability: "available", diagnosticCode: null, revision: 1 },
        release: async () => {},
      }) } as unknown as ExecutionEnvironmentProvider,
      attachmentDelivery: {} as ComposerAttachmentDeliveryService,
      retentionMilliseconds: 30000, runtimeBudget: 8, onAuthoritativeCompletion: complete,
    });
    const goal = { threadId: "thread-1", objective: "Complete the work", status: "active",
      tokenBudget: 10000, tokensUsed: 1200, timeUsedSeconds: 30, createdAt: 1, updatedAt: 2 };
    harness.enqueue("thread/read", { thread: nativeThread({ turns: [] }) });
    harness.enqueue("thread/resume", resumeResult());
    harness.enqueue("thread/goal/get", { goal });
    const acquired = await manager.acquire({ ...attachInput(), driver: target }, { idleRelease: "retain" });
    try {
      vi.spyOn(speeds.controller(scope, binding().applicationThreadId)!, "syncDefaults").mockResolvedValue("confirmed");
      const active = { ...nativeTurn(10), status: "inProgress" as const, completedAt: null, durationMs: null };
      const failed = { ...active, status: "failed" as const, completedAt: 123, durationMs: 10 };
      harness.notify("turn/started", { threadId: "thread-1", turn: active });
      await vi.waitFor(() => expect(acquired.actor.timeline.runState).toBe("running"));
      const blocked = { ...goal, status: "blocked", updatedAt: 3 };
      harness.enqueue("thread/goal/get", { goal: blocked });
      harness.notify("thread/goal/updated", decodeCodexServerNotificationParams("thread/goal/updated", { threadId: "thread-1", turnId: active.id, goal: blocked }));
      await vi.waitFor(() => expect(goals.projection(scope, binding().applicationThreadId)?.state).toMatchObject({ status: "blocked" }));
      harness.enqueue("thread/read", { thread: nativeThread({ turns: [] }) });
      harness.enqueue("thread/resume", resumeResult(nativeThread({ status: { type: "systemError" }, turns: [failed] })));
      harness.enqueue("thread/goal/get", { goal: blocked });
      harness.notify("error", { threadId: "thread-1", turnId: active.id, willRetry: false,
        error: { message: "Model capacity exhausted", codexErrorInfo: null, additionalDetails: null } });
      // Codex sends this after error; the handle is already reconciling and
      // learns the authoritative terminal state from the replacement snapshot.
      harness.notify("turn/completed", { threadId: "thread-1", turn: failed });
      await vi.waitFor(() => expect(acquired.actor.timeline.runState).toBe("failed"));
      await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(scope, binding().applicationThreadId,
        expect.objectContaining({ outcome: "failed", provenance: "live", nativeRecovery: true,
          backendCorrelations: [codexBackendTurnId("thread-1", active.id)] })));
      const failures = () => complete.mock.calls.filter(([, , completion]) => completion.outcome === "failed");
      expect(failures()).toHaveLength(1);
      acquired.actor.replayAuthoritativeCompletions();
      await acquired.actor.captureSnapshotState();
      expect(failures()).toHaveLength(1);
    } finally {
      acquired.release();
      harness.enqueue("thread/unsubscribe", { status: "unsubscribed" });
      await manager.close();
      storage.database.close();
    }
  });

  it("does not resume a goal that was already intentionally paused", async () => {
    const f = await fixture("paused");
    try { await f.fail(); await expect(f.handle.recoverModelFailure(f.request())).resolves.toBe("rejected");
      expect(f.harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
    } finally { await f.close(); }
  });

  it("cancels recovery when the goal is paused during the delay", async () => {
    const f = await fixture();
    try {
      await f.fail();
      const paused = { ...f.goal, status: "paused", updatedAt: 4 };
      const policyCheck = vi.spyOn(f.adapter, "assertExecutionPolicyAllowed");
      policyCheck.mockClear();
      f.harness.enqueue("thread/goal/get", { goal: paused });
      f.harness.notify("thread/goal/updated", decodeCodexServerNotificationParams("thread/goal/updated", { threadId: "thread-1", turnId: null, goal: paused }));
      await expect(f.handle.recoverModelFailure(f.request())).resolves.toBe("rejected");
      expect(policyCheck).not.toHaveBeenCalled();
      expect(f.harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
    } finally { await f.close(); }
  });

  it("cancels after a pause races the final fresh read", async () => {
    const f = await fixture();
    try {
      await f.fail();
      f.harness.enqueue("thread/goal/get", { goal: { ...f.goal, status: "blocked" } }, (_params: unknown, harness: RpcHarness) => {
        const paused = { ...f.goal, status: "paused", updatedAt: 4 };
        harness.enqueue("thread/goal/get", { goal: paused });
        harness.notify("thread/goal/updated", decodeCodexServerNotificationParams("thread/goal/updated", { threadId: "thread-1", turnId: null, goal: paused }));
        return { goal: { ...f.goal, status: "blocked" } };
      });
      const request = f.request();
      await expect(f.handle.recoverModelFailure(request)).resolves.toBe("rejected");
      expect(request.onAdmitted).not.toHaveBeenCalled();
      expect(f.harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
    } finally { await f.close(); }
  });

  it("leaves an uncertain resume bounded without a text fallback", async () => {
    const f = await fixture();
    try {
      await f.fail();
      f.harness.enqueue("thread/goal/get", { goal: { ...f.goal, status: "blocked" } }, { goal: { ...f.goal, status: "blocked" } }, new Error("readback unavailable"));
      f.harness.enqueue("thread/goal/set", new Error("reply lost"));
      const request = f.request();
      await expect(f.handle.recoverModelFailure(request)).resolves.toBe("uncertain");
      expect(new ProviderFeatureMutationRepository(f.database).find(scope, request.mutationId)?.state).toBe("uncertain");
      expect(f.harness.calls.filter(call => call.method === "thread/goal/set")).toHaveLength(1);
      expect(f.harness.calls.some(call => call.method === "turn/start")).toBe(false);
    } finally { await f.close(); }
  });

  it("tracks successful resumed work and a later independent goal failure", async () => {
    const f = await fixture();
    try {
      await f.fail();
      f.harness.enqueue("thread/goal/get", { goal: { ...f.goal, status: "blocked" } }, { goal: { ...f.goal, status: "blocked" } });
      f.harness.enqueue("thread/goal/set", { goal: { ...f.goal, status: "active" } });
      await expect(f.handle.recoverModelFailure(f.request())).resolves.toBe("accepted");
      const activeGoal = { ...f.goal, status: "active", updatedAt: 5 };
      f.harness.enqueue("thread/goal/get", { goal: activeGoal });
      f.harness.notify("thread/goal/updated", decodeCodexServerNotificationParams("thread/goal/updated", { threadId: "thread-1", turnId: null, goal: activeGoal }));
      const recovered = { ...nativeTurn(11), status: "inProgress" as const, completedAt: null, durationMs: null };
      f.harness.notify("turn/started", { threadId: "thread-1", turn: recovered });
      f.harness.notify("turn/completed", { threadId: "thread-1", turn: { ...recovered, status: "completed", completedAt: 124, durationMs: 10 } });
      const later = { ...nativeTurn(12), status: "inProgress" as const, completedAt: null, durationMs: null };
      f.harness.notify("turn/started", { threadId: "thread-1", turn: later });
      await vi.waitFor(async () => expect((await f.handle.readCurrent()).snapshot.runState).toBe("running"));
      expect(f.handle.isNativeRecoveryTurn(codexBackendTurnId("thread-1", recovered.id))).toBe(true);
      const blocked = { ...activeGoal, status: "blocked", updatedAt: 6 };
      f.harness.enqueue("thread/goal/get", { goal: blocked });
      f.harness.notify("thread/goal/updated", decodeCodexServerNotificationParams("thread/goal/updated", { threadId: "thread-1", turnId: later.id, goal: blocked }));
      f.harness.notify("turn/completed", { threadId: "thread-1", turn: { ...later, status: "failed", completedAt: 125, durationMs: 10 } });
      f.harness.notify("thread/status/changed", { threadId: "thread-1", status: { type: "idle" } });
      await vi.waitFor(async () => expect((await f.handle.readCurrent()).snapshot.runState).toBe("failed"));
      f.harness.enqueue("thread/goal/get", { goal: blocked }, { goal: blocked });
      f.harness.enqueue("thread/goal/set", { goal: activeGoal });
      await expect(f.handle.recoverModelFailure({ ...f.request(), backendTurnId: codexBackendTurnId("thread-1", later.id), mutationId: "later-goal-recovery" })).resolves.toBe("accepted");
      expect(f.harness.calls.filter(call => call.method === "thread/goal/set")).toHaveLength(2);
    } finally { await f.close(); }
  });

  it("does not resurrect recovery after owner generation loss", async () => {
    const f = await fixture();
    try {
      await f.fail();
      f.harness.lifecycle("unavailable");
      await expect(f.handle.recoverModelFailure(f.request())).resolves.toBe("rejected");
      expect(f.harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
    } finally { await f.close(); }
  });

  it.each([
    { label: "model", change: { model: "gpt-5.6-pro" } },
    { label: "reasoning effort", change: { reasoningEffort: "high" } },
    { label: "service tier", change: { serviceTier: "fast" as const } },
  ])("does not resume on stale native settings after saved $label changes", async ({ change }) => {
    const f = await fixture();
    try {
      await f.fail();
      vi.spyOn(f.adapter, "desiredSettings").mockReturnValue(executionSettingsTuple(change));
      await expect(f.handle.recoverModelFailure(f.request())).resolves.toBe("rejected");
      expect(f.harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
      expect(f.sync).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it.each(["sandbox", "model"] as const)("rejects a fresh native %s change observed during Speed synchronization", async changed => {
    const f = await fixture();
    try {
      await f.fail();
      const observed = vi.spyOn(f.adapter, "observeEffective");
      f.sync.mockImplementationOnce(async () => {
        f.harness.notify("thread/settings/updated", { threadId: "thread-1", threadSettings: {
          cwd: workspace.canonicalPath, approvalPolicy: "never", approvalsReviewer: "user",
          sandboxPolicy: changed === "sandbox" ? { type: "dangerFullAccess" } : { type: "readOnly", networkAccess: false },
          activePermissionProfile: null, model: changed === "model" ? "gpt-5.6-pro" : "gpt-5.6",
          modelProvider: "openai", serviceTier: "default", effort: "low", summary: null,
          collaborationMode: { mode: "default", settings: { model: changed === "model" ? "gpt-5.6-pro" : "gpt-5.6",
            reasoning_effort: "low", developer_instructions: null } },
          multiAgentMode: "explicitRequestOnly", personality: null,
        } });
        await vi.waitFor(() => expect(observed).toHaveBeenCalledWith(scope, expect.objectContaining({ settings:
          expect.objectContaining(changed === "sandbox" ? { sandboxMode: "danger-full-access" } : { model: "gpt-5.6-pro" }),
        })));
        return "confirmed";
      });
      f.harness.enqueue("thread/goal/get", { goal: { ...f.goal, status: "blocked" } }, { goal: { ...f.goal, status: "blocked" } });
      const request = f.request();
      await expect(f.handle.recoverModelFailure(request)).resolves.toBe("rejected");
      expect(f.sync).toHaveBeenCalledOnce();
      expect(f.harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
      expect(new ProviderFeatureMutationRepository(f.database).find(scope, request.mutationId)).toBeUndefined();
      expect(request.onAdmitted).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it("rejects saved permissions that would replace the failed turn's restrictions", async () => {
    const f = await fixture();
    try {
      await f.fail();
      vi.spyOn(f.adapter, "desiredSettings").mockReturnValue(executionSettingsTuple({ networkAccess: "enabled" }));
      await expect(f.handle.recoverModelFailure(f.request())).resolves.toBe("rejected");
      expect(f.harness.calls.some(call => call.method === "thread/goal/set")).toBe(false);
    } finally { await f.close(); }
  });
});

describe("Codex paginated live settlement admission and lazy cursor boundaries", () => {
  function gateSignal() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { resolve, promise };
  }
  async function attachPaginated(h: RpcHarness, artifacts?: OutputArtifactPublisher) {
    const handle = await attachIdle(h, artifacts ? driverWithOutputArtifacts(h, artifacts) : driver(h));
    h.enqueue("thread/read", { thread: paginatedThread() });
    h.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
    await handle.establishProjection({ signal: new AbortController().signal });
    return handle;
  }
  const threadId = "thread-1";
  function start(h: RpcHarness, index: number) {
    h.notify("turn/started", { threadId, turn: { ...nativeTurn(index), items: [], status: "inProgress", completedAt: null, durationMs: null } });
  }
  async function expectCompleted(handle: CodexConversationHandle, index: number) {
    await vi.waitFor(async () => {
      const snapshot = (await handle.readCurrent()).snapshot;
      expect(snapshot.turnsById[codexBackendTurnId(threadId, "turn-" + index)]?.status).toBe("completed");
      expect(snapshot.runState).toBe("idle");
    });
  }
  const compact = (n: number) => ({ action: "compact" as const, applicationOperationId: "compact-review-" + n });
  const submit = () => ({ applicationOperationId: "review-send", source: { kind: "user" as const }, mutationId: "review-send", reconciliationToken: "review-token", taskContexts: [], contextExcerpts: [], attachments: [], text: "continue" });
  const nextStarted = { turn: { ...nativeTurn(3), items: [], itemsView: "notLoaded", status: "inProgress", completedAt: null, durationMs: null } };
  const close = async (h: RpcHarness, handle: CodexConversationHandle) => {
    h.enqueue("thread/unsubscribe", { status: "unsubscribed" });
    await handle.close();
  };

  it("accepts Send when the compact lifecycle is delivered before the RPC continuation", async () => {
    const h = new RpcHarness();
    const handle = await attachPaginated(h);
    try {
      h.enqueue("thread/compact/start", {});
      h.after("thread/compact/start", () => {
        start(h, 1);
        const item = { type: "contextCompaction", id: "compact-item" };
        h.notify("item/started", { threadId, turnId: "turn-1", item, startedAtMs: 1700000001000 });
        h.notify("item/completed", { threadId, turnId: "turn-1", item, completedAtMs: 1700000002000 });
        h.notify("turn/completed", { threadId, turn: { ...nativeTurn(1), items: [item] } });
      });
      await expect(handle.perform(compact(1))).resolves.toEqual({ accepted: true });
      await expectCompleted(handle, 1);
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("turn/start", nextStarted);
      await expect(handle.submit(submit())).resolves.toMatchObject({ accepted: true });
    } finally { await close(h, handle); }
  });

  it("keeps an accepted queued compact fenced when an earlier user turn completes late", async () => {
    const h = new RpcHarness();
    const handle = await attachPaginated(h);
    try {
      start(h, 0);
      start(h, 1);
      h.notify("turn/completed", { threadId, turn: nativeTurn(1) });
      await expectCompleted(handle, 1);
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/compact/start", {});
      await expect(handle.perform(compact(1))).resolves.toEqual({ accepted: true });
      h.notify("turn/completed", { threadId, turn: nativeTurn(0) });
      await expectCompleted(handle, 0);
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/compact/start", {});
      await handle.perform(compact(2)).catch(() => {});
      expect(h.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(1);
    } finally { await close(h, handle); }
  });

  it("keeps a sent compact fenced after a same-generation RPC timeout", async () => {
    const h = new RpcHarness();
    const handle = await attachPaginated(h);
    try {
      h.enqueue("thread/compact/start", new CodexRpcDeliveryError({ code: "codex_rpc_request_timeout", delivery: "sent_outcome_unknown", generation: 1, method: "thread/compact/start" }));
      await expect(handle.perform(compact(1))).rejects.toMatchObject({ backendCode: "codex_compact_outcome_unknown" });
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/compact/start", {});
      await handle.perform(compact(2)).catch(() => {});
      expect(h.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(1);
    } finally { await close(h, handle); }
  });

  it("keeps an accepted queued compact fenced across unchanged same-generation authoritative history", async () => {
    const h = new RpcHarness();
    const handle = await attachPaginated(h);
    try {
      h.enqueue("thread/compact/start", {});
      await expect(handle.perform(compact(1))).resolves.toEqual({ accepted: true });
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      await handle.establishProjection({ signal: new AbortController().signal });
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/compact/start", {});
      await handle.perform(compact(2)).catch(() => {});
      expect(h.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(1);
    } finally { await close(h, handle); }
  });

  it.each(["notLoaded", "systemError", "model/rerouted"] as const)(
    "honors %s received after an idle metadata receipt while image publication is pending",
    async status => {
      const h = new RpcHarness();
      const stored = createInMemoryOutputArtifactPublisher();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let publications = 0;
      const handle = await attachPaginated(h, {
        findImage: () => undefined,
        publishImage: async input => {
          if (++publications === 2) await gate;
          return stored.publishImage(input);
        },
      });
      try {
        start(h, 0);
        h.notify("turn/completed", { threadId, turn: { ...nativeTurn(0), items: [...nativeTurn(0).items, nativeGeneratedImage()] } });
        await expectCompleted(handle, 0);
        let resolveMetadata!: (value: unknown) => void;
        h.enqueue("thread/read", () => new Promise(resolve => { resolveMetadata = resolve; }));
        h.enqueue("turn/start", nextStarted);
        const attempt = handle.submit(submit()).catch((e: unknown) => e);
        await vi.waitFor(() => expect(resolveMetadata).toBeDefined());
        h.notify("item/completed", { threadId, turnId: "turn-0", item: { ...nativeGeneratedImage(), id: "second-img" }, completedAtMs: 1700000005000 });
        await vi.waitFor(() => expect(publications).toBe(2));
        h.after("thread/read", () => {
          if (status === "model/rerouted") {
            h.notify("model/rerouted", { threadId, turnId: "turn-0", fromModel: "gpt-5.6", toModel: "gpt-5.6-mini", reason: "highRiskCyberActivity" });
          } else {
            h.notify("thread/status/changed", { threadId, status: { type: status } });
          }
        });
        resolveMetadata({ thread: paginatedThread() });
        await attempt;
        expect(h.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);
      } finally { release(); await close(h, handle); }
    },
  );

  it("fences Compact immediately when a non-C2 history rewrite arrives while image publication is held", async () => {
    const h = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    const gate = gateSignal();
    let publications = 0;
    const handle = await attachPaginated(h, {
      findImage: () => undefined,
      publishImage: async input => {
        if (++publications === 2) await gate.promise;
        return stored.publishImage(input);
      },
    });
    try {
      start(h, 0);
      h.notify("turn/completed", { threadId, turn: { ...nativeTurn(0), items: [...nativeTurn(0).items, nativeGeneratedImage()] } });
      await expectCompleted(handle, 0);
      let resolveMetadata!: (value: unknown) => void;
      h.enqueue("thread/read", () => new Promise(resolve => { resolveMetadata = resolve; }));
      h.enqueue("thread/compact/start", {});
      const attempt = handle.perform(compact(1)).catch((e: unknown) => e);
      await vi.waitFor(() => expect(resolveMetadata).toBeDefined());
      h.notify("item/completed", { threadId, turnId: "turn-0", item: { ...nativeGeneratedImage(), id: "second-img" }, completedAtMs: 1700000005000 });
      await vi.waitFor(() => expect(publications).toBe(2));
      (h.notify as (method: string, params: unknown) => void)("thread/reverted", { threadId });
      await attempt;
      expect(h.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(0);
    } finally { gate.resolve(); await close(h, handle); }
  });

  it("aborts a pending admission thread/read immediately when turn/started arrives at intake", async () => {
    const h = new RpcHarness();
    const handle = await attachPaginated(h);
    try {
      start(h, 0);
      h.notify("turn/completed", { threadId, turn: nativeTurn(0) });
      await expectCompleted(handle, 0);
      // Leave thread/read unresolved forever; arriving turn/started must abort
      // the preflight immediately so Stop can acquire the thread without delay.
      let readStarted!: () => void;
      const readEntered = new Promise<void>(resolve => { readStarted = resolve; });
      h.enqueue("thread/read", () => {
        readStarted();
        return new Promise(() => {});
      });
      const attempt = handle.submit(submit());
      await readEntered;
      start(h, 1);
      await expect(attempt).rejects.toMatchObject({
        category: "invalid_state",
        crossedSubmissionBoundary: false,
        backendCode: "codex_turn_already_active",
      });
      expect(h.calls.filter(({ method }) => method === "turn/start")).toHaveLength(0);
      h.enqueue("turn/interrupt", {});
      await expect(
        handle.interrupt({ applicationOperationId: "stop-after-aborted-read", deadlineAt: Date.now() + 5_000 }),
      ).resolves.toBeUndefined();
      expect(h.calls.filter(({ method }) => method === "turn/interrupt")).toHaveLength(1);
    } finally { await close(h, handle); }
  });

  it.each(["send", "compact"] as const)(
    "fences %s while a previously unobserved completion waits for durable-head recovery",
    async action => {
      const h = new RpcHarness();
      const freezeBegan = gateSignal();
      const resumeSend = gateSignal();
      const settings = executionSettingsProvider({
        freezeOperationSnapshot: async () => {
          freezeBegan.resolve();
          await resumeSend.promise;
          return { settings: executionSettingsTuple() };
        },
      });
      const handle = await attachIdle(h, driver(h, connection, new CodexConversationOwnershipRegistry(), catalogModelPolicy, settings));
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/resume", paginatedResumeResult({ shells: [] }));
      await handle.establishProjection({ signal: new AbortController().signal });
      let resolveHead!: (value: unknown) => void;
      try {
        h.enqueue("thread/turns/list", () => new Promise(resolve => { resolveHead = resolve; }));
        h.enqueue("thread/read", { thread: paginatedThread({ status: { type: "active", activeFlags: [] } }) });
        const method = action === "send" ? "turn/start" : "thread/compact/start";
        h.enqueue(method, action === "send" ? nextStarted : {});
        let attempt;
        if (action === "send") {
          attempt = handle.submit(submit()).catch((e: unknown) => e);
          await freezeBegan.promise;
        }
        h.notify("turn/completed", { threadId, turn: nativeTurn(42) });
        await vi.waitFor(() => expect(resolveHead).toBeDefined());
        if (action === "compact") attempt = handle.perform(compact(1)).catch((e: unknown) => e);
        resumeSend.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        const dispatchesBeforeRecovery = h.calls.filter(call => call.method === method).length;
        const successor = { ...notLoadedTurn(43), status: "inProgress", completedAt: null, durationMs: null };
        h.enqueue("thread/items/list", paginatedItems(43));
        resolveHead({ data: [successor], backwardsCursor: "durable-head", nextCursor: null });
        await attempt;
        expect(dispatchesBeforeRecovery).toBe(0);
        expect(h.calls.filter(call => call.method === method)).toHaveLength(0);
      } finally { resumeSend.resolve(); await close(h, handle); }
    },
  );

  it("rejects known active Send before releasing an image already in publication at submit entry", async () => {
    const h = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    const gate = gateSignal();
    let publications = 0;
    const handle = await attachPaginated(h, {
      findImage: () => undefined,
      publishImage: async input => {
        if (++publications === 2) await gate.promise;
        return stored.publishImage(input);
      },
    });
    try {
      start(h, 0);
      h.notify("turn/completed", { threadId, turn: { ...nativeTurn(0), items: [...nativeTurn(0).items, nativeGeneratedImage()] } });
      await expectCompleted(handle, 0);
      h.notify("item/completed", { threadId, turnId: "turn-0", item: { ...nativeGeneratedImage(), id: "second-img" }, completedAtMs: 1700000005000 });
      await vi.waitFor(() => expect(publications).toBe(2));
      h.notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
      const order: string[] = [];
      const attempt = handle.submit(submit()).then(() => order.push("sent"), () => order.push("admission rejected"));
      await new Promise<void>(resolve => setImmediate(resolve));
      order.push("image released");
      gate.resolve();
      await attempt;
      expect(order).toEqual(["admission rejected", "image released"]);
    } finally { gate.resolve(); await close(h, handle); }
  });

  it("does not issue a lazy continuation into a hidden-only tail below the attach window", async () => {
    const h = new RpcHarness();
    const handle = await attachIdle(h);
    try {
      const initial = Array.from({ length: 10 }, (_, i) => 12 - i);
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/resume", paginatedResumeResult({ shells: initial.map(notLoadedTurn), nextCursor: "lookahead" }));
      h.enqueue("thread/turns/list", { data: [notLoadedTurn(2)], backwardsCursor: "lookahead", nextCursor: "older-than-two" });
      h.enqueue("thread/items/list", ...initial.map(paginatedItems), paginatedItems(2));
      await handle.establishProjection({ signal: new AbortController().signal });
      for (let i = 13; i <= 24; i++) {
        start(h, i);
        h.notify("turn/completed", { threadId, turn: nativeTurn(i) });
        await expectCompleted(handle, i);
      }
      const head = await handle.history({ limit: 10 });
      expect(head.previousCursor).toBeDefined();
      const rows = [...Array.from({ length: 25 }, (_, i) => notLoadedTurn(24 - i)), hiddenBoundaryTurn(42)];
      h.enqueue("thread/turns/list", { data: rows, backwardsCursor: "durable-head", nextCursor: null });
      const olderIds = Array.from({ length: 15 }, (_, i) => 14 - i);
      h.enqueue("thread/items/list", ...olderIds.map(paginatedItems), hiddenBoundaryItems(42));
      const oldest = await handle.history({ limit: 15, cursor: head.previousCursor! });
      expect(oldest.orderedBackendTurnIds).toEqual([...olderIds].reverse().map(i => codexBackendTurnId(threadId, "turn-" + i)));
      expect(oldest.previousCursor).toBeUndefined();
    } finally { await close(h, handle); }
  });

  it("returns a validated partial page with continuation when limit=5 reaches the scan budget at shell 4096", async () => {
    const h = new RpcHarness();
    const handle = await attachIdle(h);
    try {
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(900)], nextCursor: null }));
      h.enqueue("thread/items/list", paginatedItems(900));
      await handle.establishProjection({ signal: new AbortController().signal });
      for (let i = 0; i <= 10; i++) {
        start(h, i);
        h.notify("turn/completed", { threadId, turn: nativeTurn(i) });
        await expectCompleted(handle, i);
      }
      const head = await handle.history({ limit: 10 });
      expect(head.previousCursor).toBeDefined();
      for (let pageIndex = 0; pageIndex < 40; pageIndex++) {
        h.enqueue("thread/turns/list", {
          data: Array.from({ length: 100 }, (_, offset) => notLoadedTurn(30_000 - (pageIndex * 100 + offset))),
          backwardsCursor: `lim5-page-${pageIndex}`,
          nextCursor: `lim5-page-${pageIndex + 1}`,
        });
      }
      h.enqueue("thread/turns/list", (params: unknown) => {
        const limit = (params as { limit: number }).limit;
        expect(limit).toBe(96);
        return {
          data: [
            ...Array.from({ length: 95 }, (_, offset) => notLoadedTurn(26_000 - offset)),
            notLoadedTurn(0),
          ],
          backwardsCursor: "lim5-page-40",
          nextCursor: "lim5-older-page",
        };
      });
      h.enqueue("thread/items/list", paginatedItems(0));
      const partial = await handle.history({ limit: 5, cursor: head.previousCursor! });
      expect(partial.orderedBackendTurnIds).toEqual([codexBackendTurnId(threadId, "turn-0")]);
      expect(partial.previousCursor).toBeDefined();

      // Following the returned continuation cursor loads older history cleanly.
      h.enqueue("thread/turns/list", {
        data: [notLoadedTurn(900)],
        backwardsCursor: "lim5-older-page",
        nextCursor: null,
      });
      h.enqueue("thread/items/list", paginatedItems(900));
      const continued = await handle.history({ limit: 5, cursor: partial.previousCursor! });
      expect(continued.orderedBackendTurnIds).toEqual([codexBackendTurnId(threadId, "turn-900")]);
      expect(continued.previousCursor).toBeUndefined();
    } finally { await close(h, handle); }
  });

  it.each(["legacy", "paginated"] as const)(
    "keeps %s Send available after an ordinary native read receipt",
    async mode => {
      const h = new RpcHarness();
      const handle = mode === "paginated" ? await attachPaginated(h) : await attachIdle(h);
      try {
        if (mode === "legacy") await establish(h, handle);
        h.notify("thread/readState/changed", {
          threadId, readState: { firstUnread: null, revision: "receipt-2" },
        });
        expect((await handle.readCurrent()).snapshot.runState).toBe("idle");
        h.enqueue("turn/start", nextStarted);
        await expect(handle.submit(submit())).resolves.toMatchObject({ accepted: true });
      } finally { await close(h, handle); }
    },
  );

  it("allows Send after two consecutive ordered lifecycles settle from one notification burst", async () => {
    const h = new RpcHarness();
    const handle = await attachPaginated(h);
    try {
      for (const i of [0, 1]) {
        start(h, i);
        h.notify("turn/completed", { threadId, turn: nativeTurn(i) });
      }
      await expectCompleted(handle, 0);
      await expectCompleted(handle, 1);
      expect(h.calls.filter(c => c.method === "thread/turns/list")).toHaveLength(0);
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("turn/start", nextStarted);
      await expect(handle.submit(submit())).resolves.toMatchObject({ accepted: true });
    } finally { await close(h, handle); }
  });

  it.each(["live notification", "same-generation resume"] as const)(
    "does not settle a queued compact from an unrelated user turn in %s",
    async source => {
      const h = new RpcHarness();
      const handle = await attachPaginated(h);
      try {
        h.enqueue("thread/compact/start", {});
        await expect(handle.perform(compact(1))).resolves.toEqual({ accepted: true });
        if (source === "live notification") {
          start(h, 1);
          h.notify("turn/completed", { threadId, turn: nativeTurn(1) });
        } else {
          h.enqueue("thread/read", { thread: paginatedThread() });
          h.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(1)] }));
          h.enqueue("thread/items/list", paginatedItems(1));
          await handle.establishProjection({ signal: new AbortController().signal });
        }
        await expectCompleted(handle, 1);
        h.enqueue("thread/read", { thread: paginatedThread() });
        h.enqueue("thread/compact/start", {});
        await handle.perform(compact(2)).catch(() => {});
        expect(h.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(1);
      } finally { await close(h, handle); }
    },
  );

  it("keeps a paginated compact fenced after a malformed acknowledgment returning submission_unknown", async () => {
    const h = new RpcHarness();
    const handle = await attachPaginated(h);
    try {
      h.enqueue("thread/compact/start", "malformed-response" as unknown as Record<string, unknown>);
      await expect(handle.perform(compact(1))).rejects.toMatchObject({
        category: "submission_unknown",
        crossedSubmissionBoundary: true,
      });
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/compact/start", {});
      await expect(handle.perform(compact(2))).rejects.toMatchObject({
        backendCode: "codex_turn_already_active",
      });
      expect(h.calls.filter(({ method }) => method === "thread/compact/start")).toHaveLength(1);
    } finally { await close(h, handle); }
  });

  it("releases a Send waiting on an image if native activity arrives after submit entry", async () => {
    const h = new RpcHarness();
    const stored = createInMemoryOutputArtifactPublisher();
    const gate = gateSignal();
    let publications = 0;
    const handle = await attachPaginated(h, {
      findImage: () => undefined,
      publishImage: async input => {
        if (++publications === 2) await gate.promise;
        return stored.publishImage(input);
      },
    });
    try {
      start(h, 0);
      h.notify("turn/completed", { threadId, turn: { ...nativeTurn(0), items: [...nativeTurn(0).items, nativeGeneratedImage()] } });
      await expectCompleted(handle, 0);
      h.notify("item/completed", { threadId, turnId: "turn-0", item: { ...nativeGeneratedImage(), id: "second-image" }, completedAtMs: 1700000005000 });
      await vi.waitFor(() => expect(publications).toBe(2));
      const order: string[] = [];
      const pending = handle.submit(submit()).then(() => order.push("sent"), () => order.push("rejected"));
      await new Promise<void>(resolve => setImmediate(resolve));
      start(h, 1);
      await new Promise<void>(resolve => setImmediate(resolve));
      order.push("image released");
      gate.resolve();
      await pending;
      expect(order).toEqual(["rejected", "image released"]);
    } finally { gate.resolve(); await close(h, handle); }
  });

  it("does not point an exactly full visible page at a second hidden-only provider page", async () => {
    const h = new RpcHarness();
    const handle = await attachIdle(h);
    try {
      const initial = Array.from({ length: 10 }, (_, i) => 87 - i);
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/resume", paginatedResumeResult({ shells: initial.map(notLoadedTurn), nextCursor: "lookahead" }));
      h.enqueue("thread/turns/list", { data: [notLoadedTurn(77)], backwardsCursor: "lookahead", nextCursor: "older" });
      h.enqueue("thread/items/list", ...initial.map(paginatedItems), paginatedItems(77));
      await handle.establishProjection({ signal: new AbortController().signal });
      for (let i = 88; i <= 99; i++) {
        start(h, i);
        h.notify("turn/completed", { threadId, turn: nativeTurn(i) });
        await expectCompleted(handle, i);
      }
      const head = await handle.history({ limit: 10 });
      expect(head.previousCursor).toBeDefined();
      const visiblePage = Array.from({ length: 100 }, (_, i) => notLoadedTurn(99 - i));
      const hiddenPage = { data: [hiddenBoundaryTurn(42)], backwardsCursor: "hidden-tail", nextCursor: null };
      h.enqueue("thread/turns/list",
        { data: visiblePage, backwardsCursor: "durable-head", nextCursor: "hidden-tail" },
        hiddenPage,
      );
      const ids = Array.from({ length: 90 }, (_, i) => 89 - i);
      h.enqueue("thread/items/list", ...ids.map(paginatedItems), hiddenBoundaryItems(42));
      const oldest = await handle.history({ limit: 90, cursor: head.previousCursor! });
      expect(oldest.orderedBackendTurnIds).toEqual(ids.reverse().map(i => codexBackendTurnId(threadId, "turn-" + i)));
      expect(oldest.previousCursor).toBeUndefined();
    } finally { await close(h, handle); }
  });

  it("bounds optional lookahead to one item page and fails open instead of discarding a completed requested page", async () => {
    const h = new RpcHarness();
    const handle = await attachIdle(h);
    try {
      const initial = Array.from({ length: 10 }, (_, i) => 12 - i);
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/resume", paginatedResumeResult({ shells: initial.map(notLoadedTurn), nextCursor: "lookahead" }));
      h.enqueue("thread/turns/list", { data: [notLoadedTurn(2)], backwardsCursor: "lookahead", nextCursor: "older" });
      h.enqueue("thread/items/list", ...initial.map(paginatedItems), paginatedItems(2));
      await handle.establishProjection({ signal: new AbortController().signal });
      for (let i = 13; i <= 24; i++) {
        start(h, i);
        h.notify("turn/completed", { threadId, turn: nativeTurn(i) });
        await expectCompleted(handle, i);
      }
      const head = await handle.history({ limit: 10 });
      expect(head.previousCursor).toBeDefined();
      const rows = [
        ...Array.from({ length: 11 }, (_, i) => notLoadedTurn(24 - i)),
        notLoadedTurn(13),
        notLoadedTurn(12),
      ];
      h.enqueue("thread/turns/list", { data: rows, backwardsCursor: "durable-head", nextCursor: null });
      const itemsCallsBefore = h.calls.filter(c => c.method === "thread/items/list").length;
      // Anchor turn-14 hydrates cleanly, then lookahead on unrequested turn-13
      // encounters a huge multi-page turn (nextCursor !== null on page 1) or an error:
      // must stop after 1 probe RPC and return turn-14 with its valid continuation.
      h.enqueue(
        "thread/items/list",
        paginatedItems(14),
        () => { throw new Error("unrequested_huge_turn"); },
      );
      const page = await handle.history({ limit: 1, cursor: head.previousCursor! });
      expect(page.orderedBackendTurnIds).toEqual([codexBackendTurnId(threadId, "turn-14")]);
      expect(page.previousCursor).toBeDefined();
      expect(h.calls.filter(c => c.method === "thread/items/list").length - itemsCallsBefore).toBe(2);
    } finally { await close(h, handle); }
  });

  it.each(["active", "model/rerouted"] as const)(
    "retains newer %s evidence when installing an older head refresh",
    async kind => {
      const h = new RpcHarness();
      const gate = gateSignal();
      const imageStarted = gateSignal();
      const stored = createInMemoryOutputArtifactPublisher();
      const handle = await attachPaginated(h, {
        findImage: () => undefined,
        publishImage: async input => {
          imageStarted.resolve();
          await gate.promise;
          return stored.publishImage(input);
        },
      });
      try {
        h.enqueue("thread/turns/list", { data: [notLoadedTurn(0)], backwardsCursor: "recovery-head", nextCursor: null });
        h.enqueue("thread/items/list", paginatedItems(0));
        h.after("thread/turns/list", () => {
          h.notify("item/completed", { threadId, turnId: "turn-0", item: nativeGeneratedImage(), completedAtMs: 1700000005000 });
          if (kind === "active") {
            h.notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
          } else {
            h.notify("model/rerouted", { threadId, turnId: "turn-0", fromModel: "gpt-5.6", toModel: "gpt-5.6-mini", reason: "highRiskCyberActivity" });
          }
        });
        h.notify("turn/completed", { threadId, turn: nativeTurn(0) });
        await imageStarted.promise;
        h.enqueue("thread/read", { thread: paginatedThread({ status: { type: "active", activeFlags: [] } }) });
        h.enqueue("thread/compact/start", {});
        await handle.perform(compact(1)).catch(() => {});
        expect(h.calls.filter(c => c.method === "thread/compact/start")).toHaveLength(0);
      } finally { gate.resolve(); await close(h, handle); }
    },
  );

  it("returns a usable partial page when hidden continuation rows exhaust the shared budget after the visible anchor", async () => {
    const h = new RpcHarness();
    const handle = await attachIdle(h);
    try {
      h.enqueue("thread/read", { thread: paginatedThread() });
      h.enqueue("thread/resume", paginatedResumeResult({ shells: [notLoadedTurn(900)] }));
      h.enqueue("thread/items/list", paginatedItems(900));
      await handle.establishProjection({ signal: new AbortController().signal });
      for (let i = 0; i <= 10; i++) {
        start(h, i);
        h.notify("turn/completed", { threadId, turn: nativeTurn(i) });
        await expectCompleted(handle, i);
      }
      const head = await handle.history({ limit: 10 });
      expect(head.previousCursor).toBeDefined();
      const allRows = [
        ...Array.from({ length: 3999 }, (_, i) => notLoadedTurn(30_000 - i)),
        notLoadedTurn(0),
        ...Array.from({ length: 96 }, (_, i) => hiddenBoundaryTurn(i)),
        notLoadedTurn(900),
      ];
      const listTurns = (raw: unknown) => {
        const { cursor, limit } = raw as { cursor?: string; limit: number };
        const offset = cursor ? Number(cursor.slice("row-".length)) : 0;
        const end = Math.min(offset + limit, allRows.length);
        return { data: allRows.slice(offset, end), backwardsCursor: "row-" + offset,
          nextCursor: end === allRows.length ? null : "row-" + end };
      };
      const listItems = (raw: unknown) => {
        const { turnId } = raw as { turnId: string };
        return turnId.startsWith("hidden-boundary-")
          ? hiddenBoundaryItems(Number(turnId.slice("hidden-boundary-".length)))
          : paginatedItems(Number(turnId.slice("turn-".length)));
      };
      h.enqueue("thread/turns/list", ...Array.from({ length: 160 }, () => listTurns));
      h.enqueue("thread/items/list", ...Array.from({ length: 220 }, () => listItems));
      const partial = await handle.history({ limit: 2, cursor: head.previousCursor! });
      expect(partial.orderedBackendTurnIds).toEqual([codexBackendTurnId(threadId, "turn-0")]);
      expect(partial.previousCursor).toBeDefined();
      const continued = await handle.history({ limit: 2, cursor: partial.previousCursor! });
      expect(continued.orderedBackendTurnIds).toEqual([codexBackendTurnId(threadId, "turn-900")]);
      expect(continued.previousCursor).toBeUndefined();
    } finally { await close(h, handle); }
  });
});
