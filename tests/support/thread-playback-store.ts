import { onTestFinished, vi } from "vitest";
import { NativeVoiceStore } from "../../src/client/voice/NativeVoiceStore.js";
import * as voiceProvider from "../../src/client/voice/VoiceProvider.js";
import type { NativeVoiceSettings } from "../../src/client/voice/native-voice-plugin.js";
import { fakeVoicePlugin, VOICE_CONNECTION, voiceSettings, voiceSnapshot } from "../../src/client/voice/native-voice-test-fixture.js";
import { ThreadPlaybackStore } from "../../src/client/stores/ThreadPlaybackStore.js";
import type { ThreadPlaybackOverride } from "../../src/shared/protocol/thread-playback.js";

export function testThreadPlaybackStore() {
  let revision = 0;
  const overrides: Record<string, ThreadPlaybackOverride> = {};
  const read = async () => ({ revision, overrides: { ...overrides } });
  function check(expected: number) {
    if (revision !== expected) throw new Error("Thread playback changed.");
    revision++;
  }
  return new ThreadPlaybackStore({
    readThreadPlaybackOverrides: read,
    async setThreadPlaybackOverride(id, override, expected) {
      check(expected);
      if (override) overrides[id] = override;
      else delete overrides[id];
      return read();
    },
    async resetThreadPlaybackOverrides(expected) {
      check(expected);
      for (const id of Object.keys(overrides)) delete overrides[id];
      return read();
    },
  });
}

export async function testThreadPlaybackVoice(initialMode: NativeVoiceSettings["audioMode"]) {
  const fake = fakeVoicePlugin();
  const store = new NativeVoiceStore(fake.asPlugin, VOICE_CONNECTION, vi.fn());
  let revision = 1;
  const snapshot = (audioMode: NativeVoiceSettings["audioMode"]) =>
    voiceSnapshot({ stateRevision: revision++, settings: voiceSettings({ audioMode }) });
  fake.plugin.setConnection.mockResolvedValue(snapshot(initialMode));
  await store.initialize();
  const hook = vi.spyOn(voiceProvider, "useNativeVoice").mockReturnValue(store);
  onTestFinished(() => { hook.mockRestore(); store.dispose(); });
  return (mode: NativeVoiceSettings["audioMode"]) => fake.emit("settingsChanged", snapshot(mode));
}
