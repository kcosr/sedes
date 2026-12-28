package dev.sedes.local;

import android.content.Context;
import android.os.Handler;
import android.os.SystemClock;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;
import okhttp3.Call;
import org.json.JSONObject;

/** Handler-owned Realtime state and Sedes signaling. The server never mediates Android media. */
final class NativeRealtimeVoice {
    private static final String ROOT = "/api/realtime-voice";
    private static final int MAX_SDP = 96 * 1024;
    private static final long STATUS_INTERVAL_MS = 2500;
    private static final long START_TIMEOUT_MS = 45_000;
    private static final long END_REASON_WAIT_MS = 2_000;
    // Allow the provider's five-second instruction receipt plus the Android/Sedes round trip.
    private static final long CAMERA_SIGNAL_TIMEOUT_MS = 8_000;
    private static final String RESPONSES_UNAVAILABLE = "realtime_responses_unavailable";

    enum EndReason { INACTIVITY, RESPONSES_UNAVAILABLE }

    /** Fixed at reservation. Neither a settings edit nor a later panel open can expand this choice. */
    enum CameraMode {
        OFF, VISIBLE_ONLY, KEEP_WITH_SCREEN_OFF;

        static CameraMode fromStart(JSONObject args) {
            boolean video = args.has("video");
            if (video && !NativeVoiceJson.bool(args, "video")) throw new NativeVoiceJson.InvalidFieldException("video");
            if (args.has("keepSharingWithScreenOff")) {
                if (!video || !NativeVoiceJson.bool(args, "keepSharingWithScreenOff"))
                    throw new NativeVoiceJson.InvalidFieldException("keepSharingWithScreenOff");
                return KEEP_WITH_SCREEN_OFF;
            }
            return video ? VISIBLE_ONLY : OFF;
        }
    }

    interface Owner {
        boolean registered(long connectionGeneration, String clientId);
        Call request(String method, String path, JSONObject body, NativeVoiceHttp.Result result);
        void changed();
        void ended();
        void authenticationLost(long connectionGeneration);
    }

    record Target(String kind, String threadId, String threadTitle) {
        static Target resolve(JSONObject args, JSONObject settings) {
            String kind = NativeVoiceProtocol.choice(args, "target", "thread", "responses");
            if (kind.equals("responses")) return new Target(kind, null, null);
            if (settings.isNull("voiceThreadId")) throw new IllegalArgumentException("realtime_default_thread_required");
            return new Target(kind, NativeVoiceProtocol.uuid(settings, "voiceThreadId"),
                NativeVoiceJson.nullableString(settings, "voiceThreadTitle", 512));
        }

        boolean thread() { return kind.equals("thread"); }

        JSONObject snapshot() {
            JSONObject target = wireTarget();
            if (thread()) NativeVoiceJson.put(target, "threadTitle", threadTitle);
            return target;
        }

        JSONObject offerRequest(String callId, String offerSdp) {
            return NativeVoiceJson.object("callId", callId, "target", wireTarget(), "offerSdp", offerSdp);
        }

        private JSONObject wireTarget() {
            return thread() ? NativeVoiceJson.object("kind", kind, "threadId", threadId) : NativeVoiceJson.object("kind", kind);
        }
    }

    private final Context context;
    private final Handler handler, main;
    private final Owner owner;
    private Session session;
    private long generation, statusGeneration, statusRequest;
    private boolean observing;
    private boolean endedForInactivity;
    private Call statusCall;
    private String availability = "unknown", error;
    private JSONObject otherCall;
    private final Runnable statusTimer = this::readStatus;

    /** Fold the previous phase on transitions. Read the running phase without a timer or a wall clock. */
    record CallTime(long activeMilliseconds, long standbyMilliseconds, long videoMilliseconds, long sampledAt) {
        CallTime at(long now, boolean standby, boolean videoSharing) {
            long elapsed = Math.max(0, now - sampledAt);
            return new CallTime(activeMilliseconds + (standby ? 0 : elapsed),
                standbyMilliseconds + (standby ? elapsed : 0),
                videoMilliseconds + (videoSharing && !standby ? elapsed : 0), Math.max(now, sampledAt));
        }

        JSONObject snapshot() {
            return NativeVoiceJson.object("activeMilliseconds", activeMilliseconds, "standbyMilliseconds", standbyMilliseconds,
                "videoMilliseconds", videoMilliseconds);
        }
    }

    private final class Session implements NativeRealtimeCameraControl.Owner {
        final long connectionGeneration;
        final String clientId;
        final Target target;
        NativeRealtimeAudio audio;
        final CameraMode cameraMode;
        final NativeRealtimeCameraControl camera;
        final String id = UUID.randomUUID().toString();
        final Runnable setupTimeout = () -> fail(this, "realtime_start_timeout");
        final Runnable leaseTimer = () -> checkLease(this);
        final Runnable heartbeatTimer = () -> heartbeat(this);
        boolean hasOffer, mediaConnected, standby, muted, videoSharing;
        CallTime timing;
        long leaseDeadline;
        String phase = "connecting";
        Call startCall, heartbeatCall, cameraCall;
        Runnable cameraTimeout;
        NativeRealtimeMedia media;

        Session(long connectionGeneration, String clientId, Target target, NativeRealtimeAudio audio, CameraMode cameraMode) {
            this.connectionGeneration = connectionGeneration;
            this.clientId = clientId;
            this.target = target;
            this.audio = audio;
            this.cameraMode = cameraMode;
            camera = cameraMode == CameraMode.OFF ? null : new NativeRealtimeCameraControl(this,
                handler::post, main::post, SystemClock::elapsedRealtime);
        }
        String path(String suffix) { return ROOT + "/calls/" + id + suffix; }

        @Override public boolean current() {
            return session == this && active() && mediaConnected && media.videoNegotiated() &&
                owner.registered(connectionGeneration, clientId) && SystemClock.elapsedRealtime() < leaseDeadline;
        }
        boolean videoAvailable() { return camera != null && camera.available() && current(); }

        @Override public void signal(NativeRealtimeCameraControl.Change change, Consumer<Boolean> result) {
            signalCamera(this, change, result);
        }
        @Override public void sharing(boolean value, long at) {
            if (session != this || !active()) return;
            timing = timing.at(at, standby, videoSharing);
            videoSharing = value;
            owner.changed();
        }
        @Override public void mute(boolean value) {
            if (session == this && active()) NativeRealtimeVoice.this.mute(generation, value);
        }
        @Override public void end() {
            if (session == this) stop(null);
        }
    }

    NativeRealtimeVoice(Context context, Handler handler, Handler main, Owner owner) {
        this.context = context;
        this.handler = handler;
        this.main = main;
        this.owner = owner;
    }

    JSONObject state() {
        Session current = session;
        boolean videoAvailable = current != null && current.videoAvailable();
        return NativeVoiceJson.object("availability", availability, "phase", current == null ? "idle" : current.phase,
            "generation", generation, "muted", current != null && current.muted,
            "standby", current != null && current.phase.equals("active") && current.standby,
            "videoAvailable", videoAvailable, "videoSharing", videoAvailable && current.videoSharing,
            "target", current == null ? null : current.target.snapshot(),
            "otherCall", otherCall, "error", error, "endedForInactivity", endedForInactivity);
    }

    JSONObject timing() {
        return active() ? session.timing.at(SystemClock.elapsedRealtime(), session.standby, session.videoSharing).snapshot() : null;
    }

    boolean running() { return session != null; }
    boolean connecting() { return session != null && session.phase.equals("connecting"); }
    boolean connectingToThread() { return connecting() && session.target.thread(); }
    boolean starting() { return connecting() && session.media == null; }
    boolean active() { return session != null && session.phase.equals("active"); }

    void prepare(long connectionGeneration, String clientId, Target target, NativeRealtimeAudio audio, CameraMode cameraMode) {
        if (session != null || otherCall != null) throw new IllegalStateException("realtime_call_in_progress");
        if (!owner.registered(connectionGeneration, clientId)) throw new IllegalStateException("realtime_registration_required");
        if (availability.equals("unavailable")) throw new IllegalStateException("realtime_call_unavailable");
        session = new Session(connectionGeneration, clientId, target, audio, cameraMode);
        generation++;
        error = null;
        endedForInactivity = false;
        stopStatusRequest();
        handler.postDelayed(session.setupTimeout, START_TIMEOUT_MS);
    }

    /** Called only after Android has promoted the service to a foreground microphone owner. */
    void startMedia() {
        Session current = session;
        if (!starting()) return;
        current.media = new NativeRealtimeMedia(context, current.audio, current.camera != null, new NativeRealtimeMedia.Listener() {
            @Override public void offered(String offerSdp) { handler.post(() -> offer(current, offerSdp)); }
            @Override public void connected() { handler.post(() -> connectedPeer(current)); }
            @Override public void cameraUnavailable() {
                handler.post(() -> {
                    if (current(current) && current.camera != null) {
                        current.camera.unavailable();
                        owner.changed();
                    }
                });
            }
            @Override public void failed(String code) { handler.post(() -> fail(current, code)); }
        });
        current.media.start();
    }

    private boolean current(Session candidate) {
        return session == candidate && !candidate.phase.equals("ending");
    }

    private void offer(Session candidate, String offerSdp) {
        if (!current(candidate)) return;
        if (!owner.registered(candidate.connectionGeneration, candidate.clientId)) { fail(candidate, "realtime_registration_required"); return; }
        if (offerSdp.length() > MAX_SDP) { fail(candidate, "realtime_audio_failed"); return; }
        candidate.hasOffer = true;
        try {
            candidate.startCall = owner.request("POST", ROOT + "/calls", candidate.target.offerRequest(candidate.id, offerSdp),
                (status, value, failure) -> handler.post(() -> offerResult(candidate, status, value)));
        } catch (RuntimeException failure) {
            fail(candidate, "realtime_start_failed");
        }
    }

    private void offerResult(Session candidate, int status, JSONObject value) {
        candidate.startCall = null;
        if (!current(candidate)) {
            // Hangup can reach Sedes before the offer has arrived. Retire a late successful reservation too.
            if (status >= 200 && status < 300) endRemote(candidate, ignored -> {});
            return;
        }
        if (status == 401) { owner.authenticationLost(candidate.connectionGeneration); return; }
        if (status < 200 || status >= 300 || value == null) {
            fail(candidate, startError(candidate.target, status, value));
            return;
        }
        try {
            NativeVoiceJson.keys(value, "answerSdp", "leaseMilliseconds");
            String answer = NativeVoiceJson.string(value, "answerSdp", MAX_SDP);
            long duration = leaseMilliseconds(value);
            startLease(candidate, SystemClock.elapsedRealtime() + duration);
            candidate.media.answer(answer);
            heartbeat(candidate);
        } catch (RuntimeException failure) {
            fail(candidate, "realtime_start_failed");
        }
    }

    private void connectedPeer(Session candidate) {
        if (!current(candidate)) return;
        candidate.mediaConnected = true;
        heartbeat(candidate);
    }

    private void heartbeat(Session candidate) {
        if (!current(candidate) || candidate.leaseDeadline == 0 || candidate.heartbeatCall != null) return;
        handler.removeCallbacks(candidate.heartbeatTimer);
        long requestedAt = SystemClock.elapsedRealtime();
        if (requestedAt >= candidate.leaseDeadline) { fail(candidate, "realtime_lease_expired"); return; }
        if (!owner.registered(candidate.connectionGeneration, candidate.clientId)) {
            handler.postDelayed(candidate.heartbeatTimer, 750);
            return;
        }
        boolean mediaConnected = candidate.mediaConnected;
        try {
            candidate.heartbeatCall = owner.request("POST", candidate.path("/heartbeat"), NativeVoiceJson.object("mediaConnected", mediaConnected),
                (status, value, failure) -> handler.post(() -> heartbeatResult(candidate, requestedAt, mediaConnected, status, value)));
        } catch (RuntimeException failure) {
            fail(candidate, "realtime_lease_expired");
        }
    }

    private void heartbeatResult(Session candidate, long requestedAt, boolean mediaConnected, int status, JSONObject value) {
        if (!current(candidate)) return;
        candidate.heartbeatCall = null;
        if (status == 401) { owner.authenticationLost(candidate.connectionGeneration); return; }
        long now = SystemClock.elapsedRealtime();
        // A renewal arriving after the prior or its own deadline cannot resurrect a stale call.
        if (now >= candidate.leaseDeadline) { fail(candidate, "realtime_lease_expired"); return; }
        if (status != 200 || value == null) {
            String error = heartbeatFailure(candidate.target, status, value);
            if (error == null) handler.postDelayed(candidate.heartbeatTimer, 750);
            else fail(candidate, error);
            return;
        }
        try {
            HeartbeatLease lease = heartbeatLease(value);
            long deadline = requestedAt + lease.milliseconds();
            if (now >= deadline) { fail(candidate, "realtime_lease_expired"); return; }
            boolean videoAvailable = candidate.videoAvailable();
            startLease(candidate, deadline);
            boolean standbyChanged = candidate.standby != lease.standby();
            if (standbyChanged && candidate.phase.equals("active"))
                candidate.timing = candidate.timing.at(now, candidate.standby, candidate.videoSharing);
            candidate.standby = lease.standby();
            boolean connected = mediaConnected && candidate.phase.equals("connecting");
            if (connected) {
                handler.removeCallbacks(candidate.setupTimeout);
                candidate.timing = new CallTime(0, 0, 0, now);
                candidate.phase = "active";
                candidate.media.authorize(candidate.muted);
            }
            if (candidate.camera != null) candidate.camera.heartbeat(lease.camera(), deadline);
            if (connected || standbyChanged && active() || videoAvailable != candidate.videoAvailable()) owner.changed();
            if (!mediaConnected && candidate.mediaConnected) heartbeat(candidate);
            else handler.postDelayed(candidate.heartbeatTimer, Math.min(3000, Math.max(1, (deadline - now) / 3)));
        } catch (RuntimeException failure) {
            fail(candidate, "realtime_lease_expired");
        }
    }

    private void startLease(Session candidate, long deadline) {
        candidate.leaseDeadline = deadline;
        candidate.media.updateLease(deadline);
        handler.removeCallbacks(candidate.leaseTimer);
        checkLease(candidate);
    }

    boolean keepSharingWithScreenOff(long expectedGeneration) {
        return requireGeneration(expectedGeneration).cameraMode == CameraMode.KEEP_WITH_SCREEN_OFF;
    }

    NativeRealtimeCameraSession openCamera(long expectedGeneration) {
        Session current = requireGeneration(expectedGeneration);
        checkLease(current);
        if (!current.videoAvailable()) throw new IllegalStateException("realtime_camera_unavailable");
        NativeRealtimeCamera camera = current.media.camera();
        if (camera == null) throw new IllegalStateException("realtime_camera_unavailable");
        NativeRealtimeCameraSession panel = current.camera.open(camera::preview);
        heartbeat(current);
        return panel;
    }

    void closeCameraPanelOnNavigation() {
        if (session != null && session.camera != null) session.camera.closePanelOnNavigation();
    }

    void stopCamera(long expectedGeneration) {
        Session current = requireGeneration(expectedGeneration);
        if (active() && current.videoSharing && current.camera != null) current.camera.closePanel();
    }

    private void cancelCameraSignal(Session candidate) {
        if (candidate.cameraCall == null) return;
        candidate.cameraCall.cancel();
        handler.removeCallbacks(candidate.cameraTimeout);
        candidate.cameraCall = null;
        candidate.cameraTimeout = null;
    }

    /** Superseding a request never waits for its response, and never occupies the lease request slot. */
    private void signalCamera(Session candidate, NativeRealtimeCameraControl.Change change, Consumer<Boolean> result) {
        cancelCameraSignal(candidate);
        if (!current(candidate) || !active() || !owner.registered(candidate.connectionGeneration, candidate.clientId)) {
            result.accept(false);
            return;
        }
        long expires = SystemClock.elapsedRealtime() + CAMERA_SIGNAL_TIMEOUT_MS;
        Runnable timeout = () -> {
            cancelCameraSignal(candidate);
            if (current(candidate)) result.accept(false);
        };
        try {
            candidate.cameraCall = owner.request("POST", candidate.path("/camera"), change.body(),
                (status, value, failure) -> handler.post(() -> {
                    if (candidate.cameraTimeout != timeout) return;
                    handler.removeCallbacks(timeout);
                    candidate.cameraCall = null;
                    candidate.cameraTimeout = null;
                    if (!current(candidate)) return;
                    if (status == 401) { owner.authenticationLost(candidate.connectionGeneration); return; }
                    result.accept(SystemClock.elapsedRealtime() < expires && change.acknowledged(status, value));
                }));
            candidate.cameraTimeout = timeout;
            handler.postDelayed(timeout, CAMERA_SIGNAL_TIMEOUT_MS);
        } catch (RuntimeException failure) { result.accept(false); }
    }

    void checkLease() { if (session != null) checkLease(session); }
    private void checkLease(Session candidate) {
        if (!current(candidate) || candidate.leaseDeadline == 0) return;
        handler.removeCallbacks(candidate.leaseTimer);
        long remaining = candidate.leaseDeadline - SystemClock.elapsedRealtime();
        if (remaining <= 0) fail(candidate, "realtime_lease_expired");
        else handler.postDelayed(candidate.leaseTimer, remaining);
    }

    void setGain(int percent) {
        Session current = session;
        if (current == null || !current(current)) return;
        current.audio = current.audio.withGain(percent);
        if (current.media != null) current.media.setGain(percent);
    }

    void mute(long expectedGeneration, boolean muted) {
        Session current = requireGeneration(expectedGeneration);
        if (!current.phase.equals("active")) throw new IllegalStateException("realtime_call_not_active");
        checkLease(current);
        if (!current(current)) return;
        current.muted = muted;
        current.media.mute(muted);
        if (current.camera != null) current.camera.muted(muted);
        owner.changed();
    }

    void end(long expectedGeneration) {
        requireGeneration(expectedGeneration);
        stop(null);
    }

    private Session requireGeneration(long expectedGeneration) {
        if (session == null || generation != expectedGeneration) throw new IllegalStateException("realtime_call_changed");
        return session;
    }

    private void fail(Session candidate, String code) { if (current(candidate)) stop(code); }

    static boolean normalHangup(String phase, String code) { return code == null && phase.equals("active"); }

    static boolean canConfirmEndReason(String phase, String code) {
        return (phase.equals("active") || phase.equals("connecting")) && ("realtime_call_ended".equals(code) ||
            "realtime_media_disconnected".equals(code) || "realtime_lease_expired".equals(code));
    }

    void stop(String code) {
        Session current = session;
        if (current == null || current.phase.equals("ending")) return;
        if (current.camera != null) current.camera.unavailable();
        boolean wasActive = current.phase.equals("active");
        boolean hangup = normalHangup(current.phase, code);
        CompletableFuture<EndReason> reason = new CompletableFuture<>();
        Runnable reasonExpired = () -> reason.complete(null);
        if (canConfirmEndReason(current.phase, code)) handler.postDelayed(reasonExpired, END_REASON_WAIT_MS);
        else reasonExpired.run();
        current.phase = "ending";
        if (code != null) error = NativeVoiceRuntime.message(code);
        handler.removeCallbacks(current.setupTimeout);
        handler.removeCallbacks(current.leaseTimer);
        handler.removeCallbacks(current.heartbeatTimer);
        if (current.media != null) {
            current.media.close(() -> hangup || wasActive && awaitEndReason(reason) == EndReason.INACTIVITY,
                () -> reason.thenAccept(confirmed -> handler.post(() -> {
                    handler.removeCallbacks(reasonExpired);
                    finish(current, confirmed, wasActive);
                })));
        }
        if (current.startCall != null) current.startCall.cancel();
        if (current.heartbeatCall != null) current.heartbeatCall.cancel();
        endRemote(current, reason::complete);
        if (current.media == null) {
            handler.removeCallbacks(reasonExpired);
            finish(current, null, wasActive);
        } else owner.changed();
    }

    private void finish(Session candidate, EndReason reason, boolean wasActive) {
        if (session != candidate) return;
        cancelCameraSignal(candidate);
        session = null;
        if (reason != null && owner.registered(candidate.connectionGeneration, candidate.clientId)) {
            if (reason == EndReason.INACTIVITY && wasActive) {
                endedForInactivity = true;
                error = null;
            } else if (reason == EndReason.RESPONSES_UNAVAILABLE) {
                error = NativeVoiceRuntime.message(RESPONSES_UNAVAILABLE);
            }
        }
        owner.ended();
        readStatus();
    }

    private void endRemote(Session candidate, Consumer<EndReason> result) {
        if (candidate.hasOffer && owner.registered(candidate.connectionGeneration, candidate.clientId)) {
            try {
                owner.request("POST", candidate.path("/end"), new JSONObject(),
                    (status, value, failure) -> result.accept(endReason(status, value)));
                return;
            } catch (RuntimeException ignored) {
                // The server's expiring lease owns cleanup if the app cannot signal End.
            }
        }
        result.accept(null);
    }

    static EndReason endReason(int status, JSONObject value) {
        if (status != 200 || value == null) return null;
        try {
            NativeVoiceJson.keys(value, "reason");
            if (value.isNull("reason")) return null;
            return switch (NativeVoiceJson.string(value, "reason", 32)) {
                case "inactivity" -> EndReason.INACTIVITY;
                case "responses_unavailable" -> EndReason.RESPONSES_UNAVAILABLE;
                default -> null;
            };
        } catch (IllegalArgumentException invalid) { return null; }
    }

    private static EndReason awaitEndReason(CompletableFuture<EndReason> result) {
        try { return result.get(END_REASON_WAIT_MS, TimeUnit.MILLISECONDS); }
        catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
        catch (ExecutionException | TimeoutException unavailable) { /* Fall back to the local closure status. */ }
        result.complete(null);
        return result.getNow(null);
    }

    void observe(boolean enabled, long connectionGeneration) {
        if (observing == enabled && statusGeneration == connectionGeneration) return;
        stopStatusRequest();
        if (statusGeneration != connectionGeneration || !enabled && session == null) {
            availability = "unknown";
            otherCall = null;
            error = null;
            endedForInactivity = false;
        }
        observing = enabled;
        statusGeneration = connectionGeneration;
        readStatus();
    }

    void registrationChanged() {
        if (session != null) {
            if (owner.registered(session.connectionGeneration, session.clientId)) heartbeat(session);
            else if (connecting() || owner.registered(session.connectionGeneration, null)) fail(session, "realtime_call_ended");
            else if (session.camera != null) session.camera.unavailable();
        }
        stopStatusRequest();
        readStatus();
    }

    /** A launcher tap has no ongoing subscription. Never cache this result or restart the status timer. */
    void checkStart(long generation, Consumer<String> result) {
        if (!owner.registered(generation, null)) { result.accept("realtime_registration_required"); return; }
        Call lookup = owner.request("GET", ROOT + "/status", null, (status, value, failure) -> handler.post(() -> {
            if (status == 401) owner.authenticationLost(generation);
            if (!owner.registered(generation, null)) { result.accept("realtime_registration_required"); return; }
            String error = "realtime_call_unavailable";
            if (status == 200 && value != null) {
                try {
                    if (callSummary(value) != null) error = "realtime_call_in_progress";
                    else if (value.optBoolean("available")) error = null;
                } catch (IllegalArgumentException invalid) { /* Keep an invalid status unavailable. */ }
            }
            result.accept(error);
        }));
        handler.postDelayed(lookup::cancel, 5_000);
    }

    private void readStatus() {
        handler.removeCallbacks(statusTimer);
        if (!observing || session != null || statusCall != null) return;
        if (!owner.registered(statusGeneration, null)) {
            otherCall = null;
            availability = "unknown";
            return;
        }
        long ownerGeneration = statusGeneration;
        long requestId = ++statusRequest;
        statusCall = owner.request("GET", ROOT + "/status", null, (status, value, failure) ->
            handler.post(() -> statusResult(ownerGeneration, requestId, status, value)));
    }

    private void statusResult(long ownerGeneration, long requestId, int status, JSONObject value) {
        if (ownerGeneration != statusGeneration || requestId != statusRequest || statusCall == null) return;
        statusCall = null;
        if (!observing || session != null || !owner.registered(ownerGeneration, null)) return;
        if (status == 401) { owner.authenticationLost(ownerGeneration); return; }
        availability = "unknown";
        otherCall = null;
        try {
            if (status == 404) availability = "unavailable";
            else if (status == 200 && value != null) {
                otherCall = callSummary(value);
                availability = value.optBoolean("available") ? "available" : "unavailable";
            }
        } catch (RuntimeException invalidStatus) {
            availability = "unknown";
            otherCall = null;
        }
        owner.changed();
        handler.postDelayed(statusTimer, STATUS_INTERVAL_MS);
    }

    private void stopStatusRequest() {
        statusRequest++;
        handler.removeCallbacks(statusTimer);
        if (statusCall != null) statusCall.cancel();
        statusCall = null;
    }

    static JSONObject callSummary(JSONObject status) {
        NativeVoiceJson.keys(status, "available", "call");
        NativeVoiceJson.bool(status, "available");
        if (!status.has("call")) throw new IllegalArgumentException("invalid_call");
        if (status.isNull("call")) return null;
        JSONObject call = NativeVoiceJson.requiredObject(status, "call");
        NativeVoiceJson.keys(call, "phase", "standby", "deviceName", "ownedByClient");
        NativeVoiceJson.bool(call, "ownedByClient");
        return NativeVoiceJson.object("phase", NativeVoiceProtocol.choice(call, "phase", "connecting", "active", "ending"),
            "standby", NativeVoiceJson.bool(call, "standby"), "deviceName", NativeVoiceJson.string(call, "deviceName", 256));
    }

    record HeartbeatLease(long milliseconds, boolean standby, NativeRealtimeCameraControl.Readiness camera) {}

    static HeartbeatLease heartbeatLease(JSONObject value) {
        NativeVoiceJson.keys(value, "leaseMilliseconds", "standby", "camera");
        boolean standby = NativeVoiceJson.bool(value, "standby");
        NativeRealtimeCameraControl.Readiness camera = value.has("camera") ?
            NativeRealtimeCameraControl.Readiness.parse(NativeVoiceJson.requiredObject(value, "camera")) : null;
        return new HeartbeatLease(leaseMilliseconds(value), standby, camera);
    }

    static long leaseMilliseconds(JSONObject value) {
        return NativeVoiceJson.integer(value, "leaseMilliseconds", 1, 60_000);
    }

    private static String errorCode(JSONObject value) {
        JSONObject details = value == null ? null : value.optJSONObject("error");
        return details == null ? "" : details.optString("code");
    }

    private static boolean isReplyToolConflict(int status, String code) {
        return status == 409 && (code.equals("realtime_reply_tools_unavailable") || code.equals("realtime_reply_runtime_unavailable"));
    }

    private static boolean isResponsesUnavailable(int status, String code) {
        return status == 503 && code.equals(RESPONSES_UNAVAILABLE);
    }

    static String startError(Target target, int status, JSONObject value) {
        String code = errorCode(value);
        if (isResponsesUnavailable(status, code)) return code;
        if (target.thread()) {
            if (isReplyToolConflict(status, code)) return code;
            if (status == 404 || code.equals("invalid_transition")) return "realtime_default_thread_unavailable";
        }
        if (code.equals("conflict")) return "realtime_call_in_progress";
        if (status == 403 || code.equals("client_registration_required")) return "realtime_registration_required";
        return "realtime_start_failed";
    }

    /** A missing failure code means the current lease can retry the heartbeat. */
    static String heartbeatFailure(Target target, int status, JSONObject value) {
        String code = errorCode(value);
        if (isResponsesUnavailable(status, code)) return code;
        if (status == 0 || status >= 500 || status == 409 && code.equals("client_registration_required")) return null;
        return target.thread() && isReplyToolConflict(status, code) ? code : "realtime_call_ended";
    }
}
