package dev.sedes.local;

import android.app.AppOpsManager;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Insets;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.ContextThemeWrapper;
import android.view.Display;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.WindowManager.LayoutParams;
import android.view.WindowMetrics;
import android.widget.Toast;
import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Frame;

/** A single, user-requested window owned by the live voice service. All window work is on main. */
@RequiresApi(30)
final class NativeVoiceOverlay implements NativeVoiceOverlayView.Listener {
    private final Context app;
    private final NativeVoiceRuntime runtime;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable observer = this::refresh;
    private final AppOpsManager.OnOpChangedListener permission = (op, name) -> main.post(observer);
    private final BroadcastReceiver screen = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            screenOff = Intent.ACTION_SCREEN_OFF.equals(intent.getAction());
            refresh();
        }
    };
    private String session;
    private long generation;
    private boolean screenOff, expanded, watching, registered;
    private NativeVoiceOverlayView bar;
    private NativeVoicePicker picker;
    private NativeVoiceControls.Feedback feedback;
    private Frame displayed;
    private WindowManager windows;
    private LayoutParams params;
    private Runnable removeBack;
    private int imeOverlap = -1, spanX, spanY;
    private float horizontal = 1f, vertical = .42f;
    private long movedAt = -1;

    NativeVoiceOverlay(Context context, NativeVoiceRuntime runtime) {
        app = context.getApplicationContext();
        this.runtime = runtime;
    }

    NativeVoiceOverlayView view() { return bar; }

    boolean show(String expectedSession) {
        if (expectedSession == null || !expectedSession.equals(runtime.overlaySession()) ||
                !Settings.canDrawOverlays(app) || !NativeVoiceControls.unlocked(app)) return false;
        if (expectedSession.equals(session) && bar != null) {
            if (!expanded) expand();
            refresh();
            return bar != null;
        }
        close();
        session = expectedSession;
        generation = runtime.widgetFrame().scope().connection();
        screenOff = false;
        movedAt = -1;
        try {
            IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            filter.addAction(Intent.ACTION_SCREEN_ON);
            filter.addAction(Intent.ACTION_USER_PRESENT);
            ContextCompat.registerReceiver(app, screen, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
            registered = true;
            app.getSystemService(AppOpsManager.class).startWatchingMode(
                AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW, app.getPackageName(), permission);
            watching = true;
            runtime.observeWidget(observer);
            runtime.observeWidgetLookup(observer);
            expand();
            refresh();
            return bar != null;
        } catch (SecurityException | IllegalStateException unavailable) {
            close();
            return false;
        }
    }

    void close() {
        if (session == null) return;
        session = null;
        runtime.unobserveWidget(observer);
        runtime.unobserveWidgetLookup(observer);
        if (registered) app.unregisterReceiver(screen);
        if (watching) app.getSystemService(AppOpsManager.class).stopWatchingMode(permission);
        registered = watching = false;
        main.removeCallbacks(observer);
        hide();
    }

    private void hide() {
        detachControls();
        if (bar != null) {
            bar.stop();
            if (bar.getParent() != null) {
                try { windows.removeView(bar); }
                catch (IllegalArgumentException removed) { /* Permission revoked by the window manager. */ }
            }
        }
        bar = null;
        windows = null;
        params = null;
        imeOverlap = -1;
        displayed = null;
    }

    private void expand() {
        expanded = true;
        feedback = new NativeVoiceControls.Feedback(this::message, this::collapse);
        NativeVoiceRuntime.panelFocused(feedback, true);
    }

    private void detachControls() {
        expanded = false;
        disposePicker();
        if (feedback != null) {
            NativeVoiceRuntime.panelFocused(feedback, false);
            feedback.detach();
            feedback = null;
        }
    }

    private void collapse() {
        if (!expanded) return;
        detachControls();
        movedAt = SystemClock.elapsedRealtime();
        refresh();
    }

    private boolean unlocked() { return !screenOff && NativeVoiceControls.unlocked(app); }

    private boolean current(Frame frame) {
        return session != null && session.equals(runtime.overlaySession()) && session.equals(frame.scope().session())
            && generation == frame.scope().connection() && Settings.canDrawOverlays(app);
    }

    private void refresh() {
        if (session == null) return;
        Frame next = runtime.widgetFrame();
        if (!current(next)) { close(); return; }
        if (!unlocked()) { hide(); return; }
        try {
            if (bar == null) createWindow();
            if (displayed != null && !displayed.token().equals(next.token())) bar.cancelPresses();
            displayed = next;
            bar.render(next.view(), next.captureStartedElapsedMs(), expanded, picker != null);
            layout();
        } catch (WindowManager.BadTokenException | WindowManager.InvalidDisplayException |
                IllegalArgumentException | SecurityException unavailable) {
            // Settings can revoke access between canDrawOverlays and the window transaction.
            close();
        }
    }

    private void createWindow() {
        Display display = app.getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
        if (display == null) throw new WindowManager.InvalidDisplayException();
        Context window = app.createDisplayContext(display).createWindowContext(LayoutParams.TYPE_APPLICATION_OVERLAY, null);
        windows = window.getSystemService(WindowManager.class);
        params = new LayoutParams(LayoutParams.TYPE_APPLICATION_OVERLAY, 0, PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.TOP | Gravity.LEFT;
        params.setFitInsetsTypes(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
        params.softInputMode = LayoutParams.SOFT_INPUT_ADJUST_NOTHING;
        params.setTitle("Sedes Voice");
        NativeVoiceOverlayView root = new NativeVoiceOverlayView(new ContextThemeWrapper(window, R.style.VoicePanelTheme), this);
        bar = root;
        root.setFilterTouchesWhenObscured(true);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            int ime = WindowInsets.Type.ime();
            int overlap = insets.isVisible(ime) ? insets.getInsets(ime).bottom : -1;
            if (bar == view && imeOverlap != overlap) {
                imeOverlap = overlap;
                if (picker != null) main.post(observer);
            }
            return insets;
        });
        root.setOnTouchListener((view, event) -> {
            if (bar != view || event.getActionMasked() != MotionEvent.ACTION_OUTSIDE) return false;
            collapse();
            return true;
        });
        root.handle().setOnTouchListener(new Drag());
        root.handle().setOnClickListener(button -> {
            if (bar != root || !unlocked() || moving()) return;
            if (picker != null) back();
            else if (expanded) collapse();
            else {
                movedAt = SystemClock.elapsedRealtime();
                expand();
                refresh();
            }
        });
        root.handle().setOnLongClickListener(button -> {
            if (bar == root) close();
            return true;
        });
    }

    // Only the picker takes keyboard focus. The rest of the display belongs to the app underneath.
    private void layout() {
        WindowMetrics metrics = windows.getCurrentWindowMetrics();
        Insets safe = metrics.getWindowInsets().getInsetsIgnoringVisibility(
            WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
        int width = metrics.getBounds().width() - safe.left - safe.right;
        // The view reports only overlap, which drops to zero when the picker fits above the IME.
        // Use the window context's full display area for both bounds and insets so resizing settles.
        int ime = picker == null ? 0 : metrics.getWindowInsets().getInsets(WindowInsets.Type.ime()).bottom;
        int height = metrics.getBounds().height() - safe.top - Math.max(safe.bottom, ime);
        final int gutter = Math.max(0, Math.min(dp(8), (width - dp(304)) / 2));
        // A landscape keyboard can leave room for just one row. Keep both recording controls
        // and search in that row, without recreating the focused editor.
        boolean inline = picker != null && height - 2 * gutter < dp(216) && width - 2 * gutter >= dp(560);
        params.width = Math.min(width - 2 * gutter, dp(inline ? 840 : expanded ? 414 : 56));
        params.height = picker != null ? Math.max(dp(64), Math.min(dp(inline ? 88 : 396), height - 2 * gutter))
            : dp(expanded ? 64 : 56);
        int strip = inline ? Math.max(dp(304), Math.round(params.width * .46f)) : 0;
        if (bar.positionPicker(strip)) movedAt = SystemClock.elapsedRealtime();
        if (picker != null) picker.inlineSearch(inline ? Math.round((params.width - strip) * .38f) : 0);
        spanX = Math.max(0, width - params.width - 2 * gutter);
        spanY = Math.max(0, height - params.height - 2 * gutter);
        params.x = gutter + Math.round(horizontal * spanX);
        params.y = gutter + (picker != null ? 0 : Math.round(vertical * spanY));
        params.flags = LayoutParams.FLAG_SECURE | LayoutParams.FLAG_NOT_TOUCH_MODAL;
        if (picker == null) params.flags |= LayoutParams.FLAG_NOT_FOCUSABLE;
        if (expanded) params.flags |= LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH;
        if (bar.getParent() == null) windows.addView(bar, params);
        else windows.updateViewLayout(bar, params);
    }

    void configurationChanged() {
        if (bar == null) return;
        bar.cancelPresses();
        main.post(observer);
    }

    private int dp(int value) { return Math.round(value * bar.getResources().getDisplayMetrics().density); }
    private boolean moving() { return movedAt >= 0 && SystemClock.elapsedRealtime() - movedAt < 500; }

    private final class Drag implements View.OnTouchListener {
        private float downX, downY, startX, startY;
        private boolean dragging;

        @Override public boolean onTouch(View handle, MotionEvent event) {
            if (bar == null || handle != bar.handle() || picker != null) return false;
            float dx = event.getRawX() - downX, dy = event.getRawY() - downY;
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN -> {
                    dragging = false;
                    downX = event.getRawX(); downY = event.getRawY();
                    startX = horizontal; startY = vertical;
                }
                case MotionEvent.ACTION_MOVE -> {
                    if (!dragging && Math.hypot(dx, dy) > ViewConfiguration.get(handle.getContext()).getScaledTouchSlop()) {
                        dragging = true;
                        handle.cancelLongPress();
                        handle.setPressed(false);
                    }
                    if (dragging) {
                        if (spanX > 0) horizontal = Math.max(0, Math.min(1, startX + dx / spanX));
                        if (spanY > 0) vertical = Math.max(0, Math.min(1, startY + dy / spanY));
                        refresh();
                    }
                }
                case MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (dragging) movedAt = SystemClock.elapsedRealtime();
                }
            }
            return dragging;
        }
    }

    @Override public void action(View source, Action action) {
        if (bar == null || !expanded || moving() || !unlocked()) return;
        Frame frame = runtime.widgetFrame();
        if (displayed == null || !current(frame) || !frame.token().equals(displayed.token())) { refresh(); return; }
        if (!bar.accept(source, action)) return;
        if (action == Action.PICK && picker != null) { back(); return; }
        if (action == Action.OPEN ? frame.view().primary() != Action.OPEN : !frame.accepts(displayed.token(), action)) {
            refresh();
            return;
        }
        if (action == Action.PICK) {
            picker = new NativeVoicePicker(bar.getContext(), bar.pickerHost(), runtime, frame.token(), this::closePicker);
            picker.guardSelection(this::moving);
            movedAt = SystemClock.elapsedRealtime();
            refresh();
            if (picker == null) return;
            if (Build.VERSION.SDK_INT >= 33) removeBack = registerBack(bar, this::back);
            picker.start();
        } else if (action == Action.OPEN) {
            collapse();
            app.startActivity(Intent.makeMainActivity(new ComponentName(app, MainActivity.class))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } else {
            if (!action.keepsPickerOpen()) disposePicker();
            runtime.widgetAction(frame.token(), action, feedback);
            refresh();
        }
    }

    @RequiresApi(33)
    private static Runnable registerBack(View owner, Runnable closePicker) {
        android.window.OnBackInvokedDispatcher dispatcher = owner.findOnBackInvokedDispatcher();
        if (dispatcher == null) return null;
        android.window.OnBackInvokedCallback callback = closePicker::run;
        dispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
        return () -> dispatcher.unregisterOnBackInvokedCallback(callback);
    }

    @Override public void back() {
        if (picker != null && !picker.selecting()) closePicker(null);
    }

    private void disposePicker() {
        if (removeBack != null) { removeBack.run(); removeBack = null; }
        if (picker != null) {
            movedAt = SystemClock.elapsedRealtime();
            picker.dispose();
            picker = null;
        }
    }

    private void closePicker(String error) {
        disposePicker();
        refresh();
        if (error != null) message(error);
    }

    private void message(String text) {
        if (bar != null && unlocked()) Toast.makeText(app, text, Toast.LENGTH_SHORT).show();
    }
}
