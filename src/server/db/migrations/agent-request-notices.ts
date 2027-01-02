// One receipt per blocking request, independent of the one-shot final result.
// Multiple requests from a single send can share a single queued wake.
export const agentRequestNoticesSql = `
CREATE TABLE agent_request_notices (
  tenant_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  callback_id TEXT NOT NULL,
  request_identity TEXT NOT NULL,
  caller_thread_id TEXT NOT NULL,
  notice_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('approval','questionnaire','human_only')),
  actionable INTEGER NOT NULL CHECK (actionable IN (0,1)),
  queued_input_id TEXT,
  PRIMARY KEY (tenant_id, owner_principal_id, callback_id, request_identity),
  FOREIGN KEY (tenant_id, owner_principal_id, callback_id)
    REFERENCES thread_completion_callbacks(tenant_id, owner_principal_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, owner_principal_id, caller_thread_id, queued_input_id)
    REFERENCES queued_inputs(tenant_id, owner_principal_id, application_thread_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX agent_request_notices_caller ON agent_request_notices(
  tenant_id, owner_principal_id, caller_thread_id, queued_input_id
);

-- An unqueued wake has no further purpose once its send is terminal.
-- Pending queue rows remain linked until the dispatcher withdraws them.
CREATE TRIGGER discard_unqueued_request_notices AFTER UPDATE OF state ON thread_completion_callbacks
WHEN OLD.state = 'registered' AND NEW.state <> 'registered'
BEGIN
  DELETE FROM agent_request_notices WHERE tenant_id = NEW.tenant_id
    AND owner_principal_id = NEW.owner_principal_id AND callback_id = NEW.id AND queued_input_id IS NULL;
END;
`;
