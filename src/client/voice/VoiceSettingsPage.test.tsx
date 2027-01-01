// @vitest-environment jsdom
import { testThreadPlaybackStore } from "../../../tests/support/thread-playback-store.js";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizedApplicationThreadSummary } from "../../../tests/support/normalized-thread-snapshot.js";
import type { ApplicationPreferences, UpdateApplicationPreferencesRequest } from "../../shared/protocol/application-preferences.js";
import { createApplicationPreferenceControls, type ApplicationPreferenceControls } from "../components/settings/use-account-preferences.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { NativeVoiceStore } from "./NativeVoiceStore.js";
import type { NativeVoiceState } from "./native-voice-plugin.js";
import { fakeVoicePlugin, recordingRecovery, VOICE_CONNECTION, voiceActions, voiceSettings, voiceSnapshot } from "./native-voice-test-fixture.js";
import { inputDeviceLabels } from "./VoiceMicrophone.js";
import { VoiceSettingsPage } from "./VoiceSettingsPage.js";

const platform = vi.hoisted(() => ({ electron: false }));
vi.mock("../app/client-platform.js", () => ({ isAndroidClient: () => !platform.electron, isElectronClient: () => platform.electron }));
const overlay = vi.hoisted(() => ({
  available: false,
  getState: vi.fn(async () => ({ supported: true, visible: false, enabled: false })),
  setEnabled: vi.fn(async (): Promise<void> => {}),
  addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
}));
vi.mock("./floating-voice.js", () => ({ floatingVoice: overlay, hasFloatingVoice: () => overlay.available }));

const thread = (id: string, title: string) => normalizedApplicationThreadSummary({ id, title: { text: title } });
const application = { snapshot: { threads: [thread("long", "T".repeat(600)), thread("untitled", ""), thread("named", "Release review")] } };
const applicationStore = { threadPlayback: testThreadPlaybackStore(), subscribe: () => () => undefined, getSnapshot: () => application } as unknown as ApplicationClientStore;
const actions = voiceActions();
async function renderPage(
  state: NativeVoiceState | Error,
  setup?: (fake: ReturnType<typeof fakeVoicePlugin>) => void,
  applicationPreferences?: ApplicationPreferenceControls,
) {
  const fake = fakeVoicePlugin();
  if (state instanceof Error) fake.plugin.setConnection.mockRejectedValue(state);
  else {
    fake.plugin.setConnection.mockResolvedValue(state);
    fake.plugin.getState.mockResolvedValue(state);
    fake.plugin.refreshSpeechCatalog.mockResolvedValue(state);
  }
  setup?.(fake);
  const store = new NativeVoiceStore(fake.asPlugin, VOICE_CONNECTION, () => undefined);
  const view = render(<VoiceSettingsPage store={store} applicationStore={applicationStore} applicationPreferences={applicationPreferences} />);
  await act(async () => { await store.initialize(); });
  if (applicationPreferences) fireEvent.click(screen.getByText("New call defaults").closest("summary")!);
  return { fake, store, view };
}
const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
beforeEach(() => {
  Object.assign(applicationStore, { threadPlayback: testThreadPlaybackStore() });
  platform.electron = false;
  overlay.available = false;
  overlay.getState.mockReset();
  overlay.setEnabled.mockReset();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  Object.assign(HTMLElement.prototype, { scrollIntoView: vi.fn() });
});
afterEach(() => {
  cleanup();
  if (scrollIntoViewDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoViewDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
  localStorage.clear();
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: null })); });
});

describe("voice settings page", () => {
  it("can disarm voice interruptions in the full settings page", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "speak", interruptByVoice: true }) });
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue({ ...native,
      stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, interruptByVoice: false } }));
    const toggle = screen.getByRole("switch", { name: "Interrupt spoken replies" });
    expect(toggle).toBeChecked();
    expect(toggle).toHaveAccessibleDescription(/talk over replies when the bar says “Speaking · Listening”/);
    const wait = screen.getByRole("switch", { name: "Wait for first update" });
    expect(wait).toHaveAccessibleDescription("Interrupt spoken replies takes priority. Replies can play between messages while rearming.");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(wait).toHaveAccessibleDescription(/When rearming, wait up to 8 seconds/);
    expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { interruptByVoice: false } });
    store.dispose();
  });

  it("saves the Hands-free wait independently of recording defaults", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "speak" }) });
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue({ ...native,
      stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, waitForFirstUpdate: true } }));
    const toggle = screen.getByRole("switch", { name: "Wait for first update" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { waitForFirstUpdate: true } });
    store.dispose();
  });

  it("keeps playback choices available in every mode", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "speak", announceEvents: false, readAloud: "messages" }) });
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue({ ...native,
      stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, readAloud: "summaries" } }));
    const select = screen.getByRole("combobox", { name: "Read aloud" });
    expect(select).toHaveTextContent("Messages");
    expect(screen.getByRole("switch", { name: "Announce events" })).not.toBeChecked();
    fireEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Summaries" }));
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { readAloud: "summaries" } }));
    for (const audioMode of ["input", "off"] as const) {
      act(() => fake.emit("stateChanged", { ...native, stateRevision: audioMode === "input" ? 3 : 4,
        settings: { ...native.settings, audioMode } }));
      expect(screen.getByRole("combobox", { name: "Read aloud" })).toHaveTextContent("Messages");
      expect(screen.getByRole("switch", { name: "Announce events" })).not.toBeChecked();
    }
    store.dispose();
  });
  it("requires confirming the current override count when another client changes it", async () => {
    const overrides = applicationStore.threadPlayback;
    const full = { readAloud: "messages", announceEvents: false } as const;
    await renderPage(voiceSnapshot());
    expect(screen.queryByRole("button", { name: "Reset thread overrides…" })).toBeNull();
    await act(() => overrides.set("first", full, 0));
    fireEvent.click(screen.getByRole("button", { name: "Reset thread overrides…" }));
    const first = screen.getByRole("dialog", { name: "Reset playback overrides for 1 thread?" });
    await act(() => overrides.set("second", full, 1));
    expect(within(first).getByRole("button", { name: "Reset overrides" })).toBeDisabled();
    fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset thread overrides…" }));
    const updated = screen.getByRole("dialog", { name: "Reset playback overrides for 2 threads?" });
    fireEvent.click(within(updated).getByRole("button", { name: "Reset overrides" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Reset thread overrides…" })).toBeNull());
    expect(overrides.getSnapshot().data?.overrides).toEqual({});
  });
  it("can reset shared overrides while native voice is disconnected", async () => {
    const overrides = applicationStore.threadPlayback;
    await overrides.set("first", { readAloud: "messages", announceEvents: false }, 0);
    await renderPage(new Error("Offline"));
    await userEvent.click(screen.getByRole("button", { name: "Reset thread overrides…" }));
    const confirmation = screen.getByRole("dialog", { name: "Reset playback overrides for 1 thread?" });
    await userEvent.click(within(confirmation).getByRole("button", { name: "Reset overrides" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Voice", level: 1 })).toHaveFocus());
    expect(overrides.getSnapshot().data?.overrides).toEqual({});
  });
  it.each(["Android", "Electron"])("saves Early reply playback on %s and retains the choice while hidden", async client => {
    platform.electron = client === "Electron";
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "speak", announceEvents: false, readAloud: "messages" }), speech: { earlyReplyRevision: 7 } });
    const changed = voiceSnapshot({ ...native, stateRevision: 2, speech: { ...native.speech, earlyReplyRevision: 8, earlyReplyPlayback: "balanced" } });
    const { fake, store } = await renderPage(native, fake => fake.plugin.setEarlyReplyPlayback.mockResolvedValue(changed));
    const early = () => screen.queryByRole("combobox", { name: "Early reply playback" });
    const trigger = screen.getByRole("combobox", { name: "Early reply playback" });
    expect(trigger).toHaveTextContent("Off");
    expect(trigger).toHaveAccessibleDescription(/final answers and enabled progress updates/);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const list = await screen.findByRole("listbox");
    expect(within(list).getAllByRole("option")).toHaveLength(4);
    expect(within(list).getByRole("option", { name: "Balanced" })).toHaveAccessibleDescription("Read ready sentences once they total 15 words.");
    fireEvent.click(screen.getByRole("option", { name: /^Balanced/ }));
    await waitFor(() => expect(fake.plugin.setEarlyReplyPlayback).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedEarlyReplyRevision: 7, earlyReplyPlayback: "balanced" }));
    await waitFor(() => expect(early()).toHaveTextContent("Balanced"));
    let stateRevision = 2;
    for (const [audioMode, readAloud] of [["speak", "none"], ["speak", "summaries"], ["input", "messages"], ["off", "messages"], ["speak", "messages"]] as const) {
      act(() => fake.emit("stateChanged", { ...changed, stateRevision: ++stateRevision, settings: { ...changed.settings, audioMode, readAloud } }));
      if (readAloud === "messages") expect(early()).toHaveTextContent("Balanced");
      else expect(early()).toBeNull();
    }
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("saves the long dictation limit in whole minutes and rejects values outside one minute through one day", async () => {
    const native = voiceSnapshot();
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue({ ...native,
      stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, longDictationTimeoutMs: 120_000 } }));
    const limit = screen.getByRole("spinbutton", { name: "Long dictation timeout (minutes)" });
    const save = screen.getByRole("button", { name: "Save Long dictation timeout (minutes)" });
    expect(limit).toHaveValue(60);
    for (const value of ["0", "1441", "1.5", ""]) {
      fireEvent.change(limit, { target: { value } });
      fireEvent.click(save);
      expect(limit).toHaveAccessibleDescription(/Enter a whole number from 1 to 1440\./);
    }
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    fireEvent.change(limit, { target: { value: "2" } });
    fireEvent.click(save);
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { longDictationTimeoutMs: 120_000 } }));
    await waitFor(() => expect(save).toBeDisabled());
    expect(limit).toHaveValue(2);
    store.dispose();
  });
  it.each(["capture", "saved-recognition"])("locks recognition configuration during %s while keeping Audio mode available", async work => {
    const active = { id: "interaction", threadId: "named", threadTitle: "Release review", eventKind: "manual", automatic: false,
      recognitionThreadId: "named", recognitionThreadTitle: "Release review", recording: { id: "recording", keepListening: true, reconnecting: false } };
    const { store } = await renderPage(voiceSnapshot({ phase: work === "capture" ? "listening" : "recognizing",
      settings: voiceSettings({ audioMode: "speak", speechProvider: "server", speechEndpoint: "https://voice.test/v1" }), active: work === "capture" ? active : null,
      recordingRecovery: work === "saved-recognition" ? recordingRecovery({ stage: "recognizing", canRetryRecognition: false }) : null }));
    expect(screen.getByRole("combobox", { name: "Provider" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Speech API endpoint" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Manage speech credential" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Recognition model" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Microphone" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Upload quality" })).toBeDisabled();
    expect(screen.getByRole("spinbutton", { name: "Long dictation timeout (minutes)" })).toBeDisabled();
    expect(screen.getByRole("spinbutton", { name: "Recognition result timeout (ms)" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Audio mode" })).toBeEnabled();
    expect(screen.getByRole("combobox", { name: "Speech model" })).toBeEnabled();
    expect(screen.getByRole("switch", { name: "Auto-send after silence" })).toBeEnabled();
    store.dispose();
  });
  it("keeps ready saved dictation available in settings while Off with revision-bound Send and Discard", async () => {
    const saved = recordingRecovery({ revision: 8, stage: "ready", hasUnrecognizedAudio: false, canRetryRecognition: false,
      canSend: true, canCopyRecognizedText: true });
    const native = voiceSnapshot({ recordingRecovery: saved });
    const { fake, store } = await renderPage(native, fake => fake.plugin.sendRecoveredRecording.mockResolvedValue({ ...native, stateRevision: 2,
      recordingRecovery: { ...saved, revision: 9, stage: "admitting", canSend: false } }));
    expect(screen.getByRole("heading", { name: "Saved dictation", level: 3 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy text" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(fake.plugin.sendRecoveredRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      recordingId: saved.recordingId, expectedRecoveryRevision: 8 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Discard" })).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    const confirm = await screen.findByRole("dialog", { name: "Discard saved dictation?" });
    expect(confirm).toHaveAttribute("data-layer", "dialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard dictation" }));
    await waitFor(() => expect(fake.plugin.discardRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      recordingId: saved.recordingId, expectedRecoveryRevision: 9 }));
    store.dispose();
  });
  it("offers explicit client reconnect while the native voice binding still exists", async () => {
    const { fake, store } = await renderPage(voiceSnapshot({ clientConnectionToken: null, readiness: "connecting" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry client connection" }));
    await waitFor(() => expect(fake.plugin.setConnection).toHaveBeenLastCalledWith({ ...VOICE_CONNECTION, reconnect: true }));
    store.dispose();
  });
  it("offers storage retry while Off without requiring a missing client connection", async () => {
    const { fake, store } = await renderPage(voiceSnapshot({ readiness: "storageUnavailable", phase: "error" }));
    expect(screen.getByRole("status")).toHaveTextContent("Recording storage is unavailable. Retry the voice connection.");
    fireEvent.click(screen.getByRole("button", { name: "Retry voice connection" }));
    await waitFor(() => expect(fake.plugin.setConnection).toHaveBeenLastCalledWith({ ...VOICE_CONNECTION, reconnect: true }));
    store.dispose();
  });
  it("shows connecting while native hydrates, then the unavailable state with Retry", async () => {
    const fake = fakeVoicePlugin();
    let fail!: (error: Error) => void;
    fake.plugin.setConnection.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const store = new NativeVoiceStore(fake.asPlugin, VOICE_CONNECTION, () => undefined);
    render(<VoiceSettingsPage store={store} applicationStore={applicationStore} />);
    expect(screen.getByRole("status")).toHaveTextContent("Connecting voice to this server…");
    const initialized = store.initialize();
    await waitFor(() => expect(fake.plugin.setConnection).toHaveBeenCalled());
    await act(async () => { fail(new Error("Server unavailable")); await initialized; });
    expect(screen.getByText("Server unavailable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry voice connection" })).toBeEnabled();
    store.dispose();
  });
  it("discards or resumes a pending input from the recovery list without a confirmation step", async () => {
    const discarded = "50000000-0000-4000-8000-000000000001", resumed = "50000000-0000-4000-8000-000000000002";
    const remaining = { mutationId: resumed, threadId: "long", status: "uncertain", cancelled: false } as const;
    const { fake, store } = await renderPage(voiceSnapshot({ recovery: [{ mutationId: discarded, threadId: "named", status: "uncertain", cancelled: true }, remaining] }),
      fake => { fake.plugin.discardInput.mockResolvedValue(voiceSnapshot({ stateRevision: 2, recovery: [remaining] })); });
    expect(screen.getAllByRole("button", { name: "Discard" })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "Discard" })[0]!);
    await waitFor(() => expect(fake.plugin.discardInput).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, mutationId: discarded }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.queryByText("Release review")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Resume input" }));
    await waitFor(() => expect(fake.plugin.resumeInput).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, mutationId: resumed }));
    store.dispose();
  });
  it.each(["input", "speak"])("enables voice through Audio mode in %s only once speech setup is complete", async audioMode => {
    const { fake, store } = await renderPage(voiceSnapshot({ settings: voiceSettings({ sttModel: "" }) }));
    expect(screen.getByRole("option", { name: "Input" })).toBeDisabled();
    expect(screen.getByRole("option", { name: "Speak" })).toBeDisabled();
    const setup = screen.getByText("Speech provider").closest("summary")!;
    expect(setup).toHaveAccessibleDescription("Setup required");
    expect(setup.closest("details")).toHaveAttribute("open");
    expect(screen.getByRole("combobox", { name: "Audio mode" })).toHaveAccessibleDescription("Add a credential in Speech provider.");
    fireEvent.change(screen.getByRole("combobox", { name: "Audio mode" }), { target: { value: audioMode } });
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(fake.plugin.refreshSpeechCatalog).not.toHaveBeenCalled();
    const configured = voiceSnapshot({ stateRevision: 2, settingsRevision: 1, settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://voice.test/v1" }), speech: { credentialConfigured: true, catalogStatus: "idle", catalog: null, error: null } });
    fake.plugin.getState.mockResolvedValue(configured);
    fake.plugin.refreshSpeechCatalog.mockResolvedValue(configured);
    act(() => fake.emit("settingsChanged", configured));
    expect(setup).toHaveAccessibleDescription("Own speech server");
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Audio mode" })).toBeEnabled());
    expect(screen.getByRole("option", { name: "Input" })).toBeEnabled();
    expect(screen.getByRole("option", { name: "Speak" })).toBeEnabled();
    fireEvent.change(screen.getByRole("combobox", { name: "Audio mode" }), { target: { value: audioMode } });
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 1, patch: { audioMode } }));
    store.dispose();
  });
  it("keeps activation unavailable with a saved credential until the endpoint and models are configured", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "", ttsVoice: "" }),
      speech: { credentialConfigured: true, catalogStatus: "idle", catalog: null, error: null } });
    const { fake, store } = await renderPage(native);
    expect(screen.getByRole("option", { name: "Input" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Audio mode" })).toHaveAccessibleDescription("Add an endpoint in Speech provider.");
    expect(fake.plugin.refreshSpeechCatalog).not.toHaveBeenCalled();
    act(() => fake.emit("settingsChanged", { ...native, stateRevision: 2, settings: { ...native.settings, speechEndpoint: "https://voice.test/v1" } }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Audio mode" })).toBeEnabled());
    expect(screen.getByRole("option", { name: "Speak" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Audio mode" })).toHaveAccessibleDescription("Choose models and a voice in Speech provider.");
    store.dispose();
  });
  it.each([
    { client: "Android", gain: 200 },
    { client: "Electron", gain: 0 },
  ])("saves Realtime gain independently during an active call on $client", async ({ client, gain }) => {
    platform.electron = client === "Electron";
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", ttsGain: 80, cueGain: 70 }),
      realtime: { phase: "active", target: { kind: "responses" } } });
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue({ ...native,
      stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, realtimeGain: gain } }));
    fireEvent.click(screen.getByRole("button", { name: "Edit call volume, 100%" }));
    const input = screen.getByRole("spinbutton", { name: "Call volume" });
    const save = screen.getByRole("button", { name: "Save call volume" });
    expect(input).toBeEnabled();
    expect(input).toHaveValue(100);
    for (const value of ["-1", "201", "1.5"]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.click(save);
      expect(input).toHaveAccessibleDescription(/Enter a whole number from 0 to 200\./);
    }
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: String(gain) } });
    fireEvent.click(save);
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { realtimeGain: gain } }));
    await waitFor(() => expect(screen.getByRole("slider", { name: "Call volume" })).toHaveValue(String(gain)));
    expect(screen.getByRole("button", { name: "Edit call volume, " + gain + "%" })).toHaveFocus();
    expect(screen.getByRole("slider", { name: "Voice volume" })).toHaveValue("80");
    expect(screen.getByRole("slider", { name: "Cue volume" })).toHaveValue("70");
    if (platform.electron) expect(screen.queryByRole("combobox", { name: "Audio routing" })).toBeNull();
    store.dispose();
  });
  it("lets Android save a different route for the next call while the current call is active", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime" }),
      realtime: { phase: "active", target: { kind: "thread", threadId: "named", threadTitle: "Release review" } } });
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue({ ...native,
      stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, realtimeAudioRouting: "media_phone_mic" } }));
    expect(screen.getByRole("combobox", { name: "Microphone" })).toBeDisabled();
    const route = screen.getByRole("combobox", { name: "Audio routing" });
    expect(route).toBeEnabled();
    expect(route).toHaveDisplayValue("Automatic");
    expect(route).toHaveAccessibleDescription(/next call/);
    fireEvent.change(route, { target: { value: "media_phone_mic" } });
    await waitFor(() => expect(route).toHaveDisplayValue("Media output + phone mic"));
    expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { realtimeAudioRouting: "media_phone_mic" } });
    store.dispose();
  });
  it.each([
    { electron: false, label: "Microphone", help: "For dictation only. The built-in mic lets you keep Bluetooth media playback." },
    { electron: true, label: "Microphone", help: "Used for dictation and Realtime calls." },
  ])("selects Realtime with $label and reports an unavailable server without requiring device speech", async ({ electron, label, help }) => {
    platform.electron = electron;
    const native = voiceSnapshot({ settings: voiceSettings({ speechEndpoint: "", voiceThreadId: "named" }) });
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue(voiceSnapshot({
      stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, audioMode: "realtime" },
      realtime: { availability: "unavailable" },
    })));
    expect(screen.getByRole("option", { name: "Realtime" })).toBeEnabled();
    fireEvent.change(screen.getByRole("combobox", { name: "Audio mode" }), { target: { value: "realtime" } });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Realtime is unavailable on this server."));
    expect(screen.getByRole("combobox", { name: label })).toHaveAccessibleDescription(help);
    const video = screen.queryByRole("switch", { name: "Video support" });
    const screenOff = () => screen.queryByRole("switch", { name: "Keep sharing with screen off" });
    expect(screenOff()).toBeNull();
    if (electron) expect(video).toBeNull();
    else {
      expect(video).not.toBeChecked();
      expect(video).toHaveAccessibleDescription(/new calls.*Share camera/u);
      fireEvent.click(video!);
      expect(video).toBeChecked();
      expect(localStorage.getItem("sedes-device-realtime-video")).toBe("true");
      expect(screenOff()).not.toBeChecked();
      expect(screenOff()).toHaveAccessibleDescription(/new calls.*camera sharing continues.*screen turns off or locks/u);
      fireEvent.click(screenOff()!);
      expect(screenOff()).toBeChecked();
      expect(localStorage.getItem("sedes-device-keep-sharing-with-screen-off")).toBe("true");
      fireEvent.click(video!);
      expect(screenOff()).toBeNull();
      fireEvent.click(video!);
      expect(screenOff()).toBeChecked();
      expect(fake.plugin.updateSettings).toHaveBeenCalledOnce();
      expect(fake.plugin.openRealtimeCamera).not.toHaveBeenCalled();
    }
    expect(fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    expect(fake.plugin.refreshSpeechCatalog).not.toHaveBeenCalled();
    store.dispose();
  });
  it("points to both Voice bar shortcuts and shows the current call target", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "untitled" }),
      realtime: { availability: "available" } });
    const { fake, store } = await renderPage(native);
    expect(screen.getByRole("combobox", { name: "Audio mode" })).toHaveAccessibleDescription(
      "Use the waveform in the Voice bar for a GPT call, or the handset for your default thread.",
    );
    expect(screen.getByRole("status")).toHaveTextContent("Ready · Realtime");
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 2, realtime: { ...native.realtime,
      phase: "active", generation: 6, muted: true, timing: { activeMilliseconds: 3_000, standbyMilliseconds: 0, videoMilliseconds: 0 },
      target: { kind: "thread", threadId: "named", threadTitle: "Release review" } } }));
    expect(screen.getByRole("status")).toHaveTextContent("Call active · Muted · Release review");
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 3, realtime: { ...native.realtime,
      phase: "active", generation: 7, standby: true, timing: { activeMilliseconds: 0, standbyMilliseconds: 0, videoMilliseconds: 0 },
      target: { kind: "responses" } } }));
    expect(screen.getByRole("status")).toHaveTextContent("Call standby · GPT call");
    store.dispose();
  });
  it.each([
    { client: "Android", saved: "latest_utterance", next: "all_since_last_delegation", savedReply: "automatic", nextReply: "agent_tool",
      savedModel: "gpt-6-luna", nextModel: "gpt-6.2-sol", selectedEffort: "none", nextEffort: null },
    { client: "Electron", saved: "all_since_last_delegation", next: "latest_utterance", savedReply: "agent_tool", nextReply: "automatic",
      savedModel: "gpt-6-sol", nextModel: "gpt-6.1-terra", selectedEffort: "xhigh", nextEffort: "xhigh" },
  ] as const)("reads and saves shared Realtime preferences on $client", async ({
    client, saved, next, savedReply, nextReply, savedModel, nextModel, selectedEffort, nextEffort,
  }) => {
    platform.electron = client === "Electron";
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "named" }) });
    const read = vi.fn(async (): Promise<ApplicationPreferences> => ({
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: saved,
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: savedReply,
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: savedModel,
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 5,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, revision: 7,
    }));
    const update = vi.fn(async ({ expectedRevision, ...preferences }: UpdateApplicationPreferencesRequest) => ({
      ...preferences, revision: expectedRevision + 1,
    }));
    const { fake, store } = await renderPage(native, undefined, createApplicationPreferenceControls({ read, update }));
    const select = await screen.findByRole("combobox", { name: "Speech sent to thread" });
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue(saved);
    expect(select).toHaveAccessibleDescription(/Latest utterance starts over after pauses longer than one second/);
    expect(screen.getByRole("option", { name: "Latest utterance" })).toHaveValue("latest_utterance");
    expect(screen.getByRole("option", { name: "All speech since last delegation" })).toHaveValue("all_since_last_delegation");
    expect(screen.getByRole("option", { name: "Intelligent delegation" })).toHaveValue("intelligent");
    const casualQuestions = screen.getByRole("switch", { name: "Answer casual questions in the call" });
    expect(casualQuestions).not.toBeChecked();
    const replies = screen.getByRole("combobox", { name: "Spoken replies" });
    expect(replies).toHaveValue(savedReply);
    expect(screen.getByRole("option", { name: "Automatic replies" })).toHaveValue("automatic");
    expect(screen.getByRole("option", { name: "Agent tool replies" })).toHaveValue("agent_tool");
    const gptModel = screen.getByRole("combobox", { name: "GPT call model" });
    expect(gptModel).toHaveValue(savedModel);
    expect(gptModel).toHaveAccessibleDescription("Used for new GPT calls and Intelligent delegation across your devices on this server.");
    expect(screen.getByRole("option", { name: "GPT-6 Luna" })).toHaveValue("gpt-6-luna");
    expect(screen.getByRole("option", { name: "GPT-6 Sol" })).toHaveValue("gpt-6-sol");
    expect(screen.getByRole("option", { name: "GPT-6.1 Terra" })).toHaveValue("gpt-6.1-terra");
    expect(screen.getByRole("option", { name: "GPT-6.2 Sol" })).toHaveValue("gpt-6.2-sol");
    const reasoningEffort = screen.getByRole("combobox", { name: "GPT call reasoning effort" });
    expect(reasoningEffort).toHaveValue("default");
    expect(reasoningEffort).toHaveAccessibleDescription(/new GPT calls and Intelligent delegation/);
    const eagerness = screen.getByRole("combobox", { name: "Speech eagerness" });
    expect(eagerness).toHaveValue("medium");
    expect(within(eagerness).getAllByRole("option").map(option => option.textContent)).toEqual(["Low", "Medium (default)", "High"]);
    const voice = screen.getByRole("combobox", { name: "Call voice" });
    expect(voice).toHaveValue("marin");
    const tone = screen.getByRole("combobox", { name: "Conversational tone" });
    expect(tone).toHaveValue("direct");
    expect(within(tone).getAllByRole("option").map(option => option.textContent)).toEqual(["Direct (default)", "Warm", "Upbeat"]);
    expect(within(voice).getByRole("option", { name: "Marin (default)" })).toHaveValue("marin");
    expect(within(voice).getAllByRole("option")).toHaveLength(48);
    const mexican = within(voice).getByRole("group", { name: "Spanish · Mexican" });
    expect(within(mexican).getByRole("option", { name: "Luciérnaga" })).toHaveValue("luciernaga");

    fireEvent.change(select, { target: { value: next } });
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue(next);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: next,
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: savedReply,
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: savedModel,
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 5,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, expectedRevision: 7,
    });
    const timeout = screen.getByRole("spinbutton", { name: "Disconnect after inactivity (minutes)" });
    expect(timeout).toHaveValue(5);
    fireEvent.change(timeout, { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Disconnect after inactivity (minutes)" }));
    await waitFor(() => expect(timeout).toBeEnabled());
    expect(timeout).toHaveValue(12);
    expect(update).toHaveBeenLastCalledWith({
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: next,
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: savedReply,
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: savedModel,
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, expectedRevision: 8,
    });

    const standby = screen.getByRole("switch", { name: "Standby" });
    const seconds = screen.getByRole("spinbutton", { name: "Standby after (seconds)" });
    expect(standby).toBeChecked();
    expect(seconds).toHaveValue(60);
    fireEvent.change(seconds, { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Standby after (seconds)" }));
    await waitFor(() => expect(standby).toBeEnabled());
    expect(update).toHaveBeenLastCalledWith({
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: next,
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: savedReply,
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: savedModel,
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 20, expectedRevision: 9,
    });
    fireEvent.click(standby);
    await waitFor(() => expect(standby).not.toBeChecked());
    await waitFor(() => expect(standby).toBeEnabled());
    expect(seconds).toBeDisabled();
    expect(seconds).toHaveValue(20);
    expect(timeout).toBeEnabled();
    expect(update).toHaveBeenLastCalledWith({
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: next,
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: savedReply,
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: savedModel,
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: false, realtimeStandbySeconds: 20, expectedRevision: 10,
    });
    fireEvent.change(replies, { target: { value: nextReply } });
    await waitFor(() => expect(replies).toBeEnabled());
    expect(replies).toHaveValue(nextReply);
    if (nextReply === "agent_tool") {
      expect(screen.getByRole("switch", { name: "Acknowledge handoffs" })).toHaveAccessibleDescription(
        "Let GPT-Live acknowledge a request as it starts handing it off. Applies to new default thread calls.",
      );
    }
    expect(update).toHaveBeenLastCalledWith({
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: next,
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: nextReply,
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: savedModel,
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: false, realtimeStandbySeconds: 20, expectedRevision: 11,
    });
    fireEvent.click(casualQuestions);
    await waitFor(() => expect(casualQuestions).toBeEnabled());
    expect(casualQuestions).toBeChecked();
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeAnswerCasualQuestions: true,
      realtimeDelegationSpeech: next,
      realtimeReplyMode: nextReply,
      realtimeResponsesModel: savedModel,
      realtimeResponsesReasoningEffort: null,
      expectedRevision: 12,
    }));
    fireEvent.change(reasoningEffort, { target: { value: selectedEffort } });
    await waitFor(() => expect(reasoningEffort).toBeEnabled());
    expect(reasoningEffort).toHaveValue(selectedEffort);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeResponsesModel: savedModel, realtimeResponsesReasoningEffort: selectedEffort, expectedRevision: 13,
    }));
    fireEvent.change(gptModel, { target: { value: nextModel } });
    await waitFor(() => expect(gptModel).toBeEnabled());
    expect(gptModel).toHaveValue(nextModel);
    expect(reasoningEffort).toHaveValue(nextEffort ?? "default");
    const effortValues = within(reasoningEffort).getAllByRole("option").map(option => (option as HTMLOptionElement).value);
    expect(effortValues).toEqual(nextModel === "gpt-6.2-sol"
      ? ["default", "low", "medium", "high", "xhigh"]
      : ["default", "none", "low", "medium", "high", "xhigh"]);
    expect(update).toHaveBeenLastCalledWith({
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: next,
      realtimeAnswerCasualQuestions: true, realtimeReplyMode: nextReply, realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: nextModel, realtimeResponsesReasoningEffort: nextEffort, realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: false, realtimeStandbySeconds: 20, expectedRevision: 14,
    });
    fireEvent.change(reasoningEffort, { target: { value: "default" } });
    await waitFor(() => expect(reasoningEffort).toBeEnabled());
    expect(reasoningEffort).toHaveValue("default");
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeResponsesModel: nextModel, realtimeResponsesReasoningEffort: null,
    }));
    const timing = client === "Android" ? "low" : "high";
    fireEvent.change(eagerness, { target: { value: timing } });
    await waitFor(() => expect(eagerness).toBeEnabled());
    expect(eagerness).toHaveValue(timing);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeSpeechEagerness: timing, realtimeResponsesReasoningEffort: null, realtimeDelegationSpeech: next, expectedRevision: 16,
    }));
    fireEvent.change(voice, { target: { value: "luciernaga" } });
    await waitFor(() => expect(voice).not.toHaveAttribute("aria-disabled"));
    expect(voice).toHaveValue("luciernaga");
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeCallVoice: "luciernaga", realtimeSpeechEagerness: timing, realtimeResponsesModel: nextModel, expectedRevision: 17,
    }));
    fireEvent.change(select, { target: { value: "intelligent" } });
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue("intelligent");
    expect(select).toHaveAccessibleDescription(/new default thread calls.*conversation.*shared camera context.*text request.*OpenAI charges extra/);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeDelegationSpeech: "intelligent", realtimeResponsesModel: nextModel, realtimeResponsesReasoningEffort: null,
      realtimeReplyMode: nextReply, realtimeAnswerCasualQuestions: true, expectedRevision: 18,
    }));
    fireEvent.change(tone, { target: { value: "upbeat" } });
    await waitFor(() => expect(tone).not.toHaveAttribute("aria-disabled"));
    expect(tone).toHaveValue("upbeat");
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeConversationalTone: "upbeat", realtimeCallVoice: "luciernaga", realtimeSpeechEagerness: timing,
      realtimeDelegationSpeech: "intelligent", expectedRevision: 19,
    }));
    const startup = screen.getByRole("combobox", { name: "Call startup" });
    expect(startup).toHaveValue("speech");
    expect(within(startup).getAllByRole("option").map(option => option.textContent))
      .toEqual(["Start quietly", "Greet me", "Wait for my voice"]);
    for (const mode of ["quiet", "greet"]) {
      fireEvent.change(startup, { target: { value: mode } });
      await waitFor(() => expect(startup).not.toHaveAttribute("aria-disabled"));
      expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
        realtimeCallStartup: mode, realtimeStandbyEnabled: false, realtimeStandbySeconds: 20, realtimeInactivityMinutes: 12,
      }));
      expect(screen.queryByRole("switch", { name: "Standby" })).toBeNull();
      expect(screen.queryByRole("spinbutton", { name: "Standby after (seconds)" })).toBeNull();
      expect(timeout).toBeEnabled();
    }
    fireEvent.change(startup, { target: { value: "speech" } });
    await waitFor(() => expect(startup).not.toHaveAttribute("aria-disabled"));
    expect(screen.getByRole("switch", { name: "Standby" })).not.toBeChecked();
    expect(screen.getByRole("spinbutton", { name: "Standby after (seconds)" })).toHaveValue(20);
    expect(startup).toHaveAccessibleDescription(platform.electron ? "GPT-Live waits until you speak." : /share your camera right away/);
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 2, settings: { ...native.settings, audioMode: "input" } }));
    expect(screen.getByRole("combobox", { name: "Speech sent to thread" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Spoken replies" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "GPT call model" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Speech eagerness" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Call voice" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Conversational tone" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Call startup" })).toBeInTheDocument();
    store.dispose();
  });
  it("keeps a save from the previous server from replacing the current speech preference", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "named" }) });
    const oldPreferences: ApplicationPreferences = {
      showDelegatedUnread: false, showOpenAIComposerSkills: false, autoRetryModelFailures: true, realtimeDelegationSpeech: "latest_utterance",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "agent_tool",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-luna",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 5,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "speech",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, revision: 8,
    };
    let finishOldSave!: (preferences: ApplicationPreferences) => void;
    const oldSave = new Promise<ApplicationPreferences>(resolve => { finishOldSave = resolve; });
    const { store, view } = await renderPage(native, undefined, createApplicationPreferenceControls({
      read: async () => oldPreferences,
      update: () => oldSave,
    }));
    const select = await screen.findByRole("combobox", { name: "Speech sent to thread" });
    await waitFor(() => expect(select).toBeEnabled());
    fireEvent.change(select, { target: { value: "all_since_last_delegation" } });
    expect(select).toBeDisabled();

    const currentPreferences: ApplicationPreferences = {
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: "latest_utterance",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "automatic",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "quiet",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, revision: 4,
    };
    let finishCurrentRead!: (preferences: ApplicationPreferences) => void;
    const currentRead = new Promise<ApplicationPreferences>(resolve => { finishCurrentRead = resolve; });
    const update = vi.fn(async ({ expectedRevision, ...preferences }: UpdateApplicationPreferencesRequest) => ({
      ...preferences, revision: expectedRevision + 1,
    }));
    view.rerender(<VoiceSettingsPage store={store} applicationStore={applicationStore} applicationPreferences={createApplicationPreferenceControls({
      read: () => currentRead, update,
    })} />);
    expect(select).toBeDisabled();
    expect(select).toHaveValue("");
    await act(async () => finishCurrentRead(currentPreferences));
    await act(async () => finishOldSave({ ...oldPreferences, realtimeDelegationSpeech: "all_since_last_delegation", revision: 9 }));
    expect(select).toBeEnabled();
    expect(select).toHaveValue("latest_utterance");
    expect(screen.getByRole("combobox", { name: "Spoken replies" })).toHaveValue("automatic");

    fireEvent.change(select, { target: { value: "all_since_last_delegation" } });
    await waitFor(() => expect(select).toBeEnabled());
    expect(update).toHaveBeenCalledExactlyOnceWith({
      showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: "all_since_last_delegation",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "automatic",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "medium",
      realtimeCallStartup: "quiet",
      realtimeCallVoice: "marin",
      realtimeConversationalTone: "direct",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, expectedRevision: 4,
    });
    store.dispose();
  });
  it("shows floating controls in Voice settings even with the in-app bar hidden and voice off", async () => {
    overlay.available = true;
    localStorage.setItem("sedes-device-voice-bar-when-off", "hidden");
    const { fake, store } = await renderPage(voiceSnapshot());
    const preference = screen.getByRole("combobox", { name: "In-app voice bar" });
    expect(preference).toHaveValue("hidden");
    expect(preference).toHaveAccessibleDescription(/Always keeps the bottom bar visible/);
    const show = await screen.findByRole("button", { name: "Show floating bar" });
    overlay.setEnabled.mockRejectedValueOnce({ code: "floating_voice_unavailable" });
    await act(async () => fireEvent.click(show));
    expect(show).toHaveAccessibleDescription(/Display over other apps/);
    overlay.getState.mockResolvedValueOnce({ supported: true, visible: true, enabled: true });
    await act(async () => fireEvent.click(show));
    expect(overlay.setEnabled).toHaveBeenLastCalledWith({ enabled: true, expectedConnectionGeneration: 1 });
    expect(show).toHaveAccessibleName("Hide floating bar");
    expect(preference).toHaveValue("hidden");
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("retries a failed status check and skips the control on unsupported Android versions", async () => {
    overlay.available = true;
    overlay.getState.mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ supported: false, visible: false, enabled: false });
    const { store } = await renderPage(voiceSnapshot());
    const retry = await screen.findByRole("button", { name: "Retry floating bar" });
    await act(async () => fireEvent.click(retry));
    expect(overlay.getState).toHaveBeenCalledTimes(2);
    expect(overlay.setEnabled).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /floating bar/ })).toBeNull();
    store.dispose();
  });
  it("chooses the Android in-app bar on this device without changing the native voice session", async () => {
    const { fake, store } = await renderPage(voiceSnapshot());
    fireEvent.click(screen.getByText("Bars & shortcuts").closest("summary")!);
    const select = screen.getByRole("combobox", { name: "In-app voice bar" });
    const hideInApp = screen.getByRole("switch", { name: "Hide floating bar in Sedes" });
    expect(hideInApp).not.toBeChecked();
    fireEvent.click(hideInApp);
    expect(localStorage.getItem("sedes-device-hide-floating-bar-in-sedes")).toBe("true");
    const record = screen.getByRole("switch", { name: "Tap floating icon to record" });
    expect(record).not.toBeChecked();
    expect(record).toHaveAccessibleDescription(/Input or Speak is idle.*expands the bar and starts recording/);
    fireEvent.click(record);
    expect(localStorage.getItem("sedes-device-tap-floating-icon-to-record")).toBe("true");
    expect(within(select).getAllByRole("option").map(option => option.textContent))
      .toEqual(["Always", "When enabled", "Hide when floating", "Hidden"]);
    expect(select).toHaveValue("enabled");
    for (const [value, stored] of [["always", "true"], ["floating", "floating"], ["hidden", "hidden"], ["enabled", null]] as const) {
      fireEvent.change(select, { target: { value } });
      expect(select).toHaveValue(value);
      expect(localStorage.getItem("sedes-device-voice-bar-when-off")).toBe(stored);
      expect(record).toBeVisible();
      expect(record).toBeChecked();
      expect(hideInApp).toBeChecked();
    }
    fireEvent.click(hideInApp);
    expect(localStorage.getItem("sedes-device-hide-floating-bar-in-sedes")).toBeNull();
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("chooses the desktop in-app bar on this device without a native write", async () => {
    platform.electron = true;
    localStorage.setItem("sedes-device-voice-bar-when-off", "true");
    const { fake, store } = await renderPage(voiceSnapshot());
    expect(screen.queryByRole("switch", { name: "Tap floating icon to record" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "Hide floating bar in Sedes" })).toBeNull();
    const select = screen.getByRole("combobox", { name: "In-app voice bar" });
    expect(select).toHaveValue("always");
    expect(select).toHaveAccessibleDescription(/pinned widget.*collapsed/);
    expect(within(select).getAllByRole("option").map(option => option.textContent))
      .toEqual(["Always", "When enabled", "Hide when floating", "Hidden"]);
    fireEvent.change(select, { target: { value: "floating" } });
    expect(localStorage.getItem("sedes-device-voice-bar-when-off")).toBe("floating");
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("resumes voice with the refreshed native audio mode rather than the rendered one", async () => {
    const { fake, store } = await renderPage(voiceSnapshot({ settings: voiceSettings({ audioMode: "speak", speechProvider: "server", speechEndpoint: "https://voice.test/v1" }), actions: { ...actions, canResume: true } }));
    fake.plugin.getState.mockResolvedValue(voiceSnapshot({ stateRevision: 2, settingsRevision: 4, settings: voiceSettings({ audioMode: "input", speechProvider: "server", speechEndpoint: "https://voice.test/v1" }), actions: { ...actions, canResume: true } }));
    fireEvent.click(screen.getByRole("button", { name: "Resume voice" }));
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 4, patch: { audioMode: "input" } }));
    store.dispose();
  });
  it("lists recent distinct native errors and clears them on this device", async () => {
    const error = (message: string) => ({ code: message, message });
    const { fake, store } = await renderPage(voiceSnapshot({ errors: [error("A"), error("B"), error("B"), error("C"), error("D")] }));
    const alert = screen.getByRole("alert");
    expect(within(alert).getAllByRole("listitem").map(item => item.textContent)).toEqual(["D", "C", "B"]);
    fireEvent.click(within(alert).getByRole("button", { name: "Clear errors" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    act(() => fake.emit("stateChanged", voiceSnapshot({ stateRevision: 2, errors: [error("B"), error("B"), error("C"), error("D"), error("E")] })));
    expect(screen.getByRole("alert")).toHaveTextContent("E");
    store.dispose();
  });
  it("labels the default thread control with its choice and saves bridge-safe titles", async () => {
    const { fake, store } = await renderPage(voiceSnapshot());
    expect(screen.getByRole("switch", { name: "Only play from default thread" })).toHaveAccessibleDescription("Choose a default thread first. Without one, automatic playback and recording pause.");
    fireEvent.click(screen.getByRole("button", { name: "Default thread Choose thread" }));
    expect(await screen.findByRole("dialog", { name: "Default thread" })).toBeInTheDocument();
    const list = await screen.findByRole("list", { name: "Threads" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(within(list).getByRole("button", { name: "T".repeat(600) }));
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledTimes(1));
    expect(fake.plugin.updateSettings.mock.lastCall).toEqual([{ expectedConnectionGeneration: 1, expectedRevision: 0, patch: { voiceThreadId: "long", voiceThreadTitle: "T".repeat(512) } }]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Default thread Choose thread" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Default thread Choose thread" }));
    fireEvent.click(within(await screen.findByRole("list", { name: "Threads" })).getByRole("button", { name: "Untitled thread" }));
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledTimes(2));
    expect(fake.plugin.updateSettings.mock.lastCall).toEqual([{ expectedConnectionGeneration: 1, expectedRevision: 0, patch: { voiceThreadId: "untitled", voiceThreadTitle: null } }]);
    act(() => fake.emit("settingsChanged", voiceSnapshot({ stateRevision: 3, settingsRevision: 2, settings: voiceSettings({ voiceThreadId: "untitled", voiceThreadTitle: null }) })));
    expect(screen.getByRole("button", { name: "Default thread Untitled thread" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Only play from default thread" })).toHaveAccessibleDescription("Also limits recording after notifications in Input.");
    // The saved default thread leads the picker under its label; the rest keep their order without a duplicate.
    fireEvent.click(screen.getByRole("button", { name: "Default thread Untitled thread" }));
    const pinned = await screen.findByRole("list", { name: "Threads" });
    expect(within(pinned).getAllByRole("listitem").map(item => item.textContent)).toEqual(["Current default threadUntitled thread", "T".repeat(600), "Release review"]);
    expect(within(pinned).getByRole("button", { name: "Untitled thread" })).toHaveAccessibleDescription("Current default thread");
    store.dispose();
  });
  it("saves the default recording pin without changing the playback filter", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ onlyVoiceThread: true }) });
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue({ ...native, stateRevision: 2, settingsRevision: 1,
      settings: { ...native.settings, pinDefaultVoiceThread: true } }));
    const pin = screen.getByRole("switch", { name: "Pin default thread" });
    expect(pin).not.toBeChecked();
    expect(pin).toHaveAccessibleDescription("Start on this thread even when viewing another chat.");
    fireEvent.click(pin);
    await waitFor(() => expect(pin).toBeChecked());
    expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 0, patch: { pinDefaultVoiceThread: true } });
    expect(screen.getByRole("switch", { name: "Only play from default thread" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Only play from default thread" })).toHaveAccessibleDescription("Choose a default thread first. Without one, automatic playback and recording pause.");
    store.dispose();
  });
  it("explains that the carried playback filter needs a default thread on this connection", async () => {
    const settings = voiceSettings({ audioMode: "speak", onlyVoiceThread: true });
    const native = voiceSnapshot({ settings, ready: true, readiness: "ready", phase: "idle" });
    const { fake, store } = await renderPage(native);
    expect(screen.getByRole("status")).toHaveTextContent("Automatic playback and listening are paused. Choose a default thread in General or Voice settings for this connection");
    expect(screen.getByRole("switch", { name: "Only play from default thread" })).toHaveAccessibleDescription("Choose a default thread first. Without one, automatic playback and recording pause.");
    act(() => fake.emit("settingsChanged", { ...native, stateRevision: 2, settingsRevision: 1,
      settings: { ...settings, onlyVoiceThread: false } }));
    expect(screen.getByRole("status")).toHaveTextContent(/^Voice is ready\.$/u);
    act(() => fake.emit("settingsChanged", { ...native, stateRevision: 3, settingsRevision: 2,
      settings: { ...settings, audioMode: "off" }, ready: false, readiness: "off", phase: "off" }));
    expect(screen.getByRole("status")).toHaveTextContent(/^Voice is off\.$/u);
    store.dispose();
  });
  it("saves speech cleanup on this device and reflects the native setting", async () => {
    const native = voiceSnapshot();
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue({ ...native,
      stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, cleanSpeechText: false } }));
    const toggle = screen.getByRole("switch", { name: "Clean up formatting for speech" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 0, patch: { cleanSpeechText: false } });
    store.dispose();
  });
  it("opts into recording announcements independently of Auto-listen and recording cues", async () => {
    let native = voiceSnapshot({ settings: voiceSettings({ audioMode: "input", autoListen: false, recognitionCues: false }) });
    const { fake, store } = await renderPage(native, fake => {
      fake.plugin.getState.mockImplementation(async () => native);
      vi.mocked(fake.asPlugin.updateSettings).mockImplementation(async ({ patch }) => (native = { ...native,
        stateRevision: native.stateRevision + 1, settingsRevision: native.settingsRevision + 1, settings: { ...native.settings, ...patch } }));
    });
    const toggle = screen.getByRole("switch", { name: "Announce recording thread" });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription("Say the destination before a headset or notification recording.");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(vi.mocked(fake.asPlugin.updateSettings).mock.calls.map(([input]) => input)).toEqual([
      { expectedConnectionGeneration: 1, expectedRevision: 0, patch: { announceRecordingThread: true } },
      { expectedConnectionGeneration: 1, expectedRevision: 1, patch: { announceRecordingThread: false } },
    ]);
    expect(screen.getByRole("switch", { name: "Record after notifications" })).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Recording cues" })).not.toBeChecked();
    expect(fake.plugin.startManualListen).not.toHaveBeenCalled();
    store.dispose();
  });
  it.each([false, true])("round-trips the future Keep listening preference while the current recording stays %s", async keepListening => {
    let native = voiceSnapshot({ phase: "listening", settings: voiceSettings({ audioMode: "speak" }), active: {
      id: "interaction", threadId: "named", threadTitle: "Release review", eventKind: "manual", automatic: false,
      recognitionThreadId: "named", recognitionThreadTitle: "Release review", recording: { id: "recording", keepListening, reconnecting: false },
    } });
    const { fake, store } = await renderPage(native, fake => {
      fake.plugin.getState.mockImplementation(async () => native);
      vi.mocked(fake.asPlugin.updateSettings).mockImplementation(async ({ patch }) => (native = { ...native,
        stateRevision: native.stateRevision + 1, settingsRevision: native.settingsRevision + 1, settings: { ...native.settings, ...patch } }));
    });
    const preference = screen.getByRole("switch", { name: "Auto-send after silence" });
    expect(preference).toBeChecked();
    expect(preference).toBeEnabled();
    fireEvent.click(preference);
    await waitFor(() => expect(preference).not.toBeChecked());
    await waitFor(() => expect(preference).toBeEnabled());
    expect(store.getSnapshot().native?.active?.recording?.keepListening).toBe(keepListening);
    fireEvent.click(preference);
    await waitFor(() => expect(preference).toBeChecked());
    expect(vi.mocked(fake.asPlugin.updateSettings).mock.calls.map(([input]) => input)).toEqual([
      { expectedConnectionGeneration: 1, expectedRevision: 0, patch: { keepListeningByDefault: true } },
      { expectedConnectionGeneration: 1, expectedRevision: 1, patch: { keepListeningByDefault: false } },
    ]);
    expect(store.getSnapshot().native?.active?.recording?.keepListening).toBe(keepListening);
    expect(fake.plugin.setKeepListening).not.toHaveBeenCalled();
    expect(screen.getByRole("switch", { name: "Record after notifications" })).toBeChecked();
    store.dispose();
  });
  it("opens credential management with only a connection fence and never creates a web password field", async () => {
    const { fake, store } = await renderPage(voiceSnapshot());
    expect(screen.queryByLabelText("OpenAI API key")).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Manage speech credential" }));
    await waitFor(() => expect(fake.plugin.openSpeechCredentialDialog).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1 }));
    store.dispose();
  });
  it("switches providers with an explicit endpoint and model reset", async () => {
    const { fake, store } = await renderPage(voiceSnapshot());
    fireEvent.change(screen.getByRole("combobox", { name: "Provider" }), { target: { value: "server" } });
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 0,
      patch: { speechProvider: "server", speechEndpoint: "", sttModel: "", ttsModel: "", ttsVoice: "", ttsSpeed: 1 } }));
    store.dispose();
  });
  it.each(["openai", "server"] as const)("keeps standard Original audio available without extension support for %s", async speechProvider => {
    const native = voiceSnapshot({ settings: voiceSettings({ speechProvider,
      speechEndpoint: speechProvider === "openai" ? "https://api.openai.com/v1" : "https://other-speech.test/v1" }) });
    const { fake, store } = await renderPage(native);
    const quality = screen.getByRole("combobox", { name: "Upload quality" });
    expect(quality).toHaveValue("original");
    expect(within(quality).getAllByRole("option")).toHaveLength(1);
    expect(within(quality).getByRole("option", { name: "Original (PCM)" })).toBeEnabled();
    expect(fake.plugin.setSpeechAudioQuality).not.toHaveBeenCalled();
    store.dispose();
  });
  it("offers compressed quality only for the selected capable Android model and saves with its own revision", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1", sttModel: "parakeet" }),
      speech: { audioQualityRevision: 7, credentialConfigured: true, catalogStatus: "ready",
        catalog: { source: "server", sttModels: ["parakeet", "standard"], ttsModels: [], voices: [], speed: null, formats: ["pcm"],
          audioInputFormats: { parakeet: { binaryPcm: true, binaryOpus: true }, standard: { binaryPcm: false, binaryOpus: false } } } } });
    const chosen = { ...native, stateRevision: 2, speech: { ...native.speech, audioQuality: "opus_low" as const, audioQualityRevision: 8 } };
    const { fake, store } = await renderPage(native, fake => fake.plugin.setSpeechAudioQuality.mockResolvedValue(chosen));
    const quality = screen.getByRole("combobox", { name: "Upload quality" });
    expect(within(quality).getByRole("option", { name: "High (Opus, 64 kbps)" })).toBeEnabled();
    expect(within(quality).getByRole("option", { name: "Low bandwidth (Opus, 24 kbps)" })).toBeEnabled();
    fireEvent.change(quality, { target: { value: "opus_low" } });
    await waitFor(() => expect(fake.plugin.setSpeechAudioQuality).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, expectedAudioQualityRevision: 7, audioQuality: "opus_low" }));
    await waitFor(() => expect(quality).toHaveValue("opus_low"));
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    act(() => fake.emit("stateChanged", { ...chosen, stateRevision: 3, settings: { ...chosen.settings, sttModel: "standard" } }));
    expect(quality).toHaveAccessibleDescription(/does not advertise Opus support/);
    expect(within(quality).queryByRole("option", { name: "High (Opus, 64 kbps)" })).toBeNull();
    expect(within(quality).getByRole("option", { name: "Low bandwidth (unavailable)" })).toBeDisabled();
    store.dispose();
  });
  it("keeps unsupported saved quality visible after changing provider until Original is explicitly selected", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1", sttModel: "parakeet" }),
      speech: { audioQuality: "opus_high", audioQualityRevision: 3, credentialConfigured: true, catalogStatus: "ready",
        catalog: { source: "server", sttModels: ["parakeet"], ttsModels: [], voices: [], speed: null, formats: ["pcm"],
          audioInputFormats: { parakeet: { binaryPcm: true, binaryOpus: true } } } } });
    const switched = { ...native, stateRevision: 2, settingsRevision: 1, settings: voiceSettings(),
      speech: { ...native.speech, catalog: null, credentialConfigured: false, catalogStatus: "idle" as const } };
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue(switched));
    fireEvent.change(screen.getByRole("combobox", { name: "Provider" }), { target: { value: "openai" } });
    const quality = screen.getByRole("combobox", { name: "Upload quality" });
    await waitFor(() => expect(quality).toHaveAccessibleDescription(/Choose Original to record/));
    expect(quality).toHaveValue("opus_high");
    expect(fake.plugin.setSpeechAudioQuality).not.toHaveBeenCalled();
    fake.plugin.getState.mockResolvedValue(switched);
    fake.plugin.setSpeechAudioQuality.mockResolvedValue({ ...switched, stateRevision: 3,
      speech: { ...switched.speech, audioQuality: "original", audioQualityRevision: 4 } });
    fireEvent.change(quality, { target: { value: "original" } });
    await waitFor(() => expect(fake.plugin.setSpeechAudioQuality).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, expectedAudioQualityRevision: 3, audioQuality: "original" }));
    await waitFor(() => expect(quality).toHaveValue("original"));
    store.dispose();
  });
  it.each(["idle", "loading", "error"] as const)("preserves stored Opus without declaring it unsupported while catalog support is unknown (%s)", async catalogStatus => {
    const native = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1", sttModel: "parakeet" }),
      speech: { audioQuality: "opus_high", audioQualityRevision: 3, credentialConfigured: true, catalogStatus,
        catalog: null, error: catalogStatus === "error" ? "Couldn’t refresh." : null } });
    const { fake, store } = await renderPage(native);
    const quality = screen.getByRole("combobox", { name: "Upload quality" });
    expect(quality).toHaveValue("opus_high");
    expect(quality).toHaveAccessibleDescription(catalogStatus === "loading" ? /Checking this model’s Opus support/ : /Opus support is unverified/);
    expect(quality).not.toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByText(/Choose Original to record/)).toBeNull();
    expect(within(quality).getByRole("option", { name: catalogStatus === "loading" ? "High (checking support…)" : "High (support unverified)" })).toBeDisabled();
    expect(within(quality).getByRole("option", { name: "Original (PCM)" })).toBeEnabled();
    expect(fake.plugin.setSpeechAudioQuality).not.toHaveBeenCalled();
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 2, speech: { ...native.speech, catalogStatus: "ready", error: null,
      catalog: { source: "server", sttModels: ["parakeet"], ttsModels: [], voices: [], speed: null, formats: ["pcm"],
        audioInputFormats: { parakeet: { binaryPcm: true, binaryOpus: true } } } } }));
    expect(quality).toHaveValue("opus_high");
    expect(within(quality).getByRole("option", { name: "High (Opus, 64 kbps)" })).toBeEnabled();
    expect(fake.plugin.setSpeechAudioQuality).not.toHaveBeenCalled();
    store.dispose();
  });
  it("treats missing selected-model capabilities as unknown while retaining known cached support during refresh errors", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1", sttModel: "custom-model" }),
      speech: { audioQuality: "opus_low", catalogStatus: "ready",
        catalog: { source: "server", sttModels: ["parakeet"], ttsModels: [], voices: [], speed: null, formats: ["pcm"],
          audioInputFormats: { parakeet: { binaryPcm: true, binaryOpus: true } } } } });
    const { fake, store } = await renderPage(native);
    const quality = screen.getByRole("combobox", { name: "Upload quality" });
    expect(quality).toHaveValue("opus_low");
    expect(quality).toHaveAccessibleDescription(/Opus support is unverified/);
    expect(screen.queryByText(/Choose Original to record/)).toBeNull();
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 2, settings: { ...native.settings, sttModel: "parakeet" },
      speech: { ...native.speech, catalogStatus: "error", error: "Couldn’t refresh." } }));
    expect(quality).toHaveValue("opus_low");
    expect(within(quality).getByRole("option", { name: "Low bandwidth (Opus, 24 kbps)" })).toBeEnabled();
    expect(quality).toHaveAccessibleDescription(/Original preserves captured audio/);
    expect(fake.plugin.setSpeechAudioQuality).not.toHaveBeenCalled();
    store.dispose();
  });
  it("does not offer Android upload quality controls on Electron", async () => {
    platform.electron = true;
    const { store } = await renderPage(voiceSnapshot());
    expect(screen.queryByRole("combobox", { name: "Upload quality" })).toBeNull();
    store.dispose();
  });
  it("checks catalog freshness on opening, keeps settings usable during refresh, and preserves cached options on failure", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1", ttsModel: "kokoro", ttsVoice: "af_heart" }),
      speech: { credentialConfigured: true, catalogStatus: "ready", error: null,
        catalog: { source: "server", sttModels: ["parakeet"], ttsModels: ["kokoro"], voices: ["af_heart", "af_sky"], speed: { min: 0.5, max: 2 }, formats: ["pcm"], audioInputFormats: {} } } });
    const loading = { ...native, stateRevision: 2, speech: { ...native.speech, catalogStatus: "loading" as const } };
    const { fake, store, view } = await renderPage(native, fake => fake.plugin.refreshSpeechCatalog.mockResolvedValue(loading));
    expect(fake.plugin.refreshSpeechCatalog).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, force: false });
    expect(screen.getByRole("button", { name: "Refresh models and voices" })).toHaveTextContent("Refreshing…");
    expect(screen.getByRole("button", { name: "Refresh models and voices" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Audio mode" })).toBeEnabled();
    expect(screen.getByRole("combobox", { name: "Speech voice" })).toBeEnabled();
    const failed = { ...native, stateRevision: 3, speech: { ...native.speech, catalogStatus: "error" as const, error: "Couldn’t refresh." } };
    act(() => fake.emit("stateChanged", failed));
    expect(screen.getByText("Couldn’t refresh.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: "Speech voice" }));
    expect(await screen.findByRole("option", { name: "af_sky" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "af_heart" })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search speech voice options" }), { key: "Escape" });
    view.rerender(<VoiceSettingsPage store={store} applicationStore={applicationStore} />);
    expect(fake.plugin.refreshSpeechCatalog).toHaveBeenCalledTimes(1);
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    fake.plugin.refreshSpeechCatalog.mockResolvedValue({ ...loading, stateRevision: 4 });
    fireEvent.click(screen.getByRole("button", { name: "Refresh models and voices" }));
    await waitFor(() => expect(fake.plugin.refreshSpeechCatalog).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 1, force: true }));
    expect(fake.plugin.refreshSpeechCatalog).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Speech voice" })).toBeEnabled());
    view.unmount();
    render(<VoiceSettingsPage store={store} applicationStore={applicationStore} />);
    await waitFor(() => expect(fake.plugin.refreshSpeechCatalog).toHaveBeenCalledTimes(3));
    expect(fake.plugin.refreshSpeechCatalog).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 1, force: false });
    store.dispose();
  });
  it("does not overwrite newer native settings with a late catalog refresh reply", async () => {
    const native = voiceSnapshot({ speech: { credentialConfigured: true, catalogStatus: "ready", catalog: null, error: null } });
    let resolve!: (value: NativeVoiceState) => void;
    const { fake, store } = await renderPage(native, fake => fake.plugin.refreshSpeechCatalog.mockImplementationOnce(() => new Promise(done => { resolve = done; })));
    expect(screen.getByRole("combobox", { name: "Audio mode" })).toBeEnabled();
    const newer = { ...native, stateRevision: 3, settingsRevision: 1, settings: { ...native.settings, ttsVoice: "nova" } };
    act(() => fake.emit("settingsChanged", newer));
    await act(async () => { resolve({ ...native, stateRevision: 2 }); });
    expect(screen.getByRole("combobox", { name: "Speech voice" })).toHaveTextContent("nova");
    expect(fake.plugin.refreshSpeechCatalog).toHaveBeenCalledTimes(1);
    store.dispose();
  });
  it("preserves the last action error when reopening settings checks catalog freshness", async () => {
    const native = voiceSnapshot({ speech: { credentialConfigured: true, catalogStatus: "ready", catalog: null, error: null } });
    const { fake, store, view } = await renderPage(native);
    fake.plugin.updateSettings.mockRejectedValue(new Error("Could not save voice."));
    await act(async () => { await store.update({ ttsVoice: "nova" }).catch(() => undefined); });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save voice.");
    view.unmount();
    render(<VoiceSettingsPage store={store} applicationStore={applicationStore} />);
    await waitFor(() => expect(fake.plugin.refreshSpeechCatalog).toHaveBeenCalledTimes(2));
    expect(fake.plugin.refreshSpeechCatalog).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 1, force: false });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save voice.");
    store.dispose();
  });
  it("keeps model IDs editable when catalog discovery fails and validates advertised speed limits", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1", ttsModel: "custom-tts" }),
      speech: { credentialConfigured: false, catalogStatus: "ready", error: null,
        catalog: { source: "server", sttModels: ["custom-stt"], ttsModels: ["custom-tts"], voices: ["local-voice"], speed: { min: 0.5, max: 2 }, formats: ["pcm"], audioInputFormats: {} } } });
    const { fake, store } = await renderPage(native, fake => fake.plugin.updateSettings.mockResolvedValue(native));
    fireEvent.click(screen.getByRole("combobox", { name: "Recognition model" }));
    fireEvent.click(await screen.findByRole("option", { name: "Custom…" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Recognition model" }), { target: { value: "my-new-model" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Recognition model" }));
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 0, patch: { sttModel: "my-new-model" } }));
    await waitFor(() => expect(screen.getByRole("spinbutton", { name: "Speech speed" })).toBeEnabled());
    fireEvent.change(screen.getByRole("spinbutton", { name: "Speech speed" }), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Speech speed" }));
    expect(screen.getByText("Enter a number from 0.5 to 2.")).toBeInTheDocument();
    expect(fake.plugin.updateSettings).toHaveBeenCalledTimes(1);
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 2, speech: { ...native.speech, catalogStatus: "error", catalog: null, error: "Discovery failed." } }));
    expect(screen.getByRole("combobox", { name: "Speech model" })).toHaveTextContent("custom-tts");
    expect(screen.getByText("Discovery failed.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: "Speech model" }));
    fireEvent.click(await screen.findByRole("option", { name: "Custom…" }));
    expect(screen.getByRole("textbox", { name: "Speech model" })).toHaveValue("custom-tts");
    store.dispose();
  });
  it("opens discovered voices in a touch sheet, searches without changing the setting, and saves the chosen voice", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    let native = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1", ttsModel: "kokoro-local", ttsVoice: "af_heart" }),
      speech: { credentialConfigured: true, catalogStatus: "ready", error: null,
        catalog: { source: "server", sttModels: ["parakeet-local"], ttsModels: ["kokoro-local"], voices: ["af_heart", "af_sky"], speed: { min: 0.5, max: 2 }, formats: ["pcm"], audioInputFormats: {} } } });
    const { fake, store } = await renderPage(native, fake => {
      fake.plugin.getState.mockImplementation(async () => native);
      fake.plugin.updateSettings.mockImplementation(async (input?: { patch: Partial<NativeVoiceState["settings"]> }) => {
        if (!input) throw new Error("Missing settings update");
        native = { ...native, stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, ...input.patch } };
        return native;
      });
    });
    const trigger = screen.getByRole("combobox", { name: "Speech voice" });
    await user.pointer([{ keys: "[TouchA>]", target: trigger }, { keys: "[/TouchA]", target: trigger }]);
    const dialog = screen.getByRole("dialog", { name: "Choose speech voice" });
    const search = within(dialog).getByRole("combobox", { name: "Search speech voice options" });
    expect(search).not.toHaveFocus();
    expect(dialog).toHaveAttribute("data-layout", "sheet");
    expect(within(dialog).getByRole("option", { name: "af_heart" })).toHaveAttribute("aria-selected", "true");
    await user.type(search, "sky");
    expect(within(dialog).queryByRole("option", { name: "af_heart" })).toBeNull();
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("option", { name: "af_sky" }));
    await waitFor(() => expect(trigger).toHaveTextContent("af_sky"));
    expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 0, patch: { ttsVoice: "af_sky" } });
    expect(screen.queryByRole("dialog", { name: "Choose speech voice" })).toBeNull();
    store.dispose();
  });
  it.each([false, true])("cancels custom entry without saving and keeps a failed custom save editable (touch=%s)", async touch => {
    const user = userEvent.setup();
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: touch }));
    const { fake, store } = await renderPage(voiceSnapshot());
    await user.click(screen.getByRole("combobox", { name: "Speech model" }));
    await user.click(screen.getByRole("option", { name: "Custom…" }));
    const input = screen.getByRole("textbox", { name: "Speech model" });
    await waitFor(() => expect(input).toHaveFocus());
    await user.clear(input);
    await user.keyboard("{Enter}");
    expect(input).toHaveAccessibleDescription("Enter an ID.");
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    await user.type(input, "custom-model");
    await user.click(screen.getByRole("button", { name: "Cancel custom speech model" }));
    expect(screen.getByRole("combobox", { name: "Speech model" })).toHaveTextContent("gpt-4o-mini-tts");
    expect(screen.getByRole("combobox", { name: "Speech model" })).toHaveFocus();
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    await user.click(screen.getByRole("combobox", { name: "Speech model" }));
    await user.click(screen.getByRole("option", { name: "Custom…" }));
    expect(screen.getByRole("textbox", { name: "Speech model" })).toHaveValue("gpt-4o-mini-tts");
    fake.plugin.updateSettings.mockRejectedValue(new Error("Could not save model."));
    await user.clear(screen.getByRole("textbox", { name: "Speech model" }));
    await user.type(screen.getByRole("textbox", { name: "Speech model" }), "custom-model");
    await user.click(screen.getByRole("button", { name: "Save Speech model" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Speech model" })).toHaveAccessibleDescription("Could not save model."));
    expect(screen.getByRole("textbox", { name: "Speech model" })).toHaveValue("custom-model");
    store.dispose();
  });
  it("keeps the preferred microphone across removal and reconnect with a changed device ID", async () => {
    const headset = { id: "42", type: 7, address: "AA:BB:CC:DD:EE:FF", label: "Headset" };
    const preferred = { type: headset.type, address: headset.address, name: headset.label };
    const builtIn = { id: "1", type: 15, address: "bottom", label: "Phone" };
    const native = voiceSnapshot({ settings: voiceSettings({ inputDevice: preferred }) });
    const { fake, store, view } = await renderPage(native, fake => {
      fake.plugin.listInputDevices.mockResolvedValue({ devices: [builtIn, headset] });
      fake.plugin.updateSettings.mockResolvedValue({ ...native, stateRevision: 2, settingsRevision: 1,
        settings: { ...native.settings, inputDevice: null } });
    });
    const select = screen.getByRole("combobox", { name: "Microphone" });
    await waitFor(() => expect(select).toHaveValue("42"));
    act(() => { fake.emit("inputDevicesChanged", { devices: [builtIn] }); });
    expect(select).toHaveValue("unavailable");
    expect(within(select).getByRole("option", { name: "Headset (unavailable)" })).toBeInTheDocument();
    expect(select).toHaveAccessibleDescription("Recording requires this microphone. Reconnect it or choose another input.");
    act(() => { fake.emit("inputDevicesChanged", { devices: [builtIn, { ...headset, id: "99", label: "Renamed headset" }] }); });
    expect(select).toHaveValue("99");
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(fake.plugin.startManualListen).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { inputDevice: null } }));
    expect(select).toHaveValue("");
    const removed = fake.remove.mock.calls.length;
    view.unmount();
    await waitFor(() => expect(fake.remove.mock.calls.length).toBeGreaterThan(removed));
    store.dispose();
  });
  it("saves microphone identity and disables ambiguous same-name choices", async () => {
    const devices = [{ id: "1", label: "Headset", type: 7, address: null }, { id: "2", label: "Headset", type: 7, address: null },
      { id: "3", label: "USB mic", type: 11, address: null }];
    const { fake, store } = await renderPage(voiceSnapshot(), fake => fake.plugin.listInputDevices.mockResolvedValue({ devices }));
    const select = screen.getByRole("combobox", { name: "Microphone" });
    await waitFor(() => expect(within(select).getByRole("option", { name: "Headset (Bluetooth) #1" })).toBeDisabled());
    expect(within(select).getByRole("option", { name: "Headset (Bluetooth) #2" })).toBeDisabled();
    fireEvent.change(select, { target: { value: "3" } });
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { inputDevice: { type: 11, address: null, name: "USB mic" } } }));
    store.dispose();
  });
  it("ignores an old inventory reply after a newer reconnect callback", async () => {
    let finish: (value: { devices: Array<{ id: string; type: number; address: string | null; label: string }> }) => void = () => {};
    const preferred = { type: 7, address: null, name: "Headset" };
    const { fake, store } = await renderPage(voiceSnapshot({ settings: voiceSettings({ inputDevice: preferred }) }), fake => {
      fake.plugin.listInputDevices.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    });
    const select = screen.getByRole("combobox", { name: "Microphone" });
    act(() => { fake.emit("inputDevicesChanged", { devices: [{ id: "99", type: 7, address: null, label: "Headset" }] }); });
    await act(async () => { finish({ devices: [] }); });
    expect(select).toHaveValue("99");
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("tells microphones with the same product name apart", async () => {
    const devices = [{ id: "1", label: "Pixel 7", type: 15 }, { id: "2", label: "Pixel 7", type: 15 }, { id: "3", label: "Pixel 7", type: 7 }, { id: "4", label: "USB mic", type: 11 }, { id: "5", label: " ", type: 99 }];
    expect([...inputDeviceLabels(devices).values()]).toEqual(["Pixel 7 (Built-in) #1", "Pixel 7 (Built-in) #2", "Pixel 7 (Bluetooth)", "USB mic", "Microphone"]);
    const { store } = await renderPage(voiceSnapshot(), fake => { fake.plugin.listInputDevices.mockResolvedValue({ devices: devices.map(device => ({ ...device, address: null })) }); });
    const select = await screen.findByRole("combobox", { name: "Microphone" });
    await waitFor(() => expect(within(select).getAllByRole("option").map(option => option.textContent)).toEqual(
      ["System default", "Pixel 7 (Built-in) #1", "Pixel 7 (Built-in) #2", "Pixel 7 (Bluetooth)", "USB mic", "Microphone"]));
    store.dispose();
  });
});


describe("desktop voice settings", () => {
  it("offers both speech providers and supported desktop controls without Android background or recovery controls", async () => {
    platform.electron = true;
    const { store } = await renderPage(voiceSnapshot({
      settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1", headsetControls: false }),
      recordingRecovery: recordingRecovery(),
      recovery: [{ mutationId: "pending-input", threadId: "named", status: "uncertain", cancelled: false }],
    }));
    expect(screen.getByText("Own speech server")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Provider" })).toHaveValue("server");
    expect(screen.getByRole("option", { name: "OpenAI" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Speech API endpoint" })).toHaveValue("https://speech.test/v1");
    expect(screen.getByRole("switch", { name: "Record after notifications" })).toHaveAccessibleDescription(
      "Auto-listen opens the mic after an eligible notification. In Input the thread must be on screen.");
    expect(screen.getByRole("switch", { name: "Auto-send after silence" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Recording cues" })).toBeInTheDocument();
    expect(screen.getByRole("spinbutton", { name: "Long dictation timeout (minutes)" })).toHaveAccessibleDescription(
      "When Auto-send after silence is off, recording still ends and sends at this limit.");
    expect(screen.queryByRole("switch", { name: "Headset controls" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Announce recording thread" })).not.toBeInTheDocument();
    expect(screen.queryByRole("spinbutton", { name: "Startup pre-roll (ms)" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Saved dictation" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Pending input recovery" })).not.toBeInTheDocument();
    store.dispose();
  });
  it("switches from an own server to OpenAI with a fixed endpoint and its supported preset", async () => {
    platform.electron = true;
    const initial = voiceSnapshot({ settings: voiceSettings({ speechProvider: "server", speechEndpoint: "https://speech.test/v1",
      sttModel: "parakeet", ttsModel: "kokoro", ttsVoice: "af_heart", ttsSpeed: 1.2 }) });
    const patch = { speechProvider: "openai" as const, speechEndpoint: "https://api.openai.com/v1",
      sttModel: "gpt-live-transcribe", ttsModel: "gpt-4o-mini-tts", ttsVoice: "coral", ttsSpeed: 1 };
    const { fake, store } = await renderPage(initial, fake => fake.plugin.updateSettings.mockResolvedValue({ ...initial,
      stateRevision: 2, settingsRevision: 1, settings: { ...initial.settings, ...patch } }));
    fireEvent.change(screen.getByRole("combobox", { name: "Provider" }), { target: { value: "openai" } });
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Provider" })).toHaveValue("openai"));
    expect(screen.queryByRole("textbox", { name: "Speech API endpoint" })).not.toBeInTheDocument();
    expect(screen.getByText("OpenAI API · https://api.openai.com/v1")).toBeInTheDocument();
    expect(screen.getByText("Add an OpenAI API key.")).toBeInTheDocument();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    store.dispose();
  });
  it("clears OpenAI models and endpoint when choosing an own speech server", async () => {
    platform.electron = true;
    const { fake, store } = await renderPage(voiceSnapshot());
    fireEvent.change(screen.getByRole("combobox", { name: "Provider" }), { target: { value: "server" } });
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 0,
      patch: { speechProvider: "server", speechEndpoint: "", sttModel: "", ttsModel: "", ttsVoice: "", ttsSpeed: 1 } }));
    store.dispose();
  });
  it("selects desktop microphones by their own device IDs when product names match", async () => {
    platform.electron = true;
    const devices = [{ platform: "electron" as const, id: "microphone-a", label: "USB microphone" },
      { platform: "electron" as const, id: "microphone-b", label: "USB microphone" }];
    const { store, fake } = await renderPage(voiceSnapshot({ settings: voiceSettings({ speechProvider: "server" }) }),
      fake => { fake.plugin.listInputDevices.mockResolvedValue({ devices }); });
    const select = screen.getByRole("combobox", { name: "Microphone" });
    await waitFor(() => expect(within(select).getByRole("option", { name: "USB microphone #1" })).toBeEnabled());
    expect(within(select).getByRole("option", { name: "USB microphone #2" })).toBeEnabled();
    fireEvent.change(select, { target: { value: "microphone-b" } });
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { inputDevice: { platform: "electron", deviceId: "microphone-b", name: "USB microphone" } } }));
    store.dispose();
  });
});
