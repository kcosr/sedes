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

/** One checked mode menu for the launcher and floating controls. */
final class NativeVoiceModeMenu extends ScrollView {
    enum Surface { WIDGET, ICON, BAR }
    private final Runnable back;

    NativeVoiceModeMenu(Context context, String current, Surface surface,
            BiConsumer<NativeVoiceModeMenu, String> choose, Runnable back) {
        super(context);
        this.back = back;
        // Resolve start icons before the first measurement, while the menu is still unattached.
        setLayoutDirection(context.getResources().getConfiguration().getLayoutDirection());
        setFilterTouchesWhenObscured(true);
        setSaveFromParentEnabled(false);
        setMotionEventSplittingEnabled(false);
        setOverScrollMode(OVER_SCROLL_IF_CONTENT_SCROLLS);
        setAccessibilityPaneTitle(context.getString(R.string.voice_mode_menu_title));
        setBackgroundResource(R.drawable.voice_overlay_bar_picker);
        setClipToOutline(true);
        inflate(context, R.layout.voice_mode_menu, this);
        ViewGroup rows = (ViewGroup) getChildAt(0);
        for (int i = 0; i < rows.getChildCount(); i++) {
            if (surface == Surface.WIDGET && !(rows.getChildAt(i) instanceof CheckedTextView)) {
                rows.getChildAt(i).setVisibility(GONE);
                continue;
            }
            if (!(rows.getChildAt(i) instanceof TextView item)) continue;
            String option = (String) item.getTag();
            if (surface == Surface.ICON && "collapse".equals(option)) item.setText(R.string.voice_mode_menu_close);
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

    // Let the labels widen the menu before wrapping. Only scroll if the rows outgrow the screen.
    void measureWithin(int width, int height) {
        measure(MeasureSpec.makeMeasureSpec(Math.max(1, width), MeasureSpec.AT_MOST),
            MeasureSpec.makeMeasureSpec(Math.max(1, height), MeasureSpec.AT_MOST));
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event);
        if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) back.run();
        return true;
    }
}
