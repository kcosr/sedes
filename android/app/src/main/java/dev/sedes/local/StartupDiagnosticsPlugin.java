package dev.sedes.local;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import static dev.sedes.local.StartupDiagnosticsLog.Mark;

@CapacitorPlugin(name = "StartupDiagnostics")
public final class StartupDiagnosticsPlugin extends Plugin {
    private StartupDiagnostics diagnostics;

    @Override public void load() {
        diagnostics = ((MainActivity) getActivity()).startup;
    }

    @Override protected void handleOnResume() {
        int id = diagnostics.attempt();
        if (id != 0 && hasListeners("foreground")) {
            diagnostics.mark(Mark.foregroundSent);
            notifyListeners("foreground", new JSObject().put("id", id));
        }
    }

    @PluginMethod public void report(PluginCall call) {
        Integer id = call.getInt("id");
        if (id == null) { call.reject("Invalid resume attempt."); return; }
        diagnostics.webWork(id, call.getData(), call);
    }

    @PluginMethod public void read(PluginCall call) { diagnostics.read(call); }
    @PluginMethod public void clear(PluginCall call) { diagnostics.clear(call); }
    @PluginMethod public void setEnabled(PluginCall call) {
        Object enabled = call.getData().opt("enabled");
        if (!(enabled instanceof Boolean)) { call.reject("Expected a diagnostic setting."); return; }
        diagnostics.setEnabled((Boolean) enabled, call);
    }

    @PluginMethod public void bootstrap(PluginCall call) {
        int id = diagnostics.attempt();
        diagnostics.webMark(id, Mark.webBootstrap, getBridge().getWebView());
        call.resolve(new JSObject().put("id", id));
    }

    @PluginMethod public void mark(PluginCall call) {
        Integer id = call.getInt("id");
        String event = call.getString("event");
        if (id == null || !("webResumed".equals(event) || "reactCommit".equals(event) ||
                "webVisible".equals(event) || "webFrames".equals(event))) {
            call.reject("Invalid startup milestone.");
            return;
        }
        diagnostics.webMark(id, Mark.valueOf(event), getBridge().getWebView());
        call.resolve();
    }
}
