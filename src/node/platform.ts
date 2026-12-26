import { readFileSync } from "node:fs";
import quickJsVariant from "@jitl/quickjs-wasmfile-release-sync";
import type { RequestBody } from "../upload.ts";

/** What the server needs from Node; src/workers/platform.ts is the same for Cloudflare Workers. */

export { quickJsVariant };

const font = (name: string) => new Uint8Array(readFileSync(new URL(`../fonts/${name}`, import.meta.url)));
export const latinFont = font("fira-sans-condensed-latin-600.d88604c4.woff2");
export const cyrillicFont = font("fira-sans-condensed-cyrillic-600.ac9bef32.woff2");

/**
 * A body of `size` bytes, sent with a Content-Length. The request fails when
 * the stream turns out shorter or longer: undici holds it to the header.
 */
export const sizedBody = (stream: ReadableStream<Uint8Array>, size: number): RequestBody & { duplex: "half" } => ({
  body: stream,
  headers: { "content-length": String(size) },
  duplex: "half",
});
