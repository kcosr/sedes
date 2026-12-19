package dev.sedes.local;

import java.util.ArrayDeque;

/**
 * Local, sample-clock speech gate. No transcription, journal or diagnostic capture owns these
 * frames until the gate confirms speech and the runtime accepts the spoken thread.
 */
final class NativeVoiceInterruptionDetector {
    enum Change { NONE, LOWER, RESTORE, CONFIRM }
    static final int FRAME_BYTES = NativeVoiceCapturePolicy.SAMPLE_RATE / 50 * 2; // 20 ms
    private static final int HISTORY = 50; // 1 s, including confirmation and unvoiced opening consonants
    private static final int RATE = 4000, SAMPLES = RATE / 50;
    private static final int PREVIOUS = 2 * SAMPLES;
    private static final int SETTLE_FRAMES = 5, CONFIRM_FRAMES = 16;
    private final ArrayDeque<byte[]> history = new ArrayDeque<>();
    private final short[] reference = new short[RATE]; // includes AudioTrack buffering and acoustic delay
    private final double[] voice = new double[PREVIOUS + SAMPLES];
    private int referenceIndex, phase, sum, count;
    private int onset, lowered, hits, cooldown;
    private double level, previousLevel;
    private boolean confirmed;

    // Downsample post-gain output to a common clock. The playback writer and mic reader
    // run on different threads; keep the reference circular and independent of the spool.
    synchronized void played(byte[] pcm, int offset, int length, int rate) {
        for (int end = offset + length; offset < end; offset += 2) {
            sum += sample(pcm, offset);
            count++;
            phase += RATE;
            if (phase >= rate) {
                phase -= rate;
                reference[referenceIndex] = (short) (sum / count);
                referenceIndex = (referenceIndex + 1) % reference.length;
                sum = count = 0;
            }
        }
    }
    private static short sample(byte[] pcm, int i) { return (short) ((pcm[i] & 255) | (pcm[i + 1] << 8)); }

    /** Takes ownership of one immutable, mono signed-16 frame. */
    Change accept(byte[] frame) {
        if (confirmed || frame.length != FRAME_BYTES) throw new IllegalStateException("invalid_interruption_frame");
        if (history.size() == HISTORY) history.removeFirst();
        history.addLast(frame);
        updateVoice(frame);
        if (cooldown > 0) { cooldown--; return Change.NONE; }
        boolean speech = voiced();
        if (lowered == 0) {
            onset = speech ? onset + 1 : 0;
            if (onset < 3) return Change.NONE;
            onset = 0; lowered = 1; hits = 0;
            return Change.LOWER;
        }
        // Wait for the gain change, then allow consonants and pauses between voiced frames.
        // Even the last qualifying frame leaves over half a second before the voiced onset.
        if (++lowered > SETTLE_FRAMES && speech && ++hits >= 4) {
            confirmed = true;
            return Change.CONFIRM;
        }
        if (lowered < SETTLE_FRAMES + CONFIRM_FRAMES) return Change.NONE;
        lowered = 0; cooldown = 10;
        return Change.RESTORE;
    }
    void transferTo(ArrayDeque<byte[]> pending) {
        if (!confirmed) throw new IllegalStateException("unconfirmed_interruption");
        pending.addAll(history);
        history.clear();
    }
    /** Keep the sample clock intact while excluding residual copies of the reply. */
    void suppressPlaybackEcho(byte[] frame) {
        updateVoice(frame);
        if (level > 0 && echo()) java.util.Arrays.fill(frame, (byte) 0);
    }
    private void updateVoice(byte[] pcm) {
        System.arraycopy(voice, SAMPLES, voice, 0, PREVIOUS);
        previousLevel = 0;
        for (int i = 0; i < PREVIOUS; i++) previousLevel += voice[i] * voice[i];
        double total = 0;
        for (int i = PREVIOUS, p = 0; i < voice.length; i++) {
            int value = 0;
            for (int j = 0; j < 6; j++, p += 2) value += sample(pcm, p);
            total += voice[i] = value / 6.0;
        }
        double mean = total / SAMPLES;
        level = 0;
        for (int i = PREVIOUS; i < voice.length; i++) {
            voice[i] -= mean;
            level += voice[i] * voice[i];
        }
    }
    private boolean voiced() {
        double minimum = NativeVoiceEnvironment.Preset.START_RMS * 32768;
        if (level < minimum * minimum * SAMPLES) return false;
        // Voiced energy in the human pitch range rejects clicks and most broadband noise.
        for (int lag = 10; lag <= 50; lag++) {
            double a = 0, b = 0, dot = 0;
            for (int i = PREVIOUS + lag; i < voice.length; i++) {
                double x = voice[i], y = voice[i - lag];
                a += x * x; b += y * y; dot += x * y;
            }
            if (dot > 0 && dot * dot > 0.30 * a * b) return !echo();
        }
        return false;
    }
    /** Reject residual copies of our own reply after platform echo cancellation, at any gain. */
    private synchronized boolean echo() {
        int start = referenceIndex;
        double energy = 0;
        for (int i = 0; i < SAMPLES; i++) {
            int sample = reference[(start + i) % reference.length];
            energy += sample * sample;
        }
        for (int n = reference.length - SAMPLES; n >= 0; n--) {
            if (energy > 0) {
                double dot = 0;
                int p = start;
                for (int i = PREVIOUS; i < voice.length; i++) {
                    dot += voice[i] * reference[p];
                    if (++p == reference.length) p = 0;
                }
                // An almost exact copy needs no history. Otherwise two different voices can
                // match over a vowel for 20 ms simply by having similar pitches. Require
                // correlation at the same delay across the preceding 40 ms as well.
                if (dot * dot > 0.97 * level * energy) return true;
                if (dot * dot > 0.36 * level * energy && n <= reference.length - voice.length &&
                    matchesHistory(start, dot, energy)) return true;
            }
            int next = reference[(start + SAMPLES) % reference.length], old = reference[start];
            energy += (double) next * next - (double) old * old;
            if (++start == reference.length) start = 0;
        }
        return false;
    }
    private boolean matchesHistory(int start, double dot, double energy) {
        int p = (start + reference.length - PREVIOUS) % reference.length;
        double previousDot = 0;
        for (int i = 0; i < PREVIOUS; i++) {
            double sample = reference[p];
            previousDot += voice[i] * sample;
            energy += sample * sample;
            if (++p == reference.length) p = 0;
        }
        double combined = dot + previousDot;
        return dot * previousDot > 0 && combined * combined > 0.48 * (level + previousLevel) * energy;
    }
}
