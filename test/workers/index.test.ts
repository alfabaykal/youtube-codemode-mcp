import { describe, expect, it } from "vitest";
import { serve } from "./host.ts";

// What the Worker does before it hands a request to the server.

const ORIGIN = "https://example.com";

describe("configuration", () => {
  it("names the secrets that are missing", async () => {
    const response = await serve(new Request(`${ORIGIN}/setup`), {
      OWNER_EMAIL: "",
      AUTH_SECRET: "too-short",
    });
    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).toContain("OWNER_EMAIL");
    expect(html).toContain("AUTH_SECRET");
    expect(html).not.toContain("GOOGLE_CLIENT_ID");
  });

  it("serves the home page without any secret", async () => {
    const response = await serve(new Request(`${ORIGIN}/`), { OWNER_EMAIL: "", AUTH_SECRET: "" });
    expect(response.status).toBe(200);
  });
});
