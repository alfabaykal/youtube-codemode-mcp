import { sizedBody } from "#platform";
import { isPublicHttps } from "./outbound.ts";

/**
 * Files on their way to YouTube, by Google's resumable upload protocol
 * (https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol).
 * A file streams from its link to Google and is never held in memory whole.
 */

/** What the code passes as `file`: a direct link to a file, or the file's text itself. */
export type UploadFile = { url: string } | { text: string };

/** Every upload method accepts it; Google tells the format from the file itself. */
export const UPLOAD_TYPE = "application/octet-stream";

/** Pauses before asking Google how much of a broken upload it has. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const MAX_RETRY_DELAY_MS = 30_000;
/** The upload is not over: more bytes are expected, or Google asks to resume later. */
const UNFINISHED = [308, 500, 502, 503, 504];

/** A failure the caller can act on. Its message is shown to the model. */
export class FileError extends Error {}

export interface UploadDeps {
  fetch: typeof fetch;
  wait: (milliseconds: number) => Promise<void>;
}

/** The part of a request's options that makes its body. */
export type RequestBody = Pick<RequestInit, "body"> & { headers?: Record<string, string> };

export interface OpenFile {
  /** In bytes. */
  size: number;
  /** The file's bytes from `offset` to its end. */
  from: (offset: number) => Promise<RequestBody>;
  /** Drops the connection to the file's server when nothing was read from it. */
  close: () => Promise<void>;
}

/** Why a fetch failed. Node says only "fetch failed" and keeps the reason in the cause. */
const reason = (error: unknown): string => {
  const { cause = error } = error instanceof Error ? error : {};
  return cause instanceof Error ? cause.message : String(cause);
};

const fileSize = (response: Response): number => {
  // An encoded body has another length than the file.
  const encoded = (response.headers.get("content-encoding") ?? "identity") !== "identity";
  const length = response.headers.get("content-length");
  return encoded || length === null ? NaN : Number(length);
};

/** Checks that `file` can be sent and says how large it is, before Google hears of it. */
export async function openFile(deps: UploadDeps, file: unknown): Promise<OpenFile> {
  const { url: link, text } = (file ?? {}) as { url?: unknown; text?: unknown };
  if (typeof text === "string" && link === undefined) {
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength === 0) throw new FileError("The file is empty.");
    return { size: bytes.byteLength, from: async (offset) => ({ body: bytes.subarray(offset) }), close: async () => {} };
  }
  if (typeof link !== "string" || text !== undefined) {
    throw new FileError('file must be { url: "https://..." }, a direct link to the file, or { text: "..." }, the file itself.');
  }
  if (!URL.canParse(link) || !isPublicHttps(new URL(link))) {
    throw new FileError(`The file's link must start with https:// and name a public host: "${link}".`);
  }

  const download = (headers: Record<string, string> = {}) =>
    deps.fetch(link, { headers: { "accept-encoding": "identity", ...headers }, redirect: "follow" });
  let opened: Response | null = await download().catch((error: unknown) => {
    throw new FileError(`Can't upload ${link}: its server can't be reached (${reason(error)}).`);
  });
  const size = fileSize(opened);
  const problem = !opened.ok
    ? `its server answered HTTP ${opened.status}`
    : (opened.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html")
      ? "the link opens a web page. Use a link that downloads the file itself, without a sign-in or a confirmation page"
      : !Number.isSafeInteger(size)
        ? "its server does not say how large the file is (no Content-Length header). Put the file on another host"
        : size === 0
          ? "the file is empty"
          : null;
  if (problem) {
    await opened.body?.cancel();
    throw new FileError(`Can't upload ${link}: ${problem}.`);
  }
  const etag = opened.headers.get("etag");

  return {
    size,
    from: async (offset) => {
      let part = opened;
      opened = null;
      if (!part) {
        part = await download({
          ...(offset > 0 ? { range: `bytes=${offset}-` } : {}),
          // With a changed file the server sends the whole of it, which is refused below.
          ...(offset > 0 && etag?.startsWith('"') ? { "if-range": etag } : {}),
        });
        if (part.status !== (offset > 0 ? 206 : 200) || fileSize(part) !== size - offset) {
          await part.body?.cancel();
          throw new FileError(
            `The upload of ${link} broke off after ${offset} of ${size} bytes, and the file's server can't continue from there. YouTube did not get the file.`,
          );
        }
      }
      return sizedBody(part.body!, size - offset);
    },
    close: async () => {
      await opened?.body?.cancel();
      opened = null;
    },
  };
}

/**
 * Sends the file to the upload session Google opened and returns Google's last
 * answer. After a broken connection or a 5xx it asks Google how much arrived
 * and sends the rest, so a file is never uploaded twice.
 */
export async function sendFile(
  deps: UploadDeps,
  session: string,
  authorization: () => Promise<string>,
  file: OpenFile,
): Promise<Response> {
  let failure = "";
  /** Null when the connection broke. */
  const put = async (headers: Record<string, string>, bytes?: () => Promise<RequestBody>): Promise<Response | null> => {
    const token = await authorization();
    try {
      const { headers: bodyHeaders, ...body } = (await bytes?.()) ?? {};
      return await deps.fetch(session, {
        ...body,
        method: "PUT",
        headers: { authorization: token, ...headers, ...bodyHeaders },
        // 308 is Google's "Resume Incomplete" here, not a redirect.
        redirect: "manual",
      });
    } catch (error) {
      if (error instanceof FileError) throw error;
      failure = reason(error);
      return null;
    }
  };

  let response = await put({ "content-type": UPLOAD_TYPE }, () => file.from(0));
  for (const delay of RETRY_DELAYS_MS) {
    if (response && !UNFINISHED.includes(response.status)) return response;
    const retryAfter = Number(response?.headers.get("retry-after") ?? 0) * 1000 || 0;
    await response?.body?.cancel();
    await deps.wait(Math.min(Math.max(delay, retryAfter), MAX_RETRY_DELAY_MS));

    response = await put({ "content-range": `bytes */${file.size}` });
    if (response?.status !== 308) continue;
    // "bytes=0-999999": the first million arrived. No header: nothing did.
    const last = /(\d+)$/.exec(response.headers.get("range") ?? "")?.[1];
    const received = last === undefined ? 0 : Number(last) + 1;
    if (received >= file.size) continue;
    await response.body?.cancel();
    response = await put(
      { "content-type": UPLOAD_TYPE, "content-range": `bytes ${received}-${file.size - 1}/${file.size}` },
      () => file.from(received),
    );
  }
  if (response && response.status !== 308) return response;
  await response?.body?.cancel();
  throw new FileError(
    `The upload broke off${failure ? ` (${failure})` : ""}. YouTube may still have the file: look at the channel before sending it again.`,
  );
}
