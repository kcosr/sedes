package dev.sedes.local;

import static org.junit.Assert.*;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.view.MotionEvent;
import android.view.View;
import android.widget.ImageView;
import android.widget.TextView;
import androidx.test.platform.app.InstrumentationRegistry;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import java.util.EnumSet;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import org.junit.Test;

public class NativeVoiceWidgetViewsTest {
    @Test public void threadLaunchIsDistinctFromPickerAppLaunchAndStaleDestination() {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        PendingIntent thread = NativeVoiceWidgetProvider.pending(context, Action.OPEN_THREAD, "current");
        PendingIntent old = NativeVoiceWidgetProvider.pending(context, Action.OPEN_THREAD, "stale");
        PendingIntent picker = NativeVoiceWidgetProvider.pending(context, Action.PICK, "current");
        PendingIntent modes = NativeVoiceWidgetProvider.pending(context, Action.MODES, "current");
        PendingIntent expired = NativeVoiceWidgetProvider.pending(context, Action.MODES, "expired");
        try {
            if (android.os.Build.VERSION.SDK_INT >= 31) {
                assertTrue(thread.isActivity());
                assertTrue(modes.isActivity());
                assertTrue(modes.isImmutable());
                for (Action action : EnumSet.of(Action.CALL_GPT, Action.CALL_THREAD, Action.CAMERA,
                        Action.HANG_UP, Action.MUTE, Action.UNMUTE, Action.STOP_CAMERA)) {
                    PendingIntent control = NativeVoiceWidgetProvider.pending(context, action, "current");
                    try {
                        assertTrue(control.isImmutable());
                        assertEquals(action == Action.CALL_GPT || action == Action.CALL_THREAD ||
                            action == Action.CAMERA, control.isActivity());
                        assertNotEquals(modes, control);
                    } finally { control.cancel(); }
                }
            }
            assertNotEquals(modes, picker);
            assertNotEquals(modes, expired);
            assertNotEquals(thread, old);
            assertNotEquals(thread, picker);
            assertNotEquals(thread, NativeVoiceWidgetProvider.pending(context, Action.OPEN, null));
        } finally {
            thread.cancel();
            old.cancel();
            picker.cancel();
            modes.cancel();
            expired.cancel();
        }
    }

    @Test public void cachedBroadcastKeepsItsIdentityAndNeverCreatesAVoiceSession() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        NativeVoiceRuntime before = NativeVoiceRuntime.current();
        PendingIntent start = NativeVoiceWidgetProvider.pending(context, Action.START, "expired");
        PendingIntent fresh = NativeVoiceWidgetProvider.pending(context, Action.START, "replacement");
        PendingIntent send = NativeVoiceWidgetProvider.pending(context, Action.SEND, "expired");
        try {
            assertNotEquals(start, fresh);
            assertNotEquals(start, send);
            AtomicReference<Intent> received = new AtomicReference<>();
            CountDownLatch done = new CountDownLatch(1);
            start.send(context, 0, null, (pending, intent, code, data, extras) -> {
                received.set(intent);
                done.countDown();
            }, null);
            assertTrue(done.await(10, TimeUnit.SECONDS));
            assertEquals("expired", NativeVoiceWidgetProvider.token(received.get()));
            assertSame(before, NativeVoiceRuntime.current());
        } finally {
            start.cancel();
            fresh.cancel();
            send.cancel();
        }
    }

    private static Frame frame(NativeVoiceWidgetState view) {
        var scope = new NativeVoiceWidgetState.Scope(1, "session", 1, "target", null, null, "home", view.picking(), false);
        var menu = new NativeVoiceWidgetState.ModeMenu("mode", "speak", 1, 0);
        return new Frame("token", scope, view, null, false, menu, NativeVoiceIndicator.from(view, null));
    }

    @Test public void reapplyingAtBothWidthsPreservesSendSlotAndClearsStaleControls() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        PendingIntent tap = PendingIntent.getBroadcast(context, 0, new Intent("test.widget").setPackage(context.getPackageName()),
            PendingIntent.FLAG_IMMUTABLE);
        FutureTask<Void> test = new FutureTask<>(() -> {
            String title = "Daily";
            EnumSet<Action> controls = EnumSet.noneOf(Action.class);
            Function<Action, PendingIntent> intent = action -> { controls.add(action); return tap; };
            NativeVoiceWidgetState idle = new NativeVoiceWidgetState(title, "Ready · Input", false, false, false,
                true, Leading.HOME, null, null, Action.START, Action.OPEN_THREAD, false);
            View bar = NativeVoiceWidgetViews.render(context, frame(idle), true, intent).apply(context, null);
            for (int direction : new int[] {View.LAYOUT_DIRECTION_LTR, View.LAYOUT_DIRECTION_RTL}) {
                bar.setLayoutDirection(direction);
                for (boolean compact : new boolean[] { true, false, true }) {
                    controls.clear();
                    NativeVoiceWidgetViews.render(context, frame(idle), compact, intent).reapply(context, bar);
                    checkStates(context, bar, idle, compact, controls, intent);
                }
            }
            return null;
        });
        try {
            InstrumentationRegistry.getInstrumentation().runOnMainSync(test);
            test.get();
        } finally {
            tap.cancel();
        }
    }

    private static void checkStates(Context context, View bar, NativeVoiceWidgetState idle, boolean compact,
            EnumSet<Action> controls, Function<Action, PendingIntent> intent) {
        String title = idle.title();
        View logo = bar.findViewById(R.id.voice_widget_modes);
        View compactHome = bar.findViewById(R.id.voice_widget_compact_home);
        View primarySlot = bar.findViewById(R.id.voice_widget_primary_slot);
        View home = bar.findViewById(R.id.voice_widget_home);
        ImageView indicator = bar.findViewById(R.id.voice_widget_indicator);
        View body = bar.findViewById(R.id.voice_widget_thread);
        View status = bar.findViewById(R.id.voice_widget_status);
        View primary = bar.findViewById(R.id.voice_widget_primary);
        View stop = bar.findViewById(R.id.voice_widget_stop);
        View secondary = bar.findViewById(R.id.voice_widget_secondary);
        TextView name = bar.findViewById(R.id.voice_widget_title);
        layout(bar, compact);
        int startLeft = primarySlot.getLeft();
        int textStart = startEdge(body);
        assertEquals(EnumSet.of(Action.MODES, Action.HOME, Action.PICK, Action.START, Action.OPEN_THREAD), controls);
        assertTrue(logo.hasOnClickListeners());
        assertEquals(View.VISIBLE, logo.getVisibility());
        assertEquals(View.VISIBLE, (compact ? compactHome : home).getVisibility());
        assertEquals(View.GONE, (compact ? home : compactHome).getVisibility());
        assertEquals(context.getString(R.string.voice_overlay_bar_modes), logo.getContentDescription());
        assertEquals(primary.getWidth(), logo.getWidth());
        assertTrue(primary.hasOnClickListeners());
        assertTrue(body.hasOnClickListeners());
        assertTrue(name.hasOnClickListeners());
        assertEquals(context.getString(R.string.voice_widget_open_thread, title, idle.status()), body.getContentDescription());
        assertEquals(context.getString(R.string.voice_widget_pick, title), name.getContentDescription());
        assertTrue(name.getWidth() < body.getWidth());
        int titleY = name.getTop() + name.getHeight() / 2;
        assertPress(body, name.getLeft() + 1, titleY, name);
        assertPress(body, name.getRight() - 1, titleY, name);
        int blank = name.getLeft() > 0 ? name.getLeft() / 2 : (name.getRight() + body.getWidth()) / 2;
        assertPress(body, blank, titleY, body);
        assertPress(body, body.getWidth() / 2, status.getTop() + status.getHeight() / 2, body);

        controls.clear();
        NativeVoiceWidgetState speaking = new NativeVoiceWidgetState(title, "Speaking", false, false,
            false, false, Leading.SPEAKING, Action.SKIP, Action.STOP, Action.RECORD, Action.OPEN_THREAD, false);
        NativeVoiceWidgetViews.render(context, frame(speaking), compact, intent).reapply(context, bar);
        layout(bar, compact);
        assertEquals(EnumSet.of(Action.MODES, Action.OPEN_THREAD, Action.SKIP, Action.STOP, Action.RECORD), controls);
        assertEquals(View.GONE, home.getVisibility());
        assertFalse(home.hasOnClickListeners());
        assertEquals(compact ? View.GONE : View.VISIBLE, indicator.getVisibility());
        if (!compact) assertNotNull(indicator.getDrawable());
        assertEquals(context.getColor(R.color.voice_overlay_playback), ((TextView) status).getCurrentTextColor());
        assertFalse(indicator.isClickable());
        assertEquals(textStart, startEdge(body));
        assertEquals(startLeft, primarySlot.getLeft());

        controls.clear();
        NativeVoiceWidgetState arming = new NativeVoiceWidgetState(title, "Preparing microphone", false, false,
            false, false, Leading.WORKING, null, Action.CANCEL, null, Action.OPEN_THREAD, false);
        NativeVoiceWidgetViews.render(context, frame(arming), compact, intent).reapply(context, bar);
        layout(bar, compact);
        assertEquals(EnumSet.of(Action.MODES, Action.CANCEL, Action.OPEN_THREAD), controls);
        assertEquals(textStart, startEdge(body));
        assertEquals(View.INVISIBLE, primary.getVisibility());
        assertFalse(primary.hasOnClickListeners());
        assertTrue(body.hasOnClickListeners());
        assertNull(name.getContentDescription());
        assertEquals(startLeft, primarySlot.getLeft());
        assertTrue(stop.hasOnClickListeners());
        assertTrue(Math.abs(stop.getLeft() - startLeft) >= primary.getWidth());

        controls.clear();
        NativeVoiceWidgetState listening = new NativeVoiceWidgetState("A long private title to fit on one line", "Listening",
            true, true, false, true, Leading.HOME, Action.RELEASE, Action.CANCEL, Action.SEND, Action.OPEN_THREAD, false);
        NativeVoiceWidgetViews.render(context, frame(listening), compact, intent).reapply(context, bar);
        layout(bar, compact);
        EnumSet<Action> recording = EnumSet.of(Action.MODES, Action.PICK, Action.OPEN_THREAD, Action.RELEASE, Action.CANCEL, Action.SEND);
        if (!compact) recording.add(Action.HOME);
        assertEquals(recording, controls);
        assertEquals(View.VISIBLE, logo.getVisibility());
        assertEquals(context.getColor(R.color.voice_bar_recording), ((TextView) status).getCurrentTextColor());
        ImageView outline = bar.findViewById(R.id.voice_widget_outline);
        Bitmap pixels = Bitmap.createBitmap(outline.getWidth(), outline.getHeight(), Bitmap.Config.ARGB_8888);
        try {
            outline.draw(new Canvas(pixels));
            assertEquals(Color.TRANSPARENT, pixels.getPixel(pixels.getWidth() / 2, pixels.getHeight() / 2));
            assertEquals(context.getColor(R.color.voice_bar_recording), pixels.getPixel(pixels.getWidth() / 2, 0));
        } finally {
            pixels.recycle();
        }
        assertEquals(textStart, startEdge(body));
        assertEquals(View.GONE, indicator.getVisibility());
        assertEquals(!compact, home.hasOnClickListeners());
        assertTrue(name.getWidth() >= primary.getWidth());
        assertTrue(name.getContentDescription().toString().contains(listening.title()));
        assertEquals(1, name.getLineCount());
        assertEquals(startLeft, primarySlot.getLeft());
        assertEquals(View.VISIBLE, primary.getVisibility());
        assertEquals(context.getString(R.string.voice_widget_release), secondary.getContentDescription());
        assertEquals(context.getString(R.string.voice_widget_send), primary.getContentDescription());

        controls.clear();
        int homeLeft = home.getLeft();
        NativeVoiceWidgetViews.render(context, frame(listening).checking(), compact, intent).reapply(context, bar);
        layout(bar, compact);
        if (!compact) assertEquals(homeLeft, indicator.getLeft());
        assertFalse(indicator.isClickable());
        assertFalse(home.hasOnClickListeners());
        assertEquals(textStart, startEdge(body));
        assertEquals(startLeft, primarySlot.getLeft());
        // A recording update briefly disables retargeting even after the lookup finishes.
        Frame before = frame(listening);
        NativeVoiceWidgetState saving = new NativeVoiceWidgetState(listening.title(), "Listening", true, true, false,
            false, Leading.MIC, null, Action.CANCEL, null, Action.OPEN_THREAD, false);
        Frame mutation = new Frame(before.token(), before.scope(), saving, null, false, before.menu(), before.indicator());
        NativeVoiceWidgetViews.render(context, mutation, compact, intent).reapply(context, bar);
        layout(bar, compact);
        assertEquals(View.VISIBLE, logo.getVisibility());
        assertEquals(compact ? View.GONE : View.VISIBLE, indicator.getVisibility());
        if (!compact) assertEquals(homeLeft, indicator.getLeft());
        assertFalse(indicator.isClickable());
        assertFalse(home.hasOnClickListeners());
        assertEquals(textStart, startEdge(body));
        assertEquals(startLeft, primarySlot.getLeft());
        controls.clear();
        NativeVoiceWidgetViews.render(context, frame(idle).checking(), compact, intent).reapply(context, bar);
        layout(bar, compact);
        assertEquals(EnumSet.of(Action.MODES, Action.OPEN_THREAD), controls);
        assertEquals(textStart, startEdge(body));
        if (compact) assertEquals(View.INVISIBLE, compactHome.getVisibility());
        assertTrue(body.hasOnClickListeners());
        assertFalse(primary.hasOnClickListeners());
        assertEquals(View.INVISIBLE, primary.getVisibility());
        assertEquals(startLeft, primarySlot.getLeft());

        // The Realtime buttons reuse the same launcher views as Send, Cancel and Keep listening.
        NativeVoiceWidgetState call = new NativeVoiceWidgetState("GPT call", "Sharing camera · Muted", false, false,
            false, false, Leading.NONE, Action.STOP_CAMERA, Action.HANG_UP, Action.UNMUTE, Action.OPEN, false);
        controls.clear();
        NativeVoiceWidgetViews.render(context, frame(call), compact, intent).reapply(context, bar);
        layout(bar, compact);
        assertEquals(EnumSet.of(Action.MODES, Action.OPEN, Action.STOP_CAMERA, Action.HANG_UP, Action.UNMUTE), controls);
        assertTrue(body.getWidth() >= primary.getWidth());
        assertEquals(startLeft, primarySlot.getLeft());
        assertEquals(context.getString(R.string.voice_overlay_bar_hang_up), stop.getContentDescription());
        assertEquals(context.getString(R.string.voice_overlay_bar_stop_camera), secondary.getContentDescription());
        assertEquals(context.getString(R.string.voice_overlay_bar_unmute), primary.getContentDescription());
        int hangup = stop.getLeft();
        controls.clear();
        NativeVoiceWidgetState ready = new NativeVoiceWidgetState("Realtime", "Ready", false, false,
            false, false, Leading.NONE, Action.CALL_GPT, null, Action.CALL_THREAD, Action.OPEN, false);
        NativeVoiceWidgetViews.render(context, frame(ready), compact, intent).reapply(context, bar);
        layout(bar, compact);
        assertEquals(EnumSet.of(Action.MODES, Action.OPEN, Action.CALL_GPT, Action.CALL_THREAD), controls);
        assertEquals(hangup, stop.getLeft());
        assertEquals(context.getString(R.string.voice_overlay_bar_call_gpt), stop.getContentDescription());
        assertEquals(context.getString(R.string.voice_overlay_bar_call_thread), primary.getContentDescription());
        controls.clear();
        NativeVoiceWidgetState off = NativeVoiceWidgetState.open("Open Sedes");
        NativeVoiceWidgetViews.render(context, null, compact, intent).reapply(context, bar);
        layout(bar, compact);
        assertEquals(EnumSet.of(Action.OPEN), controls);
        assertEquals(View.GONE, indicator.getVisibility());
        assertEquals(off.title(), name.getText().toString());
        assertNull(name.getContentDescription());
        assertEquals(context.getString(R.string.voice_widget_open_status, off.title(), off.status()), body.getContentDescription());
        assertFalse(stop.hasOnClickListeners());
        assertFalse(secondary.hasOnClickListeners());
        assertEquals(context.getString(R.string.voice_widget_open), primary.getContentDescription());
        assertEquals(context.getString(R.string.voice_widget_open), logo.getContentDescription());
        View panel = bar.findViewById(R.id.voice_widget_row);
        assertTrue(panel.getPaddingStart() > 0);
        assertEquals(panel.getPaddingStart(), panel.getPaddingEnd());

        // Reusing the open layout must leave room for all touch targets again.
        NativeVoiceWidgetViews.render(context, frame(listening), compact, intent).reapply(context, bar);
        layout(bar, compact);
        assertEquals(startLeft, primarySlot.getLeft());
        assertTrue(name.getWidth() >= primary.getWidth());
    }

    private static int startEdge(View view) {
        return view.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? view.getRight() : view.getLeft();
    }

    private static void assertPress(View body, int x, int y, View expected) {
        MotionEvent event = MotionEvent.obtain(0, 0, MotionEvent.ACTION_DOWN, x, y, 0);
        try {
            assertTrue(body.dispatchTouchEvent(event));
            assertTrue(expected.isPressed());
        } finally {
            event.setAction(MotionEvent.ACTION_CANCEL);
            body.dispatchTouchEvent(event);
            event.recycle();
        }
    }

    private static void layout(View bar, boolean compact) {
        float density = bar.getResources().getDisplayMetrics().density;
        int width = Math.round((compact ? 256 : 304) * density), height = Math.round(48 * density);
        bar.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY));
        bar.layout(0, 0, width, height);
    }
}
