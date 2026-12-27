import { z } from "zod";
import { selectedAssistantResultSchema } from "./notification.js";

export const clientAudioModeSchema = z.enum(["off", "input", "speak", "realtime"]);
export const clientVoiceSettingsSchema = z.strictObject({
  audioMode: clientAudioModeSchema,
  voiceThreadId: z.string().uuid().nullable(),
  pinDefaultVoiceThread: z.boolean(),
  autoListen: z.boolean(),
  onlyVoiceThread: z.boolean(),
  ignoreOtherDevices: z.boolean(),
  followComposerMode: z.boolean(),
});
export const clientVoicePatchSchema = clientVoiceSettingsSchema.partial().refine(value => Object.keys(value).length > 0);
export const clientCapabilitiesSchema = z.strictObject({
  navigate: z.boolean(), openUrl: z.boolean(), voice: z.boolean(), voiceSettings: z.boolean(),
});
export const clientRuntimeSchema = z.strictObject({
  foreground: z.boolean(), voiceReady: z.boolean(), interactionActive: z.boolean(),
});
export const clientSettingsSnapshotSchema = z.strictObject({
  revision: z.number().int().nonnegative(), voice: clientVoiceSettingsSchema,
});
export const clientStateSchema = z.strictObject({
  runtime: clientRuntimeSchema,
  settings: clientSettingsSnapshotSchema.nullable(),
});
export const registerClientSchema = z.strictObject({
  resumeToken: z.string().min(32).max(128).optional(),
  platform: z.enum(["browser", "electron", "android"]),
  capabilities: clientCapabilitiesSchema,
  state: clientStateSchema,
});
export const registeredClientSchema = z.strictObject({
  clientId: z.string().uuid(), connectionToken: z.string().min(32).max(128),
  resumeToken: z.string().min(32).max(128),
});
export type RegisteredClient = z.infer<typeof registeredClientSchema>;
export const clientActionResultSchema = z.strictObject({
  status: z.enum(["applied", "accepted", "noop", "failed"]),
  reason: z.string().min(1).max(160).optional(),
  state: clientStateSchema,
});
export const MAX_REPLY_STREAM_IDS = 128;
export const MAX_CLIENT_URL_LENGTH = 2048;

/** Reject ambiguous input before URL can repair separators, strip whitespace or discard empty userinfo. */
export function canonicalClientUrl(value: string): string | undefined {
  if (value.length > MAX_CLIENT_URL_LENGTH || /[\s\\\u0000-\u001f\u007f]/u.test(value) ||
      !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.href.length > MAX_CLIENT_URL_LENGTH) return undefined;
    return url.href;
  } catch { return undefined; }
}

export const clientCommandSchema = z.strictObject({
  id: z.string().uuid(),
  action: z.enum(["settings.get", "settings.update", "end_interaction", "switch_thread", "turn_settled", "turn_cancelled", "replay_turn", "open_url"]),
  expiresAt: z.number().int().nonnegative(),
  sourceThreadId: z.string().min(1).max(128),
  sourceTurnId: z.string().min(1).max(128),
  url: z.string().refine(value => canonicalClientUrl(value) === value).optional(),
  threadId: z.string().uuid().optional(),
  threadTitle: z.string().max(512).nullable().optional(),
  listen: z.boolean().optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  patch: clientVoicePatchSchema.optional(),
  replyEventId: z.string().min(1).max(128).nullable().optional(),
  replyStreamIds: z.array(z.uuid()).max(MAX_REPLY_STREAM_IDS).optional(),
  /** `replay_turn` only: the ended application turn whose reply native queues, as the turn footer's speaker does. */
  turnId: z.string().min(1).max(160).optional(),
  assistantResult: selectedAssistantResultSchema.optional(),
}).superRefine((command, context) => {
  if (command.action === "open_url") {
    if (!command.url || Object.keys(command).some(key => !["id", "action", "expiresAt", "sourceThreadId", "sourceTurnId", "url"].includes(key))) {
      context.addIssue({ code: "custom", path: ["url"], message: "Open link requires just the destination URL." });
    }
  } else if (command.url !== undefined) {
    context.addIssue({ code: "custom", path: ["url"], message: "Only open link carries a URL." });
  }
  if (command.action === "turn_settled") {
    if (command.replyEventId === undefined || command.replyStreamIds === undefined ||
        (command.replyEventId === null) !== (command.replyStreamIds.length === 0) ||
        new Set(command.replyStreamIds).size !== command.replyStreamIds.length) {
      context.addIssue({ code: "custom", path: ["replyStreamIds"], message: "Turn settlement requires a reply event with unique recipient streams, or null with an empty list." });
    }
  } else if (command.replyEventId !== undefined || command.replyStreamIds !== undefined) {
    context.addIssue({ code: "custom", path: ["replyStreamIds"], message: "Only turn settlement carries reply recipient streams." });
  }
});
export const clientPollRequestSchema = z.strictObject({
  state: clientStateSchema,
  acknowledgements: z.array(z.strictObject({ id: z.string().uuid(), result: clientActionResultSchema })).max(64),
});
export const clientPollResultSchema = z.strictObject({ commands: z.array(clientCommandSchema).max(64) });
export type ClientState = z.infer<typeof clientStateSchema>;
export type ClientCommand = z.infer<typeof clientCommandSchema>;
export type ClientActionResult = z.infer<typeof clientActionResultSchema>;
