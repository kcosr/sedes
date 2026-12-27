package dev.sedes.local;

import static org.junit.Assert.*;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ShortcutInfo;
import android.os.Build;
import android.view.View;
import android.view.WindowManager;
import android.widget.TextView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Assume;
import org.junit.Test;

public class NativeVoiceShortcutTest {
    @Test public void shortcutsOpenSeparatePrivateActivitiesWithoutCommands() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        checkShortcut(app, NativeVoiceShortcut.build(app), "sedes-voice", R.string.voice_panel_name, NativeVoicePanelActivity.class);
        checkShortcut(app, NativeVoiceShortcut.overlay(app), "sedes-floating-voice", R.string.voice_overlay_setup_name,
            NativeVoiceOverlayActivity.class);
    }

    private static void checkShortcut(Context app, ShortcutInfo shortcut, String id, int label, Class<?> target) throws Exception {
        assertEquals(id, shortcut.getId());
        assertEquals(new ComponentName(app, MainActivity.class), shortcut.getActivity());
        assertEquals(app.getString(label), shortcut.getShortLabel());
        assertNull(shortcut.getExtras());
        assertEquals(1, shortcut.getIntents().length);
        Intent intent = shortcut.getIntent();
        assertEquals(new ComponentName(app, target), intent.getComponent());
        assertFalse(app.getPackageManager().getActivityInfo(intent.getComponent(), 0).exported);
        assertEquals(Intent.ACTION_VIEW, intent.getAction());
        assertNull(intent.getIdentifier());
        assertNull(intent.getData());
        assertNull(intent.getExtras());
    }

    @Test public void coldOverlayShortcutRequiresOpeningSedesWithoutStartingVoiceOrSeekingPermission() {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        NativeVoiceRuntime before = NativeVoiceRuntime.current();
        Assume.assumeTrue(Build.VERSION.SDK_INT >= 30 && (before == null || before.overlaySession() == null));
        Intent launch = NativeVoiceShortcut.overlay(app).getIntent().addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra("action", "start").putExtra("threadId", "Ignore me");
        try (ActivityScenario<NativeVoiceOverlayActivity> scenario = ActivityScenario.launch(launch)) {
            scenario.onActivity(activity -> {
                assertSame(before, NativeVoiceRuntime.current());
                assertTrue((activity.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);
                TextView message = activity.findViewById(R.id.voice_overlay_setup_message);
                TextView proceed = activity.findViewById(R.id.voice_overlay_setup_continue);
                assertEquals(app.getString(R.string.voice_overlay_setup_session), message.getText().toString());
                assertEquals(app.getString(R.string.voice_widget_open), proceed.getText().toString());
                assertEquals(View.GONE, activity.findViewById(R.id.voice_overlay_setup_tips).getVisibility());
                activity.findViewById(R.id.voice_overlay_setup_cancel).performClick();
                assertTrue(activity.isFinishing());
            });
        }
        assertSame(before, NativeVoiceRuntime.current());
    }
}
