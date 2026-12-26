import { sendToGoogle, type ConnectDeps, type GoogleAnswer } from "./connect.ts";
import { connectChannel, GoogleError } from "./google.ts";
import { ACCESS, fromThisSite, GOOGLE_PERMISSIONS_URL, notice, page, refused } from "./html.ts";

/**
 * Invite links: the owner sends one to another channel's owner, who opens it
 * in their own browser and connects their channel without signing in to the
 * server. A link connects one channel and works for 24 hours. The server keeps
 * only a hash of it, so the database alone cannot be used to make a link work.
 */

export const INVITE_PATH = "/invite/";
const INVITE_TTL_SECONDS = 24 * 60 * 60;
const PURPOSE_PREFIX = "invite:";
const TITLE = "Connect your YouTube channel";

const inviteKey = (id: string) => `invite:${id}`;

async function inviteId(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface Invite {
  url: string;
  expiresAt: Date;
}

/** A new invite link. Only the owner may call this. */
export async function createInvite(deps: ConnectDeps, origin: string): Promise<Invite> {
  const token = newToken();
  const expiresAt = new Date((deps.google.now() + INVITE_TTL_SECONDS) * 1000);
  await deps.once.create(inviteKey(await inviteId(token)), "1", expiresAt);
  return { url: `${origin}${INVITE_PATH}${token}`, expiresAt };
}

// The link is in the address bar: pages it opens must not pass it on in the Referer header.
const noReferrer = () => new Headers({ "Referrer-Policy": "no-referrer" });
const guestPage = (body: string, status = 200, title = TITLE) => page(title, body, status, noReferrer());
const WITHDRAW = `<p class="small">You can withdraw the access at any time in your Google account's <a href="${GOOGLE_PERMISSIONS_URL}">third-party connections</a>.</p>`;

const UNUSABLE = "It was already used or has expired. Ask the person who sent it for a new one.";
const unusable = () => guestPage(notice("warn", UNUSABLE), 410, "This invite link no longer works");

function invitePage(): Response {
  return guestPage(`<p class="lead">The owner of this server invites you to connect your channel to their AI assistant. Once it is connected, the assistant can:</p>
${ACCESS}
<ol class="steps">
<li>Sign in with the Google account that owns the channel.</li>
<li>Google warns that the app is not verified: choose Advanced, then continue to the app.</li>
<li>Tick every permission and continue.</li>
</ol>
<form method="post"><p class="actions"><button class="button primary">Connect your channel</button></p></form>
${WITHDRAW}`);
}

/** The response for an invite link, or null when `request` is not for one. */
export async function handleInvite(request: Request, deps: ConnectDeps, origin: string): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith(INVITE_PATH)) return null;
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  if (request.method === "POST" && !fromThisSite(request, origin)) {
    return refused(noReferrer());
  }
  const id = await inviteId(pathname.slice(INVITE_PATH.length));
  if ((await deps.once.find(inviteKey(id))) === null) return unusable();
  return request.method === "GET" ? invitePage() : sendToGoogle(deps, PURPOSE_PREFIX + id);
}

export const isInviteAnswer = (answer: GoogleAnswer) => answer.purpose.startsWith(PURPOSE_PREFIX);

/**
 * Finishes a connection started from an invite link. The link is used up by a
 * channel that connects; when the connection fails, the link works again.
 */
export async function finishInvite(deps: ConnectDeps, answer: GoogleAnswer): Promise<Response> {
  if (answer.code === null) {
    return guestPage(notice("warn", "Google gave no access: the sign-in was cancelled. Nothing changed. Open the invite link again to retry."), 400);
  }
  const key = inviteKey(answer.purpose.slice(PURPOSE_PREFIX.length));
  const invite = await deps.once.consume(key);
  if (invite === null) return unusable();
  try {
    const connection = await connectChannel(deps.google, answer.code);
    return guestPage(`${notice("ok", `The channel ${connection.channelTitle} is connected. You can close this page.`)}${WITHDRAW}`, 200, "Channel connected");
  } catch (error) {
    await deps.once.create(key, invite.value, invite.expiresAt);
    if (error instanceof GoogleError) return guestPage(`${notice("warn", error.message)}<p>Open the invite link again to retry.</p>`, 400);
    throw error;
  }
}
