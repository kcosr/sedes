import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "@playwright/test";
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

  test("inline diagrams and HTML pinch, enlarged pages pan and fitted pages scroll Chat", async ({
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
      const gesture = async (points: (progress: number) => { id: number; x: number; y: number }[]) => {
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(0) });
        for (let step = 1; step <= 6; step++) {
          await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(step / 6) });
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
        }
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };
      const pinch = async (region: Locator, from: number, to: number) => {
        const box = (await region.boundingBox())!;
        const y = box.y + box.height / 2;
        const center = box.x + box.width / 2;
        await gesture(progress => {
          const spread = from + (to - from) * progress;
          return [{ id: 1, x: center - spread, y }, { id: 2, x: center + spread, y }];
        });
      };
      await diagram.scrollIntoViewIfNeeded();
      const viewport = diagram.locator(".zoomable-preview-viewport");
      await pinch(viewport, 28, 76);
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

      const messages = page.getByRole("region", { name: "Messages" });
      const short = await publish(page, threadId, {
        title: "Inline counter",
        html: '<!doctype html><style>body{margin:0;height:160px;display:grid;place-items:center;background:#eceef8}button{width:140px;height:62px}</style><button>Count 0</button><script>let count=0;document.querySelector("button").onclick=e=>e.target.textContent="Count "+(++count)</script>',
      });
      const counter = pageCard(page, short.title, 1);
      const view = counter.locator(".page-frame-viewport");
      const counterFrame = counter.locator("iframe");
      const count = pageDocument(counter).getByRole("button");
      await counter.scrollIntoViewIfNeeded();
      await expect(count).toHaveText("Count 0");
      await expect.poll(async () => (await view.boundingBox())?.height).toBe(160);
      const jump = page.getByRole("button", { name: "Jump to latest" });
      await messages.press("End");
      await expect(jump).toBeHidden();
      const fitted = (await view.boundingBox())!;
      const hand = counter.getByRole("button", { name: "Interact with preview", exact: true });
      const handBox = await hand.boundingBox();
      const centerX = fitted.x + fitted.width / 2;
      const centerY = fitted.y + fitted.height / 2;
      const offsets = () => view.evaluate(el => ({ x: el.scrollLeft, y: el.scrollTop }));
      const paintedWidth = async () => (await counterFrame.boundingBox())!.width;
      await pinch(view, 28, 56);
      await expect.poll(paintedWidth).toBeGreaterThan(fitted.width * 1.8);
      await expect(jump).toBeVisible();
      const zoomed = await offsets();
      await gesture(t => [{ id: 1, x: centerX - 36 * t, y: centerY - 24 * t }]);
      const panned = await offsets();
      expect(panned.x).toBeGreaterThan(zoomed.x + 20);
      expect(panned.y).toBeGreaterThan(zoomed.y + 10);
      expect(await hand.boundingBox()).toEqual(handBox);
      expect(await view.boundingBox()).toEqual(fitted);
      await expect(counterFrame).toHaveAttribute("inert", "");
      await capture(page, testInfo, "generative-ui-mobile-inline-zoom.png");

      // The pinch paused Chat follow. New output must leave the counter under the finger.
      const saved = await publish(page, threadId, {
        title: "Mobile touch preview with a longer heading",
        viewport: { width: 360, height: 1100 },
        html: '<!doctype html><html><body style="margin:0;padding:24px;background:#eceef8;min-height:1100px;font:16px system-ui"><h1>Touch preview</h1><button id="tap" style="padding:18px">Taps: 0</button><p>Swipe this preview to scroll the conversation.</p><input style="display:block;margin-top:720px" aria-label="Notes"><script>let taps=0;document.querySelector("#tap").onclick=()=>document.querySelector("#tap").textContent="Taps: "+(++taps)</script></body></html>',
      });
      const card = pageCard(page, saved.title, 1);
      await expect(card).toBeAttached();
      await expect(jump).toBeVisible();
      expect(await view.boundingBox()).toEqual(fitted);
      await page.touchscreen.tap(centerX, centerY);
      await expect(counterFrame).not.toHaveAttribute("inert", "");
      await expect(count).toHaveText("Count 0");
      expect(await offsets()).toEqual(panned);
      await page.touchscreen.tap(centerX, centerY);
      await expect(count).toHaveText("Count 1");
      await counter.getByRole("button", { name: "Done interacting with preview" }).tap();
      expect(await offsets()).toEqual(panned);
      await pinch(view, 76, 20);
      await expect.poll(paintedWidth).toBeCloseTo(fitted.width, 0);
      expect(await offsets()).toEqual({ x: 0, y: 0 });
      await expect(count).toHaveText("Count 1");
      await jump.tap();
      await expect(jump).toBeHidden();
      await card.scrollIntoViewIfNeeded();
      const frame = card.locator("iframe");
      await expect(frame).toBeVisible();
      await expect(frame).toHaveAttribute("inert", "");
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
      });
      // The preceding card's sticky controls must stop at its own bottom edge.
      const previous = (await view.boundingBox())!;
      const controls = (await hand.boundingBox())!;
      expect(controls.y + controls.height).toBeLessThanOrEqual(previous.y + previous.height + 1);
      await capture(page, testInfo, "generative-ui-mobile-passive.png");
      await messages.evaluate((element) => {
        element.scrollTop = Math.max(0, element.scrollTop - 100);
      });
      const before = await messages.evaluate((element) => element.scrollTop);
      const area = (await messages.boundingBox())!;
      const frameBox = (await frame.boundingBox())!;
      const x = frameBox.x + frameBox.width / 2;
      const start = Math.max(area.y + 130, frameBox.y + 110);
      await gesture(t => [{ id: 1, x, y: start - 72 * t }]);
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

      // Constrain the available height with an input near the bottom focused.
      // The browser fixture can resize the viewport but has no native keyboard.
      const notes = pageDocument(card).getByRole("textbox", { name: "Notes" });
      await notes.fill("keep this");
      await page.setViewportSize({ width: 390, height: 470 });
      const done = card.getByRole("button", { name: "Done interacting with preview" });
      await expect(done).toBeInViewport();
      await done.tap();
      await page.setViewportSize({ width: 760, height: 390 });
      await card.scrollIntoViewIfNeeded();
      await expect(notes).toHaveValue("keep this");
      await expect(card.getByRole("button", { name: "Open in Pages", exact: false })).toBeInViewport();
      await expectNoPageOverflow(page);
      await capture(page, testInfo, "generative-ui-mobile-landscape.png");
      await page.setViewportSize({ width: 390, height: 844 });
      const mobileViewer = await openPage(page, card);
      await mobileViewer.getByRole("button", { name: "Show headers", exact: true }).tap();
      await expect(mobileViewer.getByRole("toolbar", { name: "Page actions" })).toBeVisible();
      const headerBox = (await mobileViewer.locator(".page-document-header").boundingBox())!;
      const actionsBox = (await mobileViewer.getByRole("toolbar", { name: "Page actions" }).boundingBox())!;
      expect(actionsBox.x).toBeGreaterThan(headerBox.x + headerBox.width / 2);
      await expectNoPageOverflow(page);
      await capture(page, testInfo, "generative-ui-mobile-details.png");
    } finally {
      await page.request.post("/__e2e/pi/mermaid/release/closed");
      await page.request.post("/__e2e/pi/mermaid/release/settled");
    }
  });
});
