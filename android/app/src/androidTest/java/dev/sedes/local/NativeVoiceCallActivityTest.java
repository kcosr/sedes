package dev.sedes.local;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.Intent;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.UUID;
import org.junit.Test;

public class NativeVoiceCallActivityTest {
    @Test public void callWindowOffersOptionalNotificationsOnceEvenAfterPermanentDenial() {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String name = "call-permission-test-" + UUID.randomUUID();
        try {
            android.content.SharedPreferences preferences = context.getSharedPreferences(name, Context.MODE_PRIVATE);
            assertTrue(NativeVoiceCallActivity.offerNotifications(preferences, false, false));
            assertFalse(NativeVoiceCallActivity.offerNotifications(context.getSharedPreferences(name, Context.MODE_PRIVATE), false, false));
            preferences.edit().clear().apply();
            assertFalse(NativeVoiceCallActivity.offerNotifications(preferences, false, true));
            assertFalse(NativeVoiceCallActivity.offerNotifications(preferences, false, false));
            preferences.edit().clear().apply();
            assertFalse(NativeVoiceCallActivity.offerNotifications(preferences, true, false));
            assertFalse(NativeVoiceCallActivity.offerNotifications(preferences, false, false));
        } finally { context.deleteSharedPreferences(name); }
    }

    @Test public void staleCallAndCameraIntentsFinishWithoutBootstrappingVoice() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        NativeVoiceRuntime before = NativeVoiceRuntime.current();
        for (boolean history : new boolean[] {false, true}) {
            Intent intent = new Intent(context, NativeVoiceCallActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                .setIdentifier(UUID.randomUUID().toString())
                .putExtra("camera", history).putExtra("action", history ? "camera" : "start");
            if (history) intent.addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY);
            assertFalse(context.getPackageManager().getActivityInfo(intent.getComponent(), 0).exported);
            try (ActivityScenario<NativeVoiceCallActivity> scenario = ActivityScenario.launch(intent)) {
                assertEquals(Lifecycle.State.DESTROYED, scenario.getState());
                assertSame(before, NativeVoiceRuntime.current());
            }
        }
    }
}
