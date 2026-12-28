package dev.sedes.local;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.SizeF;
import android.widget.RemoteViews;
import dev.sedes.local.NativeVoiceControls.Tap;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import java.util.Map;
import java.util.function.Function;

/** Control broadcasts never create the voice runtime or start a service. */
public final class NativeVoiceWidgetProvider extends AppWidgetProvider {
    private static final String CONTROL = "dev.sedes.local.voice.WIDGET";
    static final String OPEN_THREAD = "dev.sedes.local.voice.WIDGET_OPEN_THREAD";
    private static final int FLAGS = PendingIntent.FLAG_IMMUTABLE;
    private static final Tap primary = new Tap(), secondary = new Tap(), stop = new Tap(), home = new Tap();

    @Override public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        update(context, manager, ids);
    }

    @Override public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int id, Bundle options) {
        update(context, manager, new int[] { id });
    }

    static void refresh(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        if (manager == null) return;
        ComponentName provider = new ComponentName(context, NativeVoiceWidgetProvider.class);
        update(context, manager, manager.getAppWidgetIds(provider));
    }

    private static void update(Context context, AppWidgetManager manager, int[] ids) {
        if (ids.length == 0) return;
        NativeVoiceRuntime runtime = NativeVoiceRuntime.current();
        NativeVoiceWidgetState.Frame frame = runtime == null ? null : runtime.widgetFrame();
        Function<Action, PendingIntent> intent = action -> pending(context, action,
            action == Action.MODES ? frame.menu().key() : frame == null ? null : frame.token());
        RemoteViews small = NativeVoiceWidgetViews.render(context, frame, true, intent);
        RemoteViews full = NativeVoiceWidgetViews.render(context, frame, false, intent);
        int width = Math.round(context.getResources().getDimension(R.dimen.voice_widget_full_width) /
            context.getResources().getDisplayMetrics().density);
        if (Build.VERSION.SDK_INT >= 31) {
            manager.updateAppWidget(ids, new RemoteViews(Map.of(new SizeF(0, 0), small, new SizeF(width, 0), full)));
        } else {
            for (int id : ids) {
                int min = manager.getAppWidgetOptions(id).getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH);
                manager.updateAppWidget(id, min < width ? small : full);
            }
        }
    }

    static PendingIntent pending(Context context, Action action, String token) {
        if (action == Action.OPEN) {
            Intent open = Intent.makeMainActivity(new ComponentName(context, MainActivity.class));
            return PendingIntent.getActivity(context, 0, open, FLAGS);
        }
        // PendingIntent identity ignores extras. A cached launcher button must retain its original scope.
        if (action == Action.OPEN_THREAD) {
            // An identifier keeps launches distinct without exposing a deep link to Capacitor.
            Intent open = new Intent(context, MainActivity.class).setAction(OPEN_THREAD).setIdentifier(token)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            return PendingIntent.getActivity(context, 0, open, FLAGS);
        }
        Uri uri = new Uri.Builder().scheme("sedes-voice").authority("widget")
            .appendPath(action.name()).appendPath(token).build();
        if (action == Action.PICK || action == Action.MODES) {
            Class<?> activity = action == Action.PICK ? NativeVoiceWidgetPickerActivity.class : NativeVoiceWidgetModeActivity.class;
            Intent intent = new Intent(context, activity).setData(uri)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS);
            if (action == Action.MODES) intent.addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION);
            return PendingIntent.getActivity(context, 0, intent, FLAGS);
        }
        Intent intent = new Intent(context, NativeVoiceWidgetProvider.class).setAction(CONTROL).setData(uri);
        return PendingIntent.getBroadcast(context, 0, intent, FLAGS);
    }

    static String token(Intent intent) {
        Uri uri = intent == null ? null : intent.getData();
        return uri != null && "sedes-voice".equals(uri.getScheme()) && "widget".equals(uri.getAuthority())
            && uri.getPathSegments().size() == 2 ? uri.getLastPathSegment() : null;
    }

    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        if (!CONTROL.equals(intent.getAction())) {
            super.onReceive(context, intent);
            return;
        }
        String key = token(intent);
        NativeVoiceRuntime runtime = NativeVoiceRuntime.current();
        NativeVoiceWidgetState.Frame frame = runtime == null ? null : runtime.widgetFrame();
        if (frame == null || !frame.token().equals(key) ||
                !NativeVoiceControls.unlocked(context)) {
            refresh(context);
            return;
        }
        Action action;
        try { action = Action.valueOf(intent.getData().getPathSegments().get(0)); }
        catch (IllegalArgumentException invalid) { return; }
        // An immediate second tap can land on a *new* button at the same position.
        NativeVoiceWidgetState view = frame.view();
        Tap tap = action == view.primary() ? primary : action == view.secondary() ? secondary :
            action == view.stop() ? stop : action == Action.HOME ? home : null;
        if (tap == null || !view.allows(action)) { refresh(context); return; }
        if (tap.accept()) runtime.widgetAction(key, action);
    }
}
