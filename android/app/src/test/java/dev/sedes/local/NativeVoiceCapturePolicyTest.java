package dev.sedes.local;

import static org.junit.Assert.*;
import java.util.Arrays;
import org.junit.Test;

public class NativeVoiceCapturePolicyTest {
    @Test public void confirmedInterruptionCannotTimeOutWithinQuietPreRoll() {
        NativeVoiceCapturePolicy policy = new NativeVoiceCapturePolicy(100, 5000, 100, NativeVoiceEnvironment.Preset.LOUD);
        policy.confirmSpeechThrough(5 * NativeVoiceCapturePolicy.FRAME_SAMPLES);
        assertTrue(policy.sawSpeech());
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(500)));
        for (int i = 0; i < 3; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(0)));
    }
    @Test public void fullInterruptionHistoryDoesNotSpendTheShortestCompletionLimit() {
        NativeVoiceCapturePolicy policy = new NativeVoiceCapturePolicy(1000, 1000, 200, NativeVoiceEnvironment.Preset.QUIET);
        policy.confirmSpeechThrough(NativeVoiceCapturePolicy.SAMPLE_RATE);
        for (int i = 0; i < 10; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        for (int i = 0; i < 9; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(1000)));
        assertEquals(NativeVoiceCapturePolicy.End.MAX_DURATION, policy.accept(frame(1000)));
    }
    @Test public void environmentChangesOnlyTheLevelThatKeepsDictationOpen() {
        assertThresholds(NativeVoiceEnvironment.Preset.QUIET, 132);
        assertThresholds(NativeVoiceEnvironment.Preset.EVERYDAY, 164);
        assertThresholds(NativeVoiceEnvironment.Preset.LOUD, 263);
    }
    private static void assertThresholds(NativeVoiceEnvironment.Preset preset, int minimum) {
        NativeVoiceCapturePolicy policy = new NativeVoiceCapturePolicy(200, 5000, 800, preset);
        policy.accept(frame(393));
        assertFalse(policy.sawSpeech());
        policy.accept(frame(394));
        assertTrue(policy.sawSpeech());
        for (int i = 0; i < 7; i++) policy.accept(frame(minimum - 1));
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(-minimum)));
        for (int i = 0; i < 7; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(minimum - 1)));
        assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(minimum - 1)));
    }
    @Test public void preferencesRoundTripAndRejectStaleOrUnknownChoices() {
        NativeVoiceEnvironment initial = NativeVoiceEnvironment.defaults();
        assertEquals(NativeVoiceEnvironment.Preset.QUIET, initial.preset());
        NativeVoiceEnvironment selected = initial.patch(0, "everyday").patch(1, "loud");
        assertEquals(2L, selected.revision());
        assertEquals(NativeVoiceEnvironment.Preset.LOUD, selected.preset());
        assertEquals(selected, NativeVoiceEnvironment.fromRecord(selected.record()));
        assertThrows(IllegalArgumentException.class, () -> selected.patch(2, "other"));
        assertThrows(IllegalStateException.class, () -> selected.patch(1, "quiet"));
    }
    @Test public void silenceEndsByAudioDurationRegardlessOfDeliverySpeed() {
        NativeVoiceCapturePolicy policy = policy(1000, 5000, 500);
        for (int i = 0; i < 9; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.NO_SPEECH, policy.accept(frame(0)));
        assertFalse(policy.sawSpeech());
        assertEquals(24000, policy.samples());
        assertEquals(NativeVoiceCapturePolicy.End.NO_SPEECH, policy.accept(frame(1000)));
        assertEquals("A terminal recording never consumes later capture", 24000, policy.samples());
    }
    @Test public void continuousNavigationResetsOnlyThePreSpeechDeadline() {
        NativeVoiceCapturePolicy policy = policy(300, 5000, 200);
        policy.accept(frame(0)); policy.accept(frame(0));
        assertTrue(policy.awaitTargetBeforeSpeech());
        for (int i = 0; i < 40; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        policy.targetReady();
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.NO_SPEECH, policy.accept(frame(0)));
        assertEquals(108000, policy.samples()); assertFalse(policy.awaitTargetBeforeSpeech());

        policy = policy(300, 5000, 200);
        byte[] half = Arrays.copyOf(frame(1000), NativeVoiceCapturePolicy.FRAME_SAMPLES);
        policy.accept(half);
        assertTrue(policy.awaitTargetBeforeSpeech());
        policy.accept(half);
        assertFalse("Navigation preserves a partly observed onset", policy.awaitTargetBeforeSpeech());
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertFalse(policy.awaitTargetBeforeSpeech());
        assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(0)));

        policy = policy(300, 5000, 200);
        policy.setHeld(true); assertTrue(policy.awaitTargetBeforeSpeech());
        policy.accept(frame(1000)); assertFalse(policy.awaitTargetBeforeSpeech());
    }
    @Test public void onsetThresholdDistinguishesQuietInputAndSignedSpeech() {
        for (int amplitude : new int[] { 393, -393 }) {
            NativeVoiceCapturePolicy policy = policy(100, 5000, 100);
            assertEquals(NativeVoiceCapturePolicy.End.NO_SPEECH, policy.accept(frame(amplitude)));
            assertFalse(policy.sawSpeech());
        }
        for (int amplitude : new int[] { 394, -394, Short.MIN_VALUE, Short.MAX_VALUE }) {
            NativeVoiceCapturePolicy policy = policy(100, 5000, 100);
            assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(amplitude)));
            assertTrue(policy.sawSpeech());
            assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(0)));
        }
    }
    @Test public void quieterWordsResetTheFullSilenceIntervalOnlyAfterSpeechStarts() {
        for (int sign : new int[] { -1, 1 }) {
            NativeVoiceCapturePolicy policy = policy(1000, 5000, 800);
            assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(sign * 132)));
            assertFalse(policy.sawSpeech());
            assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(sign * 394)));
            for (int i = 0; i < 7; i++)
                assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(sign * 131)));
            assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(sign * 132)));
            for (int i = 0; i < 7; i++)
                assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(sign * 131)));
            assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(sign * 131)));
        }
    }
    @Test public void continuousModerateNoiseAfterSpeechRemainsBoundedByMaximumDuration() {
        NativeVoiceCapturePolicy policy = policy(1000, 1500, 800);
        policy.accept(frame(500));
        for (int i = 0; i < 14; i++)
            assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(200)));
        assertEquals(NativeVoiceCapturePolicy.End.MAX_DURATION, policy.accept(frame(200)));
    }
    @Test public void renewedSpeechResetsTrailingSilenceWithoutExtendingTheMaximum() {
        NativeVoiceCapturePolicy policy = policy(1000, 600, 300);
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(1000)));
        for (int i = 0; i < 2; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(1000)));
        for (int i = 0; i < 2; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.MAX_DURATION, policy.accept(frame(1000)));
        assertEquals(24000 * 7 / 10, policy.samples());
    }
    @Test public void arbitraryWholeSampleChunksUseTheSameFramesAndDeadlines() {
        NativeVoiceCapturePolicy policy = policy(1000, 5000, 100);
        byte[] speech = frame(1000);
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(Arrays.copyOfRange(speech, 0, 998)));
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(Arrays.copyOfRange(speech, 998, speech.length)));
        assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(0)));
        assertEquals(4800, policy.samples());
    }
    @Test public void heldCaptureHasNoTenMinuteOrSilenceEndpoint() {
        NativeVoiceCapturePolicy policy = policy(1000, 5000, 500);
        policy.setHeld(true);
        byte[] quiet = frame(0);
        for (int i = 0; i < 6001; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(quiet));
        assertEquals(6001L * NativeVoiceCapturePolicy.FRAME_SAMPLES, policy.samples());
        assertFalse(policy.sawSpeech());
        policy.setHeld(false);
        for (int i = 0; i < 9; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(quiet));
        assertEquals(NativeVoiceCapturePolicy.End.NO_SPEECH, policy.accept(quiet));
    }
    @Test public void leavingHeldStartsFreshSilenceAndCompletionClocksWithoutLosingSpeechEvidence() {
        NativeVoiceCapturePolicy policy = policy(100, 600, 300);
        policy.accept(frame(1000));
        policy.setHeld(true);
        for (int i = 0; i < 20; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        long previous = policy.samples();
        policy.setHeld(false);
        for (int i = 0; i < 2; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(0)));
        assertEquals(previous + 3L * NativeVoiceCapturePolicy.FRAME_SAMPLES, policy.samples());
        assertTrue(policy.sawSpeech());
    }
    @Test public void recognizedQuietSpeechCanSeedAFreshCompletionInterval() {
        NativeVoiceCapturePolicy policy = policy(100, 600, 300);
        policy.setHeld(true);
        policy.accept(frame(200));
        policy.setHeld(false);
        policy.resetTiming(true);
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(0)));
        assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(0)));
        assertFalse("Recognized text does not fabricate RMS evidence", policy.sawSpeech());
    }
    @Test public void knownSpeechAllowsQuieterContinuationWhenLeavingKeepListening() {
        NativeVoiceCapturePolicy policy = policy(100, 600, 100);
        policy.setHeld(true);
        policy.accept(frame(200));
        policy.setHeld(false);
        policy.resetTiming(true);
        assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame(200)));
        assertTrue(policy.sawSpeech());
        assertEquals(NativeVoiceCapturePolicy.End.SILENCE, policy.accept(frame(100)));
    }
    @Test public void anEndedRecordingCannotBeRevivedByAToggle() {
        NativeVoiceCapturePolicy policy = policy(100, 100, 100);
        assertEquals(NativeVoiceCapturePolicy.End.NO_SPEECH, policy.accept(frame(0)));
        try { policy.setHeld(true); fail("Revived ended capture"); }
        catch (IllegalStateException expected) { assertEquals("capture_already_ended", expected.getMessage()); }
    }
    @Test public void malformedSamplesAreRejected() {
        try { policy(1000, 1000, 100).accept(new byte[3]); fail("Accepted half a sample"); }
        catch (IllegalArgumentException expected) { assertEquals("invalid_capture_pcm", expected.getMessage()); }
    }
    @Test public void aLargeReadStopsExactlyAtTheEndpointSample() {
        NativeVoiceCapturePolicy policy = policy(1000, 5000, 100);
        assertEquals(NativeVoiceCapturePolicy.End.NO_SPEECH, policy.accept(new byte[48000 + 2000]));
        assertEquals("The runtime can trim a partial final read at this sample", 24000, policy.samples());
    }
    private static NativeVoiceCapturePolicy policy(int start, int completion, int silence) {
        return new NativeVoiceCapturePolicy(start, completion, silence, NativeVoiceEnvironment.Preset.QUIET);
    }
    private static byte[] frame(int amplitude) {
        byte[] pcm = new byte[NativeVoiceCapturePolicy.FRAME_SAMPLES * 2];
        for (int i = 0; i < pcm.length; i += 2) { pcm[i] = (byte) amplitude; pcm[i + 1] = (byte) (amplitude >> 8); }
        return pcm;
    }
}
