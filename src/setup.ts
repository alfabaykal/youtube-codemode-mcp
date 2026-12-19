import {
  authorizationUrl,
  connectChannel,
  disconnectChannel,
  GoogleError,
  listConnections,
  type Connection,
  type GoogleDeps,
} from "./google";
import { escape, fromThisSite, page } from "./html";
import { signInForm } from "./signin";
import type { OnceStore } from "./store";

/**
 * The page where the server's owner connects YouTube channels: each channel's
 * owner signs in with Google once, in the server owner's browser. Only the
 * signed-in owner sees the page and the connected channels.
 */

export const SETUP_PATH = "/setup";
export const CALLBACK_PATH = "/setup/callback";

const STATE_COOKIE = "__Host-setup-state";
const STATE_TTL_SECONDS = 600;
const stateKey = (state: string) => `setup-state:${state}`;

export interface SetupDeps {
  google: GoogleDeps;
  once: OnceStore;
  /** Whether the request comes from the server's owner, signed in. */
  isOwner: (request: Request) => Promise<boolean>;
  /** Public origin of the server, without a trailing slash. */
  origin: string;
}

const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const TITLE = "Connect a YouTube channel";

function signInPage(status = 200): Response {
  return page(TITLE, `<p>Sign in as the server's owner to connect channels.</p>${signInForm()}`, status);
}

async function setupPage(deps: SetupDeps, notice = "", status = 200): Promise<Response> {
  const connections = await listConnections(deps.google);
  const list = (connection: Connection) =>
    `<li><strong>${escape(connection.channelTitle)}</strong>${connection.handle ? ` ${escape(connection.handle)}` : ""}, since ${day(connection.connectedAt)} <button form="setup" name="disconnect" value="${escape(connection.channelId)}">Disconnect</button></li>`;
  const state = connections.length
    ? `<h2>Connected channels</h2>
<ul>${connections.map(list).join("")}</ul>
<p>Connect again to renew a channel whose access stopped working. Disconnect withdraws the server's access at Google and forgets the channel.</p>`
    : "<p>No channel is connected yet.</p>";
  return page(
    TITLE,
    `${notice}
<p>The channel's owner has to sign in: YouTube gives analytics to the owner only. The server gets read access to channel and video details and analytics, revenue included. It cannot change the channel.</p>
<form method="post" id="setup"><p><button name="connect" value="1">Sign in with Google and connect a channel</button></p></form>
${state}`,
    status,
  );
}

const done = (message: string) => `<p><strong>${escape(message)}</strong></p>`;
const warn = (message: string) => `<p class="warn"><strong>${escape(message)}</strong></p>`;

async function disconnect(deps: SetupDeps, channelId: string): Promise<Response> {
  try {
    const channel = await disconnectChannel(deps.google, channelId);
    return setupPage(deps, done(`Done: the channel ${channel.channelTitle} is disconnected.`));
  } catch (error) {
    if (error instanceof GoogleError) return setupPage(deps, warn(error.message), 400);
    throw error;
  }
}

async function begin(request: Request, deps: SetupDeps): Promise<Response> {
  const form = await request.formData();
  const channelId = form.get("disconnect");
  if (channelId !== null) return disconnect(deps, String(channelId));
  const state = crypto.randomUUID() + crypto.randomUUID();
  await deps.once.create(stateKey(state), new Date(deps.google.now() * 1000 + STATE_TTL_SECONDS * 1000));
  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizationUrl(deps.google, state),
      // The answer from Google is accepted only in the browser that started the sign-in.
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
  // A state works once.
  const known =
    state !== "" && cookie(request, STATE_COOKIE) === state && (await deps.once.consume(stateKey(state)));
  if (!known) {
    return setupPage(deps, warn("This sign-in expired or was started in another browser. Start again."), 400);
  }
  const code = params.get("code");
  if (!code) {
    return setupPage(deps, warn("Google gave no access: the sign-in was cancelled. Nothing changed."), 400);
  }
  try {
    const connection = await connectChannel(deps.google, code);
    return setupPage(deps, done(`Done: the channel ${connection.channelTitle} is connected.`));
  } catch (error) {
    if (error instanceof GoogleError) return setupPage(deps, warn(error.message), 400);
    throw error;
  }
}

/** The response for the setup page, or null when `request` is not for it. */
export async function handleSetup(request: Request, deps: SetupDeps): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== SETUP_PATH && pathname !== CALLBACK_PATH) return null;
  const method = pathname === SETUP_PATH ? ["GET", "POST"] : ["GET"];
  if (!method.includes(request.method)) {
    return new Response("Method not allowed", { status: 405, headers: { Allow: method.join(", ") } });
  }
  if (request.method === "POST" && !fromThisSite(request, deps.origin)) {
    return page("Refused", "<p>The form came from another site.</p>", 403);
  }
  if (!(await deps.isOwner(request))) return signInPage(request.method === "GET" && pathname === SETUP_PATH ? 200 : 403);
  if (pathname === CALLBACK_PATH) return finish(request, deps);
  return request.method === "GET" ? setupPage(deps) : begin(request, deps);
}
