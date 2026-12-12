package dev.sedes.local;

import static org.junit.Assert.*;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.json.JSONObject;
import org.junit.Test;

public class VoiceInputCaptureTest {
    static Map<String, byte[]> unzip(VoiceInputCapture.Export snapshot) throws IOException {
        ByteArrayOutputStream zip = new ByteArrayOutputStream();
        snapshot.write(zip);
        Map<String, byte[]> files = new LinkedHashMap<>();
        try (ZipInputStream input = new ZipInputStream(new ByteArrayInputStream(zip.toByteArray()))) {
            ZipEntry entry;
            while ((entry = input.getNextEntry()) != null) files.put(entry.getName(), input.readAllBytes());
        }
        return files;
    }

    static String read(Map<String, byte[]> files, String path) {
        return new String(files.get(path), StandardCharsets.UTF_8);
    }

    @Test public void capturesActualDecisionsAndUnalteredPcmAcrossPacketBoundaries() throws Exception {
        AtomicLong now = new AtomicLong(1234);
        VoiceInputCapture capture = new VoiceInputCapture(now::get);
        NativeVoiceSettings settings = NativeVoiceSettings.defaults().patch(0,
            NativeVoiceJson.object("recognitionEndSilenceMs", 800, "voiceThreadTitle", "private-title"));
        assertNull(capture.start(settings, false, "original", NativeVoiceEnvironment.Preset.QUIET));
        capture.enabled(true);
        VoiceInputCapture.Clip trace = capture.start(settings, false, "original", NativeVoiceEnvironment.Preset.QUIET);
        NativeVoiceCapturePolicy policy = new NativeVoiceCapturePolicy(30000, 60000, 800, NativeVoiceEnvironment.Preset.QUIET);
        NativeVoiceCapturePolicy control = new NativeVoiceCapturePolicy(30000, 60000, 800, NativeVoiceEnvironment.Preset.QUIET);
        policy.observe(trace);
        byte[] signal = new byte[4800 * 12];
        ByteBuffer data = ByteBuffer.wrap(signal).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 2400 * 12; i++)
            data.putShort((short) (i < 2400 ? -394 : i / 2400 == 2 ? -132 : 131));
        int offset = 0;
        while (offset < signal.length) {
            byte[] packet = Arrays.copyOfRange(signal, offset, Math.min(signal.length, offset + 2718));
            long before = policy.samples();
            now.addAndGet(56);
            NativeVoiceCapturePolicy.End end = policy.accept(packet);
            assertEquals(control.accept(packet), end);
            assertEquals(control.samples(), policy.samples());
            trace.pcm(packet, (int) (policy.samples() - before) * 2);
            Arrays.fill(packet, (byte) 0);
            if (end != NativeVoiceCapturePolicy.End.CONTINUE) {
                trace.stop(end.name());
                break;
            }
            offset += packet.length;
        }
        assertEquals(26400, policy.samples());
        Map<String, byte[]> files = unzip(capture.snapshot());
        assertEquals(4, files.size());
        byte[] wav = files.get("recording-1/input.wav");
        assertEquals("RIFF", new String(wav, 0, 4, StandardCharsets.US_ASCII));
        assertEquals("WAVEfmt ", new String(wav, 8, 8, StandardCharsets.US_ASCII));
        ByteBuffer header = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN);
        assertEquals(24000, header.getInt(24));
        assertEquals(wav.length - 44, header.getInt(40));
        assertArrayEquals(Arrays.copyOf(signal, 52800), Arrays.copyOfRange(wav, 44, wav.length));
        String[] levels = read(files, "recording-1/levels.csv").split("\n");
        assertEquals(56, levels.length);
        assertEquals(394 / 32768.0, Double.parseDouble(levels[1].split(",")[3]), 1e-9);
        String[] decisions = read(files, "recording-1/decisions.csv").split("\n");
        assertEquals(12, decisions.length);
        assertTrue(decisions[1].contains(",0.012,true,false,"));
        assertTrue(decisions[2].contains(",0.004,false,false,"));
        assertTrue(decisions[3].contains(",0.004,true,false,"));
        assertTrue(decisions[11].endsWith(",false,false,2400,7200,800,SILENCE"));
        String raw = read(files, "recording-1/timeline.json");
        assertFalse(raw.contains("private-title"));
        JSONObject timeline = new JSONObject(raw);
        assertEquals(1100, timeline.getLong("durationMs"));
        assertEquals("SILENCE", timeline.getString("stopReason"));
        assertEquals(800, timeline.getJSONObject("settings").getInt("recognitionEndSilenceMs"));
        assertEquals(0.012, timeline.getJSONObject("settings").getDouble("startRms"), 0);
        assertEquals("quiet", timeline.getJSONObject("settings").getString("dictationEnvironment"));
        assertEquals(0.004, timeline.getJSONObject("settings").getDouble("continuationRms"), 0);
    }

    @Test public void retainsOnlyTenFreezesOnDisableAndInvalidatesPendingExportsOnClear() throws Exception {
        VoiceInputCapture capture = new VoiceInputCapture(() -> 1000);
        capture.enabled(true);
        for (int i = 0; i < 10; i++) {
            VoiceInputCapture.Clip clip = capture.start(NativeVoiceSettings.defaults(), false, "original", NativeVoiceEnvironment.Preset.QUIET);
            clip.stop("test" + i);
        }
        VoiceInputCapture.Clip held = capture.start(NativeVoiceSettings.defaults(), true, "original", NativeVoiceEnvironment.Preset.QUIET);
        held.pcm(new byte[22], 22);
        VoiceInputCapture.Export snapshot = capture.snapshot();
        held.pcm(new byte[10], 10);
        capture.enabled(false);
        held.pcm(new byte[10], 10);
        assertFalse(capture.status().getBoolean("enabled"));
        assertEquals(10, capture.status().getInt("count"));
        Map<String, byte[]> files = unzip(snapshot);
        assertEquals(40, files.size());
        assertEquals("test1", new JSONObject(read(files, "recording-1/timeline.json")).getString("stopReason"));
        assertEquals(44 + 22, files.get("recording-10/input.wav").length);
        assertEquals(44 + 32, unzip(capture.snapshot()).get("recording-10/input.wav").length);
        assertTrue(capture.current(snapshot));
        capture.clear();
        assertFalse(capture.current(snapshot));
        assertEquals(0, capture.status().getInt("count"));
    }

    @Test public void savesOnlyCurrentCapturesAndCleansUpCancelledOrFailedDocuments() throws Exception {
        VoiceInputCapture capture = new VoiceInputCapture(() -> 1);
        class Document implements VoiceInputCapture.Document {
            boolean opened, deleted, clearWhileWriting, fail;
            final ByteArrayOutputStream bytes = new ByteArrayOutputStream() {
                @Override public void write(byte[] data, int offset, int length) {
                    super.write(data, offset, length);
                    if (clearWhileWriting) capture.clear();
                }
            };
            @Override public ByteArrayOutputStream open() throws IOException {
                opened = true;
                if (fail) throw new IOException("Provider unavailable");
                return bytes;
            }
            @Override public void delete() { deleted = true; }
        }
        capture.enabled(true);
        capture.start(NativeVoiceSettings.defaults(), false, "original", NativeVoiceEnvironment.Preset.QUIET);
        VoiceInputCapture.Export snapshot = capture.snapshot();
        Document saved = new Document();
        capture.save(snapshot, saved);
        assertTrue(saved.bytes.size() > 0);
        assertFalse(saved.deleted);

        Document failed = new Document();
        failed.fail = true;
        assertThrows(IOException.class, () -> capture.save(snapshot, failed));
        assertTrue(failed.deleted);

        Document interrupted = new Document();
        interrupted.clearWhileWriting = true;
        assertThrows(IOException.class, () -> capture.save(snapshot, interrupted));
        assertTrue(interrupted.bytes.size() > 0);
        assertTrue(interrupted.deleted);

        Document expired = new Document();
        assertThrows(IOException.class, () -> capture.save(snapshot, expired));
        assertFalse(expired.opened);
        assertTrue(expired.deleted);
    }

    @Test public void heldCaptureExportsTailWithOriginalSampleOffsets() throws Exception {
        VoiceInputCapture capture = new VoiceInputCapture(() -> 1);
        capture.enabled(true);
        VoiceInputCapture.Clip clip = capture.start(NativeVoiceSettings.defaults(), true, "original", NativeVoiceEnvironment.Preset.QUIET);
        NativeVoiceCapturePolicy policy = new NativeVoiceCapturePolicy(1000, 1000, 800, NativeVoiceEnvironment.Preset.QUIET);
        policy.setHeld(true);
        policy.observe(clip);
        byte[] frame = new byte[4800];
        for (int i = 0; i < 901; i++) {
            assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(frame));
            clip.pcm(frame, frame.length);
        }
        clip.stop("SEND");
        Map<String, byte[]> files = unzip(capture.snapshot());
        assertEquals(44 + 90 * 48000, files.get("recording-1/input.wav").length);
        JSONObject timeline = new JSONObject(read(files, "recording-1/timeline.json"));
        assertEquals(2400, timeline.getLong("audioStartSample"));
        assertEquals(90100, timeline.getLong("durationMs"));
        assertTrue(read(files, "recording-1/decisions.csv").split("\n")[1].contains(",false,true,"));
    }
}
