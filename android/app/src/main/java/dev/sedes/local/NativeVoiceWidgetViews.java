package dev.sedes.local;

import android.app.PendingIntent;
import android.content.Context;
import android.content.res.Resources;
import android.os.Build;
import android.view.View;
import android.widget.RemoteViews;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import java.util.function.Function;

/** A launcher can reapply a new layout to the existing views, including after a session ends. */
final class NativeVoiceWidgetViews {
    private NativeVoiceWidgetViews() {}

    static RemoteViews render(Context context, NativeVoiceWidgetState state, Function<Action, PendingIntent> intent) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.voice_widget);
        views.setInt(android.R.id.background, "setBackgroundResource",
            state.listening() ? R.drawable.voice_widget_listening : R.drawable.voice_widget_panel);
        Resources resources = context.getResources();
        // Reserve four buttons and the picker in pixels before splitting the remaining width.
        // Rounding both 8dp insets separately can leave the picker narrower than 48dp.
        int inset = state.primary() == Action.OPEN
            ? resources.getDimensionPixelSize(R.dimen.voice_widget_open_inset)
            : (resources.getDimensionPixelSize(R.dimen.voice_widget_min_width)
                - 5 * resources.getDimensionPixelSize(R.dimen.voice_widget_touch_target)) / 2;
        views.setViewPadding(android.R.id.background, inset, 0, inset, 0);
        views.setTextViewText(R.id.voice_widget_title, state.title());
        views.setTextViewText(R.id.voice_widget_status, state.status());
        int status = state.listening() ? R.color.voice_widget_recording : R.color.voice_widget_status;
        if (Build.VERSION.SDK_INT >= 31) views.setColor(R.id.voice_widget_status, "setTextColor", status);
        else views.setTextColor(R.id.voice_widget_status, context.getColor(status));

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

        button(context, views, R.id.voice_widget_home, state.allows(Action.HOME) ? Action.HOME : null, state, intent);
        int indicator = indicator(state.leading());
        views.setViewVisibility(R.id.voice_widget_indicator, indicator == 0 ? View.GONE : View.VISIBLE);
        if (indicator != 0) views.setImageViewResource(R.id.voice_widget_indicator, indicator);
        button(context, views, R.id.voice_widget_secondary, state.secondary(), state, intent);
        button(context, views, R.id.voice_widget_stop, state.stop(), state, intent);
        button(context, views, R.id.voice_widget_primary, state.primary(), state, intent);
        return views;
    }

    private static void button(Context context, RemoteViews views, int id, Action action,
            NativeVoiceWidgetState state, Function<Action, PendingIntent> intent) {
        views.setOnClickPendingIntent(id, action == null ? null : intent.apply(action));
        if (action == null) {
            // Cancel must never move into the Start/Send slot during microphone setup or recognition.
            boolean reserve = id == R.id.voice_widget_primary && (state.stop() != null || state.busy());
            views.setViewVisibility(id, reserve ? View.INVISIBLE : View.GONE);
            return;
        }
        views.setViewVisibility(id, View.VISIBLE);
        Icon icon = icon(action, state);
        views.setImageViewResource(id, icon.drawable());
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
            case OPEN_THREAD, PICK, START_HANDS_FREE, ENABLE_HANDS_FREE, DISABLE_HANDS_FREE, MODE_INPUT, MODE_SPEAK,
                    TARGET, RELEASE_TARGET, CALL_GPT, CALL_THREAD, MUTE, UNMUTE, HANG_UP, CAMERA, STOP_CAMERA, OPEN_SETTINGS ->
                throw new IllegalArgumentException("no_button_icon");
        };
    }
}
