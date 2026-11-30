import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { FrameLocator, Locator, Page, TestInfo } from "@playwright/test";
import {
  pagePublicationResultSchema,
  type PublishPageRequest,
} from "../../src/shared/protocol/pages.js";
import { expect, type BrowserDiagnostics } from "./fixtures.js";
import { stagePanel } from "./workspace-panel-helpers.js";

export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export function mockup(version: string): string {
  const charset = version === "one" ? "" : `<meta charset="${version === "two" ? "windows-1252" : "utf-8"}">`;
  return `<!doctype html><html><head>${charset}<style>
    *{box-sizing:border-box}body{margin:0;padding:24px;font:16px system-ui;background:#f2f5ff;color:#152447;min-height:100vh}
    main{max-width:620px;margin:auto;background:white;padding:20px;border-radius:16px;box-shadow:0 3px 15px #15244722}
    h1{font-size:26px;margin:0 0 16px}img{width:44px;height:44px;image-rendering:pixelated}button{font:inherit;padding:12px;background:#254fbd;color:white;border:0;border-radius:8px}
    #layout{padding:16px 0}.wide{display:none}@media(min-width:600px){.wide{display:block}.narrow{display:none}}
    </style></head><body><main><img src="images/logo.png" alt="Saved local logo"><h1>Inbox ${version}</h1>
    <p id="unicode">Résumé – 東京 🦊</p><label>Draft note<input id="draft-note" value="Saved résumé"></label>
    <div class="narrow">Mobile layout</div><div class="wide">Desktop layout</div><p id="layout"></p>
    <button id="counter">Clicks: 0</button><p id="privacy"></p></main><script>
    const layout=()=>document.querySelector('#layout').textContent='Viewport '+innerWidth+' × '+innerHeight;
    layout();addEventListener('resize',layout);let count=0;document.querySelector('#counter').onclick=()=>document.querySelector('#counter').textContent='Clicks: '+(++count);
    let parentBlocked=false,storageBlocked=false;try{void parent.document.body}catch{parentBlocked=true}try{localStorage.setItem('preview','unsafe')}catch{storageBlocked=true}
    document.querySelector('#privacy').textContent=parentBlocked&&storageBlocked?'Isolated from host':'Isolation failed';
    </script></body></html>`;
}

export async function publish(
  page: Page,
  threadId: string,
  input: PublishPageRequest,
) {
  const response = await page.request.post(`/__e2e/threads/${threadId}/pages`, {
    data: input,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return pagePublicationResultSchema.parse(await response.json()).page;
}

export function pageCard(page: Page, title: string, revision: number): Locator {
  return page
    .locator('[data-item-kind="page"]')
    .filter({ has: page.getByRole("group", { name: title, exact: true }) })
    .filter({
      has: page.locator(`.page-preview[data-page-revision="${revision}"]`),
    });
}

export function pageDocument(container: Locator): FrameLocator {
  return container
    .frameLocator(".page-frame-document")
    .frameLocator("iframe[data-page-document]");
}

export async function openPage(page: Page, card: Locator): Promise<Locator> {
  await card.getByRole("button", { name: /^Open in Pages/ }).click();
  const panel = stagePanel(page, "Pages");
  await expect(panel).toBeVisible();
  return panel;
}

export async function downloadSavedHtml(
  page: Page,
  viewer: Locator,
  browserDiagnostics: BrowserDiagnostics,
  testInfo: TestInfo,
  revision: number,
  fileName: string,
) {
  const currentUrl = page.url();
  // Chromium reports its deliberate attachment navigation as ERR_ABORTED,
  // matching the saved workspace-file download coverage.
  browserDiagnostics.allowNetworkFailures = true;
  try {
    const downloaded = page.waitForEvent("download");
    await viewer.getByRole("button", { name: "Download HTML", exact: true }).click();
    const download = await downloaded;
    expect(await download.failure()).toBeNull();
    expect(download.suggestedFilename()).toBe(`Inbox mockup-r${revision}.html`);
    const filePath = testInfo.outputPath(fileName);
    await download.saveAs(filePath);
    expect(page.url()).toBe(currentUrl);
    await expect(viewer).toBeVisible();
    const bytes = await readFile(filePath);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const html = bytes.subarray(3).toString("utf8");
    expect(html).toContain(`data:image/png;base64,${PNG}`);
    expect(html).toContain("Résumé – 東京 🦊");
    expect(html).toContain('value="Saved résumé"');
    expect(html).not.toContain("Unsaved live note");
    expect(html).not.toContain("sedes-page-document");
    expect(html).not.toContain("sedes:page-");
    expect(html).not.toContain("__sedes");
    return { filePath, html };
  } finally {
    browserDiagnostics.allowNetworkFailures = false;
  }
}

export async function expectStandaloneHtml(page: Page, filePath: string, heading: string) {
  const standalone = await page.context().newPage();
  const errors: string[] = [];
  standalone.on("pageerror", error => errors.push(error.message));
  try {
    await standalone.goto(pathToFileURL(filePath).toString());
    await expect(standalone.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await expect(standalone.locator("#unicode")).toHaveText("Résumé – 東京 🦊");
    await expect(standalone.getByLabel("Draft note")).toHaveValue("Saved résumé");
    await expect(standalone.getByRole("button", { name: "Clicks: 0", exact: true })).toBeVisible();
    expect(await standalone.evaluate(() => "sedes" in window)).toBe(false);
    const image = standalone.getByRole("img", { name: "Saved local logo" });
    await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/u);
    expect(await image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await standalone.close();
  }
}
