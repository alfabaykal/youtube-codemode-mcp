import { env } from "cloudflare:workers";
import type { BetterAuthOptions } from "better-auth";
import worker from "../../src/index.ts";

/** What the shared tests run on here: the Worker and D1. test/node/host.ts is the same for Node. */

export const database: BetterAuthOptions["database"] = env.DB;

// The type of a request the Workers runtime hands to `fetch`, as the vitest integration docs build it.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
export const serve = async (request: Request, settings: Partial<typeof env> = {}): Promise<Response> =>
  worker.fetch(new IncomingRequest(request), { ...env, ...settings });

export const query = async (sql: string, ...values: string[]): Promise<Record<string, unknown>[]> =>
  (await env.DB.prepare(sql).bind(...values).all()).results;
