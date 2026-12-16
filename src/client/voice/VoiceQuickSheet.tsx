import "./voice-sheet.css";
import { useId, useRef, useState, type ReactNode } from "react";
import { Bell, ChevronRight, Ear, Headphones, Infinity as InfinityIcon, ListFilter, Merge, MessageSquare, Mic, MicOff, Phone, Pin, Repeat2, Settings2, Volume2 } from "lucide-react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { isAndroidClient } from "../app/client-platform.js";
import { MOBILE_DRAWER_CONTENT_ID } from "../app/navigation-controls.js";
import { navigate, settingsPath, useRoute } from "../app/router.js";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/ui/dialog.js";
import { eyebrowClass } from "../components/ui/floating.js";
import { menuSheetRowClass } from "../components/ui/menu-sheet.js";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control.js";
import { Separator } from "../components/ui/separator.js";
import { Switch } from "../components/ui/switch.js";
import { cn } from "../lib/utils.js";
import { useVoiceState } from "./VoiceProvider.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import { canEnableVoice, firstUpdateOverride, isSpeechMode, resumeVoice, voiceReadiness, voiceThreadFilterWarning } from "./voice-session.js";
import { nativeThreadTitle, type NativeDictationEnvironment, type NativeVoiceSettings } from "./native-voice-plugin.js";
import { ThreadPicker } from "../components/ThreadPicker.js";
import { savedRecording, VoiceRecordingRecovery } from "./VoiceRecordingRecovery.js";
import { voiceRecordingTarget } from "./voice-recording-target.js";
import { VoiceSpeechContent } from "./VoiceSpeechContent.js";
import { useRealtimeVoiceView } from "./RealtimeVoiceControls.js";

const modes = [
  ["off", "Off", MicOff, "pauses voice. Choose an audio mode to use voice."],
  ["input", "Input", Mic, "keeps replies silent. Auto-listen applies only to the thread on screen."],
  ["speak", "Speak", Volume2, "reads selected notifications aloud."],
  ["realtime", "Realtime", Phone, "uses the Voice bar’s waveform for a GPT call and the handset for your default thread."],
] as const;
// Sheet rows: the menu-sheet recipe at 56px with a description and 48px without; a two-line row's icon sits on its first line.
const rowClass = cn(menuSheetRowClass, "min-h-14 has-[:focus-visible]:bg-(--hover) [&>svg:first-child]:mt-0.5 [&>svg:first-child]:self-start");
const singleRowClass = cn(menuSheetRowClass, "min-h-12");
const trailClass = "size-(--icon-md) text-muted-foreground-2";
const environments = [["quiet", "Quiet"], ["everyday", "Everyday"], ["loud", "Loud"]] as const;
const lockedClass = "aria-disabled:cursor-not-allowed aria-disabled:opacity-(--disabled-opacity)";
/** With the card gone (Off while the bar is hidden), closing returns focus to the view the card sat under; not the composer, whose focus raises the keyboard. */
const viewFocus = () => document.getElementById(MOBILE_DRAWER_CONTENT_ID) ?? Array.from(document.querySelectorAll<HTMLElement>(".application-workspace, .settings-content")).find(element => !element.closest("[inert], [hidden]"));

/** Quick voice settings from the voice card's caret. Every write goes through the store, as in Settings → Voice. */
export function VoiceQuickSheet({ store, threads, open, onOpenChange, closeDrawer }: {
  store: NativeVoiceStore;
  threads: readonly NormalizedApplicationThreadSummary[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  closeDrawer?: () => void;
}): React.JSX.Element {
  const state = useVoiceState(store);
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
          <p className="voice-sheet-help"><strong>{mode[1]}</strong> {speechBlocked && settings.audioMode === "off" ? "pauses voice. Set up speech in All voice settings to use Input or Speak." : mode[3]}</p>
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
          <DefaultThreadRow choice={defaultThread} locked={locked} onClick={() => { if (!state.pending) { pickerGeneration.current = native.connectionGeneration; setPicker("default"); } }} />
          <Separator className="mx-3 my-1 data-[orientation=horizontal]:w-auto" />
          {settingsRow}
        </div>
      </> : <div className="-mx-3 -mt-2 flex flex-col">{settingsRow}</div>}
      <ThreadPicker threads={threads} open={picker !== null} onOpenChange={open => { if (!open) setPicker(null); }}
        title={picker === "start" ? "Choose target thread" : "Default thread"}
        description={picker === "start" ? "Choose a thread and start recording." : realtime ? "Receives requests from default thread calls." : "Used when pinned or when no thread is visible."} layer={nestedLayer}
        selectedThreadId={picker === "start" ? native?.nextRecordingTarget?.threadId : settings?.voiceThreadId}
        pinned={picker === "start" ? { threadId: visibleThreadId, label: "This thread" } : { threadId: settings?.voiceThreadId ?? null, label: "Current default thread" }}
        onSelect={thread => {
          const target = { threadId: thread.id, threadTitle: nativeThreadTitle(thread.title.text) ?? undefined };
          const expectedConnectionGeneration = pickerGeneration.current;
          if (expectedConnectionGeneration === null) return;
          if (picker === "default") {
            void store.update(current => {
              if (current.connectionGeneration !== expectedConnectionGeneration) throw new Error("Voice connection changed. Choose the thread again.");
              return { voiceThreadId: thread.id, voiceThreadTitle: nativeThreadTitle(thread.title.text) };
            }).catch(() => undefined);
          } else if (picker === "start" && !realtime) {
            void store.run(() => store.plugin.startManualListen({ expectedConnectionGeneration, ...target })).then(() => onOpenChange(false)).catch(() => undefined);
          }
        }} />
    </DialogContent>
  </Dialog>;
}

function DefaultThreadRow({ choice, locked, onClick }: { choice: string; locked?: true; onClick: () => void }) {
  const id = useId();
  return <button type="button" className={cn(rowClass, lockedClass)} aria-disabled={locked} aria-haspopup="dialog"
    aria-labelledby={`${id}-label`} aria-describedby={`${id}-description`} onClick={onClick}>
    <MessageSquare aria-hidden="true" /><RowText id={id} label="Default thread" description={choice} />
    <ChevronRight className={trailClass} aria-hidden="true" />
  </button>;
}

/** The whole row toggles the switch, which is named by the label alone. */
function SwitchRow({ icon, label, description, wrap, checked, locked, onCheckedChange }: {
  icon: ReactNode; label: string; description: string; wrap?: boolean; checked: boolean; locked?: true; onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return <label className={rowClass}>
    {icon}<RowText id={id} label={label} description={description} wrap={wrap} />
    <Switch className={lockedClass} checked={checked} aria-disabled={locked} onCheckedChange={onCheckedChange} aria-labelledby={`${id}-label`} aria-describedby={`${id}-description`} />
  </label>;
}
function RowText({ id, label, description, wrap }: { id: string; label: string; description: string; wrap?: boolean }) {
  return <span className="flex min-w-0 flex-1 flex-col gap-0.5">
    <span id={`${id}-label`} className="whitespace-normal">{label}</span>
    <span id={`${id}-description`} className={cn("text-(length:--text-ui) leading-[18px] text-muted-foreground", wrap ? "whitespace-normal" : "truncate")}>{description}</span>
  </span>;
}
function SettingsRow({ onClick }: { onClick: () => void }) {
  return <button type="button" className={singleRowClass} onClick={onClick}>
    <Settings2 aria-hidden="true" /><span className="min-w-0 flex-1">All voice settings</span><ChevronRight className={trailClass} aria-hidden="true" />
  </button>;
}
