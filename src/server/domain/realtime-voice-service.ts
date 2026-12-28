import type {
  ApplicationPreferences, RealtimeCallStartup, RealtimeCallVoice, RealtimeConversationalTone, RealtimeDelegationSpeech, RealtimeReplyMode,
  RealtimeResponsesModel, RealtimeResponsesReasoningEffort, RealtimeSpeechEagerness,
} from "../../shared/protocol/application-preferences.js";
import type {
  RealtimeVoiceCameraChange, RealtimeVoiceEndReason, RealtimeVoiceEndResponse, RealtimeVoiceHeartbeatResponse,
  RealtimeVoiceStatus, RealtimeVoiceTarget,
} from "../../shared/protocol/realtime-voice.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { DomainError } from "./errors.js";
import { cameraAccepted, cameraOffer, RealtimeVoiceCamera } from "./realtime-voice-camera.js";
import { RealtimeVoiceConversation } from "./realtime-voice-conversation.js";
import { createRealtimeVoiceNotice, type RealtimeVoiceProvider, type RealtimeVoiceProviderConnection } from "./realtime-voice-provider.js";
import { RealtimeVoiceRelay } from "./realtime-voice-relay.js";
import { MAX_VOICE_RESULT_TEXT_LENGTH, type RealtimeVoiceReplyTools, type RealtimeVoiceUpdateResult } from "./realtime-voice-reply-tools-port.js";
import { fitsRealtimeCommentary } from "./realtime-voice-result.js";
import type { RealtimeVoiceThread, RealtimeVoiceToolThread } from "./realtime-voice-thread-port.js";
import { RealtimeVoiceToolConversation } from "./realtime-voice-tool-conversation.js";

const SETUP_MILLISECONDS = 25_000;
const CLIENT_LEASE_MILLISECONDS = 15_000;
const SERVER_LEASE_GRACE_MILLISECONDS = 1_000;
const INACTIVITY_REPLY_GRACE_MILLISECONDS = 120_000;
const END_REASON_RETENTION_MILLISECONDS = 60_000;

type TranscriptType = "session.input_transcript.delta" | "session.output_transcript.delta";

type StartCall = {
  readonly clientId: string;
  readonly platform: "android" | "electron" | "browser";
  readonly deviceName: string;
  readonly callId: string;
  readonly target: RealtimeVoiceTarget;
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
type ThreadTarget = {
  readonly kind: "thread";
  readonly threadId: string;
  readonly delegationSpeech: RealtimeDelegationSpeech;
  readonly replyMode: RealtimeReplyMode;
  readonly answerCasualQuestions: boolean;
  readonly acknowledgeHandoffs: boolean;
  readonly relay?: Pick<ResponsesTarget, "model" | "reasoningEffort">;
};
type ResponsesTarget = {
  readonly kind: "responses";
  readonly model: RealtimeResponsesModel;
  readonly reasoningEffort: RealtimeResponsesReasoningEffort | null;
};
type Call = {
  readonly key: string;
  readonly scope: RequestScope;
  readonly clientId: string;
  readonly deviceName: string;
  readonly id: string;
  readonly target: ThreadTarget | ResponsesTarget;
  readonly speechEagerness: RealtimeSpeechEagerness;
  readonly callStartup: RealtimeCallStartup;
  readonly callVoice: RealtimeCallVoice;
  readonly conversationalTone: RealtimeConversationalTone;
  readonly standbySeconds: number | null;
  readonly inactivityMilliseconds: number;
  readonly transcriptEnds: Partial<Record<TranscriptType, number>>;
  readonly lifetime: AbortController;
  phase: "connecting" | "active" | "ending";
  standby: boolean;
  inference: "waiting_for_speech" | "active" | "paused";
  deadline: number;
  lastLeaseDeadline: number;
  inactivityDeadline?: number;
  inactivityGraceUsed?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  preparation?: Promise<StartAnswer>;
  cleanup?: Promise<void>;
  untrack?: () => void;
  provider?: RealtimeVoiceProviderConnection;
  camera?: RealtimeVoiceCamera;
  conversation?: RealtimeVoiceConversation | RealtimeVoiceToolConversation;
  relay?: RealtimeVoiceRelay;
};

function scopeKey(scope: RequestScope): string {
  return JSON.stringify([scope.tenantId, scope.principalId]);
}

function ended(): DomainError {
  return new DomainError("not_found", "This Realtime call has ended or is unavailable.");
}

function responsesUnavailable(): DomainError {
  return new DomainError("realtime_responses_unavailable",
    "The selected GPT model or its tools are unavailable. Check the server’s OpenAI project access or choose another model.");
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancelled = () => reject(ended());
    signal.addEventListener("abort", cancelled, { once: true });
    if (signal.aborted) cancelled();
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancelled));
  });
}

/** Owns the signed-in principal's call, signaling, and any delegation to a Sedes thread. */
export class RealtimeVoiceService implements RealtimeVoiceReplyTools {
  readonly #calls = new Map<string, Call>();
  readonly #callEnds = new Map<string, {
    readonly callId: string;
    readonly clientId: string;
    readonly reason: RealtimeVoiceEndReason;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  #closed = false;

  constructor(private readonly input: {
    readonly provider?: RealtimeVoiceProvider;
    readonly thread: RealtimeVoiceThread;
    readonly agentReplies?: AgentReplies;
    readonly readPreferences: (scope: RequestScope) => Pick<ApplicationPreferences,
      "realtimeDelegationSpeech" | "realtimeReplyMode" | "realtimeAnswerCasualQuestions" | "realtimeHandoffAcknowledgment" |
      "realtimeResponsesModel" | "realtimeResponsesReasoningEffort" | "realtimeInactivityMinutes" |
      "realtimeSpeechEagerness" | "realtimeCallStartup" | "realtimeCallVoice" | "realtimeConversationalTone" |
      "realtimeStandbyEnabled" | "realtimeStandbySeconds">;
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
    const waitForSpeech = preferences.realtimeCallStartup === "speech";
    const responses = { model: preferences.realtimeResponsesModel, reasoningEffort: preferences.realtimeResponsesReasoningEffort };
    const call: Call = {
      key, scope: { ...scope }, id: request.callId, clientId: request.clientId,
      deviceName: request.deviceName.trim().slice(0, 256) || "another device",
      target: request.target.kind === "thread" ? {
        kind: "thread", threadId: request.target.threadId,
        relay: preferences.realtimeDelegationSpeech === "intelligent" ? responses : undefined,
        delegationSpeech: preferences.realtimeDelegationSpeech,
        replyMode: preferences.realtimeReplyMode,
        answerCasualQuestions: preferences.realtimeAnswerCasualQuestions,
        acknowledgeHandoffs: preferences.realtimeReplyMode === "agent_tool" && preferences.realtimeHandoffAcknowledgment,
      } : { kind: "responses", ...responses },
      speechEagerness: preferences.realtimeSpeechEagerness,
      callStartup: preferences.realtimeCallStartup,
      callVoice: preferences.realtimeCallVoice,
      conversationalTone: preferences.realtimeConversationalTone,
      standbySeconds: waitForSpeech && preferences.realtimeStandbyEnabled ? preferences.realtimeStandbySeconds : null,
      inactivityMilliseconds: preferences.realtimeInactivityMinutes * 60_000, transcriptEnds: {},
      phase: "connecting", standby: false, inference: waitForSpeech ? "waiting_for_speech" : "active",
      deadline: performance.now() + SETUP_MILLISECONDS,
      lastLeaseDeadline: 0, lifetime: new AbortController(),
    };
    const priorEnd = this.#callEnds.get(key);
    if (priorEnd?.callId === call.id) {
      clearTimeout(priorEnd.timer);
      this.#callEnds.delete(key);
    }
    this.#calls.set(key, call);
    this.#arm(call);
    const preparation = Promise.resolve().then(() => this.#prepare(call, request, provider));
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
      if (this.#endReason(key, call.clientId, call.id) === "responses_unavailable") throw responsesUnavailable();
      if (error instanceof DomainError) throw error;
      throw new DomainError("runtime_unavailable", "Could not start the GPT-Live call.", true);
    } finally {
      requestSignal?.removeEventListener("abort", cancel);
    }
  }

  heartbeat(scope: RequestScope, clientId: string, callId: string, mediaConnected: boolean): RealtimeVoiceHeartbeatResponse {
    const key = scopeKey(scope);
    const call = this.#calls.get(key);
    if (!call || call.id !== callId || call.clientId !== clientId || call.phase === "ending" || this.#expire(call) || !call.provider) {
      if (this.#endReason(key, clientId, callId) === "responses_unavailable") throw responsesUnavailable();
      throw ended();
    }
    if (mediaConnected) {
      if (call.target.kind === "thread" && call.target.replyMode === "agent_tool") {
        try {
          this.#requireReplyTools(call.scope, call.target.threadId);
        } catch (error) {
          void this.#beginEnd(call);
          throw error;
        }
      }
      if (call.phase === "connecting") {
        call.phase = "active";
        call.inactivityDeadline = performance.now() + call.inactivityMilliseconds;
      }
      return { ...this.#grantLease(call), standby: call.standby,
        ...(call.camera && { camera: call.camera.heartbeat(call.inference === "active") }) };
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

  async camera(scope: RequestScope, clientId: string, callId: string, change: RealtimeVoiceCameraChange): Promise<void> {
    const call = this.#calls.get(scopeKey(scope));
    if (!call || call.id !== callId || call.clientId !== clientId || this.#expire(call)) throw ended();
    if (!call.camera || call.phase !== "active") throw new DomainError("conflict", "This call has no active camera sender.");
    await call.camera.change(change, call.inference === "active", () => call.conversation?.enableCameraGuard());
    // A receipt can arrive after hangup, owner revocation or lease expiry.
    if (this.#expire(call)) throw ended();
  }

  end(scope: RequestScope, clientId: string, callId: string): RealtimeVoiceEndResponse {
    const key = scopeKey(scope);
    const call = this.#calls.get(key);
    if (call?.id === callId) {
      if (call.clientId !== clientId) throw ended();
      void this.#beginEnd(call);
    }
    return { reason: this.#endReason(key, clientId, callId) };
  }

  listPendingVoiceRequests(scope: RequestScope, threadId: string) {
    return this.#activeToolConversation(scope, threadId)?.listPending() ?? { requests: [] };
  }

  async submitVoiceResult(scope: RequestScope, threadId: string, requestIds: readonly string[], text: string, signal?: AbortSignal) {
    const conversation = this.#activeToolConversation(scope, threadId);
    if (!conversation) throw ended();
    return conversation.submitResult(requestIds, text, signal);
  }

  async sendVoiceUpdate(scope: RequestScope, text: string, signal: AbortSignal): Promise<RealtimeVoiceUpdateResult> {
    signal.throwIfAborted();
    if (!text.trim() || text.length > MAX_VOICE_RESULT_TEXT_LENGTH) {
      throw new DomainError("bad_request", "Supply a brief, nonblank voice update.");
    }
    const key = scopeKey(scope);
    const call = this.#calls.get(key);
    if (!call || call.target.kind !== "thread" || this.#expire(call)) return { status: "noop", reason: "no_call" };
    const provider = call.provider;
    if (!provider || call.phase !== "active" || call.inference !== "active") return { status: "noop", reason: "not_ready" };

    const notice = createRealtimeVoiceNotice(text);
    const fits = await fitsRealtimeCommentary(notice.context);
    signal.throwIfAborted();
    // Tokenization can yield while the original call pauses or ends.
    if (this.#calls.get(key) !== call || this.#expire(call)) return { status: "noop", reason: "no_call" };
    if (call.inference !== "active") return { status: "noop", reason: "not_ready" };
    if (!fits) throw new DomainError("bad_request", "Keep the voice update within 500 tokens including its Sedes label.");

    switch (await provider.appendNotice(notice, AbortSignal.any([signal, call.lifetime.signal]),
      () => this.#calls.get(key) === call && !this.#expire(call) && call.inference === "active",
    )) {
      case "accepted": return { status: "accepted" };
      case "rejected": throw new DomainError("runtime_unavailable", "GPT-Live rejected the voice update.");
      case "unavailable": throw new DomainError("runtime_unavailable", "Could not ask GPT-Live to speak the voice update.");
      case "uncertain": throw new DomainError("operation_outcome_uncertain", "GPT-Live may have received the request to speak the update. Avoid repeating it automatically.");
    }
  }

  #activeToolConversation(scope: RequestScope, threadId: string): RealtimeVoiceToolConversation | undefined {
    const call = this.#calls.get(scopeKey(scope));
    if (!call || call.target.kind !== "thread" || call.target.threadId !== threadId || call.phase !== "active" ||
        !(call.conversation instanceof RealtimeVoiceToolConversation) || this.#expire(call)) return undefined;
    if (this.input.agentReplies?.unavailableReason(call.scope, threadId)) return undefined;
    return call.conversation;
  }

  #requireReplyTools(scope: RequestScope, threadId: string): AgentReplies {
    const replies = this.input.agentReplies;
    if (!replies) throw new DomainError("realtime_reply_runtime_unavailable", "Agent tool replies are unavailable on this server.");
    const reason = replies.unavailableReason(scope, threadId);
    if (reason) throw new DomainError(reason.code, reason.message);
    return replies;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const { timer } of this.#callEnds.values()) clearTimeout(timer);
    this.#callEnds.clear();
    await Promise.all([...this.#calls.values()].map(call => this.#beginEnd(call)));
  }

  async #prepare(call: Call, request: StartCall, provider: RealtimeVoiceProvider): Promise<StartAnswer> {
    const { target, lifetime: { signal } } = call;
    signal.throwIfAborted();
    const { offerSdp } = request;
    const model = target.kind === "responses" ? target.model : target.relay?.model;
    const video = cameraOffer(offerSdp, request.platform === "android", model);
    if (target.kind === "thread") await untilAborted(this.input.thread.checkTarget(call.scope, target.threadId), signal);
    if (this.#expire(call)) throw ended();
    signal.throwIfAborted();
    const replyTools = target.kind === "thread" && target.replyMode === "agent_tool"
      ? this.#requireReplyTools(call.scope, target.threadId) : undefined;
    const upstream = await provider.start({
      offerSdp,
      ...(video && { video: true }),
      delegation: target.kind === "thread" ? {
        ...(target.relay ? { type: "relay" as const, ...target.relay } : { type: "client" as const }),
        replyMode: target.replyMode, answerCasualQuestions: target.answerCasualQuestions,
        acknowledgeHandoffs: target.acknowledgeHandoffs,
      } : { type: "responses", model: target.model, reasoningEffort: target.reasoningEffort },
      speechEagerness: call.speechEagerness,
      callStartup: call.callStartup,
      callVoice: call.callVoice,
      conversationalTone: call.conversationalTone,
      standbySeconds: call.standbySeconds, signal,
      onEvent: event => {
        if (this.#expire(call)) return;
        if (event.type === "session.paused" || event.type === "session.resumed") {
          const paused = event.type === "session.paused";
          call.relay?.setPaused(paused);
          if (paused) {
            if (!call.standby) call.camera?.pause();
            call.inference = "paused";
          } else this.#wake(call);
          call.standby = paused;
          return;
        }
        if (call.phase !== "active") return;
        this.#observeTranscript(call, event);
        if (call.relay) call.relay.receive(event);
        else call.conversation?.receive(event);
      },
      onDisconnect: reason => {
        if (model && reason === "responses_validation_failed" && call.phase !== "ending") {
          this.#rememberEnd(call, "responses_unavailable");
        }
        void this.#beginEnd(call);
      },
    });
    call.provider = upstream;
    if (this.#expire(call)) throw ended();
    signal.throwIfAborted();
    if (video && cameraAccepted(video, upstream.answerSdp)) call.camera = new RealtimeVoiceCamera(upstream, signal);
    if (target.kind === "thread") this.#attachThreadConversation(call, target, upstream, replyTools);
    return { answerSdp: upstream.answerSdp, ...this.#grantLease(call) };
  }

  #attachThreadConversation(
    call: Call, thread: ThreadTarget, upstream: RealtimeVoiceProviderConnection, replyTools?: AgentReplies,
  ): void {
    const signal = call.lifetime.signal;
    const isCurrent = () => call.phase === "active" && !this.#expire(call);
    const shared = {
      signal,
      cameraCapable: !!call.camera,
      delegationSpeech: thread.delegationSpeech,
      send: (event: Readonly<Record<string, unknown>>) => {
        // Responses accepts only session-wide commentary and thinking updates.
        if (isCurrent()) upstream.send(thread.relay ? { ...event, delegation_id: null } : event);
        else if (replyTools) throw ended();
      },
      disconnect: () => { void this.#beginEnd(call); },
    };
    const target = { scope: call.scope, threadId: thread.threadId, clientId: call.clientId, signal, isCurrent };
    if (replyTools) {
      this.#requireReplyTools(call.scope, thread.threadId);
      call.conversation = new RealtimeVoiceToolConversation({
        ...shared,
        acknowledgeHandoffs: thread.acknowledgeHandoffs,
        canSubmitResult: () => isCurrent() && !replyTools.unavailableReason(call.scope, thread.threadId),
        admit: async (requestId, text, eligible) => {
          if (!isCurrent()) throw ended();
          if (replyTools.unavailableReason(call.scope, thread.threadId)) return { status: "reply_tools_unavailable" };
          return replyTools.thread.admit({ ...target, requestId, text, eligible });
        },
        readDelivery: requestId => replyTools.thread.readDelivery(call.scope, thread.threadId, requestId),
      });
    } else {
      call.conversation = new RealtimeVoiceConversation({
        ...shared,
        submit: (text, onAdmitted, eligible) => {
          if (!isCurrent()) throw ended();
          return this.input.thread.submit({ ...target, text, onAdmitted, eligible });
        },
      });
    }
    if (thread.relay) {
      const conversation = call.conversation;
      call.relay = new RealtimeVoiceRelay({
        acknowledgeHandoffs: thread.acknowledgeHandoffs,
        isCurrent, disconnect: shared.disconnect,
        send: event => upstream.send(event),
        handoff: request => conversation.handoff(request),
      });
    }
  }

  #wake(call: Call): void {
    if (call.inference === "active") return;
    call.inference = "active";
    call.camera?.resume();
  }

  #observeTranscript(call: Call, event: Record<string, unknown>): void {
    const { type, delta, start_ms: startMs, end_ms: endMs } = event;
    if ((type !== "session.input_transcript.delta" && type !== "session.output_transcript.delta") ||
      typeof delta !== "string" || !delta.trim()) return;
    if (typeof startMs !== "number" || !Number.isSafeInteger(startMs) || startMs < 0 ||
      typeof endMs !== "number" || !Number.isSafeInteger(endMs) || endMs <= startMs ||
      endMs <= (call.transcriptEnds[type] ?? 0)) return;
    call.transcriptEnds[type] = endMs;
    // Transcription also confirms activity if a resume event was missed.
    call.standby = false;
    // A validated first transcript can confirm the initial wake. After an
    // explicit pause, late transcript fragments can't confirm a new wake.
    if (call.inference === "waiting_for_speech") this.#wake(call);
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
      if (!call.inactivityGraceUsed && (call.conversation?.awaitingReply || call.relay?.pending) &&
          now < inactivityDeadline + INACTIVITY_REPLY_GRACE_MILLISECONDS) {
        call.inactivityGraceUsed = true;
        call.inactivityDeadline = inactivityDeadline + INACTIVITY_REPLY_GRACE_MILLISECONDS;
        return false;
      }
      this.#rememberEnd(call, "inactivity");
    }
    void this.#beginEnd(call);
    return true;
  }

  #rememberEnd(call: Call, reason: RealtimeVoiceEndReason): void {
    // Media can close before the client sees a heartbeat failure.
    // Keep the reason available to the owning client's idempotent End request.
    const { key, id, clientId } = call;
    clearTimeout(this.#callEnds.get(key)?.timer);
    const timer = setTimeout(() => this.#callEnds.delete(key), END_REASON_RETENTION_MILLISECONDS);
    timer.unref();
    this.#callEnds.set(key, { callId: id, clientId, reason, timer });
  }

  #endReason(key: string, clientId: string, callId: string): RealtimeVoiceEndReason | null {
    const callEnd = this.#callEnds.get(key);
    return callEnd?.callId === callId && callEnd.clientId === clientId ? callEnd.reason : null;
  }

  #beginEnd(call: Call): Promise<void> {
    if (call.cleanup) return call.cleanup;
    if (this.#calls.get(call.key) !== call) return Promise.resolve();
    call.phase = "ending";
    clearTimeout(call.timer);
    call.cleanup = this.#drain(call);
    call.lifetime.abort();
    call.relay?.close();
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
