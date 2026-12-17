import { describe, expect, it, vi } from "vitest";
import { normalizedThreadSnapshot } from "../support/normalized-thread-snapshot.js";
import type { ConversationEventBridge } from "../../src/server/events/conversation-event-bridge.js";
import {
  ScopedThreadEventHubRegistry,
  ThreadProviderOutputUndeliveredError,
  ThreadProviderReleaseFailedError,
  ThreadRuntimeNotIdleError,
  ThreadRuntimeRetirementUnprovenError,
  ThreadRuntimeCoordinator,
  type ThreadRuntimeObservation,
} from "../../src/server/events/thread-runtime-coordinator.js";
import type { ConversationActor } from "../../src/server/conversations/conversation-actor.js";
import { SerializedMailbox } from "../../src/server/conversations/serialized-mailbox.js";
import { runWithArchivedThreadRuntimesRetired } from "../../src/server/domain/thread-runtime-archive-retirement.js";
import {
  ConversationActorRetirementBusyError,
  ConversationActorRetirementUnprovenError,
  type AcquireConversationActorInput,
  type ConversationActorManager,
} from "../../src/server/conversations/conversation-actor-manager.js";
import type { NormalizedThreadSnapshot, ThreadEventEnvelope } from "../../src/shared/protocol/conversation.js";
import { BackendError } from "../../src/server/backends/contracts.js";
import { PiConversationBackendDriver } from "../../src/server/backends/pi/pi-conversation-driver.js";
import { GrokConversationBackendDriver } from "../../src/server/backends/grok/grok-conversation-driver.js";
import { DomainError } from "../../src/server/domain/errors.js";
import { AgentBackendRegistry } from "../../src/server/backends/registry.js";
import type { AgentConnectionProfile, PrepareConversationArchiveInput } from "../../src/server/backends/contracts.js";

const scope = { tenantId: "tenant", principalId: "principal" };

const passThroughActorRetirement: ConversationActorManager["runWithRuntimeRetired"] =
  async (input) => {
    await input.detachCoordinatorRuntime();
    return input.operation();
  };

function runtimeTarget(
  threadId: string,
  executionEnvironmentId = "environment-1",
): AcquireConversationActorInput {
  return {
    scope,
    binding: {
      tenantId: scope.tenantId,
      ownerPrincipalId: scope.principalId,
      applicationThreadId: threadId,
      backendConversationId: `backend-${threadId}`,
      backendInstanceId: "backend-1",
      connectionProfileId: "connection-1",
      executionEnvironmentId,
      createdAt: "2026-08-16T00:00:00.000Z",
    },
    workspace: {
      canonicalPath: "/workspace",
      summary: {
        id: "workspace-1",
        environmentId: executionEnvironmentId,
        displayName: "Workspace",
        displayPath: "/workspace",
        availability: "available",
        trustState: "trusted",
        revision: 0,
      },
    },
    execution: {
      scope,
      environmentId: executionEnvironmentId,
      workspaceId: "workspace-1",
    },
    driver: {},
    opaqueBindingDetail: "opaque",
  } as unknown as AcquireConversationActorInput;
}

function resettableActor(input: {
  generation: string;
  runState?: "idle" | "running" | "failed" | "disconnected";
  activeTurnId?: string;
  closeFailure?: Error;
  canEvict?: boolean;
  canRetireForArchive?: boolean;
  canAutomaticallyEvict?: boolean;
  automaticEviction?: "requires_quiescence" | "client_detach";
}) {
  let closed = false;
  let generation = input.generation;
  const close = vi.fn(async () => {
    closed = true;
    if (input.closeFailure) throw input.closeFailure;
  });
  const closeIfIdle = vi.fn(async () => {
    if (!(input.canEvict ?? false)) return false;
    await close();
    return true;
  });
  const actor = {
    get timeline() {
      return {
        generation,
        runState: input.runState ?? "idle",
        ...(input.activeTurnId ? { activeTurnId: input.activeTurnId } : {}),
      };
    },
    get closed() {
      return closed;
    },
    get replacementSafe() {
      return closed && !input.closeFailure;
    },
    canEvict: input.canEvict ?? false,
    get canRetireForArchive(): boolean { return input.canRetireForArchive ?? input.canEvict ?? false; },
    get canAutomaticallyEvict(): boolean { return input.canAutomaticallyEvict ?? input.canEvict ?? false; },
    automaticEviction: input.automaticEviction ?? "requires_quiescence",
    close,
    closeIfIdle,
    closeIfSafeForArchive: vi.fn(async () => {
      if (!(input.canRetireForArchive ?? input.canEvict ?? false)) return false;
      await close(); return true;
    }),
    ensureProjectionCurrent: vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => undefined),
    onClosed: vi.fn(() => () => undefined),
    setGeneration(next: string) {
      generation = next;
    },
  } as unknown as ConversationActor & { setGeneration(next: string): void };
  return { actor, close, closeIfIdle };
}

function resetCoordinator(
  actors: readonly ConversationActor[],
  retentionMilliseconds = 60_000,
  resolveTarget: (
    threadId: string,
  ) => AcquireConversationActorInput = runtimeTarget,
  hubs = new ScopedThreadEventHubRegistry(),
  bridgeReady = Promise.resolve(),
  onThreadChanged?: (eventScope: typeof scope, threadId: string) => Promise<void>,
  isAutomaticModelRetryPending?: (eventScope: typeof scope, threadId: string) => boolean,
  hasDurableArchiveWork?: (eventScope: typeof scope, threadId: string, releaseEvidence?: object) => boolean,
) {
  const actorRelease = actors.map(() => vi.fn());
  let actorIndex = 0;
  const actorsByThreadId = new Map<string, ConversationActor>();
  const replacementPublications: ReturnType<typeof vi.fn>[] = [];
  const interactionRelease = vi.fn(async () => undefined);
  const interactionDetach = vi.fn();
  const coordinator = new ThreadRuntimeCoordinator({
    actors: {
      acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
      acquire: vi.fn(async (input: AcquireConversationActorInput) => {
        const index = actorIndex++;
        const actor = actors[index]!;
        actorsByThreadId.set(input.binding.applicationThreadId, actor);
        return { actor, release: actorRelease[index]! };
      }),
      runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
      runWithRuntimeRetired: vi.fn(async (input) => {
        await input.detachCoordinatorRuntime();
        const actor = actorsByThreadId.get(input.applicationThreadId);
        if (actor) {
          if (!(input.disposition.kind === "archive" ? actor.canRetireForArchive : actor.canEvict)) throw new ConversationActorRetirementBusyError();
          try {
            const closed = await (input.disposition.kind === "archive" ? actor.closeIfSafeForArchive() : actor.closeIfIdle());
            if (!closed) throw new ConversationActorRetirementBusyError();
            if (!actor.replacementSafe) {
              throw new ConversationActorRetirementUnprovenError(
                new Error("conversation_actor_close_unproven"),
              );
            }
          } catch (error) {
            if (
              error instanceof ConversationActorRetirementBusyError ||
              error instanceof ConversationActorRetirementUnprovenError
            ) {
              throw error;
            }
            throw new ConversationActorRetirementUnprovenError(error);
          }
        }
        return input.operation();
      }),
    },
    targets: {
      resolve: vi.fn(async (_scope, threadId) => resolveTarget(threadId)),
    },
    bridge: {
      bind: () => {
        const publishAuthoritativeReplacement = vi.fn(async () => ({
          eventId: "hub.1",
        }));
        replacementPublications.push(publishAuthoritativeReplacement);
        return {
          ready: bridgeReady,
          publishAuthoritativeReplacement,
          release: vi.fn(async () => undefined),
        };
      },
    } as unknown as ConversationEventBridge,
    interactions: {
      bind: () => ({
        publishPending: vi.fn(),
        release: interactionRelease,
        detach: interactionDetach,
      }),
    } as never,
    hubs,
    retentionMilliseconds,
    onThreadChanged,
    isAutomaticModelRetryPending,
    hasDurableArchiveWork,
  });
  return { coordinator, actorRelease, replacementPublications, interactionRelease, interactionDetach };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

type ApplicationOverlay = Awaited<ReturnType<Parameters<
  ThreadRuntimeCoordinator["publishApplicationIncrementalsIfLoaded"]
>[2]>>;

function overlayRevision(revision: number): ApplicationOverlay {
  return { thread: { threadRevision: revision } } as ApplicationOverlay;
}

function pendingOverlayFixture() {
  const applicationPublications = new SerializedMailbox();
  const threadId = "thread-pending-overlay";
  const bound = deferred<void>();
  const bridgeReady = deferred<void>();
  const actorRelease = vi.fn();
  const hubRelease = vi.fn();
  const bridgeRelease = vi.fn(async () => undefined);
  const bridgeDetach = vi.fn();
  const interactionRelease = vi.fn(async () => undefined);
  const interactionDetach = vi.fn();
  const ensureProjectionCurrent = vi.fn(async () => undefined);
  const actorState = { marker: "actor", timeline: { generation: "generation-1", runState: "idle" } };
  const actor = {
    timeline: actorState.timeline,
    canEvict: true,
    get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
    automaticEviction: "requires_quiescence",
    closed: false,
    ensureProjectionCurrent,
    peekSnapshotState: vi.fn(() => actorState),
  } as unknown as ConversationActor;
  const hub = {
    projectionGeneration: "generation-1",
    snapshot: overlayRevision(1) as NormalizedThreadSnapshot,
    subscriberCount: 0,
    subscribeInternal: vi.fn(() => ({ close: vi.fn() })),
    onSubscriberCountChanged: vi.fn(() => vi.fn()),
    publish: vi.fn(),
    serializeApplicationPublication: <T>(operation: () => T | Promise<T>) =>
      applicationPublications.enqueue(operation),
  };
  const coordinator = new ThreadRuntimeCoordinator({
    actors: {
      acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
      acquire: vi.fn(async () => ({ actor, release: actorRelease })),
      runWithRuntimesStopped: async () => {
        throw new Error("unexpected_explicit_runtime_stop");
      },
      runWithRuntimeRetired: passThroughActorRetirement,
    },
    targets: {
      resolve: vi.fn(async (_scope, id) => runtimeTarget(id)),
    },
    bridge: {
      bind: () => {
        bound.resolve();
        return {
          ready: bridgeReady.promise,
          publishAuthoritativeReplacement: vi.fn(),
          release: bridgeRelease,
          detach: bridgeDetach,
        };
      },
    } as unknown as ConversationEventBridge,
    interactions: {
      bind: () => ({
        publishPending: vi.fn(),
        release: interactionRelease,
        detach: interactionDetach,
      }),
    } as never,
    hubs: {
      acquire: () => ({ hub, release: hubRelease }),
    } as never,
    retentionMilliseconds: 60_000,
  });
  const acquisition = coordinator.acquire(scope, threadId);
  void acquisition.catch(() => undefined);
  const createEvents = vi.fn((
    generation: string,
    _current: NormalizedThreadSnapshot,
    state: ApplicationOverlay,
  ) => [{ type: "application_state_changed" as const, generation, state }]);
  return {
    coordinator, threadId, acquisition, bound, bridgeReady, actorState, actor, hub,
    createEvents, ensureProjectionCurrent, actorRelease, hubRelease,
    bridgeRelease, bridgeDetach, interactionRelease, interactionDetach,
    publish: (capture: () => Promise<ApplicationOverlay>, events = createEvents) =>
      coordinator.publishApplicationIncrementalsIfLoaded(
        scope, threadId, capture, events,
      ),
  };
}

describe("ThreadRuntimeCoordinator", () => {
  it("overlays only failed sidebar state while an automatic retry is pending", async () => {
    let pending = true;
    const retryPending = vi.fn(() => pending);
    const current = resettableActor({ generation: "retry-generation", runState: "failed" });
    const { coordinator } = resetCoordinator([current.actor], 60_000, runtimeTarget, new ScopedThreadEventHubRegistry(), Promise.resolve(), undefined, retryPending);
    const acquired = await coordinator.acquire(scope, "retry-thread");
    try {
      expect(await coordinator.captureLoadedState(scope, "retry-thread")).toEqual({ runState: "failed" });
      expect(retryPending).not.toHaveBeenCalled();
      expect(await coordinator.captureLoadedState(scope, "retry-thread", { presentation: true })).toEqual({ runState: "starting" });
      expect(current.actor.timeline.runState).toBe("failed");
      expect(retryPending).toHaveBeenCalledWith(scope, "retry-thread");
      pending = false;
      expect(await coordinator.captureLoadedState(scope, "retry-thread")).toEqual({ runState: "failed" });
      expect(await coordinator.captureLoadedState(scope, "retry-thread", { presentation: true })).toEqual({ runState: "failed" });
      expect(await coordinator.captureLoadedState({ ...scope, principalId: "wrong-principal" }, "retry-thread")).toBeUndefined();
    } finally { acquired.release(); await coordinator.close(); }
  });

  it("keeps a passive reader's historical run state out of the live inventory", async () => {
    const history = resettableActor({ generation: "history", runState: "running", canEvict: true });
    Object.defineProperty(history.actor, "readOnly", { value: true });
    const target = (id: string) => ({ ...runtimeTarget(id), access: "history" as const });
    const { coordinator } = resetCoordinator([history.actor], 60_000, target);
    const acquired = await coordinator.acquire(scope, "history-thread");
    try {
      expect(await coordinator.captureLoadedState(scope, "history-thread")).toEqual({ runState: "running" });
      expect(await coordinator.captureLoadedState(scope, "history-thread", { presentation: true })).toBeUndefined();
    } finally { acquired.release(); await coordinator.close(); }
  });

  it("retires a history runtime that finishes establishment concurrently with restore", async () => {
    const threadId = "restore-during-establishment";
    const history = resettableActor({ generation: "history", canEvict: true });
    Object.defineProperty(history.actor, "readOnly", { value: true });
    const execution = resettableActor({ generation: "execution", canEvict: true });
    const actorRelease = [vi.fn(), vi.fn()];
    const bridgeRelease = [vi.fn(async () => undefined), vi.fn(async () => undefined)];
    const interactionRelease = [vi.fn(async () => { ownerBound = false; }), vi.fn(async () => { ownerBound = false; })];
    let access: "history" | "execution" = "history";
    let actorIndex = 0;
    let bridgeIndex = 0;
    let interactionIndex = 0;
    let ownerBound = false;
    let restoring: ReturnType<ThreadRuntimeCoordinator["acquire"]> | undefined;
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquire: async () => {
          const index = actorIndex++;
          return { actor: index === 0 ? history.actor : execution.actor, release: actorRelease[index]! };
        },
      } as never,
      targets: { resolve: async () => ({ ...runtimeTarget(threadId), access }) },
      bridge: {
        bind: () => ({ ready: Promise.resolve(), release: bridgeRelease[bridgeIndex++]! }),
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => {
          if (ownerBound) throw new Error("interaction_broker_owner_already_bound");
          ownerBound = true;
          const index = interactionIndex++;
          return {
            publishPending: () => {
              if (index !== 0) return;
              // Runs after bridge.ready but before created.runtime is set.
              // Restore's resolved target is resumed in that microtask gap.
              access = "execution";
              restoring = coordinator.acquire(scope, threadId);
            },
            release: interactionRelease[index]!,
          };
        },
      } as never,
      hubs: new ScopedThreadEventHubRegistry(), retentionMilliseconds: 60_000,
    });
    try {
      const original = await coordinator.acquire(scope, threadId);
      expect(restoring).toBeDefined();
      const restored = await restoring!;
      expect(restored.actor).toBe(execution.actor);
      expect(history.close).toHaveBeenCalledOnce();
      expect(actorRelease[0]).toHaveBeenCalledOnce();
      expect(bridgeRelease[0]).toHaveBeenCalledOnce();
      expect(interactionRelease[0]).toHaveBeenCalledOnce();
      original.release();
      restored.release();
      const reopened = await coordinator.acquire(scope, threadId);
      expect(reopened.actor).toBe(execution.actor);
      reopened.release();
    } finally { await coordinator.close(); }
  });

  it("publishes usage hints only for an admitted loaded actor and matching projection generation", async () => {
    const fixture=pendingOverlayFixture();
    expect(fixture.coordinator.publishUsageRevisionIfLoaded(scope,"dormant-thread","1")).toBe(false);
    await fixture.bound.promise;fixture.bridgeReady.resolve();const lease=await fixture.acquisition;
    expect(fixture.coordinator.publishUsageRevisionIfLoaded({...scope,principalId:"other"},fixture.threadId,"1")).toBe(false);
    expect(fixture.coordinator.publishUsageRevisionIfLoaded(scope,fixture.threadId,"1")).toBe(true);
    expect(fixture.hub.publish).toHaveBeenLastCalledWith({type:"usage_revision_changed",generation:"generation-1",revision:"1"});
    const actor=fixture.actor as unknown as {timeline:{generation:string};closed:boolean};
    actor.timeline.generation="generation-2";fixture.hub.publish.mockClear();
    expect(fixture.coordinator.publishUsageRevisionIfLoaded(scope,fixture.threadId,"2")).toBe(false);
    expect(fixture.hub.publish).not.toHaveBeenCalled();
    fixture.hub.projectionGeneration="generation-2";
    expect(fixture.coordinator.publishUsageRevisionIfLoaded(scope,fixture.threadId,"2")).toBe(true);
    actor.closed=true;
    expect(fixture.coordinator.publishUsageRevisionIfLoaded(scope,fixture.threadId,"3")).toBe(false);
    actor.closed=false;lease.release();await fixture.coordinator.close();
  });

  it("accepts zero retention and rejects values beyond the timer ceiling", () => {
    const input = {
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        acquire: vi.fn(),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
      },
      targets: { resolve: vi.fn() } as never,
      bridge: {} as never,
      interactions: {} as never,
      hubs: new ScopedThreadEventHubRegistry(),
    };
    expect(
      () =>
        new ThreadRuntimeCoordinator({
          ...input,
          retentionMilliseconds: 0,
        }),
    ).not.toThrow();
    expect(
      () =>
        new ThreadRuntimeCoordinator({
          ...input,
          retentionMilliseconds: 2_147_483_647,
        }),
    ).not.toThrow();
    expect(
      () =>
        new ThreadRuntimeCoordinator({
          ...input,
          retentionMilliseconds: 2_147_483_648,
        }),
    ).toThrow("conversation_retention_milliseconds_invalid");
  });

  it("preserves the original idle deadline across passive loaded-state reads", async () => {
    vi.useFakeTimers();
    try {
      const current = resettableActor({
        generation: "generation-1",
        canEvict: true,
        get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
        automaticEviction: "requires_quiescence",
      });
      const { coordinator, actorRelease } = resetCoordinator(
        [current.actor],
        10,
      );
      const runtime = await coordinator.acquire(scope, "thread-1");
      runtime.release();
      await vi.advanceTimersByTimeAsync(9);

      await expect(
        coordinator.captureLoadedState(scope, "thread-1"),
      ).resolves.toEqual({ runState: "idle" });
      await vi.advanceTimersByTimeAsync(1);

      expect(actorRelease[0]).toHaveBeenCalledOnce();
      await coordinator.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("detaches an idle resident-client view without native interaction cancellation", async () => {
    vi.useFakeTimers();
    const current = resettableActor({ generation: "resident", canEvict: false,
      canAutomaticallyEvict: true, automaticEviction: "client_detach" });
    const fixture = resetCoordinator([current.actor], 10);
    try {
      const runtime = await fixture.coordinator.acquire(scope, "thread-resident");
      runtime.release();
      await vi.advanceTimersByTimeAsync(10);
      expect(fixture.actorRelease[0]).toHaveBeenCalledOnce();
      expect(fixture.interactionDetach).toHaveBeenCalledOnce();
      expect(fixture.interactionRelease).not.toHaveBeenCalled();
      expect(current.close).not.toHaveBeenCalled();
    } finally { await fixture.coordinator.close(); vi.useRealTimers(); }
  });

  it("retains pending approvals across summary recovery until a ready snapshot clears them", async () => {
    vi.useFakeTimers();
    const current = resettableActor({ generation: "resident", canAutomaticallyEvict: true, automaticEviction: "client_detach" });
    const fixture = resetCoordinator([current.actor], 10);
    try {
      const runtime = await fixture.coordinator.acquire(scope, "thread-1");
      const snapshot = normalizedThreadSnapshot();
      const approval = { id: "pending", threadId: "thread-1", kind: "confirmation" as const, sourceLabel: { text: "Provider" },
        title: { text: "Approval" }, message: { text: "Continue?" }, openedAt: "2026-07-30T15:00:00.000Z",
        secret: false, destructive: false, cancellable: true };
      runtime.hub.publish({ type: "snapshot", generation: "resident", snapshot: { ...snapshot, interactions: [approval] } });
      expect(() => runtime.hub.publishSummaryChange({ turnId: "turn", revision: 0, available: false, origin: null })).toThrow();
      expect(runtime.hub.currentCheckpoint()).toBeUndefined();
      runtime.release();
      await vi.advanceTimersByTimeAsync(10);
      expect(fixture.actorRelease[0]).not.toHaveBeenCalled();
      expect(fixture.interactionDetach).not.toHaveBeenCalled();
      const recovered = await fixture.coordinator.acquire(scope, "thread-1");
      recovered.hub.publish({ type: "snapshot", generation: "resident", snapshot });
      recovered.release();
      await vi.advanceTimersByTimeAsync(10);
      expect(fixture.interactionDetach).toHaveBeenCalledOnce();
    } finally { await fixture.coordinator.close(); vi.useRealTimers(); }
  });

  it("evicts inactive thread hubs and never evicts a subscribed hub", () => {
    const registry = new ScopedThreadEventHubRegistry(2);
    const first = registry.thread(scope, "thread-1");
    const subscription = first.subscribe(() => undefined);
    registry.thread(scope, "thread-2");
    registry.thread(scope, "thread-3");

    expect(registry.size).toBe(2);
    expect(registry.thread(scope, "thread-1")).toBe(first);

    subscription.close();
    registry.release(first);
    expect(registry.size).toBe(1);
  });

  it.each([
    { phase: "establishing", cause: "quiet release" },
    { phase: "establishing", cause: "registry pressure" },
    { phase: "established", cause: "quiet release" },
    { phase: "established", cause: "registry pressure" },
  ])(
    "keeps an $phase runtime's publication hub through $cause",
    async ({ phase, cause }) => {
      const registry = new ScopedThreadEventHubRegistry(1);
      const ready = deferred<void>();
      const { actor } = resettableActor({ generation: "generation-1" });
      const { coordinator } = resetCoordinator(
        [actor],
        60_000,
        runtimeTarget,
        registry,
        ready.promise,
      );
      const acquisition = coordinator.acquire(scope, "thread-1");
      try {
        if (phase === "established") {
          ready.resolve();
          await acquisition;
        }
        await vi.waitFor(() => expect(registry.size).toBe(1));
        const originalHub = registry.thread(scope, "thread-1");
        expect(originalHub.subscriberCount).toBe(0);
        if (cause === "quiet release") {
          // Overlay publication can probe this hub while bridge setup awaits.
          const quiet = coordinator.quiet(scope, "thread-1");
          quiet.release();
        } else {
          registry.thread(scope, "thread-2");
        }
        ready.resolve();
        const runtime = await acquisition;
        const subscription = runtime.hub.subscribe(() => undefined);
        try {
          // The browser streams from the coordinator; questions publish by
          // registry lookup. These must remain the very same event stream.
          expect(runtime.hub).toBe(originalHub);
          expect(registry.thread(scope, "thread-1")).toBe(runtime.hub);
        } finally {
          subscription.close();
          runtime.release();
        }
      } finally {
        ready.resolve();
        await coordinator.close();
      }
      expect(registry.size).toBe(0);
    },
  );

  it("retains a quiet publication hub when every older hub is runtime-owned", async () => {
    const registry = new ScopedThreadEventHubRegistry(1);
    const { actor } = resettableActor({ generation: "generation-1" });
    const { coordinator } = resetCoordinator(
      [actor],
      60_000,
      runtimeTarget,
      registry,
    );
    const runtime = await coordinator.acquire(scope, "thread-1");
    const quiet = coordinator.quiet(scope, "pending-thread");
    try {
      expect(registry.size).toBe(2);
      expect(registry.thread(scope, "pending-thread")).toBe(quiet.hub);
      expect(registry.thread(scope, "thread-1")).toBe(runtime.hub);
      // A pending-thread SSE subscriber may attach after asynchronous snapshot
      // composition. The publication lease must protect that gap too.
      const subscription = quiet.hub.subscribe(() => undefined);
      expect(registry.thread(scope, "pending-thread")).toBe(quiet.hub);
      subscription.close();
      quiet.release();
      expect(registry.size).toBe(1);
    } finally {
      quiet.release();
      runtime.release();
      await coordinator.close();
    }
    expect(registry.size).toBe(0);
  });

  it("releases the owned hub when bridge establishment fails", async () => {
    const registry = new ScopedThreadEventHubRegistry();
    const ready = deferred<void>();
    const { actor } = resettableActor({ generation: "generation-1" });
    const { coordinator } = resetCoordinator(
      [actor],
      60_000,
      runtimeTarget,
      registry,
      ready.promise.then(() => {
        throw new Error("bridge_setup_failed");
      }),
    );
    const acquisition = coordinator.acquire(scope, "thread-1");
    await vi.waitFor(() => expect(registry.size).toBe(1));
    ready.resolve();
    await expect(acquisition).rejects.toThrow("bridge_setup_failed");
    expect(registry.size).toBe(0);
    await coordinator.close();
  });

  it("retains runtime hub ownership until the final lease is released", () => {
    const registry = new ScopedThreadEventHubRegistry(1);
    const first = registry.acquire(scope, "thread-1");
    const second = registry.acquire(scope, "thread-1");
    first.release();
    first.release();
    registry.release(second.hub);
    registry.thread(scope, "thread-2");
    expect(registry.thread(scope, "thread-1")).toBe(second.hub);
    second.release();
    expect(registry.size).toBe(0);
  });

  it("does not deadlock when its initial summary observer reads loaded state", async () => {
    const ensureProjectionCurrent = vi.fn(async () => undefined);
    const actor = {
      timeline: { runState: "idle" },
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      subscribe: () => () => undefined,
      ensureProjectionCurrent,
    } as unknown as ConversationActor;
    const actorRelease = vi.fn();
    const bridgeRelease = vi.fn(async () => undefined);
    const publishAuthoritativeReplacement = vi.fn(async () => ({
      eventId: "hub.2",
    }));
    const interactionRelease = vi.fn(async () => undefined);
    const publishPending = vi.fn();
    const bridgeBinding = {
      ready: Promise.resolve(),
      opened: vi.fn(),
      resolved: vi.fn(),
      publishAuthoritativeReplacement,
      release: bridgeRelease,
    };
    const bindInteraction = vi.fn(() => ({
      publishPending,
      release: interactionRelease,
    }));
    const onThreadChanged = vi.fn();
    const observedLoadedStates: unknown[] = [];
    let coordinator!: ThreadRuntimeCoordinator;

    coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
        acquire: vi.fn(async () => ({
          actor,
          release: actorRelease,
        })),
      },
      targets: {
        resolve: vi.fn(
          async () =>
            ({
              scope,
              binding: {
                tenantId: scope.tenantId,
                ownerPrincipalId: scope.principalId,
                applicationThreadId: "thread-1",
                backendConversationId: "backend-thread-1",
                backendInstanceId: "backend-1",
                connectionProfileId: "connection-1",
                executionEnvironmentId: "environment-1",
                createdAt: "2026-07-30T12:00:00.000Z",
              },
              workspace: {
                canonicalPath: "/workspace",
                summary: {
                  id: "workspace-1",
                  environmentId: "environment-1",
                  displayName: "Workspace",
                  displayPath: "/workspace",
                  availability: "available",
                  trustState: "trusted",
                  revision: 0,
                },
              },
              execution: {
                scope,
                environmentId: "environment-1",
                workspaceId: "workspace-1",
              },
              driver: {},
              opaqueBindingDetail: "opaque",
            }) as unknown as AcquireConversationActorInput,
        ),
      },
      bridge: {
        bind: () => bridgeBinding,
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: bindInteraction,
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 0,
      onThreadChanged: async (eventScope, threadId) => {
        onThreadChanged(eventScope, threadId);
        observedLoadedStates.push(
          await coordinator.captureLoadedState(eventScope, threadId),
        );
      },
    });

    const runtime = await coordinator.acquire(scope, "thread-1");
    expect(publishPending).toHaveBeenCalledOnce();
    expect(bindInteraction).toHaveBeenCalledWith(
      scope,
      "thread-1",
      actor,
      bridgeBinding,
    );
    await expect(
      coordinator.publishAuthoritativeReplacementIfLoaded(scope, "thread-1"),
    ).resolves.toBe(true);
    expect(publishAuthoritativeReplacement).toHaveBeenCalledOnce();
    runtime.release();
    const reopened = await coordinator.acquire(scope, "thread-1");
    reopened.release();
    await vi.waitFor(() => expect(onThreadChanged).toHaveBeenCalledOnce());
    expect(observedLoadedStates).toEqual([{ runState: "idle" }]);
    await expect(
      coordinator.captureLoadedState(scope, "thread-1"),
    ).resolves.toEqual({ runState: "idle" });
    expect(ensureProjectionCurrent).toHaveBeenCalledTimes(2);
    await coordinator.close();

    expect(actorRelease).toHaveBeenCalledOnce();
    expect(bridgeRelease).toHaveBeenCalledOnce();
    expect(interactionRelease).toHaveBeenCalledOnce();
  });

  it("does not attach a dormant runtime for an authoritative replacement", async () => {
    const acquire = vi.fn();
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        acquire,
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
      },
      targets: { resolve: vi.fn() } as never,
      bridge: {} as never,
      interactions: {} as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 0,
    });

    await expect(
      coordinator.publishAuthoritativeReplacementIfLoaded(
        scope,
        "thread-dormant",
      ),
    ).resolves.toBe(false);
    expect(acquire).not.toHaveBeenCalled();
    await coordinator.close();
  });

  it("force-resets an exact running subscribed runtime and reattaches into its retained hub", async () => {
    const first = resettableActor({
      generation: "generation-1",
      runState: "running",
      activeTurnId: "turn-1",
    });
    const second = resettableActor({ generation: "generation-2" });
    const { coordinator, actorRelease, replacementPublications } =
      resetCoordinator([first.actor, second.actor]);
    const acquired = await coordinator.acquire(scope, "thread-reset-running");
    const subscriber = acquired.hub.subscribe(() => undefined);
    const evidence = await coordinator.captureLoadedRuntime(
      scope,
      "thread-reset-running",
    );

    await expect(
      coordinator.forceResetLoadedRuntime(
        scope,
        "thread-reset-running",
        evidence!,
      ),
    ).resolves.toBe(true);

    expect(first.close).toHaveBeenCalledOnce();
    expect(actorRelease[0]).toHaveBeenCalledOnce();
    expect(replacementPublications[1]).toHaveBeenCalledOnce();
    const replacement = await coordinator.acquire(
      scope,
      "thread-reset-running",
    );
    expect(replacement.hub).toBe(acquired.hub);
    replacement.release();
    acquired.release();
    subscriber.close();
    await coordinator.close();
  });

  it("force-resets a pending establishment only after its cancellation cleanup settles", async () => {
    const firstTarget = deferred<AcquireConversationActorInput>();
    const actor = resettableActor({ generation: "generation-2" });
    const acquireActor = vi.fn(async () => ({
      actor: actor.actor,
      release: vi.fn(),
    }));
    const resolve = vi
      .fn()
      .mockImplementationOnce(() => firstTarget.promise)
      .mockImplementation(async (_scope, threadId) => runtimeTarget(threadId));
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        acquire: acquireActor,
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
      },
      targets: { resolve } as never,
      bridge: {
        bind: () => ({
          ready: Promise.resolve(),
          publishAuthoritativeReplacement: vi.fn(async () => ({
            eventId: "hub.1",
          })),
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
    const initial = coordinator.acquire(scope, "thread-reset-starting");
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    const evidence = await coordinator.captureLoadedRuntime(
      scope,
      "thread-reset-starting",
    );
    expect(evidence).toMatchObject({ runState: "starting" });

    await expect(
      coordinator.forceResetLoadedRuntime(
        scope,
        "thread-reset-starting",
        evidence!,
      ),
    ).resolves.toBe(true);
    await expect(initial).rejects.toThrow("thread_runtime_force_reset");
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(acquireActor).toHaveBeenCalledOnce();
    await coordinator.close();
  });

  it("does not retire a runtime whose generation changed after preview", async () => {
    const current = resettableActor({
      generation: "generation-1",
      runState: "running",
      activeTurnId: "turn-1",
    });
    const { coordinator } = resetCoordinator([current.actor]);
    const acquired = await coordinator.acquire(scope, "thread-reset-stale");
    const evidence = await coordinator.captureLoadedRuntime(
      scope,
      "thread-reset-stale",
    );
    current.actor.setGeneration("generation-2");

    await expect(
      coordinator.forceResetLoadedRuntime(
        scope,
        "thread-reset-stale",
        evidence!,
      ),
    ).resolves.toBe(false);
    expect(current.close).not.toHaveBeenCalled();
    acquired.release();
    await coordinator.close();
  });

  it("fences the old entry when close is unproved and never creates a competing runtime", async () => {
    const failure = new Error("close failed");
    const current = resettableActor({
      generation: "generation-1",
      runState: "running",
      activeTurnId: "turn-1",
      closeFailure: failure,
    });
    const replacement = resettableActor({ generation: "generation-2" });
    const { coordinator } = resetCoordinator([
      current.actor,
      replacement.actor,
    ]);
    const acquired = await coordinator.acquire(scope, "thread-reset-poison");
    const evidence = await coordinator.captureLoadedRuntime(
      scope,
      "thread-reset-poison",
    );

    await expect(
      coordinator.forceResetLoadedRuntime(
        scope,
        "thread-reset-poison",
        evidence!,
      ),
    ).rejects.toThrow("close failed");
    await expect(
      coordinator.acquire(scope, "thread-reset-poison"),
    ).rejects.toThrow("close failed");
    const commit = vi.fn();
    const observed = coordinator.commitWithRuntimesObserved(scope, ["thread-reset-poison"], commit);
    await expect(observed).rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    await expect(observed).rejects.toMatchObject({ cause: failure });
    expect(commit).not.toHaveBeenCalled();
    expect(replacement.close).not.toHaveBeenCalled();
    acquired.release();
    await expect(coordinator.close()).rejects.toThrow(
      "One or more thread runtimes did not close cleanly",
    );
  });

  it("retires an idle loaded runtime before maintenance and fences reattachment through the operation", async () => {
    const first = resettableActor({
      generation: "generation-1",
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
    });
    const second = resettableActor({ generation: "generation-2" });
    const { coordinator, actorRelease } = resetCoordinator([
      first.actor,
      second.actor,
    ]);
    const acquired = await coordinator.acquire(scope, "thread-maintenance");
    const operationGate = deferred<void>();
    let operationStarted = false;
    const maintenance = coordinator.runWithRuntimeRetired(
      scope,
      "thread-maintenance",
      async () => {
        operationStarted = true;
        await operationGate.promise;
        return "done";
      },
    );
    await vi.waitFor(() => expect(operationStarted).toBe(true));
    expect(first.close).toHaveBeenCalledOnce();
    expect(actorRelease[0]).toHaveBeenCalledOnce();

    let reacquired = false;
    const concurrent = coordinator
      .acquire(scope, "thread-maintenance")
      .then((value) => {
        reacquired = true;
        return value;
      });
    await Promise.resolve();
    expect(reacquired).toBe(false);

    operationGate.resolve();
    await expect(maintenance).resolves.toBe("done");
    const replacement = await concurrent;
    expect(reacquired).toBe(true);
    replacement.release();
    acquired.release();
    await coordinator.close();
  });

  it("propagates operation failures after runtime retirement is proven", async () => {
    const first = resettableActor({
      generation: "generation-1",
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
    });
    const second = resettableActor({ generation: "generation-2" });
    const { coordinator } = resetCoordinator([first.actor, second.actor]);
    const current = await coordinator.acquire(
      scope,
      "thread-maintenance-operation-failure",
    );
    const failure = new Error("archive_commit_failed");
    const operationGate = deferred<void>();
    let operationStarted = false;

    const maintenance = coordinator.runWithRuntimeRetired(
      scope,
      "thread-maintenance-operation-failure",
      async () => {
        operationStarted = true;
        await operationGate.promise;
        throw failure;
      },
    );
    await vi.waitFor(() => expect(operationStarted).toBe(true));
    let concurrentSettled = false;
    const concurrent = coordinator
      .acquire(scope, "thread-maintenance-operation-failure")
      .finally(() => {
        concurrentSettled = true;
      });
    await Promise.resolve();
    expect(concurrentSettled).toBe(false);

    operationGate.resolve();
    await expect(maintenance).rejects.toBe(failure);
    const replacement = await concurrent;
    replacement.release();
    current.release();
    await coordinator.close();
  });

  it("preserves a nested busy-runtime result through an outer retirement fence", async () => {
    const outer = resettableActor({
      generation: "generation-outer",
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
    });
    const busy = resettableActor({
      generation: "generation-busy",
      runState: "running",
    });
    const { coordinator } = resetCoordinator([outer.actor, busy.actor]);
    const outerRuntime = await coordinator.acquire(
      scope,
      "thread-family-a-outer",
    );
    const busyRuntime = await coordinator.acquire(
      scope,
      "thread-family-b-busy",
    );

    await expect(
      runWithArchivedThreadRuntimesRetired({
        scope,
        threadIds: ["thread-family-a-outer", "thread-family-b-busy"],
        runtimes: coordinator,
        operation: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    await expect(
      coordinator.runWithRuntimeRetired(
        scope,
        "thread-family-a-outer",
        async () => "retried",
      ),
    ).resolves.toBe("retried");

    busyRuntime.release();
    outerRuntime.release();
    await coordinator.close();
  });

  it("releases provider residency of an unloaded thread and treats outstanding provider work as busy", async () => {
    const outcomes = new Map<string, "released" | "busy" | Error>([
      ["thread-released", "released"],
      ["thread-busy", "busy"],
      ["thread-unreachable", new Error("sidecar_unreachable")],
    ]);
    const release = vi.fn(async (input: { binding: { applicationThreadId: string } }) => {
      const outcome = outcomes.get(input.binding.applicationThreadId)!;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const { coordinator } = resetCoordinator([], 60_000, (threadId) => {
      if (threadId === "thread-unbound") {
        throw new DomainError("not_found", "Thread has no backend conversation.");
      }
      const target = runtimeTarget(threadId);
      return {
        ...target,
        driver: threadId === "thread-no-residency" ? {} : { releaseConversationResidency: release },
      } as unknown as AcquireConversationActorInput;
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await expect(coordinator.releaseProviderResidency(scope, "thread-released")).resolves.toBeUndefined();
      expect(release).toHaveBeenLastCalledWith(expect.objectContaining({
        binding: expect.objectContaining({ backendConversationId: "backend-thread-released" }),
        workspace: expect.objectContaining({ canonicalPath: "/workspace" }),
        opaqueBindingDetail: "opaque",
      }));
      await expect(coordinator.releaseProviderResidency(scope, "thread-busy"))
        .rejects.toBeInstanceOf(ThreadRuntimeNotIdleError);
      await expect(coordinator.releaseProviderResidency(scope, "thread-unreachable")).resolves.toBeUndefined();
      expect(stderr.mock.calls.map(([line]) => String(line)).join("")).toContain(
        "Release of thread thread-unreachable provider residency failed: sidecar_unreachable",
      );
      await expect(coordinator.releaseProviderResidency(scope, "thread-unbound")).resolves.toBeUndefined();
      await expect(coordinator.releaseProviderResidency(scope, "thread-no-residency")).resolves.toBeUndefined();
      expect(release).toHaveBeenCalledTimes(3);
    } finally {
      stderr.mockRestore();
      await coordinator.close();
    }
  });

  it.each(["fence", "provider"] as const)("times out waiting for a target's %s without a late inventory commit", async (stage) => {
    vi.useFakeTimers();
    try {
      const entered = deferred<void>(), unblock = deferred<void>(), cleaned = deferred<void>();
      const commit = vi.fn(async () => "committed");
      const archive = runWithArchivedThreadRuntimesRetired({
        scope, threadIds: ["unopened"], purpose: "archive",
        runtimes: {
          async runWithRuntimeRetired(_scope, _id, operation) {
            try {
              if (stage === "fence") { entered.resolve(); await unblock.promise; }
              return await operation();
            } finally { cleaned.resolve(); }
          },
          async releaseProviderResidency() {
            if (stage === "provider") { entered.resolve(); await unblock.promise; }
          },
        }, operation: commit,
      });
      const refused = expect(archive).rejects.toMatchObject({ code: "invalid_transition", retryable: true });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      await refused;
      unblock.resolve();
      await cleaned.promise;
      expect(commit).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("bounds cumulative family preparation while leaving the postcommit native phase its own budget", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const runtimes = {
        async runWithRuntimeRetired<Result>(_scope: typeof scope, _id: string, operation: () => Promise<Result>) { return operation(); },
        async releaseProviderResidency() { await new Promise(resolve => setTimeout(resolve, 12_000)); },
      };
      const commit = vi.fn(async (beginCommit: () => void) => {
        beginCommit();
        await new Promise(resolve => setTimeout(resolve, 50_000));
      });
      const wholeFamily = runWithArchivedThreadRuntimesRetired({ scope, threadIds: ["a", "b", "c", "d"],
        runtimes, purpose: "archive", operation: commit });
      const refused = expect(wholeFamily).rejects.toMatchObject({ code: "invalid_transition" });
      await vi.advanceTimersByTimeAsync(45_000);
      await refused;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(commit).not.toHaveBeenCalled();
      const single = runWithArchivedThreadRuntimesRetired({ scope, threadIds: ["a"], runtimes,
        purpose: "archive", operation: commit });
      await vi.advanceTimersByTimeAsync(62_000);
      await expect(single).resolves.toBeUndefined();
      expect(commit).toHaveBeenCalledOnce();
      const records = log.mock.calls.flat().map(String).filter(line => line.startsWith("[delivery-attachment] "))
        .map(line => JSON.parse(line.slice("[delivery-attachment] ".length)));
      expect(records.filter(record => record.event === "archive_preparation_timed_out")).toEqual([
        expect.objectContaining({ applicationThreadId: "d", stage: "provider_check", durationMs: 45_000, stageDurationMs: 9_000 }),
      ]);
    } finally { vi.useRealTimers(); log.mockRestore(); vi.unstubAllEnvs(); }
  });

  it.each([
    ["sidecar_recovery_attachment_read_only", "provider_check"],
    ["backend_policy_denied", "provider_check"],
    ["backend_inspection_authority_changed", "provider_check"],
    ["archive_retained_owner_changed", "retained_owner_changed"],
  ])("records one redacted archive refusal for %s", async (code, stage) => {
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { coordinator } = resetCoordinator([], 60_000, threadId => ({
      ...runtimeTarget(threadId), driver: { prepareArchive: async (input: PrepareConversationArchiveInput) => {
        if (stage === "retained_owner_changed") input.markSettled("stale-owner");
        throw new Error(code, { cause: new Error("private daemon response") });
      } },
    } as unknown as AcquireConversationActorInput));
    try {
      await expect(runWithArchivedThreadRuntimesRetired({
        scope, threadIds: ["archive-diagnostic"], runtimes: coordinator, purpose: "archive",
        operation: async () => { throw new Error("unexpected archive commit"); },
      })).rejects.toMatchObject({ code: "invalid_transition", retryable: true });
      const entries = log.mock.calls.flat().map(String).filter(line => line.startsWith("[delivery-attachment] "));
      const refusals = entries.map(line => JSON.parse(line.slice("[delivery-attachment] ".length)))
        .filter(entry => entry.event === "archive_preparation_refused");
      const errors = stage === "retained_owner_changed" ? [{ name: "Error" }] : [{ name: "Error", code }, { name: "Error" }];
      expect(refusals).toEqual([expect.objectContaining({ applicationThreadId: "archive-diagnostic", stage, errors })]);
      expect(entries.join("\n")).not.toContain("private daemon response");
    } finally { await coordinator.close(); log.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("rechecks the original release evidence when late work arrives during family preparation", async () => {
    const evidence = {};
    let lateWork = false;
    const { coordinator } = resetCoordinator([], 60_000, threadId => ({
      ...runtimeTarget(threadId), driver: { prepareArchive: async () => {
        if (threadId === "first") return { outcome: "released", releaseEvidence: evidence };
        lateWork = true;
        return { outcome: "released" };
      } },
    } as unknown as AcquireConversationActorInput), undefined, undefined, undefined, undefined,
    (_scope, id, proof) => {
      expect(proof).toBe(id === "first" ? evidence : undefined);
      return id === "first" && lateWork;
    });
    const write = vi.fn();
    try {
      await expect(runWithArchivedThreadRuntimesRetired({
        scope, threadIds: ["first", "second"], runtimes: coordinator, purpose: "archive",
        operation: async beginCommit => { beginCommit(); write(); },
      })).rejects.toMatchObject({ code: "invalid_transition", retryable: true });
      expect(lateWork).toBe(true);
      expect(write).not.toHaveBeenCalled();
    } finally { await coordinator.close(); }
  });

  it("passes archive-only proof and provider recheck through the same fenced retirement", async () => {
    const current = resettableActor({ generation: "archive-generation", runState: "disconnected", canRetireForArchive: true });
    const release = vi.fn(async (_input: unknown) => "released" as const);
    const prepare = vi.fn(async (_input: unknown) => ({ outcome: "released" } as const));
    const { coordinator } = resetCoordinator([current.actor], 60_000, threadId => ({
      ...runtimeTarget(threadId), driver: { releaseConversationResidency: release, prepareArchive: prepare },
    } as unknown as AcquireConversationActorInput));
    const acquired = await coordinator.acquire(scope, "archive-incomplete");
    try {
      expect(await coordinator.captureLoadedState(scope, "archive-incomplete")).toEqual({ runState: "disconnected" });
      expect(await coordinator.captureLoadedState(scope, "archive-incomplete", { purpose: "archive" }))
        .toEqual({ runState: "disconnected" });
      await expect(coordinator.runWithRuntimeRetired(scope, "archive-incomplete", async () => undefined))
        .rejects.toBeInstanceOf(ThreadRuntimeNotIdleError);
      const commit = vi.fn(async () => {
        expect(current.close).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(release).not.toHaveBeenCalled();
        return "archived";
      });
      await expect(runWithArchivedThreadRuntimesRetired({ scope, threadIds: ["archive-incomplete"], runtimes: coordinator, purpose: "archive",
        operation: commit })).resolves.toBe("archived");
      await coordinator.releaseProviderResidency(scope, "archive-incomplete", { failurePolicy: "propagate" });
      expect(release.mock.calls.at(-1)?.[0]).not.toHaveProperty("purpose");
    } finally { acquired.release(); await coordinator.close(); }
  });

  it.each([
    "pi_sdk", "codex_app_server", "claude_agent_sdk", "grok_acp", "opencode_http",
  ] as const)("archives an unloaded %s thread whose backend is unregistered, while keeping policy refresh closed", async (kind) => {
    const registry = new AgentBackendRegistry();
    const connection: AgentConnectionProfile = {
      id: "connection-1",
      tenantId: scope.tenantId,
      ownerPrincipalId: scope.principalId,
      templateId: "retired-target",
      kind,
      backendInstanceId: "backend-1",
      executionEnvironmentId: "environment-1",
      label: "Retired backend",
      enabled: true,
      configurationRevision: 1,
    };
    const { coordinator } = resetCoordinator([], 60_000, threadId => ({
      ...runtimeTarget(threadId),
      driver: registry.driver(connection),
    }));
    const archive = vi.fn(async () => "archived");
    const updatePolicy = vi.fn(async () => undefined);
    try {
      await expect(runWithArchivedThreadRuntimesRetired({
        scope,
        threadIds: ["retired-thread"],
        runtimes: coordinator,
        operation: archive,
      })).resolves.toBe("archived");
      expect(archive).toHaveBeenCalledOnce();
      await expect(coordinator.runWithRuntimeRetired(scope, "retired-thread", async () => {
        await coordinator.releaseProviderResidency(scope, "retired-thread", { failurePolicy: "propagate" });
        await updatePolicy();
      })).rejects.toMatchObject({ code: "runtime_unavailable" });
      expect(updatePolicy).not.toHaveBeenCalled();
    } finally {
      await coordinator.close();
    }
  });

  it("does not archive when provider target resolution has an unexpected failure", async () => {
    const failure = new Error("binding_reader_failed");
    const { coordinator } = resetCoordinator([], 60_000, () => { throw failure; });
    const archive = vi.fn(async () => undefined);
    try {
      await expect(runWithArchivedThreadRuntimesRetired({
        scope,
        threadIds: ["unresolved-thread"],
        runtimes: coordinator,
        operation: archive,
      })).rejects.toBe(failure);
      expect(archive).not.toHaveBeenCalled();
    } finally {
      await coordinator.close();
    }
  });

  it("requires proven provider release for policy refresh, even without a local runtime", async () => {
    const unavailable = new BackendError({ category: "unavailable", retryable: true,
      crossedSubmissionBoundary: false, safeMessage: "Provider unavailable." });
    const resolutionError = new DomainError("runtime_unavailable", "Target unavailable.");
    const release = vi.fn(async (input: { binding: { applicationThreadId: string } }) => {
      switch (input.binding.applicationThreadId) {
        case "unavailable": throw unavailable;
        case "release-failed": throw new Error("release_response_lost");
        case "busy": return "busy";
        case "undelivered": return "undelivered";
        default: return "released";
      }
    });
    const { coordinator } = resetCoordinator([], 60_000, threadId => {
      if (threadId === "unresolved") throw resolutionError;
      return { ...runtimeTarget(threadId), driver: { releaseConversationResidency: release } } as unknown as AcquireConversationActorInput;
    });
    const options = { failurePolicy: "propagate", purpose: "tool_refresh" } as const;
    try {
      await expect(coordinator.releaseProviderResidency(scope, "released", options)).resolves.toBeUndefined();
      expect(release).toHaveBeenCalledWith(expect.objectContaining({ purpose: "tool_refresh" }));
      await expect(coordinator.releaseProviderResidency(scope, "unresolved", options)).rejects.toBe(resolutionError);
      await expect(coordinator.releaseProviderResidency(scope, "unavailable", options)).rejects.toBe(unavailable);
      await expect(coordinator.releaseProviderResidency(scope, "release-failed", options)).rejects.toBeInstanceOf(ThreadProviderReleaseFailedError);
      await expect(coordinator.releaseProviderResidency(scope, "busy", options)).rejects.toBeInstanceOf(ThreadRuntimeNotIdleError);
      await expect(coordinator.releaseProviderResidency(scope, "undelivered", options)).rejects.toBeInstanceOf(ThreadProviderOutputUndeliveredError);
    } finally { await coordinator.close(); }
  });

  it("keeps bound policy refresh closed when a disabled target cannot resolve its residency contract", async () => {
    let enabled = false;
    const disabled = new DomainError("invalid_transition", "The selected backend connection is disabled.");
    const { coordinator } = resetCoordinator([], 60_000, threadId => {
      if (!enabled) throw disabled;
      return { ...runtimeTarget(threadId), driver: {} } as unknown as AcquireConversationActorInput;
    });
    const updatePolicy = vi.fn(async () => undefined);
    const refresh = () => coordinator.runWithRuntimeRetired(scope, "bound-thread", async () => {
      await coordinator.releaseProviderResidency(scope, "bound-thread", { failurePolicy: "propagate" });
      await updatePolicy();
    });
    try {
      await expect(refresh()).rejects.toBe(disabled);
      expect(updatePolicy).not.toHaveBeenCalled();
      enabled = true;
      await expect(refresh()).resolves.toBeUndefined();
      expect(updatePolicy).toHaveBeenCalledOnce();
    } finally { await coordinator.close(); }
  });

  it.each([["pi", PiConversationBackendDriver.prototype], ["grok", GrokConversationBackendDriver.prototype]] as const)("allows %s policy refresh when no provider residency outlives its handle", async (_backendKind, driver) => {
    expect(driver).not.toHaveProperty("releaseConversationResidency");
    const { coordinator } = resetCoordinator([], 60_000, threadId => ({
      ...runtimeTarget(threadId), driver,
    }) as unknown as AcquireConversationActorInput);
    try {
      await expect(coordinator.releaseProviderResidency(scope, "thread", { failurePolicy: "propagate" })).resolves.toBeUndefined();
    } finally { await coordinator.close(); }
  });

  it("refuses an archive fence whose provider work is outstanding and leaves later retirement usable", async () => {
    const release = vi.fn(async (input: { binding: { applicationThreadId: string } }) =>
      input.binding.applicationThreadId === "thread-remote-busy" ? "busy" as const : "released" as const);
    const { coordinator } = resetCoordinator([], 60_000, (threadId) => ({
      ...runtimeTarget(threadId),
      driver: { releaseConversationResidency: release },
    }) as unknown as AcquireConversationActorInput);
    const operation = vi.fn(async () => undefined);
    await expect(
      runWithArchivedThreadRuntimesRetired({
        scope,
        threadIds: ["thread-remote-idle", "thread-remote-busy"],
        runtimes: coordinator,
        operation,
      }),
    ).rejects.toMatchObject({
      code: "invalid_transition",
      message: expect.stringContaining("close the affected thread's agent terminal"),
    });
    expect(operation).not.toHaveBeenCalled();
    await expect(
      runWithArchivedThreadRuntimesRetired({
        scope,
        threadIds: ["thread-remote-idle"],
        runtimes: coordinator,
        operation,
      }),
    ).resolves.toBeUndefined();
    expect(operation).toHaveBeenCalledOnce();
    await coordinator.close();
  });

  it("classifies a non-idle runtime without poisoning later acquisition", async () => {
    const actor = resettableActor({
      generation: "generation-1",
      runState: "running",
    });
    const { coordinator } = resetCoordinator([actor.actor]);
    const acquired = await coordinator.acquire(
      scope,
      "thread-maintenance-busy",
    );
    const operation = vi.fn(async () => undefined);

    await expect(
      coordinator.runWithRuntimeRetired(
        scope,
        "thread-maintenance-busy",
        operation,
      ),
    ).rejects.toBeInstanceOf(ThreadRuntimeNotIdleError);
    expect(operation).not.toHaveBeenCalled();
    expect(actor.close).not.toHaveBeenCalled();

    const concurrent = await coordinator.acquire(
      scope,
      "thread-maintenance-busy",
    );
    concurrent.release();
    acquired.release();
    await coordinator.close();
  });

  it("pressure retirement releases only the coordinator owner", async () => {
    let canEvict = true;
    const close = vi.fn(async () => undefined);
    const closeIfIdle = vi.fn(async () => {
      canEvict = false;
      return false;
    });
    const actor = {
      timeline: { runState: "idle" },
      get canEvict() { return canEvict; },
      get canAutomaticallyEvict() { return canEvict; },
      automaticEviction: "requires_quiescence",
      closed: false,
      replacementSafe: false,
      close,
      closeIfIdle,
      ensureProjectionCurrent: vi.fn(async () => undefined),
      subscribe: vi.fn(() => () => undefined),
      onClosed: vi.fn(() => () => undefined),
    } as unknown as ConversationActor;
    const { coordinator, actorRelease } = resetCoordinator([actor]);
    const acquired = await coordinator.acquire(scope, "thread-pressure-race");
    acquired.release();

    const reclamation = coordinator.tryReclaimOldestIdleRuntime({
      budgetScope: {
        ...scope,
        executionEnvironmentId: "environment-1",
      },
    });
    expect(reclamation).toBeDefined();
    await expect(reclamation!.completion).resolves.toBeUndefined();
    expect(closeIfIdle).not.toHaveBeenCalled();
    expect(actorRelease[0]).toHaveBeenCalledOnce();
    await coordinator.close();
    expect(close).not.toHaveBeenCalled();
  });

  it("selects pressure victims only from the requested execution environment", async () => {
    const environmentBActor = resettableActor({
      generation: "generation-b",
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
    });
    const environmentAActor = resettableActor({
      generation: "generation-a",
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
    });
    const { coordinator, actorRelease } = resetCoordinator(
      [environmentBActor.actor, environmentAActor.actor],
      60_000,
      (threadId) =>
        runtimeTarget(
          threadId,
          threadId === "thread-0-environment-b"
            ? "environment-b"
            : "environment-a",
        ),
    );
    const environmentB = await coordinator.acquire(
      scope,
      "thread-0-environment-b",
    );
    environmentB.release();
    const environmentA = await coordinator.acquire(
      scope,
      "thread-z-environment-a",
    );
    environmentA.release();

    const reclamation = coordinator.tryReclaimOldestIdleRuntime({
      budgetScope: {
        ...scope,
        executionEnvironmentId: "environment-a",
      },
    });
    expect(reclamation).toBeDefined();
    await expect(reclamation!.completion).resolves.toBeUndefined();
    expect(actorRelease[0]).not.toHaveBeenCalled();
    expect(actorRelease[1]).toHaveBeenCalledOnce();

    await coordinator.close();
  });

  it("lets a claimed pressure owner release finish during coordinator close", async () => {
    let closed = false;
    const close = vi.fn(async () => {
      closed = true;
    });
    const closeIfIdle = vi.fn(async () => {
      closed = true;
      return true;
    });
    const actor = {
      timeline: { runState: "idle" },
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      get closed() {
        return closed;
      },
      get replacementSafe() {
        return closed;
      },
      close,
      closeIfIdle,
      ensureProjectionCurrent: vi.fn(async () => undefined),
      subscribe: vi.fn(() => () => undefined),
      onClosed: vi.fn(() => () => undefined),
    } as unknown as ConversationActor;
    const { coordinator, actorRelease } = resetCoordinator([actor]);
    const acquired = await coordinator.acquire(scope, "thread-pressure-close");
    acquired.release();
    const reclamation = coordinator.tryReclaimOldestIdleRuntime({
      budgetScope: {
        ...scope,
        executionEnvironmentId: "environment-1",
      },
    });
    expect(reclamation).toBeDefined();
    const closing = coordinator.close();
    await expect(reclamation!.completion).resolves.toBeUndefined();
    await expect(closing).resolves.toBeUndefined();
    expect(actorRelease[0]).toHaveBeenCalledOnce();
    expect(closeIfIdle).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("fences acquisition when maintenance begins without a loaded runtime", async () => {
    const actor = resettableActor({ generation: "generation-1" });
    const { coordinator } = resetCoordinator([actor.actor]);
    const operationGate = deferred<void>();
    let operationStarted = false;
    const maintenance = coordinator.runWithRuntimeRetired(
      scope,
      "thread-empty-maintenance",
      async () => {
        operationStarted = true;
        await operationGate.promise;
      },
    );
    await vi.waitFor(() => expect(operationStarted).toBe(true));

    let acquired = false;
    const concurrent = coordinator
      .acquire(scope, "thread-empty-maintenance")
      .then((value) => {
        acquired = true;
        return value;
      });
    await Promise.resolve();
    expect(acquired).toBe(false);

    operationGate.resolve();
    await maintenance;
    const runtime = await concurrent;
    expect(acquired).toBe(true);
    runtime.release();
    await coordinator.close();
  });

  it("cancels pending establishment before maintenance begins", async () => {
    const firstTarget = deferred<AcquireConversationActorInput>();
    const resolve = vi.fn(() => firstTarget.promise);
    const acquireActor = vi.fn();
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        acquire: acquireActor,
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: async (input) => {
          await input.detachCoordinatorRuntime();
          return input.operation();
        },
      },
      targets: { resolve } as never,
      bridge: {} as never,
      interactions: {} as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    const initial = coordinator.acquire(scope, "thread-maintenance-starting");
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    const operation = vi.fn(async () => undefined);

    await expect(
      coordinator.runWithRuntimeRetired(
        scope,
        "thread-maintenance-starting",
        operation,
      ),
    ).resolves.toBeUndefined();
    await expect(initial).rejects.toThrow("thread_runtime_maintenance");
    expect(operation).toHaveBeenCalledOnce();
    expect(acquireActor).not.toHaveBeenCalled();
    await coordinator.close();
  });

  it("retires an establishment that resolves across the maintenance abort boundary", async () => {
    const actor = resettableActor({
      generation: "generation-1",
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
    });
    const actorRelease = vi.fn();
    const bridgeReady = deferred<void>();
    const bind = vi.fn(() => ({
      ready: bridgeReady.promise,
      publishAuthoritativeReplacement: vi.fn(),
      release: vi.fn(async () => undefined),
    }));
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        acquire: vi.fn(async () => ({
          actor: actor.actor,
          release: actorRelease,
        })),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: async (input) => {
          await input.detachCoordinatorRuntime();
          await actor.actor.closeIfIdle();
          return input.operation();
        },
      },
      targets: {
        resolve: vi.fn(async (_scope, threadId) => runtimeTarget(threadId)),
      },
      bridge: { bind } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => ({
          publishPending: vi.fn(),
          release: vi.fn(async () => undefined),
        }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    const initial = coordinator.acquire(scope, "thread-maintenance-abort-race");
    await vi.waitFor(() => expect(bind).toHaveBeenCalledOnce());

    // Resolve the final establishment dependency and install maintenance in
    // the same turn. The entry promise can now win Promise.race even though
    // maintenance has already aborted its establishment signal.
    bridgeReady.resolve();
    const operation = vi.fn(async () => undefined);
    await expect(
      coordinator.runWithRuntimeRetired(
        scope,
        "thread-maintenance-abort-race",
        operation,
      ),
    ).resolves.toBeUndefined();

    const initialRuntime = await initial;
    expect(actor.close).toHaveBeenCalledOnce();
    expect(actorRelease).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledOnce();
    initialRuntime.release();
    await coordinator.close();
  });

  it("keeps maintenance poisoned when idle runtime close is unproved", async () => {
    const failure = new Error("maintenance close failed");
    const first = resettableActor({
      generation: "generation-1",
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      closeFailure: failure,
    });
    const second = resettableActor({ generation: "generation-2" });
    const { coordinator } = resetCoordinator([first.actor, second.actor]);
    const acquired = await coordinator.acquire(
      scope,
      "thread-maintenance-poison",
    );
    const operation = vi.fn(async () => undefined);

    const retirement = coordinator.runWithRuntimeRetired(
      scope,
      "thread-maintenance-poison",
      operation,
    );
    await expect(retirement).rejects.toMatchObject({
      name: "ThreadRuntimeRetirementUnprovenError",
      cause: failure,
    });
    expect(operation).not.toHaveBeenCalled();
    const poisonedAcquisition = coordinator.acquire(
      scope,
      "thread-maintenance-poison",
    );
    await expect(poisonedAcquisition).rejects.toBeInstanceOf(
      ThreadRuntimeRetirementUnprovenError,
    );
    expect(second.close).not.toHaveBeenCalled();
    acquired.release();
    await coordinator.close();
  });

  it("keeps the backend runtime attached while an external hub subscriber is open", async () => {
    vi.useFakeTimers();
    try {
      const actor = {
        timeline: { runState: "idle" },
        canEvict: true,
        get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
        automaticEviction: "requires_quiescence",
        ensureProjectionCurrent: vi.fn(async () => undefined),
      } as unknown as ConversationActor;
      const actorRelease = vi.fn();
      const bridgeRelease = vi.fn(async () => undefined);
      const interactionRelease = vi.fn(async () => undefined);
      const coordinator = new ThreadRuntimeCoordinator({
        actors: {
          acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
          runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
          runWithRuntimeRetired: passThroughActorRetirement,
          acquire: vi.fn(async () => ({ actor, release: actorRelease })),
        },
        targets: {
          resolve: vi.fn(
            async () =>
              ({
                scope,
                binding: {
                  tenantId: scope.tenantId,
                  ownerPrincipalId: scope.principalId,
                  applicationThreadId: "thread-subscriber-pin",
                  backendConversationId: "backend-thread-subscriber-pin",
                  backendInstanceId: "backend-1",
                  connectionProfileId: "connection-1",
                  executionEnvironmentId: "environment-1",
                  createdAt: "2026-07-30T12:00:00.000Z",
                },
                workspace: {
                  canonicalPath: "/workspace",
                  summary: {
                    id: "workspace-1",
                    environmentId: "environment-1",
                    displayName: "Workspace",
                    displayPath: "/workspace",
                    availability: "available",
                    trustState: "trusted",
                    revision: 0,
                  },
                },
                driver: {},
                opaqueBindingDetail: "opaque",
              }) as unknown as AcquireConversationActorInput,
          ),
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
            release: interactionRelease,
          }),
        } as never,
        hubs: new ScopedThreadEventHubRegistry(),
        retentionMilliseconds: 10,
      });

      const runtime = await coordinator.acquire(scope, "thread-subscriber-pin");
      const external = runtime.hub.subscribe(() => undefined);
      runtime.release();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(actorRelease).not.toHaveBeenCalled();
      expect(bridgeRelease).not.toHaveBeenCalled();
      expect(interactionRelease).not.toHaveBeenCalled();

      external.close();
      await vi.advanceTimersByTimeAsync(9);
      expect(actorRelease).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(actorRelease).toHaveBeenCalledOnce();
      expect(bridgeRelease).toHaveBeenCalledOnce();
      expect(interactionRelease).toHaveBeenCalledOnce();
      await coordinator.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns pending overlay publication immediately and refreshes it before acquisition resolves", async () => {
    const current = pendingOverlayFixture();
    const captured = deferred<ApplicationOverlay>();
    const captureStarted = deferred<void>();
    const capture = vi.fn(() => {
      captureStarted.resolve();
      return captured.promise;
    });
    const acquired = vi.fn();
    void current.acquisition.then(acquired, () => undefined);
    try {
      await current.bound.promise;
      await expect(current.publish(capture)).resolves.toBe(false);
      expect(capture).not.toHaveBeenCalled();
      current.bridgeReady.resolve();
      await captureStarted.promise;
      expect(acquired).not.toHaveBeenCalled();
      expect(current.ensureProjectionCurrent).not.toHaveBeenCalled();

      const fresh = overlayRevision(2);
      current.hub.projectionGeneration = "generation-2";
      current.hub.snapshot = overlayRevision(1) as NormalizedThreadSnapshot;
      captured.resolve(fresh);
      const runtime = await current.acquisition;
      expect(capture).toHaveBeenCalledExactlyOnceWith(current.actorState);
      expect(current.createEvents).toHaveBeenCalledExactlyOnceWith(
        "generation-2", current.hub.snapshot, fresh,
      );
      expect(current.createEvents.mock.calls[0]![1]).toBe(current.hub.snapshot);
      expect(current.hub.publish).toHaveBeenCalledExactlyOnceWith({
        type: "application_state_changed", generation: "generation-2", state: fresh,
      });
      expect(current.hub.publish.mock.invocationCallOrder[0]).toBeLessThan(
        current.ensureProjectionCurrent.mock.invocationCallOrder[0]!,
      );
      runtime.release();
    } finally {
      await current.coordinator.close();
    }
  });

  it("coalesces full overlay captures before and during initial synchronization", async () => {
    const current = pendingOverlayFixture();
    const obsolete = vi.fn(async () => overlayRevision(2));
    const firstResult = deferred<ApplicationOverlay>();
    const firstStarted = deferred<void>();
    const first = vi.fn(() => {
      firstStarted.resolve();
      return firstResult.promise;
    });
    const superseded = vi.fn(async () => overlayRevision(4));
    const latestResult = deferred<ApplicationOverlay>();
    const latestStarted = deferred<void>();
    const latest = vi.fn(() => {
      latestStarted.resolve();
      return latestResult.promise;
    });
    const acquired = vi.fn();
    void current.acquisition.then(acquired, () => undefined);
    try {
      await current.bound.promise;
      await expect(current.publish(obsolete)).resolves.toBe(false);
      await expect(current.publish(first)).resolves.toBe(false);
      current.bridgeReady.resolve();
      await firstStarted.promise;
      expect(obsolete).not.toHaveBeenCalled();
      await expect(current.publish(superseded)).resolves.toBe(false);
      await expect(current.publish(latest)).resolves.toBe(false);
      firstResult.resolve(overlayRevision(3));
      await latestStarted.promise;
      expect(superseded).not.toHaveBeenCalled();
      expect(current.createEvents).not.toHaveBeenCalled();
      expect(current.hub.publish).not.toHaveBeenCalled();
      expect(acquired).not.toHaveBeenCalled();

      const fresh = overlayRevision(5);
      latestResult.resolve(fresh);
      const runtime = await current.acquisition;
      expect(first).toHaveBeenCalledOnce();
      expect(latest).toHaveBeenCalledOnce();
      expect(current.hub.publish).toHaveBeenCalledExactlyOnceWith({
        type: "application_state_changed", generation: "generation-1", state: fresh,
      });
      const loadedCapture = vi.fn(async () => overlayRevision(6));
      await expect(current.publish(loadedCapture)).resolves.toBe(true);
      expect(loadedCapture).toHaveBeenCalledOnce();
      expect(current.hub.publish).toHaveBeenCalledTimes(2);
      runtime.release();
    } finally {
      await current.coordinator.close();
    }
  });

  it("releases established resources when pending overlay capture fails", async () => {
    const current = pendingOverlayFixture();
    const failure = new Error("application overlay capture failed");
    try {
      await current.bound.promise;
      await expect(current.publish(async () => { throw failure; })).resolves.toBe(false);
      current.bridgeReady.resolve();
      await expect(current.acquisition).rejects.toBe(failure);
      expect(current.createEvents).not.toHaveBeenCalled();
      expect(current.hub.publish).not.toHaveBeenCalled();
      expect(current.ensureProjectionCurrent).not.toHaveBeenCalled();
      expect(current.bridgeRelease).toHaveBeenCalledOnce();
      expect(current.interactionRelease).toHaveBeenCalledOnce();
      expect(current.actorRelease).toHaveBeenCalledOnce();
      expect(current.hubRelease).toHaveBeenCalledOnce();
      await expect(current.publish(async () => overlayRevision(2))).resolves.toBe(false);
    } finally {
      await current.coordinator.close();
    }
  });

  it("aborts initial overlay capture on shutdown without publishing its late result", async () => {
    const current = pendingOverlayFixture();
    const captured = deferred<ApplicationOverlay>();
    const captureStarted = deferred<void>();
    await current.bound.promise;
    await expect(current.publish(() => {
      captureStarted.resolve();
      return captured.promise;
    })).resolves.toBe(false);
    current.bridgeReady.resolve();
    await captureStarted.promise;
    await current.coordinator.closeForShutdown();
    await expect(current.acquisition).rejects.toThrow("thread_runtime_shutdown");
    expect(current.bridgeDetach).toHaveBeenCalledOnce();
    expect(current.interactionDetach).toHaveBeenCalledOnce();
    expect(current.actorRelease).toHaveBeenCalledOnce();
    expect(current.hubRelease).toHaveBeenCalledOnce();

    captured.resolve(overlayRevision(2));
    await captured.promise;
    await Promise.resolve();
    expect(current.createEvents).not.toHaveBeenCalled();
    expect(current.hub.publish).not.toHaveBeenCalled();
    expect(current.ensureProjectionCurrent).not.toHaveBeenCalled();
    expect(current.bridgeRelease).not.toHaveBeenCalled();
    expect(current.interactionRelease).not.toHaveBeenCalled();
  });

  it("rejects an initial overlay result after maintenance retires its runtime", async () => {
    const current = pendingOverlayFixture();
    const captured = deferred<ApplicationOverlay>();
    const captureStarted = deferred<void>();
    try {
      await current.bound.promise;
      await expect(current.publish(() => {
        captureStarted.resolve();
        return captured.promise;
      })).resolves.toBe(false);
      current.bridgeReady.resolve();
      await captureStarted.promise;
      const maintenance = vi.fn(async () => undefined);
      await current.coordinator.runWithRuntimeRetired(
        scope, current.threadId, maintenance,
      );
      expect(maintenance).toHaveBeenCalledOnce();
      expect(current.bridgeRelease).toHaveBeenCalledOnce();
      expect(current.interactionRelease).toHaveBeenCalledOnce();
      expect(current.actorRelease).toHaveBeenCalledOnce();
      expect(current.hubRelease).toHaveBeenCalledOnce();

      captured.resolve(overlayRevision(2));
      await expect(current.acquisition).rejects.toThrow("thread_runtime_initial_overlay_unavailable");
      expect(current.createEvents).not.toHaveBeenCalled();
      expect(current.hub.publish).not.toHaveBeenCalled();
      expect(current.ensureProjectionCurrent).not.toHaveBeenCalled();
      expect(current.actorRelease).toHaveBeenCalledOnce();
    } finally {
      await current.coordinator.close();
    }
  });

  it("captures once and merges against the latest hub state without actor recovery", async () => {
    const ensureProjectionCurrent = vi.fn(async () => undefined);
    const peekSnapshotState = vi.fn(() => ({ marker: "actor" }));
    const actor = {
      timeline: { runState: "running" },
      canEvict: false,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      ensureProjectionCurrent,
      peekSnapshotState,
    } as unknown as ConversationActor;
    const baseline = {
      marker: "baseline",
    } as unknown as NormalizedThreadSnapshot;
    const bridgeAdvanced = {
      marker: "bridge-advanced",
    } as unknown as NormalizedThreadSnapshot;
    const staleCapture = {
      marker: "stale-capture",
    } as unknown as NormalizedThreadSnapshot;
    let watermark = 1;
    let current = baseline;
    const applicationPublications = new SerializedMailbox();
    const hub = {
      get projectionGeneration() {
        return "generation-1";
      },
      get snapshot() {
        return current;
      },
      get watermark() {
        return watermark;
      },
      subscriberCount: 0,
      subscribeInternal: vi.fn(() => ({ close: vi.fn() })),
      onSubscriberCountChanged: vi.fn(() => vi.fn()),
      publish: vi.fn(),
      validateCurrentSnapshot: vi.fn(),
      serializeApplicationPublication: <T>(operation: () => T | Promise<T>) =>
        applicationPublications.enqueue(operation),
    };
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
        acquire: vi.fn(async () => ({ actor, release: vi.fn() })),
      },
      targets: {
        resolve: vi.fn(
          async () =>
            ({
              scope,
              binding: {
                tenantId: scope.tenantId,
                ownerPrincipalId: scope.principalId,
                applicationThreadId: "thread-capture-fence",
                backendConversationId: "backend-thread-capture-fence",
                backendInstanceId: "backend-1",
                connectionProfileId: "connection-1",
                executionEnvironmentId: "environment-1",
                createdAt: "2026-07-30T12:00:00.000Z",
              },
              workspace: {
                canonicalPath: "/workspace",
                summary: {
                  id: "workspace-1",
                  environmentId: "environment-1",
                  displayName: "Workspace",
                  displayPath: "/workspace",
                  availability: "available",
                  trustState: "trusted",
                  revision: 0,
                },
              },
              driver: {},
              opaqueBindingDetail: "opaque",
            }) as unknown as AcquireConversationActorInput,
        ),
      },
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
      hubs: {
        acquire: () => ({ hub, release: vi.fn() }),
        release: vi.fn(),
      } as never,
      retentionMilliseconds: 60_000,
    });
    const runtime = await coordinator.acquire(scope, "thread-capture-fence");
    ensureProjectionCurrent.mockClear();
    const firstCapture = deferred<NormalizedThreadSnapshot>();
    const capture = vi.fn<() => Promise<NormalizedThreadSnapshot>>(
      () => firstCapture.promise,
    );
    const createEvents = vi.fn(() => []);

    const publication = coordinator.publishApplicationIncrementalsIfLoaded(
      scope,
      "thread-capture-fence",
      capture as never,
      createEvents as never,
    );
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    current = bridgeAdvanced;
    watermark += 1;
    firstCapture.resolve(staleCapture);
    await publication;

    expect(capture).toHaveBeenCalledOnce();
    expect(createEvents).toHaveBeenCalledOnce();
    expect(createEvents).toHaveBeenCalledWith(
      "generation-1",
      bridgeAdvanced,
      staleCapture,
    );
    expect(ensureProjectionCurrent).not.toHaveBeenCalled();
    expect(peekSnapshotState).toHaveBeenCalledOnce();
    expect(hub.publish).not.toHaveBeenCalled();
    runtime.release();
    await coordinator.close();
  });

  it("forgets a runtime whose actor closed during establishment so later work can proceed", async () => {
    const threadId = "thread-closed-during-establishment";
    const closedDuringEstablishment = resettableActor({ generation: "generation-1", canEvict: true });
    const replacement = resettableActor({ generation: "generation-2", canEvict: true });
    // Fail fast instead of starving the event loop if acquire re-reads a
    // settled eviction for the closed runtime forever.
    let staleReads = 0;
    Object.defineProperty(closedDuringEstablishment.actor, "readOnly", {
      get() {
        staleReads += 1;
        if (staleReads > 10_000) throw new Error("stale_runtime_entry_hot_loop");
        return false;
      },
    });
    const bridgeReady = deferred<void>();
    const { coordinator, actorRelease, replacementPublications } = resetCoordinator(
      [closedDuringEstablishment.actor, replacement.actor],
      60_000,
      runtimeTarget,
      new ScopedThreadEventHubRegistry(),
      bridgeReady.promise,
    );
    const opening = coordinator.acquire(scope, threadId);
    void opening.catch(() => undefined);
    await vi.waitFor(() => expect(replacementPublications).toHaveLength(1));
    // The shared actor closes while the bridge still composes its first
    // snapshot; the snapshot then publishes and readiness resolves.
    await closedDuringEstablishment.actor.close();
    bridgeReady.resolve();
    await expect(opening).rejects.toThrow("conversation_actor_closed");
    expect(actorRelease[0]).toHaveBeenCalledOnce();

    const reopened = await coordinator.acquire(scope, threadId);
    expect(reopened.actor).toBe(replacement.actor);
    reopened.release();
    await expect(coordinator.commitWithRuntimesObserved(scope, [threadId], (runtimes) => runtimes.get(threadId)))
      .resolves.toMatchObject({ kind: "loaded" });
    await expect(coordinator.runWithRuntimeRetired(scope, threadId, async () => "retired")).resolves.toBe("retired");
    expect(replacement.closeIfIdle).toHaveBeenCalledOnce();
    await coordinator.close();
  });

  it("evicts an established runtime after projection recovery rejects during acquire", async () => {
    vi.useFakeTimers();
    try {
      const actor = {
        timeline: { runState: "idle" },
        canEvict: true,
        get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
        automaticEviction: "requires_quiescence",
        subscribe: () => () => undefined,
        ensureProjectionCurrent: vi.fn(async () => {
          throw new Error("projection recovery failed");
        }),
      } as unknown as ConversationActor;
      const actorRelease = vi.fn();
      const bridgeRelease = vi.fn(async () => undefined);
      const interactionRelease = vi.fn(async () => undefined);
      const coordinator = new ThreadRuntimeCoordinator({
        actors: {
          acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
          runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
          runWithRuntimeRetired: passThroughActorRetirement,
          acquire: vi.fn(async () => ({
            actor,
            release: actorRelease,
          })),
        },
        targets: {
          resolve: vi.fn(
            async () =>
              ({
                scope,
                binding: {
                  tenantId: scope.tenantId,
                  ownerPrincipalId: scope.principalId,
                  applicationThreadId: "thread-recovery-failure",
                  backendConversationId: "backend-thread-recovery-failure",
                  backendInstanceId: "backend-1",
                  connectionProfileId: "connection-1",
                  executionEnvironmentId: "environment-1",
                  createdAt: "2026-07-30T12:00:00.000Z",
                },
                workspace: {
                  canonicalPath: "/workspace",
                  summary: {
                    id: "workspace-1",
                    environmentId: "environment-1",
                    displayName: "Workspace",
                    displayPath: "/workspace",
                    availability: "available",
                    trustState: "trusted",
                    revision: 0,
                  },
                },
                driver: {},
                opaqueBindingDetail: "opaque",
              }) as unknown as AcquireConversationActorInput,
          ),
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
            release: interactionRelease,
          }),
        } as never,
        hubs: new ScopedThreadEventHubRegistry(),
        retentionMilliseconds: 0,
      });

      await expect(
        coordinator.acquire(scope, "thread-recovery-failure"),
      ).rejects.toThrow("projection recovery failed");
      await vi.advanceTimersByTimeAsync(0);

      expect(actorRelease).toHaveBeenCalledOnce();
      expect(bridgeRelease).toHaveBeenCalledOnce();
      expect(interactionRelease).toHaveBeenCalledOnce();
      await coordinator.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not evict a runtime reacquired while idle eviction awaits establishment", async () => {
    vi.useFakeTimers();
    try {
      const actor = {
        timeline: { runState: "idle" },
        canEvict: true,
        get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
        automaticEviction: "requires_quiescence",
        subscribe: () => () => undefined,
        ensureProjectionCurrent: vi.fn(async () => undefined),
      } as unknown as ConversationActor;
      const actorRelease = vi.fn();
      const bridgeRelease = vi.fn(async () => undefined);
      const interactionRelease = vi.fn(async () => undefined);
      const coordinator = new ThreadRuntimeCoordinator({
        actors: {
          acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
          runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
          runWithRuntimeRetired: passThroughActorRetirement,
          acquire: vi.fn(async () => ({
            actor,
            release: actorRelease,
          })),
        },
        targets: {
          resolve: vi.fn(
            async () =>
              ({
                scope,
                binding: {
                  tenantId: scope.tenantId,
                  ownerPrincipalId: scope.principalId,
                  applicationThreadId: "thread-race",
                  backendConversationId: "backend-thread-race",
                  backendInstanceId: "backend-1",
                  connectionProfileId: "connection-1",
                  executionEnvironmentId: "environment-1",
                  createdAt: "2026-07-30T12:00:00.000Z",
                },
                workspace: {
                  canonicalPath: "/workspace",
                  summary: {
                    id: "workspace-1",
                    environmentId: "environment-1",
                    displayName: "Workspace",
                    displayPath: "/workspace",
                    availability: "available",
                    trustState: "trusted",
                    revision: 0,
                  },
                },
                driver: {},
                opaqueBindingDetail: "opaque",
              }) as unknown as AcquireConversationActorInput,
          ),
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
            release: interactionRelease,
          }),
        } as never,
        hubs: new ScopedThreadEventHubRegistry(),
        retentionMilliseconds: 0,
      });

      const first = await coordinator.acquire(scope, "thread-race");
      first.release();
      vi.advanceTimersByTime(0);
      const reacquiring = coordinator.acquire(scope, "thread-race");
      const second = await reacquiring;

      expect(actorRelease).not.toHaveBeenCalled();
      expect(bridgeRelease).not.toHaveBeenCalled();
      expect(interactionRelease).not.toHaveBeenCalled();

      second.release();
      await coordinator.close();
      expect(actorRelease).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes an authoritative replacement after an established bridge reports a failure", async () => {
    const actor = {
      timeline: { runState: "idle" },
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      subscribe: () => () => undefined,
      ensureProjectionCurrent: vi.fn(async () => undefined),
    } as unknown as ConversationActor;
    const publishAuthoritativeReplacement = vi.fn(async () => ({
      eventId: "hub.2",
    }));
    let reportFailure: ((error: unknown) => void | Promise<void>) | undefined;
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
        acquire: vi.fn(async () => ({
          actor,
          release: vi.fn(),
        })),
      },
      targets: {
        resolve: vi.fn(
          async () =>
            ({
              scope,
              binding: {
                tenantId: scope.tenantId,
                ownerPrincipalId: scope.principalId,
                applicationThreadId: "thread-1",
                backendConversationId: "backend-thread-1",
                backendInstanceId: "backend-1",
                connectionProfileId: "connection-1",
                executionEnvironmentId: "environment-1",
                createdAt: "2026-07-30T12:00:00.000Z",
              },
              workspace: {
                canonicalPath: "/workspace",
                summary: {
                  id: "workspace-1",
                  environmentId: "environment-1",
                  displayName: "Workspace",
                  displayPath: "/workspace",
                  availability: "available",
                  trustState: "trusted",
                  revision: 0,
                },
              },
              execution: {
                scope,
                environmentId: "environment-1",
                workspaceId: "workspace-1",
              },
              driver: {},
              opaqueBindingDetail: "opaque",
            }) as unknown as AcquireConversationActorInput,
        ),
      },
      bridge: {
        bind: (input: {
          onFailure?: (error: unknown) => void | Promise<void>;
        }) => {
          reportFailure = input.onFailure;
          return {
            ready: Promise.resolve(),
            publishAuthoritativeReplacement,
            release: vi.fn(async () => undefined),
          };
        },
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

    const runtime = await coordinator.acquire(scope, "thread-1");
    await reportFailure?.(new Error("incremental projection failed"));

    expect(publishAuthoritativeReplacement).toHaveBeenCalledOnce();
    runtime.release();
    await coordinator.close();
  });

  it("starts retention only when an unowned runtime settles as failed", async () => {
    vi.useFakeTimers();
    try {
      let canEvict = false;
      const actorRelease = vi.fn();
      const actor = {
        timeline: { runState: "running" },
        get canEvict() { return canEvict; },
        get canAutomaticallyEvict() { return canEvict; },
        automaticEviction: "requires_quiescence",
        subscribe: () => () => undefined,
        ensureProjectionCurrent: vi.fn(async () => undefined),
      } as unknown as ConversationActor;
      let summaryListener:
        | ((input: { event: { type: string; state?: string } }) => void)
        | undefined;
      const hub = {
        subscribeInternal: vi.fn(
          (
            listener: (input: {
              event: { type: string; state?: string };
            }) => void,
          ) => {
            summaryListener = listener;
            return { close: vi.fn() };
          },
        ),
        onSubscriberCountChanged: vi.fn(() => vi.fn()),
        subscriberCount: 0,
      };
      const onAuthoritativeSettled = vi.fn();
      const coordinator = new ThreadRuntimeCoordinator({
        actors: {
          acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
          runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
          runWithRuntimeRetired: passThroughActorRetirement,
          acquire: vi.fn(async () => ({
            actor,
            release: actorRelease,
          })),
        },
        targets: {
          resolve: vi.fn(
            async () =>
              ({
                scope,
                binding: {
                  tenantId: scope.tenantId,
                  ownerPrincipalId: scope.principalId,
                  applicationThreadId: "thread-1",
                  backendConversationId: "backend-thread-1",
                  backendInstanceId: "backend-1",
                  connectionProfileId: "connection-1",
                  executionEnvironmentId: "environment-1",
                  createdAt: "2026-07-30T12:00:00.000Z",
                },
                workspace: {
                  canonicalPath: "/workspace",
                  summary: {
                    id: "workspace-1",
                    environmentId: "environment-1",
                    displayName: "Workspace",
                    displayPath: "/workspace",
                    availability: "available",
                    trustState: "trusted",
                    revision: 0,
                  },
                },
                execution: {
                  scope,
                  environmentId: "environment-1",
                  workspaceId: "workspace-1",
                },
                driver: {},
                opaqueBindingDetail: "opaque",
              }) as unknown as AcquireConversationActorInput,
          ),
        },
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
        hubs: {
          acquire: () => ({ hub, release: vi.fn() }),
          release: vi.fn(),
        } as never,
        retentionMilliseconds: 10,
        onAuthoritativeSettled,
      });

      const runtime = await coordinator.acquire(scope, "thread-1");
      expect(summaryListener).toBeDefined();
      runtime.release();
      await vi.advanceTimersByTimeAsync(100);
      expect(actorRelease).not.toHaveBeenCalled();

      // A replacement snapshot that is already settled is also a settlement
      // observation; a running one is not.
      summaryListener!({
        event: { type: "snapshot", snapshot: { runState: "running" } },
      } as never);
      expect(onAuthoritativeSettled).not.toHaveBeenCalled();
      summaryListener!({
        event: { type: "snapshot", snapshot: { runState: "idle" } },
      } as never);
      expect(onAuthoritativeSettled).toHaveBeenCalledOnce();
      canEvict = true;
      summaryListener!({
        event: { type: "run_state", state: "failed" },
      });
      expect(onAuthoritativeSettled).toHaveBeenCalledTimes(2);
      expect(onAuthoritativeSettled).toHaveBeenCalledWith(scope, "thread-1");
      await vi.advanceTimersByTimeAsync(9);
      expect(actorRelease).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(actorRelease).toHaveBeenCalledOnce();

      await coordinator.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts pending establishment and shares prompt shutdown detachment", async () => {
    const target = new Promise<AcquireConversationActorInput>(() => undefined);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        acquire: vi.fn(),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
      },
      targets: { resolve: vi.fn(() => target) },
      bridge: {} as ConversationEventBridge,
      interactions: {} as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 0,
    });
    const acquisition = coordinator.acquire(scope, "thread-pending");
    await Promise.resolve();
    await expect(
      coordinator.publishApplicationIncrementalsIfLoaded(
        scope,
        "thread-pending",
        vi.fn(),
        vi.fn(),
      ),
    ).resolves.toBe(false);

    const firstClose = coordinator.closeForShutdown();
    expect(coordinator.closeForShutdown()).toBe(firstClose);
    await expect(firstClose).resolves.toBeUndefined();
    await expect(acquisition).rejects.toThrow("thread_runtime_shutdown");
  });

  it("unsubscribes a bridge-ready establishment before shutdown publications can escape", async () => {
    const bridgeReady = deferred<void>();
    const actorRelease = vi.fn();
    const bridgeDetach = vi.fn();
    const interactionDetach = vi.fn();
    const onThreadChanged = vi.fn(async () => undefined);
    let summaryListener:
      | ((input: { event: { type: "run_state"; state: "idle" } }) => void)
      | undefined;
    const summaryClose = vi.fn(() => {
      summaryListener = undefined;
    });
    const hub = {
      subscribeInternal: vi.fn((listener) => {
        summaryListener = listener;
        return { close: summaryClose };
      }),
      onSubscriberCountChanged: vi.fn(() => vi.fn()),
      subscriberCount: 0,
    };
    const bind = vi.fn(() => ({
      ready: bridgeReady.promise,
      publishAuthoritativeReplacement: vi.fn(),
      release: vi.fn(async () => undefined),
      detach: bridgeDetach,
    }));
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
        acquire: vi.fn(async () => ({
          actor: {
            timeline: { runState: "idle" },
            subscribe: () => () => undefined,
          } as unknown as ConversationActor,
          release: actorRelease,
        })),
      },
      targets: {
        resolve: vi.fn(async (_scope, threadId) => runtimeTarget(threadId)),
      },
      bridge: { bind } as unknown as ConversationEventBridge,
      interactions: {
        bind: () => ({
          release: vi.fn(async () => undefined),
          detach: interactionDetach,
        }),
      } as never,
      hubs: {
        acquire: () => ({ hub, release: vi.fn() }),
        release: vi.fn(),
      } as never,
      retentionMilliseconds: 0,
      onThreadChanged,
    });

    const acquisition = coordinator.acquire(scope, "thread-pending-ready");
    await vi.waitFor(() => expect(bind).toHaveBeenCalledOnce());
    await coordinator.closeForShutdown();
    await expect(acquisition).rejects.toThrow("thread_runtime_shutdown");

    summaryListener?.({ event: { type: "run_state", state: "idle" } });
    await Promise.resolve();

    expect(onThreadChanged).not.toHaveBeenCalled();
    expect(summaryClose).toHaveBeenCalledOnce();
    expect(bridgeDetach).toHaveBeenCalledOnce();
    expect(interactionDetach).toHaveBeenCalledOnce();
    expect(actorRelease).toHaveBeenCalledOnce();
  });

  it("releases the runtime borrow when the actor subscription throws", async () => {
    vi.useFakeTimers();
    try {
      const actorRelease = vi.fn();
      const actor = {
        timeline: { generation: "generation-1", runState: "running" },
        canEvict: true,
        get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
        automaticEviction: "requires_quiescence",
        closed: false,
        ensureProjectionCurrent: vi.fn(async () => undefined),
        subscribe: vi.fn(() => {
          throw new Error("subscribe failed");
        }),
        onClosed: vi.fn(() => () => undefined),
      } as unknown as ConversationActor;
      const coordinator = new ThreadRuntimeCoordinator({
        actors: {
          acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
          runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
          runWithRuntimeRetired: passThroughActorRetirement,
          acquire: vi.fn(async () => ({ actor, release: actorRelease })),
        },
        targets: {
          resolve: vi.fn(async (_scope, threadId) => runtimeTarget(threadId)),
        },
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
        retentionMilliseconds: 0,
      });

      await expect(
        coordinator.acquireAgentToolExecutionAuthority(scope, "thread-failure"),
      ).rejects.toThrow("subscribe failed");
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(actorRelease).toHaveBeenCalledOnce());
      await coordinator.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("unsubscribes and releases when the runtime changes during subscription", async () => {
    vi.useFakeTimers();
    try {
      const actorRelease = vi.fn();
      const unsubscribe = vi.fn();
      let generation = "generation-1";
      const actor = {
        get timeline() {
          return { generation, runState: "running" as const };
        },
        canEvict: true,
        get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
        automaticEviction: "requires_quiescence",
        closed: false,
        ensureProjectionCurrent: vi.fn(async () => undefined),
        subscribe: vi.fn(() => {
          generation = "generation-2";
          return unsubscribe;
        }),
        onClosed: vi.fn(() => vi.fn()),
      } as unknown as ConversationActor;
      const coordinator = new ThreadRuntimeCoordinator({
        actors: {
          acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
          runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
          runWithRuntimeRetired: passThroughActorRetirement,
          acquire: vi.fn(async () => ({ actor, release: actorRelease })),
        },
        targets: {
          resolve: vi.fn(async (_scope, threadId) => runtimeTarget(threadId)),
        },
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
        retentionMilliseconds: 0,
      });

      await expect(
        coordinator.acquireAgentToolExecutionAuthority(scope, "thread-recheck"),
      ).rejects.toThrow("agent_tool_execution_runtime_changed");
      expect(unsubscribe).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(actorRelease).toHaveBeenCalledOnce());
      await coordinator.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns false from a captured authority and aborts it when the actor closes", async () => {
    let closed = false;
    const closeListeners: Array<() => void> = [];
    const unsubscribe = vi.fn();
    const actorRelease = vi.fn();
    const replacementRelease = vi.fn();
    const actor = {
      timeline: { generation: "generation-1", runState: "running" },
      canEvict: false,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      get closed() {
        return closed;
      },
      ensureProjectionCurrent: vi.fn(async () => undefined),
      subscribe: vi.fn(() => unsubscribe),
      onClosed: vi.fn((listener: () => void) => {
        closeListeners.push(listener);
        return vi.fn();
      }),
    } as unknown as ConversationActor;
    const replacementActor = {
      timeline: { generation: "generation-2", runState: "idle" },
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      closed: false,
      ensureProjectionCurrent: vi.fn(async () => undefined),
      onClosed: vi.fn(() => () => undefined),
    } as unknown as ConversationActor;
    const acquireActor = vi
      .fn()
      .mockResolvedValueOnce({ actor, release: actorRelease })
      .mockResolvedValueOnce({
        actor: replacementActor,
        release: replacementRelease,
      });
    const bridgeRelease = vi.fn(async () => undefined);
    const interactionRelease = vi.fn(async () => undefined);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
        acquire: acquireActor,
      },
      targets: {
        resolve: vi.fn(async (_scope, threadId) => runtimeTarget(threadId)),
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
          release: interactionRelease,
        }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });

    const lease = await coordinator.acquireAgentToolExecutionAuthority(
      scope,
      "thread-closed-authority",
    );
    expect(lease).toBeDefined();
    closed = true;
    for (const listener of closeListeners) listener();

    expect(lease!.isCurrent()).toBe(false);
    expect(lease!.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(actorRelease).toHaveBeenCalledOnce());
    expect(bridgeRelease).toHaveBeenCalledOnce();
    expect(interactionRelease).toHaveBeenCalledOnce();
    lease!.release();
    const replacement = await coordinator.acquire(
      scope,
      "thread-closed-authority",
    );
    expect(replacement.actor).toBe(replacementActor);
    expect(acquireActor).toHaveBeenCalledTimes(2);
    replacement.release();
    await coordinator.close();
    expect(replacementRelease).toHaveBeenCalledOnce();
  });

  it("replaces a fenced running actor even while the thread hub remains subscribed", async () => {
    let replacementRequired = false;
    const firstRelease = vi.fn();
    const secondRelease = vi.fn();
    const firstActor = {
      timeline: { generation: "generation-1", runState: "running" },
      canEvict: false,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      closed: false,
      get replacementRequired() {
        return replacementRequired;
      },
      ensureProjectionCurrent: vi.fn(async () => {
        if (replacementRequired) {
          throw new Error("conversation_actor_handle_replacement_required");
        }
      }),
      onClosed: vi.fn(() => () => undefined),
    } as unknown as ConversationActor;
    const secondActor = {
      timeline: { generation: "generation-2", runState: "idle" },
      canEvict: true,
      get canAutomaticallyEvict(): boolean { return (this as unknown as { canEvict: boolean }).canEvict; },
      automaticEviction: "requires_quiescence",
      closed: false,
      replacementRequired: false,
      ensureProjectionCurrent: vi.fn(async () => undefined),
      onClosed: vi.fn(() => () => undefined),
    } as unknown as ConversationActor;
    const acquireActor = vi
      .fn()
      .mockResolvedValueOnce({ actor: firstActor, release: firstRelease })
      .mockResolvedValueOnce({ actor: secondActor, release: secondRelease });
    const firstBridgeRelease = vi.fn(async () => undefined);
    const secondBridgeRelease = vi.fn(async () => undefined);
    const firstInteractionRelease = vi.fn(async () => undefined);
    const secondInteractionRelease = vi.fn(async () => undefined);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
      captureUnprojectedGeneration: vi.fn(() => undefined),
        acquire: acquireActor,
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
      },
      targets: {
        resolve: vi.fn(async (_scope, threadId) => runtimeTarget(threadId)),
      },
      bridge: {
        bind: vi
          .fn()
          .mockReturnValueOnce({
            ready: Promise.resolve(),
            publishAuthoritativeReplacement: vi.fn(),
            release: firstBridgeRelease,
          })
          .mockReturnValueOnce({
            ready: Promise.resolve(),
            publishAuthoritativeReplacement: vi.fn(),
            release: secondBridgeRelease,
          }),
      } as unknown as ConversationEventBridge,
      interactions: {
        bind: vi
          .fn()
          .mockReturnValueOnce({
            publishPending: vi.fn(),
            release: firstInteractionRelease,
          })
          .mockReturnValueOnce({
            publishPending: vi.fn(),
            release: secondInteractionRelease,
          }),
      } as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });

    const first = await coordinator.acquire(scope, "thread-fenced-running");
    const subscribedHub = first.hub;
    const subscription = subscribedHub.subscribe(() => undefined);
    first.release();
    replacementRequired = true;

    const reopened = await coordinator.acquire(scope, "thread-fenced-running");

    expect(reopened.actor).toBe(secondActor);
    expect(reopened.hub).toBe(subscribedHub);
    expect(acquireActor).toHaveBeenCalledTimes(2);
    expect(firstRelease).toHaveBeenCalledOnce();
    expect(firstBridgeRelease).toHaveBeenCalledOnce();
    expect(firstInteractionRelease).toHaveBeenCalledOnce();

    subscription.close();
    reopened.release();
    await coordinator.close();
    expect(secondRelease).toHaveBeenCalledOnce();
    expect(secondBridgeRelease).toHaveBeenCalledOnce();
    expect(secondInteractionRelease).toHaveBeenCalledOnce();
  });
});


describe("loaded sidebar background work", () => {
  it("publishes live count transitions without changing input readiness, and clears on retirement", async () => {
    const timeline = {
      generation: "background-generation",
      runState: "idle" as const,
      backgroundActivity: { state: "known" as const, agents: 2, commands: 1, other: 0 },
    };
    let projectionRecoveryRequired = false;
    const actor = {
      get projectionRecoveryRequired() { return projectionRecoveryRequired; },
      timeline, canEvict: true, closed: false, replacementSafe: true,
      ensureProjectionCurrent: vi.fn(async () => undefined),
      subscribe: () => () => undefined,
      closeIfIdle: vi.fn(async () => true),
    } as unknown as ConversationActor;
    const observed: unknown[] = [];
    const hubs = new ScopedThreadEventHubRegistry();
    const hub = hubs.thread(scope, "background-thread");
    let summaryListener!: (event: ThreadEventEnvelope) => void;
    vi.spyOn(hub, "subscribeInternal").mockImplementation((listener) => {
      summaryListener = listener;
      return { watermark: 0, replay: [], close: vi.fn() };
    });
    const { coordinator } = resetCoordinator([actor], 60_000, runtimeTarget,
      hubs, Promise.resolve(), async (eventScope, threadId) => {
        expect(eventScope).toEqual(scope);
        observed.push(await coordinator.captureLoadedState(eventScope, threadId));
      });
    const runtime = await coordinator.acquire(scope, "background-thread");
    await vi.waitFor(() => expect(observed).toEqual([
      { runState: "idle", backgroundWork: { agents: 2, commands: 1, other: 0 } },
    ]));
    for (const counts of [
      { agents: 1, commands: 3, other: 0 },
      { agents: 0, commands: 0, other: 0 },
      { agents: 0, commands: 1, other: 0 },
    ]) {
      timeline.backgroundActivity = { state: "known", ...counts };
      summaryListener({ event: { type: "background_activity_changed", generation: timeline.generation,
        activity: timeline.backgroundActivity } } as ThreadEventEnvelope);
      await vi.waitFor(() => expect(observed.at(-1)).toEqual({ runState: "idle",
        ...(counts.agents + counts.commands > 0 ? { backgroundWork: counts } : {}),
      }));
    }
    projectionRecoveryRequired = true;
    summaryListener({ event: { type: "notice", generation: timeline.generation,
      notice: { id: "recovery-failure", tone: "error", message: { text: "Synchronization failed" }, createdAt: "2026-08-04T00:00:00.000Z" },
    } } as ThreadEventEnvelope);
    await vi.waitFor(() => expect(observed.at(-1)).toEqual({ runState: "idle" }));
    projectionRecoveryRequired = false;
    summaryListener({ event: { type: "snapshot", generation: timeline.generation,
      snapshot: { runState: "idle" },
    } } as ThreadEventEnvelope);
    await vi.waitFor(() => expect(observed.at(-1)).toEqual({ runState: "idle", backgroundWork: { agents: 0, commands: 1, other: 0 } }));
    runtime.release();
    await coordinator.runWithRuntimeRetired(scope, "background-thread", async () => undefined);
    await vi.waitFor(() => expect(observed.at(-1)).toBeUndefined());
    expect(observed).toHaveLength(7);
    await coordinator.close();
  });

  it("publishes replacement counts and ignores a retired generation's late close notification", async () => {
    let oldClosed!: () => void;
    const first = resettableActor({ generation: "generation-background-old", canEvict: false });
    const second = resettableActor({ generation: "generation-background-new", canEvict: false });
    Object.defineProperty(first.actor, "timeline", { get: () => ({
      generation: "generation-background-old", runState: "idle",
      backgroundActivity: { state: "known", agents: 4, commands: 0, other: 0 },
    }) });
    Object.defineProperty(second.actor, "timeline", { get: () => ({
      generation: "generation-background-new", runState: "idle",
      backgroundActivity: { state: "known", agents: 1, commands: 2, other: 0 },
    }) });
    vi.mocked(first.actor.onClosed).mockImplementation((callback) => { oldClosed = callback; return () => undefined; });
    const observed: unknown[] = [];
    const { coordinator } = resetCoordinator([first.actor, second.actor], 60_000, runtimeTarget,
      new ScopedThreadEventHubRegistry(), Promise.resolve(), async (eventScope, threadId) => {
        observed.push(await coordinator.captureLoadedState(eventScope, threadId));
      });
    const runtime = await coordinator.acquire(scope, "replacement-background-thread");
    const evidence = await coordinator.captureLoadedRuntime(scope, "replacement-background-thread");
    await coordinator.forceResetLoadedRuntime(scope, "replacement-background-thread", evidence!);
    const current = { runState: "idle", backgroundWork: { agents: 1, commands: 2, other: 0 } };
    await vi.waitFor(() => expect(observed.at(-1)).toEqual(current));
    expect(observed).toContainEqual(undefined);
    oldClosed();
    expect(await coordinator.captureLoadedState(scope, "replacement-background-thread")).toEqual(current);
    expect(observed.at(-1)).toEqual(current);
    runtime.release();
    await coordinator.close();
  });

  it("fails closed for unknown, absent, disconnected, reconciling, closed, obsolete and wrong-scope activity", async () => {
    const timeline: { generation: string; runState: NormalizedThreadSnapshot["runState"];
      backgroundActivity?: { state: "known" | "unknown"; agents: number; commands: number; other: number } } = {
      generation: "background-generation", runState: "idle",
      backgroundActivity: { state: "known", agents: 1, commands: 2, other: 0 },
    };
    const state = { closed: false, replacementRequired: false };
    const actor = {
      timeline, canEvict: false,
      get closed() { return state.closed; },
      get replacementRequired() { return state.replacementRequired; },
      ensureProjectionCurrent: vi.fn(async () => undefined), subscribe: () => () => undefined,
    } as unknown as ConversationActor;
    const { coordinator } = resetCoordinator([actor]);
    const runtime = await coordinator.acquire(scope, "background-thread");
    for (const wrongScope of [ { ...scope, principalId: "other" }, { ...scope, tenantId: "other" } ]) {
      expect(await coordinator.captureLoadedState(wrongScope, "background-thread")).toBeUndefined();
    }
    expect(await coordinator.captureLoadedState(scope, "unloaded-thread")).toBeUndefined();
    timeline.backgroundActivity!.state = "unknown";
    expect(await coordinator.captureLoadedState(scope, "background-thread")).toEqual({ runState: "idle" });
    timeline.backgroundActivity!.state = "known";
    for (const runState of ["disconnected", "reconciling"] as const) {
      timeline.runState = runState;
      expect(await coordinator.captureLoadedState(scope, "background-thread")).toEqual({ runState });
    }
    timeline.runState = "idle";
    state.replacementRequired = true;
    expect(await coordinator.captureLoadedState(scope, "background-thread")).toEqual({ runState: "idle" });
    state.replacementRequired = false;
    timeline.backgroundActivity = undefined;
    expect(await coordinator.captureLoadedState(scope, "background-thread")).toEqual({ runState: "idle" });
    state.closed = true;
    expect(await coordinator.captureLoadedState(scope, "background-thread")).toBeUndefined();
    runtime.release();
    await coordinator.close();
  });
});

describe("runtime observation for atomic commits", () => {
  it("commits with each runtime observed in the same turn and keeps loaded runtimes loaded", async () => {
    const loaded = resettableActor({ generation: "generation-1", canEvict: true });
    const { coordinator, actorRelease } = resetCoordinator([loaded.actor]);
    (await coordinator.acquire(scope, "thread-loaded")).release();

    const observed = await coordinator.commitWithRuntimesObserved(
      scope,
      ["thread-loaded", "thread-absent", "thread-loaded"],
      (runtimes) => new Map(runtimes),
    );
    expect(observed).toEqual(new Map([["thread-loaded", { kind: "loaded", runState: "idle", retirable: true }]]));
    expect(loaded.close).not.toHaveBeenCalled();
    expect(actorRelease[0]).not.toHaveBeenCalled();
    const again = await coordinator.acquire(scope, "thread-loaded");
    expect(again.actor).toBe(loaded.actor);
    again.release();
    await coordinator.close();
  });

  it("settles maintenance before observing, so a turn that starts meanwhile is seen at commit", async () => {
    const state: { generation: string; runState: "idle" | "running"; canEvict: boolean } = {
      generation: "generation-1", runState: "idle", canEvict: true,
    };
    const loaded = resettableActor(state);
    const { coordinator } = resetCoordinator([loaded.actor]);
    (await coordinator.acquire(scope, "thread-loaded")).release();
    const gate = deferred<void>();
    let maintained = false;
    const maintenance = coordinator.runWithRuntimeRetired(scope, "thread-maintained", async () => {
      maintained = true;
      await gate.promise;
    });
    await vi.waitFor(() => expect(maintained).toBe(true));

    const commit = vi.fn((runtimes: ReadonlyMap<string, ThreadRuntimeObservation>) => runtimes.get("thread-loaded"));
    const committing = coordinator.commitWithRuntimesObserved(scope, ["thread-loaded", "thread-maintained"], commit);
    await new Promise((resolve) => setImmediate(resolve));
    expect(commit).not.toHaveBeenCalled();
    state.runState = "running";
    gate.resolve();
    await maintenance;

    await expect(committing).resolves.toMatchObject({ kind: "loaded", runState: "running" });
    expect(commit).toHaveBeenCalledOnce();
    expect(loaded.close).not.toHaveBeenCalled();
    await coordinator.close();
  });

  it("reports a runtime that is still being established", async () => {
    const target = deferred<AcquireConversationActorInput>();
    const resolve = vi.fn(() => target.promise);
    const coordinator = new ThreadRuntimeCoordinator({
      actors: {
        acquireExistingControl: vi.fn(() => undefined),
        captureUnprojectedGeneration: vi.fn(() => undefined),
        acquire: vi.fn(),
        runWithRuntimesStopped: async () => { throw new Error("unexpected_explicit_runtime_stop"); },
        runWithRuntimeRetired: passThroughActorRetirement,
      },
      targets: { resolve } as never,
      bridge: {} as never,
      interactions: {} as never,
      hubs: new ScopedThreadEventHubRegistry(),
      retentionMilliseconds: 60_000,
    });
    const establishing = coordinator.acquire(scope, "thread-establishing");
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());

    expect(coordinator.observeRuntimes(scope, ["thread-establishing"]))
      .toEqual(new Map([["thread-establishing", { kind: "establishing" }]]));
    await expect(coordinator.commitWithRuntimesObserved(scope, ["thread-establishing"], (runtimes) => runtimes.get("thread-establishing")))
      .resolves.toEqual({ kind: "establishing" });
    await coordinator.runWithRuntimeRetired(scope, "thread-establishing", async () => undefined);
    await expect(establishing).rejects.toThrow("thread_runtime_maintenance");
    await coordinator.close();
  });

  it("refuses to commit past a retirement that could not be proven", async () => {
    const failure = new Error("maintenance close failed");
    const unproven = resettableActor({ generation: "generation-1", canEvict: true, closeFailure: failure });
    const { coordinator } = resetCoordinator([unproven.actor]);
    const acquired = await coordinator.acquire(scope, "thread-unproven");
    await expect(coordinator.runWithRuntimeRetired(scope, "thread-unproven", async () => undefined))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);

    const commit = vi.fn();
    await expect(coordinator.commitWithRuntimesObserved(scope, ["thread-unproven"], commit))
      .rejects.toBeInstanceOf(ThreadRuntimeRetirementUnprovenError);
    expect(commit).not.toHaveBeenCalled();
    acquired.release();
    await coordinator.close();
  });
});
