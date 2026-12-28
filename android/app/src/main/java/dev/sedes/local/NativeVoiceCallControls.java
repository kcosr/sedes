package dev.sedes.local;

import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import org.json.JSONObject;

/** Both Android bars use the same call destinations, actions and live status. */
final class NativeVoiceCallControls {
    private NativeVoiceCallControls() {}

    static NativeVoiceWidgetState project(JSONObject state, boolean widget) {
        JSONObject settings = state.optJSONObject("settings"), call = state.optJSONObject("realtime");
        if (call == null) return NativeVoiceWidgetState.open("Open Sedes");
        String phase = call.optString("phase");
        Action secondary = null, stop = null, primary = null;
        String title = "Realtime", status;
        if (phase.equals("idle")) {
            boolean hasThread = !settings.isNull("voiceThreadId");
            if (hasThread) title = threadTitle(settings, "voiceThreadTitle");
            String error = call.isNull("error") ? null : call.optString("error");
            String notice = error != null ? error : call.optBoolean("endedForInactivity") ? "Call ended due to inactivity" : null;
            String blocked = startBlock(state, call, notice, widget);
            if (blocked != null) {
                status = blocked;
                primary = OPEN;
            } else {
                if (notice != null) status = notice;
                else if (widget && "unknown".equals(call.optString("availability"))) status = "Realtime";
                else status = hasThread ? "Ready · Realtime" : "Choose a default thread for thread calls";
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
        return new NativeVoiceWidgetState(title, status, false, false, false, false,
            Leading.NONE, secondary, stop, primary, OPEN, false);
    }

    private static String threadTitle(JSONObject target, String key) {
        String title = target.isNull(key) ? null : NativeVoiceTitle.target(target.optString(key));
        return title == null ? "Untitled thread" : title;
    }

    private static String startBlock(JSONObject state, JSONObject call, String notice, boolean widget) {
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
            // The launcher never holds a status subscription. A tap checks availability once.
            case "unknown" -> widget ? null : notice != null ? notice : "Checking Realtime availability…";
            default -> "Open Sedes";
        };
    }
}
