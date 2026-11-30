import { expect, test } from "./fixtures";
import {
  capture,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openSedesWorkspace,
  selectDeliveryMode,
  sendCurrentDraft,
} from "./helpers";
import {
  createCodexDraftThread,
  holdNextDeliverAcrossNavigation,
  holdNextDeliverRejection,
  holdNextDeliverResponse,
  operationKind,
  registerPendingInputStripCleanup,
} from "./pending-input-strip-helpers";

registerPendingInputStripCleanup();

test("idle Send clears immediately and reconciles one final-looking bubble for first and bound delivery", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  await createCodexDraftThread(page);
  const composer = page.getByRole("textbox", { name: "Message Codex" });

  const exerciseSend = async (
    prompt: string,
    ordering: "materialization_first" | "response_first",
    screenshotName?: string,
  ) => {
    await fillAndPersistDraft(page, prompt, "Message Codex");
    const armed = await page.request.post(
      "/__e2e/codex/submit-materialization/arm",
    );
    expect(armed.status()).toBe(204);
    const heldResponse = await holdNextDeliverResponse(page);
    try {
      await page.getByRole("button", { name: "Send message" }).click();
      const { mutationId } = await heldResponse.entered;
      const message = page
        .getByRole("region", { name: "Messages" })
        .locator(
          `[data-message-role="user"][data-delivery-operation-id="${mutationId}"]`,
        );

      // This state is observable while the HTTP operation is still in flight:
      // the final-looking destination and visual composer clear are one client
      // transition, independent of receipt or provider materialization.
      await expect(composer).toHaveText("");
      await expect(composer).toBeFocused();
      await expect(message).toHaveCount(1);
      await expect(message).toHaveAttribute("data-client-provisional", "true");
      await expect(message).toContainText(prompt);
      await expect(message).not.toContainText(/sending|pending|unconfirmed/i);
      if (screenshotName) await capture(page, testInfo, screenshotName);

      expect(await heldResponse.upstreamCompleted).toBe(200);
      const fixtureState = await page.request.get(
        "/__e2e/codex/submit-materialization/state",
      );
      expect(await fixtureState.json()).toMatchObject({
        armed: false,
        held: true,
      });
      await expect(message).toHaveAttribute("data-client-provisional", "true");

      if (ordering === "response_first") {
        heldResponse.release();
        await expect(message).toHaveAttribute(
          "data-client-provisional",
          "true",
        );
      }
      const released = await page.request.post(
        "/__e2e/codex/submit-materialization/release",
      );
      expect(released.status()).toBe(204);
      await expect(message).not.toHaveAttribute("data-client-provisional");
      await expect(message).toHaveCount(1);
      await expect(message).toContainText(prompt);
      if (ordering === "materialization_first") {
        // The correlated SSE item wins while the delivery promise is still
        // unresolved. A late receipt must not recreate the local row.
        heldResponse.release();
        await expect(message).not.toHaveAttribute("data-client-provisional");
        await expect(message).toHaveCount(1);
      }
    } finally {
      await heldResponse.dispose();
      await page.request.post("/__e2e/codex/submit-materialization/reset");
    }
  };

  await exerciseSend(
    "Show the first Send before creation and delivery finish",
    "materialization_first",
    "optimistic-first-send-in-flight-desktop.png",
  );
  await expect(
    page.locator(
      '[data-item-kind="assistant_message"][data-item-status="completed"]',
    ),
  ).toContainText("Codex is streaming a browser-neutral normalized response.");

  await exerciseSend(
    "Show a bound idle Send before queue dispatch materializes",
    "response_first",
    "optimistic-bound-send-in-flight-desktop.png",
  );
  await expect(
    page
      .locator(
        '[data-item-kind="assistant_message"][data-item-status="completed"]',
      )
      .last(),
  ).toContainText("Codex is streaming a browser-neutral normalized response.");
});

test("clean idle rejection removes the bubble and restores the mobile composer", async ({
  page,
  browserDiagnostics,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  await createCodexDraftThread(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  const prompt = "Restore this exact mobile draft after clean rejection";
  await fillAndPersistDraft(page, prompt, "Message Codex");
  const heldRejection = await holdNextDeliverRejection(page);
  try {
    await page.getByRole("button", { name: "Send message" }).click();
    const { mutationId } = await heldRejection.entered;
    const message = page
      .getByRole("region", { name: "Messages" })
      .locator(`[data-delivery-operation-id="${mutationId}"]`);
    await expect(message).toHaveCount(1);
    await expect(message).toHaveAttribute("data-client-provisional", "true");
    await expect(composer).toHaveText("");
    await expect(composer).toBeFocused();
    await expectNoPageOverflow(page);

    browserDiagnostics.allowNetworkFailures = true;
    heldRejection.reject();
    await expect(message).toHaveCount(0);
    await expect(composer).toHaveText(prompt);
    await expect(composer).toBeFocused();
    await expect(page.getByRole("alert")).toContainText(
      "The fixture proved that delivery was not accepted.",
    );
    await expectNoPageOverflow(page);
  } finally {
    browserDiagnostics.allowNetworkFailures = false;
    await heldRejection.dispose();
  }
});

test("bound uncertain queue takeover removes its optimistic bubble without duplication", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  await createCodexDraftThread(page);
  await fillAndPersistDraft(
    page,
    "Bind this Codex thread before the uncertain bound Send",
    "Message Codex",
  );
  await sendCurrentDraft(page);
  await expect(
    page.locator(
      '[data-item-kind="assistant_message"][data-item-status="completed"]',
    ),
  ).toContainText("Codex is streaming a browser-neutral normalized response.");

  const faultArmed = await page.request.post(
    "/__e2e/codex/arm-submit-outcome-unknown",
  );
  expect(faultArmed.status()).toBe(204);
  const prompt = "Demote this bound Send to one uncertain queue row";
  await fillAndPersistDraft(page, prompt, "Message Codex");
  const responsePromise = page.waitForResponse(
    (response) => operationKind(response) === "deliver" && response.ok(),
  );
  const requestPromise = page.waitForRequest((request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/operations")) {
      return false;
    }
    const body = request.postDataJSON() as { readonly kind?: unknown };
    return body.kind === "deliver";
  });
  await page.getByRole("button", { name: "Send message" }).click();
  const [response, request] = await Promise.all([
    responsePromise,
    requestPromise,
  ]);
  expect(await response.json()).toMatchObject({ status: "delivery_queued" });
  const requestBody = request.postDataJSON() as {
    readonly mutationId?: unknown;
  };
  if (typeof requestBody.mutationId !== "string") {
    throw new Error("e2e_bound_submit_operation_id_missing");
  }
  const operationId = requestBody.mutationId;
  const transcriptMessage = page
    .getByRole("region", { name: "Messages" })
    .locator(`[data-delivery-operation-id="${operationId}"]`);
  const queueRow = page
    .getByRole("region", { name: "Pending inputs" })
    .locator(`[data-delivery-operation-id="${operationId}"]`);
  await expect(queueRow).toHaveCount(1);
  await expect(queueRow).toContainText(prompt);
  await expect(queueRow).toContainText("Delivery unconfirmed");
  await expect(transcriptMessage).toHaveCount(0);
  await expect(page.getByText(prompt, { exact: true })).toHaveCount(1);
  const paused = page.getByTestId("queue-paused");
  await expect(paused).toContainText("Queue paused: an earlier delivery needs reconciliation");
  const draft = "Preserve this unsent draft through reconciliation";
  await fillAndPersistDraft(page, draft, "Message Codex");
  const recovered = page.waitForResponse((response) => operationKind(response) === "recover_uncertain" && response.ok());
  await page.getByRole("button", { name: "Reconcile delivery" }).click();
  await recovered;
  await expect(page.getByRole("button", { name: "Reconcile delivery" })).toBeEnabled();
  await expect(paused).toContainText("cannot dispatch until this is resolved");
  await expect(page.getByRole("textbox", { name: "Message Codex" })).toHaveText(draft);
  await expect(queueRow).toContainText(prompt);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "queue-paused-mobile.png");
});

test("reconnect replacement retires a local Queue row that was never streamed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  const threadId = await createCodexDraftThread(page);
  const completionArmed = await page.request.post(
    "/__e2e/codex/turn-completion/arm",
  );
  expect(completionArmed.status()).toBe(204);
  await fillAndPersistDraft(
    page,
    "Keep this turn active while Queue disconnects",
    "Message Codex",
  );
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

  await selectDeliveryMode(page, "Queue");
  const prompt = "Materialize this Queue input entirely while disconnected";
  await fillAndPersistDraft(page, prompt, "Message Codex");
  const heldDelivery = await holdNextDeliverAcrossNavigation(page);
  try {
    await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
    const { mutationId } = await heldDelivery.entered;
    const localRow = page.locator(
      `[data-pending-queue-operation-id="${mutationId}"]`,
    );
    await expect(localRow).toHaveCount(1);

    const originalPath = new URL(page.url()).pathname;
    const otherThread = page
      .getByTestId("desktop-sidebar")
      .getByTestId("thread-row-link")
      .filter({ hasText: /Imported Codex history/ });
    await otherThread.click();
    await expect(page).not.toHaveURL(new RegExp(`${originalPath}$`));

    // Only now may the request reach the server. The original thread stream
    // is closed, so neither its durable queue row nor its later removal can be
    // observed by the retained client store.
    heldDelivery.dispatch();
    expect(await heldDelivery.upstreamCompleted).toBe(200);
    heldDelivery.release();
    const completionReleased = await page.request.post(
      "/__e2e/codex/turn-completion/release",
    );
    expect(completionReleased.status()).toBe(204);
    await expect
      .poll(async () => {
        const snapshot = await page.request.get(
          `/api/threads/${threadId}?activityDetail=full`,
        );
        return JSON.stringify(await snapshot.json());
      })
      .toContain(prompt);

    // A snapshot supersedes the unseen queue incrementals in replay storage.
    // Reconnect therefore receives only the authoritative replacement that
    // already contains the correlated user message.
    const replacement = await page.request.post(
      `/__e2e/threads/${threadId}/publish-authoritative-replacement`,
    );
    expect(await replacement.json()).toEqual({ published: true });
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`${originalPath}$`));
    const message = page
      .getByRole("region", { name: "Messages" })
      .locator(`[data-delivery-operation-id="${mutationId}"]`);
    await expect(message).toHaveCount(1);
    await expect(message).not.toHaveAttribute("data-client-provisional");
    await expect(message).toContainText(prompt);
    await expect(localRow).toHaveCount(0);

    await expect(message).toHaveCount(1);
    await expect(
      page
        .getByRole("region", { name: "Messages" })
        .getByText(prompt, { exact: true }),
    ).toHaveCount(1);
  } finally {
    await heldDelivery.dispose();
  }
});
