import type { ApplicationPreferences, RealtimeDelegationSpeech, RealtimeReplyMode } from "../../shared/protocol/application-preferences.js";
import type { RealtimeVoiceEndResponse, RealtimeVoiceHeartbeatResponse, RealtimeVoiceStatus } from "../../shared/protocol/realtime-voice.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { DomainError } from "./errors.js";
import { RealtimeVoiceConversation } from "./realtime-voice-conversation.js";
import type { RealtimeVoiceProvider, RealtimeVoiceProviderConnection } from "./realtime-voice-provider.js";
import type { RealtimeVoiceReplyTools } from "./realtime-voice-reply-tools-port.js";
import type { RealtimeVoiceThread, RealtimeVoiceToolThread } from "./realtime-voice-thread-port.js";
import { RealtimeVoiceToolConversation } from "./realtime-voice-tool-conversation.js";

const SETUP_MILLISECONDS = 25_000;
const CLIENT_LEASE_MILLISECONDS = 15_000;
const SERVER_LEASE_GRACE_MILLISECONDS = 1_000;
const INACTIVITY_REPLY_GRACE_MILLISECONDS = 120_000;
const INACTIVITY_END_RETENTION_MILLISECONDS = 60_000;

type TranscriptType = "session.input_transcript.delta" | "session.output_transcript.delta";

type StartCall = {
  readonly clientId: string;
  readonly deviceName: string;
  readonly callId: string;
  readonly threadId: string;
  readonly offerSdp: string;
};
type Lease = { leaseMilliseconds: number };
type StartAnswer = Lease & { answerSdp: string };
type AgentReplies = {
  readonly thread: RealtimeVoiceToolThread;
  readonly unavailableReason: (scope: RequestScope, threadId: string) => {
    readonly code: "realtime_reply_tools_unavailable" | "realtime_reply_runtime_unavailable";
    readonly message: string;
  } | null;
};
type Call = {
  readonly key: string;
  readonly scope: RequestScope;
  readonly clientId: string;
  readonly deviceName: string;
  readonly id: string;
  readonly threadId: string;
  readonly delegationSpeech: RealtimeDelegationSpeech;
  readonly replyMode: RealtimeReplyMode;
  readonly answerCasualQuestions: boolean;
  readonly acknowledgeHandoffs: boolean;
  readonly standbySeconds: number | null;
  readonly inactivityMilliseconds: number;
  readonly transcriptEnds: Partial<Record<TranscriptType, number>>;
  readonly lifetime: AbortController;
  phase: "connecting" | "active" | "ending";
  standby: boolean;
  deadline: number;
  lastLeaseDeadline: number;
  inactivityDeadline?: number;
  inactivityGraceUsed?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  preparation?: Promise<StartAnswer>;
  cleanup?: Promise<void>;
  untrack?: () => void;
  provider?: RealtimeVoiceProviderConnection;
  conversation?: RealtimeVoiceConversation | RealtimeVoiceToolConversation;
};

function scopeKey(scope: RequestScope): string {
  return JSON.stringify([scope.tenantId, scope.principalId]);
}

function ended(): DomainError {
  return new DomainError("not_found", "This Realtime call has ended or is unavailable.");
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancelled = () => reject(ended());
    signal.addEventListener("abort", cancelled, { once: true });
    if (signal.aborted) cancelled();
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancelled));
  });
}

/** Authority, signaling and delegation stay at the signed-in principal's Sedes server. */
export class RealtimeVoiceService implements RealtimeVoiceReplyTools {
  readonly #calls = new Map<string, Call>();
  readonly #inactivityEnds = new Map<string, {
    readonly callId: string;
    readonly clientId: string;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  #closed = false;

  constructor(private readonly input: {
    readonly provider?: RealtimeVoiceProvider;
    readonly thread: RealtimeVoiceThread;
    readonly agentReplies?: AgentReplies;
    readonly readPreferences: (scope: RequestScope) => Pick<ApplicationPreferences,
      "realtimeDelegationSpeech" | "realtimeReplyMode" | "realtimeAnswerCasualQuestions" | "realtimeHandoffAcknowledgment" |
      "realtimeInactivityMinutes" | "realtimeStandbyEnabled" | "realtimeStandbySeconds">;
    readonly trackOwner?: (clientId: string, onRevoked: () => void) => () => void;
  }) {}

  status(scope: RequestScope, clientId: string): RealtimeVoiceStatus {
    const call = this.#calls.get(scopeKey(scope));
    if (call) this.#expire(call);
    return {
      available: this.input.provider !== undefined && !this.#closed,
      call: call ? { phase: call.phase, standby: call.phase === "active" && call.standby,
        deviceName: call.deviceName, ownedByClient: clientId === call.clientId } : null,
    };
  }

  async start(scope: RequestScope, request: StartCall, requestSignal?: AbortSignal): Promise<StartAnswer> {
    const provider = this.input.provider;
    if (!provider || this.#closed) throw new DomainError("runtime_unavailable", "GPT-Live is unavailable on this Sedes server.");
    if (requestSignal?.aborted) throw ended();
    const key = scopeKey(scope);
    const existing = this.#calls.get(key);
    if (existing) {
      this.#expire(existing);
      throw new DomainError("conflict", `A Realtime call is in progress on ${existing.deviceName}.`);
    }
    // Reserve synchronously before thread validation or the first upstream request.
    const preferences = this.input.readPreferences(scope);
    const call: Call = {
      key, scope: { ...scope }, id: request.callId, clientId: request.clientId, threadId: request.threadId,
      deviceName: request.deviceName.trim().slice(0, 256) || "another device",
      delegationSpeech: preferences.realtimeDelegationSpeech,
      replyMode: preferences.realtimeReplyMode,
      answerCasualQuestions: preferences.realtimeAnswerCasualQuestions,
      acknowledgeHandoffs: preferences.realtimeReplyMode === "agent_tool" && preferences.realtimeHandoffAcknowledgment,
      standbySeconds: preferences.realtimeStandbyEnabled ? preferences.realtimeStandbySeconds : null,
      inactivityMilliseconds: preferences.realtimeInactivityMinutes * 60_000, transcriptEnds: {},
      phase: "connecting", standby: false, deadline: performance.now() + SETUP_MILLISECONDS,
      lastLeaseDeadline: 0, lifetime: new AbortController(),
    };
    const priorEnd = this.#inactivityEnds.get(key);
    if (priorEnd?.callId === call.id) {
      clearTimeout(priorEnd.timer);
      this.#inactivityEnds.delete(key);
    }
    this.#calls.set(key, call);
    this.#arm(call);
    const preparation = Promise.resolve().then(() => this.#prepare(call, request.offerSdp, provider));
    call.preparation = preparation;
    const cancel = () => { void this.#beginEnd(call); };
    requestSignal?.addEventListener("abort", cancel, { once: true });
    try {
      call.untrack = this.input.trackOwner?.(call.clientId, cancel);
      const answer = await untilAborted(preparation, call.lifetime.signal);
      if (call.lifetime.signal.aborted) throw ended();
      return answer;
    } catch (error) {
      void this.#beginEnd(call);
      if (error instanceof DomainError) throw error;
      throw new DomainError("runtime_unavailable", "Could not start the GPT-Live call.", true);
    } finally {
      requestSignal?.removeEventListener("abort", cancel);
    }
  }

  heartbeat(scope: RequestScope, clientId: string, callId: string, mediaConnected: boolean): RealtimeVoiceHeartbeatResponse {
    const call = this.#calls.get(scopeKey(scope));
    if (!call || call.id !== callId || call.clientId !== clientId || call.phase === "ending" || this.#expire(call) || !call.provider) throw ended();
    if (mediaConnected) {
      if (call.replyMode === "agent_tool") {
        try {
          this.#requireReplyTools(call);
        } catch (error) {
          void this.#beginEnd(call);
          throw error;
        }
      }
      if (call.phase === "connecting") {
        call.phase = "active";
        call.inactivityDeadline = performance.now() + call.inactivityMilliseconds;
      }
      return { ...this.#grantLease(call), standby: call.standby };
    }
    if (call.phase === "active") {
      void this.#beginEnd(call);
      throw ended();
    }
    // A device waiting for ICE never extends the initial media deadline.
    const leaseMilliseconds = Math.min(CLIENT_LEASE_MILLISECONDS,
      Math.floor(call.deadline - SERVER_LEASE_GRACE_MILLISECONDS - performance.now()));
    if (leaseMilliseconds <= 0) throw ended();
    return { leaseMilliseconds, standby: false };
  }

  end(scope: RequestScope, clientId: string, callId: string): RealtimeVoiceEndResponse {
    const key = scopeKey(scope);
    const call = this.#calls.get(key);
    if (call?.id === callId) {
      if (call.clientId !== clientId) throw ended();
      void this.#beginEnd(call);
    }
    const inactivityEnd = this.#inactivityEnds.get(key);
    return { endedForInactivity: inactivityEnd?.callId === callId && inactivityEnd.clientId === clientId };
  }

  listPendingVoiceRequests(scope: RequestScope, threadId: string) {
    return this.#activeToolConversation(scope, threadId)?.listPending() ?? { requests: [] };
  }

  async submitVoiceResult(scope: RequestScope, threadId: string, requestIds: readonly string[], text: string, signal?: AbortSignal) {
    const conversation = this.#activeToolConversation(scope, threadId);
    if (!conversation) throw ended();
    return conversation.submitResult(requestIds, text, signal);
  }

  #activeToolConversation(scope: RequestScope, threadId: string): RealtimeVoiceToolConversation | undefined {
    const call = this.#calls.get(scopeKey(scope));
    if (!call || call.threadId !== threadId || call.phase !== "active" ||
        !(call.conversation instanceof RealtimeVoiceToolConversation) || this.#expire(call)) return undefined;
    if (this.input.agentReplies?.unavailableReason(call.scope, call.threadId)) return undefined;
    return call.conversation;
  }

  #requireReplyTools(call: Call): AgentReplies {
    const replies = this.input.agentReplies;
    if (!replies) throw new DomainError("realtime_reply_runtime_unavailable", "Agent tool replies are unavailable on this server.");
    const reason = replies.unavailableReason(call.scope, call.threadId);
    if (reason) throw new DomainError(reason.code, reason.message);
    return replies;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const { timer } of this.#inactivityEnds.values()) clearTimeout(timer);
    this.#inactivityEnds.clear();
    await Promise.all([...this.#calls.values()].map(call => this.#beginEnd(call)));
  }

  async #prepare(call: Call, offerSdp: string, provider: RealtimeVoiceProvider): Promise<StartAnswer> {
    const signal = call.lifetime.signal;
    signal.throwIfAborted();
    await untilAborted(this.input.thread.checkTarget(call.scope, call.threadId), signal);
    if (this.#expire(call)) throw ended();
    signal.throwIfAborted();
    const replyTools = call.replyMode === "agent_tool" ? this.#requireReplyTools(call) : undefined;
    const upstream = await provider.start({
      offerSdp, replyMode: call.replyMode, answerCasualQuestions: call.answerCasualQuestions, acknowledgeHandoffs: call.acknowledgeHandoffs,
      standbySeconds: call.standbySeconds, signal,
      onEvent: event => {
        if (this.#expire(call)) return;
        if (event.type === "session.paused" || event.type === "session.resumed") {
          call.standby = event.type === "session.paused";
          return;
        }
        if (call.phase !== "active") return;
        this.#observeTranscript(call, event);
        call.conversation?.receive(event);
      },
      onDisconnect: () => { void this.#beginEnd(call); },
    });
    call.provider = upstream;
    if (this.#expire(call)) throw ended();
    signal.throwIfAborted();
    const isCurrent = () => call.phase === "active" && !this.#expire(call);
    const shared = {
      signal,
      delegationSpeech: call.delegationSpeech,
      send: (event: Readonly<Record<string, unknown>>) => {
        if (isCurrent()) upstream.send(event);
        else if (replyTools) throw ended();
      },
      disconnect: () => { void this.#beginEnd(call); },
    };
    const target = { scope: call.scope, threadId: call.threadId, clientId: call.clientId, signal, isCurrent };
    if (replyTools) {
      this.#requireReplyTools(call);
      call.conversation = new RealtimeVoiceToolConversation({
        ...shared,
        acknowledgeHandoffs: call.acknowledgeHandoffs,
        canSubmitResult: () => isCurrent() && !replyTools.unavailableReason(call.scope, call.threadId),
        admit: async (requestId, text) => {
          if (!isCurrent()) throw ended();
          if (replyTools.unavailableReason(call.scope, call.threadId)) return { status: "reply_tools_unavailable" };
          return replyTools.thread.admit({ ...target, requestId, text });
        },
        readDelivery: requestId => replyTools.thread.readDelivery(call.scope, call.threadId, requestId),
      });
    } else {
      call.conversation = new RealtimeVoiceConversation({
        ...shared,
        submit: (text, onAdmitted) => {
          if (!isCurrent()) throw ended();
          return this.input.thread.submit({ ...target, text, onAdmitted });
        },
      });
    }
    return { answerSdp: upstream.answerSdp, ...this.#grantLease(call) };
  }

  #observeTranscript(call: Call, event: Record<string, unknown>): void {
    const { type, delta, start_ms: startMs, end_ms: endMs } = event;
    if ((type !== "session.input_transcript.delta" && type !== "session.output_transcript.delta") ||
      typeof delta !== "string" || !delta.trim()) return;
    // Transcription also confirms activity if a resume event was missed.
    call.standby = false;
    if (typeof startMs !== "number" || !Number.isSafeInteger(startMs) || startMs < 0 ||
      typeof endMs !== "number" || !Number.isSafeInteger(endMs) || endMs <= startMs ||
      endMs <= (call.transcriptEnds[type] ?? 0)) return;
    call.transcriptEnds[type] = endMs;
    call.conversation?.observeFreshTranscript();
    call.inactivityDeadline = performance.now() + call.inactivityMilliseconds;
    call.inactivityGraceUsed = false;
    this.#arm(call);
  }

  #grantLease(call: Call): Lease {
    const deadline = performance.now() + CLIENT_LEASE_MILLISECONDS + SERVER_LEASE_GRACE_MILLISECONDS;
    call.deadline = deadline;
    call.lastLeaseDeadline = deadline;
    this.#arm(call);
    return { leaseMilliseconds: CLIENT_LEASE_MILLISECONDS };
  }

  #arm(call: Call): void {
    clearTimeout(call.timer);
    const deadline = Math.min(call.deadline, call.inactivityDeadline ?? call.deadline);
    call.timer = setTimeout(() => {
      if (!this.#expire(call)) this.#arm(call);
    }, Math.ceil(deadline - performance.now()));
    call.timer.unref();
  }

  #expire(call: Call): boolean {
    if (call.phase === "ending") return true;
    const now = performance.now();
    if (now < call.deadline) {
      const inactivityDeadline = call.inactivityDeadline;
      if (inactivityDeadline === undefined || now < inactivityDeadline) return false;
      if (!call.inactivityGraceUsed && call.conversation?.awaitingReply && now < inactivityDeadline + INACTIVITY_REPLY_GRACE_MILLISECONDS) {
        call.inactivityGraceUsed = true;
        call.inactivityDeadline = inactivityDeadline + INACTIVITY_REPLY_GRACE_MILLISECONDS;
        return false;
      }
      this.#rememberInactivityEnd(call);
    }
    void this.#beginEnd(call);
    return true;
  }

  #rememberInactivityEnd(call: Call): void {
    // Either device's media can close before it observes the failed heartbeat.
    // Keep the reason available to the owning client's idempotent End request.
    const { key, id, clientId } = call;
    clearTimeout(this.#inactivityEnds.get(key)?.timer);
    const timer = setTimeout(() => this.#inactivityEnds.delete(key), INACTIVITY_END_RETENTION_MILLISECONDS);
    timer.unref();
    this.#inactivityEnds.set(key, { callId: id, clientId, timer });
  }

  #beginEnd(call: Call): Promise<void> {
    if (call.cleanup) return call.cleanup;
    if (this.#calls.get(call.key) !== call) return Promise.resolve();
    call.phase = "ending";
    clearTimeout(call.timer);
    call.cleanup = this.#drain(call);
    call.lifetime.abort();
    call.conversation?.close();
    return call.cleanup;
  }

  async #drain(call: Call): Promise<void> {
    try {
      // If End raced the create response, wait for provider setup to recover the
      // remote handle. Its bounded cleanup also handles HTTP setup failure.
      await call.preparation?.catch(() => undefined);
      const confirmed = await call.provider?.close().catch(() => false);
      const remaining = call.lastLeaseDeadline - performance.now();
      if (!confirmed && remaining > 0) await new Promise<void>(resolve => setTimeout(resolve, Math.ceil(remaining)));
    } finally {
      call.untrack?.();
      if (this.#calls.get(call.key) === call) this.#calls.delete(call.key);
    }
  }
}
