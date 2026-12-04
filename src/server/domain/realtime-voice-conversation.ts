import { randomUUID } from "node:crypto";
import type { Tiktoken } from "tiktoken";
import type { RealtimeDelegationSpeech } from "../../shared/protocol/application-preferences.js";
import type { RealtimeVoiceDeliveryMode, RealtimeVoiceTurnOutcome } from "./realtime-voice-thread-port.js";

const SAME_UTTERANCE_PAUSE_MS = 1_000;
const TRANSCRIPT_SETTLE_MS = 500;
const TRANSCRIPT_WAIT_MS = 2_000;
const MAX_SPEECH_LAG_MS = 1_500;
const MAX_TEXT_LENGTH = 4_000;
const MAX_RETAINED_SPEECH_LENGTH = 2 * MAX_TEXT_LENGTH;
const MAX_FRAGMENTS = 112;
const MAX_DELEGATIONS = 8_192;
const PROGRESS_NOTICE_MS = 20_000;
const MAX_COMMENTARY_TOKENS = 500;
let commentaryEncoding: Promise<Tiktoken> | undefined;

type Fragment = {
  readonly startMs: number;
  readonly endMs: number;
  readonly receivedAt: number;
} & (
  | { readonly role: "user"; readonly text: string; readonly tooLong: boolean }
  | { readonly role: "assistant"; readonly endsTurn: boolean }
);
type Utterance = { startMs: number; endMs: number; receivedAt: number; text: string; tooLong: boolean; incomplete?: boolean };
type Delegation = { readonly id: string; readonly offsetMs: number; readonly receivedAt: number; nextOffsetMs?: number };
type DeclinedSpeech = {
  readonly startMs: number;
  readonly offsetMs: number;
  readonly deadline: number;
  readonly preceding: Delegation | undefined;
  endMs: number;
};

function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCloseContinuation(startMs: number, offsetMs: number, endMs: number): boolean {
  return startMs - offsetMs <= SAME_UTTERANCE_PAUSE_MS && startMs - endMs <= SAME_UTTERANCE_PAUSE_MS;
}

function appendTranscript(utterance: Utterance, fragment: Extract<Fragment, { role: "user" }>): void {
  const text = utterance.text + fragment.text;
  utterance.tooLong ||= fragment.tooLong || text.length > MAX_TEXT_LENGTH;
  utterance.text = text.slice(0, MAX_TEXT_LENGTH);
  utterance.endMs = Math.max(utterance.endMs, fragment.endMs);
  utterance.receivedAt = fragment.receivedAt;
}

async function boundedResult(text: string): Promise<string> {
  // Ordinary BPE tokens occupy at least one UTF-8 byte, so short replies
  // already fit. Only load the tokenizer when the fast check is inconclusive.
  if (Buffer.byteLength(text, "utf8") <= MAX_COMMENTARY_TOKENS) return text;
  const encoding = await (commentaryEncoding ??= import("tiktoken")
    .then(({ get_encoding }) => get_encoding("o200k_base")));
  const tokens = encoding.encode_ordinary(text);
  if (tokens.length <= MAX_COMMENTARY_TOKENS) return text;
  for (let count = MAX_COMMENTARY_TOKENS; count > 0; count--) {
    // Streaming decode drops an incomplete final character. Slice the original
    // text and recount since tokenization at the new boundary can change.
    const decoded = new TextDecoder("utf-8", { ignoreBOM: true })
      .decode(encoding.decode(tokens.subarray(0, count)), { stream: true });
    const prefix = text.slice(0, decoded.length);
    if (encoding.encode_ordinary(prefix).length <= MAX_COMMENTARY_TOKENS) return prefix;
  }
  return "";
}

async function replyText(outcome: RealtimeVoiceTurnOutcome, admitted: boolean): Promise<string> {
  switch (outcome.status) {
    case "completed": return outcome.text.trim()
      ? boundedResult(outcome.text)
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

  receive(event: Record<string, unknown>): void {
    if (this.input.signal.aborted) return;
    if (event.type === "session.delegation.created") {
      this.#receiveDelegation(event);
    } else if (event.type === "session.input_transcript.delta" || (!this.#allSpeech && event.type === "session.output_transcript.delta")) {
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
    const { delta, start_ms: startMs, end_ms: endMs, event_id: id } = event;
    if (typeof delta !== "string" || !delta || !isOffset(startMs) || !isOffset(endMs) || endMs <= startMs ||
      typeof id !== "string" || !id || id.length > 512 || this.#fragmentIds.has(id) || this.#fragments.has(id)) return;
    const receivedAt = performance.now();
    if (this.#discardDeclinedContinuation(startMs, endMs, receivedAt) || endMs <= this.#handledThrough) return;
    if (this.#allSpeech && startMs < this.#handledThrough) {
      this.#overlappingThrough = Math.max(this.#overlappingThrough, endMs);
      this.#settle();
      return;
    }
    this.#fragmentIds.add(id);
    if (this.#fragmentIds.size > 512) this.#fragmentIds.delete(this.#fragmentIds.values().next().value!);
    if (!this.#allSpeech && this.#working && role === "user") {
      this.#declinedThrough = Math.max(this.#declinedThrough, endMs);
      return;
    }
    const timing = { startMs, endMs, receivedAt };
    const fragment: Fragment = role === "user" ? {
      ...timing, role, text: delta.slice(0, MAX_TEXT_LENGTH), tooLong: delta.length > MAX_TEXT_LENGTH,
    } : {
      ...timing, role, endsTurn: endMs - startMs > 400 || /[.!?]\s*$/.test(delta),
    };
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
    const { delegation, offset_ms: offsetMs } = event;
    if (!isOffset(offsetMs) || !delegation || typeof delegation !== "object") return;
    const { id, target } = delegation as Record<string, unknown>;
    if (target !== "client" || typeof id !== "string" || !id.trim() || id.length > 512 || this.#delegationIds.has(id)) return;
    if (this.#delegationIds.size >= MAX_DELEGATIONS) { this.input.disconnect(); return; }
    this.#delegationIds.add(id);
    const request = { id, offsetMs, receivedAt: performance.now() };
    if (this.#pending || this.#working) {
      // A declined utterance must not become eligible for a subsequent delegation.
      const declined = this.#match(request);
      const startMs = Math.max(this.#handledThrough, this.#declinedThrough, this.#pending?.offsetMs ?? 0);
      if (this.#allSpeech && offsetMs > startMs) {
        this.#declinedSpeech = {
          startMs, offsetMs, deadline: request.receivedAt + TRANSCRIPT_WAIT_MS, preceding: this.#pending,
          endMs: declined && declined.endMs > startMs ? declined.endMs : offsetMs,
        };
      }
      this.#declinedThrough = Math.max(this.#declinedThrough, offsetMs, declined?.endMs ?? 0);
      if (this.#pending && (this.#allSpeech ? offsetMs > this.#handledThrough : offsetMs > this.#pending.offsetMs)) {
        this.#pending.nextOffsetMs = Math.min(this.#pending.nextOffsetMs ?? offsetMs, offsetMs);
      }
      if (this.#allSpeech && this.#working) this.#forgetSpeechThrough(this.#declinedThrough);
      this.#send(id, "I am still working on the previous request. This request wasn't sent. Please repeat it when the previous one finishes.");
      return;
    }
    this.#pending = request;
    this.#send(id, "", "session.thinking.append");
    this.#settle();
  }

  #match(delegation: Delegation): Utterance | undefined {
    const { offsetMs, nextOffsetMs } = delegation;
    if (offsetMs < this.#handledThrough) return undefined;
    if (this.#allSpeech) return this.#matchAllSpeech(delegation);
    let current: Utterance | undefined;
    let latest: Utterance | undefined;
    let output: Extract<Fragment, { role: "assistant" }> | undefined;
    for (const fragment of this.#fragments.values()) {
      if (fragment.startMs < this.#handledThrough || fragment.startMs > offsetMs + SAME_UTTERANCE_PAUSE_MS) continue;
      if (fragment.role === "assistant") {
        if (fragment.endsTurn) output = fragment;
        continue;
      }
      if (current && fragment.startMs - current.endMs <= SAME_UTTERANCE_PAUSE_MS &&
        !(output && output.startMs >= current.startMs && output.endMs > current.endMs && output.startMs <= fragment.startMs)) {
        appendTranscript(current, fragment);
        current.incomplete ||= fragment.startMs < current.startMs;
      } else {
        current = { ...fragment };
        if (current.startMs <= offsetMs) latest = current;
      }
    }
    if (!latest || !latest.text.trim() || offsetMs - latest.endMs > MAX_SPEECH_LAG_MS ||
      (nextOffsetMs !== undefined && latest.endMs >= nextOffsetMs)) return undefined;
    for (const fragment of this.#fragments.values()) {
      if (fragment.role === "assistant" && fragment.endsTurn && fragment.startMs >= latest.endMs && fragment.startMs <= offsetMs) {
        return undefined;
      }
    }
    if (this.#evictedThrough > this.#handledThrough && latest.startMs - this.#evictedThrough <= SAME_UTTERANCE_PAUSE_MS) {
      return { ...latest, incomplete: true };
    }
    return latest;
  }

  #matchAllSpeech({ offsetMs, receivedAt, nextOffsetMs }: Delegation): Utterance | undefined {
    const deadline = receivedAt + TRANSCRIPT_WAIT_MS;
    let utterance: Utterance | undefined;
    // Audio timestamps select the batch. Live transcript text appends in delivery order.
    for (const fragment of this.#fragments.values()) {
      if (fragment.role !== "user" || fragment.startMs < this.#handledThrough) continue;
      const continuation = fragment.startMs >= offsetMs;
      if (continuation && (!utterance || !isCloseContinuation(fragment.startMs, offsetMs, utterance.endMs) ||
        (nextOffsetMs !== undefined && fragment.startMs >= nextOffsetMs))) continue;
      if (utterance) appendTranscript(utterance, fragment);
      else utterance = { ...fragment };
      // The two handoffs could both refer to a continuation received between their offsets.
      utterance.incomplete ||= fragment.receivedAt > deadline || (continuation && nextOffsetMs !== undefined);
    }
    if (!utterance?.text.trim()) return undefined;
    utterance.tooLong ||= this.#evictedThrough > this.#handledThrough;
    utterance.incomplete ||= this.#overlappingThrough > this.#handledThrough ||
      (nextOffsetMs !== undefined && (nextOffsetMs <= offsetMs || utterance.endMs > nextOffsetMs));
    return utterance;
  }

  #settle(): void {
    clearTimeout(this.#settleTimer);
    const pending = this.#pending;
    if (!pending || this.input.signal.aborted) return;
    const request = this.#match(pending);
    const deadline = pending.receivedAt + TRANSCRIPT_WAIT_MS;
    const readyAt = request ? Math.min(deadline, Math.max(pending.receivedAt, request.receivedAt) + TRANSCRIPT_SETTLE_MS) : deadline;
    const wait = readyAt - performance.now();
    if (wait > 0) {
      this.#settleTimer = setTimeout(() => this.#settle(), Math.ceil(wait));
      this.#settleTimer.unref();
      return;
    }
    this.#pending = undefined;
    this.#working = pending;
    const closesNewSpeech = pending.offsetMs > this.#handledThrough;
    this.#handledThrough = Math.max(this.#handledThrough, pending.offsetMs, request?.endMs ?? 0);
    if (this.#allSpeech) {
      this.#forgetSpeechThrough(Math.max(this.#declinedThrough, closesNewSpeech ? this.#overlappingThrough : 0));
    }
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
