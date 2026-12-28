package dev.sedes.local;

import android.app.PendingIntent;
import android.app.PictureInPictureParams;
import android.app.RemoteAction;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Rect;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.util.Rational;
import androidx.core.content.ContextCompat;
import java.util.Arrays;
import java.util.UUID;

/** Controls are valid for one entry into picture-in-picture, including across
 * changes to microphone state from the Voice bar or the notification. */
final class NativeCameraPipActions extends BroadcastReceiver {
    private final NativeRealtimeCameraActivity activity;
    private final NativeRealtimeCameraSession session;
    private final String action = "dev.sedes.local.camera." + UUID.randomUUID();
    private final RemoteAction stop, mute, unmute;
    private boolean closed, muted;

    NativeCameraPipActions(NativeRealtimeCameraActivity activity, NativeRealtimeCameraSession session) {
        this.activity = activity;
        this.session = session;
        stop = button(0, R.drawable.camera_off, R.string.camera_stop);
        mute = button(1, android.R.drawable.ic_lock_silent_mode, R.string.camera_mute);
        unmute = button(2, android.R.drawable.ic_btn_speak_now, R.string.camera_unmute);
        ContextCompat.registerReceiver(activity, this, new IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED);
    }

    private RemoteAction button(int command, int icon, int label) {
        Intent intent = new Intent(action).setPackage(activity.getPackageName()).putExtra("command", command);
        PendingIntent click = PendingIntent.getBroadcast(activity, command, intent, PendingIntent.FLAG_IMMUTABLE);
        String title = activity.getString(label);
        return new RemoteAction(Icon.createWithResource(activity, icon), title, title, click);
    }

    @Override public void onReceive(Context context, Intent intent) {
        if (closed || !action.equals(intent.getAction())) return;
        if (!session.valid()) { activity.closeRealtimeCamera(); return; }
        switch (intent.getIntExtra("command", -1)) {
            case 0 -> activity.closeRealtimeCamera();
            case 1 -> session.mute(true);
            case 2 -> session.mute(false);
        }
    }

    PictureInPictureParams params(Rect source) {
        muted = session.muted();
        PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
            .setActions(Arrays.asList(muted ? unmute : mute, stop));
        if (source != null && !source.isEmpty()) {
            float ratio = (float) source.width() / source.height();
            builder.setSourceRectHint(source).setAspectRatio(new Rational(
                Math.round(Math.max(0.42f, Math.min(2.38f, ratio)) * 1000), 1000));
        }
        if (Build.VERSION.SDK_INT >= 33) builder.setCloseAction(stop);
        return builder.build();
    }

    void refreshMute() {
        if (muted == session.muted()) return;
        try { activity.setPictureInPictureParams(params(null)); }
        catch (IllegalStateException | SecurityException ignored) { /* Android has already dismissed the window. */ }
    }

    void close() {
        closed = true;
        activity.unregisterReceiver(this);
        stop.getActionIntent().cancel();
        mute.getActionIntent().cancel();
        unmute.getActionIntent().cancel();
    }
}
