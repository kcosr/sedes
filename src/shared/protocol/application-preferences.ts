import { z } from "zod";

export const realtimeDelegationSpeechSchema = z.enum([
  "latest_utterance",
  "all_since_last_delegation",
]);
export type RealtimeDelegationSpeech = z.infer<typeof realtimeDelegationSpeechSchema>;

const applicationPreferenceFields = {
  showOpenAIComposerSkills: z.boolean(),
  autoRetryModelFailures: z.boolean(),
  realtimeDelegationSpeech: realtimeDelegationSpeechSchema,
};

export const applicationPreferencesSchema = z.strictObject({
  ...applicationPreferenceFields,
  revision: z.number().int().nonnegative(),
});
export type ApplicationPreferences = z.infer<
  typeof applicationPreferencesSchema
>;

export const updateApplicationPreferencesRequestSchema = z.strictObject({
  ...applicationPreferenceFields,
  expectedRevision: z.number().int().nonnegative(),
});
export type UpdateApplicationPreferencesRequest = z.infer<
  typeof updateApplicationPreferencesRequestSchema
>;
