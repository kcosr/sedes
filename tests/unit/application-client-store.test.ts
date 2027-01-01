// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../src/client/api/ApiClient.js";
import type { EventStreamTransport } from "../../src/client/api/EventStreamTransport.js";
import { ApplicationClientStore } from "../../src/client/stores/ApplicationClientStore.js";
import {
  SEDES_CLIENT_PROTOCOL_VERSION,
  type ApplicationEventEnvelope,
  type NormalizedApplicationSession,
  type NormalizedApplicationSnapshot,
  type NormalizedApplicationThreadSummary,
  type NormalizedThreadDescendantsPage,
} from "../../src/shared/index.js";
import { SEDES_VERSION } from "../../src/shared/version.js";

const now = "2026-07-30T15:00:00.000Z";

function thread(id: string, title = id): NormalizedApplicationThreadSummary {
  return {
    id,
    workspaceId: "workspace-1",
    targetId: "target-1",
    title: { text: title },
    backend: { label: { text: "Pi" }, brand: "pi" },
    backingState: "bound",
    inventoryState: "active",
    inventoryRevision: 1,
    preferredWorktree: null,
    preferredWorktreeRevision: 0,
    pinned: false,
    pinRevision: 3,
    groupId: null,
    groupAssignmentRevision: 0,
    bookmarkRevision: 0,
    turnBookmarkCount: 0,
    nonArchivedWorkpadCount: 0,
    threadRevision: 1,
    runState: "idle",
    terminalSummary: { runningCount: 0, retainedCount: 0 },
    queuedInputCount: 0,
    stashedPromptCount: 0,
    pendingQuestionCount: 0,
    available: true,
    lastActivityAt: now,
    stateChangedAt: now,
    automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
    attention: {
      wake: null,
      automationContext: null,
      unseenCompletion: null,
      queueFailure: false,
    },
  };
}

function snapshot(): NormalizedApplicationSnapshot {
  const root = thread("root", "Source context");
  const child = thread("child", "Needle result");
  return {
    advisories: [],
    accountUsages: [],
    environments: [
      {
        id: "environment-1",
        kind: "local" as const,
        label: { text: "Machine" },
        available: true,
        directoryBrowsing: "available" as const,
      },
    ],
    projects: [{ id: "project-1", name: "Project", revision: 0 }],
    workspaces: [
      {
        id: "workspace-1",
        environmentId: "environment-1",
        projectId: "project-1",
        label: { text: "Workspace" },
        displayPath: { text: "/workspace" },
        available: true,
      },
    ],
    threads: [root, child],
    forkOrigins: [
      {
        childThreadId: "child",
        sourceThreadId: "root",
        sourceTurnId: "turn-root",
        sourceTurnCompletedAt: "2026-07-30T14:59:00.000Z",
        boundaryKind: "completed_turn_inclusive",
        originKind: "user_fork",
        initiatingAgentThreadId: null,
        initiatingToolClientId: null,
        branchMethod: "provider_native",
        createdAt: now,
      },
    ],
    lineagePlacements: [
      {
        childThreadId: "child",
        mode: "nested_under_source",
        revision: 2,
        updatedAt: now,
      },
    ],
    groups: [],
    lineageFamilies: [],
    executionTargets: [
      {
        backendInstanceId: "backend-1",
        id: "target-1",
        environmentId: "environment-1",
        label: { text: "Local SDK" },
        backend: { label: { text: "Pi" }, brand: "pi" },
        workspaceExecution: { kind: "direct_only" },
        available: true,
      },
    ],
    defaultNewThreadTargetId: null,
    tasks: [],
  };
}

function session(providerPulseEnabled = true): NormalizedApplicationSession {
  return {
    clientProtocolVersion: SEDES_CLIENT_PROTOCOL_VERSION,
    version: SEDES_VERSION,
    csrfToken: "csrf",
    experimentalUsageEnabled: false,
    providerPulseEnabled,
  };
}

function snapshotEnvelope(): ApplicationEventEnvelope {
  return {
    eventId: "00000000-0000-4000-8000-000000000001.0",
    applicationGeneration: "generation-1",
    event: {
      type: "snapshot",
      generation: "generation-1",
      snapshot: snapshot(),
    },
  };
}

const transport = {
  subscribeApplication: (input: {
    onEnvelope: (envelope: ApplicationEventEnvelope) => void;
  }) => {
    input.onEnvelope(snapshotEnvelope());
    return { close: () => undefined };
  },
  subscribeThread: () => {
    throw new Error("not used");
  },
  reconnectAll: () => undefined,
  closeAll: () => undefined,
} as unknown as EventStreamTransport;

describe("ApplicationClientStore lineage", () => {
  it("retains Provider Pulse availability from session metadata", async () => {
    const api = {
      session: vi.fn(async () => session(false)),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);

    await store.initialize();

    expect(store.getSnapshot().providerPulseEnabled).toBe(false);
  });

  it("mutates pin state against its independent revision", async () => {
    const mutateThreadPin = vi.fn(async () => undefined);
    const store = new ApplicationClientStore(
      { mutateThreadPin } as unknown as ApiClient,
      transport,
    );
    const summary = thread("pin-me");

    await store.setThreadPinned(summary, true);

    expect(mutateThreadPin).toHaveBeenCalledWith(summary.id, {
      pinned: true,
      expectedRevision: summary.pinRevision,
      mutationId: expect.any(String),
    });
  });

  it("requires a confirmed stash count before parking", async () => {
    const mutateInventory = vi.fn(async () => undefined);
    const api = {
      session: vi.fn(async () => session()),
      mutateInventory,
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    const root = snapshot().threads[0]!;

    await expect(store.mutateInventory(root, "park")).rejects.toThrow(
      "confirmed stashed-prompt count",
    );
    expect(mutateInventory).not.toHaveBeenCalled();
  });

  it("snoozes with a deadline and a trimmed optional reminder", async () => {
    const mutateInventory = vi.fn(async () => undefined);
    const api = {
      session: vi.fn(async () => session()),
      mutateInventory,
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    const root = snapshot().threads[0]!;

    await expect(store.mutateInventory(root, "snooze")).rejects.toThrow(
      "A snooze deadline is required",
    );
    await store.mutateInventory(root, "snooze", {
      snoozedUntil: "2026-10-09T09:00:00.000Z",
      wakeReminder: "  Review this result  ",
    });
    await store.mutateInventory(root, "snooze", {
      snoozedUntil: "2026-10-09T09:00:00.000Z",
      wakeReminder: "   ",
    });

    expect(mutateInventory).toHaveBeenCalledTimes(2);
    expect(mutateInventory).toHaveBeenNthCalledWith(1, root.id, {
      action: "snooze",
      snoozedUntil: "2026-10-09T09:00:00.000Z",
      wakeReminder: "Review this result",
      expectedRevision: root.inventoryRevision,
      mutationId: expect.any(String),
    });
    expect(mutateInventory).toHaveBeenNthCalledWith(2, root.id, {
      action: "snooze",
      snoozedUntil: "2026-10-09T09:00:00.000Z",
      expectedRevision: root.inventoryRevision,
      mutationId: expect.any(String),
    });
  });

  it("forwards an explicit open-task disposition when parking", async () => {
    const mutateInventory = vi.fn(async () => undefined);
    const api = {
      session: vi.fn(async () => session()),
      mutateInventory,
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    const root = snapshot().threads[0]!;

    await store.mutateInventory(root, "park", {
      openTaskDisposition: "move_to_global",
      expectedStashedPromptCount: 2,
    });

    expect(mutateInventory).toHaveBeenCalledWith(root.id, {
      action: "park",
      expectedRevision: root.inventoryRevision,
      mutationId: expect.any(String),
      expectedStashedPromptCount: 2,
      openTaskDisposition: "move_to_global",
    });
  });

  it("forwards archive workspace disposition and lifecycle revisions", async () => {
    const archiveThreads = vi.fn(async () => ({ archivedThreadIds: ["root-thread"] }));
    const getThreadExecutionWorkspace = vi.fn(async () => ({
      kind: "direct" as const,
    }));
    const deleteThreadExecutionWorkspace = vi.fn(async () => ({
      state: "deleted" as const,
      allocationRevision: 4,
      operationId: "10000000-0000-4000-8000-000000000001",
    }));
    const importThreadExecutionWorkspace = vi.fn(async () => ({
      branch: "sedes/thread",
      headOid: "a".repeat(40),
      sourceRepositoryPath: "/repo",
    }));
    const handoffThreadExecutionWorkspace = vi.fn(async () => ({
      state: "retained" as const,
      allocationRevision: 4,
      workspacePath: "/sandbox/repo",
      branch: "sedes/thread",
    }));
    const api = {
      session: vi.fn(async () => session()),
      archiveThreads,
      getThreadExecutionWorkspace,
      deleteThreadExecutionWorkspace,
      importThreadExecutionWorkspace,
      handoffThreadExecutionWorkspace,
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    const root = snapshot().threads[0]!;

    await store.archiveThreads(root.id, {
      action: "archive", expectedRevision: root.inventoryRevision, mutationId: crypto.randomUUID(), expectedPendingQuestionCount: 0,
      expectedOpenTaskSnapshot: "a".repeat(64),
      expectedStashedPromptCount: 0,
      executionWorkspaceDisposition: {
        kind: "delete",
        expectedRevision: 3,
        operationId: "10000000-0000-4000-8000-000000000002",
      },
    });
    await store.getThreadExecutionWorkspace(root.id);
    await store.deleteThreadExecutionWorkspace(root.id, 3);
    await store.importThreadExecutionWorkspace(root.id, 3);
    await store.handoffThreadExecutionWorkspace(root.id, 3);

    expect(archiveThreads).toHaveBeenCalledWith(
      root.id,
      expect.objectContaining({
        action: "archive",
        executionWorkspaceDisposition: {
          kind: "delete",
          expectedRevision: 3,
          operationId: "10000000-0000-4000-8000-000000000002",
        },
      }),
    );
    expect(getThreadExecutionWorkspace).toHaveBeenCalledWith(root.id);
    for (const method of [
      deleteThreadExecutionWorkspace,
      importThreadExecutionWorkspace,
      handoffThreadExecutionWorkspace,
    ]) {
      expect(method).toHaveBeenCalledWith(root.id, {
        expectedRevision: 3,
        operationId: expect.any(String),
      });
    }
  });

  it("uses the normalized impact read and family archive mutation", async () => {
    const impact = {
      descendantCount: 2,
      pendingQuestions: { root: 0, descendants: 0 },
      stashedPrompts: { root: 1, descendants: 2 },
      openTasks: {
        root: { items: [], total: 0, omitted: 0 },
        descendants: { items: [], total: 0, omitted: 0 },
      },
      archiveOnly: { available: true as const },
      archiveAll: { available: true as const },
    };
    const getThreadArchiveImpact = vi.fn(async () => impact);
    const archiveThreads = vi.fn(async () => ({
      archivedThreadIds: ["root-thread", "child-thread"],
    }));
    const api = {
      session: vi.fn(async () => session()),
      getThreadArchiveImpact,
      archiveThreads,
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();
    const root = snapshot().threads[0]!;

    await expect(store.getThreadArchiveImpact(root.id)).resolves.toEqual(
      impact,
    );
    await expect(
      store.archiveThreads(root.id, {
        action: "archive_family", expectedRevision: root.inventoryRevision, mutationId: crypto.randomUUID(),
        expectedOpenTaskSnapshot: "a".repeat(64), expectedPendingQuestionCount: 0,
        expectedStashedPromptCount: 3,
        executionWorkspaceDisposition: { kind: "keep" },
      }),
    ).resolves.toEqual(["root-thread", "child-thread"]);

    expect(getThreadArchiveImpact).toHaveBeenCalledWith(root.id);
    expect(archiveThreads).toHaveBeenCalledWith(root.id, {
      action: "archive_family", expectedOpenTaskSnapshot: "a".repeat(64), expectedPendingQuestionCount: 0,
      expectedRevision: root.inventoryRevision,
      expectedStashedPromptCount: 3,
      executionWorkspaceDisposition: { kind: "keep" },
      mutationId: expect.any(String),
    });
  });

  it("forwards the caller-owned force-reset mutation id", async () => {
    const impact = {
      blockerFingerprint: "f".repeat(64),
      resettable: true,
      blockers: [{ kind: "fork_origin" as const, count: 1 }],
      affectedThreads: [{ threadId: "root", title: "Root" }],
      warnings: [],
    };
    const getThreadForceResetImpact = vi.fn(async () => impact);
    const forceResetThread = vi.fn(async () => ({
      resetAt: 1,
      blockerFingerprint: impact.blockerFingerprint,
      resetBlockers: impact.blockers,
      affectedThreadIds: impact.affectedThreads.map(({ threadId }) => threadId),
    }));
    const api = {
      session: vi.fn(async () => session()),
      getThreadForceResetImpact,
      forceResetThread,
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();

    await expect(store.getThreadForceResetImpact("root")).resolves.toEqual(
      impact,
    );
    const mutationId = "10000000-0000-4000-8000-000000000007";
    await store.forceResetThread("root", impact.blockerFingerprint, mutationId);

    expect(getThreadForceResetImpact).toHaveBeenCalledWith("root");
    expect(forceResetThread).toHaveBeenCalledWith(
      "root",
      impact.blockerFingerprint,
      mutationId,
    );
  });

  it("keeps nested ancestors as search context", async () => {
    const api = {
      session: vi.fn(async () => session()),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();

    store.setSearch("needle");

    expect(
      store
        .getSnapshot()
        .visibleThreads.map(({ id }) => id)
        .sort(),
    ).toEqual(["child", "root"]);
  });

  it("lists a matching nested ancestor once, in inventory order", async () => {
    const api = {
      session: vi.fn(async () => session()),
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();

    // Both titles match, and "root" is also the nested child's ancestor.
    store.setSearch("e");

    expect(store.getSnapshot().visibleThreads.map(({ id }) => id)).toEqual([
      "child",
      "root",
    ]);
  });

  it("refreshes paged forks only when the unread setting changes and rejects superseded results", async () => {
    let release!: (page: NormalizedThreadDescendantsPage) => void;
    const child = (id: string) => ({
      thread: thread(id),
      origin: { ...snapshot().forkOrigins[0]!, childThreadId: id },
      placement: { ...snapshot().lineagePlacements[0]!, childThreadId: id },
    });
    const listThreadDescendants = vi.fn<ApiClient["listThreadDescendants"]>()
      .mockResolvedValueOnce({ descendants: [child("old")], nextCursor: "second" })
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ descendants: [child("fresh")], nextCursor: "second" })
      .mockResolvedValueOnce({ descendants: [child("other")] });
    const store = new ApplicationClientStore({
      session: vi.fn(async () => session()), listThreadDescendants,
    } as unknown as ApiClient, transport);
    await store.initialize();
    const replace = (sequence: number, show: boolean) => {
      const next = {
        ...snapshot(), lineageFamilies: [{ sourceThreadId: "root", descendantCount: 3 }],
        ...(show && { showDelegatedUnread: true }),
      };
      expect(store.normalized.apply({
        ...snapshotEnvelope(),
        eventId: `00000000-0000-4000-8000-000000000001.${sequence}`,
        event: { type: "snapshot", generation: "generation-1", snapshot: next },
      })).toEqual({ kind: "applied" });
    };
    await store.loadMoreDescendants("root");
    replace(1, false);
    expect(listThreadDescendants).toHaveBeenCalledTimes(1);
    const superseded = store.loadMoreDescendants("root");
    replace(2, true);
    const children = () => store.getSnapshot().descendantPages.root?.descendants.map(d => d.thread.id);
    expect(children()).toEqual([]);
    await vi.waitFor(() => expect(children()).toEqual(["fresh", "other"]));
    release({ descendants: [child("superseded")] });
    await superseded;
    expect(children()).toEqual(["fresh", "other"]);
    expect(listThreadDescendants).toHaveBeenCalledTimes(4);
    store.dispose();
  });

  it("keeps every requested family and page across a second toggle during a refresh", async () => {
    let release!: (page: NormalizedThreadDescendantsPage) => void;
    const listThreadDescendants = vi.fn<ApiClient["listThreadDescendants"]>()
      .mockResolvedValueOnce({ descendants: [], nextCursor: "second" })
      .mockResolvedValueOnce({ descendants: [] })
      .mockResolvedValueOnce({ descendants: [] })
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ descendants: [], nextCursor: "new-second" })
      .mockResolvedValueOnce({ descendants: [] })
      .mockResolvedValueOnce({ descendants: [] });
    const store = new ApplicationClientStore({
      session: vi.fn(async () => session()), listThreadDescendants,
    } as unknown as ApiClient, transport);
    await store.initialize();
    await store.loadMoreDescendants("root");
    await store.loadMoreDescendants("root");
    await store.loadMoreDescendants("child");
    for (const sequence of [1, 2]) {
      const next = {
        ...snapshot(), ...(sequence === 1 && { showDelegatedUnread: true }),
        lineageFamilies: ["root", "child"].map(sourceThreadId => ({ sourceThreadId, descendantCount: 100 })),
      };
      expect(store.normalized.apply({
        ...snapshotEnvelope(),
        eventId: `00000000-0000-4000-8000-000000000001.${sequence}`,
        event: { type: "snapshot", generation: "generation-1", snapshot: next },
      })).toEqual({ kind: "applied" });
    }
    release({ descendants: [], nextCursor: "obsolete" });
    await vi.waitFor(() => expect(store.getSnapshot().descendantPages.child?.loaded).toBe(true));
    expect(listThreadDescendants.mock.calls.slice(3)).toEqual([
      ["root", { pageSize: 50 }], ["root", { pageSize: 50 }],
      ["root", { pageSize: 50, cursor: "new-second" }], ["child", { pageSize: 50 }],
    ]);
    store.dispose();
  });

  it("coalesces bounded descendant pages and forwards placement revisions", async () => {
    let release!: (page: NormalizedThreadDescendantsPage) => void;
    const listThreadDescendants = vi.fn(
      () =>
        new Promise<NormalizedThreadDescendantsPage>(
          (resolve) => (release = resolve),
        ),
    );
    const updateThreadLineagePlacement = vi.fn(
      async () => snapshot().lineagePlacements[0]!,
    );
    const api = {
      session: vi.fn(async () => session()),
      listThreadDescendants,
      updateThreadLineagePlacement,
    } as unknown as ApiClient;
    const store = new ApplicationClientStore(api, transport);
    await store.initialize();

    const first = store.loadMoreDescendants("root");
    const second = store.loadMoreDescendants("root");
    expect(first).toBe(second);
    expect(listThreadDescendants).toHaveBeenCalledWith("root", {
      pageSize: 50,
    });
    const current = snapshot();
    release({
      descendants: [
        {
          thread: current.threads.find(({ id }) => id === "child")!,
          origin: current.forkOrigins[0]!,
          placement: current.lineagePlacements[0]!,
        },
      ],
    });
    await Promise.all([first, second]);
    expect(store.getSnapshot().descendantPages.root).toMatchObject({
      descendants: [],
      loading: false,
      loaded: true,
    });

    const placement = snapshot().lineagePlacements[0]!;
    await store.updateLineagePlacement(placement, "top_level");
    expect(updateThreadLineagePlacement).toHaveBeenCalledWith("child", {
      mode: "top_level",
      expectedRevision: 2,
      mutationId: expect.any(String),
    });
  });
});
