package dev.sedes.local;

import android.Manifest;
import android.app.AppOpsManager;
import android.app.KeyguardManager;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.view.WindowManager;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import dev.sedes.local.NativeCameraLaunchActivity.Launch;
import java.lang.ref.WeakReference;

/** Only the camera goes into PiP. Android reveals the existing task underneath, and
 * finishing this activity never launches or navigates the WebView. */
public final class NativeRealtimeCameraActivity extends AppCompatActivity {
    private static WeakReference<NativeRealtimeCameraActivity> current = new WeakReference<>(null);
    private static final Handler main = new Handler(Looper.getMainLooper());

    static void open(android.app.Activity from, Object owner, NativeRealtimeCameraSession session,
            NativeRealtimeCameraSession.ScreenOff screenOff) {
        NativeRealtimeCameraActivity active = current.get();
        if (active != null) {
            if (active.launch.session != session) session.close();
            return;
        }
        NativeCameraLaunchActivity.open(from, owner, session, screenOff);
    }

    static void closeForOwner(Object owner, boolean keepFloating) {
        NativeCameraLaunchActivity.closeForOwner(owner);
        NativeRealtimeCameraActivity active = current.get();
        if (active == null || active.launch.owner != owner) return;
        if (keepFloating && active.mode == Mode.FLOATING && active.camera.canPopOut()) return;
        active.closeRealtimeCamera();
    }

    static boolean canPromoteCamera(NativeVoiceRuntimeService service) {
        NativeRealtimeCameraActivity active = current.get();
        return active != null && active.launch.screenOff == service && active.launch.session.valid()
            && active.canStartCamera() && active.camera != null && active.camera.previewVisible();
    }

    private enum Mode { FULL, ENTERING, FLOATING, EXPANDING }
    private Launch launch;
    private NativeRealtimeCameraPanel camera;
    private NativeCameraPipActions actions;
    private Mode mode = Mode.FULL;
    private boolean started, resumed, topResumed, focused, previewRequested, directPending, autoPopOut;
    private final Runnable transitionTimeout = this::closeRealtimeCamera;
    private final Runnable cameraTimeout = this::closeRealtimeCamera;
    private final Runnable cameraWakeTimeout = () -> {
        // A second lock can beat its display broadcast to the timeout.
        if (camera != null && camera.suspended() && !resumeCameraPreview()) closeRealtimeCamera();
    };
    private boolean displayReceiverRegistered, notificationsRegistered;
    private final BroadcastReceiver displayReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            String action = intent.getAction();
            if (Intent.ACTION_SCREEN_OFF.equals(action)) {
                if (!retainScreenOffCamera()) closeRealtimeCamera();
            } else checkCameraVisibility();
        }
    };

    private final BroadcastReceiver notifications = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { checkCameraControls(); }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null || (launch = NativeCameraLaunchActivity.take(getIntent(), true)) == null) { finish(); return; }
        if (!unlocked() || !cameraGranted()) { closeRealtimeCamera(); return; }
        current = new WeakReference<>(this);
        try {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
            IntentFilter display = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            display.addAction(Intent.ACTION_SCREEN_ON);
            display.addAction(Intent.ACTION_USER_PRESENT);
            // Protected system broadcasts only. System UI can send USER_PRESENT under its own UID.
            registerReceiver(displayReceiver, display);
            displayReceiverRegistered = true;
            if (launch.screenOff != null) {
                IntentFilter controls = new IntentFilter(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED);
                controls.addAction(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED);
                ContextCompat.registerReceiver(this, notifications, controls, ContextCompat.RECEIVER_NOT_EXPORTED);
                notificationsRegistered = true;
            }
            directPending = launch.direct;
            autoPopOut = launch.popOut;
            camera = new NativeRealtimeCameraPanel(this, launch.session, launch.screenOff);
            camera.setCompact(directPending);
            main.postDelayed(cameraTimeout, 5_000);
            camera.show();
            if (directPending) getWindow().getDecorView().post(this::checkCameraVisibility);
        } catch (RuntimeException unavailable) {
            closeRealtimeCamera();
        }
    }

    @Override protected void onStart() {
        super.onStart();
        started = true;
        checkCameraVisibility();
    }
    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        checkCameraVisibility();
    }
    @Override public void onTopResumedActivityChanged(boolean top) {
        super.onTopResumedActivityChanged(top);
        topResumed = top;
        checkCameraVisibility();
    }
    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        focused = hasFocus;
        checkCameraVisibility();
    }
    @Override protected void onPause() {
        resumed = false;
        checkCameraVisibility();
        super.onPause();
    }
    @Override protected void onUserLeaveHint() {
        if (mode == Mode.FULL && camera != null && camera.canShareAsleep()) closeRealtimeCamera();
        super.onUserLeaveHint();
    }
    @Override protected void onStop() {
        started = false;
        // A visible PiP window is paused. Stopping it is a dismissal unless the
        // same confirmed share has explicit permission to continue during sleep.
        if (!retainScreenOffCamera()) closeRealtimeCamera();
        super.onStop();
    }
    @Override protected void onDestroy() { releaseCamera(); super.onDestroy(); }

    boolean supportsPopOut() { return supportsPopOut(this); }

    static boolean supportsPopOut(Context context) {
        if (!context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false;
        try {
            AppOpsManager ops = context.getSystemService(AppOpsManager.class);
            return ops != null && ops.checkOpNoThrow(AppOpsManager.OPSTR_PICTURE_IN_PICTURE,
                context.getApplicationInfo().uid, context.getPackageName()) == AppOpsManager.MODE_ALLOWED;
        } catch (SecurityException denied) {
            return false;
        }
    }

    void leaveFullScreen() {
        if (mode == Mode.FULL && camera != null && !popOut()) closeRealtimeCamera();
    }

    private boolean popOut() {
        if (!camera.canPopOut() || camera.suspended() || !camera.previewVisible() ||
                !canStartCamera() || !supportsPopOut()) return false;
        mode = Mode.ENTERING;
        main.postDelayed(transitionTimeout, 3_000);
        try {
            actions = new NativeCameraPipActions(this, launch.session);
            if (enterPictureInPictureMode(actions.params(camera.previewBounds()))) return true;
        } catch (RuntimeException unavailable) {
            // Device policy and the user's PiP grant can change while the panel is open.
        }
        if (mode == Mode.ENTERING && camera != null) fullScreen();
        return false;
    }

    @Override public void onPictureInPictureModeChanged(boolean floating, Configuration configuration) {
        super.onPictureInPictureModeChanged(floating, configuration);
        if (camera == null) return;
        if (floating) {
            floating();
        } else if (mode == Mode.FLOATING) {
            // An exit can be expansion or dismissal. Never expose the full panel
            // unless Android actually resumes and focuses this same window.
            mode = Mode.EXPANDING;
            main.removeCallbacks(transitionTimeout);
            main.postDelayed(transitionTimeout, 3_000);
        }
        checkCameraVisibility();
    }

    private void floating() {
        if (mode == Mode.FLOATING) return;
        directPending = autoPopOut = false;
        mode = Mode.FLOATING;
        try {
            if (actions == null) {
                actions = new NativeCameraPipActions(this, launch.session);
                setPictureInPictureParams(actions.params(null));
            }
        } catch (RuntimeException unavailable) {
            closeRealtimeCamera();
            return;
        }
        camera.setCompact(true);
        cameraChanged();
    }

    private void fullScreen() {
        main.removeCallbacks(transitionTimeout);
        mode = Mode.FULL;
        launch.session.setPictureInPicture(false);
        if (actions != null) actions.close();
        actions = null;
        camera.setCompact(false);
    }

    void cameraChanged() {
        if (camera == null) return;
        if (mode == Mode.FLOATING) {
            // A direct launch starts in PiP before there is an authorized sender.
            if (camera.canPopOut()) launch.session.setPictureInPicture(true);
            actions.refreshMute();
        } else if (mode == Mode.FULL && autoPopOut && camera.canPopOut()) {
            // Older devices and hosts that ignored makeLaunchIntoPip can still minimize.
            autoPopOut = false;
            popOut(); // A denied automatic transition leaves full-screen controls available.
        }
    }

    boolean retainCameraSurface() {
        if (retainScreenOffCamera()) return true;
        // SurfaceView may replace the display surface during a PiP transition.
        // This window is bounded even if the preview is still starting.
        if (mode == Mode.FULL || !cameraVisible() || !cameraGranted() || !launch.session.valid()) return false;
        if (!main.hasCallbacks(transitionTimeout)) main.postDelayed(transitionTimeout, 3_000);
        return true;
    }

    private boolean unlocked() {
        return !isFinishing() && !isDestroyed() && NativeVoiceControls.unlocked(this);
    }

    boolean cameraVisible() { return started && unlocked() && (mode != Mode.FULL || (resumed && topResumed && focused)); }
    boolean cameraGranted() { return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED; }
    boolean canStartCamera() {
        return cameraVisible() && cameraGranted() && (mode == Mode.FULL || mode == Mode.FLOATING && isInPictureInPictureMode());
    }

    void checkCameraControls() {
        if (camera != null && camera.lostScreenOffControls()) closeRealtimeCamera();
    }

    enum CameraDisplay {
        FOREGROUND, SUSPEND, RESTORE, STOP;

        static CameraDisplay check(boolean interactive, boolean keyguardLocked, boolean suspended, boolean wakePending) {
            // Keyguard can take focus before the display goes to sleep.
            // A second lock cannot renew a share that never returned to Sedes.
            if (!interactive || keyguardLocked) return wakePending ? STOP : SUSPEND;
            return suspended ? RESTORE : FOREGROUND;
        }
    }

    // Focus, pause and SurfaceView teardown can all precede the screen-off
    // broadcast. Only a confirmed, foreground-service-backed share can survive.
    boolean retainScreenOffCamera() {
        if (camera == null || !camera.canShareAsleep() || !cameraGranted() || isFinishing() || isDestroyed()) return false;
        boolean wakePending = main.hasCallbacks(cameraWakeTimeout);
        CameraDisplay display = CameraDisplay.check(getSystemService(PowerManager.class).isInteractive(),
            getSystemService(KeyguardManager.class).isKeyguardLocked(), camera.suspended(), wakePending);
        if (display == CameraDisplay.SUSPEND) {
            if (camera.lostScreenOffControls()) return false;
            camera.suspendPreview(true);
            return true;
        }
        if (display != CameraDisplay.RESTORE || resumeCameraPreview()) return false;
        // Unlock can precede resume, window focus or the new display surface.
        // Stop if Android returns to a different app or a blank camera panel.
        if (!wakePending) main.postDelayed(cameraWakeTimeout, 2_000);
        return true;
    }

    private boolean resumeCameraPreview() {
        if (!cameraVisible() || !cameraGranted() || !camera.previewVisible()) return false;
        main.removeCallbacks(cameraWakeTimeout);
        camera.suspendPreview(false);
        return true;
    }

    void checkCameraVisibility() {
        if (camera == null || retainScreenOffCamera()) return;
        if (!unlocked() || !cameraGranted() || !launch.session.valid()) { closeRealtimeCamera(); return; }
        // A direct PiP Activity may start paused. The initial mode flag can turn
        // true between onCreate and the first draw, without any focused window.
        if (directPending) {
            if (isInPictureInPictureMode()) {
                floating();
                if (camera == null) return;
            } else if (cameraVisible()) {
                directPending = false;
                camera.setCompact(false);
            } else return;
        }
        if (mode == Mode.EXPANDING && started && resumed && topResumed && focused &&
                (!previewRequested || camera.previewVisible())) fullScreen();
        if (!previewRequested) {
            if (canStartCamera()) {
                previewRequested = true;
                main.removeCallbacks(cameraTimeout);
                camera.preview();
            }
            return;
        }
        if (!cameraVisible()) { closeRealtimeCamera(); return; }
        if (mode == Mode.FLOATING && camera.previewVisible()) main.removeCallbacks(transitionTimeout);
        if (canStartCamera()) camera.resumeStart();
    }

    void closeRealtimeCamera() {
        releaseCamera();
        if (!isFinishing()) finish();
    }

    private void releaseCamera() {
        if (launch == null) return;
        if (current.get() == this) current.clear();
        Launch owner = launch;
        launch = null;
        NativeRealtimeCameraPanel panel = camera;
        owner.session.setPictureInPicture(false);
        camera = null;
        if (panel != null) panel.dismiss();
        else owner.session.close();
        if (actions != null) actions.close();
        actions = null;
        main.removeCallbacks(cameraTimeout);
        main.removeCallbacks(cameraWakeTimeout);
        main.removeCallbacks(transitionTimeout);
        if (notificationsRegistered) {
            notificationsRegistered = false;
            unregisterReceiver(notifications);
        }
        if (displayReceiverRegistered) {
            displayReceiverRegistered = false;
            unregisterReceiver(displayReceiver);
        }
    }
}
