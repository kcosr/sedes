package dev.sedes.local;

import static org.junit.Assert.*;
import org.json.JSONObject;
import org.junit.Test;

public class NativeVoicePreferencesTest {
    private static final String A = NativeVoiceStore.binding("phone", "https://a.example", "a".repeat(64));
    private static final String B = NativeVoiceStore.binding("phone", "https://b.example", "a".repeat(64));
    private static final String ACCOUNT = NativeVoiceStore.binding("phone", "https://a.example", "b".repeat(64));
    private static final String PROFILE = NativeVoiceStore.binding("other-phone", "https://a.example", "a".repeat(64));

    @Test public void upgradesEachVersionNineSelectionAndPreservesBindingAndDeviceSettings() {
        for (String legacy : new String[]{"announcements", "messages", "both"}) {
            NativeVoicePreferences prefs = NativeVoicePreferences.defaults();
            JSONObject old = prefs.update(A, prefs.settings(A).patch(0, NativeVoiceJson.object("ttsSpeed", 1.5, "voiceThreadId", "thread-a"))).record();
            NativeVoiceJson.put(old, "settingsVersion", 9);
            JSONObject settings = old.optJSONObject("preferences");
            settings.remove("realtimeGain"); settings.remove("realtimeAudioRouting");
            settings.remove("waitForFirstUpdate"); settings.remove("interruptByVoice");
            settings.remove("announceEvents"); settings.remove("readAloud"); NativeVoiceJson.put(settings, "speechContent", legacy);
            NativeVoicePreferences upgraded = NativeVoicePreferences.upgradeRecord(old);
            NativeVoiceSettings restored = NativeVoicePreferences.fromRecord(upgraded.record()).settings(A);
            assertEquals(!legacy.equals("messages"), restored.flag("announceEvents"));
            assertEquals(legacy.equals("announcements") ? "none" : "messages", restored.text("readAloud"));
            assertEquals(1, restored.revision); assertEquals("thread-a", restored.text("voiceThreadId"));
            assertEquals(1.5, restored.decimal("ttsSpeed"), 0.0);
            assertFalse(upgraded.record().optJSONObject("preferences").has("speechContent"));
            NativeVoiceJson.put(settings, "speechContent", "other");
            assertThrows(IllegalArgumentException.class, () -> NativeVoicePreferences.upgradeRecord(old));
        }
    }
    @Test public void versionsTenThroughFourteenKeepDeviceDefaultsAndThreadSelection() {
        NativeVoicePreferences prefs = NativeVoicePreferences.defaults();
        NativeVoiceSettings selected = prefs.settings(A).patch(0,
            NativeVoiceJson.object("readAloud", "summaries", "announceEvents", false, "voiceThreadId", "kept", "ttsSpeed", 1.5));
        for (int version : new int[]{10, 11, 12, 13, 14}) {
            JSONObject record = prefs.update(A, selected).record();
            NativeVoiceJson.put(record, "settingsVersion", version);
            JSONObject preferences = record.optJSONObject("preferences");
            preferences.remove("realtimeGain"); preferences.remove("realtimeAudioRouting");
            if (version < 14) preferences.remove("interruptByVoice");
            else NativeVoiceJson.put(preferences, "interruptByVoice", true);
            if (version < 13) preferences.remove("waitForFirstUpdate");
            else NativeVoiceJson.put(preferences, "waitForFirstUpdate", true);
            if (version == 11) NativeVoiceJson.put(preferences, "readRecipientDirectReplies", true);
            NativeVoicePreferences upgraded = NativeVoicePreferences.upgradeRecord(record);
            NativeVoiceSettings current = NativeVoicePreferences.fromRecord(upgraded.record()).settings(A);
            assertEquals(version >= 13, current.flag("waitForFirstUpdate"));
            assertEquals(version == 14, current.flag("interruptByVoice"));
            assertEquals(100, current.number("realtimeGain"));
            assertEquals("automatic", current.text("realtimeAudioRouting"));
            assertEquals(1, current.revision); assertEquals("summaries", current.text("readAloud")); assertFalse(current.flag("announceEvents"));
            assertEquals("kept", current.text("voiceThreadId")); assertEquals(1.5, current.decimal("ttsSpeed"), 0.0);
            assertFalse(current.value.has("readRecipientDirectReplies")); assertNull(upgraded.settings(B).text("voiceThreadId"));
            NativeVoiceJson.put(preferences, "readRecipientDirectReplies", version == 11 ? "invalid" : true);
            assertThrows(IllegalArgumentException.class, () -> NativeVoicePreferences.upgradeRecord(record));
        }
    }

    @Test public void ordinaryPreferencesFollowDeviceWhileThreadsBelongToTheExactConnectionAfterRestart() throws Exception {
        NativeVoicePreferences prefs = NativeVoicePreferences.defaults();
        prefs = prefs.update(A, prefs.settings(A).patch(0, NativeVoiceJson.object("audioMode", "speak", "autoListen", false,
            "speechProvider", "server", "speechEndpoint", "https://speech.example/v1", "sttModel", "local-stt",
            "ttsModel", "local-tts", "ttsVoice", "local-voice", "voiceThreadId", "thread-a", "voiceThreadTitle", "Private A",
            "inputDevice", NativeVoiceJson.object("type", 7, "address", "AA:BB:CC:DD:EE:FF", "name", "Headset"),
            "realtimeGain", 145, "realtimeAudioRouting", "media_phone_mic",
            "recognitionCues", false, "longDictationTimeoutMs", 120000, "pinDefaultVoiceThread", true, "onlyVoiceThread", true)));
        for (String other : new String[] { B, ACCOUNT, PROFILE }) {
            NativeVoiceSettings settings = prefs.settings(other);
            assertEquals("speak", settings.mode()); assertFalse(settings.flag("autoListen"));
            assertEquals("https://speech.example/v1", settings.text("speechEndpoint"));
            assertEquals("local-stt", settings.text("sttModel")); assertEquals("local-tts", settings.text("ttsModel"));
            assertEquals("local-voice", settings.text("ttsVoice"));
            assertEquals(new NativeVoiceInput(7, "AA:BB:CC:DD:EE:FF", "Headset"), NativeVoiceInput.read(settings.value));
            assertEquals(145, settings.number("realtimeGain")); assertEquals("media_phone_mic", settings.text("realtimeAudioRouting"));
            assertFalse(settings.flag("recognitionCues")); assertEquals(120000, settings.number("longDictationTimeoutMs"));
            assertTrue(settings.flag("pinDefaultVoiceThread")); assertTrue(settings.flag("onlyVoiceThread")); assertNull(settings.text("voiceThreadId")); assertNull(settings.text("voiceThreadTitle"));
        }
        prefs = prefs.update(B, prefs.settings(B).patch(1, NativeVoiceJson.object("ttsVoice", "updated-voice", "voiceThreadId", "thread-b", "voiceThreadTitle", "Private B")));
        NativeVoicePreferences restarted = NativeVoicePreferences.fromRecord(new JSONObject(prefs.record().toString()));
        assertEquals("updated-voice", restarted.settings(A).text("ttsVoice"));
        assertEquals("thread-a", restarted.settings(A).text("voiceThreadId"));
        assertEquals("Private A", restarted.settings(A).text("voiceThreadTitle"));
        assertEquals("thread-b", restarted.settings(B).text("voiceThreadId"));
        assertEquals(2, restarted.settings(A).revision);
        assertThrows(IllegalStateException.class, () -> restarted.settings(A).patch(1, NativeVoiceJson.object("audioMode", "off")));
        assertNull(restarted.settings(ACCOUNT).text("voiceThreadId"));
        assertFalse(restarted.record().getJSONObject("preferences").has("voiceThreadId"));
    }

    @Test public void removingAProfileClearsAllItsSelectionsWithoutRemovingDevicePreferencesOrOtherProfiles() {
        NativeVoicePreferences prefs = NativeVoicePreferences.defaults();
        for (String binding : new String[] { A, B, ACCOUNT, PROFILE }) {
            NativeVoiceSettings settings = prefs.settings(binding);
            prefs = prefs.update(binding, settings.patch(settings.revision, NativeVoiceJson.object("voiceThreadId", binding,
                "voiceThreadTitle", "Scoped title", "autoListen", false)));
        }
        NativeVoicePreferences removed = NativeVoicePreferences.fromRecord(prefs.removeProfile("phone").record());
        for (String binding : new String[] { A, B, ACCOUNT }) {
            assertNull(removed.settings(binding).text("voiceThreadId")); assertNull(removed.settings(binding).text("voiceThreadTitle"));
            assertFalse(removed.settings(binding).flag("autoListen"));
        }
        assertEquals(PROFILE, removed.settings(PROFILE).text("voiceThreadId"));
        assertEquals(prefs.settings(PROFILE).revision, removed.settings(PROFILE).revision);
    }

    @Test public void recordsRejectWrongScopesMissingFieldsAndObsoleteShapesWithoutFallback() throws Exception {
        JSONObject old = NativeVoiceJson.object("version", NativeVoiceSettings.RECORD_VERSION, "revision", 1,
            "settings", NativeVoiceSettings.defaults().value);
        assertThrows(IllegalArgumentException.class, () -> NativeVoicePreferences.fromRecord(old));
        JSONObject globalThread = NativeVoicePreferences.defaults().record();
        NativeVoiceJson.put(globalThread.getJSONObject("preferences"), "voiceThreadId", "foreign-thread");
        assertThrows(IllegalArgumentException.class, () -> NativeVoicePreferences.fromRecord(globalThread));
        for (String binding : new String[] { "phone", "phone\nhttps://a.example\nunknown", "phone\nhttps://a.example/\n" + "a".repeat(64) }) {
            JSONObject invalid = NativeVoicePreferences.defaults().record();
            NativeVoiceJson.put(invalid.getJSONObject("threads"), binding, NativeVoiceJson.object("voiceThreadId", "thread", "voiceThreadTitle", null));
            assertThrows(IllegalArgumentException.class, () -> NativeVoicePreferences.fromRecord(invalid));
        }
        JSONObject missing = NativeVoicePreferences.defaults().record();
        NativeVoiceJson.put(missing.getJSONObject("threads"), A, NativeVoiceJson.object("voiceThreadId", "thread"));
        assertThrows(IllegalArgumentException.class, () -> NativeVoicePreferences.fromRecord(missing));
        JSONObject mixed = NativeVoicePreferences.defaults().record();
        NativeVoiceJson.put(mixed.getJSONObject("threads"), A, NativeVoiceJson.object("voiceThreadId", null, "voiceThreadTitle", null, "autoListen", true));
        assertThrows(IllegalArgumentException.class, () -> NativeVoicePreferences.fromRecord(mixed));
    }
}
