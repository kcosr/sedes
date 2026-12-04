import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { normalizedThreadSnapshotSchema } from "../../src/shared/protocol/conversation.js";
import { notificationSettingsSchema } from "../../src/shared/protocol/notification.js";
import type { PublishTurnSummaryRequest } from "../../src/shared/protocol/turn-summaries.js";
import { expect } from "./fixtures";
import { createDraftThread } from "./helpers";

export async function configureSummaryRecipient(page: Page) {
  const recipientPath = await createDraftThread(page, "Summary recipient");
  const recipientId = recipientPath.split("/").at(-1)!;
  const [session, snapshot, settings] = await Promise.all([
    page.request.get("/api/application/session"),
    page.request.get(`/api${recipientPath}?activityDetail=summary`),
    page.request.get("/api/application/notifications"),
  ]);
  for (const response of [session, snapshot, settings]) await expect(response).toBeOK();
  const headers = { "X-CSRF-Token": (await session.json()).csrfToken as string };
  const { agentTools } = normalizedThreadSnapshotSchema.parse(await snapshot.json());
  const policy = await page.request.post(`/api${recipientPath}/operations`, { headers, data: {
    kind: "set_agent_tool_policy", mutationId: randomUUID(), expectedPolicyRevision: agentTools.revision,
    enabled: true, enabledToolIds: ["turn.publish_summary"], presentation: agentTools.presentation,
    resourceScope: agentTools.resourceScope,
  } });
  await expect(policy).toBeOK();
  const { revision, silenced: _silenced, ...configuration } = notificationSettingsSchema.parse(await settings.json());
  const configured = await page.request.put("/api/application/notifications", { headers, data: {
    ...configuration, expectedRevision: revision, recipientThreadId: recipientId, defaultReplyView: "full",
  } });
  await expect(configured).toBeOK();
  return { recipientId, headers };
}

export async function publishForTurn(page: Page, threadPath: string, turnId: string, recipientId: string,
  headers: Record<string, string>, result: PublishTurnSummaryRequest["result"]) {
  const notification = await page.request.post(`/api${threadPath}/turns/${encodeURIComponent(turnId)}/notify`,
    { headers, data: { mutationId: randomUUID(), expectedRecipientThreadId: recipientId } });
  await expect(notification).toBeOK();
  const { deliveryId } = await notification.json();
  const publication = await page.request.post(`/__e2e/pi/threads/${recipientId}/publish-summary`, { data: { deliveryId, result } });
  await expect(publication).toBeOK();
  const committed = await publication.json() as { turnId: string; available: boolean; revision: number };
  expect(committed).toMatchObject({ turnId, available: result.kind === "summary" });
  return committed;
}
