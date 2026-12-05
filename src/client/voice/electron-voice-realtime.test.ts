import { afterEach, describe, expect, it, vi } from "vitest";
import { ElectronRealtimeVoice, type ElectronRealtimeMedia } from "./electron-voice-realtime.js";

const callId = "78341fae-a541-415a-984b-510d60e7fba4";
const threadId = "8f03de36-b653-42cf-89b2-c214c7325692";
const registration = { clientId: "11111111-1111-4111-8111-111111111111", connectionToken: "c".repeat(43), resumeToken: "r".repeat(43) };
const status = { available: true, call: null };
const lease = { leaseMilliseconds: 15_000 };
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

function replyConflict(code: string): Response {
  return Response.json({ error: { code, message: "Voice replies unavailable.", retryable: false } }, { status: 409 });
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
  const endRequest = vi.fn(async () => ({ endedForInactivity: false }));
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
    async start() {
      await vi.advanceTimersByTimeAsync(0);
      voice.start(threadId, "Default thread", "usb-mic");
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("Electron Realtime audio", () => {
  it("waits for a connected peer and acknowledged lease before unmuting or playing", async () => {
    const h = fixture();
    await h.start();
    expect(h.voice.state).toMatchObject({ phase: "connecting", threadId, threadTitle: "Default thread" });
    expect(h.media.openMicrophone).toHaveBeenCalledOnce();
    expect(h.media.openMicrophone).toHaveBeenCalledWith({ video: false, audio: expect.objectContaining({ deviceId: { exact: "usb-mic" }, echoCancellation: true }) });
    expect(h.peer.createDataChannel).toHaveBeenCalledWith("oai-events");
    const start = h.request.mock.calls.find(([path]) => path.endsWith("/calls"))?.[1];
    expect(JSON.parse(String(start?.body))).toEqual({ callId, threadId, offerSdp: "gathered-offer" });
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
    expect(h.voice.state.phase).toBe("active");
    expect(h.input.track.enabled).toBe(true);
    expect(h.output.play).toHaveBeenCalledOnce();

    const generation = h.voice.state.generation;
    h.voice.setMuted(generation, true);
    expect(h.voice.state.muted).toBe(true);
    expect(h.input.track.enabled).toBe(false);
    h.voice.setMuted(generation, false);
    expect(h.input.track.enabled).toBe(true);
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
    expect(h.voice.state.phase).toBe("idle");
    h.voice.bind(undefined);
  });

  it.each(replyConflicts)("explains $code when the server rejects call setup", async ({ code, message }) => {
    const h = fixture();
    h.request.mockResolvedValueOnce(replyConflict(code));
    await h.start();
    expect(h.voice.state).toMatchObject({ phase: "idle", error: message });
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

    h.request.mockResolvedValueOnce(replyConflict(code));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.voice.state).toMatchObject({ phase: "idle", error: message, endedForInactivity: false });
    expect(h.input.track.enabled).toBe(false);
    expect(h.input.track.stop).toHaveBeenCalledOnce();
    expect(h.output.pause).toHaveBeenCalledOnce();
    expect(h.endRequest).toHaveBeenCalledOnce();
    h.voice.bind(undefined);
  });

  it("reflects standby on the same connected call and preserves mute and hangup", async () => {
    const h = fixture();
    await h.start();
    h.setStandby(true);
    h.connectPeer();
    await vi.advanceTimersByTimeAsync(0);
    const generation = h.voice.state.generation;
    expect(h.voice.state).toMatchObject({ phase: "active", standby: true, muted: false });
    expect(h.input.track.enabled).toBe(true);

    h.voice.setMuted(generation, true);
    h.setStandby(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.voice.state).toMatchObject({ phase: "active", generation, standby: false, muted: true });
    expect(h.input.track.enabled).toBe(false);

    h.setStandby(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.voice.state).toMatchObject({ phase: "active", generation, standby: true, muted: true });
    expect(h.peer.close).not.toHaveBeenCalled();
    h.voice.setMuted(generation, false);
    expect(h.input.track.enabled).toBe(true);
    h.voice.end(generation);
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
    const end = deferred<{ endedForInactivity: boolean }>();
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
    end.resolve({ endedForInactivity: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.voice.state).toMatchObject({ phase: "idle", availability: "available", error: null, endedForInactivity: true });
    h.voice.start(threadId, "Default thread");
    expect(h.voice.state.endedForInactivity).toBe(false);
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
    expect(() => h.voice.start(threadId, null)).toThrow("already in progress");
    expect(h.media.openMicrophone).not.toHaveBeenCalled();
    h.voice.bind(undefined);
  });
});
