package dev.sedes.local;

import org.json.JSONObject;

/** Device-local dictation sensitivity. A recording keeps its preset through transport reconnects. */
record NativeVoiceEnvironment(long revision, Preset preset) {
    private static final long MAX_REVISION = 9007199254740991L;
    enum Preset {
        QUIET("quiet", 0.004), EVERYDAY("everyday", 0.005), LOUD("loud", 0.008);

        static final double START_RMS = 0.012;
        final String id;
        final double continuationRms;

        Preset(String id, double continuationRms) { this.id = id; this.continuationRms = continuationRms; }

        static Preset parse(String id) {
            for (Preset preset : values()) if (preset.id.equals(id)) return preset;
            throw new NativeVoiceJson.InvalidFieldException("preset");
        }

        // Endpointing and segment pauses use the same threshold after a clear onset.
        double thresholdRms(boolean started) { return started ? continuationRms : START_RMS; }
    }

    static NativeVoiceEnvironment defaults() { return new NativeVoiceEnvironment(0, Preset.QUIET); }

    NativeVoiceEnvironment patch(long expectedRevision, String value) {
        if (expectedRevision != revision || revision == MAX_REVISION) throw new IllegalStateException("settings_revision_conflict");
        return new NativeVoiceEnvironment(revision + 1, Preset.parse(value));
    }

    JSONObject snapshot() { return NativeVoiceJson.object("preset", preset.id, "revision", revision); }
    JSONObject record() {
        JSONObject record = snapshot();
        NativeVoiceJson.put(record, "version", 1);
        return record;
    }
    static NativeVoiceEnvironment fromRecord(JSONObject record) {
        NativeVoiceJson.keys(record, "version", "revision", "preset");
        NativeVoiceJson.integer(record, "version", 1, 1);
        return new NativeVoiceEnvironment(NativeVoiceJson.integer(record, "revision", 0, MAX_REVISION),
            Preset.parse(NativeVoiceJson.string(record, "preset", 16)));
    }
}
