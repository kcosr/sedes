package dev.sedes.local;

import static dev.sedes.local.NativeCameraPermission.Decision.*;
import static org.junit.Assert.*;

import org.junit.Test;

public final class NativeCameraPermissionTest {
    private final NativeCameraPermission permission = new NativeCameraPermission();

    @Test public void anEarlyGrantWaitsForAllThreeForegroundSignalsAndStartsOnlyOnePreview() {
        assertTrue(permission.request(10));
        assertEquals(WAIT, permission.check(11, true, true, true, true));
        assertEquals(WAIT, permission.check(12, true, false, false, false));
        permission.answer(true);
        assertEquals(WAIT, permission.check(13, true, false, true, true));
        assertEquals(WAIT, permission.check(14, true, true, false, true));
        assertEquals(WAIT, permission.check(15, true, true, true, false));
        assertEquals(PREVIEW, permission.check(16, true, true, true, true));
        assertEquals(WAIT, permission.check(17, true, true, true, true));
        assertEquals(CLOSE, permission.check(18, true, true, false, true));
        assertEquals(WAIT, permission.check(19, true, true, true, true));
    }

    @Test public void denialStaysDeniedUntilAnExplicitRetry() {
        assertTrue(permission.request(0));
        permission.answer(false);
        permission.answer(true);
        assertEquals(DENIED, permission.check(1, true, true, true, true));
        assertEquals(WAIT, permission.check(2, true, true, true, true));
        assertTrue(permission.request(3));
        permission.answer(true);
        assertEquals(PREVIEW, permission.check(4, true, true, true, true));
    }

    @Test public void cancelledOrExpiredPromptsCannotAuthorizeAnotherPanel() {
        assertTrue(permission.request(0));
        permission.cancel();
        assertFalse(permission.request(1));
        permission.answer(true);
        assertEquals(WAIT, permission.check(2, true, true, true, true));
        assertTrue(permission.request(3));
        permission.answer(true);
        assertEquals(CLOSE, permission.check(3 + NativeCameraPermission.TIMEOUT_MS, true, true, true, true));
        assertEquals(WAIT, permission.check(4 + NativeCameraPermission.TIMEOUT_MS, true, true, true, true));
    }

    @Test public void lockCancelsEvenAPendingPromptAndAnyVisibilityLossStopsAnOpenPanel() {
        assertTrue(permission.request(0));
        assertEquals(CLOSE, permission.check(1, false, false, false, false));
        permission.answer(true);
        assertEquals(WAIT, permission.check(2, true, true, true, true));
        assertEquals(CLOSE, permission.check(3, false, true, true, true));
        assertEquals(CLOSE, permission.check(4, true, false, true, true));
        assertEquals(CLOSE, permission.check(5, true, true, false, true));
        assertEquals(CLOSE, permission.check(6, true, true, true, false));
    }
}
