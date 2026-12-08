import type { RequestScope } from "../identity/identity-provider.js";

export const REALTIME_VOICE_REPLY_TOOL_IDS = ["voice.list_pending", "voice.submit_result"] as const;
export const MAX_PENDING_VOICE_REQUESTS = 8;
export const MAX_VOICE_REQUEST_ID_LENGTH = 128;
export const MAX_VOICE_REQUEST_TEXT_LENGTH = 4_000;
export const MAX_VOICE_RESULT_TEXT_LENGTH = 16_384;

export type RealtimeVoiceUpdateResult =
  | { status: "accepted" }
  | { status: "noop"; reason: "no_call" | "not_ready" };

export interface RealtimeVoiceReplyTools {
  listPendingVoiceRequests(
    scope: RequestScope,
    threadId: string,
  ): { requests: Array<{ requestId: string; text: string }> };
  submitVoiceResult(
    scope: RequestScope,
    threadId: string,
    requestIds: readonly string[],
    text: string,
    signal?: AbortSignal,
  ): Promise<{ status: "submitted" }>;
  sendVoiceUpdate(
    scope: RequestScope,
    text: string,
    signal: AbortSignal,
  ): Promise<RealtimeVoiceUpdateResult>;
}
