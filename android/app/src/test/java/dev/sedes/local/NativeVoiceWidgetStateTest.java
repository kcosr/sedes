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

    private Frame frame() { return Frame.from(null, state, "session", "viewed", false); }

    @Test public void modeKeyTracksTheShownConnectionAndCallIndependentlyOfRecordingControls() throws Exception {
        JSONObject call = object("phase", "idle", "generation", 1);
        state.put("identity", "bound").put("settingsRevision", 5).put("realtime", call);
        Frame initial = frame();
        String key = initial.menu().key();
        assertTrue(initial.checking().ownsMenu(key));
        state.getJSONObject("nextRecordingTarget").put("threadTitle", "Renamed");
        assertTrue(Frame.from(initial, state, "session", "viewed", false).ownsMenu(key));
        state.put("settingsRevision", 6);
        Frame changed = Frame.from(initial, state, "session", "viewed", false);
        assertFalse(changed.ownsMenu(key));
        assertTrue(changed.accepts(initial.token(), START));
        assertNull(Frame.from(changed, state, null, null, false).menu());
        settings.put("audioMode", "off");
        state.put("readiness", "off");
        Frame off = Frame.from(changed, state, null, null, false);
        assertEquals("off", off.menu().mode());
        assertEquals(R.drawable.voice_overlay_bar_power, off.indicator().icon());
        settings.put("audioMode", "realtime");
        call.put("otherCall", object("phase", "active"));
        Frame idle = Frame.from(off, state, null, null, false);
        assertFalse(idle.ownsMenu(off.menu().key()));
        assertFalse(idle.indicator().active());
        call.put("phase", "active").put("generation", 2);
        Frame active = Frame.from(idle, state, null, null, false);
        assertFalse(active.ownsMenu(idle.menu().key()));
        assertEquals(R.color.voice_overlay_call, active.indicator().accentColor());
        assertEquals(MUTE, active.view().primary());
        assertTrue(active.acceptsCall(active.menu().key(), HANG_UP));
        assertFalse(active.acceptsCall(idle.menu().key(), HANG_UP));
        call.put("muted", true).put("standby", true);
        Frame muted = Frame.from(active, state, null, null, false);
        assertTrue(muted.ownsMenu(active.menu().key()));
        assertEquals(R.drawable.camera_mic_off, muted.indicator().icon());
        assertEquals(R.color.voice_overlay_standby, muted.indicator().accentColor());
        state.put("connectionGeneration", 2);
        assertFalse(Frame.from(muted, state, null, null, false).ownsMenu(muted.menu().key()));
        state.put("identity", JSONObject.NULL);
        assertNull(Frame.from(muted, state, null, null, false).menu());
    }

    @Test public void handsFreeKeepsItsAccentAndShowsPlaybackOnTheBadge() throws Exception {
        active.put("continuous", true);
        state.put("phase", "speaking").put("active", active);
        NativeVoiceIndicator playing = frame().checking().indicator();
        assertEquals(R.color.voice_overlay_playback, playing.signalColor());
        assertEquals(R.color.voice_overlay_bar_hands_free, playing.accentColor());
        active.put("continuous", false).put("recording", recording);
        state.put("phase", "listening");
        NativeVoiceIndicator listening = frame().indicator();
        assertEquals(R.color.voice_bar_recording, listening.accentColor());
        assertEquals(R.drawable.camera_mic, listening.icon());
    }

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
        assertFalse(Frame.from(f, state, "session", null, false).accepts(f.token(), START));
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

    @Test public void launcherChecksAvailabilityOnTapAndScopesAllControlsToTheCurrentLocalCall() throws Exception {
        JSONObject call = object("phase", "idle", "generation", 2, "availability", "unknown");
        state.put("identity", "bound").put("realtime", call).put("clientConnectionToken", "client");
        settings.put("audioMode", "realtime");
        Frame idle = Frame.from(null, state, null, null, false);
        String key = idle.menu().key();
        assertTrue(idle.acceptsCall(key, CALL_THREAD));
        assertTrue(idle.acceptsCall(key, CALL_GPT));
        assertFalse(idle.accepts(key, CALL_GPT));
        assertFalse(idle.acceptsCall(idle.token(), CALL_GPT));
        settings.put("voiceThreadId", JSONObject.NULL);
        assertNull(frame().view().primary());
        assertEquals(CALL_GPT, frame().view().secondary());
        state.put("clientConnectionToken", JSONObject.NULL);
        assertEquals(OPEN, frame().view().primary());
        state.put("clientConnectionToken", "client");
        call.put("otherCall", object("phase", "active", "deviceName", "Laptop"));
        assertEquals("Call active on Laptop", frame().view().status());
        assertFalse(frame().view().allows(CALL_GPT));
        call.remove("otherCall");
        call.put("phase", "connecting").put("generation", 3).put("target", object("kind", "responses"));
        Frame connecting = Frame.from(idle, state, null, null, false);
        assertFalse(connecting.acceptsCall(key, CALL_GPT));
        assertTrue(connecting.acceptsCall(connecting.menu().key(), HANG_UP));
        assertFalse(connecting.view().allows(MUTE));
        call.put("phase", "active").put("videoAvailable", true);
        Frame live = Frame.from(connecting, state, null, null, false);
        String liveKey = live.menu().key();
        assertTrue(live.acceptsCall(liveKey, CAMERA));
        assertTrue(live.acceptsCall(liveKey, MUTE));
        call.put("videoSharing", true).put("muted", true);
        Frame changed = Frame.from(live, state, null, null, false);
        assertTrue(changed.acceptsCall(liveKey, STOP_CAMERA));
        assertTrue(changed.acceptsCall(liveKey, UNMUTE));
        assertFalse(changed.acceptsCall(liveKey, CAMERA));
        call.put("generation", 4);
        assertFalse(Frame.from(changed, state, null, null, false).acceptsCall(liveKey, HANG_UP));
        call.put("phase", "ending");
        assertFalse(frame().view().allows(HANG_UP));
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
        Frame cold = Frame.from(prior, state, null, null, false);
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
        Frame updated = Frame.from(original, state, "session", null, false);
        assertEquals("Renamed", updated.view().title());
        assertTrue(updated.accepts(original.token(), START));
        assertFalse(Frame.from(original, state, "new-session", null, false).accepts(original.token(), START));
        assertFalse(frame().accepts(original.token(), HOME));
        for (String key : new String[] { "connectionGeneration", "idleTargetRevision" }) {
            long old = state.getLong(key);
            state.put(key, old + 1);
            assertFalse(Frame.from(original, state, "session", null, false).accepts(original.token(), START));
            state.put(key, old);
        }
        state.put("nextRecordingTarget", JSONObject.NULL);
        assertFalse(Frame.from(original, state, "session", null, false).accepts(original.token(), START));
    }

    @Test public void longPressFollowsTheCurrentRecordingAndNeverTogglesKeepListening() throws Exception {
        Frame idle = frame();
        assertEquals(START_HANDS_FREE, idle.view().longPress());
        assertTrue(idle.accepts(idle.token(), START_HANDS_FREE));
        state.put("phase", "listening").put("active", active);
        recording.put("keepListening", true);
        active.put("recording", recording);
        actions.put("canSend", true).put("canSetKeepListening", true);
        Frame first = Frame.from(idle, state, "session", null, false);
        assertFalse(first.accepts(idle.token(), START_HANDS_FREE));
        assertTrue(first.accepts(first.token(), ENABLE_HANDS_FREE));
        assertNull(first.view().checking().longPress());
        active.put("continuous", true);
        Frame loop = Frame.from(first, state, "session", null, false);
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

    @Test public void pendingHoldKeepsPickerButRefusesNewSelectionsUntilAcknowledged() throws Exception {
        state.put("phase", "listening").put("active", active);
        active.put("recording", recording);
        actions.put("canRetarget", true);
        Frame first = Frame.from(null, state, "session", "last", false);
        actions.put("canRetarget", false);
        Frame busy = Frame.from(first, state, "session", "last", true);
        assertTrue(busy.ownsPicker(first.token()));
        assertFalse(busy.accepts(first.token(), PICK));
        assertFalse(busy.accepts(first.token(), HOME));
        actions.put("canRetarget", true);
        Frame done = Frame.from(busy, state, "session", "last", false);
        assertTrue(done.accepts(first.token(), PICK));
        state.put("phase", "recognizing");
        Frame finished = Frame.from(done, state, "session", "last", true);
        assertFalse(finished.ownsPicker(first.token()));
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

        NativeVoiceControls.Tap call = new NativeVoiceControls.Tap();
        call.bind(CALL_GPT, 0);
        assertTrue(call.accept(50));
        call.bind(HANG_UP, 3000);
        assertFalse(call.accept(3450));
        call.bind(HANG_UP, 3460);
        assertTrue(call.accept(3500));
        call.bind(CAMERA, 5000);
        call.bind(STOP_CAMERA, 7000);
        assertFalse(call.accept(7499));
        assertTrue(call.accept(7500));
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
        Frame held = Frame.from(first, state, "session", null, false);
        assertFalse(held.accepts(first.token(), HOLD));
        assertTrue(held.view().allows(RELEASE));
        active.put("recognitionThreadId", "changed");
        Frame moved = Frame.from(held, state, "session", null, false);
        assertFalse(moved.accepts(held.token(), OPEN_THREAD));
        assertFalse(moved.accepts(held.token(), SEND));
        recording.put("id", "replacement");
        Frame next = Frame.from(moved, state, "session", null, false);
        assertFalse(next.accepts(moved.token(), CANCEL));
        state.put("phase", "recognizing");
        NativeVoiceWidgetState finishing = Frame.from(next, state, "session", null, false).view();
        assertFalse(finishing.picking());
        assertFalse(finishing.allows(HOME));
        assertEquals(CANCEL, finishing.stop());
        assertNull(finishing.primary());
    }
}
