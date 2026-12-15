package dev.sedes.local;

import java.util.HashSet;
import java.util.Set;
import org.json.JSONObject;

/** One continuous submission may borrow the voice slot for its first spoken update. */
final class NativeVoiceFirstUpdate {
    static final long WAIT_MS = 8000;
    final String threadId, threadTitle;
    final long inputRevision;
    private final String clientId, previousTurnId;
    boolean started;
    final Set<String> predecessors = new HashSet<>();

    NativeVoiceFirstUpdate(String threadId, String threadTitle, long priorRevision, String previousTurnId, String clientId) {
        this.threadId = threadId;
        this.threadTitle = threadTitle;
        this.inputRevision = priorRevision + 1;
        this.previousTurnId = previousTurnId;
        this.clientId = clientId;
    }

    static boolean enabled(NativeVoiceSettings settings, JSONObject policy, String threadId) {
        if (!settings.flag("waitForFirstUpdate") || !settings.mode().equals("speak") ||
            !"messages".equals(settings.text("readAloud")) ||
            settings.flag("onlyVoiceThread") && !threadId.equals(settings.text("voiceThreadId")) ||
            policy == null || !policy.optBoolean("enabled") || policy.optBoolean("silenced")) return false;
        JSONObject delivery = policy.optJSONObject("delivery");
        JSONObject progress = delivery == null ? null : delivery.optJSONObject("turn.progress");
        return progress != null && "speak".equals(progress.optString("voice"));
    }

    boolean current(NativeVoiceQueue.Item item, JSONObject context) {
        return matches(item) && context.optLong("userInputRevision", -1) == inputRevision &&
            (!context.has("sourceTurnId") || item.turnId().equals(context.optString("sourceTurnId")));
    }

    boolean matches(NativeVoiceQueue.Item item) {
        if (!threadId.equals(item.threadId) || item.userInputRevision != inputRevision ||
            !item.progress() && !item.event.equals("turn.completed") ||
            item.origin != null && !item.origin.equals(clientId) ||
            !item.opening() && item.speech.isEmpty()) return false;
        String turnId = item.turnId();
        return turnId != null && !turnId.equals(previousTurnId);
    }
}
