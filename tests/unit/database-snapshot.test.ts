import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

describe("freshNormalizedDatabase shared cache", () => {
  it("populates and reuses the migration-hashed template file while returning isolated copies", async () => {
    const cacheDirectory = mkdtempSync(path.join(tmpdir(), "sedes-db-snapshot-test-"));
    const previousDirectory = process.env.SEDES_VITEST_FRESH_DB_DIR;
    process.env.SEDES_VITEST_FRESH_DB_DIR = cacheDirectory;
    try {
      vi.resetModules();
      const firstModule = await import("../support/database-snapshot.js");
      const first = firstModule.freshNormalizedDatabase();
      let cacheFiles: string[];
      try {
        cacheFiles = readdirSync(cacheDirectory).filter((entry) =>
          /^fresh-normalized\.[0-9a-f]{16}\.sqlite$/u.test(entry),
        );
        expect(cacheFiles).toHaveLength(1);
        first.exec("CREATE TABLE snapshot_isolation_probe (value TEXT NOT NULL)");
        first.prepare("INSERT INTO snapshot_isolation_probe (value) VALUES (?)").run("first");
      } finally {
        first.close();
      }

      // Simulate a second Vitest worker importing the helper fresh against the populated cache.
      vi.resetModules();
      const secondModule = await import("../support/database-snapshot.js");
      const second = secondModule.freshNormalizedDatabase();
      try {
        expect(readdirSync(cacheDirectory)).toEqual(cacheFiles);
        const probeTable = second
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'snapshot_isolation_probe'")
          .get();
        expect(probeTable).toBeUndefined();
      } finally {
        second.close();
      }
    } finally {
      if (previousDirectory === undefined) delete process.env.SEDES_VITEST_FRESH_DB_DIR;
      else process.env.SEDES_VITEST_FRESH_DB_DIR = previousDirectory;
      rmSync(cacheDirectory, { recursive: true, force: true });
    }
  }, 20_000);

  it("skips the shared cache directory in watch mode", async () => {
    const cacheDirectory = mkdtempSync(path.join(tmpdir(), "sedes-db-snapshot-watch-"));
    const previousDirectory = process.env.SEDES_VITEST_FRESH_DB_DIR;
    const previousMode = process.env.VITEST_MODE;
    process.env.SEDES_VITEST_FRESH_DB_DIR = cacheDirectory;
    process.env.VITEST_MODE = "WATCH";
    try {
      vi.resetModules();
      const snapshotModule = await import("../support/database-snapshot.js");
      const database = snapshotModule.freshNormalizedDatabase();
      database.close();
      expect(readdirSync(cacheDirectory)).toEqual([]);
    } finally {
      if (previousDirectory === undefined) delete process.env.SEDES_VITEST_FRESH_DB_DIR;
      else process.env.SEDES_VITEST_FRESH_DB_DIR = previousDirectory;
      if (previousMode === undefined) delete process.env.VITEST_MODE;
      else process.env.VITEST_MODE = previousMode;
      rmSync(cacheDirectory, { recursive: true, force: true });
    }
  }, 20_000);
});
