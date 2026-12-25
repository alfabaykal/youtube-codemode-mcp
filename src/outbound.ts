/**
 * Requests this Worker sends to other hosts. Called as a method of the global
 * scope, which is what the runtime's fetch expects.
 */
export const outbound: typeof fetch = (input, init) => fetch(input, init);

/** HTTPS to a host name: not to an IP address in brackets (IPv6) or four numbers (IPv4). */
export const isPublicHttps = (url: URL): boolean =>
  url.protocol === "https:" && !url.hostname.startsWith("[") && !/^[\d.]+$/.test(url.hostname);

/**
 * Fetches a client's metadata document (CIMD) or the keys it names, on Workers.
 *
 * Better Auth asks the transport to refuse redirects and addresses that are
 * not public. Here, redirects are refused and only HTTPS to a host name goes
 * out. The rest is Cloudflare's: a Worker's fetch never reaches private,
 * loopback or link-local addresses, by IP or by a host name that resolves to
 * one (https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections).
 */
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!isPublicHttps(url)) {
    throw new TypeError(`Refused to fetch ${url.origin}: only HTTPS to a host name is allowed.`);
  }
  return outbound(input, { ...init, redirect: "manual" });
}
