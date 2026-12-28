package dev.sedes.local;

import android.os.Build;
import android.os.SystemClock;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;

/** The hold cue arms removal. A drag can still take over until the finger lifts. */
final class NativeVoiceOverlayHandle implements View.OnTouchListener, View.OnAttachStateChangeListener {
    interface Listener {
        void tap();
        void remove();
        boolean canDrag();
        void dragBy(float dx, float dy);
        void dragEnd();
    }

    private static final long HOLD_MS = 2000;
    private final View handle;
    private final Listener listener;
    private final int slop;
    private Press current;

    NativeVoiceOverlayHandle(View handle, Listener listener) {
        this.handle = handle;
        this.listener = listener;
        slop = ViewConfiguration.get(handle.getContext()).getScaledTouchSlop();
        handle.addOnAttachStateChangeListener(this);
        handle.setOnTouchListener(this);
        handle.setOnClickListener(view -> listener.tap());
        // Physical touches are consumed below. Keep Android's explicit accessibility action.
        handle.setOnLongClickListener(view -> { cancel(); listener.remove(); return true; });
    }

    private final class Press implements Runnable {
        final long down;
        float x, y;
        boolean dragging, armed;

        Press(MotionEvent event) {
            down = event.getDownTime();
            x = event.getRawX();
            y = event.getRawY();
        }

        @Override public void run() {
            if (current != this || dragging || armed || !handle.isPressed() || !handle.isEnabled()) return;
            armed = true;
            handle.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
        }

        boolean moved(MotionEvent event) {
            if (Math.hypot(event.getRawX() - x, event.getRawY() - y) > slop) return true;
            // A batch can cross the threshold and return to the starting point.
            float localX = x + event.getX() - event.getRawX(), localY = y + event.getY() - event.getRawY();
            for (int i = 0; i < event.getHistorySize(); i++) {
                if (Math.hypot(event.getHistoricalX(i) - localX, event.getHistoricalY(i) - localY) > slop) return true;
            }
            return false;
        }
    }

    @Override public boolean onTouch(View view, MotionEvent event) {
        int action = event.getActionMasked();
        boolean valid = action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_MOVE || action == MotionEvent.ACTION_UP;
        if (!valid || event.getPointerCount() != 1 ||
                Build.VERSION.SDK_INT >= 33 && (event.getFlags() & MotionEvent.FLAG_CANCELED) != 0) {
            cancel();
            return true;
        }
        if (action == MotionEvent.ACTION_DOWN) {
            cancel();
            current = new Press(event);
            handle.setPressed(true);
            handle.postDelayed(current, Math.max(0, current.down + HOLD_MS - SystemClock.uptimeMillis()));
            return true;
        }
        Press press = current;
        if (press == null || press.down != event.getDownTime()) return true;
        if (!press.dragging && !handle.isPressed()) { cancel(); return true; }
        if (press.dragging || press.moved(event)) {
            if (!listener.canDrag()) { cancel(); return true; }
            if (!press.dragging) {
                press.dragging = true;
                handle.removeCallbacks(press);
                handle.setPressed(false);
            }
            float dx = event.getRawX() - press.x, dy = event.getRawY() - press.y;
            press.x = event.getRawX();
            press.y = event.getRawY();
            if (dx != 0 || dy != 0) listener.dragBy(dx, dy);
            if (action == MotionEvent.ACTION_UP && current == press) cancel();
        } else if (action == MotionEvent.ACTION_UP) {
            long duration = event.getEventTime() - press.down;
            cancel();
            if (press.armed && duration >= HOLD_MS) listener.remove();
            else if (!press.armed && duration < Math.min(HOLD_MS, ViewConfiguration.getLongPressTimeout())) view.performClick();
        }
        return true;
    }

    void cancel() {
        Press press = current;
        if (press == null) return;
        current = null;
        handle.removeCallbacks(press);
        handle.setPressed(false);
        if (press.dragging) listener.dragEnd();
    }

    @Override public void onViewDetachedFromWindow(View view) { cancel(); }
    @Override public void onViewAttachedToWindow(View view) { }
}
