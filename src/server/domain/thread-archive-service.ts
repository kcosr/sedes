import {
  ARCHIVE_IMPACT_TASK_SUMMARY_LIMIT,
  type ThreadArchiveImpact,
  type ThreadExecutionWorkspaceResource,
} from "../../shared/protocol/api.js";
import type { ThreadRunState } from "../../shared/protocol/conversation.js";
import type { OpenTaskDisposition } from "../../shared/protocol/tasks.js";
import type { DatabaseApplicationThreadSummaryReader } from "../application/database-application-summary-reader.js";
import type { InventoryRepository } from "../db/repositories/inventory-repository.js";
import type { TaskRepository } from "../db/repositories/task-repository.js";
import type { ThreadLineageRepository } from "../db/repositories/thread-lineage-repository.js";
import type { ThreadRuntimeCoordinator } from "../events/thread-runtime-coordinator.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { InventoryService } from "./inventory-service.js";
import type { TaskChangePublisher } from "./task-service.js";
import { DomainError } from "./errors.js";
import {
  finishCommittedArchive,
  runWithArchivedThreadRuntimesRetired,
  type ArchivedThreadRuntimeRetirement,
} from "./thread-runtime-archive-retirement.js";

const MAXIMUM_APPLICATION_THREADS = 10_000;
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

type BlockReason = "running" | "active";

type ImpactFacts = {
  readonly blocked: ReadonlyMap<string, BlockReason>;
  readonly pendingQuestionCounts: ReadonlyMap<string, number>;
  readonly stashedPromptCounts: ReadonlyMap<string, number>;
};

function runState(
  backingState: "unbound" | "creating" | "bound" | "creation_unknown",
  loaded: ThreadRunState | undefined,
): ThreadRunState {
  if (backingState === "creating") return "starting";
  if (backingState === "creation_unknown") return "failed";
  if (backingState === "unbound") return "idle";
  // Inventory availability is not evidence of active provider work. Missing
  // history and offline environments must not invent a disconnected runtime.
  return loaded ?? "idle";
}

function unavailableReason(reason: BlockReason, descendant: boolean): string {
  const subject = descendant ? "A descendant" : "This thread";
  if (reason === "running")
    return `${subject} is running and cannot be archived.`;
  return `${subject} is active and cannot be archived.`;
}

/**
 * Application-owned archive boundary. Providers are deliberately absent:
 * family membership, inventory, runtime state, and mutation receipts are all
 * normalized Sedes concerns shared by every backend.
 */
export class ThreadArchiveService {
  constructor(
    readonly input: {
      readonly inventory: InventoryRepository;
      readonly lineage: Pick<ThreadLineageRepository, "listFamilyThreadIds">;
      readonly summaries: Pick<
        DatabaseApplicationThreadSummaryReader,
        "listByIds"
      >;
      readonly runtimes: Pick<ThreadRuntimeCoordinator, "captureLoadedState"> &
        ArchivedThreadRuntimeRetirement;
      readonly publications: Pick<InventoryService, "publishCommitted">;
      readonly nativeArchive?: {
        archive(scope: RequestScope, threadIds: readonly string[]): Promise<void>;
      };
      readonly tasks: Pick<
        TaskRepository,
        | "listOpenThreadTaskFamilySummaries"
        | "applyOpenThreadTaskDisposition"
        | "assertOpenThreadTaskSnapshot"
      >;
      readonly taskPublications: TaskChangePublisher;
      readonly executionWorkspaces: {
        status(
          scope: RequestScope,
          threadId: string,
        ): Promise<ThreadExecutionWorkspaceResource>;
        delete(
          scope: RequestScope,
          threadId: string,
          input: {
            readonly expectedRevision: number;
            readonly operationId: string;
          },
        ): Promise<unknown>;
      };
      readonly now?: () => number;
    },
  ) {}

  async impact(
    scope: RequestScope,
    threadId: string,
  ): Promise<ThreadArchiveImpact> {
    const familyThreadIds = this.#familyThreadIds(scope, threadId);
    const threadIds = [
      threadId,
      ...familyThreadIds
        .slice(1)
        .filter(
          (candidate) =>
            this.input.inventory.getInventory(scope, candidate)
              .inventoryState !== "archived",
        ),
    ];
    const [facts, executionWorkspace] = await Promise.all([
      this.#impactFacts(scope, threadIds),
      this.input.executionWorkspaces.status(scope, threadId),
    ]);
    const blocked = facts.blocked;
    const rootReason = blocked.get(threadId);
    const firstBlockedDescendant = threadIds
      .slice(1)
      .map((candidate) => blocked.get(candidate))
      .find((reason): reason is BlockReason => reason !== undefined);
    const taskImpact = this.input.tasks.listOpenThreadTaskFamilySummaries(
      scope,
      threadIds,
      ARCHIVE_IMPACT_TASK_SUMMARY_LIMIT,
    );
    return {
      descendantCount: threadIds.length - 1,
      pendingQuestions: {
        root: facts.pendingQuestionCounts.get(threadId) ?? 0,
        descendants: threadIds.slice(1).reduce(
          (total, candidate) =>
            total + (facts.pendingQuestionCounts.get(candidate) ?? 0),
          0,
        ),
      },
      stashedPrompts: {
        root: facts.stashedPromptCounts.get(threadId) ?? 0,
        descendants: threadIds
          .slice(1)
          .reduce(
            (total, candidate) =>
              total + (facts.stashedPromptCounts.get(candidate) ?? 0),
            0,
          ),
      },
      openTasks: {
        familySnapshot: taskImpact.familySnapshot,
        root: { ...taskImpact.root, items: [...taskImpact.root.items] },
        descendants: {
          ...taskImpact.descendants,
          items: [...taskImpact.descendants.items],
        },
      },
      executionWorkspace,
      archiveOnly: rootReason
        ? {
            available: false,
            unavailableReason: unavailableReason(rootReason, false),
          }
        : { available: true },
      archiveAll: rootReason
        ? {
            available: false,
            unavailableReason: unavailableReason(rootReason, false),
          }
        : firstBlockedDescendant
          ? {
              available: false,
              unavailableReason: unavailableReason(
                firstBlockedDescendant,
                true,
              ),
            }
          : { available: true },
    };
  }

  async archive(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly includeDescendants: boolean;
      readonly expectedRevision: number;
      readonly mutationId: string;
      /**
       * Optional server-captured family fence used by agent-tool admission.
       * The domain recomputes the family immediately before mutation and
       * rejects any changed ancestry instead of silently expanding authority.
       */
      readonly expectedThreadIds?: readonly string[];
      readonly expectedPendingQuestionCount?: number;
      readonly expectedStashedPromptCount?: number;
      readonly openTaskDisposition?: OpenTaskDisposition;
      readonly expectedOpenTaskSnapshot?: string;
      readonly executionWorkspaceDisposition:
        | { readonly kind: "keep" }
        | {
            readonly kind: "delete";
            readonly expectedRevision: number;
            readonly operationId: string;
          };
    },
  ): Promise<readonly string[]> {
    const startedAt = performance.now();
    const now = this.input.now?.() ?? Date.now();
    const disposition = input.openTaskDisposition ?? "keep";
    const replay = this.input.inventory.findArchiveThreadsReplay(
      scope,
      threadId,
      input,
    );
    const stillArchived = (id: string) => this.input.inventory.getInventory(scope, id).inventoryState === "archived";
    if (replay) return finishCommittedArchive(async () => {
      const archivedThreadIds = replay.threadIds.filter(stillArchived);
      await runWithArchivedThreadRuntimesRetired({
        purpose: "archive", scope, threadIds: archivedThreadIds, rootThreadId: threadId, runtimes: this.input.runtimes,
        startedAt, replay: { readThreadIds: () => replay.threadIds, isArchived: stillArchived },
        operation: async (beginCommit) => {
          beginCommit();
          const currentIds = archivedThreadIds.filter(stillArchived);
          if (currentIds.length > 0) await this.input.nativeArchive?.archive(scope, currentIds);
        },
      });
      const currentStates = replay.threadIds.map(id => this.input.inventory.getInventory(scope, id));
      await this.input.publications.publishCommitted(scope, currentStates, now);
      // Re-publishing the receipted moved tasks lets a retry recover task
      // events the original request failed to emit after its commit.
      for (const movedTaskId of replay.movedTaskIds) {
        await this.input.taskPublications.publishTaskChange(scope, movedTaskId);
      }
      await this.#applyExecutionWorkspaceDisposition(
        scope,
        threadId,
        input.executionWorkspaceDisposition,
      );
      return replay.threadIds.filter(stillArchived);
    });
    let threadIds: readonly string[];
    if (input.includeDescendants) {
      threadIds = this.#familyThreadIds(scope, threadId);
    } else {
      this.input.inventory.getThread(scope, threadId);
      threadIds = [threadId];
    }
    if (
      input.expectedThreadIds &&
      (input.expectedThreadIds.length !== threadIds.length ||
        input.expectedThreadIds.some(
          (expectedThreadId, index) => expectedThreadId !== threadIds[index],
        ))
    ) {
      throw new DomainError(
        "conflict",
        "The thread family changed after the archive operation was admitted.",
      );
    }
    const result = await runWithArchivedThreadRuntimesRetired({
      purpose: "archive",
      startedAt,
      replay: {
        readThreadIds: () => this.input.inventory.findArchiveThreadsReplay(scope, threadId, input)?.threadIds,
        isArchived: stillArchived,
      },
      scope,
      threadIds,
      rootThreadId: threadId,
      runtimes: this.input.runtimes,
      operation: async (beginCommit) => {
        const blocked = await this.#blockedThreads(scope, threadIds);
        beginCommit();
        const committed = this.input.inventory.archiveThreads(scope, threadId, {
          ...input,
          expectedThreadIds: threadIds,
          beforeCommit: beginCommit,
          blockedThreadIds: new Set(blocked.keys()),
          now,
          assertOpenTasks: (ids) =>
            this.input.tasks.assertOpenThreadTaskSnapshot(
              scope,
              ids,
              disposition,
              input.expectedOpenTaskSnapshot,
            ),
          applyOpenTasks:
            disposition === "keep"
              ? undefined
              : (archivedThreadIds) =>
                  this.input.tasks.applyOpenThreadTaskDisposition(
                    scope,
                    archivedThreadIds,
                    disposition,
                    now,
                  ),
        });
        // Keep the maintenance fences through native synchronization. Include
        // already-archived members so a manual retry can synchronize old rows.
        await finishCommittedArchive(async () => {
          const archived = committed.states.filter(state => state.inventoryState === "archived").map(state => state.threadId);
          if (archived.length) await this.input.nativeArchive?.archive(scope, archived);
        });
        return committed;
      },
    });
    return finishCommittedArchive(async () => {
      await this.input.publications.publishCommitted(scope, result.states, now);
      for (const movedTaskId of result.movedTaskIds) {
        await this.input.taskPublications.publishTaskChange(scope, movedTaskId);
      }
      await this.#applyExecutionWorkspaceDisposition(
        scope,
        threadId,
        input.executionWorkspaceDisposition,
      );
      return result.states.map(state => state.threadId).filter(id =>
        this.input.inventory.getInventory(scope, id).inventoryState === "archived");
    });
  }

  async park(
    scope: RequestScope,
    threadId: string,
    input: {
      /** Trusted application turn ID when the invoking agent parks its own thread. */
      readonly selfParkTurnId?: string;
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly expectedStashedPromptCount?: number;
      readonly openTaskDisposition?: OpenTaskDisposition;
      readonly expectedOpenTaskSnapshot?: string;
    },
  ): Promise<void> {
    const now = this.input.now?.() ?? Date.now();
    const disposition = input.openTaskDisposition ?? "keep";
    const result = this.input.inventory.parkThread(scope, threadId, {
      ...input,
      now,
      assertOpenTasks: (ids) =>
        this.input.tasks.assertOpenThreadTaskSnapshot(
          scope,
          ids,
          disposition,
          input.expectedOpenTaskSnapshot,
        ),
      applyOpenTasks:
        disposition === "keep"
          ? undefined
          : () =>
              this.input.tasks.applyOpenThreadTaskDisposition(
                scope,
                [threadId],
                disposition,
                now,
              ),
    });
    // A retry may follow an Unpark, Settle or accepted input. Only the current
    // inventory should drive publication and Park's progress-speech behavior.
    const published = result.replayed ? this.input.inventory.getInventory(scope, threadId) : result.state;
    await this.input.publications.publishCommitted(scope, [published], now);
    for (const movedTaskId of result.movedTaskIds) {
      await this.input.taskPublications.publishTaskChange(scope, movedTaskId);
    }
  }

  assertExecutionWorkspaceDeletionAllowed(
    scope: RequestScope,
    threadId: string,
  ): void {
    const inventory = this.input.inventory.getInventory(scope, threadId);
    if (inventory.inventoryState !== "archived") {
      throw new DomainError(
        "invalid_transition",
        "Archive the thread before deleting its isolated workspace.",
      );
    }
  }

  #familyThreadIds(scope: RequestScope, threadId: string): readonly string[] {
    return this.input.lineage.listFamilyThreadIds(
      scope,
      threadId,
      MAXIMUM_APPLICATION_THREADS,
    );
  }

  async #blockedThreads(
    scope: RequestScope,
    threadIds: readonly string[],
  ): Promise<ReadonlyMap<string, BlockReason>> {
    return (await this.#impactFacts(scope, threadIds)).blocked;
  }

  async #applyExecutionWorkspaceDisposition(
    scope: RequestScope,
    threadId: string,
    disposition:
      | { readonly kind: "keep" }
      | {
          readonly kind: "delete";
          readonly expectedRevision: number;
          readonly operationId: string;
        },
  ): Promise<void> {
    if (disposition.kind !== "delete" || this.input.inventory.getInventory(scope, threadId).inventoryState !== "archived") return;
    await this.input.executionWorkspaces.delete(scope, threadId, disposition);
  }

  async #impactFacts(
    scope: RequestScope,
    threadIds: readonly string[],
  ): Promise<ImpactFacts> {
    const blocked = new Map<string, BlockReason>();
    const pendingQuestionCounts = new Map<string, number>();
    const stashedPromptCounts = new Map<string, number>();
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
          if (!summary) throw new Error("archive_thread_summary_missing");
          stashedPromptCounts.set(threadId, summary.stashedPromptCount);
          pendingQuestionCounts.set(threadId, summary.pendingQuestionCount);
          const loaded = await this.input.runtimes.captureLoadedState(
            scope,
            threadId,
            { purpose: "archive" },
          );
          const state = runState(
            this.input.inventory.isThreadCreationForceReset(scope, threadId) &&
              summary.backingState === "creating"
              ? "creation_unknown"
              : summary.backingState,
            loaded?.runState,
          );
          const uncertain = state === "disconnected" || state === "reconciling";
          if (loaded?.archiveHasLiveWork || (!uncertain && BLOCKED_RUN_STATES.has(state))) {
            blocked.set(threadId, state === "running" ? "running" : "active");
          }
        }),
      );
    }
    for (const threadId of this.input.inventory.findArchiveDurablyBlockedThreadIds(
      scope,
      threadIds,
    )) {
      if (!blocked.has(threadId)) blocked.set(threadId, "active");
    }
    return { blocked, stashedPromptCounts, pendingQuestionCounts };
  }
}
