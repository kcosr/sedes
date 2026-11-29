import { z } from "zod";
import { threadIdSchema } from "./domain.js";

export const threadPlaybackOverrideSchema = z.strictObject({
  readAloud: z.enum(["none", "messages", "summaries"]),
  announceEvents: z.boolean(),
});
export type ThreadPlaybackOverride = z.infer<typeof threadPlaybackOverrideSchema>;

const revisionSchema = z.number().int().nonnegative();

export const threadPlaybackOverridesSchema = z.strictObject({
  revision: revisionSchema,
  overrides: z.record(threadIdSchema, threadPlaybackOverrideSchema),
});
export type ThreadPlaybackOverrides = z.infer<typeof threadPlaybackOverridesSchema>;

export const resetThreadPlaybackOverridesSchema = z.strictObject({ expectedRevision: revisionSchema });
export const setThreadPlaybackOverrideSchema = resetThreadPlaybackOverridesSchema.extend({
  override: threadPlaybackOverrideSchema.nullable(),
});

export const threadPlaybackChangedSchema = z.strictObject({
  threadId: threadIdSchema.nullable(),
  revision: revisionSchema,
});
