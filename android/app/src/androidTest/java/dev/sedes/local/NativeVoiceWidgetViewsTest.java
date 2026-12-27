package dev.sedes.local;

import static org.junit.Assert.*;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.TextView;
import androidx.test.platform.app.InstrumentationRegistry;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import java.util.EnumSet;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import org.junit.Test;

public class NativeVoiceWidgetViewsTest {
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

    @Test public void reapplyingToASmallWidgetPreservesSendSlotAndClearsStaleControls() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        PendingIntent tap = PendingIntent.getBroadcast(context, 0, new Intent("test.widget").setPackage(context.getPackageName()),
            PendingIntent.FLAG_IMMUTABLE);
        FutureTask<Void> test = new FutureTask<>(() -> {
            String title = "A long private thread name that needs to fit in a single line";
            EnumSet<Action> controls = EnumSet.noneOf(Action.class);
            Function<Action, PendingIntent> intent = action -> { controls.add(action); return tap; };
            NativeVoiceWidgetState idle = new NativeVoiceWidgetState(title, "Ready · Input", false, false, false,
                true, true, null, null, Action.START);
            View bar = NativeVoiceWidgetViews.render(context, idle, intent).apply(context, null);
            View picker = bar.findViewById(R.id.voice_widget_picker);
            View primary = bar.findViewById(R.id.voice_widget_primary);
            View stop = bar.findViewById(R.id.voice_widget_stop);
            View secondary = bar.findViewById(R.id.voice_widget_secondary);
            TextView name = bar.findViewById(R.id.voice_widget_title);
            layout(bar);
            int startLeft = primary.getLeft();
            assertEquals(EnumSet.of(Action.HOME, Action.PICK, Action.START), controls);
            assertTrue(primary.hasOnClickListeners());
            assertTrue(picker.hasOnClickListeners());

            controls.clear();
            NativeVoiceWidgetState arming = new NativeVoiceWidgetState(title, "Preparing microphone", false, false,
                false, false, false, null, Action.CANCEL, null);
            NativeVoiceWidgetViews.render(context, arming, intent).reapply(context, bar);
            layout(bar);
            assertEquals(EnumSet.of(Action.CANCEL), controls);
            assertEquals(View.INVISIBLE, primary.getVisibility());
            assertFalse(primary.hasOnClickListeners());
            assertFalse(picker.hasOnClickListeners());
            assertEquals(startLeft, primary.getLeft());
            assertTrue(stop.hasOnClickListeners());
            assertTrue(Math.abs(stop.getLeft() - startLeft) >= primary.getWidth());

            controls.clear();
            NativeVoiceWidgetState listening = new NativeVoiceWidgetState(title, "Listening", true, true, false,
                true, true, Action.RELEASE, Action.CANCEL, Action.SEND);
            NativeVoiceWidgetViews.render(context, listening, intent).reapply(context, bar);
            layout(bar);
            assertEquals(EnumSet.of(Action.HOME, Action.PICK, Action.RELEASE, Action.CANCEL, Action.SEND), controls);
            assertTrue(picker.getWidth() >= primary.getWidth());
            assertTrue(picker.getContentDescription().toString().contains(title));
            assertEquals(1, name.getLineCount());
            assertEquals(startLeft, primary.getLeft());
            assertEquals(View.VISIBLE, primary.getVisibility());
            assertEquals(context.getString(R.string.voice_widget_release), secondary.getContentDescription());
            assertEquals(context.getString(R.string.voice_widget_send), primary.getContentDescription());

            controls.clear();
            NativeVoiceWidgetViews.render(context, idle.checking(), intent).reapply(context, bar);
            layout(bar);
            assertEquals(EnumSet.of(Action.OPEN), controls);
            assertTrue(picker.hasOnClickListeners());
            assertFalse(primary.hasOnClickListeners());
            assertEquals(View.INVISIBLE, primary.getVisibility());
            assertEquals(startLeft, primary.getLeft());

            controls.clear();
            NativeVoiceWidgetState off = NativeVoiceWidgetState.open("Voice off");
            NativeVoiceWidgetViews.render(context, off, intent).reapply(context, bar);
            assertEquals(EnumSet.of(Action.OPEN), controls);
            assertEquals(off.title(), name.getText().toString());
            assertNull(picker.getContentDescription());
            assertFalse(picker.hasOnClickListeners());
            assertFalse(stop.hasOnClickListeners());
            assertFalse(secondary.hasOnClickListeners());
            assertEquals(context.getString(R.string.voice_widget_open), primary.getContentDescription());
            return null;
        });
        try {
            InstrumentationRegistry.getInstrumentation().runOnMainSync(test);
            test.get();
        } finally {
            tap.cancel();
        }
    }

    private static void layout(View bar) {
        float density = bar.getResources().getDisplayMetrics().density;
        int width = Math.round(256 * density), height = Math.round(48 * density);
        bar.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY));
        bar.layout(0, 0, width, height);
    }
}
