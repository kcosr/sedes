package dev.sedes.local;

import android.net.Uri;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

/** Voice and camera access belong to the native call, never to a web document.
 * Capacitor otherwise grants WebView capture with the app's Android permissions. */
final class SedesWebChromeClient extends BridgeWebChromeClient {
    SedesWebChromeClient(Bridge bridge) { super(bridge); }

    @Override public void onPermissionRequest(PermissionRequest request) {
        // Deny the whole request, including mixed audio and video.
        request.deny();
    }

    @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (params.isCaptureEnabled()) {
            // Do not let a capture input launch a camera activity or prompt for CAMERA.
            callback.onReceiveValue(null);
            return true;
        }
        return super.onShowFileChooser(view, callback, params);
    }
}
