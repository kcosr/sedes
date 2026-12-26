import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { BackendError } from "../../src/server/backends/contracts.js";
import { threadQueueMutationResultSchema } from "../../src/shared/protocol/api.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";

it.each(["refused", "withdrawn"] as const)("retries a %s agent result once through the authorized thread operation, including after a lost response", async disposition => {
  const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000, persistDeliveryInputSnapshots: true });
  const { scope, threads, queueRepository } = h;
  try {
    const create = async (title: string) => (await h.lifecycle.createServerDraft(scope, {
      workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title, initialText: "",
    })).applicationThreadId;
    const caller = await create("Caller");
    const reviewer = await create("Reviewer");
    const attached = vi.spyOn(h.driver, "attach");
    await h.mutations.admitInput(scope, caller, {
      mutationId: randomUUID(), text: "Start review", origin: { clientId: randomUUID() }, runningPolicy: { mode: "queue" },
    });
    const settled = () => vi.waitFor(() => expect(h.actors.observeInputRuntime(scope, caller)?.settled).toBe(true),
      { timeout: 10_000 });
    await settled();
    const handle = await attached.mock.results[0]!.value;
    const withdrawn = disposition === "withdrawn";
    const submit = vi.spyOn(handle, "submit").mockRejectedValueOnce(new BackendError({
      category: "rejected", retryable: false, crossedSubmissionBoundary: false,
      ...(withdrawn ? { withdrawn: true as const } : { delivery: "not_sent" as const }),
      safeMessage: "Could not submit the report.",
    }));
    const delegation = await h.mutations.sendDirect(scope, {
      initiator: { kind: "thread_agent", sourceThreadId: caller, sourceWorkspaceId: h.workspaceRecord.id },
      targetThreadId: reviewer, message: "Review this", mutationId: randomUUID(), callback: true,
    });
    if (delegation.status !== "delivery_accepted" || !delegation.callbackId) throw new Error("Missing callback");
    const queuedInputId = delegation.callbackId;
    await vi.waitFor(() => expect(queueRepository.get(scope, caller, queuedInputId))
      .toMatchObject({ state: "failed", failureReason: "not_sent" }), { timeout: 10_000 });

    const failed = await threads.snapshot(scope, caller);
    expect(failed.queue).toMatchObject([{ id: queuedInputId, origin: "agent_result", failureReason: "not_sent" }]);
    expect(failed.queue[0]?.nonBlockingFailure).toBe(withdrawn ? undefined : true);
    expect(failed.thread.queuedInputCount).toBe(1);
    expect(failed.attention.queueFailure?.queuedInputId).toBe(queuedInputId);
    expect(failed.forkSource.selectedCompletedTurn.available).toBe(!withdrawn);
    expect(await h.mutations.inputContext(scope, caller)).toMatchObject({
      automaticListenEligible: !withdrawn, manualListenStatus: "ready",
    });
    const expectedThreadRevision = failed.thread.threadRevision;
    const mutationId = randomUUID();
    const request = { kind: "retry_agent_result", queuedInputId, expectedThreadRevision, mutationId } as const;
    await expect(threads.mutate({ ...scope, principalId: randomUUID() }, caller, request)).rejects.toThrow();
    await expect(threads.mutate({ ...scope, tenantId: randomUUID() }, caller, request)).rejects.toThrow();
    await expect(threads.mutate(scope, reviewer, request)).rejects.toThrow();
    await expect(threads.mutate(scope, caller, { ...request, expectedThreadRevision: expectedThreadRevision - 1 }))
      .rejects.toMatchObject({ code: "conflict" });
    expect(submit).toHaveBeenCalledOnce();

    const receipt = { status: "agent_result_retried", queuedInputId, mutationId };
    expect(threadQueueMutationResultSchema.parse(await threads.mutate(scope, caller, request))).toMatchObject(receipt);
    await vi.waitFor(() => expect(queueRepository.findByMutationId(scope, caller, mutationId))
      .toMatchObject({ state: "accepted", retryOfId: queuedInputId, resolvedDeliveryMode: "queue" }), { timeout: 10_000 });
    await settled();
    const operations = h.mutations.input.operations;
    const operationId = randomUUID();
    operations.prepareInterrupt(scope, caller, { operationId, now: Date.now() });
    operations.markInterruptStarted(scope, operationId);
    expect(threadQueueMutationResultSchema.parse(await threads.mutate(scope, caller, request))).toMatchObject({
      ...receipt, queue: [],
    });
    await expect(threads.mutate(scope, caller, { ...request, expectedThreadRevision: expectedThreadRevision + 1 }))
      .rejects.toMatchObject({ code: "conflict" });
    operations.rejectInterruptProvenNotApplied(scope, operationId);
    await expect(threads.mutate(scope, caller, { ...request, mutationId: randomUUID() }))
      .rejects.toMatchObject({ code: "invalid_transition" });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      applicationOperationId: mutationId, text: queueRepository.get(scope, caller, queuedInputId).text,
    }));
    const snapshot = await threads.snapshot(scope, caller);
    const presented = Object.values(snapshot.itemsById).filter(item =>
      item.kind === "user_message" && item.deliveryOperationId === mutationId);
    expect(presented).toMatchObject([{
      origin: { kind: "agent_result", callbackId: queuedInputId, sourceThreadId: reviewer, sourceThreadLabel: { text: "Reviewer" } },
    }]);
  } finally {
    vi.restoreAllMocks();
    await h.close();
  }
}, 30_000);
