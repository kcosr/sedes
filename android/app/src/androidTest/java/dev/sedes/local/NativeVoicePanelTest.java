package dev.sedes.local;

import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import static org.junit.Assert.*;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.view.ContextThemeWrapper;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityNodeInfo;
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
                false, true, Leading.HOME, HOLD, CANCEL, SEND, OPEN_THREAD, false);
            panel.render(new NativeVoiceWidgetState("First", "Ready", false, false, false, true,
                Leading.HOME, null, null, START, OPEN_THREAD, false), 0, false);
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
                Leading.WORKING, null, CANCEL, null, OPEN_THREAD, false), 0, true);
            layout(panel, 320, 296);
            assertEquals(0, cancel.getWidth());
            assertTrue(panel.pickerHost().getHeight() > 0);
            panel.render(listening.checking(), started, false);
            assertFalse(primary.performClick());
            assertFalse(title.performClick());
            assertFalse(home.performClick());
            panel.render(new NativeVoiceWidgetState("Second", "Speaking", false, false, false, false,
                Leading.SPEAKING, SKIP, STOP, RECORD, OPEN_THREAD, false), 0, false);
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

    @Test public void handsFreePressNeverSendsOnReleaseAndKeepsTheModeVisible() throws Exception {
        FutureTask<Void> check = new FutureTask<>(() -> {
            Context context = new ContextThemeWrapper(app(), R.style.VoicePanelTheme);
            List<Action> taps = new ArrayList<>();
            NativeVoicePanelView panel = new NativeVoicePanelView(context, new NativeVoicePanelView.Listener() {
                public void action(View view, Action action) { taps.add(action); }
                public void back() { fail(); }
            });
            View primary = panel.findViewById(R.id.voice_panel_primary);
            View secondary = panel.findViewById(R.id.voice_panel_secondary);
            TextView status = panel.findViewById(R.id.voice_panel_status);
            TextView caption = panel.findViewById(R.id.voice_panel_caption);
            Chronometer timer = panel.findViewById(R.id.voice_panel_elapsed);
            NativeVoiceWidgetState ordinary = new NativeVoiceWidgetState("First", "Listening", true, true,
                false, true, Leading.HOME, RELEASE, CANCEL, SEND, OPEN_THREAD, false);
            NativeVoiceWidgetState handsFree = new NativeVoiceWidgetState("First", "Listening", true, true,
                false, true, Leading.HOME, RELEASE, CANCEL, SEND, OPEN_THREAD, true);
            long started = SystemClock.elapsedRealtime();
            panel.render(new NativeVoiceWidgetState("First", "Ready", false, false, false, true,
                Leading.HOME, null, null, START, OPEN_THREAD, false), 0, false);
            layout(panel, 379, 687);
            assertLongPress(primary, R.string.voice_panel_start_hands_free);
            assertFalse(panel.accept(primary, ENABLE_HANDS_FREE));
            assertTrue(panel.accept(primary, START_HANDS_FREE));
            assertFalse(panel.accept(primary, START)); // Both gestures guard the same physical slot.
            touch(primary, MotionEvent.ACTION_DOWN);
            assertTrue(primary.performLongClick());
            panel.render(handsFree, started, false);
            touch(primary, MotionEvent.ACTION_UP);
            assertEquals(List.of(START_HANDS_FREE), taps);

            int purple = context.getColor(R.color.voice_panel_hands_free);
            assertEquals(purple, timer.getCurrentTextColor());
            assertEquals(purple, status.getCurrentTextColor());
            assertNotNull(status.getCompoundDrawablesRelative()[0]);
            assertEquals(RELEASE, secondary.getTag());
            assertEquals(context.getString(R.string.voice_panel_send), caption.getText().toString());
            assertLongPress(primary, R.string.voice_panel_disable_hands_free);
            touch(primary, MotionEvent.ACTION_DOWN);
            assertTrue(primary.performLongClick());
            touch(primary, MotionEvent.ACTION_UP);
            assertEquals(List.of(START_HANDS_FREE, DISABLE_HANDS_FREE), taps);

            // A mode change can replace the long press while the tap still means Send.
            touch(primary, MotionEvent.ACTION_DOWN);
            panel.render(ordinary, started, false);
            touch(primary, MotionEvent.ACTION_UP);
            assertNull(status.getCompoundDrawablesRelative()[0]);
            assertNotEquals(purple, status.getCurrentTextColor());
            assertEquals(RELEASE, secondary.getTag());
            assertLongPress(primary, R.string.voice_panel_enable_hands_free);
            assertTrue(primary.performAccessibilityAction(AccessibilityNodeInfo.ACTION_LONG_CLICK, null));
            touch(primary, MotionEvent.ACTION_DOWN);
            panel.cancelPresses(); // A different recording can have exactly the same appearance.
            touch(primary, MotionEvent.ACTION_UP);
            assertEquals(List.of(START_HANDS_FREE, DISABLE_HANDS_FREE, ENABLE_HANDS_FREE), taps);

            for (NativeVoiceWidgetState phase : List.of(
                    handsFree.checking(),
                    new NativeVoiceWidgetState("First", "Sending", false, false, false, false,
                        Leading.WORKING, null, null, null, OPEN_THREAD, true),
                    new NativeVoiceWidgetState("First", "Waiting", false, false, false, false,
                        Leading.WORKING, null, END, LISTEN, OPEN_THREAD, true),
                    new NativeVoiceWidgetState("First", "Speaking", false, false, false, false,
                        Leading.SPEAKING, null, END, LISTEN, OPEN_THREAD, true))) {
                panel.render(phase, 0, false);
                assertFalse(primary.isLongClickable());
                assertEquals(purple, status.getCurrentTextColor());
                assertNotNull(status.getCompoundDrawablesRelative()[0]);
            }
            panel.stop();
            return null;
        });
        InstrumentationRegistry.getInstrumentation().runOnMainSync(check);
        check.get(10, TimeUnit.SECONDS);
    }

    private static void assertLongPress(View view, int label) {
        assertTrue(view.isLongClickable());
        assertTrue(view.createAccessibilityNodeInfo().getActionList().stream().anyMatch(action ->
            action.getId() == AccessibilityNodeInfo.ACTION_LONG_CLICK && view.getContext().getString(label).equals(action.getLabel())));
    }

    private static void touch(View view, int action) {
        long now = SystemClock.uptimeMillis();
        MotionEvent event = MotionEvent.obtain(now, now, action, view.getWidth() / 2f, view.getHeight() / 2f, 0);
        try { view.dispatchTouchEvent(event); }
        finally { event.recycle(); }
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
