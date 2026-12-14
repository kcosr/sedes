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
        frameSubmitted, pageStarted, pageCommitVisible, pageLoaded, rendererGone,
        webBootstrap, webResumed, reactCommit, webVisible, webFrames, visualReady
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
}
