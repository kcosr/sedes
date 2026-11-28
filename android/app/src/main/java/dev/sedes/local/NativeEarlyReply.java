package dev.sedes.local;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.BreakIterator;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** Live source, device phrasing and fully drained frontier for one logical notification. Handler-owned. */
final class NativeEarlyReply {
    static final int MAX_BYTES = NativeVoiceEarlyFrames.MAX_PREFIX_BYTES;
    static final long MAX_LIFETIME = 600_000, MAX_WAIT = 60_000, URGENT_WAIT = 2000;
    private static final int RESPONSIVE_WORDS = 6, BALANCED_WORDS = 15, LONG_PARAGRAPH_WORDS = 60;
    private static final Pattern WORD_CHARACTER = Pattern.compile("[\\p{L}\\p{N}]");
    private static final Pattern OTHER_NUMBERS = Pattern.compile("\\p{No}+");
    static final class Frame {
        final String kind, id, event, thread, turn, item, title, origin, text, reason;
        final long generation, inputRevision, progressParkRevision;
        final int seq, start, end;
        final boolean paragraph;

        Frame(JSONObject value) {
            NativeVoiceEarlyFrames.reply(value);
            kind = value.optString("kind"); id = value.optString("replyId"); thread = value.optString("threadId");
            turn = value.optString("turnId"); item = value.optString("itemId"); generation = value.optLong("generation");
            seq = value.optInt("seq"); inputRevision = value.optLong("userInputRevision", -1);
            progressParkRevision = value.optLong("progressParkRevision", -1);
            event = value.optString("event", null); title = value.optString("threadTitle", null);
            JSONObject source = value.optJSONObject("origin"); origin = source == null ? null : source.optString("clientId");
            start = value.optInt("rawStart", -1); end = value.optInt("rawEnd", -1);
            text = value.optString("text", null); paragraph = value.optBoolean("paragraphEnd"); reason = value.optString("reason", null);
        }
    }
    /** Retain offsets into the single source buffer, never a second copy of the text or envelope. */
    private static final class Segment {
        final String kind, reason;
        final int start, end;
        final boolean paragraph;
        private int words = -1;
        Segment(Frame frame) {
            kind = frame.kind; reason = frame.reason; start = frame.start; end = frame.end; paragraph = frame.paragraph;
        }
        boolean matches(Frame frame, StringBuilder source) {
            return kind.equals(frame.kind) && start == frame.start && end == frame.end && paragraph == frame.paragraph &&
                Objects.equals(reason, frame.reason) && (frame.text == null || source.substring(start, end).equals(frame.text));
        }
        int words(StringBuilder source) {
            if (words < 0) words = countWords(source.substring(start, end));
            return words;
        }
        static int countWords(String input) {
            String text = input.replace('–', ' ').replace('—', ' ');
            BreakIterator bounds = BreakIterator.getWordInstance(Locale.ROOT);
            bounds.setText(text);
            Matcher lettersOrNumbers = WORD_CHARACTER.matcher(text);
            Matcher otherNumbers = OTHER_NUMBERS.matcher(text);
            int count = 0, previousEnd = -1;
            for (int from = bounds.first(), to = bounds.next(); to != BreakIterator.DONE; from = to, to = bounds.next()) {
                if (!lettersOrNumbers.region(from, to).find()) continue;
                // A standalone fraction counts as a word. An adjacent suffix such as m² stays with its unit.
                boolean numericSuffix = previousEnd == from && otherNumbers.region(from, to).matches();
                boolean joinedWord = previousEnd >= 0 && from == previousEnd + 1 && joinsWords(text.charAt(previousEnd));
                if (!numericSuffix && !joinedWord && ++count == LONG_PARAGRAPH_WORDS) break;
                previousEnd = to;
            }
            return count;
        }
        private static boolean joinsWords(char c) {
            return c == '\'' || c == '‘' || c == '’' || c == '-' || c == '‐' || c == '‑';
        }
    }
    static final class Part {
        final String text;
        final int rawEnd, preparedEnd, preambleEnd, groupEnd;
        Part(String text, int rawEnd, int preparedEnd, int preambleEnd, int groupEnd) {
            this.text = text; this.rawEnd = rawEnd; this.preparedEnd = preparedEnd; this.preambleEnd = preambleEnd;
            this.groupEnd = groupEnd;
        }
    }
    private static IllegalArgumentException invalid() { return new IllegalArgumentException("invalid_early_reply"); }
    final String id, event, thread, turn, item, title, origin;
    final long generation, inputRevision, progressParkRevision, opened;
    String reservation;
    long lastSpan, urgentSince = -1;
    boolean detached, skipped;
    private String endReason;
    private final ArrayList<Segment> frames = new ArrayList<>();
    private StringBuilder source = new StringBuilder();
    private int rawBytes, rawEnd, preparedEnd, preambleEnd, groupEnd;
    private byte[] rawHash, preparedHash;
    private String mode, cachedPrepared, preamble;
    private int cachedRawEnd = -1;
    private boolean cleanup, announceEvents, requested, prefixAudible = true;
    private int limit;

    NativeEarlyReply(Frame first, long now) {
        if (!first.kind.equals("begin")) throw invalid();
        id = first.id; event = first.event; thread = first.thread; turn = first.turn; item = first.item; title = first.title;
        origin = first.origin; generation = first.generation; inputRevision = first.inputRevision; progressParkRevision = first.progressParkRevision; opened = now;
        accept(first, now);
    }
    boolean owns(Frame frame) {
        return id.equals(frame.id) && thread.equals(frame.thread) && turn.equals(frame.turn) && item.equals(frame.item) && generation == frame.generation;
    }
    /** Returns false for an exact repeat. Callers detach on sequence, source or capacity disagreement. */
    boolean accept(Frame frame, long now) {
        if (!owns(frame)) throw invalid();
        if (detached) return false;
        if (frame.seq < frames.size()) {
            boolean sameBegin = frame.seq != 0 || event.equals(frame.event) && Objects.equals(title, frame.title) &&
                Objects.equals(origin, frame.origin) && inputRevision == frame.inputRevision && progressParkRevision == frame.progressParkRevision;
            if (sameBegin && frames.get(frame.seq).matches(frame, source)) return false;
            throw invalid();
        }
        if (frame.seq != frames.size() || yielded() && !frame.kind.equals("cancel")) throw invalid();
        if (frame.text != null) {
            int bytes = rawBytes + NativeVoiceJson.bytes(frame.text);
            if (frame.start != source.length() || bytes > MAX_BYTES || frame.text.isEmpty() && frames.get(frame.seq-1).paragraph) throw invalid();
            rawBytes = bytes; source.append(frame.text); lastSpan = now;
        } else endReason = frame.reason;
        frames.add(new Segment(frame)); return true;
    }
    boolean yielded() { return endReason != null; }
    int pendingBytes() { return rawBytes; }
    void freeze(String mode, NativeVoiceSettings settings, int limit) {
        if (requested) return;
        this.mode = mode;
        if (cleanup != settings.flag("cleanSpeechText")) cachedRawEnd = -1;
        cleanup = settings.flag("cleanSpeechText");
        announceEvents = settings.flag("announceEvents"); this.limit = limit;
        String label = event.equals("turn.progress") ? "Agent progress" : "Agent finished";
        preamble = announceEvents ? NativeVoiceQueue.assemble(Arrays.asList(label, title), cleanup) : "";
    }
    void requested() { requested = true; }
    private static String prepare(String value, boolean cleanup) {
        return NativeSpeechText.prepare(cleanup ? value : value.trim(), cleanup);
    }
    private String prepared(int end) {
        if (cachedRawEnd != end) {
            cachedPrepared = prepare(source.substring(0, end), cleanup); cachedRawEnd = end;
        }
        return cachedPrepared;
    }

    /** Preview after a physically drained or reserved part. Preview never commits or consumes text. */
    Part next(Part reserved) {
        if (detached || mode == null) return null;
        int raw = reserved == null ? rawEnd : reserved.rawEnd;
        int spoken = reserved == null ? preparedEnd : reserved.preparedEnd;
        int headerEnd = reserved == null ? preambleEnd : reserved.preambleEnd;
        int group = reserved == null ? groupEnd : reserved.groupEnd;
        int headerStart = skipSeparators(preamble, headerEnd);
        if (headerStart < preamble.length()) {
            String text = NativeVoiceQueue.firstChunk(preamble, headerStart, limit);
            return new Part(text, raw, spoken, headerStart + text.length(), group);
        }
        String previous = prepared(raw);
        if (spoken > previous.length()) throw invalid();
        boolean insideSentence = spoken < previous.length();
        boolean roomForNextSentence = raw < source.length() && previous.length() - skipSeparators(previous, spoken) < limit;
        int end = insideSentence && !roomForNextSentence ? raw
            : readyEnd(raw, spoken, group, insideSentence ? previous.substring(spoken) : "");
        if (!insideSentence && end == raw) return null;
        group = Math.max(group, end);
        String text = prepared(end);
        int start = skipSeparators(text, spoken);
        if (text.length() - start > limit) {
            // An eligible group can exceed the device limit. Keep its remainder eligible across physical requests.
            ArrayList<Integer> sentenceEnds = new ArrayList<>();
            if (insideSentence) sentenceEnds.add(raw);
            for (Segment frame : frames) if (frame.start < frame.end && frame.end > raw && frame.end <= end) sentenceEnds.add(frame.end);
            end = fittingEnd(sentenceEnds, spoken);
            text = prepared(end);
            start = skipSeparators(text, spoken);
        }
        if (!text.startsWith(previous)) throw invalid();
        if (start == text.length()) return null;
        String chunk = NativeVoiceQueue.firstChunk(text, start, limit);
        return new Part(chunk, end, start + chunk.length(), headerEnd, group);
    }
    private static int skipSeparators(String text, int start) {
        while (start < text.length() && Character.isWhitespace(text.charAt(start))) start++;
        return start;
    }
    /** Choose the farthest eligible boundary that fits. The first qualifying group can span multiple requests. */
    private int readyEnd(int raw, int spoken, int owedThrough, String remainingSentence) {
        ArrayList<Integer> eligible = new ArrayList<>();
        int words = 0, paragraphWords = 0;
        if (!remainingSentence.isEmpty()) {
            eligible.add(raw);
            words = Segment.countWords(remainingSentence);
        }
        int minimum = mode.equals("responsive") ? RESPONSIVE_WORDS : BALANCED_WORDS;
        // Only a complete source can release a new group below the word minimum.
        boolean complete = "item_done".equals(endReason);
        boolean waitForParagraph = mode.equals("natural") && !yielded();
        for (Segment frame : frames) {
            if (frame.end < 0) continue;
            int count = frame.words(source);
            paragraphWords += count;
            if (frame.end > raw) {
                words += count;
                if (frame.end <= owedThrough || complete || words >= minimum &&
                    (!waitForParagraph || frame.paragraph || paragraphWords >= LONG_PARAGRAPH_WORDS))
                    eligible.add(frame.end);
            }
            if (frame.paragraph) paragraphWords = 0;
        }
        return eligible.isEmpty() ? raw : fittingEnd(eligible, spoken);
    }
    private int fittingEnd(List<Integer> ends, int spoken) {
        int first = 0, last = ends.size() - 1;
        // Usually the entire backlog fits. Only render intermediate prefixes when the size limit is binding.
        String text = prepared(ends.get(last));
        if (text.length() - skipSeparators(text, spoken) <= limit) return ends.get(last);
        while (first < last) {
            int middle = (first + last + 1) / 2;
            text = prepared(ends.get(middle));
            if (text.length() - skipSeparators(text, spoken) <= limit) first = middle;
            else last = middle - 1;
        }
        return ends.get(first);
    }
    boolean matchesNotice(NativeVoiceQueue.Item notice) {
        if (!event.equals(notice.event)) return false;
        if (!notice.progress()) return true;
        JSONObject progress = notice.envelope.optJSONObject("payload").optJSONObject("progress");
        return item.equals(progress.optString("itemId")) && progressParkRevision == notice.progressParkRevision;
    }
    private JSONObject spokenSection(JSONObject payload) {
        if (event.equals("turn.progress")) return payload.optJSONObject("progress");
        JSONObject result = payload.optJSONObject("assistantResult");
        return result == null ? null : result.optJSONObject("final");
    }
    boolean agreesWith(Part part, NativeVoiceQueue.Item terminal) {
        if (part == null || part.rawEnd == 0) return true;
        JSONObject section = spokenSection(terminal.envelope.optJSONObject("payload"));
        if (section == null) return false;
        String raw = section.optString("text");
        return matchesLivePrefix(raw, prepare(raw, cleanup), part.rawEnd, part.preparedEnd);
    }
    private boolean matchesLivePrefix(String raw, String authoritative, int end, int spoken) {
        String prefix = prepared(end).substring(0, spoken);
        return raw.startsWith(source.substring(0, verifiedEnd(end, prefix))) && authoritative.startsWith(prefix);
    }
    void drained(Part part) { drained(part, true); }
    void drained(Part part, boolean submitted) {
        if (part == null || detached) return;
        if (part.preparedEnd > preparedEnd && !submitted) prefixAudible = false;
        rawEnd = part.rawEnd; preparedEnd = part.preparedEnd; preambleEnd = part.preambleEnd; groupEnd = part.groupEnd;
    }
    private int verifiedEnd(int sentenceEnd, String preparedPrefix) {
        // Ordinary prose maps directly even when a provider request ended mid-sentence.
        return preparedPrefix.length() <= sentenceEnd && preparedPrefix.contentEquals(source.subSequence(0, preparedPrefix.length()))
            ? preparedPrefix.length() : sentenceEnd;
    }
    void detach() {
        if (detached) return;
        if (preparedEnd > 0) {
            String prefix = prepared(rawEnd).substring(0, preparedEnd);
            rawEnd = verifiedEnd(rawEnd, prefix);
            rawHash = hash(source.substring(0, rawEnd)); preparedHash = hash(prefix);
        }
        frames.clear(); frames.trimToSize(); source = null; cachedPrepared = null; cachedRawEnd = -1; rawBytes = 0; detached = true;
    }
    private static byte[] hash(String value) {
        try { return MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)); }
        catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }
    /** Reconcile once, at activation after any other speaker, against the terminal's whole selected document. */
    String terminal(NativeVoiceQueue.Item notice, NativeVoiceSettings settings, String lastOwner) {
        detach();
        notice.clearListenBody();
        if (notice.readsDirectReply(settings)) {
            JSONObject payload = notice.envelope.optJSONObject("payload");
            boolean clean = settings.flag("cleanSpeechText");
            String header = "";
            if (settings.flag("announceEvents")) {
                header = preamble != null && id.equals(lastOwner) ? preamble.substring(preambleEnd).trim()
                    : NativeVoiceQueue.speech(payload, true, "none", clean);
            }
            NativeVoiceQueue.DirectReply body = notice.directReply(clean);
            if (body == null) return header;
            String remainder = body.speech;
            if (body.isFinal && preparedEnd > 0 && prefixAudible && matchesDrainedPrefix(body.raw, body.speech))
                remainder = body.speech.substring(preparedEnd).trim();
            return notice.presentBody(header, remainder, body.truncated, clean);
        }
        return continuation(notice, settings, lastOwner);
    }
    /** Inspect the actual continuation after the preceding drain without consuming its staged successor. */
    boolean startsWithStaged(Part part, NativeVoiceQueue.Item notice, NativeVoiceSettings settings, String lastOwner) {
        if (!settings.mode().equals("speak") || notice.readsDirectReply(settings)) return false;
        if (part.preparedEnd > preparedEnd) {
            if (!settings.text("readAloud").equals("messages") || announceEvents && !id.equals(lastOwner)) return false;
            if (preparedEnd == 0 && event.equals("turn.completed")) {
                // When only the title has played, earlier selected phases still precede the final body,
                // even when a provisional answer happens to start with exactly the same words.
                JSONObject result = notice.envelope.optJSONObject("payload").optJSONObject("assistantResult");
                for (String phase : NativeVoiceProtocol.RESULT_PHASES) {
                    if (phase.equals("final")) break;
                    JSONObject section = result == null ? null : result.optJSONObject(phase);
                    if (section != null && (section.has("truncation") || !prepare(section.optString("text"), cleanup).isEmpty())) return false;
                }
            }
        }
        return continuation(notice, settings, lastOwner).startsWith(part.text);
    }
    private String continuation(NativeVoiceQueue.Item notice, NativeVoiceSettings settings, String lastOwner) {
        if (notice.speech.isEmpty() || !settings.mode().equals("speak")) return "";
        JSONObject payload = notice.envelope.optJSONObject("payload");
        if (!settings.text("readAloud").equals("messages")) {
            if (!settings.flag("announceEvents")) return "";
            if (preambleEnd > 0) {
                String remaining = preamble.substring(preambleEnd).trim();
                if (remaining.isEmpty() || id.equals(lastOwner)) return remaining;
            }
            return NativeVoiceQueue.speech(payload, true, "none", settings.flag("cleanSpeechText"));
        }
        if (mode == null || preambleEnd == 0 && preparedEnd == 0) return notice.speech;
        String remaining = remainingSpeech(payload);
        if (!announceEvents || remaining.isEmpty()) return remaining;
        String header = id.equals(lastOwner) ? preamble.substring(preambleEnd).trim()
            : NativeVoiceQueue.speech(payload, true, "none", cleanup);
        return header.isEmpty() ? remaining : header + (cleanup ? "\n\n" : "\n") + remaining;
    }
    private String remainingSpeech(JSONObject payload) {
        if (preparedEnd == 0) return NativeVoiceQueue.speech(payload, false, "messages", cleanup);
        JSONObject section = spokenSection(payload);
        String raw = section == null ? "" : section.optString("text", "");
        String authoritative = prepare(raw, cleanup);
        if (!matchesDrainedPrefix(raw, authoritative)) return NativeVoiceQueue.speech(payload, false, "messages", cleanup);
        ArrayList<String> parts = new ArrayList<>();
        add(parts, authoritative.substring(preparedEnd).trim());
        if (section != null && section.has("truncation")) add(parts, "The remaining response was truncated.");
        JSONObject result = payload.optJSONObject("assistantResult");
        if (result != null) for (String phase : NativeVoiceProtocol.RESULT_PHASES) {
            JSONObject other = result.optJSONObject(phase);
            if (phase.equals("final") || other == null) continue;
            add(parts, prepare(other.optString("text"), cleanup));
            if (other.has("truncation")) add(parts, "The remaining response was truncated.");
        }
        return String.join(cleanup ? "\n\n" : "\n", parts);
    }
    private boolean matchesDrainedPrefix(String raw, String authoritative) {
        if (!detached) return matchesLivePrefix(raw, authoritative, rawEnd, preparedEnd);
        return raw.length() >= rawEnd && authoritative.length() >= preparedEnd &&
            Arrays.equals(rawHash, hash(raw.substring(0, rawEnd))) && Arrays.equals(preparedHash, hash(authoritative.substring(0, preparedEnd)));
    }
    private static void add(List<String> parts, String text) { if (!text.trim().isEmpty()) parts.add(text); }
}
