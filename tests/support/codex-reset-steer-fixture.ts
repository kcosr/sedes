import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { CodexRuntimeReceiptStore } from "../../src/server/backends/codex/runtime/codex-runtime-receipt-store.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { ThreadForceResetRepository } from "../../src/server/db/repositories/thread-force-reset-repository.js";
import type { RequestScope } from "../../src/server/identity/identity-provider.js";

/** Simulate losing the remote reply between reservation and durable handoff. */
export function resetReservedSteer(database: Database.Database, scope: RequestScope, threadId: string, scenario: "steer" | "queue" | "resend" | "promoted" = "steer") {
  const mode = scenario === "queue" || scenario === "promoted" ? "queue" : "steer";
  const binding = new ConversationBindingRepository(database).getBinding(scope, threadId)!;
  const authority = { scope: { ...scope, executionEnvironmentId: binding.executionEnvironmentId,
    backendInstanceId: binding.backendInstanceId }, runtimeId: randomUUID() };
  const inventory = new InventoryRepository(database);
  const revision = () => inventory.getThread(scope, threadId).thread.revision;
  const queue = new QueuedInputRepository(database);
  const operations = new ConversationOperationRepository(database);
  const store = new CodexRuntimeReceiptStore(database);
  const now = Date.now(), operationId = randomUUID();
  const target = { kind: "turn" as const, turnId: randomUUID() };
  const item = queue.enqueue(scope, threadId, {
    mutationId: mode === "steer" ? operationId : randomUUID(), text: "An interrupted steer", contextExcerpts: [], attachmentIds: [], taskReferences: [],
    source: { kind: "direct_input", expectedThreadRevision: revision(), resolvedDeliveryMode: mode,
      ...(mode === "steer" ? { resolvedSteerTarget: target } : {}) },
    now,
  }).item;
  const expectedThreadRevision = revision();
  const reserved = queue.reserveHeadForSteer(scope, threadId, item.id, {
    steerOperationId: operationId, ...(mode === "steer" ? { target } : {}), expectedThreadRevision, now,
  });
  operations.prepareQueuedInputSteer(scope, threadId, {
    mutationId: operationId, queuedInputId: item.id, text: item.text, contextExcerpts: [], attachmentIds: [], taskContexts: [],
    expectedThreadRevision, priorQueueState: reserved.priorState, priorDiagnostic: reserved.priorDiagnostic,
    priorNextAttemptAt: reserved.priorNextAttemptAt, now,
  });
  operations.markSteerSubmissionStarted(scope, operationId, target);
  const applicationOperationId = scenario === "resend" ? randomUUID() : operationId;
  if (scenario === "resend" || scenario === "promoted") {
    queue.markSteerUncertain(scope, threadId, item.id, {
      steerOperationId: operationId, diagnostic: "Steer timed out.", allowResend: true, allowQueueIfUnused: true, now,
    });
    if (scenario === "resend" && !queue.reserveSteerResend(scope, threadId, item.id, operationId, applicationOperationId)) {
      throw new Error("Could not reserve a second Steer");
    }
  }
  const reservation = { operationId: randomUUID(), method: "turn/steer", nativeGeneration: 1, requestFingerprint: "b".repeat(64),
    correlation: { kind: "steer" as const, applicationThreadId: threadId, applicationOperationId } };
  store.reserve(authority, reservation);
  const resets = new ThreadForceResetRepository(database);
  resets.forceReset(scope, threadId, { expectedBlockerFingerprint: resets.impact(scope, threadId).blockerFingerprint,
    mutationId: randomUUID(), now });
  return { store, authority, reservation, operationId, binding, item };
}
