import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins";
import { storage } from "./store.ts";

/**
 * Sign-in and authorization. The owner signs in with Google, on the setup page
 * and when an MCP client such as Claude connects; nobody else gets in. Better
 * Auth is the OAuth 2.1 authorization server the MCP clients use, and keeps
 * its records in the same SQL database as the server's own tables.
 */

export const AUTH_BASE_PATH = "/api/auth";
export const MCP_PATH = "/mcp";
export const SIGN_IN_PATH = "/sign-in";
export const CONSENT_PATH = "/consent";
export const ERROR_PATH = "/error";

/** Shorter secrets are refused: the secret signs sessions and seals the stored Google tokens. */
export const MIN_SECRET_LENGTH = 32;

export interface AuthSettings {
  /** Public origin of the server, without a trailing slash. */
  origin: string;
  database: BetterAuthOptions["database"];
  secret: string;
  /** The Google account that may sign in. */
  ownerEmail: string;
  googleClientId: string;
  googleClientSecret: string;
  /** Fetches Client ID Metadata Documents; it must refuse redirects and private addresses. */
  fetchClientMetadataResource: ClientMetadataResourceFetch;
  /** Request headers that hold the client's IP address, for rate limiting. */
  ipAddressHeaders: string[];
}

export const isOwnerEmail = (email: unknown, ownerEmail: string) =>
  typeof email === "string" && ownerEmail.trim() !== "" && email.trim().toLowerCase() === ownerEmail.trim().toLowerCase();

export function createAuth(settings: AuthSettings) {
  const { origin } = settings;
  return betterAuth({
    appName: "youtube-codemode-mcp",
    baseURL: origin,
    basePath: AUTH_BASE_PATH,
    secret: settings.secret,
    database: settings.database,
    telemetry: { enabled: false },
    socialProviders: {
      google: {
        clientId: settings.googleClientId,
        clientSecret: settings.googleClientSecret,
        prompt: "select_account",
      },
    },
    user: {
      // Runs for a new user and for every Google sign-in, with the email Google just confirmed.
      validateUserInfo: ({ user }) => {
        if (user.emailVerified === true && isOwnerEmail(user.email, settings.ownerEmail)) return;
        return {
          error: "not_the_owner",
          errorDescription:
            "Only the owner of this server can sign in. Sign in with the Google account its owner set up.",
        };
      },
    },
    account: {
      accountLinking: { enabled: false },
      // The owner's own Google sign-in tokens are stored too; keep them unreadable in the database.
      encryptOAuthTokens: true,
    },
    // The JWT plugin serves its keys at /jwks; the OAuth server issues the tokens.
    disabledPaths: ["/token"],
    onAPIError: { errorURL: `${origin}${ERROR_PATH}` },
    rateLimit: { enabled: true, storage: "database" },
    advanced: { ipAddress: { ipAddressHeaders: settings.ipAddressHeaders } },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: `${origin}${MCP_PATH}`,
        loginPage: SIGN_IN_PATH,
        consentPage: CONSENT_PATH,
        scopes: ["openid", "offline_access"],
        grantTypes: ["authorization_code", "refresh_token"],
        // Dynamic Client Registration, for clients that don't publish a Client ID Metadata Document.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
      }),
      cimd({
        fetchClientMetadataResource: settings.fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
      storage(),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
