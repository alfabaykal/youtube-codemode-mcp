import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { isAPIError } from "better-auth/api";
import { CONSENT_PATH, ERROR_PATH, SIGN_IN_PATH, type Auth } from "./auth.ts";
import { ACCESS, escape, formOf, fromThisSite, notAForm, notice, page, redirect, refused } from "./html.ts";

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

// The standard colour "G" of the Sign in with Google branding guidelines.
const GOOGLE_G = `<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;

/** The button that starts a Google sign-in; with a signed query, the sign-in continues that authorization. */
export const signInForm = (oauthQuery = "") =>
  `<form method="post" action="${SIGN_IN_PATH}">${oauthQuery ? hidden("oauth_query", oauthQuery) : ""}<p class="actions"><button class="google">${GOOGLE_G}Sign in with Google</button></p></form>`;

function failure(error: unknown): Response {
  if (!isAPIError(error)) throw error;
  const body = (error.body ?? {}) as { message?: string; error_description?: string };
  const message = body.error_description ?? body.message ?? "The request was refused.";
  return page("Sign-in failed", `${notice("warn", message)}<p>Start connecting again from the app.</p>`, error.statusCode);
}

function signInPage(request: Request): Response {
  const query = signedQuery(request);
  const why = query
    ? "An app asks to connect to this server. Sign in as the server's owner to continue."
    : "Sign in as the server's owner to manage the channels.";
  return page("Sign in", `<p class="lead">${why}</p>${signInForm(query)}`);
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
    return page("Sign-in failed", `${notice("warn", "This link expired or was changed.")}<p>Start connecting again from the app.</p>`, 400);
  }
  const params = new URLSearchParams(query);
  const clientId = params.get("client_id") ?? "";
  let redirectHost: string;
  try {
    redirectHost = new URL(params.get("redirect_uri") ?? "").hostname;
  } catch {
    return page("Sign-in failed", `${notice("warn", "The app sent no valid address to return to.")}<p>Start connecting again from the app.</p>`, 400);
  }
  try {
    const client = await deps.auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });
    const name = (client as { client_name?: string }).client_name;
    const published = URL.canParse(clientId)
      ? `Published on <strong>${escape(new URL(clientId).hostname)}</strong>`
      : "Registered itself, so its name is not verified";
    const loopback = isLoopback(redirectHost)
      ? notice("warn", "Access goes to an app on this computer. Continue only if you have just started connecting from it yourself.")
      : "";
    return page(
      `Allow ${name || "this app"} to use your YouTube channels?`,
      `<p class="lead">It gets access to every channel connected to this server.</p>
${ACCESS}
<dl class="facts">
<dt>App</dt><dd>${name ? escape(name) : "No name given"}. ${published}.</dd>
<dt>Access goes to</dt><dd><strong>${escape(redirectHost)}</strong></dd>
</dl>
${loopback}
<form method="post" action="${CONSENT_PATH}">${hidden("oauth_query", query)}
<p class="actions"><button class="button primary" name="accept" value="yes">Allow</button><button class="button secondary" name="accept" value="no">Deny</button></p>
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
  return page("Sign-in failed", `${notice("warn", description)}<p>Sign in again, or start connecting again from the app.</p>${signInForm()}`, 400);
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
    if (!fromThisSite(request, deps.origin)) return refused();
    return pathname === SIGN_IN_PATH ? startSignIn(request, deps) : answerConsent(request, deps);
  }
  return new Response("Method not allowed", { status: 405 });
}
