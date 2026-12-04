// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeVoicePlugin, VOICE_CONNECTION, VOICE_IDENTITY, VOICE_ORIGIN_ID, voiceSettings, voiceSnapshot } from "./native-voice-test-fixture.js";

import { QuickSettings } from "../components/QuickSettings.js";
import { ApiClient } from "../api/ApiClient.js";
import { NotificationSettingsStore } from "../stores/NotificationSettingsStore.js";

const voice = vi.hoisted(() => ({ fake: undefined as unknown as ReturnType<typeof fakeVoicePlugin>, android: false, appListener: vi.fn() }));
vi.mock("../app/client-platform.js", () => ({ isAndroidClient: () => voice.android, isElectronClient: () => !voice.android }));
vi.mock("@capacitor/app", () => ({ App: { addListener: voice.appListener } }));
vi.mock("./native-voice-plugin.js", async importOriginal => ({
  ...await importOriginal<typeof import("./native-voice-plugin.js")>(),
  hasNativeVoice: () => true,
  nativeVoice: new Proxy({}, { get: (_target, key) => Reflect.get(voice.fake.plugin, key) }),
}));

import { VoiceProvider, useClientOrigin, useNativeVoice, useVoiceState } from "./VoiceProvider.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";

function ConnectedVoice({ store }: { store: NativeVoiceStore }) {
  useVoiceState(store);
  const origin = useClientOrigin()();
  return <output>{origin?.clientId ?? "Connecting"}</output>;
}
function Consumer() {
  const store = useNativeVoice();
  return store ? <ConnectedVoice store={store} /> : <output>No voice binding</output>;
}
function renderProvider(identity: string | undefined = VOICE_IDENTITY) {
  return render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={identity}>
    <Consumer />
  </VoiceProvider>);
}

beforeEach(() => {
  voice.android = false;
  voice.fake = fakeVoicePlugin();
  voice.appListener.mockReset().mockResolvedValue({ remove: vi.fn(async () => undefined) });
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe("packaged voice provider", () => {
  it("binds desktop voice to the admitted identity and shares its origin without an Android app listener", async () => {
    const view = renderProvider();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(VOICE_ORIGIN_ID));
    expect(voice.fake.plugin.setConnection).toHaveBeenCalledExactlyOnceWith(VOICE_CONNECTION);
    expect(voice.appListener).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(voice.fake.plugin.getState).toHaveBeenCalled();
    view.unmount();
    await waitFor(() => expect(voice.fake.remove).toHaveBeenCalled());
  });
  it.each([["Android", true, "input"], ["Electron", false, "speak"]] as const)(
    "%s Quick settings restores the device mode and checks speech setup before enabling", async (_platform, android, mode) => {
      voice.android = android;
      const api = new ApiClient();
      vi.spyOn(api, "readNotificationSettings").mockRejectedValue(new Error("Notifications unavailable"));
      const notifications = new NotificationSettingsStore(api);
      let current = voiceSnapshot({ settings: voiceSettings({ audioMode: mode }),
        speech: { ...voiceSnapshot().speech, credentialConfigured: true } });
      voice.fake.plugin.setConnection.mockImplementation(async () => current);
      voice.fake.plugin.getState.mockImplementation(async () => current);
      const write = vi.mocked(voice.fake.asPlugin.updateSettings);
      write.mockImplementation(async ({ patch }) => (current = { ...current, stateRevision: current.stateRevision + 1,
        settingsRevision: current.settingsRevision + 1, settings: { ...current.settings, ...patch } }));
      render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
        <QuickSettings store={notifications} />
      </VoiceProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Quick settings" }));
      const toggle = await screen.findByRole("switch", { name: "Voice enabled" });
      await waitFor(() => expect(toggle).toBeChecked());
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).not.toBeChecked());
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toBeChecked());
      expect(write.mock.calls.map(([input]) => input.patch)).toEqual([{ audioMode: "off" }, { audioMode: mode }]);

      current = { ...current, stateRevision: current.stateRevision + 1, settings: { ...current.settings, audioMode: "off" },
        speech: { ...current.speech, credentialConfigured: false } };
      act(() => voice.fake.emit("stateChanged", current));
      expect(toggle).toBeDisabled();
      expect(toggle).toHaveAccessibleDescription("Set up speech in Voice settings.");
      notifications.dispose();
    });
  it("waits for desktop authentication before creating a voice binding", () => {
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }}><Consumer /></VoiceProvider>);
    expect(screen.getByRole("status")).toHaveTextContent("No voice binding");
    expect(voice.fake.plugin.setConnection).not.toHaveBeenCalled();
  });
  it("restores Realtime from Quick settings without a speech credential or starting a call", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "readNotificationSettings").mockRejectedValue(new Error("Notifications unavailable"));
    const notifications = new NotificationSettingsStore(api);
    let current = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", speechEndpoint: "" }) });
    voice.fake.plugin.setConnection.mockImplementation(async () => current);
    voice.fake.plugin.getState.mockImplementation(async () => current);
    const write = vi.mocked(voice.fake.asPlugin.updateSettings);
    write.mockImplementation(async ({ patch }) => (current = { ...current, stateRevision: current.stateRevision + 1,
      settingsRevision: current.settingsRevision + 1, settings: { ...current.settings, ...patch } }));
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <QuickSettings store={notifications} />
    </VoiceProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    const toggle = await screen.findByRole("switch", { name: "Voice enabled" });
    await waitFor(() => expect(toggle).toBeChecked());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(write.mock.calls.map(([input]) => input.patch)).toEqual([{ audioMode: "off" }, { audioMode: "realtime" }]);
    expect(voice.fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    notifications.dispose();
  });
  it("keeps the Android resume listener and removes it on unmount", async () => {
    voice.android = true;
    const remove = vi.fn(async () => undefined);
    voice.appListener.mockResolvedValue({ remove });
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot());
    const view = renderProvider();
    await waitFor(() => expect(voice.appListener).toHaveBeenCalledWith("appStateChange", expect.any(Function)));
    view.unmount();
    await waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });
});
