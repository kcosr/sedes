package dev.sedes.local;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicReference;

/** Debug builds only. A user-selected document is the sole destination for sensitive recordings. */
@CapacitorPlugin(name = "VoiceInputCapture")
public final class VoiceInputCapturePlugin extends Plugin {
    private final AtomicReference<VoiceInputCapture.Export> pending = new AtomicReference<>();
    private VoiceInputCapture capture;

    @Override public void load() { capture = NativeVoiceRuntime.get(getContext()).inputCaptures; }

    @PluginMethod public void status(PluginCall call) {
        try { call.resolve(new JSObject(capture.status().toString())); }
        catch (Exception error) { call.reject("Voice input capture unavailable."); }
    }
    @PluginMethod public void setEnabled(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) { call.reject("Expected a capture setting."); return; }
        capture.enabled(enabled);
        status(call);
    }
    @PluginMethod public void clear(PluginCall call) {
        capture.clear();
        status(call);
    }
    @PluginMethod public void exportZip(PluginCall call) {
        VoiceInputCapture.Export snapshot = capture.snapshot();
        if (snapshot.clips().isEmpty()) { call.reject("No recordings to export."); return; }
        if (!pending.compareAndSet(null, snapshot)) { call.reject("An export is already in progress."); return; }
        try {
            String timestamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/zip").putExtra(Intent.EXTRA_TITLE, "sedes-voice-" + timestamp + ".zip");
            startActivityForResult(call, intent, "saveResult");
        } catch (Exception error) {
            pending.set(null);
            call.reject("Could not open the file picker.");
        }
    }
    @ActivityCallback private void saveResult(PluginCall call, ActivityResult result) {
        VoiceInputCapture.Export snapshot = pending.get();
        if (call == null || snapshot == null) {
            pending.set(null);
            if (call != null) call.reject("Voice input capture expired.");
            return;
        }
        if (result.getResultCode() != Activity.RESULT_OK) {
            pending.set(null);
            call.resolve(new JSObject().put("saved", false));
            return;
        }
        Uri destination = result.getData() == null ? null : result.getData().getData();
        if (destination == null || !ContentResolver.SCHEME_CONTENT.equals(destination.getScheme())) {
            pending.set(null);
            call.reject("Invalid ZIP destination.");
            return;
        }
        ContentResolver resolver = getContext().getApplicationContext().getContentResolver();
        new Thread(() -> {
            try {
                if (!capture.current(snapshot)) throw new IOException("Capture cleared");
                try (OutputStream out = resolver.openOutputStream(destination, "wt")) {
                    if (out == null) throw new IOException("Cannot write ZIP");
                    snapshot.write(new BufferedOutputStream(out));
                }
                if (!capture.current(snapshot)) throw new IOException("Capture cleared");
                call.resolve(new JSObject().put("saved", true));
            } catch (Exception error) {
                try { DocumentsContract.deleteDocument(resolver, destination); } catch (Exception ignored) {}
                call.reject("Voice diagnostics could not be saved.");
            } finally {
                pending.compareAndSet(snapshot, null);
            }
        }, "sedes-voice-input-export").start();
    }
}
