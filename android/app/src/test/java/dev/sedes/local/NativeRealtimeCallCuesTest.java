package dev.sedes.local;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;

public final class NativeRealtimeCallCuesTest {
    @Test public void cuesDrainBeforeEnablingMediaAndBeforeReleasingCallAudio() {
        List<String> events = new ArrayList<>();
        NativeRealtimeCallCues cues = new NativeRealtimeCallCues(125, (kind, gain, mayPlay) -> {
            assertEquals(125, gain);
            assertTrue(mayPlay.getAsBoolean());
            events.add(kind.name());
            events.add(kind.name() + " drained");
        });
        cues.start(() -> true, () -> events.add("enable media"));
        cues.start(() -> true, () -> events.add("enable media again"));
        cues.finish(() -> true, () -> true, () -> events.add("stop media"), () -> events.add("release call audio"));
        assertEquals(List.of("START", "START drained", "enable media", "stop media",
            "FAILURE", "FAILURE drained", "release call audio"), events);
    }

    @Test public void revokingAuthorizationDuringTheStartCueKeepsTheMicrophoneClosed() {
        AtomicBoolean authorized = new AtomicBoolean(true);
        List<String> events = new ArrayList<>();
        NativeRealtimeCallCues cues = new NativeRealtimeCallCues(100, (kind, gain, mayPlay) -> {
            assertEquals(NativeVoiceCue.Kind.START, kind);
            authorized.set(false);
            assertFalse(mayPlay.getAsBoolean());
        });
        cues.start(authorized::get, () -> events.add("enable media"));
        cues.finish(() -> false, () -> false, () -> events.add("stop media"), () -> events.add("release call audio"));
        assertEquals(List.of("stop media", "release call audio"), events);
    }

    @Test public void disabledCuesReleaseAudioWithoutWaitingForTheEndReason() {
        List<String> events = new ArrayList<>();
        NativeRealtimeCallCues cues = new NativeRealtimeCallCues(0, (kind, gain, mayPlay) -> events.add(kind.name()));
        cues.start(() -> true, () -> events.add("enable media"));
        cues.finish(() -> {
            events.add("confirm inactivity");
            return true;
        }, () -> true, () -> events.add("stop media"), () -> events.add("release call audio"));
        assertEquals(List.of("enable media", "stop media", "release call audio"), events);
    }

    @Test public void losingFocusBeforeHangupSkipsTheEndCue() {
        List<String> events = new ArrayList<>();
        AtomicBoolean ownsFocus = new AtomicBoolean(true);
        NativeRealtimeCallCues cues = new NativeRealtimeCallCues(100, (kind, gain, mayPlay) -> events.add(kind.name()));
        cues.start(() -> true, () -> events.add("enable media"));
        cues.finish(() -> {
            events.add("confirm inactivity");
            return true;
        }, ownsFocus::get, () -> {
            events.add("stop media");
            ownsFocus.set(false);
        }, () -> events.add("release call audio"));
        assertEquals(List.of("START", "enable media", "stop media", "release call audio"), events);
    }

    @Test public void losingFocusWhileWaitingForTheEndReasonSkipsTheEndCue() {
        List<String> events = new ArrayList<>();
        AtomicBoolean ownsFocus = new AtomicBoolean(true);
        NativeRealtimeCallCues cues = new NativeRealtimeCallCues(100, (kind, gain, mayPlay) -> events.add(kind.name()));
        cues.start(() -> true, () -> events.add("enable media"));
        cues.finish(() -> {
            events.add("confirm inactivity");
            ownsFocus.set(false);
            return true;
        }, ownsFocus::get, () -> events.add("stop media"), () -> events.add("release call audio"));
        assertEquals(List.of("START", "enable media", "stop media", "confirm inactivity", "release call audio"), events);
    }

    @Test public void waitsForTheInactivityReasonAfterStoppingMediaAndBeforeReleasingTheRoute() {
        List<String> events = new ArrayList<>();
        NativeRealtimeCallCues cues = new NativeRealtimeCallCues(125, (kind, gain, mayPlay) -> {
            assertEquals(125, gain);
            events.add(kind.name());
        });
        cues.start(() -> true, () -> events.add("enable media"));
        cues.finish(() -> {
            events.add("confirm inactivity");
            return true;
        }, () -> true, () -> events.add("stop media"), () -> events.add("release call audio"));
        assertEquals(List.of("START", "enable media", "stop media", "confirm inactivity",
            "FAILURE", "release call audio"), events);
    }

    @Test public void anAudioFailureSkipsTheEndCueEvenWhenFocusIsHeld() {
        List<String> events = new ArrayList<>();
        NativeRealtimeCallCues cues = new NativeRealtimeCallCues(100, (kind, gain, mayPlay) -> events.add(kind.name()));
        cues.start(() -> true, () -> events.add("enable media"));
        cues.finish(() -> false, () -> true, () -> events.add("stop media"), () -> events.add("release call audio"));
        assertEquals(List.of("START", "enable media", "stop media", "release call audio"), events);
    }
}
