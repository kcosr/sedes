import { z } from "zod";
import { getDiagnosticCategoryEnabled, subscribeDiagnosticCategoryEnabled } from "../app/settings.js";
import { hasNativeVoice, nativeVoice } from "./native-voice-plugin.js";

const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.object({
  sequence: counter,
  wallTimeMilliseconds: counter,
  elapsedMilliseconds: counter,
});
const entryBase = timestamp.extend({ connectionGeneration: counter });
const notificationEntrySchema = entryBase.extend({
  event: z.enum(["received", "queued", "dropped", "dequeued", "synthesis_started", "playback_started", "playback_drained",
    "playback_stopped", "interaction_finished", "early_begin", "early_append", "early_yield", "early_cancel", "early_sealed",
    "early_waiting", "early_prefetched", "early_promoted", "stream_connecting", "stream_live", "stream_lost", "policy_received", "disconnected"]),
  sourceEventId: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  eventKind: z.enum(["turn.progress", "turn.partial", "turn.completed", "turn.failed", "turn.interrupted", "thread.woke",
    "turn.summary_published", "automation.started", "automation.failed", "approval.requested", "input.requested", "question.requested", "replay", "manual"]).optional(),
  streamGeneration: counter,
  policyGeneration: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),
  queueCount: counter.max(64),
  queueBytes: counter.max(256 * 1024),
  chunkIndex: counter.optional(),
  reason: z.enum(["duplicate", "ineligible", "empty_speech", "client_action_superseded", "coalesced", "progress_evicted", "overflow", "settings_changed",
    "stopped", "skipped", "disconnected", "service_stopped", "notification_connection_lost", "notification_policy_changed",
    "invalid_notification_policy", "invalid_notification_frame", "record_during_playback", "audio_mode_changed", "audio_off",
    "speech_settings_changed", "speech_configuration_required", "speech_timeout", "playback_failed", "playback_drain_timeout",
    "empty_pcm_stream", "invalid_pcm", "audio_focus_lost", "audio_focus_unavailable", "stream_closed", "stream_unavailable", "voice_off", "stream_failed",
    "source_changed", "authority_lost", "superseded", "policy_changed", "publication_suppressed",
    "expired", "markup", "item_done", "observation_ended", "limit", "stall", "early_reply_released", "stream_rejected", "unauthorized", "notification_policy_missing", "stream_invalid", "stream_too_large", "connection_changed", "other"]).optional(),
});
const composerEntrySchema = entryBase.extend({
  event: z.enum(["foreground_context", "recording_route_selected", "handoff_offered", "handoff_claimed",
    "handoff_accepted", "handoff_declined", "native_submission_started"]),
  recordingId: z.uuidv4().optional(),
  nativeVisible: z.boolean(),
  foregroundVisible: z.boolean(),
  composerAvailable: z.boolean(),
  targetMatchesForeground: z.boolean(),
  composerSelected: z.boolean(),
});
// MediaSession and audio callbacks share the device timeline, even outside a connected session.
const mediaSession = timestamp.extend({
  event: z.literal("media_session"), active: z.boolean(), playing: z.boolean(),
});
const mediaButton = timestamp.extend({
  event: z.literal("media_button"),
  key: z.enum(["hook", "play_pause", "play", "pause", "next", "stop", "previous", "other"]),
  action: z.enum(["down", "up", "other"]),
  dispatch: z.enum(["headset", "framework"]),
  repeat: z.boolean(),
});
const mediaTransport = timestamp.extend({
  event: z.literal("media_transport"), control: z.enum(["play", "pause", "next", "stop"]),
});
const headsetAction = timestamp.extend({
  event: z.literal("headset_action"),
  decision: z.enum(["inactive", "disabled", "stale_session", "stale_interaction", "stale_recording", "busy", "send_blocked",
    "skip", "record_reply", "listen_now", "start", "send", "stop", "release_target", "no_matching_target", "end_call", "failed"]),
});
const playbackControls = timestamp.extend({
  event: z.literal("playback_controls"),
  headsetControls: z.boolean(), autoListen: z.boolean(), interruptByVoice: z.boolean(), handsFree: z.boolean(),
});
const audioRoute = timestamp.extend({
  event: z.literal("audio_route"),
  output: z.enum(["bluetooth_media", "bluetooth_sco", "ble_headset", "ble_speaker", "speaker", "earpiece", "wired", "usb", "unknown", "other"]),
  mode: z.enum(["normal", "communication", "other"]), usage: z.enum(["media", "communication"]), split: z.boolean(),
});
const audioFocus = timestamp.extend({
  event: z.literal("audio_focus"), state: z.enum(["normal", "ducked", "paused", "lost"]), recording: z.boolean(),
});
const voiceMonitor = timestamp.extend({
  event: z.literal("voice_monitor"), state: z.enum(["preparing", "unavailable", "armed", "lower", "restore", "confirm", "disarmed"]),
  reason: z.enum(["api", "focus", "cooldown", "permission", "route_timeout", "route_unavailable", "playback_stalled",
    "mic_silenced", "mic_failed", "timeout", "drained", "stopped", "disabled"]).optional(),
});
// Strip unrecognized bridge fields; never copy arbitrary native snapshots or error text into diagnostics.
export const nativeVoiceDiagnosticsSchema = z.object({
  enabled: z.boolean(), maximumEntries: z.literal(512),
  entries: z.array(z.discriminatedUnion("event", [
    notificationEntrySchema, composerEntrySchema, mediaSession, mediaButton, mediaTransport, headsetAction,
    playbackControls, audioRoute, audioFocus, voiceMonitor,
  ])).max(512),
});
export type NativeVoiceDiagnosticsExport = z.infer<typeof nativeVoiceDiagnosticsSchema> | { status: "unavailable" };

/** Device-wide opt-in follows the existing local setting, independently of authenticated voice-store lifetime. */
export function installNativeVoiceDiagnostics(): () => void {
  if (!hasNativeVoice()) return () => {};
  const synchronize = () => {
    try {
      void nativeVoice.setDiagnosticsEnabled({ enabled: getDiagnosticCategoryEnabled("voice") }).catch(() => {});
    } catch { /* Diagnostics must never interrupt application startup or settings changes. */ }
  };
  synchronize();
  return subscribeDiagnosticCategoryEnabled("voice", synchronize);
}

export async function readNativeVoiceDiagnostics(): Promise<NativeVoiceDiagnosticsExport | undefined> {
  if (!hasNativeVoice()) return undefined;
  try { return nativeVoiceDiagnosticsSchema.parse(await nativeVoice.readDiagnostics()); }
  catch { return { status: "unavailable" }; }
}

export async function clearNativeVoiceDiagnostics(): Promise<void> {
  if (hasNativeVoice()) await nativeVoice.clearDiagnostics();
}
