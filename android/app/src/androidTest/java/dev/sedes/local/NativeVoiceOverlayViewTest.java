package dev.sedes.local;

import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import static org.junit.Assert.*;
import android.content.Context;
import android.os.SystemClock;
import android.view.ContextThemeWrapper;
import android.view.KeyEvent;
import android.view.LayoutInflater;
import android.view.MotionEvent;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.Chronometer;
import android.widget.EditText;
import android.widget.ListView;
import android.widget.TextView;
import androidx.test.platform.app.InstrumentationRegistry;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

public class NativeVoiceOverlayViewTest {
    private static final String TITLE = "A very long private thread title";
    private static final NativeVoiceWidgetState READY = new NativeVoiceWidgetState(TITLE, "Ready", false, false,
        false, true, Leading.HOME, null, null, START, OPEN_THREAD, false);

    private static NativeVoiceWidgetState recording(boolean handsFree) {
        return new NativeVoiceWidgetState(TITLE, "Listening", true, true, false, true,
            Leading.HOME, RELEASE, CANCEL, SEND, OPEN_THREAD, handsFree);
    }

    private static final class Screen implements NativeVoiceOverlayView.Listener {
        final Context context = new ContextThemeWrapper(InstrumentationRegistry.getInstrumentation().getTargetContext(),
            R.style.VoicePanelTheme);
        final NativeVoiceOverlayView bar = new NativeVoiceOverlayView(context, this);
        final View target = bar.findViewById(R.id.voice_overlay_target);
        final View primary = bar.findViewById(R.id.voice_overlay_primary);
        final View stop = bar.findViewById(R.id.voice_overlay_stop);
        final View secondary = bar.findViewById(R.id.voice_overlay_secondary);
        final View home = bar.findViewById(R.id.voice_overlay_home);
        final Chronometer elapsed = bar.findViewById(R.id.voice_overlay_elapsed);
        final List<Action> taps = new ArrayList<>();
        int backs;

        @Override public void action(View source, Action action) { taps.add(action); }
        @Override public void back() { backs++; }

        int dp(int value) { return Math.round(value * context.getResources().getDisplayMetrics().density); }

        void layout(int width, int height) {
            bar.setLayoutDirection(View.LAYOUT_DIRECTION_LTR);
            bar.measure(View.MeasureSpec.makeMeasureSpec(dp(width), View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(dp(height), View.MeasureSpec.EXACTLY));
            bar.layout(0, 0, bar.getMeasuredWidth(), bar.getMeasuredHeight());
        }
    }

    @Test public void compactBarReservesTouchTargetsAndGrowsDownForThePicker() throws Exception {
        onMain(() -> {
            Screen s = new Screen();
            long started = SystemClock.elapsedRealtime();
            s.bar.render(recording(true), started, true, false);
            for (int width : new int[]{304, 414}) {
                s.layout(width, 64);
                int right = 0;
                for (View view : new View[]{s.bar.handle(), s.home, s.target, s.secondary, s.stop, s.primary}) {
                    assertEquals(View.VISIBLE, view.getVisibility());
                    assertTrue(view.getWidth() >= s.dp(48));
                    assertTrue(view.getHeight() >= s.dp(48));
                    assertTrue(view.getLeft() >= right);
                    assertTrue(view.getBottom() <= s.bar.getHeight());
                    right = view.getRight();
                }
                assertTrue(right <= s.bar.getWidth());
                assertEquals(started, s.elapsed.getBase());
                assertTrue(s.elapsed.getWidth() > 0);
                assertEquals(s.context.getColor(R.color.voice_panel_hands_free), s.elapsed.getCurrentTextColor());
            }
            s.home.performClick();
            s.secondary.performClick();
            s.target.performClick();
            s.bar.render(recording(true), started, true, true);
            s.layout(304, 330);
            assertTrue(s.bar.pickerHost().getTop() >= s.dp(64));
            assertEquals(s.bar.getHeight(), s.bar.pickerHost().getBottom());
            assertTrue(s.bar.pickerHost().getHeight() > s.dp(240));
            s.target.performClick();
            assertEquals(List.of(HOME, RELEASE, PICK, PICK), s.taps);
            assertTrue(s.bar.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK)));
            assertEquals(0, s.backs);
            assertTrue(s.bar.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK)));
            assertEquals(1, s.backs);

            s.bar.render(recording(true), started, false, false);
            s.layout(56, 56);
            assertEquals(s.dp(56), s.bar.handle().getWidth());
            String icon = s.bar.handle().getContentDescription().toString();
            assertTrue(icon.contains("Hands-free"));
            assertFalse(icon.contains(TITLE));
            assertEquals("", ((TextView) s.bar.findViewById(R.id.voice_overlay_title)).getText().toString());
            assertFalse(s.primary.performClick());
            assertFalse(s.primary.isLongClickable());
            assertEquals(View.GONE, s.bar.pickerHost().getVisibility());
            s.bar.stop();
        });
    }

    @Test public void landscapeKeyboardKeepsTheQueryAndResultsBesideTheRecording() throws Exception {
        onMain(() -> {
            Screen s = new Screen();
            s.bar.render(recording(true), SystemClock.elapsedRealtime(), true, true);
            // Inflate the real picker without starting its network reads.
            NativeVoicePicker picker = new NativeVoicePicker(s.context, s.bar.pickerHost(), null, null, error -> fail(error));
            EditText search = s.bar.findViewById(R.id.voice_picker_search);
            View body = s.bar.findViewById(R.id.voice_picker_body);
            ListView list = s.bar.findViewById(R.id.voice_picker_results);
            TextView status = s.bar.findViewById(R.id.voice_picker_status);
            Button retry = (Button) LayoutInflater.from(s.context).inflate(R.layout.voice_picker_more, list, false);
            retry.setText(R.string.voice_picker_retry);
            list.addFooterView(retry, null, false);
            list.setAdapter(new ArrayAdapter<String>(s.context, android.R.layout.simple_list_item_1));
            status.setText(R.string.voice_picker_error);
            status.setVisibility(View.VISIBLE);
            search.setText("wee");
            for (int width : new int[]{560, 840}) {
                int strip = Math.max(s.dp(304), Math.round(s.dp(width) * .46f));
                s.bar.positionPicker(strip);
                picker.inlineSearch(Math.round((s.dp(width) - strip) * .38f));
                s.layout(width, 88);
                assertTrue(s.primary.getRight() <= s.bar.pickerHost().getLeft());
                assertTrue(search.getWidth() >= s.dp(96));
                assertTrue(search.getHeight() >= s.dp(48));
                assertTrue(body.getLeft() >= search.getRight());
                assertTrue(list.getWidth() >= s.dp(120));
                assertTrue(status.getHeight() > 0);
                assertTrue(list.getTop() >= status.getBottom());
                assertTrue(retry.getWidth() >= s.dp(48));
                assertTrue(retry.getHeight() >= s.dp(48));
                assertTrue(retry.getBottom() <= list.getHeight());
            }
            status.setVisibility(View.GONE);
            assertTrue(s.bar.positionPicker(0));
            picker.inlineSearch(0);
            s.layout(414, 320);
            assertEquals("wee", search.getText().toString());
            assertEquals(0, s.bar.pickerHost().getLeft());
            assertTrue(s.bar.pickerHost().getTop() >= s.dp(64));
            assertTrue(body.getTop() >= search.getBottom());
            assertTrue(list.getHeight() >= s.dp(140));
            s.bar.stop();
        });
    }

    @Test public void holdsAndReboundControlsNeverSendOnRelease() throws Exception {
        onMain(() -> {
            Screen s = new Screen();
            long started = SystemClock.elapsedRealtime();
            s.bar.render(READY, 0, true, false);
            s.layout(304, 64);
            int mic = s.primary.getLeft();
            assertTrue(s.bar.accept(s.primary, START_HANDS_FREE));
            assertFalse(s.bar.accept(s.primary, START));
            touch(s.primary, MotionEvent.ACTION_DOWN);
            assertTrue(s.primary.performLongClick());
            s.bar.render(recording(true), started, true, false);
            assertFalse(s.bar.accept(s.primary, SEND));
            touch(s.primary, MotionEvent.ACTION_UP);
            s.layout(304, 64);
            assertEquals(mic, s.primary.getLeft());
            assertTrue(s.primary.performAccessibilityAction(AccessibilityNodeInfo.ACTION_LONG_CLICK, null));
            touch(s.primary, MotionEvent.ACTION_DOWN);
            s.bar.render(recording(false), started, true, false);
            touch(s.primary, MotionEvent.ACTION_UP);
            assertFalse(s.bar.accept(s.primary, DISABLE_HANDS_FREE));
            assertTrue(s.primary.performLongClick());
            touch(s.primary, MotionEvent.ACTION_DOWN);
            s.bar.cancelPresses();
            touch(s.primary, MotionEvent.ACTION_UP);
            assertEquals(List.of(START_HANDS_FREE, DISABLE_HANDS_FREE, ENABLE_HANDS_FREE), s.taps);

            s.bar.render(recording(false).checking(), started, true, false);
            s.layout(304, 64);
            assertTrue(s.stop.getRight() <= mic);
            assertFalse(s.primary.isLongClickable());
            assertFalse(s.primary.performClick());
            s.stop.performClick();
            s.bar.render(new NativeVoiceWidgetState(TITLE, "Speaking", false, false, false, false,
                Leading.SPEAKING, SKIP, STOP, RECORD, OPEN_THREAD, false), 0, true, false);
            assertFalse(s.home.performClick());
            assertFalse(s.primary.isLongClickable());
            s.secondary.performClick();
            s.stop.performClick();
            s.primary.performClick();
            assertEquals(List.of(START_HANDS_FREE, DISABLE_HANDS_FREE, ENABLE_HANDS_FREE, CANCEL, SKIP, STOP, RECORD), s.taps);
            s.bar.stop();
        });
    }

    private static void touch(View view, int action) {
        long now = SystemClock.uptimeMillis();
        MotionEvent event = MotionEvent.obtain(now, now, action, view.getWidth() / 2f, view.getHeight() / 2f, 0);
        try { view.dispatchTouchEvent(event); }
        finally { event.recycle(); }
    }

    private static void onMain(Runnable task) throws Exception {
        FutureTask<Void> check = new FutureTask<>(task, null);
        InstrumentationRegistry.getInstrumentation().runOnMainSync(check);
        check.get(10, TimeUnit.SECONDS);
    }
}
