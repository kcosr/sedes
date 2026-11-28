import { Check, LoaderCircle, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ThreadClientStore } from "../../stores/ThreadClientStore.js";
import type { NativeVoiceStore, VoiceClientState } from "../../voice/NativeVoiceStore.js";
import { DISPLAYED_REPLY_MAX_BYTES, nativeThreadTitle } from "../../voice/native-voice-plugin.js";
import { useNativeVoice } from "../../voice/VoiceProvider.js";
import { canEnableVoice } from "../../voice/voice-session.js";

type ReplySource = Pick<ThreadClientStore, "threadId"> & {
  getSnapshot(): { readonly snapshot?: { readonly thread: { readonly title: { readonly text: string } } } };
};
type Feedback =
  | { readonly kind: "idle" | "pending" }
  | { readonly kind: "queued" | "failed"; readonly message: string };

/**
 * Native clients: queues an ended turn's reply for native speech. It renders only
 * while voice is on and speech is configured. Its hooks live here so the turn
 * footer's hook order never depends on voice availability.
 */
export function TurnSpeakAction({ store, turnId, copyText, summaryRevision }: {
  readonly store: ReplySource;
  readonly turnId: string;
  readonly summaryRevision?: number;
  readonly copyText: string | undefined;
}): React.JSX.Element | null {
  const voice = useNativeVoice();
  if (!voice || !copyText) return null;
  return <VoiceTurnSpeak voice={voice} store={store} turnId={turnId} copyText={copyText} summaryRevision={summaryRevision} />;
}

function VoiceTurnSpeak({ voice, store, turnId, copyText, summaryRevision }: {
  readonly voice: NativeVoiceStore;
  readonly store: ReplySource;
  readonly turnId: string;
  readonly summaryRevision?: number;
  readonly copyText: string;
}): React.JSX.Element | null {
  // A primitive snapshot: unrelated voice progress does not re-render every footer.
  const speaks = useSyncExternalStore(voice.subscribe, () => voiceSpeaks(voice.getSnapshot()));
  const [feedback, setFeedback] = useState<Feedback>({ kind: "idle" });
  const inFlight = useRef(false);
  useEffect(() => {
    if (feedback.kind !== "queued" && feedback.kind !== "failed") return undefined;
    const timer = window.setTimeout(() => setFeedback({ kind: "idle" }), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  if (!speaks) return null;

  const play = async () => {
    // A ref, not state: a second tap that arrives before the pending render is ignored too.
    if (inFlight.current) return;
    inFlight.current = true;
    setFeedback({ kind: "pending" });
    try {
      // Read at tap time, so no footer subscribes to the title. Native names the replay's thread with it.
      const threadTitle = nativeThreadTitle(store.getSnapshot().snapshot?.thread.title.text ?? "");
      const reply = summaryRevision === undefined ? boundedFullReply(copyText) :
        { variant: "summary" as const, text: copyText, revision: summaryRevision };
      await voice.speakReply({ threadId: store.threadId, turnId, ...reply,
        ...(threadTitle ? { threadTitle } : {}) });
      // Native can queue or deduplicate the replay.
      setFeedback({ kind: "queued", message: "Queued to play" });
    } catch (error) {
      setFeedback({ kind: "failed", message: speakFailure(error) });
    } finally {
      inFlight.current = false;
    }
  };

  const pending = feedback.kind === "pending";
  return (
    <>
      <button
        type="button"
        className="turn-fork-action"
        aria-label="Play response aloud"
        title="Play response aloud"
        aria-busy={pending || undefined}
        onClick={() => void play()}
      >
        {pending ? (
          <LoaderCircle className="turn-fork-spinner" size={16} aria-hidden="true" />
        ) : feedback.kind === "queued" ? (
          <Check size={16} aria-hidden="true" />
        ) : feedback.kind === "failed" ? (
          <X size={16} aria-hidden="true" />
        ) : (
          <Volume2 size={16} aria-hidden="true" />
        )}
      </button>
      <span className="sr-only" role="status">
        {feedback.kind === "queued" || feedback.kind === "failed" ? feedback.message : ""}
      </span>
    </>
  );
}

function boundedFullReply(text: string): { variant: "full"; text: string; truncated?: true } {
  if (text.length * 3 > DISPLAYED_REPLY_MAX_BYTES) {
    const { read } = new TextEncoder().encodeInto(text, new Uint8Array(DISPLAYED_REPLY_MAX_BYTES));
    if (read < text.length) return { variant: "full", text: text.slice(0, read), truncated: true };
  }
  return { variant: "full", text };
}

/** Manual or Response mode with speech configured; native reports every other readiness gap when tapped. */
function voiceSpeaks({ native }: VoiceClientState): boolean {
  return native !== undefined && native.settings.audioMode !== "off" &&
    canEnableVoice(native.settings, native.speech.credentialConfigured);
}

const speakFailures: Readonly<Record<string, string>> = {
  voice_not_ready: "Voice isn't ready",
  voice_reply_empty: "This response has nothing to read aloud",
  voice_queue_full: "The voice queue is full",
};
function speakFailure(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return (typeof code === "string" ? speakFailures[code] : undefined) ??
    (error instanceof Error && error.message ? error.message : "Playing the response failed");
}
