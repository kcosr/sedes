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
    private boolean backgroundAllowed;
    private final List<String> backgroundLaunches = new ArrayList<>();
    private final NativeClientLinks links = new NativeClientLinks(ui::add, owner::add, (task, delay) -> timers.add(task),
        url -> { backgroundLaunches.add(url); return OPENED; }, () -> backgroundAllowed);
    private final List<NativeClientLinks.Result> results = new ArrayList<>();
    private final List<String> launched = new ArrayList<>();
    private final NativeClientLinks.Host host = url -> { launched.add(url); return OPENED; };

    private JSONObject command(String url) {
        return NativeVoiceJson.object("id", UUID.randomUUID().toString(), "action", "open_url",
            "sourceThreadId", "thread", "sourceTurnId", "turn", "expiresAt", System.currentTimeMillis() + 25_000, "url", url);
    }
    private void request() { request(command(URL)); }
    private void request(JSONObject command) { links.open(command, () -> true, results::add); }
    private void dispatch() { ui.remove().run(); owner.remove().run(); }

    @Test public void backgroundAccessMustBePresentAtAdmissionAndAtDispatch() {
        request();
        assertTrue(ui.isEmpty());
        backgroundAllowed = true;
        request();
        backgroundAllowed = false;
        dispatch();
        assertTrue(backgroundLaunches.isEmpty());
        backgroundAllowed = true;
        request(); dispatch();
        assertEquals(List.of(BACKGROUND, BACKGROUND, OPENED), results);
        assertEquals(List.of(URL), backgroundLaunches);
    }

    @Test public void cannotRetargetAcrossPauseOrResumeOrBypassForegroundFocus() {
        backgroundAllowed = true;
        request();
        links.activityVisibility(host, true);
        links.activityVisibility(host, false);
        dispatch();
        links.activityVisibility(host, true);
        request(); // Resumed but unfocused.
        links.visibility(host, true);
        request();
        links.visibility(host, false);
        links.activityVisibility(host, false);
        dispatch();
        assertEquals(List.of(BACKGROUND, BACKGROUND, BACKGROUND), results);
        assertTrue(launched.isEmpty());
        assertTrue(backgroundLaunches.isEmpty());
    }

    @Test public void timeoutDuringBackgroundPermissionCheckPreventsDispatch() {
        NativeClientLinks slow = new NativeClientLinks(ui::add, owner::add, (task, delay) -> timers.add(task),
            host, () -> {
                if (!timers.isEmpty()) timers.remove().run();
                return true;
            });
        slow.open(command(URL), () -> true, results::add);
        ui.remove().run();
        assertEquals(List.of(TIMEOUT), results);
        assertTrue(launched.isEmpty());
        assertTrue(owner.isEmpty());
    }

    @Test public void backgroundAllowsNewTurnsWithoutRefocusingButSuppressesRepeatHandoffs() {
        backgroundAllowed = true;
        links.activityVisibility(host, true);
        links.visibility(host, true);
        request(); dispatch();
        links.visibility(host, false);
        links.activityVisibility(host, false);
        request(); dispatch(); // The first link sent Sedes to the background.
        JSONObject next = command(URL);
        NativeVoiceJson.put(next, "sourceTurnId", "next");
        request(next); dispatch();
        JSONObject repeat = command(URL + "-other");
        NativeVoiceJson.put(repeat, "sourceTurnId", "next");
        request(repeat); dispatch();
        assertEquals(List.of(OPENED, REPEAT, OPENED, REPEAT), results);
        assertEquals(List.of(URL), launched);
        assertEquals(List.of(URL), backgroundLaunches);
    }

    @Test public void anotherResumedSedesPanelRevokesThePendingLaunchUntilAllPanelsLeave() {
        backgroundAllowed = true;
        Object camera = new Object(), menu = new Object();
        request();
        links.activityVisibility(camera, true);
        links.activityVisibility(menu, true);
        links.activityVisibility(camera, false);
        request();
        assertEquals(List.of(BACKGROUND), results);
        links.activityVisibility(menu, false);
        dispatch();
        assertTrue(backgroundLaunches.isEmpty());
        request(); dispatch();
        assertEquals(List.of(BACKGROUND, BACKGROUND, OPENED), results);
    }

    @Test public void interleavedThreadsCannotRepeatAHandoffAndDisconnectClearsTheHistory() {
        backgroundAllowed = true;
        request(); dispatch();
        JSONObject other = command(URL);
        NativeVoiceJson.put(other, "sourceThreadId", "another-thread");
        request(other); dispatch();
        request(); dispatch();
        links.disconnect();
        request(); dispatch();
        assertEquals(List.of(OPENED, OPENED, REPEAT, OPENED), results);
        assertEquals(List.of(URL, URL, URL), backgroundLaunches);
    }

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
        request(extra);
        JSONObject expired = command(URL);
        NativeVoiceJson.put(expired, "expiresAt", 0);
        request(expired);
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
