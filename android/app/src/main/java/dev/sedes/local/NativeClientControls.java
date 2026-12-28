package dev.sedes.local;

import java.util.concurrent.Executor;
import java.util.function.BiConsumer;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import okhttp3.Call;
import org.json.JSONArray;
import org.json.JSONObject;

/** Live control transport, independent of the foreground voice service. All owner calls run on its handler. */
final class NativeClientControls {
    // A link expires 25 s after issue. This separate cap allows 20 s of idle
    // polling before the link exists, plus 15 s for transport and UI dispatch.
    private static final long MAX_LINK_POLL_AGE_MS = 35_000;
    interface Owner {
        JSONObject clientState();
        JSONObject clientCommand(JSONObject command);
        void openLink(JSONObject command, BooleanSupplier fresh, Consumer<JSONObject> reply);
        void clientRegistered(String clientId, String token);
        void clientDisconnected();
        String clientCsrf();
        void refreshClientSession(Runnable ready, Runnable retry);
        void clientAuthenticationLost();
        void clientReplaced();
    }
    private final NativeVoiceHttp http;
    private final Executor handler;
    private final BiConsumer<Runnable, Long> timer;
    private final LongSupplier elapsed;
    private final Owner owner;
    private long generation;
    private Call call;
    private String origin, credential, resumeToken;
    private boolean replaced;
    NativeClientControls(NativeVoiceHttp http, Executor handler, BiConsumer<Runnable, Long> timer, LongSupplier elapsed, Owner owner) {
        this.http = http; this.handler = handler; this.timer = timer; this.elapsed = elapsed; this.owner = owner;
    }
    void connect(String origin, String credential) {
        disconnect(); this.origin = origin; this.credential = credential;
        register(generation);
    }
    void disconnect() {
        generation++; if (call != null) call.cancel(); call = null;
        resumeToken = null; replaced = false;
        http.clientRegistration(null, null, null); owner.clientDisconnected();
    }
    /** A view reattachment speeds up retry; only an explicit user retry may reclaim another window's client. */
    void reconnect(boolean takeover) {
        if (origin == null || replaced && !takeover) return;
        if (replaced) resumeToken = null;
        replaced = false;
        generation++; if (call != null) call.cancel(); call = null;
        http.clientRegistration(null, null, null); owner.clientDisconnected();
        final long expected = generation;
        owner.refreshClientSession(() -> register(expected), () -> retry(expected, 0));
    }
    private void retry(long expected, int status) {
        if (expected != generation) return;
        http.clientRegistration(null, null, null); owner.clientDisconnected();
        if (status == 401) { owner.clientAuthenticationLost(); return; }
        if (status == 409) { replaced = true; owner.clientReplaced(); return; }
        if (status == 404) resumeToken = null;
        timer.accept(() -> {
            if (expected != generation) return;
            owner.refreshClientSession(() -> register(expected), () -> retry(expected, 0));
        }, 5000L);
    }
    private void register(long expected) {
        if (expected != generation) return;
        JSONObject body = NativeVoiceJson.object("platform", "android", "capabilities",
            NativeVoiceJson.object("navigate", true, "openUrl", true, "voice", true, "voiceSettings", true), "state", owner.clientState());
        if (resumeToken != null) NativeVoiceJson.put(body, "resumeToken", resumeToken);
        call = http.request(origin, credential, owner.clientCsrf(), "POST", "/api/client-registration", body, (status, value, error) -> handler.execute(() -> {
            if (expected != generation) return;
            call = null;
            try {
                if (status != 200 || value == null) throw new IllegalStateException("client_registration_unavailable");
                NativeVoiceJson.keys(value, "clientId", "connectionToken", "resumeToken");
                String id = NativeVoiceJson.string(value, "clientId", 128), token = NativeVoiceJson.string(value, "connectionToken", 128);
                resumeToken = NativeVoiceJson.string(value, "resumeToken", 128);
                http.clientRegistration(origin, credential, token); owner.clientRegistered(id, token);
                poll(expected, new JSONArray());
            } catch (Exception failure) {
                retry(expected, status);
            }
        }));
    }
    private void poll(long expected, JSONArray acknowledgements) {
        if (expected != generation) return;
        // Bound a buffered response independently of wall-clock skew, including device sleep.
        long linkDeadline = elapsed.getAsLong() + MAX_LINK_POLL_AGE_MS;
        call = http.request(origin, credential, owner.clientCsrf(), "POST", "/api/client-controls/poll",
            NativeVoiceJson.object("state", owner.clientState(), "acknowledgements", acknowledgements), (status, value, error) -> handler.execute(() -> {
                if (expected != generation) return;
                call = null;
                if (status != 200 || value == null) {
                    retry(expected, status); return;
                }
                try {
                    NativeVoiceJson.keys(value, "commands");
                    JSONArray commands = value.getJSONArray("commands");
                    if (commands.length() > 64) throw new IllegalArgumentException("invalid_client_commands");
                    execute(expected, commands, new JSONArray(), () -> elapsed.getAsLong() < linkDeadline);
                } catch (Exception failure) {
                    retry(expected, 0); return;
                }
            }));
    }

    /** Keep ordinary batches synchronous. Only the first link can suspend the loop for the UI. */
    private void execute(long expected, JSONArray commands, JSONArray next, BooleanSupplier linkFresh) {
        if (expected != generation) return;
        try {
            while (next.length() < commands.length()) {
                JSONObject command = commands.getJSONObject(next.length());
                String id = NativeVoiceJson.string(command, "id", 128);
                boolean link = "open_url".equals(command.opt("action"));
                if (link && linkFresh != null) {
                    owner.openLink(command, linkFresh, result -> {
                        next.put(NativeVoiceJson.object("id", id, "result", result));
                        execute(expected, commands, next, null);
                    });
                    return;
                }
                // A second link in this poll must never inherit a newly focused Activity.
                JSONObject result = link
                    ? NativeVoiceJson.object("status", "noop", "reason", "link_batch_limit", "state", owner.clientState())
                    : owner.clientCommand(command);
                next.put(NativeVoiceJson.object("id", id, "result", result));
            }
            poll(expected, next);
        } catch (Exception failure) { retry(expected, 0); }
    }
}
