export const realtimeIntelligentDelegationMigration = {
  version: 205,
  name: "realtime_intelligent_delegation",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_delegation_speech_next TEXT NOT NULL DEFAULT 'latest_utterance'
  CHECK (realtime_delegation_speech_next IN ('latest_utterance', 'all_since_last_delegation', 'intelligent'));

UPDATE principal_application_preferences
SET realtime_delegation_speech_next = realtime_delegation_speech;

ALTER TABLE principal_application_preferences DROP COLUMN realtime_delegation_speech;
ALTER TABLE principal_application_preferences
RENAME COLUMN realtime_delegation_speech_next TO realtime_delegation_speech;
`,
} as const;
