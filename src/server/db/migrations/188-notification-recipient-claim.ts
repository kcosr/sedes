import type { DatabaseMigration } from "../migrate.js";

export const notificationRecipientClaimMigration: DatabaseMigration = {
  version: 188,
  name: "notification_recipient_claim",
  sql: `
    ALTER TABLE notification_event_consumption ADD COLUMN consumed_channels TEXT NOT NULL
      DEFAULT 'all' CHECK (consumed_channels IN ('recipient_only', 'all'));
  `,
};
