import { database } from "#host";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth.ts";
import { cacheStore, channelStore, onceStore, type ChannelRecord } from "../src/store.ts";
import { TEST_SETTINGS } from "./settings.ts";

// The stores on the real schema, through Better Auth's database adapter, as the server uses them.
// Tests in this file share one database, so each works on rows of its own.

const context = createAuth({
  origin: "https://example.com",
  database,
  secret: TEST_SETTINGS.AUTH_SECRET,
  ownerEmail: TEST_SETTINGS.OWNER_EMAIL,
  googleClientId: TEST_SETTINGS.GOOGLE_CLIENT_ID,
  googleClientSecret: TEST_SETTINGS.GOOGLE_CLIENT_SECRET,
  fetchClientMetadataResource: () => {
    throw new Error("No client metadata is fetched here.");
  },
  ipAddressHeaders: [],
}).$context;

const unique = () => crypto.randomUUID();

function channel(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
  return {
    channelId: `UC-${unique()}`,
    channelTitle: "A channel",
    connectedAt: 1_800_000_000,
    sealedRefreshToken: "sealed-refresh",
    ...overrides,
  };
}

describe("channelStore", () => {
  it("stores a channel and reads it back", async () => {
    const channels = channelStore((await context).adapter);
    const record = channel({ handle: "@one", sealedAccessToken: "sealed-access" });
    await channels.save(record);
    expect(await channels.get(record.channelId)).toEqual(record);
  });

  it("leaves out the handle and access token a channel does not have", async () => {
    const channels = channelStore((await context).adapter);
    const record = channel();
    await channels.save(record);
    expect(await channels.get(record.channelId)).toEqual(record);
  });

  it("replaces an earlier record of the same channel instead of adding one", async () => {
    const channels = channelStore((await context).adapter);
    const record = channel({ sealedAccessToken: "old-access" });
    await channels.save(record);
    const renewed = { ...record, channelTitle: "Renamed", sealedRefreshToken: "new-refresh" };
    delete renewed.sealedAccessToken;
    await channels.save(renewed);
    expect(await channels.get(record.channelId)).toEqual(renewed);
    expect((await channels.list()).filter((row) => row.channelId === record.channelId)).toHaveLength(1);
  });

  it("keeps one record when the same channel is saved twice at once", async () => {
    const channels = channelStore((await context).adapter);
    const record = channel();
    await Promise.all([channels.save(record), channels.save({ ...record, channelTitle: "Second" })]);
    expect((await channels.list()).filter((row) => row.channelId === record.channelId)).toHaveLength(1);
  });

  it("lists channels in the order they were first connected", async () => {
    const channels = channelStore((await context).adapter);
    const later = channel({ connectedAt: 1_900_000_100 });
    const earlier = channel({ connectedAt: 1_900_000_000 });
    await channels.save(later);
    await channels.save(earlier);
    const ids = (await channels.list()).map((row) => row.channelId);
    expect(ids.indexOf(earlier.channelId)).toBeLessThan(ids.indexOf(later.channelId));
  });

  it("updates the access token of a connected channel only", async () => {
    const channels = channelStore((await context).adapter);
    const record = channel();
    await channels.save(record);
    await channels.setAccessToken(record.channelId, "fresh-access");
    await channels.setAccessToken(`UC-${unique()}`, "nobody");
    expect((await channels.get(record.channelId))?.sealedAccessToken).toBe("fresh-access");
  });

  it("removes a channel", async () => {
    const channels = channelStore((await context).adapter);
    const record = channel();
    await channels.save(record);
    await channels.remove(record.channelId);
    expect(await channels.get(record.channelId)).toBeNull();
  });
});

describe("cacheStore", () => {
  it("stores a value, then replaces it", async () => {
    const cache = cacheStore((await context).adapter);
    const key = unique();
    expect(await cache.get(key)).toBeNull();
    await cache.put(key, "first", 1);
    await cache.put(key, "second", 2);
    expect(await cache.get(key)).toEqual({ value: "second", fetchedAt: 2 });
  });

  it("holds a value as large as the API description", async () => {
    const cache = cacheStore((await context).adapter);
    const key = unique();
    const value = "x".repeat(900_000);
    await cache.put(key, value, 1);
    expect((await cache.get(key))?.value).toBe(value);
  });
});

describe("onceStore", () => {
  const now = 1_800_000_000;
  const at = (seconds: number) => new Date(seconds * 1000);

  it("hands a record over once, with its value and expiry", async () => {
    const once = onceStore((await context).internalAdapter, () => now);
    const id = unique();
    await once.create(id, "purpose", at(now + 600));
    expect(await once.consume(id)).toEqual({ value: "purpose", expiresAt: at(now + 600) });
    expect(await once.consume(id)).toBeNull();
  });

  it("finds a record without using it up", async () => {
    const once = onceStore((await context).internalAdapter, () => now);
    const id = unique();
    await once.create(id, "purpose", at(now + 600));
    expect(await once.find(id)).toEqual({ value: "purpose", expiresAt: at(now + 600) });
    expect((await once.consume(id))?.value).toBe("purpose");
    expect(await once.find(id)).toBeNull();
  });

  it("knows no expired record and none never created", async () => {
    const once = onceStore((await context).internalAdapter, () => now);
    const id = unique();
    await once.create(id, "purpose", at(now - 1));
    expect(await once.find(id)).toBeNull();
    expect([await once.consume(id), await once.consume(unique())]).toEqual([null, null]);
  });

  it("hands a record to one of two consumers at once", async () => {
    const once = onceStore((await context).internalAdapter, () => now);
    const id = unique();
    await once.create(id, "purpose", at(now + 600));
    const answers = await Promise.all([once.consume(id), once.consume(id)]);
    expect(answers.filter((answer) => answer !== null)).toHaveLength(1);
  });
});
