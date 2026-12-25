import { requireMcpAuth } from "@better-auth/mcp";
import {
  createResourceServerChallenge,
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { APIError } from "better-auth/api";
import { AUTH_BASE_PATH, createAuth, isOwnerEmail, MCP_PATH, MIN_SECRET_LENGTH } from "./auth";
import { loadSpec } from "./discovery";
import type { AppEnv } from "./env";
import { apiRequest, listConnections, type GoogleDeps } from "./google";
import { escape, page } from "./html";
import { buildServer } from "./mcp";
import { fetchClientMetadataResource, outbound } from "./outbound";
import { handleInvite } from "./invite";
import { handlePage } from "./pages";
import { handleStatic } from "./static";
import { handleSetup } from "./setup";
import { handleSignIn } from "./signin";
import { cacheStore, channelStore, onceStore } from "./store";

type Env = AppEnv;

const now = () => Math.floor(Date.now() / 1000);

function missingSettings(env: Env): string[] {
  return [
    !env.OWNER_EMAIL?.includes("@") && "OWNER_EMAIL",
    (env.AUTH_SECRET ?? "").length < MIN_SECRET_LENGTH && `AUTH_SECRET (${MIN_SECRET_LENGTH} characters or more)`,
    !env.GOOGLE_CLIENT_ID && "GOOGLE_CLIENT_ID",
    !env.GOOGLE_CLIENT_SECRET && "GOOGLE_CLIENT_SECRET",
  ].filter((name): name is string => typeof name === "string");
}

/** The answer to a valid token whose user is no longer the owner: sign in again, as the owner. */
function notTheOwner(request: Request, resource: string): Response {
  const challenge = createResourceServerChallenge(
    new APIError("UNAUTHORIZED", {
      error: "invalid_token",
      error_description: "The token belongs to someone who is not this server's owner.",
    }),
    resource,
    { request },
  )!;
  const headers = new Headers(challenge.headers);
  headers.set("Content-Type", "application/json");
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: challenge.message }, id: null }),
    { status: challenge.statusCode, headers },
  );
}

/**
 * The server for one public origin. The origin is the identity every token is
 * bound to, and it is taken from the request, so the Worker needs no setting
 * that names its own address.
 */
function appFor(origin: string, env: Env) {
  const auth = createAuth({
    origin,
    database: env.DB,
    secret: env.AUTH_SECRET,
    ownerEmail: env.OWNER_EMAIL,
    googleClientId: env.GOOGLE_CLIENT_ID,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET,
    fetchClientMetadataResource,
    ipAddressHeaders: ["cf-connecting-ip"],
  });
  const ready = auth.$context.then((context) => {
    const google: GoogleDeps = {
      channels: channelStore(context.adapter),
      fetch: outbound,
      wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      now,
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      sealingSecret: env.AUTH_SECRET,
      publicUrl: origin,
    };
    return {
      google,
      cache: cacheStore(context.adapter),
      once: onceStore(context.internalAdapter, now),
      findUser: (id: string) => context.internalAdapter.findUserById(id),
    };
  });
  const resource = `${origin}${MCP_PATH}`;
  const mcpServer = createMcpHandler(async () => {
    const { google, cache } = await ready;
    return buildServer({
      loadSpec: () => loadSpec({ cache, fetch: outbound, now }),
      connections: () => listConnections(google),
      request: (connections, request) => apiRequest(google, connections, request),
    });
  });
  const mcpEndpoint = requireMcpAuth(
    auth,
    async (request, claims) => {
      // Tokens go to the owner only; this stops the ones issued before OWNER_EMAIL changed.
      const user = typeof claims.sub === "string" ? await (await ready).findUser(claims.sub) : null;
      if (!user || !isOwnerEmail(user.email, env.OWNER_EMAIL)) return notTheOwner(request, resource);
      return mcpServer.fetch(request);
    },
    { resource },
  );
  const isOwner = async (request: Request) => {
    const session = await auth.api.getSession({ headers: request.headers });
    return session !== null && isOwnerEmail(session.user.email, env.OWNER_EMAIL);
  };
  const authServerMetadata = oauthProviderAuthServerMetadata(auth);
  const openIdMetadata = oauthProviderOpenIdConfigMetadata(auth);

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === MCP_PATH) return mcpEndpoint(request);
    if (pathname.startsWith("/.well-known/oauth-authorization-server")) return authServerMetadata(request);
    if (
      pathname.startsWith("/.well-known/openid-configuration") ||
      pathname === `${AUTH_BASE_PATH}/.well-known/openid-configuration`
    ) {
      return openIdMetadata(request);
    }
    if (pathname.startsWith(`${AUTH_BASE_PATH}/`) || pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return auth.handler(request);
    }
    const { google, once } = await ready;
    return (
      (await handleSignIn(request, { auth, origin })) ??
      (await handleSetup(request, { google, once, isOwner, origin })) ??
      (await handleInvite(request, { google, once }, origin)) ??
      page("Page not found", `<p>There is no page at this address. <a href="/">Go to the home page</a>.</p>`, 404)
    );
  };
}

const apps = new Map<string, ReturnType<typeof appFor>>();

export default {
  async fetch(request, env) {
    const publicPage = handleStatic(request) ?? handlePage(request);
    if (publicPage) return publicPage;
    const missing = missingSettings(env);
    if (missing.length > 0) {
      const list = missing.map((name) => `<li><code>${escape(name)}</code></li>`).join("");
      return page(
        "The server is not set up",
        `<p>Set these secrets with <code>npx wrangler secret put</code>, then open this page again:</p><ul>${list}</ul>`,
        500,
      );
    }
    const { origin } = new URL(request.url);
    let app = apps.get(origin);
    if (!app) apps.set(origin, (app = appFor(origin, env)));
    return app(request);
  },
} satisfies ExportedHandler<Env>;
