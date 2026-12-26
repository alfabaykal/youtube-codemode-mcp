import { requireMcpAuth } from "@better-auth/mcp";
import {
  createResourceServerChallenge,
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { AUTH_BASE_PATH, createAuth, isOwnerEmail, MCP_PATH, MIN_SECRET_LENGTH } from "./auth.ts";
import { loadSpec } from "./discovery.ts";
import { apiRequest, listConnections, type GoogleDeps } from "./google.ts";
import { page } from "./html.ts";
import { handleInvite } from "./invite.ts";
import { buildServer } from "./mcp.ts";
import { fetchClientMetadataResource, outbound } from "./outbound.ts";
import { handlePage } from "./pages.ts";
import { handleSetup } from "./setup.ts";
import { handleSignIn } from "./signin.ts";
import { handleStatic } from "./static.ts";
import { cacheStore, channelStore, onceStore } from "./store.ts";

/**
 * The server itself, the same on every runtime. What differs between them is
 * in the entry points (src/index.ts for Cloudflare Workers, src/node/main.ts
 * for Node) and behind the "#platform" import (see package.json).
 */

/** The settings the person who runs the server gives it, by the same names on every runtime. */
export interface Settings {
  /** The Google account that may sign in and connect channels. */
  OWNER_EMAIL: string;
  /** Signs sessions and tokens and seals the stored Google tokens. */
  AUTH_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
}

export interface AppOptions {
  /**
   * Public origin of the server, without a trailing slash: the identity every
   * token is bound to. Requests have to carry it in their URL.
   */
  origin: string;
  settings: Settings;
  database: BetterAuthOptions["database"];
  /** The request header that holds the client's IP address, which no client can set itself. */
  clientIpHeader: string;
}

const now = () => Math.floor(Date.now() / 1000);

/** The names of the settings that are missing or can't be used. */
export function missingSettings(env: Partial<Settings>): string[] {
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

/** The pages that need no settings: the home page, the privacy policy, their font and icon. */
export const publicPage = (request: Request): Response | null => handleStatic(request) ?? handlePage(request);

export function createApp({ origin, settings, database, clientIpHeader }: AppOptions) {
  const auth = createAuth({
    origin,
    database,
    secret: settings.AUTH_SECRET,
    ownerEmail: settings.OWNER_EMAIL,
    googleClientId: settings.GOOGLE_CLIENT_ID,
    googleClientSecret: settings.GOOGLE_CLIENT_SECRET,
    fetchClientMetadataResource,
    ipAddressHeaders: [clientIpHeader],
  });
  const ready = auth.$context.then((context) => {
    const google: GoogleDeps = {
      channels: channelStore(context.adapter),
      fetch: outbound,
      wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      now,
      clientId: settings.GOOGLE_CLIENT_ID,
      clientSecret: settings.GOOGLE_CLIENT_SECRET,
      sealingSecret: settings.AUTH_SECRET,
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
      if (!user || !isOwnerEmail(user.email, settings.OWNER_EMAIL)) return notTheOwner(request, resource);
      return mcpServer.fetch(request);
    },
    { resource },
  );
  const isOwner = async (request: Request) => {
    const session = await auth.api.getSession({ headers: request.headers });
    return session !== null && isOwnerEmail(session.user.email, settings.OWNER_EMAIL);
  };
  const authServerMetadata = oauthProviderAuthServerMetadata(auth);
  const openIdMetadata = oauthProviderOpenIdConfigMetadata(auth);

  return async (request: Request): Promise<Response> => {
    const open = publicPage(request);
    if (open) return open;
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
