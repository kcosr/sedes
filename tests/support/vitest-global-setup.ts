import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";

/**
 * Allocates one disposable directory per non-watch Vitest run for lazy
 * cross-worker sharing of pre-migrated SQLite schema templates, then removes it
 * on exit. Watch mode skips the shared directory so edits to migrations or
 * migration helpers always rebuild fresh, and non-database runs pay no
 * migration cost because templates are populated on first demand.
 */
export function setup(project: TestProject): (() => void) | void {
  if (project.config.watch) return;
  const directory = mkdtempSync(path.join(tmpdir(), "sedes-vitest-db-"));
  process.env.SEDES_VITEST_FRESH_DB_DIR = directory;
  return () => {
    delete process.env.SEDES_VITEST_FRESH_DB_DIR;
    rmSync(directory, { recursive: true, force: true });
  };
}
