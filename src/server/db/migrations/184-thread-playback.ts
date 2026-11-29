import type { DatabaseMigration } from "../migrate.js";

export const threadPlaybackMigration: DatabaseMigration = {
  version: 184,
  name: "thread_playback_overrides",
  sql: `
    ALTER TABLE principals ADD COLUMN thread_playback_revision INTEGER NOT NULL DEFAULT 0
      CHECK (thread_playback_revision >= 0);

    CREATE TABLE thread_playback_overrides (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      read_aloud TEXT NOT NULL CHECK (read_aloud IN ('none', 'messages', 'summaries')),
      announce_events INTEGER NOT NULL CHECK (announce_events IN (0, 1)),
      PRIMARY KEY (tenant_id, owner_principal_id, thread_id),
      FOREIGN KEY (tenant_id, owner_principal_id, thread_id)
        REFERENCES application_threads(tenant_id, owner_principal_id, id) ON DELETE CASCADE
    ) STRICT;

    -- Removing the thread removes its override, invalidating an outstanding reset confirmation.
    CREATE TRIGGER thread_playback_override_thread_deleted BEFORE DELETE ON application_threads
    WHEN EXISTS (SELECT 1 FROM thread_playback_overrides WHERE tenant_id = OLD.tenant_id
      AND owner_principal_id = OLD.owner_principal_id AND thread_id = OLD.id)
    BEGIN
      UPDATE principals SET thread_playback_revision = thread_playback_revision + 1
      WHERE tenant_id = OLD.tenant_id AND id = OLD.owner_principal_id;
    END;
  `,
};
