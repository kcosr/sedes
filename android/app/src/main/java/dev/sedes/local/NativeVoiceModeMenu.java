package dev.sedes.local;

import android.content.Context;
import android.content.res.ColorStateList;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.CheckedTextView;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.function.BiConsumer;

/** A compact voice mode chooser for the floating controls. */
final class NativeVoiceModeMenu extends ScrollView {
    static final int WIDTH_DP = 244, HEIGHT_DP = 308;
    private final Runnable back;

    NativeVoiceModeMenu(Context context, String current, boolean expanded,
            BiConsumer<NativeVoiceModeMenu, String> choose, Runnable back) {
        super(context);
        this.back = back;
        setFilterTouchesWhenObscured(true);
        setSaveFromParentEnabled(false);
        setMotionEventSplittingEnabled(false);
        setAccessibilityPaneTitle(context.getString(R.string.voice_mode_menu_title));
        setBackgroundResource(R.drawable.voice_overlay_bar_picker);
        setClipToOutline(true);
        inflate(context, R.layout.voice_mode_menu, this);
        ViewGroup rows = (ViewGroup) getChildAt(0);
        for (int i = 0; i < rows.getChildCount(); i++) {
            if (!(rows.getChildAt(i) instanceof TextView item)) continue;
            String option = (String) item.getTag();
            if (!expanded && "collapse".equals(option)) item.setText(R.string.voice_mode_menu_close);
            if (item instanceof CheckedTextView row && option.equals(current)) {
                int accent = context.getColor(R.color.voice_shortcut_accent);
                row.setChecked(true);
                row.setActivated(true);
                row.setTextColor(accent);
                row.setCompoundDrawableTintList(ColorStateList.valueOf(accent));
                // CheckedTextView replaces its minimum height with the icon's height.
                int targetHeight = row.getMinHeight();
                row.setCheckMarkDrawable(R.drawable.voice_picker_check);
                row.setMinHeight(targetHeight);
            }
            item.setOnClickListener(view -> choose.accept(this, option));
        }
    }

    View option(String mode) { return findViewWithTag(mode); }

    @Override protected void onMeasure(int width, int height) {
        super.onMeasure(capped(width, WIDTH_DP), capped(height, HEIGHT_DP));
    }

    private int capped(int spec, int dp) {
        int limit = Math.round(dp * getResources().getDisplayMetrics().density);
        int mode = MeasureSpec.getMode(spec);
        if (mode != MeasureSpec.UNSPECIFIED) limit = Math.min(limit, MeasureSpec.getSize(spec));
        return MeasureSpec.makeMeasureSpec(limit, MeasureSpec.EXACTLY);
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event);
        if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) back.run();
        return true;
    }
}
