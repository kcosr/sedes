import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { RealtimeVoiceThreadService } from "../../src/server/conversations/realtime-voice-thread.js";
import { DEFAULT_APPLICATION_PREFERENCES } from "../../src/server/db/repositories/principal-application-preference-repository.js";
import type { RealtimeVoiceProvider } from "../../src/server/domain/realtime-voice-provider.js";
import { RealtimeVoiceService } from "../../src/server/domain/realtime-voice-service.js";
import { relayEvents } from "../helpers/realtime-voice-relay.js";
import { conversationItemSchema, queuedInputSummarySchema } from "../../src/shared/protocol/conversation.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";

const initialText = "A human starts the running turn";
const spokenText = "Measure turn throughput";

async function withBusyDefault<T>(
  mode: "steer" | "queue",
  run: (fixture: Awaited<ReturnType<typeof busyDefault>>) => Promise<T>,
): Promise<T> {
  const fixture = await busyDefault(mode);
  try { return await run(fixture); }
  finally {
    fixture.call.abort();
    fixture.releaseRunningTurn();
    try {
      // Acceptance can precede completion. Drain the fixture's scripted turns
      // while the harness can still process the authoritative observers.
      await vi.waitFor(() => {
        const { h, threadId, observedCompletions } = fixture;
        const accepted = h.queueRepository.list(h.scope, threadId).filter(item => item.state === "accepted");
        for (const item of accepted) expect(observedCompletions.has(item.backendCorrelation!)).toBe(true);
        expect(h.actors.observeInputRuntime(h.scope, threadId)?.settled).toBe(true);
      });
    } finally { await fixture.h.close(); }
  }
}

async function busyDefault(mode: "steer" | "queue") {
  let voice: RealtimeVoiceThreadService | undefined;
  const observedCompletions = new Set<string>();
  const h = await createInMemoryThreadRuntimeHarness({
    retentionMilliseconds: 60_000,
    persistDeliveryInputSnapshots: true,
    onObservedCompletion: (scope, record) => {
      observedCompletions.add(record.operationId);
      voice?.observeCompletion(scope, record.applicationThreadId, record.operationId);
    },
  });
  voice = new RealtimeVoiceThreadService({ mutations: h.mutations, completions: h.completion, queue: h.queueDispatcher });
  const call = new AbortController();
  let release: (() => void) | undefined;
  let hold = true;
  const releaseRunningTurn = () => {
    hold = false;
    release?.();
    release = undefined;
  };
  vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((text, stage, deliver) => {
    if (text === initialText && stage === "settled" && hold) release = deliver;
    else deliver();
  });
  try {
    const { applicationThreadId: threadId } = await h.lifecycle.createServerDraft(h.scope, {
      workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id,
      title: "Voice default thread", initialText: "",
    });
    h.inventoryRepository.setDeliveryPreference(h.scope, threadId, { mode, expectedRevision: 0 });
    const initialRequestId = randomUUID();
    await h.mutations.admitInput(h.scope, threadId, {
      mutationId: initialRequestId, origin: { clientId: randomUUID() },
      text: initialText, runningPolicy: { mode: "queue" },
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    const runningTurnId = h.actors.observeInputRuntime(h.scope, threadId)!.activeTurnId;
    expect(runningTurnId).toBeTruthy();
    await voice.checkTarget(h.scope, threadId);
    const scriptSteeredReply = () => {
      // The conformance driver starts the steering turn without a scripted reply.
      const emit = h.driver.emit.bind(h.driver);
      vi.spyOn(h.driver, "emit").mockImplementation((record, event) => {
        emit(record, event);
        if (event.type === "turn_started") h.driver.scheduleScriptedResponse(record, event.turn, spokenText);
      });
    };
    if (mode === "steer") scriptSteeredReply();
    const onAdmitted = vi.fn();
    const submit = () => voice!.submit({
      scope: h.scope, threadId, clientId: randomUUID(), text: spokenText,
      signal: call.signal, isCurrent: () => true, onAdmitted,
    });
    const admit = (requestId: string) => voice!.admit({
      scope: h.scope, threadId, clientId: randomUUID(), requestId, text: spokenText,
      signal: call.signal, isCurrent: () => true,
    });
    const input = () => h.queueRepository.list(h.scope, threadId).find(item => item.text === spokenText);
    return { h, call, releaseRunningTurn, threadId, runningTurnId, initialRequestId, observedCompletions,
      onAdmitted, submit, admit, input, scriptSteeredReply, voice };
  } catch (error) {
    call.abort();
    releaseRunningTurn();
    await h.close();
    throw error;
  }
}

it.each(["steer", "queue"] as const)("acknowledges a busy thread's %s preference and reads its exact Realtime reply", async mode => {
  await withBusyDefault(mode, async ({ h, threadId, runningTurnId, submit, input, onAdmitted, releaseRunningTurn }) => {
    const result = submit();
    await vi.waitFor(() => expect(onAdmitted).toHaveBeenCalledExactlyOnceWith(mode));
    expect(input()).toMatchObject({
      resolvedDeliveryMode: mode,
      resolvedSteerTarget: mode === "steer" ? { kind: "turn", turnId: runningTurnId } : null,
      inputOrigin: null,
    });
    if (mode === "queue") {
      expect(input()?.state).toBe("pending");
      releaseRunningTurn();
    }
    await expect(result).resolves.toEqual({ status: "completed", text: "The measured response is complete." });
    expect(h.completion.find(h.scope, threadId, input()!.mutationId)).toMatchObject({ completionOutcome: "completed" });
  });
}, 15_000);

it.each(["submit", "steer", "queue"] as const)("retains the Realtime request ID and spoken text through %s delivery", async mode => {
  await withBusyDefault(mode === "steer" ? "steer" : "queue", async ({
    h, threadId, initialRequestId, admit, input, voice, releaseRunningTurn,
  }) => {
    const requestId = randomUUID();
    const origin = { kind: "realtime_voice", requestId };
    const emit = vi.spyOn(h.driver, "emit");
    if (mode === "submit") {
      releaseRunningTurn();
      await vi.waitFor(() => expect(h.actors.observeInputRuntime(h.scope, threadId)?.settled).toBe(true));
    }
    await expect(admit(requestId)).resolves.toEqual({ status: "admitted", mode });
    if (mode === "queue") {
      expect(voice.readDelivery(h.scope, threadId, requestId)).toBe("pending");
      const snapshot = await h.threads.snapshot(h.scope, threadId);
      expect(queuedInputSummarySchema.parse(snapshot.queue.find(item => item.id === input()!.id)))
        .toMatchObject({ origin: "user", inputOrigin: origin, preview: { text: spokenText } });
      await expect(h.threads.readQueuedInput(h.scope, threadId, input()!.id)).resolves.toMatchObject({
        origin: "user", inputOrigin: origin, content: [{ kind: "text", text: { text: spokenText } }],
      });
      releaseRunningTurn();
    }
    await vi.waitFor(() => expect(voice.readDelivery(h.scope, threadId, requestId)).toBe("delivered"));
    expect(voice.readDelivery(h.scope, threadId, initialRequestId)).toBe("unconfirmed");
    expect(voice.readDelivery({ ...h.scope, principalId: randomUUID() }, threadId, requestId)).toBe("unconfirmed");
    expect(input()).toMatchObject({ state: "accepted", mutationId: requestId, inputOrigin: origin, text: spokenText });
    const providerInput = emit.mock.calls.map(([, event]) => event).find(event =>
      event.type === "item_completed" && event.item.semanticKind === "user_message" &&
      event.item.deliveryOperationId === input()!.backendCorrelation);
    expect(providerInput).toMatchObject({ item: { content: [{ kind: "text", text: { text: [
      `Realtime voice request ${requestId}`,
      "When the spoken answer is ready, use Sedes voice.submit_result (sedes_voice_submit_result).",
      "",
      spokenText,
    ].join("\n") } }] } });
    const snapshot = await h.threads.snapshot(h.scope, threadId);
    const presented = Object.values(snapshot.itemsById).find(item =>
      item.kind === "user_message" && item.deliveryOperationId === input()!.backendCorrelation);
    expect(conversationItemSchema.parse(presented)).toMatchObject({
      origin, content: [{ kind: "text", text: { text: spokenText } }],
    });
  });
}, 15_000);

it("follows exact acceptance under a manual Steer without replacing the original voice request ID", async () => {
  await withBusyDefault("queue", async ({ h, threadId, admit, input, voice, scriptSteeredReply }) => {
    const requestId = randomUUID();
    await expect(admit(requestId)).resolves.toEqual({ status: "admitted", mode: "queue" });
    expect(voice.readDelivery(h.scope, threadId, requestId)).toBe("pending");
    const queued = input()!;
    const steerId = randomUUID();
    scriptSteeredReply();
    await expect(h.mutations.mutate(h.scope, threadId, {
      kind: "steer_queued_input", queuedInputId: queued.id, mutationId: steerId,
      expectedThreadRevision: h.inventoryRepository.getThread(h.scope, threadId).thread.revision,
    })).resolves.toMatchObject({ status: "queue_steer_accepted" });
    expect(input()).toMatchObject({ state: "accepted", backendCorrelation: steerId, inputOrigin: { kind: "realtime_voice", requestId } });
    expect(h.completion.find(h.scope, threadId, requestId)).toBeUndefined();
    expect(voice.readDelivery(h.scope, threadId, steerId)).toBe("unconfirmed");
    expect(voice.readDelivery(h.scope, threadId, requestId)).toBe("delivered");
  });
}, 15_000);

it("settles a voice request cancelled before delivery", async () => {
  await withBusyDefault("queue", async ({ h, threadId, admit, input, voice }) => {
    const requestId = randomUUID();
    await expect(admit(requestId)).resolves.toEqual({ status: "admitted", mode: "queue" });
    await expect(h.mutations.mutate(h.scope, threadId, {
      kind: "cancel_queued_input", queuedInputId: input()!.id, mutationId: randomUUID(),
      expectedThreadRevision: h.inventoryRepository.getThread(h.scope, threadId).thread.revision,
    })).resolves.toMatchObject({ status: "queue_cancelled" });
    expect(voice.readDelivery(h.scope, threadId, requestId)).toBe("cancelled");
  });
}, 15_000);

it("reads the consuming turn when a queued Live request is manually steered", async () => {
  await withBusyDefault("queue", async ({ h, threadId, submit, input, onAdmitted, scriptSteeredReply }) => {
    const result = submit();
    await vi.waitFor(() => expect(onAdmitted).toHaveBeenCalledExactlyOnceWith("queue"));
    const queued = input()!;
    const steerId = randomUUID();
    scriptSteeredReply();
    await expect(h.mutations.mutate(h.scope, threadId, {
      kind: "steer_queued_input", queuedInputId: queued.id, mutationId: steerId,
      expectedThreadRevision: h.inventoryRepository.getThread(h.scope, threadId).thread.revision,
    })).resolves.toMatchObject({ status: "queue_steer_accepted" });
    await expect(result).resolves.toEqual({ status: "completed", text: "The measured response is complete." });
    expect(input()).toMatchObject({ state: "accepted", backendCorrelation: steerId });
    expect(h.completion.find(h.scope, threadId, queued.mutationId)).toBeUndefined();
    expect(h.completion.find(h.scope, threadId, steerId)).toMatchObject({ completionOutcome: "completed" });
  });
}, 15_000);

it("releases the Live request when queued input is cancelled in the thread", async () => {
  await withBusyDefault("queue", async ({ h, threadId, submit, input, onAdmitted }) => {
    const result = submit();
    await vi.waitFor(() => expect(onAdmitted).toHaveBeenCalledExactlyOnceWith("queue"));
    await expect(h.mutations.mutate(h.scope, threadId, {
      kind: "cancel_queued_input", queuedInputId: input()!.id, mutationId: randomUUID(),
      expectedThreadRevision: h.inventoryRepository.getThread(h.scope, threadId).thread.revision,
    })).resolves.toMatchObject({ status: "queue_cancelled" });
    await expect(result).resolves.toEqual({ status: "cancelled" });
  });
}, 15_000);

it("leaves an admitted queue entry in the thread when the call ends", async () => {
  await withBusyDefault("queue", async ({ h, call, threadId, submit, input, onAdmitted, releaseRunningTurn }) => {
    const result = submit();
    await vi.waitFor(() => expect(onAdmitted).toHaveBeenCalledExactlyOnceWith("queue"));
    call.abort();
    await expect(result).resolves.toEqual({ status: "interrupted" });
    expect(input()?.state).toBe("pending");
    releaseRunningTurn();
    await vi.waitFor(() => expect(h.completion.find(h.scope, threadId, input()!.mutationId))
      .toMatchObject({ completionOutcome: "completed" }));
  });
}, 15_000);

it("checks the call lease again before committing a deferred input", async () => {
  await withBusyDefault("queue", async ({ h, call, threadId, input }) => {
    const isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    await expect(h.mutations.admitRealtimeInput(h.scope, threadId, {
      mutationId: randomUUID(), origin: { clientId: randomUUID() }, text: spokenText,
      signal: call.signal, isCurrent,
    })).resolves.toBe("not_sent");
    expect(isCurrent).toHaveBeenCalledTimes(2);
    expect(input()).toBeUndefined();
  });
}, 15_000);

it.each(["automatic", "agent_tool"] as const)("queues the intelligent message once, then speaks the %s answer", async replyMode => {
  await withBusyDefault("queue", async ({ voice, h, threadId, input, releaseRunningTurn }) => {
    const send = vi.fn();
    const start = vi.fn<RealtimeVoiceProvider["start"]>(async () => ({
      answerSdp: "answer", send, appendNotice: async () => "accepted", setCameraSharing: async () => "unavailable",
      close: async () => true,
    }));
    const service = new RealtimeVoiceService({
      provider: { start }, thread: voice, agentReplies: { thread: voice, unavailableReason: () => null },
      readPreferences: () => ({ ...DEFAULT_APPLICATION_PREFERENCES, realtimeDelegationSpeech: "intelligent", realtimeReplyMode: replyMode }),
    });
    try {
      const clientId = randomUUID(), callId = randomUUID();
      await service.start(h.scope, { clientId, callId, deviceName: "Phone", platform: "android",
        target: { kind: "thread", threadId }, offerSdp: "offer" });
      service.heartbeat(h.scope, clientId, callId, true);
      const { onEvent } = start.mock.calls[0]![0];
      const relay = relayEvents("measure", 700, spokenText);
      onEvent({ type: "session.input_transcript.delta", event_id: "user", delta: "Measure that for me", start_ms: 50, end_ms: 610 });
      relay.all.forEach(onEvent);
      await vi.waitFor(() => expect(input()).toMatchObject({ resolvedDeliveryMode: "queue", state: "pending" }), { timeout: 4_000 });
      relay.all.forEach(onEvent);
      expect(h.queueRepository.list(h.scope, threadId).filter(item => item.text === spokenText)).toHaveLength(1);
      expect(service.listPendingVoiceRequests(h.scope, threadId).requests).toEqual([]);
      releaseRunningTurn();
      if (replyMode === "agent_tool") {
        const requestId = input()!.mutationId;
        await vi.waitFor(() => expect(service.listPendingVoiceRequests(h.scope, threadId).requests)
          .toEqual([{ requestId, text: spokenText }]), { timeout: 4_000 });
        await service.submitVoiceResult(h.scope, threadId, [requestId], "The measured response is complete.");
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
        type: "session.commentary.append", delegation_id: null, content: "The measured response is complete.",
      })), { timeout: 4_000 });
    } finally { await service.close(); }
  });
}, 15_000);

it.each(["automatic", "agent_tool"] as const)("rechecks relay eligibility while %s admission waits", async mode => {
  await withBusyDefault("queue", async ({ voice, h, call, threadId, input }) => {
    let eligible = true;
    const original = h.mutations.admitRealtimeInput.bind(h.mutations);
    const admission = vi.spyOn(h.mutations, "admitRealtimeInput").mockImplementationOnce((scope, thread, request) => {
      eligible = false;
      return original(scope, thread, request);
    });
    const target = { scope: h.scope, threadId, clientId: randomUUID(), text: spokenText, signal: call.signal,
      isCurrent: () => true, eligible: () => eligible };
    const result = mode === "automatic"
      ? await voice.submit({ ...target, onAdmitted: vi.fn() })
      : await voice.admit({ ...target, requestId: randomUUID() });
    expect(admission).toHaveBeenCalledOnce();
    expect(result.status).toBe("not_sent");
    expect(input()).toBeUndefined();
  });
}, 15_000);
