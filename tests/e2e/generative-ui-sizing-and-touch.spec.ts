import { mkdir } from "node:fs/promises";
import path from "node:path";
import { test, expect } from "./fixtures.js";
import {
  capture,
  createDraftThread,
  fillAndPersistDraft,
  openWorkspaceDirectory,
  sendCurrentDraft,
} from "./helpers.js";
import {
  openPage,
  pageCard,
  pageDocument,
  publish,
} from "./generative-ui-helpers.js";
import { loadE2ERunContext } from "./run-context.js";

test("page loading waits for transfer completion and viewport-based content reaches a bounded height", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    if (location.href !== "about:srcdoc") return;
    const documentWindow = window as Window & {
      suspendPreviewAnimation?: boolean;
      suspendedPreviewFrames?: number;
      resumePreviewAnimation?: () => void;
    };
    const requestFrame = window.requestAnimationFrame.bind(window);
    const suspended: FrameRequestCallback[] = [];
    documentWindow.resumePreviewAnimation = () => {
      documentWindow.suspendPreviewAnimation = false;
      for (const callback of suspended.splice(0)) requestFrame(callback);
    };
    window.requestAnimationFrame = callback => {
      if (!documentWindow.suspendPreviewAnimation) return requestFrame(callback);
      documentWindow.suspendedPreviewFrames = (documentWindow.suspendedPreviewFrames ?? 0) + 1;
      suspended.push(callback);
      return 0;
    };
  });
  const workspace = path.join(
    loadE2ERunContext().workspacesDirectory,
    "generative-ui-sizing",
  );
  await mkdir(workspace, { recursive: true });
  await openWorkspaceDirectory(page, workspace);
  const threadPath = await createDraftThread(
    page,
    "Preview loading and sizing",
  );
  const threadId = threadPath.split("/").at(-1)!;
  expect(
    (await page.request.post("/__e2e/pi/turn-response/arm")).status(),
  ).toBe(204);
  await fillAndPersistDraft(
    page,
    "Keep this turn open while the page previews render.",
  );
  await sendCurrentDraft(page);
  await expect(
    page.getByRole("button", { name: "Stop", exact: true }),
  ).toBeVisible();
  let releaseResponse!: () => void;
  let observeRequest!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  const requestObserved = new Promise<void>((resolve) => {
    observeRequest = resolve;
  });
  let firstRequest = true;
  await page.route("**/page-render/*", async (route) => {
    const response = await route.fetch();
    if (firstRequest) {
      firstRequest = false;
      observeRequest();
      await responseGate;
    }
    await route.fulfill({ response });
  });
  try {
    await publish(page, threadId, {
      html: "<!doctype html><html><head><script>window.suspendPreviewAnimation=true</script></head><body><p>Slow valid document</p></body></html>",
      title: "Slow delivery",
    });
    const slow = pageCard(page, "Slow delivery", 1);
    await slow.scrollIntoViewIfNeeded();
    await requestObserved;
    await expect(slow.locator(".page-frame-document")).toBeAttached();
    // Timing is the behavior under test: a still-downloading valid document
    // must survive the former ten-second bootstrap deadline.
    await page.waitForTimeout(11_000);
    await expect(slow.getByRole("alert")).toHaveCount(0);
    await expect(slow.locator(".page-frame-document")).toBeAttached();
    releaseResponse();
    await expect(
      pageDocument(slow).getByText("Slow valid document"),
    ).toBeVisible();
    // Model WebView's suppressed painting callbacks for offscreen previews.
    // Loading must complete even while every rAF is held, while interrupted-
    // render recovery still waits for the first measured animation frame.
    await expect.poll(() => pageDocument(slow).locator("body").evaluate(() =>
      (window as Window & { suspendedPreviewFrames?: number }).suspendedPreviewFrames ?? 0,
    )).toBeGreaterThan(0);
    const pendingRecovery = await page.evaluate(() => localStorage.getItem("sedes-page-preview-pending"));
    expect(pendingRecovery).not.toBeNull();
    // Timing is the behavior under test: suppressing painting after load
    // must survive the separate ten-second bootstrap deadline as well.
    await page.waitForTimeout(11_000);
    await expect(slow.getByRole("alert")).toHaveCount(0);
    await expect(slow.locator(".page-frame-document")).toBeAttached();
    expect(await page.evaluate(() => localStorage.getItem("sedes-page-preview-pending"))).toBe(pendingRecovery);
    await capture(page, testInfo, "generative-ui-preview-without-paint.png");
    await pageDocument(slow).locator("body").evaluate(() =>
      (window as Window & { resumePreviewAnimation?: () => void }).resumePreviewAnimation?.(),
    );
    await expect.poll(() => page.evaluate(() => localStorage.getItem("sedes-page-preview-pending"))).toBeNull();

    await publish(page, threadId, {
      html: "<!doctype html><html><head><style>body{min-height:100vh;padding:12px}</style></head><body><p>Viewport-sized content</p></body></html>",
      title: "Viewport-height feedback",
    });
    const fitted = pageCard(page, "Viewport-height feedback", 1);
    await fitted.scrollIntoViewIfNeeded();
    const document = pageDocument(fitted);
    await expect(document.getByText("Viewport-sized content")).toBeVisible();
    const heights = await document.locator("body").evaluate(async () => {
      const values: number[] = [];
      for (let frame = 0; frame < 20; frame++) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        values.push(innerHeight);
      }
      return values;
    });
    expect(Math.max(...heights)).toBeLessThan(1000);
    expect(new Set(heights.slice(-8)).size).toBe(1);
    await capture(page, testInfo, "generative-ui-auto-height-bounded.png");
    await document.locator("body").evaluate((body) => {
      body.style.minHeight = "0";
      body.style.padding = "0";
      body.style.margin = "0";
      body.innerHTML = '<div style="height:32px">Changed content</div>';
    });
    await expect
      .poll(
        async () =>
          (await fitted.locator(".page-frame-document").boundingBox())!.height,
      )
      .toBe(32);

    const positioned = await publish(page, threadId, {
      title: "Visible positioned content",
      html: '<!doctype html><html><head><style>body{margin:0}.clip{height:100px;overflow:hidden}.fixed{position:fixed;top:50px;height:100px;width:100px;background:#bde}</style></head><body><div class="clip"><div class="fixed">Visible outside ancestor</div></div></body></html>',
    });
    const positionedCard = pageCard(page, positioned.title, 1);
    await positionedCard.scrollIntoViewIfNeeded();
    await expect.poll(async () =>
      (await positionedCard.locator(".page-frame-document").boundingBox())?.height,
    ).toBe(150);
    expect(await pageDocument(positionedCard).locator("body").evaluate(() =>
      window.document.elementFromPoint(50, 120)?.className,
    )).toBe("fixed");
    await capture(page, testInfo, "generative-ui-positioned-content.png");
  } finally {
    releaseResponse();
    await page.unrouteAll({ behavior: "wait" });
    await page.request.post("/__e2e/pi/turn-response/release");
  }
});

test.describe("mobile inline preview interaction", () => {
  test.use({
    viewport: { width: 1280, height: 900 },
    isMobile: true,
    hasTouch: true,
  });

  test("HTML hands swipes to chat until interaction is enabled and diagrams pinch inline", async ({
    page,
  }, testInfo) => {
    const workspace = path.join(
      loadE2ERunContext().workspacesDirectory,
      "mobile-preview-input",
    );
    await mkdir(workspace, { recursive: true });
    await openWorkspaceDirectory(page, workspace);
    const threadPath = await createDraftThread(page, "Mobile preview input");
    const threadId = threadPath.split("/").at(-1)!;
    await page.setViewportSize({ width: 390, height: 844 });
    await fillAndPersistDraft(page, "Stream a Mermaid diagram progressively");
    expect((await page.request.post("/__e2e/pi/mermaid/arm")).status()).toBe(
      204,
    );
    try {
      await sendCurrentDraft(page);
      await expect(
        page.locator('[data-item-kind="assistant_message"][data-item-status="streaming"]'),
      ).toBeVisible({ timeout: 12_000 });
      await expect(
        page.getByText("Waiting for diagram…", { exact: true }),
      ).toBeVisible();
      expect(
        (await page.request.post("/__e2e/pi/mermaid/release/closed")).status(),
      ).toBe(204);
      const diagram = page.locator(".mermaid-diagram .zoomable-preview-shell");
      await expect(diagram).toBeVisible();
      const touch = await page.context().newCDPSession(page);
      await diagram.scrollIntoViewIfNeeded();
      const viewport = diagram.locator(".zoomable-preview-viewport");
      const box = (await viewport.boundingBox())!;
      const y = box.y + box.height / 2;
      const center = box.x + box.width / 2;
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [
          { id: 1, x: center - 28, y },
          { id: 2, x: center + 28, y },
        ],
      });
      for (let step = 1; step <= 6; step++) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            { id: 1, x: center - 28 - step * 8, y },
            { id: 2, x: center + 28 + step * 8, y },
          ],
        });
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => resolve()),
            ),
        );
      }
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await expect(viewport).toHaveAttribute("data-gesture-zoom", "true");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      // Cross natural size: Mermaid's generated inline max-width must not cap
      // the painted SVG while the containing zoom canvas keeps growing.
      await viewport.focus();
      for (let step = 0; step < 4; step++) await viewport.press("+");
      await expect.poll(() => diagram.locator("svg").evaluate((svg) => {
        const content = svg.closest<HTMLElement>(".zoomable-preview-content")!;
        const width = svg.getBoundingClientRect().width;
        return width > (svg as SVGSVGElement).viewBox.baseVal.width &&
          Math.abs(width - content.getBoundingClientRect().width) < 1;
      })).toBe(true);
      await capture(page, testInfo, "generative-ui-inline-diagram-zoom.png");

      const saved = await publish(page, threadId, {
        title: "Mobile touch preview with a longer heading",
        viewport: { width: 360, height: 1100 },
        html: '<!doctype html><html><body style="margin:0;padding:24px;background:#eceef8;min-height:1100px;font:16px system-ui"><h1>Touch preview</h1><button id="tap" style="padding:18px">Taps: 0</button><p>Swipe this preview to scroll the conversation.</p><script>let taps=0;document.querySelector("#tap").onclick=()=>document.querySelector("#tap").textContent="Taps: "+(++taps)</script></body></html>',
      });
      const card = pageCard(page, saved.title, 1);
      await card.scrollIntoViewIfNeeded();
      const frame = card.locator("iframe");
      await expect(frame).toBeVisible();
      await expect(frame).toHaveAttribute("inert", "");
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
      });
      await capture(page, testInfo, "generative-ui-mobile-passive.png");
      const messages = page.getByRole("region", { name: "Messages" });
      await messages.evaluate((element) => {
        element.scrollTop = Math.max(0, element.scrollTop - 100);
      });
      const before = await messages.evaluate((element) => element.scrollTop);
      const area = (await messages.boundingBox())!;
      const frameBox = (await frame.boundingBox())!;
      const x = frameBox.x + frameBox.width / 2;
      const start = Math.max(area.y + 130, frameBox.y + 110);
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y: start }],
      });
      for (let step = 1; step <= 6; step++) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: start - 12 * step }],
        });
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => resolve()),
            ),
        );
      }
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await expect
        .poll(() => messages.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(before + 20);
      await card.scrollIntoViewIfNeeded();
      await card
        .getByRole("button", { name: "Interact with preview", exact: true })
        .tap();
      await expect(frame).not.toHaveAttribute("inert", "");
      await pageDocument(card).getByRole("button", { name: "Taps: 0" }).tap();
      await expect(
        pageDocument(card).getByRole("button", { name: "Taps: 1" }),
      ).toBeVisible();
      await capture(page, testInfo, "generative-ui-mobile-interacting.png");
      await card
        .getByRole("button", { name: "Done interacting with preview" })
        .tap();
      await expect(frame).toHaveAttribute("inert", "");
      await card.locator(".page-frame-viewport").tap({ position: { x: 20, y: 20 } });
      await expect(frame).not.toHaveAttribute("inert", "");
      await expect(pageDocument(card).getByRole("button", { name: "Taps: 1" })).toBeVisible();
      await card.getByRole("button", { name: "Done interacting with preview" }).tap();
      const mobileViewer = await openPage(page, card);
      const headerBox = (await mobileViewer.locator(".page-document-header").boundingBox())!;
      const actionsBox = (await mobileViewer.getByRole("toolbar", { name: "Page actions" }).boundingBox())!;
      expect(actionsBox.x).toBeGreaterThan(headerBox.x + headerBox.width / 2);
      await capture(page, testInfo, "generative-ui-mobile-details.png");
    } finally {
      await page.request.post("/__e2e/pi/mermaid/release/closed");
      await page.request.post("/__e2e/pi/mermaid/release/settled");
    }
  });
});
