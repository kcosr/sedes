import type { RequestScope } from "../identity/identity-provider.js";

export type RealtimeVoiceDeliveryMode = "submit" | "steer" | "queue";

export type RealtimeVoiceTurnOutcome =
  | { readonly status: "completed"; readonly text: string }
  | { readonly status: "busy" | "cancelled" | "failed" | "interrupted" | "unconfirmed" | "not_sent" | "resolution_required" };

export interface RealtimeVoiceThread {
  checkTarget(scope: RequestScope, threadId: string): Promise<void>;
  submit(input: {
    scope: RequestScope;
    threadId: string;
    clientId: string;
    text: string;
    signal: AbortSignal;
    isCurrent: () => boolean;
    onAdmitted: (mode: RealtimeVoiceDeliveryMode) => void;
  }): Promise<RealtimeVoiceTurnOutcome>;
}
