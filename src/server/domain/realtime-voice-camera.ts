import type { RealtimeResponsesModel } from "../../shared/protocol/application-preferences.js";
import type { RealtimeVoiceCameraChange } from "../../shared/protocol/realtime-voice.js";
import { DomainError } from "./errors.js";
import type { RealtimeVoiceProviderConnection } from "./realtime-voice-provider.js";

// Review image input support when adding a hosted delegate.
const acceptsImages: Record<RealtimeResponsesModel, boolean> = {
  "gpt-6-luna": true, "gpt-6-sol": true, "gpt-6.1-terra": true, "gpt-6.2-sol": true,
};

type VideoSection = { mid: string; payloads: Set<string> };

/** Only inspect the camera media section. Leave audio and the SDP itself untouched. */
function videoSection(sdp: string, direction: "sendonly" | "recvonly"): VideoSection | undefined {
  const sections = sdp.split(/(?:^|\r?\n|\r)m=/i).slice(1).filter(section => /^video(?:\s|$)/i.test(section));
  if (!sections.length) return;
  const [media, ...lines] = sections[0]!.split(/[\r\n]+/).map(line => line.trim());
  const [, port, , ...types] = media!.split(/\s+/);
  const mids = lines.filter(line => line.startsWith("a=mid:"));
  const directions = lines.filter(line => /^a=(?:sendrecv|sendonly|recvonly|inactive)$/.test(line));
  const payloads = new Set<string>();
  const advertised = new Set(types);
  for (const line of lines) {
    const payload = /^a=rtpmap:(\d+)\s+H264\/90000$/i.exec(line)?.[1];
    if (payload && advertised.has(payload)) payloads.add(payload);
  }
  if (sections.length === 1 && port && /^[1-9]\d*$/.test(port) && mids.length === 1 && mids[0]!.length > 6 &&
      directions.length === 1 && directions[0] === "a=" + direction && payloads.size &&
      !lines.some(line => /^a=(?:rid|simulcast):/.test(line))) {
    return { mid: mids[0]!, payloads };
  }
  if (direction === "sendonly") throw new DomainError("bad_request", "Offer one send-only H.264 camera track.");
}

export function cameraOffer(sdp: string, android: boolean, model?: RealtimeResponsesModel): VideoSection | undefined {
  const video = videoSection(sdp, "sendonly");
  if (video && (!android || (model && !acceptsImages[model]))) {
    throw new DomainError("bad_request", "This call does not support camera sharing.");
  }
  return video;
}

export function cameraAccepted(offer: VideoSection, sdp: string): boolean {
  const video = videoSection(sdp, "recvonly");
  return !!video && video.mid === offer.mid && [...video.payloads].some(payload => offer.payloads.has(payload));
}

function unavailable(): DomainError {
  return new DomainError("conflict", "Camera sharing is no longer available for this request.");
}

/** One authorized sender. Stop and standby supersede any in-flight Share. */
export class RealtimeVoiceCamera {
  #pauseRevision = 0;
  #revision = 0;
  #sharing = false;
  #needsOff = false;
  #retryOff = false;

  constructor(private readonly provider: RealtimeVoiceProviderConnection, private readonly signal: AbortSignal) {}

  heartbeat(ready: boolean) {
    // Retry a lost Stop receipt once on the existing lease renewal. Don't
    // keep appending instructions if the provider repeatedly rejects them.
    if (ready && this.#retryOff) this.#sendOff(false);
    return { ready, pauseRevision: this.#pauseRevision };
  }

  pause(): void {
    this.#pauseRevision++;
    this.#retryOff = false;
    this.#needsOff ||= this.#sharing;
    this.#sharing = false;
  }

  resume(): void {
    // A pause revokes the old sender. Only a new explicit Share can be on here.
    if (this.#sharing) void this.#sendOn(true);
    else if (this.#needsOff) this.#sendOff();
  }

  async change(change: RealtimeVoiceCameraChange, ready: boolean, enableGuard: () => void): Promise<void> {
    const { sharing, revision, pauseRevision } = change;
    if (this.#pauseRevision !== pauseRevision || revision < this.#revision) throw unavailable();
    if (revision === this.#revision) {
      if (!sharing && !this.#sharing) return;
      throw unavailable();
    }
    // A new Share can overtake a cancelled Stop. The newest revision wins
    // even if the previous authorization is still waiting for its receipt.
    this.#revision = revision;
    this.#retryOff = false;
    if (!sharing) {
      this.#needsOff ||= this.#sharing;
      this.#sharing = false;
      if (ready && this.#needsOff) this.#sendOff();
      return;
    }

    // Android waits for a successful response before forwarding the first frame.
    // The speech guard outlives sharing, including failed or interrupted starts.
    enableGuard();
    this.#sharing = true;
    this.#needsOff = false;
    // WebRTC can carry frames during standby. Only the latest timeline
    // instruction waits for inference, never the frames or the speech guard.
    if (!ready) return;
    const accepted = await this.#sendOn(false);
    if (!accepted && !this.signal.aborted) throw unavailable();
  }

  async #sendOn(deferred: boolean): Promise<boolean> {
    const revision = this.#revision;
    const pause = this.#pauseRevision;
    const receipt = await this.provider.setCameraSharing(true).catch(() => "uncertain");
    if (this.signal.aborted || revision !== this.#revision || pause !== this.#pauseRevision) return false;
    if (receipt === "accepted") return true;
    this.#sharing = false;
    // An asleep Share already authorized the sender. Revoke it on the next
    // heartbeat even if inference stayed awake throughout the failed update.
    if (deferred) this.#pauseRevision++;
    this.#sendOff();
    return false;
  }

  #sendOff(retry = true): void {
    const revision = this.#revision;
    const pause = this.#pauseRevision;
    this.#needsOff = true;
    this.#retryOff = false;
    // Local capture is already revoked. Never hold Stop or lease renewal on the
    // model timeline, which can remain paused until the next speech wake.
    void this.provider.setCameraSharing(false).catch(() => "uncertain").then(receipt => {
      if (this.signal.aborted || revision !== this.#revision || pause !== this.#pauseRevision) return;
      this.#needsOff = receipt !== "accepted";
      this.#retryOff = retry && this.#needsOff;
    });
  }
}
