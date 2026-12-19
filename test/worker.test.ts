import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { FakeGoogle, ownerAccount, SECOND_CHANNEL, type FakeAccount } from "./fakes";

// The whole server as an MCP client and the owner's browser see it, with Google
// faked at the network boundary. Tests in this file share one database.

const ORIGIN = "https://example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://client.example/callback";

let google: FakeGoogle;
beforeEach(() => {
  google = new FakeGoogle();
  vi.spyOn(globalThis, "fetch").mockImplementation(google.fetch);
});
afterEach(() => {
  vi.restoreAllMocks();
});

// The type of a request the Workers runtime hands to `fetch`, as the vitest integration docs build it.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
const serve = (request: Request, environment: typeof env = env) => worker.fetch(new IncomingRequest(request), environment);

let addresses = 0;
/** An address of its own from a documentation range (RFC 5737), so rate limits count each caller apart. */
function nextAddress(): string {
  addresses += 1;
  return `198.51.100.${addresses}`;
}

/**
 * A browser: every request is a page navigation, as in a flow without scripts. It keeps
 * cookies, follows no redirect, and names this site as the origin of its forms.
 */
class Browser {
  private cookies = new Map<string, string>();
  private address = nextAddress();

  async open(url: string | URL, init: RequestInit = {}): Promise<Response> {
    const request = new Request(new URL(url, ORIGIN), { ...init, redirect: "manual" });
    request.headers.set("Accept", "text/html");
    request.headers.set("Sec-Fetch-Mode", "navigate");
    request.headers.set("cf-connecting-ip", this.address);
    if (this.cookies.size) {
      request.headers.set("Cookie", [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    }
    const response = await serve(request);
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const [name, ...value] = pair!.split("=");
      if (/max-age=0/i.test(header)) this.cookies.delete(name!.trim());
      else this.cookies.set(name!.trim(), value.join("="));
    }
    return response;
  }

  submit(path: string, form: Record<string, string>, origin = ORIGIN): Promise<Response> {
    return this.open(path, { method: "POST", headers: { Origin: origin }, body: new URLSearchParams(form) });
  }
}

const location = (response: Response) => new URL(response.headers.get("Location")!, ORIGIN);

function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function register(address: string): Promise<Response> {
  return serve(
    new Request(`${ORIGIN}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": address },
      body: JSON.stringify({
        client_name: "Test client",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    }),
  );
}

async function registerClient(address: string): Promise<string> {
  const response = await register(address);
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** An MCP client starting to connect from an address of its own: registered, with its PKCE pair. */
async function startConnecting(scope?: string) {
  const address = nextAddress();
  const clientId = await registerClient(address);
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state",
    resource: RESOURCE,
    ...(scope ? { scope } : {}),
  });
  return { address, clientId, verifier, authorizeUrl: `/api/auth/oauth2/authorize?${query}` };
}

/** The sign-in with Google as `account`, from the sign-in page; returns where the browser lands next. */
async function signInWithGoogle(browser: Browser, signInPage: URL, account: FakeAccount): Promise<Response> {
  const page = await browser.open(signInPage);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Sign in with Google");
  const oauthQuery = signInPage.search.slice(1);
  const toGoogle = await browser.submit("/sign-in", oauthQuery ? { oauth_query: oauthQuery } : {});
  expect(toGoogle.status).toBe(302);
  const atGoogle = location(toGoogle);
  expect(atGoogle.origin).toBe("https://accounts.google.com");
  expect(atGoogle.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/google`);
  const code = google.signIn(account);
  return browser.open(`/api/auth/callback/google?code=${code}&state=${atGoogle.searchParams.get("state")}`);
}

/** The owner connects the MCP client: signs in, allows it, and the client trades the code for tokens. */
async function connectAsOwner(scope?: string) {
  const browser = new Browser();
  const { address, clientId, verifier, authorizeUrl } = await startConnecting(scope);
  const toSignIn = await browser.open(authorizeUrl);
  expect(toSignIn.status).toBe(302);
  expect(location(toSignIn).pathname).toBe("/sign-in");

  const toConsent = await signInWithGoogle(browser, location(toSignIn), ownerAccount());
  expect(toConsent.status).toBe(302);
  const consentPage = location(toConsent);
  expect(consentPage.pathname).toBe("/consent");
  const consent = await browser.open(consentPage);
  expect(consent.status).toBe(200);
  const html = await consent.text();
  expect(html).toContain("Test client");
  expect(html).toContain("client.example");

  const back = await browser.submit("/consent", { oauth_query: consentPage.search.slice(1), accept: "yes" });
  expect(back.status).toBe(302);
  const redirect = location(back);
  expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI);
  expect(redirect.searchParams.get("state")).toBe("client-state");

  const tokens = await token({
    grant_type: "authorization_code",
    code: redirect.searchParams.get("code")!,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
    resource: RESOURCE,
  }, address);
  return { address, browser, clientId, tokens };
}

interface Tokens {
  access_token?: string;
  refresh_token?: string;
  error?: string;
}

async function token(form: Record<string, string>, address: string): Promise<Tokens> {
  const response = await serve(
    new Request(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": address },
      body: new URLSearchParams(form),
    }),
  );
  return (await response.json()) as Tokens;
}

async function mcpClient(accessToken: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(RESOURCE), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
      fetch: (url, init) => serve(new Request(url, init)),
    }),
  );
  return client;
}

describe("discovery", () => {
  it("challenges an MCP request without a token, pointing at the resource metadata", async () => {
    const response = await serve(new Request(RESOURCE, { method: "POST", body: "{}" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("names this server's authorization server in the resource metadata", async () => {
    const response = await serve(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [`${ORIGIN}/api/auth`],
    });
  });

  it("publishes the authorization server metadata MCP clients look for", async () => {
    const response = await serve(new Request(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`));
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: `${ORIGIN}/api/auth`,
      authorization_endpoint: `${ORIGIN}/api/auth/oauth2/authorize`,
      token_endpoint: `${ORIGIN}/api/auth/oauth2/token`,
      registration_endpoint: `${ORIGIN}/api/auth/oauth2/register`,
      client_id_metadata_document_supported: true,
    });
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.scopes_supported).toContain("offline_access");
  });
});

describe("connecting an MCP client", () => {
  it("lets the owner sign in with Google and allow the client, which then reads the tools", async () => {
    const { tokens } = await connectAsOwner("openid offline_access");
    expect(tokens.access_token).toBeTruthy();
    const client = await mcpClient(tokens.access_token!);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["search", "execute", "change"]);
  });

  it("gives the client a refresh token that renews its access", async () => {
    const { address, clientId, tokens } = await connectAsOwner("openid offline_access");
    expect(tokens.refresh_token).toBeTruthy();
    const renewed = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token!,
      client_id: clientId,
      resource: RESOURCE,
    }, address);
    expect(renewed.access_token).toBeTruthy();
    const { tools } = await (await mcpClient(renewed.access_token!)).listTools();
    expect(tools).toHaveLength(3);
  });

  it("gives a refresh token to a client that names no scope", async () => {
    const { tokens } = await connectAsOwner();
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
  });

  it("stores the owner's Google sign-in tokens encrypted", async () => {
    const owner = ownerAccount();
    await signInWithGoogle(new Browser(), new URL(`${ORIGIN}/sign-in`), owner);
    const account = await env.DB.prepare(
      `SELECT accessToken, refreshToken FROM account JOIN "user" ON account.userId = "user".id WHERE "user".email = ?`,
    )
      .bind(env.OWNER_EMAIL)
      .first<{ accessToken: string | null; refreshToken: string | null }>();
    expect(account?.accessToken).toBeTruthy();
    expect(account?.accessToken).not.toMatch(/^access-/);
    expect(account?.refreshToken).toBeTruthy();
    expect(account?.refreshToken).not.toBe(owner.refreshToken);
  });

  it("refuses a Google account that is not the owner's, and keeps no record of it", async () => {
    const browser = new Browser();
    const { authorizeUrl } = await startConnecting();
    const toSignIn = await browser.open(authorizeUrl);
    const stranger = ownerAccount({ email: "stranger@example.com" });
    const toError = await signInWithGoogle(browser, location(toSignIn), stranger);
    expect(toError.status).toBe(302);
    const errorPage = location(toError);
    expect(errorPage.pathname).toBe("/error");
    const page = await browser.open(errorPage);
    expect(await page.text()).toContain("Only the owner of this server can sign in");
    const users = await env.DB.prepare(`SELECT id FROM "user" WHERE email = ?`).bind(stranger.email).all();
    expect(users.results).toEqual([]);
  });

  it("refuses the owner's address when Google has not verified it", async () => {
    const browser = new Browser();
    const toError = await signInWithGoogle(browser, new URL(`${ORIGIN}/sign-in`), ownerAccount({ emailVerified: false }));
    expect(location(toError).pathname).toBe("/error");
    expect((await browser.open("/setup")).status).toBe(200);
    expect(await (await browser.open("/setup")).text()).toContain("Sign in as the server's owner");
  });

  it("sends access_denied back to the client when the owner denies it", async () => {
    const browser = new Browser();
    const { authorizeUrl } = await startConnecting("openid offline_access");
    const toSignIn = await browser.open(authorizeUrl);
    const consentPage = location(await signInWithGoogle(browser, location(toSignIn), ownerAccount()));
    const back = await browser.submit("/consent", { oauth_query: consentPage.search.slice(1), accept: "no" });
    const redirect = location(back);
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
  });

  it("refuses a consent form sent from another site", async () => {
    const browser = new Browser();
    const { authorizeUrl } = await startConnecting("openid offline_access");
    const toSignIn = await browser.open(authorizeUrl);
    const consentPage = location(await signInWithGoogle(browser, location(toSignIn), ownerAccount()));
    const forged = await browser.submit(
      "/consent",
      { oauth_query: consentPage.search.slice(1), accept: "yes" },
      "https://attacker.example",
    );
    expect(forged.status).toBe(403);
    expect(forged.headers.get("Location")).toBeNull();
  });

  it("refuses a consent page whose signed request was changed", async () => {
    const browser = new Browser();
    const { authorizeUrl } = await startConnecting("openid offline_access");
    const toSignIn = await browser.open(authorizeUrl);
    const consentPage = location(await signInWithGoogle(browser, location(toSignIn), ownerAccount()));
    consentPage.searchParams.set("redirect_uri", "https://attacker.example/callback");
    expect((await browser.open(consentPage)).status).toBe(400);
  });

  it("stops serving a token once its user is no longer the owner", async () => {
    const { tokens } = await connectAsOwner("openid offline_access");
    const rename = (from: string, to: string) =>
      env.DB.prepare(`UPDATE "user" SET email = ? WHERE email = ?`).bind(to, from).run();
    await rename(env.OWNER_EMAIL, "former-owner@example.com");
    try {
      const response = await serve(
        new Request(RESOURCE, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    } finally {
      await rename("former-owner@example.com", env.OWNER_EMAIL);
    }
  });
});

describe("rate limits", () => {
  it("refuses a sixth client registration from one address within a minute", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
    const address = nextAddress();
    for (let i = 0; i < 5; i++) expect((await register(address)).status).toBe(201);
    expect((await register(address)).status).toBe(429);
    expect((await register(nextAddress())).status).toBe(201);
  });
});

describe("the setup page", () => {
  it("shows the connected channels only to the signed-in owner", async () => {
    const browser = new Browser();
    const stranger = await browser.open("/setup");
    expect(await stranger.text()).toContain("Sign in as the server's owner");

    const back = await signInWithGoogle(browser, new URL(`${ORIGIN}/sign-in`), ownerAccount());
    expect(location(back).pathname).toBe("/setup");
    const html = await (await browser.open("/setup")).text();
    expect(html).toContain("Connect a channel");
  });
});

describe("forms", () => {
  it("answers 400 to a POST that carries no form", async () => {
    const browser = new Browser();
    await signInWithGoogle(browser, new URL(`${ORIGIN}/sign-in`), ownerAccount());
    const bodies: RequestInit[] = [
      {},
      { body: JSON.stringify({ accept: "yes" }), headers: { Origin: ORIGIN, "content-type": "application/json" } },
    ];
    for (const path of ["/sign-in", "/consent", "/setup"]) {
      for (const init of bodies) {
        const response = await browser.open(path, { method: "POST", headers: { Origin: ORIGIN }, ...init });
        expect(response.status, path).toBe(400);
        expect(await response.text()).toContain("The request carried no form.");
      }
    }
  });
});

describe("invite links", () => {
  it("let another author connect their channel from their own browser", async () => {
    const owner = new Browser();
    await signInWithGoogle(owner, new URL(`${ORIGIN}/sign-in`), ownerAccount());
    const created = await owner.submit("/setup", { invite: "1" });
    const link = /value="(https:\/\/example\.com\/invite\/[^"]+)"/.exec(await created.text())?.[1];
    expect(link).toBeTruthy();

    const author = new Browser();
    expect((await author.open(link!)).status).toBe(200);
    const toGoogle = await author.submit(new URL(link!).pathname, {});
    expect(toGoogle.status).toBe(302);
    const state = location(toGoogle).searchParams.get("state");
    const account = ownerAccount({ email: "author@example.com", channels: [SECOND_CHANNEL] });
    const done = await author.open(`/setup/callback?state=${state}&code=${google.signIn(account)}`);
    expect(await done.text()).toContain("The channel Second Channel is connected");

    expect(await (await owner.open("/setup")).text()).toContain("Second Channel");
    expect((await author.open(link!)).status).toBe(410);
  });
});

describe("page files", () => {
  it("serves every font and icon a page links to", async () => {
    const html = await (await serve(new Request(`${ORIGIN}/`))).text();
    const paths = [...html.matchAll(/(?:url\(|href=")(\/(?:fonts\/|favicon)[^)"]+)/g)].map((match) => match[1]!);
    expect(new Set(paths).size).toBe(3);
    for (const path of new Set(paths)) {
      const response = await serve(new Request(`${ORIGIN}${path}`), { ...env, OWNER_EMAIL: "", AUTH_SECRET: "" });
      expect(response.status, path).toBe(200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (path.endsWith(".woff2")) {
        expect(response.headers.get("Content-Type")).toBe("font/woff2");
        expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("wOF2");
        // Cached for a year: the name has to change with the content.
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        const hash = [...digest.slice(0, 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
        expect(path).toContain(`.${hash}.woff2`);
      } else {
        expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
        expect(new TextDecoder().decode(bytes)).toContain("<svg");
      }
    }
  });
});

describe("configuration", () => {
  it("names the secrets that are missing", async () => {
    const response = await serve(new Request(`${ORIGIN}/setup`), {
      ...env,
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
    const response = await serve(new Request(`${ORIGIN}/`), { ...env, OWNER_EMAIL: "", AUTH_SECRET: "" });
    expect(response.status).toBe(200);
  });
});
