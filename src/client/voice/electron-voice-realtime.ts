import { apiErrorSchema } from "../../shared/protocol/api.js";
import {
  realtimeVoiceHeartbeatResponseSchema, realtimeVoiceStartResponseSchema, realtimeVoiceStatusSchema,
  type RealtimeVoiceEndResponse, type RealtimeVoiceTarget,
} from "../../shared/protocol/realtime-voice.js";
import type { ElectronVoiceConnectionLike } from "./electron-voice-connection.js";
import { emptyRealtimeVoiceState, type NativeRealtimeVoiceState, type NativeRealtimeVoiceTarget } from "./native-voice-plugin.js";
import { elapsedCallTime, type RealtimeClock } from "./realtime-voice-cost.js";

const callsPath = "/api/realtime-voice/calls";
const statusInterval = 4_000;
const controlTimeout = 5_000;
const setupTimeout = 45_000;
const setupRequestTimeout = 30_000;
const statusError = "Could not check Realtime availability. Trying again.";
const playbackError = "Could not play Realtime audio on this device.";
const responsesUnavailableError = "The selected GPT model or its tools are unavailable. Check the server’s OpenAI project access or choose another model.";

type Connection = Pick<ElectronVoiceConnectionLike, "registration" | "request" | "prepareRealtimeEnd">;

export interface ElectronRealtimeMedia {
  available(): boolean;
  openMicrophone(options: MediaStreamConstraints): Promise<MediaStream>;
  createPeer(): RTCPeerConnection;
  createOutput(): HTMLAudioElement;
  createAudioContext(): AudioContext;
  createStream(track: MediaStreamTrack): MediaStream;
}

const rendererMedia: ElectronRealtimeMedia = {
  available: () => !!(globalThis.RTCPeerConnection && globalThis.Audio && globalThis.AudioContext && globalThis.navigator?.mediaDevices?.getUserMedia),
  openMicrophone: options => navigator.mediaDevices.getUserMedia(options),
  createPeer: () => new RTCPeerConnection(),
  createOutput: () => new Audio(),
  createAudioContext: () => new AudioContext({ latencyHint: "interactive" }),
  createStream: track => new MediaStream([track]),
};

interface LiveCall {
  id: string;
  target: NativeRealtimeVoiceTarget;
  connection: Connection;
  abort: AbortController;
  microphone?: MediaStream;
  peer?: RTCPeerConnection;
  events?: RTCDataChannel;
  gainPercent: number;
  context?: AudioContext;
  output?: { element: HTMLAudioElement; gainNode: GainNode; track?: MediaStreamTrack; source?: MediaStreamAudioSourceNode };
  setup?: ReturnType<typeof setTimeout>;
  expiry?: ReturnType<typeof setTimeout>;
  renewal?: ReturnType<typeof setTimeout>;
  deadline?: number;
  clock?: RealtimeClock;
  endRequest?: () => Promise<RealtimeVoiceEndResponse>;
  answerApplied: boolean;
  renewing: boolean;
  pageHidden: () => void;
}

interface RealtimeOptions {
  changed(): void;
  setAudioActive(active: boolean): Promise<void>;
  uuid(): string;
  now?(): number;
  media?: ElectronRealtimeMedia;
}

class RealtimeSetupError extends Error {}

function post(body: unknown, signal: AbortSignal): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal };
}

async function realtimeRequestFailure(response: Response, target: NativeRealtimeVoiceTarget): Promise<string | undefined> {
  const threadReplyConflict = target.kind === "thread" && response.status === 409;
  const serviceUnavailable = response.status === 503;
  if (!threadReplyConflict && !serviceUnavailable) {
    await response.body?.cancel();
    return;
  }
  const failure = apiErrorSchema.safeParse(await response.json().catch(() => undefined));
  if (!failure.success) return;
  if (serviceUnavailable) return failure.data.error.code === "realtime_responses_unavailable" ? responsesUnavailableError : undefined;
  switch (failure.data.error.code) {
    case "realtime_reply_tools_unavailable":
      return "Enable both voice tools in the default thread’s Agent tools, or choose Automatic replies.";
    case "realtime_reply_runtime_unavailable":
      return "The default thread’s backend can’t run voice reply tools. Check its status in Settings or choose Automatic replies.";
  }
}

function waitForIceGathering(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finished = (error?: Error) => {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", changed);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => {
      if (peer.iceGatheringState === "complete") finished();
    };
    const aborted = () => finished(new Error("The Realtime call ended."));
    const timer = setTimeout(() => finished(new RealtimeSetupError("Could not prepare the Realtime audio connection.")), 10_000);
    signal.addEventListener("abort", aborted, { once: true });
    peer.addEventListener("icegatheringstatechange", changed);
    if (signal.aborted) aborted();
    else changed();
  });
}

/** Owns the renderer's one call and the account's call status while Realtime is selected. */
export class ElectronRealtimeVoice {
  readonly #media: ElectronRealtimeMedia;
  readonly #now: () => number;
  #connection?: Connection;
  #call?: LiveCall;
  #status?: AbortController;
  #statusTimer?: ReturnType<typeof setTimeout>;
  #state = emptyRealtimeVoiceState();

  constructor(readonly options: RealtimeOptions) {
    this.#media = options.media ?? rendererMedia;
    this.#now = options.now ?? (() => performance.now());
  }

  get state(): NativeRealtimeVoiceState {
    const clock = this.#call?.clock;
    return this.#state.phase === "active" && clock
      ? { ...this.#state, timing: elapsedCallTime(clock, this.#now()) }
      : this.#state;
  }

  /** Runtime owns connection selection. Losing a registration never restarts a call. */
  bind(connection: Connection | undefined): void {
    if (this.#connection === connection) return;
    this.#connection = undefined;
    this.#clearStatus();
    this.end();
    this.#call = undefined;
    this.#connection = connection;
    this.#state = { ...emptyRealtimeVoiceState(), generation: this.#state.generation };
    this.#pollStatus();
  }

  #change(patch: Partial<NativeRealtimeVoiceState>): void {
    this.#state = { ...this.#state, ...patch };
    this.options.changed();
  }

  #clearStatus(): void {
    clearTimeout(this.#statusTimer);
    this.#statusTimer = undefined;
    this.#status?.abort();
    this.#status = undefined;
  }

  #pollStatus(): void {
    const connection = this.#connection;
    if (!connection?.registration || this.#call || this.#status) return;
    if (!this.#media.available()) {
      this.#change({ availability: "unavailable", error: "Realtime audio is unavailable in this window." });
      return;
    }
    const request = new AbortController();
    this.#status = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(controlTimeout)]);
    const current = () => this.#status === request && this.#connection === connection && !this.#call;
    void (async () => {
      try {
        const response = await connection.request("/api/realtime-voice/status", { signal });
        if (!response.ok) { await response.body?.cancel(); throw new Error(); }
        const status = realtimeVoiceStatusSchema.parse(await response.json());
        if (!current() || signal.aborted) return;
        // An owner with no local peer may have started in a previous renderer.
        const otherCall = status.call && { phase: status.call.phase, standby: status.call.standby, deviceName: status.call.deviceName };
        this.#change({
          availability: status.available ? "available" : "unavailable", otherCall,
          ...(this.#state.error === statusError ? { error: null } : {}),
        });
      } catch {
        if (current()) this.#change({ availability: "unknown", error: this.#state.error ?? statusError });
      } finally {
        if (current()) {
          this.#status = undefined;
          this.#statusTimer = setTimeout(() => this.#pollStatus(), statusInterval);
        }
      }
    })();
  }

  start(target: NativeRealtimeVoiceTarget, gainPercent: number, deviceId?: string): void {
    const connection = this.#connection;
    if (!connection?.registration) throw new Error("The Sedes connection is unavailable.");
    if (this.#call || this.#state.otherCall) throw new Error("A Realtime call is already in progress.");
    if (!this.#media.available() || this.#state.availability !== "available") throw new Error("Realtime audio is unavailable.");
    this.#clearStatus();
    const call: LiveCall = {
      id: this.options.uuid(), target, connection, gainPercent, abort: new AbortController(),
      answerApplied: false, renewing: false,
      pageHidden: () => this.end(),
    };
    this.#call = call;
    globalThis.window?.addEventListener("pagehide", call.pageHidden);
    call.setup = setTimeout(() => this.#stop(call, "The Realtime audio connection did not start."), setupTimeout);
    this.#change({ phase: "connecting", generation: this.#state.generation + 1, target, muted: false,
      error: null, endedForInactivity: false });
    void this.#connect(call, deviceId).catch(error => this.#stop(call,
      error instanceof RealtimeSetupError ? error.message : "Could not start the Realtime call."));
  }

  #assertCurrent(call: LiveCall): void {
    call.abort.signal.throwIfAborted();
    if (this.#connection !== call.connection || !call.connection.registration) throw new Error("The Sedes connection is unavailable.");
  }

  async #connect(call: LiveCall, deviceId?: string): Promise<void> {
    this.#assertCurrent(call);
    await this.options.setAudioActive(true);
    this.#assertCurrent(call);
    let microphone: MediaStream;
    try {
      microphone = await this.#media.openMicrophone({ video: false, audio: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: true,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      } });
    } catch {
      throw new RealtimeSetupError("Could not open the microphone. Check the selected device and its permissions.");
    }
    if (call.abort.signal.aborted) { microphone.getTracks().forEach(track => track.stop()); return; }
    call.microphone = microphone;
    this.#assertCurrent(call);
    const tracks = microphone.getAudioTracks();
    if (!tracks.length || tracks.some(track => track.readyState !== "live")) throw new RealtimeSetupError("The microphone did not provide live audio.");
    for (const track of tracks) {
      track.enabled = false;
      track.addEventListener("ended", () => this.#stop(call, "The microphone became unavailable."), { once: true });
    }
    let context: AudioContext;
    try {
      context = call.context = this.#media.createAudioContext();
      await context.resume();
    } catch {
      throw new RealtimeSetupError(playbackError);
    }
    this.#assertCurrent(call);
    try {
      if (context.state !== "running") throw new Error();
      context.addEventListener("statechange", () => {
        if (context.state !== "running") this.#stop(call, playbackError);
      }, { signal: call.abort.signal });
      // Keep Chromium's remote media element playing. Only the Web Audio path is audible.
      const element = this.#media.createOutput();
      element.muted = true;
      const gainNode = context.createGain();
      gainNode.gain.value = call.gainPercent / 100;
      gainNode.connect(context.destination);
      call.output = { element, gainNode };
    } catch {
      throw new RealtimeSetupError(playbackError);
    }
    const peer = call.peer = this.#media.createPeer();
    const output = call.output;
    peer.addEventListener("track", event => {
      if (call.abort.signal.aborted || event.track.kind !== "audio") return;
      output.track = event.track;
      this.#playOutput(call);
    });
    peer.addEventListener("connectionstatechange", () => {
      if (call.abort.signal.aborted) return;
      if (["closed", "failed", "disconnected"].includes(peer.connectionState)) this.#stop(call, "The Realtime audio connection ended.");
      else if (peer.connectionState === "connected" && call.answerApplied) void this.#renew(call);
    });
    call.events = peer.createDataChannel("oai-events");
    call.events.addEventListener("close", () => this.#stop(call, "The Realtime audio connection ended."));
    for (const track of tracks) peer.addTrack(track, microphone);
    const offer = await peer.createOffer();
    this.#assertCurrent(call);
    await peer.setLocalDescription(offer);
    await waitForIceGathering(peer, call.abort.signal);
    this.#assertCurrent(call);
    const offerSdp = peer.localDescription?.sdp;
    if (!offerSdp) throw new RealtimeSetupError("Could not prepare the Realtime audio connection.");
    call.endRequest = call.connection.prepareRealtimeEnd(call.id);
    const signal = AbortSignal.any([call.abort.signal, AbortSignal.timeout(setupRequestTimeout)]);
    const target: RealtimeVoiceTarget = call.target.kind === "thread"
      ? { kind: "thread", threadId: call.target.threadId } : call.target;
    const response = await call.connection.request(callsPath, post({ callId: call.id, target, offerSdp }, signal));
    if (!response.ok) {
      const failure = await realtimeRequestFailure(response, call.target);
      let message = "Sedes could not start the Realtime call.";
      if (response.status === 409) message = target.kind === "thread"
        ? "Sedes could not start the call. Check the default thread and current call."
        : "Sedes could not start the call. Check whether another call is active.";
      throw new RealtimeSetupError(failure ?? message);
    }
    const { answerSdp } = realtimeVoiceStartResponseSchema.parse(await response.json());
    this.#assertCurrent(call);
    signal.throwIfAborted();
    await peer.setRemoteDescription({ type: "answer", sdp: answerSdp });
    this.#assertCurrent(call);
    call.answerApplied = true;
    await this.#renew(call);
  }

  #playOutput(call: LiveCall): void {
    const { output, context } = call;
    if (call.abort.signal.aborted || this.#state.phase !== "active" || !output?.track || !context) return;
    if (call.deadline === undefined || this.#now() >= call.deadline) {
      this.#stop(call, "The Sedes Realtime lease ended.");
      return;
    }
    try {
      output.source?.disconnect();
      const stream = this.#media.createStream(output.track);
      output.element.srcObject = stream;
      const source = output.source = context.createMediaStreamSource(stream);
      source.connect(output.gainNode);
      void output.element.play().catch(() => {
        // A replacement track interrupts the previous element play request.
        if (output.source === source) this.#stop(call, playbackError);
      });
    } catch { this.#stop(call, playbackError); }
  }

  setGain(gainPercent: number): void {
    const call = this.#call;
    if (!call || call.abort.signal.aborted) return;
    call.gainPercent = gainPercent;
    if (!call.output || !call.context) return;
    const gain = call.output.gainNode.gain;
    if (!call.output.source) gain.value = gainPercent / 100;
    else {
      // A short ramp avoids clicks while still reaching silence at exactly 0%.
      const now = call.context.currentTime, previous = gain.value;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(previous, now);
      gain.linearRampToValueAtTime(gainPercent / 100, now + 0.01);
    }
  }

  async #renew(call: LiveCall): Promise<void> {
    if (call.abort.signal.aborted || call.renewing) return;
    call.renewing = true;
    clearTimeout(call.renewal);
    const started = this.#now();
    const currentDeadline = call.deadline;
    const mediaConnected = call.peer?.connectionState === "connected";
    try {
      this.#assertCurrent(call);
      if (currentDeadline !== undefined && started >= currentDeadline) throw new Error();
      const signal = AbortSignal.any([call.abort.signal, AbortSignal.timeout(controlTimeout)]);
      const response = await call.connection.request(`${callsPath}/${call.id}/heartbeat`, post({ mediaConnected }, signal));
      if (!response.ok) {
        this.#stop(call, await realtimeRequestFailure(response, call.target) ?? "The Sedes Realtime lease ended.");
        return;
      }
      const { leaseMilliseconds, standby } = realtimeVoiceHeartbeatResponseSchema.parse(await response.json());
      this.#assertCurrent(call);
      signal.throwIfAborted();
      // Measure from sending, not receipt. A delayed response never extends an expired local lease.
      const deadline = started + leaseMilliseconds;
      const now = this.#now();
      if (now >= deadline || currentDeadline !== undefined && now >= currentDeadline) throw new Error();
      call.deadline = deadline;
      clearTimeout(call.expiry);
      call.expiry = setTimeout(() => this.#stop(call, "The Sedes Realtime lease ended."), deadline - now);
      if (mediaConnected && call.peer?.connectionState === "connected" && this.#state.phase === "connecting") {
        clearTimeout(call.setup);
        call.clock = { activeMilliseconds: 0, standbyMilliseconds: 0, videoMilliseconds: 0,
          phase: standby ? "standby" : "audio", sampledAt: Math.floor(now) };
        this.#change({ phase: "active", standby });
        this.#applyMute(call);
        this.#playOutput(call);
      } else if (call.clock && this.#state.standby !== standby) {
        call.clock = { ...elapsedCallTime(call.clock, now), phase: standby ? "standby" : "audio", sampledAt: Math.floor(now) };
        this.#change({ standby });
      }
      const connectedSinceRequest = !mediaConnected && call.peer?.connectionState === "connected";
      if (!call.abort.signal.aborted) call.renewal = setTimeout(() => void this.#renew(call),
        connectedSinceRequest ? 0 : Math.max(0, Math.min(controlTimeout, leaseMilliseconds / 3) - (now - started)));
    } catch {
      this.#stop(call, "The Sedes Realtime lease ended.");
    } finally {
      call.renewing = false;
    }
  }

  #applyMute(call: LiveCall): void {
    for (const track of call.microphone?.getAudioTracks() ?? []) track.enabled = !call.abort.signal.aborted &&
      call.peer?.connectionState === "connected" && this.#state.phase === "active" &&
      !this.#state.muted && call.deadline !== undefined && this.#now() < call.deadline;
  }

  setMuted(generation: number, muted: boolean): void {
    const call = this.#call;
    if (!call || this.#state.generation !== generation || this.#state.phase !== "active") throw new Error("The Realtime call is not active.");
    this.#change({ muted });
    this.#applyMute(call);
  }

  end(generation?: number, error?: string): void {
    if (generation !== undefined && this.#state.generation !== generation) throw new Error("This Realtime call has ended.");
    if (this.#call) this.#stop(this.#call, error);
  }

  #stop(call: LiveCall, error?: string): void {
    if (this.#call !== call || call.abort.signal.aborted) return;
    const wasActive = this.#state.phase === "active";
    const automaticEnd = error !== undefined;
    // Release media synchronously. Cleanup at Sedes is bounded and best-effort.
    call.abort.abort();
    clearTimeout(call.setup); clearTimeout(call.expiry); clearTimeout(call.renewal);
    globalThis.window?.removeEventListener("pagehide", call.pageHidden);
    call.microphone?.getTracks().forEach(track => { track.enabled = false; track.stop(); });
    call.events?.close();
    call.peer?.close();
    if (call.output) {
      call.output.source?.disconnect();
      call.output.gainNode.disconnect();
      call.output.element.pause();
      call.output.element.srcObject = null;
    }
    if (call.context) void call.context.close().catch(() => undefined);
    void this.options.setAudioActive(false).catch(() => undefined);
    this.#change({ phase: "ending", error: error ?? null, standby: false, muted: false });
    void (async () => {
      let reason: RealtimeVoiceEndResponse["reason"] = null;
      try { reason = (await call.endRequest?.())?.reason ?? null; }
      catch { /* The Sedes lease expires without renewals. */ }
      if (this.#call !== call) return;
      this.#call = undefined;
      const endedForInactivity = automaticEnd && wasActive && reason === "inactivity";
      let finalError = error ?? null;
      if (endedForInactivity) finalError = null;
      else if (automaticEnd && reason === "responses_unavailable") finalError = responsesUnavailableError;
      this.#change({ availability: "unknown", phase: "idle", target: null,
        endedForInactivity, error: finalError });
      this.#pollStatus();
    })();
  }
}
