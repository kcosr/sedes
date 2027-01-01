import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { z } from "zod";
import { isAndroidClient, isElectronClient } from "../app/client-platform.js";
import { directInputRequestSchema, type DirectInputReceipt } from "../../shared/protocol/thread-input.js";
import { clientAudioModeSchema } from "../../shared/protocol/client-controls.js";
import { realtimeVoiceCallOwnerSchema } from "../../shared/protocol/realtime-voice.js";
import type { SelectedAssistantResult } from "../../shared/protocol/notification.js";

/** Two live platform contracts: Android owns hardware type/address identity; Electron owns Chromium device IDs.
 * Android's stored native shape is unchanged. Neither platform translates or falls back to the other's identity.
 */
export const nativeVoiceInputSchema = z.union([
  z.strictObject({
    type: z.number().int().min(0).max(2147483647), address: z.string().min(1).max(512).nullable(), name: z.string().min(1).max(512),
  }),
  z.strictObject({ platform: z.literal("electron"), deviceId: z.string().min(1).max(512), name: z.string().min(1).max(512) }),
]);
export type NativeVoiceInput = z.infer<typeof nativeVoiceInputSchema>;
export type NativeVoiceInputDevice = { id: string; label: string; type: number; address: string | null }
  | { platform: "electron"; id: string; label: string };
export interface NativeVoiceInputDevices { devices: NativeVoiceInputDevice[] }

export const nativeVoiceSettingsSchema = z.strictObject({
  audioMode: clientAudioModeSchema,
  announceEvents: z.boolean(), readAloud: z.enum(["none", "messages", "summaries"]),
  interruptByVoice: z.boolean().optional(), // Android only
  autoListen: z.boolean(), waitForFirstUpdate: z.boolean(), keepListeningByDefault: z.boolean(), announceRecordingThread: z.boolean(), ignoreOtherDevices: z.boolean(), cleanSpeechText: z.boolean(),
  speechProvider: z.enum(["openai", "server"]), speechEndpoint: z.string(),
  sttModel: z.string().max(160), ttsModel: z.string().max(160), ttsVoice: z.string().max(160),
  ttsSpeed: z.number().min(0.25).max(4), speechTextLimit: z.number().int().min(2).max(4096),
  voiceThreadId: z.string().nullable(), voiceThreadTitle: z.string().nullable(),
  pinDefaultVoiceThread: z.boolean(), onlyVoiceThread: z.boolean(), followComposerMode: z.boolean(), inputDevice: nativeVoiceInputSchema.nullable(),
  recognitionStartTimeoutMs: z.number().int().positive(), recognitionCompletionTimeoutMs: z.number().int().positive(),
  recognitionResultTimeoutMs: z.number().int().min(1000).max(300000),
  longDictationTimeoutMs: z.number().int().min(60_000).max(86_400_000).multipleOf(60_000),
  recognitionEndSilenceMs: z.number().int().positive(), recognizeStopCommand: z.boolean(),
  recognitionCues: z.boolean(), cueGain: z.number().nonnegative(), startupPreRollMs: z.number().int().nonnegative(),
  ttsGain: z.number().nonnegative(), realtimeGain: z.number().int().min(0).max(200),
  realtimeAudioRouting: z.enum(["automatic", "media_phone_mic"]).optional(), // Android only
  headsetControls: z.boolean(),
});
export type NativeVoiceSettings = z.infer<typeof nativeVoiceSettingsSchema>;
export const nativeVoiceAudioQualitySchema = z.enum(["original", "opus_high", "opus_low"]);
export type NativeVoiceAudioQuality = z.infer<typeof nativeVoiceAudioQualitySchema>;
export const nativeEarlyReplyPlaybackModeSchema = z.enum(["off", "responsive", "balanced", "natural"]);
export type NativeEarlyReplyPlaybackMode = z.infer<typeof nativeEarlyReplyPlaybackModeSchema>;
export const nativeSpeechCatalogSchema = z.strictObject({
  source: z.enum(["openai", "server"]), sttModels: z.array(z.string()), ttsModels: z.array(z.string()),
  voices: z.array(z.string()), speed: z.strictObject({ min: z.number().positive(), max: z.number().positive() }).nullable(),
  formats: z.array(z.string()),
  audioInputFormats: z.record(z.string(), z.strictObject({ binaryPcm: z.boolean(), binaryOpus: z.boolean() })),
});
export type NativeSpeechCatalog = z.infer<typeof nativeSpeechCatalogSchema>;
export const nativeRecordingRecoverySchema = z.strictObject({
  recordingId: z.string().min(1), revision: z.number().int().nonnegative(), threadId: z.string().min(1).nullable(), threadTitle: z.string().nullable(),
  stage: z.enum(["interrupted", "recognizing", "ready", "admitting", "rejected", "overflow", "unavailable"]),
  reason: z.string().nullable(), hasUnrecognizedAudio: z.boolean(), captureIncomplete: z.boolean(),
  canRetryRecognition: z.boolean(), canSend: z.boolean(), canCopyRecognizedText: z.boolean(), canDiscard: z.boolean(),
  admission: z.strictObject({ mutationId: z.string().min(1),
    status: z.enum(["prepared", "possiblySubmitted", "reconciling", "uncertain", "rejected"]), cancelled: z.boolean() }).nullable(),
});
export type NativeRecordingRecovery = z.infer<typeof nativeRecordingRecoverySchema>;
export const nativeRecordingTextSchema = z.strictObject({
  recordingId: z.string().min(1), revision: z.number().int().nonnegative(),
  threadId: z.string().min(1), text: z.string().min(1),
});
export type NativeRecordingText = z.infer<typeof nativeRecordingTextSchema>;
const nativeRealtimeVoiceTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread"), threadId: z.string().min(1), threadTitle: z.string().nullable() }),
  z.strictObject({ kind: z.literal("responses") }),
]);
export type NativeRealtimeVoiceTarget = z.infer<typeof nativeRealtimeVoiceTargetSchema>;
const realtimeTimingSchema = z.strictObject({
  activeMilliseconds: z.number().int().nonnegative(),
  standbyMilliseconds: z.number().int().nonnegative(),
  videoMilliseconds: z.number().int().nonnegative(),
}).refine(time => time.videoMilliseconds <= time.activeMilliseconds, {
  message: "Camera sharing is part of active call time.",
});
export type RealtimeTiming = z.infer<typeof realtimeTimingSchema>;
export const nativeRealtimeVoiceStateSchema = z.strictObject({
  availability: z.enum(["unknown", "available", "unavailable"]),
  phase: z.enum(["idle", "connecting", "active", "ending"]),
  generation: z.number().int().nonnegative(),
  standby: z.boolean(),
  videoAvailable: z.boolean(),
  videoSharing: z.boolean(),
  timing: realtimeTimingSchema.nullable(),
  muted: z.boolean(),
  target: nativeRealtimeVoiceTargetSchema.nullable(),
  otherCall: realtimeVoiceCallOwnerSchema.nullable(),
  error: z.string().nullable(),
  endedForInactivity: z.boolean(),
}).refine(state => (state.phase === "active") === (state.timing !== null), {
  message: "Only a connected local call carries elapsed time.",
}).refine(state => !state.videoAvailable || (state.phase === "active" && state.target !== null && state.otherCall === null), {
  message: "Camera access requires a connected local call.",
}).refine(state => !state.videoSharing || state.videoAvailable, {
  message: "Sharing requires an active local call with video.",
});
export type NativeRealtimeVoiceState = z.infer<typeof nativeRealtimeVoiceStateSchema>;
export function emptyRealtimeVoiceState(): NativeRealtimeVoiceState {
  return {
    availability: "unknown", phase: "idle", generation: 0, standby: false, timing: null, muted: false,
    videoAvailable: false, videoSharing: false,
    target: null, otherCall: null, error: null, endedForInactivity: false,
  };
}
const nativeDictationEnvironmentSchema = z.enum(["quiet", "everyday", "loud"]);
export type NativeDictationEnvironment = z.infer<typeof nativeDictationEnvironmentSchema>;
export const NATIVE_VOICE_BRIDGE_VERSION = 35;
export const nativeVoiceStateSchema = z.strictObject({
  version: z.literal(NATIVE_VOICE_BRIDGE_VERSION), stateRevision: z.number().int().nonnegative(), connectionGeneration: z.number().int().nonnegative(),
  profileId: z.string().nullable(), serverOrigin: z.string().nullable(), identity: z.string().nullable(), originClientId: z.uuid().nullable(), clientConnectionToken: z.string().nullable(),
  settingsRevision: z.number().int().nonnegative(), settings: nativeVoiceSettingsSchema,
  realtime: nativeRealtimeVoiceStateSchema,
  speech: z.strictObject({ earlyReplyPlayback: nativeEarlyReplyPlaybackModeSchema, earlyReplyRevision: z.number().int().nonnegative(),
    dictationEnvironment: z.strictObject({ preset: nativeDictationEnvironmentSchema, revision: z.number().int().nonnegative() }).nullable(),
    audioQuality: nativeVoiceAudioQualitySchema, audioQualityRevision: z.number().int().nonnegative(), credentialConfigured: z.boolean(), catalogStatus: z.enum(["idle", "loading", "ready", "error"]),
    catalog: nativeSpeechCatalogSchema.nullable(), error: z.string().nullable() }),
  phase: z.enum(["off", "starting", "idle", "synthesizing", "speaking", "waiting_for_reply_text", "waiting_for_update", "validating", "announcing", "arming", "listening", "recognizing", "submitting", "cancelling", "recovering", "recordingRecovery", "error"]),
  ready: z.boolean(), readiness: z.string(),
  foreground: z.strictObject({ visible: z.boolean(), threadId: z.string().nullable(), threadTitle: z.string().nullable(), composerAvailable: z.boolean() }),
  nextRecordingTarget: z.strictObject({ threadId: z.string().min(1), threadTitle: z.string().nullable() }).nullable(),
  retainedVoiceTarget: z.strictObject({ threadId: z.string().min(1), threadTitle: z.string().nullable(), revision: z.number().int().nonnegative() }).nullable(),
  idleTargetRevision: z.number().int().nonnegative(),
  active: z.strictObject({ id: z.string(), eventKind: z.string().nullable(), threadId: z.string().nullable(), threadTitle: z.string().nullable(),
    recognitionThreadId: z.string().nullable(), recognitionThreadTitle: z.string().nullable(), automatic: z.boolean(), continuous: z.literal(true).optional(),
    interruption: z.strictObject({ threadId: z.string().min(1), threadTitle: z.string().nullable(), armed: z.boolean(), speechDetected: z.boolean() }).optional(),
    recording: z.strictObject({ id: z.string().min(1), keepListening: z.boolean(), reconnecting: z.boolean(), speechDetected: z.literal(true).optional() }).nullable() }).nullable(),
  queue: z.strictObject({ count: z.number().int().nonnegative(), audibleCount: z.number().int().nonnegative(), bytes: z.number().int().nonnegative(), droppedCount: z.number().int().nonnegative(),
    droppedReasons: z.record(z.string(), z.number().int().nonnegative()) }),
  actions: z.strictObject({ canStart: z.boolean(), canStop: z.boolean(), canSkip: z.boolean(), canRecordDuringPlayback: z.boolean(), canReleaseRetainedTarget: z.boolean(), canRetarget: z.boolean(), canResume: z.boolean(),
    canSetKeepListening: z.boolean(), canSend: z.boolean(),
    keepListeningBlockedReason: z.enum(["not_capturing", "operation_pending", "saved_recording_pending", "configuration_unavailable", "storage_unavailable"]).nullable() }),
  recordingRecovery: nativeRecordingRecoverySchema.nullable(),
  recovery: z.array(z.strictObject({ mutationId: z.string(), threadId: z.string(),
    status: z.enum(["prepared", "possiblySubmitted", "reconciling", "uncertain"]), cancelled: z.boolean() })),
  errors: z.array(z.strictObject({ code: z.string(), message: z.string() })),
});
export type NativeVoiceState = z.infer<typeof nativeVoiceStateSchema>;
/** A live local Submit receipt; never retained or replayed with native state. */
export const nativeVoiceInputSubmittedSchema = z.strictObject({
  profileId: z.string().min(1), serverOrigin: z.url(), identity: z.string().regex(/^[a-f0-9]{64}$/u),
  connectionGeneration: z.number().int().nonnegative(), threadId: z.uuid(), operationId: z.uuid(),
  text: directInputRequestSchema.shape.text, queuedInputId: z.string().min(1).max(128).nullable(),
});
export type NativeVoiceInputSubmitted = z.infer<typeof nativeVoiceInputSubmittedSchema>;
/** A live offer to transfer speech and submission ownership to the visible composer. */
export const nativeVoiceComposerHandoffSchema = z.strictObject({
  profileId: z.string().min(1), serverOrigin: z.url(), identity: z.string().regex(/^[a-f0-9]{64}$/u),
  connectionGeneration: z.number().int().nonnegative(), handoffId: z.string().min(1), recordingId: z.string().min(1),
  threadId: z.string().min(1), text: directInputRequestSchema.shape.text, mode: z.enum(["queue", "steer"]),
});
export type NativeVoiceComposerHandoff = z.infer<typeof nativeVoiceComposerHandoffSchema>;
export type NativeVoiceCommandContext = { expectedConnectionGeneration: number };
/** Electron renderer only. Idle choices depend on the destination and settings.
 * A recording or reply uses its existing identity and exact displayed target. */
export type DesktopWidgetIdleInput = { desktopWidget?: { expectedIdleTargetRevision: number; expectedSettingsRevision: number } };
type DesktopWidgetReply = { desktopWidget?: { expectedThreadId: string } };
/** Only the primary Electron renderer receives the widget command and asks
 * its host to recheck visibility and scope before opening the microphone. */
export interface DesktopWidgetCall {
  scope: string;
  token: string;
  /** Local to the Electron JS plugin. The renderer may have switched
   * connections or replaced the destination while awaiting the IPC reply. */
  isCurrent(): boolean;
  expectedThreadId: string | null;
  expectedRealtimeGeneration: number;
}
export type NativeRecordingCommandContext = NativeVoiceCommandContext & { recordingId: string };
export type NativeRecordingRecoveryCommandContext = NativeRecordingCommandContext & { expectedRecoveryRevision: number };
export type NativeVoiceInteractionCommandContext = NativeVoiceCommandContext & { interactionId: string };
export const DISPLAYED_REPLY_MAX_BYTES = 65_536;

/** One ended turn's reply to speak. The optional title (1–512 UTF-16 units) names the replay's thread; it is never spoken. */
export type NativeReplySpeech = { threadId: string; turnId: string; threadTitle?: string | null } & (
  | { variant: "full"; text: string; truncated?: true }
  | { variant: "summary"; text: string; revision: number }
  | { variant: "phases"; assistantResult: SelectedAssistantResult }
);
export interface NativeVoicePlugin {
  /** Device-owned diagnostics; available even when disconnected. Does not alter voice state. */
  setDiagnosticsEnabled(input: { enabled: boolean }): Promise<void>;
  readDiagnostics(): Promise<unknown>;
  clearDiagnostics(): Promise<void>;
  setConnection(input: { profileId: string; serverOrigin: string; identity: string; reconnect?: boolean }): Promise<NativeVoiceState>;
  disconnect(input: NativeVoiceCommandContext): Promise<NativeVoiceState>;
  getState(): Promise<NativeVoiceState>;
  updateSettings(input: NativeVoiceCommandContext & { expectedRevision: number; patch: Partial<NativeVoiceSettings> }): Promise<NativeVoiceState>;
  setForegroundContext(input: NativeVoiceCommandContext & { visible: boolean; threadId?: string | null; threadTitle?: string | null; composerMode?: "queue" | "steer"; composerAvailable: boolean }): Promise<NativeVoiceState>;
  claimComposerHandoff(input: NativeVoiceCommandContext & { handoffId: string }): Promise<NativeVoiceState>;
  completeComposerHandoff(input: NativeVoiceCommandContext & { handoffId: string; outcome: "accepted" | "declined"; submissionPending: boolean; message?: string }): Promise<NativeVoiceState>;
  /** A null mode releases the hold without authorizing another recording. */
  settleComposerSubmission(input: NativeVoiceCommandContext & { handoffId: string; admittedMode: DirectInputReceipt["admittedMode"] | null }): Promise<NativeVoiceState>;
  startManualListen(input: NativeVoiceCommandContext & DesktopWidgetIdleInput & { threadId?: string; threadTitle?: string; continuous?: boolean }): Promise<NativeVoiceState>;
  startRealtimeCall(input: NativeVoiceCommandContext & { expectedSettingsRevision: number; target: NativeRealtimeVoiceTarget["kind"] } & (
    | { video?: never; keepSharingWithScreenOff?: never; desktopWidget?: DesktopWidgetCall }
    | { video: true; keepSharingWithScreenOff?: true; desktopWidget?: never }
  )): Promise<NativeVoiceState>;
  /** Explicit Android Share camera action. Native code owns permission and the camera window. */
  openRealtimeCamera(input: NativeVoiceCommandContext & { expectedRealtimeGeneration: number }): Promise<NativeVoiceState>;
  setRealtimeMuted(input: NativeVoiceCommandContext & { expectedRealtimeGeneration: number; muted: boolean }): Promise<NativeVoiceState>;
  endRealtimeCall(input: NativeVoiceCommandContext & { expectedRealtimeGeneration: number }): Promise<NativeVoiceState>;
  setNextRecordingTarget(input: NativeVoiceCommandContext & DesktopWidgetIdleInput & { threadId: string; threadTitle?: string }): Promise<NativeVoiceState>;
  releaseRetainedVoiceTarget(input: NativeVoiceCommandContext & { expectedRetainedRevision: number }): Promise<NativeVoiceState>;
  retargetActiveRecognition(input: NativeRecordingCommandContext & { threadId: string; threadTitle?: string }): Promise<NativeVoiceState>;
  /** Android only. Change where an interruption of this playback goes. */
  retargetInterruption(input: NativeVoiceInteractionCommandContext & { threadId: string }): Promise<NativeVoiceState>;
  setKeepListening(input: NativeRecordingCommandContext & { enabled: boolean }): Promise<NativeVoiceState>;
  setContinuousDictation(input: NativeRecordingCommandContext & { enabled: boolean }): Promise<NativeVoiceState>;
  sendRecording(input: NativeRecordingCommandContext & DesktopWidgetReply): Promise<NativeVoiceState>;
  /** Interrupts this playback and records an explicit reply to its selected destination. */
  recordDuringPlayback(input: NativeVoiceInteractionCommandContext & DesktopWidgetReply): Promise<NativeVoiceState>;
  /** During continuous dictation, listen now. Otherwise skip this interaction and advance the remaining queue. */
  skipCurrentPlayback(input: NativeVoiceInteractionCommandContext): Promise<NativeVoiceState>;
  /** Stops this playback and its follow-up, and clears pending playback and voice actions. */
  stopPlayback(input: NativeVoiceInteractionCommandContext): Promise<NativeVoiceState>;
  /**
   * Queues one ended turn's reply behind current work, with current Auto-listen applying afterward. A pending or playing replay of the same version and content is a
   * successful no-op. Rejects with `voice_not_ready`, `voice_reply_empty` or `voice_queue_full`.
   */
  speakReply(input: NativeVoiceCommandContext & NativeReplySpeech): Promise<NativeVoiceState>;
  stopCurrentInteraction(input: NativeVoiceInteractionCommandContext): Promise<NativeVoiceState>;
  retryRecordingRecognition(input: NativeRecordingRecoveryCommandContext): Promise<NativeVoiceState>;
  sendRecoveredRecording(input: NativeRecordingRecoveryCommandContext): Promise<NativeVoiceState>;
  readRecognizedRecordingText(input: NativeRecordingRecoveryCommandContext): Promise<NativeRecordingText>;
  copyRecognizedRecordingText(input: NativeRecordingRecoveryCommandContext): Promise<NativeVoiceState>;
  discardRecording(input: NativeRecordingRecoveryCommandContext): Promise<NativeVoiceState>;
  resumeInput(input: NativeVoiceCommandContext & { mutationId: string }): Promise<NativeVoiceState>;
  discardInput(input: NativeVoiceCommandContext & { mutationId: string }): Promise<NativeVoiceState>;
  setEarlyReplyPlayback(input: NativeVoiceCommandContext & { expectedEarlyReplyRevision: number; earlyReplyPlayback: NativeEarlyReplyPlaybackMode }): Promise<NativeVoiceState>;
  setDictationEnvironment(input: NativeVoiceCommandContext & { expectedEnvironmentRevision: number; preset: NativeDictationEnvironment }): Promise<NativeVoiceState>;
  setSpeechAudioQuality(input: NativeVoiceCommandContext & { expectedAudioQualityRevision: number; audioQuality: NativeVoiceAudioQuality }): Promise<NativeVoiceState>;
  refreshSpeechCatalog(input: NativeVoiceCommandContext & { force: boolean }): Promise<NativeVoiceState>;
  /** Opens native masked credential entry. Secrets are never bridge arguments or results. */
  openSpeechCredentialDialog(input: NativeVoiceCommandContext): Promise<NativeVoiceState>;
  listInputDevices(): Promise<NativeVoiceInputDevices>;
  addListener(event: "inputDevicesChanged", listener: (event: NativeVoiceInputDevices) => void): Promise<PluginListenerHandle>;
  addListener(event: "stateChanged" | "settingsChanged", listener: (state: NativeVoiceState) => void): Promise<PluginListenerHandle>;
  addListener(event: "runtimeError", listener: (error: { code: string; message: string; connectionGeneration: number;
    profileId: string | null; serverOrigin: string | null; identity: string | null }) => void): Promise<PluginListenerHandle>;
  addListener(event: "openThread", listener: (event: { threadId: string; profileId: string; serverOrigin: string;
    identity: string; connectionGeneration: number }) => void): Promise<PluginListenerHandle>;
  addListener(event: "inputSubmitted", listener: (event: NativeVoiceInputSubmitted) => void): Promise<PluginListenerHandle>;
  addListener(event: "composerHandoff", listener: (event: NativeVoiceComposerHandoff) => void): Promise<PluginListenerHandle>;
}
export const nativeVoice = registerPlugin<NativeVoicePlugin>("NativeVoice", {
  electron: async () => (await import("./electron-voice-runtime.js")).createElectronVoice(),
});
export function hasNativeVoice(): boolean {
  if (typeof Capacitor.isPluginAvailable !== "function") return false;
  if (isAndroidClient()) return Capacitor.isPluginAvailable("NativeVoice");
  return isElectronClient() && Capacitor.isPluginAvailable("ElectronSpeech");
}
/** Best effort: callers continue on failure. Credential writes and removals also disconnect the matching native binding. */
export async function disconnectNativeVoice(): Promise<void> {
  if (!hasNativeVoice()) return;
  try {
    const current = nativeVoiceStateSchema.parse(await nativeVoice.getState());
    await nativeVoice.disconnect({ expectedConnectionGeneration: current.connectionGeneration });
  } catch { /* A newer connection or an already disconnected runtime needs nothing from this caller. */ }
}
/** Native accepts 1–512 UTF-16 units; an untitled thread crosses the bridge as null. */
export function nativeThreadTitle(text: string): string | null {
  const title = text.trim();
  if (title.length <= 512) return title || null;
  const high = title.charCodeAt(511);
  return title.slice(0, high >= 0xd800 && high <= 0xdbff ? 511 : 512).trimEnd();
}
