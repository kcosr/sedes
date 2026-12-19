import { z } from "zod";

export const realtimeDelegationSpeechSchema = z.enum([
  "latest_utterance",
  "all_since_last_delegation",
]);
export type RealtimeDelegationSpeech = z.infer<typeof realtimeDelegationSpeechSchema>;

export const realtimeReplyModeSchema = z.enum(["automatic", "agent_tool"]);
export type RealtimeReplyMode = z.infer<typeof realtimeReplyModeSchema>;

export const realtimeSpeechEagernessSchema = z.enum(["low", "medium", "high"]);
export type RealtimeSpeechEagerness = z.infer<typeof realtimeSpeechEagernessSchema>;

export const realtimeResponsesModelSchema = z.enum(["gpt-6-luna", "gpt-6-sol", "gpt-6.1-terra", "gpt-6.2-sol"]);
export type RealtimeResponsesModel = z.infer<typeof realtimeResponsesModelSchema>;
export const defaultRealtimeResponsesModel: RealtimeResponsesModel = "gpt-6-luna";

const realtimeResponsesReasoningEffortSchema = z.enum(["none", "low", "medium", "high", "xhigh"]);
export type RealtimeResponsesReasoningEffort = z.infer<typeof realtimeResponsesReasoningEffortSchema>;

const reasoningEfforts = realtimeResponsesReasoningEffortSchema.options;
const requiredReasoningEfforts = reasoningEfforts.filter(effort => effort !== "none");
export function realtimeResponsesReasoningEfforts(model: RealtimeResponsesModel): readonly RealtimeResponsesReasoningEffort[] {
  return model === "gpt-6.2-sol" ? requiredReasoningEfforts : reasoningEfforts;
}

export const realtimeInactivityMinutes = { minimum: 1, maximum: 60, default: 5 } as const;
export const realtimeStandbySeconds = { minimum: 5, maximum: 60, default: 60 } as const;

const applicationPreferenceFieldsSchema = z.strictObject({
  showOpenAIComposerSkills: z.boolean(),
  autoRetryModelFailures: z.boolean(),
  realtimeDelegationSpeech: realtimeDelegationSpeechSchema,
  realtimeAnswerCasualQuestions: z.boolean(),
  realtimeReplyMode: realtimeReplyModeSchema,
  realtimeHandoffAcknowledgment: z.boolean(),
  realtimeResponsesModel: realtimeResponsesModelSchema,
  realtimeResponsesReasoningEffort: realtimeResponsesReasoningEffortSchema.nullable(),
  realtimeSpeechEagerness: realtimeSpeechEagernessSchema,
  realtimeInactivityMinutes: z.number().int().min(realtimeInactivityMinutes.minimum).max(realtimeInactivityMinutes.maximum),
  realtimeStandbyEnabled: z.boolean(),
  realtimeStandbySeconds: z.number().int().min(realtimeStandbySeconds.minimum).max(realtimeStandbySeconds.maximum),
}).refine(
  ({ realtimeResponsesModel: model, realtimeResponsesReasoningEffort: effort }) =>
    effort === null || realtimeResponsesReasoningEfforts(model).includes(effort),
  { path: ["realtimeResponsesReasoningEffort"], message: "This reasoning effort is unavailable for the selected GPT call model." },
);

export const applicationPreferencesSchema = applicationPreferenceFieldsSchema.safeExtend({
  revision: z.number().int().nonnegative(),
});
export type ApplicationPreferences = z.infer<
  typeof applicationPreferencesSchema
>;

export const updateApplicationPreferencesRequestSchema = applicationPreferenceFieldsSchema.safeExtend({
  expectedRevision: z.number().int().nonnegative(),
});
export type UpdateApplicationPreferencesRequest = z.infer<
  typeof updateApplicationPreferencesRequestSchema
>;
