package dev.sedes.local;

import static dev.sedes.local.NativeVoiceJson.object;
import static org.junit.Assert.*;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/** Drive real registration, polling and link dispatch using deterministic owner and UI queues. */
public class NativeClientControlsTest implements NativeClientControls.Owner, NativeVoiceHttp.TestTransport {
    private static final String LINK = "open_url", GET = "settings.get", URL = "https://store.example/item?size=L|M";
    private final ArrayDeque<Runnable> owner = new ArrayDeque<>(), ui = new ArrayDeque<>(), timers = new ArrayDeque<>();
    private long elapsed;
    private final NativeClientControls controls = new NativeClientControls(new NativeVoiceHttp(), owner::add,
        (task, delay) -> fail("Unexpected registration retry"), () -> elapsed, this);
    private final List<String> opened = new ArrayList<>();
    private final NativeClientLinks links = new NativeClientLinks(ui::add, owner::add, (task, delay) -> timers.add(task),
        url -> { opened.add(url); return NativeClientLinks.Result.OPENED; }, () -> true);
    private final NativeClientLinks.Host host = url -> { opened.add(url); return NativeClientLinks.Result.OPENED; };
    private NativeVoiceHttp.Result poll;
    private JSONArray acknowledgements;
    private int reads;

    @Before public void connect() {
        NativeVoiceHttp.setTestTransport(this);
        controls.connect("https://service.example", null);
        owner.remove().run();
        links.activityVisibility(host, true);
        links.visibility(host, true);
    }
    @After public void finish() {
        NativeVoiceHttp.setTestTransport(null);
        controls.disconnect();
    }

    @Test public void onlyTheFirstLinkCanSuspendABatchAndItCannotSurviveRefocus() {
        send(GET, GET);
        expect("applied", "applied");
        send(GET, LINK, GET, LINK, GET);
        assertNull(poll);
        assertEquals(3, reads);
        links.visibility(host, false);
        links.visibility(host, true);
        ui.remove().run();
        owner.remove().run();
        expect("applied", "client_in_background", "applied", "link_batch_limit", "applied");
        assertTrue(opened.isEmpty());
        assertTrue(ui.isEmpty());
    }

    @Test public void timeoutRetiresTheBatchAndAFreshPollCanLaunch() {
        send(LINK, LINK);
        timers.remove().run();
        expect("link_launch_timeout", "link_batch_limit");
        send(LINK, LINK, GET);
        ui.remove().run();
        assertTrue(opened.isEmpty());
        ui.remove().run();
        owner.remove().run();
        expect("handed_to_android", "link_batch_limit", "applied");
        assertEquals(List.of(URL), opened);
    }

    @Test public void backgroundHandoffAcknowledgesOnceAndContinuesPolling() {
        links.activityVisibility(host, false);
        send(LINK, GET, LINK);
        assertNull(poll);
        ui.remove().run();
        owner.remove().run();
        expect("handed_to_android", "applied", "link_batch_limit");
        send(LINK);
        ui.remove().run();
        owner.remove().run();
        expect("link_already_opened_for_turn");
        assertEquals(List.of(URL), opened);
    }

    @Test public void frozenPollAndLateUiDispatchExpireDespiteAnUnexpiredWallClockDeadline() {
        links.activityVisibility(host, false);
        elapsed = 35_000;
        send(GET, LINK, LINK);
        expect("applied", "expired", "link_batch_limit");
        assertTrue(ui.isEmpty());
        elapsed += 34_999;
        send(LINK);
        elapsed++;
        ui.remove().run();
        owner.remove().run();
        expect("expired");
        assertTrue(opened.isEmpty());
        elapsed += 27_000; // A fresh command after 20 s of idle polling and 7 s in transit.
        send(LINK);
        ui.remove().run();
        owner.remove().run();
        expect("handed_to_android");
        assertEquals(List.of(URL), opened);
    }

    @Test public void reconnectDropsTheOldBatchButRemembersTheHandoffWhenItsAckWasLost() {
        links.activityVisibility(host, false);
        send(LINK, GET);
        ui.remove().run();
        controls.reconnect(true);
        owner.remove().run(); // The old acknowledgement cannot run GET or start another poll.
        assertNull(poll);
        assertEquals(0, reads);
        owner.remove().run();
        expect();
        send(LINK);
        ui.remove().run();
        owner.remove().run();
        expect("link_already_opened_for_turn");
        assertEquals(List.of(URL), opened);
    }

    private void send(String... actions) {
        JSONArray commands = new JSONArray();
        for (String action : actions) {
            JSONObject command = object("id", "id" + commands.length(), "action", action,
                "sourceThreadId", "thread", "sourceTurnId", "turn", "expiresAt", System.currentTimeMillis() + (LINK.equals(action) ? 25_000 : 120_000));
            if (LINK.equals(action)) NativeVoiceJson.put(command, "url", URL);
            commands.put(command);
        }
        poll.done(200, object("commands", commands), null);
        poll = null; acknowledgements = null;
        owner.remove().run();
    }
    private void expect(String... results) {
        assertNotNull(poll);
        assertEquals(results.length, acknowledgements.length());
        for (int i = 0; i < results.length; i++) {
            JSONObject ack = acknowledgements.optJSONObject(i);
            assertEquals("id" + i, ack.optString("id"));
            JSONObject result = ack.optJSONObject("result");
            assertEquals(results[i], result.optString("reason", result.optString("status")));
        }
        assertTrue(owner.isEmpty());
    }

    public boolean before(String method, String path, JSONObject body, NativeVoiceHttp.Result result) {
        if (path.equals("/api/client-registration")) {
            assertTrue(body.optJSONObject("capabilities").optBoolean("openUrl"));
            result.done(200, object("clientId", "device", "connectionToken", "connection", "resumeToken", "resume"), null);
        } else {
            assertEquals("/api/client-controls/poll", path);
            assertNull(poll);
            acknowledgements = body.optJSONArray("acknowledgements");
            poll = result;
        }
        return true;
    }
    public boolean after(String method, String path, JSONObject body, int status, JSONObject response, NativeVoiceHttp.Result result) {
        throw new AssertionError("Unexpected network response");
    }
    public JSONObject clientState() { return object(); }
    public JSONObject clientCommand(JSONObject command) {
        assertEquals(GET, command.optString("action"));
        reads++;
        return object("status", "applied", "state", clientState());
    }
    public void openLink(JSONObject command, BooleanSupplier fresh, Consumer<JSONObject> reply) {
        links.open(command, fresh, result -> reply.accept(object("status", result.status, "reason", result.reason, "state", clientState())));
    }
    public void clientRegistered(String id, String token) {}
    public void clientDisconnected() { links.cancelPending(); }
    public String clientCsrf() { return null; }
    public void refreshClientSession(Runnable ready, Runnable retry) { ready.run(); }
    public void clientAuthenticationLost() { fail(); }
    public void clientReplaced() { fail(); }
}
