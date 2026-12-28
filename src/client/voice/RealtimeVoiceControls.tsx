import { isAvailableThreadDestination } from "../app/thread-destination.js";
import { Mic, MicOff, Phone, Video } from "lucide-react";
import { useCallback, useLayoutEffect, useRef } from "react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { useDefaultThread } from "../app/default-thread.js";
import { isAndroidClient } from "../app/client-platform.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import type { NativeRealtimeVoiceTarget, NativeVoiceState } from "./native-voice-plugin.js";
import { useKeepSharingWithScreenOff, useRealtimeVideo } from "./voice-bar-preference.js";

export function useRealtimeVideoSettings() {
  const [video, setVideo] = useRealtimeVideo();
  const [keepSharing, setKeepSharing] = useKeepSharingWithScreenOff();
  if (!isAndroidClient()) return null;
  return {
    support: {
      label: "Video support",
      description: "On new calls, tap Share camera to start sending video to GPT-Live immediately.",
      checked: video, onCheckedChange: setVideo,
    },
    screenOff: video && {
      label: "Keep sharing with screen off",
      description: "On new calls, camera sharing continues when the screen turns off or locks.",
      checked: keepSharing, onCheckedChange: setKeepSharing,
    },
  };
}

interface RealtimeVoiceView {
  readonly threadId: string | null;
  readonly title: string | null;
  readonly status: string;
  readonly tone: "info" | "warning" | "success";
  readonly canStart: boolean;
  readonly threadStartBlock: string | null;
}

export function useRealtimeVoiceView(
  native: NativeVoiceState | undefined,
  threads: readonly NormalizedApplicationThreadSummary[],
): RealtimeVoiceView | null {
  const selection = useDefaultThread();
  if (native?.settings.audioMode !== "realtime") return null;
  const { realtime, settings } = native;
  if (realtime.phase !== "idle") {
    const target = realtime.target;
    const threadTarget = target?.kind === "thread" ? target : null;
    const thread = threadTarget && threads.find(thread => thread.id === threadTarget.threadId);
    const title = thread ? thread.title.text.trim() || "Untitled thread"
      : threadTarget ? threadTarget.threadTitle ?? "Untitled thread" : target?.kind === "responses" ? "GPT call" : null;
    const connectedStatus = realtime.videoSharing
      ? realtime.standby ? "Sharing camera · Standby" : "Sharing camera"
      : realtime.standby ? "Call standby" : "Call active";
    return {
      threadId: threadTarget?.threadId ?? null,
      title,
      status: realtime.phase === "connecting" ? "Connecting call…" : realtime.phase === "ending" ? "Ending call…"
        : `${connectedStatus}${realtime.muted ? " · Muted" : ""}`,
      tone: "info",
      canStart: false,
      threadStartBlock: null,
    };
  }

  const selectedId = settings.voiceThreadId;
  const matchingSelection = selection?.threadId === selectedId ? selection : null;
  const thread = matchingSelection?.thread ?? threads.find(thread => thread.id === selectedId);
  const usable = thread && isAvailableThreadDestination(thread);
  const target = {
    threadId: usable ? selectedId : null,
    title: thread ? thread.title.text.trim() || "Untitled thread" : settings.voiceThreadTitle,
  };
  const blocked = (status: string, tone: "info" | "warning" = "warning"): RealtimeVoiceView => ({
    ...target, status, tone, canStart: false, threadStartBlock: null,
  });
  if (realtime.otherCall) {
    const { phase, standby, deviceName } = realtime.otherCall;
    return blocked(phase === "connecting" ? `Connecting on ${deviceName}…` : phase === "ending" ? `Ending call on ${deviceName}…`
      : `Call ${standby ? "standby" : "active"} on ${deviceName}`, "info");
  }
  if (native.readiness === "storageUnavailable") return blocked("Voice storage is unavailable.");
  if (!native.clientConnectionToken) return blocked("Connect to Sedes to start a call.");
  if (realtime.availability === "unavailable") return blocked(realtime.error ?? "Realtime is unavailable on this server.");
  const endNotice = realtime.endedForInactivity ? "Call ended due to inactivity" : null;
  const status = realtime.error ?? endNotice;
  if (realtime.availability === "unknown") return blocked(status ?? "Checking Realtime availability…", realtime.error ? "warning" : "info");

  const checkingThread = !usable && matchingSelection?.resolving;
  let threadStartBlock: string | null = null;
  if (!selectedId) threadStartBlock = "Choose a default thread for thread calls.";
  else if (!usable) threadStartBlock = checkingThread ? "Checking default thread…" : "Default thread unavailable. Choose another thread.";
  else if (thread.backingState === "unbound") threadStartBlock = "Send the first message in your default thread before starting a call.";
  else if (thread.backingState !== "bound") threadStartBlock = "The default thread is not ready for a call.";
  return {
    ...target,
    status: status ?? threadStartBlock ?? "Ready · Realtime",
    tone: realtime.error ? "warning" : endNotice || checkingThread ? "info" : threadStartBlock ? "warning" : "success",
    canStart: true,
    threadStartBlock,
  };
}

export function RealtimeVoiceActions({ store, native, pending, view }: {
  store: NativeVoiceStore;
  native: NativeVoiceState;
  pending: boolean;
  view: RealtimeVoiceView;
}): React.JSX.Element {
  const { phase, muted, generation, videoAvailable, videoSharing } = native.realtime;
  const android = isAndroidClient();
  const [video] = useRealtimeVideo();
  const [keepSharingWithScreenOff] = useKeepSharingWithScreenOff();
  const connection = { expectedConnectionGeneration: native.connectionGeneration };
  const context = { ...connection, expectedRealtimeGeneration: generation };
  const idle = phase === "idle";
  const threadStartBlock = view.canStart ? view.threadStartBlock : view.status;
  const locked = phase === "ending" || (idle && pending);
  const callLabel = idle ? "Start default thread call" : "Hang up";
  const muteLabel = muted ? "Unmute microphone" : "Mute microphone";
  const MicrophoneIcon = muted ? MicOff : Mic;
  const callButton = useRef<HTMLButtonElement>(null);
  const focusHangup = useRef(false);
  // The waveform button disappears during connection. Keep keyboard focus in the call controls.
  const observeGptFocus = useCallback((button: HTMLButtonElement | null) => {
    if (button) return () => { focusHangup.current = document.activeElement === button; };
  }, []);
  useLayoutEffect(() => {
    if (!idle && focusHangup.current) callButton.current?.focus({ preventScroll: true });
    focusHangup.current = false;
  }, [idle]);
  const start = (target: NativeRealtimeVoiceTarget["kind"]) => {
    const call = { ...connection, expectedSettingsRevision: native.settingsRevision, target };
    void store.run(() => store.plugin.startRealtimeCall(android && video
      ? { ...call, video: true, ...(keepSharingWithScreenOff && { keepSharingWithScreenOff: true }) }
      : call))
      .catch(() => undefined);
  };
  return <>
    {android && phase === "active" && videoAvailable && <button type="button" className="voice-card-button"
      aria-label={videoSharing ? "Sharing camera" : "Share camera"}
      title={videoSharing ? "Use the camera window to stop sharing" : "Share camera"}
      data-sharing={videoSharing || undefined}
      aria-disabled={pending || videoSharing || undefined} onClick={event => {
        // The same native window owns the camera until the caller dismisses it.
        if (pending || videoSharing) return;
        event.currentTarget.focus({ preventScroll: true });
        void store.run(() => store.plugin.openRealtimeCamera(context)).catch(() => undefined);
      }}><Video strokeWidth={1.8} aria-hidden="true" /></button>}
    {idle ? <button ref={observeGptFocus} type="button" className="voice-card-button" aria-label="Start GPT call" title={view.canStart ? "Start GPT call" : view.status}
      disabled={!view.canStart} aria-disabled={pending || undefined} onClick={() => {
        if (view.canStart && !pending) start("responses");
      }}><span className="voice-card-wave" data-static aria-hidden="true"><i /><i /><i /><i /><i /></span></button>
      : phase === "active" ? <button type="button" className="voice-card-button" data-muted={muted || undefined}
      aria-label={muteLabel} title={muteLabel} aria-disabled={muted && pending || undefined}
      onClick={() => {
        if (!muted || !pending) void store.setRealtimeMuted({ ...context, muted: !muted }).catch(() => undefined);
      }}><MicrophoneIcon strokeWidth={1.8} aria-hidden="true" /></button> : null}
    <button ref={callButton} type="button" className="voice-card-button" data-hangup={!idle || undefined}
      aria-label={callLabel} title={idle ? threadStartBlock ?? callLabel : callLabel}
      disabled={idle && threadStartBlock !== null} aria-disabled={locked || undefined} onClick={() => {
        if (locked) return;
        if (!idle) void store.endRealtimeCall(context).catch(() => undefined);
        else if (threadStartBlock === null) start("thread");
      }}><Phone strokeWidth={1.8} aria-hidden="true" /></button>
  </>;
}
