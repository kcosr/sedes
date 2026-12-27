package dev.sedes.local;

import android.content.Context;
import android.content.Intent;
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

    record Options(boolean video, boolean screenOff, boolean showCost, boolean tapToRecord) {}

    @PluginMethod public void configure(PluginCall call) {
        try {
            JSObject args = call.getData();
            NativeVoiceJson.keys(args, "video", "keepSharingWithScreenOff", "showCallCost", "tapToRecord");
            boolean video = NativeVoiceJson.bool(args, "video");
            boolean screenOff = NativeVoiceJson.bool(args, "keepSharingWithScreenOff");
            Options options = new Options(video, video && screenOff, NativeVoiceJson.bool(args, "showCallCost"),
                NativeVoiceJson.bool(args, "tapToRecord"));
            getBridge().executeOnMainThread(() -> {
                if (runtime.floatingPlugin != this) { call.reject("Voice window changed."); return; }
                runtime.configureFloating(options);
                call.resolve(visibility());
            });
        } catch (IllegalArgumentException error) {
            call.reject("Invalid floating voice preferences.");
        }
    }

    private JSObject visibility() {
        JSObject state = new JSObject();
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
