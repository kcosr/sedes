package dev.sedes.local;

import static org.junit.Assert.*;
import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class VoiceInputCapturePluginTest {
    private static final class Call extends PluginCall {
        JSObject result;
        String rejection;
        Call() { super(null, "VoiceInputCapture", "1", "exportZip", new JSObject()); }
        @Override public void resolve(JSObject data) { result = data; }
        @Override public void reject(String message) { rejection = message; }
    }

    @Test @SuppressWarnings("unchecked")
    public void pickerCancellationAndInvalidDestinationsReleasePendingExport() throws Exception {
        VoiceInputCapturePlugin plugin = new VoiceInputCapturePlugin();
        VoiceInputCapture capture = new VoiceInputCapture(() -> 1);
        capture.enabled(true);
        capture.start(NativeVoiceSettings.defaults(), false, "original", NativeVoiceEnvironment.Preset.QUIET);
        Field field = VoiceInputCapturePlugin.class.getDeclaredField("pending");
        field.setAccessible(true);
        AtomicReference<VoiceInputCapture.Export> pending = (AtomicReference<VoiceInputCapture.Export>) field.get(plugin);
        Method callback = VoiceInputCapturePlugin.class.getDeclaredMethod("saveResult", PluginCall.class, ActivityResult.class);
        callback.setAccessible(true);

        Call cancelled = new Call();
        pending.set(capture.snapshot());
        callback.invoke(plugin, cancelled, new ActivityResult(Activity.RESULT_CANCELED, null));
        assertFalse(cancelled.result.getBoolean("saved"));
        assertNull(pending.get());

        Call invalid = new Call();
        pending.set(capture.snapshot());
        Intent file = new Intent().setData(Uri.parse("file:///invalid.zip"));
        callback.invoke(plugin, invalid, new ActivityResult(Activity.RESULT_OK, file));
        assertEquals("Invalid ZIP destination.", invalid.rejection);
        assertNull(pending.get());

        Call expired = new Call();
        callback.invoke(plugin, expired, new ActivityResult(Activity.RESULT_OK, null));
        assertEquals("Voice input capture expired.", expired.rejection);
    }
}
