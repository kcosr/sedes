export const realtimeCallStartupMigration = {
  version: 214,
  name: "realtime_call_startup",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_call_startup TEXT NOT NULL DEFAULT 'quiet'
  CHECK (realtime_call_startup IN ('quiet', 'greet', 'speech'));
`,
} as const;
