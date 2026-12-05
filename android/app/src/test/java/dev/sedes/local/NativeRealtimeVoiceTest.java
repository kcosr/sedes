package dev.sedes.local;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class NativeRealtimeVoiceTest {
    @Test public void realtimePreferenceRetainsTheAuthenticatedBindingAndDisablesOrdinaryVoice() {
        String binding = NativeVoiceStore.binding("profile", "https://sedes.example",
            "1111111111111111111111111111111111111111111111111111111111111111");
        String thread = "00000000-0000-4000-8000-000000000001";
        NativeVoiceSettings initial = NativeVoiceSettings.defaults();
        NativeVoiceSettings realtime = initial.patch(initial.revision, NativeVoiceJson.object(
            "audioMode", "realtime", "voiceThreadId", thread, "voiceThreadTitle", "Default", "autoListen", false));
        NativeVoicePreferences saved = NativeVoicePreferences.defaults().update(binding, realtime);
        NativeVoiceSettings restored = NativeVoicePreferences.fromRecord(saved.record()).settings(binding);

        assertTrue(restored.realtime());
        assertFalse(restored.active());
        assertFalse(restored.flag("autoListen"));
        assertEquals(thread, restored.text("voiceThreadId"));
        assertEquals("Default", restored.text("voiceThreadTitle"));
        assertTrue(restored.patch(restored.revision, NativeVoiceJson.object("audioMode", "speak")).active());
    }

    @Test public void callStatusTreatsAnEndingReservationAsOccupiedEvenForItsOwner() {
        assertNull(NativeRealtimeVoice.callSummary(NativeVoiceJson.object("available", true, "call", null)));
        JSONObject summary = NativeRealtimeVoice.callSummary(NativeVoiceJson.object("available", true, "call",
            NativeVoiceJson.object("phase", "ending", "standby", false, "deviceName", "Pixel", "ownedByClient", true)));
        assertEquals("ending", summary.optString("phase"));
        assertEquals("Pixel", summary.optString("deviceName"));
        assertFalse(NativeVoiceJson.bool(summary, "standby"));
        assertEquals(3, summary.length());
        assertThrows(IllegalArgumentException.class, () -> NativeRealtimeVoice.callSummary(NativeVoiceJson.object(
            "available", true, "call", NativeVoiceJson.object("phase", "idle", "standby", false, "deviceName", "Pixel", "ownedByClient", true))));
    }

    @Test public void heartbeatCarriesProviderStandbyWithTheLease() {
        for (boolean standby : new boolean[] { false, true }) {
            assertEquals(new NativeRealtimeVoice.HeartbeatLease(15000L, standby),
                NativeRealtimeVoice.heartbeatLease(NativeVoiceJson.object("leaseMilliseconds", 15000, "standby", standby)));
        }
        assertThrows(IllegalArgumentException.class,
            () -> NativeRealtimeVoice.heartbeatLease(NativeVoiceJson.object("leaseMilliseconds", 15000)));
    }

    @Test public void onlyBoundedPositiveServerLeasesAreAccepted() {
        assertEquals(15000L, NativeRealtimeVoice.leaseMilliseconds(NativeVoiceJson.object("leaseMilliseconds", 15000)));
        for (Object duration : new Object[] {0, 60001, "15000", 15000.5}) {
            assertThrows(IllegalArgumentException.class,
                () -> NativeRealtimeVoice.leaseMilliseconds(NativeVoiceJson.object("leaseMilliseconds", duration)));
        }
    }

    @Test public void replyToolConflictsKeepTheirOwnReasonOnSetupAndHeartbeat() {
        String grants = "realtime_reply_tools_unavailable";
        String runtime = "realtime_reply_runtime_unavailable";
        for (String code : new String[] { grants, runtime }) {
            JSONObject unavailable = NativeVoiceJson.object("error", NativeVoiceJson.object("code", code));
            assertEquals(code, NativeRealtimeVoice.startError(409, unavailable));
            assertEquals(code, NativeRealtimeVoice.heartbeatError(409, unavailable));
            assertEquals("realtime_call_ended", NativeRealtimeVoice.heartbeatError(404, unavailable));
            assertFalse(NativeRealtimeVoice.canConfirmInactivity("active", code));
        }
        assertEquals("Enable both voice tools in the default thread’s Agent tools, or choose Automatic replies.",
            NativeVoiceRuntime.message(grants));
        assertEquals("The default thread’s backend can’t run voice reply tools. Check its status in Settings or choose Automatic replies.",
            NativeVoiceRuntime.message(runtime));
        assertEquals("realtime_call_in_progress", NativeRealtimeVoice.startError(409,
            NativeVoiceJson.object("error", NativeVoiceJson.object("code", "conflict"))));
        assertEquals("realtime_call_ended", NativeRealtimeVoice.heartbeatError(404, null));
    }

    @Test public void onlyANormalEndOfAnActiveCallQualifiesForTheHangupCue() {
        assertTrue(NativeRealtimeVoice.normalHangup("active", null));
        assertFalse(NativeRealtimeVoice.normalHangup("connecting", null));
        assertFalse(NativeRealtimeVoice.normalHangup("ending", null));
        for (String failure : new String[] { "audio_focus_lost", "realtime_lease_expired", "realtime_media_disconnected" }) {
            assertFalse(NativeRealtimeVoice.normalHangup("active", failure));
        }
        assertFalse(NativeRealtimeVoice.normalHangup("connecting", "realtime_start_timeout"));
    }

    @Test public void aClosedMediaConnectionOrLeaseCanBeConfirmedAsAnInactivityEnd() {
        for (String code : new String[] { "realtime_call_ended", "realtime_media_disconnected", "realtime_lease_expired" }) {
            assertTrue(NativeRealtimeVoice.canConfirmInactivity("active", code));
            assertFalse(NativeRealtimeVoice.canConfirmInactivity("connecting", code));
        }
        assertFalse(NativeRealtimeVoice.canConfirmInactivity("active", "audio_focus_lost"));
        assertFalse(NativeRealtimeVoice.canConfirmInactivity("active", null));
        JSONObject inactive = NativeVoiceJson.object("endedForInactivity", true);
        assertTrue(NativeRealtimeVoice.inactivityEnd(200, inactive));
        assertFalse(NativeRealtimeVoice.inactivityEnd(404, inactive));
        assertFalse(NativeRealtimeVoice.inactivityEnd(200, NativeVoiceJson.object("endedForInactivity", false)));
        assertFalse(NativeRealtimeVoice.inactivityEnd(200, NativeVoiceJson.object("endedForInactivity", "true")));
    }

    @Test public void foregroundNotificationTracksTheCapturedThreadAndKeepsTheCallAwake() {
        JSONObject state = NativeVoiceJson.object("phase", "off", "active", null, "realtime",
            NativeVoiceJson.object("phase", "connecting", "threadId", "captured", "threadTitle", "Captured thread"));
        assertTrue(NativeVoiceRuntimeService.wakeLockNeeded(state));
        assertEquals("captured", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertEquals("Captured thread", NativeVoiceRuntimeService.notificationTarget(state).optString("threadTitle"));
        NativeVoiceJson.put(state.optJSONObject("realtime"), "phase", "idle");
        assertFalse(NativeVoiceRuntimeService.wakeLockNeeded(state));
    }

    @Test public void foregroundNotificationReflectsStandbyAndMuteOnlyWhileConnected() {
        JSONObject call = NativeVoiceJson.object("phase", "active", "standby", true, "muted", false);
        assertEquals("Call standby", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "muted", true);
        assertEquals("Call standby · Muted", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "standby", false);
        assertEquals("Call active · Muted", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "phase", "connecting");
        assertEquals("Connecting Realtime call", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "phase", "ending");
        assertEquals("Ending Realtime call", NativeVoiceRuntimeService.realtimeLabel(call));
    }
}
