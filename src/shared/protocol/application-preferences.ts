import { z } from "zod";

export const realtimeDelegationSpeechSchema = z.enum([
  "latest_utterance",
  "all_since_last_delegation",
  "intelligent",
]);
export type RealtimeDelegationSpeech = z.infer<typeof realtimeDelegationSpeechSchema>;

export const realtimeReplyModeSchema = z.enum(["automatic", "agent_tool"]);
export type RealtimeReplyMode = z.infer<typeof realtimeReplyModeSchema>;

export const realtimeSpeechEagernessSchema = z.enum(["low", "medium", "high"]);
export type RealtimeSpeechEagerness = z.infer<typeof realtimeSpeechEagernessSchema>;

export const realtimeCallStartupSchema = z.enum(["quiet", "greet", "speech"]);
export type RealtimeCallStartup = z.infer<typeof realtimeCallStartupSchema>;
export const defaultRealtimeCallStartup: RealtimeCallStartup = "quiet";

// Built-in Live voices. The language and regional labels describe the voice,
// not a restriction on which languages the caller can speak.
export const realtimeCallVoiceGroups = [
  { label: "Standard", voices: ["marin", "alloy", "ash", "ballad", "cedar", "coral", "echo", "sage", "shimmer", "verse"] },
  { label: "English · North American", voices: ["gleam", "meridian"] },
  { label: "English · Australian", voices: ["pearl", "quartz", "ripple"] },
  { label: "English · British", voices: ["halo", "vesper"] },
  { label: "English · Filipino", voices: ["beacon"] },
  { label: "English · Indian", voices: ["aabha"] },
  { label: "English · Irish", voices: ["willow", "stone"] },
  { label: "English · Southern U.S.", voices: ["delta", "cinder"] },
  { label: "Arabic · Egyptian", voices: ["yomna", "nader"] },
  { label: "French", voices: ["brise", "sillage"] },
  { label: "German", voices: ["nuri", "juni", "flitz"] },
  { label: "Hindi", voices: ["nira"] },
  { label: "Japanese", voices: ["harema", "shida"] },
  { label: "Korean", voices: ["noeul", "sandeul"] },
  { label: "Mandarin Chinese", voices: ["bailin", "tanyang"] },
  { label: "Portuguese · Brazilian", voices: ["bossa", "tempo"] },
  { label: "Spanish · Argentine", voices: ["calandria", "compas", "hornero"] },
  { label: "Spanish · Mexican", voices: ["luciernaga", "destello"] },
  { label: "Spanish · Spain", voices: ["senda", "lino"] },
  { label: "Turkish", voices: ["yaz", "orkun"] },
] as const;
export const realtimeCallVoiceSchema = z.enum(realtimeCallVoiceGroups.flatMap(group => [...group.voices]));
export type RealtimeCallVoice = z.infer<typeof realtimeCallVoiceSchema>;
export const defaultRealtimeCallVoice: RealtimeCallVoice = "marin";

export const realtimeConversationalToneSchema = z.enum(["direct", "warm", "upbeat"]);
export type RealtimeConversationalTone = z.infer<typeof realtimeConversationalToneSchema>;
export const defaultRealtimeConversationalTone: RealtimeConversationalTone = "direct";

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
  showDelegatedUnread: z.boolean(),
  autoRetryModelFailures: z.boolean(),
  realtimeDelegationSpeech: realtimeDelegationSpeechSchema,
  realtimeAnswerCasualQuestions: z.boolean(),
  realtimeReplyMode: realtimeReplyModeSchema,
  realtimeHandoffAcknowledgment: z.boolean(),
  realtimeResponsesModel: realtimeResponsesModelSchema,
  realtimeResponsesReasoningEffort: realtimeResponsesReasoningEffortSchema.nullable(),
  realtimeSpeechEagerness: realtimeSpeechEagernessSchema,
  realtimeCallStartup: realtimeCallStartupSchema,
  realtimeCallVoice: realtimeCallVoiceSchema,
  realtimeConversationalTone: realtimeConversationalToneSchema,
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
