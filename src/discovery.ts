/**
 * Google API Discovery documents for the three YouTube APIs, cut down to
 * what this read-only server can call. The server reads method definitions
 * from here at run time, so a method Google adds needs no deploy.
 */

export const APIS = {
  youtube: "https://youtube.googleapis.com/$discovery/rest?version=v3",
  youtubeAnalytics: "https://youtubeanalytics.googleapis.com/$discovery/rest?version=v2",
  youtubeReporting: "https://youtubereporting.googleapis.com/$discovery/rest?version=v1",
} as const;

export type ApiName = keyof typeof APIS;

/** How long a stored copy is used before Google is asked again. */
export const FRESH_SECONDS = 24 * 60 * 60;
const KEY = "discovery:v1";

export class DiscoveryError extends Error {}

export interface DiscoveryDeps {
  kv: KVNamespace;
  fetch: typeof fetch;
  /** Current time, Unix seconds. */
  now: () => number;
}

interface Method {
  httpMethod?: string;
  [key: string]: unknown;
}
interface Resource {
  methods?: Record<string, Method>;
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

/** Keeps the GET methods of a document and the schemas they refer to. */
export function readOnlySlice(document: DiscoveryDocument): DiscoveryDocument {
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
      const methods = Object.fromEntries(
        Object.entries(resource.methods ?? {}).filter(([, method]) => method.httpMethod === "GET"),
      );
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
      return [name, readOnlySlice((await response.json()) as DiscoveryDocument)] as const;
    }),
  );
  return JSON.stringify(Object.fromEntries(entries));
}

/**
 * The read-only API description as JSON text: one sliced Discovery document
 * per key of APIS. A copy younger than a day comes from KV. An older one is
 * replaced from Google, and kept in use while Google cannot be reached.
 */
export async function loadSpec(deps: DiscoveryDeps): Promise<string> {
  const stored = await deps.kv.getWithMetadata<{ fetchedAt: number }>(KEY);
  const age = stored.metadata ? deps.now() - stored.metadata.fetchedAt : Infinity;
  if (stored.value !== null && age < FRESH_SECONDS) return stored.value;
  try {
    const text = await download(deps);
    await deps.kv.put(KEY, text, { metadata: { fetchedAt: deps.now() } });
    return text;
  } catch (error) {
    if (stored.value !== null) return stored.value;
    throw new DiscoveryError(
      `Could not load the API description from Google: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
