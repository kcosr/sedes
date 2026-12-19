package dev.sedes.local;

import static org.junit.Assert.*;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.IOException;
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
            Call call = open(scenario, null);
            scenario.onActivity(activity -> {
                assertEquals(!lenses.rear(), call.front);
                assertEquals(activity.getString(R.string.camera_wake), text(activity, R.id.camera_info));
                View panel = activity.findViewById(R.id.camera_panel);
                View stage = activity.findViewById(R.id.camera_stage);
                View controls = activity.findViewById(R.id.camera_controls);
                assertTrue(stage.getWidth() > 0 && stage.getHeight() > 0);
                if (panel.getWidth() > panel.getHeight()) {
                    assertTrue("Controls beside preview", controls.getLeft() >= stage.getRight() || stage.getLeft() >= controls.getRight());
                    assertTrue("Preview should use at least half the width", stage.getWidth() >= controls.getWidth());
                } else if (panel.getHeight() >= activity.getResources().getDisplayMetrics().density * 500)
                    assertTrue("Preview should use the space above the controls", stage.getHeight() > controls.getHeight());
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

    @Test public void systemBackAndCloseReturnToTheAppWithoutEndingTheCall() throws IOException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            for (boolean share : new boolean[]{false, true}) {
                for (boolean back : new boolean[]{false, true}) {
                    Promotion service = new Promotion();
                    Call call = open(scenario, service);
                    if (share) scenario.onActivity(activity -> {
                        call.shareFrom(activity);
                        assertTrue(service.active);
                    });
                    dismissAndCheck(scenario, call, service, back);
                }
            }
        }
    }

    private static void dismissAndCheck(ActivityScenario<MainActivity> scenario, Call call, Promotion service,
            boolean back) throws IOException {
        if (back) shell("input keyevent KEYCODE_BACK");
        else scenario.onActivity(activity -> activity.findViewById(R.id.camera_close).performClick());
        await(scenario, activity -> call.closed);
        scenario.onActivity(activity -> {
            assertNull(activity.findViewById(R.id.camera_panel));
            assertTrue(activity.cameraVisible());
            assertTrue(activity.getBridge().getWebView().isFocusable());
            assertFalse(call.visible.getAsBoolean());
            assertEquals(1, call.stops);
            assertFalse(service.active);
            assertFalse(call.ended);
        });
    }

    @Test public void surfaceLossBackTopResumedLossAndBackgroundNeverRestartVideo() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call surface = open(scenario, null);
            scenario.onActivity(activity -> {
                assertEquals(activity.getString(R.string.camera_private), text(activity, R.id.camera_status));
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
            Call split = open(scenario, null);
            scenario.onActivity(activity -> {
                split.shareFrom(activity);
                activity.onTopResumedActivityChanged(false);
                assertFalse(split.visible.getAsBoolean());
                assertTrue(split.closed);
                activity.onTopResumedActivityChanged(true);
                assertNull(activity.findViewById(R.id.camera_panel));
            });
            Call background = open(scenario, null);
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

    @Test public void screenOffRequiresPromotionAndConfirmedShareAndNeverSurvivesLeavingTheApp() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Promotion service = new Promotion();
            service.available = false;
            Call restricted = open(scenario, service);
            scenario.onActivity(activity -> {
                assertTrue(activity.findViewById(R.id.camera_panel).getKeepScreenOn());
                assertEquals(0, service.requests);
                restricted.shareFrom(activity);
                assertEquals(1, service.requests);
                assertEquals(activity.getString(R.string.camera_screen_off_unavailable), text(activity, R.id.camera_info));
                assertTrue(activity.findViewById(R.id.camera_panel).getKeepScreenOn());
                activity.closeRealtimeCamera();
            });
            service.available = true;
            Call sharing = open(scenario, service);
            scenario.onActivity(activity -> {
                sharing.shareFrom(activity);
                assertEquals(2, service.requests);
                assertTrue(service.active);
                assertFalse(activity.findViewById(R.id.camera_panel).getKeepScreenOn());
                activity.onTopResumedActivityChanged(false);
                assertFalse(sharing.visible.getAsBoolean());
                assertTrue(sharing.closed);
                assertFalse(service.active);
                activity.onTopResumedActivityChanged(true);
            });
            Call standby = open(scenario, service);
            scenario.onActivity(activity -> {
                standby.shareFrom(activity);
                standby.listener.failed("realtime_camera_standby");
                assertFalse(service.active);
                assertFalse(standby.visible.getAsBoolean());
                assertEquals(1, standby.shares);
                activity.closeRealtimeCamera();
            });
            Call blocked = open(scenario, service);
            scenario.onActivity(activity -> {
                blocked.shareFrom(activity);
                assertTrue(service.active);
                activity.checkCameraControls();
                assertTrue(blocked.visible.getAsBoolean());
                service.available = false;
                activity.checkCameraControls();
                assertFalse(service.active);
                assertFalse(blocked.visible.getAsBoolean());
                assertTrue(blocked.closed);
            });
        }
    }

    @Test public void screenSleepPreservesOnlyTheSameExplicitShare() throws IOException {
        Assume.assumeTrue("Use a disposable device without a screen PIN and -e sedesScreenOff true",
            "true".equals(InstrumentationRegistry.getArguments().getString("sedesScreenOff")));
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Promotion service = new Promotion();
            Call preview = open(scenario, service);
            sleepAndWake(scenario, () -> assertTrue(preview.closed));
            Call ordinary = open(scenario, null);
            scenario.onActivity(ordinary::shareFrom);
            sleepAndWake(scenario, () -> assertTrue(ordinary.closed));
            Call starting = open(scenario, service);
            scenario.onActivity(activity -> {
                starting.awake = true;
                starting.listener.changed();
                activity.findViewById(R.id.camera_action).performClick();
                starting.listener.attached();
                assertTrue(service.active);
            });
            sleepAndWake(scenario, () -> {
                assertTrue(starting.closed);
                assertFalse(service.active);
            });
            Call sharing = open(scenario, service);
            scenario.onActivity(sharing::shareFrom);
            NativeRealtimeCameraPanel panel = (NativeRealtimeCameraPanel) sharing.listener;
            sleepAndWake(scenario, () -> {
                assertTrue(service.active);
                assertTrue(panel.suspended());
                sharing.mute(true);
                assertTrue(sharing.visible.getAsBoolean());
            });
            await(scenario, activity -> !panel.suspended() && sharing.renderer.getHolder().getSurface().isValid());
            scenario.onActivity(activity -> {
                assertTrue(sharing.visible.getAsBoolean());
                assertTrue(sharing.muted);
                assertEquals(View.GONE, activity.findViewById(R.id.camera_info).getVisibility());
                assertEquals(1, sharing.previews);
                assertEquals(1, sharing.shares);
                activity.findViewById(R.id.camera_action).performClick();
                assertFalse(service.active);
                assertFalse(sharing.visible.getAsBoolean());
                activity.closeRealtimeCamera();
            });
            // The retained panel must still take precedence over the WebView on restart.
            Call restored = open(scenario, service);
            scenario.onActivity(restored::shareFrom);
            NativeRealtimeCameraPanel retained = (NativeRealtimeCameraPanel) restored.listener;
            sleepAndWake(scenario, () -> assertTrue(retained.suspended()));
            await(scenario, activity -> !retained.suspended() && retained.previewVisible());
            dismissAndCheck(scenario, restored, service, true);
            Call lostPreview = open(scenario, service);
            scenario.onActivity(lostPreview::shareFrom);
            sleepAndWake(scenario, () -> lostPreview.renderer.setVisibility(View.INVISIBLE));
            await(scenario, activity -> lostPreview.closed);
            scenario.onActivity(activity -> {
                assertFalse(service.active);
                assertFalse(lostPreview.visible.getAsBoolean());
                assertEquals(1, lostPreview.shares);
            });
        }
    }

    private static void sleepAndWake(ActivityScenario<MainActivity> scenario, Runnable asleep) throws IOException {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        PowerManager power = instrumentation.getTargetContext().getSystemService(PowerManager.class);
        try {
            shell("input keyevent KEYCODE_SLEEP");
            long until = SystemClock.elapsedRealtime() + 20_000;
            while ((power.isInteractive() || scenario.getState() != Lifecycle.State.CREATED) &&
                    SystemClock.elapsedRealtime() < until) SystemClock.sleep(100);
            assertFalse(power.isInteractive());
            assertEquals(Lifecycle.State.CREATED, scenario.getState());
            instrumentation.runOnMainSync(asleep);
        } finally {
            shell("input keyevent KEYCODE_WAKEUP");
            shell("wm dismiss-keyguard");
        }
        await(scenario, 30_000, MainActivity::cameraVisible);
    }

    private static void shell(String command) throws IOException {
        try (var stream = new ParcelFileDescriptor.AutoCloseInputStream(
                InstrumentationRegistry.getInstrumentation().getUiAutomation().executeShellCommand(command))) {
            while (stream.read() != -1) { /* Wait for completion. */ }
        }
    }

    private static final class Promotion implements NativeRealtimeCameraSession.ScreenOff {
        boolean active, available = true;
        int requests;
        public boolean enable() {
            assertFalse(active);
            requests++;
            active = available;
            return active;
        }
        public boolean controlsAvailable() { return available; }
        public void disable() {
            assertTrue(active);
            active = false;
        }
    }

    private static Call open(ActivityScenario<MainActivity> scenario, Promotion service) {
        Call call = new Call();
        // Main-frame navigation dismisses the panel. Wait for the initial
        // WebView load separately from the native camera lifecycle checks.
        await(scenario, 90_000, activity -> activity.cameraVisible() && activity.getBridge().getWebView().getProgress() == 100);
        scenario.onActivity(activity -> activity.openRealtimeCamera(call, service));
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
        boolean awake, muted, ended, closed, front;
        int previews, shares, stops;
        Listener listener;
        BooleanSupplier visible;
        SurfaceViewRenderer renderer;

        public boolean valid() { return !closed; }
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
        public void stop() {
            stops++;
            if (visible != null) assertFalse(visible.getAsBoolean());
        }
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
