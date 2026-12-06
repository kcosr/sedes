import { z } from "zod";

export const realtimeDelegationSpeechSchema = z.enum([
  "latest_utterance",
  "all_since_last_delegation",
]);
export type RealtimeDelegationSpeech = z.infer<typeof realtimeDelegationSpeechSchema>;

export const realtimeReplyModeSchema = z.enum(["automatic", "agent_tool"]);
export type RealtimeReplyMode = z.infer<typeof realtimeReplyModeSchema>;

export const realtimeResponsesModelSchema = z.enum(["gpt-6-luna", "gpt-6-sol"]);
export type RealtimeResponsesModel = z.infer<typeof realtimeResponsesModelSchema>;
export const defaultRealtimeResponsesModel: RealtimeResponsesModel = "gpt-6-luna";

export const realtimeInactivityMinutes = { minimum: 1, maximum: 60, default: 5 } as const;
export const realtimeStandbySeconds = { minimum: 5, maximum: 60, default: 60 } as const;

const applicationPreferenceFields = {
  showOpenAIComposerSkills: z.boolean(),
  autoRetryModelFailures: z.boolean(),
  realtimeDelegationSpeech: realtimeDelegationSpeechSchema,
  realtimeAnswerCasualQuestions: z.boolean(),
  realtimeReplyMode: realtimeReplyModeSchema,
  realtimeHandoffAcknowledgment: z.boolean(),
  realtimeResponsesModel: realtimeResponsesModelSchema,
  realtimeInactivityMinutes: z.number().int().min(realtimeInactivityMinutes.minimum).max(realtimeInactivityMinutes.maximum),
  realtimeStandbyEnabled: z.boolean(),
  realtimeStandbySeconds: z.number().int().min(realtimeStandbySeconds.minimum).max(realtimeStandbySeconds.maximum),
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
