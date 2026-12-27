package dev.sedes.local;

import java.util.UUID;
import org.json.JSONObject;

/** Only the presentation and an opaque, process-local action key go to the launcher. */
record NativeVoiceWidgetState(String title, String status, boolean listening, boolean held, boolean holdDefault,
    boolean picking, Leading leading, Action secondary, Action stop, Action primary, Action body) {
    enum Leading { NONE, HOME, AUDIO, WORKING, SPEAKING, MIC, MIC_AND_SPEECH }
    enum Action { OPEN, OPEN_THREAD, PICK, HOME, START, HOLD, RELEASE, CANCEL, SEND, RECORD, SKIP, STOP, END, LISTEN }

    /** Actions stay valid through cosmetic updates, never through a change of owner or destination. */
    record Scope(long connection, String session, long targetRevision, String target, String interaction,
            String recording, String defaultId, boolean selectable, boolean startHeld) {}
    record Frame(String token, Scope scope, NativeVoiceWidgetState view, String lastViewedId) {
        static Frame from(Frame previous, JSONObject state, String session, String lastViewedId) {
            JSONObject active = state.optJSONObject("active");
            JSONObject recording = active == null ? null : active.optJSONObject("recording");
            JSONObject settings = state.optJSONObject("settings");
            JSONObject target = NativeVoiceRuntimeService.notificationTarget(state);
            String id = target.isNull("threadId") ? null : target.optString("threadId");
            String defaultId = settings.isNull("voiceThreadId") ? null : settings.optString("voiceThreadId");
            NativeVoiceWidgetState view = project(state, session != null, settings, active, recording, id,
                target.isNull("threadTitle") ? null : NativeVoiceTitle.target(target.optString("threadTitle")), defaultId != null);
            Scope scope = new Scope(state.optLong("connectionGeneration"), session, state.optLong("idleTargetRevision"),
                id, active == null ? null : active.optString("id"), recording == null ? null : recording.optString("id"),
                defaultId, view.picking, view.primary == Action.START && view.holdDefault);
            String token = previous != null && previous.scope.equals(scope) ? previous.token : UUID.randomUUID().toString();
            return new Frame(token, scope, view, lastViewedId);
        }
        boolean accepts(String expected, Action action) {
            return token.equals(expected) && scope.session != null && view.allows(action);
        }
    }

    boolean allows(Action action) {
        if (action == null || action == Action.OPEN) return false;
        return switch (action) {
            case OPEN_THREAD -> body == Action.OPEN_THREAD;
            case PICK -> picking;
            case HOME -> leading == Leading.HOME;
            default -> action == primary || action == stop || action == secondary;
        };
    }

    static NativeVoiceWidgetState open(String reason) {
        return new NativeVoiceWidgetState("Sedes Voice", reason, false, false, false, false, Leading.NONE, null, null, Action.OPEN, Action.OPEN);
    }

    NativeVoiceWidgetState checking() {
        return new NativeVoiceWidgetState(title, "Checking thread…", listening, held, holdDefault, false, Leading.WORKING, null, stop, null, body);
    }

    boolean busy() {
        return !picking && primary == null && secondary == null && stop == null;
    }

    private static NativeVoiceWidgetState project(JSONObject state, boolean session, JSONObject settings,
            JSONObject active, JSONObject recording, String id, String title, boolean hasDefault) {
        String mode = settings.optString("audioMode"), phase = state.optString("phase");
        if (mode.equals("realtime")) {
            JSONObject call = state.optJSONObject("realtime");
            return open(call == null || call.optString("phase").equals("idle") ? "Realtime" : NativeVoiceRuntimeService.realtimeLabel(call));
        }
        if (!session || !mode.equals("input") && !mode.equals("speak")) return open(switch (state.optString("readiness")) {
            case "off" -> "Voice off";
            case "permissionRequired" -> "Allow microphone";
            case "speechConfigurationRequired" -> "Set up voice";
            case "starting", "connecting" -> "Connecting…";
            case "needsResume" -> "Resume in Sedes";
            default -> "Open Sedes";
        });
        JSONObject actions = state.optJSONObject("actions");
        boolean idle = phase.equals("idle") && active == null;
        if (active == null && state.optJSONObject("recordingRecovery") != null) return open("Saved dictation");
        if (idle && !actions.optBoolean("canStart")) return open("Check voice in Sedes");
        if (active == null && !idle) return open("Open Sedes");
        boolean listening = phase.equals("listening") && recording != null;
        boolean held = recording != null && recording.optBoolean("keepListening");
        boolean pick = idle || listening && actions.optBoolean("canRetarget");
        Leading leading;
        if (pick && hasDefault) leading = Leading.HOME;
        else if (NativeVoiceRuntimeService.interruptionArmed(active)) {
            leading = phase.equals("speaking") ? Leading.MIC_AND_SPEECH : Leading.MIC;
        } else leading = switch (phase) {
            case "idle" -> Leading.AUDIO;
            case "speaking" -> Leading.SPEAKING;
            case "listening" -> Leading.MIC;
            default -> Leading.WORKING;
        };
        boolean handsFree = active != null && active.optBoolean("continuous");
        String label = NativeVoiceRuntimeService.voiceLabel(phase, active);
        String name = id == null ? (pick ? "Choose thread" : "Sedes Voice") : title == null ? "Untitled thread" : title;
        Action secondary = null, stop = null, primary = null;
        if (idle) {
            label = switch (state.optString("readiness")) {
                case "notificationsUnavailable" -> "Notifications unavailable";
                case "notificationsConnecting" -> "Connecting notifications…";
                default -> "Ready · " + (mode.equals("input") ? "Input" : "Speak");
            };
            if (id != null) primary = Action.START;
        } else if (actions.optBoolean("canSkip")) {
            if (handsFree) {
                stop = Action.END;
                primary = Action.LISTEN;
            } else {
                JSONObject queue = state.optJSONObject("queue");
                if (settings.optBoolean("autoListen") || queue != null && queue.optInt("count") > 0) secondary = Action.SKIP;
                if (actions.optBoolean("canStop")) stop = Action.STOP;
                if (actions.optBoolean("canRecordDuringPlayback")) primary = Action.RECORD;
            }
        } else {
            if (listening && actions.optBoolean("canSetKeepListening")) secondary = held ? Action.RELEASE : Action.HOLD;
            if (listening && actions.optBoolean("canSend")) primary = Action.SEND;
            if (actions.optBoolean("canStop") && switch (phase) {
                case "validating", "announcing", "arming", "listening", "recognizing" -> true;
                default -> false;
            }) stop = Action.CANCEL;
            if (listening && recording.optBoolean("reconnecting")) label = "Listening · Reconnecting";
        }
        return new NativeVoiceWidgetState(name, label, listening, held, settings.optBoolean("keepListeningByDefault"),
            pick, leading, secondary, stop, primary, id == null ? Action.OPEN : Action.OPEN_THREAD);
    }
}
