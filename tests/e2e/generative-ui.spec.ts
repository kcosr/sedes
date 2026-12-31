import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect } from "./fixtures.js";
import {
  capture,
  createDraftThread,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openWorkspaceDirectory,
  sendCurrentDraft,
} from "./helpers.js";
import {
  downloadSavedHtml,
  expectStandaloneHtml,
  mockup,
  openPage,
  pageCard,
  pageDocument,
  PNG,
  publish,
} from "./generative-ui-helpers.js";
import { movePanel, openPanel, panelAnnouncement, quickButton, stagePanel } from "./workspace-panel-helpers.js";
import { loadE2ERunContext } from "./run-context.js";

test("published HTML keeps revisions, downloads, target viewport, local images, and host isolation across screen sizes", async ({
  page,
  browserDiagnostics,
}, testInfo) => {
  const workspace = path.join(
    loadE2ERunContext().workspacesDirectory,
    "generative-ui",
  );
  const htmlPath = path.join(workspace, "mockup.html");
  await mkdir(path.join(workspace, "images"), { recursive: true });
  await writeFile(
    path.join(workspace, "images", "logo.png"),
    Buffer.from(PNG, "base64"),
  );
  await writeFile(htmlPath, mockup("one"));
  await writeFile(
    path.join(workspace, "report.HTM"),
    mockup("report").replace("images/logo.png", `data:image/png;base64,${PNG}`),
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openWorkspaceDirectory(page, workspace);
  const threadPath = await createDraftThread(page, "Generated page previews");
  const threadId = threadPath.split("/").at(-1)!;
  expect(
    (await page.request.post("/__e2e/pi/turn-response/arm")).status(),
  ).toBe(204);
  await fillAndPersistDraft(
    page,
    "Publish the mockup while this turn stays active.",
  );
  await sendCurrentDraft(page);
  await expect(
    page.getByRole("button", { name: "Stop", exact: true }),
  ).toBeVisible();
  try {
    const first = await publish(page, threadId, {
      path: htmlPath,
      title: "Inbox mockup",
      viewport: { width: 390, height: 600 },
    });
    const firstCard = pageCard(page, "Inbox mockup", 1);
    await firstCard.scrollIntoViewIfNeeded();
    const firstFrame = pageDocument(firstCard);
    await expect(
      firstCard.locator(".wb-media-frame-header, .page-frame-size"),
    ).toHaveCount(0);
    await expect(
      firstFrame.getByRole("heading", { name: "Inbox one" }),
    ).toBeVisible();
    await expect(
      firstFrame.getByText("Mobile layout", { exact: true }),
    ).toBeVisible();
    await expect(firstFrame.locator("#layout")).toHaveText(
      "Viewport 390 × 600",
    );
    await expect(
      firstFrame.getByText("Isolated from host", { exact: true }),
    ).toBeVisible();
    expect(await firstCard.locator("iframe").getAttribute("sandbox")).toBe(
      "allow-scripts",
    );
    await expect(firstCard.locator("iframe")).toHaveAttribute("inert", "");
    // Keyboard activation focuses the outer browsing context before a
    // pointer or Tab has ever moved focus to a control in the document.
    await firstCard.locator(".page-frame-viewport").press("Enter");
    await expect(firstCard.locator("iframe")).not.toHaveAttribute("inert", "");
    await page.keyboard.press("Escape");
    await expect(firstCard.getByRole("button", { name: "Interact with preview", exact: true })).toBeFocused();
    await expect(firstCard.locator("iframe")).toHaveAttribute("inert", "");
    await firstCard.locator(".page-frame-viewport").click({ position: { x: 20, y: 20 } });
    await expect(firstCard.locator("iframe")).not.toHaveAttribute("inert", "");
    await firstFrame.getByRole("button", { name: "Clicks: 0" }).click();
    await expect(
      firstFrame.getByRole("button", { name: "Clicks: 1" }),
    ).toBeVisible();
    await capture(page, testInfo, "generative-ui-phone-on-desktop.png");
    await page.keyboard.press("Escape");
    await expect(firstCard.locator("iframe")).toHaveAttribute("inert", "");
    await expect(firstCard.getByRole("button", { name: "Interact with preview", exact: true })).toBeFocused();
    await expect(firstFrame.getByRole("button", { name: "Clicks: 1" })).toBeVisible();

    // A document navigation retains its browsing context and is rejected;
    // a later host layout reparent creates a distinct context and is allowed.
    await firstFrame.locator("body").evaluate(() => location.reload());
    await expect(firstCard.getByRole("alert")).toHaveText(
      "Page preview unavailable.",
    );
    await firstCard.getByRole("button", { name: "Retry preview" }).click();
    await expect(
      firstFrame.getByRole("heading", { name: "Inbox one" }),
    ).toBeVisible();

    await writeFile(htmlPath, mockup("two"));
    const second = await publish(page, threadId, {
      path: htmlPath,
      title: "Inbox mockup",
      pageId: first.pageId,
      expectedRevision: 1,
      viewport: { width: 390, height: 600 },
    });
    expect(second.revision).toBe(2);
    const secondCard = pageCard(page, "Inbox mockup", 2);
    await secondCard.scrollIntoViewIfNeeded();
    await expect(
      pageDocument(secondCard).getByRole("heading", { name: "Inbox two" }),
    ).toBeVisible();
    await firstCard.scrollIntoViewIfNeeded();
    await expect(
      firstFrame.getByRole("heading", { name: "Inbox one" }),
    ).toBeVisible();

    // Chat opens the exact published revision in a maximized Pages panel.
    const viewer = await openPage(page, firstCard);
    const stage = page.locator(".workspace-panel-stage");
    await expect(stage).toHaveAttribute("data-maximized", "pages");
    await expect(stagePanel(page, "Chat")).toHaveCount(0);
    await expect(panelAnnouncement(page)).toHaveText("Pages panel maximized.");
    // The opening focus target must be in Pages even without the header.
    await expect.poll(() => viewer.evaluate(node => {
      const target = node.querySelector('[data-portal-target="pages"]');
      const active = document.activeElement;
      return target?.contains(active) ? "Pages" : active?.outerHTML.slice(0, 300);
    })).toBe("Pages");
    const showHeaders = viewer.getByRole("button", { name: "Show headers", exact: true });
    await expect(showHeaders).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Back to Pages" })).toBeHidden();
    const backToChat = viewer.getByRole("button", { name: "Back to Chat", exact: true });
    const revisionFrame = pageDocument(viewer);
    await test.step("only an unhandled Escape in the live document returns a direct open to Chat", async () => {
      await expect(backToChat).toBeVisible();
      const counter = revisionFrame.locator("#counter");
      await counter.click();
      await counter.evaluate(button => {
        const message = { type: "sedes:page-escape", channel: window.name };
        parent.postMessage(message, "*");
        top?.postMessage(message, "*");
        const fake = new MessageChannel();
        parent.postMessage({ type: "sedes:page-escape-port", channel: window.name }, "*", [fake.port2]);
        fake.port1.postMessage(null);
        fake.port1.close();
        button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        button.addEventListener("keydown", event => event.preventDefault(), { once: true });
      });
      // The page cancels the first press. Holding the key must not bypass that cancellation.
      await page.keyboard.down("Escape");
      await page.keyboard.down("Escape");
      await page.keyboard.up("Escape");
      await page.keyboard.press("Shift+Escape");
      await page.keyboard.press("Enter");
      await expect(counter).toHaveText("Clicks: 2");

      await counter.evaluate(() => {
        const dialog = document.createElement("dialog");
        dialog.textContent = "Page options";
        document.body.append(dialog);
        dialog.showModal();
      });
      await expect(revisionFrame.getByRole("dialog")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(revisionFrame.getByRole("dialog")).toBeHidden();
      await expect(counter).toBeFocused();
      await expect(stage).toHaveAttribute("data-maximized", "pages");

      // Many mockups use an ARIA dialog and remove it without canceling
      // the key. An expanded disclosure on its own must still allow exit.
      await counter.evaluate(button => {
        const modal = document.createElement("div");
        modal.setAttribute("role", "dialog");
        modal.textContent = "Page details";
        document.body.append(modal);
        button.setAttribute("aria-expanded", "true");
        button.addEventListener("keydown", () => { modal.hidden = true; }, { once: true });
      });
      await page.keyboard.press("Escape");
      await expect(revisionFrame.getByRole("dialog")).toHaveCount(0);
      await expect(counter).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
      await expect(firstCard.getByRole("button", { name: /^Open in Pages/ })).toBeFocused();
      await openPage(page, firstCard);
      await expect(backToChat).toBeVisible();
    });
    await showHeaders.click();
    await expect(backToChat).toBeHidden();
    await expect(viewer.getByLabel("Revision 1 of 2")).toHaveText("1/2");
    await expect(viewer.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(revisionFrame.getByRole("heading", { name: "Inbox one" })).toBeVisible();
    await quickButton(page, "Chat").click();
    await expect(panelAnnouncement(page)).toBeEmpty();
    await openPage(page, firstCard);
    await expect(panelAnnouncement(page)).toHaveText("Pages panel maximized.");
    await viewer.getByRole("button", { name: "Restore Pages panel", exact: true }).click();
    await expect(stagePanel(page, "Chat")).toBeVisible();
    await viewer.getByRole("button", { name: "Next page revision", exact: true }).click();
    await expect(revisionFrame.getByRole("heading", { name: "Inbox two" })).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Return to published revision 1" })).toHaveText("2/2");
    // Browsing history does not lock the document: the next publication follows
    // the same page even when the viewer is deliberately showing an older one.
    await viewer.getByRole("button", { name: "Previous page revision", exact: true }).click();
    await expect(revisionFrame.getByRole("heading", { name: "Inbox one" })).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "false");

    await writeFile(htmlPath, mockup("three"));
    await publish(page, threadId, {
      path: htmlPath,
      title: "Inbox mockup",
      pageId: first.pageId,
      expectedRevision: 2,
      viewport: { width: 390, height: 600 },
    });
    await expect(viewer.getByRole("button", { name: "Return to published revision 1" })).toHaveText("3/3");
    await expect(revisionFrame.getByRole("heading", { name: "Inbox three" })).toBeVisible();
    await capture(page, testInfo, "generative-ui-pages-auto-update-desktop.png");
    await revisionFrame.getByRole("button", { name: "Clicks: 0" }).click();
    await revisionFrame.getByLabel("Draft note").fill("Preserved during revision notifications");
    await viewer.locator(".page-frame-document").evaluate(frame => {
      (window as unknown as { __revisionNotificationFrame?: Element }).__revisionNotificationFrame = frame;
    });
    const refreshedList = page.waitForResponse(response => response.url().includes(`/api/threads/${threadId}/pages?`));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await refreshedList;
    await expect(viewer.getByRole("button", { name: "Return to published revision 1" })).toHaveText("3/3");
    // Rediscovering the current revision must not reload its live frame.
    expect(await viewer.locator(".page-frame-document").evaluate(frame =>
      (window as unknown as { __revisionNotificationFrame?: Element }).__revisionNotificationFrame === frame,
    )).toBe(true);
    await expect(revisionFrame.getByRole("button", { name: "Clicks: 1" })).toBeVisible();
    await expect(revisionFrame.getByLabel("Draft note")).toHaveValue("Preserved during revision notifications");

    await viewer.getByRole("button", { name: "Lock page revision", exact: true }).click();
    await expect(viewer.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "true");
    await writeFile(htmlPath, mockup("four"));
    await publish(page, threadId, {
      path: htmlPath,
      title: "Inbox mockup",
      pageId: first.pageId,
      expectedRevision: 3,
      viewport: { width: 390, height: 600 },
    });
    await expect(viewer.getByRole("button", { name: "Return to published revision 1" })).toHaveText("3/4");
    await expect(revisionFrame.getByRole("heading", { name: "Inbox three" })).toBeVisible();
    expect(await viewer.locator(".page-frame-document").evaluate(frame =>
      (window as unknown as { __revisionNotificationFrame?: Element }).__revisionNotificationFrame === frame,
    )).toBe(true);
    await expect(revisionFrame.getByLabel("Draft note")).toHaveValue("Preserved during revision notifications");
    await capture(page, testInfo, "generative-ui-pages-locked-desktop.png");
    await viewer.getByRole("button", { name: "Lock page revision", exact: true }).click();
    await expect(viewer.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(viewer.getByRole("button", { name: "Return to published revision 1" })).toHaveText("4/4");
    await expect(revisionFrame.getByRole("heading", { name: "Inbox four" })).toBeVisible();

    // Lock an older revision before checking that panel arrangement and hiding
    // preserve the selection independently of the latest saved publication.
    await viewer.getByRole("button", { name: "Previous page revision", exact: true }).click();
    await expect(revisionFrame.getByRole("heading", { name: "Inbox three" })).toBeVisible();
    await viewer.getByRole("button", { name: "Previous page revision", exact: true }).click();
    await expect(revisionFrame.getByRole("heading", { name: "Inbox two" })).toBeVisible();
    await viewer.getByRole("button", { name: "Lock page revision", exact: true }).click();
    await expect(viewer.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(viewer.getByRole("button", { name: "Return to published revision 1" })).toHaveText("2/4");
    await revisionFrame.getByRole("button", { name: "Clicks: 0" }).click();
    await revisionFrame.getByLabel("Draft note").fill("Preserved while arranging panels");

    await expect(revisionFrame.getByRole("button", { name: "Clicks: 1" })).toBeVisible();
    await expect(revisionFrame.getByLabel("Draft note")).toHaveValue("Preserved while arranging panels");
    // Browser frame identity and unsent input survive visible geometry changes.
    await viewer.locator(".page-frame-document").evaluate(frame => {
      (window as unknown as { __pagesFrame?: Element }).__pagesFrame = frame;
    });
    const expectLivePage = async () => {
      expect(await viewer.locator(".page-frame-document").evaluate(frame =>
        (window as unknown as { __pagesFrame?: Element }).__pagesFrame === frame,
      )).toBe(true);
      await expect(revisionFrame.getByRole("button", { name: "Clicks: 1" })).toBeVisible();
      await expect(revisionFrame.getByLabel("Draft note")).toHaveValue("Preserved while arranging panels");
    };
    await capture(page, testInfo, "generative-ui-pages-beside-streaming-chat.png");
    const viewHeight = () => viewer.locator(".page-frame-viewport").evaluate(el => el.clientHeight);
    const withHeaders = await viewHeight();
    await viewer.getByRole("button", { name: "Hide headers" }).click();
    await expect.poll(viewHeight).toBeGreaterThan(withHeaders);
    await expectLivePage();
    await showHeaders.click();
    await expect.poll(viewHeight).toBe(withHeaders);
    await expectLivePage();
    await viewer.getByRole("button", { name: "Maximize Pages panel", exact: true }).click();
    const stageBox = (await page.locator(".workspace-panel-stage").boundingBox())!;
    await expect.poll(async () => Math.round((await viewer.boundingBox())!.width)).toBe(Math.round(stageBox.width));
    await expectLivePage();
    await capture(page, testInfo, "generative-ui-pages-maximized.png");
    // A manual maximize returns to the split and keeps the same live frame.
    await viewer.getByRole("button", { name: "Hide headers" }).click();
    await expect(viewer.getByRole("button", { name: "Restore panel", exact: true })).toBeVisible();
    await revisionFrame.getByLabel("Draft note").press("Escape");
    await expect(stagePanel(page, "Chat")).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Close Pages", exact: true })).toBeVisible();
    await stagePanel(page, "Chat").getByRole("region", { name: "Messages" }).press("Escape");
    await expectLivePage();
    await showHeaders.click();
    await movePanel(page, "Pages", "Left");
    await expectLivePage();
    await movePanel(page, "Pages", "Right");
    const resize = page.getByRole("separator", { name: "Resize Pages panel" });
    const resizeBox = (await resize.boundingBox())!;
    const beforeWidth = (await viewer.boundingBox())!.width;
    await page.mouse.move(resizeBox.x + resizeBox.width / 2, resizeBox.y + resizeBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(resizeBox.x - 60, resizeBox.y + resizeBox.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await viewer.boundingBox())!.width).toBeGreaterThan(beforeWidth + 40);
    await expectLivePage();

    // Hidden Pages retains its selected revision, but stops the authored frame.
    await quickButton(page, "Pages").click();
    await expect(viewer).toHaveCount(0);
    await expect(page.locator('.workspace-panel-parking iframe')).toHaveCount(0);
    await quickButton(page, "Pages").click();
    await expect(viewer).toBeVisible();
    await expect(revisionFrame.getByRole("heading", { name: "Inbox two" })).toBeVisible();
    await expect(revisionFrame.getByRole("button", { name: "Clicks: 0" })).toBeVisible();
    await expect(revisionFrame.getByLabel("Draft note")).toHaveValue("Saved résumé");
    await expect(viewer.getByRole("button", { name: "Return to published revision 1" })).toHaveText("2/4");
    await expect(viewer.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "true");
    await quickButton(page, "Pages").click();

    await page.setViewportSize({ width: 360, height: 900 });
    await firstCard.scrollIntoViewIfNeeded();
    await expect(firstFrame.locator("#layout")).toHaveText("Viewport 390 × 600");
    await expect.poll(async () => (await firstCard.locator("iframe").boundingBox())!.width).toBeLessThan(390);
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "generative-ui-phone-on-phone.png");
    const phone = await openPage(page, firstCard);
    await expect(stage).toHaveAttribute("data-layout", "single");
    await expect(stagePanel(page, "Chat")).toHaveCount(0);
    await expect(phone.getByLabel("Revision 1 of 4")).toHaveText("1/4");
    await expect(phone.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(pageDocument(phone).locator("#layout")).toHaveText("Viewport 390 × 600");
    await expect(phone.locator(".page-frame-document")).not.toHaveAttribute("inert", "");
    await expect(phone.getByRole("button", { name: /interact.*preview/i })).toHaveCount(0);
    const percentage = phone.getByRole("button", { name: /^Zoom percentage:/ });
    await percentage.click();
    await expect(phone.getByRole("group", { name: "Zoom presets" })).toBeVisible();
    await percentage.press("Escape");
    await expect(phone).toBeVisible();
    await expect(phone.getByRole("group", { name: "Zoom presets" })).toHaveCount(0);
    await expect(percentage).toBeFocused();
    await pageDocument(phone).getByRole("button", { name: "Clicks: 0" }).click();
    await expect(pageDocument(phone).getByRole("button", { name: "Clicks: 1" })).toBeVisible();
    const initialScale = await phone.locator("iframe").evaluate(frame => getComputedStyle(frame).transform);
    await phone.getByRole("button", { name: "Zoom in", exact: true }).click();
    await expect.poll(() => phone.locator("iframe").evaluate(frame => getComputedStyle(frame).transform)).not.toBe(initialScale);
    await expect(pageDocument(phone).locator("#layout")).toHaveText("Viewport 390 × 600");
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "generative-ui-pages-mobile.png");
    await phone.getByRole("button", { name: "Lock page revision", exact: true }).click();
    await expect(phone.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "true");
    await writeFile(htmlPath, mockup("five"));
    await publish(page, threadId, {
      path: htmlPath,
      title: "Inbox mockup",
      pageId: first.pageId,
      expectedRevision: 4,
      viewport: { width: 390, height: 600 },
    });
    await expect(phone.getByLabel("Revision 1 of 5")).toHaveText("1/5");
    await expect(pageDocument(phone).getByRole("heading", { name: "Inbox one" })).toBeVisible();
    await expect(pageDocument(phone).getByRole("button", { name: "Clicks: 1" })).toBeVisible();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "generative-ui-pages-locked-mobile.png");
    await phone.getByRole("button", { name: "Lock page revision", exact: true }).click();
    await expect(phone.getByRole("button", { name: "Lock page revision", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(phone.getByRole("button", { name: "Return to published revision 1" })).toHaveText("5/5");
    await expect(pageDocument(phone).getByRole("heading", { name: "Inbox five" })).toBeVisible();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "generative-ui-pages-auto-update-mobile.png");
    // Dispatch the same cancelable requests as Android Back; panel and app
    // unit tests cover the native listener's ordering.
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("sedes:close-page", { cancelable: true })))).toBe(true);
    await expect(phone.getByRole("navigation", { name: "Published pages" })).toBeVisible();
    await expect(phone.locator("iframe")).toHaveCount(0);
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("sedes:close-page", { cancelable: true })))).toBe(false);
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("sedes:show-chat", { cancelable: true })))).toBe(true);
    await expect(stagePanel(page, "Chat")).toBeVisible();
    await expect(phone).toHaveCount(0);

    const responsive = await publish(page, threadId, {
      html: '<!doctype html><html><head><style>body{margin:0}div{height:28px;background:#e3ebff}</style></head><body><div id="component">Chat bubble example</div><script>document.querySelector("#component").dataset.width=innerWidth;addEventListener("resize",()=>document.querySelector("#component").dataset.width=innerWidth)</script></body></html>',
      title: "Chat component",
    });
    const componentCard = pageCard(page, responsive.title, 1);
    await componentCard.scrollIntoViewIfNeeded();
    const componentFrame = pageDocument(componentCard);
    await expect(componentFrame.getByText("Chat bubble example")).toBeVisible();
    await expect
      .poll(
        async () =>
          (await componentCard.locator("iframe").boundingBox())!.height,
      )
      .toBe(28);
    const narrowWidth = Number(
      await componentFrame.locator("#component").getAttribute("data-width"),
    );
    expect(narrowWidth).toBeLessThan(360);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await componentCard.scrollIntoViewIfNeeded();
    await expect
      .poll(async () =>
        Number(
          await componentFrame.locator("#component").getAttribute("data-width"),
        ),
      )
      .toBeGreaterThan(narrowWidth);
    await capture(page, testInfo, "generative-ui-responsive-component.png");

    // The source files are editable inputs, not live dependencies of saved revisions.
    // Bring revision 4 onscreen briefly before scrolling back to revision 1 so
    // an offscreen preloaded inline preview finishes its initial frame instead
    // of leaving a pending recovery entry across the reload.
    await pageCard(page, "Inbox mockup", 4).scrollIntoViewIfNeeded();
    await expect(
      pageDocument(pageCard(page, "Inbox mockup", 4)).getByRole("heading", { name: "Inbox four" }),
    ).toBeVisible();
    await firstCard.scrollIntoViewIfNeeded();
    await expect(firstFrame.getByRole("heading", { name: "Inbox one" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => localStorage.getItem("sedes-page-preview-pending"))).toBeNull();
    await rm(htmlPath);
    await rm(path.join(workspace, "images", "logo.png"));
    await page.reload();
    await firstCard.scrollIntoViewIfNeeded();
    await expect(
      firstFrame.getByRole("heading", { name: "Inbox one" }),
    ).toBeVisible();
    await expect(
      firstFrame.getByRole("img", { name: "Saved local logo" }),
    ).toHaveAttribute("src", /^data:image\/png;base64,/);
    expect(
      await firstFrame
        .getByRole("img", { name: "Saved local logo" })
        .evaluate((image) => (image as HTMLImageElement).naturalWidth),
    ).toBe(1);
    await test.step("Files inherits Show headers from Pages across reload and opens saved HTML interactively", async () => {
      await writeFile(path.join(workspace, "notes.txt"), "Notes");
      await openPanel(page, "Files");
      const files = stagePanel(page, "Files");
      const report = files.getByRole("treeitem", { name: /^report\.HTM\b/ });
      await report.click();
      const document = pageDocument(files);
      await expect(document.getByText("Isolated from host")).toBeVisible();
      await expect(files.locator(".page-frame-document")).toHaveAttribute("sandbox", "allow-scripts");
      // The report has min-height:100vh. Its layout tracks the entire
      // sidebar, including the space behind the floating toolbar.
      const fileHeight = () => files.locator(".page-frame-viewport").evaluate(el => (el as HTMLElement).offsetHeight);
      const reportHeight = () => document.locator("body").evaluate(() => innerHeight);
      const withHeaders = await fileHeight();
      expect(withHeaders).toBeGreaterThan(640);
      await expect.poll(reportHeight).toBe(withHeaders);
      await document.getByRole("button", { name: "Clicks: 0" }).click();
      await files.getByRole("button", { name: "Zoom in", exact: true }).click();
      await expect.poll(reportHeight).toBe(withHeaders);
      await files.getByRole("button", { name: "Hide headers" }).click();
      await expect.poll(fileHeight).toBeGreaterThan(withHeaders);
      await expect.poll(reportHeight).toBe(await fileHeight());
      await expect(files.getByRole("tab", { name: /report\.HTM/ })).toBeHidden();
      await expect(files.getByRole("button", { name: /^Zoom percentage:/ })).toHaveText("125%");
      await expect(document.getByRole("button", { name: "Clicks: 1" })).toBeVisible();
      await capture(page, testInfo, "workspace-html-beside-chat.png");
      // A direct open displaced Files. The visible exit restores that split.
      await openPage(page, firstCard);
      await backToChat.click();
      await expect(viewer).toHaveCount(0);
      await expect(stagePanel(page, "Chat")).toBeVisible();
      await expect(files.getByRole("button", { name: "Close Files", exact: true })).toBeVisible();
      await files.getByRole("button", { name: "Show headers" }).click();
      await files.getByRole("button", { name: "Source", exact: true }).click();
      await files.getByRole("button", { name: "Preview", exact: true }).press("Escape");
      await expect(files).toContainText("Inbox report");
      await expect(files.getByRole("button", { name: "Preview", exact: true })).toBeVisible();
      await expect(files.locator("iframe")).toHaveCount(0);
      // A fresh open should include a newer save even when the tab cached Source.
      await writeFile(
        path.join(workspace, "report.HTM"),
        mockup("revised report").replace("images/logo.png", `data:image/png;base64,${PNG}`),
      );
      await files.getByRole("button", { name: "Toggle file browser" }).click();
      await report.click();
      await expect(document.getByRole("heading", { name: "Inbox revised report" })).toBeVisible();
      await expect(document.getByRole("button", { name: "Clicks: 0" })).toBeVisible();
      await expect(files.getByRole("button", { name: /^Zoom percentage:/ })).toHaveText("100%");

      // Escape on a host control and two frames deep must both protect other tabs' drafts.
      await files.getByRole("button", { name: "Toggle file browser" }).click();
      await files.getByRole("treeitem", { name: /^notes\.txt\b/ }).click();
      await files.getByRole("button", { name: "Edit", exact: true }).click();
      await files.locator('[contenteditable="true"][role="textbox"]').click();
      await page.keyboard.type(" draft");
      await expect(files.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
      await files.getByRole("tab", { name: /report\.HTM/ }).click();
      await files.getByRole("button", { name: "Hide headers" }).click();
      const zoom = files.getByRole("button", { name: /^Zoom percentage:/ });
      await zoom.click();
      await expect(files.getByRole("group", { name: "Zoom presets" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(files.getByRole("group", { name: "Zoom presets" })).toHaveCount(0);
      await expect(zoom).toBeFocused();
      const guard = page.getByRole("dialog", { name: "Discard unsaved changes?" });
      await expect(guard).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(guard).toContainText("Closing Files will discard its unsaved changes.");
      await guard.getByRole("button", { name: "Keep editing" }).click();
      await files.getByRole("button", { name: "Show headers" }).click();
      await document.getByRole("button", { name: "Clicks: 0" }).click();
      await page.keyboard.press("Escape");
      await guard.getByRole("button", { name: "Discard and close" }).click();
      await expect(files).toBeHidden();
      await expect(stagePanel(page, "Chat").locator(":focus")).toBeVisible();
    });

    // Export an older saved revision after both source files are gone. Live
    // interaction stays in the preview; the download contains the publication.
    const downloadViewer = await openPage(page, secondCard);
    await expect(pageDocument(downloadViewer).getByRole("heading", { name: "Inbox two" })).toBeVisible();
    await downloadViewer.getByRole("button", { name: "Previous page revision" }).click();
    await expect(pageDocument(downloadViewer).getByRole("heading", { name: "Inbox one" })).toBeVisible();
    await pageDocument(downloadViewer).getByLabel("Draft note").fill("Unsaved live note");
    await pageDocument(downloadViewer).getByRole("button", { name: "Clicks: 0", exact: true }).click();
    const firstDownload = await downloadSavedHtml(page, downloadViewer, browserDiagnostics, testInfo, 1, "inbox-revision-1.html");
    expect(firstDownload.html).toContain("Inbox one");
    expect(firstDownload.html).not.toContain("Inbox two");
    expect(firstDownload.html).not.toContain("charset=");
    await expectStandaloneHtml(page, firstDownload.filePath, "Inbox one");
    await expect(pageDocument(downloadViewer).getByLabel("Draft note")).toHaveValue("Unsaved live note");
    await expect(pageDocument(downloadViewer).getByRole("button", { name: "Clicks: 1", exact: true })).toBeVisible();
    await expect(downloadViewer.getByRole("button", { name: "Download HTML", exact: true })).toBeVisible();
    await capture(page, testInfo, "generative-ui-download-desktop.png");
    await downloadViewer.getByRole("button", { name: "Close Pages panel", exact: true }).click();
    await expect(downloadViewer).toBeHidden();
    await test.step("a viewport-height app fills its Chat card and follows the Pages viewer", async () => {
      const app = await publish(page, threadId, {
        title: "Workspace inventory",
        html: `<!doctype html><style>
          body{margin:0;overflow:hidden}main{height:100dvh;overflow:auto}
          article{height:1800px;display:grid;align-content:space-between;background:#e8f1fd}
          section{padding:14px;font:16px system-ui;border-bottom:1px solid #ccd9eb;color:#183c43}
        </style><main><article><input aria-label="Filter">
          ${Array.from({ length: 30 }, (_, i) => `<section>Workspace ${i + 1}</section>`).join("")}
          <footer>Last workspace</footer>
        </article></main>
        <script>window.sedes.onSubmit(() => document.querySelector("input").value)</script>`,
      });
      const card = pageCard(page, app.title, 1);
      await card.scrollIntoViewIfNeeded();
      const inline = pageDocument(card).locator("main");
      await expect.poll(() => inline.evaluate(el => el.clientHeight)).toBe(640);
      await page.setViewportSize({ width: 1440, height: 600 });
      const limit = () => card.locator(".page-frame-viewport").evaluate(el => parseInt(getComputedStyle(el).maxHeight));
      await expect.poll(limit).toBeLessThan(640);
      await expect.poll(() => inline.evaluate(el => el.clientHeight)).toBe(await limit());
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect.poll(() => inline.evaluate(el => el.clientHeight)).toBe(640);

      const panel = await openPage(page, card);
      const view = panel.locator(".page-frame-viewport");
      const inner = pageDocument(panel);
      await inner.getByRole("textbox").fill("Keep this filter");
      const expectFullHeight = async () => {
        await expect.poll(async () => {
          const available = await view.evaluate(el => (el as HTMLElement).offsetHeight);
          const actual = await inner.locator("main").evaluate(el => el.clientHeight);
          return Math.abs(actual - available);
        }).toBeLessThanOrEqual(1);
      };
      const controls = panel.getByRole("group", { name: "Page zoom controls" });
      const send = controls.getByRole("button", { name: "Send page response" });
      const expectFloatingControls = async () => {
        await expect(send).toBeEnabled();
        await view.evaluate(el => { el.scrollTop = 0; });
        const frame = (await panel.locator(".page-frame-document").boundingBox())!;
        const toolbar = (await controls.boundingBox())!;
        expect(toolbar.y + toolbar.height).toBeLessThan(frame.y + frame.height);
        const panelBox = (await panel.locator(".page-document").boundingBox())!;
        expect(Math.abs(panelBox.y + panelBox.height - frame.y - frame.height)).toBeLessThanOrEqual(1);
        expect(toolbar.x).toBeGreaterThanOrEqual(frame.x);
        expect(toolbar.x + toolbar.width).toBeLessThanOrEqual(frame.x + frame.width);
        await expect(send).toBeInViewport({ ratio: 1 });
      };
      for (const height of [1000, 780, 960]) {
        await page.setViewportSize({ width: 1440, height });
        await expectFullHeight();
      }
      await expect(inner.getByRole("textbox")).toHaveValue("Keep this filter");
      await expectFloatingControls();
      await capture(page, testInfo, "generative-ui-page-controls-desktop.png");
      await inner.locator("main").evaluate(el => { el.scrollTop = el.scrollHeight; });
      await view.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const bottom = await inner.locator("footer").boundingBox();
      const toolbar = await controls.boundingBox();
      expect(bottom!.y + bottom!.height).toBeLessThanOrEqual(toolbar!.y);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(stage).toHaveAttribute("data-layout", "single");
      await expectFullHeight();
      await expectFloatingControls();
      await capture(page, testInfo, "generative-ui-page-controls-phone.png");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await panel.getByRole("button", { name: "Close Pages panel", exact: true }).click();
    });
    const longPage = await publish(page, threadId, {
      html: '<!doctype html><style>body{margin:0;height:2200px;background:#eef2ff}</style><h1>Long library example</h1>',
      title: "Long example",
      viewport: { width: 390 },
    });
    const longCard = pageCard(page, longPage.title, 1);
    await longCard.scrollIntoViewIfNeeded();
    const longViewer = await openPage(page, longCard);
    await expect(pageDocument(longViewer).getByRole("heading", { name: "Long library example" })).toBeVisible();
    const longFrame = longViewer.locator(".page-frame-document");
    await expect.poll(async () => (await longFrame.boundingBox())?.width).toBe(390);
    await longViewer.getByRole("button", { name: "Zoom out", exact: true }).click();
    await longViewer.getByRole("button", { name: "Fit to view" }).click();
    await expect.poll(async () => (await longFrame.boundingBox())?.width).toBe(390);
    await expect.poll(() => longViewer.locator(".page-frame-viewport").evaluate(
      (element) => element.scrollHeight > element.clientHeight,
    )).toBe(true);
    await capture(page, testInfo, "generative-ui-fullscreen-auto-height.png");
    await longViewer.getByRole("button", { name: "Restore Pages panel", exact: true }).click();
    await longViewer.getByRole("button", { name: "Back to Pages", exact: true }).click();
    const library = stagePanel(page, "Pages");
    const libraryList = library.getByRole("navigation", { name: "Published pages" });
    await expect(libraryList).toBeVisible();
    await capture(page, testInfo, "generative-ui-pages-browser.png");
    await expect(library.locator("iframe")).toHaveCount(0);
    await expect(library.getByRole("textbox")).toHaveCount(0);
    await library.getByRole("button", { name: "Refresh pages", exact: true }).click();
    await libraryList.getByRole("button", { name: "Chat component", exact: true }).click();
    await expect(pageDocument(library).getByText("Chat bubble example")).toBeVisible();
    await expect(library.getByRole("group", { name: "Page revision controls" })).toHaveCount(0);
    // Responsive content uses the full stage beyond the former dialog's caps.
    await page.setViewportSize({ width: 1920, height: 1200 });
    await library.getByRole("button", { name: "Maximize Pages panel", exact: true }).click();
    await expect.poll(async () => Number(await pageDocument(library).locator("#component").getAttribute("data-width"))).toBeGreaterThan(1200);
    await expect.poll(async () => (await library.locator(".page-frame-document").boundingBox())!.width).toBeGreaterThan(1200);
    expect((await library.boundingBox())!.height).toBeGreaterThan(900);
    await capture(page, testInfo, "generative-ui-responsive-pages-maximized.png");
    await library.getByRole("button", { name: "Restore Pages panel", exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await library.getByRole("button", { name: "Back to Pages", exact: true }).click();
    await libraryList
      .getByRole("button", { name: "Inbox mockup", exact: true })
      .click();
    await expect(
      pageDocument(library).getByRole("heading", { name: "Inbox five" }),
    ).toBeVisible();
    await expect(library.getByLabel("Revision 5 of 5")).toHaveText("5/5");
    for (const version of ["four", "three", "two"]) {
      await library.getByRole("button", { name: "Previous page revision" }).click();
      await expect(pageDocument(library).getByRole("heading", { name: `Inbox ${version}` })).toBeVisible();
    }
    const secondDownload = await downloadSavedHtml(page, library, browserDiagnostics, testInfo, 2, "inbox-revision-2.html");
    expect(secondDownload.html).toContain("Inbox two");
    expect(secondDownload.html).not.toContain("Inbox five");
    expect(secondDownload.html).toContain('charset="windows-1252"');
    await expectStandaloneHtml(page, secondDownload.filePath, "Inbox two");
    await library.getByRole("button", { name: "Return to published revision 5", exact: true }).click();
    await expect(pageDocument(library).getByRole("heading", { name: "Inbox five" })).toBeVisible();
    await expect(library.getByRole("button", { name: "Download HTML", exact: true })).toBeVisible();
    await pageDocument(library)
      .getByRole("button", { name: "Clicks: 0" })
      .click();
    await expect(
      pageDocument(library).getByRole("button", { name: "Clicks: 1" }),
    ).toBeVisible();
    await capture(page, testInfo, "generative-ui-saved-pages.png");
    await page.keyboard.press("Escape");
    await expect(library).toHaveCount(0);
    await expect(quickButton(page, "Pages")).toHaveCount(0);
    await expect(stagePanel(page, "Chat").locator(":focus")).toBeVisible();
    // Reader input relinquishes the streaming transcript's live-edge follow.
    // A programmatic scroll alone deliberately does not change that ownership.
    const messages = page.getByRole("region", { name: "Messages", exact: true });
    const beforeReaderScroll = await messages.evaluate((element) => element.scrollTop);
    await messages.hover({ position: { x: 10, y: 10 } });
    await page.mouse.wheel(0, -120);
    await expect.poll(() => messages.evaluate((element) => element.scrollTop)).toBeLessThan(beforeReaderScroll);
    await firstCard.scrollIntoViewIfNeeded();
    await expect(firstCard).toBeInViewport();
    await expect(
      firstFrame.getByRole("heading", { name: "Inbox one" }),
    ).toBeVisible();
    // The controlled sink detects actual HTTP requests, not browser request
    // events that a CSP can reject before any network access takes place.
    const framingViolation =
      /^Framing ['"].+['"] violates the following Content Security Policy directive: /u;
    browserDiagnostics.allowedConsoleErrors.push(framingViolation);
    const blocked = page.waitForEvent("console", {
      predicate: (message) =>
        message.type() === "error" && framingViolation.test(message.text()),
    });
    await firstFrame.locator("body").evaluate((_body, destination) => {
      location.href = destination;
    }, new URL("/__e2e/page-navigation-sink", page.url()).toString());
    await blocked;
    expect(
      await (
        await page.request.get("/__e2e/page-navigation-sink-count")
      ).json(),
    ).toEqual({ hits: 0 });

    // Thread-following content never shows the prior thread's live document.
    await openPanel(page, "Pages");
    await expect(library).toHaveAttribute("data-region", "right");
    await expect(stagePanel(page, "Chat")).toBeVisible();
    await library.getByRole("navigation", { name: "Published pages" }).getByRole("button", { name: "Inbox mockup", exact: true }).click();
    await expect(pageDocument(library).getByRole("heading", { name: "Inbox five" })).toBeVisible();
    await createDraftThread(page, "No pages from another thread");
    await expect(library.getByText("No pages have been published.", { exact: true })).toBeVisible();
    await expect(library.locator("iframe")).toHaveCount(0);
    await expect(library.getByRole("button", { name: "Send page response" })).toHaveCount(0);
  } finally {
    await page.request.post("/__e2e/pi/turn-response/release");
  }
});
