package dev.sedes.local;

import android.Manifest;
import android.app.KeyguardManager;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import static dev.sedes.local.StartupDiagnosticsLog.Kind;
import static dev.sedes.local.StartupDiagnosticsLog.Mark;

public class MainActivity extends BridgeActivity {
    StartupDiagnostics startup;
    private volatile long cameraGeneration;
    private NativeRealtimeCameraPanel camera;
    private boolean resumed, topResumed, focused;
    private final Handler main = new Handler(Looper.getMainLooper());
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

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        startup = new StartupDiagnostics(getApplicationContext());
        startup.begin(savedInstanceState == null ? Kind.create : Kind.recreate);
        bridgeBuilder.addWebViewListener(startup);
        registerPlugin(StartupDiagnosticsPlugin.class);
        registerPlugin(ClientCredentialsPlugin.class);
        registerPlugin(OutputImageActionsPlugin.class);
        registerPlugin(WorkspaceFileDownloadPlugin.class);
        registerPlugin(NativeVoicePlugin.class);
        if (BuildConfig.DEBUG) registerPlugin(VoiceInputCapturePlugin.class);
        registerPlugin(PageSafetyPlugin.class);
        super.onCreate(savedInstanceState);
        openVoiceThread(getIntent());
    }

    @Override
    protected void load() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            CapConfig.loadDefault(this).isUsingLegacyBridge()) {
            showWebViewUpdateRequired();
            return;
        }
        startup.mark(Mark.bridgeStart);
        super.load();
        if (!(getBridge().getWebView() instanceof SedesWebView) ||
            ((SedesWebView) getBridge().getWebView()).hasRejectedLegacyBridge()) {
            getBridge().getWebView().stopLoading();
            getBridge().onDestroy();
            getBridge().onDetachedFromWindow();
            bridge = null;
            showWebViewUpdateRequired();
            return;
        }
        getBridge().setWebViewClient(new SedesWebViewClient(getBridge()));
        getBridge().getWebView().setWebChromeClient(new SedesWebChromeClient(getBridge()));
        startup.mark(Mark.bridgeReady);
    }

    private void showWebViewUpdateRequired() {
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(24 * getResources().getDisplayMetrics().density);
        panel.setPadding(padding, padding, padding, padding);
        TextView title = new TextView(this);
        title.setText("Update Android System WebView");
        title.setTextSize(22);
        panel.addView(title);
        TextView explanation = new TextView(this);
        explanation.setText("Sedes requires secure, main-frame WebView messaging. Update Android System WebView or Chrome, then retry. Legacy bridge configuration is unsupported.");
        panel.addView(explanation);
        Button retry = new Button(this);
        retry.setText("Retry");
        retry.setOnClickListener(view -> recreate());
        panel.addView(retry);
        setContentView(panel, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    @Override public void onRestart() {
        startup.begin(Kind.restart);
        super.onRestart();
    }
    @Override public void onStart() {
        super.onStart();
        startup.mark(Mark.activityStarted);
    }
    @Override public void onResume() {
        startup.resume(bridge == null ? null : bridge.getWebView());
        super.onResume();
        NativeVoiceRuntime.get(this).nativeVisibility(true);
        resumed = true;
        checkCameraVisibility();
        startup.resumed(getWindow().getDecorView());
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
        if (hasFocus) startup.mark(Mark.windowFocus);
    }
    @Override public void onPause() {
        resumed = false;
        checkCameraVisibility();
        startup.pause();
        NativeVoiceRuntime.get(this).nativeVisibility(false);
        super.onPause();
    }
    // A permission result can mark the activity visible while STARTED; stopping always ends that visibility.
    @Override public void onStop() {
        if (!retainScreenOffCamera()) closeRealtimeCamera();
        NativeVoiceRuntime.get(this).nativeVisibility(false);
        super.onStop();
    }
    @Override protected void onUserLeaveHint() {
        if (camera != null && camera.canShareAsleep()) closeRealtimeCamera();
        super.onUserLeaveHint();
    }
    @Override public void onDestroy() { closeRealtimeCamera(); super.onDestroy(); }
    @Override public void onDetachedFromWindow() { closeRealtimeCamera(); super.onDetachedFromWindow(); }
    @Override protected void onNewIntent(Intent intent) {
        closeRealtimeCamera();
        super.onNewIntent(intent);
        setIntent(intent);
        openVoiceThread(intent);
    }
    private void openVoiceThread(Intent intent) {
        if (intent != null && NativeVoiceRuntimeService.ACTION_OPEN.equals(intent.getAction()))
            NativeVoiceRuntime.get(this).openThread(intent.getStringExtra("voiceThreadId"), intent.getStringExtra("voiceProfileId"),
                intent.getStringExtra("voiceServerOrigin"), intent.getStringExtra("voiceIdentity"));
    }

    // A bridge request queued before navigation or a foreground transition cannot
    // reopen the panel for a later page. Only the main thread advances this value.
    long realtimeCameraGeneration() { return cameraGeneration; }

    private boolean unlocked() {
        return !isFinishing() && !isDestroyed() && getSystemService(PowerManager.class).isInteractive()
            && !getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    boolean cameraVisible() { return resumed && topResumed && focused && unlocked(); }
    boolean cameraGranted() { return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED; }

    void openRealtimeCamera(NativeRealtimeCameraSession session, NativeRealtimeCameraSession.ScreenOff screenOff) {
        if (camera != null || !cameraVisible() || !session.valid()) { session.close(); return; }
        camera = new NativeRealtimeCameraPanel(this, session, screenOff);
        try {
            IntentFilter display = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            display.addAction(Intent.ACTION_SCREEN_ON);
            display.addAction(Intent.ACTION_USER_PRESENT);
            if (screenOff != null) {
                display.addAction(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED);
                display.addAction(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED);
            }
            ContextCompat.registerReceiver(this, displayReceiver, display, ContextCompat.RECEIVER_NOT_EXPORTED);
            displayReceiverRegistered = true;
            camera.show();
            if (camera != null) requestCameraPreview();
        } catch (RuntimeException failure) {
            closeRealtimeCamera();
            throw failure;
        }
    }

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
        if (camera == null) {
            if (!resumed || !topResumed || !focused) cameraGeneration++;
            return;
        }
        if (retainScreenOffCamera()) return;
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
        cameraGeneration++;
        NativeRealtimeCameraPanel current = camera;
        if (current == null) return;
        camera = null;
        cameraPermission.cancel();
        releaseCameraLauncher();
        main.removeCallbacks(cameraTimeout);
        main.removeCallbacks(cameraWakeTimeout);
        if (displayReceiverRegistered) {
            displayReceiverRegistered = false;
            unregisterReceiver(displayReceiver);
        }
        current.dismiss();
    }
}
