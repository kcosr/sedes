package dev.sedes.local;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.media.AudioDeviceInfo;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public final class NativeRealtimeAudioRouteTest {
    private record Device(int id, int type) {}

    private static final Device SPEAKER = new Device(1, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER);
    private static final Device EARPIECE = new Device(2, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE);
    private static final Device A2DP = new Device(3, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP);
    private static final Device WIRED = new Device(4, AudioDeviceInfo.TYPE_WIRED_HEADSET);
    private static final Device USB = new Device(5, AudioDeviceInfo.TYPE_USB_HEADSET);
    private static final Device SCO = new Device(6, AudioDeviceInfo.TYPE_BLUETOOTH_SCO);
    private static final Device BLE = new Device(7, AudioDeviceInfo.TYPE_BLE_HEADSET);
    private static final Device HEARING_AID = new Device(8, AudioDeviceInfo.TYPE_HEARING_AID);
    private static final Device BLE_SPEAKER = new Device(9, AudioDeviceInfo.TYPE_BLE_SPEAKER);
    private static final Device USB_ADAPTER = new Device(10, AudioDeviceInfo.TYPE_USB_DEVICE);

    private final NativeRealtimeAudioRoute.CommunicationRoute<Device> route =
        new NativeRealtimeAudioRoute.CommunicationRoute<>(Device::id, Device::type);
    private final List<Device> requests = new ArrayList<>();
    private int clears;

    private long refresh(List<Device> available, Device active, long now) {
        return route.refresh(available, available, active, now, requests::add, () -> clears++);
    }

    @Test public void preservesEachActiveAvailableCallDeviceWithoutOwningTheRoute() {
        List<Device> available = List.of(SPEAKER, A2DP, WIRED, USB, SCO, BLE, HEARING_AID, BLE_SPEAKER);
        for (Device connected : List.of(WIRED, USB, SCO, BLE, HEARING_AID, BLE_SPEAKER)) {
            refresh(available, new Device(connected.id(), connected.type()), 100);
        }
        route.clear(() -> clears++);
        assertTrue(requests.isEmpty());
        assertEquals(0, clears);
    }

    @Test public void preservesConnectedUsbAdapterEvenWhenAndroidDoesNotOfferExplicitSelection() {
        List<Device> available = List.of(SPEAKER, SCO);
        route.refresh(available, List.of(SPEAKER, SCO, USB_ADAPTER), USB_ADAPTER, 100, requests::add, () -> clears++);
        route.clear(() -> clears++);
        assertTrue(requests.isEmpty());
        assertEquals(0, clears);
    }

    @Test public void triesAnAvailableHeadsetBeforeSpeakerAndRecoversFromARejectedRequest() {
        List<Device> available = List.of(SPEAKER, A2DP, SCO, USB);
        route.refresh(available, available, EARPIECE, 100, device -> {
            requests.add(device);
            return device != SCO;
        }, () -> clears++);
        assertEquals(List.of(SCO, USB), requests);
        route.clear(() -> clears++);
        assertEquals(1, clears);
    }

    @Test public void fallsBackToLoudspeakerWhenThereIsOnlyMediaBluetoothOrAHeadsetDisappears() {
        List<Device> available = List.of(A2DP, EARPIECE, SPEAKER);
        refresh(available, A2DP, 100);
        refresh(List.of(A2DP, SPEAKER, BLE), SPEAKER, 200);
        refresh(available, BLE, 300);
        refresh(available, SPEAKER, 400);
        assertEquals(List.of(SPEAKER, BLE, SPEAKER), requests);
        route.clear(() -> clears++);
        route.clear(() -> clears++);
        assertEquals(2, clears);
    }

    @Test public void requestsDefaultSpeakerExplicitlyAndClearsOnlyAnAcceptedRoute() {
        List<Device> available = List.of(SPEAKER, WIRED);
        route.refresh(available, available, SPEAKER, 100, device -> {
            requests.add(device);
            return false;
        }, () -> clears++);
        route.clear(() -> clears++);
        assertEquals(List.of(WIRED, SPEAKER), requests);
        assertEquals(0, clears);
    }

    @Test public void acceptedBluetoothSwitchTimesOutAndIsRetriedOnlyAfterReconnect() {
        List<Device> available = List.of(SPEAKER, SCO);
        long deadline = refresh(available, EARPIECE, 100);
        assertTrue(deadline > 100);
        assertEquals(deadline, refresh(available, EARPIECE, deadline - 1));
        assertEquals(List.of(SCO), requests);
        assertEquals(0, refresh(available, EARPIECE, deadline));
        assertEquals(1, clears);
        refresh(available, SPEAKER, deadline + 1);
        assertEquals(List.of(SCO, SPEAKER), requests);

        refresh(List.of(SPEAKER), SPEAKER, deadline + 2);
        assertTrue(refresh(available, SPEAKER, deadline + 3) > deadline + 3);
        assertEquals(List.of(SCO, SPEAKER, SCO), requests);
    }

    @Test public void focusReturnRetriesDisplacedBluetoothBeforeSpeaker() {
        List<Device> available = List.of(SPEAKER, BLE);
        assertEquals(0, refresh(available, BLE, 100));
        route.resetAfterInterruption();
        assertEquals(15_000, startCueDeadline(available, EARPIECE, 10_000));
        assertEquals(List.of(BLE), requests);
        assertEquals(0, startCueDeadline(available, BLE, 10_100));
        route.resetAfterInterruption();
        assertEquals(0, startCueDeadline(available, BLE, 10_200));
        assertEquals(List.of(BLE), requests);
    }

    @Test public void focusReturnReassertsDisplacedSpeakerOnce() {
        List<Device> available = List.of(SPEAKER);
        refresh(available, SPEAKER, 100);
        route.resetAfterInterruption();
        assertEquals(10_500, startCueDeadline(available, EARPIECE, 10_000));
        assertEquals(10_500, startCueDeadline(available, EARPIECE, 10_200));
        assertEquals(0, startCueDeadline(available, SPEAKER, 10_300));
        assertEquals(List.of(SPEAKER, SPEAKER), requests);
        assertEquals(1, clears);
    }

    @Test public void startCueCanUseTheAlreadyActiveSpeakerImmediately() {
        assertEquals(0, startCueDeadline(List.of(SPEAKER), SPEAKER, 100));
    }

    @Test public void startCueWaitsUpToHalfASecondForTheLocalRoute() {
        List<Device> available = List.of(SPEAKER);
        assertEquals(600, startCueDeadline(available, EARPIECE, 100));
        assertEquals(600, startCueDeadline(available, EARPIECE, 599));
        assertEquals(0, startCueDeadline(available, EARPIECE, 600));
    }

    @Test public void startCueWaitsForBluetoothToBecomeActive() {
        List<Device> available = List.of(SPEAKER, BLE);
        assertEquals(5_100, startCueDeadline(available, EARPIECE, 100));
        assertEquals(5_100, startCueDeadline(available, EARPIECE, 599));
        assertEquals(0, startCueDeadline(available, BLE, 600));
    }

    @Test public void startCueWaitsForTheSpeakerAfterBluetoothTimesOut() {
        List<Device> available = List.of(SPEAKER, SCO);
        long deadline = startCueDeadline(available, EARPIECE, 100);
        assertEquals(5_100, deadline);
        assertEquals(5_600, startCueDeadline(available, EARPIECE, deadline));
        assertEquals(0, startCueDeadline(available, SPEAKER, 5_200));
        assertEquals(List.of(SCO, SPEAKER), requests);
    }

    @Test public void bluetoothInterruptingLocalSelectionGivesTheFallbackSpeakerAFreshWait() {
        assertEquals(600, startCueDeadline(List.of(SPEAKER), EARPIECE, 100));
        List<Device> available = List.of(SPEAKER, SCO);
        long bluetoothDeadline = startCueDeadline(available, EARPIECE, 150);
        assertEquals(5_150, bluetoothDeadline);
        assertEquals(5_650, startCueDeadline(available, EARPIECE, bluetoothDeadline));
        assertEquals(0, startCueDeadline(available, SPEAKER, 5_200));
        assertEquals(List.of(SPEAKER, SCO, SPEAKER), requests);
    }

    private long startCueDeadline(List<Device> available, Device active, long now) {
        return route.startCueDeadline(refresh(available, active, now), () -> active, now);
    }

    @Test public void bluetoothDropKeepsTheCurrentWiredRouteEvenWhenBluetoothStaysConnected() {
        List<Device> available = List.of(SPEAKER, BLE);
        assertTrue(refresh(available, EARPIECE, 100) > 100);
        assertEquals(0, refresh(available, BLE, 200));
        route.refresh(List.of(SPEAKER, BLE, WIRED), List.of(SPEAKER, BLE, WIRED), WIRED, 300, requests::add, () -> clears++);
        assertEquals(1, clears);
        refresh(available, EARPIECE, 400);
        assertEquals(List.of(BLE, SPEAKER), requests);
    }

    @Test public void legacyScoFailureRestoresLoudspeakerAndStaysOnItUntilReconnect() {
        LegacyAudio audio = new LegacyAudio(false);
        NativeRealtimeAudioRoute.LegacyRoute legacy = new NativeRealtimeAudioRoute.LegacyRoute(audio);
        long deadline = legacy.refresh(SCO.id(), false, true, false, false, 100);
        assertTrue(deadline > 100);
        assertEquals(deadline, legacy.refresh(SCO.id(), false, true, false, false, 200));
        assertTrue(legacy.connectingSco());
        assertEquals(1, audio.starts);

        assertEquals(0, legacy.refresh(SCO.id(), false, true, false, true, 300));
        assertFalse(legacy.connectingSco());
        assertTrue(audio.speakerphone);
        assertEquals(1, audio.stops);
        assertEquals(0, legacy.refresh(SCO.id(), false, true, false, false, 400));
        assertEquals(1, audio.starts);

        legacy.refresh(0, false, false, false, false, 500);
        assertTrue(legacy.refresh(SCO.id(), false, true, false, false, 600) > 600);
        assertFalse(audio.speakerphone);
        assertEquals(2, audio.starts);
        legacy.close();
        legacy.close();
        assertEquals(2, audio.stops);
        assertFalse(audio.speakerphone);
    }

    @Test public void legacyPrefersActiveScoWhenWiredIsPresentAndKeepsWiredAfterDrop() {
        LegacyAudio audio = new LegacyAudio(false);
        NativeRealtimeAudioRoute.LegacyRoute legacy = new NativeRealtimeAudioRoute.LegacyRoute(audio);
        legacy.close();
        long recheck = legacy.refresh(SCO.id(), true, true, true, false, 100);
        assertTrue(recheck > 100);
        assertFalse(legacy.connectingSco());
        assertEquals(0, legacy.refresh(SCO.id(), true, true, false, false, recheck));
        assertFalse(audio.speakerphone);
        legacy.close();
        assertEquals(0, audio.starts);
        assertEquals(0, audio.stops);
    }

    @Test public void legacyScoTimeoutFallsBackToSpeakerWithoutALinkBroadcast() {
        LegacyAudio audio = new LegacyAudio(false);
        NativeRealtimeAudioRoute.LegacyRoute legacy = new NativeRealtimeAudioRoute.LegacyRoute(audio);
        long deadline = legacy.refresh(SCO.id(), false, true, false, false, 100);
        assertEquals(0, legacy.refresh(SCO.id(), false, true, false, false, deadline));
        assertTrue(audio.speakerphone);
        assertEquals(1, audio.starts);
        assertEquals(1, audio.stops);
    }

    @Test public void legacyFocusReturnRetriesDisplacedScoAndCloseDuringPauseLeavesSpeakerAlone() {
        LegacyAudio audio = new LegacyAudio(true);
        NativeRealtimeAudioRoute.LegacyRoute legacy = new NativeRealtimeAudioRoute.LegacyRoute(audio);
        legacy.refresh(SCO.id(), false, true, true, false, 100);
        legacy.resetAfterInterruption(false);
        assertEquals(15_000, legacy.refresh(SCO.id(), false, true, false, false, 10_000));
        assertTrue(legacy.connectingSco());
        assertEquals(1, audio.starts);
        legacy.close(false);
        assertEquals(1, audio.stops);
        assertFalse(audio.speakerphone);
    }

    @Test public void legacyCloseRestoresSpeakerDespiteScoStopError() {
        LegacyAudio audio = new LegacyAudio(true);
        NativeRealtimeAudioRoute.LegacyRoute legacy = new NativeRealtimeAudioRoute.LegacyRoute(audio);
        legacy.refresh(SCO.id(), false, true, false, false, 100);
        assertFalse(audio.speakerphone);
        audio.stopFails = true;
        assertThrows(IllegalStateException.class, legacy::close);
        assertTrue(audio.speakerphone);
    }

    private static final class LegacyAudio implements NativeRealtimeAudioRoute.LegacyAudio {
        boolean speakerphone, stopFails;
        int starts, stops;

        LegacyAudio(boolean speakerphone) { this.speakerphone = speakerphone; }
        @Override public boolean speakerphoneOn() { return speakerphone; }
        @Override public void setSpeakerphone(boolean on) { speakerphone = on; }
        @Override public void startSco() { starts++; }
        @Override public void stopSco() {
            stops++;
            if (stopFails) throw new IllegalStateException();
        }
    }
}
