import { createServer, type Server } from "node:http";
import { getRequest, setResponse } from "better-call/node";

/** The header the server itself fills with the address a connection came from. */
export const CONNECTION_IP_HEADER = "x-connection-ip";

/** The most the MCP endpoint accepts too (the MCP SDK's own default). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Serves `handler` over HTTP. Its requests carry the public `origin` in their
 * URL, whatever address and Host header they came by: the server usually
 * stands behind a proxy that adds HTTPS.
 */
export function createHttpServer(origin: string, handler: (request: Request) => Promise<Response>): Server {
  return createServer(async (incoming, outgoing) => {
    const refuse = (status: number) => outgoing.writeHead(status, { connection: "close" }).end();
    // A target such as "@evil.example" or "*" would change the origin when joined to it.
    if (!incoming.url?.startsWith("/")) return refuse(400);
    if (Number(incoming.headers["content-length"]) > MAX_BODY_BYTES) return refuse(413);
    // Replaces what the client may have sent under this name.
    incoming.headers[CONNECTION_IP_HEADER] = incoming.socket.remoteAddress ?? "";
    try {
      const request = getRequest({ request: incoming, base: origin, bodySizeLimit: MAX_BODY_BYTES });
      await setResponse(outgoing, await handler(request));
    } catch (error) {
      console.error(error);
      if (outgoing.headersSent) outgoing.destroy();
      else refuse(500);
    }
  });
}
