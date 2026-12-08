import { settleOperation, settlementCapabilityRevision } from "../../src/server/conversations/thread-settlement-capability.js";
import { describe, expect, it, vi } from "vitest";
import type {
  NormalizedThreadEvent,
  NormalizedThreadSnapshot,
} from "../../src/shared/protocol/conversation.js";
import { ThreadEventHub } from "../../src/server/events/thread-event-hub.js";
import { ThreadSnapshotPublisher } from "../../src/server/events/thread-snapshot-publisher.js";
import { ThreadRuntimeRestoreFailedError } from "../../src/server/events/thread-runtime-coordinator.js";

const scope = { tenantId: "tenant-1", principalId: "principal-1" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function snapshot(title = "Thread"): NormalizedThreadSnapshot {
  return {
    executionWorkspace: { kind: "direct" },
    forkSource: {
      selectedCompletedTurn: {
        available: false,
        unavailableReason: { text: "Forking is unavailable in this fixture." },
      },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: {
          text: "Latest provider snapshot forking is unavailable in this fixture.",
        },
      },
    },
    summariesByTurnId: {},
    forksByTurnId: {},
    thread: {
      id: "thread-1",
      workspaceId: "workspace-1",
      targetId: "target-1",
      title: { text: title },
      backend: { label: { text: "Pi" }, brand: "pi" },
      backingState: "bound",
      inventoryState: "active",
      inventoryRevision: 0,
      threadRevision: 0,
      runState: "idle",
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
      text: "",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 0,
    },
    stashes: [],
    composerCommands: [],
    agentTools: {
      policySet: null,
      runtimeAvailability: { availability: "available" },
      enabled: false,
      resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
      groups: [],
      presentation: { surface: "native", mode: "individual" },
      presentationOptions: [
        { surface: "native", modes: ["progressive", "individual"] },
        { surface: "cli", modes: ["progressive", "individual"] },
      ],
      revision: 0,
    },
    orderedTurnIds: [],
    turnsById: {},
    itemsById: {},
    history: { hasOlder: false },
    runState: "idle",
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
      revision: "capabilities-1",
      backend: { label: { text: "Backend" } },
      interactionMode: "interactive",
      runState: "idle",
      operations: [],
      deliveryModes: [],
      settings: [],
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
    settings: { revision: 0, values: [] },
    providerFeatures: [],
    usage: {},
    interactions: [],
    attention: { automationContexts: [] },
  };
}

function applicationState(
  value: NormalizedThreadSnapshot,
): Extract<
  NormalizedThreadEvent,
  { readonly type: "application_state_changed" }
>["state"] {
  const {
    backendSessionId: _backendSessionId,
    orderedTurnIds: _orderedTurnIds,
    turnsById: _turnsById,
    itemsById: _itemsById,
    summariesByTurnId: _summariesByTurnId,
    forksByTurnId: _forksByTurnId,
    history: _history,
    runState: _runState,
    activeTurnId: _activeTurnId,
    usage: _usage,
    ...state
  } = value;
  return state;
}

function retainedPolicyFixture(initial: NormalizedThreadSnapshot) {
  const hub = new ThreadEventHub();
  hub.publish({ type: "snapshot", generation: "generation-1", snapshot: initial });
  const received = vi.fn();
  const subscription = hub.subscribe(received);
  const agentToolPolicy = vi.fn(async (_scope: unknown, _threadId: string) => initial.agentTools);
  const workspace = vi.fn((): NormalizedThreadSnapshot["workspace"] => initial.workspace);
  const replyViewPreference = vi.fn(() => initial.thread.replyViewPreference);
  const settleAvailable = vi.fn((): boolean | undefined => undefined);
  const retainedOverlay = vi.fn(async (eventScope: unknown, threadId: string) => ({
    agentTools: await agentToolPolicy(eventScope, threadId),
    workspace: workspace(),
    replyViewPreference: replyViewPreference(),
    settleAvailable: settleAvailable(),
  }));
  const acquire = vi.fn<() => { release(): void }>(() => {
    throw new Error("policy publication must not reopen the provider");
  });
  const release = vi.fn();
  const publisher = new ThreadSnapshotPublisher(
    { getTarget: vi.fn(() => ({ backingState: "bound" })) } as never,
    { retainedOverlay } as never,
    {
      publishApplicationIncrementalsIfLoaded: vi.fn(async () => false),
      acquire,
      quiet: vi.fn(() => ({ hub, release })),
    } as never,
  );
  return { hub, received, subscription, agentToolPolicy, workspace, replyViewPreference, settleAvailable, acquire, release, publisher };
}

describe("ThreadSnapshotPublisher", () => {
  function changedPublicationFixture() {
    const capture = vi.fn(async () => snapshot());
    const application = vi.fn(async (_scope: typeof scope, _threadId: string) => undefined);
    const publish = vi.fn(() => true);
    const publisher = new ThreadSnapshotPublisher(
      { getTarget: vi.fn(() => ({ backingState: "unbound" })) } as never,
      { snapshot: capture } as never,
      { quiet: () => ({ hub: {}, publishIfUnowned: publish, release() {} }) } as never,
      application,
    );
    return { publisher, capture, application, publish };
  }

  it("does no work for unchanged completion replay after each successful publication", async () => {
    const { publisher, capture, application, publish } = changedPublicationFixture();
    for (let completed = 0; completed < 3; completed += 1) {
      await publisher.publishChanged(scope, "thread-1", true);
    }
    expect(capture).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(application).toHaveBeenCalledTimes(3);
    for (let replay = 0; replay < 20; replay += 1) {
      for (let completed = 0; completed < 3; completed += 1) {
        await publisher.publishChanged(scope, "thread-1", false);
      }
    }
    expect(capture).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(application).toHaveBeenCalledTimes(3);
    // A meaningful enrichment admits one additional authoritative capture.
    await publisher.publishChanged(scope, "thread-1", true);
    expect(capture).toHaveBeenCalledTimes(4);
    await publisher.close();
  });

  it("retries only unfinished completion publication phases in the same scope", async () => {
    const { publisher, capture, application, publish } = changedPublicationFixture();
    capture.mockRejectedValueOnce(new Error("capture unavailable"));
    await expect(publisher.publishChanged(scope, "thread-1", true)).rejects.toThrow("capture unavailable");
    await publisher.publishChanged({ ...scope, principalId: "other" }, "thread-1", false);
    expect(capture).toHaveBeenCalledOnce();
    application.mockRejectedValueOnce(new Error("application unavailable"));
    await expect(publisher.publishChanged(scope, "thread-1", false)).rejects.toThrow("application unavailable");
    expect(capture).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledOnce();
    await publisher.publishChanged(scope, "thread-1", false);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(application).toHaveBeenCalledTimes(2);
    await publisher.publishChanged(scope, "thread-1", false);
    expect(application).toHaveBeenCalledTimes(2);
    await publisher.close();
  });

  it("orders concurrent completion changes and retains a newer failure after an older success", async () => {
    const { publisher, capture, application } = changedPublicationFixture();
    const entered = deferred<void>(), release = deferred<void>();
    application.mockImplementationOnce(async () => { entered.resolve(); await release.promise; });
    application.mockRejectedValueOnce(new Error("newer publication failed"));
    const first = publisher.publishChanged(scope, "thread-1", true);
    await entered.promise;
    const next = publisher.publishChanged(scope, "thread-1", true);
    const replay = publisher.publishChanged(scope, "thread-1", false);
    expect(capture).toHaveBeenCalledOnce();
    release.resolve();
    await first;
    await expect(next).rejects.toThrow("newer publication failed");
    await expect(replay).rejects.toThrow("newer publication failed");
    await publisher.publishChanged(scope, "thread-1", false);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(application).toHaveBeenCalledTimes(3);
    await publisher.close();
  });

  it("drains admitted and predecessor-blocked completion publications before closing", async () => {
    const { publisher, capture, application } = changedPublicationFixture();
    const entered = deferred<void>(), release = deferred<void>();
    application.mockImplementationOnce(async () => { entered.resolve(); await release.promise; });
    const first = publisher.publishChanged(scope, "thread-1", true);
    await entered.promise;
    const next = publisher.publishChanged(scope, "thread-1", true);
    let closed = false;
    const closing = publisher.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve();
    await Promise.all([first, next, closing]);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(application).toHaveBeenCalledTimes(2);
    await expect(publisher.publishChanged(scope, "thread-1", true)).rejects.toThrow("closed");
  });

  it.each(["created", "acknowledged"] as const)("orders %s attention with restored disconnected state when execution attach fails", async (transition) => {
    const completion = {
      automationContexts: [],
      unseenCompletion: {
        operationId: "completion-operation",
        completedAt: "2026-10-02T16:54:42.808Z",
      },
    };
    const archived = snapshot();
    archived.thread.inventoryState = "archived";
    archived.attention = transition === "created" ? { automationContexts: [] } : completion;
    const restored = snapshot();
    restored.attention = transition === "created" ? completion : { automationContexts: [] };
    restored.runState = "disconnected";
    restored.thread.runState = "disconnected";
    restored.capabilities.runState = "disconnected";
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "archived", snapshot: archived });
    const subscriber = hub.subscribe(() => undefined);
    const previousGate = deferred<void>();
    const previousPublication = hub.serializeApplicationPublication(async () => {
      await previousGate.promise;
      hub.publish({ type: "snapshot", generation: "archived", snapshot: archived });
    });
    const restoreFailed = deferred<void>();
    const disconnectedSnapshot = vi.fn(async () => restored);
    const snapshotWithProvider = vi.fn(() => { throw new Error("must not retry provider attach"); });
    const release = vi.fn();
    const publisher = new ThreadSnapshotPublisher(
      { getTarget: () => ({ backingState: "bound" }) } as never,
      { disconnectedSnapshot, snapshot: snapshotWithProvider } as never,
      {
        publishApplicationIncrementalsIfLoaded: async () => { throw new ThreadRuntimeRestoreFailedError(new Error("provider unavailable")); },
        quiet: () => {
          restoreFailed.resolve();
          return {
            hub, release,
            publishIfUnowned: (value: NormalizedThreadSnapshot) => hub.publish({ type: "snapshot", generation: "disconnected", snapshot: value }),
          };
        },
      } as never,
    );
    try {
      const publishing = publisher.publish(scope, "thread-1");
      await restoreFailed.promise;
      // The failed-restore baseline must wait for earlier hub publications
      // before capturing durable state, just like an attached replacement.
      expect(disconnectedSnapshot).not.toHaveBeenCalled();
      previousGate.resolve();
      await previousPublication;
      await publishing;
      expect(hub.snapshot?.thread.inventoryState).toBe("active");
      expect(hub.snapshot?.runState).toBe("disconnected");
      expect(hub.currentCheckpoint()?.snapshot.attention).toEqual(restored.attention);
      expect(disconnectedSnapshot).toHaveBeenCalledWith(scope, "thread-1");
      expect(snapshotWithProvider).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      previousGate.resolve();
      await previousPublication;
      subscriber.close();
      await publisher.close();
    }
  });

  it("publishes every changed application summary after a batch", async () => {
    const onThreadChanged = vi.fn(async () => undefined);
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "unbound" })),
      } as never,
      { snapshot: vi.fn(async () => snapshot()) } as never,
      {
        quiet: vi.fn(() => ({
          hub: {},
          publishIfUnowned: vi.fn(() => true),
          release: vi.fn(),
        })),
      } as never,
      onThreadChanged,
    );

    await publisher.publishMany(scope, ["thread-1", "thread-2"]);

    expect(onThreadChanged.mock.calls).toEqual([
      [scope, "thread-1"],
      [scope, "thread-2"],
    ]);
  });

  it("publishes Saved Agent origin availability as application state", () => {
    const current = snapshot();
    const captured = applicationState({
      ...current,
      createdWithAgent: {
        id: "11111111-1111-4111-8111-111111111111",
        revision: 3,
        name: { text: "Careful Agent" },
        available: false,
      },
    });

    expect(
      ThreadSnapshotPublisher.applicationChangeIncrementals(
        "generation-1",
        current,
        captured,
      ),
    ).toEqual([
      {
        type: "application_state_changed",
        generation: "generation-1",
        state: captured,
      },
    ]);
  });

  it("publishes dormant bound inventory only to the application summary", async () => {
    const publishApplicationIncrementalsIfLoaded = vi.fn(async () => false);
    const acquire = vi.fn(() => {
      throw new Error("dormant backend must not be acquired");
    });
    const quietRelease = vi.fn();
    const onThreadChanged = vi.fn();
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "bound" })),
      } as never,
      { snapshot: vi.fn() } as never,
      {
        publishApplicationIncrementalsIfLoaded,
        acquire,
        quiet: vi.fn(() => ({
          hub: { subscriberCount: 0, snapshot: snapshot() },
          release: quietRelease,
        })),
      } as never,
      onThreadChanged,
    );

    await publisher.publish(scope, "thread-1");

    expect(publishApplicationIncrementalsIfLoaded).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
    expect(quietRelease).toHaveBeenCalledOnce();
    expect(onThreadChanged).toHaveBeenCalledOnce();
  });

  it("does not attach a dormant bound provider for an application overlay", async () => {
    const acquire = vi.fn();
    const capture = vi.fn();
    const retainedOverlay = vi.fn();
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "bound" })),
      } as never,
      { snapshot: capture, retainedOverlay } as never,
      {
        publishApplicationIncrementalsIfLoaded: vi.fn(async () => false),
        acquire,
        quiet: vi.fn(() => ({
          hub: { subscriberCount: 0, snapshot: snapshot() },
          release: vi.fn(),
        })),
      } as never,
    );

    await publisher.publish(scope, "thread-1");

    expect(acquire).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(retainedOverlay).not.toHaveBeenCalled();
  });

  it.each([true, false])("reattaches after changing launch settings only for a viewed thread (%s)", async (viewed) => {
    const fixture = retainedPolicyFixture(snapshot());
    if (!viewed) fixture.subscription.close();
    const releaseRuntime = vi.fn();
    fixture.acquire.mockReturnValue({ release: releaseRuntime });

    await fixture.publisher.publish(scope, "thread-1", { reattachViewedThread: true });

    expect(fixture.acquire).toHaveBeenCalledTimes(viewed ? 1 : 0);
    expect(releaseRuntime).toHaveBeenCalledTimes(viewed ? 1 : 0);
    expect(fixture.agentToolPolicy).not.toHaveBeenCalled();
    fixture.subscription.close();
    await fixture.publisher.close();
  });

  it("refreshes a retained automation anchor's Settle action without opening its provider", async () => {
    const initial = snapshot();
    initial.capabilities.revision = settlementCapabilityRevision(initial.capabilities.revision, false);
    initial.capabilities.operations.push(settleOperation(false));
    const fixture = retainedPolicyFixture(initial);
    try {
      fixture.settleAvailable.mockReturnValue(true);
      await fixture.publisher.publish(scope, "thread-1");
      expect(fixture.hub.snapshot?.capabilities.operations).toContainEqual(settleOperation(true));
      expect(fixture.hub.snapshot?.capabilities.revision).not.toBe(initial.capabilities.revision);
      expect(fixture.received.mock.calls.map(([message]) => message.event.type)).toEqual(["capabilities_changed"]);
      expect(fixture.acquire).not.toHaveBeenCalled();
    } finally { fixture.subscription.close(); await fixture.publisher.close(); }
  });

  it("refreshes dormant tool eligibility at the same saved revision without reopening the provider", async () => {
    const initial = snapshot();
    const fixture = retainedPolicyFixture(initial);
    const unavailable = { ...initial.agentTools, runtimeAvailability: {
      availability: "unavailable" as const, reason: { text: "Execution host disconnected." },
    } };
    fixture.agentToolPolicy.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(initial.agentTools);
    await fixture.publisher.publish(scope, "thread-1");
    expect(fixture.hub.snapshot?.agentTools).toEqual(unavailable);
    await fixture.publisher.publish(scope, "thread-1");
    expect(fixture.hub.snapshot?.agentTools).toEqual(initial.agentTools);
    expect(fixture.received.mock.calls.map(([event]) => event.event.type)).toEqual(["application_state_changed", "application_state_changed"]);
    expect(fixture.acquire).not.toHaveBeenCalled();
    fixture.subscription.close(); await fixture.publisher.close();
  });

  it("publishes a dormant archived thread's reply view and reset without reopening the provider", async () => {
    const initial = snapshot();
    initial.thread.inventoryState = "archived";
    const fixture = retainedPolicyFixture(initial);
    const summary = { view: "summary", revision: 1 } as const;
    const inherited = { view: "default", revision: 2 } as const;
    fixture.replyViewPreference.mockReturnValueOnce(summary).mockReturnValueOnce(inherited);
    await fixture.publisher.publish(scope, "thread-1");
    expect(fixture.hub.snapshot?.thread.replyViewPreference).toEqual(summary);
    await fixture.publisher.publish(scope, "thread-1");
    expect(fixture.hub.snapshot?.thread.replyViewPreference).toEqual(inherited);
    expect(fixture.received.mock.calls.map(([envelope]) => envelope.event.type)).toEqual([
      "application_state_changed", "application_state_changed",
    ]);
    expect(fixture.acquire).not.toHaveBeenCalled();
    fixture.subscription.close();
    await fixture.publisher.close();
  });

  it("does not replace newer runtime eligibility with an older equal-revision overlay capture", async () => {
    const initial = snapshot();
    const fixture = retainedPolicyFixture(initial);
    const captured = deferred<NormalizedThreadSnapshot["agentTools"]>();
    fixture.agentToolPolicy.mockImplementationOnce(() => captured.promise);
    const publication = fixture.publisher.publish(scope, "thread-1");
    await vi.waitFor(() => expect(fixture.agentToolPolicy).toHaveBeenCalledOnce());
    const agentTools = { ...initial.agentTools, runtimeAvailability: {
      availability: "unavailable" as const, reason: { text: "Newer unavailable evidence." },
    } };
    fixture.hub.publish({ type: "application_state_changed", generation: "generation-1",
      state: { ...applicationState(initial), agentTools } });
    fixture.received.mockClear();
    captured.resolve(initial.agentTools); await publication;
    expect(fixture.hub.snapshot?.agentTools).toEqual(agentTools);
    expect(fixture.received).not.toHaveBeenCalled();
    expect(fixture.acquire).not.toHaveBeenCalled();
    fixture.subscription.close(); await fixture.publisher.close();
  });

  it.each(["idle", "stopped", "archived"] as const)(
    "publishes successive tool policy revisions to a retained %s thread without reopening its provider",
    async (state) => {
      const initial = snapshot();
      if (state === "stopped") {
        initial.runState = "disconnected";
        initial.thread.runState = "disconnected";
        initial.capabilities.runState = "disconnected";
      }
      if (state === "archived") initial.thread.inventoryState = "archived";
      const fixture = retainedPolicyFixture(initial);
      const enabled = { ...initial.agentTools, enabled: true, revision: 1 };
      const revised = { ...enabled, resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false }, revision: 2 };
      fixture.agentToolPolicy.mockResolvedValueOnce(enabled).mockResolvedValueOnce(revised);

      await fixture.publisher.publish(scope, "thread-1");
      expect(fixture.hub.snapshot).toEqual({ ...initial, agentTools: enabled });
      await fixture.publisher.publish(scope, "thread-1");
      expect(fixture.hub.snapshot).toEqual({ ...initial, agentTools: revised });

      expect(fixture.agentToolPolicy).toHaveBeenNthCalledWith(1, scope, "thread-1");
      expect(fixture.received.mock.calls.map(([envelope]) => envelope.event.type))
        .toEqual(["application_state_changed", "application_state_changed"]);
      expect(fixture.acquire).not.toHaveBeenCalled();
      expect(fixture.release).toHaveBeenCalledTimes(2);
      fixture.subscription.close();
      await fixture.publisher.close();
    },
  );

  it.each(["idle", "stopped"] as const)(
    "publishes a changed project to a retained %s thread without reopening its provider",
    async (state) => {
      const initial = snapshot();
      if (state === "stopped") {
        initial.runState = "disconnected";
        initial.thread.runState = "disconnected";
        initial.capabilities.runState = "disconnected";
      }
      const fixture = retainedPolicyFixture(initial);
      const moved = { ...initial.workspace, projectId: "project-2" };
      fixture.workspace.mockReturnValue(moved);

      await fixture.publisher.publish(scope, "thread-1");
      expect(fixture.hub.snapshot).toEqual({ ...initial, workspace: moved });
      expect(fixture.received).toHaveBeenLastCalledWith(expect.objectContaining({
        event: expect.objectContaining({ type: "application_state_changed", generation: "generation-1" }),
      }));
      // An unchanged location publishes nothing.
      fixture.received.mockClear();
      await fixture.publisher.publish(scope, "thread-1");
      expect(fixture.received).not.toHaveBeenCalled();
      expect(fixture.acquire).not.toHaveBeenCalled();
      fixture.subscription.close();
      await fixture.publisher.close();
    },
  );

  it("merges a captured tool policy into the latest retained generation and state", async () => {
    const initial = snapshot();
    const fixture = retainedPolicyFixture(initial);
    const policy = deferred<NormalizedThreadSnapshot["agentTools"]>();
    fixture.agentToolPolicy.mockImplementationOnce(() => policy.promise);
    const publication = fixture.publisher.publish(scope, "thread-1");
    await vi.waitFor(() => expect(fixture.agentToolPolicy).toHaveBeenCalledOnce());

    const current: NormalizedThreadSnapshot = {
      ...initial,
      thread: { ...initial.thread, title: { text: "Renamed while reading" }, threadRevision: 1, runState: "running" },
      draft: { ...initial.draft, text: "newer draft", revision: 1 },
      runState: "running",
      activeTurnId: "turn-2",
      orderedTurnIds: ["turn-2"],
      turnsById: {
        "turn-2": {
          id: "turn-2", revision: 1, status: "in_progress",
          orderedItemIds: ["item-2"],
        },
      },
      itemsById: {
        "item-2": {
          id: "item-2", turnId: "turn-2", revision: 1,
          kind: "assistant_message", status: "streaming",
          markdown: { text: "Working on the next turn" },
        },
      },
      forksByTurnId: {
        "turn-2": {
          sourceTurnId: "turn-2", expectedTurnRevision: 1, available: false,
          unavailableReason: { text: "Only a successfully completed turn can be forked." },
        },
      },
      history: { hasOlder: true, olderCursor: "older-history" },
      capabilities: { ...initial.capabilities, revision: "capabilities-2", runState: "running" },
    };
    fixture.hub.publish({ type: "snapshot", generation: "generation-2", snapshot: current });
    const enabled = { ...initial.agentTools, enabled: true, revision: 1 };
    policy.resolve(enabled);
    await publication;

    expect(fixture.hub.snapshot).toEqual({ ...current, agentTools: enabled });
    expect(fixture.received).toHaveBeenLastCalledWith(expect.objectContaining({
      event: expect.objectContaining({ type: "application_state_changed", generation: "generation-2" }),
    }));
    expect(fixture.acquire).not.toHaveBeenCalled();
    fixture.subscription.close();
    await fixture.publisher.close();
  });

  it.each([1, 2])("does not overwrite a newer retained policy with captured revision %i", async (capturedRevision) => {
    const initial = snapshot();
    const fixture = retainedPolicyFixture(initial);
    const policy = deferred<NormalizedThreadSnapshot["agentTools"]>();
    fixture.agentToolPolicy.mockImplementationOnce(() => policy.promise);
    const publication = fixture.publisher.publish(scope, "thread-1");
    await vi.waitFor(() => expect(fixture.agentToolPolicy).toHaveBeenCalledOnce());
    const current = {
      ...initial,
      agentTools: { ...initial.agentTools, resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false }, revision: 2 },
    };
    fixture.hub.publish({ type: "application_state_changed", generation: "generation-1", state: applicationState(current) });
    fixture.received.mockClear();
    policy.resolve({ ...initial.agentTools, enabled: true, revision: capturedRevision });
    await publication;

    expect(fixture.hub.snapshot).toEqual(current);
    expect(fixture.received).not.toHaveBeenCalled();
    expect(fixture.acquire).not.toHaveBeenCalled();
    fixture.subscription.close();
    await fixture.publisher.close();
  });

  it("does not apply a policy capture after the retained thread becomes unbound", async () => {
    const initial = snapshot();
    const fixture = retainedPolicyFixture(initial);
    const policy = deferred<NormalizedThreadSnapshot["agentTools"]>();
    fixture.agentToolPolicy.mockImplementationOnce(() => policy.promise);
    const publication = fixture.publisher.publish(scope, "thread-1");
    await vi.waitFor(() => expect(fixture.agentToolPolicy).toHaveBeenCalledOnce());
    const current = {
      ...initial,
      thread: { ...initial.thread, backingState: "unbound" as const },
    };
    fixture.hub.publish({ type: "snapshot", generation: "generation-2", snapshot: current });
    fixture.received.mockClear();
    policy.resolve({ ...initial.agentTools, enabled: true, revision: 1 });
    await publication;

    expect(fixture.hub.snapshot).toEqual(current);
    expect(fixture.received).not.toHaveBeenCalled();
    expect(fixture.acquire).not.toHaveBeenCalled();
    fixture.subscription.close();
    await fixture.publisher.close();
  });

  it("re-baselines a loaded bound hub without acquiring a dormant runtime", async () => {
    const publishAuthoritativeReplacementIfLoaded = vi.fn(async () => true);
    const acquire = vi.fn();
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "bound" })),
      } as never,
      { snapshot: vi.fn() } as never,
      {
        publishAuthoritativeReplacementIfLoaded,
        acquire,
      } as never,
    );

    await expect(
      publisher.publishAuthoritativeReplacementIfLoaded(scope, "thread-1"),
    ).resolves.toBe(true);
    expect(publishAuthoritativeReplacementIfLoaded).toHaveBeenCalledWith(
      scope,
      "thread-1",
    );
    expect(acquire).not.toHaveBeenCalled();
  });

  it("recovers a bound overlay projection conflict with an authoritative replacement", async () => {
    const publishAuthoritativeReplacement = vi.fn(async () => ({
      eventId: "hub.2",
    }));
    const release = vi.fn();
    const acquire = vi.fn(async () => ({
      publishAuthoritativeReplacement,
      release,
    }));
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "bound" })),
      } as never,
      { snapshot: vi.fn() } as never,
      {
        publishApplicationIncrementalsIfLoaded: vi.fn(async () => {
          throw new Error("thread_projection_agent_tool_revision_conflict");
        }),
        acquire,
      } as never,
    );

    await expect(publisher.publish(scope, "thread-1")).resolves.toBeUndefined();
    expect(acquire).toHaveBeenCalledOnce();
    expect(publishAuthoritativeReplacement).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("retries through the bound path when an unbound capture observes first binding", async () => {
    const initial = {
      ...snapshot(),
      thread: { ...snapshot().thread, backingState: "unbound" as const },
    };
    const getTarget = vi
      .fn()
      .mockReturnValueOnce({ backingState: "unbound" })
      .mockReturnValueOnce({ backingState: "unbound" })
      .mockReturnValue({ backingState: "bound" });
    const applicationState = vi.fn(async () => {
      throw new Error("thread_application_bound_state_requires_actor_capture");
    });
    const quietRelease = vi.fn();
    const publishApplicationIncrementalsIfLoaded = vi.fn(async () => true);
    const fullSnapshot = vi.fn();
    const publisher = new ThreadSnapshotPublisher(
      { getTarget } as never,
      {
        snapshot: fullSnapshot,
        applicationState,
      } as never,
      {
        quiet: vi.fn(() => ({
          hub: {
            projectionGeneration: "application-generation",
            snapshot: initial,
          },
          release: quietRelease,
        })),
        publishApplicationIncrementalsIfLoaded,
      } as never,
    );

    await expect(publisher.publish(scope, "thread-1")).resolves.toBeUndefined();
    expect(applicationState).toHaveBeenCalledOnce();
    expect(publishApplicationIncrementalsIfLoaded).toHaveBeenCalledOnce();
    expect(quietRelease).toHaveBeenCalledOnce();
    expect(fullSnapshot).not.toHaveBeenCalled();
  });

  it("uses only the runtime-established baseline after first send binds an open quiet stream", async () => {
    const quietSnapshot = {
      ...snapshot(),
      thread: { ...snapshot().thread, backingState: "unbound" as const },
    };
    const publishAuthoritativeReplacement = vi.fn(async () => ({
      eventId: "hub.2",
    }));
    const runtimeRelease = vi.fn();
    const quietRelease = vi.fn();
    const acquire = vi.fn(async () => ({
      publishAuthoritativeReplacement,
      release: runtimeRelease,
    }));
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "bound" })),
      } as never,
      { snapshot: vi.fn() } as never,
      {
        publishApplicationIncrementalsIfLoaded: vi.fn(async () => false),
        quiet: vi.fn(() => ({
          hub: { subscriberCount: 1, snapshot: quietSnapshot },
          release: quietRelease,
        })),
        acquire,
      } as never,
    );

    await publisher.publish(scope, "thread-1");

    expect(quietRelease).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledOnce();
    expect(publishAuthoritativeReplacement).not.toHaveBeenCalled();
    expect(runtimeRelease).toHaveBeenCalledOnce();
  });

  it("publishes application incrementals after one initial snapshot and preserves the cursor suffix", async () => {
    const hub = new ThreadEventHub();
    const baseline = hub.publish({
      type: "snapshot",
      generation: "projection-1",
      snapshot: snapshot(),
    });
    const captured = snapshot("Renamed");
    const capture = vi.fn(async () => ({
      ...captured,
      thread: {
        ...captured.thread,
        title: { text: "Renamed" },
        threadRevision: 1,
      },
      draft: {
        text: "saved",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 1,
      },
    }));
    const publishApplicationIncrementalsIfLoaded = vi.fn(
      async (_scope, _threadId, captureSnapshot, createEvents) => {
        const next = await captureSnapshot();
        const events = createEvents(
          hub.projectionGeneration!,
          hub.snapshot!,
          next,
        );
        for (const event of events) {
          hub.publish(event);
        }
        return true;
      },
    );
    const onThreadChanged = vi.fn();
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "bound" })),
      } as never,
      {
        snapshot: vi.fn(),
        applicationStateFromActorCapture: vi.fn(async () =>
          applicationState(await capture()),
        ),
      } as never,
      { publishApplicationIncrementalsIfLoaded } as never,
      onThreadChanged,
    );

    await publisher.publish(scope, "thread-1");

    expect(publishApplicationIncrementalsIfLoaded).toHaveBeenCalledOnce();
    const suffix = hub.subscribe(vi.fn(), baseline.eventId).replay;
    expect(suffix.map(({ event }) => event.type)).toEqual([
      "application_state_changed",
    ]);
    expect(suffix.every(({ event }) => event.type !== "snapshot")).toBe(true);
    expect(hub.canReplay(baseline.eventId)).toBe(true);
    expect(hub.snapshot?.thread.title.text).toBe("Renamed");
    expect(hub.snapshot?.draft).toEqual({
      text: "saved",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 1,
    });
    expect(onThreadChanged).toHaveBeenCalledOnce();
  });

  it("uses one initial quiet snapshot and targeted application updates thereafter", async () => {
    const hub = new ThreadEventHub();
    const initial = snapshot();
    const changed = {
      ...initial,
      draft: {
        text: "quiet saved",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 1,
      },
    };
    const capture = vi.fn(async () => initial);
    const captureState = vi.fn(async () => applicationState(changed));
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "unbound" })),
      } as never,
      { snapshot: capture, applicationState: captureState } as never,
      {
        quiet: vi.fn(() => ({
          hub,
          generation: "application-generation",
          publishIfUnowned: (current: NormalizedThreadSnapshot) =>
            hub.publish({
              type: "snapshot",
              generation: "application-generation",
              snapshot: current,
            }),
          release: vi.fn(),
        })),
      } as never,
    );

    await publisher.publish(scope, "thread-1");
    const baseline = hub.subscribeFromCurrentSnapshot(
      vi.fn(),
    ).checkpoint!;
    await publisher.publish(scope, "thread-1");

    expect(capture).toHaveBeenCalledOnce();
    expect(captureState).toHaveBeenCalledOnce();

    const suffix = hub.subscribe(vi.fn(), baseline.eventId).replay;
    expect(suffix.map(({ event }) => event.type)).toEqual([
      "application_state_changed",
    ]);
    expect(hub.retainedEventCount).toBe(2);
    expect(hub.canReplay(baseline.eventId)).toBe(true);
  });

  it("publishes a workspace move as one quiet application-state delta", async () => {
    const hub = new ThreadEventHub();
    const initial = snapshot();
    const moved = {
      ...initial,
      thread: {
        ...initial.thread,
        workspaceId: "workspace-2",
        threadRevision: 1,
      },
      workspace: {
        ...initial.workspace,
        id: "workspace-2",
        displayPath: { text: "/workspace/src" },
      },
    };
    const capture = vi.fn(async () => initial);
    const captureState = vi.fn(async () => applicationState(moved));
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "unbound" })),
      } as never,
      { snapshot: capture, applicationState: captureState } as never,
      {
        quiet: vi.fn(() => ({
          hub,
          generation: "application-generation",
          publishIfUnowned: (current: NormalizedThreadSnapshot) =>
            hub.publish({
              type: "snapshot",
              generation: "application-generation",
              snapshot: current,
            }),
          release: vi.fn(),
        })),
      } as never,
    );

    await publisher.publish(scope, "thread-1");
    const baseline = hub.subscribeFromCurrentSnapshot(
      vi.fn(),
    ).checkpoint!;
    await publisher.publish(scope, "thread-1");

    const suffix = hub.subscribe(vi.fn(), baseline.eventId).replay;
    expect(suffix.map(({ event }) => event.type)).toEqual([
      "application_state_changed",
    ]);
    expect(hub.snapshot?.workspace.displayPath.text).toBe("/workspace/src");
  });

  it("publishes provider feature removal in the application-state delta", () => {
    const initial = snapshot();
    const feature = {
      ref: { featureId: "provider.option", schemaVersion: 1 },
      revision: "revision-1",
      state: {},
    } as never;

    expect(
      ThreadSnapshotPublisher.applicationChangeIncrementals(
        "projection-1",
        { ...initial, providerFeatures: [feature] },
        initial,
      ),
    ).toMatchObject([
      {
        type: "application_state_changed",
        state: { providerFeatures: [] },
      },
    ]);
  });

  it("elides an application-state capture that is identical to the current projection", () => {
    const initial = snapshot();

    expect(
      ThreadSnapshotPublisher.applicationChangeIncrementals(
        "projection-1",
        initial,
        applicationState(initial),
      ),
    ).toEqual([]);
  });

  it("publishes an execution-workspace change in application state", () => {
    const initial = snapshot();
    const executionWorkspace = {
      kind: "isolated" as const,
      workspaceAccess: "writable_clone" as const,
      state: "ready" as const,
      allocationRevision: 1,
      networkProfile: "isolated" as const,
      hostPaths: { home: "/sandbox", workspace: "/sandbox/repo" },
      branch: "sedes/thread-1",
      gitStatus: {
        available: true as const,
        trackedChangeCount: 0,
        untrackedFileCount: 0,
        upstream: null,
        aheadCount: null,
      },
    };

    expect(
      ThreadSnapshotPublisher.applicationChangeIncrementals(
        "projection-1",
        initial,
        applicationState({ ...initial, executionWorkspace }),
      ),
    ).toMatchObject([
      {
        type: "application_state_changed",
        state: { executionWorkspace },
      },
    ]);
  });

  it("publishes an agent-tool policy change in application state", () => {
    const initial = snapshot();
    const captured = {
      ...initial,
      agentTools: {
        ...initial.agentTools,
        enabled: true,
        groups: [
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
                  application: "read" as const,
                  modelUsage: "none" as const,
                  external: "none" as const,
                },
                enabled: true,
                available: true,
              },
            ],
          },
        ],
        revision: 1,
      },
    };
    expect(
      ThreadSnapshotPublisher.applicationChangeIncrementals(
        "projection-1",
        initial,
        captured,
      ),
    ).toMatchObject([
      {
        type: "application_state_changed",
        state: { agentTools: captured.agentTools },
      },
    ]);
  });

  it("preserves newer interaction opens and resolutions across an application capture", () => {
    const initial = snapshot();
    const interaction = {
      id: "interaction-1",
      threadId: "thread-1",
      kind: "confirmation" as const,
      sourceLabel: { text: "Agent" },
      title: { text: "Approval" },
      message: { text: "Continue?" },
      openedAt: "2026-08-10T12:00:00.000Z",
      secret: false,
      destructive: false,
      cancellable: true,
    } satisfies NormalizedThreadSnapshot["interactions"][number];
    const capturedChange = {
      ...initial,
      thread: {
        ...initial.thread,
        title: { text: "Renamed" },
        threadRevision: 1,
      },
    };

    expect(
      ThreadSnapshotPublisher.applicationChangeIncrementals(
        "projection-1",
        { ...initial, interactions: [interaction] },
        applicationState(capturedChange),
      ),
    ).toMatchObject([
      {
        type: "application_state_changed",
        state: { interactions: [interaction] },
      },
    ]);

    expect(
      ThreadSnapshotPublisher.applicationChangeIncrementals(
        "projection-1",
        initial,
        applicationState({ ...capturedChange, interactions: [interaction] }),
      ),
    ).toMatchObject([
      {
        type: "application_state_changed",
        state: { interactions: [] },
      },
    ]);
  });

  it("clears projected recovery after the durable operation is accepted", () => {
    const initial = snapshot();
    const recovering = {
      ...initial,
      capabilities: {
        ...initial.capabilities,
        operations: [
          {
            id: "recover_uncertain" as const,
            label: { text: "Recover" },
            destructive: false,
            available: true,
            parameters: { kind: "none" as const },
          },
        ],
      },
      recovery: {
        kind: "operation_uncertain" as const,
        operationCategory: "other" as const,
        diagnostic: { text: "The response outcome is uncertain." },
        submissionMayHaveBeenAccepted: true,
        recoverable: true,
      },
    };
    const hub = new ThreadEventHub();
    hub.publish({
      type: "snapshot",
      generation: "projection-1",
      snapshot: recovering,
    });

    for (const event of ThreadSnapshotPublisher.applicationChangeIncrementals(
      "projection-1",
      recovering,
      applicationState(initial),
    )) {
      hub.publish(event);
    }

    expect(hub.snapshot?.recovery).toBeUndefined();
    expect(hub.snapshot?.capabilities.operations).not.toContainEqual(
      expect.objectContaining({ id: "recover_uncertain", available: true }),
    );
  });

  it("serializes quiet capture and publication so a later fast snapshot cannot overtake an older capture", async () => {
    const slowOlder = deferred<NormalizedThreadSnapshot>();
    const newer = {
      marker: "newer",
    } as unknown as NormalizedThreadSnapshot;
    const capture = vi
      .fn<() => Promise<NormalizedThreadSnapshot>>()
      .mockImplementationOnce(() => slowOlder.promise)
      .mockResolvedValueOnce(newer);
    const published: NormalizedThreadSnapshot[] = [];
    let sequence = 0;
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "unbound" })),
      } as never,
      { snapshot: capture } as never,
      {
        quiet: vi.fn(() => ({
          hub: {},
          generation: "quiet-generation",
          publishIfUnowned: (snapshot: NormalizedThreadSnapshot) => {
            published.push(snapshot);
            sequence += 1;
            return {
              eventId: `hub.${sequence}`,
              projectionGeneration: "quiet-generation",
              event: {
                type: "snapshot" as const,
                generation: "quiet-generation",
                snapshot,
              },
            };
          },
          release: vi.fn(),
        })),
      } as never,
    );

    const first = publisher.publishAuthoritativeReplacement(scope, "thread-1");
    const second = publisher.publishAuthoritativeReplacement(scope, "thread-1");
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));

    const older = {
      marker: "older",
    } as unknown as NormalizedThreadSnapshot;
    slowOlder.resolve(older);
    const [firstEnvelope, secondEnvelope] = await Promise.all([first, second]);

    expect(capture).toHaveBeenCalledTimes(2);
    expect(published).toEqual([older, newer]);
    expect(firstEnvelope.eventId).toBe("hub.1");
    expect(secondEnvelope.eventId).toBe("hub.2");
  });

  it("does not let a failed serialized capture poison or retain the next publication", async () => {
    const capture = vi
      .fn<() => Promise<NormalizedThreadSnapshot>>()
      .mockRejectedValueOnce(new Error("capture failed"))
      .mockResolvedValueOnce({} as NormalizedThreadSnapshot)
      .mockResolvedValueOnce({} as NormalizedThreadSnapshot);
    const publishIfUnowned = vi.fn((snapshot: NormalizedThreadSnapshot) => ({
      eventId: "hub.1",
      projectionGeneration: "quiet-generation",
      event: {
        type: "snapshot" as const,
        generation: "quiet-generation",
        snapshot,
      },
    }));
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "unbound" })),
      } as never,
      { snapshot: capture } as never,
      {
        quiet: vi.fn(() => ({
          hub: {},
          generation: "quiet-generation",
          publishIfUnowned,
          release: vi.fn(),
        })),
      } as never,
    );

    const failed = publisher.publishAuthoritativeReplacement(scope, "thread-1");
    const queued = publisher.publishAuthoritativeReplacement(scope, "thread-1");
    await expect(failed).rejects.toThrow("capture failed");
    await expect(queued).resolves.toMatchObject({ eventId: "hub.1" });

    await expect(
      publisher.publishAuthoritativeReplacement(scope, "thread-1"),
    ).resolves.toMatchObject({ eventId: "hub.1" });
    expect(capture).toHaveBeenCalledTimes(3);
    expect(publishIfUnowned).toHaveBeenCalledTimes(2);
  });

  it("schedules an overlay without waiting behind an authoritative replacement and drains it on close", async () => {
    const replacementGate = deferred<void>();
    const publishApplicationIncrementalsIfLoaded = vi.fn(async () => true);
    const release = vi.fn();
    const publisher = new ThreadSnapshotPublisher(
      {
        getTarget: vi.fn(() => ({ backingState: "bound" })),
      } as never,
      { snapshot: vi.fn() } as never,
      {
        acquire: vi.fn(async () => ({
          publishAuthoritativeReplacement: async () => {
            await replacementGate.promise;
            return { eventId: "hub.1" } as never;
          },
          release,
        })),
        publishApplicationIncrementalsIfLoaded,
      } as never,
    );

    const replacement = publisher.publishAuthoritativeReplacement(
      scope,
      "thread-1",
    );
    await Promise.resolve();

    expect(publisher.schedule(scope, "thread-1")).toBeUndefined();
    expect(publishApplicationIncrementalsIfLoaded).not.toHaveBeenCalled();

    let closed = false;
    const close = publisher.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);

    replacementGate.resolve();
    await replacement;
    await close;

    expect(release).toHaveBeenCalledOnce();
    expect(publishApplicationIncrementalsIfLoaded).toHaveBeenCalledOnce();
    expect(() => publisher.schedule(scope, "thread-1")).toThrow("closed");
  });
});
