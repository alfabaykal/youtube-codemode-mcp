import baseVariant from "@jitl/quickjs-wasmfile-release-sync";
import { newVariant } from "quickjs-emscripten-core";
import wasmModule from "../../node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm";
import type { RequestBody } from "../upload.ts";
import cyrillic from "../fonts/fira-sans-condensed-cyrillic-600.ac9bef32.woff2";
import latin from "../fonts/fira-sans-condensed-latin-600.d88604c4.woff2";

/** What the server needs from Cloudflare Workers; src/node/platform.ts is the same for Node. */

/** Workers compile WebAssembly at deploy time only, so the module comes from the bundle. */
export const quickJsVariant = newVariant(baseVariant, { wasmModule });

export const latinFont = new Uint8Array(latin);
export const cyrillicFont = new Uint8Array(cyrillic);

/** A body of `size` bytes, sent with a Content-Length. The request fails when the stream turns out shorter or longer. */
export const sizedBody = (stream: ReadableStream<Uint8Array>, size: number): RequestBody => ({
  body: stream.pipeThrough(new FixedLengthStream(size)),
});
