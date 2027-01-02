import { NO_USAGE_SINK, type UsageSink, type UsageObservation } from "../../src/server/usage/contracts.js";
import { claudeTurnFailureDetailsMigration } from "../../src/server/db/migrations/109-claude-turn-failure-details.js";
import { claudeSteerOperationsMigration } from "../../src/server/db/migrations/102-claude-steer-operations.js";
import { claudeForkChildrenMigration } from "../../src/server/db/migrations/117-claude-fork-children.js";
import { claudeTaskLifecycleMigration } from "../../src/server/db/migrations/100-claude-task-lifecycle.js";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import type {
  EffortLevel,
  Options,
  PermissionMode,
  Query,
  SDKControlInitializeResponse,
  SDKControlGetContextUsageResponse,
  SDKControlInterruptResponse,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BackendError,
  type ConversationBinding,
} from "../../src/server/backends/contracts.js";
import { projectClaudeHistory } from "../../src/server/backends/claude/claude-history-projector.js";
import { backendConversationSnapshotSchema, backendTurnSchema, type BackendCapabilityDocument, type BackendConversationEvent } from "../../src/shared/protocol/backend.js";
import {
  ClaudeConversationHandle,
  type ClaudeEffortEvidence,
  type ClaudeModelEvidence,
  type ClaudePermissionModeEvidence,
} from "../../src/server/backends/claude/claude-conversation-handle.js";
import { isClaudePermissionMode, type ClaudePermissionPolicy } from "../../src/server/backends/claude/claude-permission-policy.js";
import { claudeForkContextBoundaryText } from "../../src/server/backends/claude/claude-fork-context-boundary.js";
import { USER_FORK_CONTEXT_BOUNDARY } from "../../src/server/backends/fork-context-boundary.js";
import type {
  ClaudeQueryInput,
  ClaudeSdkFacade,
} from "../../src/server/backends/claude/claude-sdk-facade.js";
import {
  ClaudeSdkRuntimeAdapter,
  type ClaudeRuntimeClient,
  type ClaudeRuntimeSession,
  type ClaudeRuntimeSessionOptions,
} from "../../src/server/backends/claude/claude-runtime-client.js";
import { ClaudeThreadRepository } from "../../src/server/backends/claude/claude-thread-repository.js";
import { ClaudeRuntimeCompactError } from "../../src/server/backends/claude/claude-compact-operation.js";
import { projectClaudeCompactUsageReceipt } from "../../src/server/backends/claude/claude-compact-usage-receipt.js";
import { compileBackendModelPolicy } from "../../src/server/backends/model-policy.js";
import type { BackendModelPolicy } from "../../src/server/backends/model-policy.js";
import {
  backendDeliveryInput,
  renderTaskContextsForModel,
} from "../../src/server/conversations/delivery-input-projection.js";
import { claudeTaskContextEnvelope } from "../../src/server/backends/claude/claude-task-contexts.js";
import { parseStoredTaskContexts } from "../../src/server/db/composer-tasks-json.js";
import { claudeSkillId } from "../../src/server/backends/claude/claude-skills.js";
import { parseClaudeTranscript, resolveClaudeSessionMessages } from "../../src/server/backends/claude/claude-native-transcript.js";
import {
  backgroundAgentTool, backgroundAgentStarted, backgroundAgentNotice, backgroundAgentResult, type BackgroundAgentRun,
} from "../helpers/claude-background-reply-frames.js";
import { ClaudeTranscriptFixture } from "../helpers/claude-native-transcript-fixture.js";
import { createInMemoryOutputArtifactPublisher } from "../helpers/output-artifact-publisher.js";
import { ConversationProjector } from "../../src/server/conversations/conversation-projector.js";
import { ThreadMutationGateway } from "../../src/server/conversations/thread-mutation-gateway.js";
import { rejectedConversationOperationsMigration } from "../../src/server/db/migrations/179-rejected-conversation-operations.js";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { inspectSupportedRasterImage } from "../../src/server/images/raster-image-inspector.js";
import { MAXIMUM_MESSAGE_ITEM_BYTES } from "../../src/shared/protocol/payload.js";
import type { OutputArtifactPublisher, PublishOutputImageInput } from "../../src/server/output-artifacts/contracts.js";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OPERATION_ID = "22222222-2222-4222-8222-222222222222";
const BINDING: ConversationBinding = {
  tenantId: "tenant-a",
  ownerPrincipalId: "principal-a",
  applicationThreadId: "thread-a",
  backendInstanceId: "claude-backend",
  connectionProfileId: "claude-local",
  executionEnvironmentId: "local",
  backendConversationId: SESSION_ID,
  createdAt: "2026-08-08T00:00:00.000Z",
};
const TASK_CONTEXT = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  scope: { kind: "global" as const },
  title: "Implement task context",
  details: "Carry the exact task identity to Claude.",
  pinned: false,
  files: [],
  completedAt: null,
  revision: 3,
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-11T00:00:00.000Z",
};
const COMMON_TASK_PROMPT = renderTaskContextsForModel(
  [TASK_CONTEXT],
  "Explain this",
);

const databases: Database.Database[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function repository(): ClaudeThreadRepository {
  const database = new Database(":memory:");
  databases.push(database);
  database.exec(`
    CREATE TABLE claude_thread_settings (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      application_thread_id TEXT NOT NULL,
      backend_instance_id TEXT NOT NULL,
      connection_profile_id TEXT NOT NULL,
      execution_environment_id TEXT NOT NULL,
      desired_model TEXT,
      desired_effort TEXT,
      desired_permission_mode TEXT,
      desired_revision INTEGER NOT NULL DEFAULT 0,
      effective_model TEXT,
      effective_model_state TEXT NOT NULL,
      effective_model_generation INTEGER,
      effective_effort TEXT,
      effective_effort_state TEXT NOT NULL,
      effective_effort_generation INTEGER,
      effective_permission_mode TEXT,
      effective_permission_classification TEXT,
      effective_permission_state TEXT NOT NULL,
      effective_permission_generation INTEGER,
      revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(tenant_id, owner_principal_id, application_thread_id)
    );
    CREATE TABLE claude_turn_terminal_receipts (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      application_thread_id TEXT NOT NULL,
      backend_turn_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN ('completed', 'interrupted', 'failed')
      ),
      provider_terminal_reason TEXT,
      provider_result_uuid TEXT,
      terminal_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(
        tenant_id, owner_principal_id, application_thread_id, backend_turn_id
      )
    );
    CREATE TABLE claude_operation_settings_snapshots (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      application_thread_id TEXT NOT NULL,
      application_operation_id TEXT NOT NULL,
      settings_revision INTEGER NOT NULL,
      model TEXT NOT NULL,
      effort TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(
        tenant_id, owner_principal_id, application_thread_id,
        application_operation_id
      )
    );
    CREATE TABLE claude_skill_invocations (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      application_thread_id TEXT NOT NULL,
      native_user_message_uuid TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(
        tenant_id, owner_principal_id, application_thread_id,
        native_user_message_uuid
      )
    );
    CREATE TABLE claude_usage_ledgers (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      application_thread_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      request_count INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(tenant_id, owner_principal_id, application_thread_id)
    )
  `);
  database.exec(claudeTurnFailureDetailsMigration.sql);
  database.exec(claudeTaskLifecycleMigration.sql);
  database.exec(claudeSteerOperationsMigration.sql);
  database.exec(claudeForkChildrenMigration.sql);
  const result = new ClaudeThreadRepository(database);
  result.initialize(
    { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
    BINDING.applicationThreadId,
    {
      backendInstanceId: BINDING.backendInstanceId,
      connectionProfileId: BINDING.connectionProfileId,
      executionEnvironmentId: BINDING.executionEnvironmentId,
    },
    {
      model: "claude-sonnet-5",
      effort: "low",
      permissionMode: "default",
    },
    1,
  );
  const scope = {
    tenantId: BINDING.tenantId,
    principalId: BINDING.ownerPrincipalId,
  };
  result.confirmEffectiveModel(scope, BINDING.applicationThreadId, {
    expectedRevision: 0,
    model: "claude-sonnet-5",
    queryGeneration: 1,
    now: 2,
  });
  result.confirmEffectiveEffort(scope, BINDING.applicationThreadId, {
    expectedRevision: 1,
    effort: "low",
    queryGeneration: 1,
    now: 3,
  });
  result.confirmEffectivePermissionMode(scope, BINDING.applicationThreadId, {
    expectedRevision: 2,
    permissionMode: "default",
    classification: "recognized",
    queryGeneration: 1,
    now: 4,
  });
  return result;
}

class MessageQueue implements AsyncIterable<SDKMessage> {
  readonly #values: SDKMessage[] = [];
  readonly #waiters: Array<(result: IteratorResult<SDKMessage>) => void> = [];
  #closed = false;

  push(message: SDKMessage): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ done: false, value: message });
    else this.#values.push(message);
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0))
      waiter({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: async () => {
        const value = this.#values.shift();
        if (value) return { done: false, value };
        if (this.#closed) return { done: true, value: undefined };
        return await new Promise<IteratorResult<SDKMessage>>((resolve) =>
          this.#waiters.push(resolve),
        );
      },
    };
  }
}

function fixture(options: {
  readonly safeSkill?: boolean;
  /** Claude's reported initial model/mode; differing values force a setter. */
  readonly initModel?: string;
  readonly initPermissionMode?: PermissionMode;
} = {}) {
  const messages = new MessageQueue();
  let queryInput: ClaudeQueryInput | undefined;
  const controls = {
    getContextUsage: vi.fn(async (): Promise<SDKControlGetContextUsageResponse> => { throw new Error("fixture_context_unavailable"); }),
    interrupt: vi.fn(async (): Promise<SDKControlInterruptResponse> => ({ still_queued: [] })),
    cancelAsyncMessage: vi.fn(async (_messageUuid: string) => true),
    setModel: vi.fn(async () => undefined),
    setPermissionMode: vi.fn(async (): Promise<void> => undefined),
    applyFlagSettings: vi.fn(async () => undefined),
    close: vi.fn(() => messages.close()),
  };
  const initialization = {
    commands: options.safeSkill
      ? [
          {
            name: "review",
            description: "Review changes",
            argumentHint: "[path]",
            aliases: ["old-directory"],
          },
        ]
      : [],
    agents: [],
    output_style: "default",
    available_output_styles: ["default"],
    models: [],
    account: {
      apiProvider: "firstParty",
      subscriptionType: "Claude Max",
      tokenSource: "oauth",
    },
  } satisfies SDKControlInitializeResponse;
  const sdk = {
    readCliRelease: vi.fn(async () => "2.1.287"),
    readCliAuthStatus: vi.fn(async () => ({
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      subscriptionType: "Claude Max",
    })),
    createQuery(input: ClaudeQueryInput): Query {
      queryInput = input;
      // Claude Code completes Sedes' startup message without a model turn.
      const prompt = input.prompt as unknown as { push(value: SDKUserMessage): void };
      const push = prompt.push.bind(prompt);
      prompt.push = (value) => {
        if (value.isSynthetic && value.shouldQuery === false) messages.push(nativeFrames.lifecycle(value.uuid!, "completed"));
        push(value);
      };
      const stream = (async function* () {
        yield {
          type: "system",
          subtype: "init",
          apiKeySource: "oauth",
          claude_code_version: "2.1.287",
          cwd: input.options.cwd!,
          tools: [],
          mcp_servers: [],
          model: options.initModel ?? "claude-sonnet-5",
          permissionMode: options.initPermissionMode ?? "default",
          slash_commands: options.safeSkill ? ["review"] : [],
          output_style: "default",
          skills: options.safeSkill ? ["old-directory"] : [],
          plugins: [],
          uuid: crypto.randomUUID(),
          session_id: SESSION_ID,
        } satisfies SDKMessage;
        yield* messages;
      })();
      return Object.assign(stream, {
        initializationResult: async () => initialization,
        getContextUsage: controls.getContextUsage,
        interrupt: controls.interrupt,
        cancelAsyncMessage: controls.cancelAsyncMessage,
        setModel: controls.setModel,
        setPermissionMode: controls.setPermissionMode,
        applyFlagSettings: controls.applyFlagSettings,
        close: controls.close,
      }) as unknown as Query;
    },
    listSessions: vi.fn(),
    getSessionInfo: vi.fn(async () => undefined),
    getSessionMessages: vi.fn<ClaudeSdkFacade["getSessionMessages"]>(
      async () => [],
    ),
    hasSessionTranscript: vi.fn<ClaudeSdkFacade["hasSessionTranscript"]>(
      async () => false,
    ),
    renameSession: vi.fn(async () => undefined),
  } satisfies ClaudeSdkFacade;
  return {
    sdk,
    messages,
    controls,
    options: () => {
      if (!queryInput) throw new Error("query_not_started");
      return queryInput.options;
    },
    rawPrompt: () => {
      if (!queryInput) throw new Error("query_not_started");
      return queryInput.prompt as AsyncIterable<SDKUserMessage>;
    },
    prompt: () => {
      if (!queryInput) throw new Error("query_not_started");
      const input = queryInput.prompt as AsyncIterable<SDKUserMessage>;
      return {
        [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
          const iterator = input[Symbol.asyncIterator]();
          return {
            next: async () => {
              for (;;) {
                const candidate = await iterator.next();
                if (candidate.done || !candidate.value.isSynthetic) {
                  return candidate;
                }
              }
            },
          };
        },
      };
    },
  };
}

function createHandle(
  input: ReturnType<typeof fixture>,
  release = vi.fn(),
  options: {
    readonly usage?: UsageSink;
    readonly runtimeClient?: ClaudeRuntimeClient;
    readonly agentToolCliClosed?: Promise<unknown>;
    readonly agentToolCli?: import("../../src/server/backends/module.js").AgentToolCliAvailability;
    readonly settings?: ClaudeThreadRepository;
    readonly onControlReady?: import("../../src/server/backends/contracts.js").AttachConversationInput["onControlReady"];
    readonly initialMessages?: readonly SessionMessage[];
    readonly loadInitialMessages?: () => Promise<readonly SessionMessage[]>;
    /**
     * The launched query reports Claude `running` before history is
     * installed, as it does while it handles the startup message. A trailing
     * unfinished turn then stays running until Claude reports idle; without
     * this, a fresh launch has nothing running and that turn is marked lost.
     */
    readonly claudeRunning?: boolean;
    readonly childEnvironment?: Readonly<Record<string, string>>;
    readonly resumeSession?: boolean;
    readonly allowDangerouslySkipPermissions?: true;
    readonly onPermissionModeEvidence?: (evidence: {
      readonly generation: number;
      readonly mode: PermissionMode;
      readonly source: "init" | "setter" | "status";
    }) => void;
    readonly onModelEvidence?: (evidence: {
      readonly generation: number;
      readonly model: string;
      readonly source: "init" | "setter";
    }) => void;
    readonly onEffortEvidence?: (evidence: {
      readonly generation: number;
      readonly effort: EffortLevel | null;
      readonly source: "setter";
    }) => void;
    readonly permissionPolicy?: ClaudePermissionPolicy;
    readonly modelPolicy?: BackendModelPolicy;
    readonly onQueryGenerationLost?: (generation: number) => void;
    readonly onEffectiveAxisUnknown?: (
      generation: number,
      axis: "model" | "effort" | "permission",
    ) => void;
    readonly onError?: (error: unknown) => void;
    readonly outputArtifacts?: import("../../src/server/output-artifacts/contracts.js").OutputArtifactPublisher;
  } = {},
) {
  const settings = options.settings ?? repository();
  return {
    release,
    settings,
    handle: new ClaudeConversationHandle({
      usage: options.usage ?? NO_USAGE_SINK,
      nativeNamespace: "claude-test-native",
      binding: BINDING,
      onControlReady: options.onControlReady,
      canonicalWorkspacePath: "/workspace",
      workspaceId: "workspace-a",
      opaqueBindingDetail: '{"version":1}',
      runtimeClient:
        options.runtimeClient ?? (options.claudeRunning ? runningAtAttach(input) : new ClaudeSdkRuntimeAdapter(input.sdk)),
      ...(options.agentToolCliClosed
        ? { agentToolCliClosed: options.agentToolCliClosed }
        : {}),
      ...(options.agentToolCli
        ? {
            agentToolCli: options.agentToolCli,
            sourceCapability: "s".repeat(32),
            agentToolCliMode: "progressive" as const,
          }
        : {}),
      executablePath: "/usr/local/bin/claude",
      initializationTimeoutMs: 1_000,
      permissionPolicy: options.permissionPolicy ?? {
        allowedModes: ["default", "bypassPermissions"],
      },
      modelPolicy: compileBackendModelPolicy(
        options.modelPolicy ?? { type: "catalog" },
        "model_effort",
      ),
      queryGeneration: 1,
      attachmentProvenanceKey: new Uint8Array(32).fill(0x42),
      outputArtifacts: options.outputArtifacts ?? createInMemoryOutputArtifactPublisher(),
      settings,
      forkBoundaryAuthentication: {
        installationKey: new Uint8Array(32).fill(7),
        tenantId: BINDING.tenantId,
        principalId: BINDING.ownerPrincipalId,
        backendInstanceId: BINDING.backendInstanceId,
      },
      childEnvironment: { HOME: "/home/test", PATH: "/usr/bin", ...options.childEnvironment },
      loadInitialMessages:
        options.loadInitialMessages ??
        (async () => options.initialMessages ?? []),
      resumeSession: options.resumeSession ?? false,
      ...(options.allowDangerouslySkipPermissions
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      ...(options.onPermissionModeEvidence
        ? { onPermissionModeEvidence: options.onPermissionModeEvidence }
        : {}),
      ...(options.onModelEvidence
        ? { onModelEvidence: options.onModelEvidence }
        : {}),
      ...(options.onEffortEvidence
        ? { onEffortEvidence: options.onEffortEvidence }
        : {}),
      ...(options.onQueryGenerationLost
        ? { onQueryGenerationLost: options.onQueryGenerationLost }
        : {}),
      ...(options.onEffectiveAxisUnknown
        ? { onEffectiveAxisUnknown: options.onEffectiveAxisUnknown }
        : {}),
      ...(options.onError ? { onError: options.onError } : {}),
      releaseSession: release,
    }),
  };
}

/** A local query whose Claude reports `running` before history is installed. */
function runningAtAttach(provider: ReturnType<typeof fixture>): ClaudeRuntimeClient {
  return new (class extends ClaudeSdkRuntimeAdapter {
    override createSession(options: ClaudeRuntimeSessionOptions) {
      const session = super.createSession(options);
      const start = session.start.bind(session);
      session.start = async () => {
        const initialization = await start();
        await options.onMessage(nativeFrames.state("running"));
        return initialization;
      };
      return session;
    }
  })(provider.sdk);
}

/** Frames the real CLI emits without prompt echoes (2.1.281+). */
const nativeFrames = {
  lifecycle: (commandUuid: string, state: "queued" | "started" | "completed" | "cancelled" | "refused") => ({
    type: "command_lifecycle", command_uuid: commandUuid, state,
    uuid: crypto.randomUUID(), session_id: SESSION_ID,
  }) as unknown as SDKMessage,
  state: (state: "idle" | "running" | "requires_action") => ({
    type: "system", subtype: "session_state_changed", state,
    uuid: crypto.randomUUID(), session_id: SESSION_ID,
  }) as SDKMessage,
  start: (messageId: string, stamps: readonly string[] = []) => ({
    type: "stream_event", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
    ...stamps.length ? { user_message_uuid: stamps.at(-1), user_message_uuids: stamps } : {},
    event: { type: "message_start", message: { id: messageId, type: "message", role: "assistant",
      model: "claude-sonnet-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
  }) as unknown as SDKMessage,
  text: (messageId: string, text: string, stamps: readonly string[] = []) => ({
    type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
    ...stamps.length ? { user_message_uuid: stamps.at(-1), user_message_uuids: stamps } : {},
    message: { id: messageId, type: "message", role: "assistant", model: "claude-sonnet-5",
      content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 } },
  }) as unknown as SDKMessage,
  result: (stamps: readonly string[], extra: Record<string, unknown> = {}) => ({
    type: "result", subtype: "success", uuid: crypto.randomUUID(), session_id: SESSION_ID,
    duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, result: "done",
    stop_reason: "end_turn", terminal_reason: "completed", total_cost_usd: 0, usage: {}, modelUsage: {},
    permission_denials: [],
    ...stamps.length ? { user_message_uuid: stamps.at(-1), user_message_uuids: stamps } : {},
    ...extra,
  }) as unknown as SDKMessage,
  taskNotification: (taskId: string) => ({
    type: "system", subtype: "task_notification", task_id: taskId, status: "completed",
    output_file: "/tmp/task-output", summary: "Background command completed",
    uuid: crypto.randomUUID(), session_id: SESSION_ID,
  }) as unknown as SDKMessage,
};

async function projectionSnapshot(handle: ClaudeConversationHandle) {
  return (await handle.establishProjection({ signal: new AbortController().signal })).snapshot;
}

function retainedRuntime(
  provider: ReturnType<typeof fixture>,
  replay: SDKMessage[],
  confirmedEffort?: EffortLevel | null,
  launch: {
    /** False models a fresh persistent open, whose output the host holds until history is installed. */
    readonly reattached?: boolean;
    /** Output the owner retained after this launch's startup message, which it names. */
    readonly afterStart?: (startupProbeUuid: string) => SDKMessage[];
  } = {},
) {
  let activeOptions: ClaudeRuntimeSessionOptions | undefined;
  let delivery = Promise.resolve();
  let detached = false;
  const runtime = new (class extends ClaudeSdkRuntimeAdapter {
    override createSession(options: ClaudeRuntimeSessionOptions) {
      activeOptions = options;
      detached = false;
      const session = super.createSession({ ...options, onMessage: message => {
        delivery = delivery.then(async () => { await options.onMessage(message); });
        return delivery;
      } });
      return {
        get closed() {
          return session.closed;
        },
        get initialization() {
          return session.initialization;
        },
        get startupProbeUuid() {
          return session.startupProbeUuid;
        },
        get safeSkills() {
          return session.safeSkills;
        },
        reattached: launch.reattached ?? true,
        lifetime: "persistent_service" as const,
        ...(confirmedEffort !== undefined ? { confirmedEffort } : {}),
        async start() {
          const initialization = await session.start();
          for (const message of [...replay, ...launch.afterStart?.(session.startupProbeUuid!) ?? []]) {
            delivery = delivery.then(async () => {
              await options.onMessage(message);
            });
          }
          return initialization;
        },
        flushMessages: () => delivery,
        send: session.send.bind(session),
        compact: session.compact.bind(session),
        reconcileCompact: session.reconcileCompact.bind(session),
        // A service-owned owner withdraws unstarted inputs when it handles
        // the interrupt, so the session offers the caller no withdrawal.
        interrupt: session.interrupt.bind(session),
        setModel: session.setModel.bind(session),
        setEffort: session.setEffort.bind(session),
        setPermissionMode: session.setPermissionMode.bind(session),
        contextUsage: session.contextUsage.bind(session),
        close() {
          detached = true;
          return session.close();
        },
      };
    }
  })(provider.sdk);
  return {
    runtime,
    async replayRetained(messages: readonly SDKMessage[]) {
      if (!activeOptions) throw new Error("retained_session_not_started");
      const options = activeOptions;
      for (const message of messages) {
        delivery = delivery.then(async () => { await options.onMessage(message, { completionProvenance: "recovered" }); });
      }
      await delivery;
    },
    async permission() {
      if (!activeOptions?.canUseTool)
        throw new Error("permission_callback_missing");
      const options = activeOptions;
      const response = await options.canUseTool!(
        "Read",
        { file_path: "/workspace/a" },
        {
          requestId: "retained-permission",
          toolUseID: "retained-tool",
          signal: new AbortController().signal,
        },
      );
      if (detached) return undefined;
      await options.onPermissionResponseDelivered?.({
        requestId: "retained-permission",
        toolUseID: "retained-tool",
      });
      return response;
    },
  };
}

describe("Claude retained turn lookup", () => {
  const nativeMessage = (
    type: "user" | "assistant",
    index: number,
    text: string,
  ): SessionMessage => ({
    type,
    uuid: `72000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    parent_agent_id: null,
    message: {
      role: type,
      content: type === "user" ? text : [{ type: "text", text }],
      ...(type === "assistant"
        ? { usage: { input_tokens: 0, output_tokens: 0 } }
        : {}),
    },
  });
  const initialMessages = Array.from({ length: 12 }, (_, index) => [
    nativeMessage("user", index * 2 + 1, `prompt ${index}`),
    nativeMessage("assistant", index * 2 + 2, `answer ${index}`),
  ]).flat();

  it("locates a deep retained turn without rereading provider history", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), {
      initialMessages,
      resumeSession: true,
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const all = await handle.history({ limit: 100 });
    const target = all.orderedBackendTurnIds[0]!;
    const candidates: string[] = [];

    const located = await handle.locateTurn({
      maximumTurnCandidates: 12,
      matchesBackendTurnId: (candidate) => {
        candidates.push(candidate);
        return candidate === target;
      },
    });

    expect(candidates).toHaveLength(12);
    expect(located).toMatchObject({
      status: "found",
      page: { orderedBackendTurnIds: [target] },
    });
    if (located.status !== "found") throw new Error("expected located turn");
    expect(located.page.previousCursor).toBeUndefined();
    expect(JSON.stringify(located.page.itemsById)).toContain("answer 0");
    expect(provider.sdk.getSessionMessages).not.toHaveBeenCalled();
    await handle.close();
  });

  it("applies a durable terminal receipt to the located singleton", async () => {
    const provider = fixture();
    const settings = repository();
    const { handle } = createHandle(provider, vi.fn(), {
      settings,
      initialMessages: [nativeMessage("user", 101, "unfinished")],
      resumeSession: true,
    });
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const target = established.snapshot.orderedBackendTurnIds[0]!;
    settings.writeTerminalReceipt(
      { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
      BINDING.applicationThreadId,
      {
        backendTurnId: target,
        status: "interrupted",
        providerTerminalReason: "cancelled",
        terminalAt: 2_000,
        now: 2_000,
      },
    );

    await expect(
      handle.locateTurn({
        maximumTurnCandidates: 1,
        matchesBackendTurnId: (candidate) => candidate === target,
      }),
    ).resolves.toMatchObject({
      status: "found",
      page: {
        turnsById: {
          [target]: { status: "interrupted", endedBy: "interrupted" },
        },
      },
    });
    await handle.close();
  });

  it("honors cancellation and closed-handle lifecycle fences", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), {
      initialMessages,
      resumeSession: true,
    });
    const rawEvents: BackendConversationEvent[] = [];
    handle.subscribe((event) => rawEvents.push(event));
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const controller = new AbortController();
    controller.abort(new Error("cancel lookup"));
    await expect(
      handle.locateTurn({
        maximumTurnCandidates: 1,
        matchesBackendTurnId: () => false,
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancel lookup");
    await handle.close();
    expect(rawEvents).not.toContainEqual({
      type: "resnapshot_required",
      reason: "provider_handle_closed",
    });
    await expect(
      handle.locateTurn({
        maximumTurnCandidates: 1,
        matchesBackendTurnId: () => false,
      }),
    ).rejects.toMatchObject({ backendCode: "claude_handle_closed" });
  });
});

function persistEffectiveEvidence(settings: ClaudeThreadRepository) {
  const scope = {
    tenantId: BINDING.tenantId,
    principalId: BINDING.ownerPrincipalId,
  };
  let now = 10;
  return {
    onModelEvidence: (evidence: ClaudeModelEvidence) => {
      const current = settings.get(scope, BINDING.applicationThreadId);
      settings.confirmEffectiveModel(scope, BINDING.applicationThreadId, {
        expectedRevision: current.revision,
        model: evidence.model,
        queryGeneration: evidence.generation,
        now: now++,
      });
    },
    onEffortEvidence: (evidence: ClaudeEffortEvidence) => {
      const current = settings.get(scope, BINDING.applicationThreadId);
      settings.confirmEffectiveEffort(scope, BINDING.applicationThreadId, {
        expectedRevision: current.revision,
        effort: evidence.effort,
        queryGeneration: evidence.generation,
        now: now++,
      });
    },
    onPermissionModeEvidence: (evidence: ClaudePermissionModeEvidence) => {
      const current = settings.get(scope, BINDING.applicationThreadId);
      const recognized = isClaudePermissionMode(evidence.mode);
      settings.confirmEffectivePermissionMode(
        scope,
        BINDING.applicationThreadId,
        {
          expectedRevision: current.revision,
          permissionMode: recognized ? evidence.mode : null,
          classification: recognized ? "recognized" : "external_custom",
          queryGeneration: evidence.generation,
          now: now++,
        },
      );
    },
  };
}

describe("ClaudeConversationHandle", () => {
  it("publishes transient Claude operational notices without duplicating them", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const notices: unknown[] = [];
    handle.subscribe((event) => {
      if (event.type === "notice") notices.push(event.notice);
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const message = {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning" },
      uuid: "abababab-abab-4bab-8bab-abababababab",
      session_id: SESSION_ID,
    } as unknown as SDKMessage;

    provider.messages.push(message);
    provider.messages.push(message);

    await vi.waitFor(() => {
      expect(notices).toEqual([
        expect.objectContaining({
          id: "claude-notice:abababab-abab-4bab-8bab-abababababab",
          tone: "warning",
          message: {
            text: "Claude usage is approaching its current limit.",
          },
        }),
      ]);
    });
    await handle.close();
  });

  it("applies desired settings and accepts a submit only after its exact UUID is observed", async () => {
    const provider = fixture();
    const modelEvidence = vi.fn();
    const effortEvidence = vi.fn();
    const { handle, release } = createHandle(provider, vi.fn(), {
      onModelEvidence: modelEvidence,
      onEffortEvidence: effortEvidence,
    });
    const controller = new AbortController();
    const established = await handle.establishProjection({
      signal: controller.signal,
    });
    const events: SDKMessage[] = [];
    const projected: unknown[] = [];
    established.subscribeFromNext((event) => projected.push(event));

    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-a",
      source: { kind: "user" },
      reconciliationToken: "reconcile-a",
      text: COMMON_TASK_PROMPT,
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    expect(prompt.value).toMatchObject({ uuid: OPERATION_ID });
    const nativePrompt = (prompt.value as SDKUserMessage).message.content;
    expect(typeof nativePrompt).toBe("string");
    expect(nativePrompt).toBe(COMMON_TASK_PROMPT);
    provider.messages.push(prompt.value as SDKMessage);
    events.push(prompt.value as SDKMessage);

    await expect(submitted).resolves.toEqual({
      accepted: true,
      reconciliationToken: "reconcile-a",
      completionCorrelation: OPERATION_ID,
    });
    await expect(
      handle.submit({
        applicationOperationId: OPERATION_ID,
        mutationId: "mutation-a",
        source: { kind: "user" },
        reconciliationToken: "reconcile-a",
        text: renderTaskContextsForModel(
          [{ ...TASK_CONTEXT, revision: 4 }],
          "Explain this",
        ),
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({
      backendCode: "claude_submission_replay_mismatch",
    });
    // Initialization confirmed the model and mode, and attach applied the
    // effort. A send with unchanged settings makes no control round trips.
    expect(provider.controls.setModel).not.toHaveBeenCalled();
    expect(provider.controls.applyFlagSettings).toHaveBeenCalledOnce();
    expect(provider.controls.applyFlagSettings).toHaveBeenCalledWith({
      effortLevel: "low",
    });
    expect(provider.controls.setPermissionMode).not.toHaveBeenCalled();
    expect(modelEvidence).toHaveBeenCalledTimes(1);
    expect(modelEvidence).toHaveBeenCalledWith({
      generation: 1,
      model: "claude-sonnet-5",
      source: "init",
    });
    expect(effortEvidence).toHaveBeenCalledWith({
      generation: 1,
      effort: "low",
      source: "setter",
    });
    expect(projected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: expect.objectContaining({ type: "turn_started" }),
        }),
        expect.objectContaining({
          event: expect.objectContaining({
            type: "run_state_changed",
            state: "running",
          }),
        }),
      ]),
    );

    const streamUuid = "33333333-3333-4333-8333-333333333333";
    provider.messages.push({
      type: "stream_event",
      uuid: streamUuid,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: {
          id: "msg-a",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 0 },
        },
      },
    } as unknown as SDKMessage);
    provider.messages.push({
      type: "stream_event",
      uuid: streamUuid,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    } as unknown as SDKMessage);
    provider.messages.push({
      type: "stream_event",
      uuid: streamUuid,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Do" },
      },
    } as unknown as SDKMessage);
    await vi.waitFor(() => {
      expect(projected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: expect.objectContaining({
              type: "item_updated",
              item: expect.objectContaining({
                semanticKind: "assistant_message",
                status: "streaming",
                markdown: { text: "Do" },
              }),
            }),
          }),
        ]),
      );
    });

    provider.messages.push({
      type: "assistant",
      uuid: "34333333-3333-4333-8333-333333333333",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      timestamp: "2026-08-16T20:15:30.000Z",
      message: {
        id: "msg-a",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: "Do" }],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    } as unknown as SDKMessage);
    await vi.waitFor(async () => {
      const history = await handle.history({ limit: 10 });
      expect(history.turnsById[history.orderedBackendTurnIds[0]!]?.status).toBe(
        "in_progress",
      );
      const projectionEvents = projected as Array<{
        event: { type: string; item?: Record<string, any> };
      }>;
      const started = projectionEvents.find(
        ({ event }) =>
          event.type === "item_started" &&
          event.item?.semanticKind === "assistant_message",
      );
      const completed = projectionEvents.find(
        ({ event }) =>
          event.type === "item_completed" &&
          event.item?.semanticKind === "assistant_message" &&
          (event.item.markdown as { text?: string } | undefined)?.text === "Do",
      );
      expect(completed?.event.item?.backendItemId).toBe(
        started?.event.item?.backendItemId,
      );
    });
    provider.messages.push({
      type: "result",
      subtype: "success",
      duration_ms: 10,
      duration_api_ms: 8,
      is_error: false,
      num_turns: 1,
      result: "Do",
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: {},
      modelUsage: {
        "claude-sonnet-5": {
          inputTokens: 3,
          outputTokens: 2,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          webSearchRequests: 0,
          costUSD: 0,
          contextWindow: 200_000,
          maxOutputTokens: 32_000,
        },
      },
      permission_denials: [],
      user_message_uuid: OPERATION_ID,
      uuid: "35333333-3333-4333-8333-333333333333",
      session_id: SESSION_ID,
    } as unknown as SDKMessage);
    provider.messages.push({
      type: "system",
      subtype: "session_state_changed",
      state: "idle",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
    });
    await vi.waitFor(async () => {
      expect(projected).toEqual(expect.arrayContaining([expect.objectContaining({event: expect.objectContaining({type: "turn_completed"})})]));
      expect(await handle.usage()).not.toHaveProperty("tokens");
    });
    const history = await handle.history({ limit: 10 });
    expect(history.orderedBackendTurnIds).toHaveLength(1);
    expect(history.turnsById[history.orderedBackendTurnIds[0]!]).toMatchObject({
      status: "completed",
      endedBy: "agent_settled",
    });
    expect(
      Object.values(history.itemsById).filter(
        ({ semanticKind }) => semanticKind === "assistant_message",
      ),
    ).toEqual([
      expect.objectContaining({
        semanticKind: "assistant_message",
        markdown: { text: "Do" },
        responsePhase: "final",
      }),
    ]);
    const completionEvents = projected as Array<{ event: BackendConversationEvent }>;
    const classifiedIndex = completionEvents.findIndex(({ event }) =>
      (event.type === "item_updated" || event.type === "item_completed") &&
      event.item.semanticKind === "assistant_message" && event.item.responsePhase === "final");
    const terminalIndex = completionEvents.findIndex(({ event }) => event.type === "turn_completed");
    expect(classifiedIndex).toBeGreaterThanOrEqual(0);
    expect(terminalIndex).toBeGreaterThan(classifiedIndex);
    expect(JSON.stringify(history.itemsById)).toContain(
      "Sedes Tasks selected for this message:",
    );

    await handle.close();
    expect(release).toHaveBeenCalledOnce();
  });

  it("streams only visible Claude updates as assistant messages with stable identity across tool use and reopen", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const id = "msg-check";
    const frame = (event: unknown) => provider.messages.push({
      type: "stream_event", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      thinking_display: "updates", event,
    } as unknown as SDKMessage);
    const row = (block: unknown, update = false) => ({
      type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      ...(update ? { thinking_display: "updates" } : {}),
      message: { id, role: "assistant", content: [block], stop_reason: null },
    });
    const thinking = (thinking: string) => ({ type: "thinking", thinking, signature: "opaque" });
    const note = " Checking **files**.\n\n";
    const input = { type: "user", uuid: OPERATION_ID, session_id: SESSION_ID, parent_tool_use_id: null,
      message: { role: "user", content: "Inspect the files" } };
    const empty = row(thinking(""), true);
    const update = row(thinking(note), true);
    const tool = row({ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "/workspace/file" } });
    try {
      provider.messages.push(input as SDKMessage);
      provider.messages.push(nativeFrames.start(id));
      const start = (index: number) => frame({ type: "content_block_start", index, content_block: thinking("") });
      start(0);
      frame({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "opaque" } });
      provider.messages.push(empty as unknown as SDKMessage);
      frame({ type: "content_block_stop", index: 0 });
      start(1);
      for (const text of [" ", "Checking", " **files**.\n\n"]) {
        frame({ type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: text } });
      }
      const updates = () => events.flatMap(event => "item" in event && event.item.semanticKind === "assistant_message" ? [event] : []);
      await vi.waitFor(() => expect(updates().at(-1)).toMatchObject({ type: "item_updated", item: { markdown: { text: note } } }));
      expect(updates()[0]).toMatchObject({ type: "item_started", item: { status: "streaming", sourceOrder: 2, markdown: { text: " Checking" } } });
      const itemId = updates()[0]!.item.backendItemId;
      provider.messages.push(update as unknown as SDKMessage);
      frame({ type: "content_block_stop", index: 1 });
      provider.messages.push(tool as unknown as SDKMessage);
      frame({ type: "message_stop" });
      await vi.waitFor(() => expect(updates().at(-1)).toMatchObject({
        liveProgress: true, item: { responsePhase: "provisional", status: "completed", markdown: { text: note } },
      }));
      expect(new Set(updates().map(event => event.item.backendItemId))).toEqual(new Set([itemId]));
      expect(updates().filter(event => event.type === "item_completed")).toHaveLength(1);
      expect(events.some(event => "item" in event && event.item.semanticKind === "reasoning")).toBe(false);
      const reopened = projectClaudeHistory([input, empty, update, tool].map(({ uuid, type, message }) => ({
        uuid, type, session_id: SESSION_ID, parent_tool_use_id: null, parent_agent_id: null,
        message: type === "assistant" ? { ...message, stop_reason: "tool_use" } : message,
        ...(uuid === empty.uuid || uuid === update.uuid ? { thinkingDisplay: "updates" } : {}),
      })));
      expect(reopened.snapshot.itemsById[itemId]).toEqual(updates().at(-1)!.item);
      expect((await handle.history({ limit: 10 })).itemsById).toEqual(reopened.snapshot.itemsById);
    } finally { await handle.close(); }
  });

  it("qualifies late tool-use group reclassification as live progress without terminal or history backfill", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    try {
      provider.messages.push({ type: "user", message: { role: "user", content: "Inspect the files" },
        parent_tool_use_id: null, uuid: OPERATION_ID, session_id: SESSION_ID, origin: { kind: "human" },
      } as SDKMessage);
      const text = (id: string, value: string) => ({
        type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
        message: { id, type: "message", role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: value }],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
      }) as SDKMessage;
      const early = text("earlier-unclassified", "First thought");
      provider.messages.push(early);
      const inspection = text("tool-group", "Inspecting now");
      provider.messages.push(inspection);
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "item_completed",
        item: expect.objectContaining({ markdown: { text: "Inspecting now" } }) })));
      const initialItem = events.find(event => event.type === "item_completed" && event.item.semanticKind === "assistant_message" && event.item.markdown.text === "Inspecting now");
      const progress = () => events.filter(event => "liveProgress" in event && event.liveProgress);
      expect(progress()).toEqual([]);
      const tool = { type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
        message: { id: "tool-group", type: "message", role: "assistant", model: "claude-sonnet-5",
          content: [{ type: "tool_use", id: "read-file", name: "Read", input: { file_path: "/workspace/README.md" } }],
          stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
      } as SDKMessage;
      provider.messages.push(tool);
      await vi.waitFor(() => expect(progress()).toHaveLength(1));
      expect(progress()[0]).toMatchObject({ type: "item_updated", item: { backendItemId: initialItem && "item" in initialItem ? initialItem.item.backendItemId : "missing",
        responsePhase: "provisional", markdown: { text: "Inspecting now" } } });
      provider.messages.push(tool);
      provider.messages.push({ type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "read-file", content: "Read complete", is_error: false }] },
        origin: { kind: "human" },
      } as SDKMessage);
      provider.messages.push(nativeFrames.text("final-group", "Finished"));
      provider.messages.push(nativeFrames.result([OPERATION_ID]));
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "turn_completed" })));
      expect(progress()).toHaveLength(1);
      const history = await handle.history({ limit: 10 });
      expect(JSON.stringify(history)).not.toContain("liveProgress");
      expect(Object.values(history.itemsById)).toContainEqual(expect.objectContaining({ markdown: { text: "First thought" }, responsePhase: "provisional" }));
    } finally { await handle.close(); }
  });

  it("announces superseded tool-use progress once and a replacement only on its own later tool-use evidence", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    try {
      provider.messages.push({ type: "user", message: { role: "user", content: "Inspect the files" },
        parent_tool_use_id: null, uuid: OPERATION_ID, session_id: SESSION_ID, origin: { kind: "human" },
      } as SDKMessage);
      const row = (id: string, content: unknown[], stopReason: "tool_use" | null, supersedes?: string[]) => ({
        type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null, ...(supersedes ? { supersedes } : {}),
        message: { id, type: "message", role: "assistant", model: "claude-sonnet-5", content,
          stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
      }) as SDKMessage & { uuid: string };
      const read = (id: string) => [{ type: "tool_use", id, name: "Read", input: { file_path: "/workspace/README.md" } }];
      const progress = () => events.flatMap(event =>
        (event.type === "item_completed" || event.type === "item_updated") && event.liveProgress ? [event] : []);
      const refusedText = row("refused-group", [{ type: "text", text: "Inspecting now" }], null);
      const refusedTool = row("refused-group", read("refused-read"), "tool_use");
      const refusedResult = { type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "refused-read", content: "Read complete", is_error: false }] },
        origin: { kind: "human" },
      } as SDKMessage & { uuid: string };
      for (const message of [refusedText, refusedTool, refusedResult]) provider.messages.push(message);
      await vi.waitFor(() => expect(progress()).toHaveLength(1));
      const supersededItemId = progress()[0]!.item.backendItemId;
      expect(progress()[0]).toMatchObject({ type: "item_updated", item: { responsePhase: "provisional", markdown: { text: "Inspecting now" } } });

      // A refusal fallback replaces the whole leg with a new native message,
      // hence a new item identity. Its own frame follows the resnapshot boundary.
      provider.messages.push(row("fallback-group", [{ type: "text", text: "Inspecting now" }], null,
        [refusedText.uuid, refusedTool.uuid, refusedResult.uuid]));
      const replacement = () => events.flatMap((event, index) => event.type === "item_completed" &&
        event.item.semanticKind === "assistant_message" && event.item.backendItemId !== supersededItemId
        ? [{ index, backendItemId: event.item.backendItemId }] : [])[0];
      await vi.waitFor(() => expect(replacement()).toBeDefined());
      const boundary = events.findIndex(event => event.type === "resnapshot_required" && event.reason === "contradictory_state");
      expect(boundary).toBeGreaterThan(events.indexOf(progress()[0]!));
      expect(boundary).toBeLessThan(replacement()!.index);
      expect(progress()).toHaveLength(1);
      expect((await handle.history({ limit: 10 })).itemsById[supersededItemId]).toBeUndefined();

      // Only the replacement's own later tool-use evidence qualifies it.
      provider.messages.push(row("fallback-group", read("fallback-read"), "tool_use"));
      await vi.waitFor(() => expect(progress()).toHaveLength(2));
      expect(progress()[1]).toMatchObject({ type: "item_updated", item: {
        backendItemId: replacement()!.backendItemId, responsePhase: "provisional", markdown: { text: "Inspecting now" },
      } });
      expect(progress().map(event => event.item.backendItemId)).toEqual([supersededItemId, replacement()!.backendItemId]);
    } finally { await handle.close(); }
  });

  it.each(["text", "blank update"])("fails closed when accumulated live %s exceeds the complete message limit", async (kind) => {
    const provider = fixture();
    const onError = vi.fn();
    const { handle, release } = createHandle(provider, vi.fn(), { onError });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    provider.messages.push({
      type: "user", message: { role: "user", content: "prompt" },
      parent_tool_use_id: null, uuid: OPERATION_ID, session_id: SESSION_ID,
      origin: { kind: "human" },
    } as SDKMessage);
    const pushStream = (event: unknown) => provider.messages.push({
      type: "stream_event", uuid: crypto.randomUUID(), session_id: SESSION_ID,
      ...(kind === "blank update" ? { thinking_display: "updates" } : {}),
      parent_tool_use_id: null, event,
    } as SDKMessage);
    pushStream({ type: "message_start", message: { id: "oversized-assistant" } });
    if (kind === "blank update") {
      pushStream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
      pushStream({ type: "content_block_delta", index: 0, delta: {
        type: "thinking_delta", thinking: " ".repeat(MAXIMUM_MESSAGE_ITEM_BYTES),
      } });
    } else {
      pushStream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "safe prefix" } });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
        type: "item_started", item: expect.objectContaining({ markdown: { text: "safe prefix" } }),
      })));
      pushStream({ type: "content_block_delta", index: 0, delta: {
        type: "text_delta", text: "x".repeat(MAXIMUM_MESSAGE_ITEM_BYTES),
      } });
    }
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      code: "claude_message_payload_too_large",
    })));
    expect(events).toContainEqual({ type: "resnapshot_required", reason: "provider_handle_closed" });
    expect(events.some((event) =>
      (event.type === "item_updated" || event.type === "item_completed") &&
      event.item.semanticKind === "assistant_message",
    )).toBe(false);
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    await handle.close();
  });

  it("preserves long ordinary text through live deltas, terminal replacement, history and reattachment", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const prompt = "User 😀漢字\n".repeat(10_000);
    const prefix = "Starting text\n".repeat(2_000);
    const delta = "Assistant 😀漢字 e\u0301\n".repeat(40_000);
    const streamed = prefix + delta;
    const finalText = streamed + "\nExact final suffix.";
    expect(prefix.length).toBeGreaterThan(16_384);
    expect(streamed.length).toBeGreaterThan(65_536);
    expect(Buffer.byteLength(streamed)).toBeGreaterThan(512 * 1024);
    const nativeUser = {
      type: "user",
      message: { role: "user", content: prompt },
      parent_tool_use_id: null,
      uuid: OPERATION_ID,
      session_id: SESSION_ID,
      origin: { kind: "human" },
    } as SDKMessage;
    provider.messages.push(nativeUser);
    const pushStream = (event: unknown) => provider.messages.push({
      type: "stream_event",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      event,
    } as SDKMessage);
    pushStream({ type: "message_start", message: { id: "long-assistant" } });
    pushStream({ type: "content_block_start", index: 0, content_block: { type: "text", text: prefix } });
    pushStream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta } });
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "item_started", item: expect.objectContaining({ markdown: { text: prefix } }) }),
      expect.objectContaining({ type: "item_updated", item: expect.objectContaining({ markdown: { text: streamed } }) }),
    ])));
    const started = events.find((event) => event.type === "item_started" && event.item.semanticKind === "assistant_message");
    if (started?.type !== "item_started") throw new Error("missing live item");
    const liveItemId = started.item.backendItemId;
    const nativeAssistant = {
      type: "assistant",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      message: {
        id: "long-assistant",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: finalText }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    } as SDKMessage;
    provider.messages.push(nativeAssistant);
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "item_completed",
        item: expect.objectContaining({ backendItemId: liveItemId, markdown: { text: finalText } }),
      }),
    ])));
    const history = await handle.history({ limit: 10 });
    expect(history.itemsById[liveItemId]).toMatchObject({ markdown: { text: finalText } });
    expect(Object.values(history.itemsById).find((item) => item.semanticKind === "user_message")).toMatchObject({
      content: [{ kind: "text", text: { text: prompt } }],
    });
    await handle.close();
    const replacement = createHandle(fixture(), vi.fn(), {
      initialMessages: [nativeUser, nativeAssistant].map((message) => ({
        ...message,
        parent_agent_id: null,
      })) as SessionMessage[],
    }).handle;
    const reattached = await replacement.establishProjection({ signal: new AbortController().signal });
    expect(reattached.snapshot.itemsById[liveItemId]).toMatchObject({ markdown: { text: finalText } });
    expect(Object.values(reattached.snapshot.itemsById).find((item) => item.semanticKind === "user_message")).toMatchObject({
      content: [{ kind: "text", text: { text: prompt } }],
    });
    await replacement.close();
  });

  it("orders each later streamed assistant segment after durable items in the active turn", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: Array<{
      event: {
        type: string;
        state?: string;
        item?: {
          backendItemId: string;
          semanticKind: string;
          sourceOrder: number;
          markdown?: { text: string };
        };
      };
    }> = [];
    established.subscribeFromNext((event) => events.push(event as never));
    provider.messages.push({
      type: "user",
      message: { role: "user", content: "Inspect and continue." },
      parent_tool_use_id: null,
      uuid: OPERATION_ID,
      session_id: SESSION_ID,
      origin: { kind: "human" },
    });

    const pushPartial = (
      messageId: string,
      blocks: readonly {
        readonly type: "text" | "thinking";
        readonly text: string;
      }[],
    ) => {
      const streamUuid = crypto.randomUUID();
      provider.messages.push({
        type: "stream_event",
        uuid: streamUuid,
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
      } as unknown as SDKMessage);
      for (const [index, block] of blocks.entries()) {
        provider.messages.push({
          type: "stream_event",
          uuid: streamUuid,
          session_id: SESSION_ID,
          parent_tool_use_id: null,
          event: {
            type: "content_block_start",
            index,
            content_block:
              block.type === "text"
                ? { type: "text", text: "" }
                : { type: "thinking", thinking: "", signature: "" },
          },
        } as unknown as SDKMessage);
        provider.messages.push({
          type: "stream_event",
          uuid: streamUuid,
          session_id: SESSION_ID,
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index,
            delta:
              block.type === "text"
                ? { type: "text_delta", text: block.text }
                : { type: "thinking_delta", thinking: block.text },
          },
        } as unknown as SDKMessage);
      }
      provider.messages.push({
        type: "stream_event",
        uuid: streamUuid,
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        event: { type: "message_stop" },
      } as unknown as SDKMessage);
    };
    const pushDurable = (messageId: string, content: readonly unknown[]) => {
      provider.messages.push({
        type: "assistant",
        uuid: crypto.randomUUID(),
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        timestamp: "2026-08-23T23:00:00.000Z",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5",
          content,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      } as unknown as SDKMessage);
    };

    pushPartial("msg-first", [
      { type: "thinking", text: "Consider the file." },
      { type: "text", text: "First segment" },
    ]);
    pushDurable("msg-first", [
      {
        type: "thinking",
        thinking: "Consider the file.",
        signature: "signature",
      },
      { type: "text", text: "First segment" },
      {
        type: "tool_use",
        id: "tool-1",
        name: "Read",
        input: { file_path: "/workspace/example.ts" },
      },
    ]);
    await vi.waitFor(async () => {
      expect(JSON.stringify(await handle.history({ limit: 10 }))).toContain(
        "First segment",
      );
    });
    provider.messages.push({
      type: "system",
      subtype: "session_state_changed",
      state: "idle",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
    });
    await vi.waitFor(() => {
      expect(
        events.filter(({ event }) => event.type === "run_state_changed").at(-1)
          ?.event.state,
      ).toBe("running");
    });
    provider.messages.push({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool-1",
            content: "export const example = true;",
            is_error: false,
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
      origin: { kind: "human" },
    } as unknown as SDKMessage);

    pushPartial("msg-second", [{ type: "text", text: "Second segment" }]);
    await vi.waitFor(() => {
      expect(
        events.some(
          ({ event }) =>
            event.type === "item_updated" &&
            event.item?.markdown?.text === "Second segment",
        ),
      ).toBe(true);
    });
    const first = events.find(
      ({ event }) =>
        event.type === "item_completed" &&
        event.item?.markdown?.text === "First segment",
    )!.event.item!;
    const secondStreaming = [...events]
      .reverse()
      .find(
        ({ event }) =>
          event.type === "item_updated" &&
          event.item?.markdown?.text === "Second segment",
      )!.event.item!;
    expect(secondStreaming.sourceOrder).toBeGreaterThan(first.sourceOrder);
    const tool = [...events]
      .reverse()
      .find(
        ({ event }) =>
          event.type === "item_completed" &&
          event.item?.semanticKind === "file_read",
      )!.event.item!;
    expect(secondStreaming.sourceOrder).toBeGreaterThan(tool.sourceOrder);

    pushDurable("msg-second", [{ type: "text", text: "Second segment" }]);
    await vi.waitFor(() => {
      const secondCompleted = events.find(
        ({ event }) =>
          event.type === "item_completed" &&
          event.item?.markdown?.text === "Second segment",
      )?.event.item;
      expect(secondCompleted).toMatchObject({
        backendItemId: secondStreaming.backendItemId,
        sourceOrder: secondStreaming.sourceOrder,
      });
    });
    await handle.close();
  });

  it("delivers one selected skill with authenticated file, native image, and context", async () => {
    const provider = fixture({ safeSkill: true });
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      composerAttachments: { fileStaging: true, nativeImage: true },
    });

    const bytes = Buffer.alloc(24);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    bytes.writeUInt32BE(1, 16);
    bytes.writeUInt32BE(1, 20);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const imageAttachment = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      kind: "image" as const,
      fileName: "diagram.png",
      mediaType: "image/png" as const,
      byteSize: bytes.byteLength,
      sha256,
      agentPath: "/workspace/.sedes-attachments/diagram.png",
    };
    const fileAttachment = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      kind: "file" as const,
      fileName: "notes.txt",
      mediaType: "application/octet-stream" as const,
      byteSize: 12,
      sha256: createHash("sha256").update("file contents").digest("hex"),
      agentPath: "/workspace/.sedes-attachments/notes.txt",
    };
    const contextExcerpt = {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      excerpt: "Keep the image comparison exact.",
      note: "Review this constraint.",
      source: {
        kind: "conversation_message" as const,
        itemId: "message-item-1",
        itemRevision: 2,
      },
      locator: {
        kind: "text_quote" as const,
        prefix: "Before. ",
        suffix: " After.",
      },
    };
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-image",
      source: { kind: "user" },
      reconciliationToken: "reconcile-image",
      text: "Inspect the diagram.",
      selectedSkillId: claudeSkillId("review"),
      contextExcerpts: [contextExcerpt],
      taskContexts: [],
      attachments: [fileAttachment, imageAttachment],
      attachmentBytes: { read: vi.fn(async () => bytes) },
      attachmentEvidence: {
        resolve: () => [
          {
            id: fileAttachment.id,
            kind: fileAttachment.kind,
            fileName: fileAttachment.fileName,
            mediaType: fileAttachment.mediaType,
            byteSize: fileAttachment.byteSize,
            sha256: fileAttachment.sha256,
          },
          {
            id: imageAttachment.id,
            kind: imageAttachment.kind,
            fileName: imageAttachment.fileName,
            mediaType: imageAttachment.mediaType,
            byteSize: imageAttachment.byteSize,
            sha256: imageAttachment.sha256,
          },
        ],
      },
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    const content = (prompt.value as SDKUserMessage).message.content;
    expect(content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("<sedes-staged-attachments"),
      },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: bytes.toString("base64"),
        },
      },
    ]);
    expect(JSON.stringify(content)).toContain("Inspect the diagram.");
    const providerText = (content as Array<{ text?: string }>)[0]?.text;
    expect(providerText).toMatch(/^\/review <sedes-staged-attachments/u);
    expect(providerText).toContain('<sedes-context-excerpts version="2">');
    expect(providerText).toContain("Keep the image comparison exact.");
    provider.messages.push(prompt.value as SDKMessage);
    await expect(submitted).resolves.toMatchObject({ accepted: true });
    const history = await handle.history({ limit: 10 });
    const userItem = Object.values(history.itemsById).find(
      (item) => item.semanticKind === "user_message",
    );
    expect(userItem).toMatchObject({
      semanticKind: "user_message",
      content: [
        { kind: "skill", name: { text: "review" } },
        { kind: "attachment", attachment: { id: fileAttachment.id } },
        { kind: "attachment", attachment: { id: imageAttachment.id } },
        { kind: "context_excerpt", excerpt: contextExcerpt },
        { kind: "text", text: { text: "Inspect the diagram." } },
      ],
    });
    expect(
      userItem?.semanticKind === "user_message" ? userItem.content : [],
    ).not.toContainEqual({ kind: "image", omitted: true });
    await handle.close();
  });

  it.each([
    // Delivered before Tasks moved from workspace to project scope.
    [
      "legacy workspace",
      '{"kind":"workspace","workspaceId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd"}',
    ],
    [
      "project",
      '{"kind":"project","projectId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"}',
    ],
  ] as const)(
    "re-projects a resumed authenticated %s-scope Task envelope without its scope",
    async (_label, scopeJson) => {
      const settings = repository();
      settings.freezeOperationSnapshot(
        { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
        {
          applicationThreadId: BINDING.applicationThreadId,
          applicationOperationId: OPERATION_ID,
          now: 5,
        },
      );
      const taskContexts = parseStoredTaskContexts(
        `[{"id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","scope":${scopeJson},"title":"Implement task context","details":"Carry the exact task identity to Claude.","pinned":false,"files":[],"completedAt":null,"revision":3,"createdAt":"2026-08-10T00:00:00.000Z","updatedAt":"2026-08-11T00:00:00.000Z"}]`,
      );
      const envelope = (operationId: string) =>
        claudeTaskContextEnvelope(
          {
            operationId,
            userMessageOrdinal: 0,
            taskContexts,
            prompt: "Continue the task.",
          },
          {
            installationKey: new Uint8Array(32).fill(7),
            tenantId: BINDING.tenantId,
            principalId: BINDING.ownerPrincipalId,
            backendInstanceId: BINDING.backendInstanceId,
          },
        );
      const user = (content: string): SessionMessage => ({
        type: "user",
        uuid: OPERATION_ID,
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { role: "user", content },
      });
      const assistant: SessionMessage = {
        type: "assistant",
        uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          id: "history",
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 5,
            output_tokens: 2,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      };
      const userContent = async (content: string) => {
        const { handle } = createHandle(fixture(), vi.fn(), {
          settings,
          initialMessages: [user(content), assistant],
          resumeSession: true,
        });
        try {
          await handle.establishProjection({
            signal: new AbortController().signal,
          });
          const history = await handle.history({ limit: 10 });
          const item = Object.values(history.itemsById).find(
            (candidate) => candidate.semanticKind === "user_message",
          );
          return item?.semanticKind === "user_message" ? item.content : [];
        } finally {
          await handle.close();
        }
      };

      const projected = await userContent(envelope(OPERATION_ID));
      expect(projected).toEqual([
        {
          kind: "task_context",
          task: {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            title: "Implement task context",
            details: "Carry the exact task identity to Claude.",
            completedAt: null,
            revision: 3,
          },
        },
        { kind: "text", text: { text: "Continue the task." } },
      ]);
      expect(JSON.stringify(projected)).not.toContain('"scope"');

      // Altered snapshot bytes fail closed and stay visible as prompt text.
      const tampered = envelope(OPERATION_ID).replace(
        '"revision":3',
        '"revision":4',
      );
      const visible = await userContent(tampered);
      expect(visible.some((part) => part.kind === "task_context")).toBe(false);
      expect(JSON.stringify(visible)).toContain("sedes-task-contexts");
    },
  );

  it("replays a stored workspace-scope Task snapshot as the same Claude submission", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    // The stored row of a snapshot delivered before Tasks had project scope.
    const storedTaskContextsJson =
      '[{"id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","scope":{"kind":"workspace","workspaceId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd"},"title":"Implement task context","details":"Carry the exact task identity to Claude.","pinned":false,"files":[],"completedAt":null,"revision":3,"createdAt":"2026-08-10T00:00:00.000Z","updatedAt":"2026-08-11T00:00:00.000Z"}]';
    const delivery = (
      taskContexts: ReturnType<typeof parseStoredTaskContexts>,
    ) =>
      backendDeliveryInput({
        applicationOperationId: OPERATION_ID,
        mutationId: "legacy-task-mutation",
        source: { kind: "user" },
        reconciliationToken: "legacy-task-reconcile",
        text: "Explain this",
        contextExcerpts: [],
        attachments: [],
        taskContexts,
      });

    const submitted = handle.submit(
      delivery(parseStoredTaskContexts(storedTaskContextsJson)),
    );
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    expect(String((prompt.value as SDKUserMessage).message.content)).toContain(
      `{"taskContexts":${storedTaskContextsJson}}`,
    );
    provider.messages.push(prompt.value as SDKMessage);
    const receipt = await submitted;
    expect(receipt).toMatchObject({ accepted: true });

    await expect(
      handle.submit(delivery(parseStoredTaskContexts(storedTaskContextsJson))),
    ).resolves.toEqual(receipt);
    const [stored] = parseStoredTaskContexts(storedTaskContextsJson);
    await expect(
      handle.submit(
        delivery([
          {
            ...stored!,
            scope: {
              kind: "project",
              projectId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            },
          },
        ]),
      ),
    ).rejects.toMatchObject({
      backendCode: "claude_submission_replay_mismatch",
    });
    await handle.close();
  });

  it("submits and projects a task after an authenticated native-fork boundary", async () => {
    const provider = fixture();
    const authentication = {
      installationKey: new Uint8Array(32).fill(7),
      tenantId: BINDING.tenantId,
      principalId: BINDING.ownerPrincipalId,
      backendInstanceId: BINDING.backendInstanceId,
    };
    const boundaryOperationId = "44444444-4444-4444-8444-444444444444";
    const boundary = {
      type: "user" as const,
      uuid: "55555555-5555-4555-8555-555555555555",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      parent_agent_id: null,
      message: {
        role: "user" as const,
        content: claudeForkContextBoundaryText(
          boundaryOperationId,
          USER_FORK_CONTEXT_BOUNDARY,
          authentication,
        ),
      },
    } satisfies SessionMessage;
    const { handle } = createHandle(provider, vi.fn(), {
      initialMessages: [boundary],
      resumeSession: true,
    });
    await handle.establishProjection({ signal: new AbortController().signal });

    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-after-fork",
      source: { kind: "user" },
      reconciliationToken: "reconcile-after-fork",
      text: renderTaskContextsForModel(
        [TASK_CONTEXT],
        "Continue from the fork.",
      ),
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    expect(String((prompt.value as SDKUserMessage).message.content)).toBe(
      renderTaskContextsForModel([TASK_CONTEXT], "Continue from the fork."),
    );
    provider.messages.push(prompt.value as SDKMessage);
    await expect(submitted).resolves.toMatchObject({ accepted: true });

    const history = await handle.history({ limit: 10 });
    expect(history.orderedBackendTurnIds).toHaveLength(1);
    expect(JSON.stringify(history.itemsById)).toContain(
      "Sedes Tasks selected for this message:",
    );
    expect(JSON.stringify(history.itemsById)).not.toContain(
      "sedes-task-contexts",
    );
    await handle.close();
  });

  it("keeps local history usable after an oversized older whole-turn page", async () => {
    const nativeMessage = (
      type: "user" | "assistant",
      index: number,
      text: string,
    ): SessionMessage => ({
      type,
      uuid: `70000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      parent_agent_id: null,
      message: {
        role: type,
        content: type === "user" ? text : [{ type: "text", text }],
        ...(type === "assistant"
          ? { usage: { input_tokens: 0, output_tokens: 0 } }
          : {}),
      },
    });
    const largeTurn = [
      nativeMessage("user", 1, "large older turn"),
      ...Array.from({ length: 1_100 }, (_, index) =>
        nativeMessage("assistant", index + 2, "x".repeat(65_536)),
      ),
    ];
    const recentTurns = Array.from({ length: 10 }, (_, index) => [
      nativeMessage("user", 10_000 + index * 2, `recent ${index}`),
      nativeMessage("assistant", 10_001 + index * 2, `answer ${index}`),
    ]).flat();
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), {
      initialMessages: [...largeTurn, ...recentTurns],
      resumeSession: true,
    });
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(established.history.previousCursor).toBeTypeOf("string");
    await expect(
      handle.history({
        cursor: established.history.previousCursor,
        limit: 1,
      }),
    ).rejects.toMatchObject({
      backendCode: "history_too_large",
      retryable: true,
    });
    await expect(handle.history({ limit: 10 })).resolves.toMatchObject({
      orderedBackendTurnIds: expect.any(Array),
    });
    expect(provider.sdk.getSessionMessages).not.toHaveBeenCalled();
    await handle.close();
  });

  it("keeps an issued local history boundary stable across live appends", async () => {
    const nativeMessage = (
      type: "user" | "assistant",
      index: number,
      text: string,
    ): SessionMessage =>
      ({
        type,
        uuid: `71000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: type,
          content: type === "user" ? text : [{ type: "text", text }],
          ...(type === "assistant"
            ? { usage: { input_tokens: 0, output_tokens: 0 } }
            : {}),
        },
      }) as SessionMessage;
    const initialMessages = Array.from({ length: 13 }, (_, index) => [
      nativeMessage("user", index * 2 + 1, `prompt ${index}`),
      nativeMessage("assistant", index * 2 + 2, `answer ${index}`),
    ]).flat();
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), {
      initialMessages,
      resumeSession: true,
    });
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const cursor = established.history.previousCursor;
    expect(cursor).toBeTypeOf("string");

    provider.messages.push(
      nativeMessage("user", 100, "appended prompt") as SDKMessage,
    );
    provider.messages.push(
      nativeMessage("assistant", 101, "appended answer") as SDKMessage,
    );
    await vi.waitFor(async () => {
      const latest = await handle.establishProjection({
        signal: new AbortController().signal,
      });
      expect(JSON.stringify(latest.snapshot)).toContain("appended answer");
    });

    const older = await handle.history({ cursor, limit: 3 });
    expect(older.orderedBackendTurnIds).toHaveLength(3);
    expect(JSON.stringify(older)).toContain("prompt 0");
    expect(JSON.stringify(older)).not.toContain("appended answer");
    await handle.close();
  });

  it("keeps the live handle healthy when the current turn exceeds the transfer window", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), {
      initialMessages: [],
      resumeSession: true,
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    provider.messages.push({
      type: "user",
      uuid: "70000000-0000-4000-8000-000000030001",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      parent_agent_id: null,
      message: { role: "user", content: "large live turn" },
    } as unknown as SDKMessage);
    provider.messages.push({
      type: "assistant",
      uuid: "70000000-0000-4000-8000-000000030002",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      parent_agent_id: null,
      message: {
        role: "assistant",
        content: Array.from({ length: 1_100 }, (_, index) => ({
          type: "text",
          text: `${index}:`.padEnd(65_536, "x"),
        })),
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    } as unknown as SDKMessage);

    let refreshed!: Awaited<ReturnType<typeof handle.establishProjection>>;
    await vi.waitFor(
      async () => {
        refreshed = await handle.establishProjection({
          signal: new AbortController().signal,
        });
        expect(JSON.stringify(refreshed.snapshot)).toContain(
          "oversized current turn",
        );
      },
      { timeout: 10_000 },
    );
    expect(JSON.stringify(refreshed.snapshot)).toContain(
      "oversized current turn",
    );
    expect(provider.controls.close).not.toHaveBeenCalled();
    await handle.close();
  });

  it("launches the durable mode, enables allowlisted bypass, and reports ordered permission evidence", async () => {
    const provider = fixture();
    const evidence = vi.fn();
    const generationLost = vi.fn();
    const { handle } = createHandle(provider, vi.fn(), {
      allowDangerouslySkipPermissions: true,
      onPermissionModeEvidence: evidence,
      onQueryGenerationLost: generationLost,
    });
    await handle.establishProjection({ signal: new AbortController().signal });

    expect(provider.options()).toMatchObject({
      permissionMode: "default",
      allowDangerouslySkipPermissions: true,
      canUseTool: expect.any(Function),
    });
    expect(evidence).toHaveBeenCalledWith({
      generation: 1,
      mode: "default",
      source: "init",
    });

    provider.messages.push({
      type: "system",
      subtype: "status",
      status: null,
      permissionMode: "acceptEdits",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
    });
    await vi.waitFor(() => {
      expect(evidence).toHaveBeenLastCalledWith({
        generation: 1,
        mode: "acceptEdits",
        source: "status",
      });
    });
    await handle.close();
    expect(generationLost).toHaveBeenCalledWith(1);
  });

  it.each([
    { mode: "acceptEdits", allowed: ["default", "acceptEdits"] },
    { mode: "dontAsk", allowed: ["default", "dontAsk"] },
    { mode: "auto", allowed: ["default", "auto"] },
    { mode: "bypassPermissions", allowed: ["default", "bypassPermissions"] },
    { mode: "bypassPermissions", allowed: ["bypassPermissions"] },
  ] as const)("preserves explicitly selected $mode when policy allows $allowed", async ({ mode, allowed }) => {
    const provider = fixture();
    const settings = repository();
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    settings.updateDesired(scope, BINDING.applicationThreadId, {
      expectedRevision: settings.get(scope, BINDING.applicationThreadId).revision,
      desired: { model: "claude-sonnet-5", effort: "low", permissionMode: mode }, now: 5,
    });
    const { handle } = createHandle(provider, vi.fn(), { settings, permissionPolicy: { allowedModes: allowed } });
    try {
      await handle.establishProjection({ signal: new AbortController().signal });
      expect(provider.options().permissionMode).toBe(mode);
    } finally { await handle.close(); }
  });

  it.each([
    { allowed: ["default"], expected: "default" },
    { allowed: ["auto", "acceptEdits", "dontAsk"], expected: "dontAsk" },
    { allowed: ["auto", "acceptEdits"], expected: "acceptEdits" },
    { allowed: ["auto"], expected: "auto" },
  ] as const)("launches with $expected when the durable permission mode is revoked", async ({ allowed, expected }) => {
    const provider = fixture();
    const settings = repository();
    settings.updateDesired(
      { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
      BINDING.applicationThreadId,
      {
        expectedRevision: settings.get(
          { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
          BINDING.applicationThreadId,
        ).revision,
        desired: {
          model: "claude-sonnet-5",
          effort: "low",
          permissionMode: "bypassPermissions",
        },
        now: 5,
      },
    );
    const { handle } = createHandle(provider, vi.fn(), {
      settings,
      permissionPolicy: { allowedModes: [...allowed] },
    });

    await handle.establishProjection({ signal: new AbortController().signal });

    expect(provider.options().permissionMode).toBe(expected);
    expect(settings.get({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId).permissionMode).toBe("bypassPermissions");
    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: false },
      deliveryModes: [],
      branching: {
        availability: "unavailable",
        reason: {
          text: "The selected Claude permission mode is no longer allowed.",
        },
      },
    });
    await handle.close();
  });

  it("attaches an unresolved imported thread without advertising delivery or branching", async () => {
    const provider = fixture();
    const settings = repository();
    settings.database
      .prepare(
        `
      UPDATE claude_thread_settings
      SET desired_permission_mode = NULL,
        effective_permission_mode = NULL,
        effective_permission_classification = NULL,
        effective_permission_state = 'unconfirmed',
        effective_permission_generation = NULL
    `,
      )
      .run();
    const { handle } = createHandle(provider, vi.fn(), { settings });
    await handle.establishProjection({ signal: new AbortController().signal });

    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      deliveryModes: [],
      branching: {
        availability: "unavailable",
        reason: {
          text: "Select a Claude permission mode before sending or branching.",
        },
      },
    });
    await expect(
      handle.submit({
        applicationOperationId: OPERATION_ID,
        mutationId: "mutation-unresolved",
        source: { kind: "user" },
        reconciliationToken: "reconcile-unresolved",
        text: "Do not send",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({
      backendCode: "claude_permission_mode_unresolved",
      crossedSubmissionBoundary: false,
    });
    await handle.close();
  });

  it("allows submit to reconfirm an unknown tuple while withholding branching", async () => {
    const provider = fixture();
    const settings = repository();
    const { handle } = createHandle(provider, vi.fn(), {
      settings,
      ...persistEffectiveEvidence(settings),
    });
    await handle.establishProjection({ signal: new AbortController().signal });
    settings.markEffectiveUnknown(
      { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
      BINDING.applicationThreadId,
      {
        expectedRevision: settings.get(
          { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
          BINDING.applicationThreadId,
        ).revision,
        now: 5,
      },
    );

    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      deliveryModes: ["submit"],
      branching: {
        availability: "unavailable",
        reason: {
          text: "Claude has not confirmed the complete execution settings for this session.",
        },
      },
    });
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-unconfirmed",
      source: { kind: "user" },
      reconciliationToken: "reconcile-unconfirmed",
      text: "Reconfirm and send",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);
    await expect(submitted).resolves.toMatchObject({ accepted: true });
    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      deliveryModes: ["submit", "steer"],
      branching: { availability: "available" },
    });
    await handle.close();
  });

  it("advertises submit and native branching only for the exact confirmed current-generation tuple", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });

    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      turnThroughput: "unsupported",
      liveSpeechStarts: { final: false, provisional: false },
      deliveryModes: ["submit", "steer"],
      branching: { availability: "available" },
    });
    await handle.close();
  });

  it("marks the failed effective axis unknown after an uncertain settings apply", async () => {
    const provider = fixture({ initPermissionMode: "acceptEdits" });
    const axisUnknown = vi.fn();
    provider.controls.setPermissionMode.mockRejectedValueOnce(
      new Error("control response lost"),
    );
    const { handle } = createHandle(provider, vi.fn(), {
      onEffectiveAxisUnknown: axisUnknown,
    });
    await handle.establishProjection({ signal: new AbortController().signal });

    await expect(
      handle.submit({
        applicationOperationId: OPERATION_ID,
        mutationId: "mutation-settings-failed",
        source: { kind: "user" },
        reconciliationToken: "reconcile-settings-failed",
        text: "Do not send",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toBeInstanceOf(BackendError);
    expect(axisUnknown).toHaveBeenCalledWith(1, "permission");
    await handle.close();
  });

  it("accepts the SDK's exact result user-message receipt when no user frame is echoed", async () => {
    const provider = fixture();
    const onError = vi.fn();
    const { handle } = createHandle(provider, vi.fn(), { onError });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-a",
      source: { kind: "user" },
      reconciliationToken: "reconcile-a",
      text: "Acknowledge from the result",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push({
      type: "result",
      subtype: "success",
      duration_ms: 10,
      duration_api_ms: 8,
      is_error: false,
      num_turns: 1,
      result: "done",
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      user_message_uuid: OPERATION_ID,
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
    } as unknown as SDKMessage);

    await expect(submitted).resolves.toMatchObject({
      accepted: true,
      completionCorrelation: OPERATION_ID,
    });
    expect(onError).not.toHaveBeenCalled();
    const history = await handle.history({ limit: 10 });
    const turnId = history.orderedBackendTurnIds.at(-1)!;
    expect(history.turnsById[turnId]).toMatchObject({
      status: "completed",
      endedBy: "agent_settled",
      completionCorrelations: [OPERATION_ID],
    });
    await handle.close();
  });

  it("does not accept or materialize a result correlated to another user message", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-a",
      source: { kind: "user" },
      reconciliationToken: "reconcile-a",
      text: "Do not accept another operation's result",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push({
      type: "result",
      subtype: "success",
      duration_ms: 10,
      duration_api_ms: 8,
      is_error: false,
      num_turns: 1,
      result: "unrelated",
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      user_message_uuid: "77777777-7777-4777-8777-777777777777",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
    } as unknown as SDKMessage);

    await vi.waitFor(async () => {
      expect(
        (await handle.history({ limit: 10 })).orderedBackendTurnIds,
      ).toEqual([]);
    });
    await handle.close();
    await expect(submitted).rejects.toMatchObject({
      crossedSubmissionBoundary: true,
    });
  });

  it.each(["success", "error_during_execution"] as const)(
    "preserves the foreground turn across background receipts before a legitimate zero-turn %s",
    async (subtype) => {
      const provider = fixture();
      const { handle, settings } = createHandle(provider);
      await handle.establishProjection({
        signal: new AbortController().signal,
      });
      const submitted = handle.submit({
        applicationOperationId: OPERATION_ID,
        mutationId: "background-receipts",
        source: { kind: "user" },
        reconciliationToken: "background-receipts",
        text: "Keep this foreground turn running",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      });
      const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
      provider.messages.push(prompt.value as SDKMessage);
      await submitted;
      const history = await handle.history({ limit: 10 });
      const turnId = history.orderedBackendTurnIds.at(-1)!;
      const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
      const result = (overrides: Record<string, unknown>): SDKMessage =>
        ({
          type: "result",
          subtype: "success",
          duration_ms: 0,
          duration_api_ms: 0,
          is_error: false,
          num_turns: 0,
          result: "",
          stop_reason: null,
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
          permission_denials: [],
          uuid: crypto.randomUUID(),
          session_id: SESSION_ID,
          ...overrides,
        }) as unknown as SDKMessage;
      provider.messages.push(
        result({ origin: { kind: "task-notification" }, result_index: 1 }),
      );
      for (const metadata of [
        { stop_reason: "end_turn" },
        { terminal_reason: "completed" },
        { stop_reason: "end_turn", terminal_reason: "completed" },
      ]) {
        provider.messages.push(
          result({ origin: { kind: "task-notification" }, ...metadata }),
        );
      }
      provider.messages.push(
        result({
          user_message_uuid: crypto.randomUUID(),
          num_turns: 1,
          result: "Another queued task",
        }),
      );
      // This later assistant frame provides a deterministic consumption barrier.
      provider.messages.push({
        type: "assistant",
        uuid: crypto.randomUUID(),
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        message: {
          id: "foreground-answer",
          role: "assistant",
          stop_reason: null,
          content: [{ type: "text", text: "Foreground still working" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      } as unknown as SDKMessage);
      await vi.waitFor(async () => {
        expect(JSON.stringify(await handle.history({ limit: 10 }))).toContain(
          "Foreground still working",
        );
      });
      expect(writeTerminal).not.toHaveBeenCalled();
      expect(
        (await handle.history({ limit: 10 })).turnsById[turnId]!.status,
      ).toBe("in_progress");
      provider.messages.push(
        result({
          subtype,
          is_error: subtype !== "success",
          errors: ["foreground failed"],
          user_message_uuid: OPERATION_ID,
          result_index: 3,
        }),
      );
      await vi.waitFor(() => expect(writeTerminal).toHaveBeenCalledOnce());
      expect(writeTerminal).toHaveBeenCalledWith(
        expect.anything(),
        BINDING.applicationThreadId,
        expect.objectContaining({
          backendTurnId: turnId,
          status: subtype === "success" ? "completed" : "failed",
        }),
      );
      await handle.close();
    },
  );

  it("does not accept a pending submit from unstamped output or a bare running state", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider);
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
    let settled = false;
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-a",
      source: { kind: "user" },
      reconciliationToken: "reconcile-a",
      text: "Wait for this input's own turn",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    }).finally(() => { settled = true; });
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "queued"));
    // Claude is finishing a turn it started itself before dequeuing the input.
    provider.messages.push(nativeFrames.start("msg-provider"));
    provider.messages.push(nativeFrames.text("msg-provider", "Background work finished."));
    await vi.waitFor(async () => expect(JSON.stringify(await projectionSnapshot(handle))).toContain("Background work finished."));
    expect(settled).toBe(false);
    expect((await projectionSnapshot(handle)).runState).toBe("running");
    expect(JSON.stringify(await projectionSnapshot(handle))).not.toContain(OPERATION_ID);
    provider.messages.push(nativeFrames.result([], { origin: { kind: "task-notification" } }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const providerTurnId = (await projectionSnapshot(handle)).orderedBackendTurnIds.at(-1)!;
    expect(writeTerminal).toHaveBeenCalledExactlyOnceWith(expect.anything(), BINDING.applicationThreadId,
      expect.objectContaining({ backendTurnId: providerTurnId, status: "completed" }));
    expect(settled).toBe(false);

    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "started"));
    await expect(submitted).resolves.toMatchObject({ accepted: true, completionCorrelation: OPERATION_ID });
    expect((await projectionSnapshot(handle)).runState).toBe("running");
    provider.messages.push(nativeFrames.start("msg-own", [OPERATION_ID]));
    provider.messages.push(nativeFrames.text("msg-own", "Answered on its own turn.", [OPERATION_ID]));
    provider.messages.push(nativeFrames.result([OPERATION_ID]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const history = await handle.history({ limit: 10 });
    const own = history.turnsById[history.orderedBackendTurnIds.at(-1)!]!;
    expect(own).toMatchObject({ status: "completed", completionCorrelations: [OPERATION_ID] });
    expect(own.orderedBackendItemIds.map(id => JSON.stringify(history.itemsById[id]))).not.toContainEqual(
      expect.stringContaining("Background work finished."));
    expect(writeTerminal).toHaveBeenCalledTimes(2);
    expect(own.backendTurnId).not.toBe(providerTurnId);
    expect(writeTerminal).toHaveBeenCalledWith(expect.anything(), BINDING.applicationThreadId,
      expect.objectContaining({ backendTurnId: own.backendTurnId, status: "completed" }));
    await handle.close();
  });

  it("interrupts only the exact active turn and rejects compaction while it is running", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    let activeTurnId: string | undefined;
    established.subscribeFromNext(({ event }) => {
      if (event.type === "turn_started")
        activeTurnId = event.turn.backendTurnId;
    });
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-a",
      source: { kind: "user" },
      reconciliationToken: "reconcile-a",
      text: "Keep working",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);
    await submitted;
    expect(activeTurnId).toBeTruthy();
    await handle.interrupt({
      applicationOperationId: "44444444-4444-4444-8444-444444444444",
      deadlineAt: Date.now() + 30_000,
    });
    expect(provider.controls.interrupt).toHaveBeenCalledOnce();
    await expect(
      handle.steer({
        applicationOperationId: "55555555-5555-4555-8555-555555555555",
        mutationId: "mutation-b",
        reconciliationToken: "reconcile-b",
        target: { kind: "turn", turnId: activeTurnId! },
        text: "change",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({ backendCode: "claude_steer_target_invalid" });
    await expect(
      handle.perform({
        applicationOperationId: "66666666-6666-4666-8666-666666666666",
        action: "compact",
      }),
    ).rejects.toMatchObject({ backendCode: "claude_compaction_requires_idle", crossedSubmissionBoundary: false });
    await handle.close();
  });

  it("applies a newly desired tuple before crossing the submission boundary", async () => {
    const provider = fixture();
    const settings = repository();
    const { handle } = createHandle(provider, vi.fn(), {
      settings,
      allowDangerouslySkipPermissions: true,
      ...persistEffectiveEvidence(settings),
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    settings.updateDesired(
      { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
      BINDING.applicationThreadId,
      {
        expectedRevision: settings.get(
          { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
          BINDING.applicationThreadId,
        ).revision,
        desired: {
          model: "claude-opus-5",
          effort: "high",
          permissionMode: "bypassPermissions",
        },
        now: 5,
      },
    );
    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      deliveryModes: ["submit"],
      branching: { availability: "unavailable" },
      effectiveSettings: {
        model: { id: "claude-sonnet-5" },
        thinkingLevel: "low",
      },
    });
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-a",
      source: { kind: "user" },
      reconciliationToken: "reconcile-a",
      text: "Do work",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);
    await expect(submitted).resolves.toMatchObject({ accepted: true });

    const afterApply = await handle.backendCapabilities();
    expect(afterApply).toMatchObject({
      deliveryModes: ["submit", "steer"],
      branching: { availability: "available" },
      effectiveSettings: {
        model: { id: "claude-opus-5" },
        thinkingLevel: "high",
      },
    });
    expect(provider.controls.setModel).toHaveBeenLastCalledWith(
      "claude-opus-5",
    );
    expect(provider.controls.setPermissionMode).toHaveBeenLastCalledWith(
      "bypassPermissions",
    );
    expect(provider.controls.applyFlagSettings).toHaveBeenLastCalledWith({
      effortLevel: "high",
    });
    await handle.close();
  });

  it("confirms the frozen tuple when live desired settings change during apply", async () => {
    const provider = fixture();
    let resolveModel!: () => void;
    provider.controls.setModel.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resolveModel = resolve;
      });
    });
    const settings = repository();
    const scope = {
      tenantId: BINDING.tenantId,
      principalId: BINDING.ownerPrincipalId,
    };
    const { handle } = createHandle(provider, vi.fn(), {
      settings,
      allowDangerouslySkipPermissions: true,
      ...persistEffectiveEvidence(settings),
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    settings.updateDesired(scope, BINDING.applicationThreadId, {
      expectedRevision: settings.get(scope, BINDING.applicationThreadId)
        .revision,
      desired: {
        model: "claude-opus-5",
        effort: "high",
        permissionMode: "bypassPermissions",
      },
      now: 20,
    });

    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-frozen-settings",
      source: { kind: "user" },
      reconciliationToken: "reconcile-frozen-settings",
      text: "Use the admitted settings",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    await vi.waitFor(() => expect(resolveModel).toBeTypeOf("function"));
    settings.updateDesired(scope, BINDING.applicationThreadId, {
      expectedRevision: settings.get(scope, BINDING.applicationThreadId)
        .revision,
      desired: {
        model: "claude-sonnet-5",
        effort: "low",
        permissionMode: "default",
      },
      now: 21,
    });
    resolveModel();
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);

    await expect(submitted).resolves.toMatchObject({ accepted: true });
    expect(
      settings.findOperationSnapshot(scope, {
        applicationThreadId: BINDING.applicationThreadId,
        applicationOperationId: OPERATION_ID,
      }),
    ).toMatchObject({
      model: "claude-opus-5",
      effort: "high",
      permissionMode: "bypassPermissions",
    });
    expect(settings.get(scope, BINDING.applicationThreadId)).toMatchObject({
      model: "claude-sonnet-5",
      effort: "low",
      permissionMode: "default",
      effectiveModel: "claude-opus-5",
      effectiveEffort: "high",
      effectivePermissionMode: "bypassPermissions",
    });
    await expect(handle.backendCapabilities()).resolves.toMatchObject({
      deliveryModes: ["submit"],
      branching: { availability: "unavailable" },
    });
    await handle.close();
  });

  it("reserves submission admission before awaiting provider settings controls", async () => {
    const provider = fixture({ initModel: "claude-opus-5" });
    let resolveModel!: () => void;
    provider.controls.setModel.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resolveModel = resolve;
      });
      return undefined;
    });
    const { handle } = createHandle(provider);
    await handle.establishProjection({
      signal: new AbortController().signal,
    });

    const first = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-first",
      source: { kind: "user" },
      reconciliationToken: "reconcile-first",
      text: "First prompt",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    await vi.waitFor(() => {
      expect(provider.controls.setModel).toHaveBeenCalledOnce();
    });
    await expect(
      handle.submit({
        applicationOperationId: "99999999-9999-4999-8999-999999999999",
        mutationId: "mutation-second",
        source: { kind: "user" },
        reconciliationToken: "reconcile-second",
        text: "Second prompt",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({ backendCode: "claude_turn_already_active" });

    resolveModel();
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);
    await expect(first).resolves.toMatchObject({ accepted: true });
    await handle.close();
  });

  it.each(["error_during_execution", "success", "error_max_turns", "startup_failure", "provider_not_allowed", "org_config_required_unavailable", "org_config_refused", "sandbox_required_unavailable", "initialize_not_first", "config_file_invalid", "multiline_diagnostic", "stack_only"])("retains failed terminal evidence after Claude's trailing idle signal (%s)", async (subtype) => {
    const expectedFailure = subtype === "error_max_turns" ? "Claude reached the configured turn limit."
      : subtype === "startup_failure" ? "Claude proxy configuration is invalid."
      : subtype === "provider_not_allowed" ? "Claude managed settings do not allow the selected provider."
      : subtype === "org_config_required_unavailable" ? "Required Claude organization configuration is unavailable."
      : subtype === "org_config_refused" ? "Claude organization configuration was refused."
      : subtype === "sandbox_required_unavailable" ? "A required Claude sandbox is unavailable."
      : subtype === "initialize_not_first" ? "Claude runtime initialization was not the first request."
      : subtype === "config_file_invalid" ? "Claude configuration is invalid."
      : subtype === "stack_only" ? "The provider reported a failure but supplied no explanation."
      : "provider failed";
    const provider = fixture();
    const { handle, settings } = createHandle(provider);
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const projected: unknown[] = [];
    established.subscribeFromNext((event) => projected.push(event));
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-a",
      source: { kind: "user" },
      reconciliationToken: "reconcile-a",
      text: "Fail safely",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);
    await submitted;
    provider.messages.push({
      type: "result",
      subtype: ["startup_failure", "provider_not_allowed", "org_config_required_unavailable", "org_config_refused", "sandbox_required_unavailable", "initialize_not_first", "config_file_invalid", "multiline_diagnostic", "stack_only"].includes(subtype) ? "error_during_execution" : subtype,
      duration_ms: 10,
      duration_api_ms: 8,
      is_error: true,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0,
      usage: {},
      modelUsage: {
        "claude-sonnet-5": {
          inputTokens: 11,
          outputTokens: 7,
          cacheReadInputTokens: 3,
          cacheCreationInputTokens: 2,
          webSearchRequests: 0,
          costUSD: 0,
          contextWindow: 200_000,
          maxOutputTokens: 32_000,
        },
      },
      permission_denials: [],
      ...(subtype === "success" ? { result: "provider failed" }
        : subtype === "startup_failure" ? { startup_failure_reason: "proxy_invalid", errors: ["private startup stderr that must not be retained"] }
        : subtype === "provider_not_allowed" ? { startup_failure_reason: "provider_not_allowed", errors: ["private provider policy stderr that must not be retained"] }
        : ["org_config_required_unavailable", "org_config_refused", "sandbox_required_unavailable", "initialize_not_first", "config_file_invalid"].includes(subtype)
          ? { startup_failure_reason: subtype, errors: ["private startup policy stderr that must not be retained"] }
        : subtype === "multiline_diagnostic" ? { errors: ["  at privateStack (/private/file:1:2)\nError:\nprovider failed\n  at otherPrivateStack (/private/other:3:4)", "second unrelated diagnostic"] }
        : subtype === "stack_only" ? { errors: ["Error:\n  at privateStack (/private/file:1:2)"] }
        : { errors: subtype === "error_max_turns" ? [] : ["provider failed"] }),
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
    } as unknown as SDKMessage);
    provider.messages.push({
      type: "system",
      subtype: "session_state_changed",
      state: "idle",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
    });
    await vi.waitFor(async () => {
      expect(await handle.usage()).not.toHaveProperty("tokens");
      expect(projected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: { type: "run_state_changed", state: "failed" },
          }),
        ]),
      );
    });
    const history = await handle.history({ limit: 10 });
    expect(Object.values(history.turnsById)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "failed", endedBy: "failed", failure: { message: { text: expectedFailure } } }),
      ]),
    );
    await expect(handle.captureSubmissionRetryAnchor()).resolves.toContain(
      '"version":1',
    );
    await handle.close();

    const persistedUser = {
      type: "user",
      uuid: OPERATION_ID,
      session_id: SESSION_ID,
      message: (prompt.value as SDKUserMessage).message,
      parent_tool_use_id: null,
      parent_agent_id: null,
    } satisfies SessionMessage;
    const reopenedProvider = fixture();
    const reopened = createHandle(reopenedProvider, vi.fn(), {
      settings,
      initialMessages: [persistedUser],
      resumeSession: true,
    }).handle;
    const recovered = await reopened.establishProjection({
      signal: new AbortController().signal,
    });
    const recoveredTurnId = recovered.snapshot.orderedBackendTurnIds.at(-1)!;
    expect(recovered.snapshot).toMatchObject({ runState: "failed" });
    expect(recovered.snapshot.turnsById[recoveredTurnId]).toMatchObject({
      status: "failed",
      endedBy: "failed",
      failure: { message: { text: expectedFailure } },
    });
    await reopened.close();
  });

  it.each(["aborted_streaming", "aborted_tools", "result_before_ack"])("persists a native interrupted turn with marker (%s)", async (scenario) => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider);
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const runStates: string[] = [];
    const unsubscribe = handle.subscribe((event) => {
      if (event.type === "run_state_changed") runStates.push(event.state);
    });
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-a",
      source: { kind: "user" },
      reconciliationToken: "reconcile-a",
      text: "Stop this turn",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);
    await submitted;
    provider.messages.push({
      type: "assistant",
      uuid: "33333333-3333-4333-8333-333333333333",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tool-before-interrupt",
            name: "Read",
            input: { file_path: "/workspace/file.ts" },
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    } as unknown as SDKMessage);
    await vi.waitFor(async () => {
      expect(
        Object.values((await handle.history({ limit: 10 })).itemsById),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            semanticKind: "file_read",
            status: "streaming",
          }),
        ]),
      );
    });
    const active = await handle.history({ limit: 10 });
    const backendTurnId = active.orderedBackendTurnIds.at(-1)!;
    let acknowledge!: () => void;
    if (scenario === "result_before_ack") provider.controls.interrupt.mockImplementationOnce(
      () => new Promise(resolve => { acknowledge = () => resolve({ still_queued: [] }); }),
    );
    const interrupt = handle.interrupt({
      applicationOperationId: "33333333-3333-4333-8333-333333333333",
      deadlineAt: Date.now() + 30_000,
    });
    if (scenario !== "result_before_ack") await interrupt;
    const marker = {
      type: "user" as const,
      uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as const,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      timestamp: "2026-09-17T07:16:01.463Z",
      message: { role: "user" as const, content: [{ type: "text" as const,
        text: scenario === "aborted_tools" ? "[Request interrupted by user for tool use]" : "[Request interrupted by user]" }] },
    };
    provider.messages.push(marker);
    provider.messages.push({
      type: "result",
      user_message_uuid: OPERATION_ID,
      user_message_uuids: [OPERATION_ID],
      subtype: "error_during_execution",
      duration_ms: 10,
      duration_api_ms: 8,
      is_error: true,
      num_turns: 1,
      result: "",
      stop_reason: null,
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      terminal_reason: scenario === "aborted_tools" ? "aborted_tools" : "aborted_streaming",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
    } as unknown as SDKMessage);
    await vi.waitFor(async () => {
      const history = await handle.history({ limit: 10 });
      expect(history.turnsById[backendTurnId]).toMatchObject({
        status: "interrupted",
        endedBy: "interrupted",
      });
      expect(Object.values(history.itemsById)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            semanticKind: "file_read",
            status: "interrupted",
            phase: "interrupted",
          }),
        ]),
      );
    });
    if (scenario === "result_before_ack") { acknowledge(); await interrupt; }
    expect(runStates.at(-1)).toBe("idle");
    const stopped = await handle.establishProjection({ signal: new AbortController().signal });
    expect(stopped.snapshot.runState).toBe("idle");
    expect(stopped.snapshot.activeBackendTurnId).toBeUndefined();
    expect(stopped.snapshot.orderedBackendTurnIds).toEqual([backendTurnId]);
    expect(JSON.stringify(stopped.snapshot)).not.toContain("[Request interrupted");
    provider.messages.push({
      type: "user",
      message: { role: "user", content: "A later external prompt" },
      parent_tool_use_id: null,
      uuid: "44444444-4444-4444-8444-444444444444",
      session_id: SESSION_ID,
      origin: { kind: "human" },
    });
    provider.messages.push({
      type: "assistant",
      uuid: "55555555-5555-4555-8555-555555555555",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Later response" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    } as unknown as SDKMessage);
    await vi.waitFor(async () => {
      const history = await handle.history({ limit: 10 });
      expect(history.turnsById[backendTurnId]).toMatchObject({
        status: "interrupted",
        endedBy: "interrupted",
      });
      expect(Object.values(history.itemsById)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            semanticKind: "file_read",
            status: "interrupted",
            phase: "interrupted",
          }),
        ]),
      );
    });
    unsubscribe();
    await handle.close();

    const persistedUser = {
      type: "user",
      uuid: OPERATION_ID,
      session_id: SESSION_ID,
      message: (prompt.value as SDKUserMessage).message,
      parent_tool_use_id: null,
      parent_agent_id: null,
    } satisfies SessionMessage;
    const reopenedProvider = fixture();
    const reopened = createHandle(reopenedProvider, vi.fn(), {
      settings,
      initialMessages: [persistedUser, { ...marker, parent_agent_id: null }],
      resumeSession: true,
    }).handle;
    const recovered = await reopened.establishProjection({
      signal: new AbortController().signal,
    });
    expect(recovered.snapshot.runState).toBe("idle");
    expect(recovered.snapshot.turnsById[backendTurnId]).toMatchObject({
      status: "interrupted",
      endedBy: "interrupted",
    });
    await reopened.close();
  });

  it("replaces the snapshot when Stop interrupts one call of a batch whose sibling failed on its own, live and on reload", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    const unsubscribe = handle.subscribe((event) => events.push(event));
    const submitted = handle.submit({
      applicationOperationId: OPERATION_ID, mutationId: "mutation-stop-tool", source: { kind: "user" },
      reconciliationToken: "reconcile-stop-tool", text: "Run it", contextExcerpts: [], attachments: [], taskContexts: [],
    });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);
    await submitted;
    // Claude Code streams one row per parallel call, then each result: one
    // command exits 1 on its own, then Stop aborts the other.
    const call = (uuid: string, id: string, command: string) => ({
      type: "assistant", uuid, session_id: SESSION_ID, parent_tool_use_id: null,
      message: { role: "assistant", id: "msg-stop-tool", stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
    }) as unknown as SDKMessage;
    const calls = [call("33333333-3333-4333-8333-333333333333", "tool-failed", "cat missing.txt"),
      call("44444444-4444-4444-8444-444444444444", "tool-stopped", "sleep 60")];
    const failedResult = {
      type: "user", uuid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", session_id: SESSION_ID, parent_tool_use_id: null,
      timestamp: "2026-09-26T10:00:03.000Z", tool_use_result: "Error: Exit code 1\ncat: missing.txt: No such file or directory",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-failed", is_error: true,
        content: "Exit code 1\ncat: missing.txt: No such file or directory" }] },
    } as unknown as SDKMessage;
    const stoppedResult = {
      type: "user", uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", session_id: SESSION_ID, parent_tool_use_id: null,
      timestamp: "2026-09-26T10:00:04.000Z", tool_use_result: "User rejected tool use",
      tool_result_meta: [{ id: "tool-stopped", non_execution_kind: "user-rejected" }],
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-stopped", is_error: true,
        content: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed." }] },
    } as unknown as SDKMessage;
    for (const message of [...calls, failedResult]) provider.messages.push(message);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: "item_completed", item: expect.objectContaining({ semanticKind: "command", status: "failed" }) })));
    const published = (events.find(event => event.type === "item_completed" &&
      event.item.semanticKind === "command") as Extract<BackendConversationEvent, { type: "item_completed" }>).item;
    const backendTurnId = (await handle.history({ limit: 10 })).orderedBackendTurnIds.at(-1)!;
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    provider.messages.push(stoppedResult);
    const marker = {
      type: "user" as const, uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as const, session_id: SESSION_ID,
      parent_tool_use_id: null, timestamp: "2026-09-26T10:00:05.000Z",
      message: { role: "user" as const, content: [{ type: "text" as const, text: "[Request interrupted by user for tool use]" }] },
    };
    provider.messages.push(marker);
    await vi.waitFor(() => expect(events).toContainEqual({ type: "resnapshot_required", reason: "history_changed" }));
    expect(events).not.toContainEqual(expect.objectContaining({
      type: "item_updated", item: expect.objectContaining({ semanticKind: "command" }) }));
    const live = (await handle.establishProjection({ signal: new AbortController().signal })).snapshot;
    const commands = Object.values(live.itemsById).filter(item => item.semanticKind === "command");
    expect(commands).toHaveLength(2);
    // The failure keeps what Claude reported and was published: no Stop
    // status or time. Only the call Stop aborted is interrupted.
    expect(commands[0]).toEqual(published);
    expect(commands[0]).not.toHaveProperty("completedAt");
    expect(commands[1]).toMatchObject({ status: "interrupted", phase: "interrupted", completedAt: marker.timestamp });
    unsubscribe();
    await handle.close();

    const reopened = createHandle(fixture(), vi.fn(), {
      initialMessages: [
        { type: "user", uuid: OPERATION_ID, session_id: SESSION_ID, message: (prompt.value as SDKUserMessage).message,
          parent_tool_use_id: null, parent_agent_id: null },
        ...[...calls, failedResult, stoppedResult, marker].map(message => ({ ...message, parent_agent_id: null }) as unknown as SessionMessage),
      ],
      resumeSession: true,
    }).handle;
    const recovered = (await reopened.establishProjection({ signal: new AbortController().signal })).snapshot;
    for (const command of commands) expect(recovered.itemsById[command.backendItemId]).toEqual(command);
    await reopened.close();
  });

  it("terminates an attached query when action metadata changes native session", async () => {
    const provider = fixture();
    (provider.sdk as ClaudeSdkFacade).getSessionInfo = vi.fn(async () => ({
      sessionId: "99999999-9999-4999-8999-999999999999",
      summary: "Foreign session",
      lastModified: Date.now(),
      cwd: "/workspace",
    }));
    const release = vi.fn();
    const { handle } = createHandle(provider, release);
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    await expect(
      handle.reconcileAction({
        action: "rename",
        applicationOperationId: "77777777-7777-4777-8777-777777777777",
        title: "Expected title",
      }),
    ).rejects.toMatchObject({
      category: "incompatible_protocol",
      backendCode: "claude_session_identity_mismatch",
    });
    await vi.waitFor(() => {
      expect(provider.controls.close).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    });
    await handle.close();
    expect(release).toHaveBeenCalledOnce();
  });

  it("invalidates the handle and pending interaction on live session identity drift", async () => {
    const initialMessage = {
      type: "user",
      message: { role: "user", content: "Valid bound history" },
      parent_tool_use_id: null,
      parent_agent_id: null,
      uuid: OPERATION_ID,
      session_id: SESSION_ID,
    } satisfies SessionMessage;
    const provider = fixture();
    const release = vi.fn();
    const { handle } = createHandle(provider, release, {
      initialMessages: [initialMessage],
      resumeSession: true,
    });
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(established.snapshot.orderedBackendTurnIds).toHaveLength(1);
    const events: unknown[] = [];
    established.subscribeFromNext((event) => events.push(event));
    const canUseTool = provider.options().canUseTool;
    if (!canUseTool) throw new Error("permission_callback_missing");
    const pendingPermission = canUseTool(
      "Read",
      {},
      {
        signal: new AbortController().signal,
        requestId: "request-session-drift",
        toolUseID: "tool-session-drift",
      },
    );

    provider.messages.push({
      type: "assistant",
      uuid: "88888888-8888-4888-8888-888888888888",
      session_id: "99999999-9999-4999-8999-999999999999",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Foreign transcript content" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    } as unknown as SDKMessage);

    await expect(pendingPermission).resolves.toMatchObject({
      behavior: "deny",
    });
    await vi.waitFor(() => {
      expect(provider.controls.close).toHaveBeenCalledOnce();
      expect(provider.options().abortController?.signal.aborted).toBe(true);
      expect(release).toHaveBeenCalledOnce();
    });
    expect(JSON.stringify(events)).not.toContain("Foreign transcript content");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: { type: "resnapshot_required", reason: "contradictory_state" },
        }),
        expect.objectContaining({
          event: { type: "run_state_changed", state: "disconnected" },
        }),
      ]),
    );
    await expect(handle.history({ limit: 10 })).rejects.toMatchObject({
      backendCode: "claude_projection_invalidated",
    });
    await handle.close();
    expect(release).toHaveBeenCalledOnce();
  });

  it("terminates the handle and releases admission when the provider session ends", async () => {
    const provider = fixture();
    const release = vi.fn();
    const { handle } = createHandle(provider, release);
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const rawEvents: BackendConversationEvent[] = [];
    handle.subscribe((event) => rawEvents.push(event));
    const events: unknown[] = [];
    established.subscribeFromNext((event) => events.push(event));
    const canUseTool = provider.options().canUseTool;
    if (!canUseTool) throw new Error("permission_callback_missing");
    const pendingPermission = canUseTool(
      "Read",
      {},
      {
        signal: new AbortController().signal,
        requestId: "request-provider-ended",
        toolUseID: "tool-provider-ended",
      },
    );

    provider.messages.close();

    await expect(pendingPermission).resolves.toMatchObject({
      behavior: "deny",
    });
    await vi.waitFor(() => {
      expect(provider.controls.close).toHaveBeenCalledOnce();
      expect(provider.options().abortController?.signal.aborted).toBe(true);
      expect(release).toHaveBeenCalledOnce();
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: { type: "run_state_changed", state: "disconnected" },
        }),
        expect.objectContaining({
          event: {
            type: "resnapshot_required",
            reason: "provider_handle_closed",
          },
        }),
      ]),
    );
    expect(
      rawEvents.filter(
        (event) =>
          event.type === "resnapshot_required" &&
          event.reason === "provider_handle_closed",
      ),
    ).toHaveLength(1);
    await expect(handle.history({ limit: 10 })).rejects.toMatchObject({
      backendCode: "claude_handle_closed",
    });
    await handle.close();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["direct", "retained"])("ties a %s Bash permission to the exact projected tool, in either delivery order", async mode => {
    const provider = fixture();
    const retained = mode === "retained" ? retainedRuntime(provider, [], undefined, { reattached: false }) : undefined;
    const { handle } = createHandle(provider, vi.fn(), { runtimeClient: retained?.runtime });
    await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    const unsubscribe = handle.subscribe(event => events.push(event));
    try {
      const submitted = handle.submit({
        applicationOperationId: OPERATION_ID, mutationId: "review", source: { kind: "user" },
        reconciliationToken: "review", text: "Run tests", contextExcerpts: [], attachments: [], taskContexts: [],
      });
      const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
      provider.messages.push(prompt.value as SDKMessage);
      await submitted;
      const backendTurnId = (await handle.history({ limit: 10 })).orderedBackendTurnIds.at(-1)!;
      const input = { command: "npm test" };
      const call = {
        type: "assistant", uuid: "33333333-3333-4333-8333-333333333333", session_id: SESSION_ID, parent_tool_use_id: null,
        message: { role: "assistant", id: "msg-review", stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: "call", name: "Bash", input }] },
      } as unknown as SDKMessage;
      if (retained) await retained.replayRetained([call]);
      const pending = provider.options().canUseTool!("Bash", input, {
        signal: new AbortController().signal, requestId: "permission", toolUseID: "call",
      });
      if (!retained) {
        expect(events.find(event => event.type === "interaction_opened")?.interaction.delegation).toBeUndefined();
        provider.messages.push(call);
      }
      const opened = () => events.filter(event => event.type === "interaction_opened").at(-1)?.interaction;
      await vi.waitFor(() => expect(opened()?.delegation).toMatchObject({ backendTurnId, kind: "command", command: input.command }));
      await handle.respond({
        applicationOperationId: "decide", interactionId: opened()!.backendInteractionId,
        kind: "decision", selectedActionId: "allow_once", delegated: true,
      });
      await expect(pending).resolves.toEqual({ behavior: "allow", toolUseID: "call" });
    } finally {
      unsubscribe();
      await handle.close();
    }
  });

  it("does not duplicate an interaction opened after the projection fence", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const canUseTool = provider.options().canUseTool;
    if (!canUseTool) throw new Error("permission_callback_missing");
    const pending = canUseTool(
      "Read",
      {},
      {
        signal: new AbortController().signal,
        requestId: "request-a",
        toolUseID: "tool-a",
      },
    );
    const events: unknown[] = [];
    established.subscribeFromNext((event) => events.push(event));
    expect(
      events.filter(
        (candidate) =>
          (candidate as { event?: { type?: string } }).event?.type ===
          "interaction_opened",
      ),
    ).toHaveLength(1);
    await handle.close();
    await pending;
  });

  it.each([
    {
      name: "conversation reset",
      message: {
        type: "conversation_reset",
        new_conversation_id: "88888888-8888-4888-8888-888888888888",
        uuid: "99999999-9999-4999-8999-999999999999",
        session_id: SESSION_ID,
      },
      backendCode: "claude_conversation_reset_unsupported",
    },
    {
      name: "local command output",
      message: {
        type: "system",
        subtype: "local_command_output",
        content: "Local-only command output",
        uuid: "99999999-9999-4999-8999-999999999999",
        session_id: SESSION_ID,
      },
      backendCode: "claude_local_command_output_unsupported",
    },
  ])(
    "fails closed on unsupported SDK $name",
    async ({ message, backendCode }) => {
      const provider = fixture();
      const { handle } = createHandle(provider);
      const established = await handle.establishProjection({
        signal: new AbortController().signal,
      });
      const rawEvents: BackendConversationEvent[] = [];
      handle.subscribe((event) => rawEvents.push(event));
      const events: unknown[] = [];
      established.subscribeFromNext((event) => events.push(event));
      const submitted = handle.submit({
        applicationOperationId: OPERATION_ID,
        mutationId: "mutation-reset",
        source: { kind: "user" },
        reconciliationToken: "reconcile-reset",
        text: "Trigger unsupported state",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      });
      await provider.prompt()[Symbol.asyncIterator]().next();
      provider.messages.push(message as unknown as SDKMessage);
      await expect(submitted).rejects.toMatchObject({
        backendCode,
        crossedSubmissionBoundary: true,
      });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: {
              type: "resnapshot_required",
              reason: "contradictory_state",
            },
          }),
          expect.objectContaining({
            event: { type: "run_state_changed", state: "disconnected" },
          }),
          expect.objectContaining({
            event: {
              type: "resnapshot_required",
              reason: "provider_handle_closed",
            },
          }),
        ]),
      );
      expect(
        rawEvents.filter(
          (event) =>
            event.type === "resnapshot_required" &&
            event.reason === "provider_handle_closed",
        ),
      ).toHaveLength(1);
      await expect(handle.history({ limit: 10 })).rejects.toMatchObject({
        backendCode: "claude_projection_invalidated",
      });
      await handle.close();
      await expect(handle.history({ limit: 10 })).rejects.toMatchObject({
        backendCode: "claude_handle_closed",
      });
      expect(() => handle.subscribe(() => undefined)).toThrow(
        "The Claude conversation is closed.",
      );
    },
  );

  it.each(["  /review src/server", "/compact summarize briefly", "/clear"])(
    "rejects unsupported Claude slash command %s before crossing the submission boundary",
    async (text) => {
      const provider = fixture();
      const { handle } = createHandle(provider);
      await handle.establishProjection({
        signal: new AbortController().signal,
      });
      provider.controls.applyFlagSettings.mockClear();

      await expect(
        handle.submit({
          applicationOperationId: OPERATION_ID,
          mutationId: "mutation-slash-command",
          source: { kind: "user" },
          reconciliationToken: "reconcile-slash-command",
          text,
          contextExcerpts: [],
          attachments: [],
          taskContexts: [],
        }),
      ).rejects.toMatchObject({
        backendCode: "claude_slash_commands_unavailable",
        crossedSubmissionBoundary: false,
      });
      expect(provider.controls.setModel).not.toHaveBeenCalled();
      expect(provider.controls.applyFlagSettings).not.toHaveBeenCalled();
      await handle.close();
    },
  );

  it.each([
    {
      name: "selected skill",
      selectedSkillId: claudeSkillId("review"),
      text: "src/server",
    },
    {
      name: "direct safe invocation",
      selectedSkillId: undefined,
      text: "  /review src/server",
    },
  ])(
    "delivers a classified Claude $name as an ordinary model turn",
    async (input) => {
      const provider = fixture({ safeSkill: true });
      const { handle } = createHandle(provider);
      await handle.establishProjection({
        signal: new AbortController().signal,
      });

      const submitted = handle.submit({
        applicationOperationId: OPERATION_ID,
        mutationId: "mutation-safe-skill",
        source: { kind: "user" },
        reconciliationToken: "reconcile-safe-skill",
        text: input.text,
        ...(input.selectedSkillId
          ? { selectedSkillId: input.selectedSkillId }
          : {}),
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      });
      const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
      expect((prompt.value as SDKUserMessage).message.content).toBe(
        "/review src/server",
      );
      provider.messages.push(prompt.value as SDKMessage);
      await expect(submitted).resolves.toMatchObject({ accepted: true });
      const history = await handle.history({ limit: 10 });
      const userItem = Object.values(history.itemsById).find(
        (item) => item.semanticKind === "user_message",
      );
      expect(userItem).toMatchObject({
        semanticKind: "user_message",
        deliveryOperationId: OPERATION_ID,
        content: [
          { kind: "skill", name: { text: "review" } },
          { kind: "text", text: { text: "src/server" } },
        ],
      });
      await handle.close();
    },
  );

  it("rejects a directly typed skill alias before crossing the boundary", async () => {
    const provider = fixture({ safeSkill: true });
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    await expect(handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: "mutation-skill-alias",
      source: { kind: "user" },
      reconciliationToken: "reconcile-skill-alias",
      text: "/old-directory inspect",
      contextExcerpts: [], attachments: [], taskContexts: [],
    })).rejects.toMatchObject({ backendCode: "claude_slash_commands_unavailable", crossedSubmissionBoundary: false });
    expect(provider.controls.setModel).not.toHaveBeenCalled();
    await handle.close();
  });

  it("rejects a stale Claude skill selection before crossing the boundary", async () => {
    const provider = fixture({ safeSkill: true });
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });

    await expect(
      handle.submit({
        applicationOperationId: OPERATION_ID,
        mutationId: "mutation-stale-skill",
        source: { kind: "user" },
        reconciliationToken: "reconcile-stale-skill",
        text: "review this",
        selectedSkillId: claudeSkillId("removed"),
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({
      backendCode: "claude_skill_unavailable",
      crossedSubmissionBoundary: false,
    });
    expect(provider.controls.setModel).not.toHaveBeenCalled();
    await handle.close();
  });

  it("keeps history attach available but rejects a denied tuple before provider settings or send", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), {
      modelPolicy: {
        type: "denylist",
        denied: [
          {
            modelIds: ["claude-sonnet-5"],
            reasoningEfforts: ["low"],
          },
        ],
      },
    });
    await expect(
      handle.establishProjection({ signal: new AbortController().signal }),
    ).resolves.toBeDefined();
    provider.controls.setModel.mockClear();
    provider.controls.applyFlagSettings.mockClear();

    await expect(
      handle.submit({
        applicationOperationId: OPERATION_ID,
        mutationId: "mutation-policy-denied",
        source: { kind: "user" },
        reconciliationToken: "reconcile-policy-denied",
        text: "Explain this",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({
      backendCode: "model_policy_rejected",
      crossedSubmissionBoundary: false,
      retryable: false,
    });
    expect(provider.controls.setModel).not.toHaveBeenCalled();
    expect(provider.controls.applyFlagSettings).not.toHaveBeenCalled();
    await handle.close();
  });

  it("evicts superseded content, clears partials, and adopts a session fallback model", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: Array<{ event: { type: string; [key: string]: unknown } }> =
      [];
    established.subscribeFromNext((event) => events.push(event));
    provider.messages.push({
      type: "user",
      message: { role: "user", content: "Original request" },
      parent_tool_use_id: null,
      uuid: OPERATION_ID,
      session_id: SESSION_ID,
      origin: { kind: "human" },
    });
    const staleUuid = "33333333-3333-4333-8333-333333333333";
    provider.messages.push({
      type: "assistant",
      uuid: staleUuid,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Stale refusal" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    } as unknown as SDKMessage);
    const partialUuid = "44444444-4444-4444-8444-444444444444";
    provider.messages.push({
      type: "stream_event",
      uuid: partialUuid,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "partial" },
      },
    } as unknown as SDKMessage);
    await vi.waitFor(async () => {
      expect(JSON.stringify(await handle.history({ limit: 10 }))).toContain(
        "Stale refusal",
      );
    });
    provider.messages.push({
      type: "system",
      subtype: "model_refusal_fallback",
      trigger: "refusal",
      direction: "retry",
      scope: "session",
      original_model: "claude-sonnet-5",
      fallback_model: "claude-opus-5",
      request_id: "request-fallback",
      retracted_message_uuids: [staleUuid],
      refused_user_message_uuid: OPERATION_ID,
      content: "Retrying with Claude Opus 5",
      uuid: "55555555-5555-4555-8555-555555555555",
      session_id: SESSION_ID,
    } as unknown as SDKMessage);
    const updatesBeforeTrailingDelta = events.filter(
      ({ event }) => event.type === "item_updated",
    ).length;
    provider.messages.push({
      type: "stream_event",
      uuid: partialUuid,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: " ignored" },
      },
    } as unknown as SDKMessage);
    await vi.waitFor(async () => {
      const history = await handle.history({ limit: 10 });
      expect(JSON.stringify(history)).not.toContain("Stale refusal");
      expect(await handle.backendCapabilities()).toMatchObject({
        effectiveSettings: { model: { id: "claude-opus-5" } },
      });
      expect(
        events.some(
          ({ event }) =>
            event.type === "resnapshot_required" &&
            event.reason === "contradictory_state",
        ),
      ).toBe(true);
      expect(
        events.filter(({ event }) => event.type === "item_updated"),
      ).toHaveLength(updatesBeforeTrailingDelta);
    });
    await handle.close();
  });

  it("forces resnapshot when an assistant frame supersedes prior content", async () => {
    const provider = fixture();
    const staleUuid = "33333333-3333-4333-8333-333333333333";
    const initialMessages: SessionMessage[] = [
      {
        type: "user",
        uuid: OPERATION_ID,
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { role: "user", content: "Retry this" },
      },
      {
        type: "assistant",
        uuid: staleUuid,
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Retracted answer" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ];
    provider.sdk.getSessionMessages = vi.fn(async (_id, options) => {
      const offset = options.offset ?? 0;
      const limit = options.limit ?? initialMessages.length;
      return initialMessages.slice(offset, offset + limit);
    });
    const { handle } = createHandle(provider, vi.fn(), {
      initialMessages,
      resumeSession: true,
    });
    const established = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const events: Array<{ event: { type: string } }> = [];
    established.subscribeFromNext((event) => events.push(event));
    provider.messages.push({
      type: "assistant",
      uuid: "66666666-6666-4666-8666-666666666666",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      supersedes: [staleUuid],
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Replacement answer" }],
        usage: { input_tokens: 1, output_tokens: 2 },
      },
    } as unknown as SDKMessage);
    await vi.waitFor(async () => {
      const serialized = JSON.stringify(await handle.history({ limit: 10 }));
      expect(serialized).not.toContain("Retracted answer");
      expect(serialized).toContain("Replacement answer");
      expect(
        events.some(({ event }) => event.type === "resnapshot_required"),
      ).toBe(true);
    });
    await handle.close();
  });

  it("merges live cutover events with one authoritative attachment read", async () => {
    const provider = fixture();
    const staleUuid = "33333333-3333-4333-8333-333333333333";
    const initialMessages: SessionMessage[] = [
      {
        type: "user",
        uuid: OPERATION_ID,
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { role: "user", content: "Retry during attachment" },
      },
      {
        type: "assistant",
        uuid: staleUuid,
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Stale attachment answer" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ];
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    let releaseRead!: () => void;
    const readReleased = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let startupProbeUuid: string | undefined;
    const loadInitialMessages = vi.fn(async () => {
      const startupProbe = await provider
        .rawPrompt()
        [Symbol.asyncIterator]()
        .next();
      if (startupProbe.done || !startupProbe.value.uuid) {
        throw new Error("startup_probe_missing");
      }
      startupProbeUuid = startupProbe.value.uuid;
      markReadStarted();
      await readReleased;
      return [
        {
          type: "user",
          uuid: startupProbe.value.uuid,
          session_id: SESSION_ID,
          parent_tool_use_id: startupProbe.value.parent_tool_use_id,
          parent_agent_id: null,
          message: startupProbe.value.message,
        } satisfies SessionMessage,
        ...initialMessages,
      ];
    });
    const { handle } = createHandle(provider, vi.fn(), {
      loadInitialMessages,
      resumeSession: true,
    });
    let markRetractionObserved!: () => void;
    const retractionObserved = new Promise<void>((resolve) => {
      markRetractionObserved = resolve;
    });
    handle.subscribe((event) => {
      if (
        event.type === "resnapshot_required" &&
        event.reason === "contradictory_state"
      ) {
        markRetractionObserved();
      }
    });
    const establishing = handle.establishProjection({
      signal: new AbortController().signal,
    });
    await readStarted;
    provider.messages.push({
      type: "assistant",
      uuid: "66666666-6666-4666-8666-666666666666",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      supersedes: [staleUuid],
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Cutover replacement answer" }],
        usage: { input_tokens: 1, output_tokens: 2 },
      },
    } as unknown as SDKMessage);
    await retractionObserved;
    releaseRead();

    const established = await establishing;
    const serialized = JSON.stringify(established.snapshot);
    expect(serialized).toContain("Retry during attachment");
    expect(serialized).toContain("Cutover replacement answer");
    expect(serialized).not.toContain("Stale attachment answer");
    expect(serialized).not.toContain(startupProbeUuid);
    expect(loadInitialMessages).toHaveBeenCalledTimes(1);
    await expect(handle.history({ limit: 10 })).resolves.toBeDefined();
    expect(loadInitialMessages).toHaveBeenCalledTimes(1);
    await handle.close();
  });

  it("acknowledges provider delivery and skips history accounting when disabled", async () => {
    const provider = fixture();
    const runtime = new ClaudeSdkRuntimeAdapter(provider.sdk);
    const create = runtime.createSession.bind(runtime);
    let consume!: ClaudeRuntimeSessionOptions["onMessage"];
    const createSession = vi.spyOn(runtime, "createSession").mockImplementation(options => {
      consume = options.onMessage;
      return create(options);
    });
    const open = vi.fn(() => { throw new Error("disabled accounting opened"); });
    const user: SessionMessage = {type:"user",uuid:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",session_id:SESSION_ID,
      parent_tool_use_id:null,parent_agent_id:null,message:{role:"user",content:"Earlier"}};
    const assistant: SessionMessage = {type:"assistant",uuid:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",session_id:SESSION_ID,
      parent_tool_use_id:null,parent_agent_id:null,message:{id:"history",role:"assistant",content:[{type:"text",text:"Answer"}],
        stop_reason:"end_turn",usage:{input_tokens:5,output_tokens:2,cache_read_input_tokens:0,cache_creation_input_tokens:0}}};
    const {handle} = createHandle(provider, vi.fn(), {runtimeClient:runtime,usage:{...NO_USAGE_SINK,open},
      initialMessages:[user,assistant],resumeSession:true});
    try {
      await handle.establishProjection({signal:new AbortController().signal});
      const live = {...assistant,uuid:"cccccccc-cccc-4ccc-8ccc-cccccccccccc"} as SDKMessage;
      await expect(consume(live)).resolves.toBeUndefined();
      await expect(consume(live)).resolves.toBeUndefined();
      expect(open).not.toHaveBeenCalled();
      expect(await handle.usage()).not.toHaveProperty("tokens");
    } finally { await handle.close(); createSession.mockRestore(); }
    expect(open).not.toHaveBeenCalled();
  });

  it("captures only the new live message and retries accounting after duplicate native replay", async () => {
    const provider = fixture();
    let durable = true;
    const batches: readonly UsageObservation[][] = [];
    const captured = batches as UsageObservation[][];
    const usage: UsageSink = {enabled: true, findSubagent: () => null, listSubagentRoots: () => ({bindings:[],nextCursor:null}), listSubagents: () => [], open: () => ({registerTurns: () => {}, capture: observations => {captured.push([...observations]);return durable;},gap:()=>{},reconcile:()=>true,seal:()=>{}})};
    const user:SessionMessage={type:"user",uuid:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",session_id:SESSION_ID,parent_tool_use_id:null,parent_agent_id:null,message:{role:"user",content:"Earlier"}};
    const assistant=(uuid:string,id:string):SessionMessage=>({type:"assistant",uuid,session_id:SESSION_ID,parent_tool_use_id:null,parent_agent_id:null,message:{id,role:"assistant",content:[{type:"text",text:"Answer"}],stop_reason:"end_turn",usage:{input_tokens:5,output_tokens:2,cache_read_input_tokens:0,cache_creation_input_tokens:0}}});
    const initial=assistant("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","history");
    const {handle}=createHandle(provider,vi.fn(),{usage,initialMessages:[user,initial],resumeSession:true});
    await handle.establishProjection({signal:new AbortController().signal});
    expect(captured).toHaveLength(1);expect(captured[0]!.map(o=>o.id)).toEqual(["history:message"]);
    const live=assistant("cccccccc-cccc-4ccc-8ccc-cccccccccccc","live");
    durable=false;provider.messages.push(live as SDKMessage);
    await vi.waitFor(()=>expect(captured).toHaveLength(2));
    expect(captured[1]!.map(o=>o.id)).toEqual(["live:message"]);
    durable=true;provider.messages.push(live as SDKMessage);
    await vi.waitFor(()=>expect(captured).toHaveLength(3));
    expect(captured[2]!.map(o=>o.id)).toEqual(["live:message"]);
    await handle.close();
  });

  it("captures pipeline results independently of history without transient token authority", async () => {
    const captured: UsageObservation[] = [];
    const usage: UsageSink = {enabled: true, findSubagent: () => null, listSubagentRoots: () => ({bindings:[],nextCursor:null}), listSubagents: () => [], open: () => ({registerTurns: () => {}, capture: (entries) => { captured.push(...entries); return true; }, gap: () => {}, reconcile: () => true, seal: () => {}})};
    const provider = fixture();
    const initialMessages: SessionMessage[] = [
      {
        type: "user",
        uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { role: "user", content: "Earlier" },
      },
      {
        type: "assistant",
        uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Earlier answer" }],
          usage: { input_tokens: 5, output_tokens: 2 },
        },
      },
    ];
    provider.sdk.getSessionMessages = vi.fn(async (_id, options) => {
      const offset = options.offset ?? 0;
      const limit = options.limit ?? initialMessages.length;
      return initialMessages.slice(offset, offset + limit);
    });
    const { handle, settings } = createHandle(provider, vi.fn(), {
      usage,
      initialMessages,
      resumeSession: true,
    });
    await handle.establishProjection({
      signal: new AbortController().signal,
    });
    const pushUsage = (
      inputTokens: number,
      outputTokens: number,
      numTurns: number,
    ) => {
      provider.messages.push({
        type: "result",
        subtype: "success",
        duration_ms: 1,
        duration_api_ms: 1,
        is_error: false,
        num_turns: numTurns,
        result: "ok",
        stop_reason: "end_turn",
        total_cost_usd: 0,
        usage: {},
        modelUsage: {
          "claude-sonnet-5": {
            inputTokens,
            outputTokens,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            webSearchRequests: 0,
            costUSD: 0,
            contextWindow: 200_000,
            maxOutputTokens: 32_000,
          },
        },
        permission_denials: [],
        uuid: crypto.randomUUID(),
        session_id: SESSION_ID,
      } as unknown as SDKMessage);
    };
    pushUsage(10, 4, 1);
    await vi.waitFor(async () => {
      expect(await handle.usage()).not.toHaveProperty("tokens");
      expect(captured.filter((o) => o.replaceCheckpoint)).toHaveLength(1);
    });
    pushUsage(15, 6, 2);
    await vi.waitFor(async () => {
      expect(await handle.usage()).not.toHaveProperty("tokens");
      expect(captured.filter((o) => o.replaceCheckpoint)).toHaveLength(2);
    });
    pushUsage(12, 5, 1);
    await vi.waitFor(async () => {
      expect(await handle.usage()).not.toHaveProperty("tokens");
      expect(captured.filter((o) => o.replaceCheckpoint)).toHaveLength(3);
    });
    await handle.close();

    const resumed = createHandle(fixture(), vi.fn(), {
      settings,
      usage,
      initialMessages,
      resumeSession: true,
    }).handle;
    await resumed.establishProjection({
      signal: new AbortController().signal,
    });
    expect(await resumed.usage()).not.toHaveProperty("tokens");
    expect(captured.filter((o) => o.replaceCheckpoint).map((o) => o.facts[0]!.tokens.uncachedInput)).toEqual(["10", "15", "12"]);
    await resumed.close();
  });

  it("counts a resumed launch from the totals its startup message reports", async () => {
    const opened: Parameters<UsageSink["open"]>[0][] = [];
    const captured: UsageObservation[] = [];
    const usage: UsageSink = {enabled: true, findSubagent: () => null, listSubagentRoots: () => ({bindings:[],nextCursor:null}), listSubagents: () => [],
      open: (source) => { opened.push(source); return {registerTurns: () => {}, capture: (entries) => { captured.push(...entries); return true; }, gap: () => {}, reconcile: () => true, seal: () => {}}; }};
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { usage, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    const startup = await provider.rawPrompt()[Symbol.asyncIterator]().next();
    if (startup.done || !startup.value.uuid) throw new Error("startup_probe_missing");
    expect(opened.map(({ epoch }) => epoch)).toEqual(["history"]);
    const result = (uuid: string, inputTokens: number, startupMessage?: string) => ({
      type: "result", subtype: "success", duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: startupMessage ? 0 : 1,
      result: "", stop_reason: null, total_cost_usd: inputTokens / 1000, permission_denials: [], uuid, session_id: SESSION_ID,
      ...(startupMessage ? { user_message_uuid: startupMessage } : {}),
      usage: { input_tokens: startupMessage ? 0 : 1, output_tokens: startupMessage ? 0 : 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { "claude-sonnet-5": { inputTokens, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0,
        costUSD: inputTokens / 1000, contextWindow: 200_000, maxOutputTokens: 32_000 } },
    }) as unknown as SDKMessage;
    const startupResult = crypto.randomUUID();
    provider.messages.push(result(startupResult, 20, startup.value.uuid));
    provider.messages.push(result(crypto.randomUUID(), 25));
    await vi.waitFor(() => expect(captured.filter((o) => o.replaceCheckpoint)).toHaveLength(2));
    expect(opened).toHaveLength(2);
    expect(opened[1]).toMatchObject({ epoch: startup.value.uuid, initialBaseline: "proven_zero",
      reportedBaseline: { id: `${startupResult}:baseline`, facts: expect.arrayContaining([expect.objectContaining({ id: "model:claude-sonnet-5", tokens: expect.objectContaining({ uncachedInput: "20" }) })]) } });
    await handle.close();
  });

  it("renames through the SDK and reconciles from native session metadata", async () => {
    const provider = fixture();
    (provider.sdk as ClaudeSdkFacade).getSessionInfo = vi.fn(async () => ({
      sessionId: SESSION_ID,
      summary: "Renamed",
      customTitle: "Renamed",
      lastModified: 1,
    }));
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    await expect(
      handle.perform({
        applicationOperationId: OPERATION_ID,
        action: "rename",
        title: "Renamed",
      }),
    ).resolves.toEqual({ accepted: true });
    expect(provider.sdk.renameSession).toHaveBeenCalledWith(
      SESSION_ID,
      "Renamed",
      { dir: "/workspace" },
      { HOME: "/home/test", PATH: "/usr/bin" },
    );
    await expect(
      handle.reconcileAction({
        applicationOperationId: "77777777-7777-4777-8777-777777777777",
        action: "rename",
        title: "Renamed",
      }),
    ).resolves.toEqual({ outcome: "accepted" });
    vi.mocked((provider.sdk as ClaudeSdkFacade).getSessionInfo).mockResolvedValueOnce({
      sessionId: SESSION_ID, cwd: "/another-workspace", summary: "", customTitle: "Renamed", lastModified: 2,
    });
    await expect(handle.reconcileAction({
      applicationOperationId: "unknown-rename", action: "rename", title: "Renamed",
    })).rejects.toMatchObject({ backendCode: "claude_session_identity_mismatch" });
    expect(provider.sdk.renameSession).toHaveBeenCalledOnce();
    await handle.close();
  });
});

describe("Claude retained remote handle recovery", () => {
  it.each([false, true])(
    "preserves service-owned CLI sessions across carrier loss: %s",
    async (persistent) => {
      const provider = fixture();
      let loseCarrier!: () => void;
      const agentToolCliClosed = new Promise<void>((resolve) => {
        loseCarrier = resolve;
      });
      const release = vi.fn();
      const retained = retainedRuntime(provider, []);
      const { handle } = createHandle(provider, release, {
        ...(persistent ? { runtimeClient: retained.runtime } : {}),
        agentToolCliClosed,
        agentToolCli: {
          availability: "available",
          endpoint: "unix:///tmp/retained-sedes.sock",
          executableDirectory: "/provider/bin",
          inheritedPath: "/usr/bin",
        },
      });
      await handle.establishProjection({
        signal: new AbortController().signal,
      });
      expect(provider.options().env?.SEDES_AGENT_TOOL_ENDPOINT).toBe(
        "unix:///tmp/retained-sedes.sock",
      );
      const events: BackendConversationEvent[] = [];
      handle.subscribe((event) => events.push(event));
      loseCarrier();
      await agentToolCliClosed;
      if (persistent) {
        provider.messages.push({
          type: "user",
          uuid: OPERATION_ID,
          session_id: SESSION_ID,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: "Output after carrier replacement",
          },
        } as SDKMessage);
        await vi.waitFor(() =>
          expect(events.some((event) => event.type === "turn_started")).toBe(
            true,
          ),
        );
        expect(release).not.toHaveBeenCalled();
        expect(provider.controls.close).not.toHaveBeenCalled();
        // Genuine runtime loss still closes the service-owned attachment.
        provider.messages.close();
      }
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
      await expect(handle.history({ limit: 10 })).rejects.toMatchObject({
        backendCode: "claude_handle_closed",
      });
      await handle.close();
    },
  );

  it("does not count a persisted terminal result again when its acknowledgement was lost", async () => {
    const settings = repository();
    const user = {
      type: "user",
      uuid: OPERATION_ID,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      message: { role: "user", content: "Retained request" },
    } as SDKMessage;
    const result = {
      type: "result",
      subtype: "success",
      uuid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      session_id: SESSION_ID,
      is_error: false,
      num_turns: 1,
      modelUsage: {
        "claude-sonnet-5": {
          inputTokens: 4,
          outputTokens: 5,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
    } as unknown as SDKMessage;
    const firstProvider = fixture();
    const firstRuntime = retainedRuntime(firstProvider, [user, result]);
    const first = createHandle(firstProvider, vi.fn(), {
      settings,
      runtimeClient: firstRuntime.runtime,
    }).handle;
    await first.establishProjection({ signal: new AbortController().signal });
    const usage = await first.usage();
    expect(usage).not.toHaveProperty("tokens");
    expect(usage.counters).not.toHaveProperty("requests");
    await first.close();
    const replacementProvider = fixture();
    const replacementRuntime = retainedRuntime(replacementProvider, [
      user,
      result,
    ]);
    const replacement = createHandle(replacementProvider, vi.fn(), {
      settings,
      runtimeClient: replacementRuntime.runtime,
      initialMessages: [{ ...user, parent_agent_id: null } as SessionMessage],
    }).handle;
    const projection = await replacement.establishProjection({
      signal: new AbortController().signal,
    });
    expect(projection.snapshot.runState).toBe("idle");
    expect(await replacement.usage()).toEqual(usage);
    await replacement.close();
  });

  it("hydrates native history before retained input and streaming replay without changing active effort", async () => {
    const provider = fixture();
    const historicalUser = {
      type: "user",
      uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      parent_agent_id: null,
      message: { role: "user", content: "Previous turn" },
    } as SessionMessage;
    const retainedInput = {
      type: "user",
      uuid: OPERATION_ID,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      message: { role: "user", content: "Exact retained input" },
    } as SDKMessage;
    const replay = [
      retainedInput,
      {
        type: "stream_event",
        uuid: crypto.randomUUID(),
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        event: { type: "message_start", message: { id: "retained-assistant" } },
      },
      {
        type: "stream_event",
        uuid: crypto.randomUUID(),
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "Still " },
        },
      },
      {
        type: "stream_event",
        uuid: crypto.randomUUID(),
        session_id: SESSION_ID,
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "working remotely" },
        },
      },
    ] as SDKMessage[];
    const retained = retainedRuntime(provider, replay, "high");
    const onEffortEvidence = vi.fn();
    const { handle } = createHandle(provider, vi.fn(), {
      runtimeClient: retained.runtime,
      onEffortEvidence,
      initialMessages: [historicalUser],
    });
    const projection = await handle.establishProjection({
      signal: new AbortController().signal,
    });
    expect(projection.snapshot.runState).toBe("running");
    expect(projection.snapshot.orderedBackendTurnIds).toHaveLength(2);
    const active = projection.snapshot.activeBackendTurnId!;
    expect(active).toBe(projection.snapshot.orderedBackendTurnIds[1]);
    expect(Object.values(projection.snapshot.itemsById)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          semanticKind: "assistant_message",
          status: "streaming",
          backendTurnId: active,
          markdown: { text: "Still working remotely" },
        }),
        expect.objectContaining({
          semanticKind: "user_message",
          deliveryOperationId: OPERATION_ID,
        }),
      ]),
    );
    expect(provider.controls.applyFlagSettings).not.toHaveBeenCalled();
    expect(onEffortEvidence).toHaveBeenCalledWith({
      generation: 1,
      effort: "high",
      source: "setter",
    });
    await handle.close();
  });

  it("detaches before local permission settlement and reopens the retained request on a replacement handle", async () => {
    const settings = repository();
    const firstProvider = fixture();
    const firstRuntime = retainedRuntime(firstProvider, []);
    const first = createHandle(firstProvider, vi.fn(), {
      settings,
      runtimeClient: firstRuntime.runtime,
    }).handle;
    await first.establishProjection({ signal: new AbortController().signal });
    const firstPermission = firstRuntime.permission();
    await first.close();
    await expect(firstPermission).resolves.toBeUndefined();

    const replacementProvider = fixture();
    const replacementRuntime = retainedRuntime(replacementProvider, []);
    const replacement = createHandle(replacementProvider, vi.fn(), {
      settings,
      runtimeClient: replacementRuntime.runtime,
    }).handle;
    await replacement.establishProjection({
      signal: new AbortController().signal,
    });
    const pendingPermission = replacementRuntime.permission();
    const projection = await replacement.establishProjection({
      signal: new AbortController().signal,
    });
    const events: BackendConversationEvent[] = [];
    projection.subscribeFromNext(({ event }) => events.push(event));
    const opened = events.find((event) => event.type === "interaction_opened");
    expect(opened?.type).toBe("interaction_opened");
    if (opened?.type !== "interaction_opened")
      throw new Error("permission_not_replayed");
    await replacement.respond({
      applicationOperationId: OPERATION_ID,
      kind: "decision",
      interactionId: opened.interaction.backendInteractionId,
      selectedActionId: "allow_once",
    });
    await expect(pendingPermission).resolves.toMatchObject({
      behavior: "allow",
    });
    await replacement.close();
  });
});


describe("Claude outstanding background activity and subagent bookends", () => {
  const native = (type: "user" | "assistant", uuid: string, content: unknown): SessionMessage => ({
    type, uuid, session_id: SESSION_ID, parent_tool_use_id: null, parent_agent_id: null,
    message: { role: type, content },
  });
  const initialMessages = [
    native("user", OPERATION_ID, "Start a background subagent"),
    native("assistant", "40000000-0000-4000-8000-000000000001", [{
      type: "tool_use", id: "agent-launch", name: "Agent",
      input: { description: "Sleep 20 seconds test", prompt: "Sleep and report back", run_in_background: true },
    }]),
    native("user", "40000000-0000-4000-8000-000000000002", [{
      type: "tool_result", tool_use_id: "agent-launch", content: "Async agent launched successfully. Child content must not replace the launch.",
    }]),
  ];
  const finalMessage = native("assistant", "40000000-0000-4000-8000-000000000003", [{ type: "text", text: "I will report back." }]);
  const system = (body: Record<string, unknown>): SDKMessage => ({ type: "system", uuid: crypto.randomUUID(), session_id: SESSION_ID, ...body }) as SDKMessage;
  const started = () => system({ subtype: "task_started", task_id: "child", tool_use_id: "agent-launch",
    task_type: "local_agent", description: "Sleep 20 seconds test", is_backgrounded: true });
  const inventory = (tasks: unknown[]) => system({ subtype: "background_tasks_changed", tasks });
  const snapshot = async (handle: ClaudeConversationHandle) => (await handle.establishProjection({ signal: new AbortController().signal })).snapshot;

  it("projects a verified fork child's notice and registers its copied turns as inherited usage", async () => {
    const orphan = { ...native("user", "40000000-0000-4000-8000-000000000009",
      "<task-notification>\n<task-id>child</task-id>\n<status>failed</status>\n<summary>Background agent didn't finish</summary>\n</task-notification>"),
      origin: { kind: "task-notification" } } as SessionMessage;
    const messages = [...initialMessages, finalMessage, orphan] as SessionMessage[];
    const settings = repository();
    const childTurns = projectClaudeHistory(messages).usageTurns.map(({ backendTurnId }) => backendTurnId);
    const inheritedTurns = childTurns.map((backendTurnId, index) => ({ backendTurnId, sourceBackendTurnId: `source-turn-${index}` }));
    settings.recordForkChild({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, {
      childApplicationThreadId: BINDING.applicationThreadId, childNativeSessionId: SESSION_ID, forkOperationId: "fork-operation",
      inheritedTurns, omittedTasks: [{ nativeMessageUuid: orphan.uuid, nativeTaskId: "child" }], now: 5 });
    const registered: unknown[] = [];
    const usage: UsageSink = { enabled: true, findSubagent: () => null, listSubagentRoots: () => ({ bindings: [], nextCursor: null }),
      listSubagents: () => [], open: () => ({ registerTurns: (_turns, inherited) => { registered.push(inherited); },
        capture: () => true, gap: () => {}, reconcile: () => true, seal: () => {} }) };
    const { handle } = createHandle(fixture(), vi.fn(), { settings, usage, resumeSession: true, initialMessages: messages });
    const projected = await snapshot(handle);
    const notices = Object.values(projected.itemsById).filter(item => item.semanticKind === "notice");
    expect(notices).toEqual([expect.objectContaining({ backendTurnId: childTurns[0], tone: "warning" })]);
    expect(registered).toContainEqual({ forkOperationId: "fork-operation", turns: inheritedTurns });
    await handle.close();
  });

  it("withholds forking while Claude reports background work or its own activity, and says why", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: [...initialMessages, finalMessage] });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const branching: BackendCapabilityDocument["branching"][] = [];
    established.subscribeFromNext(({ event }) => {
      if (event.type === "capabilities_changed") branching.push(event.capabilities.branching);
    });
    await expect(handle.backendCapabilities()).resolves.toMatchObject({ branching: { availability: "available" } });
    provider.messages.push(inventory([{ task_id: "child", task_type: "local_agent", description: "Sleep" },
      { task_id: "shell", task_type: "local_bash", description: "Sleep" }]));
    await vi.waitFor(() => expect(branching.at(-1)).toEqual({ availability: "unavailable", reason: { text:
      "Claude has 2 background tasks running in this thread. Fork after they finish; running background work cannot be carried into a fork." } }));
    // An unchanged blocker does not republish capabilities.
    const published = branching.length;
    provider.messages.push(inventory([{ task_id: "child", task_type: "local_agent", description: "Sleep" },
      { task_id: "shell", task_type: "local_bash", description: "Still sleeping" }]));
    provider.messages.push(started());
    provider.messages.push(inventory([]));
    await vi.waitFor(() => expect(branching.at(-1)).toMatchObject({ availability: "unavailable",
      reason: { text: "A background task's result is still being recorded. Fork again in a moment." } }));
    expect(branching).toHaveLength(published + 1);
    provider.messages.push(system({ subtype: "task_notification", task_id: "child", tool_use_id: "agent-launch",
      status: "completed", output_file: "/private", summary: "Finished" }));
    await vi.waitFor(() => expect(branching.at(-1)).toMatchObject({ availability: "available" }));
    provider.messages.push(system({ subtype: "session_state_changed", state: "running" }));
    await vi.waitFor(() => expect(branching.at(-1)).toEqual({ availability: "unavailable", reason: { text:
      "Claude is still working in this thread. Fork after it is idle." } }));
    provider.messages.push(system({ subtype: "session_state_changed", state: "idle" }));
    await vi.waitFor(() => expect(branching.at(-1)).toMatchObject({ availability: "available" }));
    await handle.close();
  });

  it("keeps provider task notifications hidden live and after reopening while retaining the assistant response and outcome row", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: [...initialMessages, finalMessage] });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    provider.messages.push(started());
    provider.messages.push(system({ subtype: "task_notification", task_id: "child", tool_use_id: "agent-launch",
      status: "completed", output_file: "/private", summary: "Finished" }));
    await vi.waitFor(() => expect(events.some(event => event.type === "item_completed" && event.item.semanticKind === "collaboration")).toBe(true));
    events.length = 0;
    const notification = { ...native("user", "40000000-0000-4000-8000-000000000004",
      "<task-notification>\n<task-id>child</task-id>\n<status>completed</status>\n</task-notification>"), origin: { kind: "task-notification" } };
    provider.messages.push(notification as SDKMessage);
    await vi.waitFor(() => expect(events.some(event => event.type === "usage_changed")).toBe(true));
    expect((await snapshot(handle)).runState).toBe("idle");
    const response = native("assistant", "40000000-0000-4000-8000-000000000005", "The subagent finished.");
    provider.messages.push(response as SDKMessage);
    await vi.waitFor(async () => expect(JSON.stringify(await snapshot(handle))).toContain("The subagent finished."));
    const live = await snapshot(handle);
    expect(JSON.stringify(live)).not.toContain("<task-notification>");
    expect(Object.values(live.itemsById).filter(item => item.semanticKind === "collaboration")).toHaveLength(2);
    await handle.close();
    const reopened = createHandle(fixture(), vi.fn(), { settings, resumeSession: true,
      initialMessages: [...initialMessages, finalMessage, notification, response] }).handle;
    const restored = await snapshot(reopened);
    expect(restored.orderedBackendTurnIds).toEqual(live.orderedBackendTurnIds);
    expect(restored.itemsById).toEqual(live.itemsById);
    expect(restored.runState).toBe("idle");
    await reopened.close();
  });

  it("names each background task a resumed query reports its previous process left unfinished, and only those", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    // The previous query started this agent; its launch receipt persists.
    provider.messages.push(started());
    await vi.waitFor(() => expect(settings.listTaskLifecycleReceipts({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
      BINDING.applicationThreadId, SESSION_ID)).toHaveLength(1));
    await handle.close();
    const provider2 = fixture();
    const resumed = createHandle(provider2, vi.fn(), { settings, resumeSession: true, initialMessages });
    const reopened = await resumed.handle.establishProjection({ signal: new AbortController().signal });
    events.length = 0;
    reopened.subscribeFromNext(({ event }) => events.push(event));
    const notification = (body: Record<string, unknown>) => system({ subtype: "task_notification", output_file: "/private", summary: "Private summary text", ...body });
    // A resumed Claude stops or fails the work the previous process left.
    provider2.messages.push(notification({ task_id: "child", status: "stopped" }));
    provider2.messages.push(notification({ task_id: "unrecorded-shell", status: "failed" }));
    // Work this query started and stopped, and ordinary completion, are not orphans.
    provider2.messages.push(system({ subtype: "task_started", task_id: "own", task_type: "local_bash", description: "Own work" }));
    provider2.messages.push(notification({ task_id: "own", status: "stopped" }));
    provider2.messages.push(notification({ task_id: "finished-late", status: "completed" }));
    // An in-process worker restart says so explicitly, even on a reattachment.
    provider2.messages.push(notification({ task_id: "restarted", status: "stopped", reason: "worker_restart" }));
    await vi.waitFor(() => expect(events.filter(event => event.type === "notice")).toHaveLength(3));
    await new Promise(resolve => setTimeout(resolve, 20));
    const notices = events.flatMap(event => event.type === "notice" ? [event.notice] : []);
    const text = (task: string) => `Background task ${task} did not finish before the previous Claude session ended, and its result was not reported. Claude may restart it; check its output before relying on it.`;
    expect(notices.map(notice => [notice.tone, notice.message.text])).toEqual([
      ["warning", text('"Sleep 20 seconds test"')], ["warning", text("unrecorded-shell")], ["warning", text("restarted")],
    ]);
    expect(JSON.stringify(notices)).not.toContain("Private summary text");
    await resumed.handle.close();
  });

  it.each(["completed", "failed", "stopped"] as const)("keeps Send independent and persists exactly one %s bookend across reopen", async status => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages, claudeRunning: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    provider.messages.push(inventory([
      { task_id: "child", task_type: "local_agent", description: "Sleep 20 seconds test" },
      { task_id: "shell", task_type: "local_bash", description: "Sleep 10 seconds" },
      { task_id: "ambient", task_type: "local_agent", description: "Watcher", ambient: true },
    ]));
    provider.messages.push(started());
    provider.messages.push(finalMessage as unknown as SDKMessage);
    provider.messages.push({ type: "result", subtype: "success", result: "I will report back.",
      num_turns: 1, stop_reason: "end_turn", duration_ms: 1, duration_api_ms: 1,
      is_error: false, total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [],
      uuid: crypto.randomUUID(), session_id: SESSION_ID,
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(events).toContainEqual({ type: "run_state_changed", state: "idle" }));
    const active = await snapshot(handle);
    expect(active).toMatchObject({ runState: "idle", backgroundActivity: { state: "known", agents: 1, commands: 1, other: 0 } });
    expect(Object.values(active.itemsById).filter(item => item.semanticKind === "collaboration")).toMatchObject([
      { action: "spawn", summary: { text: "Started subagent · Sleep 20 seconds test" }, status: "completed" },
    ]);
    // Replacement levels can precede edge notifications; the edge must never
    // add a stale task back or erase the unrelated running shell.
    provider.messages.push(inventory([{ task_id: "shell", task_type: "local_bash", description: "Sleep 10 seconds" }]));
    const completion = system({ subtype: "task_notification", task_id: "child", tool_use_id: "agent-launch",
      status, output_file: "/private/child-transcript", summary: "Private child text should not be displayed" });
    provider.messages.push(completion);
    provider.messages.push(completion);
    await vi.waitFor(async () => {
      const page = await handle.history({ limit: 10 });
      expect(Object.values(page.itemsById).filter(item => item.semanticKind === "collaboration")).toHaveLength(2);
    });
    const completed = await snapshot(handle);
    expect(completed.backgroundActivity).toMatchObject({ state: "known", agents: 0, commands: 1 });
    const rows = Object.values(completed.itemsById).filter(item => item.semanticKind === "collaboration");
    expect(rows[1]).toMatchObject({ summary: { text: `Subagent ${status} · Sleep 20 seconds test` },
      status: status === "stopped" ? "interrupted" : status });
    expect(JSON.stringify(rows)).not.toContain("Private child text");
    expect(events.filter(event => event.type === "turn_completed")).toHaveLength(1);
    // The next ordinary submission remains legal while the command runs.
    const submission = handle.submit({ applicationOperationId: "99999999-9999-4999-8999-999999999999",
      mutationId: "next", source: { kind: "user" }, reconciliationToken: "next", text: "Next message",
      contextExcerpts: [], attachments: [], taskContexts: [] });
    const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(prompt.value as SDKMessage);
    await expect(submission).resolves.toMatchObject({ accepted: true });
    await handle.close();
    const reopened = createHandle(fixture(), vi.fn(), { settings, initialMessages: [...initialMessages, finalMessage], resumeSession: true }).handle;
    const recovered = await snapshot(reopened);
    expect(recovered.backgroundActivity).toMatchObject({ state: "known", agents: 0, commands: 0 });
    expect(Object.values(recovered.itemsById).filter(item => item.semanticKind === "collaboration")).toEqual(rows);
    await reopened.close();
  });

  it.each([
    { terminalEvent: "task_updated", is_backgrounded: true },
    { terminalEvent: "task_notification", is_backgrounded: true },
    { terminalEvent: "task_updated", is_backgrounded: false },
    { terminalEvent: "task_notification", is_backgrounded: false },
  ])("holds idle retirement until durable $terminalEvent with initially backgrounded=$is_backgrounded", async ({ terminalEvent, is_backgrounded }) => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: [...initialMessages, finalMessage] });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const observed: { blocked: boolean; terminal: string | null | undefined }[] = [];
    established.subscribeFromNext(({ event }) => {
      if (event.type === "background_activity_changed") observed.push({ blocked: handle.retirementBlocked,
        terminal: settings.listTaskLifecycleReceipts({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId, SESSION_ID)[0]?.terminalStatus });
    });
    provider.messages.push(inventory([{ task_id: "child", task_type: "local_agent", description: "Sleep" }]));
    provider.messages.push({ ...started(), is_backgrounded } as SDKMessage);
    if (!is_backgrounded) provider.messages.push(system({ subtype: "task_updated", task_id: "child", patch: { is_backgrounded: true } }));
    provider.messages.push(inventory([]));
    await vi.waitFor(() => expect(handle.retirementBlocked).toBe(true));
    expect(observed.at(-1)).toMatchObject({ blocked: true });
    provider.messages.push(terminalEvent === "task_updated"
      ? system({ subtype: "task_updated", task_id: "child", patch: { status: "completed" } })
      : system({ subtype: "task_notification", task_id: "child", tool_use_id: "agent-launch", status: "completed", output_file: "/private", summary: "Done" }));
    await vi.waitFor(() => expect(handle.retirementBlocked).toBe(false));
    expect(observed.at(-1)).toEqual({ blocked: false, terminal: "completed" });
    expect((await snapshot(handle)).backgroundActivity).toEqual({ state: "known", agents: 0, commands: 0, other: 0 });
    await handle.close();
  });

  it("invalidates loaded historical pages when a child finishes outside the latest window", async () => {
    const settings = repository();
    settings.writeTaskStarted({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId, SESSION_ID,
      { nativeTaskId: "child", nativeToolUseId: "agent-launch", description: "Sleep 20 seconds test", now: 1 });
    const messages = [...initialMessages, finalMessage, ...Array.from({ length: 15 }, (_, index) => [
      native("user", `51000000-0000-4000-8000-${String(index * 2).padStart(12, "0")}`, `Later prompt ${index}`),
      native("assistant", `51000000-0000-4000-8000-${String(index * 2 + 1).padStart(12, "0")}`, [{ type: "text", text: `Later answer ${index}` }]),
    ]).flat()];
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { settings, initialMessages: messages });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    expect(JSON.stringify(established.snapshot)).not.toContain("Sleep 20 seconds test");
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    provider.messages.push(system({ subtype: "task_notification", task_id: "child", tool_use_id: "agent-launch",
      status: "completed", output_file: "/private", summary: "Done" }));
    await vi.waitFor(() => expect(events).toContainEqual({ type: "resnapshot_required", reason: "history_changed" }));
    const historical = await handle.history({ limit: 100 });
    expect(Object.values(historical.itemsById)).toContainEqual(expect.objectContaining({
      semanticKind: "collaboration", summary: { text: "Subagent completed · Sleep 20 seconds test" },
    }));
    expect(events.some(event => event.type === "turn_completed")).toBe(false);
    await handle.close();
  });

  it("projects foreground task_updated completion and ignores unknown task evidence", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: [...initialMessages, finalMessage] });
    await snapshot(handle);
    provider.messages.push(started());
    provider.messages.push(system({ subtype: "task_updated", task_id: "unrelated", patch: { status: "completed" } }));
    provider.messages.push(system({ subtype: "task_updated", task_id: "child", patch: { status: "completed" } }));
    await vi.waitFor(async () => expect(Object.values((await handle.history({ limit: 10 })).itemsById).filter(item => item.semanticKind === "collaboration")).toHaveLength(2));
    expect((await snapshot(handle)).backgroundActivity).toMatchObject({ agents: 0, commands: 0 });
    await handle.close();
  });
});


describe("Claude asynchronous send admission", () => {
  const input = {
    applicationOperationId: OPERATION_ID, mutationId: "mutation-admission",
    source: { kind: "user" as const }, reconciliationToken: "admission-reconciliation",
    text: "follow up", contextExcerpts: [], attachments: [], taskContexts: [],
  };

  it("preserves a busy refusal as not sent and keeps the handle connected", async () => {
    const provider = fixture(); const retained = retainedRuntime(provider, []);
    const create = retained.runtime.createSession.bind(retained.runtime);
    vi.spyOn(retained.runtime, "createSession").mockImplementation(options => {
      const session = create(options);
      session.send = async () => {
        await options.onMessage({ type: "stream_event", uuid: "33333333-3333-4333-8333-333333333333",
          session_id: SESSION_ID, parent_tool_use_id: null,
          event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "older turn output" } },
        });
        throw new BackendError({
          category: "invalid_state", retryable: true, crossedSubmissionBoundary: false,
          backendCode: "claude_persistent_query_busy", safeMessage: "Still working",
        });
      };
      return session;
    });
    const release = vi.fn();
    const { handle } = createHandle(provider, release, { runtimeClient: retained.runtime });
    await handle.establishProjection({ signal: new AbortController().signal });
    await expect(handle.submit(input)).rejects.toMatchObject({
      category: "invalid_state", crossedSubmissionBoundary: false,
    });
    const projection = await handle.establishProjection({ signal: new AbortController().signal });
    expect(projection.snapshot.runState).toBe("running");
    expect(JSON.stringify(projection.snapshot)).not.toContain(input.text);
    expect(release).not.toHaveBeenCalled();
    await handle.close();
  });

  it("does not reactivate older work when its terminal result races a busy refusal", async () => {
    const provider = fixture(); const retained = retainedRuntime(provider, []);
    const oldId = "44444444-4444-4444-8444-444444444444";
    const initialMessages = [
      { type: "user", uuid: oldId, session_id: SESSION_ID, parent_tool_use_id: null, parent_agent_id: null,
        message: { role: "user", content: "older request" } },
      { type: "assistant", uuid: "55555555-5555-4555-8555-555555555555", session_id: SESSION_ID, parent_tool_use_id: null, parent_agent_id: null,
        message: { role: "assistant", content: [{ type: "text", text: "older answer" }], stop_reason: "end_turn" } },
    ] as SessionMessage[];
    const create = retained.runtime.createSession.bind(retained.runtime);
    vi.spyOn(retained.runtime, "createSession").mockImplementation(options => {
      const session = create(options);
      session.send = async () => {
        await options.onMessage({ type: "result", subtype: "success", session_id: SESSION_ID,
          uuid: "66666666-6666-4666-8666-666666666666", user_message_uuid: oldId,
          result: "older answer", num_turns: 1, is_error: false,
          modelUsage: {}, usage: {}, permission_denials: [],
        } as unknown as SDKMessage);
        throw new BackendError({ category: "invalid_state", retryable: true,
          crossedSubmissionBoundary: false, backendCode: "claude_persistent_query_busy", safeMessage: "Busy" });
      };
      return session;
    });
    const { handle } = createHandle(provider, vi.fn(), { runtimeClient: retained.runtime, initialMessages });
    await handle.establishProjection({ signal: new AbortController().signal });
    await expect(handle.submit(input)).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    const projection = await handle.establishProjection({ signal: new AbortController().signal });
    expect(projection.snapshot.runState).toBe("idle");
    expect(JSON.stringify(projection.snapshot)).not.toContain(input.text);
    await handle.close();
  });

  it("accepts a persisted ordinary input after the acknowledgment budget without waiting for first model output", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    vi.useFakeTimers();
    try {
      const submitted = handle.submit(input);
      const native = await provider.prompt()[Symbol.asyncIterator]().next();
      provider.sdk.getSessionMessages.mockResolvedValue([{ ...native.value, parent_agent_id: null } as SessionMessage]);
      await vi.advanceTimersByTimeAsync(30_001);
      await expect(submitted).resolves.toMatchObject({ accepted: true, completionCorrelation: OPERATION_ID });
      const snapshot = (await handle.establishProjection({ signal: new AbortController().signal })).snapshot;
      expect(snapshot.runState).toBe("running");
      expect(Object.values(snapshot.itemsById).filter(item => item.semanticKind === "user_message")).toHaveLength(1);
      await expect(handle.submit(input)).resolves.toMatchObject({ accepted: true });
      expect(provider.controls.setModel).not.toHaveBeenCalled();
      expect(provider.sdk.getSessionMessages).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); await handle.close(); }
  });

  it.each(["missing", "unavailable", "wrong-session", "stalled"] as const)("keeps %s history uncertain and accepts later exact native input evidence without a resend", async history => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    vi.useFakeTimers();
    try {
      const submitted = expect(handle.submit(input)).rejects.toMatchObject({ category: "submission_unknown", crossedSubmissionBoundary: true });
      const native = await provider.prompt()[Symbol.asyncIterator]().next();
      if (history === "unavailable") provider.sdk.getSessionMessages.mockRejectedValue(new Error("temporary_history_failure"));
      if (history === "wrong-session") provider.sdk.getSessionMessages.mockResolvedValue([{ ...native.value, session_id: crypto.randomUUID(), parent_agent_id: null } as SessionMessage]);
      if (history === "stalled") provider.sdk.getSessionMessages.mockImplementation(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(35_001);
      await submitted;
      expect(handle.retirementBlocked).toBe(true);
      await expect(handle.submit(input)).rejects.toMatchObject({ category: "submission_unknown" });
      vi.useRealTimers();
      provider.messages.push({ type: "result", subtype: "success", uuid: crypto.randomUUID(), session_id: SESSION_ID,
        user_message_uuid: OPERATION_ID, user_message_uuids: [OPERATION_ID], num_turns: 1, terminal_reason: "completed",
        result: "Late response", is_error: false, usage: {}, modelUsage: {}, permission_denials: [] } as unknown as SDKMessage);
      await vi.waitFor(async () => expect(await handle.submit(input)).toMatchObject({ accepted: true }));
      const snapshot = (await handle.establishProjection({ signal: new AbortController().signal })).snapshot;
      expect(snapshot.runState).toBe("idle");
      expect(Object.values(snapshot.itemsById).filter(item => item.semanticKind === "user_message")).toHaveLength(1);
      expect(handle.retirementBlocked).toBe(false);
      expect(provider.controls.setModel).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); await handle.close(); }
  });

  it("clears an ordinary timed-out waiter only with exact non-admission proof and admits one explicit retry", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    const nativeInputs = provider.prompt()[Symbol.asyncIterator]();
    vi.useFakeTimers();
    try {
      const submitted = expect(handle.submit(input)).rejects.toMatchObject({ category: "submission_unknown" });
      expect((await nativeInputs.next()).value?.uuid).toBe(OPERATION_ID);
      await vi.advanceTimersByTimeAsync(30_001);
      await submitted;
      expect(handle.retirementBlocked).toBe(true);
      await expect(handle.submit(input)).rejects.toMatchObject({ category: "submission_unknown" });
      expect(provider.controls.setModel).not.toHaveBeenCalled();
      expect(handle.forgetProvenUnsentSubmission(OPERATION_ID)).toBe(true);
      expect(handle.retirementBlocked).toBe(false);
      const retried = handle.submit(input);
      const retryNative = await nativeInputs.next();
      expect(retryNative.value?.uuid).toBe(OPERATION_ID);
      vi.useRealTimers();
      provider.messages.push(retryNative.value!);
      await expect(retried).resolves.toMatchObject({ accepted: true });
      await expect(handle.submit(input)).resolves.toMatchObject({ accepted: true });
      expect(handle.forgetProvenUnsentSubmission(OPERATION_ID)).toBe(false);
      expect(provider.controls.setModel).not.toHaveBeenCalled();
      await handle.close();
      expect(await nativeInputs.next()).toMatchObject({ done: true });
    } finally { vi.useRealTimers(); await handle.close(); }
  });

  it("bounds the send RPC itself and keeps a missing response uncertain", async () => {
    const provider = fixture(); const retained = retainedRuntime(provider, []);
    const create = retained.runtime.createSession.bind(retained.runtime);
    vi.spyOn(retained.runtime, "createSession").mockImplementation(options => {
      const session = create(options);
      session.send = () => new Promise<void>(() => {});
      return session;
    });
    const { handle } = createHandle(provider, vi.fn(), { runtimeClient: retained.runtime });
    await handle.establishProjection({ signal: new AbortController().signal });
    vi.useFakeTimers();
    try {
      const pending = expect(handle.submit(input)).rejects.toMatchObject({
        category: "submission_unknown", crossedSubmissionBoundary: true,
        backendCode: "claude_submission_acknowledgement_timeout",
      });
      await vi.advanceTimersByTimeAsync(30_001);
      await pending;
    } finally { vi.useRealTimers(); await handle.close(); }
  });
});

describe("Claude conversation-scoped native next delivery", () => {
  const steerId = "77777777-7777-4777-8777-777777777777";
  const steerInput = {
    applicationOperationId: steerId, mutationId: "steer-native-next", reconciliationToken: "next-receipt",
    target: { kind: "conversation" as const }, text: "Use the revised approach", contextExcerpts: [], taskContexts: [], attachments: [],
  };
  const initialUser = { type: "user", uuid: OPERATION_ID, session_id: SESSION_ID,
    parent_tool_use_id: null, parent_agent_id: null, message: { role: "user", content: "Original request" } } as SessionMessage;
  const snapshot = async (handle: ClaudeConversationHandle) => (await handle.establishProjection({ signal: new AbortController().signal })).snapshot;
  const result = (ids: string[]) => ({ type: "result", subtype: "success", uuid: crypto.randomUUID(), session_id: SESSION_ID,
    user_message_uuid: ids.at(-1), user_message_uuids: ids, terminal_reason: "completed", num_turns: 1,
    result: "Done", is_error: false, usage: {}, modelUsage: {}, permission_denials: [] }) as unknown as SDKMessage;
  const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
  /** The identity-bearing shape the application compares across live and reload. */
  const identities = (value: Awaited<ReturnType<typeof snapshot>>) => value.orderedBackendTurnIds.map(id => ({
    id, status: value.turnsById[id]!.status, completionCorrelations: value.turnsById[id]!.completionCorrelations,
    items: value.turnsById[id]!.orderedBackendItemIds.map(itemId => {
      const { backendItemId, backendTurnId, sourceOrder, semanticKind } = value.itemsById[itemId]!;
      return { backendItemId, backendTurnId, sourceOrder, semanticKind };
    }),
  }));

  /** A local turn this attachment submitted, which Claude has started. */
  async function startedTurn(text = "Original request") {
    const provider = fixture();
    const created = createHandle(provider);
    const established = await created.handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const input = provider.prompt()[Symbol.asyncIterator]();
    const submitted = created.handle.submit({ applicationOperationId: OPERATION_ID, mutationId: "original-turn",
      reconciliationToken: "original-receipt", source: { kind: "user" }, text, contextExcerpts: [], taskContexts: [], attachments: [] });
    expect((await input.next()).value).toMatchObject({ uuid: OPERATION_ID });
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "queued"));
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "started"));
    await submitted;
    const turnId = (await snapshot(created.handle)).activeBackendTurnId!;
    return { ...created, provider, events, input, turnId };
  }

  it("can dispatch an admitted conversation Steer after the previous turn has settled", async () => {
    const { handle, provider, input } = await startedTurn();
    provider.messages.push(result([OPERATION_ID]));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    expect(handle.supportsSettledConversationSteer).toBe(true);
    await expect(handle.steer(steerInput)).resolves.toMatchObject({ status: "pending_materialization" });
    expect((await input.next()).value).toMatchObject({ uuid: steerId, priority: "next" });
    provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
    await vi.waitFor(async () => {
      const next = await snapshot(handle);
      expect(next.orderedBackendTurnIds).toHaveLength(2);
      expect(next.turnsById[next.activeBackendTurnId!]!.completionCorrelations).toEqual([steerId]);
    });
    await handle.close();
  });

  it("can retry the same Steer when a local submission record becomes available", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider);
    await snapshot(handle);
    const input = provider.prompt()[Symbol.asyncIterator]();
    const first = crypto.randomUUID();
    for (let index = 0; index < 1_024; index++) {
      const id = index === 0 ? first : crypto.randomUUID();
      await handle.steer({ ...steerInput, applicationOperationId: id, mutationId: id, reconciliationToken: id });
      expect((await input.next()).value.uuid).toBe(id);
    }
    await expect(handle.steer(steerInput)).rejects.toMatchObject({
      crossedSubmissionBoundary: false, delivery: "not_sent", steerRejectionReason: "queue_fallback_available",
      retryable: true, steerRetryAvailable: true,
    });
    expect(handle.hasUnconfirmedSubmission(steerId)).toBe(false);
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).has(steerId)).toBe(false);
    provider.messages.push(nativeFrames.lifecycle(first, "started"));
    await vi.waitFor(() => expect(handle.hasUnconfirmedSubmission(first)).toBe(false));
    await expect(handle.steer(steerInput)).resolves.toMatchObject({ status: "pending_materialization" });
    expect((await input.next()).value.uuid).toBe(steerId);
    await handle.close();
  });

  it("ignores explicitly child-owned output without requesting a parent resnapshot or accepting a queued steer", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: [initialUser], claudeRunning: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    await handle.steer(steerInput);
    await provider.prompt()[Symbol.asyncIterator]().next();
    const baseline = events.length;
    for (const childIdentity of [
      { parent_tool_use_id: "child-agent-launch" },
      { parent_tool_use_id: null, subagent_type: "Explore" },
      { parent_tool_use_id: null, agent_id: "resumed-child-agent" },
    ]) {
      provider.messages.push({ type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, ...childIdentity,
        user_message_uuids: [OPERATION_ID, steerId], supersedes: [OPERATION_ID],
        message: { role: "assistant", content: [{ type: "tool_use", id: "child-read", name: "Read", input: { file_path: "/workspace/child-only" } }], stop_reason: "tool_use", usage: {} },
      } as unknown as SDKMessage);
      provider.messages.push({ type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, ...childIdentity,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "child-read", content: "Child-only output" }] },
      } as unknown as SDKMessage);
      provider.messages.push({ type: "stream_event", uuid: crypto.randomUUID(), session_id: SESSION_ID, ...childIdentity,
        user_message_uuids: [OPERATION_ID, steerId], event: { type: "message_start", message: { id: "child-partial" } },
      } as unknown as SDKMessage);
    }
    // This main-thread inventory is a processing barrier after all child frames.
    provider.messages.push({ type: "system", subtype: "background_tasks_changed", uuid: crypto.randomUUID(),
      session_id: SESSION_ID, tasks: [] } as SDKMessage);
    await vi.waitFor(() => expect(events.slice(baseline).some(event => event.type === "background_activity_changed")).toBe(true));
    expect(events.slice(baseline).map(event => event.type)).toEqual(["background_activity_changed"]);
    expect((await snapshot(handle)).runState).toBe("running");
    expect(JSON.stringify(await snapshot(handle))).not.toContain("Child-only");
    expect(settings.listSteerOperations({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId).get(steerId)).toBeNull();
    expect(await handle.steer(steerInput)).toMatchObject({ status: "pending_materialization" });
    // A malformed main-thread frame still requests a fresh projection.
    provider.messages.push({ type: "assistant", session_id: SESSION_ID, parent_tool_use_id: null,
      message: { role: "assistant", content: [] } } as unknown as SDKMessage);
    await vi.waitFor(() => expect(events).toContainEqual({ type: "resnapshot_required", reason: "ambiguous_correlation" }));
    await handle.close();
  });

  it.each([false, true])("keeps live controls active between assistant/tool blocks until the native result (steered=%s)", async steering => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: [initialUser], claudeRunning: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    if (steering) {
      await handle.steer(steerInput);
      await provider.prompt()[Symbol.asyncIterator]().next();
    }
    const assistant = (content: unknown, stopReason?: string) => ({ type: "assistant", uuid: crypto.randomUUID(),
      session_id: SESSION_ID, parent_tool_use_id: null, message: { role: "assistant", content,
        ...(stopReason ? { stop_reason: stopReason } : {}), usage: {} } }) as SDKMessage;
    const idlePulse = () => provider.messages.push({ type: "system", subtype: "session_state_changed",
      state: "idle", session_id: SESSION_ID, uuid: crypto.randomUUID() } as SDKMessage);
    provider.messages.push(assistant([{ type: "text", text: "Checking a file" }]));
    idlePulse();
    await vi.waitFor(async () => expect(JSON.stringify(await snapshot(handle))).toContain("Checking a file"));
    expect((await snapshot(handle)).runState).toBe("running");
    expect(events.filter(event => event.type === "turn_completed")).toHaveLength(0);
    provider.messages.push(assistant([{ type: "tool_use", id: "active-read", name: "Read", input: { file_path: "/workspace/file" } }], "tool_use"));
    provider.messages.push({ type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "active-read", content: "Read complete" }] } } as SDKMessage);
    idlePulse();
    provider.messages.push(assistant([{ type: "text", text: "Finished reviewing" }], "end_turn"));
    idlePulse();
    await vi.waitFor(async () => expect(JSON.stringify(await snapshot(handle))).toContain("Finished reviewing"));
    expect((await snapshot(handle)).runState).toBe("running");
    expect(events.filter(event => event.type === "turn_completed")).toHaveLength(0);
    expect(events.filter(event => event.type === "run_state_changed" && event.state === "idle")).toHaveLength(0);
    if (steering) expect(await handle.steer(steerInput)).toMatchObject({ status: "pending_materialization" });
    provider.messages.push(result(steering ? [OPERATION_ID, steerId] : [OPERATION_ID]));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    expect(events.filter(event => event.type === "turn_completed")).toHaveLength(1);
    expect(events.filter(event => event.type === "run_state_changed" && event.state === "idle")).toHaveLength(1);
    await handle.close();
  });

  it("does not accept old output, then joins exact consumed UUIDs once and survives reopen", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: [initialUser], claudeRunning: true });
    const initial = await snapshot(handle);
    const originalTurn = initial.orderedBackendTurnIds[0]!;
    const input = provider.prompt()[Symbol.asyncIterator]();
    const admitted = await handle.steer(steerInput);
    expect(admitted).toEqual({ status: "pending_materialization", reconciliationToken: "next-receipt", completionCorrelation: steerId });
    const native = await input.next();
    expect(native.value).toMatchObject({ uuid: steerId, priority: "next" });
    expect(provider.controls.interrupt).not.toHaveBeenCalled();
    expect(provider.controls.setModel).not.toHaveBeenCalled();
    provider.messages.push({ type: "stream_event", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Still original" } } } as SDKMessage);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(JSON.stringify(await snapshot(handle))).not.toContain(steerInput.text);
    expect(await handle.steer(steerInput)).toEqual(admitted);
    provider.messages.push(result([OPERATION_ID, steerId]));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    const settled = await snapshot(handle);
    expect(settled.orderedBackendTurnIds).toEqual([originalTurn]);
    expect(settled.turnsById[originalTurn]!.completionCorrelations).toEqual([OPERATION_ID, steerId]);
    expect(Object.values(settled.itemsById).filter(item => item.semanticKind === "user_message")).toHaveLength(2);
    expect(await handle.steer(steerInput)).toMatchObject({ status: "accepted", backendTurnId: originalTurn });
    expect(handle.forgetProvenUnsentSubmission(steerId)).toBe(false);
    expect(settings.listSteerOperations({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId).get(steerId)).toBe(OPERATION_ID);
    await handle.close();
    const restored = createHandle(fixture(), vi.fn(), { settings, resumeSession: true,
      initialMessages: [initialUser, { ...native.value, parent_agent_id: null } as SessionMessage] }).handle;
    const restoredSnapshot = await snapshot(restored);
    expect(restoredSnapshot.orderedBackendTurnIds).toEqual([originalTurn]);
    expect(restoredSnapshot.turnsById[originalTurn]!.completionCorrelations).toEqual([OPERATION_ID, steerId]);
    expect(restoredSnapshot.runState).toBe("idle");
    await restored.close();
  });

  it("keeps a queued steer pending when the older turn finishes, then observes its new turn", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: [initialUser], claudeRunning: true });
    await snapshot(handle);
    await handle.steer(steerInput);
    const native = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(result([OPERATION_ID]));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    expect(JSON.stringify(await snapshot(handle))).not.toContain(steerInput.text);
    expect(handle.retirementBlocked).toBe(true);
    provider.messages.push(result([steerId]));
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(async () => expect((await snapshot(handle)).orderedBackendTurnIds).toHaveLength(2));
    const settled = await snapshot(handle);
    expect(settled.turnsById[settled.orderedBackendTurnIds[1]!]!.completionCorrelations).toEqual([steerId]);
    expect(native.value.priority).toBe("next");
    await vi.waitFor(() => expect(handle.retirementBlocked).toBe(false));
    await handle.close();
  });

  it("holds an uncertain transport send until consumption and never retries the native input", async () => {
    const provider = fixture(); const runtime = new ClaudeSdkRuntimeAdapter(provider.sdk);
    const create = runtime.createSession.bind(runtime);
    vi.spyOn(runtime, "createSession").mockImplementation(options => {
      const session = create(options); const send = session.send.bind(session);
      session.send = async input => { send(input); throw new Error("transport_response_lost"); };
      return session;
    });
    const { handle } = createHandle(provider, vi.fn(), { runtimeClient: runtime, initialMessages: [initialUser] });
    await snapshot(handle);
    await expect(handle.steer(steerInput)).rejects.toMatchObject({
      category: "submission_unknown", crossedSubmissionBoundary: true, steerRetryAvailable: undefined,
    });
    const native = await provider.prompt()[Symbol.asyncIterator]().next();
    expect(native.value.priority).toBe("next");
    expect(handle.retirementBlocked).toBe(true);
    await expect(handle.steer(steerInput)).rejects.toMatchObject({ category: "submission_unknown" });
    provider.messages.push(result([OPERATION_ID, steerId]));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    expect(handle.retirementBlocked).toBe(false);
    expect(await handle.steer(steerInput)).toMatchObject({ status: "accepted" });
    await handle.close();
  });

  it("removes pre-boundary steering metadata before an ordinary retry reuses the operation UUID", async () => {
    const provider = fixture(); const runtime = new ClaudeSdkRuntimeAdapter(provider.sdk);
    const create = runtime.createSession.bind(runtime);
    vi.spyOn(runtime, "createSession").mockImplementation(options => {
      const session = create(options); const send = session.send.bind(session);
      session.send = input => {
        if (input.priority === "next") throw new BackendError({ category: "invalid_state", retryable: true,
          crossedSubmissionBoundary: false, backendCode: "test_known_refusal", safeMessage: "Not admitted" });
        send(input);
      };
      return session;
    });
    const { handle, settings } = createHandle(provider, vi.fn(), { runtimeClient: runtime });
    await snapshot(handle);
    await expect(handle.steer(steerInput)).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).has(steerId)).toBe(false);
    expect(handle.retirementBlocked).toBe(false);
    const submitted = handle.submit({ ...steerInput, source: { kind: "user" } });
    const native = await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(native.value as SDKMessage);
    await expect(submitted).resolves.toMatchObject({ accepted: true, completionCorrelation: steerId });
    provider.messages.push(result([steerId]));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    const settled = await snapshot(handle);
    expect(Object.values(settled.turnsById).some(turn => turn.completionCorrelations?.includes(steerId))).toBe(true);
    expect(JSON.stringify(settled)).toContain(steerInput.text);
    await handle.close();
  });

  it("ends a lost delivery observation without erasing evidence or silently sending it again", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider);
    await snapshot(handle);
    await handle.steer(steerInput);
    await provider.prompt()[Symbol.asyncIterator]().next();
    expect(handle.hasPendingSubmissionObservation(steerId)).toBe(true);
    expect(handle.hasAdmittedSteer(steerId)).toBe(true);
    expect(handle.retirementBlocked).toBe(true);
    expect(handle.endSubmissionObservation(steerId)).toBe(true);
    expect(handle.hasPendingSubmissionObservation(steerId)).toBe(false);
    expect(handle.hasAdmittedSteer(steerId)).toBe(false);
    expect(handle.retirementBlocked).toBe(false);
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBeNull();
    await expect(handle.steer(steerInput)).rejects.toMatchObject({ category: "submission_unknown", crossedSubmissionBoundary: true });
    // A late exact consumption stamp remains authoritative despite the loss.
    provider.messages.push(result([steerId]));
    await vi.waitFor(async () => expect(await handle.steer(steerInput)).toMatchObject({ status: "accepted" }));
    expect(handle.endSubmissionObservation(steerId)).toBe(false);
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBe(steerId);
    await handle.close();
  });

  it("releases the retirement hold only after exact driver non-admission proof", async () => {
    const provider = fixture(); const runtime = new ClaudeSdkRuntimeAdapter(provider.sdk);
    const create = runtime.createSession.bind(runtime);
    vi.spyOn(runtime, "createSession").mockImplementation(options => {
      const session = create(options);
      session.send = async () => { throw new Error("transport_response_lost"); };
      return session;
    });
    const { handle, settings } = createHandle(provider, vi.fn(), { runtimeClient: runtime });
    await snapshot(handle);
    await expect(handle.steer(steerInput)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(handle.hasPendingSubmissionObservation(steerId)).toBe(true);
    expect(handle.hasAdmittedSteer(steerId)).toBe(false);
    expect(handle.retirementBlocked).toBe(true);
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBeNull();
    // Production calls this only after runtime submissionDisposition=not_sent.
    handle.forgetProvenUnsentSubmission(steerId);
    expect(handle.retirementBlocked).toBe(false);
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).has(steerId)).toBe(false);
    await handle.close();
  });

  it("keeps a persisted enqueue echo unaccepted across restart until native consumption is recorded", async () => {
    const settings = repository();
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    settings.recordSteerOperation(scope, BINDING.applicationThreadId, steerId);
    const queuedUser = { ...initialUser, uuid: steerId, message: { role: "user", content: steerInput.text } } as SessionMessage;
    const first = createHandle(fixture(), vi.fn(), { settings, resumeSession: true, initialMessages: [initialUser, queuedUser] }).handle;
    const pending = await snapshot(first);
    expect(pending.orderedBackendTurnIds).toHaveLength(1);
    expect(JSON.stringify(pending)).not.toContain(steerInput.text);
    expect(Object.values(pending.turnsById).flatMap(turn => turn.completionCorrelations ?? [])).not.toContain(steerId);
    await first.close();
    settings.associateSteerOperation(scope, BINDING.applicationThreadId, steerId, OPERATION_ID);
    const consumed = createHandle(fixture(), vi.fn(), { settings, resumeSession: true, initialMessages: [initialUser, queuedUser] }).handle;
    const observed = await snapshot(consumed);
    expect(observed.orderedBackendTurnIds).toHaveLength(1);
    expect(observed.turnsById[observed.orderedBackendTurnIds[0]!]!.completionCorrelations).toEqual([OPERATION_ID, steerId]);
    expect(JSON.stringify(observed)).toContain(steerInput.text);
    expect(settings.listSteerOperations({ ...scope, principalId: "wrong-owner" }, BINDING.applicationThreadId).size).toBe(0);
    await consumed.close();
  });

  it("does not treat an interrupt acknowledgment as steer materialization or replay it", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: [initialUser], claudeRunning: true });
    const original = await snapshot(handle);
    await handle.steer(steerInput);
    await provider.prompt()[Symbol.asyncIterator]().next();
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    expect(await handle.steer(steerInput)).toMatchObject({ status: "pending_materialization" });
    expect(JSON.stringify(await snapshot(handle))).not.toContain(steerInput.text);
    // Stop asked Claude to withdraw it, but its answer alone proves nothing.
    expect(provider.controls.cancelAsyncMessage).toHaveBeenCalledExactlyOnceWith(steerId);
    expect(provider.controls.interrupt).toHaveBeenCalledExactlyOnceWith();
    expect(handle.withdrewSubmission(steerId)).toBe(false);
    await handle.close();
  });

  it("still stops, and keeps tracking the steer, when a withdrawal request fails", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: [initialUser], claudeRunning: true });
    const original = await snapshot(handle);
    await handle.steer(steerInput);
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.controls.cancelAsyncMessage.mockRejectedValueOnce(new Error("claude_control_request_failed"));
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    expect(provider.controls.interrupt).toHaveBeenCalledOnce();
    expect(handle.withdrewSubmission(steerId)).toBe(false);
    expect(handle.hasPendingSubmissionObservation(steerId)).toBe(true);
    await handle.close();
  });

  it("returns a steer Claude withdrew on Stop before starting it as not sent, and never resends it", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: [initialUser], claudeRunning: true });
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    const original = await snapshot(handle);
    const input = provider.prompt()[Symbol.asyncIterator]();
    await handle.steer(steerInput);
    expect((await input.next()).value).toMatchObject({ uuid: steerId, priority: "next" });
    provider.messages.push(nativeFrames.lifecycle(steerId, "queued"));
    // Claude removes it from its queue and closes it with `cancelled`.
    provider.controls.cancelAsyncMessage.mockImplementationOnce(async () => {
      provider.messages.push(nativeFrames.lifecycle(steerId, "cancelled"));
      return true;
    });
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    expect(provider.controls.cancelAsyncMessage).toHaveBeenCalledExactlyOnceWith(steerId);
    expect(provider.controls.interrupt).toHaveBeenCalledExactlyOnceWith();
    // Withdrawn first, so the interrupted turn's end cannot start it.
    expect(provider.controls.cancelAsyncMessage.mock.invocationCallOrder[0])
      .toBeLessThan(provider.controls.interrupt.mock.invocationCallOrder[0]!);
    await vi.waitFor(() => expect(handle.withdrewSubmission(steerId)).toBe(true));
    expect(handle.hasUnconfirmedSubmission(steerId)).toBe(false);
    expect(handle.hasPendingSubmissionObservation(steerId)).toBe(false);
    // Reconciliation reports it not sent and closes the durable record.
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBeNull();
    // Claude already holds this identity, so a replay is refused, not resent.
    await expect(handle.steer(steerInput)).rejects.toMatchObject({ category: "rejected",
      backendCode: "claude_submission_withdrawn", crossedSubmissionBoundary: false, steerRetryAvailable: undefined });
    provider.messages.push(result([OPERATION_ID]));
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    const settled = await snapshot(handle);
    expect(JSON.stringify(settled)).not.toContain(steerInput.text);
    expect(Object.values(settled.turnsById).flatMap(turn => turn.completionCorrelations ?? [])).not.toContain(steerId);
    await handle.close();
  });

  it("keeps a steer Claude started before Stop with its turn, although the stopped batch ends cancelled", async () => {
    const { handle, settings, provider, input, turnId } = await startedTurn();
    await handle.steer(steerInput);
    await input.next();
    provider.messages.push(nativeFrames.lifecycle(steerId, "queued"));
    // Claude folded it into the running turn before the Stop landed; that
    // start accepts it into the turn.
    provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
    await vi.waitFor(() => expect(handle.hasUnconfirmedSubmission(steerId)).toBe(false));
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBe(OPERATION_ID);
    expect((await snapshot(handle)).turnsById[turnId]!.completionCorrelations).toEqual([OPERATION_ID, steerId]);
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    // Stop leaves an input Claude started alone.
    expect(provider.controls.cancelAsyncMessage).not.toHaveBeenCalled();
    // An interrupted turn closes the inputs it started with `cancelled`.
    provider.messages.push(nativeFrames.lifecycle(steerId, "cancelled"));
    provider.messages.push(result([OPERATION_ID, steerId]));
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    expect(handle.withdrewSubmission(steerId)).toBe(false);
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBe(OPERATION_ID);
    const settled = await snapshot(handle);
    expect(settled.turnsById[turnId]!.completionCorrelations).toEqual([OPERATION_ID, steerId]);
    await handle.close();
  });

  it("holds three unstarted steers at once and on Stop withdraws each unstarted one on its own evidence", async () => {
    const { handle, settings, provider, input, turnId } = await startedTurn();
    const ids = [
      "a7000000-0000-4000-8000-000000000001",
      "a7000000-0000-4000-8000-000000000002",
      "a7000000-0000-4000-8000-000000000003",
    ];
    // Sent one at a time; each returns while the earlier ones are unstarted.
    for (const [index, id] of ids.entries()) {
      await expect(handle.steer({ ...steerInput, applicationOperationId: id, mutationId: `steer-${index}`,
        reconciliationToken: `steer-receipt-${index}`, text: `Steer ${index}` }))
        .resolves.toMatchObject({ status: "pending_materialization" });
      expect((await input.next()).value).toMatchObject({ uuid: id, priority: "next" });
      provider.messages.push(nativeFrames.lifecycle(id, "queued"));
    }
    await vi.waitFor(() => expect(ids.every(id => handle.hasUnconfirmedSubmission(id))).toBe(true));
    // Claude folds only the first before Stop lands; the others stay queued.
    provider.messages.push(nativeFrames.lifecycle(ids[0]!, "started"));
    await vi.waitFor(() => expect(handle.hasUnconfirmedSubmission(ids[0]!)).toBe(false));
    expect(handle.hasUnconfirmedSubmission(ids[1]!)).toBe(true);
    expect(handle.hasUnconfirmedSubmission(ids[2]!)).toBe(true);
    provider.controls.cancelAsyncMessage.mockImplementation(async (uuid: string) => {
      provider.messages.push(nativeFrames.lifecycle(uuid, "cancelled"));
      return true;
    });
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    expect(provider.controls.cancelAsyncMessage.mock.calls.map(([uuid]) => uuid)).toEqual([ids[1], ids[2]]);
    await vi.waitFor(() => expect(handle.withdrewSubmission(ids[1]!) && handle.withdrewSubmission(ids[2]!)).toBe(true));
    expect(handle.withdrewSubmission(ids[0]!)).toBe(false);
    provider.messages.push(nativeFrames.lifecycle(ids[0]!, "cancelled"));
    provider.messages.push(result([OPERATION_ID, ids[0]!]));
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
    const settled = await snapshot(handle);
    expect(settled.turnsById[turnId]!.completionCorrelations).toEqual([OPERATION_ID, ids[0]]);
    expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(ids[0]!)).toBe(OPERATION_ID);
    for (const id of [ids[1]!, ids[2]!]) {
      expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(id)).toBeNull();
      expect(JSON.stringify(settled)).not.toContain(`Steer ${ids.indexOf(id)}`);
    }
    await handle.close();
  });

  describe("placement where Claude starts a steer", () => {
    const secondId = "99999999-9999-4999-8999-999999999999";
    const second = { ...steerInput, applicationOperationId: secondId, mutationId: "steer-second",
      reconciliationToken: "second-receipt", text: "Keep the tests green too" };
    const toolCall = (id: string) => ({ type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      message: { id: `msg-${id}`, type: "message", role: "assistant", model: "claude-sonnet-5",
        content: [{ type: "tool_use", id, name: "Bash", input: { command: "true" } }], stop_reason: "tool_use", usage: {} } }) as unknown as SDKMessage;
    const toolResult = (id: string) => ({ type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }] } }) as unknown as SDKMessage;
    /** Each item of a turn, with a user message named by its Sedes input. */
    const items = (value: Awaited<ReturnType<typeof snapshot>>, turnId: string) => value.turnsById[turnId]!.orderedBackendItemIds.map(id => {
      const item = value.itemsById[id]!;
      return item.semanticKind === "user_message" ? `user:${item.deliveryOperationId}` : item.semanticKind;
    });
    let warn: { readonly mock: { readonly calls: unknown[][] }; mockRestore(): void };
    beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => undefined); });
    afterEach(() => warn.mockRestore());
    const conflicts = () => warn.mock.calls.filter(([code]) => code === "claude_steer_placement_conflict");

    it("accepts a steer mid-turn when Claude folds it in, then takes another steer into the same turn", async () => {
      const { handle, settings, provider, input, events, turnId } = await startedTurn();
      provider.messages.push(toolCall("toolu-first"));
      await expect(handle.steer(steerInput)).resolves.toMatchObject({ status: "pending_materialization" });
      await input.next();
      provider.messages.push(nativeFrames.lifecycle(steerId, "queued"));
      provider.messages.push(toolResult("toolu-first"));
      await new Promise(resolve => setTimeout(resolve, 10));
      // Queued is not taken: nothing is shown until Claude starts it.
      expect(JSON.stringify(await snapshot(handle))).not.toContain(steerInput.text);
      expect(handle.hasPendingSubmissionObservation(steerId)).toBe(true);
      provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
      await vi.waitFor(() => expect(handle.hasUnconfirmedSubmission(steerId)).toBe(false));
      const folded = await snapshot(handle);
      expect(folded).toMatchObject({ runState: "running", activeBackendTurnId: turnId, orderedBackendTurnIds: [turnId] });
      // In place, at the fold, not after the turn's final answer.
      expect(items(folded, turnId)).toEqual([`user:${OPERATION_ID}`, "command", `user:${steerId}`]);
      expect(folded.turnsById[turnId]!.completionCorrelations).toEqual([OPERATION_ID, steerId]);
      // Published at once: the application accepts the steer and frees the composer.
      expect(events).toContainEqual({ type: "turn_updated", turn: expect.objectContaining({
        backendTurnId: turnId, status: "in_progress", completionCorrelations: [OPERATION_ID, steerId] }) });
      expect(await handle.steer(steerInput)).toMatchObject({ status: "accepted", backendTurnId: turnId });
      expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBe(OPERATION_ID);
      // The next steer in the same turn.
      await expect(handle.steer(second)).resolves.toMatchObject({ status: "pending_materialization" });
      await input.next();
      provider.messages.push(nativeFrames.lifecycle(secondId, "queued"));
      provider.messages.push(toolCall("toolu-second"));
      provider.messages.push(toolResult("toolu-second"));
      provider.messages.push(nativeFrames.lifecycle(secondId, "started"));
      await vi.waitFor(() => expect(handle.hasUnconfirmedSubmission(secondId)).toBe(false));
      expect(items(await snapshot(handle), turnId)).toEqual([`user:${OPERATION_ID}`, "command", `user:${steerId}`, "command", `user:${secondId}`]);
      provider.messages.push(nativeFrames.start("msg-final"));
      provider.messages.push(nativeFrames.text("msg-final", "Done with both corrections."));
      provider.messages.push(nativeFrames.lifecycle(steerId, "completed"));
      provider.messages.push(nativeFrames.lifecycle(secondId, "completed"));
      provider.messages.push(result([OPERATION_ID, steerId, secondId]));
      provider.messages.push(nativeFrames.state("idle"));
      await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
      const settled = await snapshot(handle);
      expect(settled.orderedBackendTurnIds).toEqual([turnId]);
      expect(settled.turnsById[turnId]).toMatchObject({ status: "completed", completionCorrelations: [OPERATION_ID, steerId, secondId] });
      expect(items(settled, turnId)).toEqual([`user:${OPERATION_ID}`, "command", `user:${steerId}`, "command", `user:${secondId}`, "assistant_message"]);
      expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(secondId)).toBe(OPERATION_ID);
      expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
      expect(conflicts()).toEqual([]);
      await handle.close();
    });

    it("places several steers Claude starts together in order", async () => {
      const { handle, settings, provider, input, turnId } = await startedTurn();
      provider.messages.push(toolCall("toolu-first"));
      await handle.steer(steerInput);
      await handle.steer(second);
      await input.next(); await input.next();
      provider.messages.push(toolResult("toolu-first"));
      provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
      provider.messages.push(nativeFrames.lifecycle(secondId, "started"));
      await vi.waitFor(() => expect(handle.hasUnconfirmedSubmission(secondId)).toBe(false));
      expect(items(await snapshot(handle), turnId)).toEqual([`user:${OPERATION_ID}`, "command", `user:${steerId}`, `user:${secondId}`]);
      expect([...settings.listSteerOperations(scope, BINDING.applicationThreadId)]).toEqual([[steerId, OPERATION_ID], [secondId, OPERATION_ID]]);
      provider.messages.push(result([OPERATION_ID, steerId, secondId]));
      await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
      expect(conflicts()).toEqual([]);
      await handle.close();
    });

    it("folds a steer into a turn this attachment saw start only through its consumption stamp", async () => {
      const provider = fixture();
      const { handle, settings } = createHandle(provider);
      await snapshot(handle);
      const input = provider.prompt()[Symbol.asyncIterator]();
      const submitted = handle.submit({ applicationOperationId: OPERATION_ID, mutationId: "original-turn",
        reconciliationToken: "original-receipt", source: { kind: "user" }, text: "Original request", contextExcerpts: [], taskContexts: [], attachments: [] });
      await input.next();
      provider.messages.push(nativeFrames.start("msg-first", [OPERATION_ID]));
      await submitted;
      const turnId = (await snapshot(handle)).activeBackendTurnId!;
      await handle.steer(steerInput);
      await input.next();
      provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
      await vi.waitFor(() => expect(handle.hasUnconfirmedSubmission(steerId)).toBe(false));
      expect(items(await snapshot(handle), turnId)).toEqual([`user:${OPERATION_ID}`, `user:${steerId}`]);
      expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBe(OPERATION_ID);
      await handle.close();
    });

    it("starts the next turn with a steer Claude starts after the running turn's result", async () => {
      const { handle, settings, provider, input, events, turnId } = await startedTurn();
      await handle.steer(steerInput);
      await input.next();
      provider.messages.push(nativeFrames.lifecycle(steerId, "queued"));
      provider.messages.push(nativeFrames.text("msg-first", "First answer."));
      provider.messages.push(result([OPERATION_ID]));
      await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
      expect(JSON.stringify(await snapshot(handle))).not.toContain(steerInput.text);
      provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
      await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("running"));
      const next = await snapshot(handle);
      expect(next.orderedBackendTurnIds).toHaveLength(2);
      expect(next.orderedBackendTurnIds[0]).toBe(turnId);
      const steerTurn = next.orderedBackendTurnIds[1]!;
      expect(next).toMatchObject({ activeBackendTurnId: steerTurn });
      expect(next.turnsById[steerTurn]).toMatchObject({ status: "in_progress", completionCorrelations: [steerId] });
      expect(items(next, steerTurn)).toEqual([`user:${steerId}`]);
      expect(events.filter(event => event.type === "run_state_changed").at(-1)).toMatchObject({ state: "running", activeBackendTurnId: steerTurn });
      expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBe(steerId);
      provider.messages.push(nativeFrames.start("msg-steer", [steerId]));
      provider.messages.push(nativeFrames.text("msg-steer", "Following the correction.", [steerId]));
      provider.messages.push(result([steerId]));
      await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
      expect((await snapshot(handle)).turnsById[steerTurn]).toMatchObject({ status: "completed" });
      expect(conflicts()).toEqual([]);
      await handle.close();
    });

    it("logs, without moving or resending anything, a result that contradicts where Claude started a steer", async () => {
      const { handle, settings, provider, input, turnId } = await startedTurn();
      await handle.steer(steerInput);
      await handle.steer(second);
      await input.next(); await input.next();
      provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
      provider.messages.push(nativeFrames.lifecycle(secondId, "started"));
      await vi.waitFor(() => expect(handle.hasUnconfirmedSubmission(secondId)).toBe(false));
      // The result omits one steer Claude started, and names the other
      // without the turn it joined.
      provider.messages.push(result([steerId]));
      await vi.waitFor(() => expect(conflicts()).toHaveLength(1));
      expect(conflicts()[0]![1]).toEqual({ misplaced: [steerId], unnamed: [secondId] });
      expect([...settings.listSteerOperations(scope, BINDING.applicationThreadId)]).toEqual([[steerId, OPERATION_ID], [secondId, OPERATION_ID]]);
      const kept = await snapshot(handle);
      expect(kept.orderedBackendTurnIds).toEqual([turnId]);
      expect(kept.turnsById[turnId]!.completionCorrelations).toEqual([OPERATION_ID, steerId, secondId]);
      expect(provider.controls.interrupt).not.toHaveBeenCalled();
      await handle.close();
    });

    it("projects a steer folded mid-turn live exactly as reload places it, with the same item identities", async () => {
      // The native transcript Claude Code 2.1.281-2.1.283 writes for this fold:
      // the steer is a queued-command attachment after the tool result.
      const transcript = new ClaudeTranscriptFixture();
      transcript.prompt("Original request", { uuid: OPERATION_ID });
      const [call] = transcript.reply([{ type: "tool_use", id: "toolu-fold", name: "Bash", input: { command: "true" } }],
        { stopReason: "tool_use" });
      const resultRow = transcript.toolResult("toolu-fold", call!, "done");
      transcript.attachment({ type: "prompt_snapshot" });
      transcript.attachment({ type: "queued_command", prompt: steerInput.text, source_uuid: steerId, commandMode: "prompt" });
      transcript.attachment({ type: "total_tokens_reminder", used: 1, total: 2 });
      const answer = transcript.answer("Done with the correction.");
      const history = (await resolveClaudeSessionMessages(await parseClaudeTranscript(
        Buffer.from(transcript.jsonl().replaceAll(transcript.sessionId, SESSION_ID))))).map(message => ({ ...message, parent_agent_id: null }));
      expect(history.find(message => message.uuid === steerId)).toMatchObject({ isQueuedCommand: true });
      const row = (uuid: string) => transcript.rows.find(candidate => candidate.uuid === uuid)!;
      const live = (uuid: string) => ({ type: row(uuid).type, uuid, session_id: SESSION_ID, parent_tool_use_id: null,
        message: row(uuid).message }) as unknown as SDKMessage;

      const { handle, settings, provider, input, events, turnId } = await startedTurn("Original request");
      provider.messages.push(live(call!));
      await handle.steer(steerInput);
      await input.next();
      provider.messages.push(nativeFrames.lifecycle(steerId, "queued"));
      provider.messages.push(live(resultRow));
      provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
      provider.messages.push(nativeFrames.start(String((row(answer).message as { id: string }).id)));
      provider.messages.push(live(answer));
      provider.messages.push(result([OPERATION_ID, steerId]));
      await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
      const liveSnapshot = await snapshot(handle);
      expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
      await handle.close();

      const reloaded = createHandle(fixture(), vi.fn(), { settings, initialMessages: history, resumeSession: true }).handle;
      const reloadedSnapshot = await snapshot(reloaded);
      expect(identities(reloadedSnapshot)).toEqual(identities(liveSnapshot));
      expect(items(reloadedSnapshot, turnId)).toEqual([`user:${OPERATION_ID}`, "command", `user:${steerId}`, "assistant_message"]);
      expect(reloadedSnapshot.turnsById[turnId]!.completionCorrelations).toEqual([OPERATION_ID, steerId]);
      expect(conflicts()).toEqual([]);
      await reloaded.close();
    });

    it("projects a steer that takes over a notification turn live exactly as reload does", async () => {
      // Claude Code 2.1.281-2.1.283: a steer folded into a turn Claude started
      // for a task notification is written as a queued command there, and the
      // turn's later reply frames and its result name only the steer.
      const transcript = new ClaudeTranscriptFixture();
      transcript.prompt("Start background work", { uuid: OPERATION_ID });
      transcript.answer("Started.");
      transcript.taskNotification({ status: "completed", summary: "Background command completed", taskIds: ["task-1"] });
      const [call] = transcript.reply([{ type: "tool_use", id: "toolu-notified", name: "Bash", input: { command: "true" } }],
        { stopReason: "tool_use" });
      const resultRow = transcript.toolResult("toolu-notified", call!, "done");
      transcript.attachment({ type: "queued_command", prompt: steerInput.text, source_uuid: steerId, commandMode: "prompt" });
      const answer = transcript.answer("Following the correction.");
      const history = (await resolveClaudeSessionMessages(await parseClaudeTranscript(
        Buffer.from(transcript.jsonl().replaceAll(transcript.sessionId, SESSION_ID))))).map(message => ({ ...message, parent_agent_id: null }));
      const row = (uuid: string) => transcript.rows.find(candidate => candidate.uuid === uuid)!;
      const messageId = (uuid: string) => String((row(uuid).message as { id: string }).id);
      const live = (uuid: string) => ({ type: row(uuid).type, uuid, session_id: SESSION_ID, parent_tool_use_id: null,
        message: row(uuid).message }) as unknown as SDKMessage;

      const provider = fixture();
      const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: history.slice(0, 2), resumeSession: true });
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      provider.messages.push(nativeFrames.taskNotification("task-1"));
      provider.messages.push(nativeFrames.state("running"));
      provider.messages.push(nativeFrames.start(messageId(call!)));
      provider.messages.push(live(call!));
      provider.messages.push(live(resultRow));
      await vi.waitFor(async () => expect((await snapshot(handle)).orderedBackendTurnIds).toHaveLength(2));
      await handle.steer(steerInput);
      await provider.prompt()[Symbol.asyncIterator]().next();
      provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
      await vi.waitFor(async () => expect((await snapshot(handle)).orderedBackendTurnIds).toHaveLength(3));
      const taken = await snapshot(handle);
      expect(taken).toMatchObject({ runState: "running", activeBackendTurnId: taken.orderedBackendTurnIds[2] });
      provider.messages.push(nativeFrames.start(messageId(answer), [steerId]));
      provider.messages.push(live(answer));
      provider.messages.push(nativeFrames.result([steerId], { origin: { kind: "task-notification" } }));
      await vi.waitFor(async () => expect((await snapshot(handle)).runState).toBe("idle"));
      const liveSnapshot = await snapshot(handle);
      expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
      expect(settings.listSteerOperations(scope, BINDING.applicationThreadId).get(steerId)).toBe(steerId);
      await handle.close();

      const reloaded = createHandle(fixture(), vi.fn(), { settings, initialMessages: history, resumeSession: true }).handle;
      const reloadedSnapshot = await snapshot(reloaded);
      expect(identities(reloadedSnapshot)).toEqual(identities(liveSnapshot));
      expect(items(reloadedSnapshot, reloadedSnapshot.orderedBackendTurnIds[2]!)).toEqual([`user:${steerId}`, "assistant_message"]);
      expect(conflicts()).toEqual([]);
      await reloaded.close();
    });
  });

  it("leaves a service-owned query's withdrawals to its owner, and still records Claude's exact evidence", async () => {
    const provider = fixture();
    const retained = retainedRuntime(provider, [nativeFrames.state("running")]);
    const { handle } = createHandle(provider, vi.fn(), { runtimeClient: retained.runtime, initialMessages: [initialUser], resumeSession: true });
    const original = await snapshot(handle);
    expect(original.runState).toBe("running");
    const input = provider.prompt()[Symbol.asyncIterator]();
    await handle.steer(steerInput);
    expect((await input.next()).value).toMatchObject({ uuid: steerId, priority: "next" });
    provider.messages.push(nativeFrames.lifecycle(steerId, "queued"));
    // The owner withdraws every unstarted input it holds when it handles the
    // interrupt, including ones an earlier attachment sent.
    provider.controls.interrupt.mockImplementationOnce(async () => {
      provider.messages.push(nativeFrames.lifecycle(steerId, "cancelled"));
      return { still_queued: [] };
    });
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    expect(provider.controls.cancelAsyncMessage).not.toHaveBeenCalled();
    expect(provider.controls.interrupt).toHaveBeenCalledExactlyOnceWith();
    await vi.waitFor(() => expect(handle.withdrewSubmission(steerId)).toBe(true));
    expect(handle.hasPendingSubmissionObservation(steerId)).toBe(false);
    await expect(handle.steer(steerInput)).rejects.toMatchObject({ category: "rejected",
      backendCode: "claude_submission_withdrawn", crossedSubmissionBoundary: false });
    await handle.close();
  });
});

describe("Claude native run state without prompt echoes", () => {
  const submitInput = (applicationOperationId: string, text: string) => ({
    applicationOperationId, mutationId: `mutation-${applicationOperationId}`,
    source: { kind: "user" as const }, reconciliationToken: `reconcile-${applicationOperationId}`,
    text, contextExcerpts: [], attachments: [], taskContexts: [],
  });
  const settledTurn = [
    { type: "user", uuid: OPERATION_ID, session_id: SESSION_ID, parent_tool_use_id: null, parent_agent_id: null,
      message: { role: "user", content: "Start background work" } },
    { type: "assistant", uuid: "55555555-5555-4555-8555-555555555555", session_id: SESSION_ID,
      parent_tool_use_id: null, parent_agent_id: null,
      message: { id: "msg-settled", role: "assistant", content: [{ type: "text", text: "Agents are running." }],
        stop_reason: "end_turn", usage: {} } },
  ] as SessionMessage[];
  const runStates = (events: readonly BackendConversationEvent[]) =>
    events.flatMap(event => event.type === "run_state_changed" ? [event.state] : []);

  it("fails a send Claude refused before queueing it, as not sent", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    const submitted = handle.submit(submitInput(OPERATION_ID, "Refused input"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "refused"));
    await expect(submitted).rejects.toMatchObject({ category: "rejected", backendCode: "claude_submission_refused",
      crossedSubmissionBoundary: false, retryable: false });
    expect(handle.hasUnconfirmedSubmission(OPERATION_ID)).toBe(false);
    expect((await projectionSnapshot(handle)).runState).toBe("idle");
    await handle.close();
  });

  it("fails a send Claude withdrew before starting it, as not sent", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    const submitted = handle.submit(submitInput(OPERATION_ID, "Withdrawn input"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "queued"));
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "cancelled"));
    await expect(submitted).rejects.toMatchObject({ category: "rejected", backendCode: "claude_submission_withdrawn",
      crossedSubmissionBoundary: false, retryable: false, withdrawn: true });
    expect(handle.withdrewSubmission(OPERATION_ID)).toBe(true);
    expect(handle.hasUnconfirmedSubmission(OPERATION_ID)).toBe(false);
    expect((await projectionSnapshot(handle)).runState).toBe("idle");
    await expect(handle.submit(submitInput(OPERATION_ID, "Withdrawn input"))).rejects.toMatchObject({
      backendCode: "claude_submission_withdrawn", crossedSubmissionBoundary: false, withdrawn: true });
    await handle.close();
  });

  it("publishes running and idle for a turn observed only through consumption stamps", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const submitted = handle.submit(submitInput(OPERATION_ID, "Answer without an echo"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.start("msg-stamped", [OPERATION_ID]));
    provider.messages.push(nativeFrames.text("msg-stamped", "Stamped answer", [OPERATION_ID]));
    provider.messages.push(nativeFrames.result([OPERATION_ID]));
    await expect(submitted).resolves.toMatchObject({ accepted: true });
    // The shared actor stays transitional until it observes this idle edge.
    await vi.waitFor(() => expect(runStates(events)).toEqual(["running", "idle"]));
    const completed = events.findIndex(event => event.type === "turn_completed");
    expect(completed).toBeGreaterThanOrEqual(0);
    expect(completed).toBeLessThan(events.findIndex(event => event.type === "run_state_changed" && event.state === "idle"));
    await handle.close();
  });

  it("starts a local turn at Claude's exact dequeue, before any model output", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider);
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const submitted = handle.submit(submitInput(OPERATION_ID, "Start before first token"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "queued"));
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "started"));
    await expect(submitted).resolves.toMatchObject({ accepted: true, completionCorrelation: OPERATION_ID });
    expect(runStates(events)).toEqual(["running"]);
    expect(events.find(event => event.type === "turn_started")).toMatchObject({
      turn: { completionCorrelations: [OPERATION_ID], status: "in_progress" },
    });
    expect(events.some(event => event.type.startsWith("item_") && "item" in event &&
      event.item.semanticKind === "assistant_message")).toBe(false);
    provider.messages.push(nativeFrames.start("msg-late", [OPERATION_ID]));
    provider.messages.push(nativeFrames.text("msg-late", "First token arrived later", [OPERATION_ID]));
    provider.messages.push(nativeFrames.result([OPERATION_ID]));
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "completed"));
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(() => expect(runStates(events)).toEqual(["running", "idle"]));
    await vi.waitFor(() => expect(handle.retirementBlocked).toBe(false));
    await handle.close();
  });

  describe("registered background Agent replies", () => {
    const first = { taskId: "child-a", runId: "run-a", toolUseId: "launch-a" };
    const second = { taskId: "child-b", runId: "run-b", toolUseId: "launch-b" };
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };

    type NativeToolUse = { type: "tool_use"; name: string; id: string; input: Record<string, unknown> };
    function emitLaunch(push: (message: SDKMessage) => void, run: BackgroundAgentRun, stamps: readonly string[],
      tool: NativeToolUse, registration: SDKMessage | undefined) {
      const frame = nativeFrames.text(`msg-launch-${run.runId}`, "", stamps);
      if (frame.type !== "assistant") throw new Error("Expected assistant fixture");
      push({ ...frame, message: { ...frame.message, stop_reason: "tool_use", content: [tool] } } as SDKMessage);
      if (registration) push(registration);
      push({ type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: run.toolUseId, content: "Background Agent started" }] } });
    }

    async function launch(runs: readonly BackgroundAgentRun[], options: {
      register?: (run: BackgroundAgentRun) => SDKMessage | undefined;
      tool?: (run: BackgroundAgentRun) => NativeToolUse;
    } = {}) {
      const provider = fixture();
      const { handle, settings } = createHandle(provider);
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      const submitted = handle.submit(submitInput(OPERATION_ID, "Start the review"));
      await provider.prompt()[Symbol.asyncIterator]().next();
      const push = (frame: SDKMessage) => provider.messages.push(frame);
      push(nativeFrames.lifecycle(OPERATION_ID, "started"));
      for (const run of runs) {
        const registration = options.register ? options.register(run) : backgroundAgentStarted(SESSION_ID, run);
        emitLaunch(push, run, [OPERATION_ID], (options.tool ?? backgroundAgentTool)(run), registration);
      }
      push(nativeFrames.text("msg-launched", "Reviews started.", [OPERATION_ID]));
      const rootResult = nativeFrames.result([OPERATION_ID]) as SDKResultMessage;
      push(rootResult);
      await expect(submitted).resolves.toMatchObject({ accepted: true });
      const receipt = (uuid: string) => settings.findTerminalResult(scope, BINDING.applicationThreadId, uuid);
      await vi.waitFor(() => expect(receipt(rootResult.uuid)).toBeDefined());
      const proofs = () => events.flatMap(event =>
        "providerStartedReply" in event && event.providerStartedReply ? [event.providerStartedReply] : []);
      expect(proofs()).toEqual([]);
      return { handle, push, receipt, proofs, launchTurnId: receipt(rootResult.uuid)!.backendTurnId };
    }

    it("keeps the second enqueue armed while selecting the first wake by its terminal run ID", async () => {
      const { handle, push, receipt, proofs, launchTurnId } = await launch([first, second]);
      push(backgroundAgentNotice(SESSION_ID, first));
      push(nativeFrames.start("msg-wake-a"));
      push(backgroundAgentNotice(SESSION_ID, second));
      push(nativeFrames.text("msg-wake-a", "First review finished."));
      const resultA = backgroundAgentResult(SESSION_ID, first, "First review finished.");
      push(resultA);
      push(nativeFrames.start("msg-wake-b"));
      push(nativeFrames.text("msg-wake-b", "Second review finished."));
      const resultB = backgroundAgentResult(SESSION_ID, second, "Second review finished.");
      push(resultB);
      // A late duplicate for A cannot close B or emit a third observation.
      push(resultA);
      await vi.waitFor(() => expect(receipt(resultB.uuid)).toBeDefined());
      const snapshot = await projectionSnapshot(handle);
      const expected = [resultA, resultB].map(result => {
        const turnId = receipt(result.uuid)!.backendTurnId;
        expect(snapshot.turnsById[turnId]!.completionCorrelations).toBeUndefined();
        const answer = Object.values(snapshot.itemsById).find(item => item.semanticKind === "assistant_message" &&
          item.markdown.text === result.result && item.responsePhase === "final");
        expect(answer).toBeDefined();
        return { backendTurnId: turnId, backendItemIds: [answer!.backendItemId], launchBackendTurnIds: [launchTurnId] };
      });
      expect(expected[0]!.backendTurnId).not.toBe(expected[1]!.backendTurnId);
      expect(proofs()).toEqual(expected);
      await handle.close();
    });

    it.each(["task origin", "missing origin"])("qualifies a fresh wake after a standalone drain and a completed ordinary turn (%s)", async kind => {
      const { handle, push, receipt, proofs, launchTurnId } = await launch([first, second]);
      push(backgroundAgentNotice(SESSION_ID, first));
      const empty = backgroundAgentResult(SESSION_ID, first, "");
      push({ ...empty, num_turns: 0, stop_reason: null, origin: kind === "task origin" ? empty.origin : undefined });

      const promptId = crypto.randomUUID();
      push({ type: "user", uuid: promptId, session_id: SESSION_ID, parent_tool_use_id: null,
        message: { role: "user", content: "List the remaining reviews." } });
      push(nativeFrames.text("msg-ordinary", "One review remains.", [promptId]));
      const ordinary = nativeFrames.result([promptId]) as SDKResultMessage;
      push(ordinary);
      await vi.waitFor(() => expect(receipt(ordinary.uuid)).toBeDefined());
      expect(proofs()).toEqual([]);

      push(backgroundAgentNotice(SESSION_ID, second));
      push(nativeFrames.start("msg-clean-wake"));
      const result = backgroundAgentResult(SESSION_ID, second, "Second review finished.");
      push(nativeFrames.text("msg-clean-wake", result.result));
      push(result);
      await vi.waitFor(() => expect(receipt(result.uuid)).toBeDefined());
      expect(proofs()).toMatchObject([{ backendTurnId: receipt(result.uuid)!.backendTurnId, launchBackendTurnIds: [launchTurnId] }]);
      await handle.close();
    });

    it.each(["identified", "unknown"])("avoids a new continuation boundary after the remaining notice or an unknown batch drains (run %s)", async identity => {
      const { handle, push, receipt, proofs, launchTurnId } = await launch([first, second]);
      push(backgroundAgentNotice(SESSION_ID, first));
      push(backgroundAgentNotice(SESSION_ID, second));
      const resultA = backgroundAgentResult(SESSION_ID, first, "Review finished.");
      push(nativeFrames.text("msg-first-review", resultA.result));
      push(resultA);
      await vi.waitFor(() => expect(receipt(resultA.uuid)).toBeDefined());
      const turnA = receipt(resultA.uuid)!.backendTurnId;
      expect(proofs()).toMatchObject([{ backendTurnId: turnA }]);

      const drain = backgroundAgentResult(SESSION_ID, second, "");
      push({ ...drain, num_turns: 0, stop_reason: null, origin: identity === "identified" ? drain.origin : { kind: "task-notification" } });
      push(nativeFrames.text("msg-continuation", "Continuing the existing answer."));
      await vi.waitFor(async () => {
        const snapshot = await projectionSnapshot(handle);
        expect(Object.values(snapshot.itemsById)).toContainEqual(expect.objectContaining({
          semanticKind: "assistant_message", markdown: expect.objectContaining({ text: "Continuing the existing answer." }),
        }));
        expect(snapshot.orderedBackendTurnIds).toEqual([launchTurnId, turnA]);
      });
      expect(proofs()).toHaveLength(1);
      await handle.close();
    });

    it("qualifies a definition-backgrounded Agent only after Claude registers it in the background", async () => {
      const { handle, push, receipt, proofs, launchTurnId } = await launch([first], {
        tool: run => ({ ...backgroundAgentTool(run), input: { subagent_type: "background-reviewer", prompt: "Review." } }),
      });
      push(backgroundAgentNotice(SESSION_ID, first));
      const result = backgroundAgentResult(SESSION_ID, first, "Review complete.");
      push(nativeFrames.text("msg-definition-wake", result.result));
      push(result);
      await vi.waitFor(() => expect(receipt(result.uuid)).toBeDefined());
      expect(proofs()).toMatchObject([{ backendTurnId: receipt(result.uuid)!.backendTurnId, launchBackendTurnIds: [launchTurnId] }]);
      await handle.close();
    });

    it.each(["running", "resumed"])("keeps an Agent receiving SendMessage while %s ineligible", async state => {
      const send = { ...second, taskId: first.taskId };
      const { handle, push, receipt, proofs } = await launch([first, send], {
        tool: run => run === first ? backgroundAgentTool(run) : {
          type: "tool_use", id: run.toolUseId, name: "SendMessage",
          input: { to: first.taskId, message: "Check a further section.", recipient_kind: "agent", recipient: first.taskId },
        },
        register: run => run === first || state === "resumed" ? backgroundAgentStarted(SESSION_ID, run) : undefined,
      });
      const run = state === "resumed" ? send : first;
      push(backgroundAgentNotice(SESSION_ID, run));
      const result = backgroundAgentResult(SESSION_ID, run, "Review complete.");
      push(nativeFrames.text("msg-after-send", result.result));
      push(result);
      await vi.waitFor(() => expect(receipt(result.uuid)).toBeDefined());
      expect(proofs()).toEqual([]);
      await handle.close();
    });

    it("invalidates every running child addressed by its Agent name, including name and task-ID collisions", async () => {
      const name = "reviewer";
      const byId = { ...first, taskId: name };
      const byName = second;
      const waiting = { taskId: "waiting-id", toolUseId: "waiting-tool", runId: "waiting-run" };
      const other = { taskId: "unrelated-id", toolUseId: "unrelated-tool", runId: "unrelated-run" };
      const send = { taskId: "send-id", toolUseId: "send-tool", runId: "send-run" };
      const { handle, push, receipt, proofs, launchTurnId } = await launch([byId, byName, waiting, other, send], {
        tool: run => {
          if (run === send) return { type: "tool_use", id: run.toolUseId, name: "SendMessage", input: { to: name, message: "Check section two." } };
          const tool = backgroundAgentTool(run);
          return { ...tool, input: { ...tool.input, name: run === other ? "independent" : name } };
        },
        register: run => run === waiting || run === send ? undefined : backgroundAgentStarted(SESSION_ID, run),
      });
      push(backgroundAgentStarted(SESSION_ID, waiting));
      for (const run of [byId, byName, waiting, other]) {
        push(backgroundAgentNotice(SESSION_ID, run));
        const result = backgroundAgentResult(SESSION_ID, run, "Review complete.");
        push(nativeFrames.text(`msg-wake-${run.runId}`, result.result));
        push(result);
        await vi.waitFor(() => expect(receipt(result.uuid)).toBeDefined());
        if (run === other) expect(proofs()).toMatchObject([{ backendTurnId: receipt(result.uuid)!.backendTurnId, launchBackendTurnIds: [launchTurnId] }]);
        else expect(proofs()).toEqual([]);
      }
      await handle.close();
    });

    it("accepts only the newest registered Agent launch when Claude reuses its task ID", async () => {
      const resumed = { ...second, taskId: first.taskId };
      const { handle, push, receipt, proofs, launchTurnId } = await launch([first, resumed]);
      // A late registration from the old run arrives after the resumed registration.
      push(backgroundAgentStarted(SESSION_ID, first));
      for (const run of [first, resumed]) {
        push(backgroundAgentNotice(SESSION_ID, run));
        push(nativeFrames.start(`msg-wake-${run.runId}`));
        push(nativeFrames.text(`msg-wake-${run.runId}`, "Review complete."));
        const result = backgroundAgentResult(SESSION_ID, run, "Review complete.");
        push(result);
        await vi.waitFor(() => expect(receipt(result.uuid)).toBeDefined());
        const selected = proofs().map(proof => [proof.backendTurnId, ...proof.launchBackendTurnIds]);
        expect(selected).toEqual(run === resumed ? [[receipt(result.uuid)!.backendTurnId, launchTurnId]] : []);
      }
      await handle.close();
    });

    it.each([true, false])("requires verified ancestry for an Agent launched by a provider wake (parent qualified=%s)", async qualified => {
      const { handle, push, receipt, proofs, launchTurnId } = await launch([first]);
      push(backgroundAgentNotice(SESSION_ID, first));
      push(nativeFrames.start("msg-launch-run-b"));
      emitLaunch(push, second, [], backgroundAgentTool(second), backgroundAgentStarted(SESSION_ID, second));
      push(nativeFrames.text("msg-parent-a", "Started a further review."));
      const resultA = backgroundAgentResult(SESSION_ID, first, "Started a further review.");
      if (!qualified) resultA.origin = { kind: "task-notification", runId: "unknown-parent" };
      push(resultA);
      push(backgroundAgentNotice(SESSION_ID, second));
      push(nativeFrames.start("msg-child-b"));
      push(nativeFrames.text("msg-child-b", "Further review finished."));
      const resultB = backgroundAgentResult(SESSION_ID, second, "Further review finished.");
      push(resultB);
      await vi.waitFor(() => expect(receipt(resultB.uuid)).toBeDefined());
      if (qualified) {
        expect(proofs().map(proof => proof.launchBackendTurnIds)).toEqual([
          [launchTurnId], [receipt(resultA.uuid)!.backendTurnId, launchTurnId],
        ]);
      } else {
        expect(proofs()).toEqual([]);
      }
      await handle.close();
    });

    it.each([
      "unregistered task", "foreground Agent", "foreground tool request", "local_bash", "local_workflow", "nested child",
      "missing start run", "mismatched notice run", "mismatched tool use", "missing notice run", "failed child", "stopped child",
      "orphaned child", "missing result run", "foreign result run", "blank parent output", "failed parent result",
      "unattributed drain", "missing-origin drain", "registered coalesced drain",
      "scheduled-trigger", "peer-send-message", "projects-relay", "session-inbox",
    ])("withholds provider reply evidence for %s", async scenario => {
      const { handle, push, receipt, proofs } = await launch([first, second], {
        tool: run => {
          const tool = backgroundAgentTool(run);
          return scenario === "foreground tool request"
            ? { ...tool, input: { ...tool.input, run_in_background: false } } : tool;
        },
        register: run => {
          const start = backgroundAgentStarted(SESSION_ID, run);
          switch (scenario) {
            case "unregistered task": return undefined;
            case "foreground Agent": return { ...start, is_backgrounded: false };
            case "local_bash": case "local_workflow": return { ...start, task_type: scenario };
            case "nested child": return { ...start, spawn_depth: 2, parent_task_id: "another-agent" };
            case "missing start run": return { ...start, run_id: undefined };
            default: return start;
          }
        },
      });
      const notice = backgroundAgentNotice(SESSION_ID, first);
      switch (scenario) {
        case "mismatched notice run": push({ ...notice, run_id: "different-run-for-child-a" }); break;
        case "mismatched tool use": push({ ...notice, tool_use_id: second.toolUseId }); break;
        case "missing notice run": push({ ...notice, run_id: undefined }); break;
        case "failed child": push({ ...notice, status: "failed" } as const); break;
        case "stopped child": push({ ...notice, status: "stopped" } as const); break;
        case "orphaned child": push({ ...notice, status: "stopped", reason: "worker_restart" } as const); break;
        default: push(notice);
      }
      if (["unattributed drain", "missing-origin drain", "registered coalesced drain"].includes(scenario)) {
        push(backgroundAgentNotice(SESSION_ID, second));
        const drain = backgroundAgentResult(SESSION_ID, second, "");
        push({ ...drain, num_turns: 0, stop_reason: null,
          origin: scenario === "missing-origin drain" ? undefined : scenario === "unattributed drain" ? { kind: "task-notification" } : drain.origin });
        if (scenario === "registered coalesced drain") push(nativeFrames.state("idle"));
      }
      push(nativeFrames.start("msg-review-done"));
      const text = scenario === "blank parent output" ? "  " : "Review finished.";
      push(nativeFrames.text("msg-review-done", text));
      const result = backgroundAgentResult(SESSION_ID, first, text);
      switch (scenario) {
        case "scheduled-trigger": case "peer-send-message": case "projects-relay": case "session-inbox":
          result.origin = { kind: "task-notification", runId: first.runId, subkind: scenario };
      }
      if (scenario === "missing result run") result.origin = { kind: "task-notification" };
      if (scenario === "foreign result run") result.origin = { kind: "task-notification", runId: second.runId };
      push(scenario === "failed parent result" ? nativeFrames.result([], {
        uuid: result.uuid, subtype: "error_during_execution", is_error: true, terminal_reason: "error",
        errors: ["Parent failed."], origin: result.origin,
      }) : result);
      await vi.waitFor(() => expect(receipt(result.uuid)).toBeDefined());
      expect(proofs()).toEqual([]);
      await handle.close();
    });
  });

  it("settles a task-notification turn with its own receipt and no application-input correlation", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
    expect(handle.retirementBlocked).toBe(false);
    provider.messages.push(nativeFrames.taskNotification("task-1"));
    provider.messages.push(nativeFrames.state("running"));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("running"));
    expect(handle.retirementBlocked).toBe(true);
    expect((await projectionSnapshot(handle)).activeBackendTurnId).toBeDefined();
    // A send while Claude works is refused locally; the actor steers instead.
    await expect(handle.submit(submitInput("66666666-6666-4666-8666-666666666666", "Wait")))
      .rejects.toMatchObject({ backendCode: "claude_turn_already_active", crossedSubmissionBoundary: false });
    const settled = (await projectionSnapshot(handle)).orderedBackendTurnIds[0]!;
    provider.messages.push(nativeFrames.start("msg-notified"));
    // Partial text streams under the notification turn, as on reload.
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "turn_started" })));
    const notificationTurn = events.find(event => event.type === "turn_started")!;
    const notificationTurnId = notificationTurn.type === "turn_started" ? notificationTurn.turn.backendTurnId : "";
    expect(notificationTurnId).not.toBe(settled);
    expect(events.filter(event => event.type === "run_state_changed").at(-1)).toMatchObject({
      state: "running", activeBackendTurnId: notificationTurnId });
    provider.messages.push(nativeFrames.text("msg-notified", "The agents finished."));
    // An empty drain receipt for a coalesced notification does not end it.
    provider.messages.push(nativeFrames.result([], { origin: { kind: "task-notification" }, num_turns: 0, result: "" }));
    provider.messages.push(nativeFrames.state("running"));
    await vi.waitFor(() => expect(handle.retirementBlocked).toBe(true));
    expect((await projectionSnapshot(handle)).runState).toBe("running");
    provider.messages.push(nativeFrames.result([], { origin: { kind: "task-notification" } }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const live = await projectionSnapshot(handle);
    expect(live.orderedBackendTurnIds).toEqual([settled, notificationTurnId]);
    expect(live.turnsById[notificationTurnId]).toMatchObject({ status: "completed" });
    expect(live.turnsById[notificationTurnId]!.orderedBackendItemIds.map(id => JSON.stringify(live.itemsById[id])))
      .toEqual([expect.stringContaining("The agents finished.")]);
    expect(events.some(event => event.type === "resnapshot_required")).toBe(false);
    expect(writeTerminal).toHaveBeenCalledExactlyOnceWith(expect.anything(), BINDING.applicationThreadId,
      expect.objectContaining({ backendTurnId: notificationTurnId, status: "completed" }));
    expect(live.turnsById[notificationTurnId]!.completionCorrelations).toBeUndefined();
    expect(runStates(events)).toEqual(["running", "running", "idle"]);
    expect(handle.retirementBlocked).toBe(true);
    const nudges = events.filter(event => event.type === "background_activity_changed").length;
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(() => expect(handle.retirementBlocked).toBe(false));
    // Retirement eligibility changed without a run-state edge; re-evaluate it.
    expect(events.filter(event => event.type === "background_activity_changed").length).toBeGreaterThan(nudges);
    await handle.close();
  });

  it.each([
    { outcome: "completed", idleFirst: false },
    { outcome: "completed", idleFirst: true },
    { outcome: "failed", idleFirst: false },
    { outcome: "interrupted", idleFirst: false },
  ] as const)("settles a streamed notification answer from its exact $outcome result (idle first: $idleFirst)", async ({ outcome, idleFirst }) => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const priorTurnId = established.snapshot.orderedBackendTurnIds[0]!;
    provider.messages.push(nativeFrames.taskNotification("task-streamed"));
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.start("msg-streamed"));
    const answer = nativeFrames.text("msg-streamed", "Review finished.");
    if (answer.type !== "assistant") throw new Error("Wrong fixture");
    const streamed = { ...answer, message: { ...answer.message, stop_reason: null } };
    provider.messages.push(streamed);
    provider.messages.push({ type: "stream_event", uuid: crypto.randomUUID(), session_id: SESSION_ID,
      parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 5 } } } as unknown as SDKMessage);
    provider.messages.push({ type: "stream_event", uuid: crypto.randomUUID(), session_id: SESSION_ID,
      parent_tool_use_id: null, event: { type: "message_stop" } } as unknown as SDKMessage);
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).orderedBackendTurnIds).toHaveLength(2));
    const turnId = (await projectionSnapshot(handle)).orderedBackendTurnIds.at(-1)!;
    const drain = nativeFrames.result([], { origin: { kind: "task-notification" }, num_turns: 0, result: "" });
    provider.messages.push(drain);
    if (idleFirst) provider.messages.push(nativeFrames.state("idle"));
    // Drain and session state are not completion evidence for this answer.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await projectionSnapshot(handle)).turnsById[turnId]!.status).toBe("in_progress");
    expect(events.some(event => event.type === "turn_completed")).toBe(false);
    const result = nativeFrames.result([], { origin: { kind: "task-notification" },
      ...(outcome === "failed" ? { subtype: "error_during_execution", is_error: true,
        terminal_reason: "error", errors: ["The review failed."] } : {}),
      ...(outcome === "interrupted" ? { subtype: "error_during_execution", is_error: true,
        terminal_reason: "aborted_streaming", errors: [] } : {}),
    });
    provider.messages.push(result);
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).turnsById[turnId]!.status).toBe(outcome));
    const live = await projectionSnapshot(handle);
    expect(live.runState).toBe(outcome === "failed" ? "failed" : "idle");
    expect(live.turnsById[priorTurnId]).toEqual(established.snapshot.turnsById[priorTurnId]);
    expect(live.turnsById[turnId]!.completionCorrelations).toBeUndefined();
    expect(settings.listTerminalReceipts({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId)).toEqual([
      expect.objectContaining({ backendTurnId: turnId, status: outcome, providerResultUuid: result.uuid }),
    ]);
    const completionIndex = events.findIndex(event => event.type === "turn_completed" && event.turn.backendTurnId === turnId);
    expect(completionIndex).toBeGreaterThanOrEqual(0);
    expect(completionIndex).toBeLessThan(events.findIndex(event => event.type === "run_state_changed" &&
      event.state === (outcome === "failed" ? "failed" : "idle")));
    if (outcome === "completed") {
      expect(Object.values(live.itemsById).find(item => item.semanticKind === "assistant_message" &&
        item.markdown.text === "Review finished.")).toMatchObject({ responsePhase: "final" });
    }
    await handle.close();
    const notification = { type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID,
      parent_tool_use_id: null, parent_agent_id: null, origin: { kind: "task-notification" },
      message: { role: "user", content: "<task-notification>Review complete</task-notification>" } } as SessionMessage;
    const reloaded = createHandle(fixture(), vi.fn(), { settings, resumeSession: true,
      initialMessages: [...settledTurn, notification, { ...streamed, parent_agent_id: null } as SessionMessage] }).handle;
    expect((await projectionSnapshot(reloaded)).turnsById[turnId]).toEqual(live.turnsById[turnId]);
    await reloaded.close();
  });

  it("does not apply a replayed provider result to the next notification turn", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    const firstResult = nativeFrames.result([], { origin: { kind: "task-notification" } });
    for (const id of ["first", "second"]) {
      provider.messages.push(nativeFrames.taskNotification(`task-${id}`));
      provider.messages.push(nativeFrames.state("running"));
      provider.messages.push(nativeFrames.start(`msg-${id}`));
      const answer = nativeFrames.text(`msg-${id}`, id);
      if (answer.type !== "assistant") throw new Error("Wrong fixture");
      provider.messages.push({ ...answer, message: { ...answer.message, stop_reason: null } });
      await vi.waitFor(async () => expect((await projectionSnapshot(handle)).orderedBackendTurnIds).toHaveLength(id === "first" ? 2 : 3));
      if (id === "first") {
        provider.messages.push(firstResult);
        await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
      }
    }
    provider.messages.push(firstResult);
    await new Promise(resolve => setTimeout(resolve, 20));
    const snapshot = await projectionSnapshot(handle);
    expect(snapshot.runState).toBe("running");
    expect(snapshot.turnsById[snapshot.orderedBackendTurnIds.at(-1)!]!.status).toBe("in_progress");
    expect(settings.listTerminalReceipts({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId)).toHaveLength(1);
    provider.messages.push(nativeFrames.result([], { origin: { kind: "task-notification" } }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    expect(settings.listTerminalReceipts({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId)).toHaveLength(2);
    await handle.close();
  });

  it("does not apply a replayed provider result to a newer Sedes input", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    provider.messages.push(nativeFrames.taskNotification("task-before-send"));
    provider.messages.push(nativeFrames.start("msg-before-send"));
    provider.messages.push(nativeFrames.text("msg-before-send", "Review complete."));
    const result = nativeFrames.result([], { origin: { kind: "task-notification" } });
    provider.messages.push(result);
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).orderedBackendTurnIds).toHaveLength(2));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const nextOperation = crypto.randomUUID();
    const submitted = handle.submit(submitInput(nextOperation, "Next request"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.lifecycle(nextOperation, "started"));
    await expect(submitted).resolves.toMatchObject({ accepted: true });
    const resultRead = vi.spyOn(settings, "findTerminalResult");
    provider.messages.push(result);
    await vi.waitFor(() => expect(resultRead).toHaveBeenCalledWith(expect.anything(), BINDING.applicationThreadId, result.uuid));
    const current = await projectionSnapshot(handle);
    expect(current.runState).toBe("running");
    const owned = current.turnsById[current.activeBackendTurnId!]!;
    expect(owned).toMatchObject({ status: "in_progress", completionCorrelations: [nextOperation] });
    expect(settings.listTerminalReceipts({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId)).toHaveLength(1);
    provider.messages.push(nativeFrames.result([nextOperation]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    await handle.close();
  });

  it("finishes publication when the current provider result was already persisted", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    provider.messages.push(nativeFrames.taskNotification("task-persisted"));
    provider.messages.push(nativeFrames.start("msg-persisted"));
    const answer = nativeFrames.text("msg-persisted", "Completed before the acknowledgement was lost.");
    if (answer.type !== "assistant") throw new Error("Wrong fixture");
    provider.messages.push({ ...answer, message: { ...answer.message, stop_reason: null } });
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).orderedBackendTurnIds).toHaveLength(2));
    const turnId = (await projectionSnapshot(handle)).activeBackendTurnId!;
    const result = nativeFrames.result([], { origin: { kind: "task-notification" } });
    // Receipt storage succeeded before projection/publication. Retained replay
    // must finish that same owner rather than discard its only terminal event.
    settings.writeTerminalReceipt({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId, {
      backendTurnId: turnId, status: "completed", providerResultUuid: result.uuid, terminalAt: Date.now(), now: Date.now(),
    });
    provider.messages.push(result);
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    expect((await projectionSnapshot(handle)).turnsById[turnId]!.status).toBe("completed");
    await handle.close();
  });

  it("keeps an empty notification drain idle without manufacturing a turn receipt", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    provider.messages.push(nativeFrames.taskNotification("task-empty"));
    provider.messages.push(nativeFrames.state("running"));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("running"));
    provider.messages.push(nativeFrames.result([], { origin: { kind: "task-notification" }, num_turns: 0, result: "" }));
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    expect((await projectionSnapshot(handle)).orderedBackendTurnIds).toHaveLength(1);
    expect(settings.listTerminalReceipts({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId)).toEqual([]);
    await handle.close();
  });

  it("keeps Stop pending when the stopped turn's live boundary opens", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    provider.messages.push(nativeFrames.taskNotification("task-1"));
    provider.messages.push(nativeFrames.state("running"));
    await vi.waitFor(() => expect(runStates(events)).toEqual(["running"]));
    try {
      vi.useFakeTimers();
      await handle.interrupt({ applicationOperationId: crypto.randomUUID(),
        deadlineAt: Date.now() + 30_000});
      expect(runStates(events)).toEqual(["running", "stopping"]);
      // Claude's first response opens the turn's own boundary while stopping.
      provider.messages.push(nativeFrames.start("msg-notified"));
      await vi.advanceTimersByTimeAsync(10);
      const opened = events.find(event => event.type === "turn_started");
      expect(opened).toBeDefined();
      expect(runStates(events).at(-1)).toBe("stopping");
      expect(events.filter(event => event.type === "run_state_changed").at(-1)).toMatchObject({
        activeBackendTurnId: opened?.type === "turn_started" ? opened.turn.backendTurnId : "" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(runStates(events).at(-1)).toBe("stopping");
    } finally {
      vi.useRealTimers();
    }
    await handle.close();
  });

  it("projects a live notification turn exactly as reload does, and keeps a peer turn merged as history does", async () => {
    const turnsOf = (snapshot: Awaited<ReturnType<typeof projectionSnapshot>>) => snapshot.orderedBackendTurnIds.map(id => ({
      id, status: snapshot.turnsById[id]!.status,
      items: snapshot.turnsById[id]!.orderedBackendItemIds.map(itemId => {
        const { backendItemId, backendTurnId, sourceOrder, semanticKind } = snapshot.itemsById[itemId]!;
        return { backendItemId, backendTurnId, sourceOrder, semanticKind };
      }),
    }));
    const notification = { type: "user", uuid: "88888888-8888-4888-8888-888888888888", session_id: SESSION_ID,
      parent_tool_use_id: null, parent_agent_id: null, origin: { kind: "task-notification" },
      message: { role: "user", content: "<task-notification>\n<task-id>task-1</task-id>\n<status>completed</status>\n</task-notification>" } } as SessionMessage;
    const response = (messageId: string, text: string) => ({ ...nativeFrames.text(messageId, text), uuid: crypto.randomUUID() });
    for (const kind of ["task-notification", "peer"] as const) {
      const provider = fixture();
      const { handle } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
      await handle.establishProjection({ signal: new AbortController().signal });
      if (kind === "task-notification") provider.messages.push(nativeFrames.taskNotification("task-1"));
      provider.messages.push(nativeFrames.state("running"));
      provider.messages.push(nativeFrames.start("msg-follow-up"));
      const durable = response("msg-follow-up", "Follow-up answer");
      provider.messages.push(durable);
      provider.messages.push(nativeFrames.result([], { origin: { kind } }));
      await vi.waitFor(async () => {
        const current = await projectionSnapshot(handle);
        expect(JSON.stringify(current)).toContain("Follow-up answer");
        expect(current.runState).toBe("idle");
      });
      const live = await projectionSnapshot(handle);
      // Provider history keeps the notification row but drops a peer's isMeta row.
      const history = [...settledTurn, ...(kind === "task-notification" ? [notification] : []),
        { ...durable, parent_agent_id: null } as unknown as SessionMessage];
      const reloaded = createHandle(fixture(), vi.fn(), { initialMessages: history, resumeSession: true }).handle;
      expect(turnsOf(live)).toEqual(turnsOf(await projectionSnapshot(reloaded)));
      expect(live.orderedBackendTurnIds).toHaveLength(kind === "task-notification" ? 2 : 1);
      await reloaded.close();
      await handle.close();
    }
  });

  it.each([
    { observed: true, origin: "peer", turns: 1 },
    { observed: false, origin: "task-notification", turns: 2 },
  ] as const)("corrects a live boundary from exact result provenance (notification frame $observed, $origin)", async ({ observed, origin, turns }) => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    if (observed) provider.messages.push(nativeFrames.taskNotification("task-1"));
    provider.messages.push(nativeFrames.start("msg-follow-up"));
    provider.messages.push(nativeFrames.text("msg-follow-up", "Follow-up answer"));
    provider.messages.push(nativeFrames.result([], { origin: { kind: origin } }));
    await vi.waitFor(() => expect(events).toContainEqual({ type: "resnapshot_required", reason: "history_changed" }));
    const corrected = await projectionSnapshot(handle);
    expect(corrected.runState).toBe("idle");
    expect(corrected.orderedBackendTurnIds).toHaveLength(turns);
    expect(JSON.stringify(corrected.turnsById[corrected.orderedBackendTurnIds.at(-1)!]!.orderedBackendItemIds
      .map(id => corrected.itemsById[id]))).toContain("Follow-up answer");
    await expect(handle.captureSubmissionRetryAnchor()).resolves.toContain('"messageCount":3');
    await handle.close();
  });

  it.each([false, true])("keeps a failed peer continuation idle without a separate turn (notification observed: %s)", async (observed) => {
    const settings = repository();
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    const turnId = projectClaudeHistory(settledTurn).snapshot.orderedBackendTurnIds[0]!;
    const originalReceipt = settings.writeTerminalReceipt(scope, BINDING.applicationThreadId, {
      backendTurnId: turnId, status: "completed", providerResultUuid: crypto.randomUUID(), terminalAt: 100, now: 100,
    });
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { settings, initialMessages: settledTurn, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
    if (observed) provider.messages.push(nativeFrames.taskNotification("task-peer-continuation"));
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.start("msg-peer-continuation"));
    const answer = nativeFrames.text("msg-peer-continuation", "Peer follow-up before its later failure.");
    provider.messages.push(answer);
    await vi.waitFor(async () => expect(JSON.stringify(await projectionSnapshot(handle))).toContain("Peer follow-up before its later failure."));
    provider.messages.push(nativeFrames.result([], { origin: { kind: "peer" },
      subtype: "error_during_execution", is_error: true, terminal_reason: "error", errors: ["Peer follow-up failed."] }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).not.toBe("running"));
    const live = await projectionSnapshot(handle);
    expect(live.runState).toBe("idle");
    expect(live.orderedBackendTurnIds).toEqual([turnId]);
    expect(live.turnsById[turnId]).toMatchObject({ status: "completed", completionCorrelations: [OPERATION_ID] });
    expect(writeTerminal).not.toHaveBeenCalled();
    expect(settings.listTerminalReceipts(scope, BINDING.applicationThreadId)).toEqual([originalReceipt]);
    await handle.close();
    const reloaded = createHandle(fixture(), vi.fn(), { settings, resumeSession: true,
      initialMessages: [...settledTurn, { ...answer, parent_agent_id: null } as SessionMessage] }).handle;
    const restored = await projectionSnapshot(reloaded);
    expect(restored.runState).toBe(live.runState);
    expect(restored.turnsById).toEqual(live.turnsById);
    expect(restored.itemsById).toEqual(live.itemsById);
    expect(settings.listTerminalReceipts(scope, BINDING.applicationThreadId)).toEqual([originalReceipt]);
    await reloaded.close();
  });

  it("stops a turn Claude started itself", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.start("msg-peer"));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("running"));
    const active = (await projectionSnapshot(handle)).activeBackendTurnId!;
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    expect(provider.controls.interrupt).toHaveBeenCalledOnce();
    expect((await projectionSnapshot(handle)).runState).toBe("stopping");
    provider.messages.push(nativeFrames.result([], { subtype: "error_during_execution", is_error: true,
      terminal_reason: "aborted_streaming", errors: [] }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    expect(writeTerminal).not.toHaveBeenCalled();
    await handle.close();
  });

  it("lets a steer take over a turn Claude started and settles it on the steer's own turn", async () => {
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
    const steerId = "77777777-7777-4777-8777-777777777777";
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.start("msg-meta"));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("running"));
    await expect(handle.steer({ ...submitInput(steerId, "Use this instead"), target: { kind: "conversation" } }))
      .resolves.toMatchObject({ status: "pending_materialization" });
    await provider.prompt()[Symbol.asyncIterator]().next();
    // A message folded into a meta turn takes it over from its start, and
    // later takes over its reply stamps.
    provider.messages.push(nativeFrames.lifecycle(steerId, "started"));
    await vi.waitFor(async () => {
      const taken = await projectionSnapshot(handle);
      expect(taken.runState).toBe("running");
      expect(taken.turnsById[taken.activeBackendTurnId!]!.completionCorrelations).toEqual([steerId]);
    });
    expect(settings.listSteerOperations({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
      BINDING.applicationThreadId).get(steerId)).toBe(steerId);
    provider.messages.push(nativeFrames.start("msg-steered", [steerId]));
    provider.messages.push(nativeFrames.text("msg-steered", "Following the steer.", [steerId]));
    provider.messages.push(nativeFrames.result([steerId]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const history = await handle.history({ limit: 10 });
    const steered = history.turnsById[history.orderedBackendTurnIds.at(-1)!]!;
    expect(steered.completionCorrelations).toEqual([steerId]);
    expect(writeTerminal).toHaveBeenCalledOnce();
    expect(writeTerminal).toHaveBeenCalledWith(expect.anything(), BINDING.applicationThreadId,
      expect.objectContaining({ backendTurnId: steered.backendTurnId, status: "completed" }));
    await handle.close();
  });

  it("re-applies only a settings axis the live query has not confirmed", async () => {
    const provider = fixture({ initModel: "claude-opus-5" });
    const { handle } = createHandle(provider);
    await handle.establishProjection({ signal: new AbortController().signal });
    const inputs = provider.prompt()[Symbol.asyncIterator]();
    const turn = async (operationId: string) => {
      const submitted = handle.submit(submitInput(operationId, `Turn ${operationId}`));
      await inputs.next();
      provider.messages.push(nativeFrames.lifecycle(operationId, "started"));
      await submitted;
      provider.messages.push(nativeFrames.result([operationId]));
      await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    };
    await turn("a1111111-1111-4111-8111-111111111111");
    expect(provider.controls.setModel).toHaveBeenCalledExactlyOnceWith("claude-sonnet-5");
    expect(provider.controls.setPermissionMode).not.toHaveBeenCalled();
    expect(provider.controls.applyFlagSettings).toHaveBeenCalledOnce();
    await turn("a2222222-2222-4222-8222-222222222222");
    expect(provider.controls.setModel).toHaveBeenCalledOnce();
    // Claude reports a mode change; the next send restores the desired mode.
    provider.messages.push({ type: "system", subtype: "status", status: null, permissionMode: "acceptEdits",
      uuid: crypto.randomUUID(), session_id: SESSION_ID } as SDKMessage);
    await vi.waitFor(async () => expect((await handle.backendCapabilities()).revision).toContain("acceptEdits"));
    await turn("a3333333-3333-4333-8333-333333333333");
    expect(provider.controls.setPermissionMode).toHaveBeenCalledExactlyOnceWith("default");
    expect(provider.controls.setModel).toHaveBeenCalledOnce();
    expect(provider.controls.applyFlagSettings).toHaveBeenCalledOnce();
    await handle.close();
  });

  it("keeps the first receipt and the attachment when a later result conflicts with it", async () => {
    const provider = fixture();
    const onError = vi.fn();
    const release = vi.fn();
    const { handle, settings } = createHandle(provider, release, { onError });
    await handle.establishProjection({ signal: new AbortController().signal });
    const submitted = handle.submit(submitInput(OPERATION_ID, "Conflict"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.lifecycle(OPERATION_ID, "started"));
    await submitted;
    const turnId = (await projectionSnapshot(handle)).activeBackendTurnId!;
    settings.writeTerminalReceipt({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId },
      BINDING.applicationThreadId, { backendTurnId: turnId, status: "failed", failureMessage: "Earlier failure",
        providerResultUuid: crypto.randomUUID(), terminalAt: 1, now: 1 });
    provider.messages.push(nativeFrames.text("msg-conflict", "Late success", [OPERATION_ID]));
    provider.messages.push(nativeFrames.result([OPERATION_ID]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("failed"));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "claude_terminal_receipt_status_conflict" }));
    expect(release).not.toHaveBeenCalled();
    provider.messages.push(nativeFrames.state("idle"));
    await expect(handle.usage()).resolves.toBeDefined();
    await handle.close();
  });
});

describe("Claude compaction, lost processes, and bounded Stop", () => {
  const PROMPT_ID = "a1000000-0000-4000-8000-000000000001";
  const KEPT_CALL = "a1000000-0000-4000-8000-000000000002";
  const KEPT_RESULT = "a1000000-0000-4000-8000-000000000003";
  const SUMMARY_ID = "a1000000-0000-4000-8000-000000000004";
  const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
  const submitInput = (text: string) => ({
    applicationOperationId: PROMPT_ID, mutationId: "mutation-compacted", source: { kind: "user" as const },
    reconciliationToken: "reconcile-compacted", text, contextExcerpts: [], attachments: [], taskContexts: [],
  });
  const settledTurn = [
    { type: "user", uuid: OPERATION_ID, session_id: SESSION_ID, parent_tool_use_id: null, parent_agent_id: null,
      message: { role: "user", content: "Summarize the notes" } },
    { type: "assistant", uuid: "a1000000-0000-4000-8000-000000000010", session_id: SESSION_ID,
      parent_tool_use_id: null, parent_agent_id: null,
      message: { id: "msg-settled", role: "assistant", content: [{ type: "text", text: "Three notes." }],
        stop_reason: "end_turn", usage: {} } },
  ] as SessionMessage[];
  const unanswered = { type: "user", uuid: PROMPT_ID, session_id: SESSION_ID, parent_tool_use_id: null,
    parent_agent_id: null, message: { role: "user", content: "Refactor the parser" } } as SessionMessage;
  const keptCall = { type: "assistant", uuid: KEPT_CALL, session_id: SESSION_ID, parent_tool_use_id: null,
    user_message_uuid: PROMPT_ID, user_message_uuids: [PROMPT_ID],
    message: { id: "msg-kept", type: "message", role: "assistant", model: "claude-sonnet-5", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_kept", name: "Read", input: { file_path: "/workspace/parser.ts" } }],
      usage: { input_tokens: 1, output_tokens: 1 } } } as unknown as SDKMessage;
  const keptResult = { type: "user", uuid: KEPT_RESULT, session_id: SESSION_ID, parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_kept", content: "parser source" }] } } as SDKMessage;
  const boundary = (preserved: readonly string[]) => ({ type: "system", subtype: "compact_boundary", uuid: crypto.randomUUID(),
    session_id: SESSION_ID, compact_metadata: { trigger: "auto", pre_tokens: 970_000,
      preserved_messages: { anchor_uuid: SUMMARY_ID, uuids: [...preserved] } } }) as unknown as SDKMessage;
  const summary = { type: "user", uuid: SUMMARY_ID, session_id: SESSION_ID, parent_tool_use_id: null, isSynthetic: true,
    timestamp: "2026-09-26T10:00:00.000Z",
    message: { role: "user", content: "This session is being continued from a previous conversation. Summary: synthetic." } } as SDKMessage;
  const runStates = (events: readonly BackendConversationEvent[]) =>
    events.flatMap(event => event.type === "run_state_changed" ? [event.state] : []);
  const shape = (snapshot: Awaited<ReturnType<typeof projectionSnapshot>>) => snapshot.orderedBackendTurnIds.map(id => ({
    id, status: snapshot.turnsById[id]!.status,
    items: snapshot.turnsById[id]!.orderedBackendItemIds.map(itemId => {
      const { backendItemId, sourceOrder, semanticKind } = snapshot.itemsById[itemId]!;
      return { backendItemId, sourceOrder, semanticKind };
    }),
  }));

  /** A submitted turn that ran one tool round before Claude compacted it. */
  async function compactedTurn() {
    const provider = fixture();
    const created = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    const established = await created.handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const submitted = created.handle.submit(submitInput("Refactor the parser"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.lifecycle(PROMPT_ID, "started"));
    await submitted;
    provider.messages.push(keptCall);
    provider.messages.push(keptResult);
    provider.messages.push(boundary([KEPT_CALL, KEPT_RESULT, crypto.randomUUID()]));
    provider.messages.push(summary);
    await vi.waitFor(() => expect(events).toContainEqual({ type: "resnapshot_required", reason: "history_changed" }));
    const turnId = (await projectionSnapshot(created.handle)).activeBackendTurnId!;
    return { ...created, provider, events, turnId };
  }

  it("keeps an external synthetic input distinct from the following compaction summary", async () => {
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    await handle.establishProjection({ signal: new AbortController().signal });
    provider.messages.push(boundary([]));
    provider.messages.push({ type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      isSynthetic: true, origin: { kind: "peer" }, message: { role: "user", content: "External hand-back." } } as SDKMessage);
    provider.messages.push(summary);
    await vi.waitFor(async () => expect((await handle.usage()).counters?.compactions).toBe(1));
    const snapshot = await projectionSnapshot(handle);
    expect(JSON.stringify(Object.values(snapshot.itemsById).filter(item => item.semanticKind === "compaction")))
      .toContain("Summary: synthetic.");
    expect(JSON.stringify(Object.values(snapshot.itemsById).filter(item => item.semanticKind === "user_message")))
      .toContain("External hand-back.");
    await handle.close();
  });

  it("keeps a turn Claude compacts, shows the summary as its marker, and settles it with its own result", async () => {
    const { handle, settings, provider, events, turnId } = await compactedTurn();
    const compacted = await projectionSnapshot(handle);
    expect(compacted.orderedBackendTurnIds).toHaveLength(2);
    expect(compacted).toMatchObject({ runState: "running", activeBackendTurnId: turnId });
    // History puts the summary before the output the compaction kept; so does the live view.
    expect(shape(compacted)[1]!.items.map(item => item.semanticKind))
      .toEqual(["user_message", "compaction", "file_read"]);
    // The summary is never a prompt.
    expect(JSON.stringify(Object.values(compacted.itemsById).filter(item => item.semanticKind === "user_message")))
      .not.toContain("This session is being continued");
    provider.messages.push(nativeFrames.start("msg-after"));
    const answer = { ...nativeFrames.text("msg-after", "The parser is refactored."), uuid: "a1000000-0000-4000-8000-000000000005" } as SDKMessage;
    provider.messages.push(answer);
    const result = nativeFrames.result([PROMPT_ID]);
    provider.messages.push(result);
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(() => expect(runStates(events).at(-1)).toBe("idle"));
    const live = await projectionSnapshot(handle);
    expect(live.turnsById[turnId]).toMatchObject({ status: "completed" });
    expect(settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId }))
      .toMatchObject({ status: "completed", providerResultUuid: (result as { uuid: string }).uuid });
    expect(live.itemsById[live.turnsById[turnId]!.orderedBackendItemIds[1]!]).toMatchObject({
      semanticKind: "compaction", summary: { text: expect.stringContaining("Summary: synthetic.") } });
    expect(await handle.usage()).toMatchObject({ counters: { compactions: 1 } });
    expect((await handle.backendCapabilities()).branching).toMatchObject({ availability: "available",
      fidelity: { compaction: true, limitations: expect.arrayContaining([
        { text: expect.stringContaining("a fork copies only the compaction summary and the turns after it") }]) } });
    await handle.close();

    // Provider history, read tip-correctly across the boundary, projects the same turns and items.
    const history = [...settledTurn, { ...unanswered, message: { role: "user", content: "Refactor the parser" } },
      { ...summary, parent_agent_id: null, isCompactSummary: true },
      { ...keptCall, parent_agent_id: null }, { ...keptResult, parent_agent_id: null },
      { ...answer, parent_agent_id: null }] as unknown as SessionMessage[];
    const reloaded = createHandle(fixture(), vi.fn(), { settings, initialMessages: history, resumeSession: true }).handle;
    expect(shape(await projectionSnapshot(reloaded))).toEqual(shape(live));
    await reloaded.close();
  });

  it("never publishes an unforkable reason on a turn that is still running", async () => {
    // Claude answered, then compacted before its result: the answer precedes
    // the compaction, so history calls the turn completed but unforkable.
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: settledTurn, resumeSession: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const submitted = handle.submit(submitInput("Refactor the parser"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.lifecycle(PROMPT_ID, "started"));
    await submitted;
    provider.messages.push(nativeFrames.text("msg-answer", "Refactored.", [PROMPT_ID]));
    provider.messages.push(boundary([]));
    provider.messages.push(summary);
    await vi.waitFor(async () => expect(Object.values((await projectionSnapshot(handle)).itemsById)
      .some(item => item.semanticKind === "compaction")).toBe(true));
    const live = await projectionSnapshot(handle);
    const turnId = live.activeBackendTurnId!;
    expect(live).toMatchObject({ runState: "running" });
    expect(backendConversationSnapshotSchema.safeParse(live).success).toBe(true);
    expect(live.turnsById[turnId]).toEqual(expect.objectContaining({ status: "in_progress" }));
    for (const key of ["forkUnavailableReason", "endedBy", "completedAt"]) {
      expect(live.turnsById[turnId]).not.toHaveProperty(key);
    }
    const turnEvents = events.flatMap(event => "turn" in event ? [event.turn] : []);
    expect(turnEvents.length).toBeGreaterThan(0);
    for (const turn of turnEvents) expect(backendTurnSchema.safeParse(turn).success).toBe(true);
    // The earlier turn became unforkable; that change alone is published.
    const earlier = live.orderedBackendTurnIds[0]!;
    expect(events).toContainEqual({ type: "turn_updated", turn: expect.objectContaining({ backendTurnId: earlier,
      status: "completed", forkUnavailableReason: { text: expect.stringContaining("before its latest compaction") } }) });
    provider.messages.push(nativeFrames.result([PROMPT_ID]));
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(() => expect(runStates(events).at(-1)).toBe("idle"));
    expect((await projectionSnapshot(handle)).turnsById[turnId]).toMatchObject({ status: "completed",
      forkUnavailableReason: { text: expect.stringContaining("before its latest compaction") } });
    await handle.close();
  });

  it("settles Stop during a compacted turn with Claude's interrupted result", async () => {
    const { handle, settings, provider, events, turnId } = await compactedTurn();
    await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
    expect(runStates(events).at(-1)).toBe("stopping");
    const result = nativeFrames.result([PROMPT_ID], { terminal_reason: "aborted_streaming" });
    provider.messages.push(result);
    await vi.waitFor(() => expect(runStates(events).at(-1)).toBe("idle"));
    expect(settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId }))
      .toMatchObject({ status: "interrupted", providerTerminalReason: "aborted_streaming" });
    await handle.close();
  });

  it("marks a trailing unfinished turn interrupted once a fresh launch proves its process gone, exactly once", async () => {
    const settings = repository();
    const writes = vi.spyOn(settings, "writeTerminalReceipt");
    const history = [...settledTurn, unanswered, { ...keptCall, parent_agent_id: null } as unknown as SessionMessage];
    const first = createHandle(fixture(), vi.fn(), { settings, initialMessages: history, resumeSession: true }).handle;
    const snapshot = await projectionSnapshot(first);
    const turnId = snapshot.orderedBackendTurnIds[1]!;
    expect(snapshot.runState).toBe("idle");
    expect(snapshot.turnsById[turnId]).toMatchObject({ status: "interrupted", endedBy: "interrupted" });
    expect(snapshot.turnsById[turnId]!.orderedBackendItemIds.map(id => snapshot.itemsById[id])).toEqual([
      expect.objectContaining({ semanticKind: "user_message" }),
      expect.objectContaining({ semanticKind: "file_read", status: "interrupted" }),
      expect.objectContaining({ semanticKind: "notice", tone: "warning", text: { text:
        "Claude Code stopped before this turn finished. Sedes marked it interrupted when the conversation reopened." } }),
    ]);
    expect(settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId }))
      .toMatchObject({ status: "interrupted", providerTerminalReason: "process_lost", providerResultUuid: null });
    await first.close();
    const reopened = createHandle(fixture(), vi.fn(), { settings, initialMessages: history, resumeSession: true }).handle;
    expect(shape(await projectionSnapshot(reopened))).toEqual(shape(snapshot));
    expect(writes).toHaveBeenCalledOnce();
    await reopened.close();
  });

  it("marks a lost turn that ended on a tool result although its thinking row carries the tool_use stop reason", async () => {
    // Claude Code 2.1.28x stamps every block row with its message's final stop reason.
    const thinking = { type: "assistant", uuid: "a1000000-0000-4000-8000-000000000011", session_id: SESSION_ID,
      parent_tool_use_id: null, parent_agent_id: null, timestamp: "2026-09-26T10:00:00.000Z",
      message: { id: "msg-kept", role: "assistant", stop_reason: "tool_use",
        content: [{ type: "thinking", thinking: "Read the parser first.", signature: "s" }], usage: {} } } as SessionMessage;
    const settings = repository();
    const history = [...settledTurn, unanswered, thinking, { ...keptCall, parent_agent_id: null },
      { ...keptResult, parent_agent_id: null }] as unknown as SessionMessage[];
    const { handle } = createHandle(fixture(), vi.fn(), { settings, initialMessages: history, resumeSession: true });
    const snapshot = await projectionSnapshot(handle);
    const turnId = snapshot.orderedBackendTurnIds[1]!;
    expect(snapshot.runState).toBe("idle");
    expect(snapshot.turnsById[turnId]).toMatchObject({ status: "interrupted", endedBy: "interrupted" });
    expect(snapshot.turnsById[turnId]).not.toHaveProperty("forkUnavailableReason");
    expect(settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId }))
      .toMatchObject({ status: "interrupted", providerTerminalReason: "process_lost" });
    await handle.close();
  });

  it("leaves the turn alone when Claude Code already closed it", async () => {
    const closure = { type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      parent_agent_id: null, timestamp: "2026-09-26T10:00:00.000Z", message: { id: crypto.randomUUID(), role: "assistant",
        model: "<synthetic>", content: [{ type: "text", text: "No response requested." }], stop_reason: "stop_sequence", usage: {} } } as SessionMessage;
    const settings = repository();
    const writes = vi.spyOn(settings, "writeTerminalReceipt");
    const provider = fixture();
    const { handle } = createHandle(provider, vi.fn(), { settings, resumeSession: true,
      initialMessages: [...settledTurn, unanswered, closure] });
    const snapshot = await projectionSnapshot(handle);
    expect(snapshot.runState).toBe("idle");
    provider.messages.push(nativeFrames.state("idle"));
    provider.messages.push(nativeFrames.state("running"));
    await vi.waitFor(() => expect(handle.retirementBlocked).toBe(true));
    expect(writes).not.toHaveBeenCalled();
    await handle.close();
  });

  it("closes the old turn in the baseline while Claude handles startup without a later live completion", async () => {
    const provider = fixture();
    const settings = repository();
    const { handle } = createHandle(provider, vi.fn(), { settings, initialMessages: [...settledTurn, unanswered],
      resumeSession: true, claudeRunning: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const turnId = established.snapshot.orderedBackendTurnIds.at(-1)!;
    expect(established.snapshot.runState).toBe("idle");
    expect(established.snapshot.turnsById[turnId]).toMatchObject({ status: "interrupted" });
    expect(settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId }))
      .toMatchObject({ providerTerminalReason: "process_lost" });
    provider.messages.push(nativeFrames.state("idle"));
    await vi.waitFor(() => expect(handle.retirementBlocked).toBe(false));
    expect(events.filter(event => event.type === "turn_completed")).toEqual([]);
    await handle.close();
  });

  it("keeps the lost turn closed when Claude starts this attachment's next input", async () => {
    const steerId = "a1000000-0000-4000-8000-000000000021";
    const provider = fixture();
    const settings = repository();
    const { handle } = createHandle(provider, vi.fn(), { settings, initialMessages: [...settledTurn, unanswered],
      resumeSession: true, claudeRunning: true });
    const initial = await projectionSnapshot(handle);
    const lostTurn = initial.orderedBackendTurnIds.at(-1)!;
    expect(initial.turnsById[lostTurn]?.status).toBe("interrupted");
    const events: BackendConversationEvent[] = [];
    handle.subscribe(event => events.push(event));
    await handle.steer({ applicationOperationId: steerId, mutationId: "steer-after-loss", reconciliationToken: "steer-after-loss",
      target: { kind: "conversation" }, text: "Try again", contextExcerpts: [], taskContexts: [], attachments: [] });
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.start("msg-steered", [steerId]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).turnsById[lostTurn]).toMatchObject({ status: "interrupted" }));
    const snapshot = await projectionSnapshot(handle);
    expect(snapshot).toMatchObject({ runState: "running" });
    expect(snapshot.activeBackendTurnId).not.toBe(lostTurn);
    expect(settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: lostTurn }))
      .toMatchObject({ providerTerminalReason: "process_lost" });
    expect(events.filter(event => event.type === "turn_completed")).toEqual([]);
    await handle.close();
  });

  it.each(["idle", "failed"] as const)(
    "does not treat a fresh persistent launch handling its startup message as a turn Claude started (%s)", async (settled) => {
      // Claude reports running for Sedes' startup message, answers it with a
      // result naming only that message, and reports idle; the owner holds
      // those frames until history is installed.
      const settings = repository();
      const provider = fixture();
      if (settled === "failed") {
        settings.writeTerminalReceipt({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId, {
          backendTurnId: projectClaudeHistory(settledTurn).snapshot.orderedBackendTurnIds.at(-1)!, status: "failed",
          failureMessage: "Synthetic failure", providerTerminalReason: "error_during_execution",
          providerResultUuid: "a1000000-0000-4000-8000-000000000031", terminalAt: 1, now: 1 });
      }
      const retained = retainedRuntime(provider, [], undefined, { reattached: false, afterStart: (startup) => [
        nativeFrames.state("running"), nativeFrames.lifecycle(startup, "started"),
        nativeFrames.result([startup]), nativeFrames.lifecycle(startup, "completed"), nativeFrames.state("idle")] });
      const { handle } = createHandle(provider, vi.fn(), { settings, runtimeClient: retained.runtime,
        initialMessages: settledTurn, resumeSession: true });
      const events: BackendConversationEvent[] = [];
      handle.subscribe(event => events.push(event));
      const snapshot = await projectionSnapshot(handle);
      expect(snapshot.runState).toBe(settled);
      expect(snapshot.activeBackendTurnId).toBeUndefined();
      expect(runStates(events)).toEqual([]);
      // A turn Claude then starts on its own is still modelled.
      provider.messages.push(nativeFrames.state("running"));
      await vi.waitFor(() => expect(runStates(events)).toEqual(["running"]));
      provider.messages.push(nativeFrames.state("idle"));
      await vi.waitFor(() => expect(runStates(events)).toEqual(["running", "idle"]));
      await handle.close();
    },
  );

  it("never marks the running turn of a reattached query", async () => {
    const provider = fixture();
    const retained = retainedRuntime(provider, []);
    const settings = repository();
    const writes = vi.spyOn(settings, "writeTerminalReceipt");
    const { handle } = createHandle(provider, vi.fn(), { settings, runtimeClient: retained.runtime,
      initialMessages: [...settledTurn, unanswered], resumeSession: true });
    expect((await projectionSnapshot(handle)).runState).toBe("running");
    expect(writes).not.toHaveBeenCalled();
    await handle.close();
  });

  it("does not close a turn opened by a fresh resumed query while its startup output is drained", async () => {
    const provider = fixture();
    const inputId = "a1000000-0000-4000-8000-000000000045";
    const retained = retainedRuntime(provider, [], undefined, { reattached: false, afterStart: startup => [
      nativeFrames.result([startup]), nativeFrames.state("running"),
      { type: "user", uuid: inputId, session_id: SESSION_ID, parent_tool_use_id: null,
        message: { role: "user", content: "New input received by this query" } } as SDKMessage,
    ] });
    const { handle, settings } = createHandle(provider, vi.fn(), { runtimeClient: retained.runtime,
      initialMessages: settledTurn, resumeSession: true });
    const snapshot = await projectionSnapshot(handle);
    const turnId = snapshot.activeBackendTurnId!;
    expect(snapshot.turnsById[turnId]).toMatchObject({ status: "in_progress", completionCorrelations: [inputId] });
    expect(settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId })).toBeUndefined();
    await handle.close();
  });

  it("marks retained results and their replacement snapshot as recovered, then keeps a later result live", async () => {
    const provider = fixture();
    const retained = retainedRuntime(provider, []);
    const { handle, settings } = createHandle(provider, vi.fn(), { runtimeClient: retained.runtime,
      initialMessages: [...settledTurn, unanswered], resumeSession: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const recoveredTurnId = established.snapshot.activeBackendTurnId!;
    const events: BackendConversationEvent[] = [];
    const unsubscribe = established.subscribeFromNext(({ event }) => events.push(event));
    await retained.replayRetained([
      nativeFrames.text("msg-recovered", "Completed during carrier loss", [PROMPT_ID]),
    ]);
    const awaitingResult = await handle.establishProjection({ signal: new AbortController().signal });
    expect(awaitingResult.snapshot.turnsById[recoveredTurnId]).toMatchObject({ status: "in_progress" });
    expect(awaitingResult.recoveredCompletionTurnIds).toEqual([]);
    await retained.replayRetained([
      nativeFrames.result([PROMPT_ID]),
      nativeFrames.state("idle"),
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: "turn_completed", completionProvenance: "recovered",
      turn: expect.objectContaining({ backendTurnId: recoveredTurnId, status: "completed" }) }));
    expect(settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: recoveredTurnId }))
      .toMatchObject({ status: "completed" });
    unsubscribe();
    const replacement = await handle.establishProjection({ signal: new AbortController().signal });
    expect(replacement.recoveredCompletionTurnIds).toEqual([recoveredTurnId]);
    replacement.subscribeFromNext(({ event }) => events.push(event));
    const operationId = "a1000000-0000-4000-8000-000000000041";
    const submitted = handle.submit({ ...submitInput("Continue after recovery"), applicationOperationId: operationId });
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push({ type: "user", uuid: operationId, session_id: SESSION_ID, parent_tool_use_id: null,
      message: { role: "user", content: "Continue after recovery" } } as SDKMessage);
    await submitted;
    provider.messages.push(nativeFrames.text("msg-live-after-recovery", "New live response", [operationId]));
    provider.messages.push(nativeFrames.result([operationId]));
    await vi.waitFor(() => expect(events.filter(event => event.type === "turn_completed")).toHaveLength(2));
    const live = events.filter(event => event.type === "turn_completed").at(-1)!;
    expect(live).not.toHaveProperty("completionProvenance");
    expect((await handle.establishProjection({ signal: new AbortController().signal })).recoveredCompletionTurnIds).toEqual([recoveredTurnId]);
    await handle.close();
  });

  it("keeps retained progress silent while preserving progress from the resumed live carrier", async () => {
    const provider = fixture();
    const retained = retainedRuntime(provider, []);
    const { handle } = createHandle(provider, vi.fn(), { runtimeClient: retained.runtime,
      initialMessages: [...settledTurn, unanswered], resumeSession: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext(({ event }) => events.push(event));
    const toolMessage = (id: string, text: string) => ({
      type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      user_message_uuid: PROMPT_ID, user_message_uuids: [PROMPT_ID],
      message: { id, type: "message", role: "assistant", model: "claude-sonnet-5",
        content: [{ type: "text", text }, { type: "tool_use", id: `read-${id}`, name: "Read", input: { file_path: "/workspace/README.md" } }],
        stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
    }) as unknown as SDKMessage;
    await retained.replayRetained([toolMessage("recovered-progress", "Earlier progress")]);
    expect(events).toContainEqual(expect.objectContaining({ type: "item_completed",
      item: expect.objectContaining({ responsePhase: "provisional", markdown: { text: "Earlier progress" } }) }));
    expect(events.filter(event => "liveProgress" in event && event.liveProgress)).toEqual([]);
    expect((await handle.establishProjection({ signal: new AbortController().signal })).recoveredCompletionTurnIds).toEqual([]);
    provider.messages.push(toolMessage("live-progress", "Current progress"));
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "item_completed", liveProgress: true,
      item: expect.objectContaining({ markdown: { text: "Current progress" } }) })));
    await handle.close();
  });

  it("retains recovered terminal evidence when an item correction requires resnapshot before the terminal delta", async () => {
    const provider = fixture();
    const retained = retainedRuntime(provider, []);
    const { handle } = createHandle(provider, vi.fn(), { runtimeClient: retained.runtime,
      initialMessages: [...settledTurn, unanswered, { ...keptCall, parent_agent_id: null }, {
        ...keptResult, parent_agent_id: null,
        timestamp: "2026-09-26T10:00:04.000Z", tool_use_result: "User rejected tool use",
        tool_result_meta: [{ id: "toolu_kept", non_execution_kind: "user-rejected" }],
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_kept", is_error: true,
          content: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed." }] },
      }] as SessionMessage[],
      resumeSession: true });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const turnId = established.snapshot.activeBackendTurnId!;
    const events: BackendConversationEvent[] = [];
    const snapshots: Promise<Awaited<ReturnType<typeof handle.establishProjection>>>[] = [];
    established.subscribeFromNext(({ event }) => {
      events.push(event);
      if (event.type === "resnapshot_required") snapshots.push(handle.establishProjection({ signal: new AbortController().signal }));
    });
    await retained.replayRetained([
      { type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null, timestamp: "2026-09-26T10:00:05.000Z",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } } as SDKMessage,
      nativeFrames.result([PROMPT_ID], { terminal_reason: "aborted_tools" }),
    ]);
    expect(events).toContainEqual({ type: "resnapshot_required", reason: "history_changed" });
    expect(events.filter(event => event.type === "turn_completed")).toEqual([]);
    expect(snapshots).toHaveLength(1);
    expect((await snapshots[0]!).snapshot.turnsById[turnId]).toMatchObject({ status: "in_progress" });
    const recovered = await handle.establishProjection({ signal: new AbortController().signal });
    expect(recovered.snapshot.turnsById[turnId]).toMatchObject({ status: "interrupted" });
    expect(recovered.recoveredCompletionTurnIds).toEqual([turnId]);
    await handle.close();
  });

  describe("a Stop Claude never settles", () => {
    afterEach(() => { vi.useRealTimers(); });

    const HELD_STEER_ID = "a1000000-0000-4000-8000-000000000020";

    async function stopping(options: { readonly claudeRunning: boolean; readonly heldSteer?: true }) {
      const provider = fixture();
      const settings = repository();
      const { handle } = createHandle(provider, vi.fn(), { settings, initialMessages: settledTurn, resumeSession: true });
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      const submitted = handle.submit(submitInput("Refactor the parser"));
      await provider.prompt()[Symbol.asyncIterator]().next();
      if (options.claudeRunning) provider.messages.push(nativeFrames.state("running"));
      provider.messages.push(nativeFrames.lifecycle(PROMPT_ID, "started"));
      await submitted;
      if (options.claudeRunning) await vi.waitFor(() => expect(handle.retirementBlocked).toBe(true));
      if (options.heldSteer) {
        await handle.steer({ applicationOperationId: HELD_STEER_ID, mutationId: "mutation-held-steer",
          reconciliationToken: "reconcile-held-steer", target: { kind: "conversation" }, text: "Also check the lexer",
          contextExcerpts: [], attachments: [], taskContexts: [] });
        provider.messages.push(nativeFrames.lifecycle(HELD_STEER_ID, "queued"));
      }
      const turnId = (await projectionSnapshot(handle)).activeBackendTurnId!;
      vi.useFakeTimers();
      await handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000});
      expect(runStates(events).at(-1)).toBe("stopping");
      const receipt = () => settings.findTerminalReceipt(scope, { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId });
      return { handle, provider, events, turnId, receipt };
    }

    it("does not synthesize a terminal result after a Stop deadline", async () => {
      const { handle, events, turnId, receipt } = await stopping({ claudeRunning: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runStates(events).at(-1)).toBe("stopping");
      expect(receipt()).toBeUndefined();
      expect((await projectionSnapshot(handle)).turnsById[turnId]).toMatchObject({ status: "in_progress" });
      await handle.close();
    });

    it("retains the unfinished turn after idle until a native terminal result arrives", async () => {
      const settled = await stopping({ claudeRunning: true });
      settled.provider.messages.push(nativeFrames.state("idle"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runStates(settled.events).at(-1)).toBe("stopping");
      expect(settled.receipt()).toBeUndefined();
      const result = nativeFrames.result([PROMPT_ID], { terminal_reason: "aborted_streaming" });
      settled.provider.messages.push(result);
      await vi.advanceTimersByTimeAsync(10);
      expect(runStates(settled.events).at(-1)).toBe("idle");
      expect(settled.receipt()).toMatchObject({ providerTerminalReason: "aborted_streaming",
        providerResultUuid: (result as { uuid: string }).uuid });
      expect(runStates(settled.events).filter(state => state === "idle")).toHaveLength(1);
      await settled.handle.close();
    });

    it("withdraws only the exact cancelled steer without settling unfinished work", async () => {
      const { handle, provider, events, receipt } = await stopping({ claudeRunning: true, heldSteer: true });
      provider.messages.push(nativeFrames.state("idle"));
      provider.messages.push(nativeFrames.lifecycle(HELD_STEER_ID, "cancelled"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runStates(events).at(-1)).toBe("stopping");
      expect(handle.withdrewSubmission(HELD_STEER_ID)).toBe(true);
      expect(receipt()).toBeUndefined();
      await handle.close();
    });

    it("does not treat a missing running observation as terminal evidence", async () => {
      const { handle, events, receipt } = await stopping({ claudeRunning: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runStates(events).at(-1)).toBe("stopping");
      expect(receipt()).toBeUndefined();
      await handle.close();
    });
  });
});

const STOP_BOUND = 30_000;

describe("Claude image reads and meta rows", () => {
  const PROMPT_ID = "b1000000-0000-4000-8000-000000000001";
  const RESIZE_NOTE = "[Image: original 1440x2400, displayed at 1200x2000. Multiply coordinates by 1.20 to map to original image.]";
  const submitInput = (text: string) => ({
    applicationOperationId: PROMPT_ID, mutationId: "mutation-image-read", source: { kind: "user" as const },
    reconciliationToken: "reconcile-image-read", text, contextExcerpts: [], attachments: [], taskContexts: [],
  });
  /** The identity-bearing shape the application compares across live and reload. */
  const identities = (value: Awaited<ReturnType<typeof projectionSnapshot>>) => value.orderedBackendTurnIds.map(id => ({
    id, status: value.turnsById[id]!.status,
    items: value.turnsById[id]!.orderedBackendItemIds.map(itemId => {
      const { backendItemId, backendTurnId, sourceOrder, semanticKind } = value.itemsById[itemId]!;
      return { backendItemId, backendTurnId, sourceOrder, semanticKind };
    }),
  }));
  const kinds = (value: Awaited<ReturnType<typeof projectionSnapshot>>, turnId: string) =>
    value.turnsById[turnId]!.orderedBackendItemIds.map(id => value.itemsById[id]!.semanticKind);
  /** Provider history for a transcript, read the way Sedes reads it. */
  const history = async (transcript: ClaudeTranscriptFixture) =>
    (await resolveClaudeSessionMessages(await parseClaudeTranscript(
      Buffer.from(transcript.jsonl().replaceAll(transcript.sessionId, SESSION_ID)))))
      .map(message => ({ ...message, parent_agent_id: null }));
  /** A transcript row as Claude streams it live; meta rows arrive synthetic. */
  const live = (transcript: ClaudeTranscriptFixture, uuid: string) => {
    const row = transcript.rows.find(candidate => candidate.uuid === uuid)!;
    return { type: row.type, uuid, session_id: SESSION_ID, parent_tool_use_id: null, message: row.message,
      ...(row.origin !== undefined ? { origin: row.origin } : {}),
      ...(row.isMeta === true ? { isSynthetic: true } : {}) } as unknown as SDKMessage;
  };
  const messageId = (transcript: ClaudeTranscriptFixture, uuid: string) =>
    String((transcript.rows.find(candidate => candidate.uuid === uuid)!.message as { id: string }).id);

  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0, 0, 0, 2, 0, 0, 0, 3]);
  const GIF = Buffer.from("GIF89a\x04\x00\x05\x00", "latin1");
  /**
   * The shared publisher's contract over process memory: it validates the
   * declared media type against the bytes and records every call.
   */
  function recordingPublisher() {
    const retained = createInMemoryOutputArtifactPublisher();
    const published: PublishOutputImageInput[] = [];
    const lookups: string[] = [];
    const publisher: OutputArtifactPublisher = {
      findImage: (scope, threadId, key) => {
        lookups.push(key);
        return retained.findImage(scope, threadId, key);
      },
      publishImage: async (input) => {
        published.push(input);
        if (inspectSupportedRasterImage(input.bytes)?.mediaType !== input.mediaType) {
          throw new Error("output_image_invalid");
        }
        return await retained.publishImage(input);
      },
    };
    return { publisher, published, lookups };
  }
  const readCall = (transcript: ClaudeTranscriptFixture, filePaths: readonly string[], messageIdentity?: string) =>
    transcript.reply(filePaths.map((filePath, index) => ({ type: "tool_use", id: `toolu-${index}-${filePath.split("/").at(-1)}`,
      name: "Read", input: { file_path: filePath } })), { stopReason: "tool_use", ...(messageIdentity ? { messageId: messageIdentity } : {}) });
  const toolUseId = (transcript: ClaudeTranscriptFixture, uuid: string) =>
    ((transcript.rows.find(candidate => candidate.uuid === uuid)!.message as { content: { id: string }[] }).content[0]!).id;
  const viewedAndImages = (value: Awaited<ReturnType<typeof projectionSnapshot>>, turnId: string) =>
    value.turnsById[turnId]!.orderedBackendItemIds.map(id => value.itemsById[id]!).flatMap(item =>
      item.semanticKind === "viewed_image" ? [["viewed_image", item.status, item.fileName?.text, item.sourceOrder]]
        : item.semanticKind === "image" && item.image.representation === "artifact"
          ? [["image", item.origin, item.image.fileName?.text, item.sourceOrder, item.image.mimeType, item.image.byteSize]]
          : []);

  /** A local turn this attachment submitted, which Claude has started. */
  async function startedTurn(options: Parameters<typeof createHandle>[2] = {}) {
    const provider = fixture();
    const created = createHandle(provider, vi.fn(), options);
    const established = await created.handle.establishProjection({ signal: new AbortController().signal });
    const events: import("../../src/shared/protocol/backend.js").SequencedBackendEvent[] = [];
    // The shared projector applies every event; it must never need a resnapshot.
    const application = {
      projector: new ConversationProjector({ backendInstanceId: BINDING.backendInstanceId, bindingIdentity: BINDING.applicationThreadId }),
      rejected: [] as unknown[],
    };
    application.projector.replace(established.snapshot, established.handleSequence);
    established.subscribeFromNext(event => {
      events.push(event);
      const applied = application.projector.apply(event);
      if (applied.kind === "resnapshot_required") application.rejected.push([event.event.type, applied.reason]);
    });
    const submitted = created.handle.submit(submitInput("Look at the screenshot"));
    await provider.prompt()[Symbol.asyncIterator]().next();
    provider.messages.push(nativeFrames.state("running"));
    provider.messages.push(nativeFrames.lifecycle(PROMPT_ID, "started"));
    await submitted;
    const turnId = (await projectionSnapshot(created.handle)).activeBackendTurnId!;
    return { ...created, provider, events, application, turnId };
  }

  it("omits a synthetic meta row live, as provider history does, instead of opening a turn", async () => {
    const transcript = new ClaudeTranscriptFixture();
    transcript.prompt("Look at the screenshot", { uuid: PROMPT_ID });
    const [call] = transcript.reply([{ type: "tool_use", id: "toolu-notes", name: "Read",
      input: { file_path: "/workspace/notes.txt" } }], { stopReason: "tool_use" });
    const resultRow = transcript.toolResult("toolu-notes", call!, "notes");
    const note = transcript.companion(RESIZE_NOTE);
    const answer = transcript.answer("The notes are short.");
    const reloadedMessages = await history(transcript);
    expect(reloadedMessages.some(message => message.uuid === note)).toBe(false);

    const { handle, settings, provider, events, application, turnId } = await startedTurn();
    provider.messages.push(live(transcript, call!));
    provider.messages.push(live(transcript, resultRow));
    provider.messages.push(live(transcript, note));
    provider.messages.push(nativeFrames.start(messageId(transcript, answer)));
    provider.messages.push(live(transcript, answer));
    provider.messages.push(nativeFrames.result([PROMPT_ID]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const liveSnapshot = await projectionSnapshot(handle);
    expect(liveSnapshot.orderedBackendTurnIds).toEqual([turnId]);
    expect(kinds(liveSnapshot, turnId)).toEqual(["user_message", "file_read", "assistant_message"]);
    expect(JSON.stringify(liveSnapshot)).not.toContain("displayed at");
    expect(events.some(({ event }) => event.type === "resnapshot_required")).toBe(false);
    expect(application.rejected).toEqual([]);
    await handle.close();

    const reloaded = createHandle(fixture(), vi.fn(), { settings, initialMessages: reloadedMessages, resumeSession: true }).handle;
    expect(identities(await projectionSnapshot(reloaded))).toEqual(identities(liveSnapshot));
    await reloaded.close();
  });

  it.each(["peer", "channel", "observer", "observer-activity", "slack-ping"])("keeps synthetic %s context and usage in the active Sedes turn", async (kind) => {
    const transcript = new ClaudeTranscriptFixture();
    transcript.prompt("Look at the screenshot", { uuid: PROMPT_ID });
    const [call] = transcript.reply([{ type: "tool_use", id: "toolu-external", name: "Read", input: { file_path: "/workspace/notes.txt" } }], { stopReason: "tool_use" });
    const externalId = crypto.randomUUID();
    transcript.attachment({ type: "queued_command", source_uuid: externalId, delivery_id: "external-delivery",
      prompt: "External context.", isMeta: true, origin: { kind } });
    transcript.bookkeeping({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", deliveryId: "external-delivery" });
    const resultRow = transcript.toolResult("toolu-external", transcript.tip!, "notes");
    const answer = transcript.answer("The original request is done.");
    const reloadedMessages = await history(transcript);
    const externalMessage = reloadedMessages.find(({ uuid }) => uuid === externalId)!;
    const captured: UsageObservation[] = [];
    const usage: UsageSink = { ...NO_USAGE_SINK, enabled: true, open: () => ({ registerTurns: () => {},
      capture: entries => { captured.push(...entries); return true; }, gap: () => {}, reconcile: () => true, seal: () => {} }) };
    const { handle, settings, provider, turnId, application } = await startedTurn({ usage });
    provider.messages.push(live(transcript, call!));
    provider.messages.push({ ...externalMessage, isSynthetic: true } as unknown as SDKMessage);
    provider.messages.push(live(transcript, resultRow));
    provider.messages.push(live(transcript, answer));
    await vi.waitFor(async () => expect(JSON.stringify(await projectionSnapshot(handle))).toContain("The original request is done."));
    expect((await projectionSnapshot(handle)).turnsById[turnId]).toMatchObject({ status: "in_progress", completionCorrelations: [PROMPT_ID] });
    provider.messages.push(nativeFrames.result([PROMPT_ID]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const liveSnapshot = await projectionSnapshot(handle);
    expect(liveSnapshot.orderedBackendTurnIds).toEqual([turnId]);
    expect(kinds(liveSnapshot, turnId)).toEqual(["user_message", "file_read", "user_message", "assistant_message"]);
    expect(liveSnapshot.turnsById[turnId]).toMatchObject({ status: "completed", completionCorrelations: [PROMPT_ID] });
    expect(captured.flatMap(observation => observation.facts).filter(fact => fact.turn).map(fact => fact.turn!.backendTurnId))
      .toEqual(expect.arrayContaining([turnId]));
    expect(captured.flatMap(observation => observation.facts).every(fact => !fact.turn || fact.turn.backendTurnId === turnId)).toBe(true);
    expect(application.rejected).toEqual([]);
    await handle.close();
    const reloaded = createHandle(fixture(), vi.fn(), { settings, usage, initialMessages: reloadedMessages, resumeSession: true }).handle;
    expect(identities(await projectionSnapshot(reloaded))).toEqual(identities(liveSnapshot));
    expect(captured.flatMap(observation => observation.facts).every(fact => !fact.turn || fact.turn.backendTurnId === turnId)).toBe(true);
    await reloaded.close();
  });

  it.each(["in_progress", "failed", "interrupted"] as const)("restores only the running Sedes input on retained reattach (%s)", async (status) => {
    const transcript = new ClaudeTranscriptFixture();
    const oldInput = transcript.prompt("Earlier stopped request.");
    transcript.reply([{ type: "tool_use", id: "read-earlier", name: "Read", input: { file_path: "/workspace/earlier.txt" } }], { stopReason: "tool_use" });
    transcript.prompt("Look at the screenshot", { uuid: PROMPT_ID });
    const [call] = transcript.reply([{ type: "tool_use", id: "read-at-reattach", name: "Read", input: { file_path: "/workspace/notes.txt" } }], { stopReason: "tool_use" });
    transcript.toolResult("read-at-reattach", call!, "notes");
    const initialMessages = await history(transcript);
    const initial = projectClaudeHistory(initialMessages);
    const [oldTurn, turnId] = initial.snapshot.orderedBackendTurnIds as [string, string];
    const settings = repository();
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    settings.writeTerminalReceipt(scope, BINDING.applicationThreadId, { backendTurnId: oldTurn,
      status: "failed", providerTerminalReason: "error", terminalAt: 1, now: 1 });
    if (status !== "in_progress") {
      settings.writeTerminalReceipt(scope, BINDING.applicationThreadId, { backendTurnId: turnId,
        status, providerTerminalReason: status === "failed" ? "error" : "aborted_streaming", terminalAt: 2, now: 2 });
    }
    const receiptKey = { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId };
    const receipt = settings.findTerminalReceipt(scope, receiptKey);
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
    const provider = fixture();
    // The original admission and first stamped output predate this attachment.
    const retained = retainedRuntime(provider, []);
    const { handle } = createHandle(provider, vi.fn(), { settings, initialMessages, resumeSession: true, runtimeClient: retained.runtime });
    const established = await projectionSnapshot(handle);
    expect(established.turnsById[oldTurn]).toMatchObject({ status: "failed", completionCorrelations: [oldInput] });
    expect(established.turnsById[turnId]).toMatchObject({ status, completionCorrelations: [PROMPT_ID] });
    expect(established.activeBackendTurnId).toBe(status === "in_progress" ? turnId : undefined);

    const external = crypto.randomUUID();
    transcript.attachment({ type: "queued_command", source_uuid: external, delivery_id: "reattach-external",
      prompt: "External context after reattach.", isMeta: true, origin: { kind: "peer" } });
    if (status === "in_progress") {
      transcript.bookkeeping({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", deliveryId: "reattach-external" });
    }
    const externalMessage = (await history(transcript)).find(({ uuid }) => uuid === external)!;
    // Live SDK frames have no Sedes history-only absorption flag or input stamp.
    provider.messages.push({ type: "user", uuid: external, session_id: SESSION_ID, parent_tool_use_id: null,
      message: externalMessage.message, isSynthetic: true, origin: { kind: "peer" } } as unknown as SDKMessage);
    const answer = transcript.answer("Finished after reattach.");
    provider.messages.push(live(transcript, answer));
    await vi.waitFor(async () => expect(JSON.stringify(await projectionSnapshot(handle))).toContain("Finished after reattach."));
    const running = await projectionSnapshot(handle);
    const resultOwner = status === "in_progress" ? turnId : running.orderedBackendTurnIds[2]!;
    expect(running.orderedBackendTurnIds).toHaveLength(status === "in_progress" ? 2 : 3);
    expect(running).toMatchObject({ runState: "running", activeBackendTurnId: resultOwner });
    expect(running.turnsById[resultOwner]!.status).toBe("in_progress");
    if (status !== "in_progress") expect(running.turnsById[resultOwner]).not.toHaveProperty("completionCorrelations");
    provider.messages.push(nativeFrames.result([status === "in_progress" ? PROMPT_ID : external]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const settled = await projectionSnapshot(handle);
    expect(settled.orderedBackendTurnIds).toHaveLength(status === "in_progress" ? 2 : 3);
    expect(settled.turnsById[oldTurn]).toMatchObject({ status: "failed", completionCorrelations: [oldInput] });
    expect(settled.turnsById[turnId]).toMatchObject({ status: status === "in_progress" ? "completed" : status,
      completionCorrelations: [PROMPT_ID] });
    expect(settled.turnsById[resultOwner]!.status).toBe("completed");
    if (status === "in_progress") {
      expect(writeTerminal).toHaveBeenCalledExactlyOnceWith(scope, BINDING.applicationThreadId,
        expect.objectContaining({ backendTurnId: turnId, status: "completed" }));
    } else {
      expect(writeTerminal).toHaveBeenCalledExactlyOnceWith(scope, BINDING.applicationThreadId,
        expect.objectContaining({ backendTurnId: resultOwner, status: "completed" }));
      expect(settings.findTerminalReceipt(scope, receiptKey)).toEqual(receipt);
    }
    await handle.close();
    const reloaded = createHandle(fixture(), vi.fn(), { settings, initialMessages: await history(transcript), resumeSession: true }).handle;
    expect(identities(await projectionSnapshot(reloaded))).toEqual(identities(settled));
    await reloaded.close();
  });

  it.each([
    { status: "failed", queued: false }, { status: "failed", queued: true },
    { status: "interrupted", queued: false }, { status: "interrupted", queued: true },
  ] as const)("separates external input after an unanswered $status Sedes turn (queued: $queued)", async ({ status, queued }) => {
    const transcript = new ClaudeTranscriptFixture();
    transcript.prompt("Look at the screenshot", { uuid: PROMPT_ID });
    const [call] = transcript.reply([{ type: "tool_use", id: "read-before-stop", name: "Read", input: { file_path: "/workspace/notes.txt" } }], { stopReason: "tool_use" });
    const resultRow = transcript.toolResult("read-before-stop", call!, "notes");
    const captured: UsageObservation[] = [];
    const usage: UsageSink = { ...NO_USAGE_SINK, enabled: true, open: () => ({ registerTurns: () => {},
      capture: entries => { captured.push(...entries); return true; }, gap: () => {}, reconcile: () => true, seal: () => {} }) };
    const { handle, settings, provider, turnId } = await startedTurn({ usage });
    provider.messages.push(live(transcript, call!));
    provider.messages.push(live(transcript, resultRow));
    provider.messages.push(nativeFrames.result([PROMPT_ID], { subtype: "error_during_execution", is_error: true,
      errors: ["Original turn stopped."], terminal_reason: status === "interrupted" ? "aborted_streaming" : "error" }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).turnsById[turnId]!.status).toBe(status));
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    const receiptKey = { applicationThreadId: BINDING.applicationThreadId, backendTurnId: turnId };
    const receipt = settings.findTerminalReceipt(scope, receiptKey);
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");

    const external = queued
      ? transcript.attachment({ type: "queued_command", isMeta: true, origin: { kind: "peer" }, prompt: "External follow-up." })
      : transcript.prompt("External follow-up.", { isMeta: true, origin: { kind: "peer" } });
    const externalMessage = (await history(transcript)).find(({ uuid }) => uuid === external)!;
    expect(externalMessage).not.toHaveProperty("sedesAbsorbedMidTurn");
    provider.messages.push({ ...externalMessage, isSynthetic: true } as unknown as SDKMessage);
    const answer = transcript.answer("External answer after the stopped turn.");
    provider.messages.push(live(transcript, answer));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).orderedBackendTurnIds).toHaveLength(2));
    const running = await projectionSnapshot(handle);
    const providerTurn = running.orderedBackendTurnIds[1]!;
    expect(running).toMatchObject({ runState: "running", activeBackendTurnId: providerTurn });
    expect(running.turnsById[turnId]).toMatchObject({ status, completionCorrelations: [PROMPT_ID] });
    expect(running.turnsById[providerTurn]).toMatchObject({ status: "in_progress" });
    expect(running.turnsById[providerTurn]).not.toHaveProperty("completionCorrelations");
    provider.messages.push(nativeFrames.result([external], { origin: { kind: "peer" } }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const settled = await projectionSnapshot(handle);
    expect(settled.turnsById[providerTurn]).toMatchObject({ status: "completed" });
    expect(writeTerminal).toHaveBeenCalledExactlyOnceWith(scope, BINDING.applicationThreadId,
      expect.objectContaining({ backendTurnId: providerTurn, status: "completed" }));
    expect(settings.findTerminalReceipt(scope, receiptKey)).toEqual(receipt);
    const finalUsage = captured.filter(observation => observation.id === `${messageId(transcript, answer)}:message`);
    expect(finalUsage).toHaveLength(1);
    expect(finalUsage[0]!.facts[0]!.turn?.backendTurnId).toBe(providerTurn);
    await handle.close();
    const reloaded = createHandle(fixture(), vi.fn(), { settings, usage, initialMessages: await history(transcript), resumeSession: true }).handle;
    expect(identities(await projectionSnapshot(reloaded))).toEqual(identities(settled));
    expect(settings.findTerminalReceipt(scope, receiptKey)).toEqual(receipt);
    expect(captured.filter(observation => observation.id === `${messageId(transcript, answer)}:message`)
      .every(observation => observation.facts[0]!.turn?.backendTurnId === providerTurn)).toBe(true);
    await reloaded.close();
  });

  it.each(["peer", "channel", "observer", "observer-activity", "slack-ping"])("keeps standalone synthetic %s input running until its exact result, with reload identity", async (kind) => {
    const transcript = new ClaudeTranscriptFixture();
    const input = transcript.prompt("External source input.", { isMeta: true, origin: { kind } });
    const answer = transcript.answer("External input answered.");
    const reloadedMessages = await history(transcript);
    expect(reloadedMessages.some(({ uuid }) => uuid === input)).toBe(true);

    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn());
    await handle.establishProjection({ signal: new AbortController().signal });
    provider.messages.push(live(transcript, input));
    provider.messages.push(live(transcript, answer));
    await vi.waitFor(async () => expect(JSON.stringify(await projectionSnapshot(handle))).toContain("External input answered."));
    const running = await projectionSnapshot(handle);
    const turnId = running.orderedBackendTurnIds[0]!;
    expect(running).toMatchObject({ runState: "running", activeBackendTurnId: turnId });
    expect(running.turnsById[turnId]).toMatchObject({ status: "in_progress" });
    expect(running.turnsById[turnId]).not.toHaveProperty("completionCorrelations");
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
    provider.messages.push(nativeFrames.result([input], { origin: { kind } }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const liveSnapshot = await projectionSnapshot(handle);
    expect(liveSnapshot.turnsById[turnId]).toMatchObject({ status: "completed" });
    expect(writeTerminal).toHaveBeenCalledExactlyOnceWith(expect.anything(), BINDING.applicationThreadId,
      expect.objectContaining({ backendTurnId: turnId, status: "completed" }));
    expect(JSON.stringify(liveSnapshot)).toContain("External source input.");
    await handle.close();

    const reloaded = createHandle(fixture(), vi.fn(), { settings, initialMessages: reloadedMessages, resumeSession: true }).handle;
    expect(identities(await projectionSnapshot(reloaded))).toEqual(identities(liveSnapshot));
    await reloaded.close();
  });

  it.each([false, true])("settles coalesced external input identities as one provider turn (reattach: %s)", async (reattach) => {
    const transcript = new ClaudeTranscriptFixture();
    const first = transcript.prompt("First external input.", { isMeta: true, origin: { kind: "peer" } });
    const second = transcript.prompt("Second external input.", { isMeta: true, origin: { kind: "channel" } });
    const initialMessages = reattach ? await history(transcript) : [];
    const provider = fixture();
    const { handle, settings } = createHandle(provider, vi.fn(), { initialMessages, resumeSession: reattach,
      ...(reattach ? { runtimeClient: retainedRuntime(provider, []).runtime } : {}) });
    await handle.establishProjection({ signal: new AbortController().signal });
    const writeTerminal = vi.spyOn(settings, "writeTerminalReceipt");
    if (!reattach) {
      provider.messages.push(live(transcript, first));
      provider.messages.push(live(transcript, second));
    }
    const answer = transcript.answer("Both external inputs answered.");
    provider.messages.push(live(transcript, answer));
    await vi.waitFor(async () => expect(JSON.stringify(await projectionSnapshot(handle))).toContain("Both external inputs answered."));
    const running = await projectionSnapshot(handle);
    expect(running.orderedBackendTurnIds).toHaveLength(1);
    expect(running.turnsById[running.orderedBackendTurnIds[0]!]!.status).toBe("in_progress");
    provider.messages.push(nativeFrames.result([first, second], { origin: { kind: "peer" } }));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    expect(writeTerminal).toHaveBeenCalledExactlyOnceWith(expect.anything(), BINDING.applicationThreadId,
      expect.objectContaining({ backendTurnId: running.orderedBackendTurnIds[0], status: "completed" }));
    await handle.close();
  });

  it("shows a read's image with its completion in one delta, as reload does, without re-publishing", async () => {
    const transcript = new ClaudeTranscriptFixture();
    transcript.prompt("Look at the screenshot", { uuid: PROMPT_ID });
    const [call] = readCall(transcript, ["/home/someone/project/shots/Settings.PNG"]);
    const resultRow = transcript.imageResult(toolUseId(transcript, call!), call!, { data: PNG.toString("base64"), mediaType: "image/png" });
    const note = transcript.companion(RESIZE_NOTE);
    const answer = transcript.answer("The settings page is shown.");
    const { publisher, published, lookups } = recordingPublisher();

    const { handle, settings, provider, events, application, turnId } = await startedTurn({ outputArtifacts: publisher });
    provider.messages.push(live(transcript, call!));
    await vi.waitFor(async () => expect(viewedAndImages(await projectionSnapshot(handle), turnId))
      .toEqual([["viewed_image", "streaming", "Settings.PNG", 2]]));
    provider.messages.push(live(transcript, resultRow));
    provider.messages.push(live(transcript, note));
    provider.messages.push(nativeFrames.start(messageId(transcript, answer)));
    provider.messages.push(live(transcript, answer));
    provider.messages.push(nativeFrames.result([PROMPT_ID]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const liveSnapshot = await projectionSnapshot(handle);
    expect(kinds(liveSnapshot, turnId)).toEqual(["user_message", "viewed_image", "image", "assistant_message"]);
    expect(viewedAndImages(liveSnapshot, turnId)).toEqual([
      ["viewed_image", "completed", "Settings.PNG", 2],
      ["image", { kind: "viewed", capture: "provider_input" }, "Settings.PNG", 3, "image/png", PNG.byteLength],
    ]);
    // The read settles and its image appears in one delta, before the turn
    // update and the usage report that end it.
    const delta = events.map(({ event }) => "item" in event && event.item ? `${event.type}:${event.item.semanticKind}` : event.type);
    const settled = delta.indexOf("item_completed:viewed_image");
    expect(delta.slice(settled, settled + 4)).toEqual(["item_completed:viewed_image", "item_completed:image", "turn_updated",
      "usage_changed"]);
    expect(delta.filter(type => type.endsWith(":viewed_image"))).toEqual(["item_started:viewed_image", "item_completed:viewed_image"]);
    expect(events.some(({ event }) => event.type === "resnapshot_required")).toBe(false);
    expect(application.rejected).toEqual([]);
    const applicationTurn = application.projector.timeline().turnsById[Object.keys(application.projector.timeline().turnsById).at(-1)!]!;
    expect(applicationTurn.orderedItemIds.map(id => application.projector.timeline().itemsById[id]!.kind))
      .toEqual(["user_message", "viewed_image", "image", "assistant_message"]);
    expect(JSON.stringify(liveSnapshot)).not.toContain("/home/someone");
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ threadId: BINDING.applicationThreadId, mediaType: "image/png",
      scope: { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId } });
    expect(Buffer.from(published[0]!.bytes)).toEqual(PNG);
    // Later messages and reads reproject from the handle's cache.
    const lookupsAfterLive = lookups.length;
    await handle.history({ limit: 10 });
    await projectionSnapshot(handle);
    expect(published).toHaveLength(1);
    expect(lookups).toHaveLength(lookupsAfterLive);
    await handle.close();

    // Reload trusts the retained association: nothing is decoded or published.
    const reloaded = createHandle(fixture(), vi.fn(), { settings, initialMessages: await history(transcript),
      resumeSession: true, outputArtifacts: publisher }).handle;
    const reloadedSnapshot = await projectionSnapshot(reloaded);
    expect(identities(reloadedSnapshot)).toEqual(identities(liveSnapshot));
    expect(reloadedSnapshot.itemsById).toEqual(liveSnapshot.itemsById);
    expect(published).toHaveLength(1);
    await reloaded.close();
  });

  it("pairs parallel reads in one message with their own images live and on reload", async () => {
    const transcript = new ClaudeTranscriptFixture();
    transcript.prompt("Look at the screenshot", { uuid: PROMPT_ID });
    const [first, second] = readCall(transcript, ["/workspace/before.png", "/workspace/after.gif"], "msg_parallel_reads");
    // Claude Code writes the second call's result first, then the first's.
    const secondResult = transcript.imageResult(toolUseId(transcript, second!), second!, { data: GIF.toString("base64"), mediaType: "image/gif" });
    const firstResult = transcript.imageResult(toolUseId(transcript, first!), first!, { data: PNG.toString("base64"), mediaType: "image/png" });
    const answer = transcript.from(firstResult).answer("The layout changed.");
    const { publisher, published } = recordingPublisher();

    const { handle, settings, provider, events, application, turnId } = await startedTurn({ outputArtifacts: publisher });
    for (const uuid of [first!, second!, secondResult, firstResult]) provider.messages.push(live(transcript, uuid));
    provider.messages.push(nativeFrames.start(messageId(transcript, answer)));
    provider.messages.push(live(transcript, answer));
    provider.messages.push(nativeFrames.result([PROMPT_ID]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const liveSnapshot = await projectionSnapshot(handle);
    expect(viewedAndImages(liveSnapshot, turnId)).toEqual([
      ["viewed_image", "completed", "before.png", 2],
      ["image", { kind: "viewed", capture: "provider_input" }, "before.png", 3, "image/png", PNG.byteLength],
      ["viewed_image", "completed", "after.gif", 4],
      ["image", { kind: "viewed", capture: "provider_input" }, "after.gif", 5, "image/gif", GIF.byteLength],
    ]);
    expect(published.map(({ mediaType }) => mediaType)).toEqual(["image/gif", "image/png"]);
    expect(events.some(({ event }) => event.type === "resnapshot_required")).toBe(false);
    expect(application.rejected).toEqual([]);
    const timeline = application.projector.timeline();
    const applicationTurn = timeline.turnsById[timeline.orderedTurnIds.at(-1)!]!;
    expect(applicationTurn.orderedItemIds.map(id => timeline.itemsById[id]!).map(item =>
      item.kind === "viewed_image" ? `viewed:${item.fileName?.text}` : item.kind === "image" && item.image.representation === "artifact"
        ? `image:${item.image.fileName?.text}` : item.kind)).toEqual([
      "user_message", "viewed:before.png", "image:before.png", "viewed:after.gif", "image:after.gif", "assistant_message"]);
    await handle.close();

    const reloaded = createHandle(fixture(), vi.fn(), { settings, initialMessages: await history(transcript),
      resumeSession: true, outputArtifacts: publisher }).handle;
    const reloadedSnapshot = await projectionSnapshot(reloaded);
    expect(identities(reloadedSnapshot)).toEqual(identities(liveSnapshot));
    expect(reloadedSnapshot.itemsById).toEqual(liveSnapshot.itemsById);
    await reloaded.close();
  });

  it("settles failed, text, and unstorable reads without an image and retries none of them", async () => {
    const transcript = new ClaudeTranscriptFixture();
    transcript.prompt("Look at the screenshot", { uuid: PROMPT_ID });
    const [missing] = readCall(transcript, ["/home/someone/private/missing.png"]);
    const missingResult = transcript.from(missing!).toolResult(toolUseId(transcript, missing!), missing!, "placeholder");
    // Claude Code's error text names the absolute path.
    const missingRow = transcript.rows.find(row => row.uuid === missingResult)!;
    (missingRow.message as { content: Record<string, unknown>[] }).content[0] = { type: "tool_result",
      tool_use_id: toolUseId(transcript, missing!), is_error: true,
      content: "File does not exist. Note: your current working directory is /home/someone/private." };
    const [texted] = readCall(transcript, ["/workspace/diagram.webp"]);
    const textResult = transcript.toolResult(toolUseId(transcript, texted!), texted!, "The image could not be sent.");
    const [invalid] = readCall(transcript, ["/workspace/corrupt.jpg"]);
    const invalidResult = transcript.imageResult(toolUseId(transcript, invalid!), invalid!,
      { data: Buffer.from("not an image").toString("base64"), mediaType: "image/jpeg" });
    const answer = transcript.answer("Only failures.");
    const { publisher, published } = recordingPublisher();

    const { handle, provider, events, application, turnId } = await startedTurn({ outputArtifacts: publisher });
    for (const uuid of [missing!, missingResult, texted!, textResult, invalid!, invalidResult]) {
      provider.messages.push(live(transcript, uuid));
    }
    provider.messages.push(nativeFrames.start(messageId(transcript, answer)));
    provider.messages.push(live(transcript, answer));
    provider.messages.push(nativeFrames.result([PROMPT_ID]));
    await vi.waitFor(async () => expect((await projectionSnapshot(handle)).runState).toBe("idle"));
    const liveSnapshot = await projectionSnapshot(handle);
    expect(viewedAndImages(liveSnapshot, turnId)).toEqual([
      ["viewed_image", "failed", "missing.png", 2],
      ["viewed_image", "completed", "diagram.webp", 4],
      ["viewed_image", "completed", "corrupt.jpg", 6],
    ]);
    const failed = Object.values(liveSnapshot.itemsById).find(item => item.status === "failed")!;
    expect(failed.error).toEqual({ category: "unavailable", message: { text: "Claude could not read this image." },
      code: "claude_viewed_image_read_failed" });
    expect(JSON.stringify(liveSnapshot)).not.toContain("/home/someone");
    // The invalid image was offered once; later messages and reads do not retry it.
    expect(published).toHaveLength(1);
    await handle.history({ limit: 10 });
    expect(published).toHaveLength(1);
    expect(events.some(({ event }) => event.type === "resnapshot_required")).toBe(false);
    expect(application.rejected).toEqual([]);
    await handle.close();
  });

  /** A PNG whose width names it, so a publisher can hold particular images. */
  const pngOfWidth = (width: number) => {
    const bytes = Buffer.from(PNG);
    bytes.writeUInt32BE(width, 16);
    return bytes;
  };
  /** Holds each publication whose image width is held until it is released. */
  function heldPublisher(held: (width: number) => boolean) {
    const recording = recordingPublisher();
    const waiting: (() => void)[] = [];
    const started: PublishOutputImageInput[] = [];
    let open = false;
    const publisher: OutputArtifactPublisher = {
      findImage: recording.publisher.findImage,
      publishImage: async (input) => {
        started.push(input);
        if (!open && held(Buffer.from(input.bytes).readUInt32BE(16))) {
          await new Promise<void>((resolve) => waiting.push(resolve));
        }
        return await recording.publisher.publishImage(input);
      },
    };
    return { ...recording, publisher, started,
      release: () => { open = true; for (const resume of waiting.splice(0)) resume(); } };
  }
  /** One turn that reads the named images, each image as wide as its position. */
  function imageTurn(transcript: ClaudeTranscriptFixture, names: readonly string[], prompt = "Look at the screenshots"): string {
    const promptUuid = transcript.prompt(prompt);
    for (const [index, name] of names.entries()) {
      const [call] = readCall(transcript, [`/workspace/${name}`]);
      transcript.imageResult(toolUseId(transcript, call!), call!, { data: pngOfWidth(index + 1).toString("base64"), mediaType: "image/png" });
    }
    transcript.answer("Seen.");
    return promptUuid;
  }
  const shownImages = (items: Record<string, import("../../src/shared/protocol/backend.js").BackendItem>) =>
    Object.values(items).flatMap(item => item.semanticKind === "image" && item.image.representation === "artifact"
      ? [item.image.fileName?.text] : []).sort();

  it("opens with the newest images of its window and shows the rest as live updates", async () => {
    const transcript = new ClaudeTranscriptFixture();
    imageTurn(transcript, ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png"]);
    // The two oldest are still publishing when the snapshot is taken.
    const { publisher, published, release } = heldPublisher((width) => width <= 2);
    const { handle } = createHandle(fixture(), vi.fn(), { initialMessages: await history(transcript), resumeSession: true,
      outputArtifacts: publisher });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    expect(shownImages(established.snapshot.itemsById)).toEqual(["c.png", "d.png", "e.png", "f.png"]);
    const projector = new ConversationProjector({ backendInstanceId: BINDING.backendInstanceId, bindingIdentity: BINDING.applicationThreadId });
    projector.replace(established.snapshot, established.handleSequence);
    const events: BackendConversationEvent[] = [];
    const rejected: unknown[] = [];
    established.subscribeFromNext((event) => {
      events.push(event.event);
      const applied = projector.apply(event);
      if (applied.kind === "resnapshot_required") rejected.push(applied.reason);
    });
    release();
    await vi.waitFor(() => expect(events.filter(event => event.type === "item_completed" &&
      event.item.semanticKind === "image")).toHaveLength(2));
    expect(events.map(event => event.type)).toEqual(["item_completed", "item_completed", "turn_updated"]);
    expect(rejected).toEqual([]);
    const snapshot = await projectionSnapshot(handle);
    expect(shownImages(snapshot.itemsById)).toEqual(["a.png", "b.png", "c.png", "d.png", "e.png", "f.png"]);
    const timeline = projector.timeline();
    expect(timeline.turnsById[timeline.orderedTurnIds[0]!]!.orderedItemIds.map(id => timeline.itemsById[id]!.kind))
      .toEqual(["user_message", ...Array.from({ length: 6 }, () => ["viewed_image", "image"]).flat(), "assistant_message"]);
    expect(published).toHaveLength(6);
    await handle.close();
  });

  it("returns a history page within its publication budget and shows the rest on the next fetch", async () => {
    const transcript = new ClaudeTranscriptFixture();
    imageTurn(transcript, ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png"]);
    for (let index = 0; index < 11; index += 1) {
      transcript.prompt(`Later ${index}`);
      transcript.answer(`Answer ${index}.`);
    }
    const { publisher, started, published, release } = heldPublisher(() => true);
    const { handle } = createHandle(fixture(), vi.fn(), { initialMessages: await history(transcript), resumeSession: true,
      outputArtifacts: publisher });
    await projectionSnapshot(handle);
    vi.useFakeTimers();
    try {
      let settled = false;
      const page = handle.history({ limit: 20 }).then((value) => { settled = true; return value; });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).toBe(false);
      // Four wait inline and two start in the background; none has finished.
      expect(started).toHaveLength(6);
      expect(published).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(shownImages((await page).itemsById)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    release();
    await vi.waitFor(async () => expect(shownImages((await handle.history({ limit: 20 })).itemsById))
      .toEqual(["a.png", "b.png", "c.png", "d.png", "e.png", "f.png"]));
    expect(started).toHaveLength(6);
    await handle.close();
  });

  it("stops publishing between images when the handle closes", async () => {
    const transcript = new ClaudeTranscriptFixture();
    imageTurn(transcript, ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png", "g.png", "h.png"]);
    for (let index = 0; index < 11; index += 1) {
      transcript.prompt(`Later ${index}`);
      transcript.answer(`Answer ${index}.`);
    }
    const { publisher, started, release } = heldPublisher(() => true);
    const { handle } = createHandle(fixture(), vi.fn(), { initialMessages: await history(transcript), resumeSession: true,
      outputArtifacts: publisher });
    const established = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    established.subscribeFromNext((event) => events.push(event.event));
    const page = handle.history({ limit: 20 });
    await vi.waitFor(() => expect(started).toHaveLength(6));
    const closing = handle.close();
    // The reader stops waiting at once, and the two queued images never start.
    await expect(page).resolves.toBeDefined();
    release();
    await closing;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toHaveLength(6);
    expect(events.filter(event => event.type.startsWith("item_"))).toEqual([]);
  });

  it("reports a located turn not found when history drops it while its images publish", async () => {
    const transcript = new ClaudeTranscriptFixture();
    const promptUuid = imageTurn(transcript, ["a.png"]);
    for (let index = 0; index < 11; index += 1) {
      transcript.prompt(`Later ${index}`);
      transcript.answer(`Answer ${index}.`);
    }
    const { publisher, started, release } = heldPublisher(() => true);
    const provider = fixture();
    const messages = await history(transcript);
    const { handle } = createHandle(provider, vi.fn(), { initialMessages: messages, resumeSession: true, outputArtifacts: publisher });
    await projectionSnapshot(handle);
    expect(started).toHaveLength(0);
    const target = projectClaudeHistory(messages).usageTurns[0]!.backendTurnId;
    const located = handle.locateTurn({ maximumTurnCandidates: 20, matchesBackendTurnId: (candidate) => candidate === target });
    await vi.waitFor(() => expect(started).toHaveLength(1));
    // Claude retracts the turn's prompt while its image is publishing.
    provider.messages.push({ type: "assistant", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      supersedes: [promptUuid], message: { id: "msg-retraction", type: "message", role: "assistant", model: "claude-sonnet-5",
        content: [{ type: "text", text: "Retried." }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
    } as unknown as SDKMessage);
    await vi.waitFor(async () => expect((await handle.history({ limit: 20 })).orderedBackendTurnIds).not.toContain(target));
    expect(started).toHaveLength(1);
    release();
    await expect(located).resolves.toEqual({ status: "not_found" });
    await handle.close();
  });

  it("projects the window ahead of a result only for a built-in image read", async () => {
    const transcript = new ClaudeTranscriptFixture();
    transcript.prompt("Look at the screenshot", { uuid: PROMPT_ID });
    const call = (id: string, name: string, input: unknown) =>
      transcript.reply([{ type: "tool_use", id, name, input }], { stopReason: "tool_use" })[0]!;
    const screenshot = call("toolu-browser", "mcp__browser__screenshot", {});
    const screenshotResult = transcript.imageResult("toolu-browser", screenshot, { data: PNG.toString("base64"), mediaType: "image/png" });
    const listing = call("toolu-list", "mcp__browser__list", {});
    const listingResult = transcript.toolResult("toolu-list", listing, "two tabs");
    const read = call("toolu-read", "Read", { file_path: "/workspace/shot.png" });
    const readResult = transcript.imageResult("toolu-read", read, { data: PNG.toString("base64"), mediaType: "image/png" });
    const { publisher, published } = recordingPublisher();
    const { handle, settings, provider, turnId } = await startedTurn({ outputArtifacts: publisher });
    // Every projection reads the thread's lifecycle receipts once.
    const projections = vi.spyOn(settings, "listTaskLifecycleReceipts");
    const settle = async (callUuid: string, resultUuid: string, items: number) => {
      provider.messages.push(live(transcript, callUuid));
      await vi.waitFor(async () => expect((await projectionSnapshot(handle)).turnsById[turnId]!.orderedBackendItemIds).toHaveLength(items));
      const before = projections.mock.calls.length;
      provider.messages.push(live(transcript, resultUuid));
      await vi.waitFor(async () => {
        const snapshot = await projectionSnapshot(handle);
        expect(snapshot.itemsById[snapshot.turnsById[turnId]!.orderedBackendItemIds[items - 1]!]).toMatchObject({ status: "completed" });
      });
      return projections.mock.calls.length - before;
    };
    const screenshotProjections = await settle(screenshot, screenshotResult, 2);
    const listingProjections = await settle(listing, listingResult, 3);
    const readProjections = await settle(read, readResult, 4);
    expect(screenshotProjections).toBe(listingProjections);
    expect(readProjections).toBeGreaterThan(listingProjections);
    expect(published).toHaveLength(1);
    await handle.close();
  });

  it("publishes the reads in the first snapshot, a history page, and a located turn when first opened", async () => {
    const transcript = new ClaudeTranscriptFixture();
    const turn = (index: number, fileName: string) => {
      const [call] = readCall(transcript, [`/workspace/${fileName}`]);
      transcript.imageResult(toolUseId(transcript, call!), call!, { data: PNG.toString("base64"), mediaType: "image/png" });
      transcript.answer(`Seen ${index}.`);
    };
    transcript.prompt("First look");
    turn(0, "oldest.png");
    for (let index = 1; index <= 11; index += 1) {
      transcript.prompt(`Look ${index}`);
      transcript.answer(`Answer ${index}.`);
    }
    transcript.prompt("Latest look");
    turn(12, "latest.png");
    const { publisher, published } = recordingPublisher();
    const { handle } = createHandle(fixture(), vi.fn(), { initialMessages: await history(transcript), resumeSession: true,
      outputArtifacts: publisher });
    const initial = await projectionSnapshot(handle);
    const latestTurn = initial.orderedBackendTurnIds.at(-1)!;
    expect(viewedAndImages(initial, latestTurn).map(([kind, , fileName]) => [kind, fileName]))
      .toEqual([["viewed_image", "latest.png"], ["image", "latest.png"]]);
    expect(published).toHaveLength(1);

    const oldest = await handle.history({ limit: 1, cursor: (await handle.establishProjection({
      signal: new AbortController().signal })).history.previousCursor! });
    expect(published).toHaveLength(1);
    const all = await handle.history({ limit: 20 });
    const oldestTurn = all.orderedBackendTurnIds[0]!;
    expect(Object.values(all.itemsById).filter(item => item.semanticKind === "image")).toHaveLength(2);
    expect(published).toHaveLength(2);
    expect(oldest.orderedBackendTurnIds).not.toContain(oldestTurn);
    await handle.close();

    const { publisher: freshPublisher, published: freshPublished } = recordingPublisher();
    const reopened = createHandle(fixture(), vi.fn(), { initialMessages: await history(transcript), resumeSession: true,
      outputArtifacts: freshPublisher }).handle;
    await projectionSnapshot(reopened);
    const located = await reopened.locateTurn({ maximumTurnCandidates: 20,
      matchesBackendTurnId: (candidate) => candidate === oldestTurn });
    if (located.status !== "found") throw new Error("expected located turn");
    expect(Object.keys(located)).toEqual(["status", "page"]);
    expect(Object.values(located.page.itemsById).filter(item => item.semanticKind === "image")).toHaveLength(1);
    expect(freshPublished).toHaveLength(2);
    await reopened.close();
  });
});


describe("Claude existing-owner Stop control", () => {
  it("publishes Stop before stalled history and retains authority after failed hydration", async () => {
    const provider = fixture();
    let control: import("../../src/server/backends/contracts.js").ConversationControl | undefined;
    let rejectHistory!: (error: Error) => void;
    const history = vi.fn(() => new Promise<readonly SessionMessage[]>((_resolve, reject) => { rejectHistory = reject; }));
    const { handle } = createHandle(provider, vi.fn(), { loadInitialMessages: history, onControlReady: value => { control = value; } });
    const projection = handle.establishProjection({ signal: new AbortController().signal });
    const failed = expect(projection).rejects.toMatchObject({ category: "unavailable" });
    await vi.waitFor(() => expect(control).toBeDefined());
    const first = { applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000 };
    await control!.interrupt(first);
    expect(provider.controls.interrupt).toHaveBeenCalledOnce();
    rejectHistory(new Error("history_unavailable"));
    await failed;
    expect(control!.lifetime.aborted).toBe(false);
    await control!.interrupt(first);
    expect(provider.controls.interrupt).toHaveBeenCalledOnce();
    await control!.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000 });
    expect(provider.controls.interrupt).toHaveBeenCalledTimes(2);
    history.mockResolvedValueOnce([]);
    await handle.establishProjection({ signal: new AbortController().signal });
    expect(history).toHaveBeenCalledTimes(2);
    await handle.close();
    expect(control!.lifetime.aborted).toBe(true);
  });

  it("does not publish stopping or accept an acknowledgement after its original deadline", async () => {
    const provider = fixture();
    let control: import("../../src/server/backends/contracts.js").ConversationControl | undefined;
    const { handle } = createHandle(provider, vi.fn(), { onControlReady: value => { control = value; } });
    const projection = await handle.establishProjection({ signal: new AbortController().signal });
    const events: BackendConversationEvent[] = [];
    projection.subscribeFromNext(({ event }) => events.push(event));
    let acknowledge!: (value: SDKControlInterruptResponse) => void;
    provider.controls.interrupt.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
    vi.useFakeTimers();
    try {
      const input = { applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 20 };
      const pending = expect(control!.interrupt(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
      await vi.advanceTimersByTimeAsync(20);
      await pending;
      acknowledge({ still_queued: [] });
      await vi.advanceTimersByTimeAsync(1);
      expect(await control!.reconcileInterrupt(input)).toEqual({ outcome: "unknown" });
      expect(events.some(event => event.type === "run_state_changed" && event.state === "stopping")).toBe(false);
      await expect(control!.interrupt(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
      expect(provider.controls.interrupt).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); await handle.close(); }
  });
});

describe("Claude live context independent of accounting", () => {
  it.each([false, true])("clears context before a model setter settles (reject: %s)", async reject => {
    const provider = fixture({ initModel: "claude-opus-5" });
    provider.controls.getContextUsage.mockResolvedValue({ totalTokens: 200, rawMaxTokens: 1_000 } as SDKControlGetContextUsageResponse);
    const { handle } = createHandle(provider);
    let resolve!: () => void;
    let fail!: (error: Error) => void;
    try {
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      await vi.waitFor(async () => expect((await handle.usage()).context?.usedTokens).toBe(200));
      const counters = (await handle.usage()).counters;
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      provider.controls.setModel.mockImplementationOnce(async () => {
        await new Promise<void>((yes, no) => { resolve = yes; fail = no; });
        return undefined;
      });
      provider.controls.getContextUsage.mockResolvedValue({ totalTokens: 300, rawMaxTokens: 2_000 } as SDKControlGetContextUsageResponse);
      const pending = handle.submit({ applicationOperationId: OPERATION_ID, mutationId: "context-model", source: { kind: "user" },
        reconciliationToken: "context-model", text: "Follow up", contextExcerpts: [], attachments: [], taskContexts: [] });
      const settled = pending.then(() => "accepted", () => "rejected");
      await vi.waitFor(() => expect(provider.controls.setModel).toHaveBeenCalled());
      expect(await handle.usage()).toEqual({ counters });
      expect(events).toContainEqual({ type: "usage_changed", usage: { counters } });
      if (reject) {
        fail(new Error("model_set_failed"));
        expect(await settled).toBe("rejected");
        expect((await handle.usage()).context).toBeUndefined();
      } else {
        resolve();
        const prompt = await provider.prompt()[Symbol.asyncIterator]().next();
        provider.messages.push(prompt.value as SDKMessage);
        expect(await settled).toBe("accepted");
        await vi.waitFor(async () => expect((await handle.usage()).context).toEqual({ usedTokens: 300, windowTokens: 2_000, percent: 15 }));
      }
    } finally { await handle.close(); }
  });
  it("clears fallback context and fences an old read across a persistent authority change", async () => {
    const provider = fixture();
    const retained = retainedRuntime(provider, []);
    const create = retained.runtime.createSession.bind(retained.runtime);
    let authorityChanged!: () => void;
    let completeOld!: (value: { usedTokens: number; windowTokens: number; percent: number }) => void;
    const read = vi.fn(async (_signal?: AbortSignal) => ({ usedTokens: 200, windowTokens: 1_000, percent: 20 }));
    vi.spyOn(retained.runtime, "createSession").mockImplementation(options => {
      authorityChanged = options.onControlAuthorityChanged!;
      return { ...create(options), contextUsage: read };
    });
    const { handle } = createHandle(provider, vi.fn(), { runtimeClient: retained.runtime });
    try {
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      await vi.waitFor(async () => expect((await handle.usage()).context?.usedTokens).toBe(200));
      provider.messages.push({ type: "system", subtype: "model_refusal_fallback", trigger: "refusal", direction: "retry", scope: "session",
        original_model: "claude-sonnet-5", fallback_model: "claude-opus-5", request_id: "context-fallback", retracted_message_uuids: [],
        refused_user_message_uuid: OPERATION_ID, content: "Retrying", uuid: crypto.randomUUID(), session_id: SESSION_ID } as SDKMessage);
      await vi.waitFor(async () => expect((await handle.usage()).context).toBeUndefined());
      authorityChanged();
      await vi.waitFor(async () => expect((await handle.usage()).context?.usedTokens).toBe(200));
      read.mockImplementationOnce(() => new Promise(resolve => { completeOld = resolve; }));
      provider.messages.push({ type: "stream_event", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
        event: { type: "message_stop" } });
      await vi.waitFor(() => expect(completeOld).toBeDefined());
      read.mockResolvedValue({ usedTokens: 300, windowTokens: 2_000, percent: 15 });
      authorityChanged();
      expect((await handle.usage()).context).toBeUndefined();
      await vi.waitFor(async () => expect((await handle.usage()).context?.usedTokens).toBe(300));
      completeOld({ usedTokens: 999, windowTokens: 1_000, percent: 99.9 });
      await new Promise(resolve => setImmediate(resolve));
      expect((await handle.usage()).context?.usedTokens).toBe(300);
      expect(events.some(event => event.type === "usage_changed" && event.usage.context?.usedTokens === 999)).toBe(false);
    } finally { await handle.close(); }
  });
  it("refreshes at assistant boundaries, preserves counters, and clears compaction/failure estimates", async () => {
    const provider = fixture();
    provider.controls.getContextUsage.mockResolvedValue({ totalTokens: 200, rawMaxTokens: 1_000 } as SDKControlGetContextUsageResponse);
    const { handle } = createHandle(provider);
    try {
      const established = await handle.establishProjection({ signal: new AbortController().signal });
      const events: BackendConversationEvent[] = [];
      established.subscribeFromNext(({ event }) => events.push(event));
      await vi.waitFor(async () => expect((await handle.usage()).context).toEqual({ usedTokens: 200, windowTokens: 1_000, percent: 20 }));
      expect((await handle.backendCapabilities()).usageSections).toEqual(["context", "counters"]);
      const counters = (await handle.usage()).counters;
      const stop = (parent_tool_use_id: string | null = null): SDKMessage => ({ type: "stream_event", uuid: crypto.randomUUID(),
        session_id: SESSION_ID, parent_tool_use_id, event: { type: "message_stop" } });
      const reads = provider.controls.getContextUsage.mock.calls.length;
      provider.messages.push(stop("child-tool"));
      await new Promise(r => setTimeout(r, 10));
      expect(provider.controls.getContextUsage).toHaveBeenCalledTimes(reads);
      provider.controls.getContextUsage.mockResolvedValue({ totalTokens: 400, rawMaxTokens: 1_000 } as SDKControlGetContextUsageResponse);
      provider.messages.push(stop());
      await vi.waitFor(async () => expect((await handle.usage()).context?.usedTokens).toBe(400));
      expect(events).toContainEqual({ type: "usage_changed", usage: { counters, context: { usedTokens: 400, windowTokens: 1_000, percent: 40 } } });
      provider.messages.push({ type: "system", subtype: "compact_boundary", uuid: crypto.randomUUID(), session_id: SESSION_ID,
        compact_metadata: { trigger: "auto", pre_tokens: 400 } });
      await vi.waitFor(async () => expect((await handle.usage()).context).toBeUndefined());
      expect((await handle.usage()).counters).toEqual(counters);
      provider.controls.getContextUsage.mockRejectedValueOnce(new Error("telemetry_failed"));
      provider.messages.push(stop());
      await vi.waitFor(() => expect(provider.controls.getContextUsage).toHaveBeenCalledTimes(reads + 2));
      expect((await handle.usage()).context).toBeUndefined();
      provider.controls.getContextUsage.mockResolvedValue({ totalTokens: 100, rawMaxTokens: 1_000 } as SDKControlGetContextUsageResponse);
      provider.messages.push(stop());
      await vi.waitFor(async () => expect((await handle.usage()).context?.usedTokens).toBe(100));
      expect((await handle.establishProjection({ signal: new AbortController().signal })).snapshot.runState).not.toBe("disconnected");
    } finally { await handle.close(); }
  });
});


describe("Claude manual compaction actions", () => {
  const action = { action: "compact" as const, applicationOperationId: OPERATION_ID, instructions: "Keep the test plan." };
  const historical = (type: "user" | "assistant", text: string): SessionMessage => ({
    type, uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null, parent_agent_id: null,
    message: type === "user" ? { role: type, content: text }
      : { role: type, content: [{ type: "text", text }], stop_reason: "end_turn", model: "claude-sonnet-5" },
  });
  const initialMessages = [historical("user", "Explain this project."), historical("assistant", "It runs agents.")];
  function compactionFixture(options: { readonly settings?: ClaudeThreadRepository; readonly modelPolicy?: BackendModelPolicy;
    readonly usage?: UsageSink; readonly confirmSettings?: boolean; readonly permissionPolicy?: ClaudePermissionPolicy } = {}) {
    const provider = fixture();
    const compact = vi.fn<ClaudeRuntimeSession["compact"]>(async () => ({ outcome: "noop", message: "Not enough messages to compact." }));
    const reconcile = vi.fn<ClaudeRuntimeSession["reconcileCompact"]>(async () => ({ outcome: "unknown", pending: true }));
    let runtimeOptions: ClaudeRuntimeSessionOptions | undefined;
    const runtime = new (class extends ClaudeSdkRuntimeAdapter {
      override createSession(input: ClaudeRuntimeSessionOptions) {
        runtimeOptions = input;
        const session = super.createSession(input);
        session.compact = compact;
        session.reconcileCompact = reconcile;
        return session;
      }
    })(provider.sdk);
    const settings = options.settings ?? repository();
    const created = createHandle(provider, vi.fn(), { ...options, settings, runtimeClient: runtime, initialMessages,
      ...(options.confirmSettings ? persistEffectiveEvidence(settings) : {}) });
    return { ...created, provider, compact, reconcile, deliver: async (message: SDKMessage) => {
      if (!runtimeOptions) throw new Error("compaction_fixture_not_started");
      await runtimeOptions.onMessage(message);
    } };
  }

  it("runs a normalized compact action without reopening the previous turn and deduplicates exact replays", async () => {
    const f = compactionFixture();
    const events: BackendConversationEvent[] = [];
    f.handle.subscribe(event => events.push(event));
    const before = await projectionSnapshot(f.handle);
    expect((await f.handle.backendCapabilities()).actions).toContain("compact");
    let resolve!: (value: Awaited<ReturnType<ClaudeRuntimeSession["compact"]>>) => void;
    f.compact.mockImplementation(() => new Promise(done => { resolve = done; }));
    const running = f.handle.perform(action);
    await vi.waitFor(() => expect(f.compact).toHaveBeenCalledOnce());
    const inFlight = await projectionSnapshot(f.handle);
    expect(inFlight.runState).toBe("running");
    expect(inFlight.activeBackendTurnId).toBeUndefined();
    expect(inFlight.turnsById).toEqual(before.turnsById);
    expect(f.handle.retirementBlocked).toBe(true);
    const duplicate = f.handle.perform(action);
    await expect(f.handle.perform({ ...action, instructions: "Different instructions." }))
      .rejects.toMatchObject({ backendCode: "claude_compaction_replay_mismatch", crossedSubmissionBoundary: false });
    await expect(f.handle.perform({ ...action, applicationOperationId: crypto.randomUUID() }))
      .rejects.toMatchObject({ backendCode: "claude_compaction_requires_idle" });
    await expect(f.handle.submit({ applicationOperationId: crypto.randomUUID(), mutationId: "send-during-compact",
      reconciliationToken: "send-during-compact", source: { kind: "user" }, text: "Next task", attachments: [], contextExcerpts: [], taskContexts: [] }))
      .rejects.toMatchObject({ backendCode: "claude_compaction_active", crossedSubmissionBoundary: false });
    await expect(f.handle.steer({ applicationOperationId: crypto.randomUUID(), mutationId: "steer-during-compact",
      reconciliationToken: "steer-during-compact", target: { kind: "conversation" }, text: "Change plans", attachments: [], contextExcerpts: [], taskContexts: [] }))
      .rejects.toMatchObject({ backendCode: "claude_compaction_active", crossedSubmissionBoundary: false });
    resolve({ outcome: "noop", message: "Not enough messages to compact." });
    await expect(running).resolves.toEqual({ accepted: true });
    await expect(duplicate).resolves.toEqual({ accepted: true });
    await expect(f.handle.perform(action)).resolves.toEqual({ accepted: true });
    expect(f.compact).toHaveBeenCalledOnce();
    expect(f.compact).toHaveBeenCalledWith({ operationId: OPERATION_ID, instructions: "Keep the test plan." });
    expect(events.filter(event => event.type === "notice")).toHaveLength(1);
    expect(events).toContainEqual({ type: "notice", notice: expect.objectContaining({ tone: "neutral", message: { text: "Not enough messages to compact." } }) });
    expect(Object.values((await projectionSnapshot(f.handle)).itemsById).some(item => item.semanticKind === "compaction")).toBe(false);
    expect((await projectionSnapshot(f.handle)).runState).toBe("idle");
    expect(f.handle.retirementBlocked).toBe(false);
    await f.handle.close();
  });

  it("projects only Claude's actual manual boundary and summary, with existing history and context counters", async () => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    f.compact.mockImplementation(async () => {
      await f.deliver({ type: "system", subtype: "compact_boundary", session_id: SESSION_ID, uuid: crypto.randomUUID(),
        compact_metadata: { trigger: "manual", pre_tokens: 500 } });
      await f.deliver({ type: "user", session_id: SESSION_ID, uuid: crypto.randomUUID(), parent_tool_use_id: null,
        isSynthetic: true, message: { role: "user", content: "The project runs agents. Preserve the test plan." } });
      return { outcome: "compacted" };
    });
    await expect(f.handle.perform(action)).resolves.toEqual({ accepted: true });
    const after = await projectionSnapshot(f.handle);
    expect(after.runState).toBe("idle");
    const summaries = Object.values(after.itemsById).filter(item => item.semanticKind === "compaction");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ semanticKind: "compaction", summary: { text: "The project runs agents. Preserve the test plan." } });
    expect(JSON.stringify(after)).toContain("Explain this project.");
    expect(JSON.stringify(after)).not.toContain("/compact");
    expect(await f.handle.usage()).toMatchObject({ counters: { compactions: 1 } });
    await f.handle.close();
  });

  it.each(["manual", "auto"] as const)("preserves a %s boundary across an unrelated origin-bearing synthetic input", async trigger => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    const deliverCompaction = async () => {
      await f.deliver({ type: "system", subtype: "compact_boundary", session_id: SESSION_ID, uuid: crypto.randomUUID(),
        compact_metadata: { trigger, pre_tokens: 500 } });
      await f.deliver({ type: "user", session_id: SESSION_ID, uuid: crypto.randomUUID(), parent_tool_use_id: null,
        isSynthetic: true, origin: { kind: "task-notification" },
        message: { role: "user", content: "Unrelated task notification must not become the summary." } } as unknown as SDKMessage);
      expect(Object.values((await projectionSnapshot(f.handle)).itemsById).filter(item => item.semanticKind === "compaction"))
        .toHaveLength(0);
      await f.deliver({ type: "user", session_id: SESSION_ID, uuid: crypto.randomUUID(), parent_tool_use_id: null,
        isSynthetic: true, message: { role: "user", content: "The provider's actual compaction summary." } });
    };
    if (trigger === "manual") {
      f.compact.mockImplementation(async () => { await deliverCompaction(); return { outcome: "compacted" }; });
      await expect(f.handle.perform(action)).resolves.toEqual({ accepted: true });
    } else await deliverCompaction();
    const after = await projectionSnapshot(f.handle);
    const summaries = Object.values(after.itemsById).filter(item => item.semanticKind === "compaction");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ semanticKind: "compaction", summary: { text: "The provider's actual compaction summary." } });
    expect(JSON.stringify(after)).not.toContain("Unrelated task notification");
    await f.handle.close();
  });

  it("advertises admitted compact but does not send it until desired settings have exact effective confirmation", async () => {
    const settings = repository();
    const current = settings.get({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId);
    settings.updateDesired({ tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId }, BINDING.applicationThreadId,
      { expectedRevision: current.revision, desired: { model: current.model, effort: "high", permissionMode: "default" }, now: 5 });
    const f = compactionFixture({ settings });
    expect((await f.handle.backendCapabilities()).actions).toContain("compact");
    await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "claude_effective_settings_unconfirmed", crossedSubmissionBoundary: false });
    expect(f.compact).not.toHaveBeenCalled();
    await f.handle.close();
  });

  it("applies changed model, effort and permission settings before an idle compact without a user prompt", async () => {
    const f = compactionFixture({ confirmSettings: true, permissionPolicy: { allowedModes: ["default", "dontAsk"] } });
    const before = await projectionSnapshot(f.handle);
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    const current = f.settings.get(scope, BINDING.applicationThreadId);
    f.settings.updateDesired(scope, BINDING.applicationThreadId, { expectedRevision: current.revision,
      desired: { model: "claude-opus-5", effort: "high", permissionMode: "dontAsk" }, now: 30 });
    f.provider.controls.setModel.mockClear();
    f.provider.controls.applyFlagSettings.mockClear();
    f.provider.controls.setPermissionMode.mockClear();
    expect((await f.handle.backendCapabilities()).actions).toContain("compact");
    f.compact.mockImplementation(async () => {
      expect(f.settings.get(scope, BINDING.applicationThreadId)).toMatchObject({
        model: "claude-opus-5", effectiveModel: "claude-opus-5", effectiveModelState: "confirmed", effectiveModelGeneration: 1,
        effort: "high", effectiveEffort: "high", effectiveEffortState: "confirmed", effectiveEffortGeneration: 1,
        permissionMode: "dontAsk", effectivePermissionMode: "dontAsk", effectivePermissionState: "confirmed", effectivePermissionGeneration: 1,
      });
      return { outcome: "noop", message: "Not enough messages to compact." };
    });
    await expect(f.handle.perform(action)).resolves.toEqual({ accepted: true });
    expect(f.provider.controls.setModel).toHaveBeenCalledExactlyOnceWith("claude-opus-5");
    expect(f.provider.controls.setPermissionMode).toHaveBeenCalledExactlyOnceWith("dontAsk");
    expect(f.provider.controls.applyFlagSettings).toHaveBeenCalledExactlyOnceWith({ effortLevel: "high" });
    expect((await projectionSnapshot(f.handle)).turnsById).toEqual(before.turnsById);
    expect(f.settings.findOperationSettingsSnapshot(scope, BINDING.applicationThreadId, OPERATION_ID)).toBeUndefined();
    await expect(f.handle.perform(action)).resolves.toEqual({ accepted: true });
    expect(f.compact).toHaveBeenCalledOnce();
    expect(f.provider.controls.setPermissionMode).toHaveBeenCalledOnce();
    await f.handle.close();
  });

  it("rejects compaction before command dispatch if a desired-settings control fails", async () => {
    const f = compactionFixture({ confirmSettings: true, permissionPolicy: { allowedModes: ["default", "dontAsk"] } });
    await projectionSnapshot(f.handle);
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    const current = f.settings.get(scope, BINDING.applicationThreadId);
    f.settings.updateDesired(scope, BINDING.applicationThreadId, { expectedRevision: current.revision,
      desired: { model: current.model, effort: current.effort, permissionMode: "dontAsk" }, now: 30 });
    f.provider.controls.setPermissionMode.mockRejectedValueOnce(new Error("Control refused"));
    await expect(f.handle.perform(action)).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    expect(f.compact).not.toHaveBeenCalled();
    expect((await projectionSnapshot(f.handle)).runState).toBe("idle");
    expect(f.handle.retirementBlocked).toBe(false);
    await f.handle.close();
  });

  it("fences compaction when settings change again while their control is applying", async () => {
    const f = compactionFixture({ confirmSettings: true, permissionPolicy: { allowedModes: ["default", "dontAsk"] } });
    await projectionSnapshot(f.handle);
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    const current = f.settings.get(scope, BINDING.applicationThreadId);
    f.settings.updateDesired(scope, BINDING.applicationThreadId, { expectedRevision: current.revision,
      desired: { model: current.model, effort: current.effort, permissionMode: "dontAsk" }, now: 30 });
    f.provider.controls.setPermissionMode.mockImplementationOnce(async () => {
      const changed = f.settings.get(scope, BINDING.applicationThreadId);
      f.settings.updateDesired(scope, BINDING.applicationThreadId, { expectedRevision: changed.revision,
        desired: { model: changed.model, effort: changed.effort, permissionMode: "default" }, now: 31 });
    });
    await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "claude_compaction_settings_changed", crossedSubmissionBoundary: false });
    expect(f.compact).not.toHaveBeenCalled();
    await f.handle.close();
  });

  it("rechecks native idle state after applying settings before starting compaction", async () => {
    const f = compactionFixture({ confirmSettings: true, permissionPolicy: { allowedModes: ["default", "dontAsk"] } });
    await projectionSnapshot(f.handle);
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    const current = f.settings.get(scope, BINDING.applicationThreadId);
    f.settings.updateDesired(scope, BINDING.applicationThreadId, { expectedRevision: current.revision,
      desired: { model: current.model, effort: current.effort, permissionMode: "dontAsk" }, now: 30 });
    f.provider.controls.setPermissionMode.mockImplementationOnce(async () => { await f.deliver(nativeFrames.state("running")); });
    await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "claude_compaction_requires_idle", crossedSubmissionBoundary: false });
    expect(f.compact).not.toHaveBeenCalled();
    expect((await projectionSnapshot(f.handle)).runState).toBe("running");
    await f.handle.close();
  });

  it("honors Stop while preparing settings before sending the compact command", async () => {
    const f = compactionFixture({ confirmSettings: true, permissionPolicy: { allowedModes: ["default", "dontAsk"] } });
    await projectionSnapshot(f.handle);
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    const current = f.settings.get(scope, BINDING.applicationThreadId);
    f.settings.updateDesired(scope, BINDING.applicationThreadId, { expectedRevision: current.revision,
      desired: { model: current.model, effort: current.effort, permissionMode: "dontAsk" }, now: 30 });
    let resolve!: () => void;
    f.provider.controls.setPermissionMode.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
    const running = f.handle.perform(action);
    const failure = expect(running).rejects.toMatchObject({ backendCode: "claude_compaction_cancelled_before_dispatch", crossedSubmissionBoundary: false });
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    await f.handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 1_000 });
    resolve();
    await failure;
    expect(f.compact).not.toHaveBeenCalled();
    expect((await projectionSnapshot(f.handle)).runState).toBe("idle");
    await f.handle.close();
  });

  it("checks installation model policy before admitting a new compaction", async () => {
    const f = compactionFixture({ modelPolicy: { type: "denylist", denied: [{ modelIds: ["claude-sonnet-5"] }] } });
    expect((await f.handle.backendCapabilities()).actions).not.toContain("compact");
    await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "model_policy_rejected", crossedSubmissionBoundary: false });
    expect(f.compact).not.toHaveBeenCalled();
    await f.handle.close();
  });

  it("retains unknown compaction identity and reconciles without dispatching another command", async () => {
    const f = compactionFixture();
    const events: BackendConversationEvent[] = [];
    f.handle.subscribe(event => events.push(event));
    await projectionSnapshot(f.handle);
    f.compact.mockRejectedValue(new Error("The response was lost."));
    await expect(f.handle.perform(action)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    await expect(f.handle.perform(action)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(f.compact).toHaveBeenCalledOnce();
    expect(f.handle.retirementBlocked).toBe(true);
    await expect(f.handle.reconcileAction(action)).resolves.toEqual({ outcome: "unknown" });
    expect(f.provider.sdk.getSessionMessages).not.toHaveBeenCalled();
    f.reconcile.mockResolvedValue({ outcome: "accepted", pending: false });
    f.compact.mockResolvedValue({ outcome: "noop", message: "Not enough messages to compact." });
    f.provider.sdk.getSessionMessages.mockResolvedValue(initialMessages);
    await expect(f.handle.reconcileAction(action)).resolves.toEqual({ outcome: "accepted" });
    await expect(f.handle.perform(action)).resolves.toEqual({ accepted: true });
    expect(f.compact).toHaveBeenCalledTimes(2); // The second call reads the proven retained result.
    expect(f.provider.sdk.getSessionMessages).toHaveBeenCalledOnce();
    expect(events).toContainEqual({ type: "resnapshot_required", reason: "history_changed" });
    expect(f.handle.retirementBlocked).toBe(false);
    expect((await projectionSnapshot(f.handle)).runState).toBe("idle");
    await f.handle.close();
  });

  it("recaptures a proven compact result after failed accounting without sending another command", async () => {
    let durable = false;
    const captured: UsageObservation[] = [];
    const usage: UsageSink = { ...NO_USAGE_SINK, enabled: true, open: () => ({ registerTurns: () => {},
      capture: entries => { if (!durable) return false; captured.push(...entries); return true; },
      gap: () => {}, reconcile: () => true, seal: () => {} }) };
    const f = compactionFixture({ usage });
    const nativeResult = projectClaudeCompactUsageReceipt(nativeFrames.result([OPERATION_ID], { num_turns: 0, total_cost_usd: 0.002,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) as SDKResultMessage);
    f.compact.mockResolvedValue({ outcome: "noop", message: "Not enough messages to compact.", nativeResult });
    await projectionSnapshot(f.handle);
    await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "claude_compaction_usage_uncommitted", crossedSubmissionBoundary: true });
    await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "claude_compaction_usage_uncommitted", crossedSubmissionBoundary: true });
    expect(f.compact).toHaveBeenCalledOnce();
    expect(f.handle.retirementBlocked).toBe(false); // Native completion is distinct from a pending accounting commit.
    expect(f.provider.sdk.getSessionMessages).toHaveBeenCalledOnce();
    const nextOperationId = crypto.randomUUID();
    const next = f.handle.submit({ applicationOperationId: nextOperationId, mutationId: "after-compact-accounting",
      reconciliationToken: "after-compact-accounting", source: { kind: "user" }, text: "Continue the next task.",
      attachments: [], contextExcerpts: [], taskContexts: [] });
    await f.provider.prompt()[Symbol.asyncIterator]().next();
    await f.deliver(nativeFrames.lifecycle(nextOperationId, "started"));
    await f.deliver(nativeFrames.state("running"));
    await next;
    const live = await projectionSnapshot(f.handle);
    f.reconcile.mockResolvedValue({ outcome: "accepted", pending: false });
    f.provider.sdk.getSessionMessages.mockResolvedValue(initialMessages);
    durable = true;
    await expect(f.handle.reconcileAction(action)).resolves.toEqual({ outcome: "accepted" });
    await expect(f.handle.perform(action)).resolves.toEqual({ accepted: true });
    await f.deliver({ type: "user", uuid: crypto.randomUUID(), session_id: SESSION_ID, parent_tool_use_id: null,
      isSynthetic: true, origin: { kind: "peer" }, message: { role: "user", content: "Context absorbed into the current task." } } as SDKMessage);
    expect(f.compact).toHaveBeenCalledOnce();
    expect(f.provider.sdk.getSessionMessages).toHaveBeenCalledOnce();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ id: `${nativeResult.uuid}:pipeline`, facts: [
      expect.objectContaining({ coverageDomain: "claude_query_pipeline", turn: null }),
    ] });
    expect(f.handle.retirementBlocked).toBe(true); // The later native turn still runs.
    const after = await projectionSnapshot(f.handle);
    expect(after.runState).toBe("running");
    expect(after.activeBackendTurnId).toBe(live.activeBackendTurnId);
    expect(after.orderedBackendTurnIds).toEqual(live.orderedBackendTurnIds);
    expect(after.turnsById[after.activeBackendTurnId!]!.completionCorrelations).toContain(nextOperationId);
    expect(after.turnsById[after.activeBackendTurnId!]!.orderedBackendItemIds.map(id => after.itemsById[id]))
      .toContainEqual(expect.objectContaining({ semanticKind: "user_message", content: expect.arrayContaining([
        expect.objectContaining({ kind: "text", text: { text: "Context absorbed into the current task." } }),
      ]) }));
    await f.handle.close();
  });

  it("retains failed-command spend until accounting recovers before releasing native rejection", async () => {
    let durable = false;
    const captured: UsageObservation[] = [];
    const usage: UsageSink = { ...NO_USAGE_SINK, enabled: true, open: () => ({ registerTurns: () => {},
      capture: entries => { if (!durable) return false; captured.push(...entries); return true; },
      gap: () => {}, reconcile: () => true, seal: () => {} }) };
    const f = compactionFixture({ usage });
    const nativeResult = projectClaudeCompactUsageReceipt(nativeFrames.result([OPERATION_ID], { num_turns: 0, total_cost_usd: 0.001,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) as SDKResultMessage);
    f.compact.mockRejectedValue(new ClaudeRuntimeCompactError("claude_compact_failed", false, nativeResult));
    await projectionSnapshot(f.handle);
    await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "claude_compaction_usage_uncommitted", crossedSubmissionBoundary: true });
    f.reconcile.mockResolvedValue({ outcome: "not_applied", pending: false });
    await expect(f.handle.reconcileAction(action)).rejects.toMatchObject({ backendCode: "claude_compaction_usage_uncommitted", crossedSubmissionBoundary: true });
    expect(f.handle.retirementBlocked).toBe(false);
    durable = true;
    await expect(f.handle.reconcileAction(action)).resolves.toEqual({ outcome: "not_applied" });
    await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "claude_compaction_not_applied", crossedSubmissionBoundary: false });
    expect(f.compact).toHaveBeenCalledOnce();
    expect(captured).toHaveLength(1);
    expect(captured[0]?.facts.every(fact => fact.turn === null)).toBe(true);
    expect(f.handle.retirementBlocked).toBe(false);
    await f.handle.close();
  });

  it("finishes gateway recovery after non-application proof instead of replaying the original crossed error", async () => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    const database = f.settings.database;
    database.exec(`CREATE TABLE mutation_receipts (
      tenant_id TEXT, principal_id TEXT, thread_id TEXT, mutation_id TEXT, operation_kind TEXT,
      request_fingerprint TEXT, result_code TEXT, result_json TEXT, replayable INTEGER, created_at INTEGER,
      force_reset_at INTEGER, task_contexts_json TEXT DEFAULT '[]', PRIMARY KEY (tenant_id, principal_id, mutation_id)
    )`);
    database.exec(`CREATE TABLE thread_principal_state (
      tenant_id TEXT, principal_id TEXT, thread_id TEXT, PRIMARY KEY (tenant_id, principal_id, thread_id)
    )`);
    database.prepare("INSERT INTO thread_principal_state VALUES (?, ?, ?)")
      .run(BINDING.tenantId, BINDING.ownerPrincipalId, BINDING.applicationThreadId);
    database.exec(rejectedConversationOperationsMigration.sql);
    const operations = new ConversationOperationRepository(database);
    const scope = { tenantId: BINDING.tenantId, principalId: BINDING.ownerPrincipalId };
    let runState = "idle";
    f.handle.subscribe(event => { if (event.type === "run_state_changed") runState = event.state; });
    const gateway = new ThreadMutationGateway({
      bindings: { database }, completions: { database }, agentToolPolicies: { database }, operations,
      inventory: { database, assertWorkspaceActive: () => {}, getThread: () => ({ thread: {
        revision: 1, availability: "available", backingState: "bound", backendInstanceId: BINDING.backendInstanceId,
      }, inventory: { inventoryState: "active" } }) },
      runtimes: { acquire: async () => ({ actor: { timeline: { get runState() { return runState; } },
        backendCapabilities: () => f.handle.backendCapabilities(), perform: (input: Parameters<ClaudeConversationHandle["perform"]>[0]) => f.handle.perform(input),
        reconcileAction: (input: Parameters<ClaudeConversationHandle["reconcileAction"]>[0]) => f.handle.reconcileAction(input),
      }, release: () => {}, publishAuthoritativeReplacement: async () => {} }) },
      actionPersistence: new Map([[BINDING.backendInstanceId, { driverAction: (operation: { action: "compact"; instructions?: string }, applicationOperationId: string) =>
        ({ ...operation, applicationOperationId }), persistAccepted: () => {}, afterPersistAccepted: async () => {} }]]),
      actors: {}, lifecycle: {}, forks: {}, queue: {}, queueGateway: {}, interactions: {}, presentation: {},
      publishThreadSnapshot: async () => {}, now: () => 10,
    } as unknown as ConstructorParameters<typeof ThreadMutationGateway>[0]);
    const command = { kind: "perform" as const, mutationId: OPERATION_ID, expectedThreadRevision: 1,
      operation: { action: "compact" as const, instructions: action.instructions } };
    try {
      f.compact.mockRejectedValue(new Error("Lost terminal response."));
      await expect(gateway.mutate(scope, BINDING.applicationThreadId, command)).resolves.toEqual({ status: "recovery_required", retryable: true });
      expect(operations.findBackendAction(scope, OPERATION_ID)?.state).toBe("uncertain");
      f.reconcile.mockResolvedValue({ outcome: "not_applied", pending: false });
      await expect(gateway.mutate(scope, BINDING.applicationThreadId, command)).rejects.toMatchObject({ crossedSubmissionBoundary: false });
      expect(operations.findBackendAction(scope, OPERATION_ID)).toBeUndefined();
      expect(f.compact).toHaveBeenCalledOnce();
    } finally { await f.handle.close(); await gateway.close(); }
  });

  it("releases the live guard for terminal unknown proof and retains the old identity without another command", async () => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    f.reconcile.mockResolvedValue({ outcome: "unknown", pending: false });
    f.provider.sdk.getSessionMessages.mockResolvedValue(initialMessages);
    f.compact.mockRejectedValue(new ClaudeRuntimeCompactError("claude_compact_completion_unproven", true));
    const failure = await f.handle.perform(action).catch(error => error as BackendError);
    if (!(failure instanceof BackendError)) throw new Error("expected uncertain compaction");
    await expect(failure.lateMutationReconciliation).resolves.toEqual({ outcome: "unknown" });
    expect(f.handle.retirementBlocked).toBe(false);
    expect((await projectionSnapshot(f.handle)).runState).toBe("idle");
    await expect(f.handle.perform(action)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(f.compact).toHaveBeenCalledOnce();
    f.compact.mockResolvedValueOnce({ outcome: "noop", message: "Not enough messages to compact." });
    await expect(f.handle.perform({ ...action, applicationOperationId: crypto.randomUUID() })).resolves.toEqual({ accepted: true });
    expect(f.compact).toHaveBeenCalledTimes(2);
    await f.handle.close();
  });

  it("follows late acceptance through scoped owner evidence without waiting for an explicit Recover action", async () => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    let finish!: (value: Awaited<ReturnType<ClaudeRuntimeSession["reconcileCompact"]>>) => void;
    f.reconcile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.compact.mockRejectedValueOnce(new Error("Lost terminal response."));
    const failure = await f.handle.perform(action).catch(error => error as BackendError);
    if (!(failure instanceof BackendError)) throw new Error("expected uncertain compaction");
    f.provider.sdk.getSessionMessages.mockResolvedValue(initialMessages);
    f.compact.mockResolvedValueOnce({ outcome: "noop", message: "Not enough messages to compact." });
    finish({ outcome: "accepted", pending: false });
    await expect(failure.lateMutationReconciliation).resolves.toEqual({ outcome: "accepted" });
    expect(f.handle.retirementBlocked).toBe(false);
    await expect(f.handle.perform(action)).resolves.toEqual({ accepted: true });
    expect(f.compact).toHaveBeenCalledTimes(2); // One request and one proof-authorized terminal read.
    await f.handle.close();
  });

  it("releases an unobservable presentation at the bounded recovery deadline without inventing an idle or successful outcome", async () => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    const events: BackendConversationEvent[] = [];
    f.handle.subscribe(event => events.push(event));
    vi.useFakeTimers();
    try {
      f.compact.mockRejectedValueOnce(new Error("The carrier lost the command."));
      const failure = await f.handle.perform(action).catch(error => error as BackendError);
      if (!(failure instanceof BackendError)) throw new Error("expected uncertain compaction");
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
      await expect(failure.lateMutationReconciliation).resolves.toEqual({ outcome: "unknown" });
      expect(f.handle.retirementBlocked).toBe(false);
      expect(events).toContainEqual({ type: "resnapshot_required", reason: "provider_handle_closed" });
      expect(events.filter(event => event.type === "run_state_changed").map(event => event.state)).not.toContain("idle");
      expect(f.provider.sdk.getSessionMessages).not.toHaveBeenCalled();
      expect(f.compact).toHaveBeenCalledOnce();
      const received = events.length;
      f.reconcile.mockResolvedValue({ outcome: "accepted", pending: false });
      await f.deliver(nativeFrames.result([OPERATION_ID], { num_turns: 0, local_command: "compact" }));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(events).toHaveLength(received);
      await expect(f.handle.perform(action)).rejects.toMatchObject({ backendCode: "claude_handle_closed" });
      expect(f.compact).toHaveBeenCalledOnce();
    } finally { await f.handle.close(); vi.useRealTimers(); }
  });

  it("ends the owned recovery continuation promptly when the handle closes during a private receipt read", async () => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    f.reconcile.mockImplementationOnce(() => new Promise(() => {}));
    f.compact.mockRejectedValueOnce(new Error("Lost terminal response."));
    const failure = await f.handle.perform(action).catch(error => error as BackendError);
    if (!(failure instanceof BackendError)) throw new Error("expected uncertain compaction");
    await f.handle.close();
    await expect(failure.lateMutationReconciliation).resolves.toEqual({ outcome: "unknown" });
    expect(f.compact).toHaveBeenCalledOnce();
  });

  it("compacts no-spend rejection records into bounded identity tombstones without redispatching an old id", async () => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    f.compact.mockRejectedValue(new ClaudeRuntimeCompactError("claude_compact_busy", false));
    const first = { ...action, applicationOperationId: crypto.randomUUID() };
    await expect(f.handle.perform(first)).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    for (let index = 0; index < 1_024; index++) {
      await expect(f.handle.perform({ ...action, applicationOperationId: crypto.randomUUID() })).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    }
    expect(f.compact).toHaveBeenCalledTimes(1_025);
    await expect(f.handle.perform(first)).rejects.toMatchObject({ backendCode: "claude_compaction_not_applied", crossedSubmissionBoundary: false });
    await expect(f.handle.perform({ ...first, instructions: "Different instructions." })).rejects.toMatchObject({ backendCode: "claude_compaction_replay_mismatch" });
    expect(f.compact).toHaveBeenCalledTimes(1_025);
    await f.handle.close();
  });

  it("preserves native acceptance when the presentation closes while its terminal response arrives", async () => {
    const f = compactionFixture();
    await projectionSnapshot(f.handle);
    let resolve!: (value: Awaited<ReturnType<ClaudeRuntimeSession["compact"]>>) => void;
    f.compact.mockImplementation(() => new Promise(done => { resolve = done; }));
    const running = f.handle.perform(action);
    await vi.waitFor(() => expect(f.compact).toHaveBeenCalledOnce());
    await f.handle.close();
    resolve({ outcome: "noop", message: "Not enough messages to compact." });
    await expect(running).resolves.toEqual({ accepted: true });
  });

  it("allows bounded Stop during compaction without writing a terminal receipt for a previous user turn", async () => {
    const f = compactionFixture();
    const before = await projectionSnapshot(f.handle);
    let reject!: (error: unknown) => void;
    f.compact.mockImplementation(() => new Promise((_done, failed) => { reject = failed; }));
    const running = f.handle.perform(action);
    const failure = expect(running).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    await vi.waitFor(() => expect(f.compact).toHaveBeenCalledOnce());
    await f.handle.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 1_000 });
    expect(f.provider.controls.interrupt).toHaveBeenCalledOnce();
    expect((await projectionSnapshot(f.handle)).runState).toBe("stopping");
    reject(new BackendError({ category: "rejected", retryable: false, crossedSubmissionBoundary: false, safeMessage: "Compaction was cancelled." }));
    await failure;
    const after = await projectionSnapshot(f.handle);
    expect(after.turnsById).toEqual(before.turnsById);
    expect(after.runState).toBe("idle");
    expect(f.handle.retirementBlocked).toBe(false);
    await f.handle.close();
  });
});

describe("Claude partial stream_event coalescing", () => {
  function streamEvent(event: Record<string, unknown>): SDKMessage {
    return {
      type: "stream_event",
      uuid: crypto.randomUUID(),
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      event,
    } as unknown as SDKMessage;
  }

  function deliverSessionFixture(onError?: (error: unknown) => void) {
    const provider = fixture();
    let deliverMessage!: (message: SDKMessage) => Promise<void>;
    const runtimeClient = new (class extends ClaudeSdkRuntimeAdapter {
      override createSession(options: ClaudeRuntimeSessionOptions) {
        deliverMessage = async (message) => {
          await options.onMessage(message);
        };
        return super.createSession(options);
      }
    })(provider.sdk);
    const { handle } = createHandle(provider, vi.fn(), {
      runtimeClient,
      ...(onError ? { onError } : {}),
    });
    return { provider, handle, deliver: (message: SDKMessage) => deliverMessage(message) };
  }

  it("coalesces rapid content_block_delta frames, flushes on block/message boundaries, and cancels pending timers on close", async () => {
    const f = deliverSessionFixture();
    await projectionSnapshot(f.handle);
    const events: BackendConversationEvent[] = [];
    f.handle.subscribe((event) => events.push(event));

    // Start a turn so partial stream events have an active backend turn.
    const submitPromise = f.handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: OPERATION_ID,
      reconciliationToken: OPERATION_ID,
      source: { kind: "user" },
      text: "hello",
      attachments: [],
      contextExcerpts: [],
      taskContexts: [],
    });
    await f.provider.prompt()[Symbol.asyncIterator]().next();
    await f.deliver(nativeFrames.lifecycle(OPERATION_ID, "started"));
    await f.deliver(nativeFrames.state("running"));
    await submitPromise;

    vi.useFakeTimers();
    try {
      await f.deliver(nativeFrames.start("msg-1", [OPERATION_ID]));
      await f.deliver(
        streamEvent({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
      );
      events.length = 0;

      // Leading-edge delta emits immediately; rapid follow-ups coalesce into one timer flush.
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "A" },
        }),
      );
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "B" },
        }),
      );
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "C" },
        }),
      );
      const updatedBeforeTimer = events.filter(
        (event): event is Extract<BackendConversationEvent, { readonly type: "item_updated" }> =>
          event.type === "item_updated",
      );
      expect(updatedBeforeTimer).toHaveLength(1);
      expect(
        updatedBeforeTimer[0]!.item.semanticKind === "assistant_message"
          ? updatedBeforeTimer[0]!.item.markdown.text
          : "",
      ).toBe("A");

      await vi.advanceTimersByTimeAsync(50);
      const updatedAfterTimer = events.filter(
        (event): event is Extract<BackendConversationEvent, { readonly type: "item_updated" }> =>
          event.type === "item_updated",
      );
      expect(updatedAfterTimer).toHaveLength(2);
      expect(
        updatedAfterTimer[1]!.item.semanticKind === "assistant_message"
          ? updatedAfterTimer[1]!.item.markdown.text
          : "",
      ).toBe("ABC");

      // Dirty delta flushes immediately on content_block_stop without waiting 50 ms.
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "D" },
        }),
      );
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "E" },
        }),
      );
      expect(
        events.filter((event) => event.type === "item_updated"),
      ).toHaveLength(2);
      await f.deliver(streamEvent({ type: "content_block_stop", index: 0 }));
      const afterStop = events.filter(
        (event): event is Extract<BackendConversationEvent, { readonly type: "item_updated" }> =>
          event.type === "item_updated",
      );
      expect(afterStop).toHaveLength(3);
      expect(
        afterStop[2]!.item.semanticKind === "assistant_message"
          ? afterStop[2]!.item.markdown.text
          : "",
      ).toBe("ABCDE");

      // Dirty delta on a second block flushes immediately on message_stop.
      await f.deliver(
        streamEvent({
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        }),
      );
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "X" },
        }),
      );
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Y" },
        }),
      );
      const countBeforeMessageStop = events.filter(
        (event) => event.type === "item_updated",
      ).length;
      await f.deliver(streamEvent({ type: "message_stop" }));
      const afterMessageStop = events.filter(
        (event): event is Extract<BackendConversationEvent, { readonly type: "item_updated" }> =>
          event.type === "item_updated",
      );
      expect(afterMessageStop).toHaveLength(countBeforeMessageStop + 1);
      const lastAfterMessageStop = afterMessageStop.at(-1)!.item;
      expect(
        lastAfterMessageStop.semanticKind === "assistant_message"
          ? lastAfterMessageStop.markdown.text
          : "",
      ).toBe("XY");

      // A pending coalesced timer is cancelled cleanly when the handle closes.
      await f.deliver(nativeFrames.start("msg-2", [OPERATION_ID]));
      await f.deliver(
        streamEvent({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
      );
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "1" },
        }),
      );
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "2" },
        }),
      );
      const countBeforeClose = events.length;
      await f.handle.close();
      await vi.advanceTimersByTimeAsync(200);
      expect(events).toHaveLength(countBeforeClose);
    } finally {
      await f.handle.close();
      vi.useRealTimers();
    }
  });

  it("fails immediately inside the coalescing window when JSON-escaped characters cross MAXIMUM_MESSAGE_ITEM_BYTES", async () => {
    const errors: unknown[] = [];
    const f = deliverSessionFixture((error) => errors.push(error));
    await projectionSnapshot(f.handle);
    const events: BackendConversationEvent[] = [];
    f.handle.subscribe((event) => events.push(event));

    const submitPromise = f.handle.submit({
      applicationOperationId: OPERATION_ID,
      mutationId: OPERATION_ID,
      reconciliationToken: OPERATION_ID,
      source: { kind: "user" },
      text: "hello",
      attachments: [],
      contextExcerpts: [],
      taskContexts: [],
    });
    await f.provider.prompt()[Symbol.asyncIterator]().next();
    await f.deliver(nativeFrames.lifecycle(OPERATION_ID, "started"));
    await f.deliver(nativeFrames.state("running"));
    await submitPromise;

    vi.useFakeTimers();
    try {
      await f.deliver(nativeFrames.start("msg-overflow", [OPERATION_ID]));
      await f.deliver(
        streamEvent({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
      );
      // Leading-edge small delta arms the 50 ms coalescing window.
      await f.deliver(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "a" },
        }),
      );

      // Control characters expand 6x under JSON escaping (\u0001): length * 4 is
      // well below MAXIMUM_MESSAGE_ITEM_BYTES, while length * 6 crosses it.
      const escapedCount = Math.ceil(MAXIMUM_MESSAGE_ITEM_BYTES / 6) + 100;
      expect(escapedCount * 4).toBeLessThan(MAXIMUM_MESSAGE_ITEM_BYTES);
      expect(escapedCount * 6).toBeGreaterThan(MAXIMUM_MESSAGE_ITEM_BYTES);

      // Push through the real runtime stream pump so the synchronous throw from
      // #consumePartial flows through the adapter's failure handler immediately
      // without advancing the 50 ms coalescing timer.
      f.provider.messages.push(
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "\u0001".repeat(escapedCount) },
        }),
      );
      for (let tick = 0; tick < 20 && errors.length === 0; tick += 1) {
        await Promise.resolve();
      }
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        code: "claude_message_payload_too_large",
      });
      expect(events).toContainEqual({
        type: "resnapshot_required",
        reason: "provider_handle_closed",
      });
    } finally {
      await f.handle.close();
      vi.useRealTimers();
    }
  });
});
