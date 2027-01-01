import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { DesktopVoice, DesktopVoiceCommand } from "../../../electron/desktop-contract.js";
import type { NormalizedApplicationThreadSummary as Thread } from "../../shared/protocol/application.js";
import { defaultThreadChoices, useDefaultThread } from "../app/default-thread.js";
import { isAvailableThreadDestination } from "../app/thread-destination.js";
import type { NativeVoiceStore, VoiceClientState } from "../voice/NativeVoiceStore.js";
import type { DesktopWidgetCall, NativeVoiceState } from "../voice/native-voice-plugin.js";
import { realtimeVoiceView } from "../voice/RealtimeVoiceControls.js";
import { elapsedCallTime } from "../voice/realtime-voice-cost.js";
import { useNativeVoice } from "../voice/VoiceProvider.js";
import { voiceDestinationChoices } from "../voice/voice-destination-choices.js";
import { voiceRecordingTarget } from "../voice/voice-recording-target.js";
import { voicePhaseLabel } from "../voice/voice-session.js";
import { desktopGroup, desktopLabel } from "./activity.js";

type VoiceView = Omit<DesktopVoice, "token" | "startedAt">;
const noSubscribe = () => () => {};
const noSnapshot = () => undefined;

function title(text?: string | null): string {
  return desktopLabel(text ?? "") || "Untitled thread";
}

function eligible(thread: Thread): boolean {
  return isAvailableThreadDestination(thread) && desktopGroup(thread) !== "waiting" &&
    thread.runState !== "disconnected" && thread.runState !== "reconciling" &&
    (thread.backingState === "bound" || thread.backingState === "unbound");
}

function destinations(threads: readonly Thread[], native: NativeVoiceState, viewedThreadId: string | null) {
  const selected = voiceRecordingTarget(threads, native, viewedThreadId)?.threadId;
  const defaultThreadId = native.settings.voiceThreadId;
  const available = threads.filter(eligible);
  const choices = voiceDestinationChoices(available, { search: "", viewedThreadId, defaultThreadId });
  // The inventory puts displayed activity rows first. Keep those destinations
  // alongside the default, viewed and selected threads on large accounts.
  if (choices.length > 250) {
    const reserved = new Set([defaultThreadId, viewedThreadId, selected]);
    for (const thread of available) {
      if (reserved.size === 250) break;
      if (desktopGroup(thread)) reserved.add(thread.id);
    }
    choices.sort((a, b) => Number(reserved.has(b.thread.id)) - Number(reserved.has(a.thread.id)));
  }
  const targets = choices.slice(0, 250).map(({ thread, isDefault }) => ({
    id: thread.id, title: title(thread.title.text), isDefault,
  }));
  return { targets, target: targets.find(thread => thread.id === selected) };
}

/** Only presentation and explicitly allowed actions cross to the second renderer. */
function voiceView(state: VoiceClientState | undefined, threads: readonly Thread[], viewedId: string | null,
  connected: boolean): VoiceView | null {
  if (!state?.native || state.native.settings.audioMode === "off") return null;
  const native = state.native;
  const { settings, active, phase, realtime, actions } = native;
  const online = connected && !!native.clientConnectionToken;
  const canAct = online && !state.pending;
  const view: VoiceView = {
    phase: "idle", title: "Sedes Voice", status: "Reconnecting…", targetId: null, targets: [],
    actions: [], keepListening: false, muted: false,
  };
  if (settings.audioMode === "realtime") {
    if (realtime.phase === "idle") {
      if (!online) return view;
      const calls = realtimeVoiceView(native, threads);
      // The in-app status may contain a device name or raw error. Publish
      // only fixed labels here. A thread title has its own redaction policy.
      view.title = "Realtime";
      if (!calls?.canStart || active || state.uncertainInputWarning) {
        view.status = realtime.otherCall ? "Call on another device" : state.uncertainInputWarning ? "Check send in Sedes"
          : realtime.availability === "unknown" && !realtime.error ? "Checking calls…" : "Check calls in Sedes";
        return view;
      }
      if (calls.threadId && !calls.threadStartBlock) {
        view.targetId = calls.threadId;
        view.title = title(calls.title);
      }
      // Keep the grant's actions and token until the host checks them, but
      // disable further clicks during the microphone handoff.
      if (state.startingDesktopCall) view.phase = "busy";
      view.status = state.startingDesktopCall ? "Starting call…" : state.error || realtime.error ? "Check calls in Sedes"
        : realtime.endedForInactivity ? "Call ended due to inactivity" : view.targetId ? "Ready · Realtime"
        : settings.voiceThreadId ? "Default thread unavailable" : "No default thread";
      if (!state.pending || state.startingDesktopCall) {
        view.actions.push("start-gpt");
        if (view.targetId) view.actions.push("start-thread");
      }
      return view;
    }
    view.phase = "call";
    view.muted = realtime.muted;
    if (online && realtime.target) {
      const target = realtime.target;
      if (target.kind === "thread") {
        view.targetId = target.threadId;
        view.title = title(threads.find(thread => thread.id === target.threadId)?.title.text ?? target.threadTitle);
      } else view.title = "GPT call";
    }
    view.status = realtime.phase === "connecting" ? "Connecting call…" : realtime.phase === "ending" ? "Ending call…"
      : realtime.muted ? "Muted" : realtime.standby ? "Standby" : "In call";
    if (realtime.phase === "active" && (!realtime.muted || canAct)) view.actions.push("mute");
    if (realtime.phase !== "ending") view.actions.push("end");
    return view;
  }

  if (active) {
    const speaking = ["synthesizing", "speaking", "waiting_for_reply_text"].includes(phase);
    const targetId = speaking ? active.threadId : active.recognitionThreadId;
    const thread = online && targetId ? threads.find(item => item.id === targetId) : undefined;
    if (online && targetId) {
      view.targetId = targetId;
      view.title = title(thread?.title.text ?? (speaking ? active.threadTitle : active.recognitionThreadTitle));
    }
    view.status = voicePhaseLabel(phase);
    if (speaking) {
      view.phase = "speaking";
      if (canAct && actions.canSkip && !active.continuous && (native.queue.count || settings.autoListen)) view.actions.push("skip");
      if (actions.canStop) view.actions.push("stop");
      if (canAct && actions.canRecordDuringPlayback && thread && eligible(thread)) view.actions.push("interrupt");
    } else {
      view.phase = phase === "listening" ? "recording" : "busy";
      if (actions.canStop && phase !== "submitting") view.actions.push(phase === "waiting_for_update" ? "stop" : "cancel");
      if (phase === "listening" && active.recording) {
        view.keepListening = active.recording.keepListening;
        if (view.keepListening) view.status = "Holding";
        if (canAct && actions.canSetKeepListening) view.actions.push("keep");
        if (canAct && actions.canSend && thread && eligible(thread)) view.actions.push("send");
      }
    }
    return view;
  }

  if (!online) return view;
  if (state.uncertainInputWarning || !actions.canStart) {
    view.status = state.uncertainInputWarning ? "Check send in Sedes" : "Check voice in Sedes";
    return view;
  }
  const { target, targets } = destinations(threads, native, viewedId);
  view.targets = targets;
  view.targetId = target?.id ?? null;
  view.title = target?.title ?? "Choose a thread";
  view.status = state.error ? "Check voice in Sedes" : !targets.length ? "No available threads"
    : settings.audioMode === "input" ? "Ready · Input" : "Ready · Speak";
  if (canAct && targets.length) view.actions.push("target");
  if (canAct && target) view.actions.push("record");
  return view;
}

function stale(): never {
  throw new Error("This voice control has changed. Check the current widget.");
}

// Audio levels, focus and new notifications can all change a snapshot while a
// click travels to this renderer. Only a change of owner, target or toggle
// invalidates its handle. Recheck the particular action against the live view.
function actionKey(native: NativeVoiceState, view: VoiceView, connected: boolean, threads: readonly Thread[]) {
  if (native.settings.audioMode === "realtime" && native.realtime.phase === "idle") {
    const target = threads.find(thread => thread.id === view.targetId);
    return JSON.stringify(["start", native.connectionGeneration, connected, native.settingsRevision, native.settings.voiceThreadId,
      native.realtime.generation, view.actions, target?.id, target?.workspaceId, target?.targetId]);
  }
  const owner = view.phase === "idle" ? [native.idleTargetRevision, native.settingsRevision]
    : view.phase === "call" ? [native.realtime.generation, native.realtime.phase]
    : [native.active?.id, native.active?.recording?.id];
  return JSON.stringify([native.connectionGeneration, connected, view.phase, owner, view.targetId, view.keepListening, view.muted]);
}

async function runCommand(store: NativeVoiceStore, native: NativeVoiceState, voice: DesktopVoice, command: DesktopVoiceCommand,
  grant: Pick<DesktopWidgetCall, "scope" | "token" | "isCurrent">) {
  if (store.disposed || command.token !== voice.token ||
    !voice.actions.includes(command.action) || (command.action !== "target" && command.targetId !== undefined)) stale();
  const { active, realtime } = native;
  const connection = { expectedConnectionGeneration: native.connectionGeneration };
  const call = { ...connection, expectedRealtimeGeneration: realtime.generation };
  const reply = () => ({ expectedThreadId: voice.targetId ?? stale() });
  const interaction = () => ({ ...connection, interactionId: active?.id ?? stale() });
  const recording = () => ({ ...connection, recordingId: active?.recording?.id ?? stale() });
  switch (command.action) {
    case "target":
    case "record": {
      const targetId = command.action === "target" ? command.targetId : voice.targetId;
      const target = voice.targets.find(item => item.id === targetId) ?? stale();
      const desktopWidget = { expectedIdleTargetRevision: native.idleTargetRevision, expectedSettingsRevision: native.settingsRevision };
      const input = { ...connection, desktopWidget, threadId: target.id, threadTitle: target.title };
      return store.run(() => command.action === "target" ? store.plugin.setNextRecordingTarget(input) : store.plugin.startManualListen(input));
    }
    case "interrupt": return store.run(() => store.plugin.recordDuringPlayback({ ...interaction(), desktopWidget: reply() }));
    case "skip": return store.run(() => store.plugin.skipCurrentPlayback(interaction()));
    case "stop": return store.stopPlayback(interaction());
    case "cancel": return store.stopInteraction(interaction());
    case "keep": return store.run(() => store.plugin.setKeepListening({ ...recording(), enabled: !voice.keepListening }));
    case "send": return store.run(() => store.plugin.sendRecording({ ...recording(), desktopWidget: reply() }));
    case "start-gpt":
    case "start-thread": {
      if (store.getSnapshot().pending) stale();
      const thread = command.action === "start-thread";
      return store.startDesktopCall({
        ...connection, expectedSettingsRevision: native.settingsRevision, target: thread ? "thread" : "responses",
        desktopWidget: { ...grant, expectedRealtimeGeneration: realtime.generation,
          expectedThreadId: thread ? voice.targetId ?? stale() : null },
      });
    }
    case "mute": return store.setRealtimeMuted({ ...call, muted: !voice.muted });
    case "end": return store.endRealtimeCall(call);
  }
}

export function useDesktopVoice(threads: readonly Thread[], visibleThreadId: string | null, connected: boolean, scope: string) {
  const store = useNativeVoice();
  const state = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? noSnapshot);
  const native = state?.native;
  const saved = useDefaultThread()?.thread;
  const inventory = useMemo(() => defaultThreadChoices(threads, saved), [threads, saved]);
  const view = useMemo(() => voiceView(state, inventory, visibleThreadId, connected),
    [state, inventory, visibleThreadId, connected]);

  // Keep the token stable through unrelated inventory, audio level and clock updates.
  // Interaction IDs, call generations and connection details stay in the main renderer.
  const key = native && view && actionKey(native, view, connected, inventory);
  const token = useMemo(() => key ? crypto.randomUUID() : "", [store, scope, key]);
  const clock = state?.realtimeClock;
  const startedAt = useMemo(() => {
    if (!clock) return state?.recordingStartedAt ?? null;
    const time = elapsedCallTime(clock, performance.now());
    return Math.max(0, Date.now() - time.activeMilliseconds - time.standbyMilliseconds);
  }, [clock, state?.recordingStartedAt]);
  const voice = useMemo<DesktopVoice | null>(() => view && { ...view, token, startedAt }, [view, token, startedAt]);

  const current = useRef<((command: DesktopVoiceCommand) => Promise<void>) | null>(null);
  const currentToken = useRef("");
  useLayoutEffect(() => {
    if (!store || !native || !voice) return;
    currentToken.current = voice.token;
    current.current = async command => {
      const latest = store.getSnapshot();
      if (latest !== state) {
        const live = voiceView(latest, inventory, visibleThreadId, connected);
        if (!latest.native || !live || actionKey(latest.native, live, connected, inventory) !== key ||
          !live.actions.includes(command.action) ||
          (command.action === "target" && !live.targets.some(item => item.id === command.targetId))) stale();
      }
      return runCommand(store, native, voice, command, {
        scope, token: voice.token,
        isCurrent: () => !store.disposed && !!store.getSnapshot().startingDesktopCall && currentToken.current === voice.token,
      });
    };
    return () => { current.current = null; currentToken.current = ""; };
  }, [store, state, native, voice, key, inventory, visibleThreadId, connected, scope]);
  const execute = useCallback(async (command: DesktopVoiceCommand) => {
    if (!current.current) stale();
    return current.current(command);
  }, []);
  return { voice, execute };
}
