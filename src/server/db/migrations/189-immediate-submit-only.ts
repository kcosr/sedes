import type { DatabaseMigration } from "../migrate.js";

/** Preserve the single-attempt delivery policy during crash reconciliation. */
export const immediateSubmitOnlyMigration: DatabaseMigration = {
  version: 189,
  name: "immediate_submit_only",
  sql: `
ALTER TABLE queued_inputs ADD COLUMN immediate_submit_only INTEGER NOT NULL DEFAULT 0
  CHECK (immediate_submit_only IN (0, 1)
    AND (immediate_submit_only = 0 OR state NOT IN ('pending', 'retry_wait')));
`,
};
