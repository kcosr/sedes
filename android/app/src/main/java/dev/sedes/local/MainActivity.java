package dev.sedes.local;

import android.app.KeyguardManager;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Bundle;
import android.os.PowerManager;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import static dev.sedes.local.StartupDiagnosticsLog.Kind;
import static dev.sedes.local.StartupDiagnosticsLog.Mark;

public class MainActivity extends BridgeActivity {
    StartupDiagnostics startup;
    private volatile long presentationGeneration;
    private final Object cameraOwner = new Object();
    private boolean resumed, topResumed, focused;
    private final NativeClientLinks.Host linkHost = this::openLink;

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
        registerPlugin(FloatingVoicePlugin.class);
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
        updateLinkVisibility();
        startup.resumed(getWindow().getDecorView());
        NativeVoiceShortcut.publish(getApplicationContext());
    }
    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        NativeVoiceShortcut.publish(getApplicationContext());
    }
    @Override public void onTopResumedActivityChanged(boolean top) {
        super.onTopResumedActivityChanged(top);
        topResumed = top;
        updateLinkVisibility();
        if (!top) presentationGeneration++;
    }
    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        focused = hasFocus;
        updateLinkVisibility();
        if (!hasFocus) presentationGeneration++;
        if (hasFocus) startup.mark(Mark.windowFocus);
    }
    @Override public void onPause() {
        resumed = false;
        updateLinkVisibility();
        presentationGeneration++;
        startup.pause();
        NativeVoiceRuntime.get(this).nativeVisibility(false);
        super.onPause();
    }
    @Override public void onStop() {
        NativeVoiceRuntime.get(this).nativeVisibility(false);
        super.onStop();
    }
    @Override public void onDestroy() { closeRealtimeCamera(); super.onDestroy(); }
    @Override protected void onNewIntent(Intent intent) {
        presentationGeneration++;
        NativeRealtimeCameraActivity.closeForOwner(cameraOwner, true);
        super.onNewIntent(intent);
        setIntent(intent);
        openVoiceThread(intent);
    }
    private void openVoiceThread(Intent intent) {
        if (intent == null) return;
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0)
            FloatingVoicePlugin.handle(intent);
        if (NativeVoiceWidgetProvider.OPEN_THREAD.equals(intent.getAction())) {
            String token = intent.getIdentifier();
            intent.setIdentifier(null);
            if (token != null && (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0)
                NativeVoiceRuntime.get(this).openWidgetThread(token);
        } else if (NativeVoiceRuntimeService.ACTION_OPEN.equals(intent.getAction()))
            NativeVoiceRuntime.get(this).openThread(intent.getStringExtra("voiceThreadId"), intent.getStringExtra("voiceProfileId"),
                intent.getStringExtra("voiceServerOrigin"), intent.getStringExtra("voiceIdentity"));
    }

    // A bridge request queued before navigation or a foreground transition cannot
    // open native controls for a later page. Only the main thread advances this value.
    long presentationGeneration() { return presentationGeneration; }
    boolean canPresent(long page) { return page == presentationGeneration && cameraVisible(); }

    private boolean unlocked() {
        return !isFinishing() && !isDestroyed() && getSystemService(PowerManager.class).isInteractive()
            && !getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    boolean cameraVisible() { return resumed && topResumed && focused && unlocked(); }

    private void updateLinkVisibility() {
        NativeVoiceRuntime.get(this).links.visibility(linkHost, bridge != null && resumed && topResumed && focused);
    }

    NativeClientLinks.Result openLink(String url) {
        if (!cameraVisible()) return NativeClientLinks.Result.BACKGROUND;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE));
            return NativeClientLinks.Result.OPENED;
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            return NativeClientLinks.Result.UNAVAILABLE;
        }
    }

    void openRealtimeCamera(NativeRealtimeCameraSession session, NativeRealtimeCameraSession.ScreenOff screenOff) {
        if (!cameraVisible() || !session.valid()) { session.close(); return; }
        NativeRealtimeCameraActivity.open(this, cameraOwner, session, screenOff);
    }

    void closeRealtimeCamera() {
        presentationGeneration++;
        NativeRealtimeCameraActivity.closeForOwner(cameraOwner, false);
    }
}
