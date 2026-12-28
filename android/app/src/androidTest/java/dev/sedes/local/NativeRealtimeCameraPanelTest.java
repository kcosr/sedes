package dev.sedes.local;

import static dev.sedes.local.CameraDeviceTestSupport.*;
import static org.junit.Assert.*;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.widget.TextView;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.Closeable;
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

    @Test public void oneShareStartsVideoAndFullScreenProvidesFlipMuteStopAndHangup() throws IOException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Call call = open(scenario, null);
            call.onCamera(activity -> {
                assertTrue(NativeRealtimeCameraActivity.blocksLinkLaunch());
                assertEquals(!lenses.rear(), call.front);
                assertEquals(activity.getString(R.string.camera_starting), text(activity, R.id.camera_status));
                assertAction(activity, R.id.camera_stop, R.string.camera_stop);
                assertFalse(activity.findViewById(R.id.camera_stop).getFilterTouchesWhenObscured());
                View panel = activity.findViewById(R.id.camera_panel);
                View stage = activity.findViewById(R.id.camera_stage);
                View controls = activity.findViewById(R.id.camera_controls);
                assertTrue(stage.getWidth() > 0 && stage.getHeight() > 0);
                if (panel.getWidth() > panel.getHeight()) {
                    assertTrue("Controls beside preview", controls.getLeft() >= stage.getRight() || stage.getLeft() >= controls.getRight());
                    assertTrue("Preview should use at least half the width", stage.getWidth() >= controls.getWidth());
                } else if (panel.getHeight() >= activity.getResources().getDisplayMetrics().density * 500)
                    assertTrue("Preview should use the space above the controls", stage.getHeight() > controls.getHeight());

                call.confirm();
                if (lenses.rear() && lenses.front()) {
                    BooleanSupplier previous = call.visible;
                    assertAction(activity, R.id.camera_flip, R.string.camera_front);
                    assertTrue(activity.findViewById(R.id.camera_flip).performClick());
                    assertFalse(previous.getAsBoolean());
                }
            });
            if (lenses.rear() && lenses.front()) {
                await(scenario, activity -> call.previews == 2);
                call.onCamera(activity -> {
                    assertTrue(call.front);
                    assertEquals(1, call.stops);
                    call.confirm();
                    assertAction(activity, R.id.camera_flip, R.string.camera_rear);
                });
            }
            call.onCamera(activity -> {
                assertAction(activity, R.id.camera_mute, R.string.camera_mute);
                activity.findViewById(R.id.camera_mute).performClick();
                assertTrue(call.muted);
                assertAction(activity, R.id.camera_mute, R.string.camera_unmute);
                assertTrue(call.visible.getAsBoolean());
                assertEquals(activity.getString(R.string.camera_sharing), text(activity, R.id.camera_status));
                assertTrue(activity.findViewById(R.id.camera_stop).performClick());
            });
            awaitReturn(scenario, call);
            assertFalse(call.ended);
            assertEquals(call.previews, call.stops);
            Call hangup = open(scenario, null);
            hangup.onCamera(activity -> {
                hangup.confirm();
                assertAction(activity, R.id.camera_hang_up, R.string.camera_hang_up);
                assertTrue(activity.findViewById(R.id.camera_hang_up).performClick());
            });
            awaitReturn(scenario, hangup);
            assertTrue(hangup.ended);
        }
    }

    @Test public void failureAndStopDuringAuthorizationLeaveAudioRunningAndIgnoreLateFrames() throws IOException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            for (boolean failed : new boolean[]{false, true}) {
                Call call = open(scenario, null);
                call.onCamera(activity -> {
                    if (failed) call.listener.failed("realtime_camera_unavailable");
                    else assertTrue(activity.findViewById(R.id.camera_stop).performClick());
                    assertFalse(call.visible.getAsBoolean());
                    call.listener.attached();
                    call.listener.sharing();
                });
                awaitReturn(scenario, call);
                call.assertVideoStopped();
            }
        }
    }

    @Test public void backAndCloseDismissOpeningAndUnconfirmedSharing() throws IOException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            for (boolean ready : new boolean[]{false, true}) {
                for (boolean back : new boolean[]{false, true}) {
                    Promotion service = new Promotion();
                    Call call = open(scenario, service, ready);
                    assertEquals(ready ? 1 : 0, call.shares);
                    if (ready) call.onCamera(activity -> {
                        call.listener.attached();
                        assertTrue(service.active);
                    });
                    leaveAndCheck(scenario, call, service, back, false);
                }
            }
        }
    }

    @Test public void backAndHeaderRespectThePictureInPictureGrantDuringSharing() throws IOException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            for (boolean allowed : new boolean[]{false, true}) {
                if (allowed && !pictureInPictureAllowed()) continue;
                try (Closeable ignored = allowed ? null : withoutPictureInPicture()) {
                    for (boolean back : new boolean[]{false, true}) {
                        Promotion service = new Promotion();
                        Call call = open(scenario, service);
                        call.onCamera(activity -> call.confirm());
                        leaveAndCheck(scenario, call, service, back, allowed);
                    }
                }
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
                surface.confirm();
                surface.renderer.setVisibility(View.INVISIBLE);
            });
            awaitReturn(scenario, surface);
            surface.assertVideoStopped();
            Call split = open(scenario, null);
            split.onCamera(activity -> {
                split.confirm();
                activity.onTopResumedActivityChanged(false);
                assertFalse(split.visible.getAsBoolean());
            });
            awaitReturn(scenario, split);
            Call background = open(scenario, null);
            background.onCamera(activity -> background.confirm());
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

    @Test public void screenOffRequiresPromotionAndConfirmedShareAndNeverSurvivesLeavingTheApp() throws IOException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Promotion service = new Promotion();
            service.available = false;
            Call restricted = open(scenario, service);
            restricted.onCamera(activity -> {
                assertTrue(activity.findViewById(R.id.camera_panel).getKeepScreenOn());
                restricted.confirm();
                assertEquals(1, service.requests);
                assertEquals(activity.getString(R.string.camera_screen_off_unavailable), text(activity, R.id.camera_info));
                assertTrue(activity.findViewById(R.id.camera_panel).getKeepScreenOn());
                activity.closeRealtimeCamera();
            });
            awaitReturn(scenario, restricted);
            service.available = true;
            Call sharing = open(scenario, service);
            sharing.onCamera(activity -> {
                sharing.confirm();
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
                standby.confirm();
                standby.listener.failed("realtime_camera_standby");
                assertFalse(service.active);
                assertFalse(standby.visible.getAsBoolean());
                assertEquals(1, standby.shares);
            });
            awaitReturn(scenario, standby);
            Call blocked = open(scenario, service);
            blocked.onCamera(activity -> {
                blocked.confirm();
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
            scenario.onActivity(main -> {
                // Repeating the handoff must neither replace the pinned task nor reopen a lens.
                main.openRealtimeCamera(call, null);
                Call duplicate = new Call(true);
                main.openRealtimeCamera(duplicate, null);
                assertTrue(duplicate.closed);
                assertEquals(0, duplicate.previews);
                call.assertPinned();
            });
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

    /** Exercise the real coordinator and camera Activity without opening a camera or an audio device. */
    private static final class StandbyCall implements NativeRealtimeCameraControl.Owner {
        final Handler main = new Handler(Looper.getMainLooper());
        final NativeRealtimeCameraControl control = new NativeRealtimeCameraControl(this,
            main::post, main::post, SystemClock::elapsedRealtime);
        NativeRealtimeCameraActivity camera;
        Consumer<Boolean> authorize;
        int senders, stops;
        boolean sharing;

        void heartbeat(boolean awake, long revision) {
            control.heartbeat(new NativeRealtimeCameraControl.Readiness(awake, revision),
                SystemClock.elapsedRealtime() + 60_000);
        }

        void open(MainActivity activity) {
            heartbeat(false, 0);
            activity.openRealtimeCamera(control.open((renderer, front, permitted, listener) -> {
                camera = (NativeRealtimeCameraActivity) renderer.getContext();
                listener.ready();
                return new NativeRealtimeCamera.Preview() {
                    public void share() {
                        assertTrue(permitted.getAsBoolean());
                        senders++;
                        listener.attached();
                        listener.sharing();
                    }
                    public void stop() { stops++; }
                };
            }), null);
        }

        public boolean current() { return true; }
        public void signal(NativeRealtimeCameraControl.Change change, Consumer<Boolean> result) {
            if (change.sharing()) {
                assertEquals(0, change.pauseRevision());
                assertNull("Repeated Share", authorize);
                authorize = result;
            } else result.accept(true);
        }
        public void sharing(boolean value, long at) { sharing = value; }
        public void mute(boolean muted) { fail("Unexpected mute"); }
        public void end() { fail("Stopping video must not hang up"); }
    }

    @Test public void standbyShareSurvivesWakeButNotANewerPauseOrLateAuthorization() {
        requirePictureInPicture();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            for (boolean pending : new boolean[]{false, true}) {
                StandbyCall call = new StandbyCall();
                await(scenario, 90_000, main -> main.cameraVisible() && main.getBridge().getWebView().getProgress() == 100);
                scenario.onActivity(call::open);
                await(scenario, main -> call.authorize != null);
                scenario.onActivity(main -> {
                    assertEquals(0, call.senders);
                    if (pending) call.heartbeat(false, 1);
                    call.authorize.accept(true);
                });
                if (!pending) {
                    await(scenario, main -> call.sharing && call.camera.isInPictureInPictureMode() && main.cameraVisible() &&
                        call.camera.getString(R.string.camera_sharing).equals(text(call.camera, R.id.camera_status)));
                    scenario.onActivity(main -> {
                        call.heartbeat(true, 0);
                        call.control.closePanelOnNavigation();
                        assertTrue(call.sharing);
                        assertEquals(0, call.stops);
                        call.heartbeat(false, 1);
                    });
                }
                await(scenario, main -> call.camera.isDestroyed() && main.cameraVisible() && !call.sharing);
                assertEquals(pending ? 0 : 1, call.senders);
                assertEquals(1, call.stops);
            }
        }
    }

    private static Call popOut(ActivityScenario<MainActivity> scenario) {
        return popOut(scenario, null);
    }

    private static Call popOut(ActivityScenario<MainActivity> scenario, Promotion service) {
        Call call = launch(scenario, service, true);
        call.onCamera(activity -> {
            assertTrue("The camera must enter PiP before capture", activity.isInPictureInPictureMode());
            assertFalse(NativeRealtimeCameraActivity.blocksLinkLaunch());
            assertNotEquals("The camera owns a separate task", call.callerTask, activity.getTaskId());
            assertFalse("An unconfirmed sender must not survive navigation", call.pictureInPicture);
            call.confirm();
        });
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
            Call preview = open(scenario, service, false);
            assertEquals(0, preview.shares);
            sleepAndWake(scenario, preview, () -> assertTrue(preview.closed));
            Call ordinary = open(scenario, null);
            ordinary.onCamera(activity -> ordinary.confirm());
            sleepAndWake(scenario, ordinary, () -> assertTrue(ordinary.closed));
            Call starting = open(scenario, service);
            starting.onCamera(activity -> {
                starting.listener.attached();
                assertTrue(service.active);
            });
            sleepAndWake(scenario, starting, () -> {
                assertTrue(starting.closed);
                assertFalse(service.active);
            });
            Call sharing = open(scenario, service);
            sharing.onCamera(activity -> sharing.confirm());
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
            });
            awaitReturn(scenario, sharing);
            // Back still follows the PiP grant after the camera wakes.
            Call restored = open(scenario, service);
            restored.onCamera(activity -> restored.confirm());
            NativeRealtimeCameraPanel retained = (NativeRealtimeCameraPanel) restored.listener;
            sleepAndWake(scenario, restored, () -> assertTrue(retained.suspended()));
            await(scenario, activity -> !retained.suspended() && retained.previewVisible());
            leaveAndCheck(scenario, restored, service, true, pictureInPictureAllowed());
            Call lostPreview = open(scenario, service);
            lostPreview.onCamera(activity -> lostPreview.confirm());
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

    private static Call open(ActivityScenario<MainActivity> scenario, Promotion service) throws IOException {
        return open(scenario, service, true);
    }

    private static Call open(ActivityScenario<MainActivity> scenario, Promotion service, boolean ready) throws IOException {
        // Exercise full-screen controls even on devices that launch the camera directly into PiP.
        try (Closeable ignored = withoutPictureInPicture()) {
            Call call = launch(scenario, service, ready);
            call.onCamera(activity -> assertFalse(activity.isInPictureInPictureMode()));
            return call;
        }
    }

    private static Call launch(ActivityScenario<MainActivity> scenario, Promotion service, boolean ready) {
        Call call = new Call(ready);
        // Main-frame navigation dismisses the panel. Wait for the initial
        // WebView load separately from the native camera lifecycle checks.
        await(scenario, 90_000, activity -> activity.cameraVisible() && activity.getBridge().getWebView().getProgress() == 100);
        scenario.onActivity(activity -> {
            call.callerTask = activity.getTaskId();
            activity.openRealtimeCamera(call, service);
        });
        // Android can launch a pinned activity in PAUSED, so use the actual preview's host.
        await(scenario, main -> call.previews == 1 && call.camera.cameraVisible() && call.renderer.isShown() &&
            call.renderer.getHolder().getSurface().isValid());
        assertEquals(ready ? 1 : 0, call.shares);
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
        final boolean ready;
        boolean muted, ended, closed, front, pictureInPicture;
        int previews, shares, stops, callerTask;
        Listener listener;
        BooleanSupplier visible;
        SurfaceViewRenderer renderer;

        Call(boolean ready) { this.ready = ready; }

        public boolean valid() { return !closed; }
        public boolean muted() { return muted; }
        public void listen(Listener listener) { this.listener = listener; }
        public void mute(boolean muted) { this.muted = muted; listener.changed(); }
        public void end() { ended = true; }
        public void close() { closed = true; }
        public void preview(SurfaceViewRenderer renderer, boolean front, BooleanSupplier visible) {
            camera = (NativeRealtimeCameraActivity) renderer.getContext();
            this.renderer = renderer;
            this.front = front;
            this.visible = visible;
            assertTrue(visible.getAsBoolean());
            previews++;
            if (ready) listener.ready();
        }
        public void share() {
            assertTrue(visible.getAsBoolean());
            assertEquals("One authorization per opened lens", previews, ++shares);
        }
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
        void confirm() {
            assertEquals(previews, shares);
            listener.attached();
            listener.sharing();
            assertTrue(visible.getAsBoolean());
        }
    }
}
