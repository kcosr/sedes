package dev.sedes.local;

import static android.view.MotionEvent.*;
import static org.junit.Assert.*;
import android.os.SystemClock;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

public class NativeVoiceOverlayHandleTest {
    /** Real View dispatch with a controllable hold timer, independent of emulator speed. */
    private static final class Icon extends View implements NativeVoiceOverlayHandle.Listener {
        final NativeVoiceOverlayHandle gestures = new NativeVoiceOverlayHandle(this, this);
        final int slop = ViewConfiguration.get(getContext()).getScaledTouchSlop();
        long down, deadline;
        Runnable pending;
        boolean draggable = true;
        int taps, removals, cues, ends;
        float x, y;

        Icon() { super(InstrumentationRegistry.getInstrumentation().getTargetContext()); }
        @Override public boolean postDelayed(Runnable task, long delay) {
            pending = task;
            deadline = SystemClock.uptimeMillis() + delay;
            return true;
        }
        @Override public boolean removeCallbacks(Runnable task) {
            if (pending == task) pending = null;
            return true;
        }
        @Override public boolean performHapticFeedback(int feedback) {
            assertEquals(HapticFeedbackConstants.LONG_PRESS, feedback);
            cues++;
            return true;
        }
        @Override public void tap() { taps++; }
        @Override public void remove() { removals++; }
        @Override public boolean canDrag() { return draggable; }
        @Override public void dragBy(float dx, float dy) { x += dx; y += dy; }
        @Override public void dragEnd() { ends++; }

        void press() {
            down = SystemClock.uptimeMillis();
            send(ACTION_DOWN, 0, 0, 0);
            assertNotNull(pending);
            assertTrue(deadline >= down + 2000 && deadline <= SystemClock.uptimeMillis() + 2000);
        }
        void send(int action, long elapsed, float x, float y) {
            MotionEvent event = MotionEvent.obtain(down, down + elapsed, action, x, y, 0);
            try { assertTrue(dispatchTouchEvent(event)); }
            finally { event.recycle(); }
        }
    }

    @Test public void shortTapOpensAndStationaryHoldRequiresCueThenRelease() throws Exception {
        onMain(() -> {
            Icon icon = new Icon();
            icon.press(); icon.send(ACTION_UP, 20, 0, 0);
            assertEquals(1, icon.taps);
            icon.press(); icon.send(ACTION_UP, ViewConfiguration.getLongPressTimeout(), 0, 0);
            icon.press(); icon.pending.run();
            icon.send(ACTION_UP, 1999, 0, 0); // An earlier UP can be delivered after the cue.
            assertEquals(1, icon.taps);
            assertEquals(0, icon.removals);
            assertNull(icon.pending);
            icon.press(); icon.send(ACTION_MOVE, 1200, icon.slop, 0);
            icon.pending.run();
            assertEquals(2, icon.cues);
            assertEquals(0, icon.removals);
            icon.send(ACTION_UP, 2000, 0, 0);
            assertEquals(1, icon.removals);
            assertFalse(icon.isPressed());
            assertTrue(icon.performLongClick());
            assertEquals(2, icon.removals);
        });
    }

    @Test public void dragTakesOverImmediatelyEvenAfterCueAndReturningToOrigin() throws Exception {
        onMain(() -> {
            Icon icon = new Icon();
            float jump = icon.slop + 1;
            icon.press();
            Runnable old = icon.pending;
            icon.send(ACTION_MOVE, 10, jump, 0);
            assertEquals(jump, icon.x, 0);
            assertNull(icon.pending);
            old.run();
            assertEquals(0, icon.cues);
            icon.send(ACTION_MOVE, 100, jump, jump);
            icon.send(ACTION_UP, 500, jump, jump);
            assertEquals(jump, icon.x, 0);
            assertEquals(jump, icon.y, 0);
            icon.press(); icon.pending.run();
            icon.send(ACTION_MOVE, 2100, -jump, -jump);
            assertEquals(0, icon.x, 0);
            icon.send(ACTION_UP, 2300, 0, 0);
            icon.press(); icon.pending.run();
            icon.send(ACTION_UP, 2100, jump, 0);
            icon.press(); icon.pending.run();
            MotionEvent batch = MotionEvent.obtain(icon.down, icon.down + 2010, ACTION_MOVE, jump, 0, 0);
            batch.addBatch(icon.down + 2020, 0, 0, 1, 1, 0);
            try { assertTrue(icon.dispatchTouchEvent(batch)); }
            finally { batch.recycle(); }
            icon.send(ACTION_UP, 2300, 0, 0);
            assertEquals(4, icon.ends);
            icon.draggable = false; // Picker mode still consumes movement.
            icon.press(); icon.pending.run();
            icon.send(ACTION_MOVE, 2100, jump, 0);
            icon.send(ACTION_UP, 2200, 0, 0);
            assertEquals(4, icon.ends);
            assertEquals(0, icon.removals + icon.taps);
        });
    }

    @Test public void cancellationAndDetachInvalidateQueuedCallbacksAndMultitouchEndsDragOnce() throws Exception {
        onMain(() -> {
            Icon icon = new Icon();
            icon.press();
            Runnable previous = icon.pending;
            icon.send(ACTION_CANCEL, 100, 0, 0);
            icon.press();
            previous.run();
            assertEquals(0, icon.cues);
            icon.gestures.onViewDetachedFromWindow(icon);
            assertNull(icon.pending);
            icon.send(ACTION_UP, 2100, 0, 0);
            icon.press(); icon.pending.run();
            icon.gestures.cancel();
            icon.send(ACTION_UP, 2100, 0, 0);
            icon.press();
            icon.send(ACTION_MOVE, 10, icon.slop + 1, 0);
            icon.send(ACTION_POINTER_DOWN, 20, 0, 0);
            icon.send(ACTION_CANCEL, 30, 0, 0);
            assertEquals(1, icon.ends);
            assertEquals(0, icon.removals + icon.taps);
        });
    }

    private static void onMain(Runnable assertions) throws Exception {
        FutureTask<Void> task = new FutureTask<>(assertions, null);
        InstrumentationRegistry.getInstrumentation().runOnMainSync(task);
        task.get(5, TimeUnit.SECONDS);
    }
}
