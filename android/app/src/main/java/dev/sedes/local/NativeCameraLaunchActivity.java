package dev.sedes.local;

import android.Manifest;
import android.app.Activity;
import android.app.ActivityOptions;
import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Rational;
import android.view.WindowManager;
import android.widget.ProgressBar;
import android.widget.Toast;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import java.util.UUID;

/** A temporary dialog keeps the app underneath visible during Android's direct PiP launch.
 * Only this focused window can request permission. Neither intent carries a camera grant. */
public final class NativeCameraLaunchActivity extends AppCompatActivity {
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static Launch pending;

    // Main-thread, single-use transfers. Retiring the first dialog (or the WebView losing
    // focus) must not cancel the second handoff once Android accepts the tile launch.
    static final class Launch implements Runnable {
        final Object owner;
        final NativeRealtimeCameraSession session;
        final NativeRealtimeCameraSession.ScreenOff screenOff;
        private NativeCameraLaunchActivity host;
        private String token = UUID.randomUUID().toString();
        private long deadline;
        boolean popOut, direct;
        private boolean dispatched;

        Launch(Object owner, NativeRealtimeCameraSession session, NativeRealtimeCameraSession.ScreenOff screenOff) {
            this.owner = owner;
            this.session = session;
            this.screenOff = screenOff;
        }

        private void timeout(long ms) {
            main.removeCallbacks(this);
            deadline = SystemClock.elapsedRealtime() + ms;
            main.postDelayed(this, ms);
        }

        boolean valid() {
            return pending == this && SystemClock.elapsedRealtime() < deadline && session.valid();
        }

        @Override public void run() {
            if (pending != this) return;
            pending = null;
            main.removeCallbacks(this);
            session.close();
            if (host != null && !host.isFinishing()) host.finish();
        }
    }

    static void open(Activity from, Object owner, NativeRealtimeCameraSession session,
            NativeRealtimeCameraSession.ScreenOff screenOff) {
        if (pending != null && !pending.valid()) pending.run();
        if (pending != null) {
            if (pending.session != session) session.close();
            return;
        }
        Launch launch = new Launch(owner, session, screenOff);
        pending = launch;
        launch.timeout(5_000);
        try {
            from.startActivity(new Intent(from, NativeCameraLaunchActivity.class).setIdentifier(launch.token)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS | Intent.FLAG_ACTIVITY_NO_ANIMATION));
        } catch (RuntimeException failure) {
            launch.run();
            throw failure;
        }
    }

    static void closeForOwner(Object owner) {
        if (pending != null && pending.owner == owner) pending.run();
    }

    static Launch take(Intent intent, boolean dispatched) {
        Launch launch = pending;
        if (launch == null || launch.dispatched != dispatched || !launch.token.equals(intent.getIdentifier()) ||
                (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return null;
        intent.setIdentifier(null);
        if (!launch.valid()) { launch.run(); return null; }
        launch.token = UUID.randomUUID().toString();
        if (dispatched) {
            pending = null;
            main.removeCallbacks(launch);
        }
        return launch;
    }

    private final NativeCameraPermission permission = new NativeCameraPermission();
    private ActivityResultLauncher<String> requestCamera;
    private Launch launch;
    private boolean resumed, top, focused;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null || (launch = take(getIntent(), false)) == null) { finish(); return; }
        launch.host = this;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        ProgressBar progress = new ProgressBar(this);
        progress.setContentDescription(getString(R.string.camera_opening));
        setContentView(progress);
        int size = Math.round(40 * getResources().getDisplayMetrics().density);
        getWindow().setLayout(size, size);
    }

    @Override protected void onResume() { super.onResume(); resumed = true; advance(); }
    @Override public void onTopResumedActivityChanged(boolean top) {
        super.onTopResumedActivityChanged(top);
        this.top = top;
        advance();
    }
    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        this.focused = focused;
        advance();
    }
    @Override protected void onPause() {
        resumed = top = false;
        if (requestCamera == null) finish();
        super.onPause();
    }
    @Override protected void onStop() {
        // An opaque permission prompt can stop its caller. The grant still needs a
        // focused, unlocked window before the original permission deadline.
        if (launch != null && (requestCamera == null || !NativeVoiceControls.unlocked(this))) finish();
        super.onStop();
    }
    @Override protected void onDestroy() {
        releaseLaunch();
        super.onDestroy();
    }
    @Override public void finish() {
        releaseLaunch();
        super.finish();
    }
    private void releaseLaunch() {
        Launch old = launch;
        launch = null;
        if (old != null) {
            old.host = null;
            old.run();
        }
        permission.cancel();
        if (requestCamera != null) requestCamera.unregister();
        requestCamera = null;
    }

    private boolean granted() { return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED; }

    private void advance() {
        if (launch == null || isFinishing() || isDestroyed()) return;
        if (!launch.valid() || !NativeVoiceControls.unlocked(this)) { finish(); return; }
        if (!resumed || !top || !focused || !hasWindowFocus()) return;
        if (requestCamera == null && !granted()) {
            String key = permission.request(SystemClock.elapsedRealtime());
            launch.timeout(NativeCameraPermission.TIMEOUT_MS);
            try {
                requestCamera = getActivityResultRegistry().register(key, new ActivityResultContracts.RequestPermission(),
                    allowed -> { if (permission.answer(key, allowed)) advance(); });
                requestCamera.launch(Manifest.permission.CAMERA);
            } catch (RuntimeException denied) { deny(); }
            return;
        }
        if (requestCamera != null) {
            switch (permission.check(SystemClock.elapsedRealtime(), true, resumed, top, focused)) {
                case WAIT -> { return; }
                case CLOSE -> { finish(); return; }
                case DENIED -> { deny(); return; }
                case PREVIEW -> { if (!granted()) { deny(); return; } }
            }
        }
        dispatch();
    }

    private void deny() {
        Toast.makeText(this, shouldShowRequestPermissionRationale(Manifest.permission.CAMERA)
            ? R.string.camera_denied : R.string.camera_settings_info, Toast.LENGTH_LONG).show();
        finish();
    }

    private void dispatch() {
        Launch next = launch;
        launch = null;
        next.host = null;
        next.dispatched = true;
        next.timeout(5_000);
        Intent intent = new Intent(this, NativeRealtimeCameraActivity.class).setIdentifier(next.token);
        next.popOut = NativeRealtimeCameraActivity.supportsPopOut(this);
        try {
            if (Build.VERSION.SDK_INT >= 33 && next.popOut) {
                boolean wide = getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE;
                PictureInPictureParams params = new PictureInPictureParams.Builder()
                    .setAspectRatio(wide ? new Rational(16, 9) : new Rational(9, 16)).build();
                next.direct = true;
                try {
                    startActivity(intent, ActivityOptions.makeLaunchIntoPip(params).toBundle());
                    return;
                } catch (RuntimeException unavailable) {
                    next.direct = false;
                }
            }
            startActivity(intent);
        } catch (RuntimeException unavailable) {
            next.run();
            Toast.makeText(this, R.string.camera_unavailable, Toast.LENGTH_SHORT).show();
        } finally {
            // Never remove the task containing the newly launched camera.
            finish();
        }
    }
}
