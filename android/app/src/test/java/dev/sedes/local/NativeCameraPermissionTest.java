package dev.sedes.local;

import static dev.sedes.local.NativeCameraPermission.Decision.*;
import static org.junit.Assert.*;

import org.junit.Test;

public final class NativeCameraPermissionTest {
    private final NativeCameraPermission permission = new NativeCameraPermission();

    @Test public void anEarlyGrantWaitsForAllThreeForegroundSignalsAndStartsOnlyOnePreview() {
        String key = permission.request(10);
        assertNotNull(key);
        assertNull(permission.request(10));
        assertEquals(WAIT, permission.check(11, true, true, true, true));
        assertEquals(WAIT, permission.check(12, true, false, false, false));
        assertTrue(permission.answer(key, true));
        assertEquals(WAIT, permission.check(13, true, false, true, true));
        assertEquals(WAIT, permission.check(14, true, true, false, true));
        assertEquals(WAIT, permission.check(15, true, true, true, false));
        assertEquals(PREVIEW, permission.check(16, true, true, true, true));
        assertEquals(WAIT, permission.check(17, true, true, true, true));
        assertEquals(CLOSE, permission.check(18, true, true, false, true));
        assertEquals(WAIT, permission.check(19, true, true, true, true));
    }

    @Test public void denialStaysDeniedUntilAnExplicitRetry() {
        String key = permission.request(0);
        assertTrue(permission.answer(key, false));
        assertFalse(permission.answer(key, true));
        assertEquals(DENIED, permission.check(1, true, true, true, true));
        assertEquals(WAIT, permission.check(2, true, true, true, true));
        assertTrue(permission.answer(permission.request(3), true));
        assertEquals(PREVIEW, permission.check(4, true, true, true, true));
    }

    @Test public void cancelledOrExpiredPromptsCannotAuthorizeAnotherPanel() {
        String old = permission.request(0);
        permission.cancel();
        String next = permission.request(1);
        assertNotNull(next);
        assertFalse(permission.answer(old, true));
        assertEquals(WAIT, permission.check(2, true, true, true, true));
        long expiry = 1 + NativeCameraPermission.TIMEOUT_MS;
        assertEquals(CLOSE, permission.check(expiry, true, true, true, true));
        String replacement = permission.request(expiry + 1);
        assertNotNull(replacement);
        assertFalse(permission.answer(next, true));
        assertEquals(WAIT, permission.check(expiry + 2, true, true, true, true));
        assertTrue(permission.answer(replacement, true));
        assertEquals(PREVIEW, permission.check(expiry + 3, true, true, true, true));
    }

    @Test public void lockCancelsEvenAPendingPromptAndAnyVisibilityLossStopsAnOpenPanel() {
        String key = permission.request(0);
        assertEquals(CLOSE, permission.check(1, false, false, false, false));
        assertFalse(permission.answer(key, true));
        assertEquals(WAIT, permission.check(2, true, true, true, true));
        assertEquals(CLOSE, permission.check(3, false, true, true, true));
        assertEquals(CLOSE, permission.check(4, true, false, true, true));
        assertEquals(CLOSE, permission.check(5, true, true, false, true));
        assertEquals(CLOSE, permission.check(6, true, true, true, false));
    }
}
