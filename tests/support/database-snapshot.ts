import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { configureOverlayDatabaseConnection, openOverlayDatabaseConnection } from "../../src/server/db/database.js";
import {
  backendNormalizedMigrations,
  deployedMigrations,
  initializeEmptyBackendNormalizedDatabase,
  type DatabaseMigration,
} from "../../src/server/db/migrate.js";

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
 * across calls. Arguments must be JSON-like values (`undefined` and non-finite
 * numbers are distinguished); `data` must be structured-clonable, and each
 * call receives its own clone.
 */
export function databaseSnapshotFixture<Arguments extends readonly unknown[], Data>(
  build: (...args: Arguments) => { readonly database: Database.Database; readonly data: Data },
): DatabaseSnapshotFixture<Arguments, Data> {
  const snapshots = new Map<string, { readonly image: Buffer; readonly data: Data }>();
  return (...args) => {
    const key = snapshotKey(args);
    let snapshot = snapshots.get(key);
    if (!snapshot) {
      const built = build(...args);
      snapshot = { image: serializeAndClose(built.database), data: built.data };
      snapshots.set(key, snapshot);
    }
    return { database: openDatabaseImage(snapshot.image), data: structuredClone(snapshot.data) };
  };
}

function snapshotKey(args: readonly unknown[]): string {
  return JSON.stringify(args, (_key, value: unknown) => {
    if (value === undefined) return { snapshotArgument: "undefined" };
    if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
      return { snapshotArgument: Object.is(value, -0) ? "-0" : String(value) };
    }
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
      throw new TypeError(`Snapshot fixture arguments cannot contain a ${typeof value}.`);
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)
      && Object.getPrototypeOf(value) !== Object.prototype) {
      throw new TypeError("Snapshot fixture arguments must be arrays or plain objects.");
    }
    return value;
  });
}

function serializeAndClose(database: Database.Database): Buffer {
  try {
    return database.serialize();
  } finally {
    database.close();
  }
}

function openDatabaseImage(image: Buffer): Database.Database {
  const database = new Database(image);
  configureOverlayDatabaseConnection(database);
  return database;
}

/**
 * Moves a snapshot copy into a database file for tests that close and reopen a
 * real file, and opens that file with the production connection setup.
 */
export function openDatabaseCopyAsFile(copy: Database.Database, filename: string): Database.Database {
  writeFileSync(filename, serializeAndClose(copy), { mode: 0o600 });
  return openOverlayDatabaseConnection(filename);
}

let freshNormalizedImage: Buffer | undefined;

function freshNormalizedSchemaDigest(): string {
  const hash = createHash("sha256");
  const migrations: readonly DatabaseMigration[] = [
    ...deployedMigrations,
    ...backendNormalizedMigrations,
  ];
  for (const migration of migrations) {
    hash.update(`${migration.version}\0${migration.name}\0${migration.sql}\0`);
    if (migration.convertRows) hash.update(migration.convertRows.toString());
    if (migration.preflight) hash.update(migration.preflight.toString());
    hash.update("\0");
  }
  hash.update(initializeEmptyBackendNormalizedDatabase.toString());
  return hash.digest("hex").slice(0, 16);
}

function buildFreshNormalizedDatabaseImage(): Buffer {
  const database = new Database(":memory:");
  configureOverlayDatabaseConnection(database);
  initializeEmptyBackendNormalizedDatabase(database);
  return serializeAndClose(database);
}

/**
 * The current schema as a first production start creates it, built once per
 * migration fingerprint when a shared cache directory is configured (or once
 * per test file otherwise).
 */
function freshNormalizedDatabaseImage(): Buffer {
  if (freshNormalizedImage) return freshNormalizedImage;
  const cacheDirectory =
    process.env.VITEST_MODE === "WATCH"
      ? undefined
      : process.env.SEDES_VITEST_FRESH_DB_DIR;
  if (cacheDirectory) {
    const digest = freshNormalizedSchemaDigest();
    const cachePath = path.join(cacheDirectory, `fresh-normalized.${digest}.sqlite`);
    try {
      freshNormalizedImage = readFileSync(cachePath);
      return freshNormalizedImage;
    } catch {
      // Cache not populated yet for this migration digest; build once and publish atomically.
    }
    const image = buildFreshNormalizedDatabaseImage();
    const tempPath = path.join(
      cacheDirectory,
      `fresh-normalized.${digest}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      writeFileSync(tempPath, image, { mode: 0o600, flag: "wx" });
      renameSync(tempPath, cachePath);
    } catch {
      rmSync(tempPath, { force: true });
    }
    freshNormalizedImage = image;
    return freshNormalizedImage;
  }
  freshNormalizedImage = buildFreshNormalizedDatabaseImage();
  return freshNormalizedImage;
}

/** A private copy of the current schema as a first production start creates it. */
export function freshNormalizedDatabase(): Database.Database {
  return openDatabaseImage(freshNormalizedDatabaseImage());
}

/**
 * Places that fresh database in a state directory, so a production start
 * opens a current-schema file instead of migrating a new one from scratch.
 */
export function writeFreshStateDatabase(stateDirectory: string): void {
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(stateDirectory, "overlay.sqlite"), freshNormalizedDatabaseImage(), { mode: 0o600 });
}
