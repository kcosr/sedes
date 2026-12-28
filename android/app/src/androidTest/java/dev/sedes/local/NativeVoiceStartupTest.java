package dev.sedes.local;

import static org.junit.Assert.*;
import android.Manifest;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.Looper;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/** Real encrypted settings, authentication bootstrap, lifecycle and main-thread launch scheduling. */
public class NativeVoiceStartupTest {
    @Test public void switchingBackendAndAccountKeepsDevicePreferencesButNeverTransfersThreadOrActiveState() throws Exception {
        try (Fixture f = new Fixture("off", false, true)) {
            f.connect();
            String secondOrigin = "https://other.example", secondIdentity = "c".repeat(64);
            long firstGeneration = f.runtime.snapshot().getLong("connectionGeneration");
            Reply changed = new Reply();
            f.runtime.command("updateSettings", NativeVoiceJson.object("expectedRevision", 1,
                "patch", NativeVoiceJson.object("voiceThreadId", "private-thread-a", "voiceThreadTitle", "Thread A", "autoListen", false,
                    "recognitionCues", false, "ttsVoice", "device-voice")), true, firstGeneration, changed); changed.await();
            for (String[] next : new String[][] { { f.profile, secondOrigin, Fixture.IDENTITY },
                { f.profile, f.origin, secondIdentity }, { f.otherProfile, f.origin, Fixture.IDENTITY } }) {
                Reply connection = f.beginConnection(next[0], next[1], next[2]);
                f.take(f.auth).done(200, NativeVoiceJson.object("required", true, "authenticated", true, "navigationNamespace", next[2]), null);
                f.session(); connection.await(); f.flush();
                JSONObject snapshot = f.runtime.snapshot(), settings = snapshot.getJSONObject("settings");
                assertTrue("No active work crosses a connection", snapshot.isNull("active"));
                assertEquals(0, snapshot.getJSONArray("recovery").length()); assertTrue(snapshot.isNull("recordingRecovery"));
                assertTrue(settings.isNull("voiceThreadId")); assertTrue(settings.isNull("voiceThreadTitle"));
                assertFalse(settings.getBoolean("autoListen")); assertFalse(settings.getBoolean("recognitionCues"));
                assertEquals("device-voice", settings.getString("ttsVoice"));
                assertTrue(snapshot.getJSONObject("speech").getBoolean("credentialConfigured"));
                Reply stale = new Reply();
                f.runtime.command("updateSettings", NativeVoiceJson.object("expectedRevision", snapshot.getLong("settingsRevision"),
                    "patch", NativeVoiceJson.object("ttsVoice", "stale-voice")), true, firstGeneration, stale);
                assertEquals("connection_changed", stale.failure());
                Reply staleSecret = new Reply();
                f.runtime.speechCredentialAction(firstGeneration, snapshot.getLong("settingsRevision"), "remove", null, staleSecret);
                assertEquals("connection_changed", staleSecret.failure());
            }
            Reply loggedOut = new Reply(); f.runtime.command("disconnect", new JSONObject(), false, loggedOut); loggedOut.await();
            assertTrue(f.runtime.snapshot().isNull("identity")); assertTrue(f.runtime.snapshot().getJSONObject("settings").isNull("voiceThreadId"));
            f.connect();
            JSONObject restored = f.runtime.snapshot().getJSONObject("settings");
            assertEquals("private-thread-a", restored.getString("voiceThreadId"));
            assertEquals("device-voice", restored.getString("ttsVoice")); assertFalse(restored.getBoolean("autoListen"));
            assertTrue(f.runtime.snapshot().getJSONObject("speech").getBoolean("credentialConfigured"));
        }
    }

    @Test public void startupRestoresFreshCacheThenRevalidatesOnceWithoutStartingVoice() throws Exception {
        try (ServerSocket server = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
             Fixture f = new Fixture("off", false, true, "http://127.0.0.1:" + server.getLocalPort() + "/v1")) {
            String binding = NativeVoiceStore.binding(f.profile, f.origin, Fixture.IDENTITY);
            NativeVoiceSettings settings = f.store.settings(binding);
            JSONObject catalog = NativeSpeechCatalog.empty("server");
            NativeVoiceJson.put(catalog, "voices", new org.json.JSONArray().put("cached-voice"));
            f.store.speechCatalog(binding, new NativeSpeechCatalogCache(NativeSpeechCatalogCache.scope(binding, settings, "fixture-startup-token"),
                System.currentTimeMillis(), catalog));
            Reply connected = f.beginConnection(f.profile); f.authenticate(); f.flush();
            assertEquals(NativeSpeechCatalog.picker(catalog).toString(), f.runtime.snapshot().getJSONObject("speech").getJSONObject("catalog").toString());
            server.setSoTimeout(200); assertThrows(java.net.SocketTimeoutException.class, server::accept);
            f.session(); connected.await(); server.setSoTimeout(10000);
            try (Socket socket = server.accept()) {
                socket.setSoTimeout(10000);
                BufferedReader reader = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
                assertEquals("GET /v1/audio/capabilities HTTP/1.1", reader.readLine());
                boolean authenticated = false;
                for (String line = reader.readLine(); line != null && !line.isEmpty(); line = reader.readLine())
                    if (line.equals("Authorization: Bearer fixture-startup-token")) authenticated = true;
                assertTrue(authenticated);
                assertEquals("loading", f.runtime.snapshot().getJSONObject("speech").getString("catalogStatus"));
                assertEquals(NativeSpeechCatalog.picker(catalog).toString(), f.runtime.snapshot().getJSONObject("speech").getJSONObject("catalog").toString());
                f.runtime.nativeVisibility(true); f.beginConnection(f.profile).await(); f.flush();
                assertTrue(f.starts.isEmpty()); assertEquals("off", f.runtime.snapshot().getString("phase"));
                byte[] response = "{\"object\":\"list\",\"data\":[{\"id\":\"kokoro-local\",\"task\":\"speech\",\"voices\":[{\"id\":\"fresh-voice\"}]}]}".getBytes(StandardCharsets.UTF_8);
                socket.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: " + response.length + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                socket.getOutputStream().write(response); socket.getOutputStream().flush();
            }
            long deadline = android.os.SystemClock.elapsedRealtime() + 10000;
            while (f.runtime.snapshot().getJSONObject("speech").getString("catalogStatus").equals("loading") &&
                android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(10);
            JSONObject state = f.runtime.snapshot();
            assertEquals("ready", state.getJSONObject("speech").getString("catalogStatus"));
            assertEquals("fresh-voice", state.getJSONObject("speech").getJSONObject("catalog").getJSONArray("voices").getString(0));
            assertEquals("af_heart", state.getJSONObject("settings").getString("ttsVoice"));
            assertEquals("kokoro-local", state.getJSONObject("settings").getString("ttsModel"));
            server.setSoTimeout(200); assertThrows(java.net.SocketTimeoutException.class, server::accept);
            assertTrue(f.starts.isEmpty());
        }
    }
    @Test public void modeEditsDuringDelayedBootstrapWaitForTheAuthenticatedSession() throws Exception {
        // Keep discovery pending so its success/failure cannot accidentally publish the service-start state.
        try (ServerSocket catalog = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
             Fixture f = new Fixture("speak", true, true, "http://127.0.0.1:" + catalog.getLocalPort() + "/v1")) {
            f.runtime.nativeVisibility(true);
            Reply connection = f.beginConnection(f.profile);
            f.authenticate(); f.flush();
            assertEquals("connecting", f.runtime.snapshot().getString("readiness"));
            assertFalse("Cached settings must not offer Resume before session bootstrap", f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
            f.updateMode("input");
            f.runtime.nativeVisibility(false); f.flush();
            f.runtime.nativeVisibility(true); f.flush();
            assertEquals("input", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
            assertEquals("input", f.store.settings(NativeVoiceStore.binding(f.profile, f.origin, Fixture.IDENTITY)).mode());
            assertEquals("connecting", f.runtime.snapshot().getString("readiness"));
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
            assertTrue("Mode edits and lifecycle events cannot start voice before bootstrap", f.starts.isEmpty());
            f.session(); connection.await();
            Intent start = f.start(); assertTrue(f.accepted(start));
            assertEquals("loading", f.runtime.snapshot().getJSONObject("speech").getString("catalogStatus"));
            assertEquals("starting", f.runtime.snapshot().getString("phase"));
            assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
            f.runtime.nativeVisibility(true); f.beginConnection(f.profile).await(); f.flush();
            assertTrue("Bootstrap must start the saved mode exactly once", f.starts.isEmpty());
        }
    }

    @Test public void savedModesStartOnceAfterAuthenticationWithoutOpeningTheMicrophone() throws Exception {
        for (String mode : new String[] { "input", "speak" }) {
            try (Fixture f = new Fixture(mode, true, true)) {
                f.runtime.nativeVisibility(true);
                Reply connection = f.beginConnection(f.profile);
                f.authenticate(); f.flush(); assertTrue(f.starts.isEmpty());
                f.session(); connection.await();
                Intent start = f.start();
                assertEquals(NativeVoiceRuntimeService.ACTION_START, start.getAction());
                assertTrue(f.accepted(start));
                assertEquals(mode, f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
                assertEquals(1, f.runtime.snapshot().getLong("settingsRevision"));
                assertEquals("starting", f.runtime.snapshot().getString("phase"));
                assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
                assertTrue(f.runtime.snapshot().isNull("active"));
                f.runtime.nativeVisibility(true); f.runtime.nativeVisibility(true);
                f.beginConnection(f.profile).await(); f.flush();
                assertTrue("Duplicate lifecycle/bootstrap created another service start", f.starts.isEmpty());
            }
        }
    }

    @Test public void restorationWaitsForVisibilityAndRequiredConfiguration() throws Exception {
        for (String mode : new String[] { "off", "input", "speak" }) {
            try (Fixture f = new Fixture(mode, true, true)) {
                f.connect(); f.flush(); assertTrue(f.starts.isEmpty());
                f.runtime.nativeVisibility(true); f.flush();
                if (mode.equals("off")) assertTrue(f.starts.isEmpty());
                else assertTrue(f.accepted(f.start()));
            }
        }
        for (boolean configured : new boolean[] { false, true }) {
            try (Fixture f = new Fixture("speak", false, configured)) {
                f.runtime.nativeVisibility(true); f.connect(); f.flush(); assertTrue(f.starts.isEmpty());
                assertEquals("permissionRequired", f.runtime.snapshot().getString("readiness"));
                f.runtime.nativeVisibility(false); f.flush(); f.permissionGranted = true;
                f.runtime.nativeVisibility(true); f.flush();
                if (configured) assertTrue(f.accepted(f.start()));
                else {
                    assertTrue(f.starts.isEmpty());
                    assertEquals("speechConfigurationRequired", f.runtime.snapshot().getString("readiness"));
                    assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
                }
            }
        }
    }

    private static JSONObject openLink() {
        return NativeVoiceJson.object("id", UUID.randomUUID().toString(), "action", "open_url", "url", "https://store.example/item",
            "sourceThreadId", "source", "sourceTurnId", "turn", "expiresAt", System.currentTimeMillis() + 25_000);
    }

    @Test public void backgroundLinkUsesAndroidAccessEvenWithVoiceAndFloatingBarOff() throws Exception {
        checkBackgroundLink(true);
    }

    @Test public void backgroundLinkRequiresAndroidAccess() throws Exception {
        checkBackgroundLink(false);
    }

    private void checkBackgroundLink(boolean allowed) throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        org.junit.Assume.assumeTrue("Unlock the device", NativeVoiceControls.unlocked(app));
        org.junit.Assume.assumeTrue("Display over other apps must be " + (allowed ? "granted" : "denied"),
            android.provider.Settings.canDrawOverlays(app) == allowed);
        try (Fixture f = new Fixture("off", false, false)) {
            f.runtime.nativeVisibility(true);
            f.connect();
            f.runtime.nativeVisibility(false);
            f.flush();
            assertFalse(f.runtime.floatingEnabled());
            JSONObject link = openLink();
            f.take(f.polls).done(200, NativeVoiceJson.object("commands", new JSONArray().put(link)), null);
            f.take(f.polls);
            JSONObject result = f.pollBody.getJSONArray("acknowledgements").getJSONObject(0).getJSONObject("result");
            assertFalse(result.getJSONObject("state").getJSONObject("runtime").getBoolean("foreground"));
            assertEquals(allowed ? "applied" : "noop", result.getString("status"));
            assertEquals(allowed ? "handed_to_android" : "client_in_background", result.getString("reason"));
            if (allowed) {
                Intent intent = f.linkIntents.remove();
                assertEquals(link.getString("url"), intent.getDataString());
                assertEquals(java.util.Set.of(Intent.CATEGORY_BROWSABLE), intent.getCategories());
                assertEquals(Intent.FLAG_ACTIVITY_NEW_TASK, intent.getFlags());
                assertNull(intent.getPackage()); assertNull(intent.getComponent());
                assertNull(intent.getExtras()); assertNull(intent.getSelector());
            }
            assertTrue(f.linkIntents.isEmpty());
            assertTrue(f.starts.isEmpty());
        }
    }

    @Test public void linkHandoffAcknowledgesAfterPauseWithAudioOffAndSkipsSecondLink() throws Exception {
        try (Fixture f = new Fixture("off", false, false)) {
            f.runtime.nativeVisibility(true); f.connect();
            NativeVoiceHttp.Result poll = f.take(f.polls);
            assertTrue(f.registrations.get(0).getJSONObject("capabilities").getBoolean("openUrl"));
            BlockingQueue<String> launches = new LinkedBlockingQueue<>();
            InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> f.runtime.links.visibility(url -> {
                assertSame(Looper.getMainLooper(), Looper.myLooper());
                launches.add(url);
                f.runtime.nativeVisibility(false);
                return NativeClientLinks.Result.OPENED;
            }, true));
            JSONObject first = openLink(), second = openLink();
            poll.done(200, NativeVoiceJson.object("commands", new JSONArray().put(first).put(second)), null);
            f.take(f.polls);
            JSONArray acks = f.pollBody.getJSONArray("acknowledgements");
            assertEquals(2, acks.length());
            assertEquals(first.getString("id"), acks.getJSONObject(0).getString("id"));
            JSONObject result = acks.getJSONObject(0).getJSONObject("result");
            assertEquals("applied", result.getString("status"));
            assertEquals("handed_to_android", result.getString("reason"));
            assertFalse(result.getJSONObject("state").getJSONObject("runtime").getBoolean("foreground"));
            assertEquals(second.getString("id"), acks.getJSONObject(1).getString("id"));
            assertEquals("noop", acks.getJSONObject(1).getJSONObject("result").getString("status"));
            assertEquals(first.getString("url"), launches.remove());
            f.runtime.nativeVisibility(true); f.flush();
            assertTrue(launches.isEmpty()); assertTrue(f.starts.isEmpty());
        }
    }

    @Test public void returningToForegroundDoesNotReviveEitherLinkInOnePoll() throws Exception {
        try (Fixture f = new Fixture("off", false, false)) {
            f.runtime.nativeVisibility(true); f.connect();
            AtomicBoolean launched = new AtomicBoolean();
            NativeClientLinks.Host host = url -> { launched.set(true); return NativeClientLinks.Result.OPENED; };
            InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> f.runtime.links.visibility(host, true));
            try (MainBlock block = new MainBlock()) {
                new Handler(Looper.getMainLooper()).post(() -> {
                    f.runtime.links.visibility(host, false);
                    f.runtime.links.visibility(host, true);
                });
                f.take(f.polls).done(200, NativeVoiceJson.object("commands", new JSONArray().put(openLink()).put(openLink())), null);
                f.ownerBarrier();
            }
            f.take(f.polls);
            JSONArray acks = f.pollBody.getJSONArray("acknowledgements");
            assertEquals("client_in_background", acks.getJSONObject(0).getJSONObject("result").getString("reason"));
            assertEquals("link_batch_limit", acks.getJSONObject(1).getJSONObject("result").getString("reason"));
            assertFalse(launched.get());
        }
    }

    @Test public void disconnectRevokesLinkBeforeUiDispatchWithoutBlockingVoiceOwner() throws Exception {
        try (Fixture f = new Fixture("off", false, false)) {
            f.runtime.nativeVisibility(true); f.connect();
            AtomicBoolean launched = new AtomicBoolean();
            InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> f.runtime.links.visibility(url -> {
                launched.set(true); return NativeClientLinks.Result.OPENED;
            }, true));
            try (MainBlock block = new MainBlock()) {
                f.take(f.polls).done(200, NativeVoiceJson.object("commands", new JSONArray().put(openLink())), null);
                f.ownerBarrier();
                assertTrue(f.polls.isEmpty());
                Reply reply = new Reply();
                f.runtime.command("disconnect", new JSONObject(), false, reply); reply.await();
            }
            f.flush(); assertFalse(launched.get()); assertTrue(f.polls.isEmpty());
        }
    }

    @Test public void backgroundClientListenNeverColdStartsVoiceOrQueuesRecognitionForResume() throws Exception {
        for (String mode : new String[] { "off", "input", "speak" }) {
            try (Fixture f = new Fixture(mode, true, true)) {
                f.connect(); f.flush();
                JSONObject command = NativeVoiceJson.object("id", "background-listen", "action", "switch_thread",
                    "sourceThreadId", "source", "sourceTurnId", "turn", "threadId", "destination", "listen", true,
                    "expiresAt", System.currentTimeMillis() + 60000);
                JSONObject result = f.clientCommand(command); f.flush();
                assertEquals("noop", result.getString("status"));
                assertEquals(mode.equals("off") ? "voice_off" : "voice_not_ready", result.getString("reason"));
                assertTrue("An agent cannot cold-start the microphone service", f.starts.isEmpty());
                assertTrue(f.runtime.snapshot().isNull("active"));
                assertEquals(mode, f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
                f.runtime.nativeVisibility(true); f.flush();
                if (mode.equals("off")) assertTrue(f.starts.isEmpty());
                else assertTrue(f.accepted(f.start()));
                NativeVoiceJson.put(command, "action", "turn_settled"); NativeVoiceJson.put(command, "replyEventId", null); NativeVoiceJson.put(command, "replyStreamIds", new org.json.JSONArray());
                assertEquals("superseded", f.clientCommand(command).getString("reason"));
                assertTrue("Restoring a saved mode must not replay the rejected recognition", f.runtime.snapshot().isNull("active"));
            }
        }
    }

    @Test public void pauseOffAndProfileChangeInvalidateQueuedStarts() throws Exception {
        for (String action : new String[] { "pause", "off", "profile" }) {
            try (Fixture f = new Fixture("speak", true, true)) {
                f.connect();
                try (MainBlock blocked = new MainBlock()) {
                    f.runtime.nativeVisibility(true); f.ownerBarrier();
                    assertFalse(f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
                    if (action.equals("pause")) { f.runtime.nativeVisibility(false); f.ownerBarrier(); }
                    else if (action.equals("off")) f.updateMode("off");
                    else {
                        Reply other = f.beginConnection(f.otherProfile);
                        f.authenticate(); f.session(); other.await();
                    }
                }
                f.flush();
                if (action.equals("profile")) {
                    Intent current = f.start(); assertTrue(f.accepted(current));
                    assertEquals(f.runtime.snapshot().getLong("connectionGeneration"), current.getLongExtra("voiceGeneration", -1));
                    assertTrue("Only the new profile can launch voice", f.starts.isEmpty());
                    continue;
                }
                assertTrue("An obsolete start reached Android: " + action, f.starts.isEmpty());
                if (action.equals("pause")) {
                    assertEquals("needsResume", f.runtime.snapshot().getString("readiness"));
                    f.runtime.nativeVisibility(true); assertTrue(f.accepted(f.start()));
                } else assertEquals("off", f.runtime.snapshot().getString("readiness"));
            }
        }
    }

    @Test public void failedStartCanRetryWithoutAcceptingStaleCallbacks() throws Exception {
        try (Fixture f = new Fixture("speak", true, true)) {
            f.runtime.nativeVisibility(true); f.connect(); Intent first = f.start();
            f.fail(first); f.flush();
            assertTrue(f.runtime.snapshot().getJSONObject("actions").getBoolean("canResume"));
            f.runtime.nativeVisibility(true); f.flush(); assertTrue(f.starts.isEmpty());
            f.updateMode("speak"); Intent retry = f.start();
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            assertNotEquals(first.getStringExtra("voiceStartId"), retry.getStringExtra("voiceStartId"));
            assertFalse(f.accepted(first)); assertTrue(f.accepted(retry));
            f.fail(first); f.flush(); assertTrue(f.accepted(retry));
            assertEquals("starting", f.runtime.snapshot().getString("phase"));
            f.updateMode("off"); assertFalse(f.accepted(retry));
            f.runtime.deferSessionStart(retry.getLongExtra("voiceGeneration", -1), retry.getStringExtra("voiceStartId"));
            f.flush(); assertTrue(f.starts.isEmpty()); assertEquals("off", f.runtime.snapshot().getString("readiness"));
        }
    }

    @Test public void oldAuthenticationCannotRestoreVoiceIntoAnotherProfile() throws Exception {
        try (Fixture f = new Fixture("speak", true, true)) {
            f.runtime.nativeVisibility(true);
            Reply old = f.beginConnection(f.profile);
            NativeVoiceHttp.Result oldAuth = f.take(f.auth);
            Reply current = f.beginConnection(f.otherProfile);
            f.authenticate(); f.session(); current.await();
            oldAuth.done(200, f.authenticated(), null);
            assertEquals("connection_changed", old.failure()); f.flush();
            assertEquals(f.otherProfile, f.runtime.snapshot().getString("profileId"));
            Intent start = f.start(); assertTrue(f.accepted(start));
            assertEquals(f.runtime.snapshot().getLong("connectionGeneration"), start.getLongExtra("voiceGeneration", -1));
            assertTrue(f.starts.isEmpty()); assertTrue(f.sessions.isEmpty());
        }
    }

    @Test public void ordinaryEnableAndResumeWithExistingPermissionsRepairStaleHiddenVisibility() throws Exception {
        for (String mode : new String[] { "off", "speak" }) {
            try (Fixture f = new Fixture(mode, true, true); ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
                f.connect(); f.runtime.nativeVisibility(false); f.flush();
                long generation = f.runtime.snapshot().getLong("connectionGeneration");
                scenario.onActivity(activity -> assertTrue(NativeVoicePlugin.reconcileUserActionVisibility(activity, f.runtime, generation)));
                f.updateMode("speak");
                assertTrue(f.accepted(f.start())); f.flush();
                assertTrue("Visibility reconciliation and the mode write must share one start", f.starts.isEmpty());
                assertEquals("starting", f.runtime.snapshot().getString("phase"));
                assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            }
        }
    }

    @Test public void ordinaryEnableFromPausedOrStoppedActivityRevokesStaleVisibleState() throws Exception {
        for (Lifecycle.State lifecycle : new Lifecycle.State[] { Lifecycle.State.STARTED, Lifecycle.State.CREATED }) {
            try (Fixture f = new Fixture("off", true, true); ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
                f.connect(); scenario.moveToState(lifecycle);
                f.runtime.nativeVisibility(true); f.flush();
                long generation = f.runtime.snapshot().getLong("connectionGeneration");
                scenario.onActivity(activity -> assertTrue(NativeVoicePlugin.reconcileUserActionVisibility(activity, f.runtime, generation)));
                Reply reply = new Reply(); f.runtime.command("updateSettings", NativeVoiceJson.object("expectedRevision", 1,
                    "patch", NativeVoiceJson.object("audioMode", "speak")), true, reply);
                assertEquals("resume_from_visible_app", reply.failure()); f.flush();
                assertTrue("An inactive activity cannot start voice", f.starts.isEmpty());
                assertEquals("speak", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
            }
        }
    }

    @Test public void staleOrdinaryEnableCannotReconcileANewerConnectionsVisibility() throws Exception {
        try (Fixture f = new Fixture("off", true, true); ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            f.connect(); f.runtime.nativeVisibility(false); f.flush();
            long generation = f.runtime.snapshot().getLong("connectionGeneration");
            scenario.onActivity(activity -> assertFalse(NativeVoicePlugin.reconcileUserActionVisibility(activity, f.runtime, generation - 1)));
            Reply reply = new Reply(); f.runtime.command("updateSettings", NativeVoiceJson.object("expectedRevision", 1,
                "patch", NativeVoiceJson.object("audioMode", "speak")), true, generation - 1, reply);
            assertEquals("connection_changed", reply.failure()); f.flush();
            assertEquals("off", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
            Reply current = new Reply(); f.runtime.command("updateSettings", NativeVoiceJson.object("expectedRevision", 1,
                "patch", NativeVoiceJson.object("audioMode", "speak")), true, generation, current);
            assertEquals("resume_from_visible_app", current.failure()); f.flush();
            assertTrue(f.starts.isEmpty());
        }
    }

    @Test public void permissionResultBeforeResumeStartsTheFirstEnable() throws Exception {
        try (Fixture f = new Fixture("off", true, true); ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            f.runtime.nativeVisibility(true); f.connect(); f.flush();
            // A permission dialog covers the activity: it is paused but still STARTED when Android returns the result.
            scenario.moveToState(Lifecycle.State.STARTED);
            f.runtime.nativeVisibility(false); f.flush();
            // The plugin's permission callback path, before it queues the user-initiated enable.
            scenario.onActivity(activity -> NativeVoicePlugin.markVisibleForPermissionResult(activity, f.runtime));
            f.updateMode("speak");
            assertTrue(f.accepted(f.start()));
            assertEquals(0, f.runtime.snapshot().getJSONArray("errors").length());
            // A stopped activity is not visible, so a late result cannot authorize a foreground start.
            scenario.moveToState(Lifecycle.State.CREATED);
            AtomicBoolean visible = new AtomicBoolean(true);
            scenario.onActivity(activity -> visible.set(NativeVoicePlugin.visibleForPermissionResult(activity)));
            assertFalse(visible.get());
        }
    }

    @Test public void enableWithoutVisibilityIsRejectedButPersisted() throws Exception {
        try (Fixture f = new Fixture("off", true, true)) {
            f.connect(); f.flush();
            Reply reply = new Reply(); f.runtime.command("updateSettings", NativeVoiceJson.object("expectedRevision", 1,
                "patch", NativeVoiceJson.object("audioMode", "speak")), true, reply);
            assertEquals("resume_from_visible_app", reply.failure()); f.flush();
            assertTrue(f.starts.isEmpty()); assertEquals("speak", f.runtime.snapshot().getJSONObject("settings").getString("audioMode"));
        }
    }

    @Test public void corruptSettingsAreQuarantinedAndTheConnectionContinues() throws Exception {
        try (Fixture f = new Fixture("speak", true, true)) {
            String binding = NativeVoiceStore.binding(f.profile, f.origin, Fixture.IDENTITY);
            byte[] garbage = new byte[64]; garbage[0] = 1;
            Files.write(new File(f.store.directory(NativeVoiceStore.DEVICE_BINDING), NativeVoiceStore.PREFERENCES_RECORD + ".enc").toPath(), garbage);
            f.runtime.nativeVisibility(true); f.connect(); f.flush();
            JSONObject state = f.runtime.snapshot();
            assertEquals("off", state.getJSONObject("settings").getString("audioMode")); assertFalse(state.isNull("originClientId"));
            assertEquals("voice_settings_reset", state.getJSONArray("errors").getJSONObject(0).getString("code"));
            assertTrue(new File(f.store.directory(NativeVoiceStore.DEVICE_BINDING), NativeVoiceStore.PREFERENCES_RECORD + ".corrupt").exists()); assertTrue(f.starts.isEmpty());
        }
    }

    @Test public void connectionFailuresReportConnectivitySeparatelyFromPairing() throws Exception {
        for (int status : new int[] { 0, 401, 503 }) {
            try (Fixture f = new Fixture("speak", true, true)) {
                Reply reply = f.beginConnection(f.profile);
                f.take(f.auth).done(status, null, status == 0 ? "network_unavailable" : null);
                assertEquals(status == 401 ? "authentication_required" : "connection_unavailable", reply.failure());
                f.flush(); assertEquals("error", f.runtime.snapshot().getString("readiness"));
            }
        }
    }

    @Test public void clientSettingsPublishPersistedStateWhenMicrophoneStartIsBlocked() throws Exception {
        try (Fixture f = new Fixture("off", false, true)) {
            f.runtime.nativeVisibility(true); f.connect();
            long revision = f.runtime.snapshot().getLong("settingsRevision");
            JSONObject command = NativeVoiceJson.object("id", "settings", "action", "settings.update", "sourceThreadId", "source",
                "sourceTurnId", "turn", "expiresAt", System.currentTimeMillis() + 60000, "expectedRevision", revision,
                "threadTitle", null, "patch", NativeVoiceJson.object("audioMode", "input", "voiceThreadId", UUID.randomUUID().toString()));
            JSONObject result = f.clientCommand(command);
            assertEquals("applied", result.getString("status"));
            assertEquals("microphone_permission_required", result.getString("reason"));
            JSONObject state = f.runtime.snapshot();
            assertEquals(revision + 1, state.getLong("settingsRevision"));
            assertEquals("input", state.getJSONObject("settings").getString("audioMode"));
            assertTrue(state.getJSONObject("settings").isNull("voiceThreadTitle"));
        }
    }

    @Test public void clientSettlementTreatsPlatformJsonNullAsNoPlaybackEvent() throws Exception {
        NativeClientActionQueue queue = new NativeClientActionQueue();
        Object navigation = new Object();
        JSONObject command = new JSONObject("{\"id\":\"action\",\"action\":\"switch_thread\",\"sourceThreadId\":\"source\",\"sourceTurnId\":\"turn\",\"replyEventId\":null,\"expiresAt\":120000}");
        queue.stage(command, navigation, false, 0);
        queue.settle("action", "source", "turn", NativeVoiceJson.nullableString(command, "replyEventId", 128), null, 120000);
        assertEquals(1, queue.takeReady(1, true, "stream", false, null, null, navigation, id -> false).size());
    }

    @Test public void clientPollRefreshesSessionAndResumesIdentityAfterCsrfRejection() throws Exception {
        try (Fixture f = new Fixture("off", false, true)) {
            f.connect();
            String id = f.runtime.snapshot().getString("originClientId");
            f.take(f.polls).done(403, NativeVoiceJson.object("error", NativeVoiceJson.object("code", "csrf_token_invalid")), null);
            f.take(f.sessions).done(200, NativeVoiceJson.object("clientProtocolVersion", BuildConfig.SEDES_CLIENT_PROTOCOL_VERSION, "csrfToken", "restarted-server"), null);
            f.take(f.polls); f.flush();
            assertEquals(id, f.runtime.snapshot().getString("originClientId"));
            assertFalse(f.runtime.snapshot().isNull("clientConnectionToken"));
            assertEquals("startup-registered-resume-token-value", f.registrations.get(1).getString("resumeToken"));
            assertEquals("restarted-server", f.runtime.clientCsrf());
        }
    }

    @Test public void webViewReattachmentDuringControlGapPreservesTheVoiceBinding() throws Exception {
        try (Fixture f = new Fixture("off", false, true)) {
            f.connect();
            long generation = f.runtime.snapshot().getLong("connectionGeneration");
            String id = f.runtime.snapshot().getString("originClientId");
            f.take(f.polls).done(503, null, "network_unavailable"); f.flush();
            f.beginConnection(f.profile).await();
            assertEquals(generation, f.runtime.snapshot().getLong("connectionGeneration"));
            assertEquals(id, f.runtime.snapshot().getString("originClientId"));
            assertTrue("Reattachment does not reauthenticate or disconnect voice", f.auth.isEmpty());
            f.session(); f.take(f.polls); f.flush();
            assertFalse(f.runtime.snapshot().isNull("clientConnectionToken"));
            assertEquals(id, f.runtime.snapshot().getString("originClientId"));
        }
    }

    @Test public void onlyExplicitReconnectReclaimsAReplacedNativeClient() throws Exception {
        try (Fixture f = new Fixture("off", false, true)) {
            f.connect(); long generation = f.runtime.snapshot().getLong("connectionGeneration");
            f.take(f.polls).done(409, NativeVoiceJson.object("error", NativeVoiceJson.object("code", "conflict")), null); f.flush();
            f.beginConnection(f.profile).await();
            assertTrue(f.sessions.isEmpty()); assertTrue(f.runtime.snapshot().isNull("clientConnectionToken"));
            Reply reply = new Reply(); f.runtime.command("setConnection", NativeVoiceJson.object("profileId", f.profile,
                "serverOrigin", f.origin, "identity", Fixture.IDENTITY, "reconnect", true), false, reply); reply.await();
            f.session(); f.take(f.polls); f.flush();
            assertEquals(generation, f.runtime.snapshot().getLong("connectionGeneration"));
            assertFalse(f.runtime.snapshot().isNull("clientConnectionToken"));
            assertFalse(f.registrations.get(1).has("resumeToken"));
        }
    }

    private static final class Reply implements NativeVoiceRuntime.Reply {
        final CountDownLatch done = new CountDownLatch(1);
        String failure;
        public void done(JSONObject value) { done.countDown(); }
        public void failed(String code, String message) { failure = code; done.countDown(); }
        String failure() throws Exception { assertTrue(done.await(10, TimeUnit.SECONDS)); return failure; }
        void await() throws Exception { assertNull(failure()); }
    }
    private static final class MainBlock implements AutoCloseable {
        final CountDownLatch release = new CountDownLatch(1);
        MainBlock() throws Exception {
            CountDownLatch entered = new CountDownLatch(1);
            new Handler(Looper.getMainLooper()).post(() -> {
                entered.countDown();
                try { release.await(10, TimeUnit.SECONDS); } catch (InterruptedException error) { Thread.currentThread().interrupt(); }
            });
            assertTrue(entered.await(10, TimeUnit.SECONDS));
        }
        public void close() { release.countDown(); }
    }
    private static final class Fixture implements AutoCloseable {
        static final String IDENTITY = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        final String profile = "voice-startup-" + UUID.randomUUID(), otherProfile = "voice-startup-" + UUID.randomUUID();
        final String origin = "http://127.0.0.1:65124";
        volatile boolean permissionGranted;
        final NativeVoiceTestContext installation = new NativeVoiceTestContext();
        final BlockingQueue<Intent> linkIntents = new LinkedBlockingQueue<>();
        final Context context = new ContextWrapper(installation) {
            @Override public Context getApplicationContext() { return this; }
            @Override public void startActivity(Intent intent) {
                assertSame(Looper.getMainLooper(), Looper.myLooper());
                assertEquals(Intent.ACTION_VIEW, intent.getAction());
                linkIntents.add(intent);
            }
            @Override public int checkPermission(String permission, int pid, int uid) {
                return Manifest.permission.RECORD_AUDIO.equals(permission) ? microphonePermission() : super.checkPermission(permission, pid, uid);
            }
            @Override public int checkSelfPermission(String permission) {
                return Manifest.permission.RECORD_AUDIO.equals(permission) ? microphonePermission() : super.checkSelfPermission(permission);
            }
            private int microphonePermission() { return permissionGranted ? PackageManager.PERMISSION_GRANTED : PackageManager.PERMISSION_DENIED; }
        };
        final NativeVoiceRuntime runtime;
        final NativeVoiceStore store;
        final Handler owner;
        final BlockingQueue<NativeVoiceHttp.Result> auth = new LinkedBlockingQueue<>(), sessions = new LinkedBlockingQueue<>();
        final BlockingQueue<NativeVoiceHttp.Result> polls = new LinkedBlockingQueue<>();
        volatile JSONObject pollBody;
        final java.util.List<JSONObject> registrations = new java.util.concurrent.CopyOnWriteArrayList<>();
        final String clientId = UUID.randomUUID().toString();
        final BlockingQueue<Intent> starts = new LinkedBlockingQueue<>();
        Fixture(String mode, boolean permission, boolean configured) throws Exception {
            this(mode, permission, configured, "http://127.0.0.1:65125/v1");
        }
        Fixture(String mode, boolean permission, boolean configured, String endpoint) throws Exception {
            permissionGranted = permission;
            Constructor<NativeVoiceRuntime> constructor = NativeVoiceRuntime.class.getDeclaredConstructor(Context.class);
            constructor.setAccessible(true); runtime = constructor.newInstance(context);
            Field field = NativeVoiceRuntime.class.getDeclaredField("handler"); field.setAccessible(true); owner = (Handler) field.get(runtime);
            store = new NativeVoiceStore(context);
            store.settings(NativeVoiceStore.binding(profile, origin, IDENTITY), NativeVoiceSettings.defaults().patch(0,
                NativeVoiceJson.object("audioMode", mode, "speechProvider", "server", "speechEndpoint", configured ? endpoint : "",
                    "sttModel", "parakeet-local", "ttsModel", "kokoro-local", "ttsVoice", "af_heart")));
            if (configured) new SpeechCredentialStore(context).setCredential("server", endpoint, "fixture-startup-token");
            runtime.setTestSessionStarter(intent -> starts.add(intent));
            NativeVoiceHttp.setTestTransport(new NativeVoiceHttp.TestTransport() {
                public boolean before(String method, String path, JSONObject body, NativeVoiceHttp.Result result) {
                    if (method.equals("GET") && path.equals("/api/auth/status")) auth.add(result);
                    else if (method.equals("GET") && path.equals("/api/application/session")) sessions.add(result);
                    else if (path.equals("/api/client-registration")) {
                        registrations.add(body);
                        result.done(200, NativeVoiceJson.object("clientId", clientId, "connectionToken", "startup-registered-connection-token", "resumeToken", "startup-registered-resume-token-value"), null);
                    }
                    else if (path.equals("/api/client-controls/poll")) { pollBody = body; polls.add(result); }
                    else throw new AssertionError("Unexpected startup request: " + method + " " + path);
                    return true;
                }
                public boolean after(String method, String path, JSONObject body, int status, JSONObject response, NativeVoiceHttp.Result result) { return false; }
            });
        }
        Reply beginConnection(String selectedProfile) { return beginConnection(selectedProfile, origin, IDENTITY); }
        Reply beginConnection(String selectedProfile, String selectedOrigin, String selectedIdentity) {
            Reply reply = new Reply(); runtime.command("setConnection", NativeVoiceJson.object("profileId", selectedProfile,
                "serverOrigin", selectedOrigin, "identity", selectedIdentity), false, reply); return reply;
        }
        void connect() throws Exception { Reply reply = beginConnection(profile); authenticate(); session(); reply.await(); ownerBarrier(); }
        JSONObject clientCommand(JSONObject command) throws Exception {
            BlockingQueue<JSONObject> results = new LinkedBlockingQueue<>();
            owner.post(() -> results.add(runtime.clientCommand(command))); return take(results);
        }
        JSONObject authenticated() { return NativeVoiceJson.object("required", true, "authenticated", true, "navigationNamespace", IDENTITY); }
        void authenticate() throws Exception { take(auth).done(200, authenticated(), null); }
        void session() throws Exception { take(sessions).done(200, NativeVoiceJson.object("clientProtocolVersion", BuildConfig.SEDES_CLIENT_PROTOCOL_VERSION, "csrfToken", "startup-test"), null); }
        void updateMode(String mode) throws Exception {
            Reply reply = new Reply(); runtime.command("updateSettings", NativeVoiceJson.object("expectedRevision", runtime.snapshot().getLong("settingsRevision"),
                "patch", NativeVoiceJson.object("audioMode", mode)), true, reply); reply.await();
        }
        boolean accepted(Intent start) { return runtime.acceptsSessionStart(start.getLongExtra("voiceGeneration", -1), start.getStringExtra("voiceStartId")); }
        void fail(Intent start) { runtime.startFailed(start.getLongExtra("voiceGeneration", -1), start.getStringExtra("voiceStartId")); }
        Intent start() throws Exception { return take(starts); }
        <T> T take(BlockingQueue<T> queue) throws Exception { T value = queue.poll(10, TimeUnit.SECONDS); assertNotNull("Expected startup callback", value); return value; }
        void ownerBarrier() throws Exception { CountDownLatch done = new CountDownLatch(1); owner.post(done::countDown); assertTrue(done.await(10, TimeUnit.SECONDS)); }
        void flush() throws Exception {
            ownerBarrier(); InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {});
            ownerBarrier(); InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {});
        }
        public void close() throws Exception {
            try { Reply reply = new Reply(); runtime.command("disconnect", new JSONObject(), false, reply); reply.await(); flush(); }
            finally {
                NativeVoiceHttp.setTestTransport(null); runtime.setTestSessionStarter(null); owner.getLooper().quitSafely();
                for (String selected : new String[] { profile, otherProfile }) {
                    new ClientCredentialStore(context).removeProfileCredentials(selected);

                    store.removeProfile(selected);
                    assertFalse(store.directory(NativeVoiceStore.binding(selected, origin, IDENTITY)).exists());
                }
                installation.close();
            }
        }
    }
}
