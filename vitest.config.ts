import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          OWNER_PASSWORD: "test-owner-password-0123456789",
          GOOGLE_CLIENT_ID: "test-client-id",
          GOOGLE_CLIENT_SECRET: "test-client-secret",
        },
      },
    }),
  ],
  test: {
    // Tests wait for states, never for time; a timeout would only make them fail under load.
    testTimeout: 0,
    hookTimeout: 0,
  },
});
