import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://example.com";
const REDIRECT_URI = "https://client.example/callback";
const WRONG_PASSWORD = "not-the-owner-password-0000000";

function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function registerClient(): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** Opens the consent page, submits it, and returns the redirect back to the client. */
async function authorize(clientId: string, password: string, challenge: string): Promise<URL> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-123",
    scope: "youtube",
    resource: `${ORIGIN}/mcp`,
  });
  const pageResponse = await SELF.fetch(`${ORIGIN}/authorize?${query}`);
  expect(pageResponse.status).toBe(200);
  const html = await pageResponse.text();
  expect(html).toContain("Test client");
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
  const cookie = pageResponse.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

  const submit = await SELF.fetch(`${ORIGIN}/authorize?${query}`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, password, decision: "approve" }),
    redirect: "manual",
  });
  expect(submit.status).toBe(302);
  return new URL(submit.headers.get("Location")!);
}

describe("MCP endpoint authorization", () => {
  it("challenges a request without a token", async () => {
    const response = await SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });

  it("declines the authorization when the password is wrong", async () => {
    const clientId = await registerClient();
    const redirect = await authorize(clientId, WRONG_PASSWORD, "x".repeat(43));
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
  });

  it("issues a token to the owner and serves the tools with it", async () => {
    const clientId = await registerClient();
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
    const challenge = base64url(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    );

    const redirect = await authorize(clientId, env.OWNER_PASSWORD, challenge);
    expect(redirect.searchParams.get("state")).toBe("state-123");
    const code = redirect.searchParams.get("code")!;

    const tokenResponse = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${ORIGIN}/mcp`,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const { access_token } = (await tokenResponse.json()) as { access_token: string };

    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
        fetch: (url, init) => SELF.fetch(new Request(url, init)),
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain("search");
  });
});
