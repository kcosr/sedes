package dev.sedes.local;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.Build;
import android.os.SystemClock;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.function.BooleanSupplier;
import org.webrtc.AudioSource;
import org.webrtc.DataChannel;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.DefaultVideoEncoderFactory;
import org.webrtc.EglBase;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RtpTransceiver;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.audio.JavaAudioDeviceModule;

/** The service owns audio and signaling. Only a visible Activity can supply the optional video track. */
final class NativeRealtimeMedia {
    interface Listener {
        void offered(String offerSdp);
        void connected();
        void cameraUnavailable();
        void failed(String code);
    }
    private static final long CUE_DRAIN_TIMEOUT_MS = 2000;
    private static boolean initialized;
    private final Context context;
    private final Listener listener;
    private final boolean offerVideo;
    private final AudioManager manager;
    private final NativeRealtimeCallCues cues;
    private final AudioAttributes callAudio;
    private final NativeRealtimePhoneMic phoneMic;
    private NativeRealtimeAudio audio;
    private final AudioManager.OnAudioFocusChangeListener focusListener = this::focusChanged;
    private final ExecutorService worker = Executors.newSingleThreadExecutor(task -> new Thread(task, "sedes-realtime-media"));
    /** Serializes immediate device mute with changes to the audio module and media authorization. */
    private final Object sound = new Object();
    private JavaAudioDeviceModule device;
    private boolean stopped, authorized, muted;
    // The peer, track, SDP state and Android audio-route changes run on the worker.
    private PeerConnectionFactory factory;
    private PeerConnection peer;
    private volatile PeerObserver observer;
    private EglBase egl;
    private RtpTransceiver video;
    private volatile NativeRealtimeCamera camera;
    private volatile long leaseDeadline;
    private AudioSource source;
    private org.webrtc.AudioTrack microphone;
    private DataChannel events;
    private AudioFocusRequest focusRequest;
    private NativeRealtimeAudioRoute audioRoute;
    private boolean audioFocus, communicationMode;
    private volatile NativeVoiceFocus focus = NativeVoiceFocus.NORMAL;
    private volatile boolean routeInterrupted;
    private double appliedVolume = -1;
    private boolean setLocal, gathered, offered, answered, connected, reportedConnected;

    NativeRealtimeMedia(Context context, NativeRealtimeAudio audio, boolean offerVideo, Listener listener) {
        this.context = context;
        this.audio = audio;
        this.offerVideo = offerVideo;
        this.listener = listener;
        manager = context.getSystemService(AudioManager.class);
        cues = new NativeRealtimeCallCues(audio.cueGain(), this::playCue);
        callAudio = new AudioAttributes.Builder().setUsage(audio.usage()).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
        phoneMic = audio.phoneMic() ? new NativeRealtimePhoneMic(context, manager, this::run, this::phoneMicResult,
            () -> fail("realtime_output_disconnected")) : null;
    }

    void start() { run(this::open); }

    private void open() {
        if (!requestFocus()) { fail("audio_focus_unavailable"); return; }
        if (phoneMic == null) {
            audioRoute = new NativeRealtimeAudioRoute(context, manager, this::run, () -> !routeInterrupted);
            manager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            communicationMode = true;
        }
        initialize(context);
        synchronized (sound) {
            if (stopped) return;
            var builder = JavaAudioDeviceModule.builder(context)
                .setAudioSource(audio.source())
                .setAudioAttributes(callAudio)
                // Keep WebRTC's software echo canceller for media playback on a separate device.
                .setUseHardwareAcousticEchoCanceler(phoneMic == null && JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported())
                .setUseHardwareNoiseSuppressor(phoneMic == null && JavaAudioDeviceModule.isBuiltInNoiseSuppressorSupported())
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
                });
            if (phoneMic != null) builder.setAudioRecordStateCallback(phoneMic);
            device = builder.createAudioDeviceModule();
            device.setMicrophoneMute(true);
            device.setSpeakerMute(true);
        }
        if (phoneMic != null && !phoneMic.open(device)) { fail("realtime_phone_mic_unavailable"); return; }
        openPeer(offerVideo && NativeRealtimeCamera.supported(context));
    }

    private void openPeer(boolean withVideo) {
        PeerObserver attempt = new PeerObserver(withVideo);
        observer = attempt;
        try {
            PeerConnectionFactory.Builder builder = PeerConnectionFactory.builder().setAudioDeviceModule(device);
            if (withVideo) {
                egl = EglBase.create();
                builder.setVideoEncoderFactory(new DefaultVideoEncoderFactory(egl.getEglBaseContext(), false, false))
                    .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext()));
            }
            factory = builder.createPeerConnectionFactory();
            createOffer(attempt);
        } catch (RuntimeException | LinkageError error) {
            offerFailed(attempt);
        }
    }

    private void createOffer(PeerObserver attempt) {
        PeerConnection.RTCConfiguration configuration = new PeerConnection.RTCConfiguration(Collections.emptyList());
        configuration.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        peer = factory.createPeerConnection(configuration, attempt);
        if (peer == null) { offerFailed(attempt); return; }
        peer.setAudioRecording(false);
        peer.setAudioPlayout(false);
        source = factory.createAudioSource(new MediaConstraints());
        microphone = factory.createAudioTrack("sedes-microphone", source);
        microphone.setEnabled(false);
        if (peer.addTrack(microphone) == null) { offerFailed(attempt); return; }
        if (attempt.withVideo) {
            video = NativeRealtimeVideo.reserve(factory, peer);
            if (video == null) { offerFailed(attempt); return; }
        }
        events = peer.createDataChannel("oai-events", new DataChannel.Init());
        if (events == null) { offerFailed(attempt); return; }
        peer.createOffer(new SdpCallbacks(attempt) {
            @Override public void onCreateSuccess(SessionDescription offer) {
                attempt.post(() -> peer.setLocalDescription(new SdpCallbacks(attempt) {
                    @Override public void onSetSuccess() {
                        attempt.post(() -> {
                            setLocal = true;
                            gathered |= peer.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE;
                            reportOffer();
                        });
                    }
                }, offer));
            }
        }, new MediaConstraints());
    }

    /** A second local peer is allowed only before we submit the first and only paid session request. */
    private void offerFailed(PeerObserver attempt) {
        if (observer != attempt) return;
        if (!attempt.withVideo || offered) { fail("realtime_audio_failed"); return; }
        discardPeer();
        setLocal = gathered = connected = false;
        openPeer(false);
    }

    static synchronized void initialize(Context context) {
        if (initialized) return;
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions());
        initialized = true;
    }

    void answer(String sdp) {
        run(() -> peer.setRemoteDescription(new SdpCallbacks(observer) {
            @Override public void onSetSuccess() {
                run(() -> {
                    try {
                        if (video != null && NativeRealtimeVideo.accepted(video, sdp))
                            camera = new NativeRealtimeCamera(context, egl, factory, peer, video.getSender(), worker,
                                () -> soundAuthorized() && SystemClock.elapsedRealtime() < leaseDeadline, listener::cameraUnavailable);
                    } catch (RuntimeException | LinkageError ignored) {
                        // An unsupported camera leaves the negotiated audio call intact.
                    }
                    answered = true;
                    reportConnected();
                });
            }
        }, new SessionDescription(SessionDescription.Type.ANSWER, sdp)));
    }

    private void reportOffer() {
        if (offered || !setLocal || !gathered) return;
        SessionDescription offer = peer.getLocalDescription();
        if (offer == null || offer.description == null || offer.description.isEmpty() ||
            video != null && !NativeRealtimeVideo.h264Section(offer.description, video.getMid(), "sendonly")) {
            offerFailed(observer);
            return;
        }
        offered = true;
        listener.offered(offer.description);
    }

    private void reportConnected() {
        if (!connected || !answered || reportedConnected) return;
        reportedConnected = true;
        listener.connected();
    }

    void updateLease(long deadline) { leaseDeadline = deadline; }
    boolean videoNegotiated() { return camera() != null; }
    NativeRealtimeCamera camera() {
        NativeRealtimeCamera current = camera;
        return current != null && current.available() ? current : null;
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
            boolean waitForRoute = audioRoute != null && cues.enabled() && focus.allowsOutput();
            if (audioRoute != null) audioRoute.start(waitForRoute ? this::startSound : null);
            if (!waitForRoute) startSound();
        });
    }

    void mute(boolean muted) {
        synchronized (sound) {
            if (stopped) return;
            setMutedLocked(muted);
        }
        run(() -> { if (cues.started()) applySound(); });
    }

    void setGain(int percent) {
        run(() -> {
            audio = audio.withGain(percent);
            if (cues.started() && soundAuthorized()) applyVolume(focus);
        });
    }

    private void setMutedLocked(boolean muted) {
        this.muted = muted;
        // Stop microphone data immediately, even when the native signaling worker is busy.
        if (muted && device != null) device.setMicrophoneMute(true);
    }

    void focusChanged(int change) {
        final NativeVoiceFocus previous, next;
        synchronized (sound) {
            previous = focus;
            next = previous.changed(change);
            if (next == previous || stopped && next.allowsOutput()) return;
            focus = next;
            if (next == NativeVoiceFocus.PAUSED) routeInterrupted = true;
            if (stopped) return;
            // A transient owner might be a phone call. Silence both directions immediately,
            // without changing the user's mute choice or the camera's authorization.
            if (next == NativeVoiceFocus.PAUSED) silence();
        }
        if (next == NativeVoiceFocus.LOST) { fail("audio_focus_lost"); return; }
        run(() -> {
            boolean resume;
            synchronized (sound) {
                // Queued device and mute callbacks must not use the pre-interruption route.
                resume = routeInterrupted && focus.allowsOutput();
                if (resume) routeInterrupted = false;
                if (!soundAuthorized()) return;
            }
            if (resume && audioRoute != null) audioRoute.resume(this::applySound);
            else if (cues.started()) applySound();
        });
    }

    private boolean soundAuthorized() {
        synchronized (sound) { return authorized && !stopped && focus != NativeVoiceFocus.LOST; }
    }

    private void startSound() { cues.start(this::soundAuthorized, this::applySound); }

    private void applyVolume(NativeVoiceFocus current) {
        double volume = audio.volume(current);
        if (appliedVolume == volume) return;
        for (var receiver : peer.getReceivers()) {
            if (receiver.track() instanceof org.webrtc.AudioTrack track) {
                track.setVolume(volume);
                appliedVolume = volume;
            }
        }
    }

    private void phoneMicResult(NativeRealtimePhoneMic.Result result) {
        synchronized (sound) {
            if (device == null || stopped) return;
            boolean wanted = authorized && !routeInterrupted && focus.callCapture(muted) &&
                SystemClock.elapsedRealtime() < leaseDeadline;
            device.setMicrophoneMute(!wanted || result != NativeRealtimePhoneMic.Result.VERIFIED);
            if (!wanted) return;
        }
        switch (result) {
            case INVALID -> fail("realtime_phone_mic_unavailable");
            case SILENCED -> fail("microphone_silenced");
        }
    }

    private void applySound() {
        final NativeVoiceFocus current;
        final boolean capture;
        synchronized (sound) {
            if (!soundAuthorized() || SystemClock.elapsedRealtime() >= leaseDeadline) return;
            current = routeInterrupted || audioRoute != null && audioRoute.waitingForRoute() ? NativeVoiceFocus.PAUSED : focus;
            capture = current.callCapture(muted);
        }
        applyVolume(current);
        peer.setAudioPlayout(current.allowsOutput());
        if (phoneMic != null) phoneMic.request(capture);
        microphone.setEnabled(capture);
        peer.setAudioRecording(capture);
        synchronized (sound) {
            if (!soundAuthorized() || SystemClock.elapsedRealtime() >= leaseDeadline) return;
            device.setSpeakerMute(!current.allowsOutput() || routeInterrupted);
            if (phoneMic == null) device.setMicrophoneMute(!capture || routeInterrupted || muted);
        }
    }

    void close(BooleanSupplier hangup, Runnable finished) {
        synchronized (sound) {
            if (stopped) return;
            stopped = true;
            silence();
        }
        if (camera != null) camera.stop();
        worker.execute(() -> {
            try {
                cues.finish(hangup, () -> audioFocus && focus.allowsOutput(), this::closePeer, this::releaseCallAudio);
            } finally {
                worker.shutdown();
                finished.run();
            }
        });
    }

    private void closePeer() {
        discardPeer();
        synchronized (sound) {
            if (device != null) { release(device::release); device = null; }
        }
    }

    private void discardPeer() {
        observer = null;
        if (camera != null) camera.close();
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
        if (camera != null) camera.releaseEglAfterCapture();
        else if (egl != null) release(egl::release);
        peer = null;
        events = null;
        microphone = null;
        source = null;
        factory = null;
        video = null;
        egl = null;
    }

    private void releaseCallAudio() {
        if (phoneMic != null) release(phoneMic::close);
        if (audioRoute != null) release(audioRoute::close);
        release(this::releaseAudioMode);
        release(this::releaseFocus);
    }

    private void playCue(NativeVoiceCue.Kind kind, int gain, BooleanSupplier mayPlay) {
        if (!focus.allowsOutput()) return;
        byte[] pcm = NativeVoiceCue.pcm(kind, gain);
        AudioTrack track = null;
        try {
            track = new AudioTrack.Builder().setAudioAttributes(callAudio)
                .setAudioFormat(new AudioFormat.Builder().setSampleRate(NativeVoiceCue.SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(pcm.length).setTransferMode(AudioTrack.MODE_STATIC).build();
            if (track.write(pcm, 0, pcm.length) != pcm.length || !mayPlay.getAsBoolean() || !focus.allowsOutput()) return;
            track.setVolume(focus.volume());
            track.play();
            long deadline = SystemClock.elapsedRealtime() + CUE_DRAIN_TIMEOUT_MS;
            int frames = pcm.length / Short.BYTES;
            while (mayPlay.getAsBoolean() && focus.allowsOutput() && track.getPlaybackHeadPosition() < frames && SystemClock.elapsedRealtime() < deadline)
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
            audioFocus = manager.requestAudioFocus(focusListener, phoneMic == null ? AudioManager.STREAM_VOICE_CALL : AudioManager.STREAM_MUSIC,
                AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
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
        if (camera != null) camera.stop();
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
        private final PeerObserver owner;
        SdpCallbacks(PeerObserver owner) { this.owner = owner; }
        @Override public void onCreateSuccess(SessionDescription sdp) {}
        @Override public void onSetSuccess() {}
        @Override public void onCreateFailure(String reason) { owner.post(() -> offerFailed(owner)); }
        @Override public void onSetFailure(String reason) { owner.post(() -> offerFailed(owner)); }
    }

    private final class PeerObserver implements PeerConnection.Observer {
        final boolean withVideo;
        PeerObserver(boolean withVideo) { this.withVideo = withVideo; }
        void post(Runnable action) {
            run(() -> {
                if (observer != this) return;
                try { action.run(); }
                catch (RuntimeException | LinkageError error) { offerFailed(this); }
            });
        }
        @Override public void onConnectionChange(PeerConnection.PeerConnectionState state) {
            switch (state) {
                case CONNECTED:
                    post(() -> { connected = true; reportConnected(); }); break;
                case DISCONNECTED:
                case FAILED:
                case CLOSED:
                    if (observer == this) fail("realtime_media_disconnected"); break;
                default: break;
            }
        }
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) post(() -> { gathered = true; reportOffer(); });
        }
        @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
        @Override public void onIceConnectionReceivingChange(boolean receiving) {}
        @Override public void onIceCandidate(IceCandidate candidate) {}
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
        @Override public void onAddStream(MediaStream stream) {}
        @Override public void onTrack(RtpTransceiver transceiver) {
            post(() -> {
                appliedVolume = -1;
                if (cues.started() && soundAuthorized()) applyVolume(focus);
            });
        }
        @Override public void onRemoveStream(MediaStream stream) {}
        @Override public void onDataChannel(DataChannel channel) { channel.dispose(); }
        @Override public void onRenegotiationNeeded() {}
    }
}
