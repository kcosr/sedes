import { Buffer } from "node:buffer";
import path from "node:path";
import Database from "better-sqlite3";
import { normalizedThreadSnapshotSchema, type NormalizedThreadSnapshot } from "../../src/shared/protocol/conversation.js";
import { notificationSettingsSchema } from "../../src/shared/protocol/notification.js";
import { summarySourceDigest } from "../../src/server/conversations/turn-summary-source.js";
import { configureOverlayDatabaseConnection } from "../../src/server/db/database.js";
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

interface SummaryRequest {
  method: string;
  path: string;
  turns: Array<{ turnId: string; revision: number }>;
}

function expectBodyRequests(requests: readonly SummaryRequest[], api: string, turnIds: readonly string[], batchSizes: number[]) {
  expect(requests.map(request => request.turns.length)).toEqual(batchSizes);
  for (const request of requests) {
    expect(request.method).toBe("POST");
    expect(request.path).toBe(`${api}/turn-summaries/bodies`);
  }
  const turns = requests.flatMap(request => request.turns).sort((a, b) => a.turnId.localeCompare(b.turnId));
  expect(turns).toEqual([...turnIds].sort((a, b) => a.localeCompare(b)).map(turnId => ({ turnId, revision: 1 })));
}

// Copies of this spec can measure the previous protocol explicitly without requiring its browser to implement batching.
const observeLegacy = process.env.SEDES_MEASURE_LEGACY_TURN_SUMMARIES === "1";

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
  async function addTurns(start: number, end: number) {
    for (let i = start; i < end; ++i) {
      // A two-step scripted response has one user item and one short final reply.
      await fillAndPersistDraft(page, "Measure turn throughput");
      await sendCurrentDraft(page);
      await expect(page.locator('.conversation-turn[data-turn-status="completed"]')).toHaveCount(i + 1, { timeout: 10_000 });
    }
  }
  await addTurns(0, 10);

  const readSnapshot = async () => normalizedThreadSnapshotSchema.parse(await (await page.request.get(`${api}?activityDetail=full`)).json());
  const snapshot = await readSnapshot();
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
  const summaryRequests: SummaryRequest[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith(`${api}/turn-summaries/`) || (active && path.startsWith(`${activeApi}/turn-summaries/`))) {
      summaryRequests.push({ path, method: request.method(), turns: path.endsWith("/bodies") ? request.postDataJSON().turns : [] });
      if (active && path.startsWith(`${activeApi}/turn-summaries/`)) active.summaryRequests++;
    }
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
    const requestOffset = summaryRequests.length;
    active = sample;
    const times = await nav(target).evaluate(async (node, { target, view, checkFirstFrame }) => {
      const start = performance.now();
      const startEpoch = performance.timeOrigin + start;
      const selector = view === "summary" ? ".turn-summary-copy" : view === "empty" ? ".empty-transcript" :
        '.conversation-turn:not([data-summary-hydrating]) [data-item-kind="assistant_message"]';
      let first = 0;
      (node as HTMLElement).click();
      return new Promise<{ startEpoch: number; first: number; all: number }>((resolve, reject) => {
        const inspect = () => {
          if (checkFirstFrame && location.pathname === target &&
            document.querySelector('.conversation-turn [data-item-kind="assistant_message"]:not([data-question-disclosure])')) {
            reject(new Error("An original assistant reply mounted while opening in Summary view."));
            return;
          }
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
    }, { target, view, checkFirstFrame: !observeLegacy && view === "summary" });
    await expect.poll(() => live, { message: "source thread SSE handshake" }).toBe(true);
    if (cold) expect(sample.checkpointJsonBytes).toBeGreaterThan(0);
    if (hasSummaries && view === "original") await expect(page.getByRole("button", { name: "Show summary", exact: true })).toHaveCount(10);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    sample.firstDisplayMs = Math.round(times.first);
    sample.allDisplayedMs = Math.round(times.all);
    sample.firstSseMs = Math.round(firstSseEpoch - times.startEpoch);
    await expect.poll(() => responseBytes.length === sample.summaryRequests).toBe(true);
    sample.summaryResponseBytes = (await Promise.all(responseBytes)).reduce((sum, bytes) => sum + bytes, 0);
    active = undefined;
    // Read the same retained byte count that the inactive thread store uses for eviction.
    const cached = page.waitForEvent("console", message => message.text().includes("thread_load:thread_store_cached"));
    await nav(other).click();
    const diagnostic = await (await cached).args()[1]!.jsonValue() as { details: { bytes: number; itemCount: number } };
    expect(diagnostic.details.itemCount).toBe(view === "empty" ? 0 : Object.keys(snapshot.itemsById).length);
    sample.retainedStoreBytes = diagnostic.details.bytes;
    samples.push(sample);
    if (!observeLegacy) {
      const expectedIds = cold && view === "summary" ? snapshot.orderedTurnIds : [];
      expectBodyRequests(summaryRequests.slice(requestOffset), activeApi, expectedIds, expectedIds.length ? [10] : []);
    }
  }

  await measure("empty thread, cold Full", "empty", true, false);
  await measure("no summaries, cold Full", "original", true, false);
  async function seedHistoricalSummaries(source: NormalizedThreadSnapshot, ids: readonly string[]) {
    // Seed only this coordinator's disposable SQLite fixture. Browser E2E separately exercises real receipt publication.
    const { stateDirectory } = loadE2ERunContext();
    const db = new Database(path.join(stateDirectory, "overlay.sqlite"), { fileMustExist: true });
    try {
      configureOverlayDatabaseConnection(db);
      const insert = db.prepare(`INSERT INTO turn_summaries
        (tenant_id, principal_id, thread_id, turn_id, source_digest, origin, revision, summary_text)
        SELECT tenant_id, principal_id, thread_id, ?, ?, 'automatic', 1, ?
        FROM thread_principal_state WHERE thread_id = ?`);
      db.transaction(() => {
        for (const id of ids) {
          const digest = summarySourceDigest(source.turnsById[id]!, source.itemsById);
          expect(digest).toBeDefined();
          expect(insert.run(id, digest, `Saved summary of ${id}.`, threadId).changes).toBe(1);
        }
      })();
    } finally {
      db.close();
    }
    await expect(await page.request.post(`/__e2e/threads/${threadId}/publish-authoritative-replacement`)).toBeOK();
  }
  async function setDefaultView(defaultReplyView: "full" | "summary") {
    const settings = notificationSettingsSchema.parse(await (await page.request.get("/api/application/notifications")).json());
    const { revision, silenced: _silenced, ...saved } = settings;
    await expect(await page.request.put("/api/application/notifications", {
      headers: { "X-CSRF-Token": csrfToken }, data: { ...saved, expectedRevision: revision, defaultReplyView },
    })).toBeOK();
  }

  await seedHistoricalSummaries(snapshot, snapshot.orderedTurnIds);
  await measure("ten summaries, cold Full", "original", true, true);
  await setDefaultView("summary");
  await measure("ten summaries, cold Summary", "summary", true, true);
  await measure("ten summaries, warm Summary", "summary", false, true);
  await connection.detach();
  await testInfo.attach("turn-summary-measurements.json", { body: JSON.stringify(samples, null, 2), contentType: "application/json" });
  console.log(JSON.stringify(samples));
  if (observeLegacy) return;

  // Start the mixed viewport cold and in Full so every eligible body is uncached.
  await setDefaultView("full");
  await nav(source).click();
  await addTurns(10, 16);
  const larger = await readSnapshot();
  expect(larger.orderedTurnIds).toHaveLength(16);
  await seedHistoricalSummaries(larger, larger.orderedTurnIds.filter(id => !snapshot.turnsById[id]));
  await page.goto(control);
  await expect(nav(source)).toBeVisible();
  const offset = summaryRequests.length;
  await nav(source).click();
  const turns = page.locator(".conversation-turn");
  await expect(turns.getByRole("button", { name: "Show summary", exact: true })).toHaveCount(16);

  // Fix row height so exchanging short originals for short summaries preserves the measured intersection.
  await page.addStyleTag({ content: ".conversation-turn { min-height: 240px; }" });
  const viewport = page.getByRole("region", { name: "Messages", exact: true });
  await viewport.evaluate(element => {
    const rows = element.querySelectorAll(".conversation-turn");
    const first = rows[0]!.getBoundingClientRect();
    const fourteenth = rows[13]!.getBoundingClientRect();
    element.style.maxHeight = `${fourteenth.top - first.top + fourteenth.height / 2}px`;
  });
  // A reader scroll cancels the transcript's initial follow-to-bottom. A bare
  // scrollTop assignment can be overtaken while the row observers are updating.
  await viewport.hover();
  await page.mouse.wheel(0, -10_000);
  await expect.poll(() => viewport.evaluate(element => element.scrollTop)).toBe(0);
  const readVisibleIds = () => viewport.evaluate(async element => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const frame = element.getBoundingClientRect();
    return [...element.querySelectorAll<HTMLElement>(".conversation-turn")].filter(row => {
      const bounds = row.getBoundingClientRect();
      return bounds.top < frame.bottom && bounds.bottom > frame.top;
    }).map(row => row.dataset.turnId!);
  });
  const visibleIds = larger.orderedTurnIds.slice(0, 14);
  await expect.poll(readVisibleIds).toEqual(visibleIds);
  expectBodyRequests(summaryRequests.slice(offset), api, [], []);
  const selected = visibleIds.slice(0, 13);
  // Click in one browser task to create simultaneous demand via the actual row controls.
  await turns.evaluateAll((rows, ids) => {
    for (const row of rows as HTMLElement[]) {
      if (ids.includes(row.dataset.turnId!)) row.querySelector<HTMLButtonElement>(".turn-summary-toggle")!.click();
    }
  }, selected);
  await expect(page.locator(".turn-summary-copy")).toHaveCount(13);
  expectBodyRequests(summaryRequests.slice(offset), api, selected, [12, 1]);

  // Open cold with the saved Summary default and a two-row viewport. A middle turn is
  // outside both the initial top and live-edge positions until the reader scrolls to it.
  await setDefaultView("summary");
  await page.goto(control);
  await page.addStyleTag({ content: ".conversation-turn { min-height: 240px; } .message-viewport { max-height: 430px; }" });
  await expect(nav(source)).toBeVisible();
  const beforeOpen = summaryRequests.length;
  await nav(source).click();
  await expect(turns).toHaveCount(16);
  await expect.poll(async () => {
    const ids = await readVisibleIds();
    const displayed = await page.locator(".conversation-turn:has(.turn-summary-copy)").evaluateAll(
      rows => rows.map(row => (row as HTMLElement).dataset.turnId));
    return ids.length > 0 && ids.every(id => displayed.includes(id));
  }).toBe(true);
  const middleId = larger.orderedTurnIds[7]!;
  const middle = page.locator(`.conversation-turn[data-turn-id="${middleId}"]`);
  const openingRequests = summaryRequests.slice(beforeOpen);
  const previouslyRead = new Set(openingRequests.flatMap(request => request.turns.map(turn => turn.turnId)));
  expect(await readVisibleIds()).not.toContain(middleId);
  expect(previouslyRead.has(middleId)).toBe(false);
  const beforeScroll = summaryRequests.length;
  await middle.scrollIntoViewIfNeeded();
  await expect(middle.locator(".turn-summary-copy")).toHaveCount(1);
  const newlyVisible = (await readVisibleIds()).filter(id => !previouslyRead.has(id));
  expect(newlyVisible).toContain(middleId);
  expectBodyRequests(summaryRequests.slice(beforeScroll), api, newlyVisible, [newlyVisible.length]);

});
