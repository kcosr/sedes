import type Database from "better-sqlite3";

/** Use Unicode lowercasing for search. SQLite's built-in lower() only folds ASCII. */
export function registerSearchLowercase(database: Database.Database): void {
  database.function("sedes_lower", { deterministic: true }, (text) => String(text).toLowerCase());
}
