import type { DatabaseMigration } from "../migrate.js";

export const antigravityToolPermissionsMigration: DatabaseMigration = {
  version: 199,
  name: "antigravity_tool_permissions",
  sql: `
ALTER TABLE antigravity_thread_settings
  ADD COLUMN skip_tool_permissions INTEGER NOT NULL DEFAULT 0 CHECK (skip_tool_permissions IN (0, 1));
`,
};
