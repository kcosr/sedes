package dev.sedes.local;

import static dev.sedes.local.NativeVoiceInterruptionDetector.Change.*;
import static org.junit.Assert.*;
import java.util.ArrayDeque;
import java.util.Random;
import org.junit.Test;

public class NativeVoiceInterruptionDetectorTest {
    private final NativeVoiceInterruptionDetector detector = new NativeVoiceInterruptionDetector();
    private static byte[] tone(int hz, int amplitude, int rate) {
        return tone(hz, amplitude, rate, 0);
    }
    private static byte[] tone(int hz, int amplitude, int rate, int frameIndex) {
        byte[] frame = new byte[rate / 50 * 2];
        for (int i = 0; i < frame.length; i += 2) {
            int value = (int) (amplitude * Math.sin(Math.PI * hz * (i + frameIndex * frame.length) / rate));
            frame[i] = (byte) value; frame[i + 1] = (byte) (value >> 8);
        }
        return frame;
    }
    @Test public void confirmsOnlyAfterDuckingAndRetainsOneSecondInOrder() {
        ArrayDeque<byte[]> frames = new ArrayDeque<>();
        assertThrows(IllegalStateException.class, () -> detector.transferTo(frames));
        for (int i = 0; i < 100; i++) assertEquals(NONE, detector.accept(tone(120, 80, 24000)));
        byte[] first = tone(150, 2400, 24000);
        assertEquals(NONE, detector.accept(first));
        assertEquals(NONE, detector.accept(tone(150, 2500, 24000)));
        assertEquals(LOWER, detector.accept(tone(150, 2500, 24000)));
        for (int i = 0; i < 7; i++) assertEquals(NONE, detector.accept(tone(180, 3100, 24000)));
        byte[] last = tone(200, 2000, 24000);
        assertEquals(CONFIRM, detector.accept(last));
        detector.transferTo(frames);
        assertEquals(50, frames.size());
        assertSame(first, frames.toArray()[39]); assertSame(last, frames.getLast());
    }
    @Test public void aShortCandidateRestoresVolumeAndAllowsTheNextAttempt() {
        for (int n = 0; n < 2; n++) {
            assertEquals(NONE, detector.accept(tone(180, 2000, 24000)));
            assertEquals(NONE, detector.accept(tone(180, 2000, 24000)));
            assertEquals(LOWER, detector.accept(tone(180, 2000, 24000)));
            for (int i = 1; i <= 30; i++) assertEquals(i == 20 ? RESTORE : NONE, detector.accept(tone(0, 0, 24000)));
            assertThrows(IllegalStateException.class, () -> detector.transferTo(new ArrayDeque<>()));
        }
    }
    @Test public void rejectsDelayedPlaybackAtDifferentRateAndGainButAcceptsNewSpeech() {
        byte[] output = tone(200, 11000, 16000);
        for (int i = 0; i < 65; i++) detector.played(output, 0, output.length, 16000);
        byte[] silence = new byte[output.length];
        for (int i = 0; i < 12; i++) detector.played(silence, 0, silence.length, 16000);
        for (int i = 0; i < 20; i++) assertEquals(NONE, detector.accept(tone(200, 2600, 24000)));
        for (int i = 0; i < 11; i++) assertEquals(i == 2 ? LOWER : i == 10 ? CONFIRM : NONE, detector.accept(tone(350, 3100, 24000)));
    }
    @Test public void silencesOnlyMatchingPlaybackInTheFirstFramesAfterDrain() {
        byte[] output = tone(200, 12000, 24000);
        for (int i = 0; i < 50; i++) detector.played(output, 0, output.length, 24000);
        byte[] echo = tone(200, 2000, 24000);
        detector.suppressPlaybackEcho(echo);
        assertArrayEquals(new byte[echo.length], echo);
        byte[] reply = tone(350, 2700, 24000);
        detector.suppressPlaybackEcho(reply);
        assertArrayEquals(tone(350, 2700, 24000), reply);
    }
    @Test public void rejectsChangingPlaybackDelayedByBluetoothBufferingAndKeepsIndependentSpeech() {
        // Feed the output in real time and return a quieter copy 420 ms later.
        for (int i = 0; i < 110; i++) {
            byte[] output = tone(140 + (i % 17) * 7, 12000, 24000, i);
            detector.played(output, 0, output.length, 24000);
            int delayed = i - 21;
            byte[] input = delayed < 0 ? new byte[output.length] : tone(140 + (delayed % 17) * 7, 2700, 24000, delayed);
            assertEquals(NONE, detector.accept(input));
        }
        for (int i = 0; i < 11; i++)
            assertEquals(i == 2 ? LOWER : i == 10 ? CONFIRM : NONE, detector.accept(tone(345, 3200, 24000, i)));
    }
    @Test public void similarPitchesCanInterruptEvenWhenShortFramesMatchPlayback() {
        byte[] output = tone(200, 11000, 24000);
        for (int i = 0; i < 50; i++) detector.played(output, 0, output.length, 24000);
        // A 20 ms window correlates with the 200 Hz reply at some delay, but the two
        // pitches drift apart across frames. The speaker pauses before the next syllable.
        for (int i = 0; i < 22; i++) {
            byte[] input = tone(220, i < 5 || i >= 18 ? 2500 : 0, 24000, i);
            assertEquals(i == 2 ? LOWER : i == 21 ? CONFIRM : NONE, detector.accept(input));
        }
        ArrayDeque<byte[]> frames = new ArrayDeque<>();
        detector.transferTo(frames);
        assertEquals(22, frames.size());
    }
    @Test public void consistentEchoWithAnExtraHarmonicDoesNotTriggerTheGate() {
        byte[] output = tone(200, 11000, 24000);
        for (int i = 0; i < 50; i++) detector.played(output, 0, output.length, 24000);
        byte[] echo = tone(200, 2500, 24000);
        for (int i = 0; i < echo.length; i += 2) {
            int mixed = (short)((echo[i] & 255) | (echo[i + 1] << 8)) + (int)(1500 * Math.sin(Math.PI * 600 * i / 24000));
            echo[i] = (byte)mixed; echo[i + 1] = (byte)(mixed >> 8);
        }
        for (int i = 0; i < 50; i++) assertEquals(NONE, detector.accept(echo));
    }
    @Test public void ignoresConstantLevelsAndBroadbandNoise() {
        Random random = new Random(7);
        for (int i = 0; i < 100; i++) {
            byte[] frame = new byte[NativeVoiceInterruptionDetector.FRAME_BYTES];
            if (i < 10) java.util.Arrays.fill(frame, (byte) 42); else random.nextBytes(frame);
            assertEquals(NONE, detector.accept(frame));
        }
    }
}
