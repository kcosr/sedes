package dev.sedes.local;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.junit.Test;

/** Exercise the real handler/main handoff with deterministic queues and a frame-free media fake. */
public final class NativeRealtimeCameraControlTest {
    private static final class Preview implements NativeRealtimeCamera.Preview {
        final BooleanSupplier visible;
        final NativeRealtimeCamera.Listener listener;
        int starts;
        boolean stopped;

        Preview(BooleanSupplier visible, NativeRealtimeCamera.Listener listener) {
            this.visible = visible;
            this.listener = listener;
        }

        @Override public void share() {
            assertFalse(stopped);
            assertTrue(visible.getAsBoolean());
            starts++;
        }
        @Override public void stop() { stopped = true; }
    }

    private static final class Call implements NativeRealtimeCameraControl.Owner, NativeRealtimeCameraSession.Listener {
        final ArrayDeque<Runnable> owner = new ArrayDeque<>(), main = new ArrayDeque<>();
        final ArrayList<String> events = new ArrayList<>();
        final ArrayList<NativeRealtimeCameraControl.Change> sent = new ArrayList<>();
        final ArrayList<Consumer<Boolean>> replies = new ArrayList<>();
        long now = 1_000;
        boolean registered = true, senderAvailable = true, visible = true;
        final NativeRealtimeCameraControl control;
        NativeRealtimeCameraSession panel;
        Preview preview;

        Call() {
            control = new NativeRealtimeCameraControl(this, owner::add, main::add, () -> now);
        }

        @Override public boolean current() { return registered && senderAvailable; }
        @Override public void signal(NativeRealtimeCameraControl.Change change, Consumer<Boolean> response) {
            sent.add(change);
            replies.add(response);
        }
        @Override public void sharing(boolean value, long at) { events.add((value ? "start@" : "stop@") + at); }
        @Override public void mute(boolean muted) { control.muted(muted); }
        @Override public void end() { events.add("end"); }
        @Override public void changed() { events.add("changed"); }
        @Override public void ready() { events.add("preview"); }
        @Override public void attached() { events.add("attached"); }
        @Override public void sharing() { events.add("sharing"); }
        @Override public void failed(String code) { events.add(code); }
        @Override public void closed() { events.add("closed"); }

        void drain() {
            while (!owner.isEmpty() || !main.isEmpty()) {
                while (!owner.isEmpty()) owner.remove().run();
                while (!main.isEmpty()) main.remove().run();
            }
        }

        void heartbeat(boolean ready, long pauseRevision) {
            control.heartbeat(new NativeRealtimeCameraControl.Readiness(ready, pauseRevision), now + 15_000);
        }

        void open() {
            panel = control.open((renderer, front, visible, listener) -> preview = new Preview(visible, listener));
            panel.listen(this);
        }

        void preview() {
            panel.preview(null, false, () -> visible);
            preview.listener.ready();
            drain();
        }

        void request() {
            heartbeat(true, 1);
            open();
            preview();
            panel.share();
            drain();
        }

        void confirm() {
            replies.get(replies.size() - 1).accept(true);
            preview.listener.attached();
            preview.listener.sharing();
            drain();
        }

        void enterPictureInPicture() {
            request();
            confirm();
            panel.setPictureInPicture(true);
        }
    }

    @Test public void standbyShareRequiresNegotiationExplicitShareAndServerConfirmation() {
        Call call = new Call();
        assertThrows(IllegalStateException.class, call::open);
        call.heartbeat(false, 0);
        call.open();
        call.preview();
        assertEquals(List.of("preview"), call.events);
        assertTrue(call.sent.isEmpty());
        call.panel.share();
        call.panel.share();
        call.drain();
        assertEquals(List.of(new NativeRealtimeCameraControl.Change(1, 0, true)), call.sent);
        assertEquals(0, call.preview.starts);
        call.heartbeat(false, 0);
        call.replies.get(0).accept(true);
        assertEquals(1, call.preview.starts);
        assertEquals(List.of("preview"), call.events);
        call.now = 2_000;
        call.preview.listener.attached();
        call.preview.listener.sharing();
        call.now = 3_000;
        call.drain();
        assertEquals(List.of("preview", "start@2000", "attached", "sharing"), call.events);
        call.panel.setPictureInPicture(true);
        call.heartbeat(false, 0);
        call.control.closePanelOnNavigation();
        assertTrue(call.panel.valid());
        call.panel.mute(true);
        call.drain();
        assertTrue(call.panel.muted());
        assertTrue(call.preview.visible.getAsBoolean());
        call.panel.stop();
        assertTrue(call.preview.stopped);
        call.now = 4_000;
        call.drain();
        assertTrue(call.events.contains("stop@3000"));
        assertEquals(new NativeRealtimeCameraControl.Change(2, 0, false), call.sent.get(1));
    }

    @Test public void aConfirmedPictureInPictureShareSurvivesNavigationButNotAnExplicitClose() {
        Call call = new Call();
        call.enterPictureInPicture();
        call.control.closePanelOnNavigation();
        assertTrue(call.panel.valid());
        assertTrue(call.preview.visible.getAsBoolean());
        assertThrows(IllegalStateException.class, call::open);
        assertEquals(1, call.sent.size());

        call.control.closePanel();
        assertFalse(call.panel.valid());
        assertTrue(call.preview.stopped);
        call.drain();
        assertTrue(call.events.contains("closed"));
        assertEquals(new NativeRealtimeCameraControl.Change(2, 1, false), call.sent.get(1));
    }

    @Test public void markingAnAttachedTrackBeforeConfirmationCannotExemptItFromNavigation() {
        Call call = new Call();
        call.request();
        call.replies.get(0).accept(true);
        call.preview.listener.attached();
        call.drain();
        call.panel.setPictureInPicture(true);
        call.preview.listener.sharing();
        call.drain();
        call.control.closePanelOnNavigation();
        assertTrue(call.preview.stopped);
        assertFalse(call.panel.valid());
    }

    @Test public void leavingPictureInPictureOrReplacingAShareRestoresNavigationCleanup() {
        for (boolean replace : new boolean[] { false, true }) {
            Call call = new Call();
            call.enterPictureInPicture();
            if (replace) {
                call.panel.stop();
                call.preview();
                call.panel.share();
                call.drain();
                call.confirm();
            } else call.panel.setPictureInPicture(false);
            assertTrue(call.preview.visible.getAsBoolean());
            call.control.closePanelOnNavigation();
            assertTrue(call.preview.stopped);
            assertFalse(call.panel.valid());
        }
    }

    @Test public void pictureInPictureStillEndsOnStandbyLeaseLossOrTeardown() {
        for (String reason : List.of("standby", "lease", "teardown")) {
            Call call = new Call();
            call.enterPictureInPicture();
            switch (reason) {
                case "standby" -> call.heartbeat(false, 2);
                case "lease" -> call.now += 15_000;
                case "teardown" -> call.control.unavailable();
            }
            assertFalse(reason, call.preview.visible.getAsBoolean());
            call.control.closePanelOnNavigation();
            assertTrue(reason, call.preview.stopped);
            assertFalse(reason, call.panel.valid());
            call.drain();
            assertTrue(reason, call.events.contains("stop@" + call.now));
        }
    }

    @Test public void stopDuringAuthorizationFencesALateGrantAndRetriesOnlyTheOutstandingStop() {
        Call call = new Call();
        call.request();
        Preview first = call.preview;
        call.panel.stop();
        assertTrue(first.stopped);
        call.replies.get(0).accept(true);
        call.drain();
        assertEquals(0, first.starts);
        assertEquals(new NativeRealtimeCameraControl.Change(2, 1, false), call.sent.get(1));
        call.heartbeat(true, 1);
        assertEquals(2, call.sent.size());
        call.replies.get(1).accept(false);
        call.heartbeat(true, 1);
        assertEquals(call.sent.get(1), call.sent.get(2));
        call.preview();
        call.panel.share();
        call.drain();
        assertEquals(new NativeRealtimeCameraControl.Change(3, 1, true), call.sent.get(3));
        call.replies.get(2).accept(false);
        call.replies.get(3).accept(true);
        first.listener.failed("late");
        first.listener.attached();
        first.listener.sharing();
        call.heartbeat(true, 1);
        call.drain();
        assertEquals(4, call.sent.size());
        assertEquals(1, call.preview.starts);
        assertEquals(List.of("preview", "preview"), call.events);
    }

    @Test public void firstWakeKeepsTheSameGrantBeforeDuringAndAfterAuthorization() {
        for (String wake : List.of("queued", "authorizing", "attached")) {
            Call call = new Call();
            call.heartbeat(false, 2);
            call.open();
            call.preview();
            call.panel.share();
            if (wake.equals("queued")) call.heartbeat(true, 2);
            call.drain();
            assertEquals(List.of(new NativeRealtimeCameraControl.Change(1, 2, true)), call.sent);
            if (wake.equals("authorizing")) call.heartbeat(true, 2);
            assertEquals(0, call.preview.starts);
            call.confirm();
            if (wake.equals("attached")) call.heartbeat(true, 2);
            call.drain();
            assertTrue(call.panel.valid());
            assertTrue(call.preview.visible.getAsBoolean());
            assertEquals(1, call.preview.starts);
            assertEquals(1, call.sent.size());
            assertTrue(call.events.contains("sharing"));
        }
    }

    @Test public void pauseInvalidatesEvenAnUnfinishedPermissionPromptOrQueuedShare() {
        for (String step : List.of("permission", "preview", "queued")) {
            Call call = new Call();
            call.heartbeat(false, 0);
            call.open();
            if (!step.equals("permission")) call.panel.preview(null, false, () -> true);
            if (step.equals("queued")) {
                call.preview.listener.ready();
                call.drain();
                call.panel.share();
            }
            call.heartbeat(true, 1);
            assertFalse(call.panel.valid());
            if (call.preview != null) {
                assertTrue(call.preview.stopped);
                call.preview.listener.ready();
            }
            call.drain();
            assertTrue(call.sent.isEmpty());
            assertTrue(call.events.contains("realtime_camera_standby"));
            call.open();
            call.preview();
            call.panel.share();
            call.drain();
            assertEquals(List.of(new NativeRealtimeCameraControl.Change(1, 1, true)), call.sent);
        }
    }

    @Test public void leaseExpiryClosesTheFrameGateBeforeTheVoiceHandlerRuns() {
        Call call = new Call();
        call.request();
        call.replies.get(0).accept(true);
        call.preview.listener.attached();
        call.drain();
        assertTrue(call.preview.visible.getAsBoolean());
        call.now += 15_000;
        assertFalse(call.preview.visible.getAsBoolean());
        assertFalse(call.panel.valid());
        call.control.unavailable();
        call.drain();
        assertTrue(call.preview.stopped);
        assertTrue(call.events.contains("closed"));
    }

    @Test public void retiringTheLocalSenderStillReconcilesStopUntilAProviderPause() {
        Call call = new Call();
        call.request();
        call.replies.get(0).accept(true);
        call.panel.stop();
        call.drain();
        call.senderAvailable = false;
        call.control.unavailable();
        call.replies.get(1).accept(false);
        call.heartbeat(true, 1);
        assertEquals(call.sent.get(1), call.sent.get(2));
        assertFalse(call.control.available());
        call.replies.get(2).accept(false);
        call.heartbeat(false, 2);
        call.heartbeat(true, 2);
        assertEquals(3, call.sent.size());
    }

    @Test public void failedOrExpiredAuthorizationCannotStartMediaOrChangeAnotherCall() {
        for (String failure : List.of("denied", "registration", "visibility", "lease", "panel", "call")) {
            Call old = new Call();
            old.request();
            switch (failure) {
                case "registration" -> old.registered = false;
                case "visibility" -> old.visible = false;
                case "lease" -> old.now += 15_000;
                case "panel" -> old.panel.close();
                case "call" -> old.control.unavailable();
            }
            Call next = new Call();
            next.request();
            old.replies.get(0).accept(!failure.equals("denied"));
            old.drain();
            assertTrue(failure, old.preview.stopped);
            assertEquals(0, old.preview.starts);
            assertEquals(new NativeRealtimeCameraControl.Change(2, 1, false), old.sent.get(1));
            assertEquals(0, next.preview.starts);
            assertFalse(next.preview.stopped);
            assertEquals(1, next.sent.size());
        }
    }

    @Test public void everyPauseRevokesPendingAndAttachedSharesEvenAfterAMissedWake() {
        for (boolean attached : new boolean[] { false, true }) for (boolean woke : new boolean[] { false, true }) {
            Call call = new Call();
            call.request();
            if (attached) {
                call.replies.get(0).accept(true);
                call.preview.listener.attached();
                call.drain();
            }
            call.heartbeat(woke, 2);
            assertTrue(call.preview.stopped);
            if (!attached) call.replies.get(0).accept(true);
            call.drain();
            assertFalse(call.panel.valid());
            assertTrue(call.events.contains("realtime_camera_standby"));
            assertEquals(attached, call.events.contains("stop@1000"));
            assertEquals(new NativeRealtimeCameraControl.Change(2, 2, false), call.sent.get(1));
            call.replies.get(1).accept(true);
            call.heartbeat(true, 2);
            call.panel.share();
            call.drain();
            assertEquals(2, call.sent.size());
            assertEquals(attached ? 1 : 0, call.preview.starts);
        }
    }

    @Test public void rendererReplacementAndCallEndRevokeBeforeQueuedCallbacksCanRun() {
        Call call = new Call();
        call.request();
        call.replies.get(0).accept(true);
        Preview previous = call.preview;
        previous.listener.attached();
        previous.listener.sharing();
        call.preview();
        assertTrue(previous.stopped);
        assertEquals(0, call.preview.starts);
        assertEquals(List.of("preview", "preview"), call.events);
        call.panel.share();
        call.drain();
        call.replies.get(2).accept(true);
        call.panel.end();
        assertTrue(call.preview.stopped);
        assertFalse(call.panel.valid());
        call.preview.listener.ready();
        call.preview.listener.attached();
        call.drain();
        assertEquals(List.of("preview", "preview", "end", "closed"), call.events);
        assertEquals(new NativeRealtimeCameraControl.Change(4, 1, false), call.sent.get(3));
    }

    @Test public void mediaFailureAndMissingReadinessEndSharingWithoutEndingVoice() {
        for (boolean mediaFailure : new boolean[] { true, false }) {
            Call call = new Call();
            call.request();
            call.replies.get(0).accept(true);
            call.preview.listener.attached();
            call.drain();
            if (mediaFailure) call.preview.listener.failed("realtime_camera_share_failed");
            else call.control.heartbeat(null, call.now + 15_000);
            assertTrue(call.preview.stopped);
            call.drain();
            assertEquals(mediaFailure, call.panel.valid());
            assertTrue(call.events.contains(mediaFailure ? "realtime_camera_share_failed" : "closed"));
            assertTrue(call.events.contains("stop@1000"));
            assertFalse(call.events.contains("end"));
        }
    }
}
