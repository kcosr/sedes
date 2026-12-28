package dev.sedes.local;

import java.util.function.BooleanSupplier;
import org.webrtc.SurfaceViewRenderer;

/** One explicit camera share on a locally owned call. The native window owns permission and media. */
interface NativeRealtimeCameraSession {
    /** Main-thread camera foreground service promotion for one explicit Share. */
    interface ScreenOff {
        boolean enable();
        boolean controlsAvailable();
        void disable();
    }

    interface Listener {
        void changed();
        void ready();
        void attached();
        void sharing();
        void failed(String code);
        void closed();
    }

    boolean valid();
    boolean muted();
    void listen(Listener listener);
    void mute(boolean muted);
    void end();
    void close();

    /** Main thread. The media worker also checks the panel grant at frame delivery. */
    void preview(SurfaceViewRenderer renderer, boolean front, BooleanSupplier visible);
    void share();
    /** Main thread. Only a confirmed share in the native PiP window can survive thread navigation. */
    void setPictureInPicture(boolean enabled);
    /** Revoke the current preview and share synchronously, including while authorization is pending. */
    void stop();
}
