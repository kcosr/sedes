import type { DatabaseMigration } from "../migrate.js";

export const settledThreadInventoryMigration: DatabaseMigration = {
  version: 200,
  name: "settled_thread_inventory",
  requiresForeignKeysDisabled: true,
  requiresLegacyAlterTable: true,
  verifyDatabaseIntegrity: true,
  sql: `
CREATE TABLE thread_principal_state_v200 (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  inventory_state TEXT NOT NULL CHECK (
    inventory_state IN ('active', 'snoozed', 'parked', 'settled', 'archived')
  ),
  state_changed_at INTEGER NOT NULL,
  snoozed_at INTEGER,
  snoozed_until INTEGER,
  woke_at INTEGER,
  wake_reason TEXT CHECK (
    wake_reason IS NULL OR wake_reason IN (
      'manual', 'deadline', 'completion', 'failure', 'needs-input', 'activity'
    )
  ),
  wake_acknowledged_at INTEGER,
  inventory_revision INTEGER NOT NULL DEFAULT 0 CHECK (inventory_revision >= 0),
  wake_reminder_text TEXT CHECK (
    wake_reminder_text IS NULL OR (
      length(wake_reminder_text) BETWEEN 1 AND 1000
      AND length(CAST(wake_reminder_text AS BLOB)) <= 4096
    )
  ),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  pin_revision INTEGER NOT NULL DEFAULT 0 CHECK (pin_revision BETWEEN 0 AND 9007199254740991),
  group_assignment_revision INTEGER NOT NULL DEFAULT 0 CHECK (group_assignment_revision BETWEEN 0 AND 9007199254740991),
  bookmark_revision INTEGER NOT NULL DEFAULT 0 CHECK (bookmark_revision BETWEEN 0 AND 9007199254740991),
  preferred_worktree_root_id TEXT CHECK (preferred_worktree_root_id IS NULL OR length(preferred_worktree_root_id) BETWEEN 1 AND 128),
  preferred_worktree_revision INTEGER NOT NULL DEFAULT 0 CHECK (preferred_worktree_revision BETWEEN 0 AND 9007199254740991),
  parked_until_turn_id TEXT CHECK (parked_until_turn_id IS NULL OR length(parked_until_turn_id) BETWEEN 1 AND 160),
  park_keep_on_success INTEGER NOT NULL DEFAULT 0 CHECK (park_keep_on_success = 0 OR (park_keep_on_success = 1 AND parked_until_turn_id IS NOT NULL)),
  progress_park_revision INTEGER NOT NULL DEFAULT 0 CHECK (progress_park_revision BETWEEN 0 AND 9007199254740991),
  delivery_mode TEXT NOT NULL DEFAULT 'steer' CHECK (delivery_mode IN ('steer', 'queue')),
  delivery_mode_revision INTEGER NOT NULL DEFAULT 0 CHECK (delivery_mode_revision >= 0),
  reply_view TEXT NOT NULL DEFAULT 'default' CHECK (reply_view IN ('default', 'full', 'summary')),
  reply_view_revision INTEGER NOT NULL DEFAULT 0 CHECK (reply_view_revision >= 0),
  PRIMARY KEY (tenant_id, principal_id, thread_id),
  FOREIGN KEY (tenant_id, principal_id, thread_id)
    REFERENCES application_threads(tenant_id, owner_principal_id, id) ON DELETE RESTRICT,
  CHECK (
    (inventory_state = 'snoozed' AND snoozed_at IS NOT NULL AND snoozed_until IS NOT NULL)
    OR (inventory_state <> 'snoozed' AND snoozed_at IS NULL AND snoozed_until IS NULL)
  ),
  CHECK (inventory_state = 'active' OR (woke_at IS NULL AND wake_reason IS NULL AND wake_acknowledged_at IS NULL)),
  CHECK ((woke_at IS NULL AND wake_reason IS NULL AND wake_acknowledged_at IS NULL) OR (woke_at IS NOT NULL AND wake_reason IS NOT NULL))
) STRICT;

-- All columns and their order are preserved. Historical Settled rows became
-- Parked in migration 172 and keep that meaning, including in replay receipts.
INSERT INTO thread_principal_state_v200 SELECT * FROM thread_principal_state;

DROP TABLE thread_principal_state;
ALTER TABLE thread_principal_state_v200 RENAME TO thread_principal_state;

CREATE INDEX thread_principal_state_active
  ON thread_principal_state(tenant_id, principal_id, inventory_state, thread_id);
CREATE INDEX thread_principal_state_snooze_deadline
  ON thread_principal_state(snoozed_until, tenant_id, principal_id, thread_id)
  WHERE inventory_state = 'snoozed';
CREATE INDEX thread_principal_state_changed
  ON thread_principal_state(tenant_id, principal_id, inventory_state, state_changed_at DESC, thread_id);

CREATE TRIGGER thread_preferred_worktree_insert_guard
BEFORE INSERT ON thread_principal_state
WHEN NEW.preferred_worktree_root_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM application_threads AS thread
  JOIN workspace_file_linked_worktree_roots AS root
    ON root.tenant_id = thread.tenant_id AND root.owner_principal_id = thread.owner_principal_id
    AND root.workspace_id = thread.workspace_id AND root.root_id = NEW.preferred_worktree_root_id
    AND root.availability = 'available'
  WHERE thread.tenant_id = NEW.tenant_id AND thread.owner_principal_id = NEW.principal_id AND thread.id = NEW.thread_id
)
BEGIN SELECT RAISE(ABORT, 'preferred worktree is not available for the thread workspace'); END;

CREATE TRIGGER thread_preferred_worktree_update_guard
BEFORE UPDATE OF preferred_worktree_root_id ON thread_principal_state
WHEN NEW.preferred_worktree_root_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM application_threads AS thread
  JOIN workspace_file_linked_worktree_roots AS root
    ON root.tenant_id = thread.tenant_id AND root.owner_principal_id = thread.owner_principal_id
    AND root.workspace_id = thread.workspace_id AND root.root_id = NEW.preferred_worktree_root_id
    AND root.availability = 'available'
  WHERE thread.tenant_id = NEW.tenant_id AND thread.owner_principal_id = NEW.principal_id AND thread.id = NEW.thread_id
)
BEGIN SELECT RAISE(ABORT, 'preferred worktree is not available for the thread workspace'); END;

CREATE TRIGGER input_activity_inventory AFTER UPDATE OF inventory_state ON thread_principal_state
WHEN OLD.inventory_state IS NOT NEW.inventory_state
BEGIN
  UPDATE application_threads SET input_activity_revision = input_activity_revision + 1
  WHERE tenant_id = NEW.tenant_id AND owner_principal_id = NEW.principal_id AND id = NEW.thread_id;
END;

CREATE INDEX pending_turn_parks ON thread_principal_state(tenant_id, principal_id, thread_id)
  WHERE inventory_state = 'parked' AND parked_until_turn_id IS NOT NULL;

-- Single and bulk park, accepted input, automation, reset and manual unpark
-- all change this row. Retire the old target even for a non-manual transition.
CREATE TRIGGER inventory_park_transition AFTER UPDATE OF inventory_state ON thread_principal_state
WHEN OLD.inventory_state <> NEW.inventory_state
  AND (OLD.inventory_state = 'parked' OR NEW.inventory_state = 'parked')
BEGIN
  UPDATE thread_principal_state
    SET parked_until_turn_id = NULL, park_keep_on_success = 0,
        progress_park_revision = progress_park_revision + (NEW.inventory_state = 'parked')
    WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.principal_id AND thread_id = NEW.thread_id;
END;

CREATE TRIGGER turn_summary_recipient_deleted AFTER DELETE ON thread_principal_state
BEGIN
  UPDATE summary_delivery_receipts SET revoked = 1
    WHERE tenant_id = OLD.tenant_id AND principal_id = OLD.principal_id
    AND recipient_thread_id = OLD.thread_id AND decision_revision IS NULL;
END;
`,
};
