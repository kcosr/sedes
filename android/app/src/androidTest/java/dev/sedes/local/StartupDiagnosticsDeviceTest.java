package dev.sedes.local;

import static org.junit.Assert.*;

import android.app.Instrumentation;
import android.os.SystemClock;
import android.webkit.WebView;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

/** Exercise the bundled client and the real Capacitor queues on a disposable device. */
public final class StartupDiagnosticsDeviceTest {
    private final Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();

    @Test public void retainedActivityReportsEarlyProbeAndBusyJavaScript() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            AtomicReference<WebView> view = new AtomicReference<>();
            scenario.onActivity(activity -> view.set(activity.getBridge().getWebView()));
            WebView web = view.get();
            waitFor(web, "!!document.querySelector('#root')?.innerText?.trim()");
            String api = "window.Capacitor.nativePromise.bind(window.Capacitor, 'StartupDiagnostics')";
            evaluate(web, "window.testDiagnostics = " + api + "; void window.testDiagnostics('read', {})" +
                ".then(s => {window.originalSetting = s.enabled; return window.testDiagnostics('setEnabled',{enabled:true})})" +
                ".then(() => window.testEnabled = true)");
            waitFor(web, "window.testEnabled === true");
            try {
                // Only the test deliberately blocks a task. No server or thread is involved.
                evaluate(web, "window.testStart = Date.now(); window.addEventListener('sedes:resume-probe'," +
                    "() => setTimeout(() => {const end = performance.now()+180;while(performance.now()<end){}},0)," +
                    "{once:true})");
                scenario.moveToState(Lifecycle.State.CREATED);
                scenario.moveToState(Lifecycle.State.RESUMED);
                waitFor(web, "(() => {void window.testDiagnostics('read',{}).then(s => {" +
                    "const e=s.entries.at(-1); if(e?.wallTimeMilliseconds >= window.testStart && e.webWork)" +
                    "window.testEntry = e}); return !!window.testEntry})()");
                assertEquals("true", evaluate(web, "['probeSent','probeReturned','foregroundSent','webResumed','resumeVisualReady']" +
                    ".every(k => Number.isInteger(window.testEntry.milestonesMilliseconds[k]))"));
                assertEquals("true", evaluate(web, "['probe','nextTask','firstFrame','foreground','visible','frameTwo']" +
                    ".every(k => window.testEntry.webWork.events.some(e => e.name === k))"));
                assertEquals("true", evaluate(web, "!window.testEntry.webWork.longTasksSupported || " +
                    "window.testEntry.webWork.events.some(e => e.name==='longTask' && e.durationMilliseconds >= 150)"));
            } finally {
                evaluate(web, "void window.testDiagnostics('setEnabled',{enabled:window.originalSetting})" +
                    ".then(() => window.testRestored=true)");
                waitFor(web, "window.testRestored === true");
            }
        }
    }

    private void waitFor(WebView web, String expression) throws Exception {
        long end = SystemClock.elapsedRealtime() + 20_000;
        while (!"true".equals(evaluate(web, expression))) {
            assertTrue("Timed out waiting for " + expression, SystemClock.elapsedRealtime() < end);
            SystemClock.sleep(150);
        }
    }

    private String evaluate(WebView web, String script) throws Exception {
        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        instrumentation.runOnMainSync(() -> web.evaluateJavascript(script, value -> {
            result.set(value);
            done.countDown();
        }));
        assertTrue("JavaScript timed out", done.await(5, TimeUnit.SECONDS));
        return result.get();
    }
}
