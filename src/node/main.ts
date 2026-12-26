import { createApp } from "../app.ts";
import { openDatabase } from "./database.ts";
import { guardOutgoingRequests } from "./network.ts";
import { createHttpServer } from "./server.ts";
import { readSettings, type NodeSettings } from "./settings.ts";

/** The entry point on Node, in Docker or without it. */

let config: NodeSettings;
try {
  config = readSettings(process.env);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

guardOutgoingRequests();
const { origin, settings, clientIpHeader } = config;
const database = openDatabase(config.databasePath);
const server = createHttpServer(origin, createApp({ origin, settings, database, clientIpHeader }));
server.listen(config.port, () => console.log(`${origin} is served on port ${config.port}`));

// Docker stops a container with SIGTERM. Requests under way finish first, such as an upload.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => server.close(() => database.close()));
}
