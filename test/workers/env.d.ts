import type { D1Migration } from "cloudflare:test";
import type { Settings } from "../../src/app.ts";

declare global {
  namespace Cloudflare {
    interface Env extends Settings {
      DB: D1Database;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
