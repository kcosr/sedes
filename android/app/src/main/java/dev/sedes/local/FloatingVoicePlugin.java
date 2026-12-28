package dev.sedes.local;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.UUID;

/** Device-local presentation only. All call, recording and target commands stay on the voice owner. */
@CapacitorPlugin(name = "FloatingVoice")
public final class FloatingVoicePlugin extends Plugin {
    private static final String OPEN = "dev.sedes.local.voice.OPEN_CONTROLS";
    private static String pendingOpen;
    private NativeVoiceRuntime runtime;

    @Override public void load() {
        runtime = NativeVoiceRuntime.get(getContext());
        runtime.floatingPlugin = this;
    }

    @Override protected void handleOnDestroy() {
        if (runtime.floatingPlugin == this) runtime.floatingPlugin = null;
    }

    record Options(boolean video, boolean screenOff, boolean showCost, boolean tapToRecord, boolean hideInApp) {}

    @PluginMethod public void configure(PluginCall call) {
        try {
            JSObject args = call.getData();
            NativeVoiceJson.keys(args, "video", "keepSharingWithScreenOff", "showCallCost", "tapToRecord", "hideInApp");
            boolean video = NativeVoiceJson.bool(args, "video");
            boolean screenOff = NativeVoiceJson.bool(args, "keepSharingWithScreenOff");
            Options options = new Options(video, video && screenOff, NativeVoiceJson.bool(args, "showCallCost"),
                NativeVoiceJson.bool(args, "tapToRecord"), NativeVoiceJson.bool(args, "hideInApp"));
            getBridge().executeOnMainThread(() -> {
                if (runtime.floatingPlugin != this) { call.reject("Voice window changed."); return; }
                runtime.configureFloating(options);
                call.resolve(visibility());
            });
        } catch (IllegalArgumentException error) {
            call.reject("Invalid floating voice preferences.");
        }
    }

    @PluginMethod public void getState(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            if (runtime.floatingPlugin != this) { call.reject("Voice window changed.", "voice_changed"); return; }
            call.resolve(visibility());
        });
    }

    @PluginMethod public void setEnabled(PluginCall call) {
        final boolean enabled;
        final long generation;
        try {
            JSObject args = call.getData();
            NativeVoiceJson.keys(args, "enabled", "expectedConnectionGeneration");
            enabled = NativeVoiceJson.bool(args, "enabled");
            generation = NativeVoiceJson.integer(args, "expectedConnectionGeneration", 0, NativeVoiceJson.MAX_SAFE_INTEGER);
        } catch (IllegalArgumentException invalid) {
            call.reject("Invalid floating voice request.", "invalid_arguments");
            return;
        }
        if (Build.VERSION.SDK_INT < 30 || !(getActivity() instanceof MainActivity activity)) {
            call.reject("Floating voice is unavailable.", "floating_voice_unavailable");
            return;
        }
        long page = activity.presentationGeneration();
        getBridge().executeOnMainThread(() -> {
            if (runtime.floatingPlugin != this || activity != getActivity() || !activity.canPresent(page) ||
                    !NativeVoiceControls.unlocked(activity) || generation != runtime.widgetFrame().scope().connection()) {
                call.reject("Voice window changed.", "voice_changed");
                return;
            }
            if (!enabled) {
                runtime.dismissOverlay();
            } else if (!runtime.floatingEnabled()) {
                String session = runtime.overlaySession();
                if (session == null) {
                    call.reject("Resume voice before showing the floating bar.", "resume_from_visible_app");
                    return;
                }
                try {
                    if (!Settings.canDrawOverlays(activity)) {
                        activity.startActivity(NativeVoiceOverlayActivity.setup(activity, session));
                    } else if (!runtime.showOverlay(session)) {
                        call.reject("Floating voice is unavailable.", "floating_voice_unavailable");
                        return;
                    }
                } catch (android.content.ActivityNotFoundException | SecurityException unavailable) {
                    call.reject("Floating voice is unavailable.", "floating_voice_unavailable");
                    return;
                }
            }
            call.resolve();
        });
    }

    private JSObject visibility() {
        JSObject state = new JSObject();
        state.put("supported", Build.VERSION.SDK_INT >= 30);
        state.put("enabled", runtime.floatingEnabled());
        state.put("visible", runtime.floatingVisible());
        return state;
    }

    void visibilityChanged() { notifyListeners("visibilityChanged", visibility()); }

    // Only a current tap on the native bar may reveal the sheet through the exported activity.
    static Intent controls(Context app) {
        pendingOpen = UUID.randomUUID().toString();
        return new Intent(app, MainActivity.class).setAction(OPEN).setIdentifier(pendingOpen)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    }

    static void handle(Intent intent) {
        if (!OPEN.equals(intent.getAction())) return;
        String id = intent.getIdentifier();
        intent.setIdentifier(null);
        if (id == null || !id.equals(pendingOpen)) return;
        pendingOpen = null;
        NativeVoiceRuntime owner = NativeVoiceRuntime.current();
        if (owner != null && owner.floatingPlugin != null)
            owner.floatingPlugin.notifyListeners("openControls", new JSObject(), true);
    }
}
