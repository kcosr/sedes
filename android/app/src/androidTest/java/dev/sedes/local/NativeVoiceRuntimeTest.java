package dev.sedes.local;

import static org.junit.Assert.*;
import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.system.Os;
import android.view.ContextThemeWrapper;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ListView;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import dev.sedes.local.NativeVoiceControls.Feedback;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/** Exercises the actual owner-thread cancellation and encrypted admission journal without audio. */
public class NativeVoiceRuntimeTest {
    /** Inject just the routed microphone; use the real playback pump, detector, reservation and capture worker. */
    private static final class InterruptMic implements NativeVoiceAudio.TestSource {
        final AtomicInteger frames = new AtomicInteger();
        volatile boolean speaking, lost;
        volatile int voicedFrames = 17;
        @Override public byte[] next() {
            if (lost) return null;
            byte[] pcm = new byte[NativeVoiceInterruptionDetector.FRAME_BYTES];
            if (speaking && frames.getAndIncrement() < voicedFrames) for (int i = 0; i < pcm.length; i += 2) {
                int sample = (int)(4000 * Math.sin(Math.PI * i / 120));
                pcm[i] = (byte)sample; pcm[i + 1] = (byte)(sample >> 8);
            }
            return pcm;
        }
        SpeechJob start(Fixture f, boolean early) throws Exception {
            if (early) f.readyEarlyVoice();
            else { f.readyClientVoice("speak"); f.policy(true, false, "speak"); }
            f.settings(NativeVoiceJson.object("interruptByVoice", true, "startupPreRollMs", 0, "recognitionEndSilenceMs", 200));
            if (early) {
                f.policy(true, false, "none", new JSONArray(), "turn.progress");
                f.earlySpan("bada".repeat(16), "turn.progress", "comment", 0, 0, OPENING);
            } else f.receiveReply("Answer", false);
            return play(f);
        }
        SpeechJob play(Fixture f) throws Exception {
            NativeVoiceAudio audio = (NativeVoiceAudio)field(f.runtime, "audio");
            audio.setInterruptionSourceForTest(this);
            SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
            spoken.listener.pcm(spoken.id, 24000, new byte[48000]);
            awaitArmed(f, true);
            assertTrue(audio.armed(spoken.id));
            assertTrue(f.speech.transcriptions.isEmpty());
            return spoken;
        }
        void awaitArmed(Fixture f, boolean expected) throws Exception {
            long deadline = android.os.SystemClock.elapsedRealtime() + 5000;
            do {
                JSONObject active = f.runtime.snapshot().optJSONObject("active");
                if ((active != null && active.optJSONObject("interruption") != null &&
                    active.optJSONObject("interruption").optBoolean("armed")) == expected) return;
                Thread.sleep(10);
            } while (android.os.SystemClock.elapsedRealtime() < deadline);
            fail("Expected microphone armed=" + expected + " during " + f.runtime.snapshot().getString("phase"));
        }
        void awaitSpeech(Fixture f, boolean detected) throws Exception {
            long deadline = android.os.SystemClock.elapsedRealtime() + 5000;
            do {
                JSONObject state = f.runtime.snapshot().getJSONObject("active").getJSONObject("interruption");
                assertTrue(state.getBoolean("armed"));
                if (state.getBoolean("speechDetected") == detected) return;
                Thread.sleep(10);
            } while (android.os.SystemClock.elapsedRealtime() < deadline);
            fail("Expected interruption speechDetected=" + detected);
        }
    }

    @Test public void voiceInterruptionDotClearsOnFalseAlarmAndStaysThroughConfirmation() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.runtime.setDiagnosticsEnabled(true);
            InterruptMic mic = new InterruptMic();
            SpeechJob spoken = mic.start(f, false);
            mic.awaitSpeech(f, false);
            mic.voicedFrames = 3; mic.speaking = true;
            mic.awaitSpeech(f, true);
            mic.awaitSpeech(f, false);
            assertFalse(spoken.cancelled);
            assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.contexts.isEmpty());
            mic.voicedFrames = mic.frames.get() + 35;
            assertNotNull(f.takeClientTarget(f.target));
            assertTrue(spoken.cancelled);
            mic.awaitSpeech(f, true);
            JSONArray entries = f.runtime.readDiagnostics().getJSONArray("entries");
            java.util.List<String> transitions = new java.util.ArrayList<>();
            for (int i = 0; i < entries.length(); i++) {
                JSONObject entry = entries.getJSONObject(i);
                if ("voice_monitor".equals(entry.getString("event"))) transitions.add(entry.getString("state"));
            }
            assertEquals(java.util.Arrays.asList("preparing", "armed", "lower", "restore", "lower", "confirm"), transitions);
        }
    }

    @Test public void voiceInterruptionTargetsViewedThreadAndNeverFallsBackToSpeaker() throws Exception {
        for (boolean rejected : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            SpeechJob spoken = mic.start(f, false);
            String other = UUID.randomUUID().toString();
            String id = f.runtime.snapshot().getJSONObject("active").getString("id");
            JSONObject command = NativeVoiceJson.object("interactionId", id, "threadId", other);
            f.foreground(f.target);
            assertEquals("target_unavailable", f.command("retargetInterruption", command));
            f.foregroundComposer(other, true, "queue");
            assertNull(f.command("retargetInterruption", command));
            JSONObject state = f.runtime.snapshot();
            assertEquals("speaking", state.getString("phase"));
            assertEquals(f.target, state.getJSONObject("active").getString("threadId"));
            assertEquals(other, NativeVoiceRuntimeService.notificationTarget(state).getString("threadId"));
            assertTrue(f.contexts.isEmpty()); assertFalse(spoken.cancelled);
            mic.speaking = true;
            NativeVoiceHttp.Result gate = f.takeClientTarget(other);
            assertTrue(f.speech.transcriptions.isEmpty());
            assertEquals("voice_interaction_changed", f.command("retargetInterruption", command));
            if (rejected) {
                gate.done(403, null, null); f.flush();
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                assertTrue(f.inputs.isEmpty()); assertTrue(f.handoffs.isEmpty());
                assertTrue(f.runtime.snapshot().isNull("active"));
                continue;
            }
            gate.done(200, Fixture.inputContext(other), null);
            RecognitionJob job = f.nextRecognition(); job.ready(); awaitCommit(f, job);
            job.complete("Reply here");
            assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
            assertEquals("/api/threads/" + other + "/inputs", f.lastInputPath.get());
            assertTrue(f.handoffs.isEmpty()); assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void voiceInterruptionKeepsFirstWordsAndResumesOtherThreadsInOrder() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            SpeechJob spoken = mic.start(f, false);
            String other = UUID.randomUUID().toString();
            f.foregroundComposer(other, true, "steer");
            f.replay(false, other, "first", "Queued first");
            f.replay(false, other, "second", "Queued second");
            mic.speaking = true;
            NativeVoiceHttp.Result gate = f.takeClientTarget(f.target);
            assertTrue(spoken.cancelled); assertTrue(f.speech.transcriptions.isEmpty());
            assertEquals(2, f.queued());
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            f.runtime.drained(spoken.id); f.runtime.interruptionConfirmed(spoken.id); f.flush();
            assertTrue(f.inputs.isEmpty());
            gate.done(200, Fixture.inputContext(f.target), null);
            RecognitionJob recognition = f.nextRecognition();
            recognition.ready(); awaitCommit(f, recognition);
            assertTrue("Speech before validation must reach recognition", recognition.bytes >= 24000);
            recognition.complete("Please change direction");
            NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
            assertEquals("/api/threads/" + f.target + "/inputs", f.lastInputPath.get());
            assertEquals("queue", f.lastRequest.get().getJSONObject("runningPolicy").getString("mode"));
            assertEquals("Please change direction", f.lastRequest.get().getString("text"));
            JSONObject receipt = f.submissionReceipt("submit", "accepted");
            NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
            post.done(200, receipt, null);
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            assertEquals("Queued first", first.text);
            f.runtime.drained(first.id); f.flush();
            SpeechJob second = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(second);
            assertEquals("Queued second", second.text);
            assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void voiceInterruptionMovesToNextAudibleThreadAndHonorsHeldSend() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            SpeechJob first = mic.start(f, false);
            String nextThread = UUID.randomUUID().toString();
            String chosen = UUID.randomUUID().toString();
            f.foreground(chosen);
            JSONObject target = NativeVoiceJson.object("interactionId", f.runtime.snapshot().getJSONObject("active").getString("id"), "threadId", chosen);
            assertNull(f.command("retargetInterruption", target));
            f.receiveReplyOn(nextThread, "Next answer", false, false);
            assertEquals(1, f.queued());
            first.listener.completed(first.id);
            SpeechJob second = mic.play(f);
            assertEquals("voice_interaction_changed", f.command("retargetInterruption", target));
            assertEquals(nextThread, NativeVoiceRuntimeService.notificationTarget(f.runtime.snapshot()).getString("threadId"));
            f.runtime.interruptionConfirmed(first.id); f.flush();
            assertTrue(f.contexts.isEmpty());
            assertFalse(second.cancelled);
            f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
            mic.speaking = true;
            f.takeClientTarget(nextThread).done(200, Fixture.inputContext(nextThread), null);
            RecognitionJob job = f.nextRecognition(); job.ready();
            long deadline = android.os.SystemClock.elapsedRealtime() + 5000;
            while ((mic.frames.get() < 35 || !"listening".equals(f.runtime.snapshot().getString("phase"))) &&
                android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
            JSONObject recording = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording");
            assertTrue(recording.getBoolean("keepListening")); assertEquals(0, job.commits);
            assertTrue(recording.getBoolean("speechDetected"));
            assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", recording.getString("id"))));
            awaitCommit(f, job);
            job.complete("Reply to the second thread");
            assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
            assertEquals("/api/threads/" + nextThread + "/inputs", f.lastInputPath.get());
            assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void earlyVoiceInterruptionUsesSpokenThreadsSteerAndNeverSendsComposerDraft() throws Exception {
        for (boolean visible : new boolean[]{true, false}) try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            mic.start(f, true);
            f.settings(NativeVoiceJson.object("followComposerMode", true));
            f.foregroundComposer(visible ? f.target : UUID.randomUUID().toString(), true, visible ? "steer" : "queue");
            if (!visible) { f.runtime.nativeVisibility(false); f.flush(); }
            mic.speaking = true;
            f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null);
            RecognitionJob job = f.nextRecognition(); job.ready(); awaitCommit(f, job);
            job.complete("Steer this turn");
            JSONObject context = Fixture.inputContext(f.target);
            NativeVoiceJson.put(context, "runState", "running");
            NativeVoiceJson.put(context, "steer", NativeVoiceJson.object("availability", "available", "target",
                NativeVoiceJson.object("kind", "turn", "turnId", "current-turn")));
            f.takeClientTarget(f.target).done(200, context, null);
            assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
            assertTrue(f.handoffs.isEmpty());
            assertEquals("steer", f.lastRequest.get().getJSONObject("runningPolicy").getString("mode"));
            assertEquals("Steer this turn", f.lastRequest.get().getString("text"));
        }
    }

    @Test public void backgroundHandsFreeUsesSavedModeAndFreshSteerTargetWithoutSendingTheDraft() throws Exception {
        for (String mode : new String[]{"steer", "default", "queue", "unavailable", "disabled", "wrong-thread", "timeout"}) {
            try (Fixture f = new Fixture(false, false)) {
                boolean follow = !mode.equals("disabled");
                f.beginBackgroundHandsFree(follow);
                f.completeBriefSpeech(f.nextRecognition(), "My follow-up");
                NativeVoiceHttp.Result lookup = f.deliveryPreferences.poll();
                assertEquals(mode, follow, lookup != null);
                if (follow) {
                    assertEquals(0, f.inputAttempts.get());
                    // Unlocking on another composer cannot change the mode or add a draft.
                    f.foregroundComposer(UUID.randomUUID().toString(), true, "steer");
                    JSONObject summary = NativeVoiceJson.object("id", mode.equals("wrong-thread") ? UUID.randomUUID().toString() : f.target);
                    if (!mode.equals("default")) NativeVoiceJson.put(summary, "deliveryPreference",
                        NativeVoiceJson.object("mode", mode.equals("queue") ? "queue" : "steer", "revision", 1));
                    if (!mode.equals("timeout")) lookup.done(200, summary, null);
                }
                boolean steer = mode.equals("steer") || mode.equals("default");
                if (steer || mode.equals("unavailable")) {
                    JSONObject current = Fixture.inputContext(f.target);
                    NativeVoiceJson.put(current, "runState", "running");
                    if (steer) NativeVoiceJson.put(current, "steer", NativeVoiceJson.object("availability", "available", "target",
                        NativeVoiceJson.object("kind", "turn", "turnId", "current-turn")));
                    f.takeClientTarget(f.target).done(200, current, null);
                }
                assertNotNull(mode, f.inputs.poll(10, TimeUnit.SECONDS));
                if (mode.equals("timeout")) lookup.done(200, NativeVoiceJson.object("id", f.target), null);
                f.flushEvents();
                assertEquals(1, f.inputAttempts.get());
                assertTrue(f.handoffs.isEmpty());
                assertEquals("/api/threads/" + f.target + "/inputs", f.lastInputPath.get());
                assertEquals("My follow-up", f.lastRequest.get().getString("text"));
                JSONObject policy = f.lastRequest.get().getJSONObject("runningPolicy");
                assertEquals(mode, steer ? "steer" : "queue", policy.getString("mode"));
                if (steer) {
                    assertEquals("current-turn", policy.getJSONObject("target").getString("turnId"));
                    assertEquals("queue", policy.getString("onUnavailable"));
                }
            }
        }
    }

    @Test public void backgroundHandsFreeIgnoresLatePreferencesAfterBlankRetryAndStop() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.beginBackgroundHandsFree(true);
            f.completeBriefSpeech(f.nextRecognition(), "");
            NativeVoiceHttp.Result old = f.deliveryPreferences.remove();
            f.completeBriefSpeech(f.nextRecognition(), "Cancel this");
            NativeVoiceHttp.Result pending = f.deliveryPreferences.remove();
            old.done(200, NativeVoiceJson.object("id", f.target), null); f.flush();
            assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            pending.done(200, NativeVoiceJson.object("id", f.target), null); f.flush();
            assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            assertTrue(f.runtime.snapshot().isNull("active"));
        }
    }

    @Test public void backgroundHandsFreeQueuesTheOriginalSpeechAfterNavigation() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.holdDeliveryPreference = true;
            f.foregroundComposer(f.target, true, "steer");
            String capture = f.recognizing(false, false, true);
            Object active = field(f.runtime, "active");
            f.onOwner(() -> {
                set(active, "continuous", true); set(f.runtime, "phase", "listening");
                ((NativeVoiceCapturePolicy) field(active, "capturePolicy")).accept(captureFrame(4000));
            });
            String next = UUID.randomUUID().toString();
            f.foregroundComposer(next, true, "steer");
            f.runtime.nativeVisibility(false); f.flush();
            f.result(capture, true, "For the original thread");
            assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
            assertEquals(next, field(active, "nextThreadId"));
            assertTrue(f.deliveryPreferences.isEmpty());
            assertTrue(f.handoffs.isEmpty());
            assertEquals("/api/threads/" + f.target + "/inputs", f.lastInputPath.get());
            assertEquals("queue", f.lastRequest.get().getJSONObject("runningPolicy").getString("mode"));
        }
    }

    @Test public void voiceInterruptionOfContinuousUpdateLocksSpokenThreadBeforeNavigation() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.prepareContinuousWait(), "submit");
            f.itemNotice("turn.progress", UUID.randomUUID().toString(), "item", "Looking into it.", 1);
            // Enable monitoring after the wait has selected its matching update, before playback starts.
            f.settings(NativeVoiceJson.object("interruptByVoice", true, "startupPreRollMs", 0));
            JSONObject fresh = Fixture.inputContext(f.target);
            NativeVoiceJson.put(fresh, "userInputRevision", 1);
            f.takeClientTarget(f.target).done(200, fresh, null); f.flush();
            InterruptMic mic = new InterruptMic();
            mic.play(f);
            String destination = UUID.randomUUID().toString();
            f.foreground(destination);
            mic.speaking = true;
            NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
            JSONObject current = f.runtime.snapshot().getJSONObject("active");
            assertTrue(current.getBoolean("continuous"));
            assertEquals(f.target, current.getString("recognitionThreadId"));
            assertEquals(destination, field(field(f.runtime, "active"), "nextThreadId"));
            assertEquals(1, f.queued());
            f.holdReadyValidation = true;
            validation.done(200, fresh, null);
            RecognitionJob job = f.nextRecognition(); job.ready();
            f.takeClientTarget(f.target).done(200, fresh, null);
            awaitCommit(f, job); job.complete("");
            // The queued reply is now considered before rearming. Its old input revision must lose.
            f.takeClientTarget(f.target).done(200, fresh, null);
            assertNotNull(f.takeClientTarget(destination));
            assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
            assertEquals(0, f.queued());
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.inputs.isEmpty());
        }
    }

    @Test public void voiceInterruptionDisarmAndLostRouteCannotOpenRecognition() throws Exception {
        for (String action : new String[]{"disable", "lost", "focus", "pause", "disconnect", "stop"}) try (Fixture f = new Fixture(false, false)) {
            f.runtime.setDiagnosticsEnabled(true);
            InterruptMic mic = new InterruptMic();
            SpeechJob spoken = mic.start(f, false);
            NativeVoiceAudio audio = (NativeVoiceAudio)field(f.runtime, "audio");
            switch (action) {
                case "disable": f.settings(NativeVoiceJson.object("interruptByVoice", false)); break;
                case "lost": mic.lost = true; break;
                case "focus": ((android.media.AudioManager.OnAudioFocusChangeListener)audio.focusForTest())
                    .onAudioFocusChange(android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK); break;
                case "pause": ((android.media.AudioManager.OnAudioFocusChangeListener)audio.focusForTest())
                    .onAudioFocusChange(android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT); break;
                case "disconnect": f.onOwner(f.runtime::clientDisconnected); break;
                case "stop": assertNull(f.command("stopPlayback", new JSONObject())); break;
            }
            mic.awaitArmed(f, false);
            f.runtime.interruptionConfirmed(spoken.id); f.flush();
            if (action.equals("lost") || action.equals("focus") || action.equals("pause")) {
                JSONObject monitor = lastDiagnostic(f, "voice_monitor");
                assertEquals("disarmed", monitor.getString("state"));
                assertEquals(action.equals("lost") ? "route_unavailable" : "focus", monitor.getString("reason"));
            }
            assertFalse(audio.armed(spoken.id));
            assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.inputs.isEmpty());
            if (action.equals("focus") || action.equals("pause")) {
                ((android.media.AudioManager.OnAudioFocusChangeListener)audio.focusForTest())
                    .onAudioFocusChange(android.media.AudioManager.AUDIOFOCUS_GAIN);
                assertFalse(audio.armed(spoken.id));
            }
            if (action.equals("disable") || action.equals("lost") || action.equals("focus") || action.equals("pause"))
                assertEquals("speaking", f.runtime.snapshot().getString("phase"));
        }
    }

    @Test public void voiceInterruptionRetriesInitializingThreadAndPreservesBufferedWords() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            mic.start(f, false); f.holdReadyValidation = true;
            mic.speaking = true;
            JSONObject starting = Fixture.inputContext(f.target);
            NativeVoiceJson.put(starting, "manualListenStatus", "initializing");
            for (int i = 0; i < 3; i++) f.takeClientTarget(f.target).done(200, starting, null);
            assertTrue(f.speech.transcriptions.isEmpty());
            f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null);
            RecognitionJob job = f.nextRecognition(); job.ready();
            for (int i = 0; i < 3; i++) f.takeClientTarget(f.target).done(200, starting, null);
            assertEquals(0, job.bytes);
            f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null);
            awaitCommit(f, job);
            assertTrue(job.bytes >= 24000);
            assertTrue(f.inputs.isEmpty());
        }
    }

    @Test public void voiceInterruptionFailedHeldHandoffLeavesNoSavedDictation() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            mic.start(f, false); f.holdReadyValidation = true;
            f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
            mic.speaking = true;
            f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null);
            RecognitionJob job = f.nextRecognition(); job.ready();
            NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
            String recordingId = (String)field(field(f.runtime, "active"), "recordingId");
            ((NativeVoiceAudio)field(f.runtime, "audio")).stop();
            validation.done(200, Fixture.inputContext(f.target), null); f.flush();
            f.assertRecordingDiscarded(recordingId);
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
            assertTrue(f.inputs.isEmpty());
        }
    }

    @Test public void voiceInterruptionBufferExpiresWithFeedbackWithoutSubmitting() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            mic.start(f, false);
            f.replay(false, f.target, "next", "Next");
            mic.speaking = true;
            NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
            assertEquals("Next", next.text);
            validation.done(200, Fixture.inputContext(f.target), null); f.flush();
            assertEquals("interruption_timeout", f.runtime.snapshot().getJSONArray("errors").getJSONObject(0).getString("code"));
            assertTrue(f.speech.transcriptions.isEmpty());
            assertTrue(f.inputs.isEmpty());
        }
    }

    @Test public void voiceInterruptionRejectedOrCancelledDuringValidationAdvancesTheQueue() throws Exception {
        for (String action : new String[]{"reject", "stop", "lost", "disable"}) try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            mic.start(f, false);
            f.replay(false, f.target, "later", "Still queued");
            mic.speaking = true;
            NativeVoiceHttp.Result gate = f.takeClientTarget(f.target);
            if (action.equals("reject")) gate.done(403, null, null);
            if (action.equals("stop")) assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            if (action.equals("lost")) mic.lost = true;
            if (action.equals("disable")) f.settings(NativeVoiceJson.object("interruptByVoice", false));
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(action, next);
            assertEquals("Still queued", next.text);
            if (!action.equals("reject")) gate.done(200, Fixture.inputContext(f.target), null);
            f.flush();
            assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.inputs.isEmpty());
            assertNull(field(field(f.runtime, "audio"), "interruption"));
        }
    }

    private static NativeVoiceHttp.Result drainHandsFreeReply(Fixture f, InterruptMic mic) throws Exception {
        String handoff = f.conversationalHandoff();
        f.settings(NativeVoiceJson.object("recognitionEndSilenceMs", 200));
        f.settleContinuous(handoff, "submit");
        f.openContinuousMic(f.target);
        f.receiveReply("Answer", false);
        SpeechJob spoken = mic.play(f);
        Object audio = field(f.runtime, "audio"), monitor = field(audio, "interruption");
        assertNotNull(monitor);
        spoken.listener.completed(spoken.id);
        NativeVoiceHttp.Result gate = f.takeClientTarget(f.target);
        assertEquals("validating", f.runtime.snapshot().getString("phase"));
        assertSame("The same monitor must survive physical playback drain", monitor, field(audio, "interruption"));
        JSONObject active = f.runtime.snapshot().getJSONObject("active");
        assertTrue(active.getBoolean("continuous"));
        assertTrue(active.getJSONObject("interruption").getBoolean("armed"));
        assertFalse(active.getJSONObject("interruption").getBoolean("speechDetected"));
        assertTrue(f.cues.isEmpty());
        return gate;
    }

    @Test public void handsFreeNaturalDrainKeepsFirstWordsLocalUntilReadyAndAheadOfQueuedSpeech() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            NativeVoiceHttp.Result gate = drainHandsFreeReply(f, mic);
            mic.speaking = true;
            long deadline = android.os.SystemClock.elapsedRealtime() + 2000;
            while (mic.frames.get() < mic.voicedFrames && android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
            assertTrue("Speech must be captured before validation", mic.frames.get() >= mic.voicedFrames);
            assertTrue(f.speech.transcriptions.isEmpty());
            f.holdReadyValidation = true;
            gate.done(200, Fixture.inputContext(f.target), null);
            RecognitionJob recognition = f.nextRecognition();
            recognition.ready();
            NativeVoiceHttp.Result ready = f.takeClientTarget(f.target);
            f.receiveReply("Next answer", false);
            assertFalse(recognition.cancelled);
            assertEquals(0, recognition.bytes);
            assertTrue(f.runtime.snapshot().getJSONObject("active").getJSONObject("interruption").getBoolean("armed"));
            ready.done(200, Fixture.inputContext(f.target), null);
            awaitCommit(f, recognition);
            assertTrue(recognition.bytes >= mic.voicedFrames * NativeVoiceInterruptionDetector.FRAME_BYTES);
            assertTrue(f.speech.speechRequests.isEmpty());
            assertTrue(f.cues.isEmpty());
        }
    }

    @Test public void handsFreeNaturalDrainDropsUnvalidatedAudioOnRevocation() throws Exception {
        for (String reason : new String[]{"stop", "lost", "superseded", "navigate"}) try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            NativeVoiceHttp.Result gate = drainHandsFreeReply(f, mic);
            mic.speaking = true;
            if (reason.equals("stop")) assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            if (reason.equals("lost")) {
                mic.lost = true;
                mic.awaitArmed(f, false);
            }
            if (reason.equals("navigate")) f.foreground(UUID.randomUUID().toString());
            JSONObject current = Fixture.inputContext(f.target);
            if (reason.equals("superseded")) NativeVoiceJson.put(current, "userInputRevision", 1);
            gate.done(200, current, null); f.flush();
            assertNull(reason, field(field(f.runtime, "audio"), "interruption"));
            assertTrue(reason, f.speech.transcriptions.isEmpty());
            assertTrue(reason, f.inputs.isEmpty());
        }
    }

    @Test public void handsFreeNaturalDrainRestartsWithoutBufferedAudioAfterExpiryOrDisablingInterruptions() throws Exception {
        for (boolean disable : new boolean[]{true, false}) try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            NativeVoiceHttp.Result gate = drainHandsFreeReply(f, mic);
            mic.speaking = true;
            long deadline = android.os.SystemClock.elapsedRealtime() + 8000;
            while (mic.frames.get() < 5 && android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
            assertTrue(mic.frames.get() >= 5);
            if (disable) f.settings(NativeVoiceJson.object("interruptByVoice", false));
            else while (f.runtime.snapshot().getJSONObject("active").has("interruption")
                && android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
            assertNull(field(field(f.runtime, "audio"), "interruption"));
            assertEquals("validating", f.runtime.snapshot().getString("phase"));
            gate.done(200, Fixture.inputContext(f.target), null);
            f.validateClientTarget(f.target);
            RecognitionJob recognition = f.nextRecognition();
            recognition.ready();
            checkFreshListening(f, recognition);
        }
    }

    @Test public void handsFreeNaturalDrainReadyCallbackQueuedAheadOfExpiryStillResumes() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            NativeVoiceHttp.Result gate = drainHandsFreeReply(f, mic);
            f.holdReadyValidation = true;
            gate.done(200, Fixture.inputContext(f.target), null);
            RecognitionJob recognition = f.nextRecognition();
            recognition.ready();
            NativeVoiceHttp.Result ready = f.takeClientTarget(f.target);
            f.onOwner(() -> {
                // The thread is ready, but the buffer expires before the owner can attach.
                ready.done(200, Fixture.inputContext(f.target), null);
                NativeVoiceAudio audio = (NativeVoiceAudio) field(f.runtime, "audio");
                Method expire = NativeVoiceAudio.class.getDeclaredMethod("expireHandoff", String.class);
                expire.setAccessible(true);
                expire.invoke(audio, field(field(f.runtime, "active"), "monitorId"));
            });
            checkFreshListening(f, recognition);
        }
    }

    private static void checkFreshListening(Fixture f, RecognitionJob recognition) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 3000;
        while (!"listening".equals(f.runtime.snapshot().getString("phase")) && android.os.SystemClock.elapsedRealtime() < deadline)
            Thread.sleep(10);
        assertEquals("listening", f.runtime.snapshot().getString("phase"));
        assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
        assertEquals(0, recognition.bytes);
        assertFalse(recognition.cancelled);
        assertEquals(0, f.errors("interruption_timeout"));
        assertTrue(f.cues.isEmpty());
    }

    @Test public void handsFreeNaturalDrainReservesOnlyTheFinalChunk() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String handoff = f.conversationalHandoff();
            f.settings(NativeVoiceJson.object("speechTextLimit", 14));
            f.settleContinuous(handoff, "submit");
            f.openContinuousMic(f.target);
            f.receiveReply("Second chunk. Third chunk.", false);
            InterruptMic mic = new InterruptMic();
            SpeechJob first = mic.play(f);
            Object audio = field(f.runtime, "audio");
            assertFalse((boolean)field(audio, "listenAfterDrain"));
            first.listener.completed(first.id);
            SpeechJob last = mic.play(f);
            assertEquals("Third chunk.", last.text);
            assertTrue((boolean)field(audio, "listenAfterDrain"));
            last.listener.completed(last.id);
            f.takeClientTarget(f.target);
            assertTrue(f.runtime.snapshot().getJSONObject("active").getJSONObject("interruption").getBoolean("armed"));
        }
    }

    @Test public void handsFreeNaturalDrainKeepsSilentCaptureInterruptibleByTheNextReply() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            drainHandsFreeReply(f, mic).done(200, Fixture.inputContext(f.target), null);
            RecognitionJob recognition = f.nextRecognition();
            recognition.ready();
            long deadline = android.os.SystemClock.elapsedRealtime() + 3000;
            while (!"listening".equals(f.runtime.snapshot().getString("phase")) && android.os.SystemClock.elapsedRealtime() < deadline)
                Thread.sleep(10);
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
            assertFalse(f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").optBoolean("speechDetected"));
            f.receiveReply("Another answer", false);
            f.nextSpoken("Another answer");
            assertTrue(recognition.cancelled);
            assertEquals(0, recognition.commits);
        }
    }

    @Test public void conversationYieldsSilentMicToAudibleFifoAndResumesWithoutCue() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.conversationalHandoff(), "submit");
            RecognitionJob silent = f.openContinuousMic(f.target);
            String discarded = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            f.runtime.captured(silent.captureId, captureFrame(0)); f.flush();
            f.settings(NativeVoiceJson.object("recognitionCues", true));
            // A silent Auto-listen in front of the spoken replies cannot displace the mic or block speech.
            f.receiveReply(null, true);
            assertEquals(1, f.queued());
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
            String other = UUID.randomUUID().toString();
            f.receiveReplyOn(other, "First answer", true, false);
            SpeechJob first = f.nextSpoken("First answer");
            assertTrue(silent.cancelled);
            f.assertRecordingDiscarded(discarded);
            assertEquals(0, silent.commits);
            assertEquals(other, f.runtime.snapshot().getJSONObject("active").getString("threadId"));
            f.replay(false, other, "second", "Second answer");
            f.runtime.captureEnded(silent.captureId);
            f.runtime.captured(silent.captureId, captureFrame(4000));
            f.runtime.drained(first.id); f.flush();
            SpeechJob second = f.nextSpoken("Second answer");
            assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            f.runtime.drained(second.id); f.flush();
            RecognitionJob resumed = f.openContinuousMic(f.target);
            assertNotEquals(silent.captureId, resumed.captureId);
            assertTrue(f.cues.isEmpty());
            assertTrue(f.inputs.isEmpty());
            assertEquals(1, f.queued());
            assertEquals(0, f.runtime.snapshot().getJSONObject("queue").getInt("audibleCount"));
        }
    }

    @Test public void conversationEnablingInterruptionsReleasesWaitAndRejectsSupersededPlayback() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.prepareContinuousWait(), "submit");
            assertEquals("waiting_for_update", f.runtime.snapshot().getString("phase"));
            f.settings(NativeVoiceJson.object("interruptByVoice", true));
            JSONObject fresh = Fixture.inputContext(f.target);
            NativeVoiceJson.put(fresh, "userInputRevision", 1);
            f.takeClientTarget(f.target).done(200, fresh, null); f.flush();
            assertEquals("validating", f.runtime.snapshot().getString("phase"));
            assertTrue(f.speech.speechRequests.isEmpty());
            assertEquals(0, f.queued());
            assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
        }
    }

    @Test public void conversationCancelsStartupForReadySpeechAndIgnoresStaleCallbacks() throws Exception {
        for (boolean arming : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            String handoff = f.conversationalHandoff();
            f.settings(NativeVoiceJson.object("recognitionCues", true, "autoListen", false));
            f.settleContinuous(handoff, "submit");
            NativeVoiceHttp.Result gate = f.takeClientTarget(f.target);
            Cue cue = null;
            if (arming) {
                gate.done(200, Fixture.inputContext(f.target), null);
                cue = f.cue(NativeVoiceCue.Kind.START);
            }
            f.receiveReply("Before listening", false);
            SpeechJob spoken = f.nextSpoken("Before listening");
            if (arming) f.runtime.drained(cue.id); else gate.done(200, Fixture.inputContext(f.target), null);
            f.flush();
            assertTrue(f.cues.isEmpty()); assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            f.runtime.drained(spoken.id); f.flush();
            f.openContinuousMic(f.target);
            assertTrue(f.cues.isEmpty());
        }
    }

    @Test public void conversationYieldsAtJournalCreationBeforeStartingRecognition() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.conversationalHandoff(), "submit");
            f.holdRecordingPreflight = true;
            f.validateClientTarget(f.target); f.validateClientTarget(f.target);
            NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS);
            assertNotNull(preflight);
            String id;
            try (WorkerBlock blocked = new WorkerBlock(f)) {
                preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.onOwner(() -> {});
                Object item = field(f.runtime, "active");
                assertNotNull(field(item, "recordingStart"));
                id = (String) field(item, "recordingId");
                f.enqueueReplyOn(f.target, "During startup", false, false);
                assertEquals(1, f.queued());
                assertTrue(f.speech.speechRequests.isEmpty());
            }
            f.flush();
            SpeechJob reply = f.nextSpoken("During startup");
            assertTrue(f.speech.transcriptions.isEmpty());
            f.assertRecordingDiscarded(id);
            f.holdRecordingPreflight = false;
            f.runtime.drained(reply.id); f.flush();
            f.openContinuousMic(f.target);
        }
    }

    @Test public void conversationWaitsForSpeakableEarlyTextAndResumesInGaps() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String handoff = f.conversationalHandoff();
            f.enableEarlyReplies();
            String id = "aaca".repeat(16), start = "It passed.", rest = " All four checks passed.";
            f.earlySpan(id, 0, 0, start);
            f.settleContinuous(handoff, "submit");
            RecognitionJob silent = f.openContinuousMic(f.target);
            assertEquals(1, f.queued()); assertFalse(silent.cancelled);
            f.earlySpan(id, 1, start.length(), rest);
            SpeechJob first = f.nextSpoken(start + rest);
            f.runtime.playbackSubmitted(first.id); f.runtime.drained(first.id); f.flush();
            f.openContinuousMic(f.target);
            assertEquals(1, f.queued());
            f.earlySpan(id, 2, start.length() + rest.length(), " " + NEXT_SENTENCE);
            SpeechJob next = f.nextSpoken(NEXT_SENTENCE);
            f.earlyTerminal(id, start + rest + " " + NEXT_SENTENCE + " Tail.", true);
            f.runtime.drained(next.id); f.flush();
            SpeechJob last = f.nextSpoken("Tail.");
            f.runtime.drained(last.id); f.flush();
            f.openContinuousMic(f.target);
            assertEquals(0, f.queued()); assertTrue(f.inputs.isEmpty());
        }
    }

    @Test public void conversationRetainsInterruptionTargetAcrossStreamGapsUntilDisarmed() throws Exception {
        for (boolean terminal : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            String handoff = f.conversationalHandoff();
            f.enableEarlyReplies();
            String id = "bacd".repeat(16), start = "It passed. All four checks passed.";
            f.earlySpan(id, 0, 0, start);
            f.settleContinuous(handoff, "submit");
            InterruptMic mic = new InterruptMic();
            SpeechJob first = mic.play(f);
            String chosen = UUID.randomUUID().toString();
            f.foreground(chosen);
            JSONObject command = NativeVoiceJson.object("interactionId", id, "threadId", chosen);
            assertNull(f.command("retargetInterruption", command));
            f.foreground(f.target);
            first.listener.completed(first.id);
            f.openContinuousMic(f.target);
            if (terminal) {
                f.holdPlaybackValidation = true;
                f.earlyTerminal(id, start + " " + NEXT_SENTENCE, true);
                NativeVoiceHttp.Result gate = f.takeClientTarget(f.target);
                JSONObject validating = f.runtime.snapshot();
                assertTrue(validating.getJSONObject("actions").getBoolean("canRetarget"));
                assertEquals(chosen, NativeVoiceRuntimeService.notificationTarget(validating).getString("threadId"));
                assertFalse(validating.getJSONObject("active").getJSONObject("interruption").getBoolean("armed"));
                gate.done(200, Fixture.inputContext(f.target), null);
            } else f.earlySpan(id, 1, start.length(), " " + NEXT_SENTENCE);
            SpeechJob next = mic.play(f);
            assertEquals(chosen, NativeVoiceRuntimeService.notificationTarget(f.runtime.snapshot()).getString("threadId"));
            if (terminal) {
                f.settings(NativeVoiceJson.object("interruptByVoice", false));
                JSONObject state = f.runtime.snapshot();
                assertFalse(state.getJSONObject("actions").getBoolean("canRetarget"));
                assertFalse(state.getJSONObject("active").has("interruption"));
                assertEquals(f.target, NativeVoiceRuntimeService.notificationTarget(state).getString("threadId"));
                assertFalse(next.cancelled);
            } else {
                mic.speaking = true;
                assertNotNull(f.takeClientTarget(chosen));
                assertTrue(next.cancelled);
            }
        }
    }

    @Test public void voiceInterruptionAllowsRetargetBetweenAudioChunks() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            InterruptMic mic = new InterruptMic();
            SpeechJob first = mic.start(f, true);
            String chosen = UUID.randomUUID().toString(), id = "bada".repeat(16);
            f.foreground(chosen);
            first.listener.completed(first.id);
            mic.awaitArmed(f, false);
            JSONObject state = f.runtime.snapshot();
            assertEquals("waiting_for_reply_text", state.getString("phase"));
            assertTrue(state.getJSONObject("actions").getBoolean("canRetarget"));
            assertNull(f.command("retargetInterruption", NativeVoiceJson.object("interactionId", id, "threadId", chosen)));
            f.earlySpan(id, "turn.progress", "comment", 1, OPENING.length(), " " + NEXT_SENTENCE);
            mic.play(f);
            mic.speaking = true;
            assertNotNull(f.takeClientTarget(chosen));
        }
    }

    @Test public void conversationKeepsTheSameMicWhenAllEarlyWordsHavePlayed() throws Exception {
        for (boolean pendingSwitch : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            String handoff = f.conversationalHandoff();
            f.enableEarlyReplies();
            String id = "aabc".repeat(16), text = "It passed. All four checks passed.";
            f.earlySpan(id, 0, 0, text);
            f.settleContinuous(handoff, "submit");
            SpeechJob first = f.nextSpoken(text);
            f.runtime.playbackSubmitted(first.id); f.runtime.drained(first.id); f.flush();
            RecognitionJob listening = f.openContinuousMic(f.target);
            assertEquals(1, f.queued());
            f.holdPlaybackValidation = true;
            if (pendingSwitch) {
                JSONObject command = f.clientSwitch(UUID.randomUUID().toString(), true);
                NativeVoiceJson.put(command, "sourceTurnId", "early-turn");
                assertEquals("accepted", f.clientCommand(command).getString("status"));
                assertEquals("accepted", f.settleClientSwitch(command, id).getString("status"));
                assertTrue(f.stagedClientActions().contains(command.getString("id")));
            }
            f.earlyTerminal(id, text, true);
            assertEquals(0, f.queued());
            if (pendingSwitch) {
                // Even an empty continuation must not release a switch superseded by newer input.
                JSONObject fresh = Fixture.inputContext(f.target);
                NativeVoiceJson.put(fresh, "userInputRevision", 1);
                f.takeClientTarget(f.target).done(200, fresh, null); f.flushEvents();
                assertTrue(f.stagedClientActions().isEmpty()); assertTrue(f.openThreads.isEmpty());
                assertTrue(f.speech.speechRequests.isEmpty());
                f.openContinuousMic(f.target);
                continue;
            }
            assertFalse(listening.cancelled);
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
            assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.speechRequests.isEmpty());
            f.receiveReply("Next reply", false);
            assertTrue(listening.cancelled);
            f.validateClientTarget(f.target);
            f.nextSpoken("Next reply");
        }
    }

    @Test public void conversationKeepsEarlyDeadlinesWhileTheMicIsListening() throws Exception {
        for (boolean urgent : new boolean[]{ true, false }) try (Fixture f = new Fixture(false, false)) {
            String handoff = f.conversationalHandoff();
            f.enableEarlyReplies();
            AtomicLong clock = new AtomicLong(10000);
            f.onOwner(() -> set(f.runtime, "earlyClock", (java.util.function.LongSupplier) clock::get));
            if (urgent) f.settings(NativeVoiceJson.object("announceEvents", true));
            f.settleContinuous(handoff, "submit");
            f.openContinuousMic(f.target);
            f.earlySpan("caba".repeat(16), 0, 0, "Yes.");
            if (urgent) {
                // The preamble plays first. The short body is still waiting for its next sentence.
                SpeechJob header = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(header);
                f.runtime.drained(header.id); f.flush();
                f.openContinuousMic(f.target);
            }
            clock.set(10500);
            if (urgent) f.urgentNotice("approval.requested");
            else f.receiveReply("Other answer", false);
            long deadline = urgent ? 12500 : 70000;
            clock.set(deadline - 1); f.runtime.deviceAwake(); f.flush();
            assertEquals(2, f.queued());
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
            clock.set(deadline); f.runtime.deviceAwake(); f.flush();
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
            assertTrue(next.text.contains(urgent ? "Urgent" : "Other answer"));
            assertEquals(0, f.queued());
            f.runtime.drained(next.id); f.flush();
            f.openContinuousMic(f.target);
        }
    }

    @Test public void conversationRecoversFromRefusedPlaybackAndStagedFailure() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.conversationalHandoff(), "submit");
            f.openContinuousMic(f.target);
            f.holdPlaybackValidation = true;
            String other = UUID.randomUUID().toString();
            f.receiveReplyOn(other, "No access", true, false);
            f.takeClientTarget(other).done(403, null, null); f.flush();
            f.openContinuousMic(f.target);
            assertTrue(f.speech.speechRequests.isEmpty());
            assertEquals(1, f.errors("target_unavailable"));
        }
        try (Fixture f = new Fixture(false, false)) {
            String handoff = f.conversationalHandoff();
            f.enableEarlyReplies();
            f.settings(NativeVoiceJson.object("speechTextLimit", 14));
            String id = "abca".repeat(16);
            f.earlySpan(id, 0, 0, "A B C D E F.");
            f.settleContinuous(handoff, "submit");
            SpeechJob first = f.nextSpoken("A B C D E F.");
            f.earlyTerminal(id, "A B C D E F. Second chunk. Third chunk.", true);
            f.runtime.drained(first.id); f.flush();
            SpeechJob second = f.nextSpoken("Second chunk. ");
            SpeechJob staged = f.stageNextWhilePlaying();
            f.runtime.failed(staged.id, "invalid_pcm"); f.flush();
            assertTrue(staged.cancelled); assertFalse(second.cancelled);
            f.runtime.drained(second.id); f.flush();
            f.openContinuousMic(f.target);
        }
    }

    @Test public void conversationDisablingInterruptionsKeepsPlaybackAndReservedMic() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.conversationalHandoff(), "submit");
            f.openContinuousMic(f.target);
            f.receiveReply("Current", true);
            SpeechJob current = f.nextSpoken("Current");
            f.receiveReply("Later", true);
            f.settings(NativeVoiceJson.object("interruptByVoice", false));
            assertFalse(current.cancelled);
            f.runtime.drained(current.id); f.flush();
            f.openContinuousMic(f.target);
            assertEquals(1, f.queued());
            assertTrue(f.speech.speechRequests.isEmpty());
        }
    }

    @Test public void conversationKeepsManualAndAlreadySpokenRecordingsThroughPauses() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.policy(true, false, "speak");
            f.settings(NativeVoiceJson.object("interruptByVoice", true, "announceEvents", false));
            assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", f.target, "continuous", true)));
            RecognitionJob manual = f.openContinuousMic(f.target);
            f.receiveReply("Recording comes first", false);
            assertEquals(1, f.queued()); assertFalse(manual.cancelled);
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
        }
        try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.conversationalHandoff(), "steer");
            RecognitionJob spoken = f.openContinuousMic(f.target);
            f.runtime.captured(spoken.captureId, captureFrame(4000));
            f.runtime.captured(spoken.captureId, captureFrame(0));
            f.receiveReply("Wait for the pause to end", true);
            assertEquals(1, f.queued()); assertFalse(spoken.cancelled);
            assertTrue(f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getBoolean("speechDetected"));
            assertTrue(f.speech.speechRequests.isEmpty());
        }
    }

    @Test public void conversationPreservesHeldRecordingAndInPlaceOptIn() throws Exception {
        for (boolean held : new boolean[]{ true, false }) try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.conversationalHandoff(), "queue");
            RecognitionJob silent = f.openContinuousMic(f.target);
            String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            if (held) assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)));
            else for (boolean enabled : new boolean[]{ false, true })
                assertNull(f.command("setContinuousDictation", NativeVoiceJson.object("recordingId", id, "enabled", enabled)));
            f.receiveReply("Later", false);
            assertEquals(1, f.queued()); assertFalse(silent.cancelled);
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
        }
    }

    @Test public void conversationHonorsListenNowStopAndNavigationWithPendingSpeech() throws Exception {
        for (String command : new String[]{ "skipCurrentPlayback", "recordDuringPlayback", "stopPlayback", "stopCurrentInteraction" })
            try (Fixture f = new Fixture(false, false)) {
                String handoff = f.conversationalHandoff();
                f.receiveReply("First", true);
                f.assertComposerPresentationHeld();
                f.receiveReply("Next", false);
                f.settleContinuous(handoff, "submit");
                SpeechJob first = f.nextSpoken("First");
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                String next = UUID.randomUUID().toString();
                f.foreground(next);
                assertNull(f.command(command, new JSONObject()));
                f.runtime.drained(first.id); f.flush();
                if (command.startsWith("stop")) {
                    f.nextSpoken("Next");
                    assertFalse(f.runtime.snapshot().getJSONObject("active").optBoolean("continuous"));
                } else {
                    f.openContinuousMic(next);
                    assertEquals(1, f.queued());
                    assertTrue(f.speech.speechRequests.isEmpty());
                }
            }
    }

    @Test public void conversationInterruptionSendsToSpokenThreadThenRestoresListeningTarget() throws Exception {
        for (boolean blank : new boolean[]{ false, true }) try (Fixture f = new Fixture(false, false)) {
            f.settleContinuous(f.conversationalHandoff(), "submit");
            f.openContinuousMic(f.target);
            String other = UUID.randomUUID().toString(), destination = blank ? UUID.randomUUID().toString() : f.target;
            f.receiveReplyOn(other, "Spoken on another thread", true, false);
            InterruptMic mic = new InterruptMic();
            SpeechJob reply = mic.play(f);
            if (blank) f.foreground(destination);
            mic.speaking = true;
            f.validateClientTarget(other);
            assertTrue(reply.cancelled);
            RecognitionJob interruption = f.nextRecognition();
            interruption.ready(); awaitCommit(f, interruption);
            interruption.complete(blank ? "" : "One more thing"); f.flush();
            if (!blank) {
                NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
                assertEquals("/api/threads/" + other + "/inputs", f.lastInputPath.get());
                JSONObject receipt = f.submissionReceipt("queue", "accepted");
                NativeVoiceJson.put(receipt, "threadId", other);
                NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
                post.done(200, receipt, null); f.flush();
            }
            f.openContinuousMic(destination);
            assertEquals(blank ? 0 : 1, f.inputAttempts.get());
        }
    }

    @Test public void continuousComposerRearmsOnlyAfterAdmissionAndBeforePlayback() throws Exception {
        for (String result : new String[] { "admitted", "failed", "cancelled", "expired", "late_exit", "disconnect" }) {
            try (Fixture f = new Fixture(false, false)) {
                ComposerWatchdog watchdog = f.composerWatchdog();
                JSONObject offer = f.composerOfferWithQueuedReply(true);
                String handoff = offer.getString("handoffId");
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                    "outcome", "accepted", "submissionPending", true)));
                f.assertComposerPresentationHeld();
                assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
                f.runtime.nativeVisibility(false); f.flush();
                if (result.equals("cancelled")) assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                if (result.equals("late_exit")) assertNull(f.command("setContinuousDictation",
                    NativeVoiceJson.object("recordingId", offer.getString("recordingId"), "enabled", false)));
                if (result.equals("expired")) watchdog.now.addAndGet(NativeVoiceComposerSubmissions.TIMEOUT_MS);
                assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff,
                    "admittedMode", result.equals("failed") ? null : "submit")));
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                if (result.equals("disconnect")) {
                    assertEquals("validating", f.runtime.snapshot().getString("phase"));
                    f.onOwner(f.runtime::clientDisconnected);
                    validation.done(200, Fixture.inputContext(f.target), null); f.flush();
                    // The posted drain must validate the queued playback without waiting for another event.
                    f.takeClientTarget(f.target);
                }
                if (result.equals("admitted")) {
                    assertEquals(1, f.queued());
                    assertEquals("validating", f.runtime.snapshot().getString("phase"));
                    assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
                    validation.done(200, Fixture.inputContext(f.target), null); f.flush();
                    JSONObject running = Fixture.inputContext(f.target);
                    NativeVoiceJson.put(running, "activityToken", "running");
                    f.takeClientTarget(f.target).done(200, running, null); f.flush();
                    assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                    assertEquals(1, f.queued());
                    assertNotEquals(offer.getString("recordingId"),
                        f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id"));
                } else {
                    assertEquals(0, f.queued());
                    assertEquals("synthesizing", f.runtime.snapshot().getString("phase"));
                    assertTrue(f.speech.transcriptions.isEmpty());
                }
                assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void continuousPlaysOnlyTheNewTurnsFirstUpdateBeforeResumingOnTheViewedThread() throws Exception {
        for (boolean buffered : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                String handoff = f.prepareContinuousWait();
                String update = UUID.randomUUID().toString();
                if (buffered) f.itemNotice("turn.progress", update, "item", "Making progress.", 1);
                f.settleContinuous(handoff, "submit");
                if (!buffered) {
                    assertEquals("waiting_for_update", f.runtime.snapshot().getString("phase"));
                    assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canSkip"));
                    f.earlyTerminal(update, "Finished already.", true, false, 1);
                }
                assertEquals("synthesizing", f.runtime.snapshot().getString("phase"));
                assertEquals(update, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
                assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getInt("audibleCount"));
                JSONObject fresh = Fixture.inputContext(f.target);
                NativeVoiceJson.put(fresh, "userInputRevision", 1);
                f.takeClientTarget(f.target).done(200, fresh, null); f.flush();
                SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(job);
                f.runtime.playbackSubmitted(job.id); f.flush();
                String destination = UUID.randomUUID().toString();
                f.foreground(destination);
                f.expireFirstUpdate();
                assertEquals("speaking", f.runtime.snapshot().getString("phase"));
                assertTrue(f.contexts.isEmpty());
                f.runtime.drained(job.id); f.flush();
                assertNotNull(f.takeClientTarget(destination));
                assertEquals("validating", f.runtime.snapshot().getString("phase"));
                assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
                assertEquals("The older answer still has its place", 1, f.queued());
                assertTrue(f.contexts.isEmpty());
            }
        }
    }

    @Test public void silentCompletionResumesContinuousOnceWithoutSpeechOrAnotherFollowup() throws Exception {
        for (boolean buffered : new boolean[]{false, true}) {
            try (Fixture f = new Fixture(false, false)) {
                String handoff = f.prepareContinuousWait();
                if (!buffered) f.settleContinuous(handoff, "submit");
                f.earlyTerminal(UUID.randomUUID().toString(), " \u200b", !buffered, false, 1);
                if (buffered) f.settleContinuous(handoff, "submit");
                assertNotNull(f.takeClientTarget(f.target));
                assertEquals("validating", f.runtime.snapshot().getString("phase"));
                assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
                assertEquals("Only the older answer remains", 1, f.queued());
                assertTrue(f.contexts.isEmpty());
                assertTrue(f.speech.speechRequests.isEmpty());
            }
        }
    }

    @Test public void firstUpdateControlsKeepTheSessionTargetAndUnrelatedPlayback() throws Exception {
        for (String action : new String[]{ "recordDuringPlayback", "stopPlayback", "headset" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.settleContinuous(f.prepareContinuousWait(), "submit");
                f.itemNotice("turn.progress", UUID.randomUUID().toString(), "item", "Looking into it.", 1);
                JSONObject fresh = Fixture.inputContext(f.target);
                NativeVoiceJson.put(fresh, "userInputRevision", 1);
                f.takeClientTarget(f.target).done(200, fresh, null); f.flush();
                SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(job);
                f.runtime.playbackSubmitted(job.id); f.flush();
                String destination = UUID.randomUUID().toString();
                f.foreground(destination);
                f.settings(NativeVoiceJson.object("waitForFirstUpdate", false));
                assertEquals("speaking", f.runtime.snapshot().getString("phase"));
                if (action.equals("headset")) { f.runtime.notificationAction("headset"); f.flush(); }
                else assertNull(f.command(action, new JSONObject()));
                boolean stop = action.equals("stopPlayback");
                assertNotNull(f.takeClientTarget(stop ? f.target : destination));
                assertEquals(stop ? "synthesizing" : "validating", f.runtime.snapshot().getString("phase"));
                assertEquals(!stop, f.runtime.snapshot().getJSONObject("active").optBoolean("continuous"));
                assertEquals(stop ? 0 : 1, f.queued());
            }
        }
    }

    @Test public void unheardUpdateReturnsToItsPlaceUnlessExplicitlySkipped() throws Exception {
        for (String action : new String[]{ "timeout", "navigate", "skip", "disable" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.settleContinuous(f.prepareContinuousWait(), "submit");
                String update = UUID.randomUUID().toString();
                f.earlyTerminal(update, "Not heard yet.", true, false, 1);
                NativeVoiceHttp.Result stale = f.takeClientTarget(f.target);
                String destination = f.target;
                switch (action) {
                    case "navigate": destination = UUID.randomUUID().toString(); f.foreground(destination); break;
                    case "timeout": f.expireFirstUpdate(); break;
                    case "disable": f.settings(NativeVoiceJson.object("waitForFirstUpdate", false)); break;
                    case "skip": assertNull(f.command("skipCurrentPlayback", new JSONObject())); break;
                }
                assertNotNull(f.takeClientTarget(destination));
                stale.done(200, Fixture.inputContext(f.target), null); f.flush();
                assertEquals("validating", f.runtime.snapshot().getString("phase"));
                assertEquals(action.equals("skip") ? 1 : 2, f.queued());
                f.onOwner(() -> {
                    NativeVoiceQueue queue = (NativeVoiceQueue) field(f.runtime, "queue");
                    assertNotEquals(update, queue.take().id);
                    if (action.equals("skip")) assertNull(queue.take());
                    else {
                        NativeVoiceQueue.Item saved = queue.take();
                        assertEquals(update, saved.id);
                        assertFalse(saved.followUp);
                    }
                });
            }
        }
    }

    @Test public void firstUpdateWaitCanEndWithoutSpeechAndNeverBlocksAQueueOrSteer() throws Exception {
        for (String action : new String[] { "stop", "skip", "timeout", "navigate", "disable", "steer", "queue" }) {
            try (Fixture f = new Fixture(false, false)) {
                String destination = f.target;
                boolean submit = !action.equals("steer") && !action.equals("queue");
                f.settleContinuous(f.prepareContinuousWait(), submit ? "submit" : action);
                if (submit) {
                    assertEquals("waiting_for_update", f.runtime.snapshot().getString("phase"));
                    assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
                    assertTrue(f.contexts.isEmpty());
                    switch (action) {
                        case "stop": assertNull(f.command("stopCurrentInteraction", new JSONObject())); break;
                        case "skip": assertNull(f.command("skipCurrentPlayback", new JSONObject())); break;
                        case "timeout": f.expireFirstUpdate(); break;
                        case "navigate": destination = UUID.randomUUID().toString(); f.foreground(destination); break;
                        case "disable": f.settings(NativeVoiceJson.object("waitForFirstUpdate", false)); break;
                    }
                }
                assertNotNull(f.takeClientTarget(destination));
                assertEquals(action.equals("stop") ? "synthesizing" : "validating", f.runtime.snapshot().getString("phase"));
                assertEquals(!action.equals("stop"), f.runtime.snapshot().getJSONObject("active").optBoolean("continuous"));
                assertEquals(action.equals("stop") ? 0 : 1, f.queued());
                assertTrue(f.contexts.isEmpty());
            }
        }
    }

    @Test public void directAdmittedModeDeterminesWhetherContinuousListensImmediately() throws Exception {
        for (String mode : new String[] { "submit", "queue", "steer" }) {
            try (Fixture f = new Fixture(false, false)) {
                NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
                String capture = f.recognizing(false);
                f.onOwner(() -> {
                    Object active = field(f.runtime, "active");
                    set(active, "continuous", true); set(active, "listenInputRevision", 0L);
                });
                f.settings(NativeVoiceJson.object("audioMode", "speak", "waitForFirstUpdate", true, "autoListen", false));
                f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress");
                f.result(capture, true, "Review my message");
                JSONObject beforeSend = Fixture.inputContext(f.target);
                NativeVoiceJson.put(beforeSend, "userInputRevision", 3);
                f.takeClientTarget(f.target).done(200, beforeSend, null); f.flush();
                NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
                JSONObject receipt = f.submissionReceipt(mode, "accepted");
                NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
                post.done(200, receipt, null); f.flush();
                if (mode.equals("submit")) {
                    assertEquals("waiting_for_update", f.runtime.snapshot().getString("phase"));
                    assertTrue(f.contexts.isEmpty());
                    assertEquals(4L, ((NativeVoiceFirstUpdate) field(field(f.runtime, "active"), "firstUpdate")).inputRevision);
                    f.settings(NativeVoiceJson.object("audioMode", "input"));
                }
                assertNotNull(f.takeClientTarget(f.target));
                assertEquals("validating", f.runtime.snapshot().getString("phase"));
                assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
            }
        }
    }

    @Test public void slowFirstUpdateLookupCannotDelayOrDuplicateTheSubmission() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            String capture = f.recognizing(false);
            f.onOwner(() -> set(field(f.runtime, "active"), "continuous", true));
            f.settings(NativeVoiceJson.object("audioMode", "speak", "waitForFirstUpdate", true));
            f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress");
            f.result(capture, true, "Send without waiting");
            NativeVoiceHttp.Result late = f.takeClientTarget(f.target);
            NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
            late.done(200, Fixture.inputContext(f.target), null); f.flush();
            JSONObject receipt = f.submissionReceipt("submit", "accepted");
            NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
            post.done(200, receipt, null); f.flush();
            assertNotNull(f.takeClientTarget(f.target));
            assertEquals("validating", f.runtime.snapshot().getString("phase"));
            assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void navigationReplacesAPinnedStartAndIgnoresTheOldValidationAndPreflight() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input"); f.holdRecordingPreflight = true;
            String viewed = UUID.randomUUID().toString(), first = UUID.randomUUID().toString(), next = UUID.randomUUID().toString();
            f.foreground(viewed);
            assertNull(f.command("startManualListen", NativeVoiceJson.object("continuous", true)));
            NativeVoiceHttp.Result old = f.takeClientTarget(f.target);
            f.foreground(viewed); assertTrue(f.contexts.isEmpty());
            f.foreground(first); old.done(404, null, null); f.flush();
            for (int i = 0; i < 2; i++) { f.takeClientTarget(first).done(200, Fixture.inputContext(first), null); f.flush(); }
            assertEquals("arming", f.runtime.snapshot().getString("phase"));
            NativeSpeechCatalog.PreflightResult oldPreflight = f.preflights.poll(10, TimeUnit.SECONDS);
            assertNotNull(oldPreflight);
            f.foreground(next); oldPreflight.done(null, "invalid_speech_configuration"); f.flush();
            assertNotNull(f.takeClientTarget(next));
            assertEquals(next, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertTrue(f.speech.transcriptions.isEmpty());
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void navigationDuringHeldStartupWaitsForJournalCleanupAndCanBeCancelled() throws Exception {
        for (boolean stop : new boolean[]{ false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.holdRecordingPreflight = true;
                f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
                f.foreground(f.target);
                assertNull(f.command("startManualListen", NativeVoiceJson.object("continuous", true)));
                for (int i = 0; i < 2; i++) { f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null); f.flush(); }
                NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS);
                assertNotNull(preflight);
                String first = UUID.randomUUID().toString(), latest = UUID.randomUUID().toString();
                try (WorkerBlock blocked = new WorkerBlock(f)) {
                    preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.onOwner(() -> {});
                    assertNotNull(field(field(f.runtime, "active"), "recordingStart"));
                    for (String thread : new String[]{ first, latest }) {
                        assertNull(f.beginCommand("setForegroundContext", NativeVoiceJson.object("visible", true,
                            "composerAvailable", false, "threadId", thread)).await());
                        assertTrue((boolean) field(f.runtime, "dictationOperationPending"));
                        assertTrue(f.contexts.isEmpty());
                        assertEquals(thread, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                    }
                    if (stop) assertNull(f.beginCommand("stopCurrentInteraction", NativeVoiceJson.object("interactionId",
                        f.runtime.snapshot().getJSONObject("active").getString("id"))).await());
                }
                f.flush();
                assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
                if (stop) assertTrue(f.runtime.snapshot().isNull("active"));
                else assertNotNull(f.takeClientTarget(latest));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void failedSilentHeldNavigationLeavesNoBlockingRecording() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.foreground(f.target); f.recognizing(false, true);
            Object active = field(f.runtime, "active");
            f.onOwner(() -> {
                set(active, "continuous", true); set(f.runtime, "phase", "listening");
                assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(0)));
            });
            String destination = UUID.randomUUID().toString();
            f.foreground(destination);
            NativeVoiceHttp.Result validation = f.takeClientTarget(destination);
            assertEquals("operation_pending", f.runtime.snapshot().getJSONObject("actions").getString("keepListeningBlockedReason"));
            assertEquals("recording_operation_pending", f.command("setKeepListening", NativeVoiceJson.object(
                "recordingId", field(active, "recordingId"), "enabled", false)));
            validation.done(404, null, null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertNull(field(f.runtime, "retainedDictation"));
            assertEquals("idle", f.runtime.snapshot().getString("phase"));
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void continuousNavigationBeforeSpeechDiscardsStaleChecksAndLocksTheSpokenDestination() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.foreground(f.target); String capture = f.recognizing(false, false, true);
            Object active = field(f.runtime, "active");
            f.onOwner(() -> { set(active, "continuous", true); set(f.runtime, "phase", "listening"); });
            String first = UUID.randomUUID().toString(), second = UUID.randomUUID().toString();
            f.foreground(first); NativeVoiceHttp.Result stale = f.takeClientTarget(first);
            f.foreground(second); NativeVoiceHttp.Result current = f.takeClientTarget(second);
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canSend"));
            stale.done(404, null, null); f.flush();
            assertEquals(second, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            f.onOwner(() -> ((NativeVoiceCapturePolicy) field(active, "capturePolicy")).accept(captureFrame(4000)));
            f.foregroundComposer(first, true, "steer");
            assertEquals(second, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            f.result(capture, true, "Send to the second thread");
            assertFalse("Never use the first thread's Steer mode for the second", (boolean) field(active, "frozenSteer"));
            assertTrue(f.inputs.isEmpty());
            JSONObject attaching = Fixture.inputContext(second);
            NativeVoiceJson.put(attaching, "manualListenStatus", "initializing");
            current.done(200, attaching, null); f.flush();
            // Stay cold beyond the former six retries. A completed transcript remains fenced.
            for (int check = 0; check < 6; check++) {
                f.takeClientTarget(second).done(200, attaching, null); f.flush();
                assertTrue(f.inputs.isEmpty());
            }
            f.takeClientTarget(second).done(200, Fixture.inputContext(second), null); f.flush();
            NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
            assertEquals("/api/threads/" + Uri.encode(second) + "/inputs", f.lastInputPath.get());
            assertEquals("queue", f.lastRequest.get().getJSONObject("runningPolicy").getString("mode"));
            JSONObject receipt = f.submissionReceipt("submit", "accepted");
            NativeVoiceJson.put(receipt, "threadId", second);
            NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
            post.done(200, receipt, null); f.flush();
            NativeVoiceJson.put(attaching, "threadId", first);
            for (int check = 0; check < 7; check++) {
                f.takeClientTarget(first).done(200, attaching, null); f.flush();
            }
            assertNotNull(f.takeClientTarget(first));
            assertEquals("validating", f.runtime.snapshot().getString("phase"));
            assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
            assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void explicitTargetAfterSpeechOverridesDeferredNavigation() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foreground(f.target); f.recognizing(false);
            Object active = field(f.runtime, "active");
            f.onOwner(() -> {
                set(active, "continuous", true); set(f.runtime, "phase", "listening");
                ((NativeVoiceCapturePolicy) field(active, "capturePolicy")).accept(captureFrame(4000));
            });
            String viewed = UUID.randomUUID().toString(), chosen = UUID.randomUUID().toString();
            f.foreground(viewed);
            assertEquals(viewed, field(active, "nextThreadId"));
            assertNull(f.command("retargetActiveRecognition", NativeVoiceJson.object("threadId", chosen)));
            assertEquals(chosen, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertNull(field(active, "nextThreadId"));
            assertTrue(f.contexts.isEmpty());
        }
    }

    @Test public void explicitTargetUsesChosenThreadsRevisionForTheFirstUpdate() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.foreground(f.target); String capture = f.recognizing(false);
            Object active = field(f.runtime, "active");
            f.onOwner(() -> {
                set(active, "continuous", true); set(active, "listenInputRevision", 42L); set(f.runtime, "phase", "listening");
            });
            f.settings(NativeVoiceJson.object("audioMode", "speak", "waitForFirstUpdate", true, "autoListen", false));
            f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress");
            String chosen = UUID.randomUUID().toString();
            assertNull(f.command("retargetActiveRecognition", NativeVoiceJson.object("threadId", chosen)));
            f.result(capture, true, "Check this message");
            JSONObject context = Fixture.inputContext(chosen);
            NativeVoiceJson.put(context, "userInputRevision", 7);
            f.takeClientTarget(chosen).done(200, context, null); f.flush();
            NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
            assertEquals("/api/threads/" + Uri.encode(chosen) + "/inputs", f.lastInputPath.get());
            JSONObject receipt = f.submissionReceipt("submit", "accepted");
            NativeVoiceJson.put(receipt, "threadId", chosen);
            NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
            post.done(200, receipt, null); f.flush();
            assertEquals("waiting_for_update", f.runtime.snapshot().getString("phase"));
            NativeVoiceFirstUpdate update = (NativeVoiceFirstUpdate) field(field(f.runtime, "active"), "firstUpdate");
            assertEquals(8L, update.inputRevision);
            assertEquals(chosen, update.threadId);
        }
    }

    @Test public void coldNavigationFailsClosedOnRefusalOrNewInputAndHonorsStop() throws Exception {
        for (String outcome : new String[]{"unavailable", "superseded", "stop"}) try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.foreground(f.target); String capture = f.recognizing(false);
            f.onOwner(() -> { set(field(f.runtime, "active"), "continuous", true); set(f.runtime, "phase", "listening"); });
            String destination = UUID.randomUUID().toString();
            f.foreground(destination);
            JSONObject attaching = Fixture.inputContext(destination);
            NativeVoiceJson.put(attaching, "manualListenStatus", "initializing");
            f.takeClientTarget(destination).done(200, attaching, null); f.flush();
            NativeVoiceHttp.Result retry = f.takeClientTarget(destination);
            if (outcome.equals("stop")) {
                assertNull(f.command("stopCurrentInteraction", NativeVoiceJson.object(
                    "interactionId", f.runtime.snapshot().getJSONObject("active").getString("id"))));
                retry.done(200, Fixture.inputContext(destination), null);
            } else {
                f.result(capture, true, "Do not send");
                JSONObject current = Fixture.inputContext(destination);
                if (outcome.equals("unavailable")) NativeVoiceJson.put(current, "manualListenStatus", "unavailable");
                else NativeVoiceJson.put(current, "userInputRevision", 1);
                retry.done(200, current, null);
            }
            f.flush();
            assertTrue(outcome, f.runtime.snapshot().isNull("active"));
            assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void stalledNavigationTimesOutAndIgnoresLateReadiness() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.foreground(f.target); String capture = f.recognizing(false);
            f.onOwner(() -> { set(field(f.runtime, "active"), "continuous", true); set(f.runtime, "phase", "listening"); });
            String destination = UUID.randomUUID().toString();
            long started = android.os.SystemClock.elapsedRealtime();
            f.foreground(destination); NativeVoiceHttp.Result stalled = f.takeClientTarget(destination);
            f.result(capture, true, "Never send a stale recording");
            while (!f.runtime.snapshot().isNull("active") && android.os.SystemClock.elapsedRealtime() - started < 15000)
                Thread.sleep(50);
            assertTrue(android.os.SystemClock.elapsedRealtime() - started >= 9900);
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals("target_start_timeout", f.lastError().getString("code"));
            stalled.done(200, Fixture.inputContext(destination), null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void rejectedNavigationCannotSendCapturedSpeechToEitherTarget() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.foreground(f.target); String capture = f.recognizing(false);
            f.onOwner(() -> { set(field(f.runtime, "active"), "continuous", true); set(f.runtime, "phase", "listening"); });
            String destination = UUID.randomUUID().toString();
            f.foreground(destination); NativeVoiceHttp.Result validation = f.takeClientTarget(destination);
            f.result(capture, true, "Do not send");
            assertTrue(f.inputs.isEmpty());
            validation.done(404, null, null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void blockedToggleCannotTurnOffContinuousDictation() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false);
            Object active = field(f.runtime, "active");
            f.onOwner(() -> {
                set(f.runtime, "phase", "listening"); set(active, "continuous", true);
                set(active, "recordingMutationPending", true);
            });
            assertEquals("recording_operation_pending", f.command("setContinuousDictation", NativeVoiceJson.object(
                "recordingId", field(active, "recordingId"), "enabled", false)));
            assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
            assertFalse((boolean) field(active, "captureStopping"));
        }
    }

    @Test public void toggleBeforeSpeechDoesNotSendOrReplaceTheRecording() throws Exception {
        for (boolean held : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            String capture = f.recognizing(false, held);
            Object active = field(f.runtime, "active");
            Object recording = field(active, "recording");
            String id = (String) field(active, "recordingId");
            f.onOwner(() -> {
                set(f.runtime, "phase", "listening");
                NativeVoiceCapturePolicy policy = new NativeVoiceCapturePolicy(1000, 5000, 100, NativeVoiceEnvironment.Preset.QUIET);
                policy.setHeld(held);
                set(active, "capturePolicy", policy);
            });
            for (boolean enabled : new boolean[]{true, false, true}) {
                f.onOwner(() -> {
                    NativeVoiceCapturePolicy policy = (NativeVoiceCapturePolicy) field(active, "capturePolicy");
                    for (int i = 0; i < 8; i++) assertEquals(NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(captureFrame(0)));
                });
                assertNull(f.command("setContinuousDictation", NativeVoiceJson.object("recordingId", id, "enabled", enabled)));
                JSONObject state = f.runtime.snapshot();
                assertEquals("listening", state.getString("phase"));
                assertEquals(enabled, state.getJSONObject("active").optBoolean("continuous"));
                assertEquals(held, state.getJSONObject("active").getJSONObject("recording").getBoolean("keepListening"));
                assertSame(recording, field(active, "recording"));
                assertEquals(capture, field(active, "captureId"));
                assertNull(field(active, "finishReason")); assertEquals(0, f.synthetic.commits);
                assertEquals(0, f.inputAttempts.get());
            }
            assertEquals("recording_changed", f.command("setContinuousDictation",
                NativeVoiceJson.object("recordingId", UUID.randomUUID().toString(), "enabled", false)));
            assertTrue((boolean) field(active, "continuous"));
        }
    }

    @Test public void toggleAfterSpeechPreservesTheRecordingUntilExplicitSendAndThenRearms() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            String capture = f.recognizing(false);
            Object active = field(f.runtime, "active");
            f.onOwner(() -> {
                set(f.runtime, "phase", "listening");
                assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000)));
                f.invoke("publish", new Class<?>[0]);
            });
            String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            assertNull(f.command("setContinuousDictation", NativeVoiceJson.object("recordingId", id, "enabled", true)));
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
            assertNull(field(active, "finishReason")); assertEquals(0, f.synthetic.commits);
            assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
            f.runtime.captureEnded(capture); f.synthetic.ready(); awaitCommit(f, f.synthetic);
            f.synthetic.complete("Please take a closer look"); f.flush();
            NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
            assertTrue(f.contexts.isEmpty());
            JSONObject receipt = f.receipt("queued");
            NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
            post.done(200, receipt, null); f.flush();
            NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
            assertEquals("validating", f.runtime.snapshot().getString("phase"));
            assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
            f.onOwner(f.runtime::clientDisconnected);
            validation.done(200, Fixture.inputContext(f.target), null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.speech.transcriptions.isEmpty());
            assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void composerSubmissionDefersOldReplyFreshnessUntilTheNewInputIsAccepted() throws Exception {
        for (String transition : new String[] { "none", "stop_before_ack", "navigation", "background", "service_detached" }) {
            try (Fixture f = new Fixture(false, false)) {
                JSONObject offer = f.composerOfferWithQueuedReply();
                String handoff = offer.getString("handoffId");
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                if (transition.equals("stop_before_ack")) assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                f.assertComposerPresentationHeld();
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                    "outcome", "accepted", "submissionPending", true)));
                assertTrue("Text ownership retires before submission finishes", f.runtime.snapshot().isNull("active"));
                f.assertRecordingDiscarded(offer.getString("recordingId"));
                if (transition.equals("navigation")) f.foregroundComposer(UUID.randomUUID().toString(), true, "queue");
                else if (transition.equals("background")) { f.runtime.nativeVisibility(false); f.flush(); }
                else if (transition.equals("service_detached")) {
                    NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
                    f.onOwner(() -> set(f.runtime, "service", service)); f.runtime.detached(service); f.flush();
                    // Reattach the fixture's session without starting a real foreground service or speech transport.
                    f.onOwner(() -> { set(f.runtime, "sessionStarted", true); set(f.runtime, "speech", f.speech); f.invoke("drain", new Class<?>[0]); });
                    // Reconnection replaces the notification policy and its old queue; new delivery still waits for the same send.
                    f.policy(true, false, "speakThenListen"); f.receiveReply("Previous answer", true);
                }
                f.assertComposerPresentationHeld();
                assertNull(f.commandAtGeneration("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff, "admittedMode", "submit"), offer.getLong("connectionGeneration")));
                NativeVoiceHttp.Result freshness = f.takeClientTarget(f.target);
                assertTrue("No speech is synthesized before the freshness response", f.speech.speechRequests.isEmpty());
                JSONObject current = Fixture.inputContext(f.target); NativeVoiceJson.put(current, "userInputRevision", 1);
                freshness.done(200, current, null); f.flush();
                assertEquals(0, f.queued()); assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getJSONObject("droppedReasons").getInt("superseded_by_input"));
                assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void draftOnlyAdoptionAndRejectedSubmissionReleaseQueuedSpeechWithoutNativeResubmission() throws Exception {
        for (boolean pendingSubmission : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                JSONObject offer = f.composerOfferWithQueuedReply(); String handoff = offer.getString("handoffId");
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                    "outcome", "accepted", "submissionPending", pendingSubmission)));
                if (pendingSubmission) {
                    f.assertComposerPresentationHeld();
                    // A rejected send settles too; the server still reports the old input revision.
                    assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff, "admittedMode", null)));
                }
                f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null); f.flush();
                SpeechJob speech = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(speech);
                assertEquals("Previous answer", speech.text); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                f.assertRecordingDiscarded(offer.getString("recordingId")); assertEquals(0, f.inputAttempts.get());
                assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff, "admittedMode", null)));
                assertEquals("A duplicate settlement cannot interrupt playback", speech.id, field(field(f.runtime, "active"), "ttsId"));
            }
        }
    }

    @Test public void composerCompletionRequiresAnExplicitValidSubmissionDisposition() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            JSONObject offer = f.composerOfferWithQueuedReply(); String handoff = offer.getString("handoffId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
            for (Object invalid : new Object[] { JSONObject.NULL, "true", 1 }) {
                assertEquals("invalid_submissionPending", f.command("completeComposerHandoff", NativeVoiceJson.object(
                    "handoffId", handoff, "outcome", "accepted", "submissionPending", invalid)));
            }
            assertEquals("invalid_submissionPending", f.command("completeComposerHandoff", NativeVoiceJson.object(
                "handoffId", handoff, "outcome", "accepted")));
            assertEquals("invalid_submissionPending", f.command("completeComposerHandoff", NativeVoiceJson.object(
                "handoffId", handoff, "outcome", "declined", "submissionPending", true)));
            f.assertComposerPresentationHeld();
            assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                "outcome", "accepted", "submissionPending", false)));
            assertNotNull(f.takeClientTarget(f.target));
        }
    }

    @Test public void composerSettlementRetiresClaimWhenTheOwnershipAcknowledgmentWasLost() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            JSONObject offer = f.composerOfferWithQueuedReply(); String handoff = offer.getString("handoffId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
            f.assertComposerPresentationHeld();
            // The UI owns and sends the text, but its earlier completeComposerHandoff command never reached Android.
            assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff, "admittedMode", "submit")));
            f.assertRecordingDiscarded(offer.getString("recordingId"));
            JSONObject accepted = Fixture.inputContext(f.target); NativeVoiceJson.put(accepted, "userInputRevision", 1);
            f.takeClientTarget(f.target).done(200, accepted, null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
            assertEquals(0, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
            assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void composerSubmissionAlsoHoldsDeferredAgentListeningActions() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            JSONObject offer = f.composerOfferWithQueuedReply(); String handoff = offer.getString("handoffId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
            assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                "outcome", "accepted", "submissionPending", true)));
            String destination = UUID.randomUUID().toString(); JSONObject action = f.clientSwitch(destination, true);
            assertEquals("accepted", f.clientCommand(action).getString("status"));
            assertEquals("accepted", f.settleClientSwitch(action, null).getString("status"));
            f.assertComposerPresentationHeld(); assertTrue(f.openThreads.isEmpty());
            assertTrue(f.stagedClientActions().contains(action.getString("id")));
            assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff, "admittedMode", "submit")));
            assertNotNull(f.takeClientTarget(destination));
            assertTrue("The explicit listen starts only after composer settlement", f.stagedClientActions().isEmpty());
        }
    }

    @Test public void composerSubmissionAlsoHoldsDeferredNavigationWithoutListening() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            JSONObject offer = f.composerOfferWithQueuedReply(); String handoff = offer.getString("handoffId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
            assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                "outcome", "accepted", "submissionPending", true)));
            String destination = UUID.randomUUID().toString(); JSONObject action = f.clientSwitch(destination, false);
            assertEquals("accepted", f.clientCommand(action).getString("status"));
            assertEquals("accepted", f.settleClientSwitch(action, null).getString("status"));
            f.assertComposerPresentationHeld(); assertTrue(f.openThreads.isEmpty());
            assertTrue(f.stagedClientActions().contains(action.getString("id")));
            assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff, "admittedMode", "submit")));
            f.takeClientTarget(destination).done(200, Fixture.inputContext(destination), null); f.flushEvents();
            JSONObject opened = f.openThreads.poll(10, TimeUnit.SECONDS); assertNotNull(opened);
            assertEquals(destination, opened.getString("threadId"));
            assertTrue(f.stagedClientActions().isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            assertNotNull("The old reply still passes its separate freshness check", f.takeClientTarget(f.target));
        }
    }

    @Test public void lostComposerSettlementExpiresWithoutRestoringOrResendingAdoptedSpeech() throws Exception {
        for (boolean ownershipAcknowledged : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                ComposerWatchdog watchdog = f.composerWatchdog();
                JSONObject offer = f.composerOfferWithQueuedReply(); String handoff = offer.getString("handoffId");
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                if (ownershipAcknowledged) assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                    "outcome", "accepted", "submissionPending", true)));
                f.assertComposerPresentationHeld();
                watchdog.advanceToDeadline();
                f.onOwner(watchdog.takeCallback()::run); f.flush();
                assertEquals(1, f.errors("composer_submission_uncertain"));
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertEquals(0, f.inputAttempts.get());
                f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null); f.flush();
                SpeechJob speech = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(speech);
                assertEquals("Previous answer", speech.text);
                if (!ownershipAcknowledged) assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                    "outcome", "accepted", "submissionPending", true)));
                assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff, "admittedMode", "submit")));
                assertEquals(speech.id, field(field(f.runtime, "active"), "ttsId"));
                f.assertRecordingDiscarded(offer.getString("recordingId")); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void composerLazyExpiryDrainsQueuedSpeechBeforeTheScheduledWatchdog() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            ComposerWatchdog watchdog = f.composerWatchdog();
            JSONObject offer = f.composerOfferWithQueuedReply(); String handoff = offer.getString("handoffId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
            assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                "outcome", "accepted", "submissionPending", true)));
            f.assertComposerPresentationHeld();
            watchdog.advanceToDeadline();
            // This entry point used to remove the expired hold without draining its queued reply.
            f.onOwner(() -> f.invoke("applyClientActions", new Class<?>[0]));
            NativeVoiceHttp.Result freshness = f.takeClientTarget(f.target);
            assertEquals(1, f.errors("composer_submission_uncertain"));
            // The already scheduled callback must be harmless after lazy expiry released the same hold.
            f.onOwner(watchdog.takeCallback()::run); f.flush();
            assertTrue(f.contexts.isEmpty()); assertEquals(1, f.errors("composer_submission_uncertain"));
            freshness.done(200, Fixture.inputContext(f.target), null); f.flush();
            SpeechJob speech = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(speech);
            assertEquals("Previous answer", speech.text); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void composerWatchdogFromOldConnectionCannotExpireANewerHoldEarly() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            ComposerWatchdog watchdog = f.composerWatchdog();
            JSONObject old = f.composerOfferWithQueuedReply(); String oldId = old.getString("handoffId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", oldId)));
            assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", oldId,
                "outcome", "accepted", "submissionPending", true)));
            Runnable obsoleteWatchdog = watchdog.takeCallback();
            assertNull(f.command("disconnect", new JSONObject())); f.reconnect("b".repeat(64));
            watchdog.now.incrementAndGet();
            f.onOwner(() -> {
                Constructor<?> constructor = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active").getDeclaredConstructor(String.class, String.class);
                constructor.setAccessible(true); set(f.runtime, "active", constructor.newInstance(f.target, "New connection"));
            });
            JSONObject current = f.composerOfferWithQueuedReply(); String currentId = current.getString("handoffId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", currentId)));
            assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", currentId,
                "outcome", "accepted", "submissionPending", true)));
            watchdog.now.set(ComposerWatchdog.START + NativeVoiceComposerSubmissions.TIMEOUT_MS);
            f.onOwner(obsoleteWatchdog::run); f.assertComposerPresentationHeld();
            assertEquals(0, f.errors("composer_submission_uncertain"));
            watchdog.now.incrementAndGet();
            f.onOwner(watchdog.takeCallback()::run);
            assertNotNull(f.takeClientTarget(f.target)); assertEquals(1, f.errors("composer_submission_uncertain"));
        }
    }

    @Test public void lateComposerSettlementAfterOffOrConnectionSwitchCannotReleaseTheNewSubmission() throws Exception {
        for (boolean switchConnection : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                JSONObject old = f.composerOfferWithQueuedReply(); String oldId = old.getString("handoffId");
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", oldId)));
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", oldId,
                    "outcome", "accepted", "submissionPending", true)));
                if (switchConnection) { assertNull(f.command("disconnect", new JSONObject())); f.reconnect("b".repeat(64)); }
                else f.settings(NativeVoiceJson.object("audioMode", "off"));
                f.onOwner(() -> {
                    Constructor<?> constructor = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active").getDeclaredConstructor(String.class, String.class);
                    constructor.setAccessible(true); set(f.runtime, "active", constructor.newInstance(f.target, "New connection"));
                });
                JSONObject current = f.composerOfferWithQueuedReply(); String currentId = current.getString("handoffId");
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", currentId)));
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", currentId,
                    "outcome", "accepted", "submissionPending", true)));
                assertNull(f.commandAtGeneration("settleComposerSubmission", NativeVoiceJson.object("handoffId", oldId, "admittedMode", "submit"), old.getLong("connectionGeneration")));
                long wrongGeneration = switchConnection ? old.getLong("connectionGeneration") : current.getLong("connectionGeneration") + 1;
                assertNull(f.commandAtGeneration("settleComposerSubmission", NativeVoiceJson.object("handoffId", currentId, "admittedMode", "submit"), wrongGeneration));
                f.assertComposerPresentationHeld();
                assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", currentId, "admittedMode", "submit")));
                JSONObject accepted = Fixture.inputContext(f.target); NativeVoiceJson.put(accepted, "userInputRevision", 1);
                f.takeClientTarget(f.target).done(200, accepted, null); f.flush();
                assertEquals(0, f.queued()); assertTrue(f.speech.speechRequests.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void foregroundFinalSpeechHandsOffThroughComposerWithoutNativeAdmission() throws Exception {
        for (String mode : new String[] { "queue", "steer" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, mode); String capture = f.recognizing(false, false, true);
                String transcript = "  Supplemental speech\n完整🙂  ";
                f.result(capture, true, transcript); f.flushEvents();
                JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
                assertEquals(9, offer.length()); assertEquals(f.profile, offer.getString("profileId"));
                assertEquals(f.origin, offer.getString("serverOrigin")); assertEquals(Fixture.IDENTITY, offer.getString("identity"));
                assertEquals(f.runtime.snapshot().getLong("connectionGeneration"), offer.getLong("connectionGeneration"));
                assertEquals(f.target, offer.getString("threadId"));
                // Recording assembly trims segment boundaries before either Composer or native admission receives it.
                assertEquals("Supplemental speech\n完整🙂", offer.getString("text"));
                assertEquals(mode, offer.getString("mode")); assertEquals(0, f.inputAttempts.get());
                assertFalse("Snapshots do not expose the transcript", f.runtime.snapshot().toString().contains("Supplemental speech"));
                String handoff = offer.getString("handoffId"), recording = offer.getString("recordingId");
                assertEquals("composer_handoff_unclaimed", f.command("completeComposerHandoff",
                    NativeVoiceJson.object("handoffId", handoff, "outcome", "accepted", "submissionPending", false)));
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                assertEquals("composer_handoff_changed", f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                // Claimed ownership can complete after Android hides; it cannot produce a native fallback send.
                f.runtime.nativeVisibility(false); f.flush();
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff, "outcome", "accepted", "submissionPending", false)));
                f.flush(); assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                f.assertRecordingDiscarded(recording); assertEquals(0, f.inputAttempts.get()); assertTrue(f.submissions.isEmpty());
                assertEquals("composer_handoff_changed", f.command("completeComposerHandoff",
                    NativeVoiceJson.object("handoffId", handoff, "outcome", "accepted", "submissionPending", false)));
            }
        }
    }

    @Test public void speechOutsideEligibleComposerKeepsTheNativeInputPath() throws Exception {
        for (String context : new String[] { "background", "another_thread", "no_composer" }) {
            try (Fixture f = new Fixture(false, false)) {
                if (!context.equals("background")) f.foregroundComposer(context.equals("another_thread") ? UUID.randomUUID().toString() : f.target,
                    !context.equals("no_composer"), "queue");
                String capture = f.recognizing(false); f.result(capture, true, "Native-only speech");
                assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS)); f.flushEvents();
                assertEquals(1, f.inputAttempts.get()); assertTrue(f.handoffs.isEmpty());
                assertEquals("Native-only speech", f.lastRequest.get().getString("text"));
            }
        }
    }

    @Test public void declinedComposerOfferRetainsPreviouslyUnadoptedSpeechForManualRecovery() throws Exception {
        for (boolean claimed : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
                f.result(capture, true, "Preserve this speech"); f.flushEvents();
                JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer); String handoff = offer.getString("handoffId");
                if (claimed) assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff, "outcome", "declined", "submissionPending", false,
                    "message", "Resolve the chat draft conflict first.")));
                f.flush(); JSONObject recovery = f.runtime.snapshot().getJSONObject("recordingRecovery");
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(recovery.getBoolean("canSend"));
                assertTrue(recovery.getBoolean("canCopyRecognizedText")); assertEquals(offer.getString("recordingId"), recovery.getString("recordingId"));
                f.onStore(() -> { NativeDictationStore.Recording saved = f.dictations.get(f.binding, offer.getString("recordingId"));
                    assertTrue(saved.adopted); assertEquals("Preserve this speech", saved.text); assertNull(saved.request); });
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }

    @Test public void navigationBeforeClaimKeepsTheOriginalComposerHandoff() throws Exception {
        for (String change : new String[] { "other_thread", "route_roundtrip", "composer_removed" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
                f.result(capture, true, "Speech for the original draft"); f.flushEvents();
                JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
                if (change.equals("composer_removed")) f.foregroundComposer(f.target, false, "queue");
                else { f.foregroundComposer(UUID.randomUUID().toString(), true, "steer");
                    if (change.equals("route_roundtrip")) f.foregroundComposer(f.target, true, "steer"); }
                String handoff = offer.getString("handoffId");
                assertEquals(f.target, offer.getString("threadId")); assertEquals("queue", offer.getString("mode"));
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                    "outcome", "accepted", "submissionPending", false)));
                f.flush(); f.assertRecordingDiscarded(offer.getString("recordingId"));
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("active"));
            }
        }
    }

    @Test public void hiddenComposerClaimCannotFallBackToSendingSpeechAlone() throws Exception {
        for (String change : new String[] { "native_hidden", "web_hidden", "native_roundtrip", "web_roundtrip" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
                f.result(capture, true, "Speech for the original draft"); f.flushEvents();
                JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer); String handoff = offer.getString("handoffId");
                if (change.startsWith("native")) f.runtime.nativeVisibility(false);
                else assertNull(f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", false)));
                if (change.endsWith("roundtrip")) f.foregroundComposer(f.target, true, "queue");
                f.flush();
                assertEquals("composer_handoff_unavailable", f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff, "outcome", "declined", "submissionPending", false)));
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().getJSONObject("recordingRecovery").getBoolean("canCopyRecognizedText"));
            }
        }
    }

    @Test public void foregroundFinishKeepsItsOriginalComposerAfterNavigationDuringRecognition() throws Exception {
        for (boolean explicit : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, "steer"); String capture = f.recognizing(false, false, true);
                f.onOwner(() -> {
                    Object item = field(f.runtime, "active");
                    assertTrue(((NativeVoiceRecording) field(item, "recording")).accept(captureFrame(1000)));
                    set(f.runtime, "phase", "listening"); set(f.runtime, "captureOwner", item); f.invoke("publish", new Class<?>[0]);
                    if (!explicit) f.invoke("finishCapture", new Class<?>[] { item.getClass(), NativeVoiceRecording.FinishReason.class },
                        item, NativeVoiceRecording.FinishReason.AUTOMATIC);
                });
                String recording = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                if (explicit) assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", recording)));
                f.foregroundComposer(UUID.randomUUID().toString(), true, "queue");
                f.result(capture, true, "Keep my original draft"); f.flushEvents();
                JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
                assertEquals(f.target, offer.getString("threadId")); assertEquals(recording, offer.getString("recordingId"));
                assertEquals("steer", offer.getString("mode")); assertEquals(0, f.inputAttempts.get());
                String handoff = offer.getString("handoffId");
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
                assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                    "outcome", "accepted", "submissionPending", false)));
            }
        }
    }

    @Test public void queuedComposerOfferSurvivesNavigationBeforeMainThreadDispatch() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
            try (MainBlock delayed = new MainBlock()) {
                f.result(capture, true, "Use the departing draft");
                assertTrue(f.handoffs.isEmpty());
                f.foregroundComposer(UUID.randomUUID().toString(), true, "steer");
            }
            f.flushEvents(); JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
            assertEquals(f.target, offer.getString("threadId")); assertEquals("queue", offer.getString("mode"));
            assertEquals(0, f.inputAttempts.get());
            String handoff = offer.getString("handoffId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
            assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                "outcome", "accepted", "submissionPending", false)));
        }
    }

    @Test public void backgroundFinishCannotBecomeAComposerSendDuringRecognitionFeedback() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String capture = f.recognizing(true); f.result(capture, true, "Native-only speech");
            Cue cue = f.cue(NativeVoiceCue.Kind.SUCCESS);
            f.foregroundComposer(f.target, true, "queue"); f.runtime.drained(cue.id);
            assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS)); f.flushEvents();
            assertEquals(1, f.inputAttempts.get()); assertTrue(f.handoffs.isEmpty());
        }
    }

    @Test public void visibilityInterruptionDuringRecognitionKeepsSpeechForManualRecovery() throws Exception {
        for (boolean nativeHidden : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(true);
                f.result(capture, true, "Preserve the interrupted draft speech"); Cue cue = f.cue(NativeVoiceCue.Kind.SUCCESS);
                if (nativeHidden) f.runtime.nativeVisibility(false);
                else assertNull(f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", false)));
                f.foregroundComposer(f.target, true, "queue"); f.runtime.drained(cue.id); f.flushEvents();
                assertTrue(f.handoffs.isEmpty()); assertEquals(0, f.inputAttempts.get());
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertTrue(f.runtime.snapshot().getJSONObject("recordingRecovery").getBoolean("canCopyRecognizedText"));
            }
        }
    }

    @Test public void acceptedRetargetDuringAutomaticFinishCannotUseAnotherThreadsDraft() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
            Object item = field(f.runtime, "active"); String recording = (String) field(item, "recordingId");
            String nextTarget = UUID.randomUUID().toString(); AsyncCommand editing;
            f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
            try (WorkerBlock writing = new WorkerBlock(f)) {
                editing = f.beginCommand("retargetActiveRecognition", NativeVoiceJson.object("recordingId", recording, "threadId", nextTarget));
                f.onOwner(() -> {
                    assertTrue((boolean) field(item, "recordingMutationPending"));
                    assertTrue(((NativeVoiceRecording) field(item, "recording")).accept(captureFrame(1000)));
                    f.invoke("finishCapture", new Class<?>[] { item.getClass(), NativeVoiceRecording.FinishReason.class },
                        item, NativeVoiceRecording.FinishReason.AUTOMATIC);
                });
            }
            assertNull(editing.await()); f.result(capture, true, "Retargeted speech"); f.flushEvents();
            assertTrue(f.handoffs.isEmpty()); assertEquals(0, f.inputAttempts.get());
            assertTrue(f.runtime.snapshot().isNull("active"));
            JSONObject recovery = f.runtime.snapshot().getJSONObject("recordingRecovery");
            assertEquals(nextTarget, recovery.getString("threadId")); assertEquals(recording, recovery.getString("recordingId"));
            assertTrue(recovery.getBoolean("canCopyRecognizedText"));
        }
    }

    @Test public void cancelledComposerHandoffAndLateCompletionCannotTouchANewerRecording() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
            f.result(capture, true, "Original speech"); f.flushEvents();
            JSONObject oldOffer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(oldOffer);
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", oldOffer.getString("handoffId"))));
            assertNull(f.command("stopCurrentInteraction", new JSONObject())); f.flush();
            assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
            f.onOwner(() -> {
                Constructor<?> constructor = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active").getDeclaredConstructor(String.class, String.class);
                constructor.setAccessible(true); set(f.runtime, "active", constructor.newInstance(f.target, "Target"));
            });
            capture = f.recognizing(false); String newer = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            assertNull(f.command("completeComposerHandoff",
                NativeVoiceJson.object("handoffId", oldOffer.getString("handoffId"), "outcome", "accepted", "submissionPending", true)));
            assertNull(f.command("settleComposerSubmission", NativeVoiceJson.object("handoffId", oldOffer.getString("handoffId"), "admittedMode", "submit")));
            f.flush();
            assertEquals(newer, f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id"));
            f.onStore(() -> {
                Method directory = NativeDictationStore.class.getDeclaredMethod("directory", String.class, String.class); directory.setAccessible(true);
                assertFalse(((File) directory.invoke(f.dictations, f.binding, oldOffer.getString("recordingId"))).exists());
                assertEquals(newer, f.dictations.get(f.binding, newer).id);
            });
            assertEquals("composer_handoff_changed", f.command("completeComposerHandoff",
                NativeVoiceJson.object("handoffId", oldOffer.getString("handoffId"), "outcome", "accepted", "submissionPending", false)));
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void declinedClaimAfterVoiceOffRestoresOnlyTheOriginalRawRecovery() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
            f.result(capture, true, "Speech not yet adopted by the UI"); f.flushEvents();
            JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", offer.getString("handoffId"))));
            f.settings(NativeVoiceJson.object("audioMode", "off")); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
            assertNull(f.command("completeComposerHandoff", NativeVoiceJson.object("handoffId", offer.getString("handoffId"), "outcome", "declined", "submissionPending", false)));
            JSONObject recovery = f.runtime.snapshot().getJSONObject("recordingRecovery");
            assertEquals(offer.getString("recordingId"), recovery.getString("recordingId"));
            assertTrue(recovery.getBoolean("canCopyRecognizedText")); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void acceptedComposerClaimSurvivesDisconnectAndCannotReturnAsRecoveryOnReconnect() throws Exception {
        for (boolean settleAfterReconnect : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
                f.result(capture, true, "Speech already adopted by Composer"); f.flushEvents();
                JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
                long originalGeneration = offer.getLong("connectionGeneration");
                JSONObject completion = NativeVoiceJson.object("handoffId", offer.getString("handoffId"), "outcome", "accepted", "submissionPending", false);
                assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", offer.getString("handoffId"))));
                assertNull(f.command("disconnect", new JSONObject())); assertTrue(f.runtime.snapshot().isNull("active"));
                assertTrue(f.runtime.snapshot().getLong("connectionGeneration") > originalGeneration);
                if (!settleAfterReconnect) assertNull(f.commandAtGeneration("completeComposerHandoff", completion, originalGeneration));
                f.reconnect(Fixture.IDENTITY);
                assertTrue("The reconnect cannot offer a second sender while Composer owns the claim", f.runtime.snapshot().isNull("recordingRecovery"));
                long reconnectedGeneration = f.runtime.snapshot().getLong("connectionGeneration");
                if (settleAfterReconnect) assertNull(f.commandAtGeneration("completeComposerHandoff", completion, originalGeneration));
                assertEquals(reconnectedGeneration, f.runtime.snapshot().getLong("connectionGeneration"));
                assertEquals(f.profile, f.runtime.snapshot().getString("profileId")); assertEquals(Fixture.IDENTITY, f.runtime.snapshot().getString("identity"));
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); f.assertRecordingDiscarded(offer.getString("recordingId"));
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }

    @Test public void originalComposerClaimAuthorityCannotSettleAnotherGenerationOrTouchANewBinding() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
            f.result(capture, true, "Original binding's adopted speech"); f.flushEvents();
            JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
            long originalGeneration = offer.getLong("connectionGeneration"); String handoff = offer.getString("handoffId"), oldRecording = offer.getString("recordingId");
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
            assertNull(f.command("disconnect", new JSONObject())); String nextIdentity = "b".repeat(64); f.reconnect(nextIdentity);
            long currentGeneration = f.runtime.snapshot().getLong("connectionGeneration"); String currentBinding = NativeVoiceStore.binding(f.profile, f.origin, nextIdentity);
            f.onOwner(() -> {
                Constructor<?> constructor = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active").getDeclaredConstructor(String.class, String.class);
                constructor.setAccessible(true); set(f.runtime, "active", constructor.newInstance(f.target, "New binding recording"));
            });
            f.recognizing(false); JSONObject current = f.runtime.snapshot();
            String newer = current.getJSONObject("active").getJSONObject("recording").getString("id");
            JSONObject completion = NativeVoiceJson.object("handoffId", handoff, "outcome", "accepted", "submissionPending", false);
            assertEquals("composer_handoff_changed", f.commandAtGeneration("completeComposerHandoff", completion, currentGeneration));
            assertEquals("connection_changed", f.commandAtGeneration("completeComposerHandoff", completion, originalGeneration + 1));
            assertEquals("connection_changed", f.commandAtGeneration("completeComposerHandoff",
                NativeVoiceJson.object("handoffId", UUID.randomUUID().toString(), "outcome", "accepted", "submissionPending", false), originalGeneration));
            assertEquals("connection_changed", f.commandAtGeneration("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff), originalGeneration));
            f.onStore(() -> assertEquals(oldRecording, f.dictations.get(f.binding, oldRecording).id));
            assertNull(f.commandAtGeneration("completeComposerHandoff", completion, originalGeneration)); f.flush();
            JSONObject settled = f.runtime.snapshot(); assertEquals(currentGeneration, settled.getLong("connectionGeneration"));
            assertEquals(nextIdentity, settled.getString("identity")); assertEquals(currentBinding, field(f.runtime, "binding"));
            assertEquals(newer, settled.getJSONObject("active").getJSONObject("recording").getString("id"));
            assertEquals(current.getLong("settingsRevision"), settled.getLong("settingsRevision"));
            f.onStore(() -> {
                Method directory = NativeDictationStore.class.getDeclaredMethod("directory", String.class, String.class); directory.setAccessible(true);
                assertFalse(((File) directory.invoke(f.dictations, f.binding, oldRecording)).exists());
                assertEquals(newer, f.dictations.get(currentBinding, newer).id);
            });
            assertTrue(settled.isNull("recordingRecovery")); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void declinedComposerClaimAfterDisconnectRemainsRecoverableOnlyInItsOriginalBinding() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
            f.result(capture, true, "Speech the UI did not adopt"); f.flushEvents();
            JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
            assertNull(f.command("claimComposerHandoff", NativeVoiceJson.object("handoffId", offer.getString("handoffId"))));
            assertNull(f.command("disconnect", new JSONObject())); f.reconnect("b".repeat(64));
            assertNull(f.commandAtGeneration("completeComposerHandoff", NativeVoiceJson.object("handoffId", offer.getString("handoffId"),
                "outcome", "declined", "submissionPending", false, "message", "The original composer could not adopt speech."), offer.getLong("connectionGeneration")));
            assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertEquals(0, f.errors("composer_handoff_unavailable"));
            f.reconnect(Fixture.IDENTITY); JSONObject recovery = f.runtime.snapshot().getJSONObject("recordingRecovery");
            assertEquals(offer.getString("recordingId"), recovery.getString("recordingId")); assertTrue(recovery.getBoolean("canCopyRecognizedText"));
            f.onStore(() -> assertEquals("Speech the UI did not adopt", f.dictations.get(f.binding, offer.getString("recordingId")).text));
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void recognizedStopAndBlankSpeechNeverReachTheComposer() throws Exception {
        for (String text : new String[] { "Stop", " \u00a0 " }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false);
                f.result(capture, true, text); f.flushEvents();
                assertTrue(f.handoffs.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void explicitRecordingSendAlsoHandsOffAndKeepsLiteralStopText() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foregroundComposer(f.target, true, "queue"); String capture = f.recognizing(false, true);
            f.onOwner(() -> {
                Object item = field(f.runtime, "active");
                assertTrue(((NativeVoiceRecording) field(item, "recording")).accept(captureFrame(1000)));
                set(f.runtime, "phase", "listening"); set(f.runtime, "captureOwner", item); f.invoke("publish", new Class<?>[0]);
            });
            String recording = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", recording)));
            f.result(capture, true, "Stop"); f.flushEvents();
            JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
            assertEquals("Stop", offer.getString("text")); assertEquals(recording, offer.getString("recordingId"));
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void composerHandoffKeepsTheModeFrozenBeforeRecognitionFeedback() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.foregroundComposer(f.target, true, "steer"); String capture = f.recognizing(true, false, true);
            f.result(capture, true, "Keep the frozen mode"); Cue cue = f.cue(NativeVoiceCue.Kind.SUCCESS);
            f.foregroundComposer(UUID.randomUUID().toString(), true, "queue"); assertTrue(f.handoffs.isEmpty());
            f.runtime.drained(cue.id); f.flushEvents(); JSONObject offer = f.handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
            assertEquals("steer", offer.getString("mode")); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void automaticSpeechChecksUserAdmissionBeforePlaybackWithoutUsingListenAuthority() throws Exception {
        for (String response : new String[] { "fresh", "stale", "network", "server", "rate_limited", "missing", "malformed" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("announceEvents", false, "readAloud", "messages"));
                f.policy(true, false, "speak"); f.holdPlaybackValidation = true;
                String id = f.receiveReply("Old answer", false);
                Object original = field(f.runtime, "active");
                JSONObject envelope = NativeVoiceJson.copy(((NativeVoiceQueue.Item) field(original, "notification")).envelope);
                assertEquals("synthesizing", f.runtime.snapshot().getString("phase")); assertTrue(f.speech.speechRequests.isEmpty());
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                f.replay(false, f.target, "explicit-next", "Next explicit answer");
                JSONObject context = Fixture.inputContext(f.target);
                NativeVoiceJson.put(context, "activityToken", "unrelated-runtime-change");
                if (response.equals("stale")) NativeVoiceJson.put(context, "userInputRevision", 1);
                if (response.equals("malformed")) context.remove("userInputRevision");
                validation.done(response.equals("network") ? 0 : response.equals("server") ? 503 : response.equals("rate_limited") ? 429 : response.equals("missing") ? 404 : 200,
                    response.equals("network") || response.equals("server") || response.equals("missing") ? null : context, null); f.flush();
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(response, spoken);
                boolean skips = response.equals("stale") || response.equals("missing") || response.equals("malformed");
                assertEquals(response, skips ? "Next explicit answer" : "Old answer", spoken.text);
                if (skips) {
                    assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.cues.isEmpty()); assertEquals(0, f.queued());
                    f.onOwner(() -> f.invoke("receive", new Class<?>[] { String.class, JSONObject.class }, "notification", envelope)); f.flush();
                    assertEquals("A skipped notification stays deduplicated", 0, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
                    if (response.equals("stale")) assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getJSONObject("droppedReasons").getInt("superseded_by_input"));
                }
                assertEquals(response.equals("malformed") ? 1 : 0, f.runtime.snapshot().getJSONArray("errors").length());
                if (response.equals("malformed")) assertEquals("invalid_input_context", f.lastError().getString("code"));
                assertEquals(0, f.inputAttempts.get());
            }
        }
    }
    @Test public void supersededSpeechDiscardsOnlyItsSourceActionsBeforeReplyDrain() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.foreground(f.target); f.policy(true, false, "speakThenListen"); f.holdPlaybackValidation = true;
            JSONObject old = f.clientSwitch(UUID.randomUUID().toString(), true);
            assertEquals("accepted", f.clientCommand(old).getString("status"));
            JSONObject other = f.clientSwitch(UUID.randomUUID().toString(), false); NativeVoiceJson.put(other, "sourceTurnId", "different-turn");
            assertEquals("accepted", f.clientCommand(other).getString("status"));
            String id = f.receiveClientTurnNotice("turn.completed");
            assertEquals("accepted", f.settleClientSwitch(old, id).getString("status"));
            JSONObject context = Fixture.inputContext(f.target); NativeVoiceJson.put(context, "userInputRevision", 1);
            f.takeClientTarget(f.target).done(200, context, null); f.flush();
            assertEquals(java.util.Collections.singleton(other.getString("id")), f.stagedClientActions());
            assertTrue(f.openThreads.isEmpty()); assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.speechRequests.isEmpty());
            assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.runtime.snapshot().isNull("active"));
        }
    }
    @Test public void automaticPlaybackRetainsItsDestinationOnlyWhenFreshnessPermitsSpeech() throws Exception {
        for (String outcome : new String[] { "stale", "fresh", "temporary_failure" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false, "announceEvents", false, "readAloud", "messages"));
                f.policy(true, false, "speak"); f.holdPlaybackValidation = true;
                String previousThread = UUID.randomUUID().toString();
                f.replay(false, previousThread, "previous-turn", "Previous reply");
                SpeechJob previous = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(previous);
                JSONObject retained = f.runtime.snapshot().getJSONObject("retainedVoiceTarget");
                f.receiveReply("Next automatic reply", false);
                assertEquals(1, f.queued()); assertEquals(previousThread, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                f.runtime.drained(previous.id); f.flush();
                JSONObject pending = f.runtime.snapshot(); assertEquals("synthesizing", pending.getString("phase"));
                assertEquals(previousThread, pending.getJSONObject("retainedVoiceTarget").getString("threadId"));
                assertEquals(retained.get("threadTitle"), pending.getJSONObject("retainedVoiceTarget").get("threadTitle"));
                assertTrue("Reservation still fences older idle controls", retainedRevision(pending) > retained.getLong("revision"));
                f.onOwner(() -> f.invoke("retainCurrentVoiceTarget", new Class<?>[0]));
                assertEquals("An unpin-style refresh cannot retain unvalidated speech", previousThread,
                    f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                JSONObject current = Fixture.inputContext(f.target);
                if (outcome.equals("stale")) NativeVoiceJson.put(current, "userInputRevision", 1);
                f.takeClientTarget(f.target).done(outcome.equals("temporary_failure") ? 503 : 200,
                    outcome.equals("temporary_failure") ? null : current, null); f.flush();
                if (outcome.equals("stale")) {
                    assertTrue(f.runtime.snapshot().isNull("active")); assertEquals("idle", f.runtime.snapshot().getString("phase"));
                    assertEquals(previousThread, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                    assertTrue(f.speech.speechRequests.isEmpty());
                } else {
                    SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                    assertEquals("Next automatic reply", next.text);
                    assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                }
                assertEquals(0, f.queued()); assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.cues.isEmpty());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }
    @Test public void unpinningDuringPlaybackFreshnessCannotRetainTheUnvalidatedSource() throws Exception {
        for (boolean stale : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                String previousThread = UUID.randomUUID().toString(); f.idleReplay(previousThread, "previous-turn"); f.foreground(previousThread);
                assertEquals(previousThread, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", true));
                f.policy(true, false, "speak"); f.holdPlaybackValidation = true; f.receiveReply("Automatic reply", false);
                f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                assertTrue("Unpinning cannot adopt a turn whose playback is still being checked", f.runtime.snapshot().isNull("retainedVoiceTarget"));
                JSONObject current = Fixture.inputContext(f.target); if (stale) NativeVoiceJson.put(current, "userInputRevision", 1);
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                assertEquals(stale ? previousThread : f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                if (stale) { assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty()); }
                else assertNotNull(f.speech.speechRequests.poll(10, TimeUnit.SECONDS));
                assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.cues.isEmpty());
            }
        }
    }
    @Test public void playbackValidationCannotReviveAnInteractionAfterStopOrDisconnect() throws Exception {
        for (String cancel : new String[] { "stopCurrentInteraction", "skipCurrentPlayback", "disconnect" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speak"); f.holdPlaybackValidation = true;
                f.receiveReply("Must never play", false); NativeVoiceHttp.Result pending = f.takeClientTarget(f.target);
                okhttp3.Call call = (okhttp3.Call) field(field(f.runtime, "active"), "inputContextRequest");
                assertNull(f.command(cancel, new JSONObject())); assertTrue(call.isCanceled());
                pending.done(200, Fixture.inputContext(f.target), null); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }
    @Test public void autoListenOffSettingsEditsKeepPendingSpeechAndSuppressOnlyItsFollowup() throws Exception {
        for (boolean initiallyListening : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", initiallyListening, "announceEvents", false, "readAloud", "messages"));
                f.policy(true, false, "speakThenListen"); f.holdPlaybackValidation = true;
                f.receiveReply("Advisory answer", true);
                Object original = field(f.runtime, "active"); NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                okhttp3.Call call = (okhttp3.Call) field(original, "inputContextRequest");
                assertEquals("synthesizing", f.runtime.snapshot().getString("phase"));
                f.settings(initiallyListening ? NativeVoiceJson.object("autoListen", false)
                    : NativeVoiceJson.object("ttsGain", 55, "pinDefaultVoiceThread", false));
                assertSame("A speech preparation is independent of Auto-listen", original, field(f.runtime, "active"));
                assertFalse(call.isCanceled()); assertFalse((boolean) field(original, "followUp"));
                validation.done(200, Fixture.inputContext(f.target), null); f.flush();
                SpeechJob speech = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(speech); assertEquals("Advisory answer", speech.text);
                f.runtime.drained(speech.id); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());
                assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }
    @Test public void playbackControlsFenceThePendingSpeechCheckAndPreserveTheirQueueSemantics() throws Exception {
        for (String action : new String[] { "stop", "next", "record", "headset_skip", "headset_off", "headset_on" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", action.equals("headset_on")));
                f.policy(true, false, "speak"); f.holdPlaybackValidation = true;
                f.receiveReply("Must never play", false); NativeVoiceHttp.Result pending = f.takeClientTarget(f.target);
                Object original = field(f.runtime, "active"); okhttp3.Call call = (okhttp3.Call) field(original, "inputContextRequest");
                JSONObject prepared = f.runtime.snapshot(); assertEquals("synthesizing", prepared.getString("phase"));
                assertTrue(prepared.getJSONObject("active").isNull("recognitionThreadId"));
                assertEquals(f.target, NativeVoiceRuntimeService.notificationTarget(prepared).getString("threadId"));
                assertTrue(prepared.getJSONObject("actions").getBoolean("canSkip"));
                assertTrue(prepared.getJSONObject("actions").getBoolean("canRecordDuringPlayback"));
                f.replay(false, UUID.randomUUID().toString(), "queued-explicit", "Queued explicit answer"); assertEquals(1, f.queued());
                if (action.equals("stop")) assertNull(f.command("stopPlayback", new JSONObject()));
                else if (action.equals("next")) assertNull(f.command("skipCurrentPlayback", new JSONObject()));
                else if (action.equals("record")) assertNull(f.command("recordDuringPlayback", new JSONObject()));
                else f.capturedAction(action.equals("headset_skip") ? "headset_skip" : "headset", prepared);
                f.flush(); assertTrue(call.isCanceled());
                Object replacement = field(f.runtime, "active"); pending.done(200, Fixture.inputContext(f.target), null); f.flush();
                assertSame("A late freshness read cannot change the replacement", replacement, field(f.runtime, "active"));
                boolean records = action.equals("record") || action.equals("headset_on");
                if (records) {
                    assertNotNull(replacement); assertEquals("manual", f.runtime.snapshot().getJSONObject("active").getString("eventKind"));
                    assertEquals(f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                    assertEquals("validating", f.runtime.snapshot().getString("phase")); assertEquals(1, f.queued());
                    assertTrue(f.speech.speechRequests.isEmpty());
                    for (int validation = 0; validation < 2; validation++) {
                        f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null); f.flush();
                    }
                    RecognitionJob capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
                    assertTrue("Explicit Record has no automatic ready gate", f.contexts.isEmpty());
                } else if (action.equals("stop")) {
                    assertNull(replacement); assertEquals(0, f.queued()); assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                } else {
                    SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next); assertEquals("Queued explicit answer", next.text);
                    assertEquals(0, f.queued()); assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                }
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }
    @Test public void laterAdmissionAfterSpeechOrDuringTheCueSkipsAutomaticListening() throws Exception {
        for (boolean duringCue : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true, "recognitionCues", true)); f.policy(true, false, "speakThenListen");
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                f.receiveReply("Completed answer", true);
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                f.runtime.drained(spoken.id); f.flush(); JSONObject fresh = f.automaticContext();
                NativeVoiceHttp.Result pending = f.takeClientTarget(f.target);
                if (duringCue) {
                    pending.done(200, fresh, null); f.flush(); Cue cue = f.cue(NativeVoiceCue.Kind.START);
                    f.runtime.drained(cue.id); f.flush(); pending = f.takeClientTarget(f.target);
                }
                NativeVoiceJson.put(fresh, "userInputRevision", 1); pending.done(200, fresh, null); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.cues.isEmpty());
                assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getJSONObject("droppedReasons").getInt("superseded_by_input"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }
    @Test public void automaticReadyGateQuietlyRemovesEmptyOrdinaryAndDefaultHeldRecordings() throws Exception {
        for (boolean held : new boolean[] { false, true }) for (String refusal : new String[] { "stale", "ineligible", "unavailable", "timeout" }) {
            try (Fixture f = new Fixture(false, false)) {
                RecognitionJob recognition = f.automaticBeforeAudio(held);
                Object original = field(f.runtime, "active"); String recordingId = (String) field(original, "recordingId");
                assertEquals(held, (boolean) field(original, "adopted")); assertEquals(!held, (boolean) field(original, "automatic"));
                assertTrue((boolean) field(original, "automaticStart")); assertNull(field(f.runtime, "captureOwner"));
                f.replay(false, f.target, "next-explicit", "Next explicit answer");
                int closes = f.speech.closeCalls.get(); recognition.ready(); recognition.ready(); f.flush();
                NativeVoiceHttp.Result gate = f.takeClientTarget(f.target);
                assertTrue("Duplicate ready must not open another GET", f.contexts.isEmpty());
                okhttp3.Call call = (okhttp3.Call) field(original, "inputContextRequest"); JSONObject current = f.automaticContext();
                if (refusal.equals("timeout")) f.onOwner(() -> f.invoke("failActive", new Class<?>[] { String.class }, "recognition_capture_timeout"));
                else {
                    if (refusal.equals("stale")) NativeVoiceJson.put(current, "userInputRevision", 1);
                    if (refusal.equals("ineligible")) NativeVoiceJson.put(current, "automaticListenEligible", false);
                    gate.done(refusal.equals("unavailable") ? 503 : 200, refusal.equals("unavailable") ? null : current, null);
                }
                f.flush(); f.assertRecordingDiscarded(recordingId);
                assertTrue(recognition.cancelled); assertTrue(f.speech.closeCalls.get() > closes); assertNull(field(f.runtime, "captureOwner"));
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertEquals(0L, (long) field(original, "longDictationDeadline"));
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
                SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(refusal, next); assertEquals("Next explicit answer", next.text);
                boolean failure = refusal.equals("unavailable") || refusal.equals("timeout");
                assertEquals(failure ? 1 : 0, f.runtime.snapshot().getJSONArray("errors").length());
                if (failure) assertEquals(refusal.equals("timeout") ? "recognition_capture_timeout" : "target_unavailable", f.lastError().getString("code"));
                if (refusal.equals("timeout")) { assertTrue(call.isCanceled()); gate.done(200, current, null); f.flush(); assertNull(field(f.runtime, "captureOwner")); }
            }
        }
    }
    @Test public void automaticOperationalStartupFailuresKeepFailureFeedbackAndDiscardEmptyRecordings() throws Exception {
        for (boolean held : new boolean[] { false, true }) for (String stage : new String[] { "preflight", "journal", "handshake", "arming_timeout" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.foreground(f.target);
                f.settings(NativeVoiceJson.object("autoListen", true, "keepListeningByDefault", held, "recognitionCues", true));
                f.policy(true, false, "speakThenListen"); f.holdRecordingPreflight = true;
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                f.receiveReply("Automatic follow-up", true);
                f.takeClientTarget(f.target).done(200, f.automaticContext(), null); f.flush();
                Cue start = f.cue(NativeVoiceCue.Kind.START); f.runtime.drained(start.id); f.flush();
                f.takeClientTarget(f.target).done(200, f.automaticContext(), null); f.flush();
                NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                Object original = field(f.runtime, "active"); String recordingId = (String) field(original, "recordingId");
                String expected = stage.equals("preflight") ? "speech_capabilities_unavailable" : stage.equals("journal") ? "dictation_storage_unavailable"
                    : stage.equals("handshake") ? "speech_unauthorized" : "recognition_capture_timeout";
                if (stage.equals("preflight")) preflight.done(null, expected);
                else {
                    if (stage.equals("journal")) f.storageFaults().arm("before_write", "manifest.enc");
                    preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
                    if (!stage.equals("journal")) {
                        RecognitionJob transport = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(transport);
                        assertFalse((boolean) field(original, "readyValidationStarted"));
                        if (stage.equals("handshake")) transport.listener.failed(transport.id, null,
                            new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.AUTHENTICATION, expected, 401));
                        else f.onOwner(() -> f.invoke("failActive", new Class<?>[] { String.class }, expected));
                    }
                }
                Cue failure = f.cue(NativeVoiceCue.Kind.FAILURE); f.flush();
                assertNull(field(f.runtime, "captureOwner")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                f.runtime.drained(failure.id); f.flush(); f.assertRecordingDiscarded(recordingId);
                assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(expected, f.lastError().getString("code"));
                assertEquals(1, f.runtime.snapshot().getJSONArray("errors").length()); assertTrue(f.cues.isEmpty());
                assertEquals(0, f.inputAttempts.get()); assertEquals(0L, (long) field(original, "longDictationDeadline"));
            }
        }
    }
    @Test public void automaticDefaultHeldStartPreservesUnrelatedActionsAndSubmissionAuthorityUntilItsReadyGatePasses() throws Exception {
        for (boolean stale : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("autoListen", true, "keepListeningByDefault", true));
                f.policy(true, false, "speakThenListen"); f.foreground(f.target); f.holdReadyValidation = true;
                Object submissionContext = field(f.runtime, "inputSubmissionContext");
                JSONObject unrelated = f.clientSwitch(UUID.randomUUID().toString(), false);
                NativeVoiceJson.put(unrelated, "sourceTurnId", "another-turn");
                assertEquals("accepted", f.clientCommand(unrelated).getString("status"));
                String noticeId = f.receiveReply("Automatic held follow-up", true);
                for (int validation = 0; validation < 2; validation++) {
                    f.takeClientTarget(f.target).done(200, f.automaticContext(), null); f.flush();
                }
                RecognitionJob recognition = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(recognition);
                Object original = field(f.runtime, "active"); String recordingId = (String) field(original, "recordingId");
                assertEquals(java.util.Collections.singleton(unrelated.getString("id")), f.stagedClientActions());
                assertSame(submissionContext, field(f.runtime, "inputSubmissionContext"));
                // A settled switch from the reply's own turn suppresses its automatic recording.
                JSONObject source = f.clientSwitch(UUID.randomUUID().toString(), false);
                NativeVoiceJson.put(source, "sourceTurnId", stale ? "unrelated-turn" : "independent-turn");
                assertEquals("accepted", f.clientCommand(source).getString("status"));
                assertEquals("accepted", f.settleClientSwitch(source, noticeId).getString("status"));
                assertEquals("Settling source actions during the gate cannot clear unrelated ones", 2, f.stagedClientActions().size());
                assertSame(submissionContext, field(f.runtime, "inputSubmissionContext"));
                recognition.ready(); f.flush(); NativeVoiceHttp.Result gate = f.takeClientTarget(f.target);
                JSONObject current = f.automaticContext();
                if (stale) {
                    NativeVoiceJson.put(current, "userInputRevision", 1); gate.done(200, current, null); f.flush(); f.assertRecordingDiscarded(recordingId);
                    assertEquals(java.util.Collections.singleton(unrelated.getString("id")), f.stagedClientActions());
                    assertSame(submissionContext, field(f.runtime, "inputSubmissionContext"));
                    assertTrue(f.runtime.snapshot().isNull("active")); assertNull(field(f.runtime, "captureOwner")); assertTrue(f.contexts.isEmpty());
                } else {
                    CountDownLatch firstSample = new CountDownLatch(1), release = new CountDownLatch(1);
                    NativeVoiceAudio.setTestSource(() -> {
                        firstSample.countDown(); try { release.await(10, TimeUnit.SECONDS); } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
                        return captureFrame(1000);
                    });
                    try {
                        gate.done(200, current, null); assertTrue(firstSample.await(10, TimeUnit.SECONDS)); f.flush();
                        assertSame(original, field(f.runtime, "captureOwner")); assertTrue(f.stagedClientActions().isEmpty());
                        assertNotSame(submissionContext, field(f.runtime, "inputSubmissionContext"));
                        assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                    } finally { release.countDown(); }
                }
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }
    @Test public void stopPolicyAndAutoListenEditsFenceAReadyGateAfterDefaultHeldAdoption() throws Exception {
        for (String cancellation : new String[] { "stop", "policy", "auto_listen", "off", "disconnect" }) {
            try (Fixture f = new Fixture(false, false)) {
                RecognitionJob recognition = f.automaticBeforeAudio(true); Object original = field(f.runtime, "active");
                String recordingId = (String) field(original, "recordingId"); recognition.ready(); f.flush();
                NativeVoiceHttp.Result gate = f.takeClientTarget(f.target); JSONObject fresh = f.automaticContext();
                okhttp3.Call call = (okhttp3.Call) field(original, "inputContextRequest");
                if (cancellation.equals("stop")) assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                else if (cancellation.equals("policy")) f.policy(true, true, "speakThenListen");
                else if (cancellation.equals("auto_listen")) f.settings(NativeVoiceJson.object("autoListen", false));
                else if (cancellation.equals("off")) f.settings(NativeVoiceJson.object("audioMode", "off"));
                else assertNull(f.command("disconnect", new JSONObject()));
                gate.done(200, fresh, null); recognition.ready(); f.flush(); f.assertRecordingDiscarded(recordingId);
                assertTrue(call.isCanceled()); assertTrue(recognition.cancelled); assertNull(field(f.runtime, "captureOwner"));
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertTrue(f.cues.isEmpty());
            }
        }
    }
    @Test public void freshReadyGateStartsAudioOnceAndEstablishedDefaultHeldCaptureRemainsIndependent() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            RecognitionJob recognition = f.automaticBeforeAudio(true); Object original = field(f.runtime, "active");
            CountDownLatch firstSample = new CountDownLatch(1), releaseSample = new CountDownLatch(1); AtomicInteger reads = new AtomicInteger();
            NativeVoiceAudio.setTestSource(() -> {
                reads.incrementAndGet(); firstSample.countDown();
                try { releaseSample.await(10, TimeUnit.SECONDS); } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
                return captureFrame(1000);
            });
            try {
                recognition.ready(); recognition.ready(); f.flush(); NativeVoiceHttp.Result gate = f.takeClientTarget(f.target);
                assertTrue(f.contexts.isEmpty()); assertNull(field(f.runtime, "captureOwner"));
                gate.done(200, f.automaticContext(), null); assertTrue(firstSample.await(10, TimeUnit.SECONDS)); f.flush();
                assertSame(original, field(f.runtime, "captureOwner")); assertEquals("listening", f.runtime.snapshot().getString("phase"));
                recognition.ready(); f.flush(); assertTrue(f.contexts.isEmpty()); assertEquals(1, reads.get());
                f.foreground(UUID.randomUUID().toString()); f.runtime.nativeVisibility(false); f.flush();
                assertSame(original, field(f.runtime, "captureOwner"));
                f.wire(NativeVoiceSse.PLAYBACK_CHANGED, NativeVoiceJson.object("threadId", f.target, "revision", 1));
                f.policy(true, true, "speakThenListen"); f.settings(NativeVoiceJson.object("autoListen", false));
                assertSame("Established held capture retains manual independence", original, field(f.runtime, "active"));
                assertFalse(recognition.cancelled); assertSame(original, field(f.runtime, "captureOwner"));
                assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            } finally { releaseSample.countDown(); }
        }
    }
    @Test public void unsentInputWaitsForRegistrationWithoutBecomingUncertain() throws Exception {
        for (boolean cancel : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.onOwner(() -> {
                    f.runtime.clientDisconnected();
                    f.invoke("submit", new Class<?>[] { String.class, String.class, String.class, JSONObject.class, boolean.class }, f.binding, f.origin, null, f.entry, false);
                });
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.receiptReads.get());
                assertEquals("prepared", f.store.entry(f.binding, f.mutation).getString("stage"));
                assertEquals("prepared", f.runtime.snapshot().getJSONArray("recovery").getJSONObject(0).getString("status"));
                if (cancel) assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                f.onOwner(() -> f.runtime.clientRegistered(f.request.getJSONObject("origin").getString("clientId"), "renewed-client-token"));
                if (cancel) { assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.store.journal(f.binding).length()); }
                else {
                    NativeVoiceHttp.Result reply = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
                    assertEquals(f.externalRequest().toString(), f.lastRequest.get().toString());
                    reply.done(200, f.receipt("queued"), null); f.flush();
                    assertEquals(1, f.inputAttempts.get()); assertEquals(0, f.receiptReads.get());
                }
            }
        }
    }

    @Test public void knownRegistrationRejectionRetriesSameInputAfterReconnect() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.start().done(409, NativeVoiceJson.object("error", NativeVoiceJson.object("code", "client_registration_required")), null);
            f.flush();
            assertEquals(1, f.inputAttempts.get()); assertEquals(0, f.receiptReads.get());
            assertEquals("prepared", f.store.entry(f.binding, f.mutation).getString("stage"));
            NativeVoiceHttp.Result session = f.sessions.poll(10, TimeUnit.SECONDS); assertNotNull(session); f.refreshed(session);
            NativeVoiceHttp.Result reply = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
            assertEquals(f.externalRequest().toString(), f.lastRequest.get().toString());
            reply.done(200, f.receipt("queued"), null); f.flush();
            assertEquals(2, f.inputAttempts.get()); assertEquals(0, f.receiptReads.get());
        }
    }

    @Test public void staleBridgeGenerationCannotMutateNewConnectionEvenWhenSettingsRevisionMatches() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.onOwner(() -> set(f.runtime, "connectionGeneration", 2L));
            String[] actions = { "updateSettings", "startManualListen", "setNextRecordingTarget", "retargetActiveRecognition", "retargetInterruption", "skipCurrentPlayback", "stopPlayback", "recordDuringPlayback",
                "stopCurrentInteraction", "resumeInput", "discardInput", "disconnect", "setForegroundContext", "speakReply",
                "claimComposerHandoff", "completeComposerHandoff" };
            for (String action : actions) {
                JSONObject args = action.equals("updateSettings") ? NativeVoiceJson.object("expectedRevision", 0,
                    "patch", NativeVoiceJson.object("recognizeStopCommand", false)) : new JSONObject();
                CountDownLatch done = new CountDownLatch(1); AtomicReference<String> error = new AtomicReference<>();
                f.runtime.command(action, args, true, 1L, new NativeVoiceRuntime.Reply() {
                    public void done(JSONObject state) { done.countDown(); }
                    public void failed(String code, String message) { error.set(code); done.countDown(); }
                });
                assertTrue(done.await(10, TimeUnit.SECONDS)); assertEquals(action, "connection_changed", error.get());
                assertEquals(f.binding, field(f.runtime, "binding"));
                assertEquals(0, f.runtime.snapshot().getLong("settingsRevision"));
                assertFalse(f.runtime.snapshot().isNull("active"));
                assertFalse(f.store.journal(f.binding).getJSONObject(0).getBoolean("cancelled"));
            }
            assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.receiptReads.get());
        }
    }

    @Test public void cameraNotificationOffersACallScopedStopAndRedactsTheThreadOnTheLockScreen() throws Exception {
        try (NativeVoiceTestContext context = new NativeVoiceTestContext()) {
            NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
            Method attach = android.content.ContextWrapper.class.getDeclaredMethod("attachBaseContext", Context.class);
            attach.setAccessible(true); attach.invoke(service, context);
            set(service, "sessionStartId", "camera-notification-test-" + UUID.randomUUID());
            Method build = NativeVoiceRuntimeService.class.getDeclaredMethod("build", JSONObject.class);
            build.setAccessible(true);
            JSONObject call = NativeVoiceJson.object("phase", "active", "generation", 1, "videoAvailable", true,
                "videoSharing", false, "target", NativeVoiceJson.object("kind", "thread", "threadTitle", "Private thread"));
            JSONObject state = NativeVoiceJson.object("connectionGeneration", 1, "realtime", call);
            android.app.Notification preview = (android.app.Notification) build.invoke(service, state);
            NativeVoiceJson.put(call, "videoSharing", true);
            android.app.Notification sharing = (android.app.Notification) build.invoke(service, state);
            NativeVoiceJson.put(call, "standby", true);
            android.app.Notification standby = (android.app.Notification) build.invoke(service, state);
            NativeVoiceJson.put(call, "generation", 2);
            android.app.Notification replacement = (android.app.Notification) build.invoke(service, state);
            try {
                assertEquals(2, preview.actions.length);
                assertEquals(3, sharing.actions.length);
                assertEquals("Stop camera", sharing.actions[0].title.toString());
                assertEquals("Mute", sharing.actions[1].title.toString());
                assertEquals("End call", sharing.actions[2].title.toString());
                assertEquals("Call standby · Sharing camera", standby.extras.getCharSequence(android.app.Notification.EXTRA_TEXT).toString());
                assertEquals("Stop camera", standby.actions[0].title.toString());
                assertEquals(sharing.actions[0].actionIntent, standby.actions[0].actionIntent);
                assertEquals(standby.actions[0].actionIntent, standby.publicVersion.actions[0].actionIntent);
                assertNotEquals(sharing.actions[0].actionIntent, replacement.actions[0].actionIntent);
                assertEquals("Private thread", sharing.extras.getCharSequence(android.app.Notification.EXTRA_TITLE).toString());
                android.app.Notification redacted = sharing.publicVersion;
                assertNotNull(redacted);
                assertEquals("Sedes voice", redacted.extras.getCharSequence(android.app.Notification.EXTRA_TITLE).toString());
                assertEquals("Sharing camera", redacted.extras.getCharSequence(android.app.Notification.EXTRA_TEXT).toString());
                assertEquals(1, redacted.actions.length);
                assertEquals(sharing.actions[0].actionIntent, redacted.actions[0].actionIntent);
            } finally {
                for (android.app.Notification notification : new android.app.Notification[] { preview, sharing, standby, replacement }) {
                    notification.contentIntent.cancel();
                    for (android.app.Notification.Action action : notification.actions) action.actionIntent.cancel();
                }
            }
        }
    }

    @Test public void builtNotificationsLabelRecordingPreparationAndCaptureAsCancelAndPlaybackAsStop() throws Exception {
        try (NativeVoiceTestContext context = new NativeVoiceTestContext()) {
            NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
            Method attach = android.content.ContextWrapper.class.getDeclaredMethod("attachBaseContext", Context.class); attach.setAccessible(true); attach.invoke(service, context);
            set(service, "sessionStartId", "notification-label-test-" + UUID.randomUUID());
            Method build = NativeVoiceRuntimeService.class.getDeclaredMethod("build", JSONObject.class); build.setAccessible(true);
            JSONObject settings = NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("audioMode", "speak")).value;
            JSONObject active = NativeVoiceJson.object("id", UUID.randomUUID().toString(), "threadId", "spoken-thread", "threadTitle", "Spoken thread",
                "recognitionThreadId", "recording-thread", "recognitionThreadTitle", "Recording thread", "recording", null);
            JSONObject state = NativeVoiceJson.object("connectionGeneration", 1, "idleTargetRevision", 1, "retainedVoiceTarget", null,
                "settings", settings, "active", active, "actions", NativeVoiceJson.object("canStop", true, "canSkip", false));
            String[][] phases = { { "validating", "Cancel" }, { "announcing", "Cancel" }, { "arming", "Cancel" },
                { "listening", "Cancel" }, { "recognizing", "Cancel" }, { "submitting", "Stop" }, { "recovering", "Stop" }, { "cancelling", "Stop" } };
            for (boolean handsFree : new boolean[] { true, false }) for (String[] phase : phases) {
                NativeVoiceJson.put(active, "continuous", handsFree);
                NativeVoiceJson.put(state, "phase", phase[0]);
                android.app.Notification notification = (android.app.Notification) build.invoke(service, state);
                try {
                    assertNotNull(phase[0], notification.actions); assertEquals(phase[0], handsFree ? 2 : 3, notification.actions.length);
                    assertEquals(phase[0], phase[1], notification.actions[0].title.toString());
                    assertNotNull(notification.actions[0].actionIntent);
                    assertEquals("Speak", notification.actions[1].title.toString());
                    if (!handsFree) assertEquals("Auto-listen on", notification.actions[2].title.toString());
                    assertEquals(NativeVoiceRuntimeService.voiceLabel(phase[0], null), notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT).toString());
                } finally {
                    notification.contentIntent.cancel();
                    for (android.app.Notification.Action action : notification.actions) action.actionIntent.cancel();
                }
            }
            active.remove("continuous");
            for (boolean held : new boolean[] { false, true }) {
                NativeVoiceJson.put(state, "phase", "listening");
                NativeVoiceJson.put(active, "recording", NativeVoiceJson.object("id", UUID.randomUUID().toString(), "keepListening", held));
                NativeVoiceJson.put(state.getJSONObject("actions"), "canSend", true);
                android.app.Notification notification = (android.app.Notification) build.invoke(service, state);
                try {
                    assertTrue("Standard templates never overflow", notification.actions == null || notification.actions.length <= 3);
                    if (held) {
                        assertNull(notification.bigContentView); assertEquals(2, notification.actions.length);
                        assertEquals("Cancel", notification.actions[0].title.toString());
                        assertEquals("Send", notification.actions[1].title.toString());
                    } else {
                        assertNotNull(notification.bigContentView);
                        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                            android.view.View controls = notification.bigContentView.apply(context, null);
                            int[] ids = { R.id.voice_notification_record, R.id.voice_notification_stop, R.id.voice_notification_mode, R.id.voice_notification_rearm };
                            String[] labels = { "Send", "Cancel", "Speak", "Auto-listen on" };
                            for (int i = 0; i < ids.length; i++) {
                                android.widget.TextView button = controls.findViewById(ids[i]);
                                assertEquals(labels[i], button.getText().toString());
                                assertEquals(android.view.View.VISIBLE, button.getVisibility()); assertTrue(button.isEnabled());
                                assertTrue("Every displayed control has its PendingIntent", button.hasOnClickListeners());
                            }
                            assertEquals(android.view.View.GONE, controls.findViewById(R.id.voice_notification_next).getVisibility());
                        });
                    }
                } finally {
                    notification.contentIntent.cancel();
                    Method pending = NativeVoiceRuntimeService.class.getDeclaredMethod("pending", String.class, JSONObject.class); pending.setAccessible(true);
                    for (String action : new String[] { "send", "stop", "skip", "mode", "rearm" })
                        ((android.app.PendingIntent) pending.invoke(service, action, state)).cancel();
                }
            }
            NativeVoiceJson.put(active, "recording", null);
            NativeVoiceJson.put(state.getJSONObject("actions"), "canSend", false);
            NativeVoiceJson.put(state.getJSONObject("actions"), "canSkip", true);
            NativeVoiceJson.put(state.getJSONObject("actions"), "canRecordDuringPlayback", true);
            for (boolean handsFree : new boolean[] { true, false }) for (String phase : new String[] { "synthesizing", "speaking" }) {
                NativeVoiceJson.put(active, "continuous", handsFree);
                NativeVoiceJson.put(active, "interruption", NativeVoiceJson.object("armed", phase.equals("speaking")));
                NativeVoiceJson.put(state, "phase", phase);
                android.app.Notification notification = (android.app.Notification) build.invoke(service, state);
                try {
                    assertNotNull(phase, notification.bigContentView);
                    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                        android.view.View controls = notification.bigContentView.apply(context, null);
                        android.widget.TextView status = controls.findViewById(R.id.voice_notification_status);
                        String expected = phase.equals("speaking") ? "Speaking · Listening" : "Preparing speech";
                        assertEquals(expected, status.getText().toString());
                        assertEquals(handsFree ? android.view.View.GONE : android.view.View.VISIBLE,
                            controls.findViewById(R.id.voice_notification_rearm).getVisibility());
                        android.widget.TextView next = controls.findViewById(R.id.voice_notification_next);
                        assertTrue(next.hasOnClickListeners());
                        if (handsFree) assertEquals("Listen now", next.getText().toString());
                        android.widget.TextView stop = controls.findViewById(R.id.voice_notification_stop);
                        assertEquals(android.view.View.VISIBLE, stop.getVisibility()); assertEquals("Stop", stop.getText().toString());
                    });
                } finally {
                    notification.contentIntent.cancel();
                    Method pending = NativeVoiceRuntimeService.class.getDeclaredMethod("pending", String.class, JSONObject.class); pending.setAccessible(true);
                    for (String action : new String[] { "record", handsFree ? "stop" : "stop_playback", "skip", "mode", "rearm" })
                        ((android.app.PendingIntent) pending.invoke(service, action, state)).cancel();
                }
            }
        }
    }

    @Test public void bridgeGenerationRequiresANonnegativeSafeInteger() throws Exception {
        Method parse = NativeVoicePlugin.class.getDeclaredMethod("expectedGeneration", JSONObject.class); parse.setAccessible(true);
        assertEquals(7L, parse.invoke(null, NativeVoiceJson.object("expectedConnectionGeneration", 7)));
        for (Object invalid : new Object[] { JSONObject.NULL, "7", -1, 1.5, 9007199254740992L }) {
            try {
                parse.invoke(null, NativeVoiceJson.object("expectedConnectionGeneration", invalid));
                fail("Accepted invalid generation " + invalid);
            } catch (java.lang.reflect.InvocationTargetException expected) {
                assertTrue(expected.getCause() instanceof IllegalArgumentException);
            }
        }
        try { parse.invoke(null, new JSONObject()); fail("Accepted missing generation"); }
        catch (java.lang.reflect.InvocationTargetException expected) { assertTrue(expected.getCause() instanceof IllegalArgumentException); }
    }

    @Test public void ordinaryForegroundAdmissionEmitsExactTransientOperationOnce() throws Exception {
        for (String status : new String[] { "queued", "submitting", "accepted" }) {
            try (Fixture f = new Fixture(status.equals("accepted"), false)) {
                f.foreground(f.target);
                long generation = f.runtime.snapshot().getLong("connectionGeneration");
                JSONObject receipt = f.submissionReceipt("submit", status);
                if (!status.equals("accepted")) NativeVoiceJson.put(receipt, "queuedInputId", "input-" + UUID.randomUUID());
                assertNotEquals(f.mutation, receipt.getString("operationId"));
                NativeVoiceHttp.Result reply = f.start();
                reply.done(200, receipt, null); f.flushEvents();
                assertEquals(1, f.submissions.size());
                JSONObject event = f.submissions.remove();
                assertEquals(8, event.length());
                assertEquals(f.profile, event.getString("profileId"));
                assertEquals(f.origin, event.getString("serverOrigin"));
                assertEquals(Fixture.IDENTITY, event.getString("identity"));
                assertEquals(generation, event.getLong("connectionGeneration"));
                assertEquals(f.target, event.getString("threadId"));
                assertEquals(receipt.getString("operationId"), event.getString("operationId"));
                assertEquals(f.request.getString("text"), event.getString("text"));
                assertTrue(event.has("queuedInputId"));
                if (receipt.has("queuedInputId")) assertEquals(receipt.getString("queuedInputId"), event.getString("queuedInputId"));
                else assertTrue(event.isNull("queuedInputId"));
                assertEquals(0, f.store.journal(f.binding).length());
                assertTrue(f.runtime.snapshot().isNull("active"));
                reply.done(200, receipt, null);
                assertNull(f.command("getState", new JSONObject()));
                f.onOwner(() -> f.invoke("recoverOutstanding", new Class<?>[0]));
                f.flushEvents(); assertTrue("Neither duplicate callbacks nor snapshots replay a submission", f.submissions.isEmpty());
            }
        }
    }

    @Test public void foregroundSubmissionHandsOffTheExactFullUtf8TextWithoutPublishingItInSnapshots() throws Exception {
        for (String text : new String[] { "  A long dictation with an intact beginning.\n" + "完整语音🙂 ".repeat(5000) + "\nAnd its exact end.  ", "🙂".repeat(65536) }) {
            try (Fixture f = new Fixture(false, false, false, text)) {
                f.foreground(f.target); NativeVoiceHttp.Result reply = f.start();
                assertEquals(text, f.lastRequest.get().getString("text"));
                assertFalse(f.runtime.snapshot().toString().contains("完整语音"));
                assertFalse(f.runtime.snapshot().has("text"));
                JSONObject receipt = f.submissionReceipt("submit", "accepted");
                reply.done(200, receipt, null); f.flushEvents();
                JSONObject event = f.submissions.poll(10, TimeUnit.SECONDS); assertNotNull(event);
                assertEquals(text, event.getString("text")); assertEquals(NativeVoiceJson.bytes(text), NativeVoiceJson.bytes(event.getString("text")));
                assertEquals(receipt.getString("operationId"), event.getString("operationId"));
                assertEquals(0, f.store.journal(f.binding).length());
                reply.done(200, receipt, null); f.flushEvents(); assertTrue(f.submissions.isEmpty());
            }
        }
    }

    @Test public void mismatchedReceiptCannotExportTheActiveFullText() throws Exception {
        for (String field : new String[] { "threadId", "mutationId" }) {
            try (Fixture f = new Fixture(false, false, false, "Exact private transcript ".repeat(100))) {
                f.foreground(f.target); NativeVoiceHttp.Result reply = f.start();
                JSONObject receipt = f.submissionReceipt("submit", "accepted"); NativeVoiceJson.put(receipt, field, UUID.randomUUID().toString());
                reply.done(200, receipt, null); f.flushEvents();
                assertTrue(f.submissions.isEmpty()); assertEquals(1, f.inputAttempts.get());
                assertNotNull(f.store.entry(f.binding, f.mutation));
            }
        }
    }

    @Test public void admissionDoesNotSignalQueueSteerOrTerminalDispatchFailure() throws Exception {
        String[][] outcomes = { { "queue", "queued" }, { "steer", "accepted" },
            { "submit", "failed" }, { "submit", "recovery_required" }, { "submit", "cancelled" } };
        for (String[] outcome : outcomes) {
            try (Fixture f = new Fixture(false, false)) {
                f.foreground(f.target);
                f.start().done(200, f.submissionReceipt(outcome[0], outcome[1]), null); f.flushEvents();
                assertTrue(outcome[0] + ":" + outcome[1], f.submissions.isEmpty());
                assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }

    @Test public void admissionRequiresCurrentUncancelledForegroundOwnership() throws Exception {
        for (String change : new String[] { "native_hidden", "web_hidden", "other_thread", "generation", "binding", "cancelled" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foreground(f.target);
                NativeVoiceHttp.Result reply = f.start();
                switch (change) {
                    case "native_hidden": f.runtime.nativeVisibility(false); break;
                    case "web_hidden": assertNull(f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", false))); break;
                    case "other_thread": f.foreground(UUID.randomUUID().toString()); break;
                    case "generation": f.onOwner(() -> {
                        set(f.runtime, "connectionGeneration", f.runtime.snapshot().getLong("connectionGeneration") + 1);
                        f.invoke("publish", new Class<?>[0]);
                    }); break;
                    case "binding": f.onOwner(() -> set(f.runtime, "binding", f.binding + "-other")); break;
                    case "cancelled": assertNull(f.command("stopCurrentInteraction", new JSONObject())); break;
                    default: throw new AssertionError(change);
                }
                reply.done(200, f.submissionReceipt("submit", "accepted"), null); f.flushEvents();
                assertTrue(change, f.submissions.isEmpty());
            }
        }
    }

    @Test public void receiptLookupSignalsOnlyWhileTheOriginalInteractionIsStillActive() throws Exception {
        for (boolean immediatelyFound : new boolean[] { true, false }) {
            try (Fixture f = new Fixture(false, false)) {
                f.foreground(f.target);
                JSONObject receipt = f.submissionReceipt("submit", "accepted");
                if (immediatelyFound) f.receiptResponse.set(NativeVoiceJson.object("status", "found", "receipt", receipt));
                f.start().done(503, null, null); f.flushEvents();
                assertTrue(f.runtime.snapshot().isNull("active"));
                if (!immediatelyFound) {
                    assertTrue(f.submissions.isEmpty());
                    f.receiptResponse.set(NativeVoiceJson.object("status", "found", "receipt", receipt));
                    f.onOwner(() -> f.invoke("recoverOutstanding", new Class<?>[0]));
                    f.flushEvents();
                }
                assertEquals(immediatelyFound ? 1 : 0, f.submissions.size());
                assertEquals("Recovery reads never resend input", 1, f.inputAttempts.get());
                assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }

    @Test public void pendingSubmissionEventExpiresWhenForegroundOwnershipChanges() throws Exception {
        for (String change : new String[] { "visibility_round_trip", "thread_round_trip", "connection" }) {
            try (Fixture f = new Fixture(false, false, false, "Transient full transcript ".repeat(100))) {
                f.foreground(f.target);
                NativeVoiceHttp.Result reply = f.start();
                try (MainBlock ignored = new MainBlock()) {
                    reply.done(200, f.submissionReceipt("submit", "accepted"), null); f.flush();
                    assertTrue(f.runtime.snapshot().isNull("active"));
                    switch (change) {
                        case "visibility_round_trip": f.runtime.nativeVisibility(false); f.foreground(f.target); break;
                        case "thread_round_trip": f.foreground(UUID.randomUUID().toString()); f.foreground(f.target); break;
                        case "connection": f.onOwner(() -> f.invoke("disconnect", new Class<?>[] { boolean.class }, false)); break;
                        default: throw new AssertionError(change);
                    }
                }
                f.flushEvents(); assertTrue(change, f.submissions.isEmpty());
            }
        }
    }

    @Test public void pendingSubmissionEventDoesNotReplayToAReplacementWebViewObserver() throws Exception {
        try (Fixture f = new Fixture(false, false, false, "Only the original WebView may receive this text. ".repeat(100))) {
            f.foreground(f.target);
            NativeVoiceHttp.Result reply = f.start();
            BlockingQueue<JSONObject> replacementEvents = new LinkedBlockingQueue<>();
            NativeVoiceRuntime.Observer replacement = (name, value) -> { if (name.equals("inputSubmitted")) replacementEvents.add(value); };
            try {
                try (MainBlock ignored = new MainBlock()) {
                    reply.done(200, f.submissionReceipt("submit", "accepted"), null); f.flush();
                    f.runtime.unobserve(f.submissionObserver);
                    f.runtime.observe(replacement);
                }
                f.flushEvents();
                assertTrue(f.submissions.isEmpty()); assertTrue(replacementEvents.isEmpty());
                assertNull(f.command("getState", new JSONObject()));
                f.flushEvents(); assertTrue(replacementEvents.isEmpty());
            } finally { f.runtime.unobserve(replacement); }
        }
    }

    @Test public void silencePreservesSubmittedAutomaticAdmissionAndSameIdentityCsrfRetry() throws Exception {
        assertAdmissionSurvivesPolicy(true, false);
    }

    @Test public void disablingPolicyDuringCsrfRefreshKeepsSubmittedAutomaticAdmission() throws Exception {
        try (Fixture f = new Fixture(true, false)) {
            f.start().done(403, csrfError(), null); f.flush();
            NativeVoiceHttp.Result session = f.sessions.poll(10, TimeUnit.SECONDS); assertNotNull(session);
            f.policy(false, false);
            assertFalse(f.runtime.snapshot().isNull("active"));
            assertFalse(f.store.journal(f.binding).getJSONObject(0).getBoolean("cancelled"));
            f.refreshed(session);
            assertEquals(2, f.inputAttempts.get()); assertEquals(1, f.sessionReads.get()); assertEquals(0, f.receiptReads.get());
            assertEquals(f.externalRequest().toString(), f.lastRequest.get().toString());
        }
    }

    @Test public void stopBeforeCsrfFailureResolvesTheUnadmittedInputWithoutRetry() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceHttp.Result first = f.start();
            f.onOwner(() -> f.invoke("stopInteraction", new Class<?>[0])); f.flush();
            f.assertCancelled(); assertEquals(0, f.receiptReads.get());
            first.done(403, csrfError(), null); f.flush();
            assertEquals(1, f.inputAttempts.get()); assertEquals(0, f.sessionReads.get()); assertEquals(0, f.receiptReads.get());
            assertEquals(0, f.store.journal(f.binding).length()); assertEquals(0, f.runtime.snapshot().getJSONArray("recovery").length());
        }
    }

    @Test public void stopDuringCsrfRefreshPreventsTheRetryAndResolvesTheInput() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.start().done(403, csrfError(), null); f.flush();
            NativeVoiceHttp.Result session = f.sessions.poll(10, TimeUnit.SECONDS); assertNotNull(session);
            f.onOwner(() -> f.invoke("stopInteraction", new Class<?>[0])); f.flush();
            assertEquals("A refresh holds the admission; Stop must not race it with a receipt read", 0, f.receiptReads.get());
            f.refreshed(session);
            assertEquals(1, f.inputAttempts.get()); assertEquals(0, f.receiptReads.get());
            assertEquals(0, f.store.journal(f.binding).length()); assertTrue(f.runtime.snapshot().isNull("active"));
        }
    }

    @Test public void definitiveRejectionFinishesTheItemAndRemovesItsInput() throws Exception {
        for (int status : new int[] { 400, 404, 409, 413 }) {
            try (Fixture f = new Fixture(false, false)) {
                f.start().done(status, NativeVoiceJson.object("error", NativeVoiceJson.object("code", "invalid_transition",
                    "message", "Thread is archived.", "retryable", false)), null); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(0, f.store.journal(f.binding).length()); assertEquals(0, f.runtime.snapshot().getJSONArray("recovery").length());
                assertEquals("A definitive rejection needs no receipt lookup", 0, f.receiptReads.get());
                JSONObject error = f.lastError(); assertEquals("input_rejected", error.getString("code"));
                assertTrue(error.getString("message").contains("Thread is archived."));
            }
        }
    }

    @Test public void uncertainOutcomeReleasesTheSlotAndReconcilesReadOnlyWithBackoff() throws Exception {
        for (int status : new int[] { 0, 408, 429, 503 }) {
            try (Fixture f = new Fixture(false, false)) {
                f.start().done(status, null, status == 0 ? "network_unavailable" : null); f.flush();
                assertEquals(1, f.receiptReads.get());
                assertTrue("The first reconciliation must release the active slot", f.runtime.snapshot().isNull("active"));
                JSONArray recovery = f.runtime.snapshot().getJSONArray("recovery");
                assertEquals(1, recovery.length()); assertEquals("uncertain", recovery.getJSONObject(0).getString("status"));
                assertFalse(recovery.getJSONObject(0).getBoolean("cancelled"));
                assertEquals(1, f.errors("input_outcome_uncertain"));
                if (status == 503) {
                    long deadline = System.currentTimeMillis() + 10000;
                    while (f.receiptReads.get() < 2 && System.currentTimeMillis() < deadline) Thread.sleep(50);
                    f.flush();
                    assertTrue("Uncertain input is reconciled again automatically", f.receiptReads.get() >= 2);
                    assertEquals("Automatic recovery never sends input", 1, f.inputAttempts.get());
                    assertEquals("Automatic retries do not repeat the report", 1, f.errors("input_outcome_uncertain"));
                    assertEquals(1, f.store.journal(f.binding).length());
                }
            }
        }
    }

    @Test public void discardRemovesAnUncertainInputWithoutSendingIt() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.start().done(503, null, null); f.flush();
            assertEquals(1, f.runtime.snapshot().getJSONArray("recovery").length());
            assertNull(f.command("discardInput", NativeVoiceJson.object("mutationId", f.mutation)));
            assertEquals(0, f.runtime.snapshot().getJSONArray("recovery").length()); assertEquals(0, f.store.journal(f.binding).length());
            assertEquals("input_recovery_not_found", f.command("discardInput", NativeVoiceJson.object("mutationId", f.mutation)));
            assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void discardCancelsAnInFlightAdmissionAndIgnoresItsLateReply() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceHttp.Result first = f.start();
            assertEquals("possiblySubmitted", f.runtime.snapshot().getJSONArray("recovery").getJSONObject(0).getString("status"));
            assertNull(f.command("discardInput", NativeVoiceJson.object("mutationId", f.mutation)));
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.store.journal(f.binding).length());
            first.done(200, f.receipt("queued"), null); f.flush();
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertEquals(0, f.receiptReads.get());
        }
    }

    @Test public void resumeRetriesTheSameRequestOnlyWhenExplicitlyRequested() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.start().done(0, null, "network_unavailable"); f.flush();
            assertEquals(1, f.inputAttempts.get());
            assertNull(f.command("resumeInput", NativeVoiceJson.object("mutationId", f.mutation)));
            NativeVoiceHttp.Result retry = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(retry);
            assertEquals(2, f.inputAttempts.get()); assertEquals(f.externalRequest().toString(), f.lastRequest.get().toString());
            retry.done(200, f.receipt("queued"), null); f.flush();
            assertEquals(0, f.store.journal(f.binding).length()); assertEquals(0, f.runtime.snapshot().getJSONArray("recovery").length());
        }
    }

    @Test public void explicitAppSelectionIsSharedAndConsumedByEveryManualStart() throws Exception {
        for (boolean pinned : new boolean[] { false, true }) for (String source : new String[] { "app", "headset", "start" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", pinned, "voiceThreadId", f.target, "voiceThreadTitle", "Pinned default"));
                String other = UUID.randomUUID().toString(); f.foreground(other);
                assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", other, "threadTitle", "Chosen in app")));
                if (source.equals("app")) assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", other, "threadTitle", "Explicit other")));
                else { f.runtime.notificationAction(source, f.runtime.snapshot().getLong("connectionGeneration")); f.flush(); }
                JSONObject active = f.runtime.snapshot().getJSONObject("active");
                assertTrue(f.runtime.snapshot().isNull("nextRecordingTarget"));
                assertEquals(source, other, active.getString("recognitionThreadId"));
                assertEquals(source.equals("app") ? "Explicit other" : "Chosen in app", active.getString("recognitionThreadTitle"));
                assertNotNull("The selected target still requires server validation", f.contexts.poll(10, TimeUnit.SECONDS));
                f.onOwner(() -> f.invoke("beginCapture", new Class<?>[] { Class.forName("dev.sedes.local.NativeVoiceRuntime$Active") }, field(f.runtime, "active")));
                assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                assertNull(f.command("retargetActiveRecognition", NativeVoiceJson.object("threadId", other, "threadTitle", "Retargeted")));
                assertEquals(other, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            }
        }
    }

    @Test public void widgetHomeAndPickerSetTheSameOneShotTargetAsTheApp() throws Exception {
        for (boolean home : new boolean[] { true, false }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.holdDeliveryPreference = true;
            String other = UUID.randomUUID().toString();
            if (home) {
                f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                f.idleReplay(other, "retained-turn");
            } else f.settings(NativeVoiceJson.object("voiceThreadId", other));
            assertEquals(other, NativeVoiceRuntimeService.notificationTarget(f.runtime.snapshot()).getString("threadId"));
            String old = f.runtime.widgetFrame().token();
            AtomicReference<String> result = new AtomicReference<>("pending");
            if (home) f.runtime.widgetAction(old, NativeVoiceWidgetState.Action.HOME);
            else f.runtime.widgetSelect(old, f.target, result::set);
            f.replyToWidgetSummary(true);
            if (!home) assertNull(result.get());
            JSONObject idle = f.runtime.snapshot();
            assertEquals(f.target, idle.getJSONObject("nextRecordingTarget").getString("threadId"));
            assertEquals("Verified title", NativeVoiceRuntimeService.notificationTarget(idle).getString("threadTitle"));
            assertEquals(home ? f.target : other, idle.getJSONObject("settings").getString("voiceThreadId"));
            assertTrue(f.openThreads.isEmpty());
            f.runtime.widgetAction(old, NativeVoiceWidgetState.Action.START); f.flush();
            assertTrue("Stale Start must not use a new destination", f.runtime.snapshot().isNull("active"));
            if (home) { f.runtime.notificationAction("start"); f.flush(); }
            else assertNull(f.command("startManualListen", new JSONObject()));
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertTrue(f.runtime.snapshot().isNull("nextRecordingTarget"));
            assertNotNull(f.takeClientTarget(f.target));
        }
    }

    @Test public void widgetLookupLeavesConcurrentPickerReadsValidUntilTheDestinationChanges() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.holdDeliveryPreference = true;
            String token = f.runtime.widgetFrame().token();
            AtomicInteger refreshes = new AtomicInteger();
            Runnable observer = refreshes::incrementAndGet;
            f.runtime.observeWidgetLookup(observer);
            try {
                f.runtime.widgetAction(token, NativeVoiceWidgetState.Action.HOME);
                f.flushEvents();
                NativeVoiceHttp.Result home = f.deliveryPreferences.poll(5, TimeUnit.SECONDS);
                assertNotNull(home);
                assertEquals(1, refreshes.get());
                assertNotNull(f.runtime.widgetPicker(token));
                assertFalse(f.runtime.widgetFrame().accepts(token, NativeVoiceWidgetState.Action.PICK));
                AtomicInteger status = new AtomicInteger();
                f.runtime.widgetRequest(token, "/api/threads/" + f.target + "/summary", null,
                    (code, value, error) -> status.set(code));
                f.replyToWidgetSummary(true);
                assertEquals(200, status.get());
                home.done(404, null, null); f.flushEvents();
                assertEquals(2, refreshes.get());
                assertTrue(f.runtime.widgetFrame().accepts(token, NativeVoiceWidgetState.Action.PICK));
                f.runtime.widgetAction(token, NativeVoiceWidgetState.Action.HOME);
                f.replyToWidgetSummary(true);
                assertNull(f.runtime.widgetPicker(token));
            } finally {
                f.runtime.unobserveWidgetLookup(observer);
            }
        }
    }

    @Test public void widgetOpensOnlyTheDisplayedTargetWithoutConsumingTheNextRecordingChoice() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            String previous = f.runtime.widgetFrame().token(), selected = UUID.randomUUID().toString();
            assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", selected)));
            f.runtime.openWidgetThread(previous);
            f.flushEvents();
            assertTrue(f.openThreads.isEmpty());
            f.runtime.openWidgetThread(f.runtime.widgetFrame().token());
            f.flushEvents();
            JSONObject state = f.runtime.snapshot();
            JSONObject opened = f.openThreads.remove();
            assertEquals(selected, opened.getString("threadId"));
            for (String key : new String[] { "profileId", "serverOrigin", "identity", "connectionGeneration" })
                assertEquals(state.get(key), opened.get(key));
            assertEquals(selected, state.getJSONObject("nextRecordingTarget").getString("threadId"));
            assertTrue(state.isNull("active"));
            assertTrue(f.openThreads.isEmpty());
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void widgetStartRequiresTheCurrentSessionAndAWritableDestination() throws Exception {
        String thread = UUID.randomUUID().toString(), stale;
        JSONObject previous;
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("voiceThreadId", thread));
            stale = f.runtime.widgetFrame().token(); previous = f.runtime.snapshot();
        }
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("voiceThreadId", thread));
            JSONObject fresh = f.runtime.snapshot();
            assertEquals(previous.getLong("connectionGeneration"), fresh.getLong("connectionGeneration"));
            assertEquals(previous.getLong("idleTargetRevision"), fresh.getLong("idleTargetRevision"));
            f.runtime.widgetAction(stale, NativeVoiceWidgetState.Action.START); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());
            f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.START);
            JSONObject unavailable = Fixture.inputContext(thread);
            NativeVoiceJson.put(unavailable, "manualListenStatus", "unavailable");
            f.takeClientTarget(thread).done(200, unavailable, null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
            assertEquals("target_unavailable", f.lastError().getString("code"));
        }
    }

    @Test public void widgetChecksTheDestinationAgainBeforeTakingTheMicrophone() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.holdReadyValidation = true;
            f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.START);
            f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null);
            // A turn can finish during the cue without new user input.
            JSONObject settled = Fixture.inputContext(f.target);
            NativeVoiceJson.put(settled, "activityToken", UUID.randomUUID().toString());
            f.takeClientTarget(f.target).done(200, settled, null);
            RecognitionJob job = f.nextRecognition();
            job.ready();
            JSONObject changed = Fixture.inputContext(f.target);
            NativeVoiceJson.put(changed, "manualListenStatus", "unavailable");
            f.takeClientTarget(f.target).done(200, changed, null); f.flush();
            assertNull(field(f.runtime, "captureOwner"));
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(0, job.bytes);
            assertEquals("target_unavailable", f.lastError().getString("code"));
        }
    }

    @Test public void widgetListenPreservesSpeechOnlyWhenANewChatReplacesThePendingCapture() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.onOwner(() -> set(f.runtime, "attachedSessionId", UUID.randomUUID().toString()));
            f.settleContinuous(f.prepareContinuousWait(), "submit");
            f.settings(NativeVoiceJson.object("recognitionEndSilenceMs", 100));
            f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.LISTEN);
            NativeVoiceHttp.Result original = f.takeClientTarget(f.target);
            String next = UUID.randomUUID().toString();
            f.foregroundComposer(next, true, "queue");
            original.done(200, Fixture.inputContext(f.target), null);
            f.validateClientTarget(next); f.validateClientTarget(next);
            f.completeBriefSpeech(f.nextRecognition(), "Only these words");
            f.takeClientTarget(next).done(200, Fixture.inputContext(next), null);
            f.flushEvents();
            assertTrue(f.handoffs.isEmpty());
            assertEquals("/api/threads/" + next + "/inputs", f.lastInputPath.get());
            assertEquals("Only these words", f.lastRequest.get().getString("text"));
        }
    }

    @Test public void widgetRecoverySendPreservesTheDestinationComposer() throws Exception {
        for (boolean withIntent : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            NativeDictationStore.Recording saved = f.savedRecording(true, true, withIntent, true);
            f.foregroundComposer(f.target, true, "queue");
            assertNull(f.command("sendRecoveredRecording", recoveryArgs(saved)));
            f.flushEvents();
            assertTrue(f.handoffs.isEmpty());
            assertEquals(1, f.inputAttempts.get());
            assertEquals("Saved dictated text", f.lastRequest.get().getString("text"));
        }
    }

    @Test public void widgetHomeRejectsUnavailableAndSupersededChoicesBeforeClearingClientActions() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.holdDeliveryPreference = true; f.foreground(f.target);
            String other = UUID.randomUUID().toString();
            assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", other)));
            f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.HOME);
            f.replyToWidgetSummary(false);
            assertEquals(other, f.runtime.snapshot().getJSONObject("nextRecordingTarget").getString("threadId"));
            f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.HOME); f.flush();
            String newer = UUID.randomUUID().toString();
            assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", newer)));
            JSONObject action = f.clientSwitch(other, false);
            assertEquals("accepted", f.clientCommand(action).getString("status"));
            f.replyToWidgetSummary(true);
            assertEquals(newer, f.runtime.snapshot().getJSONObject("nextRecordingTarget").getString("threadId"));
            assertTrue(f.stagedClientActions().contains(action.getString("id")));
            assertTrue(f.openThreads.isEmpty());
        }
    }

    @Test public void widgetPickerRetargetsAnAppRecordingAndExpiresWithIt() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.holdDeliveryPreference = true;
            String other = UUID.randomUUID().toString();
            assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", other)));
            RecognitionJob job = f.completeClientTarget(other);
            f.runtime.captureStarted(job.captureId); f.flush();
            String recording = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            AtomicReference<String> result = new AtomicReference<>("pending");
            f.runtime.widgetSelect(f.runtime.widgetFrame().token(), f.target, result::set);
            f.replyToWidgetSummary(true); assertNull(result.get());
            JSONObject active = f.runtime.snapshot().getJSONObject("active");
            assertEquals(recording, active.getJSONObject("recording").getString("id"));
            assertEquals(f.target, active.getString("recognitionThreadId"));
            assertEquals("Verified title", active.getString("recognitionThreadTitle"));
            String listening = f.runtime.widgetFrame().token();
            f.runtime.openWidgetThread(listening);
            f.flushEvents();
            assertEquals(f.target, f.openThreads.remove().getString("threadId"));
            assertEquals(recording, f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id"));
            f.runtime.widgetSelect(f.runtime.widgetFrame().token(), f.target, result::set); f.flush();
            assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            f.runtime.openWidgetThread(listening);
            f.flushEvents();
            f.replyToWidgetSummary(true); assertNotNull(result.get());
            assertTrue(f.runtime.snapshot().isNull("nextRecordingTarget"));
            assertTrue(f.openThreads.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void widgetRecordingBypassesResumedComposerWhileNotificationStartStillHandsOff() throws Exception {
        for (String source : new String[] { "widget", "overlay", "record", "listen", "notification" }) try (Fixture f = new Fixture(false, false)) {
            AtomicReference<String> overlayError = new AtomicReference<>();
            JSONObject current = Fixture.inputContext(f.target);
            if (source.equals("listen")) {
                f.onOwner(() -> set(f.runtime, "attachedSessionId", UUID.randomUUID().toString()));
                f.settleContinuous(f.prepareContinuousWait(), "submit");
                assertEquals("waiting_for_update", f.runtime.snapshot().getString("phase"));
                NativeVoiceJson.put(current, "userInputRevision", 1);
                f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.LISTEN);
            } else {
                f.readyClientVoice("speak");
                if (source.equals("record")) {
                    f.replay(false, f.target, "historical-turn", "Answer"); f.nextSpoken("Answer"); f.flush();
                    f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.RECORD);
                } else if (source.equals("widget")) f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.START);
                else if (source.equals("overlay")) f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.START,
                    new NativeVoiceControls.Feedback(overlayError::set));
                else f.runtime.notificationAction("start");
            }
            f.takeClientTarget(f.target).done(200, current, null);
            if (!source.equals("notification")) f.takeClientTarget(f.target).done(200, current, null);
            f.synthetic = f.nextRecognition();
            f.runtime.captureStarted(f.synthetic.captureId); f.flush();
            f.foregroundComposer(f.target, true, "queue");
            f.result(f.synthetic.captureId, true, "Speech only");
            if (source.equals("listen")) f.takeClientTarget(f.target).done(200, current, null);
            f.flushEvents();
            assertNull(overlayError.get());
            if (source.equals("notification")) {
                assertEquals("Speech only", f.handoffs.remove().getString("text"));
                assertEquals(0, f.inputAttempts.get());
            } else {
                assertTrue("The composer must never receive a widget recording", f.handoffs.isEmpty());
                assertEquals(1, f.inputAttempts.get());
                assertEquals("/api/threads/" + f.target + "/inputs", f.lastInputPath.get());
                assertEquals("Speech only", f.lastRequest.get().getString("text"));
            }
        }
    }

    private static <T> T onOverlayMain(Callable<T> check) throws Exception {
        FutureTask<T> task = new FutureTask<>(check);
        InstrumentationRegistry.getInstrumentation().runOnMainSync(task);
        return task.get(10, TimeUnit.SECONDS);
    }

    private static void tapOverlayHandle(NativeVoiceOverlay overlay) throws Exception {
        SystemClock.sleep(550); // Clear the 500 ms guard after a move or resize.
        assertTrue(onOverlayMain(() -> {
            View handle = overlay.view().handle();
            assertTrue(handle.isShown());
            return handle.performClick();
        }));
    }

    private static void chooseOverlayOption(NativeVoiceOverlay overlay, String option) throws Exception {
        SystemClock.sleep(550);
        assertTrue(onOverlayMain(() -> {
            NativeVoiceModeMenu menu = overlay.menu();
            assertNotNull("Expected the mode menu for " + option, menu);
            View row = menu.option(option);
            assertTrue(row.isShown());
            return row.performClick();
        }));
    }

    @Test public void overlayTargetsOnlyTheStillVisibleThread() throws Exception {
        for (boolean listening : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            String pinned = UUID.randomUUID().toString();
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("voiceThreadId", pinned));
            f.foreground(f.target);
            if (listening) {
                assertNull(f.command("startManualListen", new JSONObject()));
                RecognitionJob job = f.completeClientTarget(pinned);
                f.runtime.captureStarted(job.captureId); f.flush();
            }
            f.holdDeliveryPreference = true;
            NativeVoiceWidgetState.Action target = NativeVoiceWidgetState.Action.TARGET;
            Feedback callbacks = new Feedback(error -> {});
            NativeVoiceWidgetState.Frame original = f.runtime.widgetFrame();
            JSONObject shown = f.runtime.snapshot();
            assertEquals(pinned, original.scope().target());
            assertEquals(target, NativeVoiceOverlayState.from(original, shown).targetAction());
            f.runtime.overlayAction(original, shown, target, callbacks);
            f.replyToWidgetSummary(false);
            assertEquals(pinned, f.runtime.widgetFrame().scope().target());

            // Even during capture, when the recording ID stays the same, navigation invalidates the lookup.
            f.runtime.overlayAction(original, shown, target, callbacks); f.flush();
            assertEquals(1, f.deliveryPreferences.size());
            f.foreground(UUID.randomUUID().toString());
            f.replyToWidgetSummary(true);
            assertEquals(pinned, f.runtime.widgetFrame().scope().target());
            assertTrue(f.runtime.snapshot().isNull("nextRecordingTarget"));

            f.foreground(f.target);
            f.runtime.overlayAction(f.runtime.widgetFrame(), f.runtime.snapshot(), target, callbacks);
            f.replyToWidgetSummary(true);
            JSONObject applied = f.runtime.snapshot();
            assertNull(NativeVoiceOverlayState.from(f.runtime.widgetFrame(), applied).targetAction());
            assertEquals(pinned, applied.getJSONObject("settings").getString("voiceThreadId"));
            if (listening) {
                JSONObject active = applied.getJSONObject("active");
                assertEquals(original.scope().recording(), active.getJSONObject("recording").getString("id"));
                assertEquals(f.target, active.getString("recognitionThreadId"));
                assertEquals("Verified title", active.getString("recognitionThreadTitle"));
                assertTrue(applied.isNull("nextRecordingTarget"));
            } else {
                assertEquals(f.target, applied.getJSONObject("nextRecordingTarget").getString("threadId"));
                assertEquals("Verified title", applied.getJSONObject("nextRecordingTarget").getString("threadTitle"));
            }
            assertTrue(f.openThreads.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void overlayReleasesOnlyTheShownRetainedTarget() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            String viewed = UUID.randomUUID().toString();
            f.foreground(viewed); f.idleReplay(f.target, "first-turn");
            NativeVoiceWidgetState.Frame first = f.runtime.widgetFrame();
            JSONObject shown = f.runtime.snapshot();
            f.idleReplay(f.target, "second-turn");
            assertTrue(retainedRevision(f.runtime.snapshot()) > retainedRevision(shown));
            NativeVoiceWidgetState.Action release = NativeVoiceWidgetState.Action.RELEASE_TARGET;
            assertEquals(release, NativeVoiceOverlayState.from(first, shown).targetAction());
            Feedback callbacks = new Feedback(error -> {});
            f.runtime.overlayAction(first, shown, release, callbacks); f.flushEvents();
            assertEquals(f.target, f.runtime.widgetFrame().scope().target());
            f.runtime.overlayAction(f.runtime.widgetFrame(), f.runtime.snapshot(), release, callbacks); f.flushEvents();
            assertEquals(viewed, f.runtime.widgetFrame().scope().target());
            assertTrue(f.runtime.snapshot().isNull("nextRecordingTarget"));
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.inputAttempts.get());
        }
    }

    private static NativeRealtimeMedia activeOverlayCall(Fixture f) throws Exception {
        return activeOverlayCall(f, null);
    }

    private static NativeRealtimeMedia activeOverlayCall(Fixture f, NativeRealtimeCamera camera) throws Exception {
        // Real coordinator, no microphone or provider. Only the opt-in local peer test lends a camera.
        NativeRealtimeVoice realtime = (NativeRealtimeVoice) field(f.runtime, "realtime");
        NativeRealtimeAudio audio = new NativeRealtimeAudio(0, 100, false);
        realtime.prepare(f.runtime.snapshot().getLong("connectionGeneration"), f.request.getJSONObject("origin").getString("clientId"),
            NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "thread"), f.runtime.snapshot().getJSONObject("settings")),
            audio, camera == null ? NativeRealtimeVoice.CameraMode.OFF : NativeRealtimeVoice.CameraMode.VISIBLE_ONLY);
        Object call = field(realtime, "session");
        NativeRealtimeMedia media = new NativeRealtimeMedia(f.context, audio, camera != null, null);
        set(call, "media", media);
        set(call, "phase", "active");
        set(call, "timing", new NativeRealtimeVoice.CallTime(0, 0, 0, SystemClock.elapsedRealtime()));
        set(call, "leaseDeadline", SystemClock.elapsedRealtime() + 60_000L);
        if (camera != null) {
            f.owner.removeCallbacks((Runnable) field(call, "setupTimeout"));
            set(media, "camera", camera);
            set(call, "mediaConnected", true);
            set(call, "standby", true);
            NativeRealtimeCameraControl control = (NativeRealtimeCameraControl) field(call, "camera");
            control.heartbeat(new NativeRealtimeCameraControl.Readiness(false, 0), SystemClock.elapsedRealtime() + 60_000);
            f.cameraHeartbeat = NativeVoiceJson.object("leaseMilliseconds", 15_000, "standby", true,
                "camera", NativeVoiceJson.object("ready", false, "pauseRevision", 0));
        }
        f.invoke("publish", new Class<?>[0]);
        return media;
    }

    @Test public void overlayFollowsAudioModeChangesUntilOff() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        for (boolean midCall : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
            AtomicReference<String> switchResult = new AtomicReference<>("pending");
            f.readyClientVoice("speak");
            f.runtime.nativeVisibility(true);
            CountDownLatch start = new CountDownLatch(1), release = new CountDownLatch(1);
            f.runtime.setTestSessionStarter(intent -> start.countDown());
            NativeVoiceOverlay overlay = onOverlayMain(() -> new NativeVoiceOverlay(app, f.runtime));
            try {
                String speech = f.runtime.overlaySession();
                assertTrue(onOverlayMain(() -> overlay.show(speech)));
                NativeVoiceOverlayView bar = onOverlayMain(overlay::view);
                f.settings(NativeVoiceJson.object("audioMode", "realtime"));
                f.flushEvents();
                assertSame(bar, onOverlayMain(overlay::view));
                assertFalse(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_target).isShown()));
                assertFalse(onOverlayMain(() -> overlay.show(speech)));
                if (midCall) {
                    // Hold call teardown to verify the speech mode is not saved or started early.
                    f.onOwner(() -> {
                        NativeRealtimeMedia media = activeOverlayCall(f);
                        ((java.util.concurrent.Executor) field(media, "worker")).execute(() -> {
                            try { release.await(10, TimeUnit.SECONDS); }
                            catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
                        });
                    });
                    f.runtime.command("updateSettings", NativeVoiceJson.object("expectedRevision",
                        f.runtime.snapshot().getLong("settingsRevision"), "patch", NativeVoiceJson.object("audioMode", "input")),
                        true, new NativeVoiceRuntime.Reply() {
                            public void done(JSONObject state) { switchResult.set(null); }
                            public void failed(String code, String message) { switchResult.set(code); }
                        });
                    f.flushEvents();
                    assertEquals("ending", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
                    assertEquals("realtime", f.store.settings(f.binding).mode());
                    assertEquals(1, start.getCount());
                } else {
                    // A catalog refresh publishes this snapshot before requestSessionStart.
                    f.onOwner(() -> {
                        NativeVoiceSettings settings = (NativeVoiceSettings) field(f.runtime, "settings");
                        set(f.runtime, "settings", settings.patch(settings.revision, NativeVoiceJson.object("audioMode", "input")));
                        set(f.runtime, "catalogStatus", "loading");
                        f.invoke("publish", new Class<?>[0]);
                    });
                }
                f.flushEvents();
                assertEquals("off", f.runtime.snapshot().getString("phase"));
                assertSame(bar, onOverlayMain(overlay::view));
                if (midCall) release.countDown();
                else f.onOwner(() -> f.invoke("requestSessionStart", new Class<?>[0]));
                assertTrue(start.await(10, TimeUnit.SECONDS));
                f.flushEvents();
                assertEquals("starting", f.runtime.snapshot().getString("phase"));
                assertSame(bar, onOverlayMain(overlay::view));
                NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
                f.runtime.attached(service, f.runtime.snapshot().getLong("connectionGeneration"),
                    (String) field(f.runtime, "sessionStartId"));
                f.onOwner(() -> { f.invoke("closeEvents", new Class<?>[0]); set(f.runtime, "service", null); });
                f.flushEvents();
                if (midCall) assertNull(switchResult.get());
                assertEquals("input", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
                assertSame(bar, onOverlayMain(overlay::view));
                assertTrue(f.runtime.floatingVisible());
                f.settings(NativeVoiceJson.object("audioMode", "off")); f.flushEvents();
                assertSame(bar, onOverlayMain(overlay::view));
                assertTrue(onOverlayMain(() -> bar.isAttachedToWindow() && bar.handle().isShown()));
                assertFalse(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_primary).isShown()));
                assertNull(onOverlayMain(overlay::menu));
                assertFalse((boolean) field(f.runtime, "sessionStarted"));
                if (midCall) assertTrue(onOverlayMain(() -> bar.handle().performLongClick()));
                else assertNull(f.command("disconnect", new JSONObject()));
                f.flushEvents();
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                assertNull(onOverlayMain(overlay::view)); assertFalse(onOverlayMain(bar::isAttachedToWindow));
                assertFalse(f.runtime.floatingVisible());
            } finally {
                release.countDown();
                InstrumentationRegistry.getInstrumentation().runOnMainSync(overlay::close);
            }
        }
    }

    @Test public void overlayAlwaysRestoresTheMovedIconOnlyWhileEnabled() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            f.runtime.nativeVisibility(true);
            FloatingVoicePlugin.Options always = new FloatingVoicePlugin.Options(false, false, true, true, true);
            f.runtime.configureFloating(always);
            f.flushEvents();
            String session = f.runtime.overlaySession();
            try {
                assertTrue(onOverlayMain(() -> f.runtime.showOverlay(session)));
                NativeVoiceOverlay overlay = (NativeVoiceOverlay) field(f.runtime, "overlay");
                assertTrue(f.runtime.floatingEnabled());
                assertFalse(f.runtime.floatingVisible());
                assertNull(onOverlayMain(overlay::view));
                f.runtime.nativeVisibility(false); f.flushEvents();
                assertTrue(f.runtime.floatingVisible());
                android.graphics.Point position = onOverlayMain(() -> {
                    NativeVoiceOverlayView bar = overlay.view();
                    assertFalse(bar.findViewById(R.id.voice_overlay_primary).isShown());
                    WindowManager.LayoutParams window = (WindowManager.LayoutParams) bar.getLayoutParams();
                    int x = window.x, y = window.y;
                    long down = SystemClock.uptimeMillis();
                    for (int action : new int[]{MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP}) {
                        float delta = action == MotionEvent.ACTION_DOWN ? 0 : bar.getResources().getDisplayMetrics().density * 64;
                        MotionEvent event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, 20 - delta, 20 + delta, 0);
                        try { bar.handle().dispatchTouchEvent(event); } finally { event.recycle(); }
                    }
                    assertTrue(window.x < x && window.y > y);
                    return new android.graphics.Point(window.x, window.y);
                });
                f.runtime.nativeVisibility(true); f.flushEvents();
                assertNull(onOverlayMain(overlay::view));
                assertTrue(f.runtime.floatingEnabled());
                f.runtime.nativeVisibility(false); f.flushEvents();
                assertEquals(position, onOverlayMain(() -> {
                    WindowManager.LayoutParams window = (WindowManager.LayoutParams) overlay.view().getLayoutParams();
                    return new android.graphics.Point(window.x, window.y);
                }));
                assertTrue("Automatic restoration cannot trigger tap-to-record", f.contexts.isEmpty());
                f.runtime.nativeVisibility(true); f.flushEvents();
                f.runtime.configureFloating(new FloatingVoicePlugin.Options(false, false, true, true, false));
                f.flushEvents();
                assertTrue(f.runtime.floatingVisible());
                f.runtime.configureFloating(always); f.flushEvents();
                assertFalse(f.runtime.floatingVisible());
                InstrumentationRegistry.getInstrumentation().runOnMainSync(f.runtime::dismissOverlay);
                f.runtime.nativeVisibility(false); f.flushEvents();
                assertFalse(f.runtime.floatingEnabled());
                assertNull(onOverlayMain(overlay::view));
                assertEquals(session, f.runtime.overlaySession());
            } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(f.runtime::dismissOverlay); }
        }
    }

    @Test public void overlayCollapsedTapOnlyStartsOptedInSpeech() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            f.runtime.nativeVisibility(false); f.flushEvents();
            NativeVoiceOverlay overlay = onOverlayMain(() -> new NativeVoiceOverlay(app, f.runtime));
            try {
                assertTrue(onOverlayMain(() -> overlay.show(f.runtime.overlaySession())));
                NativeVoiceOverlayView bar = onOverlayMain(overlay::view);
                tapOverlayHandle(overlay);
                assertTrue(onOverlayMain(() -> {
                    // A compact landscape layout may put a row under the handle's previous position.
                    NativeVoiceModeMenu menu = overlay.menu();
                    set(overlay, "movedAt", SystemClock.elapsedRealtime());
                    menu.option("off").performClick();
                    menu.option("collapse").performClick();
                    menu.option("remove").performClick();
                    return overlay.menu() == menu;
                }));
                chooseOverlayOption(overlay, "collapse");
                assertFalse(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_primary).isShown()));
                tapOverlayHandle(overlay);
                f.flushEvents();
                assertTrue(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_primary).isShown()));
                assertNull(onOverlayMain(overlay::menu));
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());

                f.runtime.configureFloating(new FloatingVoicePlugin.Options(false, false, true, true, false));
                tapOverlayHandle(overlay);
                chooseOverlayOption(overlay, "speak"); f.flushEvents();
                assertEquals("speak", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
                assertTrue("Selecting a mode must not start recording", f.runtime.snapshot().isNull("active"));
                assertTrue(f.contexts.isEmpty());
                tapOverlayHandle(overlay);
                chooseOverlayOption(overlay, "collapse");
                tapOverlayHandle(overlay);
                String capture = f.acceptOverlayRecording();
                assertEquals("listening", f.runtime.snapshot().getString("phase"));
                assertTrue(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_primary).isShown()));
                tapOverlayHandle(overlay);
                chooseOverlayOption(overlay, "input"); f.flushEvents();
                assertNull(onOverlayMain(overlay::menu));
                assertEquals("input", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
                assertEquals(capture, field(field(f.runtime, "active"), "captureId"));

                // A matching foreground composer must stay untouched even after the overlay loses focus.
                tapOverlayHandle(overlay);
                chooseOverlayOption(overlay, "collapse");
                f.foregroundComposer(f.target, true, "queue");
                f.result(capture, true, "Floating speech"); f.flushEvents();
                assertTrue(f.handoffs.isEmpty()); assertEquals(1, f.inputAttempts.get());
                assertEquals("/api/threads/" + f.target + "/inputs", f.lastInputPath.get());
                assertEquals("Floating speech", f.lastRequest.get().getString("text"));
            } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(overlay::close); }
        }
    }

    @Test public void overlayMenuRemovalLeavesRecordingAndRealtimeCallRunning() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        for (boolean call : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            f.runtime.nativeVisibility(false);
            if (call) f.settings(NativeVoiceJson.object("audioMode", "realtime"));
            f.flushEvents();
            String session = f.runtime.overlaySession(); assertNotNull(session);
            NativeVoiceOverlay overlay = onOverlayMain(() -> new NativeVoiceOverlay(app, f.runtime));
            try {
                assertTrue(onOverlayMain(() -> overlay.show(session)));
                f.flushEvents();
                String capture = call ? null : f.startOverlayRecording(new Feedback(error -> fail(error)));
                if (call) f.onOwner(() -> activeOverlayCall(f));
                f.flushEvents();
                long generation = f.runtime.snapshot().getJSONObject("realtime").getLong("generation");
                tapOverlayHandle(overlay);
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                NativeVoiceModeMenu menu = onOverlayMain(overlay::menu);
                assertNotNull(menu);
                assertTrue(onOverlayMain(() -> {
                    WindowManager.LayoutParams popup = (WindowManager.LayoutParams) menu.getRootView().getLayoutParams();
                    assertEquals(0, popup.flags & WindowManager.LayoutParams.FLAG_SECURE);
                    android.widget.Button remove = (android.widget.Button) menu.option("remove");
                    assertEquals(app.getString(R.string.voice_overlay_bar_remove), remove.getText().toString());
                    assertTrue(remove.getHeight() >= app.getResources().getDimensionPixelSize(R.dimen.voice_widget_touch_target));
                    return remove.isFocusable() && remove.getTop() >= menu.option("collapse").getBottom();
                }));
                chooseOverlayOption(overlay, "remove"); f.flushEvents();
                assertNull(onOverlayMain(overlay::menu)); assertNull(onOverlayMain(overlay::view));
                assertFalse(f.runtime.floatingVisible());
                assertEquals(session, f.runtime.overlaySession());
                if (call) {
                    JSONObject live = f.runtime.snapshot().getJSONObject("realtime");
                    assertEquals("active", live.getString("phase"));
                    assertEquals(generation, live.getLong("generation"));
                } else {
                    assertEquals(capture, field(field(f.runtime, "active"), "captureId"));
                    assertEquals("listening", f.runtime.snapshot().getString("phase"));
                    assertEquals(0, f.inputAttempts.get());
                }
            } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(overlay::close); }
        }
    }

    @Test public void widgetModesRejectStaleChoicesAndEndCallsAndOrdinaryRecordings() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            f.runtime.nativeVisibility(false);
            f.flushEvents();
            String original = f.runtime.widgetFrame().menu().key();
            AtomicReference<String> result = new AtomicReference<>();
            f.runtime.widgetMode(original, "speak", () -> true, null, result::set);
            f.flushEvents();
            assertNull(result.get());
            assertEquals("speak", f.store.settings(f.binding).mode());
            f.runtime.widgetMode(original, "off", () -> true, null, result::set);
            f.flushEvents();
            assertNotNull(result.get());
            assertEquals("speak", f.store.settings(f.binding).mode());
            result.set(null);
            f.runtime.widgetMode(f.runtime.widgetFrame().menu().key(), "realtime", () -> true, null, result::set);
            f.flushEvents();
            assertEquals("realtime", f.store.settings(f.binding).mode());
            assertEquals("idle", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
            String idle = f.runtime.widgetFrame().menu().key();
            f.onOwner(() -> activeOverlayCall(f));
            assertFalse(f.runtime.widgetFrame().ownsMenu(idle));
            f.runtime.widgetMode(f.runtime.widgetFrame().menu().key(), "off", () -> true, null, result::set);
            f.flushEvents();
            assertNull(result.get());
            assertEquals("off", f.store.settings(f.binding).mode());
            assertNotEquals("active", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
            assertFalse(f.runtime.mainActivityVisible());
            assertFalse(f.runtime.floatingEnabled());
        }
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.START);
            f.flushEvents();
            assertNotNull(f.runtime.snapshot().getJSONObject("active"));
            AtomicReference<String> result = new AtomicReference<>("pending");
            f.runtime.widgetMode(f.runtime.widgetFrame().menu().key(), "off", () -> true, null, result::set);
            f.flushEvents();
            assertNull(result.get());
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals("off", f.store.settings(f.binding).mode());
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void modeSwitchSavesHeldAndExplicitlySentAudioAndCancelsOrdinaryCapture() throws Exception {
        for (String mode : List.of("off", "realtime")) for (String kind : List.of("ordinary", "held", "send")) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(false, kind.equals("held"));
                f.onOwner(() -> {
                    Object item = field(f.runtime, "active");
                    assertTrue(((NativeVoiceRecording) field(item, "recording")).accept(captureFrame(1000)));
                    set(f.runtime, "phase", "listening");
                    set(f.runtime, "captureOwner", item);
                    f.invoke("publish", new Class<?>[0]);
                });
                String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                if (kind.equals("send")) {
                    assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
                    f.runtime.captureEnded(capture);
                    f.flush();
                }
                f.settings(NativeVoiceJson.object("audioMode", mode));
                f.runtime.captureEnded(capture);
                f.flushEvents();
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(mode, f.store.settings(f.binding).mode());
                assertEquals(kind, kind.equals("ordinary"), f.runtime.snapshot().isNull("recordingRecovery"));
                assertEquals(0, f.inputAttempts.get());
                assertTrue(f.handoffs.isEmpty());
                assertTrue(f.cues.isEmpty());
            }
        }
    }

    @Test public void modeSwitchToSpeakKeepsAnExplicitSendFromAutoListen() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String capture = f.automaticRecognizing(false);
            f.onOwner(() -> {
                Object item = field(f.runtime, "active");
                assertTrue((boolean) field(item, "automatic"));
                assertTrue(((NativeVoiceRecording) field(item, "recording")).accept(captureFrame(1000)));
                set(f.runtime, "phase", "listening");
                set(f.runtime, "captureOwner", item);
                f.invoke("publish", new Class<?>[0]);
            });
            String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
            f.runtime.captureEnded(capture);
            f.synthetic.ready();
            awaitCommit(f, f.synthetic);
            assertEquals("recognizing", f.runtime.snapshot().getString("phase"));
            f.settings(NativeVoiceJson.object("audioMode", "speak"));
            assertEquals(id, f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id"));
            // captureEnded has already released captureId. Complete the outstanding transcription.
            f.synthetic.complete("Keep my message");
            f.flushEvents();
            assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
            assertEquals(1, f.inputAttempts.get());
            assertEquals("Keep my message", f.lastRequest.get().getString("text"));
        }
    }

    @Test public void modeSwitchPreservesTheSameSendThroughRegistrationAndCsrfRetries() throws Exception {
        for (String mode : List.of("off", "realtime")) for (String failure : List.of("waiting", "registration", "csrf")) try (Fixture f = new Fixture(false, false)) {
            f.result(f.recognizing(false), true, "One message");
            NativeVoiceHttp.Result input = f.inputs.poll(10, TimeUnit.SECONDS);
            assertNotNull(input);
            JSONObject original = f.lastRequest.get();
            boolean csrf = failure.equals("csrf");
            if (!failure.equals("waiting")) f.settings(NativeVoiceJson.object("audioMode", mode));
            input.done(csrf ? 403 : 409, csrf ? csrfError() :
                NativeVoiceJson.object("error", NativeVoiceJson.object("code", "client_registration_required")), null);
            NativeVoiceHttp.Result session = f.sessions.poll(10, TimeUnit.SECONDS);
            assertNotNull(failure, session);
            if (failure.equals("waiting")) f.settings(NativeVoiceJson.object("audioMode", mode));
            String id = original.getString("mutationId");
            assertFalse(f.store.entry(f.binding, id).optBoolean("cancelled"));
            f.refreshed(session);
            NativeVoiceHttp.Result retry = f.inputs.poll(10, TimeUnit.SECONDS);
            assertNotNull(failure, retry);
            assertEquals(original.toString(), f.lastRequest.get().toString());
            retry.done(200, f.receipt("queued").put("mutationId", id), null);
            f.flushEvents();
            assertNull(f.store.entry(f.binding, id));
            assertEquals(2, f.inputAttempts.get());
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(mode, f.store.settings(f.binding).mode());
        }
    }

    @Test public void modeSwitchKeepsHandsFreeAcrossSpeechModesButEndsItOnRealtime() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.beginBackgroundHandsFree(false);
            JSONObject original = f.runtime.snapshot().getJSONObject("active");
            for (String mode : List.of("input", "speak")) {
                AtomicReference<String> result = new AtomicReference<>("pending");
                f.runtime.widgetMode(f.runtime.widgetFrame().menu().key(), mode, () -> true, null, result::set);
                f.flushEvents();
                assertNull(result.get());
                assertEquals(mode, f.store.settings(f.binding).mode());
                JSONObject current = f.runtime.snapshot().getJSONObject("active");
                assertEquals(original.getString("id"), current.getString("id"));
                assertTrue(current.getBoolean("continuous"));
            }
            f.settings(NativeVoiceJson.object("audioMode", "realtime"));
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void modeSwitchDuringSubmissionAcceptsOneReceiptWithoutReopeningTheMic() throws Exception {
        for (String mode : List.of("off", "realtime")) try (Fixture f = new Fixture(false, false)) {
            f.result(f.recognizing(false), true, "A single submission");
            NativeVoiceHttp.Result input = f.inputs.poll(10, TimeUnit.SECONDS);
            assertNotNull(input);
            JSONObject receipt = f.submissionReceipt("queue", "accepted");
            receipt.put("mutationId", f.lastRequest.get().getString("mutationId"));
            assertNotNull(f.store.entry(f.binding, receipt.getString("mutationId")));
            f.settings(NativeVoiceJson.object("audioMode", mode));
            assertFalse(f.store.entry(f.binding, receipt.getString("mutationId")).optBoolean("cancelled"));
            input.done(200, receipt, null);
            f.flushEvents();
            assertEquals(1, f.inputAttempts.get());
            assertNull(f.store.entry(f.binding, receipt.getString("mutationId")));
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(mode, f.store.settings(f.binding).mode());
        }
    }

    @Test public void widgetModeWaitsForCallShutdownBeforeStartingSpeechOrKeepsTheCallIfSetupFails() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.runtime.nativeVisibility(false);
            f.settings(NativeVoiceJson.object("audioMode", "realtime"));
            f.onOwner(() -> { activeOverlayCall(f); set(f.runtime, "speechCredential", null); });
            BlockingQueue<android.content.Intent> starts = new LinkedBlockingQueue<>();
            f.runtime.setTestSessionStarter(starts::add);
            AtomicReference<String> result = new AtomicReference<>("pending");
            String key = f.runtime.widgetFrame().menu().key();
            f.runtime.widgetMode(key, "input", () -> true, null, result::set);
            f.flushEvents();
            assertEquals(NativeVoiceRuntime.message("speech_configuration_required"), result.get());
            assertTrue(starts.isEmpty());
            assertEquals("active", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
            f.onOwner(() -> set(f.runtime, "speechCredential", "fixture-speech-token"));
            f.runtime.widgetMode(key, "input", () -> true, null, result::set);
            android.content.Intent launch = starts.poll(10, TimeUnit.SECONDS);
            assertNotNull(launch);
            assertEquals("idle", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
            assertEquals("realtime", f.store.settings(f.binding).mode());
            NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
            try {
                f.runtime.attached(service, launch.getLongExtra("voiceGeneration", -1), launch.getStringExtra("voiceStartId"));
                f.onOwner(() -> f.invoke("closeEvents", new Class<?>[0]));
                f.flushEvents();
                assertNull(result.get());
                assertEquals("input", f.store.settings(f.binding).mode());
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertFalse(f.runtime.mainActivityVisible());
                assertFalse(f.runtime.floatingEnabled());
            } finally { f.runtime.detached(service); f.flushEvents(); }
        }
    }

    @Test public void widgetModeDialogChecksTheShownModeAndBackRevokesServiceStartup() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        if (android.os.Build.VERSION.SDK_INT >= 33) NativeVoiceAudioTest.grant(app, android.Manifest.permission.POST_NOTIFICATIONS);
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.runtime.nativeVisibility(false);
            f.settings(NativeVoiceJson.object("audioMode", "off"));
            f.flushEvents();
            BlockingQueue<android.content.Intent> starts = new LinkedBlockingQueue<>();
            f.runtime.setTestSessionStarter(starts::add);
            Field instance = NativeVoiceRuntime.class.getDeclaredField("instance");
            instance.setAccessible(true);
            NativeVoiceRuntime previous = NativeVoiceRuntime.current();
            String key = f.runtime.widgetFrame().menu().key();
            android.content.Intent open = new android.content.Intent(app, NativeVoiceWidgetModeActivity.class)
                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK).setData(Uri.parse("sedes-voice://widget/MODES/" + key));
            synchronized (NativeVoiceRuntime.class) { instance.set(null, f.runtime); }
            try (var scenario = androidx.test.core.app.ActivityScenario.<NativeVoiceWidgetModeActivity>launch(open)) {
                AtomicReference<NativeVoiceWidgetModeActivity> dialog = new AtomicReference<>();
                scenario.onActivity(dialog::set);
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                onOverlayMain(() -> {
                    NativeVoiceWidgetModeActivity activity = dialog.get();
                    NativeVoiceModeMenu menu = (NativeVoiceModeMenu) field(activity, "menu");
                    assertTrue(((android.widget.CheckedTextView) menu.option("off")).isChecked());
                    for (String mode : List.of("off", "input", "speak", "realtime")) assertTrue(menu.option(mode).isShown());
                    assertFalse(menu.option("collapse").isShown());
                    assertFalse(menu.option("remove").isShown());
                    assertTrue(activity.hasWindowFocus());
                    set(activity, "acceptAfter", Long.MAX_VALUE);
                    menu.option("speak").performClick();
                    assertNull(field(activity, "choice"));
                    set(activity, "acceptAfter", 0L);
                    menu.option("input").performClick();
                    return null;
                });
                android.content.Intent start = starts.poll(10, TimeUnit.SECONDS);
                assertNotNull(start);
                long generation = start.getLongExtra("voiceGeneration", -1);
                String id = start.getStringExtra("voiceStartId");
                assertTrue(f.runtime.acceptsSessionStart(generation, id));
                onOverlayMain(() -> { dialog.get().getOnBackPressedDispatcher().onBackPressed(); return null; });
                assertFalse(f.runtime.acceptsSessionStart(generation, id));
                f.runtime.deferSessionStart(generation, id);
                f.flushEvents();
                assertEquals("off", f.store.settings(f.binding).mode());
                assertFalse(f.runtime.mainActivityVisible());
                assertFalse(f.runtime.floatingEnabled());
            } finally {
                synchronized (NativeVoiceRuntime.class) { instance.set(null, previous); }
                NativeVoiceWidgetProvider.refresh(app);
            }
        }
    }

    @Test public void widgetModeChoosingOffAgainCancelsPendingSpeechStartup() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.runtime.nativeVisibility(false);
            BlockingQueue<android.content.Intent> starts = new LinkedBlockingQueue<>();
            f.runtime.setTestSessionStarter(starts::add);
            f.settings(NativeVoiceJson.object("audioMode", "off"));
            String key = f.runtime.widgetFrame().menu().key();
            AtomicReference<String> first = new AtomicReference<>("pending"), second = new AtomicReference<>("pending");
            f.runtime.widgetMode(key, "speak", () -> true, null, first::set);
            android.content.Intent start = starts.poll(10, TimeUnit.SECONDS);
            assertNotNull(start);
            f.runtime.widgetMode(key, "off", () -> true, null, second::set);
            f.flushEvents();
            assertNull(first.get()); assertNull(second.get());
            assertFalse(f.runtime.acceptsSessionStart(start.getLongExtra("voiceGeneration", -1), start.getStringExtra("voiceStartId")));
            assertEquals("off", f.runtime.snapshot().getString("phase"));
            assertEquals("off", f.store.settings(f.binding).mode());
            assertTrue(starts.isEmpty());
        }
    }

    @Test public void widgetModeStartRequiresTheMenuUntilAttachmentAndNeverEnablesTheOverlay() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.runtime.nativeVisibility(false);
            BlockingQueue<android.content.Intent> starts = new LinkedBlockingQueue<>();
            f.runtime.setTestSessionStarter(starts::add);
            f.settings(NativeVoiceJson.object("audioMode", "off"));
            f.flushEvents();
            for (String outcome : List.of("cancel", "failure", "attach")) {
                String key = f.runtime.widgetFrame().menu().key();
                CountDownLatch prompt = new CountDownLatch(1);
                AtomicReference<String> result = new AtomicReference<>("pending");
                java.util.concurrent.atomic.AtomicBoolean visible = new java.util.concurrent.atomic.AtomicBoolean(true);
                f.runtime.widgetMode(key, "input", visible::get, prompt::countDown, result::set);
                assertTrue(prompt.await(10, TimeUnit.SECONDS));
                assertTrue(starts.isEmpty());
                f.runtime.widgetMode(key, "input", visible::get, null, result::set);
                android.content.Intent start = starts.poll(10, TimeUnit.SECONDS);
                assertNotNull(start);
                long generation = start.getLongExtra("voiceGeneration", -1);
                String id = start.getStringExtra("voiceStartId");
                assertTrue(f.runtime.acceptsSessionStart(generation, id));
                f.flushEvents();
                assertEquals("off", f.store.settings(f.binding).mode());
                assertTrue(starts.isEmpty());
                assertEquals("pending", result.get());
                if ("cancel".equals(outcome)) {
                    visible.set(false);
                    assertFalse(f.runtime.acceptsSessionStart(generation, id));
                    f.runtime.deferSessionStart(generation, id);
                } else if ("failure".equals(outcome)) {
                    f.runtime.startFailed(generation, id);
                } else {
                    NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
                    try {
                        f.runtime.attached(service, generation, id);
                        f.onOwner(() -> f.invoke("closeEvents", new Class<?>[0]));
                        f.flushEvents();
                        assertNull(result.get());
                        assertEquals("input", f.store.settings(f.binding).mode());
                        assertFalse(f.runtime.mainActivityVisible());
                        assertFalse(f.runtime.floatingEnabled());
                        assertTrue(f.runtime.snapshot().isNull("active"));
                        assertTrue(f.contexts.isEmpty());
                    } finally { f.runtime.detached(service); f.flushEvents(); }
                    break;
                }
                f.flushEvents();
                assertNotEquals("pending", result.get());
                assertNotNull(result.get());
                assertEquals("off", f.store.settings(f.binding).mode());
                assertFalse(f.runtime.acceptsSessionStart(generation, id));
            }
        }
    }

    @Test public void overlayModeMenuStartsInputFromOffWithoutResumingChat() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        if (android.os.Build.VERSION.SDK_INT >= 33) NativeVoiceAudioTest.grant(app, android.Manifest.permission.POST_NOTIFICATIONS);
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.runtime.nativeVisibility(false);
            f.runtime.configureFloating(new FloatingVoicePlugin.Options(false, false, true, true, false));
            BlockingQueue<android.content.Intent> starts = new LinkedBlockingQueue<>();
            f.runtime.setTestSessionStarter(starts::add);
            NativeVoiceOverlay overlay = onOverlayMain(() -> new NativeVoiceOverlay(app, f.runtime));
            try {
                assertTrue(onOverlayMain(() -> overlay.show(f.runtime.overlaySession())));
                NativeVoiceOverlayView bar = onOverlayMain(overlay::view);
                assertNull(onOverlayMain(overlay::menu));
                tapOverlayHandle(overlay);
                chooseOverlayOption(overlay, "off"); f.flushEvents();
                assertEquals("off", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
                assertSame(bar, onOverlayMain(overlay::view)); assertNull(onOverlayMain(overlay::menu));
                assertTrue(onOverlayMain(() -> bar.handle().isShown()));
                assertFalse(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_primary).isShown()));
                tapOverlayHandle(overlay);
                assertNotNull("One tap on the Off icon must open the menu", onOverlayMain(overlay::menu));
                assertEquals(app.getString(R.string.voice_mode_menu_close),
                    onOverlayMain(() -> ((android.widget.Button) overlay.menu().option("collapse")).getText().toString()));
                assertTrue(starts.isEmpty()); assertTrue(f.contexts.isEmpty());
                chooseOverlayOption(overlay, "collapse");
                assertNull(onOverlayMain(overlay::menu));
                assertTrue(onOverlayMain(() -> overlay.show(f.runtime.overlaySession())));
                assertNotNull("Launching the shortcut while Off must open the menu", onOverlayMain(overlay::menu));

                // Use a focused Activity and intercept service startup. No real media or provider.
                for (String result : List.of("cancel", "failure", "attach")) {
                    if (onOverlayMain(overlay::menu) == null) tapOverlayHandle(overlay);
                    chooseOverlayOption(overlay, "input");
                    android.content.Intent start = starts.poll(10, TimeUnit.SECONDS);
                    assertNotNull("No service handoff for Input", start);
                    long generation = start.getLongExtra("voiceGeneration", -1);
                    String id = start.getStringExtra("voiceStartId");
                    assertTrue(onOverlayMain(() -> f.runtime.acceptsSessionStart(generation, id)));
                    assertFalse(f.runtime.mainActivityVisible());
                    assertEquals("off", f.store.settings(f.binding).mode());
                    assertEquals("starting", f.runtime.snapshot().getString("phase"));
                    if (result.equals("cancel")) {
                        assertTrue(onOverlayMain(() -> {
                            for (android.app.Activity activity : ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED))
                                if (activity instanceof NativeVoiceCallActivity handoff) {
                                    handoff.getOnBackPressedDispatcher().onBackPressed();
                                    return handoff.isFinishing();
                                }
                            return false;
                        }));
                        assertFalse(onOverlayMain(() -> f.runtime.acceptsSessionStart(generation, id)));
                        f.runtime.deferSessionStart(generation, id);
                    } else if (result.equals("failure")) {
                        f.runtime.startFailed(generation, id);
                    } else {
                        NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
                        try {
                            f.runtime.attached(service, generation, id);
                            f.onOwner(() -> f.invoke("closeEvents", new Class<?>[0]));
                            f.flushEvents();
                            assertTrue((boolean) field(f.runtime, "sessionStarted"));
                            assertEquals("input", f.store.settings(f.binding).mode());
                            assertSame(bar, onOverlayMain(overlay::view));
                            assertFalse(f.runtime.mainActivityVisible());
                            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());
                        } finally { f.runtime.detached(service); f.flushEvents(); }
                        break;
                    }
                    f.flushEvents();
                    InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                    assertEquals("off", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
                    assertEquals("off", f.store.settings(f.binding).mode());
                    assertSame(bar, onOverlayMain(overlay::view));
                    assertFalse(f.runtime.acceptsSessionStart(generation, id));
                    assertFalse(f.runtime.mainActivityVisible()); assertTrue(starts.isEmpty());
                }
            } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(overlay::close); }
        }
    }

    @Test public void widgetRealtimeDirectStartChecksOnceAndKeepsBothOtherSurfacesHidden() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        NativeVoiceAudioTest.grant(app, android.Manifest.permission.RECORD_AUDIO);
        if (android.os.Build.VERSION.SDK_INT >= 33) NativeVoiceAudioTest.grant(app, android.Manifest.permission.POST_NOTIFICATIONS);
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.runtime.nativeVisibility(false);
            f.settings(NativeVoiceJson.object("audioMode", "realtime"));
            f.flushEvents();
            assertEquals("unknown", f.runtime.snapshot().getJSONObject("realtime").getString("availability"));
            int initial = f.callChecks.get();
            String key = f.runtime.widgetFrame().menu().key();
            BlockingQueue<android.content.Intent> starts = new LinkedBlockingQueue<>();
            f.runtime.setTestSessionStarter(starts::add);
            Field instance = NativeVoiceRuntime.class.getDeclaredField("instance");
            instance.setAccessible(true);
            NativeVoiceRuntime previous = NativeVoiceRuntime.current();
            synchronized (NativeVoiceRuntime.class) { instance.set(null, f.runtime); }
            try {
                f.otherDeviceCall = NativeVoiceJson.object("phase", "active", "deviceName", "Laptop",
                    "standby", false, "ownedByClient", false);
                AtomicReference<String> failure = new AtomicReference<>();
                f.onOwner(() -> ((NativeRealtimeVoice) field(f.runtime, "realtime")).checkStart(
                    f.runtime.snapshot().getLong("connectionGeneration"), failure::set));
                f.flushEvents();
                assertEquals("realtime_call_in_progress", failure.get());
                assertTrue(starts.isEmpty());
                f.otherDeviceCall = null;
                f.holdCallCheck = true;
                android.content.Intent open = new android.content.Intent(app, NativeVoiceCallActivity.class)
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK | android.content.Intent.FLAG_ACTIVITY_NO_ANIMATION)
                    .setData(Uri.parse("sedes-voice://widget/CALL_GPT/" + key));
                // The Activity consumes its URI immediately. ActivityScenario cannot match the cleared intent.
                SystemClock.sleep(550);
                app.startActivity(open);
                NativeVoiceHttp.Result check = f.callCheckResults.poll(10, TimeUnit.SECONDS);
                assertNotNull("First tap should start a single status check", check);
                android.app.PendingIntent repeat = NativeVoiceWidgetProvider.pending(app, NativeVoiceWidgetState.Action.CALL_GPT, key);
                try {
                    repeat.send();
                    InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                    f.flushEvents();
                    assertTrue(f.callCheckResults.isEmpty());
                    check.done(200, NativeVoiceJson.object("available", true, "call", null), null);
                    android.content.Intent start = starts.poll(10, TimeUnit.SECONDS);
                    assertNotNull(start);
                    assertFalse(f.runtime.floatingEnabled());
                    assertFalse(f.runtime.mainActivityVisible());
                    assertEquals("responses", f.runtime.snapshot().getJSONObject("realtime").getJSONObject("target").getString("kind"));
                    assertFalse(f.runtime.widgetFrame().ownsMenu(key));
                    assertEquals(initial + 2, f.callChecks.get());
                    assertFalse((boolean) field(field(f.runtime, "realtime"), "observing"));
                    f.runtime.startFailed(start.getLongExtra("voiceGeneration", -1), start.getStringExtra("voiceStartId"));
                    f.flushEvents();
                    assertEquals("idle", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
                    assertTrue(starts.isEmpty());
                } finally {
                    repeat.cancel();
                    InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                        for (android.app.Activity activity : ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED))
                            if (activity instanceof NativeVoiceCallActivity) activity.finish();
                    });
                }
            } finally {
                synchronized (NativeVoiceRuntime.class) { instance.set(null, previous); }
                NativeVoiceWidgetProvider.refresh(app);
            }
        }
    }

    @Test public void widgetRealtimeControlsRejectOldCallsAndOperateWithoutSpeechOrOverlay() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.runtime.nativeVisibility(false);
            f.settings(NativeVoiceJson.object("audioMode", "realtime"));
            String stale = f.runtime.widgetFrame().menu().key();
            f.onOwner(() -> activeOverlayCall(f));
            f.runtime.widgetCallAction(stale, NativeVoiceWidgetState.Action.HANG_UP);
            f.runtime.widgetCallAction(stale, NativeVoiceWidgetState.Action.MUTE);
            f.flushEvents();
            assertEquals("active", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
            assertFalse(f.runtime.snapshot().getJSONObject("realtime").getBoolean("muted"));
            String key = f.runtime.widgetFrame().menu().key();
            f.runtime.widgetCallAction(key, NativeVoiceWidgetState.Action.MUTE);
            f.flushEvents();
            assertTrue(f.runtime.snapshot().getJSONObject("realtime").getBoolean("muted"));
            f.runtime.widgetCallAction(key, NativeVoiceWidgetState.Action.UNMUTE);
            f.flushEvents();
            assertFalse(f.runtime.snapshot().getJSONObject("realtime").getBoolean("muted"));
            f.runtime.widgetCallAction(key, NativeVoiceWidgetState.Action.HANG_UP);
            f.flushEvents();
            assertNotEquals("active", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
            assertFalse(f.runtime.floatingEnabled());
            assertFalse(f.runtime.mainActivityVisible());
        }
    }

    @Test public void overlayRealtimeStartUsesVisibleHandoffWithoutResumingChat() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        NativeVoiceAudioTest.grant(app, android.Manifest.permission.RECORD_AUDIO);
        if (android.os.Build.VERSION.SDK_INT >= 33) NativeVoiceAudioTest.grant(app, android.Manifest.permission.POST_NOTIFICATIONS);
        try (Fixture f = new Fixture(false, false)) {
            f.onOwner(() -> { f.store.removeEntry(f.binding, f.mutation); set(f.runtime, "active", null); });
            f.settings(NativeVoiceJson.object("audioMode", "realtime", "voiceThreadId", f.target, "voiceThreadTitle", "Target"));
            f.runtime.nativeVisibility(false);
            f.holdDeliveryPreference = true;
            // Intercept the service intent after Android has resumed and focused the real handoff Activity.
            // No media session, microphone or provider is opened by this fixture.
            BlockingQueue<android.content.Intent> starts = new LinkedBlockingQueue<>();
            f.runtime.setTestSessionStarter(starts::add);
            NativeVoiceOverlay overlay = onOverlayMain(() -> new NativeVoiceOverlay(app, f.runtime));
            try {
                assertTrue(onOverlayMain(() -> overlay.show(f.runtime.overlaySession())));
                f.flushEvents();
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                NativeVoiceOverlayView bar = onOverlayMain(overlay::view);
                assertFalse(f.runtime.mainActivityVisible());
                // The original Open slot has become Call after the status lookup.
                SystemClock.sleep(550);
                assertTrue(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_primary).performClick()));
                NativeVoiceHttp.Result lookup = f.deliveryPreferences.poll(10, TimeUnit.SECONDS);
                assertNotNull("The visible handoff must verify the default thread first", lookup);
                assertTrue(onOverlayMain(() -> {
                    for (android.app.Activity activity : ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)) {
                        if (!(activity instanceof NativeVoiceCallActivity handoff)) continue;
                        android.view.Window window = handoff.getWindow();
                        int flags = window.getAttributes().flags;
                        assertTrue(handoff.hasWindowFocus());
                        assertEquals(0, flags & android.view.WindowManager.LayoutParams.FLAG_DIM_BEHIND);
                        assertTrue((flags & android.view.WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE) != 0);
                        assertEquals(0, window.getAttributes().windowAnimations);
                        return true;
                    }
                    return false;
                }));
                assertTrue(starts.isEmpty());
                lookup.done(200, NativeVoiceJson.object("id", f.target, "title", NativeVoiceJson.object("text", "Target"),
                    "inventoryState", "parked", "available", true, "backingState", "bound"), null);
                android.content.Intent start = starts.poll(10, TimeUnit.SECONDS);
                assertNotNull("No service handoff", start);
                long generation = start.getLongExtra("voiceGeneration", -1);
                String id = start.getStringExtra("voiceStartId");
                assertTrue(onOverlayMain(() -> f.runtime.acceptsSessionStart(generation, id)));
                assertFalse(f.runtime.mainActivityVisible());
                assertEquals(f.target, f.runtime.snapshot().getJSONObject("realtime").getJSONObject("target").getString("threadId"));
                f.runtime.startFailed(generation, id);
                f.flushEvents();
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                assertFalse(f.runtime.acceptsSessionStart(generation, id));
                assertEquals("idle", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
                assertTrue(starts.isEmpty());
            } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(overlay::close); }
        }
    }

    @Test public void overlayRealtimeControlsFollowTheLiveConnectionAndCall() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        try (Fixture f = new Fixture(false, false)) {
            f.onOwner(() -> {
                f.store.removeEntry(f.binding, f.mutation);
                set(f.runtime, "active", null);
            });
            f.settings(NativeVoiceJson.object("audioMode", "realtime", "voiceThreadId", f.target, "voiceThreadTitle", "Target"));
            assertFalse((boolean) field(f.runtime, "sessionStarted"));
            String session = f.runtime.overlaySession(); assertNotNull(session);
            NativeVoiceOverlay overlay = onOverlayMain(() -> new NativeVoiceOverlay(app, f.runtime));
            try {
                assertTrue(onOverlayMain(() -> overlay.show(session)));
                f.flushEvents();
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                NativeVoiceOverlayView bar = onOverlayMain(overlay::view);
                assertTrue(onOverlayMain(bar::isAttachedToWindow));
                assertTrue(f.runtime.floatingVisible());
                assertEquals("available", f.runtime.snapshot().getJSONObject("realtime").getString("availability"));
                long connection = f.runtime.snapshot().getLong("connectionGeneration");
                f.onOwner(() -> activeOverlayCall(f));
                f.flushEvents();
                assertEquals(session, f.runtime.overlaySession());
                assertSame(bar, onOverlayMain(overlay::view));
                tapOverlayHandle(overlay);
                chooseOverlayOption(overlay, "realtime"); f.flushEvents();
                assertNull(onOverlayMain(overlay::menu));
                assertEquals("realtime", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
                assertEquals("active", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
                Feedback callbacks = new Feedback(error -> {});
                NativeVoiceWidgetState.Frame frame = f.runtime.widgetFrame();
                long generation = f.runtime.snapshot().getJSONObject("realtime").getLong("generation");
                for (boolean previousConnection : new boolean[] { false, true }) {
                    JSONObject stale = f.runtime.snapshot();
                    if (previousConnection) NativeVoiceJson.put(stale, "connectionGeneration", connection + 1);
                    else NativeVoiceJson.put(stale.getJSONObject("realtime"), "generation", generation - 1);
                    f.runtime.overlayAction(frame, stale, NativeVoiceWidgetState.Action.MUTE, callbacks);
                    f.runtime.overlayAction(frame, stale, NativeVoiceWidgetState.Action.HANG_UP, callbacks);
                    f.flushEvents();
                    JSONObject live = f.runtime.snapshot().getJSONObject("realtime");
                    assertEquals("active", live.getString("phase")); assertFalse(live.getBoolean("muted"));
                }
                f.runtime.overlayAction(frame, f.runtime.snapshot(), NativeVoiceWidgetState.Action.MUTE, callbacks);
                f.flushEvents();
                assertTrue(f.runtime.snapshot().getJSONObject("realtime").getBoolean("muted"));
                f.runtime.overlayAction(f.runtime.widgetFrame(), f.runtime.snapshot(), NativeVoiceWidgetState.Action.UNMUTE, callbacks);
                f.flushEvents();
                assertFalse(f.runtime.snapshot().getJSONObject("realtime").getBoolean("muted"));
                CountDownLatch ended = new CountDownLatch(1);
                NativeVoiceRuntime.Observer observer = (name, state) -> {
                    JSONObject call = state.optJSONObject("realtime");
                    if (name.equals("stateChanged") && call != null && call.optLong("generation") == generation &&
                        call.optString("phase").equals("idle")) ended.countDown();
                };
                f.runtime.observe(observer);
                try {
                    f.runtime.overlayAction(f.runtime.widgetFrame(), f.runtime.snapshot(), NativeVoiceWidgetState.Action.HANG_UP, callbacks);
                    assertTrue("Hang up never returned to idle", ended.await(10, TimeUnit.SECONDS));
                } finally { f.runtime.unobserve(observer); }
                f.flushEvents();
                assertEquals(session, f.runtime.overlaySession());
                assertSame(bar, onOverlayMain(overlay::view)); assertTrue(onOverlayMain(bar::isAttachedToWindow));
                assertTrue(f.runtime.floatingVisible());
                // A second live call can also be ended directly by selecting Off.
                f.onOwner(() -> activeOverlayCall(f));
                f.flushEvents();
                tapOverlayHandle(overlay);
                chooseOverlayOption(overlay, "off"); f.flushEvents();
                assertNull(onOverlayMain(overlay::menu));
                assertEquals("off", f.store.settings(f.binding).mode());
                assertNotEquals("active", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
                assertNull(f.command("disconnect", new JSONObject())); f.flushEvents();
                assertFalse(f.runtime.floatingVisible());
                assertNull(f.runtime.overlaySession()); assertNull(onOverlayMain(overlay::view));
                assertFalse(onOverlayMain(() -> overlay.show(session)));
            } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(overlay::close); }
        }
    }

    @Test public void overlayCollapsesOnConfirmedSendAndRemovalLeavesHandsFreeRecording() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 30 && android.provider.Settings.canDrawOverlays(app));
        org.junit.Assume.assumeTrue(app.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED);
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoiceWithPermission("input");
            f.runtime.nativeVisibility(false); f.flushEvents();
            String session = f.runtime.overlaySession(); assertNotNull(session);
            NativeVoiceOverlay overlay = onOverlayMain(() -> new NativeVoiceOverlay(app, f.runtime));
            try {
                assertTrue(onOverlayMain(() -> overlay.show(session)));
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                NativeVoiceOverlayView bar = onOverlayMain(overlay::view);
                assertTrue(onOverlayMain(() -> {
                    assertTrue(bar.isAttachedToWindow());
                    WindowManager.LayoutParams window = (WindowManager.LayoutParams) bar.getRootView().getLayoutParams();
                    assertEquals(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, window.type);
                    assertEquals(0, window.flags & WindowManager.LayoutParams.FLAG_SECURE);
                    assertTrue((window.flags & WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE) != 0);
                    View mic = bar.findViewById(R.id.voice_overlay_primary);
                    assertTrue(mic.isShown());
                    assertTrue(bar.findViewById(R.id.voice_overlay_target).performClick());
                    assertTrue(bar.pickerHost().isShown());
                    assertTrue(mic.performClick());
                    assertTrue("Ignore late taps as the picker moves up", bar.pickerHost().isShown());
                    overlay.back();
                    assertFalse(bar.pickerHost().isShown());
                    return mic.performClick();
                }));
                f.flushEvents();
                assertNull("A second tap after the picker closes must not record", field(f.runtime, "active"));
                Thread.sleep(550);
                assertTrue(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_target).performClick()));
                Thread.sleep(550);
                assertTrue(onOverlayMain(() -> {
                    assertTrue(bar.pickerHost().isShown());
                    View mic = bar.findViewById(R.id.voice_overlay_primary);
                    assertTrue(mic.performLongClick());
                    // Drop our picker synchronously, before the new recording invalidates its token.
                    return bar.pickerHost().getChildCount() == 0;
                }));
                String capture = f.acceptOverlayRecording();
                assertTrue(f.runtime.widgetFrame().view().handsFree());
                f.result(capture, true, "Overlay speech"); f.flushEvents();
                NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
                assertTrue("Still expanded before admission", onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_target).isShown()));
                JSONObject receipt = f.receipt("queued");
                NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
                post.done(200, receipt, null); f.flushEvents();
                String next = f.acceptOverlayRecording();
                assertNotEquals(capture, next);
                Thread.sleep(550); // Clear the shared tap guard after the handle moves.
                assertTrue(onOverlayMain(() -> {
                    assertTrue(bar.handle().isShown());
                    assertFalse(bar.findViewById(R.id.voice_overlay_primary).isShown());
                    return bar.handle().performClick();
                }));
                Thread.sleep(550);
                assertTrue(onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_target).performClick()));
                f.flushEvents();
                assertTrue(onOverlayMain(() -> {
                    assertTrue(bar.pickerHost().isShown());
                    WindowManager.LayoutParams window = (WindowManager.LayoutParams) bar.getRootView().getLayoutParams();
                    assertEquals(0, window.flags & WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE);
                    assertTrue((window.flags & WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH) != 0);
                    long now = SystemClock.uptimeMillis();
                    MotionEvent outside = MotionEvent.obtain(now, now, MotionEvent.ACTION_OUTSIDE, 0, 0, 0);
                    try { assertTrue(bar.dispatchTouchEvent(outside)); }
                    finally { outside.recycle(); }
                    assertEquals(0, bar.pickerHost().getChildCount());
                    assertFalse(bar.findViewById(R.id.voice_overlay_primary).isShown());
                    assertTrue((window.flags & WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE) != 0);
                    return bar.handle().performLongClick();
                }));
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                assertNull(onOverlayMain(overlay::view)); assertFalse(onOverlayMain(bar::isAttachedToWindow));
                assertTrue(onOverlayMain(() -> bar.pickerHost().getChildCount() == 0));
                f.flushEvents();
                assertEquals(session, f.runtime.overlaySession());
                assertEquals(next, field(field(f.runtime, "active"), "captureId"));

                assertTrue(onOverlayMain(() -> overlay.show(session)));
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                NativeVoiceOverlayView reopened = onOverlayMain(overlay::view);
                assertTrue(onOverlayMain(reopened::isAttachedToWindow));
                String replacement = UUID.randomUUID().toString();
                f.onOwner(() -> { set(f.runtime, "attachedSessionId", replacement); f.invoke("publish", new Class<?>[0]); });
                f.flushEvents(); InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                assertNull(onOverlayMain(overlay::view)); assertFalse(onOverlayMain(reopened::isAttachedToWindow));
                assertFalse(onOverlayMain(() -> overlay.show(session)));
                assertEquals(replacement, f.runtime.overlaySession());
                assertEquals(next, field(field(f.runtime, "active"), "captureId"));
                assertTrue(f.runtime.widgetFrame().view().handsFree());
                assertEquals(1, f.inputAttempts.get());
            } finally { InstrumentationRegistry.getInstrumentation().runOnMainSync(overlay::close); }
        }
    }

    @Test public void overlayPickerClearsPendingSelectionAsSoonAsRecordingEnds() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            var instrumentation = InstrumentationRegistry.getInstrumentation();
            f.readyClientVoice("speak");
            f.startOverlayRecording(new NativeVoiceControls.Feedback(error -> fail(error)));
            f.holdDeliveryPreference = true;
            String token = f.runtime.widgetFrame().token();
            AtomicReference<NativeVoicePicker> picker = new AtomicReference<>();
            AtomicReference<EditText> query = new AtomicReference<>();
            AtomicReference<ListView> rows = new AtomicReference<>();
            AtomicReference<String> closed = new AtomicReference<>();
            instrumentation.runOnMainSync(() -> {
                Context context = new ContextThemeWrapper(instrumentation.getTargetContext(), R.style.VoiceOverlayTheme);
                FrameLayout host = new FrameLayout(context);
                picker.set(new NativeVoicePicker(context, host, f.runtime, token, message -> {
                    closed.set(message);
                    picker.get().dispose();
                }));
                query.set(host.findViewById(R.id.voice_picker_search));
                rows.set(host.findViewById(R.id.voice_picker_results));
                query.get().setText("Verified");
                picker.get().start();
            });
            f.flushEvents();
            f.replyToWidgetSummary(true);
            instrumentation.runOnMainSync(() -> {
                ListView list = rows.get();
                assertEquals(1, list.getCount());
                list.performItemClick(list.getAdapter().getView(0, null, list), 0, 0);
                assertTrue(picker.get().selecting());
            });
            f.flushEvents();
            assertEquals(1, f.deliveryPreferences.size());
            f.runtime.widgetAction(token, NativeVoiceWidgetState.Action.CANCEL);
            f.flushEvents();
            instrumentation.runOnMainSync(() -> {
                assertEquals(instrumentation.getTargetContext().getString(R.string.voice_picker_finished), closed.get());
                assertEquals(0, rows.get().getAdapter().getCount());
                assertEquals("", query.get().getText().toString());
            });
            f.replyToWidgetSummary(true);
            assertTrue(f.runtime.snapshot().isNull("nextRecordingTarget"));
        }
    }

    @Test public void overlayReportsRecognitionFailureOnceAfterSendOrHome() throws Exception {
        for (boolean send : new boolean[]{true, false}) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            List<String> errors = new java.util.ArrayList<>();
            NativeVoiceControls.Feedback callbacks = new NativeVoiceControls.Feedback(errors::add);
            String capture = f.startOverlayRecording(callbacks);
            if (send) {
                f.runtime.captured(capture, captureFrame(1000));
                f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.SEND, callbacks);
                f.flushEvents();
                assertEquals("recognizing", f.runtime.snapshot().getString("phase"));
            } else {
                f.holdDeliveryPreference = true;
                f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.HOME, callbacks);
                f.replyToWidgetSummary(true);
                assertEquals("Verified title", f.runtime.widgetFrame().view().title());
            }
            f.speechFailure(capture, "recognition_failed"); f.flushEvents();
            assertEquals(List.of(NativeVoiceRuntime.message("recognition_failed")), errors);
        }
    }

    @Test public void overlayHandsFreeControlsKeepTheRecordingAndHoldIndependent() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            Feedback callbacks = new Feedback(error -> fail(error));
            assertEquals(NativeVoiceWidgetState.Action.START_HANDS_FREE, f.runtime.widgetFrame().view().longPress());
            String capture = f.startOverlayRecording(callbacks, NativeVoiceWidgetState.Action.START_HANDS_FREE);
            String token = f.runtime.widgetFrame().token();
            assertTrue(f.runtime.widgetFrame().view().handsFree());
            assertFalse(f.runtime.widgetFrame().view().held());
            try (WorkerBlock pending = new WorkerBlock(f)) {
                f.runtime.widgetAction(token, NativeVoiceWidgetState.Action.HOLD, callbacks);
                f.onOwner(() -> {});
                NativeVoiceWidgetState.Frame busy = f.runtime.widgetFrame();
                assertNull(busy.view().primary()); assertNull(busy.view().longPress());
                f.runtime.widgetAction(busy.token(), NativeVoiceWidgetState.Action.DISABLE_HANDS_FREE, callbacks);
                f.onOwner(() -> {});
            }
            f.flushEvents();
            for (boolean enable : new boolean[] { false, true }) {
                NativeVoiceWidgetState.Action action = enable ? NativeVoiceWidgetState.Action.ENABLE_HANDS_FREE
                    : NativeVoiceWidgetState.Action.DISABLE_HANDS_FREE;
                NativeVoiceWidgetState.Frame current = f.runtime.widgetFrame();
                assertEquals(NativeVoiceWidgetState.Action.SEND, current.view().primary());
                assertEquals(action, current.view().longPress());
                f.runtime.widgetAction(current.token(), action, callbacks);
                f.runtime.widgetAction(current.token(), action, callbacks);
                f.flushEvents();
                assertFalse(f.runtime.widgetFrame().view().allows(action));
                JSONObject active = f.runtime.snapshot().getJSONObject("active");
                assertEquals(enable, active.optBoolean("continuous"));
                assertTrue(active.getJSONObject("recording").getBoolean("keepListening"));
                assertEquals(capture, field(field(f.runtime, "active"), "captureId"));
                assertEquals("listening", f.runtime.snapshot().getString("phase"));
                assertEquals(0, f.synthetic.commits); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void overlayHandsFreeKeepsTheSecondMessageSpeechOnlyAfterCollapseWhileChatStillOffersDrafts() throws Exception {
        for (String path : new String[] { "immediate", "waiting", "progress", "playback", "chat" }) try (Fixture f = new Fixture(false, false)) {
            boolean wait = path.equals("waiting") || path.equals("progress");
            if (path.equals("chat")) f.settleContinuous(f.conversationalHandoff(), "submit");
            else {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("waitForFirstUpdate", wait, "interruptByVoice", path.equals("playback"),
                    "announceEvents", false, "readAloud", "messages"));
                f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress");
                f.foregroundComposer(f.target, true, "queue");
                Feedback callbacks = new Feedback(error -> fail(error));
                InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> f.runtime.overlayExpanded(callbacks, true));
                try {
                    String capture = f.startOverlayRecording(callbacks, NativeVoiceWidgetState.Action.START_HANDS_FREE);
                    f.result(capture, true, "First message");
                    if (wait) f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null);
                    NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(path, post);
                    JSONObject receipt = f.submissionReceipt("submit", "accepted");
                    NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
                    post.done(200, receipt, null); f.flushEvents();
                } finally {
                    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                        f.runtime.overlayExpanded(callbacks, false); callbacks.detach();
                    });
                }
            }
            JSONObject fresh = Fixture.inputContext(f.target);
            NativeVoiceJson.put(fresh, "userInputRevision", 1);
            if (wait) assertEquals("waiting_for_update", f.runtime.snapshot().getString("phase"));
            if (path.equals("waiting")) f.expireFirstUpdate();
            if (path.equals("playback") || path.equals("progress")) {
                if (wait) f.itemNotice("turn.progress", UUID.randomUUID().toString(), "item", "Working.", 1);
                else {
                    f.takeClientTarget(f.target); // The incoming reply replaces this pending mic start.
                    f.receiveReply("Working.", false);
                }
                SpeechJob reply = f.nextSpoken("Working.");
                f.runtime.playbackSubmitted(reply.id); f.runtime.drained(reply.id); f.flush();
            }
            f.takeClientTarget(f.target).done(200, fresh, null);
            f.takeClientTarget(f.target).done(200, fresh, null);
            f.synthetic = f.nextRecognition();
            f.runtime.captureStarted(f.synthetic.captureId); f.flush();
            assertTrue(path, f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
            JSONObject foreground = f.runtime.snapshot().getJSONObject("foreground");
            assertEquals(path, f.target, foreground.getString("threadId"));
            assertTrue(path, foreground.getBoolean("composerAvailable"));
            f.result(f.synthetic.captureId, true, "Second message");
            if (wait) f.takeClientTarget(f.target).done(200, fresh, null);
            f.flushEvents();
            if (path.equals("chat")) {
                assertEquals("Second message", f.handoffs.remove().getString("text"));
                assertEquals(0, f.inputAttempts.get());
            } else {
                assertTrue(path, f.handoffs.isEmpty());
                assertEquals(path, 2, f.inputAttempts.get());
                assertEquals("/api/threads/" + f.target + "/inputs", f.lastInputPath.get());
                assertEquals("Second message", f.lastRequest.get().getString("text"));
            }
        }
    }

    @Test public void overlayCollapsesOnlyForAdmissionInTheSameExpansion() throws Exception {
        for (String source : new String[] { "automatic", "manual", "held", "handsFree", "failed", "reopened", "session" }) {
            List<Looper> sent = new java.util.ArrayList<>();
            Feedback callbacks = new Feedback(error -> fail(error), () -> sent.add(Looper.myLooper()));
            Feedback reopened = new Feedback(error -> fail(error), () -> sent.add(Looper.myLooper()));
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input");
                f.settings(NativeVoiceJson.object("followComposerMode", false, "keepListeningByDefault", source.equals("held")));
                f.runtime.nativeVisibility(false); f.flushEvents();
                boolean handsFree = source.equals("handsFree");
                String capture = f.startOverlayRecording(callbacks, handsFree ? NativeVoiceWidgetState.Action.START_HANDS_FREE
                    : NativeVoiceWidgetState.Action.START);
                assertEquals(source.equals("held"), f.runtime.widgetFrame().view().held());
                if (handsFree || source.equals("automatic")) {
                    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> f.runtime.overlayExpanded(callbacks, true));
                } else {
                    f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(field(f.runtime, "active"), "recording")).accept(captureFrame(1000))));
                    f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.SEND, callbacks);
                    f.flush(); assertEquals("recognizing", f.runtime.snapshot().getString("phase"));
                }
                f.result(capture, true, "My message"); f.flushEvents();
                NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(source, post);
                assertTrue(source, sent.isEmpty());
                if (source.equals("reopened")) InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                    callbacks.detach(); f.runtime.overlayExpanded(reopened, true);
                });
                if (source.equals("session")) f.onOwner(() -> {
                    set(f.runtime, "attachedSessionId", UUID.randomUUID().toString()); f.invoke("publish", new Class<?>[0]);
                });
                JSONObject receipt = handsFree ? f.receipt("queued") : f.submissionReceipt("submit", source.equals("failed") ? "failed" : "accepted");
                NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
                post.done(200, receipt, null); f.flushEvents();
                post.done(200, receipt, null); f.flushEvents();
                boolean successful = !List.of("failed", "reopened", "session").contains(source);
                assertEquals(source, successful ? List.of(Looper.getMainLooper()) : List.of(), sent);
                assertTrue(f.submissions.isEmpty());
            }
        }
    }

    @Test public void overlaySendOrExpansionAtFinishExcludesTheResumedChatAndPersistsTheDecision() throws Exception {
        for (String source : new String[] { "overlay", "automatic", "headset", "notification", "collapsed", "widget" }) {
            Feedback first = new Feedback(error -> fail(error)), second = new Feedback(error -> fail(error));
            try (Fixture f = new Fixture(false, false)) {
                f.foregroundComposer(f.target, true, "queue");
                String capture = f.recognizing(false, source.equals("headset"));
                Object active = field(f.runtime, "active");
                String id = (String) field(active, "recordingId");
                f.onOwner(() -> {
                    set(f.runtime, "attachedSessionId", UUID.randomUUID().toString());
                    set(f.runtime, "phase", "listening"); set(f.runtime, "captureOwner", active);
                    if (source.equals("automatic"))
                        set(active, "capturePolicy", new NativeVoiceCapturePolicy(100, 1000, 100, NativeVoiceEnvironment.Preset.QUIET));
                    f.invoke("publish", new Class<?>[0]);
                });
                f.runtime.captured(capture, captureFrame(1000)); f.flush();
                boolean focused = source.equals("automatic") || source.equals("headset") || source.equals("notification");
                InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                    f.runtime.overlayExpanded(first, true);
                    if (focused) f.runtime.overlayExpanded(second, true);
                    f.runtime.overlayExpanded(first, false);
                });
                AtomicReference<String> overlayError = new AtomicReference<>();
                switch (source) {
                    case "overlay" -> f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.SEND,
                        new NativeVoiceControls.Feedback(overlayError::set));
                    case "widget" -> f.runtime.widgetAction(f.runtime.widgetFrame().token(), NativeVoiceWidgetState.Action.SEND);
                    case "automatic" -> f.runtime.captured(capture, captureFrame(0));
                    case "headset" -> f.runtime.notificationAction("headset");
                    default -> f.runtime.notificationAction("send");
                }
                f.flushEvents(); assertNull(overlayError.get()); assertTrue(source, (boolean) field(active, "captureStopping"));
                InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> f.runtime.overlayExpanded(second, false));
                f.runtime.captureEnded(capture); f.synthetic.ready(); awaitCommit(f, f.synthetic);
                boolean speechOnly = focused || source.equals("overlay");
                f.onStore(() -> assertEquals(source, speechOnly, f.dictations.get(f.binding, id).widgetOrigin));
                f.synthetic.complete("Spoken words"); f.flushEvents();
                if (speechOnly) {
                    assertTrue(source, f.handoffs.isEmpty());
                    assertEquals(source, 1, f.inputAttempts.get());
                    assertEquals("Spoken words", f.lastRequest.get().getString("text"));
                } else {
                    assertEquals(source, 0, f.inputAttempts.get());
                    assertEquals("Spoken words", f.handoffs.remove().getString("text"));
                }
            }
        }
    }

    @Test public void retainedVoiceTargetTracksPlaybackAndSurvivesCompletionWithAnotherThreadVisible() throws Exception {
        for (boolean background : new boolean[] { false, true }) for (String ending : new String[] { "drain", "stop", "skip" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            String firstThread = UUID.randomUUID().toString(), lastThread = UUID.randomUUID().toString(), viewed = UUID.randomUUID().toString();
            f.foreground(viewed);
            f.replay(false, firstThread, "first-turn", "First reply");
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            JSONObject firstState = f.runtime.snapshot();
            assertEquals(firstThread, firstState.getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertFalse(firstState.getJSONObject("actions").getBoolean("canReleaseRetainedTarget"));
            if (background) { f.runtime.nativeVisibility(false); f.flush(); }
            f.replay(false, lastThread, "last-turn", "Last reply");
            assertEquals("Queueing has not activated the next thread", retainedRevision(firstState), retainedRevision(f.runtime.snapshot()));
            if (ending.equals("drain")) { f.runtime.drained(first.id); f.flush(); }
            else assertNull(f.command(ending.equals("stop") ? "stopCurrentInteraction" : "skipCurrentPlayback", new JSONObject()));
            SpeechJob last = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(last); assertEquals("Last reply", last.text);
            JSONObject lastState = f.runtime.snapshot();
            assertEquals(lastThread, lastState.getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertTrue(retainedRevision(lastState) > retainedRevision(firstState));
            if (ending.equals("drain")) { f.runtime.drained(last.id); f.flush(); }
            else assertNull(f.command(ending.equals("stop") ? "stopCurrentInteraction" : "skipCurrentPlayback", new JSONObject()));
            JSONObject idle = f.runtime.snapshot();
            assertTrue(idle.isNull("active")); assertEquals(0, f.queued());
            assertEquals(lastThread, idle.getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertTrue(idle.getJSONObject("actions").getBoolean("canReleaseRetainedTarget"));
            String nextViewed = UUID.randomUUID().toString(); f.foreground(nextViewed);
            assertEquals(nextViewed, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals(f.target, idle.getJSONObject("settings").getString("voiceThreadId"));
            assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void everyManualStartRepliesToTheLastPlaybackWhileAnotherThreadRemainsVisible() throws Exception {
        for (boolean replay : new boolean[] { false, true }) for (String source : new String[] { "app", "explicit_app", "headset", "start" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                String viewed = UUID.randomUUID().toString(), spoken = UUID.randomUUID().toString();
                f.foreground(viewed);
                if (replay) f.idleReplay(spoken, "retained-turn");
                else {
                    f.policy(true, false, "speak"); f.receiveFollowupNotice(spoken, UUID.randomUUID().toString());
                    SpeechJob speech = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(speech);
                    f.runtime.drained(speech.id); f.flush();
                }
                JSONObject idle = f.runtime.snapshot();
                assertTrue(idle.isNull("active")); assertEquals(viewed, idle.getJSONObject("foreground").getString("threadId"));
                assertEquals(spoken, NativeVoiceRuntimeService.notificationTarget(idle).getString("threadId"));
                assertTrue(NativeVoiceRuntimeService.retainedIdleControls(idle));
                assertFalse(idle.getJSONObject("settings").getBoolean("autoListen"));
                if (source.endsWith("app")) assertNull(f.command("startManualListen", source.equals("app") ? new JSONObject()
                    : NativeVoiceJson.object("threadId", spoken, "threadTitle", "Displayed retained thread")));
                else { f.runtime.notificationAction(source); f.flush(); }
                assertEquals(spoken, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                JSONObject current = Fixture.inputContext(spoken);
                f.takeClientTarget(spoken).done(200, current, null); f.flush();
                assertTrue("Retained authority is rechecked before microphone capture", f.speech.transcriptions.isEmpty());
                f.takeClientTarget(spoken).done(200, current, null); f.flush();
                RecognitionJob recording = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(recording);
                f.runtime.captureStarted(recording.captureId); f.flush();
                f.foreground(UUID.randomUUID().toString());
                assertEquals("Browsing cannot redirect an active reply", spoken,
                    f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                assertEquals(spoken, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void repeatedForegroundContextAndSameRouteResumePreserveTheReplyDestination() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            String viewed = UUID.randomUUID().toString(), nextViewed = UUID.randomUUID().toString();
            f.foreground(viewed); f.idleReplay(f.target, "retained-turn");
            assertNull(f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", viewed,
                "threadTitle", "Renamed viewed thread", "composerMode", "steer")));
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            // Settings has no viewed thread; returning to the same thread is not a new destination.
            f.foreground(null); f.foreground(viewed);
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            f.runtime.nativeVisibility(false); f.flush();
            assertNull(f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", false, "threadId", null)));
            f.foreground(viewed);
            JSONObject resumed = f.runtime.snapshot();
            assertEquals(f.target, resumed.getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals(f.target, NativeVoiceRuntimeService.notificationTarget(resumed).getString("threadId"));
            assertTrue(NativeVoiceRuntimeService.retainedIdleControls(resumed));
            // A new route selected after hiding still releases continuity and fences old controls.
            f.runtime.nativeVisibility(false); f.flush(); f.foreground(nextViewed);
            JSONObject navigated = f.runtime.snapshot();
            assertEquals(nextViewed, navigated.getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals(nextViewed, NativeVoiceRuntimeService.notificationTarget(navigated).getString("threadId"));
            assertFalse(NativeVoiceRuntimeService.retainedIdleControls(navigated));
            for (String action : new String[] { "start", "headset", "release", "headset_skip" }) f.capturedAction(action, resumed);
            f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(nextViewed, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void idleNextReturnsToTheViewedThreadWithoutStartingInputOrResurrectingTheReply() throws Exception {
        for (String source : new String[] { "app", "release", "headset_skip" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            String viewed = UUID.randomUUID().toString(); f.foreground(viewed); f.idleReplay(f.target, "retained-turn");
            JSONObject before = f.runtime.snapshot();
            if (source.equals("app")) assertNull(f.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(before))));
            else { f.capturedAction(source, before); f.flush(); }
            assertEquals(viewed, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            f.foreground(viewed); f.runtime.nativeVisibility(false); f.flush(); f.foreground(viewed);
            JSONObject released = f.runtime.snapshot();
            assertEquals("Republishing the same route cannot resurrect the prior reply", viewed,
                released.getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals(viewed, NativeVoiceRuntimeService.notificationTarget(released).getString("threadId"));
            assertFalse(NativeVoiceRuntimeService.retainedIdleControls(released));
            assertNull(f.command("startManualListen", new JSONObject()));
            assertEquals(viewed, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            f.takeClientTarget(viewed).done(200, Fixture.inputContext(viewed), null); f.flush();
            assertNotNull("The ordinary viewed start keeps its existing preparation", f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
            assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void newSessionRemembersADelayedSameRouteContextWithoutOverwritingPlayback() throws Exception {
        for (String preceding : new String[] { "initial_context", "playback", "released" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            String viewed = UUID.randomUUID().toString(); f.foreground(viewed);
            f.runtime.nativeVisibility(false); f.flush();
            f.onOwner(() -> f.invoke("stopSession", new Class<?>[0]));
            String startId = UUID.randomUUID().toString();
            // Android has resumed and attached the service before the WebView sends its context.
            // An unstarted concrete service ignores render calls; detach it before fixture teardown.
            NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
            f.onOwner(() -> {
                set(f.runtime, "nativeVisible", true); set(f.runtime, "sessionStartId", startId);
                set(f.runtime, "phase", "starting"); set(f.runtime, "speech", f.speech);
                f.invoke("publish", new Class<?>[0]);
            });
            try {
                f.runtime.attached(service, f.runtime.snapshot().getLong("connectionGeneration"), startId);
                f.onOwner(() -> f.invoke("closeEvents", new Class<?>[0])); f.flush();
                assertSame(service, field(f.runtime, "service"));
                assertTrue((boolean) field(f.runtime, "sessionStarted"));
                assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget"));
                assertFalse(f.runtime.snapshot().getJSONObject("foreground").getBoolean("visible"));
                if (!preceding.equals("initial_context")) {
                    f.idleReplay(f.target, "new-session-reply");
                    if (preceding.equals("released")) assertNull(f.command("releaseRetainedVoiceTarget",
                        NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(f.runtime.snapshot()))));
                }
                f.foreground(viewed);
                JSONObject current = f.runtime.snapshot();
                if (preceding.equals("released")) {
                    assertEquals("A delayed initial context remembers the ordinary viewed destination after Next", viewed,
                        current.getJSONObject("retainedVoiceTarget").getString("threadId"));
                    assertEquals(viewed, NativeVoiceRuntimeService.notificationTarget(current).getString("threadId"));
                } else {
                    String expected = preceding.equals("playback") ? f.target : viewed;
                    assertEquals(expected, current.getJSONObject("retainedVoiceTarget").getString("threadId"));
                    f.runtime.nativeVisibility(false); f.flush();
                    assertEquals("The background destination survives service/context ordering", expected,
                        NativeVoiceRuntimeService.notificationTarget(f.runtime.snapshot()).getString("threadId"));
                }
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            } finally {
                f.runtime.detached(service); f.flush();
                assertNull("Fixture teardown must not finish an unbound Android service", field(f.runtime, "service"));
            }
        }
    }

    @Test public void restoringTheViewedDestinationPreservesBackgroundStartsAfterNextAndUnpinning() throws Exception {
        for (String restore : new String[] { "visible_next", "idle_unpin", "no_thread_next" }) for (String source : new String[] { "headset", "start" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                String viewed = UUID.randomUUID().toString(), spoken = UUID.randomUUID().toString();
                f.foreground(viewed); f.idleReplay(spoken, "retained-turn");
                JSONObject reply = f.runtime.snapshot();
                if (restore.equals("idle_unpin")) {
                    f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", true));
                    assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget"));
                    f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                } else {
                    if (restore.equals("no_thread_next")) f.foreground(null);
                    assertNull(f.command("releaseRetainedVoiceTarget",
                        NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(f.runtime.snapshot()))));
                    if (restore.equals("no_thread_next")) {
                        assertTrue("No-thread release remains empty until a viewed destination returns", f.runtime.snapshot().isNull("retainedVoiceTarget"));
                        f.foreground(viewed);
                    }
                }
                JSONObject restored = f.runtime.snapshot();
                assertEquals(viewed, restored.getJSONObject("retainedVoiceTarget").getString("threadId"));
                assertEquals(viewed, NativeVoiceRuntimeService.notificationTarget(restored).getString("threadId"));
                assertFalse("An ordinary viewed destination has no redundant Next", NativeVoiceRuntimeService.retainedIdleControls(restored));
                assertEquals(f.target, restored.getJSONObject("settings").getString("voiceThreadId"));
                // Controls captured for B cannot release or start the remembered A destination.
                for (String stale : new String[] { "start", "headset", "release", "headset_skip" }) f.capturedAction(stale, reply);
                f.flush(); assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());
                f.runtime.nativeVisibility(false); f.flush();
                assertEquals(viewed, NativeVoiceRuntimeService.notificationTarget(f.runtime.snapshot()).getString("threadId"));
                f.runtime.notificationAction(source); f.flush();
                assertEquals("Background Start must use the remembered viewed thread, not the saved default", viewed,
                    f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                JSONObject current = Fixture.inputContext(viewed);
                f.takeClientTarget(viewed).done(200, current, null); f.flush();
                assertTrue(f.speech.transcriptions.isEmpty());
                f.takeClientTarget(viewed).done(200, current, null); f.flush();
                assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void inputAutoListenRequiresTheVisibleThreadWhenTheCompletionArrives() throws Exception {
        for (String view : new String[] { "other", "none", "hidden", "paused" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("autoListen", true));
                f.policy(true, false, "speakThenListen");
                f.foreground(view.equals("other") ? UUID.randomUUID().toString() : f.target);
                if (view.equals("none")) f.foreground(null);
                if (view.equals("hidden")) assertNull(f.command("setForegroundContext", NativeVoiceJson.object(
                    "visible", false, "threadId", f.target, "composerAvailable", false)));
                if (view.equals("paused")) { f.runtime.nativeVisibility(false); f.flush(); }
                f.receiveReply("No silent recording", true);
                f.foreground(f.target);
                assertTrue(view, f.runtime.snapshot().isNull("active"));
                assertEquals(0, f.queued()); assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty());
                assertTrue(f.speech.transcriptions.isEmpty());
                String fresh = f.receiveReply("Now visible", true);
                assertNotNull(f.takeClientTarget(f.target));
                assertEquals(fresh, f.runtime.snapshot().getJSONObject("active").getString("id"));
            }
        }
    }

    @Test public void leavingDuringInputAutoListenPreparationFencesLateValidation() throws Exception {
        for (boolean held : new boolean[] { false, true }) for (boolean hide : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                RecognitionJob job = f.automaticBeforeAudio(held);
                f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                JSONObject current = f.automaticContext();
                job.ready(); NativeVoiceHttp.Result pending = f.takeClientTarget(f.target);
                String other = UUID.randomUUID().toString();
                if (hide) { f.runtime.nativeVisibility(false); f.flush(); }
                else f.foreground(other);
                assertEquals(hide ? f.target : other, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                f.foreground(f.target);
                pending.done(200, current, null); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertNull(field(f.runtime, "captureOwner")); assertNull(field(f.runtime, "retainedDictation"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void leavingInputThreadPreservesRecognitionButDoesNotOpenANewMicOnBlankSpeech() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String request = f.automaticRecognizing(false);
            Object original = field(f.runtime, "active");
            f.foreground(UUID.randomUUID().toString());
            f.settings(NativeVoiceJson.object("recognitionCues", true));
            assertSame(original, field(f.runtime, "active"));
            assertEquals("recognizing", f.runtime.snapshot().getString("phase"));
            f.result(request, false, "", false, "empty_transcript");
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty());
            assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void switchingToInputStopsReplayAndDropsUnseenFollowups() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.foreground(null);
            f.settings(NativeVoiceJson.object("autoListen", true)); f.policy(true, false, "speakThenListen");
            f.replay(false, f.target, "first", "Explicit playback");
            SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(job);
            f.receiveReply("Unseen answer", true); assertEquals(1, f.queued());
            f.settings(NativeVoiceJson.object("audioMode", "input"));
            f.foreground(f.target);
            assertTrue(job.cancelled); assertEquals(0, f.queued()); assertTrue(f.contexts.isEmpty());
        }
    }

    @Test public void leavingInputThreadRetiresSilentFollowupButPreservesExplicitPlayback() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input"); f.foreground(f.target);
            f.settings(NativeVoiceJson.object("autoListen", true)); f.policy(true, false, "speakThenListen");
            f.replay(false, f.target, "first", "Explicit playback");
            SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(job);
            f.receiveReply("Silent follow-up", true);
            f.replay(false, f.target, "second", "Another replay");
            assertEquals(2, f.queued()); assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getInt("audibleCount"));
            f.foreground(UUID.randomUUID().toString()); f.foreground(f.target);
            assertEquals(1, f.queued()); assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getInt("audibleCount"));
            assertNull(f.command("skipCurrentPlayback", new JSONObject()));
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
            assertEquals("Another replay", next.text);
            assertTrue(f.contexts.isEmpty());
        }
    }

    @Test public void silentFollowupRetainsItsDestinationOnlyAfterValidationAcceptsIt() throws Exception {
        for (boolean accepted : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                String spoken = UUID.randomUUID().toString(), destination = UUID.randomUUID().toString();
                f.foreground(destination);
                f.idleReplay(f.target, "retained-turn");
                JSONObject retained = f.runtime.snapshot().getJSONObject("retainedVoiceTarget");
                f.settings(NativeVoiceJson.object("autoListen", true)); f.policy(true, false, "speakThenListen");
                f.receiveFollowupNotice(spoken, destination);
                JSONObject pending = f.runtime.snapshot();
                assertEquals("validating", pending.getString("phase"));
                assertEquals(retained.getString("threadId"), pending.getJSONObject("retainedVoiceTarget").getString("threadId"));
                assertEquals(retained.getString("threadTitle"), pending.getJSONObject("retainedVoiceTarget").getString("threadTitle"));
                assertEquals(retained.getLong("revision") + 1, retainedRevision(pending));
                assertTrue("Manual-mode completion notices do not speak", f.speech.speechRequests.isEmpty());
                JSONObject current = Fixture.inputContext(destination);
                NativeVoiceJson.put(current, "automaticListenEligible", accepted);
                NativeVoiceJson.put(current, "activityToken", "historical-notice-epoch");
                NativeVoiceJson.put(current, "sourceTurnId", "notice-turn");
                f.takeClientTarget(destination).done(200, current, null); f.flush();
                JSONObject validated = f.runtime.snapshot();
                if (accepted) {
                    assertEquals(destination, validated.getJSONObject("retainedVoiceTarget").getString("threadId"));
                    assertEquals("Current server title", validated.getJSONObject("retainedVoiceTarget").getString("threadTitle"));
                    f.takeClientTarget(destination).done(200, current, null); f.flush();
                    assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                } else {
                    assertEquals("idle", validated.getString("phase")); assertTrue(validated.isNull("active"));
                    assertEquals(pending.getJSONObject("retainedVoiceTarget").toString(), validated.getJSONObject("retainedVoiceTarget").toString());
                    assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.contexts.isEmpty());
                }
                assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void unpinningFollowupsRetainsOnlySpokenOrAcceptedDestinations() throws Exception {
        for (boolean spoken : new boolean[] { false, true }) for (String transition : new String[] {
            "unpin_before_reject", "unpin_before_accept", "unpin_after_accept"
        }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice(spoken ? "speak" : "input"); f.settings(NativeVoiceJson.object("autoListen", true));
                f.policy(true, false, "speakThenListen");
                String noticeThread = UUID.randomUUID().toString(), destination = UUID.randomUUID().toString();
                if (!spoken) f.foreground(destination);
                f.receiveFollowupNotice(noticeThread, destination);
                if (spoken) {
                    SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
                    f.runtime.drained(reply.id); f.flush();
                } else assertTrue(f.speech.speechRequests.isEmpty());
                assertEquals("validating", f.runtime.snapshot().getString("phase"));
                assertTrue("Pinning suppresses retention", f.runtime.snapshot().isNull("retainedVoiceTarget"));
                boolean unpinBefore = !transition.equals("unpin_after_accept"), accepted = !transition.equals("unpin_before_reject");
                if (unpinBefore) {
                    f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                    JSONObject pending = f.runtime.snapshot().optJSONObject("retainedVoiceTarget");
                    if (spoken) { assertNotNull(pending); assertEquals(noticeThread, pending.getString("threadId")); }
                    else assertNull("A silent proposed destination has not been accepted", pending);
                }
                JSONObject current = Fixture.inputContext(destination);
                NativeVoiceJson.put(current, "automaticListenEligible", accepted);
                NativeVoiceJson.put(current, "activityToken", "historical-notice-epoch");
                NativeVoiceJson.put(current, "sourceTurnId", "notice-turn");
                f.takeClientTarget(destination).done(200, current, null); f.flush();
                if (!unpinBefore) {
                    assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget"));
                    f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                }
                JSONObject retained = f.runtime.snapshot().optJSONObject("retainedVoiceTarget");
                if (accepted) {
                    assertNotNull(retained); assertEquals(destination, retained.getString("threadId"));
                    assertEquals("Current server title", retained.getString("threadTitle"));
                    f.takeClientTarget(destination).done(200, current, null); f.flush();
                    assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                } else {
                    assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
                    assertNotNull(retained);
                    if (spoken) assertEquals(noticeThread, retained.getString("threadId"));
                    else {
                        // Returning to idle restores the visible route, without the rejected server title.
                        assertEquals(destination, retained.getString("threadId"));
                        assertTrue(retained.isNull("threadTitle"));
                    }
                }
                assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void retainedVoiceTargetFollowsValidatedAutomaticDestinationRetargetAndCurrentServerTitle() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false, "autoListen", true));
            f.foreground(UUID.randomUUID().toString());
            f.policy(true, false, "speakThenListen");
            String spoken = UUID.randomUUID().toString(), destination = UUID.randomUUID().toString(), retargeted = UUID.randomUUID().toString();
            f.receiveFollowupNotice(spoken, destination);
            SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
            assertEquals(spoken, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            f.runtime.drained(reply.id); f.flush();
            JSONObject current = Fixture.inputContext(destination);
            NativeVoiceJson.put(current, "automaticListenEligible", true); NativeVoiceJson.put(current, "activityToken", "historical-notice-epoch");
            NativeVoiceJson.put(current, "sourceTurnId", "notice-turn"); NativeVoiceJson.put(current, "threadTitle", "x".repeat(511) + "\ud83d\ude80");
            f.takeClientTarget(destination).done(200, current, null); f.flush();
            assertEquals(destination, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals("x".repeat(511), f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadTitle"));
            f.takeClientTarget(destination).done(200, current, null); f.flush();
            RecognitionJob capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
            f.runtime.captureStarted(capture.captureId); f.flush();
            assertNull(f.command("retargetActiveRecognition", NativeVoiceJson.object("threadId", retargeted, "threadTitle", "Retargeted")));
            JSONObject retargetState = f.runtime.snapshot();
            assertEquals(retargeted, retargetState.getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals("Retargeted", retargetState.getJSONObject("retainedVoiceTarget").getString("threadTitle"));
            assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            assertEquals(retargetState.getJSONObject("retainedVoiceTarget").toString(), f.runtime.snapshot().getJSONObject("retainedVoiceTarget").toString());
            // A client-supplied stale display title is replaced by authoritative current metadata, even with announcements off.
            assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", retargeted, "threadTitle", "Old title")));
            current = Fixture.inputContext(retargeted); NativeVoiceJson.put(current, "threadTitle", "  Renamed destination  ");
            f.takeClientTarget(retargeted).done(200, current, null); f.flush();
            f.takeClientTarget(retargeted).done(200, current, null); f.flush();
            assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
            assertEquals("Renamed destination", f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadTitle"));
            assertTrue(f.speech.speechRequests.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void everyManualStartFollowsTheViewedDestinationEvenAfterBackgroundingWithoutADefault() throws Exception {
        for (boolean background : new boolean[] { false, true }) for (String source : new String[] { "app", "explicit_app", "headset", "start" }) for (boolean announce : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false, "voiceThreadId", null, "announceRecordingThread", announce));
                f.idleReplay(f.target, "retained-turn");
                JSONObject oldControls = f.runtime.snapshot();
                String viewed = UUID.randomUUID().toString(); f.foreground(viewed);
                assertEquals(viewed, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                assertTrue(f.runtime.snapshot().getLong("idleTargetRevision") > oldControls.getLong("idleTargetRevision"));
                f.capturedAction("headset", oldControls); f.flush();
                assertTrue("Old controls cannot start the previous destination", f.runtime.snapshot().isNull("active"));
                if (background) { f.runtime.nativeVisibility(false); f.flush(); }
                if (source.endsWith("app")) assertNull(f.command("startManualListen", source.equals("app") ? new JSONObject()
                    : NativeVoiceJson.object("threadId", f.target, "threadTitle", "Retained selection")));
                else { f.runtime.notificationAction(source); f.flush(); }
                String destination = source.equals("explicit_app") ? f.target : viewed;
                assertEquals(destination, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                JSONObject current = Fixture.inputContext(destination);
                f.takeClientTarget(destination).done(200, current, null); f.flush();
                if (announce && !source.endsWith("app")) {
                    SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
                    assertEquals("Replying to Current server title.", announcement.text); f.runtime.drained(announcement.id); f.flush();
                }
                if (background && !source.equals("explicit_app") || announce && !source.endsWith("app")) {
                    f.takeClientTarget(destination).done(200, current, null); f.flush();
                }
                RecognitionJob recording = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(recording);
                f.runtime.captureStarted(recording.captureId); f.flush();
                assertEquals("Current server title", f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadTitle"));
                assertTrue(f.runtime.snapshot().isNull("nextRecordingTarget"));
                assertTrue(f.runtime.snapshot().getJSONObject("settings").isNull("voiceThreadId"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.speechRequests.isEmpty()); assertEquals(0, f.inputAttempts.get());
                f.foreground(UUID.randomUUID().toString());
                assertEquals("Browsing cannot retarget an active recording", destination,
                    f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            }
        }
    }

    @Test public void retainedStartRevalidatesManualAuthorityWithoutRequiringClientRegistration() throws Exception {
        for (boolean announce : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false, "announceRecordingThread", announce));
            f.idleReplay(f.target, "retained-turn"); f.onOwner(f.runtime::clientDisconnected);
            f.runtime.notificationAction("headset"); f.flush();
            JSONObject current = Fixture.inputContext(f.target);
            NativeVoiceJson.put(current, "authority", "unavailable"); NativeVoiceJson.put(current, "runState", null);
            f.takeClientTarget(f.target).done(200, current, null); f.flush();
            if (announce) {
                SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
                f.runtime.drained(announcement.id); f.flush();
            }
            f.takeClientTarget(f.target).done(200, current, null); f.flush();
            f.synthetic = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(f.synthetic);
            assertTrue(f.runtime.snapshot().isNull("clientConnectionToken"));
            f.result(f.synthetic.captureId, true, "Retained thread reply");
            assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.receiptReads.get());
            JSONObject journal = f.store.journal(f.binding).getJSONObject(0);
            assertEquals("prepared", journal.getString("stage")); assertEquals(f.target, journal.getString("threadId"));
            f.onOwner(() -> f.runtime.clientRegistered(f.request.getJSONObject("origin").getString("clientId"), "renewed-client-token")); f.flush();
            NativeVoiceHttp.Result input = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(input);
            assertEquals(1, f.inputAttempts.get()); assertEquals(journal.getString("mutationId"), f.lastRequest.get().getString("mutationId"));
            JSONObject receipt = f.receipt("queued"); NativeVoiceJson.put(receipt, "mutationId", journal.getString("mutationId"));
            input.done(200, receipt, null); f.flush();
            assertEquals(1, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void unavailableRetainedTargetsFailWithoutFallbackAndRemainReleasable() throws Exception {
        for (boolean background : new boolean[] { false, true }) for (String source : new String[] { "app", "headset", "start" }) for (String failure : new String[] { "deleted", "unwritable", "changed_epoch" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false, "recognitionCues", true));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                String retained = UUID.randomUUID().toString(), viewed = UUID.randomUUID().toString();
                f.foreground(viewed);
                if (background) { f.runtime.nativeVisibility(false); f.flush(); }
                f.idleReplay(retained, "retained-turn");
                if (source.equals("app")) assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", retained)));
                else { f.runtime.notificationAction(source); f.flush(); }
                NativeVoiceHttp.Result validation = f.takeClientTarget(retained); JSONObject current = Fixture.inputContext(retained);
                if (failure.equals("deleted")) validation.done(404, null, null);
                else if (failure.equals("unwritable")) { NativeVoiceJson.put(current, "manualListenStatus", "unavailable"); validation.done(200, current, null); }
                else {
                    validation.done(200, current, null); f.flush(); Cue cue = f.cue(NativeVoiceCue.Kind.START);
                    f.runtime.drained(cue.id); f.flush(); NativeVoiceJson.put(current, "activityToken", "newer-epoch");
                    f.takeClientTarget(retained).done(200, current, null);
                }
                f.flush(); JSONObject idle = f.runtime.snapshot();
                assertTrue(idle.isNull("active")); assertEquals(retained, idle.getJSONObject("retainedVoiceTarget").getString("threadId"));
                assertTrue(idle.getJSONObject("actions").getBoolean("canReleaseRetainedTarget"));
                assertEquals("target_unavailable", f.lastError().getString("code"));
                assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
                assertNull(f.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(idle))));
                if (background) assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget"));
                else assertEquals(viewed, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                if (source.equals("app")) assertNull(f.command("startManualListen", new JSONObject()));
                else { f.runtime.notificationAction(source); f.flush(); }
                String destination = background ? f.target : viewed;
                assertEquals(destination, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                assertNotNull(f.takeClientTarget(destination));
            }
        }
    }

    @Test public void retainedReleaseFencesActiveAndSuccessorInteractionsAndPreservesExplicitPendingSelection() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            f.idleReplay(f.target, "first-turn"); JSONObject before = f.runtime.snapshot();
            String pending = UUID.randomUUID().toString();
            assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", pending, "threadTitle", "Pending choice")));
            assertEquals("invalid_expectedRetainedRevision", f.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", -1)));
            AsyncCommand wrongGeneration = new AsyncCommand();
            f.runtime.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(before)), true,
                before.getLong("connectionGeneration") + 1, wrongGeneration);
            assertEquals("connection_changed", wrongGeneration.await());
            f.replay(false, f.target, "same-thread-new-turn", "New reply");
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
            assertNull(f.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(before))));
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canReleaseRetainedTarget"));
            f.runtime.drained(next.id); f.flush(); JSONObject successor = f.runtime.snapshot();
            assertTrue(retainedRevision(successor) > retainedRevision(before));
            assertNull(f.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(before))));
            assertEquals(successor.getJSONObject("retainedVoiceTarget").toString(), f.runtime.snapshot().getJSONObject("retainedVoiceTarget").toString());
            assertNull(f.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(successor))));
            assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget"));
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canReleaseRetainedTarget"));
            assertEquals(pending, f.runtime.snapshot().getJSONObject("nextRecordingTarget").getString("threadId"));
            assertNull(f.command("startManualListen", new JSONObject()));
            assertEquals(pending, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void idleNotificationAndHeadsetControlsRejectTargetAndActivationAbaChanges() throws Exception {
        for (String change : new String[] { "same_thread", "threadless", "default", "pin", "release", "session" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                f.idleReplay(f.target, "first-turn"); JSONObject captured = f.runtime.snapshot();
                if (change.equals("same_thread")) f.idleReplay(f.target, "second-turn");
                else if (change.equals("threadless")) {
                    f.policy(true, false, "speak"); f.receiveThreadlessNotice();
                    SpeechJob notice = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(notice);
                    assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                    f.runtime.drained(notice.id); f.flush();
                } else if (change.equals("default")) {
                    f.settings(NativeVoiceJson.object("voiceThreadId", UUID.randomUUID().toString()));
                    f.settings(NativeVoiceJson.object("voiceThreadId", f.target));
                } else if (change.equals("pin")) {
                    f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", true)); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
                    f.idleReplay(f.target, "after-unpin");
                } else if (change.equals("release")) {
                    assertNull(f.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(captured))));
                    f.idleReplay(f.target, "after-release");
                } else {
                    f.onOwner(() -> f.invoke("stopSession", new Class<?>[0])); f.readyClientVoice("speak");
                    f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false)); f.idleReplay(f.target, "new-session");
                }
                JSONObject successor = f.runtime.snapshot();
                assertTrue(successor.isNull("active")); assertTrue(successor.getLong("idleTargetRevision") > captured.getLong("idleTargetRevision"));
                assertTrue(retainedRevision(successor) > retainedRevision(captured));
                for (String action : new String[] { "start", "headset", "release", "headset_skip" }) f.capturedAction(action, captured);
                f.flush();
                assertTrue(change, f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());
                assertEquals(successor.getJSONObject("retainedVoiceTarget").toString(), f.runtime.snapshot().getJSONObject("retainedVoiceTarget").toString());
                assertNull(f.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(captured))));
                assertFalse(f.runtime.snapshot().isNull("retainedVoiceTarget"));
                // A current dedicated idle Next still releases retention without starting or sending anything.
                f.runtime.notificationAction(change.equals("threadless") ? "release" : "headset_skip"); f.flush();
                assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget")); assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void pinningClearsRetentionAndUnpinningSeedsTheCurrentPlaybackOrRecordingTarget() throws Exception {
        for (String phase : new String[] { "playback", "recording" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            String current = UUID.randomUUID().toString();
            if (phase.equals("playback")) {
                f.replay(false, current, "current-turn", "Current reply"); assertNotNull(f.speech.speechRequests.poll(10, TimeUnit.SECONDS));
            } else {
                assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", current, "threadTitle", "Current target")));
                f.takeClientTarget(current).done(200, Fixture.inputContext(current), null); f.flush();
                assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
            }
            f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", true));
            assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget"));
            f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            assertEquals(current, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            assertEquals(current, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", true)); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            assertTrue("Unpinning idle cannot resurrect an older session target", f.runtime.snapshot().isNull("retainedVoiceTarget"));
        }
    }

    @Test public void retainedTargetTeardownFencesLateValidationCallbacks() throws Exception {
        for (String teardown : new String[] { "off", "disconnect", "stop_session", "detach" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false, "announceRecordingThread", true));
            assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", f.target)));
            NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            if (teardown.equals("off")) f.settings(NativeVoiceJson.object("audioMode", "off"));
            else if (teardown.equals("disconnect")) assertNull(f.command("disconnect", new JSONObject()));
            else if (teardown.equals("stop_session")) f.onOwner(() -> f.invoke("stopSession", new Class<?>[0]));
            else {
                NativeVoiceRuntimeService service = new NativeVoiceRuntimeService(); f.onOwner(() -> set(f.runtime, "service", service));
                f.runtime.detached(service); f.flush();
            }
            validation.done(200, Fixture.inputContext(f.target), null); f.flush();
            assertTrue(teardown, f.runtime.snapshot().isNull("retainedVoiceTarget"));
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canReleaseRetainedTarget"));
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void connectionIdentityChangeDropsRetainedTargetAndFencesOldCallbacksAndIdleControls() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false));
            f.idleReplay(f.target, "old-identity-turn"); JSONObject captured = f.runtime.snapshot();
            assertNull(f.command("startManualListen", new JSONObject())); NativeVoiceHttp.Result oldValidation = f.takeClientTarget(f.target);
            String nextIdentity = "b".repeat(64);
            AsyncCommand switched = f.beginCommand("setConnection", NativeVoiceJson.object("profileId", f.profile, "serverOrigin", f.origin, "identity", nextIdentity));
            NativeVoiceHttp.Result authentication = f.authentications.poll(10, TimeUnit.SECONDS); assertNotNull(authentication); f.flush();
            assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget")); assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.runtime.snapshot().getLong("connectionGeneration") > captured.getLong("connectionGeneration"));
            oldValidation.done(200, Fixture.inputContext(f.target), null); f.capturedAction("start", captured); f.capturedAction("headset_skip", captured); f.flush();
            assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget")); assertTrue(f.runtime.snapshot().isNull("active"));
            authentication.done(200, NativeVoiceJson.object("required", false, "authenticated", true, "navigationNamespace", nextIdentity), null); f.flush();
            NativeVoiceHttp.Result session = f.sessions.poll(10, TimeUnit.SECONDS); assertNotNull(session); f.refreshed(session);
            assertNull(switched.await()); f.flush();
            assertEquals(nextIdentity, f.runtime.snapshot().getString("identity")); assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget"));
            AsyncCommand oldRelease = new AsyncCommand();
            f.runtime.command("releaseRetainedVoiceTarget", NativeVoiceJson.object("expectedRetainedRevision", retainedRevision(captured)), true,
                captured.getLong("connectionGeneration"), oldRelease);
            assertEquals("connection_changed", oldRelease.await());
            oldValidation.done(200, Fixture.inputContext(f.target), null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("retainedVoiceTarget")); assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void backgroundClientSwitchRequiresListenAndAnExistingReadySession() throws Exception {
        for (String gate : new String[] { "no_listen", "off", "service", "credential", "registration", "expired" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input");
                if (gate.equals("off")) f.settings(NativeVoiceJson.object("audioMode", "off"));
                f.onOwner(() -> {
                    if (gate.equals("service")) set(f.runtime, "sessionStarted", false);
                    if (gate.equals("credential")) set(f.runtime, "speechCredential", null);
                    if (gate.equals("registration")) set(f.runtime, "clientConnectionToken", null);
                });
                JSONObject command = f.clientSwitch(UUID.randomUUID().toString(), !gate.equals("no_listen"));
                if (gate.equals("expired")) NativeVoiceJson.put(command, "expiresAt", 0);
                JSONObject result = f.clientCommand(command);
                assertEquals(gate, "noop", result.getString("status"));
                String reason = gate.equals("no_listen") ? "client_in_background" : gate.equals("off") ? "voice_off"
                    : gate.equals("expired") ? "expired" : "voice_not_ready";
                assertEquals(gate, reason, result.getString("reason"));
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());
                assertTrue(f.speech.transcriptions.isEmpty()); assertNull(field(f.runtime, "sessionStartId"));
                assertEquals(gate.equals("off") ? "off" : "input", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
            }
        }
    }

    @Test public void backgroundClientSwitchUsesExactTargetWithoutNavigatingOnResume() throws Exception {
        for (String mode : new String[] { "input", "speak" }) for (boolean resumeBeforeSettlement : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice(mode);
                // Exercise held and ordinary startup in both audio modes and across both resume timings.
                boolean held = mode.equals("input") == resumeBeforeSettlement;
                f.settings(NativeVoiceJson.object("keepListeningByDefault", held));
                f.runtime.unobserve(f.submissionObserver);
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                JSONObject accepted = f.clientCommand(command);
                assertEquals("accepted", accepted.getString("status"));
                assertEquals("voice_only_after_turn_completion_and_playback", accepted.getString("reason"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.runtime.snapshot().isNull("active"));
                if (resumeBeforeSettlement) { f.runtime.observe(f.submissionObserver); f.foreground(f.target); }
                assertEquals("accepted", f.settleClientSwitch(command, null).getString("status"));
                f.completeClientTarget(target); f.flushEvents();
                JSONObject state = f.runtime.snapshot();
                assertEquals(target, state.getJSONObject("active").getString("recognitionThreadId"));
                assertEquals("Current server title", state.getJSONObject("active").getString("recognitionThreadTitle"));
                JSONObject recording = state.getJSONObject("active").getJSONObject("recording");
                assertEquals(held, recording.getBoolean("keepListening"));
                f.onStore(() -> {
                    NativeDictationStore.Recording durable = f.dictations.get(f.binding, recording.getString("id"));
                    assertEquals(held, durable.adopted); assertEquals(held, durable.keepListening);
                    assertEquals(target, durable.threadId); assertEquals(0, durable.acceptedSamples);
                });
                assertFalse(state.getJSONObject("settings").getBoolean("autoListen"));
                assertEquals(f.target, state.getJSONObject("settings").getString("voiceThreadId"));
                assertTrue(f.openThreads.isEmpty());
                if (!resumeBeforeSettlement) { f.runtime.observe(f.submissionObserver); f.foreground(f.target); }
                f.flushEvents();
                assertEquals(f.target, f.runtime.snapshot().getJSONObject("foreground").getString("threadId"));
                assertEquals(target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                assertTrue("Returning to the app must not replay navigation", f.openThreads.isEmpty());
                assertEquals("noop", f.settleClientSwitch(command, null).getString("status"));
                assertTrue("Settlement cannot start a second recording", f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void backgroundClientSwitchWaitsForSourceSettlementAndReplyPlaybackInEitherOrder() throws Exception {
        for (boolean drainFirst : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true));
                String reply = f.clientReply();
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status"));
                assertFalse("The explicit destination replaces automatic follow-up to the source", (boolean) field(field(f.runtime, "active"), "followUp"));
                if (drainFirst) { f.runtime.drained(reply); f.flush(); }
                else assertEquals("accepted", f.settleClientSwitch(command, reply).getString("status"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                if (drainFirst) assertEquals("accepted", f.settleClientSwitch(command, reply).getString("status"));
                else { f.runtime.drained(reply); f.flush(); }
                f.completeClientTarget(target);
                assertTrue("Only the destination was validated", f.contexts.isEmpty());
                assertTrue(f.openThreads.isEmpty());
            }
        }
    }

    @Test public void backgroundClientSwitchCannotReplaceBusyOrSavedRecording() throws Exception {
        for (boolean saved : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input");
                if (saved) f.savedRecording(false, true, false);
                else {
                    assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", f.target)));
                    f.completeClientTarget(f.target);
                }
                JSONObject before = f.runtime.snapshot();
                JSONObject result = f.clientCommand(f.clientSwitch(UUID.randomUUID().toString(), true));
                assertEquals("noop", result.getString("status"));
                assertEquals(saved ? "saved_recording_pending" : "voice_busy", result.getString("reason"));
                assertEquals(before.opt("active").toString(), f.runtime.snapshot().opt("active").toString());
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void backgroundClientSwitchRechecksBusyAndSavedStateAtSettlement() throws Exception {
        for (String blocker : new String[] { "busy", "saved", "held_slot" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speak");
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status"));
                String queued = null; SpeechJob playback = null;
                NativeDictationStore.Recording saved = null;
                if (blocker.equals("busy")) {
                    queued = f.receiveReply(); playback = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(playback);
                } else {
                    saved = f.savedRecording(blocker.equals("held_slot"), blocker.equals("saved"), blocker.equals("held_slot"));
                    if (blocker.equals("held_slot")) {
                        NativeDictationStore.Recording record = saved;
                        AtomicReference<NativeDictationStore.Recording> handedOff = new AtomicReference<>();
                        f.onStore(() -> {
                            f.dictations.saveFinalRequest(f.binding, record.id, NativeVoiceJson.object("mutationId", record.mutationId, "text", record.text,
                                "origin", NativeVoiceJson.object("clientId", f.request.getJSONObject("origin").getString("clientId")),
                                "runningPolicy", NativeVoiceJson.object("mode", "queue")));
                            handedOff.set(f.dictations.markHandedOff(f.binding, record.id));
                        });
                        f.onOwner(() -> set(f.runtime, "retainedDictation", handedOff.get()));
                        f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
                    }
                }
                assertEquals("accepted", f.settleClientSwitch(command, null).getString("status")); f.flushEvents();
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.openThreads.isEmpty());
                if (blocker.equals("busy")) {
                    assertEquals(queued, f.runtime.snapshot().getJSONObject("active").getString("id"));
                    assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                    assertTrue(f.stagedClientActions().contains(command.getString("id")));
                    f.runtime.drained(playback.id); f.flush(); f.completeClientTarget(target);
                    assertTrue(f.stagedClientActions().isEmpty());
                } else {
                    assertTrue(f.runtime.snapshot().isNull("active"));
                    assertEquals(saved.id, f.runtime.snapshot().getJSONObject("recordingRecovery").getString("recordingId"));
                    if (blocker.equals("held_slot")) assertEquals("saved_recording_pending", f.lastError().getString("code"));
                    else assertEquals("Blocked dictation quietly retires pending actions", 0, f.runtime.snapshot().getJSONArray("errors").length());
                }
            }
        }
    }

    private static final String OPENING = "Here is the first spoken sentence.";
    private static final String NEXT_SENTENCE = "Here is the next spoken sentence.";

    @Test public void earlySpeechOwnsOnePositionWhileWaitingAndSealsWithoutRepeating() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice();
            String id = "abba".repeat(16);
            String firstSentence = "It passed.", next = " All four checks passed.", opening = firstSentence + next;
            f.earlySpan(id, 0, 0, firstSentence);
            assertTrue(f.speech.speechRequests.isEmpty());
            f.earlySpan(id, 1, firstSentence.length(), next);
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            assertEquals(opening, first.text); assertEquals(0, f.queued());
            f.runtime.playbackSubmitted(first.id); f.runtime.drained(first.id); f.flush();
            JSONObject waiting = f.runtime.snapshot();
            assertEquals("waiting_for_reply_text", waiting.getString("phase"));
            assertEquals(id, waiting.getJSONObject("active").getString("id"));
            assertTrue(waiting.getJSONObject("actions").getBoolean("canSkip"));
            assertTrue(f.speech.transcriptions.isEmpty());
            f.receiveReply("Other reply.", false); assertEquals(1, f.queued());
            String secondGroup = " Six more words follow this opening.";
            f.earlySpan(id, 2, opening.length(), secondGroup);
            SpeechJob more = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(more);
            assertEquals(secondGroup.trim(), more.text); assertEquals(1, f.queued());
            f.earlyTerminal(id, opening + secondGroup + " Tail."); f.runtime.drained(more.id); f.flush();
            SpeechJob tail = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull(tail); assertEquals("Tail.", tail.text); assertEquals(id, f.runtime.snapshot().getJSONObject("active").getString("id"));
            f.runtime.drained(tail.id); f.flush();
            SpeechJob other = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull(other); assertEquals("Other reply.", other.text); assertEquals(0, f.queued());
        }
    }
    @Test public void itemDonePlaysBothShortSentencesInOneRequestThroughTheTerminalHandoff() throws Exception {
        for (String event : new String[]{"turn.completed", "turn.progress"}) try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress");
            String id = "caba".repeat(16), first = "Yes.", rest = " This is a test.";
            f.earlySpan(id, event, "final-item", 0, 0, first);
            assertEquals("waiting_for_reply_text", f.runtime.snapshot().getString("phase"));
            f.earlySpan(id, event, "final-item", 1, first.length(), rest);
            assertTrue(f.speech.speechRequests.isEmpty());
            JSONObject marker = f.earlyFrame(id, "yield", 2); NativeVoiceJson.put(marker, "reason", "item_done");
            f.wire(NativeVoiceSse.EARLY_REPLY, marker);
            SpeechJob one = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(one);
            assertEquals(first + rest, one.text);
            f.runtime.playbackSubmitted(one.id); f.flush();
            if (event.equals("turn.progress")) f.itemNotice(event, id, "final-item", first + rest);
            else f.earlyTerminal(id, first + rest);
            assertFalse(one.cancelled);
            assertEquals(id, f.runtime.snapshot().getJSONObject("active").getString("id"));
            f.runtime.drained(one.id); f.flush();
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.runtime.snapshot().isNull("active"));
        }
    }
    @Test public void earlyCommentaryRespectsItsOwnPolicyAndPlaysTheMatchingRemainderOnce() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("autoListen", true));
            String id = "bada".repeat(16);
            f.earlySpan(id, "turn.progress", "comment", 0, 0, OPENING);
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.runtime.snapshot().isNull("active"));
            f.policy(true, false, "none", new JSONArray(), "turn.progress");
            f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "none"));
            f.earlySpan(id, "turn.progress", "comment", 0, 0, OPENING);
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.runtime.snapshot().isNull("active"));
            f.settings(NativeVoiceJson.object("audioMode", "input", "announceEvents", false, "readAloud", "messages"));
            f.earlySpan(id, "turn.progress", "comment", 0, 0, OPENING);
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.runtime.snapshot().isNull("active"));
            f.settings(NativeVoiceJson.object("audioMode", "speak"));
            f.earlySpan(id, "turn.progress", "comment", 0, 0, OPENING);
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            assertEquals(OPENING, first.text);
            assertEquals("turn.progress", f.runtime.snapshot().getJSONObject("active").getString("eventKind"));
            f.runtime.playbackSubmitted(first.id); f.runtime.drained(first.id); f.flush();
            f.itemNotice("turn.progress", id, "comment", OPENING + " **Tail.**");
            SpeechJob tail = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(tail);
            assertEquals("Tail.", tail.text);
            f.runtime.drained(tail.id); f.flush();
            f.itemNotice("turn.progress", id, "comment", OPENING + " **Tail.**");
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.contexts.isEmpty());
        }
    }
    @Test public void staleEarlyAndOrdinaryProgressKeepTheDeferredSwitchUntilFinalPlaybackDrains() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.foreground(f.target);
            f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress");
            String event = "turn.progress", id = "baba".repeat(16), finalId = "ffff".repeat(16);
            JSONObject command = f.clientSwitch(UUID.randomUUID().toString(), false);
            NativeVoiceJson.put(command, "sourceTurnId", "early-turn");
            assertEquals("accepted", f.clientCommand(command).getString("status"));
            f.holdPlaybackValidation = true;
            JSONObject stale = Fixture.inputContext(f.target); NativeVoiceJson.put(stale, "userInputRevision", 1);
            f.earlySpan(id, event, "comment", 0, 0, OPENING);
            f.takeClientTarget(f.target).done(200, stale, null); f.flush();
            f.itemNotice(event, id, "comment", OPENING + " Tail.");
            f.takeClientTarget(f.target).done(200, stale, null); f.flush();
            f.itemNotice(event, "acac".repeat(16), "ordinary", "Other.");
            f.takeClientTarget(f.target).done(200, stale, null); f.flush();
            assertTrue(f.stagedClientActions().contains(command.getString("id")));
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.openThreads.isEmpty());
            f.holdPlaybackValidation = false;
            f.earlyTerminal(finalId, "Final.");
            assertEquals("accepted", f.settleClientSwitch(command, finalId).getString("status"));
            SpeechJob finalSpeech = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(finalSpeech);
            assertTrue(f.contexts.isEmpty()); assertTrue(f.openThreads.isEmpty());
            f.runtime.drained(finalSpeech.id); f.flush();
            String destination = command.getString("threadId");
            f.takeClientTarget(destination).done(200, Fixture.inputContext(destination), null); f.flushEvents();
            JSONObject opened = f.openThreads.poll(10, TimeUnit.SECONDS); assertNotNull(opened);
            assertEquals(destination, opened.getString("threadId"));
        }
    }
    @Test public void parkingCancelsAnEarlyProgressAnnouncementAndSelectivelyRemovesQueuedProgress() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "messages"));
            f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress", "turn.partial");
            String openingId = "abba".repeat(16);
            f.earlySpan(openingId, "turn.progress", "opening", 0, 0, OPENING);
            SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull(announcement); assertEquals("Agent progress\n\nEarly", announcement.text);
            f.itemNotice("turn.progress", "cccc".repeat(16), "ordinary", "Old progress.");
            f.earlySpan("bbbb".repeat(16), "turn.progress", "buffered", 0, 0, NEXT_SENTENCE);
            f.itemNotice("turn.partial", "dddd".repeat(16), "partial", "Partial answer.");
            assertEquals(3, f.queued());
            f.wire("progress_parked", NativeVoiceJson.object("threadId", UUID.randomUUID().toString(), "progressParkRevision", 1));
            assertFalse(announcement.cancelled); assertEquals(3, f.queued());
            f.wire("progress_parked", NativeVoiceJson.object("threadId", f.target, "progressParkRevision", 1));
            assertTrue(announcement.cancelled); assertEquals(0, f.queued());
            SpeechJob partial = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull(partial); assertTrue(partial.text.contains("Partial answer."));
            f.runtime.drained(partial.id); f.flush();
            assertTrue(f.speech.speechRequests.isEmpty());
        }
    }

    @Test public void parkDuringTerminalPreflightRetiresTheSealedShortProgressSpool() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "messages"));
            f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress");
            String id = "aafa".repeat(16), text = "Yes. This is a test.";
            f.earlySpan(id, "turn.progress", "comment", 0, 0, "Yes.");
            SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
            assertEquals("Agent progress\n\nEarly", announcement.text);
            f.earlySpan(id, "turn.progress", "comment", 1, 4, text.substring(4));
            JSONObject closed = f.earlyFrame(id, "yield", 2);
            NativeVoiceJson.put(closed, "itemId", "comment"); NativeVoiceJson.put(closed, "reason", "item_done");
            f.wire(NativeVoiceSse.EARLY_REPLY, closed);
            SpeechJob preview = f.stageNextWhilePlaying(); assertEquals(text, preview.text);
            preview.listener.pcm(preview.id, 24000, new byte[9600]);
            f.holdPlaybackValidation = true;
            f.itemNotice("turn.progress", id, "comment", text);
            announcement.listener.pcm(announcement.id, 24000, new byte[9600]); announcement.listener.completed(announcement.id);
            NativeVoiceHttp.Result preflight = f.takeClientTarget(f.target);
            Object active = field(f.runtime, "active");
            assertNull(field(active, "ttsId")); assertEquals(preview.id, field(active, "stagedId"));
            f.wire(NativeVoiceSse.PROGRESS_PARKED, NativeVoiceJson.object("threadId", f.target, "progressParkRevision", 1));
            assertTrue(preview.cancelled);
            preflight.done(200, Fixture.inputContext(f.target), null);
            preview.listener.completed(preview.id); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
            NativeVoiceAudio audio = (NativeVoiceAudio)field(f.runtime, "audio");
            assertEquals(announcement.id, audio.playbackDrainForTest().requestId);
            assertNull(audio.trackForTest());
        }
    }

    @Test public void progressChecksParkBeforeFirstAnnouncementAndAgainForAnOrdinaryItemAfterUnpark() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "messages"));
            f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress");
            f.holdPlaybackValidation = true;
            String progress = "dada".repeat(16);
            f.earlySpan(progress, "turn.progress", "opening", 0, 0, OPENING);
            JSONObject current = Fixture.inputContext(f.target);
            NativeVoiceJson.put(current, "progressMuted", true); NativeVoiceJson.put(current, "progressParkRevision", 1);
            f.takeClientTarget(f.target).done(200, current, null); f.flush();
            assertTrue(f.speech.speechRequests.isEmpty());
            NativeVoiceJson.put(current, "progressMuted", false);
            f.itemNotice("turn.progress", "bcbc".repeat(16), "ordinary", "Queued before parking.");
            f.takeClientTarget(f.target).done(200, current, null); f.flush();
            f.itemNotice("turn.progress", "abcd".repeat(16), "unknown", "Cannot verify.");
            f.takeClientTarget(f.target).done(503, null, null); f.flush();
            assertTrue(f.speech.speechRequests.isEmpty());
            f.earlySpan("ffea".repeat(16), 0, 0, OPENING);
            NativeVoiceJson.put(current, "progressMuted", true);
            f.takeClientTarget(f.target).done(200, current, null); f.flush();
            SpeechJob answer = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull(answer); assertEquals("Agent finished\n\nEarly", answer.text);
        }
    }

    @Test public void skippingCommentaryPreservesOtherItemsAndAnOrdinaryPartialReclassification() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.policy(true, false, "speak", new JSONArray().put("final"), "turn.progress", "turn.partial");
            String firstId = "abab".repeat(16), secondId = "baba".repeat(16), finalId = "ffff".repeat(16);
            f.earlySpan(firstId, "turn.progress", "first-comment", 0, 0, OPENING);
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            assertNull(f.command("skipCurrentPlayback", NativeVoiceJson.object("interactionId", firstId)));
            assertTrue(first.cancelled);
            f.earlySpan(secondId, "turn.progress", "second-comment", 0, 0, NEXT_SENTENCE);
            SpeechJob second = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(second);
            assertEquals(NEXT_SENTENCE, second.text);
            f.itemNotice("turn.progress", firstId, "first-comment", OPENING + " Later.");
            assertEquals(0, f.queued());
            assertNull(f.command("skipCurrentPlayback", NativeVoiceJson.object("interactionId", secondId)));
            f.itemNotice("turn.partial", secondId, "second-comment", "Authoritative partial.");
            SpeechJob partial = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(partial);
            assertEquals("Authoritative partial.", partial.text);
            f.runtime.drained(partial.id); f.flush();
            f.earlySpan(finalId, 0, 0, "This is the separate final response.");
            SpeechJob answer = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(answer);
            assertEquals("This is the separate final response.", answer.text);
        }
    }
    @Test public void bothReintroducesYieldedReplyWhenQueuedPlaybackReachesSpeakerAfterTerminalArrival() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "messages"));
            String id = "eefa".repeat(16); f.earlySpan(id, 0, 0, OPENING);
            SpeechJob title = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(title); assertEquals("Agent finished\n\nEarly", title.text);
            f.runtime.playbackSubmitted(title.id); f.runtime.drained(title.id); f.flush();
            SpeechJob opening = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(opening);
            f.runtime.playbackSubmitted(opening.id); f.flush();
            f.replay(false, f.target, "silent", "Skip me"); f.replay(false, f.target, "audible", "Other reply");
            JSONObject yield = f.earlyFrame(id, "yield", 1); NativeVoiceJson.put(yield, "reason", "item_done");
            f.wire(NativeVoiceSse.EARLY_REPLY, yield);
            f.runtime.drained(opening.id); f.flush(); SpeechJob silent = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(silent);
            f.earlyTerminal(id, OPENING + " Remaining.");
            assertEquals("The audible replay and A's terminal are waiting", 2, f.queued());
            String skipped = f.runtime.snapshot().getJSONObject("active").getString("id");
            assertNull(f.command("skipCurrentPlayback", NativeVoiceJson.object("interactionId", skipped)));
            SpeechJob other = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(other); assertEquals("Other reply", other.text);
            f.runtime.playbackSubmitted(other.id); f.runtime.drained(other.id); f.flush();
            SpeechJob resumed = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(resumed);
            assertEquals("Agent finished\n\nEarly\n\nRemaining.", resumed.text);
        }
    }
    @Test public void approvalsAndBlockingInputReleaseAfterTwoSecondsOrdinaryRepliesWaitSixty() throws Exception {
        for (String kind : new String[]{"approval.requested", "input.requested", "turn.completed"}) try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "messages"));
            java.util.concurrent.atomic.AtomicLong clock = new java.util.concurrent.atomic.AtomicLong(10000);
            f.onOwner(() -> set(f.runtime, "earlyClock", (java.util.function.LongSupplier)clock::get));
            String id = "cede".repeat(16); f.earlySpan(id, 0, 0, OPENING);
            for (int request = 0; request < 2; request++) {
                SpeechJob part = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(part);
                f.runtime.playbackSubmitted(part.id); f.runtime.drained(part.id); f.flush();
            }
            assertEquals("waiting_for_reply_text", f.runtime.snapshot().getString("phase"));
            assertTrue(NativeVoiceRuntimeService.wakeLockNeeded(f.runtime.snapshot()));
            f.earlySpan(id, 1, OPENING.length(), " Yes.");
            clock.set(10500);
            if (kind.equals("turn.completed")) f.receiveReply("Ordinary", false);
            else f.urgentNotice(kind);
            long deadline = kind.equals("turn.completed") ? 70000 : 12500;
            clock.set(deadline - 1); f.runtime.deviceAwake(); f.flush();
            assertEquals(id, f.runtime.snapshot().getJSONObject("active").getString("id")); assertEquals(1, f.queued());
            assertTrue(f.speech.speechRequests.isEmpty());
            clock.set(deadline); f.runtime.deviceAwake(); f.flush();
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(kind, next);
            assertNotEquals(id, f.runtime.snapshot().getJSONObject("active").getString("id")); assertEquals(0, f.queued());
            assertTrue(f.speech.transcriptions.isEmpty());
            f.runtime.drained(next.id); f.flush();
            assertFalse("Finishing the successor releases the partial wake lock", NativeVoiceRuntimeService.wakeLockNeeded(f.runtime.snapshot()));
            String full = OPENING + " Yes. This is a test.";
            f.earlyTerminal(id, full);
            SpeechJob resumed = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(resumed);
            assertTrue(resumed.text.endsWith("Yes. This is a test.")); assertFalse(resumed.text.contains(OPENING));
            f.runtime.drained(resumed.id); f.flush(); f.earlyTerminal(id, full);
            assertTrue(f.speech.speechRequests.isEmpty());
        }
    }
    @Test public void queuedOpeningAtItsTenMinuteDeadlineDefersTheEntireUnspokenFragment() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice();
            java.util.concurrent.atomic.AtomicLong clock = new java.util.concurrent.atomic.AtomicLong(100);
            f.onOwner(() -> set(f.runtime, "earlyClock", (java.util.function.LongSupplier)clock::get));
            f.receiveReply("Current reply.", false);
            SpeechJob current = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(current);
            String id = "caab".repeat(16); f.earlySpan(id, 0, 0, "Yes.");
            clock.set(600099); f.runtime.deviceAwake(); f.flush(); assertEquals(1, f.queued());
            clock.incrementAndGet(); f.runtime.deviceAwake(); f.flush(); assertEquals(0, f.queued());
            String full = "Yes. This is a test.";
            f.earlyTerminal(id, full); f.runtime.drained(current.id); f.flush();
            SpeechJob resumed = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(resumed);
            assertEquals(full, resumed.text);
            f.runtime.drained(resumed.id); f.flush(); f.earlyTerminal(id, full);
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.runtime.snapshot().isNull("active"));
        }
    }
    @Test public void idleWriterExpiryAndVoiceTeardownReleaseTheWakeLockWithoutOpeningTheMicrophone() throws Exception {
        for (boolean teardown : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice();
            java.util.concurrent.atomic.AtomicLong clock = new java.util.concurrent.atomic.AtomicLong(100);
            f.onOwner(() -> set(f.runtime, "earlyClock", (java.util.function.LongSupplier)clock::get));
            String id = "ceda".repeat(16); f.earlySpan(id, 0, 0, OPENING);
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            f.runtime.drained(first.id); f.flush();
            assertEquals("waiting_for_reply_text", f.runtime.snapshot().getString("phase"));
            assertTrue(NativeVoiceRuntimeService.wakeLockNeeded(f.runtime.snapshot()));
            if (teardown) assertNull(f.command("disconnect", new JSONObject()));
            else { clock.set(60100); f.runtime.deviceAwake(); f.flush(); }
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertFalse(NativeVoiceRuntimeService.wakeLockNeeded(f.runtime.snapshot()));
            assertTrue(f.speech.transcriptions.isEmpty());
        }
    }
    @Test public void inPlaceTerminalChecksAuthoritativeInputWatermarkBeforeSpeakingOrListening() throws Exception {
        for (boolean waitingForOpeningValidation : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("autoListen", true));
            String id = "eaba".repeat(16);
            f.holdPlaybackValidation = waitingForOpeningValidation;
            f.earlySpan(id, 0, 0, OPENING);
            NativeVoiceHttp.Result old = waitingForOpeningValidation ? f.takeClientTarget(f.target) : null;
            SpeechJob opening = waitingForOpeningValidation ? null : f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            if (!waitingForOpeningValidation) assertNotNull(opening);
            f.holdPlaybackValidation = true;
            f.earlyTerminal(id, OPENING + " Final.", true);
            if (old != null) { old.done(200, Fixture.inputContext(f.target), null); f.flush(); }
            else { f.runtime.drained(opening.id); f.flush(); }
            NativeVoiceHttp.Result authoritative = f.takeClientTarget(f.target);
            assertTrue("No terminal output before its own check", f.speech.speechRequests.isEmpty());
            JSONObject newer = Fixture.inputContext(f.target); NativeVoiceJson.put(newer, "userInputRevision", 1);
            authoritative.done(200, newer, null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
            assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
        }
    }
    @Test public void localAudioFailureReleasesOpeningOrMakesOneOrdinaryAttemptAfterSeal() throws Exception {
        for (boolean sealed : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice();
            String id = "eaaa".repeat(16); f.earlySpan(id, 0, 0, OPENING);
            SpeechJob early = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(early);
            if (sealed) f.earlyTerminal(id, OPENING + " Tail.");
            f.runtime.failed(early.id, "playback_failed"); f.flush(); assertTrue(early.cancelled);
            if (!sealed) {
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
                f.earlyTerminal(id, OPENING + " Tail.");
            }
            SpeechJob ordinary = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(ordinary);
            assertEquals(OPENING + " Tail.", ordinary.text);
            f.runtime.failed(early.id, "playback_failed"); f.runtime.failed(ordinary.id, "invalid_pcm"); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
        }
    }
    @Test public void stagedAudioErrorCancelsStagedRequestAndResumesOnlyAtAuthoritativeTerminal() throws Exception {
        for (boolean drainWins : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); String id = "cfed".repeat(16);
            f.earlySpan(id, 0, 0, OPENING); SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            f.earlySpan(id, 1, OPENING.length(), " " + NEXT_SENTENCE);
            SpeechJob staged = f.stageNextWhilePlaying();
            if (drainWins) {
                ((NativeVoiceAudio)field(f.runtime, "audio")).discardStaged(staged.id);
                f.runtime.drained(first.id); f.runtime.failed(staged.id, "invalid_pcm"); f.flush();
            } else {
                f.runtime.failed(staged.id, "invalid_pcm"); f.flush();
                assertNull(field(field(f.runtime, "active"), "stagedTimeout"));
                assertFalse(first.cancelled); f.earlySpan(id, 2, OPENING.length() + 1 + NEXT_SENTENCE.length(), " Third.");
                assertTrue(f.speech.speechRequests.isEmpty());
                f.runtime.drained(first.id); f.flush();
            }
            assertTrue(staged.cancelled);
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
            f.earlyTerminal(id, OPENING + " " + NEXT_SENTENCE + " Third.");
            SpeechJob suffix = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(suffix);
            assertEquals(NEXT_SENTENCE + " Third.", suffix.text);
        }
    }
    @Test public void matchingPrefetchedBodySurvivesSealAndWaitsForFreshnessBeforePromotion() throws Exception {
        for (boolean fresh : new boolean[]{true, false}) try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "messages", "startupPreRollMs", 0));
            String id = "dceb".repeat(16), body = "Yes. This is a test.";
            f.earlySpan(id, 0, 0, "Yes.");
            SpeechJob header = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(header);
            f.earlySpan(id, 1, 4, " This is a test.");
            JSONObject marker = f.earlyFrame(id, "yield", 2); NativeVoiceJson.put(marker, "reason", "item_done");
            f.wire(NativeVoiceSse.EARLY_REPLY, marker);
            SpeechJob preview = f.stageNextWhilePlaying(); assertEquals(body, preview.text);
            f.holdPlaybackValidation = true;
            f.earlyTerminal(id, body);
            assertFalse(preview.cancelled); assertFalse(header.cancelled);
            // Drain the real preceding spool so that the same staged spool can be promoted.
            header.listener.pcm(header.id, 24000, new byte[9600]); header.listener.completed(header.id);
            NativeVoiceHttp.Result check = f.takeClientTarget(f.target);
            Object item = field(f.runtime, "active");
            assertNull(field(item, "ttsId")); assertEquals(preview.id, field(item, "stagedId"));
            JSONObject context = Fixture.inputContext(f.target);
            if (!fresh) NativeVoiceJson.put(context, "userInputRevision", 1);
            check.done(200, context, null); f.flush();
            assertTrue(f.speech.speechRequests.isEmpty());
            if (fresh) {
                assertEquals(preview.id, field(item, "ttsId")); assertFalse(preview.cancelled);
                f.runtime.playbackSubmitted(preview.id); f.runtime.drained(preview.id); f.flush();
            } else assertTrue(preview.cancelled);
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
            assertTrue(f.speech.transcriptions.isEmpty());
        }
    }
    @Test public void settingAnOverrideRetiresEarlyAudioAndAdmitsTheNewTerminal() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice();
            String id = "aacd".repeat(16);
            f.earlySpan(id, 0, 0, OPENING);
            SpeechJob early = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(early);
            f.wire(NativeVoiceSse.PLAYBACK_CHANGED, NativeVoiceJson.object("threadId", f.target, "revision", 1));
            assertTrue(early.cancelled);
            f.earlyTerminal(id, "New full answer.", false, true);
            SpeechJob terminal = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull(terminal); assertEquals("New full answer.", terminal.text);
        }
    }

    @Test public void discardedEarlyPreviewGetsOneAuthoritativeRequestAfterThePreamble() throws Exception {
        for (String reason : new String[]{"changed", "failed", "spool_lost"}) try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "messages"));
            String id = "deac".repeat(16);
            f.earlySpan(id, 0, 0, OPENING);
            SpeechJob header = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(header);
            SpeechJob preview = f.stageNextWhilePlaying();
            String finalText = reason.equals("changed") ? "Corrected opening." : OPENING;
            f.earlyTerminal(id, finalText);
            if (reason.equals("failed")) f.runtime.failed(preview.id, "invalid_pcm");
            if (reason.equals("spool_lost")) ((NativeVoiceAudio)field(f.runtime, "audio")).discardStaged(preview.id);
            f.runtime.playbackSubmitted(header.id); f.runtime.drained(header.id); f.flush();
            SpeechJob retry = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(retry);
            assertEquals(finalText, retry.text); assertTrue(preview.cancelled);
            f.runtime.failed(preview.id, "invalid_pcm"); f.runtime.failed(retry.id, "invalid_pcm"); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
        }
    }
    @Test public void sealedStagedAudioErrorPreservesPrecedingChunkAndUsesOrdinaryProviderFailurePolicy() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); f.settings(NativeVoiceJson.object("speechTextLimit", 14, "autoListen", true));
            String id = "ddca".repeat(16);
            f.earlySpan(id, 0, 0, "A B C D E F.");
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            f.runtime.drained(first.id); f.flush();
            f.earlyTerminal(id, "A B C D E F. Second chunk. Third chunk.", true);
            SpeechJob second = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(second); assertEquals("Second chunk.", second.text.trim());
            SpeechJob staged = f.stageNextWhilePlaying(); assertEquals("Third chunk.", staged.text.trim());
            f.runtime.failed(staged.id, "invalid_pcm"); f.flush(); assertTrue(staged.cancelled);
            assertFalse(second.cancelled); f.runtime.drained(second.id); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
            assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.contexts.isEmpty());
        }
    }
    @Test public void definitiveSuppressionAfterSupersessionLetsOnlySubmittedPhysicalChunkDrain() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); String id = "ddce".repeat(16);
            f.earlySpan(id, 0, 0, OPENING); SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            f.runtime.playbackSubmitted(first.id); f.flush(); f.receiveReply("Other.", false);
            f.earlySpan(id, 1, OPENING.length(), " Unsent.");
            for (int n = 0; n < 2; n++) {
                JSONObject cancel = f.earlyFrame(id, "cancel", n + 2);
                NativeVoiceJson.put(cancel, "reason", n == 0 ? "superseded" : "publication_suppressed");
                f.wire(NativeVoiceSse.EARLY_REPLY, cancel);
                assertEquals(id, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertFalse(first.cancelled); assertTrue(f.speech.speechRequests.isEmpty());
            }
            assertTrue(((java.util.Map<?, ?>)field(f.runtime, "earlyReplies")).isEmpty());
            f.runtime.drained(first.id); f.flush();
            SpeechJob other = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(other);
            assertEquals("Other.", other.text); assertEquals(0, f.queued()); assertTrue(f.speech.transcriptions.isEmpty());
        }
    }
    @Test public void nextStopAndRecordConsumeLateSlicesAndSuppressSuccessfulTerminalFollowup() throws Exception {
        for (String command : new String[] {"skipCurrentPlayback", "stopPlayback", "recordDuringPlayback"}) {
            for (boolean openingHeld : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
                f.readyEarlyVoice();
                f.settings(NativeVoiceJson.object("autoListen", true));
                f.policy(true, false, "speakThenListen", new JSONArray().put("final"));
                String id = "acbd".repeat(16);
                String opening = openingHeld ? "Yes." : OPENING;
                f.earlySpan(id, 0, 0, opening);
                SpeechJob first = null;
                if (openingHeld) {
                    assertEquals("waiting_for_reply_text", f.runtime.snapshot().getString("phase"));
                    assertTrue(f.speech.speechRequests.isEmpty());
                } else {
                    first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
                }
                f.earlySpan(id, 1, opening.length(), " Buffered."); assertEquals(0, f.queued());
                assertNull(command, f.command(command, NativeVoiceJson.object("interactionId", id)));
                if (first != null) assertTrue("Retire the whole spoken reply", first.cancelled);
                RecognitionJob capture = null; String captureInteraction = null;
                if (command.equals("recordDuringPlayback")) {
                    // Explicit Record validates both at destination selection and immediately before opening capture.
                    for (int check = 0; check < 2; check++) {
                        f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null); f.flush();
                    }
                    capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
                    JSONObject manual = f.runtime.snapshot().getJSONObject("active");
                    captureInteraction = manual.getString("id"); assertNotEquals(id, captureInteraction);
                    assertEquals("manual", manual.getString("eventKind"));
                    assertEquals(f.target, manual.getString("recognitionThreadId"));
                }
                f.earlySpan(id, 2, opening.length() + " Buffered.".length(), " Late.");
                f.earlyTerminal(id, opening + " Buffered. Late. Final.", true);
                if (first != null) { f.runtime.drained(first.id); f.flush(); }
                assertTrue(command, f.speech.speechRequests.isEmpty()); assertTrue(command, f.contexts.isEmpty());
                assertTrue("No automatic capture", f.speech.transcriptions.isEmpty());
                assertEquals(0, f.queued());
                if (capture == null) assertTrue(command, f.runtime.snapshot().isNull("active"));
                else {
                    assertFalse(capture.cancelled);
                    assertEquals("The explicit capture keeps its interaction", captureInteraction,
                        f.runtime.snapshot().getJSONObject("active").getString("id"));
                }
            }
        }
    }
    @Test public void offEdgeSerializesBeforeReenableAndAdmitsDefinitiveCancellationWhileOff() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice(); String id = "aa44".repeat(16);
            f.earlySpan(id, 0, 0, OPENING); assertNotNull(f.speech.speechRequests.poll(10, TimeUnit.SECONDS));
            f.holdInterest = true;
            assertNull(f.command("setEarlyReplyPlayback", NativeVoiceJson.object("expectedEarlyReplyRevision", 1, "earlyReplyPlayback", "off")));
            JSONObject off = f.interests.poll(10, TimeUnit.SECONDS); assertNotNull(off);
            assertFalse(off.getBoolean("enabled")); assertEquals(2, off.getLong("revision"));
            JSONObject cancelled = f.earlyFrame(id, "cancel", 1); NativeVoiceJson.put(cancelled, "reason", "publication_suppressed");
            f.wire(NativeVoiceSse.EARLY_REPLY, cancelled);
            assertTrue(((java.util.Map<?, ?>)field(f.runtime, "earlyReplies")).isEmpty());
            assertNull(f.command("setEarlyReplyPlayback", NativeVoiceJson.object("expectedEarlyReplyRevision", 2, "earlyReplyPlayback", "balanced")));
            assertTrue(f.interests.isEmpty()); f.earlySpan("55aa".repeat(16), 0, 0, "Stale.");
            assertTrue(f.speech.speechRequests.isEmpty());
            NativeVoiceHttp.Result ack = f.interestResults.poll(10, TimeUnit.SECONDS); assertNotNull(ack); ack.done(204, null, null); f.flush();
            JSONObject on = f.interests.poll(10, TimeUnit.SECONDS); assertNotNull(on);
            assertTrue(on.getBoolean("enabled")); assertEquals(3, on.getLong("revision"));
        }
    }
    @Test public void userStopSilencesQueuedOpeningAtTerminalWhileYieldResumesDrainedSuffix() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyEarlyVoice();
            String current = f.receiveReply("Another reply.", false);
            assertNotNull(f.speech.speechRequests.poll(10, TimeUnit.SECONDS));
            String id = "ccdd".repeat(16); f.earlySpan(id, 0, 0, OPENING); assertEquals(1, f.queued());
            assertNull(f.command("stopPlayback", NativeVoiceJson.object("interactionId", current)));
            assertEquals(0, f.queued()); f.earlyTerminal(id, OPENING + " Tail.");
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());

            String released = "4422".repeat(16); f.earlySpan(released, 0, 0, OPENING);
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            f.runtime.playbackSubmitted(first.id); f.runtime.drained(first.id); f.flush();
            JSONObject yield = f.earlyFrame(released, "yield", 1); NativeVoiceJson.put(yield, "reason", "markup");
            f.wire(NativeVoiceSse.EARLY_REPLY, yield); assertEquals("idle", f.runtime.snapshot().getString("phase"));
            f.earlyTerminal(released, OPENING + " **Tail.**");
            SpeechJob tail = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull(tail); assertEquals("Tail.", tail.text);
        }
    }
    @Test public void backgroundListenQueuesBehindUnrelatedPlaybackAndItsOwnReply() throws Exception {
        for (boolean autoListen : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", autoListen)); f.policy(true, false, "speakThenListen");
            f.receiveReply("Unrelated answer", true);
            SpeechJob unrelated = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(unrelated);
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            assertEquals("accepted", f.clientCommand(command).getString("status"));
            String reply = f.receiveClientTurnNotice("turn.completed"); f.settleClientSwitch(command, reply);
            assertTrue(f.contexts.isEmpty()); f.runtime.drained(unrelated.id); f.flush();
            SpeechJob source = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(source);
            assertEquals(reply, f.runtime.snapshot().getJSONObject("active").getString("id"));
            assertTrue("The unrelated automatic follow-up cannot steal this explicit destination", f.speech.transcriptions.isEmpty());
            f.runtime.drained(source.id); f.flush(); f.completeClientTarget(target);
            assertEquals(target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertTrue(f.openThreads.isEmpty()); assertTrue(f.stagedClientActions().isEmpty());
        }
    }

    @Test public void unsettledExplicitListenKeepsItsPlaceBeforeUnrelatedDefaultHeldFollowup() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true, "keepListeningByDefault", true));
            f.policy(true, false, "speakThenListen");
            f.receiveReply("Unrelated answer", true);
            SpeechJob unrelated = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(unrelated);
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            assertEquals("accepted", f.clientCommand(command).getString("status"));
            f.runtime.drained(unrelated.id); f.flush();
            assertTrue("Unsettled explicit intent prevents unrelated automatic capture", f.runtime.snapshot().isNull("active"));
            assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.contexts.isEmpty());
            assertTrue(f.stagedClientActions().contains(command.getString("id")));
            String reply = f.receiveClientTurnNotice("turn.completed");
            SpeechJob source = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(source);
            f.settleClientSwitch(command, reply); f.runtime.drained(source.id); f.flush(); f.completeClientTarget(target);
            JSONObject active = f.runtime.snapshot().getJSONObject("active");
            assertEquals(target, active.getString("recognitionThreadId"));
            assertTrue(active.getJSONObject("recording").getBoolean("keepListening")); assertTrue(f.openThreads.isEmpty());
        }
    }

    @Test public void terminalSourceCancellationRevokesOnlyItsMatchingPendingListen() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true)); f.policy(true, false, "speakThenListen");
            f.receiveReply("Unrelated answer", true);
            SpeechJob unrelated = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(unrelated);
            JSONObject command = f.clientSwitch(UUID.randomUUID().toString(), true); f.clientCommand(command);
            JSONObject cancellation = NativeVoiceJson.copy(command); NativeVoiceJson.put(cancellation, "action", "turn_cancelled");
            NativeVoiceJson.put(cancellation, "sourceTurnId", "wrong-source");
            assertEquals("noop", f.clientCommand(cancellation).getString("status"));
            assertTrue(f.stagedClientActions().contains(command.getString("id")));
            NativeVoiceJson.put(cancellation, "sourceTurnId", command.getString("sourceTurnId"));
            JSONObject result = f.clientCommand(cancellation);
            assertEquals("applied", result.getString("status")); assertEquals("source_turn_cancelled", result.getString("reason"));
            assertTrue(f.stagedClientActions().isEmpty());
            f.runtime.drained(unrelated.id); f.flush();
            assertEquals("validating", f.runtime.snapshot().getString("phase"));
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertEquals("noop", f.settleClientSwitch(command, null).getString("status"));
            assertTrue("Late settlement cannot restore the cancelled destination", f.speech.transcriptions.isEmpty());
        }
    }

    @Test public void benignSourceQueueDropsReleaseTheExplicitListen() throws Exception {
        for (String drop : new String[] { "filter", "overflow", "presentation" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.policy(true, false, "speak");
            String other = UUID.randomUUID().toString(); f.receiveNotice(other, null);
            SpeechJob unrelated = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(unrelated);
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            assertEquals("accepted", f.clientCommand(command).getString("status"));
            if (drop.equals("overflow")) for (int i = 0; i < NativeVoiceQueue.MAX_ITEMS; i++) f.receiveNotice(other, null);
            String reply = f.receiveClientTurnNotice("turn.completed"); f.settleClientSwitch(command, reply);
            if (drop.equals("filter")) f.settings(NativeVoiceJson.object("voiceThreadId", other, "onlyVoiceThread", true));
            if (drop.equals("presentation")) f.settings(NativeVoiceJson.object("audioMode", "input"));
            f.runtime.drained(unrelated.id); f.flush(); f.completeClientTarget(target);
            assertEquals(target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertTrue(f.openThreads.isEmpty()); assertTrue(f.stagedClientActions().isEmpty());
        }
    }

    @Test public void duplicateQueuedSourceDoesNotReleaseItsPlaybackBarrier() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.policy(true, false, "speak");
            f.receiveNotice(UUID.randomUUID().toString(), null);
            SpeechJob unrelated = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(unrelated);
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            f.clientCommand(command); String reply = f.receiveClientTurnNotice("turn.completed"); f.settleClientSwitch(command, reply);
            f.onOwner(() -> {
                NativeVoiceQueue queue = (NativeVoiceQueue) field(f.runtime, "queue");
                java.util.ArrayDeque<?> pending = (java.util.ArrayDeque<?>) field(queue, "pending");
                queue.add((NativeVoiceQueue.Item) pending.getLast());
            });
            f.runtime.drained(unrelated.id); f.flush();
            SpeechJob source = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(source);
            assertEquals(reply, f.runtime.snapshot().getJSONObject("active").getString("id")); assertTrue(f.contexts.isEmpty());
            f.runtime.drained(source.id); f.flush(); f.completeClientTarget(target);
        }
    }

    @Test public void controlRetryOrReplacementPreservesHealthySpeechStreamAndQueuedReply() throws Exception {
        for (boolean reconnect : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.policy(true, false, "speak");
            okhttp3.Call stream = new okhttp3.OkHttpClient().newCall(new okhttp3.Request.Builder().url(f.origin + "/api/application/events").build());
            f.onOwner(() -> set(f.runtime, "stream", stream));
            String first = f.receiveReply("First answer", false);
            SpeechJob playing = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(playing);
            String next = f.receiveReply("Answer from the already-running turn", false);
            f.onOwner(() -> {
                f.runtime.clientDisconnected();
                if (reconnect) f.runtime.clientRegistered(f.request.getJSONObject("origin").getString("clientId"), "renewed-control-token");
                else f.runtime.clientReplaced();
            }); f.flush();
            assertSame(stream, field(f.runtime, "stream")); assertFalse(stream.isCanceled());
            assertEquals(f.voiceStream, field(f.runtime, "voiceStreamId")); assertTrue((boolean) field(f.runtime, "policyKnown"));
            assertEquals(first, f.runtime.snapshot().getJSONObject("active").getString("id")); assertEquals(1, f.queued());
            f.runtime.drained(playing.id); f.flush();
            SpeechJob queued = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(queued);
            assertEquals(next, f.runtime.snapshot().getJSONObject("active").getString("id"));
            f.runtime.drained(queued.id); f.flush(); assertTrue(f.runtime.snapshot().isNull("active"));
        }
    }

    @Test public void settlementDeliveredOnlyToOtherStreamsDoesNotWaitLocally() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input"); String target = UUID.randomUUID().toString();
            JSONObject command = f.clientSwitch(target, true); f.clientCommand(command);
            JSONObject settlement = NativeVoiceJson.object("id", command.optString("id"), "action", "turn_settled",
                "sourceThreadId", f.target, "sourceTurnId", "client-source-turn", "expiresAt", command.optLong("expiresAt"),
                "replyEventId", "received-on-other-device", "replyStreamIds", new JSONArray().put(UUID.randomUUID().toString()));
            assertEquals("accepted", f.clientCommand(settlement).getString("status")); f.completeClientTarget(target);
            assertEquals(target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
        }
    }

    @Test public void lateSettlementForLostStreamDoesNotWaitForAnUnreceivedReply() throws Exception {
        for (boolean settleBeforeLoss : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            f.clientCommand(command);
            if (settleBeforeLoss) { f.settleClientSwitch(command, "not-received"); assertTrue(f.contexts.isEmpty()); }
            f.onOwner(() -> f.invoke("closeEvents", new Class<?>[0])); f.flush();
            if (!settleBeforeLoss) f.settleClientSwitch(command, "not-received");
            f.completeClientTarget(target); assertTrue(f.openThreads.isEmpty());
        }
    }

    @Test public void clientReadyGateSurvivesAutomaticPolicyChangesAndRejectsChangedManualAuthority() throws Exception {
        for (boolean held : new boolean[] { false, true }) for (boolean current : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("autoListen", true, "keepListeningByDefault", held));
                AtomicInteger reads = new AtomicInteger(); NativeVoiceAudio.setTestSource(() -> { reads.incrementAndGet(); return captureFrame(0); });
                f.holdReadyValidation = true;
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                f.clientCommand(command); f.settleClientSwitch(command, null); RecognitionJob recognition = f.completeClientTarget(target);
                String recording = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                f.settings(NativeVoiceJson.object("autoListen", false)); f.policy(true, false, "speak");
                recognition.ready(); f.flush(); NativeVoiceHttp.Result gate = f.takeClientTarget(target);
                JSONObject value = Fixture.inputContext(target);
                if (!current) NativeVoiceJson.put(value, "activityToken", "new-manual-epoch");
                gate.done(200, value, null); f.flush();
                if (current) {
                    assertNotNull(field(f.runtime, "captureOwner")); assertEquals(target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                } else {
                    assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                    assertEquals(0, reads.get()); f.assertRecordingDiscarded(recording);
                }
                assertTrue(f.openThreads.isEmpty());
            }
        }
    }

    @Test public void backgroundTargetAnnouncementAndCueKeepManualAuthorityFresh() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("announceRecordingThread", true, "recognitionCues", true));
            NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            f.clientCommand(command); f.settleClientSwitch(command, null);
            f.takeClientTarget(target).done(200, Fixture.inputContext(target), null); f.flush();
            SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
            assertTrue(announcement.text.contains("Current server title")); f.runtime.drained(announcement.id); f.flush();
            Cue cue = f.cue(NativeVoiceCue.Kind.START); f.runtime.drained(cue.id); f.flush();
            JSONObject changed = Fixture.inputContext(target); NativeVoiceJson.put(changed, "manualListenStatus", "unavailable");
            f.takeClientTarget(target).done(200, changed, null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.openThreads.isEmpty());
        }
    }

    @Test public void supersededQueuedSourceCancelsItsExplicitListen() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.policy(true, false, "speak");
            f.receiveNotice(UUID.randomUUID().toString(), null);
            SpeechJob unrelated = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(unrelated);
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            f.clientCommand(command); f.holdPlaybackValidation = true;
            String reply = f.receiveClientTurnNotice("turn.completed"); f.settleClientSwitch(command, reply);
            f.runtime.drained(unrelated.id); f.flush();
            JSONObject newer = Fixture.inputContext(f.target); NativeVoiceJson.put(newer, "userInputRevision", 1);
            f.takeClientTarget(f.target).done(200, newer, null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.stagedClientActions().isEmpty());
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.contexts.isEmpty());
        }
    }

    @Test public void cancelledClientReadyGateCannotOpenTheMicrophoneOrRestoreAnEmptyHeldSlot() throws Exception {
        for (String cancellation : new String[] { "stop", "navigation", "registration" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
            AtomicInteger reads = new AtomicInteger(); NativeVoiceAudio.setTestSource(() -> { reads.incrementAndGet(); return captureFrame(0); });
            f.holdReadyValidation = true;
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            f.clientCommand(command); f.settleClientSwitch(command, null); RecognitionJob recognition = f.completeClientTarget(target);
            String recording = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            recognition.ready(); f.flush(); NativeVoiceHttp.Result gate = f.takeClientTarget(target);
            f.cancelClientSwitch(cancellation); gate.done(200, Fixture.inputContext(target), null); recognition.ready(); f.flush();
            assertEquals(0, reads.get()); assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); f.assertRecordingDiscarded(recording);
            assertTrue(f.openThreads.isEmpty());
        }
    }

    @Test public void settlementRequiresPairedEventAndStreamFieldsOnlyOnSettlement() throws Exception {
        for (String invalid : new String[] { "missing_event", "missing_stream", "null_event", "null_stream", "invalid_stream", "duplicate_streams", "too_many_streams", "legacy_singular", "not_settlement" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); JSONObject command = f.clientSwitch(UUID.randomUUID().toString(), true);
                f.clientCommand(command);
                JSONObject settled = NativeVoiceJson.object("id", command.optString("id"), "action", "turn_settled",
                    "sourceThreadId", f.target, "sourceTurnId", "client-source-turn", "expiresAt", command.optLong("expiresAt"),
                    "replyEventId", "reply", "replyStreamIds", new JSONArray().put(f.voiceStream));
                if (invalid.equals("missing_event")) settled.remove("replyEventId");
                if (invalid.equals("missing_stream")) settled.remove("replyStreamIds");
                if (invalid.equals("null_event")) NativeVoiceJson.put(settled, "replyEventId", null);
                if (invalid.equals("null_stream")) NativeVoiceJson.put(settled, "replyStreamIds", new JSONArray());
                if (invalid.equals("invalid_stream")) NativeVoiceJson.put(settled, "replyStreamIds", new JSONArray().put("not-a-uuid"));
                if (invalid.equals("duplicate_streams")) NativeVoiceJson.put(settled, "replyStreamIds", new JSONArray().put(f.voiceStream).put(f.voiceStream));
                if (invalid.equals("too_many_streams")) {
                    JSONArray ids = new JSONArray(); for (int i = 0; i < 129; i++) ids.put(f.voiceStream);
                    NativeVoiceJson.put(settled, "replyStreamIds", ids);
                }
                if (invalid.equals("legacy_singular")) {
                    settled.remove("replyStreamIds"); NativeVoiceJson.put(settled, "replyStreamId", f.voiceStream);
                }
                if (invalid.equals("not_settlement")) NativeVoiceJson.put(settled, "action", "end_interaction");
                assertEquals(invalid, "failed", f.clientCommand(settled).getString("status"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void backgroundClientSwitchRejectsUnavailableOrMalformedTargetsBeforeRecognition() throws Exception {
        for (String failure : new String[] { "missing", "mismatched", "malformed" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input");
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
                NativeVoiceHttp.Result validation = f.takeClientTarget(target);
                JSONObject context = failure.equals("malformed") ? NativeVoiceJson.object("threadId", target)
                    : Fixture.inputContext(failure.equals("mismatched") ? f.target : target);
                validation.done(failure.equals("missing") ? 404 : 200, context, null); f.flushEvents();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
                assertEquals(failure.equals("malformed") ? "invalid_input_context" : "target_unavailable", f.lastError().getString("code"));
                assertTrue(f.openThreads.isEmpty());
            }
        }
    }

    @Test public void cancelledBackgroundClientSwitchCannotStartFromSettlementOrLateValidation() throws Exception {
        for (boolean validating : new boolean[] { false, true }) {
            for (String cancellation : new String[] { "off", "stop", "disconnect", "registration", "service", "manual_target", "navigation" }) {
                try (Fixture f = new Fixture(false, false)) {
                    f.readyClientVoice("input");
                    String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                    assertEquals("accepted", f.clientCommand(command).getString("status"));
                    NativeVoiceHttp.Result validation = null;
                    if (validating) { f.settleClientSwitch(command, null); validation = f.takeClientTarget(target); }
                    f.cancelClientSwitch(cancellation);
                    if (validation == null) assertEquals(cancellation, "noop", f.settleClientSwitch(command, null).getString("status"));
                    else validation.done(200, Fixture.inputContext(target), null);
                    f.flushEvents();
                    assertTrue(cancellation, f.runtime.snapshot().isNull("active"));
                    assertTrue(cancellation, f.speech.transcriptions.isEmpty()); assertTrue(cancellation, f.contexts.isEmpty());
                    assertTrue(cancellation, f.openThreads.isEmpty());
                }
            }
        }
    }

    @Test public void cancellingBackgroundClientValidationStartsQueuedReplySpeech() throws Exception {
        for (String cancellation : new String[] { "registration", "manual_target", "navigation", "manual_missing_target", "retarget" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speak");
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
                NativeVoiceHttp.Result validation = f.takeClientTarget(target);
                String queued = f.receiveReply();
                assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getInt("count"));
                assertTrue("Validation owns the slot until cancelled", f.speech.speechRequests.isEmpty());
                f.cancelClientSwitch(cancellation);
                SpeechJob speaking = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(cancellation, speaking);
                assertEquals(queued, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertTrue(speaking.text.contains("Queued reply"));
                assertEquals(0, f.runtime.snapshot().getJSONObject("queue").getInt("count"));
                validation.done(200, Fixture.inputContext(target), null); f.flushEvents();
                assertEquals("Late validation cannot replace queued speech", queued, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.openThreads.isEmpty());
            }
        }
    }

    @Test public void disconnectingDuringBackgroundValidationDoesNotStartQueuedSpeech() throws Exception {
        for (boolean authenticationLost : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speak");
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
                NativeVoiceHttp.Result validation = f.takeClientTarget(target);
                f.receiveReply();
                assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getInt("count"));
                if (authenticationLost) f.onOwner(f.runtime::clientAuthenticationLost);
                else f.cancelClientSwitch("disconnect");
                validation.done(200, Fixture.inputContext(target), null); f.flushEvents();
                assertTrue("Disconnect must not start even a subsequently cancelled speech request", f.speech.speechRequests.isEmpty());
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(0, f.runtime.snapshot().getJSONObject("queue").getInt("count"));
                assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.openThreads.isEmpty());
            }
        }
    }

    @Test public void manualStartSupersedesBackgroundValidationBeforeQueuedReplySpeech() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.policy(true, false, "speak");
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
            NativeVoiceHttp.Result validation = f.takeClientTarget(target);
            String queued = f.receiveReply();
            assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", f.target)));
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertTrue("The user's Start owns the slot before queued speech", f.speech.speechRequests.isEmpty());
            assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getInt("count"));
            validation.done(200, Fixture.inputContext(target), null); f.flush();
            f.completeClientTarget(f.target);
            assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            assertNotNull(f.speech.speechRequests.poll(10, TimeUnit.SECONDS));
            assertEquals(queued, f.runtime.snapshot().getJSONObject("active").getString("id"));
            assertTrue(f.speech.transcriptions.isEmpty());
        }
    }

    @Test public void backgroundClientSwitchRechecksExpiryAndReadinessAfterValidation() throws Exception {
        for (String change : new String[] { "expiry", "credential" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input");
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
                NativeVoiceHttp.Result validation = f.takeClientTarget(target);
                f.onOwner(() -> {
                    if (change.equals("expiry")) set(field(f.runtime, "active"), "clientVoiceExpiresAt", System.currentTimeMillis() - 1);
                    else set(f.runtime, "speechCredential", null);
                });
                validation.done(200, Fixture.inputContext(target), null); f.flushEvents();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
                assertTrue(f.openThreads.isEmpty());
            }
        }
    }

    @Test public void cancelledHeldBackgroundStartReleasesItsEmptySlotAndIgnoresLateCallbacks() throws Exception {
        for (String stage : new String[] { "preflight", "creating", "adopted" }) for (String cancellation : new String[] { "navigation", "registration" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
                AtomicInteger microphoneReads = new AtomicInteger();
                NativeVoiceAudio.setTestSource(() -> { microphoneReads.incrementAndGet(); return captureFrame(0); });
                f.holdRecordingPreflight = !stage.equals("adopted");
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
                f.validateClientTarget(target);
                String recordingId = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                NativeSpeechCatalog.PreflightResult preflight = null; RecognitionJob recognition = null;
                if (stage.equals("adopted")) {
                    recognition = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(recognition);
                    f.onStore(() -> assertTrue(f.dictations.get(f.binding, recordingId).adopted));
                } else { preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight); }
                if (stage.equals("creating")) {
                    try (WorkerBlock writing = new WorkerBlock(f)) {
                        preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.onOwner(() -> {});
                        if (cancellation.equals("registration")) f.onOwner(f.runtime::clientDisconnected);
                        else {
                            f.runtime.nativeVisibility(true);
                            assertNull(f.beginCommand("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", f.target)).await());
                            assertNull(f.beginCommand("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", UUID.randomUUID().toString())).await());
                        }
                        assertTrue("Cancellation releases the active slot while its writer is pending", f.runtime.snapshot().isNull("active"));
                    }
                } else f.cancelClientSwitch(cancellation);
                if (stage.equals("preflight")) preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
                if (recognition != null) recognition.ready();
                f.flushEvents();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertNull(field(f.runtime, "captureOwner")); assertEquals(0, microphoneReads.get());
                assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.openThreads.isEmpty());
                f.onStore(() -> assertNull("Empty held startup must not occupy recovery", f.dictations.recover(f.binding)));
                if (cancellation.equals("registration")) f.onOwner(() -> f.runtime.clientRegistered(
                    f.request.getJSONObject("origin").getString("clientId"), "restored-client-token"));
                f.runtime.nativeVisibility(false); f.flush(); f.holdRecordingPreflight = false;
                assertTrue("An empty cancellation must not block later recording", f.runtime.snapshot().getJSONObject("actions").getBoolean("canStart"));
                JSONObject next = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(next).getString("status")); f.settleClientSwitch(next, null); f.completeClientTarget(target);
                assertNotEquals(recordingId, f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id"));
                assertEquals(f.target, f.runtime.snapshot().getJSONObject("settings").getString("voiceThreadId"));
            }
        }
    }

    @Test public void backgroundClientSwitchRechecksReadinessBeforeOpeningTheMicrophone() throws Exception {
        for (boolean held : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("keepListeningByDefault", held));
                AtomicInteger microphoneReads = new AtomicInteger();
                NativeVoiceAudio.setTestSource(() -> { microphoneReads.incrementAndGet(); return captureFrame(0); });
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
                RecognitionJob recognition = f.completeClientTarget(target);
                f.onOwner(() -> set(f.runtime, "speechCredential", null));
                recognition.ready(); f.flushEvents();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertTrue(recognition.cancelled); assertEquals(0, microphoneReads.get()); assertNull(field(f.runtime, "captureOwner"));
                assertEquals("voice_not_ready", f.lastError().getString("code"));
                f.onStore(() -> assertNull(f.dictations.recover(f.binding)));
            }
        }
    }

    @Test public void retainedHandedOffRecordingDoesNotBypassSourcePlaybackBeforeNavigation() throws Exception {
        for (boolean listen : new boolean[] { false, true }) for (boolean queued : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); NativeDictationStore.Recording saved = f.savedRecording(true, false);
                AtomicReference<NativeDictationStore.Recording> handedOff = new AtomicReference<>();
                f.onStore(() -> {
                    f.dictations.saveFinalRequest(f.binding, saved.id, NativeVoiceJson.object("mutationId", saved.mutationId, "text", saved.text,
                        "origin", NativeVoiceJson.object("clientId", f.request.getJSONObject("origin").getString("clientId")),
                        "runningPolicy", NativeVoiceJson.object("mode", "queue")));
                    handedOff.set(f.dictations.markHandedOff(f.binding, saved.id));
                });
                f.onOwner(() -> set(f.runtime, "retainedDictation", handedOff.get()));
                f.settings(NativeVoiceJson.object("audioMode", "speak", "autoListen", false, "keepListeningByDefault", true));
                f.policy(true, false, "speak"); f.foreground(f.target);
                SpeechJob earlier = null;
                if (queued) { f.receiveReply("Earlier reply", false); earlier = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(earlier); }
                String reply = f.receiveClientTurnNotice("turn.completed");
                SpeechJob source = queued ? null : f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, listen);
                assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, reply);
                f.flushEvents(); assertTrue(f.contexts.isEmpty()); assertTrue(f.openThreads.isEmpty());
                if (queued) {
                    f.runtime.drained(earlier.id); f.flush(); source = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
                    assertTrue(f.contexts.isEmpty()); assertTrue(f.openThreads.isEmpty());
                }
                assertNotNull(source); assertEquals(reply, f.runtime.snapshot().getJSONObject("active").getString("id"));
                f.runtime.drained(source.id); f.flush();
                f.takeClientTarget(target).done(200, Fixture.inputContext(target), null); f.flushEvents();
                JSONObject opened = f.openThreads.poll(10, TimeUnit.SECONDS); assertNotNull(opened); assertEquals(target, opened.getString("threadId"));
                assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.openThreads.isEmpty());
                if (listen) assertEquals("saved_recording_pending", f.lastError().getString("code"));
            }
        }
    }

    @Test public void foregroundNavigationSurvivesListenBlockersAndPreparationFailures() throws Exception {
        for (String blocker : new String[] { "saved", "held", "loading", "operation", "storage", "manual_ineligible", "readiness_lost", "preflight" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.foreground(f.target);
                if (blocker.equals("saved") || blocker.equals("held")) {
                    f.savedRecording(blocker.equals("held"), true, false);
                    if (blocker.equals("held")) f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
                }
                if (blocker.equals("loading") || blocker.equals("operation") || blocker.equals("storage")) f.onOwner(() ->
                    set(f.runtime, blocker.equals("loading") ? "dictationLoading" : blocker.equals("operation") ? "dictationOperationPending" : "dictationStorageError", true));
                f.holdRecordingPreflight = blocker.equals("preflight");
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
                try (MainBlock delayedNavigation = new MainBlock()) {
                    if (blocker.equals("preflight")) {
                        f.validateClientTarget(target);
                        NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                        preflight.done(null, "speech_network_error"); f.flush();
                    } else {
                        NativeVoiceHttp.Result validation = f.takeClientTarget(target);
                        if (blocker.equals("readiness_lost")) f.onOwner(() -> set(f.runtime, "speechCredential", null));
                        JSONObject context = Fixture.inputContext(target);
                        if (blocker.equals("manual_ineligible")) NativeVoiceJson.put(context, "manualListenStatus", "unavailable");
                        validation.done(200, context, null); f.flush();
                    }
                    assertTrue(f.speech.transcriptions.isEmpty());
                }
                f.flushEvents(); JSONObject opened = f.openThreads.poll(10, TimeUnit.SECONDS); assertNotNull(blocker, opened);
                assertEquals(target, opened.getString("threadId")); assertTrue(f.openThreads.isEmpty());
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
                if (blocker.equals("loading") || blocker.equals("operation")) assertEquals("recording_operation_pending", f.lastError().getString("code"));
                if (blocker.equals("storage")) assertEquals("dictation_storage_unavailable", f.lastError().getString("code"));
            }
        }
    }

    @Test public void malformedReplyRetiresItsStreamBarrierAndStartsTheExplicitTarget() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            f.clientCommand(command); f.settleClientSwitch(command, "malformed-reply");
            assertTrue(f.contexts.isEmpty());
            long generation = (long) field(f.runtime, "streamGeneration");
            JSONObject invalid = NativeVoiceJson.object("sourceEventId", "malformed-reply", "payload", NativeVoiceJson.object("schemaVersion", -1));
            f.onOwner(() -> f.invoke("receive", new Class<?>[] { String.class, JSONObject.class }, "notification", invalid)); f.flush();
            assertTrue((long) field(f.runtime, "streamGeneration") > generation);
            assertNotEquals(f.voiceStream, field(f.runtime, "voiceStreamId"));
            f.completeClientTarget(target);
            assertEquals(target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertTrue(f.openThreads.isEmpty());
            assertEquals("invalid_notification_frame", f.lastError().getString("code"));
        }
    }

    @Test public void foregroundClientSwitchStillNavigatesAndOptionallyListens() throws Exception {
        for (String action : new String[] { "navigate", "listen", "voice_off" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.foreground(f.target);
                if (action.equals("voice_off")) f.settings(NativeVoiceJson.object("audioMode", "off"));
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, !action.equals("navigate"));
                JSONObject accepted = f.clientCommand(command);
                assertEquals("accepted", accepted.getString("status"));
                if (action.equals("voice_off")) assertEquals("navigation_accepted_voice_off", accepted.getString("reason"));
                f.settleClientSwitch(command, null);
                f.takeClientTarget(target).done(200, Fixture.inputContext(target), null); f.flushEvents();
                JSONObject opened = f.openThreads.poll(10, TimeUnit.SECONDS); assertNotNull(opened);
                assertEquals(target, opened.getString("threadId")); assertTrue(f.openThreads.isEmpty());
                if (action.equals("listen")) { f.foreground(target); f.completeClientTarget(target); }
                else { assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty()); }
                assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void foregroundNavigationStillSettlesAfterTheVoiceServiceDetaches() throws Exception {
        for (String teardown : new String[] { "service", "stop_session" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input"); f.foreground(f.target);
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, false);
            assertEquals("accepted", f.clientCommand(command).getString("status"));
            f.cancelClientSwitch(teardown);
            assertEquals("accepted", f.settleClientSwitch(command, "reply-never-played").getString("status"));
            f.takeClientTarget(target).done(200, Fixture.inputContext(target), null); f.flushEvents();
            JSONObject opened = f.openThreads.poll(10, TimeUnit.SECONDS); assertNotNull(opened);
            assertEquals(target, opened.getString("threadId")); assertTrue(f.openThreads.isEmpty());
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
        }
    }

    @Test public void delayedForegroundNavigationSurvivesOnlyItsOwnHeldCaptureReset() throws Exception {
        for (boolean hidden : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("keepListeningByDefault", true)); f.foreground(f.target);
            NativeVoiceAudio.setTestSource(() -> captureFrame(0));
            String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
            f.clientCommand(command);
            try (MainBlock delayed = new MainBlock()) {
                f.settleClientSwitch(command, null); RecognitionJob recognition = f.completeClientTarget(target);
                if (hidden) { f.runtime.nativeVisibility(false); f.flush(); f.foreground(f.target); }
                recognition.ready(); f.flush();
                assertNotNull("Held capture reached the microphone before main dispatched navigation", field(f.runtime, "captureOwner"));
                assertTrue(f.openThreads.isEmpty());
            }
            f.flushEvents();
            if (hidden) assertTrue("A real visibility change still permanently suppresses navigation", f.openThreads.isEmpty());
            else {
                JSONObject opened = f.openThreads.poll(10, TimeUnit.SECONDS); assertNotNull(opened);
                assertEquals(target, opened.getString("threadId")); assertTrue(f.openThreads.isEmpty());
            }
        }
    }

    @Test public void foregroundListenSurvivesHidingWithoutDeferredNavigation() throws Exception {
        for (boolean settled : new boolean[] { false, true }) for (boolean autoListen : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", autoListen)); f.foreground(f.target);
                String target = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(target, true);
                assertEquals("accepted", f.clientCommand(command).getString("status"));
                NativeVoiceHttp.Result pending = null;
                if (settled) { f.settleClientSwitch(command, null); pending = f.takeClientTarget(target); }
                f.runtime.nativeVisibility(false); f.flush(); f.foreground(f.target); f.flushEvents();
                if (!settled) f.settleClientSwitch(command, null);
                else { pending.done(200, Fixture.inputContext(target), null); f.flush(); }
                f.completeClientTarget(target); f.flushEvents();
                assertEquals(target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                assertTrue("Returning to the app cannot restore suppressed navigation", f.openThreads.isEmpty());
            }
        }
    }

    @Test public void missingDefaultAllowsAnExplicitChoiceFromEveryManualStart() throws Exception {
        for (boolean pinned : new boolean[] { false, true }) for (String source : new String[] { "app", "headset", "start" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", pinned)); f.foreground(f.target);
                assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", f.target)));
                if (source.equals("app")) {
                    assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", f.target, "threadTitle", "Explicit target")));
                    assertEquals(f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                    assertNotNull(f.contexts.poll(10, TimeUnit.SECONDS));
                }
                else {
                    f.runtime.notificationAction(source, f.runtime.snapshot().getLong("connectionGeneration")); f.flush();
                    assertEquals(f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                    assertNotNull(f.contexts.poll(10, TimeUnit.SECONDS));
                }
                assertTrue(f.runtime.snapshot().isNull("nextRecordingTarget"));
            }
        }
    }

    @Test public void unpinnedManualStartKeepsForegroundThenDefaultPrecedence() throws Exception {
        for (boolean visible : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                f.settings(NativeVoiceJson.object("voiceThreadId", f.target, "voiceThreadTitle", "Default"));
                String other = UUID.randomUUID().toString();
                if (visible) f.foreground(other);
                assertNull(f.command("startManualListen", new JSONObject()));
                assertEquals(visible ? other : f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            }
        }
    }

    @Test public void rejectedArgumentsDoNotPartiallyApply() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String other = UUID.randomUUID().toString();
            f.recognizing(false);
            f.onOwner(() -> { set(f.runtime, "phase", "listening"); set(f.runtime, "nativeVisible", true); f.invoke("publish", new Class<?>[0]); });
            assertEquals("invalid_threadTitle", f.command("retargetActiveRecognition", NativeVoiceJson.object("threadId", other, "threadTitle", "")));
            JSONObject active = f.runtime.snapshot().getJSONObject("active");
            assertEquals(f.target, active.getString("recognitionThreadId")); assertEquals("Target", active.getString("recognitionThreadTitle"));
            String longTitle = new String(new char[513]).replace('\0', 'x');
            assertEquals("invalid_threadTitle", f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", other,
                "threadTitle", longTitle, "composerMode", "steer")));
            assertEquals("invalid_composerMode", f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", other,
                "threadTitle", "Title", "composerMode", "interrupt")));
            assertEquals("invalid_composerAvailable", f.command("setForegroundContext", NativeVoiceJson.object("visible", true, "threadId", other)));
            assertEquals("queue", field(f.runtime, "composerMode")); assertTrue(f.runtime.snapshot().getJSONObject("foreground").isNull("threadId"));
            assertNull(f.command("retargetActiveRecognition", NativeVoiceJson.object("threadId", other, "threadTitle", JSONObject.NULL)));
            assertEquals(other, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
        }
    }

    @Test public void speechFailureEndsOnlyItsRequestAndLateFailuresAreIgnored() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String request = f.media("speech");
            f.speechFailure(request, "speech_network_error");
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals("speech_network_error", f.lastError().getString("code"));
            f.speechFailure(request, "speech_network_error");
            assertEquals(1, f.errors("speech_network_error"));
            assertTrue("Provider failure does not introduce a persistent connection gate", (boolean) f.invokeResult("speechReady"));
        }
    }

    @Test public void providerChangeKeepsAnAdmittedInput() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.start();
            f.onOwner(() -> f.invoke("updateSettings", new Class<?>[] { JSONObject.class, boolean.class }, NativeVoiceJson.object("expectedRevision", 0,
                "patch", NativeVoiceJson.object("audioMode", "speak", "speechProvider", "server", "speechEndpoint", "http://127.0.0.1:9/v1")), false));
            assertFalse(f.runtime.snapshot().isNull("active"));
            assertFalse(f.store.journal(f.binding).getJSONObject(0).getBoolean("cancelled"));
        }
    }

    @Test public void nativeCredentialSaveRejectsRecordingThenPersistsWithoutPublishingTheSecret() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(true);
            RecognitionJob recording = f.synthetic;
            String secret = "runtime-private-speech-token";
            assertEquals("recording_settings_busy", f.credentialAction("save", secret, f.runtime.snapshot().getLong("connectionGeneration"), 1));
            assertFalse(recording.cancelled); assertFalse(f.runtime.snapshot().isNull("active"));
            assertNull(new SpeechCredentialStore(f.context).getCredential("server", "http://127.0.0.1:9/v1"));
            assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            Cue stopped = f.cue(NativeVoiceCue.Kind.FAILURE); f.runtime.drained(stopped.id); f.flush();
            assertNull(f.credentialAction("save", secret, f.runtime.snapshot().getLong("connectionGeneration"), 1));
            assertTrue(recording.cancelled); assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.runtime.snapshot().getJSONObject("speech").getBoolean("credentialConfigured"));
            assertFalse("Secrets never enter snapshots", f.runtime.snapshot().toString().contains(secret));
            assertEquals(secret, new SpeechCredentialStore(f.context).getCredential("server", "http://127.0.0.1:9/v1"));
            assertNull(f.credentialAction("remove", null, f.runtime.snapshot().getLong("connectionGeneration"), 1));
            assertFalse(f.runtime.snapshot().getJSONObject("speech").getBoolean("credentialConfigured"));
            assertNull(new SpeechCredentialStore(f.context).getCredential("server", "http://127.0.0.1:9/v1"));
        }
    }

    @Test public void credentialDialogRevisionAndConnectionChecksPrecedeAnyWrite() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false);
            long generation = f.runtime.snapshot().getLong("connectionGeneration");
            assertEquals("settings_revision_conflict", f.credentialAction("save", "stale-dialog-token", generation, 0));
            assertEquals("connection_changed", f.credentialAction("save", "stale-dialog-token", generation + 1, 1));
            assertNull(new SpeechCredentialStore(f.context).getCredential("server", "http://127.0.0.1:9/v1"));
            assertFalse(f.runtime.snapshot().isNull("active"));
        }
    }

    @Test public void credentialReplacementPreservesTheFinalTranscriptAndItsAdmission() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.result(f.recognizing(true), true, "Final text belongs to the input");
            Cue cue = f.cue(NativeVoiceCue.Kind.SUCCESS);
            assertNull(f.credentialAction("save", "replacement-speech-token", f.runtime.snapshot().getLong("connectionGeneration"), 1));
            assertFalse(f.runtime.snapshot().isNull("active"));
            f.runtime.drained(cue.id); f.flush();
            assertEquals(1, f.inputAttempts.get());
            assertNull(f.credentialAction("remove", null, f.runtime.snapshot().getLong("connectionGeneration"), 1));
            assertFalse(f.runtime.snapshot().isNull("active"));
            assertFalse(f.store.journal(f.binding).getJSONObject(0).getBoolean("cancelled"));
            assertEquals("Final text belongs to the input", f.lastRequest.get().getString("text"));
        }
    }

    @Test public void unreadableStoredCredentialKeepsSpeechUnavailable() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false);
            f.onOwner(() -> set(f.runtime, "speechCredentialError", true));
            assertFalse((boolean) f.invokeResult("speechReady"));
            assertEquals("speech_credential_storage_unavailable", f.credentialAction("test", null,
                f.runtime.snapshot().getLong("connectionGeneration"), 1));
        }
    }

    @Test public void resumeRequiresReadableCredentialsAndCompleteSpeechConfiguration() throws Exception {
        for (String missing : new String[] { "endpoint", "credential", "storage" }) {
            try (Fixture f = new Fixture(false, false)) {
                NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
                f.recognizing(false);
                f.onOwner(() -> { set(f.runtime, "active", null); set(f.runtime, "sessionStarted", false); f.invoke("publish", new Class<?>[0]); });
                assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
                f.onOwner(() -> {
                    if (missing.equals("endpoint")) {
                        NativeVoiceSettings settings = (NativeVoiceSettings) field(f.runtime, "settings");
                        set(f.runtime, "settings", settings.patch(settings.revision, NativeVoiceJson.object("speechEndpoint", "")));
                    } else if (missing.equals("credential")) set(f.runtime, "speechCredential", null);
                    else set(f.runtime, "speechCredentialError", true);
                    f.invoke("publish", new Class<?>[0]);
                });
                assertEquals("speechConfigurationRequired", f.runtime.snapshot().getString("readiness"));
                assertFalse(missing, f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
            }
        }
    }

    @Test public void deferredControlDiscardsOnlyItsSourceSummaryInEitherArrivalOrder() throws Exception {
        for (boolean controlFirst : new boolean[]{false, true}) for (boolean switchThread : new boolean[]{false, true}) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.foreground(f.target);
                f.settings(NativeVoiceJson.object("announceEvents", false, "readAloud", "summaries"));
                f.policy(true, false, "speak", new JSONArray(), "turn.summary_published");
                f.replay(false, f.target, "unrelated", "Active replay.");
                SpeechJob unrelated = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(unrelated);
                String destination = UUID.randomUUID().toString();
                JSONObject command = f.clientSwitch(destination, false);
                if (!switchThread) { NativeVoiceJson.put(command, "action", "end_interaction"); command.remove("listen"); command.remove("threadId"); command.remove("threadTitle"); }
                if (controlFirst) assertEquals("accepted", f.clientCommand(command).getString("status"));
                f.summaryNotice("source-summary", "client-source-turn", "Suppressed.", "speak");
                f.summaryNotice("other-summary", "another-turn", "Another summary.", "speak");
                if (!controlFirst) {
                    assertEquals(2, f.queued());
                    assertEquals("accepted", f.clientCommand(command).getString("status"));
                }
                assertEquals(1, f.queued()); assertFalse(unrelated.cancelled);
                assertEquals("accepted", f.settleClientSwitch(command, null).getString("status"));
                if (switchThread) {
                    f.takeClientTarget(destination).done(200, Fixture.inputContext(destination), null);
                    f.flush();
                }
                assertTrue(f.stagedClientActions().isEmpty());
                f.holdPlaybackValidation = true;
                f.runtime.drained(unrelated.id); f.flush();
                JSONObject current = Fixture.inputContext(f.target); NativeVoiceJson.put(current, "sourceTurnId", "another-turn");
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                SpeechJob other = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(other);
                assertEquals("Another summary.", other.text); assertEquals(0, f.queued());
                f.runtime.drained(other.id); f.flush(); assertTrue(f.speech.speechRequests.isEmpty());
            }
        }
    }

    @Test public void activeSummaryYieldsOnlyAtItsOwnSourceSettlement() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.foreground(f.target);
            f.settings(NativeVoiceJson.object("announceEvents", false, "readAloud", "summaries"));
            f.policy(true, false, "speak", new JSONArray(), "turn.summary_published"); f.holdPlaybackValidation = true;
            f.summaryNotice("active-summary", "client-source-turn", "Already active.", "speak");
            NativeVoiceHttp.Result playback = f.takeClientTarget(f.target);
            JSONObject action = f.clientSwitch(UUID.randomUUID().toString(), false);
            assertEquals("accepted", f.clientCommand(action).getString("status"));
            JSONObject current = Fixture.inputContext(f.target); NativeVoiceJson.put(current, "sourceTurnId", "client-source-turn");
            playback.done(200, current, null); f.flush();
            SpeechJob active = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(active);
            JSONObject otherTurn = NativeVoiceJson.copy(action); NativeVoiceJson.put(otherTurn, "sourceTurnId", "different-turn");
            assertEquals("noop", f.settleClientSwitch(otherTurn, null).getString("status")); assertFalse(active.cancelled);
            assertEquals("accepted", f.settleClientSwitch(action, null).getString("status")); assertTrue(active.cancelled);
        }
    }

    @Test public void backgroundSummaryChecksItsExactSettledSourceAtPlaybackAndListen() throws Exception {
        for (String outcome : new String[] {"unavailable", "newerTurn", "changedBeforeListen"}) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("announceEvents", false, "readAloud", "summaries", "autoListen", true));
                f.policy(true, false, "speakThenListen", new JSONArray(), "turn.summary_published");
                f.holdPlaybackValidation = true;
                f.receiveReply("Long reply", true);
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.speechRequests.isEmpty());
                f.summaryNotice("summary-event", "turn-one", "Short reply.", "speakThenListen");
                JSONObject current = Fixture.inputContext(f.target);
                NativeVoiceJson.put(current, "automaticListenEligible", true);
                NativeVoiceJson.put(current, "sourceTurnId", outcome.equals("newerTurn") ? "turn-two" : "turn-one");
                f.takeClientTarget(f.target).done(outcome.equals("unavailable") ? 503 : 200, outcome.equals("unavailable") ? null : current, null);
                f.flush();
                if (outcome.equals("changedBeforeListen")) {
                    SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken); assertEquals("Short reply.", spoken.text);
                    f.runtime.playbackSubmitted(spoken.id); f.runtime.drained(spoken.id); f.flush();
                    NativeVoiceJson.put(current, "sourceTurnId", "turn-two");
                    f.takeClientTarget(f.target).done(200, current, null); f.flush();
                }
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }
    @Test public void editingPlaybackDiscardsEmptyDefaultHeldAutomationFollowup() throws Exception {
        for (boolean reset : new boolean[]{false, true}) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("autoListen", true, "keepListeningByDefault", true));
                f.policy(true, false, "speakThenListen", new JSONArray(), "automation.started");
                String source = UUID.randomUUID().toString();
                f.receiveFollowupNotice(source, f.target, NativeVoiceJson.object("readAloud", "none", "announceEvents", true));
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                f.runtime.playbackSubmitted(spoken.id); f.runtime.drained(spoken.id); f.flush();
                JSONObject current = Fixture.inputContext(f.target);
                NativeVoiceJson.put(current, "automaticListenEligible", true);
                NativeVoiceJson.put(current, "activityToken", "historical-notice-epoch");
                NativeVoiceJson.put(current, "sourceTurnId", "notice-turn");
                for (int i = 0; i < 2; i++) {
                    f.takeClientTarget(f.target).done(200, current, null); f.flush();
                }
                RecognitionJob recognition = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(recognition);
                Object active = field(f.runtime, "active");
                assertTrue((boolean) field(active, "adopted")); assertFalse((boolean) field(active, "automaticStart"));
                assertNull(field(f.runtime, "captureOwner")); String recordingId = (String) field(active, "recordingId");

                f.wire(NativeVoiceSse.PLAYBACK_CHANGED, NativeVoiceJson.object("threadId", reset ? null : source, "revision", 1));
                recognition.ready(); f.flush();
                assertTrue(recognition.cancelled); assertNull(field(f.runtime, "captureOwner"));
                assertTrue(f.runtime.snapshot().isNull("active")); f.assertRecordingDiscarded(recordingId);
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertEquals(0, f.inputAttempts.get());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void overrideFollowupNeedsAnAudibleFinalAndCurrentThreadPolicy() throws Exception {
        for (String outcome : new String[] { "listen", "speakOnly", "noAudio", "resetDuringSpeech", "changedBeforeArming" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("announceEvents", true, "readAloud", "summaries", "autoListen", true));
                boolean mayListen = !outcome.equals("speakOnly");
                f.policy(true, false, mayListen ? "speakThenListen" : "none");
                f.receiveReply("Full response.", mayListen, true);
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                assertEquals("Full response.", spoken.text);
                f.wire(NativeVoiceSse.PLAYBACK_CHANGED, NativeVoiceJson.object("threadId", UUID.randomUUID().toString(), "revision", 1));
                assertFalse(spoken.cancelled);
                if (outcome.equals("resetDuringSpeech")) {
                    f.wire(NativeVoiceSse.PLAYBACK_CHANGED, NativeVoiceJson.object("threadId", null, "revision", 2));
                    assertTrue(spoken.cancelled);
                } else {
                    if (!outcome.equals("noAudio")) f.runtime.playbackSubmitted(spoken.id);
                    f.runtime.drained(spoken.id); f.flush();
                }
                if (outcome.equals("listen") || outcome.equals("changedBeforeArming")) {
                    NativeVoiceHttp.Result fresh = f.takeClientTarget(f.target);
                    JSONObject current = f.automaticContext();
                    if (outcome.equals("changedBeforeArming"))
                        f.wire(NativeVoiceSse.PLAYBACK_CHANGED, NativeVoiceJson.object("threadId", f.target, "revision", 2));
                    fresh.done(200, current, null); f.flush();
                    if (outcome.equals("listen")) {
                        f.takeClientTarget(f.target).done(200, current, null); f.flush();
                        assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                        continue;
                    }
                }
                assertTrue(outcome, f.runtime.snapshot().isNull("active"));
                assertTrue(outcome, f.contexts.isEmpty()); assertTrue(outcome, f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void speechContentEditsPreserveActivePlaybackAndRebuildQueuedSpeech() throws Exception {
        for (String content : new String[] { "announcements", "messages" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speak");
                String current = f.receiveReply("Current answer", false);
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                assertEquals("Queued reply\n\nSpeak after the current interaction\n\nCurrent answer", spoken.text);
                spoken.listener.pcm(spoken.id, 24000, new byte[960]); f.flush();
                assertEquals("speaking", f.runtime.snapshot().getString("phase"));
                String queued = f.receiveReply("Queued answer", false); assertEquals(1, f.queued());

                f.settings(NativeVoiceJson.object("announceEvents", !content.equals("messages"), "readAloud", content.equals("announcements") ? "none" : "messages"));
                assertFalse("Changing content must not cancel the current TTS request", spoken.cancelled);
                assertEquals(current, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertEquals("speaking", f.runtime.snapshot().getString("phase"));
                assertEquals(1, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());

                f.runtime.drained(spoken.id); f.flush();
                SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                assertEquals(queued, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertEquals(content.equals("messages") ? "Queued answer" : "Queued reply\n\nSpeak after the current interaction", next.text);
                assertFalse(spoken.cancelled); assertEquals(0, f.queued());
                f.runtime.drained(next.id); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());
                assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void switchingToInputCancelsAutomaticSpeechAndPreservesQueuedSilentFollowup() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.foreground(f.target); f.policy(true, false, "speakThenListen");
            f.settings(NativeVoiceJson.object("autoListen", true));
            f.receiveReply("Current answer", true);
            SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
            f.runtime.playbackSubmitted(spoken.id); f.flush();
            assertEquals("speaking", f.runtime.snapshot().getString("phase"));
            String queued = f.receiveReply("Queued answer", true); assertEquals(1, f.queued());

            f.settings(NativeVoiceJson.object("audioMode", "input"));
            assertTrue("The audio_mode_changed path cancels the active automatic TTS request", spoken.cancelled);
            assertEquals(queued, f.runtime.snapshot().getJSONObject("active").getString("id"));
            assertEquals("validating", f.runtime.snapshot().getString("phase"));
            assertEquals(0, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
            // A cancelled speech request cannot finish or fail the queued completion's silent follow-up.
            f.runtime.drained(spoken.id);
            spoken.listener.failed(spoken.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.HTTP, "speech_http_error", 500));
            f.flush(); assertEquals(queued, f.runtime.snapshot().getJSONObject("active").getString("id"));

            JSONObject current = Fixture.inputContext(f.target);
            NativeVoiceJson.put(current, "automaticListenEligible", true);
            NativeVoiceJson.put(current, "activityToken", "queued-reply-epoch");
            NativeVoiceJson.put(current, "sourceTurnId", "unrelated-turn");
            for (int validation = 0; validation < 2; validation++) {
                assertTrue(f.speech.transcriptions.isEmpty());
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
            }
            RecognitionJob capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
            assertEquals(queued, f.runtime.snapshot().getJSONObject("active").getString("id"));
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
            assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.speech.speechRequests.isEmpty());
            assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void captureSettingsEditsKeepSpeakingAndApplyToItsAutomaticFollowup() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            String playback = f.automaticRecognizing(false);
            Object item = field(f.runtime, "active");
            SpeechJob speech = new SpeechJob(playback, "Ready for a reply", null);
            f.onOwner(() -> {
                ((NativeVoiceRecording) field(item, "recording")).discard(); set(item, "recording", null); set(item, "recordingId", null);
                set(item, "captureId", null); set(item, "ttsId", playback); set(item, "speechRequest", speech);
                set(f.runtime, "phase", "speaking"); f.invoke("publish", new Class<?>[0]);
            });
            String activeId = f.runtime.snapshot().getJSONObject("active").getString("id");
            f.settings(NativeVoiceJson.object("recognitionStartTimeoutMs", 1000, "recognitionCompletionTimeoutMs", 2000,
                "recognitionResultTimeoutMs", 90000, "recognitionEndSilenceMs", 100, "inputDevice", NativeVoiceJson.object("type", 7, "address", null, "name", "Changed headset")));
            assertEquals(activeId, f.runtime.snapshot().getJSONObject("active").getString("id"));
            assertEquals("speaking", f.runtime.snapshot().getString("phase")); assertFalse(speech.cancelled);
            assertTrue((boolean) field(item, "followUp"));
            f.runtime.drained(playback); f.flush();
            JSONObject context = NativeVoiceJson.object("threadId", f.target, "threadTitle", "Current server title", "progressMuted", false, "progressParkRevision", 0, "activityToken", "automatic-retry-epoch", "userInputRevision", 0,
                "authority", "current", "runState", "idle", "automaticListenEligible", true, "manualListenStatus", "ready",
                "steer", NativeVoiceJson.object("availability", "unavailable"));
            for (int validation = 0; validation < 2; validation++) {
                NativeVoiceHttp.Result reply = f.contexts.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
                reply.done(200, context, null); f.flush();
            }
            RecognitionJob capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
            assertEquals(90000, capture.resultTimeout);
            AtomicInteger reads = new AtomicInteger();
            NativeVoiceAudio.setTestSource(() -> captureFrame(reads.getAndIncrement() == 0 ? 1000 : 0));
            capture.ready(); awaitCommit(f, capture);
            assertEquals("The next capture uses the new 100 ms silence deadline", 9600, capture.bytes);
        }
    }

    @Test public void profileRemovalPreservesDeviceSpeechSecretsEvenWhenVoiceRecordCleanupFails() throws Exception {
        for (boolean throughPlugin : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                SpeechCredentialStore speech = new SpeechCredentialStore(f.context);
                ClientCredentialStore pairing = new ClientCredentialStore(f.context);
                speech.setCredential("server", "https://speech.example/v1", "profile-speech-token");
                pairing.setCredential(f.profile, f.origin, "profile-pairing-token");
                File directory = f.store.directory(f.binding);
                int mode = Os.stat(directory.getPath()).st_mode & 0777;
                try {
                    Os.chmod(directory.getPath(), 0500);
                    if (throughPlugin) assertThrows(Exception.class, () -> ClientCredentialsPlugin.removeProfileCredentials(f.context, f.profile, f.runtime::profileRemoved));
                    else assertThrows(Exception.class, () -> f.runtime.profileRemoved(f.profile));
                    assertEquals("profile-speech-token", speech.getCredential("server", "https://speech.example/v1"));
                    if (throughPlugin) assertNull(pairing.getCredential(f.profile, f.origin));
                    assertNull("Profile removal disconnects before any cleanup", field(f.runtime, "binding"));
                } finally { Os.chmod(directory.getPath(), mode); pairing.removeProfileCredentials(f.profile); }
            }
        }
    }

    @Test public void pairingRemovalFailureReachesTheCallerWithoutDeletingDeviceSpeechCredentials() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            SpeechCredentialStore speech = new SpeechCredentialStore(f.context);
            ClientCredentialStore pairing = new ClientCredentialStore(f.context);
            speech.setCredential("server", "https://speech.example/v1", "device-speech-token");
            pairing.setCredential(f.profile, f.origin, "profile-pairing-token");
            File blocked = new File(new File(new File(f.context.getNoBackupFilesDir(), "credentials"), hash(f.profile)), "blocked");
            assertTrue(blocked.mkdir()); File retained = new File(blocked, "retained"); assertTrue(retained.createNewFile());
            try {
                Exception error = assertThrows(Exception.class,
                    () -> ClientCredentialsPlugin.removeProfileCredentials(f.context, f.profile, f.runtime::profileRemoved));
                assertEquals("credential_removal_failed", error.getMessage());
                assertEquals("device-speech-token", speech.getCredential("server", "https://speech.example/v1"));
                assertNull(field(f.runtime, "binding"));
            } finally {
                assertTrue(retained.delete()); assertTrue(blocked.delete()); pairing.removeProfileCredentials(f.profile);
            }
        }
    }

    @Test public void equivalentMicrophonePreferenceCanBeSavedDuringRecordingButChangingItIsRejected() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false); RecognitionJob recording = f.synthetic;
            f.onOwner(() -> {
                NativeVoiceSettings previous = (NativeVoiceSettings) field(f.runtime, "settings");
                NativeVoiceSettings selected = previous.patch(previous.revision, NativeVoiceJson.object("inputDevice",
                    NativeVoiceJson.object("type", 7, "address", null, "name", "Headset")));
                set(f.runtime, "settings", selected); set(field(f.runtime, "active"), "recordingSettings", selected); f.invoke("publish", new Class<?>[0]);
            });
            f.settings(NativeVoiceJson.object("ttsGain", 80, "inputDevice", NativeVoiceJson.object("name", "Headset", "address", null, "type", 7)));
            assertEquals("recording_settings_busy", f.command("updateSettings", NativeVoiceJson.object("expectedRevision",
                f.runtime.snapshot().getLong("settingsRevision"), "patch", NativeVoiceJson.object("inputDevice", null))));
            assertFalse(recording.cancelled); assertFalse(f.runtime.snapshot().isNull("active"));
            assertEquals("Headset", f.runtime.snapshot().getJSONObject("settings").getJSONObject("inputDevice").getString("name"));
        }
    }

    @Test public void audioDeviceCallbacksPublishFreshInventoryWithoutStartingOrReplacingCapture() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false);
            JSONObject before = f.runtime.snapshot();
            BlockingQueue<JSONObject> inventories = new LinkedBlockingQueue<>();
            NativeVoiceRuntime.Observer observer = (name, value) -> { if (name.equals("inputDevicesChanged")) inventories.add(value); };
            f.runtime.observe(observer);
            try {
                NativeVoiceAudio audio = (NativeVoiceAudio) field(f.runtime, "audio");
                android.media.AudioDeviceCallback callback = (android.media.AudioDeviceCallback) field(audio, "deviceCallback");
                callback.onAudioDevicesRemoved(new android.media.AudioDeviceInfo[0]);
                JSONObject removed = inventories.poll(10, TimeUnit.SECONDS); assertNotNull(removed);
                assertEquals(audio.devices().toString(), removed.getJSONArray("devices").toString());
                callback.onAudioDevicesAdded(new android.media.AudioDeviceInfo[0]);
                JSONObject added = inventories.poll(10, TimeUnit.SECONDS); assertNotNull(added);
                assertEquals(audio.devices().toString(), added.getJSONArray("devices").toString());
                f.flush(); JSONObject after = f.runtime.snapshot();
                assertEquals(before.getJSONObject("active").getString("id"), after.getJSONObject("active").getString("id"));
                assertEquals(before.getString("phase"), after.getString("phase"));
                assertEquals(before.getJSONObject("settings").toString(), after.getJSONObject("settings").toString());
                assertNull(field(audio, "recorder"));
            } finally { f.runtime.unobserve(observer); }
        }
    }

    @Test public void speechPlaybackEditsPreserveCaptureAndRecognitionEditsAreRejected() throws Exception {
        for (JSONObject patch : new JSONObject[] { NativeVoiceJson.object("ttsVoice", "nova"),
            NativeVoiceJson.object("ttsSpeed", 1.5), NativeVoiceJson.object("sttModel", "other-stt") }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(false); RecognitionJob recording = f.synthetic;
                JSONObject catalog = NativeSpeechCatalog.empty("server");
                NativeVoiceJson.put(catalog, "voices", new JSONArray().put("coral").put("nova"));
                AtomicReference<String> cancelledTest = new AtomicReference<>();
                f.onOwner(() -> {
                    set(f.runtime, "speechCatalog", catalog); set(f.runtime, "catalogStatus", "ready");
                    set(f.runtime, "credentialTestReply", new NativeVoiceRuntime.Reply() {
                        public void done(JSONObject value) { fail("An obsolete credential test cannot succeed"); }
                        public void failed(String code, String message) { cancelledTest.set(code); }
                    });
                });
                long generation = (long) field(f.runtime, "catalogGeneration");
                String result = f.command("updateSettings", NativeVoiceJson.object("expectedRevision", 1, "patch", patch));
                assertFalse(recording.cancelled); assertFalse(f.runtime.snapshot().isNull("active"));
                if (patch.has("sttModel")) { assertEquals("recording_settings_busy", result); assertNull(cancelledTest.get()); }
                else { assertNull(result); assertEquals("speech_configuration_changed", cancelledTest.get()); }
                assertEquals(generation, field(f.runtime, "catalogGeneration"));
                assertEquals(NativeSpeechCatalog.picker(catalog).toString(), f.runtime.snapshot().getJSONObject("speech").getJSONObject("catalog").toString());
                assertEquals("ready", f.runtime.snapshot().getJSONObject("speech").getString("catalogStatus"));
            }
        }
    }

    @Test public void inFlightCatalogSurvivesVoiceEditAndSpeechModelChangeRefetchesItsVoices() throws Exception {
        try (Fixture f = new Fixture(false, false); CatalogPeer peer = new CatalogPeer("catalog-test-token")) {
            f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            new SpeechCredentialStore(f.context).setCredential("server", peer.endpoint(), "catalog-test-token");
            f.settings(NativeVoiceJson.object("speechEndpoint", peer.endpoint()));
            CountDownLatch discovered = new CountDownLatch(1); AtomicReference<String> failure = new AtomicReference<>();
            f.runtime.command("refreshSpeechCatalog", NativeVoiceJson.object("force", true), false, new NativeVoiceRuntime.Reply() {
                public void done(JSONObject value) { discovered.countDown(); }
                public void failed(String code, String message) { failure.set(code); discovered.countDown(); }
            });
            CountDownLatch firstResponse = peer.next();
            assertTrue("Refresh replies before its network response", discovered.await(1, TimeUnit.SECONDS));
            assertNull(f.command("refreshSpeechCatalog", NativeVoiceJson.object("force", false)));
            assertNull(f.command("refreshSpeechCatalog", NativeVoiceJson.object("force", true)));
            f.settings(NativeVoiceJson.object("ttsVoice", "nova", "ttsSpeed", 1.5));
            assertEquals("loading", f.runtime.snapshot().getJSONObject("speech").getString("catalogStatus"));
            firstResponse.countDown(); awaitCatalog(f); assertNull(failure.get());
            assertEquals("[\"first-voice\"]", f.runtime.snapshot().getJSONObject("speech").getJSONObject("catalog").getJSONArray("voices").toString());
            f.settings(NativeVoiceJson.object("ttsModel", "second-tts"));
            CountDownLatch secondResponse = peer.next();
            assertEquals("loading", f.runtime.snapshot().getJSONObject("speech").getString("catalogStatus"));
            assertTrue(f.runtime.snapshot().getJSONObject("speech").isNull("catalog"));
            secondResponse.countDown();
            long deadline = android.os.SystemClock.elapsedRealtime() + 10000;
            while (f.runtime.snapshot().getJSONObject("speech").getString("catalogStatus").equals("loading") &&
                android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
            f.flush();
            assertEquals("[\"second-voice\"]", f.runtime.snapshot().getJSONObject("speech").getJSONObject("catalog").getJSONArray("voices").toString());
            assertEquals(2, peer.requests.get());
            assertNull(f.command("refreshSpeechCatalog", NativeVoiceJson.object("force", false)));
            peer.assertNoFurtherRequests(2);
        }
    }

    @Test public void failedRefreshRetainsCachedChoicesUntilAuthenticationIsRejected() throws Exception {
        try (Fixture f = new Fixture(false, false); CatalogPeer peer = new CatalogPeer("catalog-test-token")) {
            f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            new SpeechCredentialStore(f.context).setCredential("server", peer.endpoint(), "catalog-test-token");
            f.settings(NativeVoiceJson.object("speechEndpoint", peer.endpoint()));
            discover(f, peer);
            JSONObject catalog = f.runtime.snapshot().getJSONObject("speech").getJSONObject("catalog");
            JSONObject selections = f.runtime.snapshot().getJSONObject("settings");
            for (int response : new int[] { 503, 200, 401 }) {
                peer.status = response; peer.malformed = response == 200;
                assertNull(f.command("refreshSpeechCatalog", NativeVoiceJson.object("force", true)));
                peer.next().countDown(); awaitCatalogStatus(f, "error");
                JSONObject speech = f.runtime.snapshot().getJSONObject("speech");
                if (response == 401) {
                    assertTrue(speech.isNull("catalog"));
                    assertFalse(new File(f.store.directory(f.binding), "speech-catalog.enc").exists());
                } else assertEquals(catalog.toString(), speech.getJSONObject("catalog").toString());
                assertEquals(selections.toString(), f.runtime.snapshot().getJSONObject("settings").toString());
            }
        }
    }

    @Test public void expiredCacheRefreshesWithoutClearingChoicesOrStartingVoice() throws Exception {
        try (Fixture f = new Fixture(false, false); CatalogPeer peer = new CatalogPeer("catalog-test-token")) {
            f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            new SpeechCredentialStore(f.context).setCredential("server", peer.endpoint(), "catalog-test-token");
            f.settings(NativeVoiceJson.object("speechEndpoint", peer.endpoint())); discover(f, peer);
            f.settings(NativeVoiceJson.object("audioMode", "off"));
            NativeSpeechCatalogCache saved = (NativeSpeechCatalogCache) field(f.runtime, "catalogCache");
            f.onOwner(() -> set(f.runtime, "catalogCache", new NativeSpeechCatalogCache(saved.scope,
                System.currentTimeMillis() - NativeSpeechCatalogCache.FRESH_MS, saved.catalog)));
            assertNull(f.command("refreshSpeechCatalog", NativeVoiceJson.object("force", false)));
            CountDownLatch response = peer.next();
            assertEquals("loading", f.runtime.snapshot().getJSONObject("speech").getString("catalogStatus"));
            assertEquals(NativeSpeechCatalog.picker(saved.catalog).toString(), f.runtime.snapshot().getJSONObject("speech").getJSONObject("catalog").toString());
            assertEquals("off", f.runtime.snapshot().getString("phase"));
            assertNull(field(f.runtime, "sessionStartId")); assertFalse((boolean) field(f.runtime, "sessionStarted"));
            response.countDown(); awaitCatalog(f);
        }
    }

    @Test public void switchingDiscoveredEndpointsUsesOnlyTheNewEndpointsStoredToken() throws Exception {
        try (Fixture f = new Fixture(false, false); CatalogPeer first = new CatalogPeer("endpoint-a-token");
             CatalogPeer second = new CatalogPeer("endpoint-b-token")) {
            f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            SpeechCredentialStore credentials = new SpeechCredentialStore(f.context);
            credentials.setCredential("server", first.endpoint(), "endpoint-a-token");
            credentials.setCredential("server", second.endpoint(), "endpoint-b-token");
            f.settings(NativeVoiceJson.object("speechEndpoint", first.endpoint()));
            discover(f, first);
            f.settings(NativeVoiceJson.object("speechEndpoint", second.endpoint()));
            second.next().countDown(); awaitCatalog(f);
            assertEquals(second.endpoint(), f.runtime.snapshot().getJSONObject("settings").getString("speechEndpoint"));
            assertTrue(f.runtime.snapshot().getJSONObject("speech").getBoolean("credentialConfigured"));
            first.assertNoFurtherRequests(1); second.assertNoFurtherRequests(1);
        }
    }

    @Test public void switchingADiscoveredEndpointToOneWithoutACredentialDoesNotSendDiscovery() throws Exception {
        try (Fixture f = new Fixture(false, false); CatalogPeer first = new CatalogPeer("endpoint-a-token");
             CatalogPeer withoutCredential = new CatalogPeer("no-token-was-saved-for-this-endpoint")) {
            f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            new SpeechCredentialStore(f.context).setCredential("server", first.endpoint(), "endpoint-a-token");
            f.settings(NativeVoiceJson.object("speechEndpoint", first.endpoint()));
            discover(f, first);
            f.settings(NativeVoiceJson.object("speechEndpoint", withoutCredential.endpoint()));
            JSONObject speech = f.runtime.snapshot().getJSONObject("speech");
            assertEquals("idle", speech.getString("catalogStatus")); assertTrue(speech.isNull("catalog"));
            assertFalse(speech.getBoolean("credentialConfigured")); assertNull(field(f.runtime, "catalogCall"));
            first.assertNoFurtherRequests(1); withoutCredential.assertNoFurtherRequests(0);
        }
    }

    @Test public void finalizedAutomaticTranscriptSurvivesPolicyChangeAndStreamLoss() throws Exception {
        for (String interruption : new String[] { "policy", "stream" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.result(f.automaticRecognizing(true), true, "Finalized before the interruption");
                Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
                if (interruption.equals("policy")) f.policy(true, true);
                else { f.onOwner(() -> f.invoke("streamFailed", new Class<?>[] { String.class }, "stream_closed")); f.flush(); }
                assertFalse("A finalized transcript keeps its admission semantics", f.runtime.snapshot().isNull("active"));
                f.runtime.drained(cue.id); f.flush();
                assertEquals(1, f.inputAttempts.get()); assertEquals("Finalized before the interruption", f.lastRequest.get().getString("text"));
            }
        }
    }

    @Test public void automaticRecordingBeforeFinalizationIsStillCancelledByPolicyChange() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String request = f.automaticRecognizing(true);
            f.policy(true, true);
            assertTrue(f.runtime.snapshot().isNull("active"));
            f.result(request, true, "Too late");
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void liveStreamWithoutPolicyFailsOnceAndRetries() throws Exception {
        for (boolean policyKnown : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                long[] generation = new long[1];
                f.onOwner(() -> {
                    set(f.runtime, "sessionStarted", true); set(f.runtime, "policyKnown", policyKnown);
                    generation[0] = (long) field(f.runtime, "streamGeneration");
                    f.invoke("streamLive", new Class<?>[] { long.class }, generation[0]);
                });
                Thread.sleep(NativeVoiceRuntime.POLICY_AFTER_LIVE_MS + 500); f.flush();
                if (policyKnown) {
                    assertEquals(generation[0], field(f.runtime, "streamGeneration")); assertEquals(0, field(f.runtime, "streamFailures"));
                } else {
                    assertEquals(1, field(f.runtime, "streamFailures"));
                    assertEquals("notification_policy_unavailable", f.lastError().getString("code"));
                    assertEquals(1, f.errors("notification_policy_unavailable"));
                }
            }
        }
    }

    @Test public void inFlightAdmissionOutlivingAReconnectToTheSameBindingReconcilesReadOnly() throws Exception {
        for (boolean sameBinding : new boolean[] { true, false }) {
            try (Fixture f = new Fixture(false, false)) {
                NativeVoiceHttp.Result first = f.start();
                f.onOwner(() -> {
                    set(f.runtime, "active", null); set(f.runtime, "phase", "idle");
                    set(f.runtime, "connectionGeneration", (long) field(f.runtime, "connectionGeneration") + 1);
                    if (!sameBinding) set(f.runtime, "binding", NativeVoiceStore.binding(f.profile + "-other", f.origin, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
                });
                first.done(503, null, null); f.flush();
                assertEquals("Recovery never resends", 1, f.inputAttempts.get());
                if (sameBinding) {
                    assertEquals(1, f.receiptReads.get()); assertEquals(1, f.errors("input_outcome_uncertain"));
                    assertEquals("uncertain", f.runtime.snapshot().getJSONArray("recovery").getJSONObject(0).getString("status"));
                } else {
                    assertEquals(0, f.receiptReads.get());
                    assertEquals("The old binding keeps its entry for its next connection", 1, f.store.journal(f.binding).length());
                }
            }
        }
    }

    @Test public void allHttpRejectionsFailTheChunkWithoutSendingLaterChunks() throws Exception {
        for (int rejection : new int[] { 400, 409 }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(false);
                f.onOwner(() -> {
                    Object active = field(f.runtime, "active"); set(active, "captureId", null); set(active, "recording", null);
                    @SuppressWarnings("unchecked") List<String> chunks = (List<String>) field(active, "chunks");
                    chunks.add("```"); chunks.add("Spoken chunk");
                    Method speak = NativeVoiceRuntime.class.getDeclaredMethod("speakChunk", Class.forName("dev.sedes.local.NativeVoiceRuntime$Active"));
                    speak.setAccessible(true); speak.invoke(f.runtime, active);
                });
                SpeechJob request = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(request);
                assertEquals("```", request.text);
                request.listener.failed(request.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.HTTP, "speech_http_error", rejection));
                f.flush(); assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals("speech_http_error", f.lastError().getString("code"));
                assertTrue("Failed speech must cancel its request handle", request.cancelled);
                assertTrue("A failed item does not continue to its next chunk", f.speech.speechRequests.isEmpty());
            }
        }
    }

    @Test public void configuredTranscriptionStartsPcm24kCaptureAndLocalSilenceCommitsExactlyOnce() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.recognizing(false);
            f.runtime.inputCaptures.enabled(true);
            AtomicInteger microphoneReads = new AtomicInteger();
            NativeVoiceAudio.setTestSource(() -> captureFrame(microphoneReads.getAndIncrement() == 0 ? 1000 : 0));
            f.onOwner(() -> {
                NativeVoiceSettings settings = (NativeVoiceSettings) field(f.runtime, "settings");
                set(f.runtime, "settings", settings.patch(settings.revision, NativeVoiceJson.object(
                    "recognitionEndSilenceMs", 300, "recognitionResultTimeoutMs", 90000)));
                f.invoke("beginCapture", new Class<?>[] { Class.forName("dev.sedes.local.NativeVoiceRuntime$Active") }, field(f.runtime, "active"));
            });
            RecognitionJob request = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(request);
            assertEquals(90000, request.resultTimeout);
            assertEquals("arming", f.runtime.snapshot().getString("phase"));
            assertEquals("The microphone waits for session.updated", 0, microphoneReads.get());
            request.ready();
            awaitCommit(f, request);
            assertEquals(1, request.commits);
            assertEquals("100 ms speech plus 300 ms local end silence at 24 kHz", 4 * 4800, request.bytes);
            assertEquals("recognizing", f.runtime.snapshot().getString("phase"));
            f.runtime.captured(request.captureId, captureFrame(1000)); f.runtime.captureEnded(request.captureId); f.flush();
            assertEquals(1, request.commits); assertEquals(4 * 4800, request.bytes);
            request.complete("One locally finalized utterance"); f.flush();
            assertEquals(1, f.inputAttempts.get());
            assertEquals("One locally finalized utterance", f.lastRequest.get().getString("text"));
            request.complete("Late duplicate"); f.flush(); assertEquals(1, f.inputAttempts.get());
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            f.runtime.inputCaptures.snapshot().write(out);
            try (var zip = new java.util.zip.ZipInputStream(new java.io.ByteArrayInputStream(out.toByteArray()))) {
                assertEquals("recording-1/timeline.json", zip.getNextEntry().getName());
                String raw = new String(readEntry(zip), StandardCharsets.UTF_8);
                assertEquals("SILENCE", new JSONObject(raw).getString("stopReason"));
                assertTrue(raw.contains("One locally finalized utterance"));
                assertFalse(raw.contains("Late duplicate"));
                assertFalse(f.runtime.readDiagnostics().toString().contains("One locally finalized utterance"));
                assertEquals("recording-1/input.wav", zip.getNextEntry().getName());
                assertEquals(44 + request.bytes, readEntry(zip).length);
                assertEquals("recording-1/decisions.csv", zip.getNextEntry().getName());
                assertTrue(new String(readEntry(zip), StandardCharsets.UTF_8).contains(",300,SILENCE"));
                assertEquals("recording-1/levels.csv", zip.getNextEntry().getName());
                assertEquals(21, new String(readEntry(zip), StandardCharsets.UTF_8).split("\n").length);
            }
        }
    }

    private static byte[] readEntry(java.util.zip.ZipInputStream zip) throws java.io.IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[4096];
        for (int n; (n = zip.read(buffer)) != -1;) out.write(buffer, 0, n);
        return out.toByteArray();
    }

    @Test public void noSpeechTimeoutAndSourceEndCancelWithoutCommitRetryOrInput() throws Exception {
        for (boolean cues : new boolean[] { false, true }) {
            for (boolean sourceEnds : new boolean[] { false, true }) {
                try (Fixture f = new Fixture(false, false)) {
                    NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
                    f.recognizing(cues);
                    AtomicInteger reads = new AtomicInteger();
                    NativeVoiceAudio.setTestSource(() -> sourceEnds && reads.getAndIncrement() >= 3 ? null : captureFrame(0));
                    f.onOwner(() -> {
                        NativeVoiceSettings settings = (NativeVoiceSettings) field(f.runtime, "settings");
                        set(f.runtime, "settings", settings.patch(settings.revision, NativeVoiceJson.object("recognitionStartTimeoutMs", 1000)));
                        f.invoke("beginCapture", new Class<?>[] { Class.forName("dev.sedes.local.NativeVoiceRuntime$Active") }, field(f.runtime, "active"));
                    });
                    RecognitionJob request = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(request);
                    request.ready();
                    long deadline = android.os.SystemClock.elapsedRealtime() + 10000;
                    while (!request.cancelled && android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
                    f.flush(); assertTrue(request.cancelled); assertEquals(0, request.commits);
                    assertEquals("Unsealed quiet audio remains local until the no-speech attempt is discarded", 0, request.bytes);
                    if (cues) { Cue failure = f.cue(NativeVoiceCue.Kind.FAILURE); f.runtime.drained(failure.id); f.flush(); }
                    assertTrue(f.runtime.snapshot().isNull("active"));
                    request.complete(""); request.complete("Late transcript");
                    request.ready(); f.runtime.captureEnded(request.captureId); f.flush();
                    assertEquals(0, request.commits); assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.cues.isEmpty());
                    assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                }
            }
        }
    }

    @Test public void directMicRetriesOneBlankSilentlyThenEndsOnAnotherBlankOrNoSpeech() throws Exception {
        for (boolean cues : new boolean[] { true, false }) for (boolean noSpeech : new boolean[] { true, false }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input");
                f.settings(NativeVoiceJson.object("recognitionCues", cues, "recognitionEndSilenceMs", 100, "recognitionStartTimeoutMs", 1000));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                assertNull(f.command("startManualListen", new JSONObject()));
                f.validateClientTarget(f.target);
                if (cues) { f.runtime.drained(f.cue(NativeVoiceCue.Kind.START).id); f.flush(); }
                String interaction = f.runtime.snapshot().getJSONObject("active").getString("id");
                RecognitionJob first = f.nextRecognition();
                f.completeBriefSpeech(first, " \u00a0 ");
                assertTrue(first.cancelled); assertTrue(f.cues.isEmpty());
                RecognitionJob second = f.nextRecognition();
                assertNotEquals(first.captureId, second.captureId);
                assertEquals("arming", f.runtime.snapshot().getString("phase"));
                assertEquals(interaction, f.runtime.snapshot().getJSONObject("active").getString("id"));
                first.ready(); first.complete("Late transcript"); f.runtime.captureEnded(first.captureId); f.flush();
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
                if (noSpeech) {
                    NativeVoiceAudio.setTestSource(() -> captureFrame(0));
                    second.ready();
                    long deadline = android.os.SystemClock.elapsedRealtime() + 10000;
                    while (!second.cancelled && android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
                    f.flush(); assertTrue(second.cancelled); assertEquals(0, second.commits);
                } else f.completeBriefSpeech(second, "");
                if (cues) {
                    Cue failure = f.cue(NativeVoiceCue.Kind.FAILURE);
                    f.runtime.drained(failure.id); f.runtime.failed(failure.id, "playback_failed"); f.flush();
                }
                second.complete("Too late"); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void handsFreeKeepsRetryingBlankSpeechUntilRealWordsOrAStopCommand() throws Exception {
        for (boolean stop : new boolean[]{false, true}) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            f.settings(NativeVoiceJson.object("recognitionCues", false, "recognitionEndSilenceMs", 100));
            assertNull(f.command("startManualListen", NativeVoiceJson.object("continuous", true)));
            f.validateClientTarget(f.target); f.validateClientTarget(f.target);
            String interaction = f.runtime.snapshot().getJSONObject("active").getString("id");
            RecognitionJob current = f.nextRecognition();
            int discarded = ((java.util.Set<?>) field(f.runtime, "discardedDictations")).size();
            for (String result : new String[]{"", " ", "\u3000", ""}) {
                RecognitionJob previous = current;
                if (result.equals(" ")) f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
                f.completeBriefSpeech(previous, result);
                current = f.nextRecognition();
                assertTrue(previous.cancelled);
                assertNotEquals(previous.captureId, current.captureId);
                previous.complete("Stale result"); f.flush();
                JSONObject active = f.runtime.snapshot().getJSONObject("active");
                assertEquals(interaction, active.getString("id"));
                assertTrue(active.getBoolean("continuous"));
                assertFalse(active.getJSONObject("recording").getBoolean("keepListening"));
                assertEquals(discarded, ((java.util.Set<?>) field(f.runtime, "discardedDictations")).size());
                assertEquals(0, f.inputAttempts.get());
                assertTrue(f.cues.isEmpty());
            }
            f.completeBriefSpeech(current, stop ? "Stop listening." : "Please check the build");
            if (stop) {
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertTrue(f.speech.transcriptions.isEmpty());
                assertEquals(0, f.inputAttempts.get());
            } else {
                assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
                assertEquals(1, f.inputAttempts.get());
                assertEquals("Please check the build", f.lastRequest.get().getString("text"));
            }
        }
    }

    @Test public void continuousBlankRetryWaitsForTheNewlySelectedColdThread() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input"); f.foreground(f.target);
            f.settings(NativeVoiceJson.object("recognitionEndSilenceMs", 100));
            assertNull(f.command("startManualListen", NativeVoiceJson.object("continuous", true)));
            for (int i = 0; i < 2; i++) { f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null); f.flush(); }
            AtomicInteger reads = new AtomicInteger();
            NativeVoiceAudio.setTestSource(() -> captureFrame(reads.getAndIncrement() == 0 ? 1000 : 0));
            RecognitionJob first = f.nextRecognition();
            first.ready(); awaitCommit(f, first);
            String next = UUID.randomUUID().toString();
            f.foreground(next);
            f.holdReadyValidation = true;
            first.complete(""); f.flush();
            RecognitionJob retry = f.nextRecognition();
            reads.set(0); retry.ready();
            JSONObject starting = Fixture.inputContext(next);
            NativeVoiceJson.put(starting, "manualListenStatus", "initializing");
            f.takeClientTarget(next).done(200, starting, null); f.flush();
            NativeVoiceHttp.Result validation = f.takeClientTarget(next);
            assertEquals(0, reads.get()); assertFalse(retry.cancelled);
            validation.done(200, Fixture.inputContext(next), null); f.flush();
            awaitCommit(f, retry); retry.complete("Continue here"); f.flush();
            assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
            assertEquals("/api/threads/" + Uri.encode(next) + "/inputs", f.lastInputPath.get());
            assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void manualRetryAllowsTurnSettlementButRejectsNewInputOrUnavailableTargets() throws Exception {
        for (String change : new String[] { "settled", "input", "unavailable" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            f.settings(NativeVoiceJson.object("recognitionEndSilenceMs", 100));
            assertNull(f.command("startManualListen", new JSONObject()));
            JSONObject running = Fixture.inputContext(f.target);
            NativeVoiceJson.put(running, "runState", "running");
            f.takeClientTarget(f.target).done(200, running, null); f.flush();
            RecognitionJob first = f.nextRecognition();
            f.completeBriefSpeech(first, "");
            RecognitionJob retry = f.nextRecognition();
            JSONObject next = Fixture.inputContext(f.target);
            NativeVoiceJson.put(next, "activityToken", "settled");
            if (change.equals("input")) NativeVoiceJson.put(next, "userInputRevision", 1);
            if (change.equals("unavailable")) NativeVoiceJson.put(next, "manualListenStatus", "unavailable");
            AtomicInteger reads = new AtomicInteger();
            NativeVoiceAudio.setTestSource(() -> captureFrame(reads.getAndIncrement() == 0 ? 1000 : 0));
            f.holdReadyValidation = true;
            retry.ready(); f.takeClientTarget(f.target).done(200, next, null); f.flush();
            if (change.equals("settled")) {
                awaitCommit(f, retry); retry.complete("Continue dictating"); f.flush();
                assertEquals(1, f.inputAttempts.get()); assertEquals("Continue dictating", f.lastRequest.get().getString("text"));
            } else {
                assertTrue(retry.cancelled); assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(0, reads.get()); assertEquals(0, f.inputAttempts.get());
                assertEquals(change.equals("input") ? 0 : 1, f.errors("target_unavailable"));
            }
        }
    }

    @Test public void changingTheHeldDefaultCannotBlockAnOrdinaryRetryAlongsideASavedRecording() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeDictationStore.Recording saved = f.handedOffRecording();
            RecognitionJob first = f.spokenReplyCapture(true);
            f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
            f.completeBriefSpeech(first, "");
            f.takeClientTarget(f.target).done(200, f.automaticContext(), null); f.flush();
            RecognitionJob retry = f.nextRecognition();
            assertFalse(f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getBoolean("keepListening"));
            f.completeBriefSpeech(retry, "");
            f.runtime.drained(f.cue(NativeVoiceCue.Kind.FAILURE).id); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.inputAttempts.get());
            assertEquals(saved.id, f.runtime.snapshot().getJSONObject("recordingRecovery").getString("recordingId"));
        }
    }

    @Test public void heldCaptureEndingWithABlankDoesNotStartAnOrdinaryRetry() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("input");
            f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
            assertNull(f.command("startManualListen", new JSONObject()));
            f.validateClientTarget(f.target);
            RecognitionJob held = f.nextRecognition();
            assertTrue(f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getBoolean("keepListening"));
            AtomicInteger reads = new AtomicInteger();
            NativeVoiceAudio.setTestSource(() -> reads.getAndIncrement() == 0 ? captureFrame(1000) : null);
            held.ready(); awaitCommit(f, held); held.complete(" "); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
            assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void focusLostWhileDrainingPreventsEvenRetryStartup() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String first = f.recognizing(true);
            f.holdRecordingPreflight = true;
            set(field(f.runtime, "audio"), "interruptedCaptureId", first);
            f.result(first, true, " ");
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.preflights.isEmpty()); assertTrue(f.cues.isEmpty());
            assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void silentRetryKeepsListeningPastThePreviousRecordersShutdownDeadline() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.result(f.recognizing(false), true, "");
            RecognitionJob retry = f.nextRecognition();
            CountDownLatch reading = new CountDownLatch(1), pastDeadline = new CountDownLatch(1);
            NativeVoiceAudio.setTestSource(() -> {
                reading.countDown();
                android.os.SystemClock.sleep(200);
                return captureFrame(0);
            });
            retry.ready();
            assertTrue(reading.await(10, TimeUnit.SECONDS));
            // Cross the first recorder's five-second shutdown watchdog on the same handler.
            f.owner.postDelayed(pastDeadline::countDown, 5100);
            assertTrue(pastDeadline.await(10, TimeUnit.SECONDS));
            assertEquals(f.runtime.snapshot().toString(), "listening", f.runtime.snapshot().getString("phase"));
            assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            assertTrue(retry.cancelled); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void focusLossWhileConfiguringCancelsTheRequestBeforeMicrophoneOwnership() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false);
            AtomicInteger microphoneReads = new AtomicInteger();
            NativeVoiceAudio.setTestSource(() -> { microphoneReads.incrementAndGet(); return captureFrame(0); });
            f.onOwner(() -> f.invoke("beginCapture", new Class<?>[] { Class.forName("dev.sedes.local.NativeVoiceRuntime$Active") }, field(f.runtime, "active")));
            RecognitionJob request = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(request);
            f.runtime.failed(request.captureId, "audio_focus_lost"); f.flush();
            assertTrue(request.cancelled); assertTrue(f.runtime.snapshot().isNull("active"));
            request.ready(); request.complete("Too late"); f.flush();
            assertEquals(0, microphoneReads.get()); assertEquals(0, f.inputAttempts.get());
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void blankReplySkipsPlaybackWithoutReportingADrop() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.policy(true, false, "speak");
            f.settings(NativeVoiceJson.object("announceEvents", true, "autoListen", true));
            long revision = f.runtime.snapshot().getLong("stateRevision");
            f.receiveReply(" \u200b\u2060\n", true);
            assertEquals(revision, f.runtime.snapshot().getLong("stateRevision"));
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(0, f.runtime.snapshot().getJSONObject("queue").getInt("droppedCount"));
            assertTrue(f.speech.speechRequests.isEmpty());
            f.settings(NativeVoiceJson.object("announceEvents", false));
            f.receiveReply("Next answer", false);
            SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull(job); assertEquals("Next answer", job.text);
        }
    }

    @Test public void silentOrBlankSpeechChunksContinueTheItem() throws Exception {
        for (String reason : new String[] { "empty_pcm_stream", "playback_failed" }) {
            try (Fixture f = new Fixture(false, false)) {
                String request = UUID.randomUUID().toString();
                f.onOwner(() -> {
                    Object active = field(f.runtime, "active"); set(active, "admission", null); set(active, "ttsId", request);
                    @SuppressWarnings("unchecked") List<String> chunks = (List<String>) field(active, "chunks");
                    chunks.add("Spoken chunk"); chunks.add("\u00a0 \u3000"); chunks.add("\u200b"); set(f.runtime, "phase", "speaking");
                });
                f.runtime.failed(request, reason); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active"));
                if (reason.equals("empty_pcm_stream")) assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                else assertEquals(reason, f.lastError().getString("code"));
            }
        }
    }

    @Test public void silencePreservesExplicitAdmissionAndSameIdentityCsrfRetry() throws Exception {
        assertExplicitSurvives(false);
    }

    @Test public void silencePreservesRetargetedAdmissionAndSameIdentityCsrfRetry() throws Exception {
        assertExplicitSurvives(true);
    }

    @Test public void recognitionResultPlaysOneCueBeforeAdmittingOnce() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String request = f.recognizing(true);
            f.result(request, true, "Recognized input");
            Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
            assertEquals(NativeVoiceCue.Kind.SUCCESS, cue.kind); assertEquals(45, cue.gain);
            assertEquals(0, f.inputAttempts.get());
            f.result(request, true, "Duplicate input"); assertTrue(f.cues.isEmpty());
            f.runtime.drained(cue.id); f.flush();
            assertEquals(1, f.inputAttempts.get()); assertEquals("Recognized input", f.lastRequest.get().optString("text"));
            f.runtime.drained(cue.id); f.result(request, true, "Late input");
            assertEquals(1, f.inputAttempts.get()); assertTrue(f.cues.isEmpty());
        }
    }
    @Test public void failedAndSpokenStopResultsUseDescendingCueWithoutInput() throws Exception {
        for (String text : new String[] { "stop", "failed" }) {
            try (Fixture f = new Fixture(false, false)) {
                String request = f.recognizing(true);
                f.result(request, !text.equals("failed"), text);
                Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
                assertEquals(NativeVoiceCue.Kind.FAILURE, cue.kind);
                f.runtime.drained(cue.id); f.flush();
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }
    @Test public void blankAfterSummaryOrFullOverrideActuallyCapturesAndSubmitsTheSecondUtteranceOnce() throws Exception {
        for (boolean summary : new boolean[] { true, false }) try (Fixture f = new Fixture(false, false)) {
            RecognitionJob first = f.spokenReplyCapture(summary);
            JSONObject active = f.runtime.snapshot().getJSONObject("active");
            String recording = active.getJSONObject("recording").getString("id");
            f.completeBriefSpeech(first, " \u3000 ");
            f.assertRecordingDiscarded(recording);
            assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
            f.takeClientTarget(f.target).done(200, f.automaticContext(), null); f.flush();
            RecognitionJob retry = f.nextRecognition();
            assertEquals(active.getString("id"), f.runtime.snapshot().getJSONObject("active").getString("id"));
            assertNotEquals(first.captureId, retry.captureId);
            f.completeBriefSpeech(retry, "The second utterance");
            Cue success = f.cue(NativeVoiceCue.Kind.SUCCESS);
            assertEquals(0, f.inputAttempts.get());
            f.runtime.drained(success.id); f.flush();
            retry.complete("Duplicate"); f.runtime.drained(success.id); f.flush();
            assertEquals(1, f.inputAttempts.get());
            assertEquals("The second utterance", f.lastRequest.get().getString("text"));
            assertTrue(f.cues.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
        }
    }

    @Test public void separateNoticeForTheSameReplyCannotListenAgainAfterTheSilentRetry() throws Exception {
        for (boolean summary : new boolean[] { true, false }) try (Fixture f = new Fixture(false, false)) {
            f.completeBriefSpeech(f.spokenReplyCapture(summary), "");
            f.takeClientTarget(f.target).done(200, f.automaticContext(), null); f.flush();
            f.completeBriefSpeech(f.nextRecognition(), "");
            Cue failure = f.cue(NativeVoiceCue.Kind.FAILURE);
            f.runtime.failed(failure.id, "playback_failed"); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            f.playFollowupReply(summary);
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty());
            assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void silentRetryRevalidatesAuthorityAfterHandshakeBeforeReadingPcm() throws Exception {
        for (String change : new String[] { "input", "target", "control", "revoked", "policy", "focus", "gracefulFocusLoss" }) {
            try (Fixture f = new Fixture(false, false)) {
                RecognitionJob first = f.spokenReplyCapture(true);
                f.completeBriefSpeech(first, "");
                JSONObject current = f.automaticContext();
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                RecognitionJob retry = f.nextRecognition();
                AtomicInteger reads = new AtomicInteger();
                NativeVoiceAudio.setTestSource(() -> { reads.incrementAndGet(); return null; });
                f.holdReadyValidation = true;
                retry.ready(); f.flush();
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                assertEquals("arming", f.runtime.snapshot().getString("phase"));
                switch (change) {
                    case "input": NativeVoiceJson.put(current, "userInputRevision", 1); break;
                    case "target": NativeVoiceJson.put(current, "activityToken", "new-epoch"); break;
                    case "control":
                    case "revoked":
                        f.foreground(f.target);
                        JSONObject control = f.clientSwitch(f.target, false);
                        assertEquals("accepted", f.clientCommand(control).getString("status"));
                        if (change.equals("revoked")) {
                            NativeVoiceJson.put(control, "action", "turn_cancelled");
                            assertEquals("applied", f.clientCommand(control).getString("status"));
                            assertTrue(f.stagedClientActions().isEmpty());
                        }
                        break;
                    case "policy": f.policy(true, true); break;
                    case "focus": f.runtime.failed(first.captureId, "audio_focus_lost"); break;
                    case "gracefulFocusLoss":
                        // The deterministic microphone has no Android focus entry. Simulate its interrupted owner.
                        set(field(f.runtime, "audio"), "interruptedCaptureId", first.captureId); break;
                }
                validation.done(200, current, null); f.flush();
                assertTrue(change, retry.cancelled); assertTrue(change, f.runtime.snapshot().isNull("active"));
                assertEquals(0, reads.get()); assertNull(field(f.runtime, "captureOwner"));
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void providerNetworkAndTimeoutFailuresDoNotRetry() throws Exception {
        for (String error : new String[] { "recognition_provider_error", "recognition_network_error", "recognition_result_timeout" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.speechFailure(f.recognizing(true), error);
                Cue failure = f.cue(NativeVoiceCue.Kind.FAILURE);
                f.runtime.drained(failure.id); f.flush();
                assertTrue(error, f.runtime.snapshot().isNull("active"));
                assertEquals(error, f.lastError().getString("code"));
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
                assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }
    @Test public void cancellingSilentRetryValidationFencesLateResultsWithoutASecondCue() throws Exception {
        for (String interruption : new String[] { "endpoint", "model", "connection", "stop", "off", "auto_listen", "policy", "stream" }) {
            try (Fixture f = new Fixture(false, false)) {
                NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
                String request = f.automaticRecognizing(true);
                f.result(request, false, "", false, "empty_transcript");
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                JSONObject current = f.automaticContext();
                assertTrue(f.cues.isEmpty());
                switch (interruption) {
                    case "endpoint": f.settings(NativeVoiceJson.object("speechEndpoint", "http://127.0.0.1:10/v1")); break;
                    case "model": f.settings(NativeVoiceJson.object("sttModel", "replacement-model")); break;
                    case "connection": assertNull(f.command("disconnect", new JSONObject())); break;
                    case "stop": assertNull(f.command("stopCurrentInteraction", new JSONObject())); break;
                    case "off": f.settings(NativeVoiceJson.object("audioMode", "off")); break;
                    case "auto_listen": f.settings(NativeVoiceJson.object("autoListen", false)); break;
                    case "policy": f.policy(true, true); break;
                    case "stream": f.onOwner(() -> f.invoke("streamFailed", new Class<?>[] { String.class }, "stream_closed")); break;
                    default: throw new AssertionError(interruption);
                }
                f.flush(); assertTrue(interruption, f.runtime.snapshot().isNull("active"));
                validation.done(200, current, null);
                f.result(request, true, "Late input after cancellation"); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.cues.isEmpty());
                assertTrue(f.speech.transcriptions.isEmpty()); assertNull(field(f.runtime, "captureOwner"));
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }

    @Test public void focusLossDuringOtherFailureFeedbackPreservesTheOriginalError() throws Exception {
        for (String error : new String[] { "no_usable_speech", "microphone_failed", "audio_focus_unavailable" }) {
            try (Fixture f = new Fixture(false, false)) {
                String request = f.media("capture");
                String expected = error.equals("no_usable_speech") ? "recognition_failed" : error;
                if (error.equals("no_usable_speech")) f.result(request, false, "", false, error);
                else { f.runtime.failed(request, error); f.flush(); }
                Cue failure = f.cue(NativeVoiceCue.Kind.FAILURE);
                assertEquals("The original failure waits for feedback", 0, f.runtime.snapshot().getJSONArray("errors").length());
                f.runtime.failed(failure.id, "audio_focus_lost"); f.flush();
                assertTrue(error, f.runtime.snapshot().isNull("active"));
                assertEquals(expected, f.lastError().getString("code"));
                f.runtime.drained(failure.id); f.runtime.failed(failure.id, "audio_focus_lost");
                f.result(request, true, "Late input after failed recognition"); f.flush();
                assertEquals(1, f.errors(expected)); assertEquals(0, f.errors("audio_focus_lost"));
                assertEquals(1, f.runtime.snapshot().getJSONArray("errors").length());
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
                assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }
    @Test public void focusLossWhileAwaitingRecognitionResultCancelsQuietly() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String request = f.media("capture");
            f.runtime.captureEnded(request);
            f.flush();
            assertEquals("recognizing", f.runtime.snapshot().getString("phase"));
            assertFalse(f.runtime.snapshot().isNull("active")); assertTrue(f.cues.isEmpty());
            f.runtime.failed(request, "audio_focus_lost"); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            f.result(request, false, "", false, "empty_transcript");
            f.result(request, true, "Late transcript after focus loss"); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.cues.isEmpty());
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.store.journal(f.binding).length());
        }
    }
    @Test public void focusLossDuringAutomaticRetryValidationPreventsCapture() throws Exception {
        for (boolean cuesEnabled : new boolean[] { true, false }) {
            try (Fixture f = new Fixture(false, false)) {
                NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
                String request = f.automaticRecognizing(cuesEnabled);
                Object active = field(f.runtime, "active");
                f.result(request, false, "", false, "empty_transcript");
                assertTrue(f.cues.isEmpty());
                NativeVoiceHttp.Result validation = f.contexts.poll(10, TimeUnit.SECONDS); assertNotNull(validation);
                assertEquals("validating", f.runtime.snapshot().getString("phase"));
                assertNull(field(active, "captureId")); assertNull(field(active, "cueId"));
                f.runtime.failed(request, "audio_focus_lost"); f.flush();
                assertTrue("Held focus loss must cancel pending validation", f.runtime.snapshot().isNull("active"));
                JSONObject context = NativeVoiceJson.object("threadId", f.target, "threadTitle", "Current server title", "progressMuted", false, "progressParkRevision", 0, "activityToken", "automatic-retry-epoch", "userInputRevision", 0,
                    "authority", "current", "runState", "idle", "automaticListenEligible", true, "manualListenStatus", "ready",
                    "steer", NativeVoiceJson.object("availability", "unavailable"));
                NativeVoiceProtocol.inputContext(context);
                validation.done(200, context, null); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertNull("A late valid target response must not start another capture", field(active, "captureId"));
                assertTrue(f.cues.isEmpty()); assertTrue(f.contexts.isEmpty());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }
    @Test public void focusLossDuringSpeechCaptureAndStartCueCancelsQuietly() throws Exception {
        for (String media : new String[] { "speech", "capture", "start_cue" }) {
            try (Fixture f = new Fixture(false, false)) {
                String request = f.media(media);
                f.runtime.failed("stale-" + request, "audio_focus_lost"); f.flush();
                assertFalse("An unrelated focus callback must not cancel current media", f.runtime.snapshot().isNull("active"));
                f.runtime.failed(request, "audio_focus_lost"); f.flush();
                assertTrue(media, f.runtime.snapshot().isNull("active"));
                f.runtime.drained(request); f.runtime.failed(request, "audio_focus_lost");
                f.result(request, true, "Late input after focus loss"); f.flush();
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.store.journal(f.binding).length());
            }
        }
    }
    @Test public void focusLossDuringSuccessfulFeedbackKeepsTheTranscriptOnce() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String request = f.recognizing(true);
            f.result(request, true, "Already recognized before focus changed");
            Cue success = f.cue(NativeVoiceCue.Kind.SUCCESS);
            f.runtime.failed(success.id, "audio_focus_lost"); f.flush();
            assertEquals(1, f.inputAttempts.get());
            assertEquals("Already recognized before focus changed", f.lastRequest.get().getString("text"));
            f.runtime.drained(success.id); f.runtime.failed(success.id, "audio_focus_lost");
            f.result(request, true, "Duplicate transcript"); f.flush();
            assertEquals(1, f.inputAttempts.get()); assertTrue(f.cues.isEmpty());
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }
    @Test public void unavailableAudioFocusStillReportsTheMediaFailure() throws Exception {
        for (String media : new String[] { "speech", "capture", "start_cue" }) {
            try (Fixture f = new Fixture(false, false)) {
                String request = f.media(media);
                f.runtime.failed(request, "audio_focus_unavailable"); f.flush();
                if (media.equals("capture")) {
                    Cue failure = f.cue(NativeVoiceCue.Kind.FAILURE);
                    f.runtime.drained(failure.id); f.flush();
                }
                assertTrue(media, f.runtime.snapshot().isNull("active"));
                assertEquals("audio_focus_unavailable", f.lastError().getString("code"));
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }
    @Test public void disabledCuesAndCuePlaybackFailureDoNotLoseRecognizedInput() throws Exception {
        for (boolean enabled : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.result(f.recognizing(enabled), true, "Keep this input");
                if (enabled) {
                    Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
                    f.runtime.failed(cue.id, "playback_failed"); f.flush();
                    f.runtime.drained(cue.id); f.flush();
                }
                assertEquals(1, f.inputAttempts.get()); assertEquals("Keep this input", f.lastRequest.get().optString("text"));
                assertTrue(f.cues.isEmpty());
            }
        }
    }
    @Test public void stopCueRejectsLateRecognitionAndVoiceOffCancelsPendingFeedback() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String request = f.recognizing(true);
            f.onOwner(() -> f.invoke("stopInteraction", new Class<?>[0]));
            Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
            assertEquals(NativeVoiceCue.Kind.FAILURE, cue.kind);
            f.result(request, true, "Must not send");
            f.runtime.drained(cue.id); f.flush(); assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(0, f.inputAttempts.get()); assertTrue(f.cues.isEmpty());
        }
        try (Fixture f = new Fixture(false, false)) {
            f.result(f.recognizing(true), true, "Cancelled during cue");
            Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
            f.onOwner(() -> f.invoke("updateSettings", new Class<?>[] { JSONObject.class, boolean.class },
                NativeVoiceJson.object("expectedRevision", 1, "patch", NativeVoiceJson.object("audioMode", "off")), true));
            f.runtime.drained(cue.id); f.flush();
            assertEquals(0, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("active"));
        }
    }
    @Test public void providerChangeDuringCompletionCuePreservesTheFinalTranscript() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.result(f.recognizing(true), true, "Already recognized");
            Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
            f.settings(NativeVoiceJson.object("ttsModel", "replacement-tts"));
            f.runtime.drained(cue.id); f.flush();
            assertEquals(1, f.inputAttempts.get()); assertEquals("Already recognized", f.lastRequest.get().optString("text"));
        }
    }
    @Test public void recognitionFailurePlaysDescendingCueAndDoesNotSubmit() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String request = f.recognizing(true);
            f.runtime.failed(request, "microphone_failed"); f.flush();
            Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
            assertEquals(NativeVoiceCue.Kind.FAILURE, cue.kind);
            f.result(request, true, "Too late");
            f.runtime.drained(cue.id); f.flush();
            assertEquals(0, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("active"));
        }
    }
    @Test public void deliveryModeFreezesBeforeFeedbackAndSurvivesProviderChangeDuringSteerLookup() throws Exception {
        for (String selectedMode : new String[] { "queue", "steer" }) {
            try (Fixture f = new Fixture(false, false)) {
                // The preference belongs to the recording; the composer's selected mode freezes when capture ends.
                String request = f.recognizing(true, false, true);
                f.onOwner(() -> set(f.runtime, "composerMode", selectedMode));
                f.result(request, true, "Keep original delivery mode");
                Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
                f.onOwner(() -> set(f.runtime, "composerMode", selectedMode.equals("queue") ? "steer" : "queue"));
                f.runtime.drained(cue.id); f.flush();
                if (selectedMode.equals("steer")) {
                    NativeVoiceHttp.Result context = f.contexts.poll(10, TimeUnit.SECONDS); assertNotNull(context);
                    f.settings(NativeVoiceJson.object("ttsModel", "replacement-tts"));
                    context.done(200, NativeVoiceJson.object("threadId", f.target, "threadTitle", "Current server title", "progressMuted", false, "progressParkRevision", 0, "activityToken", "epoch", "userInputRevision", 0,
                        "authority", "current", "runState", "running", "automaticListenEligible", false, "manualListenStatus", "ready",
                        "steer", NativeVoiceJson.object("availability", "available", "target",
                            NativeVoiceJson.object("kind", "turn", "turnId", "current-turn"))), null);
                    f.flush();
                }
                assertEquals(1, f.inputAttempts.get()); assertTrue(f.contexts.isEmpty());
                assertEquals(selectedMode, f.lastRequest.get().getJSONObject("runningPolicy").getString("mode"));
                assertEquals("Keep original delivery mode", f.lastRequest.get().getString("text"));
            }
        }
    }
    @Test public void completionTimeoutContinuesOnceAndIgnoresLateDrain() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.result(f.recognizing(true), true, "Feedback never drained");
            Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
            assertNotNull("Completion feedback stranded recognized input", f.inputs.poll(25, TimeUnit.SECONDS));
            f.runtime.drained(cue.id); f.flush(); assertEquals(1, f.inputAttempts.get());
        }
    }
    @Test public void disconnectCancelsPendingRecognitionFeedback() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.result(f.recognizing(true), true, "Old connection input");
            Cue cue = f.cues.poll(10, TimeUnit.SECONDS); assertNotNull(cue);
            f.onOwner(() -> f.invoke("disconnect", new Class<?>[] { boolean.class }, true));
            f.runtime.drained(cue.id); f.flush();
            assertEquals(0, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("active"));
            assertEquals(0, f.store.journal(f.binding).length());
        }
    }

    @Test public void defaultHeldIsDurableBeforeManualOrAutomaticMicrophoneReadiness() throws Exception {
        for (boolean automatic : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                if (automatic) f.automaticRecognizing(false, true); else f.recognizing(false, true);
                Object active = field(f.runtime, "active"); String id = (String) field(active, "recordingId");
                assertTrue((boolean) field(active, "adopted")); assertTrue((boolean) field(active, "keepListening"));
                assertFalse((boolean) field(active, "automatic")); assertNull("The transport is not ready, so no mic owner exists", field(f.runtime, "captureOwner"));
                long deadline = (long) field(active, "longDictationDeadline"); assertTrue(deadline > android.os.SystemClock.elapsedRealtime());
                f.onStore(() -> { NativeDictationStore.Recording record = f.dictations.get(f.binding, id); assertTrue(record.adopted); assertTrue(record.keepListening); assertEquals(0, record.acceptedSamples); });
                f.onOwner(() -> {
                    NativeVoiceCapturePolicy policy = (NativeVoiceCapturePolicy) field(active, "capturePolicy");
                    for (int frame = 0; frame < 310; frame++) assertEquals("The first silent pause cannot stop held capture",
                        NativeVoiceCapturePolicy.End.CONTINUE, policy.accept(captureFrame(0)));
                    set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]);
                });
                assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canSend"));
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
            }
        }
    }

    @Test public void heldStartupCancellationSettlesCreationBeforeRecoveryAndDistinguishesExplicitDiscard() throws Exception {
        for (boolean adoptedBeforeCancellation : new boolean[] { false, true }) {
            for (String action : new String[] { "off", "disconnect", "focus", "cancel", "headset", "headset_stop" }) for (String fault : new String[] { "none", "manifest", "terminal" }) {
                if (!adoptedBeforeCancellation && !fault.equals("none")) continue;
                try (Fixture f = new Fixture(false, false)) {
                    f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                    f.settings(NativeVoiceJson.object("keepListeningByDefault", true)); f.holdRecordingPreflight = true;
                    f.onOwner(() -> {
                        Class<?> type = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active");
                        Constructor<?> ctor = type.getDeclaredConstructor(String.class, String.class); ctor.setAccessible(true);
                        Object next = ctor.newInstance(f.target, "Starting held recording"); set(f.runtime, "active", next);
                        f.invoke("beginCapture", new Class<?>[] { type }, next);
                    });
                    NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                    Object pending = field(f.runtime, "active"); String id = (String) field(pending, "recordingId");
                    AtomicReference<NativeDictationStore.Recording> restored = new AtomicReference<>();
                    StorageFaults storage = f.storageFaults();
                    try (WorkerBlock writing = new WorkerBlock(f)) {
                        preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.onOwner(() -> {});
                        assertNotNull(field(pending, "recordingStart"));
                        try (OwnerBlock callbacks = new OwnerBlock(f.owner)) {
                            AsyncCommand cancellation;
                            if (action.equals("off")) cancellation = f.beginCommand("updateSettings", NativeVoiceJson.object("expectedRevision",
                                f.runtime.snapshot().getLong("settingsRevision"), "patch", NativeVoiceJson.object("audioMode", "off")));
                            else if (action.equals("disconnect")) cancellation = f.beginCommand("disconnect", new JSONObject());
                            else if (action.equals("cancel")) cancellation = f.beginCommand("stopCurrentInteraction", NativeVoiceJson.object("interactionId", field(pending, "id")));
                            else if (action.startsWith("headset")) {
                                f.runtime.notificationAction(action);
                                cancellation = f.beginCommand("getState", new JSONObject());
                            }
                            else {
                                f.runtime.failed((String) field(pending, "captureId"), "audio_focus_lost");
                                cancellation = f.beginCommand("getState", new JSONObject());
                            }
                            if (adoptedBeforeCancellation) {
                                // Disk adoption finishes while the runtime callback is held behind the queued interruption.
                                writing.close(); f.onStore(() -> {
                                    assertTrue(f.dictations.get(f.binding, id).adopted);
                                    if (!fault.equals("none")) storage.arm("before_write", fault + ".enc");
                                });
                                try (WorkerBlock cleanup = new WorkerBlock(f)) {
                                    callbacks.close(); assertNull(cancellation.await()); f.onOwner(() -> {});
                                    assertTrue(f.runtime.snapshot().isNull("active"));
                                    if (!action.equals("disconnect")) assertTrue((boolean) field(f.runtime, "dictationOperationPending"));
                                    f.dictations.executor().execute(() -> {
                                        try { restored.set(f.dictations.recover(f.binding)); } catch (Exception error) { throw new AssertionError(error); }
                                    });
                                }
                            } else {
                                callbacks.close(); assertNull(cancellation.await()); f.onOwner(() -> {});
                                assertTrue(f.runtime.snapshot().isNull("active"));
                                // The queued create sees cancellation before writing any draft.
                            }
                        }
                    }
                    f.flush(); assertTrue(f.speech.transcriptions.isEmpty()); assertNull(field(f.runtime, "captureOwner"));
                    assertNull("Empty startup has no work for reconnect recovery", restored.get());
                    f.onStore(() -> assertNull(f.dictations.recover(f.binding)));
                    assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                    assertEquals(fault.equals("terminal") ? 1 : 0, storage.failures.get());
                    if (adoptedBeforeCancellation && !action.equals("disconnect")) {
                        if (fault.equals("terminal")) assertEquals(1, f.errors("dictation_storage_unavailable"));
                        else if (!action.equals("cancel") && !action.startsWith("headset")) {
                            String reason = action.equals("off") ? "voice_off" : "audio_focus_lost";
                            assertEquals(1, f.errors(reason)); assertFalse(f.lastError().getString("message").contains("saved"));
                        }
                    }
                    assertFalse((boolean) field(f.runtime, "dictationStorageError"));
                    assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
                }
            }
        }
    }

    @Test public void keepListeningPreferenceChangesOnlyFutureCapturesAndPreservesTheLiveOverride() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false, true); Object first = field(f.runtime, "active"); String firstId = (String) field(first, "recordingId");
            f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
            long deadline = (long) field(first, "longDictationDeadline");
            f.settings(NativeVoiceJson.object("keepListeningByDefault", false));
            assertTrue((boolean) field(first, "keepListening")); assertEquals(deadline, field(first, "longDictationDeadline"));
            assertTrue(((NativeVoiceSettings) field(first, "recordingSettings")).flag("keepListeningByDefault"));
            assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", firstId, "enabled", false)));
            f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
            assertFalse((boolean) field(first, "keepListening")); assertEquals(deadline, field(first, "longDictationDeadline"));
            f.settings(NativeVoiceJson.object("keepListeningByDefault", false));
            assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            for (boolean held : new boolean[] { false, true }) {
                f.settings(NativeVoiceJson.object("keepListeningByDefault", held));
                f.onOwner(() -> {
                    Constructor<?> ctor = first.getClass().getDeclaredConstructor(String.class, String.class); ctor.setAccessible(true);
                    Object next = ctor.newInstance(f.target, "Next recording"); set(f.runtime, "active", next);
                    f.invoke("beginCapture", new Class<?>[] { next.getClass() }, next);
                });
                assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS)); f.flush();
                Object next = field(f.runtime, "active"); assertEquals(held, field(next, "keepListening")); assertEquals(held, field(next, "adopted"));
                assertNotEquals(firstId, field(next, "recordingId"));
                assertNull(f.command("stopCurrentInteraction", new JSONObject()));
            }
        }
    }

    @Test public void defaultHeldPreflightKeepsItsAutomaticAuthorityAndFencesCancelledCallbacks() throws Exception {
        for (String cancellation : new String[] { "auto_listen", "stream_loss" }) try (Fixture f = new Fixture(false, false)) {
            f.automaticRecognizing(false); Object active = field(f.runtime, "active");
            f.settings(NativeVoiceJson.object("keepListeningByDefault", true)); f.holdRecordingPreflight = true;
            Object navigation = field(f.runtime, "inputSubmissionContext");
            f.onOwner(() -> {
                ((NativeVoiceRecording) field(active, "recording")).discard(); set(active, "recording", null);
                f.invoke("closeRecordingTransport", new Class<?>[] { active.getClass() }, active);
                f.invoke("beginCapture", new Class<?>[] { active.getClass() }, active);
            });
            NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
            assertFalse((boolean) field(active, "automatic")); assertTrue((boolean) field(active, "defaultHeld"));
            assertFalse((boolean) field(active, "adopted"));
            assertSame("An unvalidated held start cannot supersede navigation", navigation, field(f.runtime, "inputSubmissionContext"));
            String recording = (String) field(active, "recordingId");
            if (cancellation.equals("auto_listen")) f.settings(NativeVoiceJson.object("autoListen", false));
            else f.onOwner(() -> f.invoke("streamFailed", new Class<?>[] { String.class }, "network_unavailable"));
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue((boolean) field(active, "stopped"));
            assertSame(navigation, field(f.runtime, "inputSubmissionContext"));
            preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
            f.flush(); f.assertRecordingDiscarded(recording);
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
            assertNull(field(f.runtime, "captureOwner")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
            assertSame(navigation, field(f.runtime, "inputSubmissionContext"));
        }
    }

    @Test public void startupRecognitionFailureReleasesEmptyAdoptionButKeepsTheFirstAcceptedPacket() throws Exception {
        for (boolean captured : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(false, true); Object active = field(f.runtime, "active");
                if (captured) f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000))));
                f.synthetic.listener.failed(f.synthetic.id, null, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.AUTHENTICATION, "recognition_authentication_failed", 401));
                f.flush(); assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(1, f.errors("recognition_authentication_failed"));
                assertEquals(captured, !f.runtime.snapshot().isNull("recordingRecovery"));
                f.onStore(() -> {
                    NativeDictationStore.Recording restored = f.dictations.recover(f.binding);
                    if (captured) { assertNotNull(restored); assertEquals(2400, restored.durableSamples); }
                    else assertNull(restored);
                });
            }
        }
    }

    @Test public void failedFirstAudioWriteReportsStorageErrorWithoutLeavingAnEmptyRecoveryCard() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            f.recognizing(false, true); Object active = field(f.runtime, "active");
            StorageFaults storage = f.storageFaults(); storage.failPcm = true;
            f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(new byte[NativeDictationStore.SAMPLE_RATE * 2])));
            f.flush(); assertTrue(storage.failures.get() > 0); assertEquals(1, f.errors("dictation_storage_unavailable"));
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
            assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canStart"));
            assertFalse((boolean) field(f.runtime, "dictationOperationPending")); assertFalse((boolean) field(f.runtime, "dictationStorageError"));
            f.onStore(() -> assertNull(f.dictations.recover(f.binding)));
            try (NativeDictationStore reopened = new NativeDictationStore(f.context)) {
                f.onStore(() -> assertNull(reopened.recover(f.binding)));
            }
        }
    }

    @Test public void defaultHeldRefusesAnOccupiedRecoverySlotWithoutStartingNormalCapture() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            NativeDictationStore.Recording saved = f.handedOffRecording();
            assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canStart"));
            f.settings(NativeVoiceJson.object("keepListeningByDefault", true));
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canStart"));
            assertEquals("saved_recording_pending", f.command("startManualListen", NativeVoiceJson.object("threadId", f.target)));
            assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty());
            for (String boundary : new String[] { "validateTarget", "arm" }) f.onOwner(() -> {
                Class<?> type = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active");
                Constructor<?> ctor = type.getDeclaredConstructor(String.class, String.class); ctor.setAccessible(true);
                Object next = ctor.newInstance(f.target, "Automatic follow-up"); set(next, "automatic", true); set(f.runtime, "active", next);
                if (boundary.equals("validateTarget")) f.invoke(boundary, new Class<?>[] { type, boolean.class }, next, true);
                else f.invoke(boundary, new Class<?>[] { type }, next);
                assertTrue(f.runtime.snapshot().isNull("active"));
            });
            assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty());
            f.onOwner(() -> {
                Class<?> activeClass = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active");
                Constructor<?> ctor = activeClass.getDeclaredConstructor(String.class, String.class); ctor.setAccessible(true);
                Object next = ctor.newInstance(f.target, "Blocked recording"); set(f.runtime, "active", next);
                f.invoke("beginCapture", new Class<?>[] { activeClass }, next);
            });
            f.flush(); assertTrue(f.runtime.snapshot().isNull("active")); assertNull(field(f.runtime, "captureOwner"));
            assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(1, f.errors("saved_recording_pending"));
            f.onStore(() -> assertEquals(saved.id, f.dictations.get(f.binding, saved.id).id));
        }
    }

    @Test public void keepListeningAdoptsOneRecordingAndNeverResetsItsFirstDeadline() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false);
            f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
            String recordingId = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", recordingId, "enabled", true)));
            Object active = field(f.runtime, "active"); long deadline = (long) field(active, "longDictationDeadline");
            assertTrue(deadline > android.os.SystemClock.elapsedRealtime());
            assertFalse((boolean) field(active, "automatic")); assertTrue((boolean) field(active, "adopted"));
            assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canSend"));
            assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", recordingId, "enabled", false)));
            assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", recordingId, "enabled", true)));
            assertEquals(deadline, field(active, "longDictationDeadline"));
            assertEquals(recordingId, f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id"));
            assertEquals("recording_changed", f.command("sendRecording", NativeVoiceJson.object("recordingId", UUID.randomUUID().toString())));
            assertFalse((boolean) field(active, "captureStopping"));
        }
    }

    @Test public void endpointAcceptedBeforeKeepListeningCannotAdoptOrRetargetTheRecording() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false); Object active = field(f.runtime, "active");
            f.onOwner(() -> {
                set(f.runtime, "phase", "listening");
                synchronized (field(active, "captureLock")) {
                    NativeVoiceCapturePolicy ended = new NativeVoiceCapturePolicy(100, 1000, 100, NativeVoiceEnvironment.Preset.QUIET);
                    assertEquals(NativeVoiceCapturePolicy.End.NO_SPEECH, ended.accept(captureFrame(0)));
                    set(active, "capturePolicy", ended); set(active, "endpointReached", true);
                }
                f.invoke("publish", new Class<?>[0]);
            });
            String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            assertEquals("voice_not_listening", f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)));
            assertEquals("voice_not_listening", f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
            assertEquals("voice_not_listening", f.command("retargetActiveRecognition", NativeVoiceJson.object("recordingId", id,
                "threadId", UUID.randomUUID().toString(), "threadTitle", "Late target")));
            assertFalse((boolean) field(active, "adopted")); assertEquals(0L, field(active, "longDictationDeadline"));
            assertEquals(f.target, field(active, "targetId"));
        }
    }

    @Test public void ordinarySendRemainsAvailableAlongsideAnOlderHandedOffRecording() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            Object next = field(f.runtime, "active");
            NativeDictationStore.Recording saved = f.savedRecording(true, false);
            AtomicReference<NativeDictationStore.Recording> handedOff = new AtomicReference<>();
            f.onStore(() -> {
                f.dictations.saveFinalRequest(f.binding, saved.id, NativeVoiceJson.object("mutationId", saved.mutationId, "text", saved.text,
                    "origin", NativeVoiceJson.object("clientId", f.request.getJSONObject("origin").getString("clientId")), "runningPolicy", NativeVoiceJson.object("mode", "queue")));
                handedOff.set(f.dictations.markHandedOff(f.binding, saved.id));
            });
            f.onOwner(() -> { set(f.runtime, "retainedDictation", handedOff.get()); set(f.runtime, "active", next); });
            f.recognizing(false);
            f.onOwner(() -> {
                set(f.runtime, "phase", "listening"); set(f.runtime, "captureOwner", field(f.runtime, "active"));
                f.invoke("publish", new Class<?>[0]);
            });
            JSONObject state = f.runtime.snapshot();
            assertEquals("listening", state.getString("phase"));
            assertEquals(saved.id, state.getJSONObject("recordingRecovery").getString("recordingId"));
            assertEquals("saved_recording_pending", state.getJSONObject("actions").getString("keepListeningBlockedReason"));
            assertTrue(state.getJSONObject("actions").getBoolean("canSend"));
            String id = state.getJSONObject("active").getJSONObject("recording").getString("id");
            assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
            assertEquals(NativeVoiceRecording.FinishReason.SEND, field(field(f.runtime, "active"), "finishReason"));
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canSend"));
        }
    }

    @Test public void recordingPublishesSpeechOnceAtOnsetAndKeepsItThroughPauses() throws Exception {
        for (boolean held : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            String capture = f.recognizing(false, held);
            f.onOwner(() -> {
                set(f.runtime, "phase", "arming");
                set(f.runtime, "captureOwner", field(f.runtime, "active"));
                f.runtime.captureStarted(capture);
            });
            f.runtime.captured(capture, captureFrame(0));
            f.runtime.captured(capture, captureFrame(300)); // Below onset, above the continuation threshold.
            f.flush();
            JSONObject waiting = f.runtime.snapshot();
            assertEquals("listening", waiting.getString("phase"));
            assertFalse(waiting.getJSONObject("active").getJSONObject("recording").has("speechDetected"));
            f.runtime.captured(capture, captureFrame(1000));
            f.flush();
            JSONObject detected = f.runtime.snapshot();
            assertTrue(detected.getJSONObject("active").getJSONObject("recording").getBoolean("speechDetected"));
            assertEquals(waiting.getLong("stateRevision") + 1, detected.getLong("stateRevision"));
            f.runtime.captured(capture, captureFrame(0));
            f.runtime.captured(capture, captureFrame(1000));
            f.flush();
            assertEquals(detected.getLong("stateRevision"), f.runtime.snapshot().getLong("stateRevision"));
        }
    }

    @Test public void sendDuringAutomaticSpeechCompletionIsIdempotentBeforeAndAfterTheOwnerHandlesIt() throws Exception {
        for (boolean beforeOwner : new boolean[] { true, false }) try (Fixture f = new Fixture(false, false)) {
            Feedback callbacks = new Feedback(error -> fail(error));
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            String capture = f.recognizing(false);
            Object active = field(f.runtime, "active");
            f.onOwner(() -> {
                set(f.runtime, "phase", "listening"); set(f.runtime, "captureOwner", active);
                f.invoke("publish", new Class<?>[0]);
            });
            assertEquals("listening", f.runtime.snapshot().getString("phase"));
            String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            f.onOwner(() -> {
                set(active, "capturePolicy", new NativeVoiceCapturePolicy(100, 1000, 100, NativeVoiceEnvironment.Preset.QUIET));
                f.runtime.captured(capture, captureFrame(1000));
                f.runtime.captured(capture, captureFrame(0));
                assertTrue((boolean) field(active, "endpointReached"));
                if (beforeOwner) {
                    f.invoke("setContinuousDictation", new Class<?>[] { JSONObject.class }, NativeVoiceJson.object("recordingId", id, "enabled", true));
                    f.invoke("sendRecording", new Class<?>[] { JSONObject.class }, NativeVoiceJson.object("recordingId", id));
                    f.invoke("sendRecording", new Class<?>[] { JSONObject.class, Feedback.class }, NativeVoiceJson.object("recordingId", id), callbacks);
                    assertFalse((boolean) field(active, "speechOnlyFinish"));
                }
            });
            f.flush();
            assertEquals(NativeVoiceRecording.FinishReason.AUTOMATIC, field(active, "finishReason"));
            assertEquals(beforeOwner, (boolean) field(active, "continuous"));
            assertNull(f.command("setContinuousDictation", NativeVoiceJson.object("recordingId", id, "enabled", true)));
            assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
            f.onOwner(() -> f.invoke("sendRecording", new Class<?>[] { JSONObject.class, Feedback.class }, NativeVoiceJson.object("recordingId", id), callbacks));
            assertFalse((boolean) field(active, "speechOnlyFinish"));
            assertTrue((boolean) field(active, "continuous"));
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canSend"));
            f.runtime.captureEnded(capture); f.synthetic.ready(); awaitCommit(f, f.synthetic); f.synthetic.complete("Automatically completed reply"); f.flush();
            NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
            assertEquals(1, f.inputAttempts.get());
            JSONObject receipt = f.receipt("queued");
            NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
            post.done(200, receipt, null); f.flush();
            f.takeClientTarget(f.target);
            assertTrue(f.runtime.snapshot().getJSONObject("active").getBoolean("continuous"));
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void lateHoldCannotRestartAContinuousSessionAfterDisconnection() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String capture = f.recognizing(false);
            Object active = field(f.runtime, "active");
            String id = (String) field(active, "recordingId");
            f.onOwner(() -> {
                set(f.runtime, "phase", "listening"); set(f.runtime, "captureOwner", active);
                set(active, "capturePolicy", new NativeVoiceCapturePolicy(100, 1000, 100, NativeVoiceEnvironment.Preset.QUIET));
                f.runtime.captured(capture, captureFrame(1000));
                f.runtime.captured(capture, captureFrame(0));
            });
            f.flush();
            assertEquals(NativeVoiceRecording.FinishReason.AUTOMATIC, field(active, "finishReason"));
            f.onOwner(f.runtime::clientDisconnected);
            assertNull(f.command("setContinuousDictation", NativeVoiceJson.object("recordingId", id, "enabled", true)));
            assertFalse((boolean) field(active, "continuous"));
        }
    }

    @Test public void defaultHeldArmingPlayCancelsConsistentlyBeforeAndAfterJournalAdoptionAcknowledgement() throws Exception {
        for (boolean acknowledged : new boolean[] { false, true }) for (boolean queued : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(false); assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                f.settings(NativeVoiceJson.object("keepListeningByDefault", true, "autoListen", false)); f.holdRecordingPreflight = true;
                f.onOwner(() -> {
                    Class<?> type = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active");
                    Constructor<?> constructor = type.getDeclaredConstructor(String.class, String.class); constructor.setAccessible(true);
                    Object next = constructor.newInstance(f.target, "Starting held recording"); set(f.runtime, "active", next);
                    f.invoke("beginCapture", new Class<?>[] { type }, next);
                });
                NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                Object active = field(f.runtime, "active"); String id = (String) field(active, "recordingId");
                // Replay waits for both executors, so queue it before blocking the journal worker.
                if (queued) f.replay(false, UUID.randomUUID().toString(), "waiting-turn", "Continue after arming cancel");
                RecognitionJob starting = null;
                try (WorkerBlock writing = new WorkerBlock(f)) {
                    preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.onOwner(() -> {});
                    assertNotNull(field(active, "recordingStart"));
                    if (acknowledged) {
                        writing.close(); starting = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(starting); f.flush();
                        assertNull(field(active, "recordingStart")); assertTrue((boolean) field(active, "keepListening"));
                        f.onStore(() -> assertTrue(f.dictations.get(f.binding, id).adopted));
                    } else {
                        assertFalse((boolean) field(active, "keepListening")); assertTrue(f.speech.transcriptions.isEmpty());
                    }
                    assertEquals("arming", f.runtime.snapshot().getString("phase")); assertNull(field(f.runtime, "captureOwner"));
                    f.runtime.notificationAction("headset"); f.onOwner(() -> {});
                    assertNotSame("Arming Play must cancel on either side of adoption acknowledgement", active, field(f.runtime, "active"));
                    assertTrue((boolean) field(active, "stopped")); assertNull(field(active, "finishReason"));
                }
                f.flush(); f.assertRecordingDiscarded(id);
                assertNull(field(f.runtime, "captureOwner")); assertEquals(0, f.inputAttempts.get());
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                assertTrue(f.cues.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                if (starting != null) { starting.ready(); starting.complete("Late preparation result"); f.flush(); assertTrue(starting.cancelled); }
                if (queued) {
                    SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                    assertEquals("Continue after arming cancel", next.text); assertEquals(0, f.queued()); f.runtime.drained(next.id); f.flush();
                }
                assertEquals("idle", f.runtime.snapshot().getString("phase")); assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.cues.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void headsetPlayStartsHeldSendAndCannotCancelAnyExplicitSendThroughRecognitionFeedbackAndAdmission() throws Exception {
        for (String mode : new String[] { "default_held", "live_held", "ordinary", "released" }) for (boolean cues : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(cues, mode.equals("default_held")); Object active = field(f.runtime, "active");
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = (String) field(active, "recordingId");
                if (mode.equals("live_held") || mode.equals("released"))
                    assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)));
                if (mode.equals("released")) assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", false)));
                boolean held = mode.equals("default_held") || mode.equals("live_held");
                assertEquals(held, field(active, "keepListening")); assertEquals(!mode.equals("ordinary"), field(active, "adopted"));
                f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000))));
                JSONObject controls = f.runtime.snapshot();
                if (held) f.capturedAction("headset", controls);
                else assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
                f.flush();
                assertEquals(NativeVoiceRecording.FinishReason.SEND, field(active, "finishReason"));
                assertTrue((boolean) field(active, "captureStopping")); assertEquals(0, f.inputAttempts.get());
                f.runtime.setDiagnosticsEnabled(true);
                f.capturedAction("headset", controls); f.flush();
                assertEquals("busy", lastDiagnostic(f, "headset_action").getString("decision"));
                f.runtime.captureEnded(capture); f.synthetic.ready(); awaitCommit(f, f.synthetic);
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.cues.isEmpty());
                f.capturedAction("headset", controls); f.flush();
                f.synthetic.complete("The full held utterance, including its ending."); f.flush();
                if (cues) {
                    Cue success = f.cue(NativeVoiceCue.Kind.SUCCESS);
                    f.capturedAction("headset", controls); f.flush();
                    assertEquals(0, f.inputAttempts.get()); assertTrue(f.cues.isEmpty());
                    f.runtime.drained(success.id); f.flush();
                }
                assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
                assertEquals("The full held utterance, including its ending.", f.lastRequest.get().getString("text"));
                f.capturedAction("headset", controls); f.synthetic.complete("Duplicate callback must not replace the text"); f.flush();
                assertEquals(1, f.inputAttempts.get()); assertEquals(1, f.synthetic.commits);
                assertFalse("Repeated Play must not cancel admission", f.store.journal(f.binding).getJSONObject(0).getBoolean("cancelled"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertTrue(f.cues.isEmpty());
            }
        }
    }

    @Test public void emptyHeadsetSendDiscardsSilentlyAndContinuesQueuedPlaybackOrIdle() throws Exception {
        for (String text : new String[] { "", " \t\n\u00a0\u3000\ufeff" }) for (boolean queued : new boolean[] { false, true }) for (boolean captured : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(true, true); Object active = field(f.runtime, "active");
                f.settings(NativeVoiceJson.object("autoListen", false));
                f.onOwner(() -> {
                    set(f.runtime, "phase", "listening");
                    if (captured) assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(0)));
                    f.invoke("publish", new Class<?>[0]);
                });
                String id = (String) field(active, "recordingId");
                if (queued) f.replay(false, UUID.randomUUID().toString(), "waiting-turn", "Continue after empty send");
                f.runtime.notificationAction("headset"); f.flush();
                f.runtime.captureEnded(capture);
                if (captured) { f.synthetic.ready(); awaitCommit(f, f.synthetic); f.synthetic.complete(text); }
                f.flush();
                assertEquals(0, f.inputAttempts.get()); assertTrue("Empty Send has no success or failure tone", f.cues.isEmpty());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertTrue("Empty Send must not retry capture", f.speech.transcriptions.isEmpty()); f.assertRecordingDiscarded(id);
                if (queued) {
                    SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                    assertEquals("Continue after empty send", next.text); assertEquals(0, f.queued()); f.runtime.drained(next.id); f.flush();
                }
                assertTrue(f.runtime.snapshot().isNull("active")); assertEquals("idle", f.runtime.snapshot().getString("phase"));
                f.synthetic.complete("Late text after empty send"); f.runtime.captureEnded(capture); f.flush();
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.cues.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void headsetPlayDuringRecordingEditsDoesNothingUntilAFreshPressUsesTheAcknowledgedState() throws Exception {
        for (String mutation : new String[] { "enable", "disable", "retarget" }) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(false, !mutation.equals("enable")); Object active = field(f.runtime, "active");
                f.onOwner(() -> {
                    set(f.runtime, "phase", "listening");
                    assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000)));
                    f.invoke("publish", new Class<?>[0]);
                });
                String id = (String) field(active, "recordingId"), destination = UUID.randomUUID().toString();
                AsyncCommand edit;
                try (WorkerBlock writing = new WorkerBlock(f)) {
                    edit = mutation.equals("retarget") ? f.beginCommand("retargetActiveRecognition", NativeVoiceJson.object("recordingId", id,
                        "threadId", destination, "threadTitle", "Edited destination")) :
                        f.beginCommand("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", mutation.equals("enable")));
                    f.onOwner(() -> {}); assertTrue((boolean) field(active, "recordingMutationPending"));
                    f.runtime.notificationAction("headset"); f.runtime.notificationAction("headset"); f.onOwner(() -> {});
                    assertSame(active, field(f.runtime, "active")); assertFalse((boolean) field(active, "captureStopping"));
                    assertFalse(f.synthetic.cancelled); assertNull(field(active, "finishReason")); assertTrue(f.cues.isEmpty());
                    // The busy key must leave both previously accepted and newly arriving audio intact.
                    f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(2000))));
                }
                assertNull(edit.await()); f.flush();
                assertFalse((boolean) field(active, "recordingMutationPending")); assertNull("Busy presses must not leave deferred Send", field(active, "finishReason"));
                assertFalse((boolean) field(active, "captureStopping")); assertEquals(0, f.inputAttempts.get());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                f.onStore(() -> assertEquals(4800, f.dictations.get(f.binding, id).acceptedSamples));
                f.runtime.notificationAction("headset"); f.flush();
                if (mutation.equals("disable")) {
                    assertTrue("Released adoption remains a normal cancel", (boolean) field(active, "adopted"));
                    assertFalse((boolean) field(active, "keepListening")); f.assertRecordingDiscarded(id);
                    assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.inputAttempts.get());
                } else {
                    assertEquals(NativeVoiceRecording.FinishReason.SEND, field(active, "finishReason"));
                    f.runtime.captureEnded(capture); f.synthetic.ready(); awaitCommit(f, f.synthetic); f.synthetic.complete("Audio preserved across the edit"); f.flush();
                    assertEquals(1, f.inputAttempts.get()); assertEquals("Audio preserved across the edit", f.lastRequest.get().getString("text"));
                    if (mutation.equals("retarget")) assertEquals(destination, field(active, "targetId"));
                }
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertTrue(f.cues.isEmpty());
            }
        }
    }

    @Test public void headsetStopsDiscardUnsentCapturesAndContinueQueuedPlaybackOrIdle() throws Exception {
        for (String action : new String[] { "headset", "stop", "headset_stop" }) {
            for (String stage : new String[] { "held", "released", "send", "ordinary" })
            for (boolean cues : new boolean[] { false, true }) for (boolean queued : new boolean[] { false, true }) {
                if (action.equals("headset") && (stage.equals("held") || stage.equals("send"))) continue;
                try (Fixture f = new Fixture(false, false)) {
                    String captureId = f.recognizing(cues); Object active = field(f.runtime, "active");
                    f.settings(NativeVoiceJson.object("autoListen", false));
                    f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                    String recordingId = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                    if (!stage.equals("ordinary")) assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", recordingId, "enabled", true)));
                    f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000))));
                    if (stage.equals("released")) assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", recordingId, "enabled", false)));
                    if (stage.equals("send")) {
                        assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", recordingId)));
                    }
                    String next = UUID.randomUUID().toString();
                    if (queued) { f.replay(false, next, "waiting-turn", "Queued reply after cancellation"); assertEquals(1, f.queued()); }
                    if (stage.equals("send")) {
                        try (WorkerBlock writing = new WorkerBlock(f)) {
                            f.runtime.captureEnded(captureId); f.onOwner(() -> {});
                            assertTrue((boolean) field(active, "finishQueued"));
                            assertFalse((boolean) field(active, "finishIntentSaved"));
                            f.runtime.notificationAction(action); f.onOwner(() -> {});
                        }
                    } else f.runtime.notificationAction(action);
                    f.flush();
                    if (cues) {
                        Cue cue = f.cue(NativeVoiceCue.Kind.FAILURE);
                        assertTrue("Feedback keeps queued speech pending", f.speech.speechRequests.isEmpty());
                        f.synthetic.complete("Late result during cancellation feedback"); f.runtime.captureEnded(captureId); f.flush();
                        assertEquals(cue.id, field(active, "completionCueId"));
                        assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
                        f.runtime.drained(cue.id); f.flush();
                    }
                    assertNull(field(f.runtime, "captureOwner"));
                    assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertEquals(0, f.inputAttempts.get());
                    f.assertRecordingDiscarded(recordingId);
                    if (queued) {
                        SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                        assertEquals("Queued reply after cancellation", spoken.text);
                        assertEquals(next, f.runtime.snapshot().getJSONObject("active").getString("threadId"));
                        assertEquals(0, f.queued()); f.runtime.drained(spoken.id); f.flush();
                    }
                    assertTrue(f.runtime.snapshot().isNull("active")); assertEquals("idle", f.runtime.snapshot().getString("phase"));
                    f.synthetic.complete("Late result after headset stop"); f.runtime.captureEnded(captureId); f.flush();
                    assertEquals(0, f.inputAttempts.get()); assertTrue(f.speech.speechRequests.isEmpty());
                    assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                }
            }
        }
    }

    @Test public void headsetCancellationFencesCompletionAlreadyPostedBehindTheStop() throws Exception {
        for (String action : new String[] { "stop", "headset_stop" }) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(true); Object active = field(f.runtime, "active");
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = (String) field(active, "recordingId");
                assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)));
                NativeVoiceRecording recording = (NativeVoiceRecording) field(active, "recording");
                NativeVoiceRecording.Listener listener = (NativeVoiceRecording.Listener) field(recording, "listener");
                f.onOwner(() -> assertTrue(recording.accept(captureFrame(1000))));
                assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
                f.runtime.captureEnded(capture); f.synthetic.ready(); awaitCommit(f, f.synthetic); f.flush();
                assertTrue((boolean) field(active, "finishIntentSaved"));
                try (OwnerBlock callbacks = new OwnerBlock(f.owner)) {
                    f.runtime.notificationAction(action);
                    // A coordinator result can already be in the actor queue when discard makes it terminal.
                    listener.completed(id, "A result posted before the coordinator saw cancellation", true);
                }
                f.flush(); Cue cancelled = f.cue(NativeVoiceCue.Kind.FAILURE);
                assertEquals(cancelled.id, field(active, "completionCueId"));
                assertFalse((boolean) field(active, "completionReceived"));
                assertTrue(f.cues.isEmpty()); assertEquals(0, f.inputAttempts.get());
                f.runtime.drained(cancelled.id); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); f.assertRecordingDiscarded(id);
            }
        }
    }

    @Test public void onlyConnectingThreadCallsDependOnTheConfiguredDefaultThread() throws Exception {
        for (String kind : new String[] { "thread", "responses" }) for (NativeRealtimeVoice.CameraMode mode : NativeRealtimeVoice.CameraMode.values()) {
            try (Fixture f = new Fixture(false, false)) {
                boolean thread = kind.equals("thread");
                NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
                f.runtime.setTestSessionStarter(intent -> {});
                f.onOwner(() -> {
                    f.store.removeEntry(f.binding, f.mutation);
                    set(f.runtime, "active", null);
                });
                f.runtime.nativeVisibility(true);
                f.settings(NativeVoiceJson.object("audioMode", "realtime", "voiceThreadId", thread ? f.target : null,
                    "realtimeAudioRouting", "media_phone_mic", "realtimeGain", 125, "recognitionCues", true, "cueGain", 70));
                JSONObject request = NativeVoiceJson.object("expectedSettingsRevision", f.runtime.snapshot().getLong("settingsRevision"),
                    "target", kind);
                if (mode != NativeRealtimeVoice.CameraMode.OFF) NativeVoiceJson.put(request, "video", true);
                if (mode == NativeRealtimeVoice.CameraMode.KEEP_WITH_SCREEN_OFF) NativeVoiceJson.put(request, "keepSharingWithScreenOff", true);
                assertNull(f.command("startRealtimeCall", request));

                f.settings(NativeVoiceJson.object("realtimeAudioRouting", "automatic", "realtimeGain", 165, "cueGain", 10));
                JSONObject connecting = f.runtime.snapshot().getJSONObject("realtime");
                assertEquals("connecting", connecting.getString("phase"));
                assertFalse(connecting.getBoolean("videoAvailable"));
                assertFalse(connecting.getBoolean("videoSharing"));
                f.onOwner(() -> {
                    NativeRealtimeVoice realtime = (NativeRealtimeVoice) field(f.runtime, "realtime");
                    assertEquals(new NativeRealtimeAudio(70, 165, true), field(field(realtime, "session"), "audio"));
                    assertEquals(mode != NativeRealtimeVoice.CameraMode.OFF, field(field(realtime, "session"), "camera") != null);
                    assertEquals(mode == NativeRealtimeVoice.CameraMode.KEEP_WITH_SCREEN_OFF,
                        realtime.keepSharingWithScreenOff(connecting.getLong("generation")));
                });
                JSONObject open = NativeVoiceJson.object("expectedConnectionGeneration", f.runtime.snapshot().getLong("connectionGeneration"),
                    "expectedRealtimeGeneration", connecting.getLong("generation"));
                JSONObject override = NativeVoiceJson.copy(open);
                NativeVoiceJson.put(override, "keepSharingWithScreenOff", true);
                AsyncCommand expanded = new AsyncCommand();
                f.runtime.openRealtimeCamera(override, (panel, screenOff) -> fail("Opening a panel cannot change call policy"), expanded);
                assertEquals("unknown_field", expanded.await());
                AsyncCommand premature = new AsyncCommand();
                f.runtime.openRealtimeCamera(open, (panel, screenOff) -> fail("Cannot preview before negotiation"), premature);
                assertEquals("realtime_camera_unavailable", premature.await());
                NativeVoiceJson.put(open, "expectedRealtimeGeneration", connecting.getLong("generation") - 1);
                AsyncCommand stale = new AsyncCommand();
                f.runtime.openRealtimeCamera(open, (panel, screenOff) -> fail("A prior call cannot open a panel"), stale);
                assertEquals("realtime_call_changed", stale.await());
                NativeVoiceJson.put(open, "expectedConnectionGeneration", f.runtime.snapshot().getLong("connectionGeneration") + 1);
                AsyncCommand wrongConnection = new AsyncCommand();
                f.runtime.openRealtimeCamera(open, (panel, screenOff) -> fail("An unrelated connection cannot open a panel"), wrongConnection);
                assertEquals("connection_changed", wrongConnection.await());
                JSONObject target = connecting.getJSONObject("target");
                assertEquals(kind, target.getString("kind"));
                if (thread) assertEquals(f.target, target.getString("threadId"));
                else assertEquals(1, target.length());

                f.settings(NativeVoiceJson.object("voiceThreadId", UUID.randomUUID().toString()));
                JSONObject updated = f.runtime.snapshot().getJSONObject("realtime");
                if (thread) {
                    assertEquals("idle", updated.getString("phase"));
                    assertTrue(updated.isNull("target"));
                } else {
                    assertEquals("connecting", updated.getString("phase"));
                    assertEquals(target.toString(), updated.getJSONObject("target").toString());
                    assertNull(f.command("endRealtimeCall", NativeVoiceJson.object("expectedRealtimeGeneration", updated.getLong("generation"))));
                    assertTrue(f.runtime.snapshot().getJSONObject("realtime").isNull("target"));
                }
            }
        }
    }

    /** Only called by NativeRealtimeVideoDeviceTest after its explicit camera grant and opt-in checks. */
    static void exerciseFloatingCamera(NativeRealtimeCamera camera, Callable<Void> checkVideo) throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        try (Fixture f = new Fixture(false, false)) {
            f.onOwner(() -> { f.store.removeEntry(f.binding, f.mutation); set(f.runtime, "active", null); });
            f.settings(NativeVoiceJson.object("audioMode", "realtime", "voiceThreadId", f.target, "voiceThreadTitle", "Target"));
            AtomicReference<NativeRealtimeMedia> media = new AtomicReference<>();
            f.onOwner(() -> media.set(activeOverlayCall(f, camera)));
            NativeVoiceOverlay overlay = onOverlayMain(() -> new NativeVoiceOverlay(app, f.runtime));
            try {
                assertTrue(onOverlayMain(() -> overlay.show(f.runtime.overlaySession())));
                f.flushEvents();
                NativeVoiceOverlayView bar = onOverlayMain(overlay::view);
                View button = onOverlayMain(() -> bar.findViewById(R.id.voice_overlay_secondary));
                assertTrue(onOverlayMain(() -> {
                    assertTrue(button.isShown());
                    assertEquals(NativeVoiceWidgetState.Action.CAMERA, button.getTag());
                    return button.performClick();
                }));
                CameraRequest share = f.cameraRequests.poll(20, TimeUnit.SECONDS);
                assertNotNull("No camera request from the floating bar", share);
                assertTrue(share.body().getBoolean("sharing"));
                assertEquals(0, share.body().getLong("pauseRevision"));
                share.result().done(200, share.body(), null);
                checkVideo.call();
                assertFalse(f.runtime.mainActivityVisible());
                JSONObject live = f.runtime.snapshot().getJSONObject("realtime");
                assertTrue(live.getBoolean("standby")); assertTrue(live.getBoolean("videoSharing"));
                tapOverlayHandle(overlay);
                SystemClock.sleep(550);
                assertTrue(onOverlayMain(() -> {
                    assertTrue(button.isShown());
                    assertEquals(NativeVoiceWidgetState.Action.STOP_CAMERA, button.getTag());
                    return button.performClick();
                }));
                CameraRequest stop = f.cameraRequests.poll(10, TimeUnit.SECONDS);
                assertNotNull("No Stop from the floating bar", stop);
                assertFalse(stop.body().getBoolean("sharing"));
                stop.result().done(200, stop.body(), null);
                f.flushEvents();
                JSONObject stopped = f.runtime.snapshot().getJSONObject("realtime");
                assertEquals("active", stopped.getString("phase"));
                assertFalse(stopped.getBoolean("videoSharing"));
                assertTrue(f.cameraRequests.isEmpty());
            } finally {
                InstrumentationRegistry.getInstrumentation().runOnMainSync(overlay::close);
                // The local peer harness owns capture disposal and EGL, including on assertion failure.
                f.onOwner(() -> set(media.get(), "camera", null));
            }
        }
    }

    @Test public void cameraSignalsAreScopedToTheCallAndOldResponsesCannotSettleANewerRequest() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeRealtimeVoice realtime = (NativeRealtimeVoice) field(f.runtime, "realtime");
            long connection = f.runtime.snapshot().getLong("connectionGeneration");
            f.onOwner(() -> {
                realtime.prepare(connection, f.request.getJSONObject("origin").getString("clientId"),
                    NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "responses"), new JSONObject()), new NativeRealtimeAudio(0, 100, false),
                    NativeRealtimeVoice.CameraMode.VISIBLE_ONLY);
                Object call = field(realtime, "session");
                set(call, "phase", "active");
                set(call, "timing", new NativeRealtimeVoice.CallTime(0, 0, 0, android.os.SystemClock.elapsedRealtime()));
                set(call, "leaseDeadline", android.os.SystemClock.elapsedRealtime() + 15_000);
            });
            Object call = field(realtime, "session");
            NativeRealtimeCameraControl.Owner signals = (NativeRealtimeCameraControl.Owner) call;
            NativeRealtimeCameraControl.Change share = new NativeRealtimeCameraControl.Change(1, 0, true);
            NativeRealtimeCameraControl.Change stop = new NativeRealtimeCameraControl.Change(2, 0, false);
            AtomicReference<Boolean> first = new AtomicReference<>(), second = new AtomicReference<>();
            f.onOwner(() -> signals.signal(share, first::set));
            CameraRequest start = f.cameraRequests.remove();
            assertEquals("/api/realtime-voice/calls/" + field(call, "id") + "/camera", start.path());
            assertTrue(share.acknowledged(200, start.body()));
            okhttp3.Call pending = (okhttp3.Call) field(call, "cameraCall");
            f.onOwner(() -> signals.signal(stop, second::set));
            assertTrue(pending.isCanceled());
            CameraRequest stopped = f.cameraRequests.remove();
            assertTrue(stop.acknowledged(200, stopped.body()));
            start.result().done(200, start.body(), null);
            stopped.result().done(200, stopped.body(), null);
            f.flush();
            assertNull(first.get());
            assertEquals(Boolean.TRUE, second.get());
            assertNull(field(call, "cameraTimeout"));

            f.onOwner(() -> signals.signal(new NativeRealtimeCameraControl.Change(3, 0, true), first::set));
            CameraRequest late = f.cameraRequests.remove();
            okhttp3.Call abandoned = (okhttp3.Call) field(call, "cameraCall");
            f.onOwner(() -> realtime.stop(null));
            assertTrue(abandoned.isCanceled());
            assertNull(field(call, "cameraTimeout"));
            late.result().done(200, late.body(), null);
            f.flush();
            assertNull(first.get());
        }
    }

    @Test public void responsesEndReasonExplainsAutomaticMediaClosureDuringSetup() throws Exception {
        for (String kind : new String[] { "thread", "responses" }) for (boolean manuallyEnded : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.realtimeEndReason.set("responses_unavailable");
                CountDownLatch finished = new CountDownLatch(1);
                NativeVoiceRuntime.Observer observer = (name, state) -> {
                    JSONObject call = state.optJSONObject("realtime");
                    if (name.equals("stateChanged") && call != null && call.optLong("generation") == 1 && call.optString("phase").equals("idle"))
                        finished.countDown();
                };
                f.runtime.observe(observer);
                try {
                    f.onOwner(() -> {
                        NativeRealtimeVoice realtime = (NativeRealtimeVoice) field(f.runtime, "realtime");
                        long connection = f.runtime.snapshot().getLong("connectionGeneration");
                        realtime.prepare(connection, f.request.getJSONObject("origin").getString("clientId"),
                            NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", kind),
                                NativeVoiceJson.object("voiceThreadId", f.target)), new NativeRealtimeAudio(0, 100, false),
                            NativeRealtimeVoice.CameraMode.OFF);
                        Object call = field(realtime, "session");
                        // Exercise the worker teardown without opening WebRTC or recording audio.
                        set(call, "media", new NativeRealtimeMedia(f.context, new NativeRealtimeAudio(0, 100, false), false, null));
                        set(call, "hasOffer", true);
                        if (manuallyEnded) realtime.end(1);
                        else realtime.stop("realtime_media_disconnected");
                    });
                    assertTrue("The call did not finish", finished.await(10, TimeUnit.SECONDS));
                    JSONObject call = f.runtime.snapshot().getJSONObject("realtime");
                    assertFalse(call.getBoolean("endedForInactivity"));
                    if (manuallyEnded) assertTrue(call.isNull("error"));
                    else assertEquals(NativeVoiceRuntime.message("realtime_responses_unavailable"), call.getString("error"));
                } finally {
                    f.runtime.unobserve(observer);
                }
            }
        }
    }

    @Test public void realtimeHeadsetEndRechecksTheCallAndSettingsOnTheOwnerThread() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            long connection = f.runtime.snapshot().getLong("connectionGeneration");
            NativeRealtimeVoice realtime = (NativeRealtimeVoice) field(f.runtime, "realtime");
            NativeVoiceSettings enabled = NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("audioMode", "realtime",
                "voiceThreadId", f.target, "voiceThreadTitle", "Target"));
            f.onOwner(() -> {
                f.store.removeEntry(f.binding, f.mutation);
                set(f.runtime, "active", null);
                set(f.runtime, "settings", enabled);
                realtime.prepare(connection, f.request.getJSONObject("origin").getString("clientId"),
                    NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "thread"), enabled.value), NativeRealtimeAudio.from(enabled),
                    NativeRealtimeVoice.CameraMode.OFF);
                set(field(realtime, "session"), "standby", true);
                f.invoke("publish", new Class<?>[0]);
            });
            long generation = f.runtime.snapshot().getJSONObject("realtime").getLong("generation");
            String end = NativeVoiceRuntimeService.REALTIME_HEADSET_END;
            f.runtime.realtimeNotificationAction(end, connection, generation);
            f.flush();
            assertEquals("connecting", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
            assertFalse(f.runtime.snapshot().getJSONObject("realtime").getBoolean("standby"));
            assertEquals(JSONObject.NULL, f.runtime.snapshot().getJSONObject("realtime").get("timing"));

            f.onOwner(() -> {
                // Set up an active coordinator without starting a real WebRTC peer.
                Object call = field(realtime, "session");
                set(call, "phase", "active");
                set(call, "timing", new NativeRealtimeVoice.CallTime(8000, 0, 0, android.os.SystemClock.elapsedRealtime() - 2000));
                set(call, "muted", true);
                set(f.runtime, "settings", enabled.patch(enabled.revision, NativeVoiceJson.object("headsetControls", false)));
                f.invoke("publish", new Class<?>[0]);
                assertTrue(f.runtime.snapshot().getJSONObject("realtime").getBoolean("standby"));
                // Feed the real owner-thread heartbeat handler with provider status changes.
                NativeRealtimeMedia media = new NativeRealtimeMedia(f.context, NativeRealtimeAudio.from(enabled), false, null);
                set(call, "media", media);
                long requestedAt = android.os.SystemClock.elapsedRealtime();
                set(call, "leaseDeadline", requestedAt + 15000L);
                Method heartbeat = NativeRealtimeVoice.class.getDeclaredMethod(
                    "heartbeatResult", call.getClass(), long.class, boolean.class, int.class, JSONObject.class);
                heartbeat.setAccessible(true);
                for (boolean standby : new boolean[] { false, true }) {
                    long revision = f.runtime.snapshot().getLong("stateRevision");
                    requestedAt++;
                    heartbeat.invoke(realtime, call, requestedAt, true, 200,
                        NativeVoiceJson.object("leaseMilliseconds", 15000, "standby", standby));
                    assertEquals(requestedAt + 15000L, field(media, "leaseDeadline"));
                    // The mock supplies heartbeats itself.
                    f.owner.removeCallbacks((Runnable) field(call, "heartbeatTimer"));
                    JSONObject snapshot = f.runtime.snapshot();
                    assertTrue(snapshot.getLong("stateRevision") > revision);
                    JSONObject state = snapshot.getJSONObject("realtime");
                    assertEquals("active", state.getString("phase"));
                    assertEquals(generation, state.getLong("generation"));
                    assertEquals(f.target, state.getJSONObject("target").getString("threadId"));
                    assertEquals(standby, state.getBoolean("standby"));
                    assertTrue(state.getBoolean("muted"));
                    assertTrue(state.getJSONObject("timing").getLong("activeMilliseconds") >= 8000);
                    assertTrue(state.getJSONObject("timing").getLong("standbyMilliseconds") >= 2000);
                    assertEquals(0, state.getJSONObject("timing").getLong("videoMilliseconds"));
                }
                set(call, "media", null);
                // Simulate a minute in the background without waiting or generating a state change.
                JSONObject published = f.runtime.snapshot();
                JSONObject timing = published.getJSONObject("realtime").getJSONObject("timing");
                set(call, "timing", new NativeRealtimeVoice.CallTime(timing.getLong("activeMilliseconds"),
                    timing.getLong("standbyMilliseconds"), 0, android.os.SystemClock.elapsedRealtime() - 60000));
                f.invoke("publish", new Class<?>[0]);
                assertEquals(published.getLong("stateRevision"), f.runtime.snapshot().getLong("stateRevision"));
            });
            JSONObject previous = f.runtime.snapshot().getJSONObject("realtime").getJSONObject("timing");
            AsyncCommand read = f.beginCommand("getState", new JSONObject());
            assertNull(read.await());
            JSONObject sampled = read.value.getJSONObject("realtime").getJSONObject("timing");
            assertEquals(previous.getLong("activeMilliseconds"), sampled.getLong("activeMilliseconds"));
            assertTrue(sampled.getLong("standbyMilliseconds") >= previous.getLong("standbyMilliseconds") + 60000);
            f.runtime.realtimeNotificationAction(end, connection, generation);
            f.flush();
            assertEquals("active", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));

            f.onOwner(() -> set(f.runtime, "settings", enabled));
            f.runtime.realtimeNotificationAction(end, connection, generation - 1);
            f.runtime.realtimeNotificationAction(end, connection + 1, generation);
            f.flush();
            assertEquals("active", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));

            f.runtime.realtimeNotificationAction(end, connection, generation);
            f.flush();
            assertEquals("idle", f.runtime.snapshot().getJSONObject("realtime").getString("phase"));
            assertEquals(JSONObject.NULL, f.runtime.snapshot().getJSONObject("realtime").get("timing"));
        }
    }

    @Test public void disabledHeadsetControlsDoNotCancelHeldCapture() throws Exception {
        for (String action : new String[] { "headset", "headset_stop" }) for (boolean cues : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(cues); Object active = field(f.runtime, "active");
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = (String) field(active, "recordingId");
                assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)));
                f.settings(NativeVoiceJson.object("headsetControls", false));
                f.runtime.notificationAction(action); f.flush();
                assertSame(active, field(f.runtime, "active"));
                assertNotNull(field(active, "recording")); assertTrue(f.cues.isEmpty());
                f.onStore(() -> assertTrue(f.dictations.get(f.binding, id).adopted));
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void headsetStopDuringSuccessFeedbackDiscardsTextAndContinuesQueuedPlayback() throws Exception {
        for (String action : new String[] { "stop", "headset_stop" }) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(true); Object active = field(f.runtime, "active");
                f.settings(NativeVoiceJson.object("autoListen", false));
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = (String) field(active, "recordingId");
                assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)));
                f.result(capture, true, "Recognized but not yet admitted"); Cue success = f.cue(NativeVoiceCue.Kind.SUCCESS);
                assertEquals(0, f.inputAttempts.get()); assertNull(field(active, "recording")); assertNull(field(active, "admission"));
                f.replay(false, UUID.randomUUID().toString(), "next-turn", "Next queued answer");
                f.runtime.notificationAction(action); f.flush();
                SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                assertEquals("Next queued answer", next.text); assertEquals(0, f.queued());
                f.assertRecordingDiscarded(id); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                f.runtime.drained(success.id); f.synthetic.complete("Late duplicated final text"); f.flush();
                assertEquals(next.id, field(field(f.runtime, "active"), "ttsId"));
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.cues.isEmpty());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void headsetCancellationRejectsPendingAdoptionWithoutInterruptingFeedbackOrQueue() throws Exception {
        for (String action : new String[] { "stop", "headset_stop" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(true); Object active = field(f.runtime, "active");
                f.settings(NativeVoiceJson.object("autoListen", false));
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = (String) field(active, "recordingId");
                f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000))));
                f.replay(false, UUID.randomUUID().toString(), "waiting-turn", "Continue after pending adoption");
                AsyncCommand adopting;
                try (WorkerBlock writing = new WorkerBlock(f)) {
                    adopting = f.beginCommand("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true));
                    f.onOwner(() -> {}); assertTrue((boolean) field(active, "recordingMutationPending"));
                    assertTrue((boolean) field(active, "adopted"));
                    f.runtime.notificationAction(action); f.onOwner(() -> {});
                }
                assertNull("Same-session Cancel acknowledges the superseded mutation with current state", adopting.await());
                assertNotNull(adopting.value); assertEquals("recognizing", adopting.value.getString("phase"));
                assertEquals(field(active, "id"), adopting.value.getJSONObject("active").getString("id"));
                assertTrue(adopting.value.isNull("recordingRecovery")); assertEquals(0, adopting.value.getJSONArray("errors").length());
                f.flush(); Cue cancelled = f.cue(NativeVoiceCue.Kind.FAILURE);
                assertEquals(cancelled.id, field(active, "completionCueId")); assertTrue(f.cues.isEmpty());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertFalse((boolean) field(f.runtime, "dictationStorageError"));
                assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
                assertEquals(1, f.queued()); f.assertRecordingDiscarded(id);
                f.runtime.drained(cancelled.id); f.flush();
                SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                assertEquals("Continue after pending adoption", next.text); assertEquals(0, f.queued());
                assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void pendingRecordingMutationAfterHeadsetCancellationRejectsAChangedConnection() throws Exception {
        for (String action : new String[] { "stop", "headset_stop" }) for (String mutation : new String[] { "adoption", "retarget" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(true); Object active = field(f.runtime, "active");
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = (String) field(active, "recordingId"); long generation = f.runtime.snapshot().getLong("connectionGeneration");
                AsyncCommand editing, disconnecting;
                try (WorkerBlock writing = new WorkerBlock(f)) {
                    editing = mutation.equals("adoption") ? f.beginCommand("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)) :
                        f.beginCommand("retargetActiveRecognition", NativeVoiceJson.object("recordingId", id, "threadId", UUID.randomUUID().toString(), "threadTitle", "Cancelled destination"));
                    f.onOwner(() -> {}); assertTrue((boolean) field(active, "recordingMutationPending"));
                    f.runtime.notificationAction(action); f.onOwner(() -> {});
                    disconnecting = f.beginCommand("disconnect", new JSONObject()); f.onOwner(() -> {});
                    assertNotEquals(generation, f.runtime.snapshot().getLong("connectionGeneration")); assertNull(field(f.runtime, "binding"));
                }
                assertNull(disconnecting.await()); assertEquals("recording_changed", editing.await()); assertNull(editing.value);
                f.flush(); assertEquals("off", f.runtime.snapshot().getString("phase"));
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertEquals(0, f.inputAttempts.get());
                assertFalse((boolean) field(f.runtime, "dictationStorageError")); f.assertRecordingDiscarded(id);
            }
        }
    }

    @Test public void headsetCancellationAcknowledgesPendingRetargetWithoutChangingVoiceContinuity() throws Exception {
        for (String action : new String[] { "stop", "headset_stop" }) for (boolean cues : new boolean[] { false, true })
        for (boolean held : new boolean[] { false, true }) for (boolean queued : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(cues, held); Object active = field(f.runtime, "active");
                f.settings(NativeVoiceJson.object("autoListen", false));
                f.onOwner(() -> {
                    set(f.runtime, "phase", "listening");
                    f.invoke("retainVoiceTarget", new Class<?>[] { String.class, String.class }, f.target, "Original destination");
                    assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000)));
                    f.invoke("publish", new Class<?>[0]);
                });
                String id = (String) field(active, "recordingId"), discardedTarget = UUID.randomUUID().toString();
                if (queued) f.replay(false, f.target, "waiting-turn", "Continue after pending retarget");
                AsyncCommand editing;
                try (WorkerBlock writing = new WorkerBlock(f)) {
                    editing = f.beginCommand("retargetActiveRecognition", NativeVoiceJson.object("recordingId", id,
                        "threadId", discardedTarget, "threadTitle", "Cancelled destination"));
                    f.onOwner(() -> {}); assertTrue((boolean) field(active, "recordingMutationPending"));
                    f.runtime.notificationAction(action); f.onOwner(() -> {});
                }
                assertNull(editing.await()); f.flush(); assertNotNull(editing.value);
                assertEquals(f.target, editing.value.getJSONObject("retainedVoiceTarget").getString("threadId"));
                assertEquals(0, editing.value.getJSONArray("errors").length()); assertTrue(editing.value.isNull("recordingRecovery"));
                assertEquals(f.target, field(active, "targetId"));
                assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                f.assertRecordingDiscarded(id); assertEquals(0, f.inputAttempts.get());
                if (cues) {
                    assertEquals("recognizing", editing.value.getString("phase"));
                    assertEquals(field(active, "id"), editing.value.getJSONObject("active").getString("id"));
                    Cue cancelled = f.cue(NativeVoiceCue.Kind.FAILURE); assertEquals(cancelled.id, field(active, "completionCueId"));
                    f.runtime.drained(cancelled.id); f.flush();
                } else if (queued) assertEquals(f.target, editing.value.getJSONObject("active").getString("threadId"));
                else { assertEquals("idle", editing.value.getString("phase")); assertTrue(editing.value.isNull("active")); }
                if (queued) {
                    SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                    assertEquals("Continue after pending retarget", next.text); assertEquals(0, f.queued());
                    f.runtime.drained(next.id); f.flush();
                }
                f.synthetic.complete("Late text after cancelled retarget"); f.runtime.captureEnded(capture); f.flush();
                assertEquals("idle", f.runtime.snapshot().getString("phase")); assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertEquals(0, f.inputAttempts.get());
                assertTrue(f.cues.isEmpty()); assertFalse((boolean) field(f.runtime, "dictationStorageError"));
            }
        }
    }

    @Test public void acceptedRetargetStillAppliesAfterCaptureNaturallyBeginsFinishing() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String capture = f.recognizing(false); Object active = field(f.runtime, "active");
            f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
            String id = (String) field(active, "recordingId"), target = UUID.randomUUID().toString(); AsyncCommand editing;
            try (WorkerBlock writing = new WorkerBlock(f)) {
                editing = f.beginCommand("retargetActiveRecognition", NativeVoiceJson.object("recordingId", id, "threadId", target, "threadTitle", "Accepted destination"));
                f.onOwner(() -> {
                    assertTrue((boolean) field(active, "recordingMutationPending"));
                    assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000)));
                    f.invoke("finishCapture", new Class<?>[] { active.getClass(), NativeVoiceRecording.FinishReason.class }, active, NativeVoiceRecording.FinishReason.AUTOMATIC);
                });
                f.runtime.captureEnded(capture); f.onOwner(() -> {});
                assertEquals("recognizing", f.runtime.snapshot().getString("phase"));
            }
            assertNull(editing.await()); f.flush();
            assertSame(active, field(f.runtime, "active")); assertEquals(target, field(active, "targetId"));
            assertEquals(target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            f.onStore(() -> assertEquals(target, f.dictations.get(f.binding, id).threadId));
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void currentRetargetStillReportsItsDurableWriteFailure() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.recognizing(false); Object active = field(f.runtime, "active");
            f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
            String id = (String) field(active, "recordingId"); StorageFaults storage = f.storageFaults();
            storage.arm("before_write", "manifest.enc");
            try {
                AsyncCommand editing = f.beginCommand("retargetActiveRecognition", NativeVoiceJson.object("recordingId", id,
                    "threadId", UUID.randomUUID().toString(), "threadTitle", "Unwritten destination"));
                assertEquals("dictation_storage_unavailable", editing.await()); assertNull(editing.value);
            } finally { storage.arm(null, null); }
            f.flush(); assertTrue(storage.failures.get() > 0);
            assertSame(active, field(f.runtime, "active")); assertEquals(f.target, field(active, "targetId"));
            assertFalse((boolean) field(active, "recordingMutationPending")); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void shutdownDuringHeadsetCancellationFeedbackNeverRecoversDiscardedAudio() throws Exception {
        for (String action : new String[] { "stop", "headset_stop" })
        for (String shutdown : new String[] { "off", "disconnect", "service" }) for (boolean blocked : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(true, true); Object active = field(f.runtime, "active");
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = (String) field(active, "recordingId");
                f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000))));
                f.flush(); AsyncCommand stopping; Cue cancelled;
                try (WorkerBlock cleanup = blocked ? new WorkerBlock(f) : null) {
                    f.runtime.notificationAction(action); f.onOwner(() -> {});
                    if (!blocked) f.flush();
                    cancelled = f.cue(NativeVoiceCue.Kind.FAILURE);
                    assertSame(active, field(f.runtime, "active"));
                    if (shutdown.equals("off")) stopping = f.beginCommand("updateSettings", NativeVoiceJson.object("expectedRevision",
                        f.runtime.snapshot().getLong("settingsRevision"), "patch", NativeVoiceJson.object("audioMode", "off")));
                    else if (shutdown.equals("disconnect")) stopping = f.beginCommand("disconnect", new JSONObject());
                    else {
                        // An unstarted final service owns no Android foreground resources; detached clears it
                        // before fixture cleanup, and its queued render callbacks safely return while unstarted.
                        NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
                        f.onOwner(() -> set(f.runtime, "service", service)); f.runtime.detached(service);
                        stopping = f.beginCommand("getState", new JSONObject());
                    }
                    f.onOwner(() -> {}); assertTrue(f.runtime.snapshot().isNull("active"));
                    assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
                }
                assertNull(stopping.await()); f.flush();
                f.runtime.drained(cancelled.id); f.runtime.captureEnded(capture); f.synthetic.complete("Discarded before shutdown"); f.flush();
                assertEquals("off", f.runtime.snapshot().getString("phase")); assertTrue(f.runtime.snapshot().isNull("active"));
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertFalse((boolean) field(f.runtime, "dictationStorageError"));
                assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertEquals(0, f.inputAttempts.get());
                assertTrue(f.cues.isEmpty()); f.assertRecordingDiscarded(id);
            }
        }
    }

    @Test public void captureTimeoutDuringHeadsetCancellationFeedbackFinishesWithoutRecoveryOrErrors() throws Exception {
        for (String action : new String[] { "stop", "headset_stop" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.recognizing(true, true); Object active = field(f.runtime, "active");
                f.settings(NativeVoiceJson.object("autoListen", false));
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = (String) field(active, "recordingId");
                f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000))));
                assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
                f.replay(false, UUID.randomUUID().toString(), "waiting-turn", "Continue after the obsolete timeout");
                f.runtime.notificationAction(action); f.flush(); Cue cancelled = f.cue(NativeVoiceCue.Kind.FAILURE);
                // Exercise the scheduled timeout's interruption boundary without waiting five seconds.
                f.onOwner(() -> {
                    assertSame(active, field(f.runtime, "active")); assertFalse((boolean) field(active, "stopped"));
                    assertFalse((boolean) field(active, "captureEnded"));
                    f.invoke("interruptRecording", new Class<?>[] { active.getClass(), String.class }, active, "recognition_capture_timeout");
                });
                f.flush(); SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                assertEquals("Continue after the obsolete timeout", next.text); assertEquals(0, f.queued());
                f.runtime.drained(cancelled.id); f.synthetic.complete("Late capture timeout result"); f.flush();
                assertEquals(next.id, field(field(f.runtime, "active"), "ttsId"));
                assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertTrue(f.cues.isEmpty());
                assertFalse((boolean) field(f.runtime, "dictationStorageError"));
                assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length()); assertEquals(0, f.inputAttempts.get());
                f.assertRecordingDiscarded(id);
            }
        }
    }

    @Test public void heldTimeoutFinishesRecognitionIntoSavedReadyWithoutSubmitting() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String captureId = f.recognizing(false); Object active = field(f.runtime, "active");
            f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
            String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)));
            f.onOwner(() -> {
                assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000)));
                f.invoke("finishCapture", new Class<?>[] { active.getClass(), NativeVoiceRecording.FinishReason.class }, active, NativeVoiceRecording.FinishReason.TIMEOUT);
            });
            f.runtime.captureEnded(captureId); f.synthetic.ready(); awaitCommit(f, f.synthetic); f.synthetic.complete("Kept after the time limit"); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.inputAttempts.get());
            JSONObject saved = f.runtime.snapshot().getJSONObject("recordingRecovery");
            assertEquals(id, saved.getString("recordingId")); assertEquals("ready", saved.getString("stage"));
            assertTrue(saved.getBoolean("canSend")); assertFalse(saved.getBoolean("hasUnrecognizedAudio"));
            assertFalse("Routine snapshots never carry recognized text", f.runtime.snapshot().toString().contains("Kept after the time limit"));
            assertEquals("recording_revision_conflict", f.command("discardRecording", NativeVoiceJson.object("recordingId", id,
                "expectedRecoveryRevision", saved.getLong("revision") - 1)));
            assertNull(f.command("discardRecording", NativeVoiceJson.object("recordingId", id, "expectedRecoveryRevision", saved.getLong("revision"))));
            assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void ownSpeechServerAndSedesDisconnectKeepAdoptedCaptureRunningThroughReconnect() throws Exception {
        try (Fixture f = new Fixture(false, false, true)) {
            String capture = f.recognizing(false); Object active = field(f.runtime, "active");
            f.synthetic.ready(); f.flush();
            f.onOwner(() -> { set(f.runtime, "phase", "listening"); set(f.runtime, "captureOwner", active); f.invoke("publish", new Class<?>[0]); });
            String recordingId = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", recordingId, "enabled", true)));
            for (int i = 0; i < 15; i++) f.runtime.captured(capture, captureFrame(0));
            f.flush();
            long before = ((NativeVoiceCapturePolicy) field(active, "capturePolicy")).samples();
            f.onOwner(() -> { f.runtime.clientDisconnected(); f.invoke("streamFailed", new Class<?>[] { String.class }, "stream_unavailable"); });
            f.synthetic.listener.failed(f.synthetic.id, null, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.NETWORK, "recognition_network_error", 0));
            f.flush();
            JSONObject reconnecting = f.runtime.snapshot();
            assertEquals("listening", reconnecting.getString("phase"));
            assertEquals(recordingId, reconnecting.getJSONObject("active").getJSONObject("recording").getString("id"));
            assertTrue(reconnecting.getJSONObject("active").getJSONObject("recording").getBoolean("reconnecting"));
            assertTrue(reconnecting.getJSONObject("active").getJSONObject("recording").getBoolean("keepListening"));
            for (int i = 0; i < 15; i++) f.runtime.captured(capture, captureFrame(0));
            f.flush();
            assertEquals(before + 15 * 2400, ((NativeVoiceCapturePolicy) field(active, "capturePolicy")).samples());
            assertSame(active, field(f.runtime, "captureOwner")); assertFalse((boolean) field(active, "captureStopping"));
            RecognitionJob retry = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull("Recognition did not reconnect", retry);
            retry.ready(); f.flush();
            f.onOwner(() -> f.runtime.clientRegistered(f.request.getJSONObject("origin").getString("clientId"), "restored-connection-token"));
            JSONObject restored = f.runtime.snapshot();
            assertEquals("listening", restored.getString("phase")); assertEquals(recordingId, restored.getJSONObject("active").getJSONObject("recording").getString("id"));
            assertFalse(restored.getJSONObject("active").getJSONObject("recording").getBoolean("reconnecting"));
            assertTrue(retry.bytes > 0); assertEquals(0, f.inputAttempts.get());
            // A permanent failure must stop safely and publish both its reason and saved audio controls.
            retry.listener.failed(retry.id, null, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.AUTHENTICATION, "recognition_authentication_failed", 401));
            f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            JSONObject saved = f.runtime.snapshot().getJSONObject("recordingRecovery");
            assertEquals(recordingId, saved.getString("recordingId")); assertTrue(saved.getBoolean("hasUnrecognizedAudio"));
            assertEquals(NativeVoiceRuntime.message("recognition_authentication_failed"), saved.getString("reason"));
            assertEquals(1, f.errors("recognition_authentication_failed"));
        }
    }

    @Test public void stopDuringRecoveredSendPreservesTheDraftAndReleasesOnlyItsPendingOperation() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeDictationStore.Recording saved = f.savedRecording(true, false);
            AsyncCommand sending;
            try (WorkerBlock blocked = new WorkerBlock(f)) {
                sending = f.beginCommand("sendRecoveredRecording", recoveryArgs(saved));
                f.onOwner(() -> {});
                JSONObject state = f.runtime.snapshot();
                assertEquals("admitting", state.getJSONObject("recordingRecovery").getString("stage"));
                assertFalse(state.getJSONObject("actions").getBoolean("canStop"));
                try (WorkerBlock interruptRead = new WorkerBlock(f, false)) {
                    AsyncCommand stop = f.beginCommand("stopCurrentInteraction", NativeVoiceJson.object("interactionId", state.getJSONObject("active").getString("id")));
                    assertNull(stop.await());
                    assertTrue(f.runtime.snapshot().isNull("active"));
                    blocked.close();
                    assertEquals("recording_changed", sending.await());
                    assertTrue("The stale Send callback must not clear the newer interruption operation", (boolean) field(f.runtime, "dictationOperationPending"));
                }
            }
            f.flush();
            assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
            JSONObject restored = f.runtime.snapshot().getJSONObject("recordingRecovery");
            assertEquals(saved.id, restored.getString("recordingId")); assertTrue(restored.getBoolean("canSend"));
            assertEquals(0, f.inputAttempts.get());
            f.onStore(() -> assertEquals("Saved dictated text", f.dictations.get(f.binding, saved.id).text));
        }
    }

    @Test public void dictationEnvironmentPersistsSeparatelyFromVoiceSettings() throws Exception {
        try (Fixture f = new Fixture(false, false, true)) {
            f.readyClientVoice("input");
            long revision = f.runtime.snapshot().getLong("settingsRevision");
            JSONObject initial = f.runtime.snapshot().getJSONObject("speech").getJSONObject("dictationEnvironment");
            assertEquals("quiet", initial.getString("preset"));
            assertNull(f.command("setDictationEnvironment", NativeVoiceJson.object("expectedEnvironmentRevision", 0, "preset", "loud")));
            assertEquals(revision, f.runtime.snapshot().getLong("settingsRevision"));
            assertEquals("settings_revision_conflict", f.command("setDictationEnvironment",
                NativeVoiceJson.object("expectedEnvironmentRevision", 0, "preset", "everyday")));
            assertEquals(NativeVoiceEnvironment.Preset.LOUD, new NativeVoiceStore(f.context).dictationEnvironment().preset());
            JSONObject saved = f.runtime.snapshot().getJSONObject("speech").getJSONObject("dictationEnvironment");
            assertEquals("loud", saved.getString("preset"));
            assertEquals(1L, saved.getLong("revision"));
        }
    }

    @Test public void uploadQualityUsesItsOwnRevisionAndRejectsUnsupportedChoices() throws Exception {
        try (Fixture f = new Fixture(false, false, true)) {
            f.readyClientVoice("input");
            NativeSpeechCapabilities capabilities = NativeSpeechCapabilities.server("gpt-live-transcribe", NativeVoiceJson.object(
                "max_buffer_bytes", 2880000, "max_message_bytes", 1048576, "max_output_bytes", 1048576,
                "idle_timeout_seconds", 60, "max_session_seconds", 3600), true, true);
            f.onOwner(() -> {
                JSONObject catalog = NativeSpeechCatalog.empty("server");
                NativeVoiceJson.put(catalog.optJSONObject("realtime"), capabilities.model, capabilities.realtime());
                NativeVoiceJson.put(catalog.optJSONObject("audioInputFormats"), capabilities.model,
                    NativeVoiceJson.object("binaryPcm", true, "binaryOpus", true));
                set(f.runtime, "speechCatalog", catalog);
            });
            long revision = f.runtime.snapshot().getLong("settingsRevision");
            assertNull(f.command("setSpeechAudioQuality", NativeVoiceJson.object("expectedAudioQualityRevision", 0, "audioQuality", "opus_high")));
            assertEquals(revision, f.runtime.snapshot().getLong("settingsRevision"));
            assertEquals("opus_high", new NativeVoiceStore(f.context).uploadPreferences().audioQuality);
            assertEquals("audio_quality_revision_conflict", f.command("setSpeechAudioQuality",
                NativeVoiceJson.object("expectedAudioQualityRevision", 0, "audioQuality", "original")));
            f.onOwner(() -> {
                set(f.runtime, "settings", NativeVoiceSettings.defaults());
                f.invoke("publish", new Class<?>[0]);
            });
            assertEquals("speech_audio_quality_unsupported", f.command("setSpeechAudioQuality",
                NativeVoiceJson.object("expectedAudioQualityRevision", 1, "audioQuality", "opus_low")));
            assertEquals("opus_high", f.runtime.snapshot().getJSONObject("speech").getString("audioQuality"));
            assertNull(f.command("setSpeechAudioQuality", NativeVoiceJson.object("expectedAudioQualityRevision", 1, "audioQuality", "original")));
        }
    }

    @Test public void explicitRetryUsesCurrentQualityAndFreshCapabilitiesWithoutChangingSavedConfiguration() throws Exception {
        for (boolean supportsOpus : new boolean[] { true, false }) try (Fixture f = new Fixture(false, false, true)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            NativeDictationStore.Recording saved = f.savedRecording(false, true);
            assertFalse(saved.config.has("audioQuality"));
            f.onOwner(() -> set(f.runtime, "uploadPreferences", NativeVoiceUploadPreferences.defaults().patch(0, "opus_low")));
            f.recordingCapabilities = NativeSpeechCapabilities.server("gpt-live-transcribe", NativeVoiceJson.object(
                "max_buffer_bytes", 2880000, "max_message_bytes", 1048576, "max_output_bytes", 1048576,
                "idle_timeout_seconds", 60, "max_session_seconds", 3600), true, supportsOpus);
            String error = f.command("retryRecordingRecognition", recoveryArgs(saved));
            if (supportsOpus) {
                assertNull(error);
                assertEquals("opus_low", f.recognitionConfigs.poll(10, TimeUnit.SECONDS).audioQuality);
                assertEquals("opus_low", field(field(f.runtime, "active"), "recordingAudioQuality"));
                assertEquals("recording_settings_busy", f.command("setSpeechAudioQuality",
                    NativeVoiceJson.object("expectedAudioQualityRevision", 1, "audioQuality", "original")));
            } else {
                assertEquals("speech_audio_quality_unsupported", error);
                assertTrue(f.recognitionConfigs.isEmpty());
                f.flush();
                f.onStore(() -> assertTrue(f.dictations.get(f.binding, saved.id).durableSamples > 0));
            }
            assertFalse(saved.config.has("audioQuality"));
        }
    }

    @Test public void notificationCancelDuringRecognitionRetryPreservesSavedAudio() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            NativeDictationStore.Recording saved = f.savedRecording(false, true);
            assertNull(f.command("retryRecordingRecognition", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", saved.revision)));
            JSONObject state = f.runtime.snapshot();
            assertEquals("recognizing", state.getJSONObject("recordingRecovery").getString("stage"));
            assertFalse(state.getJSONObject("actions").getBoolean("canStop"));
            f.runtime.notificationAction("stop", state.getLong("connectionGeneration"), state.getJSONObject("active").getString("id"), saved.id,
                state.getLong("idleTargetRevision"), retainedRevision(state));
            f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            JSONObject restored = f.runtime.snapshot().getJSONObject("recordingRecovery");
            assertEquals(saved.id, restored.getString("recordingId")); assertTrue(restored.getBoolean("hasUnrecognizedAudio"));
            assertTrue(restored.getBoolean("canRetryRecognition")); assertEquals(0, f.inputAttempts.get());
            f.onStore(() -> assertTrue(f.dictations.get(f.binding, saved.id).durableSamples > 0));
        }
    }

    @Test public void discardDuringPendingRecoveredSendFencesItsFinishIntentAndNeverPosts() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeDictationStore.Recording saved = f.savedRecording(true, false, false);
            AsyncCommand sending, discarding;
            try (WorkerBlock blocked = new WorkerBlock(f)) {
                sending = f.beginCommand("sendRecoveredRecording", recoveryArgs(saved)); f.onOwner(() -> {});
                JSONObject state = f.runtime.snapshot().getJSONObject("recordingRecovery"); assertTrue(state.getBoolean("canDiscard"));
                discarding = f.beginCommand("discardRecording", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", state.getLong("revision")));
                f.onOwner(() -> {}); assertTrue(f.runtime.snapshot().isNull("active"));
                assertFalse(f.runtime.snapshot().getJSONObject("recordingRecovery").getBoolean("canDiscard"));
            }
            assertEquals("recording_changed", sending.await()); assertNull(discarding.await()); f.flush();
            assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertEquals(0, f.store.journal(f.binding).length());
            assertEquals(0, f.inputAttempts.get()); assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
        }
    }

    @Test public void discardFencesARecoveryPreflightThatReturnsAfterItsDraftWasRemoved() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            NativeDictationStore.Recording saved = f.savedRecording(false, false); f.holdRecordingPreflight = true;
            AsyncCommand retrying = f.beginCommand("retryRecordingRecognition", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", saved.revision));
            NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
            f.onOwner(() -> {}); assertTrue(f.runtime.snapshot().getJSONObject("recordingRecovery").getBoolean("canDiscard"));
            assertNull(f.command("discardRecording", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", saved.revision)));
            preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
            assertEquals("recording_changed", retrying.await()); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
            assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void discardCancelsQueuedRetryResultsAndPreservesTheDraftWhenItsMarkerCannotBeWritten() throws Exception {
        for (boolean failMarker : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
                NativeDictationStore.Recording saved = f.savedRecording(false, false);
                assertNull(f.command("retryRecordingRecognition", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", saved.revision)));
                RecognitionJob retry = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(retry);
                retry.ready(); awaitCommit(f, retry); f.flush();
                Method directoryMethod = NativeDictationStore.class.getDeclaredMethod("directory", String.class, String.class); directoryMethod.setAccessible(true);
                File directory = (File) directoryMethod.invoke(f.dictations, f.binding, saved.id);
                int mode = Os.stat(directory.getPath()).st_mode & 0777;
                try {
                    if (failMarker) Os.chmod(directory.getPath(), 0500);
                    AsyncCommand discarding;
                    try (WorkerBlock blocked = new WorkerBlock(f)) {
                        retry.complete("Queued stale result");
                        JSONObject current = f.runtime.snapshot().getJSONObject("recordingRecovery"); assertTrue(current.getBoolean("canDiscard"));
                        discarding = f.beginCommand("discardRecording", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", current.getLong("revision")));
                        f.onOwner(() -> {}); assertTrue(f.runtime.snapshot().isNull("active"));
                    }
                    String failure = discarding.await(); f.flush(); assertTrue(retry.cancelled); assertEquals(0, f.inputAttempts.get());
                    if (failMarker) {
                        assertEquals("dictation_storage_unavailable", failure);
                        JSONObject restored = f.runtime.snapshot().getJSONObject("recordingRecovery");
                        assertEquals("interrupted", restored.getString("stage")); assertTrue(restored.getBoolean("canRetryRecognition")); assertTrue(restored.getBoolean("canDiscard"));
                        f.onStore(() -> { assertEquals("", f.dictations.get(f.binding, saved.id).text); assertEquals(2400, f.dictations.get(f.binding, saved.id).durableSamples); });
                    } else { assertNull(failure); assertTrue(f.runtime.snapshot().isNull("recordingRecovery")); assertFalse(directory.exists()); }
                } finally { if (directory.exists()) Os.chmod(directory.getPath(), mode); }
            }
        }
    }

    @Test public void recoveredPostDiscardIgnoresLateAdmissionAndDoesNotStopANewerOrdinaryInteraction() throws Exception {
        for (boolean newerInteraction : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                NativeDictationStore.Recording saved = f.savedRecording(true, false);
                assertNull(f.command("sendRecoveredRecording", recoveryArgs(saved)));
                NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
                Object[] newer = { null };
                if (newerInteraction) f.onOwner(() -> {
                    Object previous = field(f.runtime, "active"); f.invoke("finishItem", new Class<?>[] { previous.getClass() }, previous);
                    Constructor<?> ctor = previous.getClass().getDeclaredConstructor(String.class, String.class); ctor.setAccessible(true);
                    newer[0] = ctor.newInstance(UUID.randomUUID().toString(), "New target");
                    set(f.runtime, "active", newer[0]); set(f.runtime, "phase", "validating"); f.invoke("publish", new Class<?>[0]);
                });
                JSONObject current = f.runtime.snapshot().getJSONObject("recordingRecovery"); assertTrue(current.getBoolean("canDiscard"));
                assertNull(f.command("discardRecording", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", current.getLong("revision"))));
                post.done(200, f.receipt("queued"), null); f.flush();
                assertEquals(0, f.store.journal(f.binding).length()); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                assertSame(newer[0], field(f.runtime, "active")); assertEquals(1, f.inputAttempts.get()); assertTrue(f.submissions.isEmpty());
            }
        }
    }

    @Test public void successfulRetryHasNoFailureReasonAndLiveSendKeepsItsStopUntilTheSlotIsReleased() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeVoiceAudioTest.grant(f.context, "android.permission.RECORD_AUDIO");
            NativeDictationStore.Recording saved = f.savedRecording(false, false);
            assertNull(f.command("retryRecordingRecognition", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", saved.revision)));
            RecognitionJob retry = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(retry);
            retry.ready(); awaitCommit(f, retry); retry.complete("Recognized saved text"); f.flush();
            JSONObject ready = f.runtime.snapshot().getJSONObject("recordingRecovery");
            assertEquals("ready", ready.getString("stage")); assertTrue(ready.isNull("reason"));
        }
        for (boolean held : new boolean[] { false, true }) for (String stop : new String[] { "app", "stop", "headset_stop" }) {
            try (Fixture f = new Fixture(false, false)) {
                String capture = f.recognizing(false); Object active = field(f.runtime, "active");
                f.onOwner(() -> { set(f.runtime, "phase", "listening"); f.invoke("publish", new Class<?>[0]); });
                String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                if (held) assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", id, "enabled", true)));
                assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canSend"));
                f.onOwner(() -> assertTrue(((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000))));
                assertNull(f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
                assertNull("Repeated Send is idempotent", f.command("sendRecording", NativeVoiceJson.object("recordingId", id)));
                assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canSend"));
                f.runtime.captureEnded(capture); f.synthetic.ready(); awaitCommit(f, f.synthetic); f.synthetic.complete("Live dictated input"); f.flush();
                NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post);
                assertEquals(1, f.inputAttempts.get());
                JSONObject live = f.runtime.snapshot(); assertEquals("submitting", live.getString("phase"));
                assertTrue(live.isNull("recordingRecovery")); assertTrue(live.getJSONObject("actions").getBoolean("canStop"));
                if (stop.equals("app")) assertNull(f.command("stopCurrentInteraction", NativeVoiceJson.object("interactionId", live.getJSONObject("active").getString("id"))));
                else { f.runtime.notificationAction(stop); f.flush(); }
                post.done(0, null, "network_unavailable"); f.flush();
                JSONObject stopped = f.runtime.snapshot();
                assertTrue(stopped.isNull("active")); assertFalse(stopped.getJSONObject("actions").getBoolean("canStop"));
                assertEquals("Cancelling a live send never resubmits it", 1, f.inputAttempts.get());
                JSONArray journal = f.store.journal(f.binding); assertEquals(1, journal.length());
                JSONObject admission = journal.getJSONObject(0);
                assertTrue(admission.getBoolean("cancelled"));
                assertEquals("Live dictated input", admission.getJSONObject("request").getString("text"));
                if (held) {
                    assertEquals(id, stopped.getJSONObject("recordingRecovery").getString("recordingId"));
                    assertEquals(0, stopped.getJSONArray("recovery").length());
                } else {
                    assertTrue(stopped.isNull("recordingRecovery"));
                    JSONArray recovery = stopped.getJSONArray("recovery"); assertEquals(1, recovery.length());
                    assertEquals(admission.getString("mutationId"), recovery.getJSONObject(0).getString("mutationId"));
                    assertEquals(f.target, recovery.getJSONObject(0).getString("threadId"));
                    assertEquals("uncertain", recovery.getJSONObject(0).getString("status"));
                    assertTrue(recovery.getJSONObject(0).getBoolean("cancelled"));
                }
            }
        }
    }

    @Test public void incompleteRecoveryUsesExplicitSendWithoutAnAdditionalAcknowledgement() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeDictationStore.Recording saved = f.savedRecording(true, true);
            assertEquals("recording_revision_conflict", f.command("sendRecoveredRecording", NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", saved.revision + 1)));
            assertTrue(f.runtime.snapshot().isNull("active")); assertFalse((boolean) field(f.runtime, "dictationOperationPending"));
            assertEquals(0, f.inputAttempts.get()); assertEquals(saved.revision, f.runtime.snapshot().getJSONObject("recordingRecovery").getLong("revision"));
            assertNull(f.command("sendRecoveredRecording", recoveryArgs(saved)));
            assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS)); assertEquals(1, f.inputAttempts.get());
        }
    }

    @Test public void explicitTranscriptReadPreservesRecoveryAndRejectsStaleIdentityOrRevision() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeDictationStore.Recording saved = f.savedRecording(true, true);
            AsyncCommand read = f.beginCommand("readRecognizedRecordingText", recoveryArgs(saved));
            assertNull(read.await());
            assertEquals(saved.text, read.value.getString("text"));
            assertEquals(saved.threadId, read.value.getString("threadId"));
            assertEquals(saved.id, read.value.getString("recordingId"));
            assertEquals(saved.revision, read.value.getLong("revision"));
            assertEquals(saved.revision, f.runtime.snapshot().getJSONObject("recordingRecovery").getLong("revision"));
            assertEquals(0, f.inputAttempts.get());
            assertEquals("recording_revision_conflict", f.command("readRecognizedRecordingText",
                NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", saved.revision + 1)));
            assertEquals("recording_changed", f.command("readRecognizedRecordingText",
                NativeVoiceJson.object("recordingId", UUID.randomUUID().toString(), "expectedRecoveryRevision", saved.revision)));
            AsyncCommand stale;
            try (WorkerBlock blocked = new WorkerBlock(f)) {
                stale = f.beginCommand("readRecognizedRecordingText", recoveryArgs(saved));
                f.onOwner(() -> {});
                f.onOwner(() -> f.invoke("disconnect", new Class<?>[] { boolean.class }, false));
            }
            assertEquals("recording_changed", stale.await());
            assertNull(stale.value);
            assertEquals(saved.text, f.dictations.transcript(f.binding, saved.id));
        }
    }

    @Test public void storageRestoreFailureHasAnExplicitRetryAndDoesNotHideOrdinaryRecovery() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.onOwner(() -> { set(f.runtime, "active", null); set(f.runtime, "phase", "idle"); set(f.runtime, "dictationStorageError", true); f.invoke("publish", new Class<?>[0]); });
            JSONObject state = f.runtime.snapshot();
            assertEquals("error", state.getString("phase")); assertEquals("storageUnavailable", state.getString("readiness"));
            assertTrue(state.isNull("recordingRecovery")); assertEquals(1, state.getJSONArray("recovery").length());
            f.onOwner(() -> f.invoke("recoverOutstanding", new Class<?>[0])); f.flush();
            assertTrue(f.receiptReads.get() > 0);
            assertNull(f.command("setConnection", NativeVoiceJson.object("profileId", f.profile, "serverOrigin", f.origin, "identity", Fixture.IDENTITY, "reconnect", true)));
            assertFalse((boolean) field(f.runtime, "dictationStorageError"));
            assertNotEquals("storageUnavailable", f.runtime.snapshot().getString("readiness"));
            assertNotEquals("recordingRecovery", f.runtime.snapshot().getString("phase"));
        }
    }

    @Test public void storageRestoreFailureRejectsBridgeSendAndRetryWhileKeepingSafeRecoveryActions() throws Exception {
        for (boolean complete : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                NativeDictationStore.Recording saved = f.savedRecording(complete, true);
                f.onOwner(() -> { set(f.runtime, "dictationStorageError", true); f.invoke("publish", new Class<?>[0]); });
                JSONObject state = f.runtime.snapshot().getJSONObject("recordingRecovery");
                assertFalse(state.getBoolean("canSend")); assertFalse(state.getBoolean("canRetryRecognition")); assertTrue(state.getBoolean("canDiscard"));
                JSONObject args = complete ? recoveryArgs(saved) : NativeVoiceJson.object("recordingId", saved.id, "expectedRecoveryRevision", saved.revision);
                assertEquals("dictation_storage_unavailable", f.command(complete ? "sendRecoveredRecording" : "retryRecordingRecognition", args));
                assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.inputAttempts.get());
                assertEquals(0, f.speech.transcriptions.size());
            }
        }
    }

    @Test public void receiptRefreshCannotStealTheFirstSendWhileDurableHandoffIsPending() throws Exception {
        assertOneSendDuringHandoff(null);
    }

    @Test public void modeSwitchLetsHeldSendFinishDuringDurableHandoff() throws Exception {
        for (String mode : List.of("off", "realtime")) assertOneSendDuringHandoff(mode);
    }

    private static void assertOneSendDuringHandoff(String mode) throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            NativeDictationStore.Recording saved = f.savedRecording(true, false);
            AtomicReference<WorkerBlock> blocked = new AtomicReference<>();
            f.onOwner(() -> {
                Constructor<?> constructor = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active").getDeclaredConstructor(String.class, String.class);
                constructor.setAccessible(true); Object active = constructor.newInstance(f.target, "Target");
                set(active, "recordingId", saved.id); set(active, "recordingBinding", f.binding); set(active, "record", saved);
                set(active, "adopted", true); set(active, "recoverySend", true); set(active, "mutationId", f.mutation);
                set(f.runtime, "active", active); set(f.runtime, "phase", "submitting"); f.invoke("publish", new Class<?>[0]);
                f.invoke("prepareAdmission", new Class<?>[] { active.getClass(), String.class, String.class, String.class, JSONObject.class },
                    active, f.target, saved.text, f.request.getJSONObject("origin").getString("clientId"), NativeVoiceJson.object("mode", "queue"));
                blocked.set(new WorkerBlock(f));
            });
            try (WorkerBlock held = blocked.get()) {
                f.onOwner(() -> {});
                assertNotNull(f.store.entry(f.binding, f.mutation));
                f.onOwner(() -> f.invoke("recoverOutstanding", new Class<?>[0]));
                assertEquals(0, f.receiptReads.get()); assertEquals(0, f.inputAttempts.get());
                assertFalse(f.runtime.snapshot().isNull("active"));
                if (mode != null) {
                    // Wait only for the owner, keeping the writer blocked inside the handoff.
                    assertNull(f.beginCommand("updateSettings", NativeVoiceJson.object("expectedRevision",
                        f.runtime.snapshot().getLong("settingsRevision"), "patch", NativeVoiceJson.object("audioMode", mode))).await());
                    assertTrue(f.runtime.snapshot().isNull("active"));
                    assertEquals(0, f.inputAttempts.get());
                }
            }
            f.flush();
            NativeVoiceHttp.Result input = f.inputs.poll(10, TimeUnit.SECONDS);
            assertNotNull(input); assertEquals(1, f.inputAttempts.get());
            assertEquals(f.mutation, f.lastRequest.get().getString("mutationId"));
            input.done(200, f.receipt("queued"), null);
            f.flushEvents();
            assertEquals(1, f.inputAttempts.get());
            assertEquals(0, f.errors("input_outcome_uncertain"));
        }
    }

    @Test public void ordinaryRecordingSpoolIsRemovedAsSoonAsItsRequestBelongsToTheInputJournal() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            String capture = f.recognizing(false);
            String id = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
            f.result(capture, true, "Ordinary journal owned input");
            NativeVoiceHttp.Result post = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(post); f.flush();
            assertEquals(1, f.store.journal(f.binding).length());
            f.onStore(() -> {
                Method directory = NativeDictationStore.class.getDeclaredMethod("directory", String.class, String.class); directory.setAccessible(true);
                assertFalse(((File) directory.invoke(f.dictations, f.binding, id)).exists());
            });
            post.done(0, null, "network_unavailable"); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(1, f.store.journal(f.binding).length());
        }
    }

    private static JSONObject recoveryArgs(NativeDictationStore.Recording record) {
        return NativeVoiceJson.object("recordingId", record.id, "expectedRecoveryRevision", record.revision);
    }
    private static final class AsyncCommand implements NativeVoiceRuntime.Reply {
        final CountDownLatch done = new CountDownLatch(1); volatile String error; volatile JSONObject value;
        public void done(JSONObject state) { value = state; done.countDown(); }
        public void failed(String code, String message) { error = code; done.countDown(); }
        String await() throws Exception { assertTrue(done.await(10, TimeUnit.SECONDS)); return error; }
    }
    private static final class StorageFaults extends NativeDictationStore.Disk {
        final NativeDictationStore.Disk delegate;
        final AtomicInteger failures = new AtomicInteger();
        volatile String phase, name;
        volatile boolean failPcm;
        StorageFaults(NativeDictationStore.Disk delegate) { this.delegate = delegate; }
        void arm(String phase, String name) { this.phase = phase; this.name = name; }
        @Override void fault(String phase, File file) throws java.io.IOException {
            if (failPcm && phase.equals("before_write") && file.getName().startsWith("pcm-")) {
                failures.incrementAndGet(); throw new java.io.IOException("injected_pcm_write_failure");
            }
            if (phase.equals(this.phase) && file.getName().equals(name)) {
                this.phase = null; failures.incrementAndGet(); throw new java.io.IOException("injected_startup_storage_failure");
            }
        }
        @Override void syncDirectory(File directory) throws Exception { delegate.syncDirectory(directory); }
    }
    private static final class WorkerBlock implements AutoCloseable {
        final CountDownLatch release = new CountDownLatch(1);
        WorkerBlock(Fixture f) throws Exception { this(f, true); }
        WorkerBlock(Fixture f, boolean awaitEntry) throws Exception {
            CountDownLatch entered = new CountDownLatch(1);
            f.dictations.executor().execute(() -> {
                entered.countDown();
                try { release.await(10, TimeUnit.SECONDS); } catch (InterruptedException error) { Thread.currentThread().interrupt(); }
            });
            if (awaitEntry) assertTrue(entered.await(10, TimeUnit.SECONDS));
        }
        public void close() { release.countDown(); }
    }

    @Test public void replayRequiresAStartedReadySessionAndValidatesArgumentsFirst() throws Exception {
        for (String gate : new String[] { "off", "service", "credential", "binding" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                if (gate.equals("off")) f.settings(NativeVoiceJson.object("audioMode", "off"));
                f.onOwner(() -> {
                    if (gate.equals("service")) set(f.runtime, "sessionStarted", false);
                    if (gate.equals("credential")) set(f.runtime, "speechCredential", null);
                    if (gate.equals("binding")) set(f.runtime, "binding", null);
                });
                assertEquals(gate, "invalid_turnId", f.command("speakReply", NativeVoiceJson.object("variant", "phases", "threadId", f.target, "assistantResult", new JSONObject())));
                assertEquals(gate, "voice_not_ready", f.speakReply(f.target, "turn-1", "Reply text"));
                assertTrue(gate, f.runtime.snapshot().isNull("active")); assertEquals(gate, 0, f.queued());
                assertTrue(gate, f.speech.speechRequests.isEmpty());
            }
        }
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            JSONObject extra = NativeVoiceJson.object("variant", "phases", "threadId", f.target, "turnId", "turn-1", "title", "Title", "assistantResult", new JSONObject());
            assertEquals("unknown_field", f.command("speakReply", extra));
            for (Object title : new Object[] { 42, "", "T".repeat(513) })
                assertEquals(String.valueOf(title), "invalid_threadTitle", f.command("speakReply", NativeVoiceJson.object("variant", "phases", "threadId", f.target,
                    "turnId", "turn-1", "threadTitle", title, "assistantResult", NativeVoiceJson.object("final", NativeVoiceJson.object("text", "Reply")))));
            assertEquals("invalid_assistantResult", f.command("speakReply", NativeVoiceJson.object("variant", "phases", "threadId", f.target, "turnId", "turn-1")));
            assertEquals("unknown_field", f.command("speakReply", NativeVoiceJson.object("variant", "phases", "threadId", f.target, "turnId", "turn-1",
                "assistantResult", NativeVoiceJson.object("summary", NativeVoiceJson.object("text", "Reply")))));
            assertEquals("voice_reply_empty", f.speakReply(f.target, "turn-1", "---"));
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
        }
    }

    @Test public void recordDuringPlaybackUsesSpokenSourceBeforeQueuedWorkRegardlessOfDefaultsOrAutoListen() throws Exception {
        for (boolean replay : new boolean[] { false, true }) for (boolean autoListen : new boolean[] { false, true }) for (boolean pinned : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speakThenListen");
                f.settings(NativeVoiceJson.object("autoListen", autoListen, "pinDefaultVoiceThread", pinned));
                String spokenThread = UUID.randomUUID().toString(), foregroundThread = UUID.randomUUID().toString(), pendingThread = UUID.randomUUID().toString();
                f.foreground(foregroundThread);
                assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", pendingThread, "threadTitle", "Next selection")));
                assertEquals("accepted", f.clientCommand(f.clientSwitch(UUID.randomUUID().toString(), true)).getString("status"));
                if (replay) f.replay(false, spokenThread, "historical-turn", "Spoken answer");
                else f.receiveFollowupNotice(spokenThread, UUID.randomUUID().toString());
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                if (pinned) f.onOwner(() -> { set(f.runtime, "phase", "speaking"); f.invoke("publish", new Class<?>[0]); });
                f.replay(false, f.target, "queued-first", "Queued first");
                f.replay(false, f.target, "queued-second", "Queued second");
                JSONObject before = f.runtime.snapshot(); String oldId = before.getJSONObject("active").getString("id");
                assertTrue(before.getJSONObject("actions").getBoolean("canRecordDuringPlayback"));
                assertFalse(f.stagedClientActions().isEmpty());
                f.flushEvents(); BlockingQueue<JSONObject> snapshots = new LinkedBlockingQueue<>();
                NativeVoiceRuntime.Observer observer = (name, value) -> { if (name.equals("stateChanged")) snapshots.add(value); };
                f.runtime.observe(observer);
                assertNull(f.command("recordDuringPlayback", NativeVoiceJson.object("interactionId", oldId)));
                f.flushEvents(); f.runtime.unobserve(observer);
                for (JSONObject snapshot : snapshots) assertFalse("The replacement must never publish an idle drain opportunity", snapshot.isNull("active"));
                assertTrue(spoken.cancelled); assertTrue(f.stagedClientActions().isEmpty());
                JSONObject current = f.runtime.snapshot(), active = current.getJSONObject("active");
                assertNotEquals(oldId, active.getString("id")); assertEquals("manual", active.getString("eventKind"));
                assertFalse(active.getBoolean("automatic")); assertEquals(spokenThread, active.getString("recognitionThreadId"));
                assertEquals(foregroundThread, current.getJSONObject("foreground").getString("threadId"));
                assertEquals(f.target, current.getJSONObject("settings").getString("voiceThreadId")); assertTrue(current.isNull("nextRecordingTarget"));
                assertEquals(2, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
                // Neither old playback callback can finish the replacement interaction or open its microphone.
                f.runtime.drained(spoken.id); spoken.listener.failed(spoken.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.HTTP, "speech_http_error", 500)); f.flush();
                assertTrue(f.speech.transcriptions.isEmpty());
                JSONObject context = Fixture.inputContext(spokenThread); NativeVoiceJson.put(context, "runState", "running");
                f.takeClientTarget(spokenThread).done(200, context, null); f.flush();
                f.settings(NativeVoiceJson.object("autoListen", !autoListen));
                f.takeClientTarget(spokenThread).done(200, context, null); f.flush();
                assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                assertEquals(spokenThread, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                assertEquals(2, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
                assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canRecordDuringPlayback"));
                assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first); assertEquals("Queued first", first.text);
                assertNull(f.command("skipCurrentPlayback", new JSONObject()));
                SpeechJob second = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(second); assertEquals("Queued second", second.text);
                assertEquals(0, f.queued()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void unavailableRecordReadinessPreservesPlaybackAndPendingSelection() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            String pending = UUID.randomUUID().toString();
            assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", pending)));
            f.replay(false, f.target, "historical-turn", "Answer");
            SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
            String interaction = f.runtime.snapshot().getJSONObject("active").getString("id");
            f.onOwner(f.runtime::clientDisconnected);
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canRecordDuringPlayback"));
            assertEquals("voice_not_ready", f.command("recordDuringPlayback", new JSONObject()));
            assertFalse(spoken.cancelled); assertEquals(interaction, f.runtime.snapshot().getJSONObject("active").getString("id"));
            assertEquals(pending, f.runtime.snapshot().getJSONObject("nextRecordingTarget").getString("threadId"));
            assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
        }
    }

    @Test public void playbackCommandsRequireTheExactCurrentInteraction() throws Exception {
        for (String action : new String[] { "recordDuringPlayback", "skipCurrentPlayback", "stopPlayback" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.replay(false, f.target, "first", "First");
                SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
                String oldId = f.runtime.snapshot().getJSONObject("active").getString("id");
                f.replay(false, f.target, "second", "Second");
                assertEquals("invalid_interactionId", f.beginCommand(action, new JSONObject()).await());
                assertEquals("unknown_field", f.command(action, NativeVoiceJson.object("interactionId", oldId, "threadId", f.target)));
                f.runtime.drained(first.id); f.flush();
                SpeechJob second = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(second);
                String currentId = f.runtime.snapshot().getJSONObject("active").getString("id");
                assertEquals("voice_interaction_changed", f.command(action, NativeVoiceJson.object("interactionId", oldId)));
                assertFalse(second.cancelled); assertEquals(currentId, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void nextSkipsSpeechAndItsWholeFollowupForReplayOrNotificationOnEveryControlSurface() throws Exception {
        for (boolean replay : new boolean[] { false, true }) for (String surface : new String[] { "app", "skip", "headset_skip" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true)); f.policy(true, false, "speakThenListen");
                if (replay) f.replay(false, f.target, "historical-turn", "First answer"); else f.receiveFollowupNotice(f.target, f.target);
                SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
                String oldId = f.runtime.snapshot().getJSONObject("active").getString("id");
                f.replay(false, f.target, "next-turn", "Next answer");
                if (surface.equals("app")) assertNull(f.command("skipCurrentPlayback", new JSONObject()));
                else { f.runtime.notificationAction(surface); f.flush(); }
                assertTrue(first.cancelled);
                SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(surface, next); assertEquals("Next answer", next.text);
                assertNotEquals(oldId, f.runtime.snapshot().getJSONObject("active").getString("id"));
                f.runtime.drained(first.id); first.listener.failed(first.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.HTTP, "speech_http_error", 500)); f.flush();
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
                assertEquals(0, f.queued());
            }
        }
    }

    @Test public void nextPreservesDeferredClientSwitchesFromNonterminalAndCompletionNotices() throws Exception {
        for (String nonterminal : new String[] { null, "turn.progress", "turn.partial" }) for (boolean listen : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.foreground(f.target);
                f.settings(NativeVoiceJson.object("autoListen", true)); f.policy(true, false, "speakThenListen");
                String destination = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(destination, listen);
                assertEquals("accepted", f.clientCommand(command).getString("status"));
                if (nonterminal != null) {
                    f.receiveClientTurnNotice(nonterminal);
                    SpeechJob progressSpeech = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(progressSpeech);
                    assertNull(f.command("skipCurrentPlayback", new JSONObject())); assertTrue(progressSpeech.cancelled);
                    assertEquals(java.util.Collections.singleton(command.getString("id")), f.stagedClientActions());
                    assertTrue("A nonterminal notice cannot settle the staged action", f.contexts.isEmpty()); assertTrue(f.openThreads.isEmpty());
                }
                String completion = f.receiveClientTurnNotice("turn.completed");
                SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
                assertFalse("The staged action still suppresses the source thread's automatic listen", (boolean) field(field(f.runtime, "active"), "followUp"));
                assertEquals("accepted", f.settleClientSwitch(command, completion).getString("status"));
                assertTrue("The distinct action waits for reply playback", f.contexts.isEmpty());
                assertNull(f.command("skipCurrentPlayback", new JSONObject())); assertTrue(reply.cancelled);
                f.takeClientTarget(destination).done(200, Fixture.inputContext(destination), null); f.flushEvents();
                JSONObject opened = f.openThreads.poll(10, TimeUnit.SECONDS); assertNotNull(opened); assertEquals(destination, opened.getString("threadId"));
                if (listen) {
                    f.completeClientTarget(destination);
                    assertEquals(destination, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                } else assertTrue(f.runtime.snapshot().isNull("active"));
                assertTrue(f.stagedClientActions().isEmpty()); assertTrue(f.contexts.isEmpty()); assertTrue(f.openThreads.isEmpty());
            }
        }
    }

    @Test public void playbackStopReleasesTheSpokenTargetAndPreservesManualTargetPolicy() throws Exception {
        for (String policy : new String[] { "foreground", "pinned", "explicit", "explicit_pinned", "background_default", "background_chooser" }) {
            for (boolean queued : new boolean[] { false, true }) for (String surface : new String[] { "app", "stop_playback" }) {
                try (Fixture f = new Fixture(false, false)) {
                    f.readyClientVoice("speak");
                    String viewed = UUID.randomUUID().toString(), fallback = UUID.randomUUID().toString(), selected = UUID.randomUUID().toString();
                    boolean pinned = policy.contains("pinned"), explicit = policy.startsWith("explicit"), background = policy.startsWith("background");
                    f.settings(NativeVoiceJson.object("autoListen", true, "pinDefaultVoiceThread", pinned,
                        "voiceThreadId", policy.equals("background_chooser") ? null : fallback, "voiceThreadTitle", "Default thread"));
                    if (!background) f.foreground(viewed);
                    if (explicit) assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", selected, "threadTitle", "Selected thread")));
                    f.replay(false, f.target, "current-turn", "Stopped reply");
                    SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                    if (queued) {
                        f.policy(true, false, "speak");
                        f.replay(false, f.target, "queued-turn", "Queued replay"); f.receiveNotice(f.target, null);
                        assertEquals(2, f.queued());
                    }
                    JSONObject before = f.runtime.snapshot();
                    if (!pinned) assertEquals(f.target, before.getJSONObject("retainedVoiceTarget").getString("threadId"));
                    f.flushEvents(); BlockingQueue<JSONObject> snapshots = new LinkedBlockingQueue<>();
                    NativeVoiceRuntime.Observer observer = (name, value) -> { if (name.equals("stateChanged")) snapshots.add(value); };
                    f.runtime.observe(observer);
                    try {
                        if (surface.equals("app")) assertNull(f.command("stopPlayback", new JSONObject()));
                        else { f.capturedAction(surface, before); f.flush(); }
                        f.flushEvents();
                    } finally { f.runtime.unobserve(observer); }
                    JSONObject after = f.runtime.snapshot();
                    assertTrue(spoken.cancelled); assertTrue(after.isNull("active")); assertEquals("idle", after.getString("phase"));
                    assertEquals(0, f.queued()); assertTrue(after.getJSONObject("actions").getBoolean("canStart"));
                    assertEquals(before.getJSONObject("settings").toString(), after.getJSONObject("settings").toString());
                    assertEquals(before.opt("nextRecordingTarget").toString(), after.opt("nextRecordingTarget").toString());
                    assertTrue(after.getLong("idleTargetRevision") > before.getLong("idleTargetRevision"));
                    if (!background && !pinned && !explicit) assertEquals(viewed, after.getJSONObject("retainedVoiceTarget").getString("threadId"));
                    else assertTrue(after.isNull("retainedVoiceTarget"));
                    String destination = explicit ? selected : pinned || background ? fallback : viewed;
                    if (policy.equals("background_chooser")) destination = null;
                    assertEquals(destination, NativeVoiceJson.nullableString(NativeVoiceRuntimeService.notificationTarget(after), "threadId", 512));
                    for (JSONObject snapshot : snapshots) if (snapshot.isNull("active"))
                        assertEquals("No intermediate idle publication may retain the stopped thread", destination,
                            NativeVoiceJson.nullableString(NativeVoiceRuntimeService.notificationTarget(snapshot), "threadId", 512));
                    f.runtime.drained(spoken.id); spoken.listener.failed(spoken.id,
                        new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.NETWORK, "speech_network_error", 0));
                    f.capturedAction("stop_playback", before); f.flush();
                    assertEquals("voice_interaction_changed", f.command("stopPlayback", NativeVoiceJson.object("interactionId", before.getJSONObject("active").getString("id"))));
                    assertEquals(after.toString(), f.runtime.snapshot().toString());
                    assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
                    if (destination == null) assertEquals("voice_target_required", f.command("startManualListen", new JSONObject()));
                    else {
                        assertNull(f.command("startManualListen", new JSONObject()));
                        assertEquals(destination, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                        assertNotNull(f.takeClientTarget(destination));
                    }
                }
            }
        }
    }

    @Test public void playbackStopClearsMixedPendingSpeechAndDeferredAgentActionsWithoutDisablingVoice() throws Exception {
        for (String surface : new String[] { "app", "stop_playback" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.runtime.nativeVisibility(true);
            assertNull(f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", f.target, "threadTitle", "Source thread")));
            f.settings(NativeVoiceJson.object("autoListen", true, "pinDefaultVoiceThread", false)); f.policy(true, false, "speakThenListen");
            String destination = UUID.randomUUID().toString(); JSONObject command = f.clientSwitch(destination, true);
            assertEquals("accepted", f.clientCommand(command).getString("status"));
            String completion = f.receiveClientTurnNotice("turn.completed");
            SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
            assertEquals("accepted", f.settleClientSwitch(command, completion).getString("status"));
            f.replay(false, f.target, "queued-manual", "Queued manual replay"); f.receiveNotice(f.target, null);
            assertEquals(2, f.queued()); assertFalse(f.stagedClientActions().isEmpty());
            JSONObject before = f.runtime.snapshot(); Object navigation = field(f.runtime, "inputSubmissionContext");
            assertEquals(f.target, before.getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals("Source thread", before.getJSONObject("retainedVoiceTarget").getString("threadTitle"));
            if (surface.equals("app")) assertNull(f.command("stopPlayback", new JSONObject()));
            else { f.capturedAction(surface, before); f.flush(); }
            assertTrue(reply.cancelled); assertTrue(f.runtime.snapshot().isNull("active")); assertEquals("idle", f.runtime.snapshot().getString("phase"));
            assertEquals(0, f.queued()); assertTrue(f.stagedClientActions().isEmpty());
            assertNotSame(navigation, field(f.runtime, "inputSubmissionContext"));
            assertEquals(before.getJSONObject("settings").toString(), f.runtime.snapshot().getJSONObject("settings").toString());
            assertEquals(f.target, f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadId"));
            assertEquals("Source thread", f.runtime.snapshot().getJSONObject("retainedVoiceTarget").getString("threadTitle"));
            assertTrue("Even the same viewed thread receives a fresh retained-target fence", retainedRevision(f.runtime.snapshot()) > retainedRevision(before));
            assertEquals(0, f.runtime.snapshot().getJSONObject("queue").getInt("droppedCount"));
            assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canStart"));
            f.runtime.drained(reply.id); reply.listener.failed(reply.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.NETWORK, "speech_network_error", 0));
            assertEquals("noop", f.settleClientSwitch(command, completion).getString("status")); f.flushEvents();
            assertTrue(f.contexts.isEmpty()); assertTrue(f.openThreads.isEmpty()); assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            assertEquals(0, f.inputAttempts.get());
            f.replay(false, f.target, "new-arrival", "A new reply after Stop");
            SpeechJob fresh = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(fresh); assertEquals("A new reply after Stop", fresh.text);
            JSONObject freshTarget = f.runtime.snapshot().getJSONObject("retainedVoiceTarget");
            f.capturedAction("stop_playback", before); f.flush(); assertFalse(fresh.cancelled);
            assertEquals("voice_interaction_changed", f.command("stopPlayback", NativeVoiceJson.object("interactionId", before.getJSONObject("active").getString("id"))));
            assertEquals("Stale Stop cannot release a later playback destination", freshTarget.toString(), f.runtime.snapshot().getJSONObject("retainedVoiceTarget").toString());
        }
    }

    @Test public void playbackStopFencesAgentHandoffsAtHttpMainAndFinalOwnerCallbacks() throws Exception {
        for (String boundary : new String[] { "http", "main", "final_owner" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.foreground(f.target);
            f.replay(false, f.target, "unrelated-playback", "Current reply");
            SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
            // Listening waits for playback to drain. Navigation-only handoffs can already be
            // in flight while Stop is pressed, and must retain these cancellation fences.
            JSONObject command = f.clientSwitch(UUID.randomUUID().toString(), false);
            assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
            String destination = command.getString("threadId"); NativeVoiceHttp.Result validation = f.takeClientTarget(destination);
            CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
            NativeVoiceRuntime.Observer blocker = (name, value) -> {
                if (!name.equals("openThread")) return;
                entered.countDown();
                try { release.await(10, TimeUnit.SECONDS); }
                catch (InterruptedException error) { Thread.currentThread().interrupt(); }
            };
            MainBlock main = boundary.equals("main") ? new MainBlock() : null;
            if (boundary.equals("final_owner")) f.runtime.observe(blocker);
            try {
                if (!boundary.equals("http")) {
                    validation.done(200, Fixture.inputContext(destination), null); f.flush();
                    if (boundary.equals("final_owner")) assertTrue(entered.await(10, TimeUnit.SECONDS));
                }
                assertNull(f.command("stopPlayback", new JSONObject())); assertTrue(reply.cancelled);
                if (boundary.equals("http")) validation.done(200, Fixture.inputContext(destination), null);
            } finally {
                release.countDown(); if (main != null) main.close(); f.runtime.unobserve(blocker);
            }
            f.flushEvents();
            if (boundary.equals("final_owner")) assertNotNull(f.openThreads.poll(10, TimeUnit.SECONDS));
            assertTrue(f.openThreads.isEmpty()); assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.inputAttempts.get());
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void playbackStopCancelsAgentListeningBeforeItsPlaybackBarrierDrains() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.foreground(f.target);
            f.replay(false, f.target, "unrelated-playback", "Current reply");
            SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
            JSONObject command = f.clientSwitch(UUID.randomUUID().toString(), true);
            assertEquals("accepted", f.clientCommand(command).getString("status")); f.settleClientSwitch(command, null);
            assertEquals(java.util.Collections.singleton(command.getString("id")), f.stagedClientActions());
            assertTrue("Listening cannot validate ahead of the active playback", f.contexts.isEmpty());
            assertNull(f.command("stopPlayback", new JSONObject())); assertTrue(reply.cancelled);
            f.runtime.drained(reply.id); f.flushEvents();
            assertTrue(f.stagedClientActions().isEmpty()); assertTrue(f.openThreads.isEmpty());
            assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.inputAttempts.get());
        }
    }

    @Test public void headsetPlayFallsBackToNextWhenRecordIsUnavailable() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true));
            f.replay(false, f.target, "first-turn", "First answer");
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            f.replay(false, f.target, "next-turn", "Next answer");
            f.onOwner(f.runtime::clientDisconnected);
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canRecordDuringPlayback"));
            f.runtime.notificationAction("headset"); f.flush(); assertTrue(first.cancelled);
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next); assertEquals("Next answer", next.text);
            assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
            assertEquals("The fallback is an ordinary interruption, not an error", 0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void delayedSpeechNextDiscardsItsOwnUnsentFollowupAcrossAllStartAndCaptureBoundaries() throws Exception {
        for (boolean held : new boolean[] { false, true }) for (String boundary : new String[] { "validation", "cue", "preflight", "creation", "listening", "recognizing" }) {
            for (String surface : new String[] { "app", "skip", "headset_skip" }) try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("autoListen", true, "recognitionCues", true, "keepListeningByDefault", held));
                f.policy(true, false, "speakThenListen"); f.holdRecordingPreflight = true;
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                String pendingTarget = UUID.randomUUID().toString();
                assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", pendingTarget)));
                if (held) f.replay(false, f.target, "historical-turn", "First answer"); else f.receiveFollowupNotice(f.target, f.target);
                SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
                JSONObject speaking = f.runtime.snapshot(); String interactionId = speaking.getJSONObject("active").getString("id");
                long generation = speaking.getLong("connectionGeneration");
                assertTrue(speaking.getJSONObject("active").isNull("recording"));
                f.replay(false, f.target, "next-turn", "Next answer");
                f.runtime.drained(first.id); f.flush();
                JSONObject current = Fixture.inputContext(f.target);
                NativeVoiceJson.put(current, "automaticListenEligible", true); NativeVoiceJson.put(current, "activityToken", "historical-notice-epoch");
                NativeVoiceJson.put(current, "sourceTurnId", "notice-turn");
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                Cue cue = null; NativeSpeechCatalog.PreflightResult preflight = null; WorkerBlock writing = null;
                String recordingId = null;
                try {
                    if (!boundary.equals("validation")) {
                        validation.done(200, current, null); f.flush(); cue = f.cue(NativeVoiceCue.Kind.START);
                        if (!boundary.equals("cue")) {
                            f.runtime.drained(cue.id); f.flush(); f.takeClientTarget(f.target).done(200, current, null); f.flush();
                            preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                            recordingId = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                            if (boundary.equals("creation")) {
                                writing = new WorkerBlock(f); preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.onOwner(() -> {});
                                assertNotNull(field(field(f.runtime, "active"), "recordingStart"));
                            } else if (!boundary.equals("preflight")) {
                                preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.flush();
                                f.synthetic = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(f.synthetic);
                                f.runtime.captureStarted(f.synthetic.captureId); f.flush();
                                assertEquals(held, f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getBoolean("keepListening"));
                                if (boundary.equals("recognizing")) f.onOwner(() -> {
                                    Object item = field(f.runtime, "active");
                                    assertTrue(((NativeVoiceRecording) field(item, "recording")).accept(captureFrame(1000)));
                                    f.invoke("finishCapture", new Class<?>[] { item.getClass(), NativeVoiceRecording.FinishReason.class }, item, NativeVoiceRecording.FinishReason.AUTOMATIC);
                                });
                            }
                        }
                    }
                    assertFalse("The UI does not offer new Next actions during capture", f.runtime.snapshot().getJSONObject("actions").getBoolean("canSkip"));
                    f.runtime.notificationAction("skip", generation + 1, interactionId, null, speaking.getLong("idleTargetRevision"), retainedRevision(speaking)); f.onOwner(() -> {});
                    assertEquals("A new recording does not weaken the connection fence", interactionId, f.runtime.snapshot().getJSONObject("active").getString("id"));
                    if (boundary.equals("listening")) {
                        f.runtime.notificationAction("stop", generation, interactionId, null, speaking.getLong("idleTargetRevision"), retainedRevision(speaking)); f.onOwner(() -> {});
                        assertEquals("Recording-specific notification controls retain their recording-ID fence", interactionId, f.runtime.snapshot().getJSONObject("active").getString("id"));
                    }
                    if (surface.equals("app")) assertNull(f.beginCommand("skipCurrentPlayback", NativeVoiceJson.object("interactionId", interactionId)).await());
                    else {
                        // This exact control was captured during speech, before any recording ID existed.
                        f.runtime.notificationAction(surface, generation, interactionId, null, speaking.getLong("idleTargetRevision"), retainedRevision(speaking)); f.onOwner(() -> {});
                    }
                } finally { if (writing != null) writing.close(); }
                f.flush(); SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(boundary + "/" + held + "/" + surface, next);
                assertEquals("Next answer", next.text); String successor = f.runtime.snapshot().getJSONObject("active").getString("id");
                assertNotEquals(interactionId, successor); assertEquals(pendingTarget, f.runtime.snapshot().getJSONObject("nextRecordingTarget").getString("threadId"));
                validation.done(200, current, null); if (cue != null) f.runtime.drained(cue.id);
                if (preflight != null) preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
                if (f.synthetic != null) { f.runtime.captureEnded(f.synthetic.captureId); f.synthetic.complete("Late reply"); }
                f.runtime.drained(first.id); f.runtime.notificationAction(surface.equals("app") ? "skip" : surface, generation, interactionId, null,
                    speaking.getLong("idleTargetRevision"), retainedRevision(speaking)); f.flush();
                assertEquals(successor, f.runtime.snapshot().getJSONObject("active").getString("id")); assertFalse(next.cancelled);
                assertEquals("voice_interaction_changed", f.command("skipCurrentPlayback", NativeVoiceJson.object("interactionId", interactionId)));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                if (recordingId != null) f.onStore(() -> assertNull("Next discards the unsent held recording", f.dictations.recover(f.binding)));
            }
        }
    }

    @Test public void delayedPlaybackStopDiscardsUnsentFollowupsAndClearsPendingSpeechAcrossAllBoundaries() throws Exception {
        for (boolean held : new boolean[] { false, true }) for (String boundary : new String[] { "validation", "cue", "preflight", "creation", "listening", "recognizing" }) {
            for (String surface : new String[] { "app", "stop_playback" }) try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("autoListen", true, "recognitionCues", true, "keepListeningByDefault", held, "pinDefaultVoiceThread", false));
                f.foreground(UUID.randomUUID().toString());
                f.policy(true, false, "speakThenListen"); f.holdRecordingPreflight = true;
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                String pendingTarget = UUID.randomUUID().toString();
                assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", pendingTarget)));
                if (held) f.replay(false, f.target, "historical-turn", "First answer"); else f.receiveFollowupNotice(f.target, f.target);
                SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
                JSONObject speaking = f.runtime.snapshot(); String interactionId = speaking.getJSONObject("active").getString("id");
                long generation = speaking.getLong("connectionGeneration");
                assertTrue(speaking.getJSONObject("active").isNull("recording"));
                f.replay(false, f.target, "next-turn", "Next answer"); f.receiveNotice(f.target, null);
                assertEquals(2, f.queued());
                f.runtime.drained(first.id); f.flush();
                JSONObject current = Fixture.inputContext(f.target);
                NativeVoiceJson.put(current, "automaticListenEligible", true); NativeVoiceJson.put(current, "activityToken", "historical-notice-epoch");
                NativeVoiceJson.put(current, "sourceTurnId", "notice-turn");
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                Cue cue = null; NativeSpeechCatalog.PreflightResult preflight = null; WorkerBlock writing = null;
                String recordingId = null;
                try {
                    if (!boundary.equals("validation")) {
                        validation.done(200, current, null); f.flush(); cue = f.cue(NativeVoiceCue.Kind.START);
                        if (!boundary.equals("cue")) {
                            f.runtime.drained(cue.id); f.flush(); f.takeClientTarget(f.target).done(200, current, null); f.flush();
                            preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                            recordingId = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                            if (boundary.equals("creation")) {
                                writing = new WorkerBlock(f); preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.onOwner(() -> {});
                                assertNotNull(field(field(f.runtime, "active"), "recordingStart"));
                            } else if (!boundary.equals("preflight")) {
                                preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.flush();
                                f.synthetic = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(f.synthetic);
                                f.runtime.captureStarted(f.synthetic.captureId); f.flush();
                                assertEquals(held, f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getBoolean("keepListening"));
                                if (boundary.equals("recognizing")) f.onOwner(() -> {
                                    Object item = field(f.runtime, "active");
                                    assertTrue(((NativeVoiceRecording) field(item, "recording")).accept(captureFrame(1000)));
                                    f.invoke("finishCapture", new Class<?>[] { item.getClass(), NativeVoiceRecording.FinishReason.class }, item, NativeVoiceRecording.FinishReason.AUTOMATIC);
                                });
                            }
                        }
                    }
                    assertFalse("The UI does not offer new Next actions during capture", f.runtime.snapshot().getJSONObject("actions").getBoolean("canSkip"));
                    f.runtime.notificationAction("stop_playback", generation + 1, interactionId, null, speaking.getLong("idleTargetRevision"), retainedRevision(speaking)); f.onOwner(() -> {});
                    assertEquals("A new recording does not weaken the connection fence", interactionId, f.runtime.snapshot().getJSONObject("active").getString("id"));
                    if (boundary.equals("listening")) {
                        f.runtime.notificationAction("stop", generation, interactionId, null, speaking.getLong("idleTargetRevision"), retainedRevision(speaking)); f.onOwner(() -> {});
                        assertEquals("Recording-specific notification controls retain their recording-ID fence", interactionId, f.runtime.snapshot().getJSONObject("active").getString("id"));
                    }
                    if (surface.equals("app")) assertNull(f.beginCommand("stopPlayback", NativeVoiceJson.object("interactionId", interactionId)).await());
                    else {
                        // This exact control was captured during speech, before any recording ID existed.
                        f.runtime.notificationAction(surface, generation, interactionId, null, speaking.getLong("idleTargetRevision"), retainedRevision(speaking)); f.onOwner(() -> {});
                    }
                } finally { if (writing != null) writing.close(); }
                f.flush();
                assertTrue(boundary + "/" + held + "/" + surface, f.runtime.snapshot().isNull("active"));
                assertEquals("idle", f.runtime.snapshot().getString("phase")); assertEquals(0, f.queued());
                assertEquals(0, f.runtime.snapshot().getJSONObject("queue").getInt("droppedCount"));
                assertEquals(pendingTarget, f.runtime.snapshot().getJSONObject("nextRecordingTarget").getString("threadId"));
                assertTrue("Stop releases retention even while preserving an explicit next choice", f.runtime.snapshot().isNull("retainedVoiceTarget"));
                validation.done(200, current, null); if (cue != null) f.runtime.drained(cue.id);
                if (preflight != null) preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
                if (f.synthetic != null) { f.runtime.captureEnded(f.synthetic.captureId); f.synthetic.complete("Late reply"); }
                f.runtime.drained(first.id); f.flush();
                assertTrue("Late recording-start settlement cannot restore the stopped destination", f.runtime.snapshot().isNull("retainedVoiceTarget"));
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.speech.speechRequests.isEmpty());
                assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                assertEquals(0, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("recordingRecovery"));
                if (recordingId != null) f.onStore(() -> assertNull("Stop discards the unsent held recording", f.dictations.recover(f.binding)));
            }
        }
    }

    @Test public void freshPlaybackNotificationControlsLeaveFollowupCaptureAndItsJournalUnchanged() throws Exception {
        for (boolean held : new boolean[] { false, true }) for (boolean recognizing : new boolean[] { false, true }) {
            for (String action : new String[] { "skip", "headset_skip", "stop_playback" }) try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("autoListen", true, "keepListeningByDefault", held));
                f.replay(false, f.target, "historical-turn", "First answer");
                SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
                f.replay(false, f.target, "next-turn", "Next answer");
                f.runtime.drained(first.id); f.flush();
                JSONObject current = Fixture.inputContext(f.target);
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                f.synthetic = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(f.synthetic);
                f.runtime.captureStarted(f.synthetic.captureId); f.flush();
                Object item = field(f.runtime, "active");
                NativeVoiceRecording recording = (NativeVoiceRecording) field(item, "recording");
                f.onOwner(() -> {
                    assertTrue(recording.accept(captureFrame(1000)));
                    if (recognizing) f.invoke("finishCapture", new Class<?>[] { item.getClass(), NativeVoiceRecording.FinishReason.class },
                        item, NativeVoiceRecording.FinishReason.AUTOMATIC);
                });
                f.flush();
                JSONObject before = f.runtime.snapshot(); JSONObject beforeActive = before.getJSONObject("active");
                String interactionId = beforeActive.getString("id"), recordingId = beforeActive.getJSONObject("recording").getString("id");
                assertEquals(recognizing ? "recognizing" : "listening", before.getString("phase"));
                assertEquals(held, beforeActive.getJSONObject("recording").getBoolean("keepListening"));
                Object captureOwner = field(f.runtime, "captureOwner");
                String captureId = (String) field(item, "captureId"), admissionJournal = f.store.journal(f.binding).toString();
                AtomicReference<NativeDictationStore.Recording> saved = new AtomicReference<>();
                f.onStore(() -> {
                    NativeDictationStore.Recording record = f.dictations.get(f.binding, recordingId);
                    assertNotNull(record); assertTrue(record.acceptedSamples > 0); saved.set(record);
                });
                // mediaAction captures the current recording ID when the headset key is pressed.
                f.runtime.notificationAction(action, before.getLong("connectionGeneration"), interactionId, recordingId,
                    before.getLong("idleTargetRevision"), retainedRevision(before)); f.flush();
                // The snapshot-based overload must reject the same fresh action as well.
                f.runtime.notificationAction(action); f.flush();
                JSONObject after = f.runtime.snapshot();
                assertEquals(before.getString("phase"), after.getString("phase"));
                assertEquals(beforeActive.toString(), after.getJSONObject("active").toString());
                assertSame(item, field(f.runtime, "active")); assertSame(recording, field(item, "recording"));
                assertSame(captureOwner, field(f.runtime, "captureOwner")); assertEquals(captureId, field(item, "captureId"));
                assertFalse(f.synthetic.cancelled); assertFalse((boolean) field(item, "stopped"));
                assertEquals(1, f.queued()); assertTrue(f.speech.speechRequests.isEmpty()); assertEquals(0, f.inputAttempts.get());
                assertEquals(admissionJournal, f.store.journal(f.binding).toString());
                assertEquals(before.getJSONArray("errors").toString(), after.getJSONArray("errors").toString());
                f.onStore(() -> {
                    NativeDictationStore.Recording record = f.dictations.get(f.binding, recordingId), original = saved.get();
                    assertNotNull(record); assertEquals(original.revision, record.revision);
                    assertEquals(original.stage, record.stage); assertEquals(original.acceptedSamples, record.acceptedSamples);
                    assertEquals(original.durableSamples, record.durableSamples); assertEquals(original.text, record.text);
                    assertEquals(original.adopted, record.adopted); assertEquals(original.keepListening, record.keepListening);
                });
            }
        }
    }

    @Test public void delayedPlaybackControlsCannotCancelManualRecordReplacementOrAnAdmittedReply() throws Exception {
        for (String action : new String[] { "skipCurrentPlayback", "stopPlayback" }) for (boolean replacement : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true));
                f.replay(false, f.target, "historical-turn", "Answer");
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                String playbackId = f.runtime.snapshot().getJSONObject("active").getString("id");
                if (replacement) {
                    assertNull(f.command("recordDuringPlayback", NativeVoiceJson.object("interactionId", playbackId)));
                    assertEquals("voice_interaction_changed", f.command(action, NativeVoiceJson.object("interactionId", playbackId)));
                } else {
                    f.runtime.drained(spoken.id); f.flush();
                    JSONObject context = Fixture.inputContext(f.target);
                    f.takeClientTarget(f.target).done(200, context, null); f.flush();
                    f.takeClientTarget(f.target).done(200, context, null); f.flush();
                    f.synthetic = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(f.synthetic);
                    f.result(f.synthetic.captureId, true, "Admitted reply"); assertNotNull(f.inputs.poll(10, TimeUnit.SECONDS));
                    assertEquals("submitting", f.runtime.snapshot().getString("phase"));
                }
                f.replay(false, f.target, "pending-turn", "Pending reply");
                String current = f.runtime.snapshot().getJSONObject("active").getString("id");
                assertEquals("voice_not_speaking", f.command(action, NativeVoiceJson.object("interactionId", current)));
                assertEquals(current, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertEquals("Invalid playback controls cannot clear pending speech", 1, f.queued());
                if (!replacement) assertFalse(f.store.journal(f.binding).getJSONObject(0).getBoolean("cancelled"));
            }
        }
    }

    private static JSONObject lastDiagnostic(Fixture f, String event) throws Exception {
        JSONArray entries = f.runtime.readDiagnostics().getJSONArray("entries");
        for (int i = entries.length() - 1; i >= 0; i--) {
            JSONObject entry = entries.getJSONObject(i);
            if (event.equals(entry.getString("event"))) return entry;
        }
        return null;
    }
    @Test public void disabledAndIdleHeadsetActionsExplainWhyRecordingDidNotStart() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            f.runtime.setDiagnosticsEnabled(true);
            f.runtime.notificationAction("headset_skip"); f.flush();
            assertEquals("no_matching_target", lastDiagnostic(f, "headset_action").getString("decision"));
            f.settings(NativeVoiceJson.object("headsetControls", false));
            f.runtime.notificationAction("headset"); f.flush();
            assertEquals("disabled", lastDiagnostic(f, "headset_action").getString("decision"));
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue(f.contexts.isEmpty());
        }
    }
    @Test public void headsetPlayDuringSpeechRecordsOnlyWithAutoListenWhileNotificationRecordIsExplicit() throws Exception {
        for (String action : new String[] { "headset", "record" }) for (boolean autoListen : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", autoListen));
                String spokenThread = UUID.randomUUID().toString();
                f.replay(false, spokenThread, "historical-turn", "Answer");
                SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
                f.replay(false, f.target, "next-turn", "Next answer");
                f.flush();
                f.runtime.setDiagnosticsEnabled(true);
                if (action.equals("headset")) {
                    f.runtime.notificationAction(action, -1); f.flush();
                    assertFalse(first.cancelled);
                    assertEquals("stale_session", lastDiagnostic(f, "headset_action").getString("decision"));
                }
                f.runtime.notificationAction(action); f.flush(); assertTrue(first.cancelled);
                JSONObject decision = lastDiagnostic(f, "headset_action");
                if (action.equals("headset")) assertEquals(autoListen ? "record_reply" : "skip", decision.getString("decision"));
                else assertNull(decision);
                if (action.equals("headset") && !autoListen) {
                    SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next); assertEquals("Next answer", next.text);
                    assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                } else {
                    assertEquals("manual", f.runtime.snapshot().getJSONObject("active").getString("eventKind"));
                    JSONObject context = Fixture.inputContext(spokenThread);
                    f.takeClientTarget(spokenThread).done(200, context, null); f.flush();
                    f.takeClientTarget(spokenThread).done(200, context, null); f.flush();
                    assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                    assertEquals(spokenThread, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                    assertEquals(1, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
                }
            }
        }
    }

    @Test public void playbackRecordRefusesUnwritableOrChangedTargetsWithoutFallingBack() throws Exception {
        for (String refusal : new String[] { "unavailable", "deleted", "changed_during_cue", "unavailable_after_cue" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("recognitionCues", true));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                String spokenThread = UUID.randomUUID().toString();
                f.replay(false, spokenThread, "historical-turn", "Answer");
                assertNotNull(f.speech.speechRequests.poll(10, TimeUnit.SECONDS));
                f.replay(false, f.target, "next-turn", "Next answer");
                assertNull(f.command("recordDuringPlayback", new JSONObject()));
                NativeVoiceHttp.Result validation = f.takeClientTarget(spokenThread);
                JSONObject current = Fixture.inputContext(spokenThread);
                if (refusal.equals("deleted")) validation.done(404, null, null);
                else if (refusal.equals("unavailable")) { NativeVoiceJson.put(current, "manualListenStatus", "unavailable"); validation.done(200, current, null); }
                else {
                    validation.done(200, current, null); f.flush();
                    Cue start = f.cue(NativeVoiceCue.Kind.START); f.runtime.drained(start.id); f.flush();
                    if (refusal.equals("changed_during_cue")) NativeVoiceJson.put(current, "activityToken", "new-epoch");
                    else NativeVoiceJson.put(current, "manualListenStatus", "unavailable");
                    f.takeClientTarget(spokenThread).done(200, current, null);
                }
                f.flush(); SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(refusal, next);
                assertEquals("Next answer", next.text); assertEquals("target_unavailable", f.lastError().getString("code"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void cancellingPlaybackRecordFencesEveryAsynchronousStartBoundary() throws Exception {
        for (String boundary : new String[] { "validation", "cue", "preflight" }) for (String cancellation : new String[] { "stop", "off", "disconnect" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("recognitionCues", true));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain))); f.holdRecordingPreflight = true;
                f.replay(false, f.target, "historical-turn", "Answer");
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                assertNull(f.command("recordDuringPlayback", new JSONObject()));
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                JSONObject current = Fixture.inputContext(f.target); Cue start = null; NativeSpeechCatalog.PreflightResult preflight = null;
                if (!boundary.equals("validation")) {
                    validation.done(200, current, null); f.flush(); start = f.cue(NativeVoiceCue.Kind.START);
                    if (boundary.equals("preflight")) {
                        f.runtime.drained(start.id); f.flush(); f.takeClientTarget(f.target).done(200, current, null); f.flush();
                        preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                    }
                }
                if (cancellation.equals("stop")) assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                else if (cancellation.equals("off")) f.settings(NativeVoiceJson.object("audioMode", "off"));
                else assertNull(f.command("disconnect", new JSONObject()));
                if (boundary.equals("validation")) validation.done(200, current, null);
                else if (boundary.equals("cue")) f.runtime.drained(start.id);
                else preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
                f.runtime.drained(spoken.id); f.flush();
                assertTrue(boundary + "/" + cancellation, f.runtime.snapshot().isNull("active"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }



    @Test public void backgroundAnnouncementsAndSilentAutomaticCaptureDoNotRequireClientRegistration() throws Exception {
        for (String source : new String[] { "headset", "automatic" }) for (boolean announce : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("announceRecordingThread", announce, "autoListen", true));
                f.onOwner(f.runtime::clientDisconnected);
                JSONObject current = Fixture.inputContext(f.target);
                if (source.equals("automatic")) {
                    f.policy(true, false, "speakThenListen"); f.receiveFollowupNotice(f.target, f.target);
                    SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
                    f.runtime.drained(reply.id); f.flush();
                    NativeVoiceJson.put(current, "automaticListenEligible", true); NativeVoiceJson.put(current, "activityToken", "historical-notice-epoch");
                    NativeVoiceJson.put(current, "sourceTurnId", "notice-turn");
                } else { f.runtime.notificationAction("headset"); f.flush(); }
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                if (announce && source.equals("headset")) {
                    SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(source, announcement);
                    assertEquals("Replying to Current server title.", announcement.text);
                    f.runtime.drained(announcement.id); f.flush();
                }
                if (announce || source.equals("automatic")) { f.takeClientTarget(f.target).done(200, current, null); f.flush(); }
                f.synthetic = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(source + "/" + announce, f.synthetic);
                assertTrue(f.runtime.snapshot().isNull("clientConnectionToken"));
                assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.contexts.isEmpty());
                f.result(f.synthetic.captureId, true, "Recorded while client controls reconnect");
                assertEquals("submitting", f.runtime.snapshot().getString("phase"));
                assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.receiptReads.get());
                JSONArray journal = f.store.journal(f.binding); assertEquals(1, journal.length());
                JSONObject pending = journal.getJSONObject(0), request = pending.getJSONObject("request");
                assertEquals("prepared", pending.getString("stage"));
                assertEquals(f.target, pending.getString("threadId")); assertEquals("Recorded while client controls reconnect", request.getString("text"));
                assertEquals(1, ((java.util.Set<?>) field(f.runtime, "waitingClientAdmissions")).size());
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                // Submission still waits for current client registration and resumes the same durable input once.
                f.onOwner(() -> f.runtime.clientRegistered(f.request.getJSONObject("origin").getString("clientId"), "renewed-client-token")); f.flush();
                NativeVoiceHttp.Result input = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(input);
                assertEquals(1, f.inputAttempts.get()); assertEquals(request.getString("mutationId"), f.lastRequest.get().getString("mutationId"));
                JSONObject receipt = f.receipt("queued"); NativeVoiceJson.put(receipt, "mutationId", request.getString("mutationId"));
                input.done(200, receipt, null); f.flush();
                assertEquals(1, f.inputAttempts.get()); assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(0, f.store.journal(f.binding).length()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void silentPlaybackReplyAndClientActionKeepTheirConnectionRequirements() throws Exception {
        for (String source : new String[] { "record", "client" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("announceRecordingThread", true, "recognitionCues", true));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                if (source.equals("record")) {
                    f.replay(false, f.target, "historical-turn", "First reply");
                    assertNotNull(f.speech.speechRequests.poll(10, TimeUnit.SECONDS));
                    assertNull(f.command("recordDuringPlayback", new JSONObject()));
                } else {
                    f.foreground(f.target);
                    JSONObject command = f.clientSwitch(f.target, true);
                    assertEquals("accepted", f.clientCommand(command).getString("status"));
                    assertEquals("accepted", f.settleClientSwitch(command, null).getString("status"));
                }
                JSONObject current = Fixture.inputContext(f.target); f.takeClientTarget(f.target).done(200, current, null); f.flush();
                Cue start = f.cue(NativeVoiceCue.Kind.START); assertTrue(f.speech.speechRequests.isEmpty());
                f.onOwner(f.runtime::clientDisconnected); f.runtime.drained(start.id); f.flush();
                if (source.equals("record")) {
                    f.takeClientTarget(f.target).done(200, current, null); f.flush();
                    assertEquals("voice_not_ready", f.lastError().getString("code"));
                }
                assertTrue(source, f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty());
                assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void announcementWaitsForPhysicalDrainThenExistingCueAndFreshValidationBeforeCapture() throws Exception {
        for (boolean cues : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input");
                f.settings(NativeVoiceJson.object("announceRecordingThread", true, "recognitionCues", cues, "startupPreRollMs", 0));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                NativeVoiceAudio audio = (NativeVoiceAudio) field(f.runtime, "audio");
                CountDownLatch held = audio.holdNextPlaybackForTest();
                f.holdRecordingPreflight = true;
                f.runtime.notificationAction("headset"); f.flush();
                JSONObject current = Fixture.inputContext(f.target); NativeVoiceJson.put(current, "threadTitle", "  Current destination  ");
                assertTrue(f.speech.speechRequests.isEmpty());
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
                assertEquals("Replying to Current destination.", announcement.text);
                JSONObject state = f.runtime.snapshot(), actions = state.getJSONObject("actions");
                assertEquals("announcing", state.getString("phase")); assertEquals(35, state.getInt("version"));
                assertEquals("Current destination", state.getJSONObject("active").getString("recognitionThreadTitle"));
                assertFalse(actions.getBoolean("canSkip")); assertFalse(actions.getBoolean("canRecordDuringPlayback")); assertTrue(actions.getBoolean("canStop"));
                assertNull(field(field(f.runtime, "active"), "recordingId"));
                assertTrue(f.cues.isEmpty()); assertTrue(f.preflights.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
                announcement.listener.pcm(announcement.id, 24000, new byte[9600]); announcement.listener.completed(announcement.id); f.flush();
                assertTrue("Completed HTTP must still wait for the held AudioTrack", held.await(5, TimeUnit.SECONDS));
                assertEquals("announcing", f.runtime.snapshot().getString("phase"));
                assertTrue(f.cues.isEmpty()); assertTrue(f.contexts.isEmpty()); assertTrue(f.preflights.isEmpty());
                // This setting governs future starts and cannot end the current announcement or capture.
                f.settings(NativeVoiceJson.object("announceRecordingThread", false));
                f.runtime.drained(announcement.id); f.flush();
                if (cues) { Cue start = f.cue(NativeVoiceCue.Kind.START); assertTrue(f.contexts.isEmpty()); f.runtime.drained(start.id); f.flush(); }
                assertTrue(f.preflights.isEmpty());
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                NativeSpeechCatalog.PreflightResult preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.flush();
                RecognitionJob capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
                assertEquals("Current destination", f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadTitle"));
                assertTrue(f.speech.speechRequests.isEmpty());
            }
        }
    }

    @Test public void onlySeparateBackgroundStartsAnnounceTheirExactCurrentDestination() throws Exception {
        for (String source : new String[] { "headset", "start", "app", "client", "client_foreground", "replay", "notification", "record" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("announceRecordingThread", true, "autoListen", true));
                String spokenThread = UUID.randomUUID().toString(), destination = f.target;
                if (source.equals("headset") || source.equals("start")) { f.runtime.notificationAction(source); f.flush(); }
                else if (source.equals("app")) assertNull(f.command("startManualListen", NativeVoiceJson.object("threadId", destination)));
                else if (source.equals("client") || source.equals("client_foreground")) {
                    if (source.equals("client_foreground")) f.foreground(f.target);
                    else f.runtime.unobserve(f.submissionObserver);
                    JSONObject command = f.clientSwitch(destination, true);
                    assertEquals("accepted", f.clientCommand(command).getString("status"));
                    assertEquals("accepted", f.settleClientSwitch(command, null).getString("status"));
                } else {
                    if (source.equals("notification")) { f.policy(true, false, "speakThenListen"); f.receiveFollowupNotice(spokenThread, destination); }
                    else { destination = spokenThread; f.replay(false, spokenThread, "historical-turn", "Spoken answer"); }
                    SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
                    if (source.equals("record")) { assertNull(f.command("recordDuringPlayback", new JSONObject())); assertTrue(reply.cancelled); }
                    else { f.runtime.drained(reply.id); f.flush(); }
                }
                JSONObject current = Fixture.inputContext(destination); NativeVoiceJson.put(current, "threadTitle", "Fresh " + source);
                if (source.equals("notification")) {
                    NativeVoiceJson.put(current, "automaticListenEligible", true); NativeVoiceJson.put(current, "activityToken", "historical-notice-epoch");
                    NativeVoiceJson.put(current, "sourceTurnId", "notice-turn");
                }
                f.takeClientTarget(destination).done(200, current, null); f.flush();
                boolean background = source.equals("headset") || source.equals("start") || source.equals("client");
                if (background) {
                    SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(source, announcement);
                    assertEquals("Replying to Fresh " + source + ".", announcement.text);
                } else {
                    assertTrue("This start must remain silent: " + source, f.speech.speechRequests.isEmpty());
                    if (!source.equals("app")) { f.takeClientTarget(destination).done(200, current, null); f.flush(); }
                    assertNotNull(source, f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                }
                JSONObject state = f.runtime.snapshot();
                assertEquals(background ? "announcing" : "arming", state.getString("phase"));
                assertEquals(destination, state.getJSONObject("active").getString("recognitionThreadId"));
                assertEquals(destination, NativeVoiceRuntimeService.notificationTarget(state).getString("threadId"));
                assertEquals("Fresh " + source, NativeVoiceRuntimeService.notificationTarget(state).getString("threadTitle"));
                assertEquals(f.target, state.getJSONObject("settings").getString("voiceThreadId"));
                assertTrue(f.speech.transcriptions.isEmpty());
                assertTrue(f.contexts.isEmpty());
            }
        }
    }

    @Test public void separateBackgroundStartsAlwaysAnnounceEvenImmediatelyAfterPlaybackAndAfterAPreviousStart() throws Exception {
        for (String source : new String[] { "headset", "start" }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("pinDefaultVoiceThread", false, "announceRecordingThread", true));
            f.idleReplay(f.target, "just-completed-playback");
            String viewed = UUID.randomUUID().toString(); f.foreground(viewed);
            for (int attempt = 0; attempt < 2; attempt++) {
                f.runtime.notificationAction(source); f.flush();
                JSONObject current = Fixture.inputContext(viewed); f.takeClientTarget(viewed).done(200, current, null); f.flush();
                SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(source + "/" + attempt, announcement);
                assertEquals("Replying to Current server title.", announcement.text);
                assertEquals("announcing", f.runtime.snapshot().getString("phase")); assertTrue(f.speech.transcriptions.isEmpty());
                f.runtime.drained(announcement.id); f.flush(); f.takeClientTarget(viewed).done(200, current, null); f.flush();
                RecognitionJob capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
                f.runtime.captureStarted(capture.captureId); f.flush();
                assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                assertTrue(capture.cancelled); assertTrue(f.runtime.snapshot().isNull("active"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.speechRequests.isEmpty());
            }
        }
    }

    @Test public void announcementCancellationFencesLatePcmCompletionDrainAndFailure() throws Exception {
        for (String action : new String[] { "stop", "off", "disconnect", "provider", "focus", "headset_skip", "headset_stop" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("announceRecordingThread", true));
                f.runtime.notificationAction("headset"); f.flush();
                f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null); f.flush();
                SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
                if (action.equals("stop")) assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                else if (action.equals("off")) f.settings(NativeVoiceJson.object("audioMode", "off"));
                else if (action.equals("disconnect")) assertNull(f.command("disconnect", new JSONObject()));
                else if (action.equals("provider")) f.settings(NativeVoiceJson.object("ttsModel", "replacement-tts"));
                else if (action.equals("focus")) f.runtime.failed(announcement.id, "audio_focus_lost");
                else f.runtime.notificationAction(action);
                f.flush(); assertTrue(action, announcement.cancelled); assertTrue(f.runtime.snapshot().isNull("active"));
                int errors = f.runtime.snapshot().getJSONArray("errors").length();
                announcement.listener.pcm(announcement.id, 24000, new byte[9600]); announcement.listener.completed(announcement.id);
                announcement.listener.failed(announcement.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.NETWORK, "speech_network_error", 0));
                f.runtime.drained(announcement.id); f.runtime.failed(announcement.id, "audio_focus_lost"); f.flush();
                assertTrue(action, f.runtime.snapshot().isNull("active")); assertEquals(errors, f.runtime.snapshot().getJSONArray("errors").length());
                assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty()); assertTrue(f.preflights.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void announcementFailureOrStaleAuthorityNeverStartsCapture() throws Exception {
        for (String failure : new String[] { "empty_pcm_stream", "empty_audio", "speech_network_error", "changed_authority", "unwritable", "missing_title" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("announceRecordingThread", true));
                f.runtime.notificationAction("headset"); f.flush();
                JSONObject current = Fixture.inputContext(f.target);
                if (failure.equals("missing_title")) current.remove("threadTitle");
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                if (!failure.equals("missing_title")) {
                    SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
                    if (failure.equals("changed_authority") || failure.equals("unwritable")) {
                        f.runtime.drained(announcement.id); f.flush();
                        if (failure.equals("changed_authority")) NativeVoiceJson.put(current, "activityToken", "newer-epoch");
                        else NativeVoiceJson.put(current, "manualListenStatus", "unavailable");
                        f.takeClientTarget(f.target).done(200, current, null);
                    } else if (failure.equals("empty_audio")) f.runtime.failed(announcement.id, "empty_pcm_stream");
                    else announcement.listener.failed(announcement.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.PROTOCOL, failure, 0));
                    f.flush();
                }
                assertTrue(failure, f.runtime.snapshot().isNull("active")); assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.preflights.isEmpty());
                assertEquals(failure.equals("missing_title") ? "invalid_input_context" : failure.equals("changed_authority") || failure.equals("unwritable") ? "target_unavailable" : failure.equals("empty_audio") ? "empty_pcm_stream" : failure,
                    f.lastError().getString("code"));
            }
        }
    }

    @Test public void delayedAnnouncementHeadsetNextCancelsTheSameManualStartAfterDrain() throws Exception {
        for (String source : new String[] { "headset", "start" }) for (boolean held : new boolean[] { false, true }) {
            for (String boundary : new String[] { "cue", "validation", "preflight", "capture" }) try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                f.settings(NativeVoiceJson.object("announceRecordingThread", true, "recognitionCues", true, "keepListeningByDefault", held));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                f.runtime.notificationAction(source); f.flush();
                JSONObject current = Fixture.inputContext(f.target);
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
                JSONObject keyState = f.runtime.snapshot(); String interaction = keyState.getJSONObject("active").getString("id");
                long generation = keyState.getLong("connectionGeneration");
                assertEquals("announcing", keyState.getString("phase")); assertTrue(keyState.getJSONObject("active").isNull("recording"));
                // Capture the headset key's null recording ID now, but deliver it after audio drain.
                f.runtime.drained(announcement.id); f.flush(); Cue cue = f.cue(NativeVoiceCue.Kind.START);
                NativeVoiceHttp.Result validation = null; NativeSpeechCatalog.PreflightResult preflight = null; RecognitionJob capture = null;
                if (!boundary.equals("cue")) {
                    f.runtime.drained(cue.id); f.flush(); validation = f.takeClientTarget(f.target);
                    if (!boundary.equals("validation")) {
                        f.holdRecordingPreflight = true; validation.done(200, current, null); f.flush();
                        preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                        if (boundary.equals("capture")) {
                            preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null); f.flush();
                            capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
                            f.runtime.captureStarted(capture.captureId); f.flush();
                            JSONObject live = f.runtime.snapshot().getJSONObject("active");
                            String recordingId = live.getJSONObject("recording").getString("id");
                            f.runtime.notificationAction("headset_skip", generation, interaction, recordingId,
                                keyState.getLong("idleTargetRevision"), retainedRevision(keyState)); f.flush();
                            f.runtime.notificationAction("headset_skip"); f.flush();
                            assertEquals("A fresh Next during capture is still a no-op", live.toString(), f.runtime.snapshot().getJSONObject("active").toString());
                            assertFalse(capture.cancelled);
                        }
                    }
                }
                f.runtime.notificationAction("headset_skip", generation, interaction, null,
                    keyState.getLong("idleTargetRevision"), retainedRevision(keyState)); f.flush();
                if (boundary.equals("capture")) { Cue cancelled = f.cue(NativeVoiceCue.Kind.FAILURE); f.runtime.drained(cancelled.id); f.flush(); assertTrue(capture.cancelled); }
                assertTrue(source + "/" + held + "/" + boundary, f.runtime.snapshot().isNull("active"));
                // Delayed callbacks from every crossed start boundary cannot restart capture.
                if (validation != null) validation.done(200, current, null);
                if (preflight != null) preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
                if (capture != null) { capture.ready(); capture.complete("Late reply"); }
                f.runtime.drained(announcement.id); f.runtime.drained(cue.id); f.flush();
                assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty());
                assertTrue(f.speech.transcriptions.isEmpty()); assertEquals(0, f.inputAttempts.get()); assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
                f.onStore(() -> assertNull("An unsent held start is discarded too", f.dictations.recover(f.binding)));
            }
        }
    }

    @Test public void silentReplayFollowupKeepsNextIdentityAndAutoListenCancellationSemantics() throws Exception {
        for (String cancellation : new String[] { "captured_next", "headset_skip", "auto_listen_off" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("announceRecordingThread", true, "autoListen", true, "recognitionCues", true));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                f.replay(false, f.target, "historical-turn", "First reply");
                SpeechJob reply = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(reply);
                JSONObject speechState = f.runtime.snapshot(); String interaction = speechState.getJSONObject("active").getString("id");
                f.replay(false, f.target, "queued-turn", "Queued reply");
                f.runtime.drained(reply.id); f.flush();
                f.takeClientTarget(f.target).done(200, Fixture.inputContext(f.target), null); f.flush();
                Cue start = f.cue(NativeVoiceCue.Kind.START); assertTrue(f.speech.speechRequests.isEmpty());
                if (cancellation.equals("captured_next")) f.runtime.notificationAction("skip", speechState.getLong("connectionGeneration"), interaction, null,
                    speechState.getLong("idleTargetRevision"), retainedRevision(speechState));
                else if (cancellation.equals("headset_skip")) f.runtime.notificationAction("headset_skip");
                else f.settings(NativeVoiceJson.object("autoListen", false));
                f.flush();
                SpeechJob queued = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(queued); assertEquals("Queued reply", queued.text);
                String successor = f.runtime.snapshot().getJSONObject("active").getString("id");
                f.runtime.drained(start.id); f.runtime.drained(reply.id); f.runtime.failed(start.id, "audio_focus_lost"); f.flush();
                assertEquals(successor, f.runtime.snapshot().getJSONObject("active").getString("id"));
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void validServerTitleBoundsSurviveCaptureJournalAndInternalRetriesDoNotAnnounceAgain() throws Exception {
        for (String title : new String[] { "", "  ", "x".repeat(4096), "x".repeat(511) + "\ud83d\ude80" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input"); f.settings(NativeVoiceJson.object("announceRecordingThread", true, "recognitionEndSilenceMs", 100));
                f.runtime.notificationAction("headset"); f.flush();
                JSONObject current = Fixture.inputContext(f.target); NativeVoiceJson.put(current, "threadTitle", title);
                f.takeClientTarget(f.target).done(200, current, null); f.flush();
                SpeechJob announcement = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(announcement);
                assertEquals(NativeVoiceTitle.announcement(title), announcement.text);
                f.runtime.drained(announcement.id); f.flush(); f.takeClientTarget(f.target).done(200, current, null); f.flush();
                RecognitionJob capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(capture);
                String recordingId = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                f.onStore(() -> assertEquals(NativeVoiceTitle.target(title), f.dictations.get(f.binding, recordingId).threadTitle));
                AtomicInteger reads = new AtomicInteger();
                NativeVoiceAudio.setTestSource(() -> captureFrame(reads.getAndIncrement() == 0 ? 1000 : 0));
                capture.ready(); awaitCommit(f, capture); capture.complete(" "); f.flush();
                assertNotNull("Empty transcript retries capture", f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                assertTrue("Internal retry must not repeat the destination", f.speech.speechRequests.isEmpty());
                assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void replayWithAutoListenOffPlaysWithoutContextAndNeverListensAfterwards() throws Exception {
        // An agent's replay_turn is the same local replay as the speaker button's.
        for (boolean agent : new boolean[] { false, true }) for (String end : new String[] { "drain", "skip", "stop" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("input");
                f.settings(NativeVoiceJson.object("autoListen", false, "announceEvents", true, "readAloud", "messages"));
                f.runtime.nativeVisibility(true);
                assertNull(f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", f.target, "threadTitle", "Visible thread")));
                f.replay(agent, f.target, "turn-1", "**Replayed** reply.");
                SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(end, job);
                assertEquals("Replayed reply.", job.text);
                JSONObject state = f.runtime.snapshot(), active = state.getJSONObject("active");
                assertEquals("replay", active.getString("eventKind")); assertFalse(active.getBoolean("automatic"));
                assertEquals(f.target, active.getString("threadId")); assertEquals("Visible thread", active.getString("threadTitle"));
                assertTrue(active.isNull("recognitionThreadId")); assertTrue(active.isNull("recording"));
                assertTrue(state.getJSONObject("actions").getBoolean("canSkip")); assertTrue(state.getJSONObject("actions").getBoolean("canStop"));
                switch (end) {
                    case "drain": f.runtime.drained(job.id); f.flush(); break;
                    case "skip": assertNull(f.command("skipCurrentPlayback", new JSONObject())); break;
                    case "stop": assertNull(f.command("stopCurrentInteraction", new JSONObject())); assertTrue(job.cancelled); break;
                    default: throw new AssertionError(end);
                }
                assertTrue(end, f.runtime.snapshot().isNull("active"));
                assertTrue("Auto-listen Off makes replay speak-only", f.contexts.isEmpty());
                assertTrue(f.speech.transcriptions.isEmpty());
                assertEquals(end, 0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void replayAutoListenUsesFreshManualAuthorityForItsThreadInEitherAudioMode() throws Exception {
        for (String mode : new String[] { "input", "speak" }) for (boolean agent : new boolean[] { false, true }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice(mode); f.settings(NativeVoiceJson.object("autoListen", true));
                String replayThread = UUID.randomUUID().toString(), pendingThread = UUID.randomUUID().toString();
                f.foreground(f.target);
                assertNull(f.command("setNextRecordingTarget", NativeVoiceJson.object("threadId", pendingThread, "threadTitle", "Next selection")));
                f.replay(agent, replayThread, "historical-turn", "Historical answer");
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                f.replay(agent, f.target, "queued-turn", "Waiting answer");
                String interaction = f.runtime.snapshot().getJSONObject("active").getString("id");
                f.runtime.drained(spoken.id); f.flush();
                JSONObject current = Fixture.inputContext(replayThread);
                NativeVoiceJson.put(current, "activityToken", "fresh-current-epoch");
                NativeVoiceJson.put(current, "authority", mode.equals("input") ? "unavailable" : "current");
                NativeVoiceJson.put(current, "runState", mode.equals("input") ? JSONObject.NULL : "running");
                NativeVoiceJson.put(current, "sourceTurnId", "newer-than-historical-turn");
                f.takeClientTarget(replayThread).done(200, current, null); f.flush();
                assertTrue("The start boundary rechecks current authority before capture", f.speech.transcriptions.isEmpty());
                f.takeClientTarget(replayThread).done(200, current, null); f.flush();
                RecognitionJob capture = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(mode, capture);
                JSONObject state = f.runtime.snapshot();
                assertEquals(interaction, state.getJSONObject("active").getString("id"));
                assertEquals(replayThread, state.getJSONObject("active").getString("recognitionThreadId"));
                assertEquals(f.target, state.getJSONObject("foreground").getString("threadId"));
                assertEquals(f.target, state.getJSONObject("settings").getString("voiceThreadId"));
                assertEquals(pendingThread, state.getJSONObject("nextRecordingTarget").getString("threadId"));
                assertTrue("One replay starts at most one recording", f.speech.transcriptions.isEmpty());
                assertTrue("Queued playback waits behind the recording", f.speech.speechRequests.isEmpty());
                assertEquals(1, f.queued());
                assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
                assertEquals("Waiting answer", next.text); assertEquals(0, f.queued());
            }
        }
    }

    @Test public void replayAutoListenUsesCurrentSettingAndPreservesNotificationPolicyIndependence() throws Exception {
        for (String change : new String[] { "enable", "disable", "stream", "silence", "filter" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speakThenListen");
                f.settings(NativeVoiceJson.object("autoListen", !change.equals("enable")));
                String replayThread = UUID.randomUUID().toString();
                f.replay(false, replayThread, "historical-turn", "Read me");
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                switch (change) {
                    case "enable": f.settings(NativeVoiceJson.object("autoListen", true)); break;
                    case "disable": f.settings(NativeVoiceJson.object("autoListen", false)); break;
                    case "stream": f.onOwner(() -> f.invoke("streamFailed", new Class<?>[] { String.class }, "stream_closed")); break;
                    case "silence": f.policy(true, true); break;
                    case "filter": f.settings(NativeVoiceJson.object("onlyVoiceThread", true)); break;
                    default: throw new AssertionError(change);
                }
                f.flush(); assertFalse("Replay speech remains user-requested", spoken.cancelled);
                f.runtime.drained(spoken.id); f.flush();
                if (change.equals("disable")) {
                    assertTrue(f.runtime.snapshot().isNull("active")); assertTrue(f.contexts.isEmpty());
                } else {
                    JSONObject current = Fixture.inputContext(replayThread);
                    f.takeClientTarget(replayThread).done(200, current, null); f.flush();
                    f.takeClientTarget(replayThread).done(200, current, null); f.flush();
                    assertNotNull(f.speech.transcriptions.poll(10, TimeUnit.SECONDS));
                    assertEquals(replayThread, f.runtime.snapshot().getJSONObject("active").getString("recognitionThreadId"));
                }
            }
        }
    }

    @Test public void replayAutoListenRefusesUnavailableOrChangedTargetsBeforeCaptureAndAdvancesQueue() throws Exception {
        for (String refusal : new String[] { "unavailable", "deleted", "changed_during_cue", "unavailable_after_cue" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true, "recognitionCues", true));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                f.replay(false, f.target, "historical-turn", "Read me");
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                f.replay(false, UUID.randomUUID().toString(), "next-turn", "Waiting answer");
                f.runtime.drained(spoken.id); f.flush();
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                JSONObject current = Fixture.inputContext(f.target);
                if (refusal.equals("deleted")) validation.done(404, null, null);
                else if (refusal.equals("unavailable")) {
                    NativeVoiceJson.put(current, "manualListenStatus", "unavailable"); validation.done(200, current, null);
                } else {
                    validation.done(200, current, null); f.flush();
                    Cue start = f.cue(NativeVoiceCue.Kind.START); f.runtime.drained(start.id); f.flush();
                    if (refusal.equals("changed_during_cue")) NativeVoiceJson.put(current, "activityToken", "newer-epoch");
                    else NativeVoiceJson.put(current, "manualListenStatus", "unavailable");
                    f.takeClientTarget(f.target).done(200, current, null);
                }
                f.flush();
                SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(refusal, next);
                assertEquals("Waiting answer", next.text); assertEquals(0, f.queued());
                assertTrue(refusal, f.speech.transcriptions.isEmpty()); assertTrue(f.cues.isEmpty());
                assertTrue(f.contexts.isEmpty()); assertEquals(0, f.inputAttempts.get());
                if (!refusal.equals("deleted")) assertEquals("Ineligible automatic follow-up is a silent skip", 0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void cancellingReplayAutoListenFencesValidationCueAndRecordingPreflight() throws Exception {
        for (String boundary : new String[] { "validation", "cue", "preflight" }) for (String cancellation : new String[] { "stop", "auto_listen", "off", "disconnect" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true, "recognitionCues", true));
                NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> f.cues.add(new Cue(id, kind, gain)));
                f.holdRecordingPreflight = true;
                f.replay(false, f.target, "historical-turn", "Read me");
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                f.runtime.drained(spoken.id); f.flush();
                NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
                JSONObject current = Fixture.inputContext(f.target); Cue start = null;
                NativeSpeechCatalog.PreflightResult preflight = null;
                if (!boundary.equals("validation")) {
                    validation.done(200, current, null); f.flush(); start = f.cue(NativeVoiceCue.Kind.START);
                    if (boundary.equals("preflight")) {
                        f.runtime.drained(start.id); f.flush(); f.takeClientTarget(f.target).done(200, current, null); f.flush();
                        preflight = f.preflights.poll(10, TimeUnit.SECONDS); assertNotNull(preflight);
                    }
                }
                switch (cancellation) {
                    case "stop": assertNull(f.command("stopCurrentInteraction", new JSONObject())); break;
                    case "auto_listen": f.settings(NativeVoiceJson.object("autoListen", false)); break;
                    case "off": f.settings(NativeVoiceJson.object("audioMode", "off")); break;
                    case "disconnect": assertNull(f.command("disconnect", new JSONObject())); break;
                    default: throw new AssertionError(cancellation);
                }
                if (boundary.equals("validation")) validation.done(200, current, null);
                else if (boundary.equals("cue")) f.runtime.drained(start.id);
                else preflight.done(NativeSpeechCapabilities.hosted("gpt-live-transcribe"), null);
                // Late playback completions, transport failures and cue callbacks cannot resurrect capture.
                f.runtime.drained(spoken.id);
                spoken.listener.failed(spoken.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.HTTP, "speech_http_error", 500));
                f.flush();
                assertTrue(boundary + "/" + cancellation, f.runtime.snapshot().isNull("active"));
                assertTrue(f.speech.transcriptions.isEmpty()); assertTrue(f.contexts.isEmpty()); assertTrue(f.cues.isEmpty());
                assertEquals(0, f.inputAttempts.get());
            }
        }
    }

    @Test public void replayReplySubmitsOnceThenResumesQueuedPlaybackWithoutWaitingForAnAgentResponse() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true));
            f.replay(false, f.target, "historical-turn", "Read me");
            SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
            f.replay(false, UUID.randomUUID().toString(), "next-turn", "Waiting answer");
            f.runtime.drained(spoken.id); f.flush();
            JSONObject current = Fixture.inputContext(f.target);
            f.takeClientTarget(f.target).done(200, current, null); f.flush();
            f.takeClientTarget(f.target).done(200, current, null); f.flush();
            f.synthetic = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(f.synthetic);
            f.result(f.synthetic.captureId, true, "A reply to the replay");
            NativeVoiceHttp.Result input = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(input);
            assertEquals(1, f.inputAttempts.get()); assertEquals("A reply to the replay", f.lastRequest.get().getString("text"));
            assertEquals("queue", f.lastRequest.get().getJSONObject("runningPolicy").getString("mode"));
            assertEquals("submitting", f.runtime.snapshot().getString("phase"));
            assertTrue("Admission still owns the queue slot", f.speech.speechRequests.isEmpty());
            JSONObject receipt = f.receipt("queued"); NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
            input.done(200, receipt, null); f.flush();
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
            assertEquals("Waiting answer", next.text); assertEquals(0, f.queued());
            f.runtime.drained(spoken.id); f.result(f.synthetic.captureId, true, "Late duplicate"); f.flush();
            assertEquals(1, f.inputAttempts.get()); assertTrue(f.speech.transcriptions.isEmpty());
        }
    }

    @Test public void replayIgnoresAutomaticVoiceFiltersAndNotificationPolicy() throws Exception {
        for (boolean agent : new boolean[] { false, true }) for (String filter : new String[] { "only_voice_thread", "ignore_other_devices", "disabled", "silenced", "no_policy" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                // The saved default is f.target; the replay is for another thread.
                f.settings(NativeVoiceJson.object("onlyVoiceThread", filter.equals("only_voice_thread"), "ignoreOtherDevices", true));
                if (filter.equals("disabled")) f.policy(false, false, "speak");
                else if (filter.equals("silenced")) f.policy(true, true, "speak");
                else if (!filter.equals("no_policy")) f.policy(true, false, "speak");
                String other = UUID.randomUUID().toString();
                f.receiveNotice(filter.equals("only_voice_thread") ? other : f.target, filter.equals("ignore_other_devices") ? UUID.randomUUID().toString() : null);
                assertTrue(filter + " filters the automatic notice", f.speech.speechRequests.isEmpty());
                assertEquals(filter, 1, f.runtime.snapshot().getJSONObject("queue").getJSONObject("droppedReasons").getInt("ineligible"));
                f.replay(agent, other, "turn-1", "Replayed elsewhere");
                SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(filter, job);
                assertEquals("Replayed elsewhere", job.text);
                assertEquals(other, f.runtime.snapshot().getJSONObject("active").getString("threadId"));
            }
        }
    }

    @Test public void endingAReplayNeverDiscardsClientActionsForItsTurn() throws Exception {
        for (boolean agent : new boolean[] { false, true }) for (String end : new String[] { "drain", "skip", "failure", "focus_loss" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                JSONObject command = f.clientSwitch(UUID.randomUUID().toString(), true);
                assertEquals("accepted", f.clientCommand(command).getString("status"));
                // The replayed turn is the staged action's source turn. The agent's replay_turn also comes from that
                // turn, so staging it would have replaced the switch.
                f.replay(agent, f.target, command.getString("sourceTurnId"), "Replay of the source turn");
                java.util.Set<String> staged = java.util.Collections.singleton(command.getString("id"));
                assertEquals(end, staged, f.stagedClientActions());
                SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(end, job);
                switch (end) {
                    case "drain": f.runtime.drained(job.id); f.flush(); break;
                    case "skip": assertNull(f.command("skipCurrentPlayback", new JSONObject())); break;
                    case "failure": job.listener.failed(job.id, new NativeSpeechTransport.Failure(NativeSpeechTransport.Kind.HTTP, "speech_http_error", 500)); f.flush(); break;
                    case "focus_loss": f.runtime.failed(job.id, "audio_focus_lost"); f.flush(); break;
                    default: throw new AssertionError(end);
                }
                assertTrue(end, f.runtime.snapshot().isNull("active"));
                assertEquals(end, staged, f.stagedClientActions());
                assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            }
        }
    }

    @Test public void streamLossAndPolicyChangesKeepReplaysButSwitchingToInputOrOffStopsThem() throws Exception {
        for (boolean agent : new boolean[] { false, true }) for (String interruption : new String[] { "stream", "policy", "mode", "off", "connection" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speak");
                f.replay(agent, f.target, "turn-1", "First replay");
                SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(interruption, first);
                String playing = f.runtime.snapshot().getJSONObject("active").getString("id");
                f.replay(agent, f.target, "turn-2", "Second replay");
                f.receiveReply();
                assertEquals(2, f.queued());
                switch (interruption) {
                    case "stream": f.onOwner(() -> f.invoke("streamFailed", new Class<?>[] { String.class }, "stream_closed")); f.flush(); break;
                    case "policy": f.policy(true, true); break;
                    case "mode": f.settings(NativeVoiceJson.object("audioMode", "input")); break;
                    case "off": f.settings(NativeVoiceJson.object("audioMode", "off")); break;
                    case "connection": assertNull(f.command("disconnect", new JSONObject())); break;
                    default: throw new AssertionError(interruption);
                }
                if (interruption.equals("mode") || interruption.equals("off") || interruption.equals("connection")) {
                    assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.queued()); assertTrue(first.cancelled);
                } else {
                    assertEquals(interruption, playing, f.runtime.snapshot().getJSONObject("active").getString("id"));
                    assertFalse(interruption, first.cancelled);
                    assertEquals("Only the automatic notice leaves the queue", 1, f.queued());
                    f.runtime.drained(first.id); f.flush();
                    SpeechJob second = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(interruption, second);
                    assertEquals("Second replay", second.text);
                    assertEquals("replay", f.runtime.snapshot().getJSONObject("active").getString("eventKind"));
                    assertEquals(0, f.queued());
                }
            }
        }
    }

    @Test public void cancellingAnAutomaticNoticeStartsTheReplayQueuedBehindIt() throws Exception {
        for (boolean agent : new boolean[] { false, true }) for (String interruption : new String[] { "stream", "policy" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.policy(true, false, "speak");
                f.receiveReply();
                SpeechJob notice = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(interruption, notice);
                f.replay(agent, f.target, "turn-1", "Queued replay");
                assertEquals(interruption, 1, f.queued());
                if (interruption.equals("stream")) { f.onOwner(() -> f.invoke("streamFailed", new Class<?>[] { String.class }, "stream_closed")); f.flush(); }
                else f.policy(true, true);
                f.flush();
                assertTrue(interruption, notice.cancelled);
                SpeechJob replay = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(interruption, replay);
                assertEquals(interruption, "Queued replay", replay.text);
                assertEquals(interruption, "replay", f.runtime.snapshot().getJSONObject("active").getString("eventKind"));
                assertEquals(interruption, 0, f.queued());
            }
        }
    }

    @Test public void stoppedServiceClearsPendingReplaysSoNoneSpeaksAfterARestart() throws Exception {
        for (boolean agent : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.policy(true, false, "speak");
            f.replay(agent, f.target, "turn-1", "First replay");
            SpeechJob first = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(first);
            f.replay(agent, f.target, "turn-2", "Second replay");
            f.receiveReply();
            assertEquals(2, f.queued());
            int dropped = f.runtime.snapshot().getJSONObject("queue").getInt("droppedCount");
            // Android destroys the service while the process survives.
            NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
            f.onOwner(() -> set(f.runtime, "service", service)); f.runtime.detached(service); f.flush();
            JSONObject state = f.runtime.snapshot();
            assertTrue(state.isNull("active")); assertTrue(first.cancelled);
            assertEquals("Only the automatic notice stays queued", 1, f.queued());
            assertEquals("Cleared replays are not drops", dropped, state.getJSONObject("queue").getInt("droppedCount"));
            // The service starts again much later: drain judges the automatic notice, and no stale replay plays.
            f.onOwner(() -> { set(f.runtime, "sessionStarted", true); set(f.runtime, "speech", f.speech); f.invoke("drain", new Class<?>[0]); });
            f.flush();
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.queued());
            assertTrue("No replay outlives the stopped service", f.speech.speechRequests.isEmpty());
            assertEquals(1, f.runtime.snapshot().getJSONObject("queue").getJSONObject("droppedReasons").getInt("ineligible"));
            // A cleared turn can be replayed again.
            f.replay(agent, f.target, "turn-2", "Second replay");
            SpeechJob again = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(again);
            assertEquals("Second replay", again.text);
        }
    }

    @Test public void replayTitlePrefersTheWebViewTitleOverTitlesNativeHolds() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            String other = UUID.randomUUID().toString();
            // Hidden: the saved default's title for its thread, otherwise none.
            assertReplayTitle(f, f.target, null, "Other default");
            assertReplayTitle(f, other, null, null);
            assertReplayTitle(f, other, "Provided title", "Provided title");
            f.runtime.nativeVisibility(true);
            assertNull(f.command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", f.target, "threadTitle", "Visible thread")));
            assertReplayTitle(f, f.target, null, "Visible thread");
            assertReplayTitle(f, f.target, JSONObject.NULL, "Visible thread");
            assertReplayTitle(f, f.target, " \t", "Visible thread");
            assertReplayTitle(f, f.target, "Provided title", "Provided title");
        }
    }
    /** Plays one replay with an optional threadTitle argument (omitted when null), checks its active title, and skips it. */
    private static void assertReplayTitle(Fixture f, String threadId, Object title, String expected) throws Exception {
        JSONObject args = NativeVoiceJson.object("variant", "phases", "threadId", threadId, "turnId", UUID.randomUUID().toString(),
            "assistantResult", NativeVoiceJson.object("final", NativeVoiceJson.object("text", "Titled reply")));
        if (title != null) NativeVoiceJson.put(args, "threadTitle", title);
        assertNull(f.command("speakReply", args));
        assertNotNull(f.speech.speechRequests.poll(10, TimeUnit.SECONDS));
        JSONObject active = f.runtime.snapshot().getJSONObject("active");
        if (expected == null) assertTrue(String.valueOf(title), active.isNull("threadTitle"));
        else assertEquals(String.valueOf(title), expected, active.getString("threadTitle"));
        assertNull(f.command("skipCurrentPlayback", new JSONObject()));
        assertTrue(f.runtime.snapshot().isNull("active"));
    }

    @Test public void replayingAQueuedOrPlayingTurnIsANoOpAndAFullQueueRefusesIt() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            assertNull(f.speakReply(f.target, "turn-0", "Playing"));
            SpeechJob playing = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(playing);
            String id = f.runtime.snapshot().getJSONObject("active").getString("id");
            assertNull(f.speakReply(f.target, "turn-0", "Playing"));
            assertEquals(id, f.runtime.snapshot().getJSONObject("active").getString("id"));
            assertEquals(0, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
            for (int i = 1; i <= NativeVoiceQueue.MAX_ITEMS; i++) assertNull(f.speakReply(f.target, "turn-" + i, "Queued " + i));
            assertNull("A queued turn is a no-op even when the queue is full", f.speakReply(f.target, "turn-1", "Queued 1"));
            assertEquals("voice_queue_full", f.speakReply(f.target, "turn-overflow", "Too many"));
            assertEquals(NativeVoiceQueue.MAX_ITEMS, f.queued());
            assertEquals(0, f.runtime.snapshot().getJSONObject("queue").getInt("droppedCount"));
            f.runtime.drained(playing.id); f.flush();
            SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(next);
            assertEquals("Queued 1", next.text);
            assertNull("A finished turn can be replayed again", f.speakReply(f.target, "turn-0", "Playing"));
            assertEquals(NativeVoiceQueue.MAX_ITEMS, f.queued());
        }
    }

    @Test public void sameTurnCanBeReplayedAgainBehindItsFollowUpRecording() throws Exception {
        for (String boundary : new String[] { "validating", "listening", "adopted", "submitting" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true));
                f.replay(true, f.target, "historical-turn", "Original answer");
                SpeechJob spoken = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
                assertClientResult(f.clientCommand(f.clientReplay(f.target, "historical-turn", "Original answer")), "noop", "replay_already_queued");
                assertEquals(0, f.queued());
                f.runtime.drained(spoken.id); f.flush();
                NativeVoiceHttp.Result admission = null;
                if (!boundary.equals("validating")) {
                    JSONObject current = Fixture.inputContext(f.target);
                    f.takeClientTarget(f.target).done(200, current, null); f.flush();
                    f.takeClientTarget(f.target).done(200, current, null); f.flush();
                    f.synthetic = f.speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(f.synthetic);
                    f.runtime.captureStarted(f.synthetic.captureId); f.flush();
                    if (boundary.equals("adopted")) {
                        String recordingId = f.runtime.snapshot().getJSONObject("active").getJSONObject("recording").getString("id");
                        assertNull(f.command("setKeepListening", NativeVoiceJson.object("recordingId", recordingId, "enabled", true)));
                        assertFalse((boolean) field(field(f.runtime, "active"), "replayListening"));
                    } else if (boundary.equals("submitting")) {
                        f.result(f.synthetic.captureId, true, "A new reply");
                        admission = f.inputs.poll(10, TimeUnit.SECONDS); assertNotNull(admission);
                    }
                }
                String interaction = f.runtime.snapshot().getJSONObject("active").getString("id");
                assertEquals(boundary.equals("adopted") ? "listening" : boundary, f.runtime.snapshot().getString("phase"));
                assertClientResult(f.clientCommand(f.clientReplay(f.target, "historical-turn", "Hear that again")), "applied", "replay_queued");
                assertClientResult(f.clientCommand(f.clientReplay(f.target, "historical-turn", "Hear that again")), "noop", "replay_already_queued");
                assertEquals(1, f.queued()); assertTrue(f.speech.speechRequests.isEmpty());
                assertEquals("Queueing replay preserves the current recording", interaction, f.runtime.snapshot().getJSONObject("active").getString("id"));
                if (admission != null) {
                    JSONObject receipt = f.receipt("queued"); NativeVoiceJson.put(receipt, "mutationId", f.lastRequest.get().getString("mutationId"));
                    admission.done(200, receipt, null); f.flush();
                } else assertNull(f.command("stopCurrentInteraction", new JSONObject()));
                SpeechJob next = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(boundary, next);
                assertEquals("Hear that again", next.text); assertEquals(0, f.queued());
                assertNotEquals(interaction, f.runtime.snapshot().getJSONObject("active").getString("id"));
            }
        }
    }

    @Test public void replayTurnCommandReportsWhereTheReplayWent() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            JSONObject playing = f.clientCommand(f.clientReplay(f.target, "turn-0", "**Agent** reply"));
            assertClientResult(playing, "applied", "replay_playing");
            assertTrue("The result carries the published state", playing.getJSONObject("state").getJSONObject("runtime").getBoolean("interactionActive"));
            SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(job);
            assertEquals("Agent reply", job.text);
            JSONObject active = f.runtime.snapshot().getJSONObject("active");
            assertEquals("replay", active.getString("eventKind")); assertFalse(active.getBoolean("automatic"));
            assertEquals("Other default", active.getString("threadTitle"));
            String id = active.getString("id");

            assertClientResult(f.clientCommand(f.clientReplay(f.target, "turn-1", "Queued reply")), "applied", "replay_queued");
            assertEquals("Queueing behind the active item publishes", 1, f.queued());
            assertClientResult(f.clientCommand(f.clientReplay(f.target, "turn-0", "**Agent** reply")), "noop", "replay_already_queued");
            assertClientResult(f.clientCommand(f.clientReplay(f.target, "turn-1", "Queued reply")), "noop", "replay_already_queued");
            // Footer full text and agent phase-selected replay each have their own identity.
            assertNull(f.speakReply(f.target, "turn-1", "Queued reply"));
            assertNull(f.speakReply(f.target, "turn-2", "Button reply"));
            assertClientResult(f.clientCommand(f.clientReplay(f.target, "turn-2", "Button reply")), "applied", "replay_queued");
            assertEquals(4, f.queued()); assertEquals(id, f.runtime.snapshot().getJSONObject("active").getString("id"));

            assertClientResult(f.clientCommand(f.clientReplay(f.target, "turn-empty", "---")), "failed", "voice_reply_empty");
            for (int i = 5; i <= NativeVoiceQueue.MAX_ITEMS; i++) f.replay(true, f.target, "turn-" + i, "Queued " + i);
            assertEquals(NativeVoiceQueue.MAX_ITEMS, f.queued());
            assertClientResult(f.clientCommand(f.clientReplay(f.target, "turn-overflow", "Too many")), "failed", "voice_queue_full");
            assertClientResult(f.clientCommand(f.clientReplay(f.target, "turn-1", "Queued reply")), "noop", "replay_already_queued");
            assertEquals(NativeVoiceQueue.MAX_ITEMS, f.queued());
            assertEquals(0, f.runtime.snapshot().getJSONObject("queue").getInt("droppedCount"));
            assertTrue("A replay is never staged as a client action", f.stagedClientActions().isEmpty());
            assertTrue("Only the first replay has spoken", f.speech.speechRequests.isEmpty());
            assertTrue(f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
        }
    }

    @Test public void openLinkLeavesRecordingAndRealtimeCallOwnershipAlone() throws Exception {
        for (boolean call : new boolean[] { false, true }) try (Fixture f = new Fixture(false, false)) {
            NativeRealtimeVoice realtime = (NativeRealtimeVoice) field(f.runtime, "realtime");
            if (call) {
                NativeVoiceSettings enabled = NativeVoiceSettings.defaults().patch(0,
                    NativeVoiceJson.object("audioMode", "realtime", "voiceThreadId", f.target));
                f.onOwner(() -> {
                    f.store.removeEntry(f.binding, f.mutation);
                    set(f.runtime, "active", null); set(f.runtime, "settings", enabled);
                    realtime.prepare(f.runtime.snapshot().getLong("connectionGeneration"), f.request.getJSONObject("origin").getString("clientId"),
                        NativeRealtimeVoice.Target.resolve(NativeVoiceJson.object("target", "thread"), enabled.value), NativeRealtimeAudio.from(enabled),
                        NativeRealtimeVoice.CameraMode.OFF);
                    Object session = field(realtime, "session");
                    set(session, "phase", "active");
                    set(session, "timing", new NativeRealtimeVoice.CallTime(0, 0, 0, android.os.SystemClock.elapsedRealtime()));
                });
            } else {
                f.recognizing(false);
                f.onOwner(() -> set(f.runtime, "phase", "listening"));
            }
            Object before = call ? field(realtime, "session") : field(f.runtime, "active");
            assertNotNull(before);
            InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                f.runtime.nativeVisibility(true);
                f.runtime.links.visibility(url -> NativeClientLinks.Result.OPENED, true);
            });
            JSONObject command = NativeVoiceJson.object("id", UUID.randomUUID().toString(), "action", "open_url",
                "url", "https://store.example/product", "sourceThreadId", f.target, "sourceTurnId", "turn",
                "expiresAt", System.currentTimeMillis() + 25_000);
            BlockingQueue<JSONObject> results = new LinkedBlockingQueue<>();
            f.onOwner(() -> f.runtime.openLink(command, () -> true, results::add));
            assertClientResult(results.poll(10, TimeUnit.SECONDS), "applied", "handed_to_android");
            f.onOwner(() -> {
                assertSame(before, call ? field(realtime, "session") : field(f.runtime, "active"));
                if (call) assertTrue(realtime.active());
                else assertEquals("listening", field(f.runtime, "phase"));
            });
            assertTrue(f.stagedClientActions().isEmpty());
        }
    }

    @Test public void replayTurnCommandIsANoopWhileVoiceIsOffOrNotReady() throws Exception {
        for (String gate : new String[] { "off", "service", "credential", "binding" }) {
            try (Fixture f = new Fixture(false, false)) {
                f.readyClientVoice("speak");
                // Off also stops the session; voice_off is reported before readiness.
                if (gate.equals("off")) f.settings(NativeVoiceJson.object("audioMode", "off"));
                f.onOwner(() -> {
                    if (gate.equals("service")) set(f.runtime, "sessionStarted", false);
                    if (gate.equals("credential")) set(f.runtime, "speechCredential", null);
                    if (gate.equals("binding")) set(f.runtime, "binding", null);
                });
                JSONObject malformed = f.clientReplay(f.target, "turn-1", "Reply text"); malformed.remove("turnId");
                assertClientResult(f.clientCommand(malformed), "failed", "invalid_turnId");
                assertClientResult(f.clientCommand(f.clientReplay(f.target, "turn-1", "Reply text")), "noop",
                    gate.equals("off") ? "voice_off" : "voice_not_ready");
                assertTrue(gate, f.runtime.snapshot().isNull("active")); assertEquals(gate, 0, f.queued());
                assertTrue(gate, f.speech.speechRequests.isEmpty()); assertNull(gate, field(f.runtime, "sessionStartId"));
                assertTrue(gate, f.stagedClientActions().isEmpty());
            }
        }
    }

    @Test public void replayTurnCommandRejectsMalformedOrExpiredCommandsWithoutQueueing() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak");
            JSONObject extra = f.clientReplay(f.target, "turn-1", "Reply"); NativeVoiceJson.put(extra, "title", "Title");
            JSONObject noThread = f.clientReplay(f.target, "turn-1", "Reply"); noThread.remove("threadId");
            JSONObject noResult = f.clientReplay(f.target, "turn-1", "Reply"); noResult.remove("assistantResult");
            JSONObject longTurn = f.clientReplay(f.target, "u".repeat(161), "Reply");
            JSONObject emptyTitle = f.clientReplay(f.target, "turn-1", "Reply"); NativeVoiceJson.put(emptyTitle, "threadTitle", "");
            JSONObject summary = f.clientReplay(f.target, "turn-1", "Reply");
            NativeVoiceJson.put(summary, "assistantResult", NativeVoiceJson.object("summary", NativeVoiceJson.object("text", "Reply")));
            Object[][] cases = { { extra, "unknown_field" }, { noThread, "invalid_threadId" }, { noResult, "invalid_assistantResult" },
                { longTurn, "invalid_turnId" }, { emptyTitle, "invalid_threadTitle" }, { summary, "unknown_field" } };
            for (Object[] example : cases) assertClientResult(f.clientCommand((JSONObject) example[0]), "failed", (String) example[1]);
            JSONObject expired = f.clientReplay(f.target, "turn-1", "Reply"); NativeVoiceJson.put(expired, "expiresAt", 0);
            assertClientResult(f.clientCommand(expired), "noop", "expired");
            assertTrue(f.runtime.snapshot().isNull("active")); assertEquals(0, f.queued());
            assertTrue(f.speech.speechRequests.isEmpty()); assertTrue(f.stagedClientActions().isEmpty());
            // The 160-character turn ID bound and a titled replay are accepted.
            JSONObject titled = f.clientReplay(f.target, "u".repeat(160), "Reply"); NativeVoiceJson.put(titled, "threadTitle", "Agent thread");
            assertClientResult(f.clientCommand(titled), "applied", "replay_playing");
            assertEquals("Agent thread", f.runtime.snapshot().getJSONObject("active").getString("threadTitle"));
        }
    }

    @Test public void replayTurnCommandKeepsItsSourceTurnsFollowUpListen() throws Exception {
        try (Fixture f = new Fixture(false, false)) {
            f.readyClientVoice("speak"); f.settings(NativeVoiceJson.object("autoListen", true));
            f.policy(true, false, "speakThenListen");
            // The agent's own completion notice is speaking and will listen afterwards.
            String reply = f.clientReply();
            assertTrue((boolean) field(field(f.runtime, "active"), "followUp"));
            JSONObject result = f.clientCommand(f.clientReplay(f.target, "client-source-turn", "Replay of the source turn"));
            assertClientResult(result, "applied", "replay_queued");
            assertTrue("A replay leaves the source turn's follow-up listen in place", (boolean) field(field(f.runtime, "active"), "followUp"));
            assertTrue(f.stagedClientActions().isEmpty()); assertEquals(1, f.queued());
            f.runtime.drained(reply); f.flush();
            // The source notice validates its automatic follow-up before the replay plays.
            NativeVoiceHttp.Result validation = f.takeClientTarget(f.target);
            assertTrue(f.speech.speechRequests.isEmpty());
            validation.done(200, Fixture.inputContext(f.target), null); f.flush();
            SpeechJob job = f.speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(job);
            assertEquals("Replay of the source turn", job.text);
            assertEquals("replay", f.runtime.snapshot().getJSONObject("active").getString("eventKind"));
            f.runtime.drained(job.id); f.flush();
            NativeVoiceHttp.Result replayValidation = f.takeClientTarget(f.target);
            JSONObject unavailable = Fixture.inputContext(f.target); NativeVoiceJson.put(unavailable, "manualListenStatus", "unavailable");
            replayValidation.done(200, unavailable, null); f.flush();
            assertTrue(f.runtime.snapshot().isNull("active"));
            assertTrue("The replay checks fresh manual availability independently", f.contexts.isEmpty()); assertTrue(f.speech.transcriptions.isEmpty());
        }
    }
    private static void assertClientResult(JSONObject result, String status, String reason) throws Exception {
        assertEquals(result.toString(), status, result.getString("status"));
        assertEquals(result.toString(), reason, result.getString("reason"));
        assertTrue(result.toString(), result.getJSONObject("state").has("runtime"));
    }

    private void assertExplicitSurvives(boolean retargeted) throws Exception {
        assertAdmissionSurvivesPolicy(retargeted, retargeted);
    }
    private void assertAdmissionSurvivesPolicy(boolean automatic, boolean retargeted) throws Exception {
        try (Fixture f = new Fixture(automatic, retargeted)) {
            NativeVoiceHttp.Result first = f.start(); f.policy(true, true);
            assertFalse(f.store.journal(f.binding).getJSONObject(0).getBoolean("cancelled"));
            assertFalse(f.runtime.snapshot().isNull("active"));
            first.done(403, csrfError(), null); f.flush();
            NativeVoiceHttp.Result session = f.sessions.poll(10, TimeUnit.SECONDS); assertNotNull(session);
            f.refreshed(session);
            assertEquals(2, f.inputAttempts.get()); assertEquals(1, f.sessionReads.get());
            assertEquals(0, f.receiptReads.get());
            assertEquals(f.externalRequest().toString(), f.lastRequest.get().toString());
            assertFalse(f.store.journal(f.binding).getJSONObject(0).getBoolean("cancelled"));
        }
    }

    private static JSONObject csrfError() {
        return NativeVoiceJson.object("error", NativeVoiceJson.object("code", "csrf_token_invalid", "message", "Expired token", "retryable", false));
    }

    private static long retainedRevision(JSONObject state) {
        JSONObject retained = state.optJSONObject("retainedVoiceTarget");
        return retained == null ? -1 : retained.optLong("revision");
    }

    private interface Action { void run() throws Exception; }
    private static final class Cue {
        final String id; final NativeVoiceCue.Kind kind; final int gain;
        Cue(String id, NativeVoiceCue.Kind kind, int gain) { this.id = id; this.kind = kind; this.gain = gain; }
    }
    /** Deterministically changes ownership after admission but before its queued UI callback can run. */
    private static final class MainBlock implements AutoCloseable {
        final CountDownLatch release = new CountDownLatch(1);
        MainBlock() throws Exception {
            CountDownLatch entered = new CountDownLatch(1);
            new Handler(Looper.getMainLooper()).post(() -> {
                entered.countDown();
                try { release.await(10, TimeUnit.SECONDS); }
                catch (InterruptedException error) { Thread.currentThread().interrupt(); }
            });
            assertTrue(entered.await(10, TimeUnit.SECONDS));
        }
        public void close() { release.countDown(); }
    }
    /** Holds startup callbacks so an already queued interruption wins after durable adoption. */
    private static final class OwnerBlock implements AutoCloseable {
        final CountDownLatch release = new CountDownLatch(1);
        OwnerBlock(Handler owner) throws Exception {
            CountDownLatch entered = new CountDownLatch(1);
            owner.post(() -> {
                entered.countDown();
                try { release.await(10, TimeUnit.SECONDS); }
                catch (InterruptedException error) { Thread.currentThread().interrupt(); }
            });
            assertTrue(entered.await(10, TimeUnit.SECONDS));
        }
        public void close() { release.countDown(); }
    }
    private static final class ComposerWatchdog {
        static final long START = 1000;
        final AtomicLong now = new AtomicLong(START);
        final BlockingQueue<Runnable> callbacks = new LinkedBlockingQueue<>();
        void schedule(Runnable callback, long delayMs) {
            assertEquals("The production presentation bound must remain unchanged", NativeVoiceComposerSubmissions.TIMEOUT_MS, delayMs);
            callbacks.add(callback);
        }
        void advanceToDeadline() { now.addAndGet(NativeVoiceComposerSubmissions.TIMEOUT_MS); }
        Runnable takeCallback() throws Exception {
            Runnable callback = callbacks.poll(10, TimeUnit.SECONDS); assertNotNull("Native must schedule its watchdog", callback);
            return callback;
        }
    }
    private record CameraRequest(String path, JSONObject body, NativeVoiceHttp.Result result) {}
    private static final class Fixture implements AutoCloseable {
        private static final String IDENTITY = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        final NativeVoiceTestContext context = new NativeVoiceTestContext();
        final String profile = "voice-runtime-test-" + UUID.randomUUID(), origin = "http://127.0.0.1:65124";
        final String binding = NativeVoiceStore.binding(profile, origin, IDENTITY);
        final String mutation = UUID.randomUUID().toString(), target = UUID.randomUUID().toString();
        final String voiceStream = UUID.randomUUID().toString();
        final JSONObject request = NativeVoiceJson.object("mutationId", mutation, "text", "A deliberate voice input",
            "origin", NativeVoiceJson.object("clientId", UUID.randomUUID().toString()), "runningPolicy", NativeVoiceJson.object("mode", "queue"));
        final JSONObject entry = NativeVoiceJson.object("mutationId", mutation, "threadId", target, "request", request,
            "stage", "prepared", "cancelled", false, "createdAt", System.currentTimeMillis());
        final AtomicInteger inputAttempts = new AtomicInteger(), sessionReads = new AtomicInteger(), receiptReads = new AtomicInteger();
        final AtomicReference<String> lastInputPath = new AtomicReference<>();
        final AtomicReference<JSONObject> lastRequest = new AtomicReference<>();
        final AtomicReference<JSONObject> receiptResponse = new AtomicReference<>(NativeVoiceJson.object("status", "notObserved"));
        final AtomicReference<String> realtimeEndReason = new AtomicReference<>();
        final AtomicInteger callChecks = new AtomicInteger();
        volatile JSONObject otherDeviceCall;
        volatile boolean holdCallCheck;
        final BlockingQueue<NativeVoiceHttp.Result> callCheckResults = new LinkedBlockingQueue<>();
        final BlockingQueue<CameraRequest> cameraRequests = new LinkedBlockingQueue<>();
        volatile JSONObject cameraHeartbeat;
        final BlockingQueue<NativeVoiceHttp.Result> inputs = new LinkedBlockingQueue<>(), sessions = new LinkedBlockingQueue<>(), contexts = new LinkedBlockingQueue<>();
        final BlockingQueue<NativeVoiceHttp.Result> deliveryPreferences = new LinkedBlockingQueue<>();
        boolean holdDeliveryPreference;
        final BlockingQueue<NativeVoiceHttp.Result> authentications = new LinkedBlockingQueue<>();
        final BlockingQueue<String> contextTargets = new LinkedBlockingQueue<>();
        final BlockingQueue<Cue> cues = new LinkedBlockingQueue<>();
        final BlockingQueue<JSONObject> submissions = new LinkedBlockingQueue<>(), openThreads = new LinkedBlockingQueue<>(), handoffs = new LinkedBlockingQueue<>();
        final NativeVoiceRuntime.Observer submissionObserver = (name, value) -> {
            if (name.equals("inputSubmitted")) submissions.add(NativeVoiceJson.copy(value));
            if (name.equals("openThread")) openThreads.add(NativeVoiceJson.copy(value));
            if (name.equals("composerHandoff")) handoffs.add(NativeVoiceJson.copy(value));
        };
        final NativeVoiceRuntime runtime;
        final SpeechFake speech = new SpeechFake();
        final NativeVoiceStore store;
        final NativeDictationStore dictations;
        final Handler owner;
        RecognitionJob synthetic;
        long policyGeneration;
        volatile boolean holdRecordingPreflight, holdPlaybackValidation, holdReadyValidation, holdInterest;
        final BlockingQueue<JSONObject> interests = new LinkedBlockingQueue<>();
        final BlockingQueue<NativeVoiceHttp.Result> interestResults = new LinkedBlockingQueue<>();
        final BlockingQueue<NativeSpeechCatalog.PreflightResult> preflights = new LinkedBlockingQueue<>();
        final BlockingQueue<NativeSpeechTransport.Config> recognitionConfigs = new LinkedBlockingQueue<>();
        volatile NativeSpeechCapabilities recordingCapabilities;

        Fixture(boolean automatic, boolean retargeted) throws Exception { this(automatic, retargeted, false); }
        Fixture(boolean automatic, boolean retargeted, boolean ownSpeechServer) throws Exception { this(automatic, retargeted, ownSpeechServer, null); }
        Fixture(boolean automatic, boolean retargeted, boolean ownSpeechServer, String exactText) throws Exception {
            if (exactText != null) { NativeVoiceJson.put(request, "text", exactText); NativeVoiceJson.put(entry, "request", request); }
            runtime = new NativeVoiceRuntime(context, new NativeVoiceRuntime.RecordingBackend() {
                public okhttp3.Call preflight(NativeVoiceSettings settings, String credential, NativeSpeechCatalog.PreflightResult result) {
                    if (holdRecordingPreflight) { preflights.add(result); return null; }
                    if (recordingCapabilities != null) { result.done(recordingCapabilities, null); return null; }
                    NativeSpeechCapabilities capabilities = ownSpeechServer ? NativeSpeechCapabilities.server(settings.text("sttModel"), NativeVoiceJson.object(
                        "max_buffer_bytes", 2880000, "max_message_bytes", 1048576, "max_output_bytes", 1048576,
                        "idle_timeout_seconds", 60, "max_session_seconds", 3600)) : NativeSpeechCapabilities.hosted("gpt-live-transcribe");
                    result.done(capabilities, null); return null;
                }
                public NativeSpeechTransport open(NativeSpeechTransport.Config config) { recognitionConfigs.add(config); return speech; }
            });
            speech.runtime = runtime;
            owner = (Handler) field(runtime, "handler"); store = (NativeVoiceStore) field(runtime, "store");
            dictations = (NativeDictationStore) field(runtime, "dictations");
            NativeVoiceHttp.setTestTransport(new NativeVoiceHttp.TestTransport() {
                public boolean before(String method, String path, JSONObject body, NativeVoiceHttp.Result result) {
                    if (method.equals("POST") && path.endsWith("/inputs")) {
                        inputAttempts.incrementAndGet(); lastInputPath.set(path); lastRequest.set(NativeVoiceJson.copy(body)); inputs.add(result);
                    } else if (path.equals("/api/application/session")) { sessionReads.incrementAndGet(); sessions.add(result); }
                    else if (path.equals("/api/auth/status")) authentications.add(result);
                    else if (path.equals("/api/client-registration")) result.done(200, NativeVoiceJson.object("clientId", request.optJSONObject("origin").optString("clientId"),
                        "connectionToken", "runtime-registered-connection-token", "resumeToken", "runtime-registered-resume-token-value"), null);
                    else if (path.equals("/api/client-controls/poll")) { /* Retain the idle control poll. */ }
                    else if (method.equals("GET") && path.equals("/api/realtime-voice/status")) {
                        callChecks.incrementAndGet();
                        if (holdCallCheck) callCheckResults.add(result);
                        else result.done(200, NativeVoiceJson.object("available", true, "call", otherDeviceCall), null);
                    }
                    else if (method.equals("POST") && path.startsWith("/api/realtime-voice/calls/") && path.endsWith("/end"))
                        result.done(200, NativeVoiceJson.object("reason", realtimeEndReason.get()), null);
                    else if (method.equals("POST") && path.startsWith("/api/realtime-voice/calls/") && path.endsWith("/camera"))
                        cameraRequests.add(new CameraRequest(path, NativeVoiceJson.copy(body), result));
                    else if (cameraHeartbeat != null && method.equals("POST") && path.startsWith("/api/realtime-voice/calls/") && path.endsWith("/heartbeat"))
                        result.done(200, cameraHeartbeat, null);
                    else if (method.equals("PUT") && path.endsWith("/early-reply")) {
                        interests.add(NativeVoiceJson.copy(body)); if (holdInterest) interestResults.add(result); else result.done(204, null, null);
                    }
                    else if (path.startsWith("/api/threads/" + target + "/mention-candidates?"))
                        result.done(200, NativeVoiceJson.object("threads", new JSONArray(), "nextCursor", null), null);
                    else if (path.equals("/api/threads/" + target + "/summary")) {
                        if (holdDeliveryPreference) deliveryPreferences.add(result);
                        else result.done(200, NativeVoiceJson.object("id", target, "deliveryPreference",
                            NativeVoiceJson.object("mode", "steer", "revision", 1)), null);
                    }
                    else if (path.endsWith("/input-context")) {
                        String contextThread = path.substring("/api/threads/".length(), path.length() - "/input-context".length());
                        Object current = fixtureField(runtime, "active");
                        NativeVoiceQueue.Item notice = current == null ? null : (NativeVoiceQueue.Item) fixtureField(current, "notification");
                        boolean playbackGate = notice != null && notice.hasInputRevision() &&
                            fixtureField(runtime, "phase").equals("synthesizing") && (!(boolean) fixtureField(current, "playbackTargetAccepted") ||
                                notice.early != null && !notice.opening() && !(boolean) fixtureField(current, "terminalPrepared"));
                        boolean readyGate = current != null && (boolean) fixtureField(current, "readyValidationStarted") &&
                            fixtureField(runtime, "phase").equals("arming");
                        if (playbackGate && !holdPlaybackValidation || readyGate && !holdReadyValidation) {
                            JSONObject fresh = inputContext(contextThread);
                            if (notice != null) NativeVoiceJson.put(fresh, "userInputRevision", notice.userInputRevision);
                            if (readyGate && notice != null) {
                                NativeVoiceJson.put(fresh, "automaticListenEligible", true);
                                NativeVoiceJson.put(fresh, "activityToken", notice.target.optString("activityToken"));
                                if (notice.target.has("sourceTurnId")) NativeVoiceJson.put(fresh, "sourceTurnId", notice.target.optString("sourceTurnId"));
                            }
                            result.done(200, fresh, null);
                        } else { contextTargets.add(contextThread); contexts.add(result); }
                    }
                    else if (path.startsWith("/api/input-receipts/")) {
                        receiptReads.incrementAndGet(); result.done(200, NativeVoiceJson.copy(receiptResponse.get()), null);
                    } else throw new AssertionError("Unexpected native request: " + method + " " + path);
                    return true;
                }
                public boolean after(String method, String path, JSONObject body, int status, JSONObject response, NativeVoiceHttp.Result result) { return false; }
            });
            onOwner(() -> {
                set(runtime, "profileId", profile); set(runtime, "origin", origin); set(runtime, "identity", IDENTITY);
                set(runtime, "binding", binding); set(runtime, "csrf", "expired-test-token");
                set(runtime, "originId", request.getJSONObject("origin").getString("clientId"));
                set(runtime, "clientConnectionToken", "runtime-registered-connection-token");
                set(field(runtime, "clientControls"), "origin", origin);
                Class<?> activeClass = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active");
                Constructor<?> activeConstructor = activeClass.getDeclaredConstructor(String.class, String.class);
                activeConstructor.setAccessible(true); Object active = activeConstructor.newInstance(target, "Target");
                set(active, "automatic", automatic); set(runtime, "active", active);
                if (retargeted) {
                    set(runtime, "phase", "listening");
                    set(active, "targetTitle", "Retargeted"); set(active, "automatic", false);
                }
                set(active, "admission", entry); set(runtime, "phase", "submitting"); store.saveEntry(binding, entry);
            });
            runtime.observe(submissionObserver);
        }
        AsyncCommand beginCommand(String action, JSONObject args) {
            AsyncCommand reply = new AsyncCommand(); runtime.command(action, args, true, reply); return reply;
        }
        void onStore(Action action) throws Exception {
            CountDownLatch done = new CountDownLatch(1); AtomicReference<Throwable> failure = new AtomicReference<>();
            dictations.executor().execute(() -> { try { action.run(); } catch (Throwable error) { failure.set(error); } finally { done.countDown(); } });
            assertTrue(done.await(10, TimeUnit.SECONDS)); if (failure.get() != null) throw new AssertionError(failure.get());
        }
        void assertRecordingDiscarded(String id) throws Exception {
            onStore(() -> {
                Method directory = NativeDictationStore.class.getDeclaredMethod("directory", String.class, String.class);
                directory.setAccessible(true);
                assertFalse("Cancelled audio and transcript must be removed from disk", ((File) directory.invoke(dictations, binding, id)).exists());
                assertNull(dictations.recover(binding));
            });
            onOwner(() -> assertEquals("Cancellation must not prepare an input admission", 0, store.journal(binding).length()));
        }
        StorageFaults storageFaults() throws Exception {
            AtomicReference<StorageFaults> result = new AtomicReference<>();
            onStore(() -> { StorageFaults disk = new StorageFaults((NativeDictationStore.Disk) field(dictations, "disk")); set(dictations, "disk", disk); result.set(disk); });
            return result.get();
        }
        NativeDictationStore.Recording handedOffRecording() throws Exception {
            NativeDictationStore.Recording saved = savedRecording(true, false);
            AtomicReference<NativeDictationStore.Recording> handedOff = new AtomicReference<>();
            onStore(() -> {
                dictations.saveFinalRequest(binding, saved.id, NativeVoiceJson.object("mutationId", saved.mutationId, "text", saved.text,
                    "origin", NativeVoiceJson.object("clientId", request.getJSONObject("origin").getString("clientId")), "runningPolicy", NativeVoiceJson.object("mode", "queue")));
                handedOff.set(dictations.markHandedOff(binding, saved.id));
            });
            onOwner(() -> { set(runtime, "retainedDictation", handedOff.get()); invoke("publish", new Class<?>[0]); });
            return handedOff.get();
        }
        NativeDictationStore.Recording savedRecording(boolean complete, boolean incomplete) throws Exception { return savedRecording(complete, incomplete, true); }
        NativeDictationStore.Recording savedRecording(boolean complete, boolean incomplete, boolean withIntent) throws Exception {
            return savedRecording(complete, incomplete, withIntent, false);
        }
        NativeDictationStore.Recording savedRecording(boolean complete, boolean incomplete, boolean withIntent, boolean widget) throws Exception {
            AtomicReference<NativeDictationStore.Recording> saved = new AtomicReference<>();
            NativeVoiceSettings configured = NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("audioMode", "input", "speechProvider", "server",
                "speechEndpoint", "http://127.0.0.1:9/v1", "recognitionCues", false));
            Method configMethod = NativeVoiceRuntime.class.getDeclaredMethod("recordingConfig", NativeVoiceSettings.class); configMethod.setAccessible(true);
            JSONObject config = (JSONObject) configMethod.invoke(null, configured);
            onOwner(() -> {
                store.removeEntry(binding, mutation); set(runtime, "active", null); set(runtime, "sessionStarted", true);
                set(runtime, "settings", configured); set(runtime, "speechCredential", "fixture-speech-token"); set(runtime, "speech", speech);
            });
            onStore(() -> {
                String id = UUID.randomUUID().toString(); NativeDictationStore.Journal journal = dictations.create(binding, id, target, "Saved target", config, widget);
                journal.adopt(true); journal.append(0, captureFrame(1000)); journal.checkpoint(); journal.seal(0, 0, 2400, 0);
                if (complete) journal.complete(0, "Saved dictated text");
                if (incomplete) journal.interrupt("recording_interrupted"); else journal.finish("timeout", 2400);
                saved.set(withIntent ? dictations.finishIntent(binding, id, mutation, NativeVoiceJson.object("mode", "queue",
                    "originClientId", request.getJSONObject("origin").getString("clientId")), widget) : journal.load());
            });
            onOwner(() -> { set(runtime, "retainedDictation", saved.get()); set(runtime, "phase", "idle"); invoke("publish", new Class<?>[0]); });
            return saved.get();
        }
        JSONObject externalRequest() { JSONObject body = NativeVoiceJson.copy(request); body.remove("origin"); return body; }
        String startOverlayRecording(Feedback callbacks) throws Exception {
            return startOverlayRecording(callbacks, NativeVoiceWidgetState.Action.START);
        }
        String startOverlayRecording(Feedback callbacks, NativeVoiceWidgetState.Action action) throws Exception {
            runtime.widgetAction(runtime.widgetFrame().token(), action, callbacks);
            return acceptOverlayRecording();
        }
        String acceptOverlayRecording() throws Exception {
            takeClientTarget(target).done(200, inputContext(target), null);
            takeClientTarget(target).done(200, inputContext(target), null);
            synthetic = nextRecognition();
            runtime.captureStarted(synthetic.captureId); flushEvents();
            return synthetic.captureId;
        }
        void replyToWidgetSummary(boolean available) throws Exception {
            NativeVoiceHttp.Result lookup = deliveryPreferences.poll(10, TimeUnit.SECONDS); assertNotNull(lookup);
            lookup.done(200, NativeVoiceJson.object("id", target, "title", NativeVoiceJson.object("text", "Verified title"),
                "inventoryState", "parked", "available", available), null);
            flushEvents();
        }
        void readyClientVoice(String mode) throws Exception {
            NativeVoiceAudioTest.grant(context, "android.permission.RECORD_AUDIO");
            readyClientVoiceWithPermission(mode);
        }
        void readyClientVoiceWithPermission(String mode) throws Exception {
            onOwner(() -> {
                store.removeEntry(binding, mutation); set(runtime, "active", null); set(runtime, "sessionStarted", true);
                set(runtime, "attachedSessionId", UUID.randomUUID().toString());
                set(runtime, "settings", NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("audioMode", mode,
                    "speechProvider", "server", "speechEndpoint", "http://127.0.0.1:9/v1", "recognitionCues", false,
                    "autoListen", false, "pinDefaultVoiceThread", true, "voiceThreadId", target, "voiceThreadTitle", "Other default")));
                set(runtime, "speechCredential", "fixture-speech-token"); set(runtime, "speech", speech);
                set(runtime, "voiceStreamId", voiceStream);
                invoke("publish", new Class<?>[0]);
            });
            assertTrue(runtime.snapshot().getJSONObject("actions").getBoolean("canStart"));
        }
        void beginBackgroundHandsFree(boolean follow) throws Exception {
            holdDeliveryPreference = true;
            readyClientVoice("speak");
            settings(NativeVoiceJson.object("followComposerMode", follow, "recognitionEndSilenceMs", 100));
            foregroundComposer(target, true, "steer");
            assertNull(command("startManualListen", NativeVoiceJson.object("continuous", true)));
            validateClientTarget(target); validateClientTarget(target);
            runtime.nativeVisibility(false); flush();
        }
        void readyEarlyVoice() throws Exception {
            readyClientVoice("speak");
            settings(NativeVoiceJson.object("announceEvents", false, "readAloud", "messages", "cleanSpeechText", true));
            policy(true, false, "speak", new JSONArray().put("final"));
            enableEarlyReplies();
        }
        void enableEarlyReplies() throws Exception {
            onOwner(() -> set(runtime, "voiceStreamId", voiceStream));
            assertNull(command("setEarlyReplyPlayback", NativeVoiceJson.object("expectedEarlyReplyRevision", 0, "earlyReplyPlayback", "responsive")));
            wire(NativeVoiceSse.EARLY_SESSION, NativeVoiceJson.object("voiceStreamId", voiceStream, "revision", 0, "token", "A".repeat(43)));
            JSONObject enable = interests.poll(10, TimeUnit.SECONDS); assertNotNull(enable); assertTrue(enable.getBoolean("enabled"));
        }
        void wire(String event, JSONObject value) throws Exception {
            onOwner(() -> invoke("receive", new Class<?>[] {String.class, JSONObject.class}, event, value)); flush();
        }
        void urgentNotice(String kind) throws Exception {
            String urgent = UUID.randomUUID().toString();
            wire("notification", NativeVoiceJson.object("sourceEventId", urgent, "generation", policyGeneration, "voice", "speak",
                "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", urgent, "event", kind,
                    "occurredAt", "2026-11-26T14:00:00Z", "title", "Urgent", "message", "Needs action",
                    "thread", NativeVoiceJson.object("id", target, "title", "Another thread"))));
        }
        JSONObject earlyFrame(String id, String kind, int seq) {
            return NativeVoiceJson.object("kind", kind, "replyId", id, "threadId", target, "turnId", "early-turn",
                "itemId", "final-item", "seq", seq, "generation", policyGeneration);
        }
        void earlySpan(String id, int seq, int start, String text) throws Exception {
            earlySpan(id, "turn.completed", "final-item", seq, start, text);
        }
        void earlySpan(String id, String event, String item, int seq, int start, String text) throws Exception {
            JSONObject frame = earlyFrame(id, seq == 0 ? "begin" : "append", seq);
            NativeVoiceJson.put(frame, "itemId", item);
            if (seq == 0) {
                NativeVoiceJson.put(frame, "event", event);
                if (event.equals("turn.progress")) NativeVoiceJson.put(frame, "progressParkRevision", 0);
                NativeVoiceJson.put(frame, "threadTitle", "Early"); NativeVoiceJson.put(frame, "userInputRevision", 0);
            }
            NativeVoiceJson.put(frame, "rawStart", start); NativeVoiceJson.put(frame, "rawEnd", start + text.length());
            NativeVoiceJson.put(frame, "text", text); NativeVoiceJson.put(frame, "paragraphEnd", false);
            wire(NativeVoiceSse.EARLY_REPLY, frame);
        }
        SpeechJob stageNextWhilePlaying() throws Exception {
            // Pin the physical drain so the regression can fail the second spool before it is promoted.
            onOwner(() -> {
                Object item = field(runtime, "active");
                set(item, "speechRequest", null);
                invoke("prefetch", new Class<?>[]{item.getClass()}, item);
            });
            SpeechJob staged = speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(staged); return staged;
        }
        void earlyTerminal(String id, String text) throws Exception { earlyTerminal(id, text, false); }
        void earlyTerminal(String id, String text, boolean followUp) throws Exception { earlyTerminal(id, text, followUp, false); }
        void earlyTerminal(String id, String text, boolean followUp, boolean fullReplyOverride) throws Exception {
            earlyTerminal(id, text, followUp, fullReplyOverride, 0);
        }
        void earlyTerminal(String id, String text, boolean followUp, boolean fullReplyOverride, int revision) throws Exception {
            JSONObject payload = NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", "turn.completed",
                "occurredAt", "2026-11-26T14:00:00Z", "title", "Agent finished", "message", "Early",
                "thread", NativeVoiceJson.object("id", target, "title", "Early"), "turn", NativeVoiceJson.object("id", "early-turn", "outcome", "completed"),
                "assistantResult", NativeVoiceJson.object("final", NativeVoiceJson.object("text", text)));
            JSONObject notice = NativeVoiceJson.object("sourceEventId", id, "generation", policyGeneration,
                "voice", followUp ? "speakThenListen" : "speak", "userInputRevision", revision, "payload", payload);
            if (fullReplyOverride) NativeVoiceJson.put(notice, "playbackOverride", NativeVoiceJson.object("readAloud", "messages", "announceEvents", false));
            if (followUp) NativeVoiceJson.put(notice, "recognitionTarget", NativeVoiceJson.object("threadId", target,
                "sourceTurnId", "early-turn", "activityToken", "epoch"));
            wire("notification", notice);
        }
        void summaryNotice(String id, String turn, String text, String voice) throws Exception {
            JSONObject notice = NativeVoiceJson.object("sourceEventId", id, "generation", policyGeneration, "voice", voice, "userInputRevision", 0,
                "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", "turn.summary_published",
                    "occurredAt", "2026-11-28T00:00:00Z", "title", "Summary ready", "message", "Thread",
                    "thread", NativeVoiceJson.object("id", target, "title", "Thread"), "turn", NativeVoiceJson.object("id", turn), "summaryText", text));
            if (voice.equals("speakThenListen")) NativeVoiceJson.put(notice, "recognitionTarget",
                NativeVoiceJson.object("threadId", target, "activityToken", "client-switch-epoch", "sourceTurnId", turn));
            wire("notification", notice);
        }
        void itemNotice(String event, String id, String item, String text) throws Exception {
            itemNotice(event, id, item, text, 0);
        }
        void itemNotice(String event, String id, String item, String text, int revision) throws Exception {
            JSONObject payload = NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", event,
                "occurredAt", "2026-11-26T14:00:00Z", "title", event.equals("turn.partial") ? "Partial answer" : "Agent progress",
                "message", "Early", "thread", NativeVoiceJson.object("id", target, "title", "Early"),
                "turn", NativeVoiceJson.object("id", "early-turn"), "progress", NativeVoiceJson.object(
                    "phase", event.equals("turn.partial") ? "partial" : "provisional", "itemId", item, "text", text));
            JSONObject notice = NativeVoiceJson.object("sourceEventId", id, "generation", policyGeneration,
                "voice", "speak", "userInputRevision", revision, "payload", payload);
            if (event.equals("turn.progress")) NativeVoiceJson.put(notice, "progressParkRevision", 0);
            wire("notification", notice);
        }
        JSONObject clientSwitch(String selected, boolean listen) {
            return NativeVoiceJson.object("id", UUID.randomUUID().toString(), "action", "switch_thread", "sourceThreadId", target,
                "sourceTurnId", "client-source-turn", "threadId", selected, "threadTitle", "Agent target", "listen", listen,
                "expiresAt", System.currentTimeMillis() + 60000);
        }
        JSONObject clientCommand(JSONObject command) throws Exception {
            AtomicReference<JSONObject> result = new AtomicReference<>();
            onOwner(() -> result.set(runtime.clientCommand(command))); flush(); return result.get();
        }
        JSONObject settleClientSwitch(JSONObject command, String reply) throws Exception {
            return clientCommand(NativeVoiceJson.object("id", command.getString("id"), "action", "turn_settled",
                "sourceThreadId", command.getString("sourceThreadId"), "sourceTurnId", command.getString("sourceTurnId"),
                "replyEventId", reply, "replyStreamIds", reply == null ? new JSONArray() : new JSONArray().put(voiceStream), "expiresAt", command.getLong("expiresAt")));
        }
        static JSONObject inputContext(String target) {
            return NativeVoiceJson.object("threadId", target, "threadTitle", "Current server title", "progressMuted", false, "progressParkRevision", 0, "activityToken", "client-switch-epoch", "userInputRevision", 0, "authority", "current",
                "runState", "idle", "automaticListenEligible", false, "manualListenStatus", "ready", "steer", NativeVoiceJson.object("availability", "unavailable"));
        }
        JSONObject automaticContext() throws Exception {
            NativeVoiceQueue.Item notice = (NativeVoiceQueue.Item) field(field(runtime, "active"), "notification");
            JSONObject value = inputContext(notice.targetId());
            NativeVoiceJson.put(value, "userInputRevision", notice.userInputRevision);
            NativeVoiceJson.put(value, "automaticListenEligible", true);
            NativeVoiceJson.put(value, "activityToken", notice.target.optString("activityToken"));
            if (notice.target.has("sourceTurnId")) NativeVoiceJson.put(value, "sourceTurnId", notice.target.optString("sourceTurnId"));
            return value;
        }
        RecognitionJob nextRecognition() throws Exception {
            RecognitionJob job = speech.transcriptions.poll(10, TimeUnit.SECONDS);
            assertNotNull("Expected a fresh recognition session", job); return job;
        }
        void completeBriefSpeech(RecognitionJob job, String text) throws Exception {
            AtomicInteger reads = new AtomicInteger();
            NativeVoiceAudio.setTestSource(() -> captureFrame(reads.getAndIncrement() == 0 ? 1000 : 0));
            job.ready(); awaitCommit(this, job);
            assertEquals("100 ms speech and 100 ms silence", 9600, job.bytes);
            job.complete(text); flush();
        }
        void playFollowupReply(boolean summary) throws Exception {
            holdPlaybackValidation = true;
            if (summary) summaryNotice(UUID.randomUUID().toString(), "client-source-turn", "Summary.", "speakThenListen");
            else receiveReply("Full response.", true, true);
            takeClientTarget(target).done(200, automaticContext(), null); flush();
            SpeechJob spoken = speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(spoken);
            assertEquals(summary ? "Summary." : "Full response.", spoken.text);
            runtime.playbackSubmitted(spoken.id); runtime.drained(spoken.id); flush();
        }
        RecognitionJob spokenReplyCapture(boolean summary) throws Exception {
            readyClientVoice("speak");
            settings(NativeVoiceJson.object("autoListen", true, "announceEvents", false, "readAloud", "summaries",
                "recognitionCues", true, "recognitionEndSilenceMs", 100));
            NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> cues.add(new Cue(id, kind, gain)));
            policy(true, false, "speakThenListen", new JSONArray(), "turn.summary_published");
            playFollowupReply(summary);
            takeClientTarget(target).done(200, automaticContext(), null); flush();
            runtime.drained(cue(NativeVoiceCue.Kind.START).id); flush();
            takeClientTarget(target).done(200, automaticContext(), null); flush();
            return nextRecognition();
        }
        RecognitionJob automaticBeforeAudio(boolean held) throws Exception {
            readyClientVoice("input"); foreground(target);
            settings(NativeVoiceJson.object("autoListen", true, "keepListeningByDefault", held));
            policy(true, false, "speakThenListen"); holdReadyValidation = true;
            receiveReply("Automatic follow-up", true);
            for (int validation = 0; validation < 2; validation++) {
                takeClientTarget(target).done(200, automaticContext(), null); flush();
            }
            RecognitionJob recognition = speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(recognition);
            assertEquals("arming", runtime.snapshot().getString("phase"));
            return recognition;
        }
        NativeVoiceHttp.Result takeClientTarget(String target) throws Exception {
            NativeVoiceHttp.Result validation = contexts.poll(10, TimeUnit.SECONDS); assertNotNull("Expected target validation", validation);
            assertEquals(target, contextTargets.poll(10, TimeUnit.SECONDS)); return validation;
        }
        void validateClientTarget(String target) throws Exception {
            Object active = field(runtime, "active");
            boolean firstClient = (boolean) field(active, "clientListenStart") && field(active, "manualActivityToken") == null;
            takeClientTarget(target).done(200, inputContext(target), null); flush();
            if (firstClient && !((NativeVoiceSettings) field(runtime, "settings")).flag("recognitionCues") &&
                !field(runtime, "phase").equals("announcing")) {
                takeClientTarget(target).done(200, inputContext(target), null); flush();
            }
        }
        RecognitionJob completeClientTarget(String target) throws Exception {
            validateClientTarget(target);
            RecognitionJob recognition = speech.transcriptions.poll(10, TimeUnit.SECONDS);
            assertNotNull("The validated target must open one recognition session", recognition);
            assertTrue("Only one recognition session starts", speech.transcriptions.isEmpty());
            return recognition;
        }
        String clientReply() throws Exception {
            String id = UUID.randomUUID().toString();
            onOwner(() -> {
                NativeVoiceSettings configured = (NativeVoiceSettings) field(runtime, "settings");
                NativeVoiceQueue.Item notification = new NativeVoiceQueue.Item(NativeVoiceJson.object("sourceEventId", id, "userInputRevision", 0,
                    "generation", 1, "voice", "speakThenListen",
                    "recognitionTarget", NativeVoiceJson.object("threadId", target, "activityToken", "source-epoch", "sourceTurnId", "client-source-turn"),
                    "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", "turn.completed",
                        "occurredAt", "2026-10-06T00:00:00Z", "title", "Completed", "message", "Ready for the next thread",
                        "thread", NativeVoiceJson.object("id", target, "title", "Source"),
                        "turn", NativeVoiceJson.object("id", "client-source-turn", "outcome", "completed"))), configured);
                Constructor<?> constructor = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active")
                    .getDeclaredConstructor(NativeVoiceQueue.Item.class, int.class);
                constructor.setAccessible(true); Object active = constructor.newInstance(notification, configured.number("speechTextLimit"));
                set(active, "ttsId", id); set(runtime, "active", active); set(runtime, "phase", "speaking"); invoke("publish", new Class<?>[0]);
            });
            return id;
        }
        String receiveReply() throws Exception { return receiveReply(null, false); }
        String receiveReply(String text, boolean followUp) throws Exception { return receiveReply(text, followUp, false); }
        String receiveReply(String text, boolean followUp, boolean fullReplyOverride) throws Exception {
            return receiveReplyOn(target, text, followUp, fullReplyOverride);
        }
        String receiveReplyOn(String target, String text, boolean followUp, boolean fullReplyOverride) throws Exception {
            String id = enqueueReplyOn(target, text, followUp, fullReplyOverride);
            flush(); return id;
        }
        String enqueueReplyOn(String target, String text, boolean followUp, boolean fullReplyOverride) throws Exception {
            String id = UUID.randomUUID().toString();
            JSONObject payload = NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", "turn.completed",
                "occurredAt", "2026-10-06T00:00:00Z", "title", "Queued reply", "message", "Speak after the current interaction",
                "thread", NativeVoiceJson.object("id", target, "title", "Other thread"),
                "turn", NativeVoiceJson.object("id", "unrelated-turn", "outcome", "completed"));
            if (text != null) NativeVoiceJson.put(payload, "assistantResult", NativeVoiceJson.object("final", NativeVoiceJson.object("text", text)));
            JSONObject frame = NativeVoiceJson.object("sourceEventId", id, "userInputRevision", 0, "generation", policyGeneration, "voice", followUp ? "speakThenListen" : "speak", "payload", payload);
            if (fullReplyOverride) NativeVoiceJson.put(frame, "playbackOverride", NativeVoiceJson.object("readAloud", "messages", "announceEvents", false));
            if (followUp) NativeVoiceJson.put(frame, "recognitionTarget", NativeVoiceJson.object("threadId", target,
                "activityToken", "queued-reply-epoch", "sourceTurnId", "unrelated-turn"));
            onOwner(() -> invoke("receive", new Class<?>[] { String.class, JSONObject.class }, "notification", frame));
            return id;
        }
        /** A completion notice on any thread, optionally started by another device. */
        void receiveNotice(String threadId, String originClientId) throws Exception {
            String id = UUID.randomUUID().toString();
            JSONObject frame = NativeVoiceJson.object("sourceEventId", id, "userInputRevision", 0, "generation", policyGeneration, "voice", "speak",
                "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", "turn.completed",
                    "occurredAt", "2026-10-08T00:00:00Z", "title", "Automatic notice", "message", "Filtered by automatic voice",
                    "thread", NativeVoiceJson.object("id", threadId, "title", "Notice thread"),
                    "turn", NativeVoiceJson.object("id", "notice-turn", "outcome", "completed")));
            if (originClientId != null) NativeVoiceJson.put(frame, "origin", NativeVoiceJson.object("clientId", originClientId));
            onOwner(() -> invoke("receive", new Class<?>[] { String.class, JSONObject.class }, "notification", frame)); flush();
        }
        void receiveThreadlessNotice() throws Exception {
            String id = UUID.randomUUID().toString();
            JSONObject frame = NativeVoiceJson.object("sourceEventId", id, "generation", policyGeneration, "voice", "speak",
                "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", "automation.started",
                    "occurredAt", "2026-10-10T00:00:00Z", "title", "Threadless notice", "message", "General update"));
            onOwner(() -> invoke("receive", new Class<?>[] { String.class, JSONObject.class }, "notification", frame)); flush();
        }
        String receiveClientTurnNotice(String event) throws Exception {
            String id = UUID.randomUUID().toString();
            JSONObject turn = NativeVoiceJson.object("id", "client-source-turn");
            if (event.equals("turn.completed")) NativeVoiceJson.put(turn, "outcome", "completed");
            JSONObject frame = NativeVoiceJson.object("sourceEventId", id, "userInputRevision", 0, "generation", policyGeneration,
                "voice", event.equals("turn.completed") ? "speakThenListen" : "speak",
                "recognitionTarget", NativeVoiceJson.object("threadId", target, "activityToken", "source-epoch", "sourceTurnId", "client-source-turn"),
                "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", event,
                    "occurredAt", "2026-10-10T00:00:00Z", "title", "Turn update", "message", "Agent reply",
                    "thread", NativeVoiceJson.object("id", target, "title", "Source thread"), "turn", turn));
            if (event.equals("turn.progress")) NativeVoiceJson.put(frame, "progressParkRevision", 0);
            if (event.equals("turn.progress") || event.equals("turn.partial")) NativeVoiceJson.put(frame.optJSONObject("payload"), "progress",
                NativeVoiceJson.object("itemId", id, "phase", event.equals("turn.partial") ? "partial" : "provisional", "text", "Agent update"));
            onOwner(() -> invoke("receive", new Class<?>[] { String.class, JSONObject.class }, "notification", frame)); flush();
            return id;
        }
        void receiveFollowupNotice(String spokenThread, String automaticTarget) throws Exception {
            receiveFollowupNotice(spokenThread, automaticTarget, null);
        }
        void receiveFollowupNotice(String spokenThread, String automaticTarget, JSONObject playbackOverride) throws Exception {
            String id = UUID.randomUUID().toString();
            boolean completion = spokenThread.equals(automaticTarget) || ((NativeVoiceSettings) field(runtime, "settings")).mode().equals("input");
            JSONObject frame = NativeVoiceJson.object("sourceEventId", id, "userInputRevision", 0, "generation", policyGeneration, "voice", "speakThenListen",
                "recognitionTarget", NativeVoiceJson.object("threadId", automaticTarget, "activityToken", "historical-notice-epoch", "sourceTurnId", "notice-turn"),
                "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", completion ? "turn.completed" : "automation.started",
                    "occurredAt", "2026-10-10T00:00:00Z", "title", "Completed", "message", "Spoken answer",
                    "thread", NativeVoiceJson.object("id", completion ? automaticTarget : spokenThread, "title", "Spoken thread"),
                    "turn", NativeVoiceJson.object("id", "notice-turn", "outcome", "completed")));
            if (!completion) frame.remove("userInputRevision");
            if (playbackOverride != null) NativeVoiceJson.put(frame, "playbackOverride", playbackOverride);
            onOwner(() -> invoke("receive", new Class<?>[] { String.class, JSONObject.class }, "notification", frame)); flush();
        }
        /** The bridge's speakReply through the owner-thread command path; returns its error code or null. */
        String speakReply(String threadId, String turnId, String text) throws Exception {
            return command("speakReply", NativeVoiceJson.object("variant", "full", "threadId", threadId, "turnId", turnId, "text", text));
        }
        /** An agent's replay_turn command, sent from clientSwitch's source turn, for one turn's final reply text. */
        JSONObject clientReplay(String threadId, String turnId, String text) {
            return NativeVoiceJson.object("id", UUID.randomUUID().toString(), "action", "replay_turn", "sourceThreadId", target,
                "sourceTurnId", "client-source-turn", "threadId", threadId, "threadTitle", null, "turnId", turnId,
                "assistantResult", NativeVoiceJson.object("final", NativeVoiceJson.object("text", text)),
                "expiresAt", System.currentTimeMillis() + 60000);
        }
        /** Queues a new replay through the bridge or as an agent's replay_turn command, requiring success either way. */
        void replay(boolean agent, String threadId, String turnId, String text) throws Exception {
            if (!agent) { assertNull(speakReply(threadId, turnId, text)); return; }
            JSONObject result = clientCommand(clientReplay(threadId, turnId, text));
            assertEquals(result.toString(), "applied", result.getString("status"));
        }
        void idleReplay(String threadId, String turnId) throws Exception {
            replay(false, threadId, turnId, "Retained reply");
            SpeechJob job = speech.speechRequests.poll(10, TimeUnit.SECONDS); assertNotNull(job);
            runtime.drained(job.id); flush(); assertTrue(runtime.snapshot().isNull("active"));
        }
        void capturedAction(String action, JSONObject captured) {
            JSONObject active = captured.optJSONObject("active"), recording = active == null ? null : active.optJSONObject("recording");
            runtime.notificationAction(action, captured.optLong("connectionGeneration"), active == null ? null : active.optString("id"),
                recording == null ? null : recording.optString("id"), captured.optLong("idleTargetRevision"), retainedRevision(captured));
        }
        /** IDs of the agent client actions staged for turn settlement. */
        java.util.Set<?> stagedClientActions() throws Exception { return new java.util.HashSet<>(((java.util.Map<?, ?>) field(field(runtime, "clientActions"), "pending")).keySet()); }
        int queued() throws Exception { return runtime.snapshot().getJSONObject("queue").getInt("count"); }
        void cancelClientSwitch(String cancellation) throws Exception {
            switch (cancellation) {
                case "off": settings(NativeVoiceJson.object("audioMode", "off")); break;
                case "stop": runtime.notificationAction("stop"); break;
                case "disconnect": assertNull(command("disconnect", new JSONObject())); break;
                case "registration": onOwner(runtime::clientDisconnected); break;
                case "service":
                    NativeVoiceRuntimeService service = new NativeVoiceRuntimeService();
                    onOwner(() -> set(runtime, "service", service)); runtime.detached(service); break;
                case "stop_session": onOwner(() -> invoke("stopSession", new Class<?>[0])); break;
                case "manual_target": assertNull(command("setNextRecordingTarget", NativeVoiceJson.object("threadId", target))); break;
                case "manual_missing_target":
                    settings(NativeVoiceJson.object("voiceThreadId", null));
                    assertEquals("voice_target_required", command("startManualListen", new JSONObject())); break;
                case "retarget": assertEquals("recording_changed", command("retargetActiveRecognition", NativeVoiceJson.object("threadId", target))); break;
                case "navigation": foreground(target); foreground(UUID.randomUUID().toString()); break;
                default: throw new AssertionError(cancellation);
            }
            flush();
        }
        void foreground(String threadId) throws Exception {
            runtime.nativeVisibility(true);
            assertNull(command("setForegroundContext", NativeVoiceJson.object("composerAvailable", false, "visible", true, "threadId", threadId)));
        }
        void foregroundComposer(String threadId, boolean available, String mode) throws Exception {
            runtime.nativeVisibility(true);
            assertNull(command("setForegroundContext", NativeVoiceJson.object("visible", true, "threadId", threadId,
                "composerAvailable", available, "composerMode", mode)));
        }
        ComposerWatchdog composerWatchdog() throws Exception {
            ComposerWatchdog watchdog = new ComposerWatchdog();
            onOwner(() -> runtime.setTestComposerSubmissionTiming(watchdog.now::get, watchdog::schedule));
            return watchdog;
        }
        JSONObject composerOfferWithQueuedReply() throws Exception { return composerOfferWithQueuedReply(false); }
        String conversationalHandoff() throws Exception {
            NativeVoiceAudioTest.grant(context, "android.permission.RECORD_AUDIO");
            foregroundComposer(target, true, "queue");
            String capture = recognizing(false);
            onOwner(() -> {
                Object item = field(runtime, "active");
                set(item, "continuous", true); set(item, "listenInputRevision", 0L);
            });
            settings(NativeVoiceJson.object("audioMode", "speak", "announceEvents", false, "readAloud", "messages",
                "autoListen", true, "waitForFirstUpdate", true, "interruptByVoice", true, "startupPreRollMs", 0));
            policy(true, false, "speakThenListen", new JSONArray().put("final"), "turn.progress");
            result(capture, true, "Please check"); flushEvents();
            assertTrue("Interruptions bypass the first update lookup", contexts.isEmpty());
            JSONObject offer = handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
            String id = offer.getString("handoffId");
            assertNull(command("claimComposerHandoff", NativeVoiceJson.object("handoffId", id)));
            assertNull(command("completeComposerHandoff", NativeVoiceJson.object("handoffId", id,
                "outcome", "accepted", "submissionPending", true)));
            return id;
        }
        RecognitionJob openContinuousMic(String thread) throws Exception {
            NativeVoiceAudio.setTestSource(() -> new byte[0]);
            validateClientTarget(thread); validateClientTarget(thread);
            RecognitionJob job = nextRecognition(); job.ready();
            long deadline = android.os.SystemClock.elapsedRealtime() + 5000;
            while (!runtime.snapshot().getString("phase").equals("listening") && android.os.SystemClock.elapsedRealtime() < deadline)
                Thread.sleep(10);
            JSONObject state = runtime.snapshot();
            assertEquals(state.toString(), "listening", state.getString("phase"));
            assertTrue(state.getJSONObject("active").getBoolean("continuous"));
            assertEquals(thread, state.getJSONObject("active").getString("recognitionThreadId"));
            return job;
        }
        SpeechJob nextSpoken(String text) throws Exception {
            SpeechJob job = speech.speechRequests.poll(10, TimeUnit.SECONDS);
            assertNotNull("Expected playback of " + text, job);
            assertEquals(text, job.text);
            return job;
        }
        String prepareContinuousWait() throws Exception {
            String handoff = composerOfferWithQueuedReply(true, true).getString("handoffId");
            assertNull(command("claimComposerHandoff", NativeVoiceJson.object("handoffId", handoff)));
            assertNull(command("completeComposerHandoff", NativeVoiceJson.object("handoffId", handoff,
                "outcome", "accepted", "submissionPending", true)));
            return handoff;
        }
        void settleContinuous(String handoff, String mode) throws Exception {
            assertNull(command("settleComposerSubmission", NativeVoiceJson.object("handoffId", handoff, "admittedMode", mode)));
        }
        void expireFirstUpdate() throws Exception {
            onOwner(() -> invoke("expireFirstUpdate", new Class<?>[]{ NativeVoiceFirstUpdate.class },
                field(field(runtime, "active"), "firstUpdate")));
            flush();
        }
        JSONObject composerOfferWithQueuedReply(boolean continuous) throws Exception {
            return composerOfferWithQueuedReply(continuous, false);
        }
        JSONObject composerOfferWithQueuedReply(boolean continuous, boolean waitForUpdate) throws Exception {
            NativeVoiceAudioTest.grant(context, "android.permission.RECORD_AUDIO");
            foregroundComposer(target, true, "queue"); String capture = recognizing(false);
            if (continuous) onOwner(() -> {
                Object active = field(runtime, "active");
                set(active, "continuous", true); set(active, "listenInputRevision", 0L);
                set(active, "listenSourceTurnId", "unrelated-turn");
            });
            settings(NativeVoiceJson.object("audioMode", "speak", "announceEvents", false, "readAloud", "messages", "autoListen", true,
                "waitForFirstUpdate", waitForUpdate));
            policy(true, false, "speakThenListen", new JSONArray().put("final"), "turn.progress"); holdPlaybackValidation = true;
            receiveReply("Previous answer", true);
            assertEquals("The previous turn completes while recording remains active", 1, queued());
            result(capture, true, "My new message");
            if (waitForUpdate) {
                JSONObject context = inputContext(target);
                NativeVoiceJson.put(context, "sourceTurnId", "unrelated-turn");
                takeClientTarget(target).done(200, context, null);
            }
            flushEvents();
            JSONObject offer = handoffs.poll(10, TimeUnit.SECONDS); assertNotNull(offer);
            return offer;
        }
        void assertComposerPresentationHeld() throws Exception {
            flush();
            assertEquals("The reply must remain queued while the composer submission is pending", 1, queued());
            assertTrue("Freshness cannot be read before the message is accepted", contexts.isEmpty());
            assertTrue(contextTargets.isEmpty()); assertTrue(speech.speechRequests.isEmpty());
            assertTrue("The old turn cannot start automatic follow-up recording", speech.transcriptions.isEmpty());
            assertEquals("The composer is the only sender", 0, inputAttempts.get());
        }
        NativeVoiceHttp.Result start() throws Exception {
            onOwner(() -> invoke("submit", new Class<?>[] { String.class, String.class, String.class, JSONObject.class, boolean.class }, binding, origin, null, entry, false));
            NativeVoiceHttp.Result result = inputs.poll(10, TimeUnit.SECONDS); assertNotNull(result); return result;
        }
        String recognizing(boolean cuesEnabled) throws Exception { return recognizing(cuesEnabled, false); }
        String recognizing(boolean cuesEnabled, boolean defaultHeld) throws Exception {
            return recognizing(cuesEnabled, defaultHeld, false);
        }
        String recognizing(boolean cuesEnabled, boolean defaultHeld, boolean followComposerMode) throws Exception {
            NativeVoiceAudio.setTestCuePlayer((id, kind, gain) -> cues.add(new Cue(id, kind, gain)));
            onOwner(() -> {
                store.removeEntry(binding, mutation);
                Object active = field(runtime, "active"); set(active, "admission", null);
                set(runtime, "originId", UUID.randomUUID().toString()); set(runtime, "sessionStarted", true);
                set(runtime, "settings", NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object(
                    "audioMode", "input", "speechProvider", "server", "speechEndpoint", "http://127.0.0.1:9/v1",
                    "recognitionCues", cuesEnabled, "cueGain", 45, "keepListeningByDefault", defaultHeld, "followComposerMode", followComposerMode)));
                set(runtime, "speechCredential", "fixture-speech-token"); set(runtime, "speech", speech);
                invoke("beginCapture", new Class<?>[] { Class.forName("dev.sedes.local.NativeVoiceRuntime$Active") }, active);
            });
            synthetic = speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(synthetic);
            onOwner(() -> { set(runtime, "phase", "recognizing"); set(field(runtime, "active"), "lastAudioId", synthetic.captureId); invoke("publish", new Class<?>[0]); });
            return synthetic.captureId;
        }
        String automaticRecognizing(boolean cuesEnabled) throws Exception { return automaticRecognizing(cuesEnabled, false); }
        String automaticRecognizing(boolean cuesEnabled, boolean defaultHeld) throws Exception {
            foreground(target);
            String request = recognizing(cuesEnabled);
            settings(NativeVoiceJson.object("keepListeningByDefault", defaultHeld));
            policy(true, false, "speakThenListen");
            onOwner(() -> {
                NativeVoiceSettings settings = (NativeVoiceSettings) field(runtime, "settings");
                String id = UUID.randomUUID().toString();
                NativeVoiceQueue.Item notification = new NativeVoiceQueue.Item(NativeVoiceJson.object(
                    "sourceEventId", id, "userInputRevision", 0, "generation", policyGeneration, "voice", "speakThenListen",
                    "recognitionTarget", NativeVoiceJson.object("threadId", target, "activityToken", "automatic-retry-epoch"),
                    "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", "turn.completed",
                        "occurredAt", "2026-10-04T00:00:00Z", "title", "Completed", "message", "Ready for a reply",
                        "thread", NativeVoiceJson.object("id", target, "title", "Target"))), settings);
                Constructor<?> constructor = Class.forName("dev.sedes.local.NativeVoiceRuntime$Active")
                    .getDeclaredConstructor(NativeVoiceQueue.Item.class, int.class);
                constructor.setAccessible(true);
                Object active = constructor.newInstance(notification, settings.number("speechTextLimit"));
                // Begin after the earlier capture; subsequent audio ownership comes from the real retry path.
                Object previous = field(runtime, "active");
                ((NativeVoiceRecording) field(previous, "recording")).discard();
                set(runtime, "active", active);
                invoke("beginCapture", new Class<?>[] { active.getClass() }, active);
            });
            synthetic = speech.transcriptions.poll(10, TimeUnit.SECONDS); assertNotNull(synthetic);
            onOwner(() -> { set(runtime, "phase", "recognizing"); set(field(runtime, "active"), "lastAudioId", synthetic.captureId); invoke("publish", new Class<?>[0]); });
            return synthetic.captureId;
        }
        void result(String request, boolean success, String text) throws Exception {
            result(request, success, text, false, "");
        }
        void result(String request, boolean success, String text, boolean canceled, String error) throws Exception {
            AtomicReference<Object> pending = new AtomicReference<>();
            onOwner(() -> {
                Object active = field(runtime, "active");
                if (active != null && request.equals(field(active, "captureId"))) pending.set(active);
            });
            if (pending.get() == null) return;
            if (success || (!canceled && error.equals("empty_transcript"))) {
                onOwner(() -> {
                    Object active = pending.get(); NativeVoiceRecording recording = (NativeVoiceRecording) field(active, "recording");
                    if (!(boolean) field(active, "captureStopping")) {
                        ((NativeVoiceCapturePolicy) field(active, "capturePolicy")).accept(captureFrame(1000));
                        assertTrue(recording.accept(captureFrame(1000)));
                        set(active, "endpoint", NativeVoiceCapturePolicy.End.SILENCE);
                        invoke("finishCapture", new Class<?>[] { active.getClass(), NativeVoiceRecording.FinishReason.class }, active, NativeVoiceRecording.FinishReason.AUTOMATIC);
                    }
                });
                runtime.captureEnded(request); synthetic.ready(); awaitCommit(this, synthetic); synthetic.complete(text);
            } else speechFailure(request, "recognition_failed");
            flush();
        }
        void speechFailure(String request, String code) throws Exception {
            onOwner(() -> invoke("speechFailed", new Class<?>[] { String.class, String.class }, request, code)); flush();
        }
        Object invokeResult(String name) throws Exception {
            AtomicReference<Object> result = new AtomicReference<>();
            onOwner(() -> { Method method = NativeVoiceRuntime.class.getDeclaredMethod(name); method.setAccessible(true); result.set(method.invoke(runtime)); });
            return result.get();
        }
        Cue cue(NativeVoiceCue.Kind kind) throws Exception {
            Cue cue = cues.poll(10, TimeUnit.SECONDS); assertNotNull("Expected " + kind + " cue", cue);
            assertEquals(kind, cue.kind); return cue;
        }
        void settings(JSONObject patch) throws Exception {
            assertNull(command("updateSettings", NativeVoiceJson.object("expectedRevision", runtime.snapshot().getLong("settingsRevision"), "patch", patch)));
        }
        String media(String kind) throws Exception {
            String request = recognizing(true);
            onOwner(() -> {
                Object active = field(runtime, "active");
                switch (kind) {
                    case "speech": ((NativeVoiceRecording) field(active, "recording")).discard(); set(active, "recording", null); set(active, "recordingId", null); set(active, "captureId", null); set(active, "ttsId", request); set(runtime, "phase", "speaking"); break;
                    case "capture":
                        NativeVoiceCapturePolicy policy = new NativeVoiceCapturePolicy(30000, 60000, 1200, NativeVoiceEnvironment.Preset.QUIET);
                        policy.accept(captureFrame(1000)); set(active, "capturePolicy", policy);
                        ((NativeVoiceRecording) field(active, "recording")).accept(captureFrame(1000));
                        set(runtime, "phase", "listening"); break;
                    case "start_cue": ((NativeVoiceRecording) field(active, "recording")).discard(); set(active, "recording", null); set(active, "recordingId", null); set(active, "captureId", null); set(active, "cueId", request); set(runtime, "phase", "arming"); break;
                    default: throw new AssertionError(kind);
                }
                invoke("publish", new Class<?>[0]);
            });
            return request;
        }
        void policy(boolean enabled, boolean silenced) throws Exception {
            policy(enabled, silenced, "none");
        }
        void policy(boolean enabled, boolean silenced, String completionVoice) throws Exception {
            policy(enabled, silenced, completionVoice, new JSONArray());
        }
        void policy(boolean enabled, boolean silenced, String completionVoice, JSONArray phases, String... spokenEvents) throws Exception {
            long generation = ++policyGeneration;
            JSONObject delivery = new JSONObject();
            for (String event : NativeVoiceProtocol.EVENTS) NativeVoiceJson.put(delivery, event, NativeVoiceJson.object("script", false, "sendToThread", false,
                "sendToThreadMainOnly", false, "voice", event.equals("turn.completed") ? completionVoice : java.util.Arrays.asList(spokenEvents).contains(event)
                    ? (event.equals("turn.summary_published") || event.equals("automation.started") ? completionVoice : "speak") : "none"));
            JSONObject value = NativeVoiceJson.object("generation", generation, "settings", NativeVoiceJson.object("enabled", enabled, "silenced", silenced,
                "recipientThreadId", null, "allowRecipientVoice", false, "defaultReplyView", "full",
                "revision", generation, "delivery", delivery, "assistantResultPhases", phases, "scriptPath", "", "arguments", new JSONArray(), "timeoutSeconds", 30));
            onOwner(() -> invoke("receive", new Class<?>[] { String.class, JSONObject.class }, "notification_policy", value)); flush();
        }
        void refreshed(NativeVoiceHttp.Result session) throws Exception {
            session.done(200, NativeVoiceJson.object("clientProtocolVersion", BuildConfig.SEDES_CLIENT_PROTOCOL_VERSION,
                "csrfToken", "refreshed-test-token"), null); flush();
        }
        JSONObject receipt(String status) {
            return NativeVoiceJson.object("mutationId", mutation, "threadId", target, "operationId", UUID.randomUUID().toString(),
                "admittedMode", "queue", "currentMode", "queue", "status", status);
        }
        JSONObject submissionReceipt(String mode, String status) {
            JSONObject result = receipt(status);
            NativeVoiceJson.put(result, "admittedMode", mode); NativeVoiceJson.put(result, "currentMode", mode);
            return result;
        }
        String command(String action, JSONObject args) throws Exception {
            JSONObject active = runtime.snapshot().optJSONObject("active"), recording = active == null ? null : active.optJSONObject("recording");
            if ((action.equals("stopCurrentInteraction") || action.equals("skipCurrentPlayback") || action.equals("stopPlayback") || action.equals("recordDuringPlayback")) && !args.has("interactionId"))
                NativeVoiceJson.put(args, "interactionId", active == null ? UUID.randomUUID().toString() : active.optString("id"));
            if (action.equals("retargetActiveRecognition") && !args.has("recordingId")) NativeVoiceJson.put(args, "recordingId", recording == null ? UUID.randomUUID().toString() : recording.optString("id"));
            return commandAtGeneration(action, args, runtime.snapshot().getLong("connectionGeneration"));
        }
        String commandAtGeneration(String action, JSONObject args, long generation) throws Exception {
            CountDownLatch done = new CountDownLatch(1); AtomicReference<String> error = new AtomicReference<>();
            runtime.command(action, args, true, generation, new NativeVoiceRuntime.Reply() {
                public void done(JSONObject state) { done.countDown(); }
                public void failed(String code, String message) { error.set(code); done.countDown(); }
            });
            assertTrue(done.await(10, TimeUnit.SECONDS)); flush(); return error.get();
        }
        void reconnect(String nextIdentity) throws Exception {
            AsyncCommand connection = beginCommand("setConnection", NativeVoiceJson.object("profileId", profile,
                "serverOrigin", origin, "identity", nextIdentity));
            NativeVoiceHttp.Result authentication = authentications.poll(10, TimeUnit.SECONDS); assertNotNull(authentication);
            authentication.done(200, NativeVoiceJson.object("required", false, "authenticated", true, "navigationNamespace", nextIdentity), null); flush();
            NativeVoiceHttp.Result session = sessions.poll(10, TimeUnit.SECONDS); assertNotNull(session); refreshed(session);
            assertNull(connection.await()); flush();
        }
        String credentialAction(String action, String secret, long generation, long revision) throws Exception {
            CountDownLatch done = new CountDownLatch(1); AtomicReference<String> error = new AtomicReference<>();
            runtime.speechCredentialAction(generation, revision, action, secret, new NativeVoiceRuntime.Reply() {
                public void done(JSONObject state) { done.countDown(); }
                public void failed(String code, String message) { error.set(code); done.countDown(); }
            });
            assertTrue(done.await(10, TimeUnit.SECONDS)); flush(); return error.get();
        }
        JSONObject lastError() throws Exception {
            JSONArray errors = runtime.snapshot().getJSONArray("errors"); assertTrue("Expected a reported error", errors.length() > 0);
            return errors.getJSONObject(errors.length() - 1);
        }
        int errors(String code) throws Exception {
            JSONArray errors = runtime.snapshot().getJSONArray("errors"); int count = 0;
            for (int i = 0; i < errors.length(); i++) if (code.equals(errors.getJSONObject(i).getString("code"))) count++;
            return count;
        }
        void assertCancelled() throws Exception {
            assertTrue(new NativeVoiceStore(context).journal(binding).getJSONObject(0).getBoolean("cancelled"));
            assertTrue(runtime.snapshot().isNull("active"));
            assertTrue(runtime.snapshot().getJSONArray("recovery").getJSONObject(0).getBoolean("cancelled"));
        }
        void flush() throws Exception {
            // The actor and journal worker post to each other; drain both boundaries until admission callbacks settle.
            for (int pass = 0; pass < 8; pass++) {
                onOwner(() -> {});
                CountDownLatch written = new CountDownLatch(1); dictations.executor().execute(written::countDown);
                assertTrue(written.await(10, TimeUnit.SECONDS));
            }
            onOwner(() -> {});
        }
        void flushEvents() throws Exception {
            flush(); InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {});
            flush(); InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {});
        }
        void onOwner(Action action) throws Exception {
            CountDownLatch done = new CountDownLatch(1); AtomicReference<Throwable> error = new AtomicReference<>();
            owner.post(() -> { try { action.run(); } catch (Throwable failure) { error.set(failure); } finally { done.countDown(); } });
            assertTrue("Native owner did not finish", done.await(10, TimeUnit.SECONDS));
            if (error.get() != null) throw new AssertionError("Native owner failed", error.get());
        }
        void invoke(String name, Class<?>[] types, Object... args) throws Exception {
            if (name.equals("beginCapture") && args.length == 1) {
                NativeVoiceRecording previous = (NativeVoiceRecording) field(args[0], "recording");
                if (previous != null) previous.discard();
            }
            Method method = NativeVoiceRuntime.class.getDeclaredMethod(name, types); method.setAccessible(true); method.invoke(runtime, args);
        }
        public void close() throws Exception {
            runtime.unobserve(submissionObserver);
            try { onOwner(() -> {
                Object active = field(runtime, "active");
                NativeVoiceRecording recording = active == null ? null : (NativeVoiceRecording) field(active, "recording");
                if (recording != null) recording.discard();
                set(runtime, "active", null); invoke("disconnect", new Class<?>[] { boolean.class }, false);
            }); }
            finally {
                NativeVoiceHttp.setTestTransport(null); NativeVoiceAudio.setTestCuePlayer(null); NativeVoiceAudio.setTestSource(null); owner.getLooper().quitSafely();
                CountDownLatch cleaned = new CountDownLatch(1);
                dictations.executor().execute(() -> { try { dictations.removeProfile(profile); } catch (Exception error) { throw new RuntimeException(error); } finally { cleaned.countDown(); } });
                assertTrue(cleaned.await(10, TimeUnit.SECONDS)); dictations.close();
                store.removeProfile(profile);
                assertFalse(store.directory(binding).exists());
                context.close();
            }
        }
    }
    private static final class SpeechFake extends NativeSpeechTransport {
        final BlockingQueue<SpeechJob> speechRequests = new LinkedBlockingQueue<>();
        final BlockingQueue<RecognitionJob> transcriptions = new LinkedBlockingQueue<>();
        NativeVoiceRuntime runtime;
        final AtomicInteger closeCalls = new AtomicInteger();
        SpeechFake() { super(new Config("http://127.0.0.1:9/v1", null, "fixture-stt", "fixture-tts", "fixture-voice", 1), android.os.SystemClock::elapsedRealtime); }
        @Override Request speak(String id, String text, SpeechListener listener) {
            SpeechJob job = new SpeechJob(id, text, listener); speechRequests.add(job); return job;
        }
        @Override RecognitionSession openRecognition(String id, NativeSpeechCapabilities capabilities, long timeout, RecognitionListener listener) {
            RecognitionJob job = new RecognitionJob(id, listener); job.resultTimeout = timeout;
            try { job.captureId = (String) field(field(runtime, "active"), "captureId"); }
            catch (Exception error) { throw new AssertionError(error); }
            transcriptions.add(job); return job;
        }
        @Override public void close() { closeCalls.incrementAndGet(); }
    }
    /** Holds real discovery responses so settings edits can race a live OkHttp callback deterministically. */
    private static final class CatalogPeer implements AutoCloseable {
        final ServerSocket server = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        final BlockingQueue<CountDownLatch> responses = new LinkedBlockingQueue<>();
        final java.util.concurrent.CopyOnWriteArrayList<CountDownLatch> holds = new java.util.concurrent.CopyOnWriteArrayList<>();
        final AtomicInteger requests = new AtomicInteger();
        final AtomicReference<Throwable> failure = new AtomicReference<>();
        volatile Socket active;
        volatile int status = 200;
        volatile boolean malformed;
        CatalogPeer(String expectedCredential) throws Exception {
            Thread thread = new Thread(() -> {
                while (!server.isClosed()) {
                    try (Socket socket = server.accept()) {
                        active = socket; socket.setSoTimeout(10000);
                        BufferedReader input = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
                        assertEquals("GET /v1/audio/capabilities HTTP/1.1", input.readLine());
                        boolean authorized = false;
                        for (String line = input.readLine(); line != null && !line.isEmpty(); line = input.readLine())
                            if (line.equals("Authorization: Bearer " + expectedCredential)) authorized = true;
                        assertTrue("Discovery request omitted its stored credential", authorized);
                        CountDownLatch release = new CountDownLatch(1); holds.add(release); requests.incrementAndGet(); responses.add(release);
                        if (!release.await(15, TimeUnit.SECONDS)) throw new AssertionError("Discovery response was never released");
                        JSONObject listing = NativeVoiceJson.object("object", "list", "data", new JSONArray()
                            .put(NativeVoiceJson.object("id", "fixture-stt", "task", "transcription", "realtime",
                                NativeSpeechCapabilities.server("fixture-stt", NativeVoiceJson.object(
                                    "max_buffer_bytes", 2880000, "max_message_bytes", 1048576, "max_output_bytes", 1048576,
                                    "idle_timeout_seconds", 60, "max_session_seconds", 3600)).realtime()))
                            .put(NativeVoiceJson.object("id", "gpt-4o-mini-tts", "task", "speech", "voices", new JSONArray().put(NativeVoiceJson.object("id", "first-voice"))))
                            .put(NativeVoiceJson.object("id", "second-tts", "task", "speech", "voices", new JSONArray().put(NativeVoiceJson.object("id", "second-voice")))));
                        byte[] body = (malformed ? "{}" : listing.toString()).getBytes(StandardCharsets.UTF_8);
                        socket.getOutputStream().write(("HTTP/1.1 " + status + " Response\r\nContent-Type: application/json\r\nContent-Length: " + body.length +
                            "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                        socket.getOutputStream().write(body); socket.getOutputStream().flush();
                    } catch (Throwable error) { if (!server.isClosed()) { failure.set(error); break; } }
                    finally { active = null; }
                }
            }, "speech-catalog-runtime-test");
            thread.setDaemon(true); thread.start();
        }
        String endpoint() { return "http://127.0.0.1:" + server.getLocalPort() + "/v1"; }
        CountDownLatch next() throws Exception {
            CountDownLatch response = responses.poll(10, TimeUnit.SECONDS);
            if (failure.get() != null) throw new AssertionError("Discovery fixture failed", failure.get());
            assertNotNull("Expected a model discovery request", response); return response;
        }
        void assertNoFurtherRequests(int expectedCount) throws Exception {
            assertNull("Unexpected additional discovery request", responses.poll(250, TimeUnit.MILLISECONDS));
            if (failure.get() != null) throw new AssertionError("Unexpected discovery traffic", failure.get());
            assertEquals(expectedCount, requests.get());
        }
        public void close() throws Exception {
            server.close();
            for (CountDownLatch hold : holds) hold.countDown();
            Socket socket = active; if (socket != null) socket.close();
        }
    }
    private static final class SpeechJob implements NativeSpeechTransport.Request {
        final String id, text;
        final NativeSpeechTransport.SpeechListener listener;
        boolean cancelled;
        SpeechJob(String id, String text, NativeSpeechTransport.SpeechListener listener) { this.id = id; this.text = text; this.listener = listener; }
        public void cancel() { cancelled = true; }
    }
    private static final class RecognitionJob implements NativeSpeechTransport.RecognitionSession {
        final String id;
        String captureId;
        final NativeSpeechTransport.RecognitionListener listener;
        volatile boolean cancelled;
        volatile int commits, bytes;
        volatile String attemptId, itemId;
        long resultTimeout;
        RecognitionJob(String id, NativeSpeechTransport.RecognitionListener listener) { this.id = id; this.listener = listener; }
        public NativeSpeechTransport.SendResult append(String attemptId, byte[] pcm) {
            this.attemptId = attemptId; bytes += pcm.length; return NativeSpeechTransport.SendResult.ACCEPTED;
        }
        public NativeSpeechTransport.SendResult commit(String attemptId) {
            this.attemptId = attemptId; itemId = "item-" + commits; commits++;
            listener.committed(id, attemptId, itemId); return NativeSpeechTransport.SendResult.ACCEPTED;
        }
        public void cancel() { cancelled = true; }
        public boolean ended() { return cancelled; }
        public long deadlineMs() { return android.os.SystemClock.elapsedRealtime() + 3600000; }
        public boolean canAssign(long durationMs) { return !cancelled; }
        void ready() { listener.ready(id, deadlineMs()); }
        void complete(String text) { listener.completed(id, attemptId, itemId, text); }
    }
    private static byte[] captureFrame(int amplitude) {
        byte[] bytes = new byte[4800];
        for (int i = 0; i < bytes.length; i += 2) { bytes[i] = (byte) amplitude; bytes[i + 1] = (byte) (amplitude >> 8); }
        return bytes;
    }
    private static void discover(Fixture fixture, CatalogPeer peer) throws Exception {
        CountDownLatch done = new CountDownLatch(1); AtomicReference<String> error = new AtomicReference<>();
        fixture.runtime.command("refreshSpeechCatalog", NativeVoiceJson.object("force", true), false, new NativeVoiceRuntime.Reply() {
            public void done(JSONObject value) { done.countDown(); }
            public void failed(String code, String message) { error.set(code); done.countDown(); }
        });
        CountDownLatch response = peer.next();
        assertTrue("Refresh must return while metadata is loading", done.await(1, TimeUnit.SECONDS)); assertNull(error.get());
        response.countDown(); awaitCatalog(fixture);
    }
    private static void awaitCatalog(Fixture fixture) throws Exception {
        awaitCatalogStatus(fixture, "ready");
    }
    private static void awaitCatalogStatus(Fixture fixture, String expected) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 10000;
        while (fixture.runtime.snapshot().getJSONObject("speech").getString("catalogStatus").equals("loading") &&
            android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
        fixture.flush(); assertEquals(expected, fixture.runtime.snapshot().getJSONObject("speech").getString("catalogStatus"));
    }
    private static void awaitCommit(Fixture fixture, RecognitionJob request) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 10000;
        while (request.commits == 0 && android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
        fixture.flush(); assertEquals("Local capture never committed: " + fixture.runtime.snapshot(), 1, request.commits);
    }
    private static Object fixtureField(Object target, String name) {
        try { return field(target, name); } catch (Exception error) { throw new AssertionError(error); }
    }
    private static Object field(Object target, String name) throws Exception {
        Field field = target.getClass().getDeclaredField(name); field.setAccessible(true); return field.get(target);
    }
    private static String hash(String text) throws Exception {
        byte[] bytes = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
        StringBuilder result = new StringBuilder();
        for (byte value : bytes) result.append(String.format(java.util.Locale.ROOT, "%02x", value & 255));
        return result.toString();
    }
    private static void set(Object target, String name, Object value) throws Exception {
        Field field = target.getClass().getDeclaredField(name); field.setAccessible(true); field.set(target, value);
    }
}
