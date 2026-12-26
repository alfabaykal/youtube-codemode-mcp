import { serve } from "#host";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://example.com";

describe("public pages", () => {
  it("serves a home page that links to the privacy policy", async () => {
    const response = await serve(new Request(`${ORIGIN}/`));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("youtube-codemode-mcp");
    expect(html).toContain('href="/privacy"');
  });

  it("serves a privacy policy with the links YouTube API Services require", async () => {
    const response = await serve(new Request(`${ORIGIN}/privacy`));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("https://www.youtube.com/t/terms");
    expect(html).toContain("https://policies.google.com/privacy");
    expect(html).toContain("https://myaccount.google.com/connections");
  });

  it("answers only GET and HEAD", async () => {
    const response = await serve(new Request(`${ORIGIN}/privacy`, { method: "POST" }));
    expect(response.status).toBe(404);
  });
});
