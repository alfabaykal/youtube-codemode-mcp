import { escape, MIN_PASSWORD_LENGTH, page, secretEquals } from "./auth";
import {
  authorizationUrl,
  connectChannel,
  GoogleError,
  listConnections,
  type Connection,
  type GoogleDeps,
} from "./google";

/**
 * The page where each channel's owner signs in with Google, once per
 * channel. It is behind the owner password. With channel handles configured,
 * it keeps the authorization only of accounts that own one of them.
 */

export const SETUP_PATH = "/setup";
export const CALLBACK_PATH = "/setup/callback";

const STATE_COOKIE = "__Host-setup-state";
const STATE_TTL_SECONDS = 600;
const stateKey = (state: string) => `setup-state:${state}`;

export interface SetupDeps {
  google: GoogleDeps;
  ownerPassword: string;
  /** When not empty, e.g. ["@mychannel"], only these channels' owners can connect. */
  channelHandles?: string[];
}

const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

async function setupPage(
  deps: SetupDeps,
  notice = "",
  status = 200,
  justConnected?: Connection,
): Promise<Response> {
  const connections = await listConnections(deps.google);
  // A channel stored moments ago can be missing from the list for up to a minute.
  if (justConnected && !connections.some((c) => c.channelId === justConnected.channelId)) {
    connections.push(justConnected);
  }
  const state = connections.length
    ? `<p>Connected channels:</p>
<ul>${connections
        .map(
          (c) =>
            `<li><strong>${escape(c.channelTitle)}</strong>${c.handle ? ` ${escape(c.handle)}` : ""}, since ${day(c.connectedAt)}</li>`,
        )
        .join("")}</ul>
<p>Sign in again to connect another channel, or to renew a channel whose access stopped working.</p>`
    : "<p>No channel is connected yet.</p>";
  const handles = deps.channelHandles ?? [];
  const only = handles.length
    ? `<p>This server accepts only the owner${handles.length === 1 ? " of" : "s of"} ${escape(handles.join(", "))}.</p>`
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
    const connection = await connectChannel(deps.google, code, deps.channelHandles);
    return setupPage(
      deps,
      `<p><strong>Done: the channel ${escape(connection.channelTitle)} is connected.</strong></p>`,
      200,
      connection,
    );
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
