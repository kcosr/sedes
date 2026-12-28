import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { capture, createDraftThread, expectNoPageOverflow, openSedesWorkspace, overlaySettled } from "./helpers.js";
import { installElectronVoiceFixture, installVoiceFixture, publishVoiceState, realtimePreferencesTest, voiceFixtureState } from "./voice-controls-fixture.js";
import { openPanel, quickButton } from "./workspace-panel-helpers.js";

test.use({ hasTouch: true });

const voiceAction = { name: "Voice playback", exact: true } as const;

async function expectPickerMarker(row: Locator, title: string, aboveSelector = "[data-backend-brand]") {
  const marker = row.getByTitle(title, { exact: true });
  await expect(marker).toBeVisible();
  const position = await marker.evaluate((element, aboveSelector) => {
    const row = element.closest("button")!;
    const marker = element.getBoundingClientRect();
    const above = row.querySelector(aboveSelector)!.getBoundingClientRect();
    const folder = row.querySelector(".composer-thread-picker-project svg")!.getBoundingClientRect();
    return {
      columnOffset: marker.x + marker.width / 2 - (above.x + above.width / 2),
      lineOffset: marker.y + marker.height / 2 - (folder.y + folder.height / 2),
      gapBeforeFolder: folder.left - marker.right,
    };
  }, aboveSelector);
  expect(Math.abs(position.columnOffset)).toBeLessThanOrEqual(1);
  expect(Math.abs(position.lineOffset)).toBeLessThanOrEqual(1);
  expect(position.gapBeforeFolder).toBeGreaterThan(0);
}

async function expectDesktopThreadMenus(page: Page, title: string, voiceEnabled: boolean) {
  const header = page.getByTestId("thread-actions-menu").or(page.getByTestId("thread-settings-sheet"));
  const sidebar = page.getByTestId("thread-context-menu").or(page.getByTestId("thread-actions-sheet"));
  const row = page.getByTestId("desktop-sidebar").getByTestId("thread-row-link").filter({ hasText: title });
  for (const [trigger, menu, button] of [
    [page.getByRole("button", { name: "Thread actions", exact: true }), header, "left"], [row, sidebar, "right"],
  ] as const) {
    await trigger.click({ button });
    await expect(menu).toBeVisible();
    const action = menu.getByRole("menuitem", voiceAction);
    if (voiceEnabled) await expect(action).toBeVisible();
    else await expect(action).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
}

async function expectVoiceColor(card: Locator, phase: string, tone: "info" | "destructive" | "purple") {
  // Resolve the active theme's color mix to the same CSS representation as the painted border.
  const colors = await card.evaluate((element, tone) => {
    const probe = document.createElement("span");
    probe.style.color = tone === "purple" ? "var(--reasoning-maximum)" : `var(--${tone})`;
    probe.style.borderTopColor = `var(--${tone}-border)`;
    element.append(probe);
    const style = getComputedStyle(probe);
    const foreground = style.color;
    if (tone === "purple") probe.style.color = "var(--purple-text)";
    const colors = { foreground, label: style.color, border: style.borderTopColor };
    probe.remove();
    return colors;
  }, tone);
  await expect(card).toHaveCSS("border-top-color", colors.border);
  const phaseLabel = card.locator(".voice-card-phase");
  await expect(phaseLabel).toHaveText(phase);
  await expect(phaseLabel).toHaveCSS("color", colors.label);
  if (await card.getAttribute("data-hands-free") !== null)
    await expect(card.getByRole("img", { name: "Hands-free" })).toHaveCSS("color", colors.label);
  await expect(card.locator(".voice-card-tile")).toHaveCSS("color", colors.foreground);
  if (phase === "Listening") {
    await expect(card.locator(".voice-card-tile .lucide-mic")).toHaveCSS("color", colors.foreground);
    await expect(card.locator(".voice-card-rec")).toHaveCSS("background-color", colors.foreground);
  } else if (phase === "Speaking" || phase === "Speaking · Listening") {
    await expect(card.locator(".voice-card-wave i").first()).toHaveCSS("background-color", colors.foreground);
    if (phase === "Speaking · Listening")
      await expect(card.locator(".voice-card-tile .lucide-mic")).toHaveCSS("color", colors.foreground);
  } else {
    await expect(card.locator(".voice-card-tile .lucide-mic")).toHaveCount(0);
  }
}

async function toggleDeviceVoice(page: Page, enabled: boolean) {
  await page.getByRole("button", { name: "Quick settings", exact: true }).click();
  const quick = page.getByRole("dialog", { name: "Quick settings" });
  const voice = quick.getByRole("switch", { name: "Voice enabled" });
  await expect(voice).toBeChecked({ checked: !enabled });
  await voice.click();
  await expect(voice).toBeChecked({ checked: enabled });
  await page.keyboard.press("Escape");
  await expect(quick).toBeHidden();
}

test("web omits device voice from Settings, Quick settings and both thread menus", async ({ page }) => {
  const playbackRequests: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/application/thread-playback") playbackRequests.push(request.url());
  });
  await openSedesWorkspace(page);
  await createDraftThread(page, "Browser visibility");
  await expectDesktopThreadMenus(page, "Browser visibility", false);
  await page.getByRole("button", { name: "Quick settings", exact: true }).click();
  const quick = page.getByRole("dialog", { name: "Quick settings" });
  await expect(quick.getByRole("switch", { name: "Notifications enabled" })).toBeVisible();
  await expect(quick.getByRole("group", { name: "Voice", exact: true })).toHaveCount(0);
  await expect(quick.getByRole("switch", { name: "Voice enabled" })).toHaveCount(0);
  await page.goto("/settings/voice");
  await expect(page.getByTestId("settings-view")).toBeVisible();
  await expect(page.getByTestId("settings-page").filter({ hasText: "Notifications" }).first()).toBeVisible();
  await expect(page.getByTestId("settings-page").and(page.locator('[data-page="voice"]'))).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Voice", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reset thread overrides…" })).toHaveCount(0);
  expect(playbackRequests).toEqual([]);
});

test("thread playback shares overrides between Android and Electron and follows each device's live audio mode", async ({ page, browser }, testInfo) => {
  await installVoiceFixture(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 840 });
  await openSedesWorkspace(page);
  const threadPath = await createDraftThread(page, "Summarizer");
  await toggleDeviceVoice(page, false);
  await expectDesktopThreadMenus(page, "Summarizer", false);
  await toggleDeviceVoice(page, true);

  // The Electron renderer starts with its independent device mode Off and the same server-side overrides.
  const other = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  await installElectronVoiceFixture(other);
  await other.goto(threadPath);
  await expectDesktopThreadMenus(other, "Summarizer", false);
  await toggleDeviceVoice(other, true);
  await expectDesktopThreadMenus(other, "Summarizer", true);
  const target = other.getByRole("button", { name: "Choose target thread: Summarizer", exact: true });
  await target.click();
  const picker = other.getByRole("dialog", { name: "Choose target thread", exact: true });
  await overlaySettled(picker);
  const viewed = picker.getByRole("button", { name: "Summarizer", exact: true });
  await expect(viewed).toHaveAccessibleDescription(/This thread.*Project:.*Environment: Local/u);
  await expect(viewed).toHaveAttribute("aria-current", "true");
  await expectPickerMarker(viewed, "This thread");
  const bounds = (await picker.boundingBox())!;
  expect(bounds.width).toBeGreaterThanOrEqual(360);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual((await target.boundingBox())!.y);
  await capture(other, testInfo, "thread-target-picker-electron.png");
  await other.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(target).toBeFocused();
  await toggleDeviceVoice(other, false);
  await other.goto("/settings/voice");
  await expect(other.getByRole("heading", { name: "Voice", exact: true })).toBeVisible();
  await expect(other.getByRole("combobox", { name: "Audio mode" })).toHaveValue("off");
  const reset = other.getByRole("button", { name: "Reset thread overrides…" });
  await expect(reset).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: "Thread actions", exact: true }).click();
  const headerSheet = page.getByTestId("thread-settings-sheet");
  const playbackAction = headerSheet.getByRole("menuitem", voiceAction);
  const toolCount = headerSheet.getByRole("menuitem", { name: /^Agent tools/ }).locator('[data-slot="dropdown-menu-item-description"]');
  const status = playbackAction.locator('[data-slot="dropdown-menu-item-description"]');
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(status).toHaveText("Use default");
  await expect(status).toHaveCSS("font-size", await toolCount.evaluate(item => getComputedStyle(item).fontSize));
  await expect(status).toHaveCSS("color", await toolCount.evaluate(item => getComputedStyle(item).color));
  await expect(headerSheet.getByRole("menuitem", { name: "Reply view", exact: true })).toHaveAccessibleDescription("Use default");
  await capture(page, testInfo, "thread-header-actions-mobile.png");
  await playbackAction.tap();
  const editor = page.getByRole("group", voiceAction);
  const content = editor.getByRole("group", { name: "Read aloud" });
  const announce = editor.getByRole("menuitemcheckbox", { name: "Announce events" });
  const defaultChoice = editor.getByRole("menuitemradio", { name: "Use default" });
  const override = editor.getByRole("menuitemradio", { name: "Override for thread" });
  await expect(defaultChoice).toBeChecked();
  await expect(content).toHaveCount(0);
  await override.tap();
  await expect(override).toBeChecked();
  await expect(content.getByRole("menuitemradio", { name: "Full replies" })).toBeChecked();
  await expect(announce).not.toBeChecked();
  await announce.tap();
  await expect(announce).toBeChecked();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "thread-voice-playback-mobile.png");
  await editor.getByRole("menuitem", voiceAction).tap();
  await expect(editor).toHaveCount(0);
  await expect(playbackAction).toHaveAccessibleDescription("Full replies");
  await headerSheet.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: "Open thread navigation", exact: true }).click();
  const row = page.getByTestId("thread-row-link").filter({ hasText: "Summarizer" }).filter({ visible: true });
  await row.dispatchEvent("pointerdown", { pointerType: "touch", button: 0, clientX: 8, clientY: 8 });
  const sidebarSheet = page.getByTestId("thread-actions-sheet");
  const sidebarAction = sidebarSheet.getByRole("menuitem", voiceAction);
  await expect(sidebarAction).toHaveAccessibleDescription("Full replies");
  await expect(sidebarSheet.getByRole("menuitem", { name: "Reply view", exact: true })).toHaveAccessibleDescription("Use default");
  await capture(page, testInfo, "thread-sidebar-actions-mobile.png");
  await sidebarAction.tap();
  await expect(announce).toBeChecked();
  const summaries = content.getByRole("menuitemradio", { name: "Summaries" });
  await summaries.tap();
  await expect(summaries).toBeChecked();

  await reset.click();
  const confirmation = other.getByRole("dialog", { name: "Reset playback overrides for 1 thread?" });
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(summaries).toBeChecked();
  await reset.click();
  await confirmation.getByRole("button", { name: "Reset overrides", exact: true }).click();
  await expect(reset).toHaveCount(0);
  await expect(defaultChoice).toBeChecked();
  await expect(content).toHaveCount(0);
  await expect(announce).toHaveCount(0);
  await other.close();
});

test("Android voice controls keep the thread drawer open until the card body is tapped", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 840 });
  await openSedesWorkspace(page);
  const defaultTitle = "Default voice inbox";
  const defaultPath = await createDraftThread(page, defaultTitle);
  const defaultId = defaultPath.split("/").at(-1)!;
  const targetTitle = "Sidebar recording target";
  const targetPath = await createDraftThread(page, targetTitle);
  const targetId = targetPath.split("/").at(-1)!;
  const viewedTitle = "Sidebar viewed thread";
  const viewedPath = await createDraftThread(page, viewedTitle);
  await publishVoiceState(page, { settings: { ...voiceFixtureState().settings, voiceThreadId: defaultId, voiceThreadTitle: defaultTitle } });
  await page.setViewportSize({ width: 390, height: 844 });

  const card = page.getByRole("group", { name: "Voice controls", exact: true });
  const openDrawer = page.getByRole("button", { name: "Open thread navigation", exact: true });
  const drawer = page.getByRole("dialog", { name: "Thread navigation", exact: true });
  await openDrawer.tap();
  await expect(drawer).toBeVisible();
  await card.getByRole("button", { name: "Open voice controls", exact: true }).tap();
  const sheet = page.getByRole("dialog", { name: "Voice", exact: true });
  await sheet.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(sheet).toBeHidden();
  await expect(drawer).toBeVisible();

  await card.getByRole("button", { name: `Choose target thread: ${viewedTitle}`, exact: true }).tap();
  const picker = page.getByRole("dialog", { name: "Choose target thread", exact: true });
  const search = picker.getByRole("searchbox", { name: "Search threads", exact: true });
  const choices = picker.getByRole("list", { name: "Threads" }).getByRole("button");
  await expect(picker).toHaveAttribute("data-side", "top");
  await expect(picker).toBeFocused();
  await expect(search).not.toBeFocused();
  await expect(choices.nth(0)).toHaveAccessibleName(defaultTitle);
  await expect(choices.nth(1)).toHaveAccessibleName(viewedTitle);
  await expect(choices.nth(1)).toHaveAttribute("aria-current", "true");
  await search.tap();
  await search.fill(targetTitle);
  await expect(choices).toHaveCount(1);
  await picker.getByRole("button", { name: targetTitle, exact: true }).tap();
  await expect(picker).toBeHidden();
  await expect(drawer).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
  const targetTrigger = card.getByRole("button", { name: `Choose target thread: ${targetTitle}`, exact: true });
  await targetTrigger.tap();
  await expect(search).toHaveValue("");
  await expect(choices.nth(0)).toHaveAccessibleName(defaultTitle);
  await expect(choices.nth(1)).toHaveAccessibleName(viewedTitle);
  await expect(picker.getByRole("button", { name: targetTitle, exact: true })).toHaveAttribute("aria-current", "true");
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expectPickerMarker(choices.nth(0), "Default thread");
    await expectPickerMarker(choices.nth(1), "This thread");
    await expectNoPageOverflow(page);
  }
  // A section label would add height outside the tappable thread row.
  const largestInset = await choices.evaluateAll(buttons => Math.max(...buttons.map(button =>
    button.closest("li")!.getBoundingClientRect().height - button.getBoundingClientRect().height)));
  expect(largestInset).toBeLessThanOrEqual(2);
  await capture(page, testInfo, "android-voice-destination-picker-with-drawer.png");
  await publishVoiceState(page, { settings: { ...voiceFixtureState().settings, voiceThreadId: viewedPath.split("/").at(-1)!, voiceThreadTitle: viewedTitle } });
  const viewedChoice = picker.getByRole("button", { name: viewedTitle, exact: true });
  await expectPickerMarker(viewedChoice, "Default thread", ".flat-row-glyph");
  await expectPickerMarker(viewedChoice, "This thread");
  await targetTrigger.tap();
  await expect(picker).toBeHidden();
  await expect(drawer).toBeVisible();
  await card.getByRole("button", { name: "Start voice recording", exact: true }).tap();
  await expect.poll(() => page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "startManualListen")))
    .toEqual([{ method: "startManualListen", args: { expectedConnectionGeneration: 1, threadId: targetId, threadTitle: targetTitle } }]);
  await expect(drawer).toBeVisible();

  await publishVoiceState(page, { phase: "listening", nextRecordingTarget: null,
    active: { id: "sidebar-input", eventKind: "manual", threadId: targetId, threadTitle: targetTitle,
      recognitionThreadId: targetId, recognitionThreadTitle: targetTitle, automatic: false,
      recording: { id: "sidebar-recording", keepListening: false, reconnecting: false } },
    actions: { ...voiceFixtureState().actions, canStart: false, canStop: true, canSend: true, canRetarget: true, canSetKeepListening: true, keepListeningBlockedReason: null } });
  const keep = card.getByRole("button", { name: "Keep listening", exact: true });
  const keepBounds = (await keep.boundingBox())!;
  // The touch target includes the narrow margin just outside the painted button.
  await page.touchscreen.tap(keepBounds.x + keepBounds.width / 2, keepBounds.y - 1);
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  await expect(drawer).toBeVisible();
  await expect(card.locator(".voice-card-phase")).toHaveText("Listening");
  await expect(card.locator(".voice-card-tile .lucide-mic")).toBeVisible();
  await expect(card.locator(".voice-card-rec")).toHaveCount(0);
  await capture(page, testInfo, "android-voice-recording-with-drawer.png");
  const waiting = await page.evaluate(() => window.__voiceFixture.state.active!);
  await publishVoiceState(page, { active: { ...waiting, recording: { ...waiting.recording!, speechDetected: true } } });
  await expectVoiceColor(card, "Listening", "destructive");

  const selectRecordingThread = async (title: string) => {
    await card.getByRole("button", { name: /^Change recording thread:/u }).tap();
    await picker.getByRole("button", { name: title, exact: true }).tap();
    await expect(picker).toBeHidden();
  };
  await selectRecordingThread(viewedTitle);
  await expect(card.locator(".voice-card-title")).toHaveText(viewedTitle);
  await expect(drawer).toBeVisible();
  await expectVoiceColor(card, "Listening", "destructive");
  const closeDrawer = page.getByRole("button", { name: "Close thread navigation", exact: true });
  await closeDrawer.tap();
  await expectVoiceColor(card, "Listening", "info");

  await openPanel(page, "Tasks");
  await expectVoiceColor(card, "Listening", "destructive");
  await quickButton(page, "Chat").tap();
  await expectVoiceColor(card, "Listening", "info");
  await capture(page, testInfo, "android-voice-recording-in-destination-chat.png");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const ordinary = await page.evaluate(() => window.__voiceFixture.state.active!);
  await publishVoiceState(page, { active: { ...ordinary, continuous: true } });
  await expectVoiceColor(card, "Listening", "purple");
  await capture(page, testInfo, "android-voice-continuous-light.png");
  await openDrawer.tap();
  await expectVoiceColor(card, "Listening", "destructive");
  await closeDrawer.tap();
  await expectVoiceColor(card, "Listening", "purple");
  await publishVoiceState(page, { active: ordinary });
  await expectVoiceColor(card, "Listening", "info");
  await page.evaluate(() => window.__voiceFixture.holdRetarget());
  try {
    await selectRecordingThread(targetTitle);
    await expect(keep).toBeDisabled();
    await expectVoiceColor(card, "Listening", "info");
  } finally {
    await page.evaluate(() => window.__voiceFixture.settleRetarget());
  }
  await expectVoiceColor(card, "Listening", "destructive");
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
  await card.getByRole("button", { name: `Open thread: ${targetTitle}`, exact: true }).tap();
  await expect(page).toHaveURL(new RegExp(`${targetPath}$`, "u"));
  await expectVoiceColor(card, "Listening", "info");
  await openDrawer.tap();
  await expectVoiceColor(card, "Listening", "destructive");
  await drawer.getByRole("region", { name: "Default thread", exact: true })
    .getByRole("button", { name: new RegExp(viewedTitle, "u") }).tap();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
  await expectVoiceColor(card, "Listening", "destructive");
  await openDrawer.tap();
  await card.getByRole("button", { name: "Send voice recording", exact: true }).tap();
  await expect(card).toContainText("Recognizing");
  await expect(drawer).toBeVisible();
  await card.getByRole("button", { name: "Cancel voice recording", exact: true }).tap();
  await expect(card).toContainText("Ready");
  await expect(drawer).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));

  // The unoccupied area just above the rightmost control opens the chosen thread.
  await expect(card.locator(".voice-card-title")).toHaveText(targetTitle);
  const bounds = (await card.boundingBox())!;
  await page.touchscreen.tap(bounds.x + bounds.width - 20, bounds.y + 3);
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${targetPath}$`, "u"));
  await openDrawer.tap();
  await expect(drawer).toBeVisible();
  // Revealing the already-routed thread is also an intentional body action.
  const title = (await card.locator(".voice-card-title").boundingBox())!;
  await page.touchscreen.tap(title.x + 4, title.y + title.height / 2);
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${targetPath}$`, "u"));

  // A widget or notification can bring Sedes back with the drawer still covering Chat.
  for (const id of [targetId, defaultId]) {
    await openDrawer.tap();
    await expect(drawer).toBeVisible();
    await page.evaluate(threadId => window.__voiceFixture.emitOpenThread(threadId), id);
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/${id}$`, "u"));
  }
});

test("Android voice color follows the notice being spoken and then the recording destination", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 840 });
  await openSedesWorkspace(page);
  const otherTitle = "Other queued thread";
  const otherPath = await createDraftThread(page, otherTitle);
  const otherId = otherPath.split("/").at(-1)!;
  const viewedTitle = "Viewed playback thread";
  const viewedPath = await createDraftThread(page, viewedTitle);
  const viewedId = viewedPath.split("/").at(-1)!;
  await page.setViewportSize({ width: 390, height: 844 });

  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const base = voiceFixtureState();
  const card = page.getByRole("group", { name: "Voice controls", exact: true });
  const title = card.locator(".voice-card-title");
  const viewedNotice = { id: "first-notice", eventKind: "turn.completed", automatic: true,
    threadId: viewedId, threadTitle: viewedTitle, recognitionThreadId: null, recognitionThreadTitle: null, recording: null };
  await card.getByRole("button", { name: "Open voice controls" }).tap();
  const sheet = page.getByRole("dialog", { name: "Voice", exact: true });
  const start = sheet.getByRole("button", { name: "Start hands-free" });
  await expect(start).toHaveAccessibleDescription(/Viewed playback thread.*Queued replies wait/);
  await sheet.getByRole("switch", { name: "Interrupt by voice" }).tap();
  await expect(start).toHaveAccessibleDescription(/between messages.*Speaking · Listening/);
  await overlaySettled(sheet);
  await start.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "android-hands-free-start.png");
  await start.tap();
  await expect(sheet).toBeHidden();
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "startManualListen")))
    .toEqual([{ method: "startManualListen", args: { expectedConnectionGeneration: 1, threadId: viewedId, threadTitle: viewedTitle, continuous: true } }]);
  const input = { ...viewedNotice, eventKind: "manual", automatic: false, continuous: true as const,
    recognitionThreadId: viewedId, recognitionThreadTitle: viewedTitle };
  const loop = card.locator(".voice-card-loop");
  const activeActions = { ...base.actions, canStart: false, canStop: true };
  await publishVoiceState(page, { phase: "validating", active: input, actions: activeActions });
  await expectVoiceColor(card, "Checking thread…", "purple");
  await expect(loop).toBeVisible();
  const recording = { ...input, recording: { id: "hands-free-message", keepListening: false, reconnecting: false, speechDetected: true as const } };
  await publishVoiceState(page, { phase: "listening", active: recording, actions: { ...activeActions, canSend: true,
    canRetarget: true, canSetKeepListening: true, keepListeningBlockedReason: null } });
  await expectVoiceColor(card, "Listening", "purple");
  await card.getByRole("button", { name: "Send voice recording" }).tap();
  await expectVoiceColor(card, "Recognizing…", "purple");
  await publishVoiceState(page, { phase: "submitting", actions: activeActions });
  await expectVoiceColor(card, "Sending…", "purple");
  await capture(page, testInfo, "android-hands-free-sending.png");
  await publishVoiceState(page, { phase: "synthesizing", active: { ...viewedNotice, continuous: true },
    actions: { ...activeActions, canSkip: true } });
  await expectVoiceColor(card, "Preparing speech…", "purple");
  await publishVoiceState(page, { phase: "speaking", active: { ...viewedNotice, continuous: true },
    actions: { ...base.actions, canStart: false, canStop: true, canSkip: true, canRecordDuringPlayback: true } });
  await expect(title).toHaveText(viewedTitle);
  await expectVoiceColor(card, "Speaking", "purple");
  await expect(card.locator(".voice-card-tile .lucide-mic")).toHaveCount(0);
  await expect(card.getByRole("status")).not.toContainText("Listening");
  await capture(page, testInfo, "android-voice-playback-in-visible-chat.png");
  const armed = { threadId: viewedId, threadTitle: viewedTitle, armed: true, speechDetected: false };
  await publishVoiceState(page, { settings: { ...base.settings, interruptByVoice: true },
    actions: { ...base.actions, canStart: false, canStop: true, canSkip: true, canRecordDuringPlayback: true, canRetarget: true },
    active: { ...viewedNotice, continuous: true, interruption: armed }, queue: { ...base.queue, count: 2, audibleCount: 2, bytes: 160 } });
  await expect(card.locator(".voice-card-sub")).toContainText("2 queued");
  await expectVoiceColor(card, "Speaking · Listening", "purple");
  await expect(card.locator(".voice-card-tile .lucide-mic")).toBeVisible();
  await expect(card.locator(".voice-card-sub")).toContainText("Listening");
  expect(await card.locator(".voice-card-sub").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await capture(page, testInfo, "android-voice-interruption-armed.png");
  const dot = card.locator(".voice-card-rec");
  await expect(dot).toHaveCount(0);
  const otherNotice = { ...viewedNotice, id: "other", threadId: otherId, threadTitle: otherTitle };
  const candidate = { threadId: otherId, threadTitle: otherTitle, armed: true, speechDetected: true };
  await publishVoiceState(page, { active: { ...otherNotice, interruption: candidate, continuous: true } });
  await expect(loop).toBeVisible();
  await expect(dot).toBeVisible();
  await expectVoiceColor(card, "Speaking · Listening", "destructive");
  const target = card.getByRole("button", { name: `Target this thread: ${viewedTitle}` });
  await expect(target).toBeVisible();
  await capture(page, testInfo, "android-voice-interruption-target.png");
  await page.setViewportSize({ width: 320, height: 680 });
  await expect(loop).toBeVisible();
  await expectVoiceColor(card, "Speaking · Listening", "destructive");
  expect(await card.locator(".voice-card-sub").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "android-hands-free-interrupt-320.png");
  await page.setViewportSize({ width: 390, height: 844 });
  await target.tap();
  await expect(target).toHaveCount(0);
  await expect(title).toHaveText(viewedTitle);
  await expectVoiceColor(card, "Speaking · Listening", "purple");
  await expect(dot).toBeVisible();
  // Outside a Hands-free session the same armed indicator retains ordinary playback colors.
  await publishVoiceState(page, { active: { ...otherNotice, interruption: candidate } });
  await expectVoiceColor(card, "Speaking · Listening", "destructive");
  await target.tap();
  await expect(target).toHaveCount(0);
  await expect(title).toHaveText(viewedTitle);
  await expectVoiceColor(card, "Speaking · Listening", "info");
  await expect(dot).toBeVisible();
  await publishVoiceState(page, { active: { ...otherNotice, interruption: armed } });
  await expect(dot).toHaveCount(0);
  await expect(card.locator(".voice-card-sub")).toContainText("Listening");
  await capture(page, testInfo, "android-voice-interruption-retargeted.png");

  await publishVoiceState(page, { active: { ...viewedNotice, id: "second-notice", threadId: otherId, threadTitle: otherTitle },
    queue: { ...base.queue, count: 1, audibleCount: 1, bytes: 80 } });
  await expect(title).toHaveText(otherTitle);
  await expectVoiceColor(card, "Speaking", "destructive");
  await expect(card.locator(".voice-card-sub")).not.toContainText("Listening");
  await capture(page, testInfo, "android-voice-playback-from-another-chat.png");
  const finalNotice = { ...viewedNotice, id: "third-notice", recognitionThreadId: otherId };
  await publishVoiceState(page, { active: finalNotice, queue: base.queue });
  await expect(title).toHaveText(viewedTitle);
  await expectVoiceColor(card, "Speaking", "info");
  await page.getByRole("button", { name: "Open thread navigation", exact: true }).tap();
  await expectVoiceColor(card, "Speaking", "destructive");
  await page.getByRole("button", { name: "Close thread navigation", exact: true }).tap();
  await expectVoiceColor(card, "Speaking", "info");

  await publishVoiceState(page, { phase: "listening", active: { ...finalNotice, recognitionThreadTitle: otherTitle,
    recording: { id: "queued-notice-follow-up", keepListening: false, reconnecting: false, speechDetected: true } },
    actions: { ...base.actions, canStart: false, canStop: true, canRetarget: true, canSend: true, canSetKeepListening: true, keepListeningBlockedReason: null } });
  await expect(title).toHaveText(otherTitle);
  await expectVoiceColor(card, "Listening", "destructive");
  const followUp = await page.evaluate(() => window.__voiceFixture.state.active!);
  await publishVoiceState(page, { active: { ...followUp, continuous: true, automatic: false } });
  await expectVoiceColor(card, "Listening", "destructive");
  const focused = { ...followUp, recognitionThreadId: viewedId, recognitionThreadTitle: viewedTitle };
  await publishVoiceState(page, { active: focused });
  await expectVoiceColor(card, "Listening", "info");
  await publishVoiceState(page, { active: { ...focused, continuous: true, automatic: false } });
  await expectVoiceColor(card, "Listening", "purple");
  await capture(page, testInfo, "android-voice-continuous-dark.png");
  await expect(page).toHaveURL(new RegExp(`${viewedPath}$`, "u"));
});

test("Android upload quality follows optional model capabilities and preserves an unsupported selection until changed", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/settings/voice");
  const quality = page.getByRole("combobox", { name: "Upload quality", exact: true });
  await expect(quality).toHaveValue("original");
  await expect(quality.locator("option")).toHaveCount(1);

  const base = voiceFixtureState();
  const serverSettings = { ...base.settings, speechProvider: "server" as const, speechEndpoint: "https://speech.example/v1", sttModel: "local-asr" };
  const catalog = { source: "server" as const, sttModels: ["local-asr"], ttsModels: [], voices: [], speed: null,
    formats: ["pcm"], audioInputFormats: { "local-asr": { binaryPcm: false, binaryOpus: false } } };
  await publishVoiceState(page, { settings: serverSettings,
    speech: { ...base.speech, catalogStatus: "ready", catalog } });
  await expect(quality.locator("option")).toHaveCount(1);
  await publishVoiceState(page, { speech: { ...base.speech, catalogStatus: "ready",
    catalog: { ...catalog, audioInputFormats: { "local-asr": { binaryPcm: true, binaryOpus: true } } } } });
  await expect(quality.locator("option")).toHaveCount(3);
  await quality.selectOption("opus_low");
  await expect(quality).toHaveValue("opus_low");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setSpeechAudioQuality"))).toEqual([
    { method: "setSpeechAudioQuality", args: { expectedConnectionGeneration: 1, expectedAudioQualityRevision: 0, audioQuality: "opus_low" } },
  ]);
  await quality.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-upload-quality-supported-360.png");

  const selectedSpeech = await page.evaluate(() => window.__voiceFixture.state.speech);
  await publishVoiceState(page, { speech: { ...selectedSpeech, catalog: null, catalogStatus: "loading" } });
  await expect(quality).toHaveValue("opus_low");
  await expect(quality).toHaveAccessibleDescription(/Checking this model’s Opus support/);
  await expect(quality).not.toHaveAttribute("aria-invalid", "true");
  await expect(quality.getByRole("option", { name: "Low bandwidth (checking support…)", exact: true })).toBeDisabled();
  await expect(page.getByText(/Choose Original to record/)).toHaveCount(0);
  await quality.scrollIntoViewIfNeeded();
  await capture(page, testInfo, "voice-upload-quality-checking-360.png");
  await publishVoiceState(page, { speech: { ...selectedSpeech, catalog: null, catalogStatus: "error", error: "Couldn’t refresh." } });
  await expect(quality).toHaveValue("opus_low");
  await expect(quality).toHaveAccessibleDescription(/Opus support is unverified/);
  await expect(quality).not.toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText(/Choose Original to record/)).toHaveCount(0);
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setSpeechAudioQuality"))).toHaveLength(1);
  await quality.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-upload-quality-unverified-360.png");

  await page.getByRole("combobox", { name: "Provider", exact: true }).selectOption("openai");
  await expect(quality).toHaveValue("opus_low");
  await expect(quality).toHaveAccessibleDescription(/Choose Original to record/);
  await expect(quality.getByRole("option", { name: "Low bandwidth (unavailable)", exact: true })).toBeDisabled();
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setSpeechAudioQuality"))).toHaveLength(1);
  await quality.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-upload-quality-unsupported-360.png");
  await quality.selectOption("original");
  await expect(quality).toHaveValue("original");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setSpeechAudioQuality").at(-1))).toEqual({
    method: "setSpeechAudioQuality", args: { expectedConnectionGeneration: 1, expectedAudioQualityRevision: 1, audioQuality: "original" },
  });
  await publishVoiceState(page, { phase: "listening", active: { id: "recording", eventKind: "manual", threadId: null,
    threadTitle: null, recognitionThreadId: null, recognitionThreadTitle: null, automatic: false,
    recording: { id: "capture", keepListening: true, reconnecting: false } } });
  await expect(quality).toBeDisabled();
  await quality.scrollIntoViewIfNeeded();
  await capture(page, testInfo, "voice-upload-quality-recording-360.png");
});

test("Android can open Voice from the floating bar while the in-app bar is hidden", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/settings/voice");
  const mode = page.getByRole("combobox", { name: "In-app voice bar", exact: true });
  const hideInApp = page.getByRole("switch", { name: "Hide floating bar in Sedes", exact: true });
  const nativeHideInApp = () => page.evaluate(() => window.__voiceFixture.hideFloatingInApp);
  const tapToRecord = page.getByRole("switch", { name: "Tap floating icon to record", exact: true });
  const nativeTapToRecord = () => page.evaluate(() => window.__voiceFixture.floatingTapToRecord);
  const card = page.getByRole("group", { name: "Voice controls", exact: true });
  await expect(mode).toHaveValue("enabled");
  await expect(tapToRecord).not.toBeChecked();
  await expect.poll(nativeTapToRecord).toBe(false);
  await mode.selectOption("floating");
  await expect(card).toBeVisible();
  const showBar = page.getByRole("button", { name: "Show floating bar", exact: true });
  const hideBar = page.getByRole("button", { name: "Hide floating bar", exact: true });
  await showBar.tap();
  await expect(card).toBeHidden();
  await mode.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-in-app-visibility-360.png");
  await page.evaluate(() => window.__voiceFixture.openVoiceControls());
  const sheet = page.getByRole("dialog", { name: "Voice", exact: true });
  await overlaySettled(sheet);
  await sheet.getByRole("button", { name: "Hide floating bar", exact: true }).tap();
  await expect(sheet.getByRole("button", { name: "Show floating bar", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(card).toBeVisible();
  await mode.selectOption("always");
  await expect(hideInApp).not.toBeChecked();
  await expect.poll(nativeHideInApp).toBe(false);
  await showBar.tap();
  await expect(hideBar).toBeVisible();
  await expect(card).toBeVisible();
  await hideBar.tap();
  await hideInApp.tap();
  await expect.poll(nativeHideInApp).toBe(true);
  await page.getByRole("button", { name: "Open voice controls", exact: true }).tap();
  await overlaySettled(sheet);
  await sheet.getByRole("button", { name: "Show floating bar", exact: true }).tap();
  await expect(sheet.getByRole("button", { name: "Hide floating bar", exact: true })).toBeVisible();
  await expect(sheet.getByText(/icon will appear when you leave Sedes/)).toBeVisible();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-floating-always-360.png");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(card).toBeVisible();
  await expect(hideBar).toBeVisible();
  await mode.selectOption("floating");
  await expect(card).toBeVisible();
  await hideInApp.tap();
  await expect.poll(nativeHideInApp).toBe(false);
  await expect(card).toBeHidden();
  await hideBar.tap();
  await expect(card).toBeVisible();
  await mode.selectOption("hidden");
  await expect(card).toBeHidden();
  await hideInApp.tap();
  await expect.poll(nativeHideInApp).toBe(true);
  await tapToRecord.tap();
  await expect.poll(nativeTapToRecord).toBe(true);
  await page.reload();
  await expect(mode).toHaveValue("hidden");
  await expect(hideInApp).toBeChecked();
  await expect.poll(nativeHideInApp).toBe(true);
  await expect(tapToRecord).toBeChecked();
  await expect.poll(nativeTapToRecord).toBe(true);
  await expect(card).toBeHidden();
  await mode.selectOption("enabled");
  await tapToRecord.tap();
  await expect.poll(nativeTapToRecord).toBe(false);
  await expect(card).toBeVisible();
});

test("Early reply playback keeps one device preference when its voice settings are hidden", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/settings/voice");
  const early = page.getByRole("combobox", { name: "Early reply playback", exact: true });
  await expect(early).toHaveText("Off");
  await expect(early).toHaveAccessibleDescription(/final answers and enabled progress updates/);
  await early.tap();
  await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(4);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-early-reply-choices-360.png");
  await page.getByRole("option", { name: /^Balanced/ }).tap();
  await expect(early).toHaveText("Balanced");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setEarlyReplyPlayback"))).toEqual([
    { method: "setEarlyReplyPlayback", args: { expectedConnectionGeneration: 1, expectedEarlyReplyRevision: 0, earlyReplyPlayback: "balanced" } },
  ]);
  const { settings } = voiceFixtureState();
  for (const [audioMode, readAloud] of [["speak", "none"], ["speak", "summaries"], ["input", "messages"], ["off", "messages"]] as const) {
    await publishVoiceState(page, { settings: { ...settings, audioMode, readAloud } });
    await expect(early).toHaveCount(0);
  }
  await publishVoiceState(page, { settings: { ...settings, audioMode: "speak", readAloud: "messages" } });
  await expect(early).toHaveText("Balanced");
  await early.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-early-reply-settings-360.png");
});

test("mobile Quick settings controls voice alongside notification and reply preferences", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSedesWorkspace(page);
  const threadPath = await createDraftThread(page, "Deployment review");
  await page.goto("/settings/notifications");
  const settings = page.getByTestId("settings-view");
  const recipient = settings.locator('[data-slot="settings-action-row"]').filter({ has: page.getByText("Recipient thread", { exact: true }) });
  await recipient.getByRole("button").first().click();
  await page.getByRole("dialog", { name: "Recipient thread" }).getByRole("button", { name: /^Deployment review/ }).click();
  await settings.getByRole("switch", { name: "Enable notifications", exact: true }).check();
  await settings.getByRole("switch", { name: "Send to thread: Turn completed", exact: true }).uncheck();
  const defaultView = settings.getByRole("combobox", { name: "Default reply view" });
  await defaultView.click();
  await page.getByRole("option", { name: "Full", exact: true }).click();
  await settings.getByRole("button", { name: "Save notifications", exact: true }).click();
  await expect(settings.locator('[data-slot="save-bar-status"]')).toHaveText("Saved");

  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(threadPath);
  await page.getByRole("button", { name: "Quick settings", exact: true }).click();
  const quick = page.getByRole("dialog", { name: "Quick settings" });
  await expect(quick.getByRole("switch", { name: "Notifications enabled" })).toBeChecked();
  for (const name of ["Send completed turns to thread", "Show summaries by default"]) {
    const toggle = quick.getByRole("switch", { name });
    await toggle.click();
    await expect(toggle).toBeChecked();
  }
  const voice = quick.getByRole("switch", { name: "Voice enabled" });
  await expect(voice).toBeChecked();
  await overlaySettled(quick);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "quick-settings-mobile-voice.png");
  await voice.click();
  await expect(voice).not.toBeChecked();
  await voice.click();
  await expect(voice).toBeChecked();
});

realtimePreferencesTest("Realtime quick settings share new-call preferences with Voice settings and keep device controls local", async ({ page, browser }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto("/settings/voice");
  await page.getByRole("combobox", { name: "Audio mode", exact: true }).selectOption("realtime");
  const timing = page.getByRole("combobox", { name: "Speech eagerness", exact: true });
  await expect(timing).toBeEnabled();
  const save = async (action: () => Promise<unknown>) => {
    const saved = page.waitForResponse(response =>
      response.request().method() === "PUT" && response.url().endsWith("/api/application/preferences"));
    await action();
    expect((await saved).ok()).toBeTruthy();
  };
  const open = (client: Page) => client.getByRole("button", { name: "Open voice controls", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Voice", exact: true });
  await open(page);
  await overlaySettled(sheet);
  const pace = sheet.getByRole("radiogroup", { name: "Speech eagerness" });
  await expect(pace.getByRole("radio", { name: "Medium" })).toBeChecked();
  const quickVoice = sheet.getByRole("combobox", { name: "Call voice" });
  await expect(quickVoice).toHaveValue("marin");
  await quickVoice.focus();
  await save(() => quickVoice.selectOption("luciernaga"));
  await expect(quickVoice).toBeEnabled();
  await expect(quickVoice).toBeFocused();
  await expect(sheet.getByText("Luciérnaga", { exact: true }).and(sheet.locator("span"))).toBeVisible();
  const quickTone = sheet.getByRole("combobox", { name: "Conversational tone" });
  await expect(quickTone).toHaveValue("direct");
  await quickTone.focus();
  await save(() => quickTone.selectOption("warm"));
  await expect(quickTone).toBeFocused();
  await expect(sheet.getByText("Warm", { exact: true }).and(sheet.locator("span"))).toBeVisible();
  await capture(page, testInfo, "voice-quick-call-voice-320.png");
  const quickStartup = sheet.getByRole("combobox", { name: "Call startup" });
  await expect(quickStartup).toHaveValue("quiet");
  await quickStartup.focus();
  await save(() => quickStartup.selectOption("greet"));
  await expect(quickStartup).toBeFocused();
  await expect(quickStartup).toHaveAccessibleDescription(/greet you briefly/);
  await expect(sheet.getByRole("switch", { name: "Standby" })).toHaveCount(0);
  await capture(page, testInfo, "voice-call-startup-quick-320.png");
  await save(() => pace.getByRole("radio", { name: "Low" }).tap());
  await expect(sheet).toContainText("Pauses over a second");
  await expect(sheet.getByRole("switch", { name: "Recognition cues" })).toBeChecked();
  await expect(sheet.getByRole("combobox", { name: "Microphone input" })).toHaveCount(0);
  const modelButton = sheet.getByRole("button", { name: "Model & reasoning" });
  await modelButton.tap();
  const model = page.getByRole("dialog", { name: "Model & reasoning" });
  await overlaySettled(model);
  await save(() => model.getByRole("radio", { name: "GPT-6.2 Sol" }).tap());
  const effort = model.getByRole("combobox", { name: "Reasoning effort" });
  await expect(effort.locator('option[value="none"]')).toHaveCount(0);
  await effort.focus();
  await save(() => effort.selectOption("high"));
  await expect(effort).toBeEnabled();
  await expect(effort).toBeFocused();
  await capture(page, testInfo, "voice-quick-model-320.png");
  await model.getByRole("button", { name: "Back to Voice" }).tap();
  await expect(modelButton).toBeFocused();
  await expect(modelButton).toHaveAccessibleDescription("GPT-6.2 Sol · High effort");

  const speech = sheet.getByRole("combobox", { name: "Speech sent to thread" });
  await speech.focus();
  await save(() => speech.selectOption("all_since_last_delegation"));
  await expect(speech).toBeFocused();
  await expect(sheet).toContainText("Includes asides");
  await save(() => speech.selectOption("intelligent"));
  await expect(speech).toBeFocused();
  await expect(speech).toHaveValue("intelligent");
  const delegationHelp = /GPT-6\.2 Sol.*conversation.*shared camera context.*text request.*OpenAI charges extra/;
  await expect(speech).toHaveAccessibleDescription(delegationHelp);
  await sheet.getByText(/OpenAI charges extra/).scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-quick-intelligent-320.png");
  const repliesButton = sheet.getByRole("button", { name: "Spoken replies" });
  await repliesButton.click();
  const replies = page.getByRole("dialog", { name: "Spoken replies" });
  await overlaySettled(replies);
  await save(() => replies.getByRole("radio", { name: "Agent tool replies" }).tap());
  const acknowledge = replies.getByRole("switch", { name: "Acknowledge handoffs" });
  await save(() => acknowledge.tap());
  await expect(acknowledge).toBeChecked();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-quick-replies-320.png");
  await page.keyboard.press("Escape");
  await expect(repliesButton).toBeFocused();
  await expect(repliesButton).toHaveAccessibleDescription("Agent tool replies");
  const showCost = sheet.getByRole("switch", { name: "Show call cost" });
  await expect(showCost).toBeChecked();
  await showCost.tap();
  await expect(showCost).not.toBeChecked();
  await sheet.getByRole("button", { name: "All voice settings" }).scrollIntoViewIfNeeded();
  expect(await sheet.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await capture(page, testInfo, "voice-quick-android-320.png");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(timing).toHaveValue("low");
  const fullSpeech = page.getByRole("combobox", { name: "Speech sent to thread" });
  await expect(fullSpeech).toHaveValue("intelligent");
  await expect(fullSpeech).toHaveAccessibleDescription(delegationHelp);
  const fullVoice = page.getByRole("combobox", { name: "Call voice" });
  await expect(fullVoice).toHaveValue("luciernaga");
  await fullVoice.focus();
  await save(() => fullVoice.selectOption("halo"));
  await expect(fullVoice).toBeEnabled();
  await expect(fullVoice).toBeFocused();
  const fullTone = page.getByRole("combobox", { name: "Conversational tone" });
  await expect(fullTone).toHaveValue("warm");
  await fullTone.focus();
  await save(() => fullTone.selectOption("upbeat"));
  await expect(fullTone).toBeFocused();
  await capture(page, testInfo, "voice-full-call-voice-320.png");
  const fullStartup = page.getByRole("combobox", { name: "Call startup" });
  await expect(fullStartup).toHaveValue("greet");
  await save(() => fullStartup.selectOption("speech"));
  await expect(page.getByRole("switch", { name: "Standby" })).toBeChecked();
  await expect(fullStartup).toHaveAccessibleDescription(/share your camera right away/);
  await fullStartup.scrollIntoViewIfNeeded();
  await capture(page, testInfo, "voice-call-startup-settings-320.png");
  await expect(page.getByRole("switch", { name: "Show call cost" })).not.toBeChecked();
  await expect(page.getByRole("combobox", { name: "GPT call reasoning effort" })).toHaveValue("high");
  await save(() => timing.selectOption("high"));

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 960 }, colorScheme: "dark" });
  await installElectronVoiceFixture(desktop);
  await desktop.goto("/settings/voice");
  await desktop.getByRole("combobox", { name: "Audio mode", exact: true }).selectOption("realtime");
  await open(desktop);
  const desktopSheet = desktop.getByRole("dialog", { name: "Voice", exact: true });
  await overlaySettled(desktopSheet);
  await expect(desktopSheet.getByRole("radio", { name: "High", exact: true })).toBeChecked();
  await expect(desktopSheet.getByRole("combobox", { name: "Call voice" })).toHaveValue("halo");
  await expect(desktopSheet.getByRole("combobox", { name: "Conversational tone" })).toHaveValue("upbeat");
  await expect(desktopSheet.getByRole("combobox", { name: "Call startup" })).toHaveValue("speech");
  await expect(desktopSheet.getByRole("switch", { name: "Standby" })).toBeChecked();
  await expect(desktopSheet.getByRole("button", { name: "Spoken replies" })).toHaveAccessibleDescription("Agent tool replies");
  const desktopSpeech = desktopSheet.getByRole("combobox", { name: "Speech sent to thread" });
  await expect(desktopSpeech).toHaveValue("intelligent");
  await expect(desktopSpeech).toHaveAccessibleDescription(delegationHelp);
  await expect(desktopSheet.getByRole("button", { name: "Model & reasoning" })).toHaveAccessibleDescription("GPT-6.2 Sol · High effort");
  await expect(desktopSheet.getByRole("switch", { name: "Recognition cues" })).toHaveCount(0);
  await expect(desktopSheet.getByRole("switch", { name: "Show call cost" })).toBeChecked();
  await expect(desktopSheet.getByRole("combobox", { name: "Microphone input" })).toHaveValue("");
  await expectNoPageOverflow(desktop);
  await capture(desktop, testInfo, "voice-quick-electron.png");
  await desktop.close();
});
