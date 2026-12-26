import type { BetterAuthOptions } from "better-auth";
import { createApp } from "../../src/app.ts";
import { openDatabase } from "../../src/node/database.ts";
import { guardOutgoingRequests } from "../../src/node/network.ts";
import { TEST_SETTINGS } from "../settings.ts";

/** What the shared tests run on here: the server on Node with SQLite. test/workers/host.ts is the same for Workers. */

// The globals the server runs with, as in src/node/main.ts.
guardOutgoingRequests();
const sqlite = openDatabase(":memory:");
export const database: BetterAuthOptions["database"] = sqlite;

export const serve: (request: Request) => Promise<Response> = createApp({
  origin: "https://example.com",
  settings: TEST_SETTINGS,
  database,
  clientIpHeader: "cf-connecting-ip",
});

export const query = async (sql: string, ...values: string[]): Promise<Record<string, unknown>[]> =>
  sqlite.prepare(sql).all(...values);
