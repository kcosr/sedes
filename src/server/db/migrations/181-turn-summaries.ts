import type { DatabaseMigration } from "../migrate.js";

export const turnSummariesMigration: DatabaseMigration = {
  version: 181,
  name: "turn_summaries",
  sql: `
CREATE TABLE turn_summaries (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  latest_delivery_id TEXT,
  published_delivery_id TEXT,
  source_digest TEXT NOT NULL CHECK (length(source_digest) = 64),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  summary_text TEXT CHECK (summary_text IS NULL OR length(CAST(summary_text AS BLOB)) BETWEEN 1 AND 16384),
  origin TEXT CHECK (origin IN ('automatic','manual')),
  PRIMARY KEY (tenant_id, principal_id, thread_id, turn_id),
  FOREIGN KEY (tenant_id, principal_id, thread_id)
    REFERENCES thread_principal_state(tenant_id, principal_id, thread_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE summary_delivery_receipts (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  source_thread_id TEXT NOT NULL,
  source_turn_id TEXT NOT NULL,
  recipient_thread_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  previous_delivery_id TEXT,
  first_send_disposition TEXT CHECK (first_send_disposition IN ('aborted','force_reset')),
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('submit','steer','queue')),
  source_digest TEXT NOT NULL CHECK (length(source_digest) = 64),
  origin TEXT NOT NULL CHECK (origin IN ('automatic','manual')),
  dispatch_generation INTEGER,
  user_input_revision INTEGER,
  source_client_id TEXT,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  decision_hash TEXT CHECK (decision_hash IS NULL OR length(decision_hash) = 64),
  decision_revision INTEGER,
  CHECK ((decision_hash IS NULL) = (decision_revision IS NULL)),
  PRIMARY KEY (tenant_id, principal_id, delivery_id),
  UNIQUE (tenant_id, principal_id, recipient_thread_id, operation_id),
  FOREIGN KEY (tenant_id, principal_id, source_thread_id)
    REFERENCES thread_principal_state(tenant_id, principal_id, thread_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX summary_delivery_by_recipient ON summary_delivery_receipts
  (tenant_id, principal_id, recipient_thread_id) WHERE decision_revision IS NULL;

-- An unbound first input can be proven unpersisted after the admission slot was
-- reserved. Restore its actual predecessor only if this reservation still wins.
-- Following that chain (instead of sorting by digest) cannot revive work that
-- was retired when history changed and later happened to regain the same text.
CREATE TRIGGER turn_summary_unpersisted_first_send AFTER UPDATE OF first_send_disposition ON summary_delivery_receipts
WHEN NEW.first_send_disposition = 'aborted' AND OLD.first_send_disposition IS NULL
BEGIN
  UPDATE turn_summaries SET latest_delivery_id = (
    WITH RECURSIVE predecessors(id, prior, disposition) AS (
      SELECT delivery_id, previous_delivery_id, first_send_disposition FROM summary_delivery_receipts
        WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.principal_id AND delivery_id = NEW.previous_delivery_id
      UNION ALL
      SELECT d.delivery_id, d.previous_delivery_id, d.first_send_disposition
        FROM predecessors p JOIN summary_delivery_receipts d ON d.delivery_id = p.prior
        WHERE d.tenant_id = NEW.tenant_id AND d.principal_id = NEW.principal_id AND p.disposition = 'aborted'
    )
    SELECT id FROM predecessors WHERE disposition IS NOT 'aborted' LIMIT 1
  ) WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.principal_id AND thread_id = NEW.source_thread_id
      AND turn_id = NEW.source_turn_id AND latest_delivery_id = NEW.delivery_id AND source_digest = NEW.source_digest;
END;

CREATE TRIGGER turn_summary_recipient_deleted AFTER DELETE ON thread_principal_state
BEGIN
  UPDATE summary_delivery_receipts SET revoked = 1
    WHERE tenant_id = OLD.tenant_id AND principal_id = OLD.principal_id
    AND recipient_thread_id = OLD.thread_id AND decision_revision IS NULL;
END;
`,
};
