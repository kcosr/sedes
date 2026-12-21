package dev.sedes.local;

import static android.media.AudioManager.*;
import static dev.sedes.local.NativeVoiceFocus.*;
import static org.junit.Assert.*;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public final class NativeVoiceFocusTest {
    @Test public void callMediaFollowsTheLatestFocusWithoutOverridingUserMute() {
        NativeVoiceFocus focus = NORMAL.changed(AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK);
        assertTrue(focus.allowsOutput());
        assertEquals(0.35f, focus.volume(), 0f);
        assertTrue(focus.callCapture(false));
        assertFalse(focus.callCapture(true));

        focus = focus.changed(AUDIOFOCUS_LOSS_TRANSIENT);
        assertFalse(focus.allowsOutput());
        assertFalse(focus.callCapture(false));
        assertEquals(PAUSED, focus.changed(AUDIOFOCUS_LOSS_TRANSIENT));
        assertEquals(DUCKED, focus.changed(AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK));
        focus = focus.changed(AUDIOFOCUS_GAIN);
        assertTrue(focus.allowsOutput());
        assertEquals(1f, focus.volume(), 0f);
        assertTrue(focus.callCapture(false));
        assertFalse(focus.callCapture(true));
    }

    @Test public void onlySilencingDuringAnInterruptionBecomesAQuietExternalStop() {
        for (NativeVoiceFocus focus : List.of(PAUSED, DUCKED)) {
            assertEquals("audio_focus_lost", focus.captureFailure("microphone_silenced"));
            assertEquals("microphone_device_unavailable", focus.captureFailure("microphone_device_unavailable"));
            assertEquals("microphone_silenced", focus.changed(AUDIOFOCUS_GAIN).captureFailure("microphone_silenced"));
        }
    }

    @Test public void permanentLossCannotBeUndoneByALateCallback() {
        for (NativeVoiceFocus state : NativeVoiceFocus.values()) {
            NativeVoiceFocus lost = state.changed(AUDIOFOCUS_LOSS);
            assertEquals(LOST, lost);
            assertFalse(lost.allowsOutput());
            assertFalse(lost.callCapture(false));
            assertEquals(LOST, lost.changed(AUDIOFOCUS_GAIN));
            assertEquals(LOST, lost.changed(AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK));
        }
    }

    @Test public void transientLossDuringHangupSuppressesTheToneAndStillReleasesAudio() {
        AtomicReference<NativeVoiceFocus> focus = new AtomicReference<>(NORMAL);
        List<String> events = new ArrayList<>();
        NativeRealtimeCallCues cues = new NativeRealtimeCallCues(100, (kind, gain, mayPlay) -> events.add(kind.name()));
        cues.start(() -> true, () -> events.add("media"));
        cues.finish(() -> true, () -> focus.get().allowsOutput(),
            () -> focus.set(PAUSED), () -> events.add("release"));
        assertEquals(List.of("START", "media", "release"), events);
    }
}
