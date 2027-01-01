// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type ApiClient } from "../../src/client/api/ApiClient.js";
import * as desktop from "../../src/client/desktop/desktop-status.js";
import { canResumeQueue } from "../../src/client/stores/queued-delivery.js";
import type {
  ConnectionState,
  EventStreamTransport,
  ThreadLoadStreamDiagnostics,
} from "../../src/client/api/EventStreamTransport.js";
import { BrowserEventStreamTransport } from "../../src/client/api/EventStreamTransport.js";
import { queuedInputSummarySchema } from "../../src/shared/index.js";
import { CODEX_SPEED_REF, speedArgumentsValue } from "../../src/shared/provider-features/codex-speed.js";
import { largeDirectInputText } from "../support/large-direct-input.js";
import {
  DeliveryRecoveryRequiredError,
  ThreadClientStore as ProductionThreadClientStore,
} from "../../src/client/stores/ThreadClientStore.js";
import type {
  ActivityDetailMode,
  NormalizedDraft,
  NormalizedThreadSnapshot,
  ThreadApplicationMutationResult,
  ThreadApplicationOperation,
  ThreadEventEnvelope,
  ThreadCheckpoint,
  ThreadHistorySeekResult,
  ThreadLoadError,
  RespondToQuestionResult,
  QueuedInputSummary,
  QueuedInputPresentation,
} from "../../src/shared/index.js";
import {
  clearDiagnostics,
  readDiagnostics,
} from "../../src/client/app/diagnostics.js";
import { setDiagnosticCategoryEnabled } from "../../src/client/app/settings.js";
import {
  beginThreadLoadAttempt,
  resetThreadLoadAttemptsForTests,
} from "../../src/client/app/thread-load-diagnostics.js";

const hubId = "10000000-0000-4000-8000-000000000001";

const stores = new Set<ProductionThreadClientStore>();
/** Most fixtures have no abandoned operations; individual tests supply exact evidence. */
class ThreadClientStore extends ProductionThreadClientStore {
  constructor(threadId: string, api: ApiClient, transport: EventStreamTransport, activityDetail: ActivityDetailMode = "full") {
    super(threadId, Object.assign({
      readAbandonedInputOperations: async (id: string) => ({ threadId: id, abandonedOperationIds: [] }),
    }, api) as unknown as ApiClient, transport, activityDetail);
    stores.add(this);
  }
}

afterEach(() => {
  for (const store of stores) store.dispose();
  stores.clear();
  clearDiagnostics();
  resetThreadLoadAttemptsForTests();
  localStorage.clear();
});

class FakeTransport implements EventStreamTransport {
  readonly closes: Array<ReturnType<typeof vi.fn>> = [];
  readonly threads: Array<{
    activityDetail: ActivityDetailMode;
    onEnvelope: (envelope: ThreadEventEnvelope) => void;
    onCheckpoint?: (checkpoint: ThreadCheckpoint) => void;
    onConnection: (state: ConnectionState) => void;
    onLive?: () => boolean | void;
    onLoadError?: (error: ThreadLoadError) => void;
    onProtocolError?: (error: Error) => void;
    onTerminalProtocolError?: (error: Error) => void;
    getReplayCursor?: () => string | undefined;
    loadDiagnostics?: ThreadLoadStreamDiagnostics;
  }> = [];
  thread?: {
    activityDetail: ActivityDetailMode;
    onEnvelope: (envelope: ThreadEventEnvelope) => void;
    onCheckpoint?: (checkpoint: ThreadCheckpoint) => void;
    onConnection: (state: ConnectionState) => void;
    onLive?: () => boolean | void;
    onLoadError?: (error: ThreadLoadError) => void;
    onProtocolError?: (error: Error) => void;
    onTerminalProtocolError?: (error: Error) => void;
    getReplayCursor?: () => string | undefined;
    loadDiagnostics?: ThreadLoadStreamDiagnostics;
  };

  subscribeApplication(): { close(): void } {
    throw new Error("not used");
  }

  subscribeWorkspaceFiles(): { close(): void } {
    return { close: () => undefined };
  }

  subscribeThread(
    _threadId: string,
    input: {
      activityDetail: ActivityDetailMode;
      onEnvelope: (envelope: ThreadEventEnvelope) => void;
      onCheckpoint?: (checkpoint: ThreadCheckpoint) => void;
      onConnection: (state: ConnectionState) => void;
      onLive?: () => boolean | void;
      onLoadError?: (error: ThreadLoadError) => void;
      onProtocolError?: (error: Error) => void;
      onTerminalProtocolError?: (error: Error) => void;
      getReplayCursor?: () => string | undefined;
      loadDiagnostics?: ThreadLoadStreamDiagnostics;
    },
  ): { close(): void } {
    this.thread = input;
    this.threads.push(input);
    const close = vi.fn();
    this.closes.push(close);
    return { close };
  }

  reconnectAll(): void {}
  markAllNativeSuspended(): void {}
  closeAll(): void {}
}

class FakeBrowserEventSource {
  static instances: FakeBrowserEventSource[] = [];
  readonly listeners = new Map<string, (event: { data: string }) => void>();
  onerror?: () => void;
  closed = false;

  constructor() {
    FakeBrowserEventSource.instances.push(this);
  }

  addEventListener(name: string, listener: EventListener): void {
    this.listeners.set(
      name,
      listener as unknown as (event: { data: string }) => void,
    );
  }

  close(): void {
    this.closed = true;
  }

  emit(name: string, value: unknown): void {
    this.listeners.get(name)?.({ data: JSON.stringify(value) });
  }
}

function snapshot(): NormalizedThreadSnapshot {
  return {
    executionWorkspace: { kind: "direct" },
    forkSource: {
      selectedCompletedTurn: {
        available: false,
        unavailableReason: { text: "Forking is unavailable in this fixture." },
      },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: { text: "Forking is unavailable in this fixture." },
      },
    },
    summariesByTurnId: {},
    forksByTurnId: {
      "turn-1": {
        sourceTurnId: "turn-1",
        expectedTurnRevision: 0,
        available: false,
        unavailableReason: { text: "Forking is unavailable in this fixture." },
      },
    },
    thread: {
      id: "thread-1",
      workspaceId: "workspace-1",
      targetId: "target-1",
      title: { text: "Thread" },
      backend: { label: { text: "Pi" }, brand: "pi" },
      backingState: "bound",
      inventoryState: "active",
      inventoryRevision: 0,
      threadRevision: 7,
      runState: "running",
      queuedInputCount: 0,
      available: true,
      lastActivityAt: "2026-07-30T15:00:00.000Z",
      stateChangedAt: "2026-07-30T15:00:00.000Z",
      automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
    },
    workspace: {
      id: "workspace-1",
      environmentId: "environment-1",
      projectId: "project-1",
      label: { text: "Workspace" },
      displayPath: { text: "/workspace" },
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
      text: "Continue",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
    },
    stashes: [],
    composerCommands: [],
    agentTools: {
      policySet: null,
      runtimeAvailability: { availability: "available" },
      enabled: false,
      resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
      groups: [],
      presentation: { surface: "cli", mode: "progressive" },
      presentationOptions: [
        { surface: "cli", modes: ["progressive", "individual"] },
      ],
      revision: 0,
    },
    orderedTurnIds: ["turn-1"],
    turnsById: {
      "turn-1": {
        id: "turn-1",
        revision: 0,
        status: "in_progress",
        orderedItemIds: [],
      },
    },
    itemsById: {},
    history: { hasOlder: false },
    runState: "running",
    activeTurnId: "turn-1",
    queue: [],
    capabilities: {
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: false },
      composerAttachments: {
        fileStaging: {
          availability: "unavailable",
          reason: { text: "Unavailable." },
        },
        nativeImage: {
          availability: "unavailable",
          reason: { text: "Unavailable." },
        },
        policy: {
          maximumAttachments: 8,
          maximumImages: 4,
          maximumAggregateBytes: 67_108_864,
          maximumFileBytes: 26_214_400,
          maximumImageBytes: 16_777_216,
          maximumImagePixels: 40_000_000,
          maximumImageDimension: 16_384,
          imageMediaTypes: [
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
          ],
        },
      },
      revision: "cap-1",
      backend: { label: { text: "Assistant" } },
      interactionMode: "interactive",
      runState: "running",
      operations: [
        {
          id: "interrupt",
          label: { text: "Interrupt" },
          destructive: false,
          available: true,
          parameters: { kind: "none" },
        },
      ],
      deliveryModes: [
        {
          id: "steer",
          steerTarget: "turn",
          label: { text: "Steer" },
          available: true,
        },
      ],
      settings: [
        {
          id: "model",
          label: { text: "Model" },
          requiredForFirstSubmission: true,
          available: true,
          options: [
            {
              value: "model-option-2",
              label: { text: "Model 2" },
              available: true,
            },
          ],
        },
      ],
      composerActions: [],
      interactions: [],
      providerFeatures: [],
      history: { available: true, paginated: true },
      automation: {
        available: true,
        canAttach: true,
        canRunNow: true,
        canCloneOnRun: true,
      },
    },
    settings: {
      revision: 3,
      values: [
        {
          id: "model",
          desiredValue: "model-option-1",
          effectiveValue: "model-option-1",
          applicationState: "effective",
        },
      ],
    },
    providerFeatures: [],
    usage: {},
    interactions: [],
    attention: { automationContexts: [] },
  };
}

function snapshotWithDeliveryModes(
  runState: NormalizedThreadSnapshot["runState"] = "idle",
): NormalizedThreadSnapshot {
  const current = snapshot();
  const configured = {
    ...current,
    thread: {
      ...current.thread,
      runState,
      queuedInputCount: 0,
    },
    runState,
    capabilities: {
      ...current.capabilities,
      runState,
      deliveryModes: (["submit", "steer", "queue"] as const).map((id) => ({
        id,
        steerTarget: id === "steer" ? "turn" as const : null,
        label: { text: id },
        available: true,
      })),
    },
  };
  if (runState === "running") return configured;
  const { activeTurnId: _activeTurnId, ...settled } = configured;
  return settled;
}

function composerDraft(text = "Continue"): NormalizedDraft {
  return {
    text,
    contextExcerpts: [],
    attachments: [],
    taskReferences: [],
    revision: 4,
  };
}

function interactionSnapshot(): NormalizedThreadSnapshot {
  const current = snapshot();
  current.capabilities = {
    ...current.capabilities,
    interactions: [{ kind: "confirmation", available: true }],
  };
  current.interactions = [
    {
      id: "interaction-1",
      threadId: "thread-1",
      kind: "confirmation",
      sourceLabel: { text: "Agent" },
      title: { text: "Approval" },
      message: { text: "Continue?" },
      openedAt: "2026-08-10T12:00:00.000Z",
      secret: false,
      destructive: false,
      cancellable: true,
    },
  ];
  return current;
}

function installSnapshot(
  transport: FakeTransport,
  current: NormalizedThreadSnapshot = snapshot(),
): void {
  transport.thread?.onConnection("connected");
  transport.thread?.onEnvelope({
    eventId: `${hubId}.0`,
    projectionGeneration: "projection-1",
    event: {
      type: "snapshot",
      generation: "projection-1",
      snapshot: current,
    },
  });
}

function deliverPreparedSteer(
  store: ThreadClientStore,
  draft: NormalizedDraft,
  operationId = "delivery-1",
): Promise<NormalizedDraft> {
  store.stageComposerTransfer(operationId, "steer", draft);
  return store.deliver("steer", draft, operationId).then(receipt => receipt.draft);
}

function emitMaterializedSteer(
  transport: FakeTransport,
  operationId: string,
  sequence = 1,
): void {
  transport.thread?.onEnvelope({
    eventId: `${hubId}.${sequence}`,
    projectionGeneration: "projection-1",
    event: {
      type: "item_upsert",
      generation: "projection-1",
      item: {
        id: `user-${sequence}`,
        turnId: "turn-1",
        kind: "user_message",
        status: "completed",
        revision: 0,
        content: [{ kind: "text", text: { text: "Continue" } }],
        deliveryOperationId: operationId,
      },
    },
  });
}

describe("ThreadClientStore normalized operations", () => {
  it("shares a live summary with a visible Full row and replaces missed changes through a recovery checkpoint", async () => {
    const transport = new FakeTransport();
    const readTurnSummaryBodies = vi.fn();
    const store = new ThreadClientStore("thread-1", { readTurnSummaryBodies } as unknown as ApiClient, transport);
    await store.start();
    const current = snapshot();
    installSnapshot(transport, current);
    const client = transport.thread!;
    const id = "turn-1";
    const visible = store.summaries.retainVisible(id);
    const state = { revision: 1, available: true, origin: "automatic" } as const;
    client.onEnvelope({eventId: `${hubId}.1`, projectionGeneration:"projection-1", event:{
      type:"turn_summary_changed", generation:"projection-1", summary:{...state,turnId:id,text:"pushed"}
    }});
    client.onLive?.();
    expect(store.summaries.isLive(id,1)).toBe(true);
    await expect(store.summaries.readBody(id,1,new AbortController().signal)).resolves.toBe("pushed");
    expect(readTurnSummaryBodies).not.toHaveBeenCalled();

    const before = store.summaries.continuityEpoch;
    client.onEnvelope({eventId:`${hubId}.2`,projectionGeneration:"projection-1",event:{
      type:"snapshot",generation:"projection-1",snapshot:{ ...current, summariesByTurnId:{ [id]:state } }
    }});
    expect(store.summaries.continuityEpoch).toBe(before);
    client.onCheckpoint?.({eventId:`${hubId}.10`,projectionGeneration:"projection-1",notices:[],
      capabilityThreadRevision:current.thread.threadRevision,capabilityRunState:current.runState,
      snapshot:{ ...current,summariesByTurnId:{[id]:{revision:2,available:false,origin:"manual"}} }});
    expect(store.summaries.continuityEpoch).toBeGreaterThan(before);
    expect(store.summaries.getDescriptor(id)).toMatchObject({revision:2,available:false});
    expect(store.summaries.getBody(id,1)).toBeUndefined();
    visible();
  });

  it("reads the exact retained 256 KiB user text without changing client state or the composer", async () => {
    const readQueuedInput = vi.fn(async () => ({
      threadId: "thread-1", queuedInputId: "large-input", origin: "user", state: "failed",
      content: [{ kind: "text", text: { text: largeDirectInputText } }],
    }));
    const store = new ThreadClientStore("thread-1", { readQueuedInput } as unknown as ApiClient, new FakeTransport());
    try {
      const before = store.getSnapshot();
      await expect(store.readQueuedInputText("large-input")).resolves.toBe(largeDirectInputText);
      expect(readQueuedInput).toHaveBeenCalledExactlyOnceWith("thread-1", "large-input");
      expect(store.getSnapshot()).toBe(before);
    } finally { store.dispose(); }
  });

  it("copies each human batch member's original text in order without provider framing", async () => {
    const readQueuedInput = vi.fn(async () => ({
      threadId: "thread-1", queuedInputId: "parent", origin: "user", state: "retry_wait", content: [],
      batchMembers: [
        { queuedInputId: "a", deliveryOperationId: "first", text: "First" },
        { queuedInputId: "b", deliveryOperationId: "next", text: "Next message" },
      ],
    }));
    const store = new ThreadClientStore("thread-1", { readQueuedInput } as unknown as ApiClient, new FakeTransport());
    try {
      await expect(store.readQueuedInputText("parent")).resolves.toBe("First\n\nNext message");
    } finally { store.dispose(); }
  });

  it("copies an inline thread as a readable link in its original position from the queue", async () => {
    const reference = { title: "Parked speech", threadId: "99c14688-f218-438e-a2dd-07347834da66" };
    const readQueuedInput = vi.fn(async () => ({
      threadId: "thread-1", queuedInputId: "input", origin: "user", state: "failed",
      content: [{ kind: "thread_reference_body", parts: ["Read ", reference, " first."] }],
    }));
    const store = new ThreadClientStore("thread-1", { readQueuedInput } as unknown as ApiClient, new FakeTransport());
    try {
      await expect(store.readQueuedInputText("input")).resolves.toBe(`Read [Parked speech](sedes-thread:${reference.threadId}) first.`);
    } finally { store.dispose(); }
  });

  it.each([
    { threadId: "another-thread" }, { queuedInputId: "another-input" },
    { origin: "automation" }, { content: [] },
  ])("refuses mismatched or missing retained text: %j", async override => {
    const readQueuedInput = vi.fn(async () => ({
      threadId: "thread-1", queuedInputId: "large-input", origin: "user", state: "failed",
      content: [{ kind: "text", text: { text: largeDirectInputText } }], ...override,
    }));
    const store = new ThreadClientStore("thread-1", { readQueuedInput } as unknown as ApiClient, new FakeTransport());
    try { await expect(store.readQueuedInputText("large-input")).rejects.toThrow("The queued input did not return its full text."); }
    finally { store.dispose(); }
  });

  const serverQueueRow = (state: QueuedInputSummary["state"] = "pending"): QueuedInputSummary => ({
    id: "voice-queue", deliveryOperationId: "voice-send", sequence: 1, origin: "user",
    isHead: true, state, resolvedDeliveryMode: "submit", attachmentCount: 0, taskCount: 0,
    preview: { text: "Spoken message" }, createdAt: "2026-10-04T04:00:00.000Z",
  });

  function emitServerQueue(transport: FakeTransport, sequence: number, items: QueuedInputSummary[]): void {
    transport.thread!.onEnvelope({
      eventId: `${hubId}.${sequence}`, projectionGeneration: "projection-1",
      event: { type: "queue_changed", generation: "projection-1", threadRevision: 7 + sequence, items },
    });
  }

  function pausedQueue() {
    const current = snapshotWithDeliveryModes();
    current.thread.queuePause = { id: "stop-1", canResume: true };
    current.queue = [{ ...serverQueueRow(), resolvedDeliveryMode: "queue" }];
    current.thread.queuedInputCount = 1;
    current.draft = composerDraft("");
    return current;
  }

  it("uses the observed pause to resume once after losing a response and waits for authoritative state", async () => {
    const transport = new FakeTransport();
    const operateThread = vi.fn().mockRejectedValueOnce(new Error("lost reply"))
      .mockResolvedValueOnce({ status: "queue_resumed", mutationId: "send", threadRevision: 8 });
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    const current = pausedQueue();
    await store.start();
    installSnapshot(transport, current);
    const target = { pauseId: "stop-1", expectedThreadRevision: 7 };
    await store.resumeQueue(target, current.draft, "send");
    const request = { kind: "resume_queue", action: "resume", ...target, mutationId: "send", expectedDraftRevision: 4 };
    expect(operateThread.mock.calls).toEqual([["thread-1", request], ["thread-1", request]]);
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
    expect(store.getSnapshot().pendingDeliveryThreadRevision).toBe(8);
    await expect(store.resumeQueue(target, current.draft, "duplicate")).rejects.toThrow("waiting messages");
    expect(operateThread).toHaveBeenCalledTimes(2);
    emitServerQueue(transport, 1, current.queue);
    await vi.waitFor(() => expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined());
    expect(store.getSnapshot().snapshot?.thread.queuePause).toBeUndefined();
    expect(store.getSnapshot().snapshot?.draft).toEqual(current.draft);
  });

  it("appends a draft under the original pause despite a lost reply and unavailable ordinary Queue", async () => {
    const transport = new FakeTransport();
    const operateThread = vi.fn().mockRejectedValueOnce(new Error("lost reply"))
      .mockResolvedValueOnce({ status: "delivery_queued", resolvedDeliveryMode: "queue", queuedInputId: "extra",
        threadRevision: 8, draft: { ...composerDraft(""), revision: 6, updatedAt: "2026-08-13T22:00:00.000Z" } });
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    const current = pausedQueue();
    current.capabilities.deliveryModes = current.capabilities.deliveryModes.filter(mode => mode.id === "submit");
    await store.start();
    installSnapshot(transport, current);
    const target = { kind: "resume_queue", pauseId: "stop-1", expectedThreadRevision: 7 } as const;
    const draft = { ...composerDraft("Append this"), revision: 5 };
    store.stageComposerTransfer("send", "queue", draft);
    await store.deliver("queue", draft, "send", target);
    const request = { ...target, action: "append", mutationId: "send", expectedDraftRevision: 5 };
    expect(operateThread.mock.calls).toEqual([["thread-1", request], ["thread-1", request]]);
    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
      acceptanceEvidence: "durably_queued", rollbackRequired: false, queuedInputId: "extra",
    });
  });

  it("rejects an append captured before a newer Stop and rolls back the exact draft", async () => {
    const transport = new FakeTransport();
    const operateThread = vi.fn();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    const current = pausedQueue();
    await store.start();
    installSnapshot(transport, current);
    const draft = composerDraft("My edit");
    store.stageComposerTransfer("send", "queue", draft);
    transport.thread!.onEnvelope({
      eventId: `${hubId}.1`, projectionGeneration: "projection-1",
      event: { type: "queue_changed", generation: "projection-1", threadRevision: 8, items: current.queue,
        queuePause: { id: "stop-2", canResume: true } },
    });
    await vi.waitFor(() => expect(store.getSnapshot().snapshot?.thread.queuePause?.id).toBe("stop-2"));
    await expect(store.deliver("queue", draft, "send", {
      kind: "resume_queue", pauseId: "stop-1", expectedThreadRevision: 7,
    })).rejects.toThrow("waiting messages");
    expect(operateThread).not.toHaveBeenCalled();
    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({ rollbackRequired: true, captured: draft });
  });

  it.each(["cancel", "restore"] as const)("clears the final pause on %s before older queue events arrive", async action => {
    const transport = new FakeTransport();
    const current = pausedQueue();
    const restored = { ...composerDraft("Restored"), revision: 5 };
    const operateThread = vi.fn(async (_thread, request) => ({
      status: action === "restore" ? "queue_restored" : "queue_cancelled", queuedInputId: request.queuedInputId,
      mutationId: request.mutationId, queue: [], threadRevision: 9, ...(action === "restore" ? { draft: restored } : {}),
    }));
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    installSnapshot(transport, current);
    const id = current.queue[0]!.id;
    if (action === "restore") await store.restoreQueuedInput(id, current.draft);
    else await store.cancelQueuedInput(id);
    const expectCleared = () => {
      expect(store.getSnapshot().snapshot?.thread.queuePause).toBeUndefined();
      expect(store.getSnapshot().snapshot?.queue).toEqual([]);
      expect(store.getSnapshot().snapshot?.draft).toEqual(action === "restore" ? restored : current.draft);
    };
    expectCleared();
    transport.thread!.onEnvelope({
      eventId: `${hubId}.1`, projectionGeneration: "projection-1",
      event: { type: "queue_changed", generation: "projection-1", threadRevision: 8,
        items: current.queue, queuePause: current.thread.queuePause },
    });
    await vi.waitFor(() => expect(transport.thread!.getReplayCursor?.()).toBe(`${hubId}.1`));
    expectCleared();
    emitServerQueue(transport, 2, []);
    await vi.waitFor(() => expect(transport.thread!.getReplayCursor?.()).toBe(`${hubId}.2`));
    expectCleared();
  });

  it("retries only the inspected agent delivery with an idempotent queue mutation", async () => {
    const transport = new FakeTransport();
    const current = pausedQueue();
    const origin = { kind: "agent_result", callbackId: "callback-1", sourceThreadId: "other",
      sourceThreadLabel: { text: "Neon" } } as const;
    const failed: QueuedInputSummary = { ...serverQueueRow("failed"), origin: "agent_result",
      resolvedDeliveryMode: "steer", failureReason: "not_sent", inputOrigin: origin };
    current.queue = [failed];
    current.thread.queuePause!.canResume = false;
    const requeued = { ...failed, id: "requeued", state: "pending", deliveryOperationId: "fresh",
      resolvedDeliveryMode: "queue", failureReason: undefined };
    const readQueuedInput = vi.fn(async () => ({
      threadId: "thread-1", queuedInputId: failed.id, deliveryOperationId: failed.deliveryOperationId,
      origin: "agent_result", state: "failed", inputOrigin: origin, content: [{ kind: "text", text: { text: "A report" } }],
    }));
    const operateThread = vi.fn(async (_thread, request) => ({ status: "agent_result_retried",
      queuedInputId: failed.id, mutationId: request.mutationId, queue: [requeued], threadRevision: 8,
      queuePause: { id: "stop-1", canResume: true } }));
    const store = new ThreadClientStore("thread-1", { readQueuedInput, operateThread } as unknown as ApiClient, transport);
    await store.start();
    installSnapshot(transport, current);
    await expect(store.readQueuedDelivery(failed)).resolves.toEqual([
      { operationId: failed.deliveryOperationId, origin, text: "A report" },
    ]);
    await store.retryAgentResult(failed.id);
    expect(operateThread).toHaveBeenCalledExactlyOnceWith("thread-1", {
      kind: "retry_agent_result", queuedInputId: failed.id, mutationId: expect.any(String), expectedThreadRevision: 7,
    });
    expect(store.getSnapshot().snapshot?.queue).toEqual([requeued]);
    expect(store.getSnapshot().snapshot?.thread.queuePause?.id).toBe("stop-1");
    expect(canResumeQueue(store.getSnapshot().snapshot!, false)).toBe(true);
  });

  it("reads a mixed delivery with each author's text and retries it in a single operation", async () => {
    const transport = new FakeTransport();
    const current = pausedQueue();
    const origin = { kind: "agent_result", callbackId: "callback-1", sourceThreadId: "other",
      sourceThreadLabel: { text: "Neon" } } as const;
    const ref = { threadId: "51ed1648-34a8-4128-a0f2-e7d453ab0997", title: "Review" };
    const correction = `See [Review](sedes-thread:${ref.threadId})`;
    const members = [
      { queuedInputId: "a", deliveryOperationId: "first", text: correction, threadReferenceParts: ["See ", ref] },
      { queuedInputId: "b", deliveryOperationId: "second", text: "Report", origin, outcome: "completed" as const },
    ];
    const failed = queuedInputSummarySchema.parse({
      ...serverQueueRow("failed"), resolvedDeliveryMode: "steer", failureReason: "not_sent",
      batchMembers: members.map(({ text, outcome: _outcome, threadReferenceParts, ...member }) =>
        ({ ...member, preview: { text: threadReferenceParts ? "See Review" : text } })),
    });
    current.queue = [failed];
    current.thread.queuedInputCount = 2;
    current.thread.queuePause!.canResume = false;
    const readQueuedInput = vi.fn(async () => ({
      threadId: "thread-1", queuedInputId: failed.id, deliveryOperationId: failed.deliveryOperationId,
      origin: "user", state: "failed", batchMembers: members, content: [],
    }));
    const retry = queuedInputSummarySchema.parse({ ...failed, id: "next", state: "pending", deliveryOperationId: "new",
      resolvedDeliveryMode: "queue", failureReason: undefined });
    const operateThread = vi.fn(async (_thread, request) => ({ status: "agent_result_retried",
      queuedInputId: failed.id, mutationId: request.mutationId, queue: [retry], threadRevision: 8,
      queuePause: { id: "stop-1", canResume: true } }));
    const store = new ThreadClientStore("thread-1", { readQueuedInput, operateThread } as unknown as ApiClient, transport);
    await store.start();
    installSnapshot(transport, current);
    await expect(store.readQueuedDelivery(failed)).resolves.toEqual([
      { operationId: "first", text: "See Review" },
      { operationId: "second", text: "Report", origin },
    ]);
    await expect(store.readQueuedInputText(failed.id)).resolves.toBe(`${correction}\n\n---\n\nReport`);
    await expect(store.readQueuedDelivery({ ...failed, failureReason: undefined })).resolves.toEqual([
      { operationId: "first", text: "See Review" },
      { operationId: "second", text: "Report", origin },
    ]);
    await store.retryAgentResult(failed.id);
    expect(operateThread).toHaveBeenCalledExactlyOnceWith("thread-1", {
      kind: "retry_agent_result", queuedInputId: failed.id, mutationId: expect.any(String), expectedThreadRevision: 7,
    });
    const snapshot = store.getSnapshot().snapshot!;
    expect(snapshot.queue).toEqual([retry]);
    expect(snapshot.thread.queuedInputCount).toBe(2);
    expect(canResumeQueue(snapshot, false)).toBe(true);
  });

  it.each(["existing", "overtaking"] as const)("hands a blocked Send to its queue card with an %s Steer", async order => {
    const transport = new FakeTransport();
    const operateThread = vi.fn(async () => ({
      status: "delivery_queued", resolvedDeliveryMode: "submit", queuedInputId: "next-row", threadRevision: 8,
      draft: { ...composerDraft(""), revision: 5, updatedAt: "2026-08-13T22:00:00.000Z" },
    }));
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    const existing = order === "existing";
    const steer: QueuedInputSummary = { ...serverQueueRow("dispatching"), id: "steer-row", deliveryOperationId: "steer",
      sequence: existing ? 1 : 2, isHead: existing, resolvedDeliveryMode: "steer", deliveryMode: "steer" };
    const send: QueuedInputSummary = { ...serverQueueRow(), id: "next-row", deliveryOperationId: "next",
      sequence: existing ? 2 : 1, isHead: !existing };
    await store.start();
    const initial = snapshotWithDeliveryModes();
    if (existing) {
      initial.queue = [steer];
      initial.thread.queuedInputCount = 1;
    }
    installSnapshot(transport, initial);
    const draft = composerDraft("Next turn");
    store.stageComposerTransfer("next", "submit", draft);
    await store.deliver("submit", draft, "next");
    expect(store.getSnapshot().pendingComposerTransfers[0]?.presentation).toBe(existing ? "pending_queue" : "transcript");
    const rows = existing ? [steer, send] : [send, steer];
    emitServerQueue(transport, 1, rows);
    await vi.waitFor(() => expect(store.getSnapshot().snapshot?.queue).toEqual(rows));
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
    // Cancelling the waiting Send from a different device cannot expose a stale bubble.
    emitServerQueue(transport, 2, [{ ...steer, isHead: true }]);
    await vi.waitFor(() => expect(store.getSnapshot().snapshot?.queue).toHaveLength(1));
    expect(store.getSnapshot().pendingServerSubmissions).toEqual([]);
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
  });

  it.each([
    { state: "pending", batched: false, lateReceipt: false },
    { state: "pending", batched: true, lateReceipt: false },
    { state: "dispatching", batched: false, lateReceipt: false },
    { state: "dispatching", batched: true, lateReceipt: false },
    { state: "dispatching", batched: true, lateReceipt: true },
  ] as const)("moves a staged Send to the transcript after a Steer ($state, batched: $batched, late receipt: $lateReceipt)", async ({ state, batched, lateReceipt }) => {
    const transport = new FakeTransport();
    let sendReceipt!: () => void;
    const operateThread = vi.fn(() => new Promise<ThreadApplicationMutationResult>(resolve => {
      sendReceipt = () => resolve({
        status: "delivery_queued", resolvedDeliveryMode: "submit", queuedInputId: "next-row", threadRevision: 8,
        draft: { text: "", contextExcerpts: [], attachments: [], taskReferences: [],
          revision: 5, updatedAt: "2026-08-13T22:00:00.000Z" },
      });
    }));
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const initial = snapshotWithDeliveryModes();
    initial.queue = [{ ...serverQueueRow("dispatching"), id: "steer-row", deliveryOperationId: "steer",
      resolvedDeliveryMode: "steer", deliveryMode: "steer" }];
    initial.thread.queuedInputCount = 1;
    installSnapshot(transport, initial);
    const draft = composerDraft("Next turn");
    store.stageComposerTransfer("next", "submit", draft);
    const delivery = store.deliver("submit", draft, "next");
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());
    if (!lateReceipt) {
      sendReceipt();
      await delivery;
    }
    expect(store.getSnapshot().pendingComposerTransfers[0]?.presentation).toBe("pending_queue");

    // The Steer cleared before this client saw its Send. Acceptance can remove
    // the new row in the same frame, before the history event arrives.
    emitServerQueue(transport, 1, [{ ...serverQueueRow(state), id: "next-row", deliveryOperationId: "next", sequence: 2,
      ...(state === "dispatching" ? { deliveryMode: "submit" as const } : {}) }]);
    if (!batched) {
      transport.thread!.onLive?.();
      expect(store.getSnapshot().pendingComposerTransfers[0]?.presentation).toBe("transcript");
    }
    emitServerQueue(transport, 2, []);
    transport.thread!.onLive?.();
    if (lateReceipt) {
      sendReceipt();
      await delivery;
    }
    expect(store.getSnapshot().snapshot?.queue).toEqual([]);
    expect(store.getSnapshot().pendingServerSubmissions).toEqual([]);
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      { operationId: "next", presentation: "transcript", authorityState: "client_only" },
    ]);
    emitMaterializedSteer(transport, "next", 3);
    transport.thread!.onLive?.();
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
  });

  it("shows the full local native receipt before queue traffic without touching the composer", async () => {
    const text = "Complete spoken café transcript. ".repeat(100);
    const readQueuedInput = vi.fn(() => new Promise(() => {}));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { readQueuedInput } as unknown as ApiClient, transport);
    const receipt = { profileId: "profile", serverOrigin: "https://sedes.test", identity: "a".repeat(64),
      connectionGeneration: 1, threadId: "thread-1", operationId: "voice-send", queuedInputId: "voice-queue", text };
    try {
      await store.start();
      const initial = snapshotWithDeliveryModes("idle");
      installSnapshot(transport, initial);
      store.acceptNativeVoiceSubmission({ ...receipt, threadId: "other-thread" });
      expect(store.getSnapshot().pendingServerSubmissions).toEqual([]);
      store.acceptNativeVoiceSubmission(receipt);
      expect(store.getSnapshot().pendingServerSubmissions).toMatchObject([{
        operationId: "voice-send", content: [{ kind: "text", text: { text } }],
      }]);
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
      expect(store.getSnapshot().snapshot?.draft).toEqual(initial.draft);
      emitServerQueue(transport, 1, [serverQueueRow()]);
      await vi.waitFor(() => expect(store.getSnapshot().snapshot?.queue).toHaveLength(1));
      expect(store.getSnapshot().pendingServerSubmissions).toHaveLength(1);
      emitMaterializedSteer(transport, "voice-send", 2);
      await vi.waitFor(() => expect(store.getSnapshot().pendingServerSubmissions).toEqual([]));
      store.acceptNativeVoiceSubmission(receipt);
      expect(store.getSnapshot().pendingServerSubmissions).toEqual([]);
      expect(store.getSnapshot().snapshot?.draft).toEqual(initial.draft);
    } finally { store.dispose(); }
  });

  it("bridges a server send through acceptance without changing the composer draft", async () => {
    const readQueuedInput = vi.fn(async () => ({
      threadId: "thread-1", threadRevision: 9, queuedInputId: "voice-queue",
      deliveryOperationId: "voice-send", state: "accepted", origin: "user",
      resolvedDeliveryMode: "submit", createdAt: "2026-10-04T04:00:00.000Z",
      content: [{ kind: "text", text: { text: "Spoken message in full" } }],
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { readQueuedInput } as unknown as ApiClient, transport);
    try {
      await store.start();
      const initial = snapshotWithDeliveryModes("idle");
      installSnapshot(transport, initial);
      emitServerQueue(transport, 1, [serverQueueRow()]);
      // Both queue events can arrive in one animation frame, before rendering.
      emitServerQueue(transport, 2, []);
      await vi.waitFor(() => expect(store.getSnapshot().pendingServerSubmissions).toMatchObject([{
        operationId: "voice-send", phase: "accepted",
        content: [{ kind: "text", text: { text: "Spoken message in full" } }],
      }]));
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
      expect(store.getSnapshot().snapshot?.draft).toEqual(initial.draft);
      emitMaterializedSteer(transport, "voice-send", 3);
      await vi.waitFor(() => expect(store.getSnapshot().pendingServerSubmissions).toEqual([]));
      expect(store.getSnapshot().snapshot?.draft).toEqual(initial.draft);
    } finally { store.dispose(); }
  });

  it.each(["snapshot", "queue event"] as const)("publishes a remote submission tracker with its first %s before content arrives", async source => {
    const readQueuedInput = vi.fn(() => new Promise(() => {}));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { readQueuedInput } as unknown as ApiClient, transport);
    const presentations: Array<{ queued: boolean; tracked: boolean }> = [];
    const unsubscribe = store.subscribe(() => {
      const current = store.getSnapshot();
      presentations.push({
        queued: current.snapshot?.queue.some(row => row.deliveryOperationId === "voice-send") ?? false,
        tracked: current.pendingServerSubmissions.some(item => item.operationId === "voice-send"),
      });
    });
    try {
      await store.start();
      const initial = snapshotWithDeliveryModes("idle");
      if (source === "snapshot") {
        initial.queue = [serverQueueRow()];
        initial.thread.queuedInputCount = 1;
      }
      installSnapshot(transport, initial);
      if (source === "queue event") emitServerQueue(transport, 1, [serverQueueRow()]);
      await vi.waitFor(() => expect(readQueuedInput).toHaveBeenCalledOnce());
      expect(presentations.some(item => item.queued)).toBe(true);
      expect(presentations.filter(item => item.queued && !item.tracked)).toEqual([]);
      expect(store.getSnapshot().pendingServerSubmissions).toMatchObject([{
        operationId: "voice-send", phase: "sending",
      }]);
      expect(store.getSnapshot().pendingServerSubmissions[0]?.content).toBeUndefined();
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
      expect(store.getSnapshot().snapshot?.draft).toEqual(initial.draft);
    } finally { unsubscribe(); store.dispose(); }
  });

  it("retries remote submission content without sending any thread operation", async () => {
    vi.useFakeTimers();
    const readQueuedInput = vi.fn<() => Promise<QueuedInputPresentation>>(async () => { throw new Error("offline"); });
    const operateThread = vi.fn();
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { readQueuedInput, operateThread } as unknown as ApiClient, transport);
    try {
      await store.start();
      const initial = snapshotWithDeliveryModes("idle");
      installSnapshot(transport, initial);
      emitServerQueue(transport, 1, [serverQueueRow()]);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(readQueuedInput).toHaveBeenCalledTimes(8);
      expect(store.getSnapshot().pendingServerSubmissions[0]).toMatchObject({
        operationId: "voice-send", phase: "sending", contentLoadError: true,
      });
      readQueuedInput.mockResolvedValue({
        threadId: "thread-1", threadRevision: 8, queuedInputId: "voice-queue",
        deliveryOperationId: "voice-send", state: "accepted", origin: "user",
        resolvedDeliveryMode: "submit", createdAt: "2026-10-04T04:00:00.000Z",
        content: [{ kind: "text", text: { text: "Complete remote input" } }],
      });
      store.retryServerSubmissionContent("voice-send");
      store.retryServerSubmissionContent("voice-send");
      expect(store.getSnapshot().pendingServerSubmissions[0]?.contentLoadError).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(readQueuedInput).toHaveBeenCalledTimes(9);
      expect(readQueuedInput).toHaveBeenLastCalledWith("thread-1", "voice-queue", { signal: expect.any(AbortSignal) });
      expect(store.getSnapshot().pendingServerSubmissions[0]).toMatchObject({
        phase: "accepted", content: [{ kind: "text", text: { text: "Complete remote input" } }],
      });
      expect(operateThread).not.toHaveBeenCalled();
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
      expect(store.getSnapshot().snapshot?.draft).toEqual(initial.draft);
    } finally { store.dispose(); vi.useRealTimers(); }
  });

  it("keeps a failed server send in the strip after a retry within the same envelope batch", async () => {
    const readQueuedInput = vi.fn(() => new Promise(() => {}));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { readQueuedInput } as unknown as ApiClient, transport);
    try {
      await store.start();
      installSnapshot(transport, snapshotWithDeliveryModes("idle"));
      emitServerQueue(transport, 1, [serverQueueRow()]);
      await vi.waitFor(() => expect(store.getSnapshot().pendingServerSubmissions).toHaveLength(1));
      emitServerQueue(transport, 2, [serverQueueRow("failed")]);
      emitServerQueue(transport, 3, [serverQueueRow()]);
      await vi.waitFor(() => expect(store.getSnapshot().snapshot?.thread.threadRevision).toBe(10));
      expect(store.getSnapshot().pendingServerSubmissions).toEqual([]);
      expect(store.getSnapshot().snapshot?.queue).toEqual([serverQueueRow()]);
    } finally { store.dispose(); }
  });

  it.each(["cancel", "restore"] as const)("retires the captured %s operation outside the presentation limit without retargeting a later replacement", async kind => {
    const rows = Array.from({ length: 65 }, (_, index) => ({ ...serverQueueRow(),
      id: `queue-${index}`, deliveryOperationId: `send-${index}`, sequence: index + 1, isHead: index === 0 }));
    const initial = snapshotWithDeliveryModes("idle");
    initial.queue = rows;
    initial.thread.queuedInputCount = rows.length;
    const cancelledQueue = rows.slice(0, 64).map((row, index) => index === 0 ? { ...row, state: "failed" as const } : row);
    const replacement = { ...rows[64]!, deliveryOperationId: "replacement-send" };
    const restored = { ...initial.draft, text: "Restored voice input", revision: initial.draft.revision + 1 };
    let finish!: () => void;
    const operateThread = vi.fn((_threadId: string, operation: ThreadApplicationOperation) => new Promise(resolve => {
      if (operation.kind !== "cancel_queued_input" && operation.kind !== "restore_queued_input") throw new Error("Unexpected operation");
      finish = () => resolve({ status: kind === "cancel" ? "queue_cancelled" : "queue_restored",
        queuedInputId: operation.queuedInputId, mutationId: operation.mutationId, threadRevision: 8,
        queue: cancelledQueue, ...(kind === "restore" ? { draft: restored } : {}) });
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {
      operateThread, readQueuedInput: () => new Promise(() => {}),
    } as unknown as ApiClient, transport);
    try {
      await store.start();
      installSnapshot(transport, initial);
      expect(store.getSnapshot().pendingServerSubmissions).toHaveLength(64);
      const mutation = kind === "cancel" ? store.cancelQueuedInput("queue-64")
        : store.restoreQueuedInput("queue-64", initial.draft);
      await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());
      emitServerQueue(transport, 1, cancelledQueue);
      emitServerQueue(transport, 2, [...cancelledQueue, replacement]);
      await vi.waitFor(() => expect(store.getSnapshot().snapshot?.thread.threadRevision).toBe(9));
      expect(store.getSnapshot().pendingServerSubmissions.some(item => item.operationId === "replacement-send")).toBe(true);
      finish();
      await mutation;
      store.acceptNativeVoiceSubmission({ profileId: "profile", serverOrigin: "https://sedes.test", identity: "a".repeat(64),
        connectionGeneration: 1, threadId: "thread-1", operationId: "send-64", queuedInputId: null, text: "Late cancelled text" });
      const operations = store.getSnapshot().pendingServerSubmissions.map(item => item.operationId);
      expect(operations).not.toContain("send-64");
      expect(operations).toContain("replacement-send");
    } finally { store.dispose(); }
  });

  it.each(["server", "composer"] as const)("preserves cross-source order when the earlier %s send materializes", async (first) => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {
      readQueuedInput: () => new Promise(() => {}),
    } as unknown as ApiClient, transport);
    try {
      await store.start();
      installSnapshot(transport, snapshotWithDeliveryModes("idle"));
      if (first === "composer") store.stageComposerTransfer("typed-send", "submit", composerDraft("Typed"));
      emitServerQueue(transport, 1, [serverQueueRow()]);
      await vi.waitFor(() => expect(store.getSnapshot().pendingServerSubmissions).toHaveLength(1));
      if (first === "server") store.stageComposerTransfer("typed-send", "submit", composerDraft("Typed"));
      emitMaterializedSteer(transport, first === "server" ? "voice-send" : "typed-send", 2);
      await vi.waitFor(() => {
        const remaining = first === "server"
          ? store.getSnapshot().pendingComposerTransfers
          : store.getSnapshot().pendingServerSubmissions;
        expect(remaining[0]?.baselineTailItemId).toBe("user-2");
      });
    } finally { store.dispose(); }
  });

  it("retains explicit question opening intent until the thread panel can consume it", () => {
    const store = new ThreadClientStore("thread-1", {} as ApiClient, new FakeTransport());
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.getSnapshot().questionInboxOpenRevision).toBe(0);
    store.requestQuestionInboxOpen();
    expect(store.getSnapshot().questionInboxOpenRevision).toBe(1);
    expect(store.getSnapshot().questionRequests).toEqual([]);
    store.requestQuestionInboxOpen();
    expect(store.getSnapshot().questionInboxOpenRevision).toBe(2);
    expect(listener).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it("hard-resets and reconnects without a replay cursor when activity detail changes", async () => {
    let releaseHistory!: (envelope: ThreadEventEnvelope) => void;
    const loadOlderHistory = vi.fn(
      () =>
        new Promise<ThreadEventEnvelope>((resolve) => {
          releaseHistory = resolve;
        }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { loadOlderHistory } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const initial = snapshot();
    initial.history = { hasOlder: true, olderCursor: "older-1" };
    installSnapshot(transport, initial);
    store.stageComposerTransfer("pending-steer", "steer", initial.draft);
    const staleLoad = store.loadOlderHistory();

    expect(transport.threads[0]?.activityDetail).toBe("full");
    expect(transport.threads[0]?.getReplayCursor?.()).toBe(`${hubId}.0`);
    expect(store.snapshotSerializedBytes).toBeGreaterThan(0);

    store.setActivityDetail("summary");

    expect(transport.closes[0]).toHaveBeenCalledOnce();
    expect(transport.threads).toHaveLength(2);
    expect(transport.threads[1]?.activityDetail).toBe("summary");
    expect(transport.threads[1]?.getReplayCursor?.()).toBeUndefined();
    expect(store.getSnapshot()).toMatchObject({
      status: "loading",
      connection: "reconnecting",
      authoritative: false,
      historyLoading: false,
      pendingComposerTransfers: [{ operationId: "pending-steer" }],
    });
    expect(store.getSnapshot().snapshot).toBeUndefined();
    expect(store.normalized.state.generation).toBeUndefined();
    expect(store.snapshotSerializedBytes).toBe(0);

    releaseHistory({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "history_prepend",
        generation: "projection-1",
        page: {
          orderedTurnIds: [],
          turnsById: {},
          forkSource: initial.forkSource,
          summariesByTurnId: {},
          forksByTurnId: {},
          itemsById: {},
        },
      },
    });
    await expect(staleLoad).rejects.toThrow(
      "Activity detail changed while history was loading",
    );
    expect(store.getSnapshot().snapshot).toBeUndefined();
    expect(loadOlderHistory).toHaveBeenCalledWith(
      "thread-1",
      "older-1",
      10,
      "full",
    );
  });

  it("clears a cached inactive projection without reconnecting it", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    installSnapshot(transport);
    expect(store.snapshotSerializedBytes).toBeGreaterThan(0);
    expect(store.normalized.replayCursor).toBe(`${hubId}.0`);
    store.pause("inactive");

    store.setActivityDetail("summary");

    expect(transport.threads).toHaveLength(1);
    expect(store.activityDetail).toBe("summary");
    expect(store.getSnapshot().snapshot).toBeUndefined();
    expect(store.normalized.state.generation).toBeUndefined();
    expect(store.normalized.replayCursor).toBeUndefined();
    expect(store.snapshotSerializedBytes).toBe(0);
  });

  it("rolls back a staged Steer when projection reset wins before delivery starts", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread: vi.fn() } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const initial = snapshot();
    installSnapshot(transport, initial);
    store.stageComposerTransfer("steer-before-reset", "steer", initial.draft);

    const delivery = store.deliver(
      "steer",
      initial.draft,
      "steer-before-reset",
    );
    store.setActivityDetail("summary");

    await expect(delivery).rejects.toThrow(
      "Wait for the thread to reconnect and receive an authoritative snapshot.",
    );
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "steer-before-reset",
        requestState: "request_failed",
        authorityState: "rolled_back_tombstone",
        rollbackRequired: true,
        steerPhase: "sending",
      },
    ]);
    store.dispose();
  });

  it("rejects a targeted history result that resolves after an activity switch", async () => {
    let releaseSeek!: (result: ThreadHistorySeekResult) => void;
    const seekHistoryTurn = vi.fn(
      () =>
        new Promise<ThreadHistorySeekResult>((resolve) => {
          releaseSeek = resolve;
        }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { seekHistoryTurn } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);
    const staleSeek = store.seekHistoryTurn("turn-old");

    store.setActivityDetail("summary");
    releaseSeek({
      status: "found",
      targetTurnId: "turn-old",
      page: {
        orderedTurnIds: ["turn-old"],
        turnsById: {
          "turn-old": {
            id: "turn-old",
            revision: 0,
            status: "completed",
            endedBy: "agent_settled",
            orderedItemIds: [],
          },
        },
        forkSource: snapshot().forkSource,
        summariesByTurnId: {},
        forksByTurnId: {
          "turn-old": {
            sourceTurnId: "turn-old",
            expectedTurnRevision: 0,
            available: false,
            unavailableReason: { text: "Unavailable." },
          },
        },
        itemsById: {},
      },
    });

    await expect(staleSeek).rejects.toThrow(
      "Activity detail changed while history was loading",
    );
    expect(store.getSnapshot().snapshot).toBeUndefined();
    expect(store.snapshotSerializedBytes).toBe(0);
    expect(seekHistoryTurn).toHaveBeenCalledWith(
      "thread-1",
      "turn-old",
      "full",
    );
  });

  it("fails closed when a stream sends activity from the other projection", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      {} as ApiClient,
      transport,
      "summary",
    );
    await store.start();
    const leaked = snapshot();
    leaked.turnsById["turn-1"] = {
      ...leaked.turnsById["turn-1"]!,
      orderedItemIds: ["reasoning-1"],
    };
    leaked.itemsById["reasoning-1"] = {
      id: "reasoning-1",
      turnId: "turn-1",
      kind: "reasoning",
      status: "completed",
      revision: 0,
      markdown: { text: "must not cross the summary boundary" },
    };

    expect(() => installSnapshot(transport, leaked)).toThrow(
      "wrong activity detail projection",
    );
    expect(store.getSnapshot().snapshot).toBeUndefined();
    expect(store.snapshotSerializedBytes).toBe(0);

    const fullTransport = new FakeTransport();
    const fullStore = new ThreadClientStore(
      "thread-1",
      {} as ApiClient,
      fullTransport,
      "full",
    );
    await fullStore.start();
    const improperlySummarized = snapshot();
    improperlySummarized.turnsById["turn-1"] = {
      ...improperlySummarized.turnsById["turn-1"]!,
      orderedItemIds: ["summary-1"],
    };
    improperlySummarized.itemsById["summary-1"] = {
      id: "summary-1",
      turnId: "turn-1",
      kind: "activity_summary",
      activityKind: "tool",
      status: "completed",
      revision: 0,
    };
    expect(() => installSnapshot(fullTransport, improperlySummarized)).toThrow(
      "wrong activity detail projection",
    );
    expect(fullStore.getSnapshot().snapshot).toBeUndefined();
  });

  it("includes task identity in a selected-skill pending-Steer preview", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    installSnapshot(transport);

    store.stageComposerTransfer("skill-task-steer", "steer", {
      text: "",
      selectedSkillId: "skill-review",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [
        {
          taskId: "84f9a3b0-9c14-456d-b08d-58d325d869d0",
          titleSnapshot: "Resolve exact task",
        },
      ],
      revision: 1,
    });

    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "skill-task-steer",
        mode: "steer",
        presentation: "pending_steer",
        steerPhase: "sending",
        captured: {
          text: "",
          selectedSkillId: "skill-review",
          taskReferences: [
            {
              taskId: "84f9a3b0-9c14-456d-b08d-58d325d869d0",
              titleSnapshot: "Resolve exact task",
            },
          ],
        },
      },
    ]);
  });

  it("surfaces why a recovered fork was discarded", async () => {
    const operateThread = vi.fn(async () => ({
      status: "aborted" as const,
      diagnostic: "An earlier attempt of this fork already created its Claude session, but that history does not match the selected turn.",
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("idle"));
    await expect(store.recoverUncertain()).rejects.toThrow(
      "The fork was discarded. An earlier attempt of this fork already created its Claude session",
    );
    expect(operateThread).toHaveBeenCalledWith("thread-1", { kind: "recover_uncertain" });
    expect(store.getSnapshot().actionError).toContain("The fork was discarded.");
    store.dispose();
  });

  it("captures conversation targeting without binding delivery to the observed turn", async () => {
    const draft = composerDraft("Use the revised approach");
    const cleared = { ...composerDraft(""), revision: draft.revision + 1 };
    const operateThread = vi.fn(async () => ({
      status: "delivery_queued" as const,
      resolvedDeliveryMode: "steer" as const,
      queuedInputId: "queued-conversation-steer",
      threadRevision: 9,
      draft: cleared,
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const current = snapshotWithDeliveryModes("running");
    current.capabilities.deliveryModes = current.capabilities.deliveryModes.map(mode => ({
      ...mode, steerTarget: mode.id === "steer" ? "conversation" : null,
    }));
    installSnapshot(transport, current);
    store.stageComposerTransfer("conversation-steer", "steer", draft);
    await store.deliver("steer", draft, "conversation-steer");
    expect(operateThread).toHaveBeenCalledWith("thread-1", expect.objectContaining({
      mode: "steer", steerTarget: { kind: "conversation" }, mutationId: "conversation-steer",
    }));

    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
      steerTarget: { kind: "conversation" }, authorityState: "client_only",
    });
    store.dispose();
  });

  it.each(["queue event", "snapshot", "batched reset"])("hands a conversation Steer to its exact durable row via %s", async (delivery) => {
    let resolveRequest!: (value: ThreadApplicationMutationResult) => void;
    const operateThread = vi.fn(() => new Promise<ThreadApplicationMutationResult>(resolve => { resolveRequest = resolve; }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const current = snapshotWithDeliveryModes("running");
    current.capabilities.deliveryModes = current.capabilities.deliveryModes.map(mode => ({
      ...mode, steerTarget: mode.id === "steer" ? "conversation" : null,
    }));
    installSnapshot(transport, current);
    const draft = composerDraft("Do not resend this uncertain input");
    store.stageComposerTransfer("conversation-steer", "steer", draft);
    const request = store.deliver("steer", draft, "conversation-steer").catch(error => error);
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());
    const queued: QueuedInputSummary = { ...serverQueueRow("dispatching"), id: "steer-row",
      deliveryOperationId: "conversation-steer", resolvedDeliveryMode: "steer", requestedDeliveryMode: "steer", deliveryMode: "steer", preview: { text: draft.text } };
    emitServerQueue(transport, 1, [queued]);
    await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers[0]?.authorityState).toBe("queue_owned"));
    const uncertain = { ...queued, state: "uncertain" as const };
    if (delivery !== "snapshot") {
      emitServerQueue(transport, 2, [uncertain]);
      if (delivery === "batched reset") emitServerQueue(transport, 3, []);
    }
    else transport.thread!.onEnvelope({ eventId: `${hubId}.2`, projectionGeneration: "projection-1", event: {
      type: "snapshot", generation: "projection-1", snapshot: { ...store.getSnapshot().snapshot!, queue: [uncertain] },
    } });
    await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers).toEqual([]));
    expect(store.getSnapshot().snapshot!.queue).toEqual(
      delivery === "batched reset" ? [] : [uncertain],
    );
    // Reset/dismissal owns removal. A late failed HTTP result must not recreate
    // the card or restore possibly-consumed text into the composer.
    if (delivery !== "batched reset") emitServerQueue(transport, 3, []);
    resolveRequest({ status: "recovery_required", retryable: false, draft });
    expect(await request).toBeInstanceOf(DeliveryRecoveryRequiredError);
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
    store.dispose();
  });


  it.each(["accepted", "queued", "lost response"])("keeps a %s composer Steer after queue removal until its exact message", async (receipt) => {
    let finish!: () => void;
    const draft = composerDraft("Keep this visible until materialization");
    const cleared = { text: "" as const, contextExcerpts: [] as [], attachments: [] as [], taskReferences: [] as [], revision: 5, updatedAt: "2026-08-13T22:00:00.000Z" };
    const operateThread = vi.fn(() => new Promise<ThreadApplicationMutationResult>((resolve, reject) => {
      finish = () => receipt === "lost response" ? reject(new TypeError("lost response")) : resolve(receipt === "queued"
        ? { status: "delivery_queued", resolvedDeliveryMode: "steer", queuedInputId: "steer-row", threadRevision: 8, draft: cleared }
        : { status: "delivery_accepted", resolvedDeliveryMode: "steer", operationId: "retained-steer", threadRevision: 8, draft: cleared });
    }));
    const readAbandonedInputOperations = vi.fn(async (threadId: string) => ({ threadId, abandonedOperationIds: [] }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread, readAbandonedInputOperations } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport, snapshotWithDeliveryModes("running"));
    store.stageComposerTransfer("retained-steer", "steer", draft);
    const request = store.deliver("steer", draft, "retained-steer").catch(error => error);
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());
    emitServerQueue(transport, 1, [{ ...serverQueueRow("dispatching"), id: "steer-row", deliveryOperationId: "retained-steer", resolvedDeliveryMode: "steer", deliveryMode: "steer" }]);
    await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers[0]?.authorityState).toBe("queue_owned"));
    finish(); await request; emitServerQueue(transport, 2, []);
    await vi.waitFor(() => expect(store.getSnapshot().snapshot!.thread.threadRevision).toBe(9));
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([{ operationId: "retained-steer", rollbackRequired: false }]);
    expect(store.getSnapshot().snapshot!.itemsById).toEqual({});
    await vi.waitFor(() => expect(readAbandonedInputOperations).toHaveBeenCalled());
    expect(store.getSnapshot().pendingComposerTransfers).toHaveLength(1);
    emitMaterializedSteer(transport, "retained-steer", 3);
    await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers).toEqual([]));
  });

  it("retires a queue-owned Steer withdrawn by another client while the turn stays running", async () => {
    const draft = composerDraft("Withdraw this pending Steer elsewhere");
    const operateThread = vi.fn(async () => ({ status: "delivery_queued", resolvedDeliveryMode: "steer", queuedInputId: "withdrawn-row", threadRevision: 8,
      draft: { text: "", contextExcerpts: [], attachments: [], taskReferences: [], revision: 5, updatedAt: "2026-08-13T22:00:00.000Z" } }));
    let withdrawn = false;
    const readAbandonedInputOperations = vi.fn(async (threadId: string, ids: string[]) => ({ threadId,
      abandonedOperationIds: withdrawn ? ids.filter(id => id === "withdrawn-steer") : [] }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread, readAbandonedInputOperations } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport, snapshotWithDeliveryModes("running"));
    store.stageComposerTransfer("withdrawn-steer", "steer", draft);
    await store.deliver("steer", draft, "withdrawn-steer");
    emitServerQueue(transport, 1, [{ ...serverQueueRow("pending"), id: "withdrawn-row", deliveryOperationId: "withdrawn-steer",
      requestedDeliveryMode: "steer", resolvedDeliveryMode: "steer" }]);
    await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers[0]?.authorityState).toBe("queue_owned"));
    withdrawn = true;
    emitServerQueue(transport, 2, []);
    await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers).toEqual([]));
    expect(store.getSnapshot().snapshot?.runState).toBe("running");
    expect(store.getSnapshot().snapshot?.itemsById).toEqual({});
    expect(operateThread).toHaveBeenCalledOnce();
    expect(readAbandonedInputOperations).toHaveBeenCalledWith("thread-1", ["withdrawn-steer"], expect.any(AbortSignal));
  });

  it.each(["dispatching", "missed queue", "lost response"])("retires only exact abandoned composer Steers after reset: %s", async (race) => {
    const draft = composerDraft("Never resend the abandoned text");
    const operateThread = vi.fn(async () => {
      if (race === "lost response") throw new TypeError("lost response");
      return { status: "delivery_queued", resolvedDeliveryMode: "steer", queuedInputId: "steer-row", threadRevision: 8, draft: { ...draft, text: "", revision: 5 } };
    });
    let abandoned = false;
    const readAbandonedInputOperations = vi.fn(async (threadId: string, ids: string[]) => ({ threadId,
      abandonedOperationIds: abandoned ? ids.filter(id => id === "reset-steer") : [] }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread, readAbandonedInputOperations } as unknown as ApiClient, transport);
    await store.start();
    const current = snapshotWithDeliveryModes("running");
    current.capabilities.deliveryModes = current.capabilities.deliveryModes.map(mode => ({ ...mode, steerTarget: mode.id === "steer" ? "conversation" : null }));
    installSnapshot(transport, current); store.stageComposerTransfer("reset-steer", "steer", draft);
    await store.deliver("steer", draft, "reset-steer").catch(() => undefined);
    if (race === "dispatching") {
      emitServerQueue(transport, 1, [{ ...serverQueueRow("dispatching"), id: "steer-row", deliveryOperationId: "reset-steer", resolvedDeliveryMode: "steer", deliveryMode: "steer" }]);
      await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers[0]?.authorityState).toBe("queue_owned"));
    }
    abandoned = true;
    transport.thread!.onEnvelope({ eventId: `${hubId}.${race === "dispatching" ? 2 : 1}`, projectionGeneration: "projection-1", event: {
      type: "snapshot", generation: "projection-1", snapshot: { ...snapshotWithDeliveryModes("idle"), queue: [],
        capabilities: { ...snapshotWithDeliveryModes("idle").capabilities, revision: current.capabilities.revision + 1 },
        thread: { ...current.thread, runState: "idle", threadRevision: 20 } },
    } });
    transport.thread!.onLive?.(); transport.thread!.onConnection("connected");
    await vi.waitFor(() => expect(store.getSnapshot().authoritative).toBe(true));
    await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers).toEqual([]));
    expect(readAbandonedInputOperations).toHaveBeenCalledWith("thread-1", ["reset-steer"], expect.any(AbortSignal));
    expect(operateThread).toHaveBeenCalledOnce();
  });

  it.each(["pending receipt", "late recovery receipt", "failed source input"])("retires a queued Steer reset without an uncertain event: %s", async (race) => {
    let resolve!: (value: ThreadApplicationMutationResult) => void;
    const operateThread = vi.fn(() => new Promise<ThreadApplicationMutationResult>(done => { resolve = done; }));
    let abandoned: string | undefined;
    const readAbandonedInputOperations = vi.fn(async (threadId: string, ids: string[]) => ({ threadId,
      abandonedOperationIds: ids.filter(id => id === abandoned) }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread, readAbandonedInputOperations } as unknown as ApiClient, transport);
    await store.start(); const current = snapshotWithDeliveryModes("running");
    const queued: QueuedInputSummary = { ...serverQueueRow(), id: "queued-reset", requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue",
      ...(race === "failed source input" ? { deliveryOperationId: "question:20000000-0000-4000-8000-000000000001:2" } : {}) };
    current.queue = [queued]; current.thread = { ...current.thread, queuedInputCount: 1 }; installSnapshot(transport, current);
    const request = store.steerQueuedInput(queued.id);
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());
    const operationId = store.getSnapshot().pendingQueuedSteers[0]!.operationId;
    if (race !== "late recovery receipt") {
      resolve({ status: "queue_steer_in_progress", queuedInputId: queued.id, operationId, threadRevision: 8,
        queue: [{ ...queued, deliveryOperationId: operationId, state: "dispatching", resolvedDeliveryMode: "steer", deliveryMode: "steer" }] });
      await request;
    }
    abandoned = race === "failed source input" ? queued.deliveryOperationId : operationId;
    transport.thread!.onEnvelope({ eventId: `${hubId}.1`, projectionGeneration: "projection-1",
      event: { type: "queue_changed", generation: "projection-1", threadRevision: 9, items: [] } });
    transport.thread!.onLive?.(); transport.thread!.onConnection("connected");
    await vi.waitFor(() => expect(store.getSnapshot().pendingQueuedSteers).toEqual([]));
    if (race === "late recovery receipt") {
      resolve({ status: "queue_steer_recovery_required", queuedInputId: queued.id, operationId, retryable: true, threadRevision: 9, queue: [] });
      await expect(request).resolves.toBeUndefined();
    }
    expect(store.getSnapshot().pendingQueuedSteers).toEqual([]);
    expect(operateThread).toHaveBeenCalledOnce();
  });

  it("does not retire or restore an uncertain conversation Steer from idle or an unrelated queue row", async () => {
    const operateThread = vi.fn(async () => { throw new TypeError("lost response"); });
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const current = snapshotWithDeliveryModes("running");
    current.capabilities.deliveryModes = current.capabilities.deliveryModes.map(mode => ({
      ...mode, steerTarget: mode.id === "steer" ? "conversation" : null,
    }));
    installSnapshot(transport, current);
    const draft = composerDraft("Keep exact uncertainty");
    store.stageComposerTransfer("conversation-steer", "steer", draft);
    await expect(store.deliver("steer", draft, "conversation-steer")).rejects.toThrow("lost response");
    emitServerQueue(transport, 1, [{ ...serverQueueRow("uncertain"), resolvedDeliveryMode: "steer", requestedDeliveryMode: "steer", deliveryMode: "steer" }]);
    transport.thread!.onEnvelope({ eventId: `${hubId}.2`, projectionGeneration: "projection-1", event: {
      type: "snapshot", generation: "projection-1", snapshot: { ...snapshotWithDeliveryModes("idle"), queue: [],
        thread: { ...current.thread, runState: "idle", threadRevision: 100 } },
    } });
    await vi.waitFor(() => expect(store.getSnapshot().snapshot?.runState).toBe("idle"));
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      { operationId: "conversation-steer", steerPhase: "unconfirmed", rollbackRequired: false },
    ]);
    store.dispose();
  });

  it("submits the observed Steer target when capability settles before the request", async () => {
    const draft = composerDraft("Capability changed");
    const cleared = {
      ...composerDraft(""),
      revision: draft.revision + 1,
      updatedAt: "2026-08-07T07:00:00.000Z",
    };
    const operateThread = vi.fn(async () => ({
      status: "delivery_queued" as const,
      resolvedDeliveryMode: "submit" as const,
      queuedInputId: "queued-capability-steer",
      threadRevision: 9,
      draft: cleared,
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("running"));
    store.stageComposerTransfer("capability-steer", "steer", draft);
    const current = store.getSnapshot().snapshot!;
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "capabilities_changed",
        generation: "projection-1",
        threadRevision: 8,
        capabilities: {
          ...current.capabilities,
          revision: "capability-steer-unavailable",
          deliveryModes: current.capabilities.deliveryModes.map((mode) =>
            mode.id === "steer"
              ? {
                  ...mode,
                  available: false,
                  unavailableReason: { text: "Steer is no longer available." },
                }
              : mode,
          ),
        },
        providerFeatures: current.providerFeatures,
      },
    });
    await vi.waitFor(() =>
      expect(
        store
          .getSnapshot()
          .snapshot?.capabilities.deliveryModes.find(({ id }) => id === "steer")
          ?.available,
      ).toBe(false),
    );

    await expect(
      store.deliver("steer", draft, "capability-steer"),
    ).resolves.toEqual({ draft: cleared, resolvedDeliveryMode: "submit" });
    expect(operateThread).toHaveBeenCalledWith("thread-1", {
      kind: "deliver",
      mode: "steer",
      mutationId: "capability-steer",
      expectedThreadRevision: 8,
      expectedDraftRevision: draft.revision,
      steerTarget: { kind: "turn", turnId: "turn-1" },
    });
    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
      operationId: "capability-steer",
      requestState: "receipt_received",
      authorityState: "client_only",
      queuedInputId: "queued-capability-steer",
    });
  });

  it("uses the caller-prepared operation ID for an optimistic submit", async () => {
    const operateThread = vi.fn(async () => ({
      status: "delivery_queued" as const,
      resolvedDeliveryMode: "submit" as const,
      queuedInputId: "queued-submit",
      threadRevision: 8,
      draft: {
        ...composerDraft(""),
        revision: 5,
        updatedAt: "2026-08-13T22:00:00.000Z",
      },
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    const draft = composerDraft();

    store.stageComposerTransfer("prepared-submit", "submit", draft, {
      selectedSkillLabel: "Review",
    });
    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
      operationId: "prepared-submit",
      mode: "submit",
      presentation: "transcript",
      requestState: "saving",
      authorityState: "client_only",
      capturedPresentation: { selectedSkillLabel: "Review" },
    });

    await expect(
      store.deliver("submit", draft, "prepared-submit"),
    ).resolves.toMatchObject({ draft: { revision: 5 }, resolvedDeliveryMode: "submit" });
    expect(operateThread).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({ mutationId: "prepared-submit" }),
    );
    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
      requestState: "receipt_received",
      acceptanceEvidence: "durably_queued",
      queuedInputId: "queued-submit",
    });
  });

  it("keeps an accepted submit bridged when its queue row retires before exact materialization", async () => {
    const operateThread = vi.fn(async () => ({
      status: "delivery_queued" as const,
      resolvedDeliveryMode: "submit" as const,
      queuedInputId: "accepted-submit-row",
      threadRevision: 8,
      draft: {
        ...composerDraft(""),
        revision: 5,
        updatedAt: "2026-08-13T22:00:00.000Z",
      },
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    const draft = composerDraft("Accepted before projection");

    store.stageComposerTransfer("accepted-submit", "submit", draft);
    await store.deliver("submit", draft, "accepted-submit");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [],
      },
    });

    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
        {
          operationId: "accepted-submit",
          requestState: "receipt_received",
          acceptanceEvidence: "durably_queued",
          authorityState: "client_only",
        },
      ]),
    );
    expect(store.getSnapshot().actionError).toBeUndefined();

    emitMaterializedSteer(transport, "accepted-submit", 2);
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]),
    );
    expect(store.getSnapshot().actionError).toBeUndefined();
  });

  it("rejects mode-incompatible and identity-mismatched delivery receipts", async () => {
    const cleared = {
      text: "" as const,
      contextExcerpts: [] as [],
      attachments: [] as [],
      taskReferences: [] as [],
      revision: 5,
      updatedAt: "2026-08-13T22:00:00.000Z",
    };
    const retained = {
      ...composerDraft("Retained"),
      updatedAt: "2026-08-13T22:00:00.000Z",
    };
    const cases = [
      {
        label: "submit accepted for another operation",
        mode: "submit" as const,
        result: {
          status: "delivery_accepted" as const,
          resolvedDeliveryMode: "steer" as const,
          operationId: "another-operation",
          threadRevision: 8,
          draft: cleared,
        },
        error: "invalid authoritative draft receipt",
      },
      {
        label: "submit reported pending materialization",
        mode: "submit" as const,
        result: {
          status: "delivery_pending_materialization" as const,
          operationId: "tested-operation",
          threadRevision: 8,
          draft: retained,
        },
        error: "invalid pending-materialization receipt",
      },
    ];

    for (const testCase of cases) {
      const operateThread = vi.fn(async () => testCase.result);
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        { operateThread } as unknown as ApiClient,
        transport,
      );
      await store.start();
      const current = snapshotWithDeliveryModes("idle");
      installSnapshot(
        transport,
        testCase.label === "submit accepted for another operation"
          ? {
              ...current,
              thread: { ...current.thread, backingState: "unbound" },
            }
          : current,
      );
      const draft = composerDraft(testCase.label);
      store.stageComposerTransfer("tested-operation", testCase.mode, draft);

      await expect(
        store.deliver(testCase.mode, draft, "tested-operation"),
      ).rejects.toThrow(testCase.error);
      const transfer = store.getSnapshot().pendingComposerTransfers[0];
      expect(transfer).toMatchObject({
        mode: testCase.mode,
        requestState: "request_failed",
        authorityState: "rolled_back_tombstone",
        rollbackRequired: true,
      });
      store.dispose();
    }
  });

  it("accepts the queued receipt required by explicit Queue delivery", async () => {
    const operateThread = vi.fn(async () => ({
      status: "delivery_queued" as const,
      resolvedDeliveryMode: "submit" as const,
      queuedInputId: "explicit-queue-row",
      threadRevision: 8,
      draft: {
        text: "" as const,
        contextExcerpts: [] as [],
        attachments: [] as [],
        taskReferences: [] as [],
        revision: 5,
        updatedAt: "2026-08-13T22:00:00.000Z",
      },
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    const draft = composerDraft("Queue this");
    store.stageComposerTransfer("explicit-queue-operation", "queue", draft);

    await expect(
      store.deliver("queue", draft, "explicit-queue-operation"),
    ).resolves.toMatchObject({ draft: { revision: 5 }, resolvedDeliveryMode: "submit" });
    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
      mode: "queue",
      resolvedDeliveryMode: "submit",
      presentation: "transcript",
      requestState: "receipt_received",
      acceptanceEvidence: "durably_queued",
      queuedInputId: "explicit-queue-row",
    });
  });

  it.each([
    {
      requested: "submit" as const,
      resolved: "steer" as const,
      presentation: "pending_steer" as const,
    },
    {
      requested: "submit" as const,
      resolved: "queue" as const,
      presentation: "pending_queue" as const,
    },
    {
      requested: "steer" as const,
      resolved: "submit" as const,
      presentation: "transcript" as const,
    },
  ])(
    "remaps $requested presentation to authoritative $resolved",
    async ({ requested, resolved, presentation }) => {
      const operateThread = vi.fn(async () => ({
        status: "delivery_queued" as const,
        resolvedDeliveryMode: resolved,
        queuedInputId: "resolved-row",
        threadRevision: 8,
        draft: {
          ...composerDraft(""),
          revision: 5,
          updatedAt: "2026-08-13T22:00:00.000Z",
        },
      }));
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        { operateThread } as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport, snapshotWithDeliveryModes("running"));
      const draft = composerDraft("Resolve this");
      store.stageComposerTransfer("resolved-operation", requested, draft);

      await expect(store.deliver(requested, draft, "resolved-operation")).resolves.toMatchObject({ resolvedDeliveryMode: resolved });

      expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
        mode: requested,
        resolvedDeliveryMode: resolved,
        presentation,
        ...(resolved === "steer" ? { steerPhase: "steering" } : {}),
      });
      store.dispose();
    },
  );

  it("revision-fences a second real delivery until the first receipt reaches SSE", async () => {
    const operateThread = vi
      .fn()
      .mockResolvedValueOnce({
        status: "delivery_queued" as const,
        resolvedDeliveryMode: "submit" as const,
        queuedInputId: "queued-first",
        threadRevision: 8,
        draft: {
          ...composerDraft(""),
          revision: 5,
          updatedAt: "2026-08-13T22:00:00.000Z",
        },
      })
      .mockResolvedValueOnce({
        status: "delivery_accepted" as const,
        resolvedDeliveryMode: "submit" as const,
        operationId: "second-receipt",
        threadRevision: 9,
        draft: {
          ...composerDraft(""),
          revision: 6,
          updatedAt: "2026-08-13T22:00:01.000Z",
        },
      });
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    const first = composerDraft("First");
    store.stageComposerTransfer("first-receipt", "submit", first);
    await store.deliver("submit", first, "first-receipt");
    expect(store.getSnapshot().pendingDeliveryThreadRevision).toBe(8);
    expect(() =>
      store.stageComposerTransfer("second-receipt", "submit", {
        ...composerDraft("Second"),
        revision: 5,
      }),
    ).toThrow("Wait for the pending delivery to resolve");

    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [
          {
            id: "queued-first",
            deliveryOperationId: "first-receipt",
            resolvedDeliveryMode: "submit" as const,
            sequence: 1,
            origin: "user",
            isHead: true,
            state: "pending",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "First" },
            createdAt: "2026-08-13T22:00:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined(),
    );

    const second = { ...composerDraft("Second"), revision: 5 };
    store.stageComposerTransfer("second-receipt", "submit", second);
    await store.deliver("submit", second, "second-receipt");
    expect(operateThread).toHaveBeenLastCalledWith(
      "thread-1",
      expect.objectContaining({
        mutationId: "second-receipt",
        expectedThreadRevision: 8,
        expectedDraftRevision: 5,
      }),
    );
    expect(store.getSnapshot().pendingDeliveryThreadRevision).toBe(9);
  });

  it("admits a second Steer after the first durable receipt reaches SSE without waiting for materialization", async () => {
    const operateThread = vi
      .fn()
      .mockResolvedValueOnce({
        status: "delivery_queued" as const,
        resolvedDeliveryMode: "steer" as const,
        queuedInputId: "queued-steer-first",
        threadRevision: 8,
        draft: {
          ...composerDraft(""),
          revision: 5,
          updatedAt: "2026-08-13T22:00:00.000Z",
        },
      })
      .mockResolvedValueOnce({
        status: "delivery_queued" as const,
        resolvedDeliveryMode: "steer" as const,
        queuedInputId: "queued-steer-second",
        threadRevision: 9,
        draft: {
          ...composerDraft(""),
          revision: 6,
          updatedAt: "2026-08-13T22:00:01.000Z",
        },
      });
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("running"));
    const first = composerDraft("First steer");
    store.stageComposerTransfer("first-steer", "steer", first);
    await store.deliver("steer", first, "first-steer");

    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [
          {
            id: "queued-steer-first",
            deliveryOperationId: "first-steer",
            resolvedDeliveryMode: "steer" as const,
            requestedDeliveryMode: "steer",
            sequence: 1,
            origin: "user",
            isHead: true,
            state: "dispatching",
            deliveryMode: "steer",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "First steer" },
            createdAt: "2026-08-13T22:00:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined(),
    );

    const second = { ...composerDraft("Second steer"), revision: 5 };
    store.stageComposerTransfer("second-steer", "steer", second);
    await store.deliver("steer", second, "second-steer");

    expect(operateThread).toHaveBeenLastCalledWith(
      "thread-1",
      expect.objectContaining({
        mode: "steer",
        mutationId: "second-steer",
        expectedThreadRevision: 8,
        expectedDraftRevision: 5,
      }),
    );
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "first-steer",
        authorityState: "queue_owned",
      },
      {
        operationId: "second-steer",
        requestState: "receipt_received",
        acceptanceEvidence: "durably_queued",
      },
    ]);
  });

  it.each(["queue", "history"] as const)("reconciles every batched Steer when %s arrives first and the last receipt is late", async order => {
    const transport = new FakeTransport();
    const receipt = (index: number) => ({
      status: "delivery_queued" as const, resolvedDeliveryMode: "steer" as const,
      queuedInputId: `row-${index}`, threadRevision: 7 + index,
      draft: { ...composerDraft(""), revision: 4 + index, updatedAt: "2026-08-13T22:00:00.000Z" },
    });
    let finish!: (result: ReturnType<typeof receipt>) => void;
    const operateThread = vi.fn().mockResolvedValueOnce(receipt(1))
      .mockImplementationOnce(() => new Promise<ReturnType<typeof receipt>>(resolve => { finish = resolve; }));
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("running"));
    const original = (index: number) => ({
      queuedInputId: `row-${index}`, deliveryOperationId: `member-${index}`, text: "same text",
    });
    await deliverPreparedSteer(store, composerDraft("same text"), "member-1");
    emitServerQueue(transport, 1, [{
      ...serverQueueRow(), id: "row-1", deliveryOperationId: "member-1", resolvedDeliveryMode: "steer",
    }]);
    await vi.waitFor(() => expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined());
    const pending = deliverPreparedSteer(store, { ...composerDraft("same text"), revision: 5 }, "member-2");
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledTimes(2));
    const batchMembers = [original(1), original(2)];
    const claim = (sequence: number) => emitServerQueue(transport, sequence, [{
      ...serverQueueRow("dispatching"), id: "parent", deliveryOperationId: "delivery",
      deliveryMode: "steer", resolvedDeliveryMode: "steer",
      batchMembers: batchMembers.map(({ text, ...member }) => ({ ...member, preview: { text } })),
    }]);
    const materialize = (sequence: number) => transport.thread!.onEnvelope({
      eventId: `${hubId}.${sequence}`, projectionGeneration: "projection-1",
      event: { type: "item_upsert", generation: "projection-1", item: {
        id: "user-parent", turnId: "turn-1", kind: "user_message", status: "completed",
        revision: 0, deliveryOperationId: "delivery", content: [], batchMembers,
      } },
    });
    if (order === "queue") {
      claim(2);
      await vi.waitFor(() => expect(store.getSnapshot().snapshot!.thread.queuedInputCount).toBe(2));
      finish(receipt(2));
      await pending;
      expect(store.getSnapshot().pendingComposerTransfers.map(transfer => transfer.queuedInputId)).toEqual(["parent", "parent"]);
      materialize(3);
    } else {
      materialize(2);
      await vi.waitFor(() => expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
        { operationId: "member-2", authorityState: "materialized" },
      ]));
      claim(3);
      finish(receipt(2));
      await pending;
    }
    await vi.waitFor(() => {
      expect(store.getSnapshot().snapshot!.thread.queuedInputCount).toBe(2);
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
    });
    emitServerQueue(transport, 4, []);
    await vi.waitFor(() => expect(store.getSnapshot().snapshot!.thread.queuedInputCount).toBe(0));
    expect(store.getSnapshot().pendingServerSubmissions).toEqual([]);
  });

  it("admits a second and third Steer while earlier Steers await materialization and clears each by exact evidence", async () => {
    const receipt = (index: number) => ({
      status: "delivery_queued" as const,
      resolvedDeliveryMode: "steer" as const,
      queuedInputId: `steer-row-${index}`,
      threadRevision: 7 + index,
      draft: {
        ...composerDraft(""),
        revision: 4 + index,
        updatedAt: "2026-08-13T22:00:00.000Z",
      },
    });
    const operateThread = vi
      .fn()
      .mockResolvedValueOnce(receipt(1))
      .mockResolvedValueOnce(receipt(2))
      .mockResolvedValueOnce(receipt(3));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("running"));
    const row = (index: number) => ({
      id: `steer-row-${index}`,
      deliveryOperationId: `steer-${index}`,
      resolvedDeliveryMode: "steer" as const,
      requestedDeliveryMode: "steer" as const,
      sequence: index,
      origin: "user" as const,
      isHead: index === 1,
      state: "dispatching" as const,
      deliveryMode: "steer" as const,
      attachmentCount: 0,
      taskCount: 0,
      preview: { text: `Steer ${index}` },
      createdAt: "2026-08-13T22:00:00.000Z",
    });
    let eventSequence = 0;
    const publishQueue = (threadRevision: number, indexes: number[]) => {
      eventSequence += 1;
      transport.thread?.onEnvelope({
        eventId: `${hubId}.${eventSequence}`,
        projectionGeneration: "projection-1",
        event: {
          type: "queue_changed",
          generation: "projection-1",
          threadRevision,
          items: indexes.map(row),
        },
      });
    };

    for (const index of [1, 2, 3]) {
      const draft = { ...composerDraft(`Steer ${index}`), revision: 3 + index };
      store.stageComposerTransfer(`steer-${index}`, "steer", draft);
      await store.deliver("steer", draft, `steer-${index}`);
      expect(store.getSnapshot().pendingDeliveryThreadRevision).toBe(7 + index);
      publishQueue(
        7 + index,
        Array.from({ length: index }, (_, offset) => offset + 1),
      );
      // Only the receipt revision fences the next Steer; the earlier Steers
      // are still unconfirmed when it is admitted.
      await vi.waitFor(() =>
        expect(
          store.getSnapshot().pendingDeliveryThreadRevision,
        ).toBeUndefined(),
      );
    }
    expect(operateThread).toHaveBeenCalledTimes(3);
    expect(operateThread).toHaveBeenLastCalledWith(
      "thread-1",
      expect.objectContaining({
        mode: "steer",
        mutationId: "steer-3",
        expectedThreadRevision: 9,
      }),
    );
    expect(
      store.getSnapshot().pendingComposerTransfers.map((transfer) => ({
        operationId: transfer.operationId,
        authorityState: transfer.authorityState,
        steerPhase: transfer.steerPhase,
      })),
    ).toEqual([
      { operationId: "steer-1", authorityState: "queue_owned", steerPhase: "steering" },
      { operationId: "steer-2", authorityState: "queue_owned", steerPhase: "steering" },
      { operationId: "steer-3", authorityState: "queue_owned", steerPhase: "steering" },
    ]);

    // Evidence for the middle Steer clears only that Steer.
    eventSequence += 1;
    emitMaterializedSteer(transport, "steer-2", eventSequence);
    await vi.waitFor(() =>
      expect(
        store.getSnapshot().pendingComposerTransfers.map(
          ({ operationId }) => operationId,
        ),
      ).toEqual(["steer-1", "steer-3"]),
    );
    publishQueue(11, [1, 3]);
    eventSequence += 1;
    emitMaterializedSteer(transport, "steer-1", eventSequence);
    await vi.waitFor(() =>
      expect(
        store.getSnapshot().pendingComposerTransfers.map(
          ({ operationId }) => operationId,
        ),
      ).toEqual(["steer-3"]),
    );
    eventSequence += 1;
    emitMaterializedSteer(transport, "steer-3", eventSequence);
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]),
    );
  });

  it("drops a queue-owned Steer transfer when its unsent row is cancelled", async () => {
    const operateThread = vi.fn(
      async (_threadId: string, operation: ThreadApplicationOperation) => {
        if (operation.kind === "deliver") {
          return {
            status: "delivery_queued" as const,
            resolvedDeliveryMode: "steer" as const,
            queuedInputId: "pending-steer-row",
            threadRevision: 8,
            draft: {
              ...composerDraft(""),
              revision: 5,
              updatedAt: "2026-08-13T22:00:00.000Z",
            },
          };
        }
        if (operation.kind !== "cancel_queued_input") {
          throw new Error("unexpected operation");
        }
        return {
          status: "queue_cancelled" as const,
          queuedInputId: operation.queuedInputId,
          mutationId: operation.mutationId,
          threadRevision: 9,
          queue: [],
        };
      },
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("running"));
    const draft = composerDraft("Wait behind the earlier Steer");
    store.stageComposerTransfer("pending-steer", "steer", draft);
    await store.deliver("steer", draft, "pending-steer");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [
          {
            id: "pending-steer-row",
            deliveryOperationId: "pending-steer",
            resolvedDeliveryMode: "steer" as const,
            requestedDeliveryMode: "steer",
            sequence: 2,
            origin: "user",
            isHead: false,
            state: "pending",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "Wait behind the earlier Steer" },
            createdAt: "2026-08-13T22:00:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
        { operationId: "pending-steer", authorityState: "queue_owned" },
      ]),
    );

    await store.cancelQueuedInput("pending-steer-row");

    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
    expect(store.getSnapshot().snapshot?.queue).toEqual([]);
  });

  it("keeps submit demotion sticky across retry-to-dispatching events in one flush", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    store.stageComposerTransfer(
      "sticky-demotion",
      "submit",
      composerDraft("Sticky"),
    );
    const base = {
      id: "sticky-row",
      deliveryOperationId: "sticky-demotion",
      resolvedDeliveryMode: "queue" as const,
      sequence: 1,
      origin: "user" as const,
      isHead: true,
      attachmentCount: 0,
      taskCount: 0,
      preview: { text: "Sticky" },
      createdAt: "2026-08-13T22:00:00.000Z",
    };
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [
          {
            ...base,
            state: "retry_wait",
            nextAttemptAt: "2026-08-13T22:01:00.000Z",
          },
        ],
      },
    });
    transport.thread?.onEnvelope({
      eventId: `${hubId}.2`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 9,
        items: [{ ...base, state: "dispatching", deliveryMode: "submit" }],
      },
    });
    transport.thread?.onLive?.();

    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
    expect(store.getSnapshot().snapshot?.queue[0]).toMatchObject({
      state: "dispatching",
      deliveryOperationId: "sticky-demotion",
      resolvedDeliveryMode: "queue" as const,
    });
  });

  it("hands explicit Queue and unhealthy submit presentation to exact authoritative rows", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("running"));
    store.stageComposerTransfer("queue-operation", "queue", composerDraft("Q"));

    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [
          {
            id: "queue-row",
            deliveryOperationId: "queue-operation",
            resolvedDeliveryMode: "queue" as const,
            sequence: 1,
            origin: "user",
            isHead: true,
            state: "pending",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "Q" },
            createdAt: "2026-08-13T22:00:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]),
    );

    store.stageComposerTransfer(
      "submit-operation",
      "submit",
      composerDraft("S"),
    );
    transport.thread?.onEnvelope({
      eventId: `${hubId}.2`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 9,
        items: [
          {
            id: "submit-row",
            deliveryOperationId: "submit-operation",
            resolvedDeliveryMode: "queue" as const,
            sequence: 2,
            origin: "user",
            isHead: true,
            state: "retry_wait",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "S" },
            createdAt: "2026-08-13T22:00:01.000Z",
            nextAttemptAt: "2026-08-13T22:01:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]),
    );
  });

  it("lets an exact healthy submit queue row own recovery after the HTTP response is lost", async () => {
    let rejectRequest!: (error: unknown) => void;
    const operateThread = vi.fn(
      () =>
        new Promise<ThreadApplicationMutationResult>((_resolve, reject) => {
          rejectRequest = reject;
        }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    const draft = composerDraft("Durably queued");
    store.stageComposerTransfer("durable-operation", "submit", draft);
    const delivery = store.deliver("submit", draft, "durable-operation");
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());

    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [
          {
            id: "durable-row",
            deliveryOperationId: "durable-operation",
            resolvedDeliveryMode: "queue" as const,
            sequence: 1,
            origin: "user",
            isHead: true,
            state: "dispatching",
            deliveryMode: "submit",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "Durably queued" },
            createdAt: "2026-08-13T22:00:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().snapshot?.queue[0]).toMatchObject({
        id: "durable-row",
        deliveryOperationId: "durable-operation",
        resolvedDeliveryMode: "queue" as const,
      }),
    );
    rejectRequest(new TypeError("response lost"));
    await expect(delivery).rejects.toThrow("response lost");
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
    expect(store.getSnapshot().snapshot?.queue[0]).toMatchObject({
      id: "durable-row",
      deliveryOperationId: "durable-operation",
      resolvedDeliveryMode: "queue" as const,
    });
  });

  it("signals inverse composer reconciliation when a durable queue row follows rollback", async () => {
    const operateThread = vi.fn(async () => {
      throw new TypeError("response lost first");
    });
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    const draft = composerDraft("Restore, then reconcile");
    store.stageComposerTransfer("late-queue-operation", "submit", draft);
    await expect(
      store.deliver("submit", draft, "late-queue-operation"),
    ).rejects.toThrow("response lost first");
    store.acknowledgeComposerTransferRollback("late-queue-operation");

    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [
          {
            id: "late-durable-row",
            deliveryOperationId: "late-queue-operation",
            resolvedDeliveryMode: "queue" as const,
            sequence: 1,
            origin: "user",
            isHead: true,
            state: "dispatching",
            deliveryMode: "submit",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "Restore, then reconcile" },
            createdAt: "2026-08-13T22:00:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
        authorityState: "queue_owned",
        rollbackApplied: true,
        lateMaterializationRequiresComposerReconciliation: true,
      }),
    );
    // The retained ThreadClientStore continues reconciling while no Composer
    // subscriber is mounted and therefore cannot acknowledge the inverse yet.
    const unsubscribeUnmountedComposer = store.subscribe(() => undefined);
    unsubscribeUnmountedComposer();
    transport.thread?.onEnvelope({
      eventId: `${hubId}.2`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 9,
        items: [
          {
            id: "late-durable-row",
            deliveryOperationId: "late-queue-operation",
            resolvedDeliveryMode: "queue" as const,
            sequence: 1,
            origin: "user",
            isHead: true,
            state: "retry_wait",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "Restore, then reconcile" },
            createdAt: "2026-08-13T22:00:00.000Z",
            nextAttemptAt: "2026-08-13T22:01:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
        authorityState: "queue_owned",
        queuedInputId: "late-durable-row",
        lateMaterializationRequiresComposerReconciliation: true,
      }),
    );

    emitMaterializedSteer(transport, "late-queue-operation", 3);
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
        authorityState: "materialized",
        materializedItemId: "user-3",
        lateMaterializationRequiresComposerReconciliation: true,
      }),
    );
    store.acknowledgeLateComposerTransferReconciliation("late-queue-operation");
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
  });

  it("retains an ambiguous rollback tombstone for late exact materialization", async () => {
    const operateThread = vi.fn(async () => {
      throw new TypeError("lost response");
    });
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    const draft = composerDraft("Late exact input");
    store.stageComposerTransfer("late-operation", "submit", draft);

    await expect(
      store.deliver("submit", draft, "late-operation"),
    ).rejects.toThrow("lost response");
    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
      authorityState: "rolled_back_tombstone",
      rollbackRequired: true,
      retainTombstoneAfterRollback: true,
    });
    store.acknowledgeComposerTransferRollback("late-operation");
    expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
      rollbackRequired: false,
      rollbackApplied: true,
    });

    emitMaterializedSteer(transport, "late-operation");
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers[0]).toMatchObject({
        authorityState: "materialized",
        lateMaterializationRequiresComposerReconciliation: true,
      }),
    );
    store.acknowledgeLateComposerTransferReconciliation("late-operation");
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
  });

  it("reanchors later same-tail submits when the earlier operation materializes", async () => {
    const operateThread = vi.fn(async () => ({
      status: "delivery_queued" as const,
      resolvedDeliveryMode: "submit" as const,
      queuedInputId: "first-queue-row",
      threadRevision: 8,
      draft: {
        ...composerDraft(""),
        revision: 5,
        updatedAt: "2026-08-13T22:00:00.000Z",
      },
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes());
    const firstDraft = composerDraft("A");
    store.stageComposerTransfer("first-operation", "submit", firstDraft);
    await store.deliver("submit", firstDraft, "first-operation");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [
          {
            id: "first-queue-row",
            deliveryOperationId: "first-operation",
            resolvedDeliveryMode: "submit" as const,
            sequence: 1,
            origin: "user",
            isHead: true,
            state: "pending",
            attachmentCount: 0,
            taskCount: 0,
            preview: { text: "A" },
            createdAt: "2026-08-13T22:00:00.000Z",
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined(),
    );
    store.stageComposerTransfer(
      "second-operation",
      "submit",
      composerDraft("B"),
    );

    emitMaterializedSteer(transport, "first-operation", 2);
    await vi.waitFor(() =>
      expect(
        store
          .getSnapshot()
          .pendingComposerTransfers.find(
            ({ operationId }) => operationId === "second-operation",
          )?.baselineTailItemId,
      ).toBe("user-2"),
    );
  });

  it("settles an unconfirmed Steer against an already-received target-settled snapshot", async () => {
    let rejectRequest!: (error: unknown) => void;
    const operateThread = vi.fn(
      () =>
        new Promise<ThreadApplicationMutationResult>((_resolve, reject) => {
          rejectRequest = reject;
        }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("running"));
    const draft = composerDraft("Steer once");
    store.stageComposerTransfer("settled-steer", "steer", draft);
    const delivery = store.deliver("steer", draft, "settled-steer");
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());

    store.prepareForReconnect();
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-2",
      event: {
        type: "snapshot",
        generation: "projection-2",
        snapshot: snapshotWithDeliveryModes("idle"),
      },
    });
    transport.thread?.onConnection("connected");
    rejectRequest(new TypeError("response lost after settlement"));
    await expect(delivery).rejects.toThrow("response lost after settlement");

    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "settled-steer",
        mode: "steer",
        presentation: "pending_steer",
        steerPhase: "unconfirmed",
        authorityState: "rolled_back_tombstone",
        rollbackRequired: true,
        retainTombstoneAfterRollback: false,
      },
    ]);
  });

  it("records snapshot parsing, server summary, and normalized-store apply milestones", async () => {
    setDiagnosticCategoryEnabled("thread_load", true);
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "private-thread-id",
      {} as ApiClient,
      transport,
    );
    const attempt = beginThreadLoadAttempt("private-thread-id", "navigation");
    await store.start(attempt);
    const envelope: ThreadEventEnvelope = {
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: snapshot(),
      },
    };
    transport.thread?.loadDiagnostics?.onEventSourceCreated({
      cursorAvailable: false,
    });
    transport.thread?.loadDiagnostics?.onEnvelopeParsed({
      envelope,
      eventDataCharacters: 4_096,
      durationMilliseconds: 6.5,
    });
    transport.thread?.loadDiagnostics?.onServerDiagnostic({
      format: "sedes-thread-load-server-v1",
      handshake: "current_checkpoint",
      routeSetupMilliseconds: 1,
      runtimeAcquireMilliseconds: 2,
      requestToSnapshotWriteMilliseconds: 3,
      snapshotCaptureMilliseconds: 0,
      snapshotEncodeMilliseconds: 4,
      snapshotSummaryMilliseconds: 0.5,
      snapshotWriteMilliseconds: 5,
      snapshotFrameBytes: 6_000,
      turnCount: 1,
      itemCount: 1,
      largestTurnItemCount: 1,
    });
    transport.thread?.loadDiagnostics?.onHandshakeDiagnostic({
      format: "sedes-thread-handshake-server-v1",
      requestId: "00000000-0000-4000-8000-000000000001",
      routeSetupMilliseconds: 4,
      runtimeAcquireMilliseconds: 6300,
      requestToHeadersMilliseconds: 6400,
    });
    transport.thread?.loadDiagnostics?.onReplayDiagnostic({
      format: "sedes-thread-replay-server-v1",
      cursorSource: "explicit_query",
      outcome: "caught_up",
      replayedEventCount: 0,
    });
    transport.thread?.onEnvelope(envelope);

    expect(readDiagnostics().map(({ event }) => event)).toEqual(
      expect.arrayContaining([
        "thread_open_requested",
        "store_start_requested",
        "event_source_created",
        "snapshot_received",
        "snapshot_json_parsed",
        "server_snapshot_timing_received",
        "server_replay_outcome_received",
        "server_handshake_timing_received",
        "snapshot_store_applied",
      ]),
    );
    expect(
      readDiagnostics().find(
        ({ event }) => event === "server_snapshot_timing_received",
      )?.details,
    ).toMatchObject({
      runtimeAcquireMilliseconds: 2,
      bytes: 6_000,
      largestTurnItemCount: 1,
    });
    expect(
      readDiagnostics().find(
        ({ event }) => event === "server_handshake_timing_received",
      )?.details,
    ).toMatchObject({
      requestId: "00000000-0000-4000-8000-000000000001",
      runtimeAcquireMilliseconds: 6300,
      requestToHeadersMilliseconds: 6400,
    });
    expect(JSON.stringify(readDiagnostics())).not.toContain(
      "private-thread-id",
    );
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-2",
      event: {
        type: "snapshot",
        generation: "projection-2",
        snapshot: {
          ...snapshot(),
          orderedTurnIds: ["missing-turn"],
        },
      },
    });
    expect(
      readDiagnostics().find(({ event }) => event === "snapshot_store_rejected")
        ?.details.status,
    ).toBe("rejected");
    store.dispose();
  });

  it("removes an interaction from a completed response receipt without waiting for SSE", async () => {
    const operateThread = vi.fn(async () => ({
      status: "completed" as const,
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, interactionSnapshot());

    await expect(
      store.respond("interaction-1", {
        kind: "confirmation",
        confirmed: true,
      }),
    ).resolves.toBeUndefined();

    expect(store.getSnapshot()).toMatchObject({
      actionPending: false,
      snapshot: { interactions: [] },
    });
    expect(operateThread).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({
        kind: "respond",
        interactionId: "interaction-1",
      }),
    );
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "interaction_resolved",
        generation: "projection-1",
        interactionId: "interaction-1",
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().snapshot?.interactions).toEqual([]),
    );
  });

  it("accepts interaction resolution over SSE before the completed response receipt", async () => {
    let completeResponse!: (result: ThreadApplicationMutationResult) => void;
    const operateThread = vi.fn(
      () =>
        new Promise<ThreadApplicationMutationResult>((resolve) => {
          completeResponse = resolve;
        }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, interactionSnapshot());

    const response = store.respond("interaction-1", {
      kind: "confirmation",
      confirmed: true,
    });
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "interaction_resolved",
        generation: "projection-1",
        interactionId: "interaction-1",
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().snapshot?.interactions).toEqual([]),
    );

    completeResponse({ status: "completed" });
    await expect(response).resolves.toBeUndefined();
    expect(store.getSnapshot().snapshot?.interactions).toEqual([]);
  });

  it("surfaces recovery-required interaction receipts and leaves the request open", async () => {
    const operateThread = vi.fn(async () => ({
      status: "recovery_required" as const,
      retryable: true,
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, interactionSnapshot());

    await expect(
      store.respond("interaction-1", {
        kind: "confirmation",
        confirmed: true,
      }),
    ).rejects.toThrow("response outcome is uncertain");
    expect(store.getSnapshot()).toMatchObject({
      actionPending: false,
      actionError: expect.stringContaining("response outcome is uncertain"),
      snapshot: {
        interactions: [expect.objectContaining({ id: "interaction-1" })],
      },
    });
  });

  it("closes a non-retryable uncertain interaction without waiting for SSE", async () => {
    const operateThread = vi.fn(async () => ({
      status: "recovery_required" as const,
      retryable: false,
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, interactionSnapshot());

    await expect(
      store.respond("interaction-1", {
        kind: "confirmation",
        confirmed: true,
      }),
    ).rejects.toThrow("cannot be retried safely");
    expect(store.getSnapshot()).toMatchObject({
      actionPending: false,
      actionError: expect.stringContaining("cannot be retried safely"),
      snapshot: { interactions: [] },
    });
  });

  it("enables paused Send after dismissal without waiting for SSE or setting global action state", async () => {
    const current = pausedQueue();
    const waiting = current.queue[0]!;
    current.queue = [{ ...serverQueueRow("failed"), id: "queued-1", deliveryOperationId: "failed-send",
      resolvedDeliveryMode: "steer", failureReason: "not_sent" }, { ...waiting, isHead: false, sequence: 2 }];
    current.thread.queuedInputCount = 2;
    current.thread.queuePause!.canResume = false;
    const dismissThreadAttention = vi.fn(async (_thread, _input, mutationId) => ({
      queuedInputId: "queued-1", mutationId, threadRevision: 8, queue: [{ ...waiting, sequence: 2 }],
      queuePause: { id: "stop-1", canResume: true },
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { dismissThreadAttention } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, current);
    expect(canResumeQueue(store.getSnapshot().snapshot!, false)).toBe(false);
    await expect(
      store.dismissQueueFailure("queued-1"),
    ).resolves.toBeUndefined();
    expect(canResumeQueue(store.getSnapshot().snapshot!, false)).toBe(true);
    expect(store.getSnapshot()).toMatchObject({
      actionPending: false,
    });
    expect(store.getSnapshot().actionError).toBeUndefined();
    expect(dismissThreadAttention).toHaveBeenCalledWith(
      "thread-1",
      { kind: "queue_failure", queuedInputId: "queued-1" },
      expect.any(String),
    );
  });

  it("applies an authoritative restored queue projection returned by recovery", async () => {
    const operateThread = vi.fn(async () => ({
      status: "queue_steer_restored" as const,
      queuedInputId: "queued-1",
      operationId: "20000000-0000-4000-8000-000000000001",
      threadRevision: 8,
      queue: [
        {
          id: "queued-1",
          deliveryOperationId: "20000000-0000-4000-8000-000000000001",
          resolvedDeliveryMode: "queue" as const,
          sequence: 1,
          origin: "user" as const,
          isHead: true,
          state: "pending" as const,
          preview: { text: "Steered input" },
          attachmentCount: 0,
          taskCount: 0,
          createdAt: "2026-08-07T07:00:00.000Z",
        },
      ],
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(operateThread).toHaveBeenCalledWith("thread-1", {
      kind: "recover_uncertain",
    });
    expect(store.getSnapshot().snapshot).toMatchObject({
      thread: { threadRevision: 8, queuedInputCount: 1 },
      queue: [{ id: "queued-1", state: "pending" }],
    });
  });

  it("applies a pending queued Steer from recovery without gating the next Steer", async () => {
    const operateThread = vi.fn(async () => ({
      status: "queue_steer_in_progress" as const,
      queuedInputId: "queued-1",
      operationId: "20000000-0000-4000-8000-000000000001",
      threadRevision: 8,
      queue: [
        {
          id: "queued-1",
          deliveryOperationId: "20000000-0000-4000-8000-000000000001",
          resolvedDeliveryMode: "queue" as const,
          sequence: 1,
          origin: "user" as const,
          isHead: true,
          state: "dispatching" as const,
          deliveryMode: "steer" as const,
          preview: { text: "Steered input" },
          attachmentCount: 0,
          taskCount: 0,
          createdAt: "2026-08-07T07:00:00.000Z",
        },
      ],
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(store.recoverUncertain()).resolves.toBeUndefined();

    expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined();
    expect(store.getSnapshot()).toMatchObject({
      snapshot: {
        thread: { threadRevision: 8, queuedInputCount: 1 },
        queue: [
          {
            id: "queued-1",
            state: "dispatching",
            deliveryMode: "steer",
          },
        ],
      },
    });
    // The recovered Steer still awaits its exact user item, yet another Steer
    // can be staged at once.
    expect(() =>
      store.stageComposerTransfer("next-steer", "steer", composerDraft("Next")),
    ).not.toThrow();
  });

  const failedReport: QueuedInputSummary = {
    ...serverQueueRow("failed"), id: "report", deliveryOperationId: "report-original",
    origin: "agent_result", resolvedDeliveryMode: "queue", failureReason: "not_sent", nonBlockingFailure: true,
    inputOrigin: { kind: "agent_result", callbackId: "callback", sourceThreadId: "worker", sourceThreadLabel: { text: "Worker" } },
    preview: { text: "Report from Worker" },
  };

  it("stages an idle Send in the transcript when only failed reports remain for review", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    const initial = snapshotWithDeliveryModes();
    initial.queue = [failedReport];
    initial.thread.queuedInputCount = 1;
    installSnapshot(transport, initial);
    store.stageComposerTransfer("next", "submit", composerDraft());
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([{ presentation: "transcript" }]);
    expect(store.getSnapshot().snapshot?.queue).toEqual([failedReport]);
  });

  it("replays the same report Retry after response loss and projects its HTTP receipt before the stream catches up", async () => {
    const transport = new FakeTransport();
    const retry = queuedInputSummarySchema.parse({
      ...serverQueueRow(), id: "attempt", deliveryOperationId: "new-delivery", sequence: 2,
      origin: "agent_result", resolvedDeliveryMode: "queue", inputOrigin: failedReport.inputOrigin, preview: failedReport.preview,
    });
    const operateThread = vi.fn(async (_threadId: string, operation: ThreadApplicationOperation) => {
      if (operation.kind !== "retry_agent_result") throw new Error("unexpected operation");
      return { status: "agent_result_retried", queuedInputId: operation.queuedInputId, mutationId: operation.mutationId,
        threadRevision: 9, queue: [retry] };
    }).mockRejectedValueOnce(new TypeError("response lost"));
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const initial = snapshotWithDeliveryModes();
    initial.queue = [failedReport];
    initial.thread.queuedInputCount = 1;
    installSnapshot(transport, initial);
    await expect(store.retryAgentResult("report")).rejects.toThrow("response lost");
    emitServerQueue(transport, 1, [failedReport]);
    await vi.waitFor(() => expect(store.getSnapshot().snapshot?.thread.threadRevision).toBe(8));
    await store.retryAgentResult("report");
    expect(operateThread.mock.calls[0]).toEqual(["thread-1", {
      kind: "retry_agent_result", queuedInputId: "report", expectedThreadRevision: 7, mutationId: expect.any(String),
    }]);
    expect(operateThread.mock.calls[1]).toEqual(operateThread.mock.calls[0]);
    expect(store.getSnapshot().snapshot).toMatchObject({
      thread: { threadRevision: 9, queuedInputCount: 1 }, draft: initial.draft, queue: [retry],
    });
    emitServerQueue(transport, 2, [retry]);
    transport.thread?.onLive?.();
    expect(store.getSnapshot().snapshot?.queue).toEqual([retry]);
    expect(store.getSnapshot().pendingServerSubmissions).toEqual([]);
    await expect(store.retryAgentResult("report")).rejects.toThrow("no longer available");
    expect(operateThread).toHaveBeenCalledTimes(2);
  });

  it("refuses a stale Retry after the report changes to an unknown outcome", async () => {
    const transport = new FakeTransport();
    const operateThread = vi.fn();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const initial = snapshotWithDeliveryModes();
    initial.queue = [{ ...failedReport, failureReason: undefined, nonBlockingFailure: undefined }];
    initial.thread.queuedInputCount = 1;
    installSnapshot(transport, initial);
    await expect(store.retryAgentResult("report")).rejects.toThrow("no longer available");
    expect(operateThread).not.toHaveBeenCalled();
  });

  it("applies an authoritative queued-input cancellation receipt", async () => {
    const operateThread = vi.fn(
      async (_threadId: string, operation: ThreadApplicationOperation) => {
        if (operation.kind !== "cancel_queued_input") {
          throw new Error("unexpected operation");
        }
        return {
          status: "queue_cancelled" as const,
          queuedInputId: operation.queuedInputId,
          mutationId: operation.mutationId,
          threadRevision: 8,
          queue: [
            {
              id: "queued-2",
              deliveryOperationId: "20000000-0000-4000-8000-000000000002",
              resolvedDeliveryMode: "queue" as const,
              sequence: 2,
              origin: "user" as const,
              isHead: true,
              state: "pending" as const,
              preview: { text: "Next input" },
              attachmentCount: 0,
              taskCount: 0,
              createdAt: "2026-08-07T07:00:00.000Z",
            },
          ],
        };
      },
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(store.cancelQueuedInput("queued-1")).resolves.toBeUndefined();
    expect(operateThread).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({
        kind: "cancel_queued_input",
        queuedInputId: "queued-1",
        expectedThreadRevision: 7,
      }),
    );
    expect(store.getSnapshot().snapshot).toMatchObject({
      thread: { threadRevision: 8, queuedInputCount: 1 },
      queue: [{ id: "queued-2", isHead: true }],
    });
  });

  it("returns and projects the authoritative structured draft from queue restoration", async () => {
    const restored: NormalizedDraft = {
      text: "Restored input",
      selectedSkillId: "skill-review",
      contextExcerpts: [],
      attachments: [
        {
          id: "d0739b85-4f1b-4c40-b364-51e5093f128b",
          fileName: "diagram.png",
          kind: "image",
          mediaType: "image/png",
          byteSize: 128,
        },
      ],
      taskReferences: [],
      revision: 5,
    };
    const operateThread = vi.fn(
      async (_threadId: string, operation: ThreadApplicationOperation) => {
        if (operation.kind !== "restore_queued_input") {
          throw new Error("unexpected operation");
        }
        return {
          status: "queue_restored" as const,
          queuedInputId: operation.queuedInputId,
          mutationId: operation.mutationId,
          threadRevision: 8,
          queue: [],
          draft: restored,
        };
      },
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    const empty: NormalizedDraft = {
      text: "",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
    };
    await expect(store.restoreQueuedInput("queued-1", empty)).resolves.toEqual(
      restored,
    );
    expect(operateThread).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({
        kind: "restore_queued_input",
        queuedInputId: "queued-1",
        expectedThreadRevision: 7,
        expectedDraftRevision: 4,
      }),
    );
    expect(store.getSnapshot().snapshot).toMatchObject({
      thread: { threadRevision: 8, queuedInputCount: 0 },
      queue: [],
      draft: restored,
    });
  });

  it("reuses a queued-input mutation ID after response loss", async () => {
    const operations: Extract<
      ThreadApplicationOperation,
      { kind: "cancel_queued_input" }
    >[] = [];
    const operateThread = vi.fn(
      async (_threadId: string, operation: ThreadApplicationOperation) => {
        if (operation.kind !== "cancel_queued_input") {
          throw new Error("unexpected operation");
        }
        operations.push(operation);
        if (operations.length === 1) throw new TypeError("response lost");
        return {
          status: "queue_cancelled" as const,
          queuedInputId: operation.queuedInputId,
          mutationId: operation.mutationId,
          threadRevision: 8,
          queue: [],
        };
      },
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(store.cancelQueuedInput("queued-1")).rejects.toThrow(
      "response lost",
    );
    await expect(store.cancelQueuedInput("queued-1")).resolves.toBeUndefined();
    expect(operations).toHaveLength(2);
    expect(operations[1]?.mutationId).toBe(operations[0]?.mutationId);
  });

  it("returns the authoritative cleared draft from a delivery receipt", async () => {
    const cleared = {
      text: "",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 5,
      updatedAt: "2026-08-07T07:00:00.000Z",
    };
    const operateThread = vi.fn(async () => ({
      status: "delivery_accepted" as const,
      resolvedDeliveryMode: "steer" as const,
      operationId: "delivery-1",
      threadRevision: 8,
      draft: cleared,
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(
      deliverPreparedSteer(store, {
        text: "Continue",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 4,
      }),
    ).resolves.toEqual(cleared);
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "delivery-1",
        mode: "steer",
        presentation: "pending_steer",
        steerPhase: "steering",
      },
    ]);
    emitMaterializedSteer(transport, "delivery-1");
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]),
    );
  });

  it("does not recreate a pending steer when exact materialization beats its receipt", async () => {
    const cleared = {
      text: "",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 5,
      updatedAt: "2026-08-07T07:00:00.000Z",
    };
    let release!: () => void;
    const operateThread = vi.fn(
      () =>
        new Promise<{
          status: "delivery_accepted";
          resolvedDeliveryMode: "steer";
          operationId: string;
          threadRevision: number;
          draft: typeof cleared;
        }>((resolve) => {
          release = () =>
            resolve({
              status: "delivery_accepted",
              resolvedDeliveryMode: "steer",
              operationId: "delivery-race",
              threadRevision: 8,
              draft: cleared,
            });
        }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);
    const draft = {
      text: "Continue",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
    };
    store.stageComposerTransfer("delivery-race", "steer", draft);
    const delivery = store.deliver("steer", draft, "delivery-race");

    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "delivery-race",
        mode: "steer",
        steerPhase: "sending",
      },
    ]);
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());
    emitMaterializedSteer(transport, "delivery-race");
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
        {
          operationId: "delivery-race",
          mode: "steer",
          requestState: "requesting",
          authorityState: "materialized",
          materializedItemId: "user-1",
        },
      ]),
    );
    release();
    await expect(delivery).resolves.toEqual({ draft: cleared, resolvedDeliveryMode: "steer" });
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
  });

  it("fences a pending-materialization receipt only until its revision arrives", async () => {
    const retained = {
      text: "Continue",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
      updatedAt: "2026-08-07T07:00:00.000Z",
    };
    const operateThread = vi.fn(
      async (_threadId: string, operation: ThreadApplicationOperation) => ({
        status: "delivery_pending_materialization" as const,
        resolvedDeliveryMode: "steer" as const,
        operationId:
          operation.kind === "deliver" ? operation.mutationId : "wrong",
        threadRevision: 8,
        draft: retained,
      }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(
      deliverPreparedSteer(store, {
        text: "Continue",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 4,
      }),
    ).resolves.toEqual(retained);
    expect(store.getSnapshot()).toMatchObject({
      actionPending: false,
      pendingDeliveryThreadRevision: 8,
    });
    expect(() =>
      store.stageComposerTransfer("queue-blocked", "queue", retained),
    ).toThrow("Wait for the pending delivery to resolve");
    expect(operateThread).toHaveBeenCalledOnce();
    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [],
      },
    });
    // Reaching the receipt revision lifts the fence even though the Steer has
    // not materialized; the server's capabilities decide what is available.
    await vi.waitFor(() => {
      expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined();
    });
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "delivery-1",
        steerPhase: "steering",
        acceptanceEvidence: "pending_materialization",
      },
    ]);
    expect(() =>
      store.stageComposerTransfer("queue-after-fence", "queue", retained),
    ).not.toThrow();
  });

  it.each(["queue event", "snapshot", "batched reset", "failed"])("hands queued-input Steer recovery to its exact durable row via %s", async (delivery) => {
    let resolveRequest!: (value: ThreadApplicationMutationResult) => void;
    const operateThread = vi.fn(() => new Promise<ThreadApplicationMutationResult>(resolve => { resolveRequest = resolve; }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const current = snapshotWithDeliveryModes("running");
    const queued: QueuedInputSummary = { ...serverQueueRow(), id: "queued-1", requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue" };
    current.queue = [queued]; current.thread = { ...current.thread, queuedInputCount: 1 };
    installSnapshot(transport, current);
    const request = store.steerQueuedInput(queued.id);
    await vi.waitFor(() => expect(operateThread).toHaveBeenCalledOnce());
    const operationId = store.getSnapshot().pendingQueuedSteers[0]!.operationId;
    // A different operation on the same queue ID cannot take this card.
    emitServerQueue(transport, 1, [{ ...queued, state: "uncertain", resolvedDeliveryMode: "steer", deliveryMode: "steer" }]);
    await vi.waitFor(() => expect(store.getSnapshot().snapshot!.queue[0]?.state).toBe("uncertain"));
    expect(store.getSnapshot().pendingQueuedSteers).toHaveLength(1);
    const uncertain: QueuedInputSummary = { ...queued, deliveryOperationId: operationId, resolvedDeliveryMode: "steer",
      ...(delivery === "failed" ? { state: "failed" as const } : { state: "uncertain" as const, deliveryMode: "steer" as const }) };
    if (delivery === "snapshot") transport.thread!.onEnvelope({ eventId: `${hubId}.2`, projectionGeneration: "projection-1", event: {
      type: "snapshot", generation: "projection-1", snapshot: { ...store.getSnapshot().snapshot!, queue: [uncertain] },
    } });
    else {
      emitServerQueue(transport, 2, [uncertain]);
      if (delivery === "batched reset") emitServerQueue(transport, 3, []);
    }
    await vi.waitFor(() => expect(store.getSnapshot().pendingQueuedSteers).toEqual([]));
    if (delivery !== "batched reset") emitServerQueue(transport, 3, []);
    resolveRequest({ status: "queue_steer_recovery_required", queuedInputId: queued.id, operationId, retryable: true, threadRevision: 10, queue: [] });
    await expect(request).resolves.toBeUndefined();
    expect(store.getSnapshot().pendingQueuedSteers).toEqual([]);
    store.dispose();
  });

  it("hands a promoted Steer's unconfirmed receipt to automatic recovery without requiring a manual action", async () => {
    const queued: QueuedInputSummary = { ...serverQueueRow(), resolvedDeliveryMode: "queue" };
    const operateThread = vi.fn(async (_threadId: string, operation: ThreadApplicationOperation) => {
      if (operation.kind !== "steer_queued_input") throw new Error("unexpected operation");
      return {
        status: "queue_steer_recovery_required", queuedInputId: queued.id, operationId: operation.mutationId,
        retryable: false, threadRevision: 8,
        queue: [{ ...queued, deliveryOperationId: operation.mutationId, state: "uncertain", deliveryMode: "steer" }],
      };
    });
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const current = snapshotWithDeliveryModes("running");
    current.queue = [queued];
    current.thread.queuedInputCount = 1;
    installSnapshot(transport, current);
    const phases: string[] = [];
    const unsubscribe = store.subscribe(() => {
      for (const steer of store.getSnapshot().pendingQueuedSteers) phases.push(steer.phase);
    });
    await store.steerQueuedInput(queued.id);
    unsubscribe();
    expect(phases).toContain("steering");
    expect(phases).not.toContain("unconfirmed");
    expect(store.getSnapshot().pendingQueuedSteers).toEqual([]);
    expect(store.getSnapshot().snapshot?.queue).toMatchObject([{ id: queued.id, state: "uncertain", deliveryMode: "steer" }]);
    expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined();
    expect(() => store.stageComposerTransfer("next-steer", "steer", composerDraft("Next"))).not.toThrow();
    expect(operateThread).toHaveBeenCalledOnce();
  });

  it("keeps a Queue-to-Steer notification until exact materialization", async () => {
    const operateThread = vi.fn(
      async (_threadId: string, operation: ThreadApplicationOperation) => ({
        status: "queue_steer_in_progress" as const,
        queuedInputId:
          operation.kind === "steer_queued_input"
            ? operation.queuedInputId
            : "wrong",
        operationId:
          operation.kind === "steer_queued_input"
            ? operation.mutationId
            : "wrong",
        threadRevision: 8,
        queue: [
          {
            id: "queued-1",
            deliveryOperationId:
              operation.kind === "steer_queued_input"
                ? operation.mutationId
                : "wrong",
            sequence: 1,
            origin: "user" as const,
            isHead: true,
            preview: { text: "Follow up" },
            attachmentCount: 0,
            taskCount: 0,
            state: "dispatching" as const,
            deliveryMode: "steer" as const,
            createdAt: "2026-08-07T07:00:00.000Z",
          },
        ],
      }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const active = snapshot();
    active.thread = { ...active.thread, queuedInputCount: 1 };
    active.queue = [
      {
        id: "queued-1",
        deliveryOperationId: "original-queue-operation",
        resolvedDeliveryMode: "queue" as const,
        requestedDeliveryMode: "queue",
        sequence: 1,
        origin: "user",
        isHead: true,
        preview: { text: "Follow up" },
        attachmentCount: 0,
        taskCount: 0,
        state: "pending",
        createdAt: "2026-08-07T07:00:00.000Z",
      },
    ];
    installSnapshot(transport, active);

    await expect(store.steerQueuedInput("queued-1")).resolves.toBeUndefined();
    const pendingOperationId =
      store.getSnapshot().pendingQueuedSteers[0]!.operationId;
    // The receipt's queue projection is already at its revision, so nothing
    // fences the next delivery while this Steer awaits materialization.
    expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined();
    expect(store.getSnapshot()).toMatchObject({
      actionPending: false,
      pendingQueuedSteers: [
        {
          queuedInputId: "queued-1",
          phase: "steering",
          requestState: "receipt_received",
        },
      ],
      snapshot: {
        thread: { threadRevision: 8 },
        queue: [
          {
            id: "queued-1",
            state: "dispatching",
            deliveryMode: "steer",
          },
        ],
      },
    });

    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 9,
        items: [],
      },
    });
    await vi.waitFor(() => {
      expect(store.getSnapshot().snapshot?.thread.threadRevision).toBe(9);
    });
    // The accepted row left the queue, but the card stays until its exact
    // user item arrives.
    expect(store.getSnapshot().pendingQueuedSteers).toMatchObject([
      { operationId: pendingOperationId, phase: "steering" },
    ]);
    emitMaterializedSteer(transport, pendingOperationId, 2);
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingQueuedSteers).toEqual([]),
    );
  });

  it("removes a staged Queue-to-Steer notification when authority is lost before the request starts", async () => {
    const operateThread = vi.fn();
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const active = snapshot();
    active.thread = { ...active.thread, queuedInputCount: 1 };
    active.queue = [
      {
        id: "queued-1",
        deliveryOperationId: "original-queue-operation",
        resolvedDeliveryMode: "queue" as const,
        requestedDeliveryMode: "queue",
        sequence: 1,
        origin: "user",
        isHead: true,
        preview: { text: "Follow up" },
        attachmentCount: 0,
        taskCount: 0,
        state: "pending",
        createdAt: "2026-08-07T07:00:00.000Z",
      },
    ];
    installSnapshot(transport, active);

    const steering = store.steerQueuedInput("queued-1");
    expect(store.getSnapshot().pendingQueuedSteers).toHaveLength(1);
    store.prepareForReconnect();

    await expect(steering).rejects.toThrow("receive an authoritative snapshot");
    expect(operateThread).not.toHaveBeenCalled();
    expect(store.getSnapshot().pendingQueuedSteers).toEqual([]);
  });

  it("retains an unconfirmed Queue-to-Steer notification for an invalid post-request receipt", async () => {
    const operateThread = vi.fn(async () => ({
      status: "queue_steer_accepted" as const,
      queuedInputId: "queued-1",
      operationId: "wrong-operation",
      threadRevision: 8,
      queue: [],
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const active = snapshot();
    active.thread = { ...active.thread, queuedInputCount: 1 };
    active.queue = [
      {
        id: "queued-1",
        deliveryOperationId: "original-queue-operation",
        resolvedDeliveryMode: "queue" as const,
        requestedDeliveryMode: "queue",
        sequence: 1,
        origin: "user",
        isHead: true,
        preview: { text: "Follow up" },
        attachmentCount: 0,
        taskCount: 0,
        state: "pending",
        createdAt: "2026-08-07T07:00:00.000Z",
      },
    ];
    installSnapshot(transport, active);

    await expect(store.steerQueuedInput("queued-1")).rejects.toThrow(
      "invalid receipt",
    );
    expect(store.getSnapshot().pendingQueuedSteers).toMatchObject([
      {
        queuedInputId: "queued-1",
        phase: "unconfirmed",
        requestState: "request_failed",
      },
    ]);

    transport.thread?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 8,
        items: [],
      },
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingQueuedSteers).toEqual([]),
    );
  });

  it.each(["cancel", "restore"] as const)(
    "clears a retained Queue-to-Steer notification after successful %s",
    async (action) => {
      const restoredDraft: NormalizedDraft = {
        text: "Follow up",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 5,
      };
      const operateThread = vi.fn(
        async (
          _threadId: string,
          operation: ThreadApplicationOperation,
        ): Promise<ThreadApplicationMutationResult> => {
          if (operation.kind === "steer_queued_input") {
            return {
              status: "queue_steer_accepted",
              queuedInputId: operation.queuedInputId,
              operationId: "wrong-operation",
              threadRevision: 8,
              queue: [],
            };
          }
          if (operation.kind === "cancel_queued_input" && action === "cancel") {
            return {
              status: "queue_cancelled",
              queuedInputId: operation.queuedInputId,
              mutationId: operation.mutationId,
              threadRevision: 8,
              queue: [],
            };
          }
          if (
            operation.kind === "restore_queued_input" &&
            action === "restore"
          ) {
            return {
              status: "queue_restored",
              queuedInputId: operation.queuedInputId,
              mutationId: operation.mutationId,
              threadRevision: 8,
              queue: [],
              draft: restoredDraft,
            };
          }
          throw new Error("unexpected operation");
        },
      );
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        { operateThread } as unknown as ApiClient,
        transport,
      );
      await store.start();
      const active = snapshot();
      active.thread = { ...active.thread, queuedInputCount: 1 };
      active.queue = [
        {
          id: "queued-1",
          deliveryOperationId: "original-queue-operation",
          resolvedDeliveryMode: "queue" as const,
          requestedDeliveryMode: "queue",
          sequence: 1,
          origin: "user",
          isHead: true,
          preview: { text: "Follow up" },
          attachmentCount: 0,
          taskCount: 0,
          state: "pending",
          createdAt: "2026-08-07T07:00:00.000Z",
        },
      ];
      installSnapshot(transport, active);

      await expect(store.steerQueuedInput("queued-1")).rejects.toThrow(
        "invalid receipt",
      );
      expect(store.getSnapshot().pendingQueuedSteers).toHaveLength(1);

      if (action === "cancel") {
        await expect(
          store.cancelQueuedInput("queued-1"),
        ).resolves.toBeUndefined();
      } else {
        await expect(
          store.restoreQueuedInput("queued-1", active.draft),
        ).resolves.toEqual(restoredDraft);
      }
      expect(store.getSnapshot().pendingQueuedSteers).toEqual([]);
    },
  );

  it("delivers a selected skill without prompt text", async () => {
    const cleared = {
      text: "",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 5,
      updatedAt: "2026-08-07T07:00:00.000Z",
    };
    const operateThread = vi.fn(async () => ({
      status: "delivery_accepted" as const,
      resolvedDeliveryMode: "steer" as const,
      operationId: "delivery-1",
      threadRevision: 8,
      draft: cleared,
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(
      deliverPreparedSteer(store, {
        text: "",
        selectedSkillId: "skill-review",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 4,
      }),
    ).resolves.toEqual(cleared);
    expect(operateThread).toHaveBeenCalledWith("thread-1", {
      kind: "deliver",
      mode: "steer",
      mutationId: expect.any(String),
      expectedThreadRevision: 7,
      expectedDraftRevision: 4,
      steerTarget: { kind: "turn", turnId: "turn-1" },
    });
  });

  it("requires every delivery to have a caller-prepared operation ID", async () => {
    const operateThread = vi.fn();
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);
    const draft = {
      text: "  ",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
    };

    await expect(store.deliver("steer", draft, "not-prepared")).rejects.toThrow(
      "Delivery was not prepared by the composer",
    );
    expect(operateThread).not.toHaveBeenCalled();
  });

  it("rejects a delivery receipt that does not prove a newer cleared draft", async () => {
    const operateThread = vi.fn(async () => ({
      status: "delivery_accepted" as const,
      resolvedDeliveryMode: "steer" as const,
      operationId: "delivery-1",
      threadRevision: 8,
      draft: {
        text: "",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 4,
        updatedAt: "2026-08-07T07:00:00.000Z",
      },
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(
      deliverPreparedSteer(store, {
        text: "Continue",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 4,
      }),
    ).rejects.toThrow("invalid authoritative draft receipt");
  });

  it("throws typed delivery recovery with the authoritative retained draft", async () => {
    const retained = {
      text: "Continue",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
      updatedAt: "2026-08-07T07:00:00.000Z",
    };
    const operateThread = vi.fn(
      async (): Promise<ThreadApplicationMutationResult> => ({
        status: "recovery_required",
        retryable: false,
        draft: retained,
      }),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    store.stageComposerTransfer("delivery-1", "steer", {
      text: "Continue",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
    });
    const recovery = await store
      .deliver(
        "steer",
        {
          text: "Continue",
          contextExcerpts: [],
          attachments: [],
          taskReferences: [],
          revision: 4,
        },
        "delivery-1",
      )
      .catch((error: unknown) => error);
    expect(recovery).toBeInstanceOf(DeliveryRecoveryRequiredError);
    expect(recovery).toMatchObject({
      retryable: false,
      draft: retained,
    });
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "delivery-1",
        mode: "steer",
        steerPhase: "unconfirmed",
      },
    ]);
    operateThread.mockResolvedValueOnce({
      status: "delivery_accepted" as const,
      resolvedDeliveryMode: "steer",
      operationId: "delivery-1",
      threadRevision: 8,
      draft: {
        text: "",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 5,
        updatedAt: "2026-08-07T07:01:00.000Z",
      },
    });
    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "delivery-1",
        mode: "steer",
        steerPhase: "steering",
      },
    ]);
    operateThread.mockResolvedValueOnce({
      status: "recovery_required",
      retryable: true,
      draft: retained,
    });
    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "delivery-1",
        mode: "steer",
        steerPhase: "unconfirmed",
      },
    ]);
    operateThread.mockResolvedValueOnce({
      status: "delivery_pending_materialization",
      resolvedDeliveryMode: "steer",
      operationId: "delivery-1",
      threadRevision: 8,
      draft: retained,
    });
    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([
      {
        operationId: "delivery-1",
        mode: "steer",
        steerPhase: "steering",
      },
    ]);

    emitMaterializedSteer(transport, "delivery-1");
    await vi.waitFor(() =>
      expect(store.getSnapshot().pendingComposerTransfers).toEqual([]),
    );
    operateThread.mockResolvedValueOnce({
      status: "delivery_accepted",
      resolvedDeliveryMode: "submit",
      operationId: "delivery-1",
      threadRevision: 8,
      draft: {
        text: "",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 5,
        updatedAt: "2026-08-07T07:02:00.000Z",
      },
    });
    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(store.getSnapshot().pendingComposerTransfers).toEqual([]);
  });

  it("recovers each of several pending Steers by its exact operation", async () => {
    const operateThread = vi.fn(
      async (): Promise<ThreadApplicationMutationResult> => {
        throw new TypeError("response lost");
      },
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport, snapshotWithDeliveryModes("running"));
    for (const operationId of ["steer-a", "steer-b"]) {
      const draft = composerDraft(operationId);
      store.stageComposerTransfer(operationId, "steer", draft);
      await expect(
        store.deliver("steer", draft, operationId),
      ).rejects.toThrow("response lost");
    }
    const phases = () =>
      store.getSnapshot().pendingComposerTransfers.map((transfer) => ({
        operationId: transfer.operationId,
        steerPhase: transfer.steerPhase,
        requestState: transfer.requestState,
        acceptanceEvidence: transfer.acceptanceEvidence,
      }));
    expect(phases()).toEqual([
      {
        operationId: "steer-a",
        steerPhase: "unconfirmed",
        requestState: "request_failed",
        acceptanceEvidence: "none",
      },
      {
        operationId: "steer-b",
        steerPhase: "unconfirmed",
        requestState: "request_failed",
        acceptanceEvidence: "none",
      },
    ]);

    // Recovery reports the later Steer; the earlier one is untouched and no
    // "another pending steer" error is raised.
    operateThread.mockResolvedValueOnce({
      status: "delivery_accepted",
      resolvedDeliveryMode: "steer",
      operationId: "steer-b",
      threadRevision: 8,
      draft: {
        text: "",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 5,
        updatedAt: "2026-08-07T07:01:00.000Z",
      },
    });
    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(phases()).toEqual([
      {
        operationId: "steer-a",
        steerPhase: "unconfirmed",
        requestState: "request_failed",
        acceptanceEvidence: "none",
      },
      {
        operationId: "steer-b",
        steerPhase: "steering",
        requestState: "receipt_received",
        acceptanceEvidence: "accepted",
      },
    ]);

    operateThread.mockResolvedValueOnce({
      status: "delivery_pending_materialization",
      resolvedDeliveryMode: "steer",
      operationId: "steer-a",
      threadRevision: 8,
      draft: { ...composerDraft("steer-a"), revision: 5 },
    });
    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(phases()[0]).toEqual({
      operationId: "steer-a",
      steerPhase: "steering",
      requestState: "receipt_received",
      acceptanceEvidence: "pending_materialization",
    });

    // A receipt that names no operation never picks one of several Steers.
    operateThread.mockResolvedValueOnce({
      status: "recovery_required",
      retryable: true,
      draft: { ...composerDraft(""), revision: 5 },
    });
    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(phases().map(({ steerPhase }) => steerPhase)).toEqual([
      "steering",
      "steering",
    ]);

    // An operation this client does not hold changes neither transfer.
    operateThread.mockResolvedValueOnce({
      status: "delivery_accepted",
      resolvedDeliveryMode: "submit",
      operationId: "another-client-operation",
      threadRevision: 8,
      draft: {
        text: "",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 5,
        updatedAt: "2026-08-07T07:02:00.000Z",
      },
    });
    await expect(store.recoverUncertain()).resolves.toBeUndefined();
    expect(phases().map(({ steerPhase }) => steerPhase)).toEqual([
      "steering",
      "steering",
    ]);

    emitMaterializedSteer(transport, "steer-b");
    await vi.waitFor(() =>
      expect(phases().map(({ operationId }) => operationId)).toEqual([
        "steer-a",
      ]),
    );
  });

  it("rejects delivery recovery without a current draft receipt", async () => {
    const operateThread = vi.fn(async () => ({
      status: "recovery_required" as const,
      retryable: true,
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(
      deliverPreparedSteer(store, {
        text: "Continue",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 4,
      }),
    ).rejects.toThrow("invalid authoritative recovery draft receipt");
  });

  it("submits an idle agent-tool policy with its exact projected revision", async () => {
    const operateThread = vi.fn().mockResolvedValue({ status: "accepted" });
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const ready = snapshot();
    ready.runState = "idle";
    ready.thread = { ...ready.thread, runState: "idle" };
    ready.capabilities = { ...ready.capabilities, runState: "idle" };
    delete ready.activeTurnId;
    ready.agentTools = {
      policySet: null,
      runtimeAvailability: { availability: "available" },
      enabled: true,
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
              label: { text: "Agent context" },
              order: 10,
              effects: {
                application: "read",
                modelUsage: "none",
                external: "none",
              },
              enabled: true,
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
              label: { text: "Thread status" },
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
      revision: 6,
    };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: { type: "snapshot", generation: "projection-1", snapshot: ready },
    });

    await store.setAgentToolPolicy({
      expectedPolicyRevision: 6,
      enabled: true,
      enabledToolIds: ["agent.context", "thread.status"],
      presentation: { surface: "native", mode: "individual" },
      resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
    });

    expect(operateThread).toHaveBeenCalledWith("thread-1", {
      kind: "set_agent_tool_policy",
      mutationId: expect.any(String),
      expectedPolicyRevision: 6,
      enabled: true,
      enabledToolIds: ["agent.context", "thread.status"],
      presentation: { surface: "native", mode: "individual" },
      resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
    });
  });

  it("retains known dormant tool IDs and forwards applied-set references or explicit Custom", async () => {
    const operateThread = vi.fn().mockResolvedValue({ status: "accepted" });
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const ready = snapshot();
    const policySet = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Review", revision: 2 };
    ready.agentTools = {
      ...ready.agentTools, policySet, enabled: true,
      presentation: { surface: "cli", mode: "progressive" },
      groups: [{ id: "context", label: { text: "Context" }, description: { text: "Inspect context." }, order: 10,
        tools: [{ id: "agent.context", label: { text: "Agent context" }, order: 10, enabled: true, available: false,
          effects: { application: "read", modelUsage: "none", external: "none" } }] }],
    };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({ eventId: `${hubId}.0`, projectionGeneration: "projection-1",
      event: { type: "snapshot", generation: "projection-1", snapshot: ready } });
    for (const association of [{ id: policySet.id, revision: policySet.revision }, null]) {
      const input = { expectedPolicyRevision: ready.agentTools.revision, enabled: true,
        enabledToolIds: ["agent.context"], presentation: ready.agentTools.presentation,
        resourceScope: ready.agentTools.resourceScope, policySet: association };
      await store.setAgentToolPolicy(input);
      expect(operateThread).toHaveBeenLastCalledWith("thread-1", {
        kind: "set_agent_tool_policy", mutationId: expect.any(String), ...input,
      });
    }
    await expect(store.setAgentToolPolicy({ expectedPolicyRevision: ready.agentTools.revision,
      enabled: true, enabledToolIds: ["unknown.tool"], presentation: ready.agentTools.presentation,
      resourceScope: ready.agentTools.resourceScope, policySet: null })).rejects.toThrow("no longer available");
    expect(operateThread).toHaveBeenCalledTimes(2);
  });

  it.each(["progressive", "individual"] as const)(
    "submits running CLI %s enablement and disablement without changing presentation",
    async (mode) => {
      const operateThread = vi.fn().mockResolvedValue({ status: "accepted" });
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        { operateThread } as unknown as ApiClient,
        transport,
      );
      await store.start();
      const ready = snapshot();
      ready.agentTools = {
        ...ready.agentTools,
        presentation: { surface: "cli", mode },
      };
      transport.thread?.onConnection("connected");
      transport.thread?.onEnvelope({
        eventId: `${hubId}.0`,
        projectionGeneration: "projection-1",
        event: {
          type: "snapshot",
          generation: "projection-1",
          snapshot: ready,
        },
      });
      for (const enabled of [true, false]) {
        const input = {
          expectedPolicyRevision: 0,
          enabled,
          enabledToolIds: [],
          presentation: { surface: "cli" as const, mode },
          resourceScope: { allowOtherEnvironments: true, allowOtherProjects: true },
        };
        await store.setAgentToolPolicy(input);
        expect(operateThread).toHaveBeenLastCalledWith("thread-1", {
          kind: "set_agent_tool_policy",
          mutationId: expect.any(String),
          ...input,
        });
      }
    },
  );

  it.each([
    ["native", "native", "progressive"],
    ["native", "cli", "progressive"],
    ["cli", "native", "progressive"],
    ["cli", "cli", "individual"],
  ] as const)(
    "rejects running policy change from %s to %s %s",
    async (surface, nextSurface, mode) => {
      const operateThread = vi.fn();
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        { operateThread } as unknown as ApiClient,
        transport,
      );
      await store.start();
      const ready = snapshot();
      ready.agentTools = {
        ...ready.agentTools,
        presentation: { surface, mode: "progressive" },
        presentationOptions: [
          { surface: "native", modes: ["progressive", "individual"] },
          { surface: "cli", modes: ["progressive", "individual"] },
        ],
      };
      transport.thread?.onConnection("connected");
      transport.thread?.onEnvelope({
        eventId: `${hubId}.0`,
        projectionGeneration: "projection-1",
        event: {
          type: "snapshot",
          generation: "projection-1",
          snapshot: ready,
        },
      });
      await expect(
        store.setAgentToolPolicy({
          expectedPolicyRevision: 0,
          enabled: true,
          enabledToolIds: [],
          presentation: { surface: nextSurface, mode },
          resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
        }),
      ).rejects.toThrow("require an idle thread");
      expect(operateThread).not.toHaveBeenCalled();
    },
  );

  it("rejects agent-tool policy edits against a stale local revision", async () => {
    const operateThread = vi.fn();
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { operateThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const ready = snapshot();
    ready.agentTools = { ...ready.agentTools, revision: 3 };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: { type: "snapshot", generation: "projection-1", snapshot: ready },
    });

    await expect(
      store.setAgentToolPolicy({
        expectedPolicyRevision: 2,
        enabled: false,
        enabledToolIds: [],
        presentation: { surface: "cli", mode: "progressive" },
        resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
      }),
    ).rejects.toThrow("changed in another client");
    expect(operateThread).not.toHaveBeenCalled();
  });
  it("coalesces concurrent normalized source-turn seeks", async () => {
    let release!: (value: {
      status: "not_found";
      targetTurnId: string;
    }) => void;
    const seekHistoryTurn = vi.fn(
      () =>
        new Promise<{ status: "not_found"; targetTurnId: string }>(
          (resolve) => {
            release = resolve;
          },
        ),
    );
    const store = new ThreadClientStore(
      "thread-1",
      { seekHistoryTurn } as unknown as ApiClient,
      new FakeTransport(),
    );

    const first = store.seekHistoryTurn("turn-old");
    const joined = store.seekHistoryTurn("turn-old");
    expect(joined).toBe(first);
    expect(seekHistoryTurn).toHaveBeenCalledOnce();
    release({ status: "not_found", targetTurnId: "turn-old" });
    await expect(first).resolves.toMatchObject({ status: "not_found" });
  });

  it("starts a fresh seek when a target is reopened while the previous request is pending", async () => {
    const requests: Array<(value: ThreadHistorySeekResult) => void> = [];
    const seekHistoryTurn = vi.fn(() => new Promise<ThreadHistorySeekResult>(resolve => requests.push(resolve)));
    const store = new ThreadClientStore("thread-1", { seekHistoryTurn } as unknown as ApiClient, new FakeTransport());
    const release = store.summaries.retainSeek("turn-old");
    const previous = store.seekHistoryTurn("turn-old");
    release();
    const releaseCurrent = store.summaries.retainSeek("turn-old");
    const current = store.seekHistoryTurn("turn-old");
    const result = { status: "not_found", targetTurnId: "turn-old" } as const;
    requests[0]!(result);
    await expect(previous).rejects.toThrow("thread projection changed");
    expect(store.seekHistoryTurn("turn-old")).toBe(current);
    requests[1]!(result);
    await expect(current).resolves.toEqual(result);
    expect(seekHistoryTurn).toHaveBeenCalledTimes(2);
    releaseCurrent();
    store.dispose();
  });

  it("coalesces fork activation and replays the exact request after a transport error", async () => {
    let release!: (value: { status: "created"; childThreadId: string }) => void;
    const forkThread = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockImplementationOnce(
        () =>
          new Promise<{ status: "created"; childThreadId: string }>(
            (resolve) => {
              release = resolve;
            },
          ),
      )
      .mockResolvedValueOnce({
        status: "recovery_required",
        childThreadId: "child-unknown",
        retryable: false,
        diagnostic: "Provider creation outcome is unknown.",
      });
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { forkThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const ready = snapshot();
    ready.turnsById["turn-1"] = {
      ...ready.turnsById["turn-1"]!,
      status: "completed",
      completedAt: "2026-07-30T15:02:00.000Z",
    };
    ready.runState = "idle";
    ready.thread = { ...ready.thread, runState: "idle" };
    ready.capabilities = { ...ready.capabilities, runState: "idle" };
    delete ready.activeTurnId;
    ready.forkSource = {
      selectedCompletedTurn: { available: true },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: { text: "Provider snapshots are unavailable." },
      },
    };
    ready.forksByTurnId["turn-1"] = {
      sourceTurnId: "turn-1",
      expectedTurnRevision: 0,
      available: true,
    };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: ready,
      },
    });

    const capability = ready.forksByTurnId["turn-1"]!;
    await expect(store.forkTurn(capability)).rejects.toThrow("connection lost");
    const firstRequest = forkThread.mock.calls[0]![1];
    expect(store.getSnapshot().forkAttempts["turn-1"]).toEqual({
      phase: "request_failed",
      retryable: true,
      diagnostic: "connection lost",
    });

    const retry = store.forkTurn(capability);
    const duplicate = store.forkTurn(capability);
    expect(retry).toBe(duplicate);
    expect(forkThread.mock.calls[1]![1]).toEqual(firstRequest);
    expect(store.getSnapshot().forkAttempts["turn-1"]).toEqual({
      phase: "pending",
    });
    release({ status: "created", childThreadId: "child-1" });
    await expect(retry).resolves.toEqual({
      status: "created",
      childThreadId: "child-1",
    });
    expect(store.getSnapshot().forkAttempts["turn-1"]).toBeUndefined();

    await expect(store.forkTurn(capability)).resolves.toMatchObject({
      status: "recovery_required",
      retryable: false,
    });
    await expect(store.forkTurn(capability)).rejects.toThrow(
      "unresolved provider work",
    );
    store.clearForkAttempt("turn-1");
    expect(store.getSnapshot().forkAttempts["turn-1"]).toMatchObject({
      phase: "recovery_required",
      childThreadId: "child-unknown",
    });
    expect(forkThread).toHaveBeenCalledTimes(3);
  });

  it("locks a deterministic nonretryable fork refusal until it is dismissed", async () => {
    const forkThread = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, "conflict", "Fork prerequisites changed.", false),
      )
      .mockResolvedValueOnce({
        status: "created",
        childThreadId: "child-after-dismiss",
      });
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { forkThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const ready = snapshot();
    ready.turnsById["turn-1"] = {
      ...ready.turnsById["turn-1"]!,
      status: "completed",
      completedAt: "2026-07-30T15:02:00.000Z",
    };
    ready.runState = "idle";
    ready.thread = { ...ready.thread, runState: "idle" };
    ready.capabilities = { ...ready.capabilities, runState: "idle" };
    delete ready.activeTurnId;
    ready.forkSource = {
      selectedCompletedTurn: { available: true },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: { text: "Provider snapshots are unavailable." },
      },
    };
    const capability = {
      sourceTurnId: "turn-1",
      expectedTurnRevision: 0,
      available: true,
    } as const;
    ready.forksByTurnId["turn-1"] = capability;
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: ready,
      },
    });

    await expect(store.forkTurn(capability)).rejects.toThrow(
      "Fork prerequisites changed.",
    );
    const rejectedRequest = forkThread.mock.calls[0]![1];
    expect(store.getSnapshot().forkAttempts["turn-1"]).toEqual({
      phase: "request_failed",
      retryable: false,
      diagnostic: "Fork prerequisites changed.",
    });
    await expect(store.forkTurn(capability)).rejects.toThrow(
      "Fork prerequisites changed.",
    );
    expect(forkThread).toHaveBeenCalledOnce();

    store.clearForkAttempt("turn-1");
    await expect(store.forkTurn(capability)).resolves.toEqual({
      status: "created",
      childThreadId: "child-after-dismiss",
    });
    expect(forkThread.mock.calls[1]![1].mutationId).not.toBe(
      rejectedRequest.mutationId,
    );
  });

  it("uses a presented seek-page capability that is outside the live snapshot", async () => {
    const forkThread = vi.fn(async () => ({
      status: "created" as const,
      childThreadId: "child-deep",
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { forkThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    installSnapshot(transport);

    await expect(
      store.forkTurn({
        sourceTurnId: "turn-outside-live-window",
        expectedTurnRevision: 17,
        available: true,
      }),
    ).resolves.toEqual({
      status: "created",
      childThreadId: "child-deep",
    });
    expect(forkThread).toHaveBeenCalledWith("thread-1", {
      boundary: "selected_completed_turn",
      sourceTurnId: "turn-outside-live-window",
      expectedTurnRevision: 17,
      mutationId: expect.any(String),
    });
  });

  it("forks the latest provider snapshot with its distinct request and attempt key", async () => {
    const forkThread = vi.fn(async () => ({
      status: "created" as const,
      childThreadId: "child-snapshot",
    }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { forkThread } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const ready = snapshot();
    ready.forkSource = {
      selectedCompletedTurn: {
        available: false,
        unavailableReason: { text: "No completed turn is available." },
      },
      latestProviderSnapshot: { available: true },
    };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: ready,
      },
    });

    await expect(store.forkLatestProviderSnapshot()).resolves.toEqual({
      status: "created",
      childThreadId: "child-snapshot",
    });
    expect(forkThread).toHaveBeenCalledWith("thread-1", {
      boundary: "latest_provider_snapshot",
      mutationId: expect.any(String),
    });
    expect(
      store.getSnapshot().forkAttempts["$latest_provider_snapshot"],
    ).toBeUndefined();
  });

  it("surfaces a terminal cold-load failure and retries only on request", async () => {
    setDiagnosticCategoryEnabled("thread_load", true);
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start(beginThreadLoadAttempt("thread-1", "navigation"));
    const failed = transport.thread!;

    failed.onLoadError?.({
      format: "sedes-thread-load-error-v1",
      requestId: "request-missing-workspace",
      error: {
        code: "workspace_missing",
        message: "The workspace directory was moved or removed.",
        retryable: false,
      },
    });

    expect(store.getSnapshot()).toMatchObject({
      status: "error",
      connection: "disconnected",
      authoritative: false,
      error: "The workspace directory was moved or removed.",
      loadFailure: {
        requestId: "request-missing-workspace",
        error: { code: "workspace_missing", retryable: false },
      },
    });
    expect(store.getSnapshot().snapshot).toBeUndefined();
    expect(readDiagnostics().at(-1)).toMatchObject({
      event: "thread_load_failed",
      details: {
        code: "workspace_missing",
        requestId: "request-missing-workspace",
        retryable: false,
      },
    });
    expect(transport.threads).toHaveLength(1);

    store.retryLoad();
    expect(failed.getReplayCursor?.()).toBeUndefined();
    expect(transport.threads).toHaveLength(2);
    expect(store.getSnapshot()).toMatchObject({
      status: "loading",
      connection: "reconnecting",
      authoritative: false,
    });
    expect(store.getSnapshot().loadFailure).toBeUndefined();
    store.dispose();
  });

  it("retains cached history read-only when a refresh load fails", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    installSnapshot(transport);
    const retained = store.getSnapshot().snapshot;
    const failedSubscription = transport.thread!;
    expect(failedSubscription.getReplayCursor?.()).toBe(`${hubId}.0`);

    failedSubscription.onLoadError?.({
      format: "sedes-thread-load-error-v1",
      requestId: "request-too-large",
      error: {
        code: "backend_unavailable",
        message: "This thread is too large to display safely.",
        retryable: false,
      },
    });

    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      connection: "disconnected",
      authoritative: false,
      loadFailure: { requestId: "request-too-large" },
    });
    expect(store.getSnapshot().snapshot).toBe(retained);
    expect(failedSubscription.getReplayCursor?.()).toBe(`${hubId}.0`);
    await expect(store.stopActiveTurn()).rejects.toThrow(
      "Wait for the thread to reconnect and receive an authoritative snapshot.",
    );
    store.retryLoad();
    expect(transport.threads).toHaveLength(2);
    expect(transport.thread?.getReplayCursor?.()).toBe(`${hubId}.0`);
    store.dispose();
  });

  it("bounds load retries and restores the budget on paused re-entry", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as ApiClient,
        transport,
      );
      await store.start();

      transport.thread?.onLoadError?.({
        format: "sedes-thread-load-error-v1",
        requestId: "request-timeout",
        error: {
          code: "backend_unavailable",
          message: "The backend timed out while loading this thread.",
          retryable: true,
        },
      });

      expect(store.getSnapshot()).toMatchObject({
        status: "error",
        connection: "reconnecting",
        loadFailure: {
          requestId: "request-timeout",
          error: { retryable: true },
        },
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(transport.threads).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.threads).toHaveLength(2);

      // Time spent in a slow failed acquisition is not healthy evidence and
      // must not reset the exponential backoff.
      await vi.advanceTimersByTimeAsync(15_000);
      transport.thread?.onLoadError?.({
        format: "sedes-thread-load-error-v1",
        requestId: "request-timeout-2",
        error: {
          code: "backend_unavailable",
          message: "The backend timed out while loading this thread.",
          retryable: true,
        },
      });
      await vi.advanceTimersByTimeAsync(499);
      expect(transport.threads).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.threads).toHaveLength(3);

      transport.thread?.onLoadError?.({
        format: "sedes-thread-load-error-v1",
        requestId: "request-timeout-3",
        error: {
          code: "backend_unavailable",
          message: "The backend timed out while loading this thread.",
          retryable: true,
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(transport.threads).toHaveLength(4);

      transport.thread?.onLoadError?.({
        format: "sedes-thread-load-error-v1",
        requestId: "request-timeout-4",
        error: {
          code: "backend_unavailable",
          message: "The backend timed out while loading this thread.",
          retryable: true,
        },
      });
      expect(store.getSnapshot().connection).toBe("disconnected");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(transport.threads).toHaveLength(4);

      store.pause("inactive");
      await store.start();

      expect(transport.threads).toHaveLength(5);
      expect(store.getSnapshot()).toMatchObject({
        status: "loading",
        connection: "reconnecting",
        authoritative: false,
      });
      expect(store.getSnapshot().error).toBeUndefined();
      expect(store.getSnapshot().loadFailure).toBeUndefined();

      transport.thread?.onLoadError?.({
        format: "sedes-thread-load-error-v1",
        requestId: "request-timeout-after-re-entry",
        error: {
          code: "backend_unavailable",
          message: "The backend timed out while loading this thread.",
          retryable: true,
        },
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(transport.threads).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.threads).toHaveLength(6);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores authority when a scheduled load retry reaches live", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as ApiClient,
        transport,
      );
      await store.start();
      transport.thread?.onLoadError?.({
        format: "sedes-thread-load-error-v1",
        requestId: "request-transient",
        error: {
          code: "backend_overloaded",
          message: "The backend is temporarily overloaded.",
          retryable: true,
        },
      });
      await vi.advanceTimersByTimeAsync(250);

      installSnapshot(transport);
      transport.thread?.onLive?.();
      transport.thread?.onConnection("connected");

      expect(store.getSnapshot()).toMatchObject({
        status: "ready",
        connection: "connected",
        authoritative: true,
      });
      expect(store.getSnapshot().loadFailure).toBeUndefined();
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes authority during reconnect and restores it when replay is caught up", async () => {
    const api = {} as ApiClient;
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", api, transport);
    await store.start();
    installSnapshot(transport);

    expect(store.getSnapshot().authoritative).toBe(true);
    transport.thread?.onConnection("reconnecting");

    expect(store.getSnapshot()).toMatchObject({
      connection: "reconnecting",
      authoritative: false,
    });
    transport.thread?.onConnection("connected");
    expect(store.getSnapshot().authoritative).toBe(true);
  });

  it("consumes a real checkpoint handshake, preserves retained history and notices, and refreshes questions", async () => {
    setDiagnosticCategoryEnabled("thread_load", true);
    FakeBrowserEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeBrowserEventSource);
    const transport = new BrowserEventStreamTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    const refreshQuestions = vi
      .spyOn(store, "loadQuestionRequests")
      .mockResolvedValue();
    try {
      await store.start(beginThreadLoadAttempt("thread-1", "navigation"));
      const source = FakeBrowserEventSource.instances[0]!;
      const current = snapshot();
      current.history = { hasOlder: true, olderCursor: "history-retained" };
      const notices: ThreadCheckpoint["notices"] = [{
        id: "retained-notice",
        tone: "info",
        message: { text: "Still working" },
        createdAt: "2026-07-30T15:00:00.000Z",
      }];
      const beforeRefresh = refreshQuestions.mock.calls.length;
      source.emit("thread-checkpoint", {
        eventId: `${hubId}.1000`,
        projectionGeneration: "projection-1",
        snapshot: current,
        notices,
        capabilityThreadRevision: current.thread.threadRevision,
        capabilityRunState: "running",
      });
      expect(store.getSnapshot()).toMatchObject({
        status: "ready", authoritative: false, snapshot: current,
      });
      expect(store.normalized.state.notices).toEqual(notices);
      expect(refreshQuestions).toHaveBeenCalledTimes(beforeRefresh + 1);
      source.emit("thread", {
        eventId: `${hubId}.1001`,
        projectionGeneration: "projection-1",
        event: { type: "run_state", generation: "projection-1", state: "idle" },
      });
      expect(store.getSnapshot().authoritative).toBe(false);
      source.emit("thread-live", {});
      expect(store.getSnapshot()).toMatchObject({
        authoritative: false,
        connection: "connected",
        snapshot: { runState: "idle", history: current.history },
      });
      expect(store.normalized.replayCursor).toBe(`${hubId}.1001`);
      source.emit("thread", {
        eventId: `${hubId}.1002`,
        projectionGeneration: "projection-1",
        event: {
          type: "capabilities_changed",
          generation: "projection-1",
          threadRevision: 7,
          capabilities: { ...current.capabilities, runState: "idle" },
          providerFeatures: current.providerFeatures,
        },
      });
      source.emit("thread-live", {});
      expect(store.getSnapshot().authoritative).toBe(true);
      source.emit("thread-checkpoint", {
        eventId: `${hubId}.999`,
        projectionGeneration: "projection-1",
        snapshot: snapshot(),
        notices: [],
        capabilityThreadRevision: 7,
        capabilityRunState: "running",
      });
      expect(store.getSnapshot().snapshot?.history).toEqual(current.history);
      expect(store.normalized.state.notices).toEqual(notices);
      expect(refreshQuestions).toHaveBeenCalledTimes(beforeRefresh + 1);
      expect(readDiagnostics()).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "snapshot_store_ignored", details: expect.objectContaining({ status: "ignored" }) }),
      ]));
      expect(readDiagnostics().some(entry => entry.event === "snapshot_store_rejected")).toBe(false);
    } finally {
      store.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("rejects a live transition when a checkpoint's newer suffix has a sequence gap", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    const subscription = transport.thread!;
    subscription.onCheckpoint?.({
      eventId: `${hubId}.100`,
      projectionGeneration: "projection-1",
      snapshot: snapshot(),
      notices: [],
      capabilityThreadRevision: 7,
      capabilityRunState: "running",
    });
    subscription.onEnvelope({
      eventId: `${hubId}.102`,
      projectionGeneration: "projection-1",
      event: { type: "usage_changed", generation: "projection-1", usage: {} },
    });
    expect(subscription.onLive?.()).toBe(false);
    expect(store.getSnapshot().authoritative).toBe(false);
    store.dispose();
  });

  it("reconciles checkpoint materialization with an existing optimistic delivery without recreating it", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    installSnapshot(transport);
    store.stageComposerTransfer("checkpoint-delivery", "submit", snapshot().draft);
    transport.thread?.onConnection("reconnecting");
    const current = snapshot();
    current.itemsById["materialized"] = {
      id: "materialized",
      turnId: "turn-1",
      kind: "user_message",
      revision: 0,
      status: "completed",
      deliveryOperationId: "checkpoint-delivery",
      content: [{ kind: "text", text: { text: "Continue" } }],
    };
    current.turnsById["turn-1"] = {
      ...current.turnsById["turn-1"]!, orderedItemIds: ["materialized"],
    };
    transport.thread?.onCheckpoint?.({
      eventId: `${hubId}.100`,
      projectionGeneration: "projection-1",
      snapshot: current,
      notices: [],
      capabilityThreadRevision: 7,
      capabilityRunState: "running",
    });
    expect(store.getSnapshot().pendingComposerTransfers).toMatchObject([{
      operationId: "checkpoint-delivery",
      authorityState: "materialized",
      materializedItemId: "materialized",
    }]);
    expect(store.getSnapshot().authoritative).toBe(false);
    transport.thread?.onLive?.();
    transport.thread?.onConnection("connected");
    expect(store.getSnapshot().authoritative).toBe(true);
    expect(Object.keys(store.getSnapshot().snapshot!.itemsById)).toEqual(["materialized"]);
    store.dispose();
  });

  it("applies a contiguous replay suffix while withholding authority until caught up", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    const subscription = transport.thread!;
    installSnapshot(transport);

    subscription.onConnection("reconnecting");
    subscription.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "usage_changed",
        generation: "projection-1",
        usage: {},
      },
    });

    expect(store.getSnapshot()).toMatchObject({
      connection: "reconnecting",
      authoritative: false,
    });
    expect(transport.threads).toHaveLength(1);

    subscription.onLive?.();
    subscription.onConnection("connected");
    expect(store.getSnapshot()).toMatchObject({
      connection: "connected",
      authoritative: true,
    });
    expect(transport.threads).toHaveLength(1);
    store.dispose();
  });

  it("rejects the live transition when a buffered replay suffix is invalid", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    const subscription = transport.thread!;
    installSnapshot(transport);

    subscription.onConnection("reconnecting");
    subscription.onEnvelope({
      eventId: `${hubId}.2`,
      projectionGeneration: "projection-1",
      event: {
        type: "usage_changed",
        generation: "projection-1",
        usage: {},
      },
    });

    expect(subscription.onLive?.()).toBe(false);
    expect(store.getSnapshot()).toMatchObject({
      connection: "reconnecting",
      authoritative: false,
      error: "Thread stream needs a new snapshot: transport_sequence_gap",
    });
    store.dispose();
  });

  it("recovers authority after a real transport receives a zero-loss replay handshake", async () => {
    FakeBrowserEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeBrowserEventSource);
    const transport = new BrowserEventStreamTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    const source = FakeBrowserEventSource.instances[0]!;
    source.emit("thread", {
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: snapshot(),
      },
    });
    source.emit("thread-live", {});
    expect(store.getSnapshot()).toMatchObject({
      connection: "connected",
      authoritative: true,
    });

    source.onerror?.();
    expect(store.getSnapshot()).toMatchObject({
      connection: "reconnecting",
      authoritative: false,
    });

    // The browser reconnects this EventSource with Last-Event-ID. With no
    // lost events, the server has no normalized envelope to replay.
    source.emit("thread-live", {});
    expect(store.getSnapshot()).toMatchObject({
      connection: "connected",
      authoritative: true,
    });
    store.dispose();
  });

  it("requires a replacement snapshot after a transport protocol error", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();
    const subscription = transport.thread;
    installSnapshot(transport);

    subscription?.onProtocolError?.(new Error("Malformed event envelope."));
    expect(subscription?.getReplayCursor?.()).toBeUndefined();
    subscription?.onConnection("reconnecting");
    expect(store.getSnapshot()).toMatchObject({
      connection: "reconnecting",
      authoritative: false,
      error: "Malformed event envelope.",
    });
    expect(transport.thread).toBe(subscription);

    subscription?.onConnection("connected");
    expect(store.getSnapshot()).toMatchObject({
      connection: "connected",
      authoritative: false,
    });

    subscription?.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: snapshot(),
      },
    });
    expect(store.getSnapshot().authoritative).toBe(true);
    expect(transport.thread).toBe(subscription);
  });

  it("shows a cold protocol failure instead of retaining the loading state", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {} as ApiClient, transport);
    await store.start();

    transport.thread?.onTerminalProtocolError?.(
      new Error("Invalid normalized thread load error."),
    );

    expect(store.getSnapshot()).toMatchObject({
      status: "error",
      connection: "disconnected",
      authoritative: false,
      error: "Invalid normalized thread load error.",
      terminalLoadError: "Invalid normalized thread load error.",
    });
    store.dispose();
  });

  it("ignores callbacks from a superseded store-owned subscription", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);
      const superseded = transport.thread!;

      superseded.onEnvelope({
        eventId: `${hubId}.2`,
        projectionGeneration: "projection-1",
        event: {
          type: "usage_changed",
          generation: "projection-1",
          usage: {},
        },
      });
      // Envelopes apply at the next frame flush; the invalidation's
      // resubscribe backoff starts from that flush.
      await vi.advanceTimersByTimeAsync(160);
      expect(transport.threads).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(250);

      expect(transport.threads).toHaveLength(2);
      expect(store.getSnapshot()).toMatchObject({
        connection: "reconnecting",
        authoritative: false,
      });
      superseded.onConnection("connected");
      superseded.onEnvelope({
        eventId: `${hubId}.3`,
        projectionGeneration: "projection-stale",
        event: {
          type: "snapshot",
          generation: "projection-stale",
          snapshot: snapshot(),
        },
      });
      expect(store.getSnapshot()).toMatchObject({
        connection: "reconnecting",
        authoritative: false,
      });

      const current = transport.thread!;
      current.onEnvelope({
        eventId: `${hubId}.3`,
        projectionGeneration: "projection-2",
        event: {
          type: "snapshot",
          generation: "projection-2",
          snapshot: snapshot(),
        },
      });
      current.onConnection("connected");
      expect(store.getSnapshot()).toMatchObject({
        connection: "connected",
        authoritative: true,
      });
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies the HTTP history envelope once and ignores its SSE retry", async () => {
    const historyEnvelope: ThreadEventEnvelope = {
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "history_prepend",
        generation: "projection-1",
        page: {
          orderedTurnIds: ["turn-older"],
          forkSource: {
            selectedCompletedTurn: {
              available: false,
              unavailableReason: {
                text: "Forking is unavailable in this fixture.",
              },
            },
            latestProviderSnapshot: {
              available: false,
              unavailableReason: {
                text: "Forking is unavailable in this fixture.",
              },
            },
          },
          summariesByTurnId: {},
          forksByTurnId: {
            "turn-older": {
              sourceTurnId: "turn-older",
              expectedTurnRevision: 0,
              available: false,
              unavailableReason: {
                text: "Forking is unavailable in this fixture.",
              },
            },
          },
          turnsById: {
            "turn-older": {
              id: "turn-older",
              revision: 0,
              status: "completed",
              orderedItemIds: [],
            },
          },
          itemsById: {},
        },
      },
    };
    const loadOlderHistory = vi.fn(async () => historyEnvelope);
    const api = { loadOlderHistory } as unknown as ApiClient;
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", api, transport);
    await store.start();
    const initial = snapshot();
    initial.history = {
      hasOlder: true,
      olderCursor: "history_application_cursor",
    };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: initial,
      },
    });

    await store.loadOlderHistory();
    transport.thread?.onEnvelope(historyEnvelope);

    expect(loadOlderHistory).toHaveBeenCalledWith(
      "thread-1",
      "history_application_cursor",
      10,
      "full",
    );
    expect(store.getSnapshot().snapshot?.orderedTurnIds).toEqual([
      "turn-older",
      "turn-1",
    ]);
    expect(store.getSnapshot().snapshot?.history).toEqual({
      hasOlder: false,
    });
    expect(store.getSnapshot().authoritative).toBe(true);
  });

  it("joins concurrent older-history loads instead of skipping a caller", async () => {
    let release!: (value: ThreadEventEnvelope) => void;
    const historyEnvelope: ThreadEventEnvelope = {
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "history_prepend",
        generation: "projection-1",
        page: {
          orderedTurnIds: [],
          forkSource: {
            selectedCompletedTurn: {
              available: false,
              unavailableReason: { text: "Unavailable." },
            },
            latestProviderSnapshot: {
              available: false,
              unavailableReason: { text: "Unavailable." },
            },
          },
          summariesByTurnId: {},
          forksByTurnId: {},
          turnsById: {},
          itemsById: {},
        },
      },
    };
    const loadOlderHistory = vi.fn(
      () => new Promise<ThreadEventEnvelope>((resolve) => (release = resolve)),
    );
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { loadOlderHistory } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const initial = snapshot();
    initial.history = { hasOlder: true, olderCursor: "cursor-1" };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: initial,
      },
    });

    const first = store.loadOlderHistory();
    const second = store.loadOlderHistory();
    expect(first).toBe(second);
    expect(loadOlderHistory).toHaveBeenCalledOnce();
    release(historyEnvelope);
    await Promise.all([first, second]);
  });

  it("loads every bounded history page sequentially with the browser preference", async () => {
    localStorage.setItem("sedes-history-page-size", "25");
    const historyEnvelope = (
      sequence: number,
      turnId: string,
      previousCursor?: string,
    ): ThreadEventEnvelope => ({
      eventId: `${hubId}.${sequence}`,
      projectionGeneration: "projection-1",
      event: {
        type: "history_prepend",
        generation: "projection-1",
        page: {
          orderedTurnIds: [turnId],
          forkSource: {
            selectedCompletedTurn: {
              available: false,
              unavailableReason: { text: "Unavailable." },
            },
            latestProviderSnapshot: {
              available: false,
              unavailableReason: { text: "Unavailable." },
            },
          },
          summariesByTurnId: {},
          forksByTurnId: {
            [turnId]: {
              sourceTurnId: turnId,
              expectedTurnRevision: 0,
              available: false,
              unavailableReason: { text: "Unavailable." },
            },
          },
          turnsById: {
            [turnId]: {
              id: turnId,
              revision: 0,
              status: "completed",
              orderedItemIds: [],
            },
          },
          itemsById: {},
          ...(previousCursor ? { previousCursor } : {}),
        },
      },
    });
    const loadOlderHistory = vi
      .fn()
      .mockResolvedValueOnce(historyEnvelope(1, "turn-older-2", "cursor-2"))
      .mockResolvedValueOnce(historyEnvelope(2, "turn-older-1"));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { loadOlderHistory } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const initial = snapshot();
    initial.history = { hasOlder: true, olderCursor: "cursor-1" };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: initial,
      },
    });

    await store.loadAllOlderHistory();

    expect(loadOlderHistory.mock.calls).toEqual([
      ["thread-1", "cursor-1", 25, "full"],
      ["thread-1", "cursor-2", 25, "full"],
    ]);
    expect(store.getSnapshot().snapshot?.orderedTurnIds).toEqual([
      "turn-older-1",
      "turn-older-2",
      "turn-1",
    ]);
    expect(store.getSnapshot().snapshot?.history).toEqual({ hasOlder: false });
  });

  it("stops load-all after disposal without requesting or applying another page", async () => {
    const firstPage: ThreadEventEnvelope = {
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: {
        type: "history_prepend",
        generation: "projection-1",
        page: {
          orderedTurnIds: ["turn-older"],
          forkSource: {
            selectedCompletedTurn: {
              available: false,
              unavailableReason: { text: "Unavailable." },
            },
            latestProviderSnapshot: {
              available: false,
              unavailableReason: { text: "Unavailable." },
            },
          },
          summariesByTurnId: {},
          forksByTurnId: {
            "turn-older": {
              sourceTurnId: "turn-older",
              expectedTurnRevision: 0,
              available: false,
              unavailableReason: { text: "Unavailable." },
            },
          },
          turnsById: {
            "turn-older": {
              id: "turn-older",
              revision: 0,
              status: "completed",
              orderedItemIds: [],
            },
          },
          itemsById: {},
          previousCursor: "cursor-2",
        },
      },
    };
    const loadOlderHistory = vi.fn(async () => firstPage);
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { loadOlderHistory } as unknown as ApiClient,
      transport,
    );
    await store.start();
    const initial = snapshot();
    initial.history = { hasOlder: true, olderCursor: "cursor-1" };
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: initial,
      },
    });
    let stateAtDispose:
      ReturnType<ThreadClientStore["getSnapshot"]> | undefined;
    store.subscribe(() => {
      const current = store.getSnapshot();
      if (
        current.snapshot?.history.hasOlder &&
        current.snapshot.history.olderCursor === "cursor-2"
      ) {
        stateAtDispose = current;
        store.dispose();
      }
    });

    await store.loadAllOlderHistory();

    expect(loadOlderHistory).toHaveBeenCalledOnce();
    expect(stateAtDispose).toBeDefined();
    expect(store.getSnapshot()).toBe(stateAtDispose);
    expect(store.getSnapshot().snapshot?.orderedTurnIds).toEqual([
      "turn-older",
      "turn-1",
    ]);
  });

  it("sends opaque setting values without parsing backend model identifiers", async () => {
    const operations: ThreadApplicationOperation[] = [];
    const api = {
      operateThread: vi.fn(
        async (_threadId: string, operation: ThreadApplicationOperation) => {
          operations.push(operation);
          return { status: "completed" as const };
        },
      ),
    } as unknown as ApiClient;
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", api, transport);
    await store.start();
    installSnapshot(transport);

    await store.perform({
      action: "set_setting",
      settingId: "model",
      value: "model-option-2",
    });

    expect(operations).toEqual([
      {
        kind: "perform",
        mutationId: expect.any(String),
        expectedThreadRevision: 7,
        expectedSettingsRevision: 3,
        operation: {
          action: "set_setting",
          settingId: "model",
          value: "model-option-2",
        },
      },
    ]);
  });

  it("flushes the registered composer draft before moving an unbound draft through the normalized operation", async () => {
    const calls: string[] = [];
    const saveDraft = vi.fn(
      async (
        _threadId: string,
        _draft: {
          text: string;
          contextExcerpts: [];
          attachments: [];
          taskReferences: [];
          revision: number;
        },
      ) => {
        calls.push("draft");
        return {
          text: "Preserve this idea",
          contextExcerpts: [],
          attachments: [],
          taskReferences: [],
          revision: 5,
          updatedAt: "2026-07-30T15:01:00.000Z",
        };
      },
    );
    const operateThread = vi.fn(
      async (_threadId: string, operation: ThreadApplicationOperation) => {
        calls.push("move");
        return { status: "completed" as const, operation };
      },
    );
    const api = { saveDraft, operateThread } as unknown as ApiClient;
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", api, transport);
    await store.start();
    const draftSnapshot = snapshot();
    draftSnapshot.thread = {
      ...draftSnapshot.thread,
      backingState: "unbound",
      runState: "idle",
    };
    draftSnapshot.runState = "idle";
    draftSnapshot.capabilities.runState = "idle";
    delete draftSnapshot.activeTurnId;
    draftSnapshot.orderedTurnIds = [];
    draftSnapshot.turnsById = {};
    draftSnapshot.forksByTurnId = {};
    draftSnapshot.draft = {
      text: "Original",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
    };
    draftSnapshot.capabilities.operations.push({
      id: "move_draft",
      label: { text: "Move draft" },
      destructive: false,
      available: true,
      parameters: { kind: "workspace" },
    });
    transport.thread?.onConnection("connected");
    transport.thread?.onEnvelope({
      eventId: `${hubId}.0`,
      projectionGeneration: "projection-1",
      event: {
        type: "snapshot",
        generation: "projection-1",
        snapshot: draftSnapshot,
      },
    });
    // The composer owns draft text locally; it registers this flush so a
    // workspace move cannot strand unsaved text.
    const unregister = store.registerDraftFlush(async () => {
      const saved = await saveDraft("thread-1", {
        text: "Preserve this idea",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 4,
      });
      return saved;
    });

    await store.moveDraft("workspace-2");
    unregister();

    expect(calls).toEqual(["draft", "move"]);
    expect(saveDraft).toHaveBeenCalledWith("thread-1", {
      text: "Preserve this idea",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
    });
    expect(operateThread).toHaveBeenCalledWith("thread-1", {
      kind: "move_draft",
      workspaceId: "workspace-2",
      expectedThreadRevision: 7,
      mutationId: expect.any(String),
    });
  });

  it("exposes Stop as a capability-gated interrupt operation", async () => {
    const operateThread = vi.fn(async () => ({
      status: "accepted" as const,
      operationId: "operation-1",
    }));
    const api = { operateThread } as unknown as ApiClient;
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", api, transport);
    await store.start();
    installSnapshot(transport);

    await store.stopActiveTurn();

    expect(operateThread).toHaveBeenCalledWith("thread-1", {
      kind: "interrupt",
      operationId: expect.any(String),
    });
  });

  it("retains the exact Speed envelope while leaving Stop and composer actions available", async () => {
    let resolve!: (result: ThreadApplicationMutationResult) => void;
    const pending = new Promise<ThreadApplicationMutationResult>(done => { resolve = done; });
    const operateThread = vi.fn(async (_threadId: string, operation: ThreadApplicationOperation) =>
      operation.kind === "perform" ? pending : { status: "accepted" as const, operationId: "stop" });
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const initial = snapshot();
    initial.capabilities.providerFeatures = [{ ref: CODEX_SPEED_REF, revision: 7, mutationRevision: 2,
      label: { text: "Speed" }, availability: "available", presentationSlots: ["composer_action"],
      operations: [{ actionId: "set_speed", label: { text: "Set Speed" }, confirmation: "none", execution: "inline",
        effects: { application: "write", modelUsage: "none", external: "none" } }] }];
    installSnapshot(transport, initial);
    const id = store.createProviderFeatureAttempt({ action: "perform_provider_feature", feature: CODEX_SPEED_REF,
      actionId: "set_speed", expectedMutationRevision: 2,
      arguments: speedArgumentsValue({ selection: "fast", currentRunTarget: { turnId: "turn-1", activationId: "activation" } }) });
    const first = store.readProviderFeatureAttempt(id);
    const envelope = operateThread.mock.calls[0]![1];
    expect(store.getSnapshot().actionPending).toBe(false);
    await store.stopActiveTurn();
    expect(operateThread.mock.calls[1]![1].kind).toBe("interrupt");
    resolve({ status: "accepted", operationId: id });
    await first;
    transport.thread!.onConnection("disconnected");
    await store.readProviderFeatureAttempt(id);
    expect(operateThread.mock.calls[2]![1]).toEqual(envelope);
    store.dispose();
    await expect(store.readProviderFeatureAttempt(id)).rejects.toThrow("original feature request");
    expect(operateThread).toHaveBeenCalledTimes(3);
  });

  it("waits for the published thread revision before sending after a permission switch", async () => {
    const operateThread = vi.fn().mockResolvedValue({ status: "accepted", operationId: "permission-change" });
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start();
    const initial = snapshotWithDeliveryModes();
    const feature = { featureId: "antigravity.permissions", schemaVersion: 1 };
    const actionId = "enable_skip_tool_permissions";
    initial.capabilities.providerFeatures = [{ ref: feature, revision: 1, mutationRevision: 1,
      availability: "available", presentationSlots: ["thread_details"], label: { text: "Antigravity permissions" },
      operations: [{ actionId, label: { text: "Skip tool permission prompts" }, confirmation: "none", execution: "inline",
        effects: { application: "write", modelUsage: "none", external: "none" } }] }];
    installSnapshot(transport, initial);

    await store.perform({ action: "perform_provider_feature", feature, actionId, arguments: null,
      expectedMutationRevision: 1 }, { waitForPublishedRevision: true });
    expect(store.getSnapshot().pendingDeliveryThreadRevision).toBe(8);
    expect(() => store.stageComposerTransfer("next-delivery", "submit", composerDraft("Continue")))
      .toThrow("Wait for the pending delivery to resolve");

    emitServerQueue(transport, 1, []);
    await vi.waitFor(() => expect(store.getSnapshot().pendingDeliveryThreadRevision).toBeUndefined());
    expect(() => store.stageComposerTransfer("next-delivery", "submit", composerDraft("Continue"))).not.toThrow();
    store.dispose();
  });

  it("shows the terminal Stop diagnostic and admits a new Stop with a fresh operation ID", async () => {
    const diagnostic = "Stop reached its deadline without a confirmed outcome. You may issue a new Stop.";
    const operateThread = vi.fn().mockResolvedValueOnce({ status: "recovery_required", retryable: false, diagnostic })
      .mockResolvedValueOnce({ status: "accepted", operationId: "second-stop" });
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { operateThread } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport);
    await expect(store.stopActiveTurn()).rejects.toThrow(diagnostic);
    await store.stopActiveTurn();
    expect(operateThread).toHaveBeenCalledTimes(2);
    expect(operateThread.mock.calls[0]![1].operationId).not.toEqual(operateThread.mock.calls[1]![1].operationId);
    store.dispose();
  });

  it("acknowledges a visible completion once without dismissing special attention", async () => {
    const dismissThreadAttention = vi.fn(async () => undefined);
    const api = { dismissThreadAttention } as unknown as ApiClient;
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", api, transport);
    await store.start();
    installSnapshot(transport);

    await Promise.all([
      store.acknowledgeVisibleCompletion("operation-1"),
      store.acknowledgeVisibleCompletion("operation-1"),
    ]);
    await store.acknowledgeVisibleCompletion("operation-1");

    expect(dismissThreadAttention).toHaveBeenCalledOnce();
    expect(dismissThreadAttention).toHaveBeenCalledWith(
      "thread-1",
      {
        kind: "unseen_completion",
        operationId: "operation-1",
      },
      expect.any(String),
    );
  });

  it("retries a transient visible-completion acknowledgement failure", async () => {
    vi.useFakeTimers();
    try {
      const dismissThreadAttention = vi
        .fn()
        .mockRejectedValueOnce(new Error("temporary network failure"))
        .mockResolvedValueOnce(undefined);
      const api = { dismissThreadAttention } as unknown as ApiClient;
      const transport = new FakeTransport();
      const store = new ThreadClientStore("thread-1", api, transport);
      await store.start();
      installSnapshot(transport);

      const acknowledgement = store.acknowledgeVisibleCompletion("operation-1");
      await vi.advanceTimersByTimeAsync(250);
      await acknowledgement;

      expect(dismissThreadAttention).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a desktop visibility wait on navigation but shares a sent request on refocus", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      let finish!: () => void;
      const request = new Promise<void>(resolve => { finish = resolve; });
      const dismissThreadAttention = vi.fn(() => request);
      const api = { dismissThreadAttention } as unknown as ApiClient;
      const store = new ThreadClientStore("thread-1", api, new FakeTransport());
      const first = new AbortController();
      const pending = store.acknowledgeVisibleCompletion("completion", first.signal);
      first.abort();
      await pending;
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(dismissThreadAttention).not.toHaveBeenCalled();

      const current = new AbortController();
      const submitted = store.acknowledgeVisibleCompletion("completion", current.signal);
      await Promise.resolve();
      expect(dismissThreadAttention).toHaveBeenCalledOnce();
      current.abort();
      const repeated = store.acknowledgeVisibleCompletion("completion", new AbortController().signal);
      await Promise.resolve();
      expect(dismissThreadAttention).toHaveBeenCalledOnce();
      finish();
      await Promise.all([submitted, repeated]);
    } finally {
      visibility.mockRestore();
    }
  });

  it("checks the native lock again even when the last main window event was focused", async () => {
    const focused = vi.spyOn(desktop, "desktopFocused").mockReturnValue(true);
    const canAcknowledge = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.stubGlobal("sedesDesktop", { canAcknowledge });
    try {
      const dismissThreadAttention = vi.fn(async () => undefined);
      const store = new ThreadClientStore("thread-1", { dismissThreadAttention } as unknown as ApiClient, new FakeTransport());
      await store.acknowledgeVisibleCompletion("completion");
      expect(dismissThreadAttention).not.toHaveBeenCalled();
      await store.acknowledgeVisibleCompletion("completion");
      expect(dismissThreadAttention).toHaveBeenCalledOnce();
    } finally {
      focused.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("checks native desktop focus before sending and retrying a completion acknowledgement", async () => {
    vi.useFakeTimers();
    const focused = vi.spyOn(desktop, "desktopFocused").mockReturnValue(false);
    try {
      const dismissThreadAttention = vi.fn().mockRejectedValueOnce(new Error("temporary"))
        .mockResolvedValue(undefined);
      const api = { dismissThreadAttention } as unknown as ApiClient;
      const store = new ThreadClientStore("thread-1", api, new FakeTransport());
      const { signal } = new AbortController();
      await store.acknowledgeVisibleCompletion("completion", signal);
      expect(dismissThreadAttention).not.toHaveBeenCalled();
      focused.mockReturnValue(true);
      const pending = store.acknowledgeVisibleCompletion("completion", signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(dismissThreadAttention).toHaveBeenCalledOnce();
      focused.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(250);
      await pending;
      expect(dismissThreadAttention).toHaveBeenCalledOnce();
      focused.mockReturnValue(true);
      await store.acknowledgeVisibleCompletion("completion", signal);
      expect(dismissThreadAttention).toHaveBeenCalledTimes(2);
    } finally {
      focused.mockRestore();
      vi.useRealTimers();
    }
  });

  it("waits for a hidden document to become visible before acknowledging completion", async () => {
    let visibility: DocumentVisibilityState = "hidden";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility,
    );
    const dismissThreadAttention = vi.fn(async () => undefined);
    const api = { dismissThreadAttention } as unknown as ApiClient;
    const store = new ThreadClientStore("thread-1", api, new FakeTransport());

    const acknowledgement =
      store.acknowledgeVisibleCompletion("operation-hidden");
    await Promise.resolve();
    expect(dismissThreadAttention).not.toHaveBeenCalled();

    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await acknowledgement;

    expect(dismissThreadAttention).toHaveBeenCalledWith(
      "thread-1",
      {
        kind: "unseen_completion",
        operationId: "operation-hidden",
      },
      expect.any(String),
    );
    store.dispose();
  });

  it("backs off between resubscribes and resets only after an applied incremental", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);
      expect(store.getSnapshot().authoritative).toBe(true);
      expect(transport.threads).toHaveLength(1);

      const poison = () =>
        transport.thread?.onEnvelope({
          eventId: `${hubId}.5`,
          projectionGeneration: "projection-1",
          event: {
            type: "usage_changed",
            generation: "projection-1",
            usage: {},
          },
        });

      // First invalidation: the poisoned envelope applies at the next
      // frame flush, and the resubscribe is scheduled from there.
      poison();
      expect(store.getSnapshot().authoritative).toBe(true);
      await vi.advanceTimersByTimeAsync(160);
      expect(store.getSnapshot().authoritative).toBe(false);
      expect(transport.threads).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(2);

      // A server that keeps failing the same way gets exponential backoff.
      poison();
      await vi.advanceTimersByTimeAsync(160);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(3);

      // An anchor snapshot alone does not reset the backoff: the poison
      // loop delivers a clean snapshot before its regressing suffix every
      // cycle. Resetting requires genuine progress — an applied incremental.
      installSnapshot(transport);
      expect(store.getSnapshot().authoritative).toBe(true);
      poison();
      await vi.advanceTimersByTimeAsync(160);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(750);
      expect(transport.threads).toHaveLength(4);

      // A successfully applied incremental proves a healthy stream and
      // resets the backoff to the floor.
      installSnapshot(transport);
      transport.thread?.onEnvelope({
        eventId: `${hubId}.1`,
        projectionGeneration: "projection-1",
        event: {
          type: "usage_changed",
          generation: "projection-1",
          usage: {},
        },
      });
      await vi.advanceTimersByTimeAsync(160);
      expect(store.getSnapshot().authoritative).toBe(true);
      transport.thread?.onEnvelope({
        eventId: `${hubId}.6`,
        projectionGeneration: "projection-1",
        event: {
          type: "usage_changed",
          generation: "projection-1",
          usage: {},
        },
      });
      await vi.advanceTimersByTimeAsync(160);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(5);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("decays resubscribe backoff after a subscription stays healthy", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);

      const poison = () =>
        transport.thread?.onEnvelope({
          eventId: `${hubId}.5`,
          projectionGeneration: "projection-1",
          event: {
            type: "usage_changed",
            generation: "projection-1",
            usage: {},
          },
        });

      // Escalate the backoff twice.
      poison();
      await vi.advanceTimersByTimeAsync(160);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(2);
      poison();
      await vi.advanceTimersByTimeAsync(160);
      await vi.advanceTimersByTimeAsync(500);
      expect(transport.threads).toHaveLength(3);

      // The new subscription stays healthy (no invalidation, and no
      // incremental arrives to reset the backoff the fast way): after the
      // healthy window the backoff decays back to the floor.
      installSnapshot(transport);
      transport.thread?.onLive?.();
      await vi.advanceTimersByTimeAsync(15_000);
      poison();
      await vi.advanceTimersByTimeAsync(160);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(4);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("batches streaming envelopes into one notification per frame, in order", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);
      const notify = vi.fn();
      store.subscribe(notify);

      const usageDelta = (sequence: number) => ({
        eventId: `${hubId}.${sequence}`,
        projectionGeneration: "projection-1",
        event: {
          type: "usage_changed" as const,
          generation: "projection-1",
          usage: {
            context: { usedTokens: sequence, windowTokens: 100 },
          },
        },
      });
      transport.thread?.onEnvelope(usageDelta(1));
      transport.thread?.onEnvelope(usageDelta(2));
      transport.thread?.onEnvelope(usageDelta(3));

      // Nothing applies synchronously: one render per frame, not per delta.
      expect(notify).not.toHaveBeenCalled();
      expect(store.getSnapshot().snapshot?.usage).toEqual({});

      await vi.advanceTimersByTimeAsync(160);

      expect(notify).toHaveBeenCalledOnce();
      // All three deltas applied, in arrival order (the cursor enforcement
      // would invalidate any reordering), ending on the last one.
      expect(store.getSnapshot().snapshot?.usage).toEqual({
        context: { usedTokens: 3, windowTokens: 100 },
      });
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("throttles envelope flushes to the streaming interval while a turn runs", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);
      const notify = vi.fn();
      store.subscribe(notify);

      // The fixture snapshot has runState "running": deltas must NOT flush
      // on the next frame, only on the streaming interval.
      transport.thread?.onEnvelope({
        eventId: `${hubId}.1`,
        projectionGeneration: "projection-1",
        event: {
          type: "usage_changed",
          generation: "projection-1",
          usage: { context: { usedTokens: 1, windowTokens: 100 } },
        },
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(notify).not.toHaveBeenCalled();
      expect(store.getSnapshot().snapshot?.usage).toEqual({});

      await vi.advanceTimersByTimeAsync(150);
      expect(notify).toHaveBeenCalledOnce();
      expect(store.getSnapshot().snapshot?.usage).toEqual({
        context: { usedTokens: 1, windowTokens: 100 },
      });
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("records the scheduled, actual, and applied streaming batch timing", async () => {
    vi.useFakeTimers();
    try {
      setDiagnosticCategoryEnabled("streaming", true);
      vi.spyOn(console, "debug").mockImplementation(() => {});
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);

      emitMaterializedSteer(transport, "diagnostic-operation");
      await vi.advanceTimersByTimeAsync(150);

      expect(readDiagnostics()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            category: "streaming",
            event: "stream_batch_scheduled",
            details: expect.objectContaining({
              batchSize: 1,
              scheduledDelayMilliseconds: 150,
            }),
          }),
          expect.objectContaining({
            category: "streaming",
            event: "stream_batch_timer_fired",
            details: expect.objectContaining({
              batchSize: 1,
              durationMilliseconds: 150,
            }),
          }),
          expect.objectContaining({
            category: "streaming",
            event: "stream_batch_applied",
            details: expect.objectContaining({ applied: 1, batchSize: 1 }),
          }),
        ]),
      );
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes the buffered batch immediately when a snapshot arrives", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);

      transport.thread?.onEnvelope({
        eventId: `${hubId}.1`,
        projectionGeneration: "projection-1",
        event: {
          type: "usage_changed",
          generation: "projection-1",
          usage: { context: { usedTokens: 7, windowTokens: 100 } },
        },
      });
      expect(store.getSnapshot().snapshot?.usage).toEqual({});

      // A snapshot flushes synchronously (first-paint latency), applying
      // the buffered incremental ahead of itself in order.
      transport.thread?.onEnvelope({
        eventId: `${hubId}.0`,
        projectionGeneration: "projection-1",
        event: {
          type: "snapshot",
          generation: "projection-1",
          snapshot: snapshot(),
        },
      });
      expect(store.getSnapshot().snapshot?.usage).toEqual({
        context: { usedTokens: 7, windowTokens: 100 },
      });
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resubscribes once when a batch invalidates mid-flush and keeps the backoff escalated", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);
      expect(transport.threads).toHaveLength(1);

      const usage = (sequence: number) => ({
        eventId: `${hubId}.${sequence}`,
        projectionGeneration: "projection-1",
        event: {
          type: "usage_changed" as const,
          generation: "projection-1",
          usage: {},
        },
      });

      // One batch: a valid incremental, then a sequence gap (poison), then
      // a third envelope that must be dropped with the dead projection.
      transport.thread?.onEnvelope(usage(1));
      transport.thread?.onEnvelope(usage(5));
      transport.thread?.onEnvelope(usage(6));
      await vi.advanceTimersByTimeAsync(160);

      expect(store.getSnapshot().authoritative).toBe(false);
      expect(store.getSnapshot().error).toContain(
        "Thread stream needs a new snapshot",
      );
      expect(transport.threads).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(250);
      // Exactly one resubscribe for the whole poisoned batch.
      expect(transport.threads).toHaveLength(2);

      // The valid incremental inside the invalidated batch must NOT reset
      // the backoff: the next poison cycle waits 500ms, not the 250ms floor.
      installSnapshot(transport);
      transport.thread?.onEnvelope(usage(5));
      await vi.advanceTimersByTimeAsync(160);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.threads).toHaveLength(3);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose cancels a pending envelope flush", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        {} as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);

      transport.thread?.onEnvelope({
        eventId: `${hubId}.1`,
        projectionGeneration: "projection-1",
        event: {
          type: "usage_changed",
          generation: "projection-1",
          usage: { context: { usedTokens: 9, windowTokens: 100 } },
        },
      });
      store.dispose();
      await vi.advanceTimersByTimeAsync(100);

      expect(store.normalized.state.snapshot?.usage).toEqual({});
      expect(store.getSnapshot().snapshot?.usage).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads bookmarks and sends explicit completed-turn preview authority", async () => {
    const listTurnBookmarks = vi.fn(async () => ({
      revision: 2,
      bookmarks: [],
    }));
    const setTurnBookmark = vi.fn(async () => ({
      revision: 3,
      bookmark: {
        turnId: "turn-1",
        userPreview: "Question",
        assistantPreview: "Answer",
        responseState: "responded" as const,
        createdAt: 10,
      },
      replayed: false,
    }));
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );

    await store.loadBookmarks();
    await store.setTurnBookmarked({
      turnId: "turn-1",
      bookmarked: true,
      preview: {
        userPreview: "Question",
        assistantPreview: "Answer",
        responseState: "responded",
      },
    });

    expect(setTurnBookmark).toHaveBeenCalledWith("thread-1", "turn-1", {
      bookmarked: true,
      expectedRevision: 2,
      mutationId: expect.any(String),
      userPreview: "Question",
      assistantPreview: "Answer",
      responseState: "responded",
    });
    expect(store.getSnapshot()).toMatchObject({
      bookmarkRevision: 3,
      bookmarkStatus: "ready",
      bookmarks: [{ turnId: "turn-1" }],
    });
  });

  it("reloads authoritative bookmarks after a revision conflict without retaining the stale error", async () => {
    const listTurnBookmarks = vi
      .fn()
      .mockResolvedValueOnce({ revision: 1, bookmarks: [] })
      .mockResolvedValueOnce({
        revision: 2,
        bookmarks: [
          {
            turnId: "turn-other",
            userPreview: "Elsewhere",
            assistantPreview: null,
            responseState: "no_response",
            createdAt: 11,
          },
        ],
      });
    const setTurnBookmark = vi
      .fn()
      .mockRejectedValue(
        new ApiError(
          409,
          "bookmark_revision_conflict",
          "Bookmark revision changed.",
          true,
        ),
      );
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();

    await expect(
      store.setTurnBookmarked({ turnId: "turn-1", bookmarked: false }),
    ).rejects.toMatchObject({ code: "bookmark_revision_conflict" });
    expect(store.getSnapshot()).toMatchObject({
      bookmarkRevision: 2,
      bookmarkError: undefined,
      bookmarks: [{ turnId: "turn-other" }],
    });
  });

  it("refreshes bookmarks when the application summary publishes a new revision", async () => {
    const listTurnBookmarks = vi
      .fn()
      .mockResolvedValueOnce({ revision: 0, bookmarks: [] })
      .mockResolvedValueOnce({ revision: 1, bookmarks: [] });
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    store.observePublishedBookmarkRevision(1);

    await vi.waitFor(() => expect(listTurnBookmarks).toHaveBeenCalledTimes(2));
    expect(store.getSnapshot().bookmarkRevision).toBe(1);
  });
});

describe("ThreadClientStore bookmark preview reconciliation", () => {
  const pendingBookmark = {
    turnId: "turn-1",
    userPreview: "Question",
    assistantPreview: "Final",
    responseState: "responded" as const,
    createdAt: 10,
  };
  const preview = {
    userPreview: "Question",
    assistantPreview: "Final answer",
    responseState: "responded" as const,
  };
  const refresh = { turnId: "turn-1", preview };

  it.each([
    ["See [the docs](https://example.invalid/long-partial-url", "See the docs for details"],
    ["See ![the diagram](https://example.invalid/image", "See the diagram"],
    ["See [the do", "See the docs for details"],
  ])("repairs a finished Markdown preview without requiring raw prefix extension: %s", async (saved, completed) => {
    const bookmark = { ...pendingBookmark, assistantPreview: saved };
    const next = { ...preview, assistantPreview: completed };
    const listTurnBookmarks = vi.fn().mockResolvedValue({ revision: 2, bookmarks: [bookmark] });
    const setTurnBookmark = vi.fn().mockResolvedValue({ revision: 3, bookmark: { ...bookmark, ...next }, replayed: false });
    const store = new ThreadClientStore("thread-1", { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient, new FakeTransport());
    await store.loadBookmarks();
    await store.refreshTurnBookmarkPreview({ turnId: "turn-1", preview: next });
    await store.refreshTurnBookmarkPreview({ turnId: "turn-1", preview: next });
    expect(setTurnBookmark).toHaveBeenCalledExactlyOnceWith("thread-1", "turn-1", {
      bookmarked: true, expectedRevision: 2, mutationId: expect.any(String), ...next,
    });
  });

  it("does not replace an unfinished Markdown preview with an unrelated retained suffix", async () => {
    const bookmark = { ...pendingBookmark, assistantPreview: "See [the docs](https://example.invalid/partial" };
    const listTurnBookmarks = vi.fn().mockResolvedValue({ revision: 2, bookmarks: [bookmark] });
    const setTurnBookmark = vi.fn();
    const store = new ThreadClientStore("thread-1", { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient, new FakeTransport());
    await store.loadBookmarks();
    await store.refreshTurnBookmarkPreview({ turnId: "turn-1", preview });
    expect(setTurnBookmark).not.toHaveBeenCalled();
  });

  it.each([
    { assistantPreview: "Fin", responseState: "responded" as const },
    { assistantPreview: "Final", responseState: "responded" as const },
    { assistantPreview: "Unrelated retained response suffix", responseState: "responded" as const },
    { assistantPreview: null, responseState: "no_response" as const },
  ])("retains the saved preview when history cannot extend it: $assistantPreview", async (response) => {
    const listTurnBookmarks = vi.fn().mockResolvedValue({
      revision: 2,
      bookmarks: [pendingBookmark],
    });
    const setTurnBookmark = vi.fn();
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    await store.refreshTurnBookmarkPreview({
      turnId: "turn-1",
      preview: { userPreview: "Different retained prompt", ...response },
    });

    expect(setTurnBookmark).not.toHaveBeenCalled();
    expect(store.getSnapshot().bookmarks).toEqual([pendingBookmark]);
  });

  it("preserves the saved user preview while extending the assistant preview", async () => {
    const listTurnBookmarks = vi.fn().mockResolvedValue({
      revision: 2,
      bookmarks: [pendingBookmark],
    });
    const setTurnBookmark = vi.fn().mockResolvedValue({
      revision: 3,
      bookmark: { ...pendingBookmark, ...preview },
      replayed: false,
    });
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    await store.refreshTurnBookmarkPreview({
      turnId: "turn-1",
      preview: { ...preview, userPreview: "Different retained prompt" },
    });

    expect(setTurnBookmark).toHaveBeenCalledWith("thread-1", "turn-1", {
      bookmarked: true,
      expectedRevision: 2,
      mutationId: expect.any(String),
      ...preview,
    });
    expect(store.getSnapshot().bookmarks).toEqual([{ ...pendingBookmark, ...preview }]);
  });

  it.each([
    { assistantPreview: "Final", responseState: "responded" as const },
    { assistantPreview: "Unrelated retained response suffix", responseState: "responded" as const },
    { assistantPreview: null, responseState: "no_response" as const },
  ])("lets a reply-only bookmark adopt its durable prompt without changing the saved reply: $assistantPreview", async (response) => {
    const replyOnly = { ...pendingBookmark, userPreview: null };
    const adopted = { ...pendingBookmark, userPreview: "Durable prompt" };
    const listTurnBookmarks = vi.fn().mockResolvedValue({ revision: 2, bookmarks: [replyOnly] });
    const setTurnBookmark = vi.fn().mockResolvedValue({ revision: 3, bookmark: adopted, replayed: false });
    const store = new ThreadClientStore("thread-1", { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient, new FakeTransport());
    await store.loadBookmarks();
    await store.refreshTurnBookmarkPreview({ turnId: "turn-1", preview: { userPreview: "Durable prompt", ...response } });

    expect(setTurnBookmark).toHaveBeenCalledExactlyOnceWith("thread-1", "turn-1", {
      bookmarked: true,
      expectedRevision: 2,
      mutationId: expect.any(String),
      userPreview: "Durable prompt",
      assistantPreview: "Final",
      responseState: "responded",
    });
    expect(store.getSnapshot().bookmarks).toEqual([adopted]);
  });

  it("extends a reply-only bookmark's reply and keeps it reply-only while the turn has no prompt", async () => {
    const replyOnly = { ...pendingBookmark, userPreview: null };
    const listTurnBookmarks = vi.fn().mockResolvedValue({ revision: 2, bookmarks: [replyOnly] });
    const setTurnBookmark = vi.fn().mockResolvedValue({ revision: 3, bookmark: { ...replyOnly, assistantPreview: "Final answer" }, replayed: false });
    const store = new ThreadClientStore("thread-1", { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient, new FakeTransport());
    await store.loadBookmarks();
    await store.refreshTurnBookmarkPreview({ turnId: "turn-1", preview: { ...preview, userPreview: null, assistantPreview: "Final" } });
    expect(setTurnBookmark).not.toHaveBeenCalled();
    await store.refreshTurnBookmarkPreview({ turnId: "turn-1", preview: { ...preview, userPreview: null } });

    expect(setTurnBookmark).toHaveBeenCalledExactlyOnceWith("thread-1", "turn-1", {
      bookmarked: true,
      expectedRevision: 2,
      mutationId: expect.any(String),
      userPreview: null,
      assistantPreview: "Final answer",
      responseState: "responded",
    });
  });

  it("reconciles a loaded bookmark on revisit and persists its final preview only once", async () => {
    const listTurnBookmarks = vi.fn().mockResolvedValue({
      revision: 2,
      bookmarks: [pendingBookmark],
    });
    const setTurnBookmark = vi.fn().mockResolvedValue({
      revision: 3,
      bookmark: { ...pendingBookmark, ...preview },
      replayed: false,
    });
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    await Promise.all([
      store.refreshTurnBookmarkPreview(refresh),
      store.refreshTurnBookmarkPreview(refresh),
    ]);
    await store.refreshTurnBookmarkPreview(refresh);

    expect(setTurnBookmark).toHaveBeenCalledTimes(1);
    expect(setTurnBookmark).toHaveBeenCalledWith("thread-1", "turn-1", {
      bookmarked: true,
      expectedRevision: 2,
      mutationId: expect.any(String),
      ...preview,
    });
    expect(store.getSnapshot()).toMatchObject({
      bookmarkRevision: 3,
      bookmarks: [{ ...pendingBookmark, ...preview }],
      pendingBookmarkTurnIds: [],
    });
  });

  it("does not recreate a bookmark when a local removal precedes its queued refresh", async () => {
    const listTurnBookmarks = vi.fn().mockResolvedValue({
      revision: 2,
      bookmarks: [pendingBookmark],
    });
    const setTurnBookmark = vi.fn().mockResolvedValue({
      revision: 3,
      bookmark: null,
      replayed: false,
    });
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    const removal = store.setTurnBookmarked({ turnId: "turn-1", bookmarked: false });
    const reconciliation = store.refreshTurnBookmarkPreview(refresh);
    await Promise.all([removal, reconciliation]);

    expect(setTurnBookmark).toHaveBeenCalledTimes(1);
    expect(setTurnBookmark).toHaveBeenCalledWith("thread-1", "turn-1", {
      bookmarked: false,
      expectedRevision: 2,
      mutationId: expect.any(String),
    });
    expect(store.getSnapshot().bookmarks).toEqual([]);
  });

  it("reloads a remote removal on revision conflict without retrying as an add", async () => {
    const listTurnBookmarks = vi.fn()
      .mockResolvedValueOnce({ revision: 2, bookmarks: [pendingBookmark] })
      .mockResolvedValueOnce({ revision: 3, bookmarks: [] });
    const setTurnBookmark = vi.fn().mockRejectedValue(
      new ApiError(409, "bookmark_revision_conflict", "Bookmark removed elsewhere.", true),
    );
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    await expect(store.refreshTurnBookmarkPreview(refresh)).rejects.toMatchObject({
      code: "bookmark_revision_conflict",
    });
    await store.refreshTurnBookmarkPreview(refresh);

    expect(setTurnBookmark).toHaveBeenCalledTimes(1);
    expect(listTurnBookmarks).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot()).toMatchObject({
      bookmarkRevision: 3,
      bookmarkError: undefined,
      bookmarks: [],
    });
  });

  it("keeps a newer loaded removal when an older refresh response arrives", async () => {
    const listTurnBookmarks = vi.fn()
      .mockResolvedValueOnce({ revision: 2, bookmarks: [pendingBookmark] })
      .mockResolvedValueOnce({ revision: 4, bookmarks: [] });
    let finishRefresh!: (value: unknown) => void;
    const setTurnBookmark = vi.fn(() => new Promise((resolve) => {
      finishRefresh = resolve;
    }));
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    const reconciliation = store.refreshTurnBookmarkPreview(refresh);
    await vi.waitFor(() => expect(setTurnBookmark).toHaveBeenCalledTimes(1));
    await store.loadBookmarks();
    finishRefresh({
      revision: 3,
      bookmark: { ...pendingBookmark, ...preview },
      replayed: false,
    });
    await reconciliation;

    expect(store.getSnapshot()).toMatchObject({
      bookmarkRevision: 4,
      bookmarks: [],
      pendingBookmarkTurnIds: [],
    });
  });

  it("deduplicates failed background refreshes until an explicit reload permits retry", async () => {
    const listTurnBookmarks = vi.fn().mockResolvedValue({
      revision: 2,
      bookmarks: [pendingBookmark],
    });
    const setTurnBookmark = vi.fn()
      .mockRejectedValueOnce(new Error("Network unavailable"))
      .mockResolvedValueOnce({
        revision: 3,
        bookmark: { ...pendingBookmark, ...preview },
        replayed: false,
      });
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    await expect(store.refreshTurnBookmarkPreview(refresh)).rejects.toThrow("Network unavailable");
    await store.refreshTurnBookmarkPreview(refresh);
    await store.refreshTurnBookmarkPreview(refresh);
    expect(setTurnBookmark).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().bookmarks).toEqual([pendingBookmark]);
    expect(store.getSnapshot()).toMatchObject({ bookmarkError: undefined, bookmarkStatus: "ready", pendingBookmarkTurnIds: [] });

    await store.loadBookmarks();
    await store.refreshTurnBookmarkPreview(refresh);
    expect(setTurnBookmark).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot()).toMatchObject({
      bookmarkRevision: 3,
      bookmarkError: undefined,
      bookmarks: [{ ...pendingBookmark, ...preview }],
    });
  });

  it("keeps an in-flight background refresh and a failed conflict reload out of mutation UI", async () => {
    const listTurnBookmarks = vi.fn()
      .mockResolvedValueOnce({ revision: 2, bookmarks: [pendingBookmark] })
      .mockRejectedValueOnce(new Error("Network unavailable"));
    let rejectRefresh!: (error: Error) => void;
    const setTurnBookmark = vi.fn(() => new Promise((_resolve, reject) => { rejectRefresh = reject; }));
    const store = new ThreadClientStore("thread-1", { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient, new FakeTransport());
    await store.loadBookmarks();
    const published: unknown[] = [];
    const unsubscribe = store.subscribe(() => published.push(store.getSnapshot()));
    const operation = store.refreshTurnBookmarkPreview(refresh);
    await vi.waitFor(() => expect(setTurnBookmark).toHaveBeenCalledTimes(1));
    expect(store.getSnapshot()).toMatchObject({ pendingBookmarkTurnIds: [], bookmarkStatus: "ready", bookmarkError: undefined });
    rejectRefresh(new ApiError(409, "bookmark_revision_conflict", "Changed elsewhere.", true));
    await expect(operation).rejects.toMatchObject({ code: "bookmark_revision_conflict" });
    for (const state of published) {
      expect(state).toMatchObject({ pendingBookmarkTurnIds: [], bookmarkStatus: "ready", bookmarkError: undefined });
    }
    expect(store.getSnapshot().bookmarks).toEqual([pendingBookmark]);
    unsubscribe();
  });

  it("does not supersede a foreground bookmark reload with a background conflict check", async () => {
    let finishLoad!: (value: unknown) => void;
    const listTurnBookmarks = vi.fn()
      .mockResolvedValueOnce({ revision: 2, bookmarks: [pendingBookmark] })
      .mockImplementationOnce(() => new Promise((resolve) => { finishLoad = resolve; }));
    let rejectRefresh!: (error: Error) => void;
    const setTurnBookmark = vi.fn(() => new Promise((_resolve, reject) => { rejectRefresh = reject; }));
    const store = new ThreadClientStore("thread-1", { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient, new FakeTransport());
    await store.loadBookmarks();
    const refreshOperation = store.refreshTurnBookmarkPreview(refresh);
    await vi.waitFor(() => expect(setTurnBookmark).toHaveBeenCalledTimes(1));
    const foregroundLoad = store.loadBookmarks();
    rejectRefresh(new ApiError(409, "bookmark_revision_conflict", "Changed elsewhere.", true));
    await expect(refreshOperation).rejects.toMatchObject({ code: "bookmark_revision_conflict" });
    expect(listTurnBookmarks).toHaveBeenCalledTimes(2);
    finishLoad({ revision: 3, bookmarks: [] });
    await foregroundLoad;
    expect(store.getSnapshot()).toMatchObject({ bookmarkStatus: "ready", bookmarkRevision: 3, bookmarks: [], bookmarkError: undefined });
  });

  it("reconciles another queued bookmark against the revision from the first refresh", async () => {
    const otherBookmark = { ...pendingBookmark, turnId: "turn-2" };
    const listTurnBookmarks = vi.fn().mockResolvedValue({
      revision: 2,
      bookmarks: [pendingBookmark, otherBookmark],
    });
    const setTurnBookmark = vi.fn()
      .mockResolvedValueOnce({ revision: 3, bookmark: { ...pendingBookmark, ...preview }, replayed: false })
      .mockResolvedValueOnce({ revision: 4, bookmark: { ...otherBookmark, ...preview }, replayed: false });
    const store = new ThreadClientStore(
      "thread-1",
      { listTurnBookmarks, setTurnBookmark } as unknown as ApiClient,
      new FakeTransport(),
    );
    await store.loadBookmarks();
    const otherRefresh = { turnId: "turn-2", preview };
    await Promise.all([
      store.refreshTurnBookmarkPreview(refresh),
      store.refreshTurnBookmarkPreview(otherRefresh),
    ]);
    // A render after the first revision changes re-admits the skipped refresh.
    await store.refreshTurnBookmarkPreview(otherRefresh);

    expect(setTurnBookmark).toHaveBeenCalledTimes(2);
    expect(setTurnBookmark).toHaveBeenLastCalledWith("thread-1", "turn-2", {
      bookmarked: true,
      expectedRevision: 3,
      mutationId: expect.any(String),
      ...preview,
    });
    expect(store.getSnapshot().bookmarks).toEqual([
      { ...pendingBookmark, ...preview },
      { ...otherBookmark, ...preview },
    ]);
  });
});

describe("ThreadClientStore question inbox authority", () => {
  const request = {
    id: "question-1", threadId: "thread-1", sourceItemId: "stable-source", revision: 1 as const,
    createdAt: "2026-09-07T12:00:00Z", questions: [{ index: 0, title: "Which region?", options: ["east", "west"] }],
  };

  it("retains closure and consumed opening intent while pruning resolved question keys", async () => {
    const listQuestionRequests = vi.fn()
      .mockResolvedValueOnce({ revision: 1, requests: [request] })
      .mockResolvedValueOnce({ revision: 2, requests: [] });
    const store = new ThreadClientStore(
      "thread-1", { listQuestionRequests } as unknown as ApiClient, new FakeTransport(),
    );
    await store.loadQuestionRequests();
    store.requestQuestionInboxOpen();
    store.closeQuestionInbox();
    expect(store.getSnapshot()).toMatchObject({
      questionInboxClosedQuestionKeys: ["question-1:0"],
      questionInboxConsumedOpenRevision: 1,
    });
    store.requestQuestionInboxOpen();
    expect(store.getSnapshot().questionInboxConsumedOpenRevision).toBe(1);
    store.acknowledgeQuestionInboxOpen();
    expect(store.getSnapshot()).toMatchObject({
      questionInboxClosedQuestionKeys: [],
      questionInboxConsumedOpenRevision: 2,
    });
    store.closeQuestionInbox();
    await store.loadQuestionRequests();
    expect(store.getSnapshot().questionInboxClosedQuestionKeys).toEqual([]);
    store.dispose();
  });

  it("does not resurrect dismissed questions when an older list response arrives", async () => {
    let finishLoad!: (value: { revision: number; requests: typeof request[] }) => void;
    const listQuestionRequests = vi.fn(() => new Promise<{ revision: number; requests: typeof request[] }>((resolve) => { finishLoad = resolve; }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { listQuestionRequests } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport);
    transport.thread!.onEnvelope({ eventId: `${hubId}.1`, projectionGeneration: "projection-1", event: { type: "questions_changed", generation: "projection-1", revision: 2, requests: [] } });
    await vi.waitFor(() => expect(store.getSnapshot().questionRevision).toBe(2));
    finishLoad({ revision: 1, requests: [request] });
    await Promise.resolve();
    expect(store.getSnapshot().questionRequests).toEqual([]);
    expect(store.normalized.replayCursor).toBe(`${hubId}.1`);
    store.dispose();
  });

  it.each([true, false])(
    "surfaces reload failures only without a fresher live update (updated: %s)",
    async (updated) => {
      const listQuestionRequests = vi.fn(async () => ({
        revision: 1,
        requests: [] as (typeof request)[],
      }));
      const transport = new FakeTransport();
      const store = new ThreadClientStore(
        "thread-1",
        { listQuestionRequests } as unknown as ApiClient,
        transport,
      );
      await store.start();
      installSnapshot(transport);
      await vi.waitFor(() =>
        expect(store.getSnapshot().questionRevision).toBe(1),
      );
      let failLoad!: (error: Error) => void;
      listQuestionRequests.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failLoad = reject;
          }),
      );
      const load = store.loadQuestionRequests();
      if (updated) {
        transport.thread!.onEnvelope({
          eventId: `${hubId}.1`,
          projectionGeneration: "projection-1",
          event: {
            type: "questions_changed",
            generation: "projection-1",
            revision: 2,
            requests: [request],
          },
        });
        await vi.waitFor(() =>
          expect(store.getSnapshot().questionRevision).toBe(2),
        );
      }
      failLoad(new Error("Reload failed"));
      await load;
      expect(store.getSnapshot()).toMatchObject({
        questionStatus: updated ? "ready" : "error",
        questionError: updated ? undefined : "Reload failed",
        questionRequests: updated ? [request] : [],
      });
      store.dispose();
    },
  );

  it("uses the question API without changing the durable composer and prevents duplicate clicks", async () => {
    let finishReply!: (value: RespondToQuestionResult) => void;
    const respondToQuestion = vi.fn(() => new Promise<RespondToQuestionResult>((resolve) => { finishReply = resolve; }));
    const listQuestionRequests = vi.fn(async () => ({ revision: 1, requests: [request] }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { listQuestionRequests, respondToQuestion } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport);
    await vi.waitFor(() => expect(store.getSnapshot().questionStatus).toBe("ready"));
    const draft = store.getSnapshot().snapshot!.draft;
    store.setQuestionDraft(request.id, ["west"]);
    const first = store.respondToQuestion(request, [{questionIndex: 0, answer: "west"}]);
    await store.respondToQuestion(request, [{questionIndex: 0, answer: "west"}]);
    expect(respondToQuestion).toHaveBeenCalledExactlyOnceWith("thread-1", request.id, { revision: 1, answers: [{questionIndex: 0, answer: "west"}] });
    expect(store.getSnapshot().pendingQuestionIds).toEqual([request.id]);
    expect(store.getSnapshot().pendingQuestionReplies).toMatchObject([{requestId:request.id, answers:[{answer:"west"}]}]);
    finishReply({ revision: 2, requests: [], deliveryState: "cancelled", deliveryOperationId: "reply-operation", queuedInput: null }); await first;
    expect(store.getSnapshot().pendingQuestionReplies).toEqual([]);
    expect(store.getSnapshot().snapshot!.draft).toEqual(draft);
    expect(store.getSnapshot().questionDrafts).toEqual({});
    expect(store.getSnapshot().pendingQuestionIds).toEqual([]);
    store.dispose();
  });

  it.each(["receipt-first", "event-first"])("hands answer feedback to exact queue authority (%s)", async (order) => {
    let finish!: (result: RespondToQuestionResult) => void;
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {
      listQuestionRequests: async () => ({revision:1, requests:[request]}),
      respondToQuestion: () => new Promise<RespondToQuestionResult>((resolve) => { finish = resolve; }),
    } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport);
    await vi.waitFor(() => expect(store.getSnapshot().questionStatus).toBe("ready"));
    const pending = store.respondToQuestion(request, [{questionIndex:0, answer:"west"}]);
    expect(store.getSnapshot().pendingQuestionReplies).toHaveLength(1);
    const queuedInput: QueuedInputSummary = {
      id:"queue-answer", deliveryOperationId:"operation-answer", resolvedDeliveryMode:"steer",
      requestedDeliveryMode:"steer", sequence:1, state:"pending", origin:"user", isHead:true,
      preview:{text:"User responded to a question:"}, attachmentCount:0, taskCount:0, createdAt:request.createdAt,
      inputOrigin:{kind:"question_response", requestId:request.id, sourceItemId:request.sourceItemId,
        answers:[{questionIndex:0, question:request.questions[0]!.title, answer:"west"}]},
    };
    const publish = async () => {
      transport.thread!.onEnvelope({eventId:`${hubId}.1`, projectionGeneration:"projection-1", event:{type:"queue_changed", generation:"projection-1", threadRevision:8, items:[queuedInput]}});
      await vi.waitFor(() => expect(store.getSnapshot().snapshot!.queue).toHaveLength(1));
    };
    if (order === "event-first") await publish();
    finish({revision:2, requests:[], deliveryState:"pending", deliveryOperationId:queuedInput.deliveryOperationId, queuedInput});
    await pending;
    if (order === "receipt-first") {
      expect(store.getSnapshot().pendingQuestionReplies[0]?.queuedInput).toEqual(queuedInput);
      await publish();
    }
    expect(store.getSnapshot().pendingQuestionReplies).toEqual([]);
    expect(store.getSnapshot().snapshot!.queue).toEqual([queuedInput]);
    store.dispose();
  });

  it("keeps an accepted reply visible until its exact user message materializes", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {
      listQuestionRequests: async () => ({revision:1, requests:[request]}),
      respondToQuestion: async () => ({revision:2, requests:[], deliveryState:"accepted", deliveryOperationId:"accepted-answer", queuedInput:null}),
    } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport);
    await vi.waitFor(() => expect(store.getSnapshot().questionStatus).toBe("ready"));
    await store.respondToQuestion(request, [{questionIndex:0, answer:"west"}]);
    expect(store.getSnapshot().pendingQuestionReplies).toMatchObject([{deliveryOperationId:"accepted-answer"}]);
    emitMaterializedSteer(transport, "unrelated-answer", 1);
    await vi.waitFor(() => expect(store.getSnapshot().snapshot!.itemsById["user-1"]).toBeDefined());
    expect(store.getSnapshot().pendingQuestionReplies).toHaveLength(1);
    emitMaterializedSteer(transport, "accepted-answer", 2);
    await vi.waitFor(() => expect(store.getSnapshot().pendingQuestionReplies).toEqual([]));
    store.dispose();
  });

  it("removes Sending feedback on failed answer while retaining the question and custom draft", async () => {
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {
      listQuestionRequests: async () => ({revision:1, requests:[request]}),
      respondToQuestion: async () => { throw new Error("Not admitted"); },
    } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport);
    await vi.waitFor(() => expect(store.getSnapshot().questionStatus).toBe("ready"));
    store.setQuestionDraft(request.id, ["custom west"]);
    await expect(store.respondToQuestion(request, [{questionIndex:0, answer:"custom west"}])).rejects.toThrow("Not admitted");
    expect(store.getSnapshot().pendingQuestionReplies).toEqual([]);
    expect(store.getSnapshot().questionRequests).toEqual([request]);
    expect(store.getSnapshot().questionDrafts[request.id]).toEqual(["custom west"]);
    store.dispose();
  });

  it("preserves sibling draft indices after a partial response and ignores stale events", async () => {
    const batch = {...request, questions: [...request.questions, {index:1, title:"Anything else?", options:null}]};
    const listQuestionRequests = vi.fn(async () => ({revision:1, requests:[batch]}));
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {listQuestionRequests} as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport);
    await vi.waitFor(() => expect(store.getSnapshot().questionStatus).toBe("ready"));
    store.setQuestionDraft(batch.id, ["east", "Keep sibling"]);
    const remaining = {...batch, revision:2, questions:[batch.questions[1]!]};
    transport.thread!.onEnvelope({eventId:`${hubId}.1`, projectionGeneration:"projection-1", event:{type:"questions_changed", generation:"projection-1", revision:2, requests:[remaining]}});
    await vi.waitFor(() => expect(store.getSnapshot().questionRequests).toEqual([remaining]));
    expect(store.getSnapshot().questionDrafts[batch.id]).toEqual(["", "Keep sibling"]);
    transport.thread!.onEnvelope({eventId:`${hubId}.2`, projectionGeneration:"projection-1", event:{type:"questions_changed", generation:"projection-1", revision:1, requests:[batch]}});
    await Promise.resolve();
    expect(store.getSnapshot().questionRequests).toEqual([remaining]);
    expect(store.getSnapshot().questionDrafts[batch.id]).toEqual(["", "Keep sibling"]);
    store.dispose();
  });

  it("retains pending question drafts after failed dismissal and reconciles remote resolution", async () => {
    const listQuestionRequests = vi.fn(async () => ({ revision: 1, requests: [request] }));
    const dismissQuestion = vi.fn(async () => { throw new Error("Temporary failure"); });
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", { listQuestionRequests, dismissQuestion } as unknown as ApiClient, transport);
    await store.start(); installSnapshot(transport);
    await vi.waitFor(() => expect(store.getSnapshot().questionStatus).toBe("ready"));
    store.setQuestionDraft(request.id, ["east"]);
    await expect(store.dismissQuestion(request)).rejects.toThrow("Temporary failure");
    expect(store.getSnapshot().questionRequests).toEqual([request]);
    expect(store.getSnapshot().questionDrafts[request.id]).toEqual(["east"]);
    transport.thread!.onEnvelope({ eventId: `${hubId}.1`, projectionGeneration: "projection-1", event: { type: "questions_changed", generation: "projection-1", revision: 2, requests: [] } });
    await vi.waitFor(() => expect(store.getSnapshot().questionRequests).toEqual([]));
    expect(store.getSnapshot().questionDrafts).toEqual({});
    store.dispose();
  });
});

describe("ThreadClientStore projected question resolution", () => {
  function questionSnapshot(sourceIds: string[]): NormalizedThreadSnapshot {
    const current = snapshot();
    current.itemsById = Object.fromEntries(sourceIds.map((sourceItemId) => [sourceItemId, {
      id: sourceItemId, turnId: "turn-1", kind: "assistant_message" as const,
      status: "completed" as const, revision: 0, markdown: { text: "" },
      nonblockingQuestions: { sourceItemId, questions: [{ title: "Which finish?", options: null }] },
    }]));
    current.turnsById["turn-1"]!.orderedItemIds = sourceIds;
    return current;
  }

  function hydrate(store: ThreadClientStore, sourceIds: string[], sequence = 0): void {
    store.normalized.apply({
      eventId: `${hubId}.${sequence}`, projectionGeneration: "projection-1",
      event: { type: "snapshot", generation: "projection-1", snapshot: questionSnapshot(sourceIds) },
    });
  }

  it("hydrates durable answers and dismissals without inferring unknown history", async () => {
    const listQuestionStatuses = vi.fn(async () => ({ revision: 4, statuses: [
      { sourceItemId: "answered", questions: [{ index: 0, status: "answered" }] },
      { sourceItemId: "dismissed", questions: [{ index: 0, status: "dismissed" }] },
    ] }));
    const store = new ThreadClientStore("thread-1", { listQuestionStatuses } as unknown as ApiClient, new FakeTransport());
    hydrate(store, ["answered", "dismissed", "unknown"]);
    await vi.waitFor(() => expect(store.getSnapshot().questionStatuses.answered?.questions[0]?.status).toBe("answered"));
    expect(store.getSnapshot().questionStatuses.dismissed?.questions[0]?.status).toBe("dismissed");
    expect(store.getSnapshot().questionStatuses.unknown).toBeUndefined();
    store.requestQuestionInboxOpen();
    store.closeQuestionInbox();
    await Promise.resolve();
    expect(listQuestionStatuses).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it("rejects an older pending read after a resolution revision arrives", async () => {
    let finishOld!: (value: unknown) => void;
    const listQuestionStatuses = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce({ revision: 2, statuses: [{ sourceItemId: "q", questions: [{ index: 0, status: "answered" }] }] });
    const store = new ThreadClientStore("thread-1", {
      listQuestionStatuses, listQuestionRequests: async () => ({ revision: 2, requests: [] }),
    } as unknown as ApiClient, new FakeTransport());
    hydrate(store, ["q"]);
    await vi.waitFor(() => expect(listQuestionStatuses).toHaveBeenCalledTimes(1));
    await store.loadQuestionRequests();
    await vi.waitFor(() => expect(store.getSnapshot().questionStatuses.q?.questions[0]?.status).toBe("answered"));
    finishOld({ revision: 1, statuses: [{ sourceItemId: "q", questions: [{ index: 0, status: "pending" }] }] });
    await Promise.resolve();
    expect(store.getSnapshot().questionStatuses.q?.questions[0]?.status).toBe("answered");
    store.dispose();
  });

  it("retains resolved evidence across failed refreshes and prunes only evicted sources", async () => {
    const listQuestionStatuses = vi.fn()
      .mockResolvedValueOnce({ revision: 1, statuses: [
        { sourceItemId: "answered", questions: [{ index: 0, status: "answered" }] },
        { sourceItemId: "dismissed", questions: [{ index: 0, status: "dismissed" }] },
      ] })
      .mockRejectedValue(new Error("offline"));
    const store = new ThreadClientStore("thread-1", {
      listQuestionStatuses, listQuestionRequests: async () => ({ revision: 2, requests: [] }),
    } as unknown as ApiClient, new FakeTransport());
    hydrate(store, ["answered", "dismissed"]);
    await vi.waitFor(() => expect(Object.keys(store.getSnapshot().questionStatuses)).toHaveLength(2));
    await store.loadQuestionRequests();
    expect(store.getSnapshot().questionStatuses.answered?.questions[0]?.status).toBe("answered");
    await vi.waitFor(() => expect(listQuestionStatuses).toHaveBeenCalledTimes(2));
    expect(store.getSnapshot().questionStatuses.dismissed?.questions[0]?.status).toBe("dismissed");
    hydrate(store, ["answered", "unknown"], 1);
    expect(Object.keys(store.getSnapshot().questionStatuses)).toEqual(["answered"]);
    await vi.waitFor(() => expect(listQuestionStatuses).toHaveBeenCalledTimes(3));
    expect(store.getSnapshot().questionStatuses.answered?.questions[0]?.status).toBe("answered");
    expect(store.getSnapshot().questionStatuses.unknown).toBeUndefined();
    store.dispose();
  });

  it("does not refetch when inbox hydration catches up to accepted status evidence", async () => {
    const listQuestionStatuses = vi.fn(async () => ({ revision: 4, statuses: [
      { sourceItemId: "q", questions: [{ index: 0, status: "answered" }] },
    ] }));
    const store = new ThreadClientStore("thread-1", {
      listQuestionStatuses, listQuestionRequests: async () => ({ revision: 4, requests: [] }),
    } as unknown as ApiClient, new FakeTransport());
    hydrate(store, ["q"]);
    await vi.waitFor(() => expect(store.getSnapshot().questionStatuses.q?.questions[0]?.status).toBe("answered"));
    await store.loadQuestionRequests();
    expect(listQuestionStatuses).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().questionStatuses.q?.questions[0]?.status).toBe("answered");
    hydrate(store, [], 1);
    expect(store.getSnapshot().questionStatuses).toEqual({});
    hydrate(store, ["q"], 2);
    await vi.waitFor(() => expect(listQuestionStatuses).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.getSnapshot().questionStatuses.q?.questions[0]?.status).toBe("answered"));
    store.dispose();
  });

  it("revalidates on a new snapshot even when the inbox revision is unchanged", async () => {
    const listQuestionStatuses = vi.fn()
      .mockResolvedValueOnce({ revision: 1, statuses: [
        { sourceItemId: "q", questions: [{ index: 0, status: "answered" }] },
      ] })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ revision: 1, statuses: [
        { sourceItemId: "q", questions: [{ index: 0, status: "answered" }] },
      ] });
    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", {
      listQuestionStatuses, listQuestionRequests: async () => ({ revision: 1, requests: [] }),
    } as unknown as ApiClient, transport);
    await store.start();
    installSnapshot(transport, questionSnapshot(["q"]));
    await vi.waitFor(() => expect(store.getSnapshot().questionStatuses.q?.questions[0]?.status).toBe("answered"));
    for (const sequence of [1, 2]) {
      transport.thread!.onEnvelope({
        eventId: `${hubId}.${sequence}`, projectionGeneration: "projection-1",
        event: { type: "snapshot", generation: "projection-1", snapshot: questionSnapshot(["q"]) },
      });
      await vi.waitFor(() => expect(listQuestionStatuses).toHaveBeenCalledTimes(sequence + 1));
      expect(store.getSnapshot().questionStatuses.q?.questions[0]?.status).toBe("answered");
    }
    store.dispose();
  });

  it("batches projected history and evicts sources when the projection is replaced", async () => {
    const listQuestionStatuses = vi.fn(async (_threadId: string, sourceItemIds: string[]) => ({
      revision: 1, statuses: sourceItemIds.map((sourceItemId) => ({ sourceItemId, questions: [{ index: 0, status: "dismissed" }] })),
    }));
    const store = new ThreadClientStore("thread-1", { listQuestionStatuses } as unknown as ApiClient, new FakeTransport());
    hydrate(store, Array.from({ length: 101 }, (_, index) => `question-${index}`));
    await vi.waitFor(() => expect(Object.keys(store.getSnapshot().questionStatuses)).toHaveLength(101));
    expect(listQuestionStatuses.mock.calls.map((call) => call[1].length)).toEqual([100, 1]);
    hydrate(store, ["new-page"], 1);
    expect(store.getSnapshot().questionStatuses).toEqual({});
    await vi.waitFor(() => expect(Object.keys(store.getSnapshot().questionStatuses)).toEqual(["new-page"]));
    store.dispose();
  });

  it("leaves failed lookup neutral and retries when the question revision changes", async () => {
    const listQuestionStatuses = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ revision: 2, statuses: [{ sourceItemId: "q", questions: [{ index: 0, status: "pending" }] }] });
    const store = new ThreadClientStore("thread-1", {
      listQuestionStatuses, listQuestionRequests: async () => ({ revision: 2, requests: [] }),
    } as unknown as ApiClient, new FakeTransport());
    hydrate(store, ["q"]);
    await vi.waitFor(() => expect(listQuestionStatuses).toHaveBeenCalledTimes(1));
    expect(store.getSnapshot().questionStatuses).toEqual({});
    await store.loadQuestionRequests();
    await vi.waitFor(() => expect(store.getSnapshot().questionStatuses.q?.questions[0]?.status).toBe("pending"));
    store.dispose();
  });

  it("looks up question facets added by an older history page", async () => {
    const listQuestionStatuses = vi.fn(async (_threadId: string, sourceItemIds: string[]) => ({
      revision: 1, statuses: sourceItemIds.map((sourceItemId) => ({ sourceItemId, questions: [{ index: 0, status: "answered" }] })),
    }));
    const store = new ThreadClientStore("thread-1", { listQuestionStatuses } as unknown as ApiClient, new FakeTransport());
    hydrate(store, []);
    const older = questionSnapshot(["older-question"]);
    const item = { ...older.itemsById["older-question"]!, turnId: "older-turn" };
    expect(store.normalized.apply({
      eventId: `${hubId}.1`, projectionGeneration: "projection-1",
      event: {
        type: "history_prepend", generation: "projection-1", page: {
          orderedTurnIds: ["older-turn"],
          turnsById: { "older-turn": { id: "older-turn", revision: 0, status: "completed", orderedItemIds: [item.id] } },
          itemsById: { [item.id]: item },
          forkSource: older.forkSource,
          summariesByTurnId: {},
          forksByTurnId: {
            "older-turn": { ...older.forksByTurnId["turn-1"]!, sourceTurnId: "older-turn" },
          },
        },
      },
    })).toEqual({ kind: "applied" });
    await vi.waitFor(() => expect(store.getSnapshot().questionStatuses["older-question"]?.questions[0]?.status).toBe("answered"));
    expect(listQuestionStatuses).toHaveBeenCalledExactlyOnceWith(
      "thread-1",
      ["older-question"],
      { signal: expect.any(AbortSignal) },
    );
    store.dispose();
  });

  it("restarts canceled bookmark, question, and question-status reads after pause and caught-up replay while ignoring late stale results", async () => {
    const bookmarkDeferreds: Array<{
      signal?: AbortSignal;
      resolve: (value: { revision: number; bookmarks: [] }) => void;
    }> = [];
    const questionDeferreds: Array<{
      signal?: AbortSignal;
      resolve: (value: { revision: number; requests: [] }) => void;
    }> = [];
    const statusDeferreds: Array<{
      signal?: AbortSignal;
      resolve: (value: {
        revision: number;
        statuses: Array<{ sourceItemId: string; questions: Array<{ index: number; status: "answered" | "pending" }> }>;
      }) => void;
    }> = [];

    const api = {
      listTurnBookmarks: vi.fn((_threadId: string, options?: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          bookmarkDeferreds.push({ signal: options?.signal, resolve: resolve as never });
        })),
      listQuestionRequests: vi.fn((_threadId: string, options?: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          questionDeferreds.push({ signal: options?.signal, resolve: resolve as never });
        })),
      listQuestionStatuses: vi.fn((_threadId: string, _ids: string[], options?: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          statusDeferreds.push({ signal: options?.signal, resolve: resolve as never });
        })),
    } as unknown as ApiClient;

    const transport = new FakeTransport();
    const store = new ThreadClientStore("thread-1", api, transport);
    void store.start();
    const initial = questionSnapshot(["q-1"]);
    const firstStream = transport.threads.at(-1)!;
    firstStream.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: { type: "snapshot", generation: "projection-1", snapshot: initial },
    });
    firstStream.onLive?.();
    firstStream.onConnection("connected");

    await vi.waitFor(() => {
      expect(bookmarkDeferreds).toHaveLength(1);
      expect(questionDeferreds).toHaveLength(1);
      expect(statusDeferreds).toHaveLength(1);
    });

    // Switch away (A -> B): pause aborts all three in-flight reads.
    store.pause("inactive");
    expect(bookmarkDeferreds[0]!.signal?.aborted).toBe(true);
    expect(questionDeferreds[0]!.signal?.aborted).toBe(true);
    expect(statusDeferreds[0]!.signal?.aborted).toBe(true);

    // Even if canceled fetches resolve late (e.g. a transport ignoring AbortSignal),
    // their stale values must be rejected while paused.
    bookmarkDeferreds[0]!.resolve({ revision: 1, bookmarks: [] });
    questionDeferreds[0]!.resolve({ revision: 1, requests: [] });
    statusDeferreds[0]!.resolve({
      revision: 1,
      statuses: [{ sourceItemId: "q-1", questions: [{ index: 0, status: "pending" }] }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot().bookmarkStatus).toBe("loading");
    expect(store.getSnapshot().questionStatus).toBe("loading");
    expect(store.getSnapshot().questionStatuses).toEqual({});

    // Return (B -> A) through a caught-up replay with no new events.
    void store.start();
    const secondStream = transport.threads.at(-1)!;
    secondStream.onLive?.();
    secondStream.onConnection("connected");

    await vi.waitFor(() => {
      expect(bookmarkDeferreds).toHaveLength(2);
      expect(questionDeferreds).toHaveLength(2);
      expect(statusDeferreds).toHaveLength(2);
    });
    bookmarkDeferreds[1]!.resolve({ revision: 2, bookmarks: [] });
    statusDeferreds[1]!.resolve({
      revision: 2,
      statuses: [{ sourceItemId: "q-1", questions: [{ index: 0, status: "answered" }] }],
    });
    await vi.waitFor(() => {
      expect(store.getSnapshot().questionStatuses["q-1"]?.questions[0]?.status).toBe("answered");
    });
    questionDeferreds[1]!.resolve({ revision: 2, requests: [] });

    await vi.waitFor(() => {
      expect(store.getSnapshot().bookmarkStatus).toBe("ready");
      expect(store.getSnapshot().questionStatus).toBe("ready");
      expect(store.getSnapshot().questionStatuses["q-1"]?.questions[0]?.status).toBe("answered");
    });
    store.dispose();
  });

  it("fetches question statuses when a question item_upsert and questions_changed arrive in the same flush batch", async () => {
    const listQuestionStatuses = vi.fn(async (_threadId: string, sourceItemIds: string[]) => ({
      revision: 3,
      statuses: sourceItemIds.map((sourceItemId) => ({
        sourceItemId,
        questions: [{ index: 0, status: "pending" as const }],
      })),
    }));
    const listQuestionRequests = vi.fn(async () => ({ revision: 0, requests: [] }));
    const listTurnBookmarks = vi.fn(async () => ({ revision: 0, bookmarks: [] }));
    const transport = new FakeTransport();
    const store = new ThreadClientStore(
      "thread-1",
      { listQuestionStatuses, listQuestionRequests, listTurnBookmarks } as unknown as ApiClient,
      transport,
    );
    void store.start();
    const stream = transport.threads.at(-1)!;
    const base = questionSnapshot([]);
    stream.onEnvelope({
      eventId: `${hubId}.1`,
      projectionGeneration: "projection-1",
      event: { type: "snapshot", generation: "projection-1", snapshot: base },
    });
    stream.onLive?.();
    stream.onConnection("connected");
    await vi.waitFor(() => expect(listQuestionRequests).toHaveBeenCalledTimes(1));

    // Queue item_upsert (carrying nonblockingQuestions) + questions_changed in one batch.
    const withQuestion = questionSnapshot(["q-batched"]);
    const questionItem = withQuestion.itemsById["q-batched"]!;
    stream.onEnvelope({
      eventId: `${hubId}.2`,
      projectionGeneration: "projection-1",
      event: { type: "item_upsert", generation: "projection-1", item: questionItem },
    });
    stream.onEnvelope({
      eventId: `${hubId}.3`,
      projectionGeneration: "projection-1",
      event: {
        type: "questions_changed",
        generation: "projection-1",
        revision: 3,
        requests: [],
      },
    });
    // Trigger synchronous batch flush via live boundary.
    stream.onLive?.();

    await vi.waitFor(() => {
      expect(listQuestionStatuses).toHaveBeenCalledWith(
        "thread-1",
        ["q-batched"],
        { signal: expect.any(AbortSignal) },
      );
      expect(store.getSnapshot().questionStatuses["q-batched"]?.questions[0]?.status).toBe("pending");
    });
    store.dispose();
  });
});
