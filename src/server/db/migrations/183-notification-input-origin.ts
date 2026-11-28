import type { DatabaseMigration } from "../migrate.js";

export const notificationInputOriginMigration: DatabaseMigration = {
  version: 183,
  name: "notification_input_origin",
  sql: `
ALTER TABLE conversation_creation_attempts ADD COLUMN notification_origin_json TEXT
  CHECK (notification_origin_json IS NULL OR
    (source_kind = 'direct_input' AND creation_kind = 'first_input' AND json_valid(notification_origin_json)));

CREATE TRIGGER turn_summary_first_send_disposition AFTER UPDATE OF phase, force_reset_at ON conversation_creation_attempts
WHEN NEW.notification_origin_json IS NOT NULL AND NEW.creation_kind = 'first_input' AND NEW.source_kind = 'direct_input'
  AND json_extract(NEW.notification_origin_json, '$.kind') = 'thread_notification'
  AND ((NEW.phase = 'aborted_unpersisted' AND OLD.phase <> NEW.phase) OR
       (NEW.force_reset_at IS NOT NULL AND OLD.force_reset_at IS NULL))
BEGIN
  UPDATE summary_delivery_receipts SET revoked = 1,
    first_send_disposition = CASE WHEN NEW.phase = 'aborted_unpersisted' THEN 'aborted' ELSE 'force_reset' END
    WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.owner_principal_id
      AND recipient_thread_id = NEW.application_thread_id AND operation_id = NEW.mutation_id
      AND delivery_id = json_extract(NEW.notification_origin_json, '$.deliveryId') AND decision_revision IS NULL
      AND first_send_disposition IS NULL;
END;
`,
};
