import { authorizationUrl, type GoogleDeps } from "./google.ts";
import type { OnceStore } from "./store.ts";

/**
 * The trip to Google and back that connects a channel, for the owner's setup
 * page and for invite links alike. Google sends everyone back to one address,
 * the one registered for the app, so the state records what the trip is for.
 * A state works once, for ten minutes, and only in the browser that started
 * the trip: a cookie holds it there.
 */

export const CALLBACK_PATH = "/setup/callback";

const STATE_COOKIE = "__Host-setup-state";
const STATE_TTL_SECONDS = 600;
const stateKey = (state: string) => `setup-state:${state}`;

export interface ConnectDeps {
  google: GoogleDeps;
  once: OnceStore;
}

/** What Google sent back: the purpose the trip was started for, and the code, which is null when the user cancelled. */
export interface GoogleAnswer {
  purpose: string;
  code: string | null;
}

/** Sends the browser to Google to connect a channel for `purpose`. */
export async function sendToGoogle(deps: ConnectDeps, purpose: string): Promise<Response> {
  const state = crypto.randomUUID() + crypto.randomUUID();
  await deps.once.create(stateKey(state), purpose, new Date((deps.google.now() + STATE_TTL_SECONDS) * 1000));
  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizationUrl(deps.google, state),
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

/** Google's answer on the callback, or null when this browser did not start the trip or it expired. */
export async function answerFromGoogle(request: Request, deps: ConnectDeps): Promise<GoogleAnswer | null> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state") ?? "";
  if (state === "" || cookie(request, STATE_COOKIE) !== state) return null;
  const record = await deps.once.consume(stateKey(state));
  return record && { purpose: record.value, code: params.get("code") };
}
