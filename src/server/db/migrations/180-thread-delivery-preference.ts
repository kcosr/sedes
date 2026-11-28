import type { DatabaseMigration } from "../migrate.js";

export const threadDeliveryPreferenceMigration: DatabaseMigration = {
  version: 180,
  name: "thread_delivery_preference",
  sql: `
    ALTER TABLE thread_principal_state ADD COLUMN delivery_mode TEXT NOT NULL
      DEFAULT 'steer' CHECK (delivery_mode IN ('steer', 'queue'));
    ALTER TABLE thread_principal_state ADD COLUMN delivery_mode_revision INTEGER NOT NULL
      DEFAULT 0 CHECK (delivery_mode_revision >= 0);
  `,
};
