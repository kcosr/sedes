// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopVoiceAction, DesktopVoiceCommand } from "../../../electron/desktop-contract.js";
import { isDesktopData } from "../../../electron/desktop-policy.js";
import { normalizedApplicationThreadSummary as thread } from "../../../tests/support/normalized-thread-snapshot.js";
import type { NativeVoiceState } from "../voice/native-voice-plugin.js";
import { fakeVoicePlugin, voiceActions, voiceSettings, voiceSnapshot, VOICE_CONNECTION } from "../voice/native-voice-test-fixture.js";
import { NativeVoiceStore } from "../voice/NativeVoiceStore.js";
import { useNativeVoice } from "../voice/VoiceProvider.js";
import { useDesktopVoice } from "./use-desktop-voice.js";

vi.mock("../voice/VoiceProvider.js", () => ({ useNativeVoice: vi.fn() }));

const main = thread({ id: "main", title: { text: "Main chat" } });
const other = thread({ id: "other", title: { text: "Another chat" } });
const waiting = thread({ id: "waiting", runState: "waiting_for_approval" });
const ready = voiceSnapshot({ phase: "idle", settings: voiceSettings({ audioMode: "speak", voiceThreadId: main.id }),
  actions: voiceActions({ canStart: true }) });
const active = { id: "interaction-1", threadId: main.id, threadTitle: null, recognitionThreadId: other.id,
  recognitionThreadTitle: null, eventKind: "turn.completed", automatic: true, recording: null };
const recording = { id: "recording-1", keepListening: false, reconnecting: false };
const listening = voiceSnapshot({ ...ready, phase: "listening", active: { ...active, recording },
  actions: voiceActions({ canSetKeepListening: true, canSend: true, canStop: true }) });
const speaking = voiceSnapshot({ ...ready, phase: "speaking", active,
  actions: voiceActions({ canRecordDuringPlayback: true, canStop: true, canSkip: true }) });
const realtime = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime", voiceThreadId: main.id }),
  settingsRevision: 5, realtime: { generation: 11, availability: "available" } });
const call = voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime" }),
  realtime: { generation: 12, phase: "active", target: { kind: "thread", threadId: main.id, threadTitle: null },
    timing: { activeMilliseconds: 6000, standbyMilliseconds: 1500, videoMilliseconds: 0 } } });

afterEach(() => {
  cleanup();
  vi.mocked(useNativeVoice).mockReset();
  localStorage.clear();
});

async function setup(initial: NativeVoiceState, inventory = [main, other, waiting]) {
  const { plugin, asPlugin, emit } = fakeVoicePlugin();
  plugin.setConnection.mockResolvedValue(initial);
  const store = new NativeVoiceStore(asPlugin, VOICE_CONNECTION, vi.fn());
  await store.initialize();
  vi.mocked(useNativeVoice).mockReturnValue(store);
  const { result, rerender, unmount } = renderHook(
    ({ threads, visible, connected, scope }) => useDesktopVoice(threads, visible, connected, scope),
    { initialProps: { threads: inventory, visible: main.id, connected: true, scope: "scope-1" } },
  );
  const command = (action: DesktopVoiceAction, targetId?: string): DesktopVoiceCommand => ({
    kind: "voice", action, token: result.current.voice!.token, ...(targetId && { targetId }),
  });
  const execute = (cmd: DesktopVoiceCommand) => act(async () => { await result.current.execute(cmd); });
  const update = (state: NativeVoiceState) => act(() => emit("stateChanged", state));
  const disconnect = () => rerender({ threads: [], visible: main.id, connected: false, scope: "scope-1" });
  return { plugin, store, result, emit, command, execute, update, disconnect, rerender, unmount };
}

describe("desktop voice controls", () => {
  it("hides voice without a native store and when voice is off", async () => {
    vi.mocked(useNativeVoice).mockReturnValue(null);
    const unavailable = renderHook(() => useDesktopVoice([], null, true, "scope-1"));
    expect(unavailable.result.current.voice).toBeNull();
    unavailable.unmount();
    const h = await setup(ready);
    const stale = h.command("record");
    h.update(voiceSnapshot({ stateRevision: 2 }));
    expect(h.result.current.voice).toBeNull();
    await expect(h.result.current.execute(stale)).rejects.toThrow("changed");
    expect(h.plugin.startManualListen).not.toHaveBeenCalled();
  });

  it("chooses without recording, rejects stale or forged destinations and records only on an explicit click", async () => {
    const h = await setup(ready);
    const original = h.command("record");
    expect(h.result.current.voice).toMatchObject({ phase: "idle", title: "Main chat", targetId: main.id,
      actions: ["target", "record"], targets: [{ id: main.id, isDefault: true }, { id: other.id, isDefault: false }] });
    await expect(h.result.current.execute(h.command("target", waiting.id))).rejects.toThrow("changed");
    await expect(h.result.current.execute(h.command("record", other.id))).rejects.toThrow("changed");
    h.plugin.setNextRecordingTarget.mockResolvedValue({ ...ready, stateRevision: 2, idleTargetRevision: 1,
      nextRecordingTarget: { threadId: other.id, threadTitle: null } });
    await h.execute(h.command("target", other.id));
    expect(h.plugin.setNextRecordingTarget).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      desktopWidget: { expectedIdleTargetRevision: 0, expectedSettingsRevision: 0 }, threadId: other.id, threadTitle: "Another chat" });
    expect(h.result.current.voice?.targetId).toBe(other.id);
    await expect(h.result.current.execute(original)).rejects.toThrow("changed");
    expect(h.plugin.startManualListen).not.toHaveBeenCalled();
    await h.execute(h.command("record"));
    expect(h.plugin.startManualListen).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      desktopWidget: { expectedIdleTargetRevision: 1, expectedSettingsRevision: 0 }, threadId: other.id, threadTitle: "Another chat" });
  });

  it("reserves active rows, selection and the default within the bounded picker and excludes unavailable threads", async () => {
    const recent = Array.from({ length: 300 }, (_, i) => thread({ id: "new-" + i, lastActivityAt: "2026-10-20T10:00:00.000Z" }));
    const older = thread({ id: "older", runState: "failed", title: { text: "A".repeat(158) + "🕛B" } });
    const h = await setup({ ...ready, nextRecordingTarget: { threadId: other.id, threadTitle: null } }, [
      older, ...recent, main, other, ...[
        waiting, thread({ id: "question", pendingQuestionCount: 1 }), thread({ id: "unavailable", available: false }),
        thread({ id: "creating", backingState: "creating" }), thread({ id: "archived", inventoryState: "archived" }),
      ].map(item => ({ ...item, lastActivityAt: "2026-12-01T10:00:00.000Z" })),
    ]);
    const view = h.result.current.voice!;
    expect(view.targets).toHaveLength(250);
    expect(view.targets.filter(item => !item.id.startsWith("new-")).map(item => item.id)).toEqual([main.id, older.id, other.id]);
    expect(view.targets.find(item => item.id === older.id)?.title).toBe("A".repeat(158) + "…");
    expect(view.targetId).toBe(other.id);
    expect(isDesktopData({ scope: "example", voice: view, activity: null })).toBe(true);
    h.update({ ...ready, stateRevision: 2, nextRecordingTarget: { threadId: waiting.id, threadTitle: null } });
    expect(h.result.current.voice).toMatchObject({ targetId: null, actions: ["target"] });
  });

  it("keeps the timer through unrelated updates, toggles Keep listening and binds Send to this recording", async () => {
    const h = await setup(listening);
    const oldSend = h.command("send");
    const timer = h.result.current.voice!.startedAt;
    expect(timer).toEqual(expect.any(Number));
    expect(h.result.current.voice).toMatchObject({ phase: "recording", targetId: other.id, title: "Another chat", targets: [] });
    h.update({ ...listening, stateRevision: 2, active: { ...active, recording: { ...recording, speechDetected: true } } });
    expect(h.command("send")).toEqual(oldSend);
    h.plugin.setKeepListening.mockResolvedValue({ ...listening, stateRevision: 3,
      active: { ...active, recording: { ...recording, keepListening: true } } });
    await h.execute(h.command("keep"));
    expect(h.plugin.setKeepListening).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      recordingId: recording.id, enabled: true });
    expect(h.result.current.voice).toMatchObject({ keepListening: true, status: "Holding", startedAt: timer });
    await expect(h.result.current.execute(oldSend)).rejects.toThrow("changed");
    await h.execute(h.command("send"));
    expect(h.plugin.sendRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      desktopWidget: { expectedThreadId: other.id }, recordingId: recording.id });
  });

  it("keeps cancellation visible while disconnected and never forwards native identifiers, titles, credentials or errors", async () => {
    const h = await setup(listening);
    const send = h.command("send");
    const timer = h.result.current.voice!.startedAt;
    act(() => h.emit("runtimeError", { ...VOICE_CONNECTION, connectionGeneration: 1, code: "example", message: "private endpoint" }));
    h.disconnect();
    const view = h.result.current.voice!;
    expect(view).toMatchObject({ phase: "recording", startedAt: timer, targetId: null, targets: [], actions: ["cancel"] });
    for (const secret of [active.id, recording.id, main.title.text, other.title.text, "private endpoint", VOICE_CONNECTION.identity,
      VOICE_CONNECTION.serverOrigin, listening.clientConnectionToken!]) expect(JSON.stringify(view)).not.toContain(secret);
    await expect(h.result.current.execute(send)).rejects.toThrow("changed");
    await expect(h.result.current.execute(h.command("send"))).rejects.toThrow("changed");
    await h.execute(h.command("cancel"));
    expect(h.plugin.stopCurrentInteraction).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: active.id });
  });

  it.each(["skip", "stop", "interrupt"] as const)("routes %s only to the speaking interaction", async action => {
    const h = await setup(speaking);
    expect(h.result.current.voice).toMatchObject({ phase: "speaking", targetId: main.id, title: "Main chat", targets: [] });
    const stale = h.command(action);
    h.update({ ...speaking, stateRevision: 2, active: { ...active, id: "interaction-2" } });
    await expect(h.result.current.execute(stale)).rejects.toThrow("changed");
    await h.execute(h.command(action));
    const method = { skip: h.plugin.skipCurrentPlayback, stop: h.plugin.stopPlayback, interrupt: h.plugin.recordDuringPlayback }[action];
    expect(method).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, interactionId: "interaction-2",
      ...(action === "interrupt" && { desktopWidget: { expectedThreadId: main.id } }) });
  });

  it.each(["start-gpt", "start-thread"] as const)("binds %s to the current idle call and preserves the grant while starting", async action => {
    const h = await setup(realtime);
    const cmd = h.command(action);
    expect(h.result.current.voice).toMatchObject({ phase: "idle", title: "Main chat", targetId: main.id,
      status: "Ready · Realtime", targets: [], actions: ["start-gpt", "start-thread"] });
    await expect(h.result.current.execute(h.command(action, other.id))).rejects.toThrow("changed");
    let connect!: (state: NativeVoiceState) => void;
    h.plugin.startRealtimeCall.mockReturnValue(new Promise(resolve => { connect = resolve; }));
    let starting!: Promise<void>;
    act(() => { starting = h.result.current.execute(cmd); });
    expect(h.result.current.voice).toMatchObject({ phase: "busy", status: "Starting call…", token: cmd.token,
      actions: ["start-gpt", "start-thread"] });
    await expect(h.result.current.execute(cmd)).rejects.toThrow("changed");
    expect(h.plugin.startRealtimeCall).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, expectedSettingsRevision: 5, target: action === "start-thread" ? "thread" : "responses",
      desktopWidget: { scope: "scope-1", token: cmd.token, isCurrent: expect.any(Function), expectedRealtimeGeneration: 11,
        expectedThreadId: action === "start-thread" ? main.id : null },
    });
    await act(async () => { connect(call); await starting; });
    expect(h.result.current.voice).toMatchObject({ phase: "call", actions: ["mute", "end"] });
    await expect(h.result.current.execute(cmd)).rejects.toThrow("changed");
  });

  it("revokes an outstanding call grant if the same thread ID now names another target", async () => {
    const h = await setup(realtime);
    let resolve!: (state: NativeVoiceState) => void;
    h.plugin.startRealtimeCall.mockReturnValue(new Promise(done => { resolve = done; }));
    let starting!: Promise<void>;
    act(() => { starting = h.result.current.execute(h.command("start-thread")); });
    const grant = h.plugin.startRealtimeCall.mock.calls[0]![0].desktopWidget!;
    h.update({ ...realtime, stateRevision: 2 });
    expect(grant.isCurrent()).toBe(true);
    h.rerender({ threads: [{ ...main, targetId: "replacement" }], visible: main.id, connected: true, scope: "scope-1" });
    expect(grant.isCurrent()).toBe(false);
    await act(async () => { resolve(realtime); await starting; });
  });

  it("mirrors default thread eligibility independently of GPT and never uses the viewed thread as a fallback", async () => {
    const h = await setup(realtime, [other]);
    expect(h.result.current.voice).toMatchObject({ title: "Realtime", targetId: null, actions: ["start-gpt"] });
    for (const blocked of [{ available: false }, { inventoryState: "archived" }, { backingState: "creating" },
      { backingState: "unbound" }] as const) {
      h.rerender({ threads: [other, { ...main, ...blocked }], visible: other.id, connected: true, scope: "scope-1" });
      expect(h.result.current.voice).toMatchObject({ title: "Realtime", targetId: null, actions: ["start-gpt"] });
      await expect(h.result.current.execute(h.command("start-thread"))).rejects.toThrow("changed");
    }
    h.update({ ...realtime, settings: voiceSettings({ audioMode: "realtime" }) });
    expect(h.result.current.voice).toMatchObject({ status: "No default thread", actions: ["start-gpt"] });
    await h.execute(h.command("start-gpt"));
    expect(h.plugin.startRealtimeCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: "responses" }));
  });

  it("blocks unavailable or remote calls, pending actions and disconnects without disclosing errors or device names", async () => {
    const h = await setup(realtime);
    const cmd = h.command("start-gpt");
    let release!: (state: NativeVoiceState) => void;
    let pending!: Promise<void>;
    act(() => { pending = h.store.run(() => new Promise(resolve => { release = resolve; })); });
    expect(h.result.current.voice?.actions).toEqual([]);
    await expect(h.result.current.execute(cmd)).rejects.toThrow("changed");
    await act(async () => { release(realtime); await pending; });
    for (const state of [
      { ...realtime, clientConnectionToken: null },
      { ...realtime, readiness: "storageUnavailable" as const },
      voiceSnapshot({ ...realtime, realtime: { availability: "unavailable", error: "private endpoint" } }),
      voiceSnapshot({ ...realtime, realtime: { availability: "unknown", error: "private response" } }),
      voiceSnapshot({ ...realtime, realtime: { ...realtime.realtime,
        otherCall: { phase: "active", deviceName: "private name", standby: false } } }),
    ]) {
      h.update(state);
      expect(h.result.current.voice).toMatchObject({ targetId: null, actions: [] });
      expect(JSON.stringify(h.result.current.voice)).not.toContain("private");
      await expect(h.result.current.execute(h.command("start-gpt"))).rejects.toThrow("changed");
    }
    expect(h.result.current.voice?.status).toBe("Call on another device");
    h.update(realtime);
    h.disconnect();
    expect(h.result.current.voice).toMatchObject({ targetId: null, actions: [] });
    expect(h.plugin.startRealtimeCall).not.toHaveBeenCalled();
  });

  it("invalidates call commands across new scopes, same-name replacements, settings and call generations", async () => {
    const h = await setup(realtime);
    let cmd = h.command("start-thread");
    const next = async () => {
      await expect(h.result.current.execute(cmd)).rejects.toThrow("changed");
      cmd = h.command("start-thread");
    };
    const sameName = { ...other, title: main.title };
    h.rerender({ threads: [main, sameName], visible: main.id, connected: true, scope: "scope-2" });
    await next();
    h.rerender({ threads: [{ ...main, targetId: "other-target" }, sameName], visible: main.id, connected: true, scope: "scope-2" });
    await next();
    h.update({ ...realtime, settings: { ...realtime.settings, voiceThreadId: other.id } });
    await next();
    h.update({ ...realtime, settingsRevision: 6 });
    await next();
    h.update({ ...realtime, settingsRevision: 6, realtime: { ...realtime.realtime, generation: 12 } });
    await next();
    expect(h.plugin.startRealtimeCall).not.toHaveBeenCalled();
  });

  it("exposes only controls for an existing local call, retaining mute and end when offline", async () => {
    const h = await setup(voiceSnapshot({ settings: voiceSettings({ audioMode: "realtime" }) }));
    expect(h.result.current.voice?.actions).toEqual([]);
    h.update(call);
    const stale = h.command("end");
    const voice = h.result.current.voice!;
    expect(voice).toMatchObject({ phase: "call", title: "Main chat", actions: ["mute", "end"] });
    expect(voice.startedAt!).toBeLessThanOrEqual(Date.now() - 7500);
    h.update({ ...call, stateRevision: 2, realtime: { ...call.realtime, generation: 13 } });
    await expect(h.result.current.execute(stale)).rejects.toThrow("changed");
    h.disconnect();
    expect(h.result.current.voice).toMatchObject({ targetId: null, targets: [], actions: ["mute", "end"] });
    h.plugin.setRealtimeMuted.mockResolvedValue({ ...call, stateRevision: 3, realtime: { ...call.realtime, generation: 13, muted: true } });
    await h.execute(h.command("mute"));
    expect(h.plugin.setRealtimeMuted).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 13, muted: true });
    expect(h.result.current.voice).toMatchObject({ muted: true, actions: ["end"] });
    await h.execute(h.command("end"));
    expect(h.plugin.endRealtimeCall).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRealtimeGeneration: 13 });
    expect(h.plugin.startRealtimeCall).not.toHaveBeenCalled();
  });

  it("accepts Send across an audio update before React commits but rejects a concurrent retarget", async () => {
    const h = await setup(listening);
    const send = h.command("send");
    await act(async () => {
      h.emit("stateChanged", { ...listening, stateRevision: 2, active: { ...active, recording: { ...recording, speechDetected: true } } });
      await h.result.current.execute(send);
    });
    expect(h.plugin.sendRecording).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      desktopWidget: { expectedThreadId: other.id }, recordingId: recording.id });
    await act(async () => {
      h.emit("stateChanged", { ...listening, stateRevision: 3, active: { ...listening.active!, recognitionThreadId: main.id } });
      await expect(h.result.current.execute(send)).rejects.toThrow("changed");
    });
    expect(h.plugin.sendRecording).toHaveBeenCalledOnce();
  });

  it("keeps Record reply valid when a later notification makes Skip available", async () => {
    const initial = { ...speaking, settings: { ...speaking.settings, autoListen: false } };
    const h = await setup(initial);
    const reply = h.command("interrupt");
    expect(h.result.current.voice?.actions).not.toContain("skip");
    h.update({ ...initial, stateRevision: 2, queue: { ...initial.queue, count: 1 } });
    expect(h.result.current.voice?.actions).toContain("skip");
    await h.execute(reply);
    expect(h.plugin.recordDuringPlayback).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1,
      desktopWidget: { expectedThreadId: main.id }, interactionId: active.id });
  });

  it("rejects commands across retarget, replacement recording, connection change, and disposal", async () => {
    const h = await setup(listening);
    let cmd = h.command("send");
    for (const state of [
      { ...listening, stateRevision: 2, active: { ...listening.active!, recognitionThreadId: main.id } },
      { ...listening, stateRevision: 3, active: { ...listening.active!, recording: { ...recording, id: "recording-2" } } },
      { ...listening, connectionGeneration: 2 },
    ]) {
      h.update(state);
      await expect(h.result.current.execute(cmd)).rejects.toThrow("changed");
      cmd = h.command("send");
    }
    h.store.dispose();
    await expect(h.result.current.execute(cmd)).rejects.toThrow("changed");
    h.unmount();
    await expect(h.result.current.execute(cmd)).rejects.toThrow("changed");
    expect(h.plugin.sendRecording).not.toHaveBeenCalled();
  });
});
