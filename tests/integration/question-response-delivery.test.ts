import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { openOverlayDatabase } from "../../src/server/db/database.js";
import {
  applyBackendNormalizationMigration,
  applyDatabaseMigrations,
  backendNormalizedMigrations,
} from "../../src/server/db/migrate.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { QuestionRequestService } from "../../src/server/domain/question-request-service.js";
import { ThreadCompletionCallbackRepository } from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import { UserInputRevisionRepository } from "../../src/server/db/repositories/user-input-revision-repository.js";
import { projectQueuedInputPresentation } from "../../src/server/conversations/queued-input-projection.js";
import { DEFAULT_QUEUE_RETRY_POLICY, QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { QuestionRequestRepository } from "../../src/server/db/repositories/question-request-repository.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { databaseSnapshotFixture } from "../support/database-snapshot.js";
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

const databases: Database.Database[] = [];
afterEach(() => databases.splice(0).forEach((database) => database.close()));
const migratedThread = databaseSnapshotFixture((version: number) => {
  const database = openOverlayDatabase(":memory:");
  const scope = new SingleUserIdentityProvider(database).getScope();
  const legacy = new ThreadInventoryService(new OverlayRepository(database));
  const environment = legacy.getLocalEnvironment(scope);
  const workspace = legacy.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/question-requests",
      displayName: "Questions",
      availability: "available",
      trustState: "trusted",
    },
    100,
  );
  const threadId = legacy.createThread(
    scope,
    { workspaceId: workspace.id },
    200,
  ).thread.id;
  const coordinator = legacy.createThread(scope, { workspaceId: workspace.id }, 220).thread.id;
  applyBackendNormalizationMigration(database, {
    configuration,
    quiescentCutoverConfirmed: true,
    appliedAt: 300,
  });
  applyDatabaseMigrations(
    database,
    backendNormalizedMigrations.filter(
      (migration) => migration.version <= version,
    ),
  );
  return { database, data: { scope, threadId, coordinator } };
});
function fixture(version = Number.POSITIVE_INFINITY) {
  const { database, data: { scope, threadId, coordinator } } = migratedThread(version);
  databases.push(database);
  const inventory = new InventoryRepository(database);
  return {
    database,
    scope,
    threadId,
    coordinator,
    inventory,
    repository: new QuestionRequestRepository(database, inventory),
  };
}

describe("question response delivery intent", () => {
  it.each([
    {
      state: "active with pending work",
      settled: false,
      target: "turn-1",
      expected: "steer",
    },
    {
      state: "active with a claimed Submit",
      settled: false,
      target: "turn-1",
      expected: "queue",
    },
    { state: "active", settled: false, target: "turn-1", expected: "steer" },
    { state: "idle", settled: true, target: null, expected: "submit" },
    {
      state: "unsupported active",
      settled: false,
      target: null,
      expected: "queue",
    },
  ])(
    "admits $state replies as $expected without changing the draft",
    async ({ state, settled, target, expected }) => {
      const { database, scope, threadId, inventory, repository } = fixture();
      new ConversationBindingRepository(database).bindDiscoveredConversation(
        scope,
        threadId,
        {
          backendConversationId: "question-session",
          now: 400,
        },
      );
      const queue = new QueuedInputRepository(database);
      const earlier = state === "active with pending work" || state === "active with a claimed Submit";
      if (earlier) {
        queue.enqueue(scope, threadId, {
          mutationId: "prior-answer",
          text: "Earlier queued answer",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          now: 500,
          source: {
            kind: "question_response",
            resolvedDeliveryMode: "queue",
            expectedThreadRevision: inventory.getThread(scope, threadId).thread
              .revision,
            inputOrigin: {
              kind: "question_response",
              requestId: "prior",
              sourceItemId: "prior-item",
              answers: [
                { questionIndex: 0, question: "Earlier?", answer: "Yes" },
              ],
            },
          },
        });
        if (state === "active with a claimed Submit") {
          expect(queue.claimHead(scope, threadId, "earlier-anchor", 510)?.state).toBe("dispatching");
        }
      }
      const withConversation = vi.fn(async (_scope, _id, operation) =>
        operation({
          authoritativelySettled: settled,
          steerTarget: async () => (target ? { kind: "turn", turnId: target } : null),
        }),
      );
      const service = new QuestionRequestService({
        repository,
        inventory,
        queue,
        gateway: { withConversation },
        dispatch: { dispatchAdmitted: vi.fn(async () => undefined) },
        publish: () => undefined,
        onOpened: () => undefined,
      });
      service.observe(scope, threadId, "sample", {
        questions: [{ title: "Which?", options: ["One", "Two"] }],
      });
      const request = service.list(scope, threadId).requests[0]!;
      const input = {
        revision: request.revision,
        answers: [{ questionIndex: 0, answer: "One" }],
      };
      await service.respond(scope, threadId, request.id, input);
      const item = queue.list(scope, threadId).at(-1)!;
      expect(item.resolvedDeliveryMode).toBe(expected);
      expect(item.resolvedSteerTarget).toEqual(
        expected === "steer" ? { kind: "turn", turnId: target } : null,
      );
      expect(item.inputOrigin?.kind).toBe("question_response");
      expect(item.requestedDraftRevision).toBeNull();
      await service.respond(scope, threadId, request.id, input);
      expect(withConversation).toHaveBeenCalledTimes(1);
      expect(queue.list(scope, threadId)).toHaveLength(earlier ? 2 : 1);
      if (earlier) {
        expect(queue.findActiveHead(scope, threadId)?.mutationId).toBe("prior-answer");
      }
    },
  );
});

function delegatedFixture() {
  const f = fixture();
  const { database, inventory, repository, scope, threadId, coordinator } = f;
  const bindings = new ConversationBindingRepository(database);
  for (const id of [threadId, coordinator]) {
    bindings.bindDiscoveredConversation(scope, id, { backendConversationId: `session-${id}`, now: 400 });
  }
  const queue = new QueuedInputRepository(database);
  const callbacks = new ThreadCompletionCallbackRepository(database);
  const userInput = new UserInputRevisionRepository(database);
  const onAdmitted = vi.fn(() => { expect(database.inTransaction).toBe(true); });
  const withConversation = vi.fn(async (_scope, _id, operation) => operation({ authoritativelySettled: true }));
  const service = new QuestionRequestService({
    repository, inventory, queue,
    gateway: { withConversation },
    dispatch: { dispatchAdmitted: vi.fn(async () => undefined) },
    publish: vi.fn(),
    onAdmitted,
    onOpened: vi.fn(),
  });
  return { ...f, queue, callbacks, userInput, service, onAdmitted, withConversation };
}

describe("delegated queue admission", () => {
  it("binds a question to its turn and atomically queues an attributed answer with a new callback", async () => {
    const { scope, threadId, coordinator, queue, callbacks, service, onAdmitted, withConversation, userInput } = delegatedFixture();
    const before = userInput.capture(scope, threadId, []);
    const payload = { questions: [{ title: "Color?", options: ["Red", "Blue"] }, { title: "Why?", options: null }] };
    service.observe(scope, threadId, "item", payload, "turn");
    const request = service.list(scope, threadId).requests[0]!;
    expect(onAdmitted).toHaveBeenCalledWith(scope, request, "turn");
    const mutationId = randomUUID();
    const assertAuthority = vi.fn();
    const answers = [{ questionIndex: 1, answer: "Readable" }, { questionIndex: 0, answer: "Blue" }];
    const respond = (source = coordinator, revision = request.revision, entries = answers) =>
      service.respondForAgent(scope, threadId, request.id, { revision, answers: entries }, source, assertAuthority, mutationId);
    const first = await respond();
    expect(service.list(scope, threadId).requests).toEqual([]);
    expect(assertAuthority).toHaveBeenCalledTimes(2);
    expect(first.queuedInput).toMatchObject({
      origin: "agent_control", initiatingAgentThreadId: coordinator, deliveryOperationId: mutationId,
      inputOrigin: {
        kind: "agent_question_response", requestId: request.id, revision: request.revision,
        sourceThreadId: coordinator, sourceItemId: "item",
        answers: [{ questionIndex: 0, question: "Color?", answer: "Blue" }, { questionIndex: 1, question: "Why?", answer: "Readable" }],
      },
    });
    const admitted = queue.findByMutationId(scope, threadId, mutationId)!;
    expect(admitted.isUserInput).toBe(0);
    expect(admitted.text).toContain(`[sourceThreadId=${coordinator}]:\nQuestion: Color?\nAnswer: Blue`);
    expect(admitted.text).not.toContain("User responded");
    expect(projectQueuedInputPresentation(admitted, 1, mutationId).inputOrigin).toEqual(first.queuedInput?.inputOrigin);
    const callback = callbacks.findForTargetOperation(scope, threadId, mutationId);
    expect(callback).toMatchObject({ callerThreadId: coordinator, state: "registered" });
    expect(await respond(coordinator, request.revision, [...answers].reverse())).toEqual(first);
    const claim = queue.claimHead(scope, threadId, "anchor", Date.now())!;
    queue.markAccepted(scope, threadId, claim.id, { expectedState: "dispatching", acceptedAt: Date.now() });
    expect(await respond()).toMatchObject({ deliveryState: "accepted", queuedInput: null, deliveryOperationId: mutationId });
    expect(service.input.dispatch.dispatchAdmitted).toHaveBeenCalledOnce();
    await expect(respond(threadId)).rejects.toMatchObject({ code: "conflict" });
    await expect(respond(coordinator, request.revision + 1)).rejects.toMatchObject({ code: "conflict" });
    await expect(respond(coordinator, request.revision, [answers[0]!])).rejects.toMatchObject({ code: "conflict" });
    expect(withConversation).toHaveBeenCalledTimes(1);
    expect(queue.list(scope, threadId)).toHaveLength(1);
    expect(callbacks.findForTargetOperation(scope, threadId, mutationId)).toEqual(callback);
    expect(userInput.capture(scope, threadId, [])).toEqual(before);
  });

  it("preserves other inbox questions and fences stale human and agent replies by revision", async () => {
    const { scope, threadId, coordinator, queue, callbacks, service } = delegatedFixture();
    service.observe(scope, threadId, "item", {
      questions: [{ title: "Color?", options: null }, { title: "Size?", options: null }],
    }, "turn");
    const request = service.list(scope, threadId).requests[0]!;
    const stale = { revision: request.revision, answers: [{ questionIndex: 0, answer: "Blue" }] };
    const first = await service.respondForAgent(scope, threadId, request.id,
      { revision: request.revision, answers: [{ questionIndex: 1, answer: "Wide" }] }, coordinator, vi.fn(), randomUUID());
    expect(first.requests).toMatchObject([{ revision: 2, questions: [{ index: 0, title: "Color?" }] }]);
    await expect(service.respond(scope, threadId, request.id, stale)).rejects.toMatchObject({ code: "conflict" });
    const second = randomUUID();
    await expect(service.respondForAgent(scope, threadId, request.id, stale, coordinator, vi.fn(), second))
      .rejects.toMatchObject({ code: "conflict" });
    expect(callbacks.findForTargetOperation(scope, threadId, second)).toBeUndefined();
    const final = await service.respond(scope, threadId, request.id, { ...stale, revision: 2 });
    expect(final.requests).toEqual([]);
    expect(queue.list(scope, threadId).map(item => item.inputOrigin?.kind))
      .toEqual(["agent_question_response", "question_response"]);
  });

  it("leaves the question open and registers no callback if authority changed while acquiring the runtime", async () => {
    const { scope, threadId, coordinator, queue, callbacks, service, database } = delegatedFixture();
    service.observe(scope, threadId, "source", { questions: [{ title: "Proceed?", options: null }] }, "turn");
    const request = service.list(scope, threadId).requests[0]!;
    const mutationId = randomUUID();
    await expect(service.respondForAgent(scope, threadId, request.id,
      { revision: request.revision, answers: [{ questionIndex: 0, answer: "Yes" }] }, coordinator, () => {
        if (database.inTransaction) throw new Error("Revoked");
      }, mutationId)).rejects.toThrow("Revoked");
    expect(service.list(scope, threadId).requests).toEqual([request]);
    expect(queue.list(scope, threadId)).toEqual([]);
    expect(callbacks.findForTargetOperation(scope, threadId, mutationId)).toBeUndefined();
  });

  it.each(["submit", "pending steer", "dispatched steer"])("keeps failed %s notices from stalling later results", (stage) => {
    const mode = stage === "submit" ? "submit" : "steer";
    const { scope, threadId, coordinator, queue, callbacks, inventory, userInput } = delegatedFixture();
    const before = userInput.capture(scope, coordinator, []);
    const mutationId = randomUUID();
    const { item } = queue.enqueue(scope, coordinator, {
      mutationId, text: "Review needs input", contextExcerpts: [], attachmentIds: [], taskReferences: [], now: 500,
      source: {
        kind: "agent_control", initiatingAgentThreadId: threadId, resolvedDeliveryMode: mode,
        expectedThreadRevision: inventory.getThread(scope, coordinator).thread.revision,
        ...(mode === "steer" ? { resolvedSteerTarget: { kind: "turn" as const, turnId: "turn" } } : {}),
        inputOrigin: { kind: "agent_request", noticeId: randomUUID(), sourceThreadId: threadId, sourceThreadLabel: { text: "Reviewer" } },
      },
    });
    expect(item.inputOrigin?.kind).toBe("agent_request");
    expect(callbacks.findForTargetOperation(scope, coordinator, mutationId)).toBeUndefined();
    expect(userInput.capture(scope, coordinator, [])).toEqual(before);
    if (mode === "submit") {
      queue.claimHead(scope, coordinator, "anchor", 510);
      queue.handleCleanFailure(scope, coordinator, item.id, {
        expectedState: "dispatching", retryable: false, diagnostic: "Closed", failureReason: "not_sent",
        now: 520, retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
      });
    } else if (stage === "pending steer") {
      queue.failPendingRequestedSteer(scope, coordinator, item.id, { now: 520, diagnostic: "Closed" });
    } else {
      queue.reserveHeadForSteer(scope, coordinator, item.id, {
        steerOperationId: mutationId, target: item.resolvedSteerTarget!,
        expectedThreadRevision: inventory.getThread(scope, coordinator).thread.revision, now: 510,
      });
      queue.failSteerNotSent(scope, coordinator, item.id, {
        steerOperationId: mutationId, expectedState: "dispatching", now: 520, diagnostic: "Closed",
      });
    }
    expect(queue.get(scope, coordinator, item.id)).toMatchObject({ state: "failed", failureAcknowledgedAt: 520 });
    expect(queue.listActive(scope, coordinator)).toEqual([]);
    expect(queue.hasSteerBlockingInput(scope, coordinator)).toBe(false);
  });
});
