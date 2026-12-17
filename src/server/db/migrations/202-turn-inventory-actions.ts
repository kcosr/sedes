import type { DatabaseMigration } from "../migrate.js";

/** One principal decision per thread. A terminal observer must match the selected turn. */
export const turnInventoryActionsMigration: DatabaseMigration = {
  version: 202,
  name: "turn_inventory_actions",
  verifyDatabaseIntegrity: true,
  sql: `
DROP TRIGGER inventory_park_transition;
DROP INDEX pending_turn_parks;

-- Existing "until done" requests must never become an instruction to hide
-- completed work. Bring these threads back now and retain ordinary idle parks.
UPDATE thread_principal_state SET inventory_state = 'active', inventory_revision = inventory_revision + 1
  WHERE parked_until_turn_id IS NOT NULL AND inventory_state = 'parked';
UPDATE thread_principal_state SET park_keep_on_success = 0, parked_until_turn_id = NULL
  WHERE parked_until_turn_id IS NOT NULL;
ALTER TABLE thread_principal_state DROP COLUMN park_keep_on_success;
ALTER TABLE thread_principal_state RENAME COLUMN parked_until_turn_id TO inventory_turn_id;
ALTER TABLE thread_principal_state ADD COLUMN turn_action TEXT
  CHECK ((turn_action IS NULL) = (inventory_turn_id IS NULL) AND turn_action IN ('park','settle'));
ALTER TABLE thread_principal_state ADD COLUMN turn_action_stash_count INTEGER;
ALTER TABLE thread_principal_state ADD COLUMN turn_action_notice TEXT;
CREATE INDEX pending_turn_actions ON thread_principal_state(tenant_id, principal_id, thread_id)
  WHERE inventory_turn_id IS NOT NULL;

-- A queued choice completing on its own turn does not change eligibility
-- for voice input. Keep the completion token through that same idle event.
DROP TRIGGER input_activity_inventory;
CREATE TRIGGER input_activity_inventory AFTER UPDATE OF inventory_state ON thread_principal_state
WHEN OLD.inventory_state IS NOT NEW.inventory_state
  AND NOT (OLD.inventory_state = 'active' AND (
    (OLD.turn_action IS 'park' AND NEW.inventory_state = 'parked') OR
    (OLD.turn_action IS 'settle' AND NEW.inventory_state = 'settled')
  ))
BEGIN
  UPDATE application_threads SET input_activity_revision = input_activity_revision + 1
  WHERE tenant_id = NEW.tenant_id AND owner_principal_id = NEW.principal_id AND id = NEW.thread_id;
END;

CREATE TRIGGER inventory_turn_transition AFTER UPDATE OF inventory_state ON thread_principal_state
WHEN OLD.inventory_state <> NEW.inventory_state
BEGIN
  UPDATE thread_principal_state
    SET inventory_turn_id = NULL, turn_action = NULL, turn_action_stash_count = NULL, turn_action_notice = NULL,
        progress_park_revision = progress_park_revision + (NEW.inventory_state = 'parked')
    WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.principal_id AND thread_id = NEW.thread_id;
END;
`,
};
