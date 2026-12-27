package dev.sedes.local;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.RotateDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction;
import android.widget.Button;
import android.widget.Chronometer;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.TextView;
import androidx.appcompat.content.res.AppCompatResources;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Leading;

/** The voice service positions this single window. Only the picker extends below the controls. */
final class NativeVoiceOverlayView extends FrameLayout {
    interface Listener {
        void action(View source, Action action);
        void back();
    }

    private final Listener listener;
    private final NativeVoiceControls.Bindings bindings;
    private final View bar, handle, target;
    private final ImageView badge;
    private final ImageButton home, secondary, stop, primary;
    private final TextView title, status;
    private final Chronometer elapsed;
    private final FrameLayout picker;
    private final RotateDrawable chevron = new RotateDrawable();
    private NativeVoiceWidgetState state;
    private boolean expanded, picking;

    NativeVoiceOverlayView(Context context, Listener listener) {
        super(context);
        this.listener = listener;
        setSaveFromParentEnabled(false);
        setImportantForAutofill(IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        setMotionEventSplittingEnabled(false);
        inflate(context, R.layout.voice_overlay_bar, this);
        bar = findViewById(R.id.voice_overlay_bar);
        handle = findViewById(R.id.voice_overlay_handle);
        badge = findViewById(R.id.voice_overlay_badge);
        target = findViewById(R.id.voice_overlay_target);
        title = findViewById(R.id.voice_overlay_title);
        status = findViewById(R.id.voice_overlay_status);
        elapsed = findViewById(R.id.voice_overlay_elapsed);
        home = findViewById(R.id.voice_overlay_home);
        secondary = findViewById(R.id.voice_overlay_secondary);
        stop = findViewById(R.id.voice_overlay_stop);
        primary = findViewById(R.id.voice_overlay_primary);
        picker = findViewById(R.id.voice_overlay_picker);
        bindings = new NativeVoiceControls.Bindings(primary, target, listener::action);
        title.setPaddingRelative(0, Math.max(0, title.getLayoutParams().height - title.getLineHeight()), 0, 0);
        chevron.setDrawable(AppCompatResources.getDrawable(context, R.drawable.voice_widget_chevron).mutate());
        chevron.setToDegrees(180);
        chevron.setTint(0xffbcc3ce);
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

    boolean accept(View source, Action action) { return expanded && bindings.accept(source, action); }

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
        expanded = picking = false;
        setVisibility(INVISIBLE);
    }

    private void clearControls() {
        elapsed.stop();
        elapsed.setVisibility(GONE);
        title.setText(null);
        status.setText(null);
        picker.setVisibility(GONE);
        for (View view : new View[]{target, home, secondary, stop, primary}) {
            bindings.bind(view, null, null);
            view.setVisibility(GONE);
        }
    }

    void render(NativeVoiceWidgetState next, long captureStartedElapsedMs, boolean expanded, boolean picking) {
        boolean timed = expanded && next.listening() && captureStartedElapsedMs > 0;
        if (timed && elapsed.getBase() != captureStartedElapsedMs) elapsed.setBase(captureStartedElapsedMs);
        elapsed.setVisibility(timed ? VISIBLE : GONE);
        if (timed) elapsed.start();
        else elapsed.stop();
        if (next.equals(state) && this.expanded == expanded && this.picking == picking) return;
        if (this.expanded != expanded || this.picking != picking) cancelPresses();
        this.expanded = expanded;
        this.picking = picking;
        state = next;
        setVisibility(VISIBLE);

        int accent = next.handsFree() ? getContext().getColor(R.color.voice_panel_hands_free)
            : next.listening() ? 0xffff999d : 0xffacd0ff;
        String detail = next.handsFree() ? getContext().getString(R.string.voice_panel_hands_free_status, next.status()) : next.status();
        renderHandle(accent, detail);
        if (!expanded) {
            clearControls();
            return;
        }
        picker.setVisibility(picking ? VISIBLE : GONE);
        target.setVisibility(VISIBLE);
        boolean canPick = picking || next.picking();
        String destination = next.title();
        if (picking) destination = getContext().getString(R.string.voice_overlay_bar_detail,
            getContext().getString(R.string.voice_overlay_bar_close), destination);
        else if (canPick) destination = getContext().getString(R.string.voice_widget_pick, destination);
        bindings.bind(target, canPick ? Action.PICK : null, getContext().getString(R.string.voice_overlay_bar_detail, destination, detail));
        title.setText(next.title());
        chevron.setLevel(picking ? 10_000 : 0);
        title.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, canPick ? chevron : null, null);
        status.setText(next.status());
        status.setTextColor(next.handsFree() || next.listening() ? accent : 0xffb8bec9);
        elapsed.setTextColor(accent);

        button(home, next.allows(Action.HOME) ? Action.HOME : null, accent);
        if (next.leading() != Leading.HOME && next.leading() != Leading.NONE) {
            home.setVisibility(VISIBLE);
            home.setBackground(null);
            home.setImageResource(NativeVoiceWidgetViews.indicator(next.leading()));
            home.setImageTintList(ColorStateList.valueOf(accent));
        }
        button(secondary, next.secondary(), accent);
        button(stop, next.stop(), accent);
        button(primary, next.primary(), accent);
        // Cancel must never move under Start or Send while the owner is checking the target.
        if (next.primary() == null) primary.setVisibility(INVISIBLE);
        if (next.stop() == null && next.secondary() != null) stop.setVisibility(INVISIBLE);
    }

    private void renderHandle(int accent, String detail) {
        int size = dp(expanded ? 48 : 56);
        handle.getLayoutParams().width = handle.getLayoutParams().height = size;
        bar.getLayoutParams().height = dp(expanded ? 64 : 56);
        boolean active = state.listening() || state.handsFree();
        bar.setBackground(expanded ? surface(0xff1a1c20, active ? accent : 0xff484c54) : null);
        // Reserve five 48dp icons and a 48dp target, even with fractional display densities.
        int inset = expanded ? Math.min(dp(6), (dp(304) - 6 * dp(48)) / 2) : 0;
        bar.setPadding(inset, 0, inset, 0);
        handle.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33ffffff),
            surface(0xff23262d, expanded ? 0xff535965 : accent), null));
        int label = picking ? R.string.voice_overlay_bar_close : expanded ? R.string.voice_overlay_bar_collapse : R.string.voice_overlay_bar_expand;
        handle.setContentDescription(getContext().getString(R.string.voice_overlay_bar_detail, getContext().getString(label), detail));
        badge.setBackground(surface(accent, 0xff1a1c20));
        badge.setPadding(dp(4), dp(4), dp(4), dp(4));
        badge.setImageResource(state.handsFree() ? R.drawable.voice_panel_repeat
            : state.listening() ? R.drawable.camera_mic : R.drawable.voice_widget_speaking);
        badge.setImageTintList(ColorStateList.valueOf(0xff1a1c20));
    }

    private void button(ImageButton button, Action action, int accent) {
        button.setVisibility(action == null ? GONE : VISIBLE);
        button.setImportantForAccessibility(action == null ? IMPORTANT_FOR_ACCESSIBILITY_NO : IMPORTANT_FOR_ACCESSIBILITY_YES);
        if (action == null) {
            bindings.bind(button, null, null);
            return;
        }
        NativeVoiceWidgetViews.Icon icon = NativeVoiceWidgetViews.icon(action, state);
        bindings.bind(button, action, button == primary ? state.longPress() : null, getContext().getString(icon.label()));
        boolean held = action == Action.RELEASE;
        int fill = button == primary ? accent : held ? 0xff25476e : 0xff34373d;
        int ink = button == primary ? 0xff1a1c20 : held ? 0xffd5e9ff : action == Action.HOLD ? 0xffacd0ff : 0xffeceef1;
        Drawable circle = new InsetDrawable(surface(fill, held ? 0xff91beff : 0), dp(button == primary ? 2 : 4));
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

    // The timer takes precedence when the full row of recording controls leaves only one short line.
    @Override protected void onMeasure(int widthSpec, int heightSpec) {
        boolean showStatus = elapsed.getVisibility() != VISIBLE;
        if (!showStatus) {
            int width = bar.getLayoutParams().width;
            if (width == LayoutParams.MATCH_PARENT) width = MeasureSpec.getSize(widthSpec);
            width -= bar.getPaddingLeft() + bar.getPaddingRight() + dp(48);
            for (View view : new View[]{home, secondary, stop, primary}) if (view.getVisibility() != GONE) width -= dp(48);
            showStatus = width >= dp(68) + elapsed.getPaint().measureText(elapsed.getText().toString());
        }
        status.setVisibility(showStatus ? VISIBLE : GONE);
        super.onMeasure(widthSpec, heightSpec);
    }

    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
}
