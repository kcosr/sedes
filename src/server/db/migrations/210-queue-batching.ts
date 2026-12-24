import type { DatabaseMigration } from "../migrate.js";

/**
 * One separately claimable delivery per batch. Keep the originals and their
 * immutable admission identities. A deferred key permits retiring the originals
 * and reusing the first sequence inside the same claim transaction.
 *
 * Rebuild the table to widen its state checks and replace unconditional sequence
 * uniqueness. Preserve the v134 trigger order and subsequent indexes. Old inputs
 * lack positively recorded sources and stay ineligible for grouping.
 */
export const queueBatchingMigration: DatabaseMigration = {
  version: 210,
  name: "queue_batching",
  requiresForeignKeysDisabled: true,
  requiresLegacyAlterTable: true,
  verifyDatabaseIntegrity: true,
  sql: `
CREATE TABLE queued_inputs_v210 (
  tenant_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  application_thread_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  mutation_id TEXT NOT NULL CHECK (length(mutation_id) BETWEEN 1 AND 128),
  text TEXT NOT NULL CHECK (length(CAST(text AS BLOB)) <= 262144),
  state TEXT NOT NULL CHECK (state IN (
    'pending', 'retry_wait', 'dispatching', 'accepted', 'uncertain',
    'failed', 'cancelled', 'combined'
  )),
  retry_of_id TEXT CHECK (
    retry_of_id IS NULL OR length(retry_of_id) BETWEEN 1 AND 128
  ),
  created_at INTEGER NOT NULL,
  dispatch_started_at INTEGER,
  accepted_at INTEGER,
  resolved_at INTEGER,
  reconciliation_token TEXT CHECK (
    reconciliation_token IS NULL OR length(reconciliation_token) BETWEEN 1 AND 512
  ),
  retry_anchor TEXT CHECK (
    retry_anchor IS NULL OR length(CAST(retry_anchor AS BLOB)) BETWEEN 1 AND 4096
  ),
  backend_correlation TEXT CHECK (
    backend_correlation IS NULL OR length(backend_correlation) BETWEEN 1 AND 512
  ),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  invalid_state_requeues INTEGER NOT NULL DEFAULT 0
    CHECK (invalid_state_requeues BETWEEN 0 AND 1),
  next_attempt_at INTEGER,
  diagnostic TEXT CHECK (
    diagnostic IS NULL OR length(diagnostic) BETWEEN 1 AND 500
  ),
  failure_acknowledged_at INTEGER,
  trigger_kind TEXT NOT NULL DEFAULT 'user'
    CHECK (trigger_kind IN ('user', 'automation')),
  source_automation_id TEXT CHECK (
    source_automation_id IS NULL OR length(source_automation_id) BETWEEN 1 AND 128
  ),
  source_automation_run_id TEXT CHECK (
    source_automation_run_id IS NULL
    OR length(source_automation_run_id) BETWEEN 1 AND 128
  ),
  selected_skill_id TEXT CHECK (
    selected_skill_id IS NULL OR length(selected_skill_id) BETWEEN 1 AND 160
  ),
  context_excerpts_json TEXT NOT NULL DEFAULT '[]'
  CHECK (
    json_valid(context_excerpts_json)
    AND json_type(context_excerpts_json) = 'array'
    AND length(CAST(context_excerpts_json AS BLOB)) <= 4194304
  ),
  delivery_mode TEXT CHECK (
    delivery_mode IS NULL OR delivery_mode IN ('submit', 'steer')
  ),
  cancellation_mutation_id TEXT CHECK (
    cancellation_mutation_id IS NULL
    OR length(cancellation_mutation_id) BETWEEN 1 AND 128
  ),
  cancellation_request_fingerprint TEXT CHECK (
    cancellation_request_fingerprint IS NULL
    OR length(cancellation_request_fingerprint) = 64
  ),
  initiating_agent_thread_id TEXT CHECK (
    initiating_agent_thread_id IS NULL
    OR length(initiating_agent_thread_id) BETWEEN 1 AND 128
  ),
  initiating_tool_client_id TEXT CHECK (
    initiating_tool_client_id IS NULL OR length(initiating_tool_client_id) = 36
  ),
  task_contexts_json TEXT NOT NULL DEFAULT '[]'
  CHECK (
    json_valid(task_contexts_json)
    AND json_type(task_contexts_json) = 'array'
    AND length(CAST(task_contexts_json AS BLOB)) <= 4194304
  ),
  requested_delivery_mode TEXT CHECK (
    requested_delivery_mode IS NULL
    OR requested_delivery_mode IN ('submit', 'queue')
  ),
  requested_thread_revision INTEGER CHECK (
    requested_thread_revision IS NULL OR requested_thread_revision >= 0
  ),
  requested_draft_revision INTEGER CHECK (
    requested_draft_revision IS NULL OR requested_draft_revision >= 0
  ),
  requested_steer_target_json TEXT CHECK (
    requested_steer_target_json IS NULL
    OR (json_valid(requested_steer_target_json) AND (
      (json_extract(requested_steer_target_json, '$.kind') = 'conversation' AND json_remove(requested_steer_target_json, '$.kind') = '{}')
      OR (json_extract(requested_steer_target_json, '$.kind') = 'turn'
        AND json_type(requested_steer_target_json, '$.turnId') = 'text'
        AND length(json_extract(requested_steer_target_json, '$.turnId')) BETWEEN 1 AND 160
        AND json_remove(requested_steer_target_json, '$.kind', '$.turnId') = '{}')
    )) IS TRUE
  ),
  steer_fallback_at INTEGER CHECK (
    steer_fallback_at IS NULL OR steer_fallback_at >= 0
  ),
  resolved_delivery_mode TEXT NOT NULL DEFAULT 'queue' CHECK (
    resolved_delivery_mode IN ('submit', 'steer', 'queue')
  ),
  resolved_steer_target_json TEXT CHECK (
    resolved_steer_target_json IS NULL
    OR (json_valid(resolved_steer_target_json) AND (
      (json_extract(resolved_steer_target_json, '$.kind') = 'conversation' AND json_remove(resolved_steer_target_json, '$.kind') = '{}')
      OR (json_extract(resolved_steer_target_json, '$.kind') = 'turn'
        AND json_type(resolved_steer_target_json, '$.turnId') = 'text'
        AND length(json_extract(resolved_steer_target_json, '$.turnId')) BETWEEN 1 AND 160
        AND json_remove(resolved_steer_target_json, '$.kind', '$.turnId') = '{}')
    )) IS TRUE
  ),
  completion_callback_id TEXT CHECK (
    completion_callback_id IS NULL OR length(completion_callback_id) = 36
  ),
  input_origin_json TEXT CHECK (input_origin_json IS NULL OR json_valid(input_origin_json)),
  failure_reason TEXT CHECK (failure_reason IS NULL OR failure_reason = 'not_sent'),
  is_user_input INTEGER NOT NULL DEFAULT 0
  CHECK (is_user_input IN (0, 1)),
  has_thread_reference_body INTEGER NOT NULL DEFAULT 0
  CHECK (has_thread_reference_body IN (0, 1) AND
    (has_thread_reference_body = 0 OR (is_user_input = 1 AND trigger_kind = 'user' AND input_origin_json IS NULL))),
  immediate_submit_only INTEGER NOT NULL DEFAULT 0
  CHECK (immediate_submit_only IN (0, 1)
    AND (immediate_submit_only = 0 OR state NOT IN ('pending', 'retry_wait'))),
  admission_source TEXT CHECK (admission_source IN (
    'composer', 'voice_recording', 'direct_input', 'question_response', 'page_response',
    'thread_notification', 'automatic_retry', 'automation', 'agent_control',
    'principal_client_control', 'completion_callback', 'batch', 'retry'
  )),
  callback_outcome TEXT CHECK (
    callback_outcome IS NULL OR (
      completion_callback_id IS NOT NULL AND callback_outcome IN ('completed', 'interrupted', 'failed')
    )
  ),
  combined_into_id TEXT,
  prior_claim TEXT CHECK (prior_claim IN ('submit', 'steer', 'manual')),
  batch_size INTEGER NOT NULL DEFAULT 1 CHECK (batch_size BETWEEN 1 AND 500),
  retry_origin_id TEXT,
  PRIMARY KEY (tenant_id, owner_principal_id, id),
  FOREIGN KEY (tenant_id, owner_principal_id, application_thread_id, combined_into_id)
    REFERENCES queued_inputs(tenant_id, owner_principal_id, application_thread_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, owner_principal_id, application_thread_id, retry_origin_id)
    REFERENCES queued_inputs(tenant_id, owner_principal_id, application_thread_id, id)
    ON DELETE RESTRICT,
  CHECK ((state = 'combined') = (combined_into_id IS NOT NULL)),
  CHECK (combined_into_id IS NULL OR (
    id <> combined_into_id AND batch_size = 1 AND retry_of_id IS NULL
    AND admission_source IS NOT NULL AND admission_source IN ('composer', 'completion_callback')
    AND trigger_kind = 'user' AND dispatch_started_at IS NULL AND delivery_mode IS NULL
  )),
  CHECK (batch_size = 1 OR (
    trigger_kind = 'user' AND admission_source IS NOT NULL
    AND (admission_source = 'batch' OR (admission_source = 'retry' AND retry_origin_id IS NOT NULL))
    AND completion_callback_id IS NULL AND input_origin_json IS NULL
    AND initiating_agent_thread_id IS NULL AND initiating_tool_client_id IS NULL
  )),
  CHECK (retry_origin_id IS NULL OR (
    retry_of_id IS NOT NULL AND id <> retry_origin_id AND admission_source IS 'retry'
  )),
  UNIQUE (tenant_id, owner_principal_id, application_thread_id, mutation_id),
  UNIQUE (tenant_id, owner_principal_id, application_thread_id, id),
  FOREIGN KEY (tenant_id, owner_principal_id, application_thread_id)
    REFERENCES application_threads(tenant_id, owner_principal_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, owner_principal_id, application_thread_id, retry_of_id)
    REFERENCES queued_inputs(
      tenant_id, owner_principal_id, application_thread_id, id
    ) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, owner_principal_id, initiating_agent_thread_id)
    REFERENCES application_threads(tenant_id, owner_principal_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, owner_principal_id, initiating_tool_client_id)
    REFERENCES principal_agent_tool_clients(tenant_id, owner_principal_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, owner_principal_id, completion_callback_id)
    REFERENCES thread_completion_callbacks(tenant_id, owner_principal_id, id)
    ON DELETE RESTRICT,
  CHECK (retry_of_id IS NULL OR retry_of_id <> id),
  CHECK (
    (trigger_kind = 'automation'
      AND source_automation_id IS NOT NULL
      AND source_automation_run_id IS NOT NULL
      AND initiating_agent_thread_id IS NULL
      AND initiating_tool_client_id IS NULL
      AND completion_callback_id IS NULL)
    OR (trigger_kind = 'user'
      AND source_automation_id IS NULL
      AND source_automation_run_id IS NULL
      AND ((completion_callback_id IS NOT NULL
          AND initiating_agent_thread_id IS NULL
          AND initiating_tool_client_id IS NULL
          AND retry_of_id IS NULL)
        OR (completion_callback_id IS NULL
          AND NOT (initiating_agent_thread_id IS NOT NULL
            AND initiating_tool_client_id IS NOT NULL))))
  ),
  CHECK (
    (requested_delivery_mode IS NULL
      AND requested_thread_revision IS NULL
      AND requested_draft_revision IS NULL
      AND requested_steer_target_json IS NULL)
    OR (retry_origin_id IS NOT NULL AND is_user_input = 0
      AND requested_thread_revision IS NOT NULL AND requested_delivery_mode IS NULL
      AND requested_draft_revision IS NULL AND requested_steer_target_json IS NULL)
    OR (completion_callback_id IS NULL
      AND requested_delivery_mode IS NOT NULL
      AND requested_thread_revision IS NOT NULL
      AND requested_draft_revision IS NOT NULL
      AND trigger_kind = 'user'
      AND source_automation_id IS NULL AND source_automation_run_id IS NULL
      AND initiating_agent_thread_id IS NULL
      AND initiating_tool_client_id IS NULL
      AND retry_of_id IS NULL)
    OR (completion_callback_id IS NOT NULL
      AND requested_delivery_mode IS NOT NULL
      AND requested_thread_revision IS NULL
      AND requested_draft_revision IS NULL)
  ),
  CHECK (
    requested_steer_target_json IS NULL OR (
      requested_delivery_mode = 'queue'
      AND ((completion_callback_id IS NOT NULL
          AND requested_thread_revision IS NULL
          AND requested_draft_revision IS NULL)
        OR (completion_callback_id IS NULL
          AND requested_thread_revision IS NOT NULL
          AND requested_draft_revision IS NOT NULL))
    )
  ),
  CHECK (
    steer_fallback_at IS NULL OR (
      requested_steer_target_json IS NOT NULL
      AND requested_delivery_mode = 'queue'
    )
  ),
  CHECK ((resolved_delivery_mode = 'steer') =
    (resolved_steer_target_json IS NOT NULL)),
  CHECK (
    (state IN ('pending', 'retry_wait')
      AND dispatch_started_at IS NULL AND accepted_at IS NULL
      AND resolved_at IS NULL AND reconciliation_token IS NULL
      AND retry_anchor IS NULL)
    OR (state IN ('dispatching', 'uncertain')
      AND dispatch_started_at IS NOT NULL AND accepted_at IS NULL
      AND resolved_at IS NULL AND reconciliation_token IS NOT NULL
      AND retry_anchor IS NOT NULL)
    OR (state = 'accepted'
      AND dispatch_started_at IS NOT NULL AND accepted_at IS NOT NULL
      AND resolved_at IS NOT NULL AND reconciliation_token IS NULL
      AND retry_anchor IS NULL)
    OR (state IN ('failed', 'cancelled', 'combined')
      AND resolved_at IS NOT NULL AND accepted_at IS NULL
      AND reconciliation_token IS NULL AND retry_anchor IS NULL)
  ),
  CHECK (backend_correlation IS NULL OR state IN ('uncertain', 'accepted')),
  CHECK (state <> 'failed' OR diagnostic IS NOT NULL),
  CHECK ((state = 'retry_wait' AND next_attempt_at IS NOT NULL)
    OR (state <> 'retry_wait' AND next_attempt_at IS NULL)),
  CHECK (failure_acknowledged_at IS NULL OR (
    state = 'failed' AND resolved_at IS NOT NULL
    AND failure_acknowledged_at >= resolved_at
  ))
) STRICT;

INSERT INTO queued_inputs_v210 (
  tenant_id, owner_principal_id, id, application_thread_id, sequence, mutation_id,
  text, state, retry_of_id, created_at, dispatch_started_at, accepted_at,
  resolved_at, reconciliation_token, retry_anchor, backend_correlation, retry_count,
  invalid_state_requeues, next_attempt_at, diagnostic, failure_acknowledged_at,
  trigger_kind, source_automation_id, source_automation_run_id, selected_skill_id,
  context_excerpts_json, delivery_mode, cancellation_mutation_id,
  cancellation_request_fingerprint, initiating_agent_thread_id,
  initiating_tool_client_id, task_contexts_json, requested_delivery_mode,
  requested_thread_revision, requested_draft_revision, requested_steer_target_json,
  steer_fallback_at, resolved_delivery_mode, resolved_steer_target_json,
  completion_callback_id, input_origin_json, failure_reason, is_user_input,
  has_thread_reference_body, immediate_submit_only
)
SELECT
  tenant_id, owner_principal_id, id, application_thread_id, sequence, mutation_id,
  text, state, retry_of_id, created_at, dispatch_started_at, accepted_at,
  resolved_at, reconciliation_token, retry_anchor, backend_correlation, retry_count,
  invalid_state_requeues, next_attempt_at, diagnostic, failure_acknowledged_at,
  trigger_kind, source_automation_id, source_automation_run_id, selected_skill_id,
  context_excerpts_json, delivery_mode, cancellation_mutation_id,
  cancellation_request_fingerprint, initiating_agent_thread_id,
  initiating_tool_client_id, task_contexts_json, requested_delivery_mode,
  requested_thread_revision, requested_draft_revision, requested_steer_target_json,
  steer_fallback_at, resolved_delivery_mode, resolved_steer_target_json,
  completion_callback_id, input_origin_json, failure_reason, is_user_input,
  has_thread_reference_body, immediate_submit_only
FROM queued_inputs;

DROP TABLE queued_inputs;
ALTER TABLE queued_inputs_v210 RENAME TO queued_inputs;

CREATE UNIQUE INDEX queued_inputs_delivery_sequence
  ON queued_inputs(tenant_id, owner_principal_id, application_thread_id, sequence)
  WHERE combined_into_id IS NULL;

CREATE UNIQUE INDEX queued_inputs_member_sequence
  ON queued_inputs(tenant_id, owner_principal_id, application_thread_id, sequence)
  WHERE combined_into_id IS NOT NULL;

CREATE INDEX queued_inputs_batch_members
  ON queued_inputs(tenant_id, owner_principal_id, application_thread_id, combined_into_id, sequence)
  WHERE combined_into_id IS NOT NULL;

CREATE INDEX queued_inputs_batch_retries
  ON queued_inputs(tenant_id, owner_principal_id, application_thread_id, retry_origin_id, sequence DESC)
  WHERE retry_origin_id IS NOT NULL;

CREATE INDEX queued_inputs_application_summary
  ON queued_inputs(
    tenant_id, owner_principal_id, application_thread_id,
    sequence, state, failure_acknowledged_at, batch_size
  )
  WHERE state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
    OR (state = 'failed' AND failure_acknowledged_at IS NULL);

-- Queue observers need active requests, automation receipts and failures
-- for the sending agent. Do not scan or hydrate retained conversation history.
CREATE INDEX queued_inputs_durable_observation
  ON queued_inputs(tenant_id, owner_principal_id, application_thread_id, sequence)
  WHERE state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
    OR trigger_kind = 'automation'
    OR (initiating_agent_thread_id IS NOT NULL AND state IN ('cancelled', 'failed'));

CREATE UNIQUE INDEX queued_inputs_cancellation_mutation
  ON queued_inputs(
    tenant_id, owner_principal_id, application_thread_id,
    cancellation_mutation_id
  ) WHERE cancellation_mutation_id IS NOT NULL;

CREATE UNIQUE INDEX queued_inputs_completion_callback
  ON queued_inputs(tenant_id, owner_principal_id, completion_callback_id)
  WHERE completion_callback_id IS NOT NULL;

CREATE INDEX queued_inputs_dispatch
  ON queued_inputs(
    state, next_attempt_at, tenant_id, owner_principal_id,
    application_thread_id, sequence
  ) WHERE state IN ('pending', 'retry_wait');

CREATE UNIQUE INDEX queued_inputs_one_explicit_retry
  ON queued_inputs(
    tenant_id, owner_principal_id, application_thread_id, retry_of_id
  ) WHERE retry_of_id IS NOT NULL;

CREATE TRIGGER queued_inputs_completion_callback_insert
BEFORE INSERT ON queued_inputs
WHEN NEW.completion_callback_id IS NOT NULL AND (
  NEW.trigger_kind <> 'user'
  OR NEW.source_automation_id IS NOT NULL
  OR NEW.source_automation_run_id IS NOT NULL
  OR NEW.initiating_agent_thread_id IS NOT NULL
  OR NEW.initiating_tool_client_id IS NOT NULL
  OR NEW.retry_of_id IS NOT NULL
  OR NEW.requested_thread_revision IS NOT NULL
  OR NEW.requested_draft_revision IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM thread_completion_callbacks AS callback
    WHERE callback.tenant_id = NEW.tenant_id
      AND callback.owner_principal_id = NEW.owner_principal_id
      AND callback.id = NEW.completion_callback_id
      AND callback.caller_thread_id = NEW.application_thread_id
      AND callback.state = 'registered'
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Completion callback queue provenance is invalid');
END;

CREATE TRIGGER queued_inputs_agent_control_provenance_insert
BEFORE INSERT ON queued_inputs
WHEN NEW.initiating_agent_thread_id IS NOT NULL AND (
  NEW.trigger_kind <> 'user'
  OR NEW.source_automation_id IS NOT NULL
  OR NEW.source_automation_run_id IS NOT NULL
  OR NEW.initiating_tool_client_id IS NOT NULL
  OR NEW.completion_callback_id IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM application_threads AS source
    WHERE source.tenant_id = NEW.tenant_id
      AND source.owner_principal_id = NEW.owner_principal_id
      AND source.id = NEW.initiating_agent_thread_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Agent-control queue source thread is invalid');
END;

CREATE TRIGGER queued_inputs_principal_client_provenance_insert
BEFORE INSERT ON queued_inputs
WHEN NEW.initiating_tool_client_id IS NOT NULL AND (
  NEW.trigger_kind <> 'user'
  OR NEW.source_automation_id IS NOT NULL
  OR NEW.source_automation_run_id IS NOT NULL
  OR NEW.initiating_agent_thread_id IS NOT NULL
  OR NEW.completion_callback_id IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM principal_agent_tool_clients AS client
    WHERE client.tenant_id = NEW.tenant_id
      AND client.owner_principal_id = NEW.owner_principal_id
      AND client.id = NEW.initiating_tool_client_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Principal-client queue initiator is invalid');
END;

CREATE TRIGGER queued_inputs_caller_provenance_update
BEFORE UPDATE OF initiating_agent_thread_id, initiating_tool_client_id,
  completion_callback_id, trigger_kind, source_automation_id,
  source_automation_run_id ON queued_inputs
WHEN NEW.initiating_agent_thread_id IS NOT OLD.initiating_agent_thread_id
  OR NEW.initiating_tool_client_id IS NOT OLD.initiating_tool_client_id
  OR NEW.completion_callback_id IS NOT OLD.completion_callback_id
  OR NEW.trigger_kind IS NOT OLD.trigger_kind
  OR NEW.source_automation_id IS NOT OLD.source_automation_id
  OR NEW.source_automation_run_id IS NOT OLD.source_automation_run_id
BEGIN
  SELECT RAISE(ABORT, 'Queued input caller provenance is immutable');
END;

CREATE TRIGGER queued_inputs_trigger_provenance_insert
BEFORE INSERT ON queued_inputs
WHEN NEW.retry_of_id IS NOT NULL AND NOT EXISTS (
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
    AND (parent.completion_callback_id IS NEW.completion_callback_id
      OR (parent.completion_callback_id IS NOT NULL AND NEW.completion_callback_id IS NULL
        AND NEW.retry_origin_id = parent.id AND NEW.is_user_input = 0
        AND parent.failure_reason = 'not_sent' AND NEW.requested_thread_revision IS NOT NULL))
)
BEGIN
  SELECT RAISE(ABORT, 'Queued input retry provenance is invalid');
END;

CREATE TRIGGER queued_inputs_trigger_provenance_update
BEFORE UPDATE OF tenant_id, owner_principal_id, id, application_thread_id,
  mutation_id, retry_of_id, trigger_kind, source_automation_id,
  source_automation_run_id, initiating_agent_thread_id,
  initiating_tool_client_id, completion_callback_id ON queued_inputs
WHEN (NEW.retry_of_id IS NOT NULL AND NOT EXISTS (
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
    AND (parent.completion_callback_id IS NEW.completion_callback_id
      OR (parent.completion_callback_id IS NOT NULL AND NEW.completion_callback_id IS NULL
        AND NEW.retry_origin_id = parent.id AND NEW.is_user_input = 0
        AND parent.failure_reason = 'not_sent' AND NEW.requested_thread_revision IS NOT NULL))
)) OR (NEW.trigger_kind = 'automation' AND NOT EXISTS (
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

CREATE TRIGGER queued_inputs_retry_provenance_parent_update
BEFORE UPDATE OF tenant_id, owner_principal_id, id, application_thread_id,
  trigger_kind, source_automation_id, source_automation_run_id,
  initiating_agent_thread_id, initiating_tool_client_id,
  completion_callback_id ON queued_inputs
WHEN EXISTS (
  SELECT 1 FROM queued_inputs AS child
  WHERE child.tenant_id = OLD.tenant_id
    AND child.owner_principal_id = OLD.owner_principal_id
    AND child.application_thread_id = OLD.application_thread_id
    AND child.retry_of_id = OLD.id
)
BEGIN
  SELECT RAISE(ABORT, 'Queued input retry provenance parent is referenced');
END;

CREATE TRIGGER queued_inputs_cancellation_marker_insert
BEFORE INSERT ON queued_inputs
WHEN NOT ((NEW.cancellation_mutation_id IS NULL
    AND NEW.cancellation_request_fingerprint IS NULL)
  OR (NEW.state = 'cancelled'
    AND NEW.cancellation_mutation_id IS NOT NULL
    AND NEW.cancellation_request_fingerprint IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'Queued input cancellation marker is invalid');
END;

CREATE TRIGGER queued_inputs_cancellation_marker_update
BEFORE UPDATE OF state, cancellation_mutation_id,
  cancellation_request_fingerprint ON queued_inputs
WHEN NOT ((NEW.cancellation_mutation_id IS NULL
    AND NEW.cancellation_request_fingerprint IS NULL)
  OR (NEW.state = 'cancelled'
    AND NEW.cancellation_mutation_id IS NOT NULL
    AND NEW.cancellation_request_fingerprint IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'Queued input cancellation marker is invalid');
END;

CREATE TRIGGER queued_inputs_content_insert
BEFORE INSERT ON queued_inputs
WHEN NOT (trim(NEW.text, char(9) || char(10) || char(11) || char(12) || char(13) || char(32) || char(160) || char(5760) || char(8192) || char(8193) || char(8194) || char(8195) || char(8196) || char(8197) || char(8198) || char(8199) || char(8200) || char(8201) || char(8202) || char(8232) || char(8233) || char(8239) || char(8287) || char(12288) || char(65279)) <> '')
  AND NEW.selected_skill_id IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM json_each(NEW.context_excerpts_json) AS excerpt
    WHERE json_type(excerpt.value, '$.note') = 'text'
      AND trim(json_extract(excerpt.value, '$.note'), char(9) || char(10) || char(11) || char(12) || char(13) || char(32) || char(160) || char(5760) || char(8192) || char(8193) || char(8194) || char(8195) || char(8196) || char(8197) || char(8198) || char(8199) || char(8200) || char(8201) || char(8202) || char(8232) || char(8233) || char(8239) || char(8287) || char(12288) || char(65279)) <> ''
  )
  AND json_array_length(NEW.task_contexts_json) = 0
  AND NOT EXISTS (
    SELECT 1 FROM queued_input_composer_attachments AS link
    WHERE link.tenant_id = NEW.tenant_id
      AND link.owner_principal_id = NEW.owner_principal_id
      AND link.application_thread_id = NEW.application_thread_id
      AND link.queued_input_id = NEW.id
  )
BEGIN
  SELECT RAISE(ABORT, 'Queued input content is required');
END;

CREATE TRIGGER queued_inputs_content_update
BEFORE UPDATE OF text, selected_skill_id, context_excerpts_json,
  task_contexts_json ON queued_inputs
WHEN NOT (trim(NEW.text, char(9) || char(10) || char(11) || char(12) || char(13) || char(32) || char(160) || char(5760) || char(8192) || char(8193) || char(8194) || char(8195) || char(8196) || char(8197) || char(8198) || char(8199) || char(8200) || char(8201) || char(8202) || char(8232) || char(8233) || char(8239) || char(8287) || char(12288) || char(65279)) <> '')
  AND NEW.selected_skill_id IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM json_each(NEW.context_excerpts_json) AS excerpt
    WHERE json_type(excerpt.value, '$.note') = 'text'
      AND trim(json_extract(excerpt.value, '$.note'), char(9) || char(10) || char(11) || char(12) || char(13) || char(32) || char(160) || char(5760) || char(8192) || char(8193) || char(8194) || char(8195) || char(8196) || char(8197) || char(8198) || char(8199) || char(8200) || char(8201) || char(8202) || char(8232) || char(8233) || char(8239) || char(8287) || char(12288) || char(65279)) <> ''
  )
  AND json_array_length(NEW.task_contexts_json) = 0
  AND NOT EXISTS (
    SELECT 1 FROM queued_input_composer_attachments AS link
    WHERE link.tenant_id = NEW.tenant_id
      AND link.owner_principal_id = NEW.owner_principal_id
      AND link.application_thread_id = NEW.application_thread_id
      AND link.queued_input_id = NEW.id
  )
BEGIN
  SELECT RAISE(ABORT, 'Queued input content is required');
END;

CREATE TRIGGER queued_inputs_delivery_mode_insert
BEFORE INSERT ON queued_inputs
WHEN (NEW.state IN ('dispatching', 'uncertain')
    AND (NEW.delivery_mode IS NULL
      OR NEW.delivery_mode NOT IN ('submit', 'steer')))
  OR (NEW.state NOT IN ('dispatching', 'uncertain')
    AND NEW.delivery_mode IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'Queued input delivery mode is invalid');
END;

CREATE TRIGGER queued_inputs_delivery_mode_update
BEFORE UPDATE OF state, delivery_mode ON queued_inputs
WHEN (NEW.state IN ('dispatching', 'uncertain')
    AND (NEW.delivery_mode IS NULL
      OR NEW.delivery_mode NOT IN ('submit', 'steer')))
  OR (NEW.state NOT IN ('dispatching', 'uncertain')
    AND NEW.delivery_mode IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'Queued input delivery mode is invalid');
END;

CREATE TRIGGER queued_inputs_force_reset_automation_insert
BEFORE INSERT ON queued_inputs
WHEN NEW.source_automation_run_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM automation_runs AS run
    WHERE run.tenant_id = NEW.tenant_id
      AND run.owner_principal_id = NEW.owner_principal_id
      AND run.automation_id = NEW.source_automation_id
      AND run.id = NEW.source_automation_run_id
      AND run.force_reset_at IS NOT NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'Force-reset automation cannot enqueue input');
END;

CREATE TRIGGER queued_inputs_automation_source_insert
BEFORE INSERT ON queued_inputs
WHEN NEW.trigger_kind = 'automation' AND NOT EXISTS (
  SELECT 1 FROM automation_runs AS run
  WHERE run.tenant_id = NEW.tenant_id
    AND run.owner_principal_id = NEW.owner_principal_id
    AND run.automation_id = NEW.source_automation_id
    AND run.id = NEW.source_automation_run_id
    AND coalesce(run.child_thread_id, run.anchor_thread_id) =
      NEW.application_thread_id
    AND (NEW.retry_of_id IS NOT NULL
      OR run.dispatch_mutation_id = NEW.mutation_id)
)
BEGIN
  SELECT RAISE(ABORT, 'Queued input automation provenance is invalid');
END;

CREATE TRIGGER queued_inputs_completion_callback_update
BEFORE UPDATE OF completion_callback_id, tenant_id, owner_principal_id,
  application_thread_id, trigger_kind, source_automation_id,
  source_automation_run_id, initiating_agent_thread_id,
  initiating_tool_client_id, retry_of_id, requested_thread_revision,
  requested_draft_revision
ON queued_inputs
WHEN OLD.completion_callback_id IS NOT NEW.completion_callback_id
  OR NEW.completion_callback_id IS NOT NULL
BEGIN
  SELECT CASE WHEN OLD.completion_callback_id IS NOT NEW.completion_callback_id
    THEN RAISE(ABORT, 'Completion callback queue provenance is immutable')
  END;
  SELECT CASE WHEN NEW.completion_callback_id IS NOT NULL AND (
    NEW.trigger_kind <> 'user'
    OR NEW.source_automation_id IS NOT NULL
    OR NEW.source_automation_run_id IS NOT NULL
    OR NEW.initiating_agent_thread_id IS NOT NULL
    OR NEW.initiating_tool_client_id IS NOT NULL
    OR NEW.retry_of_id IS NOT NULL
    OR NEW.requested_thread_revision IS NOT NULL
    OR NEW.requested_draft_revision IS NOT NULL
  ) THEN RAISE(ABORT, 'Completion callback queue provenance is invalid') END;
END;

CREATE TRIGGER queued_inputs_project_admission BEFORE INSERT ON queued_inputs
WHEN EXISTS (
  SELECT 1 FROM application_threads AS thread JOIN workspaces AS workspace
    ON workspace.tenant_id = thread.tenant_id
    AND workspace.owner_principal_id = thread.owner_principal_id
    AND workspace.id = thread.workspace_id
  WHERE thread.tenant_id = NEW.tenant_id
    AND thread.owner_principal_id = NEW.owner_principal_id
    AND thread.id = NEW.application_thread_id
    AND workspace.removed_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'The project was removed. Restore it before starting new work.');
END;

CREATE TRIGGER input_activity_queue_insert AFTER INSERT ON queued_inputs
WHEN NEW.batch_size = 1 OR NEW.retry_of_id IS NOT NULL
BEGIN
  UPDATE application_threads SET input_activity_revision = input_activity_revision + 1
  WHERE tenant_id = NEW.tenant_id AND owner_principal_id = NEW.owner_principal_id AND id = NEW.application_thread_id;
END;

CREATE TRIGGER input_activity_queue_update AFTER UPDATE OF state, resolved_delivery_mode, failure_acknowledged_at ON queued_inputs
WHEN (OLD.state IS NOT NEW.state AND NEW.state IN ('uncertain', 'failed', 'cancelled'))
  OR OLD.resolved_delivery_mode IS NOT NEW.resolved_delivery_mode
  OR OLD.failure_acknowledged_at IS NOT NEW.failure_acknowledged_at
BEGIN
  UPDATE application_threads SET input_activity_revision = input_activity_revision + 1
  WHERE tenant_id = NEW.tenant_id AND owner_principal_id = NEW.owner_principal_id AND id = NEW.application_thread_id;
END;

CREATE TRIGGER queued_input_user_classification_immutable
BEFORE UPDATE OF is_user_input ON queued_inputs
WHEN NEW.is_user_input IS NOT OLD.is_user_input
BEGIN SELECT RAISE(ABORT, 'Queued input user classification is immutable'); END;

CREATE INDEX queued_input_user_supersession ON queued_inputs(
  tenant_id, owner_principal_id, application_thread_id, state
) WHERE is_user_input = 1;

CREATE TRIGGER queued_input_thread_reference_body_immutable
BEFORE UPDATE OF has_thread_reference_body ON queued_inputs
WHEN NEW.has_thread_reference_body <> OLD.has_thread_reference_body
BEGIN
  SELECT RAISE(ABORT, 'Queued input body classification is immutable');
END;

CREATE TRIGGER queued_inputs_batch_member_immutable
BEFORE UPDATE ON queued_inputs
WHEN OLD.combined_into_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'Combined queue input is immutable');
END;

CREATE TRIGGER queued_inputs_batch_member_retained
BEFORE DELETE ON queued_inputs
WHEN OLD.combined_into_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'Combined queue input is immutable');
END;

CREATE TRIGGER queued_inputs_batch_delivery_immutable
BEFORE UPDATE OF text, sequence, mutation_id ON queued_inputs
WHEN OLD.batch_size > 1 OR OLD.retry_origin_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'Queue batch delivery is immutable');
END;

CREATE TRIGGER queued_inputs_batch_provenance_immutable
BEFORE UPDATE OF admission_source, callback_outcome, batch_size, retry_origin_id ON queued_inputs
BEGIN
  SELECT RAISE(ABORT, 'Queue batch provenance is immutable');
END;

CREATE TRIGGER queued_inputs_combine_pending
BEFORE UPDATE OF combined_into_id ON queued_inputs
WHEN NEW.combined_into_id IS NOT NULL AND (
  OLD.state <> 'pending' OR EXISTS (
    SELECT 1 FROM queued_inputs p
    WHERE p.tenant_id = NEW.tenant_id AND p.owner_principal_id = NEW.owner_principal_id
      AND p.id = NEW.combined_into_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Queue input cannot join this batch');
END;

CREATE TRIGGER queued_inputs_batch_insert
BEFORE INSERT ON queued_inputs
WHEN NEW.combined_into_id IS NOT NULL OR
  (NEW.admission_source IS 'batch' AND (
    NEW.batch_size < 2 OR NEW.retry_of_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM queued_inputs m
      WHERE m.tenant_id = NEW.tenant_id AND m.owner_principal_id = NEW.owner_principal_id
        AND m.application_thread_id = NEW.application_thread_id AND m.combined_into_id = NEW.id
      GROUP BY m.combined_into_id
      HAVING count(*) = NEW.batch_size AND min(m.sequence) = NEW.sequence
        AND min(m.is_user_input = NEW.is_user_input) = 1
        AND min(m.resolved_delivery_mode = NEW.resolved_delivery_mode) = 1
        AND min(m.resolved_steer_target_json IS NEW.resolved_steer_target_json) = 1
    )
  ))
BEGIN
  SELECT RAISE(ABORT, 'Queue batch membership is invalid');
END;

CREATE TRIGGER queued_inputs_batch_retry_insert
BEFORE INSERT ON queued_inputs
WHEN NEW.retry_origin_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM queued_inputs parent
  WHERE parent.tenant_id = NEW.tenant_id AND parent.owner_principal_id = NEW.owner_principal_id
    AND parent.application_thread_id = NEW.application_thread_id AND parent.id = NEW.retry_of_id
    AND parent.state = 'failed' AND parent.failure_acknowledged_at IS NULL
    AND coalesce(parent.retry_origin_id, parent.id) = NEW.retry_origin_id
    AND parent.batch_size = NEW.batch_size AND parent.text = NEW.text
    AND parent.is_user_input = NEW.is_user_input
    AND (parent.batch_size > 1 OR parent.completion_callback_id IS NOT NULL OR parent.retry_origin_id IS NOT NULL)
    AND (parent.is_user_input = 1 OR
      (parent.failure_reason = 'not_sent' AND NEW.requested_thread_revision IS NOT NULL))
)
BEGIN
  SELECT RAISE(ABORT, 'Queue batch retry provenance is invalid');
END;
`,
};
