package dev.sedes.local;

import java.util.UUID;

/** Android may pause the Activity for a permission prompt and report its result
 * before the Activity is top-resumed. Only this short-lived preview request may
 * survive that pause. Each prompt has its own Activity Result key, including
 * across Activity recreation, so a lost result cannot block another preview. */
final class NativeCameraPermission {
    static final long TIMEOUT_MS = 30_000;
    enum Decision { WAIT, PREVIEW, DENIED, CLOSE }

    private String pending;
    private boolean granted;
    private long deadline;

    String request(long now) {
        if (deadline != 0) return null;
        pending = "sedes.camera." + UUID.randomUUID();
        deadline = now + TIMEOUT_MS;
        return pending;
    }

    boolean answer(String key, boolean granted) {
        if (pending == null || !pending.equals(key)) return false;
        pending = null;
        this.granted = granted;
        return true;
    }

    void cancel() {
        pending = null;
        deadline = 0;
    }

    Decision check(long now, boolean unlocked, boolean resumed, boolean top, boolean focused) {
        boolean visible = resumed && top && focused;
        if (!unlocked || (deadline == 0 ? !visible : now >= deadline)) {
            cancel();
            return Decision.CLOSE;
        }
        if (!visible || deadline == 0 || pending != null) return Decision.WAIT;
        cancel();
        return granted ? Decision.PREVIEW : Decision.DENIED;
    }
}
