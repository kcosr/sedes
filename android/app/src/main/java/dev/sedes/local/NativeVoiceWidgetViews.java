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
        tint(context, views, R.id.voice_widget_primary_fill, R.drawable.voice_widget_circle,
            state.primary() == Action.UNMUTE ? context.getColor(R.color.voice_bar_muted) : accent);
        tint(context, views, R.id.voice_widget_badge_fill, R.drawable.voice_widget_circle, signal);
        views.setImageViewResource(R.id.voice_widget_badge, colors.icon());
        views.setTextViewText(R.id.voice_widget_title, state.title());
        String status = state.status();
        if (compact && state.stop() == Action.HANG_UP) {
            if (state.secondary() == Action.STOP_CAMERA) status = "Sharing";
            else if (state.primary() == Action.UNMUTE) status = "Muted";
            else status = state.primary() == null ? "Connecting…" : colors.accentColor() == R.color.voice_overlay_standby ? "Standby" : "Live";
        }
        views.setTextViewText(R.id.voice_widget_status, status);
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
            state.held() || state.secondary() == Action.STOP_CAMERA ? R.drawable.voice_widget_held : R.drawable.voice_widget_button);
        views.setInt(R.id.voice_widget_stop, "setBackgroundResource",
            state.stop() == Action.HANG_UP ? R.drawable.voice_widget_hangup : R.drawable.voice_widget_button);

        // In a compact recording the mode menu keeps its place. The title picker still lists Home.
        boolean home = state.allows(Action.HOME);
        boolean compactHome = compact && !state.listening();
        views.setContentDescription(R.id.voice_widget_modes, context.getString(menu
            ? R.string.voice_overlay_bar_modes : R.string.voice_widget_open));
        views.setOnClickPendingIntent(R.id.voice_widget_modes, menu ? intent.apply(Action.MODES) : open);
        button(context, views, R.id.voice_widget_home, home && !compact ? Action.HOME : null, state, intent, accent);
        button(context, views, R.id.voice_widget_compact_home, home && compactHome ? Action.HOME : null, state, intent, accent);
        if (compactHome && !home && frame != null && frame.scope().selectable() && frame.scope().defaultId() != null)
            views.setViewVisibility(R.id.voice_widget_compact_home, View.INVISIBLE);
        int indicator = compact ? 0 : indicator(state.leading());
        views.setViewVisibility(R.id.voice_widget_indicator, indicator == 0 ? View.GONE : View.VISIBLE);
        if (indicator != 0) tint(context, views, R.id.voice_widget_indicator, indicator, signal);
        boolean gpt = state.secondary() == Action.CALL_GPT;
        button(context, views, R.id.voice_widget_secondary, gpt ? null : state.secondary(), state, intent, accent);
        button(context, views, R.id.voice_widget_stop, gpt ? Action.CALL_GPT : state.stop(), state, intent, accent);
        button(context, views, R.id.voice_widget_primary, state.primary(), state, intent, accent);
        return views;
    }

    // Tinted resource Icons work on every supported launcher without sending bitmaps.
    private static void tint(Context context, RemoteViews views, int id, int drawable, int color) {
        views.setImageViewIcon(id, android.graphics.drawable.Icon.createWithResource(context, drawable).setTint(color));
    }

    private static void button(Context context, RemoteViews views, int id, Action action,
            NativeVoiceWidgetState state, Function<Action, PendingIntent> intent, int accent) {
        views.setOnClickPendingIntent(id, action == null ? null : intent.apply(action));
        boolean primary = id == R.id.voice_widget_primary;
        if (action == null) {
            // Cancel must never move into the Start/Send slot during microphone setup or recognition.
            boolean reserve = primary && (state.stop() != null || state.busy() || state.secondary() == Action.CALL_GPT);
            if (primary) views.setViewVisibility(R.id.voice_widget_primary_slot, reserve ? View.INVISIBLE : View.GONE);
            views.setViewVisibility(id, reserve ? View.INVISIBLE : View.GONE);
            return;
        }
        views.setViewVisibility(id, View.VISIBLE);
        Icon icon = icon(action, state);
        if (primary) {
            views.setViewVisibility(R.id.voice_widget_primary_slot, View.VISIBLE);
            tint(context, views, id, icon.drawable(), action == Action.UNMUTE ? accent : context.getColor(R.color.voice_bar_background));
        } else {
            int ink = switch (action) {
                case HOLD, CALL_GPT -> R.color.voice_overlay_idle;
                case RELEASE, STOP_CAMERA -> R.color.voice_bar_selected_ink;
                case HANG_UP -> R.color.voice_bar_background;
                default -> R.color.voice_bar_content;
            };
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
            case CALL_GPT -> new Icon(R.drawable.voice_widget_speaking, R.string.voice_overlay_bar_call_gpt);
            case CALL_THREAD -> new Icon(R.drawable.voice_overlay_bar_call, R.string.voice_overlay_bar_call_thread);
            case MUTE -> new Icon(R.drawable.camera_mic, R.string.voice_overlay_bar_mute);
            case UNMUTE -> new Icon(R.drawable.camera_mic_off, R.string.voice_overlay_bar_unmute);
            case HANG_UP -> new Icon(R.drawable.camera_hang_up, R.string.voice_overlay_bar_hang_up);
            case CAMERA -> new Icon(R.drawable.voice_overlay_bar_camera, R.string.voice_overlay_bar_camera);
            case STOP_CAMERA -> new Icon(R.drawable.voice_overlay_bar_stop_camera, R.string.voice_overlay_bar_stop_camera);
            case OPEN_THREAD, PICK, MODES, START_HANDS_FREE, ENABLE_HANDS_FREE, DISABLE_HANDS_FREE, MODE_INPUT, MODE_SPEAK,
                    TARGET, RELEASE_TARGET, OPEN_SETTINGS ->
                throw new IllegalArgumentException("no_button_icon");
        };
    }
}
