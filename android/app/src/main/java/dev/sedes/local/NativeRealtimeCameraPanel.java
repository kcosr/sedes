package dev.sedes.local;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.net.Uri;
import android.provider.Settings;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import org.webrtc.RendererCommon;
import org.webrtc.SurfaceViewRenderer;
import org.webrtc.VideoFrame;
import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** A native modal above the WebView. Camera control and call actions stay usable
 * independently of JavaScript. Each local preview gets a new, one-use surface. */
final class NativeRealtimeCameraPanel implements NativeRealtimeCameraSession.Listener {
    private enum State { PERMISSION, DENIED, SETTINGS, OPENING, PRIVATE, STARTING, SHARING, STOPPED, UNAVAILABLE }
    private static final long PREVIEW_LIMIT_MS = 90_000;
    private final MainActivity activity;
    private final NativeRealtimeCameraSession session;
    private final NativeRealtimeCameraSession.ScreenOff screenOff;
    private boolean promoted;
    private final WebView web;
    private final int accessibility, focusable;
    private final boolean touchFocusable;
    private final LinearLayout panel, content;
    private final FrameLayout stage;
    private final RadioGroup lenses;
    private final RadioButton rear, front;
    private final TextView status, hint, info, cost;
    private final ScrollView details;
    private final Button action, mute;
    private State state = State.PERMISSION;
    private boolean dismissed;
    private int message = R.string.camera_permission_info;
    private Preview preview;
    private final Runnable timeout = () -> stop(R.string.camera_timeout);
    private final OnBackPressedCallback back = new OnBackPressedCallback(true) {
        @Override public void handleOnBackPressed() { closed(); }
    };

    NativeRealtimeCameraPanel(MainActivity activity, NativeRealtimeCameraSession session,
            NativeRealtimeCameraSession.ScreenOff screenOff) {
        this.activity = activity;
        this.session = session;
        this.screenOff = screenOff;
        web = activity.getBridge().getWebView();
        accessibility = web.getImportantForAccessibility();
        focusable = web.getFocusable();
        touchFocusable = web.isFocusableInTouchMode();
        panel = (LinearLayout) activity.getLayoutInflater().inflate(R.layout.realtime_camera, host(), false);
        content = panel.findViewById(R.id.camera_content);
        stage = panel.findViewById(R.id.camera_stage);
        lenses = panel.findViewById(R.id.camera_lenses);
        rear = panel.findViewById(R.id.camera_rear);
        front = panel.findViewById(R.id.camera_front);
        status = panel.findViewById(R.id.camera_status);
        hint = panel.findViewById(R.id.camera_hint);
        info = panel.findViewById(R.id.camera_info);
        cost = panel.findViewById(R.id.camera_cost);
        details = panel.findViewById(R.id.camera_details);
        action = panel.findViewById(R.id.camera_action);
        mute = panel.findViewById(R.id.camera_mute);
        panel.findViewById(R.id.camera_close).setOnClickListener(view -> closed());
        panel.findViewById(R.id.camera_hang_up).setOnClickListener(view -> { session.end(); closed(); });
        mute.setOnClickListener(view -> session.mute(!session.muted()));
        action.setOnClickListener(view -> perform());
        rear.setOnClickListener(view -> select(false));
        front.setOnClickListener(view -> select(true));
    }

    private ViewGroup host() { return (ViewGroup) web.getParent(); }

    void show() {
        web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        web.setFocusable(false);
        WindowCompat.getInsetsController(activity.getWindow(), web).hide(WindowInsetsCompat.Type.ime());
        ViewCompat.setOnApplyWindowInsetsListener(panel, (view, insets) -> {
            Insets safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return insets;
        });
        ViewCompat.setAccessibilityPaneTitle(panel, activity.getString(R.string.camera_title));
        panel.addOnLayoutChangeListener((view, left, top, right, bottom, l, t, r, b) -> resize(right - left, bottom - top));
        resize(web.getWidth(), web.getHeight());
        host().addView(panel);
        panel.requestApplyInsets();
        panel.requestFocus();
        activity.getOnBackPressedDispatcher().addCallback(back);
        session.listen(this);
        render();
    }

    private void resize(int width, int height) {
        boolean wide = width > height && width >= 520 * activity.getResources().getDisplayMetrics().density;
        int direction = wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL;
        if (content.getOrientation() == direction) return;
        content.setOrientation(direction);
        for (int i = 0; i < content.getChildCount(); i++)
            content.getChildAt(i).setLayoutParams(new LinearLayout.LayoutParams(
                wide ? 0 : MATCH_PARENT, wide ? MATCH_PARENT : 0, 1));
    }

    void denied(boolean canRetry) {
        state = canRetry ? State.DENIED : State.SETTINGS;
        message = canRetry ? R.string.camera_denied : R.string.camera_settings_info;
        render();
    }

    void preview() {
        if (!current()) return;
        NativeRealtimeCamera.Lenses available = NativeRealtimeCamera.lenses(activity);
        if (!available.rear() && !available.front()) { failed("realtime_camera_unavailable"); return; }
        rear.setVisibility(available.rear() ? View.VISIBLE : View.GONE);
        front.setVisibility(available.front() ? View.VISIBLE : View.GONE);
        open(!available.rear());
    }

    private void select(boolean useFront) {
        if (state == State.PRIVATE && preview != null && preview.front != useFront) open(useFront);
    }

    private void open(boolean useFront) {
        if (!current()) return;
        revoke();
        state = State.OPENING;
        message = session.thread() ? R.string.camera_thread : R.string.camera_gpt;
        lenses.check(useFront ? R.id.camera_front : R.id.camera_rear);
        preview = new Preview(useFront);
        panel.setKeepScreenOn(true);
        panel.postDelayed(timeout, PREVIEW_LIMIT_MS);
        render();
        stage.addView(preview, new FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER));
    }

    private void perform() {
        switch (state) {
            case DENIED, STOPPED -> {
                state = State.PERMISSION;
                message = R.string.camera_permission_info;
                render();
                activity.requestCameraPreview();
            }
            case SETTINGS -> {
                try {
                    activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.fromParts("package", activity.getPackageName(), null)));
                    closed();
                } catch (ActivityNotFoundException | SecurityException unavailable) {
                    // The visible instructions also describe how to enable access manually.
                    action.setEnabled(false);
                }
            }
            case PRIVATE -> {
                if (!current() || !session.awake() || preview == null || !preview.active) return;
                panel.removeCallbacks(timeout);
                // Promote while Android still grants foreground camera access. An
                // unavailable service leaves this share restricted to the visible panel.
                promoted = screenOff != null && screenOff.enable();
                state = State.STARTING;
                render(); // Make Stop available before asking for server authorization.
                session.share();
            }
            case STARTING, SHARING -> stop(R.string.camera_stopped);
            case UNAVAILABLE -> closed();
            default -> { }
        }
    }

    private boolean current() {
        if (dismissed) return false;
        if (!session.valid() || !activity.cameraGranted() || (!activity.cameraVisible() && !suspended())) {
            closed();
            return false;
        }
        return true;
    }

    boolean canShareAsleep() {
        return promoted && state == State.SHARING && session.valid() && preview != null && preview.active;
    }

    boolean suspended() { return canShareAsleep() && preview.suspended; }

    boolean lostScreenOffControls() { return promoted && !screenOff.controlsAvailable(); }

    boolean previewVisible() {
        return preview != null && preview.hasSurface && preview.isShown() && preview.getHolder().getSurface().isValid();
    }

    void suspendPreview(boolean suspend) { preview.suspended = suspend; }

    private void revoke() {
        panel.removeCallbacks(timeout);
        panel.setKeepScreenOn(false);
        Preview old = preview;
        if (old == null) return;
        old.active = false;
        preview = null;
        session.stop();
        if (promoted) {
            promoted = false;
            screenOff.disable();
        }
        stage.removeView(old);
    }

    private void stop(int reason) {
        if (dismissed) return;
        revoke();
        state = reason == R.string.camera_unavailable ? State.UNAVAILABLE : State.STOPPED;
        message = reason;
        render();
    }

    @Override public void changed() {
        if (!dismissed && (preview == null || current())) render();
    }

    @Override public void ready() {
        if (state == State.OPENING && current()) { state = State.PRIVATE; render(); }
    }

    @Override public void attached() {
        if (state == State.STARTING && current()) render();
    }

    @Override public void sharing() {
        if (state != State.STARTING || !current()) return;
        state = State.SHARING;
        if (promoted) panel.setKeepScreenOn(false);
        render();
    }

    @Override public void failed(String code) {
        stop(switch (code) {
            case "realtime_camera_standby" -> R.string.camera_standby;
            case "realtime_camera_start_failed" -> R.string.camera_busy;
            case "realtime_camera_share_failed" -> R.string.camera_failed;
            case "realtime_camera_unavailable" -> R.string.camera_unavailable;
            default -> R.string.camera_stopped;
        });
    }

    @Override public void closed() { if (!dismissed) activity.closeRealtimeCamera(); }

    void dismiss() {
        dismissed = true;
        revoke();
        session.close();
        back.remove();
        if (panel.getParent() instanceof ViewGroup parent) parent.removeView(panel);
        web.setImportantForAccessibility(accessibility);
        web.setFocusable(focusable);
        web.setFocusableInTouchMode(touchFocusable);
        if (web.isAttachedToWindow()) web.requestFocus();
    }

    private void render() {
        boolean muted = session.muted();
        boolean live = state == State.STARTING || state == State.SHARING;
        boolean local = state == State.OPENING || state == State.PRIVATE;
        boolean wake = local && !session.awake();
        status.setTextColor(activity.getColor(live ? R.color.camera_alert : R.color.camera_accent));
        int heading = switch (state) {
            case PERMISSION, SETTINGS, DENIED -> R.string.camera_permission;
            case OPENING -> R.string.camera_opening;
            case PRIVATE -> R.string.camera_private;
            case STARTING -> R.string.camera_starting;
            case SHARING -> R.string.camera_sharing;
            default -> R.string.camera_off;
        };
        String title = activity.getString(heading);
        if (!title.contentEquals(status.getText())) status.setText(title);
        stage.findViewById(R.id.camera_placeholder).setVisibility(preview == null ? View.VISIBLE : View.GONE);
        lenses.setVisibility(local ? View.VISIBLE : View.GONE);
        front.setEnabled(state == State.PRIVATE);
        rear.setEnabled(state == State.PRIVATE);
        hint.setVisibility(wake ? View.VISIBLE : View.GONE);
        if (wake) hint.setText(muted ? R.string.camera_muted_wake : R.string.camera_wake);
        String body = activity.getString(live ? (muted ? R.string.camera_live_muted : R.string.camera_live) : message);
        if (screenOff != null && (local || live)) {
            int note = local || (promoted && state == State.STARTING) ? R.string.camera_screen_off_preview :
                promoted ? R.string.camera_screen_off_live : R.string.camera_screen_off_unavailable;
            body = activity.getString(note) + "\n\n" + body;
        }
        if (!body.contentEquals(info.getText())) {
            info.setText(body);
            details.scrollTo(0, 0);
        }
        cost.setVisibility(local || live ? View.VISIBLE : View.GONE);
        action.setText(switch (state) {
            case DENIED -> R.string.camera_allow;
            case SETTINGS -> R.string.camera_settings;
            case STOPPED -> R.string.camera_again;
            case UNAVAILABLE -> R.string.camera_close;
            case STARTING, SHARING -> R.string.camera_stop;
            default -> R.string.camera_share;
        });
        action.setBackgroundTintList(ColorStateList.valueOf(activity.getColor(live ? R.color.camera_alert : R.color.camera_accent)));
        action.setFilterTouchesWhenObscured(!live);
        action.setEnabled(state != State.PERMISSION && state != State.OPENING && !wake);
        action.setAlpha(action.isEnabled() ? 1f : 0.55f);
        mute.setText(muted ? R.string.camera_unmute : R.string.camera_mute);
    }

    private final class Preview extends SurfaceViewRenderer {
        final boolean front;
        // Screen sleep may destroy just the display surface. Keep the existing
        // sender and skip preview rendering until this same panel regains focus.
        volatile boolean active, suspended;
        private boolean started, destroyed, hasSurface;

        Preview(boolean front) {
            super(activity);
            this.front = front;
            setSecure(true);
            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT);
            setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        }

        @Override public void onFrame(VideoFrame frame) {
            if (active && !suspended) super.onFrame(frame);
        }

        @Override public void surfaceCreated(SurfaceHolder holder) {
            super.surfaceCreated(holder);
            hasSurface = true;
            if (suspended && preview == this) activity.checkCameraVisibility();
            if (started || destroyed || preview != this) return;
            started = true;
            post(() -> {
                if (destroyed || preview != this || !current()) return;
                if (!holder.getSurface().isValid() || !isShown()) { stop(R.string.camera_stopped); return; }
                active = true;
                session.preview(this, front, () -> active);
            });
        }

        @Override public void surfaceDestroyed(SurfaceHolder holder) {
            hasSurface = false;
            if (preview == this && activity.retainScreenOffCamera()) {
                super.surfaceDestroyed(holder);
                return;
            }
            destroyed = true;
            if (preview == this) {
                active = false;
                session.stop();
                // Let SurfaceView finish its own teardown before removing it from the stage.
                panel.post(() -> { if (preview == this) stop(R.string.camera_stopped); });
            }
            super.surfaceDestroyed(holder);
        }
    }
}
