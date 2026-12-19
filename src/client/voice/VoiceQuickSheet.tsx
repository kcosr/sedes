import "./voice-sheet.css";
import { useRef, useState } from "react";
import { Bell, ChevronRight, CircleDollarSign, Ear, Headphones, Infinity as InfinityIcon, ListFilter, Lock, Merge, MessageSquare, Mic, MicOff, Phone, Pin, Repeat2, Settings2, Video, Volume2 } from "lucide-react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { isAndroidClient, isElectronClient } from "../app/client-platform.js";
import { MOBILE_DRAWER_CONTENT_ID } from "../app/navigation-controls.js";
import { navigate, settingsPath, useRoute } from "../app/router.js";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/ui/dialog.js";
import { eyebrowClass } from "../components/ui/floating.js";
import { lockedClass, singleRowClass, SwitchRow, trailClass, VoiceSheetButton } from "./VoiceSheetRows.js";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control.js";
import { Separator } from "../components/ui/separator.js";
import { cn } from "../lib/utils.js";
import { useVoiceState } from "./VoiceProvider.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import { canEnableVoice, firstUpdateOverride, isSpeechMode, resumeVoice, voiceReadiness, voiceThreadFilterWarning } from "./voice-session.js";
import { nativeThreadTitle, type NativeDictationEnvironment, type NativeVoiceSettings } from "./native-voice-plugin.js";
import { ThreadPicker } from "../components/ThreadPicker.js";
import { savedRecording, VoiceRecordingRecovery } from "./VoiceRecordingRecovery.js";
import { voiceRecordingTarget } from "./voice-recording-target.js";
import { VoiceSpeechContent } from "./VoiceSpeechContent.js";
import type { ApplicationPreferenceControls } from "../components/settings/use-account-preferences.js";
import { RealtimeQuickSettings, VoiceSheetHeading } from "./RealtimeQuickSettings.js";
import { VoiceMicrophone } from "./VoiceMicrophone.js";
import { useRealtimeVideoSettings, useRealtimeVoiceView } from "./RealtimeVoiceControls.js";
import { useShowCallCost } from "./voice-bar-preference.js";

const modes = [
  ["off", "Off", MicOff, "pauses voice. Choose an audio mode to use voice."],
  ["input", "Input", Mic, "keeps replies silent. Auto-listen applies only to the thread on screen."],
  ["speak", "Speak", Volume2, "reads selected notifications aloud."],
  ["realtime", "Realtime", Phone, "uses the Voice bar’s waveform for a GPT call and the handset for your default thread."],
] as const;
const environments = [["quiet", "Quiet"], ["everyday", "Everyday"], ["loud", "Loud"]] as const;
/** With the card gone (Off while the bar is hidden), closing returns focus to the view the card sat under; not the composer, whose focus raises the keyboard. */
const viewFocus = () => document.getElementById(MOBILE_DRAWER_CONTENT_ID) ?? Array.from(document.querySelectorAll<HTMLElement>(".application-workspace, .settings-content")).find(element => !element.closest("[inert], [hidden]"));

/** Quick settings use the same account and device controls as Settings → Voice. */
export function VoiceQuickSheet({ store, threads, open, onOpenChange, closeDrawer, applicationPreferences }: {
  applicationPreferences?: ApplicationPreferenceControls;
  store: NativeVoiceStore;
  threads: readonly NormalizedApplicationThreadSummary[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  closeDrawer?: () => void;
}): React.JSX.Element {
  const state = useVoiceState(store);
  const [showCallCost, setShowCallCost] = useShowCallCost();
  const video = useRealtimeVideoSettings();
  const [picker, setPicker] = useState<"default" | "start" | null>(null);
  const pickerGeneration = useRef<number | null>(null);
  const route = useRoute();
  const native = state.native;
  const settings = native?.settings;
  const realtime = useRealtimeVoiceView(native, threads);
  const saved = native ? savedRecording(native) : null;
  // A dismissed sheet or lost connection must not reopen its picker on the next visit.
  if (picker && (!open || !native || native.connectionGeneration !== pickerGeneration.current || (picker === "start" && (realtime || native.active !== null)))) setPicker(null);
  // A pending write locks controls with aria-disabled, not disabled: a disabled control drops focus to the page.
  const locked = state.pending || undefined;
  const update = (patch: Partial<NativeVoiceSettings>) => { if (!state.pending) void store.update(patch).catch(() => undefined); };
  const filterWarning = settings ? voiceThreadFilterWarning(settings) : null;
  const message = state.uncertainInputWarning ?? state.error;
  const realtimeStatus = realtime && native?.realtime.phase !== "idle" && realtime.title
    ? `${realtime.status} · ${realtime.title}` : realtime?.status;
  const [status, tone] = message ? [message, "warning"] : !native ? [state.loading ? "Connecting voice to this server…" : "Voice could not connect to this server.", "warning"]
    : realtime ? [realtimeStatus, realtime.tone] : native.readiness === "storageUnavailable" ? [voiceReadiness(native.readiness), "warning"]
      : native.settings.audioMode === "off" ? ["Voice off", "muted"] : native.ready
        ? filterWarning ? [filterWarning, "warning"] : ["Ready", "success"] : [voiceReadiness(native.readiness), "warning"];
  const mode = settings ? modes.find(([value]) => value === settings.audioMode)! : undefined;
  const speechBlocked = native && !isSpeechMode(native.settings.audioMode) && !canEnableVoice(native.settings, native.speech.credentialConfigured);
  const defaultThread = settings?.voiceThreadTitle ?? (settings?.voiceThreadId
    ? threads.find(thread => thread.id === settings.voiceThreadId)?.title.text.trim() || "Untitled thread" : "Choose thread");
  const visibleThreadId = route.name === "thread" ? route.threadId : null;
  const start = () => {
    if (realtime || state.pending || !native?.actions.canStart) return;
    const target = voiceRecordingTarget(threads, native, visibleThreadId);
    if (!target) { pickerGeneration.current = native.connectionGeneration; setPicker("start"); return; }
    const context = { expectedConnectionGeneration: native.connectionGeneration };
    void store.run(() => store.plugin.startManualListen({ ...context, threadId: target.threadId, threadTitle: nativeThreadTitle(target.threadTitle ?? "") ?? undefined }))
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
  const nestedLayer = closeDrawer ? "blocking" : "over-dialog";
  const settingsRow = <SettingsRow onClick={() => {
    onOpenChange(false);
    navigate(settingsPath("voice"), { onCommit: closeDrawer });
  }} />;
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent layout="sheet" layer={closeDrawer ? "over-dialog" : "dialog"} className="voice-sheet" fallbackFocus={viewFocus}>
      <DialogHeader>
        <DialogTitle>Voice</DialogTitle>
        <DialogDescription className="voice-sheet-status" data-tone={tone} role="status">{status}</DialogDescription>
      </DialogHeader>
      {native && settings && mode ? <>
        <div className="grid gap-2">
          <p className={cn(eyebrowClass, "text-muted-foreground")} aria-hidden="true">Audio mode</p>
          <SegmentedControl aria-label="Audio mode" className="voice-sheet-modes h-13 w-full" value={settings.audioMode}
            onValueChange={value => update({ audioMode: value as NativeVoiceSettings["audioMode"] })}>
            {/* Segments rove their tab stop, so the dialog's first-field focus would skip them: start on the selected one. */}
            {modes.map(([value, label, Icon]) => <SegmentedControlItem key={value} value={value} className={cn("gap-1.5 px-1.5", lockedClass)}
              disabled={speechBlocked && isSpeechMode(value)} aria-disabled={locked} data-autofocus={value === settings.audioMode ? "" : undefined}>
              <Icon className="hidden size-(--icon-md) min-[380px]:block" aria-hidden="true" />{label}</SegmentedControlItem>)}
          </SegmentedControl>
          <p className={realtime ? "sr-only" : "voice-sheet-help"}><strong>{mode[1]}</strong> {speechBlocked && settings.audioMode === "off" ? "pauses voice. Set up speech in All voice settings to use Input or Speak." : mode[3]}</p>
          {settings.audioMode === "speak" ? <>
            <SwitchRow icon={<Volume2 aria-hidden="true" />} label="Announce events" description="Speak the event and thread title"
              checked={settings.announceEvents} locked={locked} onCheckedChange={announceEvents => update({ announceEvents })} />
            <VoiceSpeechContent value={settings.readAloud} pending={state.pending} onChange={readAloud => update({ readAloud })} />
          </> : null}
          {isSpeechMode(settings.audioMode) && native.actions.canResume ? <Button className={cn("h-(--control-touch) w-full", lockedClass)} aria-disabled={locked}
            onClick={() => { if (!state.pending) void resumeVoice(store).catch(() => undefined); }}>Resume voice</Button> : null}
          {native?.readiness === "storageUnavailable" ? <Button className={cn("h-(--control-touch) w-full", lockedClass)} aria-disabled={locked}
            onClick={() => { if (!state.pending) void store.reconnect().catch(() => undefined); }}>Retry voice connection</Button> : null}
        </div>
        <VoiceRecordingRecovery store={store} threads={threads} onAddedToComposer={() => { onOpenChange(false); closeDrawer?.(); }} confirmLayer={nestedLayer} />
        {!realtime && (native.actions.keepListeningBlockedReason === "saved_recording_pending" ? <p className="voice-sheet-help">Resolve saved dictation first to enable Keep listening for the current recording.</p>
          : settings.keepListeningByDefault && saved && !native.actions.canStart ? <p className="voice-sheet-help">Resolve saved dictation first to start with Keep listening.</p> : null)}
        {!realtime && saved?.admission && native.actions.canStart ? <Button variant="outline" disabled={state.pending} onClick={start}>Start new recording</Button> : null}
        {!realtime && isAndroidClient() && native.speech.dictationEnvironment && <div className="grid gap-2">
          <p className={cn(eyebrowClass, "text-muted-foreground")} aria-hidden="true">Dictation environment</p>
          <SegmentedControl aria-label="Dictation environment" className="voice-sheet-modes h-12 w-full" value={native.speech.dictationEnvironment.preset}
            onValueChange={value => {
              if (!state.pending) void store.setDictationEnvironment(value as NativeDictationEnvironment).catch(() => undefined);
            }}>
            {environments.map(([value, label]) => <SegmentedControlItem key={value} value={value} aria-disabled={locked}
              className={cn("px-1.5", lockedClass)}>{label}</SegmentedControlItem>)}
          </SegmentedControl>
          {native.active && <p className="voice-sheet-help">Changes apply to the next recording.</p>}
        </div>}
        <div className="-mx-3 -mt-2 flex flex-col">
          {!realtime && <>
          <SwitchRow icon={<Bell aria-hidden="true" />} label="Recognition cues" description="Recording and result tones"
            checked={settings.recognitionCues} locked={locked} onCheckedChange={recognitionCues => update({ recognitionCues })} />
          {isAndroidClient() && settings.audioMode === "speak" && <SwitchRow icon={<Mic aria-hidden="true" />} label="Interrupt by voice"
            wrap description="Listen during replies, even when locked. A pause sends unless Keep listening is on. Bluetooth speakers can use the phone mic."
            checked={settings.interruptByVoice === true} locked={locked} onCheckedChange={interruptByVoice => update({ interruptByVoice })} />}
          <SwitchRow icon={<Ear aria-hidden="true" />} label="Auto-listen" description="Eligible notifications reopen the mic"
            checked={settings.autoListen} locked={locked} onCheckedChange={autoListen => update({ autoListen })} />
          {settings.audioMode === "speak" && settings.readAloud === "messages" && <SwitchRow icon={<Repeat2 aria-hidden="true" />} label="Wait for first update"
            wrap description={firstUpdateOverride(settings) ?? "Pause continuous dictation for spoken turn progress"}
            checked={settings.waitForFirstUpdate} locked={locked} onCheckedChange={waitForFirstUpdate => update({ waitForFirstUpdate })} />}
          <SwitchRow icon={<InfinityIcon aria-hidden="true" />} label="Keep listening by default" description="New manual and auto-listen recordings"
            checked={settings.keepListeningByDefault} locked={locked} onCheckedChange={keepListeningByDefault => update({ keepListeningByDefault })} />
          {isAndroidClient() && <SwitchRow icon={<Headphones aria-hidden="true" />} label="Announce recording thread" description="On headset or notification starts"
            checked={settings.announceRecordingThread} locked={locked} onCheckedChange={announceRecordingThread => update({ announceRecordingThread })} />}
          <SwitchRow icon={<Merge aria-hidden="true" />} label="Follow composer mode" description="Use its Steer or Queue choice"
            checked={settings.followComposerMode} locked={locked} onCheckedChange={followComposerMode => update({ followComposerMode })} />
          <SwitchRow icon={<Pin aria-hidden="true" />} label="Pin default thread" description="Use this initial recording target"
            checked={settings.pinDefaultVoiceThread} locked={locked} onCheckedChange={pinDefaultVoiceThread => update({ pinDefaultVoiceThread })} />
          <SwitchRow icon={<ListFilter aria-hidden="true" />} label="Only play from default thread"
            description={settings.voiceThreadId ? "Limit automatic playback to this thread" : "Choose a default thread first"}
            checked={settings.onlyVoiceThread} locked={locked} onCheckedChange={onlyVoiceThread => update({ onlyVoiceThread })} />
          </>}
          {realtime && <>
            {open && applicationPreferences && <RealtimeQuickSettings key={native.connectionGeneration} controls={applicationPreferences} layer={nestedLayer} />}
            <VoiceSheetHeading>This device</VoiceSheetHeading>
            <SwitchRow icon={<CircleDollarSign aria-hidden="true" />} label="Show call cost"
              description="Estimated voice cost on the Voice bar" wrap checked={showCallCost} onCheckedChange={setShowCallCost} />
            {video && <SwitchRow icon={<Video aria-hidden="true" />} {...video.support} wrap
              description="Offer Camera on new calls. Tap Share camera to start sharing." />}
            {video?.screenOff && <SwitchRow icon={<Lock aria-hidden="true" />} {...video.screenOff} wrap />}
          </>}
          <VoiceSheetButton icon={<MessageSquare aria-hidden="true" />} label="Default thread" choice={defaultThread} locked={locked}
            onClick={() => { pickerGeneration.current = native.connectionGeneration; setPicker("default"); }} />
          {realtime && isAndroidClient() && <SwitchRow icon={<Bell aria-hidden="true" />} label="Recognition cues"
            description="Play tones at the start and end of new calls" wrap checked={settings.recognitionCues} locked={locked}
            onCheckedChange={recognitionCues => update({ recognitionCues })} />}
          {realtime && open && isElectronClient() && <VoiceMicrophone store={store} native={native} pending={state.pending} quick />}
          <Separator className="mx-3 my-1 data-[orientation=horizontal]:w-auto" />
          {settingsRow}
        </div>
      </> : <div className="-mx-3 -mt-2 flex flex-col">{settingsRow}</div>}
      <ThreadPicker threads={threads} open={picker !== null} onOpenChange={open => { if (!open) setPicker(null); }}
        title={picker === "start" ? "Choose target thread" : "Default thread"}
        description={picker === "start" ? "Choose a thread and start recording." : realtime ? "Saved on this device. Changes apply to your next default thread call." : "Used when pinned or when no thread is visible."} layer={nestedLayer}
        selectedThreadId={picker === "start" ? native?.nextRecordingTarget?.threadId : settings?.voiceThreadId}
        pinned={picker === "start" ? { threadId: visibleThreadId, label: "This thread" } : { threadId: settings?.voiceThreadId ?? null, label: "Current default thread" }}
        onClear={picker === "default" && realtime && settings?.voiceThreadId ? () => setDefault(null) : undefined}
        onSelect={thread => {
          if (picker === "default") return setDefault(thread);
          const expectedConnectionGeneration = pickerGeneration.current;
          if (expectedConnectionGeneration !== null && picker === "start" && !realtime) {
            const target = { threadId: thread.id, threadTitle: nativeThreadTitle(thread.title.text) ?? undefined };
            void store.run(() => store.plugin.startManualListen({ expectedConnectionGeneration, ...target })).then(() => onOpenChange(false)).catch(() => undefined);
          }
        }} />
    </DialogContent>
  </Dialog>;
}

function SettingsRow({ onClick }: { onClick: () => void }) {
  return <button type="button" className={singleRowClass} onClick={onClick}>
    <Settings2 aria-hidden="true" /><span className="min-w-0 flex-1">All voice settings</span><ChevronRight className={trailClass} aria-hidden="true" />
  </button>;
}
