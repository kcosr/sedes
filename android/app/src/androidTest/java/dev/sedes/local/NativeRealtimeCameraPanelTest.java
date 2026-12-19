package dev.sedes.local;

import static org.junit.Assert.*;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.SystemClock;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;
import org.junit.Assume;
import org.junit.Before;
import org.junit.Test;
import org.webrtc.SurfaceViewRenderer;

/** On a disposable device with camera access already granted, exercise actual
 * surfaces and controls with fake media. Never open a camera or contact a provider. */
public final class NativeRealtimeCameraPanelTest {
    private NativeRealtimeCamera.Lenses lenses;

    @Before public void requiresCameraDevice() {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Assume.assumeTrue(context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED);
        lenses = NativeRealtimeCamera.lenses(context);
        Assume.assumeTrue(lenses.rear() || lenses.front());
    }

    @Test public void privateLensSelectionWakeStartStopMuteStandbyAndHangup() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call call = open(scenario, true);
            scenario.onActivity(activity -> {
                assertEquals(!lenses.rear(), call.front);
                assertEquals(activity.getString(R.string.camera_thread), text(activity, R.id.camera_info));
                assertFalse(activity.findViewById(R.id.camera_action).isEnabled());
                assertEquals(0, call.shares);
                if (lenses.rear() && lenses.front()) {
                    BooleanSupplier previous = call.visible;
                    activity.findViewById(R.id.camera_front).performClick();
                    assertFalse(previous.getAsBoolean());
                }
            });
            int attempt = lenses.rear() && lenses.front() ? 2 : 1;
            await(scenario, activity -> call.previews == attempt);
            scenario.onActivity(activity -> {
                assertEquals(lenses.front(), call.front);
                assertEquals(0, call.shares);
                call.awake = true;
                call.listener.changed();
                Button action = activity.findViewById(R.id.camera_action);
                assertTrue(action.isEnabled());
                action.performClick();
                assertEquals(1, call.shares);
                assertEquals(activity.getString(R.string.camera_starting), text(activity, R.id.camera_status));
                assertEquals(activity.getString(R.string.camera_stop), action.getText().toString());
                action.performClick();
                assertFalse(call.visible.getAsBoolean());
                call.listener.sharing();
                assertEquals(activity.getString(R.string.camera_off), text(activity, R.id.camera_status));
                action.performClick();
            });
            await(scenario, activity -> call.previews == attempt + 1);
            scenario.onActivity(activity -> {
                assertEquals(1, call.shares);
                activity.findViewById(R.id.camera_action).performClick();
                call.listener.attached();
                call.listener.sharing();
                activity.findViewById(R.id.camera_mute).performClick();
                assertTrue(call.muted);
                assertTrue(call.visible.getAsBoolean());
                assertEquals(activity.getString(R.string.camera_sharing), text(activity, R.id.camera_status));
                call.listener.failed("realtime_camera_standby");
                assertFalse(call.visible.getAsBoolean());
                assertEquals(activity.getString(R.string.camera_standby), text(activity, R.id.camera_info));
                call.listener.changed();
                assertEquals(2, call.shares);
                assertEquals(attempt + 1, call.previews);
                activity.findViewById(R.id.camera_hang_up).performClick();
                assertTrue(call.ended && call.closed);
                assertNull(activity.findViewById(R.id.camera_panel));
            });
        }
    }

    @Test public void surfaceLossBackTopResumedLossAndBackgroundNeverRestartVideo() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call surface = open(scenario, false);
            scenario.onActivity(activity -> {
                assertEquals(activity.getString(R.string.camera_gpt), text(activity, R.id.camera_info));
                surface.shareFrom(activity);
                surface.renderer.setVisibility(View.INVISIBLE);
            });
            await(scenario, activity -> !surface.visible.getAsBoolean());
            scenario.onActivity(activity -> {
                activity.getOnBackPressedDispatcher().onBackPressed();
                assertTrue(surface.closed);
                assertFalse(surface.ended);
                assertNull(activity.findViewById(R.id.camera_panel));
            });
            Call split = open(scenario, false);
            scenario.onActivity(activity -> {
                split.shareFrom(activity);
                activity.onTopResumedActivityChanged(false);
                assertFalse(split.visible.getAsBoolean());
                assertTrue(split.closed);
                activity.onTopResumedActivityChanged(true);
                assertNull(activity.findViewById(R.id.camera_panel));
            });
            Call background = open(scenario, false);
            scenario.onActivity(background::shareFrom);
            scenario.moveToState(Lifecycle.State.CREATED);
            scenario.moveToState(Lifecycle.State.RESUMED);
            scenario.onActivity(activity -> {
                assertTrue(background.closed);
                assertFalse(background.visible.getAsBoolean());
                assertNull(activity.findViewById(R.id.camera_panel));
            });
        }
    }

    private static Call open(ActivityScenario<MainActivity> scenario, boolean thread) {
        Call call = new Call(thread);
        // Main-frame navigation dismisses the panel. Wait for the initial
        // WebView load separately from the native camera lifecycle checks.
        await(scenario, 90_000, activity -> activity.cameraVisible() && activity.getBridge().getWebView().getProgress() == 100);
        scenario.onActivity(activity -> activity.openRealtimeCamera(call));
        await(scenario, activity -> call.previews == 1);
        return call;
    }

    private static void await(ActivityScenario<MainActivity> scenario, Predicate<MainActivity> condition) {
        await(scenario, 15_000, condition);
    }

    private static void await(ActivityScenario<MainActivity> scenario, long timeout, Predicate<MainActivity> condition) {
        long end = SystemClock.elapsedRealtime() + timeout;
        AtomicBoolean ready = new AtomicBoolean();
        while (SystemClock.elapsedRealtime() < end) {
            scenario.onActivity(activity -> ready.set(condition.test(activity)));
            if (ready.get()) return;
            SystemClock.sleep(50);
        }
        scenario.onActivity(activity -> fail("Camera panel did not become ready. Visible=" + activity.cameraVisible()
            + ", WebView progress=" + activity.getBridge().getWebView().getProgress()));
    }

    private static String text(MainActivity activity, int id) {
        return ((TextView) activity.findViewById(id)).getText().toString();
    }

    private static final class Call implements NativeRealtimeCameraSession {
        final boolean thread;
        boolean awake, muted, ended, closed, front;
        int previews, shares;
        Listener listener;
        BooleanSupplier visible;
        SurfaceViewRenderer renderer;

        Call(boolean thread) { this.thread = thread; }
        public boolean valid() { return !closed; }
        public boolean thread() { return thread; }
        public boolean awake() { return awake; }
        public boolean muted() { return muted; }
        public void listen(Listener listener) { this.listener = listener; }
        public void mute(boolean muted) { this.muted = muted; listener.changed(); }
        public void end() { ended = true; }
        public void close() { closed = true; }
        public void preview(SurfaceViewRenderer renderer, boolean front, BooleanSupplier visible) {
            this.renderer = renderer;
            this.front = front;
            this.visible = visible;
            assertTrue(visible.getAsBoolean());
            previews++;
            listener.ready();
        }
        public void share() { assertTrue(awake && visible.getAsBoolean()); shares++; }
        public void stop() { if (visible != null) assertFalse(visible.getAsBoolean()); }
        void shareFrom(MainActivity activity) {
            awake = true;
            listener.changed();
            activity.findViewById(R.id.camera_action).performClick();
            listener.attached();
            listener.sharing();
            assertEquals(1, shares);
        }
    }
}
