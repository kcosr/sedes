import type { Page } from "@playwright/test";
import { normalizedThreadSnapshotSchema } from "../../src/shared/index.js";
import { test, expect } from "./fixtures";
import { operationKind, registerPendingInputStripCleanup } from "./pending-input-strip-helpers";
import {
  capture,
  fillAndPersistDraft,
  openSedesWorkspace,
  selectCustomNewThreadTarget,
  selectDeliveryMode,
  sendCurrentDraft,
} from "./helpers";

registerPendingInputStripCleanup();

async function createNamedThread(page: Page, title: string, target: string): Promise<string> {
  const previousPath = new URL(page.url()).pathname;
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
  const titleInput = page.getByRole("textbox", { name: "Thread name" });
  await expect(titleInput).toBeVisible();
  await titleInput.fill(title);
  await selectCustomNewThreadTarget(page, target);
  await page.getByRole("button", { name: "Create thread" }).click();
  await created;
  await expect(page).toHaveURL(url =>
    url.pathname !== previousPath && /^\/threads\/[0-9a-f-]+$/.test(url.pathname),
  );
  return new URL(page.url()).pathname;
}

test("agent sends and callbacks render as collapsed attributed disclosures", async ({
  page,
}, testInfo) => {
  await openSedesWorkspace(page);

  const callerPath = await createNamedThread(page, "Callback caller", "Pi SDK");
  const callerThreadId = callerPath.split("/").at(-1);
  expect(callerThreadId).toBeTruthy();
  await fillAndPersistDraft(page, "Bind and settle the callback caller.");
  await sendCurrentDraft(page);
  const completedAssistantMessages = page.locator(
    '[data-item-kind="assistant_message"][data-item-status="completed"]',
  );
  await expect(completedAssistantMessages).toHaveCount(1, {
    timeout: 20_000,
  });

  const targetPath = await createNamedThread(page, "Callback worker", "Pi SDK");
  const targetThreadId = targetPath.split("/").at(-1);
  expect(targetThreadId).toBeTruthy();

  const callbackSend = await page.request.post(
    `/__e2e/agent-completion-callbacks/send/${callerThreadId}/${targetThreadId}`,
  );
  expect(callbackSend.status()).toBe(202);
  expect(await callbackSend.json()).toMatchObject({
    status: "delivery_accepted",
    operationId: expect.any(String),
    callbackId: expect.any(String),
  });

  await page.goto(targetPath);
  const agentMessage = page.locator(
    '[data-item-kind="user_message"] [data-message-origin="agent_message"], [data-item-kind="user_message"][data-message-origin="agent_message"]',
  );
  await expect(agentMessage).toHaveCount(1, { timeout: 20_000 });
  await expect(agentMessage).not.toHaveAttribute("open", "");
  await expect(agentMessage.locator("summary")).toContainText("Agent message");
  await expect(agentMessage.locator("summary")).toContainText("Callback caller");
  await expect(agentMessage.locator("summary")).toContainText(
    "Complete the callback E2E task and report the result.",
  );
  const agentColor = await agentMessage.evaluate(element => getComputedStyle(element).borderLeftColor);
  const messageMark = page.getByRole("button", {
    name: "Jump to conversation message 1 from Agent message · Callback caller",
  });
  await messageMark.hover();
  await expect(messageMark.locator(".chat-history-tick")).toHaveCSS("color", agentColor);
  const source = page.getByRole("tooltip").locator(".chat-history-source");
  await expect(source).toHaveText("Agent message · Callback caller:");

  await page.goto(callerPath);
  const callbackMessage = page.locator(
    '[data-item-kind="user_message"] [data-message-origin="agent_result"], [data-item-kind="user_message"][data-message-origin="agent_result"]',
  );
  await expect(callbackMessage).toHaveCount(1, { timeout: 20_000 });
  await expect(callbackMessage).not.toHaveAttribute("open", "");
  await expect(callbackMessage.locator("summary")).toContainText("Agent result");
  await expect(callbackMessage.locator("summary")).toContainText(
    "Callback worker",
  );
  await expect(
    callbackMessage.locator(".agent-input-disclosure-preview"),
  ).not.toBeEmpty();
  await expect(
    callbackMessage.getByText("You", { exact: true }),
  ).toHaveCount(0);
  await expect(completedAssistantMessages).toHaveCount(2, {
    timeout: 20_000,
  });
  await callbackMessage.scrollIntoViewIfNeeded();
  await capture(page, testInfo, "agent-completion-callback-idle.png");

  const userMark = page.getByRole("button", { name: "Jump to conversation message 1", exact: true });
  const resultMark = page.getByRole("button", {
    name: "Jump to conversation message 2 from Agent result · Callback worker",
  });
  await expect(resultMark).toHaveAttribute("aria-current", "location");
  const userTick = userMark.locator(".chat-history-tick");
  await expect(userTick).toHaveCSS("width", "9px");
  await userMark.hover();
  await expect(userTick).toHaveCSS("width", "24px");
  await expect(userTick).not.toHaveCSS("color", agentColor);
  await expect(source).toHaveText("You:");

  await page.getByRole("button", { name: "Chat width", exact: true }).click();
  await page.getByRole("slider", { name: "Transcript width" }).press("End");
  await page.keyboard.press("Escape");
  await userMark.focus();
  await page.keyboard.press("Tab");
  await expect(resultMark).toBeFocused();
  await expect(resultMark.locator(".chat-history-tick")).toHaveCSS("color", agentColor);
  await expect(source).toHaveText("Agent result · Callback worker:");
  await expect(source).toBeVisible();
  const caret = await resultMark.evaluate(element => {
    const style = getComputedStyle(element, "::before");
    const tick = element.querySelector(".chat-history-tick")!.getBoundingClientRect();
    const left = element.getBoundingClientRect().left + parseFloat(style.left);
    return { color: style.borderLeftColor, gap: tick.left - left - parseFloat(style.borderLeftWidth) };
  });
  expect(caret).toEqual({ color: agentColor, gap: 6 });
  await capture(page, testInfo, "agent-result-history-rail-wide.png");

  await page.setViewportSize({ width: 390, height: 844 });
  const scrubber = page.getByTestId("mobile-chat-history-thumbstick");
  const handle = scrubber.getByRole("button");
  const ticks = scrubber.locator(".chat-history-tick");
  await handle.press("End");
  await expect(ticks).toHaveCount(2);
  await expect(ticks.last()).toHaveCSS("width", "24px");
  await expect(ticks.last()).toHaveCSS("background-color", agentColor);
  await expect(ticks.first()).not.toHaveCSS("background-color", agentColor);
  await capture(page, testInfo, "agent-result-history-rail-mobile.png");
  await handle.press("Home");
  await expect(ticks.first()).toHaveCSS("width", "24px");
  await expect(ticks.last()).toHaveCSS("width", "14px");
  await expect(ticks.last()).toHaveCSS("background-color", agentColor);
  await handle.press("Escape");
});

async function startReview(page: Page) {
  await openSedesWorkspace(page);
  const target = "Codex TCP external · Codex TCP";
  const workerId = (await createNamedThread(page, "Reviewer", target)).split("/").at(-1)!;
  const callerId = (await createNamedThread(page, "Author", target)).split("/").at(-1)!;
  expect((await page.request.post("/__e2e/codex/turn-completion/arm")).status()).toBe(204);
  await fillAndPersistDraft(page, "Prepare a release and ask for a review.", "Message Codex");
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  const strip = page.getByRole("region", { name: "Pending inputs" });
  const result = strip.locator('[data-input-origin="agent_result"]');
  const holdResult = async (recover = false) => {
    expect((await page.request.post(`/__e2e/codex/steer-materialization/arm/${callerId}?recover=${recover}`)).status()).toBe(204);
    const send = await page.request.post(`/__e2e/agent-completion-callbacks/send/${callerId}/${workerId}`);
    expect(send.status()).toBe(202);
    const { callbackId } = await send.json();
    expect(callbackId).toEqual(expect.any(String));
    await expect(result).toContainText("Agent result · Reviewer", { timeout: 20_000 });
    await expect.poll(async () => {
      const response = await page.request.get("/__e2e/codex/steer-materialization/state");
      return (await response.json()).heldCount;
    }).toBe(1);
    await expect(result).toContainText(recover ? "Pending steer" : "Steering");
    return callbackId;
  };
  return { callerId, strip, result, holdResult };
}

test("a returning result survives overload and a lost Steer reply while the follow-up stays queued", async ({
  page,
}, testInfo) => {
  const { callerId, strip, result, holdResult } = await startReview(page);
  const snapshot = async () => normalizedThreadSnapshotSchema.parse(
    await (await page.request.get(`/api/threads/${callerId}?activityDetail=full`)).json(),
  );
  await selectDeliveryMode(page, "Queue");
  const followUp = "Run the release checks after the review.";
  await fillAndPersistDraft(page, followUp, "Message Codex");
  const admitted = page.waitForResponse(response => operationKind(response) === "deliver" && response.ok());
  await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
  const { queuedInputId } = await (await admitted).json();
  const waiting = strip.locator(`[data-queued-input-id="${queuedInputId}"]`);
  await expect(waiting).toContainText(followUp);
  const before = await snapshot();
  expect(before.activeTurnId).toBeTruthy();
  const draft = "My independent draft";
  await fillAndPersistDraft(page, draft, "Message Codex");
  const callbackId = await holdResult(true);
  const pending = await snapshot();
  expect(pending.activeTurnId).toBe(before.activeTurnId);
  expect(pending.thread.deliveryPreference?.mode).toBe("queue");
  expect(pending.queue).toMatchObject([
    { id: queuedInputId, isHead: true, state: "pending", resolvedDeliveryMode: "queue" },
    { state: "uncertain", resolvedDeliveryMode: "steer", deliveryMode: "steer", inputOrigin: { kind: "agent_result", callbackId } },
  ]);
  const [queued, steered] = pending.queue;
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  const assertPending = async () => {
    await expect(strip.getByRole("listitem")).toHaveCount(2);
    await expect(strip.getByRole("listitem").first()).toHaveAttribute("data-delivery-operation-id", steered!.deliveryOperationId);
    await expect(result).toContainText("Pending steer");
    await expect(page.getByTestId("queue-paused")).toHaveCount(0);
    await expect(result.getByRole("button")).toHaveCount(0);
    await expect(waiting.getByRole("button", { name: /^Steer queued input:/ })).toBeDisabled();
    await expect(composer).toHaveText(draft);
  };
  await assertPending();
  await page.reload();
  await assertPending();
  await capture(page, testInfo, "agent-completion-callback-while-queued.png");
  expect((await page.request.post("/__e2e/codex/steer-materialization/release")).status()).toBe(204);
  const userMessage = (operation: string) => page.locator(
    `[data-item-kind="user_message"][data-delivery-operation-id="${operation}"]`,
  );
  await expect(userMessage(steered!.deliveryOperationId)).toHaveCount(1);
  await expect(result).toHaveCount(0);
  await expect(waiting).toContainText(followUp);
  expect((await snapshot()).activeTurnId).toBe(before.activeTurnId);
  expect((await page.request.post("/__e2e/codex/turn-completion/release")).status()).toBe(204);
  await expect(userMessage(queued!.deliveryOperationId)).toContainText(followUp);
  await expect(strip).toHaveCount(0);
  await expect(composer).toHaveText(draft);
});

test("Retry keeps a withdrawn result paused until Send delivers it once with its original agent attribution", async ({
  page,
}, testInfo) => {
  const { strip, result, holdResult } = await startReview(page);
  await holdResult();
  const originalId = await result.getAttribute("data-delivery-operation-id");
  const queuedInputId = await result.getAttribute("data-queued-input-id");
  const stopped = page.waitForResponse(response => operationKind(response) === "interrupt" && response.ok());
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await stop.click();
  await stopped;
  await expect(stop).toHaveCount(0);
  await expect(result).toContainText("Not sent");

  await page.reload();
  await expect(page.getByTestId("queue-paused")).toBeVisible();
  const retry = result.getByRole("button", { name: /^Retry agent result:/ });
  await expect(retry).toBeEnabled();
  await expect(result.getByRole("button", { name: /^Dismiss not-sent input:/ })).toBeEnabled();
  const messages = page.locator('[data-item-kind="user_message"] [data-message-origin="agent_result"]');
  await expect(messages).toHaveCount(0);
  await capture(page, testInfo, "agent-completion-callback-retry.png");

  const retried = page.waitForResponse(response => operationKind(response) === "retry_agent_result");
  await retry.click();
  const receipt = await (await retried).json();
  expect(receipt).toMatchObject({ status: "agent_result_retried", queuedInputId, mutationId: expect.any(String) });
  expect(receipt.mutationId).not.toBe(originalId);
  expect(receipt.queuePause).toMatchObject({ canResume: true });
  await expect(result).toHaveAttribute("data-delivery-operation-id", receipt.mutationId);
  await expect(page.getByTestId("queue-paused")).toContainText("Paused");
  await expect(messages).toHaveCount(0);

  const resumed = page.waitForResponse(response => operationKind(response) === "resume_queue");
  await page.getByRole("button", { name: "Send 1 waiting message", exact: true }).click();
  const response = await resumed;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ action: "resume", pauseId: receipt.queuePause.id });
  await expect(strip).toHaveCount(0);
  await expect(messages).toHaveCount(1);
  await expect(messages.locator("summary")).toContainText("Reviewer");
  await expect(page.locator(`[data-item-kind="user_message"][data-delivery-operation-id="${receipt.mutationId}"]:not([data-client-provisional])`))
    .toContainText("Agent result");
});
