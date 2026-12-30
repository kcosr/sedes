import { BackendError } from "../../src/server/backends/contracts.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { defaultNotificationDelivery } from "../../src/shared/protocol/notification.js";
import type { TrustedToolInvocationContext } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import { NotificationRepository } from "../../src/server/db/repositories/notification-repository.js";
import { ThreadCompletionCallbackRepository } from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import { notificationTurnPolicy } from "../../src/server/db/repositories/notification-turn-policy.js";
import { TurnSummaryRepository } from "../../src/server/db/repositories/turn-summary-repository.js";
import { NotificationLifecycleObserver } from "../../src/server/domain/notification-lifecycle-observer.js";
import {
  NotificationService,
  type VoiceNotificationPublication,
} from "../../src/server/domain/notification-service.js";
import { ThreadNotificationRouter } from "../../src/server/domain/thread-notification-router.js";
import { TurnSummaryService } from "../../src/server/domain/turn-summary-service.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";

it.each([
  { connected: false, useOriginal: false },
  { connected: true, useOriginal: false },
  { connected: true, useOriginal: true },
  { connected: false, useOriginal: true },
])(
  "routes a live completion and publishes on its source (connected=$connected, useOriginal=$useOriginal)",
  async ({ connected, useOriginal }) => {
    let observer: NotificationLifecycleObserver<
      Promise<VoiceNotificationPublication | undefined>
    >;
    let sourceLease: { release(): void } | undefined;
    const h = await createInMemoryThreadRuntimeHarness({
      retentionMilliseconds: 60_000,
      persistDeliveryInputSnapshots: true,
      onObservedCompletion(scope, record, provenance, watermark, freshness) {
        void observer.completion(
          scope,
          record,
          provenance,
          watermark,
          freshness,
        );
      },
    });
    const repository = new NotificationRepository(h.database);
    const errors: string[] = [];
    const notifications = new NotificationService({
      repository,
      onError: (message) => errors.push(message),
      route: (scope, event, key, dispatch, revision) =>
        router
          .automatic(scope, event, key, dispatch, revision, null)
          .catch((error) => {
            errors.push(String(error));
            throw error;
          }),
      routedPolicy: (scope, threadId, turnId, correlations) =>
        notificationTurnPolicy(
          h.database,
          scope,
          threadId,
          turnId,
          h.actors.observeInputRuntime(scope, threadId, turnId),
          correlations,
        ),
    });
    let sourceReads = 0;
    const summaries = new TurnSummaryService(
      new TurnSummaryRepository(h.database, h.inventoryRepository),
      {
        async source(scope, threadId, turnId) {
          sourceReads++;
          h.inventoryRepository.getThread(scope, threadId);
          const runtime = await h.runtimes.acquire(scope, threadId);
          try {
            return await runtime.actor.readSummarySource(turnId);
          } finally {
            runtime.release();
          }
        },
        assertPublishEnabled: () => {},
        onChanged: () => {},
        canDeliverOriginalReading: notifications.canDeliverOriginalReading.bind(notifications),
        dispatchGeneration: (scope) =>
          repository.readDispatch(scope).generation,
        summaryVoiceCurrent: async (scope, threadId, turnId, revision) =>
          h.mutations.activity.summaryVoiceCurrent(scope, threadId, turnId, revision),
        onLiveSummary: (scope, summary) =>
          observer.summaryPublished(scope, summary),
        onError: (error) => errors.push(String(error)),
      },
    );
    const router = new ThreadNotificationRouter({
      notifications: repository,
      inventory: h.inventoryRepository,
      queue: h.queueRepository,
      lifecycle: h.lifecycle,
      mutations: h.mutations,
      summaries,
    });
    observer = new NotificationLifecycleObserver(
      h.inventoryRepository,
      (
        scope,
        event,
        key,
        provenance,
        result,
        _target,
        watermark,
        freshness,
        correlations,
        generation,
      ) =>
        notifications.emit(
          scope,
          event,
          key,
          provenance,
          result,
          undefined,
          watermark,
          freshness,
          correlations,
          generation,
        ),
    );
    const frames: string[] = [];
    const disconnect = connected
      ? notifications.subscribe(h.scope, (frame) => frames.push(frame), notifications.reserveVoiceStream(h.scope, randomUUID()))
      : undefined;
    const create = (title: string, initialText: string) =>
      h.lifecycle.createServerDraft(h.scope, {
        workspaceId: h.workspaceRecord.id,
        connectionProfileId: h.connection.id,
        title,
        initialText,
      });
    try {
      const recipient = (await create("Summarizer", "Preserve this draft"))
        .applicationThreadId;
      const source = await create("Source", "");
      await h.mutations.admitInput(h.scope, source.applicationThreadId, {
        mutationId: randomUUID(),
        text: "Establish the source runtime",
        origin: { clientId: randomUUID() },
        runningPolicy: { mode: "queue" },
      });
      await vi.waitFor(async () =>
        expect(
          (await h.mutations.inputContext(h.scope, source.applicationThreadId))
            .sourceTurnId,
        ).toBeTruthy(),
      );
      await vi.waitFor(() =>
        expect(
          h.actors.observeInputRuntime(h.scope, source.applicationThreadId)
            ?.settled,
        ).toBe(true),
      );
      sourceLease = await h.runtimes.acquire(
        h.scope,
        source.applicationThreadId,
      );
      const sourceId = source.applicationThreadId;
      const delivery = defaultNotificationDelivery();
      delivery["turn.completed"] = {
        script: false,
        voice: "none",
        sendToThread: true,
        sendToThreadMainOnly: true,
      };
      delivery["turn.summary_published"] = {
        script: false,
        voice: "speak",
        sendToThread: false,
        sendToThreadMainOnly: false,
      };
      notifications.update(h.scope, {
        enabled: true,
        recipientThreadId: recipient,
        allowRecipientVoice: false,
        defaultReplyView: "summary",
        scriptPath: "",
        arguments: [],
        timeoutSeconds: 10,
        assistantResultPhases: [],
        delivery,
        expectedRevision: 0,
      });
      let settled: (() => void) | undefined;
      const stageSpy = vi
        .spyOn(h.driver, "deliverScriptedAssistantStage")
        .mockImplementation((text, stage, deliver) => {
          if (text === "What changed?" && stage === "settled")
            settled = deliver;
          else deliver();
        });
      await h.mutations.admitInput(h.scope, sourceId, {
        mutationId: randomUUID(),
        text: "What changed?",
        origin: { clientId: randomUUID() },
        runningPolicy: { mode: "queue" },
      });
      await vi.waitFor(() => expect(settled).toBeTypeOf("function"), {
        timeout: 10_000,
      });
      stageSpy.mockRestore();
      settled!();
      await vi.waitFor(
        () =>
          expect(
            h.database
              .prepare("SELECT count(*) AS n FROM summary_delivery_receipts")
              .get(),
            errors.join("; "),
          ).toEqual({ n: 1 }),
        { timeout: 5000 },
      );
      await vi.waitFor(() =>
        expect(
          h.inventoryRepository.getThread(h.scope, recipient).thread
            .backingState,
        ).toBe("bound"),
      );
      const receipt = h.database
        .prepare(
          "SELECT source_turn_id AS turnId, delivery_id AS deliveryId FROM summary_delivery_receipts",
        )
        .get() as { turnId: string; deliveryId: string };
      const first = h.database
        .prepare(
          "SELECT initial_input_text AS text, notification_origin_json AS origin FROM conversation_creation_attempts WHERE application_thread_id=?",
        )
        .get(recipient) as { text: string; origin: string };
      expect(JSON.parse(first.text)).toMatchObject({
        event: "turn.completed",
        acceptsSummary: true,
        turnId: receipt.turnId,
        userMessage: { text: "What changed?" },
      });
      expect(JSON.parse(first.origin)).toMatchObject({
        deliveryId: receipt.deliveryId,
        allowRecipientVoice: false,
        automatic: true,
      });
      expect(
        h.database
          .prepare(
            "SELECT user_input_revision AS revision FROM application_threads WHERE id=?",
          )
          .get(recipient),
      ).toEqual({ revision: 0 });
      const ctx = (sourceThreadId: string) =>
        ({
          ...h.scope,
          subject: { kind: "thread_agent", sourceThreadId },
          abortSignal: new AbortController().signal,
        }) as TrustedToolInvocationContext;
      const request = {
        deliveryId: receipt.deliveryId,
        result: useOriginal ? { kind: "use_original" } : { kind: "summary", text: "The branch is ready." },
      };
      const readsBeforeDecision = sourceReads;
      await expect(summaries.publish(request, ctx(sourceId))).rejects.toThrow();
      const published = await summaries.publish(request, ctx(recipient));
      const { results } = summaries.readBodies(h.scope, sourceId, { turns: [{ turnId: receipt.turnId, revision: published.revision }] });
      expect(results[0]).toMatchObject(useOriginal
        ? { status: "stale", current: { revision: published.revision, available: false } }
        : { status: "found", text: "The branch is ready." });
      await summaries.publish(request, ctx(recipient));
      expect(sourceReads - readsBeforeDecision).toBe(useOriginal && connected ? 1 : 0);
      const voiceFrames = frames.filter(frame => frame.startsWith("event: notification\n"));
      expect(voiceFrames).toHaveLength(connected ? 1 : 0);
      if (connected) {
        const payload = JSON.parse(voiceFrames[0]!.split("\ndata: ")[1]!).payload;
        const selected = useOriginal ? JSON.parse(first.text).reply.text : "The branch is ready.";
        expect(selected.trim()).not.toBe("");
        expect(payload).toMatchObject({ event: "turn.summary_published", title: useOriginal ? "Reply ready" : "Summary ready",
          turn: { id: receipt.turnId }, summaryText: selected });
        expect(payload).not.toHaveProperty("decisionKind");
      }
      expect(errors).toEqual([]);
      const {
        revision,
        silenced: _,
        ...settings
      } = notifications.read(h.scope);
      delivery["turn.completed"].sendToThread = false;
      notifications.update(h.scope, {
        ...settings,
        delivery,
        expectedRevision: revision,
      });
      await expect(
        router.manual(
          h.scope,
          sourceId,
          receipt.turnId,
          randomUUID(),
          randomUUID(),
        ),
      ).rejects.toThrow("recipient changed");
      const click = randomUUID();
      const manual = await router.manual(
        h.scope,
        sourceId,
        receipt.turnId,
        click,
        recipient,
      );
      expect(
        await router.manual(
          h.scope,
          sourceId,
          receipt.turnId,
          click,
          recipient,
        ),
      ).toEqual(manual);
      await expect(
        router.manual(
          h.scope,
          recipient,
          receipt.turnId,
          randomUUID(),
          recipient,
        ),
      ).rejects.toThrow("notify itself");
      expect(
        h.database
          .prepare("SELECT count(*) AS n FROM summary_delivery_receipts")
          .get(),
      ).toEqual({ n: 2 });
    } finally {
      sourceLease?.release();
      disconnect?.();
      await notifications.close();
      await h.close();
    }
  },
  30_000,
);

it("returns an agent result to the running caller while its user's next message stays queued", async () => {
  const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
  const { scope, mutations, queueRepository } = h;
  let release: (() => void) | undefined;
  const stage = vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((text, stage, deliver) => {
    if (stage === "settled" && text === "Check the change") release = deliver;
    else deliver();
  });
  try {
    const create = async (title: string) => (await h.lifecycle.createServerDraft(scope, {
      workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title, initialText: "",
    })).applicationThreadId;
    const caller = await create("Caller");
    const reviewer = await create("Reviewer");
    const request = (text: string) => ({
      mutationId: randomUUID(), text, origin: { clientId: randomUUID() }, runningPolicy: { mode: "queue" as const },
    });
    await mutations.admitInput(scope, caller, request("Check the change"));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"), { timeout: 10_000 });
    const turn = h.actors.observeInputRuntime(scope, caller)!.activeTurnId;
    h.inventoryRepository.setDeliveryPreference(scope, caller, { mode: "queue", expectedRevision: 0 });
    const later = request("Run release checks afterwards");
    await expect(mutations.admitInput(scope, caller, later)).resolves.toMatchObject({ admittedMode: "queue" });
    const mutationId = randomUUID();
    const send = () => mutations.sendDirect(scope, {
      initiator: { kind: "thread_agent", sourceThreadId: caller, sourceWorkspaceId: h.workspaceRecord.id },
      targetThreadId: reviewer, message: "Review the change", mutationId, callback: true,
    });
    const delegated = await send();
    if (delegated.status !== "delivery_accepted" || !delegated.callbackId) throw new Error("Missing completion callback");
    const id = delegated.callbackId;
    await vi.waitFor(() => expect(queueRepository.get(scope, caller, id)).toMatchObject({
      completionCallbackId: id, state: "accepted", resolvedDeliveryMode: "steer",
      resolvedSteerTarget: { kind: "turn", turnId: turn },
      inputOrigin: { kind: "agent_result", sourceThreadId: reviewer },
    }), { timeout: 10_000 });
    expect(await send()).toEqual(delegated);
    expect(queueRepository.list(scope, caller)).toMatchObject([
      { mutationId: later.mutationId, text: later.text, state: "pending", resolvedDeliveryMode: "queue" },
      { id, state: "accepted" },
    ]);
  } finally {
    stage.mockRestore();
    release?.();
    await h.close();
  }
}, 30_000);

it("steers the busy recipient under its saved preference and reserves queue room after eight progress notices", async () => {
  const h = await createInMemoryThreadRuntimeHarness({
    retentionMilliseconds: 60_000,
    persistDeliveryInputSnapshots: true,
  });
  const releases: (() => void)[] = [];
  try {
    const repository = new NotificationRepository(h.database);
    const receipts = new TurnSummaryRepository(
      h.database,
      h.inventoryRepository,
    );
    const router = new ThreadNotificationRouter({
      notifications: repository,
      inventory: h.inventoryRepository,
      queue: h.queueRepository,
      lifecycle: h.lifecycle,
      mutations: h.mutations,
      summaries: {
        recordDelivery: receipts.recordDelivery.bind(receipts),
        existingDelivery: receipts.existingDelivery.bind(receipts),
        readSource: async () => {
          throw new Error(
            "Nonterminal notification attempted to read history.",
          );
        },
      },
    });
    const create = (title: string) =>
      h.lifecycle.createServerDraft(h.scope, {
        workspaceId: h.workspaceRecord.id,
        connectionProfileId: h.connection.id,
        title,
        initialText: "",
      });
    const recipient = (await create("Router")).applicationThreadId;
    const source = (await create("Source")).applicationThreadId;
    vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation(
      (_text, stage, deliver) => {
        if (stage === "settled") releases.push(deliver);
        else deliver();
      },
    );
    await h.mutations.admitInput(h.scope, recipient, {
      mutationId: randomUUID(),
      origin: { clientId: randomUUID() },
      text: "A human starts this turn",
      runningPolicy: { mode: "queue" },
    });
    await vi.waitFor(
      async () =>
        expect(
          (await h.mutations.inputContext(h.scope, recipient)).steer
            .availability,
        ).toBe("available"),
      { timeout: 15_000 },
    );
    const update = {
      enabled: true,
      recipientThreadId: recipient,
      allowRecipientVoice: false,
      defaultReplyView: "full" as const,
      scriptPath: "",
      arguments: [],
      timeoutSeconds: 20,
      assistantResultPhases: [],
      delivery: defaultNotificationDelivery(),
      expectedRevision: 0,
    };
    update.delivery["turn.progress"].sendToThread = true;
    update.delivery["question.requested"].sendToThread = true;
    repository.update(h.scope, update, Date.now());
    const dispatch = repository.readDispatch(h.scope);
    const progress = (i: number) =>
      router.automatic(
        h.scope,
        {
          event: "turn.progress",
          occurredAt: new Date().toISOString(),
          thread: { id: source, title: "Source" },
          turn: { id: "source-turn" },
          title: "Turn progress",
          message: "Source",
          progress: {
            phase: "provisional",
            itemId: "p" + i,
            text: "Update " + i,
          },
        },
        "progress-" + i,
        dispatch,
        0,
        null,
      );
    const humanTurnId = h.actors.observeInputRuntime(
      h.scope,
      recipient,
    )?.activeTurnId;
    const send = (mutationId: string) => h.mutations.sendDirect(h.scope, {
      initiator: { kind: "thread_agent", sourceThreadId: source, sourceWorkspaceId: h.workspaceRecord.id },
      targetThreadId: recipient, message: "Please review this.", mutationId, callback: false,
    });
    h.inventoryRepository.setDeliveryPreference(h.scope, recipient, { mode: "queue", expectedRevision: 0 });
    const followUp = randomUUID();
    await expect(send(followUp)).resolves.toMatchObject({ deliveryMode: "queue" });
    h.inventoryRepository.setDeliveryPreference(h.scope, recipient, { mode: "steer", expectedRevision: 1 });
    await expect(send(followUp)).resolves.toMatchObject({ deliveryMode: "queue" });
    await progress(0);
    const first = h.database
      .prepare(
        "SELECT id, mutation_id AS mutationId, resolved_delivery_mode AS mode FROM queued_inputs WHERE application_thread_id=? AND input_origin_json IS NOT NULL",
      )
      .get(recipient) as { id: string; mutationId: string; mode: string };
    expect(first.mode).toBe("steer");
    await vi.waitFor(() => {
      const item = h.queueRepository.get(h.scope, recipient, first.id);
      expect(item.state).toMatch(/accepted|dispatching/);
      if (item.state === "dispatching")
        expect(item.reconciliationToken).toBeTruthy();
    });
    const active = h.actors.observeInputRuntime(h.scope, recipient)!;
    expect(
      notificationTurnPolicy(
        h.database,
        h.scope,
        recipient,
        active.activeTurnId,
        active,
      ),
    ).toEqual({ routed: true, quiet: active.activeTurnId !== humanTurnId });
    const correction = randomUUID();
    await expect(send(correction)).resolves.toMatchObject({ deliveryMode: "steer" });
    await vi.waitFor(() => expect(h.queueRepository.findByMutationId(h.scope, recipient, correction))
      .toMatchObject({ state: "accepted", inputOrigin: {kind: "agent_message", sourceThreadId: source} }));
    expect(h.queueRepository.findByMutationId(h.scope, recipient, followUp))
      .toMatchObject({ state: "pending", resolvedDeliveryMode: "queue" });
    h.inventoryRepository.setDeliveryPreference(h.scope, recipient, {
      mode: "queue",
      expectedRevision: 2,
    });
    const outstanding = () =>
      (
        h.database
          .prepare(
            "SELECT count(*) AS n FROM queued_inputs WHERE application_thread_id=? AND input_origin_json IS NOT NULL AND state IN ('pending','retry_wait','dispatching','uncertain')",
          )
          .get(recipient) as { n: number }
      ).n;
    for (let n = 1; outstanding() < 8 && n <= 9; n++) await progress(n);
    expect(outstanding()).toBe(8);
    await expect(progress(10)).rejects.toThrow("queue is full");
    await router.automatic(
      h.scope,
      {
        event: "question.requested",
        title: "Nonblocking questions",
        message: "Source",
        occurredAt: new Date().toISOString(),
        thread: { id: source, title: "Source" },
        question: { id: "q", questionCount: 1 },
      },
      "q",
      dispatch,
      null,
      null,
    );
    expect(outstanding()).toBe(9);
    expect(
      receipts.existingDelivery(h.scope, first.mutationId),
    ).toBeUndefined();
    expect(
      h.database
        .prepare(
          "SELECT user_input_revision AS revision FROM application_threads WHERE id=?",
        )
        .get(recipient),
    ).toEqual({ revision: 1 });
  } finally {
    vi.restoreAllMocks();
    for (const release of releases) release();
    await h.close();
  }
}, 30_000);

it("replays the actual first-send outcome and keeps prior grant authority after definitive abort", async () => {
  const h = await createInMemoryThreadRuntimeHarness({
    retentionMilliseconds: 60_000,
    persistDeliveryInputSnapshots: true,
  });
  try {
    const notifications = new NotificationRepository(h.database);
    const receipts = new TurnSummaryRepository(
      h.database,
      h.inventoryRepository,
    );
    const summaries = {
      readSource: async (
        scope: typeof h.scope,
        threadId: string,
        turnId: string,
      ) => {
        const lease = await h.runtimes.acquire(scope, threadId);
        try {
          return await lease.actor.readSummarySource(turnId);
        } finally {
          lease.release();
        }
      },
      existingDelivery: receipts.existingDelivery.bind(receipts),
      recordDelivery: receipts.recordDelivery.bind(receipts),
    };
    const router = () =>
      new ThreadNotificationRouter({
        notifications,
        summaries,
        inventory: h.inventoryRepository,
        lifecycle: h.lifecycle,
        queue: h.queueRepository,
        mutations: h.mutations,
      });
    const create = async (title: string) =>
      (
        await h.lifecycle.createServerDraft(h.scope, {
          workspaceId: h.workspaceRecord.id,
          connectionProfileId: h.connection.id,
          title,
          initialText: "",
        })
      ).applicationThreadId;
    const select = (recipientThreadId: string) => {
      const { revision, silenced: _, ...config } = notifications.read(h.scope);
      notifications.update(
        h.scope,
        { ...config, recipientThreadId, expectedRevision: revision },
        Date.now(),
      );
    };
    const source = await create("Source");
    await h.mutations.admitInput(h.scope, source, {
      mutationId: randomUUID(),
      text: "Summarize this message",
      origin: { clientId: randomUUID() },
      runningPolicy: { mode: "queue" },
    });
    await vi.waitFor(() =>
      expect(h.actors.observeInputRuntime(h.scope, source)).toMatchObject({
        settled: true,
        sourceTurnStatus: "completed",
      }),
      {timeout: 10_000},
    );
    const turn = h.actors.observeInputRuntime(h.scope, source)!.sourceTurnId!;
    const prior = await create("Working recipient");
    select(prior);
    const previous = await router().manual(
      h.scope,
      source,
      turn,
      randomUUID(),
      prior,
    );
    const rejected = await create("Unavailable recipient");
    select(rejected);
    const click = randomUUID();
    const unknownCreate = new BackendError({
      category: "submission_unknown", retryable: true, crossedSubmissionBoundary: true, safeMessage: "Create is unconfirmed.",
    });
    const createFail = vi.spyOn(h.driver, "create")
      .mockRejectedValueOnce(unknownCreate)
      .mockRejectedValueOnce(unknownCreate)
      .mockRejectedValueOnce(new BackendError({
        category: "rejected",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "Rejected before creation.",
      }));
    const retryRejected = () => router().manual(h.scope, source, turn, click, rejected);
    await expect(retryRejected()).rejects.toMatchObject({code: "operation_outcome_uncertain"});
    const snapshots = vi.spyOn(h.mutations.input, "publishThreadSnapshot");
    const inventoryEvents = vi.spyOn(h.mutations.input, "onThreadChanged");
    const publications = () => [snapshots, inventoryEvents].map(spy => spy.mock.calls.filter(([, id]) => id === rejected).length);
    await expect(retryRejected()).rejects.toMatchObject({code: "operation_outcome_uncertain"});
    await vi.waitFor(() => expect(publications()).toEqual([1, 1]), {timeout: 10_000});
    await expect(
      router().manual(h.scope, source, turn, click, rejected),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    await vi.waitFor(() => expect(publications()).toEqual([2, 2]), {timeout: 10_000});
    await expect(
      router().manual(h.scope, source, turn, click, rejected),
    ).rejects.toThrow("was not sent");
    expect(publications()).toEqual([2, 2]);
    expect(createFail).toHaveBeenCalledTimes(3);
    createFail.mockRestore();
    expect(
      receipts.publish(
        h.scope,
        prior,
        {
          deliveryId: previous.deliveryId,
          result: { kind: "summary", text: "Previous recipient’s answer" },
        },
        () => {},
      ).summary.available,
    ).toBe(true);

    const uncertain = await create("Recovering recipient");
    select(uncertain);
    const uncertainClick = randomUUID();
    const unknown = vi.spyOn(h.driver, "create").mockRejectedValue(
      new BackendError({
        category: "submission_unknown",
        retryable: true,
        crossedSubmissionBoundary: true,
        safeMessage: "Creation not confirmed.",
      }),
    );
    await expect(
      router().manual(h.scope, source, turn, uncertainClick, uncertain),
    ).rejects.toMatchObject({ code: "operation_outcome_uncertain" });
    await expect(
      router().manual(h.scope, source, turn, uncertainClick, uncertain),
    ).rejects.toMatchObject({ code: "operation_outcome_uncertain" });
    expect(
      new Set(unknown.mock.calls.map(([input]) => input.applicationOperationId))
        .size,
    ).toBe(1);
    unknown.mockRestore();
    select(prior);
    const recovering = vi.spyOn(h.lifecycle, "recoverFirstSend");
    const createRecipient = h.driver.create.bind(h.driver);
    let releaseCreate!: () => void;
    const gate = new Promise<void>(resolve => { releaseCreate = resolve; });
    const providerCreate = vi.spyOn(h.driver, "create").mockImplementationOnce(async input => {
      await gate;
      return createRecipient(input);
    });
    const retry = () => router().manual(h.scope, source, turn, uncertainClick, uncertain);
    const first = retry();
    await vi.waitFor(() => expect(providerCreate).toHaveBeenCalledTimes(1), {timeout: 10_000});
    const duplicate = retry();
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(recovering).toHaveBeenCalledTimes(1);
    } finally { releaseCreate(); }
    const [accepted, replayed] = await Promise.all([first, duplicate]);
    expect(replayed).toEqual(accepted);
    expect(accepted.recipientThreadId).toBe(uncertain);
    await vi.waitFor(() => expect(h.actors.observeInputRuntime(h.scope, uncertain)).toMatchObject({
      settled: true, sourceTurnStatus: "completed",
    }), {timeout: 10_000});
    expect(await retry()).toEqual(accepted);
    expect(recovering).toHaveBeenCalledTimes(1);
    expect(providerCreate).toHaveBeenCalledTimes(1);
    expect(accepted.deliveryMode).toBe("submit");
    expect(
      receipts.existingDelivery(h.scope, accepted.deliveryId)?.operationId,
    ).toBe(accepted.deliveryId);
    const attempts = h.database
      .prepare(
        "SELECT count(*) AS n FROM conversation_creation_attempts WHERE application_thread_id=?",
      )
      .get(uncertain);
    expect(attempts).toEqual({ n: 1 });
  } finally {
    vi.restoreAllMocks();
    await h.close();
  }
}, 30_000);

it.each(["reconcile", "observe"] as const)("replays a retained first-send actor after late %s proves acceptance", async proof => {
  const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
  try {
    const draft = async (title: string) => (await h.lifecycle.createServerDraft(h.scope, {
      workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title, initialText: "",
    })).applicationThreadId;
    const caller = await draft("Caller");
    const recipient = await draft("Recipient");
    const mutationId = randomUUID();
    const attach = h.driver.attach.bind(h.driver);
    const attachments = vi.spyOn(h.driver, "attach").mockImplementationOnce(async input => {
      const handle = await attach(input);
      const submit = handle.submit.bind(handle);
      vi.spyOn(handle, "submit").mockImplementationOnce(async input => {
        await submit(input);
        throw new BackendError({ category: "submission_unknown", retryable: true,
          crossedSubmissionBoundary: true, safeMessage: "First acknowledgment lost." });
      });
      return handle;
    });
    const delayAdmission = vi.spyOn(h.lifecycle, "observeAuthoritativeSubmission").mockResolvedValue(false);
    const completion = vi.spyOn(h.queueDispatcher, "onAuthoritativeCompletion");
    const send = () => h.mutations.sendDirect(h.scope, {
      initiator: { kind: "thread_agent", sourceThreadId: caller, sourceWorkspaceId: h.workspaceRecord.id },
      targetThreadId: recipient, message: "Report the outcome.", mutationId, callback: true,
    });
    const pending = await send();
    if (pending.status !== "recovery_required" || !pending.callbackId) throw new Error("Expected an uncertain first send with callback.");
    await vi.waitFor(() => expect(completion.mock.calls.some(([, id, event]) =>
      id === recipient && event.backendCorrelation === mutationId)).toBe(true), { timeout: 10_000 });
    await Promise.all(completion.mock.results.map(result => result.value));
    const callbacks = new ThreadCompletionCallbackRepository(h.database);
    expect(callbacks.listReadyForMaterialization(h.scope)).toEqual([]);
    delayAdmission.mockRestore();
    if (proof === "observe") await h.mutations.observeAuthoritativeSubmission(h.scope, recipient, mutationId);
    else expect(await send()).toMatchObject({ status: "delivery_accepted" });
    await vi.waitFor(() => expect(callbacks.listReadyForMaterialization(h.scope)).toMatchObject([{
      callback: { id: pending.callbackId, targetOperationId: mutationId }, outcome: "completed",
      result: { text: expect.stringContaining("Report the outcome.") },
    }]), { timeout: 2000 });
    const observations = completion.mock.calls.length;
    expect(await send()).toMatchObject({ status: "delivery_accepted", callbackId: pending.callbackId });
    expect(completion.mock.calls).toHaveLength(observations);
    expect(attachments).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await h.close(); }
}, 30_000);

it("observes a resumed agent first send without a client and makes its original completion callback ready", async () => {
  const h = await createInMemoryThreadRuntimeHarness({retentionMilliseconds: 60_000});
  try {
    const draft = async (title: string) => (await h.lifecycle.createServerDraft(h.scope, {
      workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title, initialText: "",
    })).applicationThreadId;
    const caller = await draft("Calling agent");
    const recipient = await draft("Unopened recipient");
    const mutationId = randomUUID();
    const send = () => h.mutations.sendDirect(h.scope, {
      initiator: {kind: "thread_agent", sourceThreadId: caller, sourceWorkspaceId: h.workspaceRecord.id},
      targetThreadId: recipient, message: "Report the outcome.", mutationId, callback: true,
    });
    vi.spyOn(h.driver, "create").mockRejectedValueOnce(new BackendError({
      category: "submission_unknown", retryable: true, crossedSubmissionBoundary: true, safeMessage: "No reply from create.",
    }));
    const pending = await send();
    if (pending.status !== "recovery_required" || !pending.callbackId) throw new Error("expected recoverable first send with callback");
    expect(pending).not.toHaveProperty("deliveryMode");
    expect(h.actors.observeInputRuntime(h.scope, recipient)).toBeUndefined();
    const resumed = await send();
    expect(resumed).toMatchObject({status: "delivery_accepted", deliveryMode: "submit", operationId: mutationId, callbackId: pending.callbackId});
    const callbacks = new ThreadCompletionCallbackRepository(h.database);
    await vi.waitFor(() => expect(callbacks.listReadyForMaterialization(h.scope)).toMatchObject([{
      callback: {id: pending.callbackId, callerThreadId: caller, targetThreadId: recipient, targetOperationId: mutationId},
      outcome: "completed",
    }]), {timeout: 10_000});
    const recover = vi.spyOn(h.lifecycle, "recoverFirstSend");
    const publications = vi.spyOn(h.mutations.input, "publishThreadSnapshot");
    expect(await send()).toEqual(resumed);
    expect(publications).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();

    const withdrawnRecipient = await draft("Withdrawn recipient");
    const withdrawnId = randomUUID();
    const withdrawnSend = () => h.mutations.sendDirect(h.scope, {
      initiator: {kind: "thread_agent", sourceThreadId: caller, sourceWorkspaceId: h.workspaceRecord.id},
      targetThreadId: withdrawnRecipient, message: "One attempt.", mutationId: withdrawnId,
    });
    vi.spyOn(h.driver, "create").mockRejectedValueOnce(new BackendError({
      category: "submission_unknown", retryable: true, crossedSubmissionBoundary: true, safeMessage: "Create still unknown.",
    })).mockRejectedValueOnce(new BackendError({
      category: "rejected", retryable: false, crossedSubmissionBoundary: false, safeMessage: "Rejected before creation.",
    }));
    expect(await withdrawnSend()).toMatchObject({status: "recovery_required"});
    const publicationCount = () => publications.mock.calls.filter(([, id]) => id === withdrawnRecipient).length;
    await vi.waitFor(() => expect(publicationCount()).toBe(1), {timeout: 10_000});
    const aborted = await withdrawnSend();
    expect(aborted).toEqual({status: "aborted", operationId: withdrawnId});
    await vi.waitFor(() => expect(publicationCount()).toBe(2), {timeout: 10_000});
    recover.mockClear();
    expect(await withdrawnSend()).toEqual(aborted);
    expect(publicationCount()).toBe(2);
    expect(recover).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    await h.close();
  }
}, 30_000);
