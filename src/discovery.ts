import type { CacheStore } from "./store.ts";

/**
 * Google API Discovery documents for the three YouTube APIs, cut down to the
 * methods and the schemas they use. The server reads method definitions from
 * here at run time, so a method Google adds needs no deploy.
 */

export const APIS = {
  youtube: "https://youtube.googleapis.com/$discovery/rest?version=v3",
  youtubeAnalytics: "https://youtubeanalytics.googleapis.com/$discovery/rest?version=v2",
  youtubeReporting: "https://youtubereporting.googleapis.com/$discovery/rest?version=v1",
} as const;

export type ApiName = keyof typeof APIS;

/** How long a stored copy is used before Google is asked again. */
export const FRESH_SECONDS = 24 * 60 * 60;
// v1 held the GET methods only.
const KEY = "discovery:v2";

export class DiscoveryError extends Error {}

export interface DiscoveryDeps {
  cache: CacheStore;
  fetch: typeof fetch;
  /** Current time, Unix seconds. */
  now: () => number;
}

interface Resource {
  methods?: Record<string, unknown>;
  resources?: Record<string, Resource>;
}
interface DiscoveryDocument extends Resource {
  schemas?: Record<string, unknown>;
  [key: string]: unknown;
}

const KEPT_FIELDS = [
  "name",
  "version",
  "title",
  "description",
  "revision",
  "documentationLink",
  "rootUrl",
  "servicePath",
  "baseUrl",
  "parameters",
] as const;

/** Keeps the methods of a document, the schemas they refer to and what a URL is built from. */
export function trimDocument(document: DiscoveryDocument): DiscoveryDocument {
  const all = document.schemas ?? {};
  const schemas: Record<string, unknown> = {};
  const collect = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const ref = (value as { $ref?: unknown }).$ref;
    if (typeof ref === "string" && !(ref in schemas) && ref in all) {
      schemas[ref] = all[ref];
      collect(all[ref]);
    }
    for (const child of Object.values(value)) collect(child);
  };
  const slice = (resources: Record<string, Resource> = {}): Record<string, Resource> => {
    const kept: Record<string, Resource> = {};
    for (const [name, resource] of Object.entries(resources)) {
      const methods = resource.methods ?? {};
      const nested = slice(resource.resources);
      const hasMethods = Object.keys(methods).length > 0;
      const hasNested = Object.keys(nested).length > 0;
      if (!hasMethods && !hasNested) continue;
      collect(methods);
      kept[name] = { ...(hasMethods ? { methods } : {}), ...(hasNested ? { resources: nested } : {}) };
    }
    return kept;
  };
  const result: DiscoveryDocument = {};
  for (const field of KEPT_FIELDS) if (field in document) result[field] = document[field];
  result.resources = slice(document.resources);
  result.schemas = schemas;
  return result;
}

async function download(deps: DiscoveryDeps): Promise<string> {
  const entries = await Promise.all(
    Object.entries(APIS).map(async ([name, url]) => {
      const response = await deps.fetch(url);
      if (!response.ok) throw new DiscoveryError(`${name}: HTTP ${response.status}`);
      return [name, trimDocument((await response.json()) as DiscoveryDocument)] as const;
    }),
  );
  return JSON.stringify(Object.fromEntries(entries));
}

/**
 * The API description as JSON text: one trimmed Discovery document
 * per key of APIS. A copy younger than a day comes from the cache. An older
 * one is replaced from Google, and kept in use while Google cannot be reached.
 */
export async function loadSpec(deps: DiscoveryDeps): Promise<string> {
  const stored = await deps.cache.get(KEY);
  const age = stored ? deps.now() - stored.fetchedAt : Infinity;
  if (stored && age < FRESH_SECONDS) return stored.value;
  try {
    const text = await download(deps);
    await deps.cache.put(KEY, text, deps.now());
    return text;
  } catch (error) {
    if (stored) return stored.value;
    throw new DiscoveryError(
      `Could not load the API description from Google: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
