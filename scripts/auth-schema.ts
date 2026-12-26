import { createAuth } from "../src/auth.ts";
import { openDatabase } from "../src/node/database.ts";

/**
 * The configuration the Better Auth CLI reads to write the next migration
 * (`npm run db:generate`). Its database is an empty in-memory SQLite with
 * every migration in migrations/ applied, so the CLI writes only the tables
 * and columns that are still missing.
 */

export const auth = createAuth({
  origin: "https://example.com",
  database: openDatabase(":memory:"),
  secret: "schema-generation-only-0123456789abcdef",
  ownerEmail: "owner@example.com",
  googleClientId: "unused",
  googleClientSecret: "unused",
  fetchClientMetadataResource: () => {
    throw new Error("Not used when generating the schema.");
  },
  ipAddressHeaders: [],
});
