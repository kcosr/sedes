import { readFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";
import { textHighlightSettingsSchema } from "../../src/shared/protocol/text-highlights.js";
import type { PublishTurnSummaryRequest, TurnSummaryChange } from "../../src/shared/protocol/turn-summaries.js";
import type { ThreadEventEnvelope } from "../../src/shared/protocol/conversation.js";
import { test, expect } from "./fixtures";
import {
  capture,
  createDraftThread,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openComposerOptions,
  openSedesWorkspace,
  openSettingsPage,
  returnFromSettings,
  sendCurrentDraft,
} from "./helpers";
import { configureSummaryRecipient, publishForTurn } from "./turn-summary-fixture";

const codeSource = 'function render(): string {\n  const html = "<tag>&amp;</tag>";\n\treturn html + "\\n";\n}\n';

async function expectDottedQuestion(question: Locator) {
  await expect(question).toHaveCSS("text-decoration-style", "dotted");
  await expect(question).toHaveCSS("text-decoration-color", "rgb(163, 47, 72)");
  const offsetEm = await question.evaluate(element => {
    const style = getComputedStyle(element);
    return parseFloat(style.textUnderlineOffset) / parseFloat(style.fontSize);
  });
  expect(offsetEm).toBeCloseTo(0.2);
}

test("streaming code fades literally before a closed fence gains syntax colors", async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openSedesWorkspace(page);
  await createDraftThread(page);
  await fillAndPersistDraft(page, "Stream a TypeScript code fence progressively");
  await page.evaluate(() => {
    const state = {
      sawFadingCode: false,
      keptFadingCodeInLayout: true,
      sawColoredFadingCode: false,
    };
    const sample = () => {
      const code = document.querySelector(
        '[data-item-kind="assistant_message"][data-item-status="streaming"] pre code',
      );
      if (!code) return;
      const graphemes = [...code.querySelectorAll<HTMLElement>(
        ".progressive-markdown-grapheme",
      )];
      const fading = graphemes.filter((span) => {
        const opacity = Number(getComputedStyle(span).opacity);
        return opacity > 0 && opacity < 1;
      });
      state.sawFadingCode ||= fading.length > 0;
      state.sawColoredFadingCode ||= fading.length > 0 &&
        code.querySelector(".markdown-syntax-token") !== null;
      state.keptFadingCodeInLayout &&= graphemes.every((span) =>
        Number(getComputedStyle(span).opacity) > 0 &&
        getComputedStyle(span).display === "inline",
      );
    };
    const observer = new MutationObserver(sample);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["style"],
    });
    Object.assign(window, { __sedesCodeFadeProbe: { state, observer } });
  });
  expect((await page.request.post("/__e2e/pi/code/arm")).status()).toBe(204);
  try {
    await sendCurrentDraft(page);
    const assistant = page.locator('[data-item-kind="assistant_message"]');
    const code = assistant.locator("pre code");
    await expect(code).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const target = window as typeof window & {
        __sedesCodeFadeProbe: { state: { sawFadingCode: boolean } };
      };
      return target.__sedesCodeFadeProbe.state.sawFadingCode;
    })).toBe(true);
    await capture(page, testInfo, "normalized-code-streaming-open.png", {
      animations: "allow",
    });
    // textContent preserves tabs/newlines and literal entity/backslash spelling;
    // Playwright's toHaveText normalizes whitespace and would miss regressions.
    await expect.poll(() => code.textContent()).toBe(codeSource);
    await expect(assistant).toHaveAttribute("data-item-status", "streaming");
    await expect(code.locator(".markdown-syntax-token")).toHaveCount(0);
    await expect.poll(() => code.evaluate((element) =>
      [...element.querySelectorAll(".progressive-markdown-grapheme")].every(
        (span) => Number(getComputedStyle(span).opacity) === 1,
      ),
    )).toBe(true);
    // An open fence remains plain even after its incoming text has settled.
    await expect(code.locator(".markdown-syntax-token")).toHaveCount(0);
    await assistant.locator(".markdown-code-block").hover();
    await expect(assistant.getByRole("button", { name: "Copy code", exact: true }))
      .toHaveCSS("pointer-events", "auto");
    await assistant.getByRole("button", { name: "Copy code", exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(codeSource.replace(/\n$/u, ""));

    expect((await page.request.post("/__e2e/pi/code/release/closed")).status()).toBe(204);
    await expect(code.locator(".markdown-syntax-token").first()).toBeVisible();
    await expect(assistant).toHaveAttribute("data-item-status", "streaming");
    await expect.poll(() => code.textContent()).toBe(codeSource);
    await expect.poll(() => code.evaluate((element) => new Set(
      [...element.querySelectorAll(".markdown-syntax-token")].map(
        (token) => getComputedStyle(token).color,
      ),
    ).size)).toBeGreaterThan(1);
    await capture(page, testInfo, "normalized-code-streaming-closed.png");
    expect((await page.request.post("/__e2e/pi/code/release/settled")).status()).toBe(204);
    await expect(assistant).toHaveAttribute("data-item-status", "completed");
    await expect.poll(() => code.textContent()).toBe(codeSource);
    await expect(code.locator(".markdown-syntax-token").first()).toBeVisible();
    await expect(assistant.getByRole("button", { name: "Copy code", exact: true }))
      .toBeVisible();
    await assistant.locator(".markdown-code-block").hover();
    await expect(assistant.getByRole("button", { name: "Copy code", exact: true }))
      .toHaveCSS("pointer-events", "auto");
    await assistant.getByRole("button", { name: "Copy code", exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(codeSource.replace(/\n$/u, ""));
    const probe = await page.evaluate(() => {
      const target = window as typeof window & {
        __sedesCodeFadeProbe: {
          state: {
            sawFadingCode: boolean;
            keptFadingCodeInLayout: boolean;
            sawColoredFadingCode: boolean;
          };
        };
      };
      return target.__sedesCodeFadeProbe.state;
    });
    expect(probe).toEqual({
      sawFadingCode: true,
      keptFadingCodeInLayout: true,
      sawColoredFadingCode: false,
    });
  } finally {
    await page.request.post("/__e2e/pi/code/release/closed");
    await page.request.post("/__e2e/pi/code/release/settled");
    await page.evaluate(() => {
      const target = window as typeof window & {
        __sedesCodeFadeProbe?: { observer: MutationObserver };
      };
      target.__sedesCodeFadeProbe?.observer.disconnect();
      delete target.__sedesCodeFadeProbe;
    });
  }
});

test("two viewers converge on a replayed summary and clear without extra body reads", async ({ page, browser }) => {
  await openSedesWorkspace(page);
  const { recipientId, headers } = await configureSummaryRecipient(page);
  const threadPath = await createDraftThread(page, "Summary reconnect");
  await fillAndPersistDraft(page, "Measure turn throughput");
  await sendCurrentDraft(page);
  const turn = (client: Page) => client.locator('.conversation-turn[data-turn-status="completed"]');
  await expect(turn(page)).toHaveCount(1, { timeout: 15_000 });
  const turnId = (await turn(page).getAttribute("data-turn-id"))!;
  const peerContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const peer = await peerContext.newPage();
    const reads: string[] = [];
    for (const client of [page, peer]) {
      client.on("request", request => {
        if (new URL(request.url()).pathname.startsWith(`/api${threadPath}/turn-summaries/`)) reads.push(request.url());
      });
    }
    const frames: (TurnSummaryChange | "live")[] = [];
    const network = await peerContext.newCDPSession(peer);
    await network.send("Network.enable");
    network.on("Network.eventSourceMessageReceived", message => {
      if (message.eventName === "thread-live") frames.push("live");
      if (message.eventName !== "thread") return;
      const { event } = JSON.parse(message.data) as ThreadEventEnvelope;
      if (event.type === "turn_summary_changed" && event.summary.turnId === turnId) frames.push(event.summary);
    });
    // Chromium's offline emulation can keep an already-open SSE socket receiving
    // frames. Close the real thread connection on offline to exercise an actual
    // cursor replay on the next connection.
    await peer.addInitScript(eventsPath => {
      let threadStream: EventSource | undefined;
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (new URL(url, location.href).pathname === eventsPath) threadStream = this;
        }
      };
      window.addEventListener("offline", () => threadStream?.close());
    }, `/api${threadPath}/events`);
    await peer.goto(threadPath);
    await expect(turn(peer)).toHaveAttribute("data-turn-id", turnId);
    const body = (client: Page) => turn(client).getByLabel("Turn summary", { exact: true });
    const toggle = (client: Page) => turn(client).getByRole("button", { name: /^Show (summary|full reply)$/u });
    const publish = (result: PublishTurnSummaryRequest["result"]) =>
      publishForTurn(page, threadPath, turnId, recipientId, headers, result);
    const firstText = "Initial summary visible in both viewers.";
    const first = await publish({ kind: "summary", text: firstText });
    for (const client of [page, peer]) {
      await toggle(client).click();
      await expect(body(client)).toHaveText(firstText);
    }
    const replayAnimations = await peer.evaluateHandle(() => {
      const animations: string[] = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        if (this.matches(".turn-summary-copy, .turn-summary-toggle")) animations.push(this.className);
        return animate.apply(this, args);
      };
      return animations;
    });
    const replacement = "Revised summary committed while one viewer is offline.";
    frames.length = 0;
    await peerContext.setOffline(true);
    await expect(toggle(peer)).toBeDisabled();
    const second = await publish({ kind: "summary", text: replacement });
    expect(second.revision).toBe(first.revision + 1);
    await expect(body(page)).toHaveText(replacement);
    await expect(body(peer)).toHaveText(firstText);
    expect(frames).toEqual([]);
    await peerContext.setOffline(false);
    await expect(body(peer)).toHaveText(replacement, { timeout: 12_000 });
    await expect(toggle(peer)).toBeEnabled();
    expect(frames).toEqual([{ ...second, text: replacement, origin: "manual" }, "live"]);

    frames.length = 0;
    await peerContext.setOffline(true);
    await expect(toggle(peer)).toBeDisabled();
    const clear = await publish({ kind: "use_original" });
    expect(clear.revision).toBe(second.revision + 1);
    await expect(toggle(page)).toHaveCount(0);
    await expect(body(peer)).toHaveText(replacement);
    expect(frames).toEqual([]);
    await peerContext.setOffline(false);
    await expect(toggle(peer)).toHaveCount(0, { timeout: 12_000 });
    for (const client of [page, peer]) {
      await expect(body(client)).toHaveCount(0);
      await expect(turn(client).getByText("The measured response is complete.", { exact: true })).toBeVisible();
    }
    expect(frames).toEqual([{ ...clear, origin: "manual" }, "live"]);
    expect(await replayAnimations.jsonValue()).toEqual([]);
    expect(reads).toEqual([]);
  } finally {
    await peerContext.close();
  }
});

test.describe("turn summary text", () => {
  test.use({ hasTouch: true });

  test("saves Reply view from Thread actions and restores the account default from the sidebar", async ({ page }, testInfo) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await openSedesWorkspace(page);
    const { recipientId, headers } = await configureSummaryRecipient(page);
    const threadPath = await createDraftThread(page, "Reply view preference");
    const threadId = threadPath.split("/").at(-1)!;
    await fillAndPersistDraft(page, "Measure turn throughput");
    await sendCurrentDraft(page);
    const turn = page.locator('.conversation-turn[data-turn-status="completed"]');
    await expect(turn).toHaveCount(1, { timeout: 15_000 });
    const turnId = (await turn.getAttribute("data-turn-id"))!;
    const summaryText = "The response is ready for review.";
    await publishForTurn(page, threadPath, turnId, recipientId, headers, { kind: "summary", text: summaryText });

    await page.setViewportSize({ width: 390, height: 844 });
    const full = turn.getByText("The measured response is complete.", { exact: true });
    const summary = turn.getByLabel("Turn summary", { exact: true });
    await expect(full).toBeVisible();
    await expect(turn.getByRole("button", { name: "Show summary", exact: true })).toBeEnabled();

    const header = page.getByTestId("thread-settings-sheet");
    await page.getByRole("button", { name: "Thread actions", exact: true }).tap();
    await header.getByRole("menuitem", { name: "Reply view", exact: true }).tap();
    const inherited = header.getByRole("menuitemradio", { name: "Use default", exact: true });
    await expect(inherited).toBeChecked();
    await expect(inherited).toHaveAccessibleDescription("Full");
    const summaryOption = header.getByRole("menuitemradio", { name: "Summary", exact: true });
    await summaryOption.tap();
    await expect(summaryOption).toBeChecked();
    await capture(page, testInfo, "reply-view-preference-mobile.png");
    await header.getByRole("button", { name: "Close", exact: true }).tap();
    await expect(header).toBeHidden();
    await expect(summary).toHaveText(summaryText);
    await openComposerOptions(page);
    const replyView = page.getByTestId("composer").getByRole("button", { name: "Reply view", exact: true });
    await expect(replyView).toHaveAccessibleDescription("Summary");
    await replyView.tap();
    const replyMenu = page.getByRole("menu", { name: "Reply view", exact: true });
    await expect(replyMenu).toHaveAttribute("data-side", "top");
    await expect(replyMenu.getByRole("menuitemradio", { name: "Summary", exact: true })).toBeChecked();
    await expect(replyMenu.getByRole("menuitemradio", { name: "Use default", exact: true })).toHaveAccessibleDescription("Full");
    await capture(page, testInfo, "composer-reply-view-menu.png");
    await page.keyboard.press("Escape");

    await page.reload();
    await expect(summary).toHaveText(summaryText);
    await page.getByRole("button", { name: "Open thread navigation", exact: true }).tap();
    const drawer = page.getByRole("dialog", { name: "Thread navigation", exact: true });
    const row = drawer.locator(`[data-thread-id="${threadId}"]`).getByTestId("thread-row-link");
    await row.dispatchEvent("pointerdown", { pointerType: "touch", button: 0, clientX: 8, clientY: 8 });
    const sidebar = page.getByTestId("thread-actions-sheet");
    await sidebar.getByRole("menuitem", { name: "Reply view", exact: true }).tap();
    await expect(sidebar.getByRole("menuitemradio", { name: "Summary", exact: true })).toBeChecked();
    const reset = sidebar.getByRole("menuitemradio", { name: "Use default", exact: true });
    await expect(reset).toHaveAccessibleDescription("Full");
    await reset.tap();
    await expect(reset).toBeChecked();
    await capture(page, testInfo, "sidebar-reply-view-menu.png");
    await sidebar.getByRole("button", { name: "Close", exact: true }).tap();
    await expect(sidebar).toBeHidden();
    await page.getByRole("button", { name: "Close thread navigation", exact: true }).tap();
    await expect(full).toBeVisible();
    await expect(turn.getByRole("button", { name: "Show summary", exact: true })).toBeEnabled();
  });

  test("renders summary Markdown and supports quoting and copying the displayed text", async ({ page, context }, testInfo) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openSedesWorkspace(page);
    const { recipientId, headers } = await configureSummaryRecipient(page);
    const threadPath = await createDraftThread(page, "Rollout review");
    const threadId = threadPath.split("/").at(-1)!;
    const highlightsPath = "/api/application/text-highlights";
    const blue = '[data-text-highlight="blue"]';
    const green = '[data-text-highlight="green"]';
    const settings = await openSettingsPage(page, "appearance");
    const addRule = settings.getByRole("button", { name: "Add rule" });
    await addRule.click();
    await settings.getByRole("textbox", { name: "Terms for rule 1" })
      .fill("worksp*, browser suite, region, shortcut");
    const bold = settings.getByRole("button", { name: "Bold for rule 1" });
    await expect(bold).toHaveAttribute("aria-pressed", "false");
    await bold.click();
    await expect(bold).toHaveAttribute("aria-pressed", "true");
    await addRule.click();
    await settings.getByRole("textbox", { name: "Terms for rule 2" }).fill("fallback");
    const saveHighlights = settings.getByRole("button", { name: "Save highlights" });
    await expect(saveHighlights).toBeEnabled();
    await saveHighlights.scrollIntoViewIfNeeded();
    await capture(page, testInfo, "text-highlight-settings.png");
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await saveHighlights.scrollIntoViewIfNeeded();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "text-highlight-settings-mobile.png");
    await page.setViewportSize({ width: 320, height: 720 });
    await bold.scrollIntoViewIfNeeded();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "text-highlight-settings-narrow.png");
    await page.setViewportSize(desktop);
    await page.emulateMedia({ colorScheme: "light" });
    const saved = page.waitForResponse(response => response.ok() &&
      response.request().method() === "PUT" && new URL(response.url()).pathname === highlightsPath);
    await saveHighlights.click();
    const { revision, rules } = textHighlightSettingsSchema.parse(await (await saved).json());
    expect(rules.map(rule => rule.bold)).toEqual([true, false]);
    await expect(settings.getByText("Saved", { exact: true })).toBeVisible();
    await returnFromSettings(page);

    await fillAndPersistDraft(page, "Show a question for the note shortcut.");
    await sendCurrentDraft(page);
    const streaming = page.locator('[data-item-kind="assistant_message"][data-item-status="streaming"]');
    await expect(streaming).toContainText("Workspace inspected", { timeout: 15_000 });
    await expect(streaming.locator(blue)).toHaveCount(0);
    await capture(page, testInfo, "text-highlight-streaming.png", { animations: "allow" });
    const turn = page.locator('.conversation-turn[data-turn-status="completed"]');
    await expect(turn).toHaveCount(1, { timeout: 15_000 });
    await expect(turn.locator('[data-item-kind="user_message"]')).toContainText("shortcut");
    await expect(turn.locator(blue)).toHaveText(["Workspace", "shortcut", "browser suite"]);
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(turn.locator(blue).first()).toHaveCSS("color", "rgb(140, 163, 255)");
    await page.emulateMedia({ colorScheme: "light" });
    const turnId = (await turn.getAttribute("data-turn-id"))!;
    const fullQuestion = "Should I run the full browser suite?";
    const questions = ["Which region should go first?", "Should we keep fallback enabled?"];
    const url = "https://example.test/rollout";
    const text = `Rollout plan — Use **both** regions for the [rollout](${url}).\n\n${questions[0]}  \nShould we keep \`fallback\` enabled?`;
    const renderedText = `Rollout plan — Use both regions for the rollout.\n\n${questions.join("\n")}`;
    const summariesPath = `/api${threadPath}/turn-summaries`;
    const reads: unknown[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.startsWith(`${summariesPath}/`)) reads.push(request.postDataJSON());
    });
    const metadata = await publishForTurn(page, threadPath, turnId, recipientId, headers, { kind: "summary", text });
    const showSummary = turn.getByRole("button", { name: "Show summary", exact: true });
    await showSummary.click();
    const summary = turn.getByLabel("Turn summary", { exact: true });
    const body = summary.locator(".markdown");
    const link = summary.getByRole("link", { name: "rollout", exact: true });
    await expect(link).toHaveAttribute("href", url);
    expect(reads).toEqual([]);
    await page.reload();
    await expect(showSummary).toBeVisible();
    expect(reads).toEqual([]);
    await showSummary.click();
    await expect(link).toHaveAttribute("href", url);
    expect(reads).toEqual([{ turns: [{ turnId, revision: metadata.revision }] }]);
    const highlighted = body.locator("[data-assistant-question-text]");
    await expect(highlighted).toHaveCount(0);
    await expect(body.locator(blue)).toHaveText("region");
    await expect(body.locator(blue)).toHaveCSS("font-weight", "700");
    await expect(body.locator(green)).toHaveText("fallback");
    await expect(body.locator(green)).toHaveCSS("font-weight", "400");
    await openSettingsPage(page, "appearance");
    await expect(bold).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("switch", { name: "Highlight questions in agent replies" }).click();
    await returnFromSettings(page);
    await expect(turn.getByRole("button", { name: /^Show (summary|full reply)$/u })).toBeVisible();
    if (!await showSummary.isVisible()) await turn.getByRole("button", { name: "Show full reply", exact: true }).click();
    const outgoing = turn.locator("[data-assistant-question-text]").filter({ hasText: fullQuestion });
    await expect(outgoing).toHaveText(fullQuestion);
    await expect(outgoing.locator(blue)).toHaveText("browser suite");
    await expectDottedQuestion(outgoing);
    await capture(page, testInfo, "full-reply-highlighted-question.png");
    const outgoingBounds = (await outgoing.boundingBox())!;
    await showSummary.click();
    await expect(highlighted).toHaveText(questions);
    await expect(highlighted.first()).toHaveCSS("text-decoration-line", "underline");
    await expectDottedQuestion(highlighted.first());
    await expect(highlighted.first()).toHaveCSS("color", "rgb(163, 47, 72)");
    const region = highlighted.first().locator(blue);
    await expect(region).toHaveText("region");
    await expect(region).toHaveCSS("color", "rgb(43, 79, 206)");
    await expect(region).toHaveCSS("font-weight", "700");
    const emphasis = summary.locator("strong").filter({ hasText: "both" });
    await expect(emphasis).toBeVisible();
    await expect(highlighted.nth(1).locator(`code ${green}`)).toHaveText("fallback");
    await summary.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished)); });
    const bodyBounds = (await body.boundingBox())!;
    const belowSummary = Math.ceil(bodyBounds.y + bodyBounds.height);
    const oldBottom = Math.ceil(outgoingBounds.y + outgoingBounds.height) + 6;
    expect(belowSummary).toBeLessThan(oldBottom);
    const screenshot = "turn-summary-highlighted-questions.png";
    await capture(page, testInfo, screenshot, { animations: "allow" });
    const png = await readFile(testInfo.attachments.find(attachment => attachment.name === screenshot)!.path!);
    // DOM hit testing misses stale compositor paint. Inspect the former question area beneath the shorter summary.
    const strayQuestionInk = await page.evaluate(async ({ data, x, y, width, height }) => {
      const bitmap = await createImageBitmap(await (await fetch(data)).blob());
      const canvas = document.createElement("canvas");
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(bitmap, x, y, width, height, 0, 0, width, height);
      const pixels = ctx.getImageData(0, 0, width, height).data;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i]! > pixels[i + 1]! + 30 && pixels[i]! > pixels[i + 2]! + 25) return true;
      }
      return false;
    }, { data: `data:image/png;base64,${png.toString("base64")}`, x: Math.floor(outgoingBounds.x), y: belowSummary,
      width: Math.ceil(outgoingBounds.width), height: oldBottom - belowSummary });
    expect(strayQuestionInk, "The outgoing question underline should clear after the animated toggle").toBe(false);

    await turn.getByRole("button", { name: "Copy response", exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);

    // Native keyboard copy across the Markdown and note controls captures the visible text.
    await body.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(renderedText);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    const toolbar = page.getByRole("toolbar", { name: "Selected message text actions" });
    const note = toolbar.getByRole("textbox", { name: "Note about selected message text" });
    const nextSaved = (length: number) => page.waitForResponse(response => response.ok() &&
      response.request().method() === "PUT" && new URL(response.url()).pathname === `/api${threadPath}/draft` &&
      response.request().postDataJSON().contextExcerpts?.length === length);
    const source = { kind: "turn_summary", threadId, turnId, summaryRevision: metadata.revision };
    await region.tap();
    await expect(note).toBeFocused();
    await expect(toolbar.getByRole("blockquote")).toHaveText(questions[0]!);
    await note.fill("Start with the east region.");
    const questionSaved = nextSaved(1);
    await toolbar.getByRole("button", { name: "Add", exact: true }).click();
    const [questionQuote] = (await questionSaved).request().postDataJSON().contextExcerpts;
    expect(questionQuote).toMatchObject({ excerpt: questions[0], note: "Start with the east region." });
    expect(questionQuote.source).toEqual({ ...source, quoteKind: "question" });

    const ordinary = "both regions";
    const selectOrdinary = async () => {
      const bounds = await emphasis.evaluate(element => {
        const range = document.createRange();
        range.setStart(element.firstChild!, 0);
        range.setEnd(element.nextSibling!, " regions".length);
        const { left, right, top, height } = range.getBoundingClientRect();
        return { left, right, y: top + height / 2 };
      });
      await page.mouse.move(bounds.left + 0.1, bounds.y);
      await page.mouse.down();
      await page.mouse.move(bounds.right - 0.1, bounds.y, { steps: 5 });
      await page.mouse.up();
    };
    await selectOrdinary();
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(ordinary);
    const composer = page.getByRole("textbox", { name: "Message Scripted agent" });
    await composer.click();
    await composer.press("ControlOrMeta+v");
    await expect(composer).toHaveText(ordinary);
    await selectOrdinary();
    await expect(toolbar.getByRole("blockquote")).toHaveText(ordinary);
    const selectionSaved = nextSaved(2);
    await toolbar.getByRole("button", { name: "Add", exact: true }).click();
    const [, selectionQuote] = (await selectionSaved).request().postDataJSON().contextExcerpts;
    expect(selectionQuote.excerpt).toBe(ordinary);
    expect(selectionQuote.source).toEqual(source);

    // A weight-only edit from another client updates the mounted question in place.
    const unbold = await page.request.put(highlightsPath, {
      headers, data: { expectedRevision: revision, enabled: true, rules: rules.map(rule => ({ ...rule, bold: false })) },
    });
    await expect(unbold).toBeOK();
    const updated = textHighlightSettingsSchema.parse(await unbold.json());
    await expect(region).toHaveCSS("font-weight", "400");
    await expectDottedQuestion(highlighted.first());

    await turn.getByRole("button", { name: "Show full reply", exact: true }).click();
    await expect(summary).toHaveCount(0);
    const full = turn.locator('[data-item-kind="assistant_message"][data-item-status="completed"]').last();
    await full.getByRole("button", { name: `Add note to question “${fullQuestion}”` }).tap();
    await expect(toolbar.getByRole("blockquote")).toHaveText(fullQuestion);
    const fullSaved = nextSaved(3);
    await toolbar.getByRole("button", { name: "Add", exact: true }).click();
    const excerpts = (await fullSaved).request().postDataJSON().contextExcerpts;
    expect(excerpts[0]).toEqual(questionQuote);
    expect(excerpts[1]).toEqual(selectionQuote);
    expect(excerpts[2]).toMatchObject({ excerpt: fullQuestion, source: { kind: "conversation_message", quoteKind: "question" } });

    // A separate client's save updates the mounted reply without changing this browser's question setting.
    await expect(outgoing.locator(blue)).toHaveText("browser suite");
    await expect(await page.request.put(highlightsPath, {
      headers, data: { expectedRevision: updated.revision, enabled: true, rules: [] },
    })).toBeOK();
    await expect(outgoing.locator(blue)).toHaveCount(0);
    await expect(outgoing).toHaveText(fullQuestion);
    await expectDottedQuestion(outgoing);
    await showSummary.click();
    await expect(highlighted).toHaveText(questions);
    await summary.getByRole("button", { name: `Add note to question “${questions[1]}”` }).tap();
    await expect(toolbar.getByRole("blockquote")).toHaveText(questions[1]!);
  });
});
