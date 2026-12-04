package dev.sedes.local;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.SystemClock;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.function.BooleanSupplier;
import org.webrtc.AudioSource;
import org.webrtc.DataChannel;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.audio.JavaAudioDeviceModule;

/** An audio-only WebRTC peer. The existing Android foreground service owns its lifetime. */
final class NativeRealtimeMedia {
    interface Listener {
        void offered(String offerSdp);
        void connected();
        void failed(String code);
    }
    private static final long CUE_DRAIN_TIMEOUT_MS = 2000;
    private static boolean initialized;
    private final Context context;
    private final Listener listener;
    private final AudioManager manager;
    private final NativeRealtimeCallCues cues;
    private final AudioAttributes callAudio = new AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
    private final AudioManager.OnAudioFocusChangeListener focusListener = change -> {
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
            change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
            focusLost = true;
            fail("audio_focus_lost");
        }
    };
    private final ExecutorService worker = Executors.newSingleThreadExecutor(task -> new Thread(task, "sedes-realtime-media"));
    /** Serializes immediate device mute with changes to the audio module and media authorization. */
    private final Object sound = new Object();
    private JavaAudioDeviceModule device;
    private boolean stopped, authorized, muted;
    // The peer, track, SDP state and Android audio-route changes run on the worker.
    private PeerConnectionFactory factory;
    private PeerConnection peer;
    private AudioSource source;
    private org.webrtc.AudioTrack microphone;
    private DataChannel events;
    private AudioFocusRequest focusRequest;
    private NativeRealtimeAudioRoute audioRoute;
    private boolean audioFocus, communicationMode;
    private volatile boolean focusLost;
    private boolean setLocal, gathered, offered, answered, connected, reportedConnected;

    NativeRealtimeMedia(Context context, int cueGain, Listener listener) {
        this.context = context;
        this.listener = listener;
        manager = context.getSystemService(AudioManager.class);
        cues = new NativeRealtimeCallCues(cueGain, this::playCue);
    }

    void start() { run(this::open); }

    private void open() {
        if (!requestFocus()) { fail("audio_focus_unavailable"); return; }
        audioRoute = new NativeRealtimeAudioRoute(context, manager, this::run);
        manager.setMode(AudioManager.MODE_IN_COMMUNICATION);
        communicationMode = true;
        initialize(context);
        synchronized (sound) {
            if (stopped) return;
            device = JavaAudioDeviceModule.builder(context)
                .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                .setAudioAttributes(callAudio)
                .setUseHardwareAcousticEchoCanceler(JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported())
                .setUseHardwareNoiseSuppressor(JavaAudioDeviceModule.isBuiltInNoiseSuppressorSupported())
                .setAudioRecordErrorCallback(new JavaAudioDeviceModule.AudioRecordErrorCallback() {
                    @Override public void onWebRtcAudioRecordInitError(String error) { fail("realtime_audio_failed"); }
                    @Override public void onWebRtcAudioRecordStartError(JavaAudioDeviceModule.AudioRecordStartErrorCode code, String error) {
                        fail("realtime_audio_failed");
                    }
                    @Override public void onWebRtcAudioRecordError(String error) { fail("realtime_audio_failed"); }
                })
                .setAudioTrackErrorCallback(new JavaAudioDeviceModule.AudioTrackErrorCallback() {
                    @Override public void onWebRtcAudioTrackInitError(String error) { fail("realtime_audio_failed"); }
                    @Override public void onWebRtcAudioTrackStartError(JavaAudioDeviceModule.AudioTrackStartErrorCode code, String error) {
                        fail("realtime_audio_failed");
                    }
                    @Override public void onWebRtcAudioTrackError(String error) { fail("realtime_audio_failed"); }
                })
                .createAudioDeviceModule();
            device.setMicrophoneMute(true);
            device.setSpeakerMute(true);
        }
        factory = PeerConnectionFactory.builder().setAudioDeviceModule(device).createPeerConnectionFactory();
        PeerConnection.RTCConfiguration configuration = new PeerConnection.RTCConfiguration(Collections.emptyList());
        configuration.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        peer = factory.createPeerConnection(configuration, new PeerObserver());
        if (peer == null) { fail("realtime_audio_failed"); return; }
        peer.setAudioRecording(false);
        peer.setAudioPlayout(false);
        source = factory.createAudioSource(new MediaConstraints());
        microphone = factory.createAudioTrack("sedes-microphone", source);
        microphone.setEnabled(false);
        if (peer.addTrack(microphone) == null) { fail("realtime_audio_failed"); return; }
        events = peer.createDataChannel("oai-events", new DataChannel.Init());
        if (events == null) { fail("realtime_audio_failed"); return; }
        peer.createOffer(new SdpCallbacks() {
            @Override public void onCreateSuccess(SessionDescription offer) {
                run(() -> peer.setLocalDescription(new SdpCallbacks() {
                    @Override public void onSetSuccess() {
                        run(() -> {
                            setLocal = true;
                            gathered |= peer.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE;
                            reportOffer();
                        });
                    }
                }, offer));
            }
        }, new MediaConstraints());
    }

    private static synchronized void initialize(Context context) {
        if (initialized) return;
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions());
        initialized = true;
    }

    void answer(String sdp) {
        run(() -> peer.setRemoteDescription(new SdpCallbacks() {
            @Override public void onSetSuccess() {
                run(() -> {
                    answered = true;
                    reportConnected();
                });
            }
        }, new SessionDescription(SessionDescription.Type.ANSWER, sdp)));
    }

    private void reportOffer() {
        if (offered || !setLocal || !gathered) return;
        SessionDescription offer = peer.getLocalDescription();
        if (offer == null || offer.description == null || offer.description.isEmpty()) { fail("realtime_audio_failed"); return; }
        offered = true;
        listener.offered(offer.description);
    }

    private void reportConnected() {
        if (!connected || !answered || reportedConnected) return;
        reportedConnected = true;
        listener.connected();
    }

    void authorize(boolean muted) {
        synchronized (sound) {
            if (stopped) return;
            authorized = true;
            setMutedLocked(muted);
        }
        run(() -> {
            if (!soundAuthorized()) return;
            // Start the route deadline with authorized audio, after WebRTC negotiation.
            audioRoute.start(cues.enabled() ? this::startSound : null);
            if (!cues.enabled()) startSound();
        });
    }

    void mute(boolean muted) {
        synchronized (sound) {
            if (stopped) return;
            setMutedLocked(muted);
        }
        run(() -> { if (cues.started()) applySound(); });
    }

    private void setMutedLocked(boolean muted) {
        this.muted = muted;
        // Stop microphone data immediately, even when the native signaling worker is busy.
        if (muted && device != null) device.setMicrophoneMute(true);
    }

    private boolean soundAuthorized() {
        synchronized (sound) { return authorized && !stopped && !focusLost; }
    }

    private void startSound() { cues.start(this::soundAuthorized, this::applySound); }

    private void applySound() {
        final boolean capture;
        synchronized (sound) {
            if (stopped || !authorized || focusLost) return;
            capture = !muted;
        }
        peer.setAudioPlayout(true);
        microphone.setEnabled(capture);
        peer.setAudioRecording(capture);
        synchronized (sound) {
            if (stopped || !authorized || focusLost) return;
            device.setSpeakerMute(false);
            device.setMicrophoneMute(!capture || muted);
        }
    }

    void close(BooleanSupplier hangup, Runnable finished) {
        synchronized (sound) {
            if (stopped) return;
            stopped = true;
            silence();
        }
        worker.execute(() -> {
            try {
                cues.finish(hangup, () -> audioFocus && !focusLost, this::closePeer, this::releaseCallAudio);
            } finally {
                worker.shutdown();
                finished.run();
            }
        });
    }

    private void closePeer() {
        if (microphone != null) release(() -> microphone.setEnabled(false));
        if (peer != null) {
            release(() -> peer.setAudioRecording(false));
            release(() -> peer.setAudioPlayout(false));
        }
        if (events != null) release(events::dispose);
        if (peer != null) release(peer::dispose);
        if (microphone != null) release(microphone::dispose);
        if (source != null) release(source::dispose);
        if (factory != null) release(factory::dispose);
        synchronized (sound) {
            if (device != null) { release(device::release); device = null; }
        }
    }

    private void releaseCallAudio() {
        if (audioRoute != null) release(audioRoute::close);
        release(this::releaseAudioMode);
        release(this::releaseFocus);
    }

    private void playCue(NativeVoiceCue.Kind kind, int gain, BooleanSupplier mayPlay) {
        byte[] pcm = NativeVoiceCue.pcm(kind, gain);
        AudioTrack track = null;
        try {
            track = new AudioTrack.Builder().setAudioAttributes(callAudio)
                .setAudioFormat(new AudioFormat.Builder().setSampleRate(NativeVoiceCue.SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(pcm.length).setTransferMode(AudioTrack.MODE_STATIC).build();
            if (track.write(pcm, 0, pcm.length) != pcm.length || !mayPlay.getAsBoolean()) return;
            track.play();
            long deadline = SystemClock.elapsedRealtime() + CUE_DRAIN_TIMEOUT_MS;
            int frames = pcm.length / Short.BYTES;
            while (mayPlay.getAsBoolean() && track.getPlaybackHeadPosition() < frames && SystemClock.elapsedRealtime() < deadline)
                SystemClock.sleep(10);
        } catch (RuntimeException | LinkageError ignored) {
            // A cue output failure should not block the call or prevent cleanup.
        } finally {
            if (track != null) release(track::release);
        }
    }

    private static void release(Runnable cleanup) {
        try { cleanup.run(); }
        catch (RuntimeException | LinkageError ignored) {
            // Each native resource must have its own cleanup attempt even after a platform error.
        }
    }

    private void silence() {
        if (device != null) {
            device.setMicrophoneMute(true);
            device.setSpeakerMute(true);
        }
    }

    private boolean requestFocus() {
        if (manager == null) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(callAudio).setOnAudioFocusChangeListener(focusListener).build();
            audioFocus = manager.requestAudioFocus(focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        } else {
            audioFocus = manager.requestAudioFocus(focusListener, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        }
        return audioFocus;
    }

    private void releaseAudioMode() {
        // MODE_NORMAL relinquishes our request so Android can restore its previous mode owner.
        if (communicationMode) manager.setMode(AudioManager.MODE_NORMAL);
    }

    private void releaseFocus() {
        if (!audioFocus) return;
        if (Build.VERSION.SDK_INT >= 26) manager.abandonAudioFocusRequest(focusRequest);
        else manager.abandonAudioFocus(focusListener);
    }

    private void fail(String code) {
        synchronized (sound) {
            if (stopped) return;
            authorized = false;
            silence();
        }
        listener.failed(code);
    }

    private void run(Runnable work) {
        try {
            worker.execute(() -> {
                synchronized (sound) { if (stopped) return; }
                try { work.run(); }
                catch (RuntimeException | LinkageError error) { fail("realtime_audio_failed"); }
            });
        } catch (RejectedExecutionException ignored) {
            // A native callback can arrive after the local peer has already closed.
        }
    }

    private class SdpCallbacks implements SdpObserver {
        @Override public void onCreateSuccess(SessionDescription sdp) {}
        @Override public void onSetSuccess() {}
        @Override public void onCreateFailure(String reason) { fail("realtime_audio_failed"); }
        @Override public void onSetFailure(String reason) { fail("realtime_audio_failed"); }
    }

    private final class PeerObserver implements PeerConnection.Observer {
        @Override public void onConnectionChange(PeerConnection.PeerConnectionState state) {
            switch (state) {
                case CONNECTED:
                    run(() -> { connected = true; reportConnected(); }); break;
                case DISCONNECTED:
                case FAILED:
                case CLOSED:
                    fail("realtime_media_disconnected"); break;
                default: break;
            }
        }
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) run(() -> { gathered = true; reportOffer(); });
        }
        @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
        @Override public void onIceConnectionReceivingChange(boolean receiving) {}
        @Override public void onIceCandidate(IceCandidate candidate) {}
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
        @Override public void onAddStream(MediaStream stream) {}
        @Override public void onRemoveStream(MediaStream stream) {}
        @Override public void onDataChannel(DataChannel channel) { channel.dispose(); }
        @Override public void onRenegotiationNeeded() {}
    }
}
