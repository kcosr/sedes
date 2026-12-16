package dev.sedes.local;

import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.Build;
import androidx.annotation.RequiresApi;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** The output and microphone are a single communication route for the entire interruption. */
@RequiresApi(31)
final class NativeVoiceDuplex implements AutoCloseable {
    private final AudioManager manager;
    private final AudioDeviceInfo sink;
    private final NativeVoiceInput preferred;
    private final int previousMode;
    private final Set<Integer> externalOutputs;

    static NativeVoiceDuplex select(AudioManager manager, NativeVoiceInput preference) {
        if (manager.getMode() != AudioManager.MODE_NORMAL) return null;
        List<AudioDeviceInfo> devices = manager.getAvailableCommunicationDevices();
        AudioDeviceInfo selected = null;
        if (preference != null && NativeVoiceAudio.bluetooth(preference.type)) {
            selected = NativeVoiceAudio.resolve(preference, devices);
        } else {
            if (preference != null && preference.type != AudioDeviceInfo.TYPE_BUILTIN_MIC) return null;
            AudioDeviceInfo output = mediaOutput(manager);
            if (output == null) return null;
            int type = output.getType();
            if (type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) type = AudioDeviceInfo.TYPE_BLUETOOTH_SCO;
            if (type != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER && (!NativeVoiceAudio.bluetooth(type) || preference != null)) return null;
            NativeVoiceInput media = NativeVoiceAudio.identity(output);
            for (AudioDeviceInfo candidate : devices) {
                if (candidate.getType() != type) continue;
                if (type != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER &&
                    !NativeVoiceBluetoothRoute.sameOutput(media, NativeVoiceAudio.identity(candidate))) continue;
                if (selected != null) return null;
                selected = candidate;
            }
        }
        if (selected == null) return null;
        NativeVoiceDuplex route = new NativeVoiceDuplex(manager, selected, preference);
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
        // On 31/32 we cannot query the media policy. Only infer the phone if no external
        // media output exists. A headset can still be explicitly selected in Voice settings.
        AudioDeviceInfo speaker = null;
        for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            switch (device.getType()) {
                case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: speaker = device; break;
                case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE:
                case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE:
                case AudioDeviceInfo.TYPE_TELEPHONY: break;
                default: return null;
            }
        }
        return speaker;
    }
    private NativeVoiceDuplex(AudioManager manager, AudioDeviceInfo sink, NativeVoiceInput preferred) {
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
        AudioDeviceInfo device = manager.getCommunicationDevice();
        return device != null && device.getId() == sink.getId();
    }
    boolean followsOutput() {
        if (preferred != null && NativeVoiceAudio.bluetooth(preferred.type)) return true;
        if (sink.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER && !externalOutputs.equals(externalOutputs(manager))) return false;
        AudioDeviceInfo current = mediaOutput(manager);
        if (current == null) return false;
        if (sink.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
            return current.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER;
        return NativeVoiceBluetoothRoute.sameOutput(NativeVoiceAudio.identity(current), NativeVoiceAudio.identity(sink));
    }
    boolean outputMatches(AudioTrack track) {
        AudioDeviceInfo output = track.getRoutedDevice();
        return output != null && output.getId() == sink.getId() && selected();
    }
    @Override public void close() {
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
            input = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, Math.max(minimum, rate * 2 / 5));
        }
        void start() {
            if (input.getState() != AudioRecord.STATE_INITIALIZED || input.getSampleRate() != NativeVoiceAudio.SAMPLE_RATE)
                throw new IllegalStateException("microphone_format_unavailable");
            if (preferred != null && preferred.type == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                AudioDeviceInfo device = NativeVoiceAudio.resolve(preferred, Arrays.asList(manager.getDevices(AudioManager.GET_DEVICES_INPUTS)));
                if (device == null || !input.setPreferredDevice(device)) throw new IllegalStateException("microphone_device_unavailable");
            }
            // VOICE_COMMUNICATION may already enable AEC in hardware. The local output
            // correlation and duck/confirm checks also run when no effect is exposed.
            if (AcousticEchoCanceler.isAvailable()) {
                canceller = AcousticEchoCanceler.create(input.getAudioSessionId());
                if (canceller != null && !canceller.getEnabled()) canceller.setEnabled(true);
            }
            if (!stopped) input.startRecording();
        }
        boolean healthy() {
            AudioDeviceInfo routed = input.getRoutedDevice();
            AudioRecordingConfiguration config = input.getActiveRecordingConfiguration();
            if (!selected() || routed == null || config != null && config.isClientSilenced()) return false;
            if (sourceId != -1) return routed.getId() == sourceId;
            if (sink.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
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
