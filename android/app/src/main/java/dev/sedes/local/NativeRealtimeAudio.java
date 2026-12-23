package dev.sedes.local;

import android.media.AudioAttributes;
import android.media.MediaRecorder;

/** Per-call routing and tones are fixed at reservation. Only the incoming voice gain changes live. */
record NativeRealtimeAudio(int cueGain, int gain, boolean phoneMic) {
    static NativeRealtimeAudio from(NativeVoiceSettings settings) {
        return new NativeRealtimeAudio(settings.flag("recognitionCues") ? settings.number("cueGain") : 0,
            settings.number("realtimeGain"), settings.text("realtimeAudioRouting").equals("media_phone_mic"));
    }

    NativeRealtimeAudio withGain(int percent) { return new NativeRealtimeAudio(cueGain, percent, phoneMic); }

    double volume(NativeVoiceFocus focus) { return gain / 100.0 * focus.volume(); }

    int usage() { return phoneMic ? AudioAttributes.USAGE_MEDIA : AudioAttributes.USAGE_VOICE_COMMUNICATION; }
    int source() { return phoneMic ? MediaRecorder.AudioSource.VOICE_RECOGNITION : MediaRecorder.AudioSource.VOICE_COMMUNICATION; }
}
