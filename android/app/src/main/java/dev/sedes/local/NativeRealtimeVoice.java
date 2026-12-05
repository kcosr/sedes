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

    interface Owner {
        boolean registered(long connectionGeneration, String clientId);
        Call request(String method, String path, JSONObject body, NativeVoiceHttp.Result result);
        void changed();
        void ended();
        void authenticationLost(long connectionGeneration);
    }

    private final Context context;
    private final Handler handler;
    private final Owner owner;
    private Session session;
    private long generation, statusGeneration, statusRequest;
    private boolean observing;
    private boolean endedForInactivity;
    private Call statusCall;
    private String availability = "unknown", error;
    private JSONObject otherCall;
    private final Runnable statusTimer = this::readStatus;

    private final class Session {
        final long connectionGeneration;
        final String clientId, threadId, threadTitle;
        final int cueGain;
        final String id = UUID.randomUUID().toString();
        final Runnable setupTimeout = () -> fail(this, "realtime_start_timeout");
        final Runnable leaseTimer = () -> checkLease(this);
        final Runnable heartbeatTimer = () -> heartbeat(this);
        boolean hasOffer, mediaConnected, standby, muted;
        long leaseDeadline;
        String phase = "connecting";
        Call startCall, heartbeatCall;
        NativeRealtimeMedia media;

        Session(long connectionGeneration, String clientId, String threadId, String threadTitle, int cueGain) {
            this.connectionGeneration = connectionGeneration;
            this.clientId = clientId;
            this.threadId = threadId;
            this.threadTitle = threadTitle;
            this.cueGain = cueGain;
        }
        String path(String suffix) { return ROOT + "/calls/" + id + suffix; }
    }

    NativeRealtimeVoice(Context context, Handler handler, Owner owner) {
        this.context = context;
        this.handler = handler;
        this.owner = owner;
    }

    JSONObject state() {
        Session current = session;
        return NativeVoiceJson.object("availability", availability, "phase", current == null ? "idle" : current.phase,
            "generation", generation, "muted", current != null && current.muted,
            "standby", current != null && current.phase.equals("active") && current.standby,
            "threadId", current == null ? null : current.threadId, "threadTitle", current == null ? null : current.threadTitle,
            "otherCall", otherCall, "error", error, "endedForInactivity", endedForInactivity);
    }

    boolean running() { return session != null; }
    boolean connecting() { return session != null && session.phase.equals("connecting"); }
    boolean starting() { return connecting() && session.media == null; }
    boolean active() { return session != null && session.phase.equals("active"); }

    void prepare(long connectionGeneration, String clientId, String threadId, String threadTitle, int cueGain) {
        if (session != null || otherCall != null) throw new IllegalStateException("realtime_call_in_progress");
        if (!owner.registered(connectionGeneration, clientId)) throw new IllegalStateException("realtime_registration_required");
        if (availability.equals("unavailable")) throw new IllegalStateException("realtime_call_unavailable");
        session = new Session(connectionGeneration, clientId, threadId, threadTitle, cueGain);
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
        current.media = new NativeRealtimeMedia(context, current.cueGain, new NativeRealtimeMedia.Listener() {
            @Override public void offered(String offerSdp) { handler.post(() -> offer(current, offerSdp)); }
            @Override public void connected() { handler.post(() -> connectedPeer(current)); }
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
            candidate.startCall = owner.request("POST", ROOT + "/calls", NativeVoiceJson.object(
                "callId", candidate.id, "threadId", candidate.threadId, "offerSdp", offerSdp),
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
            fail(candidate, startError(status, value));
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
        if (status == 0 || status >= 500 || status == 409 && "client_registration_required".equals(errorCode(value))) {
            handler.postDelayed(candidate.heartbeatTimer, 750);
            return;
        }
        if (status != 200 || value == null) { fail(candidate, heartbeatError(status, value)); return; }
        try {
            HeartbeatLease lease = heartbeatLease(value);
            long deadline = requestedAt + lease.milliseconds();
            if (now >= deadline) { fail(candidate, "realtime_lease_expired"); return; }
            startLease(candidate, deadline);
            boolean standbyChanged = candidate.standby != lease.standby();
            candidate.standby = lease.standby();
            if (mediaConnected && candidate.phase.equals("connecting")) {
                handler.removeCallbacks(candidate.setupTimeout);
                candidate.phase = "active";
                candidate.media.authorize(candidate.muted);
                owner.changed();
            } else if (standbyChanged && candidate.phase.equals("active")) owner.changed();
            if (!mediaConnected && candidate.mediaConnected) heartbeat(candidate);
            else handler.postDelayed(candidate.heartbeatTimer, Math.min(3000, Math.max(1, (deadline - now) / 3)));
        } catch (RuntimeException failure) {
            fail(candidate, "realtime_lease_expired");
        }
    }

    private void startLease(Session candidate, long deadline) {
        candidate.leaseDeadline = deadline;
        handler.removeCallbacks(candidate.leaseTimer);
        checkLease(candidate);
    }

    void checkLease() { if (session != null) checkLease(session); }
    private void checkLease(Session candidate) {
        if (!current(candidate) || candidate.leaseDeadline == 0) return;
        handler.removeCallbacks(candidate.leaseTimer);
        long remaining = candidate.leaseDeadline - SystemClock.elapsedRealtime();
        if (remaining <= 0) fail(candidate, "realtime_lease_expired");
        else handler.postDelayed(candidate.leaseTimer, remaining);
    }

    void mute(long expectedGeneration, boolean muted) {
        Session current = requireGeneration(expectedGeneration);
        if (!current.phase.equals("active")) throw new IllegalStateException("realtime_call_not_active");
        checkLease(current);
        if (!current(current)) return;
        current.muted = muted;
        current.media.mute(muted);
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

    static boolean canConfirmInactivity(String phase, String code) {
        return phase.equals("active") && ("realtime_call_ended".equals(code) ||
            "realtime_media_disconnected".equals(code) || "realtime_lease_expired".equals(code));
    }

    void stop(String code) {
        Session current = session;
        if (current == null || current.phase.equals("ending")) return;
        boolean hangup = normalHangup(current.phase, code);
        CompletableFuture<Boolean> inactivity = new CompletableFuture<>();
        Runnable inactivityExpired = () -> inactivity.complete(false);
        if (canConfirmInactivity(current.phase, code)) handler.postDelayed(inactivityExpired, END_REASON_WAIT_MS);
        else inactivityExpired.run();
        current.phase = "ending";
        if (code != null) error = NativeVoiceRuntime.message(code);
        handler.removeCallbacks(current.setupTimeout);
        handler.removeCallbacks(current.leaseTimer);
        handler.removeCallbacks(current.heartbeatTimer);
        if (current.media != null) {
            current.media.close(() -> hangup || awaitInactivity(inactivity),
                () -> inactivity.thenAccept(inactive -> handler.post(() -> {
                    handler.removeCallbacks(inactivityExpired);
                    finish(current, inactive);
                })));
        }
        if (current.startCall != null) current.startCall.cancel();
        if (current.heartbeatCall != null) current.heartbeatCall.cancel();
        endRemote(current, inactivity::complete);
        if (current.media == null) finish(current, false);
        else owner.changed();
    }

    private void finish(Session candidate, boolean inactive) {
        if (session != candidate) return;
        session = null;
        if (inactive && owner.registered(candidate.connectionGeneration, candidate.clientId)) {
            endedForInactivity = true;
            error = null;
        }
        owner.ended();
        readStatus();
    }

    private void endRemote(Session candidate, Consumer<Boolean> result) {
        if (candidate.hasOffer && owner.registered(candidate.connectionGeneration, candidate.clientId)) {
            try {
                owner.request("POST", candidate.path("/end"), new JSONObject(),
                    (status, value, failure) -> result.accept(inactivityEnd(status, value)));
                return;
            } catch (RuntimeException ignored) {
                // The server's expiring lease owns cleanup if the app cannot signal End.
            }
        }
        result.accept(false);
    }

    static boolean inactivityEnd(int status, JSONObject value) {
        if (status != 200 || value == null) return false;
        try {
            NativeVoiceJson.keys(value, "endedForInactivity");
            return NativeVoiceJson.bool(value, "endedForInactivity");
        } catch (IllegalArgumentException invalid) { return false; }
    }

    private static boolean awaitInactivity(CompletableFuture<Boolean> result) {
        try { return result.get(END_REASON_WAIT_MS, TimeUnit.MILLISECONDS); }
        catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
        catch (ExecutionException | TimeoutException unavailable) { /* Fall back to the local closure status. */ }
        result.complete(false);
        return result.getNow(false);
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
        }
        stopStatusRequest();
        readStatus();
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

    record HeartbeatLease(long milliseconds, boolean standby) {}

    static HeartbeatLease heartbeatLease(JSONObject value) {
        NativeVoiceJson.keys(value, "leaseMilliseconds", "standby");
        return new HeartbeatLease(leaseMilliseconds(value), NativeVoiceJson.bool(value, "standby"));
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

    static String startError(int status, JSONObject value) {
        String code = errorCode(value);
        if (isReplyToolConflict(status, code)) return code;
        if (status == 404 || code.equals("invalid_transition")) return "realtime_default_thread_unavailable";
        if (code.equals("conflict")) return "realtime_call_in_progress";
        if (status == 403 || code.equals("client_registration_required")) return "realtime_registration_required";
        return "realtime_start_failed";
    }

    static String heartbeatError(int status, JSONObject value) {
        String code = errorCode(value);
        return isReplyToolConflict(status, code) ? code : "realtime_call_ended";
    }
}
