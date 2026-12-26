import { missingSettings, type Settings } from "../app.ts";
import { CONNECTION_IP_HEADER } from "./server.ts";

export interface NodeSettings {
  settings: Settings;
  origin: string;
  port: number;
  databasePath: string;
  clientIpHeader: string;
}

/** The public address as an origin, or null when it can't be one: Google and Claude accept HTTPS, or HTTP on this computer. */
function publicOrigin(value = ""): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  return (url.protocol === "https:" || local) && url.href === `${url.origin}/` ? url.origin : null;
}

/** Reads the environment variables, or throws an error that names every one that is missing or can't be used. */
export function readSettings(env: Record<string, string | undefined>): NodeSettings {
  const origin = publicOrigin(env.PUBLIC_URL);
  const port = Number(env.PORT || 8080);
  const problems = [
    ...missingSettings(env),
    origin === null && "PUBLIC_URL (the server's public address, such as https://mcp.example.com)",
    !(Number.isInteger(port) && port >= 0 && port <= 65535) && "PORT (a number)",
  ].filter((problem): problem is string => typeof problem === "string");
  if (origin === null || problems.length > 0) {
    throw new Error(`Set these environment variables: ${problems.join(", ")}.`);
  }
  return {
    settings: {
      OWNER_EMAIL: env.OWNER_EMAIL!,
      AUTH_SECRET: env.AUTH_SECRET!,
      GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID!,
      GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET!,
    },
    origin,
    port,
    databasePath: env.DATABASE_PATH || "youtube-codemode-mcp.db",
    clientIpHeader: env.CLIENT_IP_HEADER || CONNECTION_IP_HEADER,
  };
}
