package dev.sedes.local;

import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import java.util.Objects;

/** A shortcut can run full-screen and in a bubble at once. Neither task owns the microphone. */
public final class NativeVoicePanelActivity extends AppCompatActivity implements NativeVoicePanelView.Listener {
    private final Runnable observer = this::refresh;
    private final Runnable clearMessage = () -> showMessage(null);
    private final OnBackPressedCallback pickerBack = new OnBackPressedCallback(false) {
        @Override public void handleOnBackPressed() { back(); }
    };
    private final BroadcastReceiver screen = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            screenOff = Intent.ACTION_SCREEN_OFF.equals(intent.getAction());
            refresh();
        }
    };

    private NativeVoicePanelView panel;
    private NativeVoiceRuntime runtime;
    private NativeVoicePicker picker;
    private NativeVoiceControls.Feedback feedback;
    private Frame displayed;
    private boolean started, resumed, topResumed, screenOff;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        panel = new NativeVoicePanelView(this, this);
        setContentView(panel);
        getOnBackPressedDispatcher().addCallback(this, pickerBack);
    }

    @Override protected void onStart() {
        super.onStart();
        started = true;
        screenOff = false;
        IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(Intent.ACTION_USER_PRESENT);
        ContextCompat.registerReceiver(this, screen, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
        refresh();
    }
    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        refresh();
    }
    // The notification shade takes window focus without revealing the Chat behind this panel.
    @Override public void onTopResumedActivityChanged(boolean top) {
        super.onTopResumedActivityChanged(top);
        topResumed = top;
        refresh();
    }
    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) refresh();
    }
    @Override protected void onPause() {
        resumed = false;
        topResumed = false;
        NativeVoiceRuntime.panelFocused(feedback, false);
        super.onPause();
    }
    @Override protected void onStop() {
        started = false;
        unregisterReceiver(screen);
        detach();
        super.onStop();
    }
    @Override protected void onDestroy() {
        NativeVoiceRuntime.panelFocused(feedback, false);
        super.onDestroy();
    }

    private void detach() {
        if (runtime != null) {
            runtime.unobserveWidget(observer);
            runtime.unobserveWidgetLookup(observer);
            runtime = null;
        }
        if (feedback != null) {
            NativeVoiceRuntime.panelFocused(feedback, false);
            feedback.detach();
            feedback = null;
        }
        displayed = null;
        disposePicker();
        panel.removeCallbacks(clearMessage);
        panel.stop();
    }

    private boolean unlocked() { return !screenOff && NativeVoiceControls.unlocked(this); }

    private void refresh() {
        if (!started) return;
        boolean unlocked = unlocked();
        if (!unlocked) { detach(); return; }
        NativeVoiceRuntime current = NativeVoiceRuntime.current();
        if (runtime != current) {
            detach();
            runtime = current;
            if (runtime != null) {
                runtime.observeWidget(observer);
                runtime.observeWidgetLookup(observer);
            }
        }
        if (feedback == null) feedback = new NativeVoiceControls.Feedback(this::showMessage, this::collapseAfterSend);
        NativeVoiceRuntime.panelFocused(feedback, resumed && topResumed);
        Frame next = runtime == null ? null : runtime.widgetFrame();
        NativeVoiceWidgetState view = next == null ? NativeVoiceWidgetState.open("Open Sedes") : next.view();
        if (displayed != null && (next == null || !displayed.token().equals(next.token()))) {
            panel.cancelPresses();
            // A failed start often publishes idle immediately after reporting the cause.
            if (next == null || displayed.scope().connection() != next.scope().connection() ||
                !Objects.equals(displayed.scope().session(), next.scope().session()) ||
                next.scope().interaction() != null && !Objects.equals(displayed.scope().interaction(), next.scope().interaction()))
                showMessage(null);
        }
        displayed = next;
        panel.render(view, next == null ? 0 : next.captureStartedElapsedMs(), picker != null);
    }

    @Override public void action(View source, Action action) {
        if (!resumed || !hasWindowFocus() || !unlocked() || isFinishing()) { refresh(); return; }
        NativeVoiceRuntime current = NativeVoiceRuntime.current();
        Frame frame = current == null ? null : current.widgetFrame();
        if (runtime != current || (displayed == null ? frame != null :
                frame == null || !frame.token().equals(displayed.token()))) { refresh(); return; }
        if (!panel.accept(source, action)) return;
        if (action == Action.OPEN) {
            if (frame != null && frame.view().primary() != Action.OPEN) { refresh(); return; }
            // On Pixel Launcher, relaunching a resumed Main from the bubble can hide both tasks.
            // Collapse only this panel when the app is already visible underneath it.
            if (current != null && current.mainActivityVisible()) {
                if (!moveTaskToBack(true)) showMessage(getString(R.string.voice_panel_return));
            } else {
                startActivity(Intent.makeMainActivity(new ComponentName(this, MainActivity.class))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            }
            return;
        }
        if (frame == null || !frame.accepts(displayed.token(), action)) { refresh(); return; }
        showMessage(null);
        if (action == Action.PICK) {
            if (picker != null) { back(); return; }
            picker = new NativeVoicePicker(this, panel.pickerHost(), runtime, displayed.token(), this::closePicker);
            pickerBack.setEnabled(true);
            picker.start();
            refresh();
            return;
        }
        if (action != Action.HOLD && action != Action.RELEASE && action != Action.ENABLE_HANDS_FREE &&
                action != Action.DISABLE_HANDS_FREE) disposePicker();
        runtime.widgetAction(displayed.token(), action, feedback);
        refresh();
    }

    private void collapseAfterSend() {
        if (!resumed || !topResumed || !unlocked() || isFinishing()) return;
        moveTaskToBack(true);
    }

    @Override public void back() {
        if (picker != null && !picker.selecting()) closePicker(null);
    }

    private void disposePicker() {
        if (picker == null) return;
        picker.dispose();
        picker = null;
        pickerBack.setEnabled(false);
    }

    private void closePicker(String error) {
        disposePicker();
        refresh();
        if (started && unlocked()) showMessage(error);
    }

    private void showMessage(String message) {
        panel.removeCallbacks(clearMessage);
        panel.message(message);
        if (message != null) panel.postDelayed(clearMessage, 4000);
    }
}
