package dev.sedes.local;

import static dev.sedes.local.NativeClientLinks.Result.*;
import static org.junit.Assert.*;
import android.app.Activity;
import android.app.Instrumentation;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.os.SystemClock;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

/** Intercept the actual Activity request so no browser, store app or network is needed. */
public class ClientLinkActivityTest {
    private static final String URL = "https://store.example/item?size=M|L#green";

    private static NativeClientLinks.Result open(ActivityScenario<MainActivity> scenario) throws InterruptedException {
        BlockingQueue<NativeClientLinks.Result> results = new LinkedBlockingQueue<>();
        scenario.onActivity(activity -> NativeVoiceRuntime.get(activity).links.open(NativeVoiceJson.object(
            "id", UUID.randomUUID().toString(), "action", "open_url", "url", URL,
            "sourceThreadId", "source", "sourceTurnId", "turn", "expiresAt", System.currentTimeMillis() + 25_000
        ), () -> true, results::add));
        return results.poll(10, TimeUnit.SECONDS);
    }

    @Test public void onlyFocusedUnlockedActivityHandsOffABrowsableWebIntent() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            AtomicBoolean ready = new AtomicBoolean();
            long end = SystemClock.elapsedRealtime() + 30000;
            while (!ready.get() && SystemClock.elapsedRealtime() < end) {
                scenario.onActivity(activity -> ready.set(activity.cameraVisible()));
                if (!ready.get()) SystemClock.sleep(50);
            }
            assertTrue("Expected a focused and unlocked activity", ready.get());
            AtomicInteger attempts = new AtomicInteger();
            Instrumentation.ActivityMonitor monitor = new Instrumentation.ActivityMonitor() {
                @Override public Instrumentation.ActivityResult onStartActivity(Intent intent) {
                    if (!Intent.ACTION_VIEW.equals(intent.getAction())) return null;
                    assertEquals(URL, intent.getDataString());
                    assertEquals(Set.of(Intent.CATEGORY_BROWSABLE), intent.getCategories());
                    assertEquals(0, intent.getFlags() & Intent.FLAG_ACTIVITY_NEW_TASK);
                    assertNull(intent.getPackage()); assertNull(intent.getComponent());
                    assertNull(intent.getExtras()); assertNull(intent.getSelector());
                    int attempt = attempts.incrementAndGet();
                    if (attempt == 1) throw new ActivityNotFoundException();
                    if (attempt == 2) throw new SecurityException();
                    return new Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null);
                }
            };
            instrumentation.addMonitor(monitor);
            try {
                assertEquals(UNAVAILABLE, open(scenario));
                assertEquals(UNAVAILABLE, open(scenario));
                assertEquals(OPENED, open(scenario));
                assertEquals(BUSY, open(scenario));
                scenario.onActivity(activity -> activity.onWindowFocusChanged(false));
                assertEquals(BACKGROUND, open(scenario));
                scenario.onActivity(activity -> activity.onWindowFocusChanged(true));
                assertEquals(OPENED, open(scenario));
                scenario.onActivity(activity -> activity.onTopResumedActivityChanged(false));
                assertEquals(BACKGROUND, open(scenario));
                scenario.onActivity(activity -> activity.onTopResumedActivityChanged(true));
                assertEquals(OPENED, open(scenario));
                assertEquals(5, attempts.get());
            } finally { instrumentation.removeMonitor(monitor); }
        }
    }
}
