package dev.sedes.local;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioDeviceCallback;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.media.AudioRouting;
import android.media.AudioTrack;
import android.media.AudioTimestamp;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;
import dev.sedes.local.NativeVoiceDiagnostics.MonitorReason;
import java.io.File;
import java.io.IOException;
import java.util.Arrays;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;
import org.json.JSONObject;

/** Bounded signed-16-bit PCM output/capture. Every callback is fenced by an audio generation. */
final class NativeVoiceAudio {
    interface Listener {
        default void inputDevicesChanged() {}
        default void interruptionChanged(String id) {}
        default void interruptionConfirmed(String id) {}
        /** First real PCM submitted to AudioTrack, excluding startup silence and staged PCM. */
        default void playbackSubmitted(String requestId) {}
        /** Observed AudioTrack head advancement, not receipt of synthesized PCM. */
        default void playbackStarted(String requestId) {}
        void drained(String requestId);
        void captureStarted(String requestId);
        default void inputRoute(String requestId, int deviceType, int source) {}
        void captured(String requestId, byte[] pcm);
        void captureEnded(String requestId);
        void failed(String requestId, String reason);
    }
    // Only instrumentation may install this package-private seam, and only in debug builds.
    interface TestSource { byte[] next(); }
    private static volatile TestSource testSource;
    static void setTestSource(TestSource source) {
        if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable");
        testSource = source;
    }
    interface TestCuePlayer { void play(String id, NativeVoiceCue.Kind kind, int percent); }
    private static volatile TestCuePlayer testCuePlayer;
    static void setTestCuePlayer(TestCuePlayer player) {
        if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable");
        testCuePlayer = player;
    }
    static final long MAX_STREAM_DURATION_MS = NativeVoicePcmSpool.MAX_DURATION_MS;
    // Consecutive chunks, cues and capture keep focus and a warm output path across this gap, as the reference app does.
    private static final long FOCUS_HOLD_MS = 1400, ROUTE_TIMEOUT_MS = 5000;
    private static final long MAX_PLAYBACK_PAUSE_MS = 10_000;
    private static final AtomicLong FOCUS_IDS = new AtomicLong();
    static final int SAMPLE_RATE = NativeVoiceCapturePolicy.SAMPLE_RATE;
    private static final int PUMP_BYTES = 64 * 1024;
    private static boolean staleSpoolsRemoved;
    private final Context context;
    private final AudioManager manager;
    private final Listener listener;
    private final NativeVoiceDiagnostics diagnostics;
    private final Object lock = new Object();
    private final ExecutorService playback = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AudioDeviceCallback deviceCallback = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] devices) { devicesChanged(); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] devices) { devicesChanged(); }
        private void devicesChanged() {
            synchronized (lock) { retryDuplexAt = 0; }
            listener.inputDevicesChanged();
        }
    };
    private boolean monitoringDevices;
    private AudioTrack track;
    private boolean tracingRoute;
    private final AudioRouting.OnRoutingChangedListener routeChanged = this::traceRoute;
    private CountDownLatch nextPlaybackHoldForTest, playbackHoldForTest;
    private PlaybackDrain lastPlaybackDrainForTest;
    private final ArrayDeque<PlaybackDrain> playbackDrainsForTest = BuildConfig.DEBUG ? new ArrayDeque<>() : null;
    private AudioRecord recorder;
    private NativeVoiceDuplex duplex;
    private NativeVoiceInput monitorInput;
    private long retryDuplexAt;
    private boolean interruptible, listenAfterDrain;
    private Interruption interruption;
    private TestSource interruptionSource;
    void setInterruptionSourceForTest(TestSource source) {
        if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable");
        synchronized (lock) { interruptionSource = source; }
    }
    private Focus focus;
    private String interruptedCaptureId;
    private long generation, focusRelease, warmUntil;
    private String request, submittedRequest, drainedRequest, retryableHandoff;
    private int rate, previousMode;
    private long frames, trackBase;
    private boolean drainPadded;
    private boolean capture, captureFinishing, communication;
    private NativeVoicePcmSpool activeSpool, stagedSpool;
    private float gain = 1f;
    private int preRoll = 512;
    /** One system focus entry. A replacement makes the earlier entry's callbacks stale. */
    private final class Focus implements AudioManager.OnAudioFocusChangeListener {
        final boolean recording;
        final String name = "sedes-voice-focus-" + FOCUS_IDS.incrementAndGet();
        AudioFocusRequest request;
        String ownerRequestId;
        boolean retryPending;
        NativeVoiceFocus state = NativeVoiceFocus.NORMAL;
        long pauseStart = -1, pausedMs;
        final Runnable pauseTimeout = () -> focusChanged(this, AudioManager.AUDIOFOCUS_LOSS);
        Focus(boolean recording, String ownerRequestId) { this.recording = recording; this.ownerRequestId = ownerRequestId; }
        void startPlaybackPause() {
            pauseStart = SystemClock.elapsedRealtime();
            main.postDelayed(pauseTimeout, MAX_PLAYBACK_PAUSE_MS);
        }
        @Override public void onAudioFocusChange(int change) { focusChanged(this, change); }
        // AudioManager derives the focus client ID from toString(); each entry needs its own.
        @Override public String toString() { return name; }
    }
    private void focusChanged(Focus entry, int change) {
        String id;
        synchronized (lock) {
            if (entry != focus) return;
            NativeVoiceFocus next = entry.state.changed(change);
            if (next == entry.state) return;
            diagnostics.focus(next, entry.recording);
            if (next != NativeVoiceFocus.LOST) {
                boolean wasPaused = entry.state == NativeVoiceFocus.PAUSED && entry.pauseStart >= 0;
                entry.state = next;
                // A reserved mic has no playback to pause. Remember the focus owner
                // in case Android silences capture or a new track reuses this entry.
                if (entry.recording || interruption != null && interruption.reserved) {
                    entry.pauseStart = -1;
                    return;
                }
                if (next == NativeVoiceFocus.PAUSED) {
                    entry.startPlaybackPause();
                    if (track != null) track.pause();
                }
                if (next != NativeVoiceFocus.NORMAL && interruptible) {
                    disarm(MonitorReason.FOCUS);
                    if (request != null) listener.interruptionChanged(request);
                }
                applyVolume();
                if (wasPaused) {
                    main.removeCallbacks(entry.pauseTimeout);
                    entry.pausedMs += SystemClock.elapsedRealtime() - entry.pauseStart;
                    if (track != null && playbackHoldForTest == null) track.play();
                    lock.notifyAll();
                }
                return;
            }
            // Keep the draining transcript, but a silent retry must not reclaim focus after an interruption.
            if (entry.recording && (!capture || captureFinishing)) {
                interruptedCaptureId = entry.ownerRequestId;
                if (!entry.retryPending) { abandonFocus(); return; }
                // Once a retry is pending, interrupt validation or startup just like an active capture.
            }
            id = request == null ? entry.ownerRequestId : request;
            abandonFocus();
            // Retire the pump under the same lock so it cannot drain after losing focus.
            if (id != null) stop();
        }
        if (id != null) listener.failed(id, "audio_focus_lost");
    }
    NativeVoiceAudio(Context context, Listener listener) {
        this(context, listener, new NativeVoiceDiagnostics(System::currentTimeMillis, SystemClock::elapsedRealtime));
    }
    NativeVoiceAudio(Context context, Listener listener, NativeVoiceDiagnostics diagnostics) {
        this.diagnostics = diagnostics;
        this.context = context.getApplicationContext(); manager = context.getSystemService(AudioManager.class); this.listener = listener;
        removeStaleSpools(this.context);
    }
    private static synchronized void removeStaleSpools(Context context) {
        if (staleSpoolsRemoved) return;
        staleSpoolsRemoved = true;
        File[] files = context.getCacheDir().listFiles((directory, name) -> name.startsWith("sedes-voice-pcm-") && name.endsWith(".pcm"));
        if (files != null) for (File file : files) file.delete();
    }
    void configure(NativeVoiceSettings settings) { synchronized (lock) { gain = settings.number("ttsGain") / 100f; preRoll = settings.number("startupPreRollMs"); } }
    boolean hasPermission() { return ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED; }
    void monitorDevices(boolean enabled) {
        synchronized (lock) {
            if (manager == null || monitoringDevices == enabled) return;
            monitoringDevices = enabled;
            if (enabled) manager.registerAudioDeviceCallback(deviceCallback, main);
            else manager.unregisterAudioDeviceCallback(deviceCallback);
        }
    }
    static NativeVoiceInput identity(AudioDeviceInfo device) {
        String name = NativeVoiceInput.sanitizeName(device.getProductName() == null ? null : device.getProductName().toString());
        return new NativeVoiceInput(device.getType(), NativeVoiceInput.stableAddress(device.getType(), Build.VERSION.SDK_INT >= 28 ? device.getAddress() : null), name);
    }
    static AudioDeviceInfo resolve(NativeVoiceInput preference, List<AudioDeviceInfo> devices) {
        List<NativeVoiceInput> identities = new ArrayList<>();
        for (AudioDeviceInfo device : devices) identities.add(identity(device));
        int index = NativeVoiceInput.resolve(preference, identities);
        return index < 0 ? null : devices.get(index);
    }
    static NativeVoiceBluetoothRoute.Device routeDevice(AudioDeviceInfo device) {
        return device == null ? null : new NativeVoiceBluetoothRoute.Device(device.getId(), identity(device));
    }
    @RequiresApi(31) private List<NativeVoiceBluetoothRoute.Device> communicationDevices() {
        List<NativeVoiceBluetoothRoute.Device> result = new ArrayList<>();
        for (AudioDeviceInfo device : manager.getAvailableCommunicationDevices()) result.add(routeDevice(device));
        return result;
    }
    static boolean bluetooth(int type) { return type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == 26; }
    private static JSONObject deviceJson(AudioDeviceInfo device) {
        NativeVoiceInput identity = identity(device);
        return NativeVoiceJson.object("id", Integer.toString(device.getId()), "label", identity.name,
            "type", identity.type, "address", identity.address);
    }
    JSONArray devices() {
        JSONArray result = new JSONArray();
        if (manager == null) return result;
        List<AudioDeviceInfo> inputs = Arrays.asList(manager.getDevices(AudioManager.GET_DEVICES_INPUTS));
        for (AudioDeviceInfo device : inputs)
            if (Build.VERSION.SDK_INT < 31 || !bluetooth(device.getType())) result.put(deviceJson(device));
        // SCO inputs can appear only after activating their communication route. List the routable headsets,
        // including duplicate names, rather than hiding ambiguity by joining inputs to outputs on name alone.
        if (Build.VERSION.SDK_INT >= 31) for (AudioDeviceInfo route : manager.getAvailableCommunicationDevices())
            if (bluetooth(route.getType())) result.put(deviceJson(route));
        return result;
    }
    // The existing audio lock serializes playback retirement, confirmation and mic ownership.
    // Never hold it across a blocking PCM read, a runtime capture callback, or a route wait.
    private void prepareMonitor(NativeVoiceSettings monitor, boolean listenAfterDrain) {
        this.listenAfterDrain = listenAfterDrain;
        boolean changed = false;
        if (monitor != null) {
            NativeVoiceInput input = NativeVoiceInput.read(monitor.value);
            changed = !java.util.Objects.equals(input, monitorInput);
            monitorInput = input;
            if (changed) retryDuplexAt = 0;
        }
        interruptible = monitor != null && Build.VERSION.SDK_INT >= 31 && (focus == null || focus.state == NativeVoiceFocus.NORMAL) &&
            SystemClock.elapsedRealtime() >= retryDuplexAt;
        if (interruptible) diagnostics.monitor(NativeVoiceDiagnostics.Monitor.PREPARING);
        else if (monitor != null) diagnostics.monitor(NativeVoiceDiagnostics.Monitor.UNAVAILABLE,
            Build.VERSION.SDK_INT < 31 ? MonitorReason.API : focus != null && focus.state != NativeVoiceFocus.NORMAL ?
                MonitorReason.FOCUS : MonitorReason.COOLDOWN);
        if (changed || (duplex != null) != interruptible) { releaseTrack(); releaseDuplex(); }
    }
    private void selectDuplex(long current) throws InterruptedException {
        if (Build.VERSION.SDK_INT < 31 || interruptionSource != null) return;
        focusRelease++; // A previous request's grace timer must not cancel a connecting headset.
        MonitorReason reason = MonitorReason.ROUTE_UNAVAILABLE;
        try {
            // A call profile can arrive after the headset's media profile. Replan split
            // routes on each chunk, including promotions with a reusable media track.
            if (duplex != null && !duplex.split && duplex.selected() && duplex.followsOutput() && hasPermission()) return;
            if (duplex != null && !duplex.split) releaseTrack();
            releaseDuplex();
            if (hasPermission()) duplex = NativeVoiceDuplex.select(manager, monitorInput);
            else reason = MonitorReason.PERMISSION;
            if (track != null && duplex != null && !duplex.split) releaseTrack();
            long deadline = SystemClock.elapsedRealtime() + ROUTE_TIMEOUT_MS;
            while (current == generation && interruptible && duplex != null) {
                if (duplex.selected()) return;
                if (SystemClock.elapsedRealtime() >= deadline) { reason = MonitorReason.ROUTE_TIMEOUT; break; }
                lock.wait(20);
            }
        } catch (RuntimeException ignored) {
            if (duplex != null && !duplex.split) releaseTrack();
        }
        if (current == generation) {
            // A failed SCO connection should not hold up every subsequent chunk. A device
            // or preference change permits an earlier retry than this bounded cooldown.
            if (interruptible) {
                diagnostics.monitor(NativeVoiceDiagnostics.Monitor.UNAVAILABLE, reason);
                retryDuplexAt = SystemClock.elapsedRealtime() + 30_000;
            }
            releaseDuplex(); interruptible = false;
        }
    }
    private void releaseDuplex() {
        if (duplex == null) return;
        try { duplex.close(); } catch (RuntimeException ignored) {}
        duplex = null;
    }
    private void applyVolume() {
        if (track != null) track.setVolume(interruption != null && interruption.lowered ? 0.03f :
            focus != null ? focus.state.volume() : 1f);
    }
    private void disarm(MonitorReason reason) {
        if (interruptible || interruption != null) diagnostics.monitor(NativeVoiceDiagnostics.Monitor.DISARMED, reason);
        interruptible = false;
        if (interruption == null) return;
        Interruption previous = interruption;
        interruption = null;
        previous.stopMic();
        applyVolume();
    }
    void disableInterruption() {
        synchronized (lock) {
            retryDuplexAt = 0;
            if (interruption == null || !interruption.reserved) disarm(MonitorReason.DISABLED);
            if (request == null && duplex != null) { releaseTrack(); releaseDuplex(); }
        }
    }
    enum Monitor {
        OFF, PREPARING, ARMED, SPEECH;
        boolean armed() { return this == ARMED || this == SPEECH; }
    }
    Monitor monitor(String id) {
        synchronized (lock) {
            if (id == null || !id.equals(request) || !interruptible || interruption != null && interruption.reserved) return Monitor.OFF;
            if (interruption == null || !interruption.armed) return Monitor.PREPARING;
            return interruption.lowered ? Monitor.SPEECH : Monitor.ARMED;
        }
    }
    boolean armed(String id) { return monitor(id).armed(); }
    // The readiness callback may be queued ahead of the worker's failure callback.
    // A full buffer or lost output route permits a fresh mic. Revoked input or focus does not.
    boolean canRetryHandoff(String id) {
        synchronized (lock) { return id.equals(retryableHandoff) && hasPermission(); }
    }
    /** Called by Record reply on the runtime owner. A drain, cancellation or route failure can win. */
    int reserveInterruption(String id) {
        synchronized (lock) {
            if (!armed(id) || !interruption.confirmed || !hasPermission() || focus == null || focus.state != NativeVoiceFocus.NORMAL) return 0;
            if (interruption.route != null && !interruption.route.acceptsOutput(track, false)) return 0;
            interruption.reserved = true;
            generation++; // fence the pump before flushing any remaining audible frames
            releaseTrack();
            if (activeSpool != null) { activeSpool.close(); activeSpool = null; }
            if (stagedSpool != null) { stagedSpool.close(); stagedSpool = null; }
            lock.notifyAll();
            return interruption.confirmedSamples;
        }
    }
    boolean attachMonitor(String id, String captureId) {
        synchronized (lock) {
            if (interruption == null || !interruption.reserved || !interruption.armed ||
                !id.equals(request) || !hasPermission() || focus == null) return false;
            if (!interruption.acceptsOutput(null)) return false;
            request = captureId;
            capture = true;
            if (!requestFocus(true)) { stop(); return false; }
            return true;
        }
    }

    private final class Interruption implements Runnable {
        final String id;
        final NativeVoiceDuplex route;
        final TestSource fixture;
        final NativeVoiceInterruptionDetector detector = new NativeVoiceInterruptionDetector();
        NativeVoiceDuplex.Mic mic;
        boolean armed, lowered, confirmed, reserved;
        volatile boolean afterPlayback;
        int confirmedSamples;
        Interruption(String id, NativeVoiceDuplex route, TestSource fixture) {
            this.id = id; this.route = route; this.fixture = fixture;
        }
        void stopMic() { if (mic != null) mic.stop(); }

        // Under lock. A changed speaker invalidates the duplex pair, but the selected
        // microphone can still be opened independently by ordinary Hands-free capture.
        boolean acceptsOutput(AudioTrack output) {
            if (route == null || route.acceptsOutput(output, capture)) return true;
            if (afterPlayback && !capture && focus != null && focus.state == NativeVoiceFocus.NORMAL) retryableHandoff = id;
            return false;
        }

        private boolean awaitOutput() throws InterruptedException {
            long deadline = SystemClock.elapsedRealtime() + 500;
            do {
                synchronized (lock) {
                    if (interruption != this || !hasPermission()) return false;
                    if (route.outputMatches(track)) return true;
                }
                Thread.sleep(10);
            } while (SystemClock.elapsedRealtime() < deadline);
            return false;
        }

        @Override public void run() {
            String failure = "microphone_device_unavailable";
            NativeVoiceDuplex.Mic input = null;
            try {
                if (fixture == null) {
                    if (!awaitOutput()) return;
                    // AudioRecord construction, effects and startup can block. Keep the playback
                    // writer free and give Stop ownership before asking Android to record.
                    input = route.new Mic();
                    synchronized (lock) {
                        if (interruption != this || !hasPermission()) return;
                        mic = input;
                    }
                    input.start();
                    synchronized (lock) { if (interruption != this) return; }
                }
                failure = read();
            } catch (SecurityException denied) { failure = "microphone_permission_required"; }
            catch (RuntimeException | InterruptedException lost) { failure = "microphone_read_failed"; }
            finally {
                if (input != null) {
                    synchronized (lock) { mic = null; armed = false; }
                    input.close();
                }
                synchronized (lock) {
                    if (interruption == this) {
                        String owner = request;
                        boolean finished = captureFinishing;
                        disarm(finished ? MonitorReason.STOPPED : switch (failure) {
                            case "microphone_permission_required" -> MonitorReason.PERMISSION;
                            case "microphone_device_unavailable" -> MonitorReason.ROUTE_UNAVAILABLE;
                            case "microphone_silenced" -> MonitorReason.MIC_SILENCED;
                            case "playback_stalled" -> MonitorReason.PLAYBACK_STALLED;
                            case "interruption_timeout" -> MonitorReason.TIMEOUT;
                            default -> MonitorReason.MIC_FAILED;
                        });
                        if (reserved) {
                            if (afterPlayback && !capture && failure.equals("interruption_timeout")) retryableHandoff = id;
                            if (!finished) failure = captureFailure(owner, failure);
                            stop();
                            if (finished) listener.captureEnded(owner); else listener.failed(owner, failure);
                        } else listener.interruptionChanged(id);
                    }
                }
            }
        }
        private String read() throws InterruptedException {
            ArrayDeque<byte[]> pending = new ArrayDeque<>();
            String attached = null;
            long initialRouteDeadline = SystemClock.elapsedRealtime() + 500;
            long lastAudible = SystemClock.elapsedRealtime();
            int check = 0, tailFrames = 0;
            boolean resuming = false;
            while (true) {
                int size = attached == null || resuming && tailFrames < 15
                    ? NativeVoiceInterruptionDetector.FRAME_BYTES : NativeSpeechTransport.PCM_PACKET_BYTES;
                boolean beganAfterDrain = afterPlayback;
                byte[] frame = fixture == null ? mic.read(size) : fixture.next();
                if (frame == null) return "microphone_device_unavailable";
                if (fixture != null) Thread.sleep(20);
                boolean validate = !armed || confirmed || resuming || check++ % 5 == 0;
                if (validate && !hasPermission()) return "microphone_permission_required";
                String micFailure = validate && mic != null ? mic.failure() : null;
                if (micFailure != null) {
                    // Discard all frames until pairing is verified. A change after that is terminal.
                    if (!armed && SystemClock.elapsedRealtime() < initialRouteDeadline) continue;
                    return micFailure;
                }
                boolean starting = attached == null;
                synchronized (lock) {
                    if (interruption != this || captureFinishing) return "microphone_device_unavailable";
                    if (validate && !acceptsOutput(track))
                        return "microphone_device_unavailable";
                    if (validate && !reserved && !confirmed && route != null) {
                        // A stalled TTS stream must not leave a silent microphone open.
                        if ((track.getPlaybackHeadPosition() & 0xffffffffL) < trackBase + frames)
                            lastAudible = SystemClock.elapsedRealtime();
                        else if (SystemClock.elapsedRealtime() - lastAudible > 500) return "playback_stalled";
                    }
                    if (!armed) {
                        armed = true;
                        diagnostics.monitor(NativeVoiceDiagnostics.Monitor.ARMED);
                        listener.interruptionChanged(id);
                    }
                    resuming = afterPlayback;
                    if (capture && (!resuming || beganAfterDrain)) attached = request;
                }
                if (resuming && !beganAfterDrain) {
                    // Keep the comparison clock continuous. Never send a frame that
                    // straddled the playback boundary to dictation.
                    detector.observeVoice(frame);
                    continue;
                }
                // The last sound can still be arriving at the mic after Android reports drain.
                // Keep the 20 ms echo comparison for the first 300 ms, even on a fast attach.
                if (resuming && tailFrames < 15) {
                    detector.suppressPlaybackEcho(frame);
                    tailFrames++;
                }
                if (attached != null) {
                    if (!starting) listener.captured(attached, frame);
                    else {
                        pending.addLast(frame);
                        if (!resuming) listener.captureStarted(attached);
                        // Match the recording queue's 100 ms packet size, even for a slow handoff.
                        while (!pending.isEmpty()) {
                            int bytes = Math.min(pending.size() * frame.length, NativeSpeechTransport.PCM_PACKET_BYTES);
                            byte[] packet = new byte[bytes];
                            for (int i = 0; i < bytes; i += frame.length)
                                System.arraycopy(pending.removeFirst(), 0, packet, i, frame.length);
                            listener.captured(attached, packet);
                        }
                        // A queued reply may preempt a silent session. Let the capture policy
                        // see all buffered words before the runtime makes that decision.
                        if (resuming) listener.captureStarted(attached);
                    }
                } else if (confirmed || resuming) {
                    if (pending.size() >= 250) return "interruption_timeout"; // 5 s, at most 50 of 64 recording packets
                    pending.addLast(frame);
                } else {
                    NativeVoiceInterruptionDetector.Change change = detector.accept(frame);
                    if (change == NativeVoiceInterruptionDetector.Change.NONE) continue;
                    synchronized (lock) {
                        if (interruption != this) return "microphone_device_unavailable";
                        if (afterPlayback) continue; // The detector was still processing a playback frame.
                        if (change == NativeVoiceInterruptionDetector.Change.CONFIRM) {
                            diagnostics.monitor(NativeVoiceDiagnostics.Monitor.CONFIRM);
                            detector.transferTo(pending);
                            confirmedSamples = pending.size() * NativeVoiceInterruptionDetector.FRAME_BYTES / 2;
                            confirmed = true;
                            listener.interruptionConfirmed(id);
                        } else {
                            lowered = change == NativeVoiceInterruptionDetector.Change.LOWER;
                            diagnostics.monitor(lowered ? NativeVoiceDiagnostics.Monitor.LOWER : NativeVoiceDiagnostics.Monitor.RESTORE);
                            applyVolume();
                            listener.interruptionChanged(id);
                        }
                    }
                }
            }
        }
    }

    void begin(String id) { begin(id, null, false); }
    void begin(String id, NativeVoiceSettings monitor, boolean listenAfterDrain) {
        synchronized (lock) {
            stop(monitor != null);
            prepareMonitor(monitor, listenAfterDrain);
            activateSpool(new NativeVoicePcmSpool(id, context.getCacheDir()));
        }
    }

    /** The next request may receive PCM while the current track drains. It never takes audio focus here. */
    boolean stage(String id) {
        synchronized (lock) {
            if (capture || stagedSpool != null || id.equals(request) || interruption != null && interruption.reserved) return false;
            stagedSpool = new NativeVoicePcmSpool(id, context.getCacheDir());
            return true;
        }
    }

    /** Called after the preceding physical drain, even if the staged HTTP response has not arrived yet. */
    boolean promote(String id) { return promote(id, null, false); }
    boolean promote(String id, NativeVoiceSettings monitor, boolean listenAfterDrain) {
        synchronized (lock) {
            if (request != null || capture || stagedSpool == null || !id.equals(stagedSpool.requestId)) return false;
            NativeVoicePcmSpool next = stagedSpool;
            stagedSpool = null;
            generation++;
            prepareMonitor(monitor, listenAfterDrain);
            activateSpool(next);
            return true;
        }
    }

    void discardStaged(String id) {
        synchronized (lock) {
            if (stagedSpool != null && stagedSpool.requestId.equals(id)) {
                stagedSpool.close();
                stagedSpool = null;
                if (request == null) releaseTrack();
            }
        }
    }

    private void activateSpool(NativeVoicePcmSpool spool) {
        if (track != null) {
            // The preceding request drained at its exact PCM frontier on this same-rate track.
            trackBase += frames;
            frames = 0;
        }
        drainPadded = false;
        activeSpool = spool;
        submittedRequest = null;
        drainedRequest = null;
        request = spool.requestId;
        // requestFocus renews the grace period when PCM arrives. A stalled next synthesis does not hold focus.
        lastPlaybackDrainForTest = null;
        long current = generation;
        playback.execute(() -> pump(current, spool));
    }

    void pcm(String id, int sampleRate, byte[] pcm) {
        pcm(id, sampleRate, pcm, null);
    }

    private NativeVoicePcmSpool spoolFor(String id) {
        if (activeSpool != null && activeSpool.requestId.equals(id)) return activeSpool;
        if (stagedSpool != null && stagedSpool.requestId.equals(id)) return stagedSpool;
        return null;
    }

    private void pcm(String id, int sampleRate, byte[] pcm, Float overrideGain) {
        String failure;
        synchronized (lock) {
            NativeVoicePcmSpool spool = spoolFor(id);
            if (spool == null) return;
            try {
                spool.append(sampleRate, pcm, overrideGain == null ? gain : overrideGain);
                if (spool == activeSpool) lock.notifyAll();
                return;
            } catch (IllegalArgumentException error) {
                failure = error.getMessage();
            } catch (IOException | SecurityException error) {
                failure = "speech_storage_unavailable";
            }
            if (spool == stagedSpool) discardStaged(id);
            else stop();
        }
        listener.failed(id, failure);
    }

    // A byte still carried at the end belongs to this request and is not played.
    void end(String id) {
        synchronized (lock) {
            NativeVoicePcmSpool spool = spoolFor(id);
            if (spool != null) {
                spool.end();
                if (spool == activeSpool) lock.notifyAll();
            }
        }
    }

    private void pump(long current, NativeVoicePcmSpool spool) {
        String id = spool.requestId;
        byte[] buffer = new byte[PUMP_BYTES];
        long deadline = SystemClock.elapsedRealtime() + MAX_STREAM_DURATION_MS + 60000;
        boolean started = false, submitted = false;
        try {
            while (true) {
                int count, warmup = 0;
                synchronized (lock) {
                    while (current == generation && spool.available() == 0 && !spool.ended()) {
                        if (SystemClock.elapsedRealtime() >= deadline) throw new IllegalStateException("speech_timeout");
                        lock.wait(100);
                    }
                    if (current != generation) return;
                    if (spool.available() == 0 && spool.ended()) break;
                    if (!submitted && interruptible) {
                        selectDuplex(current);
                        if (current != generation) return;
                    }
                    if (track == null) {
                        // Hardware warmup only after a cold start; a consecutive track follows recent playback.
                        boolean warm = SystemClock.elapsedRealtime() < warmUntil;
                        openTrack(spool.sampleRate()); if (!warm) warmup = preRoll * spool.sampleRate() / 1000 * 2;
                    } else if (!submitted && !requestFocus(false)) throw new IllegalStateException("audio_focus_unavailable");
                    count = spool.read(buffer);
                }
                if (warmup > 0) {
                    byte[] silence = new byte[Math.min(PUMP_BYTES, warmup)];
                    while (warmup > 0 && current(current)) { int size = Math.min(silence.length, warmup); write(current, silence, size, null); warmup -= size; }
                }
                write(current, buffer, count, submitted ? null : id);
                submitted = true;
                if (!started) started = notifyPlaybackStarted(current, id);
                if (SystemClock.elapsedRealtime() >= deadline) throw new IllegalStateException("speech_timeout");
            }
            long drainDeadline = playbackTime() + 15000;
            long drainFrames = primeDrain(current, drainDeadline);
            if (drainFrames < 0) return;
            while (true) {
                if (!started) started = notifyPlaybackStarted(current, id);
                synchronized (lock) {
                    if (current != generation) return;
                    if (track == null) throw new IllegalStateException("empty_pcm_stream");
                    if ((track.getPlaybackHeadPosition() & 0xffffffffL) >= drainFrames) break;
                }
                if (playbackTime() >= drainDeadline) throw new IllegalStateException("playback_drain_timeout");
                Thread.sleep(10);
            }
            synchronized (lock) {
                if (current != generation) return;
                // Preserve hardware evidence before release resets the playback head; no PCM is retained.
                if (BuildConfig.DEBUG) {
                    AudioTimestamp timestamp = new AudioTimestamp();
                    boolean timestamped = track.getTimestamp(timestamp) && timestamp.framePosition > 0;
                    lastPlaybackDrainForTest = new PlaybackDrain(id, rate, frames, (track.getPlaybackHeadPosition() & 0xffffffffL) - trackBase,
                        timestamped ? timestamp.nanoTime - (timestamp.framePosition - trackBase) * 1_000_000_000L / rate : 0);
                    if (playbackDrainsForTest.size() == 32) playbackDrainsForTest.removeFirst();
                    playbackDrainsForTest.addLast(lastPlaybackDrainForTest);
                }
                drainedRequest = id;
                if (duplex != null && !interruptible) { releaseTrack(); releaseDuplex(); }
                boolean hold = listenAfterDrain && stagedSpool == null && armed(id) &&
                    focus != null && focus.state == NativeVoiceFocus.NORMAL && hasPermission() &&
                    (duplex == null || duplex.acceptsOutput(track, false));
                if (hold) {
                    // Only the mic worker survives. Unconfirmed playback history never
                    // enters dictation. A confirmation already posted gets first refusal.
                    if (!interruption.confirmed) {
                        interruption.reserved = true;
                        interruption.afterPlayback = true;
                    }
                    main.postDelayed(() -> expireHandoff(id), 5000);
                } else {
                    disarm(MonitorReason.DRAINED);
                    request = null;
                    releaseFocusLater();
                }
                if (drainPadded || !stagedOutputReady()) releaseTrack();
                spool.close(); activeSpool = null;
            }
            listener.drained(id);
        } catch (Exception error) {
            failCurrent(current, id, code(error, "playback_failed", "speech_timeout", "audio_focus_unavailable", "empty_pcm_stream", "playback_drain_timeout"));
        }
    }
    private boolean notifyPlaybackStarted(long current, String id) {
        try {
            AudioTrack output;
            synchronized (lock) {
                if (current != generation || track == null || (track.getPlaybackHeadPosition() & 0xffffffffL) <= trackBase) return false;
                output = track;
            }
            traceRoute(output);
            listener.playbackStarted(id);
            return true;
        } catch (RuntimeException ignored) { return false; }
    }
    /** Includes PCM accepted by the device before the runtime handler processes its callback. */
    boolean submitted(String id) { synchronized (lock) { return id != null && id.equals(submittedRequest); } }
    /** A retirement on the runtime handler can overtake the posted drain callback. */
    boolean physicallyDrained(String id) { synchronized (lock) { return id != null && id.equals(drainedRequest); } }
    long pendingPcmBytes() { synchronized (lock) { return activeSpool == null ? 0 : activeSpool.available(); } }
    File spoolForTest() { if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable"); synchronized (lock) { return activeSpool == null ? null : activeSpool.file(); } }
    AudioTrack trackForTest() { if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable"); synchronized (lock) { return track; } }
    static final class PlaybackDrain {
        final String requestId;
        final int sampleRate;
        final long writtenFrames, playedFrames;
        // Frame zero on AudioTimestamp’s monotonic output clock. Used only for continuous, prebuffered fixtures.
        final long frameZeroNanos;
        PlaybackDrain(String requestId, int sampleRate, long writtenFrames, long playedFrames, long frameZeroNanos) {
            this.requestId = requestId; this.sampleRate = sampleRate; this.writtenFrames = writtenFrames; this.playedFrames = playedFrames;
            this.frameZeroNanos = frameZeroNanos;
        }
    }
    PlaybackDrain playbackDrainForTest() { if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable"); synchronized (lock) { return lastPlaybackDrainForTest; } }
    /** Completed request evidence survives the following cue; never stores PCM or grows with session length. */
    List<PlaybackDrain> playbackDrainsForTest() {
        if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable");
        synchronized (lock) { return new ArrayList<>(playbackDrainsForTest); }
    }
    AudioRecord recorderForTest() { if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable"); synchronized (lock) { return recorder; } }
    NativeVoiceDuplex.Mic monitorMicForTest() {
        if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable");
        synchronized (lock) { return interruption == null ? null : interruption.mic; }
    }
    Object focusForTest() { if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable"); synchronized (lock) { return focus; } }
    // Hold one real track before play(); signal only when its full buffer blocks drain priming.
    CountDownLatch holdNextPlaybackForTest() {
        if (!BuildConfig.DEBUG) throw new IllegalStateException("test_audio_unavailable");
        synchronized (lock) { nextPlaybackHoldForTest = new CountDownLatch(1); return nextPlaybackHoldForTest; }
    }
    private boolean stagedOutputReady() {
        // A retained AudioTrack has a 32-bit frame head. Leave room for the entire following request.
        return stagedSpool != null && stagedSpool.sampleRate() == rate && stagedSpool.available() > 0 &&
            trackBase + frames + rate * MAX_STREAM_DURATION_MS / 1000 < 0xffff_ffffL;
    }
    /** Hardware drain and route-switch deadlines measure playing time, excluding focus pauses. */
    private long playbackTime() {
        synchronized (lock) {
            if (focus == null) return SystemClock.elapsedRealtime();
            return (focus.state == NativeVoiceFocus.PAUSED ? focus.pauseStart : SystemClock.elapsedRealtime()) - focus.pausedMs;
        }
    }
    private long primeDrain(long current, long deadline) throws InterruptedException {
        AudioTrack output; long target, head;
        boolean continuous;
        synchronized (lock) {
            if (current != generation) return -1;
            if (track == null) throw new IllegalStateException("empty_pcm_stream");
            output = track; target = trackBase + frames;
            head = output.getPlaybackHeadPosition() & 0xffffffffL;
            continuous = stagedOutputReady() && head > trackBase;
        }
        // For a moving track and ready successor, let the real audio drain without queuing any silence.
        // An underrun or a held/short track falls back to the regular priming path.
        long lastProgress = SystemClock.elapsedRealtime();
        while (head < target && continuous && SystemClock.elapsedRealtime() - lastProgress < 120) {
            Thread.sleep(5);
            synchronized (lock) {
                if (current != generation || track != output) return -1;
                long nextHead = output.getPlaybackHeadPosition() & 0xffffffffL;
                if (nextHead > head) lastProgress = SystemClock.elapsedRealtime();
                head = nextHead;
            }
        }
        if (head >= target) return target;
        // A short stream or final tail after underrun may not reach Android's start threshold.
        // Prime one full buffer, but finish at the real PCM target and discard leftover silence.
        long remaining = output.getBufferSizeInFrames() * 2L;
        if (remaining <= 0) throw new IllegalStateException("playback_format_unavailable");
        byte[] silence = new byte[(int) Math.min(PUMP_BYTES, remaining)];
        while (remaining > 0) {
            synchronized (lock) {
                if (current != generation || track != output) return -1;
                if ((output.getPlaybackHeadPosition() & 0xffffffffL) >= target) return target;
            }
            if (playbackTime() >= deadline) throw new IllegalStateException("playback_drain_timeout");
            int count = output.write(silence, 0, (int) Math.min(silence.length, remaining), AudioTrack.WRITE_NON_BLOCKING);
            if (count < 0) throw new IllegalStateException("pcm_write_failed");
            if (count == 0) {
                if (BuildConfig.DEBUG) synchronized (lock) {
                    if (current == generation && track == output && playbackHoldForTest != null) playbackHoldForTest.countDown();
                }
                Thread.sleep(10);
            }
            else {
                synchronized (lock) { if (current == generation && track == output) drainPadded = true; }
                remaining -= count;
            }
        }
        return target;
    }
    void cue(String id, NativeVoiceCue.Kind kind, int percent) {
        TestCuePlayer fixture = BuildConfig.DEBUG ? testCuePlayer : null;
        if (fixture != null) { stop(); fixture.play(id, kind, percent); return; }
        begin(id);
        pcm(id, NativeVoiceCue.SAMPLE_RATE, NativeVoiceCue.pcm(kind), percent / 100f); end(id);
    }
    /** Preserve recognition already draining, then transfer any held focus to retry preparation. */
    boolean prepareCaptureRetry(String previousId) {
        synchronized (lock) {
            if (previousId.equals(interruptedCaptureId)) return false;
            if (focus != null && focus.recording && previousId.equals(focus.ownerRequestId)) focus.retryPending = true;
            return true;
        }
    }
    boolean record(String id, NativeVoiceInput inputDevice, String continuingCaptureId) {
        final long current;
        synchronized (lock) {
            // A focus callback can win the lock just before its cancellation reaches the runtime.
            if (continuingCaptureId != null && continuingCaptureId.equals(interruptedCaptureId)) return false;
            stop();
            request = id; capture = true; captureFinishing = false; current = generation; focusRelease++;
        }
        new Thread(() -> capture(current, id, inputDevice), "sedes-voice-capture").start();
        return true;
    }
    /**
     * Closes physical capture without invalidating its generation. The capture worker delivers captureEnded only
     * after any in-progress captured callback has returned and the recorder is released. The recording coordinator
     * closes its own queue acceptance at the user's finish boundary and drains already accepted PCM separately.
     */
    void finishRecord(String id) {
        AudioRecord input;
        synchronized (lock) {
            if (!capture || !id.equals(request) || captureFinishing) return;
            captureFinishing = true;
            input = recorder;
            if (interruption != null) interruption.stopMic();
            lock.notifyAll();
        }
        // Stop unblocks a native blocking read. Its expected abort is handled by the capture worker.
        if (input != null) try { input.stop(); } catch (Exception ignored) {}
    }
    private boolean acceptingCapture(long current) {
        synchronized (lock) { return current == generation && capture && !captureFinishing; }
    }
    private boolean finishingCapture(long current) {
        synchronized (lock) { return current == generation && capture && captureFinishing; }
    }
    private void capture(long current, String id, NativeVoiceInput inputDevice) {
        AudioRecord local = null;
        CaptureHealth health = null;
        boolean ended = false;
        String failure = null;
        try {
            if (!hasPermission()) throw new SecurityException("microphone_permission_required");
            TestSource fixture = BuildConfig.DEBUG ? testSource : null;
            if (fixture == null) {
                AudioDeviceInfo preferred = null;
                boolean bluetooth;
                synchronized (lock) {
                    if (!acceptingCapture(current)) { ended = finishingCapture(current); return; }
                    if (!requestFocus(true)) throw new IllegalStateException("audio_focus_unavailable");
                    bluetooth = inputDevice != null && bluetooth(inputDevice.type);
                    if (bluetooth) {
                        previousMode = manager.getMode(); manager.setMode(AudioManager.MODE_IN_COMMUNICATION); communication = true;
                        if (Build.VERSION.SDK_INT >= 31) {
                            AudioDeviceInfo route = resolve(inputDevice, manager.getAvailableCommunicationDevices());
                            if (route == null) throw new IllegalStateException("microphone_device_unavailable");
                            if (!manager.setCommunicationDevice(route)) throw new IllegalStateException("microphone_route_failed");
                        }
                    }
                }
                if (bluetooth && !awaitRoute(current, inputDevice)) { ended = finishingCapture(current); return; }
                boolean systemPaired = bluetooth && Build.VERSION.SDK_INT >= 31;
                synchronized (lock) {
                    if (!acceptingCapture(current)) { ended = finishingCapture(current); return; }
                    if (inputDevice != null && !systemPaired) {
                        // Legacy SCO can replace its input ID; resolve after the link is ready on every capture.
                        preferred = resolve(inputDevice, Arrays.asList(manager.getDevices(AudioManager.GET_DEVICES_INPUTS)));
                        if (preferred == null) throw new IllegalStateException("microphone_device_unavailable");
                    }
                    int minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                    if (minimum <= 0) throw new IllegalStateException("microphone_format_unavailable");
                    if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
                        throw new SecurityException("microphone_permission_required");
                    local = new AudioRecord(bluetooth ? MediaRecorder.AudioSource.VOICE_COMMUNICATION : MediaRecorder.AudioSource.VOICE_RECOGNITION,
                        SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(minimum, SAMPLE_RATE / 5 * 2));
                    if (local.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("microphone_unavailable");
                    if (local.getSampleRate() != SAMPLE_RATE || local.getChannelCount() != 1 ||
                        local.getAudioFormat() != AudioFormat.ENCODING_PCM_16BIT)
                        throw new IllegalStateException("microphone_format_unavailable");
                    if (preferred != null && !local.setPreferredDevice(preferred)) throw new IllegalStateException("microphone_route_failed");
                    recorder = local;
                    // On API 31+, setCommunicationDevice owns source pairing. Input/output names need not match.
                    health = new CaptureHealth(local, current, id, preferred == null ? null : Integer.toString(preferred.getId()),
                        systemPaired ? inputDevice : null);
                    health.register();
                    local.startRecording();
                    if (local.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException("microphone_start_failed");
                }
                if (!health.awaitInitialRoute()) { ended = finishingCapture(current); return; }
            }
            if (acceptingCapture(current)) listener.captureStarted(id);
            byte[] buffer = new byte[NativeVoiceCapturePolicy.FRAME_SAMPLES * 2];
            while (acceptingCapture(current)) {
                byte[] chunk;
                if (fixture != null) { chunk = fixture.next(); if (chunk == null) break; Thread.sleep(10); }
                else {
                    int count;
                    try { count = local.read(buffer, 0, buffer.length, AudioRecord.READ_BLOCKING); }
                    catch (RuntimeException stopped) { if (finishingCapture(current)) break; throw stopped; }
                    if (count <= 0) {
                        if (finishingCapture(current)) break;
                        throw new IllegalStateException("microphone_read_failed");
                    }
                    chunk = Arrays.copyOf(buffer, count);
                }
                if (!acceptingCapture(current)) break;
                if ((chunk.length & 1) != 0) throw new IllegalStateException("microphone_format_unavailable");
                if (chunk.length > 0) listener.captured(id, chunk);
            }
            ended = current(current);
        } catch (Exception error) {
            if (current(current)) failure = error instanceof SecurityException ? "microphone_permission_required" :
                code(error, "microphone_failed", "audio_focus_unavailable", "microphone_device_unavailable", "microphone_route_failed",
                    "microphone_silenced", "microphone_format_unavailable", "microphone_read_failed");
        }
        finally {
            if (health != null) health.close();
            synchronized (lock) {
                if (recorder == local) recorder = null;
                if (local != null) { try { local.stop(); } catch (Exception ignored) {} local.release(); }
                if (current == generation) {
                    if (failure != null) failure = captureFailure(id, failure);
                    capture = false; captureFinishing = false; request = null; releaseCommunication(); releaseFocusLater();
                }
            }
            if (current(current)) {
                if (failure != null) listener.failed(id, failure);
                else if (ended) listener.captureEnded(id);
            }
        }
    }

    /** Under lock, for the current microphone only. A silenced recording must not retry silently. */
    private String captureFailure(String id, String reason) {
        if (focus == null) return reason;
        String failure = focus.state.captureFailure(reason);
        if (failure.equals("audio_focus_lost")) {
            interruptedCaptureId = id;
            abandonFocus();
        }
        return failure;
    }

    /** Routing exists on every supported API; explicit silencing is observable from API 29. */
    private final class CaptureHealth implements AutoCloseable {
        final AudioRecord input;
        final long token;
        final String id, preferredId;
        final NativeVoiceInput communicationPreference;
        NativeVoiceBluetoothRoute bluetoothRoute;
        AutoCloseable communicationObserver;
        final AudioRouting.OnRoutingChangedListener routing = ignored -> check();
        AudioManager.AudioRecordingCallback recording;
        int routeId = -1;
        boolean armed;
        CaptureHealth(AudioRecord input, long token, String id, String preferredId, NativeVoiceInput communicationPreference) {
            this.input = input; this.token = token; this.id = id; this.preferredId = preferredId;
            this.communicationPreference = communicationPreference;
        }
        void register() {
            input.addOnRoutingChangedListener(routing, main);
            if (Build.VERSION.SDK_INT >= 29) registerRecording();
            if (Build.VERSION.SDK_INT >= 31 && communicationPreference != null) communicationObserver = new CommunicationObserver(this);
        }
        @RequiresApi(29) private void registerRecording() {
            recording = new AudioManager.AudioRecordingCallback() {
                @Override public void onRecordingConfigChanged(List<AudioRecordingConfiguration> configurations) { check(); }
            };
            input.registerAudioRecordingCallback(command -> main.post(command), recording);
        }
        boolean awaitInitialRoute() throws InterruptedException {
            long deadline = SystemClock.elapsedRealtime() + ROUTE_TIMEOUT_MS;
            while (acceptingCapture(token)) {
                AudioDeviceInfo routed = input.getRoutedDevice();
                if (routed != null) {
                    if (preferredId != null && !preferredId.equals(Integer.toString(routed.getId())))
                        throw new IllegalStateException("microphone_route_failed");
                    synchronized (lock) {
                        if (Build.VERSION.SDK_INT >= 31 && communicationPreference != null) {
                            bluetoothRoute = NativeVoiceBluetoothRoute.begin(communicationPreference, communicationDevices(),
                                routeDevice(manager.getCommunicationDevice()), routeDevice(routed));
                            if (bluetoothRoute == null) throw new IllegalStateException("microphone_route_failed");
                        }
                        routeId = routed.getId(); armed = true;
                    }
                    if (silenced()) throw new IllegalStateException("microphone_silenced");
                    if (BuildConfig.DEBUG) listener.inputRoute(id, routed.getType(), input.getAudioSource());
                    return true;
                }
                if (SystemClock.elapsedRealtime() >= deadline) throw new IllegalStateException("microphone_route_failed");
                Thread.sleep(10);
            }
            return false;
        }
        private boolean silenced() {
            if (Build.VERSION.SDK_INT < 29) return false;
            AudioRecordingConfiguration configuration = input.getActiveRecordingConfiguration();
            return configuration != null && configuration.isClientSilenced();
        }
        void check() { check(null, false); }
        void check(AudioDeviceInfo communicationDevice, boolean fromCommunicationCallback) {
            String reason = null;
            synchronized (lock) {
                if (!armed || !acceptingCapture(token) || recorder != input) return;
                AudioDeviceInfo actual = input.getRoutedDevice();
                if (silenced()) reason = captureFailure(id, "microphone_silenced");
                else if (actual == null || actual.getId() != routeId) reason = "microphone_device_unavailable";
                else if (Build.VERSION.SDK_INT >= 31 && bluetoothRoute != null && !bluetoothRoute.accepts(communicationDevices(),
                    routeDevice(fromCommunicationCallback ? communicationDevice : manager.getCommunicationDevice()), routeDevice(actual)))
                    reason = "microphone_device_unavailable";
            }
            if (reason != null) failCurrent(token, id, reason);
        }
        @Override public void close() {
            synchronized (lock) { armed = false; }
            try { input.removeOnRoutingChangedListener(routing); } catch (Exception ignored) {}
            if (Build.VERSION.SDK_INT >= 29 && recording != null)
                try { input.unregisterAudioRecordingCallback(recording); } catch (Exception ignored) {}
            if (communicationObserver != null) {
                try { communicationObserver.close(); } catch (Exception ignored) {}
                communicationObserver = null;
            }
        }
    }
    /** Isolated so the API 31 listener type is never loaded on older Android versions. */
    @RequiresApi(31) private final class CommunicationObserver implements AutoCloseable {
        final AudioManager.OnCommunicationDeviceChangedListener listener;
        CommunicationObserver(CaptureHealth health) {
            listener = device -> health.check(device, true);
            manager.addOnCommunicationDeviceChangedListener(command -> main.post(command), listener);
        }
        @Override public void close() { manager.removeOnCommunicationDeviceChangedListener(listener); }
    }
    /** Waits outside the lock for the Bluetooth voice route; false when the request was replaced meanwhile. */
    private boolean awaitRoute(long current, NativeVoiceInput route) throws InterruptedException {
        CountDownLatch connected = new CountDownLatch(1);
        BroadcastReceiver receiver = null;
        if (Build.VERSION.SDK_INT < 31) {
            // The sticky state is current, and starting an already connected link does not rebroadcast it.
            receiver = new BroadcastReceiver() {
                @Override public void onReceive(Context ignored, Intent intent) {
                    if (intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, AudioManager.SCO_AUDIO_STATE_ERROR) == AudioManager.SCO_AUDIO_STATE_CONNECTED) connected.countDown();
                }
            };
            context.registerReceiver(receiver, new IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED), null, main);
        }
        try {
            if (receiver != null) synchronized (lock) { if (!acceptingCapture(current)) return false; manager.startBluetoothSco(); }
            long deadline = SystemClock.elapsedRealtime() + ROUTE_TIMEOUT_MS;
            while (!(Build.VERSION.SDK_INT >= 31 ? routed(route) : connected.getCount() == 0)) {
                if (!acceptingCapture(current)) return false;
                if (SystemClock.elapsedRealtime() >= deadline) throw new IllegalStateException("microphone_route_failed");
                connected.await(50, TimeUnit.MILLISECONDS);
            }
            return acceptingCapture(current);
        } finally { if (receiver != null) context.unregisterReceiver(receiver); }
    }
    // Android reports a Bluetooth SCO communication device only once its audio link is connected.
    @RequiresApi(31) private boolean routed(NativeVoiceInput preference) {
        return NativeVoiceBluetoothRoute.selectedSink(preference, communicationDevices(), routeDevice(manager.getCommunicationDevice())) != null;
    }
    private static String code(Exception error, String fallback, String... specific) {
        for (String code : specific) if (code.equals(error.getMessage())) return code;
        return fallback;
    }
    private boolean current(long value) { synchronized (lock) { return value == generation; } }
    /** Query Android outside the audio lock. Ignore results from a replaced track. */
    private void traceRoute(AudioRouting source) {
        if (!diagnostics.enabled() || !(source instanceof AudioTrack output)) return;
        try {
            AudioDeviceInfo device = output.getRoutedDevice();
            int type = device == null ? AudioDeviceInfo.TYPE_UNKNOWN : device.getType();
            int mode = manager.getMode();
            boolean communication = output.getAudioAttributes().getUsage() == AudioAttributes.USAGE_VOICE_COMMUNICATION;
            synchronized (lock) {
                if (track == output) diagnostics.route(type, mode, communication, duplex != null && duplex.split);
            }
        } catch (RuntimeException ignored) {}
    }
    private void openTrack(int sampleRate) {
        if (!requestFocus(false)) throw new IllegalStateException("audio_focus_unavailable");
        int minimum = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (minimum <= 0) throw new IllegalStateException("playback_format_unavailable");
        track = new AudioTrack.Builder().setAudioAttributes(new AudioAttributes.Builder()
            .setUsage(duplex == null ? AudioAttributes.USAGE_MEDIA : duplex.playbackUsage())
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()).setAudioFormat(new AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(sampleRate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setBufferSizeInBytes(Math.max(minimum, sampleRate / 5 * 2)).setTransferMode(AudioTrack.MODE_STREAM).build();
        if (track.getState() != AudioTrack.STATE_INITIALIZED) throw new IllegalStateException("playback_unavailable");
        if (diagnostics.enabled()) {
            try {
                track.addOnRoutingChangedListener(routeChanged, main);
                tracingRoute = true;
            } catch (RuntimeException ignored) {}
        }
        track.setVolume(focus.state.volume());
        rate = sampleRate; frames = 0; trackBase = 0;
        playbackHoldForTest = BuildConfig.DEBUG ? nextPlaybackHoldForTest : null;
        nextPlaybackHoldForTest = null;
        if (playbackHoldForTest == null && focus.state.allowsOutput()) track.play();
    }
    /** Only the pump replaces a live track. Let its short hardware buffer finish, then
     * continue the same spool on normal media routing if monitoring lost its device. */
    private void resumeMedia(long current) throws InterruptedException {
        if (duplex == null || interruptible) return;
        // A split route is already a media track. Android can reroute it without a cut.
        if (duplex.split) { releaseDuplex(); return; }
        int sampleRate = rate;
        long deadline = playbackTime() + 350;
        while (current == generation && (track.getPlaybackHeadPosition() & 0xffffffffL) < trackBase + frames &&
            playbackTime() < deadline) lock.wait(10);
        if (current != generation) return;
        releaseTrack(); releaseDuplex();
        openTrack(sampleRate);
        if (diagnostics.enabled()) {
            AudioTrack replacement = track;
            main.post(() -> traceRoute(replacement));
        }
    }
    private void write(long current, byte[] bytes, int length, String firstSubmission) throws InterruptedException {
        int offset = 0;
        // Publish commitment atomically with the first accepted sample. A blocking write of a large chunk
        // can return well after playback has started, and Stop must be able to observe the correct frontier.
        while (firstSubmission != null) {
            synchronized (lock) {
                if (current != generation || track == null) return;
                int count = track.write(bytes, 0, 2, AudioTrack.WRITE_NON_BLOCKING);
                if (count < 0) throw new IllegalStateException("pcm_write_failed");
                if (count > 0) {
                    submittedRequest = firstSubmission;
                    frames += count / 2;
                    offset = count;
                }
            }
            if (offset > 0) {
                listener.playbackSubmitted(firstSubmission);
                synchronized (lock) {
                    if (current == generation && interruptible && focus != null && focus.state == NativeVoiceFocus.NORMAL && (duplex != null || interruptionSource != null)) {
                        interruption = new Interruption(firstSubmission, duplex, interruptionSource);
                        new Thread(interruption, "sedes-voice-interruption").start();
                    }
                }
                break;
            }
            Thread.sleep(5);
        }
        while (offset < length) {
            AudioTrack output;
            long pauseStart;
            int size = length - offset;
            synchronized (lock) {
                while (current == generation && focus != null && focus.state == NativeVoiceFocus.PAUSED) lock.wait();
                if (current != generation || track == null) return;
                resumeMedia(current);
                if (current != generation || focus == null) return;
                if (focus.state == NativeVoiceFocus.PAUSED) continue;
                pauseStart = focus.pauseStart;
                output = track;
                if (duplex != null || interruption != null) size = Math.min(size, rate / 50 * 2);
            }
            int count = output.write(bytes, offset, size, AudioTrack.WRITE_BLOCKING);
            synchronized (lock) {
                if (current != generation) return;
                // pause() can interrupt a blocking write, even if focus returned before this lock.
                if (count == 0 && focus != null && pauseStart != focus.pauseStart) continue;
                if (count <= 0) throw new IllegalStateException("pcm_write_failed");
                if (interruption != null) interruption.detector.played(bytes, offset, count, rate);
                frames += count / 2;
            }
            offset += count;
        }
    }
    // Focus methods run under lock. A held entry of the same kind is reused across consecutive requests.
    private boolean requestFocus(boolean recording) {
        focusRelease++;
        if (focus != null && focus.recording == recording) {
            if (!recording && focus.state == NativeVoiceFocus.PAUSED && focus.pauseStart < 0) focus.startPlaybackPause();
            focus.ownerRequestId = request; focus.retryPending = false; return true;
        }
        if (manager == null) return false;
        Focus previous = focus, next = new Focus(recording, request);
        int gain = recording ? AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE : AudioManager.AUDIOFOCUS_GAIN_TRANSIENT;
        boolean granted;
        if (Build.VERSION.SDK_INT >= 26) {
            next.request = new AudioFocusRequest.Builder(gain).setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(recording ? AudioAttributes.USAGE_VOICE_COMMUNICATION : AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()).setOnAudioFocusChangeListener(next, main).build();
            granted = manager.requestAudioFocus(next.request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        } else granted = manager.requestAudioFocus(next, AudioManager.STREAM_MUSIC, gain) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        // The replacement is requested before the previous entry is abandoned, so other media never resumes in between.
        focus = granted ? next : null;
        if (previous != null) abandon(previous);
        if (!granted) abandon(next);
        return granted;
    }
    private void abandon(Focus entry) {
        main.removeCallbacks(entry.pauseTimeout);
        if (Build.VERSION.SDK_INT >= 26) manager.abandonAudioFocusRequest(entry.request); else manager.abandonAudioFocus(entry);
    }
    private void abandonFocus() { focusRelease++; if (focus != null) { abandon(focus); focus = null; } }
    private void releaseFocusLater() {
        if (focus == null) return;
        long token = ++focusRelease;
        main.postDelayed(() -> { synchronized (lock) {
            if (token == focusRelease) {
                // A stalled synthesis has no output yet. Its first PCM will choose the route again.
                if (request == null || !capture && interruption == null && !submitted(request)) {
                    releaseTrack(); releaseDuplex();
                }
                abandonFocus();
            }
        } }, FOCUS_HOLD_MS);
    }
    private void releaseCommunication() {
        if (!communication) return;
        if (Build.VERSION.SDK_INT >= 31) manager.clearCommunicationDevice(); else manager.stopBluetoothSco();
        manager.setMode(previousMode); communication = false;
    }
    void stop() { stop(false); }
    private void expireHandoff(String id) {
        synchronized (lock) {
            if (!id.equals(request) || capture || interruption == null || !interruption.afterPlayback) return;
            retryableHandoff = id;
            stop();
        }
        listener.failed(id, "interruption_timeout");
    }
    /** The owner may keep a drained monitor only for the next validated Hands-free recording. */
    String finishPlayback(String id, boolean resume) {
        synchronized (lock) {
            if (resume && id != null && id.equals(request) && interruption != null && interruption.afterPlayback)
                return id;
            stop(physicallyDrained(id));
            return null;
        }
    }
    private void stop(boolean consecutivePlayback) {
        synchronized (lock) {
            boolean drainedMonitor = interruption != null && interruption.afterPlayback && physicallyDrained(request);
            boolean warmRoute = consecutivePlayback && (request == null || drainedMonitor) && duplex != null && focus != null;
            generation++; request = null; capture = false; captureFinishing = false;
            disarm(MonitorReason.STOPPED);
            if (!warmRoute) releaseDuplex();
            if (recorder != null) { try { recorder.stop(); } catch (Exception ignored) {} }
            releaseTrack();
            if (activeSpool != null) { activeSpool.close(); activeSpool = null; }
            if (stagedSpool != null) { stagedSpool.close(); stagedSpool = null; }
            releaseCommunication(); releaseFocusLater(); lock.notifyAll();
        }
    }
    private void releaseTrack() {
        if (track != null) {
            AudioTrack old = track; track = null;
            if (tracingRoute) {
                try { old.removeOnRoutingChangedListener(routeChanged); } catch (RuntimeException ignored) {}
                tracingRoute = false;
            }
            try {
                // A track that played keeps the output path warm for a consecutive one.
                if ((old.getPlaybackHeadPosition() & 0xffffffffL) > 0) warmUntil = SystemClock.elapsedRealtime() + FOCUS_HOLD_MS;
                old.pause(); old.flush();
            } catch (Exception ignored) {}
            old.release();
        }
        playbackHoldForTest = null;
        frames = 0; trackBase = 0; rate = 0;
    }
    private void failCurrent(long current, String id, String code) {
        synchronized (lock) { if (current != generation) return; stop(); }
        listener.failed(id, code);
    }
}
