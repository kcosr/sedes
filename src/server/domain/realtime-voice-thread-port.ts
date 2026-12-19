import type { RequestScope } from "../identity/identity-provider.js";

export type RealtimeVoiceDeliveryMode = "submit" | "steer" | "queue";

export type RealtimeVoiceTurnOutcome =
  | { readonly status: "completed"; readonly text: string }
  | { readonly status: "busy" | "cancelled" | "failed" | "interrupted" | "unconfirmed" | "not_sent" | "resolution_required" };

export type RealtimeVoiceToolAdmission =
  | { readonly status: "admitted"; readonly mode: RealtimeVoiceDeliveryMode }
  | { readonly status: "reply_tools_unavailable" }
  | Exclude<RealtimeVoiceTurnOutcome, { status: "completed" }>;

export type RealtimeVoiceToolDelivery = "pending" | "delivered" | "cancelled" | "not_sent" | "unconfirmed";

export interface RealtimeVoiceThread {
  checkTarget(scope: RequestScope, threadId: string): Promise<void>;
  submit(input: {
    scope: RequestScope;
    threadId: string;
    clientId: string;
    text: string;
    signal: AbortSignal;
    isCurrent: () => boolean;
    /** Checked up to admission. It cannot revoke an already delivered turn. */
    eligible?: () => boolean;
    onAdmitted: (mode: RealtimeVoiceDeliveryMode) => void;
  }): Promise<RealtimeVoiceTurnOutcome>;
}

export interface RealtimeVoiceToolThread {
  admit(input: {
    scope: RequestScope;
    threadId: string;
    clientId: string;
    requestId: string;
    text: string;
    signal: AbortSignal;
    isCurrent: () => boolean;
    eligible?: () => boolean;
  }): Promise<RealtimeVoiceToolAdmission>;
  readDelivery(scope: RequestScope, threadId: string, requestId: string): RealtimeVoiceToolDelivery;
}
