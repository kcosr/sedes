import { normalizedThreadSnapshotSchema } from "../../src/shared/protocol/conversation.js";
import { createCodexThread, turns } from "./automatic-model-retry-helpers";
import { expect, test } from "./fixtures";
import { capture, fillAndPersistDraft, openSedesWorkspace, selectDeliveryMode, sendCurrentDraft } from "./helpers";
import { registerPendingInputStripCleanup } from "./pending-input-strip-helpers";

registerPendingInputStripCleanup();

test("two reviewers waiting on approval share one Steer and retain separate disclosures", async ({ page }, testInfo) => {
  await openSedesWorkspace(page);
  const names = ["Layout reviewer", "Mobile reviewer"] as const;
  const workers = [await createCodexThread(page, names[0]), await createCodexThread(page, names[1])];
  const caller = await createCodexThread(page, "Release author");
  const snapshot = async () => normalizedThreadSnapshotSchema.parse(
    await (await page.request.get(`/api/threads/${caller}?activityDetail=full`)).json(),
  );
  expect((await page.request.post("/__e2e/codex/turn-completion/arm")).status()).toBe(204);
  await fillAndPersistDraft(page, "Review the proposed layout before release.", "Message Codex");
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  const active = (await snapshot()).activeTurnId;
  expect(active).toBeTruthy();
  const approval = await page.request.post(`/__e2e/interactions/open/${caller}/decision_standard`);
  expect(approval.status()).toBe(202);
  const { requestIds: [requestId] } = await approval.json();
  const dialog = page.getByRole("dialog", { name: "Command approval" });
  await expect(dialog).toBeVisible();

  const callbackIds = await Promise.all(workers.map(async worker => {
    const sent = await page.request.post(`/__e2e/agent-completion-callbacks/send/${caller}/${worker}`);
    expect(sent.status()).toBe(202);
    return (await sent.json()).callbackId as string;
  }));
  // Wait for two *committed* results, independent of the workers' finish order.
  await expect.poll(async () => (await (await page.request.get(
    `/__e2e/agent-completion-callbacks/ready/${caller}`,
  )).json() as string[]).sort(), { timeout: 20_000 }).toEqual([...callbackIds].sort());
  expect((await snapshot()).queue).toEqual([]);
  expect((await page.request.post(`/__e2e/codex/steer-materialization/arm/${caller}`)).status()).toBe(204);
  await dialog.getByTestId("decision-primary-action").click();
  await expect.poll(async () => {
    const state = await (await page.request.get("/__e2e/interactions/state")).json();
    return state.records.find((record: { requestId: number }) => record.requestId === requestId)?.state;
  }).toBe("response_received");
  expect((await page.request.post(`/__e2e/interactions/release/${requestId}`)).ok()).toBe(true);
  await expect.poll(async () => {
    const { heldCount } = await (await page.request.get("/__e2e/codex/steer-materialization/state")).json();
    const { queue, activeTurnId, runState } = await snapshot();
    const ready = await (await page.request.get(`/__e2e/agent-completion-callbacks/ready/${caller}`)).json();
    return { heldCount, activeTurnId, runState, modes: queue.map(item => item.resolvedDeliveryMode), ready };
  }, { timeout: 10_000 }).toEqual({ heldCount: 1, activeTurnId: active, runState: "running", modes: ["steer"], ready: [] });
  const pending = await snapshot();
  expect(pending.activeTurnId).toBe(active);
  expect(pending.queue).toMatchObject([{ deliveryMode: "steer", origin: "agent_result" }]);
  expect(pending.queue[0]!.batchMembers?.map(member => member.origin?.callbackId).sort())
    .toEqual([...callbackIds].sort());
  expect((await page.request.post("/__e2e/codex/steer-materialization/release")).status()).toBe(204);

  const reports = page.getByRole("region", { name: "Messages" }).locator('[data-message-origin="agent_result"]');
  await expect(reports).toHaveCount(2);
  expect((await snapshot()).activeTurnId).toBe(active);
  expect((await page.request.post("/__e2e/codex/turn-completion/release")).status()).toBe(204);
  await expect.poll(async () => (await snapshot()).activeTurnId).toBeFalsy();
  await page.reload();
  await expect(reports).toHaveCount(2);
  const layout = reports.filter({ hasText: names[0] });
  const mobile = reports.filter({ hasText: names[1] });
  await layout.locator("summary").click();
  await expect(layout).toHaveAttribute("open", "");
  await expect(mobile).not.toHaveAttribute("open", "");
  await capture(page, testInfo, "batch-independent-agent-results.png");
  await mobile.locator("summary").click();
  await expect(layout).toHaveAttribute("open", "");
  await expect(mobile).toHaveAttribute("open", "");
  expect((await snapshot()).orderedTurnIds).toHaveLength(1);
});

test("Send appends a correction with a thread reference after a waiting agent result without changing the author", async ({ page }, testInfo) => {
  await openSedesWorkspace(page);
  const reviewer = await createCodexThread(page, "Access reviewer");
  const caller = await createCodexThread(page, "Layout author");
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  const pending = page.getByRole("region", { name: "Pending inputs" });
  const messages = page.getByRole("region", { name: "Messages" });
  const before = "Keep the desktop layout.";
  const suffix = " to check the keyboard shortcuts too.";
  const after = `Ask [Access reviewer](sedes-thread:${reviewer})${suffix}`;
  expect((await page.request.post("/__e2e/codex/turn-completion/arm")).status()).toBe(204);
  await fillAndPersistDraft(page, "Review the toolbar.", "Message Codex");
  await sendCurrentDraft(page);
  await expect(stop).toBeVisible();
  await selectDeliveryMode(page, "Queue");
  await fillAndPersistDraft(page, before, "Message Codex");
  await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
  await expect(pending.getByText(before, { exact: true })).toBeVisible();
  await stop.click();
  await expect(page.getByTestId("queue-paused")).toContainText("Paused");
  await expect(stop).toHaveCount(0);

  const sent = await page.request.post(`/__e2e/agent-completion-callbacks/send/${caller}/${reviewer}`);
  expect(sent.status()).toBe(202);
  const { callbackId } = await sent.json();
  await expect(pending).toContainText("Access reviewer", { timeout: 20_000 });
  const editor = page.getByRole("textbox", { name: "Message Codex" });
  await editor.fill("Ask @Access");
  await page.getByRole("option", { name: "Access reviewer", exact: true }).click();
  await expect(editor.locator(`[data-thread-reference-id="${reviewer}"]`)).toBeVisible();
  const saved = page.waitForResponse(response => response.request().method() === "PUT" &&
    response.url().endsWith(`/threads/${caller}/draft`) && response.ok() && response.request().postDataJSON().text.includes(suffix));
  await editor.press("End");
  await editor.pressSequentially(suffix);
  await saved;
  await page.getByRole("button", { name: /Send .*2 waiting messages/ }).click();
  const bubbles = messages.locator('[data-item-kind="user_message"]');
  const link = bubbles.nth(3).locator(`a[data-thread-reference-id="${reviewer}"]`);
  const checkChat = async () => {
    await expect(bubbles).toHaveCount(4);
    await expect(bubbles.nth(1).getByText(before, { exact: true })).toBeVisible();
    await expect(messages.locator('[data-message-origin="agent_result"]')).toHaveCount(1);
    await expect(bubbles.nth(2).locator('[data-message-origin="agent_result"]')).toContainText("Access reviewer");
    await expect(bubbles.nth(2).locator(".agent-input-disclosure-preview")).not.toContainText(reviewer);
    await expect(bubbles.nth(3)).toContainText(`Ask Access reviewer${suffix}`);
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", `/threads/${reviewer}`);
  };
  await checkChat();
  await expect(pending).toHaveCount(0);
  await capture(page, testInfo, "batch-mixed-inline-reference.png");

  const snapshot = normalizedThreadSnapshotSchema.parse(
    await (await page.request.get(`/api/threads/${caller}?activityDetail=full`)).json(),
  );
  const members = Object.values(snapshot.itemsById).flatMap(item =>
    item.kind === "user_message" ? item.batchMembers ?? [] : []);
  expect(members).toMatchObject([
    { text: before },
    { origin: { kind: "agent_result", callbackId, sourceThreadId: reviewer } },
    { text: after, threadReferenceParts: [
      "Ask ", { threadId: reviewer, title: "Access reviewer", brand: "codex" }, suffix,
    ] },
  ]);
  expect((await turns(page, reviewer))[0]!.text).toContain(`Agent message from Layout author [sourceThreadId=${caller}]:\n\n`);
  expect(members[1]!.text.split("\n")[0]).toBe(`Agent result from Access reviewer [sourceThreadId=${reviewer}] (completed):`);
  const providerTurns = await turns(page, caller);
  expect(providerTurns).toHaveLength(2);
  expect(providerTurns[1]!.text).toContain([before, members[1]!.text, after].join("\n\n---\n\n"));

  await page.reload();
  await checkChat();
  await capture(page, testInfo, "batch-mixed-history.png");
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/threads/${reviewer}$`));
});
