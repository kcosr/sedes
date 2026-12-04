import { randomUUID } from "node:crypto";
import type { Tiktoken } from "tiktoken";
import type { RealtimeVoiceDeliveryMode, RealtimeVoiceTurnOutcome } from "./realtime-voice-thread-port.js";

const SAME_UTTERANCE_PAUSE_MS = 1_000;
const TRANSCRIPT_SETTLE_MS = 500;
const TRANSCRIPT_WAIT_MS = 2_000;
const MAX_SPEECH_LAG_MS = 1_500;
const MAX_TEXT_LENGTH = 4_000;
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
  | { readonly role: "user"; readonly text: string; readonly truncated: boolean }
  | { readonly role: "assistant"; readonly endsTurn: boolean }
);
type Utterance = { startMs: number; endMs: number; receivedAt: number; text: string; truncated: boolean };
type Delegation = { readonly id: string; readonly offsetMs: number; readonly receivedAt: number; nextOffsetMs?: number };

function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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
    case "busy": return "Your default thread is busy. Please try again in a moment.";
    case "not_sent": return "I couldn't send that request. Check that your default thread is available.";
    case "resolution_required": return "I couldn't send that request. Open your default thread and resolve the pending input before trying again.";
    case "cancelled": return "The request was cancelled in your default thread.";
    case "interrupted": return "The thread was interrupted. You can check it for details.";
    case "unconfirmed": return admitted
      ? "The default thread received the request, and I could not confirm its reply. Open the thread to check its status."
      : "I could not confirm what happened to that request. Please check the thread before trying again.";
    case "failed": return "The thread could not complete that request. Please check the thread for details.";
  }
}

/** Match delegation offsets to fresh user speech. Assistant audio is only a turn boundary. */
export class RealtimeVoiceConversation {
  readonly #fragments: Fragment[] = [];
  readonly #fragmentIds = new Set<string>();
  readonly #delegationIds = new Set<string>();
  #handledThrough = 0;
  #evictedThrough = 0;
  #declinedThrough = 0;
  #pending: Delegation | undefined;
  #working: Delegation | undefined;
  #settleTimer: ReturnType<typeof setTimeout> | undefined;
  #progressTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly input: {
    readonly signal: AbortSignal;
    readonly submit: (text: string, onAdmitted: (mode: RealtimeVoiceDeliveryMode) => void) => Promise<RealtimeVoiceTurnOutcome>;
    readonly send: (event: Readonly<Record<string, unknown>>) => void;
    readonly disconnect: () => void;
  }) {}

  receive(event: Record<string, unknown>): void {
    if (this.input.signal.aborted) return;
    if (event.type === "session.delegation.created") {
      this.#receiveDelegation(event);
    } else if (event.type === "session.input_transcript.delta" || event.type === "session.output_transcript.delta") {
      this.#receiveFragment(event, event.type === "session.input_transcript.delta" ? "user" : "assistant");
    }
  }

  close(): void {
    clearTimeout(this.#settleTimer);
    clearTimeout(this.#progressTimer);
    this.#fragments.length = 0;
    this.#fragmentIds.clear();
    this.#delegationIds.clear();
    this.#pending = undefined;
    this.#working = undefined;
  }

  #receiveFragment(event: Record<string, unknown>, role: Fragment["role"]): void {
    const { delta, start_ms: startMs, end_ms: endMs, event_id: id } = event;
    if (typeof delta !== "string" || !delta || !isOffset(startMs) || !isOffset(endMs) || endMs <= startMs ||
      typeof id !== "string" || !id || id.length > 512 || this.#fragmentIds.has(id) || endMs <= this.#handledThrough) return;
    this.#fragmentIds.add(id);
    if (this.#fragmentIds.size > 512) this.#fragmentIds.delete(this.#fragmentIds.values().next().value!);
    if (this.#working && role === "user") {
      this.#declinedThrough = Math.max(this.#declinedThrough, endMs);
      return;
    }
    const timing = { startMs, endMs, receivedAt: performance.now() };
    this.#fragments.push(role === "user" ? {
      ...timing, role, text: delta.slice(0, MAX_TEXT_LENGTH), truncated: delta.length > MAX_TEXT_LENGTH,
    } : {
      ...timing, role, endsTurn: endMs - startMs > 400 || /[.!?]\s*$/.test(delta),
    });
    if (this.#fragments.length > MAX_FRAGMENTS) {
      const evicted = this.#fragments.shift()!;
      if (evicted.role === "user") this.#evictedThrough = Math.max(this.#evictedThrough, evicted.endMs);
    }
    this.#settle();
  }

  #receiveDelegation(event: Record<string, unknown>): void {
    const { delegation, offset_ms: offsetMs } = event;
    if (!isOffset(offsetMs) || !delegation || typeof delegation !== "object") return;
    const { id, target } = delegation as Record<string, unknown>;
    if (target !== "client" || typeof id !== "string" || !id.trim() || id.length > 512 || this.#delegationIds.has(id)) return;
    if (this.#delegationIds.size >= MAX_DELEGATIONS) { this.input.disconnect(); return; }
    this.#delegationIds.add(id);
    if (this.#pending || this.#working) {
      // A declined utterance must not become eligible for a subsequent delegation.
      const declined = this.#match({ id, offsetMs, receivedAt: performance.now() });
      this.#declinedThrough = Math.max(this.#declinedThrough, offsetMs, declined?.endMs ?? 0);
      if (this.#pending && offsetMs > this.#pending.offsetMs) {
        this.#pending.nextOffsetMs = Math.min(this.#pending.nextOffsetMs ?? offsetMs, offsetMs);
      }
      this.#send(id, "I am still working on the previous request. Please repeat this one when it finishes.");
      return;
    }
    this.#pending = { id, offsetMs, receivedAt: performance.now() };
    this.#send(id, "", "session.thinking.append");
    this.#settle();
  }

  #match(delegation: Delegation): Utterance | undefined {
    const { offsetMs, nextOffsetMs } = delegation;
    if (offsetMs < this.#handledThrough) return undefined;
    let current: Utterance | undefined;
    let latest: Utterance | undefined;
    let output: Extract<Fragment, { role: "assistant" }> | undefined;
    for (const fragment of this.#fragments) {
      if (fragment.startMs < this.#handledThrough || fragment.startMs > offsetMs + SAME_UTTERANCE_PAUSE_MS) continue;
      if (fragment.role === "assistant") {
        if (fragment.endsTurn) output = fragment;
        continue;
      }
      if (current && fragment.startMs - current.endMs <= SAME_UTTERANCE_PAUSE_MS &&
        !(output && output.startMs >= current.startMs && output.endMs > current.endMs && output.startMs <= fragment.startMs)) {
        current.text += fragment.text;
        current.truncated ||= fragment.truncated || current.text.length > MAX_TEXT_LENGTH || fragment.startMs < current.startMs;
        current.text = current.text.slice(0, MAX_TEXT_LENGTH);
        current.endMs = Math.max(current.endMs, fragment.endMs);
        current.receivedAt = fragment.receivedAt;
      } else {
        current = { ...fragment };
        if (current.startMs <= offsetMs) latest = current;
      }
    }
    if (!latest || !latest.text.trim() || offsetMs - latest.endMs > MAX_SPEECH_LAG_MS ||
      (nextOffsetMs !== undefined && latest.endMs >= nextOffsetMs) ||
      this.#fragments.some(fragment => fragment.role === "assistant" && fragment.endsTurn &&
        fragment.startMs >= latest!.endMs && fragment.startMs <= offsetMs)) return undefined;
    if (this.#evictedThrough > this.#handledThrough && latest.startMs - this.#evictedThrough <= SAME_UTTERANCE_PAUSE_MS) {
      return { ...latest, truncated: true };
    }
    return latest;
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
    this.#handledThrough = Math.max(this.#handledThrough, pending.offsetMs, request?.endMs ?? 0);
    void this.#handle(pending, request);
  }

  async #handle(delegation: Delegation, request: Utterance | undefined): Promise<void> {
    let admitted = false;
    try {
      if (!request || request.truncated) {
        this.#send(delegation.id, "I did not catch the whole request. Could you repeat it?");
        return;
      }
      const outcome = await this.input.submit(request.text.trim(), mode => {
        if (admitted || this.input.signal.aborted || this.#working !== delegation) return;
        admitted = true;
        if (mode === "submit") this.#send(delegation.id, "The default thread received the request.", "session.thinking.append");
        else this.#send(delegation.id, mode === "queue" ? "Queued in your default thread." : "Your steering request is in the default thread.");
        if (this.input.signal.aborted) return;
        this.#progressTimer = setTimeout(() => {
          this.#send(delegation.id, "I’m still waiting for your thread’s reply. Open the thread to check its status.");
        }, PROGRESS_NOTICE_MS);
        this.#progressTimer.unref();
      });
      this.#send(delegation.id, await replyText(outcome, admitted));
    } catch {
      this.#send(delegation.id, await replyText({ status: "unconfirmed" }, admitted));
    } finally {
      clearTimeout(this.#progressTimer);
      this.#working = undefined;
      this.#handledThrough = Math.max(this.#handledThrough, this.#declinedThrough);
      for (let index = this.#fragments.length - 1; index >= 0; index--) {
        if (this.#fragments[index]!.endMs <= this.#handledThrough) this.#fragments.splice(index, 1);
      }
    }
  }

  #send(id: string, content: string, type = "session.commentary.append"): void {
    if (this.input.signal.aborted) return;
    try { this.input.send({ type, event_id: randomUUID(), delegation_id: id, content }); }
    catch { this.input.disconnect(); }
  }
}
