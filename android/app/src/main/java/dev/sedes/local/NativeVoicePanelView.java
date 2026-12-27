package dev.sedes.local;

import android.animation.ValueAnimator;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.Shader;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.LayerDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.SystemClock;
import android.util.SparseArray;
import android.view.Gravity;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction;
import android.view.animation.LinearInterpolator;
import android.widget.Button;
import android.widget.Chronometer;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.TextView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Leading;

/** Voice controls for a resizable activity. The owner supplies all state except local presentation time. */
final class NativeVoicePanelView extends FrameLayout {
    interface Listener {
        void action(View source, Action action);
        void back();
    }

    private final Listener listener;
    private final SparseArray<NativeVoiceControls.Tap> taps = new SparseArray<>();
    private final Waveform waveform;
    private final View back, brand, rule, primary;
    private final ImageButton home, cancel, secondary;
    private final ImageView symbol;
    private final TextView heading, title, status, caption, message;
    private final Chronometer elapsed;
    private final FrameLayout picker;
    private final Drawable chevron;
    private NativeVoiceWidgetState state;
    private Action longPress;
    private boolean picking, keyboard;

    NativeVoicePanelView(Context context, Listener listener) {
        super(context);
        this.listener = listener;
        setBackgroundColor(0xff1a1c20);
        setSaveFromParentEnabled(false);
        setImportantForAutofill(IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        waveform = new Waveform(context);
        addView(waveform);
        inflate(context, R.layout.voice_panel, this);
        back = findViewById(R.id.voice_panel_back);
        brand = findViewById(R.id.voice_panel_brand);
        heading = findViewById(R.id.voice_panel_heading);
        rule = findViewById(R.id.voice_panel_rule);
        home = findViewById(R.id.voice_panel_home);
        title = findViewById(R.id.voice_panel_title);
        status = findViewById(R.id.voice_panel_status);
        elapsed = findViewById(R.id.voice_panel_elapsed);
        picker = findViewById(R.id.voice_panel_picker);
        primary = findViewById(R.id.voice_panel_primary);
        symbol = findViewById(R.id.voice_panel_symbol);
        caption = findViewById(R.id.voice_panel_caption);
        cancel = findViewById(R.id.voice_panel_cancel);
        secondary = findViewById(R.id.voice_panel_secondary);
        message = findViewById(R.id.voice_panel_message);
        chevron = context.getDrawable(R.drawable.voice_widget_chevron).mutate();
        chevron.setTint(0xffbcc3ce);
        chevron.setBounds(0, 0, dp(18), dp(18));
        back.setOnClickListener(view -> listener.back());
        primary.setAccessibilityDelegate(new AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View view, AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(view, info);
                info.setClassName(Button.class.getName());
                if (longPress != null) {
                    int label = switch (longPress) {
                        case START_HANDS_FREE -> R.string.voice_panel_start_hands_free;
                        case ENABLE_HANDS_FREE -> R.string.voice_panel_enable_hands_free;
                        case DISABLE_HANDS_FREE -> R.string.voice_panel_disable_hands_free;
                        default -> throw new IllegalStateException("Unexpected long press " + longPress);
                    };
                    info.addAction(new AccessibilityAction(AccessibilityNodeInfo.ACTION_LONG_CLICK, context.getString(label)));
                }
            }
        });
        ViewCompat.setOnApplyWindowInsetsListener(this, (view, insets) -> {
            Insets safe = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            boolean visible = insets.isVisible(WindowInsetsCompat.Type.ime());
            if (keyboard != visible) {
                cancelPresses();
                keyboard = visible;
                requestLayout();
            }
            setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return insets;
        });
        stop();
    }

    FrameLayout pickerHost() { return picker; }

    void message(String text) {
        message.setText(text);
        message.setVisibility(text == null ? GONE : VISIBLE);
    }

    void stop() {
        setVisibility(INVISIBLE);
        cancelPresses();
        for (View button : new View[]{title, home, primary, cancel, secondary}) bind(button, null, null);
        taps.clear();
        state = null;
        elapsed.stop();
        waveform.stop();
        title.setText(null);
        status.setText(null);
        status.setContentDescription(null);
        message(null);
    }

    void cancelPresses() {
        cancelPendingInputEvents();
        for (View button : new View[]{back, title, home, primary, cancel, secondary}) button.setPressed(false);
    }

    void render(NativeVoiceWidgetState next, long captureStartedElapsedMs, boolean picking) {
        boolean showTime = next.listening() && captureStartedElapsedMs > 0;
        if (showTime && elapsed.getBase() != captureStartedElapsedMs) elapsed.setBase(captureStartedElapsedMs);
        elapsed.setVisibility(showTime ? VISIBLE : GONE);
        if (showTime) elapsed.start();
        else elapsed.stop();
        if (next.equals(state) && this.picking == picking) return;
        if (this.picking != picking) cancelPresses();
        this.picking = picking;
        state = next;
        setVisibility(VISIBLE);
        back.setVisibility(picking ? VISIBLE : GONE);
        brand.setVisibility(picking ? GONE : VISIBLE);
        heading.setText(picking ? R.string.voice_widget_prompt : R.string.voice_panel_name);
        picker.setVisibility(picking ? VISIBLE : GONE);
        waveform.render(next, picking);

        boolean setup = next.primary() == Action.OPEN;
        title.setText(setup ? getContext().getString(R.string.voice_panel_session) : next.title());
        title.setCompoundDrawablesRelative(null, null, next.picking() ? chevron : null, null);
        bind(title, next.picking() ? Action.PICK : null,
            next.picking() ? getContext().getString(R.string.voice_widget_pick, next.title()) : null);
        String detail = next.status();
        if (setup && detail.equals(getContext().getString(R.string.voice_widget_open)))
            detail = getContext().getString(R.string.voice_panel_setup);
        // While listening the highlighted infinity button shows the hold, leaving room for the timer.
        if (next.primary() == Action.START && next.holdDefault())
            detail = getContext().getString(R.string.voice_panel_held, detail);
        status.setText(detail);
        int accent = getContext().getColor(R.color.voice_panel_hands_free);
        status.setTextColor(next.handsFree() ? accent : next.listening() ? 0xffff999d : 0xffb8bec9);
        status.setCompoundDrawablesRelativeWithIntrinsicBounds(next.handsFree() ? R.drawable.voice_panel_repeat : 0, 0, 0, 0);
        status.setContentDescription(next.handsFree() ? getContext().getString(R.string.voice_panel_hands_free_status, detail) : null);
        elapsed.setTextColor(next.handsFree() ? accent : 0xffff898d);
        side(home, next.leading() == Leading.HOME ? Action.HOME : null);
        if (next.leading() != Leading.HOME) {
            home.setImageResource(NativeVoiceWidgetViews.indicator(next.leading()));
            home.setImageTintList(ColorStateList.valueOf(next.handsFree() ? accent : 0xffacd0ff));
            home.setBackground(null);
            home.setVisibility(next.leading() == Leading.NONE ? GONE : VISIBLE);
        }

        // These slots never slide into one another, even while a lookup masks some actions.
        boolean playback = next.stop() == Action.STOP || next.stop() == Action.END
            || next.primary() == Action.RECORD || next.primary() == Action.LISTEN || next.secondary() == Action.SKIP;
        side(cancel, playback ? next.secondary() : next.stop());
        side(secondary, playback ? next.primary() : next.secondary());
        center(playback ? next.stop() : next.primary());
        requestLayout();
    }

    boolean accept(View source, Action action) {
        NativeVoiceControls.Tap tap = taps.get(source.getId());
        return tap != null && action != null && source.getVisibility() == VISIBLE &&
            (source.getTag() == action || source == primary && action == longPress) && tap.accept();
    }

    private void bind(View view, Action action, String description) {
        Action hold = view == primary && action != null ? state.longPress() : null;
        if (view.getTag() != action || view.isClickable() != (action != null) || view == primary && longPress != hold) {
            view.cancelPendingInputEvents();
            view.setPressed(false);
            NativeVoiceControls.Tap tap = taps.get(view.getId());
            if (tap == null) { tap = new NativeVoiceControls.Tap(); taps.put(view.getId(), tap); }
            tap.bind(action, SystemClock.elapsedRealtime());
            view.setTag(action);
            view.setOnClickListener(action == null ? null : button -> listener.action(button, action));
            if (view == primary) {
                longPress = hold;
                view.setOnLongClickListener(hold == null ? null : button -> {
                    // A release must never become Send, including when the owner rejects the hold.
                    button.setPressed(false);
                    listener.action(button, hold);
                    return true;
                });
                view.setLongClickable(hold != null);
            }
            view.setClickable(action != null);
            view.setFocusable(action != null);
        }
        view.setEnabled(view == title || action != null);
        view.setContentDescription(description);
    }

    private void side(ImageButton button, Action action) {
        button.setVisibility(action == null ? GONE : VISIBLE);
        button.setImportantForAccessibility(action == null ? IMPORTANT_FOR_ACCESSIBILITY_NO : IMPORTANT_FOR_ACCESSIBILITY_YES);
        if (action == null) {
            bind(button, null, null);
            return;
        }
        NativeVoiceWidgetViews.Icon icon = NativeVoiceWidgetViews.icon(action, state);
        bind(button, action, getContext().getString(icon.label()));
        boolean selected = action == Action.RELEASE;
        button.setImageResource(icon.drawable());
        // Keep listening remains a separate blue toggle, including during Hands-free.
        button.setImageTintList(ColorStateList.valueOf(selected ? 0xffd5e9ff : state.handsFree() ? 0xffeddcff : 0xffeceef1));
        GradientDrawable fill = circle(selected ? 0xff25476e : state.handsFree() ? 0xff42344f : button == home ? 0xff34373d : 0xff363940);
        if (selected) fill.setStroke(dp(1.5f), 0xff91beff);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33ffffff), fill, null));
    }

    private void center(Action action) {
        boolean red = state.listening();
        boolean purple = state.handsFree();
        boolean missing = state.picking() && !red && action == null;
        NativeVoiceWidgetViews.Icon icon = action == null ? null : NativeVoiceWidgetViews.icon(action, state);
        int label = action == Action.START ? R.string.voice_panel_speak
            : action == Action.SEND ? R.string.voice_panel_send
            : action == Action.END ? R.string.voice_panel_end_hands_free
            : icon != null ? icon.label() : missing ? R.string.voice_widget_prompt : 0;
        bind(primary, action, icon == null ? null : getContext().getString(icon.label()));
        primary.setAlpha(action == null ? .48f : 1f);
        caption.setText(label == 0 ? null : getContext().getString(label));
        caption.setTextColor(purple ? 0xffe6ceff : red ? 0xffffb9ba : 0xffd5e6fb);
        symbol.setImageResource(icon != null ? icon.drawable() : missing ? R.drawable.camera_mic : R.drawable.voice_widget_working);
        symbol.setImageTintList(ColorStateList.valueOf(purple ? 0xff361451 : red ? 0xff47090e : 0xff122a46));
        LayerDrawable halo = new LayerDrawable(new Drawable[]{
            circle(purple ? 0x0dcc8fff : red ? 0x0aff7e87 : 0x0a8ac0ff),
            new InsetDrawable(circle(purple ? 0x22c488ff : red ? 0x1fff7e87 : 0x1a85bcff), 10f / 144),
            new InsetDrawable(new RippleDrawable(ColorStateList.valueOf(0x33000000),
                circle(purple ? 0xffd2a7ff : red ? 0xffff9b9e : 0xffacd0ff), null), 18f / 144)
        });
        halo.setPaddingMode(LayerDrawable.PADDING_MODE_STACK);
        symbol.setBackground(halo);
    }

    private static GradientDrawable circle(int color) {
        GradientDrawable fill = new GradientDrawable();
        fill.setShape(GradientDrawable.OVAL);
        fill.setColor(color);
        return fill;
    }

    private int dp(float value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    // Anchor the target and actions to the system-sized window. Give the remaining space
    // to the waveform or picker. Above a keyboard, keep recording controls in the header.
    @Override protected void onMeasure(int widthSpec, int heightSpec) {
        setMeasuredDimension(MeasureSpec.getSize(widthSpec), MeasureSpec.getSize(heightSpec));
        if (state == null) return;
        int width = Math.max(0, getMeasuredWidth() - getPaddingLeft() - getPaddingRight());
        int height = Math.max(0, getMeasuredHeight() - getPaddingTop() - getPaddingBottom());
        int w = Math.min(dp(620), width), start = (width - w) / 2;
        int inset = w < dp(340) ? dp(12) : dp(20);
        int notice = message.getVisibility() == GONE ? 0 : 2 * message.getLineHeight() + dp(6);
        int labels = title.getLineHeight() + status.getLineHeight() + caption.getLineHeight();
        boolean compact = picking && (keyboard || height < dp(450) + labels + notice);
        boolean strip = compact && state.listening();
        int header = strip ? dp(64) : !picking && height < dp(345) ? 0 : height < dp(510) ? dp(52) : dp(65);
        int textStart = picking ? dp(63) : dp(51);
        place(brand, start + dp(18), (header - dp(24)) / 2, dp(24), header == 0 ? 0 : dp(24));
        place(back, start + dp(6), 0, dp(48), header);
        place(heading, start + textStart, 0, strip ? 0 : w - textStart - inset, header);
        place(rule, 0, header - dp(1), width, header == 0 ? 0 : dp(1));

        int clock = elapsed.getVisibility() == GONE ? 0
            : (int) Math.ceil(elapsed.getPaint().measureText(elapsed.getText().toString())) + dp(4);
        int y = header;
        if (compact) {
            place(home, 0, 0, 0, 0);
            place(title, 0, 0, 0, 0);
            place(status, 0, 0, 0, 0);
            if (strip) recordingStrip(start, w, header, clock);
            else {
                place(primary, 0, 0, 0, 0);
                place(cancel, 0, 0, 0, 0);
                place(secondary, 0, 0, 0, 0);
                place(elapsed, 0, 0, 0, 0);
            }
        } else {
            y = target(start, w, inset, header, clock, height < dp(500));
        }
        place(message, start + inset, y, w - 2 * inset, notice);
        y += notice;

        boolean split = !picking && height < dp(370) && w >= dp(440);
        int waves = split ? w / 3 : 0;
        int bottom = compact ? height : controls(start + waves, w - waves, height, y);
        place(waveform, start, y, split ? waves : w, (split ? height : bottom) - y);
        place(picker, start + inset, y + dp(2), w - 2 * inset, bottom - y - dp(6));
    }

    private int target(int start, int width, int inset, int header, int clock, boolean shortWindow) {
        int lead = width < dp(340) ? dp(48) : dp(52);
        int lines = title.getLineHeight() + dp(3) + status.getLineHeight();
        int row = Math.max(lead, lines);
        int tap = Math.max(title.getLineHeight(), dp(48));
        // Keep the chevron centered on the text while extending the tap target above it.
        title.setPaddingRelative(0, tap - title.getLineHeight(), 0, 0);
        int top = header + (shortWindow ? Math.max(dp(6), tap - title.getLineHeight()) : dp(23));
        int center = top + row / 2;
        int textX = inset + (state.leading() == Leading.NONE ? 0 : lead + (width < dp(340) ? dp(9) : dp(13)));
        int textW = width - textX - inset - (clock > 0 ? clock + dp(6) : 0);
        int titleBottom = center - lines / 2 + title.getLineHeight();
        place(home, start + inset, center - lead / 2, lead, lead);
        place(title, start + textX, titleBottom - tap, textW, tap);
        place(status, start + textX, titleBottom + dp(3), textW, status.getLineHeight());
        place(elapsed, start + width - inset - clock, top, clock, row);
        return top + row + (shortWindow ? dp(5) : dp(10));
    }

    private int controls(int start, int width, int height, int minTop) {
        int side = width < dp(300) ? dp(48) : width < dp(360) ? dp(56) : dp(64);
        int edge = Math.max(dp(8), Math.min(dp(36), (width - 2 * side - dp(172)) / 2));
        int main = width - 2 * (edge + side + dp(4));
        int size = Math.min(main, height < dp(350) ? dp(100) : height < dp(510) ? dp(120) : dp(144));
        int label = caption.getLineHeight() + dp(9);
        int bottom = height < dp(350) ? dp(8) : height < dp(510) ? dp(16) : dp(40);
        int room = height - minTop - bottom;
        if (room < label + side) label = 0;
        size = Math.max(side, Math.min(size, room - label));
        int top = height - bottom - label - size;
        place(cancel, start + edge, top + (size - side) / 2, side, side);
        place(secondary, start + width - edge - side, top + (size - side) / 2, side, side);
        placePrimary(start + edge + side + dp(4), top, main, size, label);
        return top;
    }

    private void recordingStrip(int start, int width, int header, int clock) {
        int side = dp(48), main = dp(60);
        boolean showHold = width >= dp(228) + clock;
        int left = start + width - side - main - (showHold ? side : 0) - dp(6);
        place(elapsed, start + dp(54), 0, left - start - dp(64), header);
        place(cancel, left, (header - side) / 2, side, side);
        placePrimary(left + side, (header - main) / 2, main, main, 0);
        place(secondary, left + side + main, (header - side) / 2, showHold ? side : 0, side);
    }

    private void placePrimary(int start, int top, int width, int size, int label) {
        symbol.getLayoutParams().width = symbol.getLayoutParams().height = size;
        int padding = Math.round(size * .344f);
        symbol.setPadding(padding, padding, padding, padding);
        place(primary, start, top, width, size + label);
    }

    private void place(View view, int start, int top, int width, int height) {
        if (view.getVisibility() == GONE) return;
        view.setVisibility(width > 0 && height > 0 ? VISIBLE : INVISIBLE);
        LayoutParams params = (LayoutParams) view.getLayoutParams();
        params.gravity = Gravity.START | Gravity.TOP;
        params.leftMargin = params.rightMargin = start;
        params.topMargin = top;
        view.measure(MeasureSpec.makeMeasureSpec(Math.max(0, width), view == title ? MeasureSpec.AT_MOST : MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(Math.max(0, height), MeasureSpec.EXACTLY));
    }

    /** Decorative phase animation. It never reads the microphone or audio levels. */
    private static final class Waveform extends View {
        private static final int[] HEIGHTS = {5,8,13,17,9,16,27,45,26,18,35,58,83,63,34,21,28,47,67,104,
            118,73,45,22,42,57,80,64,34,20,30,45,29,14,24,31,12,19,10,6};
        private final float density = getResources().getDisplayMetrics().density;
        private final Paint bars = new Paint(Paint.ANTI_ALIAS_FLAG), glow = new Paint();
        private final ValueAnimator pulse = ValueAnimator.ofFloat(0, 1);
        private boolean active;

        Waveform(Context context) {
            super(context);
            setId(R.id.voice_panel_waveform);
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
            bars.setStrokeCap(Paint.Cap.ROUND);
            pulse.setDuration(2520);
            pulse.setRepeatCount(ValueAnimator.INFINITE);
            pulse.setInterpolator(new LinearInterpolator());
            pulse.addUpdateListener(frame -> invalidate());
        }

        void render(NativeVoiceWidgetState state, boolean picking) {
            active = !picking && (state.listening() || state.leading() == Leading.SPEAKING || state.leading() == Leading.MIC_AND_SPEECH);
            bars.setColor(state.handsFree() ? 0xffcc9dff : state.listening() ? 0xffff898d : 0xff9bc2ef);
            int tint = state.handsFree() ? 0x22b068f7 : state.listening() ? 0x19ef646e : 0x1661a0f1;
            glow.setShader(new RadialGradient(0, 0, 1, tint, 0, Shader.TileMode.CLAMP));
            setVisibility(picking ? GONE : VISIBLE);
            if (!active) pulse.cancel();
            else if (isShown() && getWindowVisibility() == VISIBLE) start();
            invalidate();
        }

        @Override public void onVisibilityAggregated(boolean visible) {
            super.onVisibilityAggregated(visible);
            if (visible && active) start();
            else pulse.cancel();
        }

        void stop() {
            active = false;
            pulse.cancel();
        }

        private void start() {
            if (!pulse.isStarted() && ValueAnimator.areAnimatorsEnabled()) pulse.start();
        }

        @Override protected void onDraw(Canvas canvas) {
            float x = getWidth() * .5f, y = getHeight() * .5f;
            float width = Math.min(356 * density, getWidth() * .88f);
            float height = Math.min(118 * density, getHeight() * .73f);
            float step = width / HEIGHTS.length;
            if (height < 10 * density || step < 1) return;
            canvas.save();
            canvas.translate(x, y);
            canvas.scale(x, Math.min(y, 185 * density));
            canvas.drawCircle(0, 0, 1, glow);
            canvas.restore();
            float stroke = step * .56f;
            bars.setStrokeWidth(stroke);
            double phase = pulse.getAnimatedFraction() * 2 * Math.PI;
            for (int i = 0; i < HEIGHTS.length; i++) {
                double fade = .28 + .65 * Math.sin((i + 1) * Math.PI / (HEIGHTS.length + 1));
                double scale = pulse.isStarted() ? .78 + .52 * Math.sin(phase * (2 + i % 4) + i * 2.7) : 1;
                float half = Math.max(.5f, (float) (height * HEIGHTS[i] / 118 * scale - stroke) / 2);
                float at = x - width / 2 + (i + .5f) * step;
                bars.setAlpha(active ? 242 : (int) (255 * fade));
                canvas.drawLine(at, y - half, at, y + half, bars);
            }
        }
    }
}
