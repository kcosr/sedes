import { z } from "zod";
import { applicationTurnIdSchema } from "./domain.js";
import { turnSummaryBodySchema } from "./notification.js";

export const listTurnSummariesRequestSchema = z.strictObject({
  turnIds: z
    .array(applicationTurnIdSchema)
    .max(32)
    .refine((ids) => new Set(ids).size === ids.length, "Turn IDs must be unique."),
});
export const turnSummaryOriginSchema = z.enum(["automatic", "manual"]);
export const turnSummaryStateSchema = z.strictObject({
  turnId: applicationTurnIdSchema,
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  available: z.boolean(),
  origin: turnSummaryOriginSchema.nullable(),
});
export const listTurnSummariesResultSchema = z.strictObject({
  summaries: z.array(turnSummaryStateSchema).max(32),
});
export const turnSummaryTextSchema = turnSummaryStateSchema.extend({ text: turnSummaryBodySchema.nullable() });
export const publishTurnSummaryRequestSchema = z.strictObject({
  deliveryId: z.string().min(1).max(160),
  result: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("summary"), text: turnSummaryBodySchema }),
    z.strictObject({ kind: z.literal("use_original") }),
  ]),
});
export type TurnSummaryState = z.infer<typeof turnSummaryStateSchema>;
export type TurnSummaryText = z.infer<typeof turnSummaryTextSchema>;
export type PublishTurnSummaryRequest = z.infer<typeof publishTurnSummaryRequestSchema>;
