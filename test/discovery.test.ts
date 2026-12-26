import { describe, expect, it } from "vitest";
import { DiscoveryError, FRESH_SECONDS, loadSpec, trimDocument } from "../src/discovery.ts";
import { discoveryDocument, FakeGoogle, ManualClock, memoryCache } from "./fakes.ts";

function setup() {
  const google = new FakeGoogle();
  const clock = new ManualClock(1_800_000_000);
  const deps = { cache: memoryCache(), fetch: google.fetch, now: clock.now };
  const methodsOf = async () => {
    const spec = JSON.parse(await loadSpec(deps));
    return Object.keys(spec.youtube.resources.videos.methods);
  };
  return { google, clock, deps, methodsOf };
}

describe("trimDocument", () => {
  const slice = trimDocument(discoveryDocument("youtube"));

  it("keeps every method, nested ones too, the ones that change a channel among them", () => {
    expect(slice.resources).toEqual({
      videos: {
        methods: {
          list: expect.objectContaining({ id: "youtube.videos.list", httpMethod: "GET" }),
          insert: expect.objectContaining({ id: "youtube.videos.insert", httpMethod: "POST" }),
        },
      },
      thumbnails: { methods: { set: expect.objectContaining({ id: "youtube.thumbnails.set", httpMethod: "POST" }) } },
      jobs: {
        resources: {
          reports: { methods: { get: expect.objectContaining({ id: "youtube.jobs.reports.get" }) } },
        },
      },
    });
  });

  it("keeps the schemas of requests and responses and no others", () => {
    expect(Object.keys(slice.schemas!).sort()).toEqual(["Video", "VideoStatistics", "VideoUpload"]);
  });

  it("drops the parts of a document no caller needs", () => {
    expect(slice).not.toHaveProperty("auth");
  });

  it("keeps what a caller needs to build a URL", () => {
    expect(slice).toMatchObject({
      rootUrl: "https://youtube.googleapis.com/",
      servicePath: "",
      parameters: { fields: { location: "query" } },
    });
  });
});

describe("loadSpec", () => {
  it("returns the three APIs, trimmed", async () => {
    const { deps } = setup();
    const spec = JSON.parse(await loadSpec(deps));
    expect(Object.keys(spec)).toEqual(["youtube", "youtubeAnalytics", "youtubeReporting"]);
    expect(Object.keys(spec.youtubeAnalytics.resources.videos.methods)).toEqual(["list", "insert"]);
    expect(spec.youtubeAnalytics).not.toHaveProperty("auth");
  });

  it("asks Google once while the copy is fresh", async () => {
    const { google, clock, deps } = setup();
    await loadSpec(deps);
    clock.advance(FRESH_SECONDS - 1);
    await loadSpec(deps);
    expect(google.requests).toHaveLength(3);
  });

  it("picks up a method Google added once the copy is a day old", async () => {
    const { google, clock, methodsOf } = setup();
    expect(await methodsOf()).toEqual(["list", "insert"]);
    google.extraGetMethod = "listTrending";
    clock.advance(FRESH_SECONDS);
    expect(await methodsOf()).toEqual(["list", "insert", "listTrending"]);
  });

  it("keeps using the old copy while Google is down, and recovers after", async () => {
    const { google, clock, methodsOf } = setup();
    await methodsOf();
    google.extraGetMethod = "listTrending";
    google.down = true;
    clock.advance(FRESH_SECONDS);
    expect(await methodsOf()).toEqual(["list", "insert"]);
    google.down = false;
    expect(await methodsOf()).toEqual(["list", "insert", "listTrending"]);
  });

  it("fails when Google is down and there is no copy", async () => {
    const { google, deps } = setup();
    google.down = true;
    await expect(loadSpec(deps)).rejects.toThrow(DiscoveryError);
  });
});
