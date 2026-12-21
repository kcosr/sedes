export const realtimeConversationalToneMigration = {
  version: 206,
  name: "realtime_conversational_tone",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_conversational_tone TEXT NOT NULL DEFAULT 'direct'
  CHECK (realtime_conversational_tone IN ('direct', 'warm', 'upbeat'));
`,
} as const;
