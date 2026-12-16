package dev.sedes.local;

import static android.media.AudioDeviceInfo.*;
import static dev.sedes.local.NativeVoiceDuplex.plan;
import static org.junit.Assert.*;
import java.util.List;
import org.junit.Test;

public class NativeVoiceDuplexTest {
    private static final NativeVoiceInput PHONE = new NativeVoiceInput(TYPE_BUILTIN_MIC, null, "Phone");
    private static final NativeVoiceInput SPEAKER = new NativeVoiceInput(TYPE_BUILTIN_SPEAKER, null, "Phone");
    private static final NativeVoiceInput CLASSIC = new NativeVoiceInput(TYPE_BLUETOOTH_A2DP, "AA", "Stereo");
    private static final NativeVoiceInput CALL = new NativeVoiceInput(TYPE_BLUETOOTH_SCO, "AA", "Calls");
    private static final NativeVoiceInput LE = new NativeVoiceInput(TYPE_BLE_HEADSET, "BB", "Headset");
    private static final NativeVoiceInput LE_SPEAKER = new NativeVoiceInput(TYPE_BLE_SPEAKER, "CC", "Speaker");

    @Test public void automaticUsesPhoneForMediaOnlySpeakersWithoutSelectingAnUnrelatedHeadset() {
        NativeVoiceInput other = new NativeVoiceInput(TYPE_BLUETOOTH_SCO, "ZZ", "Other");
        for (NativeVoiceInput output : List.of(CLASSIC, LE_SPEAKER)) {
            assertTrue(plan(null, output, List.of(SPEAKER)).split());
            assertTrue(plan(null, output, List.of(other, SPEAKER)).split());
        }
    }

    @Test public void prefersPairedHeadsetsButExplicitBuiltInMicRetainsMediaAudio() {
        List<NativeVoiceInput> calls = List.of(SPEAKER, CALL, LE);
        assertEquals(1, plan(null, CLASSIC, calls).communicationIndex());
        assertEquals(1, plan(null, CALL, calls).communicationIndex());
        assertNull(plan(PHONE, CALL, calls));
        assertEquals(2, plan(null, LE, calls).communicationIndex());
        for (NativeVoiceInput output : List.of(CLASSIC, LE, LE_SPEAKER))
            assertTrue(plan(PHONE, output, calls).split());
        assertEquals(0, plan(PHONE, SPEAKER, calls).communicationIndex());
        assertEquals(0, plan(null, SPEAKER, calls).communicationIndex());
    }

    @Test public void newlyAvailableCallProfileReplacesOnlyAutomaticMediaMonitoring() {
        List<NativeVoiceInput> before = List.of(SPEAKER), after = List.of(SPEAKER, CALL);
        assertTrue(plan(null, CLASSIC, before).split());
        assertEquals(1, plan(null, CLASSIC, after).communicationIndex());
        assertTrue(plan(PHONE, CLASSIC, after).split());
    }

    @Test public void explicitHeadsetMustBePresentAndUniqueEvenWithAnotherMediaRoute() {
        assertEquals(1, plan(CALL, LE_SPEAKER, List.of(SPEAKER, CALL)).communicationIndex());
        assertEquals(0, plan(LE, null, List.of(LE, CALL)).communicationIndex());
        assertNull(plan(CALL, CLASSIC, List.of(LE)));
        assertNull(plan(CALL, CLASSIC, List.of(CALL, CALL)));
    }

    @Test public void uncertainIdentityDoesNotSilentlyChangeTheMicrophone() {
        NativeVoiceInput hidden = new NativeVoiceInput(TYPE_BLUETOOTH_A2DP, null, "Headset");
        NativeVoiceInput hiddenCall = new NativeVoiceInput(TYPE_BLUETOOTH_SCO, null, "Headset");
        assertEquals(0, plan(null, hidden, List.of(hiddenCall)).communicationIndex());
        assertNull(plan(null, hidden, List.of(CALL)));
        assertNull(plan(null, CLASSIC, List.of(hiddenCall)));
        assertNull(plan(null, hidden, List.of(hiddenCall, hiddenCall)));
        assertNull(plan(null, LE, List.of(SPEAKER)));
        assertTrue(plan(PHONE, hidden, List.of(CALL)).split());
    }

    @Test public void noRouteOrUnsupportedInputAndOutputStayUnarmed() {
        NativeVoiceInput wired = new NativeVoiceInput(TYPE_WIRED_HEADSET, null, "Wired");
        assertNull(plan(null, null, List.of(SPEAKER)));
        assertNull(plan(null, SPEAKER, List.of(CALL)));
        assertNull(plan(null, wired, List.of(wired)));
        assertNull(plan(PHONE, wired, List.of(SPEAKER)));
        assertNull(plan(wired, CLASSIC, List.of(CALL)));
    }
}
