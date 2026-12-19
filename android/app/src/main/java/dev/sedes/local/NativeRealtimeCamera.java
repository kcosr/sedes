package dev.sedes.local;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.webrtc.Camera2Enumerator;
import org.webrtc.CameraVideoCapturer;
import org.webrtc.CapturerObserver;
import org.webrtc.EglBase;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RendererCommon;
import org.webrtc.RtpSender;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.SurfaceViewRenderer;
import org.webrtc.ThreadUtils;
import org.webrtc.VideoFrame;
import org.webrtc.VideoSource;
import org.webrtc.VideoTrack;

/** One negotiated sender. Each foreground preview owns a fresh lens, renderer and revocable frame path. */
final class NativeRealtimeCamera {
    interface Preview {
        void share();
        void stop();
    }
    interface Listener {
        void ready();
        void attached();
        void sharing();
        void failed(String code);
    }
    record Lenses(boolean rear, boolean front) {}

    private static final int PREVIEW_TIMEOUT_MS = 10_000;
    // Covers the pre-attach sample, encoder startup and first updated sender
    // counters. Stop, lost visibility or lease expiry still revoke immediately.
    private static final int SEND_TIMEOUT_MS = 10_000;
    private static final int STATS_INTERVAL_MS = 250;
    private static final String START_FAILED = "realtime_camera_start_failed";
    private static final String SHARE_FAILED = "realtime_camera_share_failed";
    private static final String STOPPED = "realtime_camera_stopped";

    private final Context context;
    private final EglBase egl;
    private final PeerConnectionFactory factory;
    private final PeerConnection peer;
    private final RtpSender sender;
    private final Executor media;
    private final BooleanSupplier authorized;
    private final Runnable unavailable;
    private final Handler main = new Handler(Looper.getMainLooper());
    // CameraCapturer.stopCapture can wait for a pending camera open. Never do this on the calling,
    // signaling, camera callback, or lease renewal thread.
    private final ExecutorService capture = Executors.newSingleThreadExecutor(r -> new Thread(r, "sedes-camera"));
    private volatile boolean available = true;
    private volatile Attempt current;
    private Attempt sending; // media worker only

    NativeRealtimeCamera(Context context, EglBase egl, PeerConnectionFactory factory, PeerConnection peer,
            RtpSender sender, Executor media, BooleanSupplier authorized, Runnable unavailable) {
        this.context = context;
        this.egl = egl;
        this.factory = factory;
        this.peer = peer;
        this.sender = sender;
        this.media = media;
        this.authorized = authorized;
        this.unavailable = unavailable;
    }

    /** Query only public camera metadata at offer time. No permission request or camera open here. */
    static boolean supported(Context context) {
        try {
            if (!context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) ||
                !Camera2Enumerator.isSupported(context)) return false;
            Lenses lenses = lenses(context);
            return lenses.rear() || lenses.front();
        } catch (RuntimeException | LinkageError error) { return false; }
    }

    static Lenses lenses(Context context) {
        try {
            Camera2Enumerator cameras = new Camera2Enumerator(context);
            return new Lenses(lens(cameras, false) != null, lens(cameras, true) != null);
        } catch (RuntimeException | LinkageError error) { return new Lenses(false, false); }
    }

    private static String lens(Camera2Enumerator cameras, boolean front) {
        for (String name : cameras.getDeviceNames())
            if (front ? cameras.isFrontFacing(name) : cameras.isBackFacing(name)) return name;
        return null;
    }

    boolean available() { return available; }

    synchronized Preview preview(SurfaceViewRenderer renderer, boolean front, BooleanSupplier visible, Listener listener) {
        if (!available || current != null) throw new IllegalStateException("realtime_camera_unavailable");
        current = new Attempt(renderer, front, visible, listener);
        main.post(current::open);
        return current;
    }

    void stop() {
        Attempt attempt = current;
        if (attempt != null) attempt.stop();
    }

    /** Called on the media worker before disposing the peer. */
    void close() {
        synchronized (this) {
            available = false;
            stop();
        }
        if (sending != null) sending.detach();
    }

    /** After peer/factory release, queue EGL behind all Activity initializations and capture disposals. */
    void releaseEglAfterCapture() {
        main.post(() -> {
            capture.execute(() -> release(egl::release));
            capture.shutdown();
        });
    }

    private static void release(Runnable cleanup) {
        try { cleanup.run(); }
        catch (RuntimeException | LinkageError ignored) { /* Try each remaining release independently. */ }
    }

    /** Stop can only wait for an in-flight frame, never for camera open, attachment, stats or cleanup. */
    static final class Frames<T> {
        private final BooleanSupplier permitted;
        private final Consumer<T> preview;
        private Consumer<T> sender;
        private boolean revoked;
        private boolean sent;

        Frames(BooleanSupplier permitted, Consumer<T> preview) {
            this.permitted = permitted;
            this.preview = preview;
        }

        synchronized boolean transmit(Consumer<T> sender) {
            if (!active()) return false;
            this.sender = sender;
            return true;
        }

        synchronized boolean deliver(T frame) {
            if (!active()) return false;
            preview.accept(frame);
            if (sender != null) {
                if (!active()) return false;
                sender.accept(frame);
                sent = true;
            }
            return true;
        }

        private boolean active() {
            if (!revoked && !permitted.getAsBoolean()) revoke();
            return !revoked;
        }

        synchronized boolean sent() { return sent; }

        synchronized void revoke() {
            revoked = true;
            sender = null;
        }
    }

    private final class Attempt implements Preview, CameraVideoCapturer.CameraEventsHandler,
            CapturerObserver, RendererCommon.RendererEvents {
        private final SurfaceViewRenderer renderer;
        private final boolean front;
        private final BooleanSupplier visible;
        private final Listener listener;
        private final Frames<VideoFrame> frames;
        private final AtomicBoolean requested = new AtomicBoolean();
        private volatile boolean ready;
        private volatile long sendDeadline;
        private final Runnable previewTimeout = () -> end(START_FAILED);
        private final Runnable sendTimeout = () -> end(SHARE_FAILED);
        private final Runnable poll = () -> signal(() -> sample(false));

        // Only the capture worker touches the capturer and its texture helper.
        private CameraVideoCapturer capturer;
        private SurfaceTextureHelper texture;
        // Only the media worker creates, changes and disposes the outbound track.
        private VideoSource source;
        private VideoTrack track;
        private boolean attaching;
        private NativeRealtimeVideo.Progress baseline;

        Attempt(SurfaceViewRenderer renderer, boolean front, BooleanSupplier visible, Listener listener) {
            this.renderer = renderer;
            this.front = front;
            this.visible = visible;
            this.listener = listener;
            frames = new Frames<>(this::permitted, renderer::onFrame);
        }

        private boolean permitted() {
            long deadline = sendDeadline;
            return current == this && available && visible.getAsBoolean() && authorized.getAsBoolean() &&
                (deadline == 0 || SystemClock.elapsedRealtime() < deadline) &&
                context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
        }

        private boolean check() {
            if (permitted()) return true;
            end(stoppedReason());
            return false;
        }

        private String stoppedReason() {
            long deadline = sendDeadline;
            return deadline != 0 && SystemClock.elapsedRealtime() >= deadline ? SHARE_FAILED : STOPPED;
        }

        private void open() {
            try {
                if (!check()) return;
                main.postDelayed(previewTimeout, PREVIEW_TIMEOUT_MS);
                renderer.init(egl.getEglBaseContext(), this);
                renderer.setMirror(front);
                capture.execute(this::startCapture);
            } catch (RuntimeException | LinkageError error) { end(START_FAILED); }
        }

        private void startCapture() {
            try {
                if (!check()) return;
                Camera2Enumerator cameras = new Camera2Enumerator(context);
                String name = lens(cameras, front);
                if (name == null) { end("realtime_camera_unavailable"); return; }
                texture = SurfaceTextureHelper.create("sedes-camera-texture", egl.getEglBaseContext());
                if (texture == null) { end(START_FAILED); return; }
                capturer = cameras.createCapturer(name, this);
                capturer.initialize(texture, context, this);
                if (check()) capturer.startCapture(NativeRealtimeVideo.WIDTH, NativeRealtimeVideo.HEIGHT, 24);
            } catch (RuntimeException | LinkageError error) { end(START_FAILED); }
        }

        @Override public void onFrameCaptured(VideoFrame frame) {
            try {
                if (!frames.deliver(frame)) end(stoppedReason());
            } catch (RuntimeException | LinkageError error) { end(requested.get() ? SHARE_FAILED : START_FAILED); }
        }

        @Override public void onFirstFrameRendered() {
            main.post(() -> {
                if (!check()) return;
                main.removeCallbacks(previewTimeout);
                ready = true;
                listener.ready();
            });
        }

        @Override public void onCapturerStarted(boolean success) { if (!success) end(START_FAILED); }
        @Override public void onCapturerStopped() { end(STOPPED); }
        @Override public void onCameraError(String error) { end(ready ? STOPPED : START_FAILED); }
        @Override public void onCameraDisconnected() { end(STOPPED); }
        @Override public void onCameraFreezed(String error) { end(STOPPED); }
        @Override public void onCameraClosed() { end(STOPPED); }
        @Override public void onCameraOpening(String name) {}
        @Override public void onFirstFrameAvailable() {}
        @Override public void onFrameResolutionChanged(int width, int height, int rotation) {}

        /** Only the owner of this attempt can invoke this, after server authorization. */
        @Override public void share() {
            if (!ready || !requested.compareAndSet(false, true) || !check()) return;
            sendDeadline = SystemClock.elapsedRealtime() + SEND_TIMEOUT_MS;
            main.postDelayed(sendTimeout, SEND_TIMEOUT_MS);
            signal(() -> sample(true));
        }

        private void signal(Runnable work) {
            try {
                media.execute(() -> {
                    try { if (check()) work.run(); }
                    catch (RuntimeException | LinkageError error) { end(SHARE_FAILED); }
                });
            } catch (RejectedExecutionException ignored) { end(STOPPED); }
        }

        private void sample(boolean initial) {
            peer.getStats(sender, report -> signal(() -> {
                NativeRealtimeVideo.Progress progress = NativeRealtimeVideo.Progress.read(report);
                if (initial) {
                    baseline = progress;
                    attach();
                } else if (frames.sent() && progress.advancedSince(baseline)) {
                    main.removeCallbacks(sendTimeout);
                    sendDeadline = 0;
                    listener.sharing();
                } else {
                    // A new encoder can reset the sender counters between shares.
                    if (progress != NativeRealtimeVideo.Progress.NONE &&
                        (progress.frames() < baseline.frames() || progress.bytes() < baseline.bytes())) baseline = progress;
                    main.postDelayed(poll, STATS_INTERVAL_MS);
                }
            }));
        }

        private void attach() {
            sending = this;
            source = factory.createVideoSource(false);
            source.adaptOutputFormat(NativeRealtimeVideo.WIDTH, NativeRealtimeVideo.HEIGHT, NativeRealtimeVideo.FPS);
            track = factory.createVideoTrack("sedes-camera", source);
            if (!check()) return;
            attaching = true;
            if (!sender.setTrack(track, false) || !NativeRealtimeVideo.limit(sender)) { end(SHARE_FAILED); return; }
            if (!check()) return;
            CapturerObserver observer = source.getCapturerObserver();
            observer.onCapturerStarted(true);
            listener.attached();
            if (!frames.transmit(observer::onFrameCaptured)) { end(STOPPED); return; }
            main.postDelayed(poll, STATS_INTERVAL_MS);
        }

        @Override public void stop() { end(null); }

        private void end(String code) {
            synchronized (NativeRealtimeCamera.this) {
                if (current != this) return;
                frames.revoke();
                current = null;
                main.removeCallbacks(previewTimeout);
                main.removeCallbacks(sendTimeout);
                main.removeCallbacks(poll);
                // The renderer may still be initializing on the UI thread. Preserve its ordering
                // with cleanup and the next preview, without blocking the caller or media worker.
                main.post(() -> capture.execute(this::releaseCapture));
                media.execute(this::detach);
            }
            if (code != null) listener.failed(code);
        }

        private void detach() {
            if (sending != this) return;
            sending = null;
            boolean detached = !attaching;
            if (attaching) {
                try { detached = sender.setTrack(null, false); }
                catch (RuntimeException | LinkageError ignored) { /* Permanently retire this sender. */ }
            }
            if (track != null) release(track::dispose);
            if (source != null) {
                release(() -> source.getCapturerObserver().onCapturerStopped());
                release(source::dispose);
            }
            if (!detached && available) {
                available = false;
                stop();
                unavailable.run();
            }
        }

        private void releaseCapture() {
            if (capturer != null) release(capturer::dispose);
            release(renderer::clearImage);
            release(renderer::release);
            if (texture != null) {
                // The capturer posts Camera2Session.stop on this looper. A direct helper.dispose()
                // jumps to the front of its queue and can quit the looper before the lens closes.
                Handler handler = texture.getHandler();
                if (handler.post(() -> release(texture::dispose)))
                    ThreadUtils.joinUninterruptibly(handler.getLooper().getThread(), PREVIEW_TIMEOUT_MS);
            }
        }
    }
}
