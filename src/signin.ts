import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { isAPIError } from "better-auth/api";
import { CONSENT_PATH, ERROR_PATH, SIGN_IN_PATH, type Auth } from "./auth";
import { escape, formOf, fromThisSite, notAForm, page, redirect } from "./html";

/**
 * The pages of a sign-in: "Sign in with Google", the owner's consent when an
 * MCP client asks for access, and the error page. Better Auth sends the
 * browser to the first two with a signed copy of the client's authorization
 * request in the query, and they hand it back with the owner's answer.
 */

export const AFTER_SIGN_IN_PATH = "/setup";

export interface SignInDeps {
  auth: Auth;
  /** Public origin of the server, without a trailing slash. */
  origin: string;
}

const signedQuery = (request: Request) => new URL(request.url).search.slice(1);

const hidden = (name: string, value: string) =>
  `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`;

/** The button that starts a Google sign-in; with a signed query, the sign-in continues that authorization. */
export const signInForm = (oauthQuery = "") =>
  `<form method="post" action="${SIGN_IN_PATH}">${oauthQuery ? hidden("oauth_query", oauthQuery) : ""}<p><button>Sign in with Google</button></p></form>`;

function failure(error: unknown): Response {
  if (!isAPIError(error)) throw error;
  const body = (error.body ?? {}) as { message?: string; error_description?: string };
  const message = body.error_description ?? body.message ?? "The request was refused.";
  return page("Sign-in failed", `<p>${escape(message)}</p><p>Start connecting again from the app.</p>`, error.statusCode);
}

function signInPage(request: Request): Response {
  const query = signedQuery(request);
  const why = query
    ? "<p>An app asks to connect to this server. Sign in as the server's owner to continue.</p>"
    : "<p>Sign in as the server's owner.</p>";
  return page("Sign in", `${why}${signInForm(query)}`);
}

async function startSignIn(request: Request, deps: SignInDeps): Promise<Response> {
  const form = await formOf(request);
  if (!form) return notAForm();
  const oauthQuery = String(form.get("oauth_query") ?? "");
  try {
    const { headers, response } = await deps.auth.api.signInSocial({
      body: {
        provider: "google",
        callbackURL: AFTER_SIGN_IN_PATH,
        // Better Auth reads it before the call: the sign-in then returns to this authorization.
        ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
      } as { provider: "google"; callbackURL: string },
      headers: request.headers,
      returnHeaders: true,
    });
    if (!response.url) throw new Error("Better Auth returned no Google sign-in URL.");
    return redirect(response.url, headers);
  } catch (error) {
    return failure(error);
  }
}

const isLoopback = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);

async function consentPage(request: Request, deps: SignInDeps): Promise<Response> {
  const query = signedQuery(request);
  const { secret } = await deps.auth.$context;
  if (!(await verifyOAuthQueryParams(query, secret))) {
    return page("Sign-in failed", "<p>This link expired or was changed. Start connecting again from the app.</p>", 400);
  }
  const params = new URLSearchParams(query);
  const clientId = params.get("client_id") ?? "";
  let redirectHost: string;
  try {
    redirectHost = new URL(params.get("redirect_uri") ?? "").hostname;
  } catch {
    return page("Sign-in failed", "<p>The app sent no valid address to return to.</p>", 400);
  }
  try {
    const client = await deps.auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });
    const name = (client as { client_name?: string }).client_name || "An unnamed app";
    const published = URL.canParse(clientId)
      ? `The app is published on <strong>${escape(new URL(clientId).hostname)}</strong>.`
      : "The app registered itself, so its name is not verified.";
    const loopback = isLoopback(redirectHost)
      ? `<p class="warn"><strong>Access goes to an app on this computer.</strong> Continue only if you have just started connecting from it yourself.</p>`
      : "";
    return page(
      "Connect to YouTube",
      `<p><strong>${escape(name)}</strong> asks for access to the YouTube channels connected to this server:
to read channel and video details and analytics, revenue included, and to change the channels: edit videos and playlists, reply to and moderate comments.</p>
<p>${published} Access will be handed to <strong>${escape(redirectHost)}</strong>.</p>
${loopback}
<form method="post" action="${CONSENT_PATH}">${hidden("oauth_query", query)}
  <p><button name="accept" value="yes">Allow</button><button name="accept" value="no">Deny</button></p>
</form>`,
    );
  } catch (error) {
    return failure(error);
  }
}

async function answerConsent(request: Request, deps: SignInDeps): Promise<Response> {
  const form = await formOf(request);
  if (!form) return notAForm();
  try {
    const { url } = await deps.auth.api.oauth2Consent({
      body: { accept: form.get("accept") === "yes", oauth_query: String(form.get("oauth_query") ?? "") },
      headers: request.headers,
    });
    return redirect(url);
  } catch (error) {
    return failure(error);
  }
}

function errorPage(request: Request): Response {
  const params = new URL(request.url).searchParams;
  const description = params.get("error_description") ?? `Error: ${params.get("error") ?? "unknown"}.`;
  return page("Sign-in failed", `<p>${escape(description)}</p>${signInForm()}`, 400);
}

/** The response for a sign-in page, or null when `request` is not for one. */
export async function handleSignIn(request: Request, deps: SignInDeps): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (![SIGN_IN_PATH, CONSENT_PATH, ERROR_PATH].includes(pathname)) return null;
  if (request.method === "GET") {
    if (pathname === SIGN_IN_PATH) return signInPage(request);
    if (pathname === CONSENT_PATH) return consentPage(request, deps);
    return errorPage(request);
  }
  if (request.method === "POST" && pathname !== ERROR_PATH) {
    if (!fromThisSite(request, deps.origin)) return page("Refused", "<p>The form came from another site.</p>", 403);
    return pathname === SIGN_IN_PATH ? startSignIn(request, deps) : answerConsent(request, deps);
  }
  return new Response("Method not allowed", { status: 405 });
}
