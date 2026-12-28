package dev.sedes.local;

import android.app.AppOpsManager;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.ComponentCallbacks;
import android.content.res.Configuration;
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
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.WindowManager.LayoutParams;
import android.view.WindowMetrics;
import android.widget.Toast;
import androidx.annotation.RequiresApi;
import dev.sedes.local.NativeVoiceRuntime.FloatingDisplay;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import org.json.JSONObject;

/** The user-requested floating controls and their transient mode menu. All window work is on main. */
@RequiresApi(30)
final class NativeVoiceOverlay implements NativeVoiceOverlayView.Listener, ComponentCallbacks {
    private final Context app;
    private final NativeVoiceRuntime runtime;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable observer = this::refresh;
    private final Runnable speechTimeout = this::close;
    private boolean awaitingSpeech;
    private final AppOpsManager.OnOpChangedListener permission = (op, name) -> main.post(observer);
    private final BroadcastReceiver screen = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            screenOff = Intent.ACTION_SCREEN_OFF.equals(intent.getAction());
            refresh();
        }
    };
    private String session;
    private long generation;
    private boolean screenOff, expanded, watching, registered, passive, quickStart;
    private NativeVoiceOverlayView bar;
    private NativeVoiceModeMenu menu;
    private NativeVoicePicker picker;
    private NativeVoiceControls.Feedback feedback;
    private Frame displayed;
    private JSONObject shown;
    private NativeVoiceOverlayHandle handle;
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
    NativeVoiceModeMenu menu() { return menu; }

    private static boolean off(JSONObject state) {
        return "off".equals(state.optJSONObject("settings").optString("audioMode"));
    }

    private void openControls() {
        boolean modes = off(runtime.overlaySnapshot());
        if (!expanded && !modes && !runtime.hideFloatingInApp()) expand();
        refresh();
        if (modes && menu == null && displayed != null && off(shown)) showMenu();
    }

    boolean show(String expectedSession) {
        if (expectedSession == null || !expectedSession.equals(runtime.overlaySession()) ||
                !Settings.canDrawOverlays(app) || !NativeVoiceControls.unlocked(app)) return false;
        if (expectedSession.equals(session)) {
            openControls();
            return session != null;
        }
        close();
        session = expectedSession;
        generation = runtime.widgetFrame().scope().connection();
        passive = runtime.widgetFrame().scope().session() == null;
        screenOff = false;
        movedAt = -1;
        try {
            IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            filter.addAction(Intent.ACTION_SCREEN_ON);
            filter.addAction(Intent.ACTION_USER_PRESENT);
            // All three broadcasts are protected. System UI can send USER_PRESENT from its own UID.
            app.registerReceiver(screen, filter);
            app.registerComponentCallbacks(this);
            registered = true;
            app.getSystemService(AppOpsManager.class).startWatchingMode(
                AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW, app.getPackageName(), permission);
            watching = true;
            runtime.observeFloating(observer);
            runtime.observeWidgetLookup(observer);
            openControls();
            return session != null;
        } catch (SecurityException | IllegalStateException unavailable) {
            close();
            return false;
        }
    }

    void close() {
        if (session == null) return;
        session = null;
        runtime.unobserveFloating(observer);
        runtime.unobserveWidgetLookup(observer);
        if (registered) {
            app.unregisterReceiver(screen);
            app.unregisterComponentCallbacks(this);
        }
        if (watching) app.getSystemService(AppOpsManager.class).stopWatchingMode(permission);
        registered = watching = false;
        main.removeCallbacks(observer);
        clearSpeechTimeout();
        hide();
    }

    private void hide() {
        if (handle != null) handle.cancel();
        handle = null;
        runtime.floatingVisibility(session == null ? FloatingDisplay.DISABLED : FloatingDisplay.HIDDEN);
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
        shown = null;
    }

    private void expand() {
        expanded = true;
        feedback = new NativeVoiceControls.Feedback(this::message, this::collapse);
        runtime.overlayExpanded(feedback, true);
    }

    private void detachControls() {
        expanded = false;
        disposeMenu();
        disposePicker();
        if (feedback != null) {
            runtime.overlayExpanded(feedback, false);
            feedback.detach();
            feedback = null;
        }
    }

    private void collapse() {
        if (!expanded && menu == null) return;
        detachControls();
        movedAt = SystemClock.elapsedRealtime();
        refresh();
    }

    private boolean unlocked() { return !screenOff && NativeVoiceControls.unlocked(app); }

    private boolean current(Frame frame, JSONObject state) {
        return session != null && session.equals(NativeVoiceRuntime.overlaySession(frame, state))
            && generation == frame.scope().connection() && Settings.canDrawOverlays(app);
    }

    private void clearSpeechTimeout() {
        if (awaitingSpeech) main.removeCallbacks(speechTimeout);
        awaitingSpeech = false;
    }

    // Off and Realtime keep the icon independently of the speech service. A replacement
    // speech session, losing the service or changing profile still closes the bar.
    private boolean followMode(Frame frame, JSONObject state) {
        if (generation != frame.scope().connection() || generation != state.optLong("connectionGeneration") ||
                !Settings.canDrawOverlays(app)) return false;
        String mode = state.optJSONObject("settings").optString("audioMode");
        boolean nextPassive = mode.equals("realtime") || mode.equals("off");
        if (!passive && !nextPassive) return false;
        String next = NativeVoiceRuntime.overlaySession(frame, state);
        if (next == null) {
            if (!passive || state.isNull("identity") || !(mode.equals("input") || mode.equals("speak")) ||
                    state.optString("phase").equals("error")) return false;
            // Closing call media and refreshing the catalog can each publish the new
            // speech mode before the service starts. Bound the entire gap, not each frame.
            if (!awaitingSpeech) main.postDelayed(speechTimeout, 20_000);
            awaitingSpeech = true;
            return true;
        }
        if (handle != null) handle.cancel();
        detachControls();
        movedAt = SystemClock.elapsedRealtime();
        session = next;
        passive = nextPassive;
        clearSpeechTimeout();
        return true;
    }

    private void refresh() {
        if (session == null) return;
        Frame next = runtime.widgetFrame();
        JSONObject state = runtime.overlaySnapshot();
        if (current(next, state)) clearSpeechTimeout();
        else if (!followMode(next, state)) { close(); return; }
        try {
            // Leave the owner, permission observer and normalized drag position intact. When
            // Sedes leaves the foreground, restore only the icon, never an open picker or mic.
            if (runtime.hideFloatingInApp()) { hide(); return; }
            if (!unlocked() || awaitingSpeech) {
                // Between calls there is no service. A cached process may have its unlock
                // broadcasts deferred. Keep only an inert icon behind the keyguard, with
                // no title, call state, listener for Send, or background status polling.
                if (!passive) { hide(); return; }
                if (bar == null) createWindow();
                handle.cancel();
                detachControls();
                runtime.floatingVisibility(FloatingDisplay.HIDDEN);
                displayed = null;
                shown = null;
                bar.render(NativeVoiceWidgetState.open("Open Sedes"), false, false, null, null, false);
                layout();
                return;
            }
            if (bar == null) createWindow();
            NativeVoiceOverlayState controls = NativeVoiceOverlayState.from(next, state);
            boolean start = !expanded && !passive && runtime.floatingTapToRecord() && next.accepts(next.token(), Action.START);
            if (displayed != null && (!displayed.token().equals(next.token()) ||
                    !NativeVoiceOverlayState.sameControls(shown, state) || quickStart != start)) {
                bar.cancelPresses();
                if (menu != null && (!displayed.token().equals(next.token()) ||
                        shown.optLong("settingsRevision") != state.optLong("settingsRevision") ||
                        shown.optJSONObject("realtime").optLong("generation") != state.optJSONObject("realtime").optLong("generation")))
                    disposeMenu();
            }
            quickStart = start;
            displayed = next;
            shown = state;
            bar.render(controls.view(), expanded, picker != null,
                controls.targetAction(), controls.realtime(), runtime.showFloatingCost());
            if (!expanded) bar.collapsedAction(quickStart);
            layout();
            runtime.floatingVisibility(FloatingDisplay.VISIBLE);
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
        NativeVoiceOverlayView root = new NativeVoiceOverlayView(new ContextThemeWrapper(window, R.style.VoiceOverlayTheme), this);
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
        handle = new NativeVoiceOverlayHandle(root.handle(), new NativeVoiceOverlayHandle.Listener() {
            @Override public void tap() {
                if (bar != root || displayed == null || !unlocked() || moving()) return;
                if (picker != null) back();
                else if (menu != null) back();
                else if (expanded || off(shown)) showMenu();
                else {
                    Frame tapped = displayed;
                    JSONObject previous = shown;
                    boolean record = quickStart;
                    movedAt = SystemClock.elapsedRealtime();
                    expand();
                    refresh();
                    if (record && expanded && displayed != null && runtime.floatingTapToRecord() &&
                            displayed.accepts(tapped.token(), Action.START) &&
                            previous.optLong("settingsRevision") == shown.optLong("settingsRevision"))
                        runtime.tapFloatingIcon(tapped, previous, feedback);
                }
            }
            @Override public void remove() {
                if (bar == root && unlocked()) close();
            }
            @Override public boolean canDrag() { return bar == root && picker == null && menu == null && unlocked(); }
            @Override public void dragBy(float dx, float dy) {
                // A few pixels of drift on a nearly full-width bar must not send the icon across the screen.
                if (spanX >= dp(56)) horizontal = Math.max(0, Math.min(1, horizontal + dx / spanX));
                if (spanY > 0) vertical = Math.max(0, Math.min(1, vertical + dy / spanY));
                refresh();
            }
            @Override public void dragEnd() { movedAt = SystemClock.elapsedRealtime(); }
        });
    }

    // Only the picker takes keyboard input. The rest of the display belongs to the app underneath.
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
        int previousY = params.y;
        params.x = gutter + Math.round(horizontal * spanX);
        params.y = gutter + (picker != null ? 0 : Math.round(vertical * spanY));
        params.flags = LayoutParams.FLAG_SECURE | LayoutParams.FLAG_NOT_TOUCH_MODAL;
        if (displayed == null) params.flags |= LayoutParams.FLAG_NOT_TOUCHABLE;
        if (picker == null) params.flags |= LayoutParams.FLAG_NOT_FOCUSABLE;
        if (expanded || menu != null) params.flags |= LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH;
        LayoutParams popup = menu == null ? null : menuBounds(width, height, gutter);
        // In landscape the menu can take the handle's former position under a second tap.
        if (menu != null && params.y != previousY) movedAt = SystemClock.elapsedRealtime();
        if (bar.getParent() == null) windows.addView(bar, params);
        else windows.updateViewLayout(bar, params);
        if (menu != null) {
            if (menu.getParent() == null) {
                windows.addView(menu, popup);
                if (Build.VERSION.SDK_INT >= 33) removeBack = registerBack(menu, this::back);
            } else windows.updateViewLayout(menu, popup);
        }
    }

    // Keep the touchable area tight around the two surfaces so the rest of the screen
    // still belongs to the app below. Move the bar only if the menu would run off screen.
    private LayoutParams menuBounds(int width, int height, int gutter) {
        LayoutParams popup = new LayoutParams(LayoutParams.TYPE_APPLICATION_OVERLAY,
            LayoutParams.FLAG_SECURE | LayoutParams.FLAG_NOT_TOUCH_MODAL | LayoutParams.FLAG_ALT_FOCUSABLE_IM,
            PixelFormat.TRANSLUCENT);
        popup.gravity = params.gravity;
        popup.setFitInsetsTypes(params.getFitInsetsTypes());
        popup.setTitle("Sedes Voice modes");
        int gap = dp(6);
        menu.measureWithin(width - gutter * 2, height - gutter * 2 - params.height - gap);
        popup.width = menu.getMeasuredWidth();
        popup.height = menu.getMeasuredHeight();
        int x = bar.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? params.x + params.width - popup.width : params.x;
        popup.x = Math.max(gutter, Math.min(x, width - gutter - popup.width));
        if (params.y * 2 + params.height <= height) {
            params.y = Math.min(params.y, height - gutter - popup.height - gap - params.height);
            popup.y = params.y + params.height + gap;
        } else {
            params.y = Math.max(params.y, gutter + popup.height + gap);
            popup.y = params.y - gap - popup.height;
        }
        return popup;
    }

    private void showMenu() {
        Frame opened = displayed;
        JSONObject state = shown;
        String active = state.optJSONObject("settings").optString("audioMode");
        NativeVoiceModeMenu.Surface surface = expanded ? NativeVoiceModeMenu.Surface.BAR : NativeVoiceModeMenu.Surface.ICON;
        menu = new NativeVoiceModeMenu(bar.getContext(), active, surface, (source, option) -> {
            if (menu != source || !unlocked() || moving()) return;
            if ("remove".equals(option)) { close(); return; }
            if ("collapse".equals(option)) {
                if (expanded) collapse();
                else back();
                return;
            }
            disposeMenu();
            if (!option.equals(active) && current(opened, state)) runtime.overlayMode(opened, state, option, feedback);
            refresh();
        }, this::back);
        bar.cancelPresses();
        refresh();
    }

    private void disposeMenu() {
        if (menu == null) return;
        if (removeBack != null) { removeBack.run(); removeBack = null; }
        movedAt = SystemClock.elapsedRealtime();
        menu.cancelPendingInputEvents();
        if (menu.getParent() != null) {
            try { windows.removeView(menu); }
            catch (IllegalArgumentException removed) { /* Removed along with the overlay. */ }
        }
        menu = null;
    }

    @Override public void onLowMemory() {}

    @Override public void onConfigurationChanged(Configuration configuration) {
        if (bar == null) return;
        handle.cancel();
        bar.cancelPresses();
        main.post(observer);
    }

    private int dp(int value) { return Math.round(value * bar.getResources().getDisplayMetrics().density); }
    private boolean moving() { return movedAt >= 0 && SystemClock.elapsedRealtime() - movedAt < 500; }

    @Override public void action(View source, Action action) {
        if (bar == null || !expanded || moving() || !unlocked()) return;
        if (menu != null) { back(); return; }
        Frame frame = runtime.widgetFrame();
        if (displayed == null || !current(frame, runtime.overlaySnapshot()) || !frame.token().equals(displayed.token())) { refresh(); return; }
        if (!bar.accept(source, action)) return;
        if (action == Action.PICK && picker != null) { back(); return; }
        if (!NativeVoiceOverlayState.from(displayed, shown).allows(action)) {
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
        } else if (action == Action.OPEN || action == Action.OPEN_SETTINGS || action == Action.OPEN_THREAD) {
            collapse();
            Intent open = switch (action) {
                case OPEN_SETTINGS -> FloatingVoicePlugin.controls(app);
                case OPEN_THREAD -> new Intent(app, MainActivity.class).setAction(NativeVoiceWidgetProvider.OPEN_THREAD)
                    .setIdentifier(frame.token()).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                default -> Intent.makeMainActivity(new ComponentName(app, MainActivity.class));
            };
            app.startActivity(open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } else {
            if (!action.keepsPickerOpen()) disposePicker();
            runtime.overlayAction(displayed, shown, action, feedback);
            if (action == Action.CAMERA) collapse();
            else refresh();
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
        if (menu != null) { disposeMenu(); refresh(); }
        else if (picker != null && !picker.selecting()) closePicker(null);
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
