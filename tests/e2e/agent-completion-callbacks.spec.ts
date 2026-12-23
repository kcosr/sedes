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
});

test("a returning result steers the active caller while its saved preference and follow-up stay queued", async ({
  page,
}, testInfo) => {
  await openSedesWorkspace(page);
  const target = "Codex TCP external · Codex TCP";
  const workerId = (await createNamedThread(page, "Reviewer", target)).split("/").at(-1)!;
  const callerId = (await createNamedThread(page, "Author", target)).split("/").at(-1)!;
  const snapshot = async () => normalizedThreadSnapshotSchema.parse(
    await (await page.request.get(`/api/threads/${callerId}?activityDetail=full`)).json(),
  );
  expect((await page.request.post("/__e2e/codex/turn-completion/arm")).status()).toBe(204);
  await fillAndPersistDraft(page, "Prepare a release and ask for a review.", "Message Codex");
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await selectDeliveryMode(page, "Queue");
  const followUp = "Run the release checks after the review.";
  await fillAndPersistDraft(page, followUp, "Message Codex");
  const admitted = page.waitForResponse(response => operationKind(response) === "deliver" && response.ok());
  await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
  const { queuedInputId } = await (await admitted).json();
  const strip = page.getByRole("region", { name: "Pending inputs" });
  const waiting = strip.locator(`[data-queued-input-id="${queuedInputId}"]`);
  await expect(waiting).toContainText(followUp);
  const before = await snapshot();
  expect(before.activeTurnId).toBeTruthy();
  const draft = "My independent draft";
  await fillAndPersistDraft(page, draft, "Message Codex");
  expect((await page.request.post(`/__e2e/codex/steer-materialization/arm/${callerId}`)).status()).toBe(204);
  const send = await page.request.post(`/__e2e/agent-completion-callbacks/send/${callerId}/${workerId}`);
  expect(send.status()).toBe(202);
  const { callbackId } = await send.json();
  expect(callbackId).toEqual(expect.any(String));
  const result = strip.locator('[data-input-origin="agent_result"]');
  await expect(result).toContainText("Agent result · Reviewer", { timeout: 20_000 });
  await expect(result).toContainText("Steering");
  await expect.poll(async () => {
    const response = await page.request.get("/__e2e/codex/steer-materialization/state");
    return (await response.json()).heldCount;
  }).toBe(1);
  const pending = await snapshot();
  expect(pending.activeTurnId).toBe(before.activeTurnId);
  expect(pending.thread.deliveryPreference?.mode).toBe("queue");
  expect(pending.queue).toMatchObject([
    { id: queuedInputId, isHead: true, state: "pending", resolvedDeliveryMode: "queue" },
    { resolvedDeliveryMode: "steer", deliveryMode: "steer", inputOrigin: { kind: "agent_result", callbackId } },
  ]);
  const [queued, steered] = pending.queue;
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  const assertPending = async () => {
    await expect(strip.getByRole("listitem")).toHaveCount(2);
    await expect(strip.getByRole("listitem").first()).toHaveAttribute("data-delivery-operation-id", steered!.deliveryOperationId);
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
