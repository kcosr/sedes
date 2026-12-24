import { normalizedThreadSnapshotSchema } from "../../src/shared/protocol/conversation.js";
import { createCodexThread } from "./automatic-model-retry-helpers";
import { expect, test } from "./fixtures";
import { capture, fillAndPersistDraft, openSedesWorkspace, sendCurrentDraft } from "./helpers";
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
