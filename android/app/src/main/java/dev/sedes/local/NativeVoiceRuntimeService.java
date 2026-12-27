package dev.sedes.local;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.content.pm.ServiceInfo;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.view.KeyEvent;
import android.view.View;
import android.widget.RemoteViews;
import androidx.core.app.NotificationCompat;
import dev.sedes.local.NativeVoiceDiagnostics.Headset;
import dev.sedes.local.NativeVoiceDiagnostics.Transport;
import java.util.Objects;
import org.json.JSONObject;

/** Non-exported foreground owner, started only while the app is visible. */
public final class NativeVoiceRuntimeService extends Service implements NativeRealtimeCameraSession.ScreenOff {
    static final String ACTION_START = "dev.sedes.local.voice.START";
    static final String ACTION_OPEN = "dev.sedes.local.voice.OPEN";
    static final String REALTIME_HEADSET_END = "realtime_headset_end";
    static final String REALTIME_STOP_CAMERA = "realtime_stop_camera";
    private static final String CHANNEL = "sedes.voice";
    private static final int NOTIFICATION = 3107;
    private NativeVoiceRuntime runtime;
    private NativeVoiceOverlay overlay;
    private final BroadcastReceiver screenOn = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { runtime.deviceAwake(); }
    };
    private MediaSession mediaSession;
    private PowerManager.WakeLock wakeLock;
    private final Handler main = new Handler(Looper.getMainLooper());
    private boolean foreground, working, cameraPromoted;
    private long connectionGeneration;
    private String sessionStartId;
    private int lastStartId = -1;
    private final Runnable renewWakeLock = new Runnable() {
        @Override public void run() {
            if (!foreground || !working) return;
            wakeLock.acquire(10 * 60 * 1000L);
            main.postDelayed(this, 5 * 60 * 1000L);
        }
    };
    @Override public void onCreate() {
        super.onCreate(); runtime = NativeVoiceRuntime.get(this);
        registerReceiver(screenOn, new IntentFilter(Intent.ACTION_SCREEN_ON));
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Voice session", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Controls for an enabled Sedes voice session"); channel.setSound(null, null);
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
        mediaSession = new MediaSession(this, "Sedes voice");
        // API 24-25 deliver headset buttons and transport controls only to sessions that declare these flags.
        mediaSession.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override public boolean onMediaButtonEvent(Intent intent) {
                KeyEvent event = intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                if (directHeadsetPress(runtime.diagnostics, event == null ? -1 : event.getKeyCode(),
                    event == null ? -1 : event.getAction(), event != null && event.getRepeatCount() != 0)) {
                    mediaAction("headset"); return true;
                }
                return super.onMediaButtonEvent(intent);
            }
            @Override public void onPlay() { runtime.diagnostics.transport(Transport.PLAY); mediaAction("headset"); }
            @Override public void onPause() { runtime.diagnostics.transport(Transport.PAUSE); mediaAction("headset"); }
            @Override public void onStop() { runtime.diagnostics.transport(Transport.STOP); mediaAction("headset_stop"); }
            @Override public void onSkipToNext() { runtime.diagnostics.transport(Transport.NEXT); mediaAction("headset_skip"); }
        });
        PowerManager power = getSystemService(PowerManager.class);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sedes:voice"); wakeLock.setReferenceCounted(false);
    }
    @Override public int onStartCommand(Intent intent, int flags, int serviceStartId) {
        lastStartId = serviceStartId;
        if (intent == null) { finish(); return START_NOT_STICKY; }
        long expectedGeneration = intent.getLongExtra("voiceGeneration", -1);
        String startId = intent.getStringExtra("voiceStartId");
        boolean start = ACTION_START.equals(intent.getAction()), attachedSession = foreground;
        // startForegroundService requires startForeground even when this launch turns out to be stale.
        if (start && !foreground) {
            try { enterForeground(); }
            catch (SecurityException | IllegalStateException error) { runtime.startFailed(expectedGeneration, startId); finish(); return START_NOT_STICKY; }
        }
        if (expectedGeneration != runtime.snapshot().optLong("connectionGeneration")) {
            if (!attachedSession) finish();
            return START_NOT_STICKY;
        }
        if (start && !runtime.acceptsSessionStart(expectedGeneration, startId)) {
            runtime.deferSessionStart(expectedGeneration, startId);
            if (!attachedSession) finish();
            return START_NOT_STICKY;
        }
        // A notification from an ended session must not cold-start another session.
        if (!start && !foreground) { finish(); return START_NOT_STICKY; }
        if (start) {
            connectionGeneration = expectedGeneration; sessionStartId = startId;
            runtime.attached(this, expectedGeneration, startId);
        } else if (sessionStartId != null && sessionStartId.equals(startId)) {
            String action = intent.getAction();
            if (action != null && action.startsWith("realtime_"))
                runtime.realtimeNotificationAction(action, expectedGeneration, intent.getLongExtra("realtimeGeneration", -1));
            else runtime.notificationAction(action, expectedGeneration,
                    intent.getStringExtra("voiceInteractionId"), intent.getStringExtra("voiceRecordingId"),
                    intent.getLongExtra("voiceIdleTargetRevision", -1), intent.getLongExtra("voiceRetainedRevision", -1));
        }
        return START_NOT_STICKY;
    }
    private void enterForeground() {
        Notification notification = build(runtime.snapshot());
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION, notification, foregroundTypes(Build.VERSION.SDK_INT, false));
        else startForeground(NOTIFICATION, notification);
        foreground = true;
    }
    static int foregroundTypes(int sdk, boolean camera) {
        int types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
        if (sdk >= 30) {
            types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            if (camera) types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
        }
        return types;
    }
    @Override public boolean controlsAvailable() {
        try {
            if (!foreground || checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED ||
                Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
                return false;
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null || !manager.areNotificationsEnabled()) return false;
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
            return channel != null && channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        } catch (RuntimeException unavailable) {
            return false;
        }
    }
    /** Only the visible, opted-in native panel calls this, immediately before asking to share. */
    @Override public boolean enable() {
        if (sessionStartId == null || !runtime.canPromoteCamera(this) || !controlsAvailable()) return false;
        JSONObject state = runtime.snapshot(), call = realtimeCall(state);
        if (state.optLong("connectionGeneration", -1) != connectionGeneration || call == null ||
            !call.optString("phase").equals("active") || !call.optBoolean("videoAvailable") || call.optBoolean("standby")) return false;
        try {
            // Android 10 has no distinct microphone or camera foreground service type.
            if (Build.VERSION.SDK_INT < 30) return true;
            startForeground(NOTIFICATION, build(state), foregroundTypes(Build.VERSION.SDK_INT, true));
            cameraPromoted = true;
            if ((getForegroundServiceType() & ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA) != 0) return true;
        } catch (RuntimeException denied) {
            // Android can revoke permission or reject the promotion during a visibility transition.
        }
        disable();
        return false;
    }
    /** Local frame revocation always precedes this best-effort return to the original service types. */
    @Override public void disable() {
        if (!cameraPromoted) return;
        cameraPromoted = false;
        if (!foreground || Build.VERSION.SDK_INT < 30) return;
        try { startForeground(NOTIFICATION, build(runtime.snapshot()), foregroundTypes(Build.VERSION.SDK_INT, false)); }
        catch (RuntimeException denied) {
            // A background type change can be denied. Keep audio alive until normal service teardown.
        }
    }
    @androidx.annotation.RequiresApi(30)
    boolean showOverlay(String session) {
        if (!foreground || !session.equals(sessionStartId)) return false;
        if (overlay == null) overlay = new NativeVoiceOverlay(this, runtime);
        return overlay.show(session);
    }
    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (Build.VERSION.SDK_INT >= 30 && overlay != null) overlay.configurationChanged();
    }
    private void closeOverlay() {
        if (Build.VERSION.SDK_INT >= 30 && overlay != null) {
            overlay.close();
            overlay = null;
        }
    }
    void render(JSONObject state) {
        if (!foreground) return;
        getSystemService(NotificationManager.class).notify(NOTIFICATION, build(state));
        String headsetAction = mediaActionForState(state, "headset");
        boolean realtimeHeadset = REALTIME_HEADSET_END.equals(headsetAction);
        mediaSession.setActive(headsetAction != null);
        String phase = state.optString("phase");
        boolean playing = realtimeHeadset || phase.equals("speaking");
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE;
        if (!realtimeHeadset) actions |= PlaybackState.ACTION_STOP | PlaybackState.ACTION_SKIP_TO_NEXT;
        mediaSession.setPlaybackState(new PlaybackState.Builder().setActions(actions)
            .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, 0, 1f).build());
        runtime.diagnostics.mediaSession(headsetAction != null, playing);
        boolean nextWorking = wakeLockNeeded(state);
        if (nextWorking != working) {
            working = nextWorking; main.removeCallbacks(renewWakeLock);
            if (working) renewWakeLock.run();
            else if (wakeLock.isHeld()) wakeLock.release();
        }
    }
    static boolean wakeLockNeeded(JSONObject state) {
        if (realtimeCall(state) != null) return true;
        String phase = state.optString("phase");
        return state.optJSONObject("active") != null && !phase.equals("recordingRecovery") &&
            !phase.equals("idle") && !phase.equals("off") && !phase.equals("error");
    }
    static boolean directHeadsetPress(NativeVoiceDiagnostics diagnostics, int code, int action, boolean repeat) {
        boolean direct = action == KeyEvent.ACTION_DOWN && !repeat &&
            (code == KeyEvent.KEYCODE_HEADSETHOOK || code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE ||
                code == KeyEvent.KEYCODE_MEDIA_PLAY || code == KeyEvent.KEYCODE_MEDIA_PAUSE);
        diagnostics.mediaButton(code, action, repeat, direct);
        return direct;
    }
    static String mediaActionForState(JSONObject state, String action) {
        JSONObject settings = state.optJSONObject("settings");
        if (settings == null || !settings.optBoolean("headsetControls")) return null;
        String mode = settings.optString("audioMode");
        if (mode.equals("input") || mode.equals("speak")) return action;
        JSONObject call = realtimeCall(state);
        return mode.equals("realtime") && action.equals("headset") && call != null && call.optString("phase").equals("active")
            ? REALTIME_HEADSET_END : null;
    }
    private void mediaAction(String action) {
        if (!foreground) { runtime.diagnostics.headset(Headset.INACTIVE); return; }
        JSONObject state = runtime.snapshot();
        String command = mediaActionForState(state, action);
        if (command == null) {
            JSONObject settings = state.optJSONObject("settings");
            runtime.diagnostics.headset(settings != null && settings.optBoolean("headsetControls") ? Headset.INACTIVE : Headset.DISABLED);
            return;
        }
        if (command.equals(REALTIME_HEADSET_END)) {
            runtime.realtimeNotificationAction(command, state.optLong("connectionGeneration", -1),
                state.optJSONObject("realtime").optLong("generation", -1));
            return;
        }
        JSONObject active = state.optJSONObject("active");
        JSONObject recording = active == null ? null : active.optJSONObject("recording");
        JSONObject retained = state.optJSONObject("retainedVoiceTarget");
        runtime.notificationAction(command, state.optLong("connectionGeneration"),
            active == null ? null : nullable(active, "id"), recording == null ? null : nullable(recording, "id"),
            state.optLong("idleTargetRevision"), retained == null ? -1 : retained.optLong("revision"));
    }
    /** The notification's label, open action and Start eligibility share one target decision. */
    static JSONObject notificationTarget(JSONObject state) {
        JSONObject realtime = realtimeCall(state);
        if (realtime != null) {
            JSONObject target = realtime.optJSONObject("target");
            return target != null && target.optString("kind").equals("thread")
                ? NativeVoiceJson.object("threadId", nullable(target, "threadId"), "threadTitle", nullable(target, "threadTitle"))
                : NativeVoiceJson.object("threadId", null, "threadTitle", null);
        }
        JSONObject active = state.optJSONObject("active"), settings = state.optJSONObject("settings");
        String phase = state.optString("phase", "starting"), threadId = null, threadTitle = null;
        if (active != null) {
            JSONObject interruption = active.optJSONObject("interruption");
            if (interruption != null) return interruption;
            boolean recording = phase.equals("validating") || phase.equals("announcing") || phase.equals("arming") || phase.equals("listening") || phase.equals("recognizing") || phase.equals("submitting") || phase.equals("recovering");
            threadId = nullable(active, recording ? "recognitionThreadId" : "threadId");
            threadTitle = nullable(active, recording ? "recognitionThreadTitle" : "threadTitle");
        } else if (phase.equals("recordingRecovery") && state.optJSONObject("recordingRecovery") != null) {
            JSONObject recovery = state.optJSONObject("recordingRecovery");
            threadId = nullable(recovery, "threadId"); threadTitle = nullable(recovery, "threadTitle");
        } else if (settings != null) {
            return NativeVoiceRuntime.manualTarget(null, state.optJSONObject("nextRecordingTarget"), settings,
                state.optJSONObject("retainedVoiceTarget"), state.optJSONObject("foreground"));
        }
        return NativeVoiceJson.object("threadId", threadId, "threadTitle", threadTitle);
    }
    /** Show Next only when retention determines the destination, independently of visible browsing. */
    static boolean retainedIdleControls(JSONObject state) {
        JSONObject actions = state.optJSONObject("actions"), foreground = state.optJSONObject("foreground"), retained = state.optJSONObject("retainedVoiceTarget");
        return state.optString("phase").equals("idle") && state.optJSONObject("active") == null &&
            state.optJSONObject("nextRecordingTarget") == null &&
            retained != null && !(foreground != null && foreground.optBoolean("visible") &&
                Objects.equals(nullable(foreground, "threadId"), nullable(retained, "threadId"))) &&
            actions != null && actions.optBoolean("canReleaseRetainedTarget");
    }
    private static boolean handsFree(JSONObject active) {
        return active != null && active.optBoolean("continuous");
    }
    static boolean interruptionArmed(JSONObject active) {
        JSONObject interruption = active == null ? null : active.optJSONObject("interruption");
        return interruption != null && interruption.optBoolean("armed");
    }
    static String voiceLabel(String phase, JSONObject active) {
        if (interruptionArmed(active)) return phase.equals("speaking") ? "Speaking · Listening" : "Listening";
        return label(phase);
    }
    private Notification build(JSONObject state) {
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL);
        JSONObject settings = state.optJSONObject("settings"), actions = state.optJSONObject("actions"), target = notificationTarget(state);
        String phase = state.optString("phase", "starting"), threadId = nullable(target, "threadId"), threadTitle = nullable(target, "threadTitle");
        String title = threadTitle == null ? (threadId == null ? "Sedes voice" : threadId) : threadTitle;
        Intent open = new Intent(this, MainActivity.class).setAction(ACTION_OPEN).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra("voiceThreadId", threadId).putExtra("voiceProfileId", nullable(state, "profileId"))
            .putExtra("voiceServerOrigin", nullable(state, "serverOrigin")).putExtra("voiceIdentity", nullable(state, "identity"));
        JSONObject active = state.optJSONObject("active");
        String status = voiceLabel(phase, active);
        builder.setSmallIcon(android.R.drawable.ic_btn_speak_now).setContentTitle(title).setContentText(status)
            .setContentIntent(PendingIntent.getActivity(this, NOTIFICATION, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
            .setOngoing(true).setOnlyAlertOnce(true).setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setCategory(NotificationCompat.CATEGORY_SERVICE);
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        JSONObject realtime = realtimeCall(state);
        if (realtime != null) {
            JSONObject callTarget = realtime.optJSONObject("target");
            if (callTarget != null && callTarget.optString("kind").equals("responses")) builder.setContentTitle("GPT call");
            String callPhase = realtime.optString("phase");
            boolean muted = realtime.optBoolean("muted");
            builder.setContentText(realtimeLabel(realtime));
            if (sharingCamera(realtime)) {
                NotificationCompat.Action stopCamera = action("Stop camera", REALTIME_STOP_CAMERA, android.R.drawable.ic_menu_camera, state);
                builder.addAction(stopCamera);
                // Keep the thread title private when Android shows a redacted lock-screen notification.
                builder.setPublicVersion(new NotificationCompat.Builder(this, CHANNEL)
                    .setSmallIcon(android.R.drawable.ic_menu_camera).setContentTitle("Sedes voice").setContentText("Sharing camera")
                    .setOngoing(true).setOnlyAlertOnce(true).addAction(stopCamera).build());
            }
            if (callPhase.equals("active")) builder.addAction(action(muted ? "Unmute" : "Mute",
                muted ? "realtime_unmute" : "realtime_mute", android.R.drawable.ic_lock_silent_mode, state));
            if (!callPhase.equals("ending")) builder.addAction(action("End call", "realtime_end", android.R.drawable.ic_menu_close_clear_cancel, state));
            return builder.build();
        }
        String mode = settings != null && settings.optString("audioMode").equals("input") ? "Input" : "Speak";
        boolean handsFree = handsFree(active);
        String rearm = settings != null && settings.optBoolean("autoListen") ? "Rearm on" : "Rearm off";
        JSONObject recording = active == null ? null : active.optJSONObject("recording");
        boolean held = recording != null && recording.optBoolean("keepListening");
        boolean retainedIdle = retainedIdleControls(state);
        boolean ordinarySend = actions != null && actions.optBoolean("canSend") && !held;
        if (actions != null && settings != null && (retainedIdle || ordinarySend || actions.optBoolean("canStop") && actions.optBoolean("canSkip"))) {
            // Standard templates show at most three actions. The expanded ordinary notification
            // keeps recording, playback and retained-idle controls accessible; custom content is ineligible for promotion.
            RemoteViews controls = new RemoteViews(getPackageName(), R.layout.notification_voice_controls);
            controls.setTextViewText(R.id.voice_notification_title, title);
            controls.setTextViewText(R.id.voice_notification_status, status);
            controls.setTextViewText(R.id.voice_notification_mode, mode);
            controls.setViewVisibility(R.id.voice_notification_rearm, handsFree ? View.GONE : View.VISIBLE);
            if (!handsFree) controls.setTextViewText(R.id.voice_notification_rearm, rearm);
            boolean update = handsFree && actions.optBoolean("canSkip");
            controls.setViewVisibility(R.id.voice_notification_record, update ? View.GONE : View.VISIBLE);
            controls.setTextViewText(R.id.voice_notification_record, retainedIdle ? "Start" : ordinarySend ? "Send" : "Record");
            controls.setBoolean(R.id.voice_notification_record, "setEnabled", retainedIdle
                ? actions.optBoolean("canStart") && threadId != null : ordinarySend || actions.optBoolean("canRecordDuringPlayback"));
            controls.setOnClickPendingIntent(R.id.voice_notification_record, pending(retainedIdle ? "start" : ordinarySend ? "send" : "record", state));
            controls.setViewVisibility(R.id.voice_notification_stop, retainedIdle ? View.GONE : View.VISIBLE);
            controls.setTextViewText(R.id.voice_notification_stop, ordinarySend ? "Cancel" : "Stop");
            controls.setOnClickPendingIntent(R.id.voice_notification_stop, pending(ordinarySend || update ? "stop" : "stop_playback", state));
            controls.setViewVisibility(R.id.voice_notification_next, ordinarySend ? View.GONE : View.VISIBLE);
            if (update) controls.setTextViewText(R.id.voice_notification_next, "Listen now");
            controls.setOnClickPendingIntent(R.id.voice_notification_next, pending(retainedIdle ? "release" : "skip", state));
            controls.setOnClickPendingIntent(R.id.voice_notification_mode, pending("mode", state));
            controls.setOnClickPendingIntent(R.id.voice_notification_rearm, handsFree ? null : pending("rearm", state));
            builder.setCustomBigContentView(controls).setStyle(new NotificationCompat.DecoratedCustomViewStyle());
        } else {
            if (Build.VERSION.SDK_INT >= 36) builder.setRequestPromotedOngoing(true);
            if (actions != null && actions.optBoolean("canStop")) builder.addAction(action(
                phase.equals("validating") || phase.equals("announcing") || phase.equals("arming") || phase.equals("listening") || phase.equals("recognizing")
                    ? "Cancel" : "Stop", "stop", android.R.drawable.ic_media_pause, state));
            if (actions != null && actions.optBoolean("canSend")) builder.addAction(action("Send", "send", android.R.drawable.ic_menu_send, state));
            if (actions != null && actions.optBoolean("canStart") && threadId != null) builder.addAction(action("Start", "start", android.R.drawable.ic_btn_speak_now, state));
            if (settings != null && !held) {
                builder.addAction(action(mode, "mode", android.R.drawable.ic_menu_manage, state));
                if (!handsFree) builder.addAction(action(rearm, "rearm", android.R.drawable.ic_menu_rotate, state));
            }
        }
        return builder.build();
    }
    private NotificationCompat.Action action(String title, String action, int icon, JSONObject state) {
        return new NotificationCompat.Action.Builder(icon, title, pending(action, state)).build();
    }
    private PendingIntent pending(String action, JSONObject state) {
        long generation = state.optLong("connectionGeneration");
        JSONObject active = state.optJSONObject("active"), recording = active == null ? null : active.optJSONObject("recording");
        JSONObject realtime = realtimeCall(state);
        long realtimeGeneration = realtime == null ? -1 : realtime.optLong("generation", -1);
        JSONObject retained = state.optJSONObject("retainedVoiceTarget");
        long idleRevision = state.optLong("idleTargetRevision"), retainedRevision = retained == null ? -1 : retained.optLong("revision");
        String interactionId = active == null ? null : nullable(active, "id"), recordingId = recording == null ? null : nullable(recording, "id");
        Uri identity = new Uri.Builder().scheme("sedes-voice").authority("control").appendPath(Long.toString(generation))
            .appendPath(sessionStartId == null ? "starting" : sessionStartId).appendPath(action)
            .appendPath(interactionId == null ? "idle" : interactionId).appendPath(recordingId == null ? "none" : recordingId)
            .appendPath(Long.toString(idleRevision)).appendPath(Long.toString(retainedRevision))
            .appendPath(Long.toString(realtimeGeneration)).build();
        return PendingIntent.getService(this, action.hashCode() ^ Long.hashCode(generation),
            new Intent(this, NativeVoiceRuntimeService.class).setAction(action).setData(identity)
                .putExtra("voiceGeneration", generation).putExtra("voiceStartId", sessionStartId)
                .putExtra("realtimeGeneration", realtimeGeneration)
                .putExtra("voiceInteractionId", interactionId).putExtra("voiceRecordingId", recordingId)
                .putExtra("voiceIdleTargetRevision", idleRevision).putExtra("voiceRetainedRevision", retainedRevision),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
    private static JSONObject realtimeCall(JSONObject state) {
        JSONObject realtime = state.optJSONObject("realtime");
        return realtime != null && !realtime.optString("phase", "idle").equals("idle") ? realtime : null;
    }
    private static boolean sharingCamera(JSONObject call) {
        return call.optString("phase").equals("active") && !call.optBoolean("standby") && call.optBoolean("videoSharing");
    }
    static String realtimeLabel(JSONObject call) {
        return switch (call.optString("phase")) {
            case "active" -> (call.optBoolean("standby") ? "Call standby" : "Call active") +
                (sharingCamera(call) ? " · Sharing camera" : "") +
                (call.optBoolean("muted") ? " · Muted" : "");
            case "ending" -> "Ending Realtime call";
            default -> "Connecting Realtime call";
        };
    }
    private static String nullable(JSONObject object, String key) { return object.isNull(key) ? null : object.optString(key, null); }
    private static String label(String phase) {
        switch (phase) {
            case "idle": return "Ready";
            case "synthesizing": return "Preparing speech";
            case "speaking": return "Speaking";
            case "waiting_for_reply_text": return "Waiting for reply text";
            case "waiting_for_update": return "Waiting for first update";
            case "validating": return "Checking the target thread";
            case "announcing": return "Announcing the recording thread";
            case "arming": return "Preparing microphone";
            case "listening": return "Listening";
            case "recognizing": return "Recognizing speech";
            case "submitting": return "Sending";
            case "recovering": return "Checking input delivery";
            case "recordingRecovery": return "Saved dictation";
            case "cancelling": return "Stopping audio";
            default: return "Starting voice";
        }
    }
    /** Stops only if no newer start was issued; a pending foreground start must still reach onStartCommand. */
    void finish() {
        closeOverlay();
        cameraPromoted = false;
        if (foreground) { stopForeground(STOP_FOREGROUND_REMOVE); foreground = false; }
        releaseWakeLock(); stopSelf(lastStartId);
    }
    private void releaseWakeLock() {
        working = false; main.removeCallbacks(renewWakeLock);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
    }
    void finishStart(long generation, String startId) {
        if (generation == connectionGeneration && startId != null && startId.equals(sessionStartId)) finish();
    }
    @Override public void onDestroy() {
        closeOverlay();
        // A render already queued on the main thread must not re-post the notification or reacquire the wake lock.
        foreground = false; cameraPromoted = false; unregisterReceiver(screenOn);
        if (mediaSession != null) {
            mediaSession.setActive(false); mediaSession.release();
            runtime.diagnostics.mediaSession(false, false);
        }
        releaseWakeLock();
        runtime.detached(this); super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
}
