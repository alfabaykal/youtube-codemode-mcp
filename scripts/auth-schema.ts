import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "../src/auth";

/**
 * The configuration the Better Auth CLI reads to write the next migration
 * (`npm run db:generate`). Its database is an empty in-memory SQLite with
 * every migration in migrations/ applied, so the CLI writes only the tables
 * and columns that are still missing.
 */

const database = new DatabaseSync(":memory:");
const directory = new URL("../migrations/", import.meta.url).pathname;
for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(readFileSync(`${directory}${file}`, "utf8"));
}

export const auth = createAuth({
  origin: "https://example.com",
  database,
  secret: "schema-generation-only-0123456789abcdef",
  ownerEmail: "owner@example.com",
  googleClientId: "unused",
  googleClientSecret: "unused",
  fetchClientMetadataResource: () => {
    throw new Error("Not used when generating the schema.");
  },
  ipAddressHeaders: [],
});
