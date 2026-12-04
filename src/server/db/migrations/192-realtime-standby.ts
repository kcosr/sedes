export const realtimeStandbyMigration = {
  version: 192,
  name: "realtime_standby",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_standby_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (realtime_standby_enabled IN (0, 1));

ALTER TABLE principal_application_preferences
ADD COLUMN realtime_standby_seconds INTEGER NOT NULL DEFAULT 60
  CHECK (realtime_standby_seconds BETWEEN 5 AND 60);
`,
} as const;
