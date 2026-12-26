import type dns from "node:dns";
import type { LookupAddress } from "node:dns";
import { createServer } from "node:http";
import { connect as openSocket } from "node:net";
import { Agent, fetch } from "undici";
import { describe, expect, it } from "vitest";
import { publicConnector, publicLookup } from "../../src/node/network.ts";
import { listen } from "./http.ts";

/** A name server that knows one answer for every name. */
const resolver = (...addresses: string[]) =>
  ((_name: string, _options: unknown, callback: (error: null, found: LookupAddress[]) => void) =>
    callback(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })))) as typeof dns.lookup;

const lookup = (all: boolean, ...addresses: string[]) =>
  new Promise((resolve, reject) => {
    publicLookup(resolver(...addresses))("files.example", { all }, (error, found) => (error ? reject(error) : resolve(found)));
  });

describe("host names", () => {
  it("resolve to their public addresses", async () => {
    await expect(lookup(false, "93.184.215.14", "2606:2800:21f:cb07::1")).resolves.toBe("93.184.215.14");
    await expect(lookup(true, "93.184.215.14")).resolves.toEqual([{ address: "93.184.215.14", family: 4 }]);
  });

  it.each([
    ["this computer", ["127.0.0.1"]],
    ["this computer over IPv6", ["::1"]],
    ["a home network", ["192.168.1.1"]],
    ["a container network", ["172.17.0.2"]],
    ["a cloud's metadata service", ["169.254.169.254"]],
    ["a private address written as IPv6", ["::ffff:10.0.0.1"]],
    ["a public and a private address", ["93.184.215.14", "10.0.0.1"]],
    ["nothing", []],
  ])("are refused when they lead to %s", async (_where, addresses) => {
    await expect(lookup(true, ...addresses)).rejects.toThrow("files.example is not a public address");
    await expect(lookup(false, ...addresses)).rejects.toThrow("files.example is not a public address");
  });
});

describe("requests", () => {
  /** A server on this computer that counts what reaches it. */
  async function local(answer: (path: string) => { status: number; location?: string }) {
    const reached: string[] = [];
    const port = await listen(
      createServer((request, response) => {
        reached.push(request.url!);
        const { status, location } = answer(request.url!);
        response.writeHead(status, location ? { location } : {}).end("secret");
      }),
    );
    return { reached, port };
  }
  const failure = (error: unknown) => String((error as Error).cause);

  it("never reach this computer, however its address is written", async () => {
    const { reached, port } = await local(() => ({ status: 200 }));
    const dispatcher = new Agent({ connect: publicConnector() });
    for (const host of ["127.0.0.1", "[::1]", "[::ffff:127.0.0.1]", "2130706433", "0.0.0.0", "localhost"]) {
      const error = await fetch(`http://${host}:${port}/`, { dispatcher }).catch(failure);
      expect(error, host).toContain("is not a public address");
    }
    expect(reached).toEqual([]);
  });

  it("do not follow a redirect from a public host to this computer", async () => {
    const { reached, port } = await local(() => ({ status: 302, location: `http://127.0.0.1:${port}/private` }));
    // Every address the guard lets through is served by the local server.
    const dispatcher = new Agent({
      connect: publicConnector((_options, callback) => {
        const socket = openSocket(port, "127.0.0.1", () => callback(null, socket));
      }),
    });
    const error = await fetch("http://files.example/video.mp4", { dispatcher }).catch(failure);
    expect(error).toContain("127.0.0.1 is not a public address");
    expect(reached).toEqual(["/video.mp4"]);
  });
});
