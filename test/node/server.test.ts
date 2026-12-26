import { once } from "node:events";
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONNECTION_IP_HEADER, createHttpServer } from "../../src/node/server.ts";
import { listen } from "./http.ts";

const ORIGIN = "https://mcp.example.com";

afterEach(() => {
  vi.restoreAllMocks();
});

async function send(port: number, options: RequestOptions = {}, body?: string): Promise<IncomingMessage> {
  const request = httpRequest({ host: "127.0.0.1", port, ...options });
  request.end(body);
  const [response] = (await once(request, "response")) as [IncomingMessage];
  return response;
}

const text = async (response: IncomingMessage) => (await response.setEncoding("utf8").toArray()).join("");

describe("the HTTP server", () => {
  it("gives the handler the public address, whatever Host the request names", async () => {
    const port = await listen(
      createHttpServer(ORIGIN, async (request) => Response.json({ url: request.url, body: await request.text() }, { status: 201 })),
    );
    const response = await send(
      port,
      { method: "POST", path: "/mcp?a=1", headers: { host: "attacker.example", "x-forwarded-host": "attacker.example", "content-type": "text/plain" } },
      "hello",
    );
    expect(response.statusCode).toBe(201);
    expect(JSON.parse(await text(response))).toEqual({ url: `${ORIGIN}/mcp?a=1`, body: "hello" });
  });

  it("names the address the connection came from, not the one the client claims", async () => {
    const port = await listen(
      createHttpServer(ORIGIN, async (request) => new Response(request.headers.get(CONNECTION_IP_HEADER))),
    );
    const response = await send(port, { headers: { [CONNECTION_IP_HEADER]: "203.0.113.9" } });
    expect(await text(response)).toBe("127.0.0.1");
  });

  it("refuses a request target that would change the address", async () => {
    const handler = vi.fn(async () => new Response("reached"));
    const port = await listen(createHttpServer(ORIGIN, handler));
    for (const target of ["http://attacker.example/", "@attacker.example/", "*"]) {
      const socket = connect(port, "127.0.0.1");
      socket.write(`OPTIONS ${target} HTTP/1.1\r\nHost: mcp.example.com\r\nConnection: close\r\n\r\n`);
      expect((await socket.setEncoding("utf8").toArray()).join(""), target).toMatch(/^HTTP\/1\.1 400 /);
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a body over 4 MB, declared or not", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const read = vi.fn();
    const port = await listen(
      createHttpServer(ORIGIN, async (request) => {
        read((await request.text()).length);
        return new Response();
      }),
    );
    const headers = { "content-type": "text/plain" };
    const declared = await send(port, { method: "POST", headers: { ...headers, "content-length": 5 * 1024 * 1024 } });
    expect(declared.statusCode).toBe(413);

    const request = httpRequest({ host: "127.0.0.1", port, method: "POST", headers });
    const refused = Promise.race([once(request, "response"), once(request, "error")]);
    request.end(Buffer.alloc(5 * 1024 * 1024));
    await refused;
    expect(read).not.toHaveBeenCalled();
  });

  it("passes on the parts of an answer as they come", async () => {
    let finish!: () => void;
    const port = await listen(
      createHttpServer(ORIGIN, async () => {
        const parts = new TransformStream<Uint8Array, Uint8Array>();
        const writer = parts.writable.getWriter();
        void writer.write(new TextEncoder().encode("first"));
        finish = () => void writer.close();
        return new Response(parts.readable, { headers: { "content-type": "text/event-stream" } });
      }),
    );
    const response = await send(port);
    // Arrives while the answer is still open.
    const [first] = (await once(response, "data")) as [Buffer];
    expect(first.toString()).toBe("first");
    finish();
    await once(response, "end");
  });

  it("sets every cookie of an answer", async () => {
    const port = await listen(
      createHttpServer(ORIGIN, async () => {
        const headers = new Headers();
        headers.append("set-cookie", "a=1; Expires=Wed, 01 Jan 2070 00:00:00 GMT; Path=/");
        headers.append("set-cookie", "b=2; HttpOnly");
        return new Response(null, { headers });
      }),
    );
    expect((await send(port)).headers["set-cookie"]).toEqual([
      "a=1; Expires=Wed, 01 Jan 2070 00:00:00 GMT; Path=/",
      "b=2; HttpOnly",
    ]);
  });

  it("answers 500 when the handler fails, and goes on serving", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = vi.fn(async () => new Response("well"));
    handler.mockRejectedValueOnce(new Error("a secret detail"));
    const port = await listen(createHttpServer(ORIGIN, handler));
    const failed = await send(port);
    expect(failed.statusCode).toBe(500);
    expect(await text(failed)).toBe("");
    expect(log).toHaveBeenCalledOnce();
    expect(await text(await send(port))).toBe("well");
  });
});
