import type { ApiName } from "./discovery";

/**
 * Google on behalf of the channel owner: the one-time sign-in, the stored
 * authorization, and read-only requests to the three YouTube APIs.
 */

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/yt-analytics-monetary.readonly",
] as const;

export const API_ROOTS: Record<ApiName, string> = {
  youtube: "https://youtube.googleapis.com/",
  youtubeAnalytics: "https://youtubeanalytics.googleapis.com/",
  youtubeReporting: "https://youtubereporting.googleapis.com/",
};

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const CHANNELS_URL = "https://youtube.googleapis.com/youtube/v3/channels?part=snippet&mine=true";

const CONNECTION_KEY = "google:connection";
const ACCESS_KEY = "google:access";
/** An access token this close to expiry is replaced instead of used. */
const EXPIRY_MARGIN_SECONDS = 60;
/** A larger response would not fit the sandbox next to the code's own data. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** A failure the caller can act on. Its message is shown to the person or the model. */
export class GoogleError extends Error {}

export interface GoogleDeps {
  kv: KVNamespace;
  fetch: typeof fetch;
  /** Current time, Unix seconds. */
  now: () => number;
  clientId: string;
  clientSecret: string;
  /** Public origin of this Worker, without a trailing slash. */
  publicUrl: string;
}

export interface Connection {
  channelId: string;
  channelTitle: string;
  /** Unix seconds. */
  connectedAt: number;
}

interface StoredConnection extends Connection {
  refreshToken: string;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

const redirectUri = (deps: GoogleDeps) => `${deps.publicUrl}/setup/callback`;
const setupUrl = (deps: GoogleDeps) => `${deps.publicUrl}/setup`;

// The stored tokens are sealed with a key derived from the client secret, so
// a copy of the KV namespace alone gives nobody access to the channel.

async function sealingKey(deps: GoogleDeps): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(deps.clientSecret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: new TextEncoder().encode("youtube-codemode-mcp stored tokens"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function seal(deps: GoogleDeps, value: unknown): Promise<ArrayBuffer> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await sealingKey(deps),
    new TextEncoder().encode(JSON.stringify(value)),
  );
  const out = new Uint8Array(iv.length + sealed.byteLength);
  out.set(iv);
  out.set(new Uint8Array(sealed), iv.length);
  return out.buffer;
}

/** Null when nothing is stored, or when it was sealed with another client secret. */
async function open<T>(deps: GoogleDeps, key: string): Promise<T | null> {
  const stored = await deps.kv.get(key, "arrayBuffer");
  if (stored === null) return null;
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: stored.slice(0, 12) },
      await sealingKey(deps),
      stored.slice(12),
    );
    return JSON.parse(new TextDecoder().decode(opened)) as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === "OperationError") return null;
    throw error;
  }
}

/** Where the owner's browser goes to sign in. `state` comes back to /setup/callback. */
export function authorizationUrl(deps: GoogleDeps, state: string): string {
  const query = new URLSearchParams({
    client_id: deps.clientId,
    redirect_uri: redirectUri(deps),
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    // offline + consent: Google returns a refresh token on every sign-in, not only the first.
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `${AUTH_URL}?${query}`;
}

async function token(deps: GoogleDeps, grant: Record<string, string>): Promise<TokenResponse> {
  const response = await deps.fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: deps.clientId,
      client_secret: deps.clientSecret,
      ...grant,
    }),
  });
  const body = (await response.json()) as TokenResponse;
  if (!response.ok && !body.error) throw new Error(`Google token endpoint: HTTP ${response.status}`);
  return body;
}

const normalizeHandle = (handle: string) => handle.replace(/^@/, "").toLowerCase();

/**
 * Finishes the sign-in: trades the code for tokens and stores them, but only
 * when every scope was granted and the account has a channel. With `handle`
 * given, the channel must be that one.
 */
export async function connectChannel(
  deps: GoogleDeps,
  code: string,
  handle?: string,
): Promise<Connection> {
  const tokens = await token(deps, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri(deps),
  });
  if (tokens.error || !tokens.access_token) {
    throw new GoogleError(
      `Google did not accept the sign-in: ${tokens.error_description ?? tokens.error ?? "no token"}.`,
    );
  }
  const refuse = async (message: string): Promise<never> => {
    // The authorization is not kept, so it is withdrawn at Google as well.
    await deps.fetch(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.access_token! }),
    });
    throw new GoogleError(message);
  };

  const granted = new Set((tokens.scope ?? "").split(" "));
  if (!tokens.refresh_token || !GOOGLE_SCOPES.every((scope) => granted.has(scope))) {
    return refuse("All three permissions on the Google screen are needed. Sign in again and tick each one.");
  }
  const response = await deps.fetch(CHANNELS_URL, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  if (!response.ok) throw new Error(`channels.list: HTTP ${response.status}`);
  const { items = [] } = (await response.json()) as {
    items?: { id: string; snippet: { title: string; customUrl?: string } }[];
  };
  const label = (item: (typeof items)[number]) => item.snippet.customUrl ?? item.snippet.title;
  const channel = handle
    ? items.find((item) => normalizeHandle(item.snippet.customUrl ?? "") === normalizeHandle(handle))
    : items[0];
  if (!channel) {
    return refuse(
      items.length === 0
        ? "This Google account has no YouTube channel. Sign in with the account that owns the channel."
        : `This account does not own the channel ${handle} (its channel: ${items.map(label).join(", ")}). Sign in with the account that owns it.`,
    );
  }

  const connection: StoredConnection = {
    refreshToken: tokens.refresh_token,
    channelId: channel.id,
    channelTitle: channel.snippet.title,
    connectedAt: deps.now(),
  };
  await deps.kv.put(CONNECTION_KEY, await seal(deps, connection));
  await storeAccessToken(deps, tokens);
  const { refreshToken: _, ...info } = connection;
  return info;
}

/** The connected channel, or null when the owner has not signed in. */
export async function getConnection(deps: GoogleDeps): Promise<Connection | null> {
  const stored = await open<StoredConnection>(deps, CONNECTION_KEY);
  if (!stored) return null;
  const { refreshToken: _, ...info } = stored;
  return info;
}

async function storeAccessToken(deps: GoogleDeps, tokens: TokenResponse): Promise<string> {
  const expiresAt = deps.now() + (tokens.expires_in ?? 0);
  await deps.kv.put(ACCESS_KEY, await seal(deps, { token: tokens.access_token, expiresAt }));
  return tokens.access_token!;
}

async function accessToken(deps: GoogleDeps, options: { fresh: boolean }): Promise<string> {
  if (!options.fresh) {
    const cached = await open<{ token: string; expiresAt: number }>(deps, ACCESS_KEY);
    if (cached && cached.expiresAt - deps.now() > EXPIRY_MARGIN_SECONDS) return cached.token;
  }
  const connection = await open<StoredConnection>(deps, CONNECTION_KEY);
  if (!connection) {
    throw new GoogleError(
      `The YouTube channel is not connected. The channel owner has to sign in with Google at ${setupUrl(deps)}`,
    );
  }
  const tokens = await token(deps, {
    grant_type: "refresh_token",
    refresh_token: connection.refreshToken,
  });
  if (tokens.error === "invalid_grant") {
    throw new GoogleError(
      `Google no longer accepts the saved authorization (it was revoked or expired). The channel owner has to sign in again at ${setupUrl(deps)}`,
    );
  }
  if (tokens.error || !tokens.access_token) {
    throw new Error(`Google token refresh: ${tokens.error ?? "no access token"}`);
  }
  return storeAccessToken(deps, tokens);
}

export type QueryValue = string | number | boolean | (string | number | boolean)[] | undefined;

export interface ApiRequest {
  api: ApiName;
  /** Relative to the API root, as `path` in the Discovery document: "youtube/v3/videos". */
  path: string;
  query?: Record<string, QueryValue>;
}

function requestUrl(request: ApiRequest): URL {
  const root = Object.hasOwn(API_ROOTS, request.api) ? API_ROOTS[request.api] : undefined;
  if (!root) {
    throw new GoogleError(`Unknown api "${request.api}". Use one of: ${Object.keys(API_ROOTS).join(", ")}.`);
  }
  if (typeof request.path !== "string") throw new GoogleError("path must be a string.");
  let url: URL;
  try {
    url = new URL(request.path, root);
  } catch {
    throw new GoogleError(`Invalid path "${request.path}".`);
  }
  if (url.origin !== new URL(root).origin) {
    throw new GoogleError(`path must stay on ${root}, like "${request.api === "youtube" ? "youtube/v3/videos" : "v2/reports"}".`);
  }
  for (const [name, value] of Object.entries(request.query ?? {})) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined && item !== null) url.searchParams.append(name, String(item));
    }
  }
  return url;
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new GoogleError(
        `The response is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB. Ask for less: fewer fields (the fields parameter), a smaller maxResults, or a shorter date range.`,
      );
    }
    chunks.push(value);
  }
  return await new Blob(chunks).text();
}

/**
 * Sends a GET request to one of the YouTube APIs as the channel owner and
 * returns the body as JSON text; a body that is not JSON (a CSV report,
 * captions) comes back as a JSON string. Only GET exists here: the server
 * cannot change the channel.
 */
export async function apiRequest(deps: GoogleDeps, request: ApiRequest): Promise<string> {
  const url = requestUrl(request);
  const send = async (fresh: boolean) =>
    deps.fetch(url, {
      headers: { authorization: `Bearer ${await accessToken(deps, { fresh })}` },
    });
  let response = await send(false);
  if (response.status === 401) {
    // The cached token was revoked before its expiry; a new one settles whether access is gone.
    await response.body?.cancel();
    response = await send(true);
  }
  const body = await readCapped(response);
  if (!response.ok) {
    throw new GoogleError(`YouTube API error: HTTP ${response.status}: ${body.slice(0, 2000)}`);
  }
  const isJson = (response.headers.get("content-type") ?? "").includes("json");
  return isJson ? body : JSON.stringify(body);
}
