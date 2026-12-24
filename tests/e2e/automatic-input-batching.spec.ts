import { normalizedThreadSnapshotSchema } from "../../src/shared/protocol/conversation.js";
import { expect, test } from "./fixtures";
import {
  capture, expectNoPageOverflow, fillAndPersistDraft, openSedesWorkspace, selectDeliveryMode, sendCurrentDraft,
} from "./helpers";
import {
  createCodexDraftThread, operationKind, registerPendingInputStripCleanup,
} from "./pending-input-strip-helpers";

registerPendingInputStripCleanup();

for (const release of ["completion", "resume", "append"] as const) {
  test(`queued messages share one new turn after ${release} and remain distinct in history`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openSedesWorkspace(page);
    const threadId = await createCodexDraftThread(page);
    const composer = page.getByRole("textbox", { name: "Message Codex" });
    const pending = page.getByRole("region", { name: "Pending inputs" });
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    const turns = async () => {
      const state = await page.request.get(`/__e2e/codex/model-failure/state/${threadId}`);
      expect(state.ok()).toBe(true);
      return (await state.json() as { turns: { text: string }[] }).turns;
    };
    expect((await page.request.post("/__e2e/codex/turn-completion/arm")).status()).toBe(204);
    await fillAndPersistDraft(page, "Review the sidebar", "Message Codex");
    await sendCurrentDraft(page);
    await expect(stop).toBeVisible();
    await selectDeliveryMode(page, "Queue");
    const messages = ["Fix the sidebar", "Keep the colors"];
    for (const text of messages) {
      await fillAndPersistDraft(page, text, "Message Codex");
      const accepted = page.waitForResponse(r => operationKind(r) === "deliver" && r.ok());
      await page.getByRole("button", { name: "Send as Queue", exact: true }).click();
      await accepted;
      await expect(pending.getByText(text, { exact: true })).toBeVisible();
    }
    if (release === "completion") {
      await capture(page, testInfo, "batch-during-turn.png");
      expect((await page.request.post("/__e2e/codex/turn-completion/release")).status()).toBe(204);
    } else {
      const interrupted = page.waitForResponse(r => operationKind(r) === "interrupt" && r.ok());
      await stop.click();
      await interrupted;
      const paused = page.getByTestId("queue-paused");
      await expect(paused).toContainText("Paused");
      await expect(stop).toHaveCount(0);
      if (release === "resume") {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload();
        await expect(paused).toContainText("Paused");
        await expectNoPageOverflow(page);
        await capture(page, testInfo, "batch-paused-mobile.png");
      } else {
        messages.push("Check mobile");
        await fillAndPersistDraft(page, "Check mobile", "Message Codex");
      }
      await expect(page.getByRole("button", { name: /Send .*2 waiting messages/ })).toBeEnabled();
      expect(await turns()).toHaveLength(1);
      const resumed = page.waitForResponse(r => operationKind(r) === "resume_queue");
      if (release === "append") await composer.press("Enter");
      else await page.getByRole("button", { name: "Send 2 waiting messages" }).click();
      const response = await resumed;
      expect(response.ok()).toBe(true);
      expect(response.request().postDataJSON()).toMatchObject({ action: release });
      await expect(paused).toHaveCount(0);
    }
    const bubbles = page.getByRole("region", { name: "Messages" }).locator('[data-item-kind="user_message"]');
    const checkChat = async () => {
      await expect(bubbles).toHaveCount(messages.length + 1);
      for (const [i, text] of messages.entries()) {
        await expect(bubbles.nth(i + 1)).toContainText(text);
        await expect(bubbles.nth(i + 1)).not.toHaveAttribute("data-client-provisional");
      }
      await expect(composer).toHaveText("");
      await expect(pending).toHaveCount(0);
    };
    await checkChat();
    const provider = await turns();
    expect(provider).toHaveLength(2);
    let cursor = 0;
    for (const text of messages) {
      const position = provider[1]!.text.indexOf(text, cursor);
      expect(position).toBeGreaterThanOrEqual(cursor);
      cursor = position + text.length;
    }
    const snapshot = normalizedThreadSnapshotSchema.parse(
      await (await page.request.get(`/api/threads/${threadId}?activityDetail=full`)).json(),
    );
    expect(snapshot.orderedTurnIds).toHaveLength(2);
    const grouped = Object.values(snapshot.itemsById).flatMap(item =>
      item.kind === "user_message" && item.batchMembers ? [item.batchMembers.map(member => member.text)] : []);
    expect(grouped).toEqual([messages]);
    await page.reload();
    await checkChat();
    if (release === "append") await capture(page, testInfo, "batch-chat-after-reload.png");
  });
}
