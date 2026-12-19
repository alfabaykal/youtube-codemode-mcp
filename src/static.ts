import cyrillic from "./fonts/fira-sans-condensed-cyrillic-600.ac9bef32.woff2";
import latin from "./fonts/fira-sans-condensed-latin-600.d88604c4.woff2";

/**
 * The files the pages load besides themselves: the heading font and the icon.
 * The Worker serves them from its own bundle, so they work wherever it runs.
 * A font is cached for a year, so its name carries the first 8 hex digits of
 * its SHA-256: a changed font gets a new address. A test checks the names.
 */

export const LATIN_FONT_PATH = "/fonts/fira-sans-condensed-latin-600.d88604c4.woff2";
export const CYRILLIC_FONT_PATH = "/fonts/fira-sans-condensed-cyrillic-600.ac9bef32.woff2";
export const ICON_PATH = "/favicon.svg";

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>rect{fill:#0047bb}@media (prefers-color-scheme:dark){rect{fill:#93b2ff}}</style><rect x="5" y="13" width="6" height="14" rx="2"/><rect x="13" y="5" width="6" height="22" rx="2"/><rect x="21" y="10" width="6" height="17" rx="2"/></svg>`;

const font = (data: ArrayBuffer) => () =>
  new Response(data, {
    headers: { "Content-Type": "font/woff2", "Cache-Control": "public, max-age=31536000, immutable" },
  });

const FILES = new Map<string, () => Response>([
  [LATIN_FONT_PATH, font(latin)],
  [CYRILLIC_FONT_PATH, font(cyrillic)],
  [ICON_PATH, () => new Response(ICON, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } })],
]);

/** The response for one of these files, or null when `request` is not for one. */
export function handleStatic(request: Request): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  return FILES.get(new URL(request.url).pathname)?.() ?? null;
}
