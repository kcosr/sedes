package dev.sedes.local;

/** Android may pause the Activity for a permission prompt and report its result
 * before the Activity is top-resumed. Only this short-lived preview request may
 * survive that pause. The launcher has one result slot shared across calls. */
final class NativeCameraPermission {
    static final long TIMEOUT_MS = 30_000;
    enum Decision { WAIT, PREVIEW, DENIED, CLOSE }

    private boolean inFlight;
    private boolean granted;
    private long deadline;

    boolean request(long now) {
        // An old, cancelled prompt must drain before another can use the launcher.
        if (inFlight || deadline != 0) return false;
        inFlight = true;
        deadline = now + TIMEOUT_MS;
        return true;
    }

    void answer(boolean granted) {
        if (!inFlight) return;
        inFlight = false;
        this.granted = granted;
    }

    void cancel() { deadline = 0; }

    Decision check(long now, boolean unlocked, boolean resumed, boolean top, boolean focused) {
        boolean visible = resumed && top && focused;
        if (!unlocked || (deadline == 0 ? !visible : now >= deadline)) {
            cancel();
            return Decision.CLOSE;
        }
        if (!visible || deadline == 0 || inFlight) return Decision.WAIT;
        cancel();
        return granted ? Decision.PREVIEW : Decision.DENIED;
    }
}
