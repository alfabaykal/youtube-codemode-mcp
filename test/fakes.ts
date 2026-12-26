import { APIS } from "../src/discovery.ts";
import { GOOGLE_SCOPES, type GoogleDeps } from "../src/google.ts";
import type { CacheStore, ChannelRecord, ChannelStore, OnceRecord, OnceStore } from "../src/store.ts";
import { TEST_SETTINGS } from "./settings.ts";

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
    wait: clock.wait,
    now: clock.now,
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    sealingSecret: "test-sealing-secret-0123456789abcdef",
    publicUrl: "https://example.com",
  };
}

export class ManualClock {
  private seconds: number;
  constructor(seconds: number) {
    this.seconds = seconds;
  }
  now = () => this.seconds;
  advance(seconds: number) {
    this.seconds += seconds;
  }
  /** The pauses the code asked for, in milliseconds. They pass at once. */
  waits: number[] = [];
  wait = async (milliseconds: number) => {
    this.waits.push(milliseconds);
    this.advance(milliseconds / 1000);
  };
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

export const OWNER_CHANNEL = { id: "UC-owner", title: "Example Channel", customUrl: "@examplechannel" };
export const SECOND_CHANNEL = { id: "UC-second", title: "Second Channel", customUrl: "@secondchannel" };

export function ownerAccount(overrides: Partial<FakeAccount> = {}): FakeAccount {
  return {
    refreshToken: `refresh-${crypto.randomUUID()}`,
    email: TEST_SETTINGS.OWNER_EMAIL,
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

/** A resumable upload session, as Google keeps it. */
interface UploadSession {
  /** The request that opened the session. */
  call: ApiCall;
  declaredLength: string | null;
  declaredType: string | null;
  received: Uint8Array;
}

/** What goes wrong with one PUT of file bytes: Google keeps the first `keep` of them, then answers `status` or drops the connection. */
interface UploadFault {
  keep: number;
  status?: number;
}

const concat = (a: Uint8Array, b: Uint8Array) => new Uint8Array([...a, ...b]);

/** Stands in for Google: Discovery documents, the OAuth endpoints and the YouTube APIs. */
export class FakeGoogle {
  requests: string[] = [];
  /** Servers of files on other hosts, by link. */
  files = new Map<string, (request: Request) => Response>();
  fileRequests: Request[] = [];
  uploads: UploadSession[] = [];
  /** Applied to the PUTs of file bytes in turn; the ones after them go well. */
  uploadFaults: UploadFault[] = [];
  /** Google answers with `api` instead of opening an upload session. */
  refuseUploads = false;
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

  /** A PUT to an upload session: file bytes, or a question how many arrived. */
  private async receive(upload: UploadSession, request: Request): Promise<Response> {
    const total = Number(upload.declaredLength);
    const range = request.headers.get("content-range") ?? `bytes 0-${total - 1}/${total}`;
    const answer = () => {
      const count = upload.received.byteLength;
      if (count === total) return this.api(upload.call.url);
      return new Response(null, { status: 308, headers: count > 0 ? { range: `bytes=0-${count - 1}` } : {} });
    };
    if (range === `bytes */${total}`) return answer();
    if (range !== `bytes ${upload.received.byteLength}-${total - 1}/${total}`) {
      return new Response(`unexpected Content-Range: ${range}`, { status: 400 });
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    const fault = this.uploadFaults.shift();
    upload.received = concat(upload.received, bytes.subarray(0, fault?.keep));
    if (!fault) return answer();
    if (fault.status) return new Response("try later", { status: fault.status });
    throw new TypeError("connection lost");
  }

  fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    this.requests.push(request.url);
    const file = this.files.get(request.url);
    if (file) {
      this.fileRequests.push(request);
      return file(request);
    }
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
    const session = url.searchParams.get("upload_id");
    if (session) return this.receive(this.uploads[Number(session)]!, request);
    const body = request.method === "GET" ? undefined : await request.text();
    const call = { method: request.method, url, account, contentType: request.headers.get("content-type"), body };
    this.apiCalls.push(call);
    if (url.searchParams.get("uploadType") === "resumable" && !this.refuseUploads) {
      const location = new URL(url);
      location.searchParams.set("upload_id", String(this.uploads.length));
      this.uploads.push({
        call,
        declaredLength: request.headers.get("x-upload-content-length"),
        declaredType: request.headers.get("x-upload-content-type"),
        received: new Uint8Array(),
      });
      return new Response(null, { status: 200, headers: { location: location.href } });
    }
    return this.api(url);
  };
}
