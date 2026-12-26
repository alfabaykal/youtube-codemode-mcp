import { CYRILLIC_FONT_PATH, ICON_PATH, LATIN_FONT_PATH } from "./static.ts";

/**
 * The frame every page of this server shares: the same header, type, colours
 * and footer, in light and dark.
 */

export const PRIVACY_PATH = "/privacy";
export const SOURCE_URL = "https://github.com/alfabaykal/youtube-codemode-mcp";
export const GOOGLE_PERMISSIONS_URL = "https://myaccount.google.com/connections";

/** Escapes text for HTML element content and quoted attribute values. */
export const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const LATIN = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const CYRILLIC = "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116";

const STYLE = `
@font-face { font-family: "Fira Sans Condensed"; font-weight: 600; font-display: swap;
  src: url(${LATIN_FONT_PATH}) format("woff2"); unicode-range: ${LATIN}; }
@font-face { font-family: "Fira Sans Condensed"; font-weight: 600; font-display: swap;
  src: url(${CYRILLIC_FONT_PATH}) format("woff2"); unicode-range: ${CYRILLIC}; }
:root {
  color-scheme: light dark;
  --page: #f3f4f6; --raised: #ffffff; --ink: #16181d; --muted: #545b68; --rule: #d8dce2;
  --accent: #0047bb; --on-accent: #ffffff; --danger: #b3261e;
  --ok: #17663d; --ok-tint: #e5f3ea; --warn-tint: #fbe9e7;
  --display: "Fira Sans Condensed", "Arial Narrow", sans-serif;
  --text: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #131519; --raised: #1c1f25; --ink: #eceef2; --muted: #a4abb6; --rule: #323741;
    --accent: #93b2ff; --on-accent: #0a1733; --danger: #ff8b80;
    --ok: #7fd6a5; --ok-tint: #15291d; --warn-tint: #361b19;
  }
}
* { box-sizing: border-box; }
html { background: var(--page); color: var(--ink); font: 400 1rem/1.6 var(--text); -webkit-text-size-adjust: 100%; }
body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; }
.frame { width: 100%; max-width: 41rem; margin: 0 auto; padding: 0 1.5rem; }
header.frame { padding-top: 1.75rem; }
main.frame { flex: 1; padding-top: 3rem; padding-bottom: 4rem; }
footer.frame { padding-bottom: 2rem; font-size: .9375rem; }
footer nav { display: flex; flex-wrap: wrap; gap: .5rem 1.75rem; padding-top: 1.5rem; border-top: 1px solid var(--rule); }
footer a { color: var(--muted); }
.wordmark { display: inline-flex; align-items: center; gap: .5rem; color: var(--ink); text-decoration: none;
  font: 600 1.125rem/1 var(--display); letter-spacing: .01em; }
.wordmark svg { width: 1.375rem; height: 1.375rem; fill: var(--accent); }
h1 { font: 600 clamp(2.25rem, 1.75rem + 2.2vw, 3.125rem)/1.04 var(--display); letter-spacing: -.012em;
  margin: 0 0 1rem; text-wrap: balance; }
h2 { font: 600 1.4375rem/1.2 var(--display); margin: 3rem 0 .75rem; }
h3 { font: 600 1.125rem/1.3 var(--display); margin: 0 0 .25rem; }
p, ul, ol, dl { margin: 0 0 1rem; }
li + li { margin-top: .375rem; }
.lead { font-size: 1.1875rem; line-height: 1.5; color: var(--muted); margin-bottom: 2rem; }
.small { font-size: .9375rem; color: var(--muted); }
a { color: var(--accent); text-underline-offset: .18em; }
code { font: .9375em/1 ui-monospace, "SF Mono", Menlo, Consolas, monospace; padding: .1em .3em; border-radius: .25rem;
  background: var(--raised); border: 1px solid var(--rule); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }

.actions { display: flex; flex-wrap: wrap; gap: .75rem; margin: 1.5rem 0 1rem; }
.button { display: inline-flex; align-items: center; justify-content: center; gap: .625rem; min-height: 2.875rem;
  padding: .6875rem 1.375rem; border: 1px solid transparent; border-radius: .5rem; cursor: pointer;
  font: 600 1.0625rem/1.2 var(--display); letter-spacing: .01em; text-decoration: none; }
.primary { background: var(--accent); color: var(--on-accent); }
.primary:hover { background: color-mix(in srgb, var(--accent) 86%, var(--ink)); }
.secondary { background: var(--raised); color: var(--ink); border-color: var(--rule); }
.secondary:hover { border-color: var(--muted); }
.quiet { background: transparent; color: var(--danger); border-color: color-mix(in srgb, var(--danger) 35%, transparent);
  min-height: 2.5rem; padding: .5rem 1rem; font-size: 1rem; }
.quiet:hover { background: color-mix(in srgb, var(--danger) 9%, transparent); }

/* Sign in with Google, drawn as the branding guidelines describe it. */
.google { display: inline-flex; align-items: center; gap: 10px; height: 40px; padding: 0 12px; border-radius: 4px;
  border: 1px solid #747775; background: #ffffff; color: #1f1f1f; cursor: pointer;
  font: 500 14px/20px "Google Sans", Roboto, var(--text); }
.google svg { width: 18px; height: 18px; }
@media (prefers-color-scheme: dark) { .google { background: #131314; border-color: #8e918f; color: #e3e3e3; } }

.notice { margin: 0 0 2rem; padding: .875rem 1.125rem; border-radius: .5rem; border: 1px solid; }
.notice p { margin: 0; }
.notice > * + * { margin-top: .75rem; }
.notice.ok { background: var(--ok-tint); border-color: color-mix(in srgb, var(--ok) 45%, transparent); }
.notice.warn { background: var(--warn-tint); border-color: color-mix(in srgb, var(--danger) 45%, transparent); }

.access { display: grid; gap: 1px; margin: 0 0 1.5rem; border: 1px solid var(--rule);
  border-radius: .625rem; overflow: hidden; background: var(--rule); }
.access > div { padding: 1rem 1.25rem; background: var(--raised); }
.access p { margin: 0; color: var(--muted); }
@media (min-width: 34rem) { .access { grid-template-columns: 1fr 1fr; } }

.facts { display: grid; grid-template-columns: auto 1fr; gap: .375rem 1.25rem; }
.facts dt { color: var(--muted); }
.facts dd { margin: 0; overflow-wrap: anywhere; }

.channels { list-style: none; padding: 0; margin: 0 0 1rem; border-top: 1px solid var(--rule); }
.channels li { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: .5rem 1rem; margin: 0;
  padding: 1rem 0; border-bottom: 1px solid var(--rule); }
@media (max-width: 30rem) { .channels li { grid-template-columns: auto 1fr; } .channels .quiet { grid-column: 2; justify-self: start; } }
.avatar { flex: none; display: grid; place-items: center; width: 2.75rem; height: 2.75rem; border-radius: 50%;
  background: hsl(var(--hue) 52% 42%); color: #ffffff; font: 600 1.25rem/1 var(--display); }
.channel { min-width: 0; }
.channel strong { display: block; font: 600 1.1875rem/1.25 var(--display); overflow-wrap: anywhere; }
.channel span { color: var(--muted); font-size: .9375rem; }
.empty { padding: 1.5rem 1.25rem; border: 1px dashed var(--rule); border-radius: .625rem; color: var(--muted); }

.steps { padding-left: 1.375rem; }
.steps li::marker { font: 600 1rem var(--display); color: var(--muted); }

.link { display: flex; gap: .5rem; margin: 0 0 .75rem; }
.link input { flex: 1; min-width: 0; min-height: 2.875rem; padding: .5rem .75rem; border: 1px solid var(--rule);
  border-radius: .5rem; background: var(--raised); color: var(--ink); font: .9375rem/1.4 ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
@media (max-width: 30rem) { .link { flex-direction: column; } }
`;

// Each copy button copies the field it names; disconnect buttons ask first.
const SCRIPT = `
for (const button of document.querySelectorAll("[data-copy]")) {
  const field = document.getElementById(button.dataset.copy);
  button.hidden = false;
  button.addEventListener("click", async () => {
    field.select();
    try {
      await navigator.clipboard.writeText(field.value);
      button.textContent = "Copied";
    } catch {
      // The browser refused: the link stays selected for the person to copy.
      button.textContent = "Copy failed";
    }
  });
}
for (const button of document.querySelectorAll("[data-confirm]")) {
  button.addEventListener("click", (event) => { if (!confirm(button.dataset.confirm)) event.preventDefault(); });
}`;

/** The mark beside the name: three level bars, as on a sound meter. */
const MARK = `<svg viewBox="0 0 32 32" aria-hidden="true"><rect x="5" y="13" width="6" height="14" rx="2"/><rect x="13" y="5" width="6" height="22" rx="2"/><rect x="21" y="10" width="6" height="17" rx="2"/></svg>`;

export function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escape(title)} – youtube-codemode-mcp</title>
<link rel="icon" href="${ICON_PATH}" type="image/svg+xml">
<link rel="preload" href="${LATIN_FONT_PATH}" as="font" type="font/woff2" crossorigin>
<style>${STYLE}</style>
<body>
<header class="frame"><a class="wordmark" href="/">${MARK}youtube-codemode-mcp</a></header>
<main class="frame">
<h1>${escape(title)}</h1>
${body}
</main>
<footer class="frame"><nav aria-label="About this server"><a href="${PRIVACY_PATH}">Privacy policy</a><a href="${SOURCE_URL}">Source code</a></nav></footer>
<script>${SCRIPT}</script>
</body>
</html>`,
    { status, headers },
  );
}

/** A message at the top of a page: the result of what the person just did. */
export const notice = (kind: "ok" | "warn", message: string) =>
  `<div class="notice ${kind}" role="${kind === "ok" ? "status" : "alert"}"><p>${escape(message)}</p></div>`;

/** What an AI assistant can do with a connected channel, the same words wherever access is asked or explained. */
export const ACCESS = `<div class="access">
<div><h3>Read</h3><p>Channel and video details, analytics and revenue, bulk reports.</p></div>
<div><h3>Change</h3><p>Upload and edit videos, thumbnails and captions. Edit playlists and channel details. Reply to and moderate comments.</p></div>
</div>`;

/** A redirect that carries the cookies a Better Auth call set. */
export function redirect(location: string, headers = new Headers()): Response {
  headers.set("Location", location);
  return new Response(null, { status: 302, headers });
}

/** The fields of a submitted form, or null when the body is not a form. */
export async function formOf(request: Request): Promise<FormData | null> {
  try {
    return await request.formData();
  } catch (error) {
    // The runtime throws a TypeError for a missing or wrong Content-Type and for a malformed body.
    if (error instanceof TypeError) return null;
    throw error;
  }
}

export const notAForm = () => page("Bad request", "<p>The request carried no form.</p>", 400);

/** The page for a form that another site sent here. */
export const refused = (headers?: Headers) =>
  page("Form refused", "<p>The form came from another site. Open this page on this server and send it again.</p>", 403, headers);

/**
 * Whether a form was sent from a page of this server. Browsers name the page's
 * origin in the Origin header of every POST, so a form on another site that
 * posts here is refused even when the browser would send the owner's cookies.
 */
export const fromThisSite = (request: Request, origin: string) => request.headers.get("Origin") === origin;
