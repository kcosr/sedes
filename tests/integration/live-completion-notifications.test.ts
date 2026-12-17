import { captureTurnEarlyReply } from "../../src/server/domain/capture-turn-early-reply.js";
import { earlyReplyFrameSchema } from "../../src/shared/protocol/early-reply.js";
import { UserInputRevisionRepository } from "../../src/server/db/repositories/user-input-revision-repository.js";
import type { ResponseVoiceFreshness } from "../../src/server/conversations/response-voice-freshness.js";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DatabaseApplicationThreadSummaryReader } from "../../src/server/application/database-application-summary-reader.js";
import type { ConversationActorEvent } from "../../src/server/conversations/conversation-actor.js";
import { notificationTurnPolicy } from "../../src/server/db/repositories/notification-turn-policy.js";
import { ThreadCompletionCallbackDispatcher } from "../../src/server/conversations/thread-completion-callback-dispatcher.js";
import { ThreadCompletionCallbackRepository } from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import { NotificationRepository } from "../../src/server/db/repositories/notification-repository.js";
import {
  SubmissionCompletionRepository,
  type SubmissionCompletionObservationRecord,
} from "../../src/server/db/repositories/submission-completion-repository.js";
import { NotificationLifecycleObserver } from "../../src/server/domain/notification-lifecycle-observer.js";
import { NotificationService, type VoiceNotificationPublication } from "../../src/server/domain/notification-service.js";
import { TurnReplySpeechService } from "../../src/server/domain/turn-reply-speech-service.js";
import type { executeNotificationScript } from "../../src/server/runtime/notification-script-executor.js";
import { voiceNotificationSchema } from "../../src/shared/protocol/notification.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";
import { scriptDelivery } from "../support/notification-settings.js";

const voiceFrames = (frames: readonly string[]) => frames
  .filter((frame) => frame.startsWith("event: notification\n"))
  .map((frame) => voiceNotificationSchema.parse(JSON.parse(frame.split("\n")[1]!.slice("data: ".length))));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(observeNotifications = true) {
  const observations: Array<{
    observation: SubmissionCompletionObservationRecord;
    provenance: "live" | "recovered";
    responseVoice?: ResponseVoiceFreshness;
  }> = [];
  let observer: NotificationLifecycleObserver<Promise<VoiceNotificationPublication | undefined>>;
  let notifications: NotificationService;
  const harness = await createInMemoryThreadRuntimeHarness({
    retentionMilliseconds: 60_000,
    persistDeliveryInputSnapshots: true,
    onParked: (scope, id) => notifications.progressParked(scope, id),
    captureEarlyReply: (scope, threadId, source) => captureTurnEarlyReply(notifications, harness.inventoryRepository,
      completions, new UserInputRevisionRepository(harness.database), harness.mutations.activity, scope, threadId, source),
    onLiveProgress: (scope, threadId, input) => {
      const publication = observer.progress(scope, threadId, input);
      if (input.phase === "provisional") notifications.finishEarlyProgress(scope, threadId, input.applicationTurnId, input.applicationItemId, publication);
    },
    onLiveProgressSkipped: (scope, threadId, turnId, itemId) => notifications.finishEarlyProgress(scope, threadId, turnId, itemId),
    captureResponseVoiceContext: (scope, threadId, correlations) => ({
      ...new UserInputRevisionRepository(harness.database).capture(scope, threadId, correlations),
      subscriberWatermark: notifications.captureSubscriberWatermark(),
    }),
    onObservedCompletion(scope, observation, provenance, subscriberWatermark, responseVoice, correlations) {
      observations.push({ observation, provenance, responseVoice });
      if (observeNotifications) {
        const publication = observer.completion(scope, observation, provenance, subscriberWatermark, responseVoice, correlations);
        const turnId = observation.applicationTurnId;
        if (publication && turnId) void publication.then(receipt =>
          notifications.finishEarlyReply(scope, observation.applicationThreadId, turnId, receipt));
      }
    },
  });
  const executor = vi.fn<typeof executeNotificationScript>().mockResolvedValue({
    success: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", error: null,
  });
  notifications = new NotificationService({
    repository: new NotificationRepository(harness.database), executor,
    routedPolicy: (scope, threadId, turnId, correlations) => notificationTurnPolicy(
      harness.database, scope, threadId, turnId, harness.actors.observeInputRuntime(scope, threadId, turnId), correlations),
  });
  const publications: Promise<VoiceNotificationPublication | undefined>[] = [];
  observer = new NotificationLifecycleObserver(harness.inventoryRepository, (scope, payload, key, provenance, result, _recognitionThreadId, subscriberWatermark, responseVoice, correlations) => {
    const publication = notifications.emit(scope, payload, key, provenance, result, () =>
      harness.mutations.activity.notificationContext(scope, payload.thread!.id, payload.turn!.id), subscriberWatermark, responseVoice, correlations);
    publications.push(publication);
    return publication;
  });
  notifications.update(harness.scope, {
    recipientThreadId: null, allowRecipientVoice: false, defaultReplyView: "full" as const,
    enabled: true, scriptPath: "/test/notification-script", arguments: [], timeoutSeconds: 1,
    assistantResultPhases: ["unclassified"], delivery: scriptDelivery(["turn.completed"]), expectedRevision: 0,
  });
  const completions = new SubmissionCompletionRepository(harness.database);
  return {
    harness, notifications, executor, observations, publications, completions,
    enableObservation() { observeNotifications = true; },
    async start() {
      const created = await harness.lifecycle.createServerDraft(harness.scope, {
        workspaceId: harness.workspaceRecord.id, connectionProfileId: harness.connection.id,
        title: "Completion notifications", initialText: "Complete one observed turn",
      });
      const threadId = created.applicationThreadId;
      await expect(harness.mutations.mutate(harness.scope, threadId, {
        kind: "deliver", mode: "submit", mutationId: randomUUID(), origin: { clientId: randomUUID() },
        expectedThreadRevision: harness.inventoryRepository.getThread(harness.scope, threadId).thread.revision,
        expectedDraftRevision: created.draft.revision,
      })).resolves.toMatchObject({ status: "delivery_accepted" });
      return threadId;
    },
    async send() {
      const threadId = await this.start();
      await vi.waitFor(() => {
        expect(observations.length).toBeGreaterThan(0);
        expect(harness.actors.observeInputRuntime(harness.scope, threadId)?.settled).toBe(true);
      }, { timeout: 15_000 });
      await Promise.all(harness.completionFollowUps.splice(0));
      await Promise.all(publications);
      return threadId;
    },
    async close() {
      await notifications.close();
      await harness.close();
    },
  };
}

describe("live completion notification provenance", { timeout: 30_000 }, () => {
  it.each(["unchanged", "edited", "reset"] as const)(
    "preserves %s delegated playback on the first and subsequent one-way sends", async choice => {
      const current = await fixture();
      const { harness: h, notifications, completions } = current;
      const { scope } = h;
      try {
        const initiator = {
          kind: "thread_agent" as const, sourceThreadId: await current.send(), sourceWorkspaceId: h.workspaceRecord.id,
        };
        const { applicationThreadId: threadId } = await h.lifecycle.createServerDraft(scope, {
          workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title: "Reviewer",
          toolCreationOrigin: { initiator, mutationId: randomUUID() },
        });
        if (choice === "edited") {
          notifications.mutateThreadPlayback(scope, 1, { threadId, override: { readAloud: "messages", announceEvents: true } });
        } else if (choice === "reset") {
          notifications.mutateThreadPlayback(scope, 1, null);
        }
        const before = notifications.readThreadPlaybackOverrides(scope);
        const frames: string[] = [];
        notifications.subscribe(scope, frame => frames.push(frame));
        for (const message of ["Review this.", "Check again."]) {
          const sent = await h.mutations.sendDirect(scope, {
            initiator, targetThreadId: threadId, mutationId: randomUUID(), message, callback: false,
          });
          expect(sent).toMatchObject({ status: "delivery_accepted", deliveryMode: "submit" });
          await vi.waitFor(() => {
            const turnId = completions.get(scope, threadId, sent.operationId).applicationTurnId;
            const frame = voiceFrames(frames).find(item => item.payload.turn?.id === turnId);
            expect(frame).toBeDefined();
            expect(frame?.playbackOverride).toEqual(before.overrides[threadId]);
            expect(h.actors.observeInputRuntime(scope, threadId)?.settled).toBe(true);
          }, { timeout: 10_000 });
          expect(notifications.readThreadPlaybackOverrides(scope)).toEqual(before);
        }
      } finally { await current.close(); }
    },
  );

  it("keeps a callback turn quiet through materialization, but speaks the caller and a subsequent handoff", async () => {
    const current = await fixture();
    const { harness: h, notifications, executor, completions } = current;
    const { scope, database } = h;
    const callbacks = new ThreadCompletionCallbackRepository(database);
    const dispatcher = new ThreadCompletionCallbackDispatcher({
      callbacks, inventory: h.inventoryRepository, repository: h.queueRepository,
      gateway: h.mutations.input.queueGateway, queue: h.queueDispatcher,
    });
    try {
      const caller = await current.send();
      const target = (await h.lifecycle.createServerDraft(scope, {
        workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title: "Reviewer", initialText: "",
      })).applicationThreadId;
      const frames: string[] = [];
      notifications.subscribe(scope, frame => frames.push(frame));
      notifications.mutateThreadPlayback(scope, 0, {
        threadId: target, override: { readAloud: "messages", announceEvents: true },
      });
      const send = (callback: boolean) => h.mutations.sendDirect(scope, {
        initiator: { kind: "thread_agent", sourceThreadId: caller, sourceWorkspaceId: h.workspaceRecord.id },
        targetThreadId: target, mutationId: randomUUID(), message: "Review this.", callback,
      });
      const delegated = await send(true);
      if (delegated.status !== "delivery_accepted" || !delegated.callbackId) throw new Error("Missing callback");
      await vi.waitFor(() => expect(callbacks.listReadyForMaterialization(scope)).toHaveLength(1));
      await Promise.all(current.publications);
      const turn = completions.get(scope, target, delegated.operationId).applicationTurnId!;
      expect(notificationTurnPolicy(database, scope, target, turn)).toMatchObject({ callbackBound: true, routed: false });
      expect(executor.mock.calls.some(([call]) => call.payload.turn?.id === turn)).toBe(true);
      expect(voiceFrames(frames)).toEqual([]);
      await dispatcher.deliverReady(scope);
      await vi.waitFor(() => expect(voiceFrames(frames)).toMatchObject([{ payload: { thread: { id: caller } } }]));
      expect(callbacks.get(scope, delegated.callbackId).state).toBe("materialized");
      expect(notificationTurnPolicy(database, scope, target, turn).callbackBound).toBe(true);
      const handoff = await send(false);
      await vi.waitFor(() => {
        expect(voiceFrames(frames).map(frame => frame.payload.thread?.id)).toEqual([caller, target]);
        expect(voiceFrames(frames)[1]!.payload.turn?.id).toBe(completions.get(scope, target, handoff.operationId).applicationTurnId);
      });
    } finally {
      await dispatcher.close();
      await current.close();
    }
  });

  it("requires same-scope turn evidence before suppressing a callback, including before finalization", async () => {
    const current = await fixture();
    const { harness: h, completions } = current;
    const { scope, database } = h;
    const draft = async (title: string) => (await h.lifecycle.createServerDraft(scope, {
      workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title, initialText: "",
    })).applicationThreadId;
    try {
      const caller = await draft("Caller");
      const target = await current.send();
      const operationId = randomUUID();
      const callbacks = new ThreadCompletionCallbackRepository(database);
      const { callback } = callbacks.register(scope, {
        callerThreadId: caller, targetThreadId: target, targetOperationId: operationId, registeredAt: Date.now(),
      });
      const active = { ...h.actors.observeInputRuntime(scope, target)!, authoritative: true,
        sourceTurnId: "active", inputOperationIds: ["root", operationId] };
      const policy = (who = scope, thread = target, turn = "active", evidence = active) =>
        notificationTurnPolicy(database, who, thread, turn, evidence).callbackBound;
      expect(policy()).toBe(true);
      expect(policy(scope, target, "unrelated")).toBeUndefined();
      expect(policy(scope, caller)).toBeUndefined();
      expect(policy({ ...scope, principalId: "other" })).toBeUndefined();
      expect(policy({ ...scope, tenantId: "other" })).toBeUndefined();
      expect(policy(scope, target, "active", { ...active, authoritative: false })).toBeUndefined();
      completions.recordAccepted(scope, target, { operationId, acceptedAt: Date.now(), backendCorrelation: "steer" });
      const correlated = (...ids: string[]) => notificationTurnPolicy(database, scope, target, "active", undefined, ids);
      expect(correlated().callbackBound).toBeUndefined();
      expect(correlated("root").callbackBound).toBeUndefined();
      expect(correlated("root", "steer").callbackBound).toBe(true);
      callbacks.cancelRegistered(scope, callback.id, {
        cancelledAt: Date.now(), reason: "Cancelled", cancellationMutationId: randomUUID(),
      });
      expect(correlated("steer").callbackBound).toBeUndefined();
    } finally { await current.close(); }
  });
  it("delivers browser and voice-input completions when only their thread enables playback", async () => {
    const current = await fixture();
    const { harness: h, notifications, completions } = current;
    const frames: string[] = [];
    notifications.subscribe(h.scope, frame => frames.push(frame));
    const playbackOverride = { readAloud: "messages" as const, announceEvents: false };
    const configure = (threadId: string) => {
      const { revision, silenced: _, ...settings } = notifications.read(h.scope);
      settings.delivery["turn.completed"].voice = "none";
      notifications.update(h.scope, { ...settings, expectedRevision: revision });
      notifications.mutateThreadPlayback(h.scope, 0, { threadId, override: playbackOverride });
    };
    const create = (initialText: string) => h.lifecycle.createServerDraft(h.scope, {
      workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title: "Recipient", initialText,
    });
    const frameFor = async (operationId: string, threadId: string) => {
      let turnId: string;
      await vi.waitFor(() => {
        turnId = completions.get(h.scope, threadId, operationId).applicationTurnId!;
        expect(voiceFrames(frames).some(frame => frame.payload.turn?.id === turnId)).toBe(true);
      }, { timeout: 10_000 });
      return voiceFrames(frames).find(frame => frame.payload.turn?.id === turnId)!;
    };
    try {
      const recipient = await create("Browser composer input");
      const id = recipient.applicationThreadId;
      configure(id);
      const browser = randomUUID();
      await h.mutations.mutate(h.scope, id, {
        kind: "deliver", mode: "submit", mutationId: browser,
        expectedThreadRevision: h.inventoryRepository.getThread(h.scope, id).thread.revision,
        expectedDraftRevision: recipient.draft.revision,
      });
      const reply = await frameFor(browser, id);
      expect(reply).toMatchObject({ playbackOverride, voice: "speak" });
      expect(reply.origin).toBeUndefined();
      expect(reply.payload).not.toHaveProperty("playbackOverride");

      const followUp = randomUUID();
      await h.mutations.admitInput(h.scope, id, { mutationId: followUp, text: "Human follow-up",
        origin: { clientId: randomUUID() }, runningPolicy: { mode: "queue" } });
      expect(await frameFor(followUp, id)).toMatchObject({ playbackOverride, voice: "speak" });

      const other = await current.send();
      const outside = voiceFrames(frames).find(frame => frame.payload.thread?.id === other);
      expect(outside).toBeUndefined();
      expect(current.executor.mock.calls.some(([call]) => call.payload.thread?.id === other)).toBe(true);
      expect(current.executor.mock.calls.every(([call]) => !("playbackOverride" in call.payload))).toBe(true);
    } finally { await current.close(); }
  });

  it.each([true, false])("applies the routed reply voice rule to the turn that started an overridden thread (human root = %s)", async humanRoot => {
    const current = await fixture();
    const { harness: h, notifications } = current;
    const responses = vi.spyOn(h.driver, "scheduleScriptedResponse").mockImplementation(() => {});
    const frames: string[] = [];
    notifications.subscribe(h.scope, frame => frames.push(frame));
    try {
      const created = await h.lifecycle.createServerDraft(h.scope, {
        workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title: "Recipient", initialText: "Human root",
      });
      const id = created.applicationThreadId;
      const { revision, silenced: _, ...settings } = notifications.read(h.scope);
      settings.delivery["turn.completed"].voice = "none";
      notifications.update(h.scope, { ...settings, recipientThreadId: id, expectedRevision: revision });
      const playbackOverride = { readAloud: "messages" as const, announceEvents: true };
      notifications.mutateThreadPlayback(h.scope, 0, { threadId: id, override: playbackOverride });
      const root = randomUUID();
      const steer = randomUUID();
      const origin = { kind: "thread_notification" as const, deliveryId: humanRoot ? steer : root,
        sourceThreadId: randomUUID(), sourceThreadLabel: { text: "Source" }, event: "turn.completed" as const,
        automatic: true, allowRecipientVoice: false };
      const threadRevision = () => h.inventoryRepository.getThread(h.scope, id).thread.revision;
      if (humanRoot) {
        await h.mutations.mutate(h.scope, id, { kind: "deliver", mode: "submit", mutationId: root,
          expectedDraftRevision: created.draft.revision, expectedThreadRevision: threadRevision() });
      } else {
        await h.lifecycle.startNotificationFirstSend(h.scope, id, { mutationId: root, text: "Notice root",
          expectedThreadRevision: threadRevision(), inputOrigin: origin, onAdmission() {} });
      }
      const [record, turn] = responses.mock.calls[0]!;
      const lease = await h.runtimes.acquire(h.scope, id);
      try {
        // Model a provider which consumes the Steer on the active turn and reports
        // the Steer correlation before the original Submit at terminal settlement.
        for (const handle of record.handles) {
          vi.spyOn(handle, "steer").mockImplementation(async input => ({
            status: "accepted", reconciliationToken: input.reconciliationToken,
            completionCorrelation: input.applicationOperationId, backendTurnId: turn.backendTurnId,
          }));
        }
        const target = (await h.mutations.inputContext(h.scope, id)).steer;
        expect(target.availability).toBe("available");
        if (target.availability !== "available") throw new Error("Expected a steerable recipient.");
        const decision = humanRoot ? "settle" : "park";
        const state = () => h.inventoryRepository.getInventory(h.scope, id);
        await h.inventory.transition(h.scope, id, {
          mutationId: randomUUID(), expectedRevision: state().inventoryRevision, change: { action: decision },
        });
        expect(state().pendingAction).toBe(decision);
        if (humanRoot) {
          await h.mutations.admitRecipientInput(h.scope, id, { replay: () => undefined,
            firstSend: async () => { throw new Error("Expected the bound recipient."); },
            enqueue: delivery => h.queueRepository.enqueue(h.scope, id, { mutationId: steer, text: "Notice steer",
              contextExcerpts: [], taskReferences: [], attachmentIds: [], now: Date.now(),
              source: { kind: "thread_notification", inputOrigin: origin, ...delivery } }),
          });
        } else {
          await h.mutations.admitInput(h.scope, id, { mutationId: steer, text: "Human steer",
            origin: { clientId: randomUUID() }, runningPolicy: { mode: "steer", target: target.target, onUnavailable: "queue" } });
        }
        await vi.waitFor(() => expect(current.completions.find(h.scope, id, steer)?.backendCorrelation).toBe(steer));
        expect(state().pendingAction).toBe(decision);
        const terminal = { ...turn, status: "completed" as const, endedBy: "agent_settled" as const,
          completionCorrelations: [steer, root] };
        record.snapshot.turnsById[turn.backendTurnId] = terminal;
        record.snapshot.runState = "idle";
        delete record.snapshot.activeBackendTurnId;
        h.driver.emit(record, { type: "turn_completed", turn: terminal });
        h.driver.emit(record, { type: "run_state_changed", state: "idle" });
        await vi.waitFor(() => expect(current.executor).toHaveBeenCalledOnce(), { timeout: 10_000 });
        await Promise.all(current.publications);
        await vi.waitFor(() => expect(state().inventoryState).toBe(humanRoot ? "settled" : "parked"));
        if (humanRoot) {
          expect(voiceFrames(frames)).toMatchObject([{ playbackOverride, voice: "speak" }]);
        } else {
          expect(voiceFrames(frames)).toEqual([]);
        }
      } finally { lease.release(); }
    } finally { vi.restoreAllMocks(); await current.close(); }
  });

  it("delivers ordinary progress once after a restored live stream and suppresses the abandoned item at turn settlement", async () => {
    const current = await fixture();
    const { harness, notifications } = current;
    const { driver, scope } = harness;
    const capabilities = driver.capabilities.bind(driver);
    vi.spyOn(driver, "capabilities").mockImplementation(revision => ({
      ...capabilities(revision), liveSpeechStarts: { final: true, provisional: true },
    }));
    const responses = vi.spyOn(driver, "scheduleScriptedResponse").mockImplementation(() => {});
    const { revision, silenced: _silenced, ...settings } = notifications.read(scope);
    notifications.update(scope, {...settings, expectedRevision: revision, delivery: scriptDelivery(["turn.progress", "turn.completed"])});
    const frames: string[] = [];
    notifications.subscribe(scope, frame => frames.push(frame),
      notifications.reserveVoiceStream(scope, randomUUID(), { enabled: true, revision: 0 }));
    const earlyFrames = () => frames.filter(frame => frame.startsWith("event: voice_early_reply\n"))
      .map(frame => earlyReplyFrameSchema.parse(JSON.parse(frame.split("\n")[1]!.slice("data: ".length))));
    try {
      const threadId = await current.start();
      const runtime = await harness.runtimes.acquire(scope, threadId);
      try {
        const baseline = await runtime.actor.captureSnapshotState();
        expect(baseline.backendCapabilities.liveSpeechStarts.provisional).toBe(true);
        expect(baseline.timeline.runState).toBe("running");
        const [record, turn] = responses.mock.calls[0]!;
        const commentary = (id: string, sourceOrder: number) => ({
          backendTurnId: turn.backendTurnId, backendItemId: id, semanticKind: "assistant_message" as const,
          responsePhase: "provisional" as const, status: "streaming" as const, sourceOrder,
          markdown: { text: "Checking " + id + ". More to come." },
        });
        const first = commentary("recovering", 1), abandoned = commentary("abandoned", 2);
        for (const item of [first, abandoned]) {
          record.snapshot.itemsById[item.backendItemId] = item;
          turn.orderedBackendItemIds.push(item.backendItemId);
          driver.emit(record, { type: "item_started", item, liveSpeechStart: "provisional" });
        }
        const before = await runtime.actor.captureSnapshotState();
        await vi.waitFor(() => expect(earlyFrames()).toMatchObject([{kind: "begin"}, {kind: "begin"}]));
        const [firstId, abandonedId] = earlyFrames().map(frame => frame.replyId);
        const firstItemId = earlyFrames()[0]!.itemId;
        driver.emit(record, { type: "resnapshot_required", reason: "history_changed" });
        const after = await runtime.actor.captureSnapshotState();
        expect(after.timeline.generation).not.toBe(before.timeline.generation);
        expect(after.timeline.itemsById[firstItemId]).toMatchObject({kind: "assistant_message", markdown: first.markdown});
        expect(earlyFrames().filter(frame => frame.kind === "cancel")).toMatchObject([
          {replyId: firstId, reason: "authority_lost"}, {replyId: abandonedId, reason: "authority_lost"},
        ]);
        expect(voiceFrames(frames)).toEqual([]);

        const completed = {...first, status: "completed" as const, markdown: {text: first.markdown.text + " It is ready."}};
        record.snapshot.itemsById[first.backendItemId] = completed;
        for (let i = 0; i < 2; i++) driver.emit(record, {type: "item_completed", item: completed, liveProgress: true});
        await runtime.actor.captureSnapshotState();
        await vi.waitFor(() => expect(voiceFrames(frames)).toMatchObject([{
          sourceEventId: firstId, payload: {event: "turn.progress", progress: {itemId: firstItemId, text: completed.markdown.text}},
        }]));
        expect(current.executor.mock.calls.map(([call]) => call.payload)).toMatchObject([{
          event: "turn.progress", progress: {itemId: firstItemId, text: completed.markdown.text},
        }]);

        const terminal = {...turn, status: "completed" as const, endedBy: "agent_settled" as const};
        record.snapshot.turnsById[turn.backendTurnId] = terminal;
        record.snapshot.runState = "idle";
        delete record.snapshot.activeBackendTurnId;
        driver.emit(record, {type: "turn_completed", turn: terminal});
        driver.emit(record, {type: "run_state_changed", state: "idle"});
        await vi.waitFor(() => expect(earlyFrames().filter(frame => frame.kind === "cancel" && frame.reason === "publication_suppressed"))
          .toMatchObject([{replyId: abandonedId}]));
        expect(voiceFrames(frames).map(frame => frame.payload.event)).toEqual(["turn.progress", "turn.completed"]);
      } finally { runtime.release(); }
    } finally { await current.close(); }
  });

  it("keeps live progress and the early final audible while Park is pending", async () => {
    const current = await fixture();
    const { harness, notifications } = current;
    const { driver, scope } = harness;
    const capabilities = driver.capabilities.bind(driver);
    vi.spyOn(driver, "capabilities").mockImplementation(revision => ({
      ...capabilities(revision), liveSpeechStarts: { final: true, provisional: true },
    }));
    const responses = vi.spyOn(driver, "scheduleScriptedResponse").mockImplementation(() => {});
    const { revision, silenced: _silenced, ...settings } = notifications.read(scope);
    notifications.update(scope, { ...settings, expectedRevision: revision, assistantResultPhases: ["final"],
      delivery: scriptDelivery(["turn.progress", "turn.completed"]) });
    const frames: string[] = [];
    notifications.subscribe(scope, frame => frames.push(frame),
      notifications.reserveVoiceStream(scope, randomUUID(), { enabled: true, revision: 0 }));
    const early = () => frames.filter(frame => frame.startsWith("event: voice_early_reply\n"))
      .map(frame => earlyReplyFrameSchema.parse(JSON.parse(frame.split("\n")[1]!.slice("data: ".length))));
    try {
      const id = await current.start();
      const runtime = await harness.runtimes.acquire(scope, id);
      try {
        const [record, turn] = responses.mock.calls[0]!;
        const change = (action: "park" | "unpark" | "cancel_when_done") => harness.inventory.transition(scope, id, {
          expectedRevision: harness.inventoryRepository.getInventory(scope, id).inventoryRevision,
          change: { action }, mutationId: randomUUID(),
        });
        const open = (key: string, phase: "final" | "provisional" = "provisional") => {
          const item = { backendTurnId: turn.backendTurnId, backendItemId: key,
            semanticKind: "assistant_message" as const, responsePhase: phase, status: "streaming" as const,
            sourceOrder: turn.orderedBackendItemIds.length, markdown: { text: key + ". More follows." } };
          record.snapshot.itemsById[key] = item;
          turn.orderedBackendItemIds.push(key);
          driver.emit(record, {type: "item_started", item, liveSpeechStart: phase});
          return item;
        };
        const close = (item: ReturnType<typeof open>) => {
          const completed = {...item, status: "completed" as const};
          record.snapshot.itemsById[item.backendItemId] = completed;
          driver.emit(record, {type: "item_completed", item: completed,
            ...(item.responsePhase === "provisional" ? {liveProgress: true as const} : {})});
        };

        const first = open("Already speaking");
        await vi.waitFor(() => expect(early()).toMatchObject([{kind: "begin", progressParkRevision: 0}]));
        await change("park");
        expect(frames.filter(frame => frame.startsWith("event: progress_parked\n"))).toHaveLength(0);
        expect(early().some(frame => frame.kind === "cancel")).toBe(false);
        close(first);
        const audible = open("Still working");
        await vi.waitFor(() => expect(early().filter(frame => frame.kind === "begin")).toMatchObject([
          {progressParkRevision: 0}, {progressParkRevision: 0, text: expect.stringContaining("Still working")},
        ]));
        close(audible);
        await vi.waitFor(() => expect(voiceFrames(frames)).toMatchObject([
          {progressParkRevision: 0, payload: {event: "turn.progress", progress: {text: first.markdown.text}}},
          {progressParkRevision: 0, payload: {event: "turn.progress", progress: {text: audible.markdown.text}}},
        ]));

        const final = open("Finished the review", "final");
        await vi.waitFor(() => expect(early().at(-1)).toMatchObject({kind: "begin", event: "turn.completed"}));
        expect(harness.inventoryRepository.getInventory(scope, id).pendingAction).toBe("park");
        close(final);
        const terminal = {...turn, status: "completed" as const, endedBy: "agent_settled" as const};
        record.snapshot.turnsById[turn.backendTurnId] = terminal;
        record.snapshot.runState = "idle";
        delete record.snapshot.activeBackendTurnId;
        driver.emit(record, {type: "turn_completed", turn: terminal});
        await runtime.actor.captureSnapshotState();
        await vi.waitFor(() => expect(current.observations).toHaveLength(1));
        const terminalToken = (await harness.mutations.inputContext(scope, id)).activityToken;
        driver.emit(record, {type: "run_state_changed", state: "idle"});
        await vi.waitFor(() => expect(voiceFrames(frames).map(frame => frame.payload.event))
          .toEqual(["turn.progress", "turn.progress", "turn.completed"]));
        await Promise.all(harness.completionFollowUps.splice(0));
        expect(harness.inventoryRepository.getInventory(scope, id).inventoryState).toBe("parked");
        const parked = await harness.mutations.inputContext(scope, id);
        expect(parked.automaticListenEligible).toBe(true);
        expect(parked.activityToken).toBe(terminalToken);
        expect(voiceFrames(frames).at(-1)?.recognitionTarget).toMatchObject({
          threadId: id, sourceTurnId: parked.sourceTurnId, activityToken: parked.activityToken,
        });
        await change("unpark");
        expect((await harness.mutations.inputContext(scope, id)).activityToken).not.toBe(terminalToken);
      } finally { runtime.release(); }
    } finally { await current.close(); }
  });

  it.each(["before submit", "during the turn"] as const)(
    "checks the root submission before speaking a recovered progress item after parking %s", async parkTime => {
      const current = await fixture();
      const { harness, notifications } = current;
      const { driver, scope } = harness;
      try {
        const id = await current.send();
        const frames: string[] = [];
        notifications.subscribe(scope, frame => frames.push(frame),
          notifications.reserveVoiceStream(scope, randomUUID()));
        const responses = vi.spyOn(driver, "scheduleScriptedResponse").mockImplementation(() => {});
        const change = (action: "park" | "unpark" | "cancel_when_done") => harness.inventory.transition(scope, id, {
          expectedRevision: harness.inventoryRepository.getInventory(scope, id).inventoryRevision,
          change: { action }, mutationId: randomUUID(),
        });
        if (parkTime === "before submit") {
          await change("park");
          await change("unpark");
        }
        await harness.mutations.admitInput(scope, id, {
          mutationId: randomUUID(), origin: { clientId: randomUUID() }, text: "Check the next change", runningPolicy: { mode: "queue" },
        });
        await vi.waitFor(() => expect(responses).toHaveBeenCalledOnce());
        const runtime = await harness.runtimes.acquire(scope, id);
        try {
          if (parkTime === "during the turn") await change("park");
          const [record, turn] = responses.mock.calls[0]!;
          // The provider snapshot already contains an item whose start Sedes missed.
          const item = { backendTurnId: turn.backendTurnId, backendItemId: "recovered-progress",
            semanticKind: "assistant_message" as const, responsePhase: "provisional" as const, status: "streaming" as const,
            sourceOrder: turn.orderedBackendItemIds.length, markdown: { text: "Reviewing the next change." } };
          record.snapshot.itemsById[item.backendItemId] = item;
          turn.orderedBackendItemIds.push(item.backendItemId);
          if (parkTime === "during the turn") await change("cancel_when_done");
          driver.emit(record, {type: "resnapshot_required", reason: "history_changed"});
          const replacement = await runtime.actor.captureSnapshotState();
          expect(Object.values(replacement.timeline.itemsById)).toContainEqual(expect.objectContaining({ markdown: item.markdown }));
          const publicationsBeforeProgress = current.publications.length;
          const completed = {...item, status: "completed" as const};
          record.snapshot.itemsById[item.backendItemId] = completed;
          driver.emit(record, {type: "item_completed", item: completed, liveProgress: true});
          await runtime.actor.captureSnapshotState();
          await vi.waitFor(() => expect(current.publications.length).toBeGreaterThan(publicationsBeforeProgress));
          await Promise.all(current.publications);
          expect(voiceFrames(frames).map(notice => notice.progressParkRevision)).toEqual(parkTime === "before submit" ? [1] : [0]);
        } finally { runtime.release(); }
      } finally { await current.close(); }
    },
  );

  it.each(["held prompt", "reconciling foreground"] as const)(
    "offers and stores the same park target for a %s",
    async scenario => {
      const current = await fixture(false);
      const { driver, scope, runtimes, actors, threads, inventoryRepository, database } = current.harness;
      const responses = vi.spyOn(driver, "scheduleScriptedResponse").mockImplementation(() => {});
      try {
        const id = await current.start();
        const runtime = await runtimes.acquire(scope, id);
        try {
          const foreground = (await runtime.actor.captureSnapshotState()).timeline.activeTurnId!;
          const [record, turn] = responses.mock.calls[0]!;
          const settled = { ...turn, status: "completed" as const, endedBy: "agent_settled" as const };
          const held = scenario === "held prompt";
          if (held) {
            // The foreground finishes while the provider still holds Send.
            const events: ConversationActorEvent[] = [];
            const unsubscribe = runtime.actor.subscribe(event => events.push(event));
            try {
              record.snapshot.turnsById[turn.backendTurnId] = settled;
              driver.emit(record, { type: "turn_completed", turn: settled });
              await runtime.actor.captureSnapshotState();
              expect(events).toContainEqual(expect.objectContaining({ type: "backend_event",
                event: expect.objectContaining({ type: "capabilities_changed" }) }));
              delete record.snapshot.activeBackendTurnId;
            } finally { unsubscribe(); }
          } else {
            record.snapshot.runState = "reconciling";
          }
          driver.emit(record, { type: "resnapshot_required", reason: "history_changed" });
          await runtime.actor.captureSnapshotState();
          const snapshot = await threads.snapshot(scope, id);
          expect(snapshot.runState).toBe(held ? "running" : "reconciling");
          expect(snapshot.capabilities.operations.find(op => op.id === "park")).toMatchObject({
            available: true, label: { text: held ? "Park" : "Park when done" },
          });
          expect(actors.currentInventoryTurn(scope, id)).toBe(held ? undefined : foreground);
          if (!held) expect(actors.observeInputRuntime(scope, id)?.authoritative).toBe(false);
          inventoryRepository.parkThread(scope, id, { expectedRevision: snapshot.thread.inventoryRevision,
            mutationId: randomUUID(), now: Date.now() });
          expect(database.prepare("SELECT inventory_turn_id AS target FROM thread_principal_state WHERE tenant_id=? AND principal_id=? AND thread_id=?")
            .get(scope.tenantId, scope.principalId, id)).toEqual({ target: held ? null : foreground });
          record.snapshot.turnsById[turn.backendTurnId] = settled;
          record.snapshot.runState = "idle";
          delete record.snapshot.activeBackendTurnId;
          driver.emit(record, { type: "resnapshot_required", reason: "history_changed" });
          await runtime.actor.captureSnapshotState();
          expect(inventoryRepository.getInventory(scope, id).inventoryState).toBe("parked");
        } finally { runtime.release(); }
      } finally { await current.close(); }
    },
  );

  it("keeps an agent self-park admitted while the same owner refreshes its running turn", async () => {
    const current = await fixture();
    const { driver, scope, runtimes, actors, inventoryRepository, database } = current.harness;
    const responses = vi.spyOn(driver, "scheduleScriptedResponse").mockImplementation(() => {});
    try {
      const id = await current.start();
      const runtime = await runtimes.acquire(scope, id);
      try {
        const targetId = (await runtime.actor.captureSnapshotState()).timeline.activeTurnId!;
        const [record] = responses.mock.calls[0]!;
        let sourceTurnId: string | undefined;
        const unsubscribe = actors.subscribeInputActivity((eventScope, threadId) => {
          if (threadId === id && actors.observeInputRuntime(eventScope, id)?.reestablishing) {
            sourceTurnId = actors.currentInventoryTurn(eventScope, id);
          }
        });
        try {
          driver.emit(record, { type: "resnapshot_required", reason: "history_changed" });
          await runtime.actor.captureSnapshotState();
          expect(sourceTurnId).toBe(targetId);
          inventoryRepository.parkThread(scope, id, { expectedTurnId: sourceTurnId, mutationId: randomUUID(),
            expectedRevision: inventoryRepository.getInventory(scope, id).inventoryRevision, now: Date.now() });
          expect(database.prepare("SELECT turn_action AS action FROM thread_principal_state WHERE tenant_id=? AND principal_id=? AND thread_id=?")
            .get(scope.tenantId, scope.principalId, id)).toEqual({ action: "park" });
        } finally { unsubscribe(); }
      } finally { runtime.release(); }
    } finally { await current.close(); }
  });

  it.each([
    ["park", "completed"], ["park", "failed"], ["park", "interrupted"],
    ["settle", "completed"], ["settle", "failed"], ["settle", "interrupted"],
  ] as const)(
    "resolves %s when a replacement snapshot confirms the captured turn %s",
    async (action, outcome) => {
      const current = await fixture();
      const { harness } = current;
      const { driver, scope, inventoryRepository } = harness;
      const responses = vi.spyOn(driver, "scheduleScriptedResponse").mockImplementation(() => {});
      try {
        const id = await current.start();
        const runtime = await harness.runtimes.acquire(scope, id);
        try {
          const before = await runtime.actor.captureSnapshotState();
          const targetId = before.timeline.activeTurnId!;
          const [record, turn] = responses.mock.calls[0]!;
          const inventory = () => inventoryRepository.getInventory(scope, id);
          const parked = inventoryRepository.transitionInventory(scope, id, {
            change: { action }, expectedTurnId: targetId,
            mutationId: randomUUID(), expectedRevision: inventory().inventoryRevision, now: Date.now(),
          });
          const storedTarget = () => harness.database.prepare(
            "SELECT inventory_turn_id AS target, progress_park_revision AS revision FROM thread_principal_state WHERE tenant_id=? AND principal_id=? AND thread_id=?",
          ).get(scope.tenantId, scope.principalId, id);
          expect(storedTarget()).toEqual({ target: targetId, revision: 0 });
          expect(inventoryRepository.finishTurnAction({ ...scope, principalId: randomUUID() }, id, () => "completed", Date.now(), () => false)).toBeUndefined();

          const oldTurn = { backendTurnId: "older-turn", orderedBackendItemIds: [], status: "completed" as const };
          record.snapshot.orderedBackendTurnIds.unshift(oldTurn.backendTurnId);
          record.snapshot.turnsById[oldTurn.backendTurnId] = oldTurn;
          const replace = async () => {
            driver.emit(record, { type: "resnapshot_required", reason: "history_changed" });
            return runtime.actor.captureSnapshotState();
          };
          const replaced = await replace();
          expect(replaced.timeline.generation).not.toBe(before.timeline.generation);
          expect(replaced.timeline.activeTurnId).toBe(targetId);
          expect(inventory()).toMatchObject({ inventoryState: "active", pendingAction: action, inventoryRevision: parked.state.inventoryRevision });

          // A provider-originated turn need not retain an application input
          // correlation. Its confirmed normalized end still fulfills this park.
          const terminal = { ...turn, status: outcome, endedBy: outcome === "completed" ? "agent_settled" as const : outcome };
          delete terminal.completionCorrelations;
          record.snapshot.turnsById[turn.backendTurnId] = terminal;
          record.snapshot.runState = "idle";
          delete record.snapshot.activeBackendTurnId;
          const ended = await replace();
          expect(ended.timeline.turnsById[targetId]?.status).toBe(outcome);
          const success = outcome === "completed";
          const destination = action === "park" ? "parked" : "settled";
          expect(inventory()).toMatchObject({ inventoryState: success ? destination : "active",
            inventoryRevision: parked.state.inventoryRevision + 1, wokeAt: null });
          const parks = action === "park" && success ? 1 : 0;
          expect(storedTarget()).toEqual({ target: null, revision: parks });
          await Promise.all(harness.completionFollowUps.splice(0));

          expect(inventoryRepository.finishTurnAction(scope, id, () => "failed", Date.now(), () => false)).toBeUndefined();
          if (success) {
            inventoryRepository.transitionInventory(scope, id, { expectedRevision: inventory().inventoryRevision,
              mutationId: randomUUID(), change: { action: action === "park" ? "unpark" : "unsettle" }, now: Date.now() });
          } else expect(inventory().turnActionNotice).toContain(outcome);
          const idlePark = inventoryRepository.parkThread(scope, id, {
            mutationId: randomUUID(), expectedRevision: inventory().inventoryRevision, now: Date.now(),
          });
          await replace();
          expect(storedTarget()).toEqual({ target: null, revision: parks + 1 });
          expect(inventory()).toEqual(idlePark.state);
        } finally { runtime.release(); }
      } finally { await current.close(); }
    },
  );

  it("keeps a running thread snoozed when its accepted reply completes and shows unread attention", async () => {
    const current = await fixture();
    const { harness } = current;
    let release: (() => void) | undefined;
    const stages = vi.spyOn(harness.driver, "deliverScriptedAssistantStage").mockImplementation(
      (_text, stage, deliver) => {
        if (stage === "settled") release = deliver;
        else deliver();
      },
    );
    try {
      const threadId = await current.start();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      const before = await harness.threads.snapshot(harness.scope, threadId);
      expect(before.runState).toBe("running");
      expect(before.capabilities.operations.find(({ id }) => id === "snooze")?.available).toBe(true);
      expect(before.capabilities.operations.find(({ id }) => id === "park")).toMatchObject({
        available: true, label: { text: "Park when done" },
      });
      const snoozedAt = Date.now() + 1;
      const snoozedUntil = snoozedAt + 60_000;
      await harness.inventory.transition(harness.scope, threadId, {
        expectedRevision: before.thread.inventoryRevision,
        mutationId: randomUUID(),
        change: { action: "snooze", snoozedUntil, wakeReminderText: "Review the reply" },
      }, snoozedAt);
      const snoozed = await harness.threads.snapshot(harness.scope, threadId);
      expect(snoozed.capabilities.operations.find(({ id }) => id === "park")).toMatchObject({
        available: false, unavailableReason: { text: "Wake this thread before scheduling Park." },
      });
      const settle = release!;
      release = undefined;
      settle();
      await vi.waitFor(() => expect(current.observations).toHaveLength(1));
      await Promise.all(harness.completionFollowUps.splice(0));
      const { observation } = current.observations[0]!;
      expect(observation.acceptedAt).toBeLessThan(snoozedAt);
      expect(observation).toMatchObject({
        completionOutcome: "completed",
        attentionCreatedAt: expect.any(Number),
        acknowledgedAt: null,
      });
      expect(harness.inventoryRepository.getInventory(harness.scope, threadId)).toMatchObject({
        inventoryState: "snoozed",
        snoozedUntil,
        wokeAt: null,
        wakeReminderText: "Review the reply",
      });
      const summaries = new DatabaseApplicationThreadSummaryReader({
        inventory: harness.inventoryRepository,
        queue: harness.queueRepository,
        completion: current.completions,
      });
      expect(summaries.listByIds(harness.scope, [threadId])).toMatchObject([
        { id: threadId, inventoryState: "snoozed", attention: { unseenCompletion: true, wake: false } },
      ]);
    } finally {
      stages.mockRestore();
      release?.();
      await current.close();
    }
  });

  it("reobserves a newly classified actor reply without changing its frozen completion or blocking follow-ups", async () => {
    const current = await fixture();
    const { harness } = current;
    const emitted = vi.spyOn(harness.driver, "emit");
    const dispatch = vi.spyOn(harness.queueDispatcher, "onAuthoritativeCompletion");
    const recover = vi.spyOn(harness.mutations, "recoverThread");
    const wake = vi.spyOn(harness.inventory, "wakeForRuntimeSignal");
    try {
      const threadId = await current.send();
      const original = current.observations[0]!.observation;
      expect(original.classifiedResult).toEqual({ partial: null, provisional: null, final: null, unclassified: original.assistantResult });
      const record = emitted.mock.calls[0]![0];
      await harness.runtimes.runWithRuntimeRetired(harness.scope, threadId, async () => {
        // Model a newer backend projector reading the same native messages:
        // only classification changes; turn identity and reply text stay fixed.
        for (const item of Object.values(record.snapshot.itemsById)) {
          if (item.semanticKind === "assistant_message") record.snapshot.itemsById[item.backendItemId] = { ...item, responsePhase: "final" };
        }
      });
      dispatch.mockClear(); recover.mockClear(); wake.mockClear();
      const before = current.observations.length;
      const runtime = await harness.runtimes.acquire(harness.scope, threadId);
      try {
        const actorEvents: ConversationActorEvent[] = [];
        const unsubscribe = runtime.actor.subscribe(event => actorEvents.push(event));
        try {
          expect(actorEvents).toContainEqual(expect.objectContaining({ type: "authoritative_completion",
            classifiedResult: { partial: null, provisional: null, final: original.assistantResult, unclassified: null },
          }));
          await vi.waitFor(() => expect(current.observations.length).toBeGreaterThan(before));
          await Promise.all(harness.completionFollowUps.splice(0));
          expect(dispatch.mock.calls[0]![2].classifiedResult).toEqual({ partial: null, provisional: null, final: original.assistantResult, unclassified: null });
          expect(await dispatch.mock.results[0]!.value).toEqual({ changed: false, record: original });
          for (const { observation } of current.observations.slice(before)) expect(observation).toEqual(original);
          expect(current.completions.get(harness.scope, threadId, original.operationId)).toEqual(original);
          expect(recover).toHaveBeenCalledWith(harness.scope, threadId);
          expect(wake).toHaveBeenCalledWith(harness.scope, threadId, {
            kind: "submission_completion",
            acceptedAt: original.acceptedAt,
            completionObservedAt: original.completionObservedAt,
            outcome: "completed",
          });
          expect(current.executor).toHaveBeenCalledOnce();

          const writes = () => (harness.database.prepare("SELECT total_changes() AS count").get() as { count: number }).count;
          const stable = writes();
          const observations = current.observations.length;
          await runtime.actor.replayAuthoritativeCompletions();
          await vi.waitFor(() => expect(current.observations.length).toBeGreaterThan(observations));
          await Promise.all(harness.completionFollowUps.splice(0));
          expect(writes()).toBe(stable);
          expect(current.executor).toHaveBeenCalledOnce();
        } finally { unsubscribe(); }
      } finally { runtime.release(); }
    } finally {
      emitted.mockRestore(); dispatch.mockRestore(); recover.mockRestore(); wake.mockRestore();
      await current.close();
    }
  });

  it("replays several completed turns without more authoritative captures or inventory publications", async () => {
    const current = await fixture();
    const { harness } = current;
    try {
      const threadId = await current.send();
      const runtime = await harness.runtimes.acquire(harness.scope, threadId);
      try {
        for (const text of ["Second accepted input", "Third accepted input"]) {
          const prior = current.observations.length;
          await harness.mutations.admitInput(harness.scope, threadId, {
            mutationId: randomUUID(), origin: { clientId: randomUUID() }, text, runningPolicy: { mode: "queue" },
          });
          await vi.waitFor(() => {
            expect(current.observations.length).toBeGreaterThan(prior);
            expect(harness.actors.observeInputRuntime(harness.scope, threadId)?.settled).toBe(true);
          });
          await Promise.all(harness.completionFollowUps.splice(0));
        }
        const capture = vi.spyOn(runtime.actor, "captureSnapshotState");
        const publish = vi.spyOn(harness.threadSnapshots, "publishMany");
        const before = current.observations.length;
        const writes = () => (harness.database.prepare("SELECT total_changes() AS count").get() as { count: number }).count;
        const initialWrites = writes();
        for (let replay = 0; replay < 10; replay += 1) {
          await runtime.actor.replayAuthoritativeCompletions();
          await Promise.all(harness.completionFollowUps.splice(0));
        }
        expect(current.observations.length - before).toBe(30);
        expect(capture).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        expect(writes()).toBe(initialWrites);
        expect(current.executor).toHaveBeenCalledTimes(3);
      } finally { runtime.release(); }
    } finally { await current.close(); }
  });

  it("keeps the original admission revision when another message arrives during delayed publication", async () => {
    const current = await fixture();
    const { harness, notifications } = current;
    const frames: string[] = [];
    const unsubscribe = notifications.subscribe(harness.scope, frame => frames.push(frame));
    const entered = deferred(), release = deferred();
    let sourceTurnId: string | undefined;
    const original = harness.queueDispatcher.onAuthoritativeCompletion.bind(harness.queueDispatcher);
    const observe = vi.spyOn(harness.queueDispatcher, "onAuthoritativeCompletion").mockImplementationOnce(async (...args) => {
      sourceTurnId = args[2].applicationTurnId;
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    try {
      const threadId = await current.start();
      await entered.promise;
      const before = await harness.mutations.inputContext(harness.scope, threadId);
      expect(before.userInputRevision).toBe(1);
      await harness.mutations.admitInput(harness.scope, threadId, {
        mutationId: randomUUID(), origin: { clientId: randomUUID() }, text: "A later typed or recognized message", runningPolicy: { mode: "queue" },
      });
      expect((await harness.mutations.inputContext(harness.scope, threadId)).userInputRevision).toBe(2);
      await vi.waitFor(() => expect(harness.actors.observeInputRuntime(harness.scope, threadId)?.sourceTurnId).not.toBe(sourceTurnId));
      release.resolve();
      await vi.waitFor(() => expect(voiceFrames(frames).some(frame => frame.payload.turn?.id === sourceTurnId)).toBe(true));
      const source = voiceFrames(frames).find(frame => frame.payload.turn?.id === sourceTurnId)!;
      expect(source.userInputRevision).toBe(1);
      expect(source).not.toHaveProperty("recognitionTarget");
      expect(current.observations.find(item => item.observation.applicationTurnId === sourceTurnId)?.responseVoice)
        .toEqual({ userInputRevision: 1, superseded: false });
      await vi.waitFor(() => expect(current.executor.mock.calls.filter(call => call[0].payload.turn?.id === sourceTurnId)).toHaveLength(1));
      await vi.waitFor(() => expect(harness.actors.observeInputRuntime(harness.scope, threadId)?.settled).toBe(true));
      await Promise.all(harness.completionFollowUps.splice(0));
    } finally {
      release.resolve(); observe.mockRestore(); unsubscribe(); await current.close();
    }
  });

  it("suppresses an answer overtaken by a pending human follow-up while preserving its script", async () => {
    const current = await fixture();
    const { harness, notifications } = current;
    const frames: string[] = [];
    const unsubscribe = notifications.subscribe(harness.scope, frame => frames.push(frame));
    const held: (() => void)[] = [];
    const stages = vi.spyOn(harness.driver, "deliverScriptedAssistantStage").mockImplementation((text, stage, deliver) => {
      if (text === "Complete one observed turn" && stage === "settled") held.push(deliver); else deliver();
    });
    try {
      const threadId = await current.start();
      await vi.waitFor(() => expect(held).toHaveLength(1));
      const sourceTurnId = harness.actors.observeInputRuntime(harness.scope, threadId)!.sourceTurnId;
      const followUp = await harness.mutations.admitInput(harness.scope, threadId, {
        mutationId: randomUUID(), origin: { clientId: randomUUID() }, text: "Follow-up already sent", runningPolicy: { mode: "queue" },
      });
      expect(followUp.status).toBe("queued");
      expect(harness.database.prepare("SELECT state FROM queued_inputs WHERE id = ?").get(followUp.queuedInputId!))
        .toEqual({ state: "pending" });
      const before = await harness.mutations.inputContext(harness.scope, threadId);
      expect(before.userInputRevision).toBe(2);
      held.shift()!();
      await vi.waitFor(() => expect(current.observations.some(item => item.observation.applicationTurnId === sourceTurnId)).toBe(true));
      await Promise.all(current.publications);
      expect(current.observations.find(item => item.observation.applicationTurnId === sourceTurnId)?.responseVoice)
        .toEqual({ userInputRevision: 2, superseded: true });
      expect(voiceFrames(frames).filter(frame => frame.payload.turn?.id === sourceTurnId)).toEqual([]);
      await vi.waitFor(() => expect(current.executor.mock.calls.filter(call => call[0].payload.turn?.id === sourceTurnId)).toHaveLength(1));
      await vi.waitFor(() => expect(harness.actors.observeInputRuntime(harness.scope, threadId)?.settled).toBe(true));
      await Promise.all(harness.completionFollowUps.splice(0));
    } finally {
      stages.mockRestore(); for (const release of held) release(); unsubscribe(); await current.close();
    }
  });

  it("excludes streams joining while the durable completion observer is delayed", async () => {
    const current = await fixture();
    const { harness, notifications } = current;
    const before: string[] = [], after: string[] = [];
    const disconnectBefore = notifications.subscribe(harness.scope, frame => before.push(frame));
    let disconnectAfter = () => {};
    const entered = deferred();
    const release = deferred();
    const original = harness.queueDispatcher.onAuthoritativeCompletion.bind(harness.queueDispatcher);
    const observe = vi.spyOn(harness.queueDispatcher, "onAuthoritativeCompletion").mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    try {
      const sending = current.send();
      await entered.promise;
      disconnectAfter = notifications.subscribe(harness.scope, frame => after.push(frame));
      release.resolve();
      await sending;
      expect(voiceFrames(before)).toHaveLength(1);
      expect(voiceFrames(after)).toEqual([]);
      await vi.waitFor(() => expect(current.executor).toHaveBeenCalledOnce());
    } finally {
      release.resolve();
      observe.mockRestore();
      disconnectBefore(); disconnectAfter();
      await current.close();
    }
  });

  it("reuses the first live audience when an unconsumed completion is published again", async () => {
    const current = await fixture(false);
    const { harness, notifications, observations, publications } = current;
    const before: string[] = [], after: string[] = [];
    const disconnectBefore = notifications.subscribe(harness.scope, frame => before.push(frame));
    let disconnectAfter = () => {};
    try {
      const threadId = await current.send();
      expect(voiceFrames(before)).toEqual([]);
      disconnectAfter = notifications.subscribe(harness.scope, frame => after.push(frame));
      current.enableObservation();
      const runtime = await harness.runtimes.acquire(harness.scope, threadId);
      try {
        const previous = observations.length;
        await runtime.actor.replayAuthoritativeCompletions();
        await vi.waitFor(() => expect(observations.length).toBeGreaterThan(previous));
        await Promise.all(publications);
        expect(voiceFrames(before)).toHaveLength(1);
        expect(voiceFrames(after)).toEqual([]);
        await vi.waitFor(() => expect(current.executor).toHaveBeenCalledOnce());
      } finally { runtime.release(); }
    } finally {
      disconnectBefore(); disconnectAfter();
      await current.close();
    }
  });

  it("speaks and scripts a live completion once without replaying it to reopened subscribers", async () => {
    const current = await fixture();
    const { harness, notifications, observations, executor, publications } = current;
    const frames: string[] = [];
    const unsubscribe = notifications.subscribe(harness.scope, (frame) => frames.push(frame));
    try {
      const threadId = await current.send();
      await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
      expect(voiceFrames(frames)).toHaveLength(1);
      expect(observations.every(({ provenance }) => provenance === "live")).toBe(true);
      const observed = observations[0]!.observation;
      expect(current.completions.get(harness.scope, threadId, observed.operationId)).toMatchObject({
        completionOutcome: "completed", applicationTurnId: observed.applicationTurnId,
        assistantResult: { text: expect.stringContaining("Complete one observed turn") },
      });
      expect(executor.mock.calls[0]?.[0].payload).toMatchObject({
        event: "turn.completed", turn: { id: observed.applicationTurnId },
        assistantResult: { unclassified: observed.assistantResult },
      });
      expect(voiceFrames(frames)[0]).toMatchObject({
        voice: "speakThenListen", payload: { event: "turn.completed", thread: { id: threadId } },
        recognitionTarget: { threadId, sourceTurnId: observed.applicationTurnId },
      });

      unsubscribe();
      const reconnected: string[] = [];
      const disconnect = notifications.subscribe(harness.scope, (frame) => reconnected.push(frame));
      const runtime = await harness.runtimes.acquire(harness.scope, threadId);
      try {
        const reopened: ConversationActorEvent[] = [];
        const stopObserving = runtime.actor.subscribe((event) => reopened.push(event));
        expect(reopened).toContainEqual(expect.objectContaining({ type: "authoritative_completion", provenance: "live" }));
        const previousObservations = observations.length;
        await runtime.actor.replayAuthoritativeCompletions();
        await vi.waitFor(() => expect(observations.length).toBeGreaterThan(previousObservations));
        await Promise.all(publications);
        expect(reconnected).toHaveLength(1);
        expect(reconnected[0]).toContain("event: notification_policy\n");
        expect(voiceFrames(frames)).toHaveLength(1);
        expect(executor).toHaveBeenCalledOnce();
        stopObserving();
      } finally {
        runtime.release();
        disconnect();
      }
    } finally {
      unsubscribe();
      await current.close();
    }
  });

  it("commits and scripts an unconsumed recovered completion without voice, retaining explicit reply playback", async () => {
    const current = await fixture(false);
    const { harness, notifications, observations, executor, publications } = current;
    try {
      const threadId = await current.send();
      const original = observations[0]!.observation;
      expect(executor).not.toHaveBeenCalled();
      // Restore the crash boundary: acceptance committed, native history ended,
      // but the server has neither observed nor consumed the completion.
      await harness.runtimes.runWithRuntimeRetired(harness.scope, threadId, async () => {
        harness.database.transaction(() => {
          harness.database.prepare(`DELETE FROM submission_completion_observations
            WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND operation_id = ?`)
            .run(harness.scope.tenantId, harness.scope.principalId, threadId, original.operationId);
          current.completions.recordAccepted(harness.scope, threadId, {
            operationId: original.operationId, acceptedAt: original.acceptedAt,
            ...(original.backendCorrelation ? { backendCorrelation: original.backendCorrelation } : {}),
          });
        })();
      });
      expect(current.completions.get(harness.scope, threadId, original.operationId).assistantResult).toBeNull();
      expect(harness.database.prepare("SELECT count(*) AS count FROM notification_event_consumption").get()).toEqual({ count: 0 });
      observations.length = 0;
      current.enableObservation();
      const frames: string[] = [];
      const disconnect = notifications.subscribe(harness.scope, (frame) => frames.push(frame));
      const runtime = await harness.runtimes.acquire(harness.scope, threadId);
      try {
        await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
        await Promise.all(publications);
        expect(observations.length).toBeGreaterThan(0);
        expect(observations.every(({ provenance }) => provenance === "recovered")).toBe(true);
        expect(current.completions.get(harness.scope, threadId, original.operationId)).toMatchObject({
          applicationTurnId: original.applicationTurnId, completionOutcome: "completed",
          completionObservedAt: expect.any(Number), assistantResult: original.assistantResult,
        });
        expect(executor.mock.calls[0]?.[0].payload).toMatchObject({
          event: "turn.completed", turn: { id: original.applicationTurnId },
          assistantResult: { unclassified: original.assistantResult },
        });
        expect(voiceFrames(frames)).toEqual([]);
        expect(harness.database.prepare("SELECT count(*) AS count FROM notification_event_consumption").get()).toEqual({ count: 1 });
        const previousObservations = observations.length;
        await runtime.actor.replayAuthoritativeCompletions();
        await vi.waitFor(() => expect(observations.length).toBeGreaterThan(previousObservations));
        await Promise.all(publications);
        expect(executor).toHaveBeenCalledOnce();
        expect(voiceFrames(frames)).toEqual([]);

        const replies = new TurnReplySpeechService({
          inventory: harness.inventoryRepository, completions: current.completions, notifications,
        });
        expect(replies.latestReplyTurnId(harness.scope, threadId)).toBe(original.applicationTurnId);
        expect(replies.read(harness.scope, threadId, original.applicationTurnId!)).toEqual({
          assistantResult: { unclassified: original.assistantResult },
        });
        expect(executor).toHaveBeenCalledOnce();
        expect(voiceFrames(frames)).toEqual([]);
      } finally {
        runtime.release();
        disconnect();
      }
    } finally {
      await current.close();
    }
  });
});
