import { describe, expect, it } from "vitest";
import { ELECTRON_LOCAL_CONNECTION_PROFILE_ID } from "../app/electron-connections.js";
import { nativeVoiceStateSchema } from "./native-voice-plugin.js";
import { desktopVoiceSettings, electronVoiceDefaults, ElectronVoicePreferences, emptyElectronVoiceState, type VoicePreferenceStorage } from "./electron-voice-state.js";

const binding = { profileId: "profile-a", serverOrigin: "https://sedes.test", identity: "a".repeat(64) };
function storageFixture() {
  const entries = new Map<string, string>();
  const storage: VoicePreferenceStorage = { getItem: key => entries.get(key) ?? null, setItem: (key, value) => { entries.set(key, value); } };
  return { entries, storage };
}

describe("desktop voice preferences", () => {
  it("starts disconnected with voice off, no recovery and the OpenAI preset without a credential", () => {
    const state = nativeVoiceStateSchema.parse(emptyElectronVoiceState());
    expect(state).toMatchObject({ ready: false, readiness: "disconnected", phase: "off", active: null,
      recordingRecovery: null, recovery: [], clientConnectionToken: null,
      speech: { credentialConfigured: false },
      settings: { audioMode: "off", speechProvider: "openai", speechEndpoint: "https://api.openai.com/v1",
        sttModel: "gpt-live-transcribe", ttsModel: "gpt-4o-mini-tts", ttsVoice: "coral", headsetControls: false,
        announceRecordingThread: false, startupPreRollMs: 0, inputDevice: null, realtimeGain: 100 } });
    expect(Object.values(state.actions).filter(value => value === true)).toEqual([]);
    const modified = electronVoiceDefaults(); modified.audioMode = "speak";
    expect(electronVoiceDefaults().audioMode).toBe("off");
  });

  it("upgrades saved voice preferences with an independent Off default and revision-checked phrasing", () => {
    const { storage, entries } = storageFixture();
    const preferences = new ElectronVoicePreferences(storage);
    preferences.save(binding, { ...preferences.get(binding), voiceThreadId: "thread-a", ttsVoice: "saved-voice" });
    const upgraded = new ElectronVoicePreferences(storage);
    expect(upgraded.early).toEqual({ earlyReplyPlayback: "off", earlyReplyRevision: 0 });
    const previous = [...entries.values()][0];
    upgraded.setEarly("natural", 0);
    expect(() => upgraded.setEarly("balanced", 0)).toThrow("changed");
    const loaded = new ElectronVoicePreferences(storage);
    expect(loaded.early).toEqual({ earlyReplyPlayback: "natural", earlyReplyRevision: 1 });
    expect(loaded.get(binding)).toMatchObject({ voiceThreadId: "thread-a", ttsVoice: "saved-voice" });
    expect([...entries.values()][0]).toBe(previous);
  });

  it.each([
    ["announcements", true, "none"], ["messages", false, "messages"], ["both", true, "messages"],
  ] as const)("upgrades %s in place and preserves thread selections", (speechContent, announceEvents, readAloud) => {
    const { storage, entries } = storageFixture();
    const saved = new ElectronVoicePreferences(storage);
    saved.save(binding, { ...saved.get(binding), voiceThreadId: "thread-1", ttsSpeed: 2 });
    const [key, raw] = [...entries][0]!;
    const current = JSON.parse(raw);
    const { readAloud: _body, announceEvents: _announcements, waitForFirstUpdate: _wait, realtimeGain: _gain, ...settings } = current.settings;
    storage.setItem(key, JSON.stringify({ ...current, version: 1, settings: { ...settings, speechContent } }));
    const upgraded = new ElectronVoicePreferences(storage);
    expect(upgraded.reset).toBe(false);
    expect(upgraded.get(binding)).toMatchObject({ announceEvents, readAloud, voiceThreadId: "thread-1", ttsSpeed: 2 });
    const upgradedRecord = JSON.parse(entries.get(key)!);
    expect(upgradedRecord).toMatchObject({ version: 6, revision: current.revision, selections: current.selections, settings: { realtimeGain: 100 } });
    expect(upgradedRecord.settings).not.toHaveProperty("speechContent");
    expect(new ElectronVoicePreferences(storage).get(binding)).toEqual(upgraded.get(binding));
  });

  it.each([2, 3, 4])("migrates v%i and preserves the device default and scoped thread", version => {
    const { storage, entries } = storageFixture();
    const saved = new ElectronVoicePreferences(storage);
    saved.save(binding, { ...saved.get(binding), readAloud: "summaries", announceEvents: false, voiceThreadId: "chosen" });
    const [key, raw] = [...entries][0]!;
    const current = JSON.parse(raw);
    const { waitForFirstUpdate: _wait, realtimeGain: _gain, ...previous } = current.settings;
    const settings = version === 3 ? { ...previous, readRecipientDirectReplies: true } : previous;
    storage.setItem(key, JSON.stringify({ ...current, version, settings }));
    const loaded = new ElectronVoicePreferences(storage);
    expect(loaded.reset).toBe(false);
    expect(loaded.get(binding)).toMatchObject({ waitForFirstUpdate: false, readAloud: "summaries", announceEvents: false, voiceThreadId: "chosen" });
    expect(loaded.get(binding)).not.toHaveProperty("readRecipientDirectReplies");
    expect(JSON.parse(entries.get(key)!)).toEqual(current);
    expect(new ElectronVoicePreferences(storage).get(binding)).toEqual(loaded.get(binding));
  });

  it("adds Realtime gain to v5 without changing other gains, thread selections, or the user's settings revision", () => {
    const { storage, entries } = storageFixture();
    const saved = new ElectronVoicePreferences(storage);
    saved.save(binding, { ...saved.get(binding), audioMode: "realtime", waitForFirstUpdate: true,
      cueGain: 20, ttsGain: 175, voiceThreadId: "chosen" });
    const [key, raw] = [...entries][0]!;
    const current = JSON.parse(raw);
    const { realtimeGain: _gain, ...settings } = current.settings;
    storage.setItem(key, JSON.stringify({ ...current, version: 5, settings }));
    const loaded = new ElectronVoicePreferences(storage);
    expect(loaded.reset).toBe(false);
    expect(loaded.get(binding)).toEqual(saved.get(binding));
    expect(JSON.parse(entries.get(key)!)).toEqual(current);
    for (const realtimeGain of [0, 200]) {
      loaded.save(binding, { ...loaded.get(binding), realtimeGain });
      expect(new ElectronVoicePreferences(storage).get(binding)).toEqual({ ...saved.get(binding), realtimeGain });
    }
    for (const realtimeGain of [-1, 0.5, 201, "100", null, undefined])
      expect(() => desktopVoiceSettings({ ...saved.get(binding), realtimeGain })).toThrow();
    storage.setItem(key, JSON.stringify({ ...current, version: 5 }));
    expect(new ElectronVoicePreferences(storage).reset).toBe(true);
  });

  it("persists device preferences while isolating default threads by profile, server and authenticated identity", () => {
    const { storage, entries } = storageFixture();
    const preferences = new ElectronVoicePreferences(storage);
    preferences.save(binding, { ...preferences.get(binding), audioMode: "input", waitForFirstUpdate: true, voiceThreadId: "thread-a", voiceThreadTitle: "Thread A",
      inputDevice: { platform: "electron", deviceId: "usb-mic", name: "USB microphone" } });
    const otherIdentity = { ...binding, identity: "b".repeat(64) };
    preferences.save(otherIdentity, { ...preferences.get(otherIdentity), voiceThreadId: "thread-b", voiceThreadTitle: "Thread B" });
    const loaded = new ElectronVoicePreferences(storage);
    expect(loaded.reset).toBe(false);
    expect(loaded.revision).toBe(2);
    expect(loaded.get(binding)).toMatchObject({ audioMode: "input", voiceThreadId: "thread-a", voiceThreadTitle: "Thread A",
      inputDevice: { platform: "electron", deviceId: "usb-mic", name: "USB microphone" } });
    expect(loaded.get(otherIdentity).voiceThreadId).toBe("thread-b");
    for (const scope of [{ ...binding, profileId: "other-profile" }, { ...binding, serverOrigin: "https://other.test" }, { ...binding, identity: "c".repeat(64) }]) {
      expect(loaded.get(scope)).toMatchObject({ audioMode: "input", waitForFirstUpdate: true, voiceThreadId: null, voiceThreadTitle: null });
    }
    expect(loaded.get().voiceThreadId).toBeNull();
    const record = JSON.parse([...entries.values()][0]!);
    expect(Object.keys(record).sort()).toEqual(["revision", "selections", "settings", "version"]);
    expect(record.settings.voiceThreadId).toBeNull();
    expect(record.settings.voiceThreadTitle).toBeNull();
    expect(record.selections).toHaveLength(2);
  });

  it("retains Managed Local's default thread across ephemeral port changes without crossing identities", () => {
    const { storage } = storageFixture();
    const local = { ...binding, profileId: ELECTRON_LOCAL_CONNECTION_PROFILE_ID, serverOrigin: "http://127.0.0.1:41001" };
    const preferences = new ElectronVoicePreferences(storage);
    preferences.save(local, { ...preferences.get(local), voiceThreadId: "local-thread", voiceThreadTitle: "Local" });
    const loaded = new ElectronVoicePreferences(storage);
    expect(loaded.get({ ...local, serverOrigin: "http://127.0.0.1:42002" }).voiceThreadId).toBe("local-thread");
    expect(loaded.get({ ...local, identity: "b".repeat(64) }).voiceThreadId).toBeNull();
  });

  it("returns detached preferences and leaves current state unchanged when persistence fails", () => {
    const { storage } = storageFixture();
    const preferences = new ElectronVoicePreferences(storage);
    const original = { ...preferences.get(binding), inputDevice: { platform: "electron" as const, deviceId: "usb", name: "Microphone" } };
    preferences.save(binding, original);
    original.inputDevice.name = "Changed after save";
    const retrieved = preferences.get(binding);
    if (retrieved.inputDevice) retrieved.inputDevice.name = "Changed after get";
    expect(preferences.get(binding).inputDevice?.name).toBe("Microphone");
    storage.setItem = () => { throw new Error("Storage full"); };
    expect(() => preferences.save(binding, { ...preferences.get(binding), audioMode: "speak" })).toThrow("Storage full");
    expect(preferences.revision).toBe(1);
    expect(preferences.get(binding).audioMode).toBe("off");
  });

  it("rejects Android settings and secret or recovery fields instead of accepting alternate contracts", () => {
    const defaults = electronVoiceDefaults();
    for (const patch of [{ speechProvider: "unsupported" }, { headsetControls: true }, { announceRecordingThread: true }, { startupPreRollMs: 512 },
      { inputDevice: { type: 11, address: null, name: "Android microphone" } }, { credential: "private" }, { transcript: "private" },
      { realtimeAudioRouting: "automatic" }, { realtimeAudioRouting: "media_phone_mic" },
      { recovery: [] }, { inputDeviceId: "old-id" }, { recognitionEndSilenceMs: 30_001 }, { cueGain: 201 }]) {
      expect(() => desktopVoiceSettings({ ...defaults, ...patch })).toThrow();
    }
    expect(desktopVoiceSettings({ ...defaults, inputDevice: { platform: "electron", deviceId: "usb", name: "Microphone" } }).inputDevice)
      .toEqual({ platform: "electron", deviceId: "usb", name: "Microphone" });
  });

  it("normalizes direct endpoints and rejects credential-bearing URLs and malformed model IDs", () => {
    const defaults = { ...electronVoiceDefaults(), speechProvider: "server" as const };
    expect(desktopVoiceSettings({ ...defaults, speechEndpoint: "https://SPEECH.test/v1///" }).speechEndpoint).toBe("https://speech.test/v1");
    expect(desktopVoiceSettings({ ...defaults, speechEndpoint: "http://192.168.1.10:8080/v1" }).speechEndpoint).toBe("http://192.168.1.10:8080/v1");
    for (const speechEndpoint of ["file:///v1", "ws://speech.test/v1", "https://user:secret@speech.test/v1", "https://speech.test/v1?token=secret", "https://speech.test/v1#token", "not a URL",
      "http://speech.test:8000", "https://speech.test/v2", " https://speech.test/v1", "https://speech.test/v1 ", "https://speech.test/\nv1",
      "https://speech.test/\u007fv1", "https://speech.test\\v1", "https://speech.test/v1?", "https://speech.test/v1#",
      "https://speech.test/a/../v1", "https://speech.test/a/%2e%2e/v1", "https://speech.test/a%2fb/v1", "https://speech.test/a%5cb/v1",
      `https://speech.test/${"a".repeat(2048)}/v1`])
      expect(() => desktopVoiceSettings({ ...defaults, speechEndpoint })).toThrow();
    expect(desktopVoiceSettings({ ...defaults, speechEndpoint: "https://speech.test/services/speech/v1/" }).speechEndpoint).toBe("https://speech.test/services/speech/v1");
    for (const model of [" model", "model ", "model\nsecret", "model\u007f"]) {
      expect(() => desktopVoiceSettings({ ...defaults, sttModel: model })).toThrow();
      expect(() => desktopVoiceSettings({ ...defaults, ttsModel: model })).toThrow();
      expect(() => desktopVoiceSettings({ ...defaults, ttsVoice: model })).toThrow();
    }
  });

  it("fixes the OpenAI destination and keeps api.openai.com separate from own servers", () => {
    const defaults = electronVoiceDefaults();
    expect(desktopVoiceSettings(defaults)).toEqual(defaults);
    for (const speechEndpoint of ["", "https://speech.test/v1", "http://api.openai.com/v1", "https://api.openai.com:8080/v1",
      "https://api.openai.com/other/v1", "https://api.openai.com.evil.test/v1"])
      expect(() => desktopVoiceSettings({ ...defaults, speechEndpoint })).toThrow();
    for (const speechEndpoint of ["https://api.openai.com/v1", "http://api.openai.com/v1", "https://api.openai.com:8080/v1"])
      expect(() => desktopVoiceSettings({ ...defaults, speechProvider: "server", speechEndpoint })).toThrow("Choose OpenAI");
  });

  it("loads existing own-server preferences unchanged when the fresh-profile default changes", () => {
    const { storage } = storageFixture();
    const preferences = new ElectronVoicePreferences(storage);
    const saved = { ...preferences.get(binding), audioMode: "speak" as const, speechProvider: "server" as const,
      speechEndpoint: "http://192.168.1.10:8080/v1", sttModel: "parakeet", ttsModel: "kokoro", ttsVoice: "af_heart", ttsSpeed: 1.2 };
    preferences.save(binding, saved);
    const loaded = new ElectronVoicePreferences(storage);
    expect(loaded.reset).toBe(false);
    expect(loaded.get(binding)).toEqual(saved);
    expect(loaded.revision).toBe(1);
  });

  it("resets invalid or obsolete persisted records without restoring any recording or pending input", () => {
    const { storage, entries } = storageFixture();
    const preferences = new ElectronVoicePreferences(storage);
    preferences.save(binding, { ...preferences.get(binding), audioMode: "speak" });
    const [key, raw] = [...entries.entries()][0]!;
    const valid = JSON.parse(raw);
    for (const invalid of ["not JSON", JSON.stringify({ ...valid, version: 0 }), JSON.stringify({ ...valid, recording: { text: "private" } }),
      JSON.stringify({ ...valid, settings: { ...valid.settings, speechProvider: "unsupported" } })]) {
      entries.set(key, invalid);
      const loaded = new ElectronVoicePreferences(storage);
      expect(loaded.reset).toBe(true);
      expect(loaded.revision).toBe(0);
      expect(loaded.get(binding)).toEqual(electronVoiceDefaults());
    }
  });
});
