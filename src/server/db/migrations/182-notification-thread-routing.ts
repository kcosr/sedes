import type { DatabaseMigration } from "../migrate.js";

export const notificationThreadRoutingMigration: DatabaseMigration = {
  version: 182,
  name: "notification_thread_routing",
  sql: `UPDATE principal_notification_settings SET
    config_json = json_set(config_json,
      '$.recipientThreadId', NULL,
      '$.allowRecipientVoice', json('false'),
      '$.defaultReplyView', 'full',
      '$.delivery', json_set((
        SELECT json_group_object(key, json_set(value, '$.sendToThread', json('false')))
        FROM json_each(config_json, '$.delivery')
      ), '$."turn.summary_published"', json('{"script":false,"sendToThread":false,"voice":"speakThenListen"}'))
    ),
    revision = revision + 1, dispatch_generation = dispatch_generation + 1;`,
};
