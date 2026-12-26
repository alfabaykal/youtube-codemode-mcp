import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_SETTINGS } from "./test/settings.ts";

/** The tests in test/ run on both runtimes; "#host" is the server under test on each. */
const host = (runtime: string) => ({
  "#host": fileURLToPath(new URL(`./test/${runtime}/host.ts`, import.meta.url)),
});
// Tests wait for states, never for time; a timeout would only make them fail under load.
const timeouts = { testTimeout: 0, hookTimeout: 0 };

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest(async () => ({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                ...TEST_SETTINGS,
                TEST_MIGRATIONS: await readD1Migrations(fileURLToPath(new URL("./migrations", import.meta.url))),
              },
            },
          })),
        ],
        resolve: { alias: host("workers") },
        test: {
          name: "workers",
          include: ["test/*.test.ts", "test/workers/*.test.ts"],
          setupFiles: ["./test/workers/apply-migrations.ts"],
          ...timeouts,
        },
      },
      {
        resolve: { alias: host("node") },
        test: { name: "node", include: ["test/*.test.ts", "test/node/*.test.ts"], ...timeouts },
      },
    ],
  },
});
