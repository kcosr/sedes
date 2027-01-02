import type { DatabaseMigration } from "../migrate.js";
import { agentRequestNoticesSql } from "./agent-request-notices.js";

export const delegatedRequestsMigration: DatabaseMigration = {
  version: 217,
  name: "delegated_requests",
  sql: `
CREATE TABLE thread_delegation_settings (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('off','notify','questions','decide')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (tenant_id, principal_id, thread_id),
  FOREIGN KEY (tenant_id, principal_id, thread_id)
    REFERENCES thread_principal_state(tenant_id, principal_id, thread_id) ON DELETE CASCADE
) STRICT;

ALTER TABLE question_requests ADD COLUMN delegated_callback_id TEXT;
ALTER TABLE question_requests ADD COLUMN delegated_revision INTEGER;
ALTER TABLE question_requests ADD COLUMN source_turn_id TEXT;
CREATE INDEX delegated_question_callback ON question_requests(tenant_id,principal_id,delegated_callback_id)
  WHERE delegated_callback_id IS NOT NULL AND payload_json IS NOT NULL;

-- A reset invalidates outstanding inbox delegations even if the original
-- result callback was delivered before the reset.
CREATE TRIGGER reset_delegated_questions AFTER INSERT ON thread_force_reset_receipts
BEGIN
  UPDATE question_requests SET delegated_callback_id = NULL, delegated_revision = NULL
  WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.principal_id AND payload_json IS NOT NULL
    AND delegated_callback_id IS NOT NULL AND (thread_id = NEW.thread_id OR delegated_callback_id IN (
      SELECT id FROM thread_completion_callbacks WHERE tenant_id = NEW.tenant_id AND owner_principal_id = NEW.principal_id
      AND caller_thread_id = NEW.thread_id
    ));
END;
${agentRequestNoticesSql}
`,
};
