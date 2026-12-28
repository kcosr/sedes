package dev.sedes.local;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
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
import dev.sedes.local.NativeVoiceRuntime.ControlRequest;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import org.json.JSONObject;

/** Either bar can request a brief focused window for permission and foreground service startup. */
public final class NativeVoiceCallActivity extends AppCompatActivity {
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static Request current;

    /** Only a single-use identifier crosses the task boundary. A restored intent cannot request the mic or camera. */
    static boolean launch(Context from, NativeVoiceRuntime owner, ControlRequest control) {
        if (!NativeVoiceControls.unlocked(from) || !owner.currentControlRequest(control)) return false;
        if (current != null) {
            if (current.control == control && !current.expired()) return true;
            current.close(null);
        }
        Request next = new Request(owner, control);
        current = next;
        next.timeout(5_000);
        try {
            from.startActivity(new Intent(from, NativeVoiceCallActivity.class).setIdentifier(next.id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS |
                    Intent.FLAG_ACTIVITY_NO_ANIMATION));
            return true;
        } catch (RuntimeException unavailable) {
            next.close(null);
            return false;
        }
    }

    /** Runtime callbacks can outlive the window. Only the main thread reads Activity state. */
    private static final class Request implements BooleanSupplier, NativeVoiceRuntime.Reply, Runnable {
        final NativeVoiceRuntime owner;
        final String id = UUID.randomUUID().toString();
        final ControlRequest control;
        final Action action;
        WeakReference<NativeVoiceCallActivity> window;
        long deadline;
        volatile boolean authorized;

        Request(NativeVoiceRuntime owner, ControlRequest control) {
            this.owner = owner; this.control = control; this.action = control.action();
        }
        void timeout(long ms) {
            main.removeCallbacks(this);
            deadline = SystemClock.elapsedRealtime() + ms;
            main.postDelayed(this, ms);
        }
        boolean expired() { return SystemClock.elapsedRealtime() >= deadline; }
        @Override public void run() {
            NativeVoiceCallActivity activity = window == null ? null : window.get();
            close(activity == null ? null : activity.getString(R.string.voice_call_timeout));
        }
        @Override public boolean getAsBoolean() {
            if (!authorized || expired() || !control.fromWidget() && !owner.floatingControlVisible()) return false;
            if (Looper.myLooper() != Looper.getMainLooper()) return authorized;
            NativeVoiceCallActivity activity = window.get();
            return activity != null && activity.visible();
        }
        void showCamera(NativeRealtimeCameraSession session, NativeRealtimeCameraSession.ScreenOff screenOff) {
            if (action != Action.CAMERA || Looper.myLooper() != Looper.getMainLooper() || !getAsBoolean() || !session.valid())
                throw new IllegalStateException("realtime_camera_unavailable");
            NativeRealtimeCameraActivity.open(window.get(), new Object(), session, screenOff);
            if (session.valid()) main.post(() -> close(null));
        }
        @Override public void done(JSONObject ignored) { main.post(() -> close(null)); }
        @Override public void failed(String code, String message) { main.post(() -> close(message)); }
        void close(String error) {
            if (current != this) return;
            authorized = false;
            current = null;
            main.removeCallbacks(this);
            NativeVoiceCallActivity activity = window == null ? null : window.get();
            if (activity != null && !activity.isFinishing()) {
                if (error != null && activity.visible()) Toast.makeText(activity.getApplicationContext(), error, Toast.LENGTH_LONG).show();
                activity.finish();
            }
        }
    }

    private Request request;
    private final BroadcastReceiver screen = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { finish(); }
    };
    private boolean resumed, topResumed, focused, asking, asked, submitted;
    // A second launcher tap can pause and resume a singleTask Activity in the same
    // dispatch. Revoke foreground authorization immediately, but close only if it stays away.
    private final Runnable closeIfHidden = () -> {
        if (request != null && !asking && !visible()) finish();
    };
    private final ActivityResultLauncher<String[]> permissions = registerForActivityResult(
        new ActivityResultContracts.RequestMultiplePermissions(), result -> {
            asking = false;
            // A permission result can arrive in an earlier dispatch than onResume.
            if (resumed) advance();
        });

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        // A permission prompt may outlive lock/unlock. Its result must not revive this start.
        registerReceiver(screen, new IntentFilter(Intent.ACTION_SCREEN_OFF));
        // Retain keyboard focus for Back and microphone startup without covering the app under the bar.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE |
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL);
        getWindow().setLayout(1, 1);
        if (Build.VERSION.SDK_INT >= 34) {
            overrideActivityTransition(OVERRIDE_TRANSITION_OPEN, 0, 0);
            overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0);
        }
        Intent intent = getIntent();
        if (state != null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            finish(); return;
        }
        String key = NativeVoiceWidgetProvider.token(intent);
        if (key != null) {
            NativeVoiceRuntime owner = NativeVoiceRuntime.current();
            ControlRequest control = owner == null || current != null ? null :
                owner.widgetCallWindow(key, NativeVoiceWidgetProvider.action(intent));
            if (control == null) {
                NativeVoiceWidgetProvider.refresh(this);
                finish(); return;
            }
            current = new Request(owner, control);
            current.timeout(5_000);
            intent.setData(null);
        } else if (current == null || current.window != null || !current.id.equals(intent.getIdentifier())) {
            finish(); return;
        }
        intent.setIdentifier(null);
        request = current;
        request.window = new WeakReference<>(this);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() { finish(); }
        });
    }

    private boolean visible() {
        return resumed && topResumed && focused && hasWindowFocus() && !isFinishing() && !isDestroyed() &&
            getWindow().getDecorView().getWindowVisibility() == View.VISIBLE && NativeVoiceControls.unlocked(this);
    }

    // A permanent denial and a first request can both have no system rationale.
    // Notifications are optional, so this window offers them only once per installation.
    static boolean offerNotifications(SharedPreferences preferences, boolean granted, boolean denied) {
        if (preferences.getBoolean("notificationsOffered", false)) return false;
        preferences.edit().putBoolean("notificationsOffered", true).apply();
        return !granted && !denied;
    }

    // Keep the same device-level notification choice for starts from either menu.
    static String[] missingPermissions(AppCompatActivity activity) {
        ArrayList<String> missing = new ArrayList<>();
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
            missing.add(Manifest.permission.RECORD_AUDIO);
        if (Build.VERSION.SDK_INT >= 33 && offerNotifications(
                activity.getSharedPreferences(NativeVoiceCallActivity.class.getSimpleName(), MODE_PRIVATE),
                activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED,
                activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)))
            missing.add(Manifest.permission.POST_NOTIFICATIONS);
        return missing.toArray(new String[0]);
    }

    private void advance() {
        if (request == null || asking || request != current) return;
        main.removeCallbacks(closeIfHidden);
        if (!visible()) {
            request.authorized = false;
            if (!NativeVoiceControls.unlocked(this)) finish();
            else if (submitted || !resumed) main.post(closeIfHidden);
            return;
        }
        if (submitted) { request.authorized = true; return; }
        if (request.expired()) { request.run(); return; }
        if (!request.owner.currentControlRequest(request.control)) {
            request.close(getString(R.string.voice_overlay_setup_changed));
            return;
        }
        // The dedicated camera window owns the camera permission prompt.
        if (request.action != Action.CAMERA) {
            boolean mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
            if (!asked) {
                String[] missing = missingPermissions(this);
                if (missing.length != 0) {
                    asked = asking = true;
                    request.timeout(60_000);
                    permissions.launch(missing);
                    return;
                }
            }
            if (!mic) {
                request.close(NativeVoiceRuntime.message(request.action.speechMode() != null
                    ? "microphone_permission_required" : "realtime_microphone_permission_required"));
                return;
            }
        }
        request.timeout(16_000); // Allow the runtime's 15-second foreground start watchdog to reply first.
        submitted = request.authorized = true;
        request.owner.authorizeControlRequest(request.control, request, request::showCamera, request);
    }

    @Override protected void onNewIntent(Intent intent) {
        // The first tap owns this handoff until completion or cancellation.
        super.onNewIntent(intent);
    }
    @Override protected void onResume() { super.onResume(); resumed = true; advance(); }
    @Override public void onTopResumedActivityChanged(boolean top) {
        super.onTopResumedActivityChanged(top);
        topResumed = top;
        advance();
    }
    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        focused = hasFocus;
        advance();
    }
    @Override protected void onPause() {
        resumed = false;
        topResumed = false;
        if (asking && !NativeVoiceControls.unlocked(this)) finish();
        else advance();
        super.onPause();
    }
    @Override protected void onStop() {
        if (!asking || !NativeVoiceControls.unlocked(this)) finish();
        super.onStop();
    }
    @Override protected void onDestroy() {
        unregisterReceiver(screen);
        main.removeCallbacks(closeIfHidden);
        if (request != null) request.close(null);
        super.onDestroy();
    }
    @Override public void finish() {
        Request old = request;
        request = null;
        if (old != null) old.authorized = false;
        super.finish();
        if (Build.VERSION.SDK_INT < 34) overridePendingTransition(0, 0);
        if (old != null) old.close(null);
    }
}
