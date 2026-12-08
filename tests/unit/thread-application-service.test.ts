import { ConversationEventBridge } from "../../src/server/events/conversation-event-bridge.js";
import { ThreadEventPresentation } from "../../src/server/events/thread-event-presentation.js";
import { ThreadEventHub } from "../../src/server/events/thread-event-hub.js";
import { ThreadSnapshotPublisher } from "../../src/server/events/thread-snapshot-publisher.js";
import {
  ScopedThreadEventHubRegistry,
  ThreadRuntimeCoordinator,
} from "../../src/server/events/thread-runtime-coordinator.js";
import { NormalizedThreadStore } from "../../src/client/stores/NormalizedThreadStore.js";
import type { ConversationActor, ConversationActorListener } from "../../src/server/conversations/conversation-actor.js";
import { describe, expect, it, vi } from "vitest";
import {
  ActorBackedThreadApplicationConversationReader,
  ThreadApplicationService,
  type AuthorizedThreadApplicationState,
  type ThreadConversationCapture,
  type ThreadApplicationPresentation,
} from "../../src/server/conversations/thread-application-service.js";
import type { ThreadApplicationOperation } from "../../src/shared/protocol/api.js";
import type {
  BackendInteraction,
  NormalizedThreadSnapshot,
  QueuedInputSummary,
} from "../../src/shared/protocol/conversation.js";
import { BackendError } from "../../src/server/backends/contracts.js";
import type { AcquireConversationActorInput } from "../../src/server/conversations/conversation-actor-manager.js";
import {
  CONCURRENT_PROVIDER_FEATURE_CONCURRENCY,
  QUIET_THREAD_PROVIDER_FEATURE_CONCURRENCY,
  type ProviderFeatureConcurrency,
} from "../../src/server/provider-features/contracts.js";
import type { ProviderFeatureRef } from "../../src/shared/protocol/provider-feature.js";
import { MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES, serializedUtf8Bytes } from "../../src/shared/protocol/payload.js";

const scope = {
  tenantId: "tenant-1",
  principalId: "principal-1",
};

function inventory(
  backingState: AuthorizedThreadApplicationState["thread"]["backingState"] = "bound",
): AuthorizedThreadApplicationState {
  return {
    tenantId: scope.tenantId,
    ownerPrincipalId: scope.principalId,
    backendInstanceId: "backend-1",
    backendSessionId: "backend-session-1",
    executionWorkspace: { kind: "direct" },
    thread: {
      id: "thread-1",
      workspaceId: "workspace-1",
      targetId: "target-1",
      title: { text: "Normalized thread" },
      backend: { label: { text: "Pi" }, brand: "pi" },
      backingState,
      inventoryState: "active",
      inventoryRevision: 2,
      threadRevision: 7,
      available: true,
      lastActivityAt: "2026-07-30T10:00:00.000Z",
      stateChangedAt: "2026-07-30T09:00:00.000Z",
      automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
    },
    workspace: {
      id: "workspace-1",
      environmentId: "environment-1",
      projectId: "project-1",
      label: { text: "Sedes" },
      displayPath: { text: "/workspace/sedes" },
      available: true,
    },
    environment: {
      id: "environment-1",
      kind: "local" as const,
      label: { text: "Machine" },
      available: true,
      directoryBrowsing: "available" as const,
    },
    draft: {
      text: "later",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 3,
      updatedAt: "2026-07-30T10:01:00.000Z",
    },
    stashes: [
      {
        id: "stash-1",
        text: "saved",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        createdAt: "2026-07-30T09:30:00.000Z",
      },
    ],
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
      ],
      presentation: { surface: "native", mode: "individual" },
      presentationOptions: [
        { surface: "native", modes: ["progressive", "individual"] },
        { surface: "cli", modes: ["progressive", "individual"] },
      ],
      revision: 0,
    },
    attention: { automationContexts: [],
      unseenCompletion: {
        operationId: "operation-1",
        completedAt: "2026-07-30T09:59:00.000Z",
      },
    },
  };
}

function mutableProviderFeature(
  featureId: string,
): ThreadApplicationPresentation["providerFeatureCapabilities"][number] {
  return {
    ref: { featureId, schemaVersion: 1 },
    revision: 1,
    mutationRevision: 1,
    label: { text: featureId },
    availability: "available",
    operations: [
      {
        actionId: "change",
        label: { text: "Change" },
        effects: {
          application: "write",
          modelUsage: "none",
          external: "none",
        },
        confirmation: "none",
        execution: "inline",
      },
    ],
    presentationSlots: ["thread_details"],
  };
}

const concurrentTuiAndQuietPreference = (
  feature: ProviderFeatureRef,
): ProviderFeatureConcurrency =>
  feature.featureId === "codex.tui"
    ? CONCURRENT_PROVIDER_FEATURE_CONCURRENCY
    : QUIET_THREAD_PROVIDER_FEATURE_CONCURRENCY;

function createService(input?: {
  parkTurnId?: string;
  hasWorkPreventingSettle?: boolean;
  isAutomaticModelRetryPending?: (eventScope: typeof scope, threadId: string) => boolean;
  state?: AuthorizedThreadApplicationState;
  disconnected?: boolean;
  localRename?: boolean;
  runState?:
    | "idle"
    | "failed"
    | "starting"
    | "running"
    | "stopping"
    | "disconnected"
    | "reconciling";
  includeInteraction?: boolean;
  interaction?: BackendInteraction;
  interactionMode?: "interactive" | "read_only";
  actions?: readonly (
    | "rename"
    | "compact"
    | "set_model"
    | "set_thinking_level"
    | "set_tool_access"
  )[];
  steerTarget?: "turn" | "conversation" | null;
  deliveryModes?: readonly ("submit" | "steer")[];
  composerAttachments?: {
    readonly fileStaging: boolean;
    readonly nativeImage: boolean;
  };
  attachmentStagingAvailable?: boolean;
  branchingAvailable?: boolean;
  sourceMustBeIdle?: boolean;
  interactionKinds?: readonly (
    | "choice"
    | "confirmation"
    | "text_input"
    | "editor"
    | "decision"
    | "questionnaire"
  )[];
  modelValue?: string | null;
  settingDescriptors?: ThreadApplicationPresentation["settingDescriptors"];
  automationAllowed?: boolean;
  automationForkDraftOnly?: boolean;
  nextTurnSettingIds?: ThreadApplicationPresentation["nextTurnSettingIds"];
  providerFeatureCapabilities?: ThreadApplicationPresentation["providerFeatureCapabilities"];
  providerFeatureConcurrency?: (
    feature: ProviderFeatureRef,
    actionId: string,
  ) => ProviderFeatureConcurrency;
  queue?: readonly QueuedInputSummary[];
  recovery?: NonNullable<NormalizedThreadSnapshot["recovery"]>;
  exclusivePendingSteer?: boolean;
  uncertainSteer?: boolean;
  mutation?: (
    operation: ThreadApplicationOperation,
  ) => Promise<
    | { readonly status: "queued"; readonly queuedInputId: string }
    | { readonly status: "completed" }
  >;
}) {
  const state = input?.state ?? inventory();
  const getAuthorized = vi.fn(async () => state);
  const capture = vi.fn(async (): Promise<ThreadConversationCapture> =>
    input?.disconnected
      ? { status: "disconnected" as const }
      : {
          status: "connected" as const,
          state: {
            timeline: {
              generation: "generation-1",
              orderedTurnIds: ["turn-1"],
              turnsById: {
                "turn-1": {
                  id: "turn-1",
                  revision: 0,
                  status: "in_progress" as const,
                  orderedItemIds: ["item-1"],
                },
              },
              itemsById: {
                "item-1": {
                  id: "item-1",
                  turnId: "turn-1",
                  kind: "assistant_message" as const,
                  status: "streaming" as const,
                  revision: 0,
                  markdown: { text: "Working" },
                },
              },
              runState: input?.runState ?? ("running" as const),
              ...(input?.runState === "idle" || input?.runState === "failed"
                ? {}
                : { activeTurnId: "turn-1" }),
            },
            backendCapabilities: {
              revision: "backend-capabilities-4",
              actions:
                input?.actions === undefined
                  ? [
                      "rename" as const,
                      "compact" as const,
                      "set_model" as const,
                    ]
                  : [...input.actions],
              deliveryModes:
                input?.deliveryModes === undefined
                  ? ["submit", "steer"]
                  : [...input.deliveryModes],
              steerTarget: input?.steerTarget ?? (input?.deliveryModes?.includes("steer") === false ? null : "turn"),
              composerAttachments: {
                fileStaging: input?.composerAttachments?.fileStaging ?? false,
                nativeImage: input?.composerAttachments?.nativeImage ?? false,
              },
              nonblockingQuestions: false,
              providerOutputArtifacts: { nativeImage: false },
              supportsHistory: true,
              branching:
                input?.branchingAvailable === false
                  ? {
                      availability: "unavailable" as const,
                      reason: { text: "Branching is unavailable." },
                    }
                  : {
                      availability: "available" as const,
                      boundaries: [
                        "latest_completed" as const,
                        "selected_completed_turn" as const,
                      ],
                      method: "provider_native" as const,
                      sourceMustBeIdle: input?.sourceMustBeIdle ?? true,
                      settingsInheritance: "application_applied" as const,
                      fidelity: {
                        instructions: true,
                        messages: true,
                        toolCalls: true,
                        toolResults: true,
                        compaction: true,
                        attachments: true,
                        settings: true,
                        limitations: [],
                      },
                      childIdentity: "application_reserved" as const,
                      creationRecovery: "idempotent" as const,
                    },
              interactionKinds:
                input?.interactionKinds === undefined
                  ? ["choice", "confirmation"]
                  : [...input.interactionKinds],
              usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: ["context" as const],
              effectiveSettings: {},
            },
            usage: {
              context: {
                usedTokens: 25,
                windowTokens: 100,
                percent: 25,
              },
            },
          },
        },
  );
  const list = vi.fn(async () =>
    input?.queue === undefined
      ? [
          {
            id: "queue-1",
            deliveryOperationId: "queue-operation-1",
            resolvedDeliveryMode: "queue" as const,
            sequence: 1,
            origin: "user" as const,
            isHead: true,
            state: "pending" as const,
            preview: { text: "Next request" },
            attachmentCount: 0,
            taskCount: 0,
            createdAt: "2026-07-30T10:02:00.000Z",
          },
        ]
      : [...input.queue],
  );
  const interaction = {
    id: "interaction-1",
    threadId: "thread-1",
    sourceLabel: { text: "Tool" },
    title: { text: "Approve?" },
    kind: "confirmation" as const,
    message: { text: "Allow the operation?" },
    openedAt: "2026-07-30T10:03:00.000Z",
    secret: false,
    destructive: true,
    cancellable: true,
  };
  const mutate = vi.fn(
    async (
      _scope: typeof scope,
      _threadId: string,
      operation: ThreadApplicationOperation,
    ) =>
      input?.mutation?.(operation) ??
      Promise.resolve({ status: "completed" as const }),
  );
  const presentation = async () => ({
    revision: "presentation-2",
    backend: {
      label: { text: "Coding agent" },
      modelLabel: { text: "Model" },
    },
    interactionMode: input?.interactionMode ?? "interactive",
    automationAllowed: input?.automationAllowed,
    automationForkDraftOnly: input?.automationForkDraftOnly,
    nextTurnSettingIds: input?.nextTurnSettingIds,
    providerFeatureCapabilities:
      input?.providerFeatureCapabilities === undefined
        ? []
        : [...input.providerFeatureCapabilities],
    providerFeatureStates: [],
    settings: {
      revision: 4,
      values: [
        {
          id: "model" as const,
          desiredValue:
            input?.modelValue === undefined ? "model-1" : input.modelValue,
          effectiveValue:
            input?.modelValue === undefined ? "model-1" : input.modelValue,
          applicationState: "effective" as const,
        },
      ],
    },
    settingDescriptors: input?.settingDescriptors ?? [
      {
        id: "model" as const,
        label: { text: "Model" },
        requiredForFirstSubmission: true,
        options: [
          {
            value: "model-1",
            label: { text: "Model 1" },
            available: true,
          },
        ],
        available: true,
      },
    ],
    composerCommands: [
      {
        invocation: "/review",
        source: "prompt" as const,
        description: { text: "Review changes" },
      },
    ],
    skills: [],
  });
  const readPresentation = vi.fn(presentation);
  const readCachedPresentation = vi.fn(async () => ({ ...await presentation(), inputTargetAvailable: true }));
  const service = new ThreadApplicationService({
    hasWorkPreventingSettle: () => input?.hasWorkPreventingSettle ?? false,
    usage: { registerVisibleTurns: () => undefined },
    isAutomaticModelRetryPending: input?.isAutomaticModelRetryPending,
    inventory: { getAuthorized },
    conversations: { capture, currentTurnForParking: () => input?.parkTurnId },
    queue: { list, read: vi.fn(async () => { throw new Error("unexpected_queued_input_read"); }) },
    presentation: {
      read: readPresentation,
      readCached: readCachedPresentation,
    },
    recovery: {
      read: async () => input?.recovery,
      hasExclusivePendingSteer: async () => input?.exclusivePendingSteer ?? false,
      canRespondDuringRecovery: async () => input?.uncertainSteer ?? false,
    },
    interactions: {
      listPending: () =>
        input?.includeInteraction === false
          ? []
          : [input?.interaction ?? interaction],
    },
    actionPersistence: new Map([
      [
        state.backendInstanceId,
        {
          ...(input?.localRename ? { persistLocalRename: () => undefined } : {}),
          providerFeatureConcurrency:
            input?.providerFeatureConcurrency ??
            (() => QUIET_THREAD_PROVIDER_FEATURE_CONCURRENCY),
        } as never,
      ],
    ]),
    attachmentDelivery: {
      supports: () => input?.attachmentStagingAvailable ?? false,
    },
    mutations: {
      mutate,
      admitInput: vi.fn(),
      readInputReceipt: vi.fn(),
      readAbandonedInputOperations: vi.fn(),
      inputContext: vi.fn(),
    },
  });
  service.bindHistory({
    operational: (actor) => actor !== undefined,
    window: () => ({ hasOlder: false }),
  });
  return {
    getAuthorized,
    capture,
    list,
    mutate,
    readPresentation,
    readCachedPresentation,
    service,
  };
}

describe("ThreadApplicationService", () => {
  it("joins current descriptors to a direct snapshot only after its source is checked", async () => {
    const current = createService({ runState: "idle" });
    const capture = await current.capture();
    if (capture.status !== "connected") throw new Error("expected actor capture");
    const assertCurrentSummarySource = vi.fn();
    current.capture.mockResolvedValue({ ...capture, assertCurrentSummarySource } as typeof capture);
    const descriptor = { available: true as const, origin: "manual" as const, revision: 2 };
    const read = vi.fn(() => ({ "turn-1": descriptor }));
    current.service.bindTurnSummaryReader(read);
    const snapshot = await current.service.snapshot(scope, "thread-1");
    expect(snapshot.summariesByTurnId).toEqual({ "turn-1": descriptor });
    expect(read).toHaveBeenCalledWith(scope, "thread-1", capture.state.timeline, ["turn-1"]);
    expect(assertCurrentSummarySource.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0]!);

    assertCurrentSummarySource.mockImplementationOnce(() => { throw new Error("superseded capture"); });
    await expect(current.service.snapshot(scope, "thread-1")).rejects.toThrow("superseded capture");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["idle", undefined, "Park", true],
    ["starting", undefined, "Park", false],
    ["running", "turn-1", "Park until done", true],
    ["running", undefined, "Park", true],
    ["stopping", "turn-1", "Park until done", true],
    ["reconciling", undefined, "Park", false],
    ["reconciling", "turn-1", "Park until done", true],
  ] as const)("offers the appropriate Park action while %s with target %s", async (runState, parkTurnId, label, available) => {
    const { service } = createService({ runState, parkTurnId, includeInteraction: false });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.find(operation => operation.id === "park"))
      .toMatchObject({ label: { text: label }, available });
  });

  it.each([
    { inventoryState: "active", runState: "idle", available: true },
    { inventoryState: "parked", runState: "idle", available: true },
    { inventoryState: "active", runState: "running", hasWorkPreventingSettle: true, available: false },
    { inventoryState: "parked", runState: "failed", hasWorkPreventingSettle: true, available: false },
  ] as const)("offers Settle from $inventoryState when $runState according to outstanding work", async row => {
    const state = inventory();
    state.thread.inventoryState = row.inventoryState;
    const { service } = createService({ ...row, state, includeInteraction: false, queue: [] });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.find(operation => operation.id === "settle"))
      .toMatchObject({ label: { text: "Settle" }, available: row.available });
  });

  it("allows Settle on a restored passive transcript without granting provider mutation authority", async () => {
    const { service } = createService({
      runState: "running", includeInteraction: false, queue: [], hasWorkPreventingSettle: false,
      recovery: { kind: "operation_uncertain", operationCategory: "other", diagnostic: { text: "Native restore is uncertain." },
        submissionMayHaveBeenAccepted: false, recoverable: false },
    });
    const restored = await service.snapshot(scope, "thread-1");
    expect(restored.capabilities.operations.find(operation => operation.id === "settle")?.available).toBe(true);
    expect(restored.capabilities.operations.find(operation => operation.id === "compact")?.available).toBe(false);
    expect(restored.recovery?.kind).toBe("operation_uncertain");
  });

  it("changes the capability revision when only a stored Settle blocker changes", async () => {
    const options = { hasWorkPreventingSettle: false, includeInteraction: false, queue: [] };
    const { service } = createService(options);
    const initial = await service.snapshot(scope, "thread-1");
    options.hasWorkPreventingSettle = true;
    const blocked = await service.snapshot(scope, "thread-1");
    expect(blocked.thread.threadRevision).toBe(initial.thread.threadRevision);
    expect(blocked.thread.inventoryRevision).toBe(initial.thread.inventoryRevision);
    expect(blocked.runState).toBe(initial.runState);
    expect(blocked.capabilities.operations.find(operation => operation.id === "settle")?.available).toBe(false);
    expect(blocked.capabilities.revision).not.toBe(initial.capabilities.revision);
    options.hasWorkPreventingSettle = false;
    expect((await service.snapshot(scope, "thread-1")).capabilities.revision).toBe(initial.capabilities.revision);
  });

  it("offers Unsettle even when new outstanding work would block Settle", async () => {
    const state = inventory();
    state.thread.inventoryState = "settled";
    const { service } = createService({ state, runState: "running", hasWorkPreventingSettle: true });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.find(operation => operation.id === "unsettle"))
      .toMatchObject({ label: { text: "Unsettle" }, available: true });
  });

  it("restores failed run state and removes Stop through an authoritative replacement after retry cancellation", async () => {
    let pending = true;
    const current = createService({ runState: "failed", includeInteraction: false, isAutomaticModelRetryPending: () => pending });
    const captured = await current.capture();
    if (captured.status !== "connected") throw new Error("fixture");
    const hub = new ThreadEventHub();
    const client = new NormalizedThreadStore();
    const results: string[] = [];
    const subscription = hub.subscribe(event => results.push(client.apply(event).kind));
    const binding = new ConversationEventBridge(new ThreadEventPresentation(current.service), () => undefined).bind({
      scope, applicationThreadId: "thread-1", hub,
      actor: { subscribe(listener) { listener({ type: "projection_replaced", state: captured.state }); return () => undefined; } },
      captureAuthoritativeState: async () => captured.state,
    });
    try {
      await binding.ready;
      expect(client.state.snapshot?.runState).toBe("starting");
      pending = false;
      await binding.publishAuthoritativeReplacement();
      expect(client.state.snapshot?.runState).toBe("failed");
      expect(client.state.snapshot?.capabilities.operations.find(operation => operation.id === "interrupt")?.available).toBe(false);
      expect(captured.state.timeline.runState).toBe("failed");
      expect(results).not.toContain("resnapshot_required");
    } finally { subscription.close(); await binding.release(); }
  });

  it("presents a scheduled model retry as starting with Stop while retaining failed provider state", async () => {
    let pending = true;
    const retryPending = vi.fn(() => pending);
    const current = createService({ runState: "failed", includeInteraction: false, isAutomaticModelRetryPending: retryPending });
    const capture = await current.capture();
    if (capture.status !== "connected") throw new Error("fixture");
    const retrying = await current.service.snapshotFromActorCapture(scope, "thread-1", capture.state);
    expect(retrying.runState).toBe("starting");
    expect(retrying.thread.runState).toBe("starting");
    expect(retrying.capabilities.runState).toBe("starting");
    expect(retrying.capabilities.operations.find(operation => operation.id === "interrupt")?.available).toBe(true);
    expect(retrying.capabilities.deliveryModes.find(mode => mode.id === "submit")?.available).toBe(true);
    expect(capture.state.timeline.runState).toBe("failed");
    expect(retryPending).toHaveBeenCalledWith(scope, "thread-1");
    pending = false;
    const exhausted = await current.service.snapshotFromActorCapture(scope, "thread-1", capture.state);
    expect(exhausted.runState).toBe("failed");
    expect(exhausted.capabilities.operations.find(operation => operation.id === "interrupt")?.available).toBe(false);
    expect(exhausted.capabilities.revision).not.toBe(retrying.capabilities.revision);
  });

  it.each(["disconnected", "reconciling"] as const)("allows an archive check from a %s header with no known work", async runState => {
    const snapshot = await createService({ runState, queue: [], includeInteraction: false }).service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.find(operation => operation.id === "archive")?.available).toBe(true);
    const blocked = await createService({ runState, queue: [], includeInteraction: true }).service.snapshot(scope, "thread-1");
    expect(blocked.capabilities.operations.find(operation => operation.id === "archive")?.available).toBe(false);
  });

  it("keeps settled settings and inventory controls available throughout the retry delay", async () => {
    const options = {
      runState: "failed" as const, queue: [], includeInteraction: false,
      nextTurnSettingIds: ["model"] as const,
      providerFeatureCapabilities: [mutableProviderFeature("test.preference")],
    };
    const ordinary = await createService(options).service.snapshot(scope, "thread-1");
    const pending = await createService({ ...options, isAutomaticModelRetryPending: () => true, hasWorkPreventingSettle: true })
      .service.snapshot(scope, "thread-1");
    expect(pending.runState).toBe("starting");
    expect(pending.capabilities.settings).toEqual(ordinary.capabilities.settings);
    expect(pending.capabilities.settings.find(setting => setting.id === "model")?.available).toBe(true);
    expect(pending.capabilities.providerFeatures).toEqual(ordinary.capabilities.providerFeatures);
    expect(pending.capabilities.providerFeatures[0]?.availability).toBe("available");
    expect(pending.forkSource).toEqual(ordinary.forkSource);
    for (const id of ["archive", "park", "snooze", "compact", "attach_automation"] as const) {
      expect(pending.capabilities.operations.find(operation => operation.id === id)?.available).toBe(true);
    }
    expect(ordinary.capabilities.operations.find(operation => operation.id === "settle")?.available).toBe(true);
    expect(pending.capabilities.operations.find(operation => operation.id === "settle")?.available).toBe(false);
    expect(pending.capabilities.operations.filter(operation => operation.id !== "interrupt" && operation.id !== "settle"))
      .toEqual(ordinary.capabilities.operations.filter(operation => operation.id !== "interrupt" && operation.id !== "settle"));

    const starting = await createService({ ...options, runState: "starting" }).service.snapshot(scope, "thread-1");
    expect(starting.capabilities.settings.find(setting => setting.id === "model")?.available).toBe(false);
    expect(starting.capabilities.operations.find(operation => operation.id === "archive")?.available).toBe(false);
    expect(starting.capabilities.providerFeatures[0]?.availability).toBe("read_only");
    expect(starting.capabilities.revision).not.toBe(pending.capabilities.revision);
  });

  it.each(["idle", "running", "disconnected"] as const)("does not overlay %s with pending retry state", async runState => {
    const retryPending = vi.fn(() => true);
    const current = createService({ runState, includeInteraction: false, isAutomaticModelRetryPending: retryPending });
    expect((await current.service.snapshot(scope, "thread-1")).runState).toBe(runState);
    expect(retryPending).not.toHaveBeenCalled();
  });

  it("fits optional pages and rejects mandatory data that leaves no room for summary descriptors", async () => {
    const state = { ...inventory(), stashes: Array.from({ length: 120 }, (_, index) => ({
      id: `padding-${index}`, text: "s".repeat(200_000), contextExcerpts: [], attachments: [], taskReferences: [],
      createdAt: "2026-10-11T00:00:00.000Z",
    })) };
    const current = createService({ state });
    const capture = await current.capture();
    if (capture.status !== "connected") throw new Error("fixture");
    const baseline = await current.service.snapshotFromActorCapture(scope, "thread-1", capture.state);
    const original = capture.state.timeline.itemsById["item-1"]!;
    if (original.kind !== "assistant_message") throw new Error("fixture");
    const native = { ...original, markdown: { text: original.markdown.text +
      "x".repeat(MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES - 100 - serializedUtf8Bytes(baseline)) } };
    const page = { id: "page-preview", turnId: "turn-1", revision: 0, kind: "page" as const, status: "completed" as const, page: {
      pageId: "22222222-2222-4222-8222-222222222222", threadId: "thread-1", revision: 1, title: "Preview", viewport: {},
      createdAt: "2026-10-11T00:00:00.000Z", sha256: "a".repeat(64), byteSize: 123,
    } };
    const result = await current.service.snapshotFromActorCapture(scope, "thread-1", { ...capture.state, timeline: {
      ...capture.state.timeline,
      turnsById: { "turn-1": { ...capture.state.timeline.turnsById["turn-1"]!, revision: 1, orderedItemIds: [native.id, page.id] } },
      itemsById: { [native.id]: native, [page.id]: page },
    } });
    expect(result.itemsById[page.id]).toBeUndefined();
    expect(result.itemsById[native.id]).toEqual(native);
    expect(result.turnsById["turn-1"]).toMatchObject({ revision: 0, orderedItemIds: [native.id] });
    expect(serializedUtf8Bytes(result)).toBe(MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES - 100);

    // The native window itself still fits. Its mandatory future descriptor does not.
    const exact = { ...native, markdown: { text: native.markdown.text + "x".repeat(100) } };
    current.capture.mockResolvedValue({
      ...capture,
      state: { ...capture.state, timeline: { ...capture.state.timeline, itemsById: { [exact.id]: exact } } },
    });
    await expect(current.service.snapshot(scope, "thread-1")).rejects.toMatchObject({
      code: "thread_payload_too_large",
      retryable: false,
    });
  });

  it("reads saved agent-tool policy and location without consulting a bound provider", async () => {
    const state = inventory();
    const current = createService({ state, disconnected: true });

    await expect(current.service.retainedOverlay(scope, "thread-1"))
      .resolves.toEqual({ agentTools: state.agentTools, workspace: state.workspace, settleAvailable: true });

    expect(current.getAuthorized).toHaveBeenCalledWith(scope, "thread-1");
    expect(current.capture).not.toHaveBeenCalled();
    expect(current.readPresentation).not.toHaveBeenCalled();
    expect(current.readCachedPresentation).not.toHaveBeenCalled();
  });

  it.each([
    { tenantId: "another-tenant" },
    { ownerPrincipalId: "another-principal" },
  ])("rejects a saved policy outside the requested scope: %j", async (owner) => {
    const current = createService({ state: { ...inventory(), ...owner } });

    await expect(current.service.retainedOverlay(scope, "thread-1"))
      .rejects.toThrow("thread_application_scope_mismatch");
    expect(current.capture).not.toHaveBeenCalled();
  });

  it("exposes reconciliation for an uncertain queue without a thread recovery receipt", async () => {
    const queued = {
      id: "uncertain-head", sequence: 1, state: "uncertain", isHead: true,
      origin: "user", resolvedDeliveryMode: "submit", deliveryMode: "submit", deliveryOperationId: "submission-1",
      preview: { text: "Earlier input" }, attachmentCount: 0, taskCount: 0,
      createdAt: "2026-09-17T20:32:52.000Z",
    } as const;
    const { service } = createService({ runState: "idle", queue: [queued] });
    const result = await service.snapshot(scope, "thread-1");
    expect(result.recovery).toBeUndefined();
    expect(result.capabilities.operations.find(({ id }) => id === "recover_uncertain")).toMatchObject({ available: true });
    const cleared = await createService({ runState: "idle", queue: [] }).service.snapshot(scope, "thread-1");
    expect(cleared.capabilities.operations.find(({ id }) => id === "recover_uncertain")).toMatchObject({ available: true });
  });

  it("keeps transcript capture readable while an unavailable project disables new work", async () => {
    const state = inventory();
    const current = createService({ state: { ...state, workspace: { ...state.workspace, available: false } } });
    const snapshot = await current.service.snapshot(scope, "thread-1");
    expect(current.capture).toHaveBeenCalledOnce();
    expect(snapshot.workspace.available).toBe(false);
    expect(snapshot.thread.inventoryState).toBe("active");
    expect(snapshot.capabilities.deliveryModes.every(mode => !mode.available)).toBe(true);
    expect(snapshot.capabilities.automation.available).toBe(false);
    expect(snapshot.capabilities.operations.find(operation => operation.id === "rename")?.available).toBe(false);
    expect(snapshot.forkSource.selectedCompletedTurn.available).toBe(false);
  });

  it("withholds native image capability when attachment staging is unavailable", async () => {
    const unavailable = createService({
      runState: "idle",
      queue: [],
      composerAttachments: { fileStaging: true, nativeImage: true },
      attachmentStagingAvailable: false,
    });

    const snapshot = await unavailable.service.snapshot(scope, "thread-1");

    expect(snapshot.capabilities.composerAttachments).toMatchObject({
      fileStaging: { availability: "unavailable" },
      nativeImage: { availability: "unavailable" },
    });
  });

  it("keeps Steer, Queue, and idle Send available while queue-owned Steers await materialization", async () => {
    const awaiting = (id: string, sequence: number) => ({
      id, sequence, state: "dispatching", isHead: sequence === 1,
      origin: "user", requestedDeliveryMode: "steer", resolvedDeliveryMode: "steer",
      deliveryMode: "steer", deliveryOperationId: `${id}-operation`,
      preview: { text: `Steer ${sequence}` }, attachmentCount: 0, taskCount: 0,
      createdAt: "2026-09-26T20:32:52.000Z",
    } as const);
    const queue = [awaiting("steer-1", 1), awaiting("steer-2", 2), awaiting("steer-3", 3)];
    const running = await createService({
      runState: "running",
      includeInteraction: false,
      deliveryModes: ["submit", "steer"],
      steerTarget: "turn",
      queue,
    }).service.snapshot(scope, "thread-1");
    expect(
      running.capabilities.deliveryModes.map(({ id, available }) => [id, available]),
    ).toEqual([["submit", false], ["steer", true], ["queue", true]]);
    const idle = await createService({
      runState: "idle",
      includeInteraction: false,
      deliveryModes: ["submit", "steer"],
      steerTarget: "conversation",
      queue,
    }).service.snapshot(scope, "thread-1");
    // An idle Send is admitted as queue work behind the unconfirmed Steers,
    // which may start the next turn themselves; it never races ahead of them.
    expect(
      idle.capabilities.deliveryModes.find(({ id }) => id === "submit"),
    ).toMatchObject({ available: true });
  });

  it("keeps the exclusive barrier of a legacy draft-source Steer awaiting materialization", async () => {
    const base = createService({
      runState: "running",
      includeInteraction: false,
      deliveryModes: ["submit", "steer"],
      steerTarget: "turn",
    });
    const pending = createService({
      runState: "running",
      includeInteraction: false,
      deliveryModes: ["submit", "steer"],
      steerTarget: "turn",
      exclusivePendingSteer: true,
    });

    const [baseSnapshot, pendingSnapshot] = await Promise.all([
      base.service.snapshot(scope, "thread-1"),
      pending.service.snapshot(scope, "thread-1"),
    ]);

    expect(
      pendingSnapshot.capabilities.deliveryModes.find(
        ({ id }) => id === "steer",
      ),
    ).toMatchObject({
      available: false,
      unavailableReason: {
        text: "Wait for the previous steering input to appear before steering again.",
      },
    });
    expect(
      pendingSnapshot.capabilities.deliveryModes.every(
        ({ available }) => !available,
      ),
    ).toBe(true);
    expect(
      pendingSnapshot.capabilities.deliveryModes.find(
        ({ id }) => id === "queue",
      ),
    ).toMatchObject({
      available: false,
      unavailableReason: {
        text: "Wait for the previous steering input to appear before queueing more input.",
      },
    });
    expect(pendingSnapshot.capabilities.revision).not.toBe(
      baseSnapshot.capabilities.revision,
    );
  });

  it("uses only cached durable presentation for application-state captures", async () => {
    const bound = createService({ runState: "idle", queue: [] });
    const captured = await bound.capture();
    if (captured.status !== "connected") {
      throw new Error("expected connected actor capture");
    }
    const base = inventory();
    const unbound = createService({
      runState: "idle",
      queue: [],
      state: {
        ...base,
        thread: { ...base.thread, backingState: "unbound" },
      },
    });

    await unbound.service.applicationState(scope, "thread-1");
    await bound.service.applicationStateFromActorCapture(
      scope,
      "thread-1",
      captured.state,
    );

    expect(unbound.capture).not.toHaveBeenCalled();
    expect(unbound.readPresentation).not.toHaveBeenCalled();
    expect(bound.readPresentation).not.toHaveBeenCalled();
    expect(unbound.readCachedPresentation).toHaveBeenCalledOnce();
    expect(bound.readCachedPresentation).toHaveBeenCalledOnce();
  });

  it("uses cached presentation throughout archived reads and refreshes it after restore", async () => {
    const active = inventory();
    const current = createService({
      state: { ...active, thread: { ...active.thread, inventoryState: "archived" } },
      runState: "idle", queue: [], includeInteraction: false,
    });
    const captured = await current.capture();
    if (captured.status !== "connected") throw new Error("expected connected actor capture");
    current.capture.mockClear();
    const freshPresentation = current.readPresentation.getMockImplementation()!;
    current.readPresentation.mockRejectedValue(new Error("Archived reads must not load a provider catalog."));

    const snapshot = await current.service.snapshot(scope, "thread-1");
    await current.service.prepareSnapshotFromActorCapture(scope, "thread-1", captured.state);
    const actorSnapshot = await current.service.snapshotFromActorCapture(scope, "thread-1", captured.state);
    const targeted = await current.service.capabilitiesAndProviderFeaturesFromActorCapture(scope, "thread-1", captured.state);
    const fork = await current.service.forkSourceFromActorCapture(scope, "thread-1", captured.state);
    await expect(current.service.skills(scope, "thread-1", { refresh: true })).resolves.toEqual({ skills: [] });

    expect(snapshot.thread.inventoryState).toBe("archived");
    expect(snapshot.orderedTurnIds).toEqual(["turn-1"]);
    expect(snapshot.itemsById["item-1"]).toMatchObject({ markdown: { text: "Working" } });
    expect(actorSnapshot).toEqual(snapshot);
    expect(targeted.capabilities).toEqual(snapshot.capabilities);
    expect(snapshot.capabilities.deliveryModes.every(({ available }) => !available)).toBe(true);
    expect(fork).toEqual(snapshot.forkSource);
    expect(fork.selectedCompletedTurn).toEqual({
      available: false, unavailableReason: { text: "Archived threads cannot be forked." },
    });
    expect(current.capture).toHaveBeenCalledOnce();
    expect(current.readPresentation).not.toHaveBeenCalled();
    expect(current.readCachedPresentation).toHaveBeenCalledTimes(5);

    current.getAuthorized.mockResolvedValue(active);
    current.readPresentation.mockImplementation(freshPresentation);
    const restored = await current.service.snapshot(scope, "thread-1");
    await current.service.prepareSnapshotFromActorCapture(scope, "thread-1", captured.state);
    await current.service.snapshotFromActorCapture(scope, "thread-1", captured.state);
    await current.service.capabilitiesAndProviderFeaturesFromActorCapture(scope, "thread-1", captured.state);
    await current.service.forkSourceFromActorCapture(scope, "thread-1", captured.state);
    await current.service.skills(scope, "thread-1", { refresh: false });
    expect(restored.thread.inventoryState).toBe("active");
    expect(restored.capabilities.deliveryModes).toContainEqual(expect.objectContaining({ id: "submit", available: true }));
    expect(current.readPresentation).toHaveBeenCalledTimes(5);
    expect(current.readCachedPresentation).toHaveBeenCalledTimes(6);
  });

  it.each([false, true])("refreshes active skill reads only for explicit picker intent %s", async (refresh) => {
    const current = createService({ runState: "idle", queue: [] });
    await current.service.skills(scope, "thread-1", { refresh });
    expect(current.readPresentation).toHaveBeenCalledExactlyOnceWith(scope, "thread-1", undefined,
      refresh ? { catalogPurpose: "skill_picker" } : undefined);
    expect(current.readCachedPresentation).not.toHaveBeenCalled();
    expect(current.capture).not.toHaveBeenCalled();
  });

  it("renders an archived SSE baseline using only cached presentation", async () => {
    const active = inventory();
    const current = createService({
      state: { ...active, thread: { ...active.thread, inventoryState: "archived" } },
      runState: "idle", queue: [], includeInteraction: false,
    });
    const captured = await current.capture();
    if (captured.status !== "connected") throw new Error("expected connected actor capture");
    current.capture.mockClear();
    current.readPresentation.mockRejectedValue(new Error("Archived streams must not load a provider catalog."));
    const hub = new ThreadEventHub();
    const client = new NormalizedThreadStore();
    const subscription = hub.subscribe(event => {
      expect(client.apply(event).kind).not.toBe("resnapshot_required");
    });
    const onFailure = vi.fn();
    const binding = new ConversationEventBridge(new ThreadEventPresentation(current.service), () => undefined).bind({
      scope, applicationThreadId: "thread-1", hub,
      actor: {
        subscribe(listener) {
          listener({ type: "projection_replaced", state: captured.state });
          return () => undefined;
        },
      },
      captureAuthoritativeState: async () => captured.state,
      onFailure,
    });
    try {
      await binding.ready;
      client.confirmReplayCaughtUp();
      expect(client.state.authoritative).toBe(true);
      expect(client.state.snapshot?.thread.inventoryState).toBe("archived");
      expect(client.state.snapshot?.itemsById["item-1"]).toMatchObject({ markdown: { text: "Working" } });
      expect(client.state.snapshot?.capabilities.deliveryModes.every(({ available }) => !available)).toBe(true);
      expect(current.readCachedPresentation).toHaveBeenCalledOnce();
      expect(current.readPresentation).not.toHaveBeenCalled();
      expect(current.capture).not.toHaveBeenCalled();
      expect(onFailure).not.toHaveBeenCalled();
    } finally { subscription.close(); await binding.release(); }
  });

  it.each(["active", "archived"] as const)("composes a provider-free disconnected snapshot for %s inventory", async (inventoryState) => {
    const state = inventory();
    const current = createService({
      state: { ...state, thread: { ...state.thread, inventoryState } },
      includeInteraction: false,
    });
    current.capture.mockRejectedValue(new Error("Disconnected publication must not reacquire the actor."));
    current.readPresentation.mockRejectedValue(new Error("Disconnected publication must not load a provider catalog."));

    const snapshot = await current.service.disconnectedSnapshot(scope, "thread-1");
    expect(snapshot.thread.inventoryState).toBe(inventoryState);
    expect(snapshot.runState).toBe("disconnected");
    expect(snapshot.orderedTurnIds).toEqual([]);
    expect(snapshot.draft).toEqual(state.draft);
    expect(snapshot.capabilities.deliveryModes.every(({ available }) => !available)).toBe(true);
    expect(current.capture).not.toHaveBeenCalled();
    expect(current.readPresentation).not.toHaveBeenCalled();
    expect(current.readCachedPresentation).toHaveBeenCalledOnce();
  });

  it("authorizes disconnected publication before consulting cached presentation", async () => {
    const current = createService({ state: { ...inventory(), ownerPrincipalId: "other-owner" } });
    await expect(current.service.disconnectedSnapshot(scope, "thread-1")).rejects.toThrow("thread_application_scope_mismatch");
    expect(current.capture).not.toHaveBeenCalled();
    expect(current.readPresentation).not.toHaveBeenCalled();
    expect(current.readCachedPresentation).not.toHaveBeenCalled();
  });

  for (const replacement of ["actor event", "authoritative request"] as const) {
    it.each(["created", "acknowledged"] as const)(
      `publishes %s attention and drains the publisher during stalled ${replacement} catalog preparation`,
      async (transition) => {
        const completion = {
      automationContexts: [],
          unseenCompletion: {
            operationId: "completion-operation",
            completedAt: "2026-10-02T16:54:42.808Z",
          },
        };
        const durable = {
          ...inventory(),
          attention: transition === "created" ? { automationContexts: [] } : completion,
        };
        const current = createService({
          state: durable,
          runState: "idle",
          includeInteraction: false,
          queue: [],
        });
        const captured = await current.capture();
        if (captured.status !== "connected") throw new Error("fixture disconnected");
        let actorState = captured.state;
        let listener!: ConversationActorListener;
        const actor = {
          subscribe(next: ConversationActorListener) {
            listener = next;
            next({ type: "projection_replaced", state: actorState });
            return () => undefined;
          },
          get timeline() { return actorState.timeline; },
          closed: false,
          canEvict: true,
          canAutomaticallyEvict: true,
          automaticEviction: "requires_quiescence",
          peekSnapshotState: () => actorState,
          captureSnapshotState: async () => actorState,
          ensureProjectionCurrent: async () => undefined,
        } as unknown as ConversationActor;
        const coordinator = new ThreadRuntimeCoordinator({
          actors: {
            acquire: async () => ({ actor, release: () => undefined }),
            acquireExistingControl: () => undefined,
            captureUnprojectedGeneration: () => undefined,
            runWithRuntimesStopped: async () => { throw new Error("unexpected stop"); },
            runWithRuntimeRetired: async () => { throw new Error("unexpected retirement"); },
          },
          targets: {
            resolve: async () => ({
              binding: { executionEnvironmentId: "environment-1" },
            }) as AcquireConversationActorInput,
          },
          bridge: new ConversationEventBridge(
            new ThreadEventPresentation(current.service), () => undefined,
          ),
          interactions: {
            bind: () => ({
              publishPending: () => undefined,
              release: async () => undefined,
              detach: () => undefined,
            }),
          } as never,
          hubs: new ScopedThreadEventHubRegistry(),
          retentionMilliseconds: 60_000,
        });
        const publisher = new ThreadSnapshotPublisher(
          { getTarget: () => ({ backingState: "bound" }) } as never,
          current.service,
          coordinator,
        );
        let releaseCatalog!: () => void;
        const catalogGate = new Promise<void>((resolve) => { releaseCatalog = resolve; });
        let catalogStarted!: () => void;
        const started = new Promise<void>((resolve) => { catalogStarted = resolve; });
        try {
          const runtime = await coordinator.acquire(scope, "thread-1");
          const stalePresentation = await current.readPresentation();
          current.readPresentation.mockClear();
          current.readCachedPresentation.mockClear();
          current.readPresentation.mockImplementationOnce(async () => {
            catalogStarted();
            await catalogGate;
            return stalePresentation;
          });
          actorState = {
            ...actorState,
            timeline: { ...actorState.timeline, generation: "replacement-generation" },
          };
          const replacing = replacement === "authoritative request"
            ? runtime.publishAuthoritativeReplacement()
            : undefined;
          if (replacement === "actor event") {
            listener({ type: "projection_replaced", state: actorState });
          }
          await started;
          const attention = transition === "created" ? completion : { automationContexts: [] };
          current.getAuthorized.mockResolvedValue({ ...durable, attention });
          publisher.schedule(scope, "thread-1");
          let publisherClosed = false;
          const closing = publisher.close().then(() => { publisherClosed = true; });
          // Closing must finish while the provider read remains stalled.
          await vi.waitFor(() => expect(publisherClosed).toBe(true));
          await closing;
          expect(runtime.hub.snapshot?.attention).toEqual(attention);
          expect(current.readCachedPresentation).toHaveBeenCalledOnce();

          releaseCatalog();
          await replacing;
          await vi.waitFor(() =>
            expect(runtime.hub.projectionGeneration).toBe("replacement-generation"),
          );
          expect(runtime.hub.currentCheckpoint()?.snapshot.attention).toEqual(attention);
          expect(current.readPresentation).toHaveBeenCalledOnce();
          expect(current.readCachedPresentation).toHaveBeenCalledTimes(2);
          runtime.release();
        } finally {
          releaseCatalog();
          await coordinator.closeForShutdown();
          await publisher.close();
        }
      },
    );
  }

  it("composes targeted capabilities and fork state identically to the actor snapshot", async () => {
    const current = createService({ runState: "idle", queue: [] });
    const captured = await current.capture();
    if (captured.status !== "connected") {
      throw new Error("expected connected actor capture");
    }
    const snapshot = await current.service.snapshotFromActorCapture(
      scope,
      "thread-1",
      captured.state,
    );
    expect(snapshot.backendSessionId).toBe("backend-session-1");
    expect(snapshot.agentTools).toEqual(inventory().agentTools);

    const targeted =
      await current.service.capabilitiesAndProviderFeaturesFromActorCapture(
        scope,
        "thread-1",
        captured.state,
      );
    expect(targeted.capabilities).toEqual(snapshot.capabilities);
    expect(targeted.providerFeatures).toEqual(snapshot.providerFeatures);
    await expect(
      current.service.forkSourceFromActorCapture(
        scope,
        "thread-1",
        captured.state,
      ),
    ).resolves.toEqual(snapshot.forkSource);
  });

  it("keeps fork creation unavailable while source work is queued", async () => {
    const queued = await createService({ runState: "idle" }).service.snapshot(
      scope,
      "thread-1",
    );
    expect(queued.forkSource).toEqual({
      selectedCompletedTurn: {
        available: false,
        unavailableReason: {
          text: "Resolve or cancel queued source work before forking.",
        },
      },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: {
          text: "Resolve or cancel queued source work before forking.",
        },
      },
    });

    const clear = await createService({
      runState: "idle",
      queue: [],
    }).service.snapshot(scope, "thread-1");
    expect(clear.forkSource).toEqual({
      selectedCompletedTurn: { available: true },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: {
          text: "This backend cannot fork its latest provider snapshot.",
        },
      },
    });
  });

  it("keeps active-source historical forking capability-aware", async () => {
    const supported = await createService({
      runState: "running",
      queue: [],
      sourceMustBeIdle: false,
    }).service.snapshot(scope, "thread-1");
    expect(supported.forkSource).toEqual({
      selectedCompletedTurn: { available: true },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: {
          text: "This backend cannot fork its latest provider snapshot.",
        },
      },
    });

    const idleOnly = await createService({
      runState: "running",
      queue: [],
      sourceMustBeIdle: true,
    }).service.snapshot(scope, "thread-1");
    expect(idleOnly.forkSource).toEqual({
      selectedCompletedTurn: {
        available: false,
        unavailableReason: {
          text: "The source thread must be idle before it can be forked.",
        },
      },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: {
          text: "This backend cannot fork its latest provider snapshot.",
        },
      },
    });

    const reconciling = await createService({
      runState: "reconciling",
      queue: [],
      sourceMustBeIdle: false,
    }).service.snapshot(scope, "thread-1");
    expect(reconciling.forkSource).toEqual({
      selectedCompletedTurn: {
        available: false,
        unavailableReason: {
          text: "The source thread must be idle before it can be forked.",
        },
      },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: {
          text: "This backend cannot fork its latest provider snapshot.",
        },
      },
    });
  });

  it("composes a complete normalized snapshot from scoped durable and actor state", async () => {
    const { service } = createService();
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(snapshot).toMatchObject({
      thread: {
        id: "thread-1",
        runState: "waiting_for_approval",
        queuedInputCount: 1,
      },
      runState: "waiting_for_approval",
      activeTurnId: "turn-1",
      orderedTurnIds: ["turn-1"],
      queue: [{ id: "queue-1", state: "pending" }],
      settings: { revision: 4 },
      usage: { context: { usedTokens: 25, windowTokens: 100 } },
      interactions: [{ id: "interaction-1", kind: "confirmation" }],
      attention: { automationContexts: [],
        unseenCompletion: { operationId: "operation-1" },
      },
    });
    expect(snapshot.capabilities).toMatchObject({
      backend: { label: { text: "Coding agent" } },
      runState: "waiting_for_approval",
      history: { available: true, paginated: true },
      automation: { canCloneOnRun: true },
    });
    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "steer"),
    ).toMatchObject({
      available: false,
      unavailableReason: {
        text: "The active backend turn cannot be steered.",
      },
    });
    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "queue"),
    ).toMatchObject({ available: true });
    expect(
      snapshot.capabilities.operations.find(({ id }) => id === "interrupt"),
    ).toMatchObject({
      available: true,
      label: { text: "Stop" },
    });
    expect(snapshot.capabilities.settings).toEqual([
      expect.objectContaining({ id: "model", available: false }),
    ]);
    expect(snapshot.composerCommands).toEqual([
      expect.objectContaining({ invocation: "/review" }),
    ]);
    expect(snapshot.history).toEqual({ hasOlder: false });
    expect(
      snapshot.capabilities.interactions.find(
        ({ kind }) => kind === "text_input",
      ),
    ).toBeUndefined();
  });

  it("preserves the backend's specific reason for an unavailable setting", async () => {
    const { service } = createService({
      runState: "idle",
      queue: [],
      settingDescriptors: [{
        id: "model",
        label: { text: "Model" },
        available: false,
        requiredForFirstSubmission: true,
        unavailableReason: { text: "Refreshing the model catalog." },
        options: [],
      }],
    });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.settings).toEqual([
      expect.objectContaining({
        id: "model",
        available: false,
        unavailableReason: { text: "Refreshing the model catalog." },
      }),
    ]);
  });

  it("does not acquire a backend conversation for a server-side draft", async () => {
    const { service, capture } = createService({
      state: inventory("unbound"),
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(capture).not.toHaveBeenCalled();
    expect(snapshot).toMatchObject({
      runState: "idle",
      orderedTurnIds: [],
      usage: {},
      interactions: [{ id: "interaction-1" }],
    });
    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "submit"),
    ).toMatchObject({ available: true });
    expect(snapshot.capabilities.settings).toEqual([
      expect.objectContaining({ id: "model", available: true }),
    ]);
    expect(snapshot.capabilities.automation).toMatchObject({
      available: true,
      canAttach: true,
    });
    expect(snapshot.capabilities.history.available).toBe(false);
  });

  it("offers Fork from a draft while disclosing a backend without native forks", async () => {
    const { service } = createService({ state: inventory("unbound"), automationForkDraftOnly: true });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.automation).toMatchObject({ canCloneOnRun: true, forkDraftOnly: true });
    const native = createService({ state: inventory("unbound") });
    expect((await native.service.snapshot(scope, "thread-1")).capabilities.automation.forkDraftOnly).toBeUndefined();
  });

  it("keeps Add automation available when other schedules already exist", async () => {
    const state = inventory();
    const { service } = createService({ runState: "idle", includeInteraction: false, queue: [], state: { ...state, thread: { ...state.thread, automations: { ...state.thread.automations, totalCount: 2, enabledCount: 2 } } } });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.automation.canAttach).toBe(true);
    expect(snapshot.capabilities.operations).toContainEqual(expect.objectContaining({ id: "attach_automation", available: true }));
  });

  it("requires an available explicit model before a server-side draft can send", async () => {
    const { service } = createService({
      state: inventory("unbound"),
      modelValue: null,
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "submit"),
    ).toMatchObject({
      available: false,
      unavailableReason: {
        text: "Choose the required thread settings before sending.",
      },
    });
  });

  it("requires resolved desired settings before a bound idle thread can send", async () => {
    const { service } = createService({
      runState: "idle",
      modelValue: null,
      queue: [],
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "submit"),
    ).toMatchObject({
      available: false,
      unavailableReason: {
        text: "Choose the required thread settings before sending.",
      },
    });
  });

  it("requires resolved desired settings before a bound active thread can queue input", async () => {
    const { service } = createService({
      runState: "running",
      modelValue: null,
      queue: [],
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "queue"),
    ).toMatchObject({
      available: false,
      unavailableReason: {
        text: "Choose the required thread settings before queueing input.",
      },
    });
  });

  it.each([
    {
      queueState: "failed" as const,
      settingsAvailable: true,
      featureAvailability: "available",
    },
    {
      queueState: "pending" as const,
      settingsAvailable: false,
      featureAvailability: "read_only",
    },
  ])(
    "treats a $queueState queue row correctly when deriving next-turn mutability",
    async ({ queueState, settingsAvailable, featureAvailability }) => {
      const { service } = createService({
        runState: "idle",
        queue: [
          {
            id: "queue-1",
            deliveryOperationId: "queue-operation-1",
            resolvedDeliveryMode: "queue" as const,
            sequence: 1,
            origin: "user" as const,
            isHead: true,
            state: queueState,
            preview: { text: "Next request" },
            attachmentCount: 0,
            taskCount: 0,
            createdAt: "2026-07-30T10:02:00.000Z",
            ...(queueState === "failed"
              ? { diagnostic: { text: "Dispatch was rejected." } }
              : {}),
          },
        ],
        nextTurnSettingIds: ["model"],
        providerFeatureCapabilities: [
          {
            ref: { featureId: "test.preference", schemaVersion: 1 },
            revision: 1,
            mutationRevision: 1,
            label: { text: "Preference" },
            availability: "available",
            operations: [
              {
                actionId: "set",
                label: { text: "Set" },
                effects: {
                  application: "write",
                  modelUsage: "none",
                  external: "none",
                },
                confirmation: "none",
                execution: "inline",
              },
            ],
            presentationSlots: ["thread_details"],
          },
        ],
      });
      const snapshot = await service.snapshot(scope, "thread-1");

      expect(
        snapshot.capabilities.settings.find(({ id }) => id === "model"),
      ).toMatchObject({ available: settingsAvailable });
      expect(snapshot.capabilities.providerFeatures).toEqual([
        expect.objectContaining({ availability: featureAvailability }),
      ]);
    },
  );

  it("does not let concurrent disposition override recovery, archive, or application availability", async () => {
    const ordinary = inventory();
    const cases = [
      {
        name: "recovery",
        recovery: {
          kind: "operation_uncertain" as const,
          operationCategory: "other" as const,
          diagnostic: { text: "The mutation outcome is uncertain." },
          submissionMayHaveBeenAccepted: false,
          recoverable: false,
        },
      },
      {
        name: "archive",
        state: {
          ...ordinary,
          thread: { ...ordinary.thread, inventoryState: "archived" as const },
        },
      },
      {
        name: "application availability",
        state: {
          ...ordinary,
          thread: { ...ordinary.thread, available: false },
        },
      },
    ];

    for (const current of cases) {
      const snapshot = await createService({
        runState: "idle",
        includeInteraction: false,
        queue: [],
        ...(current.state ? { state: current.state } : {}),
        ...(current.recovery ? { recovery: current.recovery } : {}),
        providerFeatureCapabilities: [mutableProviderFeature("codex.tui")],
        providerFeatureConcurrency: concurrentTuiAndQuietPreference,
      }).service.snapshot(scope, "thread-1");

      expect(
        snapshot.capabilities.providerFeatures[0],
        current.name,
      ).toMatchObject({ availability: "read_only" });
    }
  });

  it("keeps concurrent actions available through every active run state while quiet actions remain read-only", async () => {
    const textInput: BackendInteraction = {
      id: "interaction-text",
      threadId: "thread-1",
      sourceLabel: { text: "Tool" },
      title: { text: "Provide input" },
      kind: "text_input",
      openedAt: "2026-07-30T10:03:00.000Z",
      secret: false,
      destructive: false,
      cancellable: true,
      multiline: false,
    };
    const cases = [
      { runState: "starting" as const, includeInteraction: false },
      { runState: "running" as const, includeInteraction: false },
      { runState: "running" as const, expected: "waiting_for_approval" },
      {
        runState: "running" as const,
        interaction: textInput,
        expected: "waiting_for_input",
      },
      { runState: "stopping" as const, includeInteraction: false },
    ];

    for (const current of cases) {
      const snapshot = await createService({
        runState: current.runState,
        queue: [],
        ...(current.includeInteraction === undefined
          ? {}
          : { includeInteraction: current.includeInteraction }),
        ...(current.interaction ? { interaction: current.interaction } : {}),
        providerFeatureCapabilities: [
          mutableProviderFeature("codex.tui"),
          mutableProviderFeature("codex.execution"),
        ],
        providerFeatureConcurrency: concurrentTuiAndQuietPreference,
      }).service.snapshot(scope, "thread-1");

      expect(snapshot.runState).toBe(current.expected ?? current.runState);
      expect(snapshot.capabilities.providerFeatures).toEqual([
        expect.objectContaining({
          ref: { featureId: "codex.tui", schemaVersion: 1 },
          availability: "available",
        }),
        expect.objectContaining({
          ref: { featureId: "codex.execution", schemaVersion: 1 },
          availability: "read_only",
        }),
      ]);
    }
  });

  it.each(["decision", "editor", "questionnaire"] as const)(
    "keeps %s gates authoritative through bridge publication, native status, resolution and reconnect",
    async (kind) => {
      const base = {
        id: "interaction-1",
        threadId: "thread-1",
        sourceLabel: { text: "Tool" },
        title: { text: "Approval" },
        openedAt: "2026-07-30T10:03:00.000Z",
        secret: false,
        destructive: false,
        cancellable: true,
      };
      const interaction: BackendInteraction =
        kind === "decision"
          ? {
              ...base,
              kind,
              actions: [
                { id: "accept", label: { text: "Approve" }, role: "primary" },
              ],
            }
          : kind === "editor"
            ? { ...base, kind, initialValue: { text: "{}" }, language: "json" }
            : {
                ...base,
                kind,
                questions: [
                  {
                    id: "question-1",
                    header: { text: "Name" },
                    prompt: { text: "Enter name" },
                    secret: false,
                    input: { kind: "text", multiline: false },
                  },
                ],
              };
      const options = {
        runState: "running" as const,
        interaction,
        includeInteraction: false,
        queue: [],
      };
      const { service, capture, readPresentation } = createService(options);
      const captured = await capture();
      if (captured.status !== "connected")
        throw new Error("fixture disconnected");
      let current = captured.state;
      let listener!: ConversationActorListener;
      const hub = new ThreadEventHub();
      const client = new NormalizedThreadStore();
      const failures: unknown[] = [];
      const unsubscribe = hub.subscribe((event) => {
        expect(client.apply(event).kind).not.toBe("resnapshot_required");
      });
      const binding = new ConversationEventBridge(
        new ThreadEventPresentation(service), () => undefined
      ).bind({
        scope,
        applicationThreadId: "thread-1",
        hub,
        actor: {
          subscribe(next) {
            listener = next;
            next({ type: "projection_replaced", state: current });
            return () => {};
          },
        },
        captureAuthoritativeState: async () => current,
        onFailure: (error) => {
          failures.push(error);
        },
      });
      try {
        await binding.ready;
        client.confirmReplayCaughtUp();
        expect(client.state.authoritative).toBe(true);
        options.includeInteraction = true;
        binding.opened(scope, "thread-1", "generation-1", interaction);
        const waiting =
          kind === "decision" ? "waiting_for_approval" : "waiting_for_input";
        await vi.waitFor(() =>
          expect(hub.currentCheckpoint()?.capabilityRunState).toBe(waiting),
        );
        expect(client.state.authoritative).toBe(true);
        expect(client.state.snapshot?.runState).toBe(waiting);
        expect(client.state.snapshot?.capabilities.interactions).toContainEqual({
          kind,
          available: true,
        });

        // Codex reports native active/running even while its reverse request is pending.
        listener({
          type: "projection_events",
          generation: "generation-1",
          events: [
            {
              type: "run_state",
              generation: "generation-1",
              state: "running",
              activeTurnId: "turn-1",
            },
          ],
        });
        listener({
          type: "backend_event",
          generation: "generation-1",
          event: {
            type: "capabilities_changed",
            capabilities: current.backendCapabilities,
          },
        });
        await vi.waitFor(() => expect(hub.watermark).toBeGreaterThan(4));
        expect(client.state.snapshot?.runState).toBe(waiting);
        expect(client.state.authoritative).toBe(true);

        const reconnected = new NormalizedThreadStore();
        expect(reconnected.applyCheckpoint(hub.currentCheckpoint()!).kind).toBe(
          "applied",
        );
        reconnected.confirmReplayCaughtUp();
        expect(reconnected.state.authoritative).toBe(true);
        expect(reconnected.state.snapshot?.interactions).toEqual([interaction]);

        options.includeInteraction = false;
        binding.resolved(scope, "thread-1", "generation-1", interaction.id);
        await vi.waitFor(() => expect(hub.snapshot?.interactions).toEqual([]));
        expect(client.state.snapshot?.runState).toBe("running");
        expect(client.state.authoritative).toBe(true);
        expect(hub.currentCheckpoint()?.capabilityRunState).toBe("running");

        // The broker can resolve a gate while asynchronous presentation reads
        // are pending. Publish the authoritative current set, not the queued
        // opening callback's obsolete payload.
        const presentation = await readPresentation();
        let compositionStarted = false;
        let releaseComposition!: () => void;
        const compositionGate = new Promise<void>((resolve) => {
          releaseComposition = resolve;
        });
        readPresentation.mockImplementationOnce(async () => {
          compositionStarted = true;
          await compositionGate;
          return presentation;
        });
        const transientPublications: unknown[] = [];
        const transientSubscription = hub.subscribe((event) => {
          if (event.event.type === "interaction_opened")
            transientPublications.push(event.event);
        });
        options.includeInteraction = true;
        binding.opened(scope, "thread-1", "generation-1", interaction);
        await vi.waitFor(() => expect(compositionStarted).toBe(true));
        options.includeInteraction = false;
        binding.resolved(scope, "thread-1", "generation-1", interaction.id);
        // The actor capture can also be ahead of its queued terminal events.
        current = {
          ...current,
          timeline: {
            ...current.timeline,
            runState: "idle",
            activeTurnId: undefined,
          },
        };
        listener({
          type: "projection_events",
          generation: "generation-1",
          events: [
            { type: "run_state", generation: "generation-1", state: "idle" },
          ],
        });
        listener({
          type: "backend_event",
          generation: "generation-1",
          event: {
            type: "capabilities_changed",
            capabilities: current.backendCapabilities,
          },
        });
        releaseComposition();
        await vi.waitFor(() =>
          expect(hub.currentCheckpoint()?.capabilityRunState).toBe("idle"),
        );
        // Wait for the queued run-state event to clear the old active turn too.
        await vi.waitFor(() =>
          expect(hub.snapshot?.activeTurnId).toBeUndefined(),
        );
        expect(client.state.authoritative).toBe(true);
        expect(client.state.snapshot?.interactions).toEqual([]);
        expect(transientPublications).toEqual([]);
        transientSubscription.close();

        current = {
          ...current,
          timeline: { ...current.timeline, generation: "generation-2" },
        };
        listener({ type: "projection_replaced", state: current });
        await vi.waitFor(() =>
          expect(hub.projectionGeneration).toBe("generation-2"),
        );
        const watermark = hub.watermark;
        binding.opened(scope, "thread-1", "generation-1", interaction);
        binding.resolved(scope, "thread-1", "generation-1", interaction.id);
        await binding.release();
        expect(hub.watermark).toBe(watermark);
        expect(hub.snapshot?.interactions).toEqual([]);
        expect(failures).toEqual([]);
      } finally {
        unsubscribe.close();
        await binding.release();
      }
    },
  );

  it("treats an application-owned decision as approval even when the backend does not advertise decisions", async () => {
    const interaction: BackendInteraction = {
      id: "application-decision",
      threadId: "thread-1",
      sourceLabel: { text: "Sedes" },
      title: { text: "Allow access to another environment?" },
      kind: "decision",
      openedAt: "2026-08-13T10:03:00.000Z",
      secret: false,
      destructive: false,
      cancellable: true,
      actions: [
        { id: "allow", label: { text: "Allow once" }, role: "primary" },
        { id: "deny", label: { text: "Deny" }, role: "reject" },
      ],
    };
    const snapshot = await createService({
      runState: "running",
      interaction,
      interactionKinds: [],
      queue: [],
    }).service.snapshot(scope, "thread-1");

    expect(snapshot.runState).toBe("waiting_for_approval");
    expect(snapshot.capabilities.interactions).toContainEqual({
      kind: "decision",
      available: true,
    });
  });

  it("filters a mixed feature per action instead of widening its quiet action", async () => {
    const feature = mutableProviderFeature("test.mixed");
    const snapshot = await createService({
      runState: "running",
      includeInteraction: false,
      queue: [],
      providerFeatureCapabilities: [
        {
          ...feature,
          operations: [
            { ...feature.operations[0]!, actionId: "observe" },
            { ...feature.operations[0]!, actionId: "reconfigure" },
          ],
        },
      ],
      providerFeatureConcurrency: (_ref, actionId) =>
        actionId === "observe"
          ? CONCURRENT_PROVIDER_FEATURE_CONCURRENCY
          : QUIET_THREAD_PROVIDER_FEATURE_CONCURRENCY,
    }).service.snapshot(scope, "thread-1");

    expect(snapshot.capabilities.providerFeatures[0]).toMatchObject({
      availability: "available",
      operations: [{ actionId: "observe" }],
    });
  });

  it.each(["pending", "retry_wait", "dispatching"] as const)(
    "keeps concurrent actions available while a %s queue row blocks quiet actions",
    async (queueState) => {
      const snapshot = await createService({
        runState: "idle",
        includeInteraction: false,
        queue: [
          {
            id: "queue-1",
            deliveryOperationId: "queue-operation-1",
            resolvedDeliveryMode: "queue" as const,
            sequence: 1,
            origin: "user" as const,
            isHead: true,
            state: queueState,
            ...(queueState === "dispatching"
              ? { deliveryMode: "submit" as const }
              : {}),
            preview: { text: "Next request" },
            attachmentCount: 0,
            taskCount: 0,
            createdAt: "2026-07-30T10:02:00.000Z",
          },
        ],
        providerFeatureCapabilities: [
          mutableProviderFeature("codex.tui"),
          mutableProviderFeature("codex.execution"),
        ],
        providerFeatureConcurrency: concurrentTuiAndQuietPreference,
      }).service.snapshot(scope, "thread-1");

      expect(snapshot.capabilities.providerFeatures).toEqual([
        expect.objectContaining({ availability: "available" }),
        expect.objectContaining({ availability: "read_only" }),
      ]);
    },
  );

  it.each([
    { name: "disconnected", disconnected: true },
    { name: "reconciling", runState: "reconciling" as const },
  ])(
    "does not let concurrent disposition override a $name backend transition",
    async (current) => {
      const snapshot = await createService({
        ...current,
        includeInteraction: false,
        queue: [],
        providerFeatureCapabilities: [mutableProviderFeature("codex.tui")],
        providerFeatureConcurrency: concurrentTuiAndQuietPreference,
      }).service.snapshot(scope, "thread-1");

      expect(snapshot.capabilities.providerFeatures[0]).toMatchObject({
        availability: "read_only",
      });
    },
  );

  it.each([
    { queueState: undefined, recoveryAvailable: true },
    { queueState: "pending", recoveryAvailable: true },
    { queueState: "retry_wait", recoveryAvailable: true },
    { queueState: "dispatching", recoveryAvailable: false },
    { queueState: "uncertain", recoveryAvailable: false },
  ] as const)("offers disconnected permission recovery with queued input $queueState when safe", async ({ queueState, recoveryAvailable }) => {
    const feature = mutableProviderFeature("antigravity.permissions");
    const snapshot = await createService({
      disconnected: true,
      includeInteraction: false,
      queue: queueState === undefined ? [] : [{
        id: "queue-1",
        deliveryOperationId: "queue-operation-1",
        resolvedDeliveryMode: "queue",
        sequence: 1,
        origin: "user",
        isHead: true,
        state: queueState,
        ...(queueState === "dispatching" || queueState === "uncertain" ? { deliveryMode: "submit" } : {}),
        preview: { text: "Next request" },
        attachmentCount: 0,
        taskCount: 0,
        createdAt: "2026-07-30T10:02:00.000Z",
      }],
      providerFeatureCapabilities: [{
        ...feature,
        operations: [
          { ...feature.operations[0]!, actionId: "enable_skip_tool_permissions" },
          { ...feature.operations[0]!, actionId: "disable_skip_tool_permissions" },
        ],
      }],
      providerFeatureConcurrency: (_ref, actionId) => actionId === "disable_skip_tool_permissions"
        ? { kind: "quiet_thread", allowDisconnected: true, allowUndispatchedQueue: true }
        : QUIET_THREAD_PROVIDER_FEATURE_CONCURRENCY,
    }).service.snapshot(scope, "thread-1");

    expect(snapshot.capabilities.providerFeatures[0]).toMatchObject(recoveryAvailable ? {
      availability: "available",
      operations: [{ actionId: "disable_skip_tool_permissions" }],
    } : { availability: "read_only" });
  });

  it.each(["creating", "creation_unknown"] as const)(
    "does not advertise submit while a %s first-send must be recovered",
    async (backingState) => {
      const { service, capture } = createService({
        state: inventory(backingState),
      });
      const snapshot = await service.snapshot(scope, "thread-1");

      expect(capture).not.toHaveBeenCalled();
      expect(
        snapshot.capabilities.deliveryModes.find(({ id }) => id === "submit"),
      ).toBeUndefined();
    },
  );

  it("treats a failed settled backend as restartable", async () => {
    const { service } = createService({ runState: "failed" });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(snapshot.runState).toBe("failed");
    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "submit"),
    ).toMatchObject({ available: true });
    expect(
      snapshot.capabilities.operations.find(({ id }) => id === "compact"),
    ).toMatchObject({ available: true });
    expect(snapshot.capabilities.settings).toEqual([
      expect.objectContaining({ id: "model", available: true }),
    ]);
    expect(snapshot.capabilities.automation.canCloneOnRun).toBe(true);
  });

  it("keeps stored automation manageable while a backend policy blocks new runs", async () => {
    const state = inventory();
    const { service } = createService({
      state: {
        ...state,
        thread: {
          ...state.thread,
          automations: { totalCount: 1, enabledCount: 1, pausedCount: 0,
            exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 1,
            nextRunAt: "2026-07-30T11:00:00.000Z" },
        },
      },
      automationAllowed: false,
      includeInteraction: false,
      queue: [],
      runState: "idle",
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(snapshot.capabilities.automation).toMatchObject({
      available: true,
      canAttach: true,
      canRunNow: false,
      canCloneOnRun: false,
    });
    // The capability route composes the same document without the transcript.
    await expect(service.automationCapability(scope, "thread-1")).resolves.toEqual(
      snapshot.capabilities.automation,
    );
    expect(snapshot.capabilities.operations.map(({ id }) => id)).not.toContain("remove_automation");
  });

  it("honors a bound backend that does not support submit", async () => {
    const { service } = createService({
      runState: "idle",
      deliveryModes: ["steer"],
      steerTarget: "turn",
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "submit"),
    ).toBeUndefined();
  });

  it("keeps Stop available for an active control-only backend while fencing input and settings", async () => {
    const { service } = createService({ runState: "running", deliveryModes: [], actions: [],
      interactionKinds: [], includeInteraction: false, branchingAvailable: false, queue: [] });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.find(({ id }) => id === "interrupt")).toMatchObject({ available: true });
    expect(snapshot.capabilities.deliveryModes).toEqual([]);
    expect(snapshot.capabilities.operations.some(({ id }) => id === "rename" || id === "compact")).toBe(false);
    expect(snapshot.capabilities.settings).toEqual([expect.objectContaining({ id: "model", available: false })]);
  });

  it.each(["idle", "failed", "disconnected", "reconciling"] as const)("omits Stop for an inactive control-only backend in %s", async runState => {
    const { service } = createService({ runState, deliveryModes: [], actions: [], includeInteraction: false, queue: [] });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.some(({ id }) => id === "interrupt")).toBe(false);
  });

  it("does not add Stop to a read-only presentation with no input support", async () => {
    const { service } = createService({ runState: "running", deliveryModes: [], actions: [],
      interactionMode: "read_only", includeInteraction: false, queue: [] });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.some(({ id }) => id === "interrupt")).toBe(false);
  });

  it("offers durable Queue but no Steer for an active submit-only backend", async () => {
    const { service } = createService({
      runState: "running",
      deliveryModes: ["submit"],
      steerTarget: null,
      queue: [],
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "queue"),
    ).toMatchObject({ available: true });
    expect(
      snapshot.capabilities.deliveryModes.find(({ id }) => id === "steer"),
    ).toBeUndefined();
  });

  it("does not expose rename for an interactive bound backend that omits the action", async () => {
    const { service } = createService({
      runState: "idle",
      actions: ["compact"],
      interactionMode: "interactive",
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(
      snapshot.capabilities.operations.find(({ id }) => id === "rename"),
    ).toBeUndefined();
    expect(
      snapshot.capabilities.operations.find(({ id }) => id === "compact"),
    ).toMatchObject({ available: true });
  });

  it.each(["idle", "running"] as const)("exposes application-owned rename while %s without claiming native support", async (runState) => {
    const { service } = createService({ runState, actions: [], localRename: true, includeInteraction: false });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.find(({ id }) => id === "rename")).toMatchObject({ available: true });
  });

  it("keeps local rename unavailable for a read-only thread", async () => {
    const { service } = createService({ actions: [], localRename: true, interactionMode: "read_only" });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.operations.find(({ id }) => id === "rename")).toBeUndefined();
  });

  it("omits provider controls for a bound read-only backend", async () => {
    const { service } = createService({
      runState: "idle",
      actions: [],
      deliveryModes: [],
      steerTarget: null,
      interactionKinds: [],
      branchingAvailable: false,
      interactionMode: "read_only",
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(snapshot.capabilities.deliveryModes).toEqual([]);
    expect(snapshot.capabilities.interactionMode).toBe("read_only");
    expect(snapshot.capabilities.interactions).toEqual([]);
    expect(snapshot.capabilities.operations.map(({ id }) => id)).not.toEqual(
      expect.arrayContaining([
        "rename",
        "compact",
        "interrupt",
        "clone",
        "attach_automation",
      ]),
    );
    expect(snapshot.capabilities.automation).toMatchObject({
      available: false,
      canAttach: false,
      canRunNow: false,
    });
  });

  it("keeps a read-only unbound thread free of provider and draft controls", async () => {
    const { service } = createService({
      state: inventory("unbound"),
      runState: "idle",
      actions: ["rename"],
      deliveryModes: ["submit", "steer"],
      steerTarget: "turn",
      interactionKinds: ["choice", "confirmation"],
      branchingAvailable: true,
      interactionMode: "read_only",
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(snapshot.capabilities.interactionMode).toBe("read_only");
    expect(snapshot.capabilities.deliveryModes).toEqual([]);
    expect(snapshot.capabilities.interactions).toEqual([]);
    expect(snapshot.capabilities.operations.map(({ id }) => id)).not.toEqual(
      expect.arrayContaining([
        "rename",
        "move_draft",
        "compact",
        "interrupt",
        "clone",
        "attach_automation",
      ]),
    );
  });

  it("preserves application-owned state while presenting a bound backend as disconnected", async () => {
    const { service } = createService({ disconnected: true });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(snapshot.runState).toBe("disconnected");
    expect(snapshot.capabilities.interactionMode).toBe("interactive");
    expect(snapshot.draft.text).toBe("later");
    expect(snapshot.stashes).toHaveLength(1);
    expect(snapshot.queue).toHaveLength(1);
    for (const operationId of ["archive", "park", "snooze"] as const) {
      expect(
        snapshot.capabilities.operations.find(({ id }) => id === operationId),
      ).toMatchObject({ available: false });
    }
  });

  it("keeps every backend and inventory mutation unavailable while reconciling", async () => {
    const { service } = createService({
      runState: "reconciling",
      actions: ["rename", "compact"],
      deliveryModes: ["submit", "steer"],
      steerTarget: "turn",
      interactionKinds: ["choice", "confirmation"],
      branchingAvailable: true,
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(snapshot.runState).toBe("reconciling");
    expect(snapshot.capabilities.interactionMode).toBe("interactive");
    expect(
      snapshot.capabilities.operations
        .filter(({ id }) =>
          ["rename", "compact", "archive", "park", "snooze"].includes(id),
        )
        .every(({ available }) => !available),
    ).toBe(true);
    expect(
      snapshot.capabilities.deliveryModes.every(({ available }) => !available),
    ).toBe(true);
    expect(
      snapshot.capabilities.interactions.every(({ available }) => !available),
    ).toBe(true);
    expect(snapshot.capabilities.automation).toMatchObject({
      available: false,
      canAttach: false,
      canRunNow: false,
      canCloneOnRun: false,
    });
  });

  it.each(["running", "reconciling"] as const)("allows only present permission kinds through uncertain Steer while %s", async runState => {
    const { service } = createService({ runState, uncertainSteer: true, queue: [], interactionKinds: ["confirmation", "choice"],
      recovery: { kind: "operation_uncertain", operationCategory: "delivery", diagnostic: { text: "Steer is unconfirmed." },
        submissionMayHaveBeenAccepted: true, recoverable: true } });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.interactions).toContainEqual({ kind: "confirmation", available: true });
    expect(snapshot.capabilities.interactions.find(({ kind }) => kind === "choice")).toMatchObject({ available: false });
    expect(snapshot.capabilities.deliveryModes.filter(({ id }) => id !== "queue").every(({ available }) => !available)).toBe(true);
    expect(snapshot.capabilities.deliveryModes.find(({ id }) => id === "queue")?.available).toBe(runState === "running");
    expect(snapshot.capabilities.operations.filter(({ id }) => ["compact", "archive"].includes(id))
      .every(({ available }) => !available)).toBe(true);
  });

  it.each(["other recovery", "disconnected", "archived", "read only", "unavailable"] as const)("keeps pending permissions fenced during %s", async reason => {
    const state = inventory();
    const { service } = createService({ runState: reason === "disconnected" ? "disconnected" : "running",
      uncertainSteer: reason !== "other recovery", queue: [],
      ...(reason === "archived" ? { state: { ...state, thread: { ...state.thread, inventoryState: "archived" } } } : {}),
      ...(reason === "unavailable" ? { state: { ...state, thread: { ...state.thread, available: false } } } : {}),
      ...(reason === "read only" ? { interactionMode: "read_only" } : {}),
      recovery: { kind: "operation_uncertain", operationCategory: "delivery", diagnostic: { text: "Delivery is unconfirmed." },
        submissionMayHaveBeenAccepted: true, recoverable: true } });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(snapshot.capabilities.interactions.every(({ available }) => !available)).toBe(true);
  });

  it("captures archived history even when its execution target is unavailable", async () => {
    const state = inventory();
    const { service, capture } = createService({ state: {
      ...state, thread: { ...state.thread, available: false, inventoryState: "archived" },
    } });
    const snapshot = await service.snapshot(scope, "thread-1");
    expect(capture).toHaveBeenCalledOnce();
    expect(snapshot.runState).not.toBe("disconnected");
    expect(snapshot.thread.inventoryState).toBe("archived");
    expect(snapshot.capabilities.deliveryModes.every(({ available }) => !available)).toBe(true);
    expect(snapshot.capabilities.automation.available).toBe(false);
  });

  it("does not acquire or offer backend delivery when the inventory target is unavailable", async () => {
    const state = inventory();
    const { service, capture } = createService({
      state: {
        ...state,
        thread: { ...state.thread, available: false },
      },
    });
    const snapshot = await service.snapshot(scope, "thread-1");

    expect(capture).not.toHaveBeenCalled();
    expect(snapshot.runState).toBe("disconnected");
    expect(
      snapshot.capabilities.deliveryModes.every(({ available }) => !available),
    ).toBe(true);
    expect(snapshot.capabilities.automation.available).toBe(false);
  });

  it("rejects a mismatched authorization result before reading runtime state", async () => {
    const mismatched = {
      ...inventory(),
      ownerPrincipalId: "another-principal",
    };
    const { service, capture, list } = createService({ state: mismatched });

    await expect(service.snapshot(scope, "thread-1")).rejects.toThrow(
      "thread_application_scope_mismatch",
    );
    expect(capture).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it("authorizes backend-neutral mutations before delegating them", async () => {
    const operation: ThreadApplicationOperation = {
      kind: "deliver",
      mode: "queue",
      mutationId: "mutation-1",
      expectedThreadRevision: 7,
      expectedDraftRevision: 3,
    };
    const { service, mutate, getAuthorized } = createService({
      mutation: async () => ({
        status: "queued",
        queuedInputId: "queue-1",
      }),
    });

    await expect(service.mutate(scope, "thread-1", operation)).resolves.toEqual(
      { status: "queued", queuedInputId: "queue-1" },
    );
    expect(getAuthorized).toHaveBeenCalledBefore(mutate);
    expect(mutate).toHaveBeenCalledWith(scope, "thread-1", operation);
  });

  it("composes a bridge snapshot from the supplied actor generation without reacquiring", async () => {
    const { service, capture } = createService();
    const result = await capture();
    if (result.status !== "connected") throw new Error("expected_capture");
    capture.mockClear();

    const snapshot = await service.snapshotFromActorCapture(scope, "thread-1", {
      ...result.state,
      timeline: {
        ...result.state.timeline,
        generation: "bridge-generation",
      },
      usage: { counters: { userMessages: 19 } },
    });

    expect(capture).not.toHaveBeenCalled();
    expect(snapshot.usage).toEqual({ counters: { userMessages: 19 } });
    expect(snapshot.orderedTurnIds).toEqual(["turn-1"]);
  });

  it("changes capability revision for draft, attention, and recovery changes", async () => {
    const first = createService({
      runState: "idle",
      state: inventory(),
    });
    const changedState = inventory();
    const second = createService({
      runState: "idle",
      state: {
        ...changedState,
        draft: { ...changedState.draft, revision: 4 },
        attention: { automationContexts: [] },
      },
      recovery: {
        kind: "conversation_creation",
        creationType: "first_input",
        phase: "recovery_required",
        diagnostic: { text: "Needs reconciliation." },
        submissionMayHaveBeenAccepted: true,
        forkUncertainty: null,
        possibleProviderOrphan: null,
        conversationIdentified: false,
        forkChildIdentity: null,
        recoverable: true,
      },
    });

    const [before, after] = await Promise.all([
      first.service.snapshot(scope, "thread-1"),
      second.service.snapshot(scope, "thread-1"),
    ]);
    expect(after.capabilities.revision).not.toBe(before.capabilities.revision);
  });

  it("emits recovery commands for uncertain operations and creation attempts", async () => {
    const { service } = createService({
      runState: "idle",
      recovery: {
        kind: "operation_uncertain",
        operationCategory: "compaction",
        diagnostic: { text: "The action outcome is unknown." },
        submissionMayHaveBeenAccepted: false,
        recoverable: true,
      },
    });

    const snapshot = await service.snapshot(scope, "thread-1");

    expect(
      snapshot.capabilities.operations.find(
        ({ id }) => id === "recover_uncertain",
      ),
    ).toMatchObject({
      available: true,
      label: { text: "Reconcile operation" },
      parameters: { kind: "none" },
    });

    const creation = createService({
      runState: "idle",
      recovery: {
        kind: "conversation_creation",
        creationType: "first_input",
        phase: "recovery_required",
        diagnostic: { text: "Settings could not be applied." },
        submissionMayHaveBeenAccepted: false,
        forkUncertainty: null,
        possibleProviderOrphan: null,
        conversationIdentified: false,
        forkChildIdentity: null,
        recoverable: true,
      },
    });
    const creationSnapshot = await creation.service.snapshot(scope, "thread-1");
    expect(
      creationSnapshot.capabilities.operations.find(
        ({ id }) => id === "recover_uncertain",
      ),
    ).toMatchObject({
      available: true,
      label: { text: "Resume submission" },
      parameters: { kind: "none" },
    });

    const forkCreation = createService({
      runState: "idle",
      recovery: {
        kind: "conversation_creation",
        creationType: "fork",
        phase: "recovery_required",
        diagnostic: { text: "Fork binding is awaiting recovery." },
        submissionMayHaveBeenAccepted: false,
        forkUncertainty: null,
        possibleProviderOrphan: null,
        conversationIdentified: false,
        forkChildIdentity: "application_reserved",
        recoverable: true,
      },
    });
    const forkSnapshot = await forkCreation.service.snapshot(scope, "thread-1");
    expect(
      forkSnapshot.capabilities.operations.find(
        ({ id }) => id === "recover_uncertain",
      ),
    ).toMatchObject({
      available: true,
      label: { text: "Recover fork" },
      parameters: { kind: "none" },
    });
    expect(
      forkSnapshot.capabilities.operations.find(({ id }) => id === "discard_fork"),
    ).toMatchObject({ available: true, destructive: true, label: { text: "Discard this fork" } });
    expect(
      creationSnapshot.capabilities.operations.find(({ id }) => id === "discard_fork"),
    ).toBeUndefined();

    // The provider already returned this child: recovery finishes it
    // locally, and the fork service refuses to discard it.
    const returnedFork = createService({
      runState: "idle",
      recovery: {
        kind: "conversation_creation",
        creationType: "fork",
        phase: "recovery_required",
        diagnostic: { text: "Fork binding is awaiting recovery." },
        submissionMayHaveBeenAccepted: false,
        forkUncertainty: null,
        possibleProviderOrphan: null,
        conversationIdentified: true,
        forkChildIdentity: "provider_assigned",
        recoverable: true,
      },
    });
    const returnedSnapshot = await returnedFork.service.snapshot(
      scope,
      "thread-1",
    );
    expect(
      returnedSnapshot.capabilities.operations.find(
        ({ id }) => id === "recover_uncertain",
      ),
    ).toMatchObject({ available: true, label: { text: "Recover fork" } });
    expect(
      returnedSnapshot.capabilities.operations.find(
        ({ id }) => id === "discard_fork",
      ),
    ).toMatchObject({
      available: false,
      unavailableReason: {
        text: "Only an unfinished fork whose provider child was not returned can be discarded.",
      },
    });

    const terminalCreation = createService({
      runState: "failed",
      recovery: {
        kind: "conversation_creation",
        creationType: "first_input",
        phase: "recovery_required",
        diagnostic: { text: "The provider create outcome is unknown." },
        submissionMayHaveBeenAccepted: false,
        forkUncertainty: null,
        possibleProviderOrphan: null,
        conversationIdentified: false,
        forkChildIdentity: null,
        recoverable: false,
      },
    });
    const terminalSnapshot = await terminalCreation.service.snapshot(
      scope,
      "thread-1",
    );
    expect(
      terminalSnapshot.capabilities.operations.find(
        ({ id }) => id === "recover_uncertain",
      ),
    ).toMatchObject({
      available: false,
      label: { text: "Recovery unavailable" },
      unavailableReason: {
        text: "The provider-assigned create outcome cannot be replayed or reconciled automatically.",
      },
    });
  });
});

describe("ActorBackedThreadApplicationConversationReader", () => {
  const target = {
    scope,
    binding: {
      tenantId: scope.tenantId,
      ownerPrincipalId: scope.principalId,
      applicationThreadId: "thread-1",
    },
  } as AcquireConversationActorInput;

  it("releases the scoped actor after capturing its state", async () => {
    const state = {
      timeline: {
        generation: "generation-1",
        orderedTurnIds: [],
        turnsById: {},
        itemsById: {},
        runState: "idle" as const,
      },
      backendCapabilities: {
        revision: "backend-1",
        actions: [],
        deliveryModes: [],
        steerTarget: null,
        composerAttachments: { fileStaging: false, nativeImage: false },
        nonblockingQuestions: false,
        providerOutputArtifacts: { nativeImage: false },
        supportsHistory: false,
        branching: {
          availability: "unavailable" as const,
          reason: { text: "Branching is unavailable in this fixture." },
        },
        interactionKinds: [],
        usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
      },
      usage: {},
    };
    const release = vi.fn();
    const captureSnapshotState = vi.fn(async () => state);
    const assertCurrentSummarySource = vi.fn();
    const acquire = vi.fn(async () => ({
      actor: { captureSnapshotState, assertCurrentSummarySource },
      release,
    }));
    const reader = new ActorBackedThreadApplicationConversationReader({
      actors: { acquire } as never,
      targets: { resolve: async () => target },
    });

    const captured = await reader.capture(scope, "thread-1");
    expect(captured).toEqual({
      status: "connected",
      state,
      assertCurrentSummarySource: expect.any(Function),
    });
    expect(release).toHaveBeenCalledOnce();
    if (captured.status !== "connected") throw new Error("expected actor capture");
    captured.assertCurrentSummarySource!();
    expect(assertCurrentSummarySource).toHaveBeenCalledWith(state.timeline.generation, state.timeline, []);

  });

  it.each(["unavailable", "overloaded"] as const)("maps %s backend acquisition failures to disconnected state", async (category) => {
    const reader = new ActorBackedThreadApplicationConversationReader({
      actors: {
        acquire: vi.fn(async () => {
          throw new BackendError({
            category,
            retryable: true,
            crossedSubmissionBoundary: false,
            safeMessage: "Backend unavailable.",
          });
        }),
      } as never,
      targets: { resolve: async () => target },
    });

    await expect(reader.capture(scope, "thread-1")).resolves.toEqual({
      status: "disconnected",
    });
  });

  it.each(["not_found", "rejected", "invalid_state", "incompatible_protocol", "permission_denied"] as const)(
    "preserves archived inventory after %s native history failures while retaining active errors",
    async (category) => {
      const failure = new BackendError({
        category, retryable: false, crossedSubmissionBoundary: false,
        safeMessage: "Native history cannot be read.",
        ...(category === "rejected" ? { backendCode: "pi_history_native_migration_required" } : {}),
      });
      const acquire = vi.fn(async () => { throw failure; });
      for (const access of ["history", "execution"] as const) {
        const reader = new ActorBackedThreadApplicationConversationReader({
          actors: { acquire } as never,
          targets: { resolve: async () => ({ ...target, access }) },
        });
        if (access === "execution") {
          await expect(reader.capture(scope, "thread-1")).rejects.toBe(failure);
          continue;
        }
        const state = inventory();
        const current = createService({
          state: { ...state, thread: { ...state.thread, inventoryState: "archived" } },
          includeInteraction: false,
        });
        current.capture.mockImplementation(() => reader.capture(scope, "thread-1"));
        const snapshot = await current.service.snapshot(scope, "thread-1");
        expect(snapshot.thread.inventoryState).toBe("archived");
        expect(snapshot.runState).toBe("disconnected");
        expect(snapshot.orderedTurnIds).toEqual([]);
        expect(snapshot.draft).toEqual(state.draft);
        expect(snapshot.capabilities.deliveryModes.every(({ available }) => !available)).toBe(true);
        expect(current.readPresentation).not.toHaveBeenCalled();
        expect(current.readCachedPresentation).toHaveBeenCalledOnce();
      }
    },
  );

  it("releases an archived actor when a definitive history capture fails", async () => {
    const release = vi.fn();
    const reader = new ActorBackedThreadApplicationConversationReader({
      actors: { acquire: vi.fn(async () => ({
        actor: { captureSnapshotState: async () => { throw new BackendError({
          category: "not_found", retryable: false, crossedSubmissionBoundary: false,
          safeMessage: "Native history is missing.",
        }); } },
        release,
      })) } as never,
      targets: { resolve: async () => ({ ...target, access: "history" }) },
    });
    await expect(reader.capture(scope, "thread-1")).resolves.toEqual({ status: "disconnected" });
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["permission_denied", "not_found"] as const)("preserves %s errors during target authorization", async (category) => {
    const failure = new BackendError({
      category, retryable: false, crossedSubmissionBoundary: false,
      safeMessage: "Thread access denied.",
    });
    const acquire = vi.fn();
    const reader = new ActorBackedThreadApplicationConversationReader({
      actors: { acquire } as never,
      targets: { resolve: async () => { throw failure; } },
    });
    await expect(reader.capture(scope, "thread-1")).rejects.toBe(failure);
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each(["internal", "submission_unknown"] as const)("preserves unexpected %s errors from an archived reader", async (category) => {
    const failure = new BackendError({
      category, retryable: false, crossedSubmissionBoundary: false,
      safeMessage: "Unexpected failure.",
    });
    const reader = new ActorBackedThreadApplicationConversationReader({
      actors: { acquire: async () => { throw failure; } } as never,
      targets: { resolve: async () => ({ ...target, access: "history" }) },
    });
    await expect(reader.capture(scope, "thread-1")).rejects.toBe(failure);
  });

  it.each(["history", "execution"] as const)("rejects a %s resolver that crosses the owner scope before acquisition", async (access) => {
    const acquire = vi.fn();
    const reader = new ActorBackedThreadApplicationConversationReader({
      actors: { acquire } as never,
      targets: {
        resolve: async () =>
          ({
            ...target,
            access,
            binding: {
              ...target.binding,
              ownerPrincipalId: "principal-2",
            },
          }) as AcquireConversationActorInput,
      },
    });

    await expect(reader.capture(scope, "thread-1")).rejects.toThrow(
      "thread_application_actor_target_scope_mismatch",
    );
    expect(acquire).not.toHaveBeenCalled();
  });
});
