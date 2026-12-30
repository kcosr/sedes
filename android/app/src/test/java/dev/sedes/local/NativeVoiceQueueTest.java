package dev.sedes.local;

import static org.junit.Assert.*;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;

public class NativeVoiceQueueTest {
    private NativeVoiceSettings settings(String mode) {
        return NativeVoiceSettings.defaults().patch(0, NativeVoiceJson.object("audioMode", mode));
    }
    private JSONObject envelope(String id, String event, String text, String subject) {
        JSONObject result = NativeVoiceJson.object("sourceEventId", id, "generation", 1, "voice", "speakThenListen",
            "recognitionTarget", NativeVoiceJson.object("threadId", "thread-a", "activityToken", "epoch-1"),
            "payload", NativeVoiceJson.object("schemaVersion", 6, "notificationId", id, "event", event,
                "occurredAt", "2026-10-03T00:00:00Z", "title", "Completed", "message", "Workspace: Example",
                "thread", NativeVoiceJson.object("id", "thread-a", "title", "Thread A"),
                "assistantResult", NativeVoiceJson.object("final", NativeVoiceJson.object("text", text))));
        if (subject != null) NativeVoiceJson.put(result, "subjectId", subject);
        if (event.equals("turn.progress")) NativeVoiceJson.put(result, "progressParkRevision", 0);
        if (event.startsWith("turn.")) NativeVoiceJson.put(result, "userInputRevision", 0);
        if (event.equals("turn.progress") || event.equals("turn.partial") || event.endsWith(".requested")) NativeVoiceJson.put(result, "voice", "speak");
        if (event.equals("turn.progress") || event.equals("turn.partial")) NativeVoiceJson.put(result.optJSONObject("payload"), "progress",
            NativeVoiceJson.object("itemId", id, "phase", event.equals("turn.partial") ? "partial" : "provisional", "text", text));
        return result;
    }
    @Test public void onlySpokenReplyContentIsInterruptible() {
        NativeVoiceSettings speak = settings("speak");
        NativeVoiceSettings announcements = speak.patch(1, NativeVoiceJson.object("readAloud", "none"));
        for (String event : new String[]{"turn.progress", "turn.partial", "turn.completed"}) {
            JSONObject frame = envelope(event, event, "Answer", null);
            assertTrue(new NativeVoiceQueue.Item(frame, speak).interruptible(speak));
            assertFalse(new NativeVoiceQueue.Item(frame, announcements).interruptible(announcements));
        }
        JSONObject empty = envelope("empty", "turn.completed", "Unused", null);
        empty.optJSONObject("payload").remove("assistantResult");
        assertFalse(new NativeVoiceQueue.Item(empty, speak).interruptible(speak));
        assertFalse(new NativeVoiceQueue.Item(envelope("admin", "approval.requested", "Read me", null), speak).interruptible(speak));
        JSONObject replay = NativeVoiceJson.object("threadId", "thread-a", "turnId", "turn-1", "variant", "full", "text", "Replay");
        assertFalse(NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(replay), null, speak).interruptible(speak));
    }
    @Test public void inputModeSilencesEveryNotificationWithOnlyEligibleCompletionFollowup() {
        NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(envelope("one", "turn.completed", "Answer", null), settings("input"));
        assertEquals("", item.speech); assertTrue(item.followUp);
        for (String event : new String[] { "turn.progress", "turn.partial", "turn.failed", "turn.interrupted", "thread.woke",
            "automation.started", "automation.failed", "approval.requested", "input.requested", "question.requested" }) {
            NativeVoiceQueue.Item notice = new NativeVoiceQueue.Item(envelope(event, event, "Do not read this", null), settings("input"));
            assertEquals(event, "", notice.speech); assertFalse(event, notice.followUp);
        }
        JSONObject completion = envelope("two", "turn.completed", "Answer", null);
        assertFalse(new NativeVoiceQueue.Item(completion, settings("input").patch(1, NativeVoiceJson.object("autoListen", false))).followUp);
        NativeVoiceJson.put(completion, "voice", "speak");
        assertFalse(new NativeVoiceQueue.Item(completion, settings("input")).followUp);
    }
    @Test public void audibleCountExcludesSilentListenButIncludesReplaysRegardlessOfMode() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceSettings input = settings("input");
        assertTrue(queue.add(new NativeVoiceQueue.Item(envelope("listen", "turn.completed", "New", null), input)));
        JSONObject request = NativeVoiceJson.object("threadId", "thread-a", "turnId", "turn-1", "variant", "full", "text", "Replay");
        assertTrue(queue.addReplay(NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(request), null, input)));
        assertEquals(2, queue.state().optInt("count"));
        assertEquals(1, queue.state().optInt("audibleCount"));
        queue.reconfigure(settings("speak")); assertEquals(2, queue.state().optInt("audibleCount"));
        queue.reconfigure(input); assertEquals(1, queue.state().optInt("audibleCount"));
        assertTrue(queue.take().followUp);
        assertEquals(1, queue.state().optInt("audibleCount"));
        assertTrue(queue.take().isReplay());
        assertEquals(0, queue.state().optInt("audibleCount"));
    }
    @Test public void waitingForFirstUpdateRequiresSpokenProgressAndAnAllowedThread() {
        NativeVoiceSettings defaults = settings("speak");
        JSONObject progress = NativeVoiceJson.object("voice", "speak");
        JSONObject policy = NativeVoiceJson.object("enabled", true, "silenced", false, "delivery", NativeVoiceJson.object("turn.progress", progress));
        assertFalse(NativeVoiceFirstUpdate.enabled(defaults, policy, "a"));
        NativeVoiceSettings enabled = defaults.patch(1, NativeVoiceJson.object("waitForFirstUpdate", true, "autoListen", false));
        assertTrue(NativeVoiceFirstUpdate.enabled(enabled, policy, "a"));
        assertFalse(NativeVoiceFirstUpdate.enabled(enabled, null, "a"));
        for (JSONObject patch : new JSONObject[] {
            NativeVoiceJson.object("audioMode", "input"), NativeVoiceJson.object("readAloud", "none"),
            NativeVoiceJson.object("readAloud", "summaries"), NativeVoiceJson.object("onlyVoiceThread", true, "voiceThreadId", "b")
        }) assertFalse(NativeVoiceFirstUpdate.enabled(enabled.patch(2, patch), policy, "a"));
        NativeVoiceJson.put(policy, "silenced", true); assertFalse(NativeVoiceFirstUpdate.enabled(enabled, policy, "a"));
        NativeVoiceJson.put(policy, "silenced", false);
        NativeVoiceJson.put(progress, "voice", "none"); assertFalse(NativeVoiceFirstUpdate.enabled(enabled, policy, "a"));
    }
    @Test public void firstUpdateSelectsOnlyTheMatchingNewTurnWithoutReorderingPendingItems() {
        NativeVoiceFirstUpdate wait = new NativeVoiceFirstUpdate("thread-a", "A", 3, "old-turn", "this-device");
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceSettings voice = settings("speak");
        for (String id : new String[] { "old-turn", "old-revision", "other-device", "other-thread", "partial", "new", "final" }) {
            JSONObject frame = envelope(id, id.equals("final") ? "turn.completed" : id.equals("partial") ? "turn.partial" : "turn.progress", id, null);
            JSONObject payload = frame.optJSONObject("payload");
            NativeVoiceJson.put(payload, "turn", NativeVoiceJson.object("id", id));
            NativeVoiceJson.put(frame, "userInputRevision", id.equals("old-revision") ? 3 : 4);
            if (!id.equals("final")) NativeVoiceJson.put(frame, "origin", NativeVoiceJson.object("clientId", id.equals("other-device") ? "elsewhere" : "this-device"));
            if (id.equals("other-thread")) {
                NativeVoiceJson.put(payload.optJSONObject("thread"), "id", "thread-b");
                frame.remove("recognitionTarget");
            }
            assertTrue(queue.add(new NativeVoiceQueue.Item(frame, voice)));
        }
        int before = queue.bytes(); NativeVoiceQueue.Item next = queue.takeFirstUpdate(wait);
        assertEquals("new", next.id); assertEquals(before - next.bytes, queue.bytes());
        assertTrue(wait.current(next, NativeVoiceJson.object("userInputRevision", 4)));
        assertTrue(wait.current(next, NativeVoiceJson.object("userInputRevision", 4, "sourceTurnId", "new")));
        assertFalse(wait.current(next, NativeVoiceJson.object("userInputRevision", 5, "sourceTurnId", "new")));
        assertFalse(wait.current(next, NativeVoiceJson.object("userInputRevision", 4, "sourceTurnId", "other")));
        assertEquals("final", queue.takeFirstUpdate(wait).id);
        assertNull(queue.takeFirstUpdate(wait)); assertEquals(5, queue.state().optInt("audibleCount"));
        for (String id : new String[] { "old-turn", "old-revision", "other-device", "other-thread", "partial" })
            assertEquals(id, queue.take().id);
        assertEquals(0, queue.bytes());
    }
    @Test public void silentCompletionButNotSilentProgressEndsTheFirstUpdateWait() {
        NativeVoiceFirstUpdate wait = new NativeVoiceFirstUpdate("thread-a", "A", 0, "previous", "this-device");
        NativeVoiceSettings voice = settings("speak").patch(1, NativeVoiceJson.object("announceEvents", false, "autoListen", false));
        for (String event : new String[]{"turn.progress", "turn.completed"}) {
            JSONObject frame = envelope("silent", event, " \u200b", null);
            NativeVoiceJson.put(frame.optJSONObject("payload"), "turn", NativeVoiceJson.object("id", "new-turn"));
            assertFalse(wait.matches(new NativeVoiceQueue.Item(frame, voice)));
            NativeVoiceJson.put(frame, "userInputRevision", 1);
            NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(frame, voice);
            assertFalse(item.audible());
            assertEquals(event.equals("turn.completed"), wait.matches(item));
        }
    }
    @Test public void summaryAnnouncementsBodiesAndListeningAreIndependent() {
        JSONObject source = envelope("summary", "turn.summary_published", "", null);
        JSONObject payload = source.optJSONObject("payload");
        payload.remove("assistantResult");
        NativeVoiceJson.put(payload, "turn", NativeVoiceJson.object("id", "turn-1"));
        NativeVoiceJson.put(payload, "title", "Summary ready");
        NativeVoiceJson.put(payload, "message", "Thread A");
        NativeVoiceJson.put(payload, "summaryText", "Short **answer**.");
        for (String body : new String[]{"none", "messages", "summaries"}) for (boolean announce : new boolean[]{false, true}) {
            NativeVoiceSettings selected = settings("speak").patch(1, NativeVoiceJson.object("readAloud", body, "announceEvents", announce));
            NativeVoiceQueue.Item summary = new NativeVoiceQueue.Item(source, selected);
            String expected = announce ? "Summary ready\n\nThread A" : "";
            if (body.equals("summaries")) expected += (announce ? "\n\n" : "") + "Short answer.";
            assertEquals(expected, summary.speech);
            assertEquals(body.equals("summaries"), summary.followUp);
            for (String event : new String[]{"turn.completed", "turn.failed", "turn.interrupted"}) {
                NativeVoiceQueue.Item terminal = new NativeVoiceQueue.Item(envelope("terminal", event, "Full reply", null), selected);
                assertEquals(!body.equals("summaries"), terminal.followUp);
                if (body.equals("summaries")) assertFalse(terminal.speech.contains("Full reply"));
            }
        }
        NativeVoiceSettings summaries = settings("speak").patch(1, NativeVoiceJson.object("readAloud", "summaries"));
        NativeVoiceJson.put(payload, "title", "Reply ready");
        NativeVoiceJson.put(payload, "summaryText", "Original reply.");
        assertEquals("Reply ready\n\nThread A\n\nOriginal reply.", new NativeVoiceQueue.Item(source, summaries).speech);
        NativeVoiceJson.put(payload, "summaryText", "---");
        assertFalse("An announcement without a speakable summary cannot start listening", new NativeVoiceQueue.Item(source, summaries).followUp);
        NativeVoiceQueue.Item input = new NativeVoiceQueue.Item(source, settings("input"));
        assertEquals("", input.speech); assertFalse(input.followUp);
        JSONObject current = NativeVoiceJson.object("authority", "current", "runState", "idle", "userInputRevision", 0, "sourceTurnId", "turn-1");
        assertTrue(input.summarySourceCurrent(current));
        NativeVoiceJson.put(current, "runState", "failed");
        assertTrue("The exact settled failed turn can present its summary", input.summarySourceCurrent(current));
        NativeVoiceJson.put(current, "automaticListenEligible", false);
        assertFalse("Failed settlement alone cannot authorize microphone input", NativeVoiceRuntime.automaticContextCurrent(input, current));
        for (Object[] changed : new Object[][]{{"authority","unavailable"},{"runState","running"},{"sourceTurnId","new-agent-turn"},{"userInputRevision",1}}) {
            JSONObject stale = NativeVoiceJson.copy(current); NativeVoiceJson.put(stale, (String)changed[0], changed[1]);
            assertFalse(input.summarySourceCurrent(stale));
        }
    }

    @Test public void threadOverrideSelectsOneFinalAnswerInSummariesModeAndRequiresAudibleBodyForListening() {
        NativeVoiceSettings device = settings("speak").patch(1, NativeVoiceJson.object("readAloud", "summaries", "announceEvents", true));
        JSONObject source = envelope("reply", "turn.completed", "", null);
        JSONObject result = NativeVoiceJson.object("provisional", text("Progress"), "partial", text("Partial"),
            "unclassified", text("Fallback"), "final", text("**Final**"));
        NativeVoiceJson.put(source.optJSONObject("payload"), "assistantResult", result);
        String preamble = "Completed\n\nWorkspace: Example";
        assertEquals(preamble, new NativeVoiceQueue.Item(source, device).speech);
        JSONObject override = NativeVoiceJson.object("readAloud", "messages", "announceEvents", false);
        NativeVoiceJson.put(source, "playbackOverride", override);
        NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(source, device);
        assertEquals("Final", item.speech); assertTrue(item.followUp); assertTrue(item.requiresBodyDrain());

        NativeVoiceJson.put(override, "announceEvents", true);
        NativeVoiceJson.put(result.optJSONObject("final"), "truncation", NativeVoiceJson.object("truncated", true, "retainedBytes", 9, "reason", "byte_limit"));
        item = new NativeVoiceQueue.Item(source, device);
        assertEquals(preamble + "\n\nFinal\n\nThe remaining response was truncated.", item.speech);
        List<String> chunks = NativeVoiceQueue.chunks(item.speech, 10);
        assertTrue(item.listenBodyChunk(chunks) < chunks.size() - 1);

        NativeVoiceJson.put(override, "announceEvents", false);
        NativeVoiceJson.put(result, "final", text("---"));
        assertEquals("Fallback", new NativeVoiceQueue.Item(source, device).speech);
        result.remove("final"); assertEquals("Fallback", new NativeVoiceQueue.Item(source, device).speech);
        result.remove("unclassified");
        item = new NativeVoiceQueue.Item(source, device); assertEquals("", item.speech); assertFalse(item.followUp);

        NativeVoiceJson.put(result, "final", text("Answer"));
        NativeVoiceJson.put(source, "voice", "speak");
        item = new NativeVoiceQueue.Item(source, device); assertEquals("Answer", item.speech); assertFalse(item.followUp);
        assertEquals("", new NativeVoiceQueue.Item(source, settings("off")).speech);
        assertEquals("", new NativeVoiceQueue.Item(source, settings("input")).speech);
        assertFalse(new NativeVoiceQueue.Item(source, settings("input")).followUp);
        NativeVoiceJson.put(source, "voice", "speakThenListen");
        assertTrue(new NativeVoiceQueue.Item(source, settings("input")).followUp);
        assertFalse(new NativeVoiceQueue.Item(source, settings("off")).followUp);
    }

    @Test public void serverOverrideCanMuteOrAnnounceCompletionsAndReadOnlySummaryPublications() {
        NativeVoiceSettings device = settings("speak");
        JSONObject completed = envelope("one", "turn.completed", "Body", null);
        JSONObject summary = envelope("two", "turn.summary_published", "", null);
        JSONObject payload = summary.optJSONObject("payload"); payload.remove("assistantResult");
        NativeVoiceJson.put(payload, "turn", NativeVoiceJson.object("id", "t"));
        NativeVoiceJson.put(payload, "summaryText", "Shorter");
        for (String read : new String[]{"none", "summaries", "messages"}) for (boolean announce : new boolean[]{false,true}) {
            JSONObject override = NativeVoiceJson.object("readAloud", read, "announceEvents", announce);
            NativeVoiceJson.put(completed, "playbackOverride", override); NativeVoiceJson.put(summary, "playbackOverride", override);
            String prefix = announce ? "Completed\n\nWorkspace: Example" : "";
            String separator = announce ? "\n\n" : "";
            NativeVoiceQueue.Item completion = new NativeVoiceQueue.Item(completed, device);
            NativeVoiceQueue.Item publication = new NativeVoiceQueue.Item(summary, device);
            assertEquals(prefix + (read.equals("messages") ? separator + "Body" : ""), completion.speech);
            assertEquals(prefix + (read.equals("summaries") ? separator + "Shorter" : ""), publication.speech);
            assertEquals(read.equals("messages") || read.equals("none") && announce, completion.followUp);
            assertEquals(read.equals("summaries"), publication.followUp);
        }
    }

    @Test public void validatesOverrideScopeAndRebuildsPendingItemFromCapturedOverride() {
        NativeVoiceSettings device = settings("speak");
        JSONObject source = envelope("override", "turn.completed", "Body", null);
        for (Object invalid : new Object[]{JSONObject.NULL, false, new JSONObject(),
            NativeVoiceJson.object("readAloud","other","announceEvents",true),
            NativeVoiceJson.object("readAloud","none","announceEvents","false"),
            NativeVoiceJson.object("readAloud","none","announceEvents",false,"extra",true)}) {
            NativeVoiceJson.put(source, "playbackOverride", invalid);
            assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(source, device));
        }
        NativeVoiceJson.put(source, "playbackOverride", NativeVoiceJson.object("readAloud", "messages", "announceEvents", false));
        NativeVoiceQueue queue = new NativeVoiceQueue(); assertTrue(queue.add(new NativeVoiceQueue.Item(source, device)));
        queue.reconfigure(device.patch(1, NativeVoiceJson.object("readAloud", "none", "announceEvents", true)));
        assertEquals("Body", queue.take().speech);
        source.optJSONObject("payload").remove("thread");
        assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(source, device));
    }

    @Test public void changingThreadPlaybackInvalidatesOnlyTheAffectedAutomaticItems() {
        NativeVoiceSettings prefs = settings("speak");
        for (String edit : new String[]{"thread-a", null}) {
            NativeVoiceQueue queue = new NativeVoiceQueue();
            JSONObject frame = envelope("overridden", "turn.completed", "A", null);
            NativeVoiceJson.put(frame, "playbackOverride", NativeVoiceJson.object("readAloud", "messages", "announceEvents", false));
            assertTrue(queue.add(new NativeVoiceQueue.Item(frame, prefs)));
            frame.remove("playbackOverride"); NativeVoiceJson.put(frame, "sourceEventId", "inherited-a");
            assertTrue(queue.add(new NativeVoiceQueue.Item(frame, prefs)));
            NativeVoiceJson.put(frame.optJSONObject("payload").optJSONObject("thread"), "id", "thread-b");
            frame.remove("recognitionTarget"); NativeVoiceJson.put(frame, "sourceEventId", "inherited-b");
            assertTrue(queue.add(new NativeVoiceQueue.Item(frame, prefs)));
            NativeVoiceQueue.Item manual = NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(
                NativeVoiceJson.object("threadId", "thread-a", "turnId", "turn-one", "variant", "full", "text", "Manual")), null, prefs);
            assertTrue(queue.addReplay(manual));
            queue.discardPlayback(edit);
            if (edit == null) assertEquals("inherited-a", queue.take().id);
            assertEquals("inherited-b", queue.take().id); assertSame(manual, queue.take()); assertNull(queue.take());
        }
    }

    @Test public void deferredSourceControlRemovesOnlyMatchingAutomaticSummaries() {
        NativeVoiceSettings prefs = settings("speak").patch(1, NativeVoiceJson.object("announceEvents", false, "readAloud", "summaries"));
        NativeVoiceQueue queue = new NativeVoiceQueue();
        JSONObject source = envelope("one", "turn.summary_published", "", null), payload = source.optJSONObject("payload");
        payload.remove("assistantResult"); NativeVoiceJson.put(payload, "summaryText", "Summary"); NativeVoiceJson.put(payload, "turn", NativeVoiceJson.object("id", "first"));
        NativeVoiceQueue.Item first = new NativeVoiceQueue.Item(source, prefs); assertTrue(queue.add(first));
        NativeVoiceJson.put(payload.optJSONObject("turn"), "id", "other");
        NativeVoiceJson.put(source, "sourceEventId", "two"); NativeVoiceQueue.Item otherTurn = new NativeVoiceQueue.Item(source, prefs); assertTrue(queue.add(otherTurn));
        NativeVoiceJson.put(payload.optJSONObject("turn"), "id", "first"); NativeVoiceJson.put(payload.optJSONObject("thread"), "id", "thread-b");
        source.remove("recognitionTarget"); NativeVoiceJson.put(source, "sourceEventId", "three");
        NativeVoiceQueue.Item otherThread = new NativeVoiceQueue.Item(source, prefs); assertTrue(queue.add(otherThread));
        JSONObject manual = NativeVoiceJson.object("variant", "summary", "text", "Manual summary", "revision", 1, "threadId", "thread-a", "turnId", "first");
        NativeVoiceQueue.Item replay = NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(manual), null, prefs); assertTrue(queue.addReplay(replay));
        int before = queue.bytes();
        assertTrue(queue.discardSourceSummaries("thread-a", "first")); assertEquals(before - first.bytes, queue.bytes());
        assertFalse(queue.add(first)); assertFalse(queue.discardSourceSummaries("thread-a", "first"));
        assertEquals(otherTurn.id, queue.take().id); assertEquals(otherThread.id, queue.take().id); assertEquals(replay.id, queue.take().id);
    }

    @Test public void displayedReplaysRetainEachVariantAndSummaryRevision() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceSettings prefs = settings("input");
        JSONObject full = NativeVoiceJson.object("threadId", "thread-a", "turnId", "turn-1", "variant", "full", "text", "Full answer.");
        JSONObject summary = NativeVoiceJson.copy(full);
        NativeVoiceJson.put(summary, "variant", "summary"); NativeVoiceJson.put(summary, "revision", 1); NativeVoiceJson.put(summary, "text", "Short.");
        assertTrue(queue.addReplay(NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(full), null, prefs)));
        assertTrue(queue.addReplay(NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(summary), null, prefs)));
        assertFalse(queue.addReplay(NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(summary), null, prefs)));
        NativeVoiceJson.put(summary, "revision", 2);
        assertTrue(queue.addReplay(NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(summary), null, prefs)));
        assertEquals("Full answer.", queue.take().speech); assertEquals("Short.", queue.take().speech);
        String formatted = "[Read](https://example.test/" + "x".repeat(2048) + ")";
        NativeVoiceJson.put(full, "text", formatted);
        NativeVoiceQueue.Item item = NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(full), null, prefs);
        assertEquals("Read", item.speech); assertEquals(NativeVoiceJson.bytes(formatted), item.bytes);
        NativeVoiceJson.put(full, "text", "漢".repeat(21_845) + "x");
        NativeVoiceQueue.Item complete = NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(full), null, prefs);
        NativeVoiceJson.put(full, "truncated", true);
        NativeVoiceQueue.Item truncated = NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(full), null, prefs);
        assertTrue(truncated.speech.endsWith("The remaining response was truncated."));
        assertFalse(truncated.sameReplay(complete));
        assertTrue(truncated.sameReplay(NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(full), null, prefs)));
        NativeVoiceJson.put(full, "truncated", false); assertThrows(IllegalArgumentException.class, () -> NativeVoiceQueue.replayRequest(full));
        full.remove("truncated"); NativeVoiceJson.put(full, "text", "漢".repeat(21_846));
        assertEquals("invalid_text", assertThrows(IllegalArgumentException.class, () -> NativeVoiceQueue.replayRequest(full)).getMessage());
    }

    @Test public void turnWatermarkIsRequiredSafeAndRetainedThroughSettingsRebuilds() {
        for (String event : new String[] { "turn.progress", "turn.partial", "turn.completed", "turn.failed", "turn.interrupted" }) {
            JSONObject source = envelope("fresh", event, "Reply", null);
            NativeVoiceJson.put(source, "userInputRevision", 9007199254740991L);
            NativeVoiceQueue.Item notice = new NativeVoiceQueue.Item(source, settings("speak"));
            assertEquals(9007199254740991L, notice.userInputRevision);
            assertEquals(notice.userInputRevision, notice.rebuild(settings("input")).userInputRevision);
            source.remove("userInputRevision");
            assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(source, settings("speak")));
            for (Object invalid : new Object[] { JSONObject.NULL, "1", -1, .5, 9007199254740992L }) {
                NativeVoiceJson.put(source, "userInputRevision", invalid);
                assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(source, settings("speak")));
            }
        }
        JSONObject other = envelope("attention", "automation.started", "Started", null);
        NativeVoiceJson.put(other, "userInputRevision", 0);
        assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(other, settings("speak")));
    }
    @Test public void turnRecognitionMustShareItsSourceThreadButAttentionMayUseAnotherThread() {
        JSONObject turn = envelope("completion", "turn.completed", "Reply", null);
        NativeVoiceJson.put(turn.optJSONObject("recognitionTarget"), "threadId", "thread-b");
        assertEquals("invalid_recognitionTarget", assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(turn, settings("speak"))).getMessage());
        JSONObject attention = envelope("automation", "automation.started", "Started", null);
        NativeVoiceJson.put(attention.optJSONObject("recognitionTarget"), "threadId", "thread-b");
        assertEquals("thread-b", new NativeVoiceQueue.Item(attention, settings("speak")).targetId());
    }
    @Test public void speechSupersessionTracksOnlyLaterUserAdmissionAndNeverReplaysOrAttention() {
        JSONObject source = envelope("completion", "turn.completed", "Reply", null); NativeVoiceJson.put(source, "userInputRevision", 7);
        NativeVoiceQueue.Item notice = new NativeVoiceQueue.Item(source, settings("speak"));
        JSONObject context = NativeVoiceJson.object("userInputRevision", 7, "activityToken", "changed-by-runtime", "automaticListenEligible", false);
        assertFalse(notice.supersededByInput(context));
        NativeVoiceJson.put(context, "userInputRevision", 8); assertTrue(notice.supersededByInput(context));
        NativeVoiceJson.put(context, "userInputRevision", 6); assertFalse(notice.supersededByInput(context));
        NativeVoiceJson.put(context, "userInputRevision", 99);
        assertFalse(new NativeVoiceQueue.Item(envelope("attention", "thread.woke", "Wake", null), settings("speak")).supersededByInput(context));
        assertFalse(replay("historical", "Read again", settings("speak")).supersededByInput(context));
    }
    @Test public void parkedProgressDiscardsOnlyOlderUpdatesOnThatThreadAndRequiresExactPreplayAuthority() {
        NativeVoiceSettings speak = settings("speak");
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceQueue.Item old = new NativeVoiceQueue.Item(envelope("old", "turn.progress", "Old.", null), speak);
        JSONObject fresh = envelope("fresh", "turn.progress", "New.", null);
        NativeVoiceJson.put(fresh, "progressParkRevision", 1);
        NativeVoiceQueue.Item current = new NativeVoiceQueue.Item(fresh, speak);
        JSONObject different = envelope("other", "turn.progress", "Other thread.", null);
        different.remove("recognitionTarget");
        NativeVoiceJson.put(different.optJSONObject("payload").optJSONObject("thread"), "id", "thread-b");
        NativeVoiceQueue.Item other = new NativeVoiceQueue.Item(different, speak);
        NativeVoiceQueue.Item partial = new NativeVoiceQueue.Item(envelope("partial", "turn.partial", "Answer.", null), speak);
        NativeVoiceQueue.Item completed = new NativeVoiceQueue.Item(envelope("done", "turn.completed", "Final.", null), speak);
        NativeVoiceQueue.Item replay = replay("done", "Replay.", speak);
        for (NativeVoiceQueue.Item item : new NativeVoiceQueue.Item[]{old, current, other, partial, completed})
            assertTrue(queue.add(item));
        assertTrue(queue.addReplay(replay));
        queue.skipParkedProgress("thread-a", 1); queue.skipParkedProgress("thread-a", 1);
        assertEquals(5, queue.size());
        for (NativeVoiceQueue.Item item : new NativeVoiceQueue.Item[]{current, other, partial, completed, replay}) assertSame(item, queue.take());
        assertEquals(0, queue.bytes());
        JSONObject context = NativeVoiceJson.object("progressMuted", true, "progressParkRevision", 1);
        assertFalse(old.progressPermitted(context)); assertFalse(current.progressPermitted(context));
        assertTrue(completed.progressPermitted(context)); assertTrue(partial.progressPermitted(context));
        NativeVoiceJson.put(context, "progressMuted", false);
        assertFalse(old.progressPermitted(context)); assertTrue(current.rebuild(speak).progressPermitted(context));
        fresh.remove("progressParkRevision");
        assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(fresh, speak));
        JSONObject invalidCompletion = envelope("done", "turn.completed", "Final.", null);
        NativeVoiceJson.put(invalidCompletion, "progressParkRevision", 1);
        assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(invalidCompletion, speak));
    }
    @Test public void automaticRecognitionRequiresOriginalAuthorityAndUnsupersededInput() {
        NativeVoiceQueue.Item notice = new NativeVoiceQueue.Item(envelope("completion", "turn.completed", "Reply", null), settings("speak"));
        JSONObject context = NativeVoiceJson.object("userInputRevision", 0, "activityToken", "epoch-1", "automaticListenEligible", true, "authority", "current");
        assertTrue(NativeVoiceRuntime.automaticContextCurrent(notice, context));
        NativeVoiceJson.put(context, "userInputRevision", 1); assertFalse(NativeVoiceRuntime.automaticContextCurrent(notice, context));
        NativeVoiceJson.put(context, "userInputRevision", 0); NativeVoiceJson.put(context, "activityToken", "another-epoch");
        assertFalse(NativeVoiceRuntime.automaticContextCurrent(notice, context));
        NativeVoiceJson.put(context, "activityToken", "epoch-1"); NativeVoiceJson.put(context, "authority", "unavailable");
        assertFalse(NativeVoiceRuntime.automaticContextCurrent(notice, context));
        NativeVoiceJson.put(context, "authority", "current"); NativeVoiceJson.put(context, "automaticListenEligible", false);
        assertFalse(NativeVoiceRuntime.automaticContextCurrent(notice, context));
    }
    @Test public void partialAnswerSpeaksOnceWithoutOpeningFollowupListening() {
        JSONObject source = envelope("partial-1", "turn.partial", "**First finding confirmed.**", null);
        NativeVoiceSettings configured = settings("speak").patch(1, NativeVoiceJson.object("announceEvents", false, "readAloud", "messages", "autoListen", true));
        NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(source, configured);
        assertEquals("First finding confirmed.", item.speech);
        assertFalse("Substantive partial answers are not evictable progress", item.progress()); assertFalse(item.followUp);
        NativeVoiceQueue queue = new NativeVoiceQueue();
        assertTrue(queue.add(item)); assertFalse(queue.add(new NativeVoiceQueue.Item(source, configured)));
        assertEquals(1, queue.size()); assertEquals(item, queue.take());
        queue.completed(item.id);
        assertFalse(queue.add(new NativeVoiceQueue.Item(source, configured)));
        NativeVoiceJson.put(source, "voice", "speakThenListen");
        assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(source, configured));
    }
    @Test public void liveAnswerEventMustMatchItsPayloadPhase() {
        for (String event : new String[] { "turn.progress", "turn.partial" }) {
            JSONObject source = envelope("mismatched", event, "Text", null);
            JSONObject payload = source.optJSONObject("payload");
            NativeVoiceJson.put(payload.optJSONObject("progress"), "phase", event.equals("turn.partial") ? "provisional" : "partial");
            assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(source, settings("speak")));
            payload.remove("progress");
            assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(source, settings("speak")));
        }
        JSONObject completed = envelope("completed", "turn.completed", "Done.", null);
        NativeVoiceJson.put(completed.optJSONObject("payload"), "progress",
            NativeVoiceJson.object("itemId", "item-1", "phase", "partial", "text", "Answer."));
        assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(completed, settings("speak")));
    }
    @Test public void speechContentSelectsAnnouncementsMessagesOrBothWithoutChangingFollowup() {
        for (String event : new String[] { "turn.progress", "turn.partial", "turn.completed" }) {
            JSONObject source = envelope(event, event, "**Message body.**", null);
            String original = source.toString();
            for (String content : new String[] { "announcements", "messages", "both" }) {
                NativeVoiceSettings configured = settings("speak").patch(1, NativeVoiceJson.object("announceEvents", !content.equals("messages"), "readAloud", content.equals("announcements") ? "none" : "messages"));
                NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(source, configured);
                String expected = content.equals("messages") ? "Message body." : "Completed\n\nWorkspace: Example";
                if (content.equals("both")) expected += "\n\nMessage body.";
                assertEquals(event + ": " + content, expected, item.speech);
                assertEquals(event.equals("turn.completed"), item.followUp);
                assertEquals(original, source.toString());
            }
        }
        // Attention events carry an announcement, not an assistant message body.
        JSONObject attention = envelope("attention", "approval.requested", "", "approval-1");
        assertEquals("", new NativeVoiceQueue.Item(attention, settings("speak").patch(1,
            NativeVoiceJson.object("announceEvents", false, "readAloud", "messages"))).speech);
        assertEquals("Completed\n\nWorkspace: Example", new NativeVoiceQueue.Item(attention, settings("speak").patch(1,
            NativeVoiceJson.object("announceEvents", true, "readAloud", "none"))).speech);
    }
    @Test public void queuedSpeechRebuildsForContentAndInputModePreservingExplicitReplay() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        queue.add(new NativeVoiceQueue.Item(envelope("progress", "turn.progress", "Progress body", null), settings("speak")));
        queue.add(new NativeVoiceQueue.Item(envelope("completion", "turn.completed", "Answer", null), settings("speak")));
        queue.addReplay(replay("turn", "Explicit reply", settings("speak")));
        queue.reconfigure(settings("speak").patch(1, NativeVoiceJson.object("announceEvents", true, "readAloud", "none")));
        assertEquals("Completed\n\nWorkspace: Example", queue.take().speech);
        queue.reconfigure(settings("input"));
        NativeVoiceQueue.Item completion = queue.take();
        assertEquals("", completion.speech); assertTrue(completion.followUp);
        assertEquals("Explicit reply", queue.take().speech);
        assertEquals(0, queue.size());
    }
    @Test public void equivalentAttentionIsReplacedAtArrivalPosition() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        queue.add(new NativeVoiceQueue.Item(envelope("old", "approval.requested", "", "approval-a"), settings("speak")));
        queue.add(new NativeVoiceQueue.Item(envelope("middle", "turn.completed", "Middle", null), settings("speak")));
        queue.add(new NativeVoiceQueue.Item(envelope("new", "approval.requested", "", "approval-a"), settings("speak")));
        assertEquals(2, queue.size()); assertEquals("middle", queue.take().id); assertEquals("new", queue.take().id);
    }
    @Test public void responseOverflowEvictsOnlyOldestProgressAndPreservesOrder() {
        for (String incoming : new String[] { "turn.completed", "turn.partial" }) {
            NativeVoiceQueue queue = new NativeVoiceQueue();
            for (int i = 0; i < 64; i++) queue.add(new NativeVoiceQueue.Item(envelope("item-" + i,
                i == 2 ? "turn.progress" : i == 1 ? "turn.partial" : "turn.completed", "Text", null), settings("speak")));
            assertTrue(queue.add(new NativeVoiceQueue.Item(envelope("last", incoming, "Text", null), settings("speak"))));
            assertEquals(64, queue.size()); assertEquals("item-0", queue.take().id);
            NativeVoiceQueue.Item retainedPartial = queue.take();
            assertEquals("item-1", retainedPartial.id); assertEquals("turn.partial", retainedPartial.event);
            assertEquals("item-3", queue.take().id);
            assertEquals(1, queue.state().optInt("droppedCount"));
        }
    }
    @Test public void exhaustedProgressEvictionNeverDropsTerminalContent() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        for (int i = 0; i < 64; i++) queue.add(new NativeVoiceQueue.Item(envelope("item-" + i, "turn.completed", "Text", null), settings("speak")));
        assertFalse(queue.add(new NativeVoiceQueue.Item(envelope("last", "turn.progress", "Text", null), settings("speak"))));
        assertFalse(queue.add(new NativeVoiceQueue.Item(envelope("terminal-overflow", "turn.completed", "Text", null), settings("speak"))));
        assertEquals(64, queue.size());
    }
    @Test public void speechBytesIncludeContextAndTerminalParts() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        for (int i = 0; i < 30; i++) queue.add(new NativeVoiceQueue.Item(envelope("big-" + i, "turn.completed", "é".repeat(7000), null), settings("speak")));
        assertTrue(queue.bytes() <= NativeVoiceQueue.MAX_BYTES); assertTrue(queue.size() < 30); assertTrue(queue.state().optInt("droppedCount") > 0);
    }
    @Test public void remembersCompletedAndRejectedSources() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        for (int i = 0; i < 4096; i++) { assertTrue(queue.remember("event-" + i)); }
        assertFalse(queue.remember("event-0")); assertFalse(queue.remember("event-4095"));
    }
    @Test public void finishingLongActiveSpeechRefreshesItsCompletedDedupPosition() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        queue.remember("long-active");
        for (int i = 0; i < 5000; i++) queue.remember("later-" + i);
        queue.completed("long-active");
        assertFalse(queue.remember("long-active"));
        for (int i = 0; i < 4096; i++) queue.remember("new-" + i);
        assertFalse(queue.remember("long-active"));
    }
    @Test public void chunksPreserveAllUtf16TextWithoutSplittingSurrogates() {
        String text = "A sentence. " + "🦦".repeat(4000) + " And another sentence.";
        List<String> parts = NativeVoiceQueue.chunks(text, 5000);
        assertEquals(text, String.join("", parts)); assertTrue(parts.size() > 1);
        for (String part : parts) { assertTrue(part.length() <= 5000); assertFalse(Character.isHighSurrogate(part.charAt(part.length() - 1))); }
    }
    @Test public void localStopGrammarDoesNotConsumeNormalCommands() {
        assertTrue(NativeVoiceQueue.isStopCommand(" Stop listening! ")); assertTrue(NativeVoiceQueue.isStopCommand("STOP。"));
        assertFalse(NativeVoiceQueue.isStopCommand("do not stop")); assertFalse(NativeVoiceQueue.isStopCommand("stop the server"));
    }
    @Test public void pendingPresentationReevaluatesModesAndCancelledRearmDoesNotReturn() {
        NativeVoiceQueue queue = new NativeVoiceQueue();
        queue.add(new NativeVoiceQueue.Item(envelope("pending", "turn.completed", "Answer", null), settings("speak")));
        queue.reconfigure(settings("input")); assertEquals(0, queue.bytes());
        queue.reconfigure(settings("speak")); assertTrue(queue.bytes() > 0);
        queue.cancelFollowups(); queue.reconfigure(settings("speak")); assertFalse(queue.take().followUp);
    }
    @Test public void cleanupPrecedesChunkingAndPreservesTheOriginalNotification() {
        String markdown = "# Answer\n\nRead [the long reference label][ref].\n\n```java\nfoo_bar = a * 2;\n```\n\n[ref]: https://example.test/hidden";
        JSONObject source = envelope("formatted", "turn.completed", markdown, null);
        NativeVoiceSettings clean = settings("speak").patch(1, NativeVoiceJson.object("announceEvents", false, "readAloud", "messages"));
        NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(source, clean);
        String expected = "Answer\n\nRead the long reference label.\n\nfoo_bar = a * 2;";
        assertEquals(expected, item.speech);
        List<String> chunks = NativeVoiceQueue.chunks(item.speech, 16);
        assertTrue(chunks.size() > 1); assertEquals(expected, String.join("", chunks));
        assertEquals(markdown, item.envelope.optJSONObject("payload").optJSONObject("assistantResult").optJSONObject("final").optString("text"));
        assertEquals(source.toString(), item.envelope.toString());
        NativeVoiceSettings raw = clean.patch(2, NativeVoiceJson.object("cleanSpeechText", false));
        NativeVoiceQueue queue = new NativeVoiceQueue(); queue.add(item);
        queue.reconfigure(raw); NativeVoiceQueue.Item pending = queue.take();
        assertEquals(markdown, pending.speech); assertEquals(expected, item.speech);
        NativeVoiceQueue restored = new NativeVoiceQueue(); restored.add(pending); restored.reconfigure(clean);
        assertEquals(expected, restored.take().speech);
    }
    @Test public void blankRepliesSkipAnnouncementsAndFollowupsInSpeakModeOnly() {
        JSONObject source = envelope("silent", "turn.completed", " \u200b\u2060\n", null);
        assertTrue(new NativeVoiceQueue.Item(source, settings("input")).followUp);
        for (boolean cleanup : new boolean[] { true, false }) {
            NativeVoiceSettings speak = settings("speak").patch(1, NativeVoiceJson.object("cleanSpeechText", cleanup, "announceEvents", true));
            NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(source, speak);
            assertFalse(item.audible()); assertEquals(0, item.bytes); assertFalse(item.followUp);
        }
        JSONObject result = source.optJSONObject("payload").optJSONObject("assistantResult");
        NativeVoiceJson.put(result, "unclassified", text("Answer."));
        assertTrue(new NativeVoiceQueue.Item(source, settings("speak")).speech.endsWith("Answer."));
        result.remove("unclassified");
        NativeVoiceJson.put(source, "playbackOverride", NativeVoiceJson.object("readAloud", "messages", "announceEvents", false));
        NativeVoiceQueue.Item full = new NativeVoiceQueue.Item(source, settings("speak"));
        assertFalse(full.audible()); assertFalse(full.followUp);
        NativeVoiceJson.put(source.optJSONObject("payload").optJSONObject("assistantResult"), "final", text("OK\u200b\u2060"));
        NativeVoiceQueue.Item withTail = new NativeVoiceQueue.Item(source, settings("speak"));
        assertEquals(0, withTail.listenBodyChunk(NativeVoiceQueue.chunks(withTail.speech, 2)));
    }
    @Test public void cleanedEmptyCompletionStillAllowsItsEligibleFollowup() {
        NativeVoiceSettings clean = settings("speak").patch(1, NativeVoiceJson.object("announceEvents", false, "readAloud", "messages"));
        NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(envelope("empty", "turn.completed", "---", null), clean);
        assertEquals("", item.speech); assertEquals(0, item.bytes); assertTrue(item.followUp);
        assertTrue(NativeVoiceQueue.chunks(item.speech, 4096).isEmpty());
        NativeVoiceQueue queue = new NativeVoiceQueue(); queue.add(item); queue.reconfigure(clean);
        assertTrue(queue.take().followUp);
    }
    @Test public void preservesContextAndSectionPausesWithoutChangingRawAssembly() {
        JSONObject source = envelope("parts", "turn.completed", "**Final answer.**", null);
        NativeVoiceJson.put(source.optJSONObject("payload").optJSONObject("assistantResult"), "unclassified",
            NativeVoiceJson.object("text", "Earlier text."));
        NativeVoiceSettings clean = settings("speak");
        assertEquals("Completed\n\nWorkspace: Example\n\nEarlier text.\n\nFinal answer.", new NativeVoiceQueue.Item(source, clean).speech);
        NativeVoiceSettings raw = clean.patch(1, NativeVoiceJson.object("cleanSpeechText", false));
        assertEquals("Completed\nWorkspace: Example\nEarlier text.\n**Final answer.**", new NativeVoiceQueue.Item(source, raw).speech);
    }
    @Test public void truncatedOpenFenceCannotConsumeTheNoticeOrLaterResult() {
        JSONObject source = envelope("truncated", "turn.completed", "**Done.** See [the PR](https://example.test/hidden?token=abc).", null);
        NativeVoiceJson.put(source.optJSONObject("payload").optJSONObject("assistantResult"), "provisional",
            NativeVoiceJson.object("text", "```js\nconst a = 1;", "truncation",
                NativeVoiceJson.object("truncated", true, "originalBytes", 5000, "retainedBytes", 20, "reason", "byte_limit")));
        String expected = "Completed\n\nWorkspace: Example\n\nconst a = 1;\n\nThe remaining response was truncated.\n\nDone. See the PR.";
        NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(source, settings("speak"));
        assertEquals(expected, item.speech);
        assertEquals(expected, String.join("", NativeVoiceQueue.chunks(item.speech, 24)));
        assertEquals(source.toString(), item.envelope.toString());
    }
    @Test public void leadingIndentedCodeKeepsItsSymbolsAndLineBreaks() {
        String markdown = "    x = a*b*c\n    y = foo_bar**2**\n\nDone.";
        JSONObject source = envelope("indented", "turn.completed", markdown, null);
        NativeVoiceSettings clean = settings("speak").patch(1, NativeVoiceJson.object("announceEvents", false, "readAloud", "messages"));
        NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(source, clean);
        assertEquals("x = a*b*c\ny = foo_bar**2**\n\nDone.", item.speech);
        assertEquals(source.toString(), item.envelope.toString());
        assertEquals(markdown.trim(), new NativeVoiceQueue.Item(source, clean.patch(2, NativeVoiceJson.object("cleanSpeechText", false))).speech);
    }
    // Server JSON.stringify text. Android org.json adds a byte per '/'; JVM org.json per "</" and U+2014.
    private static final String ESCAPED_PREFIX = "a/b </c> d\u2014e \\\"q\\\" \\\\ \\n\\t\\u0001 \u00e9\u0085 \u20ac\u2000\u2028\u2029 \ud83e\udda6 lone\\ud800 ";
    private static String payloadJson(String escapedText) {
        return "{\"schemaVersion\":6,\"notificationId\":\"notice-1\",\"event\":\"turn.completed\",\"occurredAt\":\"2026-10-03T00:00:00.000Z\"," +
            "\"title\":\"Completed\",\"message\":\"Workspace: a/b\",\"thread\":{\"id\":\"thread-a\",\"title\":\"Thread A\"}," +
            "\"assistantResult\":{\"final\":{\"text\":\"" + escapedText + "\",\"truncation\":{\"truncated\":true,\"originalBytes\":200000," +
            "\"retainedBytes\":65000,\"reason\":\"byte_limit\"}}}}";
    }
    private static int utf8(String value) { return value.getBytes(java.nio.charset.StandardCharsets.UTF_8).length; }
    private static JSONObject wire(String payload) throws Exception {
        return NativeVoiceJson.object("sourceEventId", "fitted", "generation", 1, "voice", "speak", "userInputRevision", 0, "payload", new JSONObject(payload));
    }
    @Test public void payloadSizeMatchesServerJsonStringifyMeasure() throws Exception {
        String mixed = payloadJson(ESCAPED_PREFIX + "tail");
        assertEquals(utf8(mixed), NativeVoiceJson.serializedBytes(new JSONObject(mixed)));
        String values = "{\"a\":[true,false,null,-12,0,9007199254740991],\"b\":{},\"c\":[],\"d\":\"x\"}";
        assertEquals(utf8(values), NativeVoiceJson.serializedBytes(new JSONObject(values)));
    }
    @Test public void serverFittedPayloadFullOfSlashesIsAcceptedAtTheExactLimit() throws Exception {
        int fill = (int) NativeVoiceQueue.MAX_PAYLOAD_BYTES - utf8(payloadJson(ESCAPED_PREFIX));
        String fitted = payloadJson(ESCAPED_PREFIX + "/".repeat(fill));
        assertEquals(65536, utf8(fitted));
        NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(wire(fitted), settings("speak"));
        assertTrue(item.speech.contains("/".repeat(fill)));
        String over = payloadJson(ESCAPED_PREFIX + "/".repeat(fill + 1));
        IllegalArgumentException error = assertThrows(IllegalArgumentException.class, () -> new NativeVoiceQueue.Item(wire(over), settings("speak")));
        assertEquals("voice_payload_too_large", error.getMessage());
    }

    private static JSONObject text(String value) { return NativeVoiceJson.object("text", value); }
    private static JSONObject replayArgs(String thread, String turn, Object result) {
        return NativeVoiceJson.object("variant", "phases", "threadId", thread, "turnId", turn, "assistantResult", result);
    }
    private static NativeVoiceQueue.Item replay(String thread, String turn, JSONObject result, NativeVoiceSettings settings) {
        return NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(replayArgs(thread, turn, result)), "Thread A", settings);
    }
    private static NativeVoiceQueue.Item replay(String turn, String text, NativeVoiceSettings settings) {
        return replay("thread-a", turn, NativeVoiceJson.object("final", text(text)), settings);
    }
    @Test public void replaySpeaksTheReplyWithoutNotificationContextOrHistoricalListenAuthority() {
        JSONObject result = NativeVoiceJson.object("final", text("**Final answer.**"), "unclassified", text("Earlier text."),
            "partial", text("Partial answer."), "provisional", text("Provisional note."));
        NativeVoiceSettings listening = settings("speak").patch(1, NativeVoiceJson.object("autoListen", true, "announceEvents", true, "readAloud", "messages"));
        for (NativeVoiceSettings configured : new NativeVoiceSettings[] { listening, settings("input") }) {
            NativeVoiceQueue.Item item = replay("thread-a", "turn-1", result, configured);
            assertEquals("Provisional note.\n\nPartial answer.\n\nEarlier text.\n\nFinal answer.", item.speech);
            assertEquals("replay", item.event); assertTrue(item.isReplay()); assertFalse(item.automatic); assertFalse(item.followUp);
            assertNull(item.envelope); assertNull(item.targetId()); assertNull(item.coalesceKey()); assertFalse(item.progress());
            assertEquals("thread-a", item.threadId); assertEquals("Thread A", item.threadTitle);
            assertTrue(item.sameReplay(replay("thread-a", "turn-1", result, configured))); assertEquals(NativeVoiceJson.bytes(item.speech), item.bytes);
        }
        // Identical to the completion notification's assembly of the same sections, minus its context line.
        JSONObject notice = envelope("same", "turn.completed", "", null);
        NativeVoiceJson.put(notice.optJSONObject("payload"), "assistantResult", result);
        NativeVoiceSettings contextFree = settings("speak").patch(1, NativeVoiceJson.object("announceEvents", false, "readAloud", "messages"));
        assertEquals(new NativeVoiceQueue.Item(notice, contextFree).speech, replay("thread-a", "turn-1", result, listening).speech);
        assertNotEquals(replay("thread-a", "turn-1", result, listening).id, replay("thread-a", "turn-1", result, listening).id);
    }
    @Test public void replayCleansEachPartAndKeepsTheTruncationNotice() {
        JSONObject result = NativeVoiceJson.object("provisional", NativeVoiceJson.object("text", "```js\nconst a = 1;", "truncation",
                NativeVoiceJson.object("truncated", true, "originalBytes", 5000, "retainedBytes", 20, "reason", "byte_limit")),
            "unclassified", JSONObject.NULL, "final", text("**Done.** See [the PR](https://example.test/hidden?token=abc)."));
        NativeVoiceSettings clean = settings("speak");
        assertEquals("const a = 1;\n\nThe remaining response was truncated.\n\nDone. See the PR.", replay("thread-a", "turn-1", result, clean).speech);
        NativeVoiceSettings raw = clean.patch(1, NativeVoiceJson.object("cleanSpeechText", false));
        assertEquals("```js\nconst a = 1;\nThe remaining response was truncated.\n**Done.** See [the PR](https://example.test/hidden?token=abc).",
            replay("thread-a", "turn-1", result, raw).speech);
    }
    @Test public void replyWithoutSpeakableTextIsRejected() {
        NativeVoiceSettings clean = settings("speak");
        for (JSONObject result : new JSONObject[] { new JSONObject(), NativeVoiceJson.object("final", JSONObject.NULL),
            NativeVoiceJson.object("unclassified", text(" \n\t ")), NativeVoiceJson.object("final", text("\u200b")),
            NativeVoiceJson.object("final", text("---")) }) {
            RuntimeException error = assertThrows(RuntimeException.class, () -> replay("thread-a", "turn-1", result, clean));
            assertEquals(result.toString(), "voice_reply_empty", NativeVoiceRuntime.code(error));
        }
        assertEquals("---", replay("turn-1", "---", clean.patch(1, NativeVoiceJson.object("cleanSpeechText", false))).speech);
    }
    @Test public void replayRequestIsStrictAndCopied() {
        JSONObject valid = replayArgs("t".repeat(512), "u".repeat(160), NativeVoiceJson.object("final", text("x".repeat(65536))));
        JSONObject request = NativeVoiceQueue.replayRequest(valid);
        NativeVoiceJson.put(valid, "threadId", "changed");
        assertEquals("t".repeat(512), request.optString("threadId"));
        assertFalse("threadTitle is optional", request.has("threadTitle"));
        // An optional title is validated like setForegroundContext's and kept on the stored request.
        for (Object title : new Object[] { "Thread title", "T".repeat(512), JSONObject.NULL }) {
            JSONObject titled = replayArgs("thread-a", "turn-1", new JSONObject()); NativeVoiceJson.put(titled, "threadTitle", title);
            assertEquals(title, NativeVoiceQueue.replayRequest(titled).opt("threadTitle"));
        }
        JSONObject falseTruncation = NativeVoiceJson.object("text", "x", "truncation",
            NativeVoiceJson.object("truncated", false, "retainedBytes", 1, "reason", "byte_limit"));
        JSONObject extra = replayArgs("thread-a", "turn-1", new JSONObject()); NativeVoiceJson.put(extra, "title", "Title");
        JSONObject longTitle = replayArgs("thread-a", "turn-1", new JSONObject()); NativeVoiceJson.put(longTitle, "threadTitle", "T".repeat(513));
        JSONObject numericTitle = replayArgs("thread-a", "turn-1", new JSONObject()); NativeVoiceJson.put(numericTitle, "threadTitle", 42);
        JSONObject emptyTitle = replayArgs("thread-a", "turn-1", new JSONObject()); NativeVoiceJson.put(emptyTitle, "threadTitle", "");
        JSONObject noThread = replayArgs("thread-a", "turn-1", new JSONObject()); noThread.remove("threadId");
        JSONObject noTurn = replayArgs("thread-a", "turn-1", new JSONObject()); noTurn.remove("turnId");
        JSONObject noResult = replayArgs("thread-a", "turn-1", new JSONObject()); noResult.remove("assistantResult");
        Object[][] cases = {
            { "unknown_field", extra }, { "invalid_threadTitle", longTitle }, { "invalid_threadTitle", numericTitle },
            { "invalid_threadTitle", emptyTitle }, { "invalid_threadId", noThread }, { "invalid_threadId", replayArgs("", "turn-1", new JSONObject()) },
            { "invalid_threadId", replayArgs("t".repeat(513), "turn-1", new JSONObject()) }, { "invalid_turnId", noTurn },
            { "invalid_turnId", replayArgs("thread-a", "u".repeat(161), new JSONObject()) }, { "invalid_assistantResult", noResult },
            { "invalid_assistantResult", replayArgs("thread-a", "turn-1", JSONObject.NULL) },
            { "invalid_assistantResult", replayArgs("thread-a", "turn-1", "Final answer") },
            { "unknown_field", replayArgs("thread-a", "turn-1", NativeVoiceJson.object("summary", text("x"))) },
            { "invalid_final", replayArgs("thread-a", "turn-1", NativeVoiceJson.object("final", "Final answer")) },
            { "unknown_field", replayArgs("thread-a", "turn-1", NativeVoiceJson.object("final", NativeVoiceJson.object("text", "x", "itemId", "i"))) },
            { "invalid_text", replayArgs("thread-a", "turn-1", NativeVoiceJson.object("final", text("x".repeat(65537)))) },
            { "invalid_text", replayArgs("thread-a", "turn-1", NativeVoiceJson.object("final", new JSONObject())) },
            { "invalid_truncation", replayArgs("thread-a", "turn-1", NativeVoiceJson.object("final", falseTruncation)) },
        };
        for (Object[] example : cases) {
            RuntimeException error = assertThrows(RuntimeException.class, () -> NativeVoiceQueue.replayRequest((JSONObject) example[1]));
            assertEquals(example[1].toString(), example[0], NativeVoiceRuntime.code(error));
        }
    }
    @Test public void replayStaysOutsideNotificationDedupeAndRepeatsOfAQueuedTurnAreNoOps() {
        NativeVoiceSettings configured = settings("speak");
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceQueue.Item first = replay("turn-1", "First", configured);
        assertTrue(queue.addReplay(first));
        assertTrue("A replay ID never enters notification dedupe", queue.remember(first.id));
        assertFalse(queue.addReplay(replay("turn-1", "First", configured)));
        assertTrue(queue.addReplay(replay("turn-1", "Different text", configured)));
        assertTrue(queue.addReplay(replay("turn-2", "Other turn", configured)));
        assertTrue(queue.addReplay(replay("thread-b", "turn-1", NativeVoiceJson.object("final", text("Other thread")), configured)));
        assertEquals(4, queue.size()); assertEquals(0, queue.state().optInt("droppedCount"));
        assertEquals(first.id, queue.take().id);
        assertTrue("A turn no longer queued can be replayed again", queue.addReplay(replay("turn-1", "First", configured)));
    }
    @Test public void replayCountsAgainstQueueLimitsAndOverflowIsRefusedExplicitly() {
        NativeVoiceSettings configured = settings("speak");
        NativeVoiceQueue queue = new NativeVoiceQueue();
        for (int i = 0; i < 64; i++) queue.add(new NativeVoiceQueue.Item(envelope("item-" + i, i == 5 ? "turn.progress" : "turn.completed", "Text", null), configured));
        assertTrue("Progress yields to a replay as it does to terminal content", queue.addReplay(replay("turn-1", "Replay", configured)));
        assertEquals(64, queue.size()); assertEquals(1, queue.state().optJSONObject("droppedReasons").optInt("progress_evicted"));
        RuntimeException full = assertThrows(RuntimeException.class, () -> queue.addReplay(replay("turn-2", "Replay", configured)));
        assertEquals("voice_queue_full", NativeVoiceRuntime.code(full));
        assertEquals(64, queue.size()); assertEquals("A refused replay is not a silent drop", 1, queue.state().optInt("droppedCount"));
        NativeVoiceQueue large = new NativeVoiceQueue();
        assertTrue(large.addReplay(replay("turn-1", "é".repeat(60000), configured)));
        assertTrue(large.addReplay(replay("turn-2", "é".repeat(60000), configured)));
        assertEquals(240000, large.bytes());
        RuntimeException bytes = assertThrows(RuntimeException.class, () -> large.addReplay(replay("turn-3", "é".repeat(60000), configured)));
        assertEquals("voice_queue_full", NativeVoiceRuntime.code(bytes));
        assertEquals(2, large.size()); assertEquals(240000, large.bytes()); assertEquals(0, large.state().optInt("droppedCount"));
    }
    @Test public void refusedReplayEvictsNoProgressButAReplayThatFitsStillDoes() {
        NativeVoiceSettings configured = settings("speak");
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceQueue.Item progress = new NativeVoiceQueue.Item(envelope("progress", "turn.progress", "p".repeat(10000), null), configured);
        NativeVoiceQueue.Item first = replay("turn-1", "é".repeat(60000), configured), second = replay("turn-2", "é".repeat(60000), configured);
        assertTrue(queue.addReplay(first)); assertTrue(queue.add(progress)); assertTrue(queue.addReplay(second));
        int before = 240000 + progress.bytes; assertEquals(before, queue.bytes());
        // Even with the progress item evicted, a third large replay exceeds 256 KiB.
        RuntimeException full = assertThrows(RuntimeException.class, () -> queue.addReplay(replay("turn-3", "é".repeat(60000), configured)));
        assertEquals("voice_queue_full", NativeVoiceRuntime.code(full));
        assertEquals("A refused replay evicts nothing", 3, queue.size()); assertEquals(before, queue.bytes());
        assertEquals(0, queue.state().optInt("droppedCount"));
        // This replay fits exactly once progress yields, so progress is evicted as for terminal content.
        int room = NativeVoiceQueue.MAX_BYTES - 240000;
        assertTrue(before + room > NativeVoiceQueue.MAX_BYTES);
        NativeVoiceQueue.Item fits = replay("turn-4", "a".repeat(room), configured); assertEquals(room, fits.bytes);
        assertTrue(queue.addReplay(fits));
        assertEquals(3, queue.size()); assertEquals(NativeVoiceQueue.MAX_BYTES, queue.bytes());
        assertEquals(1, queue.state().optJSONObject("droppedReasons").optInt("progress_evicted"));
        assertEquals(first.id, queue.take().id); assertEquals(second.id, queue.take().id); assertEquals(fits.id, queue.take().id);
        // Automatic items keep evicting progress before their own overflow drop.
        NativeVoiceQueue automatic = new NativeVoiceQueue();
        automatic.addReplay(replay("turn-1", "é".repeat(60000), configured));
        automatic.add(new NativeVoiceQueue.Item(envelope("progress", "turn.progress", "p".repeat(10000), null), configured));
        automatic.addReplay(replay("turn-2", "é".repeat(60000), configured));
        assertFalse(automatic.add(new NativeVoiceQueue.Item(envelope("big", "turn.completed", "é".repeat(30000), null), configured)));
        assertEquals(2, automatic.size()); assertEquals(1, automatic.state().optJSONObject("droppedReasons").optInt("progress_evicted"));
        assertEquals(1, automatic.state().optJSONObject("droppedReasons").optInt("overflow"));
    }
    @Test public void explicitPlaybackStopClearsMixedPendingItemsWithoutLosingDedupeOrReportingDrops() {
        NativeVoiceSettings configured = settings("speak"); NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceQueue.Item completed = new NativeVoiceQueue.Item(envelope("completed", "turn.completed", "Answer", null), configured);
        NativeVoiceQueue.Item progress = new NativeVoiceQueue.Item(envelope("progress", "turn.progress", "Working", null), configured);
        assertTrue(queue.add(completed)); assertTrue(queue.addReplay(replay("turn-1", "Replay", configured))); assertTrue(queue.add(progress));
        queue.drop("existing_overflow"); assertEquals(3, queue.size()); assertTrue(queue.bytes() > 0);
        queue.clearPending(); assertEquals(0, queue.size()); assertEquals(0, queue.bytes()); assertNull(queue.take());
        assertEquals(1, queue.state().optInt("droppedCount")); assertEquals(1, queue.state().optJSONObject("droppedReasons").length());
        assertFalse("A cleared automatic item cannot return through stream replay", queue.add(completed)); assertFalse(queue.add(progress));
        assertTrue("A deliberate new replay remains allowed", queue.addReplay(replay("turn-1", "Replay", configured)));
        assertTrue(queue.add(new NativeVoiceQueue.Item(envelope("new", "turn.completed", "New answer", null), configured)));
        assertEquals(2, queue.size()); assertEquals(1, queue.state().optInt("droppedCount"));
    }
    @Test public void stoppedServiceClearsPendingReplaysAndLeavesAutomaticItems() {
        NativeVoiceSettings configured = settings("speak");
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceQueue.Item completed = new NativeVoiceQueue.Item(envelope("completed", "turn.completed", "One", null), configured);
        NativeVoiceQueue.Item progress = new NativeVoiceQueue.Item(envelope("progress", "turn.progress", "Working", null), configured);
        queue.addReplay(replay("turn-1", "First", configured)); queue.add(completed);
        queue.addReplay(replay("turn-2", "Second", configured)); queue.add(progress);
        queue.clearReplays();
        assertEquals(2, queue.size()); assertEquals(completed.bytes + progress.bytes, queue.bytes());
        assertEquals("Cleared replays are not drops", 0, queue.state().optInt("droppedCount"));
        assertEquals(completed.id, queue.take().id); assertEquals(progress.id, queue.take().id);
        assertTrue("A cleared turn can be replayed again", queue.addReplay(replay("turn-1", "First", configured)));
        queue.clearReplays(); assertEquals(0, queue.size()); assertEquals(0, queue.bytes());
    }
    @Test public void reconfigureRebuildsAPendingReplayFromItsRequest() {
        String markdown = "# Answer\n\nRead [the label](https://example.test/hidden).";
        NativeVoiceSettings clean = settings("speak");
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceQueue.Item item = replay("turn-1", markdown, clean);
        assertEquals("Answer\n\nRead the label.", item.speech);
        queue.addReplay(item);
        NativeVoiceSettings raw = clean.patch(1, NativeVoiceJson.object("cleanSpeechText", false));
        queue.reconfigure(raw);
        NativeVoiceQueue.Item rebuilt = queue.take();
        assertEquals(markdown, rebuilt.speech); assertEquals(item.id, rebuilt.id); assertEquals("Thread A", rebuilt.threadTitle);
        assertTrue(item.sameReplay(rebuilt)); assertFalse(rebuilt.automatic); assertFalse(rebuilt.followUp);
        assertEquals(markdown, rebuilt.request.optJSONObject("assistantResult").optJSONObject("final").optString("text"));
        // Audio mode and notification context shape notifications only.
        queue.addReplay(rebuilt);
        queue.reconfigure(settings("input").patch(1, NativeVoiceJson.object("announceEvents", true, "readAloud", "messages")));
        assertEquals("Answer\n\nRead the label.", queue.take().speech);
        // A replay that new cleanup leaves silent leaves the queue without counting as an automatic drop.
        NativeVoiceQueue silent = new NativeVoiceQueue();
        silent.addReplay(replay("turn-2", "---", raw)); silent.reconfigure(clean);
        assertEquals(0, silent.size()); assertEquals(0, silent.bytes()); assertEquals(0, silent.state().optInt("droppedCount"));
        // The WebView's title stays on the stored request and the rebuilt item.
        JSONObject titled = replayArgs("thread-a", "turn-3", NativeVoiceJson.object("final", text(markdown)));
        NativeVoiceJson.put(titled, "threadTitle", "Provided title");
        queue.addReplay(NativeVoiceQueue.Item.replay(NativeVoiceQueue.replayRequest(titled), "Provided title", clean));
        queue.reconfigure(raw);
        NativeVoiceQueue.Item retitled = queue.take();
        assertEquals(markdown, retitled.speech); assertEquals("Provided title", retitled.threadTitle);
        assertEquals("Provided title", retitled.request.optString("threadTitle"));
    }
    @Test public void automaticCancellationKeepsReplaysInOrderWhileOffClearsThem() {
        NativeVoiceSettings configured = settings("speak");
        NativeVoiceQueue queue = new NativeVoiceQueue();
        NativeVoiceQueue.Item first = replay("turn-1", "First", configured), second = replay("turn-2", "Second", configured);
        queue.add(new NativeVoiceQueue.Item(envelope("completed", "turn.completed", "One", null), configured));
        queue.addReplay(first);
        queue.add(new NativeVoiceQueue.Item(envelope("progress", "turn.progress", "Working", null), configured));
        queue.add(new NativeVoiceQueue.Item(envelope("approval", "approval.requested", "", "approval-a"), configured));
        queue.addReplay(second);
        queue.clearAutomatic("notification_connection_lost");
        assertEquals(2, queue.size()); assertEquals(first.bytes + second.bytes, queue.bytes());
        assertEquals(3, queue.state().optJSONObject("droppedReasons").optInt("notification_connection_lost"));
        assertEquals(first.id, queue.take().id); assertEquals(second.id, queue.take().id);
        queue.addReplay(first); queue.addReplay(second); queue.clear("voice_off");
        assertEquals(0, queue.size()); assertEquals(0, queue.bytes());
        assertFalse(queue.state().optJSONObject("droppedReasons").has("voice_off")); assertEquals(3, queue.state().optInt("droppedCount"));
    }
}
