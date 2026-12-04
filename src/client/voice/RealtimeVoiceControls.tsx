import { Mic, MicOff } from "lucide-react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { canUseDefaultThread, useDefaultThread } from "../app/default-thread.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import type { NativeVoiceState } from "./native-voice-plugin.js";

interface RealtimeVoiceView {
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly status: string;
  readonly tone: "info" | "warning" | "success";
  readonly canStart: boolean;
}

export function useRealtimeVoiceView(
  native: NativeVoiceState | undefined,
  threads: readonly NormalizedApplicationThreadSummary[],
): RealtimeVoiceView | null {
  const selection = useDefaultThread();
  if (native?.settings.audioMode !== "realtime") return null;
  const { realtime, settings } = native;
  if (realtime.phase !== "idle") {
    const thread = threads.find(thread => thread.id === realtime.threadId);
    const connectedStatus = realtime.standby ? "Call standby" : "Call active";
    return {
      threadId: realtime.threadId,
      threadTitle: thread ? thread.title.text.trim() || "Untitled thread" : realtime.threadTitle ?? "Untitled thread",
      status: realtime.phase === "connecting" ? "Connecting call…" : realtime.phase === "ending" ? "Ending call…"
        : `${connectedStatus}${realtime.muted ? " · Muted" : ""}`,
      tone: "info",
      canStart: false,
    };
  }

  const selectedId = settings.voiceThreadId;
  const matchingSelection = selection?.threadId === selectedId ? selection : null;
  const thread = matchingSelection?.thread ?? threads.find(thread => thread.id === selectedId);
  const usable = thread && canUseDefaultThread(thread);
  const target = {
    threadId: usable ? selectedId : null,
    threadTitle: thread ? thread.title.text.trim() || "Untitled thread" : settings.voiceThreadTitle,
  };
  const blocked = (status: string, tone: "info" | "warning" = "warning"): RealtimeVoiceView => ({ ...target, status, tone, canStart: false });
  if (realtime.otherCall) {
    const { phase, standby, deviceName } = realtime.otherCall;
    return blocked(phase === "connecting" ? `Connecting on ${deviceName}…` : phase === "ending" ? `Ending call on ${deviceName}…`
      : `Call ${standby ? "standby" : "active"} on ${deviceName}`, "info");
  }
  if (native.readiness === "storageUnavailable") return blocked("Voice storage is unavailable.");
  if (!selectedId) return blocked("Choose a default thread to start a call.");
  if (!usable) return matchingSelection?.resolving ? blocked("Checking default thread…", "info")
    : blocked("Default thread unavailable. Choose another thread.");
  if (thread.backingState === "unbound") return blocked("Send the first message in your default thread before starting a call.");
  if (thread.backingState !== "bound") return blocked("The default thread is not ready for a call.");
  if (!native.clientConnectionToken) return blocked("Connect to Sedes to start a call.");
  if (realtime.availability === "unavailable") return blocked(realtime.error ?? "Realtime is unavailable on this server.");
  const endNotice = realtime.endedForInactivity ? "Call ended due to inactivity" : null;
  const status = realtime.error ?? endNotice;
  if (realtime.availability === "unknown") return blocked(status ?? "Checking Realtime availability…", realtime.error ? "warning" : "info");
  return { ...target, status: status ?? "Ready · Realtime", tone: realtime.error ? "warning" : endNotice ? "info" : "success", canStart: true };
}

export function RealtimeVoiceActions({ store, native, pending, view }: {
  store: NativeVoiceStore;
  native: NativeVoiceState;
  pending: boolean;
  view: RealtimeVoiceView;
}): React.JSX.Element {
  const { phase, muted, generation } = native.realtime;
  const connection = { expectedConnectionGeneration: native.connectionGeneration };
  const context = { ...connection, expectedRealtimeGeneration: generation };
  const idle = phase === "idle";
  const ending = phase === "ending";
  const unavailable = idle && !view.canStart;
  const locked = ending || (idle && pending);
  const callLabel = idle ? "Start Realtime" : ending ? "Ending Realtime" : "End Realtime";
  const muteLabel = muted ? "Unmute microphone" : "Mute microphone";
  const MicrophoneIcon = muted ? MicOff : Mic;
  return <>
    {phase === "active" ? <button type="button" className="voice-card-button" data-muted={muted || undefined}
      aria-label={muteLabel} title={muteLabel} aria-disabled={muted && pending || undefined}
      onClick={() => {
        if (!muted || !pending) void store.setRealtimeMuted({ ...context, muted: !muted }).catch(() => undefined);
      }}><MicrophoneIcon strokeWidth={1.8} aria-hidden="true" /></button> : null}
    <button type="button" className="voice-card-button"
      aria-label={callLabel} title={unavailable ? view.status : callLabel}
      disabled={unavailable} aria-disabled={locked || undefined} onClick={() => {
        if (locked || unavailable) return;
        const operation = idle
          ? store.run(() => store.plugin.startRealtimeCall({ ...connection, expectedSettingsRevision: native.settingsRevision }))
          : store.endRealtimeCall(context);
        void operation.catch(() => undefined);
      }}>{idle ? <Mic strokeWidth={1.8} aria-hidden="true" /> : <span className="voice-card-stop" aria-hidden="true" />}</button>
  </>;
}
