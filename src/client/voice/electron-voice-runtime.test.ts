import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultNotificationDelivery } from "../../shared/protocol/notification.js";
import type { ClientCommand, RegisteredClient } from "../../shared/protocol/client-controls.js";
import type { ThreadInputContext } from "../../shared/protocol/thread-input.js";
import { ElectronVoiceRuntime, type ElectronVoiceRuntimeDependencies } from "./electron-voice-runtime.js";
import { nativeVoiceStateSchema, type NativeVoiceComposerHandoff } from "./native-voice-plugin.js";
import { nativeVoiceDiagnosticsSchema } from "./native-voice-diagnostics.js";
import type { ElectronVoiceConnectionCallbacks, ElectronVoiceConnectionLike } from "./electron-voice-connection.js";
import type { ElectronVoiceCaptureOptions } from "./electron-voice-audio.js";
import type { electronSpeech, ElectronSpeechAudioChunk, ElectronSpeechBinding, ElectronSpeechCatalog, ElectronSpeechRecognitionError } from "./electron-speech-plugin.js";
import { pcmBase64 } from "./electron-voice-recording.js";

const THREAD = "109ae9ee-a06b-48df-a1e0-8c44bce72471";
const OTHER = "08fd727c-9100-4954-b86c-76a0735c343e";
const CLIENT = "a58d4200-6c56-430c-be89-02925f35e0ef";
const BINDING = { profileId: "desktop", serverOrigin: "https://sedes.test", identity: "a".repeat(64) };
const OPENAI_SETTINGS = { speechProvider: "openai" as const, speechEndpoint: "https://api.openai.com/v1",
  sttModel: "gpt-live-transcribe", ttsModel: "gpt-4o-mini-tts", ttsVoice: "coral", ttsSpeed: 1 };
const REGISTRATION: RegisteredClient = { clientId: CLIENT, connectionToken: "b".repeat(43), resumeToken: "c".repeat(43) };
const policy = () => ({ generation: 1, settings: { enabled: true, silenced: false, revision: 1,
  scriptPath: "", arguments: [], timeoutSeconds: 30, assistantResultPhases: ["final"], recipientThreadId: null, allowRecipientVoice: false, defaultReplyView: "full", delivery: defaultNotificationDelivery() } });
const context = (threadId = THREAD): ThreadInputContext => ({ threadId, threadTitle: `Thread ${threadId}`, authority: "current",
  activityToken: "activity-1", userInputRevision: 1, progressParkRevision: 0, progressMuted: false, runState: null, sourceTurnId: "turn-1", automaticListenEligible: true, manualListenStatus: "ready",
  steer: { availability: "available", target: { kind: "turn", turnId: "turn-1" } } });
const notification = (id: string) => ({ payload: { schemaVersion: 6, notificationId: id, event: "turn.completed", occurredAt: new Date().toISOString(),
  title: "Done", message: "", thread: { id: THREAD, title: "Thread" }, turn: { id: "turn-1", outcome: "completed" }, assistantResult: { final: { text: "The reply." } } },
  sourceEventId: id, voice: "speakThenListen", generation: 1, origin: { clientId: CLIENT }, userInputRevision: 1,
  recognitionTarget: { threadId: THREAD, activityToken: "activity-1", sourceTurnId: "turn-1" } });
function summaryNotification(id: string) {
  const notice = notification(id);
  const { assistantResult: _result, ...source } = notice.payload;
  return { ...notice, payload: { ...source, event: "turn.summary_published", title: "Summary ready", summaryText: "Condensed reply." } };
}
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const microphonePcm = () => { const values = new Int16Array(2400); values.fill(3000); return new Uint8Array(values.buffer); };
const runtimes: ElectronVoiceRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.disconnect({ expectedConnectionGeneration: (await runtime.getState()).connectionGeneration });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function harness(realtime: Pick<ElectronVoiceRuntimeDependencies, "realtimeMedia" | "realtimeNow"> = {}) {
  let capture: ElectronVoiceCaptureOptions | undefined;
  let audioListener: (event: ElectronSpeechAudioChunk) => void = () => {};
  let windowListener: (event: { visible: boolean; focused: boolean }) => void = () => {};
  let recognitionError: (event: ElectronSpeechRecognitionError) => void = () => {};
  let interrupted: () => void = () => {};
  const handles: Array<{ remove: ReturnType<typeof vi.fn> }> = [];
  const handle = () => { const value = { remove: vi.fn(async () => {}) }; handles.push(value); return value; };
  const speech = {
    configure: vi.fn(async (binding: ElectronSpeechBinding) => ({ ...binding, credentialConfigured: true })),
    getCredentialStatus: vi.fn(async () => ({ credentialConfigured: true })), openCredentialDialog: vi.fn(async () => ({ credentialConfigured: true })),
    getCapabilities: vi.fn(async () => ({ transcriptionModels: [{ id: "stt", label: "STT", ready: true,
      realtime: { maxBufferBytes: 2_880_000, maxMessageBytes: 8192, maxOutputBytes: 524288, idleTimeoutSeconds: 60, maxSessionSeconds: 3600 } }],
    speechModels: [{ id: "tts", label: "TTS", ready: true, voices: [{ id: "voice", label: "Voice" }], speed: { min: 0.25, max: 4, default: 1 }, maxTextLength: 4096, sampleRate: 24000 as const }] })),
    startRecognition: vi.fn(async (_input: { requestId: string }) => ({ maxBufferBytes: 2_880_000, maxRecordingSeconds: 60, maxSessionSeconds: 3600 })),
    appendAudio: vi.fn(async (_input: { requestId: string; pcm: string }) => {}),
    commitRecognition: vi.fn(async () => ({ transcript: "Recognized speech." })),
    speak: vi.fn(async ({ requestId }: { requestId: string; text: string }) => { audioListener({ requestId, sequence: 0, pcm: pcmBase64(microphonePcm()) }); }),
    acknowledgeAudio: vi.fn(async () => {}), cancel: vi.fn(async () => {}), cancelAll: vi.fn(async () => {}),
    setAudioActive: vi.fn(async () => {}), getWindowState: vi.fn(async () => ({ visible: true, focused: true })),
    addAudioListener: vi.fn(async (listener: typeof audioListener) => { audioListener = listener; return handle(); }),
    addWindowStateListener: vi.fn(async (listener: typeof windowListener) => { windowListener = listener; return handle(); }),
    addRecognitionErrorListener: vi.fn(async (listener: typeof recognitionError) => { recognitionError = listener; return handle(); }),
    addInterruptedListener: vi.fn(async (listener: () => void) => { interrupted = listener; return handle(); }),
  };
  const playback = { append: vi.fn(async (_pcm: Uint8Array) => {}), finish: vi.fn(async () => {}), cancel: vi.fn() };
  const audio = { listInputDevices: vi.fn(async () => [{ id: "mic", label: "Desktop microphone" }]),
    startCapture: vi.fn(async (options: ElectronVoiceCaptureOptions) => { capture = options; }),
    stopCapture: vi.fn(async () => {}), createPlayback: vi.fn(async () => playback), playCue: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
  const storage = new Map<string, string>();
  const requests: Array<{ path: string; init: RequestInit }> = [];
  let requestImpl = async (path: string, init: RequestInit): Promise<Response> => {
    if (path.endsWith("/input-context")) return Response.json(context(decodeURIComponent(path.split("/")[3]!)));
    if (path.endsWith("/inputs")) {
      const body = JSON.parse(init.body as string);
      return Response.json({ mutationId: body.mutationId, operationId: body.mutationId, threadId: decodeURIComponent(path.split("/")[3]!),
        admittedMode: "submit", currentMode: "submit", status: "accepted" });
    }
    throw new Error("Unexpected request.");
  };
  const connections: Array<ElectronVoiceConnectionLike & { callbacks: ElectronVoiceConnectionCallbacks }> = [];
  const resumeTokens: Array<string | undefined> = [];
  const runtime = new ElectronVoiceRuntime({ speech: speech as unknown as typeof electronSpeech, audio, ...realtime,
    storage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); } },
    connection: (_binding, callbacks, resumeToken) => {
      resumeTokens.push(resumeToken);
      const connection = { callbacks, registration: null as RegisteredClient | null, voiceStreamId: null as string | null,
        async connect() { this.registration = REGISTRATION; callbacks.registered(REGISTRATION); },
        async request(path: string, init: RequestInit = {}) { requests.push({ path, init }); return requestImpl(path, init); },
        prepareRealtimeEnd(callId: string) {
          return async () => (await this.request(`/api/realtime-voice/calls/${callId}/end`, { method: "POST" })).json();
        },
        earlyReplyInterest: vi.fn(),
        notifications(enabled: boolean) { this.voiceStreamId = enabled ? crypto.randomUUID() : null; if (!enabled) callbacks.notificationsChanged(false); },
        close() { this.registration = null; this.voiceStreamId = null; callbacks.registered(null); callbacks.notificationsChanged(false); },
      };
      connections.push(connection); return connection;
    } });
  runtimes.push(runtime);
  const current = () => connections.at(-1)!;
  const command = async () => ({ expectedConnectionGeneration: (await runtime.getState()).connectionGeneration });
  const widgetIdle = async () => {
    const state = await runtime.getState();
    return { expectedConnectionGeneration: state.connectionGeneration, desktopWidget: {
      expectedSettingsRevision: state.settingsRevision, expectedIdleTargetRevision: state.idleTargetRevision,
    } };
  };
  const widgetReply = async (expectedThreadId = THREAD) => ({ ...await command(), desktopWidget: { expectedThreadId } });
  const enable = async (patch = {}) => {
    await runtime.setConnection(BINDING);
    const state = await runtime.getState();
    return runtime.updateSettings({ expectedConnectionGeneration: state.connectionGeneration, expectedRevision: state.settingsRevision,
      patch: { audioMode: "input", speechProvider: "server", speechEndpoint: "https://speech.test/v1", sttModel: "stt", ttsModel: "tts", ttsVoice: "voice", recognitionCues: false, ...patch } });
  };
  const foreground = async (visible = true, threadId = THREAD, composerAvailable = true, composerMode: "queue" | "steer" = "queue") => runtime.setForegroundContext({ ...await command(), visible, threadId, composerAvailable, composerMode });
  const begin = async (threadId = THREAD, continuous = false) => {
    await runtime.startManualListen({ ...await command(), threadId, continuous });
    await vi.waitFor(async () => expect((await runtime.getState()).phase).toBe("listening"));
  };
  const send = async () => { const state = await runtime.getState(); return runtime.sendRecording({ expectedConnectionGeneration: state.connectionGeneration, recordingId: state.active!.recording!.id }); };
  const emitPolicy = () => { current().callbacks.frame("notification_policy", policy(), current().voiceStreamId!); current().callbacks.notificationsChanged(true); };
  return { runtime, speech, audio, playback, handles, storage, requests, connections, resumeTokens, current, command, widgetIdle, widgetReply, enable, foreground, begin, send, emitPolicy,
    pcm: (pcm = microphonePcm()) => capture!.onPcm(pcm), window: (visible: boolean, focused = visible) => windowListener({ visible, focused }), interrupted: () => interrupted(),
    recognitionError: (requestId: string) => recognitionError({ requestId, code: "recognition_disconnected", message: "Speech connection stopped." }),
    request: (implementation: typeof requestImpl) => { requestImpl = implementation; } };
}

async function widgetCallHarness(captureStop?: Promise<void>) {
  const canStartCall = vi.fn(async () => true);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { sedesDesktop: { canStartCall } }));
  const unused = vi.fn((): never => { throw new Error("Unexpected media start."); });
  const openMicrophone = vi.fn(() => deferred<MediaStream>().promise);
  const h = harness({ realtimeMedia: { available: () => true, openMicrophone, createPeer: unused,
    createOutput: unused, createStream: unused, createAudioContext: unused } });
  const settings = { audioMode: "realtime", voiceThreadId: THREAD, voiceThreadTitle: "Default thread" } as const;
  if (captureStop) {
    await h.enable();
    await h.begin();
    h.audio.stopCapture.mockReturnValueOnce(captureStop);
    await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
  }
  h.request(async path => {
    if (path.endsWith("/status")) return Response.json({ available: true, call: null });
    throw new Error("Unexpected request.");
  });
  if (captureStop) await h.runtime.updateSettings({ ...await h.command(),
    expectedRevision: (await h.runtime.getState()).settingsRevision, patch: settings });
  else await h.enable(settings);
  await vi.waitFor(async () => expect((await h.runtime.getState()).realtime.availability).toBe("available"));
  const state = await h.runtime.getState();
  const input = {
    ...await h.command(), expectedSettingsRevision: state.settingsRevision, target: "thread" as const,
    desktopWidget: { scope: "scope", token: "token", isCurrent: () => true,
      expectedThreadId: THREAD, expectedRealtimeGeneration: state.realtime.generation },
  };
  return { ...h, canStartCall, openMicrophone, input };
}

describe("Electron app-session voice", () => {
  it.each(["thread", "responses"] as const)("allows a hidden-window %s call only through the authorized widget", async target => {
    const h = await widgetCallHarness();
    h.window(false);
    const { desktopWidget, ...normal } = h.input;
    await expect(h.runtime.startRealtimeCall({ ...normal, target })).rejects.toThrow("Open the Sedes window");
    expect(h.canStartCall).not.toHaveBeenCalled();
    const command = { ...normal, target, desktopWidget: { ...desktopWidget, expectedThreadId: target === "thread" ? THREAD : null } };
    const state = await h.runtime.startRealtimeCall(command);
    expect(h.canStartCall).toHaveBeenCalledExactlyOnceWith("scope", "token", target === "thread" ? "start-thread" : "start-gpt");
    expect(state.realtime).toMatchObject({ phase: "connecting",
      target: target === "thread" ? { kind: "thread", threadId: THREAD } : { kind: "responses" } });
    await vi.waitFor(() => expect(h.openMicrophone).toHaveBeenCalledOnce());
    await expect(h.runtime.startRealtimeCall(command)).rejects.toThrow("call or default thread changed");
    expect(h.openMicrophone).toHaveBeenCalledOnce();
  });

  it("asks the host after conventional capture releases, enforcing denial even with the main window open", async () => {
    const stop = deferred<void>();
    const h = await widgetCallHarness(stop.promise);
    const starting = h.runtime.startRealtimeCall(h.input);
    await Promise.resolve();
    expect(h.canStartCall).not.toHaveBeenCalled();
    h.canStartCall.mockResolvedValue(false);
    stop.resolve();
    await expect(starting).rejects.toThrow("Open the desktop widget");
    expect(h.canStartCall).toHaveBeenCalledOnce();
    expect(h.openMicrophone).not.toHaveBeenCalled();
    const { desktopWidget: _widget, ...normal } = h.input;
    expect((await h.runtime.startRealtimeCall(normal)).realtime.phase).toBe("connecting");
    expect(h.canStartCall).toHaveBeenCalledOnce();
  });

  it("rejects a different default and rechecks settings after an outstanding widget grant", async () => {
    const h = await widgetCallHarness();
    const { desktopWidget, expectedSettingsRevision } = h.input;
    await expect(h.runtime.startRealtimeCall({ ...h.input, desktopWidget: { ...desktopWidget, expectedThreadId: OTHER } }))
      .rejects.toThrow("call or default thread changed");
    const grant = deferred<boolean>();
    h.canStartCall.mockReturnValueOnce(grant.promise);
    const starting = h.runtime.startRealtimeCall(h.input);
    await vi.waitFor(() => expect(h.canStartCall).toHaveBeenCalledTimes(2));
    const changed = await h.runtime.updateSettings({ ...await h.command(), expectedRevision: expectedSettingsRevision,
      patch: { voiceThreadId: OTHER } });
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: changed.settingsRevision, patch: { voiceThreadId: THREAD } });
    grant.resolve(true);
    await expect(starting).rejects.toThrow("Voice settings");
    expect(h.openMicrophone).not.toHaveBeenCalled();
  });

  it.each(["disconnect", "replacement"])("rejects a stale widget grant following %s", async change => {
    const h = await widgetCallHarness();
    const grant = deferred<boolean>();
    h.canStartCall.mockReturnValueOnce(grant.promise);
    const starting = h.runtime.startRealtimeCall(h.input);
    await vi.waitFor(() => expect(h.canStartCall).toHaveBeenCalledOnce());
    if (change === "disconnect") await h.runtime.disconnect(await h.command());
    else h.input.desktopWidget.isCurrent = () => false;
    grant.resolve(true);
    await expect(starting).rejects.toThrow(change === "disconnect" ? "connection changed" : "call or default thread changed");
    expect(h.openMicrophone).not.toHaveBeenCalled();
  });

  it("publishes server call availability in Realtime and leaves conventional voice disconnected", async () => {
    const unused = vi.fn((): never => { throw new Error("Unexpected media start."); });
    const h = harness({ realtimeMedia: { available: () => true, openMicrophone: unused, createPeer: unused,
      createOutput: unused, createStream: unused, createAudioContext: unused } });
    h.request(async path => {
      if (path.endsWith("/status")) return Response.json({ available: true, call: null });
      throw new Error("Unexpected request.");
    });
    await h.enable({ audioMode: "realtime" });
    await vi.waitFor(async () => expect((await h.runtime.getState()).realtime.availability).toBe("available"));
    const state = nativeVoiceStateSchema.parse(await h.runtime.getState());
    expect(state.realtime).toMatchObject({ phase: "idle", videoAvailable: false, videoSharing: false });
    expect(state.actions.canStart).toBe(false);
    expect(h.current().voiceStreamId).toBeNull();
    expect(h.current().callbacks.state().settings?.voice?.audioMode).toBe("realtime");
    await expect(h.runtime.startRealtimeCall({ ...await h.command(), expectedSettingsRevision: state.settingsRevision, target: "thread" }))
      .rejects.toThrow("Choose a default thread");
    await expect(h.runtime.startRealtimeCall({ ...await h.command(), expectedSettingsRevision: state.settingsRevision,
      target: "responses", video: true })).rejects.toThrow("only available on Android");
    // A direct bridge invocation can omit the video flag despite the typed command contract.
    const invalid = { ...await h.command(), expectedSettingsRevision: state.settingsRevision, target: "responses", keepSharingWithScreenOff: true } as const;
    // @ts-expect-error Screen-off sharing requires an explicit video opt-in.
    await expect(h.runtime.startRealtimeCall(invalid)).rejects.toThrow("only available on Android");
    await expect(h.runtime.openRealtimeCamera({ ...await h.command(), expectedRealtimeGeneration: state.realtime.generation }))
      .rejects.toThrow("only available on Android");
    await expect(h.runtime.startManualListen({ ...await h.command(), threadId: THREAD })).rejects.toThrow("not ready");
    expect(unused).not.toHaveBeenCalled();
  });

  it.each(["thread", "responses"] as const)("applies a default thread change during %s call setup", async target => {
    const microphone = deferred<MediaStream>();
    const unused = vi.fn((): never => { throw new Error("Unexpected media start."); });
    const openMicrophone = vi.fn(() => microphone.promise);
    const h = harness({ realtimeMedia: { available: () => true, openMicrophone, createPeer: unused,
      createOutput: unused, createStream: unused, createAudioContext: unused } });
    h.request(async path => {
      if (path.endsWith("/status")) return Response.json({ available: true, call: null });
      throw new Error("Unexpected request.");
    });
    const settings = await h.enable({ audioMode: "realtime",
      ...(target === "thread" ? { voiceThreadId: THREAD, voiceThreadTitle: "Default thread" } : {}) });
    await vi.waitFor(async () => expect((await h.runtime.getState()).realtime.availability).toBe("available"));
    const command = await h.command();
    const starting = nativeVoiceStateSchema.parse(await h.runtime.startRealtimeCall({
      ...command, expectedSettingsRevision: settings.settingsRevision, target,
    }));
    expect(starting.realtime).toMatchObject({ phase: "connecting",
      target: target === "thread" ? { kind: "thread", threadId: THREAD, threadTitle: "Default thread" } : { kind: "responses" } });
    await vi.waitFor(() => expect(openMicrophone).toHaveBeenCalledOnce());
    const updated = await h.runtime.updateSettings({ ...command, expectedRevision: settings.settingsRevision,
      patch: { voiceThreadId: OTHER, voiceThreadTitle: "New default thread" } });
    if (target === "responses") {
      expect(updated.realtime).toMatchObject({ phase: "connecting", target: { kind: "responses" } });
      await h.runtime.endRealtimeCall({ ...command, expectedRealtimeGeneration: starting.realtime.generation });
    }
    await vi.waitFor(async () => expect((await h.runtime.getState()).realtime).toMatchObject({ phase: "idle", target: null,
      error: target === "thread" ? "The default thread changed. Start another Realtime call to use it." : null }));
    const stop = vi.fn();
    microphone.resolve({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(unused).not.toHaveBeenCalled();
  });

  it("requires an explicit end to an in-flight dictation before switching to Realtime", async () => {
    const h = harness();
    await h.enable(); await h.begin();
    const recording = (await h.runtime.getState()).active;
    await expect(h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
      patch: { audioMode: "realtime" } })).rejects.toThrow("Finish or cancel");
    expect((await h.runtime.getState())).toMatchObject({ settings: { audioMode: "input" }, phase: "listening", active: recording });
    expect(h.audio.stopCapture).not.toHaveBeenCalled();
  });

  it("keeps desktop PCM unchanged and rejects Android dictation and upload settings", async () => {
    const h = harness(); await h.enable();
    const before = await h.runtime.getState();
    expect(before.speech.audioQuality).toBe("original");
    expect(before.speech.dictationEnvironment).toBeNull();
    await expect(h.runtime.setDictationEnvironment({ ...await h.command(), expectedEnvironmentRevision: 0, preset: "loud" }))
      .rejects.toThrow("Dictation environments are only supported by the Android client.");
    expect(before.speech.catalog?.audioInputFormats).toEqual({});
    await expect(h.runtime.setSpeechAudioQuality({ ...await h.command(), expectedAudioQualityRevision: 0, audioQuality: "opus_low" }))
      .rejects.toThrow("Upload quality selection is only supported by the Android client.");
    expect((await h.runtime.getState()).speech).toEqual(before.speech);
  });

  it("uses explicit OpenAI bindings for fresh settings, catalog, credentials, recognition and playback", async () => {
    const h = harness(); await h.runtime.setConnection(BINDING);
    const binding = { provider: "openai", endpoint: "https://api.openai.com/v1" };
    expect(h.speech.configure).toHaveBeenCalledExactlyOnceWith(binding);
    expect(h.speech.getCapabilities).toHaveBeenCalledExactlyOnceWith(binding);
    expect((await h.runtime.getState()).speech.catalog?.source).toBe("openai");
    await h.runtime.openSpeechCredentialDialog(await h.command());
    expect(h.speech.openCredentialDialog).toHaveBeenCalledExactlyOnceWith(binding);
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
      patch: { audioMode: "speak", autoListen: false, recognitionCues: false } });
    h.emitPolicy(); await h.begin();
    expect(h.speech.startRecognition).toHaveBeenCalledExactlyOnceWith({ ...binding, requestId: expect.any(String), model: "gpt-live-transcribe" });
    await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    await h.runtime.speakReply({ ...await h.command(), threadId: THREAD, turnId: "openai-turn", variant: "phases", assistantResult: { final: { text: "OpenAI reply." } } });
    await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledExactlyOnceWith({ ...binding, requestId: expect.any(String),
      model: "gpt-4o-mini-tts", voice: "coral", speed: 1, text: "OpenAI reply." }));
  });

  it("cancels capture and queued replies on a provider switch and ignores the previous catalog response", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false }); h.emitPolicy(); await h.begin();
    const previousRequest = h.speech.startRecognition.mock.calls[0]![0].requestId;
    h.current().callbacks.frame("notification", notification("old-provider-queued"), h.current().voiceStreamId!);
    expect((await h.runtime.getState()).queue.count).toBe(1);
    const oldCatalog: ElectronSpeechCatalog = await h.speech.getCapabilities.mock.results.at(-1)!.value;
    const stale = deferred<typeof oldCatalog>();
    h.speech.getCapabilities.mockImplementationOnce(() => stale.promise);
    const refresh = h.runtime.refreshSpeechCatalog({ ...await h.command(), force: true });
    const openAiCatalog = { ...oldCatalog,
      transcriptionModels: oldCatalog.transcriptionModels.map(model => ({ ...model, id: "gpt-live-transcribe" })),
      speechModels: oldCatalog.speechModels.map(model => ({ ...model, id: "gpt-4o-mini-tts", voices: [{ id: "coral", label: "Coral" }] })) };
    h.speech.getCapabilities.mockResolvedValueOnce(openAiCatalog);
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision, patch: OPENAI_SETTINGS });
    expect(h.speech.cancel).toHaveBeenCalledWith({ requestId: previousRequest });
    expect(h.audio.stopCapture).toHaveBeenCalled();
    expect(h.speech.configure).toHaveBeenLastCalledWith({ provider: "openai", endpoint: "https://api.openai.com/v1" });
    expect(h.speech.getCapabilities).toHaveBeenLastCalledWith({ provider: "openai", endpoint: "https://api.openai.com/v1" });
    stale.resolve(oldCatalog); await refresh;
    expect(await h.runtime.getState()).toMatchObject({ active: null, queue: { count: 0 },
      speech: { credentialConfigured: true, catalog: { source: "openai", sttModels: ["gpt-live-transcribe"], ttsModels: ["gpt-4o-mini-tts"], voices: ["coral"] } } });
    expect(h.speech.speak).not.toHaveBeenCalled(); expect(h.speech.startRecognition).toHaveBeenCalledOnce();
    expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(false);
  });

  it("cancels playback from the old provider without starting its automatic follow-up", async () => {
    const h = harness(); await h.enable({ audioMode: "speak" }); h.emitPolicy();
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    h.current().callbacks.frame("notification", notification("old-provider-playback"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision, patch: OPENAI_SETTINGS });
    expect(h.playback.cancel).toHaveBeenCalled(); expect(h.speech.cancel).toHaveBeenCalled();
    drained.resolve(); await Promise.resolve();
    expect((await h.runtime.getState()).active).toBeNull(); expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it.each(["manual", "auto-listen"] as const)("keeps a finalized %s input POST alive across a provider switch without resending or restarting listening", async recording => {
    const h = harness(); await h.enable({ audioMode: "speak" }); h.emitPolicy(); await h.foreground(true, THREAD, false);
    const pending = deferred<Response>();
    h.request(async path => path.endsWith("/input-context") ? Response.json(context()) : pending.promise);
    const submitted = vi.fn(), errors = vi.fn();
    await h.runtime.addListener("inputSubmitted", submitted); await h.runtime.addListener("runtimeError", errors);
    if (recording === "manual") await h.begin();
    else {
      h.current().callbacks.frame("notification", notification("automatic-input-before-provider-change"), h.current().voiceStreamId!);
      await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
    }
    h.pcm(); await h.send();
    await vi.waitFor(() => expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(1));
    const request = h.requests.find(request => request.path.endsWith("/inputs"))!;
    const mutationId: string = JSON.parse(request.init.body as string).mutationId;
    const active = (await h.runtime.getState()).active!;
    expect(active.automatic).toBe(recording === "auto-listen");
    expect(request.init.signal?.aborted).toBe(false);
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision, patch: OPENAI_SETTINGS });
    expect(await h.runtime.getState()).toMatchObject({ phase: "submitting", active: { id: active.id }, settings: { speechProvider: "openai" } });
    expect(request.init.signal?.aborted).toBe(false);
    expect(submitted).not.toHaveBeenCalled(); expect(errors).not.toHaveBeenCalled();
    pending.resolve(Response.json({ mutationId, operationId: mutationId, threadId: THREAD, admittedMode: "submit", currentMode: "submit", status: "accepted" }));
    await vi.waitFor(() => expect(submitted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationId: mutationId, threadId: THREAD, text: "Recognized speech." })));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(1);
    expect(h.audio.startCapture).toHaveBeenCalledOnce(); expect(h.speech.startRecognition).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled(); expect((await h.runtime.getState()).errors).toEqual([]);
  });

  it.each(["offered", "accepted"] as const)("preserves an %s composer handoff when its finalized recording's provider changes", async stage => {
    const h = harness(); await h.enable({ audioMode: "speak" }); h.emitPolicy(); await h.foreground();
    const offers: NativeVoiceComposerHandoff[] = [], errors = vi.fn();
    await h.runtime.addListener("composerHandoff", offer => offers.push(offer)); await h.runtime.addListener("runtimeError", errors);
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(() => expect(offers).toHaveLength(1));
    const input = { ...await h.command(), handoffId: offers[0]!.handoffId };
    const activeId = (await h.runtime.getState()).active!.id;
    if (stage === "accepted") {
      await h.runtime.claimComposerHandoff(input);
      await h.runtime.completeComposerHandoff({ ...input, outcome: "accepted", submissionPending: true });
    }
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision, patch: OPENAI_SETTINGS });
    expect(await h.runtime.getState()).toMatchObject({ phase: "submitting", active: { id: activeId }, settings: { speechProvider: "openai" } });
    if (stage === "offered") {
      await h.runtime.claimComposerHandoff(input);
      await h.runtime.completeComposerHandoff({ ...input, outcome: "accepted", submissionPending: true });
    }
    await h.runtime.settleComposerSubmission({ ...input, admittedMode: "submit" });
    expect((await h.runtime.getState()).active).toBeNull();
    expect(offers).toHaveLength(1); expect(errors).not.toHaveBeenCalled();
    expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(false);
    expect(h.audio.startCapture).toHaveBeenCalledOnce(); expect(h.speech.startRecognition).toHaveBeenCalledOnce();
  });

  it("does not adopt an old provider's credential status after a later provider configuration", async () => {
    const h = harness(); await h.enable();
    const stale = deferred<ElectronSpeechBinding & { credentialConfigured: boolean }>();
    h.speech.configure.mockImplementationOnce(() => stale.promise);
    const oldUpdate = h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision, patch: OPENAI_SETTINGS });
    await vi.waitFor(() => expect(h.speech.configure).toHaveBeenLastCalledWith({ provider: "openai", endpoint: "https://api.openai.com/v1" }));
    h.speech.configure.mockResolvedValueOnce({ provider: "server", endpoint: "https://other-speech.test/v1", credentialConfigured: false });
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
      patch: { speechProvider: "server", speechEndpoint: "https://other-speech.test/v1", sttModel: "stt", ttsModel: "tts", ttsVoice: "voice" } });
    stale.resolve({ provider: "openai", endpoint: "https://api.openai.com/v1", credentialConfigured: true }); await oldUpdate;
    expect(await h.runtime.getState()).toMatchObject({ readiness: "speechConfigurationRequired",
      settings: { speechProvider: "server", speechEndpoint: "https://other-speech.test/v1" }, speech: { credentialConfigured: false, catalog: null } });
  });

  it("rejects a credential dialog result after switching providers without replacing the new provider's status", async () => {
    const h = harness(); await h.enable();
    const stale = deferred<{ credentialConfigured: boolean }>(); h.speech.openCredentialDialog.mockImplementationOnce(() => stale.promise);
    const dialog = h.runtime.openSpeechCredentialDialog(await h.command());
    const rejected = expect(dialog).rejects.toThrow("Speech settings changed while the credential dialog was open");
    await vi.waitFor(() => expect(h.speech.openCredentialDialog).toHaveBeenCalledExactlyOnceWith({ provider: "server", endpoint: "https://speech.test/v1" }));
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision, patch: OPENAI_SETTINGS });
    stale.resolve({ credentialConfigured: false }); await rejected;
    expect(await h.runtime.getState()).toMatchObject({ settings: { speechProvider: "openai" },
      speech: { credentialConfigured: true, catalog: { source: "openai" } } });
  });

  it("restores client controls while voice is Off and keeps the current foreground view", async () => {
    vi.useFakeTimers();
    const h = harness(); await h.runtime.setConnection(BINDING); await h.foreground();
    const old = h.current(), generation = (await h.runtime.getState()).connectionGeneration;
    old.close(); old.callbacks.failed("client_connection_unavailable");
    old.callbacks.failed("client_connection_unavailable");
    await vi.advanceTimersByTimeAsync(4_999); expect(h.connections).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); expect(h.connections).toHaveLength(2);
    expect(h.resumeTokens).toEqual([undefined, REGISTRATION.resumeToken]);
    const state = nativeVoiceStateSchema.parse(await h.runtime.getState());
    expect(state).toMatchObject({ connectionGeneration: generation + 1, readiness: "off", originClientId: CLIENT,
      foreground: { visible: true, threadId: THREAD, composerAvailable: true } });
    expect(h.current().callbacks.state().runtime.foreground).toBe(true);
    expect(h.current().voiceStreamId).toBeNull(); expect(h.audio.startCapture).not.toHaveBeenCalled();
    old.callbacks.failed("client_connection_unavailable");
    await vi.advanceTimersByTimeAsync(10_000); expect(h.connections).toHaveLength(2);
    h.current().close(); h.current().callbacks.failed("client_connection_unavailable");
    await vi.advanceTimersByTimeAsync(4_999); expect(h.connections).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1); expect(h.connections).toHaveLength(3);
  });

  it.each(["authentication_required", "connection_identity_changed", "client_connection_replaced", "notification_stream_unavailable"])(
    "requires explicit recovery after %s", async code => {
      vi.useFakeTimers();
      const h = harness(); await h.enable();
      if (!code.startsWith("notification_")) h.current().close();
      h.current().callbacks.failed(code);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.connections).toHaveLength(1); expect(h.audio.startCapture).not.toHaveBeenCalled();
      await h.runtime.setConnection({ ...BINDING, reconnect: true });
      expect(h.resumeTokens[1]).toBe(code.startsWith("notification_") ? REGISTRATION.resumeToken : undefined);
    });

  it("discards an expired resume token before retrying registration with a fresh identity", async () => {
    vi.useFakeTimers();
    const h = harness(); await h.runtime.setConnection(BINDING);
    h.current().close(); h.current().callbacks.failed("client_connection_unavailable");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.resumeTokens).toEqual([undefined, REGISTRATION.resumeToken]);
    h.current().close(); h.current().callbacks.failed("client_session_expired");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.resumeTokens).toEqual([undefined, REGISTRATION.resumeToken, undefined]);
    expect([...h.storage.values()].join("")).not.toContain(REGISTRATION.resumeToken);
  });

  it.each(["disconnect", "switch"] as const)("cancels a pending control reconnect on %s", async action => {
    vi.useFakeTimers();
    const h = harness(); await h.runtime.setConnection(BINDING);
    h.current().close(); h.current().callbacks.failed("client_connection_unavailable");
    if (action === "disconnect") await h.runtime.disconnect(await h.command());
    else await h.runtime.setConnection({ ...BINDING, profileId: "other", serverOrigin: "https://other.test", identity: "d".repeat(64) });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.connections).toHaveLength(action === "switch" ? 2 : 1);
    expect((await h.runtime.getState()).serverOrigin).toBe(action === "switch" ? "https://other.test" : null);
    if (action === "switch") expect(h.resumeTokens[1]).toBeUndefined();
    else {
      await h.runtime.setConnection(BINDING);
      expect(h.resumeTokens[1]).toBeUndefined();
    }
  });

  it("does not replay an interrupted send or queued reply when client controls reconnect", async () => {
    vi.useFakeTimers();
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false }); h.emitPolicy();
    const pending = deferred<Response>();
    h.request(async path => path.endsWith("/input-context") ? Response.json(context()) : pending.promise);
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(() => expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(true));
    h.current().callbacks.frame("notification", notification("queued-before-reconnect"), h.current().voiceStreamId!);
    expect((await h.runtime.getState()).queue.count).toBe(1);
    // A connection closes before publishing its failure; manual input is still active.
    h.current().close(); h.current().callbacks.failed("client_connection_unavailable");
    expect((await h.runtime.getState()).errors.at(-1)?.code).toBe("input_submission_uncertain");
    pending.reject(new Error("Connection closed after upload"));
    await vi.advanceTimersByTimeAsync(5_000); h.emitPolicy();
    expect(h.connections).toHaveLength(2);
    expect((await h.runtime.getState())).toMatchObject({ active: null, queue: { count: 0 }, recovery: [],
      errors: [{ code: "input_submission_uncertain", message: expect.stringContaining("Nothing will be resent") }] });
    expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(1);
    expect(h.speech.startRecognition).toHaveBeenCalledOnce(); expect(h.speech.speak).not.toHaveBeenCalled();
  });

  it("registers one owner, publishes strict state and keeps tokens/audio out of preference storage", async () => {
    const h = harness(); await h.enable();
    const state = nativeVoiceStateSchema.parse(await h.runtime.getState());
    expect(state.originClientId).toBe(CLIENT); expect(h.connections).toHaveLength(1);
    await h.runtime.setConnection(BINDING); expect(h.connections).toHaveLength(1);
    expect(state.actions.canStart).toBe(true); expect(state.ready).toBe(false);
    expect(state.recovery).toEqual([]); expect(state.recordingRecovery).toBeNull();
    const stored = [...h.storage.values()].join("");
    expect(stored).not.toContain(REGISTRATION.connectionToken);
    expect(await h.runtime.listInputDevices()).toEqual({ devices: [{ platform: "electron", id: "mic", label: "Desktop microphone" }] });
  });

  it("starts notifications despite a speech configuration failure and recovers after corrected speech settings", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false });
    h.speech.configure.mockRejectedValueOnce(new Error("OS keyring is locked."));
    await h.runtime.setConnection({ ...BINDING, reconnect: true });
    expect(h.current().voiceStreamId).not.toBeNull(); h.emitPolicy();
    expect((await h.runtime.getState()).readiness).toBe("speechConfigurationRequired");
    const state = await h.runtime.getState();
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: state.settingsRevision,
      patch: { speechEndpoint: "https://speech.test/corrected/v1" } });
    expect((await h.runtime.getState()).ready).toBe(true);
    h.current().callbacks.frame("notification", notification("after-configuration-fix"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledOnce());
    expect(h.connections).toHaveLength(2);
  });

  it("drains notifications that arrive while startup speech configuration is pending", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false });
    const configured = deferred<ElectronSpeechBinding & { credentialConfigured: boolean }>();
    h.speech.configure.mockImplementationOnce(() => configured.promise);
    const connecting = h.runtime.setConnection({ ...BINDING, reconnect: true });
    await vi.waitFor(() => expect(h.speech.configure).toHaveBeenCalledTimes(3));
    h.emitPolicy(); h.current().callbacks.frame("notification", notification("during-startup"), h.current().voiceStreamId!);
    await Promise.resolve();
    expect((await h.runtime.getState()).queue.count).toBe(1); expect(h.speech.speak).not.toHaveBeenCalled();
    configured.resolve({ provider: "server", endpoint: "https://speech.test/v1", credentialConfigured: true }); await connecting;
    await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledOnce());
    expect((await h.runtime.getState()).queue.count).toBe(0);
  });

  it("preserves active playback when startup catalog refresh completes", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false });
    const catalog = await h.speech.getCapabilities.mock.results.at(-1)!.value;
    const refreshed = deferred<typeof catalog>(), drained = deferred<void>();
    h.speech.getCapabilities.mockImplementationOnce(() => refreshed.promise);
    h.playback.finish.mockImplementationOnce(() => drained.promise);
    const connecting = h.runtime.setConnection({ ...BINDING, reconnect: true });
    await vi.waitFor(() => expect(h.speech.getCapabilities).toHaveBeenCalledTimes(3));
    h.emitPolicy(); h.current().callbacks.frame("notification", notification("during-catalog-refresh"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    refreshed.resolve(catalog); await connecting;
    expect((await h.runtime.getState()).phase).toBe("speaking");
    expect((await h.runtime.getState()).active?.id).toBe("during-catalog-refresh");
    drained.resolve();
  });

  it("recovers the phase and queued playback after credential-dialog configuration fixes a startup failure", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false });
    h.speech.configure.mockRejectedValueOnce(new Error("OS keyring is locked."));
    await h.runtime.setConnection({ ...BINDING, reconnect: true }); h.emitPolicy();
    expect((await h.runtime.getState()).phase).toBe("error");
    const configured = deferred<ElectronSpeechBinding & { credentialConfigured: boolean }>();
    h.speech.configure.mockImplementationOnce(() => configured.promise);
    const recovering = h.runtime.openSpeechCredentialDialog(await h.command());
    await vi.waitFor(() => expect(h.speech.configure).toHaveBeenCalledTimes(4));
    h.current().callbacks.frame("notification", notification("during-credential-recovery"), h.current().voiceStreamId!);
    await Promise.resolve();
    expect((await h.runtime.getState()).queue.count).toBe(1); expect(h.speech.speak).not.toHaveBeenCalled();
    configured.resolve({ provider: "server", endpoint: "https://speech.test/v1", credentialConfigured: true });
    expect((await recovering).phase).toBe("idle");
    await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledOnce());
    expect((await h.runtime.getState()).queue.count).toBe(0);
  });

  it.each([false, true])("publishes the first speech detection once per recording with Keep listening=%s", async held => {
    const h = harness(); await h.enable({ keepListeningByDefault: held }); await h.begin(THREAD, true);
    const recording = (await h.runtime.getState()).active!.recording!;
    const changed = vi.fn();
    await h.runtime.addListener("stateChanged", changed);
    h.pcm(new Uint8Array(4800));
    h.pcm(new Uint8Array(new Int16Array(2400).fill(300).buffer));
    expect(changed).not.toHaveBeenCalled();
    expect(recording.speechDetected).toBeUndefined();
    h.pcm();
    expect(changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      active: expect.objectContaining({ recording: { ...recording, speechDetected: true } }),
    }));
    h.pcm(new Uint8Array(4800)); h.pcm();
    expect(changed).toHaveBeenCalledOnce();
    expect((await h.runtime.getState()).active?.recording?.speechDetected).toBe(true);
    await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
    const next = (await h.runtime.getState()).active!.recording!;
    expect(next.id).not.toBe(recording.id);
    expect(next.speechDetected).toBeUndefined();
  });

  it.each([false, true])("toggles before speech without restarting the recording or changing Keep listening (%s)", async held => {
    const h = harness(); await h.enable({ recognitionStartTimeoutMs: 1000, keepListeningByDefault: held });
    await h.begin();
    const recording = (await h.runtime.getState()).active!.recording!;
    for (const enabled of [true, false, true]) {
      for (let i = 0; i < 8; i++) h.pcm(new Uint8Array(4800));
      const state = await h.runtime.setContinuousDictation({ ...await h.command(), recordingId: recording.id, enabled });
      expect(state.phase).toBe("listening");
      expect(state.active?.recording).toEqual(recording);
      expect(!!state.active?.continuous).toBe(enabled);
    }
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    expect(h.audio.stopCapture).not.toHaveBeenCalled();
    expect(h.speech.commitRecognition).not.toHaveBeenCalled();
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
    h.pcm(); await h.send();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(1);
  });

  it("turns an Input auto-listen into continuous dictation before the first word", async () => {
    const h = harness(); await h.enable(); await h.foreground(true, THREAD, false); h.emitPolicy();
    h.current().callbacks.frame("notification", notification("start-continuous"), h.current().voiceStreamId!);
    await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
    const first = (await h.runtime.getState()).active!;
    expect(first.automatic).toBe(true);
    const changed = await h.runtime.setContinuousDictation({ ...await h.command(), recordingId: first.recording!.id, enabled: true });
    expect(changed.active).toMatchObject({ id: first.id, automatic: false, continuous: true, recording: first.recording });
    await h.foreground(true, OTHER, false);
    await vi.waitFor(async () => expect((await h.runtime.getState()).actions.canSend).toBe(true));
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    h.pcm(); await h.send();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(h.requests.filter(r => r.path.endsWith("/inputs")).map(r => r.path)).toEqual(["/api/threads/" + OTHER + "/inputs"]);
    expect((await h.runtime.getState()).active).toMatchObject({ continuous: true, recognitionThreadId: OTHER });
  });

  it("keeps silence and manual sends ahead of local playback until continuous dictation is turned off", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false, recognitionEndSilenceMs: 100 }); h.emitPolicy();
    await h.begin(); h.pcm();
    const first = (await h.runtime.getState()).active!.recording!.id;
    h.current().callbacks.frame("notification", notification("queued-reply"), h.current().voiceStreamId!);
    await h.foreground(true, OTHER);
    await h.runtime.setContinuousDictation({ ...await h.command(), recordingId: first, enabled: true });
    expect(h.speech.commitRecognition).not.toHaveBeenCalled();
    await h.send();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    const second = nativeVoiceStateSchema.parse(await h.runtime.getState());
    expect(second).toMatchObject({ phase: "listening", queue: { count: 1 }, active: {
      automatic: false, continuous: true, recognitionThreadId: THREAD, recording: { keepListening: false } } });
    expect(second.active!.recording!.id).not.toBe(first);
    await expect(h.runtime.setContinuousDictation({ ...await h.command(), recordingId: first, enabled: false })).rejects.toThrow();
    h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(3));
    h.pcm(); await h.send();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(4));
    expect(h.speech.speak).not.toHaveBeenCalled();
    h.pcm();
    await h.runtime.setContinuousDictation({ ...await h.command(), recordingId: (await h.runtime.getState()).active!.recording!.id, enabled: false });
    expect((await h.runtime.getState()).phase).toBe("listening");
    await h.send();
    await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledOnce());
    expect(h.requests.filter(r => r.path.endsWith("/inputs")).map(r => r.path)).toEqual(Array(4).fill("/api/threads/" + THREAD + "/inputs"));
    expect(h.audio.startCapture).toHaveBeenCalledTimes(4);
    expect((await h.runtime.getState()).active).toBeNull();
  });

  it.each([true, false])("finishes a hold after silence ends the same recording with continuous=%s", async continuous => {
    const h = harness(); await h.enable({ recognitionEndSilenceMs: 100 });
    const pending = deferred<{ transcript: string }>();
    h.speech.commitRecognition.mockImplementationOnce(() => pending.promise);
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD, continuous });
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    const recordingId = (await h.runtime.getState()).active!.recording!.id;
    h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
    await vi.waitFor(() => expect(h.speech.commitRecognition).toHaveBeenCalledOnce());
    const recognizing = await h.runtime.setContinuousDictation({ ...await h.command(), recordingId, enabled: !continuous });
    expect(recognizing.phase).toBe("recognizing");
    expect(!!recognizing.active?.continuous).toBe(!continuous);
    pending.resolve({ transcript: "One message only" });
    if (continuous) {
      await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
      expect(h.audio.startCapture).toHaveBeenCalledOnce();
    } else {
      await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
      const next = (await h.runtime.getState()).active!;
      expect(next.continuous).toBe(true);
      expect(next.recording!.id).not.toBe(recordingId);
    }
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(1);
  });

  it.each(["success", "failure", "stop", "draft", "exit"] as const)("opens the next mic only for a current admitted composer send (%s)", async outcome => {
    const h = harness(); await h.enable(); await h.foreground();
    const offers: NativeVoiceComposerHandoff[] = [];
    await h.runtime.addListener("composerHandoff", event => offers.push(event));
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD, continuous: true });
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    h.pcm(); await h.send();
    await vi.waitFor(() => expect(offers).toHaveLength(1));
    const input = { ...await h.command(), handoffId: offers[0]!.handoffId };
    await h.runtime.claimComposerHandoff(input);
    const owned = await h.runtime.completeComposerHandoff({ ...input, outcome: "accepted", submissionPending: outcome !== "draft" });
    if (outcome !== "draft") expect(owned.phase).toBe("submitting");
    if (outcome === "exit") await h.runtime.setContinuousDictation({ ...await h.command(), recordingId: owned.active!.recording!.id, enabled: false });
    if (outcome === "stop") await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: owned.active!.id });
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    await h.runtime.settleComposerSubmission({ ...input, admittedMode: outcome !== "failure" ? "submit" : null });
    await h.runtime.settleComposerSubmission({ ...input, admittedMode: "submit" });
    if (outcome === "success") {
      await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
      expect((await h.runtime.getState()).active).toMatchObject({ continuous: true, recognitionThreadId: THREAD });
    } else {
      expect((await h.runtime.getState()).active).toBeNull();
      expect(h.audio.startCapture).toHaveBeenCalledOnce();
    }
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
  });

  it.each(["recovery_required", "failed", "cancelled", "uncertain"] as const)("ends continuous dictation after a %s direct send", async status => {
    const h = harness(); await h.enable();
    h.request(async (path, init) => {
      if (path.endsWith("/input-context")) return Response.json(context());
      if (status === "uncertain") throw new Error("Connection lost.");
      const { mutationId } = JSON.parse(init.body as string);
      return Response.json({ mutationId, operationId: mutationId, threadId: THREAD, admittedMode: "submit", currentMode: "submit", status });
    });
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD, continuous: true });
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    h.pcm(); await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(1);
  });

  it.each(["running", "new input", "disconnect", "still unavailable"] as const)(
    "checks the same thread while the first admission starts (%s)", async transition => {
      const h = harness(); await h.enable({ recognitionStartTimeoutMs: 1000 });
      await h.begin(); h.pcm();
      let admitted = false, checks = 0;
      h.request(async (path, init) => {
        if (path.endsWith("/inputs")) {
          const { mutationId } = JSON.parse(init.body as string);
          admitted = true;
          return Response.json({ mutationId, operationId: mutationId, threadId: THREAD,
            admittedMode: "submit", currentMode: "submit", status: "submitting" });
        }
        if (!admitted) return Response.json(context());
        checks++;
        return Response.json({ ...context(), activityToken: "turn-progress-" + checks,
          userInputRevision: transition === "new input" && checks > 2 ? 3 : 2,
          manualListenStatus: checks > 1 && transition !== "still unavailable" ? "ready" : "unavailable" });
      });
      vi.useFakeTimers();
      await h.runtime.setContinuousDictation({ ...await h.command(), recordingId: (await h.runtime.getState()).active!.recording!.id, enabled: true });
      await h.send();
      await vi.advanceTimersByTimeAsync(0);
      expect((await h.runtime.getState()).phase).toBe("validating");
      if (transition === "disconnect") await h.runtime.disconnect(await h.command());
      await vi.advanceTimersByTimeAsync(2000);
      if (transition === "running") {
        expect((await h.runtime.getState()).phase).toBe("listening");
        for (let i = 0; i < 10; i++) h.pcm(new Uint8Array(4800));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect((await h.runtime.getState()).active).toBeNull();
      expect(h.audio.startCapture).toHaveBeenCalledTimes(transition === "running" ? 2 : 1);
      expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(1);
    });

  it("honors a cue change before the current recording ends and the next starts", async () => {
    const h = harness(); await h.enable({ recognitionCues: true });
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD, continuous: true });
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    h.pcm();
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
      patch: { recognitionCues: false } });
    await h.send();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(h.audio.playCue.mock.calls).toHaveLength(1);
  });

  it("silently rearms Hands-free after consecutive blank results and sends the next real words once", async () => {
    const h = harness(); await h.enable({ recognitionEndSilenceMs: 100, recognitionCues: true });
    await h.begin(THREAD, true);
    const ids = new Set<string>();
    for (const transcript of ["", " ", "\u3000", ""]) {
      const previous = (await h.runtime.getState()).active!.recording!.id;
      ids.add(previous);
      h.speech.commitRecognition.mockResolvedValueOnce({ transcript });
      h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
      await vi.waitFor(async () => {
        const state = await h.runtime.getState();
        expect(state).toMatchObject({ phase: "listening", active: { continuous: true, recognitionThreadId: THREAD } });
        expect(ids.has(state.active!.recording!.id)).toBe(false);
      });
      expect(h.audio.playCue).toHaveBeenCalledOnce();
      expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
    }
    h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(6));
    const inputs = h.requests.filter(r => r.path.endsWith("/inputs"));
    expect(inputs).toHaveLength(1);
    expect(JSON.parse(String(inputs[0]!.init.body))).toMatchObject({ text: "Recognized speech." });
  });

  it("revalidates a newly selected thread after a blank and honors a subsequent stop command", async () => {
    const h = harness(); await h.enable({ recognitionEndSilenceMs: 100, recognizeStopCommand: true });
    await h.foreground(true, THREAD, false);
    await h.begin(THREAD, true);
    const pending = deferred<{ transcript: string }>();
    h.speech.commitRecognition.mockImplementationOnce(() => pending.promise).mockResolvedValueOnce({ transcript: "Stop listening." });
    h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
    await vi.waitFor(() => expect(h.speech.commitRecognition).toHaveBeenCalledOnce());
    await h.foreground(true, OTHER, false);
    h.request(async () => Response.json({ ...context(OTHER), userInputRevision: 7 }));
    pending.resolve({ transcript: "" });
    await vi.waitFor(async () => expect(await h.runtime.getState()).toMatchObject({
      phase: "listening", active: { continuous: true, recognitionThreadId: OTHER },
    }));
    h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.startCapture).toHaveBeenCalledTimes(2);
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
  });

  it("rearms Hands-free after a blank at the recording duration limit", async () => {
    const h = harness(); await h.enable({ recognitionCompletionTimeoutMs: 1000 }); await h.begin(THREAD, true);
    h.speech.commitRecognition.mockResolvedValueOnce({ transcript: "" });
    for (let i = 0; i < 11; i++) h.pcm();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(h.speech.commitRecognition).toHaveBeenCalledOnce();
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
  });

  it.each(["ordinary", "send", "held", "silence", "error", "superseded"])("keeps the microphone closed after %s", async reason => {
    const h = harness(); await h.enable({ recognitionStartTimeoutMs: 1000, recognitionEndSilenceMs: 100, keepListeningByDefault: reason === "held" });
    await h.begin(THREAD, reason !== "ordinary");
    if (reason === "error") h.speech.commitRecognition.mockRejectedValueOnce(new Error("Recognition failed."));
    else h.speech.commitRecognition.mockResolvedValueOnce({ transcript: "" });
    if (reason === "superseded") h.request(async () => Response.json({ ...context(), userInputRevision: 2 }));
    if (reason === "silence") {
      for (let i = 0; i < 10; i++) h.pcm(new Uint8Array(4800));
    } else {
      h.pcm();
      if (reason === "send" || reason === "held") await h.send();
      else { h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800)); }
    }
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.commitRecognition).toHaveBeenCalledTimes(reason === "silence" ? 0 : 1);
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
  });

  it("ends continuous dictation on a spoken stop command without submitting it", async () => {
    const h = harness(); await h.enable({ recognitionEndSilenceMs: 100, recognizeStopCommand: true });
    h.speech.commitRecognition.mockResolvedValue({ transcript: "stop listening" });
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD, continuous: true });
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
  });

  it("sends one final transcript directly while minimized, with JSON content type and no client-selected origin", async () => {
    const h = harness(); await h.enable(); await h.foreground(); h.window(false);
    const handoff = vi.fn(); await h.runtime.addListener("composerHandoff", handoff);
    await h.begin(); h.pcm(); await h.send(); await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    const inputs = h.requests.filter(request => request.path.endsWith("/inputs"));
    expect(inputs).toHaveLength(1);
    expect(new Headers(inputs[0]!.init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(inputs[0]!.init.body as string)).toEqual({ mutationId: expect.any(String), text: "Recognized speech.", runningPolicy: { mode: "queue" } });
    expect(handoff).not.toHaveBeenCalled(); expect([...h.storage.values()].join("")).not.toContain("Recognized speech");
  });

  it.each([
    { label: "queues by default", followComposerMode: false, steerAvailable: true, mode: "queue" },
    { label: "steers the current turn when following the composer", followComposerMode: true, steerAvailable: true, mode: "steer" },
    { label: "queues when the selected Steer action is unavailable", followComposerMode: true, steerAvailable: false, mode: "queue" },
  ] as const)("$label and honors the server's admission receipt", async ({ followComposerMode, steerAvailable, mode }) => {
    const h = harness(); await h.enable({ followComposerMode }); await h.foreground(true, THREAD, true, "steer"); h.window(false);
    let contexts = 0;
    h.request(async (path, init) => {
      if (path.endsWith("/input-context")) {
        contexts++;
        return Response.json({ ...context(), steer: steerAvailable
          ? { availability: "available", target: { kind: "turn", turnId: contexts >= 4 ? "current-turn-at-send" : "old-turn" } }
          : { availability: "unavailable" } });
      }
      const body = JSON.parse(init.body as string);
      return Response.json({ mutationId: body.mutationId, operationId: body.mutationId, threadId: THREAD,
        admittedMode: mode, currentMode: mode, status: mode === "queue" ? "queued" : "accepted",
        ...(mode === "queue" ? { queuedInputId: "queued-voice-input" } : {}) });
    });
    const submitted = vi.fn(); await h.runtime.addListener("inputSubmitted", submitted);
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    const requests = h.requests.filter(request => request.path.endsWith("/inputs"));
    expect(requests).toHaveLength(1); expect(contexts).toBe(4);
    expect(JSON.parse(requests[0]!.init.body as string)).toEqual({ mutationId: expect.any(String), text: "Recognized speech.",
      runningPolicy: mode === "steer" ? { mode: "steer", target: { kind: "turn", turnId: "current-turn-at-send" }, onUnavailable: "queue" } : { mode: "queue" } });
    expect((await h.runtime.getState()).errors).toEqual([]); expect(submitted).not.toHaveBeenCalled();
  });

  it.each(["record", "send", "interrupt"] as const)("widget %s survives focus and notification updates and submits only speech in the matching Chat", async action => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false, recognitionEndSilenceMs: 100 }); h.emitPolicy();
    const handoff = vi.fn(); await h.runtime.addListener("composerHandoff", handoff);
    await h.foreground(true, OTHER);
    if (action === "interrupt") {
      const drained = deferred<void>();
      h.playback.finish.mockImplementationOnce(() => drained.promise);
      h.current().callbacks.frame("notification", notification("widget-reply"), h.current().voiceStreamId!);
      await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
      const interactionId = (await h.runtime.getState()).active!.id;
      await expect(h.runtime.recordDuringPlayback({ ...await h.widgetReply(OTHER), interactionId })).rejects.toThrow("changed");
      const reply = { ...await h.widgetReply(), interactionId };
      h.window(true, false); h.emitPolicy();
      await h.runtime.recordDuringPlayback(reply);
      drained.resolve();
    } else if (action === "record") {
      const choose = { ...await h.widgetIdle(), threadId: THREAD };
      h.window(true, false); h.emitPolicy();
      await h.runtime.setNextRecordingTarget(choose);
      const record = { ...await h.widgetIdle(), threadId: THREAD };
      h.window(false); h.emitPolicy();
      await h.runtime.startManualListen(record);
    } else await h.begin();
    await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
    const send = { ...await h.widgetReply(), recordingId: (await h.runtime.getState()).active!.recording!.id };
    h.pcm(); h.window(true); await h.foreground(); h.emitPolicy();
    if (action === "send") await h.runtime.sendRecording(send);
    else if (action === "record") { h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800)); }
    else await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    const inputs = h.requests.filter(request => request.path.endsWith("/inputs"));
    expect(inputs.map(input => input.path)).toEqual([`/api/threads/${THREAD}/inputs`]);
    expect(JSON.parse(inputs[0]!.init.body as string)).toEqual({ mutationId: expect.any(String), text: "Recognized speech.", runningPolicy: { mode: "queue" } });
    expect(handoff).not.toHaveBeenCalled();
  });

  it("keeps Hands-free speech-only after a widget send until the session ends", async () => {
    const h = harness(); await h.enable(); await h.foreground();
    const handoff = vi.fn(); await h.runtime.addListener("composerHandoff", handoff);
    await h.begin(THREAD, true); h.pcm();
    await h.runtime.sendRecording({ ...await h.widgetReply(), recordingId: (await h.runtime.getState()).active!.recording!.id });
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    await h.runtime.setContinuousDictation({ ...await h.command(), recordingId: (await h.runtime.getState()).active!.recording!.id, enabled: false });
    h.pcm(); await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(2);
    expect(handoff).not.toHaveBeenCalled();
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
  });

  it("rejects a widget target, start or send after the checked destination changes", async () => {
    const h = harness(); await h.enable(); await h.foreground();
    const stale = await h.widgetIdle();
    await expect(h.runtime.startManualListen({ ...stale, threadId: OTHER })).rejects.toThrow("changed");
    const changedSettings = { desktopWidget: { ...stale.desktopWidget, expectedSettingsRevision: stale.desktopWidget.expectedSettingsRevision + 1 } };
    await expect(h.runtime.setNextRecordingTarget({ ...stale, ...changedSettings, threadId: THREAD })).rejects.toThrow("changed");
    await expect(h.runtime.startManualListen({ ...stale, ...changedSettings, threadId: THREAD })).rejects.toThrow("changed");
    await h.runtime.setNextRecordingTarget({ ...await h.command(), threadId: OTHER });
    await expect(h.runtime.setNextRecordingTarget({ ...stale, threadId: THREAD })).rejects.toThrow("changed");
    await expect(h.runtime.startManualListen({ ...stale, threadId: THREAD })).rejects.toThrow("changed");
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    await h.begin(); h.pcm();
    const send = { ...await h.widgetReply(), recordingId: (await h.runtime.getState()).active!.recording!.id };
    await h.runtime.retargetActiveRecognition({ ...await h.command(), recordingId: send.recordingId, threadId: OTHER });
    await expect(h.runtime.sendRecording(send)).rejects.toThrow("changed");
    expect(await h.runtime.getState()).toMatchObject({ phase: "listening", active: { recognitionThreadId: OTHER } });
    expect(h.speech.commitRecognition).not.toHaveBeenCalled();
  });

  it("transfers a visible recording to the composer once and holds playback until its send settles", async () => {
    const h = harness(); await h.enable(); await h.foreground();
    const offers: NativeVoiceComposerHandoff[] = [];
    await h.runtime.addListener("composerHandoff", event => offers.push(event));
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(() => expect(offers).toHaveLength(1));
    const input = { ...await h.command(), handoffId: offers[0]!.handoffId };
    await h.runtime.claimComposerHandoff(input);
    await h.runtime.completeComposerHandoff({ ...input, outcome: "accepted", submissionPending: true });
    expect((await h.runtime.getState()).phase).toBe("submitting");
    expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(0);
    await h.runtime.settleComposerSubmission({ ...input, admittedMode: "submit" });
    expect((await h.runtime.getState()).active).toBeNull();
    await h.runtime.settleComposerSubmission({ ...input, admittedMode: "submit" });
    expect((await h.runtime.getState()).active).toBeNull();
  });

  it("never changes a chosen composer send into a direct send when minimized during final recognition", async () => {
    const h = harness(); await h.enable(); await h.foreground();
    const result = deferred<{ transcript: string }>(); h.speech.commitRecognition.mockImplementationOnce(() => result.promise);
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(() => expect(h.speech.commitRecognition).toHaveBeenCalledOnce());
    h.window(false); result.resolve({ transcript: "Do not send outside my composer." });
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(false);
    expect((await h.runtime.getState()).errors.at(-1)?.message).toContain("composer was hidden");
  });

  it("does not retry an uncertain input POST or expose recording recovery", async () => {
    const h = harness(); await h.enable();
    h.request(async path => { if (path.endsWith("/input-context")) return Response.json(context()); throw new Error("reply lost"); });
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(1);
    expect((await h.runtime.getState()).errors.at(-1)?.code).toBe("input_submission_uncertain");
    expect((await h.runtime.getState()).errors.at(-1)?.message).toContain("Nothing will be resent");
    expect((await h.runtime.getState()).recovery).toEqual([]);
    await expect(h.runtime.resumeInput({ ...await h.command(), mutationId: crypto.randomUUID() })).rejects.toThrow("not supported");
  });

  it.each(["stop", "suspend"] as const)("reports an uncertain send when %s interrupts an in-flight input POST", async interruption => {
    const h = harness(); await h.enable(); const pending = deferred<Response>();
    h.request(async path => path.endsWith("/input-context") ? Response.json(context()) : pending.promise);
    const errors = vi.fn(); await h.runtime.addListener("runtimeError", errors);
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(() => expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(true));
    if (interruption === "stop") await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    else h.interrupted();
    pending.reject(new Error("Aborted after upload"));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(errors).toHaveBeenCalledOnce();
    expect(errors.mock.calls[0]![0]).toMatchObject({ code: "input_submission_uncertain", message: expect.stringContaining("Check the thread") });
    expect((await h.runtime.getState()).errors.at(-1)?.message).toContain("Nothing will be resent");
    expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(1);
    expect((await h.runtime.getState()).recovery).toEqual([]);
  });

  it("cancels before the input POST without incorrectly reporting an uncertain send", async () => {
    const h = harness(); await h.enable(); const pending = deferred<Response>(); let contexts = 0;
    h.request(async () => ++contexts === 4 ? pending.promise : Response.json(context()));
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(() => expect(contexts).toBe(4));
    await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    pending.resolve(Response.json(context()));
    await Promise.resolve(); await Promise.resolve();
    expect((await h.runtime.getState()).errors).toEqual([]);
    expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(false);
  });

  it("keeps composer handoff cancellation separate from direct-send uncertainty", async () => {
    const h = harness(); await h.enable(); await h.foreground();
    const handoff = vi.fn(); await h.runtime.addListener("composerHandoff", handoff);
    await h.begin(); h.pcm(); await h.send();
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
    await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    expect((await h.runtime.getState()).errors).toEqual([]);
    expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(false);
  });

  it.each(["other thread", "no thread", "hidden document", "hidden window", "unfocused window"] as const)(
    "drops silent Input completions outside the viewed thread (%s) without reviving them later", async reason => {
      const h = harness(); await h.enable(); h.emitPolicy();
      if (reason === "no thread") await h.runtime.setForegroundContext({ ...await h.command(), visible: true, threadId: null, composerAvailable: false });
      else await h.foreground(reason !== "hidden document", reason === "other thread" ? OTHER : THREAD, false);
      if (reason === "hidden window") h.window(false);
      if (reason === "unfocused window") h.window(true, false);
      const before = (await h.runtime.getState()).retainedVoiceTarget;
      h.current().callbacks.frame("notification", notification("unseen"), h.current().voiceStreamId!);
      expect(await h.runtime.getState()).toMatchObject({ active: null, queue: { count: 0 }, retainedVoiceTarget: before });
      h.window(true); await h.foreground(true, THREAD, false);
      expect(h.requests.filter(r => r.path.endsWith("/input-context"))).toHaveLength(0);
      h.current().callbacks.frame("notification", notification("visible"), h.current().voiceStreamId!);
      await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
      expect((await h.runtime.getState()).active).toMatchObject({ id: "visible", automatic: true, recognitionThreadId: THREAD });
      expect(h.audio.startCapture).toHaveBeenCalledOnce();
      expect(h.speech.speak).not.toHaveBeenCalled();
      await h.foreground(true, OTHER); h.window(false);
      await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
        patch: { recognitionCues: true } });
      expect(await h.runtime.getState()).toMatchObject({ phase: "listening", active: { id: "visible", recognitionThreadId: THREAD } });
    });

  it.each(["navigate", "hide", "blur"] as const)("withdraws Input Auto-listen during microphone preparation on %s", async action => {
    const h = harness(); await h.enable({ recognitionCues: true, keepListeningByDefault: true }); h.emitPolicy(); await h.foreground();
    const cue = deferred<void>(); h.audio.playCue.mockImplementationOnce(() => cue.promise);
    h.current().callbacks.frame("notification", notification("arming"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.audio.playCue).toHaveBeenCalledOnce());
    if (action === "navigate") await h.foreground(true, OTHER);
    else h.window(action === "blur", false);
    expect((await h.runtime.getState()).retainedVoiceTarget?.threadId).toBe(action === "navigate" ? OTHER : THREAD);
    h.window(true); await h.foreground();
    cue.resolve();
    expect(await h.runtime.getState()).toMatchObject({ phase: "idle", active: null, errors: [] });
    expect(h.speech.startRecognition).not.toHaveBeenCalled();
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it.each(["input", "speak"] as const)("preserves explicit replay when an unseen follow-up leaves the %s queue", async audioMode => {
    const h = harness(); await h.enable({ audioMode }); h.emitPolicy();
    await h.foreground(true, audioMode === "input" ? THREAD : OTHER);
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    await h.runtime.speakReply({ ...await h.command(), threadId: OTHER, turnId: "explicit", variant: "full", text: "Play this one." });
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    h.current().callbacks.frame("notification", notification("queued"), h.current().voiceStreamId!);
    expect((await h.runtime.getState()).queue.count).toBe(1);
    if (audioMode === "speak") await h.runtime.updateSettings({ ...await h.command(),
      expectedRevision: (await h.runtime.getState()).settingsRevision, patch: { audioMode: "input" } });
    else await h.foreground(true, OTHER);
    await h.foreground();
    expect(await h.runtime.getState()).toMatchObject({ phase: "speaking", active: { threadId: OTHER }, queue: { count: 0 } });
    expect(h.playback.cancel).not.toHaveBeenCalled();
    drained.resolve();
    await vi.waitFor(async () => expect(await h.runtime.getState()).toMatchObject({ phase: "listening", active: { recognitionThreadId: OTHER } }));
  });

  it.each([true, false])("skips blank replies before announcements, playback or Auto-listen (cleanup=%s)", async cleanSpeechText => {
    const h = harness();
    await h.enable({ audioMode: "speak", readAloud: "messages", announceEvents: true, autoListen: true, cleanSpeechText });
    h.emitPolicy();
    await Promise.resolve(); // Settle the policy's scheduled queue drain before taking the baseline.
    const { callbacks, voiceStreamId } = h.current();
    const before = await h.runtime.getState();
    const requests = h.requests.length;
    const blank = notification("silent");
    blank.payload.assistantResult.final.text = " \u200b\u2060\n";
    callbacks.frame("notification", blank, voiceStreamId!);
    await Promise.resolve();
    expect(await h.runtime.getState()).toEqual(before);
    expect(h.requests).toHaveLength(requests);
    expect(h.audio.createPlayback).not.toHaveBeenCalled();
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    const drained = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => drained.promise);
    callbacks.frame("notification", { ...notification("next"), voice: "speak" }, voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    const speaking = await h.runtime.getState();
    callbacks.frame("notification", { ...blank, sourceEventId: "silent-during-playback" }, voiceStreamId!);
    await Promise.resolve();
    expect(await h.runtime.getState()).toEqual(speaking);
    expect(h.playback.cancel).not.toHaveBeenCalled();
    drained.resolve();
    await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("idle"));
    expect(h.speech.speak.mock.calls.map(([request]) => request.text)).toEqual([cleanSpeechText ? "Done\n\nThe reply." : "Done\nThe reply."]);
    expect(await h.runtime.getState()).toMatchObject({ phase: "idle", queue: { count: 0, droppedCount: 0 }, errors: [] });
  });

  it("waits for physical playback drain before starting automatic microphone capture", async () => {
    const h = harness(); await h.enable({ audioMode: "speak" }); h.emitPolicy();
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    h.current().callbacks.frame("notification", notification("reply-1"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    drained.resolve();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(THREAD);
  });

  it("reads the live summary in the background and follows it with one listen after drain", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "summaries", announceEvents: false });
    h.window(false); h.emitPolicy();
    h.request(async () => Response.json({ ...context(), runState: "idle" }));
    h.current().callbacks.frame("notification", notification("finished"), h.current().voiceStreamId!);
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    h.current().callbacks.frame("notification", summaryNotification("summary"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    expect(h.speech.speak.mock.calls.map(([request]) => request.text)).toEqual(["Condensed reply."]);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    drained.resolve(); await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    h.current().callbacks.frame("notification", summaryNotification("another-publication"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
  });

  it("speaks a full override with ordinary completion voice off and leaves the microphone closed", async () => {
    const h = harness();
    await h.enable({ audioMode: "speak", announceEvents: true, readAloud: "summaries" });
    h.window(false);
    const configured = policy();
    configured.settings.delivery["turn.completed"].voice = "none";
    const stream = h.current().voiceStreamId!;
    h.current().callbacks.frame("notification_policy", configured, stream);
    h.current().callbacks.notificationsChanged(true);
    h.current().callbacks.frame("notification", { ...notification("thread-answer"), voice: "speak", recognitionTarget: undefined,
      playbackOverride: { announceEvents: false, readAloud: "messages" } }, stream);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.speak.mock.calls.map(([request]) => request.text)).toEqual(["The reply."]);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it.each(["direct", "summary"] as const)("opens the mic once for a full override and a summary of the same turn when %s drains first", async first => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "summaries", announceEvents: false });
    h.window(false); h.emitPolicy();
    h.request(async () => Response.json({ ...context(), runState: "idle" }));
    const stream = h.current().voiceStreamId!;
    const completion = notification("direct");
    const marked = { ...completion, playbackOverride: { announceEvents: false, readAloud: "messages" }, payload: { ...completion.payload,
      assistantResult: { partial: { text: "Draft." }, final: { text: "Direct **answer**." } } } };
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    h.current().callbacks.frame("notification", notification("ordinary"), stream);
    const summary = summaryNotification("publication");
    const notices = first === "direct" ? [marked, summary] : [summary, marked];
    h.current().callbacks.frame("notification", notices[0], stream);
    h.current().callbacks.frame("notification", notices[0], stream);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    const expectedTexts = first === "direct" ? ["Direct answer.", "Condensed reply."] : ["Condensed reply.", "Direct answer."];
    expect(h.speech.speak.mock.calls.map(([request]) => request.text)).toEqual([expectedTexts[0]]);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    drained.resolve(); await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    h.current().callbacks.frame("notification", notices[1], stream);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.speak.mock.calls.map(([request]) => request.text)).toEqual(expectedTexts);
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
  });

  it.each([THREAD, null])("discards stale automatic playback on thread policy change %s and preserves manual replays", async threadId => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "none", announceEvents: false, autoListen: false });
    h.emitPolicy();
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    const stream = h.current().voiceStreamId!;
    const full = { ...notification("first"), playbackOverride: { readAloud: "messages", announceEvents: false } };
    h.current().callbacks.frame("notification", full, stream);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    h.current().callbacks.frame("notification", { ...full, sourceEventId: "queued" }, stream);
    await h.runtime.speakReply({ ...await h.command(), threadId: THREAD, threadTitle: "Thread", turnId: "turn-1",
      variant: "full", text: "Manual playback" });
    h.current().callbacks.frame("thread_playback_changed", { threadId: OTHER, revision: 2 }, stream);
    expect((await h.runtime.getState()).queue.count).toBe(2);
    h.current().callbacks.frame("thread_playback_changed", { threadId, revision: 3 }, stream);
    drained.resolve();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.speak.mock.calls.map(([request]) => request.text)).toEqual(["The reply.", "Manual playback"]);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("invalidates an inherited reply when an override is set, including during the follow-up start cue", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "none", announceEvents: true, recognitionCues: true });
    h.emitPolicy();
    const cue = deferred<void>(); h.audio.playCue.mockImplementationOnce(() => cue.promise);
    const stream = h.current().voiceStreamId!;
    h.current().callbacks.frame("notification", notification("inherited"), stream);
    await vi.waitFor(() => expect(h.audio.playCue).toHaveBeenCalledOnce());
    expect(h.speech.speak.mock.calls.map(([request]) => request.text)).toEqual(["Done"]);
    h.current().callbacks.frame("thread_playback_changed", { threadId: null, revision: 1 }, stream);
    expect((await h.runtime.getState()).active).not.toBeNull();
    h.current().callbacks.frame("thread_playback_changed", { threadId: THREAD, revision: 2 }, stream);
    cue.resolve(); await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("speaks the exact settled failed turn but requires separate input authority to open its microphone", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "summaries", announceEvents: false }); h.emitPolicy();
    let sourceTurnId = "turn-1";
    h.request(async () => Response.json({ ...context(), sourceTurnId, runState: "failed", automaticListenEligible: false }));
    const summary = summaryNotification("failed-summary");
    summary.payload.turn.outcome = "failed";
    h.current().callbacks.frame("notification", summary, h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.speak.mock.calls.map(([request]) => request.text)).toEqual(["Condensed reply."]);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    sourceTurnId = "turn-2";
    h.current().callbacks.frame("notification", { ...summary, sourceEventId: "stale-failed-summary" }, h.current().voiceStreamId!);
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.playback.finish).toHaveBeenCalledOnce();
  });

  it("validates the UTF-8 Full replay limit and speaks its explicit truncation marker", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false, cleanSpeechText: false });
    const text = "🔈".repeat(16_384);
    const request = { ...await h.command(), threadId: THREAD, turnId: "long-reply", variant: "full" as const, text, truncated: true as const };
    await expect(h.runtime.speakReply({ ...request, text: text + "!" })).rejects.toThrow();
    await h.runtime.speakReply(request);
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    const chunks = h.speech.speak.mock.calls.map(([synth]) => synth.text);
    expect(chunks.join("").trimEnd()).toMatch(/The remaining response was truncated\.$/);
    expect(chunks.join("").replace("The remaining response was truncated.", "").trim()).toBe(text);
  });

  it.each(["new turn", "new input", "unavailable", "busy"] as const)("skips summary speech when source evidence shows %s", async reason => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "summaries" }); h.emitPolicy();
    h.request(async () => reason === "unavailable" ? new Response(null, { status: 404 })
      : Response.json({ ...context(), runState: reason === "busy" ? "running" : "idle",
        sourceTurnId: reason === "new turn" ? "turn-2" : "turn-1", userInputRevision: reason === "new input" ? 2 : 1 }));
    h.current().callbacks.frame("notification", summaryNotification("stale"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.requests.some(request => request.path.endsWith("/input-context"))).toBe(true));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.speak).not.toHaveBeenCalled(); expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("reports external link commands as unsupported", async () => {
    const h = harness(); await h.runtime.setConnection(BINDING);
    await expect(h.current().callbacks.command({ id: crypto.randomUUID(), action: "open_url", sourceThreadId: THREAD,
      sourceTurnId: "turn", url: "https://store.example/", expiresAt: Date.now() + 60_000 }))
      .resolves.toMatchObject({ status: "noop", reason: "open_url_unsupported" });
  });

  it("rechecks the source after summary playback and honors a settled end action", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "summaries" }); h.emitPolicy();
    let latest = "turn-1";
    h.request(async () => Response.json({ ...context(), runState: "idle", sourceTurnId: latest }));
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    h.current().callbacks.frame("notification", summaryNotification("summary"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    latest = "turn-2"; drained.resolve();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    latest = "turn-1";
    const command: ClientCommand = { id: crypto.randomUUID(), action: "end_interaction", sourceThreadId: THREAD, sourceTurnId: latest, expiresAt: Date.now() + 60_000 };
    await h.current().callbacks.command(command);
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: null, replyStreamIds: [] });
    h.current().callbacks.frame("notification", summaryNotification("ended-source"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it.each(["end_interaction", "switch_thread"] as const)("settling %s releases a playing summary and still waits for the original completion", async action => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "summaries", autoListen: false });
    await h.foreground(); h.emitPolicy(); h.request(async () => Response.json({ ...context(), runState: "idle" }));
    const opened = vi.fn(); await h.runtime.addListener("openThread", opened);
    const summaryDrain = deferred<void>(), originalDrain = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => summaryDrain.promise).mockImplementationOnce(() => originalDrain.promise);
    const stream = h.current().voiceStreamId!;
    h.current().callbacks.frame("notification", summaryNotification("playing-summary"), stream);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    const command: ClientCommand = { id: crypto.randomUUID(), action, sourceThreadId: THREAD, sourceTurnId: "turn-1",
      ...(action === "switch_thread" ? { threadId: OTHER, listen: false } : {}), expiresAt: Date.now() + 60_000 };
    expect((await h.current().callbacks.command(command)).status).toBe("accepted");
    h.current().callbacks.frame("notification", summaryNotification("pending-control-summary"), stream);
    expect((await h.runtime.getState()).queue.count).toBe(0);
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: "original", replyStreamIds: [stream] });
    await vi.waitFor(() => expect(h.speech.cancel).toHaveBeenCalledOnce());
    expect((await h.runtime.getState()).active).toBeNull();
    expect(opened).not.toHaveBeenCalled();
    h.current().callbacks.frame("notification", notification("original"), stream);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(2));
    summaryDrain.resolve();
    expect((await h.runtime.getState()).active?.id).toBe("original");
    expect(opened).not.toHaveBeenCalled();
    originalDrain.resolve();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(opened).toHaveBeenCalledTimes(action === "switch_thread" ? 1 : 0);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("drops queued and incoming source summaries during a deferred switch and preserves another thread’s playback", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", readAloud: "summaries", autoListen: false });
    await h.foreground(); h.emitPolicy();
    h.request(async path => Response.json({ ...context(decodeURIComponent(path.split("/")[3]!)), runState: "idle" }));
    const opened = vi.fn(); await h.runtime.addListener("openThread", opened);
    const unrelatedDrain = deferred<void>(); h.playback.finish.mockImplementationOnce(() => unrelatedDrain.promise);
    const stream = h.current().voiceStreamId!;
    const separate = (id: string) => {
      const notice = summaryNotification(id);
      notice.payload.thread.id = OTHER; notice.recognitionTarget.threadId = OTHER;
      return notice;
    };
    h.current().callbacks.frame("notification", separate("unrelated-playing"), stream);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    h.current().callbacks.frame("notification", summaryNotification("queued-before-switch"), stream);
    expect((await h.runtime.getState()).queue.count).toBe(1);
    const command: ClientCommand = { id: crypto.randomUUID(), action: "switch_thread", sourceThreadId: THREAD, sourceTurnId: "turn-1",
      threadId: OTHER, listen: false, expiresAt: Date.now() + 60_000 };
    await h.current().callbacks.command(command);
    h.current().callbacks.frame("notification", summaryNotification("summary-after-switch"), stream);
    expect((await h.runtime.getState()).queue.count).toBe(0);
    h.current().callbacks.frame("notification", separate("unrelated-queued"), stream);
    expect((await h.runtime.getState()).queue.count).toBe(1);
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: null, replyStreamIds: [] });
    expect((await h.runtime.getState()).active?.id).toBe("unrelated-playing");
    expect(h.speech.cancel).not.toHaveBeenCalled();
    unrelatedDrain.resolve();
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    h.current().callbacks.frame("notification", summaryNotification("summary-after-switch"), stream);
    expect((await h.runtime.getState()).active).toBeNull();
    expect(h.playback.finish).toHaveBeenCalledTimes(2);
  });

  it("Stop cancels playback and cannot be undone by a late audio drain callback", async () => {
    const h = harness(); await h.enable({ audioMode: "speak" }); h.emitPolicy();
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    h.current().callbacks.frame("notification", notification("reply-stop"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    const state = await h.runtime.getState(); await h.runtime.stopPlayback({ ...await h.command(), interactionId: state.active!.id });
    drained.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(h.audio.startCapture).not.toHaveBeenCalled(); expect(h.playback.cancel).toHaveBeenCalled();
  });

  it("keeps spoken replies in FIFO order and Next advances without listening to the skipped reply", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", announceEvents: false, readAloud: "messages", autoListen: false }); h.emitPolicy();
    const first = deferred<void>(), second = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const reply = (id: string, text: string) => {
      const value = notification(id); value.payload.assistantResult.final.text = text;
      h.current().callbacks.frame("notification", value, h.current().voiceStreamId!);
    };
    reply("first", "First reply.");
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(1));
    reply("second", "Second reply."); reply("third", "Third reply.");
    expect((await h.runtime.getState()).queue.count).toBe(2);
    await h.runtime.skipCurrentPlayback({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(2));
    expect((await h.runtime.getState()).queue.count).toBe(1);
    first.resolve(); second.resolve();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.speak.mock.calls.map(([call]) => call.text)).toEqual(["First reply.", "Second reply.", "Third reply."]);
    expect((await h.runtime.getState()).queue.count).toBe(0); expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("suppresses a stale completion before synthesis or automatic listening", async () => {
    const h = harness(); await h.enable({ audioMode: "speak" }); h.emitPolicy();
    h.request(async () => Response.json({ ...context(), userInputRevision: 2 }));
    h.current().callbacks.frame("notification", notification("stale-reply"), h.current().voiceStreamId!);
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.speak).not.toHaveBeenCalled(); expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("cancels a pending recognition handshake without opening the microphone on its late result", async () => {
    const h = harness(); await h.enable(); const ready = deferred<{ maxBufferBytes: number; maxRecordingSeconds: number; maxSessionSeconds: number }>();
    h.speech.startRecognition.mockImplementationOnce(() => ready.promise);
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD });
    await vi.waitFor(() => expect(h.speech.startRecognition).toHaveBeenCalledOnce());
    const state = await h.runtime.getState(); await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: state.active!.id });
    ready.resolve({ maxBufferBytes: 2_880_000, maxRecordingSeconds: 60, maxSessionSeconds: 3600 });
    await Promise.resolve(); await Promise.resolve();
    expect(h.audio.startCapture).not.toHaveBeenCalled(); expect(h.speech.cancel).toHaveBeenCalled();
  });

  it("continues a held recording through silence and sends literal stop text only after explicit Send", async () => {
    const h = harness(); await h.enable({ keepListeningByDefault: true, recognitionEndSilenceMs: 100, recognizeStopCommand: true });
    h.speech.commitRecognition.mockResolvedValue({ transcript: "stop" });
    await h.begin(); h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
    expect((await h.runtime.getState()).phase).toBe("listening");
    await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(JSON.parse(h.requests.find(request => request.path.endsWith("/inputs"))!.init.body as string).text).toBe("stop");
  });

  it("finalizes a held recording once at its configured maximum duration", async () => {
    const h = harness(); await h.enable({ keepListeningByDefault: true, longDictationTimeoutMs: 60_000 });
    vi.useFakeTimers();
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD });
    await vi.advanceTimersByTimeAsync(0);
    expect((await h.runtime.getState()).phase).toBe("listening"); h.pcm();
    await vi.advanceTimersByTimeAsync(59_999);
    expect((await h.runtime.getState()).phase).toBe("listening");
    await vi.advanceTimersByTimeAsync(1);
    expect((await h.runtime.getState()).active).toBeNull();
    expect(h.speech.commitRecognition).toHaveBeenCalledOnce();
    expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.speech.startRecognition).toHaveBeenCalledOnce();
    expect(h.requests.filter(request => request.path.endsWith("/inputs"))).toHaveLength(1);
  });

  it("stops a failed live recognition without reopening the microphone or sending partial text", async () => {
    const h = harness(); await h.enable({ keepListeningByDefault: true }); await h.begin(); h.pcm();
    const requestId = h.speech.startRecognition.mock.calls[0]![0].requestId;
    h.recognitionError(requestId);
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.stopCapture).toHaveBeenCalled(); expect(h.speech.cancel).toHaveBeenCalledWith({ requestId });
    expect(h.speech.startRecognition).toHaveBeenCalledOnce(); expect(h.audio.startCapture).toHaveBeenCalledOnce();
    expect(h.speech.commitRecognition).not.toHaveBeenCalled();
    expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(false);
    expect((await h.runtime.getState()).recordingRecovery).toBeNull();
    expect((await h.runtime.getState()).errors.at(-1)?.message).toBe("Speech connection stopped.");
  });

  it.each(["manual", "automatic"] as const)("ends an unanswered %s recording quietly with its completion cue", async kind => {
    const h = harness(); await h.enable({ recognitionStartTimeoutMs: 100, recognitionCues: true });
    const errors = vi.fn(); await h.runtime.addListener("runtimeError", errors);
    if (kind === "manual") await h.begin();
    else {
      await h.foreground(true, THREAD, false);
      h.emitPolicy(); h.current().callbacks.frame("notification", notification("unanswered-followup"), h.current().voiceStreamId!);
      await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
    }
    h.pcm(new Uint8Array(4800));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(errors).not.toHaveBeenCalled(); expect((await h.runtime.getState()).errors).toEqual([]);
    expect(h.audio.playCue).toHaveBeenCalledWith("failure", 1, expect.any(AbortSignal));
    expect(h.speech.commitRecognition).not.toHaveBeenCalled();
    expect(h.requests.some(request => request.path.endsWith("/inputs"))).toBe(false);
  });

  it("flushes the final microphone tail exactly once at Send", async () => {
    const h = harness(); await h.enable(); await h.begin();
    h.audio.stopCapture.mockImplementationOnce(async () => { h.pcm(microphonePcm().slice(0, 2000)); });
    await h.send();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.speech.appendAudio).toHaveBeenCalledOnce();
    const decoded = Uint8Array.from(atob(h.speech.appendAudio.mock.calls[0]![0].pcm), character => character.charCodeAt(0));
    expect(decoded.byteLength).toBe(4800); expect(decoded.slice(0, 2000)).toEqual(microphonePcm().slice(0, 2000));
    expect(decoded.slice(2000).every(value => value === 0)).toBe(true);
  });

  it("executes registered navigation controls while voice is Off", async () => {
    const h = harness(); await h.runtime.setConnection(BINDING); await h.foreground();
    const opened = vi.fn(); await h.runtime.addListener("openThread", opened);
    const command: ClientCommand = { id: crypto.randomUUID(), action: "switch_thread", sourceThreadId: THREAD, sourceTurnId: "turn-1", threadId: OTHER, listen: false, expiresAt: Date.now() + 60_000 };
    expect((await h.current().callbacks.command(command)).status).toBe("accepted");
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: null, replyStreamIds: [] });
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    expect(opened.mock.calls[0]![0].threadId).toBe(OTHER); expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("end_interaction suppresses its source follow-up after reply drain without interrupting unrelated playback", async () => {
    const h = harness(); await h.enable({ audioMode: "speak" }); h.emitPolicy();
    const command: ClientCommand = { id: crypto.randomUUID(), action: "end_interaction", sourceThreadId: THREAD, sourceTurnId: "turn-1", expiresAt: Date.now() + 60_000 };
    expect((await h.current().callbacks.command(command)).status).toBe("accepted");
    h.current().callbacks.frame("notification", notification("end-reply"), h.current().voiceStreamId!);
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: "end-reply", replyStreamIds: [h.current().voiceStreamId!] });
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it.each(["settings", "credentials"] as const)("releases a settled listen control when %s changes discard its queued reply", async change => {
    const h = harness(); await h.enable({ audioMode: "speak" }); await h.foreground(); h.emitPolicy();
    await h.begin();
    const opened = vi.fn(); await h.runtime.addListener("openThread", opened);
    const command: ClientCommand = { id: crypto.randomUUID(), action: "switch_thread", sourceThreadId: THREAD, sourceTurnId: "turn-1",
      threadId: OTHER, listen: true, expiresAt: Date.now() + 60_000 };
    await h.current().callbacks.command(command);
    h.current().callbacks.frame("notification", notification("discarded-reply-barrier"), h.current().voiceStreamId!);
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: "discarded-reply-barrier", replyStreamIds: [h.current().voiceStreamId!] });
    expect((await h.runtime.getState()).queue.count).toBe(1); expect(opened).not.toHaveBeenCalled();
    if (change === "settings") await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision, patch: { ttsVoice: "new-voice" } });
    else await h.runtime.openSpeechCredentialDialog(await h.command());
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(opened.mock.calls[0]![0].threadId).toBe(OTHER);
    expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(OTHER);
    expect((await h.runtime.getState()).queue.count).toBe(0); expect(h.speech.speak).not.toHaveBeenCalled();
  });

  it("manual navigation supersedes a pending agent listen", async () => {
    const h = harness(); await h.enable(); await h.foreground();
    const command: ClientCommand = { id: crypto.randomUUID(), action: "switch_thread", sourceThreadId: THREAD, sourceTurnId: "turn-1", threadId: THREAD, listen: true, expiresAt: Date.now() + 60_000 };
    await h.current().callbacks.command(command); await h.foreground(true, OTHER);
    expect((await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: null, replyStreamIds: [] })).status).toBe("noop");
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("drains queued replies after navigation cancels an agent listen that is still validating", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false }); await h.foreground(); h.emitPolicy();
    const pending = deferred<Response>();
    h.request(async path => path.includes(OTHER) ? pending.promise : Response.json(context()));
    const command: ClientCommand = { id: crypto.randomUUID(), action: "switch_thread", sourceThreadId: THREAD, sourceTurnId: "turn-1",
      threadId: OTHER, listen: true, expiresAt: Date.now() + 60_000 };
    await h.current().callbacks.command(command);
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: null, replyStreamIds: [] });
    await vi.waitFor(() => expect(h.requests.some(request => request.path.includes(OTHER))).toBe(true));
    await h.foreground(true, OTHER);
    h.current().callbacks.frame("notification", notification("queued-during-listen"), h.current().voiceStreamId!);
    expect((await h.runtime.getState()).queue.count).toBe(1);
    await h.foreground(true, THREAD);
    await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledOnce());
    pending.resolve(Response.json(context(OTHER)));
    await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect((await h.runtime.getState()).queue.count).toBe(0); expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("fences a control settings response that finishes after connection replacement", async () => {
    const h = harness(); await h.enable();
    const delayed = deferred<Response>(); h.request(() => delayed.promise);
    const state = await h.runtime.getState();
    const command: ClientCommand = { id: crypto.randomUUID(), action: "settings.update", sourceThreadId: THREAD, sourceTurnId: "turn-1", expiresAt: Date.now() + 60_000,
      expectedRevision: state.settingsRevision, patch: { voiceThreadId: THREAD } };
    const response = h.current().callbacks.command(command);
    await h.runtime.setConnection({ ...BINDING, profileId: "other-profile" });
    delayed.resolve(Response.json(context()));
    expect((await response).status).toBe("failed");
    expect((await h.runtime.getState()).settings.voiceThreadId).toBeNull();
    await expect(h.runtime.startManualListen({ expectedConnectionGeneration: state.connectionGeneration, threadId: THREAD })).rejects.toThrow("connection changed");
  });

  it("keeps explicit input available after a notification outage and never reconnects itself", async () => {
    const h = harness(); await h.enable(); h.emitPolicy();
    h.current().callbacks.notificationsChanged(false); h.current().callbacks.failed("notification_stream_unavailable");
    const state = await h.runtime.getState();
    expect(state.ready).toBe(false); expect(state.actions.canStart).toBe(true); expect(state.actions.canResume).toBe(true);
    await h.begin(); expect(h.connections).toHaveLength(1);
  });

  it("cleans partially registered native listeners before an explicit reconnect", async () => {
    const h = harness(); h.speech.getWindowState.mockRejectedValueOnce(new Error("bridge unavailable"));
    await h.runtime.setConnection(BINDING);
    expect(h.handles).toHaveLength(4); expect(h.handles.every(handle => handle.remove.mock.calls.length === 1)).toBe(true);
    await h.runtime.setConnection({ ...BINDING, reconnect: true });
    expect(h.speech.addAudioListener).toHaveBeenCalledTimes(2);
  });

  it("exports bounded content-free diagnostics in the shared schema", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", autoListen: false });
    await h.runtime.setDiagnosticsEnabled({ enabled: true }); h.emitPolicy();
    h.current().callbacks.frame("notification", notification("diagnostic-notice"), h.current().voiceStreamId!);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    const diagnostics = nativeVoiceDiagnosticsSchema.parse(await h.runtime.readDiagnostics());
    expect(diagnostics.entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(diagnostics)).not.toContain("The reply"); expect(JSON.stringify(diagnostics)).not.toContain(REGISTRATION.connectionToken);
  });
});

describe("continuous dictation navigation", () => {
  it("follows a visible thread before speech, resets the silence clock and freezes that destination once speech starts", async () => {
    const h = harness(); await h.enable({ recognitionStartTimeoutMs: 1000, pinDefaultVoiceThread: true, voiceThreadId: THREAD });
    await h.foreground(true, THREAD, false); await h.begin(THREAD, true);
    const first = (await h.runtime.getState()).active!.recording!.id;
    for (let i = 0; i < 9; i++) h.pcm(new Uint8Array(4800));
    await h.foreground(true, OTHER, false);
    await vi.waitFor(async () => expect(await h.runtime.getState()).toMatchObject({
      actions: { canSend: true }, active: { recognitionThreadId: OTHER, recording: { id: first } },
    }));
    for (let i = 0; i < 9; i++) h.pcm(new Uint8Array(4800));
    expect((await h.runtime.getState()).phase).toBe("listening");
    h.pcm();
    await h.foreground(true, THREAD, false);
    expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(OTHER);
    await h.send();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(h.requests.filter(r => r.path.endsWith("/inputs")).map(r => r.path)).toEqual(["/api/threads/" + OTHER + "/inputs"]);
    expect((await h.runtime.getState()).active).toMatchObject({ continuous: true, recognitionThreadId: THREAD });
  });

  it("cancels stale arming checks and ignores hidden and minimized route changes", async () => {
    const h = harness(); await h.enable({ recognitionCues: true }); await h.foreground(true, THREAD);
    const cue = deferred<void>(); h.audio.playCue.mockImplementationOnce(() => cue.promise);
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD, continuous: true });
    await vi.waitFor(() => expect(h.audio.playCue).toHaveBeenCalledOnce());
    await h.foreground(true, OTHER);
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    cue.resolve();
    await h.foreground(false, THREAD);
    h.window(false); await h.foreground(true, THREAD);
    expect((await h.runtime.getState()).active).toMatchObject({ continuous: true, recognitionThreadId: OTHER });
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
  });

  it.each(["valid", "blocked", "cancelled"] as const)("keeps endpoint delivery behind the newest silent navigation validation (%s)", async outcome => {
    const h = harness(); await h.enable({ recognitionEndSilenceMs: 100 }); await h.foreground(true, THREAD, false); await h.begin(THREAD, true);
    const older = deferred<Response>(), latest = deferred<Response>();
    const third = "fa6dc208-96e1-48dc-b234-33998c1b419d";
    let checked = false;
    h.request(async (path, init) => {
      if (path.endsWith("/input-context")) {
        if (path.includes(OTHER)) return older.promise;
        if (!checked) { checked = true; return latest.promise; }
        return Response.json(context(third));
      }
      const { mutationId } = JSON.parse(init.body as string);
      return Response.json({ mutationId, operationId: mutationId, threadId: third, admittedMode: "queue", currentMode: "queue", status: "queued" });
    });
    await h.foreground(true, OTHER, false); await h.foreground(true, third, false);
    h.pcm(); h.pcm(new Uint8Array(4800)); h.pcm(new Uint8Array(4800));
    older.resolve(Response.json(context(OTHER)));
    const state = await h.runtime.getState();
    expect(state.active?.recognitionThreadId).toBe(third);
    expect(state.actions.canSend).toBe(false);
    expect(h.speech.commitRecognition).not.toHaveBeenCalled();
    if (outcome === "cancelled") await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: state.active!.id });
    latest.resolve(Response.json({ ...context(third), manualListenStatus: outcome === "blocked" ? "unavailable" : "ready" }));
    if (outcome === "valid") await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    else await vi.waitFor(async () => expect((await h.runtime.getState()).active).toBeNull());
    expect(h.requests.filter(r => r.path.endsWith("/inputs")).map(r => r.path)).toEqual(outcome === "valid" ? ["/api/threads/" + third + "/inputs"] : []);
  });

  describe.each(["silent", "after speech"] as const)("%s navigation", timing => {
    it.each(["attached", "changed", "unavailable", "error", "stopped"] as const)(
      "retries only while the selected input revision is stable (%s)", async result => {
        const h = harness(); await h.enable(); await h.foreground(true, THREAD, false); await h.begin(THREAD, true);
        let checks = 0;
        h.request(async (path, init) => {
          if (path.endsWith("/inputs")) {
            const { mutationId } = JSON.parse(init.body as string);
            return Response.json({ mutationId, operationId: mutationId, threadId: THREAD,
              admittedMode: "submit", currentMode: "submit", status: "accepted" });
          }
          if (!path.includes(OTHER)) return Response.json(context());
          checks++;
          if (result === "error") return new Response(null, { status: 503 });
          return Response.json({ ...context(OTHER), manualListenStatus: result === "unavailable" ? "unavailable" : checks > 8 ? "ready" : "initializing",
            userInputRevision: result === "changed" && checks > 1 ? 2 : 1 });
        });
        vi.useFakeTimers();
        if (timing === "after speech") h.pcm();
        await h.foreground(true, OTHER, false);
        if (timing === "after speech") await h.send();
        await vi.advanceTimersByTimeAsync(249);
        expect(checks).toBe(1);
        const pending = await h.runtime.getState();
        expect(pending.actions.canSend).toBe(false);
        if (result === "stopped") await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: pending.active!.id });
        if (result === "unavailable") expect(pending.active).toBeNull();
        await vi.advanceTimersByTimeAsync(5000);
        const state = await h.runtime.getState();
        if (result === "attached") {
          expect(state.active).toMatchObject({ continuous: true, recognitionThreadId: OTHER });
          expect(state.actions.canSend).toBe(true);
        } else {
          expect(state.active).toBeNull();
          expect(checks).toBe(result === "changed" ? 2 : 1);
        }
        expect(h.audio.startCapture).toHaveBeenCalledTimes(timing === "after speech" && result === "attached" ? 2 : 1);
      });
  });

  it.each(["silent", "speaking"] as const)("keeps capture during a cold switch and defers the endpoint (%s)", async input => {
    const h = harness(); await h.enable({ recognitionStartTimeoutMs: 1000, recognitionEndSilenceMs: 100 });
    await h.foreground(true, THREAD, false); await h.begin(THREAD, true);
    const original = (await h.runtime.getState()).active!.recording!.id;
    let ready = false;
    h.request(async (path, init) => {
      if (path.endsWith("/input-context")) return Response.json({ ...context(OTHER), manualListenStatus: ready ? "ready" : "initializing" });
      const { mutationId } = JSON.parse(init.body as string);
      return Response.json({ mutationId, operationId: mutationId, threadId: OTHER, admittedMode: "queue", currentMode: "queue", status: "queued" });
    });
    vi.useFakeTimers();
    await h.foreground(true, OTHER, false);
    for (let i = 0; i < 40; i++) h.pcm(new Uint8Array(4800));
    if (input === "speaking") { h.pcm(); h.pcm(new Uint8Array(4800)); }
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await h.runtime.getState()).toMatchObject({ phase: input === "silent" ? "listening" : "recognizing", actions: { canSend: false },
      active: { recognitionThreadId: OTHER, recording: { id: original } } });
    expect(h.audio.stopCapture).toHaveBeenCalledTimes(input === "speaking" ? 1 : 0);
    expect(h.speech.commitRecognition).not.toHaveBeenCalled();
    expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
    ready = true;
    await vi.advanceTimersByTimeAsync(500);
    if (input === "silent") {
      for (let i = 0; i < 9; i++) h.pcm(new Uint8Array(4800));
      expect((await h.runtime.getState()).actions.canSend).toBe(true);
      h.pcm(new Uint8Array(4800));
      await vi.advanceTimersByTimeAsync(0);
      expect((await h.runtime.getState()).active).toBeNull();
      expect(h.audio.startCapture).toHaveBeenCalledOnce();
    } else {
      expect(h.requests.filter(r => r.path.endsWith("/inputs")).map(r => r.path)).toEqual(["/api/threads/" + OTHER + "/inputs"]);
      expect(h.audio.startCapture).toHaveBeenCalledTimes(2);
    }
  });

  it("stops held capture at its own time limit and waits for the destination before sending once", async () => {
    const h = harness(); await h.enable({ keepListeningByDefault: true, longDictationTimeoutMs: 60_000 });
    await h.foreground(true, THREAD, false);
    vi.useFakeTimers();
    await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD, continuous: true });
    await vi.advanceTimersByTimeAsync(58_000);
    const pending = deferred<Response>();
    vi.spyOn(h.current(), "request").mockImplementationOnce(() => pending.promise);
    await h.foreground(true, OTHER, false);
    h.pcm();
    expect((await h.runtime.getState()).actions.canSend).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await h.runtime.getState()).phase).toBe("recognizing");
    expect(h.audio.stopCapture).toHaveBeenCalledOnce();
    expect(h.speech.commitRecognition).not.toHaveBeenCalled();
    pending.resolve(Response.json(context(OTHER)));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.speech.commitRecognition).toHaveBeenCalledOnce();
    expect(h.requests.filter(r => r.path.endsWith("/inputs")).map(r => r.path)).toEqual(["/api/threads/" + OTHER + "/inputs"]);
    expect((await h.runtime.getState()).active).toBeNull();
  });

  it("gives a second silent switch its own deadline and ignores the superseded request", async () => {
    const h = harness(); await h.enable(); await h.foreground(true, THREAD, false); await h.begin(THREAD, true);
    const old = deferred<Response>();
    let ready = false;
    h.request(async path => path.includes(OTHER) ? old.promise
      : Response.json({ ...context(THREAD), manualListenStatus: ready ? "ready" : "initializing" }));
    vi.useFakeTimers();
    await h.foreground(true, OTHER, false);
    const signal = h.requests.at(-1)!.init.signal;
    await vi.advanceTimersByTimeAsync(8_000);
    await h.foreground(true, THREAD, false);
    expect(signal?.aborted).toBe(true);
    old.resolve(Response.json(context(OTHER)));
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(THREAD);
    ready = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await h.runtime.getState()).toMatchObject({ phase: "listening", actions: { canSend: true },
      active: { continuous: true, recognitionThreadId: THREAD } });
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
  });

  it.each(["initializing", "stalled", "after cue", "before capture"] as const)(
    "bounds the whole navigation to ten seconds and rejects late permission (%s)", async stage => {
      const h = harness(); await h.enable({ recognitionCues: true });
      await h.foreground(true, THREAD, false); await h.begin(THREAD, true);
      const late = deferred<Response>(), preflight = deferred<Response>();
      let checks = 0;
      h.request(async path => {
        if (path.endsWith("/inputs")) throw new Error("Unexpected submission");
        if (path.includes(THREAD)) return preflight.promise;
        checks++;
        if (stage === "initializing") return Response.json({ ...context(OTHER), manualListenStatus: "initializing" });
        if (stage === "after cue" || stage === "before capture") {
          if (checks === 1) return Response.json({ ...context(OTHER), manualListenStatus: "initializing" });
          if (checks === 2 || stage === "before capture" && checks === 3) return Response.json(context(OTHER));
        }
        return late.promise;
      });
      vi.useFakeTimers();
      if (stage === "after cue" || stage === "before capture") {
        // Switch again while the first check still owns the mic startup slot.
        await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
        await h.runtime.startManualListen({ ...await h.command(), threadId: THREAD, continuous: true });
        await h.foreground(true, OTHER, false);
        preflight.resolve(Response.json(context()));
      } else {
        await h.foreground(true, OTHER, false); h.pcm();
      }
      await vi.advanceTimersByTimeAsync(9_999);
      expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(OTHER);
      expect(checks).toBe(stage === "initializing" ? 21 : stage === "stalled" ? 1 : stage === "after cue" ? 3 : 4);
      const request = h.requests.at(-1)!;
      await vi.advanceTimersByTimeAsync(1);
      expect((await h.runtime.getState()).active).toBeNull();
      if (stage !== "initializing") expect(request.init.signal?.aborted).toBe(true);
      late.resolve(Response.json(context(OTHER)));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.audio.startCapture).toHaveBeenCalledOnce();
      expect(h.requests.filter(r => r.path.endsWith("/inputs"))).toHaveLength(0);
    });

  it("lets an explicit target move speech and supersede the next visible destination", async () => {
    const h = harness(); await h.enable(); await h.foreground(true, THREAD, false); await h.begin(THREAD, true); h.pcm();
    await h.foreground(true, OTHER, false);
    const explicit = "ea295eef-b90d-4bd9-aab1-2a88901fdcbf";
    await h.runtime.retargetActiveRecognition({ ...await h.command(), recordingId: (await h.runtime.getState()).active!.recording!.id, threadId: explicit });
    await h.send();
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(h.requests.filter(r => r.path.endsWith("/inputs")).map(r => r.path)).toEqual(["/api/threads/" + explicit + "/inputs"]);
    expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(explicit);
  });

  it("gives a manual target a fresh speech interval after a longer silent startup", async () => {
    const h = harness(); await h.enable({ recognitionStartTimeoutMs: 1000 });
    await h.foreground(true, THREAD, false); await h.begin(THREAD, true);
    const picked = "0959b3c9-c08f-4437-8cf1-18b28532a41f";
    const ready = deferred<Response>();
    h.request(async path => path.includes(picked) ? ready.promise
      : Response.json({ ...context(OTHER), manualListenStatus: "initializing" }));
    vi.useFakeTimers();
    const pending = await h.foreground(true, OTHER, false);
    for (let i = 0; i < 20; i++) h.pcm(new Uint8Array(4800));
    const retarget = h.runtime.retargetActiveRecognition({ ...await h.command(),
      recordingId: pending.active!.recording!.id, threadId: picked });
    h.pcm(new Uint8Array(4800));
    ready.resolve(Response.json(context(picked)));
    await retarget;
    for (let i = 0; i < 8; i++) h.pcm(new Uint8Array(4800));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await h.runtime.getState()).toMatchObject({ phase: "listening",
      active: { continuous: true, recognitionThreadId: picked } });
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
  });

  it("keeps the initial pin across non-thread pages and lets an explicit target supersede an in-flight navigation", async () => {
    const h = harness(); await h.enable({ pinDefaultVoiceThread: true, voiceThreadId: THREAD });
    await h.foreground(true, OTHER, false); await h.begin(THREAD, true);
    await h.runtime.setForegroundContext({ ...await h.command(), visible: true, threadId: null, composerAvailable: false });
    await h.foreground(true, OTHER, false);
    expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(THREAD);
    const retired = deferred<Response>(), third = "0959b3c9-c08f-4437-8cf1-18b28532a41f";
    h.request(async path => path.includes(third) ? retired.promise : Response.json(context(OTHER)));
    const pending = await h.foreground(true, third, false);
    expect(pending.actions).toMatchObject({ canRetarget: true, canSend: false });
    h.pcm();
    await h.runtime.retargetActiveRecognition({ ...await h.command(), recordingId: pending.active!.recording!.id, threadId: OTHER });
    retired.resolve(Response.json(context(third)));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(OTHER);
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
  });

  it("applies a navigation during final recognition only to the next capture, ahead of waiting for an update", async () => {
    const h = harness(); await h.enable({ audioMode: "speak", waitForFirstUpdate: true }); h.emitPolicy();
    await h.foreground(true, THREAD, false); await h.begin(THREAD, true); h.pcm();
    const result = deferred<{ transcript: string }>(); h.speech.commitRecognition.mockImplementationOnce(() => result.promise);
    await h.send();
    await vi.waitFor(() => expect(h.speech.commitRecognition).toHaveBeenCalledOnce());
    await h.foreground(true, OTHER);
    result.resolve({ transcript: "Original target." });
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(h.requests.filter(r => r.path.endsWith("/inputs")).map(r => r.path)).toEqual(["/api/threads/" + THREAD + "/inputs"]);
    expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(OTHER);
  });

  it("counts explicit replay independently of silent listen-only notices in Input", async () => {
    const h = harness(); await h.enable(); h.emitPolicy(); await h.foreground(); await h.begin(THREAD, true);
    h.current().callbacks.frame("notification", notification("silent-listen"), h.current().voiceStreamId!);
    await h.runtime.speakReply({ ...await h.command(), threadId: THREAD, turnId: "manual", variant: "full", text: "Play this." });
    expect((await h.runtime.getState()).queue).toMatchObject({ count: 2, audibleCount: 1 });
    h.window(false); h.window(true);
    expect(await h.runtime.getState()).toMatchObject({ phase: "listening", active: { continuous: true },
      queue: { count: 1, audibleCount: 1 } });
  });
});

describe("early Electron reply playback", () => {
  const id = "a".repeat(64);
  const common = { replyId: id, threadId: THREAD, turnId: "turn-1", itemId: "source", generation: 1 };
  const firstBody = "This first sentence opens the reply while the rest of the answer is still streaming.";
  const secondBody = "This second sentence continues the reply while the rest of the answer is still streaming.";
  const completeBody = `${firstBody} ${secondBody} Three.`;
  const opening = { ...common, kind: "begin", event: "turn.completed", seq: 0, userInputRevision: 1, threadTitle: "Thread A", rawStart: 0, rawEnd: firstBody.length + 1, text: firstBody + " ", paragraphEnd: false };
  const commentary = { ...opening, event: "turn.progress", progressParkRevision: 0 };
  const progressPreamble = "Agent progress\n\nThread A";
  const finalPreamble = "Agent finished\n\nThread A";
  const append = { ...common, kind: "append", seq: 1, rawStart: opening.rawEnd, rawEnd: opening.rawEnd + secondBody.length + 1, text: secondBody + " ", paragraphEnd: false };
  const setup = async (mode: "balanced" | "responsive" | "natural" = "balanced", patch = {}) => {
    const h = harness(); await h.enable({ audioMode: "speak", announceEvents: false, readAloud: "messages", autoListen: false, ...patch }); h.emitPolicy();
    await h.runtime.setEarlyReplyPlayback({ ...await h.command(), expectedEarlyReplyRevision: 0, earlyReplyPlayback: mode });
    const early = (frame: unknown) => h.current().callbacks.frame("voice_early_reply", frame, h.current().voiceStreamId!);
    const complete = (final = completeBody, identity = id, revision = 1) => {
      const notice = notification(identity); notice.payload.assistantResult.final.text = final; notice.userInputRevision = revision;
      notice.payload.title = "Agent finished"; notice.payload.message = notice.payload.thread.title = "Thread A";
      h.current().callbacks.frame("notification", notice, h.current().voiceStreamId!);
    };
    const progress = (text = completeBody, identity = id, itemId = common.itemId, phase: "provisional" | "partial" = "provisional", revision = 0, threadId = THREAD) => {
      const partial = phase === "partial";
      h.current().callbacks.frame("notification", {
        sourceEventId: identity, voice: "speak", generation: 1, userInputRevision: 1, ...(partial ? {} : { progressParkRevision: revision }),
        payload: { schemaVersion: 6, notificationId: identity, event: partial ? "turn.partial" : "turn.progress", occurredAt: new Date().toISOString(),
          title: partial ? "Partial answer" : "Agent progress", message: "Thread A", thread: { id: threadId, title: "Thread A" },
          turn: { id: common.turnId }, progress: { phase, itemId, text } },
      }, h.current().voiceStreamId!);
    };
    const texts = () => h.speech.speak.mock.calls.map(([call]) => call.text);
    const waiting = () => vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("waiting_for_reply_text"));
    const idle = () => vi.waitFor(async () => expect(await h.runtime.getState()).toMatchObject({ phase: "idle", active: null, queue: { count: 0 } }));
    return { ...h, early, complete, progress, texts, waiting, idle };
  };

  const continuous = async (patch = {}, mode: "submit" | "steer" | "queue" = "submit", fromAutoListen = false) => {
    const h = await setup("responsive", { waitForFirstUpdate: true, ...patch });
    const receipt = deferred<void>();
    let admitted = false;
    h.request(async (path, init) => {
      if (path.endsWith("/input-context")) {
        const current = context(path.split("/")[3]);
        return Response.json(admitted ? current : { ...current, userInputRevision: 0, sourceTurnId: "old-turn" });
      }
      const { mutationId } = JSON.parse(init.body as string);
      admitted = true;
      await receipt.promise;
      return Response.json({ mutationId, operationId: mutationId, threadId: THREAD, admittedMode: mode, currentMode: mode,
        status: mode === "queue" ? "queued" : "accepted" });
    });
    await h.foreground(true, THREAD, false);
    if (fromAutoListen) {
      const prior = notification("prior");
      prior.userInputRevision = 0;
      prior.payload.turn.id = prior.recognitionTarget.sourceTurnId = "old-turn";
      h.current().callbacks.frame("notification", prior, h.current().voiceStreamId!);
      await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
      const recordingId = (await h.runtime.getState()).active!.recording!.id;
      await h.runtime.setContinuousDictation({ ...await h.command(), recordingId, enabled: true });
    } else await h.begin(THREAD, true);
    h.pcm(); await h.send();
    await vi.waitFor(() => expect(admitted).toBe(true));
    const wait = async () => {
      receipt.resolve();
      await vi.waitFor(async () => expect(await h.runtime.getState()).toMatchObject({
        phase: "waiting_for_update", actions: { canStop: true, canSkip: true }, active: { continuous: true, recording: null },
      }));
      return { ...await h.command(), interactionId: (await h.runtime.getState()).active!.id };
    };
    const resumed = async (threadId = THREAD) => {
      await vi.waitFor(async () => expect(await h.runtime.getState()).toMatchObject({
        phase: "listening", active: { continuous: true, automatic: false, recognitionThreadId: threadId },
      }));
      expect(h.audio.startCapture).toHaveBeenCalledTimes(2);
    };
    const disableWait = async () => h.runtime.updateSettings({ ...await h.command(),
      expectedRevision: (await h.runtime.getState()).settingsRevision, patch: { waitForFirstUpdate: false } });
    const endSession = async () => h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    return { ...h, receipt, wait, resumed, disableWait, endSession };
  };

  it("plays one buffered matching update before the next mic, preserving the rest of the queue", async () => {
    const h = await continuous({ ignoreOtherDevices: false, autoListen: true });
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    h.progress("Different thread.", "foreign-thread", "a", "provisional", 0, OTHER);
    h.complete("Earlier revision.", "old-revision", 0);
    const old = notification("old-turn-final"); old.payload.turn.id = "old-turn";
    const foreign = notification("foreign-client"); foreign.origin.clientId = OTHER;
    for (const notice of [old, foreign]) h.current().callbacks.frame("notification", notice, h.current().voiceStreamId!);
    h.progress("First update.");
    h.complete("Later reply.", "later");
    expect((await h.runtime.getState()).queue).toMatchObject({ count: 6, audibleCount: 6 });
    h.receipt.resolve();
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    expect(h.texts()).toEqual(["First update."]);
    expect((await h.runtime.getState()).queue).toMatchObject({ count: 5, audibleCount: 5 });
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    await h.foreground(true, OTHER);
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    drained.resolve();
    await h.resumed(OTHER);
    expect(h.texts()).toEqual(["First update."]);
  });

  it("widget Record reply during the first Hands-free update keeps the spoken destination after navigation", async () => {
    const h = await continuous();
    const handoff = vi.fn(); await h.runtime.addListener("composerHandoff", handoff);
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    await h.wait(); h.progress();
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    await h.foreground(true, OTHER);
    await h.runtime.recordDuringPlayback({ ...await h.widgetReply(), interactionId: (await h.runtime.getState()).active!.id });
    drained.resolve();
    await h.resumed(THREAD);
    h.pcm(); await h.foreground();
    await h.runtime.setContinuousDictation({ ...await h.command(), recordingId: (await h.runtime.getState()).active!.recording!.id, enabled: false });
    await h.send(); await h.idle();
    expect(h.requests.filter(request => request.path.endsWith("/inputs")).map(request => request.path))
      .toEqual(Array(2).fill(`/api/threads/${THREAD}/inputs`));
    expect(handoff).not.toHaveBeenCalled();
  });

  it("plays a matching final first when there is no progress, without invoking ordinary Auto-listen", async () => {
    const h = await continuous({ autoListen: true }); await h.wait();
    h.complete("Final answer.");
    await h.resumed();
    expect(h.texts()).toEqual(["Final answer."]);
    expect((await h.runtime.getState()).queue.count).toBe(0);
  });

  it.each([true, false])("resumes Hands-free once on a silent final with Auto-listen %s", async autoListen => {
    const h = await continuous({ autoListen });
    await h.wait();
    h.progress("\u200b", "silent-progress");
    h.complete("\u200b", "old-revision", 0);
    expect((await h.runtime.getState()).phase).toBe("waiting_for_update");
    h.complete("\u200b");
    await h.resumed();
    expect(h.texts()).toEqual([]);
    await h.endSession();
    await h.idle();
    expect(h.audio.startCapture).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("recognizes a silent final before the Hands-free send receipt (from Auto-listen %s)", async fromAutoListen => {
    const h = await continuous({ autoListen: fromAutoListen }, "submit", fromAutoListen);
    h.complete(" \u200b ");
    expect((await h.runtime.getState()).queue.count).toBe(0);
    h.receipt.resolve();
    await h.resumed();
    expect(h.texts()).toEqual(fromAutoListen ? ["The reply."] : []);
    expect((await h.runtime.getState()).queue.count).toBe(0);
  });

  describe.each(["early", "sealed"] as const)("%s first update during playback", kind => {
    it.each(["record", "stop", "disable wait", "disable progress"] as const)("handles %s without losing unrelated speech or arming twice", async action => {
      const h = await continuous({ autoListen: true });
      const command = await h.wait();
      const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
      if (kind === "early") h.early(opening); else h.complete(firstBody);
      await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
      h.progress("Other reply.", "other", "item", "provisional", 0, OTHER);
      await h.foreground(true, OTHER);
      if (action === "record") await h.runtime.recordDuringPlayback(command);
      else if (action === "stop") await h.runtime.stopPlayback(command);
      else {
        if (action === "disable wait") await h.disableWait();
        else {
          const updated = policy(); updated.settings.delivery["turn.progress"].voice = "none";
          h.current().callbacks.frame("notification_policy", updated, h.current().voiceStreamId!);
        }
        expect((await h.runtime.getState()).phase).toBe("speaking");
        expect(h.audio.startCapture).toHaveBeenCalledOnce();
        expect(h.playback.cancel).not.toHaveBeenCalled();
      }
      if (kind === "early") h.complete(firstBody);
      if (action === "record") await h.resumed(OTHER);
      drained.resolve();
      if (action !== "stop") {
        await h.resumed(OTHER);
        expect((await h.runtime.getState()).queue.count).toBe(1);
        await h.endSession();
      }
      await h.idle();
      expect(h.texts()).toEqual([firstBody, "Other reply."]);
      expect(h.audio.startCapture).toHaveBeenCalledTimes(action === "stop" ? 1 : 2);
    });
  });

  it.each(["navigation", "disable wait", "listen now"] as const)(
    "preserves the late seal of an unspoken opening unless explicitly skipped (%s)", async action => {
      const h = await continuous({ autoListen: true });
      const command = await h.wait();
      h.early({ ...opening, text: "Hi. ", rawEnd: 4 }); await h.waiting();
      if (action === "navigation") await h.foreground(true, OTHER);
      else if (action === "disable wait") await h.disableWait();
      else await h.runtime.recordDuringPlayback(command);
      await h.resumed(action === "navigation" ? OTHER : THREAD);
      h.complete("Full final.");
      await h.endSession(); await h.idle();
      expect(h.texts()).toEqual(action === "listen now" ? [] : ["Full final."]);
      expect(h.audio.startCapture).toHaveBeenCalledTimes(2);
    });

  it.each(["navigation", "disable wait", "timeout", "listen now", "next", "seal during synthesis"] as const)(
    "restores an unheard, reserved final to its FIFO position unless skipped (%s)", async action => {
      const h = await continuous({ autoListen: true });
      vi.useFakeTimers();
      h.progress("Before.", "older", "item-1", "provisional", 0, OTHER);
      if (action === "seal during synthesis") h.early(opening); else h.complete(firstBody);
      const sink = deferred<typeof h.playback>(); h.audio.createPlayback.mockImplementationOnce(() => sink.promise);
      h.receipt.resolve(); await vi.advanceTimersByTimeAsync(0);
      expect(h.audio.createPlayback).toHaveBeenCalledOnce();
      const command = { ...await h.command(), interactionId: (await h.runtime.getState()).active!.id };
      if (action === "seal during synthesis") h.complete(firstBody);
      h.progress("After.", "newer", "item-2", "provisional", 0, OTHER);
      if (action === "navigation") await h.foreground(true, OTHER);
      else if (action === "timeout") await vi.advanceTimersByTimeAsync(8_000);
      else if (action === "listen now") await h.runtime.recordDuringPlayback(command);
      else if (action === "next") await h.runtime.skipCurrentPlayback(command);
      else await h.disableWait();
      sink.resolve(h.playback); await vi.advanceTimersByTimeAsync(0);
      const skipped = action === "listen now" || action === "next";
      const count = skipped ? 2 : 3;
      expect((await h.runtime.getState()).queue).toMatchObject({ count, audibleCount: count });
      await h.resumed(action === "navigation" ? OTHER : THREAD);
      await h.endSession(); await vi.advanceTimersByTimeAsync(0);
      await h.idle();
      expect(h.texts().slice(action === "seal during synthesis" ? 1 : 0))
        .toEqual(skipped ? ["Before.", "After."] : ["Before.", firstBody, "After."]);
      expect(h.audio.startCapture).toHaveBeenCalledTimes(2);
    });

  it("leaves a seal from a different device in the ordinary queue", async () => {
    const h = await continuous({ ignoreOtherDevices: false }); await h.wait();
    h.early({ ...opening, text: "Hi. ", rawEnd: 4 }); await h.waiting();
    const foreign = notification(id); foreign.origin.clientId = OTHER;
    h.current().callbacks.frame("notification", foreign, h.current().voiceStreamId!);
    await h.resumed();
    expect((await h.runtime.getState()).queue.count).toBe(1);
    expect(h.texts()).toEqual([]);
    await h.endSession(); await h.idle();
    expect(h.texts()).toEqual(["The reply."]);
  });

  it("applies the queue limit when a pending final returns after other items filled its slot", async () => {
    const h = await continuous(); await h.wait();
    const sink = deferred<typeof h.playback>(); h.audio.createPlayback.mockImplementationOnce(() => sink.promise);
    h.complete(firstBody);
    await vi.waitFor(() => expect(h.audio.createPlayback).toHaveBeenCalledOnce());
    for (let i = 0; i < 64; i++) h.progress("Other.", "id-" + i, "message-" + i, "provisional", 0, OTHER);
    await h.foreground(true, OTHER);
    sink.resolve(h.playback); await h.resumed(OTHER);
    expect((await h.runtime.getState()).queue).toMatchObject({ count: 64, audibleCount: 64, droppedReasons: { progress_evicted: 1 } });
  });

  it("does not start another Auto-listen from the late seal of a final that already rearmed dictation", async () => {
    const h = await continuous({ autoListen: true }); await h.wait();
    h.early(opening); await h.waiting();
    h.early({ ...common, kind: "yield", reason: "item_done", seq: 1 });
    await h.resumed();
    h.complete(firstBody);
    const active = (await h.runtime.getState()).active!;
    await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: active.id });
    await h.idle();
    expect(h.audio.startCapture).toHaveBeenCalledTimes(2);
    expect(h.texts()).toEqual([firstBody]);
  });

  it.each([commentary, opening])("counts early $event once and drains its sealed tail before resuming continuous input", async frame => {
    const h = await continuous();
    h.early(frame);
    expect((await h.runtime.getState()).queue).toMatchObject({ count: 1, audibleCount: 1 });
    h.receipt.resolve();
    await h.waiting();
    expect(h.texts()).toEqual([firstBody]);
    const tail = deferred<void>(); h.playback.finish.mockImplementationOnce(() => tail.promise);
    if (frame.event === "turn.progress") h.progress(); else h.complete();
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(2));
    expect(h.audio.startCapture).toHaveBeenCalledOnce();
    tail.resolve(); await h.resumed();
    expect(h.texts().join(" ")).toBe(completeBody);
    expect((await h.runtime.getState()).queue).toMatchObject({ count: 0, audibleCount: 0 });
  });

  it.each(["timeout", "unspoken fragment", "started", "disconnect", "stop"] as const)(
    "bounds the wait for first audio and fences interrupted sessions (%s)", async action => {
      const h = await continuous();
      vi.useFakeTimers();
      h.receipt.resolve(); await vi.advanceTimersByTimeAsync(0);
      const wait = await h.runtime.getState();
      expect(wait.phase).toBe("waiting_for_update");
      const drained = deferred<void>();
      if (action === "started") {
        h.playback.finish.mockImplementationOnce(() => drained.promise);
        h.progress();
      }
      if (action === "unspoken fragment") h.early({ ...commentary, text: "Hi. ", rawEnd: 4 });
      if (action === "disconnect") await h.runtime.disconnect(await h.command());
      if (action === "stop") await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: wait.active!.id });
      await vi.advanceTimersByTimeAsync(7999);
      expect(h.audio.startCapture).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      if (action === "disconnect" || action === "stop") {
        expect((await h.runtime.getState()).active).toBeNull();
        expect(h.audio.startCapture).toHaveBeenCalledOnce();
        return;
      }
      if (action === "started") {
        expect((await h.runtime.getState()).phase).toBe("speaking");
        expect(h.audio.startCapture).toHaveBeenCalledOnce();
        drained.resolve(); await vi.advanceTimersByTimeAsync(0);
      }
      expect((await h.runtime.getState()).phase).toBe("listening");
      expect(h.audio.startCapture).toHaveBeenCalledTimes(2);
    });

  it.each(["next", "navigation", "next during playback", "disabled", "newer input"] as const)("leaves first update wait on %s", async action => {
    const h = await continuous();
    const command = await h.wait();
    if (action === "navigation") await h.foreground(true, OTHER);
    else if (action === "disabled") await h.disableWait();
    else if (action === "newer input") {
      h.request(async () => Response.json({ ...context(), userInputRevision: 2 }));
      h.progress();
      await h.idle();
      expect(h.texts()).toEqual([]);
      expect(h.audio.startCapture).toHaveBeenCalledOnce();
      return;
    } else {
      const drain = deferred<void>();
      if (action === "next during playback") {
        h.playback.finish.mockImplementationOnce(() => drain.promise); h.progress();
        await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
      }
      await h.runtime.skipCurrentPlayback(command);
      drain.resolve();
    }
    await h.resumed(action === "navigation" ? OTHER : THREAD);
  });

  it.each([
    ["queue", {}], ["steer", {}], ["submit", { audioMode: "input" }], ["submit", { readAloud: "summaries" }],
    ["submit", { waitForFirstUpdate: false }], ["submit", { onlyVoiceThread: true, voiceThreadId: OTHER }],
  ] as const)("resumes immediately for %s %j", async (mode, patch) => {
    const h = await continuous(patch, mode);
    h.receipt.resolve(); await h.resumed();
  });

  it.each(["refreshed", "unavailable", "navigated", "stopped"] as const)(
    "refreshes the input revision before a continuous composer handoff (%s)", async outcome => {
      const h = await setup("responsive", { waitForFirstUpdate: true }); await h.foreground();
      const offers: NativeVoiceComposerHandoff[] = [];
      await h.runtime.addListener("composerHandoff", event => offers.push(event));
      await h.begin(THREAD, true); h.pcm();
      const refreshed = deferred<Response>();
      const lookup = vi.fn(() => refreshed.promise);
      h.request(lookup); await h.send();
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      expect(offers).toHaveLength(0);
      if (outcome === "navigated") await h.foreground(true, OTHER);
      if (outcome === "stopped") await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
      refreshed.resolve(outcome === "unavailable" ? new Response(null, { status: 503 })
        : Response.json({ ...context(), userInputRevision: 2, sourceTurnId: "intervening" }));
      if (outcome === "stopped") {
        await new Promise(resolve => setTimeout(resolve, 0));
        await h.idle(); expect(offers).toHaveLength(0); return;
      }
      await vi.waitFor(() => expect(offers).toHaveLength(1));
      expect(offers[0]!.threadId).toBe(THREAD);
      const input = { ...await h.command(), handoffId: offers[0]!.handoffId };
      await h.runtime.claimComposerHandoff(input);
      await h.runtime.completeComposerHandoff({ ...input, outcome: "accepted", submissionPending: true });
      h.request(async path => Response.json({ ...context(path.split("/")[3]), userInputRevision: 3 }));
      const state = await h.runtime.settleComposerSubmission({ ...input, admittedMode: "submit" });
      if (outcome === "refreshed") {
        expect(state.phase).toBe("waiting_for_update");
        h.complete("Updated reply.", id, 3);
      }
      await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
      expect((await h.runtime.getState()).active?.recognitionThreadId).toBe(outcome === "navigated" ? OTHER : THREAD);
      expect(h.texts()).toEqual(outcome === "refreshed" ? ["Updated reply."] : []);
    });

  it.each(["submit", "queue", "steer"] as const)("uses the composer's admitted mode to choose first update waiting (%s)", async admittedMode => {
    const h = await setup("responsive", { waitForFirstUpdate: true }); await h.foreground();
    const offers: NativeVoiceComposerHandoff[] = [];
    await h.runtime.addListener("composerHandoff", event => offers.push(event));
    h.request(async () => Response.json({ ...context(), userInputRevision: 0, sourceTurnId: "old-turn" }));
    await h.begin(THREAD, true); h.pcm(); await h.send();
    await vi.waitFor(() => expect(offers).toHaveLength(1));
    const input = { ...await h.command(), handoffId: offers[0]!.handoffId };
    await h.runtime.claimComposerHandoff(input);
    await h.runtime.completeComposerHandoff({ ...input, outcome: "accepted", submissionPending: true });
    h.request(async () => Response.json(context()));
    const state = await h.runtime.settleComposerSubmission({ ...input, admittedMode });
    if (admittedMode === "submit") {
      expect(state.phase).toBe("waiting_for_update"); h.progress("Progress.");
    }
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(2));
    expect(h.texts()).toEqual(admittedMode === "submit" ? ["Progress."] : []);
  });

  it("keeps one queue position across starvation, appends and terminal reconciliation", async () => {
    const h = await setup();
    h.early(opening); await h.waiting();
    expect(h.texts()).toEqual([firstBody]);
    h.complete("B reply.", "other"); h.early(append); h.early(append);
    await vi.waitFor(() => expect(h.texts()).toEqual([firstBody, secondBody])); await h.waiting();
    expect((await h.runtime.getState()).queue.count).toBe(1);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    h.complete(); h.complete(); await h.idle();
    expect(h.texts()).toEqual([firstBody, secondBody, "Three.", "B reply."]);
  });

  it.each([opening, commentary])("speaks the preamble while waiting for six Responsive words, then flushes a short tail on $event seal", async frame => {
    const h = await setup("responsive", { announceEvents: true, readAloud: "messages" });
    const first = "It passed. ", second = "Now we can continue. ", tail = "Done.";
    h.early({ ...frame, text: first, rawEnd: first.length }); await h.waiting();
    const preamble = frame.event === "turn.progress" ? progressPreamble : finalPreamble;
    expect(h.texts()).toEqual([preamble]);
    const end = first.length + second.length;
    h.early({ ...append, text: second, rawStart: first.length, rawEnd: end });
    await vi.waitFor(() => expect(h.texts()).toEqual([preamble, "It passed. Now we can continue."])); await h.waiting();
    h.early({ ...append, seq: 2, text: tail, rawStart: end, rawEnd: end + tail.length });
    if (frame.event === "turn.progress") h.progress(first + second + tail);
    else h.complete(first + second + tail);
    await h.idle();
    expect(h.texts()).toEqual([preamble, "It passed. Now we can continue.", "Done."]);
  });

  const yesFragment = { text: "Yes.", rawEnd: 4 };
  const yesOpening = { ...opening, ...yesFragment };
  const yesReply = "Yes. This is a test.";

  describe.each(["responsive", "balanced", "natural"] as const)("%s handoff", mode => {
    it.each([opening, commentary])("speaks the two-sentence $event once when its last words arrive at completion", async frame => {
      const h = await setup(mode);
      const drain = deferred<void>();
      h.playback.finish.mockImplementationOnce(() => drain.promise);
      h.early({ ...frame, ...yesFragment }); await h.waiting();
      expect(h.texts()).toEqual([]);
      h.early({ ...append, text: yesReply.slice(4), rawStart: 4, rawEnd: yesReply.length });
      h.early({ ...common, kind: "yield", reason: "item_done", seq: 2 });
      await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
      expect(h.texts()).toEqual([yesReply]);
      const seal = frame.event === "turn.progress" ? h.progress : h.complete;
      seal(yesReply); seal(yesReply);
      expect((await h.runtime.getState()).active?.id).toBe(id);
      drain.resolve(); await h.idle();
      expect(h.texts()).toEqual([yesReply]); expect(h.playback.append).toHaveBeenCalledOnce();
    });
  });

  it.each(["matching", "stale", "corrected", "announcements only", "failed stage"] as const)(
    "validates the sealed body prefetched during its preamble (%s)", async outcome => {
      const h = await setup("responsive", { announceEvents: true, readAloud: "messages" });
      const drain = deferred<void>(), validity = deferred<Response>();
      h.playback.finish.mockImplementationOnce(() => drain.promise);
      h.early(yesOpening);
      await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
      if (outcome === "failed stage") {
        const sendPcm = h.speech.speak.getMockImplementation()!;
        h.speech.speak.mockImplementationOnce(async call => { await sendPcm(call); throw new Error("Failed staged body"); });
      }
      h.early({ ...append, text: yesReply.slice(4), rawStart: 4, rawEnd: yesReply.length });
      h.early({ ...common, kind: "yield", reason: "item_done", seq: 2 });
      await vi.waitFor(() => expect(h.texts()).toEqual([finalPreamble, yesReply]));
      const staged = h.speech.speak.mock.calls[1]![0].requestId;
      const terminalCheck = vi.fn(() => validity.promise);
      h.request(terminalCheck);
      const authoritative = outcome === "corrected" ? "Here is the corrected answer." : yesReply;
      h.complete(authoritative);
      expect(h.playback.append).toHaveBeenCalledOnce();
      if (outcome === "corrected") expect(h.speech.cancel).toHaveBeenCalledWith({ requestId: staged });
      drain.resolve();
      await vi.waitFor(() => expect(terminalCheck).toHaveBeenCalledOnce());
      expect(h.playback.append).toHaveBeenCalledOnce();
      if (outcome === "announcements only") {
        await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
          patch: { announceEvents: true, readAloud: "none" } });
      }
      validity.resolve(Response.json({ ...context(), userInputRevision: outcome === "stale" ? 2 : 1 }));
      await h.idle();
      if (outcome === "stale" || outcome === "announcements only") {
        expect(h.speech.cancel).toHaveBeenCalledWith({ requestId: staged });
        expect(h.playback.append).toHaveBeenCalledOnce();
      } else {
        expect(h.playback.append).toHaveBeenCalledTimes(2);
      }
      expect(h.texts()).toEqual(outcome === "failed stage" || outcome === "corrected"
        ? [finalPreamble, yesReply, authoritative] : [finalPreamble, yesReply]);
      expect(terminalCheck).toHaveBeenCalledOnce();
    });

  it("plays earlier selected phases first when a staged final body has exactly the same opening", async () => {
    const h = await setup("responsive", { announceEvents: true, readAloud: "messages" });
    const drain = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    h.early(yesOpening);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    h.early({ ...append, text: yesReply.slice(4), rawStart: 4, rawEnd: yesReply.length });
    h.early({ ...common, kind: "yield", reason: "item_done", seq: 2 });
    await vi.waitFor(() => expect(h.texts()).toEqual([finalPreamble, yesReply]));
    const staged = h.speech.speak.mock.calls[1]![0].requestId;
    const provisional = yesReply + " I will check the results.";
    const notice = notification(id);
    h.current().callbacks.frame("notification", { ...notice, payload: { ...notice.payload,
      title: "Agent finished", message: "Thread A", assistantResult: { provisional: { text: provisional }, final: { text: yesReply } },
    } }, h.current().voiceStreamId!);
    drain.resolve(); await h.idle();
    expect(h.speech.cancel).toHaveBeenCalledWith({ requestId: staged });
    const played = h.speech.speak.mock.calls.map(([call]) => call).filter(call => call.requestId !== staged);
    expect(played.map(call => call.text)).toEqual([finalPreamble, provisional, yesReply]);
    expect(h.playback.append).toHaveBeenCalledTimes(played.length);
  });

  it("includes the rest of a long answer delivered with completion in the first body request", async () => {
    const h = await setup("responsive");
    const full = "Yes. Sedes can show whether a thread is running, idle, or waiting for input, either for one thread or across a list of threads.\n" +
      "The tools I have don’t show whether a thread has an unread or unacknowledged notification, or whether it has an attention badge. " +
      "They do show when an automation needs attention because a run failed or its outcome is uncertain.";
    h.early(yesOpening); await h.waiting();
    h.early({ ...append, text: full.slice(4), rawStart: 4, rawEnd: full.length });
    h.early({ ...common, kind: "yield", reason: "item_done", seq: 2 });
    await h.idle(); h.complete(full); await h.idle();
    expect(h.texts().map(text => text.replace(/\s+/gu, " "))).toEqual([full.replace(/\s+/gu, " ")]);
  });

  it("speaks a one-word complete answer once before its notification arrives", async () => {
    const h = await setup("responsive"); h.early(yesOpening); await h.waiting();
    h.early({ ...common, kind: "yield", reason: "item_done", seq: 1 });
    await h.idle(); expect(h.texts()).toEqual(["Yes."]);
    h.complete("Yes."); await h.idle(); expect(h.texts()).toEqual(["Yes."]);
  });

  it.each(["markup", "stall", "limit", "observation_ended"])("holds a short fragment on %s until it can join the terminal body", async reason => {
    const h = await setup("responsive");
    h.early(opening); await h.waiting();
    h.early({ ...append, rawEnd: opening.rawEnd + 4, text: "Yes." });
    h.early({ ...common, kind: "yield", reason, seq: 2 }); await h.idle();
    expect(h.texts()).toEqual([firstBody]);
    h.complete(firstBody + " " + yesReply); await h.idle();
    expect(h.texts()).toEqual([firstBody, yesReply]);
  });

  it.each(["skipCurrentPlayback", "stopPlayback", "recordDuringPlayback"] as const)(
    "discards the held opening and late notification on %s", async action => {
      const h = await setup("responsive");
      h.early(yesOpening); await h.waiting();
      await h.runtime[action]({ ...await h.command(), interactionId: id });
      h.early({ ...append, text: yesReply.slice(4), rawStart: 4, rawEnd: yesReply.length });
      h.early({ ...common, kind: "yield", reason: "item_done", seq: 2 });
      h.complete(yesReply);
      if (action === "recordDuringPlayback") {
        await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
        expect((await h.runtime.getState()).queue.count).toBe(0);
      } else await h.idle();
      expect(h.texts()).toEqual([]);
    });

  it("keeps short Responsive sentences in their own items and flushes each once", async () => {
    const h = await setup("responsive");
    h.early({ ...opening, text: "It passed.", rawEnd: 10 }); await h.waiting();
    const second = { ...commentary, replyId: "c".repeat(64), itemId: "next", text: "Good.", rawEnd: 5 };
    h.early(second);
    h.complete("It passed.");
    await vi.waitFor(async () => expect((await h.runtime.getState()).active?.id).toBe(second.replyId)); await h.waiting();
    expect(h.texts()).toEqual(["It passed."]);
    h.early({ ...common, replyId: second.replyId, itemId: second.itemId, seq: 1, kind: "yield", reason: "item_done" });
    await h.idle();
    h.progress("Good.", second.replyId, second.itemId); await h.idle();
    expect(h.texts()).toEqual(["It passed.", "Good."]);
  });

  it.each([false, true])("speaks progress once with announcements %s and keeps successive messages distinct", async announceEvents => {
    const h = await setup("balanced", { announceEvents, readAloud: "messages", autoListen: true });
    const second = { ...commentary, replyId: "b".repeat(64), itemId: "next", text: secondBody, rawEnd: secondBody.length };
    h.early(commentary); await h.waiting();
    expect((await h.runtime.getState()).active).toMatchObject({ id, eventKind: "turn.progress" });
    h.early(second);
    h.early(append); h.early(append);
    expect((await h.runtime.getState()).queue.count).toBe(1);
    await vi.waitFor(() => expect(h.texts().at(-1)).toBe(secondBody)); await h.waiting();
    h.progress(); h.progress();
    await vi.waitFor(async () => expect((await h.runtime.getState()).active?.id).toBe(second.replyId));
    await h.waiting();
    h.progress(secondBody, second.replyId, second.itemId); await h.idle();
    expect(h.texts()).toEqual(announceEvents
      ? [progressPreamble, firstBody, secondBody, "Three.", progressPreamble, secondBody]
      : [firstBody, secondBody, "Three.", secondBody]);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    const final = { ...opening, replyId: "c".repeat(64), itemId: "answer", text: firstBody, rawEnd: firstBody.length };
    h.early(final); await h.waiting();
    expect((await h.runtime.getState()).active?.eventKind).toBe("turn.completed");
    h.complete(`${firstBody} Answer.`, final.replyId);
    await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    expect(h.texts().slice(announceEvents ? -3 : -2)).toEqual(announceEvents
      ? [finalPreamble, firstBody, "Answer."] : [firstBody, "Answer."]);
  });

  it.each([opening, commentary])("finishes a limited-size preamble once when $event seals during its first request", async frame => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages", speechTextLimit: 18 });
    const drained = deferred<void>(); h.playback.finish.mockImplementationOnce(() => drained.promise);
    h.early({ ...frame, text: "One. ", rawEnd: 5 });
    await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledTimes(2));
    expect(h.texts()[0]).toBe(frame.event === "turn.progress" ? "Agent progress\n" : "Agent finished\n");
    expect(h.texts()[1]).toBe("\nThread A");
    const prefetched = h.speech.speak.mock.calls[1]![0].requestId;
    if (frame.event === "turn.progress") h.progress("One. Two.");
    else h.complete("One. Two.");
    expect(h.speech.cancel).not.toHaveBeenCalledWith({ requestId: prefetched });
    expect(h.playback.append).toHaveBeenCalledOnce();
    drained.resolve(); await h.idle();
    expect(h.playback.append).toHaveBeenCalledTimes(h.texts().length);
    const spoken = h.texts().join(" ").replace(/\s+/gu, " ").trim();
    expect(spoken).toBe(frame.event === "turn.progress" ? "Agent progress Thread A One. Two." : "Agent finished Thread A One. Two.");
  });

  it("speaks only the corrected body when the original preamble already drained", async () => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages" });
    h.early(opening); await h.waiting();
    h.complete("Revised answer."); await h.idle();
    expect(h.texts()).toEqual([finalPreamble, firstBody, "Revised answer."]);
  });

  it("remains silent after an intervening item when the complete body was already heard", async () => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages" });
    h.early(commentary); await h.waiting();
    h.early({ ...common, seq: 1, kind: "yield", reason: "item_done" });
    h.complete("Other reply.", "other"); await h.idle();
    h.progress(firstBody); await h.idle();
    expect(h.texts()).toEqual([progressPreamble, firstBody, finalPreamble + "\n\nOther reply."]);
  });

  it("applies progress delivery independently of completion voice and completion result phases", async () => {
    const h = await setup();
    const configuration = policy();
    configuration.settings.assistantResultPhases = [];
    configuration.settings.delivery["turn.completed"].voice = "none";
    h.current().callbacks.frame("notification_policy", configuration, h.current().voiceStreamId!);
    h.early(opening); await h.idle(); expect(h.texts()).toEqual([]);
    h.early(commentary); await h.waiting(); expect(h.texts()).toEqual([firstBody]);
    h.progress(firstBody); await h.idle();
    const disabled = policy(); disabled.settings.delivery["turn.progress"].voice = "none";
    h.current().callbacks.frame("notification_policy", disabled, h.current().voiceStreamId!);
    h.early({ ...commentary, replyId: "b".repeat(64) }); await h.idle(); expect(h.texts()).toEqual([firstBody]);
  });

  it("drops the prefetched rest of a progress announcement when Park arrives after its seal", async () => {
    const h = await setup("responsive", { announceEvents: true, readAloud: "messages", speechTextLimit: 18 });
    const drain = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    h.early({ ...commentary, ...yesFragment });
    await vi.waitFor(() => expect(h.texts()).toEqual(["Agent progress\n", "\nThread A"]));
    const staged = h.speech.speak.mock.calls[1]![0].requestId;
    h.progress(yesReply);
    h.current().callbacks.frame("progress_parked", { threadId: THREAD, progressParkRevision: 1 }, h.current().voiceStreamId!);
    expect(h.speech.cancel).toHaveBeenCalledWith({ requestId: staged });
    drain.resolve();
    h.request(async () => Response.json({ ...context(), progressParkRevision: 1, progressMuted: false }));
    h.progress(yesReply); // A duplicate seal after Unpark cannot finish the announcement or start its body.
    await h.idle();
    expect(h.playback.append).toHaveBeenCalledOnce();
    expect(h.texts()).toEqual(["Agent progress\n", "\nThread A"]);
  });

  it("checks the park revision before promoting sealed progress prefetched during its preamble", async () => {
    const h = await setup("responsive", { announceEvents: true, readAloud: "messages" }), drain = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    h.early({ ...commentary, ...yesFragment });
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    h.early({ ...append, text: yesReply.slice(4), rawStart: 4, rawEnd: yesReply.length });
    h.early({ ...common, kind: "yield", reason: "item_done", seq: 2 });
    await vi.waitFor(() => expect(h.texts()).toEqual([progressPreamble, yesReply]));
    const staged = h.speech.speak.mock.calls[1]![0].requestId;
    // Both Park and Unpark occurred after the preamble reached the device, before the seal check.
    h.request(async () => Response.json({ ...context(), progressParkRevision: 1, progressMuted: false }));
    h.progress(yesReply);
    drain.resolve(); await h.idle();
    expect(h.speech.cancel).toHaveBeenCalledWith({ requestId: staged });
    expect(h.playback.append).toHaveBeenCalledOnce();
    expect(h.texts()).toEqual([progressPreamble, yesReply]);
  });

  it("keeps a held progress fragment muted through its late seal after Unpark", async () => {
    const h = await setup("responsive");
    h.early({ ...commentary, ...yesFragment }); await h.waiting();
    h.early({ ...common, kind: "yield", reason: "observation_ended", seq: 1 }); await h.idle();
    expect(h.texts()).toEqual([]);
    h.current().callbacks.frame("progress_parked", { threadId: THREAD, progressParkRevision: 1 }, h.current().voiceStreamId!);
    h.request(async () => Response.json({ ...context(), progressParkRevision: 1, progressMuted: false }));
    h.progress(yesReply);
    h.progress("New progress.", "next", "next-item", "provisional", 1);
    await h.idle();
    expect(h.texts()).toEqual(["New progress."]);
  });

  it("parking discards this thread's current, buffered and queued progress but keeps other voice work", async () => {
    const h = await setup(), drain = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    h.early(commentary);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(1));
    h.early(append);
    await vi.waitFor(() => expect(h.texts()).toEqual([firstBody, secondBody]));
    const queued = { ...commentary, replyId: "b".repeat(64), itemId: "queued" };
    h.early(queued);
    h.progress("Queued progress.", "ordinary");
    h.progress("From another thread.", "other", "other-item", "provisional", 0, OTHER);
    h.complete("Final answer.", "final");
    const [currentRequest, prefetchedRequest] = h.speech.speak.mock.calls.map(([request]) => request.requestId);
    h.request(async path => {
      const threadId = decodeURIComponent(path.split("/")[3]!);
      return Response.json({ ...context(threadId), progressMuted: threadId === THREAD, progressParkRevision: threadId === THREAD ? 1 : 0 });
    });
    h.current().callbacks.frame("progress_parked", { threadId: THREAD, progressParkRevision: 1 }, h.current().voiceStreamId!);
    expect(h.speech.cancel).toHaveBeenCalledWith({ requestId: currentRequest });
    expect(h.speech.cancel).toHaveBeenCalledWith({ requestId: prefetchedRequest });
    expect(h.playback.cancel).toHaveBeenCalled();
    drain.resolve();
    h.progress("Late seal for parked progress.");
    // An item opened as commentary can be reclassified as substantive partial answer.
    h.progress("Partial answer.", queued.replyId, queued.itemId, "partial");
    await h.idle();
    expect(h.texts()).toEqual([firstBody, secondBody, "From another thread.", "Final answer.", "Partial answer."]);
    // The prefetched audio never reached a playback device.
    expect(h.playback.append).toHaveBeenCalledTimes(4);
  });

  it.each([true, false])("checks progress before even its announcement after a missed park (still parked %s)", async parked => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages" });
    h.request(async () => Response.json({ ...context(), progressMuted: parked, progressParkRevision: 2 }));
    h.early(commentary);
    h.progress("Old progress.", "ordinary");
    await h.idle();
    h.progress("Late seal of old progress.");
    await h.idle();
    expect(h.texts()).toEqual([]);
    const fresh = { ...commentary, progressParkRevision: 2, replyId: "b".repeat(64), itemId: "fresh" };
    h.early(fresh);
    h.progress(firstBody, fresh.replyId, fresh.itemId, "provisional", 2);
    await h.idle();
    expect(h.texts()).toEqual(parked ? [] : [progressPreamble + "\n\n" + firstBody]);
    h.early({ ...opening, replyId: "f".repeat(64), itemId: "final" }); // Final playback can start while parked.
    await h.waiting();
    expect(h.texts().slice(-2)).toEqual([finalPreamble, firstBody]);
  });

  it("stops ordinary progress while preserving explicit playback for the parked thread", async () => {
    const h = await setup(), drain = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    h.progress("Already speaking.", "ordinary");
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    await h.runtime.speakReply({ ...await h.command(), threadId: THREAD, turnId: "earlier", variant: "phases", assistantResult: { final: { text: "Replay." } } });
    const [{ requestId }] = h.speech.speak.mock.calls[0]!;
    h.current().callbacks.frame("progress_parked", { threadId: THREAD, progressParkRevision: 1 }, h.current().voiceStreamId!);
    expect(h.speech.cancel).toHaveBeenCalledWith({ requestId });
    drain.resolve(); await h.idle();
    expect(h.texts()).toEqual(["Already speaking.", "Replay."]);
  });

  it("keeps progress that opened after the reported park revision", async () => {
    const h = await setup();
    h.request(async () => Response.json({ ...context(), progressParkRevision: 1 }));
    h.early({ ...commentary, progressParkRevision: 1 }); await h.waiting();
    h.current().callbacks.frame("progress_parked", { threadId: THREAD, progressParkRevision: 1 }, h.current().voiceStreamId!);
    expect((await h.runtime.getState()).active?.eventKind).toBe("turn.progress");
    h.progress(firstBody + " Last words.", id, common.itemId, "provisional", 1);
    await h.idle(); expect(h.texts()).toEqual([firstBody, "Last words."]);
  });

  it.each(["input", "announcements"] as const)("keeps early commentary out of %s", async destination => {
    const h = await setup("responsive", destination === "input" ? { audioMode: "input", autoListen: true } : { announceEvents: true, readAloud: "none" });
    h.early(commentary); await h.idle(); expect(h.texts()).toEqual([]);
    h.progress(); await h.idle();
    expect(h.texts()).toEqual(destination === "input" ? [] : ["Agent progress\n\nThread A"]);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it.each(["turn.progress", "turn.partial"] as const)("skips only the dismissed commentary when its notice is %s", async event => {
    const h = await setup();
    const configuration = policy(); configuration.settings.delivery["turn.partial"].voice = "speak";
    h.current().callbacks.frame("notification_policy", configuration, h.current().voiceStreamId!);
    h.early(commentary); await h.waiting();
    await h.runtime.skipCurrentPlayback({ ...await h.command(), interactionId: id });
    h.early(append);
    h.progress(`${firstBody} Updated.`, id, common.itemId, event === "turn.partial" ? "partial" : "provisional");
    h.complete("Final answer.", "separate-final");
    await h.idle();
    expect(h.texts()).toEqual(event === "turn.partial" ? [firstBody, `${firstBody} Updated.`, "Final answer."] : [firstBody, "Final answer."]);
  });

  it("plays a reclassified partial even when suppressed progress is finishing its submitted audio", async () => {
    const h = await setup(), drain = deferred<void>();
    const configuration = policy(); configuration.settings.delivery["turn.partial"].voice = "speak";
    h.current().callbacks.frame("notification_policy", configuration, h.current().voiceStreamId!);
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    h.early(commentary);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    h.early({ ...common, seq: 1, kind: "cancel", reason: "superseded" });
    h.early({ ...common, seq: 2, kind: "cancel", reason: "publication_suppressed" });
    expect((await h.runtime.getState()).active?.eventKind).toBe("turn.progress");
    h.progress("This is the partial answer.", id, common.itemId, "partial");
    h.progress("This is the partial answer.", id, common.itemId, "partial");
    drain.resolve(); await h.idle();
    expect(h.texts()).toEqual([firstBody, "This is the partial answer."]);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it.each(["turn.progress", "turn.completed"] as const)("honors queue byte limits and priority when sealing %s", async event => {
    const h = await setup("responsive", { cleanSpeechText: false }); await h.begin();
    for (let index = 0; index < 4; index++) h.complete("x".repeat(61_000), "pending-" + index);
    h.progress("p".repeat(10_000), "prior-progress");
    h.early(event === "turn.progress" ? commentary : opening); expect((await h.runtime.getState()).queue.count).toBe(6);
    if (event === "turn.progress") h.progress("s".repeat(16_000));
    else h.complete("s".repeat(16_000));
    expect((await h.runtime.getState()).queue).toMatchObject({
      count: 5, bytes: event === "turn.progress" ? 254_000 : 260_000,
      droppedReasons: event === "turn.progress" ? { overflow: 1 } : { progress_evicted: 1 },
    });
  });

  it("preserves a deferred turn switch through stale progress until the actual final reply drains", async () => {
    const h = await setup(); await h.foreground();
    const opened = vi.fn(); await h.runtime.addListener("openThread", opened);
    const command: ClientCommand = { id: crypto.randomUUID(), action: "switch_thread", sourceThreadId: THREAD, sourceTurnId: common.turnId,
      threadId: OTHER, listen: false, expiresAt: Date.now() + 60_000 };
    await h.current().callbacks.command(command);
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: "final-reply", replyStreamIds: [h.current().voiceStreamId!] });
    h.early(commentary); await h.waiting();
    h.request(async () => Response.json({ ...context(), userInputRevision: 2 }));
    h.progress(); await h.idle();
    expect(h.texts()).toEqual([firstBody]); expect(opened).not.toHaveBeenCalled();
    h.complete("Final answer.", "final-reply", 2); await h.idle();
    expect(h.texts()).toEqual([firstBody, "Final answer."]); expect(opened).toHaveBeenCalledOnce();
  });

  it("stages one physical request until the prior speaker drains, then drops staged audio on Skip", async () => {
    const h = await setup(), drain = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    h.early(opening);
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(1));
    h.early(append);
    await vi.waitFor(() => expect(h.texts()).toEqual([firstBody, secondBody]));
    expect(h.audio.createPlayback).toHaveBeenCalledTimes(1);
    expect(h.playback.append).toHaveBeenCalledTimes(1);
    await h.runtime.skipCurrentPlayback({ ...await h.command(), interactionId: id });
    drain.resolve();
    h.complete(); await h.idle(); expect(h.playback.append).toHaveBeenCalledTimes(1);
    expect(h.audio.startCapture).not.toHaveBeenCalled();
  });

  it("renders the authoritative suffix after a gap and reads a corrected prefix in full", async () => {
    const h = await setup(); h.early(opening); await h.waiting();
    h.early({ ...append, seq: 3 }); await h.idle();
    h.early(append); h.complete("Different. Tail."); await h.idle();
    expect(h.texts()).toEqual([firstBody, "Different. Tail."]);
  });

  it("retains the drained frontier across selector Off and same-binding reconnect", async () => {
    const h = await setup();
    h.early(opening); await h.waiting();
    await h.runtime.setEarlyReplyPlayback({ ...await h.command(), expectedEarlyReplyRevision: 1, earlyReplyPlayback: "off" });
    await h.runtime.setConnection({ ...BINDING, reconnect: true });
    h.emitPolicy(); h.complete(); await h.idle();
    expect(h.texts()).toEqual([firstBody, `${secondBody} Three.`]);
    expect((await h.runtime.getState()).speech.earlyReplyRevision).toBe(2);
  });

  it("reintroduces yielded speech in Both when another item reached the speaker first", async () => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages" }); h.early(opening); await h.waiting();
    h.early({ ...common, seq: 1, kind: "yield", reason: "stall" });
    h.complete("B reply.", "other");
    await vi.waitFor(() => expect(h.texts().at(-1)).toContain("B reply."));
    h.complete();
    await h.idle();
    expect(h.texts()).toEqual([finalPreamble, firstBody, finalPreamble + "\n\nB reply.", finalPreamble, `${secondBody} Three.`]);
  });

  it("waits for a closed Natural paragraph and starts its microphone only after the sealed tail drains", async () => {
    const h = await setup("natural", { autoListen: true });
    h.early(opening); await h.waiting(); expect(h.texts()).toEqual([]);
    h.early(append); h.early({ ...append, seq: 2, rawStart: append.rawEnd, rawEnd: append.rawEnd, text: "", paragraphEnd: true });
    await vi.waitFor(() => expect(h.texts()).toEqual([`${firstBody} ${secondBody}`])); await h.waiting();
    expect(h.audio.startCapture).not.toHaveBeenCalled();
    h.complete(); await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledTimes(1));
    expect(h.texts()).toEqual([`${firstBody} ${secondBody}`, "Three."]);
  });

  it("gives urgent blocking input two seconds of starvation, while ordinary replies wait", async () => {
    vi.useFakeTimers();
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages" }); h.early(opening); await h.waiting();
    h.early({ ...append, rawEnd: opening.rawEnd + 4, text: "Yes." });
    h.complete("Other reply.", "ordinary"); await vi.advanceTimersByTimeAsync(4_000);
    expect((await h.runtime.getState()).active?.id).toBe(id);
    h.current().callbacks.frame("notification", { sourceEventId: "blocked", generation: 1, voice: "speak",
      payload: { schemaVersion: 6, notificationId: "blocked", event: "input.requested", title: "Input needed", message: "",
        thread: { id: THREAD, title: "Thread" }, occurredAt: new Date().toISOString() } }, h.current().voiceStreamId!);
    await vi.advanceTimersByTimeAsync(1999); expect((await h.runtime.getState()).active?.id).toBe(id);
    await vi.advanceTimersByTimeAsync(1); await h.idle();
    expect(h.texts().at(-1)).toBe("Input needed");
    h.complete(firstBody + " " + yesReply); await h.idle();
    expect(h.texts().at(-1)).toBe(yesReply); expect(h.texts()).not.toContain("Yes.");
  });

  it("expires a starved first paragraph and suppresses unheard queued openings explicitly cleared by Stop", async () => {
    vi.useFakeTimers();
    const h = await setup("natural");
    h.early(yesOpening); await h.waiting();
    await vi.advanceTimersByTimeAsync(60_001); await h.idle();
    expect(h.texts()).toEqual([]);
    h.early({ ...opening, replyId: "c".repeat(64) }); await h.waiting();
    h.early({ ...opening, replyId: "b".repeat(64) });
    expect((await h.runtime.getState()).queue.count).toBe(1);
    await h.runtime.stopPlayback({ ...await h.command(), interactionId: "c".repeat(64) });
    h.complete("Stopped.", "b".repeat(64)); h.complete("Stopped.", "c".repeat(64));
    h.complete(yesReply); await h.idle(); expect(h.texts()).toEqual([yesReply]);
  });

  it("carries an unheard fragment into completion when fresh spans reach the ten-minute lifetime", async () => {
    vi.useFakeTimers();
    const h = await setup("natural");
    h.early(yesOpening); await h.waiting();
    let held = "Yes.";
    for (let seq = 1; seq <= 10; seq++) {
      await vi.advanceTimersByTimeAsync(59_000);
      const text = " Oh.";
      h.early({ ...append, seq, text, rawStart: held.length, rawEnd: held.length + text.length });
      held += text;
    }
    expect((await h.runtime.getState()).active?.id).toBe(id);
    await vi.advanceTimersByTimeAsync(10_000); await h.idle();
    expect(h.texts()).toEqual([]);
    const full = held + " Here is the rest.";
    h.complete(full); await h.idle();
    expect(h.texts()).toEqual([full]);
  });

  it("lets an independently configured failure speak after the user skipped the early reply", async () => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages" }); h.early(opening); await h.waiting();
    await h.runtime.skipCurrentPlayback({ ...await h.command(), interactionId: id });
    const failure = { sourceEventId: id, generation: 1, voice: "speak", userInputRevision: 1,
      payload: { schemaVersion: 6, notificationId: id, event: "turn.failed", title: "Agent turn failed", message: "Thread A",
        thread: { id: THREAD, title: "Thread A" }, turn: { id: "turn-1", outcome: "failed" }, occurredAt: new Date().toISOString() } };
    h.current().callbacks.frame("notification", failure, h.current().voiceStreamId!);
    h.current().callbacks.frame("notification", failure, h.current().voiceStreamId!);
    await h.idle(); expect(h.texts()).toEqual([finalPreamble, firstBody, "Agent turn failed\n\nThread A"]);
  });

  it("retries the authoritative completion once when an early request fails while its seal is in flight", async () => {
    const h = await setup();
    const failure = deferred<void>(); h.speech.speak.mockImplementationOnce(() => failure.promise);
    h.early(opening); await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledOnce());
    h.complete(); failure.reject(new Error("Transient synthesis error.")); await h.idle();
    expect(h.texts()).toEqual([firstBody, completeBody]);
  });
  it("retires a promoted request that has yet to reach audio when superseded", async () => {
    const h = await setup();
    const drain = deferred<void>(), openingSink = deferred<typeof h.playback>();
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    h.audio.createPlayback.mockResolvedValueOnce(h.playback).mockImplementationOnce(() => openingSink.promise);
    h.early(opening); await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    h.early(append);
    await vi.waitFor(() => expect(h.speech.speak).toHaveBeenCalledTimes(2));
    drain.resolve(); await vi.waitFor(() => expect(h.audio.createPlayback).toHaveBeenCalledTimes(2));
    h.early({ ...common, seq: 2, kind: "cancel", reason: "superseded" });
    openingSink.resolve(h.playback); await h.idle();
    expect(h.playback.append).toHaveBeenCalledOnce();
  });

  it("preserves Record as its own interaction while dropping the later seal of the replaced reply", async () => {
    const h = await setup("balanced", { autoListen: true });
    h.early(opening); await h.waiting();
    await h.runtime.recordDuringPlayback({ ...await h.command(), interactionId: id });
    await vi.waitFor(async () => expect((await h.runtime.getState()).phase).toBe("listening"));
    h.early(append); h.complete();
    expect((await h.runtime.getState()).queue.count).toBe(0);
    expect(h.speech.startRecognition).toHaveBeenCalledOnce(); expect(h.texts()).toEqual([firstBody]);
  });

  it("reclaims a definitive cancellation received while Off, preserving other unresolved receipts at capacity", async () => {
    const h = await setup();
    const key = (n: number) => n.toString(16).padStart(64, "0");
    for (let i = 0; i < 4096; i++) {
      h.early({ ...opening, replyId: key(i) });
      h.early({ ...common, replyId: key(i), seq: 1, kind: "cancel", reason: "authority_lost" });
    }
    h.early({ ...opening, replyId: key(4096) });
    expect((await h.runtime.getState()).queue.count).toBe(0);
    await h.runtime.setEarlyReplyPlayback({ ...await h.command(), expectedEarlyReplyRevision: 1, earlyReplyPlayback: "off" });
    h.early({ ...common, replyId: key(1), seq: 2, kind: "cancel", reason: "publication_suppressed" });
    await h.runtime.setEarlyReplyPlayback({ ...await h.command(), expectedEarlyReplyRevision: 2, earlyReplyPlayback: "responsive" });
    h.early({ ...opening, replyId: key(4096) }); await h.waiting();
    expect((await h.runtime.getState()).active?.id).toBe(key(4096));
  });

  it.each(["yield", "reconnect"] as const)("keeps cleanup and Both attribution frozen across %s", async release => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages", cleanSpeechText: true });
    h.early(opening); await h.waiting();
    if (release === "yield") {
      h.early({ ...common, seq: 1, kind: "yield", reason: "markup" }); await h.idle();
    } else {
      await h.runtime.setConnection({ ...BINDING, reconnect: true }); h.emitPolicy();
    }
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
      patch: { announceEvents: false, readAloud: "messages", cleanSpeechText: false } });
    h.complete(`${firstBody} Read [the guide](https://example.test/private).`);
    await h.idle();
    expect(h.texts()).toEqual([finalPreamble, firstBody, "Read the guide."]);
  });

  it("honors announcements-only at seal without repeating an opening preamble that already played", async () => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages" });
    h.early(commentary); await h.waiting();
    h.early({ ...common, seq: 1, kind: "yield", reason: "markup" }); await h.idle();
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
      patch: { announceEvents: true, readAloud: "none" } });
    h.complete("Other reply.", "other"); await h.idle();
    h.progress(`${firstBody} Unread suffix.`); await h.idle();
    expect(h.texts()).toEqual([progressPreamble, firstBody, finalPreamble]);
  });

  it.each([false, true])("reconciles an announcement interrupted during its split preamble (intervening speaker %s)", async intervening => {
    const h = await setup("balanced", { announceEvents: true, readAloud: "messages", speechTextLimit: 23 });
    const pendingDrain = deferred<void>();
    h.playback.finish.mockResolvedValueOnce(undefined).mockImplementationOnce(() => pendingDrain.promise);
    h.early({ ...commentary, threadTitle: "First draft thread title" });
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledTimes(2));
    expect(h.texts()[0]).toBe("Agent progress\n\nFirst ");
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
      patch: { announceEvents: true, readAloud: "none" } });
    pendingDrain.resolve(); await h.idle();
    if (intervening) { h.complete("Other reply.", "other"); await h.idle(); }
    const beforeSeal = h.texts().length;
    h.progress(`${firstBody} Unread suffix.`); await h.idle();
    expect(h.texts().slice(beforeSeal).join("")).toBe(intervening ? progressPreamble : "draft thread title");
  });

  it.each([true, false])("honors Input mode at terminal after an early slice drained in Speak (thread visible %s)", async visible => {
    const h = await setup(); h.early(opening); await h.waiting();
    await h.foreground(true, visible ? THREAD : OTHER, false);
    await h.runtime.updateSettings({ ...await h.command(), expectedRevision: (await h.runtime.getState()).settingsRevision,
      patch: { audioMode: "input", autoListen: true } });
    h.complete();
    if (visible) await vi.waitFor(() => expect(h.audio.startCapture).toHaveBeenCalledOnce());
    else { await h.idle(); expect(h.audio.startCapture).not.toHaveBeenCalled(); }
    expect(h.texts()).toEqual([firstBody]);
  });

  it("retains the terminal barrier when expanded pending speech evicts an unsealed opening", async () => {
    const h = await setup(); await h.foreground(); await h.begin();
    const opened = vi.fn(); await h.runtime.addListener("openThread", opened);
    // Five short cleaned links expand to within four bytes of the pending queue limit.
    const source = "[x](" + "b".repeat(52_423) + ")";
    for (let i = 0; i < 5; i++) h.complete(source, "other-" + i);
    h.early(opening);
    expect((await h.runtime.getState()).queue.count).toBe(6);
    const command: ClientCommand = { id: crypto.randomUUID(), action: "switch_thread", sourceThreadId: THREAD, sourceTurnId: "turn-1",
      threadId: OTHER, listen: false, expiresAt: Date.now() + 60_000 };
    await h.current().callbacks.command(command);
    await h.current().callbacks.command({ ...command, action: "turn_settled", replyEventId: id, replyStreamIds: [h.current().voiceStreamId!] });
    const cleanup = async (cleanSpeechText: boolean) => h.runtime.updateSettings({ ...await h.command(),
      expectedRevision: (await h.runtime.getState()).settingsRevision, patch: { cleanSpeechText } });
    await cleanup(false); expect((await h.runtime.getState()).queue.count).toBe(5);
    await cleanup(true);
    await h.runtime.stopCurrentInteraction({ ...await h.command(), interactionId: (await h.runtime.getState()).active!.id });
    await h.idle(); expect(opened).not.toHaveBeenCalled();
    h.early(append); expect((await h.runtime.getState()).queue.count).toBe(0);
    h.complete(); await h.idle(); await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    expect(h.texts().at(-1)).toBe(completeBody);
  });

  it.each(["finish", "revoke"] as const)("handles continued delivery after a local formatter yield while the speaker drains (%s)", async action => {
    const h = await setup("responsive"), drain = deferred<void>();
    h.playback.finish.mockImplementationOnce(() => drain.promise);
    // A later definition reinterprets the already prepared, literal [guide].
    // The device must stop submitting new speech even if the server still streams.
    const first = "Read this short note about [guide]. ";
    h.early({ ...opening, text: first, rawEnd: first.length });
    await vi.waitFor(() => expect(h.playback.finish).toHaveBeenCalledOnce());
    const suspect = "\n\n[guide]: https://example.test/private\n\nNext.";
    const end = first.length + suspect.length;
    h.early({ ...append, text: suspect, rawStart: first.length, rawEnd: end });
    h.early({ ...append, seq: 2, text: " More.", rawStart: end, rawEnd: end + 6 });
    h.early({ ...common, seq: 3, kind: "yield", reason: "item_done" });
    expect((await h.runtime.getState()).active?.id).toBe(id);
    expect(h.playback.cancel).not.toHaveBeenCalled();
    expect(h.texts()).toEqual([first.trim()]);
    if (action === "revoke") {
      h.early({ ...common, seq: 4, kind: "cancel", reason: "authority_lost" });
      expect((await h.runtime.getState()).active).toBeNull();
    }
    drain.resolve(); await h.idle();
    h.complete(first + "Authoritative tail."); await h.idle();
    expect(h.texts()).toEqual([first.trim(), action === "finish" ? "Authoritative tail." : first + "Authoritative tail."]);
  });

});
