package dev.sedes.local;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Rect;
import android.net.Uri;
import android.provider.Settings;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import org.webrtc.RendererCommon;
import org.webrtc.SurfaceViewRenderer;
import org.webrtc.VideoFrame;
import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** Each preview owns its renderer for the lifetime of the attempt, including PiP. */
final class NativeRealtimeCameraPanel implements NativeRealtimeCameraSession.Listener {
    private enum State { PERMISSION, DENIED, SETTINGS, OPENING, PRIVATE, STARTING, SHARING, STOPPED, UNAVAILABLE }
    private static final long PREVIEW_LIMIT_MS = 90_000;
    private final NativeRealtimeCameraActivity activity;
    private final NativeRealtimeCameraSession session;
    private final NativeRealtimeCameraSession.ScreenOff screenOff;
    private boolean promoted, compact;
    private Insets safe = Insets.NONE;
    private final LinearLayout panel, content;
    private final View header;
    private final FrameLayout stage;
    private final RadioGroup lenses;
    private final RadioButton rear, front;
    private final TextView status, info;
    private final ScrollView controls;
    private final Button action, mute, popOut;
    private State state = State.PERMISSION;
    private boolean dismissed;
    private int message = R.string.camera_permission_info;
    private Preview preview;
    private final Runnable timeout = () -> stop(R.string.camera_timeout);
    private final OnBackPressedCallback back = new OnBackPressedCallback(true) {
        @Override public void handleOnBackPressed() { closed(); }
    };

    NativeRealtimeCameraPanel(NativeRealtimeCameraActivity activity, NativeRealtimeCameraSession session,
            NativeRealtimeCameraSession.ScreenOff screenOff) {
        this.activity = activity;
        this.session = session;
        this.screenOff = screenOff;
        activity.setContentView(R.layout.realtime_camera);
        panel = activity.findViewById(R.id.camera_panel);
        header = panel.findViewById(R.id.camera_header);
        content = panel.findViewById(R.id.camera_content);
        stage = panel.findViewById(R.id.camera_stage);
        lenses = panel.findViewById(R.id.camera_lenses);
        rear = panel.findViewById(R.id.camera_rear);
        front = panel.findViewById(R.id.camera_front);
        status = panel.findViewById(R.id.camera_status);
        info = panel.findViewById(R.id.camera_info);
        controls = panel.findViewById(R.id.camera_controls);
        action = panel.findViewById(R.id.camera_action);
        mute = panel.findViewById(R.id.camera_mute);
        popOut = panel.findViewById(R.id.camera_pop_out);
        popOut.setOnClickListener(view -> {
            if (!compact && popOut.isShown() && canPopOut() && !suspended() && previewVisible() && current()) activity.popOut();
        });
        panel.findViewById(R.id.camera_close).setOnClickListener(view -> closed());
        panel.findViewById(R.id.camera_hang_up).setOnClickListener(view -> { session.end(); closed(); });
        mute.setOnClickListener(view -> session.mute(!session.muted()));
        action.setOnClickListener(view -> perform());
        rear.setOnClickListener(view -> select(false));
        front.setOnClickListener(view -> select(true));
    }

    void show() {
        ViewCompat.setOnApplyWindowInsetsListener(panel, (view, insets) -> {
            safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            applyInsets();
            return insets;
        });
        ViewCompat.setAccessibilityPaneTitle(panel, activity.getString(R.string.camera_title));
        panel.addOnLayoutChangeListener((view, left, top, right, bottom, l, t, r, b) -> resize(right - left, bottom - top));
        panel.requestApplyInsets();
        panel.requestFocus();
        activity.getOnBackPressedDispatcher().addCallback(activity, back);
        session.listen(this);
        render();
    }

    void setCompact(boolean compact) {
        if (this.compact == compact) return;
        this.compact = compact;
        // Leave the secure, aspect-fit renderer in place across both animations.
        header.setVisibility(compact ? View.GONE : View.VISIBLE);
        controls.setVisibility(compact ? View.GONE : View.VISIBLE);
        applyInsets();
        panel.requestApplyInsets();
    }

    private void applyInsets() {
        Insets padding = compact ? Insets.NONE : safe;
        panel.setPadding(padding.left, padding.top, padding.right, padding.bottom);
        resize(panel.getWidth(), panel.getHeight());
    }

    private void resize(int width, int height) {
        float density = activity.getResources().getDisplayMetrics().density;
        boolean wide = !compact && width > height;
        int direction = wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL;
        int available = Math.max(0, width - panel.getPaddingLeft() - panel.getPaddingRight());
        int rail = Math.min(Math.round(212 * density), available / 2);
        if (content.getOrientation() == direction && (!wide || controls.getLayoutParams().width == rail)) return;
        content.setOrientation(direction);
        stage.setLayoutParams(new LinearLayout.LayoutParams(wide ? 0 : MATCH_PARENT, wide ? MATCH_PARENT : 0, 1));
        controls.setLayoutParams(new LinearLayout.LayoutParams(
            wide ? rail : MATCH_PARENT, wide ? MATCH_PARENT : WRAP_CONTENT));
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
        message = 0;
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
            case STARTING, SHARING -> stop(0);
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

    boolean canPopOut() {
        return !dismissed && state == State.SHARING && session.valid() && preview != null && preview.active;
    }

    Rect previewBounds() {
        Rect bounds = new Rect();
        if (previewVisible() && !preview.getGlobalVisibleRect(bounds)) bounds.setEmpty();
        return bounds;
    }

    void popOutUnavailable() {
        if (!dismissed) Toast.makeText(activity, R.string.camera_pop_out_unavailable, Toast.LENGTH_SHORT).show();
    }

    boolean canShareAsleep() { return promoted && canPopOut(); }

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
        preview = null;
        old.stopCapture();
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
            default -> 0;
        });
    }

    @Override public void closed() { if (!dismissed) activity.closeRealtimeCamera(); }

    void dismiss() {
        dismissed = true;
        revoke();
        session.close();
        back.remove();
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
        popOut.setVisibility(canPopOut() && activity.supportsPopOut() ? View.VISIBLE : View.GONE);
        front.setEnabled(state == State.PRIVATE);
        rear.setEnabled(state == State.PRIVATE);
        int notice = message;
        if (wake) notice = muted ? R.string.camera_muted_wake : R.string.camera_wake;
        if (live && screenOff != null && !promoted) notice = R.string.camera_screen_off_unavailable;
        info.setVisibility(notice == 0 ? View.GONE : View.VISIBLE);
        String body = notice == 0 ? "" : activity.getString(notice);
        if (!body.contentEquals(info.getText())) {
            info.setText(body);
            controls.scrollTo(0, 0);
        }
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
        activity.cameraChanged();
    }

    private final class Preview extends SurfaceViewRenderer {
        final boolean front;
        // Screen sleep may destroy just the display surface. Keep the existing
        // sender and skip preview rendering until the panel is visible again.
        volatile boolean active, suspended, hasSurface;
        private boolean started, destroyed;

        Preview(boolean front) {
            super(activity);
            this.front = front;
            setSecure(true);
            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT);
            setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        }

        @Override public void onFrame(VideoFrame frame) {
            if (active && hasSurface && !suspended) super.onFrame(frame);
        }

        @Override public void surfaceCreated(SurfaceHolder holder) {
            super.surfaceCreated(holder);
            hasSurface = true;
            if (preview == this) activity.checkCameraVisibility();
            if (started || destroyed || preview != this) return;
            started = true;
            post(() -> {
                if (destroyed || preview != this || !current()) return;
                if (!holder.getSurface().isValid() || !isShown()) { stop(0); return; }
                active = true;
                session.preview(this, front, () -> active);
            });
        }

        // Surface loss can precede onStop. Fence frames immediately, even if
        // panel removal and service demotion have to wait for the next UI turn.
        void stopCapture() {
            if (!active) return;
            active = false;
            session.stop();
        }

        @Override public void surfaceDestroyed(SurfaceHolder holder) {
            hasSurface = false;
            if (preview == this && activity.retainCameraSurface()) {
                super.surfaceDestroyed(holder);
                return;
            }
            destroyed = true;
            if (preview == this) {
                stopCapture();
                // Let SurfaceView finish its own teardown before removing it from the stage.
                panel.post(() -> { if (preview == this) stop(0); });
            }
            super.surfaceDestroyed(holder);
        }
    }
}
