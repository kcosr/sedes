package dev.sedes.local;

import static org.junit.Assert.*;
import org.json.JSONObject;
import org.junit.Test;

public class NativeVoiceNotificationTargetTest {
    @Test public void listeningMeansTheMicrophoneIsReadyDuringAndAfterPlayback() {
        JSONObject active = NativeVoiceJson.object("continuous", true);
        for (String phase : new String[] { "validating", "announcing", "arming", "listening", "recognizing",
            "submitting", "recovering", "synthesizing", "speaking", "waiting_for_update", "waiting_for_reply_text", "cancelling" }) {
            assertEquals(phase, NativeVoiceRuntimeService.voiceLabel(phase, null),
                NativeVoiceRuntimeService.voiceLabel(phase, active));
        }
        NativeVoiceJson.put(active, "interruption", NativeVoiceJson.object("armed", false));
        assertEquals("Speaking", NativeVoiceRuntimeService.voiceLabel("speaking", active));
        NativeVoiceJson.put(active.optJSONObject("interruption"), "armed", true);
        assertEquals("Speaking · Listening", NativeVoiceRuntimeService.voiceLabel("speaking", active));
        assertEquals("Listening", NativeVoiceRuntimeService.voiceLabel("validating", active));
        assertEquals("Listening", NativeVoiceRuntimeService.voiceLabel("arming", active));
        active.remove("continuous");
        assertEquals("Speaking · Listening", NativeVoiceRuntimeService.voiceLabel("speaking", active));
        assertEquals("Ready", NativeVoiceRuntimeService.voiceLabel("idle", null));
    }

    @Test public void retainedIdleControlsStayHiddenWhileASavedRecordingOwnsTheNotification() {
        JSONObject state = idle(false, false);
        NativeVoiceJson.put(state.optJSONObject("foreground"), "visible", false);
        NativeVoiceJson.put(state, "retainedVoiceTarget", NativeVoiceJson.object("threadId", "retained", "threadTitle", "Last voice thread", "revision", 7));
        NativeVoiceJson.put(state, "actions", NativeVoiceJson.object("canReleaseRetainedTarget", true, "canStart", false));
        assertTrue("An unavailable retained target can still be released while idle", NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state, "recordingRecovery", NativeVoiceJson.object("threadId", "saved", "threadTitle", "Saved thread"));
        NativeVoiceJson.put(state, "phase", "recordingRecovery");
        assertEquals("saved", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertFalse("Recovery must not show Next for a different retained destination", NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state, "phase", "idle");
        assertEquals("retained", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertTrue(NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state, "active", NativeVoiceJson.object("threadId", "active"));
        assertFalse(NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state, "active", null);
        NativeVoiceJson.put(state.optJSONObject("actions"), "canReleaseRetainedTarget", false);
        assertFalse(NativeVoiceRuntimeService.retainedIdleControls(state));
    }
    @Test public void unpinnedIdleNotificationFollowsExplicitThenRetainedThenVisibleDestination() {
        JSONObject state = idle(false, false);
        NativeVoiceJson.put(state, "retainedVoiceTarget", NativeVoiceJson.object("threadId", "retained", "threadTitle", "Last voice thread", "revision", 7));
        NativeVoiceJson.put(state, "nextRecordingTarget", NativeVoiceJson.object("threadId", "next", "threadTitle", "Chosen next"));
        JSONObject target = NativeVoiceRuntimeService.notificationTarget(state);
        assertEquals("next", target.optString("threadId")); assertEquals("Chosen next", target.optString("threadTitle"));
        NativeVoiceJson.put(state, "actions", NativeVoiceJson.object("canReleaseRetainedTarget", true));
        assertFalse("A pending choice is not a releasable fallback", NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state.optJSONObject("foreground"), "threadId", "another-viewed-thread");
        NativeVoiceJson.put(state.optJSONObject("settings"), "voiceThreadId", null);
        assertEquals(target.toString(), NativeVoiceRuntimeService.notificationTarget(state).toString());
        NativeVoiceJson.put(state.optJSONObject("foreground"), "visible", false);
        assertEquals(target.toString(), NativeVoiceRuntimeService.notificationTarget(state).toString());
        NativeVoiceJson.put(state, "nextRecordingTarget", null);
        assertEquals("retained", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertTrue(NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state.optJSONObject("foreground"), "visible", true);
        assertEquals("retained", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertTrue("Next releases a reply target even with another thread visible", NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state, "retainedVoiceTarget", null);
        assertEquals("another-viewed-thread", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertFalse(NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state.optJSONObject("foreground"), "visible", false);
        assertTrue("Releasing retention with no default does not invent a background target",
            NativeVoiceRuntimeService.notificationTarget(state).isNull("threadId"));
    }
    @Test public void rememberingTheViewedThreadRefreshesItsTitleWithoutOfferingRedundantNext() {
        JSONObject state = idle(false, false);
        NativeVoiceJson.put(state, "retainedVoiceTarget", NativeVoiceJson.object("threadId", "foreground", "threadTitle", "Older title", "revision", 7));
        NativeVoiceJson.put(state, "actions", NativeVoiceJson.object("canReleaseRetainedTarget", true));
        assertEquals("Foreground thread", NativeVoiceRuntimeService.notificationTarget(state).optString("threadTitle"));
        assertFalse(NativeVoiceRuntimeService.retainedIdleControls(state));
        NativeVoiceJson.put(state.optJSONObject("foreground"), "visible", false);
        assertEquals("foreground", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertTrue("A background destination remains releasable", NativeVoiceRuntimeService.retainedIdleControls(state));
    }
    @Test public void pinWinsOverRetentionAndNeverFallsBackWhenItsDefaultIsMissing() {
        JSONObject state = idle(true, false);
        NativeVoiceJson.put(state, "retainedVoiceTarget", NativeVoiceJson.object("threadId", "retained", "threadTitle", "Last voice thread", "revision", 7));
        assertEquals("default", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        NativeVoiceJson.put(state.optJSONObject("settings"), "voiceThreadId", null);
        JSONObject target = NativeVoiceRuntimeService.notificationTarget(state);
        assertTrue(target.isNull("threadId")); assertTrue(target.isNull("threadTitle"));
    }
    @Test public void activeAndSavedDestinationsOverrideRetainedIdleMetadata() {
        JSONObject state = idle(false, false);
        NativeVoiceJson.put(state, "retainedVoiceTarget", NativeVoiceJson.object("threadId", "retained", "threadTitle", "Last voice thread", "revision", 7));
        NativeVoiceJson.put(state, "active", NativeVoiceJson.object("threadId", "spoken", "threadTitle", "Spoken thread",
            "recognitionThreadId", "recording", "recognitionThreadTitle", "Recording thread"));
        NativeVoiceJson.put(state, "phase", "speaking");
        assertEquals("spoken", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        NativeVoiceJson.put(state, "phase", "announcing");
        assertEquals("recording", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        NativeVoiceJson.put(state, "active", null); NativeVoiceJson.put(state, "phase", "recordingRecovery");
        NativeVoiceJson.put(state, "recordingRecovery", NativeVoiceJson.object("threadId", "saved", "threadTitle", "Saved thread"));
        assertEquals("saved", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
    }
    @Test public void explicitTargetOverridesTheIdlePinButDoesNotRedirectActiveOrSavedWork() {
        JSONObject state = idle(true, true);
        NativeVoiceJson.put(state, "nextRecordingTarget", NativeVoiceJson.object("threadId", "next", "threadTitle", "Chosen next"));
        assertEquals("next", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertEquals("Chosen next", NativeVoiceRuntimeService.notificationTarget(state).optString("threadTitle"));
        NativeVoiceJson.put(state, "active", NativeVoiceJson.object("threadId", "notice", "threadTitle", "Notice thread"));
        NativeVoiceJson.put(state, "phase", "speaking");
        assertEquals("notice", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        NativeVoiceJson.put(state, "active", null); NativeVoiceJson.put(state, "phase", "recordingRecovery");
        NativeVoiceJson.put(state, "recordingRecovery", NativeVoiceJson.object("threadId", "saved", "threadTitle", "Saved thread"));
        assertEquals("saved", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertEquals("next", state.optJSONObject("nextRecordingTarget").optString("threadId"));
    }
    @Test public void liveReplyWaitKeepsTheCpuAwakeAndAnEndedSessionReleasesIt() {
        JSONObject state = idle(false, false);
        NativeVoiceJson.put(state, "active", NativeVoiceJson.object("id", "reply"));
        NativeVoiceJson.put(state, "phase", "waiting_for_reply_text");
        assertTrue(NativeVoiceRuntimeService.wakeLockNeeded(state));
        NativeVoiceJson.put(state, "active", null); NativeVoiceJson.put(state, "phase", "idle");
        assertFalse(NativeVoiceRuntimeService.wakeLockNeeded(state));
        NativeVoiceJson.put(state, "phase", "off");
        assertFalse(NativeVoiceRuntimeService.wakeLockNeeded(state));
    }
    @Test public void aBlockingSavedRecordingUsesItsOwnTargetWithoutHoldingTheWakeLock() {
        JSONObject state = idle(false, false);
        NativeVoiceJson.put(state, "phase", "recordingRecovery");
        NativeVoiceJson.put(state, "recordingRecovery", NativeVoiceJson.object("threadId", "saved", "threadTitle", "Saved thread"));
        assertEquals("saved", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertFalse(NativeVoiceRuntimeService.wakeLockNeeded(state));
        NativeVoiceJson.put(state, "phase", "idle");
        assertEquals("foreground", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        NativeVoiceJson.put(state, "active", NativeVoiceJson.object("recognitionThreadId", "new", "recognitionThreadTitle", "New thread"));
        NativeVoiceJson.put(state, "phase", "listening");
        assertEquals("new", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        assertTrue(NativeVoiceRuntimeService.wakeLockNeeded(state));
        NativeVoiceJson.put(state, "phase", "recognizing");
        assertTrue(NativeVoiceRuntimeService.wakeLockNeeded(state));
    }
    @Test public void anUnavailableSavedTargetDoesNotOpenTheForegroundOrAPhantomThread() {
        JSONObject state = idle(false, false);
        NativeVoiceJson.put(state, "phase", "recordingRecovery");
        NativeVoiceJson.put(state, "recordingRecovery", NativeVoiceJson.object("threadId", null, "threadTitle", null));
        JSONObject target = NativeVoiceRuntimeService.notificationTarget(state);
        assertTrue(target.isNull("threadId")); assertTrue(target.isNull("threadTitle"));
    }

    @Test public void idleNotificationUsesPinnedDefaultInsteadOfTheForegroundThread() {
        for (boolean filtered : new boolean[] { false, true }) {
            JSONObject state = idle(true, filtered);
            JSONObject target = NativeVoiceRuntimeService.notificationTarget(state);
            assertEquals("default", target.optString("threadId")); assertEquals("Default thread", target.optString("threadTitle"));
            NativeVoiceJson.put(state.optJSONObject("foreground"), "visible", false);
            assertEquals(target.toString(), NativeVoiceRuntimeService.notificationTarget(state).toString());
        }
    }

    @Test public void unpinnedIdleNotificationUsesTheVisibleThreadBeforeTheDefault() {
        JSONObject state = idle(false, false);
        assertEquals("foreground", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
        NativeVoiceJson.put(state.optJSONObject("foreground"), "visible", false);
        assertEquals("default", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
    }

    @Test public void aMissingDefaultDoesNotPreventAnExplicitChoice() {
        for (boolean pinned : new boolean[] { false, true }) {
            JSONObject state = idle(pinned, false);
            NativeVoiceJson.put(state, "nextRecordingTarget", NativeVoiceJson.object("threadId", "next", "threadTitle", "Chosen next"));
            NativeVoiceJson.put(state.optJSONObject("settings"), "voiceThreadId", null);
            JSONObject target = NativeVoiceRuntimeService.notificationTarget(state);
            assertEquals("next", target.optString("threadId")); assertEquals("Chosen next", target.optString("threadTitle"));
            NativeVoiceJson.put(state, "nextRecordingTarget", null);
            target = NativeVoiceRuntimeService.notificationTarget(state);
            if (pinned) { assertTrue(target.isNull("threadId")); assertTrue(target.isNull("threadTitle")); }
            else assertEquals("foreground", target.optString("threadId"));
        }
    }

    @Test public void activePlaybackAndRecordingAlwaysKeepTheirActualTargets() {
        JSONObject state = idle(true, true);
        NativeVoiceJson.put(state, "active", NativeVoiceJson.object("threadId", "notice", "threadTitle", "Notice thread",
            "recognitionThreadId", "recording", "recognitionThreadTitle", "Recording thread"));
        for (String phase : new String[] { "synthesizing", "speaking" }) {
            NativeVoiceJson.put(state, "phase", phase);
            assertEquals("notice", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
            assertEquals("Notice thread", NativeVoiceRuntimeService.notificationTarget(state).optString("threadTitle"));
        }
        for (String phase : new String[] { "validating", "announcing", "arming", "listening", "recognizing", "submitting", "recovering" }) {
            NativeVoiceJson.put(state, "phase", phase);
            assertEquals("recording", NativeVoiceRuntimeService.notificationTarget(state).optString("threadId"));
            assertEquals("Recording thread", NativeVoiceRuntimeService.notificationTarget(state).optString("threadTitle"));
        }
    }

    private static JSONObject idle(boolean pinned, boolean filtered) {
        return NativeVoiceJson.object("phase", "idle", "active", null, "nextRecordingTarget", null, "retainedVoiceTarget", null,
            "foreground", NativeVoiceJson.object("visible", true, "threadId", "foreground", "threadTitle", "Foreground thread"),
            "settings", NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("pinDefaultVoiceThread", pinned,
                "onlyVoiceThread", filtered, "voiceThreadId", "default", "voiceThreadTitle", "Default thread")).value);
    }
}
