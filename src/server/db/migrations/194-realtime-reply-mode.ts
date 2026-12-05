export const realtimeReplyModeMigration = {
  version: 194,
  name: "realtime_reply_mode",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_reply_mode TEXT NOT NULL DEFAULT 'automatic'
  CHECK (realtime_reply_mode IN ('automatic', 'agent_tool'));
`,
} as const;
