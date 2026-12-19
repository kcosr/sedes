export const realtimeSpeechEagernessMigration = {
  version: 203,
  name: "realtime_speech_eagerness",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_speech_eagerness TEXT NOT NULL DEFAULT 'medium'
  CHECK (realtime_speech_eagerness IN ('low', 'medium', 'high'));
`,
} as const;
