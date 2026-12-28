package dev.sedes.local;

import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import org.json.JSONObject;

/** The floating bar adds actions for the visible Chat and its retained destination. */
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
            return new NativeVoiceOverlayState(NativeVoiceCallControls.project(state, false), null, state.optJSONObject("realtime"));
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
}
