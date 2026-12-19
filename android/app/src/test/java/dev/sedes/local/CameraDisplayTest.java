package dev.sedes.local;

import static dev.sedes.local.NativeRealtimeCameraActivity.CameraDisplay.*;
import static org.junit.Assert.assertEquals;

import org.junit.Test;

public final class CameraDisplayTest {
    @Test public void keyguardCanTakeFocusBeforeThePowerManagerReportsSleep() {
        assertEquals(SUSPEND, check(true, true, false, false));
        assertEquals(SUSPEND, check(false, true, true, false));
        assertEquals(SUSPEND, check(true, true, true, false));
        assertEquals(RESTORE, check(true, false, true, false));
    }

    @Test public void unlockingIntoAnotherAppAndRelockingBeforePreviewReturnsStopsSharing() {
        assertEquals(SUSPEND, check(false, false, false, false));
        assertEquals(RESTORE, check(true, false, true, false));
        // The preview is still missing. Either lock signal can arrive first.
        assertEquals(STOP, check(true, true, true, true));
        assertEquals(STOP, check(false, false, true, true));
        assertEquals(STOP, check(false, true, true, true));
    }

    @Test public void aRestoredPreviewCanSleepAgainButAnUnlockedAppSwitchRequiresForeground() {
        assertEquals(RESTORE, check(true, false, true, true));
        assertEquals(FOREGROUND, check(true, false, false, false));
        assertEquals(SUSPEND, check(false, false, false, false));
    }
}
