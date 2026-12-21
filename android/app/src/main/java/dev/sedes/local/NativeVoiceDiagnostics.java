package dev.sedes.local;

import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.view.KeyEvent;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.function.LongSupplier;
import org.json.JSONArray;
import org.json.JSONObject;

/** Device-local opt-in trace. Never persists, retains envelopes, or accepts free-form diagnostic text. */
final class NativeVoiceDiagnostics {
    static final int MAX_ENTRIES = 512;
    enum Event { RECEIVED, QUEUED, DROPPED, DEQUEUED, SYNTHESIS_STARTED, PLAYBACK_STARTED, PLAYBACK_DRAINED,
        EARLY_BEGIN, EARLY_APPEND, EARLY_YIELD, EARLY_CANCEL, EARLY_SEALED, EARLY_WAITING, EARLY_PREFETCHED, EARLY_PROMOTED,
        PLAYBACK_STOPPED, INTERACTION_FINISHED, STREAM_CONNECTING, STREAM_LIVE, STREAM_LOST, POLICY_RECEIVED, DISCONNECTED }
    enum ComposerEvent { FOREGROUND_CONTEXT, RECORDING_ROUTE_SELECTED, HANDOFF_OFFERED, HANDOFF_CLAIMED,
        HANDOFF_ACCEPTED, HANDOFF_DECLINED, NATIVE_SUBMISSION_STARTED }
    enum Transport { PLAY, PAUSE, NEXT, STOP }
    enum Headset { INACTIVE, DISABLED, STALE_SESSION, STALE_INTERACTION, STALE_RECORDING, BUSY, SEND_BLOCKED,
        SKIP, RECORD_REPLY, LISTEN_NOW, START, SEND, STOP, RELEASE_TARGET, NO_MATCHING_TARGET, END_CALL, FAILED }
    enum Monitor { PREPARING, UNAVAILABLE, ARMED, LOWER, RESTORE, CONFIRM, DISARMED }
    enum MonitorReason { API, FOCUS, COOLDOWN, PERMISSION, ROUTE_TIMEOUT, ROUTE_UNAVAILABLE, PLAYBACK_STALLED,
        MIC_SILENCED, MIC_FAILED, TIMEOUT, DRAINED, STOPPED, DISABLED }
    private static final Set<String> KINDS = new HashSet<>(Arrays.asList("turn.progress", "turn.partial", "turn.completed", "turn.failed",
        "turn.interrupted", "turn.summary_published", "thread.woke", "automation.started", "automation.failed", "approval.requested",
        "input.requested", "question.requested", "replay", "manual"));
    private static final Set<String> REASONS = new HashSet<>(Arrays.asList("duplicate", "ineligible", "empty_speech", "client_action_superseded",
        "source_changed", "authority_lost", "superseded", "policy_changed", "publication_suppressed", "expired",
        "markup", "item_done", "observation_ended", "limit", "stall", "early_reply_released", "coalesced", "progress_evicted", "overflow", "settings_changed", "stopped", "skipped", "disconnected",
        "service_stopped", "notification_connection_lost", "notification_policy_changed", "invalid_notification_policy",
        "invalid_notification_frame", "record_during_playback", "audio_mode_changed", "audio_off", "speech_settings_changed",
        "speech_configuration_required", "speech_timeout", "playback_failed", "playback_drain_timeout", "empty_pcm_stream",
        "invalid_pcm", "audio_focus_lost", "audio_focus_unavailable", "stream_closed", "stream_unavailable", "voice_off", "stream_failed", "stream_rejected",
        "unauthorized", "notification_policy_missing", "stream_invalid", "stream_too_large", "connection_changed"));
    private final ArrayDeque<JSONObject> entries = new ArrayDeque<>();
    private final LongSupplier wallClock, elapsedClock;
    private volatile boolean enabled;
    private Boolean sessionActive, sessionPlaying;
    private long sequence;
    NativeVoiceDiagnostics(LongSupplier wallClock, LongSupplier elapsedClock) {
        this.wallClock = wallClock; this.elapsedClock = elapsedClock;
    }
    synchronized void enabled(boolean value) {
        if (!value) sessionActive = sessionPlaying = null;
        enabled = value;
    }
    boolean enabled() { return enabled; }
    synchronized void clear() { entries.clear(); sequence = 0; sessionActive = sessionPlaying = null; }
    JSONObject read() {
        // Entries are immutable after insertion. Keep serialization off the audio callback's lock.
        JSONObject[] snapshot;
        boolean capturing;
        synchronized (this) { snapshot = entries.toArray(new JSONObject[0]); capturing = enabled; }
        JSONArray copy = new JSONArray();
        for (JSONObject entry : snapshot) copy.put(NativeVoiceJson.copy(entry));
        return NativeVoiceJson.object("enabled", capturing, "maximumEntries", MAX_ENTRIES, "entries", copy);
    }
    private void append(JSONObject entry) {
        if (entries.size() == MAX_ENTRIES) entries.removeFirst();
        entries.addLast(entry);
    }
    // Audio and MediaSession callbacks may run independently of the runtime handler.
    // Only fixed, content-free fields enter this timeline. Never retain an Intent or a device identity.
    private synchronized void signal(String event, Object... fields) {
        if (!enabled) return;
        try {
            JSONObject entry = NativeVoiceJson.object(fields);
            NativeVoiceJson.put(entry, "sequence", ++sequence);
            NativeVoiceJson.put(entry, "wallTimeMilliseconds", wallClock.getAsLong());
            NativeVoiceJson.put(entry, "elapsedMilliseconds", elapsedClock.getAsLong());
            NativeVoiceJson.put(entry, "event", event);
            append(entry);
        } catch (RuntimeException ignored) {}
    }
    synchronized void mediaSession(boolean active, boolean playing) {
        if (!enabled || sessionActive != null && sessionActive == active && sessionPlaying == playing) return;
        signal("media_session", "active", active, "playing", playing);
        sessionActive = active;
        sessionPlaying = playing;
    }
    void mediaButton(int code, int action, boolean repeat, boolean direct) {
        if (!enabled) return;
        String key = switch (code) {
            case KeyEvent.KEYCODE_HEADSETHOOK -> "hook";
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> "play_pause";
            case KeyEvent.KEYCODE_MEDIA_PLAY -> "play";
            case KeyEvent.KEYCODE_MEDIA_PAUSE -> "pause";
            case KeyEvent.KEYCODE_MEDIA_NEXT -> "next";
            case KeyEvent.KEYCODE_MEDIA_STOP -> "stop";
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS -> "previous";
            default -> "other";
        };
        signal("media_button", "key", key, "action", action == KeyEvent.ACTION_DOWN ? "down" :
            action == KeyEvent.ACTION_UP ? "up" : "other", "repeat", repeat, "dispatch", direct ? "headset" : "framework");
    }
    void transport(Transport control) { signal("media_transport", "control", control.name().toLowerCase(java.util.Locale.ROOT)); }
    void headset(Headset decision) { signal("headset_action", "decision", decision.name().toLowerCase(java.util.Locale.ROOT)); }
    void playbackControls(boolean headsetControls, boolean autoListen, boolean interruptByVoice, boolean handsFree) {
        signal("playback_controls", "headsetControls", headsetControls, "autoListen", autoListen,
            "interruptByVoice", interruptByVoice, "handsFree", handsFree);
    }
    void focus(NativeVoiceFocus state, boolean recording) {
        signal("audio_focus", "state", state.name().toLowerCase(java.util.Locale.ROOT), "recording", recording);
    }
    void monitor(Monitor state) { signal("voice_monitor", "state", state.name().toLowerCase(java.util.Locale.ROOT)); }
    void monitor(Monitor state, MonitorReason reason) {
        signal("voice_monitor", "state", state.name().toLowerCase(java.util.Locale.ROOT),
            "reason", reason.name().toLowerCase(java.util.Locale.ROOT));
    }
    void route(int type, int mode, boolean communication, boolean split) {
        String output = switch (type) {
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "bluetooth_media";
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "bluetooth_sco";
            case AudioDeviceInfo.TYPE_BLE_HEADSET -> "ble_headset";
            case AudioDeviceInfo.TYPE_BLE_SPEAKER -> "ble_speaker";
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker";
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "wired";
            case AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE -> "usb";
            case AudioDeviceInfo.TYPE_UNKNOWN -> "unknown";
            default -> "other";
        };
        signal("audio_route", "output", output, "mode", mode == AudioManager.MODE_NORMAL ? "normal" :
            mode == AudioManager.MODE_IN_COMMUNICATION ? "communication" : "other",
            "usage", communication ? "communication" : "media", "split", split);
    }
    /** Fixed fields only; a random recording UUID joins browser and native traces without thread identifiers. */
    void recordComposer(ComposerEvent event, String recordingId, long connectionGeneration,
        boolean nativeVisible, boolean foregroundVisible, boolean composerAvailable,
        boolean targetMatchesForeground, boolean composerSelected) {
        try {
            synchronized (this) {
                if (!enabled) return;
                JSONObject entry = NativeVoiceJson.object("sequence", ++sequence,
                    "wallTimeMilliseconds", wallClock.getAsLong(), "elapsedMilliseconds", elapsedClock.getAsLong(),
                    "event", event.name().toLowerCase(java.util.Locale.ROOT), "connectionGeneration", connectionGeneration,
                    "nativeVisible", nativeVisible, "foregroundVisible", foregroundVisible,
                    "composerAvailable", composerAvailable, "targetMatchesForeground", targetMatchesForeground,
                    "composerSelected", composerSelected);
                if (recordingId != null && recordingId.matches("(?i)[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"))
                    NativeVoiceJson.put(entry, "recordingId", recordingId);
                append(entry);
            }
        } catch (RuntimeException ignored) {}
    }
    void record(Event event, String sourceEventId, String eventKind, long connectionGeneration,
        long streamGeneration, long policyGeneration, int queueCount, int queueBytes, int chunkIndex, String reason) {
        // Logging is observational even if a clock, serialization, or future sink fails.
        try {
            synchronized (this) {
                if (!enabled) return;
                JSONObject entry = NativeVoiceJson.object("sequence", ++sequence,
                    "wallTimeMilliseconds", wallClock.getAsLong(), "elapsedMilliseconds", elapsedClock.getAsLong(),
                    "event", event.name().toLowerCase(java.util.Locale.ROOT),
                    "connectionGeneration", connectionGeneration, "streamGeneration", streamGeneration,
                    "policyGeneration", policyGeneration, "queueCount", queueCount, "queueBytes", queueBytes);
                // Production sourceEventId is SHA-256(eventKey). Never export arbitrary wire identifiers (or thread IDs).
                if (sourceEventId != null && sourceEventId.matches("[a-f0-9]{64}")) NativeVoiceJson.put(entry, "sourceEventId", sourceEventId);
                if (eventKind != null && KINDS.contains(eventKind)) NativeVoiceJson.put(entry, "eventKind", eventKind);
                if (chunkIndex >= 0) NativeVoiceJson.put(entry, "chunkIndex", chunkIndex);
                if (reason != null) NativeVoiceJson.put(entry, "reason", REASONS.contains(reason) ? reason : "other");
                append(entry);
            }
        } catch (RuntimeException ignored) {}
    }
}
