import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { openDatabase } from "../../src/node/database.ts";

/** A folder for one test, with a database file and migrations of its own. */
function folder() {
  const path = mkdtempSync(join(tmpdir(), "youtube-codemode-mcp-"));
  onTestFinished(() => rmSync(path, { recursive: true }));
  return {
    file: join(path, "test.db"),
    migrations: pathToFileURL(`${path}/`),
    migration: (name: string, sql: string) => writeFileSync(join(path, name), sql),
  };
}

describe("openDatabase", () => {
  it("creates the server's tables in a new file and keeps their rows when it is opened again", () => {
    const { file } = folder();
    const first = openDatabase(file);
    first.exec(`INSERT INTO "youtubeCache" VALUES ('1', 'key', 'value', 1)`);
    first.close();
    const second = openDatabase(file);
    expect(second.prepare(`SELECT value FROM "youtubeCache"`).all()).toEqual([{ value: "value" }]);
    second.close();
  });

  it("applies only the migrations the file lacks, in order", () => {
    const { file, migrations, migration } = folder();
    migration("0001_a.sql", "CREATE TABLE a (n); INSERT INTO a VALUES (1);");
    openDatabase(file, migrations).close();
    migration("0003_c.sql", "INSERT INTO a SELECT n FROM b;");
    migration("0002_b.sql", "CREATE TABLE b (n); INSERT INTO b VALUES (2);");
    const database = openDatabase(file, migrations);
    expect(database.prepare("SELECT n FROM a").all()).toEqual([{ n: 1 }, { n: 2 }]);
    database.close();
  });

  it("leaves the file as it was when a migration fails", () => {
    const { file, migrations, migration } = folder();
    migration("0001_a.sql", "CREATE TABLE a (n);");
    openDatabase(file, migrations).close();
    migration("0002_b.sql", "CREATE TABLE b (n); INSERT INTO missing VALUES (1);");
    expect(() => openDatabase(file, migrations)).toThrow(/missing/);
    migration("0002_b.sql", "CREATE TABLE b (n);");
    openDatabase(file, migrations).close();
  });

  it("refuses a file written by a newer version", () => {
    const { file, migrations, migration } = folder();
    migration("0001_a.sql", "CREATE TABLE a (n);");
    const database = openDatabase(file, migrations);
    database.exec("PRAGMA user_version = 2");
    database.close();
    expect(() => openDatabase(file, migrations)).toThrow(/newer version/);
  });
});
