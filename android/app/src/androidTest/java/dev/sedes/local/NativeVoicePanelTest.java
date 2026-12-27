package dev.sedes.local;

import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import static org.junit.Assert.*;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.view.ContextThemeWrapper;
import android.view.View;
import android.view.WindowManager;
import android.widget.Chronometer;
import android.widget.TextView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

public class NativeVoicePanelTest {
    private static Context app() { return InstrumentationRegistry.getInstrumentation().getTargetContext(); }

    @Test public void coldLaunchDoesNotCreateRuntimeOrInterpretShortcutExtras() {
        NativeVoiceRuntime before = NativeVoiceRuntime.current();
        Intent shortcut = NativeVoiceShortcut.build(app()).getIntent()
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("action", "start").putExtra("threadId", "Ignore me");
        try (ActivityScenario<NativeVoicePanelActivity> scenario = ActivityScenario.launch(shortcut)) {
            scenario.onActivity(activity -> {
                assertSame(before, NativeVoiceRuntime.current());
                assertTrue((activity.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);
                if (before == null) {
                    View primary = activity.findViewById(R.id.voice_panel_primary);
                    assertEquals(OPEN, primary.getTag());
                    TextView title = activity.findViewById(R.id.voice_panel_title);
                    TextView status = activity.findViewById(R.id.voice_panel_status);
                    assertEquals(activity.getString(R.string.voice_panel_session), title.getText().toString());
                    assertEquals(activity.getString(R.string.voice_panel_setup), status.getText().toString());
                    assertFalse(title.isClickable());
                }
            });
        }
    }

    @Test public void narrowAndTallPanelKeepsCommandsReachableAcrossStateChanges() throws Exception {
        FutureTask<Void> check = new FutureTask<>(() -> {
            Context context = new ContextThemeWrapper(app(), R.style.VoicePanelTheme);
            List<Action> taps = new ArrayList<>();
            NativeVoicePanelView panel = new NativeVoicePanelView(context, new NativeVoicePanelView.Listener() {
                public void action(View view, Action action) { taps.add(action); }
                public void back() { fail(); }
            });
            View primary = panel.findViewById(R.id.voice_panel_primary);
            View secondary = panel.findViewById(R.id.voice_panel_secondary);
            View cancel = panel.findViewById(R.id.voice_panel_cancel);
            View home = panel.findViewById(R.id.voice_panel_home);
            TextView title = panel.findViewById(R.id.voice_panel_title);
            Chronometer timer = panel.findViewById(R.id.voice_panel_elapsed);
            long started = SystemClock.elapsedRealtime() - 2000;
            NativeVoiceWidgetState listening = new NativeVoiceWidgetState("First", "Listening", true, false,
                false, true, Leading.HOME, HOLD, CANCEL, SEND, OPEN_THREAD);
            panel.render(new NativeVoiceWidgetState("First", "Ready", false, false, false, true,
                Leading.HOME, null, null, START, OPEN_THREAD), 0, false);
            layout(panel, 379, 687);
            int origin = title.getLeft(), top = primary.getTop();
            assertTrue(title.getHeight() >= dp(panel, 48));
            assertEquals(title.getLineHeight(), title.getHeight() - title.getPaddingTop());
            title.performClick(); home.performClick(); primary.performClick();
            panel.render(listening, started, false);
            layout(panel, 379, 687);
            assertEquals(top, primary.getTop());
            assertEquals(started, timer.getBase());
            primary.performClick(); secondary.performClick(); cancel.performClick();
            panel.render(listening, started, true);
            for (int[] size : new int[][] { {379, 687}, {320, 296}, {540, 240} }) {
                layout(panel, size[0], size[1]);
                assertTrue(panel.pickerHost().getHeight() > 0);
                assertTrue(cancel.getRight() <= primary.getLeft());
                assertTrue(primary.getHeight() >= dp(panel, 48));
                assertTrue(primary.getBottom() <= panel.getHeight());
                assertTrue(timer.getWidth() > 0);
                assertEquals(started, timer.getBase());
            }
            panel.render(new NativeVoiceWidgetState("First", "Recognizing", false, false, false, false,
                Leading.WORKING, null, CANCEL, null, OPEN_THREAD), 0, true);
            layout(panel, 320, 296);
            assertEquals(0, cancel.getWidth());
            assertTrue(panel.pickerHost().getHeight() > 0);
            panel.render(listening.checking(), started, false);
            assertFalse(primary.performClick());
            assertFalse(title.performClick());
            assertFalse(home.performClick());
            panel.render(new NativeVoiceWidgetState("Second", "Speaking", false, false, false, false,
                Leading.SPEAKING, SKIP, STOP, RECORD, OPEN_THREAD), 0, false);
            layout(panel, 379, 687);
            assertEquals(origin, title.getLeft());
            assertEquals(View.GONE, timer.getVisibility());
            assertFalse(home.performClick());
            primary.performClick(); secondary.performClick(); cancel.performClick();
            assertEquals(List.of(PICK, HOME, START, SEND, HOLD, CANCEL, STOP, RECORD, SKIP), taps);
            panel.stop();
            assertEquals("", title.getText().toString());
            assertFalse(panel.getVisibility() == View.VISIBLE);
            return null;
        });
        InstrumentationRegistry.getInstrumentation().runOnMainSync(check);
        check.get(10, TimeUnit.SECONDS);
    }

    private static int dp(View view, int size) {
        return Math.round(size * view.getResources().getDisplayMetrics().density);
    }

    private static void layout(View view, int width, int height) {
        view.measure(View.MeasureSpec.makeMeasureSpec(dp(view, width), View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(dp(view, height), View.MeasureSpec.EXACTLY));
        view.layout(0, 0, view.getMeasuredWidth(), view.getMeasuredHeight());
    }
}
