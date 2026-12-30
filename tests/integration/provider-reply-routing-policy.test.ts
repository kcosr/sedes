import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { BackendError } from "../../src/server/backends/contracts.js";
import * as providerReply from "../../src/server/conversations/provider-started-reply.js";
import type { ProviderReplyTurnEvidence } from "../../src/server/conversations/provider-started-reply.js";
import type { SummarySourceTurn } from "../../src/server/conversations/turn-summary-source.js";
import { NotificationRepository } from "../../src/server/db/repositories/notification-repository.js";
import { captureProviderReplyInputPolicy, providerReplyCanRoute } from "../../src/server/db/repositories/notification-turn-policy.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import { ThreadGroupRepository } from "../../src/server/db/repositories/thread-group-repository.js";
import { TurnSummaryRepository } from "../../src/server/db/repositories/turn-summary-repository.js";
import { NotificationService } from "../../src/server/domain/notification-service.js";
import { ThreadNotificationRouter } from "../../src/server/domain/thread-notification-router.js";
import { defaultNotificationDelivery } from "../../src/shared/protocol/notification.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";

type Harness = Awaited<ReturnType<typeof createInMemoryThreadRuntimeHarness>>;

async function draft(h: Harness, title: string) {
  return (await h.lifecycle.createServerDraft(h.scope, {
    workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title, initialText: "",
  })).applicationThreadId;
}

function witnessed(applicationTurnId: string, ...inputOperationIds: string[]): ProviderReplyTurnEvidence {
  return { applicationTurnId, resolved: true, settled: true, backendCorrelations: [], inputOperationIds,
    firstInputOperationId: inputOperationIds[0] };
}

it.each(["thread_notification", "agent_control", "automatic_retry"] as const)(
  "checks both wake and launch ancestry with %s input, preserving independent settled turns", async kind => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const thread = await draft(h, "Parent");
      const sender = await draft(h, "Sender");
      const human = randomUUID();
      await h.mutations.admitInput(h.scope, thread, {
        mutationId: human, text: "Start work", runningPolicy: { mode: "queue" }, origin: { clientId: randomUUID() },
      });
      await vi.waitFor(() => expect(h.actors.observeInputRuntime(h.scope, thread)?.settled).toBe(true));
      await Promise.all(h.completionFollowUps.splice(0));
      const launch = witnessed(h.actors.observeInputRuntime(h.scope, thread)!.sourceTurnId!, human);
      const wake = witnessed("wake");
      const unknownLaunch = { ...witnessed("unknown"), resolved: false, settled: false };
      const capture = () => captureProviderReplyInputPolicy(h.database, h.scope, thread);
      const allows = (source: ProviderReplyTurnEvidence, ...launches: ProviderReplyTurnEvidence[]) =>
        providerReplyCanRoute(h.database, h.scope, thread, { inputPolicy: capture(), source, launches });
      expect(allows(wake, launch)).toBe(true);
      expect(allows(wake, unknownLaunch)).toBe(true);
      expect(allows(wake, { ...launch, settled: false })).toBe(false);
      expect(allows({ ...wake, resolved: false }, launch)).toBe(false);
      expect(providerReplyCanRoute(h.database, { ...h.scope, principalId: randomUUID() }, thread, {
        source: wake, launches: [launch], inputPolicy: capture(),
      })).toBe(false);
      expect(providerReplyCanRoute(h.database, h.scope, sender, { source: wake, launches: [unknownLaunch], inputPolicy: capture() })).toBe(false);

      const mutationId = randomUUID();
      const expectedThreadRevision = h.inventoryRepository.getThread(h.scope, thread).thread.revision;
      const { item } = h.queueRepository.enqueue(h.scope, thread, {
        text: "Future work", mutationId, taskReferences: [], attachmentIds: [], contextExcerpts: [], now: Date.now(),
        source: kind === "thread_notification" ? {
          kind, expectedThreadRevision, resolvedDeliveryMode: "queue", inputOrigin: {
            kind, deliveryId: mutationId, sourceThreadId: sender, sourceThreadLabel: { text: "Sender" },
            automatic: false, allowRecipientVoice: false, event: "turn.completed",
          },
        } : kind === "agent_control" ? {
          kind, expectedThreadRevision, resolvedDeliveryMode: "queue", initiatingAgentThreadId: sender,
        } : {
          kind, expectedThreadRevision, sourceFailureIdentity: `application-failure:${randomUUID()}`,
          executionSource: { kind: "user" }, routedPolicy: { quiet: false },
        },
      });
      // An exact settled launch cannot have consumed an unrelated, unclaimed pending input.
      expect(allows(wake, launch)).toBe(true);
      expect(allows(wake, unknownLaunch)).toBe(false);
      const observed = { source: wake, launches: [launch], inputPolicy: capture() };
      const recheck = () => providerReplyCanRoute(h.database, h.scope, thread, observed);
      h.queueRepository.claimHead(h.scope, thread, randomUUID(), Date.now());
      expect(recheck()).toBe(true);
      h.queueRepository.markUncertain(h.scope, thread, item.id, { now: Date.now(), diagnostic: "awaiting acceptance" });
      expect(allows(wake, launch)).toBe(false);
      expect(recheck()).toBe(true);
      const correlation = randomUUID();
      h.queueRepository.markAccepted(h.scope, thread, item.id, {
        expectedState: "uncertain", acceptedAt: Date.now(), backendCorrelation: correlation,
      });
      expect(recheck()).toBe(true);
      // A later exact link to an already witnessed turn still revokes that turn's authority.
      const tainted = witnessed("tainted", mutationId);
      new SubmissionCompletionRepository(h.database).observeBackendCompletion(h.scope, thread, {
        completionIdentity: randomUUID(), backendCorrelation: correlation, applicationTurnId: tainted.applicationTurnId,
        outcome: "completed", result: { text: "Done." }, classifiedResult: null, observedAt: Date.now(),
      });
      expect(allows(wake, launch)).toBe(true);
      expect(allows(wake, launch, tainted)).toBe(false);
      expect(providerReplyCanRoute(h.database, h.scope, thread, { ...observed, launches: [launch, witnessed(tainted.applicationTurnId)] })).toBe(false);
      expect(allows(tainted, launch)).toBe(false);
      expect(allows(wake, { ...launch, inputOperationIds: [human, mutationId] })).toBe(false);
      expect(allows(wake, { ...launch, backendCorrelations: [correlation] })).toBe(false);
      expect(allows(wake, unknownLaunch)).toBe(false);
    } finally { await h.close(); }
  }, 20_000,
);

function routingFixture(h: Harness) {
  const repository = new NotificationRepository(h.database);
  const receipts = new TurnSummaryRepository(h.database, h.inventoryRepository);
  const source: SummarySourceTurn = {
    sourceDigest: "1".repeat(64), replyText: "Parent reply.", userText: null, failureMessage: null,
    userTruncated: false, replyTruncated: false, outcome: "completed",
  };
  const readSource = vi.fn(async () => source);
  const router = new ThreadNotificationRouter({
    inventory: h.inventoryRepository, queue: h.queueRepository, mutations: h.mutations, lifecycle: h.lifecycle,
    notifications: repository, summaries: { readSource, recordDelivery: receipts.recordDelivery.bind(receipts),
      existingDelivery: receipts.existingDelivery.bind(receipts) },
  });
  const admitted = vi.spyOn(router, "automatic");
  const service = new NotificationService({ repository, route: (scope, event, key, dispatch, revision, provider) =>
    router.automatic(scope, event, key, dispatch, revision, null, provider) });
  return { repository, receipts, source, readSource, router, admitted, service };
}

it("filters automatic replies before reading history and still allows manual Notify on the same turn", async () => {
  const h = await createInMemoryThreadRuntimeHarness();
  const { repository, receipts, source, readSource, router, admitted, service } = routingFixture(h);
  try {
    const main = await draft(h, "Main");
    const member = await draft(h, "Member");
    const recipient = await draft(h, "Recipient");
    const groups = new ThreadGroupRepository(h.database);
    const { groupId } = groups.createAndAssign(h.scope, main, {
      name: "Workers", members: [main, member].map(threadId => ({ threadId, expectedRevision: 0 })),
      now: Date.now(), mutationId: randomUUID(),
    });
    const delivery = defaultNotificationDelivery();
    delivery["turn.completed"].sendToThread = true;
    delivery["turn.completed"].sendToThreadMainOnly = true;
    const settings = { enabled: true, recipientThreadId: recipient, allowRecipientVoice: false, defaultReplyView: "full" as const,
      scriptPath: "", arguments: [], timeoutSeconds: 10, assistantResultPhases: [], delivery };
    const { revision } = service.update(h.scope, { ...settings, expectedRevision: 0 });
    const emit = (id: string, turnId: string) => service.emitProviderReply(h.scope, {
      event: "turn.completed", occurredAt: new Date().toISOString(), thread: { id, title: "Parent" },
      turn: { id: turnId, outcome: "completed" }, title: "Reply ready", message: "Parent",
    }, {
      expectedGeneration: repository.readDispatch(h.scope).generation, userInputRevision: 0,
      canRoute: () => true, expectedSource: source,
    });

    const skipped = randomUUID();
    expect(emit(member, skipped)).toBe("not_main");
    await Promise.resolve();
    expect(admitted).not.toHaveBeenCalled();
    expect(readSource).not.toHaveBeenCalled();
    const manual = await router.manual(h.scope, member, skipped, randomUUID(), recipient);
    expect(receipts.existingDelivery(h.scope, manual.deliveryId)).toMatchObject({
      origin: "manual", sourceThreadId: member, sourceTurnId: skipped,
    });

    // The designation changes during the source read. The original decision stands.
    readSource.mockImplementationOnce(async () => {
      groups.setMain(h.scope, groupId!, { threadId: member, expectedRevision: 0, expectedAssignmentRevision: 1,
        now: Date.now(), mutationId: randomUUID() });
      return source;
    });
    const inFlight = randomUUID();
    expect(emit(main, inFlight)).toBe("scheduled");
    await Promise.resolve();
    await expect(admitted.mock.results.at(-1)!.value).resolves.toBeUndefined();
    expect(h.database.prepare("SELECT source_turn_id FROM summary_delivery_receipts WHERE origin = 'automatic'").all())
      .toEqual([{ source_turn_id: inFlight }]);
    expect(emit(main, randomUUID())).toBe("not_main");
    expect(emit(member, skipped)).toBe("not_claimed");

    // A routing policy edit still revokes pending admission.
    readSource.mockImplementationOnce(async () => {
      delivery["turn.completed"].sendToThreadMainOnly = false;
      service.update(h.scope, { ...settings, expectedRevision: revision });
      return source;
    });
    expect(emit(member, randomUUID())).toBe("scheduled");
    await Promise.resolve();
    await expect(admitted.mock.results.at(-1)!.value).rejects.toMatchObject({ code: "conflict" });
    expect(h.database.prepare("SELECT count(*) AS n FROM summary_delivery_receipts").get()).toEqual({ n: 2 });
  } finally {
    await service.close();
    await h.close();
  }
}, 20_000);

it("checks the source digest, reply and current policy before committing recipient admission", async () => {
  const h = await createInMemoryThreadRuntimeHarness();
  const { repository, source, readSource, router, admitted, service } = routingFixture(h);
  const diagnostic = vi.spyOn(providerReply, "recordProviderReplyDiagnostic");
  try {
    const thread = await draft(h, "Parent");
    const recipient = await draft(h, "Recipient");
    const delivery = defaultNotificationDelivery();
    delivery["turn.completed"].sendToThread = true;
    service.update(h.scope, { enabled: true, recipientThreadId: recipient, allowRecipientVoice: false, defaultReplyView: "full",
      scriptPath: "", arguments: [], timeoutSeconds: 10, assistantResultPhases: [], delivery, expectedRevision: 0 });

    for (const mismatch of ["digest", "text", "policy"] as const) {
      let eligible = true;
      readSource.mockImplementationOnce(async () => {
        if (mismatch === "policy") eligible = false;
        return source;
      });
      const turnId = randomUUID();
      const candidate = {
        expectedGeneration: repository.readDispatch(h.scope).generation, userInputRevision: 0,
        canRoute: vi.fn(() => eligible), expectedSource: {
          sourceDigest: mismatch === "digest" ? "2".repeat(64) : source.sourceDigest,
          replyText: mismatch === "text" ? "Different reply." : source.replyText,
        },
      };
      expect(service.emitProviderReply(h.scope, { event: "turn.completed", occurredAt: new Date().toISOString(),
        thread: { id: thread, title: "Parent" }, turn: { id: turnId, outcome: "completed" }, title: "Reply ready", message: "Parent" },
      candidate)).toBe("scheduled");
      await Promise.resolve();
      const routed = admitted.mock.results.at(-1)!.value;
      await expect(routed).resolves.toBeUndefined();
      expect(candidate.canRoute.mock.calls).toEqual(mismatch === "policy"
        ? [["observation"], ["admission"]] : [["observation"]]);
      expect(h.database.prepare("SELECT count(*) AS n FROM summary_delivery_receipts").get()).toEqual({ n: 0 });
      expect(h.database.prepare("SELECT count(*) AS n FROM conversation_creation_attempts WHERE application_thread_id = ?").get(recipient)).toEqual({ n: 0 });
    }
    // A reserved first-send receipt still needs a successful outcome for the admission diagnostic.
    const create = vi.spyOn(h.driver, "create");
    for (const crossedSubmissionBoundary of [false, true]) {
      const turnId = randomUUID();
      create.mockRejectedValueOnce(new BackendError({
        category: crossedSubmissionBoundary ? "submission_unknown" : "rejected",
        retryable: crossedSubmissionBoundary, crossedSubmissionBoundary, safeMessage: "Fixture first send failed.",
      }));
      const event = { event: "turn.completed", occurredAt: new Date().toISOString(), thread: { id: thread, title: "Parent" },
        turn: { id: turnId, outcome: "completed" }, title: "Reply ready", message: "Parent" } as const;
      await expect(router.automatic(h.scope, event, turnId, repository.readDispatch(h.scope), 0, null, {
        canRoute: () => true, expectedGeneration: repository.readDispatch(h.scope).generation,
        expectedSource: source, userInputRevision: 0,
      })).rejects.toMatchObject({ code: crossedSubmissionBoundary ? "operation_outcome_uncertain" : "invalid_transition" });
      expect(diagnostic).toHaveBeenCalledWith(thread, turnId,
        crossedSubmissionBoundary ? "first_send_recovery_required" : "first_send_aborted");
      expect(diagnostic).not.toHaveBeenCalledWith(thread, turnId, "admitted");
    }
  } finally {
    diagnostic.mockRestore();
    await service.close();
    await h.close();
  }
}, 20_000);

it.each(["idle", "failed"] as const)("queues behind an accepted Submit while the recipient still projects %s, preserving Stop and uncertainty fences", async priorState => {
  const setupId = randomUUID(), secondId = randomUUID();
  let setupObserved!: () => void, secondObserved!: () => void;
  const setupCompleted = new Promise<void>(resolve => { setupObserved = resolve; });
  const secondCompleted = new Promise<void>(resolve => { secondObserved = resolve; });
  const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000, onObservedCompletion: (_scope, row) => {
    if (row.operationId === setupId) setupObserved();
    if (row.operationId === secondId) secondObserved();
  } });
  const sendNativeEvent = h.driver.emit.bind(h.driver);
  const scheduleResponse = h.driver.scheduleScriptedResponse.bind(h.driver);
  const held: (() => void)[] = [];
  let hold = false;
  const release = () => {
    hold = false;
    for (const deliver of held.splice(0)) deliver();
  };
  // Publish the accepted Submit's start before its scripted response advances
  // the native snapshot. Only the admission window is held.
  vi.spyOn(h.driver, "scheduleScriptedResponse").mockImplementation((...args) => {
    if (hold) held.push(() => scheduleResponse(...args));
    else scheduleResponse(...args);
  });
  let failInitialTurn = priorState === "failed";
  vi.spyOn(h.driver, "emit").mockImplementation((...args) => {
    const [record, event] = args;
    if (failInitialTurn && event.type === "turn_completed") {
      const turn = { ...event.turn, status: "failed" as const };
      record.snapshot.turnsById[turn.backendTurnId] = turn;
      sendNativeEvent(record, { ...event, turn });
    } else if (failInitialTurn && event.type === "run_state_changed" && event.state === "idle") {
      record.snapshot.runState = "failed";
      failInitialTurn = false;
      sendNativeEvent(record, { ...event, state: "failed" });
    } else if (hold) held.push(() => sendNativeEvent(...args));
    else sendNativeEvent(...args);
  });
  try {
    const recipient = await draft(h, "Recipient");
    await h.mutations.admitInput(h.scope, recipient, { mutationId: setupId, text: "Start the recipient",
      runningPolicy: { mode: "queue" }, origin: { clientId: randomUUID() } });
    await setupCompleted;
    await vi.waitFor(() => expect(h.actors.observeInputRuntime(h.scope, recipient)).toMatchObject({ settled: true, runState: priorState }));
    await Promise.all(h.completionFollowUps.splice(0));
    const admit = (mutationId: string) => h.mutations.admitRecipientInput(h.scope, recipient, {
      replay: () => undefined,
      firstSend: async () => { throw new Error("Recipient already bound"); },
      enqueue: delivery => h.queueRepository.enqueue(h.scope, recipient, {
        text: "Summarize the new reply", mutationId, taskReferences: [], contextExcerpts: [], attachmentIds: [], now: Date.now(),
        source: { kind: "thread_notification", inputOrigin: { kind: "thread_notification", event: "turn.completed",
          deliveryId: mutationId, sourceThreadId: "source", sourceThreadLabel: { text: "Parent" },
          allowRecipientVoice: false, automatic: true }, ...delivery },
      }).item,
    });
    hold = true;
    const first = await admit(randomUUID());
    expect(first.resolvedDeliveryMode).toBe("submit");
    await vi.waitFor(() => expect(h.queueRepository.get(h.scope, recipient, first.id).state).toBe("accepted"));
    expect(h.actors.observeInputRuntime(h.scope, recipient)).toMatchObject({ authoritative: true, settled: false, runState: priorState });

    const operations = h.mutations.input.operations;
    const stop = randomUUID();
    operations.prepareInterrupt(h.scope, recipient, { operationId: stop, now: Date.now() });
    await expect(admit(randomUUID())).rejects.toMatchObject({ code: "invalid_transition" });
    operations.markInterruptStarted(h.scope, stop);
    await expect(admit(randomUUID())).rejects.toMatchObject({ code: "operation_outcome_uncertain" });
    operations.rejectInterruptProvenNotApplied(h.scope, stop);
    const second = await admit(secondId);
    expect(second).toMatchObject({ state: "pending", resolvedDeliveryMode: "queue" });
    expect(h.completion.find(h.scope, recipient, second.mutationId)).toBeUndefined();
    release();
    await secondCompleted;
    expect(h.completion.find(h.scope, recipient, secondId)?.completionOutcome).toBe("completed");
    expect(h.queueRepository.list(h.scope, recipient).map(item => item.mutationId)).toEqual([first.mutationId, second.mutationId]);
  } finally {
    release();
    await h.close();
  }
}, 20_000);
