import { describe, expect, it } from "vitest";
import { setup } from "./client.ts";

const LINK = "https://files.example/video.mp4";
const BYTES = Uint8Array.from({ length: 1000 }, (_, index) => index % 251);

/** A file server that sends a part when asked for one, as most do. */
function serve(bytes: Uint8Array, headers: Record<string, string> = {}) {
  return (request: Request) => {
    const start = Number(/^bytes=(\d+)-$/.exec(request.headers.get("range") ?? "")?.[1] ?? 0);
    const part = bytes.subarray(start);
    return new Response(part, {
      status: start > 0 ? 206 : 200,
      headers: { "content-type": "video/mp4", "content-length": String(part.byteLength), etag: '"v1"', ...headers },
    });
  };
}

async function setupUpload() {
  const server = await setup();
  await server.connect();
  server.google.files.set(LINK, serve(BYTES));
  server.google.api = () => Response.json({ id: "video-1" });
  const uploadVideo = () =>
    server.execute(`async () => youtube.request({
      api: "youtube", method: "POST", path: "youtube/v3/videos", query: { part: "snippet,status" },
      body: { snippet: { title: "New" }, status: { privacyStatus: "private" } }, file: { url: "${LINK}" },
    })`);
  return { ...server, uploadVideo };
}

describe("uploading a file", () => {
  it("sends the JSON body, then the file from the link, and returns Google's answer", async () => {
    const { google, uploadVideo, account } = await setupUpload();
    const result = await uploadVideo();
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ id: "video-1" });
    expect(google.uploads).toHaveLength(1);
    const { call, declaredLength, declaredType, received } = google.uploads[0]!;
    expect(call.method).toBe("POST");
    expect(call.account).toBe(account);
    expect(call.url.href).toBe("https://youtube.googleapis.com/upload/youtube/v3/videos?part=snippet%2Cstatus&uploadType=resumable");
    expect(JSON.parse(call.body!)).toEqual({ snippet: { title: "New" }, status: { privacyStatus: "private" } });
    expect(declaredLength).toBe("1000");
    expect(declaredType).toBe("application/octet-stream");
    expect(received).toEqual(BYTES);
  });

  it("never shows the Google token to the file's server", async () => {
    const { google, uploadVideo } = await setupUpload();
    await uploadVideo();
    expect(google.fileRequests).toHaveLength(1);
    expect(google.fileRequests[0]!.headers.has("authorization")).toBe(false);
  });

  it("sends text the code wrote, such as captions", async () => {
    const { google, execute } = await setupUpload();
    const text = "1\n00:00:00,000 --> 00:00:02,000\nПривет!\n";
    const result = await execute(`async () => youtube.request({
      api: "youtube", method: "PUT", path: "youtube/v3/captions", query: { part: "id" },
      body: { id: "caption-1" }, file: { text: ${JSON.stringify(text)} },
    })`);
    expect(result.isError).toBe(false);
    expect(google.uploads[0]!.call.method).toBe("PUT");
    expect(new TextDecoder().decode(google.uploads[0]!.received)).toBe(text);
  });

  it("takes a method without a JSON body, and its upload path from the description", async () => {
    const { google, execute } = await setupUpload();
    google.api = () => new Response(null, { status: 204 });
    for (const path of ["youtube/v3/thumbnails/set", "/upload/youtube/v3/thumbnails/set", "/resumable/upload/youtube/v3/thumbnails/set"]) {
      const result = await execute(`async () => youtube.request({
        api: "youtube", method: "POST", path: "${path}", query: { videoId: "v1" }, file: { url: "${LINK}" },
      })`);
      expect(result.json()).toBeNull();
    }
    expect(google.uploads.map(({ call }) => [call.url.pathname, call.body, call.contentType])).toEqual(
      Array(3).fill(["/upload/youtube/v3/thumbnails/set", "", null]),
    );
  });

  it("refuses what is not a file, before anything reaches YouTube", async () => {
    const { google, execute } = await setupUpload();
    const link = (name: string, response: () => Response) => {
      google.files.set(`https://files.example/${name}`, response);
      return { url: `https://files.example/${name}` };
    };
    const cases: [unknown, RegExp][] = [
      [link("page", () => new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8", "content-length": "6" } })), /opens a web page/],
      [link("unreachable", () => { throw new TypeError("connection lost"); }), /its server can't be reached \(connection lost\)/],
      [link("missing", () => new Response("no", { status: 404 })), /HTTP 404/],
      [link("unsized", () => new Response("bytes")), /how large the file is/],
      [link("gzip", () => new Response("bytes", { headers: { "content-length": "5", "content-encoding": "gzip" } })), /how large the file is/],
      [link("empty", () => new Response(null, { headers: { "content-length": "0" } })), /is empty/],
      [{ text: "" }, /is empty/],
      [{ url: "http://files.example/a.png" }, /must start with https/],
      [{ url: "https://127.0.0.1/a.png" }, /name a public host/],
      [{ url: "a.png" }, /must start with https/],
      [{ url: LINK, text: "both" }, /file must be/],
      [{}, /file must be/],
      [null, /file must be/],
    ];
    for (const [file, message] of cases) {
      const result = await execute(`async () => youtube.request({
        api: "youtube", method: "POST", path: "youtube/v3/thumbnails/set", file: ${JSON.stringify(file)},
      })`);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(message);
    }
    const get = await execute(`async () => youtube.request({ api: "youtube", path: "youtube/v3/videos", file: { text: "x" } })`);
    expect(get.text).toContain("A GET request has no body and no file");
    expect(google.apiCalls).toEqual([]);
  });

  it("passes on Google's refusal without sending the file", async () => {
    const { google, uploadVideo } = await setupUpload();
    google.refuseUploads = true;
    google.api = () => Response.json({ error: { message: "uploadTooLarge" } }, { status: 413 });
    const result = await uploadVideo();
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/HTTP 413.*uploadTooLarge/s);
    expect(google.uploads).toEqual([]);
  });

  it("gets a new access token when Google rejects the cached one, and asks for the file once", async () => {
    const { google, uploadVideo } = await setupUpload();
    google.expireAccessTokens();
    expect((await uploadVideo()).json()).toEqual({ id: "video-1" });
    expect(google.fileRequests).toHaveLength(1);
    expect(google.uploads[0]!.received).toEqual(BYTES);
  });
});

describe("an upload that breaks off", () => {
  it("goes on from the byte Google has, after a pause", async () => {
    const { google, clock, uploadVideo } = await setupUpload();
    google.uploadFaults = [{ keep: 400 }, { keep: 100, status: 503 }];
    const result = await uploadVideo();
    expect(result.json()).toEqual({ id: "video-1" });
    expect(google.uploads).toHaveLength(1);
    expect(google.uploads[0]!.received).toEqual(BYTES);
    expect(google.fileRequests.map((request) => [request.headers.get("range"), request.headers.get("if-range")])).toEqual([
      [null, null],
      ["bytes=400-", '"v1"'],
      ["bytes=500-", '"v1"'],
    ]);
    expect(clock.waits).toEqual([1000, 2000]);
  });

  it("starts the file over when nothing of it arrived", async () => {
    const { google, uploadVideo } = await setupUpload();
    google.uploadFaults = [{ keep: 0 }];
    expect((await uploadVideo()).json()).toEqual({ id: "video-1" });
    expect(google.uploads[0]!.received).toEqual(BYTES);
  });

  it("does not send the file again when Google has all of it", async () => {
    const { google, uploadVideo } = await setupUpload();
    google.uploadFaults = [{ keep: BYTES.length }];
    expect((await uploadVideo()).json()).toEqual({ id: "video-1" });
    expect(google.uploads).toHaveLength(1);
    expect(google.fileRequests).toHaveLength(1);
  });

  it("says so when the file's server can't continue from the middle, or the file changed", async () => {
    const { google, uploadVideo } = await setupUpload();
    google.files.set(LINK, () => serve(BYTES)(new Request(LINK)));
    google.uploadFaults = [{ keep: 400 }];
    const result = await uploadVideo();
    expect(result.isError).toBe(true);
    expect(result.text).toContain("broke off after 400 of 1000 bytes");
    expect(result.text).toContain("YouTube did not get the file");
  });

  it("gives up after a few tries and warns against sending the file blindly again", async () => {
    const { google, clock, uploadVideo } = await setupUpload();
    google.uploadFaults = Array(10).fill({ keep: 10 });
    const result = await uploadVideo();
    expect(result.isError).toBe(true);
    expect(result.text).toContain("The upload broke off (connection lost)");
    expect(result.text).toContain("look at the channel before sending it again");
    expect(clock.waits).toEqual([1000, 2000, 4000]);
  });

  it("passes on Google's error when it stays", async () => {
    const { google, uploadVideo } = await setupUpload();
    google.uploadFaults = [{ keep: BYTES.length, status: 503 }];
    google.api = () => Response.json({ error: { message: "backendError" } }, { status: 503 });
    const result = await uploadVideo();
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/HTTP 503.*backendError/s);
  });
});
