import { describe, expect, it } from "vitest";
import { readSettings } from "../../src/node/settings.ts";
import { TEST_SETTINGS } from "../settings.ts";

const env = { ...TEST_SETTINGS, PUBLIC_URL: "https://mcp.example.com" };

describe("readSettings", () => {
  it("needs the four settings and the public address only", () => {
    expect(readSettings(env)).toMatchObject({ settings: TEST_SETTINGS, origin: "https://mcp.example.com", port: 8080 });
  });

  it("names everything that is missing at once", () => {
    expect(() => readSettings({ PORT: "http" })).toThrow(
      /OWNER_EMAIL.*AUTH_SECRET.*GOOGLE_CLIENT_ID.*GOOGLE_CLIENT_SECRET.*PUBLIC_URL.*PORT/,
    );
  });

  it.each(["https://mcp.example.com/", "http://localhost:8080", "http://127.0.0.1:8080/"])("accepts the address %s", (url) => {
    expect(readSettings({ ...env, PUBLIC_URL: url }).origin).toBe(new URL(url).origin);
  });

  it.each(["mcp.example.com", "http://mcp.example.com", "https://mcp.example.com/mcp", "https://mcp.example.com/?a", "ftp://localhost"])(
    "refuses the address %s",
    (url) => {
      expect(() => readSettings({ ...env, PUBLIC_URL: url })).toThrow(/PUBLIC_URL/);
    },
  );
});
