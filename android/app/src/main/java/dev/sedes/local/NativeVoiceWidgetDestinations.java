package dev.sedes.local;

import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONObject;

/** One dialog's scoped, in-memory thread choices. All calls and replies run on the UI thread. */
final class NativeVoiceWidgetDestinations {
    record Context(String targetId, String defaultId, String lastViewedId) {}
    record Row(String id, String title, String detail) {}
    enum Status { LOADING, READY, ENTER_QUERY, FAILED, CHANGED }
    record Results(List<Row> rows, Status status, boolean more) {}
    interface Request { void read(String path, JSONObject body, NativeVoiceHttp.Result reply); }

    private final Context context;
    private final Request request;
    private final Consumer<Results> update;
    private final Set<String> anchors = new LinkedHashSet<>();
    private final Map<String, Row> rows = new LinkedHashMap<>();
    private String query, cursor;
    private int generation;
    private boolean loading;

    NativeVoiceWidgetDestinations(Context context, Request request, Consumer<Results> update) {
        this.context = context;
        this.request = request;
        this.update = update;
        for (String id : new String[] {context.targetId(), context.defaultId(), context.lastViewedId()}) {
            if (id == null) continue;
            try { anchors.add(NativeVoiceProtocol.uuid(NativeVoiceJson.object("id", id), "id")); }
            catch (IllegalArgumentException invalid) { /* Never use an invalid ID as a path segment. */ }
        }
    }

    private static boolean eligible(Object state) {
        return "active".equals(state) || "parked".equals(state) || "settled".equals(state);
    }

    /** Also used by the runtime to check the selected ID immediately before changing the target. */
    static Row summary(JSONObject value, String expectedId) {
        if (value == null || expectedId == null || !expectedId.equals(value.opt("id")) ||
                !Boolean.TRUE.equals(value.opt("available")) || !eligible(value.opt("inventoryState"))) return null;
        try {
            String id = NativeVoiceProtocol.uuid(value, "id");
            String title = NativeVoiceProtocol.text(NativeVoiceJson.requiredObject(value, "title"), "text", 4096);
            JSONObject backend = value.optJSONObject("backend");
            JSONObject label = backend == null ? null : backend.optJSONObject("label");
            return new Row(id, NativeVoiceTitle.target(title), NativeVoiceTitle.target(label == null ? null : label.optString("text", null)));
        } catch (IllegalArgumentException invalid) { return null; }
    }

    // Without an anchor, the search route returns hits (possibly several per thread) and no
    // availability flag. A hit is only a candidate. Selection always re-reads its summary.
    private static Row hit(JSONObject item) {
        JSONObject thread = item.optJSONObject("thread");
        if (thread == null || !eligible(thread.opt("lifecycle"))) return null;
        try {
            return new Row(NativeVoiceProtocol.uuid(thread, "id"),
                NativeVoiceTitle.target(NativeVoiceProtocol.text(thread, "title", 512)),
                NativeVoiceTitle.target(thread.optString("projectName", null)));
        } catch (IllegalArgumentException invalid) { return null; }
    }

    void clear() {
        generation++;
        loading = false;
        rows.clear();
        cursor = null;
    }

    void search(String text) {
        clear();
        query = text.trim();
        load();
    }

    /** Load the first page, retry a failed page, or continue after the last successful page. */
    void load() {
        if (loading) return;
        String anchor = anchors.isEmpty() ? null : anchors.iterator().next();
        if (anchor == null && query.isEmpty()) { emit(Status.ENTER_QUERY); return; }
        if (cursor == null) rows.clear();
        int owner = ++generation;
        emit(Status.LOADING);
        NativeVoiceHttp.Result receive = (status, value, failure) -> {
            if (owner != generation) return;
            if ("widget_changed".equals(failure)) { emit(Status.CHANGED); return; }
            if (status == 404 && anchor != null) {
                // A cursor belongs to one source. Restart this query with the next known thread.
                anchors.remove(anchor);
                search(query);
                return;
            }
            if (status == 400) cursor = null;
            if (status != 200 || failure != null || value == null) { emit(Status.FAILED); return; }
            readPage(owner, anchor, value);
        };
        if (anchor == null) {
            JSONObject body = NativeVoiceJson.object("query", query, "pageSize", 30);
            if (cursor != null) NativeVoiceJson.put(body, "cursor", cursor);
            request.read("/api/threads/search", body, receive);
        } else {
            String path = "/api/threads/" + anchor + "/mention-candidates?scope=all";
            if (!query.isEmpty()) path += "&query=" + encode(query);
            if (cursor != null) path += "&cursor=" + encode(cursor);
            request.read(path, null, receive);
        }
    }

    private void readPage(int owner, String anchor, JSONObject value) {
        JSONArray items = value.optJSONArray(anchor == null ? "items" : "threads");
        String next;
        try { next = NativeVoiceJson.nullableString(value, "nextCursor", 2048); }
        catch (IllegalArgumentException invalid) { emit(Status.FAILED); return; }
        if (items == null || items.length() > 30 || (next != null && next.equals(cursor))) { emit(Status.FAILED); return; }
        // The mention route excludes its source. The default may also lie beyond this page.
        Set<String> missing = new LinkedHashSet<>();
        if (cursor == null && anchor != null) {
            missing.add(anchor);
            if (anchors.contains(context.defaultId())) missing.add(context.defaultId());
        }
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            Row row = anchor == null ? hit(item) : summary(item, item.optString("id", null));
            if (row != null) {
                rows.put(row.id(), row);
                missing.remove(row.id());
            }
        }
        cursor = next;
        if (missing.isEmpty()) { emit(Status.READY); return; }
        for (String id : new ArrayList<>(missing)) {
            if (owner != generation) return;
            request.read("/api/threads/" + id + "/summary", null, (status, result, failure) -> {
                if (owner != generation) return;
                if ("widget_changed".equals(failure)) { emit(Status.CHANGED); return; }
                if (status != 404 && (status != 200 || failure != null || result == null)) {
                    // Keep confirmed choices selectable. Retry must reload the missing first-page rows.
                    generation++;
                    cursor = null;
                    emit(Status.FAILED);
                    return;
                }
                Row row = status == 200 ? summary(result, id) : null;
                if (row != null && matches(row)) rows.put(row.id(), row);
                missing.remove(id);
                if (missing.isEmpty()) emit(Status.READY);
            });
        }
    }

    private boolean matches(Row row) {
        String text = ((row.title() == null ? "Untitled thread" : row.title()) + " " +
            (row.detail() == null ? "" : row.detail())).toLowerCase(Locale.ROOT);
        for (String term : query.toLowerCase(Locale.ROOT).split("\\s+")) if (!text.contains(term)) return false;
        return true;
    }

    private void emit(Status status) {
        if (status == Status.CHANGED) clear();
        loading = status == Status.LOADING;
        List<Row> ordered = new ArrayList<>(rows.values());
        // Stable sort keeps the server's activity order for the rest, including across pages.
        ordered.sort(java.util.Comparator.comparingInt(row -> row.id().equals(context.defaultId()) ? 0 :
            row.id().equals(context.targetId()) ? 1 : 2));
        update.accept(new Results(ordered, status, cursor != null));
    }

    private static String encode(String value) {
        try { return URLEncoder.encode(value, "UTF-8"); }
        catch (UnsupportedEncodingException impossible) { throw new AssertionError(impossible); }
    }
}
