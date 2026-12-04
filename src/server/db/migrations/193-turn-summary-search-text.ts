import type { DatabaseMigration } from "../migrate.js";

export const turnSummarySearchTextMigration: DatabaseMigration = {
  version: 193,
  name: "turn_summary_search_text",
  sql: `
-- Keep the case-folded projection next to its source so misses do not call
-- into JavaScript for every saved summary. The original remains authoritative.
ALTER TABLE turn_summaries ADD COLUMN summary_search_text TEXT;
UPDATE turn_summaries SET summary_search_text = sedes_lower(summary_text)
WHERE summary_text IS NOT NULL;

CREATE TRIGGER turn_summary_search_insert AFTER INSERT ON turn_summaries
WHEN NEW.summary_text IS NOT NULL
BEGIN
  UPDATE turn_summaries SET summary_search_text = sedes_lower(NEW.summary_text)
  WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.principal_id
    AND thread_id = NEW.thread_id AND turn_id = NEW.turn_id;
END;

CREATE TRIGGER turn_summary_search_update AFTER UPDATE OF summary_text ON turn_summaries
WHEN OLD.summary_text IS NOT NEW.summary_text
BEGIN
  UPDATE turn_summaries SET summary_search_text = CASE WHEN NEW.summary_text IS NOT NULL THEN sedes_lower(NEW.summary_text) END
  WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.principal_id
    AND thread_id = NEW.thread_id AND turn_id = NEW.turn_id;
END;
`,
};
