import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ getState: vi.fn(), disconnect: vi.fn() }));
const platform = vi.hoisted(() => ({ android: true, electron: false, plugins: new Set(["NativeVoice"]) }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isPluginAvailable: (name: string) => platform.plugins.has(name) }, registerPlugin: () => bridge }));
vi.mock("../app/client-platform.js", () => ({ isAndroidClient: () => platform.android, isElectronClient: () => platform.electron }));

import { disconnectNativeVoice, hasNativeVoice, nativeThreadTitle, nativeVoiceStateSchema } from "./native-voice-plugin.js";
import { recordingRecovery, voiceActions, voiceSnapshot } from "./native-voice-test-fixture.js";

beforeEach(() => { platform.android = true; platform.electron = false; platform.plugins = new Set(["NativeVoice"]); });
afterEach(() => { vi.resetAllMocks(); });

describe("native voice bridge helpers", () => {
  it("enables Android with its native voice plugin and Electron only with its native speech bridge", () => {
    expect(hasNativeVoice()).toBe(true);
    platform.plugins.clear();
    expect(hasNativeVoice()).toBe(false);
    platform.android = false; platform.electron = true;
    platform.plugins.add("NativeVoice");
    expect(hasNativeVoice()).toBe(false);
    platform.plugins.add("ElectronSpeech");
    expect(hasNativeVoice()).toBe(true);
    platform.electron = false;
    expect(hasNativeVoice()).toBe(false);
  });
  it("accepts explicit desktop microphone IDs without treating them as Android hardware identities", () => {
    const state = voiceSnapshot();
    const microphone = { platform: "electron", deviceId: "desktop-microphone", name: "USB microphone" };
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, inputDevice: microphone } }).success).toBe(true);
    for (const inputDevice of [
      { deviceId: "desktop-microphone", name: "USB microphone" },
      { ...microphone, platform: "web" }, { ...microphone, deviceId: "" },
      { ...microphone, type: 11 }, { ...microphone, address: null },
      { type: 11, address: null, name: "USB microphone", platform: "electron" },
    ]) expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, inputDevice } }).success).toBe(false);
  });
  it("requires whole Realtime gain percentages and validates the Android call route on bridge 35", () => {
    const state = voiceSnapshot();
    expect(state.version).toBe(35);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 34 }).success).toBe(false);
    const accepts = (patch: Record<string, unknown>) =>
      nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, ...patch } }).success;
    expect(accepts({ realtimeGain: 0, realtimeAudioRouting: "automatic" })).toBe(true);
    expect(accepts({ realtimeGain: 200, realtimeAudioRouting: "media_phone_mic" })).toBe(true);
    for (const realtimeGain of [undefined, null, "100", -1, 99.5, 201]) expect(accepts({ realtimeGain })).toBe(false);
    for (const realtimeAudioRouting of [null, true, "bluetooth"]) expect(accepts({ realtimeAudioRouting })).toBe(false);
  });
  it("requires call durations only on the connected owner", () => {
    const state = voiceSnapshot({ realtime: { phase: "active", target: { kind: "responses" } } });
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 32 }).success).toBe(false);
    for (const timing of [null, undefined, { ...state.realtime.timing, activeMilliseconds: -1 },
      { ...state.realtime.timing, standbyMilliseconds: 0.5 }, { activeMilliseconds: 0, standbyMilliseconds: 0 },
      ...[-1, 0.5, 1].map(videoMilliseconds => ({ ...state.realtime.timing, videoMilliseconds }))]) {
      expect(nativeVoiceStateSchema.safeParse({ ...state, realtime: { ...state.realtime, timing } }).success).toBe(false);
    }
    for (const phase of ["idle", "connecting", "ending"]) {
      expect(nativeVoiceStateSchema.safeParse({ ...state, realtime: { ...state.realtime, phase } }).success).toBe(false);
    }
  });
  it("requires explicit video state and accepts sharing only on an active call with video", () => {
    const state = voiceSnapshot({ realtime: { phase: "active", target: { kind: "responses" },
      videoAvailable: true, videoSharing: true, timing: { activeMilliseconds: 200, standbyMilliseconds: 50, videoMilliseconds: 200 } } });
    expect(nativeVoiceStateSchema.parse(state)).toEqual(state);
    const asleep = { ...state, realtime: { ...state.realtime, standby: true } };
    expect(nativeVoiceStateSchema.parse(asleep)).toEqual(asleep);
    for (const patch of [{ videoAvailable: undefined }, { videoSharing: undefined }, { videoAvailable: false },
      { phase: "idle", timing: null }, { target: null },
      { otherCall: { phase: "active", standby: false, deviceName: "Another phone" } }])
      expect(nativeVoiceStateSchema.safeParse({ ...state, realtime: { ...state.realtime, ...patch } }).success).toBe(false);
  });
  it("requires an explicit Realtime call target on the current bridge", () => {
    const idle = voiceSnapshot();
    expect(nativeVoiceStateSchema.parse(idle).realtime.target).toBeNull();
    const active = voiceSnapshot({ realtime: { phase: "active" } });
    const thread = { kind: "thread", threadId: "78341fae-a541-415a-984b-510d60e7fba4", threadTitle: "Default thread" };
    const responses = { kind: "responses" };
    for (const target of [thread, responses])
      expect(nativeVoiceStateSchema.parse({ ...active, realtime: { ...active.realtime, target } }).realtime.target).toEqual(target);
    for (const target of [undefined, { ...responses, threadId: thread.threadId }, { kind: "thread", threadTitle: "Missing ID" }])
      expect(nativeVoiceStateSchema.safeParse({ ...active, realtime: { ...active.realtime, target } }).success).toBe(false);
    const { target: _target, ...previousRealtime } = idle.realtime;
    expect(nativeVoiceStateSchema.safeParse({ ...idle, realtime: { ...previousRealtime, threadId: null, threadTitle: null } }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...idle, version: 23 }).success).toBe(false);
  });
  it("sends trimmed thread titles within native's 512 UTF-16 unit limit and untitled threads as null", () => {
    expect(nativeThreadTitle("  Release review  ")).toBe("Release review");
    expect(nativeThreadTitle("")).toBeNull();
    expect(nativeThreadTitle(" \n\t ")).toBeNull();
    expect(nativeThreadTitle("a".repeat(512))).toBe("a".repeat(512));
    expect(nativeThreadTitle(`  ${"a".repeat(600)}`)).toBe("a".repeat(512));
    expect(nativeThreadTitle(`${"a".repeat(511)}😀tail`)).toBe("a".repeat(511));
    expect(nativeThreadTitle(`${"a".repeat(510)}😀tail`)).toBe(`${"a".repeat(510)}😀`);
    expect(nativeThreadTitle(`${"a".repeat(505)}       tail`)).toBe("a".repeat(505));
  });
  it("rejects secret-bearing state and obsolete adapter settings at the bridge boundary", () => {
    const state = voiceSnapshot();
    expect(nativeVoiceStateSchema.safeParse(state).success).toBe(true);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 1 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 2 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 4 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 5 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 6 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 7 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 8 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 9 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 10 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 11 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 12 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 13 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 14 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 15 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 16 }).success).toBe(false);
    for (const audioMode of ["manual", "response"]) {
      expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, audioMode } }).success).toBe(false);
    }
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 18 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, version: 19 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, readRecipientDirectReplies: true } }).success).toBe(false);
    const { readAloud: _content, ...missingContent } = state.settings;
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: missingContent }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, readNotificationContext: true } }).success).toBe(false);
    const { canRecordDuringPlayback: _record, ...missingRecord } = state.actions;
    expect(nativeVoiceStateSchema.safeParse({ ...state, actions: missingRecord }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, actions: { ...state.actions, canRecordDuringPlayback: "true" } }).success).toBe(false);
    const { nextRecordingTarget: _target, ...missingTarget } = state;
    expect(nativeVoiceStateSchema.safeParse(missingTarget).success).toBe(false);
    expect(nativeVoiceStateSchema.parse({ ...state, nextRecordingTarget: { threadId: "thread", threadTitle: null } }).nextRecordingTarget?.threadId).toBe("thread");
    const { cleanSpeechText: _cleanup, ...missingCleanup } = state.settings;
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: missingCleanup }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, cleanSpeechText: "true" } }).success).toBe(false);
    const { pinDefaultVoiceThread: _pin, ...missingPin } = state.settings;
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: missingPin }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, speech: { ...state.speech, credential: "must-never-cross" } }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, adapterUrl: "https://old.test" } }).success).toBe(false);
  });
  it("distinguishes unsupported dictation environments from invalid presets and revisions", () => {
    const state = voiceSnapshot();
    const parse = (dictationEnvironment: unknown) =>
      nativeVoiceStateSchema.safeParse({ ...state, speech: { ...state.speech, dictationEnvironment } }).success;
    expect(parse(null)).toBe(true);
    for (const preset of ["quiet", "everyday", "loud"]) expect(parse({ preset, revision: 0 })).toBe(true);
    for (const value of [undefined, { preset: "outside", revision: 0 }, { preset: "quiet", revision: -1 }, { preset: "loud" }])
      expect(parse(value)).toBe(false);
  });
  it("keeps upload quality and its revision separate from the canonical voice settings contract", () => {
    const state = voiceSnapshot();
    for (const audioQuality of ["original", "opus_high", "opus_low"])
      expect(nativeVoiceStateSchema.parse({ ...state, speech: { ...state.speech, audioQuality } }).speech.audioQuality).toBe(audioQuality);
    for (const patch of [{ audioQuality: "opus" }, { audioQuality: null }, { audioQualityRevision: -1 }, { audioQualityRevision: 0.5 }])
      expect(nativeVoiceStateSchema.safeParse({ ...state, speech: { ...state.speech, ...patch } }).success).toBe(false);
    const { audioQuality: _quality, ...withoutQuality } = state.speech;
    expect(nativeVoiceStateSchema.safeParse({ ...state, speech: withoutQuality }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, audioQuality: "original" } }).success).toBe(false);
  });
  it("requires device-owned early playback mode and revision on the native snapshot", () => {
    const state = voiceSnapshot({ phase: "waiting_for_reply_text" });
    for (const earlyReplyPlayback of ["off", "responsive", "balanced", "natural"]) {
      expect(nativeVoiceStateSchema.parse({ ...state, speech: { ...state.speech, earlyReplyPlayback } }).speech.earlyReplyPlayback).toBe(earlyReplyPlayback);
    }
    for (const patch of [{ earlyReplyPlayback: undefined }, { earlyReplyPlayback: "fast" }, { earlyReplyRevision: undefined }, { earlyReplyRevision: -1 }]) {
      expect(nativeVoiceStateSchema.safeParse({ ...state, speech: { ...state.speech, ...patch } }).success).toBe(false);
    }
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, earlyReplyPlayback: "off" } }).success).toBe(false);
  });
  it("requires persistent microphone identity and rejects transient device IDs", () => {
    const state = voiceSnapshot();
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings,
      inputDevice: { type: 7, address: null, name: "Headset" } } }).success).toBe(true);
    for (const inputDevice of ["42", { type: 7, name: "Headset" }, { type: 7, address: null, name: "Headset", id: "42" }])
      expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, inputDevice } }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, inputDeviceId: null } }).success).toBe(false);
  });
  it("requires the strict v12 recording and recovery identities without exposing audio or transcript text", () => {
    const state = voiceSnapshot({ phase: "listening", active: { id: "interaction", eventKind: "manual", threadId: "thread", threadTitle: "Thread",
      recognitionThreadId: "thread", recognitionThreadTitle: "Thread", automatic: false,
      recording: { id: "recording", keepListening: true, reconnecting: true } },
      actions: voiceActions({ canSetKeepListening: true, canSend: true, keepListeningBlockedReason: null }),
      recordingRecovery: recordingRecovery({ admission: { mutationId: "mutation", status: "uncertain", cancelled: false } }) });
    expect(nativeVoiceStateSchema.parse(state)).toEqual(state);
    const { recordingRecovery: _saved, ...withoutSaved } = state;
    expect(nativeVoiceStateSchema.safeParse(withoutSaved).success).toBe(false);
    const { canSetKeepListening: _canKeep, ...withoutCanKeep } = state.actions;
    expect(nativeVoiceStateSchema.safeParse({ ...state, actions: withoutCanKeep }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, actions: { ...state.actions, keepListeningBlockedReason: "other" } }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, active: { ...state.active, recording: { id: "recording", keepListening: true } } }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, active: { ...state.active, recording: { ...state.active!.recording, transcript: "private" } } }).success).toBe(false);
    for (const patch of [{ revision: -1 }, { stage: "listening" }, { pcm: "private" }, { text: "private" },
      { admission: { mutationId: "mutation", status: "accepted", cancelled: false } }]) {
      expect(nativeVoiceStateSchema.safeParse({ ...state, recordingRecovery: { ...state.recordingRecovery, ...patch } }).success).toBe(false);
    }
    const { canDiscard: _discard, ...withoutDiscard } = state.recordingRecovery!;
    expect(nativeVoiceStateSchema.safeParse({ ...state, recordingRecovery: withoutDiscard }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse(voiceSnapshot({ phase: "recordingRecovery", recordingRecovery: recordingRecovery() })).success).toBe(true);
    expect(nativeVoiceStateSchema.safeParse(voiceSnapshot({ recordingRecovery: recordingRecovery({ stage: "unavailable", threadId: null, threadTitle: null }) })).success).toBe(true);
  });
  it("requires the default listening preference without changing the current recording override", () => {
    const state = voiceSnapshot();
    expect(state.settings.keepListeningByDefault).toBe(false);
    expect(nativeVoiceStateSchema.parse({ ...state, settings: { ...state.settings, keepListeningByDefault: true } }).settings.keepListeningByDefault).toBe(true);
    const { keepListeningByDefault: _default, ...missing } = state.settings;
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: missing }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, keepListeningByDefault: "true" } }).success).toBe(false);
  });
  it("requires the opt-in recording announcement preference and accepts its preparation phase", () => {
    const state = voiceSnapshot();
    expect(state.settings.announceRecordingThread).toBe(false);
    expect(nativeVoiceStateSchema.parse({ ...state, phase: "announcing", settings: { ...state.settings, announceRecordingThread: true } }).phase).toBe("announcing");
    const { announceRecordingThread: _announce, ...missing } = state.settings;
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: missing }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, announceRecordingThread: "true" } }).success).toBe(false);
  });
  it("requires retained target and idle revisions so stale releases cannot target a newer interaction", () => {
    const state = voiceSnapshot({ retainedVoiceTarget: { threadId: "thread", threadTitle: null, revision: 3 }, idleTargetRevision: 4,
      actions: voiceActions({ canReleaseRetainedTarget: true }) });
    expect(nativeVoiceStateSchema.parse(state)).toEqual(state);
    const { retainedVoiceTarget: _retained, ...missingRetained } = state;
    const { idleTargetRevision: _idleRevision, ...missingIdleRevision } = state;
    const { canReleaseRetainedTarget: _release, ...missingRelease } = state.actions;
    expect(nativeVoiceStateSchema.safeParse(missingRetained).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse(missingIdleRevision).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, actions: missingRelease }).success).toBe(false);
    for (const retainedVoiceTarget of [{ threadId: "thread", threadTitle: null }, { threadId: "", threadTitle: null, revision: 1 },
      { threadId: "thread", threadTitle: null, revision: -1 }, { threadId: "thread", threadTitle: null, revision: 1.5 }])
      expect(nativeVoiceStateSchema.safeParse({ ...state, retainedVoiceTarget }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, idleTargetRevision: -1 }).success).toBe(false);
    expect(nativeVoiceStateSchema.safeParse({ ...state, idleTargetRevision: 1.5 }).success).toBe(false);
  });
  it("accepts a long dictation limit only in whole minutes from one minute through one day", () => {
    const state = voiceSnapshot();
    expect(state.settings.longDictationTimeoutMs).toBe(3_600_000);
    for (const longDictationTimeoutMs of [60_000, 3_600_000, 86_400_000])
      expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, longDictationTimeoutMs } }).success).toBe(true);
    for (const longDictationTimeoutMs of [0, 59_999, 60_001, 90_000, 86_460_000, "3600000"])
      expect(nativeVoiceStateSchema.safeParse({ ...state, settings: { ...state.settings, longDictationTimeoutMs } }).success).toBe(false);
    const { longDictationTimeoutMs: _limit, ...missing } = state.settings;
    expect(nativeVoiceStateSchema.safeParse({ ...state, settings: missing }).success).toBe(false);
  });
  it("disconnects the current native generation and treats bridge failures as best effort", async () => {
    bridge.getState.mockResolvedValue(voiceSnapshot({ connectionGeneration: 7 }));
    bridge.disconnect.mockResolvedValue(voiceSnapshot());
    await disconnectNativeVoice();
    expect(bridge.disconnect).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 7 });
    bridge.disconnect.mockRejectedValue(Object.assign(new Error("The Sedes connection changed."), { code: "connection_changed" }));
    await expect(disconnectNativeVoice()).resolves.toBeUndefined();
    bridge.getState.mockRejectedValue(new Error("Voice returned an invalid state."));
    await expect(disconnectNativeVoice()).resolves.toBeUndefined();
  });
});
