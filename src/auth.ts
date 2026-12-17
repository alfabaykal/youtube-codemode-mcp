import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";

export const SCOPE = "youtube";
/** The single user this server serves. */
export const OWNER_USER_ID = "owner";
/** Shorter passwords are refused, so a weak secret can't be guessed through the consent page. */
export const MIN_PASSWORD_LENGTH = 24;

export const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

async function digest(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

/** Constant-time comparison: both sides are hashed to equal length first. */
export async function secretEquals(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; }
  input[type=password] { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; }
  button { font: inherit; padding: .5rem 1rem; margin-right: .5rem; }
  .warn { color: #a40; }
</style>
<h1>${escape(title)}</h1>
${body}
</html>`,
    { status, headers },
  );
}

function consentBody(details: ConsentDescription, handle: string): string {
  const origin = details.clientDomain
    ? `The app is published on <strong>${escape(details.clientDomain)}</strong>.`
    : "The app registered itself, so its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? `<p class="warn"><strong>Access goes to an app on this computer.</strong> Continue only if you have just started connecting from it yourself.</p>`
    : "";
  return `<p><strong>${escape(details.clientName)}</strong> asks for access to the YouTube channel's data:
channel and video details and analytics, revenue included. It cannot change the channel.</p>
<p>${origin} Access will be handed to <strong>${escape(details.redirectHost)}</strong>.</p>
${loopback}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <p><label>Owner password<br><input type="password" name="password" autocomplete="current-password" required></label></p>
  <p><button name="decision" value="approve">Allow</button><button name="decision" value="deny" formnovalidate>Deny</button></p>
</form>`;
}

export interface AuthorizeEnv {
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_PASSWORD: string;
}

/**
 * The OAuth authorize endpoint. The owner signs in with OWNER_PASSWORD on the
 * consent page. A wrong password declines the request, so every guess needs a
 * new authorization request.
 */
export async function handleAuthorize(request: Request, env: AuthorizeEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (!env.OWNER_PASSWORD || env.OWNER_PASSWORD.length < MIN_PASSWORD_LENGTH) {
    return page(
      "The server is not set up",
      `<p>Set the OWNER_PASSWORD secret, ${MIN_PASSWORD_LENGTH} characters or more.</p>`,
      500,
    );
  }
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return page("Connect to YouTube", consentBody(details, consent.handle), 200, consent.headers);
    }
    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      const approve =
        form.get("decision") === "approve" &&
        (await secretEquals(String(form.get("password") ?? ""), env.OWNER_PASSWORD));
      if (!approve) {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: OWNER_USER_ID,
        metadata: {},
        scope: approved.request.scope,
        props: { userId: OWNER_USER_ID },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message =
        error instanceof AuthorizationError ? error.description : "The app could not be verified.";
      return page("Connection failed", `<p>${escape(message)}</p><p>Start connecting again.</p>`, 400);
    }
    throw error;
  }
}
