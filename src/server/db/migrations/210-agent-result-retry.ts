import type { DatabaseMigration } from "../migrate.js";

// The original report keeps sole ownership of completion_callback_id. Each
// explicit retry points to its immediate parent and carries the same callback
// ID separately, so hydration never has to follow an unbounded retry chain.
const invalidRetryParent = `NEW.retry_of_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM queued_inputs AS parent
  WHERE parent.tenant_id = NEW.tenant_id
    AND parent.owner_principal_id = NEW.owner_principal_id
    AND parent.application_thread_id = NEW.application_thread_id
    AND parent.id = NEW.retry_of_id
    AND parent.trigger_kind = NEW.trigger_kind
    AND parent.source_automation_id IS NEW.source_automation_id
    AND parent.source_automation_run_id IS NEW.source_automation_run_id
    AND parent.initiating_agent_thread_id IS NEW.initiating_agent_thread_id
    AND parent.initiating_tool_client_id IS NEW.initiating_tool_client_id
    AND NEW.completion_callback_id IS NULL
    AND NEW.retry_origin_id IS coalesce(parent.completion_callback_id, parent.retry_origin_id)
    AND (NEW.retry_origin_id IS NULL OR (
      parent.state = 'failed' AND parent.failure_reason = 'not_sent'
      AND parent.failure_acknowledged_at IS NOT NULL
      AND parent.text = NEW.text
      AND parent.selected_skill_id IS NEW.selected_skill_id
      AND parent.context_excerpts_json = NEW.context_excerpts_json
      AND parent.task_contexts_json = NEW.task_contexts_json
      AND parent.has_thread_reference_body = NEW.has_thread_reference_body
      AND parent.is_user_input = 0
    ))
)`;

export const agentResultRetryMigration: DatabaseMigration = {
  version: 210,
  name: "agent_result_retry",
  sql: `
-- Waiting for an unreachable conversation must not consume the delivery budget.
ALTER TABLE queued_inputs ADD COLUMN steer_acquisition_retry_count INTEGER NOT NULL DEFAULT 0
  CHECK (steer_acquisition_retry_count BETWEEN 0 AND 30);
-- Settlement checks target expiry even when the retry is behind a failed row.
CREATE INDEX queued_inputs_retrying_steers
  ON queued_inputs(tenant_id, owner_principal_id, application_thread_id, sequence)
  WHERE state = 'retry_wait' AND resolved_delivery_mode = 'steer';
-- One logical submission owns both attempts. The resend slot is spent
-- before dispatch, even if the process exits before observing a reply.
ALTER TABLE queued_inputs ADD COLUMN steer_retry_started_at INTEGER;
ALTER TABLE queued_inputs ADD COLUMN steer_unknown_at INTEGER;
ALTER TABLE queued_inputs ADD COLUMN steer_original_operation_id TEXT;
ALTER TABLE queued_inputs ADD COLUMN steer_resend_allowed INTEGER
  CHECK (steer_resend_allowed IN (0, 1));
-- An unacknowledged write may turn out to be unused even when a second
-- live write was never safe. Stop can veto either path before a reply.
ALTER TABLE queued_inputs ADD COLUMN steer_queue_allowed INTEGER
  CHECK (steer_queue_allowed IN (0, 1));
ALTER TABLE queued_inputs ADD COLUMN steer_resend_id TEXT CHECK (
  steer_resend_id IS NULL OR (
    steer_original_operation_id IS NOT NULL AND steer_resend_id <> steer_original_operation_id
    AND steer_unknown_at IS NOT NULL
  )
);
CREATE UNIQUE INDEX queued_inputs_steer_resend ON queued_inputs(
  tenant_id, owner_principal_id, steer_resend_id) WHERE steer_resend_id IS NOT NULL;
CREATE UNIQUE INDEX queued_inputs_steer_original ON queued_inputs(
  tenant_id, owner_principal_id, steer_original_operation_id) WHERE steer_original_operation_id IS NOT NULL;
CREATE INDEX submission_completion_observations_codex_resend_receipt ON submission_completion_observations(
  tenant_id, owner_principal_id, json_extract(codex_runtime_receipts_json, '$.steerResend.operationId'));
CREATE INDEX submission_completion_observations_codex_resend_input ON submission_completion_observations(
  tenant_id, owner_principal_id, application_thread_id, json_extract(codex_runtime_receipts_json, '$.steerResend.applicationOperationId'));
CREATE TRIGGER queued_inputs_steer_resend_once
BEFORE UPDATE OF steer_resend_id, steer_original_operation_id, steer_resend_allowed ON queued_inputs
WHEN (OLD.steer_resend_id IS NOT NULL AND (
    OLD.steer_resend_id IS NOT NEW.steer_resend_id OR OLD.steer_original_operation_id IS NOT NEW.steer_original_operation_id
  )) OR (OLD.steer_resend_id IS NULL AND NEW.steer_resend_id IS NOT NULL AND (
    OLD.state <> 'uncertain' OR OLD.delivery_mode IS NOT 'steer' OR OLD.steer_resend_allowed IS NOT 1
    OR OLD.reconciliation_token IS NOT NEW.steer_original_operation_id
  ))
BEGIN
  SELECT RAISE(ABORT, 'Invalid linked Steer attempt');
END;
ALTER TABLE queued_inputs ADD COLUMN retry_origin_id TEXT CHECK (
  retry_origin_id IS NULL OR (
    retry_of_id IS NOT NULL AND completion_callback_id IS NULL
    AND trigger_kind = 'user' AND is_user_input = 0
    AND initiating_agent_thread_id IS NULL AND initiating_tool_client_id IS NULL
    AND input_origin_json IS NULL AND resolved_delivery_mode = 'queue'
  )
);
ALTER TABLE queued_inputs ADD COLUMN retry_thread_revision INTEGER CHECK (
  (retry_origin_id IS NULL AND retry_thread_revision IS NULL)
  OR (retry_origin_id IS NOT NULL AND retry_thread_revision IS NOT NULL
    AND retry_thread_revision BETWEEN 0 AND 9007199254740991)
);
-- Existing failures include reports withdrawn by Stop. Never infer permission
-- to pass them from a cleared dispatch timestamp or the "not sent" label.
ALTER TABLE queued_inputs ADD COLUMN non_blocking_failure INTEGER NOT NULL DEFAULT 0 CHECK (
  non_blocking_failure = 0 OR (
    non_blocking_failure = 1 AND state = 'failed' AND (
      (failure_reason IS 'not_sent' AND (completion_callback_id IS NOT NULL OR retry_origin_id IS NOT NULL)
        AND is_user_input = 0 AND dispatch_started_at IS NULL)
      OR (failure_reason IS NULL AND dispatch_started_at IS NOT NULL AND steer_original_operation_id IS NOT NULL)
    )
  )
);

-- Inventory counts every active input but suppresses the attention badge
-- for retired Steers. Keep the scoped summary lookup covering both facts.
DROP INDEX queued_inputs_application_summary;
CREATE INDEX queued_inputs_application_summary
  ON queued_inputs(tenant_id, owner_principal_id, application_thread_id,
    state, failure_acknowledged_at, non_blocking_failure, failure_reason)
  WHERE state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
    OR (state = 'failed' AND failure_acknowledged_at IS NULL);

DROP TRIGGER queued_inputs_trigger_provenance_insert;
DROP TRIGGER queued_inputs_trigger_provenance_update;
CREATE TRIGGER queued_inputs_trigger_provenance_insert
BEFORE INSERT ON queued_inputs
WHEN (${invalidRetryParent}) OR (NEW.retry_origin_id IS NOT NULL AND NEW.state <> 'pending')
BEGIN
  SELECT RAISE(ABORT, 'Queued input retry provenance is invalid');
END;

CREATE TRIGGER queued_inputs_trigger_provenance_update
BEFORE UPDATE OF tenant_id, owner_principal_id, id, application_thread_id,
  mutation_id, retry_of_id, trigger_kind, source_automation_id,
  source_automation_run_id, initiating_agent_thread_id,
  initiating_tool_client_id, completion_callback_id ON queued_inputs
WHEN (${invalidRetryParent}) OR (NEW.trigger_kind = 'automation' AND NOT EXISTS (
  SELECT 1 FROM automation_runs AS run
  WHERE run.tenant_id = NEW.tenant_id
    AND run.owner_principal_id = NEW.owner_principal_id
    AND run.automation_id = NEW.source_automation_id
    AND run.id = NEW.source_automation_run_id
    AND coalesce(run.child_thread_id, run.anchor_thread_id) =
      NEW.application_thread_id
    AND (NEW.retry_of_id IS NOT NULL
      OR run.dispatch_mutation_id = NEW.mutation_id)
))
BEGIN
  SELECT RAISE(ABORT, 'Queued input trigger provenance is invalid');
END;

CREATE TRIGGER queued_inputs_report_provenance_immutable
BEFORE UPDATE OF retry_origin_id, retry_thread_revision, retry_of_id, text,
  selected_skill_id, context_excerpts_json, task_contexts_json, input_origin_json
ON queued_inputs
WHEN OLD.retry_origin_id IS NOT NEW.retry_origin_id
  OR OLD.retry_thread_revision IS NOT NEW.retry_thread_revision
  OR OLD.retry_origin_id IS NOT NULL OR OLD.completion_callback_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'Queued agent result provenance is immutable');
END;

CREATE TRIGGER queued_inputs_report_failure_immutable
BEFORE UPDATE OF non_blocking_failure, failure_reason ON queued_inputs
WHEN OLD.state = 'failed' AND (OLD.retry_origin_id IS NOT NULL OR OLD.completion_callback_id IS NOT NULL)
  AND NOT (OLD.failure_reason IS NULL AND OLD.non_blocking_failure = 1
    AND (NEW.state = 'accepted' OR (OLD.steer_queue_allowed IS 1 AND NEW.steer_queue_allowed IS 0
      AND NEW.state = 'pending' AND NEW.resolved_delivery_mode = 'queue'))
    AND NEW.non_blocking_failure = 0 AND NEW.failure_reason IS NULL AND OLD.failure_acknowledged_at IS NULL)
  AND (OLD.non_blocking_failure IS NOT NEW.non_blocking_failure OR OLD.failure_reason IS NOT NEW.failure_reason)
BEGIN
  SELECT RAISE(ABORT, 'Queued agent result failure evidence is immutable');
END;
`,
};
