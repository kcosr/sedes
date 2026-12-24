export const queuePauseMigration = {
  version: 211,
  name: "queue_pause",
  sql: `
-- Several Stop requests may overlap. A proven rejection deletes only that
-- operation's receipt, so the other holds continue to fence dispatch.
CREATE TABLE thread_queue_pauses (
  tenant_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  application_thread_id TEXT NOT NULL,
  stop_id TEXT NOT NULL,
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)),
  PRIMARY KEY (tenant_id, owner_principal_id, application_thread_id, stop_id),
  FOREIGN KEY (tenant_id, owner_principal_id, application_thread_id)
    REFERENCES thread_principal_state(tenant_id, principal_id, thread_id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, owner_principal_id, stop_id)
    REFERENCES mutation_receipts(tenant_id, principal_id, mutation_id)
    ON DELETE CASCADE
) STRICT;

-- A force reset retires the corresponding Stop even before settlement.
CREATE TRIGGER thread_queue_pause_abandoned
AFTER UPDATE OF result_code ON mutation_receipts
WHEN NEW.operation_kind = 'conversation_interrupt' AND NEW.result_code = 'abandoned'
BEGIN
  DELETE FROM thread_queue_pauses
    WHERE tenant_id = NEW.tenant_id AND owner_principal_id = NEW.principal_id
      AND application_thread_id = NEW.thread_id AND stop_id = NEW.mutation_id;
END;

-- Removing the final waiting input via Restore, Delete, Dismiss, or force
-- reset restores ordinary idle behavior in the same transaction. An in-flight
-- Stop still fences arrivals until its own outcome and settlement are known.
CREATE TRIGGER thread_queue_pause_empty
AFTER UPDATE OF state, failure_acknowledged_at ON queued_inputs
WHEN NEW.state IN ('accepted', 'cancelled')
  OR (NEW.state = 'failed' AND NEW.failure_acknowledged_at IS NOT NULL)
BEGIN
  DELETE FROM thread_queue_pauses
    WHERE tenant_id = NEW.tenant_id AND owner_principal_id = NEW.owner_principal_id
      AND application_thread_id = NEW.application_thread_id AND settled = 1
      AND NOT EXISTS (
        SELECT 1 FROM queued_inputs AS q
        WHERE q.tenant_id = NEW.tenant_id AND q.owner_principal_id = NEW.owner_principal_id
          AND q.application_thread_id = NEW.application_thread_id
          AND (q.state IN ('pending','retry_wait','dispatching','uncertain')
            OR (q.state = 'failed' AND q.failure_acknowledged_at IS NULL))
      );
END;
`,
} as const;
