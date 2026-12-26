import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Each test file has a database of its own; this gives it the schema of migrations/.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
