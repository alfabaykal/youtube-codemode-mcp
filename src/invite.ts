import { sendToGoogle, type ConnectDeps, type GoogleAnswer } from "./connect";
import { connectChannel, GoogleError } from "./google";
import { escape, fromThisSite, page } from "./html";
import { PRIVACY_PATH } from "./pages";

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
const GOOGLE_PERMISSIONS_URL = "https://myaccount.google.com/connections";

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
const guestPage = (body: string, status = 200) => page(TITLE, body, status, noReferrer());
const notice = (message: string) => `<p><strong>${escape(message)}</strong></p>`;
const warn = (message: string) => `<p class="warn"><strong>${escape(message)}</strong></p>`;

const UNUSABLE = "This invite link was already used or has expired. Ask the person who sent it for a new one.";

function invitePage(): Response {
  return guestPage(`<p>The owner of this server invites you to connect your YouTube channel. Once it is connected, they can read the channel's details and analytics, revenue included, and change the channel through an AI assistant: edit videos and playlists, reply to and moderate comments.</p>
<p>Google warns that the app is not verified: click Advanced and continue to the app. Then tick every permission.</p>
<form method="post"><button>Sign in with Google and connect your channel</button></form>
<p>You can withdraw the server's access at any time in your Google account's <a href="${GOOGLE_PERMISSIONS_URL}">third-party connections</a>. <a href="${PRIVACY_PATH}">Privacy policy</a></p>`);
}

/** The response for an invite link, or null when `request` is not for one. */
export async function handleInvite(request: Request, deps: ConnectDeps, origin: string): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith(INVITE_PATH)) return null;
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  if (request.method === "POST" && !fromThisSite(request, origin)) {
    return guestPage("<p>The form came from another site.</p>", 403);
  }
  const id = await inviteId(pathname.slice(INVITE_PATH.length));
  if ((await deps.once.find(inviteKey(id))) === null) return guestPage(`<p>${escape(UNUSABLE)}</p>`, 410);
  return request.method === "GET" ? invitePage() : sendToGoogle(deps, PURPOSE_PREFIX + id);
}

export const isInviteAnswer = (answer: GoogleAnswer) => answer.purpose.startsWith(PURPOSE_PREFIX);

/**
 * Finishes a connection started from an invite link. The link is used up by a
 * channel that connects; when the connection fails, the link works again.
 */
export async function finishInvite(deps: ConnectDeps, answer: GoogleAnswer): Promise<Response> {
  if (answer.code === null) {
    return guestPage(warn("Google gave no access: the sign-in was cancelled. Nothing changed. Open the invite link again to retry."), 400);
  }
  const key = inviteKey(answer.purpose.slice(PURPOSE_PREFIX.length));
  const invite = await deps.once.consume(key);
  if (invite === null) return guestPage(warn(UNUSABLE), 410);
  try {
    const connection = await connectChannel(deps.google, answer.code);
    return guestPage(notice(`Done: the channel ${connection.channelTitle} is connected. You can close this page.`));
  } catch (error) {
    await deps.once.create(key, invite.value, invite.expiresAt);
    if (error instanceof GoogleError) return guestPage(`${warn(error.message)}<p>Open the invite link again to retry.</p>`, 400);
    throw error;
  }
}
