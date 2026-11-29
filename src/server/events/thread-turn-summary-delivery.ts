import type { ThreadApplicationService } from "../conversations/thread-application-service.js";
import type { TurnSummaryRepository } from "../db/repositories/turn-summary-repository.js";
import { TurnSummaryService, type TurnSummaryServiceOptions } from "../domain/turn-summary-service.js";
import type { ScopedThreadEventHubRegistry } from "./thread-runtime-coordinator.js";

/** Both direct snapshots and subscribed threads reconcile against the same scoped SQLite rows. */
export function createThreadTurnSummaries(
  repository: TurnSummaryRepository,
  hubs: ScopedThreadEventHubRegistry,
  threads: ThreadApplicationService,
  input: Omit<TurnSummaryServiceOptions, "onChanged">,
): TurnSummaryService {
  const service = new TurnSummaryService(repository, {
    ...input,
    onChanged(scope, threadId, change) {
      hubs.peek(scope, threadId)?.publishSummaryChange(change);
    },
  });
  hubs.bindTurnSummaries(service.reconcile.bind(service));
  threads.bindTurnSummaryReader(hubs.projectTurnSummaries.bind(hubs));
  return service;
}
