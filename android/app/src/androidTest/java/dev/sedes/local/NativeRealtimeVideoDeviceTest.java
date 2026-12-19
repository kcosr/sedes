package dev.sedes.local;

import static org.junit.Assert.*;

import android.Manifest;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.SystemClock;
import android.view.SurfaceHolder;
import android.view.ViewGroup;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.Collections;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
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
import org.webrtc.RtpTransceiver;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.SurfaceViewRenderer;

/** Real Android WebRTC with both peers in this process. No service, credentials, STUN or remote provider. */
public final class NativeRealtimeVideoDeviceTest {
    @Test(timeout = 60_000) public void optOutLeavesAnAudioOnlyOffer() throws Exception {
        loopback(false, false);
    }

    @Test(timeout = 60_000) public void negotiateWithoutOpeningTheCameraAndKeepAudioOnUnsupportedHandsets() throws Exception {
        loopback(true, false);
    }

    @Test(timeout = 90_000) public void explicitlyAuthorizedLocalCaptureStartsAndStopsTwiceOnOnePeer() throws Exception {
        requireCapture();
        loopback(true, true);
    }

    private static void requireCapture() {
        Assume.assumeTrue("Use a disposable device with CAMERA granted and -e sedesCamera true",
            "true".equals(InstrumentationRegistry.getArguments().getString("sedesCamera")));
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals(PackageManager.PERMISSION_GRANTED, context.checkSelfPermission(Manifest.permission.CAMERA));
    }

    /** Exercise Camera2 and the actual sender on emulators without hardware H.264.
     * Only this local peer pair uses the built-in codec list. The production
     * H.264 negotiation and device qualification above remain separate. */
    @Test(timeout = 120_000) public void explicitlyAuthorizedCameraOnLocalWebRtcPeers() throws Exception {
        requireCapture();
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
            NativeRealtimeCamera.Lenses lenses = NativeRealtimeCamera.lenses(context);
            share(instrumentation, activity, camera, !lenses.rear());
            share(instrumentation, activity, camera, lenses.front());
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

    private static void loopback(boolean offerVideo, boolean capture) throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        MainActivity activity = (MainActivity) instrumentation.startActivitySync(new Intent(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        CompletableFuture<String> offered = new CompletableFuture<>();
        CompletableFuture<Void> connected = new CompletableFuture<>(), stopped = new CompletableFuture<>();
        AtomicReference<String> failure = new AtomicReference<>();
        NativeRealtimeMedia media = new NativeRealtimeMedia(context, 0, offerVideo, new NativeRealtimeMedia.Listener() {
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
            var type = MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO;
            boolean expectOffer = offerVideo && NativeRealtimeCamera.supported(context) &&
                h264(receiver.factory.getRtpSenderCapabilities(type));
            assertEquals(expectOffer, offer.contains("m=video "));
            assertNull(media.camera());
            media.answer(receiver.answer(offer));
            connected.get(15, TimeUnit.SECONDS);
            boolean expectVideo = expectOffer && h264(receiver.factory.getRtpReceiverCapabilities(type));
            assertEquals(expectVideo, media.videoNegotiated());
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

        LocalPeer() {
            var config = new PeerConnection.RTCConfiguration(Collections.emptyList());
            config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
            peer = factory.createPeerConnection(config, this);
            assertNotNull(peer);
            peer.setAudioRecording(false);
            peer.setAudioPlayout(false);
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
