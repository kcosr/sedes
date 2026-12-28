package dev.sedes.local;

import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.TextView;
import android.widget.Toast;
import androidx.appcompat.app.AppCompatActivity;

/** One explicit shortcut or in-app setup request. Never restore a pending request after process death. */
public final class NativeVoiceOverlayActivity extends AppCompatActivity {
    private static final String SESSION = "dev.sedes.local.voice.OVERLAY_SESSION";
    private String expectedSession;
    private boolean awaitingSettings;

    static Intent setup(Context context, String session) {
        return new Intent(context, NativeVoiceOverlayActivity.class).setAction(Intent.ACTION_VIEW)
            .putExtra(SESSION, session);
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if (state != null) { finish(); return; }
        enter(getIntent());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        enter(intent);
    }

    private void enter(Intent intent) {
        awaitingSettings = false;
        if (Build.VERSION.SDK_INT < 30 || !Intent.ACTION_VIEW.equals(intent.getAction()) ||
                (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0 ||
                !NativeVoiceControls.unlocked(this)) { finish(); return; }
        NativeVoiceRuntime runtime = NativeVoiceRuntime.current();
        expectedSession = runtime == null ? null : runtime.overlaySession();
        if (intent.hasExtra(SESSION) && (expectedSession == null || !expectedSession.equals(intent.getStringExtra(SESSION)))) {
            close(R.string.voice_overlay_setup_changed);
            return;
        }
        boolean session = expectedSession != null;
        if (session && Settings.canDrawOverlays(this)) { showOverlay(); return; }

        setContentView(R.layout.voice_overlay_setup);
        resize();
        TextView message = findViewById(R.id.voice_overlay_setup_message);
        message.setText(session ? R.string.voice_overlay_setup_permission : R.string.voice_overlay_setup_session);
        findViewById(R.id.voice_overlay_setup_tips).setVisibility(session ? View.VISIBLE : View.GONE);
        findViewById(R.id.voice_overlay_setup_cancel).setOnClickListener(view -> finish());
        Button proceed = findViewById(R.id.voice_overlay_setup_continue);
        proceed.setText(session ? R.string.voice_overlay_setup_settings : R.string.voice_widget_open);
        proceed.setOnClickListener(view -> {
            if (isFinishing() || awaitingSettings || !hasWindowFocus() || !NativeVoiceControls.unlocked(this)) return;
            if (session) openSettings();
            else {
                startActivity(Intent.makeMainActivity(new ComponentName(this, MainActivity.class))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                finish();
            }
        });
    }

    private boolean current(NativeVoiceRuntime runtime) {
        return runtime != null && expectedSession != null && expectedSession.equals(runtime.overlaySession());
    }

    private void openSettings() {
        if (!current(NativeVoiceRuntime.current())) { close(R.string.voice_overlay_setup_changed); return; }
        if (Settings.canDrawOverlays(this)) { showOverlay(); return; }
        try {
            awaitingSettings = true;
            startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION));
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            awaitingSettings = false;
            close(R.string.voice_overlay_setup_unavailable);
        }
    }

    @Override protected void onResume() {
        super.onResume();
        if (isFinishing() || !NativeVoiceControls.unlocked(this)) { finish(); return; }
        if (!awaitingSettings) return;
        awaitingSettings = false;
        if (Settings.canDrawOverlays(this)) showOverlay();
        else finish();
    }

    private void showOverlay() {
        NativeVoiceRuntime runtime = NativeVoiceRuntime.current();
        if (!current(runtime)) { close(R.string.voice_overlay_setup_changed); return; }
        if (!runtime.showOverlay(expectedSession)) { close(R.string.voice_overlay_setup_unavailable); return; }
        finish();
    }

    private void close(int message) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
        finish();
    }

    @Override protected void onStop() {
        if (!awaitingSettings && !isFinishing()) finish();
        super.onStop();
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        resize();
    }

    private void resize() {
        int width = Math.min(400, getResources().getConfiguration().screenWidthDp - 32);
        getWindow().setLayout(Math.round(width * getResources().getDisplayMetrics().density), ViewGroup.LayoutParams.WRAP_CONTENT);
    }
}
