package dev.sedes.local;

import static android.webkit.PermissionRequest.*;
import static org.junit.Assert.*;

import android.content.Intent;
import android.net.Uri;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import androidx.test.core.app.ActivityScenario;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;

public final class WebViewCaptureIsolationTest {
    @Test public void nativeGrantsCannotAuthorizeWebViewCaptureOrCameraIntents() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            scenario.onActivity(activity -> {
                WebView view = activity.getBridge().getWebView();
                WebChromeClient client = view.getWebChromeClient();
                assertTrue(client instanceof SedesWebChromeClient);
                view.setWebChromeClient(new WebChromeClient());
                assertSame(client, view.getWebChromeClient());
                for (String[] resources : new String[][] {
                    { RESOURCE_VIDEO_CAPTURE }, { RESOURCE_AUDIO_CAPTURE, RESOURCE_VIDEO_CAPTURE }, { RESOURCE_AUDIO_CAPTURE }
                }) {
                    AtomicBoolean denied = new AtomicBoolean();
                    client.onPermissionRequest(new PermissionRequest() {
                        @Override public Uri getOrigin() { return Uri.parse("http://localhost"); }
                        @Override public String[] getResources() { return resources; }
                        @Override public void grant(String[] granted) { fail("WebView capture granted"); }
                        @Override public void deny() { denied.set(true); }
                    });
                    assertTrue(denied.get());
                }

                for (String type : new String[] { "image/*", "video/*" }) {
                    AtomicBoolean cancelled = new AtomicBoolean();
                    Picker capture = new Picker(type, true);
                    assertTrue(client.onShowFileChooser(view, files -> {
                        assertNull(files);
                        cancelled.set(true);
                    }, capture));
                    assertTrue(cancelled.get());
                    assertFalse(capture.requested);
                }

                Picker ordinary = new Picker("image/*", false);
                assertTrue(client.onShowFileChooser(view, files -> {}, ordinary));
                assertTrue(ordinary.requested);
            });
        }
    }

    private static final class Picker extends WebChromeClient.FileChooserParams {
        final String type;
        final boolean capture;
        boolean requested;
        Picker(String type, boolean capture) { this.type = type; this.capture = capture; }
        @Override public boolean isCaptureEnabled() { return capture; }
        @Override public String[] getAcceptTypes() { return new String[] { type }; }
        @Override public int getMode() { return MODE_OPEN; }
        @Override public CharSequence getTitle() { return null; }
        @Override public String getFilenameHint() { return null; }
        @Override public Intent createIntent() {
            requested = true;
            // No handler, so the real picker path returns without opening a system UI.
            return new Intent(Intent.ACTION_GET_CONTENT).setType(type).setPackage("invalid.sedes.no_picker");
        }
    }
}
