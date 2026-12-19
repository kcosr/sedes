import { MAX_VOICE_REQUEST_TEXT_LENGTH } from "./realtime-voice-reply-tools-port.js";

const SAME_UTTERANCE_PAUSE_MS = 1_000;
const TRANSCRIPT_SETTLE_MS = 500;
export const TRANSCRIPT_WAIT_MS = 2_000;
export const MAX_SPEECH_LAG_MS = 1_500;
const MAX_TEXT_LENGTH = MAX_VOICE_REQUEST_TEXT_LENGTH;
export const MAX_RETAINED_SPEECH_LENGTH = 2 * MAX_TEXT_LENGTH;
export const MAX_FRAGMENTS = 112;
export const MAX_DELEGATIONS = 8_192;
export const SILENT_DECLINE = "No new caller request was found. Nothing was sent to the thread. Apply silently.";

export type Fragment = {
  readonly startMs: number;
  readonly endMs: number;
  readonly receivedAt: number;
} & (
  | { readonly role: "user"; readonly text: string; readonly tooLong: boolean }
  | { readonly role: "assistant"; readonly endsTurn: boolean; readonly nonblank: boolean }
);
export type Utterance = { startMs: number; endMs: number; receivedAt: number; text: string; tooLong: boolean; incomplete?: boolean };
export type Delegation = {
  readonly id: string; readonly offsetMs: number; readonly receivedAt: number;
  readonly guarded: boolean; nextOffsetMs?: number;
};

export type CallerSpeech = { readonly offsetMs: number; readonly callerEndMs: number };
type BusyRange = {
  readonly floor: number; readonly delegation: Delegation; readonly timer: ReturnType<typeof setTimeout>;
  callerEndMs: number;
};

function belongsTo(fragment: Fragment, delegation: Delegation, floor: number): boolean {
  return fragment.role === "user" && fragment.startMs >= floor && fragment.startMs < delegation.offsetMs &&
    fragment.receivedAt <= delegation.receivedAt + TRANSCRIPT_WAIT_MS && !!fragment.text.trim();
}

// A visual event can trigger a handoff without speech. Check the original
// offset independently of grouping, including when a later continuation
// extends the selected text. A whitespace delta cannot refresh an old request.
export function callerSpeechAt(delegation: Delegation, fragments: Iterable<Fragment>, handledThrough: number): CallerSpeech {
  let callerEndMs = 0;
  for (const fragment of fragments) {
    if (belongsTo(fragment, delegation, handledThrough)) callerEndMs = Math.max(callerEndMs, fragment.endMs);
  }
  return { offsetMs: delegation.offsetMs, callerEndMs };
}

/** Once video has been shared, prior frames may affect the rest of the call. */
export class CameraSpeechGuard {
  enabled = false;
  // Keep only timing, separately from the caller text budget. A reply just
  // before the first Share can also have answered a still-buffered question.
  readonly #replyStarts = new Set<number>();
  readonly #busy = new Set<BusyRange>();
  #evictedThrough = 0;

  observe(fragment: Fragment): void {
    if (fragment.role === "user") {
      for (const range of this.#busy) {
        if (belongsTo(fragment, range.delegation, range.floor)) range.callerEndMs = Math.max(range.callerEndMs, fragment.endMs);
      }
      return;
    }
    // Even a single word or number without punctuation can answer a visual question.
    if (!fragment.nonblank) return;
    this.#replyStarts.add(fragment.startMs);
    if (this.#replyStarts.size > MAX_FRAGMENTS) {
      const oldest = this.#replyStarts.values().next().value!;
      this.#replyStarts.delete(oldest);
      this.#evictedThrough = Math.max(this.#evictedThrough, oldest);
    }
  }

  // A refused handoff can precede its transcript. Keep only timing evidence
  // until the original deadline, even when the text range has already closed.
  waitForBusySpeech(delegation: Delegation, floor: number, finish: (callerEndMs: number) => void): void {
    if (this.#busy.size >= MAX_FRAGMENTS) { finish(0); return; }
    const timer = setTimeout(() => {
      this.#busy.delete(range);
      const speech = { offsetMs: delegation.offsetMs, callerEndMs: range.callerEndMs };
      finish(this.declines(speech) ? 0 : speech.callerEndMs);
    }, Math.ceil(transcriptWait(delegation, undefined)));
    timer.unref();
    const range: BusyRange = { delegation, floor, timer, callerEndMs: 0 };
    this.#busy.add(range);
  }

  // A newer request must not claim a late fragment until the earlier busy
  // handoff has either declined that speech or kept it available for grouping.
  earlierBusyWait(offsetMs: number, handledThrough: number): number {
    let wait = 0;
    for (const range of this.#busy) {
      if (range.delegation.offsetMs < offsetMs && range.callerEndMs > handledThrough) {
        wait = Math.max(wait, transcriptWait(range.delegation, undefined));
      }
    }
    return wait;
  }

  close(): void {
    for (const range of this.#busy) clearTimeout(range.timer);
    this.#busy.clear();
  }

  declines({ callerEndMs, offsetMs }: CallerSpeech): boolean {
    if (callerEndMs <= this.#evictedThrough || offsetMs - callerEndMs > MAX_SPEECH_LAG_MS) return true;
    // Use the audio timeline. Another request's answer can arrive while
    // this one settles or waits for an earlier admission to finish.
    for (const startMs of this.#replyStarts) {
      if (startMs >= callerEndMs && startMs <= offsetMs) return true;
    }
    return false;
  }
}

function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isCloseContinuation(startMs: number, offsetMs: number, endMs: number): boolean {
  return startMs - offsetMs <= SAME_UTTERANCE_PAUSE_MS && startMs - endMs <= SAME_UTTERANCE_PAUSE_MS;
}

function appendTranscript(utterance: Utterance, fragment: Extract<Fragment, { role: "user" }>): void {
  const text = utterance.text + fragment.text;
  utterance.tooLong ||= fragment.tooLong || text.length > MAX_TEXT_LENGTH;
  utterance.text = text.slice(0, MAX_TEXT_LENGTH);
  utterance.endMs = Math.max(utterance.endMs, fragment.endMs);
  utterance.receivedAt = fragment.receivedAt;
}

export function readTranscriptFragment(
  event: Record<string, unknown>,
  role: Fragment["role"],
): { id: string; fragment: Fragment } | undefined {
  const { delta, start_ms: startMs, end_ms: endMs, event_id: id } = event;
  if (typeof delta !== "string" || !delta || !isOffset(startMs) || !isOffset(endMs) || endMs <= startMs ||
    typeof id !== "string" || !id || id.length > 512) return;
  const timing = { startMs, endMs, receivedAt: performance.now() };
  return { id, fragment: role === "user" ? {
    ...timing, role, text: delta.slice(0, MAX_TEXT_LENGTH), tooLong: delta.length > MAX_TEXT_LENGTH,
  } : {
    ...timing, role, nonblank: !!delta.trim(), endsTurn: endMs - startMs > 400 || /[.!?]\s*$/.test(delta),
  } };
}

export function readRealtimeDelegation(event: Record<string, unknown>, guarded: boolean): Delegation | undefined {
  const { delegation, offset_ms: offsetMs } = event;
  if (!isOffset(offsetMs) || !delegation || typeof delegation !== "object") return;
  const { id, target } = delegation as Record<string, unknown>;
  if (target !== "client" || typeof id !== "string" || !id.trim() || id.length > 512) return;
  return { id, offsetMs, guarded, receivedAt: performance.now() };
}

export function transcriptWait(delegation: Delegation, request: Pick<Utterance, "receivedAt"> | undefined, waitUntilDeadline = false): number {
  const deadline = delegation.receivedAt + TRANSCRIPT_WAIT_MS;
  const readyAt = request && !waitUntilDeadline
    ? Math.min(deadline, Math.max(delegation.receivedAt, request.receivedAt) + TRANSCRIPT_SETTLE_MS)
    : deadline;
  return readyAt - performance.now();
}

type TranscriptRange = {
  readonly handledThrough: number;
  readonly evictedThrough: number;
  readonly overlappingThrough: number;
  readonly allSpeech: boolean;
};

export function matchRealtimeSpeechInterval(
  { id, offsetMs, receivedAt, nextOffsetMs, guarded }: Delegation,
  fragments: readonly Fragment[],
  { handledThrough, evictedThrough, allSpeech }: Omit<TranscriptRange, "overlappingThrough">,
): {
  request: Utterance | undefined;
  handledThrough: number;
  ambiguous: boolean;
  hasContinuation: boolean;
  retainedContinuationEnd?: number;
} {
  const owned: Fragment[] = [];
  const withContinuation: Fragment[] = [];
  let sawPostOffsetSpeech = false;
  const intervalEnd = Math.max(handledThrough, offsetMs);
  let through = intervalEnd;
  let latePreviousEnd = handledThrough;
  for (const fragment of fragments) {
    if (fragment.endMs <= handledThrough) continue;
    if (fragment.startMs >= offsetMs) {
      if (nextOffsetMs === undefined && fragment.startMs - offsetMs <= SAME_UTTERANCE_PAUSE_MS) {
        withContinuation.push(fragment);
        sawPostOffsetSpeech ||= fragment.role === "user";
      }
      continue;
    }
    if (fragment.startMs >= handledThrough) {
      owned.push(fragment);
      if (nextOffsetMs === undefined) withContinuation.push(fragment);
    } else if (fragment.role === "user") {
      latePreviousEnd = Math.max(latePreviousEnd, fragment.endMs);
    }
    if (fragment.role === "user") through = Math.max(through, fragment.endMs);
  }
  const delegation = { id, offsetMs, receivedAt, guarded };
  const range = { handledThrough, evictedThrough, overlappingThrough: 0, allSpeech };
  const ownedRequest = matchRealtimeSpeech(delegation, owned, range);
  // Close speech can finish the request that triggered the handoff. When an
  // ensuing handoff is known, its offset gives those fragments an interval.
  const extended = ownedRequest && sawPostOffsetSpeech ? matchRealtimeSpeech(delegation, withContinuation, range) : undefined;
  const continuation = ownedRequest && extended && (extended.text !== ownedRequest.text ||
    extended.endMs > ownedRequest.endMs || extended.tooLong !== ownedRequest.tooLong)
    ? extended : undefined;
  const openContinuation = !!continuation && (continuation.receivedAt + TRANSCRIPT_SETTLE_MS > receivedAt + TRANSCRIPT_WAIT_MS ||
    fragments.some(fragment => fragment.role === "user" && fragment.startMs >= offsetMs &&
      fragment.endMs > continuation.endMs && fragment.startMs - continuation.endMs <= SAME_UTTERANCE_PAUSE_MS));
  // Leave post-offset speech available for its own handoff if the proposed
  // continuation is still growing or only covers the start of more speech.
  if (openContinuation) {
    return {
      request: ownedRequest, handledThrough: intervalEnd, ambiguous: true, hasContinuation: true,
      retainedContinuationEnd: continuation.endMs,
    };
  }
  const request = continuation ?? ownedRequest;
  const ambiguous = !!request && (
    (latePreviousEnd > handledThrough && (allSpeech || request.startMs - latePreviousEnd <= SAME_UTTERANCE_PAUSE_MS)) ||
    (nextOffsetMs !== undefined && request.endMs >= nextOffsetMs)
  );
  return { request, handledThrough: Math.max(through, continuation?.endMs ?? 0), ambiguous, hasContinuation: !!continuation };
}

export function matchRealtimeSpeech(
  delegation: Delegation,
  fragments: readonly Fragment[],
  { handledThrough, evictedThrough, overlappingThrough, allSpeech }: TranscriptRange,
): Utterance | undefined {
  const { offsetMs, nextOffsetMs } = delegation;
  if (offsetMs < handledThrough) return undefined;
  if (allSpeech) return matchAllSpeech(delegation, fragments, handledThrough, evictedThrough, overlappingThrough);
  let current: Utterance | undefined;
  let latest: Utterance | undefined;
  let output: Extract<Fragment, { role: "assistant" }> | undefined;
  for (const fragment of fragments) {
    if (fragment.startMs < handledThrough || fragment.startMs > offsetMs + SAME_UTTERANCE_PAUSE_MS) continue;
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
  for (const fragment of fragments) {
    if (fragment.role === "assistant" && fragment.endsTurn && fragment.startMs >= latest.endMs && fragment.startMs <= offsetMs) {
      return undefined;
    }
  }
  if (evictedThrough > handledThrough && latest.startMs - evictedThrough <= SAME_UTTERANCE_PAUSE_MS) {
    return { ...latest, incomplete: true };
  }
  return latest;
}

function matchAllSpeech(
  { offsetMs, receivedAt, nextOffsetMs }: Delegation,
  fragments: Iterable<Fragment>,
  handledThrough: number,
  evictedThrough: number,
  overlappingThrough: number,
): Utterance | undefined {
  const deadline = receivedAt + TRANSCRIPT_WAIT_MS;
  let utterance: Utterance | undefined;
  // Audio timestamps select the batch. Live transcript text appends in delivery order.
  for (const fragment of fragments) {
    if (fragment.role !== "user" || fragment.startMs < handledThrough) continue;
    const continuation = fragment.startMs >= offsetMs;
    if (continuation && (!utterance || !isCloseContinuation(fragment.startMs, offsetMs, utterance.endMs) ||
      (nextOffsetMs !== undefined && fragment.startMs >= nextOffsetMs))) continue;
    if (utterance) appendTranscript(utterance, fragment);
    else utterance = { ...fragment };
    // The two handoffs could both refer to a continuation received between their offsets.
    utterance.incomplete ||= fragment.receivedAt > deadline || (continuation && nextOffsetMs !== undefined);
  }
  if (!utterance?.text.trim()) return undefined;
  utterance.tooLong ||= evictedThrough > handledThrough;
  utterance.incomplete ||= overlappingThrough > handledThrough ||
    (nextOffsetMs !== undefined && (nextOffsetMs <= offsetMs || utterance.endMs > nextOffsetMs));
  return utterance;
}
