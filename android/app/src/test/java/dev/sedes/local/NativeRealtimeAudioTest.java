package dev.sedes.local;

import static android.media.AudioDeviceInfo.*;
import static dev.sedes.local.NativeRealtimePhoneMic.*;
import static dev.sedes.local.NativeRealtimePhoneMic.Result.*;
import static dev.sedes.local.NativeVoiceFocus.*;
import static org.junit.Assert.*;

import android.media.AudioAttributes;
import android.media.MediaRecorder;
import java.util.List;
import org.junit.Test;

public final class NativeRealtimeAudioTest {
    @Test public void callGainScalesOnlyIncomingSpeechAndComposesWithFocus() {
        NativeRealtimeAudio initial = NativeRealtimeAudio.from(NativeVoiceSettings.defaults().patch(0,
            NativeVoiceJson.object("cueGain", 35, "ttsGain", 10)));
        assertEquals(AudioAttributes.USAGE_VOICE_COMMUNICATION, initial.usage());
        assertEquals(MediaRecorder.AudioSource.VOICE_COMMUNICATION, initial.source());
        assertEquals(1, initial.volume(NORMAL), 0);
        NativeRealtimeAudio boosted = initial.withGain(200);
        assertEquals(0.7, boosted.volume(DUCKED), 0.000001);
        assertEquals(2, boosted.volume(NORMAL), 0);
        assertEquals(35, boosted.cueGain());
        assertEquals(0, boosted.withGain(0).volume(NORMAL), 0);
        assertTrue(NORMAL.callCapture(false));
    }

    @Test public void mediaRouteAndTonesAreFixedAcrossGainChanges() {
        NativeRealtimeAudio audio = NativeRealtimeAudio.from(NativeVoiceSettings.defaults().patch(0,
            NativeVoiceJson.object("realtimeAudioRouting", "media_phone_mic", "realtimeGain", 145, "recognitionCues", false)));
        assertEquals(new NativeRealtimeAudio(0, 145, true), audio);
        assertEquals(AudioAttributes.USAGE_MEDIA, audio.withGain(42).usage());
        assertEquals(MediaRecorder.AudioSource.VOICE_RECOGNITION, audio.withGain(42).source());
    }

    @Test public void onlyANewPhoneRecordingCanOpenTheGateAndItsSessionIsPinned() {
        Input other = new Input(123, TYPE_BUILTIN_MIC, false), phone = new Input(456, TYPE_BUILTIN_MIC, false);
        Input competitor = new Input(789, TYPE_BUILTIN_MIC, false);
        Capture capture = new Capture(List.of(other), 0);
        assertEquals(PENDING, capture.check(List.of(other), 1));
        assertEquals(VERIFIED, capture.check(List.of(other, phone), 2));
        assertEquals(VERIFIED, capture.check(List.of(competitor, phone), 20_000));
        assertEquals(PENDING, capture.check(List.of(competitor), 21_000));
        assertEquals(INVALID, capture.check(List.of(competitor), 23_000));
    }

    @Test public void temporarySilencingGetsAFreshBoundedWaitWhileReroutingAwayFromThePhoneFailsImmediately() {
        Input phone = new Input(456, TYPE_BUILTIN_MIC, false);
        Input silent = new Input(456, TYPE_BUILTIN_MIC, true);
        Input unknown = new Input(456, TYPE_UNKNOWN, false);
        Capture capture = new Capture(List.of(), 0);
        assertEquals(PENDING, capture.check(List.of(silent), 100));
        assertEquals(VERIFIED, capture.check(List.of(phone), 500));
        assertEquals(PENDING, capture.check(List.of(silent), 10_000));
        assertEquals(PENDING, capture.check(List.of(unknown), 11_000));
        assertEquals(VERIFIED, capture.check(List.of(phone), 11_500));
        assertEquals(PENDING, capture.check(List.of(silent), 12_000));
        assertEquals(PENDING, capture.check(List.of(silent), 13_999));
        assertEquals(SILENCED, capture.check(List.of(silent), 14_000));
        Capture resumed = new Capture(List.of(), 20_000);
        assertEquals(PENDING, resumed.check(List.of(silent), 20_001));
        assertEquals(VERIFIED, resumed.check(List.of(phone), 20_500));
        assertEquals(INVALID, resumed.check(List.of(new Input(456, TYPE_USB_HEADSET, false)), 20_501));
    }

    @Test public void neverAssumeACompetingRecordingIsOursWhenTheSourceIsAmbiguous() {
        Input phone = new Input(1, TYPE_BUILTIN_MIC, false);
        for (Input input : List.of(new Input(2, TYPE_BUILTIN_MIC, true), new Input(2, TYPE_USB_HEADSET, false),
            new Input(2, TYPE_BUILTIN_MIC, false))) {
            Capture capture = new Capture(List.of(), 0);
            assertEquals(INVALID, capture.check(List.of(phone, input), 10));
        }
        assertEquals(INVALID, new Capture(List.of(), 0).check(List.of(new Input(0, TYPE_BUILTIN_MIC, false)), 10));
        assertEquals(INVALID, new Capture(List.of(), 0).check(List.of(), 2_000));
    }
}
