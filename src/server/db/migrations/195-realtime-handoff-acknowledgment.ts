export const realtimeHandoffAcknowledgmentMigration = {
  version: 195,
  name: "realtime_handoff_acknowledgment",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_handoff_acknowledgment INTEGER NOT NULL DEFAULT 0
  CHECK (realtime_handoff_acknowledgment IN (0, 1));
`,
} as const;
