package dev.sedes.local;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Process;
import android.os.SystemClock;
import android.view.View;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.getcapacitor.WebViewListener;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;
import static dev.sedes.local.StartupDiagnosticsLog.Kind;
import static dev.sedes.local.StartupDiagnosticsLog.Mark;

/** Capture clocks at the call site. Even the first preference read runs off the UI thread. */
final class StartupDiagnostics extends WebViewListener {
    private static final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    private static final AtomicInteger sequence = new AtomicInteger();
    // All activities share the installation's log, including during recreation.
    private static StartupDiagnosticsLog log;
    private static SharedPreferences preferences;
    private static volatile boolean disabled;
    private static boolean savePending;

    private final Context application;
    private volatile int attempt;
    private long pausedAt = -1;
    private long startedWall;
    private boolean returning;

    StartupDiagnostics(Context application) { this.application = application; }

    private interface Operation { void run(StartupDiagnosticsLog log) throws JSONException; }

    private static void save(StartupDiagnosticsLog state) throws JSONException {
        if (!preferences.edit().putString("log", state.snapshot().toString()).commit()) {
            throw new IllegalStateException("Startup diagnostics write failed.");
        }
    }

    // Batch closely spaced marks. Always serialize the current state, so a pending save
    // cannot restore an attempt that the user cleared in the meantime.
    private static void saveSoon() {
        if (savePending) return;
        savePending = true;
        worker.schedule(() -> {
            savePending = false;
            try { save(log); } catch (Exception ignored) { /* The in-memory trace is still readable. */ }
        }, 100, TimeUnit.MILLISECONDS);
    }

    private void submit(Operation operation, PluginCall call) {
        worker.execute(() -> {
            try {
                if (log == null) {
                    preferences = application.getSharedPreferences("sedes.startup", Context.MODE_PRIVATE);
                    try { log = new StartupDiagnosticsLog(preferences.getString("log", "{}")); }
                    catch (JSONException corrupt) { log = new StartupDiagnosticsLog("{}"); }
                }
                operation.run(log);
            } catch (Exception error) {
                // Failure to observe a launch must never prevent it.
                if (call != null) call.reject("Startup diagnostics unavailable.");
            } finally {
                disabled = log == null || !log.enabled();
            }
        });
    }

    void begin(Kind kind) {
        long elapsed = SystemClock.elapsedRealtime();
        long wall = startedWall = System.currentTimeMillis();
        long pause = pausedAt;
        returning = pause >= 0;
        pausedAt = -1;
        int id = attempt = sequence.incrementAndGet();
        if (!disabled) submit(log -> {
            if (log.begin(id, kind, wall, elapsed, Process.getStartElapsedRealtime(), pause)) saveSoon();
        }, null);
    }

    void resume(WebView view) {
        if (attempt == 0) begin(Kind.resume);
        mark(Mark.resumeStart);
        int id = attempt();
        if (!returning || id == 0 || view == null) return;
        // Queue before BridgeActivity fires appStateChange. Only native integers
        // enter the script. The callback bypasses Capacitor's plugin task queue.
        try {
            mark(id, Mark.probeSent);
            view.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('sedes:resume-probe',{detail:{id:" + id +
                ",wallTimeMilliseconds:" + startedWall + "}}))",
                result -> mark(id, Mark.probeReturned));
        } catch (RuntimeException ignored) { /* A destroyed WebView cannot be probed. */ }
        try {
            view.postVisualStateCallback(id, new WebView.VisualStateCallback() {
                @Override public void onComplete(long requestId) { mark(id, Mark.resumeVisualReady); }
            });
        } catch (RuntimeException ignored) { /* Independent of the JavaScript probe. */ }
    }

    void resumed(View decor) {
        mark(Mark.resumeEnd);
        if (disabled) return;
        int id = attempt;
        try {
            decor.getViewTreeObserver().registerFrameCommitCallback(() -> mark(id, Mark.frameSubmitted));
        } catch (RuntimeException ignored) { /* The window may already be detached. */ }
    }

    void pause() {
        pausedAt = SystemClock.elapsedRealtime();
        attempt = 0;
    }

    int attempt() { return disabled ? 0 : attempt; }
    void mark(Mark event) { mark(attempt, event); }

    private void mark(int id, Mark event) {
        if (id == 0 || id != attempt || disabled) return;
        long elapsed = SystemClock.elapsedRealtime();
        submit(log -> { if (log.mark(id, event, elapsed)) saveSoon(); }, null);
    }

    @Override public void onPageStarted(WebView view) { mark(Mark.pageStarted); }
    @Override public void onPageCommitVisible(WebView view, String url) { mark(Mark.pageCommitVisible); }
    @Override public void onPageLoaded(WebView view) { mark(Mark.pageLoaded); }
    @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        mark(Mark.rendererGone);
        return false;
    }

    void read(PluginCall call) {
        submit(log -> call.resolve(new JSObject(log.snapshot().toString())), call);
    }
    void setEnabled(boolean enabled, PluginCall call) {
        update(log -> log.setEnabled(enabled), call);
    }
    void clear(PluginCall call) { update(StartupDiagnosticsLog::clear, call); }

    private void update(Consumer<StartupDiagnosticsLog> change, PluginCall call) {
        submit(current -> {
            // A failed control write must not change the live opt-in or erase history.
            StartupDiagnosticsLog updated = new StartupDiagnosticsLog(current.snapshot().toString());
            change.accept(updated);
            save(updated);
            log = updated;
            call.resolve(new JSObject(updated.snapshot().toString()));
        }, call);
    }

    void webMark(int id, Mark event, WebView view) {
        if (attempt != id || id == 0 || disabled) return;
        long elapsed = SystemClock.elapsedRealtime();
        submit(log -> {
            if (!log.mark(id, event, elapsed)) return;
            saveSoon();
            if (event == Mark.webFrames) view.post(() -> {
                if (id != attempt || disabled || !view.isAttachedToWindow()) return;
                try {
                    view.postVisualStateCallback(id, new WebView.VisualStateCallback() {
                        @Override public void onComplete(long requestId) { mark(id, Mark.visualReady); }
                    });
                } catch (RuntimeException ignored) { /* WebView may have been destroyed. */ }
            });
        }, null);
    }

    void webWork(int id, JSONObject report, PluginCall call) {
        submit(log -> {
            if (id == attempt && log.webWork(id, report)) saveSoon();
            call.resolve();
        }, call);
    }
}
