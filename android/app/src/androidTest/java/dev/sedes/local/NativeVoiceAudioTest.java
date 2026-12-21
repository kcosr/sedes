package dev.sedes.local;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

/** Hardware-path smoke checks; no deterministic input source is installed here. */
public class NativeVoiceAudioTest {
    @Test public void allRecognitionCuesDrainThroughAudioTrack() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        NativeVoiceAudio.setTestCuePlayer(null);
        try {
            for (NativeVoiceCue.Kind kind : NativeVoiceCue.Kind.values()) {
                CountDownLatch drained = new CountDownLatch(1); AtomicReference<String> failure = new AtomicReference<>();
                NativeVoiceAudio audio = new NativeVoiceAudio(context, new Listener() {
                    @Override public void drained(String id) { drained.countDown(); }
                    @Override public void failed(String id, String reason) { failure.set(reason); drained.countDown(); }
                });
                try {
                    audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0, "ttsGain", 0)));
                    audio.cue("hardware-cue-" + kind, kind, 100);
                    assertTrue("Cue did not drain: " + kind, drained.await(15, TimeUnit.SECONDS));
                    assertNull(failure.get()); assertNull(audio.spoolForTest());
                } finally { audio.stop(); }
            }
        } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void pairedSpeakerCanArmDuringRealPlaybackAndDisarmsAtDrain() throws Exception {
        runPairedSpeaker(false);
    }
    @Test public void handsFreeKeepsTheSameRecorderAfterNaturalDrain() throws Exception {
        runPairedSpeaker(true);
    }
    private void runPairedSpeaker(boolean handsFree) throws Exception {
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 31);
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        grant(context, "android.permission.RECORD_AUDIO");
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        CountDownLatch armed = new CountDownLatch(1), drained = new CountDownLatch(1);
        CountDownLatch captured = new CountDownLatch(1), ended = new CountDownLatch(1);
        AtomicReference<String> failure = new AtomicReference<>();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, new Listener() {
            @Override public void interruptionChanged(String id) { armed.countDown(); }
            @Override public void captured(String id, byte[] pcm) { if ("capture".equals(id) && pcm.length > 0) captured.countDown(); }
            @Override public void captureEnded(String id) { if ("capture".equals(id)) ended.countDown(); }
            @Override public void drained(String id) { drained.countDown(); }
            @Override public void failed(String id, String reason) { failure.set(reason); drained.countDown(); }
        });
        try {
            NativeVoiceSettings settings = NativeVoiceSettings.defaults().patch(0,
                NativeVoiceJson.object("audioMode", "speak", "interruptByVoice", true));
            audio.configure(settings);
            String id = "duplex";
            audio.begin(id, settings, handsFree);
            audio.pcm(id, 24000, new byte[96000]);
            assertTrue("Mic did not arm", armed.await(10, TimeUnit.SECONDS));
            assertTrue("Cannot verify paired speaker and mic", audio.armed(id));
            NativeVoiceDuplex.Mic mic = audio.monitorMicForTest();
            assertNotNull(mic);
            audio.end(id);
            assertTrue(drained.await(10, TimeUnit.SECONDS));
            assertNull(failure.get());
            assertFalse(audio.armed(id));
            if (handsFree) {
                assertEquals(id, audio.finishPlayback(id, true));
                var held = (AudioManager.OnAudioFocusChangeListener) audio.focusForTest();
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK);
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
                assertSame(held, audio.focusForTest());
                assertSame(mic, audio.monitorMicForTest());
                assertTrue(audio.attachMonitor(id, "capture"));
                assertTrue("No post-playback audio", captured.await(5, TimeUnit.SECONDS));
                assertSame(mic, audio.monitorMicForTest());
                audio.finishRecord("capture");
                assertTrue("Capture did not finish", ended.await(5, TimeUnit.SECONDS));
                assertNull(failure.get());
            } else assertNull(audio.finishPlayback(id, false));
            assertNull(audio.monitorMicForTest());
            audio.stop();
            // Full teardown must not leave a delayed communication-route owner.
            AudioManager manager = context.getSystemService(AudioManager.class);
            long deadline = SystemClock.elapsedRealtime() + 1500;
            while (manager.getMode() != AudioManager.MODE_NORMAL && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(10);
            assertEquals(AudioManager.MODE_NORMAL, manager.getMode());
        } finally {
            audio.stop();
            InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish);
        }
    }
    /** The emulator speaker stands in for the media endpoint. Bluetooth identity and
     * profile selection are separate from these real track, recorder and mode checks. */
    @Test public void splitMonitoringKeepsMediaAudioAndUsesTheBuiltInMic() throws Exception {
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 33);
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        grant(context, "android.permission.RECORD_AUDIO");
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        AudioManager manager = context.getSystemService(AudioManager.class);
        AudioAttributes media = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
        try {
            assertEquals(AudioManager.MODE_NORMAL, manager.getMode());
            java.util.List<AudioDeviceInfo> routes = manager.getAudioDevicesForAttributes(media);
            assertEquals(1, routes.size());
            byte[] silence = new byte[48000];
            try (NativeVoiceDuplex route = NativeVoiceDuplex.mediaRoute(manager, routes.get(0), null)) {
                assertEquals(AudioAttributes.USAGE_MEDIA, route.playbackUsage());
                AudioTrack track = new AudioTrack.Builder().setAudioAttributes(media)
                    .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(24000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                    .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(silence.length).build();
                try {
                    assertEquals(silence.length, track.write(silence, 0, silence.length));
                    assertEquals(AudioTrack.SUCCESS, track.setLoopPoints(0, silence.length / 2, -1));
                    track.play();
                    long deadline = SystemClock.elapsedRealtime() + 2000;
                    while (!route.outputMatches(track) && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(10);
                    assertTrue(route.outputMatches(track));
                    try (NativeVoiceDuplex.Mic mic = route.new Mic()) {
                        mic.start();
                        deadline = SystemClock.elapsedRealtime() + 1500;
                        do { mic.read(NativeVoiceInterruptionDetector.FRAME_BYTES); }
                        while (mic.failure() != null && SystemClock.elapsedRealtime() < deadline);
                        assertNull(mic.failure());
                        assertTrue(route.acceptsOutput(track, false));
                        assertTrue(route.acceptsOutput(null, false));
                        // A different device ID models a removed media endpoint. The
                        // mismatch cancels the handoff, but cannot revoke live dictation.
                        AudioDeviceInfo stale = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)[0];
                        try (NativeVoiceDuplex lost = NativeVoiceDuplex.mediaRoute(manager, stale, null)) {
                            assertFalse(lost.acceptsOutput(track, false));
                            assertFalse(lost.acceptsOutput(null, false));
                            assertTrue(lost.acceptsOutput(null, true));
                            assertNull(mic.failure());
                        }
                        assertEquals(AudioManager.MODE_NORMAL, manager.getMode());
                    }
                    assertTrue(route.outputMatches(track));
                } finally { track.release(); }
            }
            assertEquals(AudioManager.MODE_NORMAL, manager.getMode());
        } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void realAudioRecordStartsReadsAndStops() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        grant(context, "android.permission.RECORD_AUDIO");
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        CountDownLatch started = new CountDownLatch(1), read = new CountDownLatch(1);
        AtomicReference<String> failure = new AtomicReference<>(); AtomicInteger bytes = new AtomicInteger();
        NativeVoiceAudio.setTestSource(null);
        NativeVoiceAudio audio = new NativeVoiceAudio(context, new Listener() {
            @Override public void captureStarted(String id) { started.countDown(); }
            @Override public void captured(String id, byte[] pcm) { bytes.addAndGet(pcm.length); read.countDown(); }
            @Override public void failed(String id, String reason) { failure.set(reason); started.countDown(); read.countDown(); }
        });
        try {
            audio.record("hardware-record", null, null);
            assertTrue("AudioRecord did not start", started.await(15, TimeUnit.SECONDS));
            assertTrue("AudioRecord did not deliver PCM", read.await(10, TimeUnit.SECONDS));
            assertNull(failure.get()); assertTrue(bytes.get() > 0);
            android.media.AudioRecord recorder = audio.recorderForTest(); assertNotNull(recorder);
            assertEquals(24000, recorder.getSampleRate()); assertEquals(1, recorder.getChannelCount());
            assertEquals(android.media.AudioFormat.ENCODING_PCM_16BIT, recorder.getAudioFormat());
            audio.stop();
            int stoppedBytes = bytes.get(); SystemClock.sleep(250); assertEquals(stoppedBytes, bytes.get());
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void heldCaptureFocusLossPreventsSilentRetryButAllowsAFreshStart() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        grant(context, "android.permission.RECORD_AUDIO");
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        BlockingQueue<String> started = new LinkedBlockingQueue<>(), ended = new LinkedBlockingQueue<>();
        PlaybackProbe probe = new PlaybackProbe() {
            @Override public void captureStarted(String id) { started.add(id); }
            @Override public void captureEnded(String id) { ended.add(id); }
        };
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            for (String id : new String[] { "draining", "retrying" }) {
                assertTrue(audio.record(id, null, null));
                assertEquals(id, started.poll(15, TimeUnit.SECONDS));
                AudioManager.OnAudioFocusChangeListener held = (AudioManager.OnAudioFocusChangeListener) audio.focusForTest();
                assertNotNull(held);
                audio.finishRecord(id);
                assertEquals(id, ended.poll(10, TimeUnit.SECONDS));
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
                assertSame(held, audio.focusForTest());
                if (id.equals("retrying")) assertTrue(audio.prepareCaptureRetry(id));
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN);
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS);
                if (id.equals("retrying")) {
                    assertEquals(id, probe.completed.poll(5, TimeUnit.SECONDS));
                    assertEquals("audio_focus_lost", probe.failure.get());
                } else {
                    assertTrue(probe.completed.isEmpty());
                    assertFalse(audio.prepareCaptureRetry(id));
                }
                assertFalse(audio.record("stale-retry", null, id));
                assertNull(audio.focusForTest()); assertTrue(started.isEmpty());
            }
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }

    @Test public void transientFocusChangesKeepTheSameRecorderUntilPermanentLoss() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        grant(context, "android.permission.RECORD_AUDIO");
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        BlockingQueue<String> frames = new LinkedBlockingQueue<>();
        PlaybackProbe probe = new PlaybackProbe() {
            @Override public void captured(String id, byte[] pcm) { if (pcm.length > 0) frames.add(id); }
        };
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            assertTrue(audio.record("mic", null, null));
            assertEquals("mic", frames.poll(15, TimeUnit.SECONDS));
            var held = (AudioManager.OnAudioFocusChangeListener) audio.focusForTest();
            var recorder = audio.recorderForTest();
            assertNotNull(recorder);
            for (int change : new int[]{ AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK,
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, AudioManager.AUDIOFOCUS_GAIN }) {
                held.onAudioFocusChange(change);
                frames.clear();
                assertEquals("mic", frames.poll(5, TimeUnit.SECONDS));
                assertSame(held, audio.focusForTest());
                assertSame(recorder, audio.recorderForTest());
                assertNull(probe.failure.get());
            }
            held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS);
            assertEquals("mic", probe.completed.poll(5, TimeUnit.SECONDS));
            assertEquals("audio_focus_lost", probe.failure.get());
            assertNull(audio.focusForTest());
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }

    @Test public void gracefulCaptureFinishWaitsForTheAcceptedCallback() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        grant(context, "android.permission.RECORD_AUDIO");
        CountDownLatch accepted = new CountDownLatch(1), release = new CountDownLatch(1), ended = new CountDownLatch(1);
        AtomicReference<String> failure = new AtomicReference<>();
        AtomicInteger callbacks = new AtomicInteger(), completions = new AtomicInteger();
        NativeVoiceAudio.setTestSource(() -> new byte[4800]);
        NativeVoiceAudio audio = new NativeVoiceAudio(context, new Listener() {
            @Override public void captured(String id, byte[] pcm) {
                callbacks.incrementAndGet(); accepted.countDown();
                try { if (!release.await(5, TimeUnit.SECONDS)) failure.set("callback_release_timeout"); }
                catch (InterruptedException error) { Thread.currentThread().interrupt(); failure.set("interrupted"); }
            }
            @Override public void captureEnded(String id) { completions.incrementAndGet(); ended.countDown(); }
            @Override public void failed(String id, String reason) { failure.set(reason); ended.countDown(); }
        });
        try {
            audio.record("graceful-capture", null, null);
            assertTrue(accepted.await(5, TimeUnit.SECONDS));
            audio.finishRecord("stale-id");
            audio.finishRecord("graceful-capture");
            audio.finishRecord("graceful-capture");
            assertFalse("Capture ended before its accepted callback returned", ended.await(100, TimeUnit.MILLISECONDS));
            release.countDown();
            assertTrue(ended.await(5, TimeUnit.SECONDS));
            assertNull(failure.get()); assertEquals(1, callbacks.get()); assertEquals(1, completions.get());
        } finally { release.countDown(); audio.stop(); NativeVoiceAudio.setTestSource(null); }
    }
    @Test public void cancelledCaptureCannotPublishAnEndIntoItsReplacement() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        grant(context, "android.permission.RECORD_AUDIO");
        CountDownLatch accepted = new CountDownLatch(1), release = new CountDownLatch(1), returned = new CountDownLatch(1);
        BlockingQueue<String> ended = new LinkedBlockingQueue<>();
        AtomicReference<String> failure = new AtomicReference<>();
        NativeVoiceAudio.setTestSource(() -> new byte[4800]);
        NativeVoiceAudio audio = new NativeVoiceAudio(context, new Listener() {
            @Override public void captured(String id, byte[] pcm) {
                accepted.countDown();
                try { if (!release.await(5, TimeUnit.SECONDS)) failure.set("callback_release_timeout"); }
                catch (InterruptedException error) { Thread.currentThread().interrupt(); failure.set("interrupted"); }
                finally { returned.countDown(); }
            }
            @Override public void captureEnded(String id) { ended.add(id); }
            @Override public void failed(String id, String reason) { failure.set(reason); ended.add(id); }
        });
        try {
            audio.record("cancelled-capture", null, null);
            assertTrue(accepted.await(5, TimeUnit.SECONDS));
            audio.stop(); release.countDown();
            assertTrue(returned.await(5, TimeUnit.SECONDS));
            NativeVoiceAudio.setTestSource(() -> null);
            audio.record("replacement-capture", null, null);
            assertEquals("replacement-capture", ended.poll(5, TimeUnit.SECONDS));
            assertNull(ended.poll(100, TimeUnit.MILLISECONDS)); assertNull(failure.get());
        } finally { release.countDown(); audio.stop(); NativeVoiceAudio.setTestSource(null); }
    }
    @Test public void realAudioTrackDrainsBeforeCompletion() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        CountDownLatch drained = new CountDownLatch(1); AtomicReference<String> failure = new AtomicReference<>();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, new Listener() {
            @Override public void drained(String id) { drained.countDown(); }
            @Override public void failed(String id, String reason) { failure.set(reason); drained.countDown(); }
        });
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            CountDownLatch primingBlocked = audio.holdNextPlaybackForTest();
            audio.begin("hardware-playback");
            audio.pcm("hardware-playback", 24000, new byte[24000 * 2 / 5]);
            java.io.File spool = audio.spoolForTest(); assertNotNull(spool); audio.end("hardware-playback");
            AudioTrack track = awaitTrack(audio);
            assertTrue("Stopped AudioTrack did not block drain", primingBlocked.await(5, TimeUnit.SECONDS));
            assertEquals(AudioTrack.PLAYSTATE_STOPPED, track.getPlayState());
            assertEquals(0L, track.getPlaybackHeadPosition() & 0xffffffffL);
            assertFalse("A stopped AudioTrack completed before playing its PCM", drained.await(150, TimeUnit.MILLISECONDS));
            assertTrue("Pending playback lost its spool", spool.exists());
            track.play();
            assertTrue(drained.await(15, TimeUnit.SECONDS)); assertNull(failure.get());
            assertPlaybackDrained(audio, "hardware-playback", 24000 / 5);
            assertEquals(AudioTrack.STATE_UNINITIALIZED, track.getState());
            assertFalse("Drained speech left private PCM behind", spool.exists());
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void shortPcmStreamsDrainWithoutStartupPreRoll() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            for (int durationMs : new int[] { 20, 140 }) {
                String request = "short-pcm-" + durationMs;
                audio.begin(request);
                audio.pcm(request, 24000, new byte[24000 * 2 * durationMs / 1000]);
                File spool = audio.spoolForTest(); assertNotNull(spool);
                audio.end(request);
                probe.await(request);
                assertPlaybackDrained(audio, request, 24000 * durationMs / 1000);
                assertFalse("Short PCM left private audio behind", spool.exists());
                assertNull(audio.spoolForTest()); assertTrue(probe.completed.isEmpty());
            }
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void shortFinalTailDrainsAfterAudioTrackUnderrun() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            audio.begin("underrun-tail");
            audio.pcm("underrun-tail", 24000, new byte[24000]);
            File spool = audio.spoolForTest(); assertNotNull(spool);
            AudioTrack track = awaitTrack(audio);
            awaitPlayedFrames(track, 12000);
            // Model a provider gap after the first half-second has completely played.
            SystemClock.sleep(250);
            assertTrue("Fixture did not cause an AudioTrack underrun", track.getUnderrunCount() > 0);
            assertTrue("An unfinished stream reported completion", probe.completed.isEmpty());
            audio.pcm("underrun-tail", 24000, new byte[24000 * 2 / 50]);
            audio.end("underrun-tail");
            probe.await("underrun-tail");
            assertFalse(spool.exists()); assertNull(audio.spoolForTest()); assertTrue(probe.completed.isEmpty());
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void stoppingAStalledTailDoesNotCompleteOrBlockTheNextStream() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            CountDownLatch primingBlocked = audio.holdNextPlaybackForTest();
            audio.begin("cancelled-tail");
            audio.pcm("cancelled-tail", 24000, new byte[24000 * 2 / 50]);
            AudioTrack track = awaitTrack(audio);
            File oldSpool = audio.spoolForTest(); assertNotNull(oldSpool);
            audio.end("cancelled-tail");
            assertTrue("Held AudioTrack never blocked drain priming", primingBlocked.await(5, TimeUnit.SECONDS));
            assertEquals(AudioTrack.PLAYSTATE_STOPPED, track.getPlayState());
            assertEquals(0L, track.getPlaybackHeadPosition() & 0xffffffffL);
            assertEquals("Held AudioTrack buffer was not full", 0,
                track.write(new byte[2], 0, 2, AudioTrack.WRITE_NON_BLOCKING));
            assertTrue(probe.completed.isEmpty()); assertNull(probe.failure.get());
            assertTrue("Undrained real PCM must not create completion evidence", audio.playbackDrainsForTest().isEmpty());
            audio.stop(); assertFalse(oldSpool.exists());
            assertEquals(AudioTrack.STATE_UNINITIALIZED, track.getState());
            audio.begin("replacement-short-pcm");
            audio.pcm("replacement-short-pcm", 24000, new byte[24000 * 2 / 50]);
            File nextSpool = audio.spoolForTest(); assertNotNull(nextSpool);
            audio.end("cancelled-tail");
            audio.end("replacement-short-pcm");
            probe.await("replacement-short-pcm");
            assertFalse(nextSpool.exists()); assertNull(audio.spoolForTest());
            assertTrue("Cancelled stream produced a late callback", probe.completed.isEmpty());
            // Both pumps share one executor, so successor completion proves the cancelled pump has exited.
            java.util.List<NativeVoiceAudio.PlaybackDrain> drains = audio.playbackDrainsForTest();
            assertEquals("Only the replacement may report physically drained PCM", 1, drains.size());
            assertEquals("replacement-short-pcm", drains.get(0).requestId);
            assertPlaybackDrained(audio, "replacement-short-pcm", 24000 / 50);
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void oddChunksCarrySplitSamplesAndEmptyStreamsReportTheirCode() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            audio.begin("odd-chunks");
            audio.pcm("odd-chunks", 24000, new byte[4801]); audio.pcm("odd-chunks", 24000, new byte[0]);
            audio.pcm("odd-chunks", 24000, new byte[4799]); audio.pcm("odd-chunks", 24000, new byte[3]);
            File spool = audio.spoolForTest(); assertNotNull(spool);
            assertEquals("Only whole samples were spooled", 9602, spool.length());
            audio.end("odd-chunks");
            probe.await("odd-chunks");
            audio.begin("empty-stream"); audio.end("empty-stream");
            assertEquals("empty-stream", probe.completed.poll(5, TimeUnit.SECONDS));
            assertEquals("empty_pcm_stream", probe.failure.getAndSet(null));
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void playbackDrainHistoryPreservesCompletedRequestsAcrossStartsAndBoundsItsSnapshots() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            java.util.List<NativeVoiceAudio.PlaybackDrain> firstSnapshot = null;
            for (int index = 0; index < 34; index++) {
                String request = "history-" + index;
                audio.begin(request);
                assertNull("Beginning a request still clears the last-record accessor", audio.playbackDrainForTest());
                audio.pcm(request, 24000, new byte[24000 * 2 / 50]); audio.end(request);
                probe.await(request); assertPlaybackDrained(audio, request, 24000 / 50);
                if (index == 0) firstSnapshot = audio.playbackDrainsForTest();
            }
            assertNotNull(firstSnapshot); assertEquals(1, firstSnapshot.size());
            assertEquals("Snapshots are independent of later drains and eviction", "history-0", firstSnapshot.get(0).requestId);
            java.util.List<NativeVoiceAudio.PlaybackDrain> history = audio.playbackDrainsForTest();
            assertEquals(32, history.size());
            for (int index = 0; index < history.size(); index++) {
                NativeVoiceAudio.PlaybackDrain drain = history.get(index);
                assertEquals("history-" + (index + 2), drain.requestId); assertEquals(24000, drain.sampleRate);
                assertEquals(24000 / 50, drain.writtenFrames); assertTrue(drain.playedFrames >= drain.writtenFrames);
            }
            history.clear(); assertEquals("Mutating a snapshot cannot clear recorded evidence", 32, audio.playbackDrainsForTest().size());
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void consecutivePlaybackHoldsOneFocusEntryUntilTheDelayedRelease() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            audio.begin("first-chunk"); audio.pcm("first-chunk", 24000, new byte[24000 * 2 / 10]); audio.end("first-chunk");
            probe.await("first-chunk");
            Object held = audio.focusForTest(); assertNotNull("Focus was abandoned between consecutive chunks", held);
            audio.begin("second-chunk"); audio.pcm("second-chunk", 24000, new byte[24000 * 2 / 10]); audio.end("second-chunk");
            probe.await("second-chunk");
            assertSame("A consecutive chunk replaced its focus entry", held, audio.focusForTest());
            SystemClock.sleep(2500);
            assertNull("Idle focus outlived its delayed release", audio.focusForTest());
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void transientLossPausesTheTrackAndGainDrainsEveryFrame() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceDiagnostics diagnostics = new NativeVoiceDiagnostics(System::currentTimeMillis, SystemClock::elapsedRealtime);
        diagnostics.enabled(true);
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe, diagnostics);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            audio.begin("reply");
            audio.pcm("reply", 24000, new byte[96000]);
            AudioTrack track = awaitTrack(audio);
            awaitPlayedFrames(track, 1);
            var held = (AudioManager.OnAudioFocusChangeListener) audio.focusForTest();
            held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
            audio.end("reply");
            assertEquals(AudioTrack.PLAYSTATE_PAUSED, track.getPlayState());
            assertNull(probe.completed.poll(200, TimeUnit.MILLISECONDS));
            assertSame(held, audio.focusForTest());
            assertSame(track, audio.trackForTest());
            held.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN);
            probe.await("reply");
            assertPlaybackDrained(audio, "reply", 48000);
            org.json.JSONArray entries = diagnostics.read().getJSONArray("entries");
            java.util.List<String> focus = new java.util.ArrayList<>();
            boolean media = false;
            for (int i = 0; i < entries.length(); i++) {
                org.json.JSONObject entry = entries.getJSONObject(i);
                if ("audio_focus".equals(entry.getString("event"))) focus.add(entry.getString("state"));
                if ("audio_route".equals(entry.getString("event"))) media |= "media".equals(entry.getString("usage"));
            }
            assertTrue(media);
            assertEquals(java.util.Arrays.asList("paused", "normal"), focus);
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }

    @Test public void reusedFocusKeepsNewPlaybackQuietAndStopOrTimeoutDefeatsGain() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            for (boolean stop : new boolean[]{ true, false }) {
                audio.begin("first");
                audio.pcm("first", 24000, new byte[48000]);
                awaitTrack(audio);
                var held = (AudioManager.OnAudioFocusChangeListener) audio.focusForTest();
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
                audio.begin("next");
                audio.pcm("next", 24000, new byte[48000]);
                audio.end("next");
                AudioTrack next = awaitTrack(audio);
                assertSame(held, audio.focusForTest());
                assertNotEquals(AudioTrack.PLAYSTATE_PLAYING, next.getPlayState());
                if (stop) audio.stop();
                else {
                    assertEquals("next", probe.completed.poll(15, TimeUnit.SECONDS));
                    assertEquals("audio_focus_lost", probe.failure.get());
                    assertNull(audio.focusForTest());
                }
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN);
                assertNull(audio.trackForTest());
                assertEquals(AudioTrack.STATE_UNINITIALIZED, next.getState());
                assertTrue(probe.completed.isEmpty());
            }
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }

    @Test public void heldFocusLossReportsTheLastRequestAfterDrainOrStop() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            for (boolean stopped : new boolean[] { false, true }) {
                audio.begin("first-owner"); audio.pcm("first-owner", 24000, new byte[4800]); audio.end("first-owner");
                probe.await("first-owner");
                AudioManager.OnAudioFocusChangeListener held = (AudioManager.OnAudioFocusChangeListener) audio.focusForTest();
                assertNotNull(held);
                audio.begin("last-owner"); audio.pcm("last-owner", 24000, new byte[4800]);
                if (stopped) { awaitTrack(audio); audio.stop(); }
                else { audio.end("last-owner"); probe.await("last-owner"); }
                assertSame(held, audio.focusForTest());
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS);
                assertEquals("last-owner", probe.completed.poll(5, TimeUnit.SECONDS));
                assertEquals("audio_focus_lost", probe.failure.getAndSet(null));
                assertNull(audio.focusForTest());
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS);
                assertTrue("A duplicate loss must be ignored", probe.completed.isEmpty());
                audio.begin("new-owner"); audio.pcm("new-owner", 24000, new byte[4800]); audio.end("new-owner");
                probe.await("new-owner");
                Object replacement = audio.focusForTest(); assertNotNull(replacement); assertNotSame(held, replacement);
                held.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS);
                assertSame(replacement, audio.focusForTest()); assertTrue(probe.completed.isEmpty()); assertNull(probe.failure.get());
            }
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }
    @Test public void stagedRequestsCommitOnlyAfterPromotionAndStopDropsBothRequests() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        BlockingQueue<String> submitted = new LinkedBlockingQueue<>();
        PlaybackProbe probe = new PlaybackProbe() {
            @Override public void playbackSubmitted(String id) { submitted.add(id); }
        };
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            CountDownLatch held = audio.holdNextPlaybackForTest();
            audio.begin("first"); audio.pcm("first", 24000, new byte[4800]); audio.end("first");
            assertTrue(held.await(5, TimeUnit.SECONDS));
            assertTrue(audio.stage("discarded")); audio.pcm("discarded", 16000, new byte[3200]); audio.end("discarded");
            assertFalse(audio.stage("second-slot"));
            assertFalse(audio.promote("discarded")); assertFalse(audio.submitted("discarded"));
            assertEquals("first", submitted.poll(5, TimeUnit.SECONDS)); assertTrue(audio.submitted("first"));
            audio.discardStaged("discarded"); audio.pcm("discarded", 24000, new byte[4800]);
            assertTrue(audio.stage("still-downloading"));
            audio.trackForTest().play(); probe.await("first");
            assertTrue(audio.promote("still-downloading")); assertFalse(audio.submitted("still-downloading"));
            audio.pcm("still-downloading", 16000, new byte[3200]); audio.end("still-downloading");
            assertEquals("still-downloading", submitted.poll(5, TimeUnit.SECONDS)); probe.await("still-downloading");
            assertEquals(16000, audio.playbackDrainForTest().sampleRate);

            audio.begin("cancel-active"); assertTrue(audio.stage("cancel-staged"));
            audio.pcm("cancel-staged", 24000, new byte[4800]); audio.stop();
            audio.pcm("cancel-active", 24000, new byte[4800]); audio.end("cancel-active");
            audio.pcm("cancel-staged", 24000, new byte[4800]); audio.end("cancel-staged");
            assertFalse(audio.promote("cancel-staged")); assertFalse(audio.submitted("cancel-staged"));
            assertNull(submitted.poll(100, TimeUnit.MILLISECONDS)); assertTrue(probe.completed.isEmpty());
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }

    @Test public void physicalDrainRemainsObservableWhenStopOvertakesItsRuntimeCallback() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        CountDownLatch entered = new CountDownLatch(1), allowDelivery = new CountDownLatch(1), delivered = new CountDownLatch(1);
        NativeVoiceAudio audio = new NativeVoiceAudio(context, new Listener() {
            @Override public void drained(String id) {
                entered.countDown();
                try { allowDelivery.await(10, TimeUnit.SECONDS); }
                catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
                delivered.countDown();
            }
        });
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            audio.begin("drained-before-stop"); assertFalse(audio.physicallyDrained("drained-before-stop"));
            audio.pcm("drained-before-stop", 24000, new byte[4800]); audio.end("drained-before-stop");
            assertTrue(entered.await(5, TimeUnit.SECONDS));
            audio.stop();
            assertTrue(audio.physicallyDrained("drained-before-stop"));
            assertFalse(audio.physicallyDrained("other-request")); assertEquals(1, delivered.getCount());
            allowDelivery.countDown(); assertTrue(delivered.await(5, TimeUnit.SECONDS));
            audio.begin("replacement"); assertFalse(audio.physicallyDrained("drained-before-stop"));
        } finally {
            allowDelivery.countDown(); audio.stop();
            InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish);
        }
    }

    @Test public void cancellingAReadySuccessorAfterPhysicalDrainNeverCommitsItsPcm() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            for (int nextRate : new int[] {24000, 16000}) {
                String playing = "playing-" + nextRate, next = "staged-" + nextRate;
                audio.begin(playing); assertTrue(audio.stage(next));
                audio.pcm(next, nextRate, new byte[nextRate * 2]); audio.end(next);
                audio.pcm(playing, 24000, new byte[48000]); audio.end(playing);
                AudioTrack playingTrack = awaitTrack(audio);
                probe.await(playing); assertPlaybackDrained(audio, playing, 24000);
                if (nextRate == 24000) assertSame("Ready same-rate successor should retain the drained output", playingTrack, audio.trackForTest());
                else assertNull("A different format requires a fresh output", audio.trackForTest());
                assertFalse(audio.submitted(next));
                if (nextRate == 24000) audio.discardStaged(next);
                else audio.stop();
                assertNull(audio.trackForTest()); assertFalse(audio.promote(next));
                audio.pcm(next, nextRate, new byte[100]); audio.end(next);
                assertFalse(audio.submitted(next)); assertTrue(probe.completed.isEmpty());
            }
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }

    @Test public void prefetchedPcmStartsWithinThePhysicalGapBudget() throws Exception {
        measureOutputGaps(true);
    }

    @Test public void onDemandPcmReportsTheSameOutputClockBaseline() throws Exception {
        measureOutputGaps(false);
    }

    private void measureOutputGaps(boolean prefetched) throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        PlaybackProbe probe = new PlaybackProbe(); NativeVoiceAudio audio = new NativeVoiceAudio(context, probe);
        byte[] pcm = new byte[24000 * 2]; // Quiet synthetic tone, one second at 24 kHz, fully ready up front.
        for (int frame = 0; frame < 24000; frame++) {
            short sample = (short) (256 * Math.sin(2 * Math.PI * 440 * frame / 24000));
            pcm[frame * 2] = (byte) sample; pcm[frame * 2 + 1] = (byte) (sample >> 8);
        }
        long[] gaps = new long[30];
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            audio.begin("span-0"); audio.pcm("span-0", 24000, pcm); audio.end("span-0");
            long previousEnd = 0;
            for (int span = 0; span <= gaps.length; span++) {
                String current = "span-" + span, next = "span-" + (span + 1);
                if (prefetched && span < gaps.length) {
                    assertTrue(audio.stage(next)); audio.pcm(next, 24000, pcm); audio.end(next);
                }
                long readyNanos = System.nanoTime();
                probe.await(current);
                NativeVoiceAudio.PlaybackDrain drain = audio.playbackDrainForTest();
                assertEquals(24000L, drain.writtenFrames);
                assertTrue("Device did not provide an AudioTrack presentation timestamp", drain.frameZeroNanos > 0);
                if (span > 0) gaps[span - 1] = drain.frameZeroNanos - previousEnd;
                previousEnd = drain.frameZeroNanos + drain.writtenFrames * 1_000_000_000L / drain.sampleRate;
                if (span < gaps.length) {
                    if (prefetched) {
                        assertTrue("Fixture delivered next PCM too late to measure scheduling", previousEnd - readyNanos >= 500_000_000L);
                        assertTrue(audio.promote(next));
                    } else {
                        // Identical PCM supplied only at drain, as when Off starts its next physical request.
                        audio.begin(next); audio.pcm(next, 24000, pcm); audio.end(next);
                    }
                }
            }
            java.util.Arrays.sort(gaps);
            long p95 = gaps[(int) Math.ceil(gaps.length * .95) - 1];
            String mode = prefetched ? "prefetched" : "on-demand";
            android.util.Log.i("SedesVoiceTiming", "Android " + mode + " output boundaries=" + gaps.length + " p95GapMs=" + p95 / 1_000_000.0);
            if (prefetched) assertTrue("Prefetched output gap p95 exceeded 250 ms: " + p95 / 1_000_000.0, p95 <= 250_000_000L);
        } finally { audio.stop(); InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish); }
    }

    @Test public void fastLongSpeechUsesBoundedDiskAndStopRemovesOnlyItsSpool() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation().startActivitySync(
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        AtomicReference<String> failure = new AtomicReference<>();
        NativeVoiceAudio audio = new NativeVoiceAudio(context, new Listener() {
            @Override public void failed(String id, String reason) { failure.set(reason); }
        });
        NativeVoiceAudio other = null;
        try {
            audio.configure(NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("startupPreRollMs", 0)));
            byte[] chunk = new byte[64 * 1024];
            audio.begin("fast-long-speech");
            for (int i = 0; i < 48; i++) audio.pcm("fast-long-speech", 24000, chunk);
            java.io.File spool = audio.spoolForTest(); assertNotNull(spool);
            assertTrue("Burst was not buffered beyond the old two-MiB limit", audio.pendingPcmBytes() > 2 * 1024 * 1024);
            assertEquals(3 * 1024 * 1024, spool.length()); assertNull(failure.get());
            other = new NativeVoiceAudio(context, new Listener());
            assertTrue("Constructing a second owner deleted live audio", spool.exists());
            audio.stop(); assertFalse(spool.exists()); assertEquals(0, audio.pendingPcmBytes());
            audio.begin("bounded-duration");
            for (int i = 0; i < 150; i++) audio.pcm("bounded-duration", 8000, chunk);
            assertEquals("speech_duration_limit", failure.get()); assertNull(audio.spoolForTest());
        } finally {
            audio.stop(); if (other != null) other.stop();
            InstrumentationRegistry.getInstrumentation().runOnMainSync(activity::finish);
        }
    }
    static void grant(Context context, String permission) throws Exception {
        try (ParcelFileDescriptor.AutoCloseInputStream input = new ParcelFileDescriptor.AutoCloseInputStream(InstrumentationRegistry.getInstrumentation().getUiAutomation()
            .executeShellCommand("pm grant " + context.getPackageName() + " " + permission))) { while (input.read() != -1) {} }
    }
    private static AudioTrack awaitTrack(NativeVoiceAudio audio) throws Exception {
        long deadline = SystemClock.elapsedRealtime() + 5000;
        AudioTrack track;
        while ((track = audio.trackForTest()) == null && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(10);
        assertNotNull("AudioTrack did not open", track);
        return track;
    }
    private static void assertPlaybackDrained(NativeVoiceAudio audio, String request, long expectedFrames) {
        // AudioTrack's frame clock is the drain authority; short buffered playback need not match a wall-clock fraction.
        NativeVoiceAudio.PlaybackDrain drain = audio.playbackDrainForTest();
        assertNotNull("No hardware drain evidence was captured", drain);
        assertEquals(request, drain.requestId); assertEquals(24000, drain.sampleRate);
        assertEquals("Supplied PCM was not fully written to AudioTrack", expectedFrames, drain.writtenFrames);
        assertTrue("AudioTrack completed before consuming all supplied frames: " + drain.playedFrames + " < " + expectedFrames,
            drain.playedFrames >= expectedFrames);
    }
    private static void awaitPlayedFrames(AudioTrack track, long frames) {
        long deadline = SystemClock.elapsedRealtime() + 5000;
        while ((track.getPlaybackHeadPosition() & 0xffffffffL) < frames && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(10);
        assertTrue("Fixture PCM did not finish playing", (track.getPlaybackHeadPosition() & 0xffffffffL) >= frames);
    }
    private static class PlaybackProbe extends Listener {
        final BlockingQueue<String> completed = new LinkedBlockingQueue<>();
        final AtomicReference<String> failure = new AtomicReference<>();
        @Override public void drained(String id) { completed.add(id); }
        @Override public void failed(String id, String reason) { failure.set(reason); completed.add(id); }
        void await(String id) throws Exception {
            assertEquals("AudioTrack did not drain the expected request", id, completed.poll(5, TimeUnit.SECONDS));
            assertNull(failure.get());
        }
    }
    static class Listener implements NativeVoiceAudio.Listener {
        public void drained(String requestId) {}
        public void captureStarted(String requestId) {}
        public void captured(String requestId, byte[] pcm) {}
        public void captureEnded(String requestId) {}
        public void failed(String requestId, String reason) {}
    }
}
