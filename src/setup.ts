import { answerFromGoogle, CALLBACK_PATH, sendToGoogle, type ConnectDeps, type GoogleAnswer } from "./connect.ts";
import { connectChannel, disconnectChannel, GoogleError, listConnections, type Connection } from "./google.ts";
import { escape, formOf, fromThisSite, notAForm, notice, page, refused } from "./html.ts";
import { createInvite, finishInvite, isInviteAnswer } from "./invite.ts";
import { signInForm } from "./signin.ts";

/**
 * The page where the server's owner connects YouTube channels: a channel's
 * owner signs in with Google in the server owner's browser, or in their own
 * with an invite link the server's owner sends them. Only the signed-in owner
 * sees the page and the connected channels.
 */

export const SETUP_PATH = "/setup";
const OWNER_PURPOSE = "owner";

export interface SetupDeps extends ConnectDeps {
  /** Whether the request comes from the server's owner, signed in. */
  isOwner: (request: Request) => Promise<boolean>;
  /** Public origin of the server, without a trailing slash. */
  origin: string;
}

const DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const day = (seconds: number) => DATE.format(new Date(seconds * 1000));
const TITLE = "Connect a YouTube channel";

function signInPage(status = 200): Response {
  return page("Sign in", `<p class="lead">Sign in as the server's owner to connect channels.</p>${signInForm()}`, status);
}

/** A colour of its own for each channel, so a row is told apart at a glance. */
function hue(channelId: string): number {
  let hash = 0;
  for (const char of channelId) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return hash;
}

function channelRow(connection: Connection): string {
  const title = escape(connection.channelTitle);
  const initial = escape(([...connection.channelTitle][0] ?? "?").toUpperCase());
  const handle = connection.handle ? `${escape(connection.handle)}, ` : "";
  return `<li><span class="avatar" style="--hue: ${hue(connection.channelId)}" aria-hidden="true">${initial}</span>
<span class="channel"><strong>${title}</strong><span>${handle}connected ${day(connection.connectedAt)}</span></span>
<button form="setup" class="button quiet" name="disconnect" value="${escape(connection.channelId)}" data-confirm="Disconnect ${title}? The assistant loses access to it." aria-label="Disconnect ${title}">Disconnect</button></li>`;
}

async function setupPage(deps: SetupDeps, top = "", status = 200): Promise<Response> {
  const connections = await listConnections(deps.google);
  const list = connections.length
    ? `<p class="lead">The AI assistant can read these channels and change them when you ask.</p>
<ul class="channels">${connections.map(channelRow).join("")}</ul>`
    : `<p class="lead">Connect a channel so the AI assistant can read it and change it when you ask.</p>
<p class="empty">No channel is connected yet.</p>`;
  return page(
    "Channels",
    `${top}${list}
<form method="post" id="setup"></form>
<p class="actions"><button form="setup" class="button primary" name="connect" value="1">Connect a channel</button></p>
<p class="small">Sign in with the Google account that owns the channel and tick every permission: YouTube gives analytics only to a channel's owner. Connect a channel again to renew its access.</p>
<h2>Invite a channel's owner</h2>
<p>Send a one-time link to someone who owns a channel. They connect it from their own browser, without signing in here.</p>
<p class="actions"><button form="setup" class="button secondary" name="invite" value="1">Create an invite link</button></p>`,
    status,
  );
}

async function disconnect(deps: SetupDeps, channelId: string): Promise<Response> {
  try {
    const channel = await disconnectChannel(deps.google, channelId);
    return setupPage(deps, notice("ok", `The channel ${channel.channelTitle} is disconnected.`));
  } catch (error) {
    if (error instanceof GoogleError) return setupPage(deps, notice("warn", error.message), 400);
    throw error;
  }
}

async function invite(deps: SetupDeps): Promise<Response> {
  const { url, expiresAt } = await createInvite(deps, deps.origin);
  const until = `${expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return setupPage(
    deps,
    `<div class="notice ok" role="status">
<p>Invite link created. Send it to the channel's owner.</p>
<div class="link"><input id="invite-link" readonly value="${escape(url)}" aria-label="Invite link"><button type="button" class="button secondary" data-copy="invite-link" hidden>Copy</button></div>
<p class="small">It connects one channel and works until ${until}. Anyone who has the link can use it.</p>
</div>`,
  );
}

async function begin(request: Request, deps: SetupDeps): Promise<Response> {
  const form = await formOf(request);
  if (!form) return notAForm();
  const channelId = form.get("disconnect");
  if (channelId !== null) return disconnect(deps, String(channelId));
  if (form.get("invite") !== null) return invite(deps);
  return sendToGoogle(deps, OWNER_PURPOSE);
}

const EXPIRED = "This sign-in expired or was started in another browser. Start again.";

async function finish(deps: SetupDeps, answer: GoogleAnswer | null): Promise<Response> {
  if (answer === null) return setupPage(deps, notice("warn", EXPIRED), 400);
  if (answer.code === null) {
    return setupPage(deps, notice("warn", "Google gave no access: the sign-in was cancelled. Nothing changed."), 400);
  }
  try {
    const connection = await connectChannel(deps.google, answer.code);
    return setupPage(deps, notice("ok", `The channel ${connection.channelTitle} is connected.`));
  } catch (error) {
    if (error instanceof GoogleError) return setupPage(deps, notice("warn", error.message), 400);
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
    return refused();
  }
  if (pathname === CALLBACK_PATH) {
    const answer = await answerFromGoogle(request, deps);
    // An invited channel owner comes back here too, in their own browser, not signed in.
    if (answer !== null && isInviteAnswer(answer)) return finishInvite(deps, answer);
    if (!(await deps.isOwner(request))) {
      return answer === null ? page(TITLE, notice("warn", EXPIRED), 400) : signInPage(403);
    }
    return finish(deps, answer);
  }
  if (!(await deps.isOwner(request))) return signInPage(request.method === "GET" ? 200 : 403);
  return request.method === "GET" ? setupPage(deps) : begin(request, deps);
}
