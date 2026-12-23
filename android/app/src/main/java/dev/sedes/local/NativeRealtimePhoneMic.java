package dev.sedes.local;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioRecordingConfiguration;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Executor;
import java.util.function.Consumer;
import org.webrtc.audio.JavaAudioDeviceModule;

/** Verifies WebRTC capture while Android owns normal media playback. State lives on the media worker. */
final class NativeRealtimePhoneMic implements JavaAudioDeviceModule.AudioRecordStateCallback, AutoCloseable {
    private static final long VERIFY_TIMEOUT_MS = 2_000;
    private final Context context;
    private final AudioManager manager;
    private final Executor worker;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Consumer<Result> report;
    private final Runnable disconnected, retry;
    private long revision;
    private boolean observing, listening, recording;
    private Capture capture;

    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) disconnected.run();
        }
    };
    private final AudioManager.AudioRecordingCallback changes = new AudioManager.AudioRecordingCallback() {
        @Override public void onRecordingConfigChanged(List<AudioRecordingConfiguration> configurations) {
            // Invalidate immediately. A delayed callback may describe an earlier recorder, so read
            // the current routing on the worker before allowing another frame through.
            invalidate();
            worker.execute(NativeRealtimePhoneMic.this::check);
        }
    };

    NativeRealtimePhoneMic(Context context, AudioManager manager, Executor worker,
                           Consumer<Result> report, Runnable disconnected) {
        this.context = context;
        this.manager = manager;
        this.worker = worker;
        this.report = report;
        this.disconnected = disconnected;
        retry = () -> worker.execute(this::check);
    }

    boolean open(JavaAudioDeviceModule device) {
        AudioDeviceInfo phone = null;
        for (AudioDeviceInfo input : manager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (input.getType() != AudioDeviceInfo.TYPE_BUILTIN_MIC) continue;
            if (phone == null || "bottom".equals(input.getAddress())) phone = input;
        }
        if (phone == null) return false;
        device.setPreferredInputDevice(phone);
        manager.registerAudioRecordingCallback(changes, main);
        observing = true;
        context.registerReceiver(noisy, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
        listening = true;
        return true;
    }

    /** Called before enabling the peer's recorder, and again for every unmute or focus resume. */
    void request(boolean enabled) {
        if (!enabled) {
            main.removeCallbacks(retry);
            capture = null;
            report.accept(Result.PENDING);
        } else if (capture == null) {
            report.accept(Result.PENDING);
            capture = new Capture(inputs(), SystemClock.elapsedRealtime());
            main.postDelayed(retry, VERIFY_TIMEOUT_MS);
        } else check();
    }

    @Override public void onWebRtcAudioRecordStart() {
        worker.execute(() -> { recording = true; check(); });
    }

    @Override public void onWebRtcAudioRecordStop() {
        worker.execute(() -> { recording = false; check(); });
    }

    private List<Input> inputs() {
        List<Input> inputs = new ArrayList<>();
        for (AudioRecordingConfiguration config : manager.getActiveRecordingConfigurations()) {
            if (config.getClientAudioSource() != MediaRecorder.AudioSource.VOICE_RECOGNITION) continue;
            AudioDeviceInfo input = config.getAudioDevice();
            inputs.add(new Input(config.getClientAudioSessionId(),
                input == null ? AudioDeviceInfo.TYPE_UNKNOWN : input.getType(), config.isClientSilenced()));
        }
        return inputs;
    }

    private synchronized void invalidate() {
        revision++;
        report.accept(Result.PENDING);
    }

    private void check() {
        if (capture == null) return;
        long before;
        synchronized (this) { before = revision; }
        List<Input> current = recording ? inputs() : List.of();
        synchronized (this) {
            // Never use a snapshot taken before an intervening routing change muted the mic.
            if (before != revision) return;
            main.removeCallbacks(retry);
            Result result = capture.check(current, SystemClock.elapsedRealtime());
            if (result == Result.PENDING) main.postDelayed(retry, 100);
            report.accept(result);
        }
    }

    @Override public void close() {
        main.removeCallbacks(retry);
        capture = null;
        try {
            if (observing) manager.unregisterAudioRecordingCallback(changes);
        } finally {
            if (listening) context.unregisterReceiver(noisy);
        }
    }

    record Input(int session, int deviceType, boolean silenced) {}
    enum Result { PENDING, VERIFIED, INVALID, SILENCED }

    /** WebRTC exposes no AudioRecord or session ID. Require one new recording, then pin its session. */
    static final class Capture {
        private final Set<Integer> previous = new HashSet<>();
        private Integer session;
        private long deadline;

        Capture(List<Input> before, long now) {
            for (Input input : before) previous.add(input.session());
            deadline = now + VERIFY_TIMEOUT_MS;
        }

        Result check(List<Input> inputs, long now) {
            Input selected = null;
            for (Input input : inputs) {
                if (session == null ? previous.contains(input.session()) : input.session() != session) continue;
                if (selected != null) return Result.INVALID;
                selected = input;
            }
            if (selected != null && (selected.session() <= 0 || selected.deviceType() != AudioDeviceInfo.TYPE_UNKNOWN &&
                selected.deviceType() != AudioDeviceInfo.TYPE_BUILTIN_MIC)) return Result.INVALID;
            // Android can silence a recorder before reporting a transient focus loss. Allow
            // a fresh settling interval with the mic muted, never switching to a different session.
            if (selected == null || selected.deviceType() == AudioDeviceInfo.TYPE_UNKNOWN || selected.silenced()) {
                if (deadline == 0) deadline = now + VERIFY_TIMEOUT_MS;
                if (now < deadline) return Result.PENDING;
                return selected != null && selected.silenced() ? Result.SILENCED : Result.INVALID;
            }
            deadline = 0;
            session = selected.session();
            return Result.VERIFIED;
        }
    }
}
