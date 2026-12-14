package dev.sedes.local;

import static dev.sedes.local.StartupDiagnosticsLog.Kind;
import static dev.sedes.local.StartupDiagnosticsLog.Mark;
import static org.junit.Assert.*;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class StartupDiagnosticsLogTest {
    @Test public void optInAndPartialLaunchSurviveProcessLoss() throws Exception {
        StartupDiagnosticsLog log = new StartupDiagnosticsLog("{}");
        assertFalse(log.enabled());
        assertFalse(log.begin(1, Kind.create, 1000, 100, 25, -1));
        assertFalse(log.mark(1, Mark.bridgeReady, 112));
        log.setEnabled(true);
        assertFalse(log.mark(1, Mark.windowFocus, 120));
        log.begin(2, Kind.recreate, 2000, 200, 150, -1);
        log.mark(2, Mark.bridgeStart, 206);

        StartupDiagnosticsLog restored = new StartupDiagnosticsLog(log.snapshot().toString());
        assertTrue(restored.enabled());
        assertFalse(restored.mark(2, Mark.webFrames, 240));
        restored.begin(1, Kind.create, 3000, 400, 353, -1);
        JSONArray entries = restored.snapshot().getJSONArray("entries");
        assertEquals(2, entries.length());
        JSONObject first = entries.getJSONObject(0);
        assertEquals("recreate", first.getString("kind"));
        assertEquals(2000, first.getLong("wallTimeMilliseconds"));
        assertEquals(50, first.getLong("processAgeMilliseconds"));
        assertFalse(first.has("sincePauseMilliseconds"));
        assertEquals(6, first.getJSONObject("milestonesMilliseconds").getLong("bridgeStart"));
        assertEquals(1, first.getJSONObject("milestonesMilliseconds").length());
    }

    @Test public void resumeKeepsFirstObservationsAndFencesLateFramesAndClears() throws Exception {
        StartupDiagnosticsLog log = new StartupDiagnosticsLog("{}");
        log.setEnabled(true);
        log.begin(1, Kind.create, 5000, 100, 0, -1);
        log.begin(2, Kind.restart, 4000, 2000, 0, 240);
        assertFalse(log.mark(1, Mark.visualReady, 2001));
        assertFalse(log.mark(2, Mark.frameSubmitted, 1999));
        assertTrue(log.mark(2, Mark.frameSubmitted, 2015));
        assertFalse(log.mark(2, Mark.frameSubmitted, 2110));
        assertTrue(log.mark(2, Mark.webResumed, 7000));
        JSONObject second = log.snapshot().getJSONArray("entries").getJSONObject(1);
        assertEquals(1760, second.getLong("sincePauseMilliseconds"));
        JSONObject marks = second.getJSONObject("milestonesMilliseconds");
        assertEquals(15, marks.getLong("frameSubmitted"));
        assertEquals(5000, marks.getLong("webResumed"));
        assertEquals(2, marks.length());
        log.clear();
        assertTrue(log.enabled());
        assertFalse(log.mark(2, Mark.webFrames, 7001));
        assertEquals(0, log.snapshot().getJSONArray("entries").length());
    }

    @Test public void stopsWithoutDeletingAndRetainsOnlyTheNewestTwenty() throws Exception {
        StartupDiagnosticsLog log = new StartupDiagnosticsLog("{}");
        log.setEnabled(true);
        for (int i = 1; i <= 25; i++) log.begin(i, Kind.resume, i, i, 0, i - 1);
        log.setEnabled(false);
        assertFalse(log.mark(25, Mark.webVisible, 30));
        assertFalse(log.begin(26, Kind.restart, 26, 26, 0, 25));
        StartupDiagnosticsLog restored = new StartupDiagnosticsLog(log.snapshot().toString());
        assertFalse(restored.enabled());
        assertEquals(20, restored.snapshot().getInt("maximumEntries"));
        JSONArray entries = restored.snapshot().getJSONArray("entries");
        assertEquals(20, entries.length());
        assertEquals(6, entries.getJSONObject(0).getLong("wallTimeMilliseconds"));
        assertEquals(25, entries.getJSONObject(19).getLong("wallTimeMilliseconds"));
        log.setEnabled(true);
        assertFalse(log.mark(25, Mark.webVisible, 31));
    }
}
