package dev.sedes.local;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class NativeRealtimeVoiceTest {
    private static final String THREAD_ID = "00000000-0000-4000-8000-000000000001";
    private static final String CALL_ID = "00000000-0000-4000-8000-000000000002";

    @Test public void connectedClockFoldsOnlyElapsedTimeAcrossStandbyAndWebViewRefreshes() throws Exception {
        NativeRealtimeVoice.CallTime start = new NativeRealtimeVoice.CallTime(0, 0, 0, 5_000);
        NativeRealtimeVoice.CallTime paused = start.at(13_000, false, false);
        // Sampling while the WebView is open must not consume time from the running segment.
        assertEquals(1_000, paused.at(14_000, true, false).standbyMilliseconds());
        NativeRealtimeVoice.CallTime resumed = paused.at(33_000, true, false);
        JSONObject afterBackground = resumed.at(45_000, false, false).snapshot();
        assertEquals(20_000, afterBackground.getLong("activeMilliseconds"));
        assertEquals(20_000, afterBackground.getLong("standbyMilliseconds"));
        assertEquals(0, afterBackground.getLong("videoMilliseconds"));
        assertEquals(0, start.at(5_000, true, false).activeMilliseconds());
    }

    @Test public void videoClockCountsOnlyAttachedActiveSegmentsWithoutDoubleCountingSnapshots() throws Exception {
        NativeRealtimeVoice.CallTime start = new NativeRealtimeVoice.CallTime(0, 0, 0, 10_000);
        NativeRealtimeVoice.CallTime attached = start.at(13_000, false, false);
        assertEquals(500, attached.at(13_500, false, true).videoMilliseconds());
        NativeRealtimeVoice.CallTime paused = attached.at(14_000, false, true);
        NativeRealtimeVoice.CallTime resumed = paused.at(18_000, true, true);
        assertEquals(1000, resumed.videoMilliseconds());
        NativeRealtimeVoice.CallTime attachedAgain = resumed.at(19_000, false, false);
        NativeRealtimeVoice.CallTime stopped = attachedAgain.at(21_000, false, true);
        JSONObject elapsed = stopped.at(23_000, false, false).snapshot();
        assertEquals(9000, elapsed.getLong("activeMilliseconds"));
        assertEquals(4000, elapsed.getLong("standbyMilliseconds"));
        assertEquals(3000, elapsed.getLong("videoMilliseconds"));
        // A delayed callback cannot move the current segment boundary backwards.
        assertEquals(stopped, stopped.at(19_000, false, true));
    }

    @Test public void screenOffSharingRequiresBothExplicitCameraOptIns() {
        assertEquals(NativeRealtimeVoice.CameraMode.OFF, NativeRealtimeVoice.CameraMode.fromStart(new JSONObject()));
        assertEquals(NativeRealtimeVoice.CameraMode.VISIBLE_ONLY,
            NativeRealtimeVoice.CameraMode.fromStart(NativeVoiceJson.object("video", true)));
        assertEquals(NativeRealtimeVoice.CameraMode.KEEP_WITH_SCREEN_OFF,
            NativeRealtimeVoice.CameraMode.fromStart(NativeVoiceJson.object("video", true, "keepSharingWithScreenOff", true)));
        assertThrows(IllegalArgumentException.class,
            () -> NativeRealtimeVoice.CameraMode.fromStart(NativeVoiceJson.object("keepSharingWithScreenOff", true)));
        for (Object invalid : new Object[] { false, "true", 1, null }) {
            assertThrows(IllegalArgumentException.class,
                () -> NativeRealtimeVoice.CameraMode.fromStart(NativeVoiceJson.object("video", invalid)));
            assertThrows(IllegalArgumentException.class,
                () -> NativeRealtimeVoice.CameraMode.fromStart(NativeVoiceJson.object("video", true, "keepSharingWithScreenOff", invalid)));
        }
    }

    @Test public void foregroundServiceAddsCameraOnlyWhenRequestedAndSupported() {
        int playback = android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
        int audio = playback | android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
        int camera = android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
        assertEquals(playback, NativeVoiceRuntimeService.foregroundTypes(29, false));
        assertEquals(playback, NativeVoiceRuntimeService.foregroundTypes(29, true));
        for (int sdk : new int[] { 30, 34, 36 }) {
            assertEquals(audio, NativeVoiceRuntimeService.foregroundTypes(sdk, false));
            assertEquals(audio | camera, NativeVoiceRuntimeService.foregroundTypes(sdk, true));
        }
    }

    @Test public void realtimePreferenceRetainsTheAuthenticatedBindingAndDisablesOrdinaryVoice() {
        String binding = NativeVoiceStore.binding("profile", "https://sedes.example",
            "1111111111111111111111111111111111111111111111111111111111111111");
        NativeVoiceSettings initial = NativeVoiceSettings.defaults();
        NativeVoiceSettings realtime = initial.patch(initial.revision, NativeVoiceJson.object(
            "audioMode", "realtime", "voiceThreadId", THREAD_ID, "voiceThreadTitle", "Default", "autoListen", false));
        NativeVoicePreferences saved = NativeVoicePreferences.defaults().update(binding, realtime);
        NativeVoiceSettings restored = NativeVoicePreferences.fromRecord(saved.record()).settings(binding);

        assertTrue(restored.realtime());
        assertFalse(restored.active());
        assertFalse(restored.flag("autoListen"));
        assertEquals(THREAD_ID, restored.text("voiceThreadId"));
        assertEquals("Default", restored.text("voiceThreadTitle"));
        assertTrue(restored.patch(restored.revision, NativeVoiceJson.object("audioMode", "speak")).active());
    }

    @Test public void threadTargetCapturesTheConfiguredThreadAndSendsOnlyItsIdToSedes() throws Exception {
        JSONObject settings = NativeVoiceJson.object("voiceThreadId", THREAD_ID, "voiceThreadTitle", "Captured");
        NativeRealtimeVoice.Target target = NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "thread"), settings);
        NativeVoiceJson.put(settings, "voiceThreadId", null);

        JSONObject snapshot = target.snapshot();
        assertEquals("thread", snapshot.getString("kind"));
        assertEquals(THREAD_ID, snapshot.getString("threadId"));
        assertEquals("Captured", snapshot.getString("threadTitle"));
        JSONObject offer = target.offerRequest(CALL_ID, "offer");
        assertEquals(3, offer.length());
        assertEquals(CALL_ID, offer.getString("callId"));
        assertEquals("offer", offer.getString("offerSdp"));
        JSONObject wire = offer.getJSONObject("target");
        assertEquals(2, wire.length());
        assertEquals("thread", wire.getString("kind"));
        assertEquals(THREAD_ID, wire.getString("threadId"));
    }

    @Test public void responsesTargetDoesNotNeedOrCarryADefaultThread() throws Exception {
        JSONObject args = NativeVoiceJson.object("target", "responses");
        for (String defaultThread : new String[] { null, THREAD_ID }) {
            NativeRealtimeVoice.Target target = NativeRealtimeVoice.Target.resolve(args,
                NativeVoiceJson.object("voiceThreadId", defaultThread, "voiceThreadTitle", "Default"));
            JSONObject snapshot = target.snapshot();
            assertEquals(1, snapshot.length());
            assertEquals("responses", snapshot.getString("kind"));
            JSONObject offer = target.offerRequest(CALL_ID, "offer");
            assertEquals(3, offer.length());
            assertEquals(CALL_ID, offer.getString("callId"));
            assertEquals("offer", offer.getString("offerSdp"));
            JSONObject wire = offer.getJSONObject("target");
            assertEquals(1, wire.length());
            assertEquals("responses", wire.getString("kind"));
        }
    }

    @Test public void startRequiresAnExplicitSupportedTargetAndAThreadOnlyForThreadCalls() {
        JSONObject settings = NativeVoiceSettings.defaults().value;
        assertEquals("invalid_target", assertThrows(IllegalArgumentException.class,
            () -> NativeRealtimeVoice.Target.resolve(new JSONObject(), settings)).getMessage());
        assertEquals("invalid_target", assertThrows(IllegalArgumentException.class,
            () -> NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "other"), settings)).getMessage());
        assertEquals("realtime_default_thread_required", assertThrows(IllegalArgumentException.class,
            () -> NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "thread"), settings)).getMessage());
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
            assertEquals(new NativeRealtimeVoice.HeartbeatLease(15000L, standby, null),
                NativeRealtimeVoice.heartbeatLease(NativeVoiceJson.object("leaseMilliseconds", 15000, "standby", standby)));
        }
        assertThrows(IllegalArgumentException.class,
            () -> NativeRealtimeVoice.heartbeatLease(NativeVoiceJson.object("leaseMilliseconds", 15000)));
    }

    @Test public void cameraHeartbeatsKeepInferenceReadinessSeparateFromStandbyAndRequirePauseEvidence() {
        JSONObject camera = NativeVoiceJson.object("ready", true, "pauseRevision", 2);
        JSONObject heartbeat = NativeVoiceJson.object("leaseMilliseconds", 15000, "standby", false, "camera", camera);
        assertEquals(new NativeRealtimeCameraControl.Readiness(true, 2), NativeRealtimeVoice.heartbeatLease(heartbeat).camera());
        NativeVoiceJson.put(heartbeat, "standby", true);
        assertEquals(new NativeRealtimeCameraControl.Readiness(true, 2), NativeRealtimeVoice.heartbeatLease(heartbeat).camera());
        NativeVoiceJson.put(camera, "ready", false);
        assertEquals(new NativeRealtimeCameraControl.Readiness(false, 2), NativeRealtimeVoice.heartbeatLease(heartbeat).camera());
        for (Object invalid : new Object[] { null, false, NativeVoiceJson.object("pauseRevision", 1),
            NativeVoiceJson.object("ready", true, "pauseRevision", -1), NativeVoiceJson.object("ready", false),
            NativeVoiceJson.object("ready", "true", "pauseRevision", 1),
            NativeVoiceJson.object("ready", true, "pauseRevision", 1, "unknown", true) }) {
            NativeVoiceJson.put(heartbeat, "camera", invalid);
            assertThrows(IllegalArgumentException.class, () -> NativeRealtimeVoice.heartbeatLease(heartbeat));
        }
    }

    @Test public void onlyAnExactCameraAcknowledgmentAuthorizesTheRequestedChange() {
        NativeRealtimeCameraControl.Change request = new NativeRealtimeCameraControl.Change(3, 1, true);
        assertTrue(request.acknowledged(200, request.body()));
        assertFalse(request.acknowledged(409, request.body()));
        assertFalse(request.acknowledged(200, null));
        for (String name : new String[] { "revision", "pauseRevision", "sharing", "unknown" }) {
            JSONObject invalid = request.body();
            NativeVoiceJson.put(invalid, name, name.equals("sharing") ? false : 2);
            assertFalse(request.acknowledged(200, invalid));
        }
        JSONObject invalid = request.body();
        NativeVoiceJson.put(invalid, "sharing", "true");
        assertFalse(request.acknowledged(200, invalid));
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
        NativeRealtimeVoice.Target thread = NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "thread"),
            NativeVoiceJson.object("voiceThreadId", THREAD_ID));
        NativeRealtimeVoice.Target responses = NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "responses"), new JSONObject());
        for (String code : new String[] { grants, runtime }) {
            JSONObject unavailable = NativeVoiceJson.object("error", NativeVoiceJson.object("code", code));
            assertEquals(code, NativeRealtimeVoice.startError(thread, 409, unavailable));
            assertEquals(code, NativeRealtimeVoice.heartbeatFailure(thread, 409, unavailable));
            assertEquals("realtime_call_ended", NativeRealtimeVoice.heartbeatFailure(thread, 404, unavailable));
            assertFalse(NativeRealtimeVoice.canConfirmEndReason("active", code));
        }
        assertEquals("Enable both voice tools in the default thread’s Agent tools, or choose Automatic replies.",
            NativeVoiceRuntime.message(grants));
        assertEquals("The default thread’s backend can’t run voice reply tools. Check its status in Settings or choose Automatic replies.",
            NativeVoiceRuntime.message(runtime));
        JSONObject inProgress = NativeVoiceJson.object("error", NativeVoiceJson.object("code", "conflict"));
        assertEquals("realtime_call_in_progress", NativeRealtimeVoice.startError(thread, 409, inProgress));
        assertEquals("realtime_call_in_progress", NativeRealtimeVoice.startError(responses, 409, inProgress));
        assertEquals("realtime_default_thread_unavailable", NativeRealtimeVoice.startError(thread, 404, null));
        assertEquals("realtime_start_failed", NativeRealtimeVoice.startError(responses, 404, null));
        assertEquals("realtime_call_ended", NativeRealtimeVoice.heartbeatFailure(thread, 404, null));
    }

    @Test public void modelUnavailableEndsSetupAndHeartbeatForEitherCallTarget() {
        String code = "realtime_responses_unavailable";
        JSONObject unavailable = NativeVoiceJson.object("error", NativeVoiceJson.object("code", code));
        JSONObject unrelated = NativeVoiceJson.object("error", NativeVoiceJson.object("code", "runtime_unavailable"));
        for (String kind : new String[] { "thread", "responses" }) {
            NativeRealtimeVoice.Target target = NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", kind),
                NativeVoiceJson.object("voiceThreadId", THREAD_ID));
            assertEquals(code, NativeRealtimeVoice.startError(target, 503, unavailable));
            assertEquals(code, NativeRealtimeVoice.heartbeatFailure(target, 503, unavailable));
            assertEquals("realtime_start_failed", NativeRealtimeVoice.startError(target, 503, unrelated));
            assertNull(NativeRealtimeVoice.heartbeatFailure(target, 503, unrelated));
            assertNull(NativeRealtimeVoice.heartbeatFailure(target, 503, null));
            assertNull(NativeRealtimeVoice.heartbeatFailure(target, 502, unavailable));
        }
        assertEquals("The selected GPT model or its tools are unavailable. Check the server’s OpenAI project access or choose another model.", NativeVoiceRuntime.message(code));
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

    @Test public void automaticMediaOrLeaseClosureCanConfirmTheServerReason() {
        for (String code : new String[] { "realtime_call_ended", "realtime_media_disconnected", "realtime_lease_expired" }) {
            assertTrue(NativeRealtimeVoice.canConfirmEndReason("active", code));
            assertTrue(NativeRealtimeVoice.canConfirmEndReason("connecting", code));
        }
        assertFalse(NativeRealtimeVoice.canConfirmEndReason("active", "audio_focus_lost"));
        assertFalse(NativeRealtimeVoice.canConfirmEndReason("connecting", "audio_focus_lost"));
        assertFalse(NativeRealtimeVoice.canConfirmEndReason("active", null));
        assertFalse(NativeRealtimeVoice.canConfirmEndReason("connecting", null));
    }

    @Test public void endResponseRequiresAKnownReasonOnASuccessfulStrictResponse() {
        JSONObject inactive = NativeVoiceJson.object("reason", "inactivity");
        JSONObject unavailable = NativeVoiceJson.object("reason", "responses_unavailable");
        assertEquals(NativeRealtimeVoice.EndReason.INACTIVITY, NativeRealtimeVoice.endReason(200, inactive));
        assertEquals(NativeRealtimeVoice.EndReason.RESPONSES_UNAVAILABLE, NativeRealtimeVoice.endReason(200, unavailable));
        assertNull(NativeRealtimeVoice.endReason(404, inactive));
        assertNull(NativeRealtimeVoice.endReason(503, unavailable));
        assertNull(NativeRealtimeVoice.endReason(200, new JSONObject()));
        assertNull(NativeRealtimeVoice.endReason(200, NativeVoiceJson.object("reason", null)));
        assertNull(NativeRealtimeVoice.endReason(200, NativeVoiceJson.object("reason", true)));
        assertNull(NativeRealtimeVoice.endReason(200, NativeVoiceJson.object("reason", "other")));
        assertNull(NativeRealtimeVoice.endReason(200, NativeVoiceJson.object("reason", "responses_unavailable", "detail", "unexpected")));
    }

    @Test public void foregroundNotificationTracksTheCapturedThreadAndKeepsTheCallAwake() {
        JSONObject state = NativeVoiceJson.object("phase", "off", "active", null, "realtime",
            NativeVoiceJson.object("phase", "connecting", "target",
                NativeVoiceJson.object("kind", "thread", "threadId", THREAD_ID, "threadTitle", "Captured thread")));
        assertTrue(NativeVoiceRuntimeService.wakeLockNeeded(state));
        assertEquals(THREAD_ID, NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertEquals("Captured thread", NativeVoiceRuntimeService.notificationTarget(state).optString("threadTitle"));
        NativeVoiceJson.put(state.optJSONObject("realtime"), "phase", "idle");
        assertFalse(NativeVoiceRuntimeService.wakeLockNeeded(state));
    }

    @Test public void responsesCallKeepsTheForegroundServiceWithoutOpeningAnyThread() {
        JSONObject state = NativeVoiceJson.object("phase", "off", "active", null,
            "settings", NativeVoiceJson.object("voiceThreadId", THREAD_ID, "voiceThreadTitle", "Default"),
            "realtime", NativeVoiceJson.object("phase", "active", "target", NativeVoiceJson.object("kind", "responses")));
        assertTrue(NativeVoiceRuntimeService.wakeLockNeeded(state));
        JSONObject target = NativeVoiceRuntimeService.notificationTarget(state);
        assertTrue(target.isNull("threadId"));
        assertTrue(target.isNull("threadTitle"));
    }

    @Test public void foregroundNotificationReflectsStandbyAndMuteOnlyWhileConnected() {
        JSONObject call = NativeVoiceJson.object("phase", "active", "standby", true, "muted", false);
        assertEquals("Call standby", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "muted", true);
        assertEquals("Call standby · Muted", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "standby", false);
        assertEquals("Call active · Muted", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "videoSharing", true);
        assertEquals("Call active · Sharing camera · Muted", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "standby", true);
        assertEquals("Call standby · Sharing camera · Muted", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "phase", "connecting");
        assertEquals("Connecting Realtime call", NativeVoiceRuntimeService.realtimeLabel(call));
        NativeVoiceJson.put(call, "phase", "ending");
        assertEquals("Ending Realtime call", NativeVoiceRuntimeService.realtimeLabel(call));
    }
}
