import { randomUUID } from "node:crypto";
import type { Response } from "@playwright/test";
import { threadArchiveImpactSchema } from "../../src/shared/protocol/api.js";
import { normalizedApplicationThreadSummarySchema } from "../../src/shared/protocol/application.js";
import { threadSearchPageSchema } from "../../src/shared/protocol/thread-search.js";
import { test, expect } from "./fixtures";
import {
  capture,
  createDraftThread,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openSedesWorkspace,
  openSettingsPage,
  returnFromSettings,
  sendCurrentDraft,
} from "./helpers";
import { configureSummaryRecipient, publishForTurn } from "./turn-summary-fixture";
import { openPanelIn, quickButton, stagePanel } from "./workspace-panel-helpers";

test("Home opens the default chat and connection changes leave the toolbar in place", async ({
  page, context, browserDiagnostics,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSedesWorkspace(page);
  const homePath = await createDraftThread(page, "Home destination");
  const bar = page.getByTestId("workspace-workbench-bar");
  const home = bar.getByRole("button", { name: "Home", exact: true });
  await expect(home).toHaveCount(0);
  await page.getByTestId("desktop-sidebar").getByTestId("thread-row-link")
    .filter({ hasText: "Home destination" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Make default thread", exact: true }).click();
  await expect(home).toBeVisible();
  await createDraftThread(page, "Other destination");
  await expect(page).not.toHaveURL(homePath);
  const otherPath = new URL(page.url()).pathname;
  await page.keyboard.press("Meta+Shift+P");
  await expect(page).toHaveURL(homePath);
  await page.keyboard.press("Meta+Shift+P");
  await expect(page).toHaveURL(otherPath);
  await home.click();
  await expect(page).toHaveURL(homePath);
  const composer = page.getByRole("textbox", { name: "Message Scripted agent", exact: true });
  await expect(composer).toBeFocused();

  // Clicking Home also reveals Chat when the route already names the default.
  await openPanelIn(page, "Pages", "Middle");
  await expect(stagePanel(page, "Pages")).toBeVisible();
  await expect(composer).toBeHidden();
  await home.click();
  await expect(page).toHaveURL(homePath);
  await expect(stagePanel(page, "Chat")).toBeVisible();
  await expect(composer).toBeFocused();
  // Reopening Chat on the same route preserves the previous thread.
  await page.keyboard.press("Control+Shift+P");
  await expect(page).toHaveURL(otherPath);
  await page.keyboard.press("Control+Shift+P");
  await expect(page).toHaveURL(homePath);
  await capture(page, testInfo, "default-home-desktop.png");

  await page.setViewportSize({ width: 320, height: 740 });
  await expectNoPageOverflow(page);
  const controls = bar.locator(".sidebar-nav-control");
  await expect(controls.getByRole("button")).toHaveCount(3);
  await expect(controls.getByRole("button").nth(0)).toHaveAccessibleName("Open thread navigation");
  await expect(controls.getByRole("button").nth(1)).toHaveAccessibleName("Home");
  await expect(controls.getByRole("button").nth(2)).toHaveAccessibleName("Quick settings");
  await quickButton(page, "Pages").focus();
  await page.keyboard.press("Enter");
  await expect(stagePanel(page, "Pages")).toBeVisible();
  await home.click();
  await expect(composer).toBeVisible();
  await expect(page.getByRole("region", { name: "Chat panel content", exact: true })).toBeFocused();
  await capture(page, testInfo, "default-home-mobile.png");

  const positions = () => bar.locator(".sidebar-nav-control, .workspace-workbench-actions")
    .evaluateAll(elements => elements.map(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    }));
  const connectedPositions = await positions();
  browserDiagnostics.allowNetworkFailures = true;
  try {
    await context.setOffline(true);
    await expect(controls.getByRole("img", { name: /Application (reconnecting|disconnected)/u }))
      .toBeVisible({ timeout: 15_000 });
    expect(await positions()).toEqual(connectedPositions);
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "default-home-mobile-reconnecting.png");
  } finally {
    await context.setOffline(false);
  }
  await expect(controls.getByRole("img")).toHaveCount(0, { timeout: 15_000 });
  expect(await positions()).toEqual(connectedPositions);
  browserDiagnostics.allowNetworkFailures = false;

  // Compact Settings uses the same navigation control and returns to Chat.
  await openSettingsPage(page, "general");
  await page.getByTestId("settings-view").getByRole("button", { name: "Home", exact: true }).click();
  await expect(page).toHaveURL(homePath);
  await expect(composer).toBeVisible();
  await expect(page.getByRole("region", { name: "Chat panel content", exact: true })).toBeFocused();

  await openSettingsPage(page, "general");
  await page.getByRole("region", { name: "Default thread", exact: true })
    .getByRole("button", { name: "Clear", exact: true }).click();
  await expect(page.getByRole("button", { name: "Home", exact: true, includeHidden: true })).toHaveCount(0);
});

test("sidebar filter launches all-thread search and opens an archived summary at its turn", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openSedesWorkspace(page);
  const { recipientId, headers } = await configureSummaryRecipient(page);
  const archivedTitle = "Pipeline migration notes";
  const activeTitle = "Backpressure threshold runbook";
  const query = "backpressure threshold";
  const summaryText = "Keep the backpressure threshold below the queue window.";
  const archivedPath = await createDraftThread(page, archivedTitle);
  await fillAndPersistDraft(page, "Measure turn throughput");
  await sendCurrentDraft(page);
  const completedTurns = page.locator('.conversation-turn[data-turn-status="completed"]');
  await expect(completedTurns).toHaveCount(1, { timeout: 15_000 });
  const turnId = (await completedTurns.getAttribute("data-turn-id"))!;
  const publication = await publishForTurn(page, archivedPath, turnId, recipientId, headers, {
    kind: "summary", text: summaryText,
  });
  await fillAndPersistDraft(page, "Record the rollout date");
  await sendCurrentDraft(page);
  await expect(completedTurns).toHaveCount(2, { timeout: 15_000 });

  const [inventoryResponse, impactResponse] = await Promise.all([
    page.request.get(`/api${archivedPath}/summary`),
    page.request.get(`/api${archivedPath}/inventory/archive-impact`),
  ]);
  await expect(inventoryResponse).toBeOK();
  await expect(impactResponse).toBeOK();
  const inventory = normalizedApplicationThreadSummarySchema.parse(await inventoryResponse.json());
  const impact = threadArchiveImpactSchema.parse(await impactResponse.json());
  const archived = await page.request.patch(`/api${archivedPath}/inventory`, { headers, data: {
    action: "archive",
    expectedRevision: inventory.inventoryRevision,
    expectedStashedPromptCount: impact.stashedPrompts.root,
    expectedPendingQuestionCount: impact.pendingQuestions.root,
    expectedOpenTaskSnapshot: impact.openTasks.root.snapshot,
    mutationId: randomUUID(),
    executionWorkspaceDisposition: { kind: "keep" },
  } });
  await expect(archived).toBeOK();
  expect(await archived.json()).toEqual({ archivedThreadIds: [inventory.id] });
  const activePath = await createDraftThread(page, activeTitle);

  const sidebar = page.getByTestId("desktop-sidebar");
  const sidebarFilter = sidebar.getByRole("searchbox", { name: "Search threads", exact: true });
  const launch = sidebar.getByRole("button", { name: "Search all threads", exact: true });
  const threadRow = (title: string) => sidebar.getByTestId("thread-row-link").filter({ hasText: title });
  await expect(launch).toBeHidden();
  await expect(threadRow("Summary recipient")).toBeVisible();
  await sidebarFilter.fill(query);
  await expect(launch).toBeVisible();
  await expect(threadRow(activeTitle)).toBeVisible();
  await expect(threadRow(archivedTitle)).toHaveCount(0);
  await expect(threadRow("Summary recipient")).toHaveCount(0);
  await expect(page).toHaveURL(activePath);

  const targetFilter = sidebar.getByTestId("target-filter");
  await targetFilter.click();
  await page.getByRole("combobox", { name: "Search targets", exact: true }).fill("alternate");
  await page.keyboard.press("Enter");
  await expect(targetFilter).toContainText("Alternate scripted agent");
  await expect(threadRow(activeTitle)).toHaveCount(0);

  const isSearch = (response: Response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/threads/search";
  const firstSearch = page.waitForResponse(isSearch);
  await sidebarFilter.press("Enter");
  const response = await firstSearch;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ query });
  const results = threadSearchPageSchema.parse(await response.json());
  expect(results.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ thread: expect.objectContaining({ title: activeTitle }), summary: null }),
    expect.objectContaining({
      thread: expect.objectContaining({ id: inventory.id, title: archivedTitle, lifecycle: "archived" }),
      summary: expect.objectContaining({ turnId, revision: publication.revision }),
    }),
  ]));

  await expect(page).toHaveURL("/search");
  await expect(page.getByRole("heading", { name: "Search all threads", exact: true })).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search titles, labels, and summaries", exact: true });
  await expect(search).toHaveValue(query);
  await expect(page.getByRole("combobox", { name: "Scope", exact: true }).locator("option:checked")).toHaveText("All threads");
  const activeResult = page.getByRole("link", { name: activeTitle, exact: true });
  const summaryResult = page.getByRole("list", { name: `Matching summaries for ${archivedTitle}`, exact: true }).getByRole("link");
  await expect(activeResult).toBeVisible();
  await expect(summaryResult).toContainText(summaryText);
  await expect(summaryResult.locator("mark")).toHaveText(query);
  await capture(page, testInfo, "search-all-threads-desktop.png");

  const state = page.getByRole("combobox", { name: "State", exact: true });
  await state.selectOption({ label: "Archived" });
  const summaryPath = `${archivedPath}#turn=${encodeURIComponent(turnId)}&summary`;
  await expect(summaryResult).toHaveAttribute("href", summaryPath);
  await expect(activeResult).toHaveCount(0);
  await summaryResult.click();
  await expect(page).toHaveURL(summaryPath);
  const matchedTurn = page.locator(`[data-turn-id="${turnId}"]`);
  await expect(matchedTurn.getByLabel("Turn summary", { exact: true })).toHaveText(summaryText);
  await expect(page.getByRole("textbox", { name: "Message Scripted agent", exact: true })).toBeDisabled();

  await sidebarFilter.press("Enter");
  await expect(search).toHaveValue(query);
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await search.press("Escape");
  await expect(page).toHaveURL(summaryPath);
  await expect(matchedTurn).toHaveClass(/source-turn-highlight/);
  // Let the ready turn's reduced-motion seek settle before checking focus.
  await page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  await expect(sidebarFilter).toBeFocused();
  expect(await sidebarFilter.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, query.length]);

  const refreshed = page.waitForResponse(isSearch);
  await page.getByRole("button", { name: "Back to search", exact: true }).click();
  const refresh = await refreshed;
  expect(refresh.ok()).toBe(true);
  expect(refresh.request().postDataJSON()).toMatchObject({ query, lifecycle: "archived" });
  await expect(page).toHaveURL("/search");
  await expect(search).toHaveValue(query);
  await expect(state).toHaveValue("archived");
  await expect(summaryResult).toBeVisible();

  await openSettingsPage(page, "terminal");
  const settingsReturnSearch = page.waitForResponse(isSearch);
  await returnFromSettings(page);
  expect((await settingsReturnSearch).request().postDataJSON()).toMatchObject({ query, lifecycle: "archived" });
  await expect(search).toHaveValue(query);
  await expect(state).toHaveValue("archived");
  await expect(summaryResult).toBeVisible();

  await state.focus();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/search");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await expect(state).toHaveValue("archived");
  await expect(sidebarFilter).toHaveValue(query);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(activePath);
  await expect(sidebarFilter).toBeFocused();
  expect(await sidebarFilter.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, query.length]);

  await page.setViewportSize({ width: 390, height: 844 });
  const openNavigation = page.getByRole("button", { name: "Open thread navigation", exact: true });
  await openNavigation.click();
  const drawer = page.getByRole("dialog", { name: "Thread navigation", exact: true });
  await expect(drawer.getByRole("searchbox", { name: "Search threads", exact: true })).toHaveValue(query);
  await drawer.getByRole("button", { name: "Search all threads", exact: true }).click();
  await expect(drawer).toBeHidden();
  await expect(search).toHaveValue(query);
  await expect(activeResult).toBeVisible();
  await expect(summaryResult).toBeVisible();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "search-all-threads-mobile.png");

  await openNavigation.click();
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(search).toHaveValue(query);
  await page.getByRole("button", { name: "Back to thread", exact: true }).click();
  await expect(page).toHaveURL(activePath);
  await expect(openNavigation).toBeFocused();
});
