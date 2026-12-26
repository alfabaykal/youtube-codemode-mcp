import { createApp, missingSettings, publicPage, type Settings } from "./app.ts";
import { escape, page } from "./html.ts";

/** The entry point on Cloudflare Workers. */

interface Env extends Settings {
  /** Sign-in records, MCP clients, connected channels and the API description cache. */
  DB: D1Database;
}

/** The origin is taken from the request, so the Worker needs no setting that names its own address. */
const apps = new Map<string, ReturnType<typeof createApp>>();

export default {
  async fetch(request, env) {
    const missing = missingSettings(env);
    if (missing.length > 0) {
      const list = missing.map((name) => `<li><code>${escape(name)}</code></li>`).join("");
      return (
        publicPage(request) ??
        page(
          "The server is not set up",
          `<p>Set these secrets with <code>npx wrangler secret put</code>, then open this page again:</p><ul>${list}</ul>`,
          500,
        )
      );
    }
    const { origin } = new URL(request.url);
    let app = apps.get(origin);
    if (!app) {
      app = createApp({ origin, settings: env, database: env.DB, clientIpHeader: "cf-connecting-ip" });
      apps.set(origin, app);
    }
    return app(request);
  },
} satisfies ExportedHandler<Env>;
