export const showDelegatedUnreadMigration = {
  version: 216,
  name: "show_delegated_unread",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN show_delegated_unread INTEGER NOT NULL DEFAULT 0
  CHECK (show_delegated_unread IN (0, 1));
`,
} as const;
