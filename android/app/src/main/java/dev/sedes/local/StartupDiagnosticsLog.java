package dev.sedes.local;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Owned by the diagnostics worker. The active attempt is never restored from disk. */
final class StartupDiagnosticsLog {
    static final int LIMIT = 20;
    enum Kind { create, recreate, restart, resume }
    enum Mark {
        bridgeStart, bridgeReady, activityStarted, resumeStart, resumeEnd, windowFocus,
        probeSent, probeReturned, resumeVisualReady, foregroundSent,
        frameSubmitted, pageStarted, pageCommitVisible, pageLoaded, rendererGone,
        webBootstrap, webResumed, reactCommit, webVisible, webFrames, visualReady
    }

    enum WebEvent {
        probe, nextTask, firstFrame, foreground, visible, frameOne, frameTwo,
        appActive, appVisible, appOnline, reconnectStreams, sessionRefresh, sessionInstall,
        applicationEvent, threadEvent, threadCheckpoint,
        voiceRefresh, voiceConnect, voiceUpdate, appRenderToCommit, threadRenderToCommit,
        longTask, longFrame, styleAndLayout
    }

    private final JSONArray entries;
    private boolean enabled;
    private int active;
    private long started;
    private JSONObject marks;

    StartupDiagnosticsLog(String saved) throws JSONException {
        JSONObject state = new JSONObject(saved);
        enabled = state.optBoolean("enabled", false);
        JSONArray history = state.optJSONArray("entries");
        entries = history == null ? new JSONArray() : history;
        while (entries.length() > LIMIT) entries.remove(0);
    }

    JSONObject snapshot() throws JSONException {
        return new JSONObject().put("enabled", enabled).put("maximumEntries", LIMIT).put("entries", entries);
    }

    boolean enabled() { return enabled; }

    void setEnabled(boolean value) {
        enabled = value;
        if (!value) active = 0;
    }

    void clear() {
        active = 0;
        while (entries.length() > 0) entries.remove(0);
    }

    boolean begin(int id, Kind kind, long wallTime, long elapsed, long processStart, long pausedAt) throws JSONException {
        if (!enabled) return false;
        active = id;
        started = elapsed;
        marks = new JSONObject();
        JSONObject entry = new JSONObject()
            .put("kind", kind.name())
            .put("wallTimeMilliseconds", wallTime)
            .put("processAgeMilliseconds", Math.max(0, elapsed - processStart))
            .put("milestonesMilliseconds", marks);
        if (pausedAt >= 0) entry.put("sincePauseMilliseconds", Math.max(0, elapsed - pausedAt));
        if (entries.length() == LIMIT) entries.remove(0);
        entries.put(entry);
        return true;
    }

    boolean recording(int id) { return enabled && id != 0 && active == id; }

    boolean mark(int id, Mark event, long elapsed) throws JSONException {
        if (!recording(id) || elapsed < started || marks.has(event.name())) return false;
        marks.put(event.name(), elapsed - started);
        return true;
    }

    // Copy only known timing fields. Never persist arbitrary strings, performance
    // entry names, script attribution, or other fields from a bridge payload.
    boolean webWork(int id, JSONObject input) throws JSONException {
        if (!recording(id) || !marks.has(Mark.probeSent.name())) return false;
        JSONArray source = input.getJSONArray("events");
        if (source.length() > 48) return false;
        JSONArray events = new JSONArray();
        for (int i = 0; i < source.length(); i++) {
            JSONObject row = source.getJSONObject(i);
            String name = WebEvent.valueOf(row.getString("name")).name();
            JSONObject event = new JSONObject().put("name", name)
                .put("startMilliseconds", bounded(row, "startMilliseconds", 120000));
            if (row.has("durationMilliseconds"))
                event.put("durationMilliseconds", bounded(row, "durationMilliseconds", 120000));
            if (row.has("count")) event.put("count", bounded(row, "count", 10000));
            events.put(event);
        }
        JSONObject report = new JSONObject().put("events", events);
        for (String field : new String[] {"longTasksSupported", "longFramesSupported", "truncated"}) {
            Object value = input.get(field);
            if (!(value instanceof Boolean)) return false;
            report.put(field, value);
        }
        entries.getJSONObject(entries.length() - 1).put("webWork", report);
        return true;
    }

    private static int bounded(JSONObject row, String field, int max) throws JSONException {
        Object raw = row.get(field);
        if (!(raw instanceof Number number) || number.doubleValue() != number.intValue() ||
                number.intValue() < 0 || number.intValue() > max)
            throw new JSONException("Invalid resume measurement");
        return number.intValue();
    }
}
