package dev.sedes.local;

import java.text.BreakIterator;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.json.JSONObject;

/** Pure queue/presentation policy; the runtime exclusively owns the active item. */
final class NativeVoiceQueue {
    static final int MAX_ITEMS = 64, MAX_BYTES = 256 * 1024, RETAINED_IDS = 4096;
    // The server fits payloads to this JSON.stringify UTF-8 size; measuring the same way accepts every such payload.
    static final long MAX_PAYLOAD_BYTES = 65536;
    private static final Set<String> EVENTS = new HashSet<>(java.util.Arrays.asList(NativeVoiceProtocol.EVENTS));
    /** Event kind of a local, user-requested turn reply replay. */
    static final String REPLAY = "replay";
    private static final int MAX_DISPLAYED_REPLAY_BYTES = 65_536;
    private static final String TRUNCATED_REPLY = "The remaining response was truncated.";
    private static final String[] FINAL_REPLY_PHASES = { "final", "unclassified" };
    static final class Item {
        final String id, event, speech, subject, threadId, threadTitle, origin;
        final JSONObject target;
        private final JSONObject playbackOverride;
        /** A server notification's original envelope; null for a local replay. */
        final JSONObject envelope;
        /** A local replay's validated speakReply request; null for a server notification. */
        final JSONObject request;
        final long policyGeneration;
        /** User admission watermark for automatic turn notices; other notices and replays have none. */
        final long userInputRevision, progressParkRevision;
        boolean followUp, followUpCancelled;
        /** End of the summary or final answer that must be audible before follow-up listening. */
        private int listenBodyEnd;
        int bytes;
        NativeEarlyReply early;
        boolean opening() { return early != null && envelope == null; }
        boolean audible() { return opening() || !speech.isEmpty(); }
        Item(NativeEarlyReply early) {
            playbackOverride = null; this.early = early; id = early.id; event = early.event; speech = "";
            threadId = early.thread; threadTitle = early.title; origin = early.origin;
            policyGeneration = early.generation; userInputRevision = early.inputRevision; progressParkRevision = early.progressParkRevision;
            automatic = true; envelope = null; request = null; subject = null; target = null;
            bytes = early.pendingBytes();
        }
        /** Notifications are automatic. A replay is user-requested: notification filters and cancellation do not apply. */
        final boolean automatic;
        Item(JSONObject envelope, NativeVoiceSettings settings) {
            this.envelope = NativeVoiceJson.copy(envelope); request = null; automatic = true;
            NativeVoiceJson.keys(envelope, "payload", "sourceEventId", "voice", "generation", "origin", "recognitionTarget", "subjectId", "userInputRevision", "progressParkRevision", "playbackOverride");
            id = NativeVoiceJson.string(envelope, "sourceEventId", 512);
            policyGeneration = NativeVoiceJson.integer(envelope, "generation", 0, Long.MAX_VALUE);
            JSONObject payload = NativeVoiceJson.requiredObject(envelope, "payload");
            NativeVoiceJson.keys(payload, "schemaVersion", "notificationId", "event", "occurredAt", "title", "message", "thread", "workspace",
                "turn", "progress", "interaction", "question", "wake", "automation", "assistantResult", "summaryText");
            NativeVoiceJson.integer(payload, "schemaVersion", 6, 6);
            if (NativeVoiceJson.serializedBytes(payload) > MAX_PAYLOAD_BYTES) throw new IllegalArgumentException("voice_payload_too_large");
            NativeVoiceJson.string(payload, "notificationId", 512);
            NativeVoiceJson.string(payload, "occurredAt", 80);
            NativeVoiceProtocol.text(payload, "title", 65536); NativeVoiceProtocol.text(payload, "message", 65536);
            NativeVoiceProtocol.notificationDetails(payload);
            event = NativeVoiceJson.string(payload, "event", 80);
            progressParkRevision = NativeVoiceProtocol.progressParkRevision(envelope, event);
            if (!EVENTS.contains(event)) throw new IllegalArgumentException("voice_event_invalid");
            JSONObject thread = NativeVoiceProtocol.optionalObject(payload, "thread");
            if (thread != null) { NativeVoiceJson.keys(thread, "id", "title"); NativeVoiceProtocol.text(thread, "title", 65536); }
            threadId = thread == null ? null : NativeVoiceJson.string(thread, "id", 512);
            threadTitle = thread == null ? null : thread.optString("title", "");
            playbackOverride = NativeVoiceProtocol.optionalObject(this.envelope, "playbackOverride");
            if (playbackOverride != null) {
                if (threadId == null) throw new IllegalArgumentException("missing_playback_thread");
                NativeVoiceJson.keys(playbackOverride, "readAloud", "announceEvents");
                NativeVoiceProtocol.choice(playbackOverride, "readAloud", "none", "messages", "summaries");
                NativeVoiceJson.bool(playbackOverride, "announceEvents");
            }
            if (event.startsWith("turn.")) {
                if (threadId == null) throw new IllegalArgumentException("invalid_threadId");
                userInputRevision = NativeVoiceJson.integer(envelope, "userInputRevision", 0, 9007199254740991L);
            } else {
                if (envelope.has("userInputRevision")) throw new IllegalArgumentException("invalid_userInputRevision");
                userInputRevision = -1;
            }
            JSONObject source = NativeVoiceProtocol.optionalObject(envelope, "origin");
            if (source != null) NativeVoiceJson.keys(source, "clientId");
            origin = source == null ? null : NativeVoiceJson.string(source, "clientId", 512);
            JSONObject recognition = NativeVoiceProtocol.optionalObject(envelope, "recognitionTarget");
            if (recognition != null) {
                NativeVoiceJson.keys(recognition, "threadId", "activityToken", "sourceTurnId");
                NativeVoiceJson.string(recognition, "threadId", 512); NativeVoiceJson.string(recognition, "activityToken", 512);
                if (recognition.has("sourceTurnId")) NativeVoiceJson.string(recognition, "sourceTurnId", 512);
                if (userInputRevision >= 0 && !threadId.equals(recognition.optString("threadId"))) throw new IllegalArgumentException("invalid_recognitionTarget");
            }
            target = recognition == null ? null : NativeVoiceJson.copy(recognition);
            JSONObject progress = NativeVoiceProtocol.optionalObject(payload, "progress");
            if (progress != null) NativeVoiceProtocol.bounded(progress, true);
            if (event.equals("turn.progress") || event.equals("turn.partial")) {
                String expectedPhase = event.equals("turn.partial") ? "partial" : "provisional";
                if (progress == null || !progress.optString("phase").equals(expectedPhase))
                    throw new IllegalArgumentException("voice_progress_phase_invalid");
            } else if (progress != null) {
                throw new IllegalArgumentException("voice_progress_event_invalid");
            }
            JSONObject result = NativeVoiceProtocol.optionalObject(payload, "assistantResult");
            if (result != null) NativeVoiceProtocol.assistantResult(result);
            if (summary()) {
                NativeVoiceProtocol.summaryText(payload, "summaryText");
                if (payload.optJSONObject("turn") == null || result != null)
                    throw new IllegalArgumentException("invalid_summary");
            } else if (payload.has("summaryText")) throw new IllegalArgumentException("unexpected_summary");
            subject = envelope.has("subjectId") ? NativeVoiceJson.string(envelope, "subjectId", 512) : null;
            String action = NativeVoiceJson.string(envelope, "voice", 32);
            if (!action.equals("none") && !action.equals("speak") && !action.equals("speakThenListen")) throw new IllegalArgumentException("voice_action_invalid");
            if (action.equals("speakThenListen") && (event.equals("turn.progress") || event.equals("turn.partial") || event.endsWith(".requested")))
                throw new IllegalArgumentException("voice_action_invalid");
            boolean inputOnly = settings.mode().equals("input");
            if (settings.mode().equals("speak") && event.equals("turn.completed") && blankReply(result)) {
                speech = ""; followUp = false; return;
            }
            speech = !settings.mode().equals("speak") || action.equals("none") ? "" : automaticSpeech(payload, settings);
            followUp = settings.flag("autoListen") && action.equals("speakThenListen") && target != null &&
                (!inputOnly || event.equals("turn.completed")) && followupModePermits(settings);
            bytes = NativeVoiceJson.bytes(speech);
        }
        private Item(String id, JSONObject request, String threadTitle, NativeVoiceSettings settings) {
            this.id = id; this.request = request; this.threadTitle = threadTitle;
            playbackOverride = null; envelope = null; event = REPLAY; threadId = request.optString("threadId");
            subject = null; origin = null; target = null; policyGeneration = -1; userInputRevision = -1; progressParkRevision = -1; automatic = false;
            // Notification follow-up authority does not apply to a replay. The runtime evaluates
            // current Auto-listen and fresh manual-input readiness after replay playback ends.
            followUp = false;
            speech = replaySpeech(request, settings);
            bytes = Math.max(NativeVoiceJson.bytes(speech), NativeVoiceJson.bytes(request.optString("text", "")));
        }
        /** A fresh replay of one turn's reply; its ID never enters notification dedupe. The request comes from replayRequest. */
        static Item replay(JSONObject request, String threadTitle, NativeVoiceSettings settings) {
            Item item = new Item(UUID.randomUUID().toString(), request, threadTitle, settings);
            if (item.speech.isEmpty()) throw new IllegalStateException("voice_reply_empty");
            return item;
        }
        /** Presentation for new settings, rebuilt from the original envelope or replay request. */
        Item rebuild(NativeVoiceSettings settings) {
            if (opening()) return new Item(early);
            Item result = request == null ? new Item(envelope, settings) : new Item(id, request, threadTitle, settings);
            result.early = early;
            return result;
        }
        String turnId() {
            if (opening()) return early.turn;
            if (envelope == null) return null;
            JSONObject turn = envelope.optJSONObject("payload").optJSONObject("turn");
            return turn == null ? null : turn.optString("id", null);
        }
        /** Only automatic reply content can open a mic. A title or event announcement alone cannot. */
        boolean interruptible(NativeVoiceSettings settings) {
            if (opening()) return true;
            if (envelope == null || speech.isEmpty()) return false;
            if (requiresBodyDrain()) return true;
            if (!readAloud(settings).equals("messages")) return false;
            if (!progress() && !event.equals("turn.partial") && !event.equals("turn.completed")) return false;
            return !speech(envelope.optJSONObject("payload"), false, "messages", settings.flag("cleanSpeechText")).isEmpty();
        }
        boolean isReplay() { return request != null; }
        boolean summary() { return event.equals("turn.summary_published"); }
        boolean summaryFor(String sourceThread, String sourceTurn) {
            return summary() && threadId.equals(sourceThread) &&
                envelope.optJSONObject("payload").optJSONObject("turn").optString("id").equals(sourceTurn);
        }
        boolean terminalTurn() { return event.equals("turn.completed") || event.equals("turn.failed") || event.equals("turn.interrupted"); }
        boolean hasPlaybackOverride() { return playbackOverride != null; }
        boolean playbackChanged(String changedThread) {
            return automatic && (changedThread == null ? hasPlaybackOverride() : changedThread.equals(threadId));
        }
        boolean requiresBodyDrain() { return listenBodyEnd > 0; }
        private String readAloud(NativeVoiceSettings settings) {
            return playbackOverride == null ? settings.text("readAloud") : playbackOverride.optString("readAloud");
        }
        private boolean announces(NativeVoiceSettings settings) {
            return playbackOverride == null ? settings.flag("announceEvents") : playbackOverride.optBoolean("announceEvents");
        }
        int listenBodyChunk(List<String> chunks) {
            int remaining = listenBodyEnd, lastAudible = -1;
            if (remaining > 0) for (int i = 0; i < chunks.size(); i++) {
                if (!NativeSpeechText.isBlank(chunks.get(i))) lastAudible = i;
                remaining -= chunks.get(i).length();
                if (remaining <= 0) return lastAudible;
            }
            return -1;
        }
        private String automaticSpeech(JSONObject payload, NativeVoiceSettings settings) {
            String content = readAloud(settings);
            boolean announce = announces(settings), cleanup = settings.flag("cleanSpeechText");
            boolean fullReply = playbackOverride != null && event.equals("turn.completed") && content.equals("messages");
            if (!fullReply && !(summary() && content.equals("summaries"))) return speech(payload, announce, content, cleanup);
            String preamble = speech(payload, announce, "none", cleanup);
            if (summary()) return presentBody(preamble, preparePart(payload.optString("summaryText"), cleanup), false, cleanup);
            JSONObject result = payload.optJSONObject("assistantResult");
            for (String phase : FINAL_REPLY_PHASES) {
                JSONObject section = result == null ? null : result.optJSONObject(phase);
                if (section == null) continue;
                String body = preparePart(section.optString("text"), cleanup);
                if (!body.isEmpty()) return presentBody(preamble, body, section.has("truncation"), cleanup);
            }
            return preamble;
        }
        private String presentBody(String preamble, String body, boolean truncated, boolean cleanup) {
            if (body.isEmpty()) return preamble;
            String separator = cleanup ? "\n\n" : "\n";
            String spoken = preamble.isEmpty() ? body : preamble + separator + body;
            listenBodyEnd = spoken.length();
            return truncated ? spoken + separator + TRUNCATED_REPLY : spoken;
        }
        boolean followupModePermits(NativeVoiceSettings settings) {
            if (!settings.active()) return false;
            if (settings.mode().equals("input")) return event.equals("turn.completed");
            String content = readAloud(settings);
            if (summary()) return content.equals("summaries") && requiresBodyDrain();
            if (terminalTurn() && content.equals("summaries")) return false;
            if (playbackOverride != null) {
                if (event.equals("turn.completed") && content.equals("messages")) return requiresBodyDrain();
                if (content.equals("none") && !announces(settings)) return false;
            }
            return true;
        }
        boolean summarySourceCurrent(JSONObject context) {
            if (!summary()) return true;
            String run = context.optString("runState");
            return context.optString("authority").equals("current") && (run.equals("idle") || run.equals("failed")) &&
                context.optLong("userInputRevision", -1) == userInputRevision &&
                envelope.optJSONObject("payload").optJSONObject("turn").optString("id").equals(context.optString("sourceTurnId"));
        }
        boolean hasInputRevision() { return userInputRevision >= 0; }
        boolean supersededByInput(JSONObject context) {
            return hasInputRevision() && context.optLong("userInputRevision", -1) > userInputRevision;
        }
        /** Deduplicate the captured presentation while it is queued or playing. */
        boolean sameReplay(Item other) {
            if (request == null || other.request == null || !threadId.equals(other.threadId)) return false;
            String variant = request.optString("variant");
            if (!request.optString("turnId").equals(other.request.optString("turnId")) || !variant.equals(other.request.optString("variant"))) return false;
            if (!variant.equals("phases")) return request.optLong("revision", -1) == other.request.optLong("revision", -1) &&
                request.has("truncated") == other.request.has("truncated") && request.optString("text").equals(other.request.optString("text"));
            JSONObject left = request.optJSONObject("assistantResult"), right = other.request.optJSONObject("assistantResult");
            for (String phase : NativeVoiceProtocol.RESULT_PHASES) {
                JSONObject a = left.optJSONObject(phase), b = right.optJSONObject(phase);
                if (a == null || b == null) { if (a != b) return false; }
                else if (!a.optString("text").equals(b.optString("text")) || a.has("truncation") != b.has("truncation")) return false;
            }
            return true;
        }
        String targetId() { return target == null ? null : target.optString("threadId", null); }
        String coalesceKey() {
            if (subject == null || threadId == null || !(event.equals("thread.woke") || event.endsWith(".requested"))) return null;
            return threadId + "\n" + event + "\n" + subject;
        }
        /** Only provisional updates yield under pressure; partial answers retain ordinary answer priority. */
        boolean progress() { return event.equals("turn.progress"); }
        boolean predatesPark(String parkedThread, long revision) {
            return progress() && threadId.equals(parkedThread) && progressParkRevision < revision;
        }
        boolean progressPermitted(JSONObject context) {
            return !progress() || !context.optBoolean("progressMuted", true) &&
                progressParkRevision == context.optLong("progressParkRevision", -1);
        }
    }
    interface Observer { void event(NativeVoiceDiagnostics.Event event, Item item, String reason); }
    private final Observer observer;
    NativeVoiceQueue() { this((event, item, reason) -> {}); }
    NativeVoiceQueue(Observer observer) { this.observer = observer; }
    private void trace(NativeVoiceDiagnostics.Event event, Item item, String reason) {
        try { observer.event(event, item, reason); } catch (RuntimeException ignored) {}
    }
    private final ArrayDeque<Item> pending = new ArrayDeque<>();
    private final ArrayDeque<String> remembered = new ArrayDeque<>();
    private final Set<String> seen = new HashSet<>();
    private final LinkedHashMap<String, Integer> dropped = new LinkedHashMap<>();
    private int bytes;
    int size() { return pending.size(); }
    int bytes() { return bytes; }
    boolean contains(String id) { for (Item item : pending) if (item.id.equals(id)) return true; return false; }
    boolean urgentPending() {
        for (Item item : pending) if (item.event.equals("approval.requested") || item.event.equals("input.requested")) return true;
        return false;
    }
    boolean addOpening(Item opening) { return !seen.contains(opening.id) && !contains(opening.id) && enqueue(opening); }
    /** Resume the oldest audible item ahead of later speech, preserving any silent predecessors. */
    boolean returnOpening(Item item) {
        item.bytes = item.early.pendingBytes();
        if (pending.size() >= MAX_ITEMS || bytes + item.bytes > MAX_BYTES) return false;
        ArrayList<Item> silent = new ArrayList<>();
        while (!pending.isEmpty() && !pending.peekFirst().audible()) silent.add(take());
        pending.addFirst(item); bytes += item.bytes;
        for (int i = silent.size() - 1; i >= 0; i--) {
            pending.addFirst(silent.get(i)); bytes += silent.get(i).bytes;
        }
        trace(NativeVoiceDiagnostics.Event.QUEUED, item, null);
        return true;
    }
    /** Grow only the owning queue position. Overflow yields that position. */
    boolean accountOpening(NativeEarlyReply reply) {
        for (Item item : pending) if (item.opening() && item.early == reply) {
            int growth = reply.pendingBytes() - item.bytes;
            if (bytes + growth > MAX_BYTES) { removeOpening(reply); drop(item, "overflow"); return false; }
            item.bytes += growth; bytes += growth; break;
        }
        return true;
    }
    void removeOpening(NativeEarlyReply reply) {
        for (Iterator<Item> it = pending.iterator(); it.hasNext();) {
            Item item = it.next();
            if (item.opening() && item.early == reply) { bytes -= item.bytes; it.remove(); return; }
        }
    }
    /** Adopt an authoritative terminal at its opening's reserved position, subject to ordinary queue capacity. */
    boolean sealPending(Item terminal) {
        for (Item item : pending) if (item.opening() && item.early == terminal.early) {
            if (!remember(terminal.id)) return true;
            ArrayList<Item> prior = new ArrayList<>(pending);
            pending.clear(); bytes -= item.bytes;
            for (Iterator<Item> it = prior.iterator(); !terminal.progress() && bytes + terminal.bytes > MAX_BYTES && it.hasNext();) {
                Item candidate = it.next();
                if (candidate.progress()) { bytes -= candidate.bytes; it.remove(); drop(candidate, "progress_evicted"); }
            }
            if (bytes + terminal.bytes > MAX_BYTES) {
                prior.remove(item); pending.addAll(prior); drop(terminal, "overflow"); return true;
            }
            for (Item old : prior) pending.addLast(old == item ? terminal : old);
            bytes += terminal.bytes; return true;
        }
        return false;
    }
    boolean remember(String id) {
        if (!seen.add(id)) return false;
        remembered.addLast(id);
        // Pending IDs remain independently checked even after leaving the bounded completed history.
        while (remembered.size() > RETAINED_IDS + MAX_ITEMS + 1) seen.remove(remembered.removeFirst());
        return true;
    }
    void completed(String id) {
        seen.remove(id); remembered.remove(id);
        remember(id);
    }
    boolean add(Item item) {
        if (!remember(item.id)) { trace(NativeVoiceDiagnostics.Event.DROPPED, item, "duplicate"); return false; }
        for (Item old : pending) if (old.id.equals(item.id)) { trace(NativeVoiceDiagnostics.Event.DROPPED, item, "duplicate"); return false; }
        return enqueue(item);
    }
    /** Queues a replay outside notification dedupe. False when the identical presentation is already pending. */
    boolean addReplay(Item item) {
        for (Item old : pending) if (item.sameReplay(old)) { trace(NativeVoiceDiagnostics.Event.DROPPED, item, "duplicate"); return false; }
        // A user request is refused explicitly rather than silently dropped, and a refusal evicts nothing.
        if (!fitsAfterProgressEviction(item)) {
            trace(NativeVoiceDiagnostics.Event.DROPPED, item, "overflow");
            throw new IllegalStateException("voice_queue_full");
        }
        if (!enqueue(item)) throw new IllegalStateException("voice_queue_full");
        return true;
    }
    /** Whether a non-progress item fits once every pending progress item, the only evictable kind, has yielded. */
    private boolean fitsAfterProgressEviction(Item item) {
        int count = pending.size(), size = bytes;
        for (Item old : pending) if (old.progress()) { count--; size -= old.bytes; }
        return count < MAX_ITEMS && size + item.bytes <= MAX_BYTES;
    }
    /** Strict speakReply bridge arguments, validated before readiness or queue state is considered. */
    static JSONObject replayRequest(JSONObject args) {
        String variant = NativeVoiceProtocol.choice(args, "variant", "full", "summary", "phases");
        if (variant.equals("phases")) {
            NativeVoiceJson.keys(args, "threadId", "turnId", "threadTitle", "variant", "assistantResult");
            NativeVoiceProtocol.assistantResult(NativeVoiceJson.requiredObject(args, "assistantResult"));
        } else {
            if (variant.equals("summary")) {
                NativeVoiceJson.keys(args, "threadId", "turnId", "threadTitle", "variant", "text", "revision");
                NativeVoiceJson.integer(args, "revision", 1, NativeVoiceJson.MAX_SAFE_INTEGER);
                NativeVoiceProtocol.summaryText(args, "text");
            } else {
                NativeVoiceJson.keys(args, "threadId", "turnId", "threadTitle", "variant", "text", "truncated");
                String text = NativeVoiceJson.string(args, "text", MAX_DISPLAYED_REPLAY_BYTES);
                if (NativeVoiceJson.bytes(text) > MAX_DISPLAYED_REPLAY_BYTES) throw new IllegalArgumentException("invalid_text");
                if (args.has("truncated") && !NativeVoiceJson.bool(args, "truncated")) throw new IllegalArgumentException("invalid_truncated");
            }
        }
        NativeVoiceJson.string(args, "threadId", 512); NativeVoiceJson.string(args, "turnId", 160);
        NativeVoiceJson.nullableString(args, "threadTitle", 512);
        return NativeVoiceJson.copy(args);
    }
    private boolean enqueue(Item item) {
        String key = item.coalesceKey();
        if (key != null) {
            Iterator<Item> iterator = pending.iterator();
            while (iterator.hasNext()) { Item old = iterator.next(); if (key.equals(old.coalesceKey())) { bytes -= old.bytes; iterator.remove(); trace(NativeVoiceDiagnostics.Event.DROPPED, old, "coalesced"); } }
        }
        if (!item.progress()) {
            Iterator<Item> iterator = pending.iterator();
            while ((pending.size() >= MAX_ITEMS || bytes + item.bytes > MAX_BYTES) && iterator.hasNext()) {
                Item old = iterator.next();
                if (old.progress()) { bytes -= old.bytes; iterator.remove(); drop(old, "progress_evicted"); }
            }
        }
        if (pending.size() >= MAX_ITEMS || bytes + item.bytes > MAX_BYTES) { drop(item, "overflow"); return false; }
        pending.addLast(item); bytes += item.bytes; trace(NativeVoiceDiagnostics.Event.QUEUED, item, null); return true;
    }
    void cancelFollowups() { for (Item item : pending) { item.followUp = false; item.followUpCancelled = true; } }
    void reconfigure(NativeVoiceSettings settings) {
        ArrayList<Item> old = new ArrayList<>(pending); pending.clear(); bytes = 0;
        for (Item item : old) {
            Item next = item.rebuild(settings); next.followUpCancelled = item.followUpCancelled;
            if (next.followUpCancelled) next.followUp = false;
            if (next.audible() || next.followUp) enqueue(next); else drop(next, "settings_changed");
        }
    }
    /** Leave all other pending items in order, including unrelated replays and silent listens. */
    Item takeFirstUpdate(NativeVoiceFirstUpdate update) {
        update.predecessors.clear();
        for (Iterator<Item> iterator = pending.iterator(); iterator.hasNext();) {
            Item item = iterator.next();
            if (!update.matches(item)) { update.predecessors.add(item.id); continue; }
            iterator.remove();
            bytes -= item.bytes;
            return item;
        }
        return null;
    }
    boolean returnFirstUpdate(Item item, NativeVoiceFirstUpdate update) {
        item.followUp = false; item.followUpCancelled = true;
        // Reuse normal capacity checks. This notice already owns its dedupe entry.
        if (!enqueue(item)) return false;
        pending.removeLast();
        ArrayList<Item> order = new ArrayList<>(pending);
        int position = 0;
        while (position < order.size() && update.predecessors.contains(order.get(position).id)) position++;
        order.add(position, item);
        pending.clear(); pending.addAll(order);
        return true;
    }
    /** A continuous listen can yield to speech. Silent Auto-listens keep their place for ordinary drain. */
    Item peek(boolean audibleOnly) {
        if (!audibleOnly) return pending.peekFirst();
        for (Item item : pending) if (item.audible()) return item;
        return null;
    }
    void remove(Item item) {
        if (pending.remove(item)) bytes -= item.bytes;
    }
    Item take() { Item value = pending.pollFirst(); if (value != null) bytes -= value.bytes; return value; }
    void clear(String reason) { while (!pending.isEmpty()) drop(take(), reason); }
    /** An explicit Stop removes pending playback without reporting loss or forgetting notification dedupe. */
    void clearPending() { while (!pending.isEmpty()) trace(NativeVoiceDiagnostics.Event.DROPPED, take(), "stopped"); }
    /** Notification loss and policy changes clear automatic notices; user-requested replays stay queued. */
    void clearAutomatic(String reason) { discardAutomaticExcept(null, reason); }
    void discardAutomaticExcept(String targetId, String reason) {
        Iterator<Item> iterator = pending.iterator();
        while (iterator.hasNext()) {
            Item item = iterator.next();
            if (!item.automatic || targetId != null && targetId.equals(item.targetId())) continue;
            bytes -= item.bytes; iterator.remove(); drop(item, reason);
        }
    }
    void discardPlayback(String changedThread) {
        for (Iterator<Item> iterator = pending.iterator(); iterator.hasNext();) {
            Item item = iterator.next();
            if (!item.playbackChanged(changedThread)) continue;
            bytes -= item.bytes;
            iterator.remove();
            drop(item, "settings_changed");
        }
    }
    boolean discardSourceSummaries(String threadId, String turnId) {
        boolean removed = false;
        for (Iterator<Item> iterator = pending.iterator(); iterator.hasNext();) {
            Item item = iterator.next();
            if (!item.summaryFor(threadId, turnId)) continue;
            bytes -= item.bytes;
            iterator.remove();
            drop(item, "client_action_superseded");
            removed = true;
        }
        return removed;
    }
    void skipParkedProgress(String threadId, long revision) {
        for (Iterator<Item> iterator = pending.iterator(); iterator.hasNext();) {
            Item item = iterator.next();
            if (!item.predatesPark(threadId, revision)) continue;
            bytes -= item.bytes; iterator.remove();
            trace(NativeVoiceDiagnostics.Event.DROPPED, item, "skipped");
        }
    }
    /** A stopped voice service ends pending replays. Automatic items stay for drain to judge; replays never count as drops. */
    void clearReplays() {
        Iterator<Item> iterator = pending.iterator();
        while (iterator.hasNext()) {
            Item item = iterator.next();
            if (item.isReplay()) { bytes -= item.bytes; iterator.remove(); trace(NativeVoiceDiagnostics.Event.DROPPED, item, "service_stopped"); }
        }
    }
    void reset() {
        while (!pending.isEmpty()) trace(NativeVoiceDiagnostics.Event.DROPPED, take(), "disconnected");
        remembered.clear(); seen.clear(); dropped.clear(); bytes = 0;
    }
    void drop(String reason) { dropped.put(reason, dropped.getOrDefault(reason, 0) + 1); }
    /** Drop counts report automatic voice items only; a replay is the user's own request. */
    private void drop(Item item, String reason) { if (item.automatic) drop(reason); trace(NativeVoiceDiagnostics.Event.DROPPED, item, reason); }
    JSONObject state() {
        JSONObject reasons = new JSONObject(); int count = 0;
        for (Map.Entry<String, Integer> entry : dropped.entrySet()) { NativeVoiceJson.put(reasons, entry.getKey(), entry.getValue()); count += entry.getValue(); }
        int audible = 0;
        for (Item item : pending) if (item.audible()) audible++;
        return NativeVoiceJson.object("count", size(), "audibleCount", audible, "bytes", bytes, "droppedCount", count, "droppedReasons", reasons);
    }
    static String speech(JSONObject payload, boolean announce, String content, boolean cleanup) {
        ArrayList<String> parts = new ArrayList<>();
        if (announce) {
            add(parts, payload.optString("title", ""));
            add(parts, payload.optString("message", ""));
        }
        if (content.equals("summaries") && payload.optString("event").equals("turn.summary_published")) add(parts, payload.optString("summaryText"));
        if (content.equals("messages")) {
            if (payload.optString("event").equals("turn.progress") || payload.optString("event").equals("turn.partial")) appendBounded(parts, payload.optJSONObject("progress"));
            else if (payload.optString("event").equals("turn.completed")) appendResult(parts, payload.optJSONObject("assistantResult"));
        }
        return assemble(parts, cleanup);
    }
    /** A replay explicitly requests the reply alone, independently of automatic speech content. */
    private static String replaySpeech(JSONObject request, NativeVoiceSettings settings) {
        ArrayList<String> parts = new ArrayList<>();
        if (request.optString("variant").equals("phases")) {
            appendResult(parts, request.optJSONObject("assistantResult"));
        } else {
            add(parts, request.optString("text"));
            if (request.has("truncated")) parts.add(TRUNCATED_REPLY);
        }
        return assemble(parts, settings.flag("cleanSpeechText"));
    }
    /** An explicit blank reply opts out of the whole voice event. Missing sections are metadata only. */
    private static boolean blankReply(JSONObject result) {
        if (result == null) return false;
        boolean present = false;
        for (String phase : NativeVoiceProtocol.RESULT_PHASES) {
            JSONObject section = result.optJSONObject(phase);
            if (section == null) continue;
            if (section.has("truncation") || !NativeSpeechText.isBlank(section.optString("text"))) return false;
            present = true;
        }
        return present;
    }
    private static void appendResult(List<String> parts, JSONObject result) {
        if (result != null) for (String phase : NativeVoiceProtocol.RESULT_PHASES) appendBounded(parts, result.optJSONObject(phase));
    }
    private static String preparePart(String part, boolean cleanup) {
        return NativeSpeechText.prepare(cleanup ? part : part.trim(), cleanup);
    }
    static String assemble(List<String> parts, boolean cleanup) {
        StringBuilder speech = new StringBuilder();
        // Each notification part is an independent document. An unfinished fence in a
        // truncated section must not consume context, its truncation notice, or later results.
        for (String part : parts) {
            // Leading indentation is Markdown syntax; only raw assembly keeps the old trim.
            String prepared = preparePart(part, cleanup);
            if (prepared.isEmpty()) continue;
            if (speech.length() > 0) speech.append(cleanup ? "\n\n" : "\n");
            speech.append(prepared);
        }
        return speech.toString();
    }
    private static void appendBounded(List<String> parts, JSONObject text) {
        if (text == null) return;
        add(parts, text.optString("text", ""));
        if (text.optJSONObject("truncation") != null) parts.add(TRUNCATED_REPLY);
    }
    private static void add(List<String> parts, String text) { if (text != null && !NativeSpeechText.isBlank(text)) parts.add(text); }
    static List<String> chunks(String input, int limit) {
        if (limit < 1) throw new IllegalArgumentException("voice_text_limit_invalid");
        ArrayList<String> result = new ArrayList<>();
        BreakIterator sentences = BreakIterator.getSentenceInstance(Locale.ROOT); sentences.setText(input);
        int start = 0;
        while (start < input.length()) {
            int end = chunkEnd(input, start, limit, sentences);
            result.add(input.substring(start, end)); start = end;
        }
        return result;
    }
    static String firstChunk(String input, int start, int limit) {
        BreakIterator sentences = BreakIterator.getSentenceInstance(Locale.ROOT); sentences.setText(input);
        return input.substring(start, chunkEnd(input, start, limit, sentences));
    }
    private static int chunkEnd(String input, int start, int limit, BreakIterator sentences) {
        int end = Math.min(input.length(), start + limit);
        if (end < input.length()) {
            int sentence = sentences.preceding(end + 1);
            if (sentence > start) end = sentence;
            else {
                int word = end;
                while (word > start && !Character.isWhitespace(input.charAt(word - 1))) word--;
                if (word > start) end = word;
            }
            if (end > start && Character.isHighSurrogate(input.charAt(end - 1)) && Character.isLowSurrogate(input.charAt(end))) end--;
        }
        if (end <= start) throw new IllegalArgumentException("voice_text_split_failed");
        return end;
    }
    static boolean isStopCommand(String text) {
        String normalized = text.trim().toLowerCase(Locale.ROOT).replaceFirst("[\\p{Punct}\\p{P}]+$", "").trim();
        return normalized.equals("stop") || normalized.equals("stop listening");
    }
}
