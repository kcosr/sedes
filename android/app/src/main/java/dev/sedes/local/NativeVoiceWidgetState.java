package dev.sedes.local;

import java.util.Objects;
import java.util.UUID;
import org.json.JSONObject;

/** Only the presentation and an opaque, process-local action key go to the launcher. */
record NativeVoiceWidgetState(String title, String status, boolean listening, boolean held, boolean holdDefault,
    boolean picking, Leading leading, Action secondary, Action stop, Action primary, Action body, boolean handsFree) {
    enum Leading { NONE, OFF, HOME, AUDIO, WORKING, SPEAKING, MIC, MIC_AND_SPEECH }
    enum Action { OPEN, OPEN_THREAD, PICK, MODES, HOME, START, HOLD, RELEASE, CANCEL, SEND, RECORD, SKIP, STOP, END, LISTEN,
        START_HANDS_FREE, ENABLE_HANDS_FREE, DISABLE_HANDS_FREE,
        TARGET, RELEASE_TARGET, CALL_GPT, CALL_THREAD, MUTE, UNMUTE, HANG_UP, CAMERA, STOP_CAMERA, OPEN_SETTINGS,
        MODE_INPUT, MODE_SPEAK;

        boolean opensCallWindow() { return this == CALL_GPT || this == CALL_THREAD || this == CAMERA; }
        boolean callControl() {
            return opensCallWindow() || this == MUTE || this == UNMUTE || this == HANG_UP || this == STOP_CAMERA;
        }

        String speechMode() {
            return this == MODE_INPUT ? "input" : this == MODE_SPEAK ? "speak" : null;
        }

        boolean keepsPickerOpen() {
            return this == HOLD || this == RELEASE || this == ENABLE_HANDS_FREE || this == DISABLE_HANDS_FREE;
        }
    }

    /** Actions stay valid through cosmetic updates, never through a change of owner or destination. */
    record Scope(long connection, String session, long targetRevision, String target, String interaction,
            String recording, String defaultId, boolean selectable, boolean startHeld) {
        boolean sameOwner(Scope other) {
            return connection == other.connection && Objects.equals(session, other.session) &&
                Objects.equals(interaction, other.interaction) && Objects.equals(recording, other.recording);
        }
    }
    // The menu can outlive a settings edit or a Realtime call, neither of which
    // should invalidate a recording tap or dismiss an open thread picker.
    record ModeMenu(String key, String mode, long revision, long call) {}

    record Frame(String token, Scope scope, NativeVoiceWidgetState view, String lastViewedId, boolean checkingTarget,
            ModeMenu menu, NativeVoiceIndicator indicator) {
        static Frame from(Frame previous, JSONObject state, String session, String lastViewedId,
                boolean mutationPending) {
            JSONObject active = state.optJSONObject("active");
            JSONObject recording = active == null ? null : active.optJSONObject("recording");
            JSONObject settings = state.optJSONObject("settings");
            JSONObject target = NativeVoiceRuntimeService.notificationTarget(state);
            String id = target.isNull("threadId") ? null : target.optString("threadId");
            String defaultId = settings.isNull("voiceThreadId") ? null : settings.optString("voiceThreadId");
            NativeVoiceWidgetState view = project(state, session != null, settings, active, recording, id,
                target.isNull("threadTitle") ? null : NativeVoiceTitle.target(target.optString("threadTitle")), defaultId != null);
            String recordingId = recording == null ? null : recording.optString("id");
            // A Keep listening write briefly disables retargeting. Leave the picker open while
            // the same recording owns it. The projected actions still gate every actual tap.
            boolean pending = mutationPending && view.listening && previous != null && previous.scope.selectable &&
                recordingId != null && recordingId.equals(previous.scope.recording);
            Scope scope = new Scope(state.optLong("connectionGeneration"), session, state.optLong("idleTargetRevision"),
                id, active == null ? null : active.optString("id"), recordingId, defaultId,
                view.picking || pending, view.primary == Action.START && view.holdDefault);
            String token = previous != null && previous.scope.equals(scope) ? previous.token : UUID.randomUUID().toString();
            String mode = settings.optString("audioMode");
            JSONObject realtime = state.optJSONObject("realtime");
            ModeMenu menu = null;
            if (!state.isNull("identity") && (session != null || mode.equals("off") || mode.equals("realtime"))) {
                ModeMenu old = previous == null ? null : previous.menu;
                long revision = state.optLong("settingsRevision");
                long call = realtime == null ? 0 : realtime.optLong("generation");
                menu = old != null && token.equals(previous.token) && mode.equals(old.mode) &&
                        revision == old.revision && call == old.call ? old :
                    new ModeMenu(UUID.randomUUID().toString(), mode, revision, call);
            }
            return new Frame(token, scope, view, lastViewedId, false, menu,
                NativeVoiceIndicator.from(view, mode.equals("realtime") ? realtime : null));
        }
        Frame checking() {
            return new Frame(token, scope, view.checking(), lastViewedId, true, menu, indicator);
        }
        boolean ownsMenu(String key) {
            return menu != null && menu.key.equals(key);
        }
        boolean acceptsCall(String key, Action action) {
            return ownsMenu(key) && menu.mode.equals("realtime") && action.callControl() && view.allows(action);
        }
        boolean ownsPicker(String expected) {
            return token.equals(expected) && scope.session != null && scope.selectable;
        }
        boolean accepts(String expected, Action action) {
            return token.equals(expected) && scope.session != null && view.allows(action);
        }
    }

    Action longPress() {
        if (primary == Action.START) return Action.START_HANDS_FREE;
        if (primary == Action.SEND) return handsFree ? Action.DISABLE_HANDS_FREE : Action.ENABLE_HANDS_FREE;
        return null;
    }

    boolean allows(Action action) {
        if (action == null || action == Action.OPEN) return false;
        return switch (action) {
            case OPEN_THREAD -> body == Action.OPEN_THREAD;
            case PICK -> picking;
            case HOME -> leading == Leading.HOME;
            default -> action == primary || action == stop || action == secondary || action == longPress();
        };
    }

    static NativeVoiceWidgetState open(String reason) {
        return new NativeVoiceWidgetState("Sedes Voice", reason, false, false, false, false, Leading.NONE, null, null, Action.OPEN, Action.OPEN, false);
    }

    boolean speaking() { return leading == Leading.SPEAKING || leading == Leading.MIC_AND_SPEECH; }

    NativeVoiceWidgetState checking() {
        return new NativeVoiceWidgetState(title, "Checking thread…", listening, held, holdDefault, false,
            speaking() ? leading : Leading.WORKING, null, stop, null, body, handsFree);
    }

    boolean busy() {
        return !picking && primary == null && secondary == null && stop == null;
    }

    private static NativeVoiceWidgetState project(JSONObject state, boolean session, JSONObject settings,
            JSONObject active, JSONObject recording, String id, String title, boolean hasDefault) {
        String mode = settings.optString("audioMode"), phase = state.optString("phase");
        if (mode.equals("off") && !state.isNull("identity") && "off".equals(state.optString("readiness")))
            return new NativeVoiceWidgetState("Sedes Voice", "Voice off", false, false, false, false,
                Leading.OFF, null, null, Action.OPEN, Action.OPEN, false);
        if (mode.equals("realtime"))
            return state.isNull("identity") ? open("Open Sedes") : NativeVoiceCallControls.project(state, true);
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
            pick, leading, secondary, stop, primary, id == null ? Action.OPEN : Action.OPEN_THREAD, handsFree);
    }
}
