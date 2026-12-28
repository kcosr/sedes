package dev.sedes.local;

import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import org.json.JSONObject;

/** The floating bar shares the widget's speech controls and can also act on visible Chat and Realtime. */
record NativeVoiceOverlayState(NativeVoiceWidgetState view, Action targetAction, JSONObject realtime) {
    // Two calls or visible Chats can reuse the same speech action token.
    static boolean sameControls(JSONObject before, JSONObject after) {
        return before.optLong("settingsRevision") == after.optLong("settingsRevision") &&
            before.optJSONObject("realtime").optLong("generation") == after.optJSONObject("realtime").optLong("generation") &&
            before.optJSONObject("foreground").optString("threadId").equals(after.optJSONObject("foreground").optString("threadId")) &&
            retainedRevision(before) == retainedRevision(after);
    }

    static long retainedRevision(JSONObject state) {
        JSONObject retained = state.optJSONObject("retainedVoiceTarget");
        return retained == null ? -1 : retained.optLong("revision", -1);
    }

    static NativeVoiceOverlayState from(Frame frame, JSONObject state) {
        if (frame.scope().connection() != state.optLong("connectionGeneration"))
            return new NativeVoiceOverlayState(NativeVoiceWidgetState.open("Open Sedes"), null, null);
        JSONObject settings = state.optJSONObject("settings");
        if ("off".equals(settings.optString("audioMode")))
            return new NativeVoiceOverlayState(new NativeVoiceWidgetState("Sedes Voice", "Voice off",
                false, false, false, false, Leading.OFF, null, null, null, null, false), null, null);
        if ("realtime".equals(settings.optString("audioMode")))
            return call(state, settings, state.optJSONObject("realtime"));
        NativeVoiceWidgetState view = frame.view();
        // As in Chat, Stop can end the interaction after the recording itself can no longer be cancelled.
        if (frame.scope().session() != null && frame.scope().interaction() != null && view.stop() == null &&
                state.optJSONObject("actions").optBoolean("canStop")) {
            view = new NativeVoiceWidgetState(view.title(), view.status(), view.listening(), view.held(),
                view.holdDefault(), view.picking(), view.leading(), view.secondary(), END, view.primary(),
                view.body(), view.handsFree());
        }
        return new NativeVoiceOverlayState(view, shortcut(frame, state), null);
    }

    boolean allows(Action action) {
        return action != null && (action == targetAction || view.allows(action) || action == OPEN_SETTINGS ||
            action == OPEN && (view.primary() == OPEN || view.body() == OPEN));
    }

    private static Action shortcut(Frame frame, JSONObject state) {
        JSONObject foreground = state.optJSONObject("foreground");
        if (frame.checkingTarget() || frame.scope().session() == null || foreground == null || !foreground.optBoolean("visible")) return null;
        String thread = foreground.isNull("threadId") ? "" : foreground.optString("threadId");
        if (thread.isEmpty() || thread.equals(frame.scope().target())) return null;
        // The projected frame masks the picker while a destination check is in flight.
        if (frame.view().picking())
            return NativeVoiceRuntimeService.retainedIdleControls(state) ? RELEASE_TARGET : TARGET;
        JSONObject active = state.optJSONObject("active"), actions = state.optJSONObject("actions");
        // An interruptible reply can move to visible Chat, but cannot use the arbitrary thread picker.
        return active != null && active.optJSONObject("interruption") != null &&
            actions.optBoolean("canSkip") && actions.optBoolean("canRetarget") ? TARGET : null;
    }

    private static NativeVoiceOverlayState call(JSONObject state, JSONObject settings, JSONObject call) {
        if (call == null) return new NativeVoiceOverlayState(NativeVoiceWidgetState.open("Open Sedes"), null, null);
        String phase = call.optString("phase");
        Action secondary = null, stop = null, primary = null;
        String title = "Realtime", status;
        if (phase.equals("idle")) {
            boolean hasThread = !settings.isNull("voiceThreadId");
            if (hasThread) title = threadTitle(settings, "voiceThreadTitle");
            String error = call.isNull("error") ? null : call.optString("error");
            String notice = error != null ? error : call.optBoolean("endedForInactivity") ? "Call ended due to inactivity" : null;
            String blocked = startBlock(state, call, notice);
            if (blocked != null) {
                status = blocked;
                primary = OPEN;
            } else {
                status = notice != null ? notice : hasThread ? "Ready · Realtime" : "Choose a default thread for thread calls";
                secondary = CALL_GPT;
                // The server validates the default thread's availability and backing state at call start.
                if (hasThread) primary = CALL_THREAD;
            }
        } else if (phase.equals("connecting") || phase.equals("active") || phase.equals("ending")) {
            JSONObject target = call.optJSONObject("target");
            if (target != null && target.optString("kind").equals("thread")) title = threadTitle(target, "threadTitle");
            else if (target != null && target.optString("kind").equals("responses")) title = "GPT call";
            status = NativeVoiceRuntimeService.realtimeLabel(call);
            if (!phase.equals("ending")) stop = HANG_UP;
            if (phase.equals("active")) {
                primary = call.optBoolean("muted") ? UNMUTE : MUTE;
                // Keep the live camera visible when a narrow status row also shows cost.
                if (call.optBoolean("videoSharing")) status = "Sharing camera" +
                    (call.optBoolean("standby") ? " · Standby" : "") + (call.optBoolean("muted") ? " · Muted" : "");
                if (call.optBoolean("videoAvailable"))
                    secondary = call.optBoolean("videoSharing") ? STOP_CAMERA : CAMERA;
            }
        } else {
            status = "Open Sedes";
            primary = OPEN;
        }
        return new NativeVoiceOverlayState(new NativeVoiceWidgetState(title, status, false, false, false, false,
            Leading.NONE, secondary, stop, primary, OPEN, false), null, call);
    }

    private static String threadTitle(JSONObject target, String key) {
        String title = target.isNull(key) ? null : NativeVoiceTitle.target(target.optString(key));
        return title == null ? "Untitled thread" : title;
    }

    private static String startBlock(JSONObject state, JSONObject call, String notice) {
        JSONObject other = call.optJSONObject("otherCall");
        if (other != null) {
            String device = other.optString("deviceName");
            return switch (other.optString("phase")) {
                case "connecting" -> "Connecting on " + device + "…";
                case "ending" -> "Ending call on " + device + "…";
                default -> (other.optBoolean("standby") ? "Call standby on " : "Call active on ") + device;
            };
        }
        if (state.optString("readiness").equals("storageUnavailable")) return "Voice storage is unavailable";
        if (state.isNull("clientConnectionToken") || state.optString("clientConnectionToken").isEmpty()) return "Connect to Sedes to start a call";
        return switch (call.optString("availability")) {
            case "available" -> null;
            case "unavailable" -> call.isNull("error") ? "Realtime is unavailable on this server" : call.optString("error");
            default -> notice != null ? notice : "Checking Realtime availability…";
        };
    }
}
