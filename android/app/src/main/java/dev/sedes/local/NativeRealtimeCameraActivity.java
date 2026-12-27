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
import android.os.SystemClock;
import android.view.WindowManager;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import java.lang.ref.WeakReference;
import java.util.UUID;

/** Only the camera goes into PiP. Android reveals the existing task underneath, and
 * finishing this activity never launches or navigates the WebView. */
public final class NativeRealtimeCameraActivity extends AppCompatActivity {
    // Main-thread, single-use transfer. An intent or a restored task cannot reopen a lens.
    private record Launch(Object owner, NativeRealtimeCameraSession session,
            NativeRealtimeCameraSession.ScreenOff screenOff, String token) implements Runnable {
        public void run() {
            if (pending == this) {
                pending = null;
                main.removeCallbacks(this);
                session.close();
            }
        }
    }
    private static Launch pending;
    private static WeakReference<NativeRealtimeCameraActivity> current = new WeakReference<>(null);
    private static final Handler main = new Handler(Looper.getMainLooper());

    static void open(android.app.Activity from, Object owner, NativeRealtimeCameraSession session,
            NativeRealtimeCameraSession.ScreenOff screenOff) {
        if (pending != null || current.get() != null) { session.close(); return; }
        Launch launch = new Launch(owner, session, screenOff, UUID.randomUUID().toString());
        pending = launch;
        main.postDelayed(launch, 5_000);
        try {
            from.startActivity(new Intent(from, NativeRealtimeCameraActivity.class).putExtra("camera", launch.token()));
        } catch (RuntimeException failure) {
            launch.run();
            throw failure;
        }
    }

    static void closeForOwner(Object owner, boolean keepFloating) {
        if (pending != null && pending.owner() == owner) pending.run();
        NativeRealtimeCameraActivity active = current.get();
        if (active != null && active.launch.owner() == owner && !(keepFloating && active.mode == Mode.FLOATING))
            active.closeRealtimeCamera();
    }

    static boolean canPromoteCamera(NativeVoiceRuntimeService service) {
        NativeRealtimeCameraActivity active = current.get();
        return active != null && active.launch.screenOff() == service && active.launch.session().valid()
            && active.mode == Mode.FULL && active.cameraVisible() && active.cameraGranted();
    }

    private enum Mode { FULL, ENTERING, FLOATING, EXPANDING }
    private Launch launch;
    private NativeRealtimeCameraPanel camera;
    private NativeCameraPipActions actions;
    private Mode mode = Mode.FULL;
    private boolean started, resumed, topResumed, focused, previewRequested;
    private final Runnable transitionTimeout = this::closeRealtimeCamera;
    private final NativeCameraPermission cameraPermission = new NativeCameraPermission();
    private final Runnable cameraTimeout = this::closeRealtimeCamera;
    private final Runnable cameraWakeTimeout = () -> {
        // A second lock can beat its display broadcast to the timeout.
        if (camera != null && camera.suspended() && !resumeCameraPreview()) closeRealtimeCamera();
    };
    private ActivityResultLauncher<String> requestCamera;
    private boolean displayReceiverRegistered;
    private final BroadcastReceiver displayReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            String action = intent.getAction();
            if (NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED.equals(action) ||
                    NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED.equals(action)) {
                checkCameraControls();
            } else if (Intent.ACTION_SCREEN_OFF.equals(action)) {
                if (!retainScreenOffCamera()) closeRealtimeCamera();
            } else checkCameraVisibility();
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (pending == null || !pending.token().equals(getIntent().getStringExtra("camera"))) { finish(); return; }
        launch = pending;
        pending = null;
        main.removeCallbacks(launch);
        if (state != null || !launch.session().valid() || !unlocked()) { closeRealtimeCamera(); return; }
        current = new WeakReference<>(this);
        try {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
            IntentFilter display = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            display.addAction(Intent.ACTION_SCREEN_ON);
            display.addAction(Intent.ACTION_USER_PRESENT);
            if (launch.screenOff() != null) {
                display.addAction(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED);
                display.addAction(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED);
            }
            ContextCompat.registerReceiver(this, displayReceiver, display, ContextCompat.RECEIVER_NOT_EXPORTED);
            displayReceiverRegistered = true;
            camera = new NativeRealtimeCameraPanel(this, launch.session(), launch.screenOff());
            camera.show();
            // Wait for this window to have focus before asking for access.
            if (camera != null) main.postDelayed(cameraTimeout, 5_000);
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

    boolean supportsPopOut() {
        if (!getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false;
        try {
            AppOpsManager ops = getSystemService(AppOpsManager.class);
            return ops != null && ops.checkOpNoThrow(AppOpsManager.OPSTR_PICTURE_IN_PICTURE,
                getApplicationInfo().uid, getPackageName()) == AppOpsManager.MODE_ALLOWED;
        } catch (SecurityException denied) {
            return false;
        }
    }

    // Only Back and the header button minimize a share. All lifecycle, notification
    // and PiP close paths go straight to teardown.
    void leaveFullScreen() {
        if (mode != Mode.FULL || camera == null) return;
        if (!camera.canPopOut() || camera.suspended() || !camera.previewVisible() ||
                !cameraVisible() || !cameraGranted() || !supportsPopOut()) {
            closeRealtimeCamera();
            return;
        }
        mode = Mode.ENTERING;
        main.postDelayed(transitionTimeout, 3_000);
        try {
            actions = new NativeCameraPipActions(this, launch.session());
            if (enterPictureInPictureMode(actions.params(camera.previewBounds()))) return;
        } catch (RuntimeException unavailable) {
            // Device policy and the user's PiP grant can change while the panel is open.
        }
        if (mode == Mode.ENTERING) closeRealtimeCamera();
    }

    @Override public void onPictureInPictureModeChanged(boolean floating, Configuration configuration) {
        super.onPictureInPictureModeChanged(floating, configuration);
        if (camera == null) return;
        if (floating) {
            if (actions == null || !camera.canPopOut()) { closeRealtimeCamera(); return; }
            mode = Mode.FLOATING;
            launch.session().setPictureInPicture(true);
            actions.refreshMute(); // A notification may have changed mute during entry.
            camera.setCompact(true);
        } else if (mode == Mode.FLOATING) {
            // An exit can be expansion or dismissal. Never expose the full panel
            // unless Android actually resumes and focuses this same window.
            mode = Mode.EXPANDING;
            main.removeCallbacks(transitionTimeout);
            main.postDelayed(transitionTimeout, 3_000);
        }
        checkCameraVisibility();
    }

    private void fullScreen() {
        main.removeCallbacks(transitionTimeout);
        mode = Mode.FULL;
        launch.session().setPictureInPicture(false);
        if (actions != null) actions.close();
        actions = null;
        camera.setCompact(false);
    }

    void cameraChanged() {
        if (mode == Mode.FULL || camera == null) return;
        if (!camera.canPopOut()) { closeRealtimeCamera(); return; }
        if (mode == Mode.FLOATING && actions != null) actions.refreshMute();
    }

    boolean retainCameraSurface() {
        if (retainScreenOffCamera()) return true;
        // SurfaceView may briefly replace the display surface during a resize.
        // Bound this independently of the camera lease, including on dismissal.
        if (mode == Mode.FULL || !cameraVisible() || !camera.canPopOut()) return false;
        if (!main.hasCallbacks(transitionTimeout)) main.postDelayed(transitionTimeout, 3_000);
        return true;
    }

    private boolean unlocked() {
        return !isFinishing() && !isDestroyed() && getSystemService(PowerManager.class).isInteractive()
            && !getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    boolean cameraVisible() { return started && unlocked() && (mode != Mode.FULL || (resumed && topResumed && focused)); }
    boolean cameraGranted() { return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED; }

    void requestCameraPreview() {
        if (camera == null || !cameraVisible()) { closeRealtimeCamera(); return; }
        if (cameraGranted()) { camera.preview(); return; }
        String key = cameraPermission.request(SystemClock.elapsedRealtime());
        if (key == null) { closeRealtimeCamera(); return; }
        main.postDelayed(cameraTimeout, NativeCameraPermission.TIMEOUT_MS);
        try {
            requestCamera = getActivityResultRegistry().register(key, new ActivityResultContracts.RequestPermission(),
                granted -> cameraPermissionResult(key, granted));
            requestCamera.launch(Manifest.permission.CAMERA);
        } catch (RuntimeException denied) { cameraPermissionResult(key, false); }
    }

    private void cameraPermissionResult(String key, boolean granted) {
        if (!cameraPermission.answer(key, granted)) return;
        releaseCameraLauncher();
        checkCameraVisibility();
    }

    private void releaseCameraLauncher() {
        if (requestCamera != null) requestCamera.unregister();
        requestCamera = null;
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
        if (!previewRequested) {
            if (cameraVisible()) {
                main.removeCallbacks(cameraTimeout);
                previewRequested = true;
                requestCameraPreview();
            }
            return;
        }
        if (mode != Mode.FULL) {
            if (!unlocked() || !camera.canPopOut() || !cameraGranted()) { closeRealtimeCamera(); return; }
            if (started && camera.previewVisible()) {
                if (mode == Mode.FLOATING) main.removeCallbacks(transitionTimeout);
                if (mode == Mode.EXPANDING && resumed && topResumed && focused) fullScreen();
            }
            return;
        }
        NativeCameraPermission.Decision decision = cameraPermission.check(
            SystemClock.elapsedRealtime(), unlocked(), resumed, topResumed, focused);
        switch (decision) {
            case WAIT -> { }
            case CLOSE -> closeRealtimeCamera();
            case PREVIEW, DENIED -> {
                main.removeCallbacks(cameraTimeout);
                if (decision == NativeCameraPermission.Decision.PREVIEW && cameraGranted()) camera.preview();
                else camera.denied(shouldShowRequestPermissionRationale(Manifest.permission.CAMERA));
            }
        }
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
        owner.session().setPictureInPicture(false);
        camera = null;
        if (panel != null) panel.dismiss();
        else owner.session().close();
        if (actions != null) actions.close();
        actions = null;
        cameraPermission.cancel();
        releaseCameraLauncher();
        main.removeCallbacks(cameraTimeout);
        main.removeCallbacks(cameraWakeTimeout);
        main.removeCallbacks(transitionTimeout);
        if (displayReceiverRegistered) {
            displayReceiverRegistered = false;
            unregisterReceiver(displayReceiver);
        }
    }
}
