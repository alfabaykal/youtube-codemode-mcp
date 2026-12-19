import { APIS } from "../src/discovery";
import { GOOGLE_SCOPES, type GoogleDeps } from "../src/google";
import type { CacheStore, ChannelRecord, ChannelStore, OnceRecord, OnceStore } from "../src/store";

/** Connected channels kept in memory, so each test starts with none. */
export function memoryChannels(): ChannelStore {
  const rows = new Map<string, ChannelRecord>();
  return {
    list: async () =>
      [...rows.values()].sort((a, b) => a.connectedAt - b.connectedAt || a.channelId.localeCompare(b.channelId)),
    get: async (channelId) => rows.get(channelId) ?? null,
    save: async (record) => void rows.set(record.channelId, { ...record }),
    setAccessToken: async (channelId, sealed) => {
      const row = rows.get(channelId);
      if (row) row.sealedAccessToken = sealed;
    },
    remove: async (channelId) => void rows.delete(channelId),
  };
}

export function memoryCache(): CacheStore {
  const rows = new Map<string, { value: string; fetchedAt: number }>();
  return {
    get: async (key) => rows.get(key) ?? null,
    put: async (key, value, fetchedAt) => void rows.set(key, { value, fetchedAt }),
  };
}

export function memoryOnce(clock: ManualClock): OnceStore {
  const records = new Map<string, OnceRecord>();
  const live = (record: OnceRecord | undefined) =>
    record !== undefined && record.expiresAt.getTime() > clock.now() * 1000 ? record : null;
  return {
    create: async (id, value, expiresAt) => void records.set(id, { value, expiresAt }),
    find: async (id) => live(records.get(id)),
    consume: async (id) => {
      const record = records.get(id);
      records.delete(id);
      return live(record);
    },
  };
}

export function googleDeps(channels: ChannelStore, google: FakeGoogle, clock: ManualClock): GoogleDeps {
  return {
    channels,
    fetch: google.fetch,
    now: clock.now,
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    sealingSecret: "test-sealing-secret-0123456789abcdef",
    publicUrl: "https://example.com",
  };
}

export class ManualClock {
  constructor(private seconds: number) {}
  now = () => this.seconds;
  advance(seconds: number) {
    this.seconds += seconds;
  }
}

/** A small Discovery document with one GET and one POST method. */
export function discoveryDocument(name: string, extraGetMethod?: string) {
  return {
    name,
    version: "v1",
    title: `${name} API`,
    rootUrl: `https://${name}.googleapis.com/`,
    servicePath: "",
    auth: { oauth2: { scopes: {} } },
    parameters: { fields: { type: "string", location: "query" } },
    schemas: {
      Video: { id: "Video", properties: { statistics: { $ref: "VideoStatistics" } } },
      VideoStatistics: { id: "VideoStatistics", properties: { viewCount: { type: "string" } } },
      VideoUpload: { id: "VideoUpload", properties: {} },
    },
    resources: {
      videos: {
        methods: {
          list: {
            id: `${name}.videos.list`,
            httpMethod: "GET",
            path: "v1/videos",
            description: "Lists videos.",
            response: { $ref: "Video" },
          },
          insert: {
            id: `${name}.videos.insert`,
            httpMethod: "POST",
            path: "v1/videos",
            request: { $ref: "VideoUpload" },
          },
          ...(extraGetMethod
            ? { [extraGetMethod]: { id: `${name}.videos.${extraGetMethod}`, httpMethod: "GET", path: "v1/new" } }
            : {}),
        },
      },
      thumbnails: {
        methods: { set: { id: `${name}.thumbnails.set`, httpMethod: "POST", path: "v1/thumbnails" } },
      },
      jobs: {
        resources: {
          reports: {
            methods: { get: { id: `${name}.jobs.reports.get`, httpMethod: "GET", path: "v1/jobs/{jobId}" } },
          },
        },
      },
    },
  };
}

export interface FakeAccount {
  refreshToken: string;
  /** The account's Google identity, as the ID token names it. */
  email: string;
  emailVerified: boolean;
  /** Scopes the person granted on the consent screen. */
  scope: string;
  channels: { id: string; title: string; customUrl?: string }[];
}

/** OWNER_EMAIL in vitest.config.ts. */
export const OWNER_EMAIL = "owner@example.com";

export const OWNER_CHANNEL = { id: "UC-owner", title: "Example Channel", customUrl: "@examplechannel" };
export const SECOND_CHANNEL = { id: "UC-second", title: "Second Channel", customUrl: "@secondchannel" };

export function ownerAccount(overrides: Partial<FakeAccount> = {}): FakeAccount {
  return {
    refreshToken: `refresh-${crypto.randomUUID()}`,
    email: OWNER_EMAIL,
    emailVerified: true,
    scope: GOOGLE_SCOPES.join(" "),
    channels: [OWNER_CHANNEL],
    ...overrides,
  };
}

const base64url = (value: string) => btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** An ID token as Google's token endpoint returns it. Read without its signature, as Google's own answer over TLS. */
function idToken(account: FakeAccount): string {
  const claims = {
    iss: "https://accounts.google.com",
    aud: "test-client-id",
    sub: `google-${account.email}`,
    email: account.email,
    email_verified: account.emailVerified,
    name: account.email.split("@")[0],
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  return [base64url(JSON.stringify({ alg: "RS256", typ: "JWT" })), base64url(JSON.stringify(claims)), "signature"].join(".");
}

interface ApiCall {
  method: string;
  url: URL;
  /** The account whose access token the call carried. */
  account: FakeAccount;
  contentType: string | null;
  /** The body of a call that is not a GET. */
  body: string | undefined;
}

/** Stands in for Google: Discovery documents, the OAuth endpoints and the YouTube APIs. */
export class FakeGoogle {
  requests: string[] = [];
  down = false;
  extraGetMethod: string | undefined;

  /** Authorization codes a sign-in would bring back, by code. */
  codes = new Map<string, FakeAccount>();
  tokenRequests: URLSearchParams[] = [];
  revoked: string[] = [];
  apiCalls: ApiCall[] = [];
  /** Answers a YouTube API call. */
  api: (url: URL) => Response = (url) => Response.json({ path: url.pathname });

  private accessTokens = new Map<string, FakeAccount>();
  private refreshTokens = new Map<string, FakeAccount>();
  private issued = 0;

  /** A code as Google would hand back to the server after this account signs in. */
  signIn(account: FakeAccount): string {
    const code = `code-${crypto.randomUUID()}`;
    this.codes.set(code, account);
    return code;
  }

  /** What happens when the owner removes the app's access in their Google account. */
  revokeAccess(account: FakeAccount) {
    this.refreshTokens.delete(account.refreshToken);
    this.expireAccessTokens();
  }

  /** Makes Google reject every access token issued so far. */
  expireAccessTokens() {
    this.accessTokens.clear();
  }

  private issue(account: FakeAccount, withRefresh: boolean): Response {
    const access = `access-${++this.issued}`;
    this.accessTokens.set(access, account);
    return Response.json({
      access_token: access,
      expires_in: 3600,
      scope: account.scope,
      token_type: "Bearer",
      ...(withRefresh ? { refresh_token: account.refreshToken, id_token: idToken(account) } : {}),
    });
  }

  fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    this.requests.push(request.url);
    if (this.down) return new Response("unavailable", { status: 503 });

    const discovery = Object.entries(APIS).find(([, apiUrl]) => apiUrl === request.url)?.[0];
    if (discovery) return Response.json(discoveryDocument(discovery, this.extraGetMethod));

    if (request.url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(await request.text());
      this.tokenRequests.push(form);
      if (form.get("grant_type") === "authorization_code") {
        const account = this.codes.get(form.get("code") ?? "");
        if (!account) return Response.json({ error: "invalid_grant" }, { status: 400 });
        this.codes.delete(form.get("code")!);
        this.refreshTokens.set(account.refreshToken, account);
        return this.issue(account, true);
      }
      const account = this.refreshTokens.get(form.get("refresh_token") ?? "");
      if (!account) {
        return Response.json(
          { error: "invalid_grant", error_description: "Token has been expired or revoked." },
          { status: 400 },
        );
      }
      return this.issue(account, false);
    }

    if (request.url === "https://oauth2.googleapis.com/revoke") {
      const token = new URLSearchParams(await request.text()).get("token")!;
      this.revoked.push(token);
      // Revoking either token of a grant withdraws the whole grant.
      const account = this.accessTokens.get(token) ?? this.refreshTokens.get(token);
      if (!account) return Response.json({ error: "invalid_token" }, { status: 400 });
      this.revokeAccess(account);
      return new Response(null, { status: 200 });
    }

    const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const account = this.accessTokens.get(bearer);
    if (!account) {
      return Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 });
    }
    if (url.pathname === "/youtube/v3/channels" && url.searchParams.get("mine") === "true") {
      return Response.json({
        items: account.channels.map(({ id, title, customUrl }) => ({ id, snippet: { title, customUrl } })),
      });
    }
    const body = request.method === "GET" ? undefined : await request.text();
    this.apiCalls.push({ method: request.method, url, account, contentType: request.headers.get("content-type"), body });
    return this.api(url);
  };
}
