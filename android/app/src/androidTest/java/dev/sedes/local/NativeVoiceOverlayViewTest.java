package dev.sedes.local;

import static dev.sedes.local.NativeVoiceWidgetState.Action.*;
import static org.junit.Assert.*;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.SystemClock;
import android.util.TypedValue;
import android.view.ContextThemeWrapper;
import android.view.KeyEvent;
import android.view.LayoutInflater;
import android.view.MotionEvent;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.ListView;
import android.widget.TextView;
import androidx.test.platform.app.InstrumentationRegistry;
import dev.sedes.local.NativeVoiceOverlayView.CostClock;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Leading;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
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
            R.style.VoiceOverlayTheme);
        final NativeVoiceOverlayView bar = new NativeVoiceOverlayView(context, this);
        final View target = bar.findViewById(R.id.voice_overlay_target);
        final View detail = bar.findViewById(R.id.voice_overlay_detail);
        final View locate = bar.findViewById(R.id.voice_overlay_locate);
        final TextView cost = bar.findViewById(R.id.voice_overlay_cost);
        final View primary = bar.findViewById(R.id.voice_overlay_primary);
        final View stop = bar.findViewById(R.id.voice_overlay_stop);
        final View secondary = bar.findViewById(R.id.voice_overlay_secondary);
        final View home = bar.findViewById(R.id.voice_overlay_home);
        final ImageView badge = bar.findViewById(R.id.voice_overlay_badge);
        final TextView status = bar.findViewById(R.id.voice_overlay_status);
        final List<Action> taps = new ArrayList<>();
        int backs;

        @Override public void action(View source, Action action) { taps.add(action); }
        @Override public void back() { backs++; }

        int dp(int value) { return Math.round(value * context.getResources().getDisplayMetrics().density); }

        void speech(NativeVoiceWidgetState state, boolean expanded, boolean picking) {
            bar.render(state, expanded, picking, null, null, false);
        }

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
            s.speech(recording(true), true, false);
            assertTrue(s.bar.handle().getContentDescription().toString().startsWith(s.context.getString(R.string.voice_overlay_bar_modes)));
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
                assertEquals("Listening", s.status.getText().toString());
                assertEquals(s.detail.getWidth(), s.status.getWidth());
                assertEquals(s.context.getColor(R.color.voice_overlay_bar_hands_free), s.status.getCurrentTextColor());
            }
            s.home.performClick();
            s.secondary.performClick();
            s.target.performClick();
            s.speech(recording(true), true, true);
            assertTrue(s.bar.handle().getContentDescription().toString().startsWith(s.context.getString(R.string.voice_overlay_bar_close)));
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

            s.speech(recording(true), false, false);
            s.layout(56, 56);
            assertEquals(s.dp(56), s.bar.handle().getWidth());
            String icon = s.bar.handle().getContentDescription().toString();
            assertTrue(icon.startsWith(s.context.getString(R.string.voice_overlay_bar_expand)));
            assertTrue(icon.contains("Hands-free"));
            assertFalse(icon.contains(TITLE));
            assertEquals("", ((TextView) s.bar.findViewById(R.id.voice_overlay_title)).getText().toString());
            assertFalse(s.primary.performClick());
            assertFalse(s.primary.isLongClickable());
            assertEquals(View.GONE, s.bar.pickerHost().getVisibility());
            s.bar.stop();
        });
    }

    @Test public void modeMenuFitsItsLabelsAndScrollsOnlyWhenHeightRunsOut() throws Exception {
        onMain(() -> {
            Configuration config = new Configuration();
            config.densityDpi = 420;
            config.fontScale = 1f;
            Context context = new ContextThemeWrapper(InstrumentationRegistry.getInstrumentation().getTargetContext()
                .createConfigurationContext(config), R.style.VoiceOverlayTheme);
            NativeVoiceModeMenu menu = new NativeVoiceModeMenu(context, "input", NativeVoiceModeMenu.Surface.BAR,
                (source, mode) -> {}, () -> {});
            Button hide = (Button) menu.option("remove");
            float density = context.getResources().getDisplayMetrics().density;
            int wide = Math.round(360 * density), tall = Math.round(620 * density);
            layoutMenu(menu, wide, tall);
            assertEquals(1, hide.getLineCount());
            assertFalse(menu.canScrollVertically(1));
            int normalWidth = menu.getWidth();
            assertTrue(normalWidth < wide);

            // Exercise a longer translation independently of the short English label.
            hide.setText("Hide voice controls");
            hide.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 28);
            layoutMenu(menu, wide, tall);
            assertTrue(menu.getWidth() > normalWidth);
            assertEquals(1, hide.getLineCount());
            assertFalse(menu.canScrollVertically(1));

            int narrow = Math.round(224 * density);
            layoutMenu(menu, narrow, tall);
            assertTrue(menu.getWidth() <= narrow);
            assertTrue(hide.getLineCount() > 1);
            assertTrue(hide.getBottom() <= menu.getHeight());
            assertFalse(menu.canScrollVertically(1));

            layoutMenu(menu, narrow, Math.round(180 * density));
            assertTrue(menu.canScrollVertically(1));
            menu.scrollTo(0, menu.getChildAt(0).getHeight());
            assertTrue(hide.getBottom() <= menu.getScrollY() + menu.getHeight());
        });
    }

    private static void layoutMenu(NativeVoiceModeMenu menu, int width, int height) {
        menu.measureWithin(width, height);
        menu.layout(0, 0, menu.getMeasuredWidth(), menu.getMeasuredHeight());
    }

    @Test public void landscapeKeyboardKeepsTheQueryAndResultsBesideTheRecording() throws Exception {
        onMain(() -> {
            Screen s = new Screen();
            s.speech(recording(true), true, true);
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
            s.speech(READY, true, false);
            s.layout(304, 64);
            int mic = s.primary.getLeft();
            assertTrue(s.bar.accept(s.primary, START_HANDS_FREE));
            assertFalse(s.bar.accept(s.primary, START));
            touch(s.primary, MotionEvent.ACTION_DOWN);
            assertTrue(s.primary.performLongClick());
            s.speech(recording(true), true, false);
            assertFalse(s.bar.accept(s.primary, SEND));
            touch(s.primary, MotionEvent.ACTION_UP);
            s.layout(304, 64);
            assertEquals(mic, s.primary.getLeft());
            assertTrue(s.primary.performAccessibilityAction(AccessibilityNodeInfo.ACTION_LONG_CLICK, null));
            touch(s.primary, MotionEvent.ACTION_DOWN);
            s.speech(recording(false), true, false);
            touch(s.primary, MotionEvent.ACTION_UP);
            assertFalse(s.bar.accept(s.primary, DISABLE_HANDS_FREE));
            assertTrue(s.primary.performLongClick());
            touch(s.primary, MotionEvent.ACTION_DOWN);
            s.bar.cancelPresses();
            touch(s.primary, MotionEvent.ACTION_UP);
            assertEquals(List.of(START_HANDS_FREE, DISABLE_HANDS_FREE, ENABLE_HANDS_FREE), s.taps);

            s.speech(recording(false).checking(), true, false);
            s.layout(304, 64);
            assertTrue(s.stop.getRight() <= mic);
            assertFalse(s.primary.isLongClickable());
            assertFalse(s.primary.performClick());
            s.stop.performClick();
            s.speech(new NativeVoiceWidgetState(TITLE, "Speaking", false, false, false, false,
                Leading.SPEAKING, SKIP, STOP, RECORD, OPEN_THREAD, false), true, false);
            assertFalse(s.home.performClick());
            assertFalse(s.primary.isLongClickable());
            s.secondary.performClick();
            s.stop.performClick();
            s.primary.performClick();
            assertEquals(List.of(START_HANDS_FREE, DISABLE_HANDS_FREE, ENABLE_HANDS_FREE, CANCEL, SKIP, STOP, RECORD), s.taps);
            s.bar.stop();
        });
    }

    @Test public void threadSettingsAndRetargetShareTheBarAtBothWidths() throws Exception {
        onMain(() -> {
            Screen s = new Screen();
            s.bar.render(READY, true, false, RELEASE_TARGET, null, false);
            s.layout(304, 64);
            s.target.performClick();
            s.detail.performClick();
            s.locate.performClick();
            s.home.performClick();
            touch(s.target, MotionEvent.ACTION_DOWN);
            assertTrue(s.target.performLongClick());
            touch(s.target, MotionEvent.ACTION_UP);
            assertEquals(List.of(PICK, OPEN_THREAD, RELEASE_TARGET, HOME, OPEN_SETTINGS), s.taps);
            assertTrue(s.bar.accept(s.target, OPEN_SETTINGS));
            assertFalse(s.bar.accept(s.target, PICK));

            s.bar.render(recording(false), true, false, TARGET, null, false);
            s.layout(304, 64);
            assertEquals(View.GONE, s.home.getVisibility());
            assertEquals(TARGET, s.locate.getTag());
            assertTrue(s.locate.getWidth() >= s.dp(48));
            assertTrue(s.target.getWidth() >= s.dp(48));
            assertTrue(s.target.getRight() <= s.locate.getLeft());
            assertTrue(s.locate.getRight() <= s.secondary.getLeft());
            int right = s.primary.getRight();
            s.speech(recording(false), true, false);
            s.layout(304, 64);
            assertEquals(right, s.primary.getRight());
            assertEquals(View.VISIBLE, s.home.getVisibility());
            s.bar.render(recording(false), true, false, TARGET, null, false);
            s.layout(414, 64);
            assertEquals(View.VISIBLE, s.home.getVisibility());
            assertEquals(View.VISIBLE, s.locate.getVisibility());

            s.bar.render(new NativeVoiceWidgetState(TITLE, "Speaking", false, false, false, false,
                Leading.MIC_AND_SPEECH, SKIP, STOP, RECORD, OPEN_THREAD, false), true, false, TARGET, null, false);
            assertEquals(TARGET, s.home.getTag());
            assertEquals(SKIP, s.secondary.getTag());
            assertEquals(OPEN_THREAD, s.target.getTag());
            s.bar.stop();
        });
    }

    @Test public void playbackColorFollowsSpeechEvenWhenCollapsedOrReadyToInterrupt() throws Exception {
        onMain(() -> {
            Screen s = new Screen();
            int mint = s.context.getColor(R.color.voice_overlay_playback);
            s.speech(READY, false, false);
            int idle = ((GradientDrawable) s.badge.getBackground()).getColor().getDefaultColor();
            assertNotEquals(mint, idle);
            for (Leading leading : new Leading[]{Leading.SPEAKING, Leading.MIC_AND_SPEECH}) {
                for (boolean loop : new boolean[]{false, true}) {
                    NativeVoiceWidgetState speaking = new NativeVoiceWidgetState(TITLE, "Speaking", false, false, false,
                        false, leading, null, loop ? END : STOP, loop ? LISTEN : RECORD, OPEN_THREAD, loop);
                    s.speech(speaking, true, false);
                    assertEquals(mint, s.status.getCurrentTextColor());
                    assertEquals(mint, ((android.widget.ImageButton) s.home).getImageTintList().getDefaultColor());
                    s.speech(speaking, false, false);
                    assertEquals(mint, ((GradientDrawable) s.badge.getBackground()).getColor().getDefaultColor());
                    s.speech(speaking.checking(), false, false);
                    assertEquals(mint, ((GradientDrawable) s.badge.getBackground()).getColor().getDefaultColor());
                }
            }
            s.speech(recording(false), true, false);
            assertEquals(0xffff999d, s.status.getCurrentTextColor());
            s.speech(READY, false, false);
            assertEquals(idle, ((GradientDrawable) s.badge.getBackground()).getColor().getDefaultColor());
            s.bar.stop();
        });
    }

    @Test public void collapsedIndicatorDistinguishesLiveMutedStandbyIdleAndOff() throws Exception {
        onMain(() -> {
            Screen s = new Screen();
            JSONObject idle = NativeVoiceJson.object("phase", "idle");
            s.bar.render(call(CALL_GPT, null, CALL_THREAD), false, false, null, idle, true);
            assertBadge(s, R.color.voice_overlay_idle, R.drawable.voice_overlay_bar_call);

            JSONObject active = timing(false, false);
            s.bar.render(call(CAMERA, HANG_UP, MUTE), false, false, null, active, true);
            assertBadge(s, R.color.voice_overlay_call, R.drawable.voice_overlay_bar_call);
            Bitmap handle = draw(s.bar.handle().getBackground(), s.dp(56));
            assertEquals(0xffffca69, handle.getPixel(handle.getWidth() / 2, s.dp(1)));

            NativeVoiceWidgetState muted = call(CAMERA, HANG_UP, UNMUTE);
            NativeVoiceJson.put(active, "muted", true);
            s.bar.render(muted, false, false, null, active, true);
            assertBadge(s, R.color.voice_overlay_call, R.drawable.camera_mic_off);
            NativeVoiceJson.put(active, "standby", true);
            s.bar.render(muted, false, false, null, active, true);
            assertBadge(s, R.color.voice_overlay_standby, R.drawable.camera_mic_off);
            s.bar.render(muted, true, false, null, active, true);
            assertEquals(s.context.getColor(R.color.voice_overlay_standby), s.status.getCurrentTextColor());
            assertEquals(s.status.getCurrentTextColor(), s.cost.getCurrentTextColor());
            assertEquals(HANG_UP, s.stop.getTag());

            NativeVoiceJson.put(active, "videoAvailable", true);
            NativeVoiceJson.put(active, "videoSharing", true);
            JSONObject snapshot = NativeVoiceJson.object("connectionGeneration", 1, "realtime", active,
                "settings", NativeVoiceJson.object("audioMode", "realtime"));
            NativeVoiceWidgetState.Frame frame = NativeVoiceWidgetState.Frame.from(null, snapshot, null, null, false);
            NativeVoiceWidgetState sharing = NativeVoiceOverlayState.from(frame, snapshot).view();
            s.bar.render(sharing, false, false, null, active, true);
            assertBadge(s, R.color.voice_overlay_standby, R.drawable.camera_mic_off);
            NativeVoiceJson.put(active, "muted", false);
            sharing = NativeVoiceOverlayState.from(frame, snapshot).view();
            s.bar.render(sharing, false, false, null, active, true);
            assertBadge(s, R.color.voice_overlay_standby, R.drawable.voice_overlay_bar_camera);
            s.bar.render(sharing, true, false, null, active, true);
            assertEquals("Sharing camera · Standby", s.status.getText().toString());
            assertEquals(STOP_CAMERA, s.secondary.getTag());
            assertEquals(HANG_UP, s.stop.getTag());

            NativeVoiceWidgetState off = new NativeVoiceWidgetState("Sedes Voice", "Voice off", false, false, false,
                false, Leading.OFF, null, null, null, null, false);
            s.speech(off, false, false);
            assertBadge(s, R.color.voice_overlay_off, R.drawable.voice_overlay_bar_power);
            s.speech(off, true, false);
            assertEquals("Voice off", s.status.getText().toString());
            assertEquals(OPEN_SETTINGS, s.target.getTag());
            assertEquals(View.GONE, s.cost.getVisibility());
            s.bar.stop();
        });
    }

    private static void assertBadge(Screen s, int color, int icon) {
        assertEquals(s.context.getColor(color), ((GradientDrawable) s.badge.getBackground()).getColor().getDefaultColor());
        Drawable expected = s.context.getDrawable(icon).mutate();
        expected.setTintList(s.badge.getImageTintList());
        assertTrue(draw(expected, 48).sameAs(draw(s.badge.getDrawable(), 48)));
    }

    private static Bitmap draw(Drawable drawable, int size) {
        Bitmap bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        drawable.setBounds(0, 0, size, size);
        drawable.draw(new Canvas(bitmap));
        return bitmap;
    }

    @Test public void realtimeButtonsCostPreferenceAndReusedSlots() throws Exception {
        onMain(() -> {
            Screen s = new Screen();
            JSONObject idle = NativeVoiceJson.object("phase", "idle");
            s.bar.render(call(CALL_GPT, null, null), true, false, null, idle, true);
            s.layout(304, 64);
            assertFalse(s.primary.performClick());
            assertFalse(s.detail.performClick());
            s.target.performClick();
            s.bar.render(call(CALL_GPT, null, CALL_THREAD), true, false, null, idle, true);
            s.stop.performClick();
            s.primary.performClick();
            assertEquals(List.of(OPEN_SETTINGS, CALL_GPT, CALL_THREAD), s.taps);
            assertTrue(s.bar.accept(s.stop, CALL_GPT));

            JSONObject active = timing(false, false);
            NativeVoiceWidgetState connected = call(CAMERA, HANG_UP, MUTE);
            s.bar.render(connected, true, false, null, active, true);
            assertFalse(s.bar.accept(s.stop, HANG_UP));
            s.layout(304, 64);
            assertEquals(View.VISIBLE, s.cost.getVisibility());
            assertEquals(0xffffca69, s.status.getCurrentTextColor());
            assertEquals(s.status.getCurrentTextColor(), s.cost.getCurrentTextColor());
            Bitmap hangUp = draw(s.stop.getBackground(), s.stop.getWidth());
            assertEquals(0xffff999d, hangUp.getPixel(hangUp.getWidth() / 2, hangUp.getHeight() / 2));
            assertEquals("$0.08", s.cost.getText().toString());
            assertTrue(s.cost.getWidth() > 0);
            assertTrue(s.target.getWidth() >= s.dp(48));
            assertFalse(s.primary.isLongClickable());
            s.secondary.performClick();
            s.primary.performClick();
            s.bar.render(connected, true, false, null, active, false);
            assertEquals(View.GONE, s.cost.getVisibility());
            s.bar.render(call(STOP_CAMERA, HANG_UP, UNMUTE), true, false, null, timing(false, true), true);
            s.secondary.performClick();
            s.primary.performClick();
            s.stop.performClick();
            assertEquals(List.of(OPEN_SETTINGS, CALL_GPT, CALL_THREAD, CAMERA, MUTE, STOP_CAMERA, UNMUTE, HANG_UP), s.taps);
            s.bar.stop();
            assertEquals("", s.cost.getText().toString());
        });
    }

    @Test public void costTracksActiveVideoAndStandbyWithoutRestartingOnRepeatedDraws() {
        CostClock audio = CostClock.read(null, timing(false, false), 100);
        assertSame(audio, CostClock.read(audio, timing(false, false), 200));
        assertEquals(480_000 + 500, audio.at(200));
        CostClock video = CostClock.read(audio, timing(false, true), 300);
        assertEquals(480_000 + 700, video.at(400));
        CostClock standby = CostClock.read(video, timing(true, false), 500);
        assertEquals(480_000 + 200, standby.at(600));
        assertNull(CostClock.read(standby, NativeVoiceJson.object("phase", "ending"), 700));
    }

    private static NativeVoiceWidgetState call(Action secondary, Action stop, Action primary) {
        return new NativeVoiceWidgetState(TITLE, "Realtime", false, false, false, false,
            Leading.NONE, secondary, stop, primary, OPEN, false);
    }

    private static JSONObject timing(boolean standby, boolean video) {
        return NativeVoiceJson.object("phase", "active", "generation", 9, "standby", standby, "videoSharing", video,
            "timing", NativeVoiceJson.object("activeMilliseconds", 60_000, "standbyMilliseconds", 60_000,
                "videoMilliseconds", 30_000));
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
