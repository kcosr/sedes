import type { DatabaseMigration } from "../migrate.js";

export const threadReplyViewPreferenceMigration: DatabaseMigration = {
  version: 187,
  name: "thread_reply_view_preference",
  sql: `
    ALTER TABLE thread_principal_state ADD COLUMN reply_view TEXT NOT NULL
      DEFAULT 'default' CHECK (reply_view IN ('default', 'full', 'summary'));
    ALTER TABLE thread_principal_state ADD COLUMN reply_view_revision INTEGER NOT NULL
      DEFAULT 0 CHECK (reply_view_revision >= 0);
  `,
};
