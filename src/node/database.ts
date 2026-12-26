import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);

/**
 * Opens the SQLite file at `path`, creating it when there is none, and applies
 * the migrations it lacks: the files D1 gets from Wrangler. SQLite keeps
 * how many were applied in `user_version`, which it sets aside for this.
 */
export function openDatabase(path: string, migrations: URL = MIGRATIONS): DatabaseSync {
  const database = new DatabaseSync(path, { timeout: 5_000 });
  try {
    migrate(database, migrations);
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

function migrate(database: DatabaseSync, migrations: URL): void {
  const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
  // Takes the write lock before reading, so of two servers that start at once one migrates.
  database.exec("BEGIN IMMEDIATE");
  try {
    const { user_version: applied } = database.prepare("PRAGMA user_version").get() as { user_version: number };
    if (applied > files.length) {
      throw new Error("The database was written by a newer version of this server. Update the server.");
    }
    for (const file of files.slice(applied)) database.exec(readFileSync(new URL(file, migrations), "utf8"));
    database.exec(`PRAGMA user_version = ${files.length}`);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
