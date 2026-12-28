package dev.sedes.local;

import android.app.PendingIntent;
import android.content.Context;
import android.content.res.Resources;
import android.view.View;
import android.widget.RemoteViews;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import java.util.function.Function;

/** A launcher can reapply a new layout to the existing views, including after a session ends. */
final class NativeVoiceWidgetViews {
    private NativeVoiceWidgetViews() {}

    static RemoteViews render(Context context, Frame frame, boolean compact, Function<Action, PendingIntent> intent) {
        NativeVoiceWidgetState state = frame == null ? NativeVoiceWidgetState.open("Open Sedes") : frame.view();
        NativeVoiceIndicator colors = frame == null ? NativeVoiceIndicator.from(state, null) : frame.indicator();
        boolean menu = frame != null && frame.menu() != null;
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.voice_widget);
        Resources resources = context.getResources();
        // Round the full row once. Fractional display densities must still leave the title at least 48dp.
        int width = resources.getDimensionPixelSize(compact ? R.dimen.voice_widget_min_width : R.dimen.voice_widget_full_width);
        int inset = Math.min(Math.round(6 * resources.getDisplayMetrics().density),
            (width - (compact ? 5 : 6) * resources.getDimensionPixelSize(R.dimen.voice_widget_touch_target)) / 2);
        views.setViewPadding(R.id.voice_widget_row, inset, 0, inset, 0);
        int accent = colors.accent(context), signal = colors.signal(context);
        tint(context, views, R.id.voice_widget_outline, R.drawable.voice_widget_outline,
            colors.active() ? accent : context.getColor(R.color.voice_bar_outline));
        tint(context, views, R.id.voice_widget_primary_fill, R.drawable.voice_widget_circle, accent);
        tint(context, views, R.id.voice_widget_badge_fill, R.drawable.voice_widget_circle, signal);
        views.setImageViewResource(R.id.voice_widget_badge, colors.icon());
        views.setTextViewText(R.id.voice_widget_title, state.title());
        views.setTextViewText(R.id.voice_widget_status, state.status());
        views.setTextColor(R.id.voice_widget_status, colors.active() ||
            menu && frame.menu().mode().equals("realtime") ? signal : context.getColor(R.color.voice_bar_status));

        PendingIntent open = intent.apply(state.body());
        views.setOnClickPendingIntent(R.id.voice_widget_thread, open);
        views.setContentDescription(R.id.voice_widget_thread, context.getString(state.body() == Action.OPEN_THREAD
            ? R.string.voice_widget_open_thread : R.string.voice_widget_open_status, state.title(), state.status()));
        // A launcher can reuse a previously clickable title. Always replace its action.
        views.setOnClickPendingIntent(R.id.voice_widget_title, state.picking() ? intent.apply(Action.PICK) : open);
        views.setContentDescription(R.id.voice_widget_title, state.picking()
            ? context.getString(R.string.voice_widget_pick, state.title()) : null);
        views.setTextViewCompoundDrawablesRelative(R.id.voice_widget_title, 0, 0,
            state.picking() ? R.drawable.voice_widget_chevron : state.busy() ? R.drawable.voice_widget_open : 0, 0);
        views.setInt(R.id.voice_widget_secondary, "setBackgroundResource",
            state.held() ? R.drawable.voice_widget_held : R.drawable.voice_widget_button);

        // Narrow hosts fit one leading control. While recording with a default thread, Home
        // replaces the mode menu (switching is blocked). Keep that slot inert during lookup.
        boolean home = state.allows(Action.HOME);
        boolean checkingHome = frame != null && frame.checkingTarget() && frame.scope().selectable() &&
            frame.scope().defaultId() != null;
        boolean compactHome = compact && !state.listening();
        boolean hideLogo = compact && !compactHome && (home || checkingHome);
        views.setViewVisibility(R.id.voice_widget_modes, hideLogo ? View.GONE : View.VISIBLE);
        views.setContentDescription(R.id.voice_widget_modes, context.getString(menu
            ? R.string.voice_overlay_bar_modes : R.string.voice_widget_open));
        views.setOnClickPendingIntent(R.id.voice_widget_modes, hideLogo ? null : menu ? intent.apply(Action.MODES) : open);
        button(context, views, R.id.voice_widget_home, home && !compactHome ? Action.HOME : null, state, intent);
        button(context, views, R.id.voice_widget_compact_home, home && compactHome ? Action.HOME : null, state, intent);
        if (checkingHome && compactHome) views.setViewVisibility(R.id.voice_widget_compact_home, View.INVISIBLE);
        int indicator = compact && !hideLogo ? 0 : indicator(state.leading());
        views.setViewVisibility(R.id.voice_widget_indicator, indicator == 0 ? View.GONE : View.VISIBLE);
        if (indicator != 0) tint(context, views, R.id.voice_widget_indicator, indicator, signal);
        button(context, views, R.id.voice_widget_secondary, state.secondary(), state, intent);
        button(context, views, R.id.voice_widget_stop, state.stop(), state, intent);
        button(context, views, R.id.voice_widget_primary, state.primary(), state, intent);
        return views;
    }

    // Tinted resource Icons work on every supported launcher without sending bitmaps.
    private static void tint(Context context, RemoteViews views, int id, int drawable, int color) {
        views.setImageViewIcon(id, android.graphics.drawable.Icon.createWithResource(context, drawable).setTint(color));
    }

    private static void button(Context context, RemoteViews views, int id, Action action,
            NativeVoiceWidgetState state, Function<Action, PendingIntent> intent) {
        views.setOnClickPendingIntent(id, action == null ? null : intent.apply(action));
        boolean primary = id == R.id.voice_widget_primary;
        if (action == null) {
            // Cancel must never move into the Start/Send slot during microphone setup or recognition.
            boolean reserve = primary && (state.stop() != null || state.busy());
            if (primary) views.setViewVisibility(R.id.voice_widget_primary_slot, reserve ? View.INVISIBLE : View.GONE);
            views.setViewVisibility(id, reserve ? View.INVISIBLE : View.GONE);
            return;
        }
        views.setViewVisibility(id, View.VISIBLE);
        Icon icon = icon(action, state);
        if (primary) {
            views.setViewVisibility(R.id.voice_widget_primary_slot, View.VISIBLE);
            views.setImageViewResource(id, icon.drawable());
        } else {
            int ink = action == Action.HOLD ? R.color.voice_overlay_idle :
                action == Action.RELEASE ? R.color.voice_bar_selected_ink : R.color.voice_bar_content;
            tint(context, views, id, icon.drawable(), context.getColor(ink));
        }
        views.setContentDescription(id, context.getString(icon.label()));
    }

    static int indicator(NativeVoiceWidgetState.Leading leading) {
        return switch (leading) {
            case HOME, NONE, OFF -> 0;
            case AUDIO -> R.drawable.voice_widget_audio;
            case WORKING -> R.drawable.voice_widget_working;
            case SPEAKING -> R.drawable.voice_widget_speaking;
            case MIC -> R.drawable.camera_mic;
            case MIC_AND_SPEECH -> R.drawable.voice_widget_mic_and_speech;
        };
    }

    record Icon(int drawable, int label) {}

    static Icon icon(Action action, NativeVoiceWidgetState state) {
        return switch (action) {
            case HOME -> new Icon(R.drawable.voice_widget_home, R.string.voice_widget_home);
            case OPEN -> new Icon(R.drawable.voice_widget_open, R.string.voice_widget_open);
            case START -> state.holdDefault()
                ? new Icon(R.drawable.voice_widget_infinity, R.string.voice_widget_start_held)
                : new Icon(R.drawable.camera_mic, R.string.voice_widget_start);
            case HOLD -> new Icon(R.drawable.voice_widget_infinity, R.string.voice_widget_hold);
            case RELEASE -> new Icon(R.drawable.voice_widget_infinity, R.string.voice_widget_release);
            case CANCEL -> new Icon(R.drawable.camera_exit_close, R.string.voice_widget_cancel);
            case SEND -> new Icon(R.drawable.voice_widget_send, R.string.voice_widget_send);
            case RECORD -> new Icon(R.drawable.camera_mic, R.string.voice_widget_record);
            case SKIP -> new Icon(R.drawable.voice_widget_skip, R.string.voice_widget_skip);
            case STOP -> new Icon(R.drawable.voice_widget_stop, R.string.voice_widget_stop);
            case END -> new Icon(R.drawable.voice_widget_stop, R.string.voice_widget_end);
            case LISTEN -> new Icon(R.drawable.camera_mic, R.string.voice_widget_listen);
            case OPEN_THREAD, PICK, MODES, START_HANDS_FREE, ENABLE_HANDS_FREE, DISABLE_HANDS_FREE, MODE_INPUT, MODE_SPEAK,
                    TARGET, RELEASE_TARGET, CALL_GPT, CALL_THREAD, MUTE, UNMUTE, HANG_UP, CAMERA, STOP_CAMERA, OPEN_SETTINGS ->
                throw new IllegalArgumentException("no_button_icon");
        };
    }
}
