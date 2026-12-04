package dev.sedes.local;

import java.util.function.BooleanSupplier;

/** Sequences optional local cues with call audio on the media worker. */
final class NativeRealtimeCallCues {
    interface Player {
        void play(NativeVoiceCue.Kind kind, int gain, BooleanSupplier mayPlay);
    }

    private final int gain;
    private final Player player;
    private boolean started;

    NativeRealtimeCallCues(int gain, Player player) {
        this.gain = gain;
        this.player = player;
    }

    boolean enabled() { return gain > 0; }
    boolean started() { return started; }

    void start(BooleanSupplier authorized, Runnable enableMedia) {
        if (started || !authorized.getAsBoolean()) return;
        started = true;
        if (enabled()) player.play(NativeVoiceCue.Kind.START, gain, authorized);
        if (authorized.getAsBoolean()) enableMedia.run();
    }

    void finish(BooleanSupplier hangup, BooleanSupplier ownsFocus, Runnable stopMedia, Runnable releaseCallAudio) {
        try {
            stopMedia.run();
            if (!started || !enabled() || !ownsFocus.getAsBoolean()) return;
            if (hangup.getAsBoolean() && ownsFocus.getAsBoolean()) {
                // Reuse the falling recognition tone for a normal hangup.
                player.play(NativeVoiceCue.Kind.FAILURE, gain, ownsFocus);
            }
        } finally {
            releaseCallAudio.run();
        }
    }
}
