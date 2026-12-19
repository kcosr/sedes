import { randomUUID } from "node:crypto";
import type { RealtimeDelegationSpeech } from "../../shared/protocol/application-preferences.js";
import type { RealtimeVoiceDeliveryMode, RealtimeVoiceTurnOutcome } from "./realtime-voice-thread-port.js";

import { boundedRealtimeReply } from "./realtime-voice-result.js";
import {
  CameraSpeechGuard,
  MAX_DELEGATIONS,
  MAX_FRAGMENTS,
  MAX_RETAINED_SPEECH_LENGTH,
  TRANSCRIPT_WAIT_MS,
  callerSpeechAt,
  isCloseContinuation,
  matchRealtimeSpeech,
  readRealtimeDelegation,
  readTranscriptFragment,
  transcriptWait,
  type Delegation,
  type Fragment,
  type Utterance,
} from "./realtime-voice-transcript.js";

const PROGRESS_NOTICE_MS = 20_000;

type DeclinedSpeech = {
  readonly startMs: number;
  readonly offsetMs: number;
  readonly deadline: number;
  readonly preceding: Delegation | undefined;
  endMs: number;
};

async function replyText(outcome: RealtimeVoiceTurnOutcome, admitted: boolean): Promise<string> {
  switch (outcome.status) {
    case "completed": return outcome.text.trim()
      ? boundedRealtimeReply(outcome.text)
      : "The thread finished without a spoken reply.";
    case "busy": return "Your default thread is busy, so this request wasn't sent. Please repeat it in a moment.";
    case "not_sent": return "I couldn't send that request. Check that your default thread is available, then repeat it.";
    case "resolution_required": return "I couldn't send that request. Open your default thread and resolve the pending input, then repeat it.";
    case "cancelled": return "The request was cancelled in your default thread.";
    case "interrupted": return "The thread was interrupted. You can check it for details.";
    case "unconfirmed": return admitted
      ? "The default thread received the request, and I could not confirm its reply. Open the thread to check its status."
      : "I could not confirm what happened to that request. Please check the thread before trying again.";
    case "failed": return "The thread could not complete that request. Please check the thread for details.";
  }
}

/** Match each delegation to fresh user speech on the call timeline. */
export class RealtimeVoiceConversation {
  readonly #cameraGuard = new CameraSpeechGuard();
  readonly #fragments = new Map<string, Fragment>();
  readonly #fragmentIds = new Set<string>();
  readonly #delegationIds = new Set<string>();
  #handledThrough = 0;
  #evictedThrough = 0;
  #declinedThrough = 0;
  #declinedSpeech: DeclinedSpeech | undefined;
  #overlappingThrough = 0;
  #retainedSpeechLength = 0;
  #pending: Delegation | undefined;
  #working: Delegation | undefined;
  #awaitingThreadReply = false;
  #awaitingReplySpeech = false;
  #settleTimer: ReturnType<typeof setTimeout> | undefined;
  #progressTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly input: {
    readonly signal: AbortSignal;
    readonly cameraCapable?: boolean;
    readonly delegationSpeech: RealtimeDelegationSpeech;
    readonly submit: (text: string, onAdmitted: (mode: RealtimeVoiceDeliveryMode) => void) => Promise<RealtimeVoiceTurnOutcome>;
    readonly send: (event: Readonly<Record<string, unknown>>) => void;
    readonly disconnect: () => void;
  }) {}

  get #allSpeech(): boolean {
    return this.input.delegationSpeech === "all_since_last_delegation";
  }

  get awaitingReply(): boolean { return this.#awaitingThreadReply || this.#awaitingReplySpeech; }

  observeFreshTranscript(): void { this.#awaitingReplySpeech = false; }

  enableCameraGuard(): void { this.#cameraGuard.enabled = true; }

  receive(event: Record<string, unknown>): void {
    if (this.input.signal.aborted) return;
    if (event.type === "session.delegation.created") {
      this.#receiveDelegation(event);
    } else if (event.type === "session.input_transcript.delta" ||
        (event.type === "session.output_transcript.delta" && (!this.#allSpeech || this.input.cameraCapable))) {
      this.#receiveFragment(event, event.type === "session.input_transcript.delta" ? "user" : "assistant");
    }
  }

  close(): void {
    clearTimeout(this.#settleTimer);
    clearTimeout(this.#progressTimer);
    this.#fragments.clear();
    this.#retainedSpeechLength = 0;
    this.#fragmentIds.clear();
    this.#delegationIds.clear();
    this.#declinedSpeech = undefined;
    this.#pending = undefined;
    this.#working = undefined;
    this.#awaitingThreadReply = false;
    this.#awaitingReplySpeech = false;
  }

  #receiveFragment(event: Record<string, unknown>, role: Fragment["role"]): void {
    const parsed = readTranscriptFragment(event, role);
    if (!parsed || this.#fragmentIds.has(parsed.id) || this.#fragments.has(parsed.id)) return;
    const { id, fragment } = parsed;
    if (fragment.role === "assistant" && this.input.cameraCapable) {
      this.#cameraGuard.observeReply(fragment);
      if (this.#allSpeech) return;
    }
    const { startMs, endMs, receivedAt } = fragment;
    if (this.#discardDeclinedContinuation(startMs, endMs, receivedAt) || endMs <= this.#handledThrough) return;
    if (fragment.role === "user" && startMs < this.#handledThrough && (this.#allSpeech || this.#cameraGuard.enabled)) {
      // A late fragment crossing a closed interval can leave a clipped suffix.
      if (this.#allSpeech) this.#overlappingThrough = Math.max(this.#overlappingThrough, endMs);
      else this.#evictedThrough = Math.max(this.#evictedThrough, endMs);
      this.#settle();
      return;
    }
    this.#fragmentIds.add(id);
    if (this.#fragmentIds.size > 512) this.#fragmentIds.delete(this.#fragmentIds.values().next().value!);
    if (!this.#allSpeech && this.#working && role === "user") {
      this.#declinedThrough = Math.max(this.#declinedThrough, endMs);
      // With video, distinguish a spoken request while busy from a silent trigger.
      if (!this.#cameraGuard.enabled) return;
    }
    this.#fragments.set(id, fragment);
    if (this.#allSpeech && fragment.role === "user") {
      this.#retainedSpeechLength += fragment.text.length;
      while (this.#retainedSpeechLength > MAX_RETAINED_SPEECH_LENGTH) this.#evictFirstFragment();
    } else if (this.#fragments.size > MAX_FRAGMENTS) {
      this.#evictFirstFragment();
    }
    this.#settle();
  }

  #discardDeclinedContinuation(startMs: number, endMs: number, receivedAt: number): boolean {
    const declined = this.#declinedSpeech;
    if (!declined) return false;
    if (receivedAt > declined.deadline) {
      this.#declinedSpeech = undefined;
      return false;
    }
    if (startMs < declined.offsetMs) {
      if (startMs >= declined.startMs) declined.endMs = Math.max(declined.endMs, endMs);
      return false;
    }
    if (!isCloseContinuation(startMs, declined.offsetMs, declined.endMs)) return false;
    declined.endMs = Math.max(declined.endMs, endMs);
    this.#declinedThrough = Math.max(this.#declinedThrough, endMs);
    // Keep the earlier pending handoff's speech available until its match settles.
    if (!this.#pending || this.#pending !== declined.preceding) this.#forgetSpeechThrough(this.#declinedThrough);
    return true;
  }

  #receiveDelegation(event: Record<string, unknown>): void {
    const request = readRealtimeDelegation(event);
    if (!request || this.#delegationIds.has(request.id)) return;
    if (this.#delegationIds.size >= MAX_DELEGATIONS) { this.input.disconnect(); return; }
    const { id, offsetMs } = request;
    this.#delegationIds.add(id);
    // A silent handoff awaiting late transcripts must not occupy the single
    // request slot when a newer handoff already has its own caller speech.
    const pending = this.#pending;
    if (pending && offsetMs > pending.offsetMs && this.#silent(pending) && !this.#silent(request, pending.offsetMs)) {
      this.#pending = undefined;
      this.#forgetSpeechThrough(Math.max(this.#declinedThrough, pending.offsetMs));
    }
    if (this.#pending || this.#working) {
      // A declined utterance must not become eligible for a subsequent delegation.
      const startMs = Math.max(this.#handledThrough, this.#declinedThrough, this.#pending?.offsetMs ?? 0);
      const silent = this.#silent(request, this.#working && !this.#allSpeech ? this.#handledThrough : startMs);
      const declined = silent ? undefined : this.#match(request);
      if (!silent && this.#allSpeech && offsetMs > startMs) {
        this.#declinedSpeech = {
          startMs, offsetMs, deadline: request.receivedAt + TRANSCRIPT_WAIT_MS, preceding: this.#pending,
          endMs: declined && declined.endMs > startMs ? declined.endMs : offsetMs,
        };
      }
      this.#declinedThrough = Math.max(this.#declinedThrough, offsetMs, declined?.endMs ?? 0);
      if (this.#pending && (this.#allSpeech ? offsetMs > this.#handledThrough : offsetMs > this.#pending.offsetMs)) {
        this.#pending.nextOffsetMs = Math.min(this.#pending.nextOffsetMs ?? offsetMs, offsetMs);
      }
      if (this.#working && (this.#allSpeech || this.#cameraGuard.enabled)) this.#forgetSpeechThrough(this.#declinedThrough);
      if (silent) {
        this.#send(id, "", "session.thinking.append");
        return;
      }
      this.#send(id, "I am still working on the previous request. This request wasn't sent. Please repeat it when the previous one finishes.");
      return;
    }
    this.#pending = request;
    this.#send(id, "", "session.thinking.append");
    this.#settle();
  }

  #silent(delegation: Delegation, floor = this.#handledThrough): boolean {
    return this.#cameraGuard.enabled && this.#cameraGuard.declines(callerSpeechAt(delegation, this.#fragments.values(), floor));
  }

  #match(delegation: Delegation): Utterance | undefined {
    return matchRealtimeSpeech(delegation, [...this.#fragments.values()], {
      handledThrough: this.#handledThrough,
      evictedThrough: this.#evictedThrough,
      overlappingThrough: this.#overlappingThrough,
      allSpeech: this.#allSpeech,
    });
  }

  #settle(): void {
    clearTimeout(this.#settleTimer);
    const pending = this.#pending;
    if (!pending || this.input.signal.aborted) return;
    const silent = this.#silent(pending);
    const request = silent ? undefined : this.#match(pending);
    const wait = transcriptWait(pending, request);
    if (wait > 0) {
      this.#settleTimer = setTimeout(() => this.#settle(), Math.ceil(wait));
      this.#settleTimer.unref();
      return;
    }
    this.#pending = undefined;
    const closesNewSpeech = pending.offsetMs > this.#handledThrough;
    this.#handledThrough = Math.max(this.#handledThrough, pending.offsetMs, request?.endMs ?? 0);
    if (this.#allSpeech || silent) {
      this.#forgetSpeechThrough(Math.max(this.#declinedThrough, closesNewSpeech ? this.#overlappingThrough : 0));
    }
    if (silent) return;
    this.#working = pending;
    void this.#handle(pending, request);
  }

  async #handle(delegation: Delegation, request: Utterance | undefined): Promise<void> {
    let admitted = false;
    try {
      if (request?.tooLong) {
        this.#send(delegation.id, "This request was too long to send. Please repeat it in a shorter message.");
        return;
      }
      if (!request || request.incomplete) {
        this.#send(delegation.id, "I did not catch the whole request. Could you repeat it?");
        return;
      }
      const outcome = await this.input.submit(request.text.trim(), mode => {
        if (admitted || this.input.signal.aborted || this.#working !== delegation) return;
        admitted = true;
        this.#awaitingThreadReply = true;
        if (mode === "submit") this.#send(delegation.id, "The default thread received the request.", "session.thinking.append");
        else this.#send(delegation.id, mode === "queue" ? "Queued in your default thread." : "Your steering request is in the default thread.");
        if (this.input.signal.aborted) return;
        this.#progressTimer = setTimeout(() => {
          this.#send(delegation.id, "I’m still waiting for your thread’s reply. Open the thread to check its status.");
        }, PROGRESS_NOTICE_MS);
        this.#progressTimer.unref();
      });
      await this.#deliverReply(delegation.id, outcome, admitted);
    } catch {
      await this.#deliverReply(delegation.id, { status: "unconfirmed" }, admitted);
    } finally {
      clearTimeout(this.#progressTimer);
      this.#working = undefined;
      this.#awaitingThreadReply = false;
      this.#forgetSpeechThrough(this.#declinedThrough);
    }
  }

  async #deliverReply(id: string, outcome: RealtimeVoiceTurnOutcome, admitted: boolean): Promise<void> {
    const content = await replyText(outcome, admitted);
    if (this.input.signal.aborted) return;
    // Commentary can reach GPT-Live before it begins speaking the reply.
    if (admitted && content.trim()) this.#awaitingReplySpeech = true;
    this.#send(id, content);
  }

  #forgetSpeechThrough(offsetMs: number): void {
    this.#handledThrough = Math.max(this.#handledThrough, offsetMs);
    for (const [id, fragment] of this.#fragments) {
      if (this.#allSpeech ? fragment.startMs < this.#handledThrough : fragment.endMs <= this.#handledThrough) {
        if (this.#allSpeech) this.#overlappingThrough = Math.max(this.#overlappingThrough, fragment.endMs);
        this.#removeFragment(id, fragment);
      }
    }
  }

  #evictFirstFragment(): void {
    const [id, fragment] = this.#fragments.entries().next().value!;
    if (fragment.role === "user") this.#evictedThrough = Math.max(this.#evictedThrough, fragment.endMs);
    this.#removeFragment(id, fragment);
  }

  #removeFragment(id: string, fragment: Fragment): void {
    this.#fragments.delete(id);
    if (this.#allSpeech && fragment.role === "user") this.#retainedSpeechLength -= fragment.text.length;
  }

  #send(id: string, content: string, type = "session.commentary.append"): void {
    if (this.input.signal.aborted) return;
    try { this.input.send({ type, event_id: randomUUID(), delegation_id: id, content }); }
    catch { this.input.disconnect(); }
  }
}
