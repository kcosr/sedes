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
} from "./notification-helpers";

test("partial notifications stay separate from progress, Park until done wakes on completion, and recipient routing works from mobile footer", async ({
  page,
  browser,
}, testInfo) => {
  const { workspace, scriptPath, payloadPath, payloads } =
    await createNotificationScriptWorkspace("notification-partial-routing");

  await page.setViewportSize({ width: 1440, height: 1000 });
  await openWorkspaceDirectory(page, workspace);
  const restoreNotificationSettings = await captureNotificationSettingsRestore(page);
  try {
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
  const parkInSidebar = page.getByTestId("thread-context-menu").getByRole("menuitem", { name: "Park until done", exact: true });
  await expect(parkInSidebar).toBeEnabled();
  await expect(parkInSidebar).toHaveAccessibleDescription("Returns to Active when this turn ends.");
  await capture(page, testInfo, "park-until-done-sidebar-desktop.png");
  await page.keyboard.press("Escape");
  await expect(parkInSidebar).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  const threadActions = page.getByRole("button", { name: "Thread actions", exact: true });
  await threadActions.click();
  const sheet = page.getByTestId("thread-settings-sheet");
  const parkInHeader = sheet.getByRole("menuitem", { name: "Park until done", exact: true });
  await expect(parkInHeader).toBeEnabled();
  await expect(parkInHeader).toHaveAccessibleDescription("Returns to Active when this turn ends.");
  await overlaySettled(sheet);
  await parkInHeader.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "park-until-done-header-mobile.png");
  await parkInHeader.click();
  await expect(sheet).toBeHidden();
  await threadActions.click();
  await expect(sheet.getByRole("menuitem", { name: "Unpark", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 1000 });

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
  await capture(page, testInfo, "notification-partial-active.png");
  expect((await page.request.post("/__e2e/codex/turn-completion/release")).status()).toBe(204);
  await expect.poll(async () => (await payloads()).filter(payload => payload.event === "turn.completed" && payload.thread?.id === codexThreadId).length).toBe(1);
  expect((await payloads()).find(payload => payload.event === "turn.completed" && payload.thread?.id === codexThreadId)?.assistantResult?.partial)
    .toEqual({ text: partial.progress!.text });
  await threadActions.click();
  await expect(page.getByRole("menu", { name: "Thread actions" }).getByRole("menuitem", { name: "Park", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  settings = await openNotifications(page);
  await expect(settings.getByRole("switch", { name: "Send to thread: Turn completed", exact: true })).toBeDisabled();
  await settings.getByRole("button", { name: "Choose thread", exact: true }).click();
  await page.getByRole("dialog", { name: "Recipient thread" }).getByRole("button", { name: /^Partial notification/ }).click();
  await expect(settings.getByRole("switch", { name: "Send to thread: Turn failed", exact: true })).toBeEnabled();
  await expect(settings.getByRole("switch", { name: "Send to thread: Summary published", exact: true })).toBeDisabled();
  await settings.getByRole("switch", { name: "Enable notifications", exact: true }).uncheck();
  await settings.getByRole("button", { name: "Save notifications", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Save notifications", exact: true })).toBeDisabled();
  const mobile = await browser.newPage({
    baseURL: testInfo.project.use.baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
  });
  try {
    await mobile.goto(threadPath);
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
  } finally {
    await restoreNotificationSettings();
  }
});
