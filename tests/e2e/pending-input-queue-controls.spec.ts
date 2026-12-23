import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  capture,
  createDraftThread,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openComposerOptions,
  openSedesWorkspace,
  selectDeliveryMode,
  sendCurrentDraft,
} from "./helpers";
import {
  createCodexDraftThread,
  expectDeliveryMenuAboveTrigger,
  holdNextDeliverRequest,
  holdNextDeliverResponse,
  operationKind,
  queueComposerInput,
  registerPendingInputStripCleanup,
  uploadStructuredQueueAttachments,
} from "./pending-input-strip-helpers";

registerPendingInputStripCleanup();

test("Queue clears before its request and ambiguous Steer remains until exact materialization", async ({
  page,
  browserDiagnostics,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  await createCodexDraftThread(page);
  await openComposerOptions(page);
  const delivery = page.getByRole("button", { name: /^(Steer|Queue) delivery mode$/u });
  await expect(delivery).toHaveText("Steer");
  const completionArmed = await page.request.post(
    "/__e2e/codex/turn-completion/arm",
  );
  expect(completionArmed.status()).toBe(204);
  await fillAndPersistDraft(
    page,
    "Keep the Codex turn active for immediate Queue and Steer",
    "Message Codex",
  );
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(delivery).toHaveText("Steer");

  // A tall draft must not lift the delivery menu away from its button.
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  const menuDraft = "Keep the menu close to its button.\nThe draft may be several lines tall.\nIt can overlap this text while choosing a mode.";
  await fillAndPersistDraft(page, menuDraft, "Message Codex");
  await delivery.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expectDeliveryMenuAboveTrigger(page);
  await capture(page, testInfo, "delivery-menu-over-composer-desktop.png");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(delivery).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Composer options", exact: true })).toBeVisible();
  await openComposerOptions(page);
  await delivery.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expectDeliveryMenuAboveTrigger(page);
  await capture(page, testInfo, "delivery-menu-over-composer-mobile.png");
  await page.keyboard.press("Escape");
  await expect.poll(() => composer.innerText()).toBe(menuDraft);
  await page.setViewportSize({ width: 1280, height: 800 });

  await selectDeliveryMode(page, "Queue");
  await expect(delivery).toHaveText("Queue");
  const queueText = "Stage this Queue row before the request begins";
  await fillAndPersistDraft(page, queueText, "Message Codex");
  const heldQueue = await holdNextDeliverRequest(page);
  await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
  const { mutationId: queueOperationId } = await heldQueue.entered;
  const queueRow = page.locator(
    `[data-pending-queue-operation-id="${queueOperationId}"]`,
  );
  await expect(composer).toHaveText("");
  await expect(composer).toBeFocused();
  await expect(queueRow).toHaveCount(1);
  await expect(queueRow).toContainText(queueText);
  await capture(page, testInfo, "pending-queue-immediate-desktop.png");
  heldQueue.release();
  await expect(
    page
      .getByRole("region", { name: "Pending inputs" })
      .locator(`[data-delivery-operation-id="${queueOperationId}"]`),
  ).toHaveCount(1);
  await heldQueue.dispose();
  const durableQueueRow = page
    .getByRole("region", { name: "Pending inputs" })
    .locator(`[data-delivery-operation-id="${queueOperationId}"]`);
  await selectDeliveryMode(page, "Steer");
  await expect(delivery).toHaveText("Steer");
  const steerText = "Keep exactly one unconfirmed Steer after response loss";
  await fillAndPersistDraft(page, steerText, "Message Codex");
  const threadId = new URL(page.url()).pathname.split("/").at(-1);
  if (!threadId) throw new Error("e2e_codex_thread_id_missing");
  const materializationArmed = await page.request.post(
    `/__e2e/codex/steer-materialization/arm/${threadId}`,
  );
  expect(materializationArmed.status()).toBe(204);
  const droppedSteer = await holdNextDeliverResponse(page, "drop");
  let steerOperationId!: string;
  let steerRow!: Locator;
  browserDiagnostics.allowNetworkFailures = true;
  try {
    await expect(page.getByRole("button", { name: "Send as Steer", exact: true })).toBeEnabled();
    await composer.press("Enter");
    ({ mutationId: steerOperationId } = await droppedSteer.entered);
    steerRow = page
      .getByRole("region", { name: "Pending inputs" })
      .locator(
        `[data-pending-steer-operation-id="${steerOperationId}"], [data-delivery-operation-id="${steerOperationId}"]`,
      );
    await expect(composer).toHaveText("");
    await expect(steerRow).toHaveCount(1);
    await expect(steerRow).toContainText(steerText);
    expect(await droppedSteer.upstreamCompleted).toBe(200);
    // Codex admitted it; its durable card stays pending until its exact item
    // appears, whether or not this browser saw the response.
    await expect(steerRow).toContainText(/Steering|Steer unconfirmed/);
    await expect(durableQueueRow).toContainText(queueText);
    await expect(durableQueueRow.getByRole("button", { name: /^Steer queued input:/ })).toBeDisabled();
    await expect(composer).toHaveText("");
    await expect(
      page
        .getByRole("region", { name: "Pending inputs" })
        .getByText(steerText, {
          exact: true,
        }),
    ).toHaveCount(1);
    await capture(page, testInfo, "pending-steer-unconfirmed-desktop.png");
  } finally {
    browserDiagnostics.allowNetworkFailures = false;
    await droppedSteer.dispose();
  }

  const postClearDraft = "Keep this next draft while the steer is unresolved";
  await composer.fill(postClearDraft);
  const originalPath = new URL(page.url()).pathname;
  const sidebar = page.getByTestId("desktop-sidebar");
  const otherThread = sidebar
    .getByTestId("thread-row-link")
    .filter({ hasText: /Imported Codex history/ });
  await expect(otherThread).toBeVisible();
  await otherThread.click();
  await expect(page).not.toHaveURL(new RegExp(`${originalPath}$`));
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${originalPath}$`));
  await expect(composer).toHaveText(postClearDraft);
  // Codex admitted it, but it stays unconfirmed until its exact item appears.
  await expect(steerRow).toContainText(/Pending steer|Steering|Steer unconfirmed/);
  await expect(steerRow.getByRole("button")).toHaveCount(0);
  await expect(durableQueueRow).toContainText(queueText);

  // Removing a pending Steer row preserves the menu's gap from its button.
  await delivery.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expectDeliveryMenuAboveTrigger(page);
  const materializationReleased = await page.request.post(
    "/__e2e/codex/steer-materialization/release",
  );
  expect(materializationReleased.status()).toBe(204);
  await expect(steerRow).toHaveCount(0);
  await expectDeliveryMenuAboveTrigger(page);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(composer).toHaveText(postClearDraft);
  await expect(durableQueueRow.getByRole("button", { name: /^Steer queued input:/ })).toBeEnabled();
  await durableQueueRow.getByRole("button", { name: `Delete queued input: ${queueText}` }).click();
  await expect(durableQueueRow).toHaveCount(0);
  await expect(
    page.locator(
      `[data-item-kind="user_message"][data-delivery-operation-id="${steerOperationId}"]`,
    ),
  ).toHaveCount(1);
});

test("pending inputs stay ordered and support Delete, Restore, and head Steer on desktop and mobile", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  await createDraftThread(page);

  await fillAndPersistDraft(
    page,
    "Keep the scripted turn active for queue controls",
  );
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

  await selectDeliveryMode(page, "Queue");

  const queuedMessages = [
    "Queue alpha: preserve FIFO order",
    "Queue bravo: restore this complete structured input without losing any composer content",
    "Queue charlie: stays visible",
    "Queue delta: delete with one click",
    "Queue echo: exercise bounded layout",
    "Queue foxtrot: exercise bounded layout",
    "Queue golf: exercise bounded layout",
    "Queue hotel: exercise bounded layout",
    "Queue india: exercise bounded layout",
    "Queue juliet: exercise bounded layout",
  ] as const;
  for (const [index, message] of queuedMessages.entries()) {
    if (index === 1) await uploadStructuredQueueAttachments(page);
    await queueComposerInput(page, message);
  }

  const strip = page.getByRole("region", { name: "Pending inputs" });
  const rows = strip.getByRole("listitem");
  await expect(strip).toBeVisible();
  await expect(rows).toHaveCount(queuedMessages.length);
  await expect(strip.getByText("Queued", { exact: true })).toHaveCount(0);
  for (const [index, message] of queuedMessages.entries()) {
    await expect(rows.nth(index)).toContainText(message);
  }
  await expect(
    rows.nth(0).getByRole("button", {
      name: `Steer queued input: ${queuedMessages[0]}`,
    }),
  ).toBeVisible();
  await expect(
    rows.nth(1).getByRole("button", {
      name: /^Steer queued input:/,
    }),
  ).toHaveCount(0);
  for (const [index, message] of queuedMessages.entries()) {
    await expect(
      rows.nth(index).getByRole("button", {
        name: `Restore queued input to composer: ${message}`,
      }),
    ).toBeEnabled();
  }
  await expect(rows.nth(1)).toContainText("2 files");
  await expect(
    page.locator('[data-item-status="streaming"]').first(),
  ).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoPageOverflow(page);
  const initialMobileOverflow = await strip.evaluate((element) => {
    const candidates = [element, ...element.querySelectorAll<HTMLElement>("*")];
    const scrollContainer = candidates.find((candidate) => {
      const overflowY = getComputedStyle(candidate).overflowY;
      return (
        (overflowY === "auto" || overflowY === "scroll") &&
        candidate.scrollHeight > candidate.clientHeight
      );
    });
    return scrollContainer
      ? {
          bounded: true,
          clientHeight: scrollContainer.clientHeight,
          scrollHeight: scrollContainer.scrollHeight,
        }
      : { bounded: false, clientHeight: 0, scrollHeight: 0 };
  });
  expect(initialMobileOverflow.bounded).toBe(true);
  expect(initialMobileOverflow.scrollHeight).toBeGreaterThan(
    initialMobileOverflow.clientHeight,
  );
  await page.setViewportSize({ width: 1280, height: 800 });

  const steered = page.waitForResponse(
    (response) =>
      operationKind(response) === "steer_queued_input" && response.ok(),
  );
  await rows
    .nth(0)
    .getByRole("button", {
      name: `Steer queued input: ${queuedMessages[0]}`,
    })
    .click();
  await steered;
  await expect(strip.getByText(queuedMessages[0], { exact: true })).toHaveCount(
    0,
  );
  await expect(rows).toHaveCount(queuedMessages.length - 1);
  await expect(rows.nth(0)).toContainText(queuedMessages[1]);
  await expect(
    page
      .locator('[data-item-kind="user_message"]')
      .filter({ hasText: queuedMessages[0] }),
  ).toBeVisible();

  const composer = page.getByRole("textbox", {
    name: "Message Scripted agent",
  });
  const retainedDraft = "Keep this draft while queued inputs change";
  await fillAndPersistDraft(page, retainedDraft);
  for (const message of queuedMessages.slice(1)) {
    await expect(
      strip.getByRole("button", {
        name: `Restore queued input to composer: ${message}`,
      }),
    ).toBeDisabled();
  }

  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  let observedDelete!: () => void;
  const deleteObserved = new Promise<void>((resolve) => {
    observedDelete = resolve;
  });
  await page.route("**/api/threads/*/operations", async (route) => {
    const body = route.request().postDataJSON() as
      { readonly kind?: unknown } | undefined;
    if (body?.kind === "cancel_queued_input") {
      observedDelete();
      await deleteGate;
    }
    await route.continue();
  });

  const deleteTarget = rows.filter({ hasText: queuedMessages[3] });
  const deleted = page.waitForResponse(
    (response) =>
      operationKind(response) === "cancel_queued_input" && response.ok(),
  );
  await deleteTarget
    .getByRole("button", {
      name: `Delete queued input: ${queuedMessages[3]}`,
    })
    .click();
  await deleteObserved;
  await expect(deleteTarget).toBeVisible();
  await expect(composer).toHaveText(retainedDraft);
  releaseDelete();
  await deleted;
  await page.unroute("**/api/threads/*/operations");

  await expect(deleteTarget).toHaveCount(0);
  await expect(rows).toHaveCount(queuedMessages.length - 2);
  await expect(composer).toHaveText(retainedDraft);

  const draftCleared = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      response.url().endsWith("/draft") &&
      response.ok(),
  );
  await composer.fill("");
  await draftCleared;
  const restoreTarget = rows.filter({ hasText: queuedMessages[1] });
  const restored = page.waitForResponse(
    (response) =>
      operationKind(response) === "restore_queued_input" && response.ok(),
  );
  await restoreTarget
    .getByRole("button", {
      name: `Restore queued input to composer: ${queuedMessages[1]}`,
    })
    .click();
  await restored;
  await expect(restoreTarget).toHaveCount(0);
  await expect(rows).toHaveCount(queuedMessages.length - 3);
  await expect(composer).toHaveText(queuedMessages[1]);
  await expect(composer).toBeFocused();
  const restoredAttachments = page
    .getByTestId("composer")
    .getByLabel("Attachments");
  const restoredImageCard = restoredAttachments
    .locator("[data-attachment-id]")
    .filter({ hasText: "restore-preview.png" });
  await expect(restoredImageCard).toBeVisible();
  await expect(
    restoredAttachments.getByText("restore-notes.txt", { exact: true }),
  ).toBeVisible();
  await expect(restoredImageCard.locator("img")).toBeVisible();

  await expect(rows.nth(0)).toContainText(queuedMessages[2]);
  await expect(
    rows.nth(0).getByRole("button", {
      name: `Steer queued input: ${queuedMessages[2]}`,
    }),
  ).toBeVisible();
  await expect(composer).toHaveText(queuedMessages[1]);

  await capture(page, testInfo, "pending-input-strip-streaming-desktop.png");
  const deliveryButton = page.getByTestId("composer").getByRole("button", { name: "Send as Queue", exact: true });
  await expect(deliveryButton).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoPageOverflow(page);
  await expect(composer).toBeVisible();
  await expect(composer).toHaveText(queuedMessages[1]);
  await expect(deliveryButton).toBeVisible();
  await expect(page.getByTestId("composer").getByRole("combobox", { name: "Model", exact: true })).toBeHidden();
  const mobileRestore = rows.nth(0).getByRole("button", {
    name: `Restore queued input to composer: ${queuedMessages[2]}`,
  });
  const mobileForward = rows.nth(0).getByRole("button", {
    name: `Steer queued input: ${queuedMessages[2]}`,
  });
  await expect(mobileRestore).toBeDisabled();
  await expect(mobileRestore.locator("svg")).toHaveCount(1);
  await expect(mobileForward.locator("svg")).toHaveCount(1);
  await expect(mobileRestore).toHaveText("");
  await expect(mobileForward).toHaveText("");
  await capture(page, testInfo, "pending-input-strip-streaming-mobile.png");

  await page.reload();
  const reloadedComposer = page.getByRole("textbox", {
    name: "Message Scripted agent",
  });
  await expect(reloadedComposer).toHaveText(queuedMessages[1]);
  const reloadedAttachments = page
    .getByTestId("composer")
    .getByLabel("Attachments");
  const reloadedImageCard = reloadedAttachments
    .locator("[data-attachment-id]")
    .filter({ hasText: "restore-preview.png" });
  await expect(reloadedImageCard).toBeVisible();
  await expect(
    reloadedAttachments.getByText("restore-notes.txt", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      reloadedImageCard
        .locator("img")
        .evaluate((image) => (image as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);

  for (const message of [
    queuedMessages[2],
    ...queuedMessages.slice(4),
  ]) {
    const remainingRow = page
      .getByRole("region", { name: "Pending inputs" })
      .getByRole("listitem")
      .filter({ hasText: message });
    await remainingRow
      .getByRole("button", { name: `Delete queued input: ${message}` })
      .click();
    await expect(remainingRow).toHaveCount(0);
  }

  const deliveredRestoredInput = page.waitForResponse(
    (response) => operationKind(response) === "deliver" && response.ok(),
  );
  await selectDeliveryMode(page, "Steer");
  await expect(reloadedComposer).toHaveText(queuedMessages[1]);
  await page.getByRole("button", { name: "Send as Steer", exact: true }).click();
  await deliveredRestoredInput;
  await expect(reloadedComposer).toHaveText("");
  const deliveredMessage = page
    .locator('[data-item-kind="user_message"]')
    .filter({ hasText: queuedMessages[1] });
  await expect(deliveredMessage).toBeVisible();
  await expect(
    deliveredMessage.getByText("restore-preview.png", { exact: true }),
  ).toBeVisible();
  await expect(
    deliveredMessage.getByText("restore-notes.txt", { exact: true }),
  ).toBeVisible();
});
