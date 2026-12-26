import type { ApiName } from "./discovery.ts";
import type { ChannelStore } from "./store.ts";
import { openFile, sendFile, UPLOAD_TYPE, type UploadDeps, type UploadFile } from "./upload.ts";

/**
 * Google on behalf of channel owners: the one-time sign-in per channel, the
 * stored authorizations, and requests to the three YouTube APIs.
 */

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/yt-analytics-monetary.readonly",
  // Writes: upload and edit videos, edit playlists, reply to and moderate comments.
  "https://www.googleapis.com/auth/youtube.force-ssl",
  // Lists the channel's members and membership levels.
  "https://www.googleapis.com/auth/youtube.channel-memberships.creator",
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

/** An access token this close to expiry is replaced instead of used. */
const EXPIRY_MARGIN_SECONDS = 60;
/** A larger response would not fit the sandbox next to the code's own data. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** A failure the caller can act on. Its message is shown to the person or the model. */
export class GoogleError extends Error {}

export interface GoogleDeps extends UploadDeps {
  channels: ChannelStore;
  /** Current time, Unix seconds. */
  now: () => number;
  clientId: string;
  clientSecret: string;
  /** Seals the stored tokens, so a copy of the database alone gives nobody access to a channel. */
  sealingSecret: string;
  /** Public origin of the server, without a trailing slash. */
  publicUrl: string;
}

export interface Connection {
  channelId: string;
  channelTitle: string;
  /** The channel's @handle. Missing for a channel connected before handles were kept. */
  handle?: string;
  /** Unix seconds. */
  connectedAt: number;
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

async function sealingKey(deps: GoogleDeps): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(deps.sealingSecret),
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

/** AES-GCM: the random IV, then the ciphertext, as base64. */
async function seal(deps: GoogleDeps, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await sealingKey(deps),
    new TextEncoder().encode(JSON.stringify(value)),
  );
  const bytes = new Uint8Array(iv.length + sealed.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(sealed), iv.length);
  return btoa(String.fromCharCode(...bytes));
}

/** Null when it was sealed with another secret. */
async function open<T>(deps: GoogleDeps, sealed: string): Promise<T | null> {
  const bytes = Uint8Array.from(atob(sealed), (char) => char.charCodeAt(0));
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12) },
      await sealingKey(deps),
      bytes.slice(12),
    );
    return JSON.parse(new TextDecoder().decode(opened)) as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === "OperationError") return null;
    throw error;
  }
}

interface AccessToken {
  token: string;
  /** Unix seconds. */
  expiresAt: number;
}

const sealAccessToken = (deps: GoogleDeps, token: string, expiresIn = 0) =>
  seal(deps, { token, expiresAt: deps.now() + expiresIn } satisfies AccessToken);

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
 * Finishes the sign-in: trades the code for tokens and stores them beside the
 * other channels' (replacing an earlier sign-in of the same channel), but only
 * when every scope was granted and the account has a channel.
 */
export async function connectChannel(deps: GoogleDeps, code: string): Promise<Connection> {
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
    return refuse(`All ${GOOGLE_SCOPES.length} permissions on the Google screen are needed. Sign in again and tick each one.`);
  }
  const response = await deps.fetch(CHANNELS_URL, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  if (!response.ok) throw new Error(`channels.list: HTTP ${response.status}`);
  const { items = [] } = (await response.json()) as {
    items?: { id: string; snippet: { title: string; customUrl?: string } }[];
  };
  const channel = items[0];
  if (!channel) {
    return refuse("This Google account has no YouTube channel. Sign in with the account that owns the channel.");
  }

  // A repeated sign-in renews the authorization and keeps the channel's place in the list.
  const earlier = await deps.channels.get(channel.id);
  const connection: Connection = {
    channelId: channel.id,
    channelTitle: channel.snippet.title,
    ...(channel.snippet.customUrl ? { handle: channel.snippet.customUrl } : {}),
    connectedAt: earlier?.connectedAt ?? deps.now(),
  };
  await deps.channels.save({
    ...connection,
    sealedRefreshToken: await seal(deps, tokens.refresh_token),
    sealedAccessToken: await sealAccessToken(deps, tokens.access_token, tokens.expires_in),
  });
  return connection;
}

/** The connected channels, the first connected first. Empty when no owner has signed in. */
export async function listConnections(deps: GoogleDeps): Promise<Connection[]> {
  return (await deps.channels.list()).map(({ channelId, channelTitle, handle, connectedAt }) => ({
    channelId,
    channelTitle,
    ...(handle ? { handle } : {}),
    connectedAt,
  }));
}

/**
 * Withdraws the server's access to a connected channel at Google, then forgets
 * the channel. When Google cannot be reached, the channel stays connected, so
 * an authorization Google still honours is never left behind unrecorded.
 */
export async function disconnectChannel(deps: GoogleDeps, channelId: string): Promise<Connection> {
  const stored = await deps.channels.get(channelId);
  if (!stored) throw new GoogleError("This channel is not connected.");
  const refreshToken = await open<string>(deps, stored.sealedRefreshToken);
  // A token sealed with another secret can't be withdrawn here; its owner withdraws it in their Google account.
  if (refreshToken !== null) {
    const response = await deps.fetch(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken }),
    });
    await response.body?.cancel();
    // 400 means Google no longer knows the token: the owner already withdrew access.
    if (!response.ok && response.status !== 400) {
      throw new GoogleError(
        `Google did not answer (HTTP ${response.status}), so the channel stays connected. Try again in a minute.`,
      );
    }
  }
  await deps.channels.remove(channelId);
  const { channelTitle, handle, connectedAt } = stored;
  return { channelId, channelTitle, ...(handle ? { handle } : {}), connectedAt };
}

/**
 * The channel a request runs as: the one named by id or @handle, or the first
 * connected when none is named.
 */
export function chooseChannel(deps: GoogleDeps, connections: Connection[], channel?: unknown): Connection {
  if (connections.length === 0) {
    throw new GoogleError(`No YouTube channel is connected. The server's owner connects channels at ${setupUrl(deps)}`);
  }
  if (channel === undefined || channel === null) return connections[0]!;
  const wanted = String(channel);
  const found = connections.find(
    (connection) =>
      connection.channelId === wanted ||
      (connection.handle !== undefined && normalizeHandle(connection.handle) === normalizeHandle(wanted)),
  );
  if (!found) {
    const known = connections.map((c) => `${c.channelId}${c.handle ? ` (${c.handle})` : ""}`).join(", ");
    throw new GoogleError(
      `The channel "${wanted}" is not connected. Connected: ${known}. The server's owner connects channels at ${setupUrl(deps)}`,
    );
  }
  return found;
}

async function accessToken(deps: GoogleDeps, channel: Connection, options: { fresh: boolean }): Promise<string> {
  const stored = await deps.channels.get(channel.channelId);
  const connectAgain = `Connect it again at ${setupUrl(deps)}`;
  if (!stored) throw new GoogleError(`The channel ${channel.channelTitle} is no longer connected. ${connectAgain}`);
  if (!options.fresh && stored.sealedAccessToken) {
    const cached = await open<AccessToken>(deps, stored.sealedAccessToken);
    if (cached && cached.expiresAt - deps.now() > EXPIRY_MARGIN_SECONDS) return cached.token;
  }
  const refreshToken = await open<string>(deps, stored.sealedRefreshToken);
  if (refreshToken === null) {
    throw new GoogleError(`The saved authorization for ${channel.channelTitle} can't be read: the server's secret changed. ${connectAgain}`);
  }
  const tokens = await token(deps, { grant_type: "refresh_token", refresh_token: refreshToken });
  if (tokens.error === "invalid_grant") {
    throw new GoogleError(
      `Google no longer accepts the saved authorization for ${channel.channelTitle} (it was revoked or expired). ${connectAgain}`,
    );
  }
  if (tokens.error || !tokens.access_token) {
    throw new Error(`Google token refresh: ${tokens.error ?? "no access token"}`);
  }
  await deps.channels.setAccessToken(channel.channelId, await sealAccessToken(deps, tokens.access_token, tokens.expires_in));
  return tokens.access_token;
}

export type QueryValue = string | number | boolean | (string | number | boolean)[] | undefined;

export interface ApiRequest {
  api: ApiName;
  /** The method's httpMethod in the Discovery document. GET when missing. */
  method?: string;
  /**
   * Relative to the API root, as `path` in the Discovery document: "youtube/v3/videos".
   * A full URL on that root works too, such as a report's downloadUrl.
   */
  path: string;
  query?: Record<string, QueryValue>;
  /** The request body, sent as JSON. */
  body?: unknown;
  /** The file for a method with mediaUpload in the Discovery document. */
  file?: UploadFile;
  /** Id or @handle of a connected channel to send the request as; the first connected when missing. */
  channel?: string;
}

const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

function httpMethod(request: ApiRequest): string {
  const method = request.method === undefined ? "GET" : String(request.method).toUpperCase();
  if (method === "GET") {
    if (request.body !== undefined || request.file !== undefined) {
      throw new GoogleError("A GET request has no body and no file.");
    }
    return method;
  }
  if (!WRITE_METHODS.includes(method)) {
    throw new GoogleError(`Unknown method "${request.method}". Use GET, ${WRITE_METHODS.join(", ")}.`);
  }
  return method;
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
  const chunks: Uint8Array<ArrayBuffer>[] = [];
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
 * Sends a request to one of the YouTube APIs as the owner of the chosen
 * connected channel and returns the body as JSON text; a body that is not JSON
 * (a CSV report, captions) comes back as a JSON string, and an empty one as
 * null. A request with a file goes to the method's upload address: first the
 * JSON body, which opens an upload session, then the file.
 */
export async function apiRequest(
  deps: GoogleDeps,
  connections: Connection[],
  request: ApiRequest,
): Promise<string> {
  const method = httpMethod(request);
  const url = requestUrl(request);
  const channel = chooseChannel(deps, connections, request.channel);
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  const file = request.file === undefined ? undefined : await openFile(deps, request.file);
  if (file) {
    // The upload addresses Discovery gives are accepted in place of the method's path.
    url.pathname = url.pathname.replace(/^(\/resumable)?(\/upload)?\//, "/upload/");
    url.searchParams.set("uploadType", "resumable");
  }
  const authorization = async (fresh: boolean) => `Bearer ${await accessToken(deps, channel, { fresh })}`;
  const send = async (fresh: boolean) =>
    deps.fetch(url, {
      method,
      headers: {
        authorization: await authorization(fresh),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(file ? { "x-upload-content-length": String(file.size), "x-upload-content-type": UPLOAD_TYPE } : {}),
      },
      body,
    });
  try {
    let response = await send(false);
    if (response.status === 401) {
      // The cached token was revoked before its expiry; a new one settles whether access is gone.
      // Google rejected the request before acting on it, so sending a write again is safe.
      await response.body?.cancel();
      response = await send(true);
    }
    if (file && response.ok) {
      const session = response.headers.get("location");
      await response.body?.cancel();
      if (!session) throw new Error("Google opened no upload session: its answer has no Location header.");
      response = await sendFile(deps, session, () => authorization(false), file);
    }
    const text = await readCapped(response);
    if (!response.ok) {
      throw new GoogleError(`YouTube API error: HTTP ${response.status}: ${text.slice(0, 2000)}`);
    }
    if (text === "") return "null";
    const isJson = (response.headers.get("content-type") ?? "").includes("json");
    return isJson ? text : JSON.stringify(text);
  } finally {
    await file?.close();
  }
}
