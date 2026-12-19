import type { BetterAuthPlugin } from "better-auth";
import type { DBAdapter } from "@better-auth/core/db/adapter";

/**
 * The server's own tables, declared as a Better Auth plugin so that one schema
 * and one migration path cover them beside the sign-in tables, on D1 and on
 * SQLite alike. Values that grant access to a channel are stored sealed.
 */

const CHANNEL = "youtubeChannel";
const CACHE = "youtubeCache";

export const storage = () =>
  ({
    id: "youtube-storage",
    schema: {
      [CHANNEL]: {
        fields: {
          channelId: { type: "string", unique: true },
          channelTitle: { type: "string" },
          handle: { type: "string", required: false },
          /** Unix seconds. */
          connectedAt: { type: "number" },
          sealedRefreshToken: { type: "string" },
          sealedAccessToken: { type: "string", required: false },
        },
      },
      [CACHE]: {
        fields: {
          key: { type: "string", unique: true },
          value: { type: "string" },
          /** Unix seconds. */
          fetchedAt: { type: "number" },
        },
      },
    },
  }) satisfies BetterAuthPlugin;

/** The part of Better Auth's database adapter these stores use. */
type Adapter = Pick<DBAdapter, "create" | "findOne" | "findMany" | "update" | "delete">;

export interface ChannelRecord {
  channelId: string;
  channelTitle: string;
  handle?: string;
  connectedAt: number;
  sealedRefreshToken: string;
  sealedAccessToken?: string;
}

export interface ChannelStore {
  /** Every connected channel, the first connected first. */
  list(): Promise<ChannelRecord[]>;
  get(channelId: string): Promise<ChannelRecord | null>;
  /** Stores the channel, replacing an earlier record of the same channel. */
  save(record: ChannelRecord): Promise<void>;
  setAccessToken(channelId: string, sealed: string): Promise<void>;
  remove(channelId: string): Promise<void>;
}

export interface CacheStore {
  get(key: string): Promise<{ value: string; fetchedAt: number } | null>;
  put(key: string, value: string, fetchedAt: number): Promise<void>;
}

/** A short-lived single-use record, such as the state of a Google sign-in or an invite. */
export interface OnceRecord {
  value: string;
  expiresAt: Date;
}

export interface OnceStore {
  create(id: string, value: string, expiresAt: Date): Promise<void>;
  /** The record while it has not expired, left in place. */
  find(id: string): Promise<OnceRecord | null>;
  /** The record while it has not expired, removed: of callers at the same time, one gets it. */
  consume(id: string): Promise<OnceRecord | null>;
}

interface Row {
  channelId: string;
  channelTitle: string;
  handle: string | null;
  connectedAt: number;
  sealedRefreshToken: string;
  sealedAccessToken: string | null;
}

const toRecord = (row: Row): ChannelRecord => ({
  channelId: row.channelId,
  channelTitle: row.channelTitle,
  ...(row.handle ? { handle: row.handle } : {}),
  connectedAt: row.connectedAt,
  sealedRefreshToken: row.sealedRefreshToken,
  ...(row.sealedAccessToken ? { sealedAccessToken: row.sealedAccessToken } : {}),
});

export function channelStore(adapter: Adapter): ChannelStore {
  const byId = (channelId: string) => [{ field: "channelId", value: channelId }];
  return {
    async list() {
      const rows = await adapter.findMany<Row>({ model: CHANNEL });
      return rows
        .map(toRecord)
        .sort((a, b) => a.connectedAt - b.connectedAt || a.channelId.localeCompare(b.channelId));
    },
    async get(channelId) {
      const row = await adapter.findOne<Row>({ model: CHANNEL, where: byId(channelId) });
      return row ? toRecord(row) : null;
    },
    async save(record) {
      const fields = {
        channelId: record.channelId,
        channelTitle: record.channelTitle,
        handle: record.handle ?? null,
        connectedAt: record.connectedAt,
        sealedRefreshToken: record.sealedRefreshToken,
        sealedAccessToken: record.sealedAccessToken ?? null,
      };
      const replace = () => adapter.update({ model: CHANNEL, where: byId(record.channelId), update: fields });
      if (await replace()) return;
      try {
        await adapter.create({ model: CHANNEL, data: fields });
      } catch (error) {
        // Another sign-in of the same channel created the row first.
        if (!(await replace())) throw error;
      }
    },
    async setAccessToken(channelId, sealed) {
      await adapter.update({ model: CHANNEL, where: byId(channelId), update: { sealedAccessToken: sealed } });
    },
    async remove(channelId) {
      await adapter.delete({ model: CHANNEL, where: byId(channelId) });
    },
  };
}

export function cacheStore(adapter: Adapter): CacheStore {
  const byKey = (key: string) => [{ field: "key", value: key }];
  return {
    async get(key) {
      const row = await adapter.findOne<{ value: string; fetchedAt: number }>({ model: CACHE, where: byKey(key) });
      return row ? { value: row.value, fetchedAt: row.fetchedAt } : null;
    },
    async put(key, value, fetchedAt) {
      const replace = () => adapter.update({ model: CACHE, where: byKey(key), update: { value, fetchedAt } });
      if (await replace()) return;
      try {
        await adapter.create({ model: CACHE, data: { key, value, fetchedAt } });
      } catch (error) {
        if (!(await replace())) throw error;
      }
    },
  };
}

/** Kept in Better Auth's verification table, which it cleans of expired values itself. */
export function onceStore(internalAdapter: {
  createVerificationValue(data: { identifier: string; value: string; expiresAt: Date }): Promise<unknown>;
  findVerificationValue(identifier: string): Promise<OnceRecord | null>;
  consumeVerificationValue(identifier: string): Promise<OnceRecord | null>;
}, now: () => number): OnceStore {
  const live = (found: OnceRecord | null): OnceRecord | null => {
    if (found === null) return null;
    const expiresAt = new Date(found.expiresAt);
    return expiresAt.getTime() > now() * 1000 ? { value: found.value, expiresAt } : null;
  };
  return {
    async create(id, value, expiresAt) {
      await internalAdapter.createVerificationValue({ identifier: id, value, expiresAt });
    },
    find: async (id) => live(await internalAdapter.findVerificationValue(id)),
    consume: async (id) => live(await internalAdapter.consumeVerificationValue(id)),
  };
}
