package dev.sedes.local;

/** Sample-clock ordinary endpointing; a held recording suspends only these endpoints. */
final class NativeVoiceCapturePolicy {
    static final int SAMPLE_RATE = 24000;
    static final int FRAME_SAMPLES = SAMPLE_RATE / 10;
    private final NativeVoiceEnvironment.Preset environment;
    enum End { CONTINUE, NO_SPEECH, SILENCE, MAX_DURATION }
    private final long startSamples, completionSamples, silenceSamples;
    private long samples, intervalStart, firstSpeech = -1, lastSpeech;
    private int frameSamples;
    private double squares;
    private End end = End.CONTINUE;
    private boolean held, awaitingTarget;
    // Written by capture, also read by the owner thread when publishing the recording state.
    private volatile boolean sawSpeech;
    private VoiceInputCapture.Clip trace;

    void observe(VoiceInputCapture.Clip trace) { this.trace = trace; }

    NativeVoiceCapturePolicy(int startTimeoutMs, int completionTimeoutMs, int endSilenceMs, NativeVoiceEnvironment.Preset environment) {
        this.environment = environment;
        if (startTimeoutMs <= 0 || completionTimeoutMs <= 0 || endSilenceMs <= 0)
            throw new IllegalArgumentException("invalid_capture_timing");
        startSamples = SAMPLE_RATE * (long) startTimeoutMs / 1000;
        completionSamples = SAMPLE_RATE * (long) completionTimeoutMs / 1000;
        silenceSamples = SAMPLE_RATE * (long) endSilenceMs / 1000;
    }

    /** The interruption gate has already heard speech in this pre-roll. A quieter
     * 100 ms average must neither forget it nor endpoint inside the leading silence. */
    void confirmSpeechThrough(int through) {
        if (samples != 0 || through <= 0) throw new IllegalStateException("invalid_interruption_start");
        sawSpeech = true;
        // The recording clock starts at confirmation. Even the minimum one-second
        // completion limit must leave time for live speech after a full pre-roll.
        firstSpeech = lastSpeech = through;
    }

    End accept(byte[] pcm) {
        if ((pcm.length & 1) != 0) throw new IllegalArgumentException("invalid_capture_pcm");
        for (int offset = 0; offset < pcm.length && end == End.CONTINUE; offset += 2) {
            short value = (short) ((pcm[offset] & 255) | (pcm[offset + 1] << 8));
            double normalized = value / 32768.0;
            squares += normalized * normalized; samples++; frameSamples++;
            if (frameSamples == FRAME_SAMPLES) {
                double rms = Math.sqrt(squares / frameSamples);
                double threshold = environment.thresholdRms(firstSpeech >= 0);
                boolean speech = rms >= threshold;
                if (speech) {
                    sawSpeech = true;
                    if (firstSpeech < 0) firstSpeech = samples;
                    lastSpeech = Math.max(samples, lastSpeech);
                }
                frameSamples = 0; squares = 0;
                if (!held) {
                    if (!awaitingTarget && firstSpeech < 0 && samples - intervalStart >= startSamples) end = End.NO_SPEECH;
                    else if (firstSpeech >= 0 && samples - firstSpeech >= completionSamples) end = End.MAX_DURATION;
                    else if (firstSpeech >= 0 && samples - lastSpeech >= silenceSamples) end = End.SILENCE;
                }
                if (trace != null) trace.frame(samples, rms, threshold, speech, held, firstSpeech, lastSpeech, end);
            }
        }
        return end;
    }
    void setHeld(boolean value) {
        if (end != End.CONTINUE) throw new IllegalStateException("capture_already_ended");
        if (held && !value) resetTiming(sawSpeech);
        held = value;
    }
    /** Retains accepted sample accounting and speech evidence, but starts every ordinary deadline afresh. */
    void resetTiming(boolean knownSpeech) {
        if (end != End.CONTINUE) throw new IllegalStateException("capture_already_ended");
        intervalStart = samples;
        firstSpeech = knownSpeech || sawSpeech ? samples : -1;
        lastSpeech = samples;
        frameSamples = 0; squares = 0;
    }
    /** Pause only the pre-speech deadline. Keep partial frames and normal speech endpoints. */
    boolean awaitTargetBeforeSpeech() {
        if (end != End.CONTINUE || sawSpeech || firstSpeech >= 0) return false;
        awaitingTarget = true;
        return true;
    }
    void targetReady() {
        if (awaitingTarget) restartSpeechWait();
        awaitingTarget = false;
    }
    void restartSpeechWait() {
        if (!sawSpeech && firstSpeech < 0) intervalStart = samples;
    }
    long samples() { return samples; }
    boolean sawSpeech() { return sawSpeech; }
}
