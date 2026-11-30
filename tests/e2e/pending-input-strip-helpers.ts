import type { Page, Response } from "@playwright/test";
import { expect, test } from "./fixtures";
import { overlaySettled, selectCustomNewThreadTarget } from "./helpers";

export type HeldDeliverResponse = {
  readonly entered: Promise<{ readonly mutationId: string }>;
  readonly upstreamCompleted: Promise<number>;
  release(): void;
  dispose(): Promise<void>;
};

export type HeldDeliverAcrossNavigation = HeldDeliverResponse & {
  dispatch(): void;
};

const heldControlDisposers = new WeakMap<Page, Set<() => Promise<void>>>();

function registerHeldControl(
  page: Page,
  cleanup: () => Promise<void>,
): () => Promise<void> {
  const disposers = heldControlDisposers.get(page) ?? new Set();
  heldControlDisposers.set(page, disposers);
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    disposers.delete(dispose);
    await cleanup();
  };
  disposers.add(dispose);
  return dispose;
}

export async function holdNextDeliverRequest(page: Page): Promise<{
  readonly entered: Promise<{ readonly mutationId: string }>;
  release(): void;
  dispose(): Promise<void>;
}> {
  let resolveEntered!: (value: { readonly mutationId: string }) => void;
  const entered = new Promise<{ readonly mutationId: string }>((resolve) => {
    resolveEntered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let handled = false;
  const pattern = "**/api/threads/*/operations";
  const handler: Parameters<Page["route"]>[1] = async (route) => {
    const body = route.request().postDataJSON() as
      { readonly kind?: unknown; readonly mutationId?: unknown } | undefined;
    if (handled || body?.kind !== "deliver") {
      await route.continue();
      return;
    }
    if (typeof body.mutationId !== "string") {
      await route.abort("failed");
      return;
    }
    handled = true;
    resolveEntered({ mutationId: body.mutationId });
    await gate;
    await route.continue();
  };
  await page.route(pattern, handler);
  const dispose = registerHeldControl(page, async () => {
    release();
    await page.unroute(pattern, handler);
  });
  return {
    entered,
    release,
    dispose,
  };
}

export async function holdNextDeliverRejection(page: Page): Promise<{
  readonly entered: Promise<{ readonly mutationId: string }>;
  reject(): void;
  dispose(): Promise<void>;
}> {
  let resolveEntered!: (value: { readonly mutationId: string }) => void;
  const entered = new Promise<{ readonly mutationId: string }>((resolve) => {
    resolveEntered = resolve;
  });
  let reject!: () => void;
  const gate = new Promise<void>((resolve) => {
    reject = resolve;
  });
  let handled = false;
  const pattern = "**/api/threads/*/operations";
  const handler: Parameters<Page["route"]>[1] = async (route) => {
    const body = route.request().postDataJSON() as
      { readonly kind?: unknown; readonly mutationId?: unknown } | undefined;
    if (handled || body?.kind !== "deliver") {
      await route.continue();
      return;
    }
    if (typeof body.mutationId !== "string") {
      await route.abort("failed");
      return;
    }
    handled = true;
    resolveEntered({ mutationId: body.mutationId });
    await gate;
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "backend_rejected",
          message: "The fixture proved that delivery was not accepted.",
          retryable: false,
        },
      }),
    });
  };
  await page.route(pattern, handler);
  const dispose = registerHeldControl(page, async () => {
    reject();
    await page.unroute(pattern, handler);
  });
  return { entered, reject, dispose };
}

export async function holdNextDeliverResponse(
  page: Page,
  outcome: "release" | "drop" = "release",
): Promise<HeldDeliverResponse> {
  let resolveEntered!: (value: { readonly mutationId: string }) => void;
  const entered = new Promise<{ readonly mutationId: string }>((resolve) => {
    resolveEntered = resolve;
  });
  let resolveUpstream!: (status: number) => void;
  const upstreamCompleted = new Promise<number>((resolve) => {
    resolveUpstream = resolve;
  });
  let release!: () => void;
  const releaseGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let handled = false;
  const pattern = "**/api/threads/*/operations";
  const handler: Parameters<Page["route"]>[1] = async (route) => {
    const body = route.request().postDataJSON() as
      { readonly kind?: unknown; readonly mutationId?: unknown } | undefined;
    if (handled || body?.kind !== "deliver") {
      await route.continue();
      return;
    }
    if (typeof body.mutationId !== "string") {
      await route.abort("failed");
      return;
    }
    handled = true;
    resolveEntered({ mutationId: body.mutationId });
    const upstream = await route.fetch();
    resolveUpstream(upstream.status());
    if (outcome === "drop") {
      await route.abort("failed");
      return;
    }
    await releaseGate;
    await route.fulfill({ response: upstream });
  };
  await page.route(pattern, handler);
  const dispose = registerHeldControl(page, async () => {
    release();
    await page.unroute(pattern, handler);
  });
  return {
    entered,
    upstreamCompleted,
    release,
    dispose,
  };
}

export async function holdNextDeliverAcrossNavigation(
  page: Page,
): Promise<HeldDeliverAcrossNavigation> {
  let resolveEntered!: (value: { readonly mutationId: string }) => void;
  const entered = new Promise<{ readonly mutationId: string }>((resolve) => {
    resolveEntered = resolve;
  });
  let dispatch!: () => void;
  const dispatchGate = new Promise<void>((resolve) => {
    dispatch = resolve;
  });
  let resolveUpstream!: (status: number) => void;
  const upstreamCompleted = new Promise<number>((resolve) => {
    resolveUpstream = resolve;
  });
  let release!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let handled = false;
  const pattern = "**/api/threads/*/operations";
  const handler: Parameters<Page["route"]>[1] = async (route) => {
    const body = route.request().postDataJSON() as
      { readonly kind?: unknown; readonly mutationId?: unknown } | undefined;
    if (handled || body?.kind !== "deliver") {
      await route.continue();
      return;
    }
    if (typeof body.mutationId !== "string") {
      await route.abort("failed");
      return;
    }
    handled = true;
    resolveEntered({ mutationId: body.mutationId });
    await dispatchGate;
    const upstream = await route.fetch();
    resolveUpstream(upstream.status());
    await responseGate;
    try {
      await route.fulfill({ response: upstream });
    } catch (error) {
      // A client-side navigation may cancel and therefore handle the original
      // request while the fixture-owned upstream request continues. That is
      // the intentional disconnect boundary for this helper.
      if (
        !(error instanceof Error) ||
        !error.message.includes("already handled")
      ) {
        throw error;
      }
    }
  };
  await page.route(pattern, handler);
  const dispose = registerHeldControl(page, async () => {
    dispatch();
    release();
    await page.unroute(pattern, handler);
  });
  return {
    entered,
    upstreamCompleted,
    dispatch,
    release,
    dispose,
  };
}

export async function createCodexDraftThread(page: Page): Promise<string> {
  await page
    .getByTestId("desktop-sidebar")
    .getByTestId("new-thread-trigger")
    .click();
  await selectCustomNewThreadTarget(page, "Codex TCP external · Codex TCP");
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/threads") &&
      response.status() === 201,
  );
  await page.getByRole("button", { name: "Create thread" }).click();
  await created;
  await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
  const threadId = new URL(page.url()).pathname.split("/").at(-1);
  if (!threadId) throw new Error("e2e_codex_thread_id_missing");
  return threadId;
}

export function operationKind(response: Response): string | undefined {
  if (
    response.request().method() !== "POST" ||
    !response.url().includes("/api/threads/") ||
    !response.url().endsWith("/operations")
  ) {
    return undefined;
  }
  const body = response.request().postDataJSON() as
    { readonly kind?: unknown } | undefined;
  return typeof body?.kind === "string" ? body.kind : undefined;
}

export async function queueComposerInput(
  page: Page,
  text: string,
): Promise<void> {
  const composer = page.getByRole("textbox", {
    name: "Message Scripted agent",
  });
  await composer.fill(text);
  const accepted = page.waitForResponse(
    (response) => operationKind(response) === "deliver" && response.ok(),
  );
  await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
  await accepted;
  await expect(composer).toHaveText("");
  // Enqueue advances the thread revision. Wait for the authoritative queue
  // projection before composing the next mutation so this journey exercises
  // repeated valid queueing, not a deliberate stale-revision conflict.
  await expect(
    page
      .getByRole("region", { name: "Pending inputs" })
      .getByText(text, { exact: true }),
  ).toBeVisible();
}

export async function uploadStructuredQueueAttachments(
  page: Page,
): Promise<void> {
  const composer = page.getByTestId("composer");
  const fileInput = composer.locator('input[type="file"]');
  const attachmentList = composer.getByLabel("Attachments");
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAIAAAC2bqvFAAAACXBIWXMAAAABAAAAAQBPJcTWAAABGElEQVR4nO2ZMQ7CMAxFbakS3WDsysYx4WZcg42REbYymbRG0FCbGhB1G+XJQiJKYv/8JkBAUCCpEYkI5f5KM2gD1P54T2SpJ1Ao7VLK3qT/gxCN6awCxqyeMWr4wIFpYhIw/vIzFhOGBXhVzwxqSP0R8l1+5r0JSTswheVnggmgFJO0A7NAFTCd54dpd7JQUroOzIUswJsswJsswJsswJsswBtVgP1mZhzEb3KQggONrkoOOmB4rZdwgmdsKXob4gordQqowk+p1wFxlJdowK43xQLOTT/ci+Pn74B3Ab+SBXhTNNfxvB9iHodWCbDuHGHf/D/Am1HpXwMc2xDnb4/ycEisCDayACVvXITTZ0K+Xu8wvgnGdDe223I93IVcvAAAAABJRU5ErkJggg==",
    "base64",
  );
  const uploaded = ["restore-preview.png", "restore-notes.txt"].map(
    (fileName) =>
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          response.request().method() === "PUT" &&
          url.pathname.includes("/composer-attachments/") &&
          url.searchParams.get("fileName") === fileName &&
          response.ok()
        );
      }),
  );
  const linked = page.waitForResponse((response) => {
    if (
      response.request().method() !== "PUT" ||
      !response.url().endsWith("/draft") ||
      !response.ok()
    ) {
      return false;
    }
    const body = response.request().postDataJSON() as
      { readonly attachmentIds?: unknown[] } | undefined;
    return body?.attachmentIds?.length === 2;
  });

  await fileInput.setInputFiles([
    {
      name: "restore-preview.png",
      mimeType: "image/png",
      buffer: tinyPng,
    },
    {
      name: "restore-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("durable queued attachment"),
    },
  ]);
  await Promise.all([...uploaded, linked]);
  await expect(attachmentList.locator("[data-upload-id]")).toHaveCount(0);
  await expect(
    attachmentList.getByText("restore-preview.png", { exact: true }),
  ).toBeVisible();
  await expect(
    attachmentList.getByText("restore-notes.txt", { exact: true }),
  ).toBeVisible();
}

export function registerPendingInputStripCleanup(): void {
  test.afterEach(async ({ page, request }) => {
    const disposers = [...(heldControlDisposers.get(page) ?? [])];
    for (const dispose of disposers.reverse()) {
      try {
        await dispose();
      } catch {
        // The page may already be closing after an assertion failure. Server
        // fixture resets below are the authoritative cross-test cleanup.
      }
    }
    heldControlDisposers.delete(page);
    const reset = await request.post("/__e2e/codex/steer-materialization/reset");
    expect(reset.ok()).toBe(true);
    const submitReset = await request.post(
      "/__e2e/codex/submit-materialization/reset",
    );
    expect(submitReset.ok()).toBe(true);
    const completionReset = await request.post(
      "/__e2e/codex/turn-completion/reset",
    );
    expect(completionReset.ok()).toBe(true);
    const submitFaultReset = await request.post(
      "/__e2e/codex/reset-submit-outcome-unknown",
    );
    expect(submitFaultReset.ok()).toBe(true);
    const piPendingSteerReset = await request.post(
      "/__e2e/pi/pending-steer/reset",
    );
    expect(piPendingSteerReset.ok()).toBe(true);
  });
}

/** The delivery menu stays directly above the button, even when the composer stack changes. */
export async function expectDeliveryMenuAboveTrigger(page: Page): Promise<void> {
  const menu = page.getByRole("menu", { name: /^(Steer|Queue) delivery mode$/u });
  await overlaySettled(menu);
  const gap = () => menu.evaluate(element => {
    const menuBounds = element.getBoundingClientRect();
    const trigger = document.querySelector('.composer-delivery-mode')!.getBoundingClientRect();
    return trigger.top - menuBounds.bottom;
  });
  await expect.poll(gap).toBeLessThanOrEqual(8);
  expect(await gap()).toBeGreaterThanOrEqual(0);
}
