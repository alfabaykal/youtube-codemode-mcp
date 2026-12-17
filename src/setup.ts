import { escape, MIN_PASSWORD_LENGTH, page, secretEquals } from "./auth";
import {
  authorizationUrl,
  connectChannel,
  getConnection,
  GoogleError,
  type GoogleDeps,
} from "./google";

/**
 * The page where the channel owner signs in with Google, once. It is behind
 * the owner password. With a channel handle configured, it keeps the
 * authorization only of the account that owns that channel.
 */

export const SETUP_PATH = "/setup";
export const CALLBACK_PATH = "/setup/callback";

const STATE_COOKIE = "__Host-setup-state";
const STATE_TTL_SECONDS = 600;
const stateKey = (state: string) => `setup-state:${state}`;

export interface SetupDeps {
  google: GoogleDeps;
  ownerPassword: string;
  /** When set, e.g. "@mychannel", only this channel's owner can connect. */
  channelHandle?: string;
}

async function setupPage(deps: SetupDeps, notice = "", status = 200): Promise<Response> {
  const connection = await getConnection(deps.google);
  const state = connection
    ? `<p>The channel <strong>${escape(connection.channelTitle)}</strong> has been connected since ${new Date(connection.connectedAt * 1000).toISOString().slice(0, 10)}. Sign in again only if access stopped working or to connect another channel.</p>`
    : "<p>No channel is connected yet.</p>";
  const only = deps.channelHandle
    ? `<p>This server accepts only the owner of ${escape(deps.channelHandle)}.</p>`
    : "";
  return page(
    "Connect a YouTube channel",
    `${notice}${state}${only}
<p>The channel's owner has to sign in: YouTube gives analytics to the owner only. The server gets read access to channel and video details and analytics, revenue included. It cannot change the channel.</p>
<form method="post">
  <p><label>Owner password<br><input type="password" name="password" autocomplete="current-password" required></label></p>
  <p><button>Sign in with Google</button></p>
</form>`,
    status,
  );
}

const warn = (message: string) => `<p class="warn"><strong>${escape(message)}</strong></p>`;

async function begin(request: Request, deps: SetupDeps): Promise<Response> {
  const form = await request.formData();
  if (!(await secretEquals(String(form.get("password") ?? ""), deps.ownerPassword))) {
    return setupPage(deps, warn("Wrong password."), 403);
  }
  const state = crypto.randomUUID() + crypto.randomUUID();
  await deps.google.kv.put(stateKey(state), "1", { expirationTtl: STATE_TTL_SECONDS });
  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizationUrl(deps.google, state),
      // The answer from Google is accepted only in the browser that entered the password.
      "Set-Cookie": `${STATE_COOKIE}=${state}; Path=/; Max-Age=${STATE_TTL_SECONDS}; Secure; HttpOnly; SameSite=Lax`,
    },
  });
}

function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

async function finish(request: Request, deps: SetupDeps): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state") ?? "";
  const known =
    state !== "" &&
    cookie(request, STATE_COOKIE) === state &&
    (await deps.google.kv.get(stateKey(state))) !== null;
  if (!known) {
    return setupPage(deps, warn("This sign-in expired or was started in another browser. Start again."), 400);
  }
  // A state works once.
  await deps.google.kv.delete(stateKey(state));
  const code = params.get("code");
  if (!code) {
    return setupPage(deps, warn("Google gave no access: the sign-in was cancelled. Nothing changed."), 400);
  }
  try {
    const connection = await connectChannel(deps.google, code, deps.channelHandle);
    return setupPage(deps, `<p><strong>Done: the channel ${escape(connection.channelTitle)} is connected.</strong></p>`);
  } catch (error) {
    if (error instanceof GoogleError) return setupPage(deps, warn(error.message), 400);
    throw error;
  }
}

export async function handleSetup(request: Request, deps: SetupDeps): Promise<Response> {
  const missing = [
    !deps.google.clientId && "GOOGLE_CLIENT_ID",
    !deps.google.clientSecret && "GOOGLE_CLIENT_SECRET",
    (!deps.ownerPassword || deps.ownerPassword.length < MIN_PASSWORD_LENGTH) &&
      `OWNER_PASSWORD (${MIN_PASSWORD_LENGTH} characters or more)`,
  ].filter(Boolean);
  if (missing.length > 0) {
    return page("The server is not set up", `<p>Set these secrets: ${escape(missing.join(", "))}.</p>`, 500);
  }
  const { pathname } = new URL(request.url);
  if (pathname === CALLBACK_PATH && request.method === "GET") return finish(request, deps);
  if (pathname === SETUP_PATH && request.method === "GET") return setupPage(deps);
  if (pathname === SETUP_PATH && request.method === "POST") return begin(request, deps);
  return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
}
