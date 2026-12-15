import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { capture, createDraftThread, expectNoPageOverflow, fillAndPersistDraft, openWorkspaceDirectory } from "./helpers.js";
import { loadE2ERunContext } from "./run-context.js";
import { installVoiceFixture, publishVoiceState, voiceFixtureState } from "./voice-controls-fixture.js";

test.use({ hasTouch: true });

declare global {
  interface Window { __voiceRepeatTap?: Promise<{ interval: number; target: string | null }> }
}

/** A real first tap, then a controlled rapid click at the same point after the DOM changes.
 * Event.timeStamp is not controlled by Playwright's clock; set the repeat interval explicitly
 * so a slow fixture response cannot turn this into a deliberately late click. */
async function tapAndRepeatAfterRemoval(page: Page, button: Locator) {
  await button.evaluate(element => {
    window.__voiceRepeatTap = new Promise((resolve, reject) => {
      element.addEventListener("click", raw => {
        const first = raw as MouseEvent;
        const observer = new MutationObserver(() => {
          if (element.isConnected) return;
          const target = document.elementFromPoint(first.clientX, first.clientY);
          if (!target) { observer.disconnect(); window.clearTimeout(deadline); reject(new Error("No target at the released action position")); return; }
          const button = target.closest("button");
          if (button?.disabled || button?.getAttribute("aria-disabled") === "true") return;
          observer.disconnect(); window.clearTimeout(deadline);
          const repeat = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: first.clientX, clientY: first.clientY });
          Object.defineProperty(repeat, "timeStamp", { value: first.timeStamp + 100 });
          target.dispatchEvent(repeat);
          resolve({ interval: repeat.timeStamp - first.timeStamp, target: target.closest("button")?.getAttribute("aria-label") ?? null });
        });
        const deadline = window.setTimeout(() => { observer.disconnect(); reject(new Error("Voice action did not unmount")); }, 10000);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "aria-disabled"] });
      }, { once: true, capture: true });
    });
  });
  await button.tap();
  const result = await page.evaluate(async () => {
    try { return await window.__voiceRepeatTap; } finally { delete window.__voiceRepeatTap; }
  });
  expect(result?.interval).toBe(100);
  return result!;
}

test("playback Record, Next and Stop stay separate on touch while replying to another thread", async ({ page }, testInfo) => {
  const workspace = path.join(loadE2ERunContext().workspacesDirectory, "voice-playback-controls");
  await mkdir(workspace, { recursive: true });
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorkspaceDirectory(page, workspace);
  const viewedPath = await createDraftThread(page, "Viewed thread A");
  const draft = "Keep the viewed thread's draft.";
  await fillAndPersistDraft(page, draft);
  const spokenPath = await createDraftThread(page, "Spoken thread B");
  const defaultPath = await createDraftThread(page, "Pinned thread C");
  const explicitPath = await createDraftThread(page, "Chosen thread D");
  const viewedId = viewedPath.split("/").at(-1)!;
  const spokenId = spokenPath.split("/").at(-1)!;
  const defaultId = defaultPath.split("/").at(-1)!;
  const explicitId = explicitPath.split("/").at(-1)!;
  await page.goto(viewedPath);
  await page.setViewportSize({ width: 320, height: 780 });
  const toolbar = page.getByRole("group", { name: "Voice controls", exact: true });
  const composer = page.getByRole("textbox", { name: "Message Scripted agent", exact: true });
  const base = voiceFixtureState();
  const settings = { ...base.settings, autoListen: false, pinDefaultVoiceThread: true, voiceThreadId: defaultId, voiceThreadTitle: "Pinned thread C" };
  const queue = { count: 2, audibleCount: 2, bytes: 80, droppedCount: 0, droppedReasons: {} };
  const calls = () => page.evaluate(() => window.__voiceFixture.calls.filter(call =>
    ["recordDuringPlayback", "sendRecording", "skipCurrentPlayback", "stopCurrentInteraction", "stopPlayback", "startManualListen", "releaseRetainedVoiceTarget", "setNextRecordingTarget"].includes(call.method)));
  const expected: Awaited<ReturnType<typeof calls>> = [];
  const playback = async (id: string, phase: "synthesizing" | "speaking" | "waiting_for_reply_text", automatic: boolean) => {
    await publishVoiceState(page, { phase, settings, queue,
      nextRecordingTarget: { threadId: defaultId, threadTitle: "Pinned thread C" },
      active: { id, eventKind: automatic ? "turn.completed" : "replay", threadId: spokenId, threadTitle: "Spoken thread B",
        recognitionThreadId: null, recognitionThreadTitle: null, automatic, recording: null },
      actions: { ...base.actions, canStart: false, canStop: true, canSkip: true, canRecordDuringPlayback: true } });
    await expect(toolbar.locator(".voice-card-title")).toHaveText("Spoken thread B");
  };
  const assertPlaybackTargets = async () => {
    await expect(toolbar.getByRole("button", { name: "Next voice interaction", exact: true }).locator(".lucide-skip-forward")).toBeVisible();
    await expect(toolbar.locator(".voice-card-actions .lucide-locate")).toHaveCount(0);
    const boxes = [];
    for (const name of ["Next voice interaction", "Stop voice interaction", "Record reply"]) {
      const button = toolbar.getByRole("button", { name, exact: true });
      await expect(button).toBeEnabled();
      const box = (await button.boundingBox())!;
      expect(box.width, `${name} touch width`).toBe(40);
      expect(box.height, `${name} touch height`).toBe(40);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
      expect(await button.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest("button") === element;
      })).toBe(true);
      boxes.push(box);
    }
    expect(boxes[0]!.x + boxes[0]!.width).toBeLessThan(boxes[1]!.x);
    expect(boxes[1]!.x + boxes[1]!.width).toBeLessThan(boxes[2]!.x);
    await expectNoPageOverflow(page);
    return boxes;
  };

  for (const [phase, automatic] of [["synthesizing", true], ["speaking", false], ["waiting_for_reply_text", true]] as const) {
    const id = `playback-${phase}`;
    await playback(id, phase, automatic);
    if (phase === "waiting_for_reply_text") await expect(toolbar.locator(".voice-card-sub")).toContainText("Waiting for reply text…");
    const playbackBoxes = await assertPlaybackTargets();
    await capture(page, testInfo, `voice-record-before-${phase}-320.png`);
    await toolbar.getByRole("button", { name: "Record reply", exact: true }).tap();
    expected.push({ method: "recordDuringPlayback", args: { expectedConnectionGeneration: 1, interactionId: id } });
    await expect.poll(calls).toEqual(expected);
    await expect(toolbar.locator(".voice-card-sub")).toHaveText("Listening·2 queued");
    await expect(toolbar.locator(".voice-card-title")).toHaveText("Spoken thread B");
    await expect(toolbar.getByRole("button", { name: "Next voice interaction" })).toHaveCount(0);
    for (const [index, name] of ["Keep listening", "Cancel voice recording", "Send voice recording"].entries()) {
      await expect.poll(() => toolbar.getByRole("button", { name, exact: true }).boundingBox()).toEqual(playbackBoxes[index]);
    }
    await expect(toolbar.getByRole("button", { name: "Send voice recording" })).toBeEnabled();
    const recordBox = playbackBoxes[2]!;
    await page.touchscreen.tap(recordBox.x + recordBox.width / 2, recordBox.y + recordBox.height / 2);
    expected.push({ method: "sendRecording", args: { expectedConnectionGeneration: 1, recordingId: `recording:${id}` } });
    await expect.poll(calls).toEqual(expected);
    await expect(toolbar.locator(".voice-card-sub")).toContainText("Recognizing");
    await expect(toolbar.getByRole("button", { name: "Send voice recording" })).toBeDisabled();
    await page.touchscreen.tap(recordBox.x + recordBox.width / 2, recordBox.y + recordBox.height / 2);
    expect(await calls()).toEqual(expected);
    await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
    await expect(composer).toHaveText(draft);
    expect(await page.evaluate(() => ({ queue: window.__voiceFixture.state.queue,
      next: window.__voiceFixture.state.nextRecordingTarget, target: window.__voiceFixture.state.active?.recognitionThreadId,
      autoListen: window.__voiceFixture.state.settings.autoListen }))).toEqual({ queue, next: null, target: spokenId, autoListen: false });
    await expectNoPageOverflow(page);
    await capture(page, testInfo, `voice-record-after-${phase}-320.png`);
    await toolbar.getByRole("button", { name: "Cancel voice recording", exact: true }).tap();
    expected.push({ method: "stopCurrentInteraction", args: { expectedConnectionGeneration: 1, interactionId: `reply:${id}` } });
    await expect.poll(calls).toEqual(expected);
  }

  for (const width of [320, 360, 480]) {
    await page.setViewportSize({ width, height: 780 });
    for (const phase of ["synthesizing", "speaking"] as const) {
      await playback(`last-${phase}`, phase, true);
      const stop = toolbar.getByRole("button", { name: "Stop voice interaction", exact: true });
      const record = toolbar.getByRole("button", { name: "Record reply", exact: true });
      const next = toolbar.getByRole("button", { name: "Next voice interaction", exact: true });
      const stopBox = (await stop.boundingBox())!, recordBox = (await record.boundingBox())!;
      for (const [count, autoListen, showNext] of [[0, false, false], [0, true, true], [0, false, false], [1, false, true]] as const) {
        await publishVoiceState(page, { settings: { ...settings, autoListen }, queue: { ...queue, count, audibleCount: count } });
        await expect(next).toHaveCount(showNext ? 1 : 0);
        await expect(stop).toBeEnabled();
        await expect(record).toBeEnabled();
        await expect.poll(() => stop.boundingBox()).toEqual(stopBox);
        await expect.poll(() => record.boundingBox()).toEqual(recordBox);
        expect((await toolbar.boundingBox())!.height).toBe(60);
        await expectNoPageOverflow(page);
      }
      if (width === 360 && phase === "speaking") {
        await publishVoiceState(page, { queue: { ...queue, count: 0, audibleCount: 0 } });
        await expect(next).toHaveCount(0);
        await capture(page, testInfo, "voice-final-playback-no-next-360.png");
        await publishVoiceState(page, { queue: { ...queue, count: 1, audibleCount: 1 } });
        await expect(next).toBeVisible();
        await capture(page, testInfo, "voice-next-returned-360.png");
      }
    }
  }
  await playback("playback-next", "speaking", true);
  await tapAndRepeatAfterRemoval(page, toolbar.getByRole("button", { name: "Next voice interaction", exact: true }));
  expected.push({ method: "skipCurrentPlayback", args: { expectedConnectionGeneration: 1, interactionId: "playback-next" } });
  await expect.poll(calls).toEqual(expected);
  await expect(toolbar.locator(".voice-card-sub")).toContainText("Ready");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await calls()).toEqual(expected);
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
  await playback("playback-stop", "speaking", false);
  await tapAndRepeatAfterRemoval(page, toolbar.getByRole("button", { name: "Stop voice interaction", exact: true }));
  expected.push({ method: "stopPlayback", args: { expectedConnectionGeneration: 1, interactionId: "playback-stop" } });
  await expect.poll(calls).toEqual(expected);
  await expect(toolbar.locator(".voice-card-sub")).toContainText("Ready");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await calls()).toEqual(expected);
  expect(await page.evaluate(() => window.__voiceFixture.state.queue)).toEqual({ ...queue, count: 0, audibleCount: 0, bytes: 0 });
  expect(await page.evaluate(() => ({ retained: window.__voiceFixture.state.retainedVoiceTarget,
    next: window.__voiceFixture.state.nextRecordingTarget }))).toEqual({ retained: null,
    next: { threadId: defaultId, threadTitle: "Pinned thread C" } });
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Pinned thread C");
  await expect(toolbar.getByRole("button", { name: "Next voice interaction" })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Stop voice interaction" })).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
  await expect(composer).toHaveText(draft);

  // Stop releases speech continuity regardless of queue count. The existing
  // explicit choice and pin still lead; otherwise the viewed thread takes over.
  await page.setViewportSize({ width: 320, height: 780 });
  for (const count of [0, 2]) {
    for (const policy of ["viewed", "pinned", "explicit"] as const) {
      const id = `stop-${policy}-${count}`;
      const nextRecordingTarget = policy === "explicit" ? { threadId: explicitId, threadTitle: "Chosen thread D" } : null;
      const stopSettings = { ...settings, pinDefaultVoiceThread: policy !== "viewed" };
      await publishVoiceState(page, { phase: "speaking", settings: stopSettings, nextRecordingTarget,
        retainedVoiceTarget: { threadId: spokenId, threadTitle: "Spoken thread B", revision: 20 + count },
        queue: { ...queue, count, audibleCount: count }, active: { id, eventKind: "turn.completed", threadId: spokenId, threadTitle: "Spoken thread B",
          recognitionThreadId: null, recognitionThreadTitle: null, automatic: true, recording: null },
        actions: { ...base.actions, canStart: false, canStop: true, canSkip: true, canRecordDuringPlayback: true } });
      await expect(toolbar.locator(".voice-card-title")).toHaveText("Spoken thread B");
      // The idle shortcut can replace Stop, but a repeat tap must not select it.
      await tapAndRepeatAfterRemoval(page, toolbar.getByRole("button", { name: "Stop voice interaction", exact: true }));
      expected.push({ method: "stopPlayback", args: { expectedConnectionGeneration: 1, interactionId: id } });
      await expect.poll(calls).toEqual(expected);
      await expect(toolbar.locator(".voice-card-title")).toHaveText(policy === "viewed" ? "Viewed thread A" : policy === "pinned" ? "Pinned thread C" : "Chosen thread D");
      await expect(toolbar.getByRole("button", { name: /^(?:Target this thread:|Release voice target|Next voice interaction|Stop voice interaction)/u })).toHaveCount(policy === "viewed" ? 0 : 1);
      await expect(toolbar.getByRole("button", { name: "Start voice recording", exact: true })).toBeEnabled();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(await page.evaluate(() => ({ active: window.__voiceFixture.state.active, queue: window.__voiceFixture.state.queue,
        next: window.__voiceFixture.state.nextRecordingTarget, retained: window.__voiceFixture.state.retainedVoiceTarget?.threadId ?? null,
        settings: window.__voiceFixture.state.settings }))).toEqual({ active: null, queue: { ...queue, count: 0, audibleCount: 0, bytes: 0 },
        next: nextRecordingTarget, retained: policy === "viewed" ? viewedId : null, settings: stopSettings });
      await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
      await expect(composer).toHaveText(draft);
      await expect(composer).not.toBeFocused();
      await expectNoPageOverflow(page);
      if (count === 0) await capture(page, testInfo, `voice-stop-target-${policy}-320.png`);
    }
  }

  // The idle shortcut overrides the next destination without changing the pin,
  // and sits beside the infinity Start action when Keep listening is the default.
  const keepSettings = { ...settings, keepListeningByDefault: true };
  await publishVoiceState(page, { phase: "idle", active: null, settings: keepSettings,
    nextRecordingTarget: { threadId: explicitId, threadTitle: "Chosen thread D" },
    retainedVoiceTarget: null, actions: base.actions });
  const idleTarget = toolbar.getByRole("button", { name: "Target this thread: Viewed thread A", exact: true });
  const infinityStart = toolbar.getByRole("button", { name: "Start recording with Keep listening", exact: true });
  await expect(idleTarget).toBeEnabled();
  await expect(infinityStart.locator(".lucide-infinity")).toBeVisible();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-idle-target-infinity-320.png");
  // This is a deliberate new action after Stop, outside its 500 ms repeat-tap guard.
  await page.waitForTimeout(510);
  await tapAndRepeatAfterRemoval(page, idleTarget);
  expected.push({ method: "setNextRecordingTarget", args: { expectedConnectionGeneration: 1, threadId: viewedId, threadTitle: "Viewed thread A" } });
  await expect.poll(calls).toEqual(expected);
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Viewed thread A");
  await expect(idleTarget).toHaveCount(0);
  expect(await page.evaluate(() => window.__voiceFixture.state.settings)).toEqual(keepSettings);
  await expect(composer).toHaveText(draft);
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));

  await page.setViewportSize({ width: 480, height: 780 });
  await page.goto("/settings/voice");
  expected.length = 0;
  await playback("unpinned-stop", "speaking", false);
  await publishVoiceState(page, { settings: { ...settings, pinDefaultVoiceThread: false }, nextRecordingTarget: null,
    retainedVoiceTarget: { threadId: spokenId, threadTitle: "Spoken thread B", revision: 12 } });
  const repeat = await tapAndRepeatAfterRemoval(page, toolbar.getByRole("button", { name: "Stop voice interaction", exact: true }));
  expect(repeat.target).not.toBe("Release voice target");
  expected.push({ method: "stopPlayback", args: { expectedConnectionGeneration: 1, interactionId: "unpinned-stop" } });
  await expect.poll(calls).toEqual(expected);
  await expect(toolbar.getByRole("button", { name: "Release voice target", exact: true })).toHaveCount(0);
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Pinned thread C");
  expect(await page.evaluate(() => window.__voiceFixture.state.retainedVoiceTarget)).toBeNull();
  await expect(page).toHaveURL(/\/settings\/voice$/u);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await capture(page, testInfo, "voice-stop-default-without-viewed-thread-480.png");
  await publishVoiceState(page, { phase: "speaking", settings: { ...settings, pinDefaultVoiceThread: false, voiceThreadId: null, voiceThreadTitle: null },
    retainedVoiceTarget: { threadId: spokenId, threadTitle: "Spoken thread B", revision: 30 },
    queue: { ...queue, count: 0, audibleCount: 0, bytes: 0 }, active: { id: "stop-without-default", eventKind: "replay", threadId: spokenId,
      threadTitle: "Spoken thread B", recognitionThreadId: null, recognitionThreadTitle: null, automatic: false, recording: null },
    actions: { ...base.actions, canStart: false, canStop: true, canSkip: true, canRecordDuringPlayback: true } });
  await toolbar.getByRole("button", { name: "Stop voice interaction", exact: true }).tap();
  expected.push({ method: "stopPlayback", args: { expectedConnectionGeneration: 1, interactionId: "stop-without-default" } });
  await expect.poll(calls).toEqual(expected);
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Choose a thread");
  await expect(toolbar.getByRole("button", { name: "Release voice target", exact: true })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Start voice recording", exact: true })).toBeEnabled();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => window.__voiceFixture.state.retainedVoiceTarget)).toBeNull();
  await expect(page).toHaveURL(/\/settings\/voice$/u);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-stop-without-default-480.png");
});

test("large Android controls stay docked through idle, queued playback and recording", async ({ page }, testInfo) => {
  const workspace = path.join(loadE2ERunContext().workspacesDirectory, "large-voice-controls");
  await mkdir(workspace, { recursive: true });
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorkspaceDirectory(page, workspace);
  const pathToThread = await createDraftThread(page, "Review the release notes");
  const threadId = pathToThread.split("/").at(-1)!;
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 486, height: 1000 });
  const bar = page.getByRole("group", { name: "Voice controls", exact: true });
  const toggle = bar.getByRole("switch", { name: "Large voice controls" });
  const tiles = page.getByRole("group", { name: "Large voice controls" });
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(toggle).not.toBeChecked();
  await toggle.tap();
  await expect(toggle).toBeChecked();
  await expectNoPageOverflow(page);
  await page.setViewportSize({ width: 486, height: 1000 });
  const record = tiles.getByRole("button", { name: "Start voice recording" });
  await expect(record).toBeEnabled();
  const panel = (await tiles.boundingBox())!;
  const compact = (await bar.boundingBox())!;
  expect(panel.y + panel.height).toBeLessThan(compact.y);
  expect(compact.height).toBe(60);
  expect(await record.boundingBox()).toEqual(panel);
  await capture(page, testInfo, "large-voice-idle.png");

  const base = voiceFixtureState();
  await publishVoiceState(page, { phase: "speaking", queue: { ...base.queue, count: 12, audibleCount: 12, bytes: 1024 },
    active: { id: "large", eventKind: "turn.completed", threadId, threadTitle: "Review the release notes",
      recognitionThreadId: null, recognitionThreadTitle: null, automatic: true, recording: null },
    actions: { ...base.actions, canStop: true, canRecordDuringPlayback: true, canStart: false, canSkip: true } });
  const next = tiles.getByRole("button", { name: "Next voice interaction" });
  await expect(next).toBeEnabled();
  await expect(bar.getByRole("button", { name: "Next voice interaction" })).toBeEnabled();
  await expect(tiles.getByRole("button", { name: "Stop voice interaction" })).toBeEnabled();
  await expect(bar.locator(".voice-card-sub")).toContainText("12 queued");
  expect(await bar.locator(".voice-card-sub").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await tiles.boundingBox()).toEqual(panel);
  expect(await bar.boundingBox()).toEqual(compact);
  await capture(page, testInfo, "large-voice-playback.png");
  for (const width of [432, 412]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(toggle).toBeVisible({ visible: width === 432 });
    await expect(bar.getByRole("button", { name: "Next voice interaction" })).toBeEnabled();
    expect(await bar.locator(".voice-card-sub").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 486, height: 1000 });

  const repeat = await tapAndRepeatAfterRemoval(page, tiles.getByRole("button", { name: "Record reply" }));
  expect(repeat.target).toBe("Send voice recording");
  await expect(bar.locator(".voice-card-sub")).toHaveText("Listening·12 queued");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "sendRecording"))).toEqual([]);
  const keep = tiles.getByRole("button", { name: "Keep listening" });
  await keep.tap();
  await expect(bar.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-pressed", "true");
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  expect(await tiles.boundingBox()).toEqual(panel);
  expect(await bar.boundingBox()).toEqual(compact);
  await capture(page, testInfo, "large-voice-listening.png");

  await page.getByRole("button", { name: "Open thread navigation" }).tap();
  const drawer = page.getByRole("dialog", { name: "Thread navigation", exact: true });
  await expect(drawer).toBeVisible();
  const top = (await keep.boundingBox())!;
  const bottom = (await tiles.getByRole("button", { name: "Send voice recording" }).boundingBox())!;
  await page.touchscreen.tap(top.x + top.width / 2, (top.y + top.height + bottom.y) / 2);
  await expect(drawer).toBeVisible();
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  await keep.tap();
  await expect(keep).toHaveAttribute("aria-pressed", "false");
  await keep.tap();
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();

  await page.setViewportSize({ width: 420, height: 440 });
  expect((await tiles.boundingBox())!.height).toBe(116);
  await expectNoPageOverflow(page);
  await page.setViewportSize({ width: 740, height: 360 });
  await expectNoPageOverflow(page);
  const composer = page.locator(".composer").filter({ visible: true });
  const composerBox = (await composer.boundingBox())!;
  const row = (await tiles.boundingBox())!;
  expect(row.height).toBe(48);
  expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(row.y);
  await expect(composer.locator(".send-button")).toBeInViewport();
  let left = row.x;
  for (const name of ["Keep listening", "Cancel voice recording", "Send voice recording"]) {
    const action = tiles.getByRole("button", { name });
    await expect(action).toBeInViewport();
    const box = (await action.boundingBox())!;
    expect(box.y).toBe(row.y);
    expect(box.x).toBeGreaterThanOrEqual(left);
    left = box.x + box.width;
  }
  await capture(page, testInfo, "large-voice-landscape.png");

  await page.setViewportSize({ width: 360, height: 720 });
  await expect(toggle).toBeChecked();
  await expect(tiles.getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "large-voice-narrow.png");
  await toggle.tap();
  await expect(toggle).not.toBeChecked();
  await expect(tiles).toBeHidden();
  await expect(bar.locator(".voice-card-sub")).toHaveText("Listening·12 queued");
  await expect(bar.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-pressed", "true");

  // A hold changes the mode once. Lifting the finger must not submit the recording.
  const cdp = await page.context().newCDPSession(page);
  const hold = async (button: Locator, expected: number, silenceDuringHold = false) => {
    const box = (await button.boundingBox())!;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    if (silenceDuringHold) {
      await publishVoiceState(page, { phase: "recognizing", actions: { ...base.actions, canStart: false, canStop: true } });
    }
    await expect.poll(() => calls().then(actions => actions.length)).toBe(expected);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  const calls = () => page.evaluate(() => window.__voiceFixture.calls.filter(call =>
    call.method === "setContinuousDictation" || call.method === "sendRecording" || call.method === "startManualListen"));
  const listening = await page.evaluate(() => window.__voiceFixture.state);
  const send = bar.getByRole("button", { name: "Send voice recording" });
  await hold(send, 1);
  await expect(bar.getByRole("status")).toContainText("Continuous");
  await expect(send).toHaveAttribute("aria-description", "Hold to turn off continuous dictation");
  expect(await page.evaluate(() => window.__voiceFixture.state.phase)).toBe("listening");
  await send.tap();
  await expect.poll(() => page.evaluate(() => window.__voiceFixture.state.phase)).toBe("recognizing");
  await publishVoiceState(page, { phase: "waiting_for_update",
    settings: { ...listening.settings, waitForFirstUpdate: true },
    active: { ...listening.active!, continuous: true, recording: null },
    actions: { ...base.actions, canStart: false, canSkip: true, canStop: true } });
  await expect(bar.getByRole("status")).toContainText("Waiting for update");
  await expect(bar.getByRole("button", { name: "Listen now" })).toBeEnabled();
  await toggle.tap();
  await expect(tiles.getByRole("button", { name: "Listen now" })).toBeEnabled();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-continuous-wait.png");
  await publishVoiceState(page, { phase: "speaking",
    active: { ...listening.active!, id: "spoken-update", eventKind: "turn.progress", automatic: true, continuous: true, recording: null },
    actions: { ...base.actions, canStart: false, canSkip: true, canStop: true, canRecordDuringPlayback: true } });
  await expect(bar.getByRole("status")).toContainText("Speaking");
  await expect(bar.getByRole("button", { name: "Listen now" })).toBeEnabled();
  await expect(tiles.getByRole("button", { name: "Listen now" })).toBeEnabled();
  await expect(tiles.getByRole("button", { name: "Stop voice interaction" })).toBeEnabled();
  await expect(tiles.getByRole("button")).toHaveCount(2);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-continuous-speaking.png");
  await toggle.tap();
  await publishVoiceState(page, { phase: "listening", actions: listening.actions, active: { ...listening.active!,
    continuous: true, recording: { id: "next-recording", keepListening: false, reconnecting: false } } });
  await expect(bar.getByRole("status")).toContainText("Continuous");
  await expect(bar.getByRole("status")).toContainText("12 queued");
  await expect(bar.locator(".voice-card-queued")).toBeVisible();
  const sizes = await bar.locator(".voice-card-sub").evaluate(el => ({ content: el.scrollWidth, available: el.clientWidth }));
  expect(sizes.content).toBeLessThanOrEqual(sizes.available);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-continuous-narrow.png");
  await hold(send, 3);
  await expect(send).toHaveAttribute("aria-description", "Hold to turn on continuous dictation");
  expect(await page.evaluate(() => window.__voiceFixture.state.phase)).toBe("listening");
  // Silence can end capture while a finger is down. Only that existing press may finish.
  await hold(send, 4, true);
  await expect(send).toBeDisabled();
  await expect(bar.getByRole("status")).toContainText("Recognizing");
  await publishVoiceState(page, { phase: "idle", active: null, actions: base.actions, queue: base.queue });
  await toggle.tap();
  await hold(record, 5);
  await cdp.detach();
  expect(await calls()).toEqual([
    { method: "setContinuousDictation", args: { expectedConnectionGeneration: 1, recordingId: listening.active!.recording!.id, enabled: true } },
    { method: "sendRecording", args: { expectedConnectionGeneration: 1, recordingId: listening.active!.recording!.id } },
    { method: "setContinuousDictation", args: { expectedConnectionGeneration: 1, recordingId: "next-recording", enabled: false } },
    { method: "setContinuousDictation", args: { expectedConnectionGeneration: 1, recordingId: "next-recording", enabled: true } },
    { method: "startManualListen", args: { expectedConnectionGeneration: 1, threadId, threadTitle: "Review the release notes", continuous: true } },
  ]);
});

test("background recording announcements are opt-in and their preparation can be cancelled on a narrow screen", async ({ page }, testInfo) => {
  const workspace = path.join(loadE2ERunContext().workspacesDirectory, "voice-announcement");
  await mkdir(workspace, { recursive: true });
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorkspaceDirectory(page, workspace);
  const viewedPath = await createDraftThread(page, "Viewed while announcing");
  const draft = "Keep this draft while announcing another thread.";
  await fillAndPersistDraft(page, draft);
  const targetPath = await createDraftThread(page, "Recording destination");
  const targetId = targetPath.split("/").at(-1)!;
  await page.goto("/settings/voice");
  await page.setViewportSize({ width: 320, height: 780 });
  const toggle = page.getByRole("switch", { name: "Announce recording thread", exact: true });
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toHaveAccessibleDescription("Read the destination before a new headset or notification recording. Skip in-app starts, playback interruptions to reply, and automatic follow-up recording.");
  await toggle.tap();
  await expect(toggle).toBeChecked();
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "updateSettings"))).toEqual([
    { method: "updateSettings", args: { expectedConnectionGeneration: 1, expectedRevision: 0, patch: { announceRecordingThread: true } } },
  ]);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-announcement-setting-320.png");
  await page.goto(viewedPath);
  const toolbar = page.getByRole("group", { name: "Voice controls", exact: true });
  const base = voiceFixtureState();
  // Native publishes the validated destination's current title, even if the browser's inventory has an older one.
  await publishVoiceState(page, { phase: "announcing", active: { id: "announcement", eventKind: "manual", threadId: viewedPath.split("/").at(-1)!,
    threadTitle: "Earlier speech", recognitionThreadId: targetId, recognitionThreadTitle: "Renamed recording destination", automatic: false, recording: null },
    actions: { ...base.actions, canStart: false, canStop: true } });
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Renamed recording destination");
  await expect(toolbar.locator(".voice-card-sub")).toHaveText("Announcing thread…");
  await expect(toolbar.getByRole("button", { name: "Record reply" })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Next voice interaction" })).toHaveCount(0);
  const cancel = toolbar.getByRole("button", { name: "Cancel voice recording", exact: true });
  await expect(cancel).toBeEnabled();
  const box = (await cancel.boundingBox())!;
  expect(box.width).toBe(40);
  expect(box.height).toBe(40);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-announcement-before-cancel-320.png");
  await cancel.tap();
  await expect.poll(() => page.evaluate(() => window.__voiceFixture.calls.filter(call =>
    ["stopCurrentInteraction", "recordDuringPlayback", "skipCurrentPlayback", "startManualListen"].includes(call.method)))).toEqual([
    { method: "stopCurrentInteraction", args: { expectedConnectionGeneration: 1, interactionId: "announcement" } },
  ]);
  await expect(toolbar.locator(".voice-card-sub")).toContainText("Ready");
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
  await expect(page.getByRole("textbox", { name: "Message Scripted agent", exact: true })).toHaveText(draft);
  expect(await page.evaluate(() => window.__voiceFixture.state.settings.announceRecordingThread)).toBe(true);
  await capture(page, testInfo, "voice-announcement-after-cancel-320.png");
});

test("idle voice retains the reply destination until release or deliberate thread navigation", async ({ page }, testInfo) => {
  const workspace = path.join(loadE2ERunContext().workspacesDirectory, "voice-retained-target");
  await mkdir(workspace, { recursive: true });
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorkspaceDirectory(page, workspace);
  const viewedPath = await createDraftThread(page, "Viewed thread A");
  const viewedId = viewedPath.split("/").at(-1)!;
  const draft = "Keep the current thread and its draft.";
  await fillAndPersistDraft(page, draft);
  const retainedPath = await createDraftThread(page, "Last voice thread B");
  const chosenPath = await createDraftThread(page, "Chosen thread C");
  const retainedId = retainedPath.split("/").at(-1)!;
  const chosenId = chosenPath.split("/").at(-1)!;
  await page.goto(viewedPath);
  await page.setViewportSize({ width: 320, height: 780 });
  const toolbar = page.getByRole("group", { name: "Voice controls", exact: true });
  const composer = page.getByRole("textbox", { name: "Message Scripted agent", exact: true });
  const base = voiceFixtureState();
  const retain = async (revision: number) => {
    await publishVoiceState(page, { phase: "idle", active: null, queue: base.queue,
      settings: { ...base.settings, voiceThreadId: chosenId, voiceThreadTitle: "Chosen thread C" },
      retainedVoiceTarget: { threadId: retainedId, threadTitle: "Last voice thread B", revision }, idleTargetRevision: revision,
      actions: { ...base.actions, canReleaseRetainedTarget: true } });
  };
  const calls = () => page.evaluate(() => window.__voiceFixture.calls.filter(call =>
    ["releaseRetainedVoiceTarget", "startManualListen", "skipCurrentPlayback"].includes(call.method)));
  const expected: Awaited<ReturnType<typeof calls>> = [];
  const releaseTarget = toolbar.getByRole("button", { name: /^(?:Target this thread: .+|Release voice target)$/u });
  const stop = toolbar.getByRole("button", { name: "Stop voice interaction", exact: true });
  const mic = toolbar.getByRole("button", { name: "Start voice recording", exact: true });
  await publishVoiceState(page, { phase: "speaking", active: { id: "spoken-B", eventKind: "turn.completed", threadId: retainedId,
    threadTitle: "Last voice thread B", recognitionThreadId: retainedId, recognitionThreadTitle: "Last voice thread B", automatic: true, recording: null },
    actions: { ...base.actions, canStart: false, canStop: true, canSkip: true, canRecordDuringPlayback: true } });
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Last voice thread B");
  await expect(toolbar.locator(".voice-card-sub")).toContainText("Speaking");
  await expect(composer).toHaveText(draft);
  await capture(page, testInfo, "voice-retained-speaking-320.png");
  await publishVoiceState(page, { phase: "idle", active: null,
    settings: { ...base.settings, voiceThreadId: chosenId, voiceThreadTitle: "Chosen thread C" }, actions: base.actions });
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Last voice thread B");
  await expect(releaseTarget).toBeEnabled();
  await expect(releaseTarget).toHaveAccessibleName("Target this thread: Viewed thread A");
  await expect(releaseTarget).toHaveAttribute("title", "This thread");
  await expect(releaseTarget.locator(".lucide-locate")).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Next voice interaction", exact: true })).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  await mic.tap();
  expected.push({ method: "startManualListen", args: { expectedConnectionGeneration: 1, threadId: retainedId, threadTitle: "Last voice thread B" } });
  await expect.poll(calls).toEqual(expected);
  await expect(composer).toHaveText(draft);
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));

  // Native foreground context disappears in the background; the unchanged route on resume preserves B.
  await page.evaluate(({ viewedId }) => {
    window.__voiceFixture.setForeground({ visible: false, threadId: null, threadTitle: null, composerAvailable: false });
    window.__voiceFixture.setForeground({ visible: true, threadId: viewedId, threadTitle: "Viewed thread A", composerAvailable: true });
  }, { viewedId });
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Last voice thread B");
  const replyRevision = await page.evaluate(() => window.__voiceFixture.state.retainedVoiceTarget!.revision);
  const replyTargetBox = (await releaseTarget.boundingBox())!;
  const replyMicBox = (await mic.boundingBox())!;
  for (const box of [replyTargetBox, replyMicBox]) {
    expect(box.width).toBe(40);
    expect(box.height).toBe(40);
  }
  expect(replyTargetBox.x + replyTargetBox.width + 4).toBe(replyMicBox.x);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-retained-viewed-thread-320.png");
  await tapAndRepeatAfterRemoval(page, releaseTarget);
  expected.push({ method: "releaseRetainedVoiceTarget", args: { expectedConnectionGeneration: 1, expectedRetainedRevision: replyRevision } });
  await expect.poll(calls).toEqual(expected);
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Viewed thread A");
  await expect(releaseTarget).toHaveCount(0);
  expect(await page.evaluate(() => window.__voiceFixture.state.retainedVoiceTarget?.threadId)).toBe(viewedId);
  await page.evaluate(() => window.__voiceFixture.setForeground({ visible: false, threadId: null, threadTitle: null, composerAvailable: false }));
  expect(await page.evaluate(() => window.__voiceFixture.state.retainedVoiceTarget?.threadId)).toBe(viewedId);
  await page.evaluate(viewedId => window.__voiceFixture.setForeground({ visible: true, threadId: viewedId, threadTitle: "Viewed thread A", composerAvailable: true }), viewedId);
  await expect(releaseTarget).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => mic.boundingBox()).toEqual(replyMicBox);
  await expect(composer).toHaveText(draft);
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
  await mic.tap();
  expected.push({ method: "startManualListen", args: { expectedConnectionGeneration: 1, threadId: viewedId, threadTitle: "Viewed thread A" } });
  await expect.poll(calls).toEqual(expected);

  await retain(9);
  await page.goto(viewedPath);
  expected.length = 0;
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Last voice thread B");
  await expect(releaseTarget).toBeEnabled();
  expect(await calls()).toEqual(expected);
  await page.goto(chosenPath);
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Chosen thread C");
  await expect(releaseTarget).toHaveCount(0);
  expect(await page.evaluate(() => window.__voiceFixture.state.retainedVoiceTarget?.threadId)).toBe(chosenId);
  expect(await calls()).toEqual(expected);
  await mic.tap();
  expected.push({ method: "startManualListen", args: { expectedConnectionGeneration: 1, threadId: chosenId, threadTitle: "Chosen thread C" } });
  await expect.poll(calls).toEqual(expected);

  // With no viewed thread, the same icon explicitly releases the retained fallback.
  await page.goto("/settings/voice");
  // Reloads preserve the native fixture state, while its call log belongs to the new document.
  expected.length = 0;
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Chosen thread C");
  const retainedRevision = await page.evaluate(() => window.__voiceFixture.state.retainedVoiceTarget!.revision);
  expect(await calls()).toEqual(expected);
  await expect(releaseTarget).toBeEnabled();
  await expect(releaseTarget).toHaveAccessibleName("Release voice target");
  await expect(releaseTarget).toHaveAttribute("title", "Release voice target");
  await expect(releaseTarget.locator(".lucide-locate")).toBeVisible();
  const releaseBox = (await releaseTarget.boundingBox())!;
  await expect(stop).toHaveCount(0);
  const micBox = (await mic.boundingBox())!;
  for (const box of [releaseBox, micBox]) {
    expect(box.width).toBe(40);
    expect(box.height).toBe(40);
  }
  expect(releaseBox.x + releaseBox.width + 4).toBe(micBox.x);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-retained-before-release-320.png");
  await tapAndRepeatAfterRemoval(page, releaseTarget);
  expected.push({ method: "releaseRetainedVoiceTarget", args: { expectedConnectionGeneration: 1, expectedRetainedRevision: retainedRevision } });
  await expect.poll(calls).toEqual(expected);
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Chosen thread C");
  await expect(releaseTarget).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  await expect.poll(() => mic.boundingBox()).toEqual(micBox);
  expect(await calls()).toEqual(expected);
  await expect(page).toHaveURL(/\/settings\/voice$/u);
  await capture(page, testInfo, "voice-retained-after-release-320.png");

  await retain(9);
  await toolbar.getByRole("button", { name: "Choose target thread: Last voice thread B", exact: true }).tap();
  await page.getByRole("dialog", { name: "Choose target thread", exact: true }).getByRole("button", { name: "Chosen thread C", exact: true }).tap();
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Chosen thread C");
  await expect(releaseTarget).toHaveCount(0);
  expect(await calls()).toEqual(expected);
  expect(await page.evaluate(() => window.__voiceFixture.state.nextRecordingTarget)).toEqual({ threadId: chosenId, threadTitle: "Chosen thread C" });
  await expect.poll(() => mic.boundingBox()).toEqual(micBox);
  await capture(page, testInfo, "voice-retained-explicit-choice-320.png");
  await page.goto(viewedPath);
  // The Settings-stage calls were asserted before this second reload boundary.
  expected.length = 0;
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Chosen thread C");
  expect(await calls()).toEqual(expected);
  await mic.tap();
  expected.push({ method: "startManualListen", args: { expectedConnectionGeneration: 1, threadId: chosenId, threadTitle: "Chosen thread C" } });
  await expect.poll(calls).toEqual(expected);
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
  await expect(composer).toHaveText(draft);
});
