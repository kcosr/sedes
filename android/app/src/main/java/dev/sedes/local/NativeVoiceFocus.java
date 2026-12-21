package dev.sedes.local;

import android.media.AudioManager;

/** Focus on one Android request. Only permanent loss revokes the request. */
enum NativeVoiceFocus {
    NORMAL, DUCKED, PAUSED, LOST;

    NativeVoiceFocus changed(int change) {
        if (this == LOST) return LOST;
        return switch (change) {
            case AudioManager.AUDIOFOCUS_GAIN -> NORMAL;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> DUCKED;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> PAUSED;
            case AudioManager.AUDIOFOCUS_LOSS -> LOST;
            default -> this;
        };
    }

    boolean allowsOutput() { return this == NORMAL || this == DUCKED; }
    float volume() { return this == DUCKED ? 0.35f : 1f; }
    boolean callCapture(boolean userMuted) { return allowsOutput() && !userMuted; }

    String captureFailure(String reason) {
        // A competing recorder may silence us after taking temporary focus.
        // Playing a failure cue would immediately take focus back from it.
        return (this == PAUSED || this == DUCKED) && reason.equals("microphone_silenced")
            ? "audio_focus_lost" : reason;
    }
}
