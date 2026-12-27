package dev.sedes.local;

import static dev.sedes.local.NativeVoiceJson.object;
import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import static org.junit.Assert.*;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import org.json.JSONObject;
import org.junit.Test;

public class NativeVoiceWidgetStateTest {
    private final JSONObject settings = object("audioMode", "input", "voiceThreadId", "home", "voiceThreadTitle", "Home",
        "pinDefaultVoiceThread", true, "keepListeningByDefault", true);
    private final JSONObject actions = object("canStart", true);
    private final JSONObject state = object("phase", "idle", "readiness", "notificationsUnavailable", "ready", false,
        "settings", settings, "actions", actions, "connectionGeneration", 1, "idleTargetRevision", 7,
        "nextRecordingTarget", object("threadId", "other", "threadTitle", "Other"));
    private final JSONObject active = object("id", "item", "threadId", "reply", "threadTitle", "Reply",
        "recognitionThreadId", "new", "recognitionThreadTitle", "New");
    private final JSONObject recording = object("id", "recording", "keepListening", false);

    private Frame frame() { return Frame.from(null, state, "session", "viewed", 0, false); }

    @Test public void usesActualNotificationTargetAndManualReadinessEvenWhenNotificationsAreDown() throws Exception {
        Frame f = frame();
        assertEquals("Other", f.view().title());
        assertEquals(OPEN_THREAD, f.view().body());
        assertTrue(f.accepts(f.token(), OPEN_THREAD));
        assertTrue(f.accepts(f.token(), HOME));
        assertEquals(Leading.HOME, f.view().leading());
        assertEquals(Leading.WORKING, f.view().checking().leading());
        assertTrue(f.accepts(f.token(), PICK));
        assertTrue(f.accepts(f.token(), START));
        assertTrue(f.view().holdDefault());
        assertEquals("Notifications unavailable", f.view().status());
        settings.put("keepListeningByDefault", false);
        assertFalse(Frame.from(f, state, "session", null, 0, false).accepts(f.token(), START));
        assertFalse(f.accepts(f.token(), SEND));
        state.put("nextRecordingTarget", JSONObject.NULL);
        assertEquals("Home", frame().view().title());
        settings.put("voiceThreadId", JSONObject.NULL);
        assertEquals(OPEN, frame().view().body());
        assertFalse(frame().view().allows(OPEN_THREAD));
        assertTrue(frame().view().allows(PICK));
        assertFalse(frame().view().allows(HOME));
        assertEquals(Leading.AUDIO, frame().view().leading());
        assertFalse(frame().view().allows(START));
    }

    @Test public void clearsTheLauncherWhenSessionEndsAndDefersSetupAndRecoveryToSedes() throws Exception {
        Frame prior = frame();
        for (String mode : new String[] { "off", "realtime" }) {
            settings.put("audioMode", mode);
            assertEquals("Sedes Voice", frame().view().title());
            assertEquals(OPEN, frame().view().primary());
            assertEquals(OPEN, frame().view().body());
        }
        settings.put("audioMode", "input");
        Frame cold = Frame.from(prior, state, null, null, 0, false);
        assertEquals("Sedes Voice", cold.view().title());
        assertEquals(Leading.NONE, cold.view().leading());
        assertEquals(OPEN, cold.view().primary());
        assertFalse(cold.accepts(prior.token(), START));
        assertFalse(cold.accepts(prior.token(), OPEN_THREAD));
        state.put("recordingRecovery", object("threadId", "unsent"));
        assertEquals(OPEN, frame().view().primary());
        assertEquals(OPEN, frame().view().body());
        assertFalse(frame().view().picking());
    }

    @Test public void cosmeticChangesKeepCommandsButSessionGenerationOrDestinationChangesExpireThem() throws Exception {
        Frame original = frame();
        state.put("queue", object("count", 3));
        state.getJSONObject("nextRecordingTarget").put("threadTitle", "Renamed");
        Frame updated = Frame.from(original, state, "session", null, 0, false);
        assertEquals("Renamed", updated.view().title());
        assertTrue(updated.accepts(original.token(), START));
        assertFalse(Frame.from(original, state, "new-session", null, 0, false).accepts(original.token(), START));
        assertFalse(frame().accepts(original.token(), HOME));
        for (String key : new String[] { "connectionGeneration", "idleTargetRevision" }) {
            long old = state.getLong(key);
            state.put(key, old + 1);
            assertFalse(Frame.from(original, state, "session", null, 0, false).accepts(original.token(), START));
            state.put(key, old);
        }
        state.put("nextRecordingTarget", JSONObject.NULL);
        assertFalse(Frame.from(original, state, "session", null, 0, false).accepts(original.token(), START));
    }

    @Test public void longPressFollowsTheCurrentRecordingAndNeverTogglesKeepListening() throws Exception {
        Frame idle = frame();
        assertEquals(START_HANDS_FREE, idle.view().longPress());
        assertTrue(idle.accepts(idle.token(), START_HANDS_FREE));
        state.put("phase", "listening").put("active", active);
        recording.put("keepListening", true);
        active.put("recording", recording);
        actions.put("canSend", true).put("canSetKeepListening", true);
        Frame first = Frame.from(idle, state, "session", null, 10, false);
        assertFalse(first.accepts(idle.token(), START_HANDS_FREE));
        assertTrue(first.accepts(first.token(), ENABLE_HANDS_FREE));
        assertNull(first.view().checking().longPress());
        active.put("continuous", true);
        Frame loop = Frame.from(first, state, "session", null, 10, false);
        assertFalse(loop.accepts(first.token(), ENABLE_HANDS_FREE));
        assertTrue(loop.accepts(first.token(), DISABLE_HANDS_FREE));
        assertEquals(SEND, loop.view().primary());
        assertEquals(RELEASE, loop.view().secondary());
        assertTrue(loop.view().checking().handsFree());
        for (String phase : new String[] { "recognizing", "sending", "waiting_for_update", "speaking" }) {
            state.put("phase", phase);
            assertTrue(frame().view().handsFree());
            assertNull(frame().view().longPress());
        }
        assertFalse(NativeVoiceWidgetState.open("Open Sedes").handsFree());
    }

    @Test public void waveformTracksActualSpeechEvenWhenPlaybackControlsStayTheSame() throws Exception {
        state.put("active", active);
        actions.put("canSkip", true).put("canStop", true);
        for (String phase : new String[] { "waiting_for_reply_text", "synthesizing", "speaking", "synthesizing" }) {
            state.put("phase", phase);
            Frame f = frame();
            assertEquals(phase.equals("speaking") ? Leading.SPEAKING : Leading.WORKING, f.view().leading());
            assertFalse(f.accepts(f.token(), HOME));
            assertTrue(f.accepts(f.token(), STOP));
        }
        state.put("phase", "listening");
        actions.put("canSkip", false);
        active.put("recording", recording);
        assertEquals(Leading.MIC, frame().view().leading());
    }

    @Test public void playbackUsesItsOwnActionsEvenWhenTheInterruptionMonitorIsArmed() throws Exception {
        state.put("phase", "speaking").put("active", active);
        active.put("interruption", object("armed", true, "threadId", "reply", "threadTitle", "Reply"));
        actions.put("canRetarget", true).put("canSkip", true).put("canStop", true).put("canRecordDuringPlayback", true);
        settings.put("autoListen", true);
        NativeVoiceWidgetState speech = frame().view();
        assertEquals("Reply", speech.title());
        assertEquals(OPEN_THREAD, speech.body());
        assertEquals(SKIP, speech.secondary());
        assertEquals(STOP, speech.stop());
        assertEquals(RECORD, speech.primary());
        assertFalse(speech.picking());
        assertFalse(speech.allows(HOME));
        assertEquals(Leading.MIC_AND_SPEECH, speech.leading());
        active.put("continuous", true);
        assertEquals(LISTEN, frame().view().primary());
        assertEquals(END, frame().view().stop());
        assertNull(frame().view().secondary());
        state.put("phase", "synthesizing");
        assertEquals(Leading.MIC, frame().view().leading());
        assertEquals("Listening", frame().view().status());
    }

    @Test public void pendingHoldKeepsPickerAndTimerButRefusesNewSelectionsUntilAcknowledged() throws Exception {
        state.put("phase", "listening").put("active", active);
        active.put("recording", recording);
        actions.put("canRetarget", true);
        Frame first = Frame.from(null, state, "session", "last", 1250, false);
        actions.put("canRetarget", false);
        Frame busy = Frame.from(first, state, "session", "last", 1250, true);
        assertTrue(busy.ownsPicker(first.token()));
        assertFalse(busy.accepts(first.token(), PICK));
        assertFalse(busy.accepts(first.token(), HOME));
        assertEquals(1250, busy.captureStartedElapsedMs());
        actions.put("canRetarget", true);
        Frame done = Frame.from(busy, state, "session", "last", 1250, false);
        assertTrue(done.accepts(first.token(), PICK));
        state.put("phase", "recognizing");
        Frame finished = Frame.from(done, state, "session", "last", 1250, true);
        assertFalse(finished.ownsPicker(first.token()));
        assertEquals(0, finished.captureStartedElapsedMs());
    }

    @Test public void successiveTapsOnOnePositionCannotTriggerTheNewAction() {
        NativeVoiceControls.Tap slot = new NativeVoiceControls.Tap();
        assertTrue(slot.accept(0));
        assertFalse(slot.accept(100));
        assertFalse(slot.accept(499));
        assertTrue(slot.accept(500));
        assertFalse(slot.accept(800));
        slot.bind(START, 1000);
        assertTrue(slot.accept(1000));
        slot.bind(null, 1200);
        slot.bind(SEND, 4000);
        assertFalse(slot.accept(4499));
        assertTrue(slot.accept(4500));
        slot.bind(STOP, 6000);
        slot.bind(START, 6900);
        assertFalse(slot.accept(7100));
        assertTrue(slot.accept(7400));
        slot.bind(SKIP, 9000);
        slot.bind(CANCEL, 9700);
        assertFalse(slot.accept(9780));
    }

    @Test public void recordingCommandsExpireOnRetargetFinishAndRecordingReplacement() throws Exception {
        state.put("phase", "listening").put("active", active);
        active.put("recording", recording);
        actions.put("canRetarget", true).put("canSend", true).put("canSetKeepListening", true).put("canStop", true);
        Frame first = frame();
        assertEquals("New", first.view().title());
        assertEquals(HOLD, first.view().secondary());
        assertEquals(CANCEL, first.view().stop());
        assertEquals(SEND, first.view().primary());
        assertTrue(first.view().allows(HOME));
        assertTrue(first.view().picking());
        assertFalse(first.view().checking().allows(SEND));
        assertEquals(OPEN_THREAD, first.view().checking().body());
        assertTrue(first.view().checking().allows(CANCEL));
        recording.put("keepListening", true);
        Frame held = Frame.from(first, state, "session", null, 0, false);
        assertFalse(held.accepts(first.token(), HOLD));
        assertTrue(held.view().allows(RELEASE));
        active.put("recognitionThreadId", "changed");
        Frame moved = Frame.from(held, state, "session", null, 0, false);
        assertFalse(moved.accepts(held.token(), OPEN_THREAD));
        assertFalse(moved.accepts(held.token(), SEND));
        recording.put("id", "replacement");
        Frame next = Frame.from(moved, state, "session", null, 0, false);
        assertFalse(next.accepts(moved.token(), CANCEL));
        state.put("phase", "recognizing");
        NativeVoiceWidgetState finishing = Frame.from(next, state, "session", null, 0, false).view();
        assertFalse(finishing.picking());
        assertFalse(finishing.allows(HOME));
        assertEquals(CANCEL, finishing.stop());
        assertNull(finishing.primary());
    }
}
