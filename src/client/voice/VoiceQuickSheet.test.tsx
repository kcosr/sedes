// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizedApplicationThreadSummary } from "../../../tests/support/normalized-thread-snapshot.js";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { navigate, settingsPath, threadPath } from "../app/router.js";
import type { ApplicationPreferences, UpdateApplicationPreferencesRequest } from "../../shared/protocol/application-preferences.js";
import { GeneralSettingsPage } from "../components/settings/pages/GeneralSettingsPage.js";
import { createApplicationPreferenceControls } from "../components/settings/use-account-preferences.js";
import { NativeVoiceStore } from "./NativeVoiceStore.js";
import type { NativeVoiceState } from "./native-voice-plugin.js";
import { fakeVoicePlugin, recordingRecovery, VOICE_CONNECTION, voiceActions, voiceSettings, voiceSnapshot } from "./native-voice-test-fixture.js";
import { useVoiceState } from "./VoiceProvider.js";
import { VoiceQuickSheet } from "./VoiceQuickSheet.js";

const platform = vi.hoisted(() => ({ electron: false }));
vi.mock("../app/client-platform.js", () => ({ isAndroidClient: () => !platform.electron, isElectronClient: () => platform.electron }));

const speechEndpoint = "https://voice.test/v1";
const configuredSpeech: NativeVoiceState["speech"] = { ...voiceSnapshot().speech, credentialConfigured: true };
const actions = voiceActions({ canStart: true });
const thread = (id: string, title: string) => normalizedApplicationThreadSummary({ id, title: { text: title } });
const longTitle = "L".repeat(600);
const threads: NormalizedApplicationThreadSummary[] = [thread("long", longTitle), thread("untitled", "  "), thread("standup", "Daily standup notes"),
  { ...thread("archived", "Archived notes"), inventoryState: "archived" }, { ...thread("offline", "Offline review"), available: false }];
const ready = (settings: Parameters<typeof voiceSettings>[0] = {}) => voiceSnapshot({ phase: "idle", ready: true, readiness: "ready", actions,
  speech: configuredSpeech, settings: voiceSettings({ audioMode: "speak", speechProvider: "server", speechEndpoint, ...settings }) });
/** Native as the sheet sees it: refreshes return the current state and writes apply their patch. */
async function renderSheet(state: NativeVoiceState, host?: (store: NativeVoiceStore) => ReactElement) {
  const fake = fakeVoicePlugin();
  let current = state;
  fake.plugin.setConnection.mockResolvedValue(state);
  fake.plugin.getState.mockImplementation(async () => current);
  vi.mocked(fake.asPlugin.updateSettings).mockImplementation(async ({ patch }) => (current = { ...current, stateRevision: current.stateRevision + 1,
    settingsRevision: current.settingsRevision + 1, settings: { ...current.settings, ...patch } }));
  vi.mocked(fake.asPlugin.setDictationEnvironment).mockImplementation(async ({ preset }) => (current = { ...current,
    stateRevision: current.stateRevision + 1, speech: { ...current.speech, dictationEnvironment: {
      preset, revision: current.speech.dictationEnvironment!.revision + 1,
    } } }));
  const store = new NativeVoiceStore(fake.asPlugin, VOICE_CONNECTION, () => undefined);
  const onOpenChange = vi.fn();
  const view = render(host ? host(store) : <VoiceQuickSheet store={store} threads={threads} open onOpenChange={onOpenChange} />);
  await act(async () => { await store.initialize(); });
  return { fake, store, view, onOpenChange, sheet: screen.queryByRole("dialog", { name: "Voice" })! };
}
/** Holds the next native write until released, so the sheet stays pending. */
function holdNextWrite(fake: ReturnType<typeof fakeVoicePlugin>) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const write = vi.mocked(fake.asPlugin.updateSettings);
  const echo = write.getMockImplementation()!;
  write.mockImplementationOnce(async input => { await gate; return echo(input); });
  return () => act(async () => { release(); });
}
const patches = (fake: ReturnType<typeof fakeVoicePlugin>) => vi.mocked(fake.asPlugin.updateSettings).mock.calls.map(([input]) => input.patch);
const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
beforeEach(() => {
  platform.electron = false;
  navigate("/", { replace: true });
  Object.assign(HTMLElement.prototype, { scrollIntoView: vi.fn() });
});
afterEach(() => {
  cleanup();
  if (scrollIntoViewDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoViewDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

const callPreferences: ApplicationPreferences = {
  revision: 7, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeSpeechEagerness: "medium",
  realtimeCallStartup: "speech",
  realtimeCallVoice: "marin",
  realtimeConversationalTone: "direct",
  realtimeStandbyEnabled: true, realtimeStandbySeconds: 20, realtimeInactivityMinutes: 9,
  realtimeResponsesModel: "gpt-6-luna", realtimeResponsesReasoningEffort: "none",
  realtimeDelegationSpeech: "latest_utterance", realtimeAnswerCasualQuestions: false,
  realtimeReplyMode: "automatic", realtimeHandoffAcknowledgment: false,
};
function accountFixture() {
  let saved = callPreferences;
  const read = vi.fn(async () => saved);
  const update = vi.fn(async ({ expectedRevision, ...values }: UpdateApplicationPreferencesRequest) =>
    (saved = { ...values, revision: expectedRevision + 1 }));
  const controls = createApplicationPreferenceControls({ read, update });
  const sheet = (store: NativeVoiceStore, open = true) =>
    <VoiceQuickSheet store={store} threads={threads} open={open} onOpenChange={vi.fn()} applicationPreferences={controls} />;
  return { read, update, controls, sheet };
}

describe("voice quick sheet", () => {
  it("loads account controls only in Realtime and preserves the rest of the account when saving", async () => {
    const account = accountFixture();
    const { sheet, store, fake } = await renderSheet(ready(), account.sheet);
    expect(account.read).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByRole("radio", { name: "Realtime" }));
    const standby = await within(sheet).findByRole("switch", { name: "Standby" });
    expect(standby).toHaveAccessibleDescription("Pause after 20 seconds of quiet");
    await act(async () => fireEvent.click(standby));
    expect(standby).not.toBeChecked();
    const casual = within(sheet).getByRole("switch", { name: "Answer casual questions in the call" });
    await act(async () => fireEvent.click(casual));
    expect(casual).toBeChecked();
    fireEvent.click(within(sheet).getByRole("button", { name: "Model & reasoning" }));
    const model = await screen.findByRole("dialog", { name: "Model & reasoning" });
    const effort = within(model).getByRole("combobox", { name: "Reasoning effort" });
    expect(effort).toHaveValue("none");
    await act(async () => fireEvent.click(within(model).getByRole("radio", { name: "GPT-6.2 Sol" })));
    expect(effort).toHaveValue("default");
    const { revision, ...previous } = callPreferences;
    expect(account.update).toHaveBeenLastCalledWith({
      ...previous, expectedRevision: revision + 2, realtimeStandbyEnabled: false, realtimeAnswerCasualQuestions: true,
      realtimeResponsesModel: "gpt-6.2-sol", realtimeResponsesReasoningEffort: null,
    });
    expect(patches(fake)).toEqual([{ audioMode: "realtime" }]);
    expect(fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    store.dispose();
  });

  it("discards a late read after closing the last editor and reopening", async () => {
    const account = accountFixture();
    let finish!: (value: ApplicationPreferences) => void;
    account.read.mockImplementationOnce(() => new Promise<ApplicationPreferences>(resolve => { finish = resolve; }));
    const { store, view } = await renderSheet(ready({ audioMode: "realtime" }), account.sheet);
    expect(account.read).toHaveBeenCalledTimes(1);
    view.rerender(account.sheet(store, false));
    account.read.mockResolvedValueOnce({ ...callPreferences, revision: 12, realtimeSpeechEagerness: "high" });
    view.rerender(account.sheet(store));
    const high = await screen.findByRole("radio", { name: "High" });
    expect(account.read).toHaveBeenCalledTimes(2);
    expect(high).toBeChecked();
    await act(async () => finish(callPreferences));
    expect(high).toBeChecked();
    await act(async () => fireEvent.click(screen.getByRole("switch", { name: "Standby" })));
    expect(account.update).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 12, realtimeSpeechEagerness: "high" }));
    store.dispose();
  });

  it("shares a pending write and its rollback with General settings behind the sheet", async () => {
    const account = accountFixture();
    let reject!: (error: Error) => void;
    account.update.mockImplementationOnce(() => new Promise<ApplicationPreferences>((_, fail) => { reject = fail; }));
    const editors = (store: NativeVoiceStore, open = true) => <>
      <GeneralSettingsPage applicationPreferences={account.controls} />
      {account.sheet(store, open)}
    </>;
    const { store, view, sheet } = await renderSheet(ready({ audioMode: "realtime" }), editors);
    const autoRetry = screen.getByTestId("auto-retry-model-failures-toggle");
    expect(autoRetry).toBeEnabled();
    fireEvent.click(within(sheet).getByRole("switch", { name: "Standby" }));
    expect(autoRetry).toBeDisabled();
    view.rerender(editors(store, false));
    expect(autoRetry).toBeDisabled();
    await act(async () => reject(new Error("Conflict")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save account preferences.");
    expect(autoRetry).toBeEnabled();
    await act(async () => fireEvent.click(autoRetry));
    expect(account.read).toHaveBeenCalledTimes(1);
    expect(account.update).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 7, autoRetryModelFailures: true, realtimeStandbyEnabled: true,
    }));
    store.dispose();
  });

  it("keeps one pending save through a quick reopen and reloads after a failed write", async () => {
    const account = accountFixture();
    let reject!: (error: Error) => void;
    account.update.mockImplementationOnce(() => new Promise<ApplicationPreferences>((_, fail) => { reject = fail; }));
    const { store, sheet, view } = await renderSheet(ready({ audioMode: "realtime" }), account.sheet);
    fireEvent.click(await within(sheet).findByRole("radio", { name: "Low" }));
    view.rerender(account.sheet(store, false));
    view.rerender(account.sheet(store));
    const high = screen.getByRole("radio", { name: "High" });
    expect(high).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(high);
    expect(account.update).toHaveBeenCalledTimes(1);
    expect(account.read).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("Revision conflict")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save account preferences");
    expect(screen.getByRole("radio", { name: "Medium" })).toBeChecked();
    account.read.mockResolvedValueOnce({ ...callPreferences, revision: 11, realtimeStandbySeconds: 45 });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(screen.getByRole("radio", { name: "Realtime" })).toHaveFocus();
    expect(screen.getByRole("switch", { name: "Standby" })).toHaveAccessibleDescription("Pause after 45 seconds of quiet");
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "High" })));
    expect(account.update).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 11, realtimeStandbySeconds: 45, realtimeSpeechEagerness: "high",
    }));
    store.dispose();
  });

  it("keeps the standby preference when changing call startup and restores the confirmed mode on conflict", async () => {
    const account = accountFixture();
    account.read.mockResolvedValueOnce({ ...callPreferences, realtimeCallStartup: "quiet" });
    const { store, sheet } = await renderSheet(ready({ audioMode: "realtime" }), account.sheet);
    const startup = await within(sheet).findByRole("combobox", { name: "Call startup" });
    expect(startup).toHaveAccessibleDescription(/immediately without a greeting/);
    expect(within(sheet).queryByRole("switch", { name: "Standby" })).toBeNull();
    await act(async () => fireEvent.change(startup, { target: { value: "greet" } }));
    expect(startup).toHaveAccessibleDescription(/greet you briefly/);
    expect(within(sheet).queryByRole("switch", { name: "Standby" })).toBeNull();
    await act(async () => fireEvent.change(startup, { target: { value: "speech" } }));
    expect(within(sheet).getByRole("switch", { name: "Standby" })).toBeChecked();
    expect(account.update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeCallStartup: "speech", realtimeStandbyEnabled: true, realtimeStandbySeconds: 20, expectedRevision: 8,
    }));
    account.update.mockRejectedValueOnce(new Error("Conflict"));
    fireEvent.change(startup, { target: { value: "quiet" } });
    expect(startup).toHaveAttribute("aria-disabled", "true");
    await within(sheet).findByRole("alert");
    expect(startup).toHaveValue("speech");
    expect(within(sheet).getByRole("switch", { name: "Standby" })).toBeChecked();
    store.dispose();
  });

  it("locks the tone while saving and restores the confirmed choice on conflict", async () => {
    const account = accountFixture();
    account.update.mockRejectedValueOnce(new Error("Conflict"));
    const { store, sheet } = await renderSheet(ready({ audioMode: "realtime" }), account.sheet);
    const tone = await within(sheet).findByRole("combobox", { name: "Conversational tone" });
    expect(tone).toHaveValue("direct");
    fireEvent.change(tone, { target: { value: "warm" } });
    expect(tone).toHaveAttribute("aria-disabled", "true");
    expect(within(sheet).getByText("Warm", { selector: "span" })).toBeVisible();
    fireEvent.change(tone, { target: { value: "upbeat" } });
    await within(sheet).findByRole("alert");
    expect(account.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ realtimeConversationalTone: "warm", expectedRevision: 7 }));
    expect(tone).toHaveValue("direct");
    expect(tone).not.toHaveAttribute("aria-disabled");
    store.dispose();
  });

  it("locks the call voice while saving and restores the confirmed voice if the write fails", async () => {
    const account = accountFixture();
    account.update.mockRejectedValueOnce(new Error("Conflict"));
    const { store, sheet } = await renderSheet(ready({ audioMode: "realtime" }), account.sheet);
    const voice = await within(sheet).findByRole("combobox", { name: "Call voice" });
    expect(voice).toHaveValue("marin");
    fireEvent.change(voice, { target: { value: "compas" } });
    expect(voice).toHaveAttribute("aria-disabled", "true");
    expect(within(sheet).getByText("Compás", { selector: "span" })).toBeVisible();
    fireEvent.change(voice, { target: { value: "halo" } });
    expect(await within(sheet).findByRole("alert")).toHaveTextContent("Could not save account preferences");
    expect(account.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ realtimeCallVoice: "compas", expectedRevision: 7 }));
    expect(voice).toHaveValue("marin");
    expect(voice).not.toHaveAttribute("aria-disabled");
    store.dispose();
  });

  it("keeps Android cues and clearing the default local when account settings are unavailable", async () => {
    const account = accountFixture();
    account.read.mockRejectedValueOnce(new Error("Offline"));
    const { store, fake, sheet } = await renderSheet(ready({ audioMode: "realtime", voiceThreadId: "standup" }), account.sheet);
    expect(await within(sheet).findByRole("alert")).toHaveTextContent("Could not load account preferences");
    const cues = within(sheet).getByRole("switch", { name: "Recognition cues" });
    expect(cues).toHaveAccessibleDescription("Play tones at the start and end of new calls");
    await act(async () => fireEvent.click(cues));
    fireEvent.click(within(sheet).getByRole("button", { name: "Default thread" }));
    const picker = await screen.findByRole("dialog", { name: "Default thread" });
    await act(async () => fireEvent.click(within(picker).getByRole("button", { name: "Clear default" })));
    expect(patches(fake)).toEqual([{ recognitionCues: false }, { voiceThreadId: null, voiceThreadTitle: null }]);
    expect(fake.plugin.listInputDevices).not.toHaveBeenCalled();
    expect(account.update).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(sheet).getByRole("button", { name: "Retry" })));
    expect(within(sheet).getByRole("radio", { name: "Medium" })).toBeChecked();
    store.dispose();
  });

  it.each([
    { client: "Android", reply: "automatic" },
    { client: "Electron", reply: "agent_tool" },
  ] as const)("edits new-call settings without redirecting an active default thread call on $client", async ({ client, reply }) => {
    platform.electron = client === "Electron";
    const account = accountFixture();
    account.read.mockResolvedValueOnce({ ...callPreferences, realtimeReplyMode: reply, realtimeSpeechEagerness: "low" });
    const target = { kind: "thread" as const, threadId: "standup", threadTitle: "Daily standup notes" };
    const native = voiceSnapshot({
      settings: voiceSettings({ audioMode: "realtime", voiceThreadId: target.threadId }),
      realtime: { availability: "available", phase: "active", generation: 1, target },
    });
    const { store, sheet, fake } = await renderSheet(native, account.sheet);
    const speech = within(sheet).getByRole("combobox", { name: "Speech sent to thread" });
    expect(speech).toHaveAccessibleDescription(/Pauses over a second/);
    expect(within(speech).getAllByRole("option").map(option => option.textContent)).toEqual([
      "Latest utterance", "All speech since last delegation", "Intelligent delegation",
    ]);
    await act(async () => fireEvent.change(speech, { target: { value: "intelligent" } }));
    expect(speech).toHaveValue("intelligent");
    expect(speech).toHaveAccessibleDescription(/new default thread calls.*GPT-6 Luna.*conversation.*shared camera context.*text request.*OpenAI charges extra/);
    const { revision, ...previous } = callPreferences;
    expect(account.update).toHaveBeenCalledExactlyOnceWith({
      ...previous, expectedRevision: revision, realtimeReplyMode: reply, realtimeSpeechEagerness: "low", realtimeDelegationSpeech: "intelligent",
    });
    await act(async () => fireEvent.click(within(sheet).getByRole("radio", { name: "High" })));
    expect(account.update).toHaveBeenCalledWith(expect.objectContaining({ realtimeSpeechEagerness: "high" }));
    const voice = within(sheet).getByRole("combobox", { name: "Call voice" });
    await act(async () => fireEvent.change(voice, { target: { value: "meridian" } }));
    expect(account.update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeSpeechEagerness: "high", realtimeCallVoice: "meridian", realtimeDelegationSpeech: "intelligent", realtimeReplyMode: reply,
    }));
    expect(patches(fake)).toEqual([]);
    fireEvent.click(within(sheet).getByRole("button", { name: "Default thread" }));
    const picker = await screen.findByRole("dialog", { name: "Default thread" });
    expect(picker).toHaveAccessibleDescription(/Changes apply to your next default thread call/);
    await act(async () => fireEvent.click(within(picker).getByRole("button", { name: "Clear default" })));
    expect(within(sheet).getByRole("status")).toHaveTextContent("Call active · Daily standup notes");
    expect(within(sheet).getByRole("button", { name: "Default thread" })).toHaveAccessibleDescription("Choose thread");
    expect(fake.plugin.endRealtimeCall).not.toHaveBeenCalled();
    expect(fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    store.dispose();
  });

  it("keeps the reply submenu and selected option focused through a failed save and retry", async () => {
    const account = accountFixture();
    account.update.mockRejectedValueOnce(new Error("Conflict"));
    const { store, sheet } = await renderSheet(ready({ audioMode: "realtime" }), account.sheet);
    fireEvent.click(within(sheet).getByRole("button", { name: "Spoken replies" }));
    const menu = await screen.findByRole("dialog", { name: "Spoken replies" });
    const automatic = within(menu).getByRole("radio", { name: "Automatic replies" });
    expect(automatic).toBeChecked();
    expect(within(menu).queryByRole("switch", { name: "Acknowledge handoffs" })).toBeNull();
    await act(async () => fireEvent.click(within(menu).getByRole("radio", { name: "Agent tool replies" })));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(within(menu).getByRole("alert")).toHaveTextContent("Could not save account preferences.");
    expect(automatic).toBeChecked();
    await act(async () => fireEvent.click(within(menu).getByRole("button", { name: "Retry" })));
    expect(automatic).toHaveFocus();
    expect(within(menu).queryByRole("alert")).toBeNull();
    store.dispose();
  });

  it("tracks Electron microphones, preserves a missing device and locks the picker during calls", async () => {
    platform.electron = true;
    const mic = { platform: "electron" as const, id: "usb-mic", label: "Desk mic" };
    const initial = ready({ audioMode: "realtime" });
    const { store, fake, sheet } = await renderSheet(initial);
    const picker = within(sheet).getByRole("combobox", { name: "Microphone input" });
    act(() => fake.emit("inputDevicesChanged", { devices: [mic] }));
    const finish = holdNextWrite(fake);
    picker.focus();
    fireEvent.change(picker, { target: { value: mic.id } });
    expect(picker).toHaveAttribute("aria-disabled", "true");
    expect(picker).toHaveFocus();
    await finish();
    expect(picker).toHaveFocus();
    expect(patches(fake)).toEqual([{ inputDevice: { platform: "electron", deviceId: mic.id, name: mic.label } }]);
    expect(picker).toHaveValue(mic.id);
    act(() => fake.emit("inputDevicesChanged", { devices: [] }));
    expect(picker).toHaveDisplayValue("Desk mic (unavailable)");
    act(() => fake.emit("inputDevicesChanged", { devices: [mic] }));
    expect(picker).toHaveDisplayValue("Desk mic");
    const current = store.getSnapshot().native!;
    act(() => fake.emit("stateChanged", { ...current, stateRevision: 3,
      realtime: { ...current.realtime, availability: "available", phase: "active", generation: 1,
        timing: { activeMilliseconds: 0, standbyMilliseconds: 0, videoMilliseconds: 0 }, target: { kind: "responses" } } }));
    expect(picker).toBeDisabled();
    expect(sheet).toHaveTextContent("Finish the call to change microphones.");
    act(() => fake.emit("stateChanged", { ...current, stateRevision: 4 }));
    await act(async () => fireEvent.change(picker, { target: { value: "" } }));
    expect(patches(fake).at(-1)).toEqual({ inputDevice: null });
    store.dispose();
  });

  it.each([false, true])("starts Hands-free on the displayed destination without saving a preference (desktop=%s)", async desktop => {
    platform.electron = desktop;
    navigate(threadPath("long"));
    const native = ready({ audioMode: "input", pinDefaultVoiceThread: true, voiceThreadId: "standup", autoListen: false });
    const { fake, sheet, store, onOpenChange } = await renderSheet(native);
    const start = within(sheet).getByRole("button", { name: "Start hands-free" });
    expect(start).toHaveAccessibleDescription(/Daily standup notes.*mic reopens.*Replies stay silent/u);
    fake.plugin.startManualListen.mockResolvedValue({ ...native, stateRevision: 2 });
    fireEvent.click(start);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      threadId: "standup", threadTitle: "Daily standup notes", continuous: true });
    expect(patches(fake)).toEqual([]);
    store.dispose();
  });

  it("starts Hands-free only after a destination is chosen and forgets the choice on a connection change", async () => {
    const native = ready();
    const { fake, sheet, store } = await renderSheet(native);
    const start = within(sheet).getByRole("button", { name: "Start hands-free" });
    fireEvent.click(start);
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    expect(picker).toHaveAccessibleDescription("Choose a thread and start Hands-free.");
    expect(fake.plugin.startManualListen).not.toHaveBeenCalled();
    const reconnected = { ...native, connectionGeneration: 2, stateRevision: 2 };
    act(() => fake.emit("stateChanged", reconnected));
    await waitFor(() => expect(picker).not.toBeInTheDocument());
    fake.plugin.startManualListen.mockResolvedValue({ ...reconnected, stateRevision: 3 });
    fireEvent.click(start);
    const fresh = await screen.findByRole("dialog", { name: "Choose target thread" });
    fireEvent.click(within(fresh).getByRole("button", { name: "Daily standup notes" }));
    await waitFor(() => expect(fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 2,
      threadId: "standup", threadTitle: "Daily standup notes", continuous: true }));
    expect(patches(fake)).toEqual([]);
    store.dispose();
  });

  it("toggles Hands-free for the current recording without sending or changing how pauses work", async () => {
    const active = { id: "interaction", threadId: "standup", threadTitle: "Daily standup notes",
      eventKind: "manual", automatic: false, recognitionThreadId: "standup", recognitionThreadTitle: "Daily standup notes",
      recording: { id: "recording", keepListening: true, reconnecting: false } };
    const native = { ...ready({ autoListen: false }), active, phase: "listening" as const, actions: voiceActions({ canSend: true }) };
    const { fake, sheet, store } = await renderSheet(native);
    const toggle = within(sheet).getByRole("switch", { name: "Hands-free" });
    fake.plugin.setContinuousDictation.mockResolvedValueOnce({ ...native, active: { ...active, continuous: true }, stateRevision: 2 })
      .mockResolvedValueOnce({ ...native, stateRevision: 3 });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(within(sheet).getByRole("status")).toHaveTextContent("Listening");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(within(sheet).getByRole("status")).toHaveTextContent(/^Listening$/u);
    expect(fake.plugin.setContinuousDictation.mock.calls).toEqual([true, false].map(enabled =>
      [{ expectedConnectionGeneration: 1, recordingId: "recording", enabled }]));
    expect(fake.plugin.sendRecording).not.toHaveBeenCalled();
    expect(fake.plugin.setKeepListening).not.toHaveBeenCalled();
    expect(patches(fake)).toEqual([]);
    store.dispose();
  });

  it("keeps the session switch in place but locked when the mic yields to playback", async () => {
    const active = { id: "reply", threadId: "standup", threadTitle: "Daily standup notes", recording: null,
      eventKind: "turn.completed", automatic: true, recognitionThreadId: null, recognitionThreadTitle: null, continuous: true as const };
    const native = { ...ready({ interruptByVoice: true }), phase: "speaking" as const, active, actions: voiceActions({ canSkip: true, canStop: true }) };
    const { sheet, fake, store } = await renderSheet(native);
    const toggle = within(sheet).getByRole("switch", { name: "Hands-free" });
    expect(toggle).toBeChecked();
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(toggle).toHaveAccessibleDescription(/Change this while recording.*tap Stop/u);
    expect(within(sheet).getByRole("status")).toHaveTextContent(/^Speaking$/u);
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 2, active: { ...active,
      interruption: { threadId: "standup", threadTitle: "Daily standup notes", armed: true, speechDetected: false } } }));
    expect(within(sheet).getByRole("status")).toHaveTextContent("Speaking · Listening");
    fireEvent.click(toggle);
    expect(fake.plugin.setContinuousDictation).not.toHaveBeenCalled();
    store.dispose();
  });

  it("opts in to interrupting spoken replies without changing Auto-listen", async () => {
    const { fake, sheet, store } = await renderSheet(ready({ interruptByVoice: false, autoListen: false, waitForFirstUpdate: true }));
    const toggle = within(sheet).getByRole("switch", { name: "Interrupt by voice" });
    const wait = within(sheet).getByRole("switch", { name: "Wait for first update" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(wait).toBeChecked();
    expect(wait).toHaveAccessibleDescription(/Interrupt by voice takes priority/);
    expect(within(sheet).getByRole("button", { name: "Start hands-free" })).toHaveAccessibleDescription(/between messages.*Speaking · Listening/);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(wait).toBeChecked();
    expect(wait).toHaveAccessibleDescription(/Pause Hands-free/);
    expect(patches(fake)).toEqual([{ interruptByVoice: true }, { interruptByVoice: false }]);
    expect(within(sheet).getByRole("switch", { name: "Auto-listen" })).not.toBeChecked();
    store.dispose();
  });

  it.each(["electron", "input"])("limits voice interruption controls to Android Speak (%s)", async mode => {
    platform.electron = mode === "electron";
    const { sheet, store } = await renderSheet(ready({ audioMode: platform.electron ? "speak" : "input" }));
    expect(within(sheet).getByRole("switch", { name: "Auto-listen" })).toBeEnabled();
    expect(within(sheet).queryByRole("switch", { name: "Interrupt by voice" })).toBeNull();
    store.dispose();
  });

  it("offers the continuous dictation wait in Speak independently of Auto-listen", async () => {
    const { fake, sheet, store } = await renderSheet(ready({ autoListen: false }));
    const toggle = within(sheet).getByRole("switch", { name: "Wait for first update" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(patches(fake)).toEqual([{ waitForFirstUpdate: true }]);
    expect(within(sheet).getByRole("switch", { name: "Auto-listen" })).not.toBeChecked();
    store.dispose();
  });

  it("changes the existing recognition cue preference from the quick sheet", async () => {
    const { fake, sheet } = await renderSheet(ready({ recognitionCues: true }));
    const cues = within(sheet).getByRole("switch", { name: "Recognition cues" });
    fireEvent.click(cues);
    await waitFor(() => expect(cues).not.toBeChecked());
    expect(fake.plugin.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ patch: { recognitionCues: false } }));
  });

  it("names the mode control and every quick setting with their current values", async () => {
    const { store, sheet } = await renderSheet(ready({ voiceThreadId: "standup", voiceThreadTitle: "Daily standup notes", followComposerMode: true }));
    expect(within(sheet).getByRole("status")).toHaveTextContent("Ready");
    expect(within(sheet).getByRole("radiogroup", { name: "Audio mode" })).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: "Speak" })).toHaveAttribute("aria-checked", "true");
    expect(sheet).toHaveTextContent("Speak reads selected notifications aloud.");
    expect(within(sheet).getByRole("switch", { name: "Auto-listen" })).toHaveAccessibleDescription("Listen after eligible notifications outside Hands-free");
    expect(within(sheet).getByRole("switch", { name: "Auto-listen" })).toBeChecked();
    expect(within(sheet).getByRole("switch", { name: "Keep listening by default" })).toHaveAccessibleDescription("Keep one message open through pauses");
    expect(within(sheet).getByRole("switch", { name: "Keep listening by default" })).not.toBeChecked();
    expect(within(sheet).getByRole("button", { name: "Default thread" })).toHaveAccessibleDescription("Daily standup notes");
    expect(within(sheet).getByRole("switch", { name: "Pin default thread" })).toHaveAccessibleDescription("Use this initial recording target");
    expect(within(sheet).getByRole("switch", { name: "Pin default thread" })).not.toBeChecked();
    expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).toHaveAccessibleDescription("Limit automatic playback to this thread");
    expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).not.toBeChecked();
    expect(within(sheet).getByRole("switch", { name: "Follow composer mode" })).toHaveAccessibleDescription("Use its Steer or Queue choice");
    expect(within(sheet).getByRole("switch", { name: "Follow composer mode" })).toBeChecked();
    expect(within(sheet).getByRole("button", { name: "All voice settings" })).toBeEnabled();
    store.dispose();
  });
  it("selects the Android dictation environment independently of timing and other settings", async () => {
    const { fake, store, sheet } = await renderSheet(ready({ audioMode: "input" }));
    const choices = within(within(sheet).getByRole("radiogroup", { name: "Dictation environment" }));
    expect(choices.getByRole("radio", { name: "Quiet" })).toHaveAttribute("aria-checked", "true");
    for (const name of ["Everyday", "Loud", "Quiet"]) {
      const option = choices.getByRole("radio", { name });
      fireEvent.click(option);
      await waitFor(() => expect(option).toHaveAttribute("aria-checked", "true"));
      await waitFor(() => expect(option).not.toHaveAttribute("aria-disabled"));
    }
    expect(fake.plugin.setDictationEnvironment.mock.calls).toEqual(["everyday", "loud", "quiet"].map((preset, expectedEnvironmentRevision) =>
      [{ expectedConnectionGeneration: 1, expectedEnvironmentRevision, preset }]));
    expect(patches(fake)).toEqual([]);
    store.dispose();
  });
  it("saves the Android recording announcement independently of event announcements", async () => {
    const { fake, store, sheet } = await renderSheet(ready({ announceRecordingThread: true, announceEvents: false }));
    const toggle = within(sheet).getByRole("switch", { name: "Announce recording thread" });
    expect(toggle).toBeChecked();
    const release = holdNextWrite(fake);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(toggle);
    await release();
    await waitFor(() => expect(toggle).not.toBeChecked());
    await waitFor(() => expect(toggle).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(patches(fake)).toEqual([{ announceRecordingThread: false }, { announceRecordingThread: true }]);
    expect(within(sheet).getByRole("switch", { name: "Announce events" })).not.toBeChecked();
    store.dispose();
  });
  it("limits recording announcements to Android while retaining Electron event announcements", async () => {
    platform.electron = true;
    const { store, sheet } = await renderSheet(ready());
    expect(within(sheet).queryByRole("switch", { name: "Announce recording thread" })).toBeNull();
    expect(within(sheet).queryByRole("radiogroup", { name: "Dictation environment" })).toBeNull();
    expect(within(sheet).getByRole("switch", { name: "Announce events" })).toBeChecked();
    store.dispose();
  });
  it("reports readiness while a mode is on but voice is not ready", async () => {
    const { store, sheet } = await renderSheet(voiceSnapshot({ phase: "starting", readiness: "starting", settings: voiceSettings({ audioMode: "input", speechEndpoint }) }));
    expect(within(sheet).getByRole("status")).toHaveTextContent("Voice is starting…");
    expect(sheet).toHaveTextContent("Input keeps replies silent. Auto-listen applies only to the thread on screen.");
    store.dispose();
  });
  it("remembers Read aloud across Input and Off while keeping auto-listen separate", async () => {
    const { fake, store, sheet } = await renderSheet(ready());
    const choose = async (label: string) => {
      fireEvent.keyDown(within(sheet).getByRole("combobox", { name: "Read aloud" }), { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("option", { name: new RegExp(`^${label}`) }));
      await waitFor(() => expect(within(sheet).getByRole("combobox", { name: "Read aloud" })).toHaveTextContent(label));
      await waitFor(() => expect(within(sheet).getByRole("combobox", { name: "Read aloud" })).not.toHaveAttribute("aria-disabled"));
    };
    const announce = within(sheet).getByRole("switch", { name: "Announce events" });
    expect(announce).toBeChecked();
    fireEvent.click(announce);
    await waitFor(() => expect(announce).not.toBeChecked());
    await waitFor(() => expect(announce).not.toHaveAttribute("aria-disabled"));
    await choose("None");
    await choose("Messages");
    for (const mode of ["Input", "Off"]) {
      fireEvent.click(within(sheet).getByRole("radio", { name: mode }));
      await waitFor(() => expect(within(sheet).queryByRole("combobox", { name: "Read aloud" })).toBeNull());
      await waitFor(() => expect(within(sheet).getByRole("radio", { name: "Speak" })).not.toHaveAttribute("aria-disabled"));
      fireEvent.click(within(sheet).getByRole("radio", { name: "Speak" }));
      await waitFor(() => expect(within(sheet).getByRole("combobox", { name: "Read aloud" })).toHaveTextContent("Messages"));
      await waitFor(() => expect(within(sheet).getByRole("radio", { name: "Speak" })).not.toHaveAttribute("aria-disabled"));
    }
    await choose("Summaries");
    expect(within(sheet).getByRole("switch", { name: "Auto-listen" })).toBeChecked();
    expect(patches(fake)).toEqual([{ announceEvents: false }, { readAloud: "none" }, { readAloud: "messages" },
      { audioMode: "input" }, { audioMode: "speak" }, { audioMode: "off" }, { audioMode: "speak" }, { readAloud: "summaries" }]);
    store.dispose();
  });
  it("switches modes through the store and locks the control, keeping focus, while a write is pending", async () => {
    const { fake, store, sheet } = await renderSheet(ready());
    const release = holdNextWrite(fake);
    const manual = within(sheet).getByRole("radio", { name: "Input" });
    act(() => manual.focus());
    fireEvent.click(manual);
    expect(within(sheet).getByRole("radio", { name: "Off" })).toHaveAttribute("aria-disabled", "true");
    expect(manual).toBeEnabled();
    expect(manual).toHaveFocus();
    fireEvent.click(within(sheet).getByRole("radio", { name: "Off" }));
    await release();
    await waitFor(() => expect(within(sheet).getByRole("radio", { name: "Input" })).toHaveAttribute("aria-checked", "true"));
    await waitFor(() => expect(within(sheet).getByRole("radio", { name: "Off" })).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(within(sheet).getByRole("radio", { name: "Off" }));
    await waitFor(() => expect(within(sheet).getByRole("status")).toHaveTextContent("Voice off"));
    expect(sheet).toHaveTextContent("Off pauses voice. Choose an audio mode to use voice.");
    expect(patches(fake)).toEqual([{ audioMode: "input" }, { audioMode: "off" }]);
    store.dispose();
  });
  it("turns voice on from Off with the chosen mode, then offers Resume when native could not start a session", async () => {
    const { fake, store, sheet } = await renderSheet(voiceSnapshot({ speech: configuredSpeech, settings: voiceSettings({ speechProvider: "server", speechEndpoint }) }));
    expect(within(sheet).getByRole("status")).toHaveTextContent("Voice off");
    expect(within(sheet).queryByRole("button", { name: "Resume voice" })).toBeNull();
    fireEvent.click(within(sheet).getByRole("radio", { name: "Input" }));
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 0, patch: { audioMode: "input" } }));
    // Native saved the mode but has no session; the refreshed mode is what Resume writes back.
    const paused = voiceSnapshot({ stateRevision: 5, settingsRevision: 3, readiness: "needsResume", speech: configuredSpeech, settings: voiceSettings({ audioMode: "speak", speechProvider: "server", speechEndpoint }), actions: { ...actions, canStart: false, canResume: true } });
    fake.plugin.getState.mockResolvedValue(paused);
    act(() => fake.emit("stateChanged", { ...paused, settings: voiceSettings({ audioMode: "input", speechEndpoint }) }));
    expect(within(sheet).getByRole("status")).toHaveTextContent("Resume voice from this screen to start a new session.");
    fireEvent.click(within(sheet).getByRole("button", { name: "Resume voice" }));
    await waitFor(() => expect(fake.plugin.updateSettings).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 1, expectedRevision: 3, patch: { audioMode: "speak" } }));
    store.dispose();
  });
  it("keeps Input and Speak unavailable from Off until the speech destination is configured", async () => {
    const { fake, store, sheet } = await renderSheet(voiceSnapshot({ speech: configuredSpeech, settings: voiceSettings({ speechProvider: "server", speechEndpoint: "", sttModel: "", ttsModel: "", ttsVoice: "" }) }));
    expect(within(sheet).getByRole("radio", { name: "Input" })).toBeDisabled();
    expect(within(sheet).getByRole("radio", { name: "Speak" })).toBeDisabled();
    expect(sheet).toHaveTextContent("Off pauses voice. Set up speech in All voice settings to use Input or Speak.");
    fireEvent.click(within(sheet).getByRole("radio", { name: "Speak" }));
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("keeps configured speech disabled until its native credential is saved", async () => {
    const { fake, store, sheet } = await renderSheet(voiceSnapshot());
    expect(within(sheet).getByRole("radio", { name: "Input" })).toBeDisabled();
    expect(within(sheet).getByRole("radio", { name: "Speak" })).toBeDisabled();
    fireEvent.click(within(sheet).getByRole("radio", { name: "Speak" }));
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("sets up Realtime without device speech and directs the user to the Voice bar", async () => {
    const initial = voiceSnapshot({ settings: voiceSettings({ speechEndpoint: "" }), realtime: { availability: "available" } });
    const { fake, store, sheet } = await renderSheet(initial);
    fireEvent.click(within(sheet).getByRole("radio", { name: "Realtime" }));
    await waitFor(() => expect(within(sheet).getByRole("radio", { name: "Realtime" })).toBeChecked());
    expect(within(sheet).queryByRole("switch", { name: "Announce recording thread" })).toBeNull();
    expect(within(sheet).queryByRole("radiogroup", { name: "Dictation environment" })).toBeNull();
    expect(within(sheet).getByRole("status")).toHaveTextContent("Choose a default thread for thread calls.");
    expect(sheet).toHaveTextContent("Realtime uses the Voice bar’s waveform for a GPT call and the handset for your default thread.");
    expect(fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByRole("button", { name: "Default thread" }));
    const picker = await screen.findByRole("dialog", { name: "Default thread" });
    expect(within(picker).queryByRole("button", { name: "Clear default" })).toBeNull();
    fireEvent.click(within(picker).getByRole("button", { name: "Daily standup notes" }));
    await waitFor(() => expect(within(sheet).getByRole("status")).toHaveTextContent("Ready · Realtime"));
    expect(within(sheet).getByRole("button", { name: "Default thread" })).toHaveAccessibleDescription("Daily standup notes");
    expect(fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    expect(fake.plugin.startManualListen).not.toHaveBeenCalled();
    store.dispose();
  });
  it("explains the missing default before and after enabling playback filtering", async () => {
    const { fake, store, sheet } = await renderSheet(ready());
    fireEvent.click(within(sheet).getByRole("switch", { name: "Auto-listen" }));
    await waitFor(() => expect(within(sheet).getByRole("switch", { name: "Auto-listen" })).not.toBeChecked());
    await waitFor(() => expect(within(sheet).getByRole("switch", { name: "Follow composer mode" })).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(within(sheet).getByText("Use its Steer or Queue choice"));
    await waitFor(() => expect(within(sheet).getByRole("switch", { name: "Follow composer mode" })).toBeChecked());
    await waitFor(() => expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).not.toHaveAttribute("aria-disabled"));
    expect(within(sheet).getByRole("button", { name: "Default thread" })).toHaveAccessibleDescription("Choose thread");
    expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).toHaveAccessibleDescription("Choose a default thread first");
    fireEvent.click(within(sheet).getByText("Choose a default thread first"));
    await waitFor(() => expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).toBeChecked());
    expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).toHaveAccessibleDescription("Choose a default thread first");
    expect(patches(fake)).toEqual([{ autoListen: false }, { followComposerMode: true }, { onlyVoiceThread: true }]);
    store.dispose();
  });
  it("pins the default recording target independently of the playback filter and preserves focus while saving", async () => {
    const { fake, store, sheet } = await renderSheet(ready({ onlyVoiceThread: true }));
    const pin = within(sheet).getByRole("switch", { name: "Pin default thread" });
    act(() => pin.focus());
    const release = holdNextWrite(fake);
    fireEvent.click(pin);
    expect(pin).toHaveAttribute("aria-disabled", "true");
    expect(pin).toHaveFocus();
    fireEvent.click(within(sheet).getByRole("switch", { name: "Only play from default thread" }));
    await release();
    await waitFor(() => expect(pin).toBeChecked());
    expect(pin).toHaveFocus();
    expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).toBeChecked();
    expect(patches(fake)).toEqual([{ pinDefaultVoiceThread: true }]);
    fireEvent.click(pin);
    await waitFor(() => expect(pin).not.toBeChecked());
    expect(patches(fake)).toEqual([{ pinDefaultVoiceThread: true }, { pinDefaultVoiceThread: false }]);
    expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).toBeChecked();
    store.dispose();
  });
  it.each([false, true])("saves the future Keep listening preference while the current recording stays %s", async keepListening => {
    const native = { ...ready(), phase: "listening" as const, active: { id: "interaction", threadId: "standup", threadTitle: "Daily standup notes",
      eventKind: "manual", automatic: false, recognitionThreadId: "standup", recognitionThreadTitle: "Daily standup notes",
      recording: { id: "recording", keepListening, reconnecting: false } } };
    const { fake, store, sheet } = await renderSheet(native);
    const preference = within(sheet).getByRole("switch", { name: "Keep listening by default" });
    expect(preference).not.toBeChecked();
    expect(preference).not.toHaveAttribute("aria-disabled");
    act(() => preference.focus());
    const release = holdNextWrite(fake);
    fireEvent.click(preference);
    expect(preference).toHaveAttribute("aria-disabled", "true");
    expect(preference).toHaveFocus();
    fireEvent.click(preference);
    await release();
    await waitFor(() => expect(preference).toBeChecked());
    await waitFor(() => expect(preference).not.toHaveAttribute("aria-disabled"));
    expect(preference).toHaveFocus();
    expect(store.getSnapshot().native?.active?.recording?.keepListening).toBe(keepListening);
    fireEvent.click(preference);
    await waitFor(() => expect(preference).not.toBeChecked());
    expect(vi.mocked(fake.asPlugin.updateSettings).mock.calls.map(([input]) => input)).toEqual([
      { expectedConnectionGeneration: 1, expectedRevision: 0, patch: { keepListeningByDefault: true } },
      { expectedConnectionGeneration: 1, expectedRevision: 1, patch: { keepListeningByDefault: false } },
    ]);
    expect(store.getSnapshot().native?.active?.recording?.keepListening).toBe(keepListening);
    expect(fake.plugin.setKeepListening).not.toHaveBeenCalled();
    expect(within(sheet).getByRole("switch", { name: "Auto-listen" })).toBeChecked();
    store.dispose();
  });
  it("chooses a default thread above the sheet, pins the current choice, and keeps focus while its saved title is normalized", async () => {
    const { fake, store, sheet } = await renderSheet(ready({ voiceThreadId: "standup", voiceThreadTitle: "Daily standup notes" }));
    const choice = within(sheet).getByRole("button", { name: "Default thread" });
    act(() => choice.focus());
    fireEvent.click(choice);
    const picker = await screen.findByRole("dialog", { name: "Default thread" });
    expect(picker).toHaveAttribute("data-layer", "over-dialog");
    expect(picker).toHaveAccessibleDescription("Used when pinned or when no thread is visible.");
    const list = within(picker).getByRole("list", { name: "Threads" });
    expect(within(list).getAllByRole("listitem").map(item => item.textContent)).toEqual(["Current default threadDaily standup notes", longTitle, "Untitled thread"]);
    expect(within(list).getByRole("button", { name: "Daily standup notes" })).toHaveAccessibleDescription("Current default thread");
    const release = holdNextWrite(fake);
    fireEvent.click(within(list).getByRole("button", { name: longTitle }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Default thread" })).toBeNull());
    expect(choice).toHaveFocus();
    expect(choice).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(choice);
    expect(screen.queryByRole("dialog", { name: "Default thread" })).toBeNull();
    fireEvent.click(within(sheet).getByRole("switch", { name: "Only play from default thread" }));
    await release();
    await waitFor(() => expect(choice).toHaveAccessibleDescription("L".repeat(512)));
    expect(choice).toHaveFocus();
    expect(patches(fake)).toEqual([{ voiceThreadId: "long", voiceThreadTitle: "L".repeat(512) }]);
    fireEvent.click(choice);
    fireEvent.click(within(await screen.findByRole("list", { name: "Threads" })).getByRole("button", { name: "Untitled thread" }));
    await waitFor(() => expect(choice).toHaveAccessibleDescription("Untitled thread"));
    expect(patches(fake).at(-1)).toEqual({ voiceThreadId: "untitled", voiceThreadTitle: null });
    expect(fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(fake.plugin.retargetActiveRecognition).not.toHaveBeenCalled();
    store.dispose();
  });
  it("closes the default picker with its sheet and does not reopen it on the next visit", async () => {
    const { store, view, sheet, onOpenChange } = await renderSheet(ready());
    fireEvent.click(within(sheet).getByRole("button", { name: "Default thread" }));
    await screen.findByRole("dialog", { name: "Default thread" });
    view.rerender(<VoiceQuickSheet store={store} threads={threads} open={false} onOpenChange={onOpenChange} />);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    view.rerender(<VoiceQuickSheet store={store} threads={threads} open onOpenChange={onOpenChange} />);
    expect(screen.getByRole("dialog", { name: "Voice" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Default thread" })).toBeNull();
    store.dispose();
  });
  it("returns focus to the visible view when choosing Off removes the card that opened the sheet", async () => {
    function Card({ store }: { store: NativeVoiceStore }) {
      const [open, setOpen] = useState(false);
      const off = useVoiceState(store).native?.settings.audioMode === "off";
      return <>
        <div className="application-workspace" tabIndex={-1} inert />
        <section className="settings-content" tabIndex={-1} aria-label="Voice settings page" />
        {off ? null : <button type="button" onClick={() => setOpen(true)}>Open voice controls</button>}
        <VoiceQuickSheet store={store} threads={threads} open={open} onOpenChange={setOpen} />
      </>;
    }
    const { store } = await renderSheet(ready(), store => <Card store={store} />);
    const opener = screen.getByRole("button", { name: "Open voice controls" });
    act(() => opener.focus());
    fireEvent.click(opener);
    const sheet = screen.getByRole("dialog", { name: "Voice" });
    fireEvent.click(within(sheet).getByRole("radio", { name: "Off" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Open voice controls" })).toBeNull());
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.getByRole("region", { name: "Voice settings page" })).toHaveFocus());
    store.dispose();
  });
  it("opens a submenu above the drawer and closes the drawer on navigation", async () => {
    const account = accountFixture();
    const closeDrawer = vi.fn();
    const { store, sheet } = await renderSheet(ready({ audioMode: "realtime" }), store =>
      <VoiceQuickSheet store={store} threads={threads} open onOpenChange={vi.fn()} closeDrawer={closeDrawer}
        applicationPreferences={account.controls} />);
    fireEvent.click(within(sheet).getByRole("button", { name: "Model & reasoning" }));
    const menu = await screen.findByRole("dialog", { name: "Model & reasoning" });
    expect(menu).toHaveAttribute("data-layer", "blocking");
    fireEvent.click(within(menu).getByRole("button", { name: "Back to Voice" }));
    expect(closeDrawer).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByRole("button", { name: "All voice settings" }));
    expect(closeDrawer).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe(settingsPath("voice"));
    store.dispose();
  });
  it("opens all voice settings and closes the sheet", async () => {
    const { store, sheet, onOpenChange } = await renderSheet(ready());
    fireEvent.click(within(sheet).getByRole("button", { name: "All voice settings" }));
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(window.location.pathname).toBe(settingsPath("voice"));
    store.dispose();
  });
  it("copies saved text while Off only after native succeeds, retaining the recording after copy and failure", async () => {
    const saved = recordingRecovery({ revision: 4, captureIncomplete: true, canRetryRecognition: false, canCopyRecognizedText: true });
    const native = voiceSnapshot({ recordingRecovery: saved });
    const { fake, store, sheet } = await renderSheet(native);
    const copy = within(sheet).getByRole("button", { name: "Copy text" });
    let release!: (value: NativeVoiceState) => void;
    fake.plugin.copyRecognizedRecordingText.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    expect(sheet).toHaveTextContent("Needs transcription");
    expect(within(sheet).getByRole("button", { name: "Retry recognition" })).toHaveAttribute("aria-disabled", "true");
    act(() => copy.focus());
    fireEvent.click(copy);
    expect(copy).toHaveAttribute("aria-disabled", "true");
    expect(copy).toHaveFocus();
    fireEvent.click(copy);
    expect(sheet).not.toHaveTextContent("Copied.");
    expect(fake.plugin.copyRecognizedRecordingText).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: saved.recordingId, expectedRecoveryRevision: 4 });
    await act(async () => release({ ...native, stateRevision: 2 }));
    await waitFor(() => expect(sheet).toHaveTextContent("Copied."));
    expect(copy).toHaveFocus();
    expect(store.getSnapshot().native?.recordingRecovery).toEqual(saved);
    fake.plugin.copyRecognizedRecordingText.mockRejectedValueOnce(new Error("Clipboard unavailable."));
    fireEvent.click(copy);
    await waitFor(() => expect(sheet).toHaveTextContent("Clipboard unavailable."));
    expect(sheet).not.toHaveTextContent("Copied.");
    expect(store.getSnapshot().native?.recordingRecovery).toEqual(saved);
    expect(within(sheet).getByRole("button", { name: "Add to composer" })).toHaveAttribute("aria-disabled", "true");
    store.dispose();
  });
  it("does not report a stale copy as a copy of the current saved dictation", async () => {
    const saved = recordingRecovery({ canCopyRecognizedText: true });
    const native = voiceSnapshot({ recordingRecovery: saved });
    const { fake, store, sheet } = await renderSheet(native);
    let release!: (value: NativeVoiceState) => void;
    fake.plugin.copyRecognizedRecordingText.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    fireEvent.click(within(sheet).getByRole("button", { name: "Copy text" }));
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 3, recordingRecovery: { ...saved, revision: 2 } }));
    await act(async () => release({ ...native, stateRevision: 2 }));
    expect(sheet).not.toHaveTextContent("Copied.");
    expect(store.getSnapshot().native?.recordingRecovery?.revision).toBe(2);
    store.dispose();
  });
  it.each([
    ["unfinished", "Finish transcription to add to the composer."],
    ["unknown", "Original thread unknown."],
    ["archived", "Unarchive the original thread to add text."],
    ["offline", "Original thread unavailable."],
  ])("explains the %s composer restriction visibly and accessibly", async (reason, message) => {
    const saved = recordingRecovery({ canCopyRecognizedText: true, hasUnrecognizedAudio: reason === "unfinished",
      threadId: reason === "unknown" ? null : reason === "unfinished" ? "standup" : reason });
    const { fake, store, sheet } = await renderSheet(voiceSnapshot({ recordingRecovery: saved }));
    const add = within(sheet).getByRole("button", { name: "Add to composer" });
    expect(add).toHaveAttribute("aria-disabled", "true");
    expect(add).toHaveAccessibleDescription(message);
    expect(within(sheet).getByText(message)).toBeVisible();
    fireEvent.click(add);
    expect(fake.plugin.readRecognizedRecordingText).not.toHaveBeenCalled();
    expect(store.getSnapshot().pending).toBe(false);
    store.dispose();
  });
  it("adds recognized text to the original composer while Off, closes the sheet, and retains recovery", async () => {
    const saved = recordingRecovery({ revision: 4, stage: "ready", hasUnrecognizedAudio: false, captureIncomplete: true,
      canRetryRecognition: false, canCopyRecognizedText: true, canSend: true });
    const { fake, store, sheet, onOpenChange } = await renderSheet(voiceSnapshot({ recordingRecovery: saved }));
    const append = vi.fn();
    store.registerComposer(saved.threadId!, append);
    fake.plugin.readRecognizedRecordingText.mockResolvedValue({ recordingId: saved.recordingId, revision: 4,
      threadId: saved.threadId!, text: "Recovered words" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Add to composer" }));
    await waitFor(() => expect(append).toHaveBeenCalledExactlyOnceWith("Recovered words"));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(within(sheet).getByRole("button", { name: "Added to composer" })).toHaveAttribute("aria-disabled", "true");
    expect(store.getSnapshot().native?.recordingRecovery).toEqual(saved);
    expect(fake.plugin.sendRecoveredRecording).not.toHaveBeenCalled();
    expect(fake.plugin.discardRecording).not.toHaveBeenCalled();
    store.dispose();
  });
  it("sends interrupted dictation explicitly at the current revision and preserves focus through pending work", async () => {
    const saved = recordingRecovery({ stage: "ready", revision: 4, hasUnrecognizedAudio: false, captureIncomplete: true,
      canRetryRecognition: false, canSend: true });
    const native = voiceSnapshot({ recordingRecovery: saved });
    const { fake, store, sheet } = await renderSheet(native);
    expect(sheet).toHaveTextContent("Recording interrupted");
    const send = within(sheet).getByRole("button", { name: "Send" });
    expect(send).not.toHaveAttribute("aria-disabled");
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 2, recordingRecovery: { ...saved, revision: 5 } }));
    let release!: (value: NativeVoiceState) => void;
    fake.plugin.sendRecoveredRecording.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    act(() => send.focus());
    fireEvent.click(send);
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).toHaveFocus();
    fireEvent.click(send);
    expect(fake.plugin.sendRecoveredRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      recordingId: saved.recordingId, expectedRecoveryRevision: 5 });
    await act(async () => release({ ...native, stateRevision: 3,
      recordingRecovery: { ...saved, revision: 6, stage: "admitting", captureIncomplete: false, canSend: false, canDiscard: true } }));
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).toHaveFocus();
    const discard = within(sheet).getByRole("button", { name: "Discard" });
    expect(discard).not.toHaveAttribute("aria-disabled");
    expect(discard).toHaveAttribute("data-variant", "destructive-outline");
    fake.plugin.discardRecording.mockResolvedValue(voiceSnapshot({ stateRevision: 4 }));
    fireEvent.click(discard);
    const confirm = await screen.findByRole("dialog", { name: "Discard saved dictation?" });
    expect(confirm).toHaveAttribute("data-layer", "over-dialog");
    expect(confirm).toHaveTextContent("Discarding deletes this saved dictation from this device.");
    expect(fake.plugin.discardRecording).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard dictation" }));
    await waitFor(() => expect(fake.plugin.discardRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      recordingId: saved.recordingId, expectedRecoveryRevision: 6 }));
    expect(fake.plugin.stopCurrentInteraction).not.toHaveBeenCalled();
    store.dispose();
  });
  it("offers an explicit storage retry while Off even when the client connection is registered", async () => {
    const native = voiceSnapshot({ readiness: "storageUnavailable", phase: "error" });
    const { fake, store, sheet } = await renderSheet(native);
    expect(sheet).toHaveTextContent("Recording storage is unavailable. Retry the voice connection.");
    fireEvent.click(within(sheet).getByRole("button", { name: "Retry voice connection" }));
    await waitFor(() => expect(fake.plugin.setConnection).toHaveBeenLastCalledWith({ ...VOICE_CONNECTION, reconnect: true }));
    store.dispose();
  });
  it.each([false, true])("starts a new recording during older admission using the visible or pinned target (pinned: %s)", async pinned => {
    navigate(threadPath("long"));
    const saved = recordingRecovery({ stage: "admitting", hasUnrecognizedAudio: false, admission: {
      mutationId: "50000000-0000-4000-8000-000000000001", status: "uncertain", cancelled: false } });
    const native = { ...ready({ pinDefaultVoiceThread: pinned, voiceThreadId: "standup" }), recordingRecovery: saved };
    const { fake, store, sheet, onOpenChange } = await renderSheet(native);
    fake.plugin.startManualListen.mockResolvedValue({ ...native, stateRevision: 2 });
    fireEvent.click(within(sheet).getByRole("button", { name: "Start new recording" }));
    await waitFor(() => expect(fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      threadId: pinned ? "standup" : "long", threadTitle: pinned ? "Daily standup notes" : "L".repeat(512) }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(store.getSnapshot().native?.recordingRecovery).toEqual(saved);
    store.dispose();
  });
  it("uses the retained fallback without a viewed thread while older dictation waits for admission", async () => {
    navigate("/");
    const saved = recordingRecovery({ stage: "admitting", hasUnrecognizedAudio: false, admission: {
      mutationId: "50000000-0000-4000-8000-000000000001", status: "uncertain", cancelled: false } });
    const native = { ...ready({ voiceThreadId: "standup" }), recordingRecovery: saved,
      retainedVoiceTarget: { threadId: "outside-inventory", threadTitle: "Retained destination", revision: 3 } };
    const { fake, store, sheet, onOpenChange } = await renderSheet(native);
    fake.plugin.startManualListen.mockResolvedValue({ ...native, stateRevision: 2 });
    fireEvent.click(within(sheet).getByRole("button", { name: "Start new recording" }));
    await waitFor(() => expect(fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      threadId: "outside-inventory", threadTitle: "Retained destination" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(window.location.pathname).toBe("/");
    expect(store.getSnapshot().native?.recordingRecovery).toEqual(saved);
    store.dispose();
  });
  it("explains a retained dictation blocking default Keep listening and updates when the default changes", async () => {
    const saved = recordingRecovery({ stage: "admitting", hasUnrecognizedAudio: false, admission: {
      mutationId: "50000000-0000-4000-8000-000000000001", status: "uncertain", cancelled: false } });
    const native = { ...ready(), recordingRecovery: saved };
    const { fake, store, sheet } = await renderSheet(native);
    const explanation = "Resolve saved dictation first to start with Keep listening.";
    expect(within(sheet).getByRole("button", { name: "Start new recording" })).toBeEnabled();
    expect(within(sheet).queryByText(explanation)).toBeNull();
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 2, settingsRevision: 1,
      settings: { ...native.settings, keepListeningByDefault: true }, actions: { ...native.actions, canStart: false } }));
    expect(within(sheet).getByRole("switch", { name: "Keep listening by default" })).toBeChecked();
    expect(within(sheet).queryByRole("button", { name: "Start new recording" })).toBeNull();
    expect(within(sheet).getByText(explanation)).toBeInTheDocument();
    act(() => fake.emit("stateChanged", { ...native, stateRevision: 3, settingsRevision: 2 }));
    expect(within(sheet).getByRole("switch", { name: "Keep listening by default" })).not.toBeChecked();
    expect(within(sheet).getByRole("button", { name: "Start new recording" })).toBeEnabled();
    expect(within(sheet).queryByText(explanation)).toBeNull();
    expect(fake.plugin.startManualListen).not.toHaveBeenCalled();
    store.dispose();
  });
  it("shows only the current-recording explanation when saved dictation blocks both Keep listening actions", async () => {
    const native: NativeVoiceState = { ...ready({ keepListeningByDefault: true }), phase: "listening", active: {
      id: "current", eventKind: "manual", threadId: "standup", threadTitle: "Daily standup notes",
      recognitionThreadId: "standup", recognitionThreadTitle: "Daily standup notes", automatic: false,
      recording: { id: "current-recording", keepListening: false, reconnecting: false } },
      actions: voiceActions({ canStop: true, keepListeningBlockedReason: "saved_recording_pending" }),
      recordingRecovery: recordingRecovery() };
    const { store, sheet } = await renderSheet(native);
    expect(within(sheet).getAllByText(/^Resolve saved dictation first/u)).toHaveLength(1);
    expect(within(sheet).getByText("Resolve saved dictation first to enable Keep listening for the current recording.")).toBeInTheDocument();
    expect(within(sheet).queryByText("Resolve saved dictation first to start with Keep listening.")).toBeNull();
    expect(within(sheet).queryByRole("button", { name: "Start new recording" })).toBeNull();
    store.dispose();
  });
  it("chooses a target without saving an unavailable pin and retains older admission", async () => {
    navigate(threadPath("long"));
    const saved = recordingRecovery({ stage: "admitting", hasUnrecognizedAudio: false, admission: {
      mutationId: "50000000-0000-4000-8000-000000000001", status: "reconciling", cancelled: false } });
    const native = { ...ready({ pinDefaultVoiceThread: true, voiceThreadId: "offline" }), recordingRecovery: saved };
    const { fake, store, sheet, onOpenChange } = await renderSheet(native);
    fake.plugin.startManualListen.mockResolvedValue({ ...native, stateRevision: 3 });
    fireEvent.click(within(sheet).getByRole("button", { name: "Start new recording" }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    expect(picker).toHaveAccessibleDescription("Choose a thread and start recording.");
    expect(within(picker).queryByRole("button", { name: "Offline review" })).toBeNull();
    fireEvent.click(within(picker).getByRole("button", { name: "Daily standup notes" }));
    await waitFor(() => expect(fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      threadId: "standup", threadTitle: "Daily standup notes" }));
    expect(patches(fake)).toEqual([]);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(store.getSnapshot().native?.recordingRecovery).toEqual(saved);
    store.dispose();
  });
});
