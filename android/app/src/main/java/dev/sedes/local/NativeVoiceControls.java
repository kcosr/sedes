package dev.sedes.local;

import android.app.KeyguardManager;
import android.content.Context;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction;
import android.widget.Button;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import java.util.IdentityHashMap;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

/** Shared safeguards for launcher broadcasts and taps on the floating bar. */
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

    /** Tap and hold share one physical slot. Rebinding either cancels the entire gesture. */
    static final class Bindings {
        private final IdentityHashMap<View, Tap> taps = new IdentityHashMap<>();
        private final View primary, title;
        private final BiConsumer<View, Action> listener;
        private Action longPress;

        Bindings(View primary, View title, BiConsumer<View, Action> listener) {
            this.primary = primary;
            this.title = title;
            this.listener = listener;
            primary.setAccessibilityDelegate(new View.AccessibilityDelegate() {
                @Override public void onInitializeAccessibilityNodeInfo(View view, AccessibilityNodeInfo info) {
                    super.onInitializeAccessibilityNodeInfo(view, info);
                    info.setClassName(Button.class.getName());
                    if (longPress == null) return;
                    int label = switch (longPress) {
                        case START_HANDS_FREE -> R.string.voice_overlay_bar_start_hands_free;
                        case ENABLE_HANDS_FREE -> R.string.voice_overlay_bar_enable_hands_free;
                        case DISABLE_HANDS_FREE -> R.string.voice_overlay_bar_disable_hands_free;
                        default -> throw new IllegalStateException("Unexpected long press " + longPress);
                    };
                    info.addAction(new AccessibilityAction(AccessibilityNodeInfo.ACTION_LONG_CLICK, view.getContext().getString(label)));
                }
            });
        }

        boolean accept(View source, Action action) {
            Tap tap = taps.get(source);
            return tap != null && action != null && source.getVisibility() == View.VISIBLE &&
                (source.getTag() == action || source == primary && action == longPress) && tap.accept();
        }

        void bind(View view, Action action, String description) {
            bind(view, action, null, description);
        }

        void bind(View view, Action action, Action hold, String description) {
            if (view.getTag() != action || view.isClickable() != (action != null) || view == primary && longPress != hold) {
                view.cancelPendingInputEvents();
                view.setPressed(false);
                taps.computeIfAbsent(view, key -> new Tap()).bind(action, SystemClock.elapsedRealtime());
                view.setTag(action);
                view.setOnClickListener(action == null ? null : button -> listener.accept(button, action));
                if (view == primary) {
                    longPress = hold;
                    view.setOnLongClickListener(hold == null ? null : button -> {
                        // A release must never become Send, including when the owner rejects the hold.
                        button.setPressed(false);
                        listener.accept(button, hold);
                        return true;
                    });
                    view.setLongClickable(hold != null);
                }
                view.setClickable(action != null);
                view.setFocusable(action != null);
            }
            view.setEnabled(view == title || action != null);
            view.setContentDescription(description);
        }

        void cancelPresses(View root) {
            root.cancelPendingInputEvents();
            for (View button : taps.keySet()) button.setPressed(false);
        }

        void clear() {
            for (View button : taps.keySet()) bind(button, null, null);
            taps.clear();
        }
    }

    /** Main-thread destination shared by commands on the expanded floating bar. */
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
