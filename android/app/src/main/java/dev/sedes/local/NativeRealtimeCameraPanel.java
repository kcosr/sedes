package dev.sedes.local;

import android.content.res.ColorStateList;
import android.graphics.Rect;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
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
    private enum State { OPENING, READY, STARTING, SHARING }
    private static final long START_LIMIT_MS = 30_000;
    private final NativeRealtimeCameraActivity activity;
    private final NativeRealtimeCameraSession session;
    private final NativeRealtimeCameraSession.ScreenOff screenOff;
    private boolean promoted, compact, bothLenses;
    private Insets safe = Insets.NONE;
    private final LinearLayout panel, content, buttons;
    private final View header;
    private final FrameLayout stage;
    private final ImageButton flip, exit, mute, stop;
    private final TextView status, info;
    private final ScrollView controls;
    private State state = State.OPENING;
    private boolean dismissed;
    private int availableWidth;
    private Preview preview;
    private final Runnable timeout = () -> fail(R.string.camera_timeout);
    private final OnBackPressedCallback back = new OnBackPressedCallback(true) {
        @Override public void handleOnBackPressed() { activity.leaveFullScreen(); }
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
        flip = panel.findViewById(R.id.camera_flip);
        exit = panel.findViewById(R.id.camera_exit);
        status = panel.findViewById(R.id.camera_status);
        info = panel.findViewById(R.id.camera_info);
        controls = panel.findViewById(R.id.camera_controls);
        buttons = panel.findViewById(R.id.camera_buttons);
        mute = panel.findViewById(R.id.camera_mute);
        stop = panel.findViewById(R.id.camera_stop);
        exit.setOnClickListener(view -> activity.leaveFullScreen());
        flip.setFilterTouchesWhenObscured(true);
        flip.setOnClickListener(view -> {
            if (!compact && bothLenses && canPopOut() && activity.canStartCamera()) open(!preview.front);
        });
        panel.findViewById(R.id.camera_hang_up).setOnClickListener(view -> { session.end(); closed(); });
        mute.setOnClickListener(view -> session.mute(!session.muted()));
        stop.setOnClickListener(view -> closed());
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
        if (width <= 0 || height <= 0) return;
        float density = activity.getResources().getDisplayMetrics().density;
        boolean wide = !compact && width > height;
        int direction = wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL;
        int available = Math.max(0, width - panel.getPaddingLeft() - panel.getPaddingRight());
        int rail = Math.min(Math.round((info.getVisibility() == View.GONE ? 92 : 176) * density), available / 2);
        if (content.getOrientation() == direction && availableWidth == available &&
                (!wide || controls.getLayoutParams().width == rail)) return;
        availableWidth = available;
        content.setOrientation(direction);
        stage.setLayoutParams(new LinearLayout.LayoutParams(wide ? 0 : MATCH_PARENT, wide ? MATCH_PARENT : 0, 1));
        controls.setLayoutParams(new LinearLayout.LayoutParams(
            wide ? rail : MATCH_PARENT, wide ? MATCH_PARENT : WRAP_CONTENT));
        buttons.setOrientation(wide ? LinearLayout.VERTICAL : LinearLayout.HORIZONTAL);
        int gap = Math.round(12 * density);
        LinearLayout.LayoutParams icon = (LinearLayout.LayoutParams) stop.getLayoutParams();
        int space = wide ? gap : Math.min(2 * gap, Math.max(0, (available - Math.round(192 * density)) / 2));
        icon.setMargins(wide ? 0 : space, wide ? space : 0, wide ? 0 : space, wide ? space : 0);
        stop.setLayoutParams(icon);
    }

    void preview() {
        if (!current()) return;
        NativeRealtimeCamera.Lenses available = NativeRealtimeCamera.lenses(activity);
        if (!available.rear() && !available.front()) { failed("realtime_camera_unavailable"); return; }
        bothLenses = available.rear() && available.front();
        open(!available.rear());
    }

    private void open(boolean useFront) {
        if (!current()) return;
        revoke();
        state = State.OPENING;
        preview = new Preview(useFront);
        panel.setKeepScreenOn(true);
        panel.postDelayed(timeout, START_LIMIT_MS);
        render();
        stage.addView(preview, new FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER));
    }

    // The original Share tap authorizes both steps. A transition can interrupt
    // either one, so resume only on this same visible surface.
    void resumeStart() {
        if (preview == null || preview.revoked || dismissed || !activity.canStartCamera() || !previewVisible()) return;
        if (state == State.OPENING && !preview.active && current()) {
            Preview lens = preview;
            lens.active = true;
            session.preview(lens, lens.front, () -> lens.active);
        } else if (state == State.READY && preview.active && current()) {
            state = State.STARTING;
            promoted = screenOff != null && screenOff.enable();
            render();
            session.share();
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

    @Override public void changed() {
        if (!dismissed && (preview == null || current())) render();
    }

    @Override public void ready() {
        if (state != State.OPENING || !current()) return;
        state = State.READY;
        resumeStart();
    }

    @Override public void attached() {
        if (state == State.STARTING && current()) render();
    }

    @Override public void sharing() {
        if (state != State.STARTING || !current()) return;
        state = State.SHARING;
        panel.removeCallbacks(timeout);
        if (promoted) panel.setKeepScreenOn(false);
        else if (compact && screenOff != null)
            Toast.makeText(activity, R.string.camera_screen_off_unavailable, Toast.LENGTH_SHORT).show();
        render();
    }

    @Override public void failed(String code) {
        fail(switch (code) {
            case "realtime_camera_standby" -> R.string.camera_standby;
            case "realtime_camera_start_failed" -> R.string.camera_busy;
            case "realtime_camera_share_failed" -> R.string.camera_failed;
            case "realtime_camera_unavailable" -> R.string.camera_unavailable;
            default -> 0;
        });
    }

    private void fail(int reason) {
        if (dismissed) return;
        if (reason != 0 && activity.cameraVisible()) Toast.makeText(activity, reason, Toast.LENGTH_SHORT).show();
        closed();
    }

    @Override public void closed() { if (!dismissed) activity.closeRealtimeCamera(); }

    void dismiss() {
        dismissed = true;
        revoke();
        session.close();
        back.remove();
    }

    private void describe(ImageButton button, int resource) {
        String description = activity.getString(resource);
        button.setContentDescription(description);
        button.setTooltipText(description);
    }

    private void render() {
        boolean muted = session.muted();
        status.setCompoundDrawablesRelativeWithIntrinsicBounds(state == State.SHARING ? R.drawable.camera_live_dot : 0, 0, 0, 0);
        int heading = switch (state) {
            case OPENING, READY -> R.string.camera_opening;
            case STARTING -> R.string.camera_starting;
            case SHARING -> R.string.camera_sharing;
        };
        String title = activity.getString(heading);
        if (!title.contentEquals(status.getText())) status.setText(title);
        stage.findViewById(R.id.camera_placeholder).setVisibility(preview == null ? View.VISIBLE : View.GONE);
        flip.setVisibility(bothLenses ? View.VISIBLE : View.GONE);
        flip.setEnabled(state == State.SHARING);
        flip.setAlpha(flip.isEnabled() ? 1f : 0.55f);
        describe(flip, preview != null && preview.front ? R.string.camera_rear : R.string.camera_front);
        boolean minimize = canPopOut() && activity.supportsPopOut();
        exit.setFilterTouchesWhenObscured(minimize);
        exit.setImageResource(minimize ? R.drawable.camera_pop_out : R.drawable.camera_exit_close);
        describe(exit, minimize ? R.string.camera_pop_out : R.string.camera_close);
        boolean unavailable = screenOff != null && !promoted && (state == State.STARTING || state == State.SHARING);
        info.setVisibility(unavailable ? View.VISIBLE : View.GONE);
        if (unavailable) info.setText(R.string.camera_screen_off_unavailable);
        mute.setImageResource(muted ? R.drawable.camera_mic_off : R.drawable.camera_mic);
        mute.setBackgroundTintList(ColorStateList.valueOf(activity.getColor(muted ? R.color.camera_accent : R.color.camera_control)));
        mute.setImageTintList(ColorStateList.valueOf(activity.getColor(muted ? R.color.camera_background : R.color.camera_foreground)));
        describe(mute, muted ? R.string.camera_unmute : R.string.camera_mute);
        resize(panel.getWidth(), panel.getHeight());
        activity.cameraChanged();
    }

    private final class Preview extends SurfaceViewRenderer {
        final boolean front;
        // Screen sleep may destroy just the display surface. Keep the existing
        // sender and skip preview rendering until the panel is visible again.
        volatile boolean active, suspended, hasSurface;
        boolean revoked;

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
            if (preview == this) post(() -> {
                if (preview == this && hasSurface) activity.checkCameraVisibility();
            });
        }

        // Surface loss can precede onStop. Fence frames immediately, even if
        // panel removal and service demotion have to wait for the next UI turn.
        void stopCapture() {
            revoked = true;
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
            if (preview == this) {
                stopCapture();
                // Let SurfaceView finish its own teardown before removing it from the stage.
                panel.post(() -> { if (preview == this) closed(); });
            }
            super.surfaceDestroyed(holder);
        }
    }
}
