import { insufficientScope, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAuthorize, SCOPE } from "./auth";
import { loadSpec } from "./discovery";
import type { AppEnv } from "./env";
import { apiRequest, listConnections, type GoogleDeps } from "./google";
import { buildServer } from "./mcp";
import { handlePage } from "./pages";
import { handleSetup, SETUP_PATH } from "./setup";

type Env = AppEnv;

const now = () => Math.floor(Date.now() / 1000);
// Called as a method of the global scope, which is what the runtime's fetch expects.
const outbound: typeof fetch = (input, init) => fetch(input, init);

function googleDeps(env: Env, origin: string): GoogleDeps {
  return {
    kv: env.DATA_KV,
    fetch: outbound,
    now,
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    publicUrl: origin,
  };
}

/**
 * The OAuth server and the MCP endpoint for one public origin. The origin is
 * the identity every token is bound to, and it is taken from the request, so
 * the Worker needs no setting that names its own address.
 */
function appFor(origin: string) {
  const mcpHandler = (env: Env) =>
    createMcpHandler(
      () =>
        buildServer({
          loadSpec: () => loadSpec({ kv: env.DATA_KV, fetch: outbound, now }),
          connections: () => listConnections(googleDeps(env, origin)),
          request: (connections, request) => apiRequest(googleDeps(env, origin), connections, request),
        }),
      { route: "/mcp" },
    );
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch(request, env, ctx) {
        // OAuthProvider sets ctx.auth (the verified token) beside ctx.props.
        const { auth } = ctx as ExecutionContext & { auth: Parameters<typeof insufficientScope>[0] };
        if (!auth.scope.includes(SCOPE)) return insufficientScope(auth, [SCOPE]);
        return mcpHandler(env)(request, env, ctx);
      },
    },
    defaultHandler: {
      fetch(request, env) {
        const publicPage = handlePage(request);
        if (publicPage) return publicPage;
        const { pathname } = new URL(request.url);
        if (pathname === "/authorize") return handleAuthorize(request, env);
        if (pathname === SETUP_PATH || pathname.startsWith(`${SETUP_PATH}/`)) {
          return handleSetup(request, {
            google: googleDeps(env, origin),
            ownerPassword: env.OWNER_PASSWORD,
            channelHandles: (env.CHANNEL_HANDLE ?? "").split(/[\s,]+/).filter(Boolean),
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    // Dynamic Client Registration for clients that don't use Client ID Metadata Documents.
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
  });
}

const apps = new Map<string, ReturnType<typeof appFor>>();

export default {
  fetch(request, env, ctx) {
    const { origin } = new URL(request.url);
    let app = apps.get(origin);
    if (!app) apps.set(origin, (app = appFor(origin)));
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
