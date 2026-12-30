import { test, expect } from "./fixtures";
import {
  capture,
  createDraftThread,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openWorkspaceDirectory,
  overlaySettled,
  returnFromSettings,
  selectCustomNewThreadTarget,
  sendCurrentDraft,
} from "./helpers";
import {
  captureNotificationSettingsRestore,
  createNotificationScriptWorkspace,
  openNotifications,
  registerNotificationSettingsCleanup,
} from "./notification-helpers";

registerNotificationSettingsCleanup();

test("partial notifications stay separate from progress, Settle when done applies on completion, and recipient routing works from mobile footer", async ({
  page,
  browser,
}, testInfo) => {
  const { workspace, scriptPath, payloadPath, payloads } =
    await createNotificationScriptWorkspace("notification-partial-routing");

  await page.setViewportSize({ width: 1440, height: 1000 });
  await openWorkspaceDirectory(page, workspace);
  await captureNotificationSettingsRestore(page);
  const threadPath = await createDraftThread(page);

  let settings = await openNotifications(page);
  await settings
    .getByRole("switch", { name: "Enable notifications", exact: true })
    .check();
  await settings
    .getByLabel("Server script path", { exact: true })
    .fill(process.execPath);
  await settings
    .getByLabel("Arguments (one per line)", { exact: true })
    .fill([scriptPath, payloadPath].join("\n"));
  await settings.getByLabel("Timeout (seconds)", { exact: true }).fill("10");
  await settings
    .getByRole("switch", { name: "Script: Partial", exact: true })
    .check();
  await settings
    .getByRole("switch", { name: "Script: Turn completed", exact: true })
    .check();
  await settings.getByRole("checkbox", { name: "Partial", exact: true }).check();
  await settings
    .getByRole("button", { name: "Save notifications", exact: true })
    .click();
  await expect(settings.locator('[data-slot="save-bar-status"]')).toHaveText("Saved");
  await returnFromSettings(page);
  await page.goto(threadPath);

  await fillAndPersistDraft(page, "Produce a completed turn for manual recipient notification");
  await sendCurrentDraft(page);
  await expect
    .poll(
      async () =>
        (await payloads()).filter(
          (payload) => payload.event === "turn.completed",
        ).length,
      { timeout: 15_000 },
    )
    .toBe(1);
  const completion = (await payloads()).find(
    (payload) => payload.event === "turn.completed",
  )!;

  // Partial delivery is selected independently from provisional progress. Both
  // provider-shaped items arrive while a submitted Codex turn remains active.
  await page.getByTestId("desktop-sidebar").getByTestId("new-thread-trigger").click();
  await selectCustomNewThreadTarget(page, "Codex TCP external · Codex TCP");
  await page.getByRole("textbox", { name: "Thread name", exact: true }).fill("Partial notification");
  const codexCreated = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith("/api/threads") && response.status() === 201);
  await page.getByRole("button", { name: "Create thread", exact: true }).click();
  await codexCreated;
  await expect(page.getByRole("textbox", { name: "Message Codex TCP", exact: true })).toBeVisible();
  const codexThreadId = new URL(page.url()).pathname.split("/").at(-1)!;
  expect((await page.request.post("/__e2e/codex/turn-completion/arm")).status()).toBe(204);
  await fillAndPersistDraft(page, "Check compatibility and share the first confirmed finding", "Message Codex TCP");
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await sendCurrentDraft(page);
  const codexTurn = page.locator(".conversation-turn").last();
  await expect(codexTurn.getByTestId("activity-group")).toBeVisible();
  const row = page.getByTestId("desktop-sidebar").locator(`[data-thread-id="${codexThreadId}"]`);
  await row.getByTestId("thread-row-link").click({ button: "right" });
  const parkInSidebar = page.getByTestId("thread-context-menu").getByRole("menuitem", { name: "Park when done", exact: true });
  await expect(parkInSidebar).toBeEnabled();
  await expect(parkInSidebar).toHaveAccessibleDescription("Moves to Parked if this turn succeeds.");
  await capture(page, testInfo, "when-done-sidebar-desktop.png");
  await page.keyboard.press("Escape");
  await expect(parkInSidebar).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  const threadActions = page.getByRole("button", { name: "Thread actions", exact: true });
  await threadActions.click();
  const sheet = page.getByTestId("thread-settings-sheet");
  const parkInHeader = sheet.getByRole("menuitem", { name: "Park when done", exact: true });
  await expect(parkInHeader).toBeEnabled();
  await expect(parkInHeader).toHaveAccessibleDescription("Moves to Parked if this turn succeeds.");
  await overlaySettled(sheet);
  await parkInHeader.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "when-done-header-mobile.png");
  await parkInHeader.click();
  await expect(sheet).toBeHidden();
  const decision = page.getByTestId("turn-action-status");
  await expect(decision).toHaveText("Park when done");
  await capture(page, testInfo, "park-pending-mobile.png");
  await decision.getByRole("button", { name: "Cancel Park when done" }).click();
  await expect(decision).toBeHidden();
  await threadActions.click();
  await parkInHeader.click();
  await expect(decision).toHaveText("Park when done");
  await threadActions.click();
  await expect(sheet.getByRole("menuitem", { name: "Cancel Park when done" })).toBeEnabled();
  await sheet.getByRole("menuitem", { name: "Settle when done", exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(decision).toHaveText("Settle when done");
  await page.getByRole("button", { name: "Open thread navigation" }).click();
  const pendingBadge = page.getByRole("img", { name: "Settle when done" });
  await expect(pendingBadge).toBeVisible();
  await overlaySettled(page.getByRole("dialog").last());
  await capture(page, testInfo, "settle-sidebar-mobile.png");
  await page.keyboard.press("Escape");
  await expect(pendingBadge).toBeHidden();

  expect((await page.request.post(`/__e2e/codex/partial-answer/${codexThreadId}`)).status()).toBe(204);
  await expect.poll(async () => (await payloads()).filter(payload => payload.event === "turn.partial").length).toBe(1);
  const partial = (await payloads()).find(payload => payload.event === "turn.partial")!;
  expect(partial).toMatchObject({
    thread: { id: codexThreadId },
    progress: { phase: "partial", text: "The first compatibility finding is confirmed. I am checking the remaining paths." },
  });
  expect((await payloads()).filter(payload => payload.event === "turn.progress")).toHaveLength(0);
  expect((await payloads()).filter(payload => payload.event === "turn.completed" && payload.thread?.id === codexThreadId)).toHaveLength(0);
  await expect(codexTurn).toHaveAttribute("data-turn-status", "in_progress");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(codexTurn.getByText(partial.progress!.text, { exact: true })).toBeVisible();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "settle-pending-mobile.png");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await capture(page, testInfo, "notification-partial-active.png");
  expect((await page.request.post("/__e2e/codex/turn-completion/release")).status()).toBe(204);
  await expect.poll(async () => (await payloads()).filter(payload => payload.event === "turn.completed" && payload.thread?.id === codexThreadId).length).toBe(1);
  expect((await payloads()).find(payload => payload.event === "turn.completed" && payload.thread?.id === codexThreadId)?.assistantResult?.partial)
    .toEqual({ text: partial.progress!.text });
  await expect(decision).toBeHidden();
  // The same shelf is available in both Projects and Timeline views.
  const settledShelf = page.getByTestId("desktop-sidebar").locator('[data-shelf="settled"], [data-group="settled"]');
  const expandSettled = settledShelf.getByRole("button", { name: /^Settled · /u });
  await expect(expandSettled).toBeVisible();
  if (await expandSettled.getAttribute("aria-expanded") === "false") await expandSettled.click();
  await expect(settledShelf.locator(`[data-thread-id="${codexThreadId}"]`)).toBeVisible();
  await threadActions.click();
  const unsettle = page.getByRole("menu", { name: "Thread actions" }).getByRole("menuitem", { name: "Unsettle", exact: true });
  await expect(unsettle).toBeEnabled();
  await capture(page, testInfo, "settled-after-completion.png");
  await unsettle.click();
  await expect(unsettle).toBeHidden();
  settings = await openNotifications(page);
  await expect(settings.getByRole("switch", { name: "Send to thread: Turn completed", exact: true })).toBeDisabled();
  await settings.getByRole("button", { name: "Choose thread", exact: true }).click();
  await page.getByRole("dialog", { name: "Recipient thread" }).getByRole("button", { name: /^Partial notification/ }).click();
  await expect(settings.getByRole("switch", { name: "Send to thread: Turn failed", exact: true })).toBeEnabled();
  await expect(settings.getByRole("switch", { name: "Send to thread: Summary published", exact: true })).toBeDisabled();
  await settings.getByRole("switch", { name: "Send to thread: Turn completed", exact: true }).check();
  const mainOnly = settings.getByRole("switch", { name: "Main only: Turn completed", exact: true });
  await expect(mainOnly).toBeChecked();
  await mainOnly.evaluate(node => node.scrollIntoView({ block: "center" }));
  await capture(page, testInfo, "notifications-main-only.png");
  await page.setViewportSize({ width: 390, height: 844 });
  await mainOnly.evaluate(node => node.scrollIntoView({ block: "center" }));
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "notifications-main-only-mobile.png");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await settings.getByRole("switch", { name: "Enable notifications", exact: true }).uncheck();
  await settings.getByRole("button", { name: "Save notifications", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Save notifications", exact: true })).toBeDisabled();
  const mobile = await browser.newPage({
    baseURL: testInfo.project.use.baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
  });
  try {
    await mobile.goto(threadPath);
    await mobile.getByRole("button", { name: "Quick settings", exact: true }).tap();
    const quick = mobile.getByRole("dialog", { name: "Quick settings" });
    const send = quick.getByRole("switch", { name: "Send completed turns to thread" });
    await expect(send).toBeChecked();
    await expect(send).toHaveAccessibleDescription("Main and ungrouped threads only");
    await send.tap();
    await expect(send).not.toBeChecked();
    await expect(send).toHaveAccessibleDescription("Main and ungrouped threads only");
    await overlaySettled(quick);
    await capture(mobile, testInfo, "quick-settings-main-only.png");
    await mobile.keyboard.press("Escape");
    await expect(quick).toBeHidden();
    const footer = mobile.locator(`.conversation-turn[data-turn-id="${completion.turn!.id}"] .turn-fork-controls`).last();
    const notify = footer.getByRole("button", { name: "Notify Partial notification", exact: true });
    await notify.scrollIntoViewIfNeeded();
    const copy = footer.getByRole("button", { name: "Copy response", exact: true });
    const buttonSpacing = async () => {
      const [sendBox, copyBox] = await Promise.all([notify.boundingBox(), copy.boundingBox()]);
      if (!sendBox || !copyBox) throw new Error("Expected visible Notify and Copy controls");
      return { x: copyBox.x - sendBox.x, y: copyBox.y - sendBox.y };
    };
    const spacing = await buttonSpacing();
    await notify.tap();
    await expect(notify.locator(".lucide-check")).toBeVisible();
    await expect(footer.getByRole("status").filter({ hasText: /^Notification (admitted|queued)$/ })).toHaveClass("sr-only");
    expect(await buttonSpacing()).toEqual(spacing);
    await capture(mobile, testInfo, "notify-footer-mobile.png");
  } finally {
    await mobile.close();
  }
  await page.goto(`/threads/${codexThreadId}`);
  const incoming = page.locator('details[data-message-origin="thread_notification"]').last();
  await expect(incoming.locator("summary")).toContainText("Thread notification");
  await expect(incoming.locator("summary")).toContainText("Turn completed");
  await expect(incoming.locator("summary")).not.toContainText("deliveryId");
  await expect(incoming).not.toHaveAttribute("open");
  await expect(page.getByRole("button", { name: "Notify Partial notification" })).toHaveCount(0);
});
