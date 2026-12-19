import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface AppEnv {
  OAUTH_KV: KVNamespace;
  DATA_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_PASSWORD: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** Optional. When set, e.g. "@mychannel" or "@one, @two", only these channels' owners can connect. */
  CHANNEL_HANDLE?: string;
}

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {}
  }
}
