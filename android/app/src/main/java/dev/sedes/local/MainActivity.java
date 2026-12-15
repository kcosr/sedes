package dev.sedes.local;

import android.os.Bundle;
import android.content.Intent;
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
        startup.resumed(getWindow().getDecorView());
    }
    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) startup.mark(Mark.windowFocus);
    }
    @Override public void onPause() {
        startup.pause();
        NativeVoiceRuntime.get(this).nativeVisibility(false);
        super.onPause();
    }
    // A permission result can mark the activity visible while STARTED; stopping always ends that visibility.
    @Override public void onStop() { NativeVoiceRuntime.get(this).nativeVisibility(false); super.onStop(); }
    @Override protected void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); openVoiceThread(intent); }
    private void openVoiceThread(Intent intent) {
        if (intent != null && NativeVoiceRuntimeService.ACTION_OPEN.equals(intent.getAction()))
            NativeVoiceRuntime.get(this).openThread(intent.getStringExtra("voiceThreadId"), intent.getStringExtra("voiceProfileId"),
                intent.getStringExtra("voiceServerOrigin"), intent.getStringExtra("voiceIdentity"));
    }
}
