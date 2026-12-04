export const realtimeInactivityMinutesMigration = {
  version: 191,
  name: "realtime_inactivity_minutes",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_inactivity_minutes INTEGER NOT NULL DEFAULT 5
  CHECK (realtime_inactivity_minutes BETWEEN 1 AND 60);
`,
} as const;
