import { afterEach, describe, expect, it, vi } from "vitest";
import type { RealtimeVoiceEndResponse } from "../../shared/protocol/realtime-voice.js";
import { ElectronRealtimeVoice, type ElectronRealtimeMedia } from "./electron-voice-realtime.js";
import type { NativeRealtimeVoiceTarget } from "./native-voice-plugin.js";

const callId = "78341fae-a541-415a-984b-510d60e7fba4";
const threadId = "8f03de36-b653-42cf-89b2-c214c7325692";
const threadTarget = { kind: "thread", threadId, threadTitle: "Default thread" } as const;
const responsesTarget = { kind: "responses" } as const;
const callTargets = [
  { target: threadTarget, requestTarget: { kind: "thread", threadId } },
  { target: responsesTarget, requestTarget: responsesTarget },
] as const;
const registration = { clientId: "11111111-1111-4111-8111-111111111111", connectionToken: "c".repeat(43), resumeToken: "r".repeat(43) };
const status = { available: true, call: null };
const lease = { leaseMilliseconds: 15_000 };
const responsesUnavailableError = "The selected GPT model or its tools are unavailable. Check the server’s OpenAI project access or choose another model.";
const replyConflicts = [
  {
    code: "realtime_reply_tools_unavailable",
    message: "Enable both voice tools in the default thread’s Agent tools, or choose Automatic replies.",
  },
  {
    code: "realtime_reply_runtime_unavailable",
    message: "The default thread’s backend can’t run voice reply tools. Check its status in Settings or choose Automatic replies.",
  },
];

function failureResponse(code: string, status = 409): Response {
  return Response.json({ error: { code, message: "Realtime unavailable.", retryable: false } }, { status });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(accept => { resolve = accept; }), resolve };
}

function microphone() {
  const track = Object.assign(new EventTarget(), { enabled: true, readyState: "live", kind: "audio", stop: vi.fn() });
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  return { track, stream };
}

function fixture() {
  vi.useFakeTimers();
  let standby = false;
  const input = microphone();
  const remote = microphone();
  const output = { srcObject: null, play: vi.fn(async () => {}), pause: vi.fn() };
  const events = Object.assign(new EventTarget(), { close: vi.fn() });
  const peer = Object.assign(new EventTarget(), {
    iceGatheringState: "complete", connectionState: "new", localDescription: { sdp: "gathered-offer" },
    createDataChannel: vi.fn(() => events),
    addTrack: vi.fn(() => expect(input.track.enabled).toBe(false)),
    createOffer: vi.fn(async () => ({ sdp: "initial-offer" })),
    setLocalDescription: vi.fn(async () => {}),
    setRemoteDescription: vi.fn(async () => {}),
    close: vi.fn(),
  });
  const media: ElectronRealtimeMedia = {
    available: vi.fn(() => true), openMicrophone: vi.fn(async () => input.stream),
    createPeer: vi.fn(() => peer as unknown as RTCPeerConnection),
    createOutput: vi.fn(() => output as unknown as HTMLAudioElement), createStream: vi.fn(() => remote.stream),
  };
  const request = vi.fn(async (path: string, _init?: RequestInit) => {
    if (path.endsWith("/status")) return Response.json(status);
    if (path.endsWith("/calls")) return Response.json({ ...lease, answerSdp: "answer" });
    if (path.endsWith("/heartbeat")) return Response.json({ ...lease, standby });
    throw new Error("Unexpected request.");
  });
  const endRequest = vi.fn(async (): Promise<RealtimeVoiceEndResponse> => ({ reason: null }));
  const prepareRealtimeEnd = vi.fn((_callId: string) => endRequest);
  const setAudioActive = vi.fn(async () => {});
  const voice = new ElectronRealtimeVoice({ changed: vi.fn(), setAudioActive, uuid: () => callId, media, now: Date.now });
  voice.bind({ registration, request, prepareRealtimeEnd });
  return {
    voice, request, media, input, output, events, peer, setAudioActive, endRequest, prepareRealtimeEnd,
    setStandby(value: boolean) { standby = value; },
    connectPeer() {
      peer.connectionState = "connected";
      peer.dispatchEvent(new Event("connectionstatechange"));
    },
    deliverTrack() {
      peer.dispatchEvent(Object.assign(new Event("track"), { track: remote.track }));
    },
    async start(target: NativeRealtimeVoiceTarget = threadTarget) {
      await vi.advanceTimersByTimeAsync(0);
      voice.start(target, "usb-mic");
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("Electron Realtime audio", () => {
  it.each(callTargets)("waits for a connected peer and lease before unmuting or playing for $target.kind", async ({ target, requestTarget }) => {
    const h = fixture();
    await h.start(target);
    expect(h.voice.state).toMatchObject({ phase: "connecting", target });
    expect(() => h.voice.start(target.kind === "thread" ? responsesTarget : threadTarget)).toThrow("already in progress");
    expect(h.media.openMicrophone).toHaveBeenCalledOnce();
    expect(h.media.openMicrophone).toHaveBeenCalledWith({ video: false, audio: expect.objectContaining({ deviceId: { exact: "usb-mic" }, echoCancellation: true }) });
    expect(h.peer.createDataChannel).toHaveBeenCalledWith("oai-events");
    const start = h.request.mock.calls.find(([path]) => path.endsWith("/calls"))?.[1];
    expect(JSON.parse(String(start?.body))).toEqual({ callId, target: requestTarget, offerSdp: "gathered-offer" });
    expect(h.peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "answer" });
    h.deliverTrack();
    expect(h.input.track.enabled).toBe(false);
    expect(h.output.play).not.toHaveBeenCalled();

    const pending = deferred<Response>();
    h.request.mockImplementationOnce(async () => pending.promise);
    h.connectPeer();
    expect(h.input.track.enabled).toBe(false);
    const renew = h.request.mock.calls.at(-1)!;
    expect(renew[0]).toBe(`/api/realtime-voice/calls/${callId}/heartbeat`);
    expect(JSON.parse(String(renew[1]?.body))).toEqual({ mediaConnected: true });
    pending.resolve(Response.json({ ...lease, standby: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.voice.state).toMatchObject({ phase: "active", target });
    expect(h.input.track.enabled).toBe(true);
    expect(h.output.play).toHaveBeenCalledOnce();

    const generation = h.voice.state.generation;
    h.voice.setMuted(generation, true);
    expect(h.voice.state.muted).toBe(true);
    expect(h.input.track.enabled).toBe(false);
    h.voice.setMuted(generation, false);
    expect(h.input.track.enabled).toBe(true);
    h.endRequest.mockResolvedValueOnce({ reason: target.kind === "thread" ? "inactivity" : "responses_unavailable" });
    h.voice.end(generation);
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    expect(h.events.close).toHaveBeenCalledOnce();
    expect(h.peer.close).toHaveBeenCalledOnce();
    expect(h.output.pause).toHaveBeenCalledOnce();
    expect(h.output.srcObject).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.prepareRealtimeEnd).toHaveBeenCalledExactlyOnceWith(callId);
    expect(h.endRequest).toHaveBeenCalledOnce();
    expect(h.setAudioActive.mock.calls).toEqual([[true], [false]]);
    expect(h.voice.state).toMatchObject({ phase: "idle", target: null, endedForInactivity: false, error: null });
    h.voice.bind(undefined);
  });

  it.each(replyConflicts)("explains $code when the server rejects call setup", async ({ code, message }) => {
    const h = fixture();
    h.request.mockResolvedValueOnce(failureResponse(code));
    await h.start();
    expect(h.voice.state).toMatchObject({ phase: "idle", error: message });
    expect(h.peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    h.voice.bind(undefined);
  });

  it.each([
    { target: responsesTarget, code: "conflict", status: 409, error: "Sedes could not start the call. Check whether another call is active." },
    ...callTargets.flatMap(({ target }) => [
      { target, code: "realtime_responses_unavailable", status: 503, error: responsesUnavailableError },
      { target, code: "runtime_unavailable", status: 503, error: "Sedes could not start the Realtime call." },
    ]),
  ])("explains $code when $target.kind setup is rejected", async ({ target, code, status, error }) => {
    const h = fixture();
    h.request.mockResolvedValueOnce(failureResponse(code, status));
    await h.start(target);
    expect(h.voice.state).toMatchObject({ phase: "idle", target: null, error });
    expect(h.peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    h.voice.bind(undefined);
  });

  it.each(replyConflicts)("stops an active call and explains $code from a heartbeat", async ({ code, message }) => {
    const h = fixture();
    await h.start();
    h.connectPeer();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.voice.state.phase).toBe("active");
    expect(h.input.track.enabled).toBe(true);

    h.request.mockResolvedValueOnce(failureResponse(code));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.voice.state).toMatchObject({ phase: "idle", error: message, endedForInactivity: false });
    expect(h.input.track.enabled).toBe(false);
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    expect(h.output.pause).toHaveBeenCalledOnce();
    expect(h.endRequest).toHaveBeenCalledOnce();
    h.voice.bind(undefined);
  });

  it.each(callTargets)("reflects standby and preserves mute and hangup for $target.kind", async ({ target }) => {
    const h = fixture();
    await h.start(target);
    expect(h.voice.state.timing).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    h.setStandby(true);
    h.connectPeer();
    await vi.advanceTimersByTimeAsync(0);
    const generation = h.voice.state.generation;
    expect(h.voice.state).toMatchObject({ phase: "active", target, standby: true, muted: false });
    expect(h.voice.state.timing).toEqual({ activeMilliseconds: 0, standbyMilliseconds: 0, videoMilliseconds: 0 });
    expect(h.input.track.enabled).toBe(true);

    h.voice.setMuted(generation, true);
    h.setStandby(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.voice.state).toMatchObject({ phase: "active", generation, standby: false, muted: true });
    expect(h.voice.state.timing).toEqual({ activeMilliseconds: 0, standbyMilliseconds: 5_000, videoMilliseconds: 0 });
    expect(h.input.track.enabled).toBe(false);

    h.setStandby(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.voice.state).toMatchObject({ phase: "active", generation, standby: true, muted: true });
    expect(h.voice.state.timing).toEqual({ activeMilliseconds: 5_000, standbyMilliseconds: 5_000, videoMilliseconds: 0 });
    await vi.advanceTimersByTimeAsync(1_250);
    expect(h.voice.state.timing).toEqual({ activeMilliseconds: 5_000, standbyMilliseconds: 6_250, videoMilliseconds: 0 });
    expect(h.peer.close).not.toHaveBeenCalled();
    h.voice.setMuted(generation, false);
    expect(h.input.track.enabled).toBe(true);
    h.voice.end(generation);
    expect(h.voice.state.timing).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.endRequest).toHaveBeenCalledOnce();
    expect(h.voice.state).toMatchObject({ phase: "idle", standby: false });
    h.voice.bind(undefined);
  });

  it("stops media at the local deadline even when a renewal response arrives later", async () => {
    const h = fixture();
    await h.start();
    h.connectPeer();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.input.track.enabled).toBe(true);
    const pending = deferred<Response>();
    h.request.mockImplementationOnce(async () => pending.promise);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.input.track.enabled).toBe(false);
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    expect(h.voice.state).toMatchObject({ phase: "idle", error: "The Sedes Realtime lease ended.", endedForInactivity: false });
    pending.resolve(Response.json({ ...lease, standby: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.voice.state).toMatchObject({ phase: "idle", standby: false });
    expect(h.input.track.enabled).toBe(false);
    h.voice.bind(undefined);
  });

  it.each(["media", "heartbeat"])("stops media immediately and classifies inactivity after %s closes first", async first => {
    const h = fixture();
    await h.start();
    h.connectPeer();
    await vi.advanceTimersByTimeAsync(0);
    const end = deferred<RealtimeVoiceEndResponse>();
    h.endRequest.mockReturnValueOnce(end.promise);

    if (first === "media") h.events.dispatchEvent(new Event("close"));
    else {
      h.request.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(h.voice.state.phase).toBe("ending");
    expect(h.input.track.enabled).toBe(false);
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    expect(h.output.pause).toHaveBeenCalledOnce();
    end.resolve({ reason: "inactivity" });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.voice.state).toMatchObject({ phase: "idle", availability: "available", error: null, endedForInactivity: true });
    h.voice.start(threadTarget);
    expect(h.voice.state.endedForInactivity).toBe(false);
    h.voice.bind(undefined);
  });

  it.each(callTargets.flatMap(({ target }) => [
    { target, first: "peer close during setup" },
    { target, first: "peer close while active" },
    { target, first: "heartbeat" },
  ]))("reports GPT model failure for $target.kind after $first", async ({ target, first }) => {
    const h = fixture();
    await h.start(target);
    const end = deferred<RealtimeVoiceEndResponse>();
    h.endRequest.mockReturnValueOnce(end.promise);

    if (first !== "peer close during setup") {
      h.connectPeer();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.voice.state.phase).toBe("active");
    } else expect(h.voice.state.phase).toBe("connecting");
    if (first !== "heartbeat") {
      h.events.dispatchEvent(new Event("close"));
      expect(h.voice.state.error).toBe("The Realtime audio connection ended.");
      end.resolve({ reason: "responses_unavailable" });
    } else {
      h.request.mockResolvedValueOnce(failureResponse("realtime_responses_unavailable", 503));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.voice.state.error).toBe(responsesUnavailableError);
      end.resolve({ reason: null });
    }
    expect(h.voice.state.phase).toBe("ending");
    expect(h.input.track.enabled).toBe(false);
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    expect(h.output.pause).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.voice.state).toMatchObject({ phase: "idle", target: null, error: responsesUnavailableError, endedForInactivity: false });
    h.voice.bind(undefined);
  });

  it("discards microphone access that resolves after the connection was replaced", async () => {
    const h = fixture();
    const pending = deferred<MediaStream>();
    vi.mocked(h.media.openMicrophone).mockReturnValueOnce(pending.promise);
    await h.start();
    expect(h.voice.state.phase).toBe("connecting");
    h.voice.bind(undefined);
    pending.resolve(h.input.stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    expect(h.request.mock.calls.map(([path]) => path)).toEqual(["/api/realtime-voice/status"]);
    expect(h.voice.state).toMatchObject({ phase: "idle", availability: "unknown" });
  });

  it("does not open a microphone while a server reservation exists", async () => {
    const h = fixture();
    h.voice.bind(undefined);
    h.request.mockResolvedValueOnce(Response.json({ available: true, call: { phase: "active", standby: true, deviceName: "Android", ownedByClient: false } }));
    h.voice.bind({ registration, request: h.request, prepareRealtimeEnd: h.prepareRealtimeEnd });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.voice.state.otherCall).toEqual({ phase: "active", standby: true, deviceName: "Android" });
    expect(() => h.voice.start(threadTarget)).toThrow("already in progress");
    expect(() => h.voice.start(responsesTarget)).toThrow("already in progress");
    expect(h.media.openMicrophone).not.toHaveBeenCalled();
    h.voice.bind(undefined);
  });
});
