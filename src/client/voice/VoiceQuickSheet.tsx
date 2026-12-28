import "./voice-sheet.css";
import { useId, useRef, useState } from "react";
import { AudioLines, ChevronRight, MessageSquare, Mic, MicOff, Phone, Repeat2, Settings2, SlidersHorizontal, Volume2 } from "lucide-react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { isAndroidClient } from "../app/client-platform.js";
import { MOBILE_DRAWER_CONTENT_ID } from "../app/navigation-controls.js";
import { navigate, settingsPath, useRoute } from "../app/router.js";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/ui/dialog.js";
import { lockedClass, singleRowClass, SwitchRow, trailClass, VoiceSheetButton, VoiceSheetHeading, VoiceShortcut } from "./VoiceSheetRows.js";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control.js";
import { Separator } from "../components/ui/separator.js";
import { cn } from "../lib/utils.js";
import { useVoiceState } from "./VoiceProvider.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import { canEnableVoice, handsFreeHint, isSpeechMode, resumeVoice, voicePhaseLabel, voiceReadiness, voiceThreadFilterWarning } from "./voice-session.js";
import { nativeThreadTitle, type NativeVoiceSettings } from "./native-voice-plugin.js";
import { ThreadPicker } from "../components/ThreadPicker.js";
import { savedRecording, VoiceRecordingRecovery } from "./VoiceRecordingRecovery.js";
import { voiceRecordingTarget } from "./voice-recording-target.js";
import { VoiceSpeechContent } from "./VoiceSpeechContent.js";
import { CallRouting, DictationEnvironment } from "./VoiceAudioFields.js";
import { VoiceVolume } from "./VoiceVolume.js";
import { VoiceMicrophone } from "./VoiceMicrophone.js";
import { useRealtimeVoiceView } from "./RealtimeVoiceControls.js";
import { FloatingVoiceButton } from "./FloatingVoiceButton.js";

const modes = [
  ["off", "Off", MicOff, "pauses voice. Choose an audio mode to use voice."],
  ["input", "Input", Mic, "keeps replies silent. Only the thread on screen can start recording after a notification."],
  ["speak", "Speak", Volume2, "reads selected notifications aloud."],
  ["realtime", "Realtime", Phone, "uses the Voice bar’s waveform for a GPT call and the handset for your default thread."],
] as const;
/** With the card gone (Off while the bar is hidden), closing returns focus to the view the card sat under; not the composer, whose focus raises the keyboard. */
const viewFocus = () => document.getElementById(MOBILE_DRAWER_CONTENT_ID) ?? Array.from(document.querySelectorAll<HTMLElement>(".application-workspace, .settings-content")).find(element => !element.closest("[inert], [hidden]"));

/** Quick settings show device controls for the current audio mode. */
export function VoiceQuickSheet({ store, threads, open, onOpenChange, closeDrawer }: {
  store: NativeVoiceStore;
  threads: readonly NormalizedApplicationThreadSummary[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  closeDrawer?: () => void;
}): React.JSX.Element {
  const state = useVoiceState(store);
  const [confirmTarget, setConfirmTarget] = useState<string>();
  const [picker, setPicker] = useState<"default" | "start" | "handsFree" | null>(null);
  const pickingTarget = picker === "start" || picker === "handsFree";
  const handsFreeId = useId();
  const pickerGeneration = useRef<number | null>(null);
  const route = useRoute();
  const native = state.native;
  const settings = native?.settings;
  const realtime = useRealtimeVoiceView(native, threads);
  const saved = native ? savedRecording(native) : null;
  // A dismissed sheet or lost connection must not reopen its picker on the next visit.
  const canStart = native && isSpeechMode(native.settings.audioMode) && native.actions.canStart && native.active === null;
  if (picker && (!open || native?.connectionGeneration !== pickerGeneration.current || (pickingTarget && !canStart) || (picker === "handsFree" && saved))) setPicker(null);
  // A pending write locks controls with aria-disabled, not disabled: a disabled control drops focus to the page.
  const locked = state.pending || undefined;
  const update = (patch: Partial<NativeVoiceSettings>) => { if (!state.pending) void store.update(patch).catch(() => undefined); };
  const filterWarning = settings ? voiceThreadFilterWarning(settings) : null;
  const message = state.uncertainInputWarning ?? state.error;
  const realtimeStatus = realtime && native?.realtime.phase !== "idle" && realtime.title
    ? `${realtime.status} · ${realtime.title}` : realtime?.status;
  const handsFree = native?.active?.continuous === true;
  const recording = native?.phase === "listening" ? native.active?.recording : null;
  const activity = native?.active && voicePhaseLabel(native.phase, native.active.interruption?.armed);
  const [status, tone] = message ? [message, "warning"] : !native ? [state.loading ? "Connecting voice to this server…" : "Voice could not connect to this server.", "warning"]
    : realtime ? [realtimeStatus, realtime.tone] : native.readiness === "storageUnavailable" ? [voiceReadiness(native.readiness), "warning"]
      : native.settings.audioMode === "off" ? ["Voice off", "muted"] : !native.ready ? [voiceReadiness(native.readiness), "warning"]
        : filterWarning ? [filterWarning, "warning"] : [activity ?? "Ready", handsFree ? "hands-free" : "success"];
  const mode = settings ? modes.find(([value]) => value === settings.audioMode)! : undefined;
  const speechBlocked = native && !isSpeechMode(native.settings.audioMode) && !canEnableVoice(native.settings, native.speech.credentialConfigured);
  const defaultThread = settings?.voiceThreadTitle ?? (settings?.voiceThreadId
    ? threads.find(thread => thread.id === settings.voiceThreadId)?.title.text.trim() || "Untitled thread" : "Choose thread");
  const visibleThreadId = route.name === "thread" ? route.threadId : null;
  const startTarget = open && canStart ? voiceRecordingTarget(threads, native, visibleThreadId) : undefined;
  const speechMode = settings && isSpeechMode(settings.audioMode);
  const startKey = canStart && !saved && startTarget ? native.connectionGeneration + ":" + startTarget.threadId : undefined;
  if (confirmTarget && confirmTarget !== startKey) setConfirmTarget(undefined);
  const start = (kind: "start" | "handsFree", target = startTarget) => {
    if (!canStart || state.pending || (kind === "handsFree" && saved)) return;
    const expectedConnectionGeneration = native.connectionGeneration;
    if (!target) { pickerGeneration.current = expectedConnectionGeneration; setPicker(kind); return; }
    void store.run(() => store.plugin.startManualListen({ expectedConnectionGeneration, ...(kind === "handsFree" && { continuous: true }),
      threadId: target.threadId, threadTitle: nativeThreadTitle(target.threadTitle ?? "") ?? undefined }))
      .then(() => onOpenChange(false)).catch(() => undefined);
  };
  const setDefault = (thread: NormalizedApplicationThreadSummary | null) => {
    const generation = pickerGeneration.current;
    if (generation === null || picker !== "default") return;
    void store.update(current => {
      if (current.connectionGeneration !== generation) throw new Error("Voice connection changed. Choose the thread again.");
      return { voiceThreadId: thread?.id ?? null, voiceThreadTitle: thread ? nativeThreadTitle(thread.title.text) : null };
    }).catch(() => undefined);
  };
  const repeat = native && speechMode && (recording || handsFree
    ? <VoiceShortcut rearm label="Rearm after each send" checked={handsFree} locked={locked || !recording || !native.actions.canSend}
        description={recording ? handsFreeHint(native.settings) : "Change while recording. Use Stop to end rearming during a reply."}
        onClick={() => {
          if (!recording || !native.actions.canSend) return;
          void store.run(() => store.plugin.setContinuousDictation({ expectedConnectionGeneration: native.connectionGeneration,
            recordingId: recording.id, enabled: !handsFree })).catch(() => undefined);
        }}><Repeat2 aria-hidden="true" /></VoiceShortcut>
    : <VoiceShortcut rearm label="Rearm after each send" locked={locked || !canStart || !!saved}
        expanded={startKey ? !!confirmTarget : undefined}
        description={saved ? "Resolve saved dictation first." : !canStart ? "Available when ready to record."
          : startKey ? "Show recording options for " + (startTarget?.threadTitle || "Untitled thread") : "Choose a thread to start recording."}
        onClick={() => {
          if (startKey) setConfirmTarget(confirmTarget ? undefined : startKey);
          else start("handsFree");
        }}><Repeat2 aria-hidden="true" /></VoiceShortcut>);
  const defaultRow = native && <VoiceSheetButton label="Default thread" choice={defaultThread} locked={locked}
    onClick={() => { pickerGeneration.current = native.connectionGeneration; setPicker("default"); }} />;
  const nestedLayer = closeDrawer ? "blocking" : "over-dialog";
  const settingsRow = <SettingsRow onClick={() => {
    onOpenChange(false);
    navigate(settingsPath("voice"), { onCommit: closeDrawer });
  }} />;
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent layout="sheet" layer={closeDrawer ? "over-dialog" : "dialog"} className="voice-sheet" fallbackFocus={viewFocus}
      onEscapeKeyDown={event => {
        if (event.target instanceof Element && event.target.closest("[data-voice-volume-editor]")) event.preventDefault();
      }}>
      <DialogHeader>
        <DialogTitle>Voice</DialogTitle>
        {repeat}
        {open && native && <FloatingVoiceButton compact store={store} connectionGeneration={native.connectionGeneration} />}
        <DialogDescription className="voice-sheet-status" data-tone={tone} role="status">{status}</DialogDescription>
      </DialogHeader>
      {native && settings && mode ? <>
        <div className="grid gap-2">
          <SegmentedControl aria-label="Audio mode" className="voice-sheet-modes h-13 w-full" value={settings.audioMode}
            onValueChange={value => update({ audioMode: value as NativeVoiceSettings["audioMode"] })}>
            {/* Segments rove their tab stop, so the dialog's first-field focus would skip them: start on the selected one. */}
            {modes.map(([value, label, Icon]) => <SegmentedControlItem key={value} value={value} className={cn("gap-1.5 px-1.5", lockedClass)}
              disabled={speechBlocked && isSpeechMode(value)} aria-disabled={locked} data-autofocus={value === settings.audioMode ? "" : undefined}>
              <Icon className="hidden size-(--icon-md) min-[380px]:block" aria-hidden="true" />{label}</SegmentedControlItem>)}
          </SegmentedControl>
          <p className={speechBlocked && settings.audioMode === "off" ? "voice-sheet-help" : "sr-only"}><strong>{mode[1]}</strong> {speechBlocked && settings.audioMode === "off" ? "pauses voice. Set up speech in All voice settings to use Input or Speak." : mode[3]}</p>
          {isSpeechMode(settings.audioMode) && native.actions.canResume ? <Button className={cn("h-(--control-touch) w-full", lockedClass)} aria-disabled={locked}
            onClick={() => { if (!state.pending) void resumeVoice(store).catch(() => undefined); }}>Resume voice</Button> : null}
          {native?.readiness === "storageUnavailable" ? <Button className={cn("h-(--control-touch) w-full", lockedClass)} aria-disabled={locked}
            onClick={() => { if (!state.pending) void store.reconnect().catch(() => undefined); }}>Retry voice connection</Button> : null}
        </div>
        <VoiceRecordingRecovery store={store} threads={threads} onAddedToComposer={() => { onOpenChange(false); closeDrawer?.(); }} confirmLayer={nestedLayer} />
        {!realtime && (native.actions.keepListeningBlockedReason === "saved_recording_pending" ? <p className="voice-sheet-help">Resolve saved dictation first to enable Keep listening for the current recording.</p>
          : settings.keepListeningByDefault && saved && !native.actions.canStart ? <p className="voice-sheet-help">Resolve saved dictation first or turn on Auto-send after silence.</p> : null)}
        {saved?.admission && canStart ? <Button variant="outline" disabled={state.pending} onClick={() => start("start")}>Start new recording</Button> : null}
        {confirmTarget && startTarget && <div className="grid min-w-0 gap-1.5">
          <Button variant="outline" className={cn("h-(--control-touch) min-w-0 justify-start", lockedClass)}
            aria-label="Start recording" aria-describedby={handsFreeId + "-target " + handsFreeId + "-hint"}
            aria-disabled={locked} onClick={() => start("handsFree")}>
            <Repeat2 className="text-(--purple-text)" aria-hidden="true" />Start recording
            <span id={handsFreeId + "-target"} className="ms-auto truncate text-muted-foreground">
              {startTarget.threadTitle?.trim() || "Untitled thread"}
            </span>
          </Button>
          <p id={handsFreeId + "-hint"} className="voice-sheet-help">{handsFreeHint(settings)}</p>
        </div>}
        <div className="voice-options -mx-3 -mt-2 flex min-w-0 flex-col">
          {speechMode && <>
            <VoiceSheetHeading icon={Mic}>Recording</VoiceSheetHeading>
            <SwitchRow label="Record after notifications" checked={settings.autoListen} locked={locked}
              onCheckedChange={autoListen => update({ autoListen })} />
            {isAndroidClient() && settings.audioMode === "speak" && <SwitchRow label="Interrupt spoken replies"
              description="The mic can listen during replies, even when locked."
              checked={settings.interruptByVoice === true} locked={locked} onCheckedChange={interruptByVoice => update({ interruptByVoice })} />}
            <SwitchRow label="Auto-send after silence" checked={!settings.keepListeningByDefault} locked={locked}
              onCheckedChange={enabled => update({ keepListeningByDefault: !enabled })} />
            {isAndroidClient() && <DictationEnvironment native={native} store={store} pending={state.pending} quick />}
            <SwitchRow label="Recording cues" checked={settings.recognitionCues} locked={locked}
              onCheckedChange={recognitionCues => update({ recognitionCues })} />
            {isAndroidClient() && <SwitchRow label="Announce recording thread" checked={settings.announceRecordingThread} locked={locked}
              onCheckedChange={announceRecordingThread => update({ announceRecordingThread })} />}
            <VoiceSheetHeading icon={MessageSquare}>Threads</VoiceSheetHeading>
            {defaultRow}
            <SwitchRow label="Pin default thread" checked={settings.pinDefaultVoiceThread} locked={locked}
              onCheckedChange={pinDefaultVoiceThread => update({ pinDefaultVoiceThread })} />
            {settings.audioMode === "speak" && <>
              <SwitchRow label="Only play from default thread" description={settings.voiceThreadId ? undefined : "Choose a default thread first"}
                checked={settings.onlyVoiceThread} locked={locked} onCheckedChange={onlyVoiceThread => update({ onlyVoiceThread })} />
              <VoiceSheetHeading icon={Volume2}>Playback</VoiceSheetHeading>
              <div className="mx-3">
                <VoiceSpeechContent value={settings.readAloud} pending={state.pending} onChange={readAloud => update({ readAloud })} />
              </div>
              <VoiceVolume setting="ttsGain" native={native} store={store} pending={state.pending} quick />
            </>}
          </>}
          {realtime && <>
            <VoiceSheetHeading icon={MessageSquare}>Threads</VoiceSheetHeading>
            {defaultRow}
          </>}
          {(speechMode || realtime) && <>
            <VoiceSheetHeading icon={realtime ? AudioLines : SlidersHorizontal}>Audio</VoiceSheetHeading>
            {realtime && <VoiceVolume setting="realtimeGain" native={native} store={store} pending={state.pending} quick />}
            {realtime && isAndroidClient() ? <CallRouting store={store} native={native} pending={state.pending} quick />
              : open && <VoiceMicrophone store={store} native={native} pending={state.pending} quick />}
          </>}
          <Separator className="mx-3 my-1 data-[orientation=horizontal]:w-auto" />
          {settingsRow}
        </div>
      </> : <div className="-mx-3 -mt-2 flex flex-col">{settingsRow}</div>}
      <ThreadPicker threads={threads} open={picker !== null} onOpenChange={open => { if (!open) setPicker(null); }}
        title={pickingTarget ? "Choose target thread" : "Default thread"}
        description={picker === "handsFree" ? "Choose a thread to start recording and rearm after each send." : picker === "start" ? "Choose a thread and start recording."
          : realtime ? "Saved on this device. Changes apply to your next default thread call." : "Used when pinned or when no thread is visible."} layer={nestedLayer}
        selectedThreadId={pickingTarget ? native?.nextRecordingTarget?.threadId : settings?.voiceThreadId}
        pinned={pickingTarget ? { threadId: visibleThreadId, label: "This thread" } : { threadId: settings?.voiceThreadId ?? null, label: "Current default thread" }}
        onClear={picker === "default" && realtime && settings?.voiceThreadId ? () => setDefault(null) : undefined}
        onSelect={thread => {
          if (picker === "default") return setDefault(thread);
          if (pickingTarget && pickerGeneration.current === native?.connectionGeneration)
            start(picker, { threadId: thread.id, threadTitle: thread.title.text, source: "explicit" });
        }} />
    </DialogContent>
  </Dialog>;
}

function SettingsRow({ onClick }: { onClick: () => void }) {
  return <button type="button" className={singleRowClass} onClick={onClick}>
    <Settings2 aria-hidden="true" /><span className="min-w-0 flex-1">All voice settings</span><ChevronRight className={trailClass} aria-hidden="true" />
  </button>;
}
