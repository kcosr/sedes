export const realtimeDelegationSpeechMigration = {
  version: 190,
  name: "realtime_delegation_speech",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_delegation_speech TEXT NOT NULL DEFAULT 'latest_utterance'
  CHECK (realtime_delegation_speech IN ('latest_utterance', 'all_since_last_delegation'));
`,
} as const;
