import { APIS } from "../src/discovery";
import { GOOGLE_SCOPES, type GoogleDeps } from "../src/google";

/** Each test works on its own keys, so tests never see each other's data. */
export function isolatedKv(kv: KVNamespace): KVNamespace {
  const prefix = `${crypto.randomUUID()}:`;
  return {
    getWithMetadata: (key: string, type?: "text") => kv.getWithMetadata(prefix + key, type as "text"),
    get: (key: string, type?: "text") => kv.get(prefix + key, type as "text"),
    put: (key: string, value: string | ArrayBuffer, options?: KVNamespacePutOptions) =>
      kv.put(prefix + key, value, options),
    delete: (key: string) => kv.delete(prefix + key),
    list: async (options: KVNamespaceListOptions = {}) => {
      const page = await kv.list({ ...options, prefix: prefix + (options.prefix ?? "") });
      return { ...page, keys: page.keys.map((key) => ({ ...key, name: key.name.slice(prefix.length) })) };
    },
  } as unknown as KVNamespace;
}

export function googleDeps(kv: KVNamespace, google: FakeGoogle, clock: ManualClock): GoogleDeps {
  return {
    kv,
    fetch: google.fetch,
    now: clock.now,
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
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
  /** Scopes the person granted on the consent screen. */
  scope: string;
  channels: { id: string; title: string; customUrl?: string }[];
}

export const OWNER_CHANNEL = { id: "UC-owner", title: "Example Channel", customUrl: "@examplechannel" };
export const SECOND_CHANNEL = { id: "UC-second", title: "Second Channel", customUrl: "@secondchannel" };

export function ownerAccount(overrides: Partial<FakeAccount> = {}): FakeAccount {
  return {
    refreshToken: `refresh-${crypto.randomUUID()}`,
    scope: GOOGLE_SCOPES.join(" "),
    channels: [OWNER_CHANNEL],
    ...overrides,
  };
}

interface ApiCall {
  method: string;
  url: URL;
  /** The account whose access token the call carried. */
  account: FakeAccount;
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

  /** A code as Google would hand to /setup/callback after this account signs in. */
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
      ...(withRefresh ? { refresh_token: account.refreshToken } : {}),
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
    this.apiCalls.push({ method: request.method, url, account });
    return this.api(url);
  };
}
