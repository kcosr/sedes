package dev.sedes.local;

import android.app.KeyguardManager;
import android.content.Context;
import android.os.PowerManager;
import android.os.SystemClock;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import java.util.function.Consumer;

/** Shared safeguards for launcher broadcasts and taps in the native panel. */
final class NativeVoiceControls {
    private NativeVoiceControls() {}

    static boolean unlocked(Context context) {
        KeyguardManager guard = context.getSystemService(KeyguardManager.class);
        return context.getSystemService(PowerManager.class).isInteractive() &&
            !guard.isDeviceLocked() && !guard.isKeyguardLocked();
    }

    // Action names can change between successive taps at the same physical position.
    static final class Tap {
        private Action bound;
        private long last = -1;
        // The first mic tap is immediate. A different action in a reused slot needs a fresh tap.
        void bind(Action action, long now) {
            if (action == Action.SEND || bound != null && action != bound) last = now;
            if (action != null) bound = action;
        }
        boolean accept() { return accept(SystemClock.elapsedRealtime()); }
        boolean accept(long now) {
            if (last >= 0 && now - last < 500) return false;
            last = now;
            return true;
        }
    }

    /** Main-thread destination shared by commands on one visible panel. */
    static final class Feedback {
        private Consumer<String> display;
        private Runnable sent;
        Feedback(Consumer<String> display) { this(display, null); }
        Feedback(Consumer<String> display, Runnable sent) {
            this.display = display;
            this.sent = sent;
        }
        void detach() { display = null; sent = null; }
        void sent() { if (sent != null) sent.run(); }
        boolean deliver(String message) {
            if (display == null) return false;
            display.accept(message);
            return true;
        }
    }
}
