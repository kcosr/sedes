import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { NativeRecordingRecovery } from "../../src/client/voice/native-voice-plugin.js";
import { applicationPreferencesSchema } from "../../src/shared/protocol/application-preferences.js";
import { expect, test } from "./fixtures.js";
import { capture, createDraftThread, expectNoPageOverflow, fillAndPersistDraft, openSettingsPage, openWorkspaceDirectory, returnFromSettings, sendCurrentDraft } from "./helpers.js";
import { loadE2ERunContext } from "./run-context.js";
import { installVoiceFixture, openVoiceGroup, publishVoiceState, realtimePreferencesTest, voiceFixtureState } from "./voice-controls-fixture.js";

test("native dictation keeps its controls reachable on narrow screens and retains saved recovery while Off", async ({ page }, testInfo) => {
  const workspace = path.join(loadE2ERunContext().workspacesDirectory, "voice-controls");
  await mkdir(workspace, { recursive: true });
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorkspaceDirectory(page, workspace);
  const threadPath = await createDraftThread(page, "Voice navigation source");
  const threadId = threadPath.split("/").at(-1)!;
  const draft = "Keep my independently edited draft here.";
  await fillAndPersistDraft(page, draft);
  const otherThreadPath = await createDraftThread(page, "Voice navigation destination");
  const otherThreadId = otherThreadPath.split("/").at(-1)!;
  await fillAndPersistDraft(page, "A separate draft in the voice destination.");
  await page.goto(threadPath);
  const composer = page.getByRole("textbox", { name: "Message Scripted agent", exact: true });
  const toolbar = page.getByRole("group", { name: "Voice controls", exact: true });
  const heights: Record<string, number> = {};
  const viewports: Record<string, number> = {};
  const leftOffsets: Record<string, { tile: number; title: number; status: number }> = {};
  const topOffsets: Record<string, { title: number; status: number }> = {};
  const measureRow = async (state: string, actionCount = 3) => {
    viewports[state] = page.viewportSize()!.width;
    heights[state] = (await toolbar.boundingBox())!.height;
    expect(heights[state], `${state} preserves the compact single-row card`).toBe(60);
    const [tile, title, status] = await Promise.all([
      toolbar.locator(".voice-card-tile").boundingBox(), toolbar.locator(".voice-card-title").boundingBox(), toolbar.locator(".voice-card-sub").boundingBox(),
    ]);
    leftOffsets[state] = { tile: tile!.x, title: title!.x, status: status!.x };
    const row = (await toolbar.boundingBox())!;
    topOffsets[state] = { title: title!.y - row.y, status: status!.y - row.y };
    expect(leftOffsets[state], `${state} preserves the Ready-state icon and text positions`).toEqual(leftOffsets.idleBeforeRecording);
    expect(topOffsets[state].title, `${state} preserves the title baseline`).toBeCloseTo(topOffsets.idleBeforeRecording!.title, 1);
    expect(topOffsets[state].status, `${state} preserves the status baseline`).toBeCloseTo(topOffsets.idleBeforeRecording!.status, 1);
    expect(title!.x - tile!.x - tile!.width, `${state} keeps settings before the thread`).toBe(8);
    const actions = (await toolbar.locator(".voice-card-actions").boundingBox())!;
    expect(status!.y, `${state} keeps text beside the actions`).toBeLessThan(actions.y + actions.height);
    expect(status!.y + status!.height).toBeGreaterThan(actions.y);
    expect(await toolbar.locator(".voice-card-title").evaluate(el => getComputedStyle(el).fontSize)).toBe("15px");
    expect(await toolbar.locator(".voice-card-sub").evaluate(el => getComputedStyle(el).fontSize)).toBe("13px");
    expect(await toolbar.locator(".voice-card-actions > button").count()).toBe(actionCount);
  };
  await page.setViewportSize({ width: 320, height: 780 });
  await expect(toolbar).toBeVisible();
  await measureRow("idleBeforeRecording", 1);
  await capture(page, testInfo, "voice-ready-spacing-narrow.png");
  const base = voiceFixtureState();
  await publishVoiceState(page, { settings: { ...base.settings, onlyVoiceThread: true } });
  await expect(toolbar.locator(".voice-card-sub")).toHaveText("Default thread needed");
  await expect(toolbar.getByRole("button", { name: "Start voice recording", exact: true })).toBeEnabled();
  await measureRow("defaultThreadNeeded", 1);
  await capture(page, testInfo, "voice-default-thread-needed-narrow.png");
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  const filterSheet = page.getByRole("dialog", { name: "Voice", exact: true });
  await expect(filterSheet.getByRole("status")).toContainText("Automatic playback and listening are paused.");
  await expect(filterSheet.getByRole("switch", { name: "Only play from default thread", exact: true })).toBeChecked();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-default-thread-warning-sheet-narrow.png");
  await filterSheet.press("Escape");
  await expect(filterSheet).toHaveCount(0);
  await publishVoiceState(page, { settings: base.settings });
  await expect(toolbar.locator(".voice-card-sub")).toContainText("Ready");
  const idleChooser = toolbar.getByRole("button", { name: "Choose target thread: Voice navigation source", exact: true });
  await expect(idleChooser).toBeVisible();
  await toolbar.locator(".voice-card-title").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${threadPath}$`, "u"));
  const targetPicker = page.getByRole("dialog", { name: "Choose target thread", exact: true });
  await idleChooser.click();
  await expect(targetPicker).toHaveAttribute("data-slot", "popover-content");
  await expect(targetPicker.getByRole("searchbox", { name: "Search threads" })).not.toBeFocused();
  await targetPicker.getByRole("button", { name: "Voice navigation destination", exact: true }).click();
  await expect(targetPicker).toHaveCount(0);
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Voice navigation destination");
  await expect(page).toHaveURL(new RegExp(`${threadPath}$`, "u"));
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setNextRecordingTarget"))).toEqual([
    { method: "setNextRecordingTarget", args: { expectedConnectionGeneration: 1, threadId: otherThreadId, threadTitle: "Voice navigation destination" } },
  ]);
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => ["startManualListen", "retargetActiveRecognition", "updateSettings"].includes(call.method)))).toEqual([]);
  expect(await page.evaluate(() => ({ nextRecordingTarget: window.__voiceFixture.state.nextRecordingTarget,
    savedDefault: window.__voiceFixture.state.settings.voiceThreadId }))).toEqual({
    nextRecordingTarget: { threadId: otherThreadId, threadTitle: "Voice navigation destination" }, savedDefault: null,
  });
  await publishVoiceState(page, { nextRecordingTarget: null });
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Voice navigation source");
  await publishVoiceState(page, { settings: { ...base.settings, keepListeningByDefault: true } });
  const heldStart = toolbar.getByRole("button", { name: "Start recording with Keep listening", exact: true });
  await expect(heldStart.locator(".lucide-infinity")).toBeVisible();
  await expect(heldStart).not.toHaveAttribute("aria-pressed");
  await measureRow("idleKeepListeningDefault", 1);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-idle-keep-listening-default-narrow.png");
  const title = "Dictation for the release checklist and the remaining deployment verification";
  const active = { id: "interaction", eventKind: "manual", threadId: otherThreadId, threadTitle: title, recognitionThreadId: otherThreadId,
    recognitionThreadTitle: title, automatic: false, recording: { id: "recording", keepListening: false, reconnecting: false } };
  const startBox = (await heldStart.boundingBox())!;
  for (const phase of ["validating", "arming"] as const) {
    await publishVoiceState(page, { phase, active: { ...active, recording: null }, actions: { ...base.actions, canStart: false, canStop: true } });
    await expect(toolbar.getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
    await page.mouse.click(startBox.x + startBox.width / 2, startBox.y + startBox.height / 2);
    expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "stopCurrentInteraction"))).toEqual([]);
    await measureRow(phase);
  }
  await publishVoiceState(page, { phase: "listening", settings: base.settings, active, actions: { ...base.actions, canStart: false, canStop: true,
    canRetarget: true, canSetKeepListening: true, canSend: true, keepListeningBlockedReason: null } });
  const change = toolbar.getByRole("button", { name: `Change recording thread: ${title}` });
  await expect(toolbar.locator(".voice-card-title")).toHaveText(title);
  await expect(change.locator(".lucide-chevron-down")).toBeVisible();
  await expect(change).toHaveText("");
  // The title/status overlay navigates; only the separate chevron retargets.
  const titleBox = (await toolbar.locator(".voice-card-title").boundingBox())!;
  await page.mouse.click(titleBox.x + 12, titleBox.y + titleBox.height / 2);
  await expect(page).toHaveURL(new RegExp(`${otherThreadPath}$`, "u"));
  await expect(targetPicker).toHaveCount(0);
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "retargetActiveRecognition"))).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await change.click();
  await expect(targetPicker.getByRole("searchbox", { name: "Search threads" })).toBeFocused();
  await targetPicker.press("Escape");
  await expect(targetPicker).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 780 });
  await change.click();
  await expect(targetPicker).not.toContainText("Recognized text will be sent");
  await expect(targetPicker).toBeFocused();
  await expect(targetPicker.getByRole("searchbox", { name: "Search threads" })).not.toBeFocused();
  await capture(page, testInfo, "voice-thread-picker-mobile-browsing.png");
  await targetPicker.getByRole("button", { name: "Voice navigation source", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${otherThreadPath}$`, "u"));
  await expect(toolbar.getByRole("button", { name: /^Open thread:/u })).toBeVisible();
  const statusBox = (await toolbar.locator(".voice-card-sub").boundingBox())!;
  await page.mouse.click(statusBox.x + 12, statusBox.y + statusBox.height / 2);
  await expect(page).toHaveURL(new RegExp(`${threadPath}$`, "u"));
  await expect(targetPicker).toHaveCount(0);
  await expect(composer).toHaveText(draft);
  await toolbar.getByRole("button", { name: /^Change recording thread:/u }).click();
  await targetPicker.getByRole("button", { name: "Voice navigation destination", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${threadPath}$`, "u"));
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "retargetActiveRecognition").map(call => ({
    method: call.method, args: { expectedConnectionGeneration: call.args.expectedConnectionGeneration, recordingId: call.args.recordingId, threadId: call.args.threadId },
  })))).toEqual([
    { method: "retargetActiveRecognition", args: { expectedConnectionGeneration: 1, recordingId: "recording", threadId } },
    { method: "retargetActiveRecognition", args: { expectedConnectionGeneration: 1, recordingId: "recording", threadId: otherThreadId } },
  ]);
  await publishVoiceState(page, { active });
  const keep = toolbar.getByRole("button", { name: "Keep listening", exact: true });
  await expect(keep).toHaveAttribute("aria-pressed", "false");
  await measureRow("ordinaryListening", 4);
  const send = toolbar.getByRole("button", { name: "Send voice recording" });
  const cancel = toolbar.getByRole("button", { name: "Cancel voice recording" });
  const targetThisThread = toolbar.getByRole("button", { name: "Target this thread: Voice navigation source", exact: true });
  await expect(targetThisThread.locator(".lucide-locate")).toBeVisible();
  await expect(targetThisThread).toHaveAttribute("title", "This thread");
  expect(await toolbar.locator(".voice-card-actions > button").evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label"))))
    .toEqual(["Target this thread: Voice navigation source", "Keep listening", "Cancel voice recording", "Send voice recording"]);
  const assertSafeKeepToggle = async () => {
    await expect(keep).toHaveAttribute("aria-pressed", "false");
    await expect(send).toBeEnabled();
    const ordinaryKeep = (await keep.boundingBox())!;
    const ordinaryCancel = (await cancel.boundingBox())!;
    await keep.focus();
    await keep.press("Space");
    await expect(keep).toHaveAttribute("aria-pressed", "true");
    await expect(keep).toBeFocused();
    await expect(send).toBeVisible();
    await expect.poll(() => keep.boundingBox()).toEqual(ordinaryKeep);
    await expect.poll(() => cancel.boundingBox()).toEqual(ordinaryCancel);
    // A second tap at the original infinity coordinates toggles it off;
    // Cancel must never move into this hit region when the mode changes.
    await page.mouse.click(ordinaryKeep.x + ordinaryKeep.width / 2, ordinaryKeep.y + ordinaryKeep.height / 2);
    await expect(keep).toHaveAttribute("aria-pressed", "false");
    await expect(send).toBeEnabled();
    await expect.poll(() => keep.boundingBox()).toEqual(ordinaryKeep);
    await expect.poll(() => cancel.boundingBox()).toEqual(ordinaryCancel);
    expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "stopCurrentInteraction"))).toEqual([]);
    await keep.press("Space");
    await expect(keep).toHaveAttribute("aria-pressed", "true");
  };
  await assertSafeKeepToggle();
  await expect(send).toBeVisible();
  await expect(toolbar).toContainText("Listening");
  await expect(toolbar).not.toContainText(/elapsed|segment|\d+:\d+/iu);
  const tile = toolbar.getByRole("button", { name: "Open voice controls" });
  await expect(tile.locator(".voice-card-menu-mark")).toBeVisible();
  await expect(tile.locator(".lucide-mic")).toBeVisible();
  const body = toolbar.getByRole("button", { name: `Open thread: ${title}` });
  const assertVisualFocusOrder = async (withSizeSwitch = false) => {
    const size = toolbar.getByRole("switch", { name: "Large voice controls" });
    const controls = [tile, body, change, ...(withSizeSwitch ? [size] : []), targetThisThread, keep, cancel, send];
    let previous: Awaited<ReturnType<typeof tile.boundingBox>> = null;
    await tile.focus();
    for (const [index, control] of controls.entries()) {
      await expect(control).toBeFocused();
      // The Open thread button overlays both text lines. Its visible title is
      // before the separate inline picker, which owns its own hit region.
      const current = (await (control === body ? toolbar.locator(".voice-card-title") : control).boundingBox())!;
      if (previous) {
        const sameRow = current.y < previous.y + previous.height && previous.y < current.y + current.height;
        if (sameRow) expect(current.x, "Tab moves right across the row").toBeGreaterThanOrEqual(previous.x + previous.width);
        else throw new Error("Voice controls unexpectedly wrapped to another row");
      }
      previous = current;
      if (index < controls.length - 1) await page.keyboard.press("Tab");
    }
  };
  await assertVisualFocusOrder();
  const controlGaps: Record<string, { titleTarget: number | null; textActions: number; targetKeep: number | null; keepCancel: number; cancelSend: number }> = {};
  const measureControlGaps = async (state: string) => {
    const target = toolbar.locator(".voice-card-target");
    const [bodyBox, titleBox, targetBox, shortcutBox, keepBox, cancelBox, sendBox] = await Promise.all([
      toolbar.locator(".voice-card-text").boundingBox(), toolbar.locator(".voice-card-title").boundingBox(), await target.count() ? target.boundingBox() : null,
      await targetThisThread.count() ? targetThisThread.boundingBox() : null,
      keep.boundingBox(), cancel.boundingBox(), send.boundingBox(),
    ]);
    for (const box of [bodyBox, targetBox, shortcutBox, keepBox, cancelBox, sendBox].filter(box => box !== null)) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    }
    for (const box of [shortcutBox, keepBox!, cancelBox!, sendBox!].filter(box => box !== null)) {
      expect(box.width).toBe(40);
      expect(box.height).toBe(40);
    }
    if (targetBox) {
      expect(targetBox.width).toBe(24);
      expect(targetBox.height).toBe(24);
      expect((await target.locator("svg").boundingBox())!.width).toBe(14);
      expect(await target.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest("button") === element;
      })).toBe(true);
    }
    return controlGaps[state] = {
      titleTarget: targetBox ? targetBox.x - titleBox!.x - titleBox!.width : null,
      textActions: (await toolbar.locator(".voice-card-size").boundingBox() ?? shortcutBox ?? keepBox)!.x - bodyBox!.x - bodyBox!.width,
      targetKeep: shortcutBox ? keepBox!.x - shortcutBox.x - shortcutBox.width : null,
      keepCancel: cancelBox!.x - keepBox!.x - keepBox!.width,
      cancelSend: sendBox!.x - cancelBox!.x - cancelBox!.width,
    };
  };
  const [tileBox, bodyBox, changeBox, shortcutBox, keepBox, cancelBox, sendBox] = await Promise.all([
    tile.boundingBox(), body.boundingBox(), change.boundingBox(), targetThisThread.boundingBox(), keep.boundingBox(), cancel.boundingBox(), send.boundingBox(),
  ]);
  expect(tileBox!.y + tileBox!.height / 2).toBeCloseTo(bodyBox!.y + bodyBox!.height / 2, 1);
  expect(tileBox!.x + tileBox!.width + 8).toBe(bodyBox!.x);
  expect(bodyBox!.x + bodyBox!.width + 4).toBe(shortcutBox!.x);
  expect(shortcutBox!.x + shortcutBox!.width + 4).toBe(keepBox!.x);
  expect(changeBox!.x).toBeGreaterThan(bodyBox!.x);
  expect(changeBox!.x + changeBox!.width).toBeLessThanOrEqual(bodyBox!.x + bodyBox!.width);
  expect(keepBox!.x + keepBox!.width + 4).toBeLessThanOrEqual(cancelBox!.x);
  expect(sendBox!.x - cancelBox!.x - cancelBox!.width).toBe(4);
  const phaseBox = (await toolbar.locator(".voice-card-phase").boundingBox())!;
  const infinityBox = (await keep.locator("svg").boundingBox())!;
  expect(phaseBox.x + phaseBox.width).toBeLessThanOrEqual(bodyBox!.x + bodyBox!.width);
  expect(await toolbar.locator(".voice-card-sub").evaluate(status => status.scrollWidth <= status.clientWidth)).toBe(true);
  expect(infinityBox.y + infinityBox.height / 2).toBe(tileBox!.y + tileBox!.height / 2);
  expect(await toolbar.locator(".voice-card-title > span").evaluate(title => title.scrollWidth > title.clientWidth)).toBe(true);
  expect(keepBox!.height).toBe(cancelBox!.height);
  expect(keepBox!.width).toBe(cancelBox!.width);
  expect(keepBox!.y).toBe(cancelBox!.y);
  expect(await keep.evaluate(button => getComputedStyle(button).borderRadius)).toBe(await cancel.evaluate(button => getComputedStyle(button).borderRadius));
  for (const box of [tileBox!, bodyBox!, changeBox!, shortcutBox!, keepBox!, cancelBox!, sendBox!]) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  }
  await measureRow("heldListening", 4);
  expect(await measureControlGaps("heldListening")).toEqual({ titleTarget: 2, textActions: 4, targetKeep: 4, keepCancel: 4, cancelSend: 4 });
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-held-listening-narrow.png");

  // The shortcut uses the same recording-retarget command as the picker. A
  // held native persistence acknowledgement keeps all four actions stationary,
  // even with queued replies; a failed write leaves the same recording intact.
  const queue = { ...base.queue, count: 2, audibleCount: 2, bytes: 2048 };
  const heldRecording = { ...active.recording, keepListening: true };
  await publishVoiceState(page, { active: { ...active, automatic: true, recording: heldRecording }, queue });
  const callsBeforeShortcut = await page.evaluate(() => window.__voiceFixture.calls.length);
  const shortcutCommand = { method: "retargetActiveRecognition", args: {
    expectedConnectionGeneration: 1, recordingId: "recording", threadId, threadTitle: "Voice navigation source",
  } };
  await page.evaluate(() => window.__voiceFixture.holdRetarget());
  await targetThisThread.click();
  await expect(targetThisThread).toBeDisabled();
  await expect(targetThisThread).toBeFocused();
  await expect(keep).toBeDisabled();
  await expect(send).toBeDisabled();
  await expect(cancel).toBeEnabled();
  await expect.poll(() => targetThisThread.boundingBox()).toEqual(shortcutBox);
  await page.mouse.click(shortcutBox!.x + shortcutBox!.width / 2, shortcutBox!.y + shortcutBox!.height / 2);
  expect(await page.evaluate(index => window.__voiceFixture.calls.slice(index), callsBeforeShortcut)).toEqual([shortcutCommand]);
  expect(await page.evaluate(() => ({ active: window.__voiceFixture.state.active, queue: window.__voiceFixture.state.queue })))
    .toEqual({ active: { ...active, automatic: true, recording: heldRecording }, queue });
  await expect(composer).not.toBeFocused();
  await measureRow("listeningRetargetPending", 4);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-listening-retarget-pending-narrow.png");
  await page.evaluate(() => window.__voiceFixture.settleRetarget("Unable to persist the recording target."));
  await expect(toolbar.locator(".voice-card-title")).toHaveText("Unable to persist the recording target.");
  await expect(targetThisThread).toBeEnabled();
  await expect(targetThisThread).toBeFocused();
  await expect(cancel).toBeEnabled();
  await expect(toolbar.locator(".voice-card-sub")).toContainText("2 queued");
  expect(await page.evaluate(() => ({ recording: window.__voiceFixture.state.active?.recording,
    target: window.__voiceFixture.state.active?.recognitionThreadId, queue: window.__voiceFixture.state.queue })))
    .toEqual({ recording: heldRecording, target: otherThreadId, queue });

  await page.evaluate(() => window.__voiceFixture.holdRetarget());
  await targetThisThread.evaluate(button => {
    button.addEventListener("click", event => Reflect.set(window, "voiceShortcutClickAt", event.timeStamp), { once: true });
  });
  await targetThisThread.focus();
  await targetThisThread.press("Enter");
  await expect(targetThisThread).toBeDisabled();
  await expect(targetThisThread).toBeFocused();
  await expect(cancel).toBeEnabled();
  await page.evaluate(() => window.__voiceFixture.settleRetarget());
  await expect(targetThisThread).toHaveCount(0);
  await expect(keep).toBeFocused();
  // A repeat tap in the shortcut's former position must not open the chooser or
  // navigate after the confirmed destination expands into the freed space.
  // Pin the repeat interval, while using the browser's actual hit target, so
  // coordinator scheduling cannot turn this into a tap outside the 500 ms guard.
  await page.evaluate(({ x, y }) => {
    const repeat = new MouseEvent("click", { bubbles: true, detail: 1, clientX: x, clientY: y });
    Object.defineProperty(repeat, "timeStamp", { value: Number(Reflect.get(window, "voiceShortcutClickAt")) + 100 });
    document.elementFromPoint(x, y)!.dispatchEvent(repeat);
  }, { x: shortcutBox!.x + shortcutBox!.width / 2, y: shortcutBox!.y + shortcutBox!.height / 2 });
  await expect(targetPicker).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${threadPath}$`, "u"));
  await expect(composer).toHaveText(draft);
  await expect(composer).not.toBeFocused();
  await expect(keep).toBeFocused();
  await expect(tile.locator(".lucide-mic")).toBeVisible();
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  await expect(keep).toBeEnabled();
  await expect(cancel).toBeEnabled();
  await expect(send).toBeEnabled();
  expect(await toolbar.locator(".voice-card-actions > button").evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label"))))
    .toEqual(["Keep listening", "Cancel voice recording", "Send voice recording"]);
  await measureRow("listeningRetargetConfirmed");
  expect(await measureControlGaps("listeningRetargetConfirmed"))
    .toEqual({ titleTarget: 2, textActions: 4, targetKeep: null, keepCancel: 4, cancelSend: 4 });
  expect(await page.evaluate(() => ({ phase: window.__voiceFixture.state.phase, active: window.__voiceFixture.state.active,
    queue: window.__voiceFixture.state.queue }))).toEqual({ phase: "listening", active: { ...active, recording: heldRecording,
    recognitionThreadId: threadId, recognitionThreadTitle: "Voice navigation source" }, queue });
  expect(await page.evaluate(index => window.__voiceFixture.calls.slice(index), callsBeforeShortcut)).toEqual([shortcutCommand, shortcutCommand]);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-listening-retarget-confirmed-narrow.png");
  await publishVoiceState(page, { active: { ...active, recording: heldRecording }, queue: base.queue });
  await expect(targetThisThread).toBeVisible();

  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 780 });
    await publishVoiceState(page, { active });
    await assertSafeKeepToggle();
    await assertVisualFocusOrder(width === 1280);
    if (width === 360) {
      await measureRow("heldListening360", 4);
      const cardBox = (await toolbar.boundingBox())!;
      expect(cardBox.x).toBe(9);
      expect(width - cardBox.x - cardBox.width).toBe(9);
      expect(await measureControlGaps("heldListening360")).toEqual({ titleTarget: 2, textActions: 4, targetKeep: 4, keepCancel: 4, cancelSend: 4 });
      expect(await toolbar.locator(".voice-card-sub").evaluate(status => status.scrollWidth <= status.clientWidth)).toBe(true);
      await capture(page, testInfo, "voice-held-listening-360.png");
    }
    await expectNoPageOverflow(page);
  }

  await page.setViewportSize({ width: 480, height: 780 });
  const widerDock = (await page.locator(".voice-dock").boundingBox())!;
  expect(widerDock.width).toBeGreaterThanOrEqual(360);
  expect(widerDock.width).toBeLessThanOrEqual(599);
  await expect(change).toBeVisible();
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  await expect(cancel).toBeEnabled();
  await expect(send).toBeEnabled();
  await measureRow("heldListening480", 4);
  await expect(toolbar.getByRole("switch", { name: "Large voice controls" })).toBeHidden();
  expect(await measureControlGaps("heldListening480")).toEqual({ titleTarget: 2, textActions: 4, targetKeep: 4, keepCancel: 4, cancelSend: 4 });
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-held-listening-wider.png");
  await page.setViewportSize({ width: 500, height: 780 });
  await expect(toolbar.getByRole("switch", { name: "Large voice controls" })).toBeVisible();
  await assertVisualFocusOrder(true);
  expect(await measureControlGaps("heldListening500")).toEqual({ titleTarget: 2, textActions: 4, targetKeep: 4, keepCancel: 4, cancelSend: 4 });
  await page.setViewportSize({ width: 320, height: 780 });

  // Native disables retargeting while a Keep listening change is pending.
  // With that chooser absent, every remaining control keeps its normal gap.
  await publishVoiceState(page, { actions: { ...base.actions, canStart: false, canStop: true,
    canRetarget: false, canSetKeepListening: false, canSend: false, keepListeningBlockedReason: "operation_pending" } });
  await expect(change).toHaveCount(0);
  await expect(keep).toBeDisabled();
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  await expect(keep).toHaveAttribute("title", "A voice action is in progress");
  await expect(cancel).toBeEnabled();
  await expect(send).toBeDisabled();
  await expect(toolbar).toContainText("Listening");
  await expect(targetThisThread).toBeDisabled();
  await measureRow("heldListeningMutationPending", 4);
  expect(await measureControlGaps("heldListeningMutationPending")).toEqual({ titleTarget: null, textActions: 4, targetKeep: 4, keepCancel: 4, cancelSend: 4 });
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-held-listening-pending-narrow.png");
  await publishVoiceState(page, { actions: { ...base.actions, canStart: false, canStop: true,
    canRetarget: true, canSetKeepListening: true, canSend: true, keepListeningBlockedReason: null } });
  await expect(change).toBeVisible();
  await expect(keep).toBeEnabled();

  await publishVoiceState(page, { active: { ...active, recording: { id: "recording", keepListening: true, reconnecting: true } } });
  const reconnectingHint = toolbar.locator(".voice-card-reconnecting");
  const reconnectingIcon = toolbar.locator(".voice-card-title-reconnecting");
  const reconnectingSeparator = toolbar.locator(".voice-card-sub > .voice-card-dot");
  await expect(reconnectingHint).toHaveText("Reconnecting");
  // A narrow four-action row shows reconnecting in the title instead of
  // clipping the phase word with an appended hint.
  await expect(reconnectingHint).not.toBeVisible();
  await expect(reconnectingIcon).toBeVisible();
  await expect(reconnectingSeparator).toHaveCount(1);
  await expect(reconnectingSeparator).not.toBeVisible();
  await expect(toolbar.locator(".voice-card-phase")).toHaveText("Listening");
  const [listeningPhase, listeningStatus] = await Promise.all([
    toolbar.locator(".voice-card-phase").boundingBox(), toolbar.locator(".voice-card-sub").boundingBox(),
  ]);
  expect(listeningPhase!.x + listeningPhase!.width).toBeLessThanOrEqual(listeningStatus!.x + listeningStatus!.width);
  expect(await toolbar.locator(".voice-card-sub").evaluate(status => status.scrollWidth <= status.clientWidth)).toBe(true);
  await expect(toolbar.locator(".voice-card-title")).toHaveAttribute("title", `${title} · Reconnecting`);
  await expect(toolbar.getByRole("status")).toContainText("Reconnecting");
  await expect(toolbar).toContainText("Listening");
  await expect(send).toBeEnabled();
  await expect(cancel).toBeEnabled();
  await expectNoPageOverflow(page);
  await measureRow("reconnecting", 4);
  await capture(page, testInfo, "voice-reconnecting-narrow.png");
  await page.setViewportSize({ width: 480, height: 780 });
  await expect(reconnectingHint).toBeVisible();
  await expect(reconnectingIcon).not.toBeVisible();
  await expect(reconnectingSeparator).toBeVisible();
  expect(await toolbar.locator(".voice-card-sub").evaluate(status => status.scrollWidth <= status.clientWidth)).toBe(true);
  await measureRow("reconnecting480", 4);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-reconnecting-wider.png");
  await page.setViewportSize({ width: 500, height: 780 });
  await expect(toolbar.getByRole("switch", { name: "Large voice controls" })).toBeVisible();
  await expect(reconnectingHint).toBeVisible();
  expect((await toolbar.locator(".voice-card-text").boundingBox())!.width).toBeGreaterThanOrEqual(200);
  expect(await toolbar.locator(".voice-card-sub").evaluate(status => status.scrollWidth <= status.clientWidth)).toBe(true);
  await expectNoPageOverflow(page);
  await page.setViewportSize({ width: 320, height: 780 });
  await expect(composer).toHaveText(draft);
  for (const [width, held] of [[320, false], [320, true], [360, false], [360, true], [1280, false], [1280, true]] as const) {
    await page.setViewportSize({ width, height: 780 });
    await publishVoiceState(page, { phase: "listening", active: { ...active, recording: { ...active.recording, keepListening: held } },
      actions: { ...base.actions, canStart: false, canStop: true, canRetarget: true, canSetKeepListening: true, canSend: true, keepListeningBlockedReason: null } });
    const originalSend = (await send.boundingBox())!;
    const originalCancel = (await cancel.boundingBox())!;
    await send.click();
    await expect(toolbar).toContainText("Recognizing…");
    await expect(targetThisThread).toHaveCount(0);
    await expect(keep).toBeDisabled();
    await expect(send).toBeDisabled();
    await expect.poll(() => cancel.boundingBox()).toEqual(originalCancel);
    await page.mouse.click(originalSend.x + originalSend.width / 2, originalSend.y + originalSend.height / 2);
    await expect(toolbar).toContainText("Recognizing…");
    expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "stopCurrentInteraction"))).toEqual([]);
    if (width === 320) await capture(page, testInfo, `voice-finishing-${held ? "held" : "ordinary"}-recording-narrow.png`);
    await publishVoiceState(page, { phase: "submitting", actions: { ...base.actions, canStart: false, canStop: true } });
    await expect.poll(() => toolbar.getByRole("button", { name: "Stop voice interaction" }).boundingBox()).toEqual(originalCancel);
    await page.mouse.click(originalSend.x + originalSend.width / 2, originalSend.y + originalSend.height / 2);
    await expect(toolbar).toContainText("Sending…");
    expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "stopCurrentInteraction"))).toEqual([]);
  }
  await page.setViewportSize({ width: 320, height: 780 });
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "sendRecording"))).toEqual(
    Array.from({ length: 6 }, () => ({ method: "sendRecording", args: { expectedConnectionGeneration: 1, recordingId: "recording" } })),
  );
  // Native keeps ordinary live work out of recordingRecovery while its admission
  // POST is in flight. The original interaction remains independently stoppable.
  await publishVoiceState(page, { phase: "submitting",
    active: { ...active, recording: { id: "recording", keepListening: true, reconnecting: false } },
    actions: { ...base.actions, canStart: false, canStop: true }, recordingRecovery: null });
  await expect(toolbar).toContainText("Sending…");
  await expect(toolbar.getByRole("button", { name: "Stop voice interaction" })).toBeEnabled();
  await expect(toolbar.locator(".voice-card-target")).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Discard saved dictation" })).toHaveCount(0);
  await expect(toolbar).not.toContainText("Saved dictation");
  await measureRow("liveSendSubmitting");
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-live-send-submitting-narrow.png");

  const saved: NativeRecordingRecovery = { recordingId: "recording", revision: 4, threadId: otherThreadId, threadTitle: title, stage: "interrupted",
    reason: "Voice was turned off before recognition finished.", hasUnrecognizedAudio: true, captureIncomplete: true,
    canRetryRecognition: false, canSend: false, canCopyRecognizedText: true, canDiscard: true, admission: null };
  await publishVoiceState(page, { active: null, phase: "off", readiness: "off", ready: false,
    settings: { ...base.settings, audioMode: "off" }, actions: { ...base.actions, canStart: false }, recordingRecovery: saved });
  await expect(toolbar).toContainText("Saved dictation");
  await expect(toolbar.getByRole("button", { name: "Retry saved dictation" })).toBeDisabled();
  await expect(toolbar.getByRole("button", { name: "Discard saved dictation" })).toBeEnabled();
  await expect(toolbar.getByRole("button", { name: "Start voice recording" })).toHaveCount(0);
  const savedLabel = toolbar.locator(".voice-card-saved-label");
  const savedLabelBounds = await savedLabel.evaluate(label => ({ right: label.getBoundingClientRect().right, parentRight: label.parentElement!.getBoundingClientRect().right }));
  expect(savedLabelBounds.right).toBeLessThanOrEqual(savedLabelBounds.parentRight);
  const savedTargets = await Promise.all([
    toolbar.locator(".voice-card-tile").boundingBox(), toolbar.locator(".voice-card-body").boundingBox(),
    toolbar.getByRole("button", { name: "Retry saved dictation" }).boundingBox(),
    toolbar.getByRole("button", { name: "Discard saved dictation" }).boundingBox(), toolbar.getByRole("button", { name: "Send saved dictation" }).boundingBox(),
  ]);
  for (const [index, target] of savedTargets.entries()) {
    expect(target!.width).toBeGreaterThanOrEqual(40);
    expect(target!.height).toBeGreaterThanOrEqual(40);
    expect(target!.x + target!.width).toBeLessThanOrEqual(320);
    if (index > 2) expect(target!.x).toBeGreaterThanOrEqual(savedTargets[index - 1]!.x + savedTargets[index - 1]!.width);
  }
  expect(savedTargets[3]!.x - savedTargets[2]!.x - savedTargets[2]!.width).toBeGreaterThanOrEqual(4);
  expect(savedTargets[4]!.x - savedTargets[3]!.x - savedTargets[3]!.width).toBeGreaterThanOrEqual(4);
  await expectNoPageOverflow(page);
  await measureRow("savedOff");
  await capture(page, testInfo, "voice-saved-dictation-off-narrow.png");
  await publishVoiceState(page, { phase: "recordingRecovery", settings: base.settings,
    actions: { ...base.actions, canStart: false, canResume: true } });
  await expect(toolbar.getByRole("button", { name: "Resume voice", exact: true })).toBeVisible();
  const resumeLabelBounds = await savedLabel.evaluate(label => ({ right: label.getBoundingClientRect().right, parentRight: label.parentElement!.getBoundingClientRect().right }));
  expect(resumeLabelBounds.right).toBeLessThanOrEqual(resumeLabelBounds.parentRight);
  for (const width of [334, 344, 360, 378]) {
    await page.setViewportSize({ width, height: 780 });
    const bounds = await savedLabel.evaluate(label => ({ right: label.getBoundingClientRect().right, parentRight: label.parentElement!.getBoundingClientRect().right }));
    expect(bounds.right, `Saved label fits beside Resume at ${width}px`).toBeLessThanOrEqual(bounds.parentRight);
    const [resume, discard, slot] = await Promise.all([
      toolbar.getByRole("button", { name: "Resume voice", exact: true }).boundingBox(),
      toolbar.getByRole("button", { name: "Discard saved dictation" }).boundingBox(), toolbar.getByRole("button", { name: "Send saved dictation" }).boundingBox(),
    ]);
    expect(discard!.x - resume!.x - resume!.width, `Resume/Discard gap at ${width}px`).toBeGreaterThanOrEqual(4);
    expect(slot!.x - discard!.x - discard!.width, `Discard/Send gap at ${width}px`).toBeGreaterThanOrEqual(4);
    await measureRow(`savedResume${width}`);
    await expectNoPageOverflow(page);
  }
  await page.setViewportSize({ width: 320, height: 780 });
  await publishVoiceState(page, { phase: "off", settings: { ...base.settings, audioMode: "off" }, actions: { ...base.actions, canStart: false } });
  await page.reload();
  await expect(toolbar).toContainText("Saved dictation");
  await toolbar.getByRole("button", { name: "Open voice controls" }).click();
  const sheet = page.getByRole("dialog", { name: "Voice", exact: true });
  await expect(sheet).toContainText("Needs transcription");
  await expect(sheet.getByRole("button", { name: "Copy text" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Add to composer" })).toBeDisabled();
  await expect(sheet.getByRole("button", { name: "Add to composer" })).toHaveAccessibleDescription("Finish transcription to add to the composer.");
  await expect(sheet.getByText("Finish transcription to add to the composer.", { exact: true })).toBeVisible();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-recovery-transcription-needed-narrow.png");
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(composer).toHaveText(draft);

  await publishVoiceState(page, { phase: "recordingRecovery", ready: true, readiness: "ready", settings: base.settings,
    recordingRecovery: { ...saved, revision: 5, canRetryRecognition: true } });
  const savedRetryBox = (await toolbar.getByRole("button", { name: "Retry saved dictation" }).boundingBox())!;
  const interruptedDiscardBox = (await toolbar.getByRole("button", { name: "Discard saved dictation" }).boundingBox())!;
  await toolbar.getByRole("button", { name: "Retry saved dictation" }).click();
  await expect(toolbar).toContainText("Transcribing…");
  await expect(toolbar.getByRole("button", { name: /Stop voice interaction|Cancel voice recording/ })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Discard saved dictation" })).toBeEnabled();
  await measureRow("savedRecognizing");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "retryRecordingRecognition").at(-1))).toEqual({
    method: "retryRecordingRecognition", args: { expectedConnectionGeneration: 1, recordingId: "recording", expectedRecoveryRevision: 5 },
  });
  await publishVoiceState(page, { phase: "off", active: null, ready: false, readiness: "off", settings: { ...base.settings, audioMode: "off" },
    recordingRecovery: { ...saved, revision: 7, stage: "ready", reason: null, hasUnrecognizedAudio: false, canRetryRecognition: false, canSend: true } });
  await expect(toolbar).toContainText("Ready to send");
  await expect(toolbar).toContainText("Recording interrupted");
  await expect(toolbar.getByRole("button", { name: "Send saved dictation" })).toBeEnabled();
  await expect.poll(() => toolbar.getByRole("button", { name: "Discard saved dictation" }).boundingBox()).toEqual(interruptedDiscardBox);
  await page.mouse.click(savedRetryBox.x + savedRetryBox.width / 2, savedRetryBox.y + savedRetryBox.height / 2);
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "discardRecording"))).toEqual([]);
  await expectNoPageOverflow(page);
  await measureRow("readyOff");
  await capture(page, testInfo, "voice-ready-dictation-off-narrow.png");
  const savedSendBox = (await toolbar.getByRole("button", { name: "Send saved dictation" }).boundingBox())!;
  const savedDiscardBox = (await toolbar.getByRole("button", { name: "Discard saved dictation" }).boundingBox())!;
  expect(savedSendBox.x - savedDiscardBox.x - savedDiscardBox.width).toBeGreaterThanOrEqual(4);
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  await expect(sheet).toBeVisible();
  const recovery = sheet.getByRole("region", { name: "Saved dictation", exact: true });
  const sendSaved = recovery.getByRole("button", { name: "Send", exact: true });
  await expect(recovery).toContainText("Recording interrupted");
  await expect(sendSaved).toBeEnabled();
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "sendRecoveredRecording"))).toEqual([]);
  await sendSaved.scrollIntoViewIfNeeded();
  await expect(recovery.getByRole("status")).toBeInViewport();
  await expect(sendSaved).toBeInViewport();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-interrupted-dictation-recovery-narrow.png");
  await sendSaved.click();
  await expect(sheet).toContainText("Sending…");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "sendRecoveredRecording"))).toEqual([
    { method: "sendRecoveredRecording", args: { expectedConnectionGeneration: 1, recordingId: "recording", expectedRecoveryRevision: 7 } },
  ]);
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(toolbar).toContainText("Sending…");
  await expect(toolbar.getByRole("button", { name: /Stop voice interaction|Cancel voice recording/ })).toHaveCount(0);
  await measureRow("savedSubmitting");
  await expect(toolbar.getByRole("button", { name: "Discard saved dictation" })).toBeEnabled();
  await expect.poll(() => toolbar.getByRole("button", { name: "Discard saved dictation" }).boundingBox()).toEqual(savedDiscardBox);
  await page.mouse.click(savedSendBox.x + savedSendBox.width / 2, savedSendBox.y + savedSendBox.height / 2);
  await expect(toolbar).toContainText("Sending…");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "discardRecording"))).toEqual([]);
  await publishVoiceState(page, { recordingRecovery: { ...saved, revision: 9, stage: "rejected", reason: "The server rejected this input.",
    hasUnrecognizedAudio: false, captureIncomplete: false, canRetryRecognition: false, canSend: false } });
  await expect.poll(() => toolbar.getByRole("button", { name: "Discard saved dictation" }).boundingBox()).toEqual(savedDiscardBox);
  await page.mouse.click(savedSendBox.x + savedSendBox.width / 2, savedSendBox.y + savedSendBox.height / 2);
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "discardRecording"))).toEqual([]);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-saved-rejected-narrow.png");
  await toolbar.getByRole("button", { name: "Discard saved dictation" }).click();
  // Discarding asks first; the saved dictation stays until confirmed.
  const discardConfirmation = page.getByRole("dialog", { name: "Discard saved dictation?", exact: true });
  await expect(discardConfirmation).toContainText("Discarding deletes this saved dictation from this device.");
  await expect(discardConfirmation.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "discardRecording"))).toEqual([]);
  await capture(page, testInfo, "voice-discard-confirmation-narrow.png");
  await discardConfirmation.getByRole("button", { name: "Discard dictation", exact: true }).click();
  await expect(discardConfirmation).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Discard saved dictation" })).toHaveCount(0);
  expect(await page.evaluate(() => ({ active: window.__voiceFixture.state.active, saved: window.__voiceFixture.state.recordingRecovery }))).toEqual({ active: null, saved: null });
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "discardRecording"))).toEqual([
    { method: "discardRecording", args: { expectedConnectionGeneration: 1, recordingId: "recording", expectedRecoveryRevision: 9 } },
  ]);
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "stopCurrentInteraction"))).toEqual([]);
  await publishVoiceState(page, { phase: "listening", settings: base.settings, ready: true, readiness: "ready",
    active: { ...active, id: "new-interaction", recording: { id: "new-recording", keepListening: false, reconnecting: false, speechDetected: true } },
    actions: { ...base.actions, canStart: false, canStop: true, canRetarget: true, canSetKeepListening: false, keepListeningBlockedReason: "saved_recording_pending" },
    recordingRecovery: { ...saved, recordingId: "older-recording", revision: 9, stage: "admitting", hasUnrecognizedAudio: false, captureIncomplete: false, canRetryRecognition: false,
      admission: { mutationId: "original-input", status: "uncertain", cancelled: false } } });
  const savedAccess = toolbar.getByRole("button", { name: "Saved dictation", exact: true });
  await expect(savedAccess).toBeVisible();
  const savedAccessBox = await savedAccess.boundingBox();
  expect(savedAccessBox!.height).toBe(40);
  expect(savedAccessBox!.width).toBe(40);
  await expect(keep).toHaveAttribute("title", "Resolve saved dictation first");
  await expect(savedAccess).toHaveAttribute("title", "Saved dictation");
  const savedMarker = savedAccess.locator(".voice-card-saved-indicator");
  const speechMarker = savedAccess.locator(".voice-card-rec");
  await expect(savedMarker).toBeVisible();
  await expect(speechMarker).toBeVisible();
  const [savedBounds, speechBounds] = await Promise.all([savedMarker.boundingBox(), speechMarker.boundingBox()]);
  expect(savedBounds!.x + savedBounds!.width).toBeLessThan(speechBounds!.x);
  await measureRow("olderSavedDuringRecording", 4);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-saved-access-during-recording-narrow.png");
  await expect(composer).toHaveText(draft);
  await testInfo.attach("voice-row-heights", { body: JSON.stringify({ viewports, originalRowHeight: 60, heights }, null, 2), contentType: "application/json" });
  await testInfo.attach("voice-row-text-offsets", { body: JSON.stringify({ viewports, leftOffsets, topOffsets }, null, 2), contentType: "application/json" });
  await testInfo.attach("voice-recording-control-gaps", { body: JSON.stringify({ viewports, controlGaps }, null, 2), contentType: "application/json" });

  // All four modes fit on narrow screens; speech content has its own menu.
  await publishVoiceState(page, { phase: "idle", active: null, recordingRecovery: null, settings: base.settings, actions: base.actions });
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  const voiceSheet = page.getByRole("dialog", { name: "Voice", exact: true });
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 780 });
    const modePicker = voiceSheet.getByRole("radiogroup", { name: "Audio mode" });
    await expect(modePicker.getByRole("radio")).toHaveCount(4);
    for (const mode of ["Off", "Input", "Speak", "Realtime"]) {
      const box = (await voiceSheet.getByRole("radio", { name: mode, exact: true }).boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(68); expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await expect(voiceSheet.getByRole("switch", { name: "Recording cues" })).toBeChecked();
    const speechVolume = voiceSheet.getByRole("slider", { name: "Voice volume" });
    await expect(speechVolume).toHaveValue("100");
    await speechVolume.scrollIntoViewIfNeeded();
    await capture(page, testInfo, `voice-quick-playback-${width}.png`);
    await voiceSheet.getByRole("combobox", { name: "Read aloud" }).click();
    const choices = page.getByRole("listbox");
    await expect(choices.getByRole("option")).toHaveCount(3);
    const menu = (await choices.boundingBox())!;
    expect(menu.x).toBeGreaterThanOrEqual(0); expect(menu.x + menu.width).toBeLessThanOrEqual(width);
    await expectNoPageOverflow(page);
    await capture(page, testInfo, `voice-speech-content-${width}.png`);
    await choices.getByRole("option", { name: "Summaries" }).click();
    await expect(voiceSheet.getByRole("combobox", { name: "Read aloud" })).toContainText("Summaries");
    await voiceSheet.getByRole("radio", { name: "Input", exact: true }).click();
    await expect(voiceSheet.getByRole("combobox", { name: "Read aloud" })).toHaveCount(0);
    await expect(voiceSheet.getByRole("switch", { name: "Record after notifications", exact: true })).toBeChecked();
    const environment = voiceSheet.getByRole("combobox", { name: "Dictation environment" });
    await expect(environment).toHaveValue(width === 320 ? "quiet" : "everyday");
    const preset = width === 320 ? "everyday" : "loud";
    await environment.selectOption(preset);
    await expect(environment).toHaveValue(preset);
    expect((await environment.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expectNoPageOverflow(page);
    await capture(page, testInfo, `voice-input-mode-${width}.png`);
    await voiceSheet.getByRole("radio", { name: "Speak", exact: true }).click();
    await expect(voiceSheet.getByRole("combobox", { name: "Read aloud" })).toContainText("Summaries");
  }
  await page.setViewportSize({ width: 320, height: 780 });
  await publishVoiceState(page, { clientConnectionToken: "a".repeat(43), realtime: { ...base.realtime, availability: "available" } });
  await voiceSheet.getByRole("radio", { name: "Realtime", exact: true }).click();
  await expect(voiceSheet.getByRole("combobox", { name: "Audio routing" })).toBeVisible();
  await expect(voiceSheet.getByRole("status")).toHaveText("Choose a default thread for thread calls.");
  await expect(voiceSheet.getByRole("switch", { name: "Record after notifications", exact: true })).toHaveCount(0);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-realtime-default-needed-narrow.png");
  await voiceSheet.press("Escape");
  await expect(toolbar.getByRole("button", { name: "Start default thread call", exact: true })).toBeDisabled();
  await expect(toolbar.getByRole("button", { name: "Start GPT call", exact: true })).toBeEnabled();
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  await voiceSheet.getByRole("radio", { name: "Speak", exact: true }).click();
  await expect(voiceSheet.getByRole("combobox", { name: "Read aloud" })).toContainText("Summaries");
  await voiceSheet.press("Escape");

  // Voice and General edit one device-local default without starting or
  // retargeting a recording; the sidebar immediately follows either editor.
  await page.setViewportSize({ width: 1280, height: 900 });
  const recordingCalls = () => page.evaluate(() => window.__voiceFixture.calls.filter(call =>
    call.method === "startManualListen" || call.method === "retargetActiveRecognition"));
  const previousRecordingCalls = await recordingCalls();
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  await voiceSheet.getByRole("button", { name: "Default thread", exact: true }).click();
  const defaultPicker = page.getByRole("dialog", { name: "Default thread", exact: true });
  await defaultPicker.getByRole("button", { name: "Voice navigation destination", exact: true }).click();
  await expect(defaultPicker).toHaveCount(0);
  await expect(voiceSheet.getByRole("button", { name: "Default thread", exact: true })).toHaveAccessibleDescription("Voice navigation destination");
  await voiceSheet.press("Escape");
  await expect(page.getByTestId("default-thread-row")).toContainText("Voice navigation destination");
  await page.getByTestId("desktop-sidebar").getByTestId("settings-trigger").click();
  await expect(page).toHaveURL(/\/settings\/general$/u);
  const defaultSetting = page.getByRole("region", { name: "Default thread", exact: true });
  await defaultSetting.getByRole("button", { name: "Voice navigation destination", exact: true }).click();
  await defaultPicker.getByRole("button", { name: "Voice navigation source", exact: true }).click();
  await expect(defaultSetting.getByRole("button", { name: "Voice navigation source", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__voiceFixture.state.settings.voiceThreadId)).toBe(threadId);
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  await expect(voiceSheet.getByRole("button", { name: "Default thread", exact: true })).toHaveAccessibleDescription("Voice navigation source");
  await voiceSheet.press("Escape");
  expect(await recordingCalls()).toEqual(previousRecordingCalls);
});

test("saved dictation appends to its original composer without losing drafts or truncating text", async ({ page }, testInfo) => {
  const workspace = path.join(loadE2ERunContext().workspacesDirectory, "voice-composer-recovery");
  await mkdir(workspace, { recursive: true });
  await installVoiceFixture(page);
  await openWorkspaceDirectory(page, workspace);
  const originalPath = await createDraftThread(page, "Dictation destination");
  const originalId = originalPath.split("/").at(-1)!;
  await fillAndPersistDraft(page, "Existing destination draft.");
  const otherPath = await createDraftThread(page, "Other draft stays separate");
  await fillAndPersistDraft(page, "Keep this other draft.");
  await page.setViewportSize({ width: 320, height: 780 });
  const composer = page.getByRole("textbox", { name: "Message Scripted agent", exact: true });
  const toolbar = page.getByRole("group", { name: "Voice controls", exact: true });
  const sheet = page.getByRole("dialog", { name: "Voice", exact: true });
  const saved: NativeRecordingRecovery = { recordingId: "composer-recovery", revision: 1, threadId: originalId,
    threadTitle: "Dictation destination", stage: "ready", reason: "Microphone unavailable.", captureIncomplete: true,
    hasUnrecognizedAudio: false, canRetryRecognition: false, canSend: true, canCopyRecognizedText: true, canDiscard: true, admission: null };
  await publishVoiceState(page, { phase: "recordingRecovery", active: null, recordingRecovery: saved });
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  const recovery = sheet.getByRole("region", { name: "Saved dictation", exact: true });
  await expect(recovery).toContainText("Recording interrupted");
  await expect(recovery.getByRole("button", { name: "Copy text", exact: true })).toBeVisible();
  await recovery.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-recovery-actions-narrow.png");
  const firstSaved = page.waitForResponse(response => response.request().method() === "PUT" &&
    response.url().endsWith(`/threads/${originalId}/draft`) && response.ok() &&
    response.request().postDataJSON().text === "Existing destination draft.\n\nRecovered dictation text.");
  await recovery.getByRole("button", { name: "Add to composer", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${originalPath}$`, "u"));
  await expect(composer).toHaveText("Existing destination draft.\n\nRecovered dictation text.", { useInnerText: true });
  await firstSaved;
  expect(await page.evaluate(() => window.__voiceFixture.state.recordingRecovery?.recordingId)).toBe(saved.recordingId);
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => ["sendRecoveredRecording", "discardRecording"].includes(call.method)))).toEqual([]);
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Added to composer", exact: true })).toBeDisabled();
  await sheet.press("Escape");

  // A pending autosave must not make the recovery action read an older server draft.
  let releaseSave!: () => void;
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  let sawSave!: () => void;
  const saveStarted = new Promise<void>(resolve => { sawSave = resolve; });
  let blocked = false;
  await page.route(`**/api/threads/${originalId}/draft`, async route => {
    if (route.request().method() === "PUT" && !blocked) { blocked = true; sawSave(); await saveGate; }
    await route.continue();
  });
  const unsaved = "My latest unsaved edits.";
  const recoveredSaved = page.waitForResponse(response => response.request().method() === "PUT" &&
    response.url().endsWith(`/threads/${originalId}/draft`) && response.ok() &&
    response.request().postDataJSON().text === `${unsaved}\n\nMore recovered words.`);
  await composer.fill(unsaved);
  await saveStarted;
  try {
    await page.evaluate(() => { window.__voiceFixture.recoveredText = "More recovered words."; });
    await publishVoiceState(page, { recordingRecovery: { ...saved, recordingId: "second-recording" } });
    await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
    await sheet.getByRole("button", { name: "Add to composer", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(composer).toHaveText(`${unsaved}\n\nMore recovered words.`, { useInnerText: true });
  } finally { releaseSave(); }
  await recoveredSaved;
  await page.reload();
  await expect(composer).toHaveText(`${unsaved}\n\nMore recovered words.`, { useInnerText: true });

  await page.evaluate(() => { window.__voiceFixture.recoveredText = "é".repeat(131_072); });
  await publishVoiceState(page, { recordingRecovery: { ...saved, recordingId: "oversized-recording" } });
  await toolbar.getByRole("button", { name: "Open voice controls", exact: true }).click();
  await sheet.getByRole("button", { name: "Add to composer", exact: true }).click();
  await expect(sheet).toContainText("This dictation does not fit in the composer. Copy the text instead.");
  expect(await page.evaluate(() => window.__voiceFixture.state.recordingRecovery?.recordingId)).toBe("oversized-recording");
  await sheet.press("Escape");
  await expect(composer).toHaveText(`${unsaved}\n\nMore recovered words.`, { useInnerText: true });
  await page.goto(otherPath);
  await expect(composer).toHaveText("Keep this other draft.");
});

realtimePreferencesTest("reply playback stays reachable on touch and Realtime uses the Voice bar", async ({ page, browser }, testInfo) => {
  const workspace = path.join(loadE2ERunContext().workspacesDirectory, "voice-replay");
  await mkdir(workspace, { recursive: true });
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorkspaceDirectory(page, workspace);
  const threadPath = await createDraftThread(page, "Voice replay");
  const threadId = threadPath.split("/").at(-1)!;
  // This script completes in two short steps and gives the footer its fullest content, including the tok/s rate.
  await fillAndPersistDraft(page, "Measure turn throughput");
  await sendCurrentDraft(page);
  const turn = page.locator(".conversation-turn").last();
  await expect(turn).toHaveAttribute("data-turn-status", "completed");
  const turnId = (await turn.getAttribute("data-turn-id"))!;
  const speakCalls = () => page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "speakReply"));
  const displayedCall = { method: "speakReply", args: { expectedConnectionGeneration: 1, threadId, turnId, threadTitle: "Voice replay",
    variant: "full", text: "The measured response is complete." } };
  const toolbar = page.getByRole("group", { name: "Voice controls", exact: true });
  const cardStatus = toolbar.locator(".voice-card-sub");
  const speak = turn.getByRole("button", { name: "Play response aloud", exact: true });
  const footerStatus = (text: string) => turn.getByRole("status").filter({ hasText: new RegExp(`^${text}$`, "u") });
  const base = voiceFixtureState();

  await speak.click();
  await expect(footerStatus("Queued to play")).toHaveClass("sr-only");
  await expect(speak.locator(".lucide-check")).toBeVisible();
  await expect(cardStatus).toContainText("Speaking");
  await expect(cardStatus).toContainText("Replay");
  expect(await speakCalls()).toEqual([displayedCall]);
  await capture(page, testInfo, "voice-replay-playing.png");

  // Tapping while this turn's replay plays succeeds and, as in native, adds nothing to the queue.
  await speak.click();
  await expect.poll(speakCalls).toEqual([displayedCall, displayedCall]);
  await expect(footerStatus("Queued to play")).toHaveCount(1);
  await expect(speak.locator(".lucide-check")).toBeVisible();
  expect(await page.evaluate(() => window.__voiceFixture.state.queue.count)).toBe(0);
  await expect(cardStatus).not.toContainText("queued");
  await toolbar.getByRole("button", { name: "Stop voice interaction", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "stopPlayback"))).toEqual([
    { method: "stopPlayback", args: { expectedConnectionGeneration: 1, interactionId: `replay:${turnId}` } },
  ]);

  // Behind another notice the displayed reply is queued.
  await publishVoiceState(page, { phase: "speaking", active: { id: "notice", eventKind: "turn.completed", threadId, threadTitle: "Voice replay",
    recognitionThreadId: null, recognitionThreadTitle: null, automatic: true, recording: null },
    actions: { ...base.actions, canStart: false, canStop: true, canSkip: true, canRecordDuringPlayback: true } });
  await speak.click();
  await expect(cardStatus).toContainText("1 queued");
  expect((await speakCalls()).at(-1)).toEqual(displayedCall);
  await publishVoiceState(page, { settings: { ...base.settings, audioMode: "off" } });
  await expect(speak).toHaveCount(0);
  await publishVoiceState(page, { settings: { ...base.settings, audioMode: "input" } });
  await expect(speak).toBeVisible();

  const touchContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL as string,
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const touchPage = await touchContext.newPage();
    await installVoiceFixture(touchPage);
    await touchPage.goto(threadPath);
    const footer = touchPage.getByTestId(`turn-fork-${turnId}`);
    const touchSpeak = footer.getByRole("button", { name: "Play response aloud", exact: true });
    await expect(touchSpeak).toBeVisible();
    await expect(footer.locator(".turn-throughput")).toBeVisible();
    await footer.scrollIntoViewIfNeeded();
    const measure = () => footer.locator(".turn-fork-controls").evaluate(controls => ({
      width: controls.getBoundingClientRect().width,
      buttons: Array.from(controls.querySelectorAll("button"), button => {
        const box = button.getBoundingClientRect();
        return { name: button.getAttribute("aria-label")!, left: box.left, right: box.right, width: box.width, height: box.height };
      }),
    }));
    const expectReachable = (layout: Awaited<ReturnType<typeof measure>>) => {
      for (const [index, action] of layout.buttons.entries()) {
        expect(action.width, `${action.name} width`).toBeGreaterThanOrEqual(44);
        expect(action.height, `${action.name} height`).toBeGreaterThanOrEqual(44);
        expect(action.left, `${action.name} left`).toBeGreaterThanOrEqual(0);
        expect(action.right, `${action.name} right`).toBeLessThanOrEqual(390);
        // Touch footers pack their actions with no gap, so a hidden action leaves none behind.
        if (index > 0) expect(Math.abs(action.left - layout.buttons[index - 1]!.right), `${action.name} gap`).toBeLessThanOrEqual(0.5);
      }
    };
    const on = await measure();
    const names = on.buttons.map(action => action.name);
    expect(names.indexOf("Play response aloud")).toBe(names.indexOf("Copy response") + 1);
    expectReachable(on);
    await expectNoPageOverflow(touchPage);
    await capture(touchPage, testInfo, "voice-replay-footer-touch.png");

    await publishVoiceState(touchPage, { settings: { ...base.settings, audioMode: "off" } });
    await expect(touchSpeak).toHaveCount(0);
    const off = await measure();
    expect(off.buttons.map(action => action.name)).toEqual(names.filter(name => name !== "Play response aloud"));
    expect(on.width - off.width).toBeCloseTo(44, 0);
    expectReachable(off);
    await expectNoPageOverflow(touchPage);
    await capture(touchPage, testInfo, "voice-replay-footer-touch-off.png");
  } finally {
    await touchContext.close();
  }

  await page.setViewportSize({ width: 320, height: 780 });
  await publishVoiceState(page, { phase: "idle", active: null, queue: base.queue, actions: base.actions });
  const actions = toolbar.locator(".voice-card-actions");
  const dictation = actions.getByRole("button", { name: "Start voice recording", exact: true });
  await expect(dictation).toBeEnabled();
  const ordinarySlot = (await dictation.boundingBox())!;
  const typedSend = page.locator(".composer-footer .send-group").getByRole("button", { name: "Send message", exact: true });
  await expect(typedSend).toBeDisabled();
  const chatSendPosition = (await typedSend.boundingBox())!.x;
  const startGptCall = actions.getByRole("button", { name: "Start GPT call", exact: true });
  const startThreadCall = actions.getByRole("button", { name: "Start default thread call", exact: true });
  const hangUp = actions.getByRole("button", { name: "Hang up", exact: true });
  const slot = { x: ordinarySlot.x, width: ordinarySlot.width, height: ordinarySlot.height };
  const rightmostSlot = async () => {
    const box = (await actions.getByRole("button").last().boundingBox())!;
    return { x: box.x, width: box.width, height: box.height };
  };
  await publishVoiceState(page, { phase: "off", active: null, originClientId: null, clientConnectionToken: "a".repeat(43),
    settings: { ...base.settings, audioMode: "realtime" },
    realtime: { ...base.realtime, availability: "available" } });
  await expect(startGptCall).toBeEnabled();
  await expect(startGptCall.locator(".voice-card-wave[data-static]")).toBeVisible();
  await expect.poll(async () => {
    const box = await startGptCall.boundingBox();
    return box && { width: box.width, height: box.height };
  }).toEqual({ width: slot.width, height: slot.height });
  await expect(startThreadCall).toBeDisabled();
  await expect(startThreadCall.locator(".lucide-phone")).toBeVisible();
  await expect(cardStatus).toHaveText("Choose a default thread for thread calls.");
  await expect.poll(rightmostSlot).toEqual(slot);
  await expect(typedSend).toBeDisabled();
  await startGptCall.click();
  await expect(cardStatus).toHaveText("Connecting call…");
  await expect(hangUp).toBeEnabled();
  await expect(hangUp.locator(".lucide-phone")).toBeVisible();
  await expect.poll(rightmostSlot).toEqual(slot);
  const callStarts = () => page.evaluate(() => window.__voiceFixture.calls
    .filter(call => call.method === "startRealtimeCall").map(call => call.args));
  const audioStarts = await callStarts();
  expect(audioStarts.map(args => args.target)).toEqual(["responses"]);
  expect(audioStarts[0]).not.toHaveProperty("video");
  expect(audioStarts[0]).not.toHaveProperty("keepSharingWithScreenOff");
  const connecting = await page.evaluate(() => window.__voiceFixture.state.realtime);
  expect(connecting.target).toEqual({ kind: "responses" });
  const cost = toolbar.getByRole("button", { name: /^Estimated voice cost/ });
  const camera = actions.getByRole("button", { name: "Share camera", exact: true });
  await expect(cost).toHaveCount(0);
  await publishVoiceState(page, { realtime: { ...connecting, phase: "active",
    timing: { activeMilliseconds: 120_000, standbyMilliseconds: 120_000, videoMilliseconds: 0 } } });
  await expect(cardStatus).toHaveText("Call active");
  await expect(cost).toHaveText("$0.14");
  await expect(camera).toHaveCount(0);
  await actions.getByRole("button", { name: "Mute microphone", exact: true }).click();
  await expect(actions.getByRole("button", { name: "Unmute microphone", exact: true })).toBeEnabled();
  const composer = page.getByRole("textbox", { name: "Message Scripted agent", exact: true });
  await composer.fill("A typed draft during the call.");
  await expect(typedSend).toBeEnabled();
  await expect.poll(rightmostSlot).toEqual(slot);
  expect((await typedSend.boundingBox())!.x).toBe(chatSendPosition);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-realtime-active-narrow.png");
  await cost.click();
  const breakdown = page.getByRole("dialog", { name: "Estimated voice cost" });
  await expect(breakdown).toContainText("5¢/min");
  await expect(breakdown).toContainText("2¢/min");
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-realtime-cost-narrow.png");
  await breakdown.getByRole("button", { name: "Close cost details" }).click();
  await expect(breakdown).toBeHidden();
  await expect(cost).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 900 });
  await publishVoiceState(page, { realtime: { ...connecting, phase: "active", standby: true,
    timing: { activeMilliseconds: 420_000, standbyMilliseconds: 60_000, videoMilliseconds: 0 } } });
  await expect(cost).toHaveText("$0.37");
  await cost.focus();
  await page.keyboard.press("Enter");
  await expect(breakdown).toContainText("$0.37");
  await capture(page, testInfo, "voice-realtime-cost-wide.png");
  await page.keyboard.press("Escape");
  await expect(cost).toBeFocused();
  await page.setViewportSize({ width: 320, height: 780 });
  await hangUp.click();
  await expect(cost).toHaveCount(0);
  await expect(startGptCall).toBeEnabled();
  await expect(startThreadCall).toBeDisabled();
  await expect(composer).toHaveText("A typed draft during the call.");

  await publishVoiceState(page, { settings: { ...base.settings, audioMode: "realtime", voiceThreadId: threadId, voiceThreadTitle: "Voice replay" } });
  await expect(startThreadCall).toBeEnabled();
  await expect(startGptCall).toBeEnabled();
  await expect(cardStatus).toHaveText("Ready · Realtime");
  await expect.poll(rightmostSlot).toEqual(slot);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-realtime-ready-narrow.png");
  await toolbar.getByRole("button", { name: "Open voice controls" }).click();
  const quickSheet = page.getByRole("dialog", { name: "Voice", exact: true });
  await expect(quickSheet.getByRole("slider", { name: "Voice volume" })).toBeVisible();
  await quickSheet.getByRole("button", { name: "All voice settings" }).click();
  await openVoiceGroup(page, "Realtime calls");
  const video = page.getByRole("switch", { name: "Video support" });
  const shareWhileLocked = page.getByRole("switch", { name: "Keep sharing with screen off" });
  await expect(video).not.toBeChecked();
  await expect(shareWhileLocked).toHaveCount(0);
  await video.click();
  await expect(video).toBeChecked();
  await expect(shareWhileLocked).not.toBeChecked();
  await shareWhileLocked.click();
  await expect(shareWhileLocked).toBeChecked();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-screen-off-320.png");
  await returnFromSettings(page);
  await startThreadCall.click();
  await expect(cardStatus).toHaveText("Connecting call…");
  await expect(camera).toHaveCount(0);
  const secondCall = await page.evaluate(() => window.__voiceFixture.state.realtime);
  const videoStarts = await callStarts();
  expect(videoStarts.map(args => args.target)).toEqual(["responses", "thread"]);
  expect(videoStarts[1]).toMatchObject({ video: true, keepSharingWithScreenOff: true });
  expect(secondCall.target).toEqual({ kind: "thread", threadId, threadTitle: "Voice replay" });
  await publishVoiceState(page, { realtime: { ...secondCall, phase: "active", videoAvailable: true,
    timing: { activeMilliseconds: 0, standbyMilliseconds: 0, videoMilliseconds: 0 } } });
  await expect(cardStatus).toHaveText("Call active");
  await expect(cost).toHaveText("$0.00");
  await expect.poll(rightmostSlot).toEqual(slot);
  await expectNoPageOverflow(page);
  await page.setViewportSize({ width: 360, height: 780 });
  const cameraCalls = () => page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "openRealtimeCamera"));
  expect(await cameraCalls()).toEqual([]);
  await camera.click();
  await expect(camera).toBeFocused();
  expect(await cameraCalls()).toEqual([{ method: "openRealtimeCamera",
    args: { expectedConnectionGeneration: 1, expectedRealtimeGeneration: secondCall.generation } }]);
  // The camera can send while GPT-Live waits for speech. The tile owns Stop.
  await publishVoiceState(page, { realtime: { ...secondCall, phase: "active", videoAvailable: true, videoSharing: true, standby: true,
    timing: { activeMilliseconds: 600_000, standbyMilliseconds: 0, videoMilliseconds: 120_000 } } });
  await expect(cardStatus).toHaveText("Sharing camera · Standby");
  await expect(actions.getByRole("button", { name: "Sharing camera", exact: true })).toBeDisabled();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-camera-sharing-standby-360.png");
  // After Stop only previously accrued video time contributes to the estimate.
  await publishVoiceState(page, { realtime: { ...secondCall, phase: "active", videoAvailable: true, standby: true,
    timing: { activeMilliseconds: 600_000, standbyMilliseconds: 0, videoMilliseconds: 120_000 } } });
  await actions.getByRole("button", { name: "Mute microphone", exact: true }).click();
  await expect(cardStatus).toHaveText("Call standby · Muted");
  await expect(cost).toHaveText("$0.54");
  await expect(hangUp).toBeEnabled();
  await expect(camera).toBeEnabled();
  expect(await cardStatus.evaluate(status => status.scrollWidth <= status.clientWidth)).toBe(true);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-realtime-camera-360.png");
  await cost.click();
  await expect(breakdown).toContainText("With video");
  await expect(breakdown).toContainText("02:00");
  await expect(breakdown).toContainText("+2¢/min");
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-realtime-camera-cost-360.png");
  await page.keyboard.press("Escape");
  await expect(cost).toBeFocused();
  await page.setViewportSize({ width: 320, height: 780 });
  await page.getByRole("button", { name: "Open thread navigation", exact: true }).click();
  await cost.click();
  await expect(breakdown).toBeVisible();
  await expect(breakdown.getByRole("button", { name: "Close cost details" })).toBeFocused();
  await publishVoiceState(page, { realtime: { ...base.realtime, generation: secondCall.generation,
    availability: "available", endedForInactivity: true } });
  await expect(breakdown).toHaveCount(0);
  await expect(cost).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Open voice controls" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Open thread navigation", exact: true })).toBeVisible();
  await expect(cardStatus).toHaveText("Call ended due to inactivity");
  await expect(startThreadCall).toBeEnabled();
  await expect(startGptCall).toBeEnabled();
  await expect(composer).toHaveText("A typed draft during the call.");
  await capture(page, testInfo, "voice-realtime-inactivity-narrow.png");

  const voiceSettings = await openSettingsPage(page, "voice");
  await expect(page.locator(".voice-dock")).toHaveCSS("padding-top", "8px");
  await openVoiceGroup(page, "Realtime calls");
  await expect(voiceSettings.getByRole("switch", { name: "Video support" })).toBeChecked();
  const screenOff = voiceSettings.getByRole("switch", { name: "Keep sharing with screen off" });
  await expect(screenOff).toBeChecked();
  await screenOff.click();
  await expect(screenOff).not.toBeChecked();
  const waitForPreferencesSave = () => page.waitForResponse(response =>
    response.request().method() === "PUT" && response.url().endsWith("/api/application/preferences"));
  await openVoiceGroup(page, "New call defaults");
  const gptCallModel = voiceSettings.getByRole("combobox", { name: "GPT call model", exact: true });
  await expect(gptCallModel).toBeEnabled();
  await expect(gptCallModel).toHaveValue("gpt-6-luna");
  const modelSaved = waitForPreferencesSave();
  await gptCallModel.selectOption("gpt-6.1-terra");
  expect(applicationPreferencesSchema.parse(await (await modelSaved).json()).realtimeResponsesModel).toBe("gpt-6.1-terra");
  const gptCallEffort = voiceSettings.getByRole("combobox", { name: "GPT call reasoning effort", exact: true });
  await expect(gptCallEffort).toHaveValue("default");
  const noneSaved = waitForPreferencesSave();
  await gptCallEffort.selectOption("none");
  expect(applicationPreferencesSchema.parse(await (await noneSaved).json()).realtimeResponsesReasoningEffort).toBe("none");
  const newerModelSaved = waitForPreferencesSave();
  await gptCallModel.selectOption("gpt-6.2-sol");
  expect(applicationPreferencesSchema.parse(await (await newerModelSaved).json())).toMatchObject({
    realtimeResponsesModel: "gpt-6.2-sol", realtimeResponsesReasoningEffort: null,
  });
  await expect(gptCallEffort).toHaveValue("default");
  await expect(gptCallEffort.locator('option[value="none"]')).toHaveCount(0);
  const effortSaved = waitForPreferencesSave();
  await gptCallEffort.selectOption("high");
  expect(applicationPreferencesSchema.parse(await (await effortSaved).json())).toMatchObject({
    realtimeResponsesModel: "gpt-6.2-sol", realtimeResponsesReasoningEffort: "high",
  });
  const eagerness = voiceSettings.getByRole("combobox", { name: "Speech eagerness", exact: true });
  await expect(eagerness).toHaveValue("medium");
  const eagernessSaved = waitForPreferencesSave();
  await eagerness.selectOption("low");
  expect(applicationPreferencesSchema.parse(await (await eagernessSaved).json())).toMatchObject({
    realtimeSpeechEagerness: "low", realtimeResponsesReasoningEffort: "high", realtimeDelegationSpeech: "latest_utterance",
  });
  const speechScope = voiceSettings.getByRole("combobox", { name: "Speech sent to thread", exact: true });
  await expect(speechScope).toBeEnabled();
  await expect(speechScope).toHaveValue("latest_utterance");
  const settingSaved = waitForPreferencesSave();
  await speechScope.selectOption("all_since_last_delegation");
  expect(applicationPreferencesSchema.parse(await (await settingSaved).json()).realtimeDelegationSpeech)
    .toBe("all_since_last_delegation");
  const replies = voiceSettings.getByRole("combobox", { name: "Spoken replies", exact: true });
  await expect(replies).toBeEnabled();
  await expect(replies).toHaveValue("automatic");
  const casualQuestions = voiceSettings.getByRole("switch", { name: "Answer casual questions in the call", exact: true });
  await expect(casualQuestions).not.toBeChecked();
  const casualQuestionsEnabled = waitForPreferencesSave();
  await casualQuestions.click();
  expect(applicationPreferencesSchema.parse(await (await casualQuestionsEnabled).json()).realtimeAnswerCasualQuestions)
    .toBe(true);
  const repliesSaved = waitForPreferencesSave();
  await replies.selectOption("agent_tool");
  expect(applicationPreferencesSchema.parse(await (await repliesSaved).json())).toMatchObject({
    realtimeDelegationSpeech: "all_since_last_delegation", realtimeReplyMode: "agent_tool",
    realtimeAnswerCasualQuestions: true, realtimeHandoffAcknowledgment: false, realtimeResponsesModel: "gpt-6.2-sol",
  });
  const acknowledgment = voiceSettings.getByRole("switch", { name: "Acknowledge handoffs", exact: true });
  await expect(acknowledgment).not.toBeChecked();
  const acknowledgmentSaved = waitForPreferencesSave();
  await acknowledgment.click();
  expect(applicationPreferencesSchema.parse(await (await acknowledgmentSaved).json()).realtimeHandoffAcknowledgment)
    .toBe(true);
  const inactivity = voiceSettings.getByRole("spinbutton", { name: "Disconnect after inactivity (minutes)", exact: true });
  await expect(inactivity).toHaveValue("5");
  await expect(inactivity).toBeEnabled();
  await inactivity.fill("12");
  const inactivitySaved = waitForPreferencesSave();
  await voiceSettings.getByRole("button", { name: "Save Disconnect after inactivity (minutes)", exact: true }).click();
  expect(applicationPreferencesSchema.parse(await (await inactivitySaved).json())).toMatchObject({
    realtimeDelegationSpeech: "all_since_last_delegation", realtimeReplyMode: "agent_tool", realtimeInactivityMinutes: 12,
  });
  const startup = voiceSettings.getByRole("combobox", { name: "Call startup", exact: true });
  const standby = voiceSettings.getByRole("switch", { name: "Standby", exact: true });
  const standbySeconds = voiceSettings.getByRole("spinbutton", { name: "Standby after (seconds)", exact: true });
  await expect(startup).toHaveValue("quiet");
  await expect(standby).toHaveCount(0);
  await expect(standbySeconds).toHaveCount(0);
  const startupSaved = waitForPreferencesSave();
  await startup.selectOption("speech");
  expect(applicationPreferencesSchema.parse(await (await startupSaved).json())).toMatchObject({
    realtimeCallStartup: "speech", realtimeInactivityMinutes: 12, realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
  });
  await expect(standby).toBeChecked();
  await expect(standbySeconds).toHaveValue("60");
  await standbySeconds.fill("20");
  await voiceSettings.getByRole("button", { name: "Save Standby after (seconds)", exact: true }).click();
  await expect(standby).toBeEnabled();
  await standby.click();
  await expect(standby).not.toBeChecked();
  await expect(standby).toBeEnabled();
  await returnFromSettings(page);
  await openSettingsPage(page, "voice");
  await openVoiceGroup(page, "New call defaults");
  await expect(gptCallModel).toHaveValue("gpt-6.2-sol");
  await expect(gptCallEffort).toHaveValue("high");
  await expect(eagerness).toHaveValue("low");
  await expect(speechScope).toHaveValue("all_since_last_delegation");
  await expect(casualQuestions).toBeChecked();
  await expect(replies).toHaveValue("agent_tool");
  await expect(acknowledgment).toBeChecked();
  await expect(inactivity).toHaveValue("12");
  await expect(startup).toHaveValue("speech");
  await expect(standby).not.toBeChecked();
  await expect(standbySeconds).toHaveValue("20");
  await expect(standbySeconds).toBeDisabled();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-realtime-speech-setting-narrow.png");
  const acknowledgmentDisabled = waitForPreferencesSave();
  await acknowledgment.click();
  expect(applicationPreferencesSchema.parse(await (await acknowledgmentDisabled).json()).realtimeHandoffAcknowledgment)
    .toBe(false);
  const casualQuestionsDisabled = waitForPreferencesSave();
  await casualQuestions.click();
  expect(applicationPreferencesSchema.parse(await (await casualQuestionsDisabled).json()).realtimeAnswerCasualQuestions)
    .toBe(false);
  await openVoiceGroup(page, "Realtime calls");
  await voiceSettings.getByRole("button", { name: "Edit call volume, 100%" }).click();
  const gain = voiceSettings.getByRole("spinbutton", { name: "Call volume" });
  await expect(gain).toHaveValue("100");
  await gain.fill("125");
  await voiceSettings.getByRole("button", { name: "Save call volume" }).click();
  const routing = voiceSettings.getByRole("combobox", { name: "Audio routing" });
  await expect(routing).toHaveValue("automatic");
  await routing.selectOption({ label: "Media output + phone mic" });
  await expect.poll(() => page.evaluate(() => window.__voiceFixture.state.settings))
    .toMatchObject({ realtimeGain: 125, realtimeAudioRouting: "media_phone_mic", ttsGain: 100, cueGain: 100 });
  await routing.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-realtime-audio-narrow.png");
});
