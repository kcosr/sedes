package dev.sedes.local;

import static org.junit.Assert.*;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.view.KeyEvent;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class NativeVoiceDiagnosticsTest {
    private static final String SOURCE = "0123456789abcdef".repeat(4);
    private void record(NativeVoiceDiagnostics log, String source, String kind, String reason) {
        log.record(NativeVoiceDiagnostics.Event.RECEIVED, source, kind, 2, 4, 3, 1, 32, -1, reason);
    }
    @Test public void optInRetainsBoundedCopiesAfterDisableUntilExplicitClear() throws Exception {
        AtomicLong elapsed = new AtomicLong(10);
        NativeVoiceDiagnostics log = new NativeVoiceDiagnostics(() -> 123456, elapsed::getAndIncrement);
        record(log, SOURCE, "turn.completed", null);
        assertEquals(0, log.read().getJSONArray("entries").length());
        assertEquals(10, elapsed.get());
        log.enabled(true);
        for (int i = 0; i < NativeVoiceDiagnostics.MAX_ENTRIES + 3; i++) record(log, SOURCE, "turn.completed", null);
        JSONObject read = log.read();
        JSONArray entries = read.getJSONArray("entries");
        assertEquals(NativeVoiceDiagnostics.MAX_ENTRIES, entries.length());
        assertEquals(4, entries.getJSONObject(0).getLong("sequence"));
        assertEquals(13, entries.getJSONObject(0).getLong("elapsedMilliseconds"));
        entries.getJSONObject(0).put("sourceEventId", "changed");
        assertEquals(SOURCE, log.read().getJSONArray("entries").getJSONObject(0).getString("sourceEventId"));
        log.enabled(false);
        record(log, SOURCE, "turn.failed", null);
        assertFalse(log.read().getBoolean("enabled"));
        assertEquals(NativeVoiceDiagnostics.MAX_ENTRIES, log.read().getJSONArray("entries").length());
        log.clear();
        assertEquals(0, log.read().getJSONArray("entries").length());
    }
    @Test public void exportsOnlyOpaqueSourceHashesAndKnownKindsAndReasons() throws Exception {
        NativeVoiceDiagnostics log = new NativeVoiceDiagnostics(() -> 123456, () -> 10);
        log.enabled(true);
        record(log, SOURCE, "turn.completed", "overflow");
        JSONObject safe = log.read().getJSONArray("entries").getJSONObject(0);
        assertEquals(SOURCE, safe.getString("sourceEventId"));
        assertEquals("overflow", safe.getString("reason"));
        assertEquals(2, safe.getLong("connectionGeneration"));
        assertEquals(4, safe.getLong("streamGeneration"));
        assertEquals(3, safe.getLong("policyGeneration"));
        record(log, "private thread id or bearer secret", "private speech", "private exception");
        JSONObject unsafe = log.read().getJSONArray("entries").getJSONObject(1);
        assertFalse(unsafe.has("sourceEventId")); assertFalse(unsafe.has("eventKind"));
        assertEquals("other", unsafe.getString("reason"));
        assertFalse(log.read().toString().contains("private"));
        record(log, "a".repeat(65), "turn.completed", null);
        assertFalse(log.read().getJSONArray("entries").getJSONObject(2).has("sourceEventId"));
    }
    @Test public void controlAndAudioSignalsUseOnlyBoundedMetadataAndTheSharedTimeline() throws Exception {
        AtomicLong elapsed = new AtomicLong(1);
        NativeVoiceDiagnostics log = new NativeVoiceDiagnostics(() -> 50, elapsed::getAndIncrement);
        assertTrue(NativeVoiceRuntimeService.directHeadsetPress(log, KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.ACTION_DOWN, false));
        assertEquals(1, elapsed.get());
        log.enabled(true);
        log.playbackControls(true, false, true, false);
        log.route(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioManager.MODE_IN_COMMUNICATION, true, false);
        log.monitor(NativeVoiceDiagnostics.Monitor.ARMED);
        assertTrue(NativeVoiceRuntimeService.directHeadsetPress(log, KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.ACTION_DOWN, false));
        assertFalse(NativeVoiceRuntimeService.directHeadsetPress(log, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.ACTION_UP, true));
        log.transport(NativeVoiceDiagnostics.Transport.PAUSE);
        log.headset(NativeVoiceDiagnostics.Headset.STALE_RECORDING);
        log.focus(NativeVoiceFocus.DUCKED, false);
        assertFalse(NativeVoiceRuntimeService.directHeadsetPress(log, 999999, 999999, false));
        log.route(999999, 999999, false, true);
        record(log, SOURCE, "turn.completed", "skipped");
        log.enabled(false);
        log.headset(NativeVoiceDiagnostics.Headset.SKIP);
        JSONArray events = log.read().getJSONArray("entries");
        assertEquals(11, events.length());
        assertTrue(events.getJSONObject(0).getBoolean("interruptByVoice"));
        assertEquals("bluetooth_sco", events.getJSONObject(1).getString("output"));
        assertEquals("communication", events.getJSONObject(1).getString("mode"));
        assertEquals("armed", events.getJSONObject(2).getString("state"));
        assertEquals("hook", events.getJSONObject(3).getString("key"));
        assertEquals("down", events.getJSONObject(3).getString("action"));
        assertEquals("headset", events.getJSONObject(3).getString("dispatch"));
        assertEquals("framework", events.getJSONObject(4).getString("dispatch"));
        assertTrue(events.getJSONObject(4).getBoolean("repeat"));
        assertEquals("up", events.getJSONObject(4).getString("action"));
        assertEquals("pause", events.getJSONObject(5).getString("control"));
        assertEquals("stale_recording", events.getJSONObject(6).getString("decision"));
        assertEquals("ducked", events.getJSONObject(7).getString("state"));
        assertEquals("other", events.getJSONObject(8).getString("key"));
        assertEquals("other", events.getJSONObject(9).getString("output"));
        assertFalse(events.toString().contains("999999"));
        for (int i = 0; i < events.length(); i++) {
            assertEquals(i + 1, events.getJSONObject(i).getLong("sequence"));
            assertEquals(i + 1, events.getJSONObject(i).getLong("elapsedMilliseconds"));
        }
        log.clear();
        log.enabled(true);
        for (int i = 0; i <= NativeVoiceDiagnostics.MAX_ENTRIES; i++) log.focus(NativeVoiceFocus.NORMAL, false);
        assertEquals(2, log.read().getJSONArray("entries").getJSONObject(0).getLong("sequence"));
    }
    @Test public void sessionChangesAreDeduplicatedUntilClearOrReenable() throws Exception {
        NativeVoiceDiagnostics log = new NativeVoiceDiagnostics(() -> 50, () -> 10);
        log.mediaSession(true, false);
        log.enabled(true);
        log.mediaSession(true, false);
        log.mediaSession(true, false);
        log.mediaSession(true, true);
        log.mediaSession(false, false);
        JSONArray entries = log.read().getJSONArray("entries");
        assertEquals(3, entries.length());
        assertEquals("media_session", entries.getJSONObject(0).getString("event"));
        assertTrue(entries.getJSONObject(1).getBoolean("playing"));
        assertFalse(entries.getJSONObject(2).getBoolean("active"));
        log.clear();
        log.mediaSession(false, false);
        log.enabled(false);
        log.enabled(true);
        log.mediaSession(false, false);
        log.monitor(NativeVoiceDiagnostics.Monitor.DISARMED, NativeVoiceDiagnostics.MonitorReason.ROUTE_UNAVAILABLE);
        assertEquals("route_unavailable", log.read().getJSONArray("entries").getJSONObject(2).getString("reason"));
    }
    @Test public void diagnosticFailureDoesNotEscape() throws Exception {
        NativeVoiceDiagnostics log = new NativeVoiceDiagnostics(() -> { throw new IllegalStateException("private failure"); }, () -> 10);
        log.enabled(true);
        record(log, SOURCE, "turn.completed", null);
        log.recordComposer(NativeVoiceDiagnostics.ComposerEvent.RECORDING_ROUTE_SELECTED, null, 1, true, true, true, true, true);
        log.headset(NativeVoiceDiagnostics.Headset.SKIP);
        assertEquals(0, log.read().getJSONArray("entries").length());
    }
    @Test public void composerRoutesUseTheSameGateAndBufferWithoutExportingArbitraryIdentifiers() throws Exception {
        NativeVoiceDiagnostics log = new NativeVoiceDiagnostics(() -> 123456, () -> 10);
        String id = "9ff27a42-814a-466b-acef-c8aeb7d017f5";
        log.recordComposer(NativeVoiceDiagnostics.ComposerEvent.RECORDING_ROUTE_SELECTED, id, 3, true, true, false, true, false);
        assertEquals(0, log.read().getJSONArray("entries").length());
        log.enabled(true);
        log.recordComposer(NativeVoiceDiagnostics.ComposerEvent.RECORDING_ROUTE_SELECTED, id, 3, true, true, false, true, false);
        JSONObject route = log.read().getJSONArray("entries").getJSONObject(0);
        assertEquals(id, route.getString("recordingId"));
        assertEquals("recording_route_selected", route.getString("event"));
        assertTrue(route.getBoolean("targetMatchesForeground"));
        assertFalse(route.getBoolean("composerAvailable"));
        assertFalse(route.getBoolean("composerSelected"));
        log.recordComposer(NativeVoiceDiagnostics.ComposerEvent.RECORDING_ROUTE_SELECTED, "private thread", 3, true, true, true, true, true);
        JSONObject composer = log.read().getJSONArray("entries").getJSONObject(1);
        assertTrue(composer.getBoolean("composerSelected"));
        assertFalse(composer.has("recordingId"));
        assertFalse(log.read().toString().contains("private"));
        for (int i = 0; i < NativeVoiceDiagnostics.MAX_ENTRIES; i++)
            log.recordComposer(NativeVoiceDiagnostics.ComposerEvent.FOREGROUND_CONTEXT, null, 3, true, true, true, true, false);
        assertEquals(NativeVoiceDiagnostics.MAX_ENTRIES, log.read().getJSONArray("entries").length());
        log.enabled(false);
        log.recordComposer(NativeVoiceDiagnostics.ComposerEvent.HANDOFF_OFFERED, id, 3, true, true, true, true, true);
        assertEquals(NativeVoiceDiagnostics.MAX_ENTRIES, log.read().getJSONArray("entries").length());
        log.clear();
        assertEquals(0, log.read().getJSONArray("entries").length());
    }
    @Test public void queueReportsAdmissionDuplicateEvictionAndStopWithoutChangingQueueSemantics() throws Exception {
        NativeVoiceDiagnostics log = new NativeVoiceDiagnostics(() -> 123456, () -> 10);
        log.enabled(true);
        NativeVoiceQueue[] owner = new NativeVoiceQueue[1];
        owner[0] = new NativeVoiceQueue((event, item, reason) -> log.record(event, item.id, item.event, 1, 2, 3,
            owner[0].size(), owner[0].bytes(), -1, reason));
        NativeVoiceQueue queue = owner[0];
        NativeVoiceQueue.Item progress = item(SOURCE, "turn.progress");
        assertTrue(queue.add(progress)); assertFalse(queue.add(progress));
        for (int i = 1; i < NativeVoiceQueue.MAX_ITEMS; i++) assertTrue(queue.add(item(String.format("%064x", i), "turn.completed")));
        assertTrue(queue.add(item("f".repeat(64), "turn.completed")));
        assertEquals(NativeVoiceQueue.MAX_ITEMS, queue.size());
        assertFalse(queue.add(item("e".repeat(64), "turn.completed")));
        queue.clearPending(); assertEquals(0, queue.size()); assertEquals(0, queue.bytes());
        String output = log.read().toString();
        for (String marker : new String[] { "queued", "duplicate", "progress_evicted", "overflow", "stopped" }) assertTrue(marker, output.contains(marker));
        assertFalse(output.contains("private"));
        NativeVoiceQueue failing = new NativeVoiceQueue((event, item, reason) -> { throw new IllegalStateException("sink failed"); });
        assertTrue(failing.add(progress)); assertSame(progress, failing.take());
    }
    private NativeVoiceQueue.Item item(String id, String event) {
        JSONObject payload = NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", event,
            "occurredAt", "2026-10-10T00:00:00Z", "title", "private title", "message", "private speech");
        if (event.equals("turn.progress")) NativeVoiceJson.put(payload, "progress", NativeVoiceJson.object("itemId", "private item", "phase", "provisional", "text", "private response"));
        NativeVoiceJson.put(payload, "thread", NativeVoiceJson.object("id", "private-thread", "title", "Private title"));
        JSONObject envelope = NativeVoiceJson.object("sourceEventId", id, "generation", 3, "voice", "speak", "userInputRevision", 0, "payload", payload);
        if (event.equals("turn.progress")) NativeVoiceJson.put(envelope, "progressParkRevision", 0);
        return new NativeVoiceQueue.Item(envelope, NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("audioMode", "speak")));
    }
}
