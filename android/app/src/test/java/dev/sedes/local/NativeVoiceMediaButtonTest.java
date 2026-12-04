package dev.sedes.local;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONObject;
import org.junit.Test;

public final class NativeVoiceMediaButtonTest {
    @Test public void headsetPressEndsOnlyAnActiveRealtimeCall() {
        JSONObject active = state("realtime", true, "active");
        assertEquals(NativeVoiceRuntimeService.REALTIME_HEADSET_END, NativeVoiceRuntimeService.mediaActionForState(active, "headset"));
        NativeVoiceJson.put(active.optJSONObject("realtime"), "standby", true);
        assertEquals(NativeVoiceRuntimeService.REALTIME_HEADSET_END, NativeVoiceRuntimeService.mediaActionForState(active, "headset"));
        assertNull(NativeVoiceRuntimeService.mediaActionForState(active, "headset_stop"));
        assertNull(NativeVoiceRuntimeService.mediaActionForState(active, "headset_skip"));
        for (String phase : new String[] { "idle", "connecting", "ending" }) {
            assertNull(NativeVoiceRuntimeService.mediaActionForState(state("realtime", true, phase), "headset"));
        }
        JSONObject remote = state("realtime", true, "idle");
        NativeVoiceJson.put(remote.optJSONObject("realtime"), "otherCall", NativeVoiceJson.object("phase", "active"));
        assertNull(NativeVoiceRuntimeService.mediaActionForState(remote, "headset"));
    }

    @Test public void disabledHeadsetControlsAndOffModeIgnoreMediaActions() {
        assertNull(NativeVoiceRuntimeService.mediaActionForState(state("realtime", false, "active"), "headset"));
        assertNull(NativeVoiceRuntimeService.mediaActionForState(state("off", true, "idle"), "headset"));
        for (String mode : new String[] { "input", "speak" }) {
            assertNull(NativeVoiceRuntimeService.mediaActionForState(state(mode, false, "idle"), "headset"));
        }
    }

    @Test public void inputAndSpeakStillUseTheirRecordingAndPlaybackActions() {
        for (String mode : new String[] { "input", "speak" }) {
            JSONObject speech = state(mode, true, "idle");
            for (String action : new String[] { "headset", "headset_stop", "headset_skip" }) {
                assertEquals(action, NativeVoiceRuntimeService.mediaActionForState(speech, action));
            }
        }
    }

    private static JSONObject state(String mode, boolean headsetControls, String callPhase) {
        return NativeVoiceJson.object(
            "settings", NativeVoiceJson.object("audioMode", mode, "headsetControls", headsetControls),
            "realtime", NativeVoiceJson.object("phase", callPhase));
    }
}
