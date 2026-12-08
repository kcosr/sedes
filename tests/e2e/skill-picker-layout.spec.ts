import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { capture, createDraftThread, openComposerOptions, openSedesWorkspace } from "./helpers";
import { createCodexDraftThread } from "./pending-input-strip-helpers";
import { openPanel, quickButton, stagePanel } from "./workspace-panel-helpers";

async function expectComposerRow(controls: readonly Locator[]): Promise<void> {
  let previous: Awaited<ReturnType<Locator["boundingBox"]>> = null;
  for (const control of controls) {
    await expect(control).toBeVisible();
    const box = (await control.boundingBox())!;
    if (previous) {
      expect(box.x).toBeGreaterThanOrEqual(previous.x + previous.width - 1);
      expect(Math.abs(box.y + box.height / 2 - previous.y - previous.height / 2)).toBeLessThanOrEqual(1);
    }
    previous = box;
  }
}

test("composer options fit inline and move into a disclosure in a narrow desktop split", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openSedesWorkspace(page);
  await createCodexDraftThread(page);

  const composer = page.getByTestId("composer");
  const stack = page.locator(".composer-stack").filter({ has: composer });
  const options = page.getByRole("button", { name: "Composer options", exact: true });
  const attach = composer.getByRole("button", { name: "Attach files", exact: true });
  const skills = composer.getByRole("button", { name: "Choose skill", exact: true });
  const model = composer.getByRole("combobox", { name: "Model", exact: true });
  const effort = composer.getByRole("combobox", { name: /^Reasoning /u });
  const replyView = composer.getByRole("button", { name: "Reply view", exact: true });
  const delivery = composer.getByRole("button", { name: "Steer delivery mode", exact: true });
  const deliveryMenu = page.getByRole("menu", { name: "Steer delivery mode", exact: true });
  const send = composer.getByRole("button", { name: "Send message", exact: true });
  const promptTab = page.getByRole("button", { name: "Open saved prompts", exact: true });
  const message = composer.getByRole("textbox", { name: "Message Codex TCP", exact: true });
  const skillPicker = page.getByRole("dialog", { name: "Choose a skill", exact: true });
  const inlineControls = [attach, skills, model, effort, replyView, delivery, send];

  await expectComposerRow(inlineControls);
  await expect(options).toBeHidden();
  await expect(promptTab).toHaveText("Prompts");
  await skills.click();
  await expect(skillPicker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(skills).toBeFocused();
  await message.fill("/skill");
  await expect(skillPicker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(message).toBeFocused();

  await replyView.click();
  const fullReplies = page.getByRole("menuitemradio", { name: "Full", exact: true });
  await fullReplies.click();
  await expect(fullReplies).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(replyView).toHaveText("Full");
  await message.fill("Review this change.");
  await expect(send).toBeEnabled();
  const wideBox = (await stack.boundingBox())!;
  await capture(page, testInfo, "composer-toolbar-desktop.png", { clip: wideBox });

  await delivery.click();
  await expect(deliveryMenu).toBeVisible();
  await stack.evaluate(element => { element.style.maxWidth = "420px"; });
  await expect(composer.locator(".composer-options-divider")).toBeVisible();
  await expect(deliveryMenu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(delivery).toBeFocused();
  await stack.evaluate(element => { element.style.removeProperty("max-width"); });
  await expect(options).toBeHidden();

  await message.focus();
  await stack.evaluate(element => { element.style.maxWidth = "420px"; });
  await expect(options).toHaveAttribute("aria-expanded", "false");
  await options.focus();
  await stack.evaluate(element => { element.style.removeProperty("max-width"); });
  await expect(skills).toBeFocused();
  await stack.evaluate(element => { element.style.maxWidth = "420px"; });
  await expect(options).toHaveAttribute("aria-expanded", "true");
  await expect(skills).toBeFocused();
  await stack.evaluate(element => { element.style.removeProperty("max-width"); });
  await expect(options).toBeHidden();
  await expect(skills).toBeFocused();

  await openPanel(page, "Tasks");
  const divider = page.getByRole("separator", { name: "Resize Tasks panel", exact: true });
  const dividerBox = (await divider.boundingBox())!;
  const chatBox = (await stagePanel(page, "Chat").boundingBox())!;
  const dividerY = dividerBox.y + dividerBox.height / 2;
  await page.mouse.move(dividerBox.x + dividerBox.width / 2, dividerY);
  await page.mouse.down();
  await page.mouse.move(chatBox.x + 440, dividerY, { steps: 4 });
  await page.mouse.up();

  await expect(options).toHaveAttribute("aria-expanded", "false");
  await expect(skills).toBeHidden();
  await expect(send).toBeEnabled();
  await options.click();
  await expect(options).toHaveAttribute("aria-expanded", "true");
  await expectComposerRow([skills, replyView, delivery]);
  expect((await skills.boundingBox())!.y).toBeLessThan((await attach.boundingBox())!.y);
  const narrowBox = (await stack.boundingBox())!;
  expect(narrowBox.width).toBeLessThan(wideBox.width);
  await capture(page, testInfo, "composer-toolbar-compact.png", { clip: narrowBox });

  await skills.click();
  await expect(skillPicker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(skills).toBeFocused();
  await delivery.click();
  await expect(deliveryMenu.getByRole("menuitemradio", { name: "Steer", exact: true })).toBeChecked();
  await page.keyboard.press("Escape");

  await quickButton(page, "Tasks").click();
  await expect(options).toBeHidden();
  await expectComposerRow(inlineControls);
  await expect(replyView).toHaveText("Full");
  await expect(message).toHaveText("Review this change.");
  await attach.focus();
  await page.keyboard.press("Tab");
  await expect(skills).toBeFocused();
});

async function expectNearFullComposerWidth(page: Page): Promise<void> {
  const composer = page.getByTestId("composer");
  await openComposerOptions(page);
  await page.getByRole("button", { name: "Choose skill" }).click();
  const picker = page.getByRole("dialog", { name: "Choose a skill" });
  await expect(picker).toBeVisible();

  const composerBox = await composer.boundingBox();
  const pickerBox = await picker.boundingBox();
  expect(composerBox).not.toBeNull();
  expect(pickerBox).not.toBeNull();

  const leftInset = pickerBox!.x - composerBox!.x;
  const rightInset =
    composerBox!.x + composerBox!.width - (pickerBox!.x + pickerBox!.width);
  expect(leftInset).toBeGreaterThanOrEqual(8);
  expect(leftInset).toBeLessThanOrEqual(10);
  expect(Math.abs(leftInset - rightInset)).toBeLessThanOrEqual(1);
  expect(pickerBox!.width / composerBox!.width).toBeGreaterThan(0.94);
}

test("skill picker nearly spans the composer on desktop and mobile", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  const threadPath = await createDraftThread(page);
  const options = page.getByRole("button", { name: "Composer options", exact: true });
  await expect(options).toBeHidden();

  await expectNearFullComposerWidth(page);
  await capture(page, testInfo, "skill-picker-wide-desktop.png");
  await page.keyboard.press("Escape");

  const message = page.getByTestId("composer").getByRole("textbox");
  await message.fill("");
  await message.pressSequentially("@");
  const references = page.getByRole("dialog", { name: "Reference a thread", exact: true });
  await expect(references).toBeVisible();
  const sidebarSearch = page.getByTestId("desktop-sidebar").getByRole("searchbox", { name: "Search threads", exact: true });
  await sidebarSearch.click();
  await expect(references).toBeHidden();
  await expect(sidebarSearch).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(threadPath);
  await expect(options).toHaveAttribute("aria-expanded", "false");
  await expectNearFullComposerWidth(page);
  await capture(page, testInfo, "skill-picker-wide-mobile.png");
  await page.keyboard.press("Escape");
  await message.fill("");
  await message.pressSequentially("@");
  await expect(references).toBeVisible();
  const mobileComposerBox = (await page.getByTestId("composer").boundingBox())!;
  const mobilePickerBox = (await references.boundingBox())!;
  expect(mobilePickerBox.width).toBeGreaterThanOrEqual(mobileComposerBox.width - 3);
  await page.getByText("This thread is ready", { exact: true }).click();
  await expect(references).toBeHidden();
  await expect(page.getByTestId("composer").getByRole("textbox")).not.toBeFocused();
  await page.reload();
  await expect(options).toHaveAttribute("aria-expanded", "true");
  await options.click();
  await page.reload();
  await expect(options).toHaveAttribute("aria-expanded", "false");
});
