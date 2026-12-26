import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Requests this server sends to other hosts. Called as a method of the global
 * scope, which is what the Workers runtime expects.
 *
 * Some addresses come from outside: file links, and the metadata and keys of
 * MCP clients. A fetch must therefore never reach a private, loopback or
 * link-local address, by IP, by a host name that resolves to one, or by a
 * redirect. On Workers the platform refuses those
 * (https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections);
 * on Node src/node/network.ts does, for every fetch in the process.
 */
export const outbound: typeof fetch = (input, init) => fetch(input, init);

/** HTTPS to a host name: not to an IP address in brackets (IPv6) or four numbers (IPv4). */
export const isPublicHttps = (url: URL): boolean =>
  url.protocol === "https:" && !url.hostname.startsWith("[") && !/^[\d.]+$/.test(url.hostname);

/**
 * Fetches a client's metadata document (CIMD) or the keys it names. Better
 * Auth asks this transport to use HTTPS, to refuse redirects and to refuse
 * addresses that are not public; the last is the fetch's own work, see above.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!isPublicHttps(url)) {
    throw new TypeError(`Refused to fetch ${url.origin}: only HTTPS to a host name is allowed.`);
  }
  return outbound(input, { ...init, redirect: "manual" });
};
