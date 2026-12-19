import { createHash, randomUUID } from "node:crypto";
import type { RealtimeDelegationSpeech } from "../../shared/protocol/application-preferences.js";
import { DomainError } from "./errors.js";
import type { RelayAdmission, RelayRequest } from "./realtime-voice-relay.js";
import {
  MAX_PENDING_VOICE_REQUESTS,
  MAX_VOICE_REQUEST_ID_LENGTH,
  MAX_VOICE_RESULT_TEXT_LENGTH,
} from "./realtime-voice-reply-tools-port.js";
import { boundedRealtimeReply } from "./realtime-voice-result.js";
import type { RealtimeVoiceDeliveryMode, RealtimeVoiceToolAdmission, RealtimeVoiceToolDelivery } from "./realtime-voice-thread-port.js";
import {
  CameraSpeechGuard,
  MAX_DELEGATIONS,
  MAX_FRAGMENTS,
  MAX_RETAINED_SPEECH_LENGTH,
  MAX_SPEECH_LAG_MS,
  SILENT_DECLINE,
  TRANSCRIPT_WAIT_MS,
  callerSpeechAt,
  isCloseContinuation,
  matchRealtimeSpeechInterval,
  readRealtimeDelegation,
  readTranscriptFragment,
  transcriptWait,
  type CallerSpeech,
  type Delegation,
  type Fragment,
} from "./realtime-voice-transcript.js";

const DELIVERY_POLL_MS = 1_000;
const LIMIT_NOTICE = "Your call has too many pending requests. Please repeat this request after an answer.";
const REPEAT_REQUEST = "I did not catch the whole request. Could you repeat it?";
const UNCONFIRMED_DELIVERY = "I could not confirm delivery. Please check your thread before trying again.";
const CANCELLED_DELIVERY = "The request was cancelled in your default thread.";
const FAILED_DELIVERY = "I couldn't deliver that request. Check that your default thread can receive it, then repeat it.";
const RESOLVE_DELIVERY = "Open your default thread and resolve the pending input, then repeat this request.";
const REPLY_TOOLS_UNAVAILABLE = "The voice reply tools for your default thread are unavailable. Check the thread’s Agent tools and backend.";
const OVERLAPPING_HANDOFF = "This delegation overlaps an earlier handoff.";
const OVERLAPPING_REQUEST = "That request may overlap one already sent. Check your default thread to see what was sent.";
const ADMISSION_NOTES: Record<RealtimeVoiceDeliveryMode, string> = {
  submit: "Request accepted for delivery to the default thread.",
  steer: "Request accepted as a Steer to the default thread.",
  queue: "Request queued in the default thread.",
};

type PendingSpeech = Delegation & { readonly afterOffsetMs: number; readonly discarded?: true; ambiguous?: true };
type VoiceRequest = {
  readonly requestId: string;
  readonly delegationId: string;
  readonly text: string;
  readonly speech?: CallerSpeech;
  readonly eligible?: () => boolean;
  state: "queued" | "admitting" | "waiting_for_delivery" | "unconfirmed" | "delivered";
  reportedUncertainty?: true;
};

function ended(): DomainError {
  return new DomainError("not_found", "This Realtime call has ended or is unavailable.");
}

/** In this mode a delivered request stays open across turns until the agent answers. */
export class RealtimeVoiceToolConversation {
  readonly #cameraGuard = new CameraSpeechGuard();
  readonly #fragments = new Map<string, Fragment>();
  readonly #fragmentIds = new Set<string>();
  readonly #delegationIds = new Set<string>();
  readonly #speech: PendingSpeech[] = [];
  readonly #admissions: VoiceRequest[] = [];
  readonly #requests = new Map<string, VoiceRequest>();
  readonly #submitted = new Map<string, string>();
  #lastOffset: number | undefined;
  #forwardedSpeech: { offsetMs: number; endMs: number; includedContinuation: boolean } | undefined;
  #retainedContinuationEnd: number | undefined;
  #handledThrough = 0;
  #evictedThrough = 0;
  #retainedSpeechLength = 0;
  #admitting = false;
  #awaitingReplySpeech = false;
  #closed = false;
  #settleTimer: ReturnType<typeof setTimeout> | undefined;
  #deliveryTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly input: {
    readonly signal: AbortSignal;
    readonly cameraCapable?: boolean;
    readonly delegationSpeech: RealtimeDelegationSpeech;
    readonly acknowledgeHandoffs: boolean;
    readonly send: (event: Readonly<Record<string, unknown>>) => void;
    readonly disconnect: () => void;
    readonly canSubmitResult: () => boolean;
    readonly admit: (requestId: string, text: string, eligible?: () => boolean) => Promise<RealtimeVoiceToolAdmission>;
    readonly readDelivery: (requestId: string) => RealtimeVoiceToolDelivery;
  }) {}

  get #active(): boolean { return !this.#closed && !this.input.signal.aborted; }
  get #allSpeech(): boolean { return this.input.delegationSpeech === "all_since_last_delegation"; }

  get awaitingReply(): boolean {
    return this.#active && (this.#awaitingReplySpeech ||
      [...this.#requests.values()].some(request => request.state === "waiting_for_delivery" || request.state === "delivered"));
  }

  observeFreshTranscript(): void { this.#awaitingReplySpeech = false; }

  enableCameraGuard(): void { this.#cameraGuard.enabled = true; }

  handoff(request: RelayRequest): RelayAdmission {
    if (!this.#active || this.input.delegationSpeech !== "intelligent") return "declined";
    if (this.#requests.size >= MAX_PENDING_VOICE_REQUESTS) return "limit";
    this.#enqueue({ delegationId: request.id, text: request.message, eligible: request.eligible });
    return "pending";
  }

  receive(event: Record<string, unknown>): void {
    if (!this.#active) return;
    if (event.type === "session.delegation.created") {
      this.#receiveDelegation(event);
    } else if (event.type === "session.input_transcript.delta" ||
        (event.type === "session.output_transcript.delta" && (!this.#allSpeech || this.input.cameraCapable))) {
      this.#receiveFragment(event, event.type === "session.input_transcript.delta" ? "user" : "assistant");
    }
  }

  close(): void {
    this.#closed = true;
    this.#cameraGuard.close();
    clearTimeout(this.#settleTimer);
    clearInterval(this.#deliveryTimer);
    this.#fragments.clear();
    this.#fragmentIds.clear();
    this.#delegationIds.clear();
    this.#speech.length = 0;
    this.#admissions.length = 0;
    this.#requests.clear();
    this.#submitted.clear();
    this.#retainedContinuationEnd = undefined;
  }

  listPending(): { requests: Array<{ requestId: string; text: string }> } {
    const requests: Array<{ requestId: string; text: string }> = [];
    if (this.#active) {
      for (const request of this.#requests.values()) {
        if (this.#hasConfirmedDelivery(request)) requests.push({ requestId: request.requestId, text: request.text });
      }
    }
    return { requests };
  }

  async submitResult(requestIds: readonly string[], text: string, signal?: AbortSignal): Promise<{ status: "submitted" }> {
    this.#requireActive(signal);
    if (requestIds.length === 0 || requestIds.length > MAX_PENDING_VOICE_REQUESTS ||
        requestIds.some(id => !id.trim() || id.length > MAX_VOICE_REQUEST_ID_LENGTH) ||
        new Set(requestIds).size !== requestIds.length || !text.trim() || text.length > MAX_VOICE_RESULT_TEXT_LENGTH) {
      throw new DomainError("bad_request", "Choose distinct pending voice request IDs and provide a spoken answer.");
    }
    const ids = [...requestIds].sort();
    const signature = createHash("sha256").update(JSON.stringify([ids, text])).digest("hex");
    if (!this.#resultRequests(ids, signature)) return { status: "submitted" };

    // Tokenization can yield while the call ends or another invocation claims a request.
    const content = await boundedRealtimeReply(text);
    this.#requireActive(signal);
    const requests = this.#resultRequests(ids, signature);
    if (!requests) return { status: "submitted" };
    this.#requireActive(signal);
    if (!this.input.canSubmitResult()) throw ended();

    for (const request of requests) {
      this.#requests.delete(request.requestId);
      this.#submitted.set(request.requestId, signature);
    }
    this.#awaitingReplySpeech = true;
    const [primary, ...covered] = requests;
    if (!this.#send(primary!.delegationId, content)) throw ended();
    for (const request of covered) {
      this.#send(request.delegationId, "This request is covered by the combined answer.", "session.thinking.append");
    }
    return { status: "submitted" };
  }

  #requireActive(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (!this.#active) throw ended();
  }

  #resultRequests(ids: readonly string[], signature: string): VoiceRequest[] | undefined {
    if (ids.every(id => this.#submitted.get(id) === signature)) return;
    if (ids.some(id => this.#submitted.has(id))) {
      throw new DomainError("conflict", "At least one voice request already has a different submitted result.");
    }

    return ids.map(id => {
      const request = this.#requests.get(id);
      if (!request) throw new DomainError("not_found", "A specified voice request is unavailable.");
      if (!this.#hasConfirmedDelivery(request)) {
        throw new DomainError("invalid_transition", "Voice request delivery is not confirmed yet. Try again after delivery is confirmed.", true);
      }
      return request;
    });
  }

  #readDelivery(request: VoiceRequest): RealtimeVoiceToolDelivery {
    try { return this.input.readDelivery(request.requestId); }
    catch { return "unconfirmed"; }
  }

  #hasConfirmedDelivery(request: VoiceRequest): boolean {
    return request.state === "delivered" || (request.state !== "queued" && this.#readDelivery(request) === "delivered");
  }

  #receiveDelegation(event: Record<string, unknown>): void {
    const delegation = readRealtimeDelegation(event, this.#cameraGuard.enabled);
    if (!delegation || this.#delegationIds.has(delegation.id)) return;
    if (this.#delegationIds.size >= MAX_DELEGATIONS) {
      this.#disconnect();
      return;
    }
    this.#delegationIds.add(delegation.id);

    const afterOffsetMs = this.#lastOffset ?? 0;
    const forwarded = this.#forwardedSpeech;
    if (forwarded && delegation.offsetMs <= Math.max(forwarded.offsetMs, forwarded.endMs)) {
      this.#lastOffset = Math.max(afterOffsetMs, delegation.offsetMs);
      this.#send(delegation.id, delegation.guarded ? SILENT_DECLINE : OVERLAPPING_HANDOFF, "session.thinking.append");
      return;
    }
    if (this.#lastOffset !== undefined && delegation.offsetMs <= afterOffsetMs) {
      if (delegation.guarded) {
        this.#send(delegation.id, SILENT_DECLINE, "session.thinking.append");
      } else {
        const overlapping = this.#speech.find(request =>
          request.afterOffsetMs < delegation.offsetMs && delegation.offsetMs <= request.offsetMs);
        if (overlapping) overlapping.ambiguous = true;
        this.#send(delegation.id, REPEAT_REQUEST);
      }
      this.#settle();
      return;
    }
    this.#lastOffset = delegation.offsetMs;
    const previous = this.#speech.at(-1);
    if (previous) previous.nextOffsetMs ??= delegation.offsetMs;
    let matchingRequests = this.#speech.filter(request => !request.discarded).length;
    if (delegation.guarded && matchingRequests + this.#requests.size >= MAX_PENDING_VOICE_REQUESTS) {
      // Prioritize the new handoff over a silent one waiting for late speech.
      // Each following interval already retains its own lower offset.
      const silent = this.#speech.findIndex(pending => {
        const floor = Math.max(pending.afterOffsetMs, this.#handledThrough);
        return pending.guarded && !pending.discarded && this.#cameraGuard.declines(callerSpeechAt(pending, this.#fragments.values(), floor));
      });
      if (silent >= 0) {
        const [removed] = this.#speech.splice(silent, 1);
        this.#waitForLimitNotice(removed!, Math.max(removed!.afterOffsetMs, this.#handledThrough));
        matchingRequests--;
      }
    }
    if (matchingRequests + this.#requests.size >= MAX_PENDING_VOICE_REQUESTS) {
      // Finish this audio range even though no message will be sent. Consecutive
      // refusals share one range so a burst cannot grow the matching queue.
      if (previous?.discarded) {
        this.#speech[this.#speech.length - 1] = { ...delegation, afterOffsetMs: previous.afterOffsetMs, discarded: true };
      } else {
        this.#speech.push({ ...delegation, afterOffsetMs, discarded: true });
      }
      const floor = Math.max(afterOffsetMs, this.#handledThrough);
      if (delegation.guarded && this.#cameraGuard.declines(callerSpeechAt(delegation, this.#fragments.values(), floor))) {
        this.#suppressAcknowledgment(delegation.id);
        this.#waitForLimitNotice(delegation, floor);
      } else {
        this.#send(delegation.id, LIMIT_NOTICE);
      }
      this.#settle();
      return;
    }

    this.#speech.push({ ...delegation, afterOffsetMs });
    this.#suppressAcknowledgment(delegation.id);
    this.#settle();
  }

  #suppressAcknowledgment(id: string): void {
    // The empty update cancels GPT-Live's pending spoken acknowledgment.
    if (!this.input.acknowledgeHandoffs) this.#send(id, "", "session.thinking.append");
  }

  #waitForLimitNotice(delegation: Delegation, floor: number): void {
    this.#cameraGuard.waitForBusySpeech(delegation, floor, endMs => {
      if (endMs) this.#send(delegation.id, LIMIT_NOTICE);
      else this.#send(delegation.id, SILENT_DECLINE, "session.thinking.append");
    });
  }

  #receiveFragment(event: Record<string, unknown>, role: Fragment["role"]): void {
    const parsed = readTranscriptFragment(event, role);
    if (!parsed || this.#fragmentIds.has(parsed.id) || this.#fragments.has(parsed.id)) return;
    const { id, fragment } = parsed;
    if (this.input.cameraCapable) {
      this.#cameraGuard.observe(fragment);
      if (fragment.role === "assistant" && this.#allSpeech) return;
    }
    if (fragment.endMs <= this.#handledThrough) return;
    this.#fragmentIds.add(id);
    if (this.#fragmentIds.size > 512) this.#fragmentIds.delete(this.#fragmentIds.values().next().value!);
    this.#fragments.set(id, fragment);
    if (this.#allSpeech && fragment.role === "user") {
      this.#retainedSpeechLength += fragment.text.length;
      while (this.#retainedSpeechLength > MAX_RETAINED_SPEECH_LENGTH) this.#evictFirstFragment();
    } else if (this.#fragments.size > MAX_FRAGMENTS) {
      this.#evictFirstFragment();
    }
    this.#settle();
  }

  #settle(): void {
    clearTimeout(this.#settleTimer);
    while (this.#active && this.#speech.length > 0) {
      const delegation = this.#speech[0]!;
      const fragments = [...this.#fragments.values()];
      const floor = Math.max(this.#handledThrough, delegation.afterOffsetMs, this.#staleContinuationEnd(delegation.offsetMs, fragments));
      const speech = delegation.guarded ? callerSpeechAt(delegation, fragments, floor) : undefined;
      const silent = speech && this.#cameraGuard.declines(speech);
      // A silent handoff must leave post-offset words for the next request.
      const interval = silent ? fragments.filter(fragment => fragment.startMs < delegation.offsetMs) : fragments;
      const { request, handledThrough, ambiguous, hasContinuation, retainedContinuationEnd } = matchRealtimeSpeechInterval(delegation, interval, {
        handledThrough: floor,
        evictedThrough: this.#evictedThrough,
        allSpeech: this.#allSpeech,
      });
      // Give a late caller transcript or a second handoff the whole window
      // to establish which request owns the speech.
      const wait = transcriptWait(delegation, request, hasContinuation || silent);
      if (wait > 0) {
        this.#settleTimer = setTimeout(() => this.#settle(), Math.ceil(wait));
        this.#settleTimer.unref();
        return;
      }

      this.#speech.shift();
      this.#handledThrough = handledThrough;
      this.#retainedContinuationEnd = retainedContinuationEnd;
      for (const [id, fragment] of this.#fragments) {
        if (fragment.endMs <= this.#handledThrough) this.#removeFragment(id, fragment);
      }
      if (delegation.discarded) continue;
      if (silent) {
        this.#send(delegation.id, SILENT_DECLINE, "session.thinking.append");
        continue;
      }
      const forwarded = this.#forwardedSpeech;
      if (!request && forwarded && forwarded.offsetMs <= delegation.afterOffsetMs &&
          delegation.afterOffsetMs < forwarded.endMs && delegation.offsetMs - forwarded.endMs <= MAX_SPEECH_LAG_MS) {
        // The preceding request already contains a whole fragment spanning this
        // interval's lower boundary. There is no new transcript to hand off.
        this.#send(delegation.id, OVERLAPPING_HANDOFF, "session.thinking.append");
      } else if (request && forwarded?.includedContinuation && isCloseContinuation(request.startMs, forwarded.endMs, forwarded.endMs)) {
        // This could be the rest of the assumed continuation from the prior
        // deadline. A partial request should not be dispatched on its own.
        this.#send(delegation.id, OVERLAPPING_REQUEST);
      } else if (request?.tooLong) {
        this.#send(delegation.id, "This request was too long to send. Please repeat it in a shorter message.");
      } else if (!request || request.incomplete || ambiguous || delegation.ambiguous ||
        request.receivedAt > delegation.receivedAt + TRANSCRIPT_WAIT_MS) {
        this.#send(delegation.id, REPEAT_REQUEST);
      } else {
        this.#forwardedSpeech = { offsetMs: delegation.offsetMs, endMs: request.endMs, includedContinuation: hasContinuation };
        this.#enqueue({ delegationId: delegation.id, text: request.text.trim(), speech });
      }
    }
  }

  #enqueue(input: Pick<VoiceRequest, "delegationId" | "text" | "speech" | "eligible">): void {
    const work: VoiceRequest = { ...input, requestId: randomUUID(), state: "queued" };
    this.#requests.set(work.requestId, work);
    this.#admissions.push(work);
    void this.#admitRequests();
  }

  #staleContinuationEnd(offsetMs: number, fragments: readonly Fragment[]): number {
    const retainedEnd = this.#retainedContinuationEnd;
    if (retainedEnd === undefined || offsetMs - retainedEnd <= MAX_SPEECH_LAG_MS) return 0;
    // A declined continuation can gain late fragments before the next handoff
    // seals. Follow only its contiguous audio; the next separate speech stays.
    const trailingSpeech = fragments.filter(fragment => fragment.role === "user" &&
      fragment.startMs >= this.#handledThrough && fragment.startMs < offsetMs && fragment.endMs > retainedEnd)
      .sort((a, b) => a.startMs - b.startMs);
    let endMs = retainedEnd;
    for (const fragment of trailingSpeech) {
      if (!isCloseContinuation(fragment.startMs, endMs, endMs)) break;
      endMs = Math.max(endMs, fragment.endMs);
    }
    return offsetMs - endMs > MAX_SPEECH_LAG_MS ? endMs : 0;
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

  async #admitRequests(): Promise<void> {
    if (this.#admitting) return;
    this.#admitting = true;
    try {
      while (this.#active && this.#admissions.length > 0) {
        const request = this.#admissions.shift()!;
        // A late assistant transcript can arrive while a guarded request waits.
        if ((request.speech && this.#cameraGuard.declines(request.speech)) || request.eligible?.() === false) {
          this.#requests.delete(request.requestId);
          this.#send(request.delegationId, SILENT_DECLINE, "session.thinking.append");
          continue;
        }
        request.state = "admitting";
        let outcome: RealtimeVoiceToolAdmission;
        try {
          outcome = request.eligible ? await this.input.admit(request.requestId, request.text, request.eligible)
            : await this.input.admit(request.requestId, request.text);
        } catch {
          outcome = { status: "unconfirmed" };
        }
        if (this.#active && this.#requests.has(request.requestId)) this.#recordAdmission(request, outcome);
      }
    } finally {
      this.#admitting = false;
    }
  }

  #recordAdmission(request: VoiceRequest, outcome: RealtimeVoiceToolAdmission): void {
    if (this.#hasConfirmedDelivery(request)) request.state = "delivered";
    if (request.state !== "delivered" && outcome.status === "not_sent" && request.eligible?.() === false) {
      this.#requests.delete(request.requestId);
      this.#send(request.delegationId, SILENT_DECLINE, "session.thinking.append");
      return;
    }
    if (outcome.status === "admitted") {
      if (request.state !== "delivered") request.state = "waiting_for_delivery";
      this.#send(request.delegationId, ADMISSION_NOTES[outcome.mode], "session.thinking.append");
    } else if (request.state !== "delivered") {
      if (outcome.status === "unconfirmed" || outcome.status === "interrupted") {
        request.state = "unconfirmed";
        this.#reportUnconfirmed(request);
      } else {
        const problem = outcome.status === "cancelled" ? CANCELLED_DELIVERY
          : outcome.status === "resolution_required" ? RESOLVE_DELIVERY
          : outcome.status === "reply_tools_unavailable" ? REPLY_TOOLS_UNAVAILABLE : FAILED_DELIVERY;
        this.#retireUndelivered(request, problem);
      }
    }
    this.#refreshDelivery();
  }

  #refreshDelivery(): void {
    let watchDelivery = false;
    for (const request of this.#requests.values()) {
      if (!this.#active) return;
      if (request.state === "queued" || request.state === "delivered") continue;
      const delivery = this.#readDelivery(request);
      if (delivery === "delivered") {
        request.state = "delivered";
      } else if (request.state !== "admitting") {
        if (delivery === "cancelled" || delivery === "not_sent") {
          this.#retireUndelivered(request, delivery === "cancelled" ? CANCELLED_DELIVERY : FAILED_DELIVERY);
        } else {
          watchDelivery = true;
          if (delivery === "unconfirmed") this.#reportUnconfirmed(request);
        }
      }
    }
    if (watchDelivery && this.#active) {
      this.#deliveryTimer ??= setInterval(() => this.#refreshDelivery(), DELIVERY_POLL_MS);
      this.#deliveryTimer.unref();
    } else {
      clearInterval(this.#deliveryTimer);
      this.#deliveryTimer = undefined;
    }
  }

  #retireUndelivered(request: VoiceRequest, problem: string): void {
    this.#requests.delete(request.requestId);
    this.#send(request.delegationId, problem);
  }

  #reportUnconfirmed(request: VoiceRequest): void {
    if (request.reportedUncertainty) return;
    request.reportedUncertainty = true;
    this.#send(request.delegationId, UNCONFIRMED_DELIVERY);
  }

  #send(id: string, content: string, type = "session.commentary.append"): boolean {
    if (!this.#active) return false;
    try {
      this.input.send({ type, event_id: randomUUID(), delegation_id: id, content });
      return true;
    } catch {
      this.#disconnect();
      return false;
    }
  }

  #disconnect(): void {
    this.close();
    this.input.disconnect();
  }
}
