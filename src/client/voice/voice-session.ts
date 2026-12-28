import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import type { NativeVoiceSettings } from "./native-voice-plugin.js";

// Audio mode is device-wide. Only the shortcut's choice on resume lives here.
const lastModeKey = "sedes-device-last-enabled-voice-mode";
type EnabledVoiceMode = Exclude<NativeVoiceSettings["audioMode"], "off">;
let unsavedMode: EnabledVoiceMode | undefined;

export function rememberEnabledVoiceMode(mode: EnabledVoiceMode): void {
  try {
    localStorage.setItem(lastModeKey, mode);
    unsavedMode = undefined;
  } catch {
    unsavedMode = mode;
  }
}

export function lastEnabledVoiceMode(): EnabledVoiceMode {
  if (unsavedMode) return unsavedMode;
  try {
    const saved = localStorage.getItem(lastModeKey);
    if (saved === "input" || saved === "realtime") return saved;
  } catch { /* Storage is optional. */ }
  return "speak";
}

export function isSpeechMode(mode: NativeVoiceSettings["audioMode"]): boolean {
  return mode === "input" || mode === "speak";
}

export function voicePhaseLabel(phase: string, micArmed = false): string {
  if (micArmed) return phase === "speaking" ? "Speaking · Listening" : "Listening";
  return ({ starting: "Starting…", synthesizing: "Preparing speech…", speaking: "Speaking", waiting_for_reply_text: "Waiting for reply text…", waiting_for_update: "Waiting for update…", validating: "Checking thread…", announcing: "Announcing thread…", arming: "Preparing microphone…", listening: "Listening", recognizing: "Recognizing…", submitting: "Sending…", cancelling: "Stopping…", recovering: "Checking submission…", recordingRecovery: "Needs attention", error: "Needs attention" } as Record<string, string>)[phase] ?? phase;
}

function playsBetweenMessages(settings: NativeVoiceSettings): boolean {
  return settings.audioMode === "speak" && settings.interruptByVoice === true && settings.ttsGain > 0 && !settings.keepListeningByDefault;
}

export function handsFreeHint(settings: NativeVoiceSettings): string {
  if (!isSpeechMode(settings.audioMode)) return "Choose Input or Speak to rearm after each send.";
  const reopens = "The mic reopens after each successful send";
  const pauses = settings.keepListeningByDefault ? " A pause won’t send your next recording." : "";
  if (settings.audioMode === "input") return `${reopens}. Replies stay silent.${pauses}`;
  if (playsBetweenMessages(settings)) return `${reopens}. Replies can play between messages. You can interrupt when the bar says “Speaking · Listening”.`;
  if (settings.readAloud === "messages" && settings.waitForFirstUpdate) {
    return `${reopens}, sometimes waiting for the first spoken update.${pauses}`;
  }
  return `${reopens}. Queued replies wait until rearming ends.${pauses}`;
}

/** Keep the saved wait preference visible when Android is listening between replies instead. */
export function firstUpdateOverride(settings: NativeVoiceSettings): string | null {
  return playsBetweenMessages(settings)
    ? "Interrupt spoken replies takes priority. Replies can play between messages while rearming."
    : null;
}

/** A complete speech destination and native credential are required for Input and Speak. */
export function canEnableVoice(settings: NativeVoiceSettings, credentialConfigured: boolean): boolean {
  return credentialConfigured && settings.speechEndpoint !== "" && settings.sttModel !== "" && settings.ttsModel !== "" && settings.ttsVoice !== "";
}
/** The playback preference follows the device, but its default thread belongs to the connected account. */
export function voiceThreadFilterWarning(settings: NativeVoiceSettings): string | null {
  return isSpeechMode(settings.audioMode) && settings.onlyVoiceThread && settings.voiceThreadId === null
    ? "Automatic playback and listening are paused. Choose a default thread in General or Voice settings for this connection or turn off Only play from default thread."
    : null;
}
/** Voice is on without a session: rewrite the refreshed native mode, never the rendered one, and skip the write once nothing needs resuming. */
export function resumeVoice(store: NativeVoiceStore): Promise<void> {
  return store.update(current => isSpeechMode(current.settings.audioMode) && current.actions.canResume ? { audioMode: current.settings.audioMode } : null);
}
/** What a native voice readiness state asks of the user. */
export function voiceReadiness(readiness: string): string {
  return ({ disconnected: "Connect to Sedes to use voice.", connecting: "Connecting to Sedes…", off: "Voice is off.", needsResume: "Resume voice from this screen to start a new session.",
    storageUnavailable: "Recording storage is unavailable. Retry the voice connection.",
    permissionRequired: "Microphone permission is required to start voice.", speechConfigurationRequired: "Configure a speech endpoint, models and voice, and add the required credential.",
    notificationsConnecting: "Connecting to Sedes notifications…", notificationsUnavailable: "Sedes notifications are unavailable. Explicit recording still works.",
    ready: "Voice is ready.", error: "Voice needs attention." } as Record<string, string>)[readiness] ?? "Voice is starting…";
}
