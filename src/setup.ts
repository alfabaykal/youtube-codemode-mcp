import { answerFromGoogle, CALLBACK_PATH, sendToGoogle, type ConnectDeps, type GoogleAnswer } from "./connect";
import { connectChannel, disconnectChannel, GoogleError, listConnections, type Connection } from "./google";
import { escape, formOf, fromThisSite, notAForm, page } from "./html";
import { createInvite, finishInvite, isInviteAnswer } from "./invite";
import { signInForm } from "./signin";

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
<p>The channel's owner has to sign in: YouTube gives analytics to the owner only. The server gets access to read channel and video details and analytics, revenue included, and to change the channel when the AI assistant is asked to: edit videos and playlists, reply to and moderate comments.</p>
<form method="post" id="setup"><p><button name="connect" value="1">Sign in with Google and connect a channel</button></p>
<p>Or send the channel's owner a link to connect it from their own browser: <button name="invite" value="1">Create an invite link</button></p></form>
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

async function invite(deps: SetupDeps): Promise<Response> {
  const { url, expiresAt } = await createInvite(deps, deps.origin);
  const until = `${expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return setupPage(
    deps,
    `<p><label>Invite link <input readonly size="40" value="${escape(url)}"></label></p>
<p>Send it to the channel's owner. It connects one channel and works until ${until}. Anyone who has the link can use it.</p>`,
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
  if (answer === null) return setupPage(deps, warn(EXPIRED), 400);
  if (answer.code === null) {
    return setupPage(deps, warn("Google gave no access: the sign-in was cancelled. Nothing changed."), 400);
  }
  try {
    const connection = await connectChannel(deps.google, answer.code);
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
  if (pathname === CALLBACK_PATH) {
    const answer = await answerFromGoogle(request, deps);
    // An invited channel owner comes back here too, in their own browser, not signed in.
    if (answer !== null && isInviteAnswer(answer)) return finishInvite(deps, answer);
    if (!(await deps.isOwner(request))) {
      return answer === null ? page(TITLE, `<p class="warn"><strong>${escape(EXPIRED)}</strong></p>`, 400) : signInPage(403);
    }
    return finish(deps, answer);
  }
  if (!(await deps.isOwner(request))) return signInPage(request.method === "GET" ? 200 : 403);
  return request.method === "GET" ? setupPage(deps) : begin(request, deps);
}
