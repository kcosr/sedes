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

/** Keep the saved wait preference visible when Android is listening between replies instead. */
export function firstUpdateOverride(settings: NativeVoiceSettings): string | null {
  return settings.audioMode === "speak" && settings.interruptByVoice && settings.ttsGain > 0 && !settings.keepListeningByDefault
    ? "Interrupt by voice takes priority. Continuous dictation listens immediately and plays queued replies until you speak."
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
