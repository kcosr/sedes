package dev.sedes.local;

import static dev.sedes.local.CameraDeviceTestSupport.*;
import static org.junit.Assert.*;

import android.Manifest;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioManager;
import android.os.Handler;
import android.os.SystemClock;
import android.view.SurfaceHolder;
import android.view.ViewGroup;
import android.widget.TextView;
import androidx.lifecycle.Lifecycle;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.junit.Assume;
import org.junit.Test;
import org.webrtc.DataChannel;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.DefaultVideoEncoderFactory;
import org.webrtc.EglBase;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.MediaStreamTrack;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RtpCapabilities;
import org.webrtc.RtpSender;
import org.webrtc.RtpTransceiver;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.SurfaceViewRenderer;

/** Real Android WebRTC with both peers in this process. No service, credentials, STUN or remote provider. */
public final class NativeRealtimeVideoDeviceTest {
    @Test(timeout = 60_000) public void optOutLeavesAnAudioOnlyOffer() throws Exception {
        loopback(false, false, false);
    }

    @Test(timeout = 60_000) public void mediaPlaybackVerifiesPhoneMicAfterMuteAndTemporaryFocusLoss() throws Exception {
        Assume.assumeTrue("Use a disposable device with RECORD_AUDIO granted and -e sedesPhoneMic true",
            "true".equals(InstrumentationRegistry.getArguments().getString("sedesPhoneMic")));
        loopback(false, false, true);
    }

    @Test(timeout = 60_000) public void negotiateWithoutOpeningTheCameraAndKeepAudioOnUnsupportedHandsets() throws Exception {
        loopback(true, false, false);
    }

    @Test(timeout = 90_000) public void explicitlyAuthorizedLocalCaptureStartsAndStopsTwiceOnOnePeer() throws Exception {
        requireCapture();
        loopback(true, true, false);
    }

    private static void requireCapture() {
        Assume.assumeTrue("Use a disposable device with CAMERA granted and -e sedesCamera true",
            "true".equals(InstrumentationRegistry.getArguments().getString("sedesCamera")));
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals(PackageManager.PERMISSION_GRANTED, context.checkSelfPermission(Manifest.permission.CAMERA));
    }

    @Test(timeout = 120_000) public void explicitlyAuthorizedCameraOnLocalWebRtcPeers() throws Exception {
        requireCapture();
        localCamera((instrumentation, activity, camera, peer, sender) -> {
            NativeRealtimeCamera.Lenses lenses = NativeRealtimeCamera.lenses(activity);
            share(instrumentation, activity, camera, !lenses.rear());
            share(instrumentation, activity, camera, lenses.front());
        });
    }

    @Test(timeout = 180_000) public void explicitlyAuthorizedCameraKeepsSendingInPictureInPicture() throws Exception {
        requireCapture();
        requirePictureInPicture();
        localCamera(NativeRealtimeVideoDeviceTest::shareInPictureInPicture);
    }

    @Test(timeout = 180_000) public void explicitlyAuthorizedFloatingCameraSharesAndStopsInStandby() throws Exception {
        requireCapture();
        requirePictureInPicture();
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        localCamera((instrumentation, main, camera, peer, sender) -> {
            awaitUi("Sedes", 90_000, () -> main.cameraVisible() && main.getBridge().getWebView().getProgress() == 100);
            String settings = openSettings();
            AtomicReference<NativeRealtimeCameraActivity> tile = new AtomicReference<>();
            NativeVoiceRuntimeTest.exerciseFloatingCamera(camera, () -> {
                awaitUi("Sharing in PiP over Settings", 30_000, () -> {
                    for (Stage stage : List.of(Stage.PAUSED, Stage.RESUMED)) {
                        for (var activity : ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(stage)) {
                            if (activity instanceof NativeRealtimeCameraActivity host && host.isInPictureInPictureMode() &&
                                    sharing(host)) {
                                tile.set(host);
                                return true;
                            }
                        }
                    }
                    return false;
                });
                assertSending(peer, sender);
                awaitForeground(settings);
                return null;
            });
            awaitUi("camera dismissal", 15_000, () -> tile.get().isDestroyed());
            awaitForeground(settings);
            shell("input keyevent KEYCODE_BACK");
        });
    }

    private interface LocalCameraExercise {
        void run(Instrumentation instrumentation, MainActivity main, NativeRealtimeCamera camera,
            PeerConnection peer, RtpSender sender) throws Exception;
    }

    private static boolean sharing(NativeRealtimeCameraActivity activity) {
        TextView status = activity.findViewById(R.id.camera_status);
        return status != null && activity.getString(R.string.camera_sharing).contentEquals(status.getText());
    }

    /** Exercise Camera2 and the actual sender on emulators without hardware H.264.
     * Only this local peer pair uses the built-in codec list. The production
     * H.264 negotiation and device qualification above remain separate. */
    private static void localCamera(LocalCameraExercise exercise) throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        NativeRealtimeMedia.initialize(context);
        MainActivity activity = (MainActivity) instrumentation.startActivitySync(new Intent(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        var worker = Executors.newSingleThreadExecutor();
        LocalPeer outbound = new LocalPeer(), inbound = new LocalPeer();
        var transceiver = outbound.peer.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO,
            new RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY));
        AtomicBoolean available = new AtomicBoolean(true);
        var camera = new NativeRealtimeCamera(context, outbound.egl, outbound.factory, outbound.peer,
            transceiver.getSender(), worker, available::get, () -> available.set(false));
        try {
            Operations create = new Operations(), local = new Operations(), remote = new Operations();
            outbound.peer.createOffer(create, new MediaConstraints());
            outbound.peer.setLocalDescription(local, create.await());
            local.await();
            outbound.gathered.get(10, TimeUnit.SECONDS);
            String answer = inbound.answer(outbound.peer.getLocalDescription().description);
            outbound.peer.setRemoteDescription(remote, new SessionDescription(SessionDescription.Type.ANSWER, answer));
            remote.await();
            assertEquals(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, transceiver.getCurrentDirection());
            RtpSender sender = transceiver.getSender();
            exercise.run(instrumentation, activity, camera, outbound.peer, sender);
            // The media worker serializes detachment before this check.
            worker.submit(() -> assertNull(sender.track())).get(10, TimeUnit.SECONDS);
            assertTrue(available.get());
        } finally {
            worker.submit(camera::close).get(10, TimeUnit.SECONDS);
            worker.shutdown();
            outbound.peer.dispose();
            outbound.factory.dispose();
            camera.releaseEglAfterCapture();
            inbound.close();
            instrumentation.runOnMainSync(activity::finish);
        }
    }

    private static void shareInPictureInPicture(Instrumentation instrumentation, MainActivity main,
            NativeRealtimeCamera camera, PeerConnection peer, RtpSender sender) throws Exception {
        // Grant the local session synchronously. All control callbacks use the main looper.
        Handler handler = new Handler(main.getMainLooper());
        List<Boolean> transitions = new ArrayList<>();
        var control = new NativeRealtimeCameraControl(new NativeRealtimeCameraControl.Owner() {
            @Override public boolean current() { return camera.available(); }
            @Override public void signal(NativeRealtimeCameraControl.Change change, Consumer<Boolean> result) { result.accept(true); }
            @Override public void sharing(boolean sharing, long at) { transitions.add(sharing); }
            @Override public void mute(boolean muted) { fail("Unexpected mute"); }
            @Override public void end() { fail("PiP dismissal ended the call"); }
        }, handler::post, handler::post, SystemClock::elapsedRealtime);
        AtomicReference<SurfaceViewRenderer> preview = new AtomicReference<>();
        try {
            awaitUi("Sedes", 90_000, () -> main.cameraVisible() && main.getBridge().getWebView().getProgress() == 100);
            instrumentation.runOnMainSync(() -> {
                // A negotiated camera is available even before the call has heard speech.
                control.heartbeat(new NativeRealtimeCameraControl.Readiness(false, 0), SystemClock.elapsedRealtime() + 60_000);
                main.openRealtimeCamera(control.open((renderer, front, visible, listener) -> {
                    preview.set(renderer);
                    return camera.preview(renderer, front, visible, listener);
                }), null);
            });
            awaitUi("automatic camera attachment", 20_000, () -> preview.get() != null && transitions.equals(List.of(true)));
            SurfaceViewRenderer renderer = preview.get();
            NativeRealtimeCameraActivity activity = (NativeRealtimeCameraActivity) renderer.getContext();
            awaitUi("PiP over Sedes", 15_000, () -> main.cameraVisible() && activity.isInPictureInPictureMode() &&
                sharing(activity) &&
                !activity.findViewById(R.id.camera_controls).isShown() && renderer.isShown() &&
                renderer.getHolder().getSurface().isValid());
            instrumentation.runOnMainSync(() -> {
                control.heartbeat(new NativeRealtimeCameraControl.Readiness(true, 0), SystemClock.elapsedRealtime() + 60_000);
                control.closePanelOnNavigation();
            });
            assertSending(peer, sender);

            // No camera foreground service. Only the floating camera remains visible
            // while a different UID owns the foreground application.
            String settings = openSettings();
            awaitUi("Sedes stopped", 15_000, () -> main.getLifecycle().getCurrentState() == Lifecycle.State.CREATED);
            assertSending(peer, sender);
            awaitForeground(settings);
            shell("input keyevent KEYCODE_BACK");
            awaitUi("return from Settings", 15_000, main::cameraVisible);
            instrumentation.runOnMainSync(() -> {
                assertTrue(main.cameraVisible());
                assertTrue(activity.isInPictureInPictureMode());
                assertSame(renderer, preview.get());
                assertTrue(renderer.isShown());
                assertEquals(List.of(true), transitions);
                activity.finish();
            });
            awaitUi("video teardown", 15_000, () -> activity.isDestroyed() && main.cameraVisible() &&
                transitions.equals(List.of(true, false)));
        } finally {
            instrumentation.runOnMainSync(main::closeRealtimeCamera);
        }
    }

    private static void assertSending(PeerConnection peer, RtpSender sender) throws Exception {
        // Start each sample after the foreground transition. Exclude a frame already in flight.
        var baseline = progress(peer, sender);
        assertTrue(baseline.advancedSince(NativeRealtimeVideo.Progress.NONE));
        long deadline = SystemClock.elapsedRealtime() + 10_000;
        NativeRealtimeVideo.Progress current;
        do {
            SystemClock.sleep(250);
            current = progress(peer, sender);
            if (current.frames() >= baseline.frames() + 3 && current.advancedSince(baseline)) return;
        } while (SystemClock.elapsedRealtime() < deadline);
        fail("PiP video did not advance from " + baseline + " to three more frames. Last sample " + current);
    }

    private static NativeRealtimeVideo.Progress progress(PeerConnection peer, RtpSender sender) throws Exception {
        CompletableFuture<NativeRealtimeVideo.Progress> result = new CompletableFuture<>();
        peer.getStats(sender, report -> result.complete(NativeRealtimeVideo.Progress.read(report)));
        return result.get(5, TimeUnit.SECONDS);
    }

    private static void awaitUi(String stage, long timeout, BooleanSupplier condition) {
        long deadline = SystemClock.elapsedRealtime() + timeout;
        AtomicBoolean ready = new AtomicBoolean();
        while (SystemClock.elapsedRealtime() < deadline) {
            InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> ready.set(condition.getAsBoolean()));
            if (ready.get()) return;
            SystemClock.sleep(50);
        }
        fail("Timed out waiting for " + stage);
    }

    private static void loopback(boolean offerVideo, boolean capture, boolean phoneMic) throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        MainActivity activity = (MainActivity) instrumentation.startActivitySync(new Intent(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        CompletableFuture<String> offered = new CompletableFuture<>();
        CompletableFuture<Void> connected = new CompletableFuture<>(), stopped = new CompletableFuture<>();
        AtomicReference<String> failure = new AtomicReference<>();
        NativeRealtimeAudio audio = new NativeRealtimeAudio(0, 150, phoneMic);
        NativeRealtimeMedia media = new NativeRealtimeMedia(context, audio, offerVideo, new NativeRealtimeMedia.Listener() {
            @Override public void offered(String sdp) { offered.complete(sdp); }
            @Override public void connected() { connected.complete(null); }
            @Override public void cameraUnavailable() { failed("camera_unavailable"); }
            @Override public void failed(String code) {
                failure.compareAndSet(null, code);
                offered.completeExceptionally(new AssertionError(code));
                connected.completeExceptionally(new AssertionError(code));
            }
        });
        LocalPeer receiver = null;
        try {
            instrumentation.waitForIdleSync();
            media.start();
            String offer = offered.get(15, TimeUnit.SECONDS);
            assertTrue(offer.contains("m=audio "));
            assertTrue(offer.contains("m=application "));
            receiver = new LocalPeer();
            if (!offerVideo) receiver.addSilentReply();
            var type = MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO;
            boolean expectOffer = offerVideo && NativeRealtimeCamera.supported(context) &&
                h264(receiver.factory.getRtpSenderCapabilities(type));
            assertEquals(expectOffer, offer.contains("m=video "));
            assertNull(media.camera());
            media.answer(receiver.answer(offer));
            connected.get(15, TimeUnit.SECONDS);
            boolean expectVideo = expectOffer && h264(receiver.factory.getRtpReceiverCapabilities(type));
            assertEquals(expectVideo, media.videoNegotiated());
            if (!offerVideo) verifyAudioFocus(media);
            if (phoneMic) verifyPhoneMic(media, context, failure);
            if (capture) {
                assertTrue("This device cannot negotiate H.264 loopback", expectVideo);
                media.updateLease(SystemClock.elapsedRealtime() + 60_000);
                media.authorize(true); // Microphone stays muted throughout.
                NativeRealtimeCamera camera = media.camera();
                NativeRealtimeCamera.Lenses lenses = NativeRealtimeCamera.lenses(context);
                share(instrumentation, activity, camera, !lenses.rear());
                share(instrumentation, activity, camera, lenses.front());
                assertSame(camera, media.camera());
            }
            assertNull(failure.get());
        } finally {
            try {
                media.close(() -> false, () -> stopped.complete(null));
                stopped.get(10, TimeUnit.SECONDS);
            } finally {
                if (receiver != null) receiver.close();
                instrumentation.runOnMainSync(activity::finish);
            }
        }
    }

    private static void verifyPhoneMic(NativeRealtimeMedia media, Context context, AtomicReference<String> failure) throws Exception {
        Object device = field(media, "device");
        Object mic = field(device, "audioInput");
        assertNull(field(media, "audioRoute"));
        assertEquals(AudioManager.MODE_NORMAL, context.getSystemService(AudioManager.class).getMode());
        assertEquals(android.media.AudioAttributes.USAGE_MEDIA,
            ((android.media.AudioAttributes) field(field(device, "audioOutput"), "audioAttributes")).getUsage());
        media.mute(false);
        for (int attempt = 0; attempt < 3; attempt++) {
            long deadline = SystemClock.elapsedRealtime() + 5_000;
            while ((boolean) field(mic, "microphoneMute") && failure.get() == null && SystemClock.elapsedRealtime() < deadline)
                SystemClock.sleep(20);
            assertNull(failure.get());
            assertEquals(false, field(mic, "microphoneMute"));
            var recorder = (android.media.AudioRecord) field(mic, "audioRecord");
            assertEquals(android.media.AudioDeviceInfo.TYPE_BUILTIN_MIC, recorder.getRoutedDevice().getType());
            if (attempt == 2) break;
            if (attempt == 0) media.mute(true);
            else media.focusChanged(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
            ((ExecutorService) field(media, "worker")).submit(() -> {}).get(5, TimeUnit.SECONDS);
            assertEquals(true, field(mic, "microphoneMute"));
            if (attempt == 0) media.mute(false);
            else media.focusChanged(AudioManager.AUDIOFOCUS_GAIN);
        }
    }

    /** Exercise the real media worker on the audio-only peer without opening the microphone. */
    private static void verifyAudioFocus(NativeRealtimeMedia media) throws Exception {
        ExecutorService worker = (ExecutorService) field(media, "worker");
        Object peer = field(media, "peer");
        Object device = field(media, "device");
        Object speaker = field(device, "audioOutput");
        Object mic = field(device, "audioInput");
        media.updateLease(SystemClock.elapsedRealtime() + 60_000);
        media.authorize(true);
        worker.submit(() -> {}).get(10, TimeUnit.SECONDS);
        assertEquals(false, field(speaker, "speakerMute"));
        assertEquals(1.5, (double) field(media, "appliedVolume"), 0.000001);
        media.focusChanged(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK);
        worker.submit(() -> {}).get(10, TimeUnit.SECONDS);
        assertEquals(0.525, (double) field(media, "appliedVolume"), 0.000001);
        media.setGain(0);
        worker.submit(() -> {}).get(10, TimeUnit.SECONDS);
        assertEquals(0, (double) field(media, "appliedVolume"), 0);
        assertEquals(false, field(speaker, "speakerMute"));
        media.focusChanged(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
        media.setGain(200);
        assertEquals(true, field(speaker, "speakerMute"));
        media.mute(false);
        worker.submit(() -> {}).get(10, TimeUnit.SECONDS);
        assertEquals(true, field(mic, "microphoneMute"));
        assertEquals(true, field(speaker, "speakerMute"));
        media.mute(true);
        media.focusChanged(AudioManager.AUDIOFOCUS_GAIN);
        long deadline = SystemClock.elapsedRealtime() + 10_000;
        while ((boolean) field(speaker, "speakerMute") && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(20);
        assertEquals(false, field(speaker, "speakerMute"));
        assertEquals(true, field(mic, "microphoneMute"));
        assertEquals(2, (double) field(media, "appliedVolume"), 0);
        assertSame(peer, field(media, "peer"));
    }

    private static Object field(Object owner, String name) throws ReflectiveOperationException {
        var field = owner.getClass().getDeclaredField(name);
        field.setAccessible(true);
        return field.get(owner);
    }

    private static boolean h264(RtpCapabilities capabilities) {
        for (var codec : capabilities.codecs) if ("H264".equalsIgnoreCase(codec.name)) return true;
        return false;
    }

    private static void share(Instrumentation instrumentation, MainActivity activity, NativeRealtimeCamera camera,
            boolean front) throws Exception {
        CompletableFuture<Void> ready = new CompletableFuture<>(), attached = new CompletableFuture<>(), sent = new CompletableFuture<>();
        AtomicReference<NativeRealtimeCamera.Preview> preview = new AtomicReference<>();
        AtomicReference<SurfaceViewRenderer> surface = new AtomicReference<>();
        AtomicBoolean visible = new AtomicBoolean();
        try {
            instrumentation.runOnMainSync(() -> {
                SurfaceViewRenderer renderer = new SurfaceViewRenderer(activity);
                surface.set(renderer);
                renderer.setZOrderOnTop(true);
                renderer.getHolder().addCallback(new SurfaceHolder.Callback() {
                    @Override public void surfaceCreated(SurfaceHolder holder) {
                        if (preview.get() != null) return;
                        visible.set(true);
                        preview.set(camera.preview(renderer, front, visible::get, new NativeRealtimeCamera.Listener() {
                            @Override public void ready() { ready.complete(null); }
                            @Override public void attached() { attached.complete(null); }
                            @Override public void sharing() { sent.complete(null); }
                            @Override public void failed(String code) {
                                ready.completeExceptionally(new AssertionError(code));
                                sent.completeExceptionally(new AssertionError(code));
                            }
                        }));
                    }
                    @Override public void surfaceDestroyed(SurfaceHolder holder) { visible.set(false); camera.stop(); }
                    @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {}
                });
                activity.addContentView(renderer, new ViewGroup.LayoutParams(320, 240));
            });
            ready.get(12, TimeUnit.SECONDS);
            assertFalse(attached.isDone());
            assertFalse(sent.isDone());
            preview.get().share();
            sent.get(12, TimeUnit.SECONDS);
            assertTrue(attached.isDone());
        } finally {
            visible.set(false);
            camera.stop();
            instrumentation.runOnMainSync(() -> {
                SurfaceViewRenderer renderer = surface.get();
                if (renderer != null && renderer.getParent() instanceof ViewGroup parent) parent.removeView(renderer);
            });
        }
    }

    private static final class LocalPeer implements PeerConnection.Observer {
        private final EglBase egl = EglBase.create();
        private final PeerConnectionFactory factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(new DefaultVideoEncoderFactory(egl.getEglBaseContext(), false, false))
            .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext())).createPeerConnectionFactory();
        private final CompletableFuture<Void> gathered = new CompletableFuture<>();
        private final PeerConnection peer;
        private org.webrtc.AudioSource source;
        private org.webrtc.AudioTrack track;

        LocalPeer() {
            var config = new PeerConnection.RTCConfiguration(Collections.emptyList());
            config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
            peer = factory.createPeerConnection(config, this);
            assertNotNull(peer);
            peer.setAudioRecording(false);
            peer.setAudioPlayout(false);
        }

        void addSilentReply() {
            source = factory.createAudioSource(new MediaConstraints());
            track = factory.createAudioTrack("silent-reply", source);
            track.setEnabled(false);
            peer.addTrack(track);
        }

        String answer(String offer) throws Exception {
            Operations remote = new Operations(), create = new Operations(), local = new Operations();
            peer.setRemoteDescription(remote, new SessionDescription(SessionDescription.Type.OFFER, offer));
            remote.await();
            peer.createAnswer(create, new MediaConstraints());
            peer.setLocalDescription(local, create.await());
            local.await();
            gathered.get(10, TimeUnit.SECONDS);
            return peer.getLocalDescription().description;
        }

        void close() {
            peer.dispose();
            if (track != null) track.dispose();
            if (source != null) source.dispose();
            factory.dispose();
            egl.release();
        }

        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) gathered.complete(null);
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

    private static final class Operations implements SdpObserver {
        private final CompletableFuture<SessionDescription> result = new CompletableFuture<>();
        SessionDescription await() throws Exception { return result.get(5, TimeUnit.SECONDS); }
        @Override public void onCreateSuccess(SessionDescription value) { result.complete(value); }
        @Override public void onSetSuccess() { result.complete(null); }
        @Override public void onCreateFailure(String reason) { result.completeExceptionally(new AssertionError("createAnswer")); }
        @Override public void onSetFailure(String reason) { result.completeExceptionally(new AssertionError("setDescription")); }
    }
}
