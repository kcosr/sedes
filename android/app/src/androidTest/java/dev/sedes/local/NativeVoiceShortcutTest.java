package dev.sedes.local;

import static org.junit.Assert.*;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ShortcutInfo;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;

public class NativeVoiceShortcutTest {
    @Test public void shortcutOpensOnlyThePrivateVoicePanel() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        ShortcutInfo shortcut = NativeVoiceShortcut.build(app);
        assertEquals("sedes-voice", shortcut.getId());
        assertEquals(new ComponentName(app, MainActivity.class), shortcut.getActivity());
        assertEquals(app.getString(R.string.voice_panel_name), shortcut.getShortLabel());
        assertNull(shortcut.getExtras());
        assertEquals(1, shortcut.getIntents().length);
        Intent intent = shortcut.getIntent();
        assertEquals(new ComponentName(app, NativeVoicePanelActivity.class), intent.getComponent());
        assertFalse(app.getPackageManager().getActivityInfo(intent.getComponent(), 0).exported);
        assertEquals(Intent.ACTION_VIEW, intent.getAction());
        assertNull(intent.getIdentifier());
        assertNull(intent.getData());
        assertNull(intent.getExtras());
    }
}
