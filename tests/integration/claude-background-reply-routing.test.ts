import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TurnSummaryService } from "../../src/server/domain/turn-summary-service.js";
import { notificationSourceId, turnNotificationKey } from "../../src/server/domain/notification-identity.js";
import { notificationSettingsSchema } from "../../src/shared/protocol/notification.js";
import {
  BACKGROUND_FINISH_SECOND, BACKGROUND_LAUNCH, BACKGROUND_QUEUE_BOTH, BACKGROUND_RELEASE,
  BACKGROUND_REPLIES, BACKGROUND_START_SECOND, BACKGROUND_STATUS, BACKGROUND_STEER, BACKGROUND_STEER_FIRST,
} from "../support/outbound-claude-sdk-fixture.js";
import { cleanups, OutboundFixture, runOutboundCleanups } from "../support/outbound-production-fixture.js";

afterEach(runOutboundCleanups, 60_000);

it.skipIf(process.platform !== "linux" && process.platform !== "darwin").each([
  "second notice during the first reply",
  "both notices before the first reply",
  "both notices before a Steer takes over the first reply",
] as const)(
  "delivers and summarizes submitted and background replies with every client closed (%s)",
  async order => {
    const fixture = await OutboundFixture.create("offline");
    cleanups.push(() => fixture.close());
    await fixture.startBusyHost("outbound", true);
    const targetId = await fixture.addClaudeBackend();
    const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace,
      environmentId: fixture.environmentId, project: { kind: "new", name: "Reviews" } }) as { id: string };
    const recipient = await fixture.createThread(workspace.id, targetId, "Summarizer");
    const source = await fixture.createThread(workspace.id, targetId, "Two background reviews");
    await fixture.waitFor(async () => (await fixture.thread(recipient)).agentTools.runtimeAvailability.availability === "available");
    const { agentTools } = await fixture.thread(recipient);
    await fixture.json(`/api/threads/${recipient}/operations`, "POST", {
      kind: "set_agent_tool_policy", mutationId: randomUUID(), expectedPolicyRevision: agentTools.revision,
      enabled: true, enabledToolIds: ["turn.publish_summary"], presentation: { surface: "cli", mode: "progressive" },
      resourceScope: agentTools.resourceScope,
    });
    const { revision, silenced: _, ...settings } = notificationSettingsSchema.parse(await fixture.json("/api/application/notifications"));
    settings.delivery["turn.completed"].sendToThread = true;
    await fixture.json("/api/application/notifications", "PUT", { ...settings, expectedRevision: revision,
      enabled: true, recipientThreadId: recipient });

    const database = new Database(path.join(fixture.stateDirectory, "overlay.sqlite"), { readonly: true });
    cleanups.push(async () => { database.close(); });
    const summaries = () => database.prepare(`
      SELECT r.source_turn_id AS turnId, r.delivery_id AS deliveryId, s.summary_text AS summary,
        r.recipient_thread_id AS recipient, r.origin AS origin
      FROM summary_delivery_receipts r
      JOIN turn_summaries s ON s.tenant_id=r.tenant_id AND s.principal_id=r.principal_id
        AND s.thread_id=r.source_thread_id AND s.turn_id=r.source_turn_id AND s.published_delivery_id=r.delivery_id
      WHERE r.source_thread_id=? ORDER BY r.source_turn_id
    `).all(source) as { turnId: string; deliveryId: string; summary: string; recipient: string; origin: string }[];
    const submit = async (text: string, mode: "submit" | "steer" = "submit") => {
      const route = `/api/threads/${source}`;
      const before = await fixture.thread(source);
      await fixture.json(`${route}/draft`, "PUT", { text, contextExcerpts: [], attachmentIds: [],
        taskReferenceIds: [], expectedRevision: before.draft.revision });
      const current = await fixture.thread(source);
      expect(await fixture.json(`${route}/operations`, "POST", { kind: "deliver", mode, mutationId: randomUUID(),
        ...(mode === "steer" ? { steerTarget: { kind: "conversation" } } : {}),
        expectedThreadRevision: current.thread.threadRevision, expectedDraftRevision: current.draft.revision }))
        .toMatchObject(mode === "steer" ? { status: expect.stringMatching(/^delivery_(accepted|queued|pending_materialization)$/u), resolvedDeliveryMode: "steer" }
          : { status: expect.stringMatching(/^delivery_(accepted|queued)$/u) });
    };
    await submit(BACKGROUND_LAUNCH);
    await vi.waitFor(() => expect(summaries()).toHaveLength(1), { timeout: 20_000 });
    await submit(BACKGROUND_STATUS);
    await vi.waitFor(() => expect(summaries()).toHaveLength(2), { timeout: 20_000 });
    // In the incident, both submitted replies and their recipient turns had already finished.
    await vi.waitFor(() => expect(database.prepare(`SELECT count(*) AS count FROM submission_completion_observations
      WHERE application_thread_id=? AND completion_outcome='completed'`).get(recipient)).toEqual({ count: 2 }), { timeout: 20_000 });
    // No source, recipient, or voice SSE subscriptions exist during these wakes.
    expect(fixture.threadStreams.size).toBe(0);
    const release = (gate: string) => writeFile(path.join(fixture.workspace, gate), "");
    const steered = order === "both notices before a Steer takes over the first reply";
    if (order !== "second notice during the first reply") {
      if (steered) await release(BACKGROUND_STEER_FIRST);
      await release(BACKGROUND_QUEUE_BOTH);
      // Hold the real routing read for A. B's assistant output must already be in
      // the source projection when A is admitted, and B's result must still be pending.
      let resumeRead!: () => void;
      const pending = new Promise<void>(resolve => { resumeRead = resolve; });
      const readSource = TurnSummaryService.prototype.readSource;
      const read = vi.spyOn(TurnSummaryService.prototype, "readSource").mockImplementationOnce(async function(
        this: TurnSummaryService, ...args: Parameters<typeof readSource>
      ) {
        await pending;
        return readSource.call(this, ...args);
      });
      try {
        await release(BACKGROUND_RELEASE);
        if (steered) {
          await vi.waitFor(async () => expect((await fixture.thread(source)).runState).toBe("running"), { timeout: 20_000 });
          await submit(BACKGROUND_STEER, "steer");
        }
        await vi.waitFor(() => expect(read.mock.calls[0]?.[1]).toBe(source), { timeout: 20_000 });
        await release(BACKGROUND_START_SECOND);
        await vi.waitFor(async () => {
          const snapshot = await fixture.thread(source);
          expect(Object.values(snapshot.itemsById).some(item =>
            item.kind === "assistant_message" && item.markdown.text === BACKGROUND_REPLIES[3])).toBe(true);
        }, { timeout: 20_000 });
        resumeRead();
        // The first reply's source and summary are valid while the second is still streaming.
        await vi.waitFor(() => expect(summaries().map(row => row.summary)).toContain(`Summary of: ${BACKGROUND_REPLIES[2]}`),
          { timeout: 20_000 });
        await release(BACKGROUND_FINISH_SECOND);
      } finally {
        resumeRead();
        read.mockRestore();
      }
    } else {
      await release(BACKGROUND_RELEASE);
    }
    await vi.waitFor(() => expect(summaries()).toHaveLength(4), { timeout: 20_000 });

    const rows = summaries();
    const history = await fixture.thread(source);
    // A Steer takeover also retains the tool-only opening of the provider-started turn.
    const replyTurnIds = steered ? history.orderedTurnIds.filter(id => history.turnsById[id]!.orderedItemIds.some(itemId => {
      const item = history.itemsById[itemId];
      return item?.kind === "assistant_message" && BACKGROUND_REPLIES.some(reply => reply === item.markdown.text);
    })) : history.orderedTurnIds;
    expect(replyTurnIds.map(id => rows.find(row => row.turnId === id))).toEqual(BACKGROUND_REPLIES.map((reply, index) => ({
      turnId: replyTurnIds[index], deliveryId: expect.any(String), summary: `Summary of: ${reply}`, recipient, origin: "automatic",
    })));
    expect(new Set(rows.map(row => row.deliveryId)).size).toBe(4);
    const delivered = database.prepare(`
      SELECT text FROM queued_inputs WHERE application_thread_id=?
      UNION ALL SELECT initial_input_text AS text FROM conversation_creation_attempts WHERE application_thread_id=?
    `).all(recipient, recipient) as { text: string }[];
    const notices = delivered.map(({ text }) => JSON.parse(text));
    const submittedPrompts = steered ? [BACKGROUND_LAUNCH, BACKGROUND_STATUS, BACKGROUND_STEER] : [BACKGROUND_LAUNCH, BACKGROUND_STATUS];
    for (const [index, turnId] of replyTurnIds.entries()) {
      expect(notices.filter(notice => notice.turnId === turnId)).toMatchObject([{
        event: "turn.completed", sourceThreadId: source, acceptsSummary: true,
        userMessage: submittedPrompts[index] ? { text: submittedPrompts[index] } : null,
        reply: { text: BACKGROUND_REPLIES[index] },
      }]);
    }
    const claim = database.prepare("SELECT consumed_channels AS channels FROM notification_event_consumption WHERE event_key=?");
    expect(replyTurnIds.map(turnId => claim.get(notificationSourceId(turnNotificationKey(source, turnId)))))
      .toEqual(["all", "all", steered ? "all" : "recipient_only", "recipient_only"].map(channels => ({ channels })));
    expect(database.prepare("SELECT application_turn_id AS turnId FROM submission_completion_observations WHERE application_thread_id=? ORDER BY accepted_at")
      .all(source)).toEqual(replyTurnIds.slice(0, submittedPrompts.length).map(turnId => ({ turnId })));
    expect(database.prepare("SELECT source_thread_id AS source FROM summary_delivery_receipts").all())
      .toEqual(Array(4).fill({ source }));
    await fixture.openThreadEvents(source);
    await fixture.closeThreadEvents();
    await fixture.openThreadEvents(source);
    expect((await fixture.thread(source)).orderedTurnIds).toEqual(history.orderedTurnIds);
    expect(summaries()).toEqual(rows);
  }, 120_000,
);
