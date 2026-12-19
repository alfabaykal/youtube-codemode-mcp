import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { loadSpec } from "../src/discovery";
import { buildServer, MAX_RESULT_CHARS, type ToolDeps } from "../src/mcp";
import { apiRequest, connectChannel, listConnections, MAX_RESPONSE_BYTES } from "../src/google";
import { MAX_REQUESTS_PER_CALL } from "../src/mcp";
import { FakeGoogle, googleDeps, ManualClock, memoryCache, memoryChannels, ownerAccount, SECOND_CHANNEL } from "./fakes";

async function setup() {
  const google = new FakeGoogle();
  const clock = new ManualClock(1_800_000_000);
  const discovery = { cache: memoryCache(), fetch: google.fetch, now: clock.now };
  const googleAccess = googleDeps(memoryChannels(), google, clock);
  const deps: ToolDeps = {
    loadSpec: () => loadSpec(discovery),
    connections: () => listConnections(googleAccess),
    request: (connections, request, access) => apiRequest(googleAccess, connections, request, access),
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
  const change = (code: string) => call("change", { code });
  return { google, clock, client, call, execute, change, connect, connectSecond, account, secondAccount };
}

describe("search", () => {
  it("is listed beside execute, both read-only, and change, which is not", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["search", "execute", "change"]);
    expect(tools.map((tool) => tool.annotations?.readOnlyHint)).toEqual([true, true, false]);
    expect(tools[2]!.annotations?.destructiveHint).toBe(true);
  });

  it("runs the code over the API description", async () => {
    const { call } = await setup();
    const result = await call("search", {
      code: `() => Object.entries(spec).map(([api, doc]) => [api, doc.resources.videos.methods.list.id])`,
    });
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual([
      ["youtube", "youtube.videos.list"],
      ["youtubeAnalytics", "youtubeAnalytics.videos.list"],
      ["youtubeReporting", "youtubeReporting.videos.list"],
    ]);
  });

  it("shows the methods that change a channel too, told apart by httpMethod", async () => {
    const { call } = await setup();
    const result = await call("search", {
      code: `() => {
        const verbs = new Set();
        const walk = (resources = {}) => Object.values(resources).forEach((r) => {
          Object.values(r.methods ?? {}).forEach((m) => verbs.add(m.httpMethod));
          walk(r.resources);
        });
        Object.values(spec).forEach((doc) => walk(doc.resources));
        return [...verbs];
      }`,
    });
    expect(result.json()).toEqual(["GET", "POST"]);
  });

  it("returns an exception in the code as a tool error", async () => {
    const { call } = await setup();
    const result = await call("search", { code: `() => spec.nothing.here` });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/TypeError/);
  });

  it("says so when Google's description cannot be loaded", async () => {
    const { google, call } = await setup();
    google.down = true;
    const result = await call("search", { code: `() => 1` });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Could not load the API description/);
  });

  it("cuts a result that is too long and says how long it was", async () => {
    const { call } = await setup();
    const result = await call("search", { code: `() => "x".repeat(${MAX_RESULT_CHARS * 2})` });
    expect(result.isError).toBe(false);
    expect(result.text.startsWith('"xxx')).toBe(true);
    expect(result.text).toContain(`the result is ${MAX_RESULT_CHARS * 2 + 2} characters`);
    expect(result.text.length).toBeLessThan(MAX_RESULT_CHARS + 300);
  });
});

describe("change", () => {
  it("sends a write as the channel owner, with a JSON body, and returns Google's answer", async () => {
    const { google, change, connect } = await setup();
    await connect();
    google.api = () => Response.json({ id: "comment-1" });
    const result = await change(`async () => youtube.request({
      api: "youtube", method: "post", path: "youtube/v3/comments", query: { part: "snippet" },
      body: { snippet: { parentId: "parent-1", textOriginal: "Thank you!" } },
    })`);
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ id: "comment-1" });
    expect(google.apiCalls).toHaveLength(1);
    const call = google.apiCalls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.href).toBe("https://youtube.googleapis.com/youtube/v3/comments?part=snippet");
    expect(call.contentType).toBe("application/json");
    expect(JSON.parse(call.body!)).toEqual({ snippet: { parentId: "parent-1", textOriginal: "Thank you!" } });
  });

  it("reads and writes in one call", async () => {
    const { google, change, connect } = await setup();
    await connect();
    google.api = (url) => Response.json({ items: [{ id: url.searchParams.get("id"), snippet: { title: "Old" } }] });
    const result = await change(`async () => {
      const [video] = (await youtube.request({ api: "youtube", path: "youtube/v3/videos", query: { part: "snippet", id: "v1" } })).items;
      video.snippet.title = "New";
      await youtube.request({ api: "youtube", method: "PUT", path: "youtube/v3/videos", query: { part: "snippet" }, body: video });
      return "done";
    }`);
    expect(result.json()).toBe("done");
    expect(google.apiCalls.map((call) => call.method)).toEqual(["GET", "PUT"]);
    expect(JSON.parse(google.apiCalls[1]!.body!)).toEqual({ id: "v1", snippet: { title: "New" } });
  });

  it("gives null for an answer with no body", async () => {
    const { google, change, connect } = await setup();
    await connect();
    google.api = () => new Response(null, { status: 204 });
    const result = await change(`async () => youtube.request({ api: "youtube", method: "DELETE", path: "youtube/v3/comments", query: { id: "c1" } })`);
    expect(result.isError).toBe(false);
    expect(result.json()).toBeNull();
    expect(google.apiCalls[0]!.method).toBe("DELETE");
  });

  it("refuses a method that is not an HTTP method of the API, and a GET with a body", async () => {
    const { google, change, connect } = await setup();
    await connect();
    const unknown = await change(`async () => youtube.request({ api: "youtube", method: "CONNECT", path: "youtube/v3/videos" })`);
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('Unknown method "CONNECT"');
    const getWithBody = await change(`async () => youtube.request({ api: "youtube", path: "youtube/v3/videos", body: {} })`);
    expect(getWithBody.isError).toBe(true);
    expect(getWithBody.text).toContain("A GET request has no body");
    expect(google.apiCalls).toEqual([]);
  });
});

describe("execute", () => {
  it("sends no write, and points to change", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "delete"]) {
      const result = await execute(`async () => youtube.request({ api: "youtube", method: "${method}", path: "youtube/v3/videos", body: {} })`);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("execute only reads");
    }
    expect(google.apiCalls).toEqual([]);
  });

  it("sends the request to Google as the channel owner and returns the answer", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    google.api = (url) => Response.json({ items: [{ id: url.searchParams.get("id") }] });
    const result = await execute(`async () => {
      const response = await youtube.request({
        api: "youtube", path: "youtube/v3/videos",
        query: { part: ["snippet", "statistics"], id: "abc", maxResults: 5, mine: true, skipped: undefined },
      });
      return response.items[0].id;
    }`);
    expect(result.isError).toBe(false);
    expect(result.json()).toBe("abc");
    expect(google.apiCalls).toHaveLength(1);
    const { method, url } = google.apiCalls[0]!;
    expect(method).toBe("GET");
    expect(url.href).toBe(
      "https://youtube.googleapis.com/youtube/v3/videos?part=snippet&part=statistics&id=abc&maxResults=5&mine=true",
    );
  });

  it("reaches each of the three APIs", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    await execute(`async () => {
      await youtube.request({ api: "youtube", path: "youtube/v3/channels" });
      await youtube.request({ api: "youtubeAnalytics", path: "v2/reports" });
      await youtube.request({ api: "youtubeReporting", path: "v1/jobs" });
    }`);
    expect(google.apiCalls.map((call) => call.url.origin + call.url.pathname)).toEqual([
      "https://youtube.googleapis.com/youtube/v3/channels",
      "https://youtubeanalytics.googleapis.com/v2/reports",
      "https://youtubereporting.googleapis.com/v1/jobs",
    ]);
  });

  it("combines several requests in one call", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    google.api = (url) => {
      const page = Number(url.searchParams.get("pageToken") ?? 1);
      return Response.json({ items: [page * 10], ...(page < 3 ? { nextPageToken: page + 1 } : {}) });
    };
    const result = await execute(`async () => {
      const items = [];
      let pageToken;
      do {
        const page = await youtube.request({ api: "youtube", path: "youtube/v3/playlistItems", query: { pageToken } });
        items.push(...page.items);
        pageToken = page.nextPageToken;
      } while (pageToken);
      return items;
    }`);
    expect(result.json()).toEqual([10, 20, 30]);
  });

  it("returns a body that is not JSON as a string", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    google.api = () => new Response("date,views\n2026-12-01,7\n", { headers: { "content-type": "text/csv" } });
    const result = await execute(`async () => {
      const csv = await youtube.request({ api: "youtubeReporting", path: "v1/media/report", query: { alt: "media" } });
      return csv.split("\\n")[1];
    }`);
    expect(result.json()).toBe("2026-12-01,7");
  });

  it("lets the code handle an error from Google, with its status and body", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    google.api = () => Response.json({ error: { message: "Unknown metric: vews" } }, { status: 400 });
    const result = await execute(`async () => {
      try { await youtube.request({ api: "youtubeAnalytics", path: "v2/reports" }); }
      catch (error) { return error.message; }
    }`);
    expect(result.json()).toMatch(/HTTP 400.*Unknown metric: vews/);
  });

  it("reports an error from Google that the code did not handle", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    google.api = () => Response.json({ error: { message: "quotaExceeded" } }, { status: 403 });
    const result = await execute(`async () => youtube.request({ api: "youtube", path: "youtube/v3/videos" })`);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/HTTP 403.*quotaExceeded/);
  });

  it("sends nothing outside the three APIs", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    const before = google.requests.length;
    const result = await execute(`async () => {
      const attempts = [
        { api: "gmail", path: "gmail/v1/users/me/messages" },
        { api: "constructor", path: "x" },
        { api: "youtube", path: "https://evil.example/steal" },
        { api: "youtube", path: "//evil.example/steal" },
        { api: "youtube", path: String.fromCharCode(92, 92) + "evil.example/steal" },
        { api: "youtube" },
        undefined,
      ];
      const outcomes = [];
      for (const attempt of attempts) {
        try { await youtube.request(attempt); outcomes.push("sent"); } catch { outcomes.push("refused"); }
      }
      return outcomes;
    }`);
    expect(result.json()).toEqual(Array(7).fill("refused"));
    expect(google.requests.length).toBe(before);
  });

  it("explains how to connect the channel when nobody signed in", async () => {
    const { google, execute } = await setup();
    const result = await execute(`async () => youtube.request({ api: "youtube", path: "youtube/v3/channels" })`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("https://example.com/setup");
    expect(google.apiCalls).toEqual([]);
  });

  it("reuses the access token until it is about to expire, then gets a new one", async () => {
    const { google, clock, execute, connect } = await setup();
    await connect();
    const once = `async () => youtube.request({ api: "youtube", path: "youtube/v3/channels" })`;
    await execute(once);
    clock.advance(3600 - 61);
    await execute(once);
    expect(google.tokenRequests.map((form) => form.get("grant_type"))).toEqual(["authorization_code"]);
    clock.advance(2);
    const result = await execute(once);
    expect(result.isError).toBe(false);
    expect(google.tokenRequests.map((form) => form.get("grant_type"))).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
  });

  it("gets a new access token when Google rejects the cached one early", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    google.expireAccessTokens();
    const result = await execute(`async () => youtube.request({ api: "youtube", path: "youtube/v3/channels" })`);
    expect(result.isError).toBe(false);
    expect(google.apiCalls).toHaveLength(1);
  });

  it("asks for a new sign-in when the owner withdrew access", async () => {
    const { google, execute, connect, account } = await setup();
    await connect();
    google.revokeAccess(account);
    const result = await execute(`async () => youtube.request({ api: "youtube", path: "youtube/v3/channels" })`);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Connect it again at https:\/\/example\.com\/setup/);
  });

  it("lists the connected channels to the code", async () => {
    const { execute, connect, connectSecond } = await setup();
    await connect();
    await connectSecond();
    const result = await execute(`async () => channels`);
    expect(result.json()).toEqual([
      { id: "UC-owner", title: "Example Channel", handle: "@examplechannel" },
      { id: "UC-second", title: "Second Channel", handle: "@secondchannel" },
    ]);
  });

  it("sends each request as the channel it names, the first connected when it names none", async () => {
    const { google, execute, connect, connectSecond, account, secondAccount } = await setup();
    await connect();
    await connectSecond();
    const result = await execute(`async () => {
      await youtube.request({ api: "youtube", path: "youtube/v3/channels" });
      await youtube.request({ channel: "UC-second", api: "youtube", path: "youtube/v3/channels" });
      await youtube.request({ channel: "@SecondChannel", api: "youtube", path: "youtube/v3/channels" });
      await youtube.request({ channel: "UC-owner", api: "youtube", path: "youtube/v3/channels" });
    }`);
    expect(result.isError).toBe(false);
    expect(google.apiCalls.map((call) => call.account)).toEqual([account, secondAccount, secondAccount, account]);
    expect(google.apiCalls.every((call) => !call.url.searchParams.has("channel"))).toBe(true);
  });

  it("names the connected channels when the code asks for another", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    const result = await execute(
      `async () => youtube.request({ channel: "UC-unknown", api: "youtube", path: "youtube/v3/channels" })`,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('"UC-unknown" is not connected. Connected: UC-owner (@examplechannel)');
    expect(google.apiCalls).toEqual([]);
  });

  it("keeps the other channels working when one owner withdrew access", async () => {
    const { google, execute, connect, connectSecond, account } = await setup();
    await connect();
    await connectSecond();
    google.revokeAccess(account);
    const result = await execute(`async () => {
      const outcomes = [];
      for (const channel of channels) {
        try { await youtube.request({ channel: channel.id, api: "youtube", path: "youtube/v3/channels" }); outcomes.push("ok"); }
        catch (error) { outcomes.push(error.message); }
      }
      return outcomes;
    }`);
    const [first, second] = result.json();
    expect(first).toMatch(/for Example Channel .* Connect it again at https:\/\/example\.com\/setup/);
    expect(second).toBe("ok");
  });

  it("stops at the request limit of one call", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    const result = await execute(`async () => {
      for (let i = 0; i < ${MAX_REQUESTS_PER_CALL + 5}; i++) {
        await youtube.request({ api: "youtube", path: "youtube/v3/videos", query: { i } });
      }
    }`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`already sent ${MAX_REQUESTS_PER_CALL} requests`);
    expect(google.apiCalls).toHaveLength(MAX_REQUESTS_PER_CALL);
  });

  it("refuses a response too large for the sandbox", async () => {
    const { google, execute, connect } = await setup();
    await connect();
    google.api = () => new Response("x".repeat(MAX_RESPONSE_BYTES + 1), { headers: { "content-type": "text/csv" } });
    const result = await execute(`async () => youtube.request({ api: "youtubeReporting", path: "v1/media/big" })`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("larger than 2 MB");
  });

  it("gives the code no other way to the network or to the token", async () => {
    const { execute, connect } = await setup();
    await connect();
    const result = await execute(`async () => ({
      globals: Object.getOwnPropertyNames(globalThis).filter((name) => /fetch|token|env|secret|kv/i.test(name)),
      youtube: Object.keys(youtube),
    })`);
    expect(result.json()).toEqual({ globals: [], youtube: ["request"] });
  });
});
