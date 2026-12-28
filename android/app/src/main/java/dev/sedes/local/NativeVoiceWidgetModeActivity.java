package dev.sedes.local;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.res.Configuration;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.WindowManager;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;

/** A user-opened launcher menu. Only this window can authorize its speech service start. */
public final class NativeVoiceWidgetModeActivity extends AppCompatActivity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable timeout = () -> close(getString(R.string.voice_call_timeout));
    private final Runnable observer = this::refresh;
    private final BroadcastReceiver screen = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { finish(); }
    };
    private NativeVoiceModeMenu menu;
    private NativeVoiceRuntime owner;
    private String key, choice;
    private long acceptAfter;
    private boolean resumed, top, focused, asking, permissionReturned, committing;
    private volatile boolean authorized;
    private final ActivityResultLauncher<String[]> permissions = registerForActivityResult(
        new ActivityResultContracts.RequestMultiplePermissions(), result -> {
            asking = false;
            permissionReturned = true;
            advance(); // Android can deliver the result before returning window focus.
        });

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        setFinishOnTouchOutside(true);
        key = NativeVoiceWidgetProvider.token(getIntent());
        owner = NativeVoiceRuntime.current();
        if (state != null || (getIntent().getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0 ||
                !NativeVoiceControls.unlocked(this)) { finish(); return; }
        NativeVoiceWidgetState.Frame frame = owner == null ? null : owner.widgetFrame();
        if (frame == null || !frame.ownsMenu(key)) { stale(); return; }

        menu = new NativeVoiceModeMenu(this, frame.menu().mode(), NativeVoiceModeMenu.Surface.WIDGET,
            (source, option) -> choose(option), this::finish);
        setContentView(menu);
        resize();
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() { finish(); }
        });
        registerReceiver(screen, new IntentFilter(Intent.ACTION_SCREEN_OFF));
        owner.observeWidget(observer);
        refresh();
    }

    private void resize() {
        Configuration size = getResources().getConfiguration();
        float density = getResources().getDisplayMetrics().density;
        menu.measureWithin(Math.round((size.screenWidthDp - 16) * density),
            Math.round((size.screenHeightDp - 16) * density));
        getWindow().setLayout(menu.getMeasuredWidth(), menu.getMeasuredHeight());
        acceptAfter = SystemClock.elapsedRealtime() + 500;
    }

    private boolean current() {
        return owner == NativeVoiceRuntime.current() && owner != null && owner.widgetFrame().ownsMenu(key);
    }

    private void refresh() {
        if (!committing && !current()) stale();
    }

    private void stale() {
        NativeVoiceWidgetProvider.refresh(this);
        close(getString(owner == null ? R.string.voice_picker_cold : R.string.voice_widget_mode_stale));
    }

    private boolean visible() {
        return resumed && top && focused && hasWindowFocus() && !isFinishing() && !isDestroyed() &&
            getWindow().getDecorView().getWindowVisibility() == View.VISIBLE && NativeVoiceControls.unlocked(this);
    }

    private void choose(String option) {
        if (choice != null || !visible() || SystemClock.elapsedRealtime() < acceptAfter) return;
        if (!current()) { stale(); return; }
        choice = option;
        submit(true);
    }

    private void submit(boolean checkPermissions) {
        committing = authorized = true;
        main.removeCallbacks(timeout);
        main.postDelayed(timeout, 16_000);
        owner.widgetMode(key, choice, () -> authorized, checkPermissions ? this::ask : null,
            error -> main.post(() -> close(error)));
    }

    private void ask() {
        if (!visible() || !current()) { finish(); return; }
        String[] missing = NativeVoiceCallActivity.missingPermissions(this);
        if (missing.length == 0) { submit(false); return; }
        committing = authorized = false;
        asking = true;
        main.removeCallbacks(timeout);
        main.postDelayed(timeout, 60_000);
        permissions.launch(missing);
    }

    private void advance() {
        if (isFinishing() || menu == null || asking) return;
        if (!NativeVoiceControls.unlocked(this) || committing && !visible()) { finish(); return; }
        if (permissionReturned && visible()) {
            permissionReturned = false;
            if (current()) submit(false);
            else stale();
        }
    }

    private void close(String error) {
        if (isFinishing() || isDestroyed()) return;
        if (error != null && NativeVoiceControls.unlocked(this))
            Toast.makeText(getApplicationContext(), error, Toast.LENGTH_SHORT).show();
        finish();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!current() || !key.equals(NativeVoiceWidgetProvider.token(intent))) stale();
    }
    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (menu != null) resize();
    }
    @Override protected void onResume() { super.onResume(); resumed = true; advance(); }
    @Override public void onTopResumedActivityChanged(boolean value) {
        super.onTopResumedActivityChanged(value);
        top = value;
        advance();
    }
    @Override public void onWindowFocusChanged(boolean value) {
        super.onWindowFocusChanged(value);
        focused = value;
        advance();
    }
    @Override protected void onPause() {
        resumed = top = authorized = false;
        if (!asking || !NativeVoiceControls.unlocked(this)) finish();
        super.onPause();
    }
    @Override protected void onStop() {
        if (!asking || !NativeVoiceControls.unlocked(this)) finish();
        super.onStop();
    }
    @Override public void finish() {
        authorized = false;
        main.removeCallbacks(timeout);
        super.finish();
    }
    @Override protected void onDestroy() {
        authorized = false;
        main.removeCallbacks(timeout);
        if (menu != null) {
            owner.unobserveWidget(observer);
            unregisterReceiver(screen);
        }
        super.onDestroy();
    }
}
