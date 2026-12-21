package dev.sedes.local;

import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.media.AudioRouting;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.Build;
import androidx.annotation.RequiresApi;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** A paired communication route, or Bluetooth media output with the phone microphone. */
@RequiresApi(31)
final class NativeVoiceDuplex implements AutoCloseable {
    private final AudioManager manager;
    private final AudioDeviceInfo sink;
    private final NativeVoiceInput preferred;
    final boolean split;
    private final int previousMode;
    private final Set<Integer> externalOutputs;

    /** A communication device index selects both endpoints. Media leaves the output to Android. */
    record Plan(int communicationIndex) {
        static final Plan MEDIA = new Plan(-1);
        boolean split() { return communicationIndex < 0; }
    }
    static Plan plan(NativeVoiceInput preference, NativeVoiceInput media, List<NativeVoiceInput> calls) {
        if (preference != null && NativeVoiceAudio.bluetooth(preference.type)) {
            int selected = NativeVoiceInput.resolve(preference, calls);
            return selected < 0 ? null : new Plan(selected);
        }
        if (media == null || preference != null && preference.type != AudioDeviceInfo.TYPE_BUILTIN_MIC) return null;
        boolean speaker = media.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER;
        boolean bluetoothSpeaker = media.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
            media.type == AudioDeviceInfo.TYPE_BLE_SPEAKER;
        if (!speaker && preference != null)
            return bluetoothSpeaker || media.type == AudioDeviceInfo.TYPE_BLE_HEADSET ? Plan.MEDIA : null;
        Plan match = null;
        boolean uncertainHeadset = false;
        for (int i = 0; i < calls.size(); i++) {
            NativeVoiceInput call = calls.get(i);
            if (media.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP && call.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO &&
                (media.address == null || call.address == null)) uncertainHeadset = true;
            boolean same = speaker ? call.type == media.type : NativeVoiceBluetoothRoute.sameOutput(media, call);
            if (!same) continue;
            if (match != null) return null;
            match = new Plan(i);
        }
        // A2DP does not distinguish headphones from speakers. Prefer the matching call
        // profile when present. Never switch an identified headset to a different mic on failure.
        return match == null && bluetoothSpeaker && !uncertainHeadset ? Plan.MEDIA : match;
    }
    static NativeVoiceDuplex select(AudioManager manager, NativeVoiceInput preference) {
        if (manager.getMode() != AudioManager.MODE_NORMAL) return null;
        List<AudioDeviceInfo> devices = manager.getAvailableCommunicationDevices();
        List<NativeVoiceInput> calls = new ArrayList<>();
        for (AudioDeviceInfo device : devices) calls.add(NativeVoiceAudio.identity(device));
        boolean explicitHeadset = preference != null && NativeVoiceAudio.bluetooth(preference.type);
        AudioDeviceInfo output = explicitHeadset ? null : mediaOutput(manager);
        Plan plan = plan(preference, output == null ? null : NativeVoiceAudio.identity(output), calls);
        if (plan == null) return null;
        if (plan.split()) return mediaRoute(manager, output, preference);
        AudioDeviceInfo selected = devices.get(plan.communicationIndex());
        // Android 12 cannot confirm the active media device before playback. Never force
        // an inferred headset into call mode just because it is connected.
        if (Build.VERSION.SDK_INT < 33 && !explicitHeadset && NativeVoiceAudio.bluetooth(selected.getType())) return null;
        NativeVoiceDuplex route = new NativeVoiceDuplex(manager, selected, preference, false);
        try {
            manager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (manager.setCommunicationDevice(selected)) return route;
        } catch (RuntimeException ignored) { /* Ordinary media remains available. */ }
        route.close();
        return null;
    }
    private static AudioDeviceInfo mediaOutput(AudioManager manager) {
        if (Build.VERSION.SDK_INT >= 33) {
            List<AudioDeviceInfo> routes = manager.getAudioDevicesForAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
            return routes.size() == 1 ? routes.get(0) : null;
        }
        // A single Bluetooth media endpoint is only a candidate on Android 12. Check
        // the playing track before opening a microphone, even for an explicit phone mic.
        AudioDeviceInfo speaker = null, bluetooth = null;
        boolean sco = false;
        for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            switch (device.getType()) {
                case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: speaker = device; break;
                case AudioDeviceInfo.TYPE_BLUETOOTH_SCO: sco = true; break;
                case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
                case AudioDeviceInfo.TYPE_BLE_HEADSET:
                case AudioDeviceInfo.TYPE_BLE_SPEAKER:
                    if (bluetooth != null) return null;
                    bluetooth = device; break;
                case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE:
                case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE:
                case AudioDeviceInfo.TYPE_TELEPHONY: break;
                default: return null;
            }
        }
        return bluetooth != null ? bluetooth : sco ? null : speaker;
    }
    static NativeVoiceDuplex mediaRoute(AudioManager manager, AudioDeviceInfo sink, NativeVoiceInput preferred) {
        return new NativeVoiceDuplex(manager, sink, preferred, true);
    }
    int playbackUsage() { return split ? AudioAttributes.USAGE_MEDIA : AudioAttributes.USAGE_VOICE_COMMUNICATION; }
    private NativeVoiceDuplex(AudioManager manager, AudioDeviceInfo sink, NativeVoiceInput preferred, boolean split) {
        this.split = split;
        this.manager = manager; this.sink = sink; this.preferred = preferred; previousMode = manager.getMode();
        externalOutputs = externalOutputs(manager);
    }
    /** Communication mode can pin the media-policy answer to the selected speaker.
     * Also watch for a new headset independently of that policy. */
    private static Set<Integer> externalOutputs(AudioManager manager) {
        Set<Integer> result = new HashSet<>();
        for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            switch (device.getType()) {
                case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
                case AudioDeviceInfo.TYPE_BLE_HEADSET:
                case AudioDeviceInfo.TYPE_BLE_SPEAKER:
                case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
                case AudioDeviceInfo.TYPE_WIRED_HEADSET:
                case AudioDeviceInfo.TYPE_USB_HEADSET:
                case AudioDeviceInfo.TYPE_USB_DEVICE:
                case AudioDeviceInfo.TYPE_HEARING_AID:
                    result.add(device.getId());
            }
        }
        return result;
    }
    boolean selected() {
        if (split) return manager.getMode() == AudioManager.MODE_NORMAL;
        AudioDeviceInfo device = manager.getCommunicationDevice();
        return device != null && device.getId() == sink.getId();
    }
    boolean followsOutput() {
        if (preferred != null && NativeVoiceAudio.bluetooth(preferred.type)) return true;
        if (sink.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER && !externalOutputs.equals(externalOutputs(manager))) return false;
        AudioDeviceInfo current = mediaOutput(manager);
        if (current == null) return false;
        if (split) return current.getId() == sink.getId() && current.getType() == sink.getType();
        if (sink.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
            return current.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER;
        return NativeVoiceBluetoothRoute.sameOutput(NativeVoiceAudio.identity(current), NativeVoiceAudio.identity(sink));
    }
    private static AudioDeviceInfo singleRoute(AudioRouting stream) {
        if (Build.VERSION.SDK_INT < 36) return stream.getRoutedDevice();
        List<AudioDeviceInfo> devices = stream.getRoutedDevices();
        return devices.size() == 1 ? devices.get(0) : null;
    }
    boolean outputMatches(AudioTrack track) {
        AudioDeviceInfo output = singleRoute(track);
        return output != null && output.getId() == sink.getId() && output.getType() == sink.getType() && selected();
    }
    /** Confirmation closes the track. Keep checking the media destination until
     * attach, then only the live microphone and its own route matter. */
    boolean acceptsOutput(AudioTrack track, boolean recording) {
        if (recording) return true;
        try {
            if (track == null) return !split || selected() && followsOutput();
            return outputMatches(track) && followsOutput();
        } catch (RuntimeException unavailable) { return false; }
    }
    @Override public void close() {
        if (split) return;
        try { manager.clearCommunicationDevice(); }
        finally { manager.setMode(previousMode); }
    }

    /** Owned and released by the microphone worker. Only stop() crosses threads. */
    final class Mic implements AutoCloseable {
        private final AudioRecord input;
        private AcousticEchoCanceler canceller;
        private int sourceId = -1;
        private volatile boolean stopped;
        Mic() {
            int rate = NativeVoiceAudio.SAMPLE_RATE;
            int minimum = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minimum <= 0) throw new IllegalStateException("microphone_format_unavailable");
            int source = split ? MediaRecorder.AudioSource.VOICE_RECOGNITION : MediaRecorder.AudioSource.VOICE_COMMUNICATION;
            input = new AudioRecord(source, rate, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, Math.max(minimum, rate * 2 / 5));
        }
        void start() {
            if (input.getState() != AudioRecord.STATE_INITIALIZED || input.getSampleRate() != NativeVoiceAudio.SAMPLE_RATE)
                throw new IllegalStateException("microphone_format_unavailable");
            if (split || preferred != null && preferred.type == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                AudioDeviceInfo[] devices = manager.getDevices(AudioManager.GET_DEVICES_INPUTS);
                AudioDeviceInfo device = null;
                if (preferred != null) {
                    device = NativeVoiceAudio.resolve(preferred, Arrays.asList(devices));
                    if (device == null) throw new IllegalStateException("microphone_device_unavailable");
                } else {
                    // With several built-in inputs let Android choose its default array.
                    // The actual source must still be built-in before any frame is accepted.
                    boolean available = false;
                    for (AudioDeviceInfo candidate : devices) if (candidate.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                        available = true;
                        if (device != null) { device = null; break; }
                        device = candidate;
                    }
                    if (!available) throw new IllegalStateException("microphone_device_unavailable");
                }
                if (device != null && !input.setPreferredDevice(device)) throw new IllegalStateException("microphone_device_unavailable");
            }
            // VOICE_COMMUNICATION may already enable AEC in hardware. The local output
            // correlation and duck/confirm checks also run when no effect is exposed.
            if (AcousticEchoCanceler.isAvailable()) {
                canceller = AcousticEchoCanceler.create(input.getAudioSessionId());
                if (canceller != null && !canceller.getEnabled()) canceller.setEnabled(true);
            }
            if (!stopped) input.startRecording();
        }
        String failure() {
            AudioRecordingConfiguration config = input.getActiveRecordingConfiguration();
            if (config != null && config.isClientSilenced()) return "microphone_silenced";
            return healthyRoute() ? null : "microphone_device_unavailable";
        }
        private boolean healthyRoute() {
            AudioDeviceInfo routed = singleRoute(input);
            if (!split && !selected() || routed == null) return false;
            if (sourceId != -1) return routed.getId() == sourceId;
            if (split || sink.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                if (routed.getType() != AudioDeviceInfo.TYPE_BUILTIN_MIC ||
                    preferred != null && !preferred.matches(NativeVoiceAudio.identity(routed))) return false;
            } else if (!NativeVoiceBluetoothRoute.paired(NativeVoiceAudio.routeDevice(sink), NativeVoiceAudio.routeDevice(routed))) return false;
            sourceId = routed.getId();
            return true;
        }
        byte[] read(int size) {
            byte[] bytes = new byte[size];
            if (input.read(bytes, 0, bytes.length, AudioRecord.READ_BLOCKING) != bytes.length)
                throw new IllegalStateException("microphone_read_failed");
            return bytes;
        }
        void stop() {
            stopped = true;
            try { input.stop(); } catch (RuntimeException ignored) {}
        }
        @Override public void close() {
            stop();
            try { if (canceller != null) canceller.release(); }
            finally { input.release(); }
        }
    }
}
