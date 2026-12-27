package dev.sedes.local;

import android.app.KeyguardManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.SystemClock;
import dev.sedes.local.NativeVoiceWidgetState.Action;

/** Control broadcasts never create the voice runtime or start a service. */
public final class NativeVoiceWidgetProvider extends AppWidgetProvider {
    private static final String CONTROL = "dev.sedes.local.voice.WIDGET";
    static final String OPEN_THREAD = "dev.sedes.local.voice.WIDGET_OPEN_THREAD";
    private static final int FLAGS = PendingIntent.FLAG_IMMUTABLE;
    private static long lastPrimaryTap = -1, lastSecondaryTap = -1, lastStopTap = -1;

    @Override public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        refresh(context);
    }

    static void refresh(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        if (manager == null) return;
        ComponentName provider = new ComponentName(context, NativeVoiceWidgetProvider.class);
        int[] ids = manager.getAppWidgetIds(provider);
        if (ids.length == 0) return;
        NativeVoiceRuntime runtime = NativeVoiceRuntime.current();
        NativeVoiceWidgetState.Frame frame = runtime == null ? null : runtime.widgetFrame();
        NativeVoiceWidgetState view = frame == null ? NativeVoiceWidgetState.open("Open Sedes") : frame.view();
        manager.updateAppWidget(ids, NativeVoiceWidgetViews.render(context, view,
            action -> pending(context, action, frame == null ? null : frame.token())));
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
        if (action == Action.PICK) {
            Intent intent = new Intent(context, NativeVoiceWidgetPickerActivity.class).setData(uri)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS);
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
                context.getSystemService(KeyguardManager.class).isDeviceLocked()) {
            refresh(context);
            return;
        }
        Action action;
        try { action = Action.valueOf(intent.getData().getPathSegments().get(0)); }
        catch (IllegalArgumentException invalid) { return; }
        // An immediate second tap can land on a *new* button at the same position.
        NativeVoiceWidgetState view = frame.view();
        long now = SystemClock.elapsedRealtime();
        if (action == view.primary()) {
            if (lastPrimaryTap >= 0 && now - lastPrimaryTap < 500) return;
            lastPrimaryTap = now;
        } else if (action == view.secondary()) {
            if (lastSecondaryTap >= 0 && now - lastSecondaryTap < 500) return;
            lastSecondaryTap = now;
        } else if (action == view.stop()) {
            if (lastStopTap >= 0 && now - lastStopTap < 500) return;
            lastStopTap = now;
        }
        runtime.widgetAction(key, action);
    }
}
