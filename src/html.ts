/** Escapes text for HTML element content and quoted attribute values. */
export const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; }
  button { font: inherit; padding: .5rem 1rem; margin-right: .5rem; }
  .warn { color: #a40; }
</style>
<h1>${escape(title)}</h1>
${body}
</html>`,
    { status, headers },
  );
}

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

/**
 * Whether a form was sent from a page of this server. Browsers name the page's
 * origin in the Origin header of every POST, so a form on another site that
 * posts here is refused even when the browser would send the owner's cookies.
 */
export const fromThisSite = (request: Request, origin: string) => request.headers.get("Origin") === origin;
