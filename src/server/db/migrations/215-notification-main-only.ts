import type { DatabaseMigration } from "../migrate.js";

export const notificationMainOnlyMigration: DatabaseMigration = {
  version: 215,
  name: "notification_main_only",
  sql: `UPDATE principal_notification_settings SET
    config_json = json_set(config_json, '$.delivery', json((
      SELECT json_group_object(key, json_set(value, '$.sendToThreadMainOnly', json('false')))
      FROM json_each(config_json, '$.delivery')
    ))),
    revision = revision + 1, dispatch_generation = dispatch_generation + 1;`,
};
