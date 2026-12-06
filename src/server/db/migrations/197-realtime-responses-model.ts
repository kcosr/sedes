export const realtimeResponsesModelMigration = {
  version: 197,
  name: "realtime_responses_model",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_responses_model TEXT NOT NULL DEFAULT 'gpt-6-luna'
  CHECK (realtime_responses_model IN ('gpt-6-luna', 'gpt-6-sol'));
`,
} as const;
