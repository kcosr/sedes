import { describe, expect, it, vi } from "vitest";
import type { ApplicationThreadDurableSummary } from "../../src/server/application/application-snapshot-service.js";
import { ScopedApplicationEventHubs } from "../../src/server/events/application-event-hub.js";
import type { NormalizedApplicationThreadSummary } from "../../src/shared/protocol/application.js";
import { ApplicationSnapshotService, ApplicationSnapshotPublicationBoundary } from "../../src/server/application/application-snapshot-service.js";
import type { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import type { RequestScope } from "../../src/server/identity/identity-provider.js";

const scope: RequestScope = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  principalId: "10000000-0000-4000-8000-000000000002",
};

function thread(
  id: string,
  workspaceId: string,
  lastActivityAt: string,
): ApplicationThreadDurableSummary {
  return {
    id,
    workspaceId,
    targetId:
      workspaceId === "workspace-local" ? "target-local" : "target-remote",
    title: { text: id },
    backend: { label: { text: "Pi" }, brand: "pi" },
    backingState: "bound",
    inventoryState: "active",
    inventoryRevision: 0,
    pinned: false,
    pinRevision: 0,
    preferredWorktree: null,
    preferredWorktreeRevision: 0,
    bookmarkRevision: 0,
    turnBookmarkCount: 0,
    nonArchivedWorkpadCount: 0,
    groupId: null,
    groupAssignmentRevision: 0,
    threadRevision: 0,
    available: true,
    lastActivityAt,
    stateChangedAt: lastActivityAt,
    automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
    queuedInputCount: 0,
    stashedPromptCount: 0,
    pendingQuestionCount: 0,
    attention: {
      wake: null,
      automationContext: null,
      unseenCompletion: null,
      queueFailure: false,
    },
  };
}

describe("ApplicationSnapshotService", () => {
  it("reads one scoped summary outside the bootstrap without capturing inventory or attaching a runtime", async () => {
    const id = "older-fork";
    const durable = thread(id, "workspace-local", "2026-08-04T00:00:00.000Z");
    const listByIds = vi.fn((requestedScope: RequestScope, ids: readonly string[]) => requestedScope === scope && ids[0] === id ? [durable] : []);
    const loaded = vi.fn(async () => ({ runState: "reconciling" as const }));
    const currentInventoryTurn = vi.fn(() => "turn-1");
    const capture = vi.fn();
    const service = new ApplicationSnapshotService({ currentInventoryTurn } as unknown as InventoryRepository,
      { list: capture, listByIds, showDelegatedUnread: () => false, forkSelectionSaturated: () => false, structure: () => undefined },
      { captureLoadedState: loaded }, {} as never, {} as never, {} as never, {} as never, () => "available",
      { summariesByThread: () => new Map([[id, { runningCount: 1, retainedCount: 0 }]]) });
    expect(await service.readThreadSummary(scope, id)).toMatchObject({ id, runState: "reconciling", inventoryTurnId: "turn-1", terminalSummary: { runningCount: 1 } });
    expect(currentInventoryTurn).toHaveBeenCalledWith(scope, id);
    expect(listByIds).toHaveBeenCalledWith(scope, [id]);
    expect(capture).not.toHaveBeenCalled();
    expect(await service.readThreadSummary({ ...scope, principalId: "different" }, id)).toBeUndefined();
    expect(await service.readThreadSummary(scope, "missing")).toBeUndefined();
    expect(loaded).toHaveBeenCalledTimes(1);
    expect(loaded).toHaveBeenCalledWith(scope, id, { presentation: true });
  });

  it("projects every scoped environment and gathers threads from each one", async () => {
    const list = vi.fn((_scope: RequestScope, environmentId: string) =>
      environmentId === "environment-local"
        ? [
            thread(
              "thread-local",
              "workspace-local",
              "2026-08-04T00:00:00.000Z",
            ),
          ]
        : [
            thread(
              "thread-remote",
              "workspace-remote",
              "2026-08-05T00:00:00.000Z",
            ),
          ],
    );
    const inventory = {
      currentInventoryTurn: (requestedScope: RequestScope, id: string) => requestedScope === scope && id === "thread-local" ? "turn-1" : undefined,
      listEnvironments: () => [
        {
          id: "environment-local",
          kind: "local",
          label: "This machine",
          availability: "available",
          diagnosticCode: null,
        },
        {
          id: "environment-ssh",
          kind: "ssh",
          label: "Build host",
          availability: "unavailable",
          diagnosticCode: "ssh_unreachable",
        },
      ],
      listActiveProjects: () => [{ id: "project-1", name: "Project", revision: 0 }],
      listWorkspaces: () => [
        {
          id: "workspace-local",
          environmentId: "environment-local",
          projectId: "project-1",
          canonicalPath: "/work/local",
          displayName: "Local workspace",
          availability: "available",
        },
        {
          id: "workspace-remote",
          environmentId: "environment-ssh",
          projectId: "project-1",
          canonicalPath: "/work/remote",
          displayName: "Remote workspace",
          availability: "available",
        },
      ],
    } as unknown as InventoryRepository;
    const service = new ApplicationSnapshotService(
      inventory,
      { list, listByIds: () => [], showDelegatedUnread: () => true, forkSelectionSaturated: () => false, structure: () => undefined },
      { captureLoadedState: async () => ({ runState: "running" }) },
      {
        read: async () => ({
          executionTargets: [
            {
              backendInstanceId: "backend-1",
              id: "target-local",
              environmentId: "environment-local",
              label: { text: "Local Pi" },
              backend: { label: { text: "Pi" }, brand: "pi" },
              workspaceExecution: { kind: "direct_only" },
              available: true,
            },
            {
              backendInstanceId: "backend-1",
              id: "target-remote",
              environmentId: "environment-ssh",
              label: { text: "Remote Pi" },
              backend: { label: { text: "Pi" }, brand: "pi" },
              workspaceExecution: { kind: "direct_only" },
              available: true,
            },
            {
              backendInstanceId: "backend-1",
              id: "target-remote-required",
              environmentId: "environment-ssh",
              label: { text: "Remote Codex" },
              backend: { label: { text: "Codex" }, brand: "codex" },
              workspaceExecution: { kind: "direct_only" },
              available: true,
            },
          ],
          defaultTargetId: "target-remote",
        }),
        requireSelectable: async () => undefined,
        environmentAvailabilityDisposition: (_scope, targetId) =>
          targetId === "target-remote"
            ? "active_preflight"
            : "requires_available_environment",
      },
      {
        list: () => ({
          forkOrigins: [],
          lineagePlacements: [],
          lineageFamilies: [],
        }),
      },
      {
        listAssociated: () => [],
        listAssociatedByThread: () => [],
        findAssociated: () => undefined,
      },
      { list: () => [] },
      (_scope, environmentId) =>
        environmentId === "environment-local" ? "available" : "unavailable",
      {
        summariesByThread: (_scope, threadIds) =>
          new Map(
            threadIds.map((threadId) => [
              threadId,
              threadId === "thread-remote"
                ? { runningCount: 1, retainedCount: 2 }
                : { runningCount: 0, retainedCount: 0 },
            ]),
          ),
      },
    );

    const snapshot = await service.capture(scope);
    expect(snapshot.showDelegatedUnread).toBe(true);

    expect(list.mock.calls.map(([, environmentId]) => environmentId)).toEqual([
      "environment-local",
      "environment-ssh",
    ]);
    expect(snapshot.environments).toEqual([
      {
        id: "environment-local",
        kind: "local",
        label: { text: "This machine" },
        available: true,
        directoryBrowsing: "available",
      },
      {
        id: "environment-ssh",
        kind: "ssh",
        label: { text: "Build host" },
        available: false,
        directoryBrowsing: "unavailable",
        diagnostic: { text: "ssh_unreachable" },
      },
    ]);
    expect(snapshot.threads.map(({ id }) => id)).toEqual([
      "thread-remote",
      "thread-local",
    ]);
    expect(snapshot.threads[0]).not.toHaveProperty("inventoryTurnId");
    expect(snapshot.threads[1]).toMatchObject({ runState: "running", inventoryTurnId: "turn-1" });
    expect(snapshot.threads[0]?.terminalSummary).toEqual({
      runningCount: 1,
      retainedCount: 2,
    });
    expect(snapshot.executionTargets).toHaveLength(3);
    expect(snapshot.executionTargets[1]).toMatchObject({
      id: "target-remote",
      available: true,
    });
    expect(snapshot.executionTargets[2]).toMatchObject({
      id: "target-remote-required",
      available: false,
      unavailableReason: {
        text: "The execution environment is unavailable.",
      },
    });
    expect(snapshot.defaultNewThreadTargetId).toBe("target-remote");
  });

  it("omits targets and quota from removed empty hosts while preserving disabled targets and retained thread history", async () => {
    const accountUsages = ["environment-local", "environment-ssh", "environment-empty"].map(executionEnvironmentId => ({
      backendInstanceId: `backend-${executionEnvironmentId}`, executionEnvironmentId,
      capturedAt: 1_000, accountId: "account", plan: "Pro", includedUsageAllowed: true,
      windows: [{ scope: { kind: "account" as const }, remainingPercent: 25, durationMinutes: 10_080, resetsAt: 2_000 }],
    }));
    const service = new ApplicationSnapshotService(
      {
        listEnvironments: () => [
          { id: "environment-local", kind: "local", label: "This machine", availability: "available", diagnosticCode: null },
          { id: "environment-ssh", kind: "ssh", label: "Retained host", availability: "unavailable", diagnosticCode: "configuration_removed" },
        ],
        listActiveProjects: () => [{ id: "project-1", name: "Project", revision: 0 }],
        listWorkspaces: () => [{
          id: "workspace-remote", environmentId: "environment-ssh", projectId: "project-1", canonicalPath: "/work/retained",
          displayName: "Retained workspace", availability: "unavailable",
        }],
      } as unknown as InventoryRepository,
      {
        list: (_scope, environmentId) => environmentId === "environment-ssh"
          ? [thread("thread-retained", "workspace-remote", "2026-08-05T00:00:00.000Z")] : [],
        listByIds: () => [], showDelegatedUnread: () => false, forkSelectionSaturated: () => false, structure: () => undefined,
      },
      { captureLoadedState: async () => undefined },
      {
        read: async () => ({
          // Removed profiles remain durable identities and therefore can still
          // be described by the target reader, even for an empty removed host.
          executionTargets: [
            ["target-local", "environment-local"],
            ["target-remote", "environment-ssh"],
            ["target-empty", "environment-empty"],
          ].map(([id, environmentId]) => ({
            backendInstanceId: "backend-1",
            id: id!, environmentId: environmentId!, label: { text: id! },
            backend: { label: { text: "Pi" }, brand: "pi" as const },
            workspaceExecution: { kind: "direct_only" as const },
            available: false as const, unavailableReason: { text: "This target is disabled." },
          })),
          defaultTargetId: "target-empty",
        }),
        requireSelectable: async () => undefined,
      },
      { list: () => ({ forkOrigins: [], lineagePlacements: [], lineageFamilies: [] }) },
      { listAssociated: () => [], listAssociatedByThread: () => [], findAssociated: () => undefined },
      { list: () => [] },
      () => "unavailable",
      { summariesByThread: () => new Map() },
      undefined,
      { read: () => accountUsages },
    );

    const snapshot = await service.capture(scope);
    expect(snapshot.executionTargets.map(({ id, available }) => ({ id, available }))).toEqual([
      { id: "target-local", available: false },
      { id: "target-remote", available: false },
    ]);
    expect(snapshot.environments.map(({ id }) => id)).toEqual(["environment-local", "environment-ssh"]);
    expect(snapshot.accountUsages).toEqual(accountUsages.slice(0, 2));
    expect(snapshot.threads).toContainEqual(expect.objectContaining({ id: "thread-retained", targetId: "target-remote" }));
    expect(snapshot.defaultNewThreadTargetId).toBeNull();
  });

  it("retains matching thread and task project associations across awaited reads", async () => {
    const movingThreadId = "10000000-0000-4000-8000-000000000004";
    const initialWorkspaceId = "10000000-0000-4000-8000-000000000005";
    const movedWorkspaceId = "10000000-0000-4000-8000-000000000006";
    const projectOf = (workspaceId: string) =>
      workspaceId === initialWorkspaceId
        ? "10000000-0000-4000-8000-000000000007"
        : "10000000-0000-4000-8000-000000000008";
    let currentWorkspaceId = initialWorkspaceId;
    let releaseTargetRead!: () => void;
    const targetReadGate = new Promise<void>((resolve) => {
      releaseTargetRead = resolve;
    });
    const listAssociated = vi.fn(() => [
      {
        tenantId: scope.tenantId,
        ownerPrincipalId: scope.principalId,
        id: "10000000-0000-4000-8000-000000000003",
        scopeKind: "thread" as const,
        projectId: null,
        threadId: movingThreadId,
        associatedProjectId: projectOf(currentWorkspaceId),
        associatedWorkspaceId: currentWorkspaceId,
        title: "Moving thread task",
        details: "",
        pinned: false,
        backlog: false,
        files: [],
        completedAt: null,
        revision: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const service = new ApplicationSnapshotService(
      {
        listEnvironments: () => [
          {
            id: "environment-local",
            kind: "local",
            label: "This machine",
            availability: "available",
            diagnosticCode: null,
          },
        ],
        listActiveProjects: () =>
          [initialWorkspaceId, movedWorkspaceId].map((id) => ({
            id: projectOf(id),
            name: "Project",
            revision: 0,
          })),
        listWorkspaces: () =>
          [initialWorkspaceId, movedWorkspaceId].map((id) => ({
            id,
            environmentId: "environment-local",
            projectId: projectOf(id),
            canonicalPath: `/work/${id}`,
            displayName: id,
            availability: "available",
          })),
      } as unknown as InventoryRepository,
      {
        list: () => [
          {
            ...thread(
              movingThreadId,
              currentWorkspaceId,
              "2026-08-09T00:00:00.000Z",
            ),
            targetId: "target-local",
          },
        ],
        listByIds: () => [], showDelegatedUnread: () => false, forkSelectionSaturated: () => false, structure: () => undefined,
      },
      { captureLoadedState: async () => undefined },
      {
        read: async () => {
          await targetReadGate;
          return {
            executionTargets: [
              {
                backendInstanceId: "backend-1",
                id: "target-local",
                environmentId: "environment-local",
                label: { text: "Local Pi" },
                backend: { label: { text: "Pi" }, brand: "pi" as const },
                workspaceExecution: { kind: "direct_only" as const },
                available: true,
              },
            ],
            defaultTargetId: "target-local",
          };
        },
        requireSelectable: async () => undefined,
        environmentAvailabilityDisposition: () =>
          "requires_available_environment",
      },
      {
        list: () => ({
          forkOrigins: [],
          lineagePlacements: [],
          lineageFamilies: [],
        }),
      },
      {
        listAssociated,
        listAssociatedByThread: () => [],
        findAssociated: () => undefined,
      },
      { list: () => [] },
      () => "available",
      { summariesByThread: () => new Map() },
    );

    const capture = service.capture(scope);
    expect(listAssociated).toHaveBeenCalledTimes(1);

    currentWorkspaceId = movedWorkspaceId;
    releaseTargetRead();
    const snapshot = await capture;

    expect(snapshot.threads[0]?.workspaceId).toBe(initialWorkspaceId);
    expect(snapshot.tasks[0]?.associatedProjectId).toBe(
      projectOf(initialWorkspaceId),
    );
    expect(listAssociated).toHaveBeenCalledTimes(1);
  });
});


it("keeps scoped background counts equivalent in full snapshots and incremental upserts", async () => {
  const durable = thread("background-thread", "workspace-local", "2026-08-04T00:00:00.000Z");
  durable.backend = { label: { text: "Claude" }, brand: "claude" };
  let loaded: { runState: "idle"; backgroundWork?: NormalizedApplicationThreadSummary["backgroundWork"] } | undefined;
  const assertScope = (requested: RequestScope) => expect(requested).toEqual(scope);
  const inventory = {
    listEnvironments: () => [{ id: "environment-local", kind: "local", label: "Local", availability: "available", diagnosticCode: null }],
    listActiveProjects: () => [{ id: "project-1", name: "Project", revision: 0 }],
    listWorkspaces: () => [{ id: "workspace-local", environmentId: "environment-local", projectId: "project-1", canonicalPath: "/workspace", displayName: "Workspace", availability: "available" }],
    isWorkspaceRemoved: () => false,
  } as unknown as InventoryRepository;
  const service = new ApplicationSnapshotService(inventory, {
    showDelegatedUnread: () => false, forkSelectionSaturated: () => false,
    structure: () => ({ environmentId: "environment-local", isFork: false, isForkSource: false }),
    list: (requested) => { assertScope(requested); return [durable]; },
    listByIds: (requested, ids) => { assertScope(requested); return ids.includes(durable.id) ? [durable] : []; },
  }, {
    captureLoadedState: async (requested, id, options) => {
      assertScope(requested); expect(id).toBe(durable.id);
      expect(options).toEqual({ presentation: true });
      return loaded;
    },
  }, {
    read: async () => ({ executionTargets: [{ backendInstanceId: "backend-1", id: "target-local", environmentId: "environment-local", label: { text: "Local" }, backend: { label: { text: "Claude" }, brand: "claude" as const }, workspaceExecution: { kind: "direct_only" as const }, available: true }], defaultTargetId: "target-local" }),
    requireSelectable: async () => undefined,
  }, {
    list: () => ({ forkOrigins: [], lineagePlacements: [], lineageFamilies: [] }),
  }, {
    listAssociated: () => [], listAssociatedByThread: () => [], findAssociated: () => undefined,
  }, { list: () => [] }, () => "available", { summariesByThread: () => new Map() });
  const boundary = new ApplicationSnapshotPublicationBoundary(service, new ScopedApplicationEventHubs());
  const hub = boundary.hub(scope);
  const updates: NormalizedApplicationThreadSummary[] = [];
  hub.subscribe(({ event }) => { if (event.type === "thread_upsert") updates.push(event.thread); });
  try {
    await boundary.checkpoint(scope, hub);
    for (const counts of [{ agents: 2, commands: 1, other: 0 }, { agents: 0, commands: 2, other: 1 }, undefined]) {
      loaded = { runState: "idle", ...(counts ? { backgroundWork: counts } : {}) };
      await boundary.publishThreadChange(scope, durable.id);
      await boundary.flush();
      const captured = (await service.capture(scope)).threads[0];
      expect(updates.at(-1)).toEqual(captured);
      expect(captured?.backgroundWork).toEqual(counts);
      expect(captured?.runState).toBe("idle");
      expect(hub.currentCheckpoint()?.event.snapshot.threads[0]).toEqual(captured);
    }
    loaded = { runState: "idle", backgroundWork: { agents: 1, commands: 1, other: 0 } };
    for (const backingState of ["bound", "unbound", "creating", "creation_unknown"] as const) {
      durable.backingState = backingState;
      durable.available = backingState !== "bound";
      await boundary.publishThreadChange(scope, durable.id);
      await boundary.flush();
      const captured = (await service.capture(scope)).threads[0];
      expect(updates.at(-1)).toEqual(captured);
      expect(captured?.backgroundWork).toBeUndefined();
    }
    durable.backingState = "bound";
    durable.available = true;
    loaded = undefined;
    await boundary.publishThreadChange(scope, durable.id);
    await boundary.flush();
    expect(updates.at(-1)?.backgroundWork).toBeUndefined();
    expect(updates.at(-1)).toEqual((await service.capture(scope)).threads[0]);
  } finally {
    await boundary.close();
  }
});
