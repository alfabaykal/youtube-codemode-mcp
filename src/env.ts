export interface AppEnv {
  /** Sign-in records, MCP clients, connected channels and the API description cache. */
  DB: D1Database;
  /** The Google account that may sign in and connect channels. */
  OWNER_EMAIL: string;
  /** Signs sessions and tokens and seals the stored Google tokens. */
  AUTH_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
}

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {}
  }
}
