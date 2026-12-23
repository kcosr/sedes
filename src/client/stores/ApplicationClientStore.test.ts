import { describe, expect, it, vi } from "vitest";
import { ApiError, type ApiClient } from "../api/ApiClient.js";
import type { EventStreamTransport } from "../api/EventStreamTransport.js";
import {
  SEDES_CLIENT_PROTOCOL_VERSION,
  type ApplicationEventEnvelope,
} from "../../shared/index.js";
import { SEDES_VERSION } from "../../shared/version.js";
import { ApplicationClientStore } from "./ApplicationClientStore.js";

function renamedEnvironment(revision: number) {
  return {
    id: "environment-1",
    kind: "local" as const,
    label: { text: `Environment ${revision}` },
    available: true as const,
    directoryBrowsing: "available" as const,
  };
}

const applicationHubId = "10000000-0000-4000-8000-000000000001";
const applicationSession = {
  clientProtocolVersion: SEDES_CLIENT_PROTOCOL_VERSION,
  version: SEDES_VERSION,
  csrfToken: "a".repeat(32),
  providerPulseEnabled: true, experimentalUsageEnabled: false,
};
const applicationSnapshot = {
  advisories: [],
  accountUsages: [],
  environments: [],
  projects: [{ id: "project-1", name: "Project", revision: 0 }],
  workspaces: [],
  executionTargets: [],
  defaultNewThreadTargetId: null,
  threads: [],
  groups: [],
  forkOrigins: [],
  lineagePlacements: [],
  lineageFamilies: [],
  tasks: [],
};

function applicationSnapshotEnvelope(sequence = 0): ApplicationEventEnvelope {
  return {
    eventId: `${applicationHubId}.${sequence}`,
    applicationGeneration: "application-1",
    event: {
      type: "snapshot",
      generation: "application-1",
      snapshot: applicationSnapshot,
    },
  };
}

function applicationTransport() {
  type ApplicationSubscriptionInput = Parameters<
    EventStreamTransport["subscribeApplication"]
  >[0];
  const subscriptions: ApplicationSubscriptionInput[] = [];
  const closes: ReturnType<typeof vi.fn>[] = [];
  const transport = {
    subscribeApplication: vi.fn((input: ApplicationSubscriptionInput) => {
      subscriptions.push(input);
      const close = vi.fn();
      closes.push(close);
      return { close };
    }),
    reconnectAll: vi.fn(),
  } as unknown as EventStreamTransport;
  return { transport, subscriptions, closes };
}

describe("ApplicationClientStore session and inventory lifecycle", () => {
  it("loads text highlights on the first live connection and reconciles hints, replacements and replay", async () => {
    const api = { session: async () => applicationSession } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    const refresh = vi.spyOn(store.textHighlights, "refresh").mockResolvedValue();
    await store.initialize();
    const stream = subscriptions[0]!;
    stream.onEnvelope(applicationSnapshotEnvelope());
    stream.onConnection("connected");
    expect(refresh).toHaveBeenCalledOnce();
    stream.onTextHighlightsChanged!();
    expect(refresh).toHaveBeenCalledTimes(2);
    stream.onEnvelope(applicationSnapshotEnvelope(1));
    expect(refresh).toHaveBeenCalledTimes(3);
    stream.onConnection("reconnecting");
    stream.onConnection("connected");
    stream.onConnection("connected");
    expect(refresh).toHaveBeenCalledTimes(4);
    expect(refresh).toHaveBeenLastCalledWith({ replace: true });
    store.dispose();
  });

  it("fences a pending old session and follows up when another SSE reconnect arrives", async () => {
    let resolveOld!: (session: typeof applicationSession) => void;
    let resolveNew!: (session: typeof applicationSession) => void;
    const session = vi.fn().mockResolvedValueOnce({...applicationSession,experimentalUsageEnabled:true})
      .mockImplementationOnce(()=>new Promise(done=>{resolveOld=done;}))
      .mockImplementationOnce(()=>new Promise(done=>{resolveNew=done;}));
    const {transport,subscriptions} = applicationTransport();
    const store = new ApplicationClientStore({session} as unknown as ApiClient,transport);
    await store.initialize();
    const stream = subscriptions[0]!;
    stream.onEnvelope(applicationSnapshotEnvelope()); stream.onConnection("connected");
    stream.onConnection("reconnecting"); stream.onConnection("connected");
    stream.onConnection("reconnecting"); stream.onConnection("connected");
    expect(session).toHaveBeenCalledTimes(2);
    resolveOld({...applicationSession,experimentalUsageEnabled:false});
    for(let index=0;index<5;index++) await Promise.resolve();
    expect(store.getSnapshot().experimentalUsageEnabled).toBe(true);
    expect(session).toHaveBeenCalledTimes(3);
    resolveNew({...applicationSession,experimentalUsageEnabled:false});
    for(let index=0;index<5;index++) await Promise.resolve();
    expect(store.getSnapshot().experimentalUsageEnabled).toBe(false);
    store.dispose();
  });
  it("refreshes installation flags on ordinary SSE reconnect without reconnecting again", async () => {
    const session = vi.fn().mockResolvedValue({...applicationSession,experimentalUsageEnabled:true});
    const {transport,subscriptions} = applicationTransport();
    const store = new ApplicationClientStore({session} as unknown as ApiClient,transport);
    await store.initialize();
    const stream = subscriptions[0]!;
    stream.onEnvelope(applicationSnapshotEnvelope()); stream.onConnection("connected");
    expect(session).toHaveBeenCalledOnce();
    session.mockResolvedValue({...applicationSession,experimentalUsageEnabled:false});
    stream.onConnection("reconnecting"); stream.onConnection("connected"); stream.onConnection("connected");
    await Promise.resolve(); await Promise.resolve();
    expect(session).toHaveBeenCalledTimes(2);
    expect(session).toHaveBeenLastCalledWith({refresh:true});
    expect(store.getSnapshot().experimentalUsageEnabled).toBe(false);
    expect(transport.reconnectAll).not.toHaveBeenCalled();
    store.dispose();
  });
  it("defaults usage off, preserves the server flag across inventory replacement, and refreshes it on resume", async () => {
    const session = vi.fn().mockResolvedValue({...applicationSession,experimentalUsageEnabled:true});
    const {transport,subscriptions} = applicationTransport();
    const store = new ApplicationClientStore({session} as unknown as ApiClient,transport);
    expect(store.getSnapshot().experimentalUsageEnabled).toBe(false);
    await store.initialize();
    expect(store.getSnapshot().experimentalUsageEnabled).toBe(true);
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope());
    expect(store.getSnapshot().experimentalUsageEnabled).toBe(true);
    session.mockResolvedValue({...applicationSession,experimentalUsageEnabled:false});
    await store.resume();
    expect(store.getSnapshot().experimentalUsageEnabled).toBe(false);
    store.dispose();
  });
  it("resynchronizes Workpads when a live replay reconnects without a snapshot", async () => {
    const api = { session: vi.fn().mockResolvedValue(applicationSession) } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    const stream = subscriptions[0]!;
    stream.onEnvelope(applicationSnapshotEnvelope());
    stream.onConnection("connected");
    const changed = vi.fn();
    store.normalized.subscribeWorkpadChanges(changed);
    stream.onEnvelope({
      eventId: `${applicationHubId}.1`, applicationGeneration: "application-1",
      event: { type: "workpad_changed", generation: "application-1", workpadId: "workpad-1", revision: 2, change: "document" },
    });
    expect(changed).toHaveBeenCalledExactlyOnceWith({ workpadId: "workpad-1", revision: 2, change: "document" });
    changed.mockClear();
    stream.onConnection("reconnecting");
    // The event cursor is already advanced even if its separate GET failed.
    expect(stream.getReplayCursor?.()).toBe(`${applicationHubId}.1`);
    stream.onConnection("connected");
    expect(changed).toHaveBeenCalledExactlyOnceWith(undefined);
    stream.onConnection("connected");
    expect(changed).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it("loads the small session before subscribing and becomes ready from SSE", async () => {
    let resolveSession!: (session: typeof applicationSession) => void;
    const sessionPending = new Promise<typeof applicationSession>((resolve) => {
      resolveSession = resolve;
    });
    const api = {
      session: vi.fn(() => sessionPending),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);

    const initialize = store.initialize();
    expect(transport.subscribeApplication).not.toHaveBeenCalled();
    resolveSession(applicationSession);
    await initialize;

    expect(api.session).toHaveBeenCalledWith(undefined);
    expect(transport.subscribeApplication).toHaveBeenCalledOnce();
    expect(subscriptions[0]?.getReplayCursor?.()).toBeUndefined();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope());
    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      authoritative: true,
      providerPulseEnabled: true, experimentalUsageEnabled: false,
    });
    expect(subscriptions[0]?.getReplayCursor?.()).toBe(`${applicationHubId}.0`);
  });

  it("deduplicates resume metadata refreshes and reconnects retained streams", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope());
    vi.mocked(api.session).mockClear();

    await Promise.all([store.resume(), store.resume()]);

    expect(api.session).toHaveBeenCalledOnce();
    expect(api.session).toHaveBeenCalledWith({ refresh: true });
    expect(transport.reconnectAll).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().authoritative).toBe(true);
  });

  it("recreates a rejected application stream without its stale cursor and waits for replacement inventory", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions, closes } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope(4));
    expect(subscriptions[0]?.getReplayCursor?.()).toBe(`${applicationHubId}.4`);

    let refreshSettled = false;
    const refresh = store.refresh().then(() => {
      refreshSettled = true;
    });
    await Promise.resolve();

    expect(closes[0]).toHaveBeenCalledOnce();
    expect(transport.subscribeApplication).toHaveBeenCalledTimes(2);
    expect(subscriptions[1]?.getReplayCursor?.()).toBeUndefined();
    expect(subscriptions[0]?.initialHandshake).toBeUndefined();
    expect(subscriptions[1]?.initialHandshake).toBe(
      "authoritative_replacement",
    );
    expect(api.session).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toMatchObject({
      authoritative: false,
      snapshot: applicationSnapshot,
    });
    expect(refreshSettled).toBe(false);

    subscriptions[1]?.onEnvelope(applicationSnapshotEnvelope(5));
    await refresh;

    expect(refreshSettled).toBe(true);
    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      authoritative: true,
      snapshot: applicationSnapshot,
    });
  });

  it("replaces a rejected replacement stream again before settling refresh", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions, closes } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope(4));

    let refreshSettled = false;
    const refresh = store.refresh().then(() => {
      refreshSettled = true;
    });
    await Promise.resolve();
    subscriptions[1]?.onEnvelope({
      eventId: `${applicationHubId}.5`,
      applicationGeneration: "application-1",
      event: {
        type: "environment_upsert",
        generation: "application-1",
        environment: renamedEnvironment(0),
      },
    });
    await vi.waitFor(() =>
      expect(transport.subscribeApplication).toHaveBeenCalledTimes(3),
    );

    expect(closes[1]).toHaveBeenCalledOnce();
    expect(subscriptions[2]?.getReplayCursor?.()).toBeUndefined();
    expect(refreshSettled).toBe(false);

    subscriptions[2]?.onEnvelope(applicationSnapshotEnvelope(6));
    await refresh;

    expect(refreshSettled).toBe(true);
    expect(store.getSnapshot().authoritative).toBe(true);
  });

  it("stops after three rejected replacement streams and exposes a retryable error", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope(4));

    const refresh = store.refresh();
    await vi.waitFor(() =>
      expect(transport.subscribeApplication).toHaveBeenCalledTimes(2),
    );
    for (let index = 1; index <= 3; index += 1) {
      subscriptions[index]?.onEnvelope({
        eventId: `${applicationHubId}.${4 + index}`,
        applicationGeneration: "application-1",
        event: {
          type: "environment_upsert",
          generation: "application-1",
          environment: renamedEnvironment(0),
        },
      });
      if (index < 3) {
        await vi.waitFor(() =>
          expect(transport.subscribeApplication).toHaveBeenCalledTimes(
            index + 2,
          ),
        );
      }
    }
    await refresh;

    expect(transport.subscribeApplication).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot()).toMatchObject({
      status: "error",
      authoritative: false,
      error:
        "Application inventory could not be synchronized: initial_application_snapshot_missing.",
    });

    subscriptions[3]?.onEnvelope({
      eventId: `${applicationHubId}.8`,
      applicationGeneration: "application-1",
      event: {
        type: "environment_upsert",
        generation: "application-1",
        environment: renamedEnvironment(0),
      },
    });
    await Promise.resolve();
    expect(transport.subscribeApplication).toHaveBeenCalledTimes(4);
    expect(api.session).toHaveBeenCalledOnce();
  });

  it("surfaces a terminal application stream failure while awaiting initial inventory", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();

    subscriptions[0]?.onTerminalError?.(
      new Error("The application event stream closed permanently."),
    );

    expect(store.getSnapshot()).toMatchObject({
      status: "error",
      connection: "disconnected",
      authoritative: false,
      error: "The application event stream closed permanently.",
    });
  });

  it("keeps authoritative inventory visible when its application stream closes", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope());

    subscriptions[0]?.onTerminalError?.(
      new Error("The application event stream closed permanently."),
    );

    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      connection: "disconnected",
      authoritative: true,
      error: "The application event stream closed permanently.",
    });
  });

  it("publishes each applied envelope once and skips value-identical republication", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    const stream = subscriptions[0]!;
    stream.onEnvelope(applicationSnapshotEnvelope());
    const listener = vi.fn();
    store.subscribe(listener);
    const ready = store.getSnapshot();

    stream.onEnvelope({
      eventId: `${applicationHubId}.1`,
      applicationGeneration: "application-1",
      event: {
        type: "environment_upsert",
        generation: "application-1",
        environment: renamedEnvironment(1),
      },
    });
    expect(listener).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).not.toBe(ready);
    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      error: undefined,
      snapshot: { environments: [renamedEnvironment(1)] },
    });

    // An envelope that changes no inventory leaves the state untouched.
    listener.mockClear();
    const unchanged = store.getSnapshot();
    stream.onEnvelope({
      eventId: `${applicationHubId}.2`,
      applicationGeneration: "application-1",
      event: {
        type: "workpad_changed",
        generation: "application-1",
        workpadId: "workpad-1",
        revision: 1,
        change: "draft",
      },
    });
    expect(listener).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(unchanged);
    expect(stream.getReplayCursor?.()).toBe(`${applicationHubId}.2`);
    store.dispose();
  });

  it("clears a stream error on the next applied envelope", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    const stream = subscriptions[0]!;
    stream.onEnvelope(applicationSnapshotEnvelope());
    stream.onProtocolError?.(new Error("A frame could not be decoded."));
    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      error: "A frame could not be decoded.",
    });
    const listener = vi.fn();
    store.subscribe(listener);

    stream.onEnvelope({
      eventId: `${applicationHubId}.1`,
      applicationGeneration: "application-1",
      event: {
        type: "workpad_changed",
        generation: "application-1",
        workpadId: "workpad-1",
        revision: 1,
        change: "draft",
      },
    });

    expect(listener).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      error: undefined,
    });
    store.dispose();
  });

  it("reloads session metadata when retrying after an initial session failure", async () => {
    const api = {
      session: vi
        .fn()
        .mockRejectedValueOnce(new Error("Session temporarily unavailable."))
        .mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);

    await expect(store.initialize()).rejects.toThrow(
      "Session temporarily unavailable.",
    );
    expect(store.getSnapshot().status).toBe("error");

    const retry = store.refresh();
    expect(store.getSnapshot().status).toBe("loading");
    await vi.waitFor(() =>
      expect(transport.subscribeApplication).toHaveBeenCalledOnce(),
    );
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope());
    await retry;

    expect(api.session).toHaveBeenNthCalledWith(1, undefined);
    expect(api.session).toHaveBeenNthCalledWith(2, { refresh: true });
    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      authoritative: true,
      providerPulseEnabled: true, experimentalUsageEnabled: false,
    });
  });

  it("reconnects retained streams after a transient session metadata failure", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope());
    vi.mocked(api.session).mockRejectedValueOnce(
      new Error("Incompatible application session."),
    );

    await expect(store.resume()).rejects.toThrow(
      "Incompatible application session.",
    );

    expect(transport.reconnectAll).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      error: "Incompatible application session.",
    });
  });

  it("reconnects retained streams before a resume metadata request settles", async () => {
    let resolveSession!: (session: typeof applicationSession) => void;
    const api = {
      session: vi
        .fn()
        .mockResolvedValueOnce(applicationSession)
        .mockImplementationOnce(
          () =>
            new Promise<typeof applicationSession>((resolve) => {
              resolveSession = resolve;
            }),
        ),
    } as unknown as ApiClient;
    const { transport, subscriptions } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope());

    const resume = store.resume();
    const sameResume = store.resume();

    expect(transport.reconnectAll).toHaveBeenCalledTimes(2);
    expect(api.session).toHaveBeenLastCalledWith({ refresh: true });
    resolveSession(applicationSession);
    await Promise.all([resume, sameResume]);
  });

  it("settles an in-flight replacement and fails closed for incompatible session metadata", async () => {
    const api = {
      session: vi.fn().mockResolvedValue(applicationSession),
    } as unknown as ApiClient;
    const { transport, subscriptions, closes } = applicationTransport();
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    subscriptions[0]?.onEnvelope(applicationSnapshotEnvelope());
    const interruptedRefresh = store.refresh();
    await vi.waitFor(() =>
      expect(transport.subscribeApplication).toHaveBeenCalledTimes(2),
    );
    vi.mocked(api.session).mockRejectedValueOnce(
      new ApiError(
        502,
        "client_protocol_mismatch",
        "Incompatible application session.",
        false,
      ),
    );

    await expect(store.resume()).rejects.toThrow(
      "Incompatible application session.",
    );

    expect(transport.reconnectAll).toHaveBeenCalledOnce();
    expect(closes[1]).toHaveBeenCalledOnce();
    await interruptedRefresh;
    expect(store.getSnapshot()).toMatchObject({
      status: "error",
      error: "Incompatible application session.",
    });
    subscriptions[1]?.onEnvelope(applicationSnapshotEnvelope());
    expect(store.getSnapshot()).toMatchObject({
      status: "error",
      error: "Incompatible application session.",
    });

    const recovery = store.refresh();
    await vi.waitFor(() =>
      expect(transport.subscribeApplication).toHaveBeenCalledTimes(3),
    );
    subscriptions[2]?.onEnvelope(applicationSnapshotEnvelope());
    await recovery;
    expect(store.getSnapshot()).toMatchObject({
      status: "ready",
      error: undefined,
    });
  });
});

describe("ApplicationClientStore created-thread workspace handoff", () => {
  it("owns and disposes the shared canned-prompt store", () => {
    const store = new ApplicationClientStore(
      {} as ApiClient,
      {} as EventStreamTransport,
    );
    const dispose = vi.spyOn(store.cannedPrompts, "dispose");

    store.dispose();
    store.dispose();

    expect(dispose).toHaveBeenCalledOnce();
  });

  it("retains the requested workspace while application publication catches up", async () => {
    const api = {
      createThread: vi.fn().mockResolvedValue({
        threadId: "thread-new",
        workspaceId: "workspace-2",
        targetId: "target-1",
      }),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, {} as EventStreamTransport);

    expect(store.workspaceIdForThread("thread-new")).toBeUndefined();
    await expect(
      store.createThread({
        workspaceId: "workspace-2",
        title: "New thread",
        executionWorkspace: { kind: "direct" },
        configuration: { kind: "custom", targetId: "target-1" },
      }),
    ).resolves.toEqual({
      threadId: "thread-new",
      workspaceId: "workspace-2",
      targetId: "target-1",
    });
    expect(store.workspaceIdForThread("thread-new")).toBe("workspace-2");
    expect(store.workspaceIdForThread("unrelated-thread")).toBeUndefined();
  });

  it("retains the server-derived workspace for a same-settings child", async () => {
    const api = {
      createThreadFromSettings: vi.fn().mockResolvedValue({
        threadId: "thread-copy",
        workspaceId: "workspace-source",
        targetId: "target-source",
      }),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, {} as EventStreamTransport);

    await expect(
      store.createThreadFromSettings("thread-source", {
        title: "New thread",
      }),
    ).resolves.toEqual({
      threadId: "thread-copy",
      workspaceId: "workspace-source",
      targetId: "target-source",
    });
    expect(api.createThreadFromSettings).toHaveBeenCalledWith("thread-source", {
      title: "New thread",
      mutationId: expect.any(String),
    });
    expect(store.workspaceIdForThread("thread-copy")).toBe("workspace-source");
  });

  it("retains one settings-copy mutation identity across a failed UI lifecycle", async () => {
    const api = {
      createThreadFromSettings: vi
        .fn()
        .mockRejectedValueOnce(new Error("Response lost"))
        .mockResolvedValueOnce({
          threadId: "thread-copy",
          workspaceId: "workspace-source",
          targetId: "target-source",
        }),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, {} as EventStreamTransport);
    const request = { title: "New thread" };

    await expect(
      store.createThreadFromSettings("thread-source", request),
    ).rejects.toThrow("Response lost");
    const firstMutationId = vi.mocked(api.createThreadFromSettings).mock
      .calls[0]![1].mutationId;

    await expect(
      store.createThreadFromSettings("thread-source", request),
    ).resolves.toMatchObject({ threadId: "thread-copy" });
    expect(api.createThreadFromSettings).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(api.createThreadFromSettings).mock.calls[1]![1].mutationId,
    ).toBe(firstMutationId);
  });

  it("publishes settings-copy pending state across UI surfaces", async () => {
    let resolveCopy!: (result: {
      threadId: string;
      workspaceId: string;
      targetId: string;
    }) => void;
    const pendingCopy = new Promise<{
      threadId: string;
      workspaceId: string;
      targetId: string;
    }>((resolve) => {
      resolveCopy = resolve;
    });
    const api = {
      createThreadFromSettings: vi.fn(() => pendingCopy),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, {} as EventStreamTransport);
    const pendingSnapshots: string[][] = [];
    const unsubscribe = store.subscribe(() => {
      pendingSnapshots.push([
        ...store.getSnapshot().pendingThreadConfigurationCopySourceIds,
      ]);
    });

    const copy = store.createThreadFromSettings("thread-source", {
      title: "New thread",
    });
    expect(store.getSnapshot().pendingThreadConfigurationCopySourceIds).toEqual(
      ["thread-source"],
    );

    resolveCopy({
      threadId: "thread-copy",
      workspaceId: "workspace-source",
      targetId: "target-source",
    });
    await copy;
    expect(store.getSnapshot().pendingThreadConfigurationCopySourceIds).toEqual(
      [],
    );
    expect(pendingSnapshots).toEqual([["thread-source"], []]);
    unsubscribe();
  });
});

describe("ApplicationClientStore bulk inventory", () => {
  const confirmedTargets = [
    { threadId: "thread-a", expectedRevision: 3 },
    { threadId: "thread-b", expectedRevision: 7 },
  ];
  const impact = {
    action: "park" as const,
    targets: [
      { ...confirmedTargets[0]!, inventoryState: "active" as const },
      { ...confirmedTargets[1]!, inventoryState: "parked" as const },
    ],
    targetCount: 2,
    pendingQuestionCount: 0,
    affectedCount: 1,
    unchangedCount: 1,
    blockers: { items: [], total: 0, omitted: 0 },
    openTasks: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
    stashedPromptCount: 2,
    available: true,
  };

  it("requests authoritative impact in the supplied roster order", async () => {
    const api = {
      getBulkInventoryImpact: vi.fn().mockResolvedValue(impact),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, {} as EventStreamTransport);

    await expect(
      store.getBulkInventoryImpact("park", ["thread-b", "thread-a"]),
    ).resolves.toBe(impact);
    expect(api.getBulkInventoryImpact).toHaveBeenCalledWith({
      action: "park",
      threadIds: ["thread-b", "thread-a"],
    });
  });

  it("constructs one frozen confirmed request for exact retries", async () => {
    const api = {
      mutateBulkInventory: vi
        .fn()
        .mockRejectedValueOnce(new Error("Response lost"))
        .mockResolvedValueOnce({ changedThreadIds: ["thread-a"] }),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, {} as EventStreamTransport);
    const request = store.createBulkInventoryMutationRequest(impact);

    expect(request).toMatchObject({
      action: "park",
      targets: confirmedTargets,
      expectedStashedPromptCount: 2,
      mutationId: expect.any(String),
    });
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.targets)).toBe(true);

    await expect(store.mutateBulkInventory(request)).rejects.toThrow(
      "Response lost",
    );
    await expect(store.mutateBulkInventory(request)).resolves.toEqual({
      changedThreadIds: ["thread-a"],
    });
    expect(api.mutateBulkInventory).toHaveBeenNthCalledWith(1, request);
    expect(api.mutateBulkInventory).toHaveBeenNthCalledWith(2, request);
  });
  it("freezes the reviewed task snapshot in completion requests and replaces it only on a new confirmation", () => {
    const store = new ApplicationClientStore(
      {} as ApiClient,
      {} as EventStreamTransport,
    );
    const reviewed = {
      ...impact,
      action: "archive" as const,
      openTasks: { snapshot: "a".repeat(64), items: [], total: 1, omitted: 1 },
    };
    const request = store.createBulkInventoryMutationRequest(reviewed, {
      openTaskDisposition: "complete",
    });
    expect(request).toMatchObject({
      openTaskDisposition: "complete",
      expectedOpenTaskSnapshot: "a".repeat(64),
    });
    reviewed.openTasks.snapshot = "b".repeat(64);
    expect(request).toMatchObject({ expectedOpenTaskSnapshot: "a".repeat(64) });
    const refreshed = store.createBulkInventoryMutationRequest(reviewed, {
      openTaskDisposition: "complete",
    });
    expect(refreshed).toMatchObject({ expectedOpenTaskSnapshot: "b".repeat(64) });
    expect(refreshed.mutationId).not.toBe(request.mutationId);
  });

  it.each(["unpark", "settle", "unsettle"] as const)(
    "creates a revision-only %s request for the complete reviewed roster",
    (action) => {
      const store = new ApplicationClientStore({} as ApiClient, {} as EventStreamTransport);
      const request = store.createBulkInventoryMutationRequest({ ...impact, action }, {
        openTaskDisposition: "complete",
      });
      expect(request).toEqual({ action, targets: confirmedTargets, mutationId: expect.any(String) });
      expect(request.targets.every(Object.isFrozen)).toBe(true);
    },
  );

  it("omits all task confirmation fields when parking even with a supplied task choice", () => {
    const store = new ApplicationClientStore(
      {} as ApiClient,
      {} as EventStreamTransport,
    );
    const request = store.createBulkInventoryMutationRequest({
      ...impact,
      openTasks: { snapshot: "a".repeat(64), items: [], total: 10_001, omitted: 10_001 },
    }, { openTaskDisposition: "complete" });
    expect(request).toEqual({
      action: "park",
      targets: confirmedTargets,
      expectedStashedPromptCount: impact.stashedPromptCount,
      mutationId: expect.any(String),
    });
  });

  it.each(["park"] as const)(
    "passes the reviewed completion snapshot to a single-thread %s",
    async (action) => {
      const api = {
        mutateInventory: vi.fn().mockResolvedValue(undefined),
      } as unknown as ApiClient;
      const store = new ApplicationClientStore(api, {} as EventStreamTransport);
      const thread = { id: "thread-a", inventoryRevision: 3 } as Parameters<
        ApplicationClientStore["mutateInventory"]
      >[0];
      await store.mutateInventory(thread, action, {
        expectedStashedPromptCount: 0,
        openTaskDisposition: "complete",
        expectedOpenTaskSnapshot: "a".repeat(64),
      });
      expect(api.mutateInventory).toHaveBeenCalledWith(
        "thread-a",
        expect.objectContaining({
          action,
          openTaskDisposition: "complete",
          expectedOpenTaskSnapshot: "a".repeat(64),
        }),
      );
    },
  );

  it("passes the reviewed family completion snapshot to the archive API", async () => {
    const api = {
      archiveThreads: vi
        .fn()
        .mockResolvedValue({ archivedThreadIds: ["thread-a", "thread-b"] }),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, {} as EventStreamTransport);
    await store.archiveThreads("thread-a", {
      action: "archive_family", mutationId: crypto.randomUUID(), expectedRevision: 3, expectedPendingQuestionCount: 0,
      expectedStashedPromptCount: 0,
      openTaskDisposition: "complete",
      expectedOpenTaskSnapshot: "b".repeat(64),
      executionWorkspaceDisposition: { kind: "keep" },
    });
    expect(api.archiveThreads).toHaveBeenCalledWith(
      "thread-a",
      expect.objectContaining({
        action: "archive_family",
        openTaskDisposition: "complete",
        expectedOpenTaskSnapshot: "b".repeat(64),
      }),
    );
  });

});
