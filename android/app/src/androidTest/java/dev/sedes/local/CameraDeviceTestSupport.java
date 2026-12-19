package dev.sedes.local;

import static org.junit.Assert.*;

import android.app.AppOpsManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.provider.Settings;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.IOException;
import org.junit.Assume;

/** Shared by the panel and local Camera2/WebRTC instrumentation tests. */
final class CameraDeviceTestSupport {
    private CameraDeviceTestSupport() {}

    static boolean pictureInPictureAllowed() {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        if (!context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false;
        int mode = context.getSystemService(AppOpsManager.class).checkOpNoThrow(
            AppOpsManager.OPSTR_PICTURE_IN_PICTURE, context.getApplicationInfo().uid, context.getPackageName());
        return mode == AppOpsManager.MODE_ALLOWED;
    }

    static void requirePictureInPicture() {
        Assume.assumeTrue("Allow picture-in-picture for Sedes", pictureInPictureAllowed());
    }

    static String openSettings() {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        Intent settings = new Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        var target = settings.resolveActivityInfo(context.getPackageManager(), 0);
        Assume.assumeNotNull(target);
        assertNotEquals(context.getApplicationInfo().uid, target.applicationInfo.uid);
        instrumentation.runOnMainSync(() -> context.startActivity(settings));
        awaitForeground(target.packageName);
        return target.packageName;
    }

    static void awaitForeground(String expected) {
        var automation = InstrumentationRegistry.getInstrumentation().getUiAutomation();
        long deadline = SystemClock.elapsedRealtime() + 15_000;
        while (SystemClock.elapsedRealtime() < deadline) {
            var root = automation.getRootInActiveWindow();
            if (root != null) {
                try { if (expected.equals(root.getPackageName())) return; }
                finally { root.recycle(); }
            }
            SystemClock.sleep(100);
        }
        fail("Expected " + expected + " in the foreground");
    }

    static void shell(String command) throws IOException {
        try (var stream = new ParcelFileDescriptor.AutoCloseInputStream(
                InstrumentationRegistry.getInstrumentation().getUiAutomation().executeShellCommand(command))) {
            while (stream.read() != -1) { /* Wait for completion. */ }
        }
    }
}
