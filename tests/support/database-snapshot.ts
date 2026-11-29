import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { configureOverlayDatabaseConnection } from "../../src/server/db/database.js";
import { initializeEmptyBackendNormalizedDatabase } from "../../src/server/db/migrate.js";

export type DatabaseSnapshotFixture<Arguments extends readonly unknown[], Data> = (
  ...args: Arguments
) => { readonly database: Database.Database; readonly data: Data };

/**
 * Replaying the migration chain costs about two seconds per database. A
 * snapshot fixture runs its build once per test file for each distinct
 * argument list, then gives every call a private in-memory copy of that
 * database, so tests stay isolated without repeating the migrations.
 *
 * Copies share the first build's generated identifiers and migration
 * timestamps, so the build must not produce anything a test needs to be unique
 * across calls. Arguments are compared as JSON; `data` must be
 * structured-clonable, and each call receives its own clone.
 */
export function databaseSnapshotFixture<Arguments extends readonly unknown[], Data>(
  build: (...args: Arguments) => { readonly database: Database.Database; readonly data: Data },
): DatabaseSnapshotFixture<Arguments, Data> {
  const snapshots = new Map<string, { readonly image: Buffer; readonly data: Data }>();
  return (...args) => {
    const key = JSON.stringify(args);
    let snapshot = snapshots.get(key);
    if (!snapshot) {
      const built = build(...args);
      snapshot = { image: built.database.serialize(), data: built.data };
      built.database.close();
      snapshots.set(key, snapshot);
    }
    const database = new Database(snapshot.image);
    configureOverlayDatabaseConnection(database);
    return { database, data: structuredClone(snapshot.data) };
  };
}

const freshNormalizedDatabaseSnapshot = databaseSnapshotFixture(() => {
  const database = new Database(":memory:");
  configureOverlayDatabaseConnection(database);
  initializeEmptyBackendNormalizedDatabase(database);
  return { database, data: null };
});

/** A private copy of the current schema as a first production start creates it. */
export function freshNormalizedDatabase(): Database.Database {
  return freshNormalizedDatabaseSnapshot().database;
}

/**
 * Places that fresh database in a state directory, so a production start
 * opens a current-schema file instead of migrating a new one from scratch.
 */
export function writeFreshStateDatabase(stateDirectory: string): void {
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const database = freshNormalizedDatabase();
  try {
    writeFileSync(path.join(stateDirectory, "overlay.sqlite"), database.serialize(), { mode: 0o600 });
  } finally {
    database.close();
  }
}
