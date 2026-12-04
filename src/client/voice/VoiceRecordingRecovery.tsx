import { useCallback, useEffect, useId, useState } from "react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import type { DialogLayer } from "../components/ui/dialog.js";
import { Button } from "../components/ui/button.js";
import { ConfirmDialog } from "../components/ui/confirm-dialog.js";
import { useVoiceState } from "./VoiceProvider.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import type { NativeRecordingRecovery, NativeRecordingRecoveryCommandContext, NativeVoiceState } from "./native-voice-plugin.js";

/** A saved item is independent of current work; the live recording itself has no recovery controls. */
export function savedRecording(native: NativeVoiceState): NativeRecordingRecovery | null {
  const saved = native.recordingRecovery;
  return saved && native.active?.recording?.id === saved.recordingId &&
    ["validating", "arming", "listening"].includes(native.phase) ? null : saved;
}
export function recordingRecoveryTitle(saved: NativeRecordingRecovery, threads: readonly NormalizedApplicationThreadSummary[]): string {
  return saved.threadTitle?.trim() || threads.find(thread => thread.id === saved.threadId)?.title.text.trim() || (saved.threadId ? "Untitled thread" : "Unknown thread");
}
export function recordingRecoveryLabel(saved: NativeRecordingRecovery): string {
  return saved.stage === "ready" && !saved.hasUnrecognizedAudio ? "Ready to send" : "Saved dictation";
}
export function recordingRecoveryStatus(saved: NativeRecordingRecovery): string {
  if (saved.admission?.cancelled) return "Stopped; checking delivery";
  if (saved.admission?.status === "uncertain") return "Delivery uncertain";
  if (saved.admission?.status === "prepared") return "Waiting to send";
  if (saved.stage === "ready" && saved.captureIncomplete) return "Recording interrupted";
  return ({ interrupted: "Needs transcription", recognizing: "Transcribing…", ready: "Not sent",
    admitting: saved.admission?.status === "reconciling" ? "Checking delivery…" : "Sending…", rejected: "Could not send",
    overflow: "Too long to send", unavailable: "Saved dictation unavailable" })[saved.stage];
}
export function recordingRecoveryContext(native: NativeVoiceState, saved: NativeRecordingRecovery): NativeRecordingRecoveryCommandContext {
  return { expectedConnectionGeneration: native.connectionGeneration, recordingId: saved.recordingId, expectedRecoveryRevision: saved.revision };
}
/**
 * Confirms discarding a saved dictation. It follows the saved item's latest
 * revision and closes itself when that item resolves another way.
 */
export function DiscardSavedDictationDialog({ store, recordingId, onClose, layer }: {
  store: NativeVoiceStore; recordingId: string | null; onClose: () => void; layer?: DialogLayer;
}): React.JSX.Element {
  const native = useVoiceState(store).native;
  const saved = native ? savedRecording(native) : null;
  const target = recordingId !== null && saved?.recordingId === recordingId ? saved : null;
  useEffect(() => { if (recordingId !== null && target === null) onClose(); }, [onClose, recordingId, target]);
  return <ConfirmDialog open={target !== null} onOpenChange={open => { if (!open) onClose(); }} layer={layer}
    title="Discard saved dictation?" tone="danger" confirmLabel="Discard dictation" pendingLabel="Discarding…"
    description={target?.hasUnrecognizedAudio
      ? "Part of this recording hasn't been transcribed. Discarding deletes its audio for good."
      : "Discarding deletes this saved dictation from this device."}
    confirmDisabled={!target?.canDiscard}
    onConfirm={async () => {
      if (!native || !target) return;
      const context = recordingRecoveryContext(native, target);
      await store.run(() => store.plugin.discardRecording(context));
    }} />;
}
const actionClass = "min-h-(--control-touch) min-w-0 px-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-(--disabled-opacity)";

/** Recovery stays available after copying text, including an explicit copy into the original thread's composer. */
export function VoiceRecordingRecovery({ store, threads, onAddedToComposer, confirmLayer }: {
  store: NativeVoiceStore; threads: readonly NormalizedApplicationThreadSummary[]; onAddedToComposer?: () => void;
  /** Stacks the confirmation above the surface holding the recovery controls. */
  confirmLayer?: DialogLayer;
}): React.JSX.Element | null {
  const state = useVoiceState(store);
  const native = state.native;
  const saved = native ? savedRecording(native) : null;
  const id = useId();
  const [copied, setCopied] = useState(false);
  const [discarding, setDiscarding] = useState<string | null>(null);
  const closeDiscard = useCallback(() => setDiscarding(null), []);
  useEffect(() => { setCopied(false); }, [native?.connectionGeneration, saved?.recordingId, saved?.revision]);
  // A confirmation belongs to one saved item; it never reopens for it later.
  if (discarding !== null && saved?.recordingId !== discarding) setDiscarding(null);
  if (!native || !saved) return null;
  const context = recordingRecoveryContext(native, saved);
  const speechPaused = native.settings.audioMode === "realtime";
  const run = (enabled: boolean, action: () => Promise<NativeVoiceState>) => {
    if (state.pending || !enabled) return;
    setCopied(false);
    void store.run(action).catch(() => undefined);
  };
  const offersSend = !saved.hasUnrecognizedAudio && !["rejected", "overflow", "unavailable"].includes(saved.stage);
  const added = state.addedRecording?.recordingId === saved.recordingId && state.addedRecording.expectedRecoveryRevision === saved.revision &&
    state.addedRecording.expectedConnectionGeneration === native.connectionGeneration;
  const target = threads.find(thread => thread.id === saved.threadId);
  const addUnavailableReason = saved.threadId === null ? "Original thread unknown."
    : saved.hasUnrecognizedAudio ? "Finish transcription to add to the composer."
      : target?.inventoryState === "archived" ? "Unarchive the original thread to add text."
        : target && !target.available ? "Original thread unavailable." : null;
  const canAdd = saved.canCopyRecognizedText && !addUnavailableReason && !added;
  const status = recordingRecoveryStatus(saved);
  const reason = saved.reason?.replace(/\.$/, "") === status ? null : saved.reason;
  return <section className="voice-recording-recovery grid gap-3 border-y py-3" aria-labelledby={`${id}-title`}>
    <div className="min-w-0">
      <h3 id={`${id}-title`} className="font-medium">Saved dictation</h3>
      <p className="line-clamp-2 break-words text-sm text-muted-foreground">{recordingRecoveryTitle(saved, threads)}</p>
    </div>
    <div className="grid gap-1 text-sm">
      <p role="status" className={saved.captureIncomplete ? "text-warning" : "text-muted-foreground"}>{status}</p>
      {reason ? <p className="text-muted-foreground">{reason}</p> : null}
      {speechPaused && (saved.hasUnrecognizedAudio || offersSend) ? <p className="text-muted-foreground">Select Input or Speak to resume saved dictation.</p> : null}
      {saved.admission && saved.admission.status !== "rejected" ? <p className="text-muted-foreground">Send checks delivery. Discard only removes this saved copy.</p> : null}
    </div>
    {saved.canCopyRecognizedText ? <div className="grid gap-1">
      <Button variant="outline" className={actionClass} aria-disabled={state.pending || !canAdd || undefined}
      aria-describedby={!added && addUnavailableReason ? `${id}-add-reason` : undefined}
      onClick={() => {
        if (state.pending || !canAdd) return;
        void store.addRecordingToComposer(context).then(onAddedToComposer).catch(() => undefined);
      }}>{added ? "Added to composer" : "Add to composer"}</Button>
      {!added && addUnavailableReason ? <p id={`${id}-add-reason`} className="text-sm text-muted-foreground">{addUnavailableReason}</p> : null}
    </div> : null}
    <div className="grid grid-flow-col auto-cols-fr gap-2">
      {saved.canCopyRecognizedText ? <Button variant="outline" className={actionClass} aria-disabled={state.pending || undefined} onClick={() => {
        if (state.pending) return;
        setCopied(false);
        void store.run(() => store.plugin.copyRecognizedRecordingText(context)).then(() => {
          const current = store.getSnapshot().native;
          if (current?.connectionGeneration === context.expectedConnectionGeneration &&
              current.recordingRecovery?.recordingId === context.recordingId && current.recordingRecovery.revision === context.expectedRecoveryRevision)
            setCopied(true);
        }).catch(() => undefined);
      }}>Copy text</Button> : null}
      <Button variant="destructive-outline" className={actionClass} aria-disabled={state.pending || !saved.canDiscard || undefined}
        onClick={() => { if (!state.pending && saved.canDiscard) setDiscarding(saved.recordingId); }}>Discard</Button>
      {saved.hasUnrecognizedAudio || saved.canRetryRecognition ? <Button variant="outline" className={actionClass} aria-label="Retry recognition" aria-disabled={state.pending || speechPaused || !saved.canRetryRecognition || undefined}
        onClick={() => run(!speechPaused && saved.canRetryRecognition, () => store.plugin.retryRecordingRecognition(context))}>Retry</Button> : null}
      {offersSend ? <Button className={actionClass} aria-disabled={state.pending || speechPaused || !saved.canSend || undefined}
        onClick={() => run(!speechPaused && saved.canSend, () => store.plugin.sendRecoveredRecording(context))}>Send</Button> : null}
    </div>
    {copied ? <p className="text-sm text-muted-foreground" role="status">Copied.</p> : null}
    <DiscardSavedDictationDialog store={store} recordingId={discarding} onClose={closeDiscard} layer={confirmLayer} />
  </section>;
}
