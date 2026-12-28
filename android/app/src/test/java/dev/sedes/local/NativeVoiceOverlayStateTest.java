package dev.sedes.local;

import static dev.sedes.local.NativeVoiceJson.object;
import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import static org.junit.Assert.*;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import org.json.JSONObject;
import org.junit.Test;

public class NativeVoiceOverlayStateTest {
    private final JSONObject settings = object("audioMode", "speak", "voiceThreadId", "home",
        "voiceThreadTitle", "Home", "pinDefaultVoiceThread", true);
    private final JSONObject foreground = object("visible", true, "threadId", "chat", "threadTitle", "Chat");
    private final JSONObject actions = object("canStart", true);
    private final JSONObject call = object("phase", "idle", "generation", 3, "availability", "available");
    private final JSONObject state = object("phase", "idle", "settings", settings, "actions", actions,
        "connectionGeneration", 1, "clientConnectionToken", "client", "realtime", call, "foreground", foreground);

    private Frame frame() { return Frame.from(null, state, "session", "chat", 0, false); }
    private NativeVoiceOverlayState speech() { return NativeVoiceOverlayState.from(frame(), state); }

    private NativeVoiceOverlayState realtime() throws Exception {
        settings.put("audioMode", "realtime");
        return NativeVoiceOverlayState.from(Frame.from(null, state, null, null, 0, false), state);
    }

    @Test public void visibleChatShortcutRespectsTheDisplayedTargetAndPendingLookup() throws Exception {
        Frame idle = frame();
        NativeVoiceOverlayState bar = NativeVoiceOverlayState.from(idle, state);
        assertSame(idle.view(), bar.view());
        assertNull(bar.realtime());
        assertEquals(TARGET, bar.targetAction());
        assertTrue(bar.allows(TARGET));
        assertTrue(bar.allows(OPEN_THREAD));
        assertTrue(bar.allows(OPEN_SETTINGS));
        assertTrue(bar.allows(START_HANDS_FREE));
        assertFalse(bar.allows(null));
        assertFalse(bar.allows(RELEASE_TARGET));
        Frame checking = idle.checking();
        assertNull(NativeVoiceOverlayState.from(checking, state).targetAction());
        foreground.put("visible", false);
        assertNull(speech().targetAction());
        assertTrue(speech().allows(PICK));
        foreground.put("visible", true);
        assertEquals(TARGET, speech().targetAction());
        foreground.put("threadId", JSONObject.NULL);
        assertNull(speech().targetAction());
        foreground.put("threadId", "home");
        assertNull(speech().targetAction());
        foreground.put("threadId", "chat");
        actions.put("canStart", false);
        assertNull(speech().targetAction());
        actions.put("canStart", true);
        state.put("connectionGeneration", 2);
        NativeVoiceOverlayState stale = NativeVoiceOverlayState.from(idle, state);
        assertFalse(stale.allows(TARGET));
        assertFalse(stale.allows(START));
        assertFalse(stale.allows(OPEN_THREAD));
    }

    @Test public void releaseOnlyWhenRetentionDrivesIdleSelection() throws Exception {
        settings.put("pinDefaultVoiceThread", false);
        actions.put("canReleaseRetainedTarget", true);
        state.put("retainedVoiceTarget", object("threadId", "retained", "threadTitle", "Last", "revision", 2));
        assertEquals(RELEASE_TARGET, speech().targetAction());
        assertFalse(speech().allows(TARGET));
        foreground.put("visible", false);
        assertNull(speech().targetAction());
        foreground.put("visible", true).put("threadId", JSONObject.NULL);
        assertNull(speech().targetAction());
        foreground.put("threadId", "chat");
        assertEquals(RELEASE_TARGET, speech().targetAction());
        foreground.put("threadId", "retained");
        assertNull(speech().targetAction());
        state.put("nextRecordingTarget", object("threadId", "other", "threadTitle", "Other"));
        assertEquals(TARGET, speech().targetAction());
    }

    @Test public void recordingCanMoveUntilRecognitionThenCancelBecomesStopAfterCapture() throws Exception {
        state.put("phase", "listening").put("active", object("id", "item", "recognitionThreadId", "home",
            "recording", object("id", "mic", "keepListening", true)));
        actions.put("canRetarget", true).put("canSetKeepListening", true).put("canStop", true).put("canSend", true);
        assertEquals(TARGET, speech().targetAction());
        assertTrue(speech().allows(RELEASE));
        assertTrue(speech().allows(SEND));
        assertTrue(speech().allows(CANCEL));
        actions.put("canRetarget", false);
        assertNull(speech().targetAction());
        state.put("phase", "recognizing");
        assertTrue(speech().allows(CANCEL));
        state.put("phase", "submitting");
        assertTrue(speech().allows(END));
        assertFalse(speech().allows(CANCEL));
        assertFalse(frame().view().allows(END));
        actions.put("canStop", false);
        assertFalse(speech().allows(END));
    }

    @Test public void interruptionUsesItsOwnTargetAndPreservesNextAndHandsFree() throws Exception {
        JSONObject interruption = object("armed", true, "threadId", "other");
        JSONObject active = object("id", "item", "threadId", "chat", "interruption", interruption);
        state.put("active", active).put("phase", "speaking");
        actions.put("canSkip", true).put("canStop", true).put("canRetarget", true).put("canRecordDuringPlayback", true);
        assertTrue(speech().allows(TARGET));
        assertFalse(speech().allows(PICK));
        assertFalse(speech().allows(SKIP));
        assertTrue(speech().allows(STOP));
        assertTrue(speech().allows(RECORD));
        assertFalse(NativeVoiceOverlayState.from(frame().checking(), state).allows(TARGET));
        state.put("queue", object("count", 1)).put("phase", "synthesizing");
        interruption.put("armed", false);
        assertTrue(speech().allows(TARGET));
        assertTrue(speech().allows(SKIP));
        assertFalse(NativeVoiceOverlayState.from(frame().checking(), state).allows(TARGET));
        interruption.put("threadId", "chat");
        assertNull(speech().targetAction());
        active.put("continuous", true);
        assertFalse(speech().allows(SKIP));
        assertTrue(speech().allows(LISTEN));
        assertTrue(speech().allows(END));
    }

    @Test public void idleCallReadinessIsIndependentOfTheSpeechSession() throws Exception {
        state.put("phase", "off").put("ready", false);
        NativeVoiceOverlayState bar = realtime();
        assertSame(call, bar.realtime());
        assertEquals(Leading.NONE, bar.view().leading());
        assertEquals("Home", bar.view().title());
        assertEquals("Ready · Realtime", bar.view().status());
        assertEquals(CALL_GPT, bar.view().secondary());
        assertEquals(CALL_THREAD, bar.view().primary());
        assertTrue(bar.allows(OPEN));
        assertTrue(bar.allows(OPEN_SETTINGS));
        assertFalse(bar.allows(OPEN_THREAD));
        assertFalse(bar.allows(PICK));
        assertFalse(bar.allows(TARGET));
        assertFalse(bar.allows(START));
        settings.put("voiceThreadId", JSONObject.NULL);
        assertFalse(realtime().allows(CALL_THREAD));
        assertTrue(realtime().allows(CALL_GPT));
        assertEquals("Realtime", realtime().view().title());
    }

    @Test public void blocksStaleRealtimeStartsUntilAvailabilityAndConnectionAreCurrent() throws Exception {
        state.put("ready", true);
        for (String availability : new String[] { "unknown", "unavailable" }) {
            call.put("availability", availability);
            assertEquals(OPEN, realtime().view().primary());
            assertFalse(realtime().allows(CALL_GPT));
        }
        call.put("availability", "available").put("otherCall", object("phase", "active", "deviceName", "Laptop"));
        assertEquals("Call active on Laptop", realtime().view().status());
        assertFalse(realtime().allows(CALL_GPT));
        assertFalse(realtime().allows(CALL_THREAD));
        assertFalse(realtime().allows(HANG_UP));
        call.put("otherCall", JSONObject.NULL);
        state.put("clientConnectionToken", JSONObject.NULL);
        assertFalse(realtime().allows(CALL_GPT));
        state.put("clientConnectionToken", "connected").put("readiness", "storageUnavailable");
        assertFalse(realtime().allows(CALL_THREAD));
        assertFalse(realtime().allows(CALL_GPT));
    }

    @Test public void liveCallControlsFollowTheActualCallEvenAfterSettingsOrConnectivityChange() throws Exception {
        call.put("phase", "connecting").put("target", object("kind", "thread", "threadTitle", " Original "));
        assertEquals("Original", realtime().view().title());
        assertTrue(realtime().allows(HANG_UP));
        assertFalse(realtime().allows(CALL_GPT));
        assertFalse(realtime().allows(MUTE));
        state.put("clientConnectionToken", JSONObject.NULL);
        call.put("phase", "active").put("target", object("kind", "responses"));
        assertEquals("GPT call", realtime().view().title());
        assertTrue(realtime().allows(HANG_UP));
        assertTrue(realtime().allows(MUTE));
        assertFalse(realtime().allows(CAMERA));
        call.put("muted", true).put("videoAvailable", true);
        assertEquals(UNMUTE, realtime().view().primary());
        assertFalse(realtime().allows(MUTE));
        assertTrue(realtime().allows(CAMERA));
        call.put("videoSharing", true);
        assertEquals(STOP_CAMERA, realtime().view().secondary());
        assertEquals("Sharing camera · Muted", realtime().view().status());
        call.put("standby", true);
        assertEquals("Sharing camera · Standby · Muted", realtime().view().status());
        assertTrue(realtime().allows(STOP_CAMERA));
        assertFalse(realtime().allows(CAMERA));
        call.put("videoSharing", false);
        assertFalse(realtime().allows(STOP_CAMERA));
        assertTrue(realtime().allows(CAMERA));
        assertEquals("Call standby · Muted", realtime().view().status());
        call.put("phase", "ending");
        assertFalse(realtime().allows(HANG_UP));
        assertFalse(realtime().allows(CAMERA));
        assertFalse(realtime().allows(UNMUTE));
        assertFalse(realtime().allows(CALL_THREAD));
    }
}
