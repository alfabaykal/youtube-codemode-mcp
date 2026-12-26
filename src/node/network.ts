import dns from "node:dns";
import type { LookupFunction } from "node:net";
import { classifyHost, isPublicRoutableHost } from "@better-auth/core/utils/host";
import { Agent, buildConnector, install, setGlobalDispatcher } from "undici";

/**
 * Keeps the process's own requests on the public internet. File links and the
 * addresses in an MCP client's metadata come from outside, and a server at
 * home or in a cloud has neighbours nobody outside may reach through it: a
 * router, a database, a metadata service at 169.254.169.254.
 *
 * The check sits where connections are opened, so nothing goes around it: a
 * redirect opens a connection too, and the address that was checked is the
 * one that is dialled, whatever the name resolves to a moment later.
 */

const refused = (host: string) => new Error(`${host} is not a public address`);

/** `lookup`, failing when any address of the host is not public. */
export const publicLookup =
  (lookup: typeof dns.lookup = dns.lookup): LookupFunction =>
  (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, "");
      const [first] = addresses;
      if (!first || !addresses.every(({ address }) => isPublicRoutableHost(address))) {
        return callback(refused(hostname), "");
      }
      if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };

/** `connect`, refusing an IP address that is not public. A host name is checked by the lookup, once resolved. */
export const publicConnector =
  (connect = buildConnector({ lookup: publicLookup() })): buildConnector.connector =>
  (options, callback) => {
    const { literal, kind } = classifyHost(options.hostname);
    if (literal !== "fqdn" && kind !== "public") return callback(refused(options.hostname), null);
    connect(options, callback);
  };

/** Makes every `fetch` in the process, Better Auth's included, go to public addresses only. */
export function guardOutgoingRequests(): void {
  // The global fetch and the dispatcher have to come from the same undici.
  install();
  setGlobalDispatcher(new Agent({ connect: publicConnector() }));
}
