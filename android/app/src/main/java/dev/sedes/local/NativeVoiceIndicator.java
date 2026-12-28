package dev.sedes.local;

import android.content.Context;
import org.json.JSONObject;

/** Shared visual state. Only resource IDs, never a call snapshot, travel with a widget frame. */
record NativeVoiceIndicator(int accentColor, int signalColor, int icon, boolean active) {
    int accent(Context context) { return context.getColor(accentColor); }
    int signal(Context context) { return context.getColor(signalColor); }

    static NativeVoiceIndicator from(NativeVoiceWidgetState view, JSONObject call) {
        if (view.leading() == NativeVoiceWidgetState.Leading.OFF)
            return new NativeVoiceIndicator(R.color.voice_overlay_off, R.color.voice_overlay_off,
                R.drawable.voice_overlay_bar_power, false);
        if (call != null) {
            boolean active = "active".equals(call.optString("phase"));
            int color = !active ? R.color.voice_overlay_idle :
                call.optBoolean("standby") ? R.color.voice_overlay_standby : R.color.voice_overlay_call;
            int icon = active && call.optBoolean("muted") ? R.drawable.camera_mic_off
                : active && call.optBoolean("videoSharing") ? R.drawable.voice_overlay_bar_camera : R.drawable.voice_overlay_bar_call;
            return new NativeVoiceIndicator(color, color, icon, active);
        }
        // Keep the Hands-free outline purple while the badge reports playback.
        int accent = view.handsFree() ? R.color.voice_overlay_bar_hands_free
            : view.listening() ? R.color.voice_bar_recording
            : view.speaking() ? R.color.voice_overlay_playback : R.color.voice_overlay_idle;
        int icon = view.handsFree() ? R.drawable.voice_overlay_bar_repeat
            : view.listening() ? R.drawable.camera_mic : R.drawable.voice_widget_speaking;
        return new NativeVoiceIndicator(accent, view.speaking() ? R.color.voice_overlay_playback : accent, icon,
            view.listening() || view.handsFree() || view.speaking());
    }
}
