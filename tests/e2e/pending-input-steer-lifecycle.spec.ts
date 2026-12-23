import { expect, test } from "./fixtures";
import {
  capture,
  createDraftThread,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openSedesWorkspace,
  selectDeliveryMode,
  selectRadixOption,
  sendCurrentDraft,
} from "./helpers";
import {
  createCodexDraftThread,
  operationKind,
  registerPendingInputStripCleanup,
} from "./pending-input-strip-helpers";

registerPendingInputStripCleanup();
test.afterEach(async ({ request }) => {
  expect((await request.post("/__e2e/pi/turn-response/reset")).status()).toBe(204);
});

test("Pi pending-materialization Steer retains its cleared input until the exact item arrives", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  await createDraftThread(page);
  expect((await page.request.post("/__e2e/pi/turn-response/arm")).status()).toBe(204);
  await fillAndPersistDraft(
    page,
    "Keep the scripted Pi turn active for pending materialization",
  );
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

  const armed = await page.request.post("/__e2e/pi/pending-steer/arm");
  expect(armed.status()).toBe(204);
  await selectDeliveryMode(page, "Queue");
  const followUp = "Keep this Pi follow-up for the next turn.";
  await fillAndPersistDraft(page, followUp);
  await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
  const queueRow = page.getByRole("listitem").filter({ hasText: followUp });
  await expect(queueRow.getByRole("button", { name: /^Steer queued input:/ })).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await selectDeliveryMode(page, "Steer");
  const composer = page.getByRole("textbox", {
    name: "Message Scripted agent",
  });
  const prompt = "Hold this Pi steer after native enqueue acknowledgement";
  await fillAndPersistDraft(page, prompt);
  const pending = page.waitForResponse(
    (response) => operationKind(response) === "deliver" && response.ok(),
  );
  await page.getByRole("button", { name: "Send as Steer", exact: true }).click();
  const pendingResponse = await pending;
  const result = (await pendingResponse.json()) as {
    readonly status?: unknown;
    readonly queuedInputId?: unknown;
  };
  expect(result).toMatchObject({
    status: "delivery_queued",
    queuedInputId: expect.any(String),
  });
  const requestBody = pendingResponse.request().postDataJSON() as {
    readonly mutationId?: unknown;
  };
  if (typeof requestBody.mutationId !== "string") {
    throw new Error("e2e_pi_pending_steer_operation_id_missing");
  }
  const operationId = requestBody.mutationId;

  const pendingRow = page
    .getByRole("region", { name: "Pending inputs" })
    .locator(
      `[data-pending-steer-operation-id="${operationId}"], [data-delivery-operation-id="${operationId}"]`,
    );
  await expect(composer).toHaveText("");
  await expect(pendingRow).toHaveCount(1);
  await expect(pendingRow).toContainText(prompt);
  await expect(pendingRow).toContainText("Steering");
  await expect(queueRow.getByRole("button", { name: /^Steer queued input:/ })).toBeDisabled();
  await expectNoPageOverflow(page);
  await expect(
    page
      .getByRole("region", { name: "Messages" })
      .getByText(prompt, { exact: true }),
  ).toHaveCount(0);

  const released = await page.request.post("/__e2e/pi/pending-steer/release");
  expect(released.status()).toBe(204);
  await expect(pendingRow).toHaveCount(0);
  const materialized = page
    .getByRole("region", { name: "Messages" })
    .locator(`[data-delivery-operation-id="${operationId}"]`);
  await expect(materialized).toHaveCount(1);
  await expect(materialized).toContainText(prompt);
  await expect(queueRow).toContainText(followUp);
  await expect(composer).toHaveText("");
  expect((await page.request.post("/__e2e/pi/turn-response/release")).status()).toBe(204);
});

test("Codex sends several Steers serially while earlier ones are unconfirmed and clears each on exact materialization", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  await page
    .getByTestId("desktop-sidebar")
    .getByTestId("new-thread-trigger")
    .click();
  const target = page.getByRole("combobox", {
    name: "Target",
    exact: true,
  });
  await selectRadixOption(page, target, "Codex TCP external · Codex TCP");
  await expect(page.getByRole("combobox", { name: "Agent" })).toHaveText(/Custom/);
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

  const completionArmed = await page.request.post(
    "/__e2e/codex/turn-completion/arm",
  );
  expect(completionArmed.status()).toBe(204);
  await fillAndPersistDraft(
    page,
    "Keep the Codex fixture streaming while several steers materialize",
    "Message Codex",
  );
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

  const composer = page.getByRole("textbox", { name: "Message Codex" });
  const queueToSteerText = "Convert this queued input without losing its card";
  await selectDeliveryMode(page, "Queue");
  await fillAndPersistDraft(page, queueToSteerText, "Message Codex");
  const queued = page.waitForResponse(
    (response) => operationKind(response) === "deliver" && response.ok(),
  );
  await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
  await queued;
  const strip = page.getByRole("region", { name: "Pending inputs" });
  const queuedRow = strip
    .getByRole("listitem")
    .filter({ hasText: queueToSteerText });
  await expect(queuedRow).toHaveCount(1);

  const armed = await page.request.post(
    `/__e2e/codex/steer-materialization/arm/${threadId}?count=3`,
  );
  expect(armed.ok()).toBe(true);

  const queueSteerResponse = page.waitForResponse(
    (response) =>
      operationKind(response) === "steer_queued_input" && response.ok(),
  );
  await queuedRow
    .getByRole("button", {
      name: `Steer queued input: ${queueToSteerText}`,
    })
    .click();
  const queueSteerCard = strip
    .getByRole("listitem")
    .filter({ hasText: queueToSteerText });
  await expect(queueSteerCard).toHaveCount(1);
  await expect(queueSteerCard).toContainText(/Sending steer|Steering/);
  await expect(queueSteerCard.getByRole("button")).toHaveCount(0);
  const queueSteerReceipt = await queueSteerResponse;
  const queueSteerRequest = queueSteerReceipt.request().postDataJSON() as {
    readonly mutationId?: unknown;
  };
  if (typeof queueSteerRequest.mutationId !== "string") {
    throw new Error("e2e_codex_queue_steer_operation_id_missing");
  }

  const submitSteer = async (text: string): Promise<string> => {
    await fillAndPersistDraft(page, text, "Message Codex");
    const steer = page.getByRole("button", { name: "Send as Steer", exact: true });
    await expect(steer).toBeEnabled();
    const responsePromise = page.waitForResponse(
      (response) => operationKind(response) === "deliver" && response.ok(),
    );
    await steer.click();
    const response = await responsePromise;
    expect(await response.json()).toMatchObject({
      status: "delivery_queued",
      queuedInputId: expect.any(String),
    });
    const request = response.request().postDataJSON() as {
      readonly mutationId?: unknown;
    };
    if (typeof request.mutationId !== "string") {
      throw new Error("e2e_codex_steer_operation_id_missing");
    }
    return request.mutationId;
  };

  // Codex admits a steer to the turn's pending input before recording it,
  // so the Queue-to-Steer card stays pending until its exact item appears.
  // The composer stays usable: later Steers join it while it is unconfirmed.
  const heldSteerCount = async (): Promise<unknown> =>
    (
      (await (
        await page.request.get("/__e2e/codex/steer-materialization/state")
      ).json()) as { readonly heldCount?: unknown }
    ).heldCount;
  await expect.poll(heldSteerCount).toBe(1);
  expect(
    await (
      await page.request.get("/__e2e/codex/steer-materialization/state")
    ).json(),
  ).toMatchObject({ armed: true, held: true, heldCount: 1 });
  await expect(queueSteerCard).toContainText("Steering");
  await expect(
    page.locator('[data-item-kind="user_message"]').filter({
      hasText: queueToSteerText,
    }),
  ).toHaveCount(0);
  // Direct Steers are delivered serially while earlier ones stay unconfirmed.
  await selectDeliveryMode(page, "Steer");
  const directSteers: { readonly text: string; readonly operationId: string }[] = [];
  for (const text of [
    "First direct steer stays independently visible",
    "Second direct steer follows the first",
  ]) {
    // submitSteer fills the draft and clicks Steer, which stays enabled
    // while every earlier Steer is still unconfirmed.
    const operationId = await submitSteer(text);
    directSteers.push({ text, operationId });
    const row = strip.locator(`[data-delivery-operation-id="${operationId}"]`);
    await expect(row).toContainText(/Pending steer|Steering/);
    await expect(row.getByRole("button")).toHaveCount(0);
    await expect.poll(heldSteerCount).toBe(directSteers.length + 1);
  }
  await expect(strip.getByRole("listitem")).toHaveText([
    new RegExp(`${queueToSteerText}.*Steering`),
    ...directSteers.map(({ text }) => new RegExp(`${text}.*Steering`)),
  ]);
  for (const { text } of directSteers) {
    await expect(
      page.locator('[data-item-kind="user_message"]').filter({ hasText: text }),
    ).toHaveCount(0);
  }
  await capture(page, testInfo, "pending-steer-accepted-desktop.png");

  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoPageOverflow(page);
  await expect(composer).toBeVisible();
  await expect(queueSteerCard).toBeVisible();
  await capture(page, testInfo, "pending-steer-accepted-mobile.png");
  await page.setViewportSize({ width: 1280, height: 800 });

  // Each card clears on its own exact evidence while later ones stay.
  const pendingSteers = [
    { text: queueToSteerText, operationId: queueSteerRequest.mutationId },
    ...directSteers,
  ];
  for (const [index, pending] of pendingSteers.entries()) {
    await expect.poll(heldSteerCount).toBe(pendingSteers.length - index);
    const released = await page.request.post(
      "/__e2e/codex/steer-materialization/release",
    );
    expect(released.ok()).toBe(true);
    await expect(
      strip.getByRole("listitem").filter({ hasText: pending.text }),
    ).toHaveCount(0);
    await expect(
      page.locator(
        `[data-item-kind="user_message"][data-delivery-operation-id="${pending.operationId}"]`,
      ),
    ).toHaveCount(1);
    for (const later of pendingSteers.slice(index + 1)) {
      await expect(
        strip.locator(`[data-delivery-operation-id="${later.operationId}"]`),
      ).toContainText("Steering");
    }
  }
  await expect(composer).toHaveText("");
  await expectNoPageOverflow(page);
});

test("Stop returns every Codex steer Codex never used as not sent and keeps a used one", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSedesWorkspace(page);
  const threadId = await createCodexDraftThread(page);
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  const strip = page.getByRole("region", { name: "Pending inputs" });
  const steer = async (text: string): Promise<string> => {
    await fillAndPersistDraft(page, text, "Message Codex");
    const response = page.waitForResponse(
      (candidate) => operationKind(candidate) === "deliver" && candidate.ok(),
    );
    await page.getByRole("button", { name: "Send as Steer", exact: true }).click();
    const mutationId = (
      (await response).request().postDataJSON() as { readonly mutationId?: unknown }
    ).mutationId;
    if (typeof mutationId !== "string") {
      throw new Error("e2e_codex_stop_steer_operation_id_missing");
    }
    return mutationId;
  };
  const stopTurn = async (): Promise<void> => {
    const stopped = page.waitForResponse(
      (response) => operationKind(response) === "interrupt" && response.ok(),
    );
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await stopped;
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  };

  const heldCount = async (): Promise<unknown> =>
    (
      (await (
        await page.request.get("/__e2e/codex/steer-materialization/state")
      ).json()) as { readonly heldCount?: unknown }
    ).heldCount;

  // Two steers Codex admitted but had not drained when Stop landed.
  expect(
    (await page.request.post("/__e2e/codex/turn-completion/arm")).status(),
  ).toBe(204);
  await fillAndPersistDraft(page, "Keep this Codex turn running", "Message Codex");
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await selectDeliveryMode(page, "Steer");
  expect(
    (
      await page.request.post(
        `/__e2e/codex/steer-materialization/arm/${threadId}?count=2`,
      )
    ).status(),
  ).toBe(204);
  const unused = [
    "Codex never drained this steer",
    "Codex never drained this second steer",
  ];
  const unusedRows = [];
  for (const [index, text] of unused.entries()) {
    const operationId = await steer(text);
    const row = strip.locator(`[data-delivery-operation-id="${operationId}"]`);
    await expect(row).toContainText("Steering");
    await expect.poll(heldCount).toBe(index + 1);
    unusedRows.push(row);
  }

  await stopTurn();
  await expect(page.getByTestId("queue-paused")).toContainText("Queue paused for review");
  for (const [index, text] of unused.entries()) {
    const row = unusedRows[index]!;
    await expect(row).toContainText("Not sent");
    await expect(row).not.toContainText("Steer failed");
    await expect(row).toContainText("so it was not sent");
    await expect(
      row.getByRole("button", { name: `Restore queued input to composer: ${text}` }),
    ).toBeEnabled();
    await expect(
      row.getByRole("button", { name: `Dismiss not-sent input: ${text}` }),
    ).toBeEnabled();
    await expect(
      row.getByRole("button", { name: `Delete queued input: ${text}` }),
    ).toHaveCount(0);
    await expect(
      page.locator('[data-item-kind="user_message"]').filter({ hasText: text }),
    ).toHaveCount(0);
  }
  await capture(page, testInfo, "codex-stop-unused-steer-not-sent.png");
  // Nothing is resent: a not-sent entry is never dispatched, and the thread
  // stays idle until the user decides. Each entry clears independently.
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await unusedRows[1]!
    .getByRole("button", { name: `Dismiss not-sent input: ${unused[1]}` })
    .click();
  await expect(unusedRows[1]!).toHaveCount(0);
  await expect(unusedRows[0]!).toContainText("Not sent");
  await unusedRows[0]!
    .getByRole("button", {
      name: `Restore queued input to composer: ${unused[0]}`,
    })
    .click();
  await expect(unusedRows[0]!).toHaveCount(0);
  await expect(page.getByTestId("queue-paused")).toHaveCount(0);
  await expect(composer).toHaveText(unused[0]!);
  await composer.fill("");

  // In one turn, a steer Codex drained before Stop stays with the stopped
  // turn while a later one it never drained returns as not sent.
  expect(
    (await page.request.post("/__e2e/codex/turn-completion/arm")).status(),
  ).toBe(204);
  await fillAndPersistDraft(page, "Start another Codex turn", "Message Codex");
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  const usedText = "Codex drained this steer before Stop";
  const usedOperationId = await steer(usedText);
  const usedMessage = page.locator(
    `[data-item-kind="user_message"][data-delivery-operation-id="${usedOperationId}"]`,
  );
  await expect(usedMessage).toHaveCount(1);
  await expect(
    strip.locator(`[data-delivery-operation-id="${usedOperationId}"]`),
  ).toHaveCount(0);
  expect(
    (
      await page.request.post(
        `/__e2e/codex/steer-materialization/arm/${threadId}`,
      )
    ).status(),
  ).toBe(204);
  const laterText = "Codex never drained this later steer";
  const laterRow = strip.locator(
    `[data-delivery-operation-id="${await steer(laterText)}"]`,
  );
  await expect.poll(heldCount).toBe(1);
  await stopTurn();
  await expect(usedMessage).toHaveCount(1);
  await expect(laterRow).toContainText("Not sent");
  await expect(
    strip.locator(`[data-delivery-operation-id="${usedOperationId}"]`),
  ).toHaveCount(0);
  await expect(strip.getByText("Steer failed")).toHaveCount(0);
  await laterRow
    .getByRole("button", { name: `Dismiss not-sent input: ${laterText}` })
    .click();
  await expect(strip.getByRole("listitem")).toHaveCount(0);
});
