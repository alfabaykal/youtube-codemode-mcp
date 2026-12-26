import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { loadSpec } from "../src/discovery.ts";
import { apiRequest, connectChannel, listConnections } from "../src/google.ts";
import { buildServer, type ToolDeps } from "../src/mcp.ts";
import { FakeGoogle, googleDeps, ManualClock, memoryCache, memoryChannels, ownerAccount, SECOND_CHANNEL } from "./fakes.ts";

/** The MCP server in memory with a client connected to it, and a fake Google behind it. */
export async function setup() {
  const google = new FakeGoogle();
  const clock = new ManualClock(1_800_000_000);
  const discovery = { cache: memoryCache(), fetch: google.fetch, now: clock.now };
  const googleAccess = googleDeps(memoryChannels(), google, clock);
  const deps: ToolDeps = {
    loadSpec: () => loadSpec(discovery),
    connections: () => listConnections(googleAccess),
    request: (connections, request) => apiRequest(googleAccess, connections, request),
  };
  const account = ownerAccount();
  const secondAccount = ownerAccount({ channels: [SECOND_CHANNEL] });
  /** The owner signs in at /setup. */
  const connect = () => connectChannel(googleAccess, google.signIn(account));
  /** Another channel's owner signs in at /setup later. */
  const connectSecond = () => {
    clock.advance(60);
    return connectChannel(googleAccess, google.signIn(secondAccount));
  };
  const handler = createMcpHandler(() => buildServer(deps));
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      fetch: (url, init) => {
        // A Request built in code has no Host header; Cloudflare's edge always sets one.
        const request = new Request(url, init);
        request.headers.set("Host", "localhost");
        return handler.fetch(request);
      },
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    return { isError: result.isError === true, text, json: () => JSON.parse(text) };
  };
  const execute = (code: string) => call("execute", { code });
  return { google, clock, client, call, execute, connect, connectSecond, account, secondAccount };
}
