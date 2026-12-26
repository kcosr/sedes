import { MAXIMUM_THREAD_INPUT_BYTES } from "../../src/shared/protocol/context-excerpts.js";
import { largeDirectInputText, largeDirectInputWithPrefix } from "../support/large-direct-input.js";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { directInputRequestSchema, type DirectInputRequest } from "../../src/shared/protocol/thread-input.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { DirectInputRepository } from "../../src/server/db/repositories/direct-input-repository.js";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { BackendError } from "../../src/server/backends/contracts.js";
import { ThreadActivityService } from "../../src/server/conversations/thread-activity-service.js";
import { AutomaticModelRetryService } from "../../src/server/conversations/automatic-model-retry-service.js";
import { ThreadMutationGateway } from "../../src/server/conversations/thread-mutation-gateway.js";
import { ConversationActor } from "../../src/server/conversations/conversation-actor.js";
import { projectApiError } from "../../src/server/http/errors.js";
import { NotificationLifecycleObserver } from "../../src/server/domain/notification-lifecycle-observer.js";
import type { ConversationInputRuntimeObservation } from "../../src/server/conversations/conversation-actor-manager.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";

type Harness = Awaited<ReturnType<typeof createInMemoryThreadRuntimeHarness>>;
const request = (text = "Spoken input"): DirectInputRequest => ({
  mutationId: randomUUID(), text, origin: { clientId: randomUUID() }, runningPolicy: { mode: "queue" },
});
async function draft(harness: Harness, initialText = "Keep this composer text") {
  return harness.lifecycle.createServerDraft(harness.scope, {
    workspaceId: harness.workspaceRecord.id, connectionProfileId: harness.connection.id,
    title: "Direct input", initialText,
  });
}
async function settled(harness: Harness, threadId: string) {
  await vi.waitFor(() => expect(harness.actors.observeInputRuntime(harness.scope, threadId)?.settled).toBe(true), { timeout: 15_000 });
  await Promise.all(harness.completionFollowUps.splice(0));
}

describe("direct thread input admission", { timeout: 30_000 }, () => {
  it("authorizes abandonment lookups without acquiring a conversation runtime", async () => {
    const h = await createInMemoryThreadRuntimeHarness();
    try {
      const threadId = (await draft(h)).applicationThreadId;
      const otherThreadId = (await draft(h, "Other thread")).applicationThreadId;
      const pendingId = randomUUID();
      const unknownId = randomUUID();
      const operations = new ConversationOperationRepository(h.database);
      operations.prepareInterrupt(h.scope, threadId, { operationId: pendingId, now: 500 });
      const acquire = vi.spyOn(h.runtimes, "acquire").mockRejectedValue(new Error("Lookup must not acquire a runtime"));
      const actorAcquire = vi.spyOn(h.actors, "acquire");
      expect(await h.threads.readAbandonedInputOperations(h.scope, threadId, [pendingId, unknownId]))
        .toEqual({ threadId, abandonedOperationIds: [] });
      await expect(h.threads.readAbandonedInputOperations({ ...h.scope, principalId: "foreign" }, threadId, [unknownId]))
        .rejects.toThrow();
      await expect(h.threads.readAbandonedInputOperations({ ...h.scope, tenantId: "foreign" }, threadId, [unknownId]))
        .rejects.toThrow();
      expect(() => h.mutations.readAbandonedInputOperations({ ...h.scope, principalId: "foreign" }, threadId, [unknownId]))
        .toThrow();
      expect(h.mutations.readAbandonedInputOperations(h.scope, otherThreadId, [pendingId]))
        .toEqual({ threadId: otherThreadId, abandonedOperationIds: [] });
      expect(() => h.mutations.readAbandonedInputOperations(h.scope, threadId, [unknownId, unknownId])).toThrow();
      expect(acquire).not.toHaveBeenCalled();
      expect(actorAcquire).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("admits a new Send during a pending retry and cancels only after commit, while replay preserves a later retry", async () => {
    let retries: AutomaticModelRetryService | undefined;
    const observedNewReceipts: string[] = [];
    let newMutationId: string | undefined;
    const h = await createInMemoryThreadRuntimeHarness({
      retentionMilliseconds: 60_000,
      isAutomaticModelRetryPending: (scope, threadId) => retries?.isPending(scope, threadId) ?? false,
      onDurableInputChanged(scope, threadId, item) {
        if (item.mutationId === newMutationId) {
          observedNewReceipts.push(new DirectInputRepository(h.database).lookup(scope, item.mutationId).status);
        }
        retries?.onInputChanged(scope, threadId, item);
      },
    });
    const cancelTimer = vi.fn();
    retries = new AutomaticModelRetryService({
      resolvePolicy: () => ({ enabled: () => true, claim: () => true, reset: () => undefined,
        isClaimed: () => true }),
      enqueue: async () => { throw new Error("The delayed retry must not dispatch in this test."); },
      scheduler: { schedule: () => ({}), cancel: cancelTimer },
    });
    const emitted = vi.spyOn(h.driver, "emit");
    let runtime: Awaited<ReturnType<typeof h.runtimes.acquire>> | undefined;
    try {
      const id = (await draft(h)).applicationThreadId;
      const original = request("Initial input before a model failure");
      await h.mutations.admitInput(h.scope, id, original);
      await settled(h, id);
      const record = emitted.mock.calls[0]![0];
      record.snapshot.runState = "failed";
      h.driver.emit(record, { type: "run_state_changed", state: "failed" });
      await vi.waitFor(() => expect(h.actors.observeInputRuntime(h.scope, id)?.runState).toBe("failed"));
      const failure = { provenance: "live" as const, outcome: "failed" as const,
        completionIdentity: "failed-model-response", backendTurnId: "failed-model-turn" };
      retries.onCompletion(h.scope, id, failure);
      runtime = await h.runtimes.acquire(h.scope, id);
      await runtime.publishAuthoritativeReplacement();
      expect(runtime.hub.snapshot?.runState).toBe("starting");
      expect(runtime.hub.snapshot?.capabilities.deliveryModes.find(mode => mode.id === "submit")?.available).toBe(true);
      expect(runtime.actor.timeline.runState).toBe("failed");

      await expect(h.mutations.admitInput({ ...h.scope, principalId: randomUUID() }, id, request("Wrong owner"))).rejects.toThrow();
      await expect(h.mutations.admitInput(h.scope, id, { ...original, text: "Reused request with changed text" })).rejects.toThrow("reused with different input");
      await h.mutations.admitInput(h.scope, id, original);
      expect(retries.isPending(h.scope, id)).toBe(true);
      expect(cancelTimer).not.toHaveBeenCalled();

      const next = request("A new human input replaces the delayed retry");
      newMutationId = next.mutationId;
      const receipt = await h.mutations.admitInput(h.scope, id, next);
      expect(receipt.admittedMode).toBe("submit");
      await vi.waitFor(() => expect(retries!.isPending(h.scope, id)).toBe(false));
      expect(observedNewReceipts.length).toBeGreaterThan(0);
      expect(observedNewReceipts.every(status => status === "found")).toBe(true);
      expect(cancelTimer).toHaveBeenCalledOnce();
      await settled(h, id);
      await vi.waitFor(() => expect(h.mutations.readInputReceipt(h.scope, next.mutationId)).toMatchObject({ status: "found", receipt: { status: "accepted" } }));

      retries.onCompletion(h.scope, id, { ...failure, completionIdentity: "another-later-failure" });
      await h.mutations.admitInput(h.scope, id, next);
      expect(retries.isPending(h.scope, id)).toBe(true);
      expect(cancelTimer).toHaveBeenCalledOnce();
      expect(h.database.prepare("SELECT COUNT(*) AS count FROM queued_inputs WHERE mutation_id = ?").get(next.mutationId)).toEqual({ count: 1 });
    } finally {
      runtime?.release();
      await retries.close();
      vi.restoreAllMocks();
      await h.close();
    }
  });

  it("dispatches a bound 256 KiB input through its immutable snapshot and retained receipt", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000, persistDeliveryInputSnapshots: true });
    try {
      const id = (await draft(h)).applicationThreadId;
      await h.mutations.admitInput(h.scope, id, request("Bind before the large recording"));
      await settled(h, id);
      const before = h.inventoryRepository.getDraft(h.scope, id);
      const input = request(largeDirectInputText);
      const admitted = await h.mutations.admitInput(h.scope, id, input);
      await vi.waitFor(() => expect(h.mutations.readInputReceipt(h.scope, input.mutationId)).toMatchObject({
        status: "found", receipt: { status: "accepted" },
      }));
      await settled(h, id);
      expect(admitted.queuedInputId).toBeDefined();
      expect(h.database.prepare("SELECT text FROM queued_inputs WHERE id = ?").get(admitted.queuedInputId!))
        .toEqual({ text: largeDirectInputText });
      expect(h.database.prepare("SELECT original_text AS text FROM delivery_input_snapshots WHERE application_operation_id = ?")
        .get(input.mutationId)).toEqual({ text: largeDirectInputText });
      expect(h.inventoryRepository.getDraft(h.scope, id)).toEqual(before);
      expect(new DirectInputRepository(h.database).lookup(h.scope, input.mutationId))
        .toMatchObject({ status: "found", receipt: { status: "accepted", queuedInputId: admitted.queuedInputId } });
      await expect(h.mutations.admitInput(h.scope, id, input)).resolves.toMatchObject({ status: "accepted" });
    } finally { await h.close(); }
  });

  it.each((["first", "bound"] as const).flatMap(mode => [
    { mode, backendCode: "claude_slash_commands_unavailable", category: "unavailable" as const, prefix: " \n/not-supported " },
    { mode, backendCode: "grok_slash_command_unsupported", category: "rejected" as const, prefix: " \n/rename " },
    { mode, backendCode: "grok_submission_text_invalid", category: "rejected" as const, prefix: "\u0000" },
  ]))("keeps a rejected 256 KiB $mode delivery server-owned for $backendCode", async ({ mode, backendCode, category, prefix }) => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000, persistDeliveryInputSnapshots: true });
    // Native driver tests establish these content restrictions. This shared
    // admission layer must retain ownership regardless of the rejection code.
    const submit = vi.fn(async () => { throw new BackendError({ category, retryable: false,
      crossedSubmissionBoundary: false, backendCode, safeMessage: "Provider rejected this input." }); });
    const attach = h.driver.attach.bind(h.driver);
    let handle: Awaited<ReturnType<typeof attach>> | undefined;
    vi.spyOn(h.driver, "attach").mockImplementation(async input => {
      handle = await attach(input);
      if (mode === "first") vi.spyOn(handle, "submit").mockImplementation(submit);
      return handle;
    });
    try {
      const id = (await draft(h)).applicationThreadId;
      if (mode === "bound") {
        await h.mutations.admitInput(h.scope, id, request("Bind before rejection"));
        await settled(h, id);
        vi.spyOn(handle!, "submit").mockImplementation(submit);
      }
      const before = h.inventoryRepository.getDraft(h.scope, id);
      const input = request(largeDirectInputWithPrefix(prefix));
      expect(directInputRequestSchema.parse(input).text).toBe(input.text);
      const admitted = await h.mutations.admitInput(h.scope, id, input);
      expect(admitted.mutationId).toBe(input.mutationId);
      const status = mode === "first" ? "recovery_required" : "failed";
      await vi.waitFor(() => expect(h.mutations.readInputReceipt(h.scope, input.mutationId)).toMatchObject({
        status: "found", receipt: { status, diagnostic: "Provider rejected this input." },
      }));
      const replayed = await h.mutations.admitInput(h.scope, id, input);
      expect(replayed).toMatchObject({ status, mutationId: input.mutationId, operationId: admitted.operationId });
      expect(new DirectInputRepository(h.database).lookup(h.scope, input.mutationId)).toEqual({ status: "found", receipt: replayed });
      expect(h.inventoryRepository.getDraft(h.scope, id)).toEqual(before);
      expect(submit).toHaveBeenCalledOnce();
      expect(h.database.prepare("SELECT COUNT(*) AS count FROM direct_input_receipts WHERE mutation_id = ?").get(input.mutationId))
        .toEqual({ count: 1 });
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("observes a composer first send without requiring an open thread view", async () => {
    const contexts: ReturnType<ThreadActivityService["notificationContext"]>[] = [];
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000,
      onCompletion: (scope, threadId, turnId) => contexts.push(h.mutations.activity.notificationContext(scope, threadId, turnId)),
    });
    try {
      const created = await draft(h, "First composer input");
      const id = created.applicationThreadId;
      const origin = { clientId: randomUUID() };
      await expect(h.mutations.mutate(h.scope, id, {
        kind: "deliver", mode: "submit", mutationId: randomUUID(), origin,
        expectedThreadRevision: h.inventoryRepository.getThread(h.scope, id).thread.revision,
        expectedDraftRevision: h.inventoryRepository.getDraft(h.scope, id).revision,
      })).resolves.toMatchObject({ status: "delivery_accepted" });
      await settled(h, id);
      const context = await h.mutations.inputContext(h.scope, id);
      expect(context).toMatchObject({
        authority: "current", automaticListenEligible: true, userInputRevision: 1,
      });
      await vi.waitFor(() => expect(contexts.length).toBeGreaterThan(0));
      expect(contexts[0]).toMatchObject({ origin, recognitionTarget: {
        threadId: id, activityToken: context.activityToken, sourceTurnId: context.sourceTurnId,
      } });
      if (contexts[0]!.settlement) await expect(contexts[0]!.settlement).resolves.toEqual(contexts[0]!.recognitionTarget);
      expect(h.runtimes.observeRuntimes(h.scope, [id]).has(id)).toBe(false);
    } finally { await h.close(); }
  });

  it("submits an unopened unbound thread, preserves the draft, and binds principal-wide replay and initiating origin", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000, persistDeliveryInputSnapshots: true });
    try {
      const first = await draft(h);
      const second = await draft(h);
      const id = first.applicationThreadId;
      const originalDraft = h.inventoryRepository.getDraft(h.scope, id);
      const input = request(largeDirectInputText);
      const receipt = await h.mutations.admitInput(h.scope, id, input);
      expect(receipt.diagnostic).toBeUndefined();
      expect(receipt).toMatchObject({ mutationId: input.mutationId, threadId: id, admittedMode: "submit", status: "accepted" });
      expect(h.inventoryRepository.getDraft(h.scope, id)).toEqual(originalDraft);
      await settled(h, id);
      const observed = h.actors.observeInputRuntime(h.scope, id)!;
      expect(h.mutations.activity.originForTurn(h.scope, id, observed.sourceTurnId!)).toEqual(input.origin);
      expect(await h.mutations.inputContext(h.scope, id)).toMatchObject({ authority: "current", automaticListenEligible: true });
      expect(await h.mutations.admitInput(h.scope, id, input)).toEqual(receipt);
      expect(h.mutations.readInputReceipt(h.scope, input.mutationId)).toEqual({ status: "found", receipt });
      expect(h.database.prepare("SELECT original_text AS text FROM delivery_input_snapshots WHERE application_operation_id = ?")
        .get(input.mutationId)).toEqual({ text: largeDirectInputText });
      for (const changed of [
        { ...input, text: input.text.replace("Recording", "recording") },
        { ...input, origin: { clientId: randomUUID() } },
        { ...input, runningPolicy: { mode: "steer" as const, target: { kind: "conversation" as const }, onUnavailable: "queue" as const } },
      ]) await expect(h.mutations.admitInput(h.scope, id, changed)).rejects.toMatchObject({ code: "conflict" });
      await expect(h.mutations.admitInput(h.scope, second.applicationThreadId, input)).rejects.toMatchObject({ code: "conflict" });
      const other = { ...h.scope, principalId: randomUUID() };
      expect(h.mutations.readInputReceipt(other, input.mutationId)).toEqual({ status: "notObserved" });
      await expect(h.mutations.inputContext(other, id)).rejects.toThrow();
      await expect(h.mutations.admitInput(other, id, request())).rejects.toThrow();
      expect(h.database.prepare("SELECT COUNT(*) AS count FROM conversation_creation_attempts WHERE mutation_id = ?").get(input.mutationId)).toEqual({ count: 1 });
    } finally { await h.close(); }
  });

  it("reports scoped execution startup as initializing until the cold thread is ready", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let acquisition: ReturnType<typeof h.runtimes.acquire> | undefined;
    try {
      const id = (await draft(h)).applicationThreadId;
      await h.mutations.admitInput(h.scope, id, request());
      await settled(h, id);
      await h.runtimes.runWithRuntimeRetired(h.scope, id, async () => {});
      const attach = h.driver.attach.bind(h.driver);
      const attaching = vi.spyOn(h.driver, "attach").mockImplementationOnce(async input => {
        await gate;
        return attach(input);
      });
      acquisition = h.runtimes.acquire(h.scope, id);
      await vi.waitFor(() => expect(attaching).toHaveBeenCalledOnce());
      expect(h.actors.isInputRuntimeInitializing(h.scope, id)).toBe(true);
      for (const scope of [{ ...h.scope, tenantId: randomUUID() }, { ...h.scope, principalId: randomUUID() }]) {
        expect(h.actors.isInputRuntimeInitializing(scope, id)).toBe(false);
        await expect(h.mutations.inputContext(scope, id)).rejects.toMatchObject({ code: "not_found" });
      }
      const presentation = h.mutations.input.presentation;
      const policy = await presentation.readCached(h.scope, id);
      const cached = vi.spyOn(presentation, "readCached");
      for (const denied of [{ ...policy, inputTargetAvailable: false }, { ...policy, interactionMode: "read_only" as const }]) {
        cached.mockResolvedValueOnce(denied);
        expect((await h.mutations.inputContext(h.scope, id)).manualListenStatus).toBe("unavailable");
      }
      const starting = await h.mutations.inputContext(h.scope, id);
      expect(starting).toMatchObject({ authority: "unavailable", automaticListenEligible: false, manualListenStatus: "initializing",
        steer: { availability: "unavailable" } });
      // A readiness read spanning startup must not confer stale permission.
      let release!: () => void;
      cached.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(policy); }));
      const crossing = h.mutations.inputContext(h.scope, id);
      await vi.waitFor(() => expect(release).toBeDefined());
      resume();
      await acquisition;
      release();
      expect((await crossing).manualListenStatus).toBe("initializing");
      expect(h.actors.isInputRuntimeInitializing(h.scope, id)).toBe(false);
      expect(await h.mutations.inputContext(h.scope, id)).toMatchObject({ manualListenStatus: "ready",
        userInputRevision: starting.userInputRevision, authority: "current" });
      expect(attaching).toHaveBeenCalledOnce();
    } finally {
      resume();
      (await acquisition)?.release();
      await h.close();
    }
  });

  it("keeps readiness reads non-attaching and applies cached settings and current durable policy", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const created = await draft(h);
      const id = created.applicationThreadId;
      const acquire = vi.spyOn(h.actors, "acquire");
      const catalog = vi.spyOn(h.driver, "catalog");
      expect(await h.mutations.inputContext(h.scope, id)).toMatchObject({ authority: "unbound", automaticListenEligible: false, manualListenStatus: "ready" });
      expect(acquire).not.toHaveBeenCalled();
      expect(catalog).not.toHaveBeenCalled();
      await h.mutations.admitInput(h.scope, id, request());
      await settled(h, id);
      const presentation = h.mutations.input.presentation;
      const current = await presentation.readCached(h.scope, id);
      const cached = vi.spyOn(presentation, "readCached");
      cached.mockResolvedValueOnce({ ...current, interactionMode: "read_only" });
      expect(await h.mutations.inputContext(h.scope, id)).toMatchObject({ authority: "current", automaticListenEligible: false, manualListenStatus: "unavailable" });
      cached.mockResolvedValueOnce({ ...current, settingDescriptors: [{
        id: "model", label: { text: "Model" }, requiredForFirstSubmission: true,
        available: true, options: [],
      }] });
      expect(await h.mutations.inputContext(h.scope, id)).toMatchObject({ authority: "current", automaticListenEligible: false, manualListenStatus: "unavailable" });
      expect(await h.mutations.inputContext(h.scope, id)).toMatchObject({ automaticListenEligible: true, manualListenStatus: "ready" });

      let release!: (value: typeof current) => void;
      cached.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      const pending = h.mutations.inputContext(h.scope, id);
      const before = h.inventoryRepository.getThread(h.scope, id);
      h.inventoryRepository.transitionInventory(h.scope, id, {
        mutationId: randomUUID(), expectedRevision: before.inventory.inventoryRevision,
        change: { action: "snooze", snoozedUntil: Date.now() + 60_000 }, now: Date.now(),
      });
      release(current);
      expect(await pending).toMatchObject({ automaticListenEligible: false, manualListenStatus: "unavailable" });
      acquire.mockClear(); catalog.mockClear();
      expect(await h.mutations.inputContext(h.scope, id)).toMatchObject({ automaticListenEligible: false, manualListenStatus: "unavailable" });
      expect(acquire).not.toHaveBeenCalled();
      expect(catalog).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("rolls first-send preparation back with a failed receipt write and never touches the composer", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const created = await draft(h);
      const id = created.applicationThreadId;
      const before = h.inventoryRepository.getDraft(h.scope, id);
      const input = request();
      h.database.exec("CREATE TRIGGER reject_test_input BEFORE INSERT ON direct_input_receipts BEGIN SELECT RAISE(ABORT, 'test_receipt_failure'); END");
      await expect(h.mutations.admitInput(h.scope, id, input)).rejects.toThrow("test_receipt_failure");
      expect(h.bindings.getTarget(h.scope, id).backingState).toBe("unbound");
      expect(h.inventoryRepository.getDraft(h.scope, id)).toEqual(before);
      expect(h.mutations.readInputReceipt(h.scope, input.mutationId)).toEqual({ status: "notObserved" });
      expect(h.database.prepare("SELECT COUNT(*) AS count FROM conversation_creation_attempts WHERE mutation_id = ?").get(input.mutationId)).toEqual({ count: 0 });
      expect(h.database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      h.database.exec("DROP TRIGGER reject_test_input");
      await expect(h.mutations.admitInput(h.scope, id, input)).resolves.toMatchObject({ status: "accepted" });
      await settled(h, id);
    } finally { await h.close(); }
  });

  it("rechecks inventory after asynchronous first-send initialization before creating a receipt", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const created = await draft(h);
      const id = created.applicationThreadId;
      const read = h.inventoryRepository.getThread.bind(h.inventoryRepository);
      vi.spyOn(h.inventoryRepository, "getThread").mockImplementationOnce((scope, threadId) => {
        const result = read(scope, threadId);
        queueMicrotask(() => h.inventoryRepository.transitionInventory(h.scope, id, {
          mutationId: randomUUID(), expectedRevision: result.inventory.inventoryRevision,
          change: { action: "snooze", snoozedUntil: Date.now() + 60_000 }, now: Date.now(),
        }));
        return result;
      });
      const input = request();
      await expect(h.mutations.admitInput(h.scope, id, input)).rejects.toMatchObject({ code: "invalid_transition" });
      expect(h.mutations.readInputReceipt(h.scope, input.mutationId)).toEqual({ status: "notObserved" });
      expect(h.bindings.getTarget(h.scope, id).backingState).toBe("unbound");
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("admits queued work and new Steers during automatic checks and surfaces a concurrent uncertain Stop", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    const { scope, queueRepository: queue, mutations } = h;
    const held: (() => void)[] = [];
    try {
      const id = (await draft(h)).applicationThreadId;
      const attached = vi.spyOn(h.driver, "attach");
      vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((_text, stage, deliver) => {
        if (stage === "settled") held.push(deliver); else deliver();
      });
      await mutations.admitInput(scope, id, request("Start"));
      await vi.waitFor(async () => expect((await mutations.inputContext(scope, id)).steer.availability).toBe("available"), { timeout: 15_000 });
      const { steer } = await mutations.inputContext(scope, id);
      if (steer.availability !== "available") throw new Error("missing_test_steer");
      const runningPolicy = { mode: "steer", target: steer.target, onUnavailable: "queue" } as const;
      const dispatch = vi.spyOn(h.queueDispatcher, "dispatchAdmitted").mockResolvedValue();
      const first = await mutations.admitInput(scope, id, { ...request("First"), runningPolicy });
      const expectedThreadRevision = queue.getThreadRevision(scope, id);
      const now = Date.now();
      const reservation = queue.reserveHeadForSteer(scope, id, first.queuedInputId!, {
        steerOperationId: first.mutationId, expectedThreadRevision, target: steer.target, now,
      });
      const operations = mutations.input.operations;
      operations.prepareQueuedInputSteer(scope, id, {
        mutationId: first.mutationId, queuedInputId: reservation.item.id, text: reservation.item.text,
        contextExcerpts: [], attachmentIds: [], taskContexts: [], expectedThreadRevision, now,
        priorQueueState: reservation.priorState, priorNextAttemptAt: reservation.priorNextAttemptAt,
        priorDiagnostic: reservation.priorDiagnostic,
      });
      operations.markSteerSubmissionStarted(scope, first.mutationId, steer.target);
      queue.markSteerUncertain(scope, id, first.queuedInputId!, {
        steerOperationId: first.mutationId, diagnostic: "Waiting for confirmation", now,
      });
      const snapshot = await h.threads.snapshot(scope, id);
      expect(snapshot.recovery).toBeUndefined();
      expect(mutations.readInputReceipt(scope, first.mutationId)).toMatchObject({ status: "found", receipt: { status: "submitting" } });
      expect(snapshot.capabilities.operations.find(op => op.id === "interrupt")?.available).toBe(true);
      expect(snapshot.queue).toMatchObject([{ state: "uncertain", deliveryMode: "steer" }]);
      expect(snapshot.capabilities.deliveryModes.find(mode => mode.id === "steer")?.available).toBe(true);
      expect(await mutations.inputContext(scope, id)).toMatchObject({ steer, manualListenStatus: "ready", automaticListenEligible: false });
      expect(operations.hasBlockingThreadOperation(scope, id, "steer")).toBe(true);
      await expect(mutations.admitInput(scope, id, request("Ordinary input"))).resolves.toMatchObject({ admittedMode: "queue" });
      dispatch.mockClear();
      const check = vi.spyOn(mutations.input.queueGateway, "reconcileSubmission")
        .mockResolvedValue({ status: "unresolved", diagnostic: { text: "Waiting for confirmation" } });
      await expect(mutations.admitInput(scope, id, { ...request("Second"), runningPolicy })).resolves.toMatchObject({ admittedMode: "steer" });
      await vi.waitFor(() => expect(check).toHaveBeenCalledWith(scope, id, expect.objectContaining({
        applicationOperationId: first.mutationId, steerTarget: steer.target,
      })), { timeout: 5_000 });
      expect(dispatch).toHaveBeenCalledWith(scope, id);
      const sourceThreadId = (await draft(h)).applicationThreadId;
      const send = () => mutations.sendDirect(scope, {
        initiator: { kind: "thread_agent", sourceThreadId, sourceWorkspaceId: h.workspaceRecord.id },
        targetThreadId: id, message: "Another result", mutationId: randomUUID(),
      });
      await expect(send()).resolves.toMatchObject({ status: "delivery_accepted", deliveryMode: "steer" });
      h.inventoryRepository.setDeliveryPreference(scope, id, { mode: "queue", expectedRevision: 0 });
      await expect(send()).resolves.toMatchObject({ status: "delivery_accepted", deliveryMode: "queue" });
      const realtime = { ...request("Realtime"), signal: new AbortController().signal, isCurrent: () => true };
      await mutations.checkRealtimeInputTarget(scope, id);
      await expect(mutations.submitRealtimeInput(scope, id, realtime)).resolves.toBe("busy");
      await expect(mutations.admitRealtimeInput(scope, id, realtime)).resolves.toBe("queue");
      expect(queue.findDispatchHead(scope, id)?.id).toBe(first.queuedInputId);

      const responseId = randomUUID();
      operations.prepareRecoverableInteractionResponse(scope, id, {
        operationId: responseId, interactionId: "permission", response: { kind: "confirmation", confirmed: true }, now: now + 1,
        backendResponse: { applicationOperationId: responseId, interactionId: "permission", kind: "confirmation", confirmed: true },
      });
      operations.markInteractionResponseStarted(scope, responseId);
      expect(operations.findUncertainThreadOperation(scope, id, "manual_recovery")?.mutationId).toBe(responseId);
      const operationId = randomUUID();
      const interrupt = vi.spyOn(await attached.mock.results[0]!.value, "interrupt").mockRejectedValueOnce(new Error("Stop reply lost"));
      await expect(h.threads.mutate(scope, id, { kind: "interrupt", operationId })).resolves.toMatchObject({ status: "recovery_required" });
      expect(interrupt).toHaveBeenCalledOnce();
      expect(operations.findUncertainThreadOperation(scope, id)?.mutationId).toBe(first.mutationId);
      expect((await h.threads.snapshot(scope, id)).recovery).toMatchObject({ kind: "operation_uncertain", operationCategory: "interrupt" });
      expect((await mutations.inputContext(scope, id)).manualListenStatus).toBe("unavailable");
      await expect(mutations.submitRealtimeInput(scope, id, { ...realtime, mutationId: randomUUID() })).resolves.toBe("resolution_required");
      await expect(mutations.admitInput(scope, id, { ...request("Third"), runningPolicy })).rejects.toMatchObject({ code: "operation_outcome_uncertain" });
      await expect(mutations.admitInput(scope, id, request("Ordinary input"))).rejects.toMatchObject({ code: "operation_outcome_uncertain" });
    } finally {
      vi.restoreAllMocks();
      for (const release of held) release();
      await h.close();
    }
  });

  it.each(["provisional", "partial"] as const)("resolves frozen queue and exact-turn steer policy while authorizing %s progress", async (phase) => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    const held: (() => void)[] = [];
    try {
      const created = await draft(h);
      const id = created.applicationThreadId;
      vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((_text, stage, deliver) => {
        if (stage === "settled") held.push(deliver); else deliver();
      });
      const initial = request(largeDirectInputText);
      await h.mutations.admitInput(h.scope, id, initial);
      await vi.waitFor(async () => expect((await h.mutations.inputContext(h.scope, id)).steer.availability).toBe("available"), { timeout: 15_000 });
      // Hold the foreground at a known point before changing inventory and
      // queue state. Otherwise the scripted output can race those mutations
      // and the test can restore its mocks before it has held anything.
      await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 15_000 });
      const active = await h.mutations.inputContext(h.scope, id);
      expect(active).toMatchObject({ automaticListenEligible: false, manualListenStatus: "ready" });
      if (active.steer.availability !== "available") throw new Error("missing_test_steer");
      const emit = vi.fn();
      const notifications = new NotificationLifecycleObserver(h.inventoryRepository, emit);
      const progress = { phase, applicationTurnId: active.sourceTurnId!, applicationItemId: "progress-item",
        backendCorrelations: [initial.mutationId], text: { text: "Working" } };
      notifications.progress(h.scope, id, progress);
      expect(emit).toHaveBeenCalledOnce();
      expect(emit.mock.calls[0]?.[1]).toMatchObject({ event: phase === "partial" ? "turn.partial" : "turn.progress", progress: { phase } });
      notifications.progress({ ...h.scope, principalId: randomUUID() }, id, progress);
      notifications.progress(h.scope, id, { ...progress, backendCorrelations: ["provider-only"] });
      expect(emit).toHaveBeenCalledOnce();
      const before = h.inventoryRepository.getDraft(h.scope, id);
      await expect(h.mutations.admitInput(h.scope, id, { ...request(), runningPolicy: { mode: "steer", target: { kind: "conversation" }, onUnavailable: "queue" } })).rejects.toMatchObject({ code: "invalid_transition" });
      vi.spyOn(h.queueDispatcher, "dispatchAdmitted").mockResolvedValue();
      const inventoryState = () => h.inventoryRepository.getInventory(h.scope, id);
      await h.inventory.transition(h.scope, id, { mutationId: randomUUID(),
        expectedRevision: inventoryState().inventoryRevision, change: { action: "settle" } });
      const exact = { ...request(largeDirectInputText), runningPolicy: { mode: "steer" as const, target: active.steer.target, onUnavailable: "queue" as const } };
      await expect(h.mutations.admitInput(h.scope, id, exact)).resolves.toMatchObject({ admittedMode: "steer" });
      expect(inventoryState().pendingAction).toBe("settle");
      const queue = request(largeDirectInputText);
      const queued = await h.mutations.admitInput(h.scope, id, queue);
      expect(queued).toMatchObject({ admittedMode: "queue", currentMode: "queue" });
      expect(inventoryState().pendingAction).toBeUndefined();
      expect(inventoryState().turnActionNotice).toBe("Settle canceled · new input");
      for (const admitted of [exact, queue]) {
        expect(h.database.prepare("SELECT text FROM queued_inputs WHERE mutation_id = ?").get(admitted.mutationId))
          .toEqual({ text: largeDirectInputText });
      }
      const stale = { ...request("Stale steer queues"), runningPolicy: { mode: "steer" as const, target: { kind: "turn" as const, turnId: randomUUID() }, onUnavailable: "queue" as const } };
      await expect(h.mutations.admitInput(h.scope, id, stale)).resolves.toMatchObject({ admittedMode: "queue" });
      expect(h.inventoryRepository.getDraft(h.scope, id)).toEqual(before);
      const firstTurn = active.sourceTurnId!;
      await h.inventory.transition(h.scope, id, { mutationId: randomUUID(),
        expectedRevision: inventoryState().inventoryRevision, change: { action: "park" } });
      // The foreground ends before dispatch of the next message.
      const idle = new InventoryRepository(h.database);
      expect(idle.finishTurnAction(h.scope, id, turn => turn === firstTurn ? "completed" : undefined, Date.now(), () => false))
        .toMatchObject({ inventoryState: "active", turnActionNotice: "Park canceled · input is still pending" });
      expect(h.mutations.activity.originForTurn(h.scope, id, firstTurn)).toEqual(initial.origin);
      expect((await h.mutations.inputContext(h.scope, id)).automaticListenEligible).toBe(false);
      const receipts = new DirectInputRepository(h.database);
      expect(receipts.lookup(h.scope, queue.mutationId)).toMatchObject({ status: "found", receipt: { queuedInputId: queued.queuedInputId, admittedMode: "queue" } });
      for (const row of h.database.prepare("SELECT id FROM queued_inputs WHERE application_thread_id = ? AND state = 'pending'").all(id) as { id: string }[]) {
        await h.mutations.mutate(h.scope, id, { kind: "cancel_queued_input", queuedInputId: row.id,
          mutationId: randomUUID(), expectedThreadRevision: h.inventoryRepository.getThread(h.scope, id).thread.revision });
      }
      vi.restoreAllMocks();
      for (const release of held.splice(0)) release();
      await settled(h, id);
      notifications.progress(h.scope, id, progress);
      expect(emit).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      for (const release of held) release();
      await h.close();
    }
  });

  it("keeps one terminal activity token through matching settlement, rejects ABA, and ignores metadata edits", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    let activity: ThreadActivityService | undefined;
    try {
      const created = await draft(h);
      const id = created.applicationThreadId;
      await h.mutations.admitInput(h.scope, id, request());
      await settled(h, id);
      let observation: ConversationInputRuntimeObservation | undefined = { ...h.actors.observeInputRuntime(h.scope, id)!, runState: "running", settled: false, sourceTurnStatus: "in_progress" };
      activity = new ThreadActivityService({ database: h.database, actors: { observeInputRuntime: () => observation,
        isInputRuntimeInitializing: () => false, isInputRuntimeDormant: () => observation === undefined, subscribeInputActivity: () => () => undefined }, presentation: h.mutations.input.presentation });
      const running = await activity.capture(h.scope, id);
      observation = { ...observation, sourceTurnStatus: "completed" };
      const terminal = await activity.capture(h.scope, id);
      expect(terminal.activityToken).not.toBe(running.activityToken);
      const context = activity.notificationContext(h.scope, id, observation.sourceTurnId);
      expect(context.settlement).toBeDefined();
      observation = { ...observation, runState: "idle", settled: true };
      expect(await activity.capture(h.scope, id)).toMatchObject({ activityToken: terminal.activityToken, automaticListenEligible: true });
      await expect(context.settlement).resolves.toMatchObject({ threadId: id, activityToken: terminal.activityToken });
      h.database.prepare("UPDATE application_threads SET title = ?, revision = revision + 1 WHERE id = ?").run("Metadata only", id);
      expect((await activity.capture(h.scope, id)).activityToken).toBe(terminal.activityToken);
      // An equivalent replacement snapshot under the same owner is not new activity.
      observation = { ...observation, generation: `${observation.ownerGeneration}:replacement-projection` };
      expect(await activity.capture(h.scope, id)).toMatchObject({ activityToken: terminal.activityToken, automaticListenEligible: true });
      const presentation = await h.mutations.input.presentation.readCached(h.scope, id);
      let release!: (value: typeof presentation) => void;
      const cached = vi.spyOn(h.mutations.input.presentation, "readCached")
        .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      const inFlight = activity.capture(h.scope, id);
      observation = { ...observation, ownerGeneration: "replacement-owner", generation: "replacement-owner:projection" };
      release(presentation);
      expect(await inFlight).toMatchObject({ authority: "current", automaticListenEligible: false, steer: { availability: "unavailable" } });
      expect(await activity.capture(h.scope, id)).toMatchObject({ automaticListenEligible: true });
      cached.mockRestore();
      observation = { ...observation, runState: "running", settled: false, sourceTurnStatus: "in_progress" };
      const again = await activity.capture(h.scope, id);
      expect(again.activityToken).not.toBe(running.activityToken);
      expect(again.activityToken).not.toBe(terminal.activityToken);
      observation = undefined;
      expect(await activity.capture(h.scope, id)).toMatchObject({ authority: "unavailable", automaticListenEligible: false });
      const reboot = new ThreadActivityService({ database: h.database, actors: { observeInputRuntime: () => observation,
        isInputRuntimeInitializing: () => false, isInputRuntimeDormant: () => observation === undefined, subscribeInputActivity: () => () => undefined }, presentation: h.mutations.input.presentation });
      expect((await reboot.capture(h.scope, id)).activityToken).not.toBe((await activity.capture(h.scope, id)).activityToken);
      reboot.close();
    } finally { activity?.close(); await h.close(); }
  });

  it("offers Steer past waiting work, retaining direct Queue fallback behind an unresolved failure", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    const held: (() => void)[] = [];
    try {
      const created = await draft(h);
      const id = created.applicationThreadId;
      vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((_text, stage, deliver) => {
        if (stage === "settled") held.push(deliver); else deliver();
      });
      await h.mutations.admitInput(h.scope, id, request(largeDirectInputText));
      await vi.waitFor(async () => expect((await h.mutations.inputContext(h.scope, id)).steer.availability).toBe("available"), { timeout: 15_000 });
      const active = await h.mutations.inputContext(h.scope, id);
      if (active.steer.availability !== "available") throw new Error("missing_test_steer");
      const target = active.steer.target;
      vi.spyOn(h.queueDispatcher, "dispatchAdmitted").mockResolvedValue();
      const steer = (text: string): DirectInputRequest => ({ ...request(text), runningPolicy: { mode: "steer", target, onUnavailable: "queue" } });
      const runtime = await h.runtimes.acquire(h.scope, id);
      const controls = runtime.hub.retainedControls!;
      const retained = vi.spyOn(runtime.hub, "retainedControls", "get");
      try {
        retained.mockReturnValue({ ...controls, capabilities: { ...controls.capabilities, interactionMode: "read_only" } });
        expect(await h.mutations.admitInput(h.scope, id, steer("Read only")).catch(projectApiError))
          .toMatchObject({ status: 400, body: { error: { code: "invalid_transition", retryable: false } } });
        retained.mockReturnValue(undefined);
        expect(await h.mutations.admitInput(h.scope, id, steer("Controls loading")).catch(projectApiError))
          .toMatchObject({ status: 503, body: { error: { code: "runtime_unavailable", retryable: true } } });
      } finally {
        retained.mockRestore();
        runtime.release();
      }
      const cancelPending = async () => {
        // Cancel the priority input first. Removing a follow-up can itself
        // schedule a waiting Steer and advance the thread revision.
        for (const row of h.database.prepare("SELECT id FROM queued_inputs WHERE application_thread_id = ? AND state = 'pending' ORDER BY sequence DESC").all(id) as { id: string }[]) {
          await h.mutations.mutate(h.scope, id, { kind: "cancel_queued_input", queuedInputId: row.id,
            mutationId: randomUUID(), expectedThreadRevision: h.inventoryRepository.getThread(h.scope, id).thread.revision });
        }
      };

      // A pending non-Steer row.
      await expect(h.mutations.admitInput(h.scope, id, request("Queued before the Steer"))).resolves.toMatchObject({ admittedMode: "queue" });
      expect((await h.mutations.inputContext(h.scope, id)).steer).toEqual({ availability: "available", target });
      await expect(h.mutations.admitInput(h.scope, id, steer("Steer behind pending input")))
        .resolves.toMatchObject({ admittedMode: "steer", currentMode: "steer", status: "queued" });
      await cancelPending();
      expect((await h.mutations.inputContext(h.scope, id)).steer).toEqual({ availability: "available", target });

      // An unacknowledged failure.
      const failing = await h.mutations.admitInput(h.scope, id, request("This input fails"));
      h.database.prepare("UPDATE queued_inputs SET state = 'failed', resolved_at = ?, diagnostic = ? WHERE id = ?")
        .run(Date.now(), "Test delivery failure.", failing.queuedInputId);
      expect((await h.mutations.inputContext(h.scope, id)).steer).toEqual({ availability: "unavailable" });
      await expect(h.mutations.admitInput(h.scope, id, steer("Steer behind a failure"))).resolves.toMatchObject({ admittedMode: "queue" });
      await cancelPending();
      h.database.prepare("UPDATE queued_inputs SET failure_acknowledged_at = resolved_at WHERE id = ?").run(failing.queuedInputId);
      expect((await h.mutations.inputContext(h.scope, id)).steer).toEqual({ availability: "available", target });
      await expect(h.mutations.admitInput(h.scope, id, steer("Exact steer"))).resolves.toMatchObject({ admittedMode: "steer" });
      await cancelPending();
      vi.restoreAllMocks();
      for (const release of held.splice(0)) release();
      await settled(h, id);
    } finally {
      vi.restoreAllMocks();
      for (const release of held) release();
      await h.close();
    }
  });

  it("fails Steer closed for unbound and submit-only backends while preserving their 256 KiB queue path", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    const held: (() => void)[] = [];
    try {
      const unbound = (await draft(h)).applicationThreadId;
      const turnSteer = (turnId: string): DirectInputRequest => ({ ...request(largeDirectInputText), runningPolicy: { mode: "steer", target: { kind: "turn", turnId }, onUnavailable: "queue" } });
      const attempt = turnSteer(randomUUID());
      await expect(h.mutations.admitInput(h.scope, unbound, attempt)).rejects.toMatchObject({ code: "invalid_transition" });
      expect(h.mutations.readInputReceipt(h.scope, attempt.mutationId)).toEqual({ status: "notObserved" });
      expect(h.bindings.getTarget(h.scope, unbound).backingState).toBe("unbound");

      const capabilities = h.driver.capabilities.bind(h.driver);
      vi.spyOn(h.driver, "capabilities").mockImplementation(revision => ({ ...capabilities(revision), deliveryModes: ["submit"], steerTarget: null }));
      vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((text, stage, deliver) => {
        if (text === "Start without Steer" && stage === "settled") held.push(deliver); else deliver();
      });
      const id = (await draft(h)).applicationThreadId;
      await h.mutations.admitInput(h.scope, id, request("Start without Steer"));
      await vi.waitFor(async () => expect((await h.mutations.inputContext(h.scope, id)).runState).toBe("running"), { timeout: 15_000 });
      const running = await h.mutations.inputContext(h.scope, id);
      expect(running.steer).toEqual({ availability: "unsupported" });
      const unsupported = turnSteer(running.sourceTurnId!);
      await expect(h.mutations.admitInput(h.scope, id, unsupported)).rejects.toMatchObject({ code: "invalid_transition" });
      expect(h.mutations.readInputReceipt(h.scope, unsupported.mutationId)).toEqual({ status: "notObserved" });
      const queued = request(largeDirectInputText);
      const admitted = await h.mutations.admitInput(h.scope, id, queued);
      expect(admitted).toMatchObject({ status: "queued" });
      expect(h.database.prepare("SELECT text FROM queued_inputs WHERE id = ?").get(admitted.queuedInputId!))
        .toEqual({ text: largeDirectInputText });
      // Release the first turn only after its settlement callback is captured;
      // keep submit-only capabilities active while the queued turn is delivered.
      await vi.waitFor(() => expect(held).toHaveLength(1));
      for (const release of held.splice(0)) release();
      await vi.waitFor(() => expect(h.mutations.readInputReceipt(h.scope, queued.mutationId)).toMatchObject({
        status: "found", receipt: { status: "accepted" },
      }));
      await settled(h, id);
    } finally {
      vi.restoreAllMocks();
      for (const release of held) release();
      await h.close();
    }
  });

  it("applies first-send readiness and revalidates it when the revision moves before commit", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const id = (await draft(h)).applicationThreadId;
      const presentation = h.mutations.input.presentation;
      const current = await presentation.read(h.scope, id);
      const unreadyPresentation: typeof current = { ...current, settingDescriptors: [{
        id: "model", label: { text: "Model" }, requiredForFirstSubmission: true, available: true, options: [],
      }] };
      const read = vi.spyOn(presentation, "read");
      read.mockResolvedValueOnce(unreadyPresentation);
      const unready = request();
      await expect(h.mutations.admitInput(h.scope, id, unready)).rejects.toMatchObject({ code: "invalid_transition" });
      read.mockResolvedValueOnce({ ...current, interactionMode: "read_only" });
      await expect(h.mutations.admitInput(h.scope, id, unready)).rejects.toMatchObject({ code: "invalid_transition" });
      expect(h.mutations.readInputReceipt(h.scope, unready.mutationId)).toEqual({ status: "notObserved" });
      const attempts = () => h.database.prepare("SELECT COUNT(*) AS count FROM conversation_creation_attempts WHERE application_thread_id = ?").get(id);
      expect(attempts()).toEqual({ count: 0 });

      // A settings change lands during the catalog await after readiness passed:
      // the moved revision re-runs readiness, which now rejects.
      const catalog = h.driver.catalog.bind(h.driver);
      const bump = (title: string) => h.database.prepare("UPDATE application_threads SET title = ?, revision = revision + 1 WHERE id = ?").run(title, id);
      read.mockResolvedValueOnce(current).mockResolvedValueOnce(unreadyPresentation);
      vi.spyOn(h.driver, "catalog").mockImplementationOnce(async input => { bump("Settings changed meanwhile"); return catalog(input); });
      const changed = request();
      await expect(h.mutations.admitInput(h.scope, id, changed)).rejects.toMatchObject({ code: "invalid_transition" });
      expect(read).toHaveBeenCalledTimes(4);
      expect(h.mutations.readInputReceipt(h.scope, changed.mutationId)).toEqual({ status: "notObserved" });
      expect(attempts()).toEqual({ count: 0 });
      vi.restoreAllMocks();

      // Persistent churn is bounded and retryable rather than a definitive rejection.
      vi.spyOn(h.driver, "catalog").mockImplementation(async input => { bump("Churning"); return catalog(input); });
      const churned = request();
      await expect(h.mutations.admitInput(h.scope, id, churned)).rejects.toMatchObject({
        code: "runtime_unavailable", retryable: true,
        message: "The thread kept changing while the input was validated. Retry the same input.",
      });
      expect(h.mutations.readInputReceipt(h.scope, churned.mutationId)).toEqual({ status: "notObserved" });
      vi.restoreAllMocks();

      // A rename during slow initialization re-validates and still sends.
      vi.spyOn(h.driver, "catalog").mockImplementationOnce(async input => { bump("Renamed meanwhile"); return catalog(input); });
      await expect(h.mutations.admitInput(h.scope, id, request())).resolves.toMatchObject({ admittedMode: "submit", status: "accepted" });
      expect(h.inventoryRepository.getThread(h.scope, id).thread.title).toBe("Renamed meanwhile");
      vi.restoreAllMocks();
      await settled(h, id);
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("answers transitional admission as retryable 503 and inadmissible states as definitive 400", async () => {
    const completed: string[] = [];
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000,
      onCompletion: (_scope, _threadId, turnId) => { completed.push(turnId); } });
    const outcome = (admission: Promise<unknown>) => admission.then(() => undefined, (error: unknown) => projectApiError(error));
    const transient = { status: 503, body: { error: { code: "runtime_unavailable", retryable: true } } };
    const definitive = { status: 400, body: { error: { code: "invalid_transition", retryable: false } } };
    try {
      const unbound = (await draft(h)).applicationThreadId;
      const steer = (turnId: string): DirectInputRequest => ({ ...request(), runningPolicy: { mode: "steer", target: { kind: "turn", turnId }, onUnavailable: "queue" } });
      expect(await outcome(h.mutations.admitInput(h.scope, unbound, steer(randomUUID())))).toMatchObject(definitive);
      const presentation = h.mutations.input.presentation;
      const current = await presentation.read(h.scope, unbound);
      vi.spyOn(presentation, "read").mockResolvedValueOnce({ ...current, interactionMode: "read_only" });
      expect(await outcome(h.mutations.admitInput(h.scope, unbound, request()))).toMatchObject(definitive);
      vi.restoreAllMocks();

      const snoozed = (await draft(h)).applicationThreadId;
      const inventory = h.inventoryRepository.getThread(h.scope, snoozed);
      h.inventoryRepository.transitionInventory(h.scope, snoozed, { mutationId: randomUUID(), expectedRevision: inventory.inventory.inventoryRevision,
        change: { action: "snooze", snoozedUntil: Date.now() + 60_000 }, now: Date.now() });
      expect(await outcome(h.mutations.admitInput(h.scope, snoozed, request()))).toMatchObject(definitive);

      const creating = (await draft(h)).applicationThreadId;
      h.database.prepare("UPDATE application_threads SET backing_state = 'creating' WHERE id = ?").run(creating);
      expect(await outcome(h.mutations.admitInput(h.scope, creating, request()))).toMatchObject(transient);
      h.database.prepare("UPDATE application_threads SET backing_state = 'creation_unknown' WHERE id = ?").run(creating);
      expect(await outcome(h.mutations.admitInput(h.scope, creating, request()))).toMatchObject(definitive);

      const id = (await draft(h)).applicationThreadId;
      await h.mutations.admitInput(h.scope, id, request("Bind the thread"));
      await settled(h, id);
      // Wrong steering shape for this backend.
      const conversation: DirectInputRequest = { ...request(), runningPolicy: { mode: "steer", target: { kind: "conversation" }, onUnavailable: "queue" } };
      expect(await outcome(h.mutations.admitInput(h.scope, id, conversation))).toMatchObject(definitive);
      // Runtime authority moves between the planning read and the commit.
      const observe = h.actors.observeInputRuntime.bind(h.actors);
      let reads = 0;
      vi.spyOn(h.actors, "observeInputRuntime").mockImplementation((scope, threadId, turnId) => {
        const observed = observe(scope, threadId, turnId);
        return observed && { ...observed, generation: `${observed.ownerGeneration}:moved-${reads++}` };
      });
      const moved = request();
      expect(await outcome(h.mutations.admitInput(h.scope, id, moved))).toMatchObject(transient);
      expect(h.mutations.readInputReceipt(h.scope, moved.mutationId)).toEqual({ status: "notObserved" });
      vi.restoreAllMocks();
      // A starting mutation is awaiting idle while the projected run state is still idle.
      vi.spyOn(ConversationActor.prototype, "authoritativelySettled", "get").mockReturnValue(false);
      expect(await outcome(h.mutations.admitInput(h.scope, id, request()))).toMatchObject(transient);
      vi.restoreAllMocks();
      // The same input retried once the runtime settles is admitted normally.
      const before = completed.length;
      await expect(h.mutations.admitInput(h.scope, id, moved)).resolves.toMatchObject({ admittedMode: "submit" });
      await vi.waitFor(() => expect(completed.length).toBeGreaterThan(before), { timeout: 15_000 });
      await settled(h, id);
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("resumes an interrupted first-send reservation on replay and presents abandoned reservations as failed", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const id = (await draft(h)).applicationThreadId;
      const input = request("Interrupted first send");
      // The reservation commits, then the process stops before any provider step.
      vi.spyOn(h.lifecycle, "recoverFirstSend").mockRejectedValueOnce(new Error("simulated_process_loss"));
      await expect(h.mutations.admitInput(h.scope, id, input)).resolves.toMatchObject({ admittedMode: "submit", status: "submitting" });
      expect(h.mutations.readInputReceipt(h.scope, input.mutationId)).toMatchObject({ status: "found", receipt: { status: "submitting" } });
      expect(h.bindings.getTarget(h.scope, id).backingState).not.toBe("bound");
      vi.restoreAllMocks();
      await expect(h.mutations.admitInput(h.scope, id, input)).resolves.toMatchObject({ admittedMode: "submit", status: "accepted" });
      expect(h.bindings.getTarget(h.scope, id).backingState).toBe("bound");
      expect(h.database.prepare("SELECT COUNT(*) AS count FROM conversation_creation_attempts WHERE mutation_id = ?").get(input.mutationId)).toEqual({ count: 1 });
      await settled(h, id);

      const abandonedThread = (await draft(h)).applicationThreadId;
      const abandoned = request("Abandoned first send");
      vi.spyOn(h.lifecycle, "recoverFirstSend").mockRejectedValueOnce(new Error("simulated_process_loss"));
      await h.mutations.admitInput(h.scope, abandonedThread, abandoned);
      vi.restoreAllMocks();
      h.database.prepare(`UPDATE conversation_creation_attempts SET force_reset_at = ?, force_reset_mutation_id = ?,
        diagnostic = 'The user force-reset this unresolved Sedes creation.' WHERE mutation_id = ?`).run(Date.now(), randomUUID(), abandoned.mutationId);
      const resume = vi.spyOn(h.lifecycle, "recoverFirstSend");
      const failed = { status: "failed", diagnostic: "The user force-reset this unresolved Sedes creation." };
      expect(h.mutations.readInputReceipt(h.scope, abandoned.mutationId)).toMatchObject({ status: "found", receipt: failed });
      await expect(h.mutations.admitInput(h.scope, abandonedThread, abandoned)).resolves.toMatchObject(failed);
      expect(resume).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("follows explicit queue retries, preserves their origin, and bounds diagnostics to the wire contract", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    const held: (() => void)[] = [];
    try {
      const id = (await draft(h)).applicationThreadId;
      vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((_text, stage, deliver) => {
        if (stage === "settled") held.push(deliver); else deliver();
      });
      await h.mutations.admitInput(h.scope, id, request("Running turn"));
      await vi.waitFor(async () => expect((await h.mutations.inputContext(h.scope, id)).runState).toBe("running"), { timeout: 15_000 });
      vi.spyOn(h.queueDispatcher, "dispatchAdmitted").mockResolvedValue();
      const input = request("Queued then retried");
      const queued = await h.mutations.admitInput(h.scope, id, input);
      // Stored diagnostics are bounded in code points; astral text exceeds 500 UTF-16 units.
      const diagnostic = "\u{1F600}".repeat(400);
      h.database.prepare("UPDATE queued_inputs SET state = 'failed', resolved_at = ?, diagnostic = ? WHERE id = ?")
        .run(Date.now(), diagnostic, queued.queuedInputId);
      const failed = h.mutations.readInputReceipt(h.scope, input.mutationId);
      if (failed.status !== "found") throw new Error("missing_test_receipt");
      expect(failed.receipt).toMatchObject({ status: "failed", diagnostic: "\u{1F600}".repeat(250) });
      const retryId = randomUUID();
      const retried = h.queueRepository.retryFailed(h.scope, id, queued.queuedInputId!, { mutationId: retryId, now: Date.now() });
      expect(h.mutations.readInputReceipt(h.scope, input.mutationId)).toEqual({ status: "found", receipt: {
        mutationId: input.mutationId, threadId: id, operationId: input.mutationId, admittedMode: "queue",
        queuedInputId: queued.queuedInputId, currentMode: "queue", status: "queued",
      } });
      expect(h.database.prepare("SELECT client_id AS clientId FROM input_client_origins WHERE operation_id = ?").get(retryId))
        .toEqual({ clientId: input.origin.clientId });
      await h.mutations.mutate(h.scope, id, { kind: "cancel_queued_input", queuedInputId: retried.item.id,
        mutationId: randomUUID(), expectedThreadRevision: h.inventoryRepository.getThread(h.scope, id).thread.revision });
      expect(h.mutations.readInputReceipt(h.scope, input.mutationId)).toMatchObject({ receipt: { status: "cancelled" } });
      vi.restoreAllMocks();
      for (const release of held.splice(0)) release();
      await settled(h, id);
    } finally {
      vi.restoreAllMocks();
      for (const release of held) release();
      await h.close();
    }
  });

  it("keeps the completion target across real replacement snapshots between terminal and idle and before the re-check", async () => {
    const contexts: ReturnType<ThreadActivityService["notificationContext"]>[] = [];
    const completed: string[] = [];
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000,
      onCompletion: (scope, threadId, turnId) => {
        completed.push(turnId);
        contexts.push(h.mutations.activity.notificationContext(scope, threadId, turnId));
      },
    });
    try {
      const id = (await draft(h)).applicationThreadId;
      const emit = h.driver.emit.bind(h.driver);
      let conversation: Parameters<typeof h.driver.emit>[0] | undefined;
      vi.spyOn(h.driver, "emit").mockImplementation((record, event) => {
        conversation = record;
        emit(record, event);
        // A backend that replaces its projection between its terminal bookend and idle.
        if (event.type === "turn_completed") emit(record, { type: "resnapshot_required", reason: "buffer_overflow" });
      });
      await h.mutations.admitInput(h.scope, id, request());
      await settled(h, id);
      await vi.waitFor(() => expect(contexts.length).toBeGreaterThan(0));
      const context = await h.mutations.inputContext(h.scope, id);
      expect(context).toMatchObject({ authority: "current", automaticListenEligible: true });
      for (const completion of contexts) {
        expect(completion.recognitionTarget).toMatchObject({ threadId: id, activityToken: context.activityToken, sourceTurnId: context.sourceTurnId });
        if (completion.settlement) await expect(completion.settlement).resolves.toEqual(completion.recognitionTarget);
      }

      // A replacement snapshot after the notification, held open while native
      // makes its single re-check inside the window.
      const before = h.actors.observeInputRuntime(h.scope, id)!;
      const [handle] = [...conversation!.handles];
      const establish = handle!.establishProjection.bind(handle);
      let release: (() => void) | undefined;
      vi.spyOn(handle!, "establishProjection").mockImplementationOnce(async input => {
        await new Promise<void>(resolve => { release = resolve; });
        return establish(input);
      });
      emit(conversation!, { type: "resnapshot_required", reason: "buffer_overflow" });
      await vi.waitFor(() => expect(release).toBeDefined());
      expect(h.actors.observeInputRuntime(h.scope, id)).toMatchObject({ authoritative: false, reestablishing: true });
      const recheck = h.mutations.inputContext(h.scope, id);
      await new Promise(resolve => setTimeout(resolve, 50));
      release!();
      expect(await recheck).toMatchObject({
        activityToken: context.activityToken, authority: "current", automaticListenEligible: true,
      });
      const after = h.actors.observeInputRuntime(h.scope, id)!;
      expect(after.generation).not.toBe(before.generation);
      expect(after.ownerGeneration).toBe(before.ownerGeneration);
      vi.restoreAllMocks();
      // Newer work still invalidates the old target.
      await h.mutations.admitInput(h.scope, id, request("Next turn"));
      const next = await h.mutations.inputContext(h.scope, id);
      expect(next.activityToken).not.toBe(context.activityToken);
      expect(next.userInputRevision).toBe(context.userInputRevision + 1);
      // The queued submit dispatches after admission returns; wait for its own completion.
      await vi.waitFor(() => expect(completed.some(turnId => turnId !== context.sourceTurnId)).toBe(true), { timeout: 15_000 });
      await settled(h, id);
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("answers as closed when activity authority is first requested after gateway close", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const id = (await draft(h)).applicationThreadId;
      await h.mutations.admitInput(h.scope, id, request());
      await settled(h, id);
      const subscribe = h.actors.subscribeInputActivity.bind(h.actors);
      const unsubscribe = vi.fn();
      vi.spyOn(h.actors, "subscribeInputActivity").mockImplementation(listener => {
        const off = subscribe(listener);
        unsubscribe.mockImplementation(off);
        return unsubscribe;
      });
      // A second gateway over the same dependencies, closed before its first activity read.
      const gateway = new ThreadMutationGateway(h.mutations.input);
      await gateway.close();
      const turnId = h.actors.observeInputRuntime(h.scope, id)?.sourceTurnId;
      expect(turnId).toBeDefined();
      expect(gateway.activity.notificationContext(h.scope, id, turnId)).not.toHaveProperty("recognitionTarget");
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(await gateway.inputContext(h.scope, id)).toMatchObject({ automaticListenEligible: false });
      expect(await h.mutations.inputContext(h.scope, id)).toMatchObject({ automaticListenEligible: true });
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it("enforces text bytes independently of JSON escaping and rejects extra authority fields", () => {
    const valid = request("é".repeat(MAXIMUM_THREAD_INPUT_BYTES / 2));
    expect(directInputRequestSchema.safeParse(valid).success).toBe(true);
    expect(directInputRequestSchema.safeParse({ ...valid, text: valid.text + "é" }).success).toBe(false);
    expect(directInputRequestSchema.safeParse({ ...valid, text: " \n\t" }).success).toBe(false);
    expect(directInputRequestSchema.safeParse({ ...valid, principalId: randomUUID() }).success).toBe(false);
  });
});
