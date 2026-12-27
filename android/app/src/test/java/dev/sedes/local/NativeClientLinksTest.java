package dev.sedes.local;

import static dev.sedes.local.NativeClientLinks.Result.*;
import static org.junit.Assert.*;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.Test;

public class NativeClientLinksTest {
    private static final String URL = "https://example.org/item?size=M|L&contact=user@example.org#green";
    private final ArrayDeque<Runnable> ui = new ArrayDeque<>(), owner = new ArrayDeque<>(), timers = new ArrayDeque<>();
    private final NativeClientLinks links = new NativeClientLinks(ui::add, owner::add, (task, delay) -> timers.add(task));
    private final List<NativeClientLinks.Result> results = new ArrayList<>();
    private final List<String> launched = new ArrayList<>();
    private final NativeClientLinks.Host host = url -> { launched.add(url); return OPENED; };

    private JSONObject command(String url) {
        return NativeVoiceJson.object("id", UUID.randomUUID().toString(), "action", "open_url",
            "sourceThreadId", "thread", "sourceTurnId", "turn", "expiresAt", System.currentTimeMillis() + 120000, "url", url);
    }
    private void request() { links.open(command(URL), results::add); }
    private void dispatch() { ui.remove().run(); owner.remove().run(); }

    @Test public void validatesTheWireUrlBeforeScheduling() {
        links.visibility(host, true);
        for (String url : List.of("http://store.example/", "https:store.example/", "https:///shop", "https:///",
                "intent://example.org/", "https://user:secret@store.example/", "https://@store.example/",
                "https://store.example\\@other.example/", "https://example.org:65536/", "https://a\tb/",
                "https://example.org/?q=hello world", "https://%65xample.org/", URL + "x".repeat(2048))) {
            assertThrows(IllegalArgumentException.class, () -> NativeClientLinks.destination(command(url)));
        }
        JSONObject extra = command(URL);
        NativeVoiceJson.put(extra, "clientId", "another");
        links.open(extra, results::add);
        JSONObject expired = command(URL);
        NativeVoiceJson.put(expired, "expiresAt", 0);
        links.open(expired, results::add);
        assertEquals(List.of(INVALID, EXPIRED), results);
        assertTrue(ui.isEmpty());
        assertEquals(URL, NativeClientLinks.destination(command(URL)));
        String max = URL + "x".repeat(2048 - URL.length());
        assertEquals(max, NativeClientLinks.destination(command(max)));
    }

    @Test public void timeoutAndDisconnectRetireOnlyTheUnclaimedLaunch() {
        links.visibility(host, true);
        request(); timers.remove().run();
        request(); links.disconnect();
        request();
        ui.remove().run(); ui.remove().run(); timers.remove().run();
        assertTrue(launched.isEmpty());
        assertEquals(List.of(TIMEOUT), results);
        ui.remove().run(); timers.remove().run();
        assertEquals(List.of(URL), launched);
        assertEquals(List.of(TIMEOUT), results);
        owner.remove().run();
        assertEquals(List.of(TIMEOUT, OPENED), results);
    }

    @Test public void launchWinsEvenIfTimerRunsDuringHandoff() {
        links.visibility(url -> {
            timers.remove().run();
            assertTrue(results.isEmpty());
            return OPENED;
        }, true);
        request(); dispatch();
        assertEquals(List.of(OPENED), results);
    }

    @Test public void focusLossPermanentlyRevokesTheOldWindowAndBlocksDoubleLaunch() {
        request();
        links.visibility(host, true); request();
        links.visibility(host, false); links.visibility(host, true); dispatch();
        request(); dispatch();
        links.visibility(host, true); request(); dispatch();
        assertEquals(List.of(BACKGROUND, BACKGROUND, OPENED, BUSY), results);
        assertEquals(List.of(URL), launched);
        links.visibility(host, false); links.visibility(host, true);
        request(); dispatch();
        assertEquals(List.of(URL, URL), launched);
    }
}
