package dev.sedes.local;

import android.Manifest;
import android.app.AppOpsManager;
import android.app.KeyguardManager;
import android.app.NotificationManager;
import android.graphics.Rect;
import android.graphics.drawable.ColorDrawable;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.widget.Toast;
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
    // Single-use transfer. An intent or an Android task restore cannot authorize a camera.
    private record Launch(Object owner, NativeRealtimeCameraSession session,
            NativeRealtimeCameraSession.ScreenOff screenOff, String token, long deadline) implements Runnable {
        @Override public void run() {
            if (pending != this) return;
            pending = null;
            main.removeCallbacks(this);
            session.close();
        }
    }
    private static Launch pending;
    private static WeakReference<NativeRealtimeCameraActivity> current = new WeakReference<>(null);
    private static final Handler main = new Handler(Looper.getMainLooper());

    static void open(android.app.Activity from, Object owner, NativeRealtimeCameraSession session,
            NativeRealtimeCameraSession.ScreenOff screenOff) {
        NativeRealtimeCameraActivity active = current.get();
        if (active != null) {
            if (active.launch.session != session) session.close();
            return;
        }
        if (pending != null) {
            if (pending.session != session) session.close();
            return;
        }
        Launch next = new Launch(owner, session, screenOff, UUID.randomUUID().toString(), SystemClock.elapsedRealtime() + 5_000);
        pending = next;
        main.postDelayed(next, 5_000);
        try {
            from.startActivity(new Intent(from, NativeRealtimeCameraActivity.class).setIdentifier(next.token)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS | Intent.FLAG_ACTIVITY_NO_ANIMATION));
        } catch (RuntimeException failure) {
            next.run();
            throw failure;
        }
    }

    static void closeForOwner(Object owner, boolean keepFloating) {
        if (pending != null && pending.owner == owner) pending.run();
        NativeRealtimeCameraActivity active = current.get();
        if (active == null || active.launch.owner != owner) return;
        if (keepFloating && active.mode == Mode.FLOATING && active.camera != null && active.camera.canPopOut()) return;
        active.closeRealtimeCamera();
    }

    /** Main thread. The camera can pause for permission or a PiP transition before it is safe to leave. */
    static boolean blocksLinkLaunch() {
        NativeRealtimeCameraActivity active = current.get();
        return pending != null || active != null && active.mode != Mode.FLOATING;
    }

    static boolean canPromoteCamera(NativeVoiceRuntimeService service) {
        NativeRealtimeCameraActivity active = current.get();
        return active != null && active.launch.screenOff == service && active.launch.session.valid()
            && active.canStartCamera() && active.camera != null && active.camera.previewVisible();
    }

    private enum Mode { OPENING, FULL, ENTERING, FLOATING, EXPANDING }
    private Launch launch;
    private NativeRealtimeCameraPanel camera;
    private NativeCameraPipActions actions;
    private Mode mode = Mode.OPENING;
    private final NativeCameraPermission permission = new NativeCameraPermission();
    private ActivityResultLauncher<String> requestCamera;
    private boolean started, resumed, topResumed, focused, previewRequested;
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

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // A new launch can race the previous singleTask instance's teardown.
        if (pending != null && pending.token.equals(intent.getIdentifier())) pending.run();
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (pending == null || !pending.token.equals(getIntent().getIdentifier())) { finish(); return; }
        getIntent().setIdentifier(null);
        launch = pending;
        pending = null;
        main.removeCallbacks(launch);
        if (state != null || (getIntent().getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0 ||
                SystemClock.elapsedRealtime() >= launch.deadline || !launch.session.valid() || !unlocked()) {
            closeRealtimeCamera();
            return;
        }
        current = new WeakReference<>(this);
        try {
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
            // Keep the window transparent until Android commits the PiP transition.
            camera = new NativeRealtimeCameraPanel(this, launch.session, launch.screenOff);
            findViewById(R.id.camera_panel).setVisibility(View.INVISIBLE);
            camera.show();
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
        // An opaque camera permission prompt can temporarily stop us.
        if ((requestCamera == null || !unlocked()) && !retainScreenOffCamera()) closeRealtimeCamera();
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

    void leaveFullScreen() {
        if (mode == Mode.OPENING || (mode == Mode.ENTERING && !previewRequested)) {
            closeRealtimeCamera();
        } else if (mode == Mode.FULL && camera != null && (!camera.canPopOut() || camera.suspended() ||
                !camera.previewVisible() || !canStartCamera() || !supportsPopOut() || !enterTile(camera.previewBounds()))) {
            closeRealtimeCamera();
        }
    }

    private boolean enterTile(Rect source) {
        // Pin this task, so Expand returns to the existing camera controls.
        mode = Mode.ENTERING;
        main.postDelayed(transitionTimeout, 3_000);
        try {
            actions = new NativeCameraPipActions(this, launch.session);
            if (enterPictureInPictureMode(actions.params(source))) return true;
        } catch (RuntimeException unavailable) {
            // Device policy and the user's PiP grant can change while the panel is open.
        }
        if (mode == Mode.ENTERING && camera != null) fullScreen();
        return mode == Mode.FLOATING;
    }

    @Override public void onPictureInPictureModeChanged(boolean floating, Configuration configuration) {
        super.onPictureInPictureModeChanged(floating, configuration);
        if (camera == null) return;
        if (floating && mode == Mode.ENTERING) {
            mode = Mode.FLOATING;
            camera.setCompact(true);
            cameraChanged();
        } else if (!floating && mode == Mode.FLOATING) {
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
        launch.session.setPictureInPicture(false);
        if (actions != null) actions.close();
        actions = null;
        camera.setCompact(false);
    }

    void cameraChanged() {
        if (camera == null) return;
        if (mode == Mode.FLOATING) {
            // Navigation can retain only a confirmed sender.
            if (camera.canPopOut()) launch.session.setPictureInPicture(true);
            actions.refreshMute();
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

    boolean cameraVisible() {
        return started && unlocked() && switch (mode) {
            case OPENING, FULL -> resumed && topResumed && focused;
            case ENTERING, FLOATING, EXPANDING -> true;
        };
    }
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

    private boolean permissionGranted() {
        if (requestCamera == null) {
            if (cameraGranted()) return true;
            String key = permission.request(SystemClock.elapsedRealtime());
            main.removeCallbacks(cameraTimeout);
            main.postDelayed(cameraTimeout, NativeCameraPermission.TIMEOUT_MS);
            try {
                requestCamera = getActivityResultRegistry().register(key, new ActivityResultContracts.RequestPermission(),
                    allowed -> { if (permission.answer(key, allowed)) checkCameraVisibility(); });
                requestCamera.launch(Manifest.permission.CAMERA);
            } catch (RuntimeException unavailable) { deny(); }
            return false;
        }
        switch (permission.check(SystemClock.elapsedRealtime(), unlocked(), resumed, topResumed, focused)) {
            case WAIT -> { return false; }
            case CLOSE -> { closeRealtimeCamera(); return false; }
            case DENIED -> { deny(); return false; }
            case PREVIEW -> {
                if (!cameraGranted()) { deny(); return false; }
                releasePermission();
                return true;
            }
        }
        return false;
    }

    private void releasePermission() {
        permission.cancel();
        if (requestCamera != null) requestCamera.unregister();
        requestCamera = null;
    }

    private void deny() {
        Toast.makeText(this, shouldShowRequestPermissionRationale(Manifest.permission.CAMERA)
            ? R.string.camera_denied : R.string.camera_settings_info, Toast.LENGTH_LONG).show();
        closeRealtimeCamera();
    }

    private Rect sourceBounds() {
        // The launcher is transparent. Use a source hint large enough for Android
        // to animate that surface without a full-screen app icon.
        View decor = getWindow().getDecorView();
        int w = decor.getWidth(), h = decor.getHeight();
        float ratio = w > h ? 16f / 9 : 9f / 16;
        int width = Math.min(w, Math.round(h * ratio)), height = Math.min(h, Math.round(w / ratio));
        int x = (w - width) / 2, y = (h - height) / 2;
        return new Rect(x, y, x + width, y + height);
    }

    void checkCameraVisibility() {
        if (camera == null || retainScreenOffCamera()) return;
        if (!unlocked() || !launch.session.valid()) { closeRealtimeCamera(); return; }
        if (mode == Mode.OPENING) {
            if (!cameraVisible() || !hasWindowFocus() || !permissionGranted()) return;
            main.removeCallbacks(cameraTimeout);
            main.postDelayed(cameraTimeout, 5_000);
            if (!supportsPopOut()) fullScreen();
            else if (enterTile(sourceBounds())) return;
            if (camera == null) return;
        }
        if (!cameraGranted()) { closeRealtimeCamera(); return; }
        if (mode == Mode.EXPANDING && started && resumed && topResumed && focused &&
                (!previewRequested || camera.previewVisible())) fullScreen();
        if (!previewRequested) {
            if (canStartCamera()) {
                previewRequested = true;
                main.removeCallbacks(cameraTimeout);
                getWindow().setBackgroundDrawable(new ColorDrawable(getColor(R.color.camera_background)));
                findViewById(R.id.camera_panel).setVisibility(View.VISIBLE);
                if (Build.VERSION.SDK_INT >= 30) {
                    // Settle the full-screen window format before creating the preview surface.
                    // PiP needs a separate UI turn after Android commits its transition.
                    if (mode == Mode.FULL) setTranslucent(false);
                    else getWindow().getDecorView().post(() -> {
                        if (camera != null) setTranslucent(false);
                    });
                }
                if (camera != null) camera.preview();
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
        releasePermission();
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
