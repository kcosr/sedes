import { z } from "zod";
import { applicationTurnIdSchema } from "./domain.js";
import { turnSummaryBodySchema } from "./notification.js";
import { MAXIMUM_BROWSER_ENTITY_BYTES, requireSerializedByteLimit } from "./payload.js";

export const MAXIMUM_TURN_SUMMARY_BODY_BATCH = 12;

export const turnSummaryOriginSchema = z.enum(["automatic", "manual"]);
const revisionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const publishedDescriptor = z.strictObject({
  revision: revisionSchema,
  available: z.literal(true),
  origin: turnSummaryOriginSchema,
});
const clearedDescriptor = z.strictObject({
  revision: revisionSchema,
  available: z.literal(false),
  origin: turnSummaryOriginSchema.nullable(),
});

export const turnSummaryDescriptorSchema = z.discriminatedUnion("available", [
  publishedDescriptor,
  clearedDescriptor,
]);
export const turnSummaryChangeSchema = z.discriminatedUnion("available", [
  publishedDescriptor.extend({ turnId: applicationTurnIdSchema, text: turnSummaryBodySchema }),
  clearedDescriptor.extend({ turnId: applicationTurnIdSchema }),
]);

const absentDescriptor = z.strictObject({
  revision: z.literal(0),
  available: z.literal(false),
  origin: z.null(),
});
const bodyRequestTurn = z.strictObject({ turnId: applicationTurnIdSchema, revision: revisionSchema });
const bodyResultTurn = z.discriminatedUnion("status", [
  bodyRequestTurn.extend({ status: z.literal("found"), text: turnSummaryBodySchema }),
  bodyRequestTurn.extend({
    status: z.literal("stale"),
    current: z.union([turnSummaryDescriptorSchema, absentDescriptor]),
  }),
]).refine(
  result => result.status === "found" || !result.current.available || result.current.revision !== result.revision,
  "A matching available revision must include its body.",
);

function uniqueTurns(turns: readonly { turnId: string }[]): boolean {
  return new Set(turns.map(turn => turn.turnId)).size === turns.length;
}

export const readTurnSummaryBodiesRequestSchema = z.strictObject({
  turns: z.array(bodyRequestTurn)
    .min(1)
    .max(MAXIMUM_TURN_SUMMARY_BODY_BATCH)
    .refine(uniqueTurns, "Turn IDs must be unique."),
});
export const readTurnSummaryBodiesResultSchema = z.strictObject({
  results: z.array(bodyResultTurn)
    .min(1)
    .max(MAXIMUM_TURN_SUMMARY_BODY_BATCH)
    .refine(uniqueTurns, "Turn IDs must be unique."),
}).superRefine((value, context) => {
  requireSerializedByteLimit(value, context, MAXIMUM_BROWSER_ENTITY_BYTES, "Summary bodies response exceeds 512 KiB.");
});

export type TurnSummaryDescriptor = z.infer<typeof turnSummaryDescriptorSchema>;
export type TurnSummaryChange = z.infer<typeof turnSummaryChangeSchema>;
/** The snapshot descriptor stays body-free even when it comes from a live publication. */
export function turnSummaryDescriptor(change: TurnSummaryChange): TurnSummaryDescriptor {
  const { revision, available, origin } = change;
  return available
    ? { revision, available: true, origin }
    : { revision, available: false, origin };
}

export type ReadTurnSummaryBodiesRequest = z.infer<typeof readTurnSummaryBodiesRequestSchema>;
export type ReadTurnSummaryBodiesResult = z.infer<typeof readTurnSummaryBodiesResultSchema>;

export const publishTurnSummaryRequestSchema = z.strictObject({
  deliveryId: z.string().min(1).max(160),
  result: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("summary"), text: turnSummaryBodySchema }),
    z.strictObject({ kind: z.literal("use_original") }),
  ]),
});
export type PublishTurnSummaryRequest = z.infer<typeof publishTurnSummaryRequestSchema>;
