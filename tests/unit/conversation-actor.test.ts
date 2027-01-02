import { randomUUID } from "node:crypto";
import { ClientControlService } from "../../src/server/domain/client-control-service.js";
import { TurnVoiceCompletion } from "../../src/server/domain/turn-voice-completion.js";
import type { VoiceNotificationPublication } from "../../src/server/domain/notification-service.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type BackendCapabilityDocument,
  type BackendConversationEvent,
  type BackendConversationSnapshot,
  type SequencedBackendEvent,
} from "../../src/shared/protocol/backend.js";
import {
  BackendError,
  type BackendHistoryPage,
  type ConversationBackendDriver,
  type ConversationBinding,
  type ConversationHandle,
  type ConversationHistoryReader,
  type EstablishedBackendProjection,
  type SteerTurnInput,
  type SteerTurnResult,
  type SubmitTurnInput,
} from "../../src/server/backends/contracts.js";
import {
  ConversationActorManager,
  ConversationActorRetirementUnprovenError,
  ConversationRuntimeReclamationRaceError,
  type AcquireConversationActorInput,
  type AcquireConversationActorOptions,
} from "../../src/server/conversations/conversation-actor-manager.js";
import type { ComposerAttachmentDeliveryService } from "../../src/server/composer-attachments/composer-attachment-delivery-service.js";
import type {
  AuthoritativeCompletionObserver,
  SubmissionCorrelationObserver,
  LiveProgressObserver,
  ModelFeedbackObserver,
} from "../../src/server/conversations/conversation-actor-manager.js";
import type { EarlyReplySource } from "../../src/server/conversations/early-reply-observation.js";
import type { ConversationActor, ConversationActorEvent } from "../../src/server/conversations/conversation-actor.js";
import { applicationTurnIdForBackendTurn, ConversationProjector } from "../../src/server/conversations/conversation-projector.js";
import { InventoryService } from "../../src/server/domain/inventory-service.js";
import { BlockingRequestInventory, pendingBlockingRequests } from "../../src/server/conversations/blocking-request-inventory.js";
import { InteractionBroker } from "../../src/server/conversations/interaction-broker.js";
import type { ConversationEventBridge } from "../../src/server/events/conversation-event-bridge.js";
import {
  ScopedThreadEventHubRegistry,
  ThreadRuntimeNotIdleError,
  ThreadRuntimeMaintenanceStaleError,
  ThreadRuntimeRetirementUnprovenError,
  ThreadRuntimeRestoreFailedError,
  ThreadRuntimeCoordinator,
} from "../../src/server/events/thread-runtime-coordinator.js";
import type {
  ExecutionEnvironmentLease,
  ExecutionEnvironmentProvider,
  ValidatedWorkspace,
} from "../../src/server/execution/contracts.js";
import { DeferredProductionOperations } from "../../src/server/production-application.js";
import type { DeliveryInputSnapshotRepository } from "../../src/server/db/repositories/delivery-input-snapshot-repository.js";
import { ActorBackedThreadApplicationConversationReader } from "../../src/server/conversations/thread-application-service.js";
import type { PagePublication } from "../../src/server/conversations/application-publication-projection.js";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";
import { MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES } from "../../src/shared/protocol/payload.js";

const scope = {
  tenantId: "tenant-1",
  principalId: "principal-1",
};

const workspace: ValidatedWorkspace = {
  canonicalPath: "/workspace",
  authorityRevision: 3,
  summary: {
    id: "ba11a564-8ef6-4d99-8bc1-680a05a87f00",
    environmentId: "a3bc9398-a451-4305-a543-5e230254242d",
    displayName: "workspace",
    displayPath: "/workspace",
    availability: "available",
    trustState: "trusted",
    revision: 0,
  },
};

const binding: ConversationBinding = {
  tenantId: scope.tenantId,
  ownerPrincipalId: scope.principalId,
  applicationThreadId: "78cbf267-a526-43b0-8262-8ec2c23dce4c",
  backendInstanceId: "local-pi",
  connectionProfileId: "connection-1",
  executionEnvironmentId: workspace.summary.environmentId,
  backendConversationId: "native-1",
  createdAt: "2026-07-30T12:00:00.000Z",
};
const projectedTurnId = applicationTurnIdForBackendTurn({
  backendInstanceId: binding.backendInstanceId,
  sourceApplicationThreadId: binding.applicationThreadId,
  backendTurnId: "turn-1",
});

function snapshot(
  runState: BackendConversationSnapshot["runState"] = "idle",
  text = "hello",
): BackendConversationSnapshot {
  return {
    orderedBackendTurnIds: ["turn-1"],
    turnsById: {
      "turn-1": {
        backendTurnId: "turn-1",
        status: runState === "idle" ? "completed" : "in_progress",
        ...(runState === "idle" ? { endedBy: "agent_settled" as const } : {}),
        orderedBackendItemIds: ["item-1"],
      },
    },
    itemsById: {
      "item-1": {
        backendItemId: "item-1",
        backendTurnId: "turn-1",
        semanticKind: "assistant_message",
        status: runState === "idle" ? "completed" : "streaming",
        sourceOrder: 0,
        markdown: { text },
      },
    },
    runState,
    ...(runState === "idle" ? {} : { activeBackendTurnId: "turn-1" }),
  };
}

function selectedBranchingCapabilities(
  boundaries: (
    "latest_completed" | "latest_provider_snapshot" | "selected_completed_turn"
  )[] = ["selected_completed_turn"],
  sourceMustBeIdle = true,
): BackendCapabilityDocument {
  return {
    revision: "branching-selected",
    actions: [],
    deliveryModes: ["submit"],
    steerTarget: null,
    composerAttachments: { fileStaging: false, nativeImage: false },
    nonblockingQuestions: false,
    providerOutputArtifacts: { nativeImage: false },
    supportsHistory: true,
    branching: {
      availability: "available",
      boundaries,
      method: "provider_native",
      sourceMustBeIdle,
      settingsInheritance: "application_applied",
      fidelity: {
        instructions: false,
        messages: true,
        toolCalls: true,
        toolResults: true,
        compaction: true,
        attachments: true,
        settings: true,
        limitations: [],
      },
      childIdentity: "application_reserved",
      creationRecovery: "idempotent",
    },
    interactionKinds: [],
    usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
    effectiveSettings: { toolAccess: "read_only" },
  };
}

class FakeHandle {
  projectionReconnectLifetime?: AbortSignal;
  supportsProviderStartedReplies?: true;
  automaticEviction: ConversationHandle["automaticEviction"] = "requires_quiescence";
  readonly binding = binding;
  retirementBlocked = false;
  archiveRetirementSafe = false;
  providerServiceReplacementSafe: boolean | undefined = undefined;
  readonly close = vi.fn(async () => undefined);
  readonly submit = vi.fn(async (_input: SubmitTurnInput) => ({
    accepted: true as const,
    reconciliationToken: "receipt",
  }));
  readonly steer = vi.fn(async (input: SteerTurnInput): Promise<SteerTurnResult> => ({
    status: "accepted" as const,
    reconciliationToken: input.reconciliationToken,
    completionCorrelation: input.applicationOperationId,
    backendTurnId: input.target.kind === "turn" ? input.target.turnId : "conversation-turn",
  }));
  readonly interrupt = vi.fn(async () => undefined);
  readonly isNativeRecoveryTurn = vi.fn<NonNullable<ConversationHandle["isNativeRecoveryTurn"]>>(() => false);
  readonly reconcileInterrupt = vi.fn(async () => ({
    outcome: "not_applied" as const,
  }));
  readonly perform = vi.fn(async () => ({ accepted: true as const }));
  readonly reconcileAction = vi.fn(async () => ({
    outcome: "not_applied" as const,
  }));
  readonly respond = vi.fn(async () => undefined);
  readonly history = vi.fn(
    async (
      _input: Parameters<ConversationHandle["history"]>[0],
    ): Promise<BackendHistoryPage> => ({
      orderedBackendTurnIds: [],
      turnsById: {},
      itemsById: {},
    }),
  );
  readonly locateTurn = vi.fn(
    async (
      _input: Parameters<ConversationHandle["locateTurn"]>[0],
    ): Promise<Awaited<ReturnType<ConversationHandle["locateTurn"]>>> => ({
      status: "not_found",
    }),
  );
  readonly backendCapabilities = vi.fn(
    async (): Promise<BackendCapabilityDocument> => ({
      revision: "1",
      actions: [],
      deliveryModes: ["submit", "steer"],
      steerTarget: "turn",
      composerAttachments: { fileStaging: false, nativeImage: false },
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: false },
      supportsHistory: true,
      branching: {
        availability: "unavailable",
        reason: { text: "Branching is unavailable in this fixture." },
      },
      interactionKinds: [],
      usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
      effectiveSettings: {},
    }),
  );
  readonly usage = vi.fn(async () => ({}));
  readonly rawListeners = new Set<(event: BackendConversationEvent) => void>();
  readonly subscribe = vi.fn(
    (listener: (event: BackendConversationEvent) => void) => {
      this.rawListeners.add(listener);
      return () => this.rawListeners.delete(listener);
    },
  );
  readonly establishmentSnapshots: BackendConversationSnapshot[] = [snapshot()];
  readonly establishmentRecoveredCompletionTurnIds: Array<readonly string[] | undefined> = [];
  readonly establishmentHistories: EstablishedBackendProjection["history"][] = [
    { operational: true },
  ];
  readonly establishmentListeners: Array<
    (event: SequencedBackendEvent) => void
  > = [];
  readonly closeOrder: string[];
  establishCount = 0;
  throwOnUnsubscribe = false;

  constructor(closeOrder: string[]) {
    this.closeOrder = closeOrder;
    this.close.mockImplementation(async () => {
      this.rawListeners.clear();
      this.establishmentListeners.length = 0;
      this.closeOrder.push("handle-close");
    });
  }

  async establishProjection(_input: {
    readonly signal: AbortSignal;
  }): Promise<EstablishedBackendProjection> {
    if (this.establishmentListeners.some(Boolean)) {
      throw new BackendError({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage:
          "The active backend projection must be detached before replacement.",
        backendCode: "fake_projection_subscriber_active",
      });
    }
    const index = this.establishCount;
    this.establishCount += 1;
    const selected =
      this.establishmentSnapshots[index] ?? this.establishmentSnapshots.at(-1);
    if (!selected) throw new Error("missing_fake_snapshot");
    return {
      handleSequence: -1,
      snapshot: selected,
      ...(this.establishmentRecoveredCompletionTurnIds[index]
        ? { recoveredCompletionTurnIds: this.establishmentRecoveredCompletionTurnIds[index] }
        : {}),
      history:
        this.establishmentHistories[index] ??
        this.establishmentHistories.at(-1)!,
      subscribeFromNext: (listener) => {
        if (this.establishmentListeners.some(Boolean)) {
          throw new Error("fake_projection_subscriber_active");
        }
        this.establishmentListeners[index] = listener;
        return () => {
          this.closeOrder.push(`unsubscribe-${index}`);
          delete this.establishmentListeners[index];
          if (this.throwOnUnsubscribe) {
            throw new Error("unsubscribe_failed");
          }
        };
      },
    };
  }

  emit(
    index: number,
    event: BackendConversationEvent,
    handleSequence = 0,
  ): void {
    for (const listener of [...this.rawListeners]) listener(event);
    this.establishmentListeners[index]?.({
      handleSequence,
      event,
    });
  }
}

function withModelFeedbackUser(base: BackendConversationSnapshot): BackendConversationSnapshot {
  const user = { backendItemId: "feedback-user", backendTurnId: "turn-1", semanticKind: "user_message" as const,
    status: "completed" as const, sourceOrder: 0, deliveryOperationId: "feedback-input",
    content: [{ kind: "text" as const, text: { text: "A materialized application input" } }] };
  return { ...base,
    turnsById: { ...base.turnsById, "turn-1": { ...base.turnsById["turn-1"]!,
      orderedBackendItemIds: [user.backendItemId, ...base.turnsById["turn-1"]!.orderedBackendItemIds] } },
    itemsById: { ...base.itemsById, [user.backendItemId]: user } };
}

function fixture(
  onAuthoritativeCompletion?: AuthoritativeCompletionObserver,
  onAuthoritativeSubmission?: SubmissionCorrelationObserver,
  retentionMilliseconds = 10,
  deliveryInputSnapshots?: DeliveryInputSnapshotRepository,
  runtimeBudget = 8,
  onLiveProgress?: LiveProgressObserver,
  captureResponseVoiceContext?: NonNullable<ConstructorParameters<typeof ConversationActorManager>[0]["captureResponseVoiceContext"]>,
  applicationPublications?: (requestedScope: typeof scope, threadId: string, turnIds: readonly string[]) => readonly PagePublication[],
  onModelFeedback?: ModelFeedbackObserver,
  captureEarlyReply?: ConstructorParameters<typeof ConversationActorManager>[0]["captureEarlyReply"],
  onLiveProgressSkipped?: ConstructorParameters<typeof ConversationActorManager>[0]["onLiveProgressSkipped"],
  readProgressParkRevision?: ConstructorParameters<typeof ConversationActorManager>[0]["readProgressParkRevision"],
) {
  const closeOrder: string[] = [];
  const handle = new FakeHandle(closeOrder);
  const lease: ExecutionEnvironmentLease = {
    scope,
    environment: {
      id: workspace.summary.environmentId,
      label: "Local",
      availability: "available",
      diagnosticCode: null,
      revision: 0,
    },
    workspace,
    release: vi.fn(async () => {
      closeOrder.push("lease-release");
    }),
  };
  const environments = {
    acquireLease: vi.fn(
      async (
        requestedScope: typeof scope,
        request: {
          readonly environmentId: string;
          readonly workspace: ValidatedWorkspace;
        },
      ) => ({
        ...lease,
        scope: requestedScope,
        environment: {
          ...lease.environment,
          id: request.environmentId,
        },
        workspace: request.workspace,
      }),
    ),
  } as unknown as ExecutionEnvironmentProvider;
  const driver = {
    instance: { kind: "pi" },
    attach: vi.fn(async () => handle as unknown as ConversationHandle),
    resolveBranchCheckpoint: vi.fn(async () => ({
      backendInstanceId: binding.backendInstanceId,
      kind: "conversation_leaf" as const,
      opaqueReference: "selected-checkpoint",
    })),
  } as unknown as ConversationBackendDriver;
  const managerOptions = {
    environments,
    attachmentDelivery: {
      materialize: vi.fn(async () => ({
        attachments: [],
        canonicalBytes: {
          read: async () => {
            throw new Error("unexpected_canonical_attachment_read");
          },
        },
        canonicalEvidence: { resolve: () => [] },
      })),
    } as unknown as ComposerAttachmentDeliveryService,
    retentionMilliseconds,
    runtimeBudget,
    ...(deliveryInputSnapshots ? { deliveryInputSnapshots } : {}),
    ...(onAuthoritativeCompletion ? { onAuthoritativeCompletion } : {}),
    ...(onAuthoritativeSubmission ? { onAuthoritativeSubmission } : {}),
    ...(onLiveProgress ? { onLiveProgress } : {}),
    ...(onLiveProgressSkipped ? { onLiveProgressSkipped } : {}),
    ...(readProgressParkRevision ? { readProgressParkRevision } : {}),
    ...(captureEarlyReply ? { captureEarlyReply } : {}),
    ...(onModelFeedback ? { onModelFeedback } : {}),
    ...(captureResponseVoiceContext ? { captureResponseVoiceContext } : {}),
    ...(applicationPublications ? { applicationPublications } : {}),
  };
  const actorManager = new ConversationActorManager(managerOptions);
  const manager = {
    acquire: (
      input: AcquireConversationActorInput,
      options: AcquireConversationActorOptions = { idleRelease: "retain" },
    ) => actorManager.acquire(input, options),
    acquireExistingControl: actorManager.acquireExistingControl.bind(actorManager),
    captureUnprojectedGeneration: actorManager.captureUnprojectedGeneration.bind(actorManager),
    runWithRuntimeRetired:
      actorManager.runWithRuntimeRetired.bind(actorManager),
    runWithRuntimesStopped: actorManager.runWithRuntimesStopped.bind(actorManager),
    close: () => actorManager.close(),
  };
  return {
    actorManager,
    managerOptions,
    closeOrder,
    driver,
    environments,
    handle,
    lease,
    manager,
  };
}

it("publishes the sidebar inventory turn on owner transitions and skips streaming updates", async () => {
  const { driver, handle, managerOptions } = fixture();
  const updates = vi.fn();
  const manager = new ConversationActorManager({ ...managerOptions, onInventoryTurnChanged: updates });
  handle.establishmentSnapshots[0] = snapshot("running");
  const owner = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver }, { idleRelease: "retain" });
  try {
    expect(updates.mock.calls).toEqual([[scope, binding.applicationThreadId]]);
    expect(manager.currentInventoryTurn(scope, binding.applicationThreadId)).toBe(projectedTurnId);
    for (let sequence = 0; sequence < 3; sequence++) {
      handle.emit(0, { type: "item_updated", item: {
        backendItemId: "item-1", backendTurnId: "turn-1", sourceOrder: 0, semanticKind: "assistant_message",
        markdown: { text: "hello" + ".".repeat(sequence + 1) }, status: "streaming",
      } }, sequence);
      await owner.actor.captureSnapshotState();
    }
    expect(updates).toHaveBeenCalledTimes(1);
    handle.emit(0, { type: "run_state_changed", state: "running" }, 3);
    await owner.actor.captureSnapshotState();
    expect(owner.actor.timeline.runState).toBe("running");
    expect(manager.currentInventoryTurn(scope, binding.applicationThreadId)).toBeUndefined();
    expect(updates.mock.calls).toEqual([[scope, binding.applicationThreadId], [scope, binding.applicationThreadId]]);
  } finally {
    owner.release();
    await manager.close();
  }
});

describe("deferred inventory actions", () => {
  it.each([
    ["turn_updated", "completed"], ["turn_completed", "completed"],
    ["turn_completed", "failed"], ["turn_updated", "interrupted"],
  ] as const)("accepts a status-only native %s reporting %s and ignores projected turn upserts", async (type, status) => {
    const { driver, handle, managerOptions } = fixture();
    const observed = vi.fn();
    const manager = new ConversationActorManager({
      ...managerOptions,
      observeTurnSettlement(_scope, _threadId, outcomeForTurn) {
        observed(outcomeForTurn(projectedTurnId));
      },
    });
    // A passive tail can have a terminal display status with no observed end.
    const initial = snapshot();
    const turn = { backendTurnId: "turn-1", status, orderedBackendItemIds: ["item-1"] };
    handle.establishmentSnapshots[0] = { ...initial, turnsById: { "turn-1": turn } };
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver }, { idleRelease: "retain" });
    try {
      expect(observed.mock.calls).toEqual([[undefined]]);
      observed.mockClear();
      handle.emit(0, { type: "item_started", item: { backendItemId: "notice", backendTurnId: "turn-1",
        semanticKind: "notice", sourceOrder: 1, status: "completed", tone: "info", text: { text: "Updated metadata" } } }, 0);
      const updatedTurn = { ...turn, orderedBackendItemIds: ["item-1", "notice"] };
      handle.emit(0, { type: "turn_updated", turn: { backendTurnId: "other", status: "in_progress", orderedBackendItemIds: [] } }, 1);
      await acquired.actor.captureSnapshotState();
      expect(acquired.actor.timeline.orderedTurnIds).toHaveLength(2);
      expect(observed).not.toHaveBeenCalled();
      handle.emit(0, { type, turn: updatedTurn }, 2);
      await acquired.actor.captureSnapshotState();
      expect(observed.mock.calls).toEqual([[status]]);
    } finally { acquired.release(); await manager.close(); }
  });
});

describe("page publication turn authority", () => {
  it("forks the native source revision independently of visible page revisions", async () => {
    const prior = new ConversationProjector({ backendInstanceId: binding.backendInstanceId, bindingIdentity: binding.applicationThreadId });
    prior.replace(snapshot("running"), -1);
    const publications: PagePublication[] = [{ anchor: prior.captureApplicationPublicationAnchor()!, invocationId: "trusted", page: {
      pageId: "33333333-3333-4333-8333-333333333333", threadId: binding.applicationThreadId, revision: 1,
      title: "Preview", viewport: {}, createdAt: "2026-10-11T12:00:00.000Z", sha256: "a".repeat(64), byteSize: 123,
    } }];
    const current = fixture(undefined, undefined, 10, undefined, 8, undefined, undefined, () => publications);
    current.handle.backendCapabilities.mockResolvedValue(selectedBranchingCapabilities(["selected_completed_turn", "latest_completed"]));
    const acquired = await current.manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver: current.driver });
    try {
      expect(acquired.actor.timeline.turnsById[projectedTurnId]?.revision).toBe(1);
      await expect(acquired.actor.resolveBranchCheckpoint({ kind: "selected_completed_turn", turnId: projectedTurnId, expectedTurnRevision: 0 }))
        .resolves.toMatchObject({ sourceTurnId: projectedTurnId, boundaryKind: "completed_turn_inclusive" });
      await expect(acquired.actor.resolveBranchCheckpoint({ kind: "selected_completed_turn", turnId: projectedTurnId, expectedTurnRevision: 1 }))
        .rejects.toThrow("selected turn changed");
      await expect(acquired.actor.resolveBranchCheckpoint({ kind: "latest_completed" }))
        .resolves.toMatchObject({ sourceTurnId: projectedTurnId });
    } finally { acquired.release(); await current.manager.close(); }
  });

  it("requires the exact scoped active actor and revokes publication after settlement", async () => {
    const current = fixture();
    current.handle.establishmentSnapshots[0] = snapshot("running");
    const acquired = await current.manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver: current.driver });
    try {
      const publication = current.actorManager.captureApplicationPublication(scope, binding.applicationThreadId);
      expect(publication.anchor.turnId).toBe(projectedTurnId);
      expect(publication.anchor.afterItemId).toMatch(/^item_/);
      expect(() => publication.assertCurrent()).not.toThrow();
      expect(() => current.actorManager.captureApplicationPublication({ ...scope, principalId: "other" }, binding.applicationThreadId)).toThrow();
      expect(() => current.actorManager.captureApplicationPublication(scope, "other-thread")).toThrow();
      current.handle.emit(0, { type: "item_completed", item: snapshot().itemsById["item-1"]! }, 0);
      current.handle.emit(0, { type: "turn_completed", turn: snapshot().turnsById["turn-1"]! }, 1);
      await vi.waitFor(() => expect(acquired.actor.timeline.turnsById[projectedTurnId]?.status).toBe("completed"));
      expect(() => publication.assertCurrent()).toThrow();
    } finally { acquired.release(); await current.manager.close(); }
  });

  it("restores scoped publications and emits standalone page items through the actor rail", async () => {
    const publications: PagePublication[] = [];
    const reads = vi.fn((requestedScope: typeof scope, threadId: string, turnIds: readonly string[]) => {
      expect(requestedScope).toEqual(scope);
      expect(threadId).toBe(binding.applicationThreadId);
      expect(turnIds).toContain(projectedTurnId);
      return publications;
    });
    const current = fixture(undefined, undefined, 10, undefined, 8, undefined, undefined, reads);
    current.handle.establishmentSnapshots[0] = snapshot("running");
    const input = { scope, binding, workspace, opaqueBindingDetail: "opaque", driver: current.driver };
    const acquired = await current.manager.acquire(input);
    const events: ConversationActorEvent[] = [];
    const unsubscribe = acquired.actor.subscribe(event => events.push(event));
    try {
      const capture = current.actorManager.captureApplicationPublication(scope, binding.applicationThreadId);
      publications.push({ anchor: capture.anchor, invocationId: "trusted-invocation", page: {
        pageId: "33333333-3333-4333-8333-333333333333", threadId: binding.applicationThreadId, revision: 1,
        title: "Preview", viewport: {}, createdAt: "2026-10-11T12:00:00.000Z", sha256: "a".repeat(64), byteSize: 123,
      } });
      await current.actorManager.refreshApplicationPublications(scope, binding.applicationThreadId);
      expect(Object.values(acquired.actor.timeline.itemsById).filter(item => item.kind === "page")).toHaveLength(1);
      await vi.waitFor(() => expect(events.some(event => event.type === "projection_events" && event.events.some(entry =>
        entry.type === "item_upsert" && entry.item.kind === "page"))).toBe(true));
      expect(events.find(event => event.type === "projection_events" && event.events.some(entry => entry.type === "item_upsert" && entry.item.kind === "page")))
        .toMatchObject({ type: "projection_events", events: [{ type: "item_upsert", item: { kind: "page" } }, { type: "turn_upsert" }] });
      await current.actorManager.refreshApplicationPublications(scope, binding.applicationThreadId);
      expect(Object.values(acquired.actor.timeline.itemsById).filter(item => item.kind === "page")).toHaveLength(1);
    } finally { unsubscribe(); acquired.release(); await current.manager.close(); }
  });

  it.each([false, true])("decorates a native turn without another full timeline copy (page: %s)", async withPage => {
    const publications: PagePublication[] = [];
    const current = fixture(undefined, undefined, 10, undefined, 8, undefined, undefined, () => publications);
    current.handle.establishmentSnapshots[0] = snapshot("running");
    const acquired = await current.manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver: current.driver });
    const events: ConversationActorEvent[] = [];
    const unsubscribe = acquired.actor.subscribe(event => events.push(event));
    let copies: ReturnType<typeof vi.spyOn> | undefined;
    try {
      if (withPage) {
        publications.push({ anchor: current.actorManager.captureApplicationPublication(scope, binding.applicationThreadId).anchor,
          invocationId: "trusted", page: { pageId: "33333333-3333-4333-8333-333333333333", threadId: binding.applicationThreadId,
            revision: 1, title: "Preview", viewport: {}, createdAt: "2026-10-11T12:00:00.000Z", sha256: "a".repeat(64), byteSize: 123 } });
        await current.actorManager.refreshApplicationPublications(scope, binding.applicationThreadId);
      }
      events.length = 0;
      copies = vi.spyOn(ConversationProjector.prototype, "timeline");
      current.handle.emit(0, { type: "item_started", item: { backendItemId: "new-native", backendTurnId: "turn-1",
        semanticKind: "notice", sourceOrder: 1, status: "completed", tone: "info", text: { text: "Native" } } }, 0);
      await vi.waitFor(() => expect(events.some(event => event.type === "projection_events" &&
        event.events.some(item => item.type === "turn_upsert"))).toBe(true));
      // Only snapshot state needs a copy. Fork capability and idle retention
      // use the projector's current turn and activity directly.
      expect(copies).toHaveBeenCalledTimes(1);
    } finally { copies?.mockRestore(); unsubscribe(); acquired.release(); await current.manager.close(); }
  });
});

describe("passive archived history", () => {
  function historyFixture() {
    const completion = vi.fn<AuthoritativeCompletionObserver>();
    const current = fixture(completion);
    const reader: ConversationHistoryReader = {
      readSnapshot: vi.fn(async () => ({ snapshot: snapshot(), history: { operational: true, previousCursor: "older" } })),
      history: current.handle.history,
      locateTurn: current.handle.locateTurn,
      backendCapabilities: current.handle.backendCapabilities,
      usage: current.handle.usage,
      close: vi.fn(async () => undefined),
    };
    const openHistory = vi.fn(async () => reader);
    const driver = { ...current.driver, openHistory };
    const input = { scope, binding, workspace, opaqueBindingDetail: "opaque", driver, access: "history" as const };
    return { ...current, reader, driver, input, openHistory, completion };
  }

  it("reads snapshots, older pages, and selected turns without execution authority", async () => {
    const current = historyFixture();
    const { manager, input, reader, handle } = current;
    const acquired = await manager.acquire(input);
    try {
      expect(acquired.actor.readOnly).toBe(true);
      expect(current.actorManager.observeInputRuntime(scope, binding.applicationThreadId)).toBeUndefined();
      const captured = await acquired.actor.captureSnapshotState();
      expect(captured.timeline.orderedTurnIds).toEqual([projectedTurnId]);
      expect(captured.history).toEqual({ operational: true, previousCursor: "older" });
      expect(captured.backendCapabilities.deliveryModes).toEqual([]);
      expect(captured.backendCapabilities.branching.availability).toBe("unavailable");
      await acquired.actor.history({ cursor: "older", limit: 5 });
      expect(reader.history).toHaveBeenCalledWith(expect.objectContaining({ cursor: "older", limit: 5 }));
      const { runState: _runState, ...page } = snapshot();
      handle.locateTurn.mockResolvedValueOnce({ status: "found", page });
      expect(await acquired.actor.locateTurn({ targetTurnId: projectedTurnId })).toMatchObject({ status: "found" });
      await expect(acquired.actor.submit({ applicationOperationId: "forbidden", text: "Run", attachments: [], contextExcerpts: [], taskContexts: [], mutationId: "forbidden", source: { kind: "user" }, reconciliationToken: "forbidden" }))
        .rejects.toMatchObject({ backendCode: "conversation_history_read_only" });
      expect(current.driver.attach).not.toHaveBeenCalled();
      expect(current.environments.acquireLease).not.toHaveBeenCalled();
      expect(current.completion).not.toHaveBeenCalled();
    } finally { acquired.release(); await manager.close(); }
    expect(reader.close).toHaveBeenCalledOnce();
  });

  it("allows Settle with a passive transcript and fences it during establishment and maintenance", async () => {
    const { manager, actorManager, input, reader, driver, environments } = historyFixture();
    const blocked = () => actorManager.hasWorkPreventingSettle(scope, binding.applicationThreadId);
    let releaseRead!: () => void;
    const read = new Promise<void>(resolve => { releaseRead = resolve; });
    vi.mocked(reader.readSnapshot).mockImplementationOnce(async () => {
      await read;
      return { snapshot: snapshot("running"), history: { operational: true } };
    });
    expect(blocked()).toBe(false);
    const loading = manager.acquire(input);
    expect(blocked()).toBe(true);
    releaseRead();
    const acquired = await loading;
    try {
      expect(acquired.actor.timeline.runState).toBe("running");
      expect(blocked()).toBe(false);
      expect(actorManager.currentInventoryTurn(scope, binding.applicationThreadId)).toBeUndefined();
      acquired.release();
      const retiring = manager.runWithRuntimeRetired({
        scope, applicationThreadId: binding.applicationThreadId,
        disposition: { kind: "idle" }, detachCoordinatorRuntime: async () => undefined,
        operation: async () => { expect(blocked()).toBe(true); },
      });
      await retiring;
      expect(blocked()).toBe(false);
      expect(driver.attach).not.toHaveBeenCalled();
      expect(environments.acquireLease).not.toHaveBeenCalled();
    } finally { acquired.release(); await manager.close(); }
  });

  it("replaces retained history after restore and invalidates its generation", async () => {
    const { manager, input, reader, driver, environments } = historyFixture();
    const historical = await manager.acquire(input);
    const generation = historical.actor.timeline.generation;
    const restored = await manager.acquire({ ...input, access: "execution" });
    expect(restored.actor.readOnly).toBe(false);
    expect(restored.actor.timeline.generation).not.toBe(generation);
    expect(historical.actor.closed).toBe(true);
    expect(reader.close).toHaveBeenCalledOnce();
    expect(driver.attach).toHaveBeenCalledOnce();
    expect(environments.acquireLease).toHaveBeenCalledOnce();
    historical.release(); restored.release(); await manager.close();
  });

  it("fences summary reconciliation against changed native messages, newly resident history, and retired actors", async () => {
    const { manager, input } = historyFixture();
    const acquired = await manager.acquire(input);
    const { actor } = acquired;
    try {
      const { timeline } = await actor.captureSnapshotState();
      const ids = [projectedTurnId];
      const itemId = timeline.turnsById[projectedTurnId]!.orderedItemIds[0]!;
      const item = timeline.itemsById[itemId]!;
      const stale = { ...timeline, itemsById: { ...timeline.itemsById, [itemId]: { ...item, revision: item.revision + 1 } } };
      expect(() => actor.assertCurrentSummarySource(timeline.generation, timeline, ids)).not.toThrow();
      expect(() => actor.assertCurrentSummarySource(timeline.generation, stale, ids)).toThrow(/source reply changed/);
      expect(() => actor.assertCurrentSummarySource(timeline.generation, { ...timeline }, ids, true)).toThrow(/source reply changed/);
      expect(() => actor.assertCurrentSummarySource("replaced", timeline, ids)).toThrow(/conversation changed/);
      const restored = await manager.acquire({ ...input, access: "execution" });
      try {
        expect(() => actor.assertCurrentSummarySource(timeline.generation, timeline, ids)).toThrow(/conversation changed/);
      } finally { restored.release(); }
    } finally { acquired.release(); await manager.close(); }
  });

  it.each(["history", "locateTurn"] as const)("replaces a failed passive reader on the next acquire after %s invalidation", async (operation) => {
    const current = historyFixture();
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager,
      targets: { resolve: async () => current.input },
      bridge: { bind: () => ({ ready: Promise.resolve(), release: vi.fn(async () => undefined) }) } as unknown as ConversationEventBridge,
      interactions: { bind: () => ({ publishPending: vi.fn(), release: vi.fn(async () => undefined) }) } as never,
      hubs: new ScopedThreadEventHubRegistry(), retentionMilliseconds: 60_000,
    });
    const first = await coordinator.acquire(scope, binding.applicationThreadId);
    const firstGeneration = first.actor.timeline.generation;
    const subscriber = first.hub.subscribe(() => undefined);
    const invalidated = new BackendError({
      category: "unavailable", retryable: true, crossedSubmissionBoundary: false,
      backendCode: "native_history_generation_changed", safeMessage: "Reload the history.",
    });
    vi.mocked(current.reader[operation]).mockRejectedValueOnce(invalidated);
    try {
      await expect(operation === "history"
        ? first.actor.history({ cursor: "older", limit: 1 })
        : first.actor.locateTurn({ targetTurnId: projectedTurnId })).rejects.toBe(invalidated);
      expect(first.actor.replacementRequired).toBe(true);
      first.release();
      const next = await coordinator.acquire(scope, binding.applicationThreadId);
      expect(next.actor).not.toBe(first.actor);
      expect(next.hub).toBe(first.hub);
      expect(next.actor.timeline.generation).not.toBe(firstGeneration);
      expect(current.reader.close).toHaveBeenCalledOnce();
      expect(current.openHistory).toHaveBeenCalledTimes(2);
      expect((await next.actor.history({ limit: 1 })).page.orderedTurnIds).toBeDefined();
      expect(current.driver.attach).not.toHaveBeenCalled();
      expect(current.environments.acquireLease).not.toHaveBeenCalled();
      next.release();
    } finally { subscriber.close(); first.release(); await coordinator.close(); await current.manager.close(); }
  });

  it("keeps a passive reader after caller cancellation or a rejected cursor", async () => {
    const current = historyFixture();
    const acquired = await current.manager.acquire(current.input);
    const controller = new AbortController();
    const cancellation = new BackendError({
      category: "unavailable", retryable: true, crossedSubmissionBoundary: false,
      safeMessage: "Read cancelled.",
    });
    vi.mocked(current.reader.history).mockImplementationOnce(async () => {
      controller.abort(cancellation);
      throw cancellation;
    });
    try {
      await expect(acquired.actor.history({ limit: 1, signal: controller.signal })).rejects.toBe(cancellation);
      expect(acquired.actor.replacementRequired).toBe(false);
      vi.mocked(current.reader.history).mockRejectedValueOnce(new BackendError({
        category: "rejected", retryable: false, crossedSubmissionBoundary: false,
        safeMessage: "Invalid cursor.",
      }));
      await expect(acquired.actor.history({ cursor: "invalid", limit: 1 })).rejects.toMatchObject({ category: "rejected" });
      expect(acquired.actor.replacementRequired).toBe(false);
    } finally { acquired.release(); await current.manager.close(); }
  });

  it("replaces the coordinator's retained history when inventory is restored", async () => {
    const current = historyFixture();
    let target: AcquireConversationActorInput = current.input;
    const releaseBridge = vi.fn(async () => undefined);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager,
      targets: { resolve: async () => target },
      bridge: { bind: () => ({ ready: Promise.resolve(), publishAuthoritativeReplacement: vi.fn(), release: releaseBridge }) } as unknown as ConversationEventBridge,
      interactions: { bind: () => ({ publishPending: vi.fn(), release: vi.fn(async () => undefined) }) } as never,
      hubs: new ScopedThreadEventHubRegistry(), retentionMilliseconds: 60_000,
    });
    const archived = await coordinator.acquire(scope, binding.applicationThreadId);
    const unsubscribe = archived.hub.subscribe(() => undefined);
    const original = await coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
    target = { ...target, access: "execution" };
    const restored = await coordinator.acquire(scope, binding.applicationThreadId);
    const replacement = await coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
    expect(replacement?.generation).not.toBe(original?.generation);
    expect(releaseBridge).toHaveBeenCalledOnce();
    expect(current.reader.close).toHaveBeenCalledOnce();
    expect(current.driver.attach).toHaveBeenCalledOnce();
    expect(restored.hub).toBe(archived.hub);
    unsubscribe.close(); archived.release(); restored.release();
    await coordinator.close(); await current.manager.close();
  });

  function historyPublicationFixture() {
    const current = historyFixture();
    let target: AcquireConversationActorInput = current.input;
    const baselines: { hub: unknown; state: Awaited<ReturnType<ConversationActor["captureSnapshotState"]>> }[] = [];
    const bind = vi.fn(({ actor, hub }: Parameters<ConversationEventBridge["bind"]>[0]) => ({
      ready: (actor as ConversationActor).captureSnapshotState().then(state => { baselines.push({ hub, state }); }),
      publishAuthoritativeReplacement: vi.fn(),
      release: vi.fn(async () => undefined),
    }));
    const resolve = vi.fn(async () => target);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager, targets: { resolve },
      bridge: { bind } as unknown as ConversationEventBridge,
      interactions: { bind: () => ({ publishPending: vi.fn(), release: vi.fn(async () => undefined) }) } as never,
      hubs: new ScopedThreadEventHubRegistry(), retentionMilliseconds: 60_000,
    });
    const capture = vi.fn(async () => ({}) as never);
    return {
      ...current, coordinator, baselines, resolve, capture,
      restore: () => { target = { ...target, access: "execution" }; },
      publish: () => coordinator.publishApplicationIncrementalsIfLoaded(scope, binding.applicationThreadId, capture, () => []),
      close: async () => { await coordinator.close(); await current.manager.close(); },
    };
  }

  it("publishes the restored execution baseline to the existing subscribed hub without another browser acquire", async () => {
    const current = historyPublicationFixture();
    const archived = await current.coordinator.acquire(scope, binding.applicationThreadId);
    const subscriber = archived.hub.subscribe(() => undefined);
    archived.release();
    try {
      expect(current.baselines[0]!.state.backendCapabilities.deliveryModes).toEqual([]);
      await current.publish();
      expect(current.driver.attach).not.toHaveBeenCalled();
      current.capture.mockClear();
      current.restore();
      expect(await current.publish()).toBe(true);
      expect(current.baselines).toHaveLength(2);
      expect(current.baselines[1]!.hub).toBe(archived.hub);
      expect(current.baselines[1]!.state.timeline.generation).not.toBe(current.baselines[0]!.state.timeline.generation);
      expect(current.baselines[1]!.state.backendCapabilities.deliveryModes).toContain("submit");
      expect(archived.hub.subscriberCount).toBe(1);
      expect(current.reader.close).toHaveBeenCalledOnce();
      expect(current.driver.attach).toHaveBeenCalledOnce();
      expect(current.capture).not.toHaveBeenCalled();
    } finally { subscriber.close(); await current.close(); }
  });

  it("does not activate a dormant reader or unopened thread solely for restore publication", async () => {
    const current = historyPublicationFixture();
    try {
      expect(await current.publish()).toBe(false);
      expect(current.resolve).not.toHaveBeenCalled();
      const archived = await current.coordinator.acquire(scope, binding.applicationThreadId);
      archived.release();
      current.restore();
      await current.publish();
      expect(current.driver.attach).not.toHaveBeenCalled();
      expect(current.environments.acquireLease).not.toHaveBeenCalled();
      expect(current.reader.close).not.toHaveBeenCalled();
    } finally { await current.close(); }
  });

  it("releases a subscribed history owner and exposes restore attachment failure for disconnected publication", async () => {
    const current = historyPublicationFixture();
    const archived = await current.coordinator.acquire(scope, binding.applicationThreadId);
    const subscriber = archived.hub.subscribe(() => undefined);
    archived.release();
    const failure = new BackendError({
      category: "unavailable", retryable: true, crossedSubmissionBoundary: false,
      safeMessage: "The provider is unavailable.",
    });
    vi.mocked(current.driver.attach).mockRejectedValueOnce(failure);
    try {
      current.restore();
      await expect(current.publish()).rejects.toBeInstanceOf(ThreadRuntimeRestoreFailedError);
      expect(current.reader.close).toHaveBeenCalledOnce();
      expect(await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId)).toBeUndefined();
      const quiet = current.coordinator.quiet(scope, binding.applicationThreadId);
      expect(quiet.hub).toBe(archived.hub);
      expect(quiet.hub.subscriberCount).toBe(1);
      quiet.release();
      const retry = await current.coordinator.acquire(scope, binding.applicationThreadId);
      expect(retry.actor.readOnly).toBe(false);
      expect(retry.hub).toBe(archived.hub);
      retry.release();
    } finally { subscriber.close(); await current.close(); }
  });

  it("does not attach or cancel a transient history borrower solely for restore publication", async () => {
    const current = historyPublicationFixture();
    const borrowed = await current.coordinator.acquire(scope, binding.applicationThreadId);
    let complete!: () => void;
    const pending = new Promise<void>(resolve => { complete = resolve; });
    vi.mocked(current.reader.history).mockImplementationOnce(async ({ signal }) => {
      await pending;
      signal?.throwIfAborted();
      const { runState: _runState, ...page } = snapshot();
      return page;
    });
    const reading = borrowed.actor.history({ cursor: "older", limit: 1 });
    try {
      await vi.waitFor(() => expect(current.reader.history).toHaveBeenCalledOnce());
      current.restore();
      expect(await current.publish()).toBe(false);
      expect(current.reader.close).not.toHaveBeenCalled();
      expect(current.driver.attach).not.toHaveBeenCalled();
      complete();
      expect((await reading).page.orderedTurnIds).toEqual([projectedTurnId]);
      expect(borrowed.actor.readOnly).toBe(true);
      // An acquired REST/MCP history read is still not an SSE viewer.
      await current.publish();
      expect(current.driver.attach).not.toHaveBeenCalled();
      expect(current.baselines).toHaveLength(1);
    } finally { complete(); borrowed.release(); await current.close(); }
  });

  it("returns an execution baseline when restore completes while the opening viewer awaits history", async () => {
    const current = historyPublicationFixture();
    let complete!: () => void;
    const pending = new Promise<void>(resolve => { complete = resolve; });
    vi.mocked(current.reader.readSnapshot).mockImplementationOnce(async ({ signal }) => {
      await pending;
      signal.throwIfAborted();
      return { snapshot: snapshot(), history: { operational: true } };
    });
    const opening = current.coordinator.acquire(scope, binding.applicationThreadId);
    try {
      await vi.waitFor(() => expect(current.reader.readSnapshot).toHaveBeenCalledOnce());
      current.restore();
      expect(current.driver.attach).not.toHaveBeenCalled();
      complete();
      const opened = await opening;
      expect(opened.actor.readOnly).toBe(false);
      expect(current.baselines).toHaveLength(2);
      expect(current.baselines[1]!.state.backendCapabilities.deliveryModes).toContain("submit");
      expect(current.baselines[1]!.state.timeline.generation).not.toBe(current.baselines[0]!.state.timeline.generation);
      expect(current.reader.close).toHaveBeenCalledOnce();
      expect(current.driver.attach).toHaveBeenCalledOnce();
      const subscriber = opened.hub.subscribe(() => undefined);
      opened.release();
      subscriber.close();
    } finally { complete(); await current.close(); }
  });

  it.each(["manager", "coordinator"] as const)("cancels pending history before restore through the %s", async (kind) => {
    const current = historyFixture();
    let target: AcquireConversationActorInput = current.input;
    vi.mocked(current.reader.readSnapshot).mockImplementation(async ({ signal }) => {
      signal.throwIfAborted();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager, targets: { resolve: async () => target },
      bridge: { bind: () => ({ ready: Promise.resolve(), publishAuthoritativeReplacement: vi.fn(), release: vi.fn(async () => undefined) }) } as unknown as ConversationEventBridge,
      interactions: { bind: () => ({ publishPending: vi.fn(), release: vi.fn(async () => undefined) }) } as never,
      hubs: new ScopedThreadEventHubRegistry(), retentionMilliseconds: 60_000,
    });
    const acquire = () => kind === "manager" ? current.manager.acquire(target) : coordinator.acquire(scope, binding.applicationThreadId);
    const opening = acquire().then(() => { throw new Error("Unexpected completed history read"); }, error => error);
    await vi.waitFor(() => expect(current.reader.readSnapshot).toHaveBeenCalledOnce());
    target = { ...target, access: "execution" };
    const restored = await acquire();
    expect(restored.actor.readOnly).toBe(false);
    expect(await opening).toBeInstanceOf(Error);
    expect(current.reader.close).toHaveBeenCalledOnce();
    expect(current.driver.attach).toHaveBeenCalledOnce();
    restored.release(); await coordinator.close(); await current.manager.close();
  });

  it("treats shutdown during passive establishment as cancellation after closing the reader", async () => {
    const current = historyFixture();
    vi.mocked(current.reader.readSnapshot).mockImplementation(async ({ signal }) => {
      signal.throwIfAborted();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const opening = current.manager.acquire(current.input).catch(error => error);
    await vi.waitFor(() => expect(current.reader.readSnapshot).toHaveBeenCalledOnce());
    await expect(current.manager.close()).resolves.toBeUndefined();
    expect(await opening).toMatchObject({ name: "ConversationActorCreationAbortedError" });
    expect(current.reader.close).toHaveBeenCalledOnce();
    expect(current.environments.acquireLease).not.toHaveBeenCalled();
  });

  it("closes a reader whose initial snapshot fails and permits a fresh acquisition", async () => {
    const { manager, input, reader, openHistory } = historyFixture();
    vi.mocked(reader.readSnapshot).mockRejectedValueOnce(new Error("history unavailable"));
    await expect(manager.acquire(input)).rejects.toThrow("history unavailable");
    expect(reader.close).toHaveBeenCalledOnce();
    const acquired = await manager.acquire(input);
    expect(openHistory).toHaveBeenCalledTimes(2);
    acquired.release(); await manager.close();
  });

  it("rejects wrong-scope history before opening the backend", async () => {
    const { manager, input, openHistory } = historyFixture();
    await expect(manager.acquire({ ...input, scope: { ...scope, principalId: "other" } })).rejects.toThrow();
    expect(openHistory).not.toHaveBeenCalled();
    await manager.close();
  });
});

describe("turn throughput capability admission", () => {
  const throughput = { outputTokens: 120, requestDurationMs: 3_000 };

  function measuredSnapshot(): BackendConversationSnapshot {
    const measured = snapshot();
    measured.turnsById["turn-1"]!.throughput = throughput;
    return measured;
  }

  function measuredPage(): BackendHistoryPage {
    const { orderedBackendTurnIds, turnsById, itemsById } = measuredSnapshot();
    return { orderedBackendTurnIds, turnsById, itemsById };
  }

  it("rejects an unsupported measured snapshot before publishing or retaining it", async () => {
    const completion = vi.fn<AuthoritativeCompletionObserver>();
    const { manager, driver, handle } = fixture(completion);
    handle.establishmentSnapshots[0] = measuredSnapshot();
    await expect(manager.acquire({
      scope, binding, workspace, opaqueBindingDetail: "opaque", driver,
    })).rejects.toMatchObject({ backendCode: "backend_turn_throughput_unsupported" });
    expect(completion).not.toHaveBeenCalled();
    expect(handle.establishmentListeners.some(Boolean)).toBe(false);
    expect(handle.close).toHaveBeenCalledOnce();
    await manager.close();
  });

  it.each(["history", "locate"] as const)(
    "rejects unsupported throughput from %s without changing the visible timeline",
    async (read) => {
      const { manager, driver, handle } = fixture();
      const acquired = await manager.acquire({
        scope, binding, workspace, opaqueBindingDetail: "opaque", driver,
      });
      try {
        handle.history.mockResolvedValueOnce(measuredPage());
        handle.locateTurn.mockResolvedValueOnce({ status: "found", page: measuredPage() });
        const result = read === "history"
          ? acquired.actor.history({ limit: 100 })
          : acquired.actor.locateTurn({ targetTurnId: projectedTurnId });
        await expect(result).rejects.toMatchObject({ backendCode: "backend_turn_throughput_unsupported" });
        expect(acquired.actor.timeline.turnsById[projectedTurnId]).not.toHaveProperty("throughput");
      } finally {
        acquired.release();
        await manager.close();
      }
    },
  );

  it("preserves supported throughput through snapshots, history, and targeted reads", async () => {
    const { manager, driver, handle } = fixture();
    const capabilities = await handle.backendCapabilities();
    handle.backendCapabilities.mockResolvedValue({ ...capabilities, turnThroughput: "supported" });
    handle.establishmentSnapshots[0] = measuredSnapshot();
    const acquired = await manager.acquire({
      scope, binding, workspace, opaqueBindingDetail: "opaque", driver,
    });
    try {
      expect(acquired.actor.timeline.turnsById[projectedTurnId]?.throughput).toEqual(throughput);
      handle.history.mockResolvedValueOnce(measuredPage());
      expect((await acquired.actor.history({ limit: 100 })).page.turnsById[projectedTurnId]?.throughput).toEqual(throughput);
      handle.locateTurn.mockResolvedValueOnce({ status: "found", page: measuredPage() });
      const located = await acquired.actor.locateTurn({ targetTurnId: projectedTurnId });
      expect(located.status).toBe("found");
      if (located.status !== "found") throw new Error("expected located turn");
      expect(located.page.turnsById[projectedTurnId]?.throughput).toEqual(throughput);
    } finally {
      acquired.release();
      await manager.close();
    }
  });

  it("recovers unsupported live measurements before publishing a turn or completion", async () => {
    const completion = vi.fn<AuthoritativeCompletionObserver>();
    const { manager, driver, handle } = fixture(completion);
    handle.establishmentSnapshots[0] = snapshot("running", "initial");
    handle.establishmentSnapshots.push(snapshot("running", "authoritative"));
    const acquired = await manager.acquire({
      scope, binding, workspace, opaqueBindingDetail: "opaque", driver,
    });
    const received: ConversationActorEvent[] = [];
    acquired.actor.subscribe((event) => received.push(event));
    try {
      handle.emit(0, {
        type: "turn_completed",
        turn: {
          ...measuredSnapshot().turnsById["turn-1"]!,
          completionCorrelations: ["unsupported-measurement"],
        },
      });
      await acquired.actor.captureSnapshotState();
      expect(handle.establishCount).toBe(2);
      expect(acquired.actor.timeline.turnsById[projectedTurnId]).not.toHaveProperty("throughput");
      expect(acquired.actor.timeline.runState).toBe("running");
      expect(received.map((event) => event.type)).toEqual(["projection_replaced", "projection_replaced"]);
      expect(completion).not.toHaveBeenCalled();
    } finally {
      acquired.release();
      await manager.close();
    }
  });

  it("keeps the valid projection stale when unsupported measurements also poison recovery", async () => {
    const { manager, driver, handle } = fixture();
    handle.establishmentSnapshots.push(measuredSnapshot());
    const acquired = await manager.acquire({
      scope, binding, workspace, opaqueBindingDetail: "opaque", driver,
    });
    const received: ConversationActorEvent[] = [];
    acquired.actor.subscribe((event) => received.push(event));
    try {
      handle.emit(0, { type: "turn_updated", turn: measuredSnapshot().turnsById["turn-1"]! });
      await acquired.actor.captureSnapshotState();
      expect(handle.establishCount).toBe(4);
      expect(acquired.actor.projectionRecoveryRequired).toBe(true);
      expect(acquired.actor.timeline.turnsById[projectedTurnId]).not.toHaveProperty("throughput");
      expect(received).toContainEqual(expect.objectContaining({
        type: "backend_event",
        event: expect.objectContaining({ type: "notice", notice: expect.objectContaining({ tone: "error" }) }),
      }));
    } finally {
      acquired.release();
      await manager.close();
    }
  });

  it("replaces measured turns when throughput capability is withdrawn", async () => {
    const { manager, driver, handle } = fixture();
    const unsupported = await handle.backendCapabilities();
    handle.backendCapabilities.mockResolvedValueOnce({ ...unsupported, turnThroughput: "supported" });
    handle.establishmentSnapshots[0] = measuredSnapshot();
    handle.establishmentSnapshots.push(snapshot());
    const acquired = await manager.acquire({
      scope, binding, workspace, opaqueBindingDetail: "opaque", driver,
    });
    try {
      handle.emit(0, { type: "capabilities_changed", capabilities: unsupported });
      const state = await acquired.actor.captureSnapshotState();
      expect(handle.establishCount).toBe(2);
      expect(state.backendCapabilities.turnThroughput).toBe("unsupported");
      expect(state.timeline.turnsById[projectedTurnId]).not.toHaveProperty("throughput");
    } finally {
      acquired.release();
      await manager.close();
    }
  });
});

describe("ConversationActorManager", () => {
  it.each(["idle", "running"] as const)("records only positive provider work from a loaded %s archive target", async state => {
    const { manager, handle, driver } = fixture(undefined, undefined, 60_000);
    Object.assign(driver, { prepareArchive: async () => ({ outcome: "released" }) });
    handle.establishmentSnapshots[0] = snapshot(state);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      expect(acquired.actor.hasObservedArchiveWork).toBe(state === "running");
      acquired.release();
      const observeOwner = vi.fn();
      const retirement = manager.runWithRuntimeRetired({
        scope, applicationThreadId: binding.applicationThreadId, disposition: { kind: "archive", observeOwner },
        detachCoordinatorRuntime: async () => {}, operation: async () => undefined,
      });
      if (state === "idle") {
        await expect(retirement).resolves.toBeUndefined();
        expect(observeOwner).not.toHaveBeenCalled();
      } else {
        await expect(retirement).rejects.toThrow();
        expect(observeOwner).toHaveBeenCalled();
      }
    } finally { acquired.release(); await manager.close(); }
  });

  it("retires incomplete history for archive only when the backend proves current quiescence", async () => {
    const { manager, handle, driver } = fixture(undefined, undefined, 60_000);
    handle.establishmentSnapshots[0] = snapshot("disconnected");
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      expect(acquired.actor.canRetireForArchive).toBe(false);
      handle.archiveRetirementSafe = true;
      expect(acquired.actor.canRetireForArchive).toBe(true);
      expect(acquired.actor.authoritativelySettled).toBe(false);
      expect(acquired.actor.canEvict).toBe(false);
      expect(acquired.actor.canAutomaticallyEvict).toBe(false);
      expect(await acquired.actor.closeIfIdle()).toBe(false);
      expect(acquired.actor.timeline.runState).toBe("disconnected");
      expect(acquired.actor.timeline.turnsById[projectedTurnId]?.status).toBe("in_progress");
      acquired.release();
      await expect(manager.runWithRuntimeRetired({ scope, applicationThreadId: binding.applicationThreadId,
        disposition: { kind: "idle" }, detachCoordinatorRuntime: async () => undefined,
        operation: async () => "strict",
      })).rejects.toThrow();
      await expect(manager.runWithRuntimeRetired({ scope, applicationThreadId: binding.applicationThreadId,
        disposition: { kind: "archive" }, detachCoordinatorRuntime: async () => undefined,
        operation: async () => "archived",
      })).resolves.toBe("archived");
      expect(handle.close).toHaveBeenCalledOnce();
    } finally { acquired.release(); await manager.close(); }
  });

  it("retires a settled runtime disconnected by provider service replacement only when its handle vouches", async () => {
    const { manager, handle, driver } = fixture(undefined, undefined, 60_000);
    handle.establishmentSnapshots[0] = { ...snapshot(), runState: "disconnected" };
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const retire = (kind: "idle" | "archive" | "provider_replaced") => manager.runWithRuntimeRetired({ scope,
      applicationThreadId: binding.applicationThreadId, disposition: { kind },
      detachCoordinatorRuntime: async () => undefined, operation: async () => kind });
    try {
      expect(acquired.actor.canEvict).toBe(false);
      expect(acquired.actor.canRetireAfterProviderReplacement).toBe(false);
      handle.providerServiceReplacementSafe = false;
      expect(acquired.actor.canRetireAfterProviderReplacement).toBe(false);
      handle.providerServiceReplacementSafe = true;
      expect(acquired.actor.canRetireAfterProviderReplacement).toBe(true);
      // The vouch applies to provider replacement only.
      expect(acquired.actor.canEvict).toBe(false);
      expect(acquired.actor.canRetireForArchive).toBe(false);
      acquired.release();
      await expect(retire("idle")).rejects.toThrow();
      await expect(retire("archive")).rejects.toThrow();
      expect(handle.close).not.toHaveBeenCalled();
      await expect(retire("provider_replaced")).resolves.toBe("provider_replaced");
      expect(handle.close).toHaveBeenCalledOnce();
    } finally { acquired.release(); await manager.close(); }
  });

  it("lets a handle's unresolved obligations veto provider replacement while the runtime still appears settled", async () => {
    const { manager, handle, driver } = fixture(undefined, undefined, 60_000);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const retire = (kind: "idle" | "provider_replaced") => manager.runWithRuntimeRetired({ scope,
      applicationThreadId: binding.applicationThreadId, disposition: { kind },
      detachCoordinatorRuntime: async () => undefined, operation: async () => kind });
    try {
      expect(acquired.actor.timeline.runState).toBe("idle");
      // A handle that declares nothing keeps the ordinary settled path.
      expect(acquired.actor.canRetireAfterProviderReplacement).toBe(true);
      // Management can observe the successor before the observer reports it.
      handle.providerServiceReplacementSafe = false;
      expect(acquired.actor.canEvict).toBe(true);
      expect(acquired.actor.canRetireAfterProviderReplacement).toBe(false);
      acquired.release();
      await expect(retire("provider_replaced")).rejects.toThrow();
      expect(handle.close).not.toHaveBeenCalled();
      await expect(retire("idle")).resolves.toBe("idle");
      expect(handle.close).toHaveBeenCalledOnce();
    } finally { acquired.release(); await manager.close(); }
  });

  it.each(["interrupted_turn", "running", "reconciling", "background", "pending_outcome", "uncertain_receipt", "not_vouched"] as const)(
    "keeps provider-replacement retirement blocked by %s", async blocker => {
      const { manager, handle, driver } = fixture(undefined, undefined, 60_000);
      handle.providerServiceReplacementSafe = blocker !== "not_vouched";
      handle.establishmentSnapshots[0] = blocker === "interrupted_turn" ? snapshot("disconnected")
        : blocker === "running" || blocker === "reconciling" ? snapshot(blocker)
        : { ...snapshot(), runState: blocker === "uncertain_receipt" ? "idle" : "disconnected",
          ...(blocker === "background" ? { backgroundActivity: { state: "known" as const, agents: 1, commands: 0, other: 0 } } : {}) };
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      try {
        if (blocker === "pending_outcome") handle.retirementBlocked = true;
        if (blocker === "uncertain_receipt") {
          handle.submit.mockRejectedValueOnce(new BackendError({ category: "unavailable", retryable: true,
            crossedSubmissionBoundary: true, safeMessage: "Submission outcome is unknown." }));
          await expect(acquired.actor.submit({ applicationOperationId: "uncertain", source: { kind: "user" },
            mutationId: "uncertain", reconciliationToken: "uncertain", text: "Hello", contextExcerpts: [], attachments: [], taskContexts: [],
          })).rejects.toMatchObject({ crossedSubmissionBoundary: true });
          handle.emit(0, { type: "run_state_changed", state: "disconnected" }, 0);
          await vi.waitFor(() => expect(acquired.actor.timeline.runState).toBe("disconnected"));
        }
        expect(acquired.actor.canRetireAfterProviderReplacement).toBe(false);
        expect(await acquired.actor.closeIfSafeAfterProviderReplacement()).toBe(false);
        expect(handle.close).not.toHaveBeenCalled();
      } finally { acquired.release(); await manager.close(); }
    });

  it.each(["running", "reconciling", "background", "pending_outcome", "proof_revoked"] as const)(
    "keeps archive retirement blocked by %s despite the archive opt-in", async blocker => {
      const { manager, handle, driver } = fixture(undefined, undefined, 60_000);
      handle.archiveRetirementSafe = true;
      handle.establishmentSnapshots[0] = {
        ...snapshot(blocker === "running" || blocker === "reconciling" ? blocker : "disconnected"),
        ...(blocker === "background" ? { backgroundActivity: { state: "known" as const, agents: 1, commands: 0, other: 0 } } : {}),
      };
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      try {
        if (blocker === "pending_outcome") handle.retirementBlocked = true;
        if (blocker === "proof_revoked") handle.archiveRetirementSafe = false;
        expect(acquired.actor.canRetireForArchive).toBe(false);
        expect(await acquired.actor.closeIfSafeForArchive()).toBe(false);
        expect(handle.close).not.toHaveBeenCalled();
      } finally { acquired.release(); await manager.close(); }
    });

  it.each([
    { state: "known" as const, agents: 0, commands: 1, other: 0 },
    { state: "unknown" as const, agents: 0, commands: 0, other: 0 },
  ])("allows client-only automatic eviction but keeps maintenance strict for $state background work", async activity => {
    vi.useFakeTimers();
    const { manager, handle, driver, lease } = fixture();
    handle.automaticEviction = "client_detach";
    handle.establishmentSnapshots[0] = { ...snapshot(), backgroundActivity: activity };
    try {
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      expect(acquired.actor.authoritativelySettled).toBe(true);
      expect(acquired.actor.canAutomaticallyEvict).toBe(true);
      expect(acquired.actor.canEvict).toBe(false);
      await expect(manager.runWithRuntimeRetired({ scope, applicationThreadId: binding.applicationThreadId,
        disposition: { kind: "idle" }, detachCoordinatorRuntime: async () => undefined, operation: async () => undefined,
      })).rejects.toThrow();
      expect(handle.close).not.toHaveBeenCalled();
      acquired.release();
      await vi.advanceTimersByTimeAsync(50);
      expect(handle.close).toHaveBeenCalledOnce();
      expect(lease.release).toHaveBeenCalledOnce();
    } finally { await manager.close(); vi.useRealTimers(); }
  });

  it.each(["busy", "expired"] as const)("fences a %s immediate Submit before the native call", async failure => {
    const { manager, handle, driver } = fixture();
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      const allow = vi.fn(() => true);
      expect(acquired.actor.authoritativelySettled).toBe(true);
      if (failure === "busy") handle.emit(0, { type: "run_state_changed", state: "running" }, 0);
      else allow.mockReturnValueOnce(true).mockReturnValueOnce(false);
      await expect(acquired.actor.submit({
        applicationOperationId: "immediate-submit", mutationId: "immediate-submit", reconciliationToken: "immediate-submit",
        source: { kind: "user" }, text: "Submit now", contextExcerpts: [], attachments: [], taskContexts: [],
      }, allow)).rejects.toMatchObject({ category: "invalid_state", crossedSubmissionBoundary: false });
      expect(handle.submit).not.toHaveBeenCalled();
      if (failure === "busy") handle.emit(0, { type: "run_state_changed", state: "idle" }, 1);
      await acquired.actor.captureSnapshotState();
      expect(acquired.actor.authoritativelySettled).toBe(true);
    } finally { acquired.release(); await manager.close(); }
  });

  it("rejects an earlier successful turn when a replacement baseline contains newer work", async () => {
    const { handle, driver, managerOptions } = fixture();
    const initial = snapshot();
    handle.establishmentSnapshots[0] = {
      ...initial,
      orderedBackendTurnIds: ["turn-1", "turn-2"],
      turnsById: { ...initial.turnsById, "turn-2": {
        backendTurnId: "turn-2", status: "completed", endedBy: "agent_settled", orderedBackendItemIds: [],
      } },
    };
    const observed: string[] = [];
    const manager = new ConversationActorManager({
      ...managerOptions,
      observeTurnSettlement(_scope, _id, lookup) {
        const outcome = lookup(projectedTurnId);
        if (outcome) observed.push(outcome);
      },
    });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver }, { idleRelease: "retain" });
    try { expect(observed).toEqual(["superseded"]); }
    finally { acquired.release(); await manager.close(); }
  });

  it("waits through a provider's result and normalized idle until its native session releases", async () => {
    const { handle, driver, managerOptions } = fixture();
    const initial = snapshot("running");
    handle.establishmentSnapshots[0] = initial;
    let selected: string | undefined;
    const observed: string[] = [];
    const manager = new ConversationActorManager({
      ...managerOptions,
      observeTurnSettlement(_scope, _id, lookup) {
        const outcome = selected && lookup(selected);
        if (outcome) observed.push(outcome);
      },
    });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver }, { idleRelease: "retain" });
    try {
      selected = manager.currentInventoryTurn(scope, binding.applicationThreadId);
      expect(selected).toBeTruthy();
      handle.retirementBlocked = true;
      handle.emit(0, { type: "turn_completed", turn: { ...initial.turnsById["turn-1"]!, status: "completed", endedBy: "agent_settled" } }, 0);
      handle.emit(0, { type: "run_state_changed", state: "idle" }, 1);
      await acquired.actor.captureSnapshotState();
      expect(manager.ownsInventoryTurn(scope, binding.applicationThreadId, selected!)).toBe(true);
      expect(observed).toEqual([]);
      // Claude publishes a background-activity event when its independent session idle arrives.
      handle.retirementBlocked = false;
      handle.emit(0, { type: "background_activity_changed", activity: { state: "known", agents: 0, commands: 0, other: 0 } }, 2);
      await acquired.actor.captureSnapshotState();
      expect(observed).toEqual(["completed"]);
      expect(manager.ownsInventoryTurn(scope, binding.applicationThreadId, selected!)).toBe(false);
      expect(manager.hasWorkPreventingSettle(scope, binding.applicationThreadId)).toBe(false);
    } finally { acquired.release(); await manager.close(); }
  });

  it("keeps idle-input conversations alive until authoritative background work clears", async () => {
    const { manager, actorManager, handle, driver } = fixture();
    const settlementBlocked = () => actorManager.hasWorkPreventingSettle(scope, binding.applicationThreadId);
    expect(settlementBlocked()).toBe(false);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    expect(acquired.actor.canEvict).toBe(true);
    expect(settlementBlocked()).toBe(false);
    const activity = { state: "known" as const, agents: 1, commands: 0, other: 0 };
    handle.emit(0, { type: "background_activity_changed", activity }, 0);
    await acquired.actor.captureSnapshotState();
    expect(acquired.actor.timeline.runState).toBe("idle");
    expect(acquired.actor.authoritativelySettled).toBe(true);
    expect(settlementBlocked()).toBe(true);
    expect(acquired.actor.canEvict).toBe(false);
    expect(await acquired.actor.closeIfIdle()).toBe(false);
    handle.emit(0, { type: "background_activity_changed", activity: { ...activity, agents: 0, state: "unknown" } }, 1);
    await acquired.actor.captureSnapshotState();
    expect(acquired.actor.canEvict).toBe(false);
    expect(settlementBlocked()).toBe(true);
    handle.emit(0, { type: "background_activity_changed", activity: { ...activity, agents: 0 } }, 2);
    await acquired.actor.captureSnapshotState();
    handle.retirementBlocked = true;
    expect(acquired.actor.authoritativelySettled).toBe(true);
    expect(settlementBlocked()).toBe(true);
    expect(acquired.actor.canEvict).toBe(false);
    expect(await acquired.actor.closeIfIdle()).toBe(false);
    handle.retirementBlocked = false;
    expect(acquired.actor.canEvict).toBe(true);
    expect(settlementBlocked()).toBe(false);
    acquired.release();
    await manager.close();
  });

  function detachFixture(onBridgeRelease: () => Promise<void> = async () => undefined) {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    Object.assign(current.handle, { retryCloseAfterStop: () => current.handle.close() });
    current.handle.establishmentSnapshots[0] = snapshot("running");
    const target: AcquireConversationActorInput = {
      scope, binding, workspace, opaqueBindingDetail: "opaque", driver: current.driver,
    };
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager,
      targets: { resolve: vi.fn(async () => target) },
      bridge: {
        bind: () => ({
          ready: Promise.resolve(),
          publishAuthoritativeReplacement: vi.fn(),
          release: onBridgeRelease,
        }),
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => ({ publishPending: vi.fn(), release: vi.fn(async () => undefined) }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    return { ...current, coordinator, target };
  }

  it("detaches an active presentation without interrupting or reattaching and fences direct admission", async () => {
    const current = detachFixture();
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    const expected = await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const operation = vi.fn(async () => gate);
    const maintenance = current.coordinator.runWithRuntimeDetached(
      scope, binding.applicationThreadId, expected, operation,
    );
    await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
    expect(current.handle.close).toHaveBeenCalledOnce();
    expect(current.handle.interrupt).not.toHaveBeenCalled();
    expect(current.driver.attach).toHaveBeenCalledOnce();
    let settled = false;
    const reopen = current.manager.acquire(current.target).finally(() => { settled = true; });
    const rejected = expect(reopen).rejects.toMatchObject({ backendCode: "conversation_actor_admission_invalidated" });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await maintenance;
    await rejected;
    expect(current.driver.attach).toHaveBeenCalledOnce();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("explicitly stops an active actor with live execution borrowers and keeps both admission paths fenced", async () => {
    const current = detachFixture();
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    const direct = await current.manager.acquire(current.target);
    let releaseHost!: () => void;
    const hostStopped = new Promise<void>(resolve => { releaseHost = resolve; });
    const originalClose = current.handle.close.getMockImplementation()!;
    current.handle.close.mockImplementation(async () => { await hostStopped; await originalClose(); });
    const stopOwnedResources = vi.fn(async () => {
      expect(current.handle.close).not.toHaveBeenCalled();
      await expect(runtime.actor.usage()).rejects.toMatchObject({ backendCode: "conversation_actor_operation_unavailable", crossedSubmissionBoundary: false });
      releaseHost();
    });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const operation = vi.fn(async () => gate);
    const stopping = current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, operation);
    await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
    expect(runtime.actor.closed).toBe(true);
    expect(current.handle.close).toHaveBeenCalledOnce();
    expect(stopOwnedResources).toHaveBeenCalledOnce();
    expect(current.driver.attach).toHaveBeenCalledOnce();
    const reopen = current.manager.acquire(current.target);
    const rejected = expect(reopen).rejects.toMatchObject({ backendCode: "conversation_actor_admission_invalidated" });
    let coordinatorSettled = false;
    const coordinatorReopen = current.coordinator.acquire(scope, binding.applicationThreadId).finally(() => { coordinatorSettled = true; });
    await Promise.resolve();
    expect(coordinatorSettled).toBe(false);
    finish();
    await stopping;
    await rejected;
    const replacement = await coordinatorReopen;
    expect(replacement.actor).not.toBe(runtime.actor);
    replacement.release();
    runtime.release();
    direct.release();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("keeps explicit Stop fenced when actor cleanup fails even after the host effect succeeds", async () => {
    const current = detachFixture();
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    current.handle.close.mockRejectedValue(new Error("owned lease cleanup unproved"));
    const stopOwnedResources = vi.fn(async () => undefined);
    const operation = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, operation))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(stopOwnedResources).toHaveBeenCalledOnce();
    expect(operation).not.toHaveBeenCalled();
    await expect(current.coordinator.acquire(scope, binding.applicationThreadId)).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(current.manager.acquire(current.target)).rejects.toThrow("Conversation actor retirement could not be proven.");
    runtime.release();
    await current.coordinator.close();
    await expect(current.manager.close()).rejects.toThrow();
  });

  it.each(["handle", "lease"] as const)("recovers failed archive %s cleanup through explicit Stop without admitting concurrent work", async resource => {
    const current = detachFixture();
    current.handle.establishmentSnapshots[0] = snapshot("idle");
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    const cleanup = vi.mocked(resource === "handle" ? current.handle.close : current.lease.release);
    cleanup.mockRejectedValueOnce(new Error("archive cleanup unproven"));
    const archive = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimeRetired(scope, binding.applicationThreadId, archive))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(archive).not.toHaveBeenCalled();
    expect(runtime.actor.closed).toBe(true);
    expect(runtime.actor.replacementSafe).toBe(false);
    await expect(current.manager.acquire(current.target)).rejects.toBeInstanceOf(ConversationActorRetirementUnprovenError);

    let finishStop!: () => void;
    const hostStopped = new Promise<void>(resolve => { finishStop = resolve; });
    const stopOwnedResources = vi.fn(async () => hostStopped);
    const retireLocalRuntime = vi.fn(async () => undefined);
    const stopping = current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, retireLocalRuntime);
    await vi.waitFor(() => expect(stopOwnedResources).toHaveBeenCalledOnce());
    expect(cleanup).toHaveBeenCalledOnce();
    expect(retireLocalRuntime).not.toHaveBeenCalled();
    let reopened = false;
    const reopening = current.coordinator.acquire(scope, binding.applicationThreadId).then(value => { reopened = true; return value; });
    const directReopening = expect(current.manager.acquire(current.target))
      .rejects.toMatchObject({ backendCode: "conversation_actor_admission_invalidated" });
    await Promise.resolve();
    expect(reopened).toBe(false);
    expect(current.driver.attach).toHaveBeenCalledOnce();

    finishStop();
    await stopping;
    await directReopening;
    expect(runtime.actor.replacementSafe).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(resource === "handle" ? current.lease.release : current.handle.close).toHaveBeenCalledOnce();
    expect(retireLocalRuntime).toHaveBeenCalledOnce();
    const replacement = await reopening;
    expect(replacement.actor).not.toBe(runtime.actor);
    expect(current.handle.submit).not.toHaveBeenCalled();
    replacement.release();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("keeps failed recovery Stop fenced until a later attempt proves actor cleanup", async () => {
    const current = detachFixture();
    current.handle.establishmentSnapshots[0] = snapshot("idle");
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    current.handle.close.mockRejectedValueOnce(new Error("archive cleanup unproven"))
      .mockRejectedValueOnce(new Error("stop cleanup still unproven"));
    await expect(current.coordinator.runWithRuntimeRetired(scope, binding.applicationThreadId, async () => undefined))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    const stopOwnedResources = vi.fn(async () => undefined);
    const retireLocalRuntime = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, retireLocalRuntime))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(stopOwnedResources).toHaveBeenCalledOnce();
    expect(retireLocalRuntime).not.toHaveBeenCalled();
    await expect(current.coordinator.acquire(scope, binding.applicationThreadId)).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(current.manager.acquire(current.target)).rejects.toBeInstanceOf(ConversationActorRetirementUnprovenError);
    expect(current.driver.attach).toHaveBeenCalledOnce();
    await current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, retireLocalRuntime);
    expect(current.handle.close).toHaveBeenCalledTimes(3);
    expect(current.lease.release).toHaveBeenCalledOnce();
    expect(retireLocalRuntime).toHaveBeenCalledOnce();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("does not let explicit Stop overtake a still-running archive cleanup", async () => {
    const current = detachFixture();
    current.handle.establishmentSnapshots[0] = snapshot("idle");
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    let finishArchive!: () => void;
    const archiveCleanup = new Promise<void>(resolve => { finishArchive = resolve; });
    current.handle.close.mockImplementationOnce(async () => { await archiveCleanup; throw new Error("archive cleanup unproven"); });
    const archiving = expect(current.coordinator.runWithRuntimeRetired(scope, binding.applicationThreadId, async () => undefined))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await vi.waitFor(() => expect(current.handle.close).toHaveBeenCalledOnce());
    const stopOwnedResources = vi.fn(async () => undefined);
    const stopping = current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, async () => undefined);
    await Promise.resolve();
    await Promise.resolve();
    expect(stopOwnedResources).not.toHaveBeenCalled();
    expect(current.handle.close).toHaveBeenCalledOnce();
    finishArchive();
    await archiving;
    await stopping;
    expect(stopOwnedResources).toHaveBeenCalledOnce();
    expect(current.handle.close).toHaveBeenCalledTimes(2);
    await current.coordinator.close();
    await current.manager.close();
  });

  it.each(["tenantId", "principalId"] as const)("does not recover another %s's failed archive with explicit Stop", async dimension => {
    const current = detachFixture();
    current.handle.establishmentSnapshots[0] = snapshot("idle");
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    current.handle.close.mockRejectedValueOnce(new Error("archive cleanup unproven"));
    await expect(current.coordinator.runWithRuntimeRetired(scope, binding.applicationThreadId, async () => undefined))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await current.coordinator.runWithRuntimesStopped({ ...scope, [dimension]: "other-scope" }, [binding.applicationThreadId], async () => undefined, async () => undefined);
    expect(current.handle.close).toHaveBeenCalledOnce();
    expect(runtime.actor.replacementSafe).toBe(false);
    await expect(current.coordinator.acquire(scope, binding.applicationThreadId)).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(current.manager.acquire(current.target)).rejects.toBeInstanceOf(ConversationActorRetirementUnprovenError);
    await current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], async () => undefined, async () => undefined);
    expect(current.handle.close).toHaveBeenCalledTimes(2);
    await current.coordinator.close();
    await current.manager.close();
  });

  it.each(["coordinator", "manager"] as const)("does not start recovery Stop after %s shutdown while waiting on archive", async owner => {
    const current = detachFixture();
    current.handle.establishmentSnapshots[0] = snapshot("idle");
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    let finishArchive!: () => void;
    const archiveCleanup = new Promise<void>(resolve => { finishArchive = resolve; });
    current.handle.close.mockImplementationOnce(async () => { await archiveCleanup; throw new Error("archive cleanup unproven"); });
    const archiving = expect(current.coordinator.runWithRuntimeRetired(scope, binding.applicationThreadId, async () => undefined))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await vi.waitFor(() => expect(current.handle.close).toHaveBeenCalledOnce());
    const stopOwnedResources = vi.fn(async () => undefined);
    const stopping = owner === "coordinator"
      ? current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, async () => undefined)
      : current.actorManager.runWithRuntimesStopped({ scope, applicationThreadIds: [binding.applicationThreadId], stopOwnedResources,
        detachCoordinatorRuntimes: async () => undefined, retireLocalRuntime: async () => undefined });
    const stopped = expect(stopping).rejects.toThrow(owner === "coordinator" ? "thread_runtime_coordinator_closed" : "conversation_actor_manager_closing");
    const shutdown = owner === "coordinator" ? current.coordinator.close()
      : expect(current.manager.close()).rejects.toThrow();
    finishArchive();
    await archiving;
    await shutdown;
    await stopped;
    expect(stopOwnedResources).not.toHaveBeenCalled();
    expect(current.handle.close).toHaveBeenCalledOnce();
    await current.coordinator.close();
    await expect(current.manager.close()).rejects.toThrow();
  });

  it("does not mistake a failed binding release for proven cleanup during recovery Stop", async () => {
    const release = vi.fn(async () => { throw new Error("bridge cleanup unproven"); });
    const current = detachFixture(release);
    current.handle.establishmentSnapshots[0] = snapshot("idle");
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    await expect(current.coordinator.runWithRuntimeRetired(scope, binding.applicationThreadId, async () => undefined))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    const stopOwnedResources = vi.fn(async () => undefined);
    const retireLocalRuntime = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, retireLocalRuntime))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(stopOwnedResources).toHaveBeenCalledOnce();
    expect(retireLocalRuntime).not.toHaveBeenCalled();
    await expect(current.coordinator.acquire(scope, binding.applicationThreadId)).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, retireLocalRuntime))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(stopOwnedResources).toHaveBeenCalledTimes(2);
    expect(retireLocalRuntime).not.toHaveBeenCalled();
    await expect(current.coordinator.close()).rejects.toBeInstanceOf(AggregateError);
    await current.manager.close();
  });

  it("keeps failed handle cleanup fenced when the backend does not support explicit cleanup retry", async () => {
    const current = detachFixture();
    Reflect.deleteProperty(current.handle, "retryCloseAfterStop");
    current.handle.establishmentSnapshots[0] = snapshot("idle");
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    current.handle.close.mockRejectedValueOnce(new Error("archive cleanup unproven"));
    await expect(current.coordinator.runWithRuntimeRetired(scope, binding.applicationThreadId, async () => undefined))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    const stopOwnedResources = vi.fn(async () => undefined);
    const retireLocalRuntime = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, retireLocalRuntime))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(stopOwnedResources).toHaveBeenCalledOnce();
    expect(current.handle.close).toHaveBeenCalledOnce();
    expect(retireLocalRuntime).not.toHaveBeenCalled();
    await expect(current.coordinator.acquire(scope, binding.applicationThreadId)).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await current.coordinator.close();
    await expect(current.manager.close()).rejects.toThrow();
  });

  it("waits for an actor's in-flight binding disposal before completing explicit Stop", async () => {
    let finishRelease!: () => void;
    const releaseGate = new Promise<void>(resolve => { finishRelease = resolve; });
    const release = vi.fn(async () => releaseGate);
    const current = detachFixture(release);
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    const retireLocalRuntime = vi.fn(async () => undefined);
    const stopping = current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], async () => undefined, retireLocalRuntime);
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(runtime.actor.closed).toBe(true);
    expect(retireLocalRuntime).not.toHaveBeenCalled();
    let reopened = false;
    const reopening = current.coordinator.acquire(scope, binding.applicationThreadId).then(value => { reopened = true; return value; });
    await Promise.resolve();
    expect(reopened).toBe(false);
    finishRelease();
    await stopping;
    expect(retireLocalRuntime).toHaveBeenCalledOnce();
    const replacement = await reopening;
    replacement.release();
    runtime.release();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("rejects queued actor operations that have not reached the provider when explicit Stop begins", async () => {
    const current = detachFixture();
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    let releaseRead!: () => void;
    const pendingRead = new Promise<void>(resolve => { releaseRead = resolve; });
    current.handle.usage.mockClear();
    current.handle.usage.mockImplementationOnce(async () => { await pendingRead; return {}; });
    const active = runtime.actor.usage();
    await vi.waitFor(() => expect(current.handle.usage).toHaveBeenCalledOnce());
    const queued = runtime.actor.perform({ applicationOperationId: "initial-title", action: "rename", title: "Initial title" });
    const rejected = expect(queued).rejects.toMatchObject({ backendCode: "conversation_actor_operation_unavailable", crossedSubmissionBoundary: false });
    await current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], async () => { releaseRead(); }, async () => undefined);
    await active;
    await rejected;
    expect(current.handle.usage).toHaveBeenCalledOnce();
    expect(current.handle.perform).not.toHaveBeenCalled();
    runtime.release();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("retires the closed local owner after a refused host Stop so a fresh actor can attach without replaying work", async () => {
    const current = detachFixture();
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    const failure = new Error("host ownership unknown");
    const freshHandle = new FakeHandle([]);
    const retireLocalRuntime = vi.fn(async () => {
      expect(runtime.actor.closed).toBe(true);
      vi.mocked(current.driver.attach).mockResolvedValue(freshHandle as unknown as ConversationHandle);
    });
    await expect(current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], async () => { throw failure; }, retireLocalRuntime)).rejects.toBe(failure);
    expect(runtime.actor.closed).toBe(true);
    expect(retireLocalRuntime).toHaveBeenCalledOnce();
    expect(current.driver.attach).toHaveBeenCalledOnce();
    const replacement = await current.coordinator.acquire(scope, binding.applicationThreadId);
    expect(replacement.actor).not.toBe(runtime.actor);
    expect(current.driver.attach).toHaveBeenCalledTimes(2);
    expect(current.handle.submit).not.toHaveBeenCalled();
    expect(freshHandle.submit).not.toHaveBeenCalled();
    replacement.release();
    runtime.release();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("retains cleanup fences if local module retirement fails after a refused host Stop", async () => {
    const current = detachFixture();
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    await expect(current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId],
      async () => { throw new Error("host command rejected"); }, async () => { throw new Error("local module still owns resources"); }))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(current.coordinator.acquire(scope, binding.applicationThreadId)).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(current.manager.acquire(current.target)).rejects.toThrow("Conversation actor retirement could not be proven.");
    runtime.release();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("lets host Stop release an in-flight actor establishment before removing the backend", async () => {
    const current = detachFixture();
    let releaseAttachment!: () => void;
    const attachment = new Promise<void>(resolve => { releaseAttachment = resolve; });
    vi.mocked(current.driver.attach).mockImplementation(async () => {
      await attachment;
      return current.handle as unknown as ConversationHandle;
    });
    const acquiring = current.coordinator.acquire(scope, binding.applicationThreadId);
    const rejected = expect(acquiring).rejects.toThrow();
    await vi.waitFor(() => expect(current.driver.attach).toHaveBeenCalledOnce());
    const stopOwnedResources = vi.fn(async () => { releaseAttachment(); });
    const operation = vi.fn(async () => undefined);
    await current.coordinator.runWithRuntimesStopped(scope, [binding.applicationThreadId], stopOwnedResources, operation);
    await rejected;
    expect(current.handle.close).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledOnce();
    expect(await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId)).toBeUndefined();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("checks active turn evidence after coordinator cleanup at the actual actor close", async () => {
    const current = detachFixture(async () => {
      current.handle.emit(0, {
        type: "turn_started",
        turn: { backendTurnId: "new-turn", status: "in_progress", orderedBackendItemIds: [] },
      });
      current.handle.emit(0, {
        type: "run_state_changed", state: "running", activeBackendTurnId: "new-turn",
      }, 1);
    });
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    const expected = await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
    const operation = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimeDetached(
      scope, binding.applicationThreadId, expected, operation,
    )).rejects.toBeInstanceOf(ThreadRuntimeMaintenanceStaleError);
    expect(operation).not.toHaveBeenCalled();
    expect(current.handle.close).not.toHaveBeenCalled();
    await current.coordinator.close();
    await current.manager.close();
  });

  it.each(["generation", "activeTurnId"] as const)("rejects stale %s evidence before detaching coordinator bindings", async (field) => {
    const cleanup = vi.fn(async () => undefined);
    const current = detachFixture(cleanup);
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    const expected = await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
    const operation = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimeDetached(
      scope, binding.applicationThreadId, { ...expected!, [field]: "stale" }, operation,
    )).rejects.toBeInstanceOf(ThreadRuntimeMaintenanceStaleError);
    expect(operation).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(current.handle.close).not.toHaveBeenCalled();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("keeps a subscribed presentation resident without borrowing execution or blocking explicit detach", async () => {
    vi.useFakeTimers();
    const current = detachFixture();
    current.handle.establishmentSnapshots[0] = snapshot("idle");
    try {
      const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
      const stream = runtime.hub.subscribe(() => undefined);
      runtime.release();
      await vi.advanceTimersByTimeAsync(60_001);
      expect(current.handle.close).not.toHaveBeenCalled();
      expect(runtime.hub.subscriberCount).toBe(1);
      const expected = await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
      const operation = vi.fn(async () => undefined);
      await current.coordinator.runWithRuntimeDetached(scope, binding.applicationThreadId, expected, operation);
      expect(operation).toHaveBeenCalledOnce();
      expect(current.handle.close).toHaveBeenCalledOnce();
      stream.close();
    } finally {
      await current.coordinator.close();
      await current.manager.close();
      vi.useRealTimers();
    }
  });

  it.each(["coordinator", "direct"] as const)("refuses explicit detach while a %s borrower holds the actor", async (borrower) => {
    const current = detachFixture();
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    const direct = borrower === "direct" ? await current.manager.acquire(current.target) : undefined;
    if (direct) runtime.release();
    const expected = await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
    const operation = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimeDetached(
      scope, binding.applicationThreadId, expected, operation,
    )).rejects.toBeInstanceOf(ThreadRuntimeNotIdleError);
    expect(operation).not.toHaveBeenCalled();
    expect(current.handle.close).not.toHaveBeenCalled();
    direct?.release();
    runtime.release();
    await current.coordinator.close();
    await current.manager.close();
  });

  it("retains both rejected fences when explicit detach cannot prove handle cleanup", async () => {
    const current = detachFixture();
    const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
    runtime.release();
    const expected = await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
    current.handle.close.mockRejectedValue(new Error("remote_detach_unproven"));
    const operation = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimeDetached(
      scope, binding.applicationThreadId, expected, operation,
    )).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(operation).not.toHaveBeenCalled();
    await expect(current.coordinator.acquire(scope, binding.applicationThreadId))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(current.manager.acquire(current.target))
      .rejects.toMatchObject({ name: "ConversationActorRetirementUnprovenError" });
    expect(current.driver.attach).toHaveBeenCalledOnce();
    await current.coordinator.close();
    await expect(current.manager.close()).rejects.toBeInstanceOf(AggregateError);
  });

  it("persists original structured input before submitting one common Task text block", async () => {
    const prepare = vi.fn();
    const deliveryInputSnapshots = {
      prepare,
      find: vi.fn(() => undefined),
    } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(
      undefined,
      undefined,
      10,
      deliveryInputSnapshots,
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const task = {
      id: "8af900ae-8495-48f7-9d3f-9e322892ada1",
      scope: { kind: "global" as const },
      title: "Fix history",
      details: "Keep the submitted image visible.",
      pinned: false,
      files: [],
      completedAt: null,
      revision: 3,
      createdAt: "2026-08-16T10:00:00.000Z",
      updatedAt: "2026-08-16T11:00:00.000Z",
    };

    await acquired.actor.submit({
      applicationOperationId: "operation-common-task",
      mutationId: "mutation-common-task",
      source: { kind: "user" },
      reconciliationToken: "reconciliation-common-task",
      text: "Please do this",
      contextExcerpts: [],
      taskContexts: [task],
      attachments: [],
    });

    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledWith(
      scope,
      binding.applicationThreadId,
      expect.objectContaining({
        applicationOperationId: "operation-common-task",
        text: "Please do this",
        selectedSkillId: null,
        taskContexts: [task],
        attachments: [],
      }),
    );
    const submitted = handle.submit.mock.calls[0]?.[0];
    expect(submitted?.taskContexts).toEqual([]);
    expect(submitted?.text).toContain("Sedes Tasks selected for this message:");
    expect(submitted?.text).toMatch(/\n\nPlease do this$/u);
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(
      handle.submit.mock.invocationCallOrder[0]!,
    );

    acquired.release();
    await manager.close();
  });

  it("persists callback origin but never exposes it to the backend", async () => {
    const prepare = vi.fn();
    const deliveryInputSnapshots = {
      prepare,
      find: vi.fn(() => undefined),
    } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(
      undefined,
      undefined,
      10,
      deliveryInputSnapshots,
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const inputOrigin = {
      kind: "agent_result" as const,
      callbackId: "54aa581b-1ca0-4bc9-9249-a528dfe0118b",
      sourceThreadId: "worker-thread",
      sourceThreadLabel: { text: "Worker" },
    };

    await acquired.actor.submit({
      applicationOperationId: "callback-operation",
      mutationId: "callback-operation",
      source: { kind: "user" },
      reconciliationToken: "callback-operation",
      text: "Agent result from Worker (completed):\n\nDone",
      contextExcerpts: [],
      taskContexts: [],
      attachments: [],
      inputOrigin,
    });

    expect(prepare).toHaveBeenCalledWith(
      scope,
      binding.applicationThreadId,
      expect.objectContaining({ origin: inputOrigin }),
    );
    expect(handle.submit).toHaveBeenCalledWith(
      expect.not.objectContaining({ inputOrigin: expect.anything() }),
    );

    acquired.release();
    await manager.close();
  });

  it("persists and commonly renders structured Task input before Steer", async () => {
    const prepare = vi.fn();
    const deliveryInputSnapshots = {
      prepare,
      find: vi.fn(() => undefined),
    } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(
      undefined,
      undefined,
      10,
      deliveryInputSnapshots,
    );
    handle.establishmentSnapshots[0] = snapshot("running");
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const task = {
      id: "8af900ae-8495-48f7-9d3f-9e322892ada1",
      scope: { kind: "global" as const },
      title: "Steer work",
      details: "Apply while running.",
      pinned: false,
      files: [],
      completedAt: null,
      revision: 1,
      createdAt: "2026-08-16T10:00:00.000Z",
      updatedAt: "2026-08-16T11:00:00.000Z",
    };

    await acquired.actor.steer({
      applicationOperationId: "operation-common-steer",
      mutationId: "mutation-common-steer",
      reconciliationToken: "reconciliation-common-steer",
      target: { kind: "turn", turnId: acquired.actor.timeline.activeTurnId! },
      text: "Continue with this",
      contextExcerpts: [],
      taskContexts: [task],
      attachments: [],
    });

    expect(prepare).toHaveBeenCalledWith(
      scope,
      binding.applicationThreadId,
      expect.objectContaining({
        applicationOperationId: "operation-common-steer",
        text: "Continue with this",
        taskContexts: [task],
      }),
    );
    const steered = handle.steer.mock.calls[0]?.[0];
    expect(steered?.taskContexts).toEqual([]);
    expect(steered?.text).toContain("Sedes Tasks selected for this message:");
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(
      handle.steer.mock.invocationCallOrder[0]!,
    );

    acquired.release();
    await manager.close();
  });

  it("fails snapshot preparation before crossing the provider boundary", async () => {
    const remove = vi.fn(() => true);
    const deliveryInputSnapshots = {
      prepare: vi.fn(() => {
        throw new Error("database unavailable");
      }),
      find: vi.fn(() => undefined),
      remove,
    } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(
      undefined,
      undefined,
      10,
      deliveryInputSnapshots,
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    const failure = await acquired.actor
      .submit({
        applicationOperationId: "operation-prepare-failure",
        mutationId: "mutation-prepare-failure",
        source: { kind: "user" },
        reconciliationToken: "reconciliation-prepare-failure",
        text: "Hello",
        contextExcerpts: [],
        taskContexts: [],
        attachments: [],
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BackendError);
    expect(failure).toMatchObject({
      retryable: false,
      crossedSubmissionBoundary: false,
      safeMessage: "The application delivery input could not be prepared.",
    });
    expect(handle.submit).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    acquired.release();
    await manager.close();
  });

  it("removes a prepared snapshot after a pre-boundary backend rejection", async () => {
    const remove = vi.fn(() => true);
    const deliveryInputSnapshots = {
      prepare: vi.fn(),
      find: vi.fn(() => undefined),
      remove,
    } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(
      undefined,
      undefined,
      10,
      deliveryInputSnapshots,
    );
    handle.submit.mockRejectedValueOnce(
      new BackendError({
        category: "rejected",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "The provider rejected the input before delivery.",
      }),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    await expect(
      acquired.actor.submit({
        applicationOperationId: "pre-boundary-rejection",
        mutationId: "pre-boundary-rejection",
        source: { kind: "user" },
        reconciliationToken: "pre-boundary-rejection",
        text: "Hello",
        contextExcerpts: [],
        taskContexts: [],
        attachments: [],
      }),
    ).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(
      scope,
      binding.applicationThreadId,
      "pre-boundary-rejection",
    );

    acquired.release();
    await manager.close();
  });

  it("preserves a Steer rejection when snapshot cleanup fails", async () => {
    const remove = vi.fn(() => {
      throw new Error("snapshot delete failed");
    });
    const deliveryInputSnapshots = {
      prepare: vi.fn(),
      find: vi.fn(() => undefined),
      remove,
    } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(
      undefined,
      undefined,
      10,
      deliveryInputSnapshots,
    );
    handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    const rejection = new BackendError({
      category: "invalid_state",
      retryable: false,
      crossedSubmissionBoundary: false,
      safeMessage: "The targeted turn is no longer active.",
      backendCode: "test_steer_target_unavailable",
      steerRejectionReason: "target_no_longer_active",
    });
    handle.steer.mockRejectedValueOnce(rejection);
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const activeTurnId = acquired.actor.timeline.activeTurnId;
    if (!activeTurnId) throw new Error("missing active turn");

    const failure = await acquired.actor
      .steer({
        applicationOperationId: "cleanup-failed-steer",
        mutationId: "cleanup-failed-steer",
        reconciliationToken: "cleanup-failed-steer",
        target: { kind: "turn", turnId: activeTurnId },
        text: "Continue",
        contextExcerpts: [],
        taskContexts: [],
        attachments: [],
      })
      .catch((error: unknown) => error);

    expect(failure).toBe(rejection);
    expect(failure).toMatchObject({
      retryable: false,
      steerRejectionReason: "target_no_longer_active",
    });
    expect(remove).toHaveBeenCalledWith(
      scope,
      binding.applicationThreadId,
      "cleanup-failed-steer",
    );

    acquired.release();
    await manager.close();
  });

  it("replaces an actor that was closed outside manager eviction", async () => {
    const { driver, manager } = fixture();
    const input = {
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    };
    const first = await manager.acquire(input, { idleRelease: "evict" });
    const closed = vi.fn();
    first.actor.onClosed(closed);

    await first.actor.close();
    expect(closed).toHaveBeenCalledOnce();
    first.release();
    const second = await manager.acquire(input, { idleRelease: "evict" });

    expect(second.actor).not.toBe(first.actor);
    expect(driver.attach).toHaveBeenCalledTimes(2);
    second.release();
    await manager.close();
  });

  it("replaces a provider-fenced handle instead of returning it from the actor cache", async () => {
    const { closeOrder, driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    const input = {
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    };
    const first = await manager.acquire(input, { idleRelease: "retain" });
    const replacementHandle = new FakeHandle(closeOrder);
    vi.mocked(driver.attach).mockResolvedValueOnce(
      replacementHandle as unknown as ConversationHandle,
    );

    handle.emit(0, {
      type: "resnapshot_required",
      reason: "provider_handle_closed",
    });
    await vi.waitFor(() => expect(first.actor.replacementRequired).toBe(true));
    expect(first.actor.canEvict).toBe(true);

    const reopened = await manager.acquire(input, { idleRelease: "retain" });
    expect(reopened.actor).not.toBe(first.actor);
    expect(driver.attach).toHaveBeenCalledTimes(2);
    expect(handle.establishCount).toBe(1);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(replacementHandle.establishCount).toBe(1);

    first.release();
    reopened.release();
    await manager.close();
  });

  it("aborts deferred projection capture and replaces a closed provider handle", async () => {
    const { closeOrder, driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    const input = {
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    };
    const first = await manager.acquire(input, { idleRelease: "retain" });
    let replacementStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      replacementStarted = resolve;
    });
    let replacementSignal: AbortSignal | undefined;
    vi.spyOn(handle, "establishProjection").mockImplementationOnce(
      async (establishmentInput) => {
        replacementSignal = establishmentInput.signal;
        replacementStarted();
        return await new Promise<EstablishedBackendProjection>(
          (_resolve, reject) => {
            const abort = () => reject(establishmentInput.signal.reason);
            if (establishmentInput.signal.aborted) abort();
            else {
              establishmentInput.signal.addEventListener("abort", abort, {
                once: true,
              });
            }
          },
        );
      },
    );

    handle.emit(0, {
      type: "resnapshot_required",
      reason: "contradictory_state",
    });
    await started;
    expect(handle.establishmentListeners[0]).toBeUndefined();
    expect(handle.rawListeners.size).toBe(1);

    handle.emit(0, {
      type: "resnapshot_required",
      reason: "provider_handle_closed",
    });
    expect(first.actor.replacementRequired).toBe(true);
    expect(replacementSignal?.aborted).toBe(true);

    const replacementHandle = new FakeHandle(closeOrder);
    vi.mocked(driver.attach).mockResolvedValueOnce(
      replacementHandle as unknown as ConversationHandle,
    );
    const reopened = await manager.acquire(input, { idleRelease: "retain" });

    expect(reopened.actor).not.toBe(first.actor);
    expect(driver.attach).toHaveBeenCalledTimes(2);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(replacementHandle.establishCount).toBe(1);

    first.release();
    reopened.release();
    await manager.close();
  });

  it("accepts zero retention and rejects values beyond the timer ceiling", () => {
    expect(() => fixture(undefined, undefined, 0)).not.toThrow();
    expect(() => fixture(undefined, undefined, 2_147_483_647)).not.toThrow();
    expect(() => fixture(undefined, undefined, 2_147_483_648)).toThrow(
      "conversation_retention_milliseconds_invalid",
    );
  });

  it("accepts the runtime budget bounds and rejects values outside them", () => {
    expect(() => fixture(undefined, undefined, 10, undefined, 2)).not.toThrow();
    expect(() =>
      fixture(undefined, undefined, 10, undefined, 64),
    ).not.toThrow();
    expect(() => fixture(undefined, undefined, 10, undefined, 1)).toThrow(
      "conversation_runtime_budget_invalid",
    );
    expect(() => fixture(undefined, undefined, 10, undefined, 65)).toThrow(
      "conversation_runtime_budget_invalid",
    );
  });

  it("applies the runtime budget independently to each execution environment", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const handles = [
      current.handle,
      new FakeHandle([]),
      new FakeHandle([]),
      new FakeHandle([]),
      new FakeHandle([]),
      new FakeHandle([]),
    ];
    vi.mocked(current.driver.attach)
      .mockResolvedValueOnce(handles[0] as unknown as ConversationHandle)
      .mockResolvedValueOnce(handles[1] as unknown as ConversationHandle)
      .mockResolvedValueOnce(handles[2] as unknown as ConversationHandle)
      .mockResolvedValueOnce(handles[3] as unknown as ConversationHandle)
      .mockResolvedValueOnce(handles[4] as unknown as ConversationHandle)
      .mockResolvedValueOnce(handles[5] as unknown as ConversationHandle);
    const target = (
      threadId: string,
      executionEnvironmentId: string,
    ): AcquireConversationActorInput => ({
      scope,
      binding: {
        ...binding,
        applicationThreadId: threadId,
        executionEnvironmentId,
        backendConversationId: `native-${threadId}`,
      },
      workspace: {
        ...workspace,
        canonicalPath: `/workspace-${executionEnvironmentId}`,
        summary: {
          ...workspace.summary,
          id: `workspace-${executionEnvironmentId}`,
          environmentId: executionEnvironmentId,
        },
      },
      opaqueBindingDetail: `opaque-${threadId}`,
      driver: current.driver,
    });

    const local = await Promise.all([
      current.manager.acquire(target("thread-local-1", "environment-local")),
      current.manager.acquire(target("thread-local-2", "environment-local")),
    ]);
    const remoteOne = await Promise.all([
      current.manager.acquire(target("thread-remote-1-1", "environment-ssh-1")),
      current.manager.acquire(target("thread-remote-1-2", "environment-ssh-1")),
    ]);
    const remoteTwo = await Promise.all([
      current.manager.acquire(target("thread-remote-2-1", "environment-ssh-2")),
      current.manager.acquire(target("thread-remote-2-2", "environment-ssh-2")),
    ]);

    await expect(
      current.manager.acquire(target("thread-local-3", "environment-local")),
    ).rejects.toMatchObject({
      category: "overloaded",
      backendCode: "conversation_runtime_budget_reached",
    });
    expect(current.driver.attach).toHaveBeenCalledTimes(6);
    for (const acquired of [...local, ...remoteOne, ...remoteTwo]) {
      acquired.release();
    }
    await current.manager.close();
  });

  it("keeps equal environment IDs isolated across principal ownership scopes", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const handles = [current.handle, new FakeHandle([]), new FakeHandle([])];
    vi.mocked(current.driver.attach)
      .mockResolvedValueOnce(handles[0] as unknown as ConversationHandle)
      .mockResolvedValueOnce(handles[1] as unknown as ConversationHandle)
      .mockResolvedValueOnce(handles[2] as unknown as ConversationHandle);
    const target = (
      threadId: string,
      principalId: string,
    ): AcquireConversationActorInput => {
      const targetScope = { ...scope, principalId };
      return {
        scope: targetScope,
        binding: {
          ...binding,
          ownerPrincipalId: principalId,
          applicationThreadId: threadId,
          executionEnvironmentId: "shared-environment-id",
          backendConversationId: `native-${threadId}`,
        },
        workspace: {
          ...workspace,
          summary: {
            ...workspace.summary,
            id: "shared-workspace-id",
            environmentId: "shared-environment-id",
          },
        },
        opaqueBindingDetail: `opaque-${threadId}`,
        driver: current.driver,
      };
    };

    const firstPrincipal = await Promise.all([
      current.manager.acquire(target("thread-principal-a-1", "principal-a")),
      current.manager.acquire(target("thread-principal-a-2", "principal-a")),
    ]);
    const otherPrincipal = await current.manager.acquire(
      target("thread-principal-b-1", "principal-b"),
    );

    await expect(
      current.manager.acquire(target("thread-principal-a-3", "principal-a")),
    ).rejects.toMatchObject({
      category: "overloaded",
      backendCode: "conversation_runtime_budget_reached",
    });
    expect(current.driver.attach).toHaveBeenCalledTimes(3);

    for (const acquired of firstPrincipal) acquired.release();
    otherPrincipal.release();
    await current.manager.close();
  });

  it("never evicts an older idle runtime from another execution environment", async () => {
    vi.useFakeTimers();
    try {
      const current = fixture(undefined, undefined, 60_000, undefined, 2);
      const environmentBOldest = current.handle;
      const environmentAOldest = new FakeHandle([]);
      const environmentANewer = new FakeHandle([]);
      const environmentAAdmitted = new FakeHandle([]);
      vi.mocked(current.driver.attach)
        .mockResolvedValueOnce(
          environmentBOldest as unknown as ConversationHandle,
        )
        .mockResolvedValueOnce(
          environmentAOldest as unknown as ConversationHandle,
        )
        .mockResolvedValueOnce(
          environmentANewer as unknown as ConversationHandle,
        )
        .mockResolvedValueOnce(
          environmentAAdmitted as unknown as ConversationHandle,
        );
      const target = (
        threadId: string,
        executionEnvironmentId: string,
      ): AcquireConversationActorInput => ({
        scope,
        binding: {
          ...binding,
          applicationThreadId: threadId,
          executionEnvironmentId,
          backendConversationId: `native-${threadId}`,
        },
        workspace: {
          ...workspace,
          canonicalPath: `/workspace-${executionEnvironmentId}`,
          summary: {
            ...workspace.summary,
            id: `workspace-${executionEnvironmentId}`,
            environmentId: executionEnvironmentId,
          },
        },
        opaqueBindingDetail: `opaque-${threadId}`,
        driver: current.driver,
      });

      const oldestElsewhere = await current.manager.acquire(
        target("thread-b-oldest", "environment-b"),
      );
      oldestElsewhere.release();
      await vi.advanceTimersByTimeAsync(1);
      const oldestEligible = await current.manager.acquire(
        target("thread-a-oldest", "environment-a"),
      );
      oldestEligible.release();
      await vi.advanceTimersByTimeAsync(1);
      const newerEligible = await current.manager.acquire(
        target("thread-a-newer", "environment-a"),
      );
      newerEligible.release();

      const admitted = await current.manager.acquire(
        target("thread-a-admitted", "environment-a"),
      );
      expect(environmentBOldest.close).not.toHaveBeenCalled();
      expect(environmentAOldest.close).toHaveBeenCalledOnce();
      expect(environmentANewer.close).not.toHaveBeenCalled();

      admitted.release();
      await current.manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts the oldest retained idle actor before admitting another runtime", async () => {
    vi.useFakeTimers();
    try {
      const current = fixture(undefined, undefined, 60_000, undefined, 2);
      const secondHandle = new FakeHandle([]);
      const thirdHandle = new FakeHandle([]);
      vi.mocked(current.driver.attach)
        .mockResolvedValueOnce(current.handle as unknown as ConversationHandle)
        .mockResolvedValueOnce(secondHandle as unknown as ConversationHandle)
        .mockResolvedValueOnce(thirdHandle as unknown as ConversationHandle);
      const input = (threadId: string): AcquireConversationActorInput => ({
        scope,
        binding: {
          ...binding,
          applicationThreadId: threadId,
          backendConversationId: `native-${threadId}`,
        },
        workspace,
        opaqueBindingDetail: `opaque-${threadId}`,
        driver: current.driver,
      });

      const first = await current.manager.acquire(input("thread-1"));
      first.release();
      await vi.advanceTimersByTimeAsync(1);
      const second = await current.manager.acquire(input("thread-2"));
      second.release();

      const third = await current.manager.acquire(input("thread-3"));
      expect(current.handle.close).toHaveBeenCalledOnce();
      expect(secondHandle.close).not.toHaveBeenCalled();
      expect(current.driver.attach).toHaveBeenCalledTimes(3);

      third.release();
      await current.manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects generically only when every runtime slot is borrowed", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const secondHandle = new FakeHandle([]);
    vi.mocked(current.driver.attach)
      .mockResolvedValueOnce(current.handle as unknown as ConversationHandle)
      .mockResolvedValueOnce(secondHandle as unknown as ConversationHandle);
    const input = (threadId: string): AcquireConversationActorInput => ({
      scope,
      binding: {
        ...binding,
        applicationThreadId: threadId,
        backendConversationId: `native-${threadId}`,
      },
      workspace,
      opaqueBindingDetail: `opaque-${threadId}`,
      driver: current.driver,
    });
    const first = await current.manager.acquire(input("thread-1"));
    const second = await current.manager.acquire(input("thread-2"));

    await expect(
      current.manager.acquire(input("thread-3")),
    ).rejects.toMatchObject({
      category: "overloaded",
      retryable: true,
      backendCode: "conversation_runtime_budget_reached",
    });
    expect(current.driver.attach).toHaveBeenCalledTimes(2);

    first.release();
    second.release();
    await current.manager.close();
  });

  it("reclaims the oldest idle coordinator-owned runtime under pressure", async () => {
    vi.useFakeTimers();
    try {
      const current = fixture(undefined, undefined, 60_000, undefined, 2);
      const secondHandle = new FakeHandle([]);
      const thirdHandle = new FakeHandle([]);
      vi.mocked(current.driver.attach)
        .mockResolvedValueOnce(current.handle as unknown as ConversationHandle)
        .mockResolvedValueOnce(secondHandle as unknown as ConversationHandle)
        .mockResolvedValueOnce(thirdHandle as unknown as ConversationHandle);
      const bridgeReleases = [
        vi.fn(async () => undefined),
        vi.fn(async () => undefined),
        vi.fn(async () => undefined),
      ];
      let bridgeIndex = 0;
      const coordinator = new ThreadRuntimeCoordinator({
        actors: current.actorManager,
        targets: {
          resolve: vi.fn(async (_scope, threadId) => ({
            scope,
            binding: {
              ...binding,
              applicationThreadId: threadId,
              backendConversationId: `native-${threadId}`,
            },
            workspace,
            opaqueBindingDetail: `opaque-${threadId}`,
            driver: current.driver,
          })),
        },
        bridge: {
          bind: () => ({
            ready: Promise.resolve(),
            publishAuthoritativeReplacement: vi.fn(),
            release: bridgeReleases[bridgeIndex++]!,
          }),
        } as unknown as ConversationEventBridge,
        interactions: {
          bind: () => ({
            publishPending: vi.fn(),
            release: vi.fn(async () => undefined),
          }),
        } as never,
        hubs: new ScopedThreadEventHubRegistry(),
        retentionMilliseconds: 60_000,
      });
      current.actorManager.bindPressureReclaimer((request) =>
        coordinator.tryReclaimOldestIdleRuntime(request),
      );

      const first = await coordinator.acquire(scope, "thread-1");
      first.release();
      await vi.advanceTimersByTimeAsync(1);
      const second = await coordinator.acquire(scope, "thread-2");
      second.release();
      const third = await coordinator.acquire(scope, "thread-3");

      expect(current.handle.close).toHaveBeenCalledOnce();
      expect(secondHandle.close).not.toHaveBeenCalled();
      expect(bridgeReleases[0]).toHaveBeenCalledOnce();
      expect(current.driver.attach).toHaveBeenCalledTimes(3);

      third.release();
      await coordinator.close();
      await current.manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not pressure-close a coordinator actor held by a direct borrower", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const secondHandle = new FakeHandle([]);
    vi.mocked(current.driver.attach)
      .mockResolvedValueOnce(current.handle as unknown as ConversationHandle)
      .mockResolvedValueOnce(secondHandle as unknown as ConversationHandle);
    const target = (threadId: string): AcquireConversationActorInput => ({
      scope,
      binding: {
        ...binding,
        applicationThreadId: threadId,
        backendConversationId: `native-${threadId}`,
      },
      workspace,
      opaqueBindingDetail: `opaque-${threadId}`,
      driver: current.driver,
    });
    const bridgeRelease = vi.fn(async () => undefined);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager,
      targets: { resolve: vi.fn(async (_scope, threadId) => target(threadId)) },
      bridge: {
        bind: () => ({
          ready: Promise.resolve(),
          publishAuthoritativeReplacement: vi.fn(),
          release: bridgeRelease,
        }),
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => ({
          publishPending: vi.fn(),
          release: vi.fn(async () => undefined),
        }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    current.actorManager.bindPressureReclaimer((request) =>
      coordinator.tryReclaimOldestIdleRuntime(request),
    );

    const coordinatorOwner = await coordinator.acquire(scope, "thread-shared");
    coordinatorOwner.release();
    const directBorrower = await current.manager.acquire(
      target("thread-shared"),
    );
    const otherBorrower = await current.manager.acquire(target("thread-other"));

    await expect(
      current.manager.acquire(target("thread-blocked")),
    ).rejects.toMatchObject({
      category: "overloaded",
      backendCode: "conversation_runtime_budget_reached",
    });
    expect(bridgeRelease).toHaveBeenCalledOnce();
    expect(current.handle.close).not.toHaveBeenCalled();
    await expect(
      directBorrower.actor.ensureProjectionCurrent(),
    ).resolves.toBeUndefined();

    directBorrower.release();
    otherBorrower.release();
    await coordinator.close();
    await current.manager.close();
  });

  it("does not poison actor shutdown while a pressure owner release is in flight", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const secondHandle = new FakeHandle([]);
    const thirdHandle = new FakeHandle([]);
    vi.mocked(current.driver.attach)
      .mockResolvedValueOnce(current.handle as unknown as ConversationHandle)
      .mockResolvedValueOnce(secondHandle as unknown as ConversationHandle)
      .mockResolvedValueOnce(thirdHandle as unknown as ConversationHandle);
    const target = (threadId: string): AcquireConversationActorInput => ({
      scope,
      binding: {
        ...binding,
        applicationThreadId: threadId,
        backendConversationId: `native-${threadId}`,
      },
      workspace,
      opaqueBindingDetail: `opaque-${threadId}`,
      driver: current.driver,
    });
    let releaseBridge!: () => void;
    const bridgeGate = new Promise<void>((resolve) => {
      releaseBridge = resolve;
    });
    const bridgeRelease = vi.fn(async () => bridgeGate);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager,
      targets: { resolve: vi.fn(async (_scope, threadId) => target(threadId)) },
      bridge: {
        bind: () => ({
          ready: Promise.resolve(),
          publishAuthoritativeReplacement: vi.fn(),
          release: bridgeRelease,
        }),
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => ({
          publishPending: vi.fn(),
          release: vi.fn(async () => undefined),
        }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    current.actorManager.bindPressureReclaimer((request) =>
      coordinator.tryReclaimOldestIdleRuntime(request),
    );
    const retained = await coordinator.acquire(scope, "thread-shutdown-old");
    retained.release();
    const borrowed = await current.manager.acquire(
      target("thread-shutdown-other"),
    );
    const admitting = current.manager.acquire(target("thread-shutdown-new"));
    await vi.waitFor(() => expect(bridgeRelease).toHaveBeenCalledOnce());

    await coordinator.closeForShutdown();
    releaseBridge();
    const admitted = await admitting;
    expect(current.handle.close).toHaveBeenCalledOnce();

    admitted.release();
    borrowed.release();
    await expect(current.manager.close()).resolves.toBeUndefined();
  });

  it("invalidates a direct actor admission that waited across retired maintenance", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    vi.mocked(current.driver.attach).mockResolvedValueOnce(
      current.handle as unknown as ConversationHandle,
    );
    const target = (threadId: string): AcquireConversationActorInput => ({
      scope,
      binding: {
        ...binding,
        applicationThreadId: threadId,
        backendConversationId: `native-${threadId}`,
      },
      workspace,
      opaqueBindingDetail: `opaque-${threadId}`,
      driver: current.driver,
    });
    const bridgeRelease = vi.fn(async () => undefined);
    const interactionRelease = vi.fn(async () => undefined);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager,
      targets: { resolve: vi.fn(async (_scope, threadId) => target(threadId)) },
      bridge: {
        bind: () => ({
          ready: Promise.resolve(),
          publishAuthoritativeReplacement: vi.fn(),
          release: bridgeRelease,
        }),
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => ({
          publishPending: vi.fn(),
          release: interactionRelease,
        }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    const runtime = await coordinator.acquire(scope, "thread-archive-fence");
    runtime.release();
    let releaseOperation!: () => void;
    const operationGate = new Promise<void>((resolve) => {
      releaseOperation = resolve;
    });
    let operationStarted = false;
    const maintenance = coordinator.runWithRuntimeRetired(
      scope,
      "thread-archive-fence",
      async () => {
        operationStarted = true;
        await operationGate;
      },
    );
    await vi.waitFor(() => expect(operationStarted).toBe(true));

    let completed = false;
    const directReopen = current.manager
      .acquire(target("thread-archive-fence"))
      .finally(() => {
        completed = true;
      });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(current.driver.attach).toHaveBeenCalledOnce();

    releaseOperation();
    await maintenance;
    expect(bridgeRelease).toHaveBeenCalledOnce();
    expect(interactionRelease).toHaveBeenCalledOnce();
    await expect(directReopen).rejects.toMatchObject({
      category: "unavailable",
      retryable: true,
      backendCode: "conversation_actor_admission_invalidated",
    });
    expect(completed).toBe(true);
    expect(current.driver.attach).toHaveBeenCalledOnce();

    await coordinator.close();
    await current.manager.close();
  });

  it.each(["idle", "running", "background", "unacknowledged"] as const)(
    "rechecks %s state after draining an in-flight snapshot read for archive",
    async (state) => {
      const current = detachFixture();
      current.handle.establishmentSnapshots[0] = snapshot();
      const runtime = await current.coordinator.acquire(scope, binding.applicationThreadId);
      runtime.release();
      let finishRead!: () => void;
      const readGate = new Promise<void>((resolve) => { finishRead = resolve; });
      const capture = runtime.actor.captureSnapshotState.bind(runtime.actor);
      const captureSpy = vi.spyOn(runtime.actor, "captureSnapshotState").mockImplementationOnce(async () => {
        await readGate;
        return capture();
      });
      const reader = new ActorBackedThreadApplicationConversationReader({
        actors: current.actorManager,
        targets: { resolve: async () => current.target },
      });
      const reading = reader.capture(scope, binding.applicationThreadId);
      await vi.waitFor(() => expect(captureSpy).toHaveBeenCalledOnce());
      const operation = vi.fn(async () => "archived");
      const retiring = current.coordinator.runWithRuntimeRetired(
        scope, binding.applicationThreadId, operation,
      );
      const outcome = retiring.catch((error: unknown) => error);
      // Let retirement reach the held read, without releasing it in the same
      // microtask as the maintenance fence is installed.
      await new Promise((resolve) => setImmediate(resolve));
      expect(operation).not.toHaveBeenCalled();
      expect(current.handle.close).not.toHaveBeenCalled();
      let reopenSettled = false;
      const reopen = current.manager.acquire(current.target).catch((error: unknown) => error).finally(() => {
        reopenSettled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(reopenSettled).toBe(false);
      if (state === "running") {
        current.handle.emit(0, { type: "run_state_changed", state: "running" }, 0);
      } else if (state === "background") {
        current.handle.emit(0, {
          type: "background_activity_changed",
          activity: { state: "known", agents: 1, commands: 0, other: 0 },
        }, 0);
      } else if (state === "unacknowledged") {
        current.handle.retirementBlocked = true;
      }
      finishRead();
      await expect(reading).resolves.toMatchObject({ status: "connected" });
      if (state === "idle") {
        await expect(outcome).resolves.toBe("archived");
        expect(current.handle.close).toHaveBeenCalledOnce();
        expect(operation).toHaveBeenCalledOnce();
      } else {
        await expect(outcome).resolves.toBeInstanceOf(ThreadRuntimeNotIdleError);
        expect(current.handle.close).not.toHaveBeenCalled();
        expect(operation).not.toHaveBeenCalled();
      }
      await expect(reopen).resolves.toMatchObject({ backendCode: "conversation_actor_admission_invalidated" });
      await current.coordinator.close();
      await current.manager.close();
    },
  );

  it.each(["idle", "running", "attach_failed"] as const)(
    "drains a cancelled cold menu attachment before checking its %s state for archive",
    async (state) => {
      const current = detachFixture();
      current.handle.establishmentSnapshots[0] = snapshot(state === "attach_failed" ? "idle" : state);
      let finishAttach!: () => void;
      const attachGate = new Promise<void>((resolve) => { finishAttach = resolve; });
      vi.mocked(current.driver.attach).mockImplementationOnce(async () => {
        await attachGate;
        if (state === "attach_failed") throw new Error("attachment_failed");
        return current.handle as unknown as ConversationHandle;
      });
      const opening = current.coordinator.acquire(scope, binding.applicationThreadId)
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(current.driver.attach).toHaveBeenCalledOnce());
      const operation = vi.fn(async () => "archived");
      const retiring = current.coordinator.runWithRuntimeRetired(
        scope, binding.applicationThreadId, operation,
      ).catch((error: unknown) => error);
      await expect(opening).resolves.toMatchObject({ message: "thread_runtime_maintenance" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(operation).not.toHaveBeenCalled();
      expect(current.handle.close).not.toHaveBeenCalled();
      finishAttach();
      if (state !== "running") {
        await expect(retiring).resolves.toBe("archived");
        expect(current.handle.close).toHaveBeenCalledTimes(state === "idle" ? 1 : 0);
        expect(operation).toHaveBeenCalledOnce();
      } else {
        await expect(retiring).resolves.toBeInstanceOf(ThreadRuntimeNotIdleError);
        expect(current.handle.close).not.toHaveBeenCalled();
        expect(operation).not.toHaveBeenCalled();
      }
      await current.coordinator.close();
      await current.manager.close();
    },
  );

  it("rejects archive retirement while a direct actor borrower is held", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const target = (threadId: string): AcquireConversationActorInput => ({
      scope,
      binding: {
        ...binding,
        applicationThreadId: threadId,
        backendConversationId: `native-${threadId}`,
      },
      workspace,
      opaqueBindingDetail: `opaque-${threadId}`,
      driver: current.driver,
    });
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager,
      targets: { resolve: vi.fn(async (_scope, threadId) => target(threadId)) },
      bridge: {
        bind: () => ({
          ready: Promise.resolve(),
          publishAuthoritativeReplacement: vi.fn(),
          release: vi.fn(async () => undefined),
        }),
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => ({
          publishPending: vi.fn(),
          release: vi.fn(async () => undefined),
        }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    const runtime = await coordinator.acquire(scope, "thread-archive-borrowed");
    runtime.release();
    const directBorrower = await current.manager.acquire(
      target("thread-archive-borrowed"),
    );
    const operation = vi.fn(async () => undefined);

    vi.useFakeTimers();
    try {
      let settled = false;
      const retirement = coordinator.runWithRuntimeRetired(
        scope, "thread-archive-borrowed", operation,
      ).finally(() => { settled = true; });
      const rejected = expect(retirement).rejects.toBeInstanceOf(ThreadRuntimeNotIdleError);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      expect(operation).not.toHaveBeenCalled();
      expect(current.handle.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(settled).toBe(true);
      expect(operation).not.toHaveBeenCalled();
      expect(current.handle.close).not.toHaveBeenCalled();
      await expect(
        directBorrower.actor.ensureProjectionCurrent(),
      ).resolves.toBeUndefined();

      directBorrower.release();
      await expect(
        coordinator.runWithRuntimeRetired(scope, "thread-archive-borrowed", operation),
      ).resolves.toBeUndefined();
      expect(operation).toHaveBeenCalledOnce();
      expect(current.handle.close).toHaveBeenCalledOnce();
    } finally {
      directBorrower.release();
      vi.useRealTimers();
      await coordinator.close();
      await current.manager.close();
    }
  });

  it("keeps coordinator and direct admission fenced after owner cleanup is unproven", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const target = (threadId: string): AcquireConversationActorInput => ({
      scope,
      binding: {
        ...binding,
        applicationThreadId: threadId,
        backendConversationId: `native-${threadId}`,
      },
      workspace,
      opaqueBindingDetail: `opaque-${threadId}`,
      driver: current.driver,
    });
    const cleanupFailure = new Error("bridge_cleanup_unproven");
    const coordinator = new ThreadRuntimeCoordinator({
      actors: current.actorManager,
      targets: { resolve: vi.fn(async (_scope, threadId) => target(threadId)) },
      bridge: {
        bind: () => ({
          ready: Promise.resolve(),
          publishAuthoritativeReplacement: vi.fn(),
          release: vi.fn(async () => {
            throw cleanupFailure;
          }),
        }),
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => ({
          publishPending: vi.fn(),
          release: vi.fn(async () => undefined),
        }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    const runtime = await coordinator.acquire(scope, "thread-cleanup-unproven");
    runtime.release();
    const operation = vi.fn(async () => undefined);

    await expect(
      coordinator.runWithRuntimeRetired(
        scope,
        "thread-cleanup-unproven",
        operation,
      ),
    ).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(operation).not.toHaveBeenCalled();
    await expect(
      coordinator.acquire(scope, "thread-cleanup-unproven"),
    ).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(
      current.manager.acquire(target("thread-cleanup-unproven")),
    ).rejects.toMatchObject({
      name: "ConversationActorRetirementUnprovenError",
      cause: expect.any(AggregateError),
    });
    expect(current.driver.attach).toHaveBeenCalledOnce();

    await expect(coordinator.close()).rejects.toBeInstanceOf(AggregateError);
    await current.manager.close();
  });

  it("reclaims the globally oldest idle runtime across direct and coordinator ownership", async () => {
    vi.useFakeTimers();
    try {
      const current = fixture(undefined, undefined, 60_000, undefined, 2);
      const secondHandle = new FakeHandle([]);
      const thirdHandle = new FakeHandle([]);
      vi.mocked(current.driver.attach)
        .mockResolvedValueOnce(current.handle as unknown as ConversationHandle)
        .mockResolvedValueOnce(secondHandle as unknown as ConversationHandle)
        .mockResolvedValueOnce(thirdHandle as unknown as ConversationHandle);
      const target = (threadId: string): AcquireConversationActorInput => ({
        scope,
        binding: {
          ...binding,
          applicationThreadId: threadId,
          backendConversationId: `native-${threadId}`,
        },
        workspace,
        opaqueBindingDetail: `opaque-${threadId}`,
        driver: current.driver,
      });
      const bridgeRelease = vi.fn(async () => undefined);
      const coordinator = new ThreadRuntimeCoordinator({
        actors: current.actorManager,
        targets: {
          resolve: vi.fn(async (_scope, threadId) => target(threadId)),
        },
        bridge: {
          bind: () => ({
            ready: Promise.resolve(),
            publishAuthoritativeReplacement: vi.fn(),
            release: bridgeRelease,
          }),
        } as unknown as ConversationEventBridge,
        interactions: {
          bind: () => ({
            publishPending: vi.fn(),
            release: vi.fn(async () => undefined),
          }),
        } as never,
        hubs: new ScopedThreadEventHubRegistry(),
        retentionMilliseconds: 60_000,
      });
      current.actorManager.bindPressureReclaimer((request) =>
        coordinator.tryReclaimOldestIdleRuntime(request),
      );

      const oldest = await current.manager.acquire(target("thread-direct-old"));
      oldest.release();
      await vi.advanceTimersByTimeAsync(1);
      const newer = await coordinator.acquire(scope, "thread-coordinator-new");
      newer.release();
      const admitted = await current.manager.acquire(target("thread-third"));

      expect(current.handle.close).toHaveBeenCalledOnce();
      expect(secondHandle.close).not.toHaveBeenCalled();
      expect(bridgeRelease).not.toHaveBeenCalled();

      admitted.release();
      await coordinator.close();
      await current.manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reclaims an older coordinator runtime before a newer direct actor", async () => {
    vi.useFakeTimers();
    try {
      const current = fixture(undefined, undefined, 60_000, undefined, 2);
      const secondHandle = new FakeHandle([]);
      const thirdHandle = new FakeHandle([]);
      vi.mocked(current.driver.attach)
        .mockResolvedValueOnce(current.handle as unknown as ConversationHandle)
        .mockResolvedValueOnce(secondHandle as unknown as ConversationHandle)
        .mockResolvedValueOnce(thirdHandle as unknown as ConversationHandle);
      const target = (threadId: string): AcquireConversationActorInput => ({
        scope,
        binding: {
          ...binding,
          applicationThreadId: threadId,
          backendConversationId: `native-${threadId}`,
        },
        workspace,
        opaqueBindingDetail: `opaque-${threadId}`,
        driver: current.driver,
      });
      const bridgeRelease = vi.fn(async () => undefined);
      const coordinator = new ThreadRuntimeCoordinator({
        actors: current.actorManager,
        targets: {
          resolve: vi.fn(async (_scope, threadId) => target(threadId)),
        },
        bridge: {
          bind: () => ({
            ready: Promise.resolve(),
            publishAuthoritativeReplacement: vi.fn(),
            release: bridgeRelease,
          }),
        } as unknown as ConversationEventBridge,
        interactions: {
          bind: () => ({
            publishPending: vi.fn(),
            release: vi.fn(async () => undefined),
          }),
        } as never,
        hubs: new ScopedThreadEventHubRegistry(),
        retentionMilliseconds: 60_000,
      });
      current.actorManager.bindPressureReclaimer((request) =>
        coordinator.tryReclaimOldestIdleRuntime(request),
      );

      const oldest = await coordinator.acquire(scope, "thread-coordinator-old");
      oldest.release();
      await vi.advanceTimersByTimeAsync(1);
      const newer = await current.manager.acquire(target("thread-direct-new"));
      newer.release();
      const admitted = await current.manager.acquire(
        target("thread-third-new"),
      );

      expect(current.handle.close).toHaveBeenCalledOnce();
      expect(secondHandle.close).not.toHaveBeenCalled();
      expect(bridgeRelease).toHaveBeenCalledOnce();

      admitted.release();
      await coordinator.close();
      await current.manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries admission after a pressure victim becomes busy without poisoning it", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const secondHandle = new FakeHandle([]);
    const thirdHandle = new FakeHandle([]);
    vi.mocked(current.driver.attach)
      .mockResolvedValueOnce(current.handle as unknown as ConversationHandle)
      .mockResolvedValueOnce(secondHandle as unknown as ConversationHandle)
      .mockResolvedValueOnce(thirdHandle as unknown as ConversationHandle);
    const target = (threadId: string): AcquireConversationActorInput => ({
      scope,
      binding: {
        ...binding,
        applicationThreadId: threadId,
        backendConversationId: `native-${threadId}`,
      },
      workspace,
      opaqueBindingDetail: `opaque-${threadId}`,
      driver: current.driver,
    });
    const first = await current.manager.acquire(target("thread-race-first"));
    first.release();
    const second = await current.manager.acquire(target("thread-race-second"));
    second.release();
    let reclaimCalls = 0;
    current.actorManager.bindPressureReclaimer(({ olderThan }) => {
      reclaimCalls += 1;
      if (reclaimCalls !== 1 || !olderThan) return undefined;
      return {
        actorKey: olderThan.actorKey,
        completion: Promise.reject(
          new ConversationRuntimeReclamationRaceError(),
        ),
      };
    });

    const third = await current.manager.acquire(target("thread-race-third"));
    expect(reclaimCalls).toBe(2);
    expect(current.handle.close).toHaveBeenCalledOnce();
    expect(current.driver.attach).toHaveBeenCalledTimes(3);

    third.release();
    await current.manager.close();
  });

  it("starts retained eviction only after an unowned actor becomes idle", async () => {
    vi.useFakeTimers();
    try {
      const { driver, handle, manager } = fixture();
      handle.establishmentSnapshots[0] = snapshot("running", "a");
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });
      acquired.release();

      await vi.advanceTimersByTimeAsync(100);
      expect(handle.close).not.toHaveBeenCalled();

      const terminalItem = snapshot("running", "a").itemsById["item-1"]!;
      handle.emit(0, {
        type: "item_completed",
        item: { ...terminalItem, status: "completed" },
      });
      handle.emit(
        0,
        {
          type: "turn_completed",
          turn: {
            backendTurnId: "turn-1",
            completionCorrelations: [],
            status: "completed",
            endedBy: "agent_settled",
            completedAt: "2026-07-30T12:00:00.000Z",
            orderedBackendItemIds: ["item-1"],
          },
        },
        1,
      );
      handle.emit(0, { type: "run_state_changed", state: "idle" }, 2);
      await vi.advanceTimersByTimeAsync(0);
      expect(acquired.actor.canEvict).toBe(true);
      await vi.advanceTimersByTimeAsync(9);
      expect(handle.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(handle.close).toHaveBeenCalledOnce();
      await manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not refresh an idle deadline for a passive retained borrow", async () => {
    vi.useFakeTimers();
    try {
      const { driver, handle, manager } = fixture();
      const input = {
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      };
      const first = await manager.acquire(input);
      first.release();
      await vi.advanceTimersByTimeAsync(9);

      const passive = await manager.acquire(input);
      passive.release();
      await vi.advanceTimersByTimeAsync(1);

      expect(handle.close).toHaveBeenCalledOnce();
      await manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses one coordinator retention deadline without a second actor grace", async () => {
    vi.useFakeTimers();
    try {
      const current = fixture();
      const target: AcquireConversationActorInput = {
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver: current.driver,
      };
      const bridgeRelease = vi.fn(async () => undefined);
      const interactionRelease = vi.fn(async () => undefined);
      const coordinator = new ThreadRuntimeCoordinator({
        actors: current.manager,
        targets: { resolve: vi.fn(async () => target) },
        bridge: {
          bind: () => ({
            ready: Promise.resolve(),
            publishAuthoritativeReplacement: vi.fn(),
            release: bridgeRelease,
          }),
        } as unknown as ConversationEventBridge,
        interactions: {
          bind: () => ({
            publishPending: vi.fn(),
            release: interactionRelease,
          }),
        } as never,
        hubs: new ScopedThreadEventHubRegistry(),
        retentionMilliseconds: 10,
      });

      const first = await coordinator.acquire(
        scope,
        binding.applicationThreadId,
      );
      const retainedHub = first.hub;
      first.release();
      await vi.advanceTimersByTimeAsync(9);
      expect(current.handle.close).not.toHaveBeenCalled();

      const resumed = await coordinator.acquire(
        scope,
        binding.applicationThreadId,
      );
      expect(resumed.hub).toBe(retainedHub);
      expect(current.driver.attach).toHaveBeenCalledOnce();
      resumed.release();
      await vi.advanceTimersByTimeAsync(9);
      expect(current.handle.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() =>
        expect(current.handle.close).toHaveBeenCalledOnce(),
      );

      expect(bridgeRelease).toHaveBeenCalledOnce();
      expect(interactionRelease).toHaveBeenCalledOnce();
      expect(current.lease.release).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10);
      expect(current.handle.close).toHaveBeenCalledOnce();
      await coordinator.close();
      await current.manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("attaches and resolves branches with the lease-returned workspace authority", async () => {
    const current = fixture();
    const leasedWorkspace: ValidatedWorkspace = {
      ...workspace,
      authorityRevision: 4,
    };
    vi.mocked(current.environments.acquireLease).mockResolvedValueOnce({
      ...current.lease,
      workspace: leasedWorkspace,
    });
    current.handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(["latest_completed"]),
    );
    const acquired = await current.manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver: current.driver,
    });

    expect(current.driver.attach).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: leasedWorkspace }),
    );
    await acquired.actor.resolveBranchCheckpoint({
      kind: "latest_completed",
    });
    expect(current.driver.resolveBranchCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: leasedWorkspace }),
    );
    acquired.release();
    await current.manager.close();
  });

  it("holds turn starts behind an idle application critical section", async () => {
    const { driver, handle, manager } = fixture();
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    let finish!: () => void;
    const section = acquired.actor.runIfIdle(
      () =>
        new Promise<string>((resolve) => {
          finish = () => resolve("updated");
        }),
    );
    const submitting = acquired.actor.submit({
      applicationOperationId: "submit-after-policy",
      source: { kind: "user" },
      mutationId: "submit-after-policy",
      reconciliationToken: "submit-after-policy",
      text: "Start after the policy write",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });

    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(handle.submit).not.toHaveBeenCalled();
    finish();
    await expect(section).resolves.toEqual({
      executed: true,
      value: "updated",
    });
    await expect(submitting).resolves.toMatchObject({ accepted: true });
    expect(handle.submit).toHaveBeenCalledOnce();

    acquired.release();
    await manager.close();
  });

  it("does not enter an application critical section during an active turn", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running");
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const operation = vi.fn(() => "updated");

    await expect(acquired.actor.runIfIdle(operation)).resolves.toEqual({
      executed: false,
    });
    expect(operation).not.toHaveBeenCalled();

    acquired.release();
    await manager.close();
  });

  it("resolves a normalized completed turn to a selected backend checkpoint", async () => {
    const { driver, handle, manager } = fixture();
    handle.backendCapabilities.mockResolvedValueOnce({
      revision: "branching",
      actions: [],
      deliveryModes: ["submit"],
      steerTarget: null,
      composerAttachments: { fileStaging: false, nativeImage: false },
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: false },
      supportsHistory: true,
      branching: {
        availability: "available",
        boundaries: ["selected_completed_turn"],
        method: "provider_native",
        sourceMustBeIdle: true,
        settingsInheritance: "application_applied",
        fidelity: {
          instructions: false,
          messages: true,
          toolCalls: true,
          toolResults: true,
          compaction: true,
          attachments: true,
          settings: true,
          limitations: [],
        },
        childIdentity: "application_reserved",
        creationRecovery: "idempotent",
      },
      interactionKinds: [],
      usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
      effectiveSettings: {
        model: { provider: "test", id: "model" },
        thinkingLevel: "low",
        toolAccess: "read_only",
      },
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const sourceTurnId = acquired.actor.timeline.orderedTurnIds[0]!;
    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "selected_completed_turn",
        turnId: sourceTurnId,
        expectedTurnRevision: 0,
      }),
    ).resolves.toMatchObject({
      sourceTurnId,
      backendTurnId: "turn-1",
      effectiveSettings: {
        model: { provider: "test", id: "model" },
        toolAccess: "read_only",
      },
    });
    expect(driver.resolveBranchCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: {
          kind: "selected_completed_turn",
          backendTurnId: "turn-1",
          boundary: "completed_turn_inclusive",
        },
      }),
    );
    acquired.release();
    await manager.close();
  });

  it.each(["idle", "failed"] as const)("resolves an explicit latest-completed checkpoint from a %s source", async (runState) => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = { ...snapshot(), runState };
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities([
        "latest_completed",
        "selected_completed_turn",
      ]),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const sourceTurnId = acquired.actor.timeline.orderedTurnIds[0]!;

    await expect(
      acquired.actor.resolveBranchCheckpoint({ kind: "latest_completed" }),
    ).resolves.toMatchObject({
      sourceTurnId,
      backendTurnId: "turn-1",
    });
    // The backend is told exactly which turn the actor records as the source.
    expect(driver.resolveBranchCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({ selection: { kind: "latest_completed", backendTurnId: "turn-1" } }),
    );

    acquired.release();
    await manager.close();
  });

  it("fails a latest-completed fork with the newest completed turn's reason instead of an older turn", async () => {
    const { driver, handle, manager } = fixture();
    const base = snapshot();
    handle.establishmentSnapshots[0] = {
      ...base,
      orderedBackendTurnIds: ["turn-1", "turn-2"],
      turnsById: {
        ...base.turnsById,
        "turn-2": { backendTurnId: "turn-2", status: "completed", endedBy: "agent_settled",
          forkUnavailableReason: { text: "No exact fork point." }, orderedBackendItemIds: [] },
      },
    };
    handle.backendCapabilities.mockResolvedValue(
      selectedBranchingCapabilities(["latest_completed", "selected_completed_turn"]),
    );
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const [forkable, unforkable] = acquired.actor.timeline.orderedTurnIds;
    const rejection = { category: "invalid_state", retryable: false, safeMessage: "No exact fork point." };
    await expect(acquired.actor.resolveBranchCheckpoint({ kind: "latest_completed" })).rejects.toMatchObject(rejection);
    await expect(acquired.actor.resolveBranchCheckpoint({ kind: "selected_completed_turn", turnId: unforkable!,
      expectedTurnRevision: acquired.actor.timeline.turnsById[unforkable!]!.revision })).rejects.toMatchObject(rejection);
    expect(driver.resolveBranchCheckpoint).not.toHaveBeenCalled();
    await expect(acquired.actor.resolveBranchCheckpoint({ kind: "selected_completed_turn", turnId: forkable!,
      expectedTurnRevision: acquired.actor.timeline.turnsById[forkable!]!.revision }))
      .resolves.toMatchObject({ sourceTurnId: forkable, backendTurnId: "turn-1" });
    acquired.release();
    await manager.close();
  });

  it("resolves the latest provider snapshot while active without changing selected-turn semantics", async () => {
    const activeSnapshot: BackendConversationSnapshot = {
      orderedBackendTurnIds: ["turn-1", "turn-2"],
      turnsById: {
        "turn-1": snapshot().turnsById["turn-1"]!,
        "turn-2": {
          backendTurnId: "turn-2",
          status: "in_progress",
          orderedBackendItemIds: [],
        },
      },
      itemsById: { "item-1": snapshot().itemsById["item-1"]! },
      runState: "running",
      activeBackendTurnId: "turn-2",
    };
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = activeSnapshot;
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(
        ["latest_provider_snapshot", "selected_completed_turn"],
        false,
      ),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "latest_provider_snapshot",
      }),
    ).resolves.toMatchObject({
      boundaryKind: "provider_snapshot_at_acceptance",
      sourceTurnId: null,
      sourceTurnCompletedAt: null,
      backendTurnId: null,
    });
    expect(driver.resolveBranchCheckpoint).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        selection: { kind: "latest_provider_snapshot" },
      }),
    );

    const completedTurnId = acquired.actor.timeline.orderedTurnIds[0]!;
    const completedTurn = acquired.actor.timeline.turnsById[completedTurnId]!;
    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "selected_completed_turn",
        turnId: completedTurnId,
        expectedTurnRevision: completedTurn.revision,
      }),
    ).resolves.toMatchObject({
      boundaryKind: "completed_turn_inclusive",
      sourceTurnId: completedTurnId,
      backendTurnId: "turn-1",
    });
    expect(driver.resolveBranchCheckpoint).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        selection: {
          kind: "selected_completed_turn",
          backendTurnId: "turn-1",
          boundary: "completed_turn_inclusive",
        },
      }),
    );

    acquired.release();
    await manager.close();
  });

  it("rejects the latest provider snapshot when the backend does not advertise it", async () => {
    const { driver, handle, manager } = fixture();
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(["selected_completed_turn"], false),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "latest_provider_snapshot",
      }),
    ).rejects.toMatchObject({ category: "invalid_state", retryable: false });
    expect(driver.resolveBranchCheckpoint).not.toHaveBeenCalled();

    acquired.release();
    await manager.close();
  });

  it.each(["reconciling", "disconnected"] as const)(
    "rejects the latest provider snapshot while the source is %s",
    async (runState) => {
      const { driver, handle, manager } = fixture();
      handle.establishmentSnapshots[0] = {
        ...snapshot(),
        runState,
      };
      handle.backendCapabilities.mockResolvedValueOnce(
        selectedBranchingCapabilities(["latest_provider_snapshot"], false),
      );
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });

      await expect(
        acquired.actor.resolveBranchCheckpoint({
          kind: "latest_provider_snapshot",
        }),
      ).rejects.toMatchObject({ category: "invalid_state", retryable: true });
      expect(driver.resolveBranchCheckpoint).not.toHaveBeenCalled();

      acquired.release();
      await manager.close();
    },
  );

  it("rejects an active latest provider snapshot for an idle-only backend", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running");
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(["latest_provider_snapshot"], true),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "latest_provider_snapshot",
      }),
    ).rejects.toMatchObject({ category: "invalid_state", retryable: true });
    expect(driver.resolveBranchCheckpoint).not.toHaveBeenCalled();

    acquired.release();
    await manager.close();
  });

  it.each(["accepted", "sent_unknown"] as const)(
    "rejects the latest provider snapshot while a source submission is %s",
    async (submissionState) => {
      const { driver, handle, manager } = fixture();
      handle.backendCapabilities.mockResolvedValueOnce(
        selectedBranchingCapabilities(["latest_provider_snapshot"], false),
      );
      if (submissionState === "sent_unknown") {
        handle.submit.mockRejectedValueOnce(
          new BackendError({
            category: "overloaded",
            retryable: true,
            crossedSubmissionBoundary: true,
            safeMessage: "Submission outcome is unknown.",
          }),
        );
      }
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });

      const submission = acquired.actor.submit({
        applicationOperationId: `snapshot-${submissionState}`,
        source: { kind: "user" },
        mutationId: `snapshot-${submissionState}`,
        reconciliationToken: `snapshot-${submissionState}`,
        text: "Start source work",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      });
      if (submissionState === "sent_unknown") {
        await expect(submission).rejects.toMatchObject({
          crossedSubmissionBoundary: true,
        });
      } else {
        await expect(submission).resolves.toMatchObject({ accepted: true });
      }

      await expect(
        acquired.actor.resolveBranchCheckpoint({
          kind: "latest_provider_snapshot",
        }),
      ).rejects.toMatchObject({ category: "invalid_state", retryable: true });
      expect(driver.resolveBranchCheckpoint).not.toHaveBeenCalled();

      acquired.release();
      await manager.close();
    },
  );

  it("fences provider-snapshot fork execution on a failed source until admitted work settles authoritatively", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = { ...snapshot(), runState: "failed" };
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(["latest_provider_snapshot"], false),
    );
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    await acquired.actor.submit({
      applicationOperationId: "failed-source-retry",
      source: { kind: "user" },
      mutationId: "failed-source-retry",
      reconciliationToken: "failed-source-retry",
      text: "Retry source work",
      contextExcerpts: [], attachments: [], taskContexts: [],
    });
    expect(acquired.actor.timeline.runState).toBe("failed");
    expect(acquired.actor.authoritativelySettled).toBe(false);
    const execute = vi.fn(async () => "fork-executed");
    await expect(acquired.actor.withBranchExecution("provider_snapshot_at_acceptance", execute))
      .rejects.toMatchObject({ category: "invalid_state", retryable: true });
    expect(execute).not.toHaveBeenCalled();
    handle.emit(0, { type: "run_state_changed", state: "running" }, 0);
    handle.emit(0, { type: "run_state_changed", state: "failed" }, 1);
    await vi.waitFor(() => expect(acquired.actor.authoritativelySettled).toBe(true));
    expect(acquired.actor.timeline.runState).toBe("failed");
    await expect(acquired.actor.withBranchExecution("provider_snapshot_at_acceptance", execute))
      .resolves.toBe("fork-executed");
    expect(execute).toHaveBeenCalledOnce();
    acquired.release();
    await manager.close();
  });

  it("allows a latest provider snapshot after accepted source work becomes authoritatively active", async () => {
    const { driver, handle, manager } = fixture();
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(["latest_provider_snapshot"], false),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    await acquired.actor.submit({
      applicationOperationId: "snapshot-authoritative-active",
      source: { kind: "user" },
      mutationId: "snapshot-authoritative-active",
      reconciliationToken: "snapshot-authoritative-active",
      text: "Start source work",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    handle.emit(0, {
      type: "turn_started",
      turn: {
        backendTurnId: "turn-2",
        completionCorrelations: ["snapshot-authoritative-active"],
        status: "in_progress",
        orderedBackendItemIds: [],
      },
    });
    handle.emit(0, { type: "run_state_changed", state: "running" }, 1);
    await vi.waitFor(() =>
      expect(acquired.actor.timeline.runState).toBe("running"),
    );

    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "latest_provider_snapshot",
      }),
    ).resolves.toMatchObject({
      boundaryKind: "provider_snapshot_at_acceptance",
      sourceTurnId: null,
    });

    acquired.release();
    await manager.close();
  });

  it("allows only an explicit earlier completed turn while an active-source backend supports it", async () => {
    const activeSnapshot: BackendConversationSnapshot = {
      orderedBackendTurnIds: ["turn-1", "turn-2"],
      turnsById: {
        "turn-1": snapshot().turnsById["turn-1"]!,
        "turn-2": {
          backendTurnId: "turn-2",
          status: "in_progress",
          orderedBackendItemIds: ["item-2"],
        },
      },
      itemsById: {
        "item-1": snapshot().itemsById["item-1"]!,
        "item-2": {
          backendItemId: "item-2",
          backendTurnId: "turn-2",
          semanticKind: "assistant_message",
          status: "streaming",
          sourceOrder: 0,
          markdown: { text: "still working" },
        },
      },
      runState: "running",
      activeBackendTurnId: "turn-2",
    };
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = activeSnapshot;
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(
        ["latest_completed", "selected_completed_turn"],
        false,
      ),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const earlierTurnId = acquired.actor.timeline.orderedTurnIds[0]!;
    const earlierTurn = acquired.actor.timeline.turnsById[earlierTurnId]!;

    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "selected_completed_turn",
        turnId: earlierTurnId,
        expectedTurnRevision: earlierTurn.revision,
      }),
    ).resolves.toMatchObject({
      sourceTurnId: earlierTurnId,
      backendTurnId: "turn-1",
    });
    await expect(
      acquired.actor.resolveBranchCheckpoint({ kind: "latest_completed" }),
    ).rejects.toMatchObject({ category: "invalid_state", retryable: true });
    expect(driver.resolveBranchCheckpoint).toHaveBeenCalledTimes(1);

    acquired.release();
    await manager.close();
  });

  it("allows an explicit historical fork after Sedes accepts later source work", async () => {
    const { driver, handle, manager } = fixture();
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(
        ["latest_completed", "selected_completed_turn"],
        false,
      ),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const earlierTurnId = acquired.actor.timeline.orderedTurnIds[0]!;
    const earlierTurn = acquired.actor.timeline.turnsById[earlierTurnId]!;
    await acquired.actor.submit({
      applicationOperationId: "later-source-submit",
      source: { kind: "user" },
      mutationId: "later-source-submit",
      reconciliationToken: "later-source-submit",
      text: "Start later work",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });

    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "selected_completed_turn",
        turnId: earlierTurnId,
        expectedTurnRevision: earlierTurn.revision,
      }),
    ).resolves.toMatchObject({ backendTurnId: "turn-1" });
    await expect(
      acquired.actor.resolveBranchCheckpoint({ kind: "latest_completed" }),
    ).rejects.toMatchObject({ category: "invalid_state", retryable: true });

    acquired.release();
    await manager.close();
  });

  it.each(["selected_completed_turn", "latest_provider_snapshot"] as const)("allows %s from an authoritatively failed source", async (kind) => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = { ...snapshot(), runState: "failed" };
    handle.backendCapabilities.mockResolvedValueOnce(selectedBranchingCapabilities([kind], true));
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const sourceTurnId = acquired.actor.timeline.orderedTurnIds[0]!;
    await expect(acquired.actor.resolveBranchCheckpoint(kind === "selected_completed_turn"
      ? { kind, turnId: sourceTurnId, expectedTurnRevision: acquired.actor.timeline.turnsById[sourceTurnId]!.revision }
      : { kind })).resolves.toMatchObject({ backendTurnId: kind === "selected_completed_turn" ? "turn-1" : null });
    acquired.release();
    await manager.close();
  });

  it("keeps active-source forking fail-closed for an idle-only backend", async () => {
    const activeSnapshot: BackendConversationSnapshot = {
      orderedBackendTurnIds: ["turn-1", "turn-2"],
      turnsById: {
        "turn-1": snapshot().turnsById["turn-1"]!,
        "turn-2": {
          backendTurnId: "turn-2",
          status: "in_progress",
          orderedBackendItemIds: [],
        },
      },
      itemsById: { "item-1": snapshot().itemsById["item-1"]! },
      runState: "running",
      activeBackendTurnId: "turn-2",
    };
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = activeSnapshot;
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(["selected_completed_turn"], true),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const earlierTurnId = acquired.actor.timeline.orderedTurnIds[0]!;

    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "selected_completed_turn",
        turnId: earlierTurnId,
        expectedTurnRevision:
          acquired.actor.timeline.turnsById[earlierTurnId]!.revision,
      }),
    ).rejects.toMatchObject({ category: "invalid_state", retryable: true });
    expect(driver.resolveBranchCheckpoint).not.toHaveBeenCalled();

    acquired.release();
    await manager.close();
  });

  it("keeps a reconciling source fail-closed even when active historical forking is supported", async () => {
    const reconcilingSnapshot: BackendConversationSnapshot = {
      orderedBackendTurnIds: ["turn-1", "turn-2"],
      turnsById: {
        "turn-1": snapshot().turnsById["turn-1"]!,
        "turn-2": {
          backendTurnId: "turn-2",
          status: "in_progress",
          orderedBackendItemIds: [],
        },
      },
      itemsById: { "item-1": snapshot().itemsById["item-1"]! },
      runState: "reconciling",
      activeBackendTurnId: "turn-2",
    };
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = reconcilingSnapshot;
    handle.backendCapabilities.mockResolvedValueOnce(
      selectedBranchingCapabilities(["selected_completed_turn"], false),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const earlierTurnId = acquired.actor.timeline.orderedTurnIds[0]!;

    await expect(
      acquired.actor.resolveBranchCheckpoint({
        kind: "selected_completed_turn",
        turnId: earlierTurnId,
        expectedTurnRevision:
          acquired.actor.timeline.turnsById[earlierTurnId]!.revision,
      }),
    ).rejects.toMatchObject({ category: "invalid_state", retryable: true });
    expect(driver.resolveBranchCheckpoint).not.toHaveBeenCalled();

    acquired.release();
    await manager.close();
  });

  it("holds source mutation exclusivity through the provider branch call", async () => {
    const { driver, handle, manager } = fixture();
    handle.backendCapabilities.mockResolvedValueOnce({
      revision: "branching-exclusive",
      actions: [],
      deliveryModes: ["submit"],
      steerTarget: null,
      composerAttachments: { fileStaging: false, nativeImage: false },
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: false },
      supportsHistory: true,
      branching: {
        availability: "available",
        boundaries: ["selected_completed_turn"],
        method: "provider_native",
        sourceMustBeIdle: true,
        settingsInheritance: "application_applied",
        fidelity: {
          instructions: false,
          messages: true,
          toolCalls: true,
          toolResults: true,
          compaction: true,
          attachments: true,
          settings: true,
          limitations: [],
        },
        childIdentity: "application_reserved",
        creationRecovery: "idempotent",
      },
      interactionKinds: [],
      usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
      effectiveSettings: { toolAccess: "read_only" },
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const sourceTurnId = acquired.actor.timeline.orderedTurnIds[0]!;
    let releaseBranch!: () => void;
    let branchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      branchStarted = resolve;
    });
    const providerBranch = new Promise<void>((resolve) => {
      releaseBranch = resolve;
    });
    const forking = acquired.actor.withBranchCheckpoint(
      {
        kind: "selected_completed_turn",
        turnId: sourceTurnId,
        expectedTurnRevision: 0,
      },
      async () => {
        branchStarted();
        await providerBranch;
        return "branched";
      },
    );
    await started;
    const submitting = acquired.actor.submit({
      applicationOperationId: "submit-after-fork",
      source: { kind: "user" },
      mutationId: "submit-after-fork",
      reconciliationToken: "submit-after-fork",
      text: "later source activity",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    await Promise.resolve();
    expect(handle.submit).not.toHaveBeenCalled();

    releaseBranch();
    await expect(forking).resolves.toBe("branched");
    await expect(submitting).resolves.toMatchObject({ accepted: true });
    expect(handle.submit).toHaveBeenCalledOnce();

    acquired.release();
    await manager.close();
  });

  it("rejects steer-ended, interrupted, and in-progress selected turns", async () => {
    for (const sourceSnapshot of [
      {
        ...snapshot(),
        turnsById: {
          "turn-1": {
            ...snapshot().turnsById["turn-1"]!,
            endedBy: "steer" as const,
          },
        },
      },
      {
        ...snapshot(),
        turnsById: {
          "turn-1": {
            ...snapshot().turnsById["turn-1"]!,
            status: "interrupted" as const,
            endedBy: "interrupted" as const,
          },
        },
      },
      snapshot("running"),
    ]) {
      const { driver, handle, manager } = fixture();
      handle.establishmentSnapshots[0] = sourceSnapshot;
      handle.backendCapabilities.mockResolvedValueOnce(
        selectedBranchingCapabilities(),
      );
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });
      const sourceTurnId = acquired.actor.timeline.orderedTurnIds[0]!;
      await expect(
        acquired.actor.resolveBranchCheckpoint({
          kind: "selected_completed_turn",
          turnId: sourceTurnId,
          expectedTurnRevision: 0,
        }),
      ).rejects.toMatchObject({ category: "invalid_state" });
      expect(driver.resolveBranchCheckpoint).not.toHaveBeenCalled();
      acquired.release();
      await manager.close();
    }
  });

  it("resolves the same paginated turn after actor reconstruction", async () => {
    const resolvedIds: string[] = [];
    for (let reconstruction = 0; reconstruction < 2; reconstruction += 1) {
      const { driver, handle, manager } = fixture();
      handle.backendCapabilities.mockResolvedValueOnce({
        revision: "branching-paged",
        actions: [],
        deliveryModes: ["submit"],
        steerTarget: null,
        composerAttachments: { fileStaging: false, nativeImage: false },
        nonblockingQuestions: false,
        providerOutputArtifacts: { nativeImage: false },
        supportsHistory: true,
        branching: {
          availability: "available",
          boundaries: ["selected_completed_turn"],
          method: "provider_native",
          sourceMustBeIdle: true,
          settingsInheritance: "application_applied",
          fidelity: {
            instructions: false,
            messages: true,
            toolCalls: true,
            toolResults: true,
            compaction: true,
            attachments: true,
            settings: true,
            limitations: [],
          },
          childIdentity: "application_reserved",
          creationRecovery: "idempotent",
        },
        interactionKinds: [],
        usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
        effectiveSettings: { toolAccess: "read_only" },
      });
      handle.establishmentHistories[0] = {
        operational: true,
        previousCursor: "older-page",
      };
      handle.history.mockImplementation(async (input) =>
        input.cursor === "older-page"
          ? {
              orderedBackendTurnIds: ["old-turn"],
              turnsById: {
                "old-turn": {
                  backendTurnId: "old-turn",
                  status: "completed",
                  endedBy: "agent_settled",
                  orderedBackendItemIds: ["old-item"],
                },
              },
              itemsById: {
                "old-item": {
                  backendItemId: "old-item",
                  backendTurnId: "old-turn",
                  semanticKind: "assistant_message",
                  status: "completed",
                  sourceOrder: 0,
                  markdown: { text: "old" },
                },
              },
            }
          : {
              orderedBackendTurnIds: ["turn-1"],
              turnsById: snapshot().turnsById,
              itemsById: snapshot().itemsById,
              previousCursor: "older-page",
            },
      );
      handle.locateTurn.mockImplementation(async (input) => {
        if (!input.matchesBackendTurnId("old-turn")) {
          return { status: "not_found" };
        }
        return {
          status: "found",
          page: {
            orderedBackendTurnIds: ["old-turn"],
            turnsById: {
              "old-turn": {
                backendTurnId: "old-turn",
                status: "completed",
                endedBy: "agent_settled",
                orderedBackendItemIds: ["old-item"],
              },
            },
            itemsById: {
              "old-item": {
                backendItemId: "old-item",
                backendTurnId: "old-turn",
                semanticKind: "assistant_message",
                status: "completed",
                sourceOrder: 0,
                markdown: { text: "old" },
              },
            },
          },
        };
      });
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });
      const history = await acquired.actor.history({
        cursor: "older-page",
        limit: 100,
      });
      const sourceTurnId = history.page.orderedTurnIds[0]!;
      resolvedIds.push(sourceTurnId);
      await expect(
        acquired.actor.resolveBranchCheckpoint({
          kind: "selected_completed_turn",
          turnId: sourceTurnId,
          expectedTurnRevision: 0,
        }),
      ).resolves.toMatchObject({
        sourceTurnId,
        backendTurnId: "old-turn",
      });
      expect(driver.resolveBranchCheckpoint).toHaveBeenLastCalledWith(
        expect.objectContaining({
          selection: {
            kind: "selected_completed_turn",
            backendTurnId: "old-turn",
            boundary: "completed_turn_inclusive",
          },
        }),
      );
      acquired.release();
      await manager.close();
    }
    expect(resolvedIds[1]).toBe(resolvedIds[0]);
  });

  it("resolves a paginated selected turn beyond 1000 turns after reconstruction", async () => {
    const resolvedIds: string[] = [];
    const historyPage = (index: number): BackendHistoryPage => {
      const count = index < 10 ? 100 : 1;
      const backendTurnIds = Array.from(
        { length: count },
        (_, offset) => `deep-turn-${index * 100 + offset}`,
      );
      return {
        orderedBackendTurnIds: backendTurnIds,
        turnsById: Object.fromEntries(
          backendTurnIds.map((backendTurnId) => [
            backendTurnId,
            {
              backendTurnId,
              status: "completed" as const,
              endedBy: "agent_settled" as const,
              orderedBackendItemIds: [],
            },
          ]),
        ),
        itemsById: {},
        ...(index < 10 ? { previousCursor: `deep-page-${index + 1}` } : {}),
      };
    };

    for (let reconstruction = 0; reconstruction < 2; reconstruction += 1) {
      const { driver, handle, manager } = fixture();
      handle.backendCapabilities.mockResolvedValueOnce(
        selectedBranchingCapabilities(),
      );
      handle.establishmentHistories[0] = {
        operational: true,
        previousCursor: "deep-page-0",
      };
      handle.history.mockImplementation(async ({ cursor, limit }) => {
        expect(limit).toBeLessThanOrEqual(100);
        if (!cursor) {
          return {
            orderedBackendTurnIds: ["turn-1"],
            turnsById: snapshot().turnsById,
            itemsById: snapshot().itemsById,
            previousCursor: "deep-page-0",
          };
        }
        const match = /^deep-page-(\d+)$/.exec(cursor ?? "");
        if (!match) throw new Error("unexpected deep-history cursor");
        return historyPage(Number(match[1]));
      });
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });
      const loaded = await acquired.actor.history({
        cursor: "deep-page-10",
        limit: 100,
      });
      const sourceTurnId = loaded.page.orderedTurnIds[0]!;
      expect(loaded.page.forksByTurnId[sourceTurnId]).toMatchObject({
        available: true,
        expectedTurnRevision: 0,
      });
      resolvedIds.push(sourceTurnId);
      handle.history.mockClear();
      handle.locateTurn.mockImplementationOnce(async (input) => {
        expect(input.maximumTurnCandidates).toBe(12_800);
        return input.matchesBackendTurnId("deep-turn-1000")
          ? { status: "found", page: historyPage(10) }
          : { status: "not_found" };
      });

      await expect(
        acquired.actor.resolveBranchCheckpoint({
          kind: "selected_completed_turn",
          turnId: sourceTurnId,
          expectedTurnRevision: 0,
        }),
      ).resolves.toMatchObject({
        sourceTurnId,
        backendTurnId: "deep-turn-1000",
      });
      expect(handle.history).not.toHaveBeenCalled();
      expect(handle.locateTurn).toHaveBeenCalledOnce();

      acquired.release();
      await manager.close();
    }
    expect(resolvedIds[1]).toBe(resolvedIds[0]);
  });

  it.each([
    ["running", "turn", "runtime_transition"],
    ["approval", "turn", "interaction_pending"],
    ["replacement approval", "turn", "target_no_longer_active"],
    ["approval", "conversation", "interaction_pending"],
    ["idle", "conversation", "target_no_longer_active"],
  ] as const)("rechecks %s before attempting a %s Steer in the mailbox", async (state, kind, reason) => {
    const { driver, handle, manager } = fixture();
    const capabilities = await handle.backendCapabilities();
    handle.backendCapabilities.mockResolvedValue({ ...capabilities, steerTarget: kind });
    if (state.endsWith("approval")) handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      if (state.endsWith("approval")) {
        handle.emit(0, { type: "interaction_opened", interaction: {
          backendInteractionId: "pending-input", kind: "confirmation", sourceLabel: { text: "Provider" },
          title: { text: "Proceed?" }, message: { text: "Confirm the operation." },
          openedAt: "2026-10-03T00:00:00.000Z", secret: false, destructive: false, cancellable: true,
        } }, 0);
        await acquired.actor.captureSnapshotState();
        expect(acquired.actor.hasPendingInteraction).toBe(true);
      } else if (state === "running") {
        handle.emit(0, { type: "run_state_changed", state }, 0);
        await acquired.actor.captureSnapshotState();
        expect(acquired.actor.timeline.runState).toBe(state);
        expect(acquired.actor.timeline.activeTurnId).toBeUndefined();
      }
      await expect(acquired.actor.steer({
        applicationOperationId: "paused-steer", mutationId: "paused-steer", reconciliationToken: "paused-steer",
        target: kind === "turn" ? { kind, turnId: state === "approval" ? acquired.actor.timeline.activeTurnId! : "original-turn" } : { kind },
        text: "Change direction", contextExcerpts: [], attachments: [], taskContexts: [],
      })).rejects.toMatchObject({ crossedSubmissionBoundary: false, steerRejectionReason: reason });
      expect(handle.steer).not.toHaveBeenCalled();
    } finally {
      acquired.release();
      await manager.close();
    }
  });

  it("reports a stale Steer target when the turn changes before the actor mailbox executes it", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    await expect(
      acquired.actor.steer({
        applicationOperationId: "stale-steer",
        mutationId: "stale-steer",
        reconciliationToken: "stale-steer",
        target: { kind: "turn", turnId: "older-turn" },
        text: "Change direction",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({
      category: "invalid_state",
      crossedSubmissionBoundary: false,
      steerRejectionReason: "target_no_longer_active",
    });
    expect(handle.steer).not.toHaveBeenCalled();

    acquired.release();
    await manager.close();
  });

  it.each([false, true])("admits conversation steering after the observed turn ends with a background approval=%s", async approval => {
    const { driver, handle, manager } = fixture();
    Object.assign(handle, { supportsSettledConversationSteer: true });
    const capabilities = await handle.backendCapabilities();
    handle.backendCapabilities.mockResolvedValue({ ...capabilities, steerTarget: "conversation" });
    handle.steer.mockResolvedValueOnce({ status: "pending_materialization", reconciliationToken: "conversation-steer",
      completionCorrelation: "conversation-steer" });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    expect(acquired.actor.timeline.activeTurnId).toBeUndefined();
    if (approval) {
      handle.emit(0, { type: "interaction_opened", interaction: {
        backendInteractionId: "background-approval", kind: "confirmation", sourceLabel: { text: "Provider" },
        title: { text: "Proceed?" }, message: { text: "Confirm background work." },
        openedAt: "2026-10-03T00:00:00.000Z", secret: false, destructive: false, cancellable: true,
      } }, 0);
      await acquired.actor.captureSnapshotState();
      expect(acquired.actor.hasPendingInteraction).toBe(true);
      expect(acquired.actor.authoritativelySettled).toBe(true);
    }
    await expect(acquired.actor.steer({ applicationOperationId: "conversation-steer", mutationId: "conversation-steer",
      reconciliationToken: "conversation-steer", target: { kind: "conversation" }, text: "Apply next",
      contextExcerpts: [], attachments: [], taskContexts: [] })).resolves.toEqual({
        status: "pending_materialization", reconciliationToken: "conversation-steer", completionCorrelation: "conversation-steer",
      });
    expect(handle.steer).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: "conversation" } }));
    acquired.release();
    await manager.close();
  });

  it("refuses a conversation target for a backend that requires an exact turn", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    await expect(acquired.actor.steer({ applicationOperationId: "wrong-target", mutationId: "wrong-target",
      reconciliationToken: "wrong-target", target: { kind: "conversation" }, text: "Apply next",
      contextExcerpts: [], attachments: [], taskContexts: [] })).rejects.toMatchObject({ category: "invalid_state", crossedSubmissionBoundary: false });
    expect(handle.steer).not.toHaveBeenCalled();
    acquired.release();
    await manager.close();
  });

  it("translates an application steering target to its backend identity", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const activeTurnId = acquired.actor.timeline.activeTurnId;
    if (!activeTurnId) throw new Error("missing active turn");

    await acquired.actor.steer({
      applicationOperationId: "translated-steer",
      mutationId: "translated-steer",
      reconciliationToken: "translated-steer",
      target: { kind: "turn", turnId: activeTurnId },
      text: "Continue safely",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    expect(handle.steer).toHaveBeenCalledWith({
      applicationOperationId: "translated-steer",
      mutationId: "translated-steer",
      reconciliationToken: "translated-steer",
      target: { kind: "turn", turnId: "turn-1" },
      text: "Continue safely",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });

    acquired.release();
    await manager.close();
  });

  it("rejects a backend acknowledgement for a different native turn", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    handle.steer.mockResolvedValueOnce({
      status: "accepted",
      reconciliationToken: "wrong-target-steer",
      completionCorrelation: "wrong-target-steer",
      backendTurnId: "another-native-turn",
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const activeTurnId = acquired.actor.timeline.activeTurnId;
    if (!activeTurnId) throw new Error("missing active turn");

    await expect(
      acquired.actor.steer({
        applicationOperationId: "wrong-target-steer",
        mutationId: "wrong-target-steer",
        reconciliationToken: "wrong-target-steer",
        target: { kind: "turn", turnId: activeTurnId },
        text: "Continue elsewhere",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({
      category: "internal",
      crossedSubmissionBoundary: true,
    });

    acquired.release();
    await manager.close();
  });

  it("keeps existing native control usable during stalled and failed initial history", async () => {
    const { driver, handle, lease, manager } = fixture();
    const lifetime = new AbortController();
    const control = { generation: "native-owner-1", lifetime: lifetime.signal,
      interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt };
    vi.mocked(driver.attach).mockImplementation(async input => {
      input.onControlReady?.(control);
      return handle as unknown as ConversationHandle;
    });
    const originalEstablish = handle.establishProjection.bind(handle);
    let failInitial!: (error: Error) => void;
    const stalledHistory = new Promise<EstablishedBackendProjection>((_, reject) => { failInitial = reject; });
    const establish = vi.spyOn(handle, "establishProjection").mockRejectedValue(new Error("history unavailable"));
    establish.mockImplementationOnce(() => stalledHistory);
    const input = { scope, binding, workspace, opaqueBindingDetail: "opaque", driver };
    const acquisition = manager.acquire(input).catch((error: unknown) => error);
    let borrowed: ReturnType<typeof manager.acquireExistingControl>;
    await vi.waitFor(() => {
      borrowed = manager.acquireExistingControl(scope, binding.applicationThreadId);
      expect(borrowed).toBeDefined();
    });
    expect(manager.acquireExistingControl({ ...scope, principalId: "wrong" }, binding.applicationThreadId)).toBeUndefined();
    await borrowed!.control.interrupt({ applicationOperationId: "stop-during-history", deadlineAt: Date.now() + 30_000 });
    expect(handle.interrupt).toHaveBeenCalledOnce();
    borrowed!.release();
    failInitial(new Error("history unavailable"));
    expect(await acquisition).toBeInstanceOf(Error);
    expect(handle.close).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();
    const retained = manager.acquireExistingControl(scope, binding.applicationThreadId);
    expect(retained).toBeDefined();
    retained!.release();
    establish.mockImplementation(originalEstablish);
    const recovered = await manager.acquire(input);
    expect(driver.attach).toHaveBeenCalledOnce();
    expect(recovered.actor.projectionRecoveryRequired).toBe(false);
    lifetime.abort();
    expect(manager.acquireExistingControl(scope, binding.applicationThreadId)).toBeUndefined();
    recovered.release();
    await manager.close();
  });

  it("observes native consumption during blocked hydration and orders projected completion behind it", async () => {
    const order: string[] = [];
    let releaseObservation!: () => void;
    const observationGate = new Promise<void>(resolve => { releaseObservation = resolve; });
    const submission = vi.fn<SubmissionCorrelationObserver>(async (_scope, _thread, observation) => {
      order.push(`submission:${observation.backendCorrelation}`);
      if (submission.mock.calls.length === 1) await observationGate;
    });
    const completion = vi.fn<AuthoritativeCompletionObserver>(() => { order.push("completion"); });
    const { driver, handle, manager } = fixture(completion, submission);
    let callbacks!: Parameters<ConversationBackendDriver["attach"]>[0];
    const lifetime = new AbortController();
    vi.mocked(driver.attach).mockImplementation(async input => {
      callbacks = input;
      input.onControlReady?.({ generation: "native-before-history", lifetime: lifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      return handle as unknown as ConversationHandle;
    });
    const establish = handle.establishProjection.bind(handle);
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
    vi.spyOn(handle, "establishProjection").mockImplementation(async input => {
      await historyGate;
      return establish(input);
    });
    handle.establishmentSnapshots[0]!.turnsById["turn-1"]!.completionCorrelations = ["native-consumed"];
    const acquiring = manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    await vi.waitFor(() => expect(callbacks).toBeDefined());
    callbacks.onSubmissionObserved?.({ backendCorrelation: "native-consumed" });
    await vi.waitFor(() => expect(submission).toHaveBeenCalledOnce());
    expect(submission).toHaveBeenCalledWith(scope, binding.applicationThreadId, { backendCorrelation: "native-consumed" });
    expect(completion).not.toHaveBeenCalled();
    releaseHistory();
    const acquired = await acquiring;
    expect(completion).not.toHaveBeenCalled();
    releaseObservation();
    await vi.waitFor(() => expect(order).toEqual([
      "submission:native-consumed", "submission:native-consumed", "completion",
    ]));
    acquired.release();
    await manager.close();
  });

  it.each(["replaced", "revoked", "closed"] as const)(
    "fences queued native observations when their exact control is %s", async disposition => {
      let releaseObservation!: () => void;
      const gate = new Promise<void>(resolve => { releaseObservation = resolve; });
      const submission = vi.fn<SubmissionCorrelationObserver>(async () => { await gate; });
      const { driver, handle, manager } = fixture(undefined, submission);
      let callbacks!: Parameters<ConversationBackendDriver["attach"]>[0];
      const lifetime = new AbortController();
      vi.mocked(driver.attach).mockImplementation(async input => {
        callbacks = input;
        return handle as unknown as ConversationHandle;
      });
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      callbacks.onSubmissionObserved?.({ backendCorrelation: "without-control" });
      callbacks.onControlReady?.({ generation: "old-owner", lifetime: lifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      callbacks.onSubmissionObserved?.({ backendCorrelation: "first" });
      await vi.waitFor(() => expect(submission).toHaveBeenCalledOnce());
      callbacks.onSubmissionObserved?.({ backendCorrelation: "queued-old-owner" });
      let closing: Promise<void> | undefined;
      if (disposition === "replaced") {
        callbacks.onControlReady?.({ generation: "new-owner", lifetime: new AbortController().signal,
          interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      } else if (disposition === "revoked") {
        lifetime.abort();
      } else {
        acquired.release();
        closing = manager.close();
      }
      releaseObservation();
      await closing;
      // A fresh valid notification provides a deterministic drain boundary.
      if (disposition === "replaced") {
        callbacks.onSubmissionObserved?.({ backendCorrelation: "new-owner-observed" });
        await vi.waitFor(() => expect(submission).toHaveBeenCalledTimes(2));
      }
      if (disposition !== "closed") {
        acquired.release();
        await manager.close();
      }
      expect(submission.mock.calls.map(([, , observed]) => observed.backendCorrelation)).toEqual(
        disposition === "replaced" ? ["first", "new-owner-observed"] : ["first"],
      );
    },
  );

  it("orders Stop after an admitted first native submit, without taking the projection mailbox", async () => {
    const { driver, handle, manager } = fixture();
    const lifetime = new AbortController();
    vi.mocked(driver.attach).mockImplementation(async input => {
      input.onControlReady?.({ generation: "first-submit-owner", lifetime: lifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      return handle as unknown as ConversationHandle;
    });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const control = manager.acquireExistingControl(scope, binding.applicationThreadId)!;
    let accept!: () => void;
    handle.submit.mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({ accepted: true, reconciliationToken: "first" }); }));
    const submitting = acquired.actor.submit({ applicationOperationId: "first", source: { kind: "user" }, mutationId: "first", reconciliationToken: "first",
      text: "hello", contextExcerpts: [], attachments: [], taskContexts: [] });
    await vi.waitFor(() => expect(handle.submit).toHaveBeenCalledOnce());
    const onDispatch = vi.fn(() => expect(handle.interrupt).not.toHaveBeenCalled());
    const stopping = control.control.interrupt({ applicationOperationId: "stop-first", deadlineAt: Date.now() + 30_000 }, onDispatch);
    await Promise.resolve();
    expect(handle.interrupt).not.toHaveBeenCalled();
    expect(onDispatch).not.toHaveBeenCalled();
    accept();
    await Promise.all([submitting, stopping]);
    expect(handle.interrupt).toHaveBeenCalledOnce();
    expect(onDispatch).toHaveBeenCalledOnce();
    control.release(); acquired.release(); await manager.close();
  });

  it("dispatches Stop while an ordered provider feature RPC is pending and keeps starts ordered", async () => {
    const { driver, handle, manager } = fixture();
    const lifetime = new AbortController();
    vi.mocked(driver.attach).mockImplementation(async input => {
      input.onControlReady?.({ generation: "speed-owner", lifetime: lifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      return handle as unknown as ConversationHandle;
    });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const control = manager.acquireExistingControl(scope, binding.applicationThreadId)!;
    let finish!: () => void;
    const entered = vi.fn();
    const feature = acquired.actor.runProviderFeatureMutation(async () => {
      entered(); await new Promise<void>(resolve => { finish = resolve; });
    });
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
    const starting = acquired.actor.submit({ applicationOperationId: "after-speed", source: { kind: "user" },
      mutationId: "after-speed", reconciliationToken: "after-speed", text: "next", contextExcerpts: [], attachments: [], taskContexts: [] });
    try {
      await control.control.interrupt({ applicationOperationId: "stop-during-speed", deadlineAt: Date.now() + 30_000 });
      expect(handle.interrupt).toHaveBeenCalledOnce();
      expect(handle.submit).not.toHaveBeenCalled();
    } finally { finish(); }
    await Promise.all([feature, starting]);
    expect(handle.submit).toHaveBeenCalledOnce();
    control.release(); acquired.release(); await manager.close();
  });

  it("does not send an expired Stop after a blocked native submission finishes", async () => {
    vi.useFakeTimers();
    const { driver, handle, manager } = fixture();
    const lifetime = new AbortController();
    vi.mocked(driver.attach).mockImplementation(async input => {
      input.onControlReady?.({ generation: "delayed-submit-owner", lifetime: lifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      return handle as unknown as ConversationHandle;
    });
    let accept!: () => void;
    try {
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      const control = manager.acquireExistingControl(scope, binding.applicationThreadId)!;
      handle.submit.mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({ accepted: true, reconciliationToken: "first" }); }));
      const submitting = acquired.actor.submit({ applicationOperationId: "first", source: { kind: "user" }, mutationId: "first", reconciliationToken: "first",
        text: "hello", contextExcerpts: [], attachments: [], taskContexts: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.submit).toHaveBeenCalledOnce();
      const onDispatch = vi.fn();
      const stopping = control.control.interrupt({ applicationOperationId: "expired-stop", deadlineAt: Date.now() + 30_000 }, onDispatch).catch(error => error);
      await vi.advanceTimersByTimeAsync(30_000);
      accept(); await submitting;
      expect(await stopping).toMatchObject({ crossedSubmissionBoundary: false });
      expect(handle.interrupt).not.toHaveBeenCalled();
      expect(onDispatch).not.toHaveBeenCalled();
      control.release(); acquired.release();
    } finally { accept?.(); await manager.close(); vi.useRealTimers(); }
  });

  it("bounds failed initial hydration retention while a borrowed control pins the owner", async () => {
    vi.useFakeTimers();
    const { driver, handle, manager } = fixture(undefined, undefined, 100);
    const lifetime = new AbortController();
    vi.mocked(driver.attach).mockImplementation(async input => {
      input.onControlReady?.({ generation: "failed-owner", lifetime: lifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      return handle as unknown as ConversationHandle;
    });
    vi.spyOn(handle, "establishProjection").mockRejectedValue(new Error("permanent history failure"));
    try {
      await expect(manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver }, { idleRelease: "evict" })).rejects.toThrow("permanent history failure");
      const control = manager.acquireExistingControl(scope, binding.applicationThreadId)!;
      await vi.advanceTimersByTimeAsync(100);
      expect(handle.close).not.toHaveBeenCalled();
      control.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(handle.close).toHaveBeenCalledOnce();
      expect(manager.captureUnprojectedGeneration(scope, binding.applicationThreadId)).toBeUndefined();
    } finally { await manager.close(); vi.useRealTimers(); }
  });

  it("keeps archive strict but permits exact force reset of a failed initial projection without a coordinator entry", async () => {
    const current = detachFixture();
    const lifetime = new AbortController();
    vi.mocked(current.driver.attach).mockImplementation(async input => {
      input.onControlReady?.({ generation: "failed-owner", lifetime: lifetime.signal,
        interrupt: current.handle.interrupt, reconcileInterrupt: current.handle.reconcileInterrupt });
      return current.handle as unknown as ConversationHandle;
    });
    vi.spyOn(current.handle, "establishProjection").mockRejectedValue(new Error("permanent history failure"));
    await expect(current.coordinator.acquire(scope, binding.applicationThreadId)).rejects.toThrow("permanent history failure");
    const expected = await current.coordinator.captureLoadedRuntime(scope, binding.applicationThreadId);
    expect(expected).toMatchObject({ threadId: binding.applicationThreadId, runState: "starting" });
    const archive = vi.fn(async () => undefined);
    await expect(current.coordinator.runWithRuntimeRetired(scope, binding.applicationThreadId, archive)).rejects.toBeInstanceOf(ThreadRuntimeNotIdleError);
    expect(archive).not.toHaveBeenCalled();
    expect(await current.coordinator.forceResetLoadedRuntime(scope, binding.applicationThreadId, { ...expected!, generation: "stale" })).toBe(false);
    expect(current.handle.close).not.toHaveBeenCalled();
    expect(await current.coordinator.forceResetLoadedRuntime(scope, binding.applicationThreadId, expected!)).toBe(true);
    expect(current.handle.close).toHaveBeenCalledOnce();
    expect(current.handle.interrupt).not.toHaveBeenCalled();
    await current.coordinator.close(); await current.manager.close();
  });

  it("reclaims failed first hydration under budget pressure without accumulating unreachable owners", async () => {
    const current = fixture(undefined, undefined, 60_000, undefined, 2);
    const second = new FakeHandle([]);
    const third = new FakeHandle([]);
    const lifetime = new AbortController();
    vi.mocked(current.driver.attach).mockImplementationOnce(async input => {
      input.onControlReady?.({ generation: "failed-budget-owner", lifetime: lifetime.signal,
        interrupt: current.handle.interrupt, reconcileInterrupt: current.handle.reconcileInterrupt });
      return current.handle as unknown as ConversationHandle;
    }).mockResolvedValueOnce(second as unknown as ConversationHandle).mockResolvedValueOnce(third as unknown as ConversationHandle);
    vi.spyOn(current.handle, "establishProjection").mockRejectedValue(new Error("permanent history failure"));
    const target = { scope, binding, workspace, opaqueBindingDetail: "opaque", driver: current.driver };
    await expect(current.manager.acquire(target)).rejects.toThrow("permanent history failure");
    const held = await current.manager.acquire({ ...target, binding: { ...binding, applicationThreadId: "healthy-held", backendConversationId: "healthy-held-native" } });
    const replacement = await current.manager.acquire({ ...target, binding: { ...binding, applicationThreadId: "healthy-other-thread", backendConversationId: "healthy-other-native" } });
    expect(current.handle.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();
    held.release(); replacement.release(); await current.manager.close();
  });

  it("drains every concurrent shutdown waiter for the same borrowed native control", async () => {
    const { driver, handle, lease, manager } = fixture();
    const lifetime = new AbortController();
    vi.mocked(driver.attach).mockImplementation(async input => {
      input.onControlReady?.({
        generation: "shared-drain-owner", lifetime: lifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt,
      });
      return handle as unknown as ConversationHandle;
    });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const borrowed = manager.acquireExistingControl(scope, binding.applicationThreadId)!;
    acquired.release();
    let observedNativeStop!: () => void;
    const nativeStopStarted = new Promise<void>(resolve => { observedNativeStop = resolve; });
    const retireLocalRuntime = vi.fn(async () => "retired");
    const stopping = manager.runWithRuntimesStopped({
      scope, applicationThreadIds: [binding.applicationThreadId],
      stopOwnedResources: async () => { observedNativeStop(); },
      detachCoordinatorRuntimes: async () => undefined,
      retireLocalRuntime,
    });
    await nativeStopStarted;
    const closing = manager.close();
    expect(handle.close).not.toHaveBeenCalled();
    borrowed.release();
    await expect(Promise.all([stopping, closing])).resolves.toEqual(["retired", undefined]);
    expect(retireLocalRuntime).toHaveBeenCalledOnce();
    expect(handle.close).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("pins the owner while a control lease is borrowed and rejects revoked control", async () => {
    vi.useFakeTimers();
    const { driver, handle, manager } = fixture();
    const lifetime = new AbortController();
    vi.mocked(driver.attach).mockImplementation(async input => {
      input.onControlReady?.({ generation: "native-owner-1", lifetime: lifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      return handle as unknown as ConversationHandle;
    });
    try {
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      const control = manager.acquireExistingControl(scope, binding.applicationThreadId)!;
      acquired.release();
      await vi.advanceTimersByTimeAsync(50);
      expect(handle.close).not.toHaveBeenCalled();
      lifetime.abort();
      await expect(control.control.interrupt({ applicationOperationId: "stale-control", deadlineAt: Date.now() + 30_000 }))
        .rejects.toMatchObject({ crossedSubmissionBoundary: false });
      control.release();
      await vi.advanceTimersByTimeAsync(50);
      expect(handle.close).toHaveBeenCalledOnce();
    } finally { await manager.close(); vi.useRealTimers(); }
  });

  it("passes conversation Stop to native control without an application turn precondition", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const input = { applicationOperationId: "conversation-stop", deadlineAt: Date.now() + 30_000 };
    await acquired.actor.interrupt(input);
    expect(handle.interrupt).toHaveBeenCalledWith(input);
    acquired.release();
    await manager.close();
  });

  it("keeps resources intact when an explicit Stop outcome is unknown", async () => {
    const { driver, handle, lease, manager } = fixture();
    handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    handle.interrupt.mockRejectedValueOnce(new BackendError({ category: "unavailable", retryable: true,
      crossedSubmissionBoundary: true, safeMessage: "The Stop outcome is unknown." }));
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    await expect(acquired.actor.interrupt({ applicationOperationId: "stop-unknown", deadlineAt: Date.now() + 30_000 }))
      .rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(handle.close).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();
    expect(acquired.actor.closed).toBe(false);
    acquired.release();
    await manager.close();
  });

  it("shares one actor, lease, handle, and projection across concurrent clients", async () => {
    const { driver, environments, handle, manager } = fixture();
    const input = {
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    };
    const [first, second] = await Promise.all([
      manager.acquire(input),
      manager.acquire(input),
    ]);

    expect(first.actor).toBe(second.actor);
    expect(environments.acquireLease).toHaveBeenCalledOnce();
    expect(driver.attach).toHaveBeenCalledOnce();
    expect(handle.establishCount).toBe(1);
    const initialGeneration = first.actor.timeline.generation;
    const received: string[] = [];
    const unsubscribeFirst = first.actor.subscribe((event) => {
      received.push(event.type);
    });
    const unsubscribeSecond = second.actor.subscribe(() => undefined);
    expect(second.actor.timeline.generation).toBe(initialGeneration);
    expect(handle.establishCount).toBe(1);

    unsubscribeFirst();
    unsubscribeSecond();
    first.release();
    second.release();
    await manager.close();
    expect(received).toEqual(["projection_replaced"]);
  });

  it("captures the actor-maintained state without rereading the backend", async () => {
    const { driver, handle, manager } = fixture();
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    handle.backendCapabilities.mockClear();
    handle.usage.mockClear();
    handle.history.mockClear();

    const captured = await acquired.actor.captureSnapshotState();
    const capturedItem =
      captured.timeline.itemsById[Object.keys(captured.timeline.itemsById)[0]!];
    expect(captured.backendCapabilities.revision).toBe("1");
    expect(captured.usage).toEqual({});
    expect(capturedItem).toMatchObject({ markdown: { text: "hello" } });
    expect(handle.backendCapabilities).not.toHaveBeenCalled();
    expect(handle.usage).not.toHaveBeenCalled();
    expect(handle.history).not.toHaveBeenCalled();
    acquired.release();
    await manager.close();
  });

  it("establishes a safe history boundary and normalizes older pages in the actor mailbox", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentHistories[0] = {
      operational: true,
      previousCursor: "native-boundary",
    };
    handle.history.mockResolvedValueOnce({
      orderedBackendTurnIds: ["turn-older"],
      turnsById: {
        "turn-older": {
          backendTurnId: "turn-older",
          status: "completed",
          orderedBackendItemIds: [],
        },
      },
      itemsById: {},
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    const captured = await acquired.actor.captureSnapshotState();
    expect(captured.history).toEqual({
      operational: true,
      previousCursor: "native-boundary",
    });
    expect(handle.history).not.toHaveBeenCalled();
    const older = await acquired.actor.history({
      cursor: "native-boundary",
      limit: 100,
    });
    expect(older.generation).toBe(captured.timeline.generation);
    expect(older.page.orderedTurnIds).toHaveLength(1);
    expect(JSON.stringify(older.page)).not.toContain("turn-older");
    expect(handle.history).toHaveBeenCalledOnce();

    acquired.release();
    await manager.close();
  });

  it("selects the same summary text and digest from a live and a historical settled reply", async () => {
    const base = snapshot();
    const turn = { ...base.turnsById["turn-1"]!, orderedBackendItemIds: ["progress", "final"] };
    const assistant = (id: string, phase: "provisional" | "final", order: number) => ({
      backendItemId: id, backendTurnId: "turn-1", semanticKind: "assistant_message" as const,
      responsePhase: phase, status: "completed" as const, sourceOrder: order, markdown: {text: id},
    });
    const page: BackendHistoryPage = {
      orderedBackendTurnIds: ["turn-1"], turnsById: {"turn-1": turn},
      itemsById: {progress: assistant("progress", "provisional", 0), final: assistant("final", "final", 1)},
    };
    const values = [];
    for (const historical of [false, true]) {
      const {driver, handle, manager} = fixture();
      handle.establishmentSnapshots[0] = historical
        ? {orderedBackendTurnIds: [], turnsById: {}, itemsById: {}, runState: "idle"}
        : {orderedBackendTurnIds: [...page.orderedBackendTurnIds], turnsById: {...page.turnsById}, itemsById: {...page.itemsById}, runState: "idle"};
      handle.establishmentHistories[0] = {operational: true, previousCursor: "previous"};
      handle.locateTurn.mockResolvedValueOnce({status: "found", page});
      const acquired = await manager.acquire({scope, binding, workspace, opaqueBindingDetail: "opaque", driver});
      try {
        values.push(await acquired.actor.readSummarySource(projectedTurnId));
        expect(handle.locateTurn).toHaveBeenCalledTimes(historical ? 1 : 0);
      } finally { acquired.release(); await manager.close(); }
    }
    expect(values[0]).toMatchObject({userText: null, replyText: "final", outcome: "completed"});
    expect(values[0]).toEqual(values[1]);
  });

  it("locates and normalizes one historical turn while the active head is running", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots.splice(0, 1, snapshot("running"));
    handle.establishmentHistories[0] = {
      operational: true,
      previousCursor: "native-boundary",
    };
    const targetTurnId = applicationTurnIdForBackendTurn({
      backendInstanceId: binding.backendInstanceId,
      sourceApplicationThreadId: binding.applicationThreadId,
      backendTurnId: "turn-older",
    });
    handle.locateTurn.mockImplementationOnce(async (input) => {
      expect(input.maximumTurnCandidates).toBe(12_800);
      expect(input.matchesBackendTurnId("turn-older")).toBe(true);
      expect(input.matchesBackendTurnId("turn-other")).toBe(false);
      return {
        status: "found",
        page: {
          orderedBackendTurnIds: ["turn-older"],
          turnsById: {
            "turn-older": {
              backendTurnId: "turn-older",
              status: "completed",
              endedBy: "agent_settled",
              orderedBackendItemIds: ["item-older"],
            },
          },
          itemsById: {
            "item-older": {
              backendItemId: "item-older",
              backendTurnId: "turn-older",
              semanticKind: "assistant_message",
              status: "completed",
              sourceOrder: 0,
              markdown: { text: "older answer" },
            },
          },
        },
      };
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    const result = await acquired.actor.locateTurn({ targetTurnId });

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected located turn");
    expect(result.page.orderedTurnIds).toEqual([targetTurnId]);
    expect(result.page.turnsById[targetTurnId]).toMatchObject({
      id: targetTurnId,
      status: "completed",
    });
    expect(JSON.stringify(result)).not.toContain("turn-older");

    acquired.release();
    await manager.close();
  });

  it("rejects a malformed targeted backend page", async () => {
    const { driver, handle, manager } = fixture();
    const targetTurnId = applicationTurnIdForBackendTurn({
      backendInstanceId: binding.backendInstanceId,
      sourceApplicationThreadId: binding.applicationThreadId,
      backendTurnId: "turn-older",
    });
    handle.locateTurn.mockResolvedValueOnce({
      status: "found",
      page: {
        orderedBackendTurnIds: ["turn-older"],
        turnsById: {
          "turn-older": {
            backendTurnId: "turn-older",
            status: "completed",
            endedBy: "agent_settled",
            orderedBackendItemIds: [],
          },
        },
        itemsById: {},
        previousCursor: "native-secret",
      },
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    await expect(
      acquired.actor.locateTurn({ targetTurnId }),
    ).rejects.toMatchObject({
      category: "invalid_state",
      retryable: false,
    });

    acquired.release();
    await manager.close();
  });

  it("aborts queued and in-flight history before preserving Submit mailbox order", async () => {
    const { driver, handle, manager } = fixture();
    const order: string[] = [];
    let historyStarted!: () => void;
    const historyStart = new Promise<void>((resolve) => {
      historyStarted = resolve;
    });
    handle.history.mockImplementation(async (input) => {
      order.push("history-start");
      historyStarted();
      return await new Promise<BackendHistoryPage>((_resolve, reject) => {
        expect(input.signal).toBeDefined();
        input.signal!.addEventListener(
          "abort",
          () => {
            order.push("history-abort");
            reject(input.signal!.reason);
          },
          { once: true },
        );
      });
    });
    handle.submit.mockImplementation(async (input) => {
      order.push(input.applicationOperationId);
      return {
        accepted: true as const,
        reconciliationToken: input.reconciliationToken,
      };
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    const inFlightHistoryFailure = acquired.actor
      .history({ limit: 100 })
      .catch((error: unknown) => error);
    await historyStart;
    const queuedHistoryFailure = acquired.actor
      .history({ cursor: "queued", limit: 100 })
      .catch((error: unknown) => error);
    const submit = (applicationOperationId: string) =>
      acquired.actor.submit({
        applicationOperationId,
        mutationId: `mutation-${applicationOperationId}`,
        source: { kind: "user" },
        reconciliationToken: `receipt-${applicationOperationId}`,
        text: applicationOperationId,
        contextExcerpts: [],
        taskContexts: [],
        attachments: [],
      });
    const firstSubmit = submit("submit-one");
    const secondSubmit = submit("submit-two");

    await expect(inFlightHistoryFailure).resolves.toMatchObject({
      message: "conversation_actor_history_preempted_by_mutation",
    });
    await expect(queuedHistoryFailure).resolves.toMatchObject({
      message: "conversation_actor_history_preempted_by_mutation",
    });
    await expect(firstSubmit).resolves.toMatchObject({ accepted: true });
    await expect(secondSubmit).resolves.toMatchObject({ accepted: true });
    expect(handle.history).toHaveBeenCalledOnce();
    expect(order).toEqual([
      "history-start",
      "history-abort",
      "submit-one",
      "submit-two",
    ]);

    acquired.release();
    await manager.close();
  });

  it("fails closed when an atomic history boundary contradicts backend capabilities", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentHistories[0] = {
      operational: true,
      previousCursor: "must-not-be-used",
    };
    handle.backendCapabilities.mockResolvedValueOnce({
      ...(await handle.backendCapabilities()),
      supportsHistory: false,
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    expect((await acquired.actor.captureSnapshotState()).history).toEqual({
      operational: false,
    });
    expect(handle.history).not.toHaveBeenCalled();
    acquired.release();
    await manager.close();
  });

  it.each([false, true])(
    "gates nonblocking question workflow on advertised support (%s)",
    async (supported) => {
      const { driver, handle, manager } = fixture();
      handle.establishmentSnapshots[0] = snapshot("running");
      const capabilities = await handle.backendCapabilities();
      handle.backendCapabilities.mockResolvedValue({
        ...capabilities,
        nonblockingQuestions: supported,
      });
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });
      const events: ConversationActorEvent[] = [];
      acquired.actor.subscribe((event) => events.push(event));
      handle.emit(0, {
        type: "item_updated",
        item: {
          ...snapshot("running").itemsById["item-1"]!,
          semanticKind: "assistant_message",
          markdown: { text: "Question" },
          nonblockingQuestions: {
            questions: [{ title: "Continue?", options: null }],
          },
        },
      });
      await vi.waitFor(() =>
        expect(
          Object.values(acquired.actor.timeline.itemsById)[0],
        ).toMatchObject({
          nonblockingQuestions: {
            questions: [{ title: "Continue?", options: null }],
          },
        }),
      );
      expect(
        events.filter((event) => event.type === "nonblocking_questions"),
      ).toHaveLength(supported ? 1 : 0);
      acquired.release();
      await manager.close();
    },
  );

  it("checks a delegated response inside the actor mailbox immediately before submitting it", async () => {
    const { manager, driver, handle } = fixture();
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    handle.respond.mockImplementationOnce(async () => { await held; return undefined; });
    try {
      const first = acquired.actor.respond({
        applicationOperationId: "first", interactionId: "first-request", kind: "cancel",
      });
      await vi.waitFor(() => expect(handle.respond).toHaveBeenCalledOnce());
      let granted = true;
      const second = acquired.actor.respond({
        applicationOperationId: "second", interactionId: "second-request", kind: "decision",
        selectedActionId: "allow_once", delegated: true,
      }, () => {
        if (!granted) throw new Error("revoked");
      });
      granted = false;
      release();
      await first;
      await expect(second).rejects.toThrow("revoked");
      expect(handle.respond).toHaveBeenCalledOnce();
    } finally {
      release();
      acquired.release();
      await manager.close();
    }
  });

  it("serializes mutations with driver events and replaces atomically after invalidation", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots.push(snapshot("idle", "authoritative"));
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    let releaseSubmit!: () => void;
    handle.submit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSubmit = () =>
            resolve({
              accepted: true,
              reconciliationToken: "receipt",
            });
        }),
    );
    const events: string[] = [];
    acquired.actor.subscribe((event) => events.push(event.type));
    const submitting = acquired.actor.submit({
      applicationOperationId: "operation-1",
      source: { kind: "user" },
      mutationId: "mutation-1",
      reconciliationToken: "mutation-1",
      text: "hello",
      contextExcerpts: [],
      attachments: [],
      taskContexts: [],
    });
    handle.emit(0, {
      type: "resnapshot_required",
      reason: "ambiguous_correlation",
    });
    await Promise.resolve();
    expect(handle.establishCount).toBe(1);

    await vi.waitFor(() => expect(handle.submit).toHaveBeenCalled());
    releaseSubmit();
    await submitting;
    await vi.waitFor(() => expect(handle.establishCount).toBe(2));
    expect(handle.history).not.toHaveBeenCalled();
    expect(events).toEqual(["projection_replaced", "projection_replaced"]);
    expect(acquired.actor.timeline.itemsById).toEqual(
      expect.objectContaining({
        [Object.keys(acquired.actor.timeline.itemsById)[0]!]:
          expect.objectContaining({ markdown: { text: "authoritative" } }),
      }),
    );
    acquired.release();
    await manager.close();
  });

  it.each([
    { label: "proved fixed history limit", futile: true, attempts: 1 },
    { label: "legacy non-retryable remote error", futile: false, attempts: 3 },
  ])("preserves the recovery disposition for $label", async ({ futile, attempts }) => {
    const { driver, handle, manager } = fixture();
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const failure = new BackendError({ category: "unavailable", retryable: false, crossedSubmissionBoundary: false,
      safeMessage: "Native history unavailable.", backendCode: futile ? "fixed_limit" : "codex_remote_-32000",
      ...(futile ? { projectionRecovery: "futile" as const } : {}) });
    const establishment = vi.spyOn(handle, "establishProjection").mockRejectedValue(failure);
    const received: ConversationActorEvent[] = [];
    acquired.actor.subscribe(event => received.push(event));
    handle.emit(0, { type: "resnapshot_required", reason: "contradictory_state" });
    await vi.waitFor(() => expect(received.some(event => event.type === "backend_event" && event.event.type === "notice")).toBe(true));
    expect(establishment).toHaveBeenCalledTimes(attempts);
    expect(acquired.actor.projectionRecoveryRequired).toBe(true);
    acquired.release(); await manager.close();
  });

  it("retries projection replacement and surfaces a terminal recovery failure", async () => {
    const { driver, handle, manager } = fixture();
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const establishment = vi
      .spyOn(handle, "establishProjection")
      .mockRejectedValueOnce(new Error("replacement-failed-1"))
      .mockRejectedValueOnce(new Error("replacement-failed-2"))
      .mockRejectedValueOnce(new Error("replacement-failed-3"));
    const received: ConversationActorEvent[] = [];
    const recoveryStateAtNotice: boolean[] = [];
    expect(acquired.actor.projectionRecoveryRequired).toBe(false);
    acquired.actor.subscribe((event) => {
      received.push(event);
      if (event.type === "backend_event" && event.event.type === "notice") {
        recoveryStateAtNotice.push(acquired.actor.projectionRecoveryRequired);
      }
    });

    handle.emit(0, {
      type: "resnapshot_required",
      reason: "contradictory_state",
    });

    await vi.waitFor(() => expect(establishment).toHaveBeenCalledTimes(3));
    await vi.waitFor(() =>
      expect(received).toContainEqual(
        expect.objectContaining({
          type: "backend_event",
          event: expect.objectContaining({
            type: "notice",
            notice: expect.objectContaining({
              tone: "error",
              message: {
                text: "Conversation synchronization failed. Reopen the thread to retry.",
              },
            }),
          }),
        }),
      ),
    );
    expect(acquired.actor.projectionRecoveryRequired).toBe(true);
    expect(recoveryStateAtNotice).toEqual([true]);
    const failedGeneration = acquired.actor.timeline.generation;
    handle.establishmentSnapshots[1] = snapshot("idle", "recovered");
    const reopened = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    expect(establishment).toHaveBeenCalledTimes(4);
    expect(handle.establishCount).toBe(2);
    expect(reopened.actor.projectionRecoveryRequired).toBe(false);
    expect(reopened.actor.timeline.generation).not.toBe(failedGeneration);
    reopened.release();
    acquired.release();
    await manager.close();
  });

  it.each(["not accepted", "tracking lost"])("clears a boundary-crossing submission latch after reconciliation (%s)", async resolution => {
    const remove = vi.fn(() => true);
    const deliveryInputSnapshots = {
      prepare: vi.fn(),
      find: vi.fn(() => undefined),
      remove,
    } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(
      undefined,
      undefined,
      10,
      deliveryInputSnapshots,
    );
    handle.submit.mockRejectedValueOnce(
      new BackendError({
        category: "overloaded",
        retryable: true,
        crossedSubmissionBoundary: true,
        safeMessage: "Submission outcome is unknown.",
      }),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    await expect(
      acquired.actor.submit({
        applicationOperationId: "uncertain-submit",
        source: { kind: "user" },
        mutationId: "uncertain-submit",
        reconciliationToken: "uncertain-submit",
        text: "hello",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      }),
    ).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(acquired.actor.canEvict).toBe(false);
    expect(remove).not.toHaveBeenCalled();

    expect(acquired.actor.startingSubmitId).toBeUndefined();
    await acquired.actor.reconcileSubmissionTrackingEnded("different-submit");
    expect(acquired.actor.canEvict).toBe(false);
    if (resolution === "not accepted") {
      await acquired.actor.reconcileSubmissionNotAccepted("uncertain-submit");
      expect(remove).toHaveBeenCalledExactlyOnceWith(scope, binding.applicationThreadId, "uncertain-submit");
    } else {
      await acquired.actor.reconcileSubmissionTrackingEnded("uncertain-submit");
      expect(remove).not.toHaveBeenCalled();
    }
    expect(acquired.actor.canEvict).toBe(true);
    acquired.release();
    await manager.close();
  });

  it("closes in reverse ownership order exactly once", async () => {
    const { closeOrder, driver, handle, lease, manager } = fixture();
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    acquired.release();
    expect(driver.attach).toHaveBeenCalledOnce();
    await manager.close();
    await manager.close();

    expect(closeOrder).toEqual([
      "unsubscribe-0",
      "handle-close",
      "lease-release",
    ]);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("releases the environment lease when backend attach fails", async () => {
    const { driver, lease, manager } = fixture();
    vi.mocked(driver.attach).mockRejectedValueOnce(new Error("attach failed"));

    await expect(
      manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      }),
    ).rejects.toThrow("attach failed");

    expect(lease.release).toHaveBeenCalledOnce();
    await manager.close();
  });

  it("coalesces growing item replacements and flushes terminal state", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const events: string[] = [];
    acquired.actor.subscribe((event) => {
      if (event.type === "projection_replaced") {
        events.push("snapshot");
        return;
      }
      if (event.type === "projection_events") {
        const item = event.events.find(
          (candidate) => candidate.type === "item_upsert",
        );
        if (item?.type === "item_upsert" && "markdown" in item.item) {
          events.push(`${item.item.status}:${item.item.markdown.text}`);
        }
      }
    });
    const initial = snapshot("running", "a").itemsById["item-1"]!;
    if (initial.semanticKind !== "assistant_message") {
      throw new Error("expected_assistant_message");
    }
    handle.emit(0, {
      type: "item_updated",
      item: { ...initial, markdown: { text: "ab" } },
    });
    handle.emit(
      0,
      {
        type: "item_updated",
        item: { ...initial, markdown: { text: "abc" } },
      },
      1,
    );
    handle.emit(
      0,
      {
        type: "item_completed",
        item: {
          ...initial,
          status: "completed",
          markdown: { text: "final" },
        },
      },
      2,
    );

    await vi.waitFor(() =>
      expect(events).toEqual(["snapshot", "streaming:ab", "completed:final"]),
    );
    acquired.release();
    await manager.close();
  });

  it("keeps the closing actor registered until idle eviction finishes", async () => {
    vi.useFakeTimers();
    try {
      const first = fixture();
      let releaseClose!: () => void;
      first.handle.close.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            releaseClose = () => {
              first.closeOrder.push("handle-close");
              resolve(undefined);
            };
          }),
      );
      const secondHandle = new FakeHandle(first.closeOrder);
      first.driver.attach = vi
        .fn()
        .mockResolvedValueOnce(first.handle as unknown as ConversationHandle)
        .mockImplementationOnce(async () => {
          first.closeOrder.push("second-attach");
          return secondHandle as unknown as ConversationHandle;
        });
      const input = {
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver: first.driver,
      };
      const acquired = await first.manager.acquire(input);
      acquired.release();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.handle.close).toHaveBeenCalledOnce();

      const reacquiring = first.manager.acquire(input);
      await Promise.resolve();
      expect(first.driver.attach).toHaveBeenCalledOnce();
      releaseClose();
      const reacquired = await reacquiring;
      expect(first.driver.attach).toHaveBeenCalledTimes(2);
      expect(first.closeOrder.indexOf("handle-close")).toBeLessThan(
        first.closeOrder.indexOf("second-attach"),
      );
      reacquired.release();
      await first.manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not evict behind an accepted mutation awaiting authoritative idle", async () => {
    vi.useFakeTimers();
    try {
      const { driver, handle, manager } = fixture();
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });
      let releaseSubmit!: () => void;
      handle.submit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseSubmit = () =>
              resolve({
                accepted: true,
                reconciliationToken: "accepted",
              });
          }),
      );
      const submitting = acquired.actor.submit({
        applicationOperationId: "operation",
        source: { kind: "user" },
        mutationId: "mutation",
        reconciliationToken: "mutation",
        text: "work",
        contextExcerpts: [],
        attachments: [],
        taskContexts: [],
      });
      acquired.release();
      await vi.advanceTimersByTimeAsync(10);
      expect(handle.close).not.toHaveBeenCalled();
      releaseSubmit();
      await submitting;
      await vi.advanceTimersByTimeAsync(100);
      expect(handle.close).not.toHaveBeenCalled();
      await manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops callbacks already queued from an obsolete establishment", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots.push(snapshot("idle", "replacement"));
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const stale = handle.establishmentListeners[0]!;
    const types: string[] = [];
    acquired.actor.subscribe((event) => types.push(event.type));
    handle.emit(0, {
      type: "resnapshot_required",
      reason: "ambiguous_correlation",
    });
    await vi.waitFor(() => expect(handle.establishCount).toBe(2));
    stale({
      handleSequence: 1,
      event: {
        type: "notice",
        notice: {
          id: "stale-notice",
          tone: "info",
          message: { text: "stale" },
          createdAt: "2026-07-30T12:00:00.000Z",
        },
      },
    });
    await Promise.resolve();
    expect(handle.establishCount).toBe(2);
    expect(types).toEqual(["projection_replaced", "projection_replaced"]);
    acquired.release();
    await manager.close();
  });

  it("publishes projected and ancillary events in driver sequence order", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const types: string[] = [];
    acquired.actor.subscribe((event) => types.push(event.type));
    const item = snapshot("running", "a").itemsById["item-1"]!;
    handle.emit(0, {
      type: "item_updated",
      item,
    });
    handle.emit(
      0,
      {
        type: "notice",
        notice: {
          id: "ordered-notice",
          tone: "info",
          message: { text: "after item" },
          createdAt: "2026-07-30T12:00:00.000Z",
        },
      },
      1,
    );
    await vi.waitFor(() =>
      expect(types).toEqual([
        "projection_replaced",
        "projection_events",
        "backend_event",
      ]),
    );
    acquired.release();
    await manager.close();
  });

  it("observes completed tool-only model feedback once, excluding token updates, unqualified text, and replay", async () => {
    const feedback = vi.fn<ModelFeedbackObserver>();
    const { driver, handle, manager } = fixture(undefined, undefined, 10, undefined, 8, undefined, undefined, undefined, feedback);
    const tool = {
      backendItemId: "tool-1", backendTurnId: "turn-1", semanticKind: "command" as const,
      status: "completed" as const, sourceOrder: 1, phase: "completed" as const,
      command: { text: "pwd" }, exitCode: 0,
    };
    const base = snapshot("running", "partial tokens");
    const initial: BackendConversationSnapshot = withModelFeedbackUser({
      ...base,
      turnsById: { "turn-1": { ...base.turnsById["turn-1"]!, orderedBackendItemIds: ["item-1", "tool-1"] } },
      itemsById: { ...base.itemsById, "tool-1": tool },
    });
    handle.establishmentSnapshots[0] = initial;
    handle.establishmentSnapshots.push(initial);
    handle.history.mockResolvedValue({ orderedBackendTurnIds: ["turn-1"], turnsById: initial.turnsById, itemsById: initial.itemsById });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      await acquired.actor.history({ limit: 10 });
      expect(feedback).not.toHaveBeenCalled();
      let sequence = 0;
      handle.emit(0, { type: "item_updated", item: tool }, sequence++);
      await acquired.actor.captureSnapshotState();
      expect(feedback).not.toHaveBeenCalled();
      expect(handle.establishCount).toBe(2);
      sequence = 0;
      const text = initial.itemsById["item-1"]!;
      handle.emit(1, { type: "item_updated", item: text }, sequence++);
      handle.emit(1, { type: "item_completed", item: { ...text, status: "completed" } }, sequence++);
      await acquired.actor.captureSnapshotState();
      expect(feedback).not.toHaveBeenCalled();

      const nextTool = { ...tool, backendItemId: "tool-2", sourceOrder: 2 };
      handle.emit(1, { type: "item_started", item: { ...nextTool, status: "streaming", phase: "preflight_or_executing" } }, sequence++);
      await acquired.actor.captureSnapshotState();
      expect(feedback).not.toHaveBeenCalled();
      handle.emit(1, { type: "item_completed", item: nextTool }, sequence++);
      await vi.waitFor(() => expect(feedback).toHaveBeenCalledOnce());
      expect(feedback).toHaveBeenCalledWith(scope, binding.applicationThreadId, { identity: expect.any(String), automaticRetry: false });
      handle.emit(1, { type: "resnapshot_required", reason: "ambiguous_correlation" }, sequence++);
      await vi.waitFor(() => expect(handle.establishCount).toBe(3));
      expect(feedback).toHaveBeenCalledOnce();
      handle.emit(2, { type: "run_state_changed", state: "idle" }, 0);
      handle.emit(2, { type: "item_updated", item: { ...tool, backendItemId: "late-tool", sourceOrder: 3 } }, 1);
      await acquired.actor.captureSnapshotState();
      expect(feedback).toHaveBeenCalledOnce();
    } finally { acquired.release(); await manager.close(); }
  });

  it.each([false, true])("captures automatic-retry provenance from canonical input before reporting model feedback (%s)", async automaticRetry => {
    const feedback = vi.fn<ModelFeedbackObserver>();
    const deliveryInputSnapshots = { find: vi.fn(() => ({
      tenantId: scope.tenantId, principalId: scope.principalId, threadId: binding.applicationThreadId,
      deliveryOperationId: "feedback-input", text: "Canonical input", contextExcerpts: [], taskContexts: [], attachments: [],
      ...(automaticRetry ? { origin: { kind: "automatic_retry" } } : {}), fingerprint: "fixture", createdAt: 1,
    })) } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(undefined, undefined, 10, deliveryInputSnapshots, 8, undefined, undefined, undefined, feedback);
    const initial = withModelFeedbackUser(snapshot("running", "Tool-only response"));
    handle.establishmentSnapshots[0] = initial;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      handle.emit(0, { type: "item_completed", item: {
        backendItemId: "feedback-tool", backendTurnId: "turn-1", semanticKind: "command", status: "completed", sourceOrder: 2,
        phase: "completed", command: { text: "pwd" }, exitCode: 0,
      } }, 0);
      await vi.waitFor(() => expect(feedback).toHaveBeenCalledOnce());
      expect(feedback).toHaveBeenCalledWith(scope, binding.applicationThreadId, { identity: expect.any(String), automaticRetry });
    } finally { acquired.release(); await manager.close(); }
  });

  it("marks native goal model feedback as retry work even when its materialized input has ordinary origin", async () => {
    const feedback = vi.fn<ModelFeedbackObserver>();
    const deliveryInputSnapshots = { find: vi.fn(() => ({
      tenantId: scope.tenantId, principalId: scope.principalId, threadId: binding.applicationThreadId,
      deliveryOperationId: "feedback-input", text: "Start a goal", contextExcerpts: [], taskContexts: [], attachments: [],
      fingerprint: "fixture", createdAt: 1,
    })) } as unknown as DeliveryInputSnapshotRepository;
    const { driver, handle, manager } = fixture(undefined, undefined, 10, deliveryInputSnapshots, 8, undefined, undefined, undefined, feedback);
    handle.isNativeRecoveryTurn.mockImplementation(backendTurnId => backendTurnId === "turn-1");
    handle.establishmentSnapshots[0] = withModelFeedbackUser(snapshot("running", "Goal progress"));
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      handle.emit(0, { type: "item_completed", item: {
        backendItemId: "goal-tool", backendTurnId: "turn-1", semanticKind: "command", status: "completed", sourceOrder: 2,
        phase: "completed", command: { text: "pwd" }, exitCode: 0,
      } }, 0);
      await vi.waitFor(() => expect(feedback).toHaveBeenCalledOnce());
      expect(feedback).toHaveBeenCalledWith(scope, binding.applicationThreadId, {
        identity: expect.any(String), automaticRetry: true,
      });
      expect(handle.isNativeRecoveryTurn).toHaveBeenCalledWith("turn-1");
    } finally { acquired.release(); await manager.close(); }
  });

  it("does not reset retry state when model feedback has no materialized input proving its provenance", async () => {
    const feedback = vi.fn<ModelFeedbackObserver>();
    const { driver, handle, manager } = fixture(undefined, undefined, 10, undefined, 8, undefined, undefined, undefined, feedback);
    handle.establishmentSnapshots[0] = snapshot("running", "Unattributed native work");
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      handle.emit(0, { type: "item_completed", item: {
        backendItemId: "unattributed-tool", backendTurnId: "turn-1", semanticKind: "command", status: "completed", sourceOrder: 2,
        phase: "completed", command: { text: "pwd" }, exitCode: 0,
      } }, 0);
      await acquired.actor.captureSnapshotState();
      expect(feedback).not.toHaveBeenCalled();
    } finally { acquired.release(); await manager.close(); }
  });

  it.each(["provisional", "partial"] as const)("observes completed live %s feedback before a later failure despite delayed admission", async (phase) => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const order: string[] = [];
    const submission = vi.fn<SubmissionCorrelationObserver>(async () => { entered(); await gate; });
    const feedback = vi.fn<ModelFeedbackObserver>(() => { order.push("feedback"); throw new Error("passive-observer-failure"); });
    const completion = vi.fn<AuthoritativeCompletionObserver>(() => { order.push("completion"); });
    const { driver, handle, manager } = fixture(completion, submission, 10, undefined, 8, undefined, undefined, undefined, feedback);
    const base = snapshot("running", "Completed feedback");
    const initial = withModelFeedbackUser({ ...base, turnsById: { "turn-1": { ...base.turnsById["turn-1"]!, completionCorrelations: ["accepted-input"] } } });
    handle.establishmentSnapshots[0] = initial;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      await waiting;
      const item = { ...initial.itemsById["item-1"]!, semanticKind: "assistant_message" as const,
        status: "completed" as const, responsePhase: phase, markdown: { text: "Completed feedback" } };
      handle.emit(0, { type: "item_completed", item, liveProgress: true }, 0);
      handle.emit(0, { type: "item_updated", item: { ...item, responsePhase: phase === "partial" ? "provisional" : "partial" }, liveProgress: true }, 1);
      handle.emit(0, { type: "turn_completed", turn: { ...initial.turnsById["turn-1"]!, status: "failed" } }, 2);
      handle.emit(0, { type: "run_state_changed", state: "failed" }, 3);
      await acquired.actor.captureSnapshotState();
      expect(handle.establishCount).toBe(1);
      expect(acquired.actor.timeline.runState).toBe("failed");
      expect(feedback).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(completion).toHaveBeenCalledOnce());
      expect(feedback).toHaveBeenCalledOnce();
      expect(order).toEqual(["feedback", "completion"]);
    } finally { release(); acquired.release(); await manager.close(); }
  });

  it.each(["stream", "item_done", "authority_lost"] as const)(
    "captures live final recipients before ordered submission and fences pending text at %s",
    async (end) => {
      let release!: () => void;
      const admission = new Promise<void>(resolve => { release = resolve; });
      const submission = vi.fn<SubmissionCorrelationObserver>(() => admission);
      const observation = { observe: vi.fn(), finish: vi.fn() };
      const capture = vi.fn(() => observation);
      const { driver, handle, manager } = fixture(undefined, submission, 10, undefined, 8,
        undefined, undefined, undefined, undefined, capture);
      const baseline = snapshot("running", "Previous feedback");
      baseline.turnsById["turn-1"]!.completionCorrelations = ["accepted"];
      handle.establishmentSnapshots[0] = baseline;
      handle.establishmentSnapshots.push(baseline);
      const capabilities = await handle.backendCapabilities();
      handle.backendCapabilities.mockResolvedValue({ ...capabilities, liveSpeechStarts: { final: true, provisional: false } });
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      const item = { backendTurnId: "turn-1", backendItemId: "early-answer", status: "streaming" as const,
        semanticKind: "assistant_message" as const, responsePhase: "final" as const, sourceOrder: 1, markdown: { text: "" } };
      try {
        handle.emit(0, { type: "item_started", item, liveSpeechStart: "final" }, 0);
        handle.emit(0, { type: "item_updated", item: { ...item, markdown: { text: "One" } } }, 1);
        handle.emit(0, { type: "item_updated", item: { ...item, markdown: { text: "One. Two." } } }, 2);
        await acquired.actor.captureSnapshotState();
        expect(capture).toHaveBeenCalledOnce();
        expect(capture).toHaveBeenCalledWith(scope, binding.applicationThreadId, expect.objectContaining({
          backendCorrelations: ["accepted"], applicationTurnId: projectedTurnId,
        }));
        expect(observation.observe).not.toHaveBeenCalled();
        if (end === "item_done") {
          handle.emit(0, { type: "item_completed", item: { ...item, status: "completed", markdown: { text: "One. Two." } } }, 3);
        } else if (end === "authority_lost") {
          handle.emit(0, { type: "resnapshot_required", reason: "history_changed" }, 3);
        }
        await acquired.actor.captureSnapshotState();
        release();
        if (end === "stream") {
          await vi.waitFor(() => expect(observation.observe).toHaveBeenCalledOnce());
          expect(observation.observe).toHaveBeenCalledWith("One. Two.", ["unclassified"]);
          handle.emit(0, { type: "item_updated", item: { ...item, markdown: { text: "Changed." } } }, 3);
          await acquired.actor.captureSnapshotState();
          expect(observation.finish).toHaveBeenCalledWith("source_changed");
          handle.emit(0, { type: "item_started", item: { ...item, sourceOrder: 2, backendItemId: "later-answer" }, liveSpeechStart: "final" }, 4);
          await acquired.actor.captureSnapshotState();
          expect(capture).toHaveBeenCalledOnce();
        } else {
          expect(observation.finish).toHaveBeenCalledWith(end === "item_done" ? "observation_ended" : end);
          expect(observation.observe).not.toHaveBeenCalled();
          if (end === "item_done") {
            handle.emit(0, { type: "resnapshot_required", reason: "sequence_gap" }, 4);
            await acquired.actor.captureSnapshotState();
            expect(observation.finish.mock.calls.map(args => args[0])).toEqual(["observation_ended", "authority_lost"]);
          }
        }
      } finally {
        release();
        acquired.release();
        await manager.close();
      }
    },
  );

  it.each(["owner abort", "control abort", "control replacement", "terminal then owner abort", "replacement during history reconciliation"] as const)(
    "retains authority over yielded speech until true settlement (%s)", async disposition => {
      const observation = { observe: vi.fn(), finish: vi.fn() };
      const { driver, handle, manager } = fixture(undefined, undefined, 10, undefined, 8,
        undefined, undefined, undefined, undefined, () => observation);
      const controlLifetime = new AbortController();
      const control = { generation: "first-control", lifetime: controlLifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt };
      let attached!: Parameters<ConversationBackendDriver["attach"]>[0];
      vi.mocked(driver.attach).mockImplementation(async input => {
        attached = input;
        input.onControlReady?.(control);
        return handle as unknown as ConversationHandle;
      });
      const initial = snapshot("running", "");
      initial.turnsById["turn-1"]!.completionCorrelations = ["accepted"];
      handle.establishmentSnapshots[0] = initial;
      handle.backendCapabilities.mockResolvedValue({ ...await handle.backendCapabilities(), liveSpeechStarts: { final: true, provisional: false } });
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      const borrowed = manager.acquireExistingControl(scope, binding.applicationThreadId)!;
      try {
        const item = { backendItemId: "final", backendTurnId: "turn-1", sourceOrder: 1, status: "streaming" as const,
          semanticKind: "assistant_message" as const, responsePhase: "final" as const, markdown: { text: "One sentence. Another follows." } };
        handle.emit(0, { type: "item_started", item, liveSpeechStart: "final" }, 0);
        handle.emit(0, { type: "item_completed", item: { ...item, status: "completed" } }, 1);
        await acquired.actor.captureSnapshotState();
        expect(observation.finish.mock.calls).toEqual([["item_done", item.markdown.text, []]]);

        if (disposition === "terminal then owner abort" || disposition === "replacement during history reconciliation") {
          handle.emit(0, { type: "turn_completed", turn: { ...initial.turnsById["turn-1"]!,
            orderedBackendItemIds: ["item-1", "final"], status: "completed" } }, 2);
          if (disposition === "replacement during history reconciliation") {
            handle.emit(0, { type: "resnapshot_required", reason: "history_changed" }, 3);
          } else await acquired.actor.captureSnapshotState();
        }
        if (disposition === "control abort") controlLifetime.abort();
        else if (disposition === "control replacement" || disposition === "replacement during history reconciliation") {
          attached.onControlReady?.({ ...control, generation: "replacement-control", lifetime: new AbortController().signal });
        } else {
          void manager.close();
          // Shutdown still awaits the borrowed control. The source must be fenced now.
          expect(handle.close).not.toHaveBeenCalled();
        }
        expect(observation.finish.mock.calls.map(([reason]) => reason)).toEqual(disposition === "terminal then owner abort"
          ? ["item_done"] : ["item_done", "authority_lost"]);
      } finally {
        borrowed.release();
        acquired.release();
        await manager.close();
      }
    },
  );

  it.each([
    ["matching terminal", ["item_done"]],
    ["turn without item close", ["observation_ended"]],
    ["queued text before terminal", ["observation_ended"]],
    ["corrected terminal text", ["observation_ended", "source_changed"]],
    ["replacement turn", ["item_done", "authority_lost"]],
    ["history before terminal", ["item_done", "authority_lost"]],
    ["missing sequence before terminal", ["item_done", "authority_lost"]],
    ["different correlation", ["item_done", "authority_lost"]],
    ["uncorrelated terminal without a gap", ["item_done", "authority_lost"]],
    ["recovered terminal", ["item_done", "authority_lost"]],
    ["rejected terminal", ["item_done", "authority_lost"]],
    ["contradiction after terminal", ["item_done"]],
    ["closed handle after terminal", ["observation_ended"]],
  ] as const)("applies terminal evidence in order when a history rebuild races early speech (%s)", async (scenario, expected) => {
    const early = { observe: vi.fn(), finish: vi.fn() };
    const completion = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(completion, undefined, 10, undefined, 8,
      undefined, undefined, undefined, undefined, () => early);
    const turn = { backendTurnId: "turn-1", status: "in_progress" as const,
      orderedBackendItemIds: [], completionCorrelations: ["accepted"] };
    const initial: BackendConversationSnapshot = { runState: "running", activeBackendTurnId: turn.backendTurnId,
      orderedBackendTurnIds: [turn.backendTurnId], turnsById: { [turn.backendTurnId]: turn }, itemsById: {} };
    const item = { backendItemId: "final", backendTurnId: turn.backendTurnId, sourceOrder: 0, status: "streaming" as const,
      semanticKind: "assistant_message" as const, responsePhase: "final" as const, markdown: { text: "Original sentence." } };
    handle.establishmentSnapshots[0] = initial;
    handle.backendCapabilities.mockResolvedValue({ ...await handle.backendCapabilities(), liveSpeechStarts: { final: true, provisional: false } });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      let sequence = 0;
      const emit = (event: BackendConversationEvent) => handle.emit(0, event, sequence++);
      emit({ type: "item_started", item, liveSpeechStart: "final" });
      const open = scenario === "turn without item close" || scenario === "corrected terminal text" || scenario === "queued text before terminal" || scenario === "closed handle after terminal";
      if (!open) emit({ type: "item_completed", item: { ...item, status: "completed" } });
      await acquired.actor.captureSnapshotState();
      expect(early.finish.mock.calls).toEqual(open ? [] : [["item_done", item.markdown.text, []]]);

      // No waits between these notifications: ingress already knows the terminal while the actor still has to apply it.
      const gap = { type: "resnapshot_required", reason: "history_changed" } as const;
      if (scenario === "history before terminal") emit(gap);
      if (scenario === "missing sequence before terminal") sequence++;
      let finalText = item.markdown.text;
      if (scenario === "queued text before terminal") {
        finalText += " More.";
        emit({ type: "item_updated", item: { ...item, markdown: { text: finalText } } });
      }
      if (scenario === "corrected terminal text") finalText = "Corrected answer.";
      if (open && scenario !== "turn without item close") emit({ type: "item_completed", item: { ...item, status: "completed", markdown: { text: finalText } } });
      if (scenario === "replacement turn") {
        emit({ type: "turn_started", turn: { backendTurnId: "next", status: "in_progress", orderedBackendItemIds: [] } });
        emit({ type: "run_state_changed", state: "running", activeBackendTurnId: "next" });
      }
      emit({ type: "turn_completed", ...(scenario === "recovered terminal" ? { completionProvenance: "recovered" } : {}),
        turn: { ...turn, status: "completed", orderedBackendItemIds: scenario === "rejected terminal" ? ["final", "unseen"] : ["final"],
          completionCorrelations: [scenario === "different correlation" || scenario === "uncorrelated terminal without a gap" ? "other-input" : "accepted"] } });
      if (scenario === "contradiction after terminal") emit({ type: "resnapshot_required", reason: "contradictory_state" });
      else if (scenario === "closed handle after terminal") emit({ type: "resnapshot_required", reason: "provider_handle_closed" });
      else if (scenario !== "history before terminal" && scenario !== "uncorrelated terminal without a gap" && scenario !== "turn without item close") emit(gap);
      if (scenario === "closed handle after terminal") await vi.waitFor(() => expect(completion).toHaveBeenCalledTimes(1));
      else await acquired.actor.captureSnapshotState();
      expect(early.finish.mock.calls.map(([reason]) => reason)).toEqual(expected);
      if (scenario === "rejected terminal") expect(completion).not.toHaveBeenCalled();
      if (scenario === "matching terminal" || scenario === "contradiction after terminal" || open) {
        expect(early.observe.mock.calls.map(([text]) => text)).toEqual([item.markdown.text]);
        await vi.waitFor(() => expect(completion).toHaveBeenCalledTimes(1));
        expect(completion.mock.calls[0]![2]).toMatchObject({ provenance: "live", backendCorrelation: "accepted",
          classifiedResult: { final: { text: finalText } } });
      }
    } finally { acquired.release(); await manager.close(); }
  });

  it.each(["on", "off"] as const)("retains one deferred-control receipt for a steered turn with early playback %s", async mode => {
    const controls = new ClientControlService();
    const finishEarlyReply = vi.fn();
    const coordinator = new TurnVoiceCompletion({ finishEarlyReply }, controls);
    let deliver!: (receipt: VoiceNotificationPublication) => void;
    const publication = new Promise<VoiceNotificationPublication>(resolve => { deliver = resolve; });
    const publish = vi.fn(() => publication);
    const completed: string[] = [];
    const batches: Array<readonly string[]> = [];
    const completion: AuthoritativeCompletionObserver = (eventScope, threadId, observation) => {
      expect(observation.backendCorrelations).toEqual(["submitted", "steered"]);
      completed.push(observation.backendCorrelation);
      batches.push(observation.backendCorrelations);
      coordinator.observe(eventScope, threadId, observation)(publish);
    };
    const early = { observe: vi.fn(), finish: vi.fn() };
    const capture = vi.fn(() => mode === "on" ? early : undefined);
    const { driver, handle, manager } = fixture(completion, undefined, 10, undefined, 8,
      undefined, undefined, undefined, undefined, capture);
    const initial = snapshot("running", "");
    initial.turnsById["turn-1"]!.completionCorrelations = ["submitted"];
    handle.establishmentSnapshots[0] = initial;
    handle.backendCapabilities.mockResolvedValue({ ...await handle.backendCapabilities(), liveSpeechStarts: { final: true, provisional: false } });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const threadId = binding.applicationThreadId;
    const state = { runtime: { foreground: true, voiceReady: true, interactionActive: false }, settings: null };
    const client = controls.register(scope, undefined, { platform: "android", capabilities: { navigate: true, openUrl: true, voice: true, voiceSettings: true }, state });
    const receipt = { sourceEventId: "actual-terminal", voiceStreamIds: [randomUUID()] };
    try {
      const requested = controls.request(controls.target(scope, client.clientId), { action: "switch_thread",
        sourceThreadId: threadId, sourceTurnId: projectedTurnId, threadId: randomUUID(), listen: true }, new AbortController().signal);
      const command = (await controls.poll(scope, client.connectionToken, undefined,
        { state, acknowledgements: [] }, new AbortController().signal)).commands[0]!;
      await controls.poll(scope, client.connectionToken, undefined, { state,
        acknowledgements: [{ id: command.id, result: { status: "accepted", state } }] }, AbortSignal.abort());
      await requested;

      const steered = { ...initial.turnsById["turn-1"]!, completionCorrelations: ["submitted", "steered"] };
      handle.emit(0, { type: "turn_updated", turn: steered }, 0);
      const item = { backendItemId: "final", backendTurnId: "turn-1", sourceOrder: 1, status: "streaming" as const,
        semanticKind: "assistant_message" as const, responsePhase: "final" as const, markdown: { text: "A sentence. More follows." } };
      handle.emit(0, { type: "item_started", item, liveSpeechStart: "final" }, 1);
      await acquired.actor.captureSnapshotState();
      expect(capture).toHaveBeenCalledWith(scope, threadId, expect.objectContaining({ backendCorrelations: ["submitted", "steered"] }));
      expect(early.observe).toHaveBeenCalledTimes(mode === "on" ? 1 : 0);
      handle.emit(0, { type: "item_completed", item: { ...item, status: "completed" } }, 2);
      handle.emit(0, { type: "turn_completed", turn: { ...steered, orderedBackendItemIds: ["item-1", "final"], status: "completed" } }, 3);
      await vi.waitFor(() => expect(completed).toEqual(["submitted", "steered"]));
      // Re-observation while notification settlement is delayed must preserve the first publication.
      await acquired.actor.replayAuthoritativeCompletions();
      await vi.waitFor(() => expect(completed).toEqual(["submitted", "steered", "submitted", "steered"]));
      expect(Object.isFrozen(batches[0])).toBe(true);
      expect(batches[1]).toBe(batches[0]);
      expect(batches[2]).not.toBe(batches[0]);
      expect(batches[3]).toBe(batches[2]);
      expect(publish).toHaveBeenCalledOnce();
      expect(finishEarlyReply).not.toHaveBeenCalled();
      const settled = controls.poll(scope, client.connectionToken, undefined, { state, acknowledgements: [] }, new AbortController().signal);
      deliver(receipt);
      expect((await settled).commands).toEqual([expect.objectContaining({ id: command.id,
        action: "turn_settled", replyEventId: receipt.sourceEventId, replyStreamIds: receipt.voiceStreamIds })]);
      expect(finishEarlyReply).toHaveBeenCalledExactlyOnceWith(scope, threadId, projectedTurnId, receipt);
    } finally {
      deliver(receipt);
      controls.close();
      acquired.release();
      await manager.close();
    }
  });

  it("plays a final item already covered by the establishment snapshot only through authoritative completion", async () => {
    const capture = vi.fn(() => ({ observe: vi.fn(), finish: vi.fn() }));
    const completion = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(completion, undefined, 10, undefined, 8,
      undefined, undefined, undefined, undefined, capture);
    const initial = snapshot("running");
    initial.turnsById["turn-1"]!.completionCorrelations = ["accepted"];
    const item = { backendItemId: "item-1", backendTurnId: "turn-1", semanticKind: "assistant_message" as const,
      responsePhase: "final" as const, status: "streaming" as const, sourceOrder: 0, markdown: { text: "Written during cold start. " } };
    initial.itemsById["item-1"] = item;
    handle.establishmentSnapshots[0] = initial;
    handle.backendCapabilities.mockResolvedValue({ ...await handle.backendCapabilities(), liveSpeechStarts: { final: true, provisional: false } });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      const markdown = { text: item.markdown.text + "A later sentence arrives." };
      handle.emit(0, { type: "item_updated", item: { ...item, markdown } }, 0);
      handle.emit(0, { type: "item_completed", item: { ...item, markdown, status: "completed" } }, 1);
      handle.emit(0, { type: "turn_completed", turn: { ...initial.turnsById["turn-1"]!, status: "completed" } }, 2);
      await vi.waitFor(() => expect(completion).toHaveBeenCalledOnce());
      expect(capture).not.toHaveBeenCalled();
      expect(completion.mock.calls[0]![2]).toMatchObject({ provenance: "live", classifiedResult: { final: markdown } });
    } finally {
      acquired.release();
      await manager.close();
    }
  });

  it.each(["no capability", "external", "late label", "already projected"] as const)(
    "requires a new native final start on a supported running correlated turn (%s)",
    async (caseName) => {
      const capture = vi.fn(() => ({ observe: vi.fn(), finish: vi.fn() }));
      const { driver, handle, manager } = fixture(undefined, undefined, 10, undefined, 8,
        undefined, undefined, undefined, undefined, capture);
      const baseline = snapshot("running");
      if (caseName !== "external") baseline.turnsById["turn-1"]!.completionCorrelations = ["accepted"];
      handle.establishmentSnapshots[0] = baseline;
      const capabilities = await handle.backendCapabilities();
      if (caseName !== "no capability") handle.backendCapabilities.mockResolvedValue({ ...capabilities, liveSpeechStarts: { final: true, provisional: false } });
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      const item = { backendTurnId: "turn-1", backendItemId: caseName === "already projected" ? "item-1" : "early",
        sourceOrder: caseName === "already projected" ? 0 : 1, status: "streaming" as const, semanticKind: "assistant_message" as const,
        responsePhase: "final" as const, markdown: { text: "" } };
      try {
        handle.emit(0, { type: "item_started", item, ...(caseName === "late label" ? {} : { liveSpeechStart: "final" }) }, 0);
        handle.emit(0, { type: "item_updated", item: { ...item, markdown: { text: "A full sentence. " } } }, 1);
        await acquired.actor.captureSnapshotState();
        expect(capture).not.toHaveBeenCalled();
      } finally {
        acquired.release();
        await manager.close();
      }
    },
  );

  describe("early commentary speech", () => {
    const assistant = (id: string, order: number, phase: "final" | "provisional" | "partial" = "provisional") => ({
      backendItemId: id, backendTurnId: "turn-1", sourceOrder: order, semanticKind: "assistant_message" as const,
      responsePhase: phase, status: "streaming" as const, markdown: { text: id + " opening. " },
    });
    async function setup(submission?: SubmissionCorrelationObserver, provisional = true) {
      const captures: Array<{source: EarlyReplySource, observe: ReturnType<typeof vi.fn>, finish: ReturnType<typeof vi.fn>}> = [];
      const progress = vi.fn<LiveProgressObserver>();
      const skipped = vi.fn();
      const completed = vi.fn<AuthoritativeCompletionObserver>();
      const { handle, manager, driver } = fixture(completed, submission, 10, undefined, 8, progress, undefined, undefined, undefined,
        (_scope, _thread, source) => {
          const sink = { source, observe: vi.fn(), finish: vi.fn() };
          captures.push(sink);
          return sink;
        }, skipped);
      const baseline = snapshot("running", "");
      baseline.turnsById["turn-1"]!.completionCorrelations = ["submitted"];
      handle.establishmentSnapshots[0] = baseline;
      handle.backendCapabilities.mockResolvedValue({ ...await handle.backendCapabilities(), liveSpeechStarts: { final: true, provisional } });
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "fixture", driver });
      let sequence = 0, rail = 0;
      const emit = (event: BackendConversationEvent) => handle.emit(rail, event, sequence++);
      const refresh = async (item: Omit<ReturnType<typeof assistant>, "status"> & {status: "streaming" | "completed"}, idle = false) => {
        handle.establishmentSnapshots.push({ ...baseline, ...(idle ? { runState: "idle", activeBackendTurnId: undefined } : {}),
          itemsById: { ...baseline.itemsById, [item.backendItemId]: item },
          turnsById: { "turn-1": { ...baseline.turnsById["turn-1"]!, status: idle ? "completed" : "in_progress",
            orderedBackendItemIds: ["item-1", item.backendItemId] } } });
        emit({ type: "resnapshot_required", reason: "history_changed" });
        await acquired.actor.captureSnapshotState();
        rail++;
        sequence = 0;
        expect(handle.establishCount).toBe(rail + 1);
      };
      const completeTurn = (...ids: string[]) => emit({ type: "turn_completed", turn: { ...baseline.turnsById["turn-1"]!,
        orderedBackendItemIds: ["item-1", ...ids], status: "completed" } });
      return { captures, progress, skipped, completed, emit, refresh, completeTurn,
        drain: () => acquired.actor.captureSnapshotState(), close: async () => { acquired.release(); await manager.close(); } };
    }

    it("keeps independent item anchors through interleaved commentary and the first final answer", async () => {
      const run = await setup();
      const first = assistant("one", 1), second = assistant("two", 2), final = assistant("result", 3, "final");
      try {
        for (const item of [first, second, final]) run.emit({ type: "item_started", item, liveSpeechStart: item.responsePhase === "final" ? "final" : "provisional" });
        const again = { ...first, markdown: { text: first.markdown.text + "Later sentence." } };
        run.emit({ type: "item_updated", item: again });
        // A streaming retransmission with a native label cannot open the same projected item twice.
        run.emit({ type: "item_started", item: again, liveSpeechStart: "provisional" });
        await run.drain();
        expect(run.captures.map(sink => sink.source.event)).toEqual(["turn.progress", "turn.progress", "turn.completed"]);
        const [a, b, answer] = run.captures;
        for (const sink of run.captures) {
          expect(sink.source).toMatchObject({ applicationTurnId: projectedTurnId, backendCorrelations: ["submitted"] });
        }
        expect(new Set(run.captures.map(sink => sink.source.applicationItemId)).size).toBe(3);
        expect(a!.observe).toHaveBeenLastCalledWith(again.markdown.text, []);
        expect(b!.observe).toHaveBeenLastCalledWith(second.markdown.text, []);
        expect(answer!.observe).toHaveBeenLastCalledWith(final.markdown.text, ["provisional"]);

        const fullProgress = second.markdown.text + "This sentence arrived with completion.";
        const fullFinal = final.markdown.text + "The rest came with the final item.";
        for (const item of [{ ...second, markdown: { text: fullProgress } }, again]) {
          run.emit({ type: "item_completed", item: { ...item, status: "completed" }, liveProgress: true });
        }
        await vi.waitFor(() => expect(run.progress).toHaveBeenCalledTimes(2));
        expect(run.progress.mock.calls.map(call => call[2].applicationItemId)).toEqual([b!.source.applicationItemId, a!.source.applicationItemId]);
        expect(a!.finish.mock.calls).toEqual([["item_done", again.markdown.text, []]]);
        expect(b!.finish.mock.calls).toEqual([["item_done", fullProgress, []]]);
        expect(answer!.finish).not.toHaveBeenCalled();
        run.emit({ type: "item_completed", item: { ...final, status: "completed", markdown: { text: fullFinal } } });
        run.completeTurn("one", "two", "result");
        await vi.waitFor(() => expect(run.completed).toHaveBeenCalledOnce());
        expect(answer!.finish.mock.calls).toEqual([["item_done", fullFinal, ["provisional"]]]);
        expect(run.skipped).not.toHaveBeenCalled();
      } finally { await run.close(); }
    });

    it.each(["turn end", "rewritten progress", "phase changed to partial"] as const)(
      "settles the exact item on %s", async disposition => {
        const run = await setup();
        const item = assistant("source", 1);
        try {
          run.emit({ type: "item_started", item, liveSpeechStart: "provisional" });
          await run.drain();
          const sink = run.captures[0]!;
          if (disposition === "turn end") run.completeTurn(item.backendItemId);
          else {
            const revised = disposition === "rewritten progress" ? { ...item, markdown: { text: "Corrected commentary." } }
              : { ...item, responsePhase: "partial" as const };
            run.emit({ type: "item_updated", item: revised });
            await run.drain();
            expect(sink.finish).toHaveBeenCalledWith("source_changed");
            expect(run.skipped).not.toHaveBeenCalled();
            run.emit({ type: "item_completed", liveProgress: true, item: { ...revised, status: "completed" } });
            await vi.waitFor(() => expect(run.progress).toHaveBeenCalledOnce());
            expect(run.progress.mock.calls[0]![2]).toMatchObject({ applicationItemId: sink.source.applicationItemId, text: revised.markdown });
            if (disposition === "phase changed to partial") {
              expect(run.skipped).toHaveBeenCalledExactlyOnceWith(scope, binding.applicationThreadId, projectedTurnId, sink.source.applicationItemId);
            } else expect(run.skipped).not.toHaveBeenCalled();
            return;
          }
          await vi.waitFor(() => expect(run.skipped).toHaveBeenCalledExactlyOnceWith(scope, binding.applicationThreadId,
            projectedTurnId, sink.source.applicationItemId));
          expect(run.progress).not.toHaveBeenCalled();
          expect(sink.finish).toHaveBeenCalledWith("authority_lost");
        } finally { await run.close(); }
      });

    it.each(["projection refresh", "temporarily missing correlation", "unannotated completion"] as const)(
      "cancels early offers while preserving a later qualified progress for the same durable item after %s", async loss => {
        const run = await setup();
        const item = assistant("recoverable", 1);
        const turn = { backendTurnId: "turn-1", status: "in_progress" as const, orderedBackendItemIds: ["item-1", item.backendItemId] };
        try {
          run.emit({ type: "item_started", item, liveSpeechStart: "provisional" });
          const live = await run.drain();
          const sink = run.captures[0]!;
          const anchor = sink.source.applicationItemId;
          const liveId = live.timeline.turnsById[projectedTurnId]!.orderedItemIds.at(-1);
          expect(anchor).not.toBe(liveId);
          if (loss === "projection refresh") {
            await run.refresh(item);
            const replaced = await run.drain();
            expect(replaced.timeline.generation).not.toBe(live.timeline.generation);
            expect(replaced.timeline.itemsById[anchor]).toMatchObject({ status: "streaming" });
          } else if (loss === "temporarily missing correlation") {
            run.emit({ type: "turn_updated", turn: { ...turn, completionCorrelations: [] } });
            run.emit({ type: "turn_updated", turn: { ...turn, completionCorrelations: ["submitted"] } });
          } else run.emit({ type: "item_completed", item: { ...item, status: "completed" } });
          await run.drain();
          expect(sink.finish.mock.calls).toEqual([["authority_lost"]]);
          expect(run.skipped).not.toHaveBeenCalled();
          if (loss !== "unannotated completion") run.emit({ type: "item_updated", item: { ...item, markdown: { text: "updated" } } });
          run.emit({ type: "item_updated", item: { ...item, status: "completed" }, liveProgress: true });
          await vi.waitFor(() => expect(run.progress).toHaveBeenCalledOnce());
          expect(run.progress.mock.calls[0]![2]).toMatchObject({ applicationItemId: anchor, text: item.markdown });
          expect(sink.observe).toHaveBeenCalledTimes(1);
          run.completeTurn(item.backendItemId);
          await vi.waitFor(() => expect(run.completed).toHaveBeenCalledOnce());
          expect(run.skipped).not.toHaveBeenCalled();
        } finally { await run.close(); }
      });

    it.each(["turn end", "idle baseline", "shutdown"] as const)(
      "settles a withdrawn commentary exactly once on %s when no ordinary progress arrives", async end => {
        const run = await setup();
        const item = assistant("abandoned", 1);
        try {
          run.emit({ type: "item_started", item, liveSpeechStart: "provisional" });
          await run.drain();
          await run.refresh(item);
          const sink = run.captures[0]!;
          expect(run.skipped).not.toHaveBeenCalled();
          if (end === "turn end") run.completeTurn(item.backendItemId);
          if (end === "idle baseline") await run.refresh(item, true);
          if (end === "shutdown") await run.close();
          await vi.waitFor(() => expect(run.skipped).toHaveBeenCalledExactlyOnceWith(scope, binding.applicationThreadId,
            projectedTurnId, sink.source.applicationItemId));
          expect(sink.finish.mock.calls).toEqual([["authority_lost"]]);
        } finally { await run.close(); }
        expect(run.skipped).toHaveBeenCalledOnce();
      });

    it("drops a pre-refresh close delayed by submission and permits a genuinely new qualified close after refresh", async () => {
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const submit = vi.fn(() => wait);
      const run = await setup(submit);
      const item = assistant("delayed", 1);
      const completed = { ...item, status: "completed" as const };
      try {
        run.emit({ type: "item_started", item, liveSpeechStart: "provisional" });
        run.emit({ type: "item_completed", item: completed, liveProgress: true });
        await run.drain();
        await run.refresh(completed);
        const sink = run.captures[0]!;
        expect(run.progress).not.toHaveBeenCalled();
        release();
        // The replacement baseline's submission observer runs behind the now-stale progress observation.
        await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
        expect(run.progress).not.toHaveBeenCalled();
        expect(run.skipped).not.toHaveBeenCalled();
        expect(sink.finish.mock.calls).toEqual([["observation_ended"], ["authority_lost"]]);
        run.emit({ type: "item_updated", item: completed, liveProgress: true });
        await vi.waitFor(() => expect(run.progress).toHaveBeenCalledOnce());
        expect(run.progress.mock.calls[0]![2].applicationItemId).toBe(sink.source.applicationItemId);
        expect(run.skipped).not.toHaveBeenCalled();
      } finally { release(); await run.close(); }
    });

    it("skips a completed commentary held behind submission when the live turn ends first", async () => {
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      const run = await setup(() => waiting);
      const item = assistant("waiting", 1);
      try {
        run.emit({ type: "item_started", item, liveSpeechStart: "provisional" });
        run.emit({ type: "item_completed", item: { ...item, status: "completed" }, liveProgress: true });
        run.completeTurn(item.backendItemId);
        await run.drain();
        const sink = run.captures[0]!;
        expect(sink.observe).not.toHaveBeenCalled();
        expect(sink.finish).toHaveBeenCalledWith("observation_ended");
        expect(run.skipped).not.toHaveBeenCalled();
        release();
        await vi.waitFor(() => expect(run.completed).toHaveBeenCalledOnce());
        expect(run.skipped).toHaveBeenCalledExactlyOnceWith(scope, binding.applicationThreadId, projectedTurnId, sink.source.applicationItemId);
        expect(run.progress).not.toHaveBeenCalled();
      } finally { release(); await run.close(); }
    });

    it.each(["unsupported provisional", "late phase", "partial answer", "established item"] as const)(
      "requires native streaming evidence for a new commentary item (%s)", async reason => {
        const run = await setup(undefined, reason !== "unsupported provisional");
        const item = assistant(reason === "established item" ? "item-1" : "new", reason === "established item" ? 0 : 1,
          reason === "partial answer" ? "partial" : "provisional");
        try {
          run.emit({ type: "item_started", item,
            ...(reason === "late phase" || reason === "partial answer" ? {} : { liveSpeechStart: "provisional" as const }) });
          run.emit({ type: "item_completed", item: { ...item, status: "completed" }, liveProgress: true });
          await vi.waitFor(() => expect(run.progress).toHaveBeenCalledOnce());
          expect(run.captures).toHaveLength(0);
          expect(run.skipped).not.toHaveBeenCalled();
        } finally { await run.close(); }
      });
  });

  it.each(["provisional", "partial"] as const)("publishes qualified live %s progress after projection, including late phase evidence, but not snapshots or terminal backfill", async (phase) => {
    const observed = vi.fn<LiveProgressObserver>();
    const capture = vi.fn(() => ({ userInputRevision: 5, superseded: false, subscriberWatermark: 10 }));
    const { driver, handle, manager } = fixture(undefined, undefined, 10, undefined, 8, observed, capture);
    const base = snapshot("running", "Inspecting the files");
    const initial = { ...base, turnsById: { "turn-1": { ...base.turnsById["turn-1"]!, completionCorrelations: ["accepted-input"] } } };
    handle.establishmentSnapshots[0] = initial;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const completions: ConversationActorEvent[] = [];
    acquired.actor.subscribe(event => { if (event.type === "authoritative_completion") completions.push(event); });
    try {
      expect(observed).not.toHaveBeenCalled();
      const item = { ...initial.itemsById["item-1"]!, semanticKind: "assistant_message" as const,
        status: "completed" as const, markdown: { text: "Inspecting the files" } };
      handle.emit(0, { type: "item_completed", item }, 0);
      await acquired.actor.captureSnapshotState();
      expect(observed).not.toHaveBeenCalled();
      handle.emit(0, { type: "item_updated", item: { ...item, responsePhase: phase }, liveProgress: true }, 1);
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
      const progress = observed.mock.calls[0]![2];
      expect(progress).toMatchObject({ phase, applicationTurnId: projectedTurnId, backendCorrelations: ["accepted-input"], text: { text: "Inspecting the files" },
        responseVoice: { userInputRevision: 5, superseded: false } });
      expect(capture).toHaveBeenCalledWith(scope, binding.applicationThreadId, ["accepted-input"]);
      expect(progress.applicationItemId).not.toBe("item-1");
      expect(acquired.actor.timeline.itemsById[progress.applicationItemId]).toMatchObject({ status: "completed" });
      expect(acquired.actor.timeline.runState).toBe("running");
      expect(completions).toEqual([]);
      handle.emit(0, { type: "turn_completed", turn: { ...initial.turnsById["turn-1"]!, status: "completed", endedBy: "agent_settled" } }, 2);
      await acquired.actor.captureSnapshotState();
      expect(acquired.actor.timeline.turnsById[progress.applicationTurnId]?.status).toBe("completed");
      expect(completions).toEqual([expect.objectContaining({
        outcome: "completed", result: { text: "Inspecting the files" },
        classifiedResult: expect.objectContaining({ [phase]: { text: "Inspecting the files" } }),
      })]);
      handle.emit(0, { type: "item_updated", item: { ...item, responsePhase: phase }, liveProgress: true }, 3);
      await acquired.actor.captureSnapshotState();
      expect(observed).toHaveBeenCalledTimes(1);
    } finally { acquired.release(); await manager.close(); }
  });

  it("freezes each progress item's park revision at opening, even without early speech or an initial phase", async () => {
    const progress = vi.fn<LiveProgressObserver>();
    let parkRevision: number | undefined = 0;
    const { driver, handle, manager } = fixture(undefined, undefined, 10, undefined, 8, progress,
      () => ({userInputRevision: 1, subscriberWatermark: 1, superseded: false}), undefined, undefined, undefined, undefined,
      () => parkRevision);
    const base = snapshot("running", "");
    handle.establishmentSnapshots[0] = {...base, turnsById: {"turn-1": {
      ...base.turnsById["turn-1"]!, completionCorrelations: ["accepted-input"],
    }}};
    const acquired = await manager.acquire({scope, binding, workspace, opaqueBindingDetail: "opaque", driver});
    try {
      let sequence = 0;
      const open = (id: string) => {
        const item = {backendItemId: id, backendTurnId: "turn-1", semanticKind: "assistant_message" as const,
          sourceOrder: sequence + 1, status: "streaming" as const, markdown: {text: id}};
        handle.emit(0, {type: "item_started", item}, sequence++);
        return item;
      };
      const before = open("before");
      parkRevision = undefined;
      const during = open("during");
      parkRevision = 1;
      const after = open("after");
      for (const item of [before, during, after]) handle.emit(0, {type: "item_completed", liveProgress: true,
        item: {...item, status: "completed", responsePhase: "provisional"}}, sequence++);
      // OpenCode and Claude can first introduce a complete item in a projection
      // burst, then confirm its progress after the associated tools settle.
      const burst = {...after, backendItemId: "burst", sourceOrder: sequence, status: "completed" as const, markdown: {text: "burst"}};
      handle.emit(0, {type: "item_completed", item: burst}, sequence++);
      handle.emit(0, {type: "item_updated", item: {...burst, responsePhase: "provisional"}, liveProgress: true}, sequence++);
      // An item hydrated at attach has no observed opening. An earlier park
      // makes its later classification insufficient evidence for automatic speech.
      handle.emit(0, {type: "item_updated", item: {...base.itemsById["item-1"]!, semanticKind: "assistant_message",
        markdown: {text: "hydrated"}, responsePhase: "provisional", status: "completed"}, liveProgress: true}, sequence++);
      handle.emit(0, {type: "item_updated", item: {...burst, backendItemId: "late", sourceOrder: sequence,
        markdown: {text: "late"}, responsePhase: "provisional"}, liveProgress: true}, sequence++);
      await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(6));
      expect(progress.mock.calls.map(([, , item]) => [item.text.text, item.responseVoice?.progressParkRevision]))
        .toEqual([["before", 0], ["during", undefined], ["after", 1], ["burst", 1], ["hydrated", undefined], ["late", undefined]]);
    } finally { acquired.release(); await manager.close(); }
  });

  it("captures progress freshness before a preceding submission observer can delay publication", async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const submission = vi.fn<SubmissionCorrelationObserver>(async () => { entered(); await gate; });
    const progress = vi.fn<LiveProgressObserver>();
    let userInputRevision = 1;
    const capture = vi.fn(() => ({ userInputRevision, superseded: false, subscriberWatermark: 10 }));
    const { driver, handle, manager } = fixture(undefined, submission, 10, undefined, 8, progress, capture);
    const base = snapshot("running", "Progress held behind admission");
    const initial = { ...base, turnsById: { "turn-1": { ...base.turnsById["turn-1"]!, completionCorrelations: ["accepted-input"] } } };
    handle.establishmentSnapshots[0] = initial;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      await waiting;
      handle.emit(0, { type: "item_completed", liveProgress: true, item: {
        ...initial.itemsById["item-1"]!, semanticKind: "assistant_message", status: "completed", responsePhase: "partial",
        markdown: { text: "An early partial answer" },
      } }, 0);
      await acquired.actor.captureSnapshotState();
      expect(capture).toHaveBeenCalledOnce();
      expect(progress).not.toHaveBeenCalled();
      userInputRevision = 2;
      release();
      await vi.waitFor(() => expect(progress).toHaveBeenCalledOnce());
      expect(progress.mock.calls[0]![2].responseVoice).toEqual({ userInputRevision: 1, superseded: false });
      expect(capture).toHaveBeenCalledOnce();
    } finally { release(); acquired.release(); await manager.close(); }
  });

  it.each(["provisional", "partial"] as const)("rejects %s progress from a sequence-gap replacement or a provider-only turn", async (phase) => {
    const observed = vi.fn<LiveProgressObserver>();
    const { driver, handle, manager } = fixture(undefined, undefined, 10, undefined, 8, observed);
    const initial = snapshot("running", "Progress");
    handle.establishmentSnapshots[0] = initial;
    handle.establishmentSnapshots.push(initial);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      const item = { ...initial.itemsById["item-1"]!, semanticKind: "assistant_message" as const,
        status: "completed" as const, markdown: { text: "Progress" }, responsePhase: phase };
      handle.emit(0, { type: "item_completed", item, liveProgress: true }, 0);
      await acquired.actor.captureSnapshotState();
      expect(observed).not.toHaveBeenCalled();
      handle.emit(0, { type: "item_updated", item, liveProgress: true }, 4);
      await acquired.actor.captureSnapshotState();
      expect(handle.establishCount).toBe(2);
      expect(observed).not.toHaveBeenCalled();
    } finally { acquired.release(); await manager.close(); }
  });

  it("publishes a backend capability refresh after a run-state transition", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const types: string[] = [];
    const projectionTypes: string[] = [];
    acquired.actor.subscribe((event) => {
      types.push(event.type);
      if (event.type === "projection_events") {
        projectionTypes.push(...event.events.map(({ type }) => type));
      }
    });

    handle.emit(0, {
      type: "run_state_changed",
      state: "idle",
    });
    await vi.waitFor(() =>
      expect(types).toEqual([
        "projection_replaced",
        "projection_events",
        "backend_event",
      ]),
    );
    expect(projectionTypes).toEqual(["run_state", "fork_source_state_changed"]);

    acquired.release();
    await manager.close();
  });

  it.each(["failed", "completed"] as const)("marks an unsubmitted live native goal %s completion for recovery", async outcome => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.isNativeRecoveryTurn.mockImplementation(backendTurnId => backendTurnId === "turn-1");
    const initial = snapshot("running", "Autonomous goal work");
    handle.establishmentSnapshots[0] = initial;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      expect(observed).not.toHaveBeenCalled();
      handle.emit(0, { type: "turn_completed", turn: {
        ...initial.turnsById["turn-1"]!, status: outcome,
      } }, 0);
      await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
      expect(observed).toHaveBeenCalledWith(scope, binding.applicationThreadId, expect.objectContaining({
        backendTurnId: "turn-1", backendCorrelation: "turn-1", backendCorrelations: ["turn-1"],
        outcome, provenance: "live", nativeRecovery: true,
      }));
      expect(handle.isNativeRecoveryTurn).toHaveBeenCalledWith("turn-1");
    } finally { acquired.release(); await manager.close(); }
  });

  it("keeps native goal recovery on every first completion correlation without marking their replays", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.isNativeRecoveryTurn.mockReturnValue(true);
    const initial = snapshot("running", "Goal work with two accepted inputs");
    handle.establishmentSnapshots[0] = initial;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      handle.emit(0, { type: "turn_completed", turn: { ...initial.turnsById["turn-1"]!, status: "failed",
        completionCorrelations: ["first-input", "second-input"],
      } }, 0);
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
      expect(observed.mock.calls.map(([, , completion]) => ({
        correlation: completion.backendCorrelation, identity: completion.completionIdentity, nativeRecovery: completion.nativeRecovery,
      }))).toEqual([
        { correlation: "first-input", identity: "turn-1:failed", nativeRecovery: true },
        { correlation: "second-input", identity: "turn-1:failed", nativeRecovery: true },
      ]);
      await acquired.actor.replayAuthoritativeCompletions();
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(4));
      expect(observed.mock.calls.slice(2).map(([, , completion]) => completion.backendCorrelation)).toEqual(["first-input", "second-input"]);
      expect(observed.mock.calls.slice(2).every(([, , completion]) => completion.nativeRecovery === undefined)).toBe(true);
    } finally { acquired.release(); await manager.close(); }
  });

  it("reports an unsubmitted native goal failure learned only from a replacement snapshot once", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.isNativeRecoveryTurn.mockReturnValue(true);
    const active = snapshot("running", "Autonomous goal work");
    const failed: BackendConversationSnapshot = { ...active, runState: "failed", activeBackendTurnId: undefined,
      turnsById: { "turn-1": { ...active.turnsById["turn-1"]!, status: "failed" } } };
    handle.establishmentSnapshots[0] = active;
    handle.establishmentSnapshots.push(failed, failed);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      expect(observed).not.toHaveBeenCalled();
      handle.emit(0, { type: "resnapshot_required", reason: "contradictory_state" }, 0);
      await vi.waitFor(() => expect(observed.mock.calls.filter(([, , completion]) => completion.nativeRecovery)).toHaveLength(1));
      expect(observed.mock.calls.find(([, , completion]) => completion.nativeRecovery)?.[2]).toMatchObject({
        backendTurnId: "turn-1", backendCorrelation: "turn-1", backendCorrelations: ["turn-1"],
        outcome: "failed", provenance: "live", nativeRecovery: true,
      });
      await acquired.actor.replayAuthoritativeCompletions();
      handle.emit(1, { type: "resnapshot_required", reason: "contradictory_state" }, 0);
      await vi.waitFor(() => expect(handle.establishCount).toBe(3));
      await acquired.actor.captureSnapshotState();
      await acquired.actor.replayAuthoritativeCompletions();
      expect(observed.mock.calls.filter(([, , completion]) => completion.nativeRecovery)).toHaveLength(1);
    } finally { acquired.release(); await manager.close(); }
  });

  it("does not expose an old successful native goal completion again when a later goal turn fails", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.isNativeRecoveryTurn.mockReturnValue(true);
    handle.establishmentSnapshots[0] = { orderedBackendTurnIds: [], turnsById: {}, itemsById: {}, runState: "idle" };
    const earlier = { backendTurnId: "earlier-goal", status: "completed" as const, endedBy: "agent_settled" as const,
      orderedBackendItemIds: [], completionCorrelations: ["accepted-goal-input"] };
    const later = { backendTurnId: "later-goal", status: "failed" as const, orderedBackendItemIds: [] };
    const replacement: BackendConversationSnapshot = {
      orderedBackendTurnIds: [earlier.backendTurnId, later.backendTurnId],
      turnsById: { [earlier.backendTurnId]: earlier, [later.backendTurnId]: later }, itemsById: {}, runState: "failed",
    };
    handle.establishmentSnapshots.push(replacement, replacement);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      handle.emit(0, { type: "turn_started", turn: { ...earlier, status: "in_progress", endedBy: undefined } }, 0);
      handle.emit(0, { type: "turn_completed", turn: earlier }, 1);
      await vi.waitFor(() => expect(observed.mock.calls.filter(([, , completion]) => completion.nativeRecovery)).toHaveLength(1));
      handle.emit(0, { type: "turn_started", turn: { ...later, status: "in_progress" } }, 2);
      await acquired.actor.captureSnapshotState();
      handle.emit(0, { type: "resnapshot_required", reason: "contradictory_state" }, 3);
      await vi.waitFor(() => expect(observed.mock.calls.filter(([, , completion]) => completion.nativeRecovery)).toHaveLength(2));
      await acquired.actor.replayAuthoritativeCompletions();
      handle.emit(1, { type: "resnapshot_required", reason: "contradictory_state" }, 0);
      await vi.waitFor(() => expect(handle.establishCount).toBe(3));
      await acquired.actor.captureSnapshotState();
      await acquired.actor.replayAuthoritativeCompletions();
      expect(observed.mock.calls.filter(([, , completion]) => completion.backendTurnId === earlier.backendTurnId).length).toBeGreaterThan(1);
      expect(observed.mock.calls.filter(([, , completion]) => completion.nativeRecovery).map(([, , completion]) => ({
        backendTurnId: completion.backendTurnId, outcome: completion.outcome,
      }))).toEqual([{ backendTurnId: earlier.backendTurnId, outcome: "completed" }, { backendTurnId: later.backendTurnId, outcome: "failed" }]);
    } finally { acquired.release(); await manager.close(); }
  });

  it("does not mark recovered native goal completions for automatic recovery", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.isNativeRecoveryTurn.mockReturnValue(true);
    const terminal = snapshot("idle", "Retained goal completion");
    terminal.turnsById["turn-1"] = { ...terminal.turnsById["turn-1"]!, completionCorrelations: ["turn-1"] };
    handle.establishmentSnapshots[0] = terminal;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
      expect(observed.mock.calls[0]![2]).toMatchObject({ backendTurnId: "turn-1", provenance: "recovered" });
      expect(observed.mock.calls[0]![2]).not.toHaveProperty("nativeRecovery");
      await acquired.actor.replayAuthoritativeCompletions();
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
      expect(observed.mock.calls[1]![2]).not.toHaveProperty("nativeRecovery");
      expect(handle.isNativeRecoveryTurn).not.toHaveBeenCalled();
    } finally { acquired.release(); await manager.close(); }
  });

  it("copies one timeline per completion replay with matching turns", async () => {
    const { driver, handle, manager } = fixture();
    const terminal = snapshot("idle", "First reply");
    terminal.turnsById["turn-1"]!.completionCorrelations = ["first", "steer"];
    terminal.orderedBackendTurnIds.push("turn-2");
    terminal.turnsById["turn-2"] = {
      backendTurnId: "turn-2", status: "failed", endedBy: "failed",
      orderedBackendItemIds: ["item-2"], completionCorrelations: ["second"],
    };
    terminal.itemsById["item-2"] = {
      backendItemId: "item-2", backendTurnId: "turn-2", semanticKind: "assistant_message",
      status: "completed", sourceOrder: 0, markdown: { text: "Partial reply" }, responsePhase: "partial",
    };
    terminal.runState = "failed";
    handle.establishmentSnapshots[0] = terminal;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const copies = vi.spyOn(ConversationProjector.prototype, "timeline");
    try {
      const completions: Extract<ConversationActorEvent, { type: "authoritative_completion" }>[] = [];
      acquired.actor.subscribe(event => {
        if (event.type === "authoritative_completion") completions.push(event);
      });
      expect(completions.map(event => event.backendCorrelation)).toEqual(["first", "steer", "second"]);
      expect(copies).toHaveBeenCalledTimes(1);

      completions.length = 0;
      copies.mockClear();
      await acquired.actor.replayAuthoritativeCompletions(new Set(["unrelated"]));
      expect(copies).not.toHaveBeenCalled();
      expect(completions).toHaveLength(0);

      await acquired.actor.replayAuthoritativeCompletions(new Set(["steer", "second"]));
      expect(copies).toHaveBeenCalledTimes(1);
      expect(completions).toMatchObject([
        { backendCorrelation: "steer", backendCorrelations: ["first", "steer"], applicationTurnId: projectedTurnId,
          outcome: "completed", provenance: "recovered", result: { text: "First reply" } },
        { backendCorrelation: "second", backendTurnId: "turn-2", outcome: "failed", provenance: "recovered",
          result: { text: "Partial reply" }, classifiedResult: { partial: { text: "Partial reply" } } },
      ]);
    } finally { copies.mockRestore(); acquired.release(); await manager.close(); }
  });

  it("classifies initial, subscriber, and explicit snapshot completion replays as recovered", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const captureWatermark = vi.fn(() => ({ subscriberWatermark: 10, userInputRevision: 7, superseded: false }));
    const { driver, handle, manager } = fixture(observed, undefined, 10, undefined, 8, undefined, captureWatermark);
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!,
      completionCorrelations: ["accepted-operation"],
    };
    handle.establishmentSnapshots[0] = terminal;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe("recovered");

    const completions: ConversationActorEvent[] = [];
    acquired.actor.subscribe((event) => {
      if (event.type === "authoritative_completion") completions.push(event);
    });
    expect(completions).toEqual([expect.objectContaining({ provenance: "recovered" })]);
    expect(observed).toHaveBeenCalledTimes(1);

    await acquired.actor.replayAuthoritativeCompletions();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    expect(observed.mock.calls[1]?.[2].provenance).toBe("recovered");
    expect(completions).toHaveLength(2);
    expect(captureWatermark).not.toHaveBeenCalled();
    expect(observed.mock.calls.every((call) => call[2].voiceSubscriberWatermark === undefined)).toBe(true);
    acquired.release();
    await manager.close();
  });

  it("retains live completion provenance and its first audience watermark when acceptance arrives before replay", async () => {
    let accepted = false;
    const matched: Parameters<AuthoritativeCompletionObserver>[2][] = [];
    const observed = vi.fn<AuthoritativeCompletionObserver>((_scope, _threadId, completion) => {
      if (accepted) matched.push(completion);
    });
    const captureWatermark = vi.fn(() => ({ subscriberWatermark: 10, userInputRevision: 7, superseded: false }));
    const { driver, handle, manager } = fixture(observed, undefined, 10, undefined, 8, undefined, captureWatermark);
    handle.establishmentSnapshots[0] = { orderedBackendTurnIds: [], turnsById: {}, itemsById: {}, runState: "idle" };
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, { type: "turn_started", turn: {
      backendTurnId: "turn-1", status: "in_progress", orderedBackendItemIds: [],
      completionCorrelations: ["accepted-operation"],
    } }, 0);
    handle.emit(0, { type: "turn_completed", turn: {
      backendTurnId: "turn-1", status: "completed", endedBy: "agent_settled", orderedBackendItemIds: [],
      completionCorrelations: ["accepted-operation"],
    } }, 1);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe("live");
    expect(observed.mock.calls[0]?.[2].voiceSubscriberWatermark).toBe(10);
    expect(observed.mock.calls[0]?.[2].responseVoice).toMatchObject({ userInputRevision: 7, superseded: false });
    expect(captureWatermark).toHaveBeenCalledWith(scope, binding.applicationThreadId, ["accepted-operation"]);
    expect(captureWatermark).toHaveBeenCalledTimes(1);
    expect(matched).toEqual([]);

    accepted = true;
    captureWatermark.mockReturnValue({ subscriberWatermark: 20, userInputRevision: 8, superseded: true });
    await acquired.actor.replayAuthoritativeCompletions();
    await vi.waitFor(() => expect(matched).toEqual([expect.objectContaining({ provenance: "live", voiceSubscriberWatermark: 10 })]));
    const subscribed: ConversationActorEvent[] = [];
    acquired.actor.subscribe((event) => {
      if (event.type === "authoritative_completion") subscribed.push(event);
    });
    expect(subscribed).toEqual([expect.objectContaining({ provenance: "live" })]);
    // Re-announcing this terminal turn retains the identity's earlier observation.
    handle.emit(0, { type: "turn_completed", turn: {
      backendTurnId: "turn-1", status: "completed", endedBy: "agent_settled", orderedBackendItemIds: [],
      completionCorrelations: ["accepted-operation"],
    } }, 2);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(3));
    expect(observed.mock.calls[2]?.[2].provenance).toBe("live");
    expect(observed.mock.calls[2]?.[2].voiceSubscriberWatermark).toBe(10);
    expect(observed.mock.calls[2]?.[2].responseVoice).toMatchObject({ userInputRevision: 7, superseded: false });
    expect(captureWatermark).toHaveBeenCalledTimes(1);
    acquired.release();
    await manager.close();
  });

  it.each([
    { existing: false, provenance: "live" },
    { existing: true, provenance: "recovered" },
  ] as const)("classifies terminal live-rail events with existing terminal=$existing as $provenance", async ({ existing, provenance }) => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = existing
      ? snapshot()
      : { orderedBackendTurnIds: [], turnsById: {}, itemsById: {}, runState: "idle" };
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, { type: "turn_completed", turn: {
      backendTurnId: "turn-1", status: "completed", endedBy: "agent_settled",
      orderedBackendItemIds: existing ? ["item-1"] : [], completionCorrelations: ["accepted-operation"],
    } });
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe(provenance);
    await acquired.actor.replayAuthoritativeCompletions();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    expect(observed.mock.calls[1]?.[2].provenance).toBe(provenance);
    acquired.release();
    await manager.close();
  });

  it.each([
    { prior: "running", provenance: "live" },
    { prior: "idle", provenance: "recovered" },
    { prior: "absent", provenance: "recovered" },
  ] as const)("classifies in-place replacement completions from $prior as $provenance", async ({ prior, provenance }) => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = prior === "absent"
      ? { orderedBackendTurnIds: [], turnsById: {}, itemsById: {}, runState: "idle" }
      : snapshot(prior);
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["accepted-operation"],
    };
    handle.establishmentSnapshots.push(terminal);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, { type: "resnapshot_required", reason: "contradictory_state" });
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe(provenance);
    await acquired.actor.replayAuthoritativeCompletions();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    expect(observed.mock.calls[1]?.[2].provenance).toBe(provenance);
    acquired.release();
    await manager.close();
  });

  it("does not carry live completion provenance into a replacement actor", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { closeOrder, driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running");
    const input = { scope, binding, workspace, opaqueBindingDetail: "opaque", driver };
    const first = await manager.acquire(input);
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["accepted-operation"],
    };
    handle.emit(0, { type: "turn_completed", turn: terminal.turnsById["turn-1"]! });
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe("live");
    const replacementHandle = new FakeHandle(closeOrder);
    replacementHandle.establishmentSnapshots[0] = terminal;
    vi.mocked(driver.attach).mockResolvedValueOnce(replacementHandle as unknown as ConversationHandle);
    handle.emit(0, { type: "resnapshot_required", reason: "provider_handle_closed" }, 1);
    await vi.waitFor(() => expect(first.actor.replacementRequired).toBe(true));
    const second = await manager.acquire(input);
    expect(second.actor).not.toBe(first.actor);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    expect(observed.mock.calls[1]?.[2].provenance).toBe("recovered");
    first.release();
    second.release();
    await manager.close();
  });

  it.each([false, true])("preserves explicit recovered completion evidence across sequence gap=%s", async (sequenceGap) => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running");
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["accepted-operation"],
    };
    handle.establishmentSnapshots.push(terminal);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, {
      type: "turn_completed", turn: terminal.turnsById["turn-1"]!, completionProvenance: "recovered",
    }, sequenceGap ? 1 : 0);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe("recovered");
    await acquired.actor.replayAuthoritativeCompletions();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    expect(observed.mock.calls[1]?.[2].provenance).toBe("recovered");
    acquired.release();
    await manager.close();
  });

  it("keeps per-turn recovery evidence separate from live transitions in the same replacement snapshot", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = {
      orderedBackendTurnIds: ["recovered-turn", "live-turn"],
      turnsById: Object.fromEntries(["recovered-turn", "live-turn"].map((backendTurnId) => [backendTurnId, {
        backendTurnId, status: "in_progress" as const, orderedBackendItemIds: [],
        completionCorrelations: [`${backendTurnId}-operation`],
      }])),
      itemsById: {}, runState: "running", activeBackendTurnId: "live-turn",
    };
    handle.establishmentSnapshots.push({
      orderedBackendTurnIds: ["recovered-turn", "live-turn"],
      turnsById: Object.fromEntries(["recovered-turn", "live-turn"].map((backendTurnId) => [backendTurnId, {
        backendTurnId, status: "completed" as const, endedBy: "agent_settled" as const, orderedBackendItemIds: [],
        completionCorrelations: [`${backendTurnId}-operation`],
      }])),
      itemsById: {}, runState: "idle",
    });
    handle.establishmentRecoveredCompletionTurnIds[1] = ["recovered-turn"];
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, { type: "resnapshot_required", reason: "contradictory_state" });
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    expect(observed.mock.calls.map((call) => [call[2].backendTurnId, call[2].provenance])).toEqual([
      ["recovered-turn", "recovered"], ["live-turn", "live"],
    ]);
    acquired.release();
    await manager.close();
  });

  it("retains recovered completion evidence when projection recovery fails before a later retry", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running");
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["accepted-operation"],
    };
    handle.establishmentSnapshots.push(terminal);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    vi.spyOn(handle, "establishProjection")
      .mockRejectedValueOnce(new Error("recovery-unavailable-1"))
      .mockRejectedValueOnce(new Error("recovery-unavailable-2"))
      .mockRejectedValueOnce(new Error("recovery-unavailable-3"));
    handle.emit(0, {
      type: "turn_completed", turn: terminal.turnsById["turn-1"]!, completionProvenance: "recovered",
    }, 1);
    await vi.waitFor(() => expect(acquired.actor.projectionRecoveryRequired).toBe(true));
    expect(observed).not.toHaveBeenCalled();
    await acquired.actor.ensureProjectionCurrent();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe("recovered");
    acquired.release();
    await manager.close();
  });

  it.each(["sequence_gap", "backend_sequence_gap", "sequenced_sequence_gap", "backend_turn_identity_changed"] as const)(
    "recovers completions across %s and restores live observation after the baseline",
    async (gap) => {
      const observed = vi.fn<AuthoritativeCompletionObserver>();
      const { driver, handle, manager } = fixture(observed);
      handle.establishmentSnapshots[0] = snapshot("running");
      const terminal = snapshot();
      terminal.turnsById["turn-1"] = {
        ...terminal.turnsById["turn-1"]!, completionCorrelations: ["recovered-operation"],
      };
      handle.establishmentSnapshots.push(terminal);
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      if (gap === "backend_sequence_gap") {
        handle.emit(0, { type: "turn_completed", turn: terminal.turnsById["turn-1"]! }, 1);
      } else if (gap === "backend_turn_identity_changed") {
        handle.emit(0, {
          type: "turn_completed", turn: { ...terminal.turnsById["turn-1"]!, orderedBackendItemIds: [] },
        });
      } else if (gap === "sequenced_sequence_gap") {
        handle.establishmentListeners[0]!({
          handleSequence: 0, event: { type: "resnapshot_required", reason: "sequence_gap" },
        });
      } else {
        handle.emit(0, { type: "resnapshot_required", reason: gap });
      }
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
      expect(observed.mock.calls[0]?.[2]).toMatchObject({ backendTurnId: "turn-1", provenance: "recovered" });

      handle.emit(1, { type: "turn_started", turn: {
        backendTurnId: "turn-2", status: "in_progress", orderedBackendItemIds: [],
        completionCorrelations: ["live-operation"],
      } }, 0);
      handle.emit(1, { type: "turn_completed", turn: {
        backendTurnId: "turn-2", status: "completed", endedBy: "agent_settled", orderedBackendItemIds: [],
        completionCorrelations: ["live-operation"],
      } }, 1);
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
      expect(observed.mock.calls[1]?.[2]).toMatchObject({ backendTurnId: "turn-2", provenance: "live" });
      acquired.release();
      await manager.close();
    },
  );

  it.each(["history_changed", "contradictory_state", "buffer_overflow", "persistence_pending", "ambiguous_correlation"] as const)(
    "preserves live completion transitions across a coherent %s refresh",
    async (reason) => {
      const observed = vi.fn<AuthoritativeCompletionObserver>();
      const { driver, handle, manager } = fixture(observed);
      handle.establishmentSnapshots[0] = snapshot("running");
      const terminal = snapshot();
      terminal.turnsById["turn-1"] = {
        ...terminal.turnsById["turn-1"]!, completionCorrelations: ["live-operation"],
      };
      handle.establishmentSnapshots.push(terminal);
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      // A bounded journal may report a rebuild without the next sequence.
      // Preserve that explicit coherent cause rather than inventing a gap.
      handle.emit(0, { type: "resnapshot_required", reason }, 9);
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
      expect(observed.mock.calls[0]?.[2].provenance).toBe("live");
      acquired.release();
      await manager.close();
    },
  );

  it("does not seed a new live completion when retrying after failed projection recovery", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running");
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["recovered-operation"],
    };
    handle.establishmentSnapshots.push(terminal);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    vi.spyOn(handle, "establishProjection")
      .mockRejectedValueOnce(new Error("recovery-unavailable-1"))
      .mockRejectedValueOnce(new Error("recovery-unavailable-2"))
      .mockRejectedValueOnce(new Error("recovery-unavailable-3"));
    handle.emit(0, { type: "resnapshot_required", reason: "history_changed" });
    await vi.waitFor(() => expect(acquired.actor.projectionRecoveryRequired).toBe(true));
    expect(observed).not.toHaveBeenCalled();
    await acquired.actor.ensureProjectionCurrent();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe("recovered");
    acquired.release();
    await manager.close();
  });

  it.each(["capture", "usage"] as const)(
    "automatically covers a raw observation gap arriving during awaited %s before later live turns",
    async (phase) => {
      const observed = vi.fn<AuthoritativeCompletionObserver>();
      const { driver, handle, manager } = fixture(observed);
      handle.establishmentSnapshots[0] = snapshot("running");
      const terminal = snapshot();
      terminal.turnsById["turn-1"] = {
        ...terminal.turnsById["turn-1"]!, completionCorrelations: ["recovered-operation"],
      };
      handle.establishmentSnapshots.push(terminal, terminal);
      const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      let reached!: () => void;
      const waiting = new Promise<void>((resolve) => { reached = resolve; });
      if (phase === "capture") {
        const establish = handle.establishProjection.bind(handle);
        vi.spyOn(handle, "establishProjection").mockImplementationOnce(async (input) => {
          const result = await establish(input);
          reached();
          await blocked;
          return result;
        });
      } else {
        handle.usage.mockImplementationOnce(async () => {
          reached();
          await blocked;
          return {};
        });
      }
      handle.emit(0, { type: "resnapshot_required", reason: "history_changed" }, 0);
      await waiting;
      // The old sequenced subscription is detached; only the raw rail sees this gap.
      handle.emit(0, { type: "resnapshot_required", reason: "sequence_gap" }, 1);
      release();
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
      expect(observed.mock.calls.map((call) => call[2].provenance)).toEqual(["recovered", "recovered"]);
      expect(handle.establishCount).toBe(3);
      handle.emit(2, { type: "turn_completed", turn: {
        backendTurnId: "turn-2", status: "completed", endedBy: "agent_settled", orderedBackendItemIds: [],
        completionCorrelations: ["live-operation"],
      } }, 0);
      await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(3));
      expect(observed.mock.calls[2]?.[2]).toMatchObject({ backendTurnId: "turn-2", provenance: "live" });
      acquired.release();
      await manager.close();
    },
  );

  it.each([
    { completionFirst: true, provenance: "live", control: "unchanged" },
    { completionFirst: false, provenance: "recovered", control: "unchanged" },
    { completionFirst: true, provenance: "live", control: "reconnect" },
    { completionFirst: false, provenance: "recovered", control: "reconnect" },
    { completionFirst: true, provenance: "live", control: "reconnect during abort" },
  ] as const)("preserves receipt ordering with a blocked mailbox when completionFirst=$completionFirst and control=$control", async ({ completionFirst, provenance, control }) => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const early = { observe: vi.fn(), finish: vi.fn() };
    const { driver, handle, manager } = fixture(observed, undefined, 10, undefined, 8,
      undefined, undefined, undefined, undefined, () => early);
    handle.backendCapabilities.mockResolvedValue({ ...await handle.backendCapabilities(), liveSpeechStarts: { final: true, provisional: false } });
    const controlLifetime = new AbortController();
    const first = { generation: "original", lifetime: controlLifetime.signal, interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt };
    const next = { ...first, generation: "reconnected", lifetime: new AbortController().signal };
    let reconnect!: () => void;
    vi.mocked(driver.attach).mockImplementation(async input => {
      reconnect = () => input.onControlReady?.(next);
      if (control === "reconnect during abort") controlLifetime.signal.addEventListener("abort", reconnect, { once: true });
      input.onControlReady?.(first);
      return handle as unknown as ConversationHandle;
    });
    const initial = snapshot("running");
    initial.turnsById["turn-1"]!.completionCorrelations = ["accepted-operation"];
    handle.establishmentSnapshots[0] = initial;
    const item = { backendItemId: "final", backendTurnId: "turn-1", sourceOrder: 1, status: "streaming" as const,
      semanticKind: "assistant_message" as const, responsePhase: "final" as const, markdown: { text: "An audible answer." } };
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, orderedBackendItemIds: ["item-1", "final"], completionCorrelations: ["accepted-operation"],
    };
    terminal.itemsById.final = { ...item, status: "completed" };
    handle.establishmentSnapshots.push(terminal);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, { type: "item_started", item, liveSpeechStart: "final" }, 0);
    await acquired.actor.captureSnapshotState();
    expect(early.observe).toHaveBeenCalledWith(item.markdown.text, ["unclassified"]);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    handle.usage.mockImplementationOnce(async () => { reached(); await blocked; return {}; });
    const reading = acquired.actor.usage();
    await waiting;
    const disconnect = (sequence: number) => {
      if (control !== "unchanged") {
        // Codex expires this control synchronously, then reports its projection gap later.
        controlLifetime.abort();
        expect(early.finish.mock.calls).toEqual([[completionFirst ? "observation_ended" : "authority_lost"]]);
        if (control === "reconnect") reconnect();
        expect(early.finish.mock.calls).toEqual([[completionFirst ? "observation_ended" : "authority_lost"]]);
      }
      handle.emit(0, { type: "resnapshot_required", reason: "sequence_gap" }, sequence);
    };
    try {
      handle.emit(0, { type: "item_completed", item: terminal.itemsById.final! }, 1);
      if (!completionFirst) disconnect(2);
      handle.emit(0, { type: "turn_completed", turn: terminal.turnsById["turn-1"]! }, completionFirst ? 2 : 3);
      if (completionFirst) disconnect(3);
      expect(observed).not.toHaveBeenCalled();
      expect(early.finish.mock.calls).toEqual([[completionFirst ? "observation_ended" : "authority_lost"]]);
    } finally { release(); }
    await reading;
    const expectedPublications = completionFirst ? 2 : 1;
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(expectedPublications));
    await acquired.actor.replayAuthoritativeCompletions();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(expectedPublications + 1));
    expect(early.finish.mock.calls).toEqual([[completionFirst ? "observation_ended" : "authority_lost"]]);
    expect(observed.mock.calls.every(([, , completion]) => completion.provenance === provenance &&
      completion.backendCorrelation === "accepted-operation" && completion.classifiedResult?.final?.text === item.markdown.text)).toBe(true);
    acquired.release();
    await manager.close();
  });

  it("bounds automatic captures without failing a current projection and restores live observation on natural refresh", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running");
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const notices: ConversationActorEvent[] = [];
    acquired.actor.subscribe((event) => {
      if (event.type === "backend_event" && event.event.type === "notice") notices.push(event);
    });
    const establish = handle.establishProjection.bind(handle);
    const replacement = vi.spyOn(handle, "establishProjection").mockImplementation(async (input) => {
      const result = await establish(input);
      for (const listener of handle.rawListeners) listener({ type: "resnapshot_required", reason: "sequence_gap" });
      return result;
    });
    handle.emit(0, { type: "resnapshot_required", reason: "history_changed" });
    await vi.waitFor(() => expect(replacement).toHaveBeenCalledTimes(2));
    // A successful projection stays usable while voice observation is fenced.
    await acquired.actor.usage();
    expect(replacement).toHaveBeenCalledTimes(2);
    expect(acquired.actor.projectionRecoveryRequired).toBe(false);
    expect(notices).toEqual([]);

    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["recovered-operation"],
    };
    handle.emit(2, { type: "turn_completed", turn: terminal.turnsById["turn-1"]! }, 0);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(observed.mock.calls[0]?.[2].provenance).toBe("recovered");

    replacement.mockRestore();
    handle.establishmentSnapshots[3] = terminal;
    handle.emit(2, { type: "resnapshot_required", reason: "history_changed" }, 1);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    expect(handle.establishCount).toBe(4);
    handle.emit(3, { type: "turn_completed", turn: {
      backendTurnId: "turn-2", status: "completed", endedBy: "agent_settled", orderedBackendItemIds: [],
      completionCorrelations: ["live-operation"],
    } }, 0);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(3));
    expect(observed.mock.calls[2]?.[2]).toMatchObject({ backendTurnId: "turn-2", provenance: "live" });
    expect(acquired.actor.projectionRecoveryRequired).toBe(false);
    expect(notices).toEqual([]);
    acquired.release();
    await manager.close();
  });

  it("processes a completion received before a gap during establishment before the automatic replacement", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running");
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["live-operation"],
    };
    handle.establishmentSnapshots.push(snapshot("running"), terminal);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    handle.usage.mockImplementationOnce(async () => { reached(); await blocked; return {}; });
    handle.emit(0, { type: "resnapshot_required", reason: "history_changed" });
    await waiting;
    handle.emit(1, { type: "turn_completed", turn: terminal.turnsById["turn-1"]! }, 0);
    handle.emit(1, { type: "resnapshot_required", reason: "sequence_gap" }, 1);
    release();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    expect(observed.mock.calls.map((call) => call[2].provenance)).toEqual(["live", "live"]);
    await acquired.actor.usage();
    expect(handle.establishCount).toBe(3);
    acquired.release();
    await manager.close();
  });

  it("aborts the automatic additional capture when the actor closes", async () => {
    const { driver, handle, manager } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running");
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const establish = handle.establishProjection.bind(handle);
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    let additionalSignal: AbortSignal | undefined;
    const replacement = vi.spyOn(handle, "establishProjection")
      .mockImplementationOnce(async (input) => {
        const result = await establish(input);
        for (const listener of handle.rawListeners) listener({ type: "resnapshot_required", reason: "sequence_gap" });
        return result;
      })
      .mockImplementationOnce(({ signal }) => new Promise((_resolve, reject) => {
        additionalSignal = signal;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        reached();
      }));
    handle.emit(0, { type: "resnapshot_required", reason: "history_changed" });
    await waiting;
    await acquired.actor.close();
    expect(additionalSignal?.aborted).toBe(true);
    expect(replacement).toHaveBeenCalledTimes(2);
    acquired.release();
    await manager.close();
  });

  it("keeps an already observed live identity live across an observation gap and acceptance replay", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running");
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["live-operation"],
    };
    handle.establishmentSnapshots.push(terminal);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, { type: "turn_completed", turn: terminal.turnsById["turn-1"]! }, 0);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    handle.emit(0, { type: "resnapshot_required", reason: "sequence_gap" }, 1);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
    await acquired.actor.replayAuthoritativeCompletions();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(3));
    expect(observed.mock.calls.map((call) => call[2].provenance)).toEqual(["live", "live", "live"]);
    acquired.release();
    await manager.close();
  });

  it("inherits an earlier live completion through an explicitly recovered duplicate and replacement", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running");
    const terminal = snapshot();
    terminal.turnsById["turn-1"] = {
      ...terminal.turnsById["turn-1"]!, completionCorrelations: ["accepted-operation"],
    };
    handle.establishmentSnapshots.push(terminal);
    handle.establishmentRecoveredCompletionTurnIds[1] = ["turn-1"];
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, { type: "turn_completed", turn: terminal.turnsById["turn-1"]! }, 0);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    handle.emit(0, {
      type: "turn_completed", turn: terminal.turnsById["turn-1"]!, completionProvenance: "recovered",
    }, 1);
    handle.emit(0, { type: "resnapshot_required", reason: "contradictory_state" }, 2);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(3));
    expect(observed.mock.calls.map((call) => call[2].provenance)).toEqual(["live", "live", "live"]);
    acquired.release();
    await manager.close();
  });

  it("retains 512 completion identities and audience watermarks, then evicts the oldest while preserving publications", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    let watermark = 0;
    const captureWatermark = vi.fn(() => ({ subscriberWatermark: ++watermark, userInputRevision: watermark, superseded: false }));
    const { driver, handle, manager } = fixture(observed, undefined, 10, undefined, 8, undefined, captureWatermark);
    const empty: BackendConversationSnapshot = { orderedBackendTurnIds: [], turnsById: {}, itemsById: {}, runState: "idle" };
    handle.establishmentSnapshots[0] = empty;
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const completion = (index: number): BackendConversationEvent => ({ type: "turn_completed", turn: {
        backendTurnId: `turn-${index}`, status: "completed", endedBy: "agent_settled", orderedBackendItemIds: [],
        completionCorrelations: [`operation-${index}`],
    } });
    for (let index = 0; index < 512; index += 1) {
      handle.emit(0, completion(index), index);
    }
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(512));
    expect(captureWatermark).toHaveBeenCalledTimes(512);
    handle.emit(0, completion(0), 512);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(513));
    expect(observed.mock.calls[512]?.[2]).toMatchObject({
      backendTurnId: "turn-0", provenance: "live", voiceSubscriberWatermark: 1,
    });
    expect(captureWatermark).toHaveBeenCalledTimes(512);

    handle.emit(0, completion(512), 513);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(514));
    expect(captureWatermark).toHaveBeenCalledTimes(513);
    expect(observed.mock.calls.every((call) => call[2].provenance === "live")).toBe(true);
    observed.mockClear();
    await acquired.actor.replayAuthoritativeCompletions();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(513));
    expect(observed.mock.calls[0]?.[2]).toMatchObject({ backendTurnId: "turn-0", provenance: "recovered" });
    expect(observed.mock.calls[0]?.[2].voiceSubscriberWatermark).toBeUndefined();
    expect(observed.mock.calls.slice(1).every((call) => call[2].provenance === "live")).toBe(true);
    expect(observed.mock.calls.slice(1).map((call) => call[2].voiceSubscriberWatermark)).toEqual(
      Array.from({ length: 512 }, (_, index) => index + 2),
    );
    expect(captureWatermark).toHaveBeenCalledTimes(513);

    // A fresh live observation after the turn leaves retained history must
    // capture again, proving the manager also evicted its oldest watermark.
    handle.establishmentSnapshots[1] = empty;
    handle.emit(0, { type: "resnapshot_required", reason: "history_changed" }, 514);
    await acquired.actor.captureSnapshotState();
    expect(handle.establishCount).toBe(2);
    handle.emit(1, completion(0), 0);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(514));
    expect(captureWatermark).toHaveBeenCalledTimes(514);
    expect(observed.mock.calls[513]?.[2]).toMatchObject({
      backendTurnId: "turn-0", provenance: "live", voiceSubscriberWatermark: 514,
    });
    acquired.release();
    await manager.close();
  });

  it.each([
    ["completed", "agent_settled"],
    ["interrupted", "interrupted"],
    ["failed", "failed"],
  ] as const)(
    "publishes a stable backend completion identity after %s projection",
    async (status, endedBy) => {
      const { driver, handle, manager } = fixture();
      handle.establishmentSnapshots[0] = snapshot("running", "a");
      const acquired = await manager.acquire({
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      });
      const completions: Array<{
        backendCorrelation: string;
        backendTurnId: string;
        applicationTurnId: string;
        completionIdentity: string;
        provenance: "live" | "recovered";
        outcome: "completed" | "interrupted" | "failed";
        result: { readonly text: string };
      }> = [];
      acquired.actor.subscribe((event) => {
        if (event.type === "authoritative_completion") {
          completions.push({
            backendCorrelation: event.backendCorrelation,
            backendTurnId: event.backendTurnId,
            applicationTurnId: event.applicationTurnId,
            completionIdentity: event.completionIdentity,
            provenance: event.provenance,
            outcome: event.outcome,
            result: event.result,
          });
        }
      });
      handle.emit(0, {
        type: "turn_completed",
        turn: {
          backendTurnId: "turn-1",
          status,
          endedBy,
          completedAt: "2026-07-30T12:00:00.000Z",
          orderedBackendItemIds: ["item-1"],
        },
      });
      await vi.waitFor(() =>
        expect(completions).toEqual([
          {
            backendCorrelation: "turn-1",
            backendTurnId: "turn-1",
            applicationTurnId: projectedTurnId,
            completionIdentity: `turn-1:${status}`,
            provenance: "live",
            outcome: status,
            result: { text: "a" },
          },
        ]),
      );
      acquired.release();
      await manager.close();
    },
  );

  it("does not publish completion from a sequence-gap event rejected by resnapshot", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { driver, handle, manager } = fixture(observed);
    handle.establishmentSnapshots[0] = snapshot("running", "initial");
    handle.establishmentSnapshots.push(snapshot("running", "replacement"));
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const actorCompletions: ConversationActorEvent[] = [];
    acquired.actor.subscribe((event) => {
      if (event.type === "authoritative_completion") {
        actorCompletions.push(event);
      }
    });

    handle.emit(
      0,
      {
        type: "turn_completed",
        turn: {
          backendTurnId: "turn-1",
          completionCorrelations: ["rejected-operation"],
          status: "completed",
          endedBy: "agent_settled",
          completedAt: "2026-07-30T12:00:00.000Z",
          orderedBackendItemIds: ["item-1"],
        },
      },
      1,
    );

    await vi.waitFor(() => expect(handle.establishCount).toBe(2));
    expect(actorCompletions).toEqual([]);
    expect(observed).not.toHaveBeenCalled();
    expect(acquired.actor.timeline.runState).toBe("running");
    acquired.release();
    await manager.close();
  });

  it("observes live and restart-replayed accepted completions, with the turn's own times, without a runtime", async () => {
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const live = fixture(observed);
    live.handle.establishmentSnapshots[0] = snapshot("running", "a");
    const acquired = await live.manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver: live.driver,
    });
    live.handle.emit(0, {
      type: "turn_completed",
      turn: {
        backendTurnId: "turn-1",
        completionCorrelations: [
          "accepted-operation",
          "accepted-steer-operation",
        ],
        status: "completed",
        endedBy: "agent_settled",
        startedAt: "2026-07-30T11:58:00.000Z",
        completedAt: "2026-07-30T12:00:00.000Z",
        orderedBackendItemIds: ["item-1"],
      },
    });
    await vi.waitFor(() =>
      expect(observed).toHaveBeenCalledWith(
        scope,
        binding.applicationThreadId,
        {
          backendCorrelation: "accepted-operation",
          backendCorrelations: ["accepted-operation", "accepted-steer-operation"],
          backendTurnId: "turn-1",
          applicationTurnId: projectedTurnId,
          completionIdentity: "turn-1:completed",
          provenance: "live",
          outcome: "completed",
          result: { text: "a" },
          classifiedResult: { partial: null, provisional: null, final: null, unclassified: { text: "a" } },
          startedAt: "2026-07-30T11:58:00.000Z",
          completedAt: "2026-07-30T12:00:00.000Z",
        },
      ),
    );
    expect(observed).toHaveBeenCalledWith(scope, binding.applicationThreadId, {
      backendCorrelation: "accepted-steer-operation",
      backendCorrelations: ["accepted-operation", "accepted-steer-operation"],
      backendTurnId: "turn-1",
      applicationTurnId: projectedTurnId,
      completionIdentity: "turn-1:completed",
      provenance: "live",
      outcome: "completed",
      result: { text: "a" },
      classifiedResult: { partial: null, provisional: null, final: null, unclassified: { text: "a" } },
      startedAt: "2026-07-30T11:58:00.000Z",
      completedAt: "2026-07-30T12:00:00.000Z",
    });
    acquired.release();
    await live.manager.close();

    observed.mockClear();
    const reopened = fixture(observed);
    reopened.handle.establishmentSnapshots[0] = {
      ...snapshot(),
      turnsById: {
        "turn-1": {
          ...snapshot().turnsById["turn-1"]!,
          completionCorrelations: [
            "accepted-operation",
            "accepted-steer-operation",
          ],
          startedAt: "2026-07-30T11:58:00.000Z",
          completedAt: "2026-07-30T12:00:01.000Z",
        },
      },
    };
    const replayed = await reopened.manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver: reopened.driver,
    });
    await vi.waitFor(() =>
      expect(observed).toHaveBeenCalledWith(
        scope,
        binding.applicationThreadId,
        {
          backendCorrelation: "accepted-operation",
          backendCorrelations: ["accepted-operation", "accepted-steer-operation"],
          backendTurnId: "turn-1",
          applicationTurnId: projectedTurnId,
          completionIdentity: "turn-1:completed",
          provenance: "recovered",
          outcome: "completed",
          result: { text: "hello" },
          classifiedResult: { partial: null, provisional: null, final: null, unclassified: { text: "hello" } },
          startedAt: "2026-07-30T11:58:00.000Z",
          completedAt: "2026-07-30T12:00:01.000Z",
        },
      ),
    );
    expect(observed).toHaveBeenCalledWith(scope, binding.applicationThreadId, {
      backendCorrelation: "accepted-steer-operation",
      backendCorrelations: ["accepted-operation", "accepted-steer-operation"],
      backendTurnId: "turn-1",
      applicationTurnId: projectedTurnId,
      completionIdentity: "turn-1:completed",
      provenance: "recovered",
      outcome: "completed",
      result: { text: "hello" },
      classifiedResult: { partial: null, provisional: null, final: null, unclassified: { text: "hello" } },
      startedAt: "2026-07-30T11:58:00.000Z",
      completedAt: "2026-07-30T12:00:01.000Z",
    });
    replayed.release();
    await reopened.manager.close();
  });

  it("serializes newly observed terminal submissions before their completions", async () => {
    const order: string[] = [];
    let releaseSubmission!: () => void;
    const submissionMayFinish = new Promise<void>((resolve) => {
      releaseSubmission = resolve;
    });
    const completion = vi.fn<AuthoritativeCompletionObserver>(() => {
      order.push("completion");
    });
    const submission = vi.fn<SubmissionCorrelationObserver>(async () => {
      order.push("submission-started");
      await submissionMayFinish;
      order.push("submission-finished");
    });
    const { driver, handle, manager } = fixture(completion, submission);
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    handle.emit(0, {
      type: "turn_completed",
      turn: {
        backendTurnId: "turn-1",
        completionCorrelations: ["uncertain-steer"],
        status: "completed",
        endedBy: "agent_settled",
        completedAt: "2026-07-30T12:00:00.000Z",
        orderedBackendItemIds: ["item-1"],
      },
    });
    await vi.waitFor(() => expect(order).toEqual(["submission-started"]));
    expect(completion).not.toHaveBeenCalled();

    releaseSubmission();
    await vi.waitFor(() =>
      expect(order).toEqual([
        "submission-started",
        "submission-finished",
        "completion",
      ]),
    );

    acquired.release();
    await manager.close();
  });

  it("drains delayed durable completion before closing resources", async () => {
    let runState: "preparing" | "active" | "completed" | "interrupted" =
      "preparing";
    let releaseSubmission!: () => void;
    const submissionMayFinish = new Promise<void>((resolve) => {
      releaseSubmission = resolve;
    });
    const submission = vi.fn<SubmissionCorrelationObserver>(async () => {
      runState = "active";
      await submissionMayFinish;
    });
    const completion = vi.fn<AuthoritativeCompletionObserver>(() => {
      runState = "completed";
    });
    const { driver, handle, manager } = fixture(completion, submission);
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    handle.emit(0, {
      type: "turn_completed",
      turn: {
        backendTurnId: "turn-1",
        completionCorrelations: ["delayed-completion-operation"],
        status: "completed",
        endedBy: "agent_settled",
        completedAt: "2026-07-30T12:00:00.000Z",
        orderedBackendItemIds: ["item-1"],
      },
    });
    await vi.waitFor(() => expect(submission).toHaveBeenCalledOnce());

    const closing = manager.close();
    await Promise.resolve();
    expect(handle.close).not.toHaveBeenCalled();
    releaseSubmission();
    await closing;

    expect(completion).toHaveBeenCalledOnce();
    expect(runState).toBe("completed");
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("waits for a non-resolving authoritative observer before closing resources", async () => {
    let releaseObserver!: () => void;
    const observerMayFinish = new Promise<void>((resolve) => {
      releaseObserver = resolve;
    });
    const completion = vi.fn<AuthoritativeCompletionObserver>(
      () => observerMayFinish,
    );
    const { driver, handle, manager } = fixture(completion);
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    handle.emit(0, {
      type: "turn_completed",
      turn: {
        backendTurnId: "turn-1",
        completionCorrelations: ["blocked-observer-operation"],
        status: "completed",
        endedBy: "agent_settled",
        completedAt: "2026-07-30T12:00:00.000Z",
        orderedBackendItemIds: ["item-1"],
      },
    });
    await vi.waitFor(() => expect(completion).toHaveBeenCalledOnce());

    const closing = manager.close();
    await Promise.resolve();
    expect(handle.close).not.toHaveBeenCalled();

    releaseObserver();
    await closing;
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("drains delayed authoritative completion before idle eviction", async () => {
    let runState: "preparing" | "active" | "completed" | "interrupted" =
      "preparing";
    let releaseSubmission!: () => void;
    const submissionMayFinish = new Promise<void>((resolve) => {
      releaseSubmission = resolve;
    });
    const submission = vi.fn<SubmissionCorrelationObserver>(async () => {
      runState = "active";
      await submissionMayFinish;
    });
    const completion = vi.fn<AuthoritativeCompletionObserver>(() => {
      runState = "completed";
    });
    const { driver, handle, manager } = fixture(completion, submission);
    handle.establishmentSnapshots[0] = snapshot();
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    handle.emit(0, {
      type: "turn_completed",
      turn: {
        backendTurnId: "turn-1",
        completionCorrelations: ["delayed-eviction-operation"],
        status: "completed",
        endedBy: "agent_settled",
        completedAt: "2026-07-30T12:00:00.000Z",
        orderedBackendItemIds: ["item-1"],
      },
    });
    await vi.waitFor(() => expect(submission).toHaveBeenCalledOnce());
    expect(acquired.actor.canEvict).toBe(true);
    acquired.release();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(handle.close).not.toHaveBeenCalled();

    releaseSubmission();
    await vi.waitFor(() => expect(handle.close).toHaveBeenCalledOnce());
    expect(completion).toHaveBeenCalledOnce();
    expect(runState).toBe("completed");
    await manager.close();
  });

  it("defers production-shaped uncertain recovery beyond idle eviction observer drain", async () => {
    const backgroundErrors: unknown[] = [];
    const followUp = new DeferredProductionOperations((error) =>
      backgroundErrors.push(error),
    );
    let manager!: ReturnType<typeof fixture>["manager"];
    let recoveryCompleted = false;
    let releaseRecovery!: () => void;
    const evictionStarted = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    const input = {
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver: undefined as unknown as ConversationBackendDriver,
    };
    const completion = vi.fn<AuthoritativeCompletionObserver>(() => {
      // Production durably observes completion in this awaited callback, then
      // owns uncertain runtime recovery in a deferred, shutdown-tracked task.
      followUp.defer(async () => {
        await evictionStarted;
        const recovered = await manager.acquire(input);
        recovered.release();
        recoveryCompleted = true;
      });
    });
    const current = fixture(completion);
    manager = current.manager;
    input.driver = current.driver;
    current.handle.close.mockImplementationOnce(async () => {
      current.closeOrder.push("handle-close");
      releaseRecovery();
    });
    current.handle.establishmentSnapshots[0] = snapshot();
    const acquired = await manager.acquire(input);

    current.handle.emit(0, {
      type: "turn_completed",
      turn: {
        backendTurnId: "turn-1",
        completionCorrelations: ["uncertain-operation"],
        status: "completed",
        endedBy: "agent_settled",
        completedAt: "2026-07-30T12:00:00.000Z",
        orderedBackendItemIds: ["item-1"],
      },
    });
    await vi.waitFor(() => expect(completion).toHaveBeenCalledOnce());
    acquired.release();

    await vi.waitFor(() => expect(current.handle.close).toHaveBeenCalled());
    await vi.waitFor(() => expect(recoveryCompleted).toBe(true));
    expect(backgroundErrors).toEqual([]);
    expect(current.driver.attach).toHaveBeenCalledTimes(2);

    await followUp.close();
    await manager.close();
  });

  it("publishes newly correlated active turn updates as submissions", async () => {
    const submission = vi.fn<SubmissionCorrelationObserver>();
    const { driver, handle, manager } = fixture(undefined, submission);
    handle.establishmentSnapshots[0] = snapshot("running", "a");
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });

    handle.emit(0, {
      type: "turn_updated",
      turn: {
        ...snapshot("running", "a").turnsById["turn-1"]!,
        completionCorrelations: ["uncertain-steer"],
      },
    });
    await vi.waitFor(() =>
      expect(submission).toHaveBeenCalledWith(
        scope,
        binding.applicationThreadId,
        {
          backendCorrelation: "uncertain-steer",
        },
      ),
    );

    acquired.release();
    await manager.close();
  });

  it("continues reverse-order cleanup when unsubscribe and handle close fail", async () => {
    const { closeOrder, driver, handle, lease, manager } = fixture();
    handle.throwOnUnsubscribe = true;
    handle.close.mockImplementationOnce(async () => {
      closeOrder.push("handle-close");
      throw new Error("handle_close_failed");
    });
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    acquired.release();
    await expect(manager.close()).rejects.toBeInstanceOf(AggregateError);
    expect(closeOrder).toEqual([
      "unsubscribe-0",
      "handle-close",
      "lease-release",
    ]);
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("removes a subscriber whose initial snapshot callback throws", async () => {
    const { driver, handle, manager } = fixture();
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const listener = vi.fn(() => {
      throw new Error("subscriber_failed");
    });
    expect(() => acquired.actor.subscribe(listener)).toThrow(
      "subscriber_failed",
    );
    handle.emit(0, {
      type: "notice",
      notice: {
        id: "undelivered-notice",
        tone: "info",
        message: { text: "not delivered" },
        createdAt: "2026-07-30T12:00:00.000Z",
      },
    });
    await Promise.resolve();
    expect(listener).toHaveBeenCalledOnce();
    acquired.release();
    const firstClose = manager.close();
    const secondClose = manager.close();
    expect(firstClose).toBe(secondClose);
    await firstClose;
  });

  it("aborts a blocked initial establishment during manager shutdown", async () => {
    const { closeOrder, driver, handle, lease, manager } = fixture();
    vi.spyOn(handle, "establishProjection").mockImplementationOnce(
      ({ signal }) =>
        new Promise<EstablishedBackendProjection>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Error("establishment_aborted")),
            { once: true },
          );
        }),
    );
    const acquiring = manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    await vi.waitFor(() => expect(driver.attach).toHaveBeenCalledOnce());

    const closing = manager.close();
    await expect(acquiring).rejects.toThrow(
      "Conversation actor creation was cancelled",
    );
    await expect(closing).resolves.toBeUndefined();
    expect(closeOrder).toEqual(["handle-close", "lease-release"]);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("quarantines an entry when idle eviction cannot prove handle closure", async () => {
    vi.useFakeTimers();
    try {
      const { driver, handle, manager } = fixture();
      handle.close.mockRejectedValueOnce(new Error("handle_close_failed"));
      const input = {
        scope,
        binding,
        workspace,
        opaqueBindingDetail: "opaque",
        driver,
      };
      const acquired = await manager.acquire(input);
      acquired.release();
      await vi.advanceTimersByTimeAsync(10);
      await vi.waitFor(() => expect(handle.close).toHaveBeenCalledOnce());

      await expect(manager.acquire(input)).rejects.toThrow(
        "conversation_actor_close_unproven",
      );
      expect(driver.attach).toHaveBeenCalledOnce();
      await expect(manager.close()).rejects.toBeInstanceOf(AggregateError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one resource-closure transition between idle and forced close", async () => {
    const { driver, handle, manager } = fixture();
    let releaseClose!: () => void;
    handle.close.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          releaseClose = () => resolve(undefined);
        }),
    );
    const acquired = await manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    });
    const idleClose = acquired.actor.closeIfIdle();
    await vi.waitFor(() => expect(handle.close).toHaveBeenCalledOnce());
    expect(handle.close).toHaveBeenCalledWith({ reason: "evicted" });
    const forcedClose = acquired.actor.close();
    releaseClose();

    await expect(idleClose).resolves.toBe(true);
    await expect(forcedClose).resolves.toBeUndefined();
    expect(handle.close).toHaveBeenCalledOnce();
    acquired.release();
    await manager.close();
  });

  it("quarantines a failed creation whose attached handle did not close", async () => {
    const { driver, handle, manager } = fixture();
    vi.spyOn(handle, "establishProjection").mockRejectedValueOnce(
      new Error("establishment_failed"),
    );
    handle.close.mockRejectedValueOnce(new Error("handle_close_failed"));
    const input = {
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver,
    };

    await expect(manager.acquire(input)).rejects.toBeInstanceOf(AggregateError);
    await expect(manager.acquire(input)).rejects.toThrow(
      "conversation_actor_close_unproven",
    );
    expect(driver.attach).toHaveBeenCalledOnce();
    await expect(manager.close()).rejects.toBeInstanceOf(AggregateError);
  });
});

describe("actor reconnect projection recovery", () => {
  const transient = new BackendError({
    category: "unavailable", retryable: true, crossedSubmissionBoundary: false, safeMessage: "Projection temporarily unavailable.",
  });

  async function reconnectFixture(initial: "correlated" | "uncorrelated" | "just submitted" = "correlated") {
    vi.useFakeTimers();
    const observed = vi.fn<AuthoritativeCompletionObserver>();
    const { manager, driver, handle } = fixture(observed);
    onTestFinished(async () => {
      try { await manager.close(); } finally { vi.useRealTimers(); }
    });
    const baseline = snapshot(initial === "just submitted" ? "idle" : "running");
    if (initial === "correlated") {
      baseline.turnsById["turn-1"]!.completionCorrelations = ["accepted-operation"];
    }
    handle.establishmentSnapshots[0] = baseline;
    const { actor, release } = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    if (initial === "just submitted") {
      await actor.submit({
        applicationOperationId: "accepted-operation", source: { kind: "user" }, mutationId: "mutation",
        reconciliationToken: "token", text: "Start work", contextExcerpts: [], taskContexts: [], attachments: [],
      });
    }
    release();
    const establish = vi.spyOn(handle, "establishProjection");
    function reportGap() {
      const event = { type: "resnapshot_required", reason: "sequence_gap" } as const;
      // Codex notifies its projection subscriber before independent handle observers.
      handle.establishmentListeners[handle.establishCount - 1]?.({ handleSequence: 0, event });
      for (const listener of handle.rawListeners) listener(event);
    }
    function reconnect() {
      const connection = new AbortController();
      handle.projectionReconnectLifetime = connection.signal;
      reportGap();
      return connection;
    }
    return { actor, establish, handle, observed, reconnect, reportGap };
  }

  it("uses a finite backoff for an accepted turn and lets another mailbox read run between attempts", async () => {
    const f = await reconnectFixture();
    const start = Date.now();
    const attempts: number[] = [];
    f.establish.mockImplementation(async () => {
      attempts.push(Date.now() - start);
      throw transient;
    });
    f.reconnect();
    await vi.advanceTimersByTimeAsync(500);
    expect(attempts).toEqual([0]);
    expect((await f.actor.captureSnapshotState()).timeline.runState).toBe("running");
    f.reportGap();
    await vi.advanceTimersByTimeAsync(120_000);
    f.reportGap();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts).toEqual([0, 1_000, 3_000, 8_000, 18_000, 38_000, 78_000]);
    expect(f.observed).not.toHaveBeenCalled();
    expect(f.actor.projectionRecoveryRequired).toBe(true);
  });

  it("limits elapsed time from readiness including an in-flight read", async () => {
    const f = await reconnectFixture();
    const signals: AbortSignal[] = [];
    f.establish.mockRejectedValueOnce(transient).mockImplementation(async ({ signal }) => {
      signals.push(signal);
      return await new Promise<never>((_, reject) => {
        signal.throwIfAborted();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    f.reconnect();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(signals.map(signal => signal.aborted)).toEqual([false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.establish).toHaveBeenCalledTimes(2);
    expect(f.observed).not.toHaveBeenCalled();
  });

  it("discards terminal evidence from a capture that outlives the reconnect deadline", async () => {
    const f = await reconnectFixture();
    const terminal = snapshot("idle", "Work finished");
    terminal.turnsById["turn-1"]!.completionCorrelations = ["accepted-operation"];
    f.handle.establishmentSnapshots.push(terminal);
    let finishUsage!: () => void;
    const pendingUsage = new Promise<void>(resolve => { finishUsage = resolve; });
    f.handle.usage.mockImplementationOnce(async () => { await pendingUsage; return {}; });
    try {
      f.reconnect();
      await vi.advanceTimersByTimeAsync(120_000);
    } finally {
      finishUsage();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(f.establish).toHaveBeenCalledOnce();
    expect(f.actor.projectionRecoveryRequired).toBe(true);
    expect(f.actor.timeline.runState).toBe("running");
    expect(f.observed).not.toHaveBeenCalled();
  });

  it.each([
    ["permanent", new BackendError({ category: "permission_denied", retryable: false, crossedSubmissionBoundary: false, safeMessage: "Access denied." })],
    ["futile", new BackendError({ category: "unavailable", retryable: true, projectionRecovery: "futile", crossedSubmissionBoundary: false, safeMessage: "Projection limit reached." })],
    ["unclassified", new Error("unexpected read failure")],
  ] as const)("stops automatic reads after a %s error", async (_kind, error) => {
    const f = await reconnectFixture();
    f.establish.mockRejectedValue(error);
    f.reconnect();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.establish).toHaveBeenCalledOnce();
    expect(f.observed).not.toHaveBeenCalled();
    expect(f.actor.projectionRecoveryRequired).toBe(true);
  });

  it("cancels a lost generation and recovers on raw readiness for a later connection", async () => {
    const f = await reconnectFixture();
    f.establish.mockRejectedValueOnce(transient);
    const old = f.reconnect();
    await vi.advanceTimersByTimeAsync(500);
    old.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.establish).toHaveBeenCalledOnce();
    expect(f.handle.establishmentListeners.filter(Boolean)).toHaveLength(0);
    f.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.actor.projectionRecoveryRequired).toBe(false);
    f.handle.emit(1, { type: "turn_completed", turn: {
      ...f.handle.establishmentSnapshots[0]!.turnsById["turn-1"]!,
      status: "completed", endedBy: "agent_settled",
    } });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.establish).toHaveBeenCalledTimes(2);
    expect(f.observed.mock.calls.map(call => call[2])).toMatchObject([
      { backendCorrelation: "accepted-operation", backendTurnId: "turn-1", outcome: "completed" },
    ]);
  });

  it.each(["manual reopen", "handle replacement", "close"] as const)("cancels delayed reads after %s", async action => {
    // The native turn notification may arrive after a successful submit receipt.
    const f = await reconnectFixture("just submitted");
    const notices: string[] = [];
    f.actor.subscribe(event => {
      if (event.type === "backend_event" && event.event.type === "notice") notices.push(event.event.notice.id);
    });
    f.establish.mockRejectedValueOnce(transient);
    f.reconnect();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.establish).toHaveBeenCalledOnce();
    if (action === "manual reopen") {
      await f.actor.ensureProjectionCurrent();
      expect(f.actor.projectionRecoveryRequired).toBe(false);
    } else if (action === "handle replacement") {
      for (const listener of f.handle.rawListeners) {
        listener({ type: "resnapshot_required", reason: "provider_handle_closed" });
      }
    } else {
      await f.actor.close();
    }
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.establish).toHaveBeenCalledTimes(action === "manual reopen" ? 2 : 1);
    expect(notices.filter(id => id.startsWith("projection-recovery-failed-"))).toEqual([]);
  });

  it("leaves uncorrelated provider work on ordinary projection recovery", async () => {
    const f = await reconnectFixture("uncorrelated");
    f.establish.mockRejectedValue(transient);
    f.reconnect();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.establish).toHaveBeenCalledTimes(3);
  });
});

describe("authoritative pending interaction subscription replay", () => {
  const opened: Extract<BackendConversationEvent, { type: "interaction_opened" }> = {
    type: "interaction_opened", interaction: {
      backendInteractionId: "permission-before-broker", kind: "confirmation",
      sourceLabel: { text: "Provider" }, title: { text: "Allow command?" },
      message: { text: "Run the requested command." }, openedAt: "2026-09-12T12:00:00.000Z",
      secret: false, destructive: false, cancellable: true,
    },
  };
  it("replays an early pending interaction to a late broker and never replays its settled result", async () => {
    const { managerOptions, handle, driver } = fixture();
    const onBlockingRequest = vi.fn();
    const manager = new ConversationActorManager({ ...managerOptions, onBlockingRequest });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver }, { idleRelease: "retain" });
    handle.emit(0, opened, 0);
    await acquired.actor.captureSnapshotState();
    expect(onBlockingRequest).toHaveBeenCalledExactlyOnceWith(scope, binding.applicationThreadId, opened.interaction);
    const pendingEvents: ConversationActorEvent[] = [];
    const unsubscribe = acquired.actor.subscribe(event => pendingEvents.push(event));
    expect(pendingEvents[0]?.type).toBe("projection_replaced");
    expect(pendingEvents.filter(event => event.type === "backend_event" && event.event.type === "interaction_opened"))
      .toEqual([{ type: "backend_event", generation: acquired.actor.timeline.generation, event: opened }]);
    handle.emit(0, { type: "interaction_resolved", backendInteractionId: opened.interaction.backendInteractionId }, 1);
    await acquired.actor.captureSnapshotState();
    const settledEvents: ConversationActorEvent[] = [];
    const unsubscribeSettled = acquired.actor.subscribe(event => settledEvents.push(event));
    expect(settledEvents.some(event => event.type === "backend_event" && event.event.type === "interaction_opened")).toBe(false);
    unsubscribe(); unsubscribeSettled(); acquired.release(); await manager.close();
  });
  async function runningThreadWithInventory() {
    const { database, scope, inventory, ids } = applicationSummaryFixture(1);
    const threadId = ids[0]!;
    const publish = vi.fn();
    const observeRequest = vi.spyOn(inventory, "observeBlockingRequest");
    const blocking = new BlockingRequestInventory(inventory, publish);
    const broker = new InteractionBroker({
      onOpened: (owner, interaction, identity) => blocking.observe(owner, interaction.threadId, identity),
    });
    const { managerOptions, handle, driver } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running");
    const manager = new ConversationActorManager({
      ...managerOptions,
      onBlockingRequest: (owner, id, interaction) => blocking.observeUnbound(broker, owner, id, interaction),
    });
    const scopedBinding = {
      ...binding, tenantId: scope.tenantId, ownerPrincipalId: scope.principalId, applicationThreadId: threadId,
    };
    const acquired = await manager.acquire({
      scope, binding: scopedBinding, workspace, opaqueBindingDetail: "opaque", driver,
    }, { idleRelease: "retain" });
    const park = () => inventory.parkThread(scope, threadId, {
      mutationId: randomUUID(), expectedRevision: inventory.getInventory(scope, threadId).inventoryRevision, now: Date.now(),
    }).state;
    async function close() {
      await broker.close();
      acquired.release();
      await manager.close();
      database.close();
    }
    return { acquired, manager, broker, handle, scope, threadId, inventory, observeRequest, publish, park, close };
  }

  it("wakes for an unbound actor request, preserves a second Park on broker replay, and wakes for the next request", async () => {
    const { acquired, broker, handle, scope, threadId, inventory, observeRequest, publish, park, close } = await runningThreadWithInventory();
    try {
      const firstPark = park();
      handle.emit(0, opened);
      await acquired.actor.captureSnapshotState();
      expect(broker.listPending(scope, threadId)).toEqual([]);
      expect(inventory.getInventory(scope, threadId)).toMatchObject({
        inventoryState: "active", inventoryRevision: firstPark.inventoryRevision + 1,
      });
      expect(publish).toHaveBeenCalledOnce();

      const secondPark = park();
      const publisher = { opened: vi.fn(), resolved: vi.fn() };
      const brokerBinding = broker.bind(scope, threadId, acquired.actor, publisher);
      expect(broker.listPending(scope, threadId)).toHaveLength(1);
      brokerBinding.publishPending();
      expect(inventory.getInventory(scope, threadId)).toEqual(secondPark);
      expect(observeRequest).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenCalledOnce();

      handle.emit(0, { ...opened, interaction: { ...opened.interaction, backendInteractionId: "second-request" } }, 1);
      await acquired.actor.captureSnapshotState();
      expect(broker.listPending(scope, threadId)).toHaveLength(2);
      expect(inventory.getInventory(scope, threadId)).toMatchObject({
        inventoryState: "active", inventoryRevision: secondPark.inventoryRevision + 1,
      });
      expect(observeRequest).toHaveBeenCalledTimes(3);
      expect(publish).toHaveBeenCalledTimes(2);
    } finally {
      await close();
    }
  });
  it("wakes during broker release and guards Snooze until the unbound actor resolves the request", async () => {
    const { acquired, manager, broker, handle, scope, threadId, inventory, park, close } = await runningThreadWithInventory();
    const service = new InventoryService(inventory, { publishMany() {}, publishApplicationThread() {} },
      undefined, undefined, pendingBlockingRequests(broker, manager));
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
    const subscription = broker.bind(scope, threadId, {
      subscribe: listener => acquired.actor.subscribe(listener),
      respond: () => cleanup,
    }, { opened() {}, resolved() {} });
    try {
      handle.emit(0, opened);
      await acquired.actor.captureSnapshotState();
      expect(broker.listPending(scope, threadId)).toHaveLength(1);
      const parked = park();
      const releasing = subscription.release();
      handle.emit(0, { type: "interaction_resolved", backendInteractionId: opened.interaction.backendInteractionId }, 1);
      handle.emit(0, { ...opened, interaction: { ...opened.interaction, backendInteractionId: "during-release" } }, 2);
      await acquired.actor.captureSnapshotState();
      expect(inventory.getInventory(scope, threadId)).toMatchObject({
        inventoryState: "active", inventoryRevision: parked.inventoryRevision + 1,
      });
      finishCleanup();
      await releasing;
      expect(broker.hasPendingForThread(scope, threadId)).toBe(false);

      const snooze = {
        mutationId: randomUUID(), expectedRevision: parked.inventoryRevision + 1,
        change: { action: "snooze" as const, snoozedUntil: Date.now() + 60_000 },
      };
      await expect(service.transition(scope, threadId, snooze)).rejects.toMatchObject({ code: "invalid_transition" });
      handle.emit(0, { type: "interaction_resolved", backendInteractionId: "during-release" }, 3);
      await acquired.actor.captureSnapshotState();
      await expect(service.transition(scope, threadId, snooze)).resolves.toMatchObject({ inventoryState: "snoozed" });
    } finally {
      finishCleanup();
      await subscription.release();
      await close();
    }
  });

  it("discards pending interactions from an obsolete projection when the authoritative replacement does not replay them", async () => {
    const { manager, handle, driver } = fixture();
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    handle.emit(0, opened, 0);
    await acquired.actor.captureSnapshotState();
    handle.emit(0, { type: "resnapshot_required", reason: "buffer_overflow" }, 1);
    await vi.waitFor(() => expect(handle.establishCount).toBe(2));
    await acquired.actor.captureSnapshotState();
    const events: ConversationActorEvent[] = [];
    const unsubscribe = acquired.actor.subscribe(event => events.push(event));
    expect(events.some(event => event.type === "backend_event" && event.event.type === "interaction_opened")).toBe(false);
    unsubscribe(); acquired.release(); await manager.close();
  });
  it("resolves a broker request the provider withdrew on the rail a replacement retired", async () => {
    const { manager, handle, driver } = fixture();
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker();
    const brokerBinding = broker.bind(scope, binding.applicationThreadId, acquired.actor, publisher);
    handle.emit(0, opened, 0);
    await acquired.actor.captureSnapshotState();
    const [pending] = broker.listPending(scope, binding.applicationThreadId);
    expect(pending).toBeDefined();
    // Both events queue on the old rail before the mailbox drains. The
    // replacement captures after the withdrawal, so its replay omits it.
    handle.emit(0, { type: "resnapshot_required", reason: "buffer_overflow" }, 1);
    handle.emit(0, { type: "interaction_resolved", backendInteractionId: opened.interaction.backendInteractionId }, 2);
    await vi.waitFor(() => expect(handle.establishCount).toBe(2));
    await acquired.actor.captureSnapshotState();
    expect(broker.listPending(scope, binding.applicationThreadId)).toEqual([]);
    expect(publisher.resolved).toHaveBeenCalledWith(
      scope, binding.applicationThreadId, acquired.actor.timeline.generation, pending!.id,
    );
    expect(acquired.actor.peekInputState()?.blockingInteractionIds).toEqual([]);
    await brokerBinding.release(); acquired.release(); await manager.close(); await broker.close();
  });
});

describe("actor-owned input observation", () => {
  it("publishes established input authority before acquisition returns without reading the provider", async () => {
    const { actorManager, manager, handle, driver, environments } = fixture(undefined, undefined, 60_000);
    expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)).toBeUndefined();
    expect(driver.attach).not.toHaveBeenCalled();
    expect(environments.acquireLease).not.toHaveBeenCalled();
    const capabilities = await handle.backendCapabilities();
    handle.backendCapabilities.mockClear();
    let releaseCapabilities!: () => void;
    handle.backendCapabilities.mockImplementationOnce(() => new Promise(resolve => {
      releaseCapabilities = () => resolve(capabilities);
    }));
    let acquisitionFinished = false;
    const observations: boolean[] = [];
    const unsubscribe = actorManager.subscribeInputActivity((observedScope, threadId) => {
      const current = actorManager.observeInputRuntime(observedScope, threadId);
      if (current?.authoritative) observations.push(acquisitionFinished);
    });
    const acquisition = manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    try {
      await vi.waitFor(() => expect(handle.backendCapabilities).toHaveBeenCalledOnce());
      expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)).toBeUndefined();
      releaseCapabilities();
      const acquired = await acquisition;
      acquisitionFinished = true;
      const current = actorManager.observeInputRuntime(scope, binding.applicationThreadId);
      expect(current).toMatchObject({ authoritative: true, runState: "idle", settled: true, sourceTurnId: projectedTurnId });
      expect(observations).toContain(false);
      expect(actorManager.observeInputRuntime({ ...scope, principalId: "another-principal" }, binding.applicationThreadId)).toBeUndefined();
      acquired.release();
      expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)).toEqual(current);
      expect(handle.backendCapabilities).toHaveBeenCalledOnce();
      expect(handle.establishCount).toBe(1);
      expect(driver.attach).toHaveBeenCalledOnce();
    } finally {
      releaseCapabilities?.();
      unsubscribe();
      await manager.close();
    }
  });

  it("observes rapid activity and blocking-interaction transitions without a coordinator or browser", async () => {
    const { actorManager, manager, handle, driver } = fixture();
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const states: string[] = [];
    const blockers: string[][] = [];
    const unsubscribe = actorManager.subscribeInputActivity((observedScope, threadId) => {
      const current = actorManager.observeInputRuntime(observedScope, threadId);
      if (current) { states.push(current.runState); blockers.push([...current.blockingInteractionIds]); }
    });
    try {
      handle.emit(0, { type: "run_state_changed", state: "running" }, 0);
      handle.emit(0, { type: "run_state_changed", state: "idle" }, 1);
      handle.emit(0, { type: "interaction_opened", interaction: {
        backendInteractionId: "pending-input", kind: "confirmation", sourceLabel: { text: "Provider" },
        title: { text: "Proceed?" }, message: { text: "Confirm the operation." },
        openedAt: "2026-10-03T00:00:00.000Z", secret: false, destructive: false, cancellable: true,
      } }, 2);
      handle.emit(0, { type: "interaction_resolved", backendInteractionId: "pending-input" }, 3);
      await acquired.actor.captureSnapshotState();
      expect(states.indexOf("running")).toBeGreaterThanOrEqual(0);
      expect(states.lastIndexOf("idle")).toBeGreaterThan(states.indexOf("running"));
      expect(blockers).toContainEqual(["pending-input"]);
      expect(blockers.at(-1)).toEqual([]);
      expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)).toMatchObject({ authoritative: true, settled: true });
      expect(driver.attach).toHaveBeenCalledOnce();
    } finally { unsubscribe(); acquired.release(); await manager.close(); }
  });

  it("invalidates input authority at maintenance and close boundaries and never reuses an owner generation", async () => {
    const { actorManager, manager, handle, driver } = fixture(undefined, undefined, 60_000);
    const input = { scope, binding, workspace, opaqueBindingDetail: "opaque", driver };
    expect(actorManager.isInputRuntimeDormant(scope, binding.applicationThreadId)).toBe(true);
    const acquired = await manager.acquire(input);
    expect(actorManager.isInputRuntimeDormant(scope, binding.applicationThreadId)).toBe(false);
    const generation = actorManager.observeInputRuntime(scope, binding.applicationThreadId)!.generation;
    const observed: Array<boolean | undefined> = [];
    const unsubscribe = actorManager.subscribeInputActivity((observedScope, threadId) => {
      observed.push(actorManager.observeInputRuntime(observedScope, threadId)?.authoritative);
    });
    let releaseDetach!: () => void;
    const detach = new Promise<void>(resolve => { releaseDetach = resolve; });
    const retirement = manager.runWithRuntimeRetired({ scope, applicationThreadId: binding.applicationThreadId,
      disposition: { kind: "idle" }, detachCoordinatorRuntime: () => detach, operation: async () => undefined });
    try {
      expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)).toBeUndefined();
      expect(actorManager.isInputRuntimeDormant(scope, binding.applicationThreadId)).toBe(false);
      expect(observed).toEqual([undefined]);
      acquired.release();
      releaseDetach();
      await retirement;
      expect(handle.close).toHaveBeenCalledOnce();
      expect(actorManager.isInputRuntimeDormant(scope, binding.applicationThreadId)).toBe(true);
      const replacement = await manager.acquire(input);
      expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)?.generation).not.toBe(generation);
      const closing = replacement.actor.close();
      expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)).toBeUndefined();
      expect(actorManager.isInputRuntimeDormant(scope, binding.applicationThreadId)).toBe(false);
      expect(observed.at(-1)).toBeUndefined();
      await closing;
      replacement.release();
    } finally { releaseDetach(); unsubscribe(); acquired.release(); await manager.close(); }
  });

  it("reports retained facts as pending authority while a replacement snapshot is installed, and failure as loss", async () => {
    const { actorManager, manager, handle, driver } = fixture(undefined, undefined, 60_000);
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const observe = () => actorManager.observeInputRuntime(scope, binding.applicationThreadId);
    const before = observe()!;
    expect(before).toMatchObject({ authoritative: true, reestablishing: false, settled: true, runState: "idle", sourceTurnStatus: "completed" });
    const establish = handle.establishProjection.bind(handle);
    let release: (() => void) | undefined;
    vi.spyOn(handle, "establishProjection").mockImplementationOnce(async input => {
      await new Promise<void>(resolve => { release = resolve; });
      return establish(input);
    });
    const pending: boolean[] = [];
    const unsubscribe = actorManager.subscribeInputActivity((observedScope, threadId) => {
      pending.push(actorManager.observeInputRuntime(observedScope, threadId)?.reestablishing === true);
    });
    try {
      handle.emit(0, { type: "resnapshot_required", reason: "buffer_overflow" }, 0);
      await vi.waitFor(() => expect(release).toBeDefined());
      expect(pending).toContain(true);
      expect(observe()).toEqual({ ...before, authoritative: false, reestablishing: true });
      release!();
      await vi.waitFor(() => expect(observe()?.authoritative).toBe(true));
      const after = observe()!;
      expect(after).toMatchObject({ reestablishing: false, settled: true, ownerGeneration: before.ownerGeneration,
        runState: "idle", sourceTurnId: before.sourceTurnId, sourceTurnStatus: "completed" });
      expect(after.generation).not.toBe(before.generation);

      vi.spyOn(handle, "establishProjection").mockRejectedValue(new Error("history unavailable"));
      handle.emit(1, { type: "resnapshot_required", reason: "buffer_overflow" }, 0);
      await vi.waitFor(() => expect(acquired.actor.projectionRecoveryRequired).toBe(true));
      const lost = observe();
      expect(lost?.authoritative ?? false).toBe(false);
      expect(lost?.reestablishing ?? false).toBe(false);
      expect(lost?.settled ?? false).toBe(false);
    } finally { release?.(); unsubscribe(); acquired.release(); await manager.close(); }
  });

  it("invalidates an ended native control immediately while ignoring an obsolete control's abort", async () => {
    const { actorManager, manager, handle, driver } = fixture();
    handle.establishmentSnapshots[0] = snapshot("running");
    const firstLifetime = new AbortController();
    const nextLifetime = new AbortController();
    let publishControl: Parameters<ConversationBackendDriver["attach"]>[0]["onControlReady"];
    vi.mocked(driver.attach).mockImplementation(async input => {
      publishControl = input.onControlReady;
      publishControl?.({ generation: "first-owner", lifetime: firstLifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      return handle as unknown as ConversationHandle;
    });
    const acquired = await manager.acquire({ scope, binding, workspace, opaqueBindingDetail: "opaque", driver });
    const observed: Array<boolean | undefined> = [];
    const parkChanges: Array<string | undefined> = [];
    const parkTarget = () => actorManager.currentInventoryTurn(scope, binding.applicationThreadId);
    const unsubscribePark = acquired.actor.subscribe(event => {
      if (event.type === "backend_event" && event.event.type === "capabilities_changed") parkChanges.push(parkTarget());
    });
    const unsubscribe = actorManager.subscribeInputActivity((observedScope, threadId) => {
      observed.push(actorManager.observeInputRuntime(observedScope, threadId)?.authoritative);
    });
    try {
      publishControl?.({ generation: "replacement-control", lifetime: nextLifetime.signal,
        interrupt: handle.interrupt, reconcileInterrupt: handle.reconcileInterrupt });
      firstLifetime.abort();
      expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)?.authoritative).toBe(true);
      expect(parkTarget()).toBe(projectedTurnId);
      nextLifetime.abort();
      expect(actorManager.observeInputRuntime(scope, binding.applicationThreadId)).toBeUndefined();
      expect(observed.at(-1)).toBeUndefined();
      expect(parkTarget()).toBeUndefined();
      expect(parkChanges).toEqual([undefined]);
      expect(handle.establishCount).toBe(1);
    } finally { unsubscribePark(); unsubscribe(); acquired.release(); await manager.close(); }
  });
});

describe("provider-started reply authority", () => {
  const proof = { backendTurnId: "turn-1", backendItemIds: ["item-1"], launchBackendTurnIds: ["launch"] };
  const request = { scope, binding, workspace, opaqueBindingDetail: "opaque" };
  function preparedSnapshot(status: "running" | "idle") {
    const current = snapshot(status, "The first answer");
    current.itemsById["item-1"] = { ...current.itemsById["item-1"]!, semanticKind: "assistant_message",
      status: "completed", responsePhase: "final", markdown: { text: "The first answer" } };
    current.orderedBackendTurnIds.unshift("launch");
    current.turnsById.launch = { backendTurnId: "launch", status: "completed", completionCorrelations: ["launch-op"],
      orderedBackendItemIds: ["launch-input"], endedBy: "agent_settled" };
    current.itemsById["launch-input"] = { backendTurnId: "launch", backendItemId: "launch-input", sourceOrder: 0,
      status: "completed", semanticKind: "user_message", deliveryOperationId: "launch-op",
      content: [{ kind: "text", text: { text: "Start the task" } }] };
    return current;
  }
  async function owner(supported = true) {
    const { driver, handle, managerOptions } = fixture();
    if (supported) handle.supportsProviderStartedReplies = true;
    handle.establishmentSnapshots[0] = preparedSnapshot("running");
    const final = preparedSnapshot("idle");
    handle.establishmentSnapshots.push(final);
    const capture = vi.fn(() => ({ dispatchGeneration: 5, userInputRevision: 7,
      inputPolicy: { possibleRoutedOperations: [], cleanCreationHistory: true } }));
    const observe = vi.fn<NonNullable<ConstructorParameters<typeof ConversationActorManager>[0]["onProviderStartedReply"]>>();
    const manager = new ConversationActorManager({ ...managerOptions, captureProviderReplyContext: capture,
      onProviderStartedReply: observe });
    const acquired = await manager.acquire({ ...request, driver }, { idleRelease: "retain" });
    return { handle, capture, observe, final, actor: acquired.actor,
      async close() { acquired.release(); await manager.close(); } };
  }

  it("ignores a valid proof from an unsupported handle", async () => {
    const f = await owner(false);
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      f.handle.emit(0, { type: "turn_completed", turn: f.final.turnsById["turn-1"]!, providerStartedReply: proof });
      await f.actor.captureSnapshotState();
      expect(f.actor.timeline.turnsById[projectedTurnId]?.status).toBe("completed");
      expect(f.capture).not.toHaveBeenCalled();
      expect(f.observe).not.toHaveBeenCalled();
      const entry = log.mock.calls.map(([line]) => line).find(line => typeof line === "string" && line.startsWith("[provider-reply] "));
      expect(JSON.parse(entry.slice("[provider-reply] ".length))).toEqual({
        stage: "actor", reason: "unsupported", turnId: projectedTurnId, threadId: binding.applicationThreadId,
      });
    } finally { log.mockRestore(); vi.unstubAllEnvs(); await f.close(); }
  });

  it("maps a same-owner history correction to its exact application turn and final item", async () => {
    const f = await owner();
    try {
      f.handle.emit(0, { type: "resnapshot_required", reason: "history_changed", providerStartedReply: proof });
      await f.actor.captureSnapshotState();
      const turn = f.actor.timeline.turnsById[projectedTurnId]!;
      expect(f.observe).toHaveBeenCalledExactlyOnceWith(scope, binding.applicationThreadId, expect.objectContaining({
        applicationTurnId: projectedTurnId, applicationItemIds: turn.orderedItemIds,
        dispatchGeneration: 5, userInputRevision: 7, observedAt: expect.any(Number),
        expectedSource: { sourceDigest: expect.any(String), replyText: "The first answer" },
        launches: [expect.objectContaining({ resolved: true, settled: true, backendCorrelations: ["launch-op"],
          inputOperationIds: ["launch-op"], firstInputOperationId: "launch-op" })],
      }));
      await f.actor.replayAuthoritativeCompletions();
      expect(f.observe).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });

  it.each(["history without a proof", "sequence gap", "recovered completion", "wrong final item", "incomplete group"] as const)(
    "suppresses a %s", async reason => {
      const f = await owner();
      try {
        if (reason === "history without a proof") {
          f.handle.emit(0, { type: "resnapshot_required", reason: "history_changed" });
        } else if (reason === "sequence gap") {
          f.handle.emit(0, { type: "resnapshot_required", reason: "history_changed", providerStartedReply: proof }, 1);
        } else if (reason === "incomplete group") {
          const first = f.final.itemsById["item-1"]!;
          f.final.itemsById.second = { ...first, backendItemId: "second", sourceOrder: 1 };
          f.final.turnsById["turn-1"]!.orderedBackendItemIds.push("second");
          f.handle.emit(0, { type: "resnapshot_required", reason: "history_changed", providerStartedReply: proof });
        } else {
          f.handle.emit(0, { type: "turn_completed", turn: f.final.turnsById["turn-1"]!,
            ...(reason === "recovered completion" ? { completionProvenance: "recovered" } : {}),
            providerStartedReply: reason === "wrong final item" ? { ...proof, backendItemIds: ["launch-input"] } : proof });
        }
        await f.actor.captureSnapshotState();
        expect(f.observe).not.toHaveBeenCalled();
      } finally { await f.close(); }
    },
  );

  it("preserves two exact terminals witnessed before their shared projection correction rebuilds", async () => {
    const f = await owner();
    try {
      f.final.orderedBackendTurnIds.push("wake-2");
      f.final.turnsById["wake-2"] = { backendTurnId: "wake-2", status: "completed", endedBy: "agent_settled",
        orderedBackendItemIds: ["item-2"] };
      f.final.itemsById["item-2"] = { backendTurnId: "wake-2", backendItemId: "item-2", status: "completed",
        semanticKind: "assistant_message", sourceOrder: 0, responsePhase: "final", markdown: { text: "The second answer" } };
      f.handle.emit(0, { type: "resnapshot_required", reason: "history_changed", providerStartedReply: proof }, 0);
      f.handle.emit(0, { type: "resnapshot_required", reason: "history_changed", providerStartedReply: {
        ...proof, backendTurnId: "wake-2", backendItemIds: ["item-2"],
      } }, 1);
      await f.actor.captureSnapshotState();
      expect(f.handle.establishCount).toBe(2);
      expect(f.observe.mock.calls.map(([, , value]) => value.expectedSource.replyText))
        .toEqual(["The first answer", "The second answer"]);
    } finally { await f.close(); }
  });

  it("drops an unfinished correction when a new native gap arrives while rebuilding", async () => {
    const f = await owner();
    try {
      const establish = f.handle.establishProjection.bind(f.handle);
      vi.spyOn(f.handle, "establishProjection").mockImplementationOnce(async input => {
        f.handle.emit(0, { type: "resnapshot_required", reason: "buffer_overflow" });
        return await establish(input);
      });
      f.handle.emit(0, { type: "resnapshot_required", reason: "history_changed", providerStartedReply: proof });
      await f.actor.captureSnapshotState();
      expect(f.handle.establishCount).toBeGreaterThan(1);
      expect(f.observe).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it("retains a verified source during the next wake's same-owner projection replacement", async () => {
    const f = await owner();
    let resume!: () => void;
    const suspended = new Promise<void>(resolve => { resume = resolve; });
    try {
      f.handle.emit(0, { type: "turn_completed", turn: f.final.turnsById["turn-1"]!, providerStartedReply: proof });
      await f.actor.captureSnapshotState();
      const observation = f.observe.mock.calls[0]![2];
      expect(await f.actor.readSummarySource(observation.applicationTurnId)).toMatchObject(observation.expectedSource);

      f.final.orderedBackendTurnIds.push("next");
      f.final.turnsById.next = { backendTurnId: "next", status: "in_progress", orderedBackendItemIds: [] };
      f.final.runState = "running";
      f.final.activeBackendTurnId = "next";
      let installed!: () => void;
      const installing = new Promise<void>(resolve => { installed = resolve; });
      // At the usage read the new projector is installed, but its cached
      // snapshot has not been published yet.
      f.handle.usage.mockImplementationOnce(async () => { installed(); await suspended; return {}; });
      f.handle.emit(0, { type: "resnapshot_required", reason: "history_changed" }, 1);
      await installing;
      expect(f.actor.providerReplySourceCurrent(observation, "observation")).toBe(false);
      expect(f.actor.providerReplySourceCurrent(observation, "admission")).toBe(true);
      resume();
      await f.actor.captureSnapshotState();
      expect(f.actor.providerReplySourceCurrent(observation, "admission")).toBe(true);
    } finally { resume(); await f.close(); }
  });

  it.each(["paged", "withdrawn", "missing inside the page", "changed answer", "sequence gap", "buffer overflow"] as const)(
    "checks an already reread source against %s evidence at admission", async reason => {
      const f = await owner();
      try {
        f.handle.emit(0, { type: "turn_completed", turn: f.final.turnsById["turn-1"]!, providerStartedReply: proof });
        await f.actor.captureSnapshotState();
        const observation = f.observe.mock.calls[0]![2];
        expect(await f.actor.readSummarySource(observation.applicationTurnId)).toMatchObject(observation.expectedSource);
        if (reason === "paged" || reason === "withdrawn" || reason === "missing inside the page") {
          delete f.final.turnsById["turn-1"];
          delete f.final.itemsById["item-1"];
          f.final.orderedBackendTurnIds = [];
          if (reason === "missing inside the page") f.final.orderedBackendTurnIds.push("launch");
          else {
            delete f.final.turnsById.launch;
            delete f.final.itemsById["launch-input"];
          }
          f.final.turnsById.next = { backendTurnId: "next", status: "completed", orderedBackendItemIds: [] };
          f.final.orderedBackendTurnIds.push("next");
          if (reason !== "withdrawn") f.handle.establishmentHistories[1] = { operational: true, previousCursor: "older" };
        } else if (reason === "changed answer") {
          const item = f.final.itemsById["item-1"]!;
          if (item.semanticKind !== "assistant_message") throw new Error("expected assistant reply");
          f.final.itemsById["item-1"] = { ...item, markdown: { text: "Changed answer" } };
        }
        f.handle.emit(0, { type: "resnapshot_required", reason: reason === "sequence gap" ? "sequence_gap" :
          reason === "buffer overflow" ? "buffer_overflow" : "history_changed" }, 1);
        await f.actor.captureSnapshotState();
        expect(f.actor.providerReplySourceCurrent(observation, "observation")).toBe(false);
        expect(f.actor.providerReplySourceCurrent(observation, "admission")).toBe(reason === "paged");
      } finally { await f.close(); }
    },
  );

  it("publishes consecutive live proofs once with the context at each terminal", async () => {
    const f = await owner();
    try {
      let sequence = 0;
      const emit = (event: BackendConversationEvent) => f.handle.emit(0, event, sequence++);
      const terminal = { type: "turn_completed", turn: f.final.turnsById["turn-1"]!, providerStartedReply: proof } as const;
      emit(terminal);
      emit(terminal);
      f.capture.mockReturnValue({ dispatchGeneration: 9, userInputRevision: 8,
        inputPolicy: { possibleRoutedOperations: [], cleanCreationHistory: true } });
      const turn = { backendTurnId: "wake-2", status: "in_progress", orderedBackendItemIds: [] } as const;
      emit({ type: "turn_started", turn: { ...turn, orderedBackendItemIds: [] } });
      emit({ type: "item_completed", item: { backendItemId: "item-2", backendTurnId: turn.backendTurnId, sourceOrder: 0,
        status: "completed", semanticKind: "assistant_message", responsePhase: "final", markdown: { text: "The second answer" } } });
      emit({ type: "turn_completed", turn: { ...turn, status: "completed", endedBy: "agent_settled", orderedBackendItemIds: ["item-2"] },
        providerStartedReply: { ...proof, backendTurnId: turn.backendTurnId, backendItemIds: ["item-2"] } });
      await f.actor.captureSnapshotState();
      expect(f.observe.mock.calls.map(([, , observation]) =>
        [observation.expectedSource.replyText, observation.dispatchGeneration, observation.userInputRevision]
      )).toEqual([["The first answer", 5, 7], ["The second answer", 9, 8]]);
      const first = f.observe.mock.calls[0]![2];
      expect(f.actor.providerReplySourceCurrent(first)).toBe(true);
      expect(f.actor.providerReplySourceCurrent({ ...first, applicationTurnId: "different-turn" })).toBe(false);
    } finally { await f.close(); }
  });
});

describe("synchronous observer isolation across recovery and replacement", () => {
  it("hides limit-rejected items during recovery and preserves accepted deltas while replacement pauses at usage", async () => {
    const current = fixture();
    const padding = "x".repeat(15_000_000);
    const initial: BackendConversationSnapshot = {
      orderedBackendTurnIds: ["turn-1"],
      turnsById: {
        "turn-1": {
          backendTurnId: "turn-1",
          status: "in_progress",
          orderedBackendItemIds: ["pad-1"],
        },
      },
      itemsById: {
        "pad-1": {
          backendItemId: "pad-1",
          backendTurnId: "turn-1",
          semanticKind: "assistant_message",
          status: "completed",
          sourceOrder: 0,
          markdown: { text: padding },
        },
      },
      runState: "running",
      activeBackendTurnId: "turn-1",
    };
    current.handle.establishmentSnapshots[0] = initial;
    current.handle.establishmentSnapshots[1] = snapshot("idle", "recovered");
    const acquired = await current.manager.acquire({
      scope,
      binding,
      workspace,
      opaqueBindingDetail: "opaque",
      driver: current.driver,
    });
    let releaseEstablish: (() => void) | undefined;
    let releaseUsage: (() => void) | undefined;
    try {
      // Grow projected snapshot to ~30 MiB (under the 32 MiB normalized limit),
      // then add an accepted user message delta without calling captureSnapshotState()
      // so #snapshotTimelineDirty remains true until recovery/replacement.
      current.handle.emit(
        0,
        {
          type: "item_started",
          item: {
            backendItemId: "pad-2",
            backendTurnId: "turn-1",
            semanticKind: "assistant_message",
            status: "completed",
            sourceOrder: 1,
            markdown: { text: padding },
          },
        },
        0,
      );
      current.handle.emit(
        0,
        {
          type: "item_started",
          item: {
            backendItemId: "accepted-user",
            backendTurnId: "turn-1",
            semanticKind: "user_message",
            status: "completed",
            sourceOrder: 2,
            deliveryOperationId: "op-accepted",
            content: [{ kind: "text", text: { text: "accepted input" } }],
          },
        },
        1,
      );
      await vi.waitFor(() => {
        expect(acquired.actor.peekInputRuntime()?.inputOperationIds).toEqual([
          "op-accepted",
        ]);
      });

      // Set separate gates on establishProjection() and usage() for recovery.
      let enteredEstablish!: () => void;
      const establishEntered = new Promise<void>((resolve) => {
        enteredEstablish = resolve;
      });
      const establishGate = new Promise<void>((resolve) => {
        releaseEstablish = resolve;
      });
      let enteredUsage!: () => void;
      const usageEntered = new Promise<void>((resolve) => {
        enteredUsage = resolve;
      });
      const usageGate = new Promise<void>((resolve) => {
        releaseUsage = resolve;
      });
      const originalEstablish = current.handle.establishProjection.bind(
        current.handle,
      );
      vi.spyOn(current.handle, "establishProjection").mockImplementationOnce(
        async (input) => {
          enteredEstablish();
          await establishGate;
          return await originalEstablish(input);
        },
      );
      current.handle.usage.mockImplementationOnce(async () => {
        enteredUsage();
        await usageGate;
        return {};
      });

      // Emit a user message under the per-item limit but over the aggregate
      // snapshot byte ceiling so #applyItem rejects it and triggers recovery.
      const overflowSize =
        MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES - 29_000_000;
      current.handle.emit(
        0,
        {
          type: "item_started",
          item: {
            backendItemId: "rejected-user",
            backendTurnId: "turn-1",
            semanticKind: "user_message",
            status: "completed",
            sourceOrder: 3,
            deliveryOperationId: "op-rejected",
            content: [
              { kind: "text", text: { text: "y".repeat(overflowSize) } },
            ],
          },
        },
        2,
      );

      // Gate 1: paused in establishProjection() during recovery.
      // Synchronous observers must never see the rejected item.
      await establishEntered;
      const runtimeAtEstablish = acquired.actor.peekInputRuntime();
      expect(runtimeAtEstablish?.inputOperationIds).toEqual(["op-accepted"]);
      expect(runtimeAtEstablish?.firstInput?.operationId).toBe("op-accepted");
      const inputAtEstablish = acquired.actor.peekInputState();
      const opIdsAtEstablish = Object.values(
        inputAtEstablish?.state.timeline.itemsById ?? {},
      )
        .filter((item) => item.kind === "user_message")
        .map((item) => item.deliveryOperationId);
      expect(opIdsAtEstablish).toEqual(["op-accepted"]);

      // Gate 2: projector.replace() has run with the new generation, paused in usage().
      // Synchronous observers must still see the materialized prior cut with op-accepted,
      // never a regressed pre-delta snapshot or half-installed replacement generation.
      releaseEstablish!();
      await usageEntered;
      const runtimeAtUsage = acquired.actor.peekInputRuntime();
      expect(runtimeAtUsage?.runState).toBe("running");
      expect(runtimeAtUsage?.inputOperationIds).toEqual(["op-accepted"]);
      expect(runtimeAtUsage?.firstInput?.operationId).toBe("op-accepted");
      const inputAtUsage = acquired.actor.peekInputState();
      expect(inputAtUsage?.state.timeline.runState).toBe("running");
      const opIdsAtUsage = Object.values(
        inputAtUsage?.state.timeline.itemsById ?? {},
      )
        .filter((item) => item.kind === "user_message")
        .map((item) => item.deliveryOperationId);
      expect(opIdsAtUsage).toEqual(["op-accepted"]);

      // Finish recovery and confirm the replacement snapshot is installed cleanly.
      releaseUsage!();
      const finalState = await acquired.actor.captureSnapshotState();
      expect(finalState.timeline.runState).toBe("idle");
      expect(
        Object.values(finalState.timeline.itemsById).some(
          (item) =>
            item.kind === "assistant_message" &&
            item.markdown.text === "recovered",
        ),
      ).toBe(true);
    } finally {
      releaseEstablish?.();
      releaseUsage?.();
      acquired.release();
      await current.manager.close();
    }
  });
});
