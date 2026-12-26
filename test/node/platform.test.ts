import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { sizedBody } from "../../src/node/platform.ts";
import { listen } from "./http.ts";

describe("sizedBody", () => {
  const stream = (...parts: string[]) => ReadableStream.from(parts.map((part) => new TextEncoder().encode(part)));

  /** Sends the body to a server and returns what the server got. */
  async function put(body: ReadableStream<Uint8Array>, size: number) {
    const got: { length?: string; encoding?: string; text?: string } = {};
    const port = await listen(
      createServer(async (request, response) => {
        got.length = request.headers["content-length"];
        got.encoding = request.headers["transfer-encoding"];
        got.text = (await request.setEncoding("utf8").toArray().catch(() => ["broken off"])).join("");
        response.end();
      }),
    );
    const response = await fetch(`http://127.0.0.1:${port}/`, { method: "PUT", ...sizedBody(body, size) });
    await response.body?.cancel();
    return got;
  }

  it("sends a stream with its length", async () => {
    expect(await put(stream("one", "two"), 6)).toEqual({ length: "6", encoding: undefined, text: "onetwo" });
  });

  it("fails when the stream is shorter or longer than promised", async () => {
    await expect(put(stream("one"), 6)).rejects.toThrow();
    await expect(put(stream("one", "two"), 4)).rejects.toThrow();
  });
});
