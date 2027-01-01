import { App as CapacitorApp } from "@capacitor/app";
import { isAvailableThreadDestination } from "../app/thread-destination.js";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { ArrowUp, AudioLines, ChevronDown, ChevronsDown, ChevronsUp, Infinity as InfinityIcon, LoaderCircle, Locate, Mic, MicOff, Repeat2, RotateCcw, Settings2, SkipForward, TriangleAlert, X } from "lucide-react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { navigate, parseRoute, settingsPath, useRoute } from "../app/router.js";
import { openThreadRoute, requestThreadChatPanel } from "../workspace-panels/thread-panel-navigation.js";
import { useNativeVoice, useVoiceState } from "./VoiceProvider.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import { VoiceQuickSheet } from "./VoiceQuickSheet.js";
import { ThreadPicker } from "../components/ThreadPicker.js";
import { isAndroidClient } from "../app/client-platform.js";
import { useDesktopStatus } from "../desktop/desktop-status.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { useVoiceDestinationThreads } from "./use-voice-destination-threads.js";
import type { ThreadReferenceLocation } from "../app/thread-picker-locations.js";
import { voiceDestinationChoices } from "./voice-destination-choices.js";
import { useLargeVoiceControls, useShowCallCost, useVoiceBarVisibility } from "./voice-bar-preference.js";
import { useFloatingVoice } from "./floating-voice.js";
import { isSpeechMode, resumeVoice, voicePhaseLabel, voiceReadiness, voiceThreadFilterWarning } from "./voice-session.js";
import { nativeThreadTitle, type NativeRecordingCommandContext, type NativeVoiceInteractionCommandContext, type NativeVoiceState } from "./native-voice-plugin.js";
import { DiscardSavedDictationDialog, recordingRecoveryContext, recordingRecoveryLabel, recordingRecoveryStatus, recordingRecoveryTitle, savedRecording } from "./VoiceRecordingRecovery.js";
import { voiceRecordingTarget } from "./voice-recording-target.js";
import { recordVoiceSendDiagnostic } from "./voice-send-diagnostics.js";
import { RealtimeVoiceActions, useRealtimeVoiceView } from "./RealtimeVoiceControls.js";
import { RealtimeVoiceCost } from "./RealtimeVoiceCost.js";
import { VoicePressButton } from "./VoicePressButton.js";
import "./voice.css";

/** Card text: parts joined by dots, a named thread, or a muted placeholder. */
type Tone = "info" | "active" | "warning";
type Part = string | { phase: string; tone?: Tone } | { alert: string; tone?: Tone } | { optional: string } | { queued: string } | { reconnecting: true };
type Line = { parts: Part[] } | { thread: string; reconnecting?: boolean } | { empty: string } | { saved: { label: string; thread: string } };

export const VOICE_TARGET_PICKER_ID = "voice-recording-target-picker";

interface VoiceControlsProps {
  threads: readonly NormalizedApplicationThreadSummary[];
  applicationStore?: ApplicationClientStore;
  locations?: ReadonlyMap<string, ThreadReferenceLocation>;
  backgroundWorkCurrent?: boolean;
  /** Available when the mobile thread drawer covers the current view. */
  closeDrawer?: () => void;
}

export function VoiceControls(props: VoiceControlsProps) {
  const store = useNativeVoice();
  return store ? <NativeVoiceControls store={store} {...props} /> : null;
}
function NativeVoiceControls({ store, threads: inventory, applicationStore, locations, backgroundWorkCurrent, closeDrawer }: VoiceControlsProps & { store: NativeVoiceStore }) {
  const state = useVoiceState(store);
  const route = useRoute();
  const documentVisible = useSyncExternalStore(subscribeDocumentVisibility, () => document.visibilityState !== "hidden");
  const [barVisibility] = useVoiceBarVisibility();
  const [showCallCost] = useShowCallCost();
  const [largeControls, setLargeControls] = useLargeVoiceControls();
  const [picker, setPicker] = useState<"start" | "retarget" | "next" | null>(null);
  const pickerAnchor = useRef<HTMLDivElement>(null);
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const pickerRecording = useRef<NativeRecordingCommandContext | null>(null);
  const pickerContinuous = useRef(false);
  const pickerGeneration = useRef<number | null>(null);
  const lastActionPress = useRef<{ kind: "next" | "target" | "stop" | "retarget"; bounds: DOMRect; at: number } | null>(null);
  const shortcutButton = useRef<HTMLButtonElement | null>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const tileButton = useRef<HTMLButtonElement>(null);
  const shortcutRetarget = useRef<((NativeRecordingCommandContext | NativeVoiceInteractionCommandContext) & { threadId: string }) | null>(null);
  const registerShortcut = useCallback((button: HTMLButtonElement | null) => {
    const previous = shortcutButton.current;
    shortcutButton.current = button;
    if (button !== null) return;
    const command = shortcutRetarget.current;
    shortcutRetarget.current = null;
    if (!command || document.activeElement !== previous) return;
    const current = store.getSnapshot().native;
    const currentRoute = parseRoute(window.location.pathname);
    // Removal can also mean Cancel, navigation, or a replaced connection or
    // recording. Only confirmation of this focused action moves focus.
    if (document.visibilityState === "hidden" || currentRoute.name !== "thread" || currentRoute.threadId !== command.threadId ||
        current?.connectionGeneration !== command.expectedConnectionGeneration || !isSpeechMode(current.settings.audioMode)) return;
    if ("interactionId" in command) {
      if (current.active?.id === command.interactionId && current.active.interruption?.threadId === command.threadId)
        tileButton.current?.focus({ preventScroll: true });
    } else if (current.phase === "listening" && current.active?.recording?.id === command.recordingId &&
        current.active.recognitionThreadId === command.threadId)
      keepButton.current?.focus({ preventScroll: true });
  }, [store]);
  const [sheet, setSheet] = useState<boolean | "requested">(false);
  const requestControls = useCallback(() => { setPicker(null); setSheet("requested"); }, []);
  const [discarding, setDiscarding] = useState<string | null>(null);
  const closeDiscard = useCallback(() => setDiscarding(null), []);
  const statusId = useId();
  const threadId = route.name === "thread" ? route.threadId : null;
  const revealThread = useCallback((id: string) => {
    if (id === threadId) {
      requestThreadChatPanel(id);
      closeDrawer?.();
    } else openThreadRoute(id, undefined, closeDrawer);
  }, [threadId, closeDrawer]);
  useLayoutEffect(() => store.registerNativeThreadOpener(revealThread), [store, revealThread]);
  const android = isAndroidClient();
  const overlayVisible = useFloatingVoice(android, showCallCost, requestControls);
  const desktop = useDesktopStatus();
  // The collapsed mic still provides access. A transient tray panel does not.
  const floating = android ? overlayVisible
    : !!(desktop?.widgetVisible && desktop.preferences.enabled && desktop.preferences.pinned);
  const threads = useVoiceDestinationThreads(inventory, {
    applicationStore: state.native && isSpeechMode(state.native.settings.audioMode) ? applicationStore : undefined,
    authoritative: backgroundWorkCurrent, viewedId: threadId, nextId: state.native?.nextRecordingTarget?.threadId,
  });
  const realtime = useRealtimeVoiceView(state.native, threads);
  const composerAvailable = useSyncExternalStore(store.subscribeSubmissionComposers, () => store.hasSubmissionComposer(threadId));
  const viewedThread = threads.find(thread => thread.id === threadId);
  const composerMode = useSyncExternalStore(store.subscribeSubmissionComposers, () =>
    store.submissionComposerMode(threadId) ?? viewedThread?.deliveryPreference?.mode ?? (viewedThread ? "steer" : "queue"));
  const threadTitle = nativeThreadTitle(viewedThread?.title.text ?? "");
  const viewedThreadAvailable = viewedThread && isAvailableThreadDestination(viewedThread);
  const targetThisThreadLabel = `Target this thread: ${threadTitle ?? "Untitled thread"}`;
  // Native visibility reconciliation can clear the foreground without a document visibility event.
  // A successful settings write (including Resume) or session readiness change re-sends the current context.
  // Foreground replies change neither dependency, so a paused Activity rejecting visible=true cannot loop.
  useEffect(() => {
    const expectedConnectionGeneration = state.native?.connectionGeneration;
    if (expectedConnectionGeneration === undefined) return;
    let alive = true;
    const publish = () => {
      if (!alive) return;
      const visible = document.visibilityState !== "hidden";
      recordVoiceSendDiagnostic("foreground_context_requested", { connectionGeneration: expectedConnectionGeneration,
        documentVisible: visible, composerAvailable });
      void store.plugin.setForegroundContext({ expectedConnectionGeneration, visible, threadId, threadTitle, composerMode, composerAvailable })
        .then(native => recordVoiceSendDiagnostic("foreground_context_applied", {
          connectionGeneration: native.connectionGeneration, documentVisible: native.foreground.visible,
          composerAvailable: native.foreground.composerAvailable,
          targetMatchesForeground: native.foreground.threadId === threadId,
        })).catch(() => recordVoiceSendDiagnostic("foreground_context_failed", { connectionGeneration: expectedConnectionGeneration }));
    };
    publish();
    document.addEventListener("visibilitychange", publish);
    // Android can pause and clear its target while the WebView stays visible.
    const resume = android ? CapacitorApp.addListener("resume", publish) : undefined;
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", publish);
      void resume?.then(handle => handle.remove()).catch(() => undefined);
    };
  }, [android, store, threadId, threadTitle, composerMode, composerAvailable, state.native?.connectionGeneration, state.native?.settingsRevision, state.native?.readiness]);
  const native = state.native;
  // A lost connection closes the sheet, picker and discard confirmation, so none reopens by itself when voice reconnects.
  if (!native && (sheet === true || picker || discarding)) { setSheet(false); setPicker(null); setDiscarding(null); }
  // Unavailable voice is reported and retried in Settings → Voice; the card appears only for a connected session.
  if (!native) return null;
  // A native tap can arrive while this connection's initial snapshot is loading.
  if (sheet === "requested") setSheet(true);
  const { phase, active, settings } = native;
  const saved = savedRecording(native);
  const showingRecovery = !realtime && saved !== null && (active === null || saved.recordingId === active.recording?.id);
  const savedElsewhere = saved !== null && !showingRecovery && saved.recordingId !== active?.recording?.id;
  const act = (action: () => ReturnType<typeof store.plugin.getState>) => { void store.run(action).catch(() => undefined); };
  // Display and Start share native continuity; navigation releases it through foreground context.
  const startTarget = realtime ? null : voiceRecordingTarget(threads, native, threadId);
  const openVoiceSettings = () => navigate(settingsPath("voice"), { onCommit: closeDrawer });
  const start = (continuous: boolean) => {
    if (!isSpeechMode(settings.audioMode)) return;
    // Native decides when explicit recording can start; it does not need the notification stream that `ready` includes.
    if (!native.actions.canStart) { openVoiceSettings(); return; }
    if (!startTarget) { pickerContinuous.current = continuous; pickerGeneration.current = native.connectionGeneration; setPicker("start"); return; }
    act(() => store.plugin.startManualListen({ expectedConnectionGeneration: native.connectionGeneration,
      ...(continuous && { continuous }), threadId: startTarget.threadId, threadTitle: nativeThreadTitle(startTarget.threadTitle ?? "") ?? undefined }));
  };
  const off = settings.audioMode === "off";
  const filterWarning = voiceThreadFilterWarning(settings);
  const startLabel = settings.keepListeningByDefault ? "Start recording with Keep listening" : "Start voice recording";
  const busy = realtime ? native.realtime.phase !== "idle" : !["off", "idle"].includes(phase);
  const missingRecovery = phase === "recordingRecovery" && saved === null;
  const needsStorageRetry = native.readiness === "storageUnavailable";
  const failed = phase === "error" || missingRecovery;
  const playing = phase === "speaking";
  const speaking = phase === "synthesizing" || playing || phase === "waiting_for_reply_text";
  // The session survives recording, sending and replies. Only the current phase
  // and native interruption monitor tell us whether the microphone is open.
  const handsFree = !realtime && !showingRecovery && !failed && !off && active?.continuous === true;
  const listenNow = phase === "waiting_for_update" || (speaking && handsFree);
  const recording = phase === "listening";
  const phaseTone = realtime ? busy ? "info" : undefined : handsFree || recording || (android && playing) ? "active" : playing ? "info" : undefined;
  const interruption = active?.interruption;
  const playbackThreadId = interruption?.threadId ?? active?.threadId;
  const capture = active?.recording;
  const speechDetected = recording ? capture?.speechDetected : interruption?.speechDetected;
  const speechDot = speechDetected && <span className="voice-card-rec" id={`${statusId}-speech`}>
    <span className="sr-only">{speaking ? "Possible speech detected" : "Speech detected"}</span></span>;
  const recordingTools = recording && capture != null;
  const retargets = !off && native.actions.canRetarget && capture != null;
  // Keep the slot through a pending retarget; only the confirmed destination
  // or leaving Listening removes it. Native foreground can clear independently.
  const playbackTarget = android && speaking && interruption != null && native.actions.canRetarget;
  const targetsViewedThread = !off && documentVisible && viewedThreadAvailable &&
    (recordingTools && active?.recognitionThreadId !== threadId || playbackTarget && playbackThreadId !== threadId);
  const canTarget = native.actions.canRetarget;
  // Voice is on without a session (Android stopped or refused the service): only a user-initiated mode write resumes it.
  const resumable = !off && native.actions.canResume;
  const hidden = barVisibility === "hidden" || (barVisibility === "floating" && floating);
  const needsAttention = savedElsewhere || missingRecovery || resumable ||
    native.readiness === "permissionRequired" || native.readiness === "speechConfigurationRequired";
  // Desktop has no voice notification to stop an interaction if the widget disappears.
  const needsControls = !floating && (realtime !== null || (!android && active !== null));
  const showBar = barVisibility === "always" || showingRecovery || needsStorageRetry || !!state.uncertainInputWarning ||
    (!off && (!hidden || needsAttention || needsControls));
  // Native Stop discards a recording that has not been sent yet.
  const cancels = ["validating", "announcing", "arming", "listening", "recognizing"].includes(phase);
  const showingInput = ["validating", "announcing", "arming", "listening", "recognizing", "submitting", "recovering"].includes(phase);
  const inputActions = (showingInput || capture != null) && active !== null && !showingRecovery;
  const idleNavigation = !off && documentVisible && active === null && !showingRecovery && startTarget?.source === "retained" &&
    native.actions.canReleaseRetainedTarget && native.retainedVoiceTarget !== null;
  // Explicit and pinned destinations can differ from the viewed thread too.
  // Choosing it affects the next recording, not the saved default or pin.
  const idleTargetsViewedThread = !off && documentVisible && phase === "idle" && active === null && !showingRecovery &&
    native.actions.canStart && viewedThreadAvailable && startTarget?.threadId !== threadId && !idleNavigation;
  const idleTargetAction = idleNavigation || idleTargetsViewedThread;
  const showNext = idleTargetAction || (active !== null && !listenNow && (!speaking || native.queue.count > 0 || settings.autoListen));
  // A threadless notice must not borrow the next recording's destination.
  const [targetId, targetTitle] = showingInput ? [active?.recognitionThreadId, active?.recognitionThreadTitle]
    : interruption ? [interruption.threadId, interruption.threadTitle]
    : speaking ? [active?.threadId, active?.threadTitle]
    : [active?.threadId ?? active?.recognitionThreadId, active?.threadTitle ?? active?.recognitionThreadTitle];
  // Match the same destination as the title, including a retargeted interruption.
  const activeVoiceThreadId = realtime ? busy ? realtime.threadId : undefined : handsFree || recording || playing ? targetId : undefined;
  const voiceThreadMatchesRoute = (android || handsFree) && documentVisible && threadId !== null && activeVoiceThreadId === threadId;
  const activeTitle = targetTitle ?? (targetId ? threads.find(thread => thread.id === targetId)?.title.text.trim() || "Untitled thread" : undefined);
  // Ordinary failures clear on reconnect/progress; an uncertain desktop send requires a user acknowledgement.
  const actionMessage = state.uncertainInputWarning ?? state.error;
  const latest = native.errors.at(-1);
  const message = actionMessage ?? (realtime ? native.realtime.error ?? undefined
    : failed ? latest?.message ?? (missingRecovery && !needsStorageRetry ? "Voice storage needs attention. Open voice settings to retry." : cardReadiness(native.readiness)) : undefined);
  const kind = speaking && active?.eventKind ? eventLabels.get(active.eventKind) : undefined;
  const phaseWord: Part = actionMessage && !recording ? { alert: actionMessage, tone: "warning" }
    : { phase: voicePhaseLabel(phase, interruption?.armed), tone: phaseTone };
  let tile: ReactNode, tone: string | undefined, line1: Line, line2: Line;
  const errorLook = (!off || needsStorageRetry || state.uncertainInputWarning !== undefined) && (failed || (!busy && message !== undefined));
  // The card's thread: the idle start target, the spoken notice's thread, or the recording target; Off and an error have none.
  const [cardThread, cardTitle] = realtime ? [realtime.threadId, realtime.title ?? undefined]
    : showingRecovery ? [saved.threadId, recordingRecoveryTitle(saved, threads)]
    : off || errorLook ? [] : busy ? [targetId ?? undefined, activeTitle] : [startTarget?.threadId, startTarget && (startTarget.threadTitle?.trim() || "Untitled thread")];
  if (realtime) {
    tile = native.realtime.phase === "connecting" || native.realtime.phase === "ending"
      ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : <AudioLines strokeWidth={1.8} aria-hidden="true" />;
    tone = realtime.tone === "success" ? "info" : realtime.tone;
    line1 = realtime.title && (!busy || realtime.threadId !== null) ? { thread: realtime.title } : { parts: [realtime.title ?? "Realtime"] };
    line2 = { parts: [!busy && message ? { alert: message, tone: "warning" } : realtime.status] };
  } else if (showingRecovery) {
    const working = saved.stage === "recognizing" || saved.stage === "admitting";
    const failureReason = ["interrupted", "rejected", "overflow", "unavailable"].includes(saved.stage) ? saved.reason : null;
    tile = working ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : <MicOff strokeWidth={1.8} aria-hidden="true" />;
    tone = saved.stage === "ready" ? undefined : "warning";
    line1 = { saved: { label: recordingRecoveryLabel(saved), thread: cardTitle! } };
    line2 = { parts: [actionMessage ? { alert: actionMessage, tone: "warning" } : failureReason ? { alert: failureReason, tone: "warning" }
      : needsStorageRetry || (saved.hasUnrecognizedAudio && !saved.canRetryRecognition && !working && !native.ready)
        ? cardReadiness(native.readiness) : recordingRecoveryStatus(saved)] };
  } else if (off && !needsStorageRetry && !state.uncertainInputWarning) { tile = <MicOff strokeWidth={1.8} aria-hidden="true" />; tone = "muted"; line1 = { parts: ["Voice off"] }; line2 = { parts: ["Open controls to turn on"] }; }
  else if (errorLook) {
    tile = <TriangleAlert strokeWidth={1.8} aria-hidden="true" />; tone = "warning";
    // Native's start rejection asks to resume "from the visible app"; on the card that is its own Resume. The alert keeps native's words.
    line1 = latest?.code === "foreground_start_rejected" && message === latest.message ? { parts: [cardReadiness("needsResume")] } : { parts: [{ alert: message ?? voicePhaseLabel("error") }] };
    line2 = { parts: [{ phase: voicePhaseLabel("error"), tone: "warning" }] };
  } else {
    // Line 1 always names the card's thread, the visible one included; line 2 carries the state.
    let status: Part[];
    if (!busy) {
      tile = <AudioLines strokeWidth={1.8} aria-hidden="true" />;
      // Readiness replaces the whole state line: with the mode beside it, it would truncate.
      status = !native.ready ? [cardReadiness(native.readiness)] : filterWarning
        ? [{ alert: "Default thread needed", tone: "warning" }]
        : ["Ready", settings.audioMode === "input" ? "Input" : "Speak", `Auto-listen ${settings.autoListen ? "on" : "off"}`];
      if (native.ready && filterWarning) tone = "warning";
    } else {
      tile = playing ? <span className="voice-card-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>
        : recording ? <><Mic strokeWidth={1.8} aria-hidden="true" />{speechDot}</>
          : <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" />;
      tone = phaseTone;
      const queued = (speaking || recording) && native.queue.audibleCount > 0 ? `${native.queue.audibleCount} queued` : undefined;
      // A failed action takes the phase word's place. Beside a thread's phase and queue count, the kind gives way first on a narrow card.
      // Thread-less speech puts the phase on its own line, so its kind stays visible with the queue on line 2.
      status = actionMessage && !recording ? [phaseWord] : [phaseWord, ...kind ? [queued && cardTitle !== undefined ? { optional: kind } : kind] : [], ...queued ? [{ queued }] : []];
      if (interruption?.armed) {
        tile = <><span className="voice-card-interrupt" aria-hidden="true"><Mic strokeWidth={1.8} />
          {playing && <span className="voice-card-wave"><i /><i /><i /></span>}</span>{speechDot}</>;
        status = [phaseWord, ...queued ? [{ queued }] : []];
      }
      if (recording && capture?.reconnecting) status.push({ reconnecting: true });
    }
    if (cardTitle != null) { line1 = { thread: cardTitle, reconnecting: recording && capture?.reconnecting }; line2 = { parts: status }; }
    else if (!busy || retargets) { line1 = { empty: "Choose a thread" }; line2 = { parts: status }; }
    // Speech without a thread (an automation notice) leads with its phase.
    else { line1 = { parts: status.slice(0, 1) }; line2 = { parts: status.slice(1) }; }
  }
  // Keep Listening and its controls in place; a failed action temporarily uses
  // the existing title line, with the full message in its tooltip and sheet.
  if (!realtime && recording && actionMessage) line1 = { parts: [{ alert: actionMessage, tone: "warning" }] };
  // Settings → Voice announces readiness and errors itself; there the card's regions stay quiet.
  const quiet = route.name === "settings" && route.page === "voice";
  const alerting = message !== undefined && !quiet;
  const threadDescription = !busy && "thread" in line1 ? line1.thread.replace(/\.$/u, "") : undefined;
  const describedBy = [threadDescription !== undefined ? `${statusId}-thread` : undefined, statusId,
    speechDetected ? `${statusId}-speech` : undefined, alerting ? `${statusId}-alert` : undefined].filter(Boolean).join(" ");
  const targetPicker = realtime ? null : retargets ? "retarget" : !off && active === null && !showingRecovery ? "next" : null;
  const targetLabel = targetPicker === "retarget" ? "Change recording thread" : "Choose target thread";
  // An open picker belongs to this connection and this recording or idle interval.
  if (picker && (!showBar || pickerGeneration.current !== native.connectionGeneration || off || realtime ||
      (picker === "retarget" ? !retargets || capture?.id !== pickerRecording.current?.recordingId : active !== null))) setPicker(null);
  const opens = cardThread != null && (realtime !== null || cardThread !== threadId || closeDrawer !== undefined);
  const keepBlocked = state.pending ? "A voice action is in progress" : keepListeningBlockedReason(native.actions.keepListeningBlockedReason);
  // Hidden actions can free space under a repeat tap before it arrives.
  const repeatsLastAction = (event: MouseEvent) => {
    const previous = lastActionPress.current;
    return event.detail > 0 && previous !== null && event.timeStamp - previous.at < 500 &&
      event.clientX >= previous.bounds.left && event.clientX <= previous.bounds.right &&
      event.clientY >= previous.bounds.top && event.clientY <= previous.bounds.bottom;
  };
  const targetControl = targetPicker ? <button ref={pickerTrigger} type="button" className="voice-card-target" aria-haspopup="dialog" aria-expanded={picker !== null} aria-controls={picker ? VOICE_TARGET_PICKER_ID : undefined}
    aria-label={cardTitle ? `${targetLabel}: ${cardTitle}` : targetLabel} aria-disabled={state.pending || undefined} onClick={event => {
      if (state.pending || repeatsLastAction(event)) return;
      pickerRecording.current = targetPicker === "retarget" && capture
        ? { expectedConnectionGeneration: native.connectionGeneration, recordingId: capture.id } : null;
      pickerGeneration.current = native.connectionGeneration;
      setPicker(current => current === targetPicker ? null : targetPicker);
    }}><ChevronDown aria-hidden="true" /></button> : null;
  const openButton = opens ? <button type="button" className="voice-card-open" aria-label={`Open thread: ${cardTitle ?? "Untitled thread"}`}
    onClick={event => { if (!repeatsLastAction(event)) revealThread(cardThread); }} /> : null;
  const canExpand = android && isSpeechMode(settings.audioMode);
  const sendProgress = phase === "recognizing" || phase === "submitting" || phase === "recovering" ? voicePhaseLabel(phase) : undefined;
  // Both surfaces use the same native commands, identifiers, and availability.
  // Target selection and recovery actions belong only to the compact bar.
  const speechActions = (large: boolean) => {
    const buttonClass = large ? "voice-large-action" : "voice-card-button";
    // Keep the composer out of the previous tap area if a send needs recovery.
    const reviewLabel = showingRecovery ? "Review saved dictation" : "Review voice settings";
    const review = large && (showingRecovery || needsStorageRetry || missingRecovery || resumable)
      ? <button key="attention" type="button" className={buttonClass} title={reviewLabel} onClick={() => setSheet(true)}>
        <Settings2 aria-hidden="true" />{reviewLabel}
      </button> : null;
    if (showingRecovery) return review;
    const progress = large ? sendProgress : undefined;
    const finishHold = !!capture && !state.pending && (phase === "recognizing" || phase === "submitting");
    return <>
      {inputActions ? <button ref={large ? undefined : keepButton} type="button" className={large ? "voice-large-action" : "voice-card-button voice-card-keep"} aria-label="Keep listening" title={keepBlocked ?? "Keep listening"}
        aria-pressed={capture?.keepListening ?? false} aria-disabled={state.pending || !recordingTools || !native.actions.canSetKeepListening || undefined}
        aria-describedby={keepBlocked ? `${statusId}-keep-blocked` : undefined} onClick={() => {
          if (state.pending || !recordingTools || !native.actions.canSetKeepListening) return;
          const command = { expectedConnectionGeneration: native.connectionGeneration, recordingId: capture.id, enabled: !capture.keepListening };
          act(() => store.plugin.setKeepListening(command));
        }}><InfinityIcon strokeWidth={1.8} aria-hidden="true" />{large && "Keep listening"}</button>
        : showNext && (!large || speaking) ? <button key={idleTargetAction ? "target" : "next"} type="button" className={buttonClass}
          aria-label={idleTargetAction ? viewedThreadAvailable ? targetThisThreadLabel : "Release voice target" : "Next voice interaction"}
          title={idleTargetAction ? viewedThreadAvailable ? "This thread" : "Release voice target" : "Next"}
          disabled={state.pending || !(native.actions.canSkip && active || idleTargetAction)} onClick={event => {
            if (store.getSnapshot().pending) return;
            if (idleTargetAction && document.visibilityState === "hidden") return;
            if (idleTargetsViewedThread) {
              const current = store.getSnapshot().native;
              const currentRoute = parseRoute(window.location.pathname);
              if (!current || !viewedThread || current.connectionGeneration !== native.connectionGeneration ||
                  current.idleTargetRevision !== native.idleTargetRevision || current.phase !== "idle" || current.active !== null ||
                  !isSpeechMode(current.settings.audioMode) || !current.actions.canStart || savedRecording(current) !== null ||
                  currentRoute.name !== "thread" || currentRoute.threadId !== threadId ||
                  voiceRecordingTarget(threads, current, threadId)?.threadId === threadId) return;
            }
            const actionKind = idleTargetAction ? "target" : "next";
            if (lastActionPress.current?.kind !== actionKind && repeatsLastAction(event)) return;
            lastActionPress.current = { kind: actionKind, bounds: event.currentTarget.getBoundingClientRect(), at: event.timeStamp };
            if (native.actions.canSkip && active) {
              const command = { expectedConnectionGeneration: native.connectionGeneration, interactionId: active.id };
              act(() => store.plugin.skipCurrentPlayback(command));
            } else if (idleNavigation && native.retainedVoiceTarget) {
              const command = { expectedConnectionGeneration: native.connectionGeneration, expectedRetainedRevision: native.retainedVoiceTarget.revision };
              act(() => store.plugin.releaseRetainedVoiceTarget(command));
            } else if (idleTargetsViewedThread && viewedThread) {
              const command = { expectedConnectionGeneration: native.connectionGeneration,
                threadId: viewedThread.id, threadTitle: threadTitle ?? undefined };
              act(() => store.plugin.setNextRecordingTarget(command));
            }
          }}>{idleTargetAction ? <Locate strokeWidth={1.8} aria-hidden="true" /> : <SkipForward strokeWidth={1.8} aria-hidden="true" />}{large && "Next"}</button> : null}
      {active !== null ? <button type="button" className={buttonClass} data-stop={large || undefined} aria-label={cancels ? "Cancel voice recording" : "Stop voice interaction"}
        title={cancels ? "Cancel" : "Stop"} disabled={!native.actions.canStop || !active} onClick={event => {
          if (!active || !native.actions.canStop) return;
          lastActionPress.current = { kind: "stop", bounds: event.currentTarget.getBoundingClientRect(), at: event.timeStamp };
          const command = { expectedConnectionGeneration: native.connectionGeneration, interactionId: active.id };
          void (speaking && !listenNow ? store.stopPlayback(command) : store.stopInteraction(command)).catch(() => undefined);
        }}>{cancels ? <X strokeWidth={1.8} aria-hidden="true" /> : <span className="voice-card-stop" aria-hidden="true" />}{large && (cancels ? "Cancel" : "Stop")}</button> : null}
      {inputActions ? <VoicePressButton key="send" pressId={`send-${native.connectionGeneration}-${capture?.id}`} className={buttonClass}
        label={progress ?? "Send voice recording"} title={progress ?? "Send"}
        holdLabel={handsFree ? "Hold to turn off Hands-free" : "Hold to turn on Hands-free"}
        finishHold={finishHold}
        disabled={state.pending || !recordingTools || !native.actions.canSend} onPress={held => {
          if (!capture || (!(held && finishHold) && (!recordingTools || !native.actions.canSend))) return;
          const command = { expectedConnectionGeneration: native.connectionGeneration, recordingId: capture.id };
          act(() => held ? store.plugin.setContinuousDictation({ ...command, enabled: !active?.continuous })
            : store.plugin.sendRecording(command));
        }}>{recordingTools ? <ArrowUp strokeWidth={1.8} aria-hidden="true" /> : <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" />}{large && (progress ?? "Send")}</VoicePressButton>
        : review ? review
        : needsStorageRetry ? <button type="button" className="voice-card-button" aria-label="Retry voice connection" title="Retry voice connection"
          aria-disabled={state.pending || undefined} onClick={() => { if (!state.pending) void store.reconnect().catch(() => undefined); }}><RotateCcw aria-hidden="true" /></button>
        : missingRecovery ? <button type="button" className="voice-card-button" aria-label="Open voice settings" title="Open voice settings" onClick={openVoiceSettings}><Settings2 aria-hidden="true" /></button>
        : resumable ? <button type="button" className="voice-card-button" aria-label="Resume voice" title="Resume voice" disabled={state.pending}
          onClick={() => { void resumeVoice(store).catch(() => undefined); }}><RotateCcw aria-hidden="true" /></button>
        : listenNow ? <button key="listen-now" type="button" className={buttonClass} aria-label="Listen now" title="Listen now"
          disabled={state.pending || !native.actions.canSkip || !active} onClick={event => {
            if (!active || !native.actions.canSkip || store.getSnapshot().pending || repeatsLastAction(event)) return;
            lastActionPress.current = { kind: "next", bounds: event.currentTarget.getBoundingClientRect(), at: event.timeStamp };
            const command = { expectedConnectionGeneration: native.connectionGeneration, interactionId: active.id };
            act(() => store.plugin.skipCurrentPlayback(command));
          }}><Mic strokeWidth={1.8} aria-hidden="true" />{large && "Listen now"}</button>
        : speaking ? <button key="reply" type="button" className={buttonClass} aria-label="Record reply" title="Record reply"
          disabled={state.pending || !native.actions.canRecordDuringPlayback || !active} onClick={() => {
            if (!active || !native.actions.canRecordDuringPlayback) return;
            const command = { expectedConnectionGeneration: native.connectionGeneration, interactionId: active.id };
            act(() => store.plugin.recordDuringPlayback(command));
          }}><Mic strokeWidth={1.8} aria-hidden="true" />{large && "Record reply"}</button>
        : <VoicePressButton key="start" pressId={`start-${native.connectionGeneration}-${native.idleTargetRevision}-${startTarget?.threadId}`}
          className={buttonClass} label={startLabel} disabled={off || state.pending || (busy && !failed)} onPress={start}
          holdLabel={native.actions.canStart ? "Hold to start Hands-free" : undefined}
          title={off ? "Voice is off" : native.actions.canStart ? startLabel : cardReadiness(native.readiness)}>
          {!large && settings.keepListeningByDefault ? <InfinityIcon strokeWidth={1.8} aria-hidden="true" /> : <Mic strokeWidth={1.8} aria-hidden="true" />}{large && "Record"}</VoicePressButton>}
    </>;
  };
  const text = <span className="voice-card-text">
    {!closeDrawer && openButton}
    <span className="voice-card-heading">
      {handsFree && <Repeat2 className="voice-card-loop" role="img" aria-label="Hands-free" />}
      {renderLine(line1, "voice-card-title")}{targetControl}
    </span>
    {renderLine(line2, "voice-card-sub")}
  </span>;
  return <>
    {showBar ? <div className="voice-dock" data-drawer-target={closeDrawer && opens ? "" : undefined}>
      {canExpand && largeControls && <LargeVoiceControls>{speechActions(true)}</LargeVoiceControls>}
      <div ref={pickerAnchor} className="voice-card" role="group" aria-label="Voice controls" data-tone={phaseTone}
        data-voice-thread-matches-route={voiceThreadMatchesRoute || undefined}
        data-interrupt-armed={interruption?.armed || undefined}
        data-hands-free={handsFree || undefined}
        data-off={off && !showingRecovery && !state.uncertainInputWarning ? "" : undefined} data-input-actions={inputActions ? "" : undefined} data-saved={showingRecovery ? "" : undefined}>
        <button ref={tileButton} type="button" className="voice-card-tile" data-tone={tone} aria-haspopup="dialog" aria-describedby={describedBy}
          aria-label={savedElsewhere ? "Saved dictation" : "Open voice controls"} title={savedElsewhere ? "Saved dictation" : "Open voice controls"}
          data-saved-access={savedElsewhere ? "" : undefined} onClick={() => setSheet(true)}>{tile}<ChevronDown className="voice-card-menu-mark" aria-hidden="true" />
          {savedElsewhere ? <span className="voice-card-saved-indicator" aria-hidden="true" /> : null}</button>
        {closeDrawer && openButton}
        <div className="voice-card-body">
          {text}
          {showCallCost && realtime && native.realtime.phase === "active" && state.realtimeClock &&
            <RealtimeVoiceCost key={`${native.connectionGeneration}:${native.realtime.generation}`}
              clock={state.realtimeClock} visible={documentVisible} fallbackFocus={tileButton} />}
        </div>
        {canExpand && <button type="button" className="voice-card-button voice-card-size" role="switch"
          aria-label="Large voice controls" aria-checked={largeControls} title={largeControls ? "Hide large voice controls" : "Show large voice controls"}
          onClick={event => { if (!repeatsLastAction(event)) setLargeControls(!largeControls); }}>
          {largeControls ? <ChevronsDown aria-hidden="true" /> : <ChevronsUp aria-hidden="true" />}
        </button>}
        <div className="voice-card-actions">
          {realtime ? <RealtimeVoiceActions store={store} native={native} pending={state.pending} view={realtime} /> : showingRecovery ? <>
            {resumable && (saved.hasUnrecognizedAudio || saved.canRetryRecognition) ? <button type="button" className="voice-card-button" aria-label="Resume voice" title="Resume voice"
              aria-disabled={state.pending || undefined} onClick={() => { if (!state.pending) void resumeVoice(store).catch(() => undefined); }}><RotateCcw aria-hidden="true" /></button>
              : <button type="button" className="voice-card-button" aria-label="Retry saved dictation"
                title={saved.canRetryRecognition ? "Retry recognition" : saved.hasUnrecognizedAudio ? cardReadiness(native.readiness) : "No audio needs recognition"}
                aria-disabled={state.pending || !saved.canRetryRecognition || undefined} onClick={() => {
                  if (state.pending || !saved.canRetryRecognition) return;
                  const command = recordingRecoveryContext(native, saved);
                  act(() => store.plugin.retryRecordingRecognition(command));
                }}><RotateCcw aria-hidden="true" /></button>}
            <button type="button" className="voice-card-button" aria-label="Discard saved dictation" title="Discard"
              aria-haspopup="dialog" aria-disabled={state.pending || !saved.canDiscard || undefined} onClick={() => {
                if (state.pending || !saved.canDiscard) return;
                setDiscarding(saved.recordingId);
              }}><X strokeWidth={1.8} aria-hidden="true" /></button>
            <button type="button" className="voice-card-button" aria-label="Send saved dictation" title="Send"
              aria-disabled={state.pending || !saved.canSend || saved.stage !== "ready" || saved.hasUnrecognizedAudio || undefined} onClick={() => {
                if (state.pending || !saved.canSend || saved.stage !== "ready" || saved.hasUnrecognizedAudio) return;
                const command = recordingRecoveryContext(native, saved);
                act(() => store.plugin.sendRecoveredRecording(command));
              }}>{saved.stage === "recognizing" || saved.stage === "admitting" ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : <ArrowUp strokeWidth={1.8} aria-hidden="true" />}</button>
          </> : <>
            {targetsViewedThread && active ? <button key={capture?.id ?? active.id} ref={registerShortcut} type="button" className="voice-card-button" aria-label={targetThisThreadLabel}
              title="This thread" aria-disabled={state.pending || !canTarget || undefined} onClick={event => {
                const currentRoute = parseRoute(window.location.pathname);
                if (state.pending || !canTarget || !viewedThread || document.visibilityState === "hidden" || currentRoute.name !== "thread" || currentRoute.threadId !== threadId) return;
                if (lastActionPress.current?.kind !== "retarget" && repeatsLastAction(event)) return;
                lastActionPress.current = { kind: "retarget", bounds: event.currentTarget.getBoundingClientRect(), at: event.timeStamp };
                const target = { expectedConnectionGeneration: native.connectionGeneration, threadId: viewedThread.id };
                const command = recordingTools ? { ...target, recordingId: capture.id, threadTitle: threadTitle ?? undefined }
                  : { ...target, interactionId: active.id };
                shortcutRetarget.current = command;
                void store.run(() => "interactionId" in command
                  ? store.plugin.retargetInterruption(command) : store.plugin.retargetActiveRecognition(command)).catch(() => {
                  if (shortcutRetarget.current === command) shortcutRetarget.current = null;
                });
              }}><Locate strokeWidth={1.8} aria-hidden="true" /></button> : null}
            {speechActions(false)}
          </>}
        </div>
        {/* Idle navigation stays quiet; active target changes remain live so retargeting is confirmed. */}
        {threadDescription !== undefined ? <span id={`${statusId}-thread`} className="sr-only">{threadDescription}.</span> : null}
        <span id={statusId} className="sr-only" role="status" aria-live={quiet ? "off" : undefined}>
          {[line1, line2].filter(line => busy || !("thread" in line)).map(line => lineText(line, alerting).replace(/\.$/u, "")).filter(Boolean).join(". ")}
          {handsFree && ". Hands-free"}</span>
        {alerting ? <span id={`${statusId}-alert`} className="sr-only" role="alert">{message}</span> : null}
        {inputActions && keepBlocked ? <span id={`${statusId}-keep-blocked`} className="sr-only">{keepBlocked}</span> : null}
      </div>
    </div> : null}
    <ThreadPicker open={picker !== null} onOpenChange={open => { if (!open) setPicker(null); }}
      presentation="popover" contentId={VOICE_TARGET_PICKER_ID} anchorRef={android ? pickerAnchor : pickerTrigger} triggerRef={pickerTrigger} title="Choose target thread"
      constrainToAnchorWidth={android}
      choicesForSearch={search => voiceDestinationChoices(threads, {
        search, defaultThreadId: settings.voiceThreadId, viewedThreadId: threadId,
        catalog: applicationStore?.getSnapshot().snapshot, locations,
      })}
      locations={locations} backgroundWorkCurrent={backgroundWorkCurrent}
      selectedThreadId={picker === "retarget" ? targetId : startTarget?.threadId}
      description={picker === "start" ? pickerContinuous.current ? "Choose a thread and start Hands-free." : "Choose a thread and start recording." : undefined}
      onSelect={thread => {
        const target = { threadId: thread.id, threadTitle: nativeThreadTitle(thread.title.text) ?? undefined };
        const expectedConnectionGeneration = pickerGeneration.current;
        if (expectedConnectionGeneration === null) return;
        if (picker === "retarget") {
          const context = pickerRecording.current;
          if (context) act(() => store.plugin.retargetActiveRecognition({ ...context, ...target }));
        } else if (picker === "next") {
          act(() => store.plugin.setNextRecordingTarget({ expectedConnectionGeneration, ...target }));
        } else if (picker === "start") {
          act(() => store.plugin.startManualListen({ expectedConnectionGeneration, ...target, ...(pickerContinuous.current && { continuous: true }) }));
        }
      }} />
    {/* Beside the card, so choosing Off in the sheet keeps it open even when Off hides the card. */}
    <VoiceQuickSheet store={store} threads={threads} open={sheet === true} onOpenChange={setSheet} closeDrawer={closeDrawer} />
    <DiscardSavedDictationDialog store={store} recordingId={discarding} onClose={closeDiscard} layer={closeDrawer ? "over-dialog" : "dialog"} />
  </>;
}
function LargeVoiceControls({ children }: { children: ReactNode }) {
  // Record can become Send under a finger, and the last Next can become Stop.
  // Only block repeat taps that land on a different action in the same spot.
  const lastTap = useRef<{ button: Element; at: number; bounds: DOMRect } | null>(null);
  // Chromium can redirect a tap in the grid gap to the nearest button.
  const startedInGap = useRef(false);
  return <div className="voice-large-controls" role="group" aria-label="Large voice controls" onPointerDownCapture={event => {
    startedInGap.current = event.pointerType === "touch" &&
      document.elementFromPoint(event.clientX, event.clientY) === event.currentTarget;
  }} onClickCapture={event => {
    if (!event.detail || !(event.target instanceof Element)) return;
    const button = event.target.closest("button");
    if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") return;
    const last = lastTap.current;
    if (startedInGap.current || (last && button !== last.button && event.timeStamp - last.at < 500 &&
        event.clientX >= last.bounds.left && event.clientX <= last.bounds.right &&
        event.clientY >= last.bounds.top && event.clientY <= last.bounds.bottom)) {
      event.stopPropagation();
      return;
    }
    lastTap.current = { button, at: event.timeStamp, bounds: button.getBoundingClientRect() };
  }}>{children}</div>;
}

function subscribeDocumentVisibility(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  return () => { document.removeEventListener("visibilitychange", listener); };
}
function renderLine(line: Line, className: string): ReactNode {
  if ("saved" in line) return <span className={className} data-saved><span className="voice-card-saved-label">{line.saved.label}</span>
    <span className="voice-card-dot" aria-hidden="true">·</span><span className="voice-card-saved-thread">{line.saved.thread}</span></span>;
  if ("thread" in line) return <span className={className} data-thread title={line.reconnecting ? `${line.thread} · Reconnecting` : line.thread}>
    {line.reconnecting ? <LoaderCircle className="voice-card-title-reconnecting motion-safe:animate-spin" aria-hidden="true" /> : null}<span>{line.thread}</span></span>;
  if ("empty" in line) return <span className={className} data-empty>{line.empty}</span>;
  const explanation = line.parts.find((part): part is Extract<Part, { alert: string }> => typeof part !== "string" && "alert" in part)?.alert;
  const dot = <span className="voice-card-dot" aria-hidden="true">·</span>;
  return line.parts.length ? <span className={className} title={explanation}>{line.parts.map((part, index) =>
    <Fragment key={index}>
      {typeof part !== "string" && "queued" in part ? <span className="voice-card-queued">{index ? dot : null}{part.queued}</span>
        : typeof part !== "string" && "optional" in part ? <span className="voice-card-optional">{index ? dot : null}{part.optional}</span> : <>
        {index ? dot : null}
        {typeof part === "string" ? part : "reconnecting" in part ? <span className="voice-card-reconnecting"><LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" />Reconnecting</span> : "phase" in part || part.tone
          ? <span className="voice-card-phase" data-tone={part.tone}>{"phase" in part ? part.phase : part.alert}</span> : part.alert}</>}</Fragment>)}</span> : null;
}
/** Plain text for the status region; the alert region already carries an alert part. */
function lineText(line: Line, alerting: boolean): string {
  return "thread" in line ? line.thread : "empty" in line ? line.empty : "saved" in line ? `${line.saved.label} · ${line.saved.thread}`
    : line.parts.flatMap(part => typeof part === "string" ? [part] : "reconnecting" in part ? ["Reconnecting"] : "queued" in part ? [part.queued] : "optional" in part ? [part.optional] : "phase" in part ? [part.phase]
      : alerting ? [] : [part.alert]).join(" · ");
}
/** The card is not Settings → Voice, so its resume hint points at the card's own Resume. */
function cardReadiness(readiness: string): string {
  return readiness === "needsResume" ? "Voice needs to resume" : voiceReadiness(readiness);
}
/** Native `active.eventKind` values that speak; explicit recording ("manual") and unknown kinds get no label. */
const eventLabels = new Map([["turn.completed", "Response"], ["turn.progress", "Progress"], ["turn.partial", "Partial"], ["turn.failed", "Turn failed"], ["turn.interrupted", "Interrupted"],
  ["thread.woke", "Snooze wake"], ["automation.started", "Automation"], ["automation.failed", "Automation"], ["approval.requested", "Approval"],
  ["input.requested", "Input request"], ["question.requested", "Question"], ["turn.summary_published", "Reply"], ["replay", "Replay"]]);
function keepListeningBlockedReason(reason: NativeVoiceState["actions"]["keepListeningBlockedReason"]): string | undefined {
  if (reason === null) return undefined;
  return ({ not_capturing: "Keep listening is available while recording", operation_pending: "A voice action is in progress",
    saved_recording_pending: "Resolve saved dictation first", configuration_unavailable: "Speech configuration is unavailable",
    storage_unavailable: "Device storage is unavailable" })[reason];
}
