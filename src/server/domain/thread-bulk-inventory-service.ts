import {
  bulkInventoryActionApplies,
  ARCHIVE_IMPACT_TASK_SUMMARY_LIMIT,
  BULK_INVENTORY_BLOCKER_SUMMARY_LIMIT,
  MAXIMUM_BULK_INVENTORY_OPEN_TASKS,
  type BulkInventoryAction,
  type BulkInventoryBlockerReason,
  type BulkInventoryImpact,
  type BulkInventoryImpactRequest,
  type BulkInventoryMutationRequest,
  type BulkInventoryMutationResult,
  type BulkInventoryTarget,
} from "../../shared/protocol/api.js";
import type { ThreadRunState } from "../../shared/protocol/conversation.js";
import type { DatabaseApplicationThreadSummaryReader } from "../application/database-application-summary-reader.js";
import type {
  InventoryPrincipalStateRecord,
  InventoryRepository,
} from "../db/repositories/inventory-repository.js";
import type { TaskRepository } from "../db/repositories/task-repository.js";
import type { ThreadRuntimeCoordinator } from "../events/thread-runtime-coordinator.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { DomainError } from "./errors.js";
import type { InventoryService } from "./inventory-service.js";
import type { TaskChangePublisher } from "./task-service.js";
import {
  finishCommittedArchive,
  runWithArchivedThreadRuntimesRetired,
  type ArchivedThreadRuntimeRetirement,
} from "./thread-runtime-archive-retirement.js";

const SUMMARY_PAGE_SIZE = 100;
const BLOCKED_RUN_STATES = new Set<ThreadRunState>([
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
  "stopping",
  "disconnected",
  "reconciling",
]);

function effectiveRunState(
  backingState: "unbound" | "creating" | "bound" | "creation_unknown",
  loaded: ThreadRunState | undefined,
): ThreadRunState {
  if (backingState === "creating") return "starting";
  if (backingState === "creation_unknown") return "failed";
  if (backingState === "unbound") return "idle";
  // Only a loaded runtime can supply runtime activity; inventory availability
  // also includes missing history and offline workspace/environment state.
  return loaded ?? "idle";
}

/**
 * Principal-scoped, backend-neutral lifecycle boundary for a browser-frozen
 * sidebar stack. The browser selects members; this service re-derives every
 * authoritative fact and the repository commits the complete set atomically.
 */
export class ThreadBulkInventoryService {
  constructor(
    readonly input: {
      readonly inventory: InventoryRepository;
      readonly summaries: Pick<
        DatabaseApplicationThreadSummaryReader,
        "listByIds"
      >;
      readonly runtimes: Pick<ThreadRuntimeCoordinator, "captureLoadedState"> &
        ArchivedThreadRuntimeRetirement;
      readonly inventoryService: Pick<InventoryService, "publishCommitted" | "hasRuntimeWorkPreventingSettle">;
      readonly nativeArchive?: {
        archive(scope: RequestScope, threadIds: readonly string[]): Promise<void>;
      };
      readonly tasks: Pick<
        TaskRepository,
        | "listOpenThreadTaskSummaries"
        | "applyOpenThreadTaskDisposition"
        | "assertOpenThreadTaskSnapshot"
      >;
      readonly taskPublications: TaskChangePublisher;
      readonly now?: () => number;
    },
  ) {}

  async impact(
    scope: RequestScope,
    input: BulkInventoryImpactRequest,
  ): Promise<BulkInventoryImpact> {
    const states = this.#loadVisibleStates(scope, input.threadIds);
    const affectedStates = states.filter((state) =>
      bulkInventoryActionApplies(input.action, state.inventoryState),
    );
    const affectedThreadIds = affectedStates.map(({ threadId }) => threadId);
    const inspection = await this.#inspectThreads(
      scope,
      affectedThreadIds,
      input.action,
    );
    const blocked = inspection.blocked;
    const blockerItems = affectedThreadIds
      .flatMap((threadId) => {
        const reason = blocked.get(threadId);
        return reason ? [{ threadId, reason }] : [];
      })
      .slice(0, BULK_INVENTORY_BLOCKER_SUMMARY_LIMIT);
    const openTasks = this.input.tasks.listOpenThreadTaskSummaries(
      scope,
      affectedThreadIds,
      ARCHIVE_IMPACT_TASK_SUMMARY_LIMIT,
    );
    return {
      action: input.action,
      targets: states.map(({ threadId, inventoryRevision, inventoryState }) => ({
        threadId,
        inventoryState,
        expectedRevision: inventoryRevision,
      })),
      targetCount: states.length,
      affectedCount: affectedStates.length,
      unchangedCount: states.length - affectedStates.length,
      blockers: {
        items: blockerItems,
        total: blocked.size,
        omitted: blocked.size - blockerItems.length,
      },
      openTasks: { ...openTasks, items: [...openTasks.items] },
      stashedPromptCount: inspection.stashedPromptCount,
      pendingQuestionCount: inspection.pendingQuestionCount,
      available:
        affectedStates.length > 0 &&
        blocked.size === 0 &&
        (input.action !== "archive" ||
          openTasks.total <= MAXIMUM_BULK_INVENTORY_OPEN_TASKS),
    };
  }

  async transition(
    scope: RequestScope,
    input: BulkInventoryMutationRequest,
  ): Promise<BulkInventoryMutationResult> {
    const startedAt = performance.now();
    const now = this.input.now?.() ?? Date.now();
    const replay = this.input.inventory.findBulkInventoryReplay(scope, input);
    const stillArchived = (id: string) => this.input.inventory.getInventory(scope, id).inventoryState === "archived";
    if (replay) {
      if (input.action === "archive") return finishCommittedArchive(async () => {
        const archivedThreadIds = replay.changedThreadIds.filter(stillArchived);
        await runWithArchivedThreadRuntimesRetired({
          purpose: "archive", scope, threadIds: archivedThreadIds, runtimes: this.input.runtimes,
          startedAt, replay: { readThreadIds: () => replay.changedThreadIds, isArchived: stillArchived },
          operation: async (beginCommit) => {
            beginCommit();
            const currentIds = archivedThreadIds.filter(stillArchived);
            if (currentIds.length > 0) await this.input.nativeArchive?.archive(scope, currentIds);
          },
        });
        const currentStates = replay.changedThreadIds.map(id => this.input.inventory.getInventory(scope, id));
        await this.#publish(scope, currentStates, replay.movedTaskIds, now);
        return { changedThreadIds: replay.changedThreadIds.filter(stillArchived) };
      });
      await this.#publish(scope, replay.states, replay.movedTaskIds, now);
      return { changedThreadIds: [...replay.changedThreadIds] };
    }

    const states = this.#loadMutationStates(scope, input.targets);
    const affectedThreadIds = states
      .filter((state) => bulkInventoryActionApplies(input.action, state.inventoryState))
      .map(({ threadId }) => threadId);
    if (affectedThreadIds.length === 0) {
      throw new DomainError(
        "invalid_transition",
        "Every thread in the stack already has the requested inventory state.",
      );
    }
    const disposition =
      input.action === "archive"
        ? (input.openTaskDisposition ?? "keep")
        : "keep";
    const transition = async (beginCommit?: () => void) => {
      const blocked = input.action === "park" || input.action === "archive"
        ? (await this.#inspectThreads(scope, affectedThreadIds, input.action)).blocked
        : new Map<string, BulkInventoryBlockerReason>();
      beginCommit?.();
      return this.input.inventory.bulkInventoryTransition(scope, {
        ...input,
        beforeCommit: beginCommit,
        blockedThreadIds: new Set(blocked.keys()),
        hasRuntimeWorkPreventingSettle: (threadId) =>
          this.input.inventoryService.hasRuntimeWorkPreventingSettle(scope, threadId),
        now,
        ...(input.action === "archive"
          ? {
              assertOpenTasks: (ids: readonly string[]) =>
                this.input.tasks.assertOpenThreadTaskSnapshot(
                  scope,
                  ids,
                  disposition,
                  input.expectedOpenTaskSnapshot,
                ),
              countOpenTasks: (threadIds: readonly string[]) =>
                this.input.tasks.listOpenThreadTaskSummaries(
                  scope,
                  threadIds,
                  0,
                ).total,
            }
          : {}),
        ...(disposition === "keep"
          ? {}
          : {
              applyOpenTasks: (threadIds: readonly string[]) =>
                this.input.tasks.applyOpenThreadTaskDisposition(
                  scope,
                  threadIds,
                  disposition,
                  now,
                ),
            }),
      });
    };
    const result =
      input.action === "archive"
        ? await runWithArchivedThreadRuntimesRetired({
            purpose: "archive",
            startedAt,
            replay: {
              readThreadIds: () => this.input.inventory.findBulkInventoryReplay(scope, input)?.changedThreadIds,
              isArchived: stillArchived,
            },
            scope,
            threadIds: affectedThreadIds,
            runtimes: this.input.runtimes,
            operation: async (beginCommit) => {
              const committed = await transition(beginCommit);
              await finishCommittedArchive(async () => {
                const archived = committed.changedThreadIds.filter(stillArchived);
                if (archived.length) await this.input.nativeArchive?.archive(scope, archived);
              });
              return committed;
            },
          })
        : await transition();
    if (input.action === "archive") return finishCommittedArchive(async () => {
      await this.#publish(scope, result.states, result.movedTaskIds, now);
      return { changedThreadIds: result.changedThreadIds.filter(id =>
        this.input.inventory.getInventory(scope, id).inventoryState === "archived") };
    });
    await this.#publish(scope, result.states, result.movedTaskIds, now);
    return { changedThreadIds: [...result.changedThreadIds] };
  }

  #loadVisibleStates(
    scope: RequestScope,
    threadIds: readonly string[],
  ): InventoryPrincipalStateRecord[] {
    return threadIds.map((threadId) => {
      const state = this.input.inventory.getInventory(scope, threadId);
      if (state.inventoryState === "archived") {
        throw new DomainError(
          "invalid_transition",
          "An archived thread cannot belong to a visible stack.",
        );
      }
      return state;
    });
  }

  #loadMutationStates(
    scope: RequestScope,
    targets: readonly BulkInventoryTarget[],
  ): InventoryPrincipalStateRecord[] {
    return targets.map(({ threadId, expectedRevision }) => {
      const state = this.input.inventory.getInventory(scope, threadId);
      if (state.inventoryRevision !== expectedRevision) {
        throw new DomainError(
          "inventory_revision_conflict",
          "A thread inventory changed in another client.",
        );
      }
      if (state.inventoryState === "archived") {
        throw new DomainError(
          "invalid_transition",
          "An archived thread cannot belong to a visible stack.",
        );
      }
      return state;
    });
  }

  async #inspectThreads(
    scope: RequestScope,
    threadIds: readonly string[],
    action: BulkInventoryAction,
  ): Promise<{
    readonly blocked: ReadonlyMap<string, BulkInventoryBlockerReason>;
    readonly stashedPromptCount: number;
    readonly pendingQuestionCount: number;
  }> {
    const blocked = new Map<string, BulkInventoryBlockerReason>();
    let stashedPromptCount = 0;
    let pendingQuestionCount = 0;
    for (
      let offset = 0;
      offset < threadIds.length;
      offset += SUMMARY_PAGE_SIZE
    ) {
      const page = threadIds.slice(offset, offset + SUMMARY_PAGE_SIZE);
      const summaries = this.input.summaries.listByIds(scope, page);
      const byId = new Map(summaries.map((summary) => [summary.id, summary]));
      await Promise.all(
        page.map(async (threadId) => {
          const summary = byId.get(threadId);
          if (!summary)
            throw new DomainError("not_found", "The thread was not found.");
          stashedPromptCount += summary.stashedPromptCount;
          pendingQuestionCount += summary.pendingQuestionCount;
          if ((action === "park" || action === "settle") && summary.pendingAction) {
            blocked.set(threadId, "active");
          }
          if (action === "settle" && this.input.inventoryService.hasRuntimeWorkPreventingSettle(scope, threadId)) {
            blocked.set(threadId, "active");
          }
          if (action !== "park" && action !== "archive") return;
          const forArchive = action === "archive";
          const loaded = await this.input.runtimes.captureLoadedState(
            scope,
            threadId,
            forArchive ? { purpose: "archive" } : undefined,
          );
          const state = effectiveRunState(
            this.input.inventory.isThreadCreationForceReset(scope, threadId) &&
              summary.backingState === "creating"
              ? "creation_unknown"
              : summary.backingState,
            loaded?.runState,
          );
          const uncertain = state === "disconnected" || state === "reconciling";
          if ((forArchive && loaded?.archiveHasLiveWork) || (BLOCKED_RUN_STATES.has(state) && !(forArchive && uncertain))) {
            blocked.set(threadId, state === "running" ? "running" : "active");
          }
        }),
      );
    }
    if (action === "settle" || action === "park" || action === "archive") {
      const unresolved = action === "settle"
        ? this.input.inventory.findThreadsWithWorkPreventingSettle(scope, threadIds)
        : this.input.inventory.findArchiveDurablyBlockedThreadIds(scope, threadIds);
      for (const threadId of unresolved) {
        if (!blocked.has(threadId)) blocked.set(threadId, "active");
      }
    }
    return { blocked, stashedPromptCount, pendingQuestionCount };
  }

  async #publish(
    scope: RequestScope,
    states: readonly InventoryPrincipalStateRecord[],
    movedTaskIds: readonly string[],
    now: number,
  ): Promise<void> {
    if (states.length > 0) {
      await this.input.inventoryService.publishCommitted(scope, states, now);
    }
    for (const taskId of movedTaskIds) {
      await this.input.taskPublications.publishTaskChange(scope, taskId);
    }
  }
}
