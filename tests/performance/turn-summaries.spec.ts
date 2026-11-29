import { Buffer } from "node:buffer";
import path from "node:path";
import Database from "better-sqlite3";
import { normalizedThreadSnapshotSchema } from "../../src/shared/protocol/conversation.js";
import { notificationSettingsSchema } from "../../src/shared/protocol/notification.js";
import { summarySourceDigest } from "../../src/server/conversations/turn-summary-source.js";
import { test, expect } from "../e2e/fixtures";
import { createDraftThread, fillAndPersistDraft, openSedesWorkspace, sendCurrentDraft } from "../e2e/helpers";
import { loadE2ERunContext } from "../e2e/run-context";

test.use({ trace: "off", video: "off", screenshot: "off" });

interface Sample {
  name: string;
  firstSseMs: number;
  firstDisplayMs: number;
  allDisplayedMs: number;
  summaryRequests: number;
  summaryResponseBytes: number;
  checkpointJsonBytes: number;
  replayEventJsonBytes: number;
  retainedStoreBytes: number;
}

test("cold and retained display of ten turn summaries", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => localStorage.setItem("sedes-diagnostics-thread-load", "true"));
  // A tall viewport keeps all ten turns visible on identical hardware and fixture data.
  await page.setViewportSize({ width: 1440, height: 6000 });
  await openSedesWorkspace(page);
  const control = await createDraftThread(page, "Summary measurement control");
  const source = await createDraftThread(page, "Summary measurement source");
  const threadId = source.split("/").at(-1)!;
  const api = `/api/threads/${threadId}`;
  for (let i = 0; i < 10; ++i) {
    // A two-step scripted response has one user item and one short final reply.
    await fillAndPersistDraft(page, "Measure turn throughput");
    await sendCurrentDraft(page);
    await expect(page.locator('.conversation-turn[data-turn-status="completed"]')).toHaveCount(i + 1, { timeout: 10_000 });
  }

  const snapshot = normalizedThreadSnapshotSchema.parse(await (await page.request.get(`${api}?activityDetail=full`)).json());
  const { csrfToken } = await (await page.request.get("/api/application/session")).json();
  const connection = await page.context().newCDPSession(page);
  await connection.send("Network.enable");
  const streamRequests = new Map<string, { path: string; epochOffset: number }>();
  const samples: Sample[] = [];
  let active: Sample | undefined;
  let activeApi = "";
  let firstSseEpoch = 0;
  let live = false;
  let responseBytes: Promise<number>[] = [];
  connection.on("Network.requestWillBeSent", ({ requestId, request, timestamp, wallTime }) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/events")) streamRequests.set(requestId, { path, epochOffset: wallTime - timestamp });
  });
  connection.on("Network.eventSourceMessageReceived", ({ requestId, eventName, data, timestamp }) => {
    const stream = streamRequests.get(requestId);
    if (!active || stream?.path !== `${activeApi}/events`) return;
    if (eventName === "thread-checkpoint" || (eventName === "thread" && JSON.parse(data).event.type === "snapshot")) {
      active.checkpointJsonBytes += Buffer.byteLength(data);
    } else if (eventName === "thread") {
      active.replayEventJsonBytes += Buffer.byteLength(data);
    } else if (eventName === "thread-live") {
      live = true;
    } else {
      return;
    }
    firstSseEpoch ||= (timestamp + stream.epochOffset) * 1000;
  });
  page.on("request", request => {
    if (active && new URL(request.url()).pathname.startsWith(`${activeApi}/turn-summaries/`)) active.summaryRequests++;
  });
  page.on("response", response => {
    if (active && new URL(response.url()).pathname.startsWith(`${activeApi}/turn-summaries/`)) {
      responseBytes.push(response.body().then(body => body.byteLength));
    }
  });

  const nav = (target: string) => page.getByTestId("desktop-sidebar").getByRole("button", {
    name: target === source ? /Pi SDK Summary measurement source/ : /Pi SDK Summary measurement control/,
  });
  async function measure(name: string, view: "empty" | "original" | "summary", cold: boolean, hasSummaries: boolean) {
    const target = view === "empty" ? control : source;
    const other = target === source ? control : source;
    if (cold) await page.goto(other);
    await expect(page).toHaveURL(new RegExp(other + "$"));
    await expect(nav(target)).toBeVisible();
    activeApi = `/api/threads/${target.split("/").at(-1)}`;
    firstSseEpoch = 0;
    live = false;
    responseBytes = [];
    const sample = { name, firstSseMs: 0, firstDisplayMs: 0, allDisplayedMs: 0, summaryRequests: 0,
      summaryResponseBytes: 0, checkpointJsonBytes: 0, replayEventJsonBytes: 0, retainedStoreBytes: 0 };
    active = sample;
    const times = await nav(target).evaluate(async (node, { target, view }) => {
      const start = performance.now();
      const startEpoch = performance.timeOrigin + start;
      const selector = view === "summary" ? ".turn-summary-copy" : view === "empty" ? ".empty-transcript" :
        '.conversation-turn:not([data-summary-hydrating]) [data-item-kind="assistant_message"]';
      let first = 0;
      (node as HTMLElement).click();
      return new Promise<{ startEpoch: number; first: number; all: number }>((resolve, reject) => {
        const inspect = () => {
          const rows = document.querySelectorAll(selector);
          if (location.pathname === target && rows.length) {
            first ||= performance.now() - start;
            if (rows.length === (view === "empty" ? 1 : 10)) {
              resolve({ startEpoch, first, all: performance.now() - start });
              return;
            }
          }
          if (performance.now() - start > 10_000) {
            reject(new Error(`Measured ${rows.length} rows for ${view} on ${location.pathname}`));
            return;
          }
          requestAnimationFrame(inspect);
        };
        requestAnimationFrame(inspect);
      });
    }, { target, view });
    await expect.poll(() => live, { message: "source thread SSE handshake" }).toBe(true);
    if (cold) expect(sample.checkpointJsonBytes).toBeGreaterThan(0);
    if (hasSummaries && view === "original") await expect(page.getByRole("button", { name: "Show summary", exact: true })).toHaveCount(10);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    sample.firstDisplayMs = Math.round(times.first);
    sample.allDisplayedMs = Math.round(times.all);
    sample.firstSseMs = Math.round(firstSseEpoch - times.startEpoch);
    expect(responseBytes).toHaveLength(sample.summaryRequests);
    sample.summaryResponseBytes = (await Promise.all(responseBytes)).reduce((sum, bytes) => sum + bytes, 0);
    active = undefined;
    // Read the same retained byte count that the inactive thread store uses for eviction.
    const cached = page.waitForEvent("console", message => message.text().includes("thread_load:thread_store_cached"));
    await nav(other).click();
    const diagnostic = await (await cached).args()[1]!.jsonValue() as { details: { bytes: number; itemCount: number } };
    expect(diagnostic.details.itemCount).toBe(view === "empty" ? 0 : Object.keys(snapshot.itemsById).length);
    sample.retainedStoreBytes = diagnostic.details.bytes;
    samples.push(sample);
  }

  await measure("empty thread, cold Full", "empty", true, false);
  await measure("no summaries, cold Full", "original", true, false);
  // Seed historical rows only in this coordinator's disposable SQLite fixture.
  // The browser E2E suite covers publication through the real notification receipt.
  const { stateDirectory } = loadE2ERunContext();
  const db = new Database(path.join(stateDirectory, "overlay.sqlite"), { fileMustExist: true });
  try {
    const insert = db.prepare(`INSERT INTO turn_summaries
      (tenant_id, principal_id, thread_id, turn_id, source_digest, origin, revision, summary_text)
      SELECT tenant_id, principal_id, thread_id, ?, ?, 'automatic', 1, ?
      FROM thread_principal_state WHERE thread_id = ?`);
    db.transaction(() => {
      for (const turn of Object.values(snapshot.turnsById)) {
        const digest = summarySourceDigest(turn, snapshot.itemsById);
        expect(digest).toBeDefined();
        expect(insert.run(turn.id, digest, `Saved summary of ${turn.id}.`, threadId).changes).toBe(1);
      }
    })();
  } finally {
    db.close();
  }
  await expect(await page.request.post(`/__e2e/threads/${threadId}/publish-authoritative-replacement`)).toBeOK();
  await measure("ten summaries, cold Full", "original", true, true);
  const settings = notificationSettingsSchema.parse(await (await page.request.get("/api/application/notifications")).json());
  const { revision, silenced: _silenced, ...saved } = settings;
  await expect(await page.request.put("/api/application/notifications", {
    headers: { "X-CSRF-Token": csrfToken }, data: { ...saved, expectedRevision: revision, defaultReplyView: "summary" },
  })).toBeOK();
  await measure("ten summaries, cold Summary", "summary", true, true);
  await measure("ten summaries, warm Summary", "summary", false, true);
  await connection.detach();
  await testInfo.attach("turn-summary-measurements.json", { body: JSON.stringify(samples, null, 2), contentType: "application/json" });
  console.log(JSON.stringify(samples));
});
