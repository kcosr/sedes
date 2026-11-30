import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Allocates one disposable directory per Vitest run for lazy cross-worker
 * sharing of pre-migrated SQLite schema templates, then removes it on exit.
 * Non-database test runs pay no migration cost because templates are populated
 * on first demand.
 */
export function setup(): () => void {
  const directory = mkdtempSync(path.join(tmpdir(), "sedes-vitest-db-"));
  process.env.SEDES_VITEST_FRESH_DB_DIR = directory;
  return () => {
    delete process.env.SEDES_VITEST_FRESH_DB_DIR;
    rmSync(directory, { recursive: true, force: true });
  };
}
