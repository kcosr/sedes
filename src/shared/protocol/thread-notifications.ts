import { z } from "zod";
import { notificationEventKindSchema } from "./notification.js";
import { boundedDisplayTextSchema } from "./payload.js";

export const threadNotificationOriginSchema = z.strictObject({
  kind: z.literal("thread_notification"),
  deliveryId: z.uuid(),
  sourceThreadId: z.string().min(1).max(160),
  sourceThreadLabel: boundedDisplayTextSchema,
  sourceTurnId: z.string().min(1).max(160).optional(),
  event: notificationEventKindSchema,
  automatic: z.boolean(),
  allowRecipientVoice: z.boolean(),
});
export type ThreadNotificationOrigin = z.infer<
  typeof threadNotificationOriginSchema
>;
export const notifyTurnRequestSchema = z.strictObject({
  mutationId: z.uuid(),
  expectedRecipientThreadId: z.uuid(),
});
export const notifyTurnResultSchema = z.strictObject({
  deliveryId: z.uuid(),
  recipientThreadId: z.string().min(1).max(160),
  deliveryMode: z.enum(["submit", "queue", "steer"]),
});
export type NotifyTurnResult = z.infer<typeof notifyTurnResultSchema>;
