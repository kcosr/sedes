import { DomainError } from "../../src/server/domain/errors.js";
import { projectApiError } from "../../src/server/http/errors.js";
import { describe, expect, it, vi } from "vitest";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { databaseSnapshotFixture } from "../support/database-snapshot.js";
import { openOverlayDatabase } from "../../src/server/db/database.js";
import {
  applyBackendNormalizationMigration,
  applyDatabaseMigrations,
  backendNormalizedMigrations,
} from "../../src/server/db/migrate.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { QuestionRequestRepository } from "../../src/server/db/repositories/question-request-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { ProviderFeatureMutationRepository } from "../../src/server/db/repositories/provider-feature-mutation-repository.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { TaskRepository } from "../../src/server/db/repositories/task-repository.js";
import { ThreadBulkInventoryService } from "../../src/server/domain/thread-bulk-inventory-service.js";
import type { ArchivedThreadRuntimeRetirement } from "../../src/server/domain/thread-runtime-archive-retirement.js";
import { ThreadRuntimeRetirementUnprovenError } from "../../src/server/events/thread-runtime-coordinator.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import type { ThreadRunState } from "../../src/shared/protocol/conversation.js";
import { OverlayRepository } from "../support/schema9/overlay-repository.js";
import { ThreadInventoryService } from "../support/schema9/thread-inventory-service.js";

const configuration = parseResolvedBackendConfiguration({
  schemaVersion: 10,
  executionEnvironments: [
    {
      id: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      kind: "local",
      label: "Local",
    },
  ],
  backends: [
    {
      id: "pi-primary",
      kind: "pi",
      label: "Primary Pi",
      enabled: true,
      modelPolicy: { type: "catalog" },
    },
  ],
  targets: [
    {
      id: "local-primary",
      kind: "pi_sdk",
      label: "Primary Local SDK",
      backendInstanceId: "pi-primary",
      executionEnvironmentId: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      enabled: true,
    },
  ],
  defaultTargetId: "local-primary",
});

const migratedThreads = databaseSnapshotFixture(() => {
  const database = openOverlayDatabase(":memory:");
  const scope = new SingleUserIdentityProvider(database).getScope();
  const legacy = new ThreadInventoryService(new OverlayRepository(database));
  const environment = legacy.getLocalEnvironment(scope);
  const workspace = legacy.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/bulk-stack",
      displayName: "Bulk stack",
      availability: "available",
      trustState: "trusted",
    },
    100,
  );
  const otherWorkspace = legacy.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/bulk-stack-other",
      displayName: "Other stack project",
      availability: "available",
      trustState: "trusted",
    },
    101,
  );
  const threads = ["First", "Second", "Third"].map((title, index) =>
    legacy.createThread(
      scope,
      { workspaceId: workspace.id, title },
      200 + index,
    ),
  );
  threads.push(
    legacy.createThread(
      scope,
      { workspaceId: otherWorkspace.id, title: "Fourth" },
      204,
    ),
  );
  applyBackendNormalizationMigration(database, {
    configuration,
    quiescentCutoverConfirmed: true,
    appliedAt: 300,
  });
  applyDatabaseMigrations(database, backendNormalizedMigrations);
  const bindings = new ConversationBindingRepository(database);
  for (const [index, thread] of threads.entries()) {
    bindings.bindDiscoveredConversation(scope, thread.thread.id, {
      backendConversationId: `session-${thread.thread.id}`,
      now: 400 + index,
    });
  }
  return {
    database,
    data: {
      scope,
      ids: threads.map(({ thread }) => thread.id),
      workspaceIds: [workspace.id, otherWorkspace.id] as const,
    },
  };
});

function fixture(nativeArchive?: {
  archive(scope: { tenantId: string; principalId: string }, threadIds: readonly string[]): Promise<void>;
}) {
  const { database, data: { scope, ids, workspaceIds } } = migratedThreads();
  const inventory = new InventoryRepository(database);
  const questions = new QuestionRequestRepository(database, inventory);
  const tasks = new TaskRepository(database);
  const runtimeStates = new Map<string, ThreadRunState>();
  const archiveLiveWork = new Set<string>();
  const hasRuntimeWorkPreventingSettle = vi.fn((_scope: typeof scope, _threadId: string) => false);
  const publishCommitted = vi.fn(async () => undefined);
  const publishTaskChange = vi.fn(async () => undefined);
  const runWithRuntimeRetired = vi.fn(
    async <Result>(
      _scope: typeof scope,
      _threadId: string,
      operation: () => Promise<Result>,
    ): Promise<Result> => operation(),
  );
  const listSummariesByIds = vi.fn(
    (requestedScope: typeof scope, threadIds: readonly string[]) =>
      threadIds.map((threadId) => {
        const aggregate = inventory.getThread(requestedScope, threadId);
        return {
          id: threadId,
          workspaceId: aggregate.thread.workspaceId,
          targetId: aggregate.thread.connectionProfileId,
          title: { text: aggregate.thread.title },
          backend: { label: { text: "Pi" }, brand: "pi" as const },
          backingState: aggregate.thread.backingState,
          inventoryState: aggregate.inventory.inventoryState,
          inventoryRevision: aggregate.inventory.inventoryRevision,
          preferredWorktree: null,
          preferredWorktreeRevision: 0,
          pinned: false,
          pinRevision: 0,
          bookmarkRevision: aggregate.inventory.bookmarkRevision,
          turnBookmarkCount: 0,
          nonArchivedWorkpadCount: 0,
          groupId: null,
          groupAssignmentRevision: 0,
          threadRevision: aggregate.thread.revision,
          queuedInputCount: 0,
          pendingQuestionCount: questions
            .list(requestedScope, threadId)
            .requests.reduce((total, request) => total + request.questions.length, 0),
          stashedPromptCount: inventory.listStashes(requestedScope, threadId)
            .length,
          available: aggregate.thread.availability === "available",
          lastActivityAt: new Date(
            aggregate.thread.lastActivityAt,
          ).toISOString(),
          stateChangedAt: new Date(
            aggregate.inventory.stateChangedAt,
          ).toISOString(),
          automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
          attention: {
            wake: false,
            automationContext: null,
            unseenCompletion: false,
            queueFailure: false,
          },
        };
      }),
  );
  const summaries = {
    listByIds: listSummariesByIds,
  };
  const service = new ThreadBulkInventoryService({
    inventory,
    summaries,
    runtimes: {
      captureLoadedState: async (_requestedScope, threadId) => {
        const runState = runtimeStates.get(threadId);
        return runState ? { runState, archiveHasLiveWork: archiveLiveWork.has(threadId) } : undefined;
      },
      runWithRuntimeRetired:
        runWithRuntimeRetired as unknown as ArchivedThreadRuntimeRetirement["runWithRuntimeRetired"],
      releaseProviderResidency: async () => undefined,
    },
    inventoryService: { publishCommitted, hasRuntimeWorkPreventingSettle },
    nativeArchive,
    tasks,
    taskPublications: { publishTaskChange },
    now: () => 500,
  });
  return {
    database,
    scope,
    ids,
    inventory,
    tasks,
    runtimeStates,
    hasRuntimeWorkPreventingSettle,
    archiveLiveWork,
    publishCommitted,
    publishTaskChange,
    runWithRuntimeRetired,
    listSummariesByIds,
    questions,
    service,
    workspaceIds,
    projectIds: workspaceIds.map(
      (id) => inventory.getWorkspace(scope, id).projectId,
    ),
  };
}

describe("thread bulk inventory service", () => {
  it("settles only Active and Parked members and replays their original order with the current publication state", async () => {
    const current = fixture();
    try {
      const { ids, inventory, scope, service } = current;
      const [active, parked, settled, snoozed] = ids as [string, string, string, string];
      inventory.transitionInventory(scope, parked, {
        change: { action: "park" }, mutationId: "prepare-parked", expectedRevision: 0, now: 450,
      });
      inventory.transitionInventory(scope, settled, {
        change: { action: "settle" }, mutationId: "prepare-settled", expectedRevision: 0, now: 450,
      });
      inventory.transitionInventory(scope, snoozed, {
        change: { action: "snooze", snoozedUntil: 3_600_000 }, mutationId: "prepare-snoozed", expectedRevision: 0, now: 450,
      });
      const task = current.tasks.create(scope, {
        title: "Verify later", scope: { kind: "thread", threadId: parked }, mutationId: "keep-settled-task", now: 450,
      });
      current.hasRuntimeWorkPreventingSettle.mockImplementation((_scope, id) => id === snoozed);
      const order = [parked, snoozed, active, settled];
      const impact = await service.impact(scope, { action: "settle", threadIds: order });
      expect(impact).toMatchObject({
        available: true, affectedCount: 2, unchangedCount: 2, blockers: { total: 0 }, openTasks: { total: 1 },
        targets: [
          { threadId: parked, inventoryState: "parked", expectedRevision: 1 },
          { threadId: snoozed, inventoryState: "snoozed", expectedRevision: 1 },
          { threadId: active, inventoryState: "active", expectedRevision: 0 },
          { threadId: settled, inventoryState: "settled", expectedRevision: 1 },
        ],
      });
      const request = { action: "settle" as const, targets: impact.targets, mutationId: "settle-reviewed-stack" };
      await expect(service.transition(scope, request)).resolves.toEqual({ changedThreadIds: [parked, active] });
      expect(current.tasks.get(scope, task.id)).toMatchObject({ threadId: parked, revision: 0, completedAt: null });
      expect(inventory.getInventory(scope, snoozed)).toMatchObject({ inventoryState: "snoozed", inventoryRevision: 1, snoozedUntil: 3_600_000 });
      expect(inventory.getInventory(scope, settled).inventoryRevision).toBe(1);

      const reverse = await service.impact(scope, { action: "unsettle", threadIds: order });
      expect(reverse).toMatchObject({ available: true, affectedCount: 3, unchangedCount: 1 });
      // Unsettling stays available even when a runtime now has work.
      current.hasRuntimeWorkPreventingSettle.mockReturnValue(true);
      await expect(service.transition(scope, { action: "unsettle", targets: reverse.targets, mutationId: "unsettle-reviewed-stack" }))
        .resolves.toEqual({ changedThreadIds: [parked, active, settled] });
      await expect(service.transition(scope, { ...request, targets: [...request.targets].reverse() }))
        .resolves.toEqual({ changedThreadIds: [parked, active] });
      expect(current.publishCommitted).toHaveBeenLastCalledWith(scope, [
        expect.objectContaining({ threadId: parked, inventoryState: "active", inventoryRevision: 3 }),
        expect.objectContaining({ threadId: active, inventoryState: "active", inventoryRevision: 2 }),
      ], 500);
      expect(current.publishTaskChange).not.toHaveBeenCalled();
    } finally { current.database.close(); }
  });

  it("reports a changed Settle preview when live work or a question blocks the commit", async () => {
    const current = fixture();
    try {
      const { inventory, scope, service } = current;
      const [first, second] = current.ids as [string, string];
      const impact = await service.impact(scope, { action: "settle", threadIds: [first, second] });
      expect(impact.available).toBe(true);
      const request = { action: "settle" as const, targets: impact.targets, mutationId: "settle-blocked-stack" };
      current.hasRuntimeWorkPreventingSettle.mockImplementation((_scope, id) => {
        expect(current.database.inTransaction).toBe(true);
        return id === second;
      });
      await expect(service.transition(scope, request)).rejects.toMatchObject({ code: "conflict" });
      current.hasRuntimeWorkPreventingSettle.mockReturnValue(false);
      current.questions.admit(scope, second, "awaiting-answer", {
        questions: [{ title: "Ready?", options: null }],
      }, 480);
      await expect(service.transition(scope, request).catch(projectApiError)).resolves.toMatchObject({
        status: 409, body: { error: { code: "conflict" } },
      });
      await expect(service.impact(scope, { action: "settle", threadIds: [first, second] })).resolves.toMatchObject({
        available: false, blockers: { total: 1, items: [{ threadId: second, reason: "active" }] },
      });
      for (const id of [first, second]) expect(inventory.getInventory(scope, id)).toMatchObject({ inventoryState: "active", inventoryRevision: 0 });
      expect(inventory.findBulkInventoryReplay(scope, request)).toBeUndefined();
      expect(current.publishCommitted).not.toHaveBeenCalled();
    } finally { current.database.close(); }
  });

  it("keeps Settle and Unsettle receipt identities distinct from historical Park and Unpark hashes", async () => {
    const current = fixture();
    try {
      const { scope, service } = current;
      const ids = current.ids.slice(0, 2);
      const park = await service.impact(scope, { action: "park", threadIds: ids });
      // Older Park clients did not always supply a stash count in their receipt.
      current.inventory.bulkInventoryTransition(scope, {
        action: "park", targets: park.targets, mutationId: "original-bulk-park", blockedThreadIds: new Set(), now: 450,
      });
      await expect(service.transition(scope, { action: "settle", targets: park.targets, mutationId: "original-bulk-park" }))
        .rejects.toThrow("reused for a different operation");
      const unpark = await service.impact(scope, { action: "unpark", threadIds: ids });
      await service.transition(scope, { action: "unpark", targets: unpark.targets, mutationId: "original-bulk-unpark" });
      await expect(service.transition(scope, { action: "unsettle", targets: unpark.targets, mutationId: "original-bulk-unpark" }))
        .rejects.toThrow("reused for a different operation");
    } finally { current.database.close(); }
  });

  it("holds every target fence through native synchronization and releases them before publication", async () => {
    const fenced = new Set<string>();
    const archive = vi.fn(async (_scope, threadIds: readonly string[]) => {
      expect([...fenced].sort()).toEqual([...threadIds].sort());
      for (const id of threadIds) {
        expect(current.inventory.getInventory(current.scope, id).inventoryState).toBe("archived");
      }
    });
    const current = fixture({ archive });
    current.runWithRuntimeRetired.mockImplementation(async (_scope, id, operation) => {
      fenced.add(id);
      try { return await operation(); } finally { fenced.delete(id); }
    });
    current.publishCommitted.mockImplementation(async () => { expect(fenced.size).toBe(0); });
    try {
      const ids = current.ids.slice(0, 2);
      const impact = await current.service.impact(current.scope, { action: "archive", threadIds: ids });
      await current.service.transition(current.scope, {
        action: "archive", targets: impact.targets, mutationId: "bulk-native-archive-order",
        expectedStashedPromptCount: 0, expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: 0,
      });
      expect(archive).toHaveBeenCalledExactlyOnceWith(current.scope, ids);
      expect(current.publishCommitted).toHaveBeenCalledOnce();
    } finally { current.database.close(); }
  });

  it.each([
    ["missing", "archive"], ["quarantined", "archive"], ["environment_unavailable", "archive"],
    ["missing", "park"], ["quarantined", "park"], ["environment_unavailable", "park"],
  ] as const)("changes dormant %s stack members to %s without changing provider evidence", async (availability, action) => {
    const current = fixture();
    try {
      const ids = current.ids.slice(0, 2);
      for (const id of ids) current.database.prepare(
        "UPDATE application_threads SET availability = ? WHERE id = ?",
      ).run(availability, id);
      const impact = await current.service.impact(current.scope, { action, threadIds: ids });
      expect(impact).toMatchObject({ available: true, blockers: { total: 0 } });
      await current.service.transition(current.scope, {
        targets: impact.targets,
        mutationId: `bulk-${action}-${availability}`,
        expectedStashedPromptCount: 0,
        ...(action === "archive"
          ? { action: "archive", expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: 0 }
          : { action: "park" }),
      });
      for (const id of ids) {
        expect(current.inventory.getInventory(current.scope, id).inventoryState).toBe(action === "archive" ? "archived" : "parked");
        expect(current.inventory.getThread(current.scope, id).thread.availability).toBe(availability);
      }
    } finally { current.database.close(); }
  });

  it("uses native quiescence only for archive, preserving strict settlement of incomplete history", async () => {
    const current = fixture();
    try {
      const ids = current.ids.slice(0, 2);
      for (const id of ids) { current.runtimeStates.set(id, "disconnected"); }
      const parkImpact = await current.service.impact(current.scope, { action: "park", threadIds: ids });
      expect(parkImpact).toMatchObject({ available: false, blockers: { total: 2 } });
      const impact = await current.service.impact(current.scope, { action: "archive", threadIds: ids });
      expect(impact).toMatchObject({ available: true, blockers: { total: 0 } });
      await current.service.transition(current.scope, {
        action: "archive", targets: impact.targets, mutationId: "bulk-archive-incomplete",
        expectedStashedPromptCount: 0, expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: 0,
      });
      for (const id of ids) expect(current.inventory.getInventory(current.scope, id).inventoryState).toBe("archived");
    } finally { current.database.close(); }
  });

  it.each(["disconnected", "reconciling", "provider_work"] as const)("keeps unavailable stack members with %s blocked atomically", async (state) => {
    const current = fixture();
    try {
      const ids = current.ids.slice(0, 2);
      const unavailableId = ids[1]!;
      current.database.prepare("UPDATE application_threads SET availability = 'quarantined' WHERE id = ?").run(unavailableId);
      if (state === "provider_work") {
        new ProviderFeatureMutationRepository(current.database).prepare(current.scope, {
          applicationThreadId: unavailableId, mutationId: "bulk-unavailable-provider-work",
          featureId: "execution-settings", schemaVersion: 1, actionId: "set-model",
          requestFingerprint: "a".repeat(64), expectedThreadRevision: 0,
          expectedMutationRevision: 0, desiredPostcondition: { model: "test-model" }, now: 450,
        });
      } else current.runtimeStates.set(unavailableId, state);
      const impact = await current.service.impact(current.scope, { action: "archive", threadIds: ids });
      if (state === "provider_work") {
        expect(impact).toMatchObject({ available: false, blockers: { total: 1 } });
      } else {
        expect(impact).toMatchObject({ available: true, blockers: { total: 0 } });
        current.runWithRuntimeRetired.mockRejectedValueOnce(
          new DomainError("invalid_transition", "The provider could not confirm quiescence.", true));
      }
      await expect(current.service.transition(current.scope, {
        action: "archive", targets: impact.targets,
        mutationId: `bulk-archive-unavailable-${state}`,
        expectedStashedPromptCount: 0, expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: 0,
      })).rejects.toMatchObject({ code: "invalid_transition" });
      for (const id of ids) expect(current.inventory.getInventory(current.scope, id).inventoryState).toBe("active");
    } finally { current.database.close(); }
  });

  it.each(["idle", "disconnected", "reconciling"] as const)("blocks observed live work on a %s stack member", async state => {
    const current = fixture();
    try {
      const [rootId, childId] = current.ids as [string, string, ...string[]];
      current.runtimeStates.set(childId, state);
      current.archiveLiveWork.add(childId);
      await expect(current.service.impact(current.scope, { action: "archive", threadIds: [rootId, childId] }))
        .resolves.toMatchObject({ available: false, blockers: { total: 1, items: [{ threadId: childId, reason: "active" }] } });
    } finally { current.database.close(); }
  });

  it("counts pending questions only in affected archive targets", async () => {
    const current = fixture();
    try {
      const [first, second, third] = current.ids as [string, string, string];
      for (const id of [first, third]) {
        current.questions.admit(current.scope, id, `question-${id}`, {
          questions: [{ title: "Next step?", options: null }],
        }, 450);
      }
      const impact = await current.service.impact(current.scope, {
        action: "archive", threadIds: [first, second],
      });
      expect(impact.pendingQuestionCount).toBe(1);
      current.runWithRuntimeRetired.mockImplementation(async (_scope, id, operation) => {
        if (id === first) current.questions.admit(current.scope, second, "retained-new-question", {
          questions: [{ title: "Build now?", options: null }],
        }, 451);
        return operation();
      });
      await expect(current.service.transition(current.scope, {
        action: "archive", targets: impact.targets, mutationId: "bulk-questions-changed",
        expectedStashedPromptCount: 0, expectedPendingQuestionCount: impact.pendingQuestionCount,
        expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedOpenTaskCount: 0,
      })).rejects.toMatchObject({ code: "conflict" });
      for (const id of [first, second]) expect(current.inventory.getInventory(current.scope, id).inventoryState).toBe("active");
    } finally {
      current.database.close();
    }
  });

  it("reports ordered mixed-state impact and parks affected members while retaining tasks on replay", async () => {
    const current = fixture();
    try {
      const [first, second, third] = current.ids as [string, string, string];
      current.inventory.transitionInventory(current.scope, second, {
        expectedRevision: 0,
        mutationId: "pre-park-second",
        change: { action: "park" },
        now: 450,
      });
      current.inventory.transitionInventory(current.scope, third, {
        expectedRevision: 0, mutationId: "pre-settle-third", change: { action: "settle" }, now: 450,
      });
      const task = current.tasks.create(current.scope, {
        title: "Stay with parked thread",
        scope: { kind: "thread", threadId: first },
        mutationId: "bulk-task-create",
        now: 451,
      });
      const impact = await current.service.impact(current.scope, {
        action: "park",
        threadIds: [third, second, first],
      });
      expect(impact).toMatchObject({
        action: "park",
        targetCount: 3,
        affectedCount: 2,
        unchangedCount: 1,
        available: true,
        stashedPromptCount: 0,
        openTasks: { total: 1 },
      });
      expect(impact.targets.map(({ threadId }) => threadId)).toEqual([
        third,
        second,
        first,
      ]);
      expect(current.listSummariesByIds).toHaveBeenCalledTimes(1);
      const addedTask = current.tasks.create(current.scope, {
        title: "Added after the park preview",
        scope: { kind: "thread", threadId: third },
        mutationId: "bulk-task-after-impact",
        now: 452,
      });
      const listOpenTasks = vi.spyOn(current.tasks, "listOpenThreadTaskSummaries");
      const assertOpenTasks = vi.spyOn(current.tasks, "assertOpenThreadTaskSnapshot");
      const applyOpenTasks = vi.spyOn(current.tasks, "applyOpenThreadTaskDisposition");
      const request = {
        action: "park" as const,
        targets: impact.targets,
        mutationId: "bulk-park-mutation",
        expectedStashedPromptCount: 0,
      };
      await expect(
        current.service.transition(current.scope, request),
      ).resolves.toEqual({
        changedThreadIds: [third, first],
      });
      expect(
        current.inventory.getInventory(current.scope, second),
      ).toMatchObject({
        inventoryState: "parked",
        inventoryRevision: 1,
      });
      expect(current.tasks.get(current.scope, task.id)).toMatchObject({
        scopeKind: "thread",
        threadId: first,
        revision: 0,
      });
      expect(current.tasks.get(current.scope, addedTask.id)).toMatchObject({
        scopeKind: "thread",
        threadId: third,
        revision: 0,
        completedAt: null,
      });
      await expect(
        current.service.transition(current.scope, {
          ...request,
          targets: [...request.targets].reverse(),
        }),
      ).resolves.toEqual({
        changedThreadIds: [third, first],
      });
      expect(current.publishCommitted).toHaveBeenCalledTimes(2);
      expect(current.publishTaskChange).not.toHaveBeenCalled();
      expect(listOpenTasks).not.toHaveBeenCalled();
      expect(assertOpenTasks).not.toHaveBeenCalled();
      expect(applyOpenTasks).not.toHaveBeenCalled();
    } finally {
      current.database.close();
    }
  });

  it.each(["park", "unpark", "archive"] as const)(
    "applies the task limit only to archive for %s impact",
    async (action) => {
      const current = fixture();
      try {
        const ids = current.ids.slice(0, 2);
        if (action === "unpark") {
          for (const threadId of ids) current.inventory.transitionInventory(current.scope, threadId, {
            expectedRevision: 0, mutationId: `prepare-task-limit-${threadId}`,
            change: { action: "park" }, now: 450,
          });
        }
        vi.spyOn(current.tasks, "listOpenThreadTaskSummaries").mockReturnValue({
          snapshot: "a".repeat(64), items: [], total: 10_001, omitted: 10_001,
        });
        const impact = await current.service.impact(current.scope, { action, threadIds: ids });
        expect(impact).toMatchObject({
          openTasks: { total: 10_001 }, available: action !== "archive",
        });
      } finally { current.database.close(); }
    },
  );

  it("blocks the complete park operation and fences revisions for unchanged targets", async () => {
    const current = fixture();
    try {
      const [first, second, third] = current.ids as [string, string, string];
      current.inventory.transitionInventory(current.scope, second, {
        expectedRevision: 0,
        mutationId: "pre-park-unchanged",
        change: { action: "park" },
        now: 450,
      });
      current.runtimeStates.set(third, "running");
      const impact = await current.service.impact(current.scope, {
        action: "park",
        threadIds: [first, second, third],
      });
      expect(impact).toMatchObject({
        available: false,
        blockers: { total: 1, items: [{ threadId: third, reason: "running" }] },
      });
      await expect(
        current.service.transition(current.scope, {
          action: "park",
          targets: impact.targets,
          mutationId: "bulk-park-blocked",
          expectedStashedPromptCount: 0,
        }),
      ).rejects.toThrow("active or unresolved work");
      expect(
        current.inventory.getInventory(current.scope, first).inventoryState,
      ).toBe("active");
      expect(
        current.inventory.getInventory(current.scope, third).inventoryState,
      ).toBe("active");

      current.runtimeStates.delete(third);
      current.inventory.transitionInventory(current.scope, second, {
        expectedRevision: 1,
        mutationId: "unpark-noop-fence",
        change: { action: "unpark" },
        now: 460,
      });
      await expect(
        current.service.transition(current.scope, {
          action: "park",
          targets: impact.targets,
          mutationId: "bulk-park-stale-noop",
          expectedStashedPromptCount: 0,
        }),
      ).rejects.toThrow("changed in another client");
      expect(
        current.inventory.getInventory(current.scope, first).inventoryState,
      ).toBe("active");
    } finally {
      current.database.close();
    }
  });

  it("archives exactly the ordered frozen targets and denies another principal scope", async () => {
    const current = fixture();
    try {
      const [first, second] = current.ids as [string, string, string];
      const impact = await current.service.impact(current.scope, {
        action: "archive",
        threadIds: [second, first],
      });
      await expect(
        current.service.transition(current.scope, {
          action: "archive",
          targets: impact.targets,
          mutationId: "bulk-archive-two",
          expectedStashedPromptCount: 0,
          expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: 0,
        }),
      ).resolves.toEqual({ changedThreadIds: [second, first] });
      expect(
        current.inventory.getInventory(current.scope, first).inventoryState,
      ).toBe("archived");
      expect(
        current.inventory.getInventory(current.scope, second).inventoryState,
      ).toBe("archived");
      expect(
        current.runWithRuntimeRetired.mock.calls.map(
          ([, threadId]) => threadId,
        ),
      ).toEqual([first, second].sort());
      expect(
        current.runWithRuntimeRetired.mock.invocationCallOrder[0],
      ).toBeLessThan(current.publishCommitted.mock.invocationCallOrder[0]!);
      expect(() =>
        current.inventory.getInventory(
          { tenantId: current.scope.tenantId, principalId: "other-principal" },
          current.ids[2]!,
        ),
      ).toThrow("not found");
    } finally {
      current.database.close();
    }
  });

  it("blocks bulk archive commit on unproven retirement and converges on receipt replay", async () => {
    const archive = vi.fn(async () => undefined);
    const current = fixture({ archive });
    try {
      const [first, second] = current.ids as [string, string, string];
      const impact = await current.service.impact(current.scope, {
        action: "archive",
        threadIds: [second, first],
      });
      const request = {
        action: "archive" as const,
        targets: impact.targets,
        mutationId: "bulk-archive-runtime-replay",
        expectedStashedPromptCount: 0,
        expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: 0,
      };
      current.runWithRuntimeRetired.mockImplementation(
        async (_scope, threadId) => {
          throw new ThreadRuntimeRetirementUnprovenError(
            new Error(`unproven-${threadId}`),
          );
        },
      );

      const failure = await current.service
        .transition(current.scope, request)
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({
        code: "operation_outcome_uncertain",
        retryable: false,
        cause: expect.any(ThreadRuntimeRetirementUnprovenError),
      });
      expect(current.runWithRuntimeRetired).toHaveBeenCalledTimes(1);
      expect(
        [second, first].map(
          (threadId) =>
            current.inventory.getInventory(current.scope, threadId)
              .inventoryState,
        ),
      ).toEqual(["active", "active"]);
      expect(current.publishCommitted).not.toHaveBeenCalled();
      expect(archive).not.toHaveBeenCalled();

      current.runWithRuntimeRetired.mockImplementation(
        async (_scope, _threadId, operation) => operation(),
      );
      await expect(
        current.service.transition(current.scope, request),
      ).resolves.toEqual({ changedThreadIds: [second, first] });
      expect(current.runWithRuntimeRetired).toHaveBeenCalledTimes(3);
      expect(current.publishCommitted).toHaveBeenCalledTimes(1);
      expect(archive).toHaveBeenCalledExactlyOnceWith(current.scope, [second, first]);

      current.inventory.transitionInventory(current.scope, first, {
        expectedRevision: 1,
        mutationId: "restore-after-bulk-archive-runtime-replay",
        change: { action: "restore" },
        now: 510,
      });
      await current.service.transition(current.scope, request);
      expect(current.runWithRuntimeRetired).toHaveBeenCalledTimes(4);
      expect(current.runWithRuntimeRetired.mock.calls.at(-1)?.[1]).toBe(second);
      expect(archive).toHaveBeenLastCalledWith(current.scope, [second]);
    } finally {
      current.database.close();
    }
  });

  it("respects a restore when another stack archive commits before fence admission", async () => {
    const nativeArchive = vi.fn(async () => undefined);
    const current = fixture({ archive: nativeArchive });
    try {
      const ids = current.ids.slice(0, 2);
      const restored = ids[0]!;
      const impact = await current.service.impact(current.scope, { action: "archive", threadIds: ids });
      const request = {
        action: "archive" as const, targets: impact.targets, mutationId: "overlapping-stack-archive",
        expectedStashedPromptCount: 0, expectedPendingQuestionCount: 0, expectedOpenTaskCount: 0,
        expectedOpenTaskSnapshot: impact.openTasks.snapshot,
      };
      let admit!: () => void;
      const admission = new Promise<void>(resolve => { admit = resolve; });
      current.runWithRuntimeRetired.mockImplementationOnce(async (_scope, _id, operation) => {
        await admission;
        return operation();
      });
      const waiting = current.service.transition(current.scope, request);
      await expect(current.service.transition(current.scope, request)).resolves.toEqual({ changedThreadIds: ids });
      current.inventory.transitionInventory(current.scope, restored, {
        expectedRevision: 1, mutationId: "restore-before-stack-admission", change: { action: "restore" }, now: 510,
      });
      admit();
      await expect(waiting).resolves.toEqual({ changedThreadIds: [ids[1]] });
      expect(nativeArchive).toHaveBeenCalledTimes(2);
      expect(nativeArchive).toHaveBeenLastCalledWith(current.scope, [ids[1]]);
    } finally { current.database.close(); }
  });

  it("unparks only parked members and reports an all-satisfied stack as unavailable", async () => {
    const current = fixture();
    try {
      const [first, second, third] = current.ids as [string, string, string];
      for (const [index, threadId] of [first, third].entries()) {
        current.inventory.transitionInventory(current.scope, threadId, {
          expectedRevision: 0,
          mutationId: `prepare-unpark-${index}`,
          change: { action: "park" },
          now: 450 + index,
        });
      }
      const impact = await current.service.impact(current.scope, {
        action: "unpark",
        threadIds: [third, second, first],
      });
      expect(impact).toMatchObject({
        affectedCount: 2,
        unchangedCount: 1,
        available: true,
      });
      await expect(
        current.service.transition(current.scope, {
          action: "unpark",
          targets: impact.targets,
          mutationId: "bulk-unpark-mixed",
        }),
      ).resolves.toEqual({ changedThreadIds: [third, first] });
      expect(
        current.inventory.getInventory(current.scope, second),
      ).toMatchObject({
        inventoryState: "active",
        inventoryRevision: 0,
      });

      const satisfied = await current.service.impact(current.scope, {
        action: "unpark",
        threadIds: [third, second, first],
      });
      expect(satisfied).toMatchObject({
        affectedCount: 0,
        unchangedCount: 3,
        available: false,
        blockers: { total: 0 },
      });
      const generationBefore = current.database
        .prepare(
          "SELECT inventory_generation AS generation FROM principal_generations WHERE tenant_id = ? AND principal_id = ?",
        )
        .get(current.scope.tenantId, current.scope.principalId) as {
        generation: number;
      };
      await expect(
        current.service.transition(current.scope, {
          action: "unpark",
          targets: satisfied.targets,
          mutationId: "bulk-unpark-zero-effect",
        }),
      ).rejects.toThrow("already has the requested inventory state");
      const generationAfter = current.database
        .prepare(
          "SELECT inventory_generation AS generation FROM principal_generations WHERE tenant_id = ? AND principal_id = ?",
        )
        .get(current.scope.tenantId, current.scope.principalId) as {
        generation: number;
      };
      expect(generationAfter.generation).toBe(generationBefore.generation);
    } finally {
      current.database.close();
    }
  });

  it("rolls back every inventory and task change when archive stash or task counts become stale", async () => {
    const current = fixture();
    try {
      const [first, second] = current.ids as [string, string, string];
      const impact = await current.service.impact(current.scope, {
        action: "archive",
        threadIds: [first, second],
      });
      const draft = current.inventory.getDraft(current.scope, first);
      const saved = current.inventory.saveDraft(current.scope, first, {
        text: "new stash after confirmation",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: draft.revision,
        now: 451,
      });
      current.inventory.stashDraft(current.scope, first, {
        expectedDraftRevision: saved.revision,
        mutationId: "bulk-stale-stash-create",
        maximumStashes: 50,
        now: 452,
      });
      await expect(
        current.service.transition(current.scope, {
          action: "archive",
          targets: impact.targets,
          mutationId: "bulk-stale-stash",
          expectedStashedPromptCount: impact.stashedPromptCount,
          expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: impact.openTasks.total,
        }),
      ).rejects.toThrow("Stashed prompts changed");
      expect(
        [first, second].map(
          (threadId) =>
            current.inventory.getInventory(current.scope, threadId)
              .inventoryState,
        ),
      ).toEqual(["active", "active"]);

      const refreshed = await current.service.impact(current.scope, {
        action: "archive",
        threadIds: [first, second],
      });
      const task = current.tasks.create(current.scope, {
        title: "Added after confirmation",
        scope: { kind: "thread", threadId: second },
        mutationId: "bulk-stale-task-create",
        now: 453,
      });
      await expect(
        current.service.transition(current.scope, {
          action: "archive",
          targets: refreshed.targets,
          mutationId: "bulk-stale-task",
          expectedStashedPromptCount: refreshed.stashedPromptCount,
          expectedOpenTaskSnapshot: refreshed.openTasks.snapshot, expectedPendingQuestionCount: refreshed.pendingQuestionCount, expectedOpenTaskCount: refreshed.openTasks.total,
          openTaskDisposition: "move_to_project",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(current.tasks.get(current.scope, task.id)).toMatchObject({
        scopeKind: "thread",
        threadId: second,
        revision: 0,
      });
      expect(
        [first, second].map(
          (threadId) =>
            current.inventory.getInventory(current.scope, threadId)
              .inventoryState,
        ),
      ).toEqual(["active", "active"]);
    } finally {
      current.database.close();
    }
  });

  it("rechecks durable work inside the transaction and changes no stack member", () => {
    const current = fixture();
    try {
      const [first, second] = current.ids as [string, string, string];
      const queue = new QueuedInputRepository(current.database);
      const initial = current.inventory.getThread(current.scope, second);
      current.inventory.saveDraft(current.scope, second, {
        text: "queued work",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: initial.draft.revision,
        now: 450,
      });
      const aggregate = current.inventory.getThread(current.scope, second);
      queue.enqueue(current.scope, second, {
        id: "bulk-durable-queue",
        mutationId: "bulk-durable-queue-operation",
        text: aggregate.draft.text,
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: aggregate.thread.revision,
          expectedDraftRevision: aggregate.draft.revision,
        },
        now: 451,
      });
      expect(() =>
        current.inventory.bulkInventoryTransition(current.scope, {
          action: "park",
          targets: [first, second].map((threadId) => ({
            threadId,
            expectedRevision: 0,
          })),
          mutationId: "bulk-durable-barrier",
          blockedThreadIds: new Set(),
          now: 452,
          expectedStashedPromptCount: 0,
        }),
      ).toThrow("active or unresolved work");
      expect(
        [first, second].map(
          (threadId) =>
            current.inventory.getInventory(current.scope, threadId)
              .inventoryState,
        ),
      ).toEqual(["active", "active"]);
    } finally {
      current.database.close();
    }
  });

  it("moves affected tasks to each thread's own workspace in one commit", async () => {
    const current = fixture();
    try {
      const [first, , , fourth] = current.ids as [
        string,
        string,
        string,
        string,
      ];
      const tasks = [first, fourth].map((threadId, index) =>
        current.tasks.create(current.scope, {
          title: `Cross-project task ${index}`,
          scope: { kind: "thread", threadId },
          mutationId: `cross-project-task-${index}`,
          now: 450 + index,
        }),
      );
      const impact = await current.service.impact(current.scope, {
        action: "archive",
        threadIds: [fourth, first],
      });
      await current.service.transition(current.scope, {
        action: "archive",
        targets: impact.targets,
        mutationId: "bulk-cross-project-archive",
        expectedStashedPromptCount: 0,
        expectedOpenTaskSnapshot: impact.openTasks.snapshot, expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: 2,
        openTaskDisposition: "move_to_project",
      });
      expect(current.tasks.get(current.scope, tasks[0]!.id).projectId).toBe(
        current.projectIds[0],
      );
      expect(current.tasks.get(current.scope, tasks[1]!.id).projectId).toBe(
        current.projectIds[1],
      );
      expect(current.projectIds[0]).not.toBe(current.projectIds[1]);
    } finally {
      current.database.close();
    }
  });
});

describe("reviewed bulk task completion", () => {
  it("archive completes affected tasks and supports durable replay", async () => {
    const current = fixture();
    try {
      const [first, second, third] = current.ids as [string, string, string];
      const tasks = [first, second, third].map((threadId, index) => current.tasks.create(current.scope, {
        title: `Task ${index}`, scope: { kind: "thread", threadId }, mutationId: `bulk-complete-task-${index}`, now: 450,
      }));
      const impact = await current.service.impact(current.scope, { action: "archive", threadIds: [first, second] });
      const input = {
        action: "archive" as const, targets: impact.targets, mutationId: "bulk-complete", expectedStashedPromptCount: 0,
        expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: impact.openTasks.total, expectedOpenTaskSnapshot: impact.openTasks.snapshot,
        openTaskDisposition: "complete" as const,
      };
      current.publishTaskChange.mockRejectedValueOnce(new Error("interrupted publication"));
      await expect(current.service.transition(current.scope, input)).rejects.toMatchObject({ code: "operation_outcome_uncertain", retryable: true });
      await current.service.transition(current.scope, input);
      expect(current.tasks.get(current.scope, tasks[0]!.id)).toMatchObject({ scopeKind: "thread", threadId: first, completedAt: 500, revision: 1 });
      expect(current.tasks.get(current.scope, tasks[1]!.id).completedAt).toBe(500);
      expect(current.tasks.get(current.scope, tasks[2]!.id).completedAt).toBeNull();
      expect(current.publishTaskChange).toHaveBeenCalledWith(current.scope, tasks[0]!.id);
    } finally { current.database.close(); }
  });

  it("rejects same-count replacements atomically across a stack", async () => {
    const current = fixture();
    try {
      const [first, second] = current.ids as [string, string];
      const task = current.tasks.create(current.scope, { title: "Reviewed", scope: { kind: "thread", threadId: first }, mutationId: "old-task", now: 450 });
      const impact = await current.service.impact(current.scope, { action: "archive", threadIds: [first, second] });
      current.tasks.remove(current.scope, task.id);
      const replacement = current.tasks.create(current.scope, { title: "Unreviewed", scope: { kind: "thread", threadId: second }, mutationId: "replacement-task", now: 460 });
      await expect(current.service.transition(current.scope, {
        action: "archive", targets: impact.targets, mutationId: "stale-bulk-complete", expectedStashedPromptCount: 0,
        expectedPendingQuestionCount: impact.pendingQuestionCount, expectedOpenTaskCount: 1, expectedOpenTaskSnapshot: impact.openTasks.snapshot, openTaskDisposition: "complete",
      })).rejects.toMatchObject({ code: "conflict" });
      for (const id of [first, second]) expect(current.inventory.getInventory(current.scope, id).inventoryState).toBe("active");
      expect(current.tasks.get(current.scope, replacement.id).completedAt).toBeNull();
      expect(current.publishTaskChange).not.toHaveBeenCalled();
    } finally { current.database.close(); }
  });
});
