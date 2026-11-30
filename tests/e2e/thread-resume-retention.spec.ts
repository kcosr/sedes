import { randomUUID } from "node:crypto";
import type { Page, Request, Route } from "@playwright/test";
import {
  normalizedThreadSnapshotSchema,
  threadCheckpointSchema,
  type NormalizedThreadSnapshot,
} from "../../src/shared/protocol/conversation.js";
import { readTurnSummaryBodiesRequestSchema } from "../../src/shared/protocol/turn-summaries.js";
import { test, expect } from "./fixtures";
import {
  capture,
  fillAndPersistDraft,
  openSedesWorkspace,
  selectCustomNewThreadTarget,
  sendCurrentDraft,
} from "./helpers";

function threadEventsRequest(request: Request): boolean {
  return /\/api\/threads\/[^/]+\/events$/.test(
    new URL(request.url()).pathname,
  );
}

function eventsThreadId(request: Request): string | undefined {
  return new URL(request.url()).pathname.match(
    /^\/api\/threads\/([^/]+)\/events$/,
  )?.[1];
}

async function createNamedDraftThread(
  page: Page,
  title: string,
): Promise<string> {
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/threads") &&
      response.status() === 201,
  );
  await page
    .getByTestId("desktop-sidebar")
    .getByTestId("new-thread-trigger")
    .click();
  const titleInput = page.getByRole("textbox", { name: "Thread name" });
  await expect(titleInput).toBeVisible();
  await titleInput.fill(title);
  await selectCustomNewThreadTarget(page, "Pi SDK");
  await page.getByRole("button", { name: "Create thread" }).click();
  await created;
  await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
  await expect(
    page.getByRole("textbox", { name: "Message Scripted agent" }),
  ).toBeVisible();
  return new URL(page.url()).pathname;
}

test("inactive thread streams retain visible history and catch up accumulated output with one checkpoint", async ({
  page,
}, testInfo) => {
  const network = await page.context().newCDPSession(page);
  await network.send("Network.enable");
  const checkpointThreads: string[] = [];
  network.on("Network.eventSourceMessageReceived", (message) => {
    if (message.eventName !== "thread-checkpoint") return;
    checkpointThreads.push(JSON.parse(message.data).snapshot.thread.id as string);
  });
  const activeApplicationRequests = new Set<Request>();
  const activeThreadRequests = new Set<Request>();
  const settlements = new Map<Request, () => void>();
  const settled = new WeakSet<Request>();

  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/application/events") {
      activeApplicationRequests.add(request);
    } else if (threadEventsRequest(request)) {
      activeThreadRequests.add(request);
    }
  });
  const markSettled = (request: Request) => {
    activeApplicationRequests.delete(request);
    activeThreadRequests.delete(request);
    settled.add(request);
    settlements.get(request)?.();
    settlements.delete(request);
  };
  page.on("requestfinished", markSettled);
  page.on("requestfailed", markSettled);
  const waitForSettlement = (request: Request): Promise<void> => {
    if (settled.has(request)) return Promise.resolve();
    return new Promise((resolve) => settlements.set(request, resolve));
  };

  const applicationStreamStarted = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/application/events",
  );
  await openSedesWorkspace(page);
  const applicationRequest = await applicationStreamStarted;

  const firstStreamStarted = page.waitForRequest(threadEventsRequest);
  const firstPath = await createNamedDraftThread(page, "Retained thread A");
  const firstThreadId = firstPath.slice("/threads/".length);
  const firstRequest = await firstStreamStarted;
  expect(eventsThreadId(firstRequest)).toBe(firstThreadId);
  expect(new URL(firstRequest.url()).searchParams.has("replayCursor")).toBe(
    false,
  );

  await fillAndPersistDraft(page, "Render an authoritative retained response");
  await sendCurrentDraft(page);
  const retainedAssistant = page.locator(
    '[data-item-kind="assistant_message"][data-item-status="completed"]',
  );
  await expect(retainedAssistant).toContainText(
    "a deterministic normalized result",
    { timeout: 15_000 },
  );

  await fillAndPersistDraft(page, "Accumulate a retained background response");
  await sendCurrentDraft(page);
  const backgroundAssistant = page.locator(
    '[data-item-kind="assistant_message"]',
  ).filter({ hasText: "Background response ready." });
  await expect(backgroundAssistant).toContainText("Background response ready.");
  await expect(backgroundAssistant).toHaveAttribute("data-item-status", "streaming");

  const firstStreamClosed = waitForSettlement(firstRequest);
  const secondStreamStarted = page.waitForRequest(threadEventsRequest);
  const secondPath = await createNamedDraftThread(page, "Selected thread B");
  const secondThreadId = secondPath.slice("/threads/".length);
  const secondRequest = await secondStreamStarted;
  expect(eventsThreadId(secondRequest)).toBe(secondThreadId);
  await firstStreamClosed;
  expect(activeThreadRequests).toEqual(new Set([secondRequest]));
  expect((await page.request.post("/__e2e/pi/background-burst/release")).status()).toBe(204);

  let interceptedReplay!: Route;
  let replayInterceptedResolve!: () => void;
  const replayIntercepted = new Promise<void>((resolve) => {
    replayInterceptedResolve = resolve;
  });
  let releaseReplay!: () => void;
  const replayMayContinue = new Promise<void>((resolve) => {
    releaseReplay = resolve;
  });
  await page.route(
    `**/api/threads/${firstThreadId}/events**`,
    async (route) => {
      interceptedReplay = route;
      replayInterceptedResolve();
      await replayMayContinue;
      await route.continue();
    },
    { times: 1 },
  );

  const secondStreamClosed = waitForSettlement(secondRequest);
  await page
    .getByTestId("desktop-sidebar")
    .getByTestId("thread-row-link")
    .filter({ hasText: "Retained thread A" })
    .click();
  await replayIntercepted;
  await expect(page).toHaveURL(firstPath);

  const replayUrl = new URL(interceptedReplay.request().url());
  expect(replayUrl.searchParams.get("replayCursor")).toMatch(/\S+/);
  await secondStreamClosed;
  expect(activeThreadRequests.has(secondRequest)).toBe(false);
  expect(
    [...activeThreadRequests].every(
      (request) => eventsThreadId(request) === firstThreadId,
    ),
  ).toBe(true);

  // The prior normalized projection renders before the replay request is
  // allowed to reach the server; returning to the thread does not wait for a
  // replacement snapshot merely to reconstruct already-known history.
  await expect(retainedAssistant).toContainText(
    "a deterministic normalized result",
  );
  await expect(backgroundAssistant).toContainText("Background response ready.");
  await expect(backgroundAssistant).not.toContainText("Background update 640:");

  const replayResponse = page.waitForResponse(
    (response) => response.request() === interceptedReplay.request(),
  );
  checkpointThreads.length = 0;
  releaseReplay();
  expect((await replayResponse).status()).toBe(200);
  await expect(backgroundAssistant).toContainText("Background update 640:");
  await expect(backgroundAssistant).toHaveAttribute("data-item-status", "streaming");
  await expect.poll(() => checkpointThreads).toEqual([firstThreadId]);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  // The old completed turn remains in the retained window after replacement.
  await expect(retainedAssistant).toContainText("a deterministic normalized result");
  await capture(page, testInfo, "background-checkpoint-streaming.png");
  expect((await page.request.post("/__e2e/pi/background-burst/finish")).status()).toBe(204);
  await expect(backgroundAssistant).toHaveAttribute("data-item-status", "completed");
  await expect(backgroundAssistant).toContainText("Background response complete: 界 🌍.");
  await expect(
    page.getByRole("textbox", { name: "Message Scripted agent" }),
  ).toBeEnabled();
  expect(activeApplicationRequests).toEqual(new Set([applicationRequest]));
  expect(activeThreadRequests.size).toBe(1);
  expect(eventsThreadId([...activeThreadRequests][0]!)).toBe(firstThreadId);
  await capture(page, testInfo, "background-checkpoint-completed.png");
  await network.detach();
});

function scrollFixtureWindow(
  base: NormalizedThreadSnapshot,
  firstTurn: number,
  { summaryRevision, finalReply }: { summaryRevision?: number; finalReply?: string } = {},
): NormalizedThreadSnapshot {
  const orderedTurnIds = Array.from({ length: 10 }, (_, index) =>
    `scroll-turn-${firstTurn + index}`,
  );
  const snapshot: NormalizedThreadSnapshot = {
    ...base,
    thread: {
      ...base.thread,
      replyViewPreference: summaryRevision
        ? { view: "summary", revision: 1 }
        : { view: "full", revision: 0 },
    },
    orderedTurnIds,
    history: { hasOlder: false },
    turnsById: {},
    itemsById: {},
    summariesByTurnId: {},
    forksByTurnId: {},
  };
  for (const turnId of orderedTurnIds) {
    const promptId = `${turnId}-prompt`;
    const replyId = `${turnId}-reply`;
    snapshot.turnsById[turnId] = {
      id: turnId,
      orderedItemIds: [promptId, replyId],
      revision: 1,
      status: "completed",
      endedBy: "agent_settled",
      completedAt: base.thread.lastActivityAt,
    };
    snapshot.itemsById[promptId] = {
      id: promptId,
      turnId,
      kind: "user_message",
      status: "completed",
      revision: 1,
      content: [{ kind: "text", text: { text: `Review checkpoint ${turnId}.` } }],
    };
    snapshot.itemsById[replyId] = {
      id: replyId,
      turnId,
      kind: "assistant_message",
      status: "completed",
      revision: 1,
      markdown: { text: turnId === orderedTurnIds.at(-1) && finalReply
        ? finalReply
        : "The fixtures are isolated.\n\nThe test covers the current behavior.\n\nThe final checks are ready." },
    };
    snapshot.forksByTurnId[turnId] = {
      sourceTurnId: turnId,
      expectedTurnRevision: 1,
      available: false,
      unavailableReason: { text: "Fixture history cannot be forked." },
    };
  }
  if (summaryRevision) {
    for (const turnId of orderedTurnIds.slice(-3)) {
      snapshot.summariesByTurnId[turnId] = {
        revision: summaryRevision,
        available: true,
        origin: "automatic",
      };
    }
  }
  return snapshot;
}

test("reopened threads follow replacements, late summaries and diagram growth until the reader scrolls away", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 780 });
  await openSedesWorkspace(page);
  const source = await createNamedDraftThread(page, "Scroll catch-up source");
  await fillAndPersistDraft(page, "Measure turn throughput");
  await sendCurrentDraft(page);
  await expect(page.locator('.conversation-turn[data-turn-status="completed"]')).toHaveCount(1);
  const response = await page.request.get(`/api${source}?activityDetail=summary`);
  await expect(response).toBeOK();
  const base = normalizedThreadSnapshotSchema.parse(await response.json());
  const control = await createNamedDraftThread(page, "Scroll catch-up control");
  const api = `/api${source}`;
  const threadRows = page.getByTestId("desktop-sidebar").getByTestId("thread-row-link");
  const sourceRow = threadRows.filter({ hasText: "Scroll catch-up source" });
  const controlRow = threadRows.filter({ hasText: "Scroll catch-up control" });
  const turns = page.locator(".conversation-turn");
  const viewport = page.getByRole("region", { name: "Messages", exact: true });
  const jump = page.getByRole("button", { name: "Jump to latest" });
  const geometry = () => viewport.evaluate(element => ({
    height: element.scrollHeight,
    gap: element.scrollHeight - element.scrollTop - element.clientHeight,
  }));
  const expectAtBottom = async () => {
    await expect.poll(async () => Math.abs((await geometry()).gap)).toBeLessThanOrEqual(2);
    await expect(jump).toBeHidden();
  };

  // Hold just this thread's native SSE messages, and dispatch valid checkpoint
  // and live frames on the same EventSource when the test releases catch-up.
  // The socket stays open so EOF cannot demote authority or abort body reads.
  const stream = await page.evaluateHandle(eventsPath => {
    const native = window.EventSource;
    const stream = { source: undefined as EventSource | undefined, connections: 0 };
    window.EventSource = class extends native {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(url, location.href).pathname !== eventsPath) return;
        stream.source = this;
        stream.connections++;
        for (const type of ["thread", "thread-checkpoint", "thread-live", "thread-load-error"]) {
          this.addEventListener(type, event => {
            if (event.isTrusted) event.stopImmediatePropagation();
          });
        }
      }
    };
    return stream;
  }, `${api}/events`);
  const epoch = randomUUID();
  let connections = 0;
  let checkpoints = 0;
  let latestEventId: string | undefined;
  async function openSource(retainedTail?: string) {
    connections++;
    await sourceRow.click();
    await expect.poll(() => stream.evaluate(state =>
      state.source?.readyState === EventSource.OPEN ? state.connections : 0,
    )).toBe(connections);
    if (retainedTail) {
      await expect(turns.last()).toHaveAttribute("data-turn-id", retainedTail);
      await expectAtBottom();
      expect(await stream.evaluate(state => new URL(state.source!.url).searchParams.get("replayCursor")))
        .toBe(latestEventId);
    }
  }
  async function confirm(snapshot: NormalizedThreadSnapshot) {
    latestEventId = `${epoch}.${++checkpoints}`;
    const checkpoint = threadCheckpointSchema.parse({
      eventId: latestEventId,
      projectionGeneration: epoch,
      snapshot,
      notices: [],
      capabilityThreadRevision: snapshot.thread.threadRevision,
      capabilityRunState: snapshot.runState,
    });
    await stream.evaluate((state, value) => {
      state.source!.dispatchEvent(new MessageEvent("thread-checkpoint", { data: JSON.stringify(value) }));
      state.source!.dispatchEvent(new MessageEvent("thread-live", { data: "{}" }));
    }, checkpoint);
  }
  async function leaveSource() {
    await controlRow.click();
    await expect(page).toHaveURL(control);
  }

  await openSource();
  await confirm(scrollFixtureWindow(base, 1));
  await expect(turns.last()).toHaveAttribute("data-turn-id", "scroll-turn-10");
  await expectAtBottom();
  const originalHeight = (await geometry()).height;
  await leaveSource();

  await openSource("scroll-turn-10");
  await confirm(scrollFixtureWindow(base, 3));
  await expect(turns.last()).toHaveAttribute("data-turn-id", "scroll-turn-12");
  // Same geometry and a different tail prevents ResizeObserver from being the
  // only mechanism responsible for restoring the latest position.
  expect((await geometry()).height).toBe(originalHeight);
  await expectAtBottom();
  await leaveSource();

  const bodiesPath = `${api}/turn-summaries/bodies`;
  const pendingBodies = new Map<number, Promise<void>>();
  const releaseBodies: (() => void)[] = [];
  await page.route(`**${bodiesPath}`, async route => {
    const { turns } = readTurnSummaryBodiesRequestSchema.parse(route.request().postDataJSON());
    await pendingBodies.get(turns[0]!.revision)!;
    await route.fulfill({ json: { results: turns.map(turn => ({
      ...turn,
      status: "found",
      text: `Summary revision ${turn.revision}.\n\nEach fixture uses its own state.\n\nThe checks cover the active transcript.\n\nThe browser retains the reading position.`,
    })) } });
  });
  const summary = (revision: number) => page.getByLabel("Turn summary", { exact: true })
    .filter({ hasText: `Summary revision ${revision}.` });
  async function holdSummaries(revision: number) {
    let release!: () => void;
    pendingBodies.set(revision, new Promise<void>(resolve => { release = resolve; }));
    releaseBodies.push(release);
    const request = page.waitForRequest(candidate => new URL(candidate.url()).pathname === bodiesPath);
    await confirm(scrollFixtureWindow(base, 3, { summaryRevision: revision }));
    const { turns } = readTurnSummaryBodiesRequestSchema.parse((await request).postDataJSON());
    expect(turns).toEqual([10, 11, 12].map(number => ({ turnId: `scroll-turn-${number}`, revision })));
    await expect(summary(revision)).toHaveCount(0);
    await expectAtBottom();
    return release;
  }

  try {
    await openSource("scroll-turn-12");
    const release = await holdSummaries(1);
    release();
    await expect(summary(1)).toHaveCount(3);
    await expectAtBottom();
    await capture(page, testInfo, "warm-catch-up-summaries-at-bottom.png");
    await leaveSource();

    await openSource("scroll-turn-12");
    const releaseWhileReading = await holdSummaries(2);
    await viewport.hover();
    await page.mouse.wheel(0, -250);
    await expect(jump).toBeVisible();
    const firstSummaryTurn = turns.filter({ hasText: "Review checkpoint scroll-turn-10." });
    const footer = firstSummaryTurn.locator("footer");
    await expect(footer).toBeInViewport();
    const footerTop = () => footer.evaluate(element => element.getBoundingClientRect().top);
    const before = await footerTop();
    releaseWhileReading();
    await expect(firstSummaryTurn.getByLabel("Turn summary", { exact: true })).toContainText("Summary revision 2.");
    await expect.poll(async () => Math.abs(await footerTop() - before)).toBeLessThanOrEqual(2);
    await expect(jump).toBeVisible();
  } finally {
    for (const release of releaseBodies) release();
  }

  await confirm(scrollFixtureWindow(base, 4, {
    finalReply: "```mermaid\nflowchart TD\nA-->B-->C-->D-->E-->F-->G-->H\n```",
  }));
  const diagram = viewport.getByRole("img", { name: "Mermaid diagram" });
  await expect(diagram).toBeAttached();
  await leaveSource();

  // Hold the real diagram at its placeholder height on reopen. Let one resize
  // trigger the transcript's bottom scroll, then reveal the final height just
  // before the browser delivers that scroll to the transcript.
  const heightLimit = await page.addStyleTag({
    content: ".markdown .mermaid-diagram { max-height: 96px; overflow: clip; }",
  });
  await openSource("scroll-turn-13");
  await expect(diagram).toBeAttached();
  const gapAtScroll = await viewport.evaluate((element, limit) => new Promise<number>(resolve => {
    if (!(limit instanceof HTMLStyleElement)) throw new Error("Expected the diagram height stylesheet");
    element.addEventListener("scroll", () => {
      limit.remove();
      resolve(element.scrollHeight - element.clientHeight - element.scrollTop);
    }, { capture: true, once: true });
    (limit.sheet!.cssRules[0] as CSSStyleRule).style.maxHeight = "160px";
  }), heightLimit);
  expect(gapAtScroll).toBeGreaterThan(96);
  await expectAtBottom();
});
