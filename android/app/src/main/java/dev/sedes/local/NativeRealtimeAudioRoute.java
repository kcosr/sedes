package dev.sedes.local;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import androidx.annotation.RequiresApi;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Executor;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;
import java.util.function.Supplier;
import java.util.function.ToIntFunction;

/** Owns the Android routing requests made by one Realtime call, on its media worker. */
final class NativeRealtimeAudioRoute implements AutoCloseable {
    private static final long ROUTE_TIMEOUT_MS = 5000;
    private static final long LOCAL_ROUTE_TIMEOUT_MS = 500;
    private final Context context;
    private final AudioManager manager;
    private final Executor worker;
    private final BooleanSupplier mayRoute;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable verifyRoute = this::devicesChanged;
    private final CommunicationRoute<AudioDeviceInfo> communication =
        new CommunicationRoute<>(AudioDeviceInfo::getId, AudioDeviceInfo::getType);
    private final LegacyRoute legacy;
    private final AudioDeviceCallback devices = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { devicesChanged(); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { devicesChanged(); }
    };
    private Runnable unregisterLinkObserver, onReady;
    private boolean observing;

    NativeRealtimeAudioRoute(Context context, AudioManager manager, Executor worker, BooleanSupplier mayRoute) {
        this.context = context;
        this.manager = manager;
        this.worker = worker;
        this.mayRoute = mayRoute;
        legacy = Build.VERSION.SDK_INT >= 31 ? null : new LegacyRoute(new LegacyAudio() {
            @Override public boolean speakerphoneOn() { return manager.isSpeakerphoneOn(); }
            @Override public void setSpeakerphone(boolean on) { manager.setSpeakerphoneOn(on); }
            @Override public void startSco() { manager.startBluetoothSco(); }
            @Override public void stopSco() { manager.stopBluetoothSco(); }
        });
    }

    void start(Runnable onReady) {
        if (observing) return;
        manager.registerAudioDeviceCallback(devices, main);
        observing = true;
        this.onReady = onReady;
        unregisterLinkObserver = Build.VERSION.SDK_INT >= 31 ? observeCommunicationDevice() : observeLegacySco();
        refresh(false);
    }

    private void devicesChanged() { worker.execute(() -> refresh(false)); }

    @RequiresApi(31)
    private Runnable observeCommunicationDevice() {
        AudioManager.OnCommunicationDeviceChangedListener listener = device -> refresh(false);
        manager.addOnCommunicationDeviceChangedListener(worker, listener);
        return () -> manager.removeOnCommunicationDeviceChangedListener(listener);
    }

    private Runnable observeLegacySco() {
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context ignored, Intent intent) {
                // The initial sticky event may still describe the previous call.
                if (isInitialStickyBroadcast()) return;
                int state = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, AudioManager.SCO_AUDIO_STATE_ERROR);
                int previous = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_PREVIOUS_STATE, AudioManager.SCO_AUDIO_STATE_ERROR);
                boolean ended = state == AudioManager.SCO_AUDIO_STATE_ERROR || state == AudioManager.SCO_AUDIO_STATE_DISCONNECTED &&
                    (previous == AudioManager.SCO_AUDIO_STATE_CONNECTING || previous == AudioManager.SCO_AUDIO_STATE_CONNECTED);
                worker.execute(() -> refresh(ended));
            }
        };
        context.registerReceiver(receiver, new IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED), null, main);
        return () -> context.unregisterReceiver(receiver);
    }

    boolean waitingForRoute() { return onReady != null; }

    void resume(Runnable ready) {
        if (!observing) return;
        // Another owner may have displaced a healthy Bluetooth route. Give it a
        // fresh connection window before falling back to speaker or enabling audio.
        if (legacy != null) legacy.resetAfterInterruption(manager.isBluetoothScoOn());
        else communication.resetAfterInterruption();
        if (onReady == null) onReady = ready;
        refresh(false);
    }

    private void refresh(boolean scoEnded) {
        // In particular, legacy speakerphone and SCO changes can affect a competing phone call.
        if (!observing || !mayRoute.getAsBoolean()) return;
        AudioDeviceInfo[] outputs = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        long deadline = Build.VERSION.SDK_INT >= 31 ? refreshCommunicationRoute(outputs) : refreshLegacyRoute(outputs, scoEnded);
        main.removeCallbacks(verifyRoute);
        if (deadline != 0) main.postDelayed(verifyRoute, Math.max(0, deadline - SystemClock.elapsedRealtime()));
        if (onReady != null && (legacy == null ? deadline == 0 : !legacy.connectingSco())) {
            Runnable ready = onReady;
            onReady = null;
            ready.run();
        }
    }

    @RequiresApi(31)
    private long refreshCommunicationRoute(AudioDeviceInfo[] outputs) {
        long now = SystemClock.elapsedRealtime();
        long deadline = communication.refresh(manager.getAvailableCommunicationDevices(), Arrays.asList(outputs),
            manager.getCommunicationDevice(), now, device -> {
                try { return manager.setCommunicationDevice(device); }
                catch (IllegalArgumentException disconnected) {
                    // A device can disappear between enumeration and the route request.
                    return false;
                }
            }, manager::clearCommunicationDevice);
        return onReady == null ? deadline : communication.startCueDeadline(deadline, manager::getCommunicationDevice, now);
    }

    private long refreshLegacyRoute(AudioDeviceInfo[] outputs, boolean scoEnded) {
        boolean wiredOrHearingAid = false;
        int scoDeviceId = 0;
        for (AudioDeviceInfo device : outputs) {
            int type = device.getType();
            wiredOrHearingAid |= wiredHeadset(type) || type == AudioDeviceInfo.TYPE_HEARING_AID;
            if (scoDeviceId == 0 && type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) scoDeviceId = device.getId();
        }
        boolean scoActive = scoDeviceId != 0 && manager.isBluetoothScoOn();
        boolean scoSupported = scoDeviceId != 0 && manager.isBluetoothScoAvailableOffCall();
        return legacy.refresh(scoDeviceId, wiredOrHearingAid, scoSupported, scoActive, scoEnded, SystemClock.elapsedRealtime());
    }

    @Override public void close() {
        onReady = null;
        main.removeCallbacks(verifyRoute);
        try {
            if (observing) {
                observing = false;
                manager.unregisterAudioDeviceCallback(devices);
            }
        } finally {
            try {
                if (unregisterLinkObserver != null) unregisterLinkObserver.run();
            } finally {
                unregisterLinkObserver = null;
                if (Build.VERSION.SDK_INT >= 31) communication.clear(manager::clearCommunicationDevice);
                else legacy.close(mayRoute.getAsBoolean());
            }
        }
    }

    private static boolean wiredHeadset(int type) {
        return type == AudioDeviceInfo.TYPE_WIRED_HEADSET || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
            type == AudioDeviceInfo.TYPE_USB_HEADSET || type == AudioDeviceInfo.TYPE_USB_DEVICE;
    }

    private static boolean bluetoothCommunicationDevice(int type) {
        return type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
            type == AudioDeviceInfo.TYPE_HEARING_AID || type == AudioDeviceInfo.TYPE_BLE_SPEAKER;
    }

    static final class CommunicationRoute<Device> {
        private final ToIntFunction<Device> id, type;
        private final Set<Integer> failedBluetooth = new HashSet<>();
        private int requestedDeviceId, watchedBluetoothId;
        private long bluetoothDeadline, localRouteDeadline;
        private boolean resuming;

        CommunicationRoute(ToIntFunction<Device> id, ToIntFunction<Device> type) {
            this.id = id;
            this.type = type;
        }

        void resetAfterInterruption() {
            resuming = true;
            watchedBluetoothId = 0;
            bluetoothDeadline = localRouteDeadline = 0;
            failedBluetooth.clear();
        }

        long refresh(List<Device> available, List<Device> outputs, Device active, long now,
                     Predicate<Device> request, Runnable clearRequest) {
            Set<Integer> connected = new HashSet<>();
            for (Device device : available) connected.add(id.applyAsInt(device));
            for (Device device : outputs) connected.add(id.applyAsInt(device));
            failedBluetooth.retainAll(connected);

            int activeId = active == null ? 0 : id.applyAsInt(active);
            int activeType = active == null ? AudioDeviceInfo.TYPE_UNKNOWN : type.applyAsInt(active);
            if (resuming) {
                resuming = false;
                if (activeId != requestedDeviceId) clear(clearRequest);
            }
            boolean activeBluetooth = bluetoothCommunicationDevice(activeType);
            boolean activeExternal = connected.contains(activeId) && (activeBluetooth || wiredHeadset(activeType));
            if (watchedBluetoothId != 0 && (!activeExternal || activeId != watchedBluetoothId)) {
                if (connected.contains(watchedBluetoothId)) {
                    if (bluetoothDeadline <= now) failedBluetooth.add(watchedBluetoothId);
                    else if (!activeExternal) return bluetoothDeadline;
                }
                if (requestedDeviceId == watchedBluetoothId) clear(clearRequest);
                watchedBluetoothId = 0;
                bluetoothDeadline = 0;
            }
            if (activeExternal) {
                if (activeBluetooth) {
                    failedBluetooth.remove(activeId);
                    watchedBluetoothId = activeId;
                    bluetoothDeadline = 0;
                }
                return 0;
            }

            Device speaker = null;
            for (Device device : available) {
                int deviceType = type.applyAsInt(device);
                int deviceId = id.applyAsInt(device);
                if (deviceType == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER && speaker == null) speaker = device;
                boolean bluetooth = bluetoothCommunicationDevice(deviceType);
                if (!wiredHeadset(deviceType) && (!bluetooth || failedBluetooth.contains(deviceId))) continue;
                if (request.test(device)) {
                    requestedDeviceId = deviceId;
                    if (bluetooth) {
                        watchedBluetoothId = deviceId;
                        bluetoothDeadline = now + ROUTE_TIMEOUT_MS;
                    }
                    return bluetoothDeadline;
                }
                if (bluetooth) failedBluetooth.add(deviceId);
            }
            // Explicitly select the loudspeaker even if Android temporarily reports it as the default.
            if (speaker != null) {
                int speakerId = id.applyAsInt(speaker);
                if (speakerId != requestedDeviceId && request.test(speaker)) requestedDeviceId = speakerId;
            }
            return 0;
        }

        void clear(Runnable clearRequest) {
            if (requestedDeviceId == 0) return;
            clearRequest.run();
            requestedDeviceId = 0;
        }

        long startCueDeadline(long routeDeadline, Supplier<Device> activeDevice, long now) {
            if (routeDeadline != 0) {
                // A Bluetooth attempt supersedes any previous speaker or wired request.
                localRouteDeadline = 0;
                return routeDeadline;
            }
            if (selectionConfirmed(activeDevice.get())) return 0;
            // A new speaker or wired route may also take a moment to apply.
            if (localRouteDeadline == 0) localRouteDeadline = now + LOCAL_ROUTE_TIMEOUT_MS;
            return now < localRouteDeadline ? localRouteDeadline : 0;
        }

        private boolean selectionConfirmed(Device active) {
            if (requestedDeviceId == 0) return true;
            if (active == null) return false;
            int activeType = type.applyAsInt(active);
            return id.applyAsInt(active) == requestedDeviceId || wiredHeadset(activeType) ||
                bluetoothCommunicationDevice(activeType);
        }
    }

    interface LegacyAudio {
        boolean speakerphoneOn();
        void setSpeakerphone(boolean on);
        void startSco();
        void stopSco();
    }

    static final class LegacyRoute implements AutoCloseable {
        private final LegacyAudio audio;
        private final boolean originalSpeakerphone;
        private boolean speakerphoneChanged, scoRequested;
        private int watchedScoId, failedScoId;
        private long scoDeadline;

        LegacyRoute(LegacyAudio audio) {
            this.audio = audio;
            originalSpeakerphone = audio.speakerphoneOn();
        }

        boolean connectingSco() { return scoDeadline != 0; }

        void resetAfterInterruption(boolean scoActive) {
            if (!scoActive) releaseSco();
            failedScoId = 0;
        }

        long refresh(int scoId, boolean wiredOrHearingAid, boolean scoSupported, boolean scoActive, boolean scoEnded, long now) {
            if (failedScoId != scoId) failedScoId = 0;
            if (watchedScoId != 0 && watchedScoId != scoId) releaseSco();
            if (scoId != 0 && scoActive) {
                failedScoId = 0;
                watchedScoId = scoId;
                scoDeadline = 0;
                setSpeakerphone(false);
                // Android may omit SCO broadcasts for audio started outside AudioService.
                return scoRequested ? 0 : now + ROUTE_TIMEOUT_MS;
            }
            if (watchedScoId != 0) {
                if (scoEnded || scoDeadline <= now) failedScoId = watchedScoId;
                else if (scoSupported && !wiredOrHearingAid) return scoDeadline;
                releaseSco();
            }
            if (scoId != 0 && scoId != failedScoId && scoSupported && !wiredOrHearingAid) {
                setSpeakerphone(false);
                watchedScoId = scoId;
                scoDeadline = now + ROUTE_TIMEOUT_MS;
                scoRequested = true;
                // Starting SCO can also clear a speakerphone request made by this process.
                speakerphoneChanged |= originalSpeakerphone;
                audio.startSco();
                return scoDeadline;
            }
            // Android's default communication route handles wired audio and hearing aids.
            setSpeakerphone(!wiredOrHearingAid);
            return 0;
        }

        private void setSpeakerphone(boolean on) {
            if (audio.speakerphoneOn() == on) return;
            speakerphoneChanged = true;
            audio.setSpeakerphone(on);
        }

        private void releaseSco() {
            if (scoRequested) audio.stopSco();
            scoRequested = false;
            watchedScoId = 0;
            scoDeadline = 0;
        }

        @Override public void close() { close(true); }

        void close(boolean restoreSpeaker) {
            try { releaseSco(); }
            finally {
                if (restoreSpeaker && speakerphoneChanged) audio.setSpeakerphone(originalSpeakerphone);
                speakerphoneChanged = false;
            }
        }
    }
}
