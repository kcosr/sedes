package dev.sedes.local;

import static dev.sedes.local.NativeVoiceJson.object;
import static org.junit.Assert.*;
import dev.sedes.local.NativeVoiceWidgetDestinations.Context;
import dev.sedes.local.NativeVoiceWidgetDestinations.Results;
import dev.sedes.local.NativeVoiceWidgetDestinations.Row;
import dev.sedes.local.NativeVoiceWidgetDestinations.Status;
import java.util.ArrayDeque;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class NativeVoiceWidgetDestinationsTest {
    private static final String CURRENT = "00000000-0000-4000-8000-000000000001";
    private static final String DEFAULT = "00000000-0000-4000-8000-000000000002";
    private static final String RECENT = "00000000-0000-4000-8000-000000000003";
    private static final String OTHER = "00000000-0000-4000-8000-000000000004";
    private static final String FIRST = "/api/threads/" + CURRENT + "/mention-candidates?scope=all";
    private record Pending(String path, JSONObject body, NativeVoiceHttp.Result reply) {
        void ok(JSONObject value) { reply.done(200, value, null); }
        void missing() { reply.done(404, null, null); }
    }
    private final ArrayDeque<Pending> pending = new ArrayDeque<>();
    private Results results;

    private NativeVoiceWidgetDestinations picker(Context context) {
        return new NativeVoiceWidgetDestinations(context,
            (path, body, reply) -> pending.add(new Pending(path, body, reply)), update -> results = update);
    }
    private Pending get(String path) {
        Pending next = pending.remove();
        assertEquals(path, next.path());
        assertNull(next.body());
        return next;
    }
    private static JSONObject thread(String id, String title) {
        return object("id", id, "title", object("text", title), "inventoryState", "active", "available", true,
            "backend", object("label", object("text", "Codex")));
    }
    private static JSONObject hit(String id, String lifecycle) {
        return object("thread", object("id", id, "title", "Plans", "projectName", "Sedes", "lifecycle", lifecycle));
    }
    private List<String> ids() { return results.rows().stream().map(Row::id).toList(); }

    @Test public void selectionRequiresAnExactAvailableThreadAndProjectsOnlyBoundedMetadata() {
        JSONObject row = thread(DEFAULT, "  " + "x".repeat(511) + "😀 ");
        for (String lifecycle : new String[] { "active", "parked", "settled" }) {
            NativeVoiceJson.put(row, "inventoryState", lifecycle);
            assertEquals(new Row(DEFAULT, "x".repeat(511), "Codex"), NativeVoiceWidgetDestinations.summary(row, DEFAULT));
        }
        assertNull(NativeVoiceWidgetDestinations.summary(null, DEFAULT));
        assertNull(NativeVoiceWidgetDestinations.summary(row, null));
        assertNull(NativeVoiceWidgetDestinations.summary(row, CURRENT));
        assertNull(NativeVoiceWidgetDestinations.summary(thread("../thread", "title"), "../thread"));
        assertNull(NativeVoiceWidgetDestinations.summary(thread(CURRENT, "  "), CURRENT).title());
        for (Object state : new Object[] { "archived", "snoozed", "deleted", null }) {
            NativeVoiceJson.put(row, "inventoryState", state);
            assertNull(NativeVoiceWidgetDestinations.summary(row, DEFAULT));
        }
        row = thread(DEFAULT, "ok");
        for (Object available : new Object[] { "true", 1, false, null }) {
            NativeVoiceJson.put(row, "available", available);
            assertNull(NativeVoiceWidgetDestinations.summary(row, DEFAULT));
        }
        row = thread(DEFAULT, "ok");
        for (Object title : new Object[] { "plain", object("text", 4), object("text", "x".repeat(4097)), null }) {
            NativeVoiceJson.put(row, "title", title);
            assertNull(NativeVoiceWidgetDestinations.summary(row, DEFAULT));
        }
    }

    @Test public void missingSourceAndDefaultAreMergedOnceAheadOfActivityOrderedPages() {
        NativeVoiceWidgetDestinations list = picker(new Context(CURRENT, DEFAULT, RECENT));
        list.search("");
        JSONObject hidden = thread(OTHER, "Not available");
        NativeVoiceJson.put(hidden, "available", false);
        get(FIRST).ok(object("threads", new JSONArray().put(thread(RECENT, "Third")).put(hidden), "nextCursor", "n+/="));
        Pending current = get("/api/threads/" + CURRENT + "/summary");
        get("/api/threads/" + DEFAULT + "/summary").ok(thread(DEFAULT, "First"));
        assertEquals(Status.LOADING, results.status());
        current.ok(thread(CURRENT, "Second"));
        assertEquals(List.of(DEFAULT, CURRENT, RECENT), ids());
        assertTrue(results.more());
        list.load();
        list.load();
        get(FIRST + "&cursor=n%2B%2F%3D").ok(object("threads", new JSONArray()
            .put(thread(RECENT, "Updated")).put(thread(DEFAULT, "First")).put(thread(OTHER, "Fourth"))));
        assertEquals(List.of(DEFAULT, CURRENT, RECENT, OTHER), ids());
        assertEquals("Updated", results.rows().get(2).title());
        assertFalse(results.more());
        assertTrue(pending.isEmpty());
    }

    @Test public void staleSourcesRestartTheQueryWithTheNextAnchorDroppingBoundCursors() {
        NativeVoiceWidgetDestinations list = picker(new Context(CURRENT, DEFAULT, RECENT));
        list.search(" red & blue ");
        String suffix = "/mention-candidates?scope=all&query=red+%26+blue";
        get("/api/threads/" + CURRENT + suffix).missing();
        get("/api/threads/" + DEFAULT + suffix).ok(object("threads", new JSONArray(), "nextCursor", "first"));
        get("/api/threads/" + DEFAULT + "/summary").ok(thread(DEFAULT, "Blue & RED"));
        assertEquals(List.of(DEFAULT), ids());
        list.load();
        get("/api/threads/" + DEFAULT + suffix + "&cursor=first").missing();
        get("/api/threads/" + RECENT + suffix).ok(object("threads", new JSONArray()));
        get("/api/threads/" + RECENT + "/summary").ok(thread(RECENT, "other"));
        assertEquals(Status.READY, results.status());
        assertTrue(ids().isEmpty());
        assertTrue(pending.isEmpty());
    }

    @Test public void noUsableSourcePromptsForTextThenSearchesAndDeduplicatesEligibleHits() {
        NativeVoiceWidgetDestinations list = picker(new Context(null, DEFAULT, DEFAULT));
        list.search("");
        get("/api/threads/" + DEFAULT + "/mention-candidates?scope=all").missing();
        assertEquals(Status.ENTER_QUERY, results.status());
        assertTrue(pending.isEmpty());
        list.search(" Plans ");
        Pending first = pending.remove();
        assertEquals("/api/threads/search", first.path());
        assertEquals("Plans", first.body().optString("query"));
        assertFalse(first.body().has("cursor"));
        first.ok(object("items", new JSONArray().put(hit(OTHER, "snoozed")).put(hit(CURRENT, "archived"))
            .put(hit(RECENT, "active")).put(hit(RECENT, "active")), "nextCursor", "page2"));
        assertEquals(List.of(RECENT), ids());
        list.load();
        Pending second = pending.remove();
        assertEquals("page2", second.body().optString("cursor"));
        second.ok(object("items", new JSONArray().put(hit(RECENT, "active")).put(hit(OTHER, "parked"))));
        assertEquals(List.of(RECENT, OTHER), ids());
        assertEquals("Sedes", results.rows().get(0).detail());
        assertFalse(results.more());
    }

    @Test public void aNewSearchOrDismissalInvalidatesEveryOutstandingPageAndSummary() {
        NativeVoiceWidgetDestinations list = picker(new Context(CURRENT, CURRENT, null));
        list.search("");
        get(FIRST).ok(object("threads", new JSONArray()));
        Pending late = get("/api/threads/" + CURRENT + "/summary");
        list.search("new");
        get(FIRST + "&query=new").ok(object("threads", new JSONArray().put(thread(RECENT, "new"))));
        get("/api/threads/" + CURRENT + "/summary").ok(thread(OTHER, "new"));
        late.ok(thread(CURRENT, "previous"));
        assertEquals(List.of(RECENT), ids());
        list.search("late");
        list.clear();
        Results before = results;
        get(FIRST + "&query=late").ok(object("threads", new JSONArray().put(thread(OTHER, "late"))));
        assertSame(before, results);
        assertTrue(pending.isEmpty());
    }

    @Test public void failuresCanBeRetriedAndConnectionChangesInvalidateDisplayedRows() {
        NativeVoiceWidgetDestinations list = picker(new Context(null, null, null));
        list.search("plans");
        pending.remove().reply().done(0, null, "network_unavailable");
        assertEquals(Status.FAILED, results.status());
        list.load();
        pending.remove().ok(object("items", new JSONArray().put(hit(RECENT, "settled")), "nextCursor", "next"));
        assertEquals(List.of(RECENT), ids());
        list.load();
        pending.remove().reply().done(0, null, "widget_changed");
        assertEquals(Status.CHANGED, results.status());
        assertTrue(ids().isEmpty());
        assertFalse(results.more());
    }

    @Test public void unconfirmedPinnedRowsRetryFromTheFirstPageWithoutDroppingOtherChoices() {
        NativeVoiceWidgetDestinations list = picker(new Context(CURRENT, DEFAULT, null));
        list.search("");
        get(FIRST).ok(object("threads", new JSONArray().put(thread(RECENT, "Recent")), "nextCursor", "next"));
        get("/api/threads/" + CURRENT + "/summary").reply().done(0, null, "network_unavailable");
        get("/api/threads/" + DEFAULT + "/summary").ok(thread(DEFAULT, "Late default"));
        assertEquals(Status.FAILED, results.status());
        assertEquals(List.of(RECENT), ids());
        list.load();
        get(FIRST).ok(object("threads", new JSONArray().put(thread(DEFAULT, "New default"))));
        get("/api/threads/" + CURRENT + "/summary").ok(thread(CURRENT, "Current"));
        assertEquals(Status.READY, results.status());
        assertEquals(List.of(DEFAULT, CURRENT), ids());
    }
}
