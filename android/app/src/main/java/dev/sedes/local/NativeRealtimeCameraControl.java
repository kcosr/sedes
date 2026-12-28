package dev.sedes.local;

import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import org.json.JSONObject;
import org.webrtc.SurfaceViewRenderer;

/** Call-scoped authorization on the voice handler. Only a server-confirmed Share can attach a track. */
final class NativeRealtimeCameraControl {
    interface Owner {
        boolean current();
        void signal(Change change, Consumer<Boolean> result);
        void sharing(boolean sharing, long at);
        void mute(boolean muted);
        void end();
    }

    interface PreviewFactory {
        NativeRealtimeCamera.Preview preview(SurfaceViewRenderer renderer, boolean front, BooleanSupplier visible,
            NativeRealtimeCamera.Listener listener);
    }

    record Readiness(boolean ready, long pauseRevision) {
        static Readiness parse(JSONObject value) {
            NativeVoiceJson.keys(value, "ready", "pauseRevision");
            return new Readiness(NativeVoiceJson.bool(value, "ready"),
                NativeVoiceJson.integer(value, "pauseRevision", 0, NativeVoiceJson.MAX_SAFE_INTEGER));
        }
    }

    record Change(long revision, long pauseRevision, boolean sharing) {
        JSONObject body() {
            return NativeVoiceJson.object("revision", revision, "pauseRevision", pauseRevision, "sharing", sharing);
        }

        boolean acknowledged(int status, JSONObject value) {
            if (status != 200 || value == null) return false;
            try {
                NativeVoiceJson.keys(value, "revision", "pauseRevision", "sharing");
                return revision == NativeVoiceJson.integer(value, "revision", 1, NativeVoiceJson.MAX_SAFE_INTEGER) &&
                    pauseRevision == NativeVoiceJson.integer(value, "pauseRevision", 0, NativeVoiceJson.MAX_SAFE_INTEGER) &&
                    sharing == NativeVoiceJson.bool(value, "sharing");
            } catch (IllegalArgumentException invalid) { return false; }
        }
    }

    private final Owner owner;
    private final Executor handler, main;
    private final LongSupplier clock;
    private volatile Readiness readiness;
    private volatile long deadline;
    private volatile boolean muted;
    private long revision, pauseRevision;
    private Panel panel;
    private Attempt requested;
    private Change pendingStop;
    private boolean sendingStop, sharing;

    NativeRealtimeCameraControl(Owner owner, Executor handler, Executor main, LongSupplier clock) {
        this.owner = owner;
        this.handler = handler;
        this.main = main;
        this.clock = clock;
    }

    boolean available() { return readiness != null && clock.getAsLong() < deadline; }

    void heartbeat(Readiness next, long leaseDeadline) {
        if (next == null || next.pauseRevision() < pauseRevision) {
            unavailable();
            return;
        }
        boolean revoked = next.pauseRevision() != pauseRevision;
        pauseRevision = next.pauseRevision();
        // A newer revision retires the grant even if a pause and wake occurred between heartbeats.
        if (revoked) clearPendingStop();
        // Retiring a failed local sender need not retire the call. Still reconcile a lost Stop.
        if (pendingStop != null && !sendingStop) sendStop();
        if (!owner.current()) { unavailable(); return; }
        // The panel represents one Share gesture, including permission, local startup and lens changes.
        // The provider can wake during any of those steps. Only a revision change revokes that gesture.
        if (revoked) closePanel("realtime_camera_standby");
        deadline = leaseDeadline;
        readiness = next;
    }

    void unavailable() {
        readiness = null;
        closePanel();
    }

    void closePanelOnNavigation() {
        if (sharing && requested != null && requested.pictureInPicture && requested.current() && owner.current()) return;
        closePanel();
    }

    void closePanel() { closePanel(null); }

    private void closePanel(String reason) {
        if (panel != null) panel.close(reason);
        if (requested != null) revoke(null);
    }

    void muted(boolean value) {
        muted = value;
        if (panel != null) panel.changed();
    }

    NativeRealtimeCameraSession open(PreviewFactory factory) {
        if (!available() || !owner.current() || panel != null && !panel.closed.get())
            throw new IllegalStateException("realtime_camera_unavailable");
        panel = new Panel(factory);
        return panel;
    }

    private void begin(Attempt attempt) {
        if (!owner.current() || !attempt.current()) {
            attempt.cancel("realtime_camera_stopped");
            return;
        }
        if (requested != null) revoke(null);
        clearPendingStop();
        requested = attempt;
        // "ready" reports whether inference is awake. The exact /camera acknowledgement
        // authorizes this sender, including when a call starts or remains in standby.
        Change change = new Change(++revision, pauseRevision, true);
        owner.signal(change, accepted -> {
            if (requested != attempt || attempt.authorized) return;
            if (!accepted || !owner.current() || !attempt.current() || change.pauseRevision() != pauseRevision) {
                revoke("realtime_camera_share_failed");
                return;
            }
            // stop() can race this call. The preview itself is permanently revoked once stopped.
            attempt.authorized = true;
            try { attempt.preview.share(); }
            catch (RuntimeException failure) { revoke("realtime_camera_share_failed"); }
        });
    }

    private void attached(Attempt attempt, long at) {
        if (requested != attempt || !attempt.authorized || sharing) return;
        if (!owner.current() || !attempt.current()) {
            revoke("realtime_camera_stopped");
            return;
        }
        sharing = true;
        owner.sharing(true, at);
        attempt.notifyPanel(NativeRealtimeCameraSession.Listener::attached);
    }

    private void revoke(String code) {
        Attempt attempt = requested;
        attempt.cancel(code);
        stopped(attempt, clock.getAsLong());
    }

    private void stopped(Attempt attempt, long at) {
        if (requested != attempt) return;
        requested = null;
        if (sharing) {
            sharing = false;
            owner.sharing(false, at);
        }
        // A lost response does not imply a lost request. Order Stop after even an unconfirmed Share.
        pendingStop = new Change(++revision, pauseRevision, false);
        sendStop();
    }

    private void clearPendingStop() {
        pendingStop = null;
        sendingStop = false;
    }

    private void sendStop() {
        Change change = pendingStop;
        sendingStop = true;
        owner.signal(change, accepted -> {
            if (pendingStop != change) return;
            sendingStop = false;
            if (accepted) pendingStop = null;
            // A failed Stop is retried on the existing heartbeat, never on a second polling loop.
        });
    }

    /** The Activity owns this handle, including cancellation of its permission prompt on navigation. */
    private final class Panel implements NativeRealtimeCameraSession {
        private final PreviewFactory factory;
        private final AtomicBoolean closed = new AtomicBoolean();
        private volatile Attempt attempt;
        private Listener listener;

        Panel(PreviewFactory factory) { this.factory = factory; }

        @Override public boolean valid() { return !closed.get() && available(); }
        @Override public boolean muted() { return muted; }
        @Override public void listen(Listener listener) { this.listener = listener; }

        void changed() {
            main.execute(() -> { if (valid() && listener != null) listener.changed(); });
        }

        @Override public void mute(boolean value) {
            handler.execute(() -> { if (valid() && owner.current()) owner.mute(value); });
        }

        @Override public void end() {
            if (closed.get()) return;
            close();
            handler.execute(owner::end);
        }

        @Override public void close() { close(null); }

        private void close(String reason) {
            if (!closed.compareAndSet(false, true)) return;
            stop();
            handler.execute(() -> { if (panel == this) panel = null; });
            main.execute(() -> {
                if (listener == null) return;
                if (reason == null) listener.closed();
                else listener.failed(reason);
                listener = null;
            });
        }

        @Override public void preview(SurfaceViewRenderer renderer, boolean front, BooleanSupplier visible) {
            stop();
            if (!valid()) { close(); return; }
            Attempt next = new Attempt(this, visible);
            attempt = next;
            try {
                if (!next.current()) { next.cancel("realtime_camera_stopped"); return; }
                next.preview = factory.preview(renderer, front, next::current, next);
                if (!next.current()) {
                    // Revocation may have arrived while the renderer was being initialized.
                    next.preview.stop();
                    next.cancel("realtime_camera_stopped");
                }
            } catch (RuntimeException failure) { next.cancel("realtime_camera_start_failed"); }
        }

        @Override public void share() {
            Attempt current = attempt;
            if (current == null || !current.ready || current.started) return;
            current.started = true;
            handler.execute(() -> begin(current));
        }

        @Override public void setPictureInPicture(boolean enabled) {
            Attempt current = attempt;
            if (current != null) current.pictureInPicture = enabled && current.confirmed && current.current();
        }

        @Override public void stop() {
            Attempt current = attempt;
            attempt = null;
            if (current != null) current.cancel(null);
        }
    }

    /** A single lens and renderer. Late callbacks cannot target a replacement preview or panel. */
    private final class Attempt implements NativeRealtimeCamera.Listener {
        final Panel source;
        final BooleanSupplier visible;
        final AtomicBoolean stopped = new AtomicBoolean();
        volatile NativeRealtimeCamera.Preview preview;
        volatile boolean pictureInPicture;
        boolean ready, started, authorized, confirmed;

        Attempt(Panel source, BooleanSupplier visible) {
            this.source = source;
            this.visible = visible;
        }

        boolean current() {
            return !stopped.get() && source.attempt == this && source.valid() && visible.getAsBoolean();
        }

        void notifyPanel(Consumer<NativeRealtimeCameraSession.Listener> event) {
            main.execute(() -> { if (current() && source.listener != null) event.accept(source.listener); });
        }

        void cancel(String code) {
            if (!stopped.compareAndSet(false, true)) return;
            pictureInPicture = false;
            long at = clock.getAsLong();
            NativeRealtimeCamera.Preview active = preview;
            if (active != null) active.stop();
            handler.execute(() -> stopped(this, at));
            if (code != null) main.execute(() -> {
                if (source.attempt != this || source.closed.get()) return;
                source.attempt = null;
                if (source.listener != null) source.listener.failed(code);
            });
        }

        @Override public void ready() { notifyPanel(listener -> { ready = true; listener.ready(); }); }
        @Override public void attached() {
            long at = clock.getAsLong();
            handler.execute(() -> NativeRealtimeCameraControl.this.attached(this, at));
        }
        @Override public void sharing() {
            handler.execute(() -> {
                if (requested == this && sharing) notifyPanel(listener -> {
                    confirmed = true;
                    listener.sharing();
                });
            });
        }
        @Override public void failed(String code) { cancel(code); }
    }
}
