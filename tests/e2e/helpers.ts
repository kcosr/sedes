import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page, PageScreenshotOptions, TestInfo } from "@playwright/test";
import type { SettingsPage } from "../../src/client/app/settings-route.js";
import { expect } from "./fixtures";
import { loadE2ERunContext } from "./run-context.js";

/**
 * Opens a settings page the way a user would: from the settings nav in the
 * desktop sidebar, or, without it, from the grouped list (going back to the
 * list first when a page is open).
 */
export async function selectSettingsCategory(page: Page, category: SettingsPage): Promise<void> {
  const settings = page.getByTestId("settings-view");
  const link = page.getByTestId("settings-page").and(page.locator(`[data-page="${category}"]`)).filter({ visible: true });
  const listLink = settings.getByTestId("settings-list-link");
  await expect(link.or(listLink).first()).toBeVisible();
  if (!await link.isVisible()) {
    await listLink.click();
    await expect(settings).toHaveAttribute("data-page", "home");
  }
  await link.click();
}

export async function openSettingsPage(page: Page, category: SettingsPage): Promise<Locator> {
  const settings = page.getByTestId("settings-view");
  const trigger = page.locator('[data-testid="settings-trigger"]:not([inert] *)').filter({ visible: true });
  const mobileNavigation = page.getByRole("button", { name: "Open thread navigation", exact: true });
  // Settings loads on first use, so after a reload on a Settings route it
  // appears a moment later; wait for it or for a way into it before choosing.
  await expect(settings.or(trigger).or(mobileNavigation).first()).toBeVisible();
  // Under Settings the sidebar keeps its (inert) inventory mounted; its gear
  // is not a way in. From an open Settings, go straight to the category.
  if (!await settings.isVisible()) {
    if (await trigger.count() === 0) await mobileNavigation.click();
    await trigger.click();
    await expect(settings).toBeVisible();
  }
  await selectSettingsCategory(page, category);
  return settings;
}

/** Leaves Settings; without the sidebar nav, a page goes back through the list. */
export async function returnFromSettings(page: Page): Promise<void> {
  const settings = page.getByTestId("settings-view");
  const back = page.getByTestId("settings-return");
  const listLink = settings.getByTestId("settings-list-link");
  await expect(back.or(listLink).first()).toBeVisible();
  if (!await back.isVisible()) await listLink.click();
  await back.click();
  await expect(settings).toBeHidden();
}

export async function selectRadixOption(
  page: Page,
  trigger: Locator,
  optionName: string | RegExp,
): Promise<void> {
  await trigger.click();
  await page
    .getByRole("option", {
      name: optionName,
      exact: typeof optionName === "string",
    })
    .click();
}

export async function selectCustomNewThreadTarget(
  page: Page,
  optionName: string | RegExp,
): Promise<Locator> {
  const targetPicker = page.getByRole("combobox", {
    name: "Target",
    exact: true,
  });
  await selectRadixOption(page, targetPicker, optionName);
  const agentPicker = page.getByRole("combobox", { name: "Agent" });
  await expect(agentPicker).toHaveText(/Custom/);
  return targetPicker;
}

/**
 * Chooses a project in New thread, or one of its locations in a picker that
 * lists "Project · Location" choices, unless the form already chose one.
 */
export async function selectProjectIfNeeded(
  page: Page,
  projectName: string,
): Promise<void> {
  const project = page.getByRole("combobox", {
    name: "Project",
    exact: true,
  });
  if ((await project.count()) === 0) return;
  if ((await project.textContent())?.match(/Choose a project/i)) {
    await selectRadixOption(
      page,
      project,
      new RegExp(
        `^${projectName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: · |$)`,
        "u",
      ),
    );
  }
}

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
export const repositoryLabel = path.basename(repositoryRoot);
const screenshotDirectory = loadE2ERunContext().screenshotsDirectory;

export async function openWorkspaceDirectory(
  page: Page,
  directory: string,
  options?: { readonly preserveSidebarView?: boolean },
): Promise<void> {
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "New thread" }).first(),
  ).toBeVisible();
  const picker = page
    .getByTestId("desktop-sidebar")
    .getByTestId("workspace-picker");
  await picker.click();
  await page.getByLabel("Absolute directory path").fill(directory);
  const opened = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/workspaces/open") &&
      response.status() === 201,
  );
  await page.getByRole("dialog", { name: "Add project" }).getByRole("button", { name: "Add project" }).click();
  await opened;
  if (options?.preserveSidebarView) return;
  // This shared fixture exercises hierarchy-specific inventory controls.
  const sidebar = page.getByTestId("desktop-sidebar");
  await sidebar.getByTestId("view-options-trigger").click();
  await page.getByRole("group", { name: "Group by" }).getByRole("menuitemradio", { name: "Projects", exact: true }).click();
  await expect(
    page
      .getByTestId("desktop-sidebar")
      .getByTestId("project-row")
      .filter({ hasText: path.basename(directory) }),
  ).toBeVisible();
}

export async function openSedesWorkspace(
  page: Page,
  options?: { readonly preserveSidebarView?: boolean },
): Promise<void> {
  await openWorkspaceDirectory(page, repositoryRoot, options);
}

export async function createDraftThread(page: Page, title?: string): Promise<string> {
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
  // Name panel always opens; multi-target setups also show the agent picker.
  await expect(
    page.getByRole("textbox", { name: "Thread name" }),
  ).toBeVisible();
  await selectCustomNewThreadTarget(page, "Pi SDK");
  if (title !== undefined) await page.getByRole("textbox", { name: "Thread name" }).fill(title);
  await page.getByRole("button", { name: "Create thread" }).click();
  await created;
  await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
  await expect(
    page.getByRole("textbox", { name: "Message Scripted agent" }),
  ).toBeVisible();
  return new URL(page.url()).pathname;
}

export async function fillAndPersistDraft(
  page: Page,
  text: string,
  composerName = "Message Scripted agent",
): Promise<void> {
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      response.url().endsWith("/draft") &&
      response.ok(),
  );
  await page.getByRole("textbox", { name: composerName }).fill(text);
  await saved;
}

export async function sendCurrentDraft(page: Page): Promise<void> {
  const accepted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/operations") &&
      response.ok(),
  );
  await page.getByRole("button", { name: "Send message" }).click();
  await accepted;
}

/**
 * Waits for an overlay's enter motion (a dialog rising, a sheet sliding up)
 * to finish, so bounding boxes read its resting geometry.
 */
export async function overlaySettled(overlay: Locator): Promise<void> {
  await overlay.evaluate((element) =>
    Promise.allSettled(element.getAnimations().map((animation) => animation.finished)).then(() => undefined),
  );
}

export async function capture(
  page: Page,
  testInfo: TestInfo,
  name: string,
  options: Pick<PageScreenshotOptions, "animations" | "clip"> = {},
): Promise<void> {
  await mkdir(screenshotDirectory, { recursive: true });
  const screenshotPath = path.join(screenshotDirectory, name);
  await page.screenshot({
    path: screenshotPath,
    fullPage: false,
    animations: options.animations ?? "disabled",
    clip: options.clip,
  });
  await testInfo.attach(name, {
    path: screenshotPath,
    contentType: "image/png",
  });
}

export async function expectNoPageOverflow(page: Page): Promise<void> {
  const dimensions = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
}

export async function openComposerOptions(page: Page): Promise<void> {
  const tab = page.getByRole("button", { name: "Composer options", exact: true });
  const skills = page.getByRole("button", { name: "Choose skill", exact: true });
  await expect(tab.or(skills).first()).toBeVisible();
  if (!(await tab.isVisible())) return;
  if (await tab.getAttribute("aria-expanded") === "false") await tab.click();
  await expect(tab).toHaveAttribute("aria-expanded", "true");
}

export async function selectDeliveryMode(page: Page, mode: "Steer" | "Queue"): Promise<void> {
  await openComposerOptions(page);
  const delivery = page.getByRole("button", { name: /^(Steer|Queue) delivery mode$/u });
  await delivery.click();
  await page.getByRole("menuitemradio", { name: mode, exact: true }).click();
}

/** A panel kind's title, as the workbench bar names it. */
export type PanelTitle = "Chat" | "Files" | "Workpads" | "Tasks" | "Terminals";

/**
 * A panel's row in the open ▾ panels menu. Its name is the panel's title,
 * then its state ("Files, On the right", "Files, Loaded, hidden"); a closed
 * panel's row has no state.
 */
export function panelsMenuRow(page: Page, title: PanelTitle): Locator {
  return page.getByRole("menuitem", { name: new RegExp(`^${title}(?:,|$)`, "u") });
}

/** Opens a panel in its place from its row in the ▾ panels menu. */
export async function openPanelFromMenu(page: Page, title: PanelTitle): Promise<void> {
  await page.getByRole("button", { name: "Panels", exact: true }).click();
  await panelsMenuRow(page, title).click();
}
