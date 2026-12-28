package dev.sedes.local;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Rect;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.RotateDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.TextView;
import androidx.appcompat.content.res.AppCompatResources;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import dev.sedes.local.NativeVoiceWidgetViews.Icon;
import java.util.Locale;
import org.json.JSONObject;

/** A single floating window. Only the picker extends beyond the controls. */
final class NativeVoiceOverlayView extends FrameLayout {
    interface Listener {
        void action(View source, Action action);
        void back();
    }

    private final Listener listener;
    private final NativeVoiceControls.Bindings bindings;
    private final View bar, handle, target, detailRow;
    private final View[] actionSlots;
    private final ImageView badge;
    private final ImageButton home, locate, secondary, stop, primary;
    private final TextView title, status, cost;
    private final FrameLayout picker;
    private final RotateDrawable chevron = new RotateDrawable();
    private final Drawable settings;
    private final Runnable updateCost = this::renderCost;
    private NativeVoiceWidgetState state;
    private Indicator indicator;
    private Action targetAction;
    private CostClock clock;
    private boolean expanded, picking, showCost;

    NativeVoiceOverlayView(Context context, Listener listener) {
        super(context);
        this.listener = listener;
        setSaveFromParentEnabled(false);
        setImportantForAutofill(IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        setMotionEventSplittingEnabled(false);
        inflate(context, R.layout.voice_overlay_bar, this);
        bar = findViewById(R.id.voice_overlay_bar);
        handle = findViewById(R.id.voice_overlay_handle);
        // Reserve the handle alone for inward drags from either Back edge.
        handle.addOnLayoutChangeListener((view, l, t, r, b, oldL, oldT, oldR, oldB) ->
            view.setSystemGestureExclusionRects(java.util.List.of(new Rect(0, 0, r - l, b - t))));
        badge = findViewById(R.id.voice_overlay_badge);
        target = findViewById(R.id.voice_overlay_target);
        detailRow = findViewById(R.id.voice_overlay_detail);
        title = findViewById(R.id.voice_overlay_title);
        status = findViewById(R.id.voice_overlay_status);
        cost = findViewById(R.id.voice_overlay_cost);
        home = findViewById(R.id.voice_overlay_home);
        locate = findViewById(R.id.voice_overlay_locate);
        secondary = findViewById(R.id.voice_overlay_secondary);
        stop = findViewById(R.id.voice_overlay_stop);
        primary = findViewById(R.id.voice_overlay_primary);
        actionSlots = new View[] { locate, secondary, stop, primary };
        picker = findViewById(R.id.voice_overlay_picker);
        bindings = new NativeVoiceControls.Bindings(primary, target, listener::action);
        title.setPaddingRelative(0, Math.max(0, title.getLayoutParams().height - title.getLineHeight()), 0, 0);
        chevron.setDrawable(AppCompatResources.getDrawable(context, R.drawable.voice_widget_chevron).mutate());
        chevron.setToDegrees(180);
        chevron.setTint(0xffbcc3ce);
        settings = AppCompatResources.getDrawable(context, R.drawable.voice_overlay_bar_settings).mutate();
        settings.setTint(0xffbcc3ce);
        target.setOnLongClickListener(view -> {
            if (!view.isLongClickable()) return false;
            view.setPressed(false);
            listener.action(view, Action.OPEN_SETTINGS);
            return true;
        });
        target.setAccessibilityDelegate(new AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View view, AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(view, info);
                info.setClassName(Button.class.getName());
                if (view.isLongClickable()) info.addAction(new AccessibilityAction(AccessibilityNodeInfo.ACTION_LONG_CLICK,
                    context.getString(R.string.voice_overlay_bar_settings)));
            }
        });
        handle.setAccessibilityDelegate(new AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View view, AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(view, info);
                info.setClassName(Button.class.getName());
                info.addAction(new AccessibilityAction(AccessibilityNodeInfo.ACTION_LONG_CLICK,
                    context.getString(R.string.voice_overlay_bar_remove)));
            }
        });
        stop();
    }

    View handle() { return handle; }
    FrameLayout pickerHost() { return picker; }

    boolean positionPicker(int strip) {
        LayoutParams controls = (LayoutParams) bar.getLayoutParams();
        LayoutParams host = (LayoutParams) picker.getLayoutParams();
        int width = strip == 0 ? LayoutParams.MATCH_PARENT : strip;
        if (controls.width == width) return false;
        cancelPresses();
        controls.width = width;
        controls.gravity = Gravity.START | (strip == 0 ? Gravity.TOP : Gravity.CENTER_VERTICAL);
        host.topMargin = strip == 0 ? dp(68) : 0;
        host.setMarginStart(strip == 0 ? 0 : strip + dp(4));
        picker.setLayoutParams(host);
        bar.setLayoutParams(controls);
        return true;
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event);
        if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) listener.back();
        return true;
    }

    boolean accept(View source, Action action) {
        if (!expanded) return false;
        // Title taps and holds share the same 500ms guard, regardless of the tap destination.
        if (source == target && action == Action.OPEN_SETTINGS && source.isLongClickable() &&
                source.getTag() instanceof Action tap) return bindings.accept(source, tap);
        return bindings.accept(source, action);
    }

    void cancelPresses() {
        bindings.cancelPresses(this);
        handle.setPressed(false);
    }

    void stop() {
        cancelPresses();
        clearControls();
        bindings.clear();
        handle.setContentDescription(null);
        state = null;
        indicator = null;
        clock = null;
        targetAction = null;
        expanded = picking = showCost = false;
        setVisibility(INVISIBLE);
    }

    private void clearControls() {
        title.setText(null);
        status.setText(null);
        removeCallbacks(updateCost);
        cost.setText(null);
        cost.setContentDescription(null);
        cost.setVisibility(GONE);
        target.setLongClickable(false);
        picker.setVisibility(GONE);
        for (View view : new View[]{target, detailRow, home, locate, secondary, stop, primary}) {
            bindings.bind(view, null, null);
            view.setVisibility(GONE);
        }
    }

    void render(NativeVoiceWidgetState next, boolean expanded, boolean picking,
            Action targetAction, JSONObject realtime, boolean showCallCost) {
        CostClock current = CostClock.read(clock, realtime, SystemClock.elapsedRealtime());
        if (clock != current || showCost != (showCallCost && expanded)) {
            clock = current;
            showCost = showCallCost && expanded;
            renderCost();
        }
        Indicator indicator = indicator(next, realtime);
        if (next.equals(state) && indicator.equals(this.indicator) && this.expanded == expanded &&
                this.picking == picking && this.targetAction == targetAction) return;
        if (this.expanded != expanded || this.picking != picking || this.targetAction != targetAction) cancelPresses();
        this.expanded = expanded;
        this.picking = picking;
        this.targetAction = targetAction;
        this.indicator = indicator;
        state = next;
        setVisibility(VISIBLE);

        int accent = indicator.accent();
        String detail = next.handsFree() ? getContext().getString(R.string.voice_overlay_bar_hands_free_status, next.status()) : next.status();
        renderHandle(detail, realtime != null && indicator.active());
        if (!expanded) {
            clearControls();
            return;
        }
        picker.setVisibility(picking ? VISIBLE : GONE);
        target.setVisibility(VISIBLE);
        detailRow.setVisibility(VISIBLE);
        boolean canPick = picking || next.picking();
        boolean canOpen = realtime == null && next.allows(Action.OPEN_THREAD) && !picking;
        Action tap = canPick ? Action.PICK : canOpen ? Action.OPEN_THREAD : Action.OPEN_SETTINGS;
        String destination = next.title();
        if (picking) destination = getContext().getString(R.string.voice_overlay_bar_detail,
            getContext().getString(R.string.voice_overlay_bar_close), destination);
        else if (canPick) destination = getContext().getString(R.string.voice_widget_pick, destination);
        else if (tap == Action.OPEN_SETTINGS) destination = getContext().getString(R.string.voice_overlay_bar_detail,
            getContext().getString(R.string.voice_overlay_bar_settings), destination);
        String open = canOpen ? getContext().getString(R.string.voice_widget_open_thread, next.title(), detail) : null;
        bindings.bind(target, tap, tap == Action.OPEN_THREAD ? open
            : getContext().getString(R.string.voice_overlay_bar_detail, destination, detail));
        target.setLongClickable(true);
        bindings.bind(detailRow, canPick && canOpen ? Action.OPEN_THREAD : null, canPick && canOpen ? open : null);
        title.setText(next.title());
        chevron.setLevel(picking ? 10_000 : 0);
        title.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null,
            canPick ? chevron : tap == Action.OPEN_SETTINGS ? settings : null, null);
        status.setText(next.status());
        status.setTextColor(indicator.active() || realtime != null ? indicator.signal() : 0xffb8bec9);
        cost.setTextColor(indicator.signal());

        boolean hasHome = next.allows(Action.HOME);
        button(home, hasHome ? Action.HOME : targetAction, accent);
        button(locate, hasHome ? targetAction : null, accent);
        if (!hasHome && targetAction == null && next.leading() != Leading.NONE && next.leading() != Leading.OFF) {
            home.setVisibility(VISIBLE);
            home.setBackground(null);
            home.setImageResource(NativeVoiceWidgetViews.indicator(next.leading()));
            home.setImageTintList(ColorStateList.valueOf(indicator.signal()));
        }
        // GPT and Hang up share a physical slot so a second tap cannot end the new call.
        boolean gpt = next.secondary() == Action.CALL_GPT;
        button(secondary, gpt ? null : next.secondary(), accent);
        button(stop, gpt ? Action.CALL_GPT : next.stop(), accent);
        button(primary, next.primary(), accent);
        // Cancel must never move under Start or Send while the owner is checking the target.
        if (next.primary() == null && !gpt) primary.setVisibility(INVISIBLE);
        if (next.stop() == null && next.secondary() != null && !gpt) stop.setVisibility(INVISIBLE);
    }

    private record Indicator(int accent, int signal, int icon, boolean active) {}

    private Indicator indicator(NativeVoiceWidgetState next, JSONObject realtime) {
        if (next.leading() == Leading.OFF) {
            int gray = getContext().getColor(R.color.voice_overlay_off);
            return new Indicator(gray, gray, R.drawable.voice_overlay_bar_power, false);
        }
        int blue = getContext().getColor(R.color.voice_overlay_idle);
        if (realtime != null) {
            boolean active = "active".equals(realtime.optString("phase"));
            int color = active ? getContext().getColor(realtime.optBoolean("standby") ? R.color.voice_overlay_standby : R.color.voice_overlay_call) : blue;
            int icon = active && realtime.optBoolean("muted") ? R.drawable.camera_mic_off
                : active && realtime.optBoolean("videoSharing") ? R.drawable.voice_overlay_bar_camera : R.drawable.voice_overlay_bar_call;
            return new Indicator(color, color, icon, active);
        }
        // Preserve the purple Hands-free outline while the badge reports actual playback.
        int playback = getContext().getColor(R.color.voice_overlay_playback);
        int accent = next.handsFree() ? getContext().getColor(R.color.voice_overlay_bar_hands_free)
            : next.listening() ? 0xffff999d : next.speaking() ? playback : blue;
        int icon = next.handsFree() ? R.drawable.voice_overlay_bar_repeat
            : next.listening() ? R.drawable.camera_mic : R.drawable.voice_widget_speaking;
        return new Indicator(accent, next.speaking() ? playback : accent, icon,
            next.listening() || next.handsFree() || next.speaking());
    }

    void collapsedAction(boolean record) {
        int label = state.leading() == Leading.OFF ? R.string.voice_overlay_bar_modes :
            record ? R.string.voice_widget_start : R.string.voice_overlay_bar_expand;
        labelHandle(label, state.handsFree() ? getContext().getString(R.string.voice_overlay_bar_hands_free_status, state.status()) : state.status());
    }

    private void labelHandle(int label, String detail) {
        handle.setContentDescription(getContext().getString(R.string.voice_overlay_bar_detail, getContext().getString(label), detail));
    }

    private void renderHandle(String detail, boolean activeCall) {
        int size = dp(expanded ? 48 : 56);
        handle.getLayoutParams().width = handle.getLayoutParams().height = size;
        bar.getLayoutParams().height = dp(expanded ? 64 : 56);
        bar.setBackground(expanded ? surface(0xff1a1c20, indicator.active() ? indicator.accent() : 0xff484c54) : null);
        // Reserve five 48dp icons and a 48dp target, even with fractional display densities.
        int inset = expanded ? Math.min(dp(6), (dp(304) - 6 * dp(48)) / 2) : 0;
        bar.setPadding(inset, 0, inset, 0);
        GradientDrawable outline = surface(0xff23262d, expanded ? 0xff535965 : indicator.accent());
        if (!expanded && activeCall) outline.setStroke(dp(2), indicator.accent());
        handle.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33ffffff), outline, null));
        int label = picking ? R.string.voice_overlay_bar_close : expanded ? R.string.voice_overlay_bar_modes : R.string.voice_overlay_bar_expand;
        labelHandle(label, detail);
        badge.setBackground(surface(indicator.signal(), 0xff1a1c20));
        badge.setPadding(dp(4), dp(4), dp(4), dp(4));
        badge.setImageResource(indicator.icon());
        badge.setImageTintList(ColorStateList.valueOf(0xff1a1c20));
    }

    private Icon icon(Action action) {
        return switch (action) {
            case TARGET -> new Icon(R.drawable.voice_overlay_bar_locate, R.string.voice_overlay_bar_target);
            case RELEASE_TARGET -> new Icon(R.drawable.voice_overlay_bar_release, R.string.voice_overlay_bar_release);
            case CALL_GPT -> new Icon(R.drawable.voice_widget_speaking, R.string.voice_overlay_bar_call_gpt);
            case CALL_THREAD -> new Icon(R.drawable.voice_overlay_bar_call, R.string.voice_overlay_bar_call_thread);
            case MUTE -> new Icon(R.drawable.camera_mic, R.string.voice_overlay_bar_mute);
            case UNMUTE -> new Icon(R.drawable.camera_mic_off, R.string.voice_overlay_bar_unmute);
            case HANG_UP -> new Icon(R.drawable.camera_hang_up, R.string.voice_overlay_bar_hang_up);
            case CAMERA -> new Icon(R.drawable.voice_overlay_bar_camera, R.string.voice_overlay_bar_camera);
            case STOP_CAMERA -> new Icon(R.drawable.voice_overlay_bar_stop_camera, R.string.voice_overlay_bar_stop_camera);
            default -> NativeVoiceWidgetViews.icon(action, state);
        };
    }

    private void button(ImageButton button, Action action, int accent) {
        boolean missingThread = button == primary && state.secondary() == Action.CALL_GPT && action == null;
        boolean shown = action != null || missingThread;
        button.setVisibility(shown ? VISIBLE : GONE);
        button.setImportantForAccessibility(shown ? IMPORTANT_FOR_ACCESSIBILITY_YES : IMPORTANT_FOR_ACCESSIBILITY_NO);
        if (!shown) {
            bindings.bind(button, null, null);
            return;
        }
        Icon icon = icon(missingThread ? Action.CALL_THREAD : action);
        bindings.bind(button, action, button == primary ? state.longPress() : null, getContext().getString(icon.label()));
        button.setAlpha(missingThread ? .42f : 1f);
        boolean selected = action == Action.RELEASE || action == Action.STOP_CAMERA;
        int fill = action == Action.HANG_UP ? 0xffff999d : button == primary ? accent : selected ? 0xff25476e : 0xff34373d;
        int ink = button == primary || action == Action.HANG_UP ? 0xff1a1c20 : selected ? 0xffd5e9ff
            : action == Action.HOLD || action == Action.CALL_GPT ? 0xffacd0ff : 0xffeceef1;
        if (action == Action.UNMUTE) {
            fill = 0xff4b3920;
            ink = accent;
        }
        Drawable circle = new InsetDrawable(surface(fill, selected ? 0xff91beff : 0), dp(button == primary ? 2 : 4));
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(button == primary ? 0x33000000 : 0x33ffffff), circle, null));
        button.setImageResource(icon.drawable());
        button.setImageTintList(ColorStateList.valueOf(ink));
    }

    private GradientDrawable surface(int fill, int stroke) {
        GradientDrawable surface = new GradientDrawable();
        surface.setCornerRadius(dp(32));
        surface.setColor(fill);
        if (stroke != 0) surface.setStroke(dp(1), stroke);
        return surface;
    }

    // Match realtime-voice-cost.ts. Fold all elapsed phases before rounding, and keep the
    // monotonic epoch on repeated draws of the same published sample.
    record CostClock(long generation, long weighted, int rate, long sampledAt) {
        static CostClock read(CostClock previous, JSONObject call, long now) {
            if (call == null || !"active".equals(call.optString("phase"))) return null;
            JSONObject timing = call.optJSONObject("timing");
            if (timing == null) return null;
            long generation = call.optLong("generation");
            long weighted = timing.optLong("activeMilliseconds") * 5 + timing.optLong("standbyMilliseconds") * 2
                + timing.optLong("videoMilliseconds") * 2;
            int rate = call.optBoolean("standby") ? 2 : call.optBoolean("videoSharing") ? 7 : 5;
            if (previous != null && previous.generation == generation && previous.rate == rate && previous.weighted >= weighted)
                return previous;
            return new CostClock(generation, weighted, rate, now);
        }

        long at(long now) { return weighted + Math.max(0, now - sampledAt) * rate; }
    }

    @Override public void onVisibilityAggregated(boolean visible) {
        super.onVisibilityAggregated(visible);
        if (visible) renderCost();
        else removeCallbacks(updateCost);
    }

    private void renderCost() {
        removeCallbacks(updateCost);
        if (!showCost || clock == null) {
            cost.setVisibility(GONE);
            cost.setText(null);
            cost.setContentDescription(null);
            return;
        }
        long weighted = clock.at(SystemClock.elapsedRealtime());
        long cents = (weighted + 30_000) / 60_000;
        String amount = String.format(Locale.ROOT, "$%d.%02d", cents / 100, cents % 100);
        cost.setVisibility(VISIBLE);
        cost.setText(amount);
        cost.setContentDescription(getContext().getString(R.string.voice_overlay_bar_cost, amount));
        long remaining = cents * 60_000 + 30_000 - weighted;
        if (isShown()) postDelayed(updateCost, (remaining + clock.rate() - 1) / clock.rate());
    }

    @Override protected void onMeasure(int widthSpec, int heightSpec) {
        int width = bar.getLayoutParams().width;
        if (width == LayoutParams.MATCH_PARENT) width = MeasureSpec.getSize(widthSpec);
        width -= bar.getPaddingLeft() + bar.getPaddingRight() + dp(48);
        for (View view : actionSlots) if (view.getVisibility() != GONE) width -= dp(48);
        // On a narrow full recording row the default remains available in the thread picker.
        if (locate.getVisibility() == VISIBLE) home.setVisibility(width < 2 * dp(48) ? GONE : VISIBLE);
        super.onMeasure(widthSpec, heightSpec);
    }

    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
}
