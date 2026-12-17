import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DiscoveryError, FRESH_SECONDS, loadSpec, readOnlySlice } from "../src/discovery";
import { discoveryDocument, FakeGoogle, isolatedKv, ManualClock } from "./fakes";

function setup() {
  const google = new FakeGoogle();
  const clock = new ManualClock(1_800_000_000);
  const deps = { kv: isolatedKv(env.DATA_KV), fetch: google.fetch, now: clock.now };
  const methodsOf = async () => {
    const spec = JSON.parse(await loadSpec(deps));
    return Object.keys(spec.youtube.resources.videos.methods);
  };
  return { google, clock, deps, methodsOf };
}

describe("readOnlySlice", () => {
  const slice = readOnlySlice(discoveryDocument("youtube"));

  it("keeps GET methods, nested ones too, and drops the rest", () => {
    expect(slice.resources).toEqual({
      videos: { methods: { list: expect.objectContaining({ id: "youtube.videos.list" }) } },
      jobs: {
        resources: {
          reports: { methods: { get: expect.objectContaining({ id: "youtube.jobs.reports.get" }) } },
        },
      },
    });
  });

  it("keeps the schemas the kept methods reach and no others", () => {
    expect(Object.keys(slice.schemas!).sort()).toEqual(["Video", "VideoStatistics"]);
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
  it("returns the three APIs sliced to read-only", async () => {
    const { deps } = setup();
    const spec = JSON.parse(await loadSpec(deps));
    expect(Object.keys(spec)).toEqual(["youtube", "youtubeAnalytics", "youtubeReporting"]);
    expect(Object.keys(spec.youtubeAnalytics.resources.videos.methods)).toEqual(["list"]);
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
    expect(await methodsOf()).toEqual(["list"]);
    google.extraGetMethod = "listTrending";
    clock.advance(FRESH_SECONDS);
    expect(await methodsOf()).toEqual(["list", "listTrending"]);
  });

  it("keeps using the old copy while Google is down, and recovers after", async () => {
    const { google, clock, methodsOf } = setup();
    await methodsOf();
    google.extraGetMethod = "listTrending";
    google.down = true;
    clock.advance(FRESH_SECONDS);
    expect(await methodsOf()).toEqual(["list"]);
    google.down = false;
    expect(await methodsOf()).toEqual(["list", "listTrending"]);
  });

  it("fails when Google is down and there is no copy", async () => {
    const { google, deps } = setup();
    google.down = true;
    await expect(loadSpec(deps)).rejects.toThrow(DiscoveryError);
  });
});
