package dev.sedes.local;

import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;

/** Separate launcher task. This dialog never makes the WebView or its composer visible to voice. */
public final class NativeVoiceWidgetPickerActivity extends AppCompatActivity {
    private NativeVoicePicker picker;
    private String token;
    private final OnBackPressedCallback saving = new OnBackPressedCallback(false) {
        @Override public void handleOnBackPressed() { /* Selection is already submitted. */ }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN |
            WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        token = NativeVoiceWidgetProvider.token(getIntent());
        NativeVoiceRuntime runtime = NativeVoiceRuntime.current();
        if (runtime == null || token == null) { close(getString(R.string.voice_picker_cold)); return; }
        setContentView(R.layout.voice_picker_dialog);
        resize();
        getOnBackPressedDispatcher().addCallback(this, saving);
        findViewById(R.id.voice_picker_close).setOnClickListener(view -> finish());
        picker = new NativeVoicePicker(this, findViewById(R.id.voice_picker_host), runtime, token, this::close,
            pending -> {
                saving.setEnabled(pending);
                setFinishOnTouchOutside(!pending);
                findViewById(R.id.voice_picker_close).setEnabled(!pending);
            });
        picker.start();
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        resize();
    }

    private void resize() {
        int width = Math.min(480, getResources().getConfiguration().screenWidthDp - 16);
        getWindow().setLayout(Math.round(width * getResources().getDisplayMetrics().density), ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private void close(String error) {
        if (error != null) {
            NativeVoiceWidgetProvider.refresh(this);
            Toast.makeText(this, error, Toast.LENGTH_SHORT).show();
        }
        finish();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (token == null || !token.equals(NativeVoiceWidgetProvider.token(intent))) close(getString(R.string.voice_picker_stale));
    }

    @Override public void finish() {
        if (picker != null) picker.dispose();
        finishAndRemoveTask();
    }

    @Override protected void onStop() {
        if (!isChangingConfigurations() && !isFinishing()) finish();
        super.onStop();
    }

    @Override protected void onDestroy() {
        if (picker != null) picker.dispose();
        super.onDestroy();
    }
}
