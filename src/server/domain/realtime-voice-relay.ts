import { randomUUID } from "node:crypto";
import { REALTIME_VOICE_RELAY_TOOL_NAME } from "./realtime-voice-provider.js";
import { MAX_PENDING_VOICE_REQUESTS, MAX_VOICE_REQUEST_TEXT_LENGTH } from "./realtime-voice-reply-tools-port.js";
import {
  CameraSpeechGuard, MAX_DELEGATIONS, MAX_FRAGMENTS, TRANSCRIPT_WAIT_MS, readTranscriptFragment, transcriptWait,
  type Delegation, type Fragment,
} from "./realtime-voice-transcript.js";

export type RelayRequest = { readonly id: string; readonly message: string; readonly eligible: () => boolean };
export type RelayAdmission = "pending" | "busy" | "limit" | "declined";
type Result = RelayAdmission | "invalid";
type Timing = Pick<Fragment, "startMs" | "endMs" | "receivedAt">;
type Batch = {
  readonly id: string;
  readonly responseId: string;
  readonly expiresAt: number;
  readonly calls: Map<string, string | undefined>;
  readonly round: number;
  started: boolean;
  invalid: boolean;
};
type Work = Delegation & {
  readonly afterMs: number;
  batch?: Batch;
};
type Receipt = Pick<Batch, "id" | "round"> & { callIds: string[]; status: Result };
type Continuation = Pick<Batch, "id" | "round" | "expiresAt"> & { eventId: string };

// A clarification can complete without a tool. A tool continuation has
// no new speech authority, even if the model makes another function call.
const RESPONSE_TIMEOUT_MS = 60_000;
const MAX_CONTINUATIONS = 2;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/\s/.test(value);
}

function readMessage(item: Record<string, unknown>): string | undefined {
  if (item.name !== REALTIME_VOICE_RELAY_TOOL_NAME || item.status !== "completed" ||
      typeof item.arguments !== "string" || item.arguments.length > 8 * MAX_VOICE_REQUEST_TEXT_LENGTH) return;
  let args;
  try { args = record(JSON.parse(item.arguments)); } catch { return; }
  if (!args || Object.keys(args).length !== 1 || typeof args.message !== "string" ||
      args.message.length > MAX_VOICE_REQUEST_TEXT_LENGTH || args.message.includes("\0")) return;
  return args.message.trim() || undefined;
}

/**
 * The Responses model may propose one message. Only the original speech
 * interval authorizes it. The server binds the destination to the call.
 * All state belongs to one call and only transcript timing is retained.
 */
export class RealtimeVoiceRelay {
  readonly #guard = new CameraSpeechGuard();
  readonly #speech = new Map<string, Timing>();
  readonly #delegations = new Set<string>();
  readonly #responses = new Set<string>();
  readonly #calls = new Set<string>();
  // Wire responses can outlive their permission to submit a thread message.
  readonly #batches = new Map<string, Batch>();
  readonly #receipts: Receipt[] = [];
  #continuation?: Continuation;
  readonly #work = new Map<string, Work>();
  #last?: Work;
  #through = 0;
  #claimedEnd = 0;
  #evictedThrough = 0;
  #paused = false;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly input: {
    readonly acknowledgeHandoffs: boolean;
    isCurrent(): boolean;
    disconnect(): void;
    send(event: Readonly<Record<string, unknown>>): void;
    handoff(request: RelayRequest): RelayAdmission;
  }) {}

  get pending(): boolean { return this.#work.size > 0; }

  close(): void {
    clearTimeout(this.#timer);
    this.#guard.close();
    this.#speech.clear();
    this.#work.clear();
    this.#batches.clear();
    this.#receipts.length = 0;
    this.#continuation = undefined;
    this.#last = undefined;
  }

  setPaused(paused: boolean): void {
    if (this.#paused === paused) return;
    this.#paused = paused;
    if (paused) {
      // Revoke proposals still with the relay. Once handed to the thread,
      // a request can finish admission during standby, subject to late
      // transcript evidence and the call owner's lease.
      for (const fragment of this.#speech.values()) this.#through = Math.max(this.#through, fragment.endMs);
      for (const work of this.#work.values()) {
        if (work.batch) this.#respond(work.batch, "declined");
      }
      this.#work.clear();
      this.#last = undefined;
    }
    this.#drain();
  }

  receive(event: Record<string, unknown>): void {
    switch (event.type) {
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        const parsed = readTranscriptFragment(event, event.type === "session.input_transcript.delta" ? "user" : "assistant");
        if (!parsed) return;
        const { id, fragment } = parsed;
        if (fragment.role === "assistant") this.#guard.observe(fragment);
        else if (fragment.text.trim() && !this.#speech.has(id)) {
          const { startMs, endMs, receivedAt } = fragment;
          // Wake speech can precede session.resumed. Consume only the
          // late tail of speech that began before standby.
          if (this.#paused && startMs < this.#through) this.#through = Math.max(this.#through, endMs);
          this.#speech.set(id, { startMs, endMs, receivedAt });
          if (this.#speech.size > MAX_FRAGMENTS) {
            const [oldest, removed] = this.#speech.entries().next().value!;
            this.#speech.delete(oldest);
            this.#evictedThrough = Math.max(this.#evictedThrough, removed.endMs);
          }
        }
        break;
      }
      case "session.delegation.created":
        this.#start(event);
        break;
      case "response.event":
        this.#receiveResponse(event);
        break;
      default: return;
    }
    this.#drain();
  }

  #start(event: Record<string, unknown>): void {
    const delegation = record(event.delegation);
    if (delegation?.target !== "responses") return;
    const { id, response_id: responseId } = delegation;
    const offsetMs = event.offset_ms;
    if (!validId(id) || !validId(responseId) || typeof offsetMs !== "number" ||
        !Number.isSafeInteger(offsetMs) || offsetMs < 0 || this.#delegations.has(id) || this.#responses.has(responseId)) return;
    // Protocol bookkeeping is separate from the eight admitted requests
    // that can await an Agent tool answer. The conversation owns that limit.
    if (this.#delegations.size >= MAX_DELEGATIONS || this.#batches.size >= MAX_FRAGMENTS || this.#work.size >= MAX_FRAGMENTS) {
      this.input.disconnect();
      return;
    }
    this.#delegations.add(id);
    this.#responses.add(responseId);
    // Keep one more timeout of correlation to decline late calls after
    // their speech window has closed. The original work still expires first.
    const receivedAt = performance.now();
    this.#batches.set(id, { id, responseId, expiresAt: receivedAt + 2 * RESPONSE_TIMEOUT_MS,
      round: 0, started: false, invalid: false, calls: new Map() });
    if (!this.#paused && !this.input.acknowledgeHandoffs) {
      try {
        this.input.send({ type: "session.thinking.append", event_id: randomUUID(), delegation_id: null, content: "" });
      } catch { this.input.disconnect(); return; }
    }
    if (offsetMs <= this.#through) return;
    if (this.#last) this.#last.nextOffsetMs ??= offsetMs;
    const afterMs = this.#through;
    // Even a failed response or clarification consumes its own interval.
    this.#through = offsetMs;
    if (this.#paused) return;
    this.#last = { id, offsetMs, afterMs, guarded: true, receivedAt };
    this.#work.set(id, this.#last);
  }

  #receiveResponse(envelope: Record<string, unknown>): void {
    const event = record(envelope.event);
    if (!event) return;
    const response = record(event.response);
    const next = this.#continuation;
    let id = envelope.delegation_id;
    // Only a non-writing continuation can omit its outer delegation ID.
    // Live may echo the client event ID just on response.created.
    if (id == null && next) {
      const batch = this.#batches.get(next.id);
      const responseId = response?.id ?? event.response_id;
      if (envelope.client_event_id != null) {
        if (envelope.client_event_id !== next.eventId) return;
      } else if (responseId != null) {
        if (responseId !== batch?.responseId) return;
      } else if (!batch || this.#batches.size !== 1 || event.type !== "response.output_item.done") return;
      id = next.id;
    }
    if (!validId(id)) return;
    const batch = this.#batches.get(id);
    if (!batch) {
      if (next?.id !== id) return;
      // A rejected continuation can fail before a response ID exists.
      if (event.type === "error" && envelope.client_event_id === next.eventId) this.#continuation = undefined;
      if (event.type !== "response.created" || !validId(response?.id) || this.#responses.has(response.id)) return;
      this.#responses.add(response.id);
      this.#batches.set(id, { id, responseId: response.id, expiresAt: next.expiresAt,
        round: next.round, started: true, invalid: false, calls: new Map() });
      return;
    }
    // A duplicate terminal for a previous round must not close a continuation.
    if (validId(response?.id) && response.id !== batch.responseId && this.#responses.has(response.id)) return;
    if (event.type === "response.created") {
      if (response?.id === batch.responseId) batch.started = true;
      else batch.invalid = true;
      return;
    }
    if (event.type === "response.output_item.done") {
      const item = record(event.item);
      if (item?.type === "function_call") this.#collect(batch, item);
      return;
    }
    if (event.type !== "response.completed" && event.type !== "response.failed" && event.type !== "response.incomplete" &&
        event.type !== "response.cancelled" && event.type !== "error") return;
    this.#batches.delete(id);
    if (next?.id === id) this.#continuation = undefined;
    if (!batch.started || event.type !== "response.completed" || response?.id !== batch.responseId ||
        response.status !== "completed" || !batch.calls.size) {
      this.#work.delete(id);
      return;
    }
    const work = this.#work.get(id);
    if (work && !batch.round) work.batch = batch;
    else this.#respond(batch, "declined");
  }

  #collect(batch: Batch, item: Record<string, unknown>): void {
    const id = item.call_id;
    if (!batch.started || !validId(id)) { batch.invalid = true; return; }
    const message = batch.round ? undefined : readMessage(item);
    if (batch.calls.has(id)) {
      if (batch.calls.get(id) !== message) batch.invalid = true;
      return;
    }
    if (this.#calls.has(id)) { batch.invalid = true; return; }
    if (this.#calls.size >= MAX_DELEGATIONS || batch.calls.size >= MAX_PENDING_VOICE_REQUESTS) {
      this.input.disconnect();
      return;
    }
    this.#calls.add(id);
    batch.calls.set(id, message);
  }

  // Preserve spoken order if the second response finishes first. A slow
  // model cannot enlarge the original transcript arrival window.
  #drain(): void {
    clearTimeout(this.#timer);
    const now = performance.now();
    let deadline = Infinity;
    if (this.#continuation && this.#continuation.expiresAt <= now) this.#continuation = undefined;
    for (const [id, batch] of this.#batches) {
      if (batch.expiresAt <= now) this.#batches.delete(id);
      else deadline = Math.min(deadline, batch.expiresAt);
    }
    for (const work of this.#work.values()) {
      if (!this.input.isCurrent()) return;
      const remaining = work.receivedAt + RESPONSE_TIMEOUT_MS - performance.now();
      const speech = this.#latestSpeech(work);
      const timing = { offsetMs: work.offsetMs, callerEndMs: speech?.endMs ?? 0 };
      const eligible = () => !!speech &&
        this.#previousEnd(work.afterMs) <= speech.startMs &&
        (work.nextOffsetMs === undefined || timing.callerEndMs < work.nextOffsetMs) && !this.#guard.declines(timing);
      const wait = work.batch ? transcriptWait(work, speech, !eligible()) : remaining;
      if (wait > 0) {
        deadline = Math.min(deadline, performance.now() + wait);
        break;
      }
      this.#work.delete(work.id);
      const batch = work.batch;
      if (!batch) continue;
      work.batch = undefined;
      this.#claimedEnd = Math.max(this.#claimedEnd, timing.callerEndMs);
      const [message] = batch.calls.values();
      const status = remaining <= 0 || !eligible() ? "declined"
        : batch.invalid || batch.calls.size !== 1 || !message ? "invalid"
        : this.input.handoff({ id: work.id, message, eligible });
      this.#respond(batch, status);
    }
    this.#flush();
    if (this.#continuation) deadline = Math.min(deadline, this.#continuation.expiresAt);
    if (Number.isFinite(deadline) && this.input.isCurrent()) {
      this.#timer = setTimeout(() => this.#drain(), Math.max(1, Math.ceil(deadline - performance.now())));
      this.#timer.unref();
    }
  }

  #previousEnd(afterMs: number): number {
    // A late fragment may span a previous offset even after that response
    // has failed or asked a question. Recheck while waiting for admission.
    let end = Math.max(afterMs, this.#evictedThrough);
    for (const fragment of this.#speech.values()) {
      if (fragment.startMs < afterMs) end = Math.max(end, fragment.endMs);
    }
    return end;
  }

  #latestSpeech(work: Work): Timing | undefined {
    let latest: Timing | undefined;
    const floor = Math.max(this.#previousEnd(work.afterMs), this.#claimedEnd);
    for (const fragment of this.#speech.values()) {
      if (fragment.startMs >= floor && fragment.startMs < work.offsetMs &&
          fragment.receivedAt <= work.receivedAt + TRANSCRIPT_WAIT_MS && fragment.endMs > (latest?.endMs ?? 0)) latest = fragment;
    }
    return latest;
  }

  #respond(batch: Batch, status: Result): void {
    if (this.#receipts.length >= MAX_FRAGMENTS) { this.input.disconnect(); return; }
    this.#receipts.push({ id: batch.id, round: batch.round, callIds: [...batch.calls.keys()], status });
  }

  // All delegations share a single Responses backend. Finish one tool
  // exchange before continuing another. No new inference during standby.
  #flush(): void {
    while (!this.#paused && !this.#continuation && this.#receipts.length && this.input.isCurrent()) {
      const { id, round, callIds, status } = this.#receipts.shift()!;
      try {
        for (const callId of callIds) {
          this.input.send({
            type: "response.item.create", event_id: randomUUID(),
            item: { type: "function_call_output", call_id: callId, output: JSON.stringify({ status }) },
          });
        }
        // A repeatedly proposed tool still gets a refusal. Stop requesting
        // more rounds without ending the caller's audio session.
        if (round >= MAX_CONTINUATIONS) continue;
        const eventId = randomUUID();
        this.#continuation = { id, eventId, round: round + 1, expiresAt: performance.now() + RESPONSE_TIMEOUT_MS };
        this.input.send({ type: "response.create", event_id: eventId });
      } catch { this.input.disconnect(); return; }
    }
  }
}
