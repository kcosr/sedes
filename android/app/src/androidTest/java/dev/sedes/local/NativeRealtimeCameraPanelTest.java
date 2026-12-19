package dev.sedes.local;

import static dev.sedes.local.CameraDeviceTestSupport.*;
import static org.junit.Assert.*;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import java.io.IOException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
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
            call.onCamera(activity -> {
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
                    assertAction(activity, R.id.camera_flip, R.string.camera_front);
                    activity.findViewById(R.id.camera_flip).performClick();
                    assertFalse(previous.getAsBoolean());
                }
            });
            int attempt = lenses.rear() && lenses.front() ? 2 : 1;
            await(scenario, activity -> call.previews == attempt);
            call.onCamera(activity -> {
                assertEquals(lenses.front(), call.front);
                if (lenses.rear() && lenses.front()) assertAction(activity, R.id.camera_flip, R.string.camera_rear);
                assertEquals(0, call.shares);
                call.awake = true;
                call.listener.changed();
                Button action = activity.findViewById(R.id.camera_action);
                assertTrue(action.isEnabled());
                assertTrue(action.getFilterTouchesWhenObscured());
                assertEquals(activity.getString(R.string.camera_share), action.getText().toString());
                action.performClick();
                assertEquals(1, call.shares);
                assertEquals(activity.getString(R.string.camera_starting), text(activity, R.id.camera_status));
                assertAction(activity, R.id.camera_stop, R.string.camera_stop);
                assertFalse(activity.findViewById(R.id.camera_stop).getFilterTouchesWhenObscured());
                activity.findViewById(R.id.camera_stop).performClick();
                assertFalse(call.visible.getAsBoolean());
                call.listener.sharing();
                assertEquals(activity.getString(R.string.camera_off), text(activity, R.id.camera_status));
                action.performClick();
            });
            await(scenario, activity -> call.previews == attempt + 1);
            call.onCamera(activity -> {
                assertEquals(1, call.shares);
                activity.findViewById(R.id.camera_action).performClick();
                call.listener.attached();
                call.listener.sharing();
                assertAction(activity, R.id.camera_mute, R.string.camera_mute);
                activity.findViewById(R.id.camera_mute).performClick();
                assertTrue(call.muted);
                assertAction(activity, R.id.camera_mute, R.string.camera_unmute);
                assertTrue(call.visible.getAsBoolean());
                assertEquals(activity.getString(R.string.camera_sharing), text(activity, R.id.camera_status));
                call.listener.failed("realtime_camera_standby");
                assertFalse(call.visible.getAsBoolean());
                assertEquals(activity.getString(R.string.camera_standby), text(activity, R.id.camera_info));
                call.listener.changed();
                assertEquals(2, call.shares);
                assertEquals(attempt + 1, call.previews);
                assertAction(activity, R.id.camera_hang_up, R.string.camera_hang_up);
                activity.findViewById(R.id.camera_hang_up).performClick();
            });
            awaitReturn(scenario, call);
            assertTrue(call.ended);
        }
    }

    @Test public void unavailableCameraCanAlwaysBeClosedWithoutEndingAudio() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call call = open(scenario, null);
            call.onCamera(activity -> {
                call.listener.failed("realtime_camera_unavailable");
                assertAction(activity, R.id.camera_exit, R.string.camera_close);
                Button button = activity.findViewById(R.id.camera_action);
                assertEquals(activity.getString(R.string.camera_close), button.getText().toString());
                assertFalse(button.getFilterTouchesWhenObscured());
                assertTrue(button.performClick());
            });
            awaitReturn(scenario, call);
            assertFalse(call.ended);
            assertEquals(1, call.stops);
        }
    }

    @Test public void backAndCloseDismissPrivatePreviewAndUnconfirmedSharing() throws IOException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            for (boolean starting : new boolean[]{false, true}) {
                for (boolean back : new boolean[]{false, true}) {
                    Promotion service = new Promotion();
                    Call call = open(scenario, service);
                    if (starting) call.onCamera(activity -> {
                        call.awake = true;
                        call.listener.changed();
                        activity.findViewById(R.id.camera_action).performClick();
                        call.listener.attached();
                        assertTrue(service.active);
                    });
                    leaveAndCheck(scenario, call, service, back, false);
                }
            }
        }
    }

    @Test public void backAndHeaderRespectThePictureInPictureGrantDuringSharing() throws IOException {
        boolean allowed = pictureInPictureAllowed();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            for (boolean back : new boolean[]{false, true}) {
                Promotion service = new Promotion();
                Call call = open(scenario, service);
                call.onCamera(call::shareFrom);
                leaveAndCheck(scenario, call, service, back, allowed);
            }
        }
    }

    private static void leaveAndCheck(ActivityScenario<MainActivity> scenario, Call call, Promotion service,
            boolean back, boolean expectPinned) throws IOException {
        call.onCamera(activity -> {
            assertAction(activity, R.id.camera_exit, expectPinned ? R.string.camera_pop_out : R.string.camera_close);
            assertEquals(expectPinned, activity.findViewById(R.id.camera_exit).getFilterTouchesWhenObscured());
        });
        if (back) shell("input keyevent KEYCODE_BACK");
        else call.onCamera(activity -> activity.findViewById(R.id.camera_exit).performClick());
        if (expectPinned) {
            awaitPinned(scenario, call);
            assertTrue(service.active);
            call.onCamera(Activity::finish);
        }
        awaitReturn(scenario, call);
        scenario.onActivity(activity -> {
            assertWebViewVisible(activity);
            assertFalse(call.pictureInPicture);
            assertFalse(call.visible.getAsBoolean());
            assertEquals(1, call.stops);
            assertFalse(service.active);
            assertFalse(call.ended);
        });
    }

    @Test public void surfaceLossBackTopResumedLossAndBackgroundNeverRestartVideo() throws IOException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call surface = open(scenario, null);
            surface.onCamera(activity -> {
                assertEquals(activity.getString(R.string.camera_private), text(activity, R.id.camera_status));
                surface.shareFrom(activity);
                surface.renderer.setVisibility(View.INVISIBLE);
            });
            await(scenario, activity -> !surface.visible.getAsBoolean());
            surface.onCamera(activity -> activity.getOnBackPressedDispatcher().onBackPressed());
            awaitReturn(scenario, surface);
            assertFalse(surface.ended);
            Call split = open(scenario, null);
            split.onCamera(activity -> {
                split.shareFrom(activity);
                activity.onTopResumedActivityChanged(false);
                assertFalse(split.visible.getAsBoolean());
            });
            awaitReturn(scenario, split);
            Call background = open(scenario, null);
            background.onCamera(background::shareFrom);
            shell("input keyevent KEYCODE_HOME");
            await(scenario, activity -> background.closed && !activity.cameraVisible());
            // Home moves the whole task away. Bring it back through the launcher
            // entry point instead of changing a single activity's test state.
            shell("am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n " +
                InstrumentationRegistry.getInstrumentation().getTargetContext().getPackageName() + "/.MainActivity");
            awaitReturn(scenario, background);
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
            restricted.onCamera(activity -> {
                assertTrue(activity.findViewById(R.id.camera_panel).getKeepScreenOn());
                assertEquals(0, service.requests);
                restricted.shareFrom(activity);
                assertEquals(1, service.requests);
                assertEquals(activity.getString(R.string.camera_screen_off_unavailable), text(activity, R.id.camera_info));
                assertTrue(activity.findViewById(R.id.camera_panel).getKeepScreenOn());
                activity.closeRealtimeCamera();
            });
            awaitReturn(scenario, restricted);
            service.available = true;
            Call sharing = open(scenario, service);
            sharing.onCamera(activity -> {
                sharing.shareFrom(activity);
                assertEquals(2, service.requests);
                assertTrue(service.active);
                assertFalse(activity.findViewById(R.id.camera_panel).getKeepScreenOn());
                activity.onTopResumedActivityChanged(false);
                assertFalse(sharing.visible.getAsBoolean());
                assertFalse(service.active);
            });
            awaitReturn(scenario, sharing);
            Call standby = open(scenario, service);
            standby.onCamera(activity -> {
                standby.shareFrom(activity);
                standby.listener.failed("realtime_camera_standby");
                assertFalse(service.active);
                assertFalse(standby.visible.getAsBoolean());
                assertEquals(1, standby.shares);
                activity.closeRealtimeCamera();
            });
            awaitReturn(scenario, standby);
            Call blocked = open(scenario, service);
            blocked.onCamera(activity -> {
                blocked.shareFrom(activity);
                assertTrue(service.active);
                activity.checkCameraControls();
                assertTrue(blocked.visible.getAsBoolean());
                service.available = false;
                activity.checkCameraControls();
                assertFalse(service.active);
                assertFalse(blocked.visible.getAsBoolean());
            });
            awaitReturn(scenario, blocked);
        }
    }

    @Test public void poppingOutKeepsTheSameShareAndDismissingItLeavesSedesVisible() throws Exception {
        requirePictureInPicture();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call call = popOut(scenario);
            // Navigate inside the existing WebView without needing a paired server.
            String page = "location.hash === '#while-sharing' && window.pipMarker === 1";
            checkPage(scenario, "history.pushState(history.state, '', '#while-sharing'); window.pipMarker = 1; " + page);
            // Finish only the pinned activity. The launcher-specific X is checked on device.
            call.onCamera(activity -> {
                call.assertPinned();
                activity.finish();
            });
            awaitReturn(scenario, call);
            call.assertVideoStopped();
            scenario.onActivity(NativeRealtimeCameraPanelTest::assertWebViewVisible);
            checkPage(scenario, page);
        }
    }

    private static void checkPage(ActivityScenario<MainActivity> scenario, String script) throws Exception {
        var result = new CompletableFuture<String>();
        scenario.onActivity(main -> main.getBridge().getWebView().evaluateJavascript(script, result::complete));
        assertEquals("true", result.get(5, TimeUnit.SECONDS));
    }

    @Test public void dismissingPictureInPictureOverSettingsLeavesSettingsVisible() throws IOException {
        requirePictureInPicture();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call call = popOut(scenario);
            String settings = openSettings();
            await(scenario, main -> !main.cameraVisible() && main.getLifecycle().getCurrentState() == Lifecycle.State.CREATED);
            call.onCamera(activity -> {
                call.assertPinned();
                activity.finish();
            });
            await(scenario, main -> call.closed && call.camera.isDestroyed());
            call.assertVideoStopped();
            awaitForeground(settings);
            scenario.onActivity(main -> assertFalse(main.cameraVisible()));
            shell("input keyevent KEYCODE_BACK");
        }
    }

    @Test public void standbyStopsThePinnedCameraAndKeepsTheVoiceCall() {
        requirePictureInPicture();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call call = popOut(scenario);
            call.onCamera(activity -> call.listener.failed("realtime_camera_standby"));
            awaitReturn(scenario, call);
            call.assertVideoStopped();
        }
    }

    private static Call popOut(ActivityScenario<MainActivity> scenario) {
        return popOut(scenario, null);
    }

    private static Call popOut(ActivityScenario<MainActivity> scenario, Promotion service) {
        Call call = open(scenario, service);
        call.onCamera(activity -> {
            assertAction(activity, R.id.camera_exit, R.string.camera_close);
            call.awake = true;
            call.listener.changed();
            activity.findViewById(R.id.camera_action).performClick();
            call.listener.attached();
            assertAction(activity, R.id.camera_exit, R.string.camera_close);
            call.listener.sharing();
            assertAction(activity, R.id.camera_exit, R.string.camera_pop_out);
            assertFalse(call.pictureInPicture);
            assertFalse(activity.isInPictureInPictureMode());
        });
        call.onCamera(activity -> assertTrue(activity.findViewById(R.id.camera_exit).performClick()));
        awaitPinned(scenario, call);
        return call;
    }

    private static void awaitPinned(ActivityScenario<MainActivity> scenario, Call call) {
        await(scenario, main -> main.cameraVisible() && call.camera.isInPictureInPictureMode() &&
            call.pictureInPicture && call.renderer.isShown() && call.renderer.getHolder().getSurface().isValid());
        scenario.onActivity(main -> {
            assertWebViewVisible(main);
            call.assertPinned();
        });
    }

    private static void assertAction(Activity activity, int id, int label) {
        View button = activity.findViewById(id);
        assertTrue(button.isShown() && button.isEnabled());
        assertEquals(activity.getString(label), button.getContentDescription());
        assertEquals(button.getContentDescription(), button.getTooltipText());
    }

    private static void assertWebViewVisible(MainActivity main) {
        assertTrue(main.cameraVisible());
        assertNull(main.findViewById(R.id.camera_panel));
        assertTrue(main.getBridge().getWebView().isShown());
        assertTrue(main.getBridge().getWebView().isFocusable());
    }

    @Test public void lockingStopsAnOrdinaryShareInPictureInPicture() throws IOException {
        requirePictureInPicture();
        requireScreenOff();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call call = popOut(scenario);
            sleepAndWake(scenario, call, () -> assertTrue(call.closed));
            awaitReturn(scenario, call);
            call.assertVideoStopped();
        }
    }

    @Test public void wakingPreservesTheSamePromotedShareInPictureInPicture() throws IOException {
        requirePictureInPicture();
        requireScreenOff();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Promotion service = new Promotion();
            Call call = popOut(scenario, service);
            NativeRealtimeCameraPanel panel = (NativeRealtimeCameraPanel) call.listener;
            sleepAndWake(scenario, call, () -> {
                assertTrue(service.active);
                assertTrue(panel.suspended());
                call.assertPinned();
            });
            await(scenario, main -> main.cameraVisible() && !panel.suspended() && panel.previewVisible());
            scenario.onActivity(main -> {
                assertWebViewVisible(main);
                call.assertPinned();
                assertTrue(service.active);
                assertEquals(1, service.requests);
                call.camera.finish();
            });
            awaitReturn(scenario, call);
            assertFalse(service.active);
            call.assertVideoStopped();
        }
    }

    private static void requireScreenOff() {
        Assume.assumeTrue("Use a disposable device without a screen PIN and -e sedesScreenOff true",
            "true".equals(InstrumentationRegistry.getArguments().getString("sedesScreenOff")));
    }

    @Test public void screenSleepPreservesOnlyTheSameExplicitShare() throws IOException {
        requireScreenOff();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Promotion service = new Promotion();
            Call preview = open(scenario, service);
            sleepAndWake(scenario, preview, () -> assertTrue(preview.closed));
            Call ordinary = open(scenario, null);
            ordinary.onCamera(ordinary::shareFrom);
            sleepAndWake(scenario, ordinary, () -> assertTrue(ordinary.closed));
            Call starting = open(scenario, service);
            starting.onCamera(activity -> {
                starting.awake = true;
                starting.listener.changed();
                activity.findViewById(R.id.camera_action).performClick();
                starting.listener.attached();
                assertTrue(service.active);
            });
            sleepAndWake(scenario, starting, () -> {
                assertTrue(starting.closed);
                assertFalse(service.active);
            });
            Call sharing = open(scenario, service);
            sharing.onCamera(sharing::shareFrom);
            NativeRealtimeCameraPanel panel = (NativeRealtimeCameraPanel) sharing.listener;
            sleepAndWake(scenario, sharing, () -> {
                assertTrue(service.active);
                assertTrue(panel.suspended());
                sharing.mute(true);
                assertTrue(sharing.visible.getAsBoolean());
            });
            await(scenario, activity -> !panel.suspended() && sharing.renderer.getHolder().getSurface().isValid());
            sharing.onCamera(activity -> {
                assertTrue(sharing.visible.getAsBoolean());
                assertTrue(sharing.muted);
                assertEquals(View.GONE, activity.findViewById(R.id.camera_info).getVisibility());
                assertEquals(1, sharing.previews);
                assertEquals(1, sharing.shares);
                activity.findViewById(R.id.camera_stop).performClick();
                assertFalse(service.active);
                assertFalse(sharing.visible.getAsBoolean());
                activity.closeRealtimeCamera();
            });
            awaitReturn(scenario, sharing);
            // Back still follows the PiP grant after the camera wakes.
            Call restored = open(scenario, service);
            restored.onCamera(restored::shareFrom);
            NativeRealtimeCameraPanel retained = (NativeRealtimeCameraPanel) restored.listener;
            sleepAndWake(scenario, restored, () -> assertTrue(retained.suspended()));
            await(scenario, activity -> !retained.suspended() && retained.previewVisible());
            leaveAndCheck(scenario, restored, service, true, pictureInPictureAllowed());
            Call lostPreview = open(scenario, service);
            lostPreview.onCamera(lostPreview::shareFrom);
            sleepAndWake(scenario, lostPreview, () -> lostPreview.renderer.setVisibility(View.INVISIBLE));
            awaitReturn(scenario, lostPreview);
            scenario.onActivity(activity -> {
                assertFalse(service.active);
                assertFalse(lostPreview.visible.getAsBoolean());
                assertEquals(1, lostPreview.shares);
            });
        }
    }

    private static void sleepAndWake(ActivityScenario<MainActivity> scenario, Call call, Runnable asleep) throws IOException {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        PowerManager power = instrumentation.getTargetContext().getSystemService(PowerManager.class);
        try {
            shell("input keyevent KEYCODE_SLEEP");
            await(scenario, 20_000, main -> !power.isInteractive() && !main.cameraVisible() &&
                !call.camera.getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.STARTED));
            instrumentation.runOnMainSync(asleep);
        } finally {
            shell("input keyevent KEYCODE_WAKEUP");
            shell("wm dismiss-keyguard");
        }
        await(scenario, 30_000, main -> call.closed ? call.camera.isDestroyed() && main.cameraVisible() :
            call.camera.cameraVisible() && main.cameraVisible() == call.pictureInPicture);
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
        await(scenario, main -> {
            for (Activity activity : ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)) {
                if (activity instanceof NativeRealtimeCameraActivity camera && camera.cameraVisible() && call.previews == 1) {
                    assertEquals(main.getTaskId(), camera.getTaskId());
                    assertFalse(main.cameraVisible());
                    assertFalse(camera.isInPictureInPictureMode());
                    call.camera = camera;
                    return true;
                }
            }
            return false;
        });
        return call;
    }

    private static void awaitReturn(ActivityScenario<MainActivity> scenario, Call call) {
        await(scenario, main -> call.closed && call.camera.isDestroyed() && main.cameraVisible());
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

    private static String text(Activity activity, int id) {
        return ((TextView) activity.findViewById(id)).getText().toString();
    }

    private static final class Call implements NativeRealtimeCameraSession {
        NativeRealtimeCameraActivity camera;
        boolean awake, muted, ended, closed, front, pictureInPicture;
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
        public void setPictureInPicture(boolean enabled) { pictureInPicture = enabled; }
        public void stop() {
            stops++;
            if (visible != null) assertFalse(visible.getAsBoolean());
        }
        void onCamera(Consumer<NativeRealtimeCameraActivity> action) {
            InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                assertFalse(camera.isDestroyed());
                action.accept(camera);
            });
        }
        void assertPinned() {
            assertTrue(camera.isInPictureInPictureMode());
            assertTrue(pictureInPicture);
            assertEquals(View.GONE, camera.findViewById(R.id.camera_header).getVisibility());
            assertEquals(View.GONE, camera.findViewById(R.id.camera_controls).getVisibility());
            assertTrue(visible.getAsBoolean());
            assertFalse(closed);
            assertFalse(ended);
            assertEquals(1, previews);
            assertEquals(1, shares);
            assertEquals(0, stops);
        }
        void assertVideoStopped() {
            assertTrue(closed);
            assertFalse(pictureInPicture);
            assertFalse(visible.getAsBoolean());
            assertFalse(ended);
            assertEquals(1, previews);
            assertEquals(1, shares);
            assertEquals(1, stops);
        }
        void shareFrom(NativeRealtimeCameraActivity activity) {
            awake = true;
            listener.changed();
            activity.findViewById(R.id.camera_action).performClick();
            listener.attached();
            listener.sharing();
            assertEquals(1, shares);
        }
    }
}
