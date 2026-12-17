import type { DatabaseMigration } from "../migrate.js";

/** Main is a property of a principal's membership, independent of thread lifecycle. */
export const threadGroupMainMigration: DatabaseMigration = {
  version: 201,
  name: "thread_group_main",
  verifyDatabaseIntegrity: true,
  sql: `
ALTER TABLE thread_group_memberships
  ADD COLUMN is_main INTEGER NOT NULL DEFAULT 0 CHECK (is_main IN (0, 1));

-- Creation writes all members with the same timestamp. Its receipt identifies
-- the intended target even when the members were inserted in UUID order.
WITH seeds AS MATERIALIZED (
  SELECT tenant_id, principal_id, json_extract(result_json, '$.groupId') AS group_id,
    json_extract(result_json, '$.threadId') AS thread_id
  FROM thread_group_mutation_receipts
  WHERE operation_kind = 'create_thread_group'
), ranked AS (
  SELECT m.rowid AS membership_id, row_number() OVER (
    PARTITION BY m.tenant_id, m.principal_id, m.group_id
    ORDER BY s.thread_id IS NULL, state.inventory_state = 'archived', m.assigned_at, m.thread_id
  ) AS position
  FROM thread_group_memberships AS m
  JOIN thread_principal_state AS state USING (tenant_id, principal_id, thread_id)
  LEFT JOIN seeds AS s USING (tenant_id, principal_id, group_id, thread_id)
)
UPDATE thread_group_memberships SET is_main = 1
WHERE rowid IN (SELECT membership_id FROM ranked WHERE position = 1);

CREATE UNIQUE INDEX thread_group_one_main
  ON thread_group_memberships(tenant_id, principal_id, group_id) WHERE is_main = 1;

-- Moves remove the old membership before inserting the new one. This also
-- covers hard deletion of a thread via the principal-state foreign key.
CREATE TRIGGER thread_group_replace_main AFTER DELETE ON thread_group_memberships
WHEN OLD.is_main = 1 AND EXISTS (
  SELECT 1 FROM thread_groups
  WHERE tenant_id = OLD.tenant_id AND principal_id = OLD.principal_id AND id = OLD.group_id
)
BEGIN
  UPDATE thread_group_memberships SET is_main = 1 WHERE rowid = (
    SELECT m.rowid FROM thread_group_memberships AS m
    JOIN thread_principal_state AS state USING (tenant_id, principal_id, thread_id)
    WHERE m.tenant_id = OLD.tenant_id AND m.principal_id = OLD.principal_id AND m.group_id = OLD.group_id
    ORDER BY state.inventory_state = 'archived', m.assigned_at, m.thread_id LIMIT 1
  );
  UPDATE thread_groups SET revision = revision + 1,
    updated_at = max(updated_at, CAST(round(unixepoch('subsec') * 1000) AS INTEGER))
    WHERE tenant_id = OLD.tenant_id AND principal_id = OLD.principal_id AND id = OLD.group_id;
END;
`,
};
