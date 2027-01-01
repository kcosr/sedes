// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopHostBridge } from "../../../electron/desktop-contract.js";
import { normalizedApplicationThreadSummary } from "../../../tests/support/normalized-thread-snapshot.js";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { installNavigationBlocker, navigate, routeHistoryIndex, threadPath, threadTurnPath } from "../app/router.js";
import { DefaultThreadResolutionProvider } from "../app/default-thread.js";
import type { NativeVoiceState } from "./native-voice-plugin.js";
import type { FloatingVoiceState } from "./floating-voice.js";
import { disconnectedVoiceSnapshot, fakeVoicePlugin, recordingRecovery, VOICE_CONNECTION, VOICE_IDENTITY, voiceActions, voiceSettings, voiceSnapshot } from "./native-voice-test-fixture.js";

const voice = vi.hoisted(() => ({ android: true, fake: undefined as unknown as ReturnType<typeof fakeVoicePlugin> }));
vi.mock("../app/client-platform.js", () => ({ isAndroidClient: () => voice.android, isElectronClient: () => !voice.android }));
const app = vi.hoisted(() => ({ addListener: vi.fn(async (_event: string, _listener: () => void) => ({ remove: vi.fn(async () => undefined) })) }));
vi.mock("@capacitor/app", () => ({ App: app }));
const floating = vi.hoisted(() => ({
  configure: vi.fn(async () => ({ visible: false, enabled: false, supported: true })),
  getState: vi.fn(async () => ({ visible: false, enabled: false, supported: true })),
  setEnabled: vi.fn(async (): Promise<void> => {}),
  addListener: vi.fn(async (_event: string, _listener: (state: FloatingVoiceState) => void) => ({ remove: vi.fn(async () => undefined) })),
}));
vi.mock("@capacitor/core", async importOriginal => {
  const original = await importOriginal<typeof import("@capacitor/core")>();
  return { ...original,
    Capacitor: { ...original.Capacitor, isPluginAvailable: (name: string) => name === "FloatingVoice" || original.Capacitor.isPluginAvailable(name) },
    registerPlugin: (name: string) => name === "FloatingVoice" ? floating : original.registerPlugin(name),
  };
});
vi.mock("./native-voice-plugin.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./native-voice-plugin.js")>(),
  hasNativeVoice: () => true,
  nativeVoice: new Proxy({}, { get: (_target, key) => Reflect.get(voice.fake.plugin, key) }),
}));

import { VoiceProvider, useNativeVoice } from "./VoiceProvider.js";
import { RealtimeDeviceOptions } from "./VoiceSettingsPage.js";
import { VoiceControls } from "./VoiceControls.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { useVoiceBarVisibility } from "./voice-bar-preference.js";
import { installThreadPanelOpenRequestListener, type ThreadPanelOpenRequest } from "../workspace-panels/thread-panel-navigation.js";

type Active = NonNullable<NativeVoiceState["active"]>;
const longTitle = "L".repeat(600);
const thread = (id: string, title: string) => normalizedApplicationThreadSummary({ id, title: { text: title } });
const threads: NormalizedApplicationThreadSummary[] = [thread("long", longTitle), thread("untitled", "  "), thread("named", "Release review"),
  { ...thread("archived", "Archived notes"), inventoryState: "archived" }, { ...thread("offline", "Offline review"), available: false }];
const idleActions = voiceActions({ canStart: true });
const ready = (patch: Partial<NativeVoiceState> = {}) => voiceSnapshot({ ready: true, readiness: "ready", phase: "idle", settings: voiceSettings({ audioMode: "speak" }),
  speech: { ...voiceSnapshot().speech, credentialConfigured: true }, actions: idleActions, ...patch });
const item = (active: Partial<Active>): Active => ({ id: "item", eventKind: null, threadId: null, threadTitle: null, recognitionThreadId: null, recognitionThreadTitle: null, automatic: false, recording: null, ...active });
const listening = (active: Partial<Active>) => ready({ phase: "listening",
  actions: voiceActions({ canStop: true, canRetarget: true, canSetKeepListening: true, keepListeningBlockedReason: null }),
  active: item({ recording: { id: "recording", keepListening: false, reconnecting: false }, ...active }) });
const speaking = (active: Partial<Active>, patch: Partial<NativeVoiceState> = {}) => ready({ phase: "speaking",
  actions: voiceActions({ canStop: true, canSkip: true, canRecordDuringPlayback: active.threadId != null, canRetarget: !!active.interruption }), active: item({ automatic: true, ...active }), ...patch });
/** Sets the device preference through its hook, as Settings → Voice does. */
function ShowWhenOff({ value }: { value: boolean }) {
  const [, setShow] = useVoiceBarVisibility();
  useEffect(() => { setShow(value ? "always" : "enabled"); }, [setShow, value]);
  return null;
}
function SubmissionComposerFixture({ threadId, ready }: { threadId: string; ready: boolean }) {
  const store = useNativeVoice();
  const owner = useRef<object>({}).current;
  useEffect(() => store?.registerSubmissionComposer(threadId, () => {}, ready, owner), [store, threadId, ready, owner]);
  return null;
}
function renderControls(showWhenOff?: boolean) {
  const tree = (show?: boolean) => <VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
    {show === undefined ? null : <ShowWhenOff value={show} />}<VoiceControls threads={threads} /></VoiceProvider>;
  const view = render(tree(showWhenOff));
  return { ...view, setShowWhenOff: (show: boolean) => view.rerender(tree(show)) };
}
const card = () => screen.getByRole("group", { name: "Voice controls" });
const findCard = () => screen.findByRole("group", { name: "Voice controls" });
/** The card's buttons by accessible name, in order. */
const buttons = () => within(card()).getAllByRole("button").map(button => button.getAttribute("aria-label"));
/** The two visible lines, with the separator dots spaced as they read. */
const lines = () => Array.from(card().querySelectorAll(".voice-card-title, .voice-card-sub"), line => line.textContent!.replace(/\s*·\s*/gu, " · "));
function clickAtTime(element: HTMLElement, at: number, detail = 1, x = 20) {
  const event = new MouseEvent("click", { bubbles: true, detail, clientX: x, clientY: 20 });
  Object.defineProperty(event, "timeStamp", { value: at });
  fireEvent(element, event);
}
beforeEach(() => {
  voice.android = true; app.addListener.mockClear();
  floating.addListener.mockClear();
  floating.configure.mockReset();
  floating.getState.mockReset();
  floating.setEnabled.mockReset();
  voice.fake = fakeVoicePlugin(); navigate("/", { replace: true });
  // Another tab clearing storage resets the preference to its default.
  localStorage.clear(); window.dispatchEvent(new StorageEvent("storage", { key: null }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("floating voice and the in-app bar", () => {
  const present = (visible: boolean, enabled = visible): FloatingVoiceState => ({ visible, enabled, supported: true });
  const changeVisibility = (visible: boolean, enabled = visible) => act(() => {
    for (const [name, listener] of floating.addListener.mock.calls) if (name === "visibilityChanged") listener(present(visible, enabled));
  });
  const noCard = () => expect(screen.queryByRole("group", { name: "Voice controls" })).toBeNull();
  it("keeps the floating bar visible with Always until automatic hiding is enabled separately", async () => {
    localStorage.setItem("sedes-device-voice-bar-when-off", "true");
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    const view = renderControls();
    await findCard();
    expect(floating.configure).toHaveBeenLastCalledWith(expect.objectContaining({ hideInApp: false }));
    changeVisibility(true);
    expect(card()).toBeVisible();
    const key = "sedes-device-hide-floating-bar-in-sedes";
    localStorage.setItem(key, "true");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(floating.configure).toHaveBeenLastCalledWith(expect.objectContaining({ hideInApp: true }));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(floating.configure).toHaveBeenLastCalledWith(expect.objectContaining({ hideInApp: true }));
      view.setShowWhenOff(false);
      expect(floating.configure).toHaveBeenLastCalledWith(expect.objectContaining({ hideInApp: true }));
      localStorage.removeItem(key);
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      expect(floating.configure).toHaveBeenLastCalledWith(expect.objectContaining({ hideInApp: false }));
    } finally { visibility.mockRestore(); }
  });
  it.each(["off", "input", "speak", "realtime"] as const)("controls the floating bar in %s without starting voice", async audioMode => {
    localStorage.setItem("sedes-device-hide-floating-bar-in-sedes", "true");
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot({ settings: voiceSettings({ audioMode }) }));
    floating.getState.mockResolvedValueOnce(present(false, true));
    renderControls(true);
    fireEvent.click(within(await findCard()).getByRole("button", { name: "Open voice controls" }));
    const toggle = await screen.findByRole("switch", { name: "Floating bar", checked: true });
    expect(toggle).toHaveAccessibleDescription(/when you leave Sedes/);
    await act(async () => fireEvent.click(toggle));
    expect(floating.setEnabled).toHaveBeenCalledExactlyOnceWith({ enabled: false, expectedConnectionGeneration: 1 });
    expect(toggle).not.toBeChecked();
    floating.getState.mockResolvedValueOnce(present(false, true));
    await act(async () => fireEvent.click(toggle));
    expect(floating.setEnabled).toHaveBeenLastCalledWith({ enabled: true, expectedConnectionGeneration: 1 });
    expect(toggle).toBeChecked();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it("waits for Android permission without claiming success or issuing a second request on resume", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    renderControls();
    fireEvent.click(within(await findCard()).getByRole("button", { name: "Open voice controls" }));
    const button = await screen.findByRole("switch", { name: "Floating bar", checked: false });
    let finish!: () => void;
    floating.setEnabled.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    await act(async () => finish());
    expect(button).toHaveAccessibleDescription(/Allow Sedes to display over other apps/);
    expect(button).not.toBeChecked();
    floating.getState.mockResolvedValueOnce(present(true));
    await act(async () => { for (const [name, listener] of app.addListener.mock.calls) if (name === "resume") listener(); });
    expect(button).toBeChecked();
    expect(floating.setEnabled).toHaveBeenCalledOnce();
  });
  it("trusts the newest visibility event over stale reads and drops a late failure after disconnect", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    let read!: (state: FloatingVoiceState) => void;
    floating.getState.mockImplementationOnce(() => new Promise(resolve => { read = resolve; }));
    renderControls();
    fireEvent.click(within(await findCard()).getByRole("button", { name: "Open voice controls" }));
    await waitFor(() => expect(floating.getState).toHaveBeenCalledOnce());
    changeVisibility(true);
    await act(async () => read(present(false)));
    const button = screen.getByRole("switch", { name: "Floating bar", checked: true });
    let fail!: (reason: unknown) => void;
    floating.setEnabled.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    fireEvent.click(button);
    act(() => voice.fake.emit("stateChanged", disconnectedVoiceSnapshot(2)));
    act(() => voice.fake.emit("stateChanged", ready({ connectionGeneration: 2 })));
    fireEvent.click(within(await findCard()).getByRole("button", { name: "Open voice controls" }));
    const fresh = await screen.findByRole("switch", { name: "Floating bar", checked: false });
    await act(async () => fail({ code: "voice_changed" }));
    expect(screen.queryByRole("alert")).toBeNull();
    floating.setEnabled.mockRejectedValueOnce({ code: "resume_from_visible_app" });
    await act(async () => fireEvent.click(fresh));
    expect(floating.setEnabled).toHaveBeenLastCalledWith({ enabled: true, expectedConnectionGeneration: 2 });
    expect(fresh).toHaveAccessibleDescription(/Resume voice in Sedes/);
  });
  it("hides only for an actual floating window, ignoring late replies, and still publishes the viewed thread", async () => {
    localStorage.setItem("sedes-device-voice-bar-when-off", "floating");
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    let resolve!: (state: FloatingVoiceState) => void;
    floating.configure.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const view = renderControls();
    await findCard();
    expect(floating.configure).toHaveBeenCalledExactlyOnceWith({ video: false, keepSharingWithScreenOff: false, showCallCost: true,
      tapToRecord: false, hideInApp: false });
    changeVisibility(true);
    noCard();
    await act(async () => resolve(present(false)));
    noCard();
    act(() => { navigate(threadPath("named"), { replace: true }); });
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true, threadId: "named" }));
    changeVisibility(false);
    expect(card()).toBeVisible();
    view.unmount();
    for (const handle of floating.addListener.mock.results) expect((await handle.value).remove).toHaveBeenCalledOnce();
  });
  it("refreshes native call preferences on change and resume, showing the in-app bar when visibility is unknown", async () => {
    localStorage.setItem("sedes-device-voice-bar-when-off", "floating");
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    renderControls();
    await findCard();
    floating.configure.mockResolvedValueOnce(present(true));
    localStorage.setItem("sedes-device-realtime-video", "true");
    localStorage.setItem("sedes-device-keep-sharing-with-screen-off", "true");
    localStorage.setItem("sedes-device-show-call-cost", "false");
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: null })); });
    const options = { video: true, keepSharingWithScreenOff: true, showCallCost: false, tapToRecord: true, hideInApp: false };
    expect(floating.configure).toHaveBeenLastCalledWith({ ...options, tapToRecord: false });
    noCard();
    const key = "sedes-device-tap-floating-icon-to-record";
    localStorage.setItem(key, "true");
    floating.configure.mockResolvedValueOnce(present(true));
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(floating.configure).toHaveBeenLastCalledWith(options);
    noCard();
    floating.configure.mockRejectedValueOnce(new Error("Voice window changed."));
    await act(async () => { for (const [name, listener] of app.addListener.mock.calls) if (name === "resume") listener(); });
    expect(floating.configure).toHaveBeenCalledTimes(4);
    expect(floating.configure).toHaveBeenLastCalledWith(options);
    expect(card()).toBeVisible();
  });
  it("accepts a controls request before voice is ready and opens the sheet once with the bar hidden", async () => {
    localStorage.setItem("sedes-device-voice-bar-when-off", "hidden");
    let resolve!: (state: NativeVoiceState) => void;
    voice.fake.plugin.setConnection.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    renderControls();
    act(() => floating.addListener.mock.calls.find(([name]) => name === "openControls")![1](present(false)));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(voice.fake.plugin.setConnection).toHaveBeenCalled());
    await act(async () => resolve(ready()));
    await screen.findByRole("dialog", { name: "Voice" });
    noCard();
    act(() => voice.fake.emit("stateChanged", disconnectedVoiceSnapshot(2)));
    act(() => voice.fake.emit("stateChanged", ready({ connectionGeneration: 2 })));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("keeps ordinary recording and playback hidden but exposes required actions, recovery, and calls without floating controls", async () => {
    localStorage.setItem("sedes-device-voice-bar-when-off", "hidden");
    voice.fake.plugin.setConnection.mockResolvedValue(listening({}));
    renderControls();
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalled());
    noCard();
    act(() => voice.fake.emit("stateChanged", speaking({}, { stateRevision: 2 })));
    noCard();
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 3, ready: false, readiness: "needsResume", actions: voiceActions({ canResume: true }) })));
    expect(within(card()).getByRole("button", { name: "Resume voice" })).toBeEnabled();
    changeVisibility(true);
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 4, recordingRecovery: recordingRecovery() })));
    expect(card()).toHaveAttribute("data-saved");
    act(() => voice.fake.emit("stateChanged", voiceSnapshot({ stateRevision: 5, settings: voiceSettings({ audioMode: "realtime" }),
      realtime: { availability: "available", phase: "active", generation: 1, target: { kind: "responses" } } })));
    noCard();
    changeVisibility(false);
    expect(within(card()).getByRole("button", { name: "Hang up" })).toBeEnabled();
  });
  function desktopWidget() {
    voice.android = false;
    let publish!: Parameters<DesktopHostBridge["subscribe"]>[0];
    vi.stubGlobal("sedesDesktop", { subscribe: (listener: typeof publish) => { publish = listener; return () => {}; } });
    return (widgetVisible: boolean, pinned: boolean, voiceExpanded = false) => act(() => publish({
      widgetVisible, tray: true, closeToTray: true, wayland: false, above: false, reveal: 0,
      preferences: { enabled: true, pinned, hideWhenFocused: false, hideTitles: false, voiceExpanded },
    }, true));
  }
  it("hides the desktop bar only while a pinned widget is on screen, even collapsed", async () => {
    const widget = desktopWidget();
    localStorage.setItem("sedes-device-voice-bar-when-off", "floating");
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    renderControls();
    await findCard();
    expect(floating.addListener).not.toHaveBeenCalled();
    expect(floating.configure).not.toHaveBeenCalled();
    widget(true, false);
    expect(card()).toBeVisible();
    widget(true, true);
    noCard();
    widget(true, true, true);
    noCard();
    widget(false, true);
    expect(card()).toBeVisible();
    widget(true, true);
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 2, recordingRecovery: recordingRecovery() })));
    expect(card()).toHaveAttribute("data-saved");
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
  });
  it("restores required desktop controls when the widget disappears, even with Hidden", async () => {
    const widget = desktopWidget();
    localStorage.setItem("sedes-device-voice-bar-when-off", "hidden");
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    renderControls();
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalled());
    noCard();
    widget(true, true);
    act(() => voice.fake.emit("stateChanged", { ...listening({}), stateRevision: 2 }));
    noCard();
    widget(false, true);
    expect(within(card()).getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
    act(() => voice.fake.emit("stateChanged", speaking({}, { stateRevision: 3 })));
    expect(within(card()).getByRole("button", { name: "Stop voice interaction" })).toBeEnabled();
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 4, ready: false, readiness: "needsResume", actions: voiceActions({ canResume: true }) })));
    expect(within(card()).getByRole("button", { name: "Resume voice" })).toBeEnabled();
    act(() => voice.fake.emit("stateChanged", voiceSnapshot({ stateRevision: 5, settings: voiceSettings({ audioMode: "realtime" }),
      realtime: { availability: "available", phase: "active", generation: 1, target: { kind: "responses" } } })));
    expect(within(card()).getByRole("button", { name: "Hang up" })).toBeEnabled();
  });
});

describe("voice controls card", () => {
  it("shows a reversible detection dot and changes only the current playback reply destination", async () => {
    navigate(threadPath("named"), { replace: true });
    const other = { threadId: "untitled", threadTitle: "Other" };
    const armed = { ...other, armed: true, speechDetected: false };
    const initial = speaking({ ...other, interruption: armed });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    renderControls();
    const tile = within(await findCard()).getByRole("button", { name: "Open voice controls" });
    expect(tile.querySelector(".voice-card-rec")).toBeNull();
    act(() => voice.fake.emit("stateChanged", speaking({ ...other, interruption: { ...armed, speechDetected: true } }, { stateRevision: 2 })));
    expect(tile).toHaveAccessibleDescription(/Possible speech detected/u);
    expect(tile.querySelector(".voice-card-rec")).toBeVisible();
    const shortcut = within(card()).getByRole("button", { name: "Target this thread: Release review" });
    act(() => voice.fake.emit("stateChanged", speaking({ ...other, interruption: { ...armed, armed: false } },
      { phase: "synthesizing", stateRevision: 3 })));
    expect(within(card()).getByRole("button", { name: "Target this thread: Release review" })).toBe(shortcut);
    expect(lines()[1]).not.toContain("Listening");
    expect(tile.querySelector(".voice-card-rec")).toBeNull();
    const selected = { ...armed, threadId: "named", threadTitle: "Release review" };
    voice.fake.plugin.retargetInterruption.mockResolvedValue(speaking({ ...other, interruption: selected }, { stateRevision: 4 }));
    const button = within(card()).getByRole("button", { name: "Target this thread: Release review" });
    button.focus(); fireEvent.click(button);
    await waitFor(() => expect(lines()[0]).toBe("Release review"));
    expect(tile).toHaveFocus();
    expect(lines()[1]).toContain("Speaking · Listening");
    expect(voice.fake.plugin.retargetInterruption).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, interactionId: "item", threadId: "named",
    });
    expect(voice.fake.plugin.recordDuringPlayback).not.toHaveBeenCalled();
    expect(button).not.toBeInTheDocument();
    act(() => voice.fake.emit("stateChanged", speaking({ ...other, id: "next", interruption: armed }, { stateRevision: 5 })));
    expect(lines()[0]).toBe("Other");
    expect(within(card()).getByRole("button", { name: "Target this thread: Release review" })).toBeEnabled();
  });

  it("keeps a Record hold scoped to the thread chosen in the target picker", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    voice.fake.plugin.startManualListen.mockResolvedValue(ready());
    renderControls();
    const record = within(await findCard()).getByRole("button", { name: "Start voice recording" });
    vi.useFakeTimers();
    try {
      fireEvent.keyDown(record, { key: "Enter" });
      act(() => vi.advanceTimersByTime(550));
      fireEvent.keyUp(record, { key: "Enter" });
    } finally { vi.useRealTimers(); }
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    fireEvent.click(within(picker).getByRole("button", { name: "Release review" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "named", threadTitle: "Release review", continuous: true }));
  });

  it("holds Send to toggle continuous dictation on and off without submitting the recording", async () => {
    const capture = listening({ recognitionThreadId: "named" });
    capture.actions.canSend = true;
    voice.fake.plugin.setConnection.mockResolvedValue(capture);
    voice.fake.plugin.setContinuousDictation.mockResolvedValueOnce({ ...capture, stateRevision: 2,
      active: { ...capture.active!, continuous: true } }).mockResolvedValueOnce({ ...capture, stateRevision: 3 });
    renderControls();
    const send = within(await findCard()).getByRole("button", { name: "Send voice recording" });
    vi.useFakeTimers();
    try {
      for (const enabled of [true, false]) {
        fireEvent.keyDown(send, { key: "Enter" });
        await act(async () => { await vi.advanceTimersByTimeAsync(550); });
        fireEvent.keyUp(send, { key: "Enter" });
        expect(voice.fake.plugin.setContinuousDictation).toHaveBeenLastCalledWith({
          expectedConnectionGeneration: 1, recordingId: "recording", enabled });
        expect(send).toHaveAttribute("aria-description", enabled ? "Hold to turn off Hands-free" : "Hold to turn on Hands-free");
      }
      expect(voice.fake.plugin.sendRecording).not.toHaveBeenCalled();
      expect(voice.fake.plugin.setContinuousDictation).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])("finishes a hold on the same recording when silence disables Send with continuous=%s", async continuous => {
    const capture = listening({ recognitionThreadId: "named", ...(continuous && { continuous: true as const }) });
    capture.actions.canSend = true;
    voice.fake.plugin.setConnection.mockResolvedValue(capture);
    voice.fake.plugin.setContinuousDictation.mockResolvedValue(ready());
    renderControls();
    const send = within(await findCard()).getByRole("button", { name: "Send voice recording" });
    vi.useFakeTimers();
    try {
      fireEvent.keyDown(send, { key: " " });
      act(() => vi.advanceTimersByTime(400));
      act(() => voice.fake.emit("stateChanged", { ...capture, stateRevision: 2, phase: "recognizing",
        actions: voiceActions({ canStop: true }) }));
      expect(send).toHaveAttribute("aria-disabled", "true");
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      fireEvent.keyUp(send, { key: " " });
      expect(voice.fake.plugin.setContinuousDictation).toHaveBeenCalledExactlyOnceWith({
        expectedConnectionGeneration: 1, recordingId: "recording", enabled: !continuous });
      expect(voice.fake.plugin.sendRecording).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("cancels a keyboard hold if silence advances to another recording before release", async () => {
    const capture = listening({ recognitionThreadId: "named", recognitionThreadTitle: "Release review", continuous: true });
    capture.actions.canSend = true;
    voice.fake.plugin.setConnection.mockResolvedValue(capture);
    voice.fake.plugin.setContinuousDictation.mockResolvedValue(ready());
    renderControls();
    const send = within(await findCard()).getByRole("button", { name: "Send voice recording" });
    vi.useFakeTimers();
    try {
      fireEvent.keyDown(send, { key: " " });
      act(() => vi.advanceTimersByTime(500));
      act(() => voice.fake.emit("stateChanged", { ...capture, stateRevision: 2, active: { ...capture.active!,
        recording: { ...capture.active!.recording!, id: "another" } } }));
      act(() => vi.advanceTimersByTime(100));
      fireEvent.keyUp(send, { key: " " });
      expect(voice.fake.plugin.setContinuousDictation).not.toHaveBeenCalled();
      fireEvent.keyDown(send, { key: "Enter" });
      await act(async () => { await vi.advanceTimersByTimeAsync(550); });
      fireEvent.keyUp(send, { key: "Enter" });
      expect(voice.fake.plugin.setContinuousDictation).toHaveBeenCalledExactlyOnceWith({
        expectedConnectionGeneration: 1, recordingId: "another", enabled: false });
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])("counts only queued audio while listening (continuous=%s)", async continuous => {
    const initial = listening({ recognitionThreadId: "named", ...(continuous && { continuous: true as const }) });
    const silent = { ...initial, settings: voiceSettings({ audioMode: "input" }), queue: { ...initial.queue, count: 2 } };
    voice.fake.plugin.setConnection.mockResolvedValue(silent);
    renderControls();
    const status = within(await findCard()).getByRole("status");
    expect(status).toHaveTextContent("Listening");
    expect(status).not.toHaveTextContent("queued");
    // An explicit replay is audible even in Input. The two pending Auto-listens stay silent.
    act(() => voice.fake.emit("stateChanged", { ...silent, stateRevision: 2,
      queue: { ...silent.queue, count: 3, audibleCount: 1 } }));
    expect(status).toHaveTextContent("Listening · 1 queued");
    expect(lines()[1]).toContain("Listening · 1 queued");
  });

  it.each([true, false])("updates the bar when continuous dictation follows navigation (Android=%s)", async android => {
    voice.android = android;
    navigate(threadPath("untitled"), { replace: true });
    const initial = listening({ recognitionThreadId: "untitled", recognitionThreadTitle: "First", continuous: true });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    renderControls();
    await findCard();
    act(() => navigate(threadPath("named")));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "named", visible: true })));
    expect(lines()[0]).toBe("First");
    expect(buttons()).toContain("Target this thread: Release review");
    // Only a confirmed native switch may move the bar. A recording with speech stays on First.
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 2, active: { ...initial.active!,
      recognitionThreadId: "named", recognitionThreadTitle: "Release review" } }));
    expect(lines()).toEqual(["Release review", "Listening"]);
    expect(buttons()).not.toContain("Target this thread: Release review");
    expect(voice.fake.plugin.retargetActiveRecognition).not.toHaveBeenCalled();
    if (android) expect(card()).toHaveAttribute("data-voice-thread-matches-route");
  });

  it.each([true, false])("keeps Hands-free on the confirmed thread across mic and playback changes (Android=%s)", async android => {
    voice.android = android;
    navigate(threadPath("named"), { replace: true });
    const target = { recognitionThreadId: "named", recognitionThreadTitle: "Release review", continuous: true as const };
    const initial = listening(target);
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    renderControls();
    const bar = await findCard();
    const marker = bar.querySelector(".voice-card-loop");
    const status = within(bar).getByRole("status");
    let stateRevision = initial.stateRevision;
    const emit = (state: NativeVoiceState) => act(() => voice.fake.emit("stateChanged", { ...state, stateRevision: ++stateRevision }));
    const check = (label: string, hasMic: boolean) => {
      expect(marker).toBeVisible();
      expect(bar).toHaveAttribute("data-hands-free");
      expect(bar).toHaveAttribute("data-voice-thread-matches-route");
      expect(bar.querySelector(".voice-card-phase")).toHaveTextContent(label);
      expect(within(bar).getByRole("img", { name: "Hands-free" })).toBe(marker);
      expect(status).toHaveTextContent(/\. Hands-free$/u);
      expect(!!bar.querySelector(".voice-card-tile .lucide-mic")).toBe(hasMic);
    };
    check("Listening", true);
    for (const [phase, label] of [["recognizing", "Recognizing"], ["submitting", "Sending"],
      ["waiting_for_update", "Waiting for update"]] as const) {
      emit(ready({ phase, active: item(target), actions: voiceActions({ canStop: true, canSkip: phase === "waiting_for_update" }) }));
      check(label, false);
    }
    const reply = { id: "reply", continuous: true as const, threadId: "named", threadTitle: "Release review" };
    emit(speaking(reply, { phase: "synthesizing" }));
    check("Preparing speech", false);
    emit(speaking(reply));
    check("Speaking", false);
    expect(status).not.toHaveTextContent("Listening");
    if (android) {
      const interruption = { threadId: "named", threadTitle: "Release review", armed: true, speechDetected: false };
      emit(speaking({ ...reply, interruption }));
      check("Speaking · Listening", true);
      expect(status).toHaveTextContent("Speaking · Listening");
      for (const phase of ["validating", "arming"] as const) {
        emit(ready({ phase, active: item({ ...target, interruption }), actions: voiceActions({ canStop: true }) }));
        check("Listening", true);
        expect(lines()).toEqual(["Release review", "Listening"]);
      }
      emit(speaking({ ...reply, interruption: { ...interruption, threadId: "untitled", threadTitle: "Other" } }));
      expect(bar).not.toHaveAttribute("data-voice-thread-matches-route");
      expect(lines()[0]).toBe("Other");
      expect(marker).toBeVisible();
    }
    emit(ready({ phase: "arming", active: item(target), actions: voiceActions({ canStop: true }) }));
    check("Preparing microphone", false);
    emit(listening(target));
    check("Listening", true);
    emit(ready());
    expect(lines()[1]).toContain("Ready");
    expect(marker).not.toBeInTheDocument();
  });

  it("can skip the wait for the first update without starting a second interaction", async () => {
    const waiting = ready({ phase: "waiting_for_update", active: item({ continuous: true, recognitionThreadId: "named" }),
      actions: voiceActions({ canSkip: true, canStop: true }) });
    voice.fake.plugin.setConnection.mockResolvedValue(waiting);
    voice.fake.plugin.skipCurrentPlayback.mockResolvedValue({ ...listening({ recognitionThreadId: "named", continuous: true }), stateRevision: 2 });
    renderControls();
    const now = await screen.findByRole("button", { name: "Listen now" });
    expect(lines()).toEqual(["Release review", "Waiting for update…"]);
    expect(screen.getByRole("button", { name: "Stop voice interaction" })).toBeEnabled();
    fireEvent.click(now);
    await waitFor(() => expect(lines()).toEqual(["Release review", "Listening"]));
    expect(voice.fake.plugin.skipCurrentPlayback).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "item" });
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
  });

  it.each(["Listen now", "Stop voice interaction"])("keeps %s available throughout the first spoken update", async name => {
    const waiting = ready({ phase: "waiting_for_update", active: item({ continuous: true, recognitionThreadId: "named" }),
      actions: voiceActions({ canSkip: true, canStop: true }), queue: { ...ready().queue, count: 1, audibleCount: 1 } });
    voice.fake.plugin.setConnection.mockResolvedValue(waiting);
    const command = name === "Listen now" ? voice.fake.plugin.skipCurrentPlayback : voice.fake.plugin.stopCurrentInteraction;
    const resumed = listening({ continuous: true, recognitionThreadId: "untitled" });
    command.mockResolvedValue({ ...(name === "Listen now" ? resumed : ready()), stateRevision: 5 });
    renderControls();
    fireEvent.click(within(await findCard()).getByRole("switch", { name: "Large voice controls" }));
    const panel = within(screen.getByRole("group", { name: "Large voice controls" }));
    const control = panel.getByRole("button", { name });
    act(() => navigate(threadPath("untitled")));
    const update = speaking({ id: "update", threadId: "named", continuous: true, eventKind: "turn.progress" }, { queue: waiting.queue });
    let stateRevision = 1;
    for (const phase of ["synthesizing", "waiting_for_reply_text", "speaking"] as const) {
      act(() => voice.fake.emit("stateChanged", { ...update, phase, stateRevision: ++stateRevision }));
      expect(panel.getByRole("button", { name })).toBe(control);
      expect(panel.getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual(["Stop voice interaction", "Listen now"]);
      expect(buttons()).toEqual(["Open voice controls", "Open thread: Release review", "Stop voice interaction", "Listen now"]);
    }
    fireEvent.click(control);
    await panel.findByRole("button", { name: name === "Listen now" ? "Cancel voice recording" : "Start voice recording" });
    expect(command).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "update" });
    expect(voice.fake.plugin.stopPlayback).not.toHaveBeenCalled();
    expect(voice.fake.plugin.recordDuringPlayback).not.toHaveBeenCalled();
  });

  it("shares the recording target and native command gates with the large Android controls", async () => {
    navigate(threadPath("named"), { replace: true });
    const idle = ready({ settings: voiceSettings({ audioMode: "input", keepListeningByDefault: true }) });
    voice.fake.plugin.setConnection.mockResolvedValue(idle);
    const capture = listening({ recognitionThreadId: "named", recognitionThreadTitle: "Release review" });
    voice.fake.plugin.startManualListen.mockResolvedValue({ ...capture, stateRevision: 2 });
    renderControls();
    const size = within(await findCard()).getByRole("switch", { name: "Large voice controls" });
    expect(size).not.toBeChecked();
    fireEvent.click(size);
    const panel = within(screen.getByRole("group", { name: "Large voice controls" }));
    const record = panel.getByRole("button", { name: "Start recording with Keep listening" });
    expect(record.querySelector(".lucide-mic")).toBeInTheDocument();
    fireEvent.click(record);
    const send = await panel.findByRole("button", { name: "Send voice recording" });
    expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      threadId: "named", threadTitle: "Release review", expectedConnectionGeneration: 1,
    });
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(voice.fake.plugin.sendRecording).not.toHaveBeenCalled();
    act(() => voice.fake.emit("stateChanged", { ...capture, stateRevision: 3, actions: { ...capture.actions, canSend: true } }));
    voice.fake.plugin.sendRecording.mockResolvedValue({ ...idle, stateRevision: 4 });
    fireEvent.click(send);
    await panel.findByRole("button", { name: "Start recording with Keep listening" });
    expect(voice.fake.plugin.sendRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: "recording" });
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps Cancel and Send available during a storage warning until the capture ends", async () => {
    const capture = listening({ recognitionThreadId: "named" });
    voice.fake.plugin.setConnection.mockResolvedValue({ ...capture, ready: false, readiness: "storageUnavailable",
      actions: { ...capture.actions, canSend: true, canSetKeepListening: false, keepListeningBlockedReason: "storage_unavailable" } });
    renderControls();
    fireEvent.click(within(await findCard()).getByRole("switch", { name: "Large voice controls" }));
    const panel = within(screen.getByRole("group", { name: "Large voice controls" }));
    for (const surface of [panel, within(card())]) {
      expect(surface.getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
      expect(surface.getByRole("button", { name: "Send voice recording" })).toBeEnabled();
      expect(surface.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-disabled", "true");
    }
    act(() => voice.fake.emit("stateChanged", { ...capture, phase: "cancelling", stateRevision: 2 }));
    expect(panel.getByRole("button", { name: "Send voice recording" })).toBeDisabled();
    act(() => voice.fake.emit("stateChanged", ready({ ready: false, readiness: "storageUnavailable", stateRevision: 3 })));
    fireEvent.click(panel.getByRole("button", { name: "Review voice settings" }));
    expect(await screen.findByRole("dialog", { name: "Voice" })).toBeInTheDocument();
  });

  it("keeps the large panel in place through recognition and protects the saved dictation shortcut from a repeat tap", async () => {
    const capture = listening({ recognitionThreadId: "named" });
    voice.fake.plugin.setConnection.mockResolvedValue({ ...capture, actions: { ...capture.actions, canSend: true } });
    voice.fake.plugin.sendRecording.mockResolvedValue({ ...capture, phase: "recognizing", stateRevision: 2 });
    renderControls();
    fireEvent.click(within(await findCard()).getByRole("switch", { name: "Large voice controls" }));
    const panel = within(screen.getByRole("group", { name: "Large voice controls" }));
    const send = panel.getByRole("button", { name: "Send voice recording" });
    vi.spyOn(send, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 100));
    clickAtTime(send, 1000);
    expect(await panel.findByRole("button", { name: "Recognizing…" })).toBeDisabled();
    act(() => voice.fake.emit("stateChanged", ready({ phase: "recordingRecovery", stateRevision: 3,
      recordingRecovery: recordingRecovery({ recordingId: "recording" }) })));
    const review = panel.getByRole("button", { name: "Review saved dictation" });
    clickAtTime(review, 1100);
    expect(screen.queryByRole("dialog")).toBeNull();
    clickAtTime(review, 1600);
    expect(await screen.findByRole("dialog", { name: "Voice" })).toBeInTheDocument();
    expect(voice.fake.plugin.sendRecording).toHaveBeenCalledTimes(1);
  });

  it("keeps large controls enabled on this device through reopen and mode changes, independently of Electron", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    const first = renderControls();
    fireEvent.click(within(await findCard()).getByRole("switch", { name: "Large voice controls" }));
    first.unmount();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    const second = renderControls();
    const tiles = () => screen.queryByRole("group", { name: "Large voice controls" });
    expect(within(await findCard()).getByRole("switch", { name: "Large voice controls" })).toBeChecked();
    expect(tiles()).toBeInTheDocument();
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 2, settings: voiceSettings({ audioMode: "realtime" }) })));
    expect(tiles()).toBeNull();
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 3 })));
    expect(tiles()).toBeInTheDocument();
    second.unmount();
    voice.android = false;
    renderControls();
    expect(within(await findCard()).queryByRole("switch", { name: "Large voice controls" })).toBeNull();
    expect(tiles()).toBeNull();
  });

  it.each(["Next voice interaction", "Stop voice interaction"] as const)("uses the playing interaction for the large %s action", async name => {
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "named" }, { queue: { ...ready().queue, count: 1 } }));
    const command = name === "Next voice interaction" ? voice.fake.plugin.skipCurrentPlayback : voice.fake.plugin.stopPlayback;
    command.mockResolvedValue(ready({ stateRevision: 2 }));
    renderControls();
    fireEvent.click(within(await findCard()).getByRole("switch", { name: "Large voice controls" }));
    const panel = within(screen.getByRole("group", { name: "Large voice controls" }));
    fireEvent.click(panel.getByRole("button", { name }));
    await panel.findByRole("button", { name: "Start voice recording" });
    expect(command).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "item" });
    expect(voice.fake.plugin.stopCurrentInteraction).not.toHaveBeenCalled();
  });

  it("renders no card while native voice is unavailable", async () => {
    voice.fake.plugin.setConnection.mockRejectedValue(new Error("Server unavailable"));
    renderControls();
    await waitFor(() => expect(voice.fake.plugin.setConnection).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.queryByRole("group", { name: "Voice controls" })).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("renders no card while voice is off and shows it once voice is enabled", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot());
    renderControls();
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalled());
    expect(screen.queryByRole("group", { name: "Voice controls" })).toBeNull();
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 2 })));
    expect(card()).toBeInTheDocument();
    expect(card()).not.toHaveAttribute("data-off");
  });
  it("keeps a dimmed card while voice is off when the device preference asks for it", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot());
    const { setShowWhenOff } = renderControls(true);
    await screen.findByRole("group", { name: "Voice controls" });
    expect(card()).toHaveAttribute("data-off");
    expect(lines()).toEqual(["Voice off", "Open controls to turn on"]);
    // Off has no thread to open: the caret is the way back in, and the Mic is disabled.
    expect(buttons()).toEqual(["Open voice controls", "Start voice recording"]);
    const mic = within(card()).getByRole("button", { name: "Start voice recording" });
    expect(mic).toBeDisabled();
    expect(mic).toHaveAttribute("title", "Voice is off");
    fireEvent.click(within(card()).getByRole("button", { name: "Open voice controls" }));
    expect(await screen.findByRole("dialog", { name: "Voice" })).toBeInTheDocument();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    setShowWhenOff(false);
    expect(screen.queryByRole("group", { name: "Voice controls" })).toBeNull();
    // The sheet stays open over a hidden card, so choosing Off there does not close it.
    expect(screen.getByRole("dialog", { name: "Voice" })).toBeInTheDocument();
  });
  it("names the visible thread when idle, with readiness, the mode and Auto-listen on line 2", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Release review", "Ready · Speak · Auto-listen on"]);
    expect(card().querySelector(".voice-card-title[data-thread]")).toHaveTextContent("Release review");
    expect(buttons()).toEqual(["Open voice controls", "Choose target thread: Release review", "Start voice recording"]);
    expect(within(card()).getByRole("button", { name: "Open voice controls" })).toHaveAccessibleDescription("Release review. Ready · Speak · Auto-listen on");
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 2, settings: voiceSettings({ audioMode: "input", autoListen: false }) })));
    expect(lines()).toEqual(["Release review", "Ready · Input · Auto-listen off"]);
    // Readiness takes the whole state line while voice is not ready.
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 3, ready: false, readiness: "starting" })));
    expect(lines()).toEqual(["Release review", "Voice is starting…"]);
    expect(within(card()).getByRole("button", { name: "Start voice recording" })).toBeEnabled();
  });
  it("blocks only the default thread shortcut when that thread is unavailable and both when another client has a call", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "archived", voiceThreadTitle: "Archived notes" }),
      realtime: { availability: "available" } });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const bar = await findCard();
    expect(lines()).toEqual(["Archived notes", "Default thread unavailable. Choose another thread."]);
    const start = within(bar).getByRole("button", { name: "Start default thread call" });
    const startGpt = within(bar).getByRole("button", { name: "Start GPT call" });
    expect(start).toBeDisabled();
    expect(startGpt).toBeEnabled();
    fireEvent.click(start);
    expect(voice.fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    act(() => voice.fake.emit("stateChanged", voiceSnapshot({ stateRevision: 2, settings: { ...native.settings, voiceThreadId: "named", voiceThreadTitle: "Release review" },
      realtime: { availability: "available", otherCall: { phase: "active", standby: true, deviceName: "Pixel" } } })));
    expect(lines()).toEqual(["Release review", "Call standby on Pixel"]);
    expect(within(bar).queryByRole("button", { name: /^Estimated voice cost/ })).toBeNull();
    expect(within(bar).queryByRole("button", { name: "Share camera" })).toBeNull();
    expect(start).toBeDisabled();
    expect(startGpt).toBeDisabled();
    act(() => voice.fake.emit("stateChanged", voiceSnapshot({ stateRevision: 3, settings: { ...native.settings, voiceThreadId: "named", voiceThreadTitle: "Release review" },
      realtime: { availability: "available" } })));
    expect(start).toBeEnabled();
    expect(startGpt).toBeEnabled();
  });
  it("starts a GPT call without a default thread and uses the shared microphone and hangup actions", async () => {
    const idle = voiceSnapshot({ settingsRevision: 4, settings: voiceSettings({ audioMode: "realtime" }),
      realtime: { availability: "available" } });
    const connecting: NativeVoiceState = { ...idle, stateRevision: 2,
      realtime: { ...idle.realtime, phase: "connecting", generation: 2, target: { kind: "responses" } } };
    const active: NativeVoiceState = { ...connecting, stateRevision: 3, realtime: { ...connecting.realtime, phase: "active",
      timing: { activeMilliseconds: 120_000, standbyMilliseconds: 120_000, videoMilliseconds: 0 } } };
    voice.fake.plugin.setConnection.mockResolvedValue(idle);
    voice.fake.plugin.startRealtimeCall.mockResolvedValue(connecting);
    voice.fake.plugin.setRealtimeMuted.mockResolvedValue({ ...active, stateRevision: 4, realtime: { ...active.realtime, muted: true } });
    voice.fake.plugin.endRealtimeCall.mockResolvedValue({ ...idle, stateRevision: 5, realtime: { ...idle.realtime, generation: 2 } });
    renderControls();
    const bar = within(await findCard());
    const startGpt = bar.getByRole("button", { name: "Start GPT call" });
    const startThread = bar.getByRole("button", { name: "Start default thread call" });
    expect(buttons().slice(-2)).toEqual(["Start GPT call", "Start default thread call"]);
    expect(startGpt).toBeEnabled();
    expect(startThread).toBeDisabled();
    act(() => startGpt.focus());
    fireEvent.click(startGpt);
    const hangup = await bar.findByRole("button", { name: "Hang up" });
    expect(hangup).toBe(startThread);
    expect(hangup).toHaveFocus();
    expect(voice.fake.plugin.startRealtimeCall).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, expectedSettingsRevision: 4, target: "responses",
    });
    expect(lines()).toEqual(["GPT call", "Connecting call…"]);
    act(() => voice.fake.emit("stateChanged", active));
    expect(lines()).toEqual(["GPT call", "Call active"]);
    expect(bar.queryByRole("button", { name: "Share camera" })).toBeNull();
    expect(bar.getByRole("status")).toHaveTextContent("GPT call. Call active");
    fireEvent.click(bar.getByRole("button", { name: "Mute microphone" }));
    await bar.findByRole("button", { name: "Unmute microphone" });
    expect(voice.fake.plugin.setRealtimeMuted).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 2, muted: true });
    fireEvent.click(hangup);
    await waitFor(() => expect(bar.getByRole("button", { name: "Start GPT call" })).toBeEnabled());
    expect(voice.fake.plugin.endRealtimeCall).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 2 });
  });
  it.each(["thread", "responses"] as const)("opts into video for a new Android %s call and starts sharing on tap even in standby", async kind => {
    const settings = voiceSettings({ audioMode: "realtime", voiceThreadId: "named" });
    const idle = voiceSnapshot({ settings, settingsRevision: 4, realtime: { availability: "available" } });
    const target = kind === "responses" ? { kind } : { kind, threadId: "named", threadTitle: "Release review" };
    const connecting = voiceSnapshot({ ...idle, stateRevision: 2, realtime: { phase: "connecting", generation: 2, target } });
    const active = voiceSnapshot({ ...idle, stateRevision: 3,
      realtime: { phase: "active", generation: 2, target, standby: true, videoAvailable: true } });
    voice.fake.plugin.setConnection.mockResolvedValue(idle);
    voice.fake.plugin.startRealtimeCall.mockResolvedValue(connecting);
    voice.fake.plugin.openRealtimeCamera.mockResolvedValue(active);
    renderControls();
    const bar = within(await findCard());
    const toggleVideo = (enable: boolean) => {
      const settings = render(<RealtimeDeviceOptions />);
      const toggle = settings.getByRole("switch", { name: "Video support" });
      expect(toggle).toHaveAttribute("aria-checked", String(!enable));
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-checked", String(enable));
      if (!enable) fireEvent.click(settings.getByRole("switch", { name: "Show call cost" }));
      settings.unmount();
    };
    toggleVideo(true);
    expect(voice.fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    fireEvent.click(bar.getByRole("button", { name: kind === "responses" ? "Start GPT call" : "Start default thread call" }));
    await bar.findByRole("button", { name: "Hang up" });
    expect(voice.fake.plugin.startRealtimeCall).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, expectedSettingsRevision: 4, target: kind, video: true,
    });
    expect(bar.queryByRole("button", { name: "Share camera" })).toBeNull();
    act(() => voice.fake.emit("stateChanged", active));
    const camera = bar.getByRole("button", { name: "Share camera" });
    expect(camera).toBeEnabled();
    expect(voice.fake.plugin.openRealtimeCamera).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(camera); });
    expect(camera).toHaveFocus();
    expect(voice.fake.plugin.openRealtimeCamera).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, expectedRealtimeGeneration: 2,
    });
    expect(lines()[1]).toBe("Call standby");
    toggleVideo(false);
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(bar.getByRole("button", { name: "Share camera" })).toBe(camera);
    act(() => voice.fake.emit("stateChanged", { ...active, stateRevision: 4,
      realtime: { ...active.realtime, videoSharing: true } }));
    expect(lines()[1]).toBe("Sharing camera · Standby");
    expect(bar.getByRole("button", { name: "Sharing camera" })).toBe(camera);
    act(() => voice.fake.emit("stateChanged", { ...active, stateRevision: 5,
      realtime: { ...active.realtime, standby: false, videoSharing: true, muted: true } }));
    expect(lines()[1]).toBe("Sharing camera · Muted");
    expect(bar.queryByRole("button", { name: /^Estimated voice cost/ })).toBeNull();
    expect(camera).toHaveAttribute("data-sharing");
    expect(camera).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(camera);
    expect(voice.fake.plugin.openRealtimeCamera).toHaveBeenCalledOnce();
    expect(bar.getByRole("button", { name: "Unmute microphone" })).toBeEnabled();
    expect(bar.getByRole("button", { name: "Hang up" })).toBeEnabled();
    act(() => voice.fake.emit("stateChanged", { ...active, stateRevision: 6,
      realtime: { ...active.realtime, videoAvailable: false } }));
    expect(bar.queryByRole("button", { name: "Share camera" })).toBeNull();
    expect(bar.getByRole("button", { name: "Mute microphone" })).toBeEnabled();
  });
  it.each(["responses", "thread"] as const)("applies screen-off sharing to new Android %s video calls only", async kind => {
    const idle = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "named" }),
      realtime: { availability: "available" } });
    const target = kind === "responses" ? { kind } : { kind, threadId: "named", threadTitle: "Release review" };
    const active = voiceSnapshot({ ...idle, stateRevision: 2, realtime: { phase: "active", target, generation: 2, videoAvailable: true } });
    voice.fake.plugin.setConnection.mockResolvedValue(idle);
    voice.fake.plugin.startRealtimeCall.mockResolvedValueOnce(active).mockResolvedValueOnce({ ...idle, stateRevision: 3 });
    voice.fake.plugin.endRealtimeCall.mockResolvedValue({ ...idle, stateRevision: 3 });
    renderControls();
    const bar = within(await findCard());
    const video = { name: "Video support" };
    const keepSharing = { name: "Keep sharing with screen off" };
    const first = render(<RealtimeDeviceOptions />);
    expect(first.queryByRole("switch", keepSharing)).toBeNull();
    fireEvent.click(first.getByRole("switch", video));
    const toggle = first.getByRole("switch", keepSharing);
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    first.unmount();
    const start = { name: kind === "responses" ? "Start GPT call" : "Start default thread call" };
    const command = { expectedConnectionGeneration: 1, expectedSettingsRevision: 0, target: kind };
    fireEvent.click(bar.getByRole("button", start));
    await bar.findByRole("button", { name: "Share camera" });
    expect(voice.fake.plugin.startRealtimeCall).toHaveBeenCalledExactlyOnceWith({ ...command, video: true, keepSharingWithScreenOff: true });
    const duringCall = render(<RealtimeDeviceOptions />);
    expect(duringCall.getByRole("switch", keepSharing)).toBeChecked();
    fireEvent.click(duringCall.getByRole("switch", video));
    expect(duringCall.queryByRole("switch", keepSharing)).toBeNull();
    duringCall.unmount();
    expect(bar.getByRole("button", { name: "Share camera" })).toBeEnabled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(voice.fake.plugin.openRealtimeCamera).not.toHaveBeenCalled();
    expect(voice.fake.plugin.endRealtimeCall).not.toHaveBeenCalled();
    fireEvent.click(bar.getByRole("button", { name: "Hang up" }));
    const next = await bar.findByRole("button", start);
    await act(async () => { fireEvent.click(next); });
    expect(voice.fake.plugin.startRealtimeCall).toHaveBeenLastCalledWith(command);
  });
  it("keeps Electron starts audio-only even with saved video preferences", async () => {
    voice.android = false;
    localStorage.setItem("sedes-device-realtime-video", "true");
    localStorage.setItem("sedes-device-keep-sharing-with-screen-off", "true");
    const idle = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime" }), realtime: { availability: "available" } });
    voice.fake.plugin.setConnection.mockResolvedValue(idle);
    voice.fake.plugin.startRealtimeCall.mockResolvedValue(idle);
    renderControls();
    const bar = within(await findCard());
    await act(async () => { fireEvent.click(bar.getByRole("button", { name: "Start GPT call" })); });
    expect(voice.fake.plugin.startRealtimeCall).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, expectedSettingsRevision: 0, target: "responses",
    });
    render(<RealtimeDeviceOptions />);
    expect(screen.queryByRole("switch", { name: "Video support" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "Keep sharing with screen off" })).toBeNull();
  });
  it("hides cost while switched off on Electron and restores the full current estimate on demand", async () => {
    voice.android = false;
    const active = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime" }),
      realtime: { phase: "active", generation: 1, target: { kind: "responses" }, availability: "available",
        timing: { activeMilliseconds: 120_000, standbyMilliseconds: 120_000, videoMilliseconds: 0 } } });
    voice.fake.plugin.setConnection.mockResolvedValue(active);
    renderControls();
    const bar = within(await findCard());
    const cost = () => bar.queryByRole("button", { name: /^Estimated voice cost/ });
    expect(cost()).toHaveTextContent("$0.14");
    render(<RealtimeDeviceOptions />);
    const toggle = screen.getByRole("switch", { name: "Show call cost" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(screen.queryByText("$0.14")).toBeNull();
    act(() => voice.fake.emit("stateChanged", { ...active, stateRevision: 2, realtime: { ...active.realtime, standby: true,
      timing: { activeMilliseconds: 180_000, standbyMilliseconds: 120_000, videoMilliseconds: 0 } } }));
    expect(screen.queryByText("$0.19")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText("$0.19")).toBeInTheDocument();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it("blocks both Realtime starts when the server cannot start a call", async () => {
    const settings = voiceSettings({ audioMode: "realtime", voiceThreadId: "named" });
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot({ settings, realtime: { availability: "unavailable" } }));
    renderControls();
    const bar = within(await findCard());
    expect(lines()).toEqual(["Release review", "Realtime is unavailable on this server."]);
    for (const name of ["Start GPT call", "Start default thread call"]) {
      const start = bar.getByRole("button", { name });
      expect(start).toBeDisabled();
      fireEvent.click(start);
    }
    expect(voice.fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
  });
  it("explains how to start a Realtime call when the default thread is unbound", async () => {
    const bound = thread("named", "Release review");
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: bound.id }),
      realtime: { availability: "available" } });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    const controls = (summary: NormalizedApplicationThreadSummary) =>
      <VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
        <VoiceControls threads={[summary]} />
      </VoiceProvider>;
    const { rerender } = render(controls({ ...bound, backingState: "unbound" }));
    const start = within(await findCard()).getByRole("button", { name: "Start default thread call" });
    expect(start).toBeDisabled();
    expect(lines()).toEqual(["Release review", "Send the first message in your default thread before starting a call."]);
    fireEvent.click(start);
    expect(voice.fake.plugin.startRealtimeCall).not.toHaveBeenCalled();
    fireEvent.click(within(card()).getByRole("button", { name: "Open thread: Release review" }));
    expect(location.pathname).toBe(threadPath(bound.id));
    rerender(controls(bound));
    expect(start).toBeEnabled();
    expect(lines()[1]).toBe("Ready · Realtime");
  });
  it("resolves a Realtime default outside the bounded inventory before starting a call", async () => {
    const resolved = thread("resolved", "Existing default outside inventory");
    const application = { status: "ready", authoritative: true, connection: "connected", snapshot: { threads }, descendantPages: {} };
    let resolve!: (thread: NormalizedApplicationThreadSummary) => void;
    const read = vi.fn(() => new Promise<NormalizedApplicationThreadSummary>(done => { resolve = done; }));
    const applicationStore = { subscribe: () => () => {}, getSnapshot: () => application,
      normalized: { subscribeThreadSummaryChanges: () => () => {} }, api: { readThreadSummary: read } } as unknown as ApplicationClientStore;
    const native = voiceSnapshot({ settingsRevision: 4, settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "resolved" }),
      realtime: { availability: "available" } });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.startRealtimeCall.mockResolvedValue(native);
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <DefaultThreadResolutionProvider store={applicationStore}>
        <VoiceControls threads={threads} />
      </DefaultThreadResolutionProvider>
    </VoiceProvider>);
    const start = within(await findCard()).getByRole("button", { name: "Start default thread call" });
    expect(start).toBeDisabled();
    await waitFor(() => expect(read).toHaveBeenCalledWith("resolved", expect.any(AbortSignal)));
    await act(async () => { resolve(resolved); });
    expect(lines()).toEqual([resolved.title.text, "Ready · Realtime"]);
    fireEvent.click(start);
    await waitFor(() => expect(voice.fake.plugin.startRealtimeCall).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, expectedSettingsRevision: 4, target: "thread",
    }));
  });
  it("keeps Realtime controls and saved dictation accessible through standby and resume", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "long", voiceThreadTitle: longTitle }),
      realtime: { availability: "available", phase: "active", standby: true, generation: 6,
        target: { kind: "thread", threadId: "named", threadTitle: "Release review" } },
      recordingRecovery: recordingRecovery() });
    const muted = { ...native, stateRevision: 2, realtime: { ...native.realtime, muted: true } };
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.setRealtimeMuted.mockResolvedValue(muted);
    voice.fake.plugin.endRealtimeCall.mockResolvedValue({ ...native, stateRevision: 5,
      realtime: { ...native.realtime, phase: "idle", standby: false, timing: null, muted: false, target: null } });
    navigate(threadPath("long"), { replace: true });
    renderControls();
    const bar = within(await findCard());
    const microphone = bar.getByRole("button", { name: "Mute microphone" });
    expect(lines()).toEqual(["Release review", "Call standby"]);
    expect(within(card()).getByRole("button", { name: "Saved dictation" })).toBeEnabled();
    fireEvent.click(within(card()).getByRole("button", { name: "Open thread: Release review" }));
    expect(location.pathname).toBe(threadPath("named"));
    act(() => microphone.focus());
    fireEvent.click(microphone);
    const unmute = await bar.findByRole("button", { name: "Unmute microphone" });
    expect(unmute).toHaveFocus();
    expect(lines()[1]).toBe("Call standby · Muted");
    expect(voice.fake.plugin.setRealtimeMuted).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 6, muted: true });
    act(() => voice.fake.emit("stateChanged", { ...muted, stateRevision: 3, realtime: { ...muted.realtime, standby: false } }));
    expect(lines()[1]).toBe("Call active · Muted");
    expect(unmute).toHaveFocus();
    act(() => voice.fake.emit("stateChanged", { ...muted, stateRevision: 4 }));
    expect(lines()[1]).toBe("Call standby · Muted");
    expect(unmute).toHaveFocus();
    fireEvent.click(bar.getByRole("button", { name: "Hang up" }));
    await waitFor(() => expect(bar.getByRole("button", { name: "Start default thread call" })).toBeEnabled());
    expect(voice.fake.plugin.endRealtimeCall).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 6 });
    fireEvent.click(within(card()).getByRole("button", { name: "Saved dictation" }));
    const sheet = await screen.findByRole("dialog", { name: "Voice" });
    expect(within(sheet).getByRole("heading", { name: "Saved dictation" })).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Retry recognition" })).toHaveAttribute("aria-disabled", "true");
  });
  it("allows the Voice bar to mute a Realtime call during a settings write", async () => {
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "named" }),
      realtime: { availability: "available", phase: "active", generation: 6, target: { kind: "thread", threadId: "named", threadTitle: null } } });
    const saved = { ...native, stateRevision: 2, settingsRevision: 1, settings: { ...native.settings, cleanSpeechText: false } };
    const muted = { ...saved, stateRevision: 3, realtime: { ...saved.realtime, muted: true } };
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.getState.mockResolvedValue(native);
    let finishSettings!: (native: NativeVoiceState) => void;
    voice.fake.plugin.updateSettings.mockImplementation(() => new Promise(done => { finishSettings = done; }));
    voice.fake.plugin.setRealtimeMuted.mockResolvedValueOnce(muted).mockResolvedValueOnce({ ...saved, stateRevision: 4 });
    let store!: NativeVoiceStore;
    function ObserveVoiceStore() {
      const current = useNativeVoice();
      useEffect(() => { if (current) store = current; }, [current]);
      return null;
    }
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <ObserveVoiceStore /><VoiceControls threads={threads} />
    </VoiceProvider>);
    const bar = within(await findCard());
    let saving!: Promise<void>;
    act(() => { saving = store.update({ cleanSpeechText: false }); });
    await waitFor(() => expect(voice.fake.plugin.updateSettings).toHaveBeenCalledOnce());
    fireEvent.click(bar.getByRole("button", { name: "Mute microphone" }));
    const unmute = await bar.findByRole("button", { name: "Unmute microphone" });
    expect(voice.fake.plugin.setRealtimeMuted).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 6, muted: true });
    fireEvent.click(unmute);
    expect(voice.fake.plugin.setRealtimeMuted).toHaveBeenCalledOnce();
    await act(async () => { finishSettings(saved); await saving; });
    fireEvent.click(unmute);
    await bar.findByRole("button", { name: "Mute microphone" });
    expect(voice.fake.plugin.setRealtimeMuted).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 6, muted: false });
  });
  it("can end a connecting Realtime call while Start is pending", async () => {
    const idle = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: "named" }),
      realtime: { availability: "available" } });
    const connecting: NativeVoiceState = { ...idle, stateRevision: 2, realtime: { ...idle.realtime, phase: "connecting", generation: 1,
      target: { kind: "thread", threadId: "named", threadTitle: "Release review" } } };
    let finishStart!: (native: NativeVoiceState) => void;
    voice.fake.plugin.setConnection.mockResolvedValue(idle);
    voice.fake.plugin.startRealtimeCall.mockImplementation(() => new Promise(done => { finishStart = done; }));
    voice.fake.plugin.endRealtimeCall.mockResolvedValue({ ...idle, stateRevision: 3, realtime: { ...idle.realtime, generation: 1 } });
    renderControls();
    const bar = within(await findCard());
    const start = bar.getByRole("button", { name: "Start default thread call" });
    const startGpt = bar.getByRole("button", { name: "Start GPT call" });
    expect(buttons().slice(-2)).toEqual(["Start GPT call", "Start default thread call"]);
    act(() => start.focus());
    fireEvent.click(start);
    expect(startGpt).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(startGpt);
    expect(voice.fake.plugin.startRealtimeCall).toHaveBeenCalledOnce();
    act(() => voice.fake.emit("stateChanged", connecting));
    expect(lines()[1]).toBe("Connecting call…");
    const end = bar.getByRole("button", { name: "Hang up" });
    expect(buttons().at(-1)).toBe("Hang up");
    expect(end).toBe(start);
    expect(end).toHaveFocus();
    expect(end).toBeEnabled();
    fireEvent.click(end);
    await waitFor(() => expect(voice.fake.plugin.endRealtimeCall).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 1 }));
    await act(async () => { finishStart(connecting); });
    expect(bar.getByRole("button", { name: "Start default thread call" })).toBeEnabled();
    expect(lines()[1]).toBe("Ready · Realtime");
  });
  it.each(["input", "speak"] as const)("shows the missing default thread on a connection with the device playback filter in %s mode", async audioMode => {
    const settings = voiceSettings({ audioMode, onlyVoiceThread: true });
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ settings }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Release review", "Default thread needed"]);
    // Automatic voice is blocked, but explicit recording in the visible thread remains available.
    expect(within(card()).getByRole("button", { name: "Start voice recording" })).toBeEnabled();
    fireEvent.click(within(card()).getByRole("button", { name: "Open voice controls" }));
    const sheet = await screen.findByRole("dialog", { name: "Voice" });
    expect(within(sheet).getByRole("status")).toHaveTextContent("Automatic playback and listening are paused. Choose a default thread in General or Voice settings for this connection");
    if (audioMode === "speak") expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).toBeChecked();
    const defaultThread = within(sheet).getByRole("button", { name: "Default thread" });
    expect(defaultThread).toHaveAccessibleDescription("Choose thread");
    // Choosing this account's default clears the warning without weakening the saved playback filter.
    act(() => voice.fake.emit("settingsChanged", ready({ stateRevision: 2, settingsRevision: 1,
      settings: { ...settings, voiceThreadId: "named", voiceThreadTitle: "Release review" } })));
    expect(within(sheet).getByRole("status")).toHaveTextContent(/^Ready$/u);
    if (audioMode === "speak") expect(within(sheet).getByRole("switch", { name: "Only play from default thread" })).toBeChecked();
    expect(defaultThread).toHaveAccessibleDescription("Release review");
    fireEvent.keyDown(sheet, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Voice" })).toBeNull());
    expect(lines()[1]).toBe(`Ready · ${audioMode === "input" ? "Input" : "Speak"} · Auto-listen on`);
  });
  it("describes the thread without live announcements on idle navigation or renames", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    navigate(threadPath("named"), { replace: true });
    const view = renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    const status = within(card()).getByRole("status");
    expect(status).toHaveTextContent(/^Ready · Speak · Auto-listen on$/u);
    act(() => navigate(threadPath("long")));
    expect(lines()[0]).toBe(longTitle);
    expect(status).toHaveTextContent(/^Ready · Speak · Auto-listen on$/u);
    const renamed = threads.map(value => value.id === "long" ? { ...value, title: { ...value.title, text: "Renamed review" } } : value);
    view.rerender(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <VoiceControls threads={renamed} /></VoiceProvider>);
    expect(lines()[0]).toBe("Renamed review");
    expect(status).toHaveTextContent(/^Ready · Speak · Auto-listen on$/u);
    expect(within(card()).getByRole("button", { name: "Open voice controls" })).toHaveAccessibleDescription("Renamed review. Ready · Speak · Auto-listen on");
    act(() => voice.fake.emit("stateChanged", { ...listening({ recognitionThreadId: "long", recognitionThreadTitle: "Renamed review" }), stateRevision: 2 }));
    expect(status).toHaveTextContent(/^Renamed review\. Listening$/u);
  });
  it("names the saved default thread when no thread is visible, or asks for one", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ settings: voiceSettings({ audioMode: "speak", voiceThreadId: "named", voiceThreadTitle: null }) }));
    navigate("/settings/voice", { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Release review", "Ready · Speak · Auto-listen on"]);
    expect(card().querySelector(".voice-card-title[data-thread]")).toHaveTextContent("Release review");
    expect(buttons()).toEqual(["Open voice controls", "Open thread: Release review", "Choose target thread: Release review", "Start voice recording"]);
    act(() => voice.fake.emit("stateChanged", ready({ stateRevision: 2, ready: false, readiness: "notificationsConnecting" })));
    expect(lines()).toEqual(["Choose a thread", "Connecting to Sedes notifications…"]);
    expect(card().querySelector(".voice-card-title[data-empty]")).toHaveTextContent("Choose a thread");
    expect(buttons()).toEqual(["Open voice controls", "Choose target thread", "Start voice recording"]);
    // Without a visible or saved thread the Mic asks for a target first.
    fireEvent.click(within(card()).getByRole("button", { name: "Start voice recording" }));
    expect(await screen.findByRole("list", { name: "Threads" })).toBeInTheDocument();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
  });
  it.each([
    { pin: true, visible: "long", target: "named", title: "Release review" },
    { pin: false, visible: "long", target: "long", title: longTitle },
    { pin: false, visible: null, target: "named", title: "Release review" },
  ])("names and starts the recording target with pin=$pin and visible=$visible", async ({ pin, visible, target, title }) => {
    const native = ready({ settings: voiceSettings({ audioMode: "speak", pinDefaultVoiceThread: pin, voiceThreadId: "named", voiceThreadTitle: "Release review" }) });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.startManualListen.mockResolvedValue(native);
    navigate(visible ? threadPath(visible) : "/", { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()[0]).toBe(title);
    fireEvent.click(within(card()).getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, threadId: target, threadTitle: title.slice(0, 512) }));
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it.each([false, true])("uses the idle start glyph for Keep listening by default=%s without making Start a toggle", async keepListeningByDefault => {
    const native = ready({ settings: voiceSettings({ audioMode: "speak", keepListeningByDefault }) });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.startManualListen.mockResolvedValue(native);
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const label = keepListeningByDefault ? "Start recording with Keep listening" : "Start voice recording";
    const start = await screen.findByRole("button", { name: label });
    expect(start).toHaveAttribute("title", label + " · Hold to start Hands-free");
    expect(start).not.toHaveAttribute("aria-pressed");
    expect(start.querySelector(keepListeningByDefault ? ".lucide-infinity" : ".lucide-mic")).not.toBeNull();
    fireEvent.click(start);
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "named", threadTitle: "Release review" }));
    expect(voice.fake.plugin.setKeepListening).not.toHaveBeenCalled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it("shares compact rows and default-first ordering with the Electron target chooser", async () => {
    voice.android = false;
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ settings: voiceSettings({ audioMode: "speak", voiceThreadId: "long" }) }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Choose target thread: Release review" }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    expect(picker).toHaveAttribute("data-slot", "popover-content");
    const choices = within(await screen.findByRole("list", { name: "Threads" })).getAllByRole("button");
    expect(choices[0]).toHaveAccessibleName(longTitle);
    expect(choices[0]).toHaveAccessibleDescription("Default thread");
    expect(choices[1]).toHaveAccessibleName("Release review");
    expect(choices[1]).toHaveAccessibleDescription("This thread");
    expect(choices[1]).toHaveAttribute("aria-current", "true");
    expect(within(choices[1]!).getByTitle("This thread")).toBeVisible();
  });
  it.each([false, true])("chooses the next recording independently of navigation and the saved default (pinned: %s)", async pinDefaultVoiceThread => {
    const initial = ready({ settings: voiceSettings({ audioMode: "speak", pinDefaultVoiceThread, voiceThreadId: "named", voiceThreadTitle: "Release review" }) });
    const chosen = { ...initial, stateRevision: 2, nextRecordingTarget: { threadId: "untitled", threadTitle: null } };
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.setNextRecordingTarget.mockResolvedValue(chosen);
    voice.fake.plugin.startManualListen.mockResolvedValue(chosen);
    navigate(threadPath("named"), { replace: true });
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Choose target thread: Release review" }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    const savedAndViewed = within(picker).getByRole("button", { name: "Release review" });
    expect(savedAndViewed).toHaveAccessibleDescription(/Default thread.*This thread/u);
    expect(within(savedAndViewed).getByTitle("Default thread")).toBeVisible();
    expect(within(savedAndViewed).getByTitle("This thread")).toBeVisible();
    const labels = within(picker).queryAllByText(/^(?:Default thread|This thread)$/u);
    expect(labels.filter(label => !label.closest("button"))).toEqual([]);
    fireEvent.click(within(picker).getByRole("button", { name: "Untitled thread" }));
    await waitFor(() => expect(voice.fake.plugin.setNextRecordingTarget).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "untitled", threadTitle: undefined }));
    await screen.findByRole("button", { name: "Choose target thread: Untitled thread" });
    expect(window.location.pathname).toBe(threadPath("named"));
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
    act(() => navigate(threadPath("long")));
    expect(lines()[0]).toBe("Untitled thread");
    fireEvent.click(screen.getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "untitled", threadTitle: undefined }));
    // A native admission consumes the one-recording choice; the following idle state uses policy again.
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 3 }));
    expect(lines()[0]).toBe(pinDefaultVoiceThread ? "Release review" : longTitle);
  });
  it.each(["deep link", "loaded descendant"])("records in a selected %s after closing the picker and navigating Home", async source => {
    const target = thread("outside", "Older conversation");
    const read = vi.fn().mockResolvedValue(target);
    const applicationStore = {
      getSnapshot: () => ({ snapshot: { threads }, descendantPages: source === "loaded descendant"
        ? { root: { descendants: [{ thread: target }] } } : {} }),
      normalized: { subscribeThreadSummaryChanges: () => () => {} },
      api: { readThreadSummary: read },
    } as unknown as ApplicationClientStore;
    const initial = ready();
    const chosen = { ...initial, stateRevision: 2, nextRecordingTarget: { threadId: target.id, threadTitle: target.title.text } };
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.setNextRecordingTarget.mockResolvedValue(chosen);
    voice.fake.plugin.startManualListen.mockResolvedValue(chosen);
    navigate(threadPath(target.id), { replace: true });
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <VoiceControls threads={threads} applicationStore={applicationStore} backgroundWorkCurrent />
    </VoiceProvider>);
    const trigger = await screen.findByRole("button", { name: "Choose target thread: Older conversation" });
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "Choose target thread" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lines()[0]).toBe(target.title.text);
    expect(voice.fake.plugin.setNextRecordingTarget).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Choose target thread: Older conversation" }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    fireEvent.click(await within(picker).findByRole("button", { name: target.title.text }));
    await waitFor(() => expect(voice.fake.plugin.setNextRecordingTarget).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => navigate("/", { replace: true }));
    await screen.findByRole("button", { name: "Choose target thread: Older conversation" });
    fireEvent.click(within(card()).getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: target.id, threadTitle: target.title.text,
    }));
    expect(read).toHaveBeenCalledOnce();
  });
  it("starts from the quick sheet in the fork selected on the voice bar", async () => {
    const target = thread("fork", "Selected fork");
    const applicationStore = {
      getSnapshot: () => ({ snapshot: { threads }, descendantPages: { root: { descendants: [{ thread: target }] } } }),
      normalized: { subscribeThreadSummaryChanges: () => () => {} },
      api: { readThreadSummary: vi.fn().mockResolvedValue(target) },
    } as unknown as ApplicationClientStore;
    const native = ready({
      nextRecordingTarget: { threadId: target.id, threadTitle: target.title.text },
      recordingRecovery: recordingRecovery({ stage: "admitting", hasUnrecognizedAudio: false,
        admission: { mutationId: "older-dictation", status: "uncertain", cancelled: false } }),
    });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.startManualListen.mockResolvedValue({ ...native, stateRevision: 2 });
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <VoiceControls threads={threads} applicationStore={applicationStore} backgroundWorkCurrent />
    </VoiceProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Open voice controls" }));
    const sheet = await screen.findByRole("dialog", { name: "Voice" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Start new recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: target.id, threadTitle: target.title.text }));
  });
  it("refreshes a deep-linked voice destination after dismissing the picker", async () => {
    const target = thread("outside", "Older conversation");
    let changed!: (id: string | undefined) => void;
    const read = vi.fn().mockResolvedValue(target);
    const applicationStore = {
      getSnapshot: () => ({ snapshot: { threads }, descendantPages: {} }),
      normalized: { subscribeThreadSummaryChanges: (listener: typeof changed) => { changed = listener; return () => {}; } },
      api: { readThreadSummary: read },
    } as unknown as ApplicationClientStore;
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    navigate(threadPath(target.id), { replace: true });
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <VoiceControls threads={threads} applicationStore={applicationStore} backgroundWorkCurrent />
    </VoiceProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Choose target thread: Older conversation" }));
    await screen.findByRole("dialog", { name: "Choose target thread" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    read.mockResolvedValue({ ...target, title: { text: "Renamed conversation" } });
    act(() => changed(target.id));
    await screen.findByRole("button", { name: "Choose target thread: Renamed conversation" });
    read.mockResolvedValue({ ...target, inventoryState: "archived" });
    act(() => changed(target.id));
    await screen.findByRole("button", { name: "Choose target thread" });
    fireEvent.click(within(card()).getByRole("button", { name: "Start voice recording" }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    expect(within(picker).queryByRole("button", { name: target.title.text })).toBeNull();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
  });
  it.each(["connection", "interaction", "off"])("closes an idle target picker when the %s changes", async change => {
    const initial = ready();
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Choose target thread" }));
    await screen.findByRole("dialog", { name: "Choose target thread" });
    const changed = change === "connection" ? ready({ connectionGeneration: 2 })
      : change === "interaction" ? { ...listening({ recognitionThreadId: "named" }), stateRevision: 2 }
      : voiceSnapshot({ stateRevision: 2 });
    act(() => voice.fake.emit("stateChanged", changed));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose target thread" })).toBeNull());
    expect(voice.fake.plugin.setNextRecordingTarget).not.toHaveBeenCalled();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
  });
  it.each([null, "offline", "archived"])("keeps and records the last voice thread outside inventory when viewing %s", async viewed => {
    const native = ready({ retainedVoiceTarget: { threadId: "outside-inventory", threadTitle: "Last voice thread", revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }),
      settings: voiceSettings({ audioMode: "speak", voiceThreadId: "untitled", voiceThreadTitle: null }) });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.startManualListen.mockResolvedValue(native);
    navigate(viewed ? threadPath(viewed) : "/", { replace: true });
    renderControls();
    const start = await screen.findByRole("button", { name: "Start voice recording" });
    expect(lines()[0]).toBe("Last voice thread");
    const release = screen.getByRole("button", { name: "Release voice target" });
    expect(release).toBeEnabled();
    expect(release).toHaveAttribute("title", "Release voice target");
    expect(release.querySelector(".lucide-locate")).not.toBeNull();
    expect(release.querySelector(".lucide-skip-forward")).toBeNull();
    expect(screen.getByRole("button", { name: "Choose target thread: Last voice thread" })).toBeEnabled();
    fireEvent.click(start);
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "outside-inventory", threadTitle: "Last voice thread" }));
    expect(window.location.pathname).toBe(viewed ? threadPath(viewed) : "/");
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it.each([false, true])("idle target release applies only to the displayed retained fallback (explicit next choice=%s)", async explicit => {
    const native = ready({ retainedVoiceTarget: { threadId: "named", threadTitle: "Release review", revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }),
      nextRecordingTarget: explicit ? { threadId: "untitled", threadTitle: null } : null,
      settings: voiceSettings({ audioMode: "speak", voiceThreadId: "long" }) });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.releaseRetainedVoiceTarget.mockResolvedValue({ ...native, stateRevision: 2, retainedVoiceTarget: null, actions: idleActions });
    navigate("/", { replace: true });
    renderControls();
    await screen.findByRole("button", { name: "Start voice recording" });
    const next = screen.queryByRole("button", { name: "Release voice target" });
    expect(lines()[0]).toBe(explicit ? "Untitled thread" : "Release review");
    if (explicit) expect(next).toBeNull(); else { expect(next).toBeEnabled(); fireEvent.click(next!); }
    if (explicit) {
      expect(voice.fake.plugin.releaseRetainedVoiceTarget).not.toHaveBeenCalled();
      expect(lines()[0]).toBe("Untitled thread");
    } else {
      await waitFor(() => expect(voice.fake.plugin.releaseRetainedVoiceTarget).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRetainedRevision: 7 }));
      await waitFor(() => expect(lines()[0]).toBe(longTitle));
    }
    expect(screen.queryByRole("button", { name: "Release voice target" })).toBeNull();
    expect(window.location.pathname).toBe("/");
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.skipCurrentPlayback).not.toHaveBeenCalled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it.each([1, 2])("fences a stale idle target release when the same thread is retained again on connection %s", async connectionGeneration => {
    const initial = ready({ retainedVoiceTarget: { threadId: "named", threadTitle: "Release review", revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) });
    const newer = { ...initial, stateRevision: 3, connectionGeneration, retainedVoiceTarget: { ...initial.retainedVoiceTarget!, revision: 9 } };
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.releaseRetainedVoiceTarget.mockResolvedValue(newer);
    navigate("/", { replace: true });
    renderControls();
    const next = await screen.findByRole("button", { name: "Release voice target" });
    act(() => {
      voice.fake.emit("stateChanged", newer);
      fireEvent.click(next);
    });
    await waitFor(() => expect(voice.fake.plugin.releaseRetainedVoiceTarget).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRetainedRevision: 7 }));
    expect(lines()[0]).toBe("Release review");
    expect(window.location.pathname).toBe("/");
  });
  it.each(["later pointer", "keyboard", "different position"])("ignores a rapid repeat tap on released target but allows a %s open", async kind => {
    const native = ready({ retainedVoiceTarget: { threadId: "named", threadTitle: "Release review", revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }),
      settings: voiceSettings({ audioMode: "speak", voiceThreadId: "long" }) });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.releaseRetainedVoiceTarget.mockResolvedValue({ ...native, stateRevision: 2, retainedVoiceTarget: null, actions: idleActions });
    renderControls();
    const next = await screen.findByRole("button", { name: "Release voice target" });
    vi.spyOn(next, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 40, bottom: 40 } as DOMRect);
    clickAtTime(next, 1000);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Release voice target" })).toBeNull());
    const open = card().querySelector<HTMLButtonElement>(".voice-card-open")!;
    clickAtTime(open, 1100);
    expect(window.location.pathname).toBe("/");
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).toHaveBeenCalledTimes(1);
    clickAtTime(open, kind === "later pointer" ? 1510 : 1200, kind === "keyboard" ? 0 : 1, kind === "different position" ? 50 : 20);
    expect(window.location.pathname).toBe(threadPath("long"));
  });
  it("a rapid repeat of Cancel cannot release the retained idle destination", async () => {
    const stopped = ready({ stateRevision: 2, retainedVoiceTarget: { threadId: "named", threadTitle: "Release review", revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) });
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "named", recognitionThreadTitle: "Release review" }));
    voice.fake.plugin.stopCurrentInteraction.mockResolvedValue(stopped);
    renderControls();
    const stop = await screen.findByRole("button", { name: "Cancel voice recording" });
    vi.spyOn(stop, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 40, bottom: 40 } as DOMRect);
    clickAtTime(stop, 1000);
    const next = await screen.findByRole("button", { name: "Release voice target" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel voice recording" })).toBeNull());
    await waitFor(() => expect(next).toBeEnabled());
    clickAtTime(next, 1100);
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).not.toHaveBeenCalled();
    expect(lines()[0]).toBe("Release review");
    expect(window.location.pathname).toBe("/");
    clickAtTime(next, 1600);
    await waitFor(() => expect(voice.fake.plugin.releaseRetainedVoiceTarget).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRetainedRevision: 7 }));
  });
  it.each([0, 2])("playback Stop uses the existing destination policy after native releases continuity (queued=%s)", async count => {
    const variants = [
      { name: "viewed", route: "named", pin: false, explicit: null, defaultId: "untitled", target: "named", title: "Release review" },
      { name: "pinned", route: "named", pin: true, explicit: null, defaultId: "untitled", target: "untitled", title: "Untitled thread" },
      { name: "explicit", route: "named", pin: true, explicit: "long", defaultId: "untitled", target: "long", title: longTitle },
      { name: "default", route: null, pin: false, explicit: null, defaultId: "named", target: "named", title: "Release review" },
      { name: "chooser", route: null, pin: false, explicit: null, defaultId: null, target: null, title: "Choose a thread" },
    ] as const;
    for (const variant of variants) {
      cleanup();
      voice.fake = fakeVoicePlugin();
      const settings = voiceSettings({ audioMode: "speak", voiceThreadId: variant.defaultId, pinDefaultVoiceThread: variant.pin });
      const nextRecordingTarget = variant.explicit ? { threadId: variant.explicit, threadTitle: longTitle } : null;
      const foreground = { visible: variant.route !== null, threadId: variant.route, threadTitle: variant.route ? "Release review" : null, composerAvailable: false };
      const stopped = ready({ stateRevision: 2, settings, nextRecordingTarget, foreground,
        retainedVoiceTarget: variant.name === "viewed" ? { threadId: "named", threadTitle: "Release review", revision: 9 } : null,
        actions: voiceActions({ canStart: true, canReleaseRetainedTarget: variant.name === "viewed" }) });
      voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "long", threadTitle: longTitle }, { settings, nextRecordingTarget, foreground,
        retainedVoiceTarget: { threadId: "long", threadTitle: longTitle, revision: 7 }, queue: { count, audibleCount: count, bytes: count * 40, droppedCount: 0, droppedReasons: {} } }));
      voice.fake.plugin.stopPlayback.mockResolvedValue(stopped);
      navigate(variant.route ? threadPath(variant.route) : "/", { replace: true });
      renderControls();
      fireEvent.click(await screen.findByRole("button", { name: "Stop voice interaction" }));
      await waitFor(() => expect(lines()[0], variant.name).toBe(variant.title));
      await waitFor(() => expect(screen.getByRole("button", { name: "Start voice recording" })).toBeEnabled());
      expect(voice.fake.plugin.stopPlayback).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "item" });
      const targetShortcut = screen.queryByRole("button", { name: /^Target this thread:/u });
      if (variant.name === "pinned" || variant.name === "explicit") expect(targetShortcut).toBeEnabled();
      else expect(targetShortcut).toBeNull();
      expect(screen.queryByRole("button", { name: /^(?:Release voice target|Next voice interaction|Stop voice interaction)/u })).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(voice.fake.plugin.releaseRetainedVoiceTarget).not.toHaveBeenCalled();
      expect(voice.fake.plugin.setNextRecordingTarget).not.toHaveBeenCalled();
      expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
      expect(voice.fake.plugin.recordDuringPlayback).not.toHaveBeenCalled();
      expect(voice.fake.plugin.stopCurrentInteraction).not.toHaveBeenCalled();
      expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe(variant.route ? threadPath(variant.route) : "/");
    }
  });
  it("a rapid repeat of playback Stop cannot open the newly displayed target picker", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "long", threadTitle: longTitle }));
    voice.fake.plugin.stopPlayback.mockResolvedValue(ready({ stateRevision: 2,
      retainedVoiceTarget: { threadId: "named", threadTitle: "Release review", revision: 9 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const stop = await screen.findByRole("button", { name: "Stop voice interaction" });
    vi.spyOn(stop, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 40, bottom: 40 } as DOMRect);
    clickAtTime(stop, 1000);
    const picker = await screen.findByRole("button", { name: "Choose target thread: Release review" });
    await waitFor(() => expect(picker).not.toHaveAttribute("aria-disabled"));
    clickAtTime(picker, 1100);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(threadPath("named"));
    clickAtTime(picker, 1600);
    expect(await screen.findByRole("dialog", { name: "Choose target thread" })).toBeInTheDocument();
  });
  it("locks both idle actions during release so repeated target release cannot also start recording", async () => {
    const native = ready({ retainedVoiceTarget: { threadId: "named", threadTitle: "Release review", revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    let release!: (value: NativeVoiceState) => void;
    voice.fake.plugin.releaseRetainedVoiceTarget.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    renderControls();
    const next = await screen.findByRole("button", { name: "Release voice target" });
    fireEvent.click(next);
    expect(next).toBeDisabled();
    expect(screen.getByRole("button", { name: "Start voice recording" })).toBeDisabled();
    fireEvent.click(next);
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).toHaveBeenCalledOnce();
    await act(async () => release(ready({ stateRevision: 2 })));
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Start voice recording" })).toBeEnabled();
  });
  it.each(["interaction", "connection", "off", "pin"])("reclaims idle action space while keeping the primary control last when the %s changes", async change => {
    const initial = ready();
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    renderControls(true);
    await screen.findByRole("button", { name: "Start voice recording" });
    const actions = () => Array.from(card().querySelectorAll(".voice-card-actions > button"));
    expect(actions().map(button => button.getAttribute("aria-label"))).toEqual(["Start voice recording"]);
    expect(actions()).toHaveLength(1);
    const changed = change === "interaction" ? ready({ phase: "validating", active: item({ threadId: "named", recognitionThreadId: "named" }), actions: voiceActions({ canStop: true }) })
      : change === "connection" ? ready({ connectionGeneration: 2 })
      : change === "off" ? voiceSnapshot()
      : ready({ settings: voiceSettings({ audioMode: "speak", pinDefaultVoiceThread: true, voiceThreadId: "named" }) });
    act(() => voice.fake.emit("stateChanged", { ...changed, stateRevision: 2 }));
    expect(actions()).toHaveLength(change === "interaction" ? 3 : 1);
    expect(actions().at(-1)).toHaveAccessibleName(change === "interaction" ? "Send voice recording" : "Start voice recording");
    if (change === "interaction") {
      expect(actions()[0]).toHaveAccessibleName("Keep listening");
      expect(actions()[0]).toHaveAttribute("aria-disabled", "true");
      expect(actions()[1]).toHaveAccessibleName("Cancel voice recording");
      expect(actions()[2]).toBeDisabled();
    }
  });
  it.each(["speech", "recording"] as const)("keeps the completed %s destination until target release, without changing the viewed thread", async ending => {
    let native = ending === "speech" ? speaking({ threadId: "long", threadTitle: longTitle })
      : listening({ threadId: "long", recognitionThreadId: "untitled", recognitionThreadTitle: null });
    const target = ending === "speech" ? "long" : "untitled";
    const title = ending === "speech" ? longTitle : "Untitled thread";
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalled());
    native = ready({ stateRevision: 2, retainedVoiceTarget: { threadId: target, threadTitle: title, revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) });
    act(() => voice.fake.emit("stateChanged", native));
    expect(lines()[0]).toBe(title);
    const actions = Array.from(card().querySelectorAll(".voice-card-actions > button"));
    expect(actions.map(button => button.getAttribute("aria-label"))).toEqual(["Target this thread: Release review", "Start voice recording"]);
    expect(actions[0]).toHaveAttribute("title", "This thread");
    expect(actions[0]!.querySelector(".lucide-locate")).not.toBeNull();
    expect(actions[0]!.querySelector(".lucide-skip-forward")).toBeNull();
    voice.fake.plugin.startManualListen.mockResolvedValue(native);
    fireEvent.click(screen.getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      threadId: target, threadTitle: ending === "speech" ? "L".repeat(512) : undefined }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Target this thread: Release review" })).toBeEnabled());
    voice.fake.plugin.releaseRetainedVoiceTarget.mockResolvedValue(ready({ stateRevision: 3,
      foreground: { visible: true, threadId: "named", threadTitle: "Release review", composerAvailable: false },
      retainedVoiceTarget: { threadId: "named", threadTitle: "Release review", revision: 8 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) }));
    fireEvent.click(screen.getByRole("button", { name: "Target this thread: Release review" }));
    await waitFor(() => expect(lines()[0]).toBe("Release review"));
    expect(screen.queryByRole("button", { name: "Target this thread: Release review" })).toBeNull();
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRetainedRevision: 7 });
    await waitFor(() => expect(screen.getByRole("button", { name: "Start voice recording" })).toBeEnabled());
    voice.fake.plugin.startManualListen.mockResolvedValue(ready({ stateRevision: 4,
      retainedVoiceTarget: { threadId: "named", threadTitle: "Release review", revision: 8 } }));
    fireEvent.click(screen.getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenNthCalledWith(2, {
      expectedConnectionGeneration: 1, threadId: "named", threadTitle: "Release review" }));
    expect(voice.fake.plugin.skipCurrentPlayback).not.toHaveBeenCalled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(threadPath("named"));
  });
  it("starts in the newly viewed thread while its foreground bridge reply is delayed", async () => {
    const initial = ready({ foreground: { visible: true, threadId: "named", threadTitle: "Release review", composerAvailable: false },
      retainedVoiceTarget: { threadId: "untitled", threadTitle: null, revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) });
    let release!: () => void;
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.startManualListen.mockResolvedValue(initial);
    vi.mocked(voice.fake.asPlugin.setForegroundContext).mockImplementation(async context => {
      if (context.threadId !== "long") return initial;
      return new Promise(resolve => {
        release = () => {
          const updated = { ...initial, stateRevision: 2, foreground: { visible: true, threadId: "long", threadTitle: "L".repeat(512), composerAvailable: false },
            retainedVoiceTarget: { threadId: "long", threadTitle: "L".repeat(512), revision: 8 } };
          voice.fake.emit("stateChanged", updated);
          resolve(updated);
        };
      });
    });
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("button", { name: "Start voice recording" });
    expect(lines()[0]).toBe("Untitled thread");
    act(() => navigate(threadPath("long")));
    await waitFor(() => expect(release).toBeTypeOf("function"));
    expect(lines()[0]).toBe(longTitle);
    expect(screen.queryByRole("button", { name: `Target this thread: ${"L".repeat(512)}` })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "long", threadTitle: "L".repeat(512) }));
    expect(lines()[0]).toBe(longTitle);
    await act(async () => release());
    expect(lines()[0]).toBe(longTitle);
    expect(screen.queryByRole("button", { name: `Target this thread: ${"L".repeat(512)}` })).toBeNull();
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).not.toHaveBeenCalled();
  });
  it("preserves continuity on same-route foreground updates and follows a deliberate new route", async () => {
    let native = ready({ retainedVoiceTarget: { threadId: "outside-inventory", threadTitle: "Background voice thread", revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) });
    let viewed = "named";
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.getState.mockImplementation(async () => native);
    vi.mocked(voice.fake.asPlugin.setForegroundContext).mockImplementation(async context => {
      if (context.visible && context.threadId && context.threadId !== viewed) {
        viewed = context.threadId;
        native = { ...native, stateRevision: native.stateRevision + 1,
          retainedVoiceTarget: { threadId: viewed, threadTitle: context.threadTitle ?? null, revision: 8 } };
        voice.fake.emit("stateChanged", native);
      }
      return native;
    });
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("button", { name: "Start voice recording" });
    expect(lines()[0]).toBe("Background voice thread");
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalled());
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => undefined);
    expect(lines()[0]).toBe("Background voice thread");
    expect(screen.getByRole("button", { name: "Target this thread: Release review" })).toBeEnabled();
    act(() => navigate(threadPath("long")));
    await waitFor(() => expect(lines()[0]).toBe(longTitle));
    expect(screen.queryByRole("button", { name: `Target this thread: ${"L".repeat(512)}` })).toBeNull();
    voice.fake.plugin.startManualListen.mockResolvedValue(native);
    fireEvent.click(screen.getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, threadId: "long", threadTitle: "L".repeat(512) }));
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).not.toHaveBeenCalled();
  });
  it.each([null, "offline", "archived", "deleted"])("chooses a recording target without saving the unavailable pinned default %s", async voiceThreadId => {
    const native = ready({ settings: voiceSettings({ audioMode: "speak", pinDefaultVoiceThread: true, voiceThreadId }) });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.startManualListen.mockResolvedValue(native);
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()[0]).toBe("Choose a thread");
    fireEvent.click(within(card()).getByRole("button", { name: "Start voice recording" }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    expect(picker).toHaveAccessibleDescription("Choose a thread and start recording.");
    fireEvent.click(within(picker).getByRole("button", { name: longTitle }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, threadId: "long", threadTitle: "L".repeat(512) }));
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(threadPath("named"));
  });
  it("keeps an unavailable explicit target from silently falling back to another thread", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ nextRecordingTarget: { threadId: "offline", threadTitle: "Offline review" } }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Start voice recording" }));
    await screen.findByRole("dialog", { name: "Choose target thread" });
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
  });
  it("keeps the actual active recording target and allows retargeting while the default is pinned", async () => {
    const native = { ...listening({ recognitionThreadId: "long", recognitionThreadTitle: longTitle }),
      settings: voiceSettings({ audioMode: "speak", pinDefaultVoiceThread: true, voiceThreadId: "named", voiceThreadTitle: "Release review" }) };
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()[0]).toBe(longTitle);
    fireEvent.click(within(card()).getByRole("button", { name: `Change recording thread: ${longTitle}` }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    fireEvent.click(within(picker).getByRole("button", { name: "Untitled thread" }));
    await waitFor(() => expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: "recording", threadId: "untitled", threadTitle: undefined }));
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
  });
  it("asks for an explicit target when the visible thread cannot take a recording, and never names a missing default", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ settings: voiceSettings({ audioMode: "speak", voiceThreadId: "named", voiceThreadTitle: "Release review" }) }));
    voice.fake.plugin.startManualListen.mockResolvedValue(ready({ stateRevision: 2 }));
    navigate(threadPath("archived"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Choose a thread", "Ready · Speak · Auto-listen on"]);
    expect(within(card()).queryByRole("button", { name: "Open thread: Release review" })).toBeNull();
    expect(card().querySelector(".voice-card-target")).not.toBeNull();
    fireEvent.click(within(card()).getByRole("button", { name: "Start voice recording" }));
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Choose target thread" })).getByRole("button", { name: "Release review" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledWith({ expectedConnectionGeneration: 1, threadId: "named", threadTitle: "Release review" }));
    act(() => navigate("/"));
    // A saved default thread that is unavailable or deleted is not a target, so it is not named.
    for (const [index, voiceThreadId] of ["offline", "deleted"].entries()) {
      act(() => voice.fake.emit("stateChanged", ready({ stateRevision: index + 3, settings: voiceSettings({ audioMode: "speak", voiceThreadId, voiceThreadTitle: "Saved title" }) })));
      expect(lines()).toEqual(["Choose a thread", "Ready · Speak · Auto-listen on"]);
    }
    act(() => navigate(threadPath("offline")));
    expect(lines()).toEqual(["Choose a thread", "Ready · Speak · Auto-listen on"]);
    act(() => navigate(threadPath("named")));
    expect(lines()).toEqual(["Release review", "Ready · Speak · Auto-listen on"]);
    expect(within(card()).queryByRole("button", { name: /^Open thread/u })).toBeNull();
  });
  it("opens the quick sheet from the restored status tile with a visible menu affordance", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    fireEvent.click(card().querySelector(".voice-card-body")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    const caret = within(card()).getByRole("button", { name: "Open voice controls" });
    expect(caret).toHaveAttribute("aria-haspopup", "dialog");
    expect(caret).toHaveClass("voice-card-tile");
    expect(caret.querySelector(".voice-card-menu-mark")).not.toBeNull();
    fireEvent.click(caret);
    const sheet = await screen.findByRole("dialog", { name: "Voice" });
    expect(within(sheet).getByRole("radiogroup", { name: "Audio mode" })).toBeInTheDocument();
  });
  it("uses the available thread inventory to change the default in the quick sheet without starting or retargeting a recording", async () => {
    const initial = ready();
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.getState.mockResolvedValue(initial);
    voice.fake.plugin.updateSettings.mockResolvedValue({ ...initial, stateRevision: 2, settingsRevision: 1,
      settings: { ...initial.settings, voiceThreadId: "named", voiceThreadTitle: "Release review" } });
    navigate(threadPath("long"), { replace: true });
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Open voice controls" }));
    const sheet = await screen.findByRole("dialog", { name: "Voice" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Default thread" }));
    fireEvent.click(within(await screen.findByRole("list", { name: "Threads" })).getByRole("button", { name: "Release review" }));
    await waitFor(() => expect(voice.fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 0,
      patch: { voiceThreadId: "named", voiceThreadTitle: "Release review" } }));
    expect(within(sheet).getByRole("button", { name: "Default thread" })).toHaveAccessibleDescription("Release review");
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.retargetActiveRecognition).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(threadPath("long"));
  });
  it("opens the card's thread from the body when it is not the visible thread", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "named", threadTitle: "Release review", eventKind: "turn.completed" }));
    navigate(threadPath("long"), { replace: true });
    renderControls();
    // Opening goes through the shell's panel request, so a closed or collapsed Chat panel opens too.
    const requests: ThreadPanelOpenRequest[] = [];
    const stop = installThreadPanelOpenRequestListener(window, request => requests.push(request));
    try {
      fireEvent.click(await screen.findByRole("button", { name: "Open thread: Release review" }));
    } finally { stop(); }
    expect(requests).toEqual([{ threadId: "named" }]);
    expect(window.location.pathname).toBe(threadPath("named"));
    // Now that thread is on screen, the card still names it, but the body is plain text again.
    await waitFor(() => expect(buttons()).not.toContain("Open thread: Release review"));
    expect(lines()).toEqual(["Release review", "Speaking · Response"]);
    expect(buttons()).toEqual(["Open voice controls", "Next voice interaction", "Stop voice interaction", "Record reply"]);
    const next = screen.getByRole("button", { name: "Next voice interaction" });
    expect(next).toHaveAttribute("title", "Next");
    expect(next.querySelector(".lucide-skip-forward")).not.toBeNull();
    expect(next.querySelector(".lucide-locate")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("closes the drawer only when navigation from the voice card commits", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "named", threadTitle: "Release review" }));
    navigate(threadPath("long"), { replace: true });
    const closeDrawer = vi.fn(() => window.location.pathname);
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <VoiceControls threads={threads} closeDrawer={closeDrawer} />
    </VoiceProvider>);
    const open = await screen.findByRole("button", { name: "Open thread: Release review" });
    const approvals: Array<() => void> = [];
    const removeBlocker = installNavigationBlocker((_current, next, proceed) => {
      if (next.name !== "thread" || next.threadId !== "named") return true;
      approvals.push(proceed);
      return false;
    });
    try {
      fireEvent.click(open);
      expect(approvals).toHaveLength(1);
      expect(window.location.pathname).toBe(threadPath("long"));
      expect(closeDrawer).not.toHaveBeenCalled();

      // Leaving for a different route invalidates the first confirmation.
      act(() => navigate(threadPath("untitled")));
      act(approvals[0]!);
      expect(window.location.pathname).toBe(threadPath("untitled"));
      expect(closeDrawer).not.toHaveBeenCalled();

      fireEvent.click(open);
      expect(approvals).toHaveLength(2);
      act(approvals[1]!);
      expect(closeDrawer).toHaveBeenCalledOnce();
      expect(closeDrawer).toHaveReturnedWith(threadPath("named"));
    } finally { removeBlocker(); }
  });
  it("reveals the current Chat for native widget and notification opens without losing the turn or adding history", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    const path = threadTurnPath("named", "earlier");
    navigate(path, { replace: true });
    const initial = routeHistoryIndex();
    const closeDrawer = vi.fn();
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <VoiceControls threads={threads} closeDrawer={closeDrawer} />
    </VoiceProvider>);
    await findCard();
    const requests: ThreadPanelOpenRequest[] = [];
    const stop = installThreadPanelOpenRequestListener(window, request => requests.push(request));
    try {
      act(() => voice.fake.emit("openThread", { ...VOICE_CONNECTION, connectionGeneration: 1, threadId: "named" }));
      expect(requests).toEqual([{ threadId: "named" }]);
      expect(closeDrawer).toHaveBeenCalledOnce();
      expect(window.location.pathname + window.location.hash).toBe(path);
      expect(routeHistoryIndex()).toBe(initial);
    } finally { stop(); }
  });
  it("opens a native notification's thread through the shell's panel request", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    navigate(threadPath("long"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    const requests: ThreadPanelOpenRequest[] = [];
    const stop = installThreadPanelOpenRequestListener(window, request => requests.push(request));
    try {
      act(() => voice.fake.emit("openThread", { ...VOICE_CONNECTION, connectionGeneration: 1, threadId: "named" }));
    } finally { stop(); }
    expect(requests).toEqual([{ threadId: "named" }]);
    expect(window.location.pathname).toBe(threadPath("named"));
  });
  it("sends bridge-safe titles for the visible thread and explicit recording", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    voice.fake.plugin.startManualListen.mockResolvedValue(ready());
    navigate(threadPath("long"), { replace: true });
    renderControls();
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "long", threadTitle: "L".repeat(512) })));
    fireEvent.click(screen.getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 1, threadId: "long", threadTitle: "L".repeat(512) }));
    act(() => navigate(threadPath("untitled")));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "untitled", threadTitle: null })));
    await waitFor(() => expect(screen.getByRole("button", { name: "Start voice recording" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledTimes(2));
    expect(voice.fake.plugin.startManualListen.mock.lastCall).toEqual([{ expectedConnectionGeneration: 1, threadId: "untitled", threadTitle: undefined }]);
  });
  it("shows speech from the visible thread with the queue, and Next and Stop reach native", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "named", eventKind: "turn.completed" }, { queue: { count: 2, audibleCount: 2, bytes: 0, droppedCount: 0, droppedReasons: {} } }));
    let advance!: (state: NativeVoiceState) => void;
    voice.fake.plugin.skipCurrentPlayback.mockImplementationOnce(() => new Promise(resolve => { advance = resolve; }));
    voice.fake.plugin.stopPlayback.mockResolvedValue(ready({ stateRevision: 3 }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Release review", "Speaking · Response · 2 queued"]);
    // With a queue count, the kind gives way first when the card is narrow.
    expect(card().querySelector(".voice-card-optional")).toHaveTextContent(/^·Response$/u);
    expect(card()).toHaveAttribute("data-voice-thread-matches-route");
    expect(buttons()).toEqual(["Open voice controls", "Next voice interaction", "Stop voice interaction", "Record reply"]);
    fireEvent.click(within(card()).getByRole("button", { name: "Next voice interaction" }));
    await waitFor(() => expect(voice.fake.plugin.skipCurrentPlayback).toHaveBeenCalledWith({ expectedConnectionGeneration: 1, interactionId: "item" }));
    expect(card()).toHaveAttribute("data-voice-thread-matches-route");
    await act(async () => advance(speaking({ id: "next", threadId: "untitled" }, { stateRevision: 2 })));
    await waitFor(() => expect(within(card()).getByRole("button", { name: "Stop voice interaction" })).toBeEnabled());
    expect(lines()).toEqual(["Untitled thread", "Speaking"]);
    expect(card()).not.toHaveAttribute("data-voice-thread-matches-route");
    fireEvent.click(within(card()).getByRole("button", { name: "Stop voice interaction" }));
    await waitFor(() => expect(voice.fake.plugin.stopPlayback).toHaveBeenCalledWith({ expectedConnectionGeneration: 1, interactionId: "next" }));
    expect(await within(card()).findByRole("button", { name: "Start voice recording" })).toBeInTheDocument();
  });
  it.each(["synthesizing", "speaking", "waiting_for_reply_text"] as const)("updates Next during %s as queued playback and Auto-listen change", async phase => {
    const initial = speaking({ threadId: "named" }, {
      phase, settings: voiceSettings({ audioMode: "speak", autoListen: false }),
    });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.stopPlayback.mockResolvedValue(ready({ stateRevision: 6 }));
    renderControls();
    const stop = await screen.findByRole("button", { name: "Stop voice interaction" });
    const record = screen.getByRole("button", { name: "Record reply" });
    const next = () => screen.queryByRole("button", { name: "Next voice interaction" });
    expect(next()).toBeNull();
    expect(stop).toBeEnabled();
    expect(record).toBeEnabled();

    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 2, queue: { ...initial.queue, count: 1, audibleCount: 1 } }));
    expect(next()).toBeEnabled();
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 3 }));
    expect(next()).toBeNull();
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 4, settings: { ...initial.settings, autoListen: true } }));
    expect(next()).toBeEnabled();
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 5 }));
    expect(next()).toBeNull();
    expect(screen.getByRole("button", { name: "Stop voice interaction" })).toBe(stop);
    expect(screen.getByRole("button", { name: "Record reply" })).toBe(record);
    fireEvent.click(stop);
    await waitFor(() => expect(voice.fake.plugin.stopPlayback).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, interactionId: "item",
    }));
    expect(voice.fake.plugin.skipCurrentPlayback).not.toHaveBeenCalled();
  });
  it("names another thread's speech and labels the native event kind", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "named", threadTitle: "Release review", eventKind: "turn.completed" }));
    navigate(threadPath("long"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Release review", "Speaking · Response"]);
    expect(card().querySelector(".voice-card-title[data-thread]")).toHaveTextContent("Release review");
    expect(buttons()).toEqual(["Open voice controls", "Open thread: Release review", "Next voice interaction", "Stop voice interaction", "Record reply"]);
    const kinds = [["turn.progress", "Speaking · Progress"], ["turn.partial", "Speaking · Partial"], ["question.requested", "Speaking · Question"], ["automation.started", "Speaking · Automation"],
      ["replay", "Speaking · Replay"], ["future.kind", "Speaking"], [null, "Speaking"]] as const;
    for (const [index, [eventKind, line]] of kinds.entries()) {
      act(() => voice.fake.emit("stateChanged", speaking({ threadId: "named", threadTitle: "Release review", eventKind }, { stateRevision: index + 2 })));
      expect(lines()).toEqual(["Release review", line]);
    }
    // A failed action takes the phase word's place while the interaction continues.
    voice.fake.plugin.skipCurrentPlayback.mockRejectedValue(new Error("Skip failed."));
    fireEvent.click(within(card()).getByRole("button", { name: "Next voice interaction" }));
    await waitFor(() => expect(lines()).toEqual(["Release review", "Skip failed."]));
    expect(within(card()).getByRole("alert")).toHaveTextContent("Skip failed.");
    expect(card().querySelector(".voice-card-phase")).toHaveAttribute("data-tone", "warning");
    expect(within(card()).getByRole("button", { name: "Stop voice interaction" })).toBeEnabled();
  });
  it.each([
    { phase: "synthesizing", automatic: true, autoListen: false },
    { phase: "speaking", automatic: true, autoListen: true },
    { phase: "synthesizing", automatic: false, autoListen: true },
    { phase: "speaking", automatic: false, autoListen: false },
  ] as const)("records an explicit reply during $phase, automatic=$automatic, Auto-listen=$autoListen", async ({ phase, automatic, autoListen }) => {
    const native = speaking({ threadId: "named", threadTitle: "Release review", automatic, eventKind: automatic ? "turn.completed" : "replay" }, {
      phase, settings: voiceSettings({ audioMode: "speak", autoListen, pinDefaultVoiceThread: true, voiceThreadId: "untitled", voiceThreadTitle: null }),
      queue: { count: 2, audibleCount: 2, bytes: 80, droppedCount: 0, droppedReasons: {} },
    });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.recordDuringPlayback.mockResolvedValue({ ...listening({ id: "reply", threadId: "named", recognitionThreadId: "named", recognitionThreadTitle: "Release review" }),
      stateRevision: 2, settings: native.settings, queue: native.queue });
    navigate(threadPath("long"), { replace: true });
    renderControls();
    const record = await screen.findByRole("button", { name: "Record reply" });
    expect(record).toBeEnabled();
    expect(record).toHaveAttribute("title", "Record reply");
    fireEvent.click(record);
    await waitFor(() => expect(voice.fake.plugin.recordDuringPlayback).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "item" }));
    await waitFor(() => expect(lines()).toEqual(["Release review", "Listening · 2 queued"]));
    expect(window.location.pathname).toBe(threadPath("long"));
    expect(screen.queryByRole("button", { name: "Record reply" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Next voice interaction" })).toBeNull();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it("uses native's Record capability, keeping Next and Stop available when recording cannot start", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "named" }, {
      actions: voiceActions({ canStop: true, canSkip: true }),
    }));
    renderControls();
    await screen.findByRole("button", { name: "Next voice interaction" });
    expect(screen.getByRole("button", { name: "Record reply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Stop voice interaction" })).toBeEnabled();
  });
  it.each([
    ["Record reply", "recordDuringPlayback"], ["Next voice interaction", "skipCurrentPlayback"], ["Stop voice interaction", "stopPlayback"],
  ] as const)("fences a stale rendered %s click to the original connection and interaction", async (label, method) => {
    const initial = speaking({ id: "original", threadId: "named" });
    const newer = speaking({ id: "newer", threadId: "untitled" }, { connectionGeneration: 2, stateRevision: 2 });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin[method].mockResolvedValue(newer);
    navigate(threadPath("long"), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: label });
    // Native advanced, but React has not committed its new render when the old target receives this click.
    act(() => {
      voice.fake.emit("stateChanged", newer);
      fireEvent.click(button);
    });
    await waitFor(() => expect(voice.fake.plugin[method]).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "original" }));
    expect(window.location.pathname).toBe(threadPath("long"));
  });
  it("locks repeated Record and Next taps while Record is pending but lets Stop cancel it", async () => {
    const initial = speaking({ threadId: "named" });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    let release!: (value: NativeVoiceState) => void;
    voice.fake.plugin.recordDuringPlayback.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    voice.fake.plugin.stopPlayback.mockResolvedValue(ready({ stateRevision: 3 }));
    renderControls();
    const record = await screen.findByRole("button", { name: "Record reply" });
    fireEvent.click(record);
    expect(record).toBeDisabled();
    const next = screen.getByRole("button", { name: "Next voice interaction" });
    expect(next).toBeDisabled();
    fireEvent.click(record);
    fireEvent.click(next);
    expect(voice.fake.plugin.recordDuringPlayback).toHaveBeenCalledOnce();
    expect(voice.fake.plugin.skipCurrentPlayback).not.toHaveBeenCalled();
    const stop = screen.getByRole("button", { name: "Stop voice interaction" });
    expect(stop).toBeEnabled();
    fireEvent.click(stop);
    await waitFor(() => expect(voice.fake.plugin.stopPlayback).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "item" }));
    await act(async () => release({ ...initial, stateRevision: 2 }));
    expect(screen.queryByRole("button", { name: "Record reply" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start voice recording" })).toBeEnabled();
  });
  it("separates body navigation from the recording chevron's independent retarget action", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "long", recognitionThreadTitle: "L".repeat(512) }));
    voice.fake.plugin.retargetActiveRecognition.mockResolvedValue(listening({ recognitionThreadId: "untitled" }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const chip = await screen.findByRole("button", { name: `Change recording thread: ${"L".repeat(512)}` });
    expect(chip.textContent).toBe("");
    expect(chip.querySelector(".lucide-chevron-down")).not.toBeNull();
    expect(chip).toHaveAttribute("aria-haspopup", "dialog");
    expect(lines()).toEqual(["L".repeat(512), "Listening"]);
    expect(card().querySelector(".voice-card-title[data-thread]")).toHaveTextContent("L".repeat(512));
    expect(buttons()).toEqual(["Open voice controls", `Open thread: ${"L".repeat(512)}`, `Change recording thread: ${"L".repeat(512)}`, "Target this thread: Release review", "Keep listening", "Cancel voice recording", "Send voice recording"]);
    expect(within(card()).getByRole("status")).toHaveTextContent("Listening");
    expect(card()).toHaveAttribute("data-tone", "active");
    fireEvent.click(within(card()).getByRole("button", { name: `Open thread: ${"L".repeat(512)}` }));
    expect(window.location.pathname).toBe(threadPath("long"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(voice.fake.plugin.retargetActiveRecognition).not.toHaveBeenCalled();
    fireEvent.click(chip);
    const list = await screen.findByRole("list", { name: "Threads" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(within(list).getByRole("button", { name: "Untitled thread" }));
    await waitFor(() => expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledTimes(1));
    expect(voice.fake.plugin.retargetActiveRecognition.mock.lastCall).toEqual([{ expectedConnectionGeneration: 1, recordingId: "recording", threadId: "untitled", threadTitle: undefined }]);
    expect(await screen.findByRole("button", { name: "Change recording thread: Untitled thread" })).toBeInTheDocument();
    expect(window.location.pathname).toBe(threadPath("long"));
    // Once native freezes retargeting, the select affordance disappears and the
    // existing thread navigation remains available without implying a change.
    act(() => voice.fake.emit("stateChanged", { ...listening({ recognitionThreadId: "untitled" }), stateRevision: 3,
      actions: voiceActions({ canStop: true }) }));
    expect(card().querySelector(".voice-card-target")).toBeNull();
    fireEvent.click(within(card()).getByRole("button", { name: "Open thread: Untitled thread" }));
    expect(window.location.pathname).toBe(threadPath("untitled"));
    expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledTimes(1);
  });
  it("retargets only from the visible recording chevron and Cancel discards", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "named", recognitionThreadTitle: "Release review" }));
    voice.fake.plugin.stopCurrentInteraction.mockResolvedValue(ready({ stateRevision: 2 }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const chip = await screen.findByRole("button", { name: "Change recording thread: Release review" });
    expect(lines()).toEqual(["Release review", "Listening"]);
    expect(chip.textContent).toBe("");
    expect(card().querySelector(".voice-card-title")).toHaveTextContent("Release review");
    expect(buttons()).toEqual(["Open voice controls", "Change recording thread: Release review", "Keep listening", "Cancel voice recording", "Send voice recording"]);
    expect(within(card()).getByRole("status")).toHaveTextContent(/^Release review\. Listening$/u);
    expect(card().querySelector(".voice-card-tile")).toHaveAttribute("data-tone", "active");
    fireEvent.click(chip);
    const list = await screen.findByRole("list", { name: "Threads" });
    const choices = within(list).getAllByRole("button");
    expect(choices).toHaveLength(3);
    expect(choices[0]).toHaveAccessibleName("Release review");
    expect(choices[0]).toHaveAccessibleDescription(/This thread/u);
    expect(choices[0]).toHaveAttribute("aria-current", "true");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("list", { name: "Threads" })).toBeNull());
    const cancel = within(card()).getByRole("button", { name: "Cancel voice recording" });
    expect(cancel).toHaveAttribute("title", "Cancel");
    fireEvent.click(cancel);
    await waitFor(() => expect(voice.fake.plugin.stopCurrentInteraction).toHaveBeenCalledWith({ expectedConnectionGeneration: 1, interactionId: "item" }));
  });
  it.each([true, false])("matches playback by source and recording by destination only on a visible Android route (Android=%s)", async android => {
    voice.android = android;
    const active = { threadId: "long", recognitionThreadId: "named" };
    voice.fake.plugin.setConnection.mockResolvedValue(speaking(active));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("button", { name: "Stop voice interaction" });
    const match = () => card().hasAttribute("data-voice-thread-matches-route");
    const expectTone = (tone: "info" | "active") => {
      expect(card()).toHaveAttribute("data-tone", tone);
      expect(card().querySelector(".voice-card-tile")).toHaveAttribute("data-tone", tone);
      expect(card().querySelector(".voice-card-phase")).toHaveAttribute("data-tone", tone);
    };
    expectTone(android ? "active" : "info");
    expect(card().querySelector(".voice-card-wave")).toBeVisible();
    expect(match()).toBe(false);
    act(() => navigate(threadPath("long")));
    expect(match()).toBe(android);
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      act(() => { visibility.mockReturnValue("hidden"); document.dispatchEvent(new Event("visibilitychange")); });
      expect(match()).toBe(false);
      act(() => { visibility.mockReturnValue("visible"); document.dispatchEvent(new Event("visibilitychange")); });
      expect(match()).toBe(android);
      act(() => voice.fake.emit("stateChanged", { ...listening(active), phase: "arming", stateRevision: 2 }));
      expect(match()).toBe(false);
      expect(card()).not.toHaveAttribute("data-tone");
      act(() => voice.fake.emit("stateChanged", { ...listening(active), stateRevision: 3 }));
      expectTone("active");
      expect(card().querySelector(".voice-card-tile .lucide-mic")).toBeVisible();
      expect(card().querySelector(".voice-card-rec")).toBeNull();
      const recording = { id: "recording", keepListening: false, reconnecting: false, speechDetected: true as const };
      act(() => voice.fake.emit("stateChanged", { ...listening({ ...active, recording }), stateRevision: 4 }));
      expect(card().querySelector(".voice-card-rec")).toBeVisible();
      expect(within(card()).getByRole("button", { name: "Open voice controls" })).toHaveAccessibleDescription(/Speech detected/u);
      expect(match()).toBe(false);
      act(() => navigate(threadPath("named")));
      expect(match()).toBe(android);
      act(() => { visibility.mockReturnValue("hidden"); document.dispatchEvent(new Event("visibilitychange")); });
      expect(match()).toBe(false);
      act(() => { visibility.mockReturnValue("visible"); document.dispatchEvent(new Event("visibilitychange")); });
      act(() => voice.fake.emit("stateChanged", { ...listening({ threadId: "named", recording: {
        id: "next", keepListening: false, reconnecting: false } }), stateRevision: 5 }));
      expect(card().querySelector(".voice-card-rec")).toBeNull();
      expect(match()).toBe(false);
      act(() => voice.fake.emit("stateChanged", speaking({ recognitionThreadId: "named" }, { stateRevision: 6 })));
      expect(match()).toBe(false);
      act(() => navigate("/"));
      expect(match()).toBe(false);
    } finally { visibility.mockRestore(); }
  });
  it("labels the primary action for each phase", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("button", { name: "Start voice recording" });
    const busy = voiceActions({ canStop: true });
    const phases = [["synthesizing", "Stop voice interaction", "Preparing speech…"], ["announcing", "Cancel voice recording", "Announcing thread…"], ["arming", "Cancel voice recording", "Preparing microphone…"],
      ["recognizing", "Cancel voice recording", "Recognizing…"], ["submitting", "Stop voice interaction", "Sending…"],
      ["recovering", "Stop voice interaction", "Checking submission…"]] as const;
    for (const [index, [phase, primary, label]] of phases.entries()) {
      act(() => voice.fake.emit("stateChanged", ready({ stateRevision: index + 2, phase, actions: busy, active: item({ threadId: "named", recognitionThreadId: "named" }) })));
      expect(buttons()).toEqual(phase === "synthesizing"
        ? ["Open voice controls", "Next voice interaction", primary, "Record reply"]
        : ["Open voice controls", "Keep listening", primary, "Send voice recording"]);
      if (phase !== "synthesizing") {
        expect(screen.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-disabled", "true");
        const send = screen.getByRole("button", { name: "Send voice recording" });
        expect(send).toBeDisabled();
        expect(send.querySelector(".lucide-loader-circle")).not.toBeNull();
      }
      expect(lines()).toEqual(["Release review", label]);
      expect(card().querySelector(".voice-card-target")).toBeNull();
    }
  });
  it("announces the recording destination and cancels its preparation without opening another thread", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ phase: "announcing", settings: voiceSettings({ audioMode: "speak", announceRecordingThread: true }),
      actions: voiceActions({ canStop: true }), active: item({ id: "announcement", threadId: "untitled", threadTitle: "Previous speech",
        recognitionThreadId: "named", recognitionThreadTitle: "Renamed destination" }) }));
    voice.fake.plugin.stopCurrentInteraction.mockResolvedValue(ready({ stateRevision: 2 }));
    navigate(threadPath("long"), { replace: true });
    renderControls();
    const cancel = await screen.findByRole("button", { name: "Cancel voice recording" });
    expect(lines()).toEqual(["Renamed destination", "Announcing thread…"]);
    expect(buttons()).toEqual(["Open voice controls", "Open thread: Renamed destination", "Keep listening", "Cancel voice recording", "Send voice recording"]);
    expect(card()).toHaveAttribute("data-input-actions");
    expect(card()).not.toHaveAttribute("data-tone", "active");
    expect(within(card()).getByRole("status")).toHaveTextContent("Renamed destination. Announcing thread…");
    fireEvent.click(cancel);
    await waitFor(() => expect(voice.fake.plugin.stopCurrentInteraction).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "announcement" }));
    expect(window.location.pathname).toBe(threadPath("long"));
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.recordDuringPlayback).not.toHaveBeenCalled();
    expect(voice.fake.plugin.skipCurrentPlayback).not.toHaveBeenCalled();
  });
  it("asks for a thread when listening has no target, and leads with the phase for speech without a thread", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(listening({}));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const chip = await screen.findByRole("button", { name: "Change recording thread" });
    expect(lines()).toEqual(["Choose a thread", "Listening"]);
    expect(card().querySelector(".voice-card-title[data-empty]")).toHaveTextContent("Choose a thread");
    expect(card().querySelector(".voice-card-title")).toHaveTextContent("Choose a thread");
    expect(buttons()).toEqual(["Open voice controls", "Change recording thread", "Target this thread: Release review", "Keep listening", "Cancel voice recording", "Send voice recording"]);
    act(() => voice.fake.emit("stateChanged", speaking({ eventKind: "automation.started" }, { stateRevision: 2 })));
    expect(lines()).toEqual(["Speaking", "Automation"]);
    expect(buttons()).toEqual(["Open voice controls", "Next voice interaction", "Stop voice interaction", "Record reply"]);
  });
  it("keeps the notice kind before a thread-less speech queue on narrow cards", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ eventKind: "automation.started" },
      { queue: { count: 2, audibleCount: 2, bytes: 0, droppedCount: 0, droppedReasons: {} } }));
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Speaking", "Automation · 2 queued"]);
    // The phase already has its own line, so hiding the kind would leave a leading separator before the queue.
    expect(card().querySelector(".voice-card-optional")).toBeNull();
    expect(within(card()).getByRole("status")).toHaveTextContent(/^Speaking\. Automation · 2 queued$/u);
  });
  it("resumes a voice session Android refused to start", async () => {
    // Native's start rejection: the binding stays, the session did not start, and only a mode write resumes it.
    const rejected = ready({ phase: "error", ready: false, readiness: "needsResume", actions: { ...idleActions, canStart: false, canResume: true },
      errors: [{ code: "old", message: "Older failure." }, { code: "foreground_start_rejected", message: "Resume voice from the visible app." }] });
    voice.fake.plugin.setConnection.mockResolvedValue(rejected);
    voice.fake.plugin.getState.mockResolvedValue(rejected);
    voice.fake.plugin.updateSettings.mockResolvedValue(ready({ stateRevision: 2, settingsRevision: 1 }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Voice needs to resume", "Needs attention"]);
    expect(within(card()).getByRole("alert")).toHaveTextContent("Resume voice from the visible app.");
    expect(card().querySelector(".voice-card-tile")).toHaveAttribute("data-tone", "warning");
    expect(within(card()).queryByRole("button", { name: "Start voice recording" })).toBeNull();
    fireEvent.click(within(card()).getByRole("button", { name: "Resume voice" }));
    await waitFor(() => expect(voice.fake.plugin.updateSettings).toHaveBeenCalledWith({ expectedConnectionGeneration: 1, expectedRevision: 0, patch: { audioMode: "speak" } }));
    expect(voice.fake.plugin.setConnection).toHaveBeenCalledTimes(1);
    expect(await within(card()).findByRole("button", { name: "Start voice recording" })).toBeEnabled();
    expect(lines()).toEqual(["Release review", "Ready · Speak · Auto-listen on"]);
  });
  it("asks to resume a session Android stopped, in the card's own words", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ phase: "off", ready: false, readiness: "needsResume", actions: { ...idleActions, canStart: false, canResume: true } }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Release review", "Voice needs to resume"]);
    expect(within(card()).getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual(["Open voice controls", "Choose target thread: Release review", "Resume voice"]);
  });
  it("keeps a recording failure visible after native settles to idle", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "named", recognitionThreadTitle: "Release review" }));
    renderControls();
    await screen.findByRole("button", { name: "Change recording thread: Release review" });
    act(() => {
      voice.fake.emit("runtimeError", { code: "recognition_failed", message: "Recognition failed.", connectionGeneration: 1, ...VOICE_CONNECTION });
      voice.fake.emit("stateChanged", ready({ stateRevision: 2, errors: [{ code: "recognition_failed", message: "Recognition failed." }] }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Recognition failed.");
    expect(lines()).toEqual(["Recognition failed.", "Needs attention"]);
    // The alert announces the message once; the status region and the body's description do not repeat it as status.
    expect(within(card()).getByRole("status")).toHaveTextContent(/^Needs attention$/);
    expect(within(card()).getByRole("button", { name: "Open voice controls" })).toHaveAccessibleDescription("Needs attention Recognition failed.");
    // Recording can start again; Retry is only for a voice session in error.
    expect(within(card()).getByRole("button", { name: "Start voice recording" })).toBeEnabled();
    expect(within(card()).queryByRole("button", { name: "Retry voice connection" })).toBeNull();
  });
  it("keeps an uncertain send visible through automatic reconnect and clears it on the next recording action", async () => {
    const failure = { code: "input_submission_uncertain", message: "The send could not be confirmed. Check the thread before sending again. Nothing will be resent." };
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ phase: "submitting" }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    act(() => {
      voice.fake.emit("runtimeError", { ...failure, connectionGeneration: 1, ...VOICE_CONNECTION });
      voice.fake.emit("stateChanged", ready({ stateRevision: 2, ready: false, readiness: "starting", errors: [failure] }));
    });
    expect(within(card()).getByRole("alert")).toHaveTextContent(failure.message);
    for (const native of [
      ready({ connectionGeneration: 2, stateRevision: 1, ready: false, readiness: "starting", phase: "starting" }),
      ready({ connectionGeneration: 2, stateRevision: 2, ready: false, readiness: "starting", phase: "starting", errors: [failure] }),
      ready({ connectionGeneration: 2, stateRevision: 3, errors: [failure] }),
    ]) {
      act(() => voice.fake.emit("stateChanged", native));
      expect(within(card()).getByRole("alert")).toHaveTextContent(failure.message);
      expect(lines()).toContain(failure.message);
    }
    expect(lines()).toEqual([failure.message, "Needs attention"]);
    fireEvent.click(within(card()).getByRole("button", { name: "Open voice controls" }));
    expect(within(await screen.findByRole("dialog", { name: "Voice" })).getByRole("status")).toHaveTextContent(failure.message);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    voice.fake.plugin.startManualListen.mockResolvedValue({ ...listening({ recognitionThreadId: "named", recognitionThreadTitle: "Release review" }),
      connectionGeneration: 2, stateRevision: 4, errors: [failure] });
    fireEvent.click(within(card()).getByRole("button", { name: "Start voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledOnce());
    expect(within(card()).queryByRole("alert")).toBeNull();
    expect(lines()).toEqual(["Release review", "Listening"]);
  });
  it.each([false, true])("shows an uncertain send while Off even when show-when-Off is %s", async showWhenOff => {
    const failure = { code: "input_submission_uncertain", message: "The send could not be confirmed. Check the thread before sending again. Nothing will be resent." };
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot());
    renderControls(showWhenOff);
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalled());
    act(() => {
      voice.fake.emit("runtimeError", { ...failure, connectionGeneration: 1, ...VOICE_CONNECTION });
      voice.fake.emit("stateChanged", voiceSnapshot({ stateRevision: 2, errors: [failure] }));
    });
    for (const native of [
      voiceSnapshot({ connectionGeneration: 2, stateRevision: 1 }),
      voiceSnapshot({ connectionGeneration: 2, stateRevision: 2, errors: [failure] }),
    ]) {
      act(() => voice.fake.emit("stateChanged", native));
      expect(within(card()).getByRole("alert")).toHaveTextContent(failure.message);
      expect(lines()).toEqual([failure.message, "Needs attention"]);
      expect(card()).not.toHaveAttribute("data-off");
      expect(card().querySelector(".voice-card-tile")).toHaveAttribute("data-tone", "warning");
    }
  });
});

describe("idle target shortcut", () => {
  const shortcut = () => screen.queryByRole("button", { name: /^Target this thread:/ });
  const idleTarget = (source: "explicit" | "pinned" | "empty") => ready({
    settings: voiceSettings({ audioMode: "speak", keepListeningByDefault: true,
      pinDefaultVoiceThread: source !== "explicit", voiceThreadId: source === "empty" ? null : "untitled" }),
    nextRecordingTarget: source === "explicit" ? { threadId: "untitled", threadTitle: null } : null,
  });

  it.each(["explicit", "pinned", "empty"] as const)("targets the viewed thread beside infinity from an %s destination only after native confirmation", async source => {
    const initial = idleTarget(source);
    const confirmed = { ...initial, stateRevision: 2, idleTargetRevision: 1,
      nextRecordingTarget: { threadId: "named", threadTitle: "Release review" } };
    let confirm!: (value: NativeVoiceState) => void;
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.setNextRecordingTarget.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    voice.fake.plugin.startManualListen.mockResolvedValue(confirmed);
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const target = await screen.findByRole("button", { name: "Target this thread: Release review" });
    const start = screen.getByRole("button", { name: "Start recording with Keep listening" });
    expect(Array.from(card().querySelectorAll(".voice-card-actions > button"), button => button.getAttribute("aria-label")))
      .toEqual(["Target this thread: Release review", "Start recording with Keep listening"]);
    expect(target.querySelector(".lucide-locate")).not.toBeNull();
    expect(start.querySelector(".lucide-infinity")).not.toBeNull();
    fireEvent.click(target);
    expect(target).toBeDisabled();
    expect(start).toBeDisabled();
    expect(lines()[0]).toBe(source === "empty" ? "Choose a thread" : "Untitled thread");
    fireEvent.click(target);
    await waitFor(() => expect(voice.fake.plugin.setNextRecordingTarget).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "named", threadTitle: "Release review",
    }));
    await act(async () => confirm(confirmed));
    expect(shortcut()).toBeNull();
    expect(lines()[0]).toBe("Release review");
    expect(start).toBeEnabled();
    fireEvent.click(start);
    await waitFor(() => expect(voice.fake.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "named", threadTitle: "Release review",
    }));
    expect(window.location.pathname).toBe(threadPath("named"));
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).not.toHaveBeenCalled();
    expect(voice.fake.plugin.retargetActiveRecognition).not.toHaveBeenCalled();
    expect(voice.fake.plugin.setKeepListening).not.toHaveBeenCalled();
  });

  it.each(["explicit", "pinned"] as const)("hides when the %s destination already matches the viewed thread", async source => {
    const initial = idleTarget(source);
    voice.fake.plugin.setConnection.mockResolvedValue({ ...initial,
      settings: { ...initial.settings, voiceThreadId: "named" },
      nextRecordingTarget: source === "explicit" ? { threadId: "named", threadTitle: "Release review" } : null,
    });
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(shortcut()).toBeNull();
  });

  it.each([null, "absent", "offline", "archived"])("hides without a recordable viewed thread (%s)", async viewed => {
    voice.fake.plugin.setConnection.mockResolvedValue(idleTarget("pinned"));
    navigate(viewed ? threadPath(viewed) : "/", { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(shortcut()).toBeNull();
  });

  it.each(["hidden", "navigation", "connection", "target", "interaction", "recovery", "off"] as const)("ignores an old idle shortcut when %s changes before React renders", async change => {
    const initial = idleTarget("pinned");
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    navigate(threadPath("named"), { replace: true });
    renderControls(true);
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      act(() => {
        if (change === "hidden") { visibility.mockReturnValue("hidden"); document.dispatchEvent(new Event("visibilitychange")); }
        else if (change === "navigation") navigate(threadPath("untitled"));
        else voice.fake.emit("stateChanged", change === "connection" ? { ...initial, stateRevision: 2, connectionGeneration: 2 }
          : change === "target" ? { ...initial, stateRevision: 2, idleTargetRevision: 1, nextRecordingTarget: { threadId: "long", threadTitle: longTitle.slice(0, 512) } }
          : change === "interaction" ? { ...listening({ recognitionThreadId: "named" }), stateRevision: 2 }
          : change === "recovery" ? { ...initial, stateRevision: 2, recordingRecovery: recordingRecovery() }
          : { ...voiceSnapshot(), stateRevision: 2 });
        fireEvent.click(button);
      });
      expect(voice.fake.plugin.setNextRecordingTarget).not.toHaveBeenCalled();
      if (change !== "connection" && change !== "target") expect(shortcut()).toBeNull();
    } finally { visibility.mockRestore(); }
  });

  it.each([false, true])("uses manual start availability during notification reconnect (canStart=%s)", async canStart => {
    voice.fake.plugin.setConnection.mockResolvedValue({ ...idleTarget("pinned"), ready: false,
      readiness: "notificationsConnecting", actions: voiceActions({ canStart }) });
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(shortcut() !== null).toBe(canStart);
  });

  it.each(["Next", "Stop"] as const)("does not turn a rapid repeat of %s into an idle target change", async action => {
    const idle = idleTarget("pinned");
    voice.fake.plugin.setConnection.mockResolvedValue(speaking({ threadId: "untitled" }, { settings: idle.settings }));
    voice.fake.plugin.stopPlayback.mockResolvedValue(idle);
    voice.fake.plugin.skipCurrentPlayback.mockResolvedValue(idle);
    voice.fake.plugin.setNextRecordingTarget.mockResolvedValue({ ...idle, stateRevision: 2, idleTargetRevision: 1,
      nextRecordingTarget: { threadId: "named", threadTitle: "Release review" } });
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const previous = await screen.findByRole("button", { name: `${action} voice interaction` });
    vi.spyOn(previous, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 40, bottom: 40 } as DOMRect);
    clickAtTime(previous, 1000);
    const target = await screen.findByRole("button", { name: "Target this thread: Release review" });
    await waitFor(() => expect(target).toBeEnabled());
    clickAtTime(target, 1100);
    expect(voice.fake.plugin.setNextRecordingTarget).not.toHaveBeenCalled();
    expect(previous).not.toBeInTheDocument();
    clickAtTime(target, 1600);
    await waitFor(() => expect(voice.fake.plugin.setNextRecordingTarget).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, threadId: "named", threadTitle: "Release review",
    }));
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
  });
});

describe("listening target shortcut", () => {
  const shortcut = () => screen.queryByRole("button", { name: /^Target this thread:/ });
  it.each([
    { target: "named", title: "Release review", queueCount: 0, keepListening: false },
    { target: "long", title: "L".repeat(512), queueCount: 3, keepListening: true },
    { target: "untitled", title: "Untitled thread", queueCount: 3, keepListening: false },
  ])("retargets the whole current recording to $target with $queueCount queued replies", async ({ target, title, queueCount, keepListening }) => {
    const initial = { ...listening({ recognitionThreadId: "other", recognitionThreadTitle: "Other thread", automatic: true,
      recording: { id: "same-recording", keepListening, reconnecting: true } }),
      queue: { count: queueCount, audibleCount: queueCount, bytes: 256, droppedCount: 0, droppedReasons: {} } };
    const confirmed = { ...initial, stateRevision: 2, active: { ...initial.active!, automatic: false,
      recognitionThreadId: target, recognitionThreadTitle: title === "Untitled thread" ? null : title } };
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.retargetActiveRecognition.mockResolvedValue(confirmed);
    navigate(threadPath(target), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: `Target this thread: ${title}` });
    // The route remains authoritative when native foreground was cleared and
    // this view has no registered composer.
    expect(initial.foreground.visible).toBe(false);
    expect(initial.foreground.composerAvailable).toBe(false);
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("title", "This thread");
    expect(button.querySelector(".lucide-locate")).not.toBeNull();
    expect(Array.from(card().querySelectorAll(".voice-card-actions > button"), value => value.getAttribute("aria-label")))
      .toEqual([`Target this thread: ${title}`, "Keep listening", "Cancel voice recording", "Send voice recording"]);
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, recordingId: "same-recording", threadId: target,
      threadTitle: title === "Untitled thread" ? undefined : title,
    }));
    await waitFor(() => expect(shortcut()).toBeNull());
    expect(Array.from(card().querySelectorAll(".voice-card-actions > button"), value => value.getAttribute("aria-label")))
      .toEqual(["Keep listening", "Cancel voice recording", "Send voice recording"]);
    expect(screen.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-pressed", String(keepListening));
    expect(screen.getByRole("button", { name: "Keep listening" })).toHaveFocus();
    expect(within(card()).getByRole("status")).toHaveTextContent(`${title}. Listening`);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.location.pathname).toBe(threadPath(target));
    for (const method of ["startManualListen", "setNextRecordingTarget", "sendRecording", "setKeepListening", "skipCurrentPlayback", "updateSettings"] as const)
      expect(voice.fake.plugin[method]).not.toHaveBeenCalled();
  });
  it.each(["named", "absent", "offline", "archived", null])("hides when the viewed thread %s is matching or unrecordable", async viewed => {
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "named" }));
    navigate(viewed ? threadPath(viewed) : "/", { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(shortcut()).toBeNull();
  });
  it.each(["active", "parked", "settled", "archiving", "restoring", "unavailable"] as const)("uses viewed inventory state %s for visibility", async inventoryState => {
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "long" }));
    navigate(threadPath("named"), { replace: true });
    render(<VoiceProvider profileId={VOICE_CONNECTION.profileId} endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      <VoiceControls threads={threads.map(value => value.id === "named" ? { ...value, inventoryState } as NormalizedApplicationThreadSummary : value)} />
    </VoiceProvider>);
    await screen.findByRole("group", { name: "Voice controls" });
    expect(shortcut() !== null).toBe(["active", "parked", "settled"].includes(inventoryState));
  });
  it.each(["idle", "validating", "announcing", "arming", "recognizing", "submitting", "recovering", "speaking", "cancelling", "recordingRecovery"] as const)
    ("hides during %s even if the recording identity remains in the snapshot", async phase => {
      voice.fake.plugin.setConnection.mockResolvedValue({ ...listening({ recognitionThreadId: "long" }), phase });
      navigate(threadPath("named"), { replace: true });
      renderControls();
      await screen.findByRole("group", { name: "Voice controls" });
      expect(shortcut()).toBeNull();
    });
  it("hides without capture, while Off, or while recovery owns the recording", async () => {
    const initial = listening({ recognitionThreadId: "long" });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    navigate(threadPath("named"), { replace: true });
    renderControls(true);
    await screen.findByRole("button", { name: "Target this thread: Release review" });
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 2, active: { ...initial.active!, recording: null } }));
    expect(shortcut()).toBeNull();
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 3, settings: voiceSettings({ audioMode: "off" }) }));
    expect(shortcut()).toBeNull();
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 4, active: null, recordingRecovery: recordingRecovery({ recordingId: "recording" }) }));
    expect(shortcut()).toBeNull();
    expect(screen.getByRole("button", { name: "Discard saved dictation" })).toBeInTheDocument();
  });
  it("reacts to document visibility and ignores a hidden or previous-route tap before React renders", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "long" }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      act(() => {
        visibility.mockReturnValue("hidden");
        fireEvent.click(button);
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(shortcut()).toBeNull();
      expect(voice.fake.plugin.retargetActiveRecognition).not.toHaveBeenCalled();
      act(() => { visibility.mockReturnValue("visible"); document.dispatchEvent(new Event("visibilitychange")); });
      const visible = screen.getByRole("button", { name: "Target this thread: Release review" });
      act(() => { navigate(threadPath("untitled")); fireEvent.click(visible); });
      expect(voice.fake.plugin.retargetActiveRecognition).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Target this thread: Untitled thread" })).toBeInTheDocument();
    } finally { visibility.mockRestore(); }
  });
  it("keeps the slot disabled while retargeting and lets Cancel interrupt without a late reply restoring capture", async () => {
    const initial = { ...listening({ recognitionThreadId: "long" }), actions: { ...listening({}).actions, canSend: true } };
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    let settle!: (value: NativeVoiceState) => void;
    voice.fake.plugin.retargetActiveRecognition.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    voice.fake.plugin.stopCurrentInteraction.mockResolvedValue(ready({ stateRevision: 4 }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Send voice recording" })).toBeDisabled();
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 2, actions: { ...initial.actions, canRetarget: false } }));
    expect(shortcut()).toBe(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveFocus();
    const cancel = screen.getByRole("button", { name: "Cancel voice recording" });
    expect(cancel).toBeEnabled();
    cancel.focus();
    fireEvent.click(cancel);
    await waitFor(() => expect(voice.fake.plugin.stopCurrentInteraction).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "item" }));
    await waitFor(() => expect(shortcut()).toBeNull());
    await act(async () => { settle({ ...initial, stateRevision: 3, active: { ...initial.active!, recognitionThreadId: "named" } }); });
    expect(screen.queryByRole("button", { name: "Send voice recording" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start voice recording" })).toBeEnabled();
  });
  it("reports rejection without hiding a blocked shortcut, then permits a new explicit retry", async () => {
    const initial = listening({ recognitionThreadId: "long" });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    let reject!: (reason: Error) => void;
    voice.fake.plugin.retargetActiveRecognition.mockImplementationOnce(() => new Promise((_resolve, decline) => { reject = decline; }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    button.focus();
    fireEvent.click(button);
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 2, actions: { ...initial.actions, canRetarget: false } }));
    await act(async () => { reject(new Error("That recording has ended.")); });
    expect(shortcut()).toBe(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveFocus();
    expect(within(card()).getByRole("alert")).toHaveTextContent("That recording has ended.");
    expect(lines()[1]).toBe("Listening");
    expect(screen.getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
    act(() => voice.fake.emit("stateChanged", { ...initial, stateRevision: 3 }));
    voice.fake.plugin.retargetActiveRecognition.mockResolvedValue({ ...initial, stateRevision: 4,
      active: { ...initial.active!, recognitionThreadId: "named", recognitionThreadTitle: "Release review" } });
    fireEvent.click(button);
    await waitFor(() => expect(shortcut()).toBeNull());
    expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Keep listening" })).toHaveFocus();
  });
  it("does not steal focus after the user moves away before retarget confirmation", async () => {
    const initial = listening({ recognitionThreadId: "long" });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    let settle!: (value: NativeVoiceState) => void;
    voice.fake.plugin.retargetActiveRecognition.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    button.focus();
    fireEvent.click(button);
    const tile = screen.getByRole("button", { name: "Open voice controls" });
    tile.focus();
    await act(async () => { settle({ ...initial, stateRevision: 2,
      active: { ...initial.active!, recognitionThreadId: "named", recognitionThreadTitle: "Release review" } }); });
    expect(shortcut()).toBeNull();
    expect(tile).toHaveFocus();
  });
  it.each(["route", "connection", "recording", "phase", "off"] as const)("does not move shortcut focus on %s interruption", async change => {
    const initial = listening({ recognitionThreadId: "long" });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    let settle!: (value: NativeVoiceState) => void;
    voice.fake.plugin.retargetActiveRecognition.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    navigate(threadPath("named"), { replace: true });
    renderControls(true);
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    const keep = screen.getByRole("button", { name: "Keep listening" });
    button.focus();
    fireEvent.click(button);
    act(() => {
      if (change === "route") navigate(threadPath("long"));
      else voice.fake.emit("stateChanged", { ...initial, stateRevision: 3,
        connectionGeneration: change === "connection" ? 2 : 1,
        phase: change === "phase" ? "recognizing" : "listening",
        settings: change === "off" ? voiceSettings({ audioMode: "off" }) : initial.settings,
        active: { ...initial.active!, recognitionThreadId: "named", recording: { ...initial.active!.recording!,
          id: change === "recording" ? "new-recording" : "recording" } } });
    });
    expect(shortcut()).toBeNull();
    expect(keep).not.toHaveFocus();
    await act(async () => { settle({ ...initial, stateRevision: 2,
      active: { ...initial.active!, recognitionThreadId: "named", recognitionThreadTitle: "Release review" } }); });
    expect(keep).not.toHaveFocus();
  });
  it.each(["connection", "recording"])("fences a stale rendered tap by its original %s identity", async change => {
    const initial = listening({ recognitionThreadId: "long" });
    const newer = { ...initial, stateRevision: 2, connectionGeneration: change === "connection" ? 2 : 1,
      active: { ...initial.active!, recording: { id: "new-recording", keepListening: false, reconnecting: false } } };
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.retargetActiveRecognition.mockRejectedValue(new Error("The recording changed."));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    act(() => { voice.fake.emit("stateChanged", newer); fireEvent.click(button); });
    await waitFor(() => expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, recordingId: "recording", threadId: "named", threadTitle: "Release review" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The recording changed.");
    expect(lines()[1]).toBe("Listening");
  });
  it.each(["later pointer", "keyboard", "different position"])("swallows a repeat at the removed shortcut but allows a %s picker tap", async kind => {
    const initial = listening({ recognitionThreadId: "long" });
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.retargetActiveRecognition.mockResolvedValue({ ...initial, stateRevision: 2,
      active: { ...initial.active!, recognitionThreadId: "named", recognitionThreadTitle: "Release review" } });
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 40, bottom: 40 } as DOMRect);
    clickAtTime(button, 1000);
    await waitFor(() => expect(shortcut()).toBeNull());
    const picker = screen.getByRole("button", { name: "Change recording thread: Release review" });
    clickAtTime(picker, 1100);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.location.pathname).toBe(threadPath("named"));
    clickAtTime(picker, kind === "later pointer" ? 1510 : 1200, kind === "keyboard" ? 0 : 1, kind === "different position" ? 50 : 20);
    expect(await screen.findByRole("dialog", { name: "Choose target thread" })).toBeInTheDocument();
    expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledOnce();
  });
  it("does not turn a rapid retarget repeat into idle target release when capture ends before acknowledgement", async () => {
    const idle = ready({ stateRevision: 2, retainedVoiceTarget: { threadId: "long", threadTitle: longTitle, revision: 7 },
      actions: voiceActions({ canStart: true, canReleaseRetainedTarget: true }) });
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "long" }));
    voice.fake.plugin.retargetActiveRecognition.mockResolvedValue(idle);
    voice.fake.plugin.releaseRetainedVoiceTarget.mockResolvedValue(ready({ stateRevision: 3 }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const button = await screen.findByRole("button", { name: "Target this thread: Release review" });
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 40, bottom: 40 } as DOMRect);
    clickAtTime(button, 1000);
    await waitFor(() => expect(button).not.toBeInTheDocument());
    const next = screen.getByRole("button", { name: "Target this thread: Release review" });
    await waitFor(() => expect(next).toBeEnabled());
    clickAtTime(next, 1100);
    expect(voice.fake.plugin.releaseRetainedVoiceTarget).not.toHaveBeenCalled();
    clickAtTime(next, 1600);
    await waitFor(() => expect(voice.fake.plugin.releaseRetainedVoiceTarget).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRetainedRevision: 7 }));
  });
});

describe("Keep listening and saved dictation", () => {
  const capture = (keepListening = false, reconnecting = false) => {
    const state = listening({ recognitionThreadId: "named", recognitionThreadTitle: "Release review",
      recording: { id: "recording", keepListening, reconnecting } });
    return { ...state, actions: { ...state.actions, canSend: true } };
  };
  it.each([false, true])("sends the current recording with Keep listening=%s", async keepListening => {
    const initial = capture(keepListening);
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.sendRecording.mockResolvedValue({ ...initial, phase: "recognizing", stateRevision: 2,
      actions: voiceActions({ canStop: true }) });
    renderControls();
    const send = await screen.findByRole("button", { name: "Send voice recording" });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(voice.fake.plugin.sendRecording).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, recordingId: "recording" }));
    expect(send).toBeDisabled();
    expect(voice.fake.plugin.setKeepListening).not.toHaveBeenCalled();
  });
  it("adopts the current recording only after native confirms, keeps infinity separate from Send, and sends its identity", async () => {
    const initial = capture();
    let adopt!: (state: NativeVoiceState) => void;
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    voice.fake.plugin.setKeepListening.mockImplementationOnce(() => new Promise(resolve => { adopt = resolve; }));
    voice.fake.plugin.sendRecording.mockResolvedValue(ready({ stateRevision: 3, phase: "recognizing", active: item({
      recognitionThreadId: "named", recording: { id: "recording", keepListening: true, reconnecting: false } }), actions: voiceActions({ canStop: true }) }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const keep = await screen.findByRole("button", { name: "Keep listening" });
    expect(keep).toHaveAttribute("aria-pressed", "false");
    expect(keep).toHaveAttribute("title", "Keep listening");
    expect(within(card()).getByRole("button", { name: "Change recording thread: Release review" })).toHaveClass("voice-card-target");
    expect(within(card()).getByRole("button", { name: "Send voice recording" })).toBeEnabled();
    expect(within(card()).getByRole("button", { name: "Cancel voice recording" }).querySelector("svg.lucide-x")).not.toBeNull();
    keep.focus();
    fireEvent.click(keep);
    expect(voice.fake.plugin.setKeepListening).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: "recording", enabled: true });
    expect(keep).toHaveAttribute("aria-pressed", "false");
    expect(keep).toHaveAttribute("aria-disabled", "true");
    expect(keep).toHaveFocus();
    expect(within(card()).getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
    fireEvent.click(keep);
    expect(voice.fake.plugin.setKeepListening).toHaveBeenCalledTimes(1);
    await act(async () => { adopt({ ...capture(true), stateRevision: 2 }); });
    expect(keep).toHaveAttribute("aria-pressed", "true");
    expect(keep).toHaveFocus();
    expect(buttons()).toEqual(["Open voice controls", "Change recording thread: Release review", "Keep listening", "Cancel voice recording", "Send voice recording"]);
    expect(lines()).toEqual(["Release review", "Listening"]);
    fireEvent.click(within(card()).getByRole("button", { name: "Send voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.sendRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: "recording" }));
    expect(within(card()).getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-disabled", "true");
    expect(within(card()).getByRole("button", { name: "Send voice recording" })).toBeDisabled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it("switches Keep listening off for the same recording and starts the next recording unselected", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(capture(true));
    voice.fake.plugin.setKeepListening.mockResolvedValue({ ...capture(), stateRevision: 2 });
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Keep listening" }));
    await waitFor(() => expect(voice.fake.plugin.setKeepListening).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: "recording", enabled: false }));
    expect(screen.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Send voice recording" })).toBeEnabled();
    act(() => voice.fake.emit("stateChanged", { ...capture(true), stateRevision: 3 }));
    act(() => voice.fake.emit("stateChanged", { ...listening({ recognitionThreadId: "long",
      recording: { id: "next-recording", keepListening: false, reconnecting: false } }), stateRevision: 4 }));
    expect(screen.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Send voice recording" })).toBeDisabled();
    expect(voice.fake.plugin.updateSettings).not.toHaveBeenCalled();
  });
  it("keeps ordinary Stop during a live held Send admission, preserving any resulting saved dictation", async () => {
    const initial = capture(true);
    voice.fake.plugin.setConnection.mockResolvedValue(initial);
    const submitting = ready({ stateRevision: 2, phase: "submitting", active: initial.active,
      actions: voiceActions({ canStop: true }), recordingRecovery: null });
    voice.fake.plugin.sendRecording.mockResolvedValue(submitting);
    const saved = recordingRecovery({ recordingId: "recording", stage: "admitting", hasUnrecognizedAudio: false,
      canRetryRecognition: false, admission: { mutationId: "original-input", status: "uncertain", cancelled: true } });
    voice.fake.plugin.stopCurrentInteraction.mockResolvedValue(ready({ stateRevision: 3, phase: "recordingRecovery",
      actions: voiceActions(), recordingRecovery: saved }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Send voice recording" }));
    const stop = await screen.findByRole("button", { name: "Stop voice interaction" });
    expect(lines()).toEqual(["Release review", "Sending…"]);
    expect(buttons()).toEqual(["Open voice controls", "Keep listening", "Stop voice interaction", "Send voice recording"]);
    expect(card()).not.toHaveAttribute("data-saved");
    fireEvent.click(stop);
    await waitFor(() => expect(voice.fake.plugin.stopCurrentInteraction).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, interactionId: "item" }));
    await waitFor(() => expect(lines()).toEqual(["Saved dictation · Release review", "Stopped; checking delivery"]));
    expect(screen.getByRole("button", { name: "Discard saved dictation" })).not.toHaveAttribute("aria-disabled");
    expect(voice.fake.plugin.discardRecording).not.toHaveBeenCalled();
  });
  it.each(["input", "speak"] as const)("keeps Listening and Send during a transient outage in %s mode without replacing them with recovery", async audioMode => {
    const state = { ...capture(true, true), settings: voiceSettings({ audioMode }) };
    voice.fake.plugin.setConnection.mockResolvedValue(state);
    renderControls();
    await screen.findByRole("button", { name: "Keep listening" });
    expect(lines()).toEqual(["Release review", "Listening · Reconnecting"]);
    expect(card().querySelector(".voice-card-reconnecting")).toHaveTextContent("Reconnecting");
    expect(screen.getByRole("button", { name: "Send voice recording" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Retry saved dictation" })).toBeNull();
    expect(card()).not.toHaveTextContent(/segment|elapsed|\d+:\d+/iu);
    act(() => voice.fake.emit("stateChanged", { ...state, stateRevision: 2, active: { ...state.active!, recording: { ...state.active!.recording!, reconnecting: false } } }));
    expect(lines()).toEqual(["Release review", "Listening"]);
    expect(screen.getByRole("button", { name: "Keep listening" })).toHaveAttribute("aria-pressed", "true");
  });
  it("dismisses a recording picker when a newer recording or connection replaces it", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(capture());
    voice.fake.plugin.retargetActiveRecognition.mockRejectedValue(new Error("That recording has ended."));
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Change recording thread: Release review" }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    const next = { ...listening({ recognitionThreadId: "named", recording: { id: "new-recording", keepListening: false, reconnecting: false } }), connectionGeneration: 2 };
    act(() => voice.fake.emit("stateChanged", next));
    expect(picker).not.toBeInTheDocument();
    expect(voice.fake.plugin.retargetActiveRecognition).not.toHaveBeenCalled();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Change recording thread: Release review" })).toBeInTheDocument();
  });
  it("lets Cancel stop capture while Keep listening awaits durable acknowledgement", async () => {
    let failAdoption!: (error: Error) => void;
    voice.fake.plugin.setConnection.mockResolvedValue(capture());
    voice.fake.plugin.setKeepListening.mockImplementationOnce(() => new Promise((_resolve, reject) => { failAdoption = reject; }));
    voice.fake.plugin.stopCurrentInteraction.mockResolvedValue(ready({ stateRevision: 3 }));
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Keep listening" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel voice recording" }));
    await waitFor(() => expect(voice.fake.plugin.stopCurrentInteraction).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "item" }));
    expect(await screen.findByRole("button", { name: "Start voice recording" })).toBeDisabled();
    await act(async () => { failAdoption(new Error("That recording has ended.")); });
    expect(screen.getByRole("button", { name: "Start voice recording" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(voice.fake.plugin.sendRecording).not.toHaveBeenCalled();
  });
  it("keeps saved dictation in the same toolbar while Off and after remount, with native recovery eligibility", async () => {
    const saved = recordingRecovery({ canRetryRecognition: false, captureIncomplete: true, reason: "Voice was turned off." });
    const state = voiceSnapshot({ recordingRecovery: saved });
    voice.fake.plugin.setConnection.mockResolvedValue(state);
    const view = renderControls(false);
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Saved dictation · Release review", "Voice was turned off."]);
    expect(card().querySelector(".voice-card-sub")).toHaveAttribute("title", "Voice was turned off.");
    expect(card()).not.toHaveAttribute("data-off");
    expect(screen.getByRole("button", { name: "Retry saved dictation" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Discard saved dictation" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Start voice recording" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel voice recording" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open voice controls" }));
    const sheet = await screen.findByRole("dialog", { name: "Voice" });
    expect(sheet).toHaveTextContent("Needs transcription");
    expect(within(sheet).getByRole("button", { name: "Retry recognition" })).toHaveAttribute("aria-disabled", "true");
    expect(within(sheet).queryByRole("button", { name: /restore|composer/iu })).toBeNull();
    view.unmount();
    renderControls(false);
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()[0]).toBe("Saved dictation · Release review");
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.retryRecordingRecognition).not.toHaveBeenCalled();
  });
  it("retries saved audio with its revision, then offers Send separately when recognition completes", async () => {
    const saved = recordingRecovery({ revision: 7 });
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ phase: "recordingRecovery", actions: voiceActions(), recordingRecovery: saved }));
    const recognizing = ready({ stateRevision: 2, phase: "recognizing", actions: voiceActions(),
      active: item({ recording: { id: saved.recordingId, keepListening: false, reconnecting: false } }),
      recordingRecovery: { ...saved, revision: 8, stage: "recognizing", canRetryRecognition: false, canDiscard: true } });
    voice.fake.plugin.retryRecordingRecognition.mockResolvedValue(recognizing);
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Retry saved dictation" }));
    await waitFor(() => expect(voice.fake.plugin.retryRecordingRecognition).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: "saved-recording", expectedRecoveryRevision: 7 }));
    await waitFor(() => expect(lines()).toEqual(["Saved dictation · Release review", "Transcribing…"]));
    expect(screen.queryByRole("button", { name: "Cancel voice recording" })).toBeNull();
    expect(screen.getByRole("button", { name: "Discard saved dictation" })).not.toHaveAttribute("aria-disabled");
    expect(voice.fake.plugin.sendRecoveredRecording).not.toHaveBeenCalled();
    const complete = voiceSnapshot({ stateRevision: 3, recordingRecovery: { ...saved, revision: 9, stage: "ready", hasUnrecognizedAudio: false, canRetryRecognition: false, canSend: true } });
    act(() => voice.fake.emit("stateChanged", complete));
    expect(lines()).toEqual(["Ready to send · Release review", "Not sent"]);
    expect(buttons()).toEqual(["Open voice controls", "Open thread: Release review", "Retry saved dictation", "Discard saved dictation", "Send saved dictation"]);
    voice.fake.plugin.sendRecoveredRecording.mockResolvedValue(voiceSnapshot({ stateRevision: 4 }));
    fireEvent.click(screen.getByRole("button", { name: "Send saved dictation" }));
    await waitFor(() => expect(voice.fake.plugin.sendRecoveredRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: "saved-recording", expectedRecoveryRevision: 9 }));
    expect(screen.queryByRole("group", { name: "Voice controls" })).toBeNull();
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();
    expect(voice.fake.plugin.resumeInput).not.toHaveBeenCalled();
  });
  it("keeps an older saved dictation accessible during new capture and explains its Keep listening restriction", async () => {
    const saved = recordingRecovery({ stage: "ready", hasUnrecognizedAudio: false, canRetryRecognition: false, canSend: true,
      admission: { mutationId: "original-input", status: "uncertain", cancelled: false } });
    const state = { ...capture(), recordingRecovery: saved,
      actions: { ...capture().actions, canSetKeepListening: false, keepListeningBlockedReason: "saved_recording_pending" as const } };
    voice.fake.plugin.setConnection.mockResolvedValue(state);
    renderControls();
    const keep = await screen.findByRole("button", { name: "Keep listening" });
    expect(keep).toHaveAttribute("aria-disabled", "true");
    expect(keep).toHaveAccessibleDescription("Resolve saved dictation first");
    expect(keep).toHaveAttribute("title", "Resolve saved dictation first");
    fireEvent.click(keep);
    expect(voice.fake.plugin.setKeepListening).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Saved dictation" }));
    const sheet = await screen.findByRole("dialog", { name: "Voice" });
    expect(sheet).toHaveTextContent("Resolve saved dictation first to enable Keep listening for the current recording.");
    voice.fake.plugin.discardRecording.mockResolvedValue({ ...capture(), stateRevision: 2 });
    fireEvent.click(within(sheet).getByRole("button", { name: "Discard" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Discard saved dictation?" })).getByRole("button", { name: "Discard dictation" }));
    await waitFor(() => expect(voice.fake.plugin.discardRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, recordingId: "saved-recording", expectedRecoveryRevision: 1 }));
    expect(voice.fake.plugin.stopCurrentInteraction).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "Keep listening" })).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
  });
  it("sends interrupted saved text directly from the toolbar on an explicit Send", async () => {
    const saved = recordingRecovery({ stage: "ready", revision: 6, captureIncomplete: true, hasUnrecognizedAudio: false,
      canRetryRecognition: false, canSend: true });
    const native = voiceSnapshot({ recordingRecovery: saved });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.sendRecoveredRecording.mockResolvedValue({ ...native, stateRevision: 2,
      recordingRecovery: { ...saved, revision: 7, stage: "admitting", canSend: false } });
    renderControls(false);
    const toolbarSend = await screen.findByRole("button", { name: "Send saved dictation" });
    expect(lines()).toEqual(["Ready to send · Release review", "Recording interrupted"]);
    expect(toolbarSend).not.toHaveAttribute("aria-haspopup");
    fireEvent.click(toolbarSend);
    expect(screen.queryByRole("dialog", { name: "Voice" })).toBeNull();
    await waitFor(() => expect(voice.fake.plugin.sendRecoveredRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      recordingId: saved.recordingId, expectedRecoveryRevision: 6 }));
  });
  it.each(["retry", "send"] as const)("allows explicit Discard during recovered %s without an ordinary Stop or Cancel delete path", async operation => {
    const retry = operation === "retry";
    const saved = recordingRecovery({ stage: retry ? "interrupted" : "ready", revision: 2, hasUnrecognizedAudio: retry,
      canRetryRecognition: retry, canSend: !retry });
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot({ recordingRecovery: saved }));
    const working = voiceSnapshot({ stateRevision: 2, phase: retry ? "recognizing" : "submitting", active: item({
      recording: { id: saved.recordingId, keepListening: false, reconnecting: false } }),
      actions: voiceActions(), recordingRecovery: { ...saved, revision: 3, stage: retry ? "recognizing" : "admitting",
        canRetryRecognition: false, canSend: false, canDiscard: true } });
    voice.fake.plugin[retry ? "retryRecordingRecognition" : "sendRecoveredRecording"].mockResolvedValue(working);
    voice.fake.plugin.discardRecording.mockResolvedValue(voiceSnapshot({ stateRevision: 3 }));
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: retry ? "Retry saved dictation" : "Send saved dictation" }));
    await waitFor(() => expect(lines()).toEqual(["Saved dictation · Release review", retry ? "Transcribing…" : "Sending…"]));
    expect(screen.queryByRole("button", { name: /Stop voice interaction|Cancel voice recording/ })).toBeNull();
    const discard = screen.getByRole("button", { name: "Discard saved dictation" });
    expect(discard).not.toHaveAttribute("aria-disabled");
    fireEvent.click(discard);
    const confirm = await screen.findByRole("dialog", { name: "Discard saved dictation?" });
    expect(confirm).toHaveTextContent(retry
      ? "Part of this recording hasn't been transcribed. Discarding deletes its audio for good."
      : "Discarding deletes this saved dictation from this device.");
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard dictation" }));
    await waitFor(() => expect(voice.fake.plugin.discardRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      recordingId: saved.recordingId, expectedRecoveryRevision: 3 }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Voice controls" })).toBeNull());
    expect(voice.fake.plugin.stopCurrentInteraction).not.toHaveBeenCalled();
  });
  it("asks before the card discards a saved dictation and keeps it on Cancel or failure", async () => {
    const saved = recordingRecovery({ revision: 4 });
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot({ recordingRecovery: saved }));
    renderControls();
    const discard = await screen.findByRole("button", { name: "Discard saved dictation" });
    expect(discard).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(discard);
    let confirm = await screen.findByRole("dialog", { name: "Discard saved dictation?" });
    expect(confirm).toHaveTextContent("Part of this recording hasn't been transcribed. Discarding deletes its audio for good.");
    expect(within(confirm).getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard saved dictation?" })).toBeNull());
    expect(voice.fake.plugin.discardRecording).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Voice controls" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Discard saved dictation" }));
    confirm = await screen.findByRole("dialog", { name: "Discard saved dictation?" });
    act(() => voice.fake.emit("stateChanged", voiceSnapshot({ stateRevision: 2, recordingRecovery: { ...saved, revision: 5 } })));
    voice.fake.plugin.discardRecording.mockRejectedValueOnce(new Error("Saved dictation changed."));
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard dictation" }));
    expect(await within(confirm).findByText("Saved dictation changed.")).toBeInTheDocument();
    expect(voice.fake.plugin.discardRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      recordingId: saved.recordingId, expectedRecoveryRevision: 5 });
    act(() => voice.fake.emit("stateChanged", voiceSnapshot({ stateRevision: 3 })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard saved dictation?" })).toBeNull());
  });
  it("does not invent a navigation target for an unavailable saved recording", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot({ recordingRecovery: recordingRecovery({ stage: "unavailable",
      threadId: null, threadTitle: null, hasUnrecognizedAudio: false, canRetryRecognition: false }) }));
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(lines()).toEqual(["Saved dictation · Unknown thread", "Saved dictation unavailable"]);
    expect(screen.queryByRole("button", { name: /^Open thread:/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Discard saved dictation" })).toBeInTheDocument();
  });
  it("shows storage failure with explicit reconnect instead of a phantom saved-recording spinner while Off", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(voiceSnapshot({ phase: "recordingRecovery", readiness: "storageUnavailable" }));
    renderControls(false);
    const retry = await screen.findByRole("button", { name: "Retry voice connection" });
    expect(card()).not.toHaveTextContent("Saved dictation");
    expect(card().querySelector(".lucide-loader-circle")).toBeNull();
    expect(card()).toHaveTextContent("Needs attention");
    fireEvent.click(retry);
    await waitFor(() => expect(voice.fake.plugin.setConnection).toHaveBeenLastCalledWith({ ...VOICE_CONNECTION, reconnect: true }));
  });
  it("offers Resume and its readiness reason while saved recognition is blocked", async () => {
    const saved = recordingRecovery({ canRetryRecognition: false });
    const native = ready({ phase: "recordingRecovery", ready: false, readiness: "needsResume",
      actions: voiceActions({ canResume: true }), recordingRecovery: saved });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.getState.mockResolvedValue(native);
    voice.fake.plugin.updateSettings.mockResolvedValue({ ...native, stateRevision: 2, settingsRevision: 1, ready: true, readiness: "ready",
      actions: voiceActions(), recordingRecovery: { ...saved, revision: 2, canRetryRecognition: true } });
    renderControls();
    const resume = await screen.findByRole("button", { name: "Resume voice" });
    expect(lines()).toEqual(["Saved dictation · Release review", "Voice needs to resume"]);
    expect(screen.queryByRole("button", { name: "Retry saved dictation" })).toBeNull();
    fireEvent.click(resume);
    await waitFor(() => expect(voice.fake.plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      expectedRevision: 0, patch: { audioMode: "speak" } }));
    await screen.findByRole("button", { name: "Retry saved dictation" });
    expect(voice.fake.plugin.retryRecordingRecognition).not.toHaveBeenCalled();
  });
  it("keeps Listening while visibly reporting a failed recording action", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(capture());
    voice.fake.plugin.retargetActiveRecognition.mockRejectedValue(new Error("The recording target could not be changed."));
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Change recording thread: Release review" }));
    const picker = await screen.findByRole("dialog", { name: "Choose target thread" });
    fireEvent.click(within(picker).getByRole("button", { name: "Untitled thread" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The recording target could not be changed.");
    expect(card().querySelector(".voice-card-title")).toHaveTextContent("The recording target could not be changed.");
    expect(card().querySelector(".voice-card-title")).toHaveAttribute("title", "The recording target could not be changed.");
    expect(lines()[1]).toBe("Listening");
    expect(screen.getByRole("button", { name: "Cancel voice recording" })).toBeEnabled();
  });
});

describe("voice controls card lifecycle", () => {
  it("publishes live composer presence separately from the viewed route and updates it on registration changes", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    navigate(threadPath("named"), { replace: true });
    const tree = (registeredThread?: string, composerReady = true) => <VoiceProvider profileId={VOICE_CONNECTION.profileId}
      endpoint={{ baseUrl: VOICE_CONNECTION.serverOrigin }} identity={VOICE_IDENTITY}>
      {registeredThread && <SubmissionComposerFixture threadId={registeredThread} ready={composerReady} />}
      <VoiceControls threads={threads} />
    </VoiceProvider>;
    const view = render(tree("named", false));
    // A visible composer still determines native voice intent while its draft
    // loads. Readiness controls live adoption independently of this presence.
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: "named", composerAvailable: true })));
    view.rerender(tree("named", true));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: "named", composerAvailable: true })));
    view.rerender(tree("other-thread"));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: "named", composerAvailable: false })));
    view.rerender(tree("named"));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: "named", composerAvailable: true })));
    view.rerender(tree());
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: "named", composerAvailable: false })));
  });
  it("restores the current foreground after Resume without a visibility event and bounds retries while the Activity is paused", async () => {
    let native = ready({ settings: voiceSettings({ audioMode: "speak", voiceThreadId: "untitled", pinDefaultVoiceThread: false }) });
    let activityVisible = true;
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.getState.mockImplementation(async () => native);
    vi.mocked(voice.fake.asPlugin.setForegroundContext).mockImplementation(async context => {
      if (activityVisible) {
        native = { ...native, stateRevision: native.stateRevision + 1,
          foreground: { visible: context.visible, threadId: context.threadId ?? null, threadTitle: context.threadTitle ?? null, composerAvailable: false } };
        voice.fake.emit("stateChanged", native);
      }
      return native;
    });
    vi.mocked(voice.fake.asPlugin.updateSettings).mockImplementation(async ({ patch }) => {
      // The explicit user action reconciles Android visibility, but native still has no foreground thread.
      activityVisible = true;
      native = { ...native, stateRevision: native.stateRevision + 1, settingsRevision: native.settingsRevision + 1,
        settings: { ...native.settings, ...patch }, phase: "starting", readiness: "starting", actions: { ...idleActions, canStart: false } };
      return native;
    });
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await waitFor(() => expect(native.foreground).toEqual({ visible: true, threadId: "named", threadTitle: "Release review", composerAvailable: false }));
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(1);
    expect(document.visibilityState).toBe("visible");

    // Android clears its context while the WebView still reports visible. The bounded retry is rejected.
    activityVisible = false;
    native = { ...native, stateRevision: native.stateRevision + 1, phase: "off", ready: false, readiness: "needsResume",
      foreground: { visible: false, threadId: null, threadTitle: null, composerAvailable: false }, actions: { ...idleActions, canStart: false, canResume: true } };
    act(() => voice.fake.emit("stateChanged", native));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(2));
    for (let index = 0; index < 3; index++) {
      native = { ...native, stateRevision: native.stateRevision + 1 };
      act(() => voice.fake.emit("stateChanged", native));
    }
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(2);
    expect(native.foreground.visible).toBe(false);

    // Recovery uses the newest route, even if it changed while Android rejected foreground updates.
    act(() => navigate(threadPath("long")));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(3));
    expect(native.foreground.threadId).toBeNull();
    fireEvent.click(within(card()).getByRole("button", { name: "Resume voice" }));
    await waitFor(() => expect(native.foreground).toEqual({ visible: true, threadId: "long", threadTitle: "L".repeat(512), composerAvailable: false }));
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(4);
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 1, visible: true,
      threadId: "long", threadTitle: "L".repeat(512), composerMode: "steer", composerAvailable: false });
    // This is the foreground contract native headset/notification Start uses when the recording pin is off.
    expect(native.settings.pinDefaultVoiceThread).toBe(false);
    expect(native.settings.voiceThreadId).toBe("untitled");
    expect(voice.fake.plugin.startManualListen).not.toHaveBeenCalled();

    native = { ...native, stateRevision: native.stateRevision + 1, phase: "idle", ready: true, readiness: "ready", actions: idleActions };
    act(() => voice.fake.emit("stateChanged", native));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(5));
    native = { ...native, connectionGeneration: 2, stateRevision: 1, foreground: { visible: false, threadId: null, threadTitle: null, composerAvailable: false } };
    act(() => voice.fake.emit("stateChanged", native));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(6));
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 2, visible: true,
      threadId: "long", threadTitle: "L".repeat(512), composerMode: "steer", composerAvailable: false });
  });
  it("restores the visible thread on Android resume without a WebView visibility change", async () => {
    const native = ready({ settings: voiceSettings({ audioMode: "input", autoListen: true }) });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    navigate(threadPath("named"), { replace: true });
    renderControls();
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(1));
    const resume = app.addListener.mock.calls.findLast(([name]) => name === "resume")![1];
    act(() => voice.fake.emit("stateChanged", { ...native, stateRevision: native.stateRevision + 1,
      foreground: { visible: false, threadId: null, threadTitle: null, composerAvailable: false } }));
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(1);
    act(() => resume());
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(2);
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true, threadId: "named" }));
  });
  it("resends foreground after a successful mode write even when native readiness stays unchanged", async () => {
    const native = ready({ foreground: { visible: false, threadId: null, threadTitle: null, composerAvailable: false } });
    voice.fake.plugin.setConnection.mockResolvedValue(native);
    voice.fake.plugin.getState.mockResolvedValue(native);
    voice.fake.plugin.updateSettings.mockResolvedValue({ ...native, stateRevision: 2, settingsRevision: 1,
      settings: { ...native.settings, audioMode: "input" } });
    navigate(threadPath("named"), { replace: true });
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Open voice controls" }));
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(1);
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Voice" })).getByRole("radio", { name: "Input" }));
    await waitFor(() => expect(voice.fake.plugin.setForegroundContext).toHaveBeenCalledTimes(2));
    expect(voice.fake.plugin.setForegroundContext).toHaveBeenLastCalledWith({ expectedConnectionGeneration: 1, visible: true,
      threadId: "named", threadTitle: "Release review", composerMode: "steer", composerAvailable: false });
  });
  it("does not reopen the sheet or the picker by itself after voice reconnects", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready());
    renderControls();
    fireEvent.click(await screen.findByRole("button", { name: "Open voice controls" }));
    const sheet = await screen.findByRole("dialog", { name: "Voice" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Default thread" }));
    await screen.findByRole("dialog", { name: "Default thread" });
    act(() => voice.fake.emit("stateChanged", disconnectedVoiceSnapshot(2)));
    expect(screen.queryByRole("group", { name: "Voice controls" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => voice.fake.emit("stateChanged", ready({ connectionGeneration: 2 })));
    expect(card()).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Without a visible or saved thread the Mic opens the picker.
    fireEvent.click(within(card()).getByRole("button", { name: "Start voice recording" }));
    await screen.findByRole("list", { name: "Threads" });
    act(() => voice.fake.emit("stateChanged", disconnectedVoiceSnapshot(3)));
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => voice.fake.emit("stateChanged", ready({ connectionGeneration: 3 })));
    expect(card()).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("keeps focus on the separate chevron while retargeting without moving the viewed thread", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(listening({ recognitionThreadId: "named", recognitionThreadTitle: "Release review" }));
    let settle: (state: NativeVoiceState) => void = () => undefined;
    voice.fake.plugin.retargetActiveRecognition.mockImplementation(() => new Promise(resolve => { settle = resolve; }));
    navigate(threadPath("named"), { replace: true });
    renderControls();
    const chip = await screen.findByRole("button", { name: "Change recording thread: Release review" });
    chip.focus();
    fireEvent.click(chip);
    fireEvent.click(within(await screen.findByRole("list", { name: "Threads" })).getByRole("button", { name: "Untitled thread" }));
    await waitFor(() => expect(voice.fake.plugin.retargetActiveRecognition).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Threads" })).toBeNull());
    expect(chip).toHaveAttribute("aria-disabled", "true");
    expect(chip).toHaveFocus();
    // A pending retarget does not open a second picker.
    fireEvent.click(chip);
    expect(screen.queryByRole("list", { name: "Threads" })).toBeNull();
    expect(card()).toHaveAttribute("data-voice-thread-matches-route");
    await act(async () => { settle({ ...listening({ recognitionThreadId: "untitled" }), stateRevision: 2 }); });
    expect(card()).not.toHaveAttribute("data-voice-thread-matches-route");
    expect(lines()).toEqual(["Untitled thread", "Listening"]);
    expect(screen.getByRole("button", { name: "Change recording thread: Untitled thread" })).toBe(chip);
    expect(within(card()).getByRole("status")).toHaveTextContent(/^Untitled thread\. Listening$/u);
    expect(chip).not.toHaveAttribute("aria-disabled");
    expect(chip).toHaveFocus();
    expect(window.location.pathname).toBe(threadPath("named"));
    expect(screen.getByRole("button", { name: "Open thread: Untitled thread" })).toBeInTheDocument();
  });
  it("stays quiet on Settings → Voice, which announces readiness and errors itself", async () => {
    voice.fake.plugin.setConnection.mockResolvedValue(ready({ ready: false, readiness: "starting" }));
    navigate("/settings/voice", { replace: true });
    renderControls();
    await screen.findByRole("group", { name: "Voice controls" });
    expect(within(card()).getByRole("status")).toHaveAttribute("aria-live", "off");
    act(() => voice.fake.emit("runtimeError", { code: "recognition_failed", message: "Recognition failed.", connectionGeneration: 1, ...VOICE_CONNECTION }));
    expect(lines()).toEqual(["Recognition failed.", "Needs attention"]);
    expect(within(card()).queryByRole("alert")).toBeNull();
    expect(within(card()).getByRole("status")).toHaveTextContent(/^Recognition failed\. Needs attention$/);
    act(() => navigate(threadPath("named")));
    expect(within(card()).getByRole("status")).not.toHaveAttribute("aria-live");
    expect(within(card()).getByRole("alert")).toHaveTextContent("Recognition failed.");
  });
});
