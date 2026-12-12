package dev.sedes.local;

import java.io.BufferedOutputStream;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.function.LongSupplier;
import java.util.zip.Deflater;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Opt-in, process-local dictation captures. The microphone path only adds bounded memory records.
 * The picker exports immutable snapshots on a separate worker. No audio or text crosses the JS bridge.
 */
final class VoiceInputCapture {
    private static final int RATE = NativeVoiceCapturePolicy.SAMPLE_RATE;
    private static final int MAX_CLIPS = 10;
    private static final int TAIL = 90 * RATE;
    private final ArrayDeque<Clip> clips = new ArrayDeque<>();
    private final LongSupplier clock;
    private boolean enabled;
    private long generation;

    VoiceInputCapture(LongSupplier clock) { this.clock = clock; }

    synchronized void enabled(boolean value) {
        enabled = BuildConfig.DEBUG && value;
        if (!enabled) for (Clip clip : clips) clip.freeze();
    }
    synchronized void clear() {
        enabled = false;
        for (Clip clip : clips) clip.discard();
        clips.clear();
        generation++;
    }
    synchronized JSONObject status() {
        return NativeVoiceJson.object("enabled", enabled, "count", clips.size());
    }
    synchronized Clip start(NativeVoiceSettings settings, boolean held, String quality, NativeVoiceEnvironment.Preset environment) {
        if (!enabled) return null;
        if (clips.size() >= MAX_CLIPS) clips.removeFirst().discard();
        Clip clip = new Clip(clock, settings, held, quality, environment);
        clips.add(clip);
        return clip;
    }
    synchronized Export snapshot() {
        List<Snapshot> copies = new ArrayList<>();
        for (Clip clip : clips) copies.add(clip.snapshot());
        return new Export(generation, copies);
    }
    synchronized boolean current(Export value) { return value.generation == generation; }

    interface Document {
        OutputStream open() throws IOException;
        void delete() throws IOException;
    }

    // The picker may have created a document even if Clear ran before the worker started.
    void save(Export snapshot, Document document) throws IOException {
        try {
            if (!current(snapshot)) throw new IOException("Capture cleared");
            try (OutputStream out = document.open()) {
                if (out == null) throw new IOException("Cannot write ZIP");
                snapshot.write(new BufferedOutputStream(out));
            }
            if (!current(snapshot)) throw new IOException("Capture cleared");
        } catch (IOException | RuntimeException failure) {
            try { document.delete(); } catch (Exception ignored) {}
            throw failure;
        }
    }

    private record Packet(long first, long elapsedMs, byte[] pcm) {}
    private record Decision(long end, long elapsedMs, double rms, double thresholdRms, boolean speech, boolean held,
                            long firstSpeech, long lastSpeech, NativeVoiceCapturePolicy.End result) {}

    static final class Clip {
        private final LongSupplier clock;
        private final long start;
        private final JSONObject settings;
        private final ArrayDeque<Packet> packets = new ArrayDeque<>();
        private final ArrayDeque<Decision> decisions = new ArrayDeque<>();
        private final ArrayDeque<JSONObject> events = new ArrayDeque<>();
        private long samples;
        private int textRemaining = 131072;
        private boolean frozen, eventsTruncated, textTruncated;
        private String stopReason;

        Clip(LongSupplier clock, NativeVoiceSettings config, boolean held, String quality, NativeVoiceEnvironment.Preset environment) {
            this.clock = clock;
            start = clock.getAsLong();
            settings = NativeVoiceJson.object("startedAtEpochMs", System.currentTimeMillis(),
                "sampleRate", RATE, "dictationEnvironment", environment.id, "startRms", NativeVoiceEnvironment.Preset.START_RMS,
                "continuationRms", environment.continuationRms,
                "frameSamples", NativeVoiceCapturePolicy.FRAME_SAMPLES, "initialKeepListening", held,
                "provider", config.text("speechProvider"), "model", config.text("sttModel"), "uploadQuality", quality);
            for (String key : new String[]{"recognitionStartTimeoutMs", "recognitionCompletionTimeoutMs",
                    "recognitionEndSilenceMs", "recognitionResultTimeoutMs", "longDictationTimeoutMs"})
                NativeVoiceJson.put(settings, key, config.number(key));
        }

        long now() { return clock.getAsLong() - start; }

        synchronized void pcm(byte[] pcm, int length) {
            if (frozen || length == 0) return;
            packets.addLast(new Packet(samples, now(), Arrays.copyOf(pcm, length)));
            samples += length / 2;
            while (!packets.isEmpty()) {
                Packet first = packets.getFirst();
                if (first.first + first.pcm.length / 2 > samples - TAIL && packets.size() <= 5000) break;
                packets.removeFirst();
            }
            while (!decisions.isEmpty() && decisions.getFirst().end <= samples - TAIL) decisions.removeFirst();
        }
        synchronized void frame(long end, double rms, double thresholdRms, boolean speech, boolean held,
                                long firstSpeech, long lastSpeech, NativeVoiceCapturePolicy.End result) {
            if (frozen) return;
            decisions.addLast(new Decision(end, now(), rms, thresholdRms, speech, held, firstSpeech, lastSpeech, result));
        }
        synchronized void event(String type) { eventAt(type, now(), null); }
        synchronized void segment(String type, long at, long ordinal, long from, long to, String text) {
            if (frozen) return;
            JSONObject fields = NativeVoiceJson.object("ordinal", ordinal, "startSample", from, "endSample", to);
            if (text != null) {
                int keep = Math.min(text.length(), textRemaining);
                if (keep < text.length()) textTruncated = true;
                NativeVoiceJson.put(fields, "text", text.substring(0, keep));
                textRemaining -= keep;
            }
            eventAt(type, at, fields);
        }
        private void eventAt(String type, long elapsedMs, JSONObject fields) {
            if (frozen) return;
            if (events.size() == 512) { events.removeFirst(); eventsTruncated = true; }
            events.addLast(NativeVoiceJson.object("event", type, "elapsedMs", elapsedMs,
                "capturedSamples", samples, "segment", fields));
        }
        synchronized void stop(String reason) {
            if (frozen || stopReason != null) return;
            stopReason = reason;
            event("stop");
        }
        synchronized void freeze() {
            if (!frozen) { stop("diagnostics_disabled"); frozen = true; }
        }
        synchronized void discard() {
            frozen = true;
            packets.clear();
            decisions.clear();
            events.clear();
        }
        synchronized Snapshot snapshot() {
            long first = packets.isEmpty() ? samples : Math.max(samples - TAIL, packets.getFirst().first);
            return new Snapshot(settings, first, samples, stopReason, eventsTruncated, textTruncated,
                new ArrayList<>(packets), new ArrayList<>(decisions), new ArrayList<>(events));
        }
    }

    record Export(long generation, List<Snapshot> clips) {
        void write(OutputStream output) throws IOException {
            try (ZipOutputStream zip = new ZipOutputStream(output)) {
                zip.setLevel(Deflater.BEST_SPEED);
                int index = 0;
                for (Snapshot clip : clips) clip.write(zip, "recording-" + (++index) + "/");
            }
        }
    }

    private record Snapshot(JSONObject settings, long first, long end, String stopReason,
                            boolean eventsTruncated, boolean textTruncated, List<Packet> packets,
                            List<Decision> decisions, List<JSONObject> events) {
        void write(ZipOutputStream zip, String dir) throws IOException {
            zip.putNextEntry(new ZipEntry(dir + "timeline.json"));
            JSONObject timeline = NativeVoiceJson.object("settings", settings, "audioStartSample", first,
                "totalSamples", end, "durationMs", end * 1000 / RATE, "stopReason", stopReason,
                "eventsTruncated", eventsTruncated, "textTruncated", textTruncated, "events", new JSONArray(events));
            zip.write(timeline.toString().getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();

            zip.putNextEntry(new ZipEntry(dir + "input.wav"));
            int bytes = (int) ((end - first) * 2);
            zip.write(ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
                .putInt(0x46464952).putInt(36 + bytes).putInt(0x45564157).putInt(0x20746d66)
                .putInt(16).putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE * 2)
                .putShort((short) 2).putShort((short) 16).putInt(0x61746164).putInt(bytes).array());
            for (Packet packet : packets) {
                int skip = (int) Math.max(0, first - packet.first) * 2;
                zip.write(packet.pcm, skip, packet.pcm.length - skip);
            }
            zip.closeEntry();

            BufferedWriter csv = new BufferedWriter(new OutputStreamWriter(zip, StandardCharsets.UTF_8));
            zip.putNextEntry(new ZipEntry(dir + "decisions.csv"));
            csv.write("endSample,elapsedMs,rms,thresholdRms,speech,held,firstSpeechSample,lastSpeechSample,quietMs,result\n");
            for (Decision d : decisions) {
                long quiet = d.firstSpeech < 0 ? -1 : (d.end - d.lastSpeech) * 1000 / RATE;
                csv.write(d.end + "," + d.elapsedMs + "," + d.rms + "," + d.thresholdRms + "," + d.speech + "," + d.held + "," +
                    d.firstSpeech + "," + d.lastSpeech + "," + quiet + "," + d.result + "\n");
            }
            csv.flush();
            zip.closeEntry();

            // Compute 20 ms levels only during export, independent of AudioRecord callback boundaries.
            zip.putNextEntry(new ZipEntry(dir + "levels.csv"));
            csv.write("endSample,receivedElapsedMs,sampleCount,rms,peak\n");
            long position = first;
            int count = 0, peak = 0;
            double energy = 0;
            for (Packet packet : packets) {
                for (int i = (int) Math.max(0, first - packet.first) * 2; i < packet.pcm.length; i += 2) {
                    int value = (short) ((packet.pcm[i] & 255) | (packet.pcm[i + 1] << 8));
                    peak = Math.max(peak, Math.abs(value));
                    energy += (double) value * value;
                    position++;
                    if (++count == RATE / 50 || position == end) {
                        csv.write(position + "," + packet.elapsedMs + "," + count + "," +
                            Math.sqrt(energy / count) / 32768 + "," + peak / 32768.0 + "\n");
                        count = 0; peak = 0; energy = 0;
                    }
                }
            }
            csv.flush();
            zip.closeEntry();
        }
    }
}
