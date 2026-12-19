import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DiscoveryError } from "./discovery";
import { GoogleError, type Access, type ApiRequest, type Connection } from "./google";
import { runInSandbox, SandboxError } from "./sandbox";

export interface ToolDeps {
  /** The API description as JSON text, see loadSpec. */
  loadSpec: () => Promise<string>;
  /** The connected channels, the first connected first, see listConnections. */
  connections: () => Promise<Connection[]>;
  /** A request to a YouTube API as the owner of one of `connections`, see apiRequest. */
  request: (connections: Connection[], request: ApiRequest, access: Access) => Promise<string>;
}

/** Requests one execute or change call may send. Each costs CPU time, which the free Workers plan keeps short. */
export const MAX_REQUESTS_PER_CALL = 10;

/** About 6,000 tokens: a larger result would crowd the conversation. */
export const MAX_RESULT_CHARS = 24_000;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const fail = (message: string): ToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

function ok(json: string | undefined): ToolResult {
  let text = json ?? "undefined";
  if (text.length > MAX_RESULT_CHARS) {
    text =
      text.slice(0, MAX_RESULT_CHARS) +
      `\n\n[Cut: the result is ${text.length} characters, the first ${MAX_RESULT_CHARS} are shown. ` +
      "Return less: filter, pick fields, or page.]";
  }
  return { content: [{ type: "text", text }] };
}

/** Turns failures the model can act on into tool errors. Anything else is a bug and propagates. */
async function answer(run: () => Promise<string | undefined>): Promise<ToolResult> {
  try {
    return ok(await run());
  } catch (error) {
    if (error instanceof SandboxError || error instanceof DiscoveryError) return fail(error.message);
    throw error;
  }
}

const SEARCH_DESCRIPTION = `Searches the YouTube API description: every method of the three APIs. A method whose httpMethod is GET reads, and the execute tool calls it; any other changes the channel, and only the change tool calls it.

The code is a JavaScript function (it may be async); its return value is the result. It runs in a sandbox with one global and no network:

declare const spec: {
  youtube: DiscoveryDocument;          // YouTube Data API v3: channels, videos, playlists, comments, captions, search
  youtubeAnalytics: DiscoveryDocument; // YouTube Analytics API v2: reports.query (views, watch time, retention, traffic sources, revenue)
  youtubeReporting: DiscoveryDocument; // YouTube Reporting API v1: bulk report jobs and downloads
};

interface DiscoveryDocument {
  title: string; revision: string; documentationLink: string;
  rootUrl: string; servicePath: string;      // a method's URL is rootUrl + servicePath + method.path
  parameters: Record<string, Parameter>;     // query parameters every method accepts, e.g. fields
  resources: Record<string, Resource>;
  schemas: Record<string, Schema>;           // response shapes; { $ref: "Video" } points at schemas.Video
}
interface Resource { methods?: Record<string, Method>; resources?: Record<string, Resource> }
interface Method {
  id: string;            // e.g. "youtube.videos.list"
  httpMethod: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;          // e.g. "youtube/v3/videos"; {name} parts are path parameters
  description: string;
  parameters?: Record<string, Parameter>;
  parameterOrder?: string[];                 // the required parameters
  request?: { $ref: string };                // the body's schema
  response?: { $ref: string };
  scopes?: string[];
  supportsMediaDownload?: boolean;
  mediaUpload?: object;                      // the method takes a file, which this server cannot send
}
interface Parameter { type: string; location: "query" | "path"; required?: boolean; repeated?: boolean; description?: string; enum?: string[] }

The documents are large: return only what you need.

Examples:

// List every method
() => Object.entries(spec).flatMap(([api, doc]) => {
  const walk = (resources = {}) => Object.values(resources).flatMap((r) => [
    ...Object.values(r.methods ?? {}).map((m) => ({ api, id: m.id, path: m.path, description: m.description })),
    ...walk(r.resources),
  ]);
  return walk(doc.resources);
})

// One method with its parameters
() => spec.youtubeAnalytics.resources.reports.methods.query

// The methods that change something on a channel's videos
() => Object.values(spec.youtube.resources.videos.methods).filter((m) => m.httpMethod !== "GET").map((m) => ({ id: m.id, httpMethod: m.httpMethod, request: m.request }))

// A response schema
() => spec.youtube.schemas.VideoStatistics`;

const REQUEST_LIMIT = `At most ${MAX_REQUESTS_PER_CALL} requests per call. There is no other network access. "mine: true" and "ids: 'channel==MINE'" refer to the request's channel. Analytics and revenue exist only for connected channels; public details (channels, videos, playlists, comments) of any channel can be read through any of them.`;

const EXECUTE_DESCRIPTION = `Runs JavaScript that reads the data of the connected YouTube channels: channel and video details, analytics reports, revenue, bulk reports. It only reads: every request is a GET, and nothing on a channel changes. To change something, use the change tool. Find methods and their parameters with the search tool first.

The code is an async JavaScript function; its return value is the result. Do the filtering, paging and summing in the code and return only what you need: a long result is cut.

Available in the code:

// The connected channels, the first connected first.
declare const channels: { id: string; title: string; handle?: string }[];

declare const youtube: {
  // Resolves to the response body: parsed JSON, or a string for non-JSON bodies (CSV reports, captions).
  // A failed request throws an Error whose message holds the HTTP status and Google's error body.
  request(options: {
    api: "youtube" | "youtubeAnalytics" | "youtubeReporting";
    path: string;   // the method's path from the description, with {name} parts filled in: "youtube/v3/videos", "v2/reports"
    query?: Record<string, string | number | boolean | Array<string | number>>;
    channel?: string; // id or handle from channels: the request is sent as that channel's owner. Default: channels[0]
  }): Promise<any>;
};

${REQUEST_LIMIT}

Examples:

// The channel and its statistics
async () => (await youtube.request({ api: "youtube", path: "youtube/v3/channels", query: { part: "snippet,statistics,contentDetails", mine: true } })).items

// Views and watch time by day
async () => youtube.request({ api: "youtubeAnalytics", path: "v2/reports", query: {
  ids: "channel==MINE", startDate: "2026-11-01", endDate: "2026-11-30",
  metrics: "views,estimatedMinutesWatched,averageViewDuration", dimensions: "day", sort: "day" } })

// Views of every connected channel last month, one request per channel
async () => Promise.all(channels.map(async (channel) => ({
  channel: channel.title,
  report: (await youtube.request({ channel: channel.id, api: "youtubeAnalytics", path: "v2/reports", query: {
    ids: "channel==MINE", startDate: "2026-11-01", endDate: "2026-11-30", metrics: "views" } })).rows,
})))

// Titles of the latest uploads, two requests in one call
async () => {
  const [channel] = (await youtube.request({ api: "youtube", path: "youtube/v3/channels", query: { part: "contentDetails", mine: true } })).items;
  const uploads = await youtube.request({ api: "youtube", path: "youtube/v3/playlistItems", query: {
    part: "snippet", playlistId: channel.contentDetails.relatedPlaylists.uploads, maxResults: 50 } });
  return uploads.items.map((item) => ({ id: item.snippet.resourceId.videoId, title: item.snippet.title, published: item.snippet.publishedAt }));
}`;

const CHANGE_DESCRIPTION = `Runs JavaScript that changes the connected YouTube channels: updates videos and playlists, replies to and moderates comments, creates Reporting jobs, and anything else the API's POST, PUT, PATCH and DELETE methods do. Every call may change a channel for real, so make only the changes the user asked for. Read first with execute, and find methods, their parameters and body schemas with search.

The code is an async JavaScript function; its return value is the result. It has the same globals as in execute, and youtube.request takes two more options:

declare const youtube: {
  request(options: {
    api: "youtube" | "youtubeAnalytics" | "youtubeReporting";
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; // the method's httpMethod. Default: GET
    path: string;
    query?: Record<string, string | number | boolean | Array<string | number>>; // e.g. part: "snippet" for videos.update
    body?: object;   // sent as JSON, shaped like the method's request schema
    channel?: string;
  }): Promise<any>;  // the response body; null when Google answers with no body, as DELETE does
};

${REQUEST_LIMIT} The YouTube Data API allows 10,000 quota units a day: a read costs 1, most writes 50, uploading or updating captions 400 to 450. Methods with mediaUpload take a file, which this server cannot send.

Examples:

// Change a video's title, keeping the rest of its snippet: videos.update replaces the whole part
async () => {
  const [video] = (await youtube.request({ api: "youtube", path: "youtube/v3/videos", query: { part: "snippet", id: "VIDEO_ID" } })).items;
  video.snippet.title = "New title";
  return youtube.request({ api: "youtube", method: "PUT", path: "youtube/v3/videos", query: { part: "snippet" },
    body: { id: video.id, snippet: video.snippet } });
}

// Reply to a comment
async () => youtube.request({ api: "youtube", method: "POST", path: "youtube/v3/comments", query: { part: "snippet" },
  body: { snippet: { parentId: "COMMENT_ID", textOriginal: "Thank you!" } } })`;

/** Runs the code of execute or change, with `access` deciding which requests may go out. */
async function runRequests(deps: ToolDeps, code: string, access: Access): Promise<string | undefined> {
  let sent = 0;
  const connections = await deps.connections();
  const channels = connections.map(({ channelId, channelTitle, handle }) => ({
    id: channelId,
    title: channelTitle,
    ...(handle ? { handle } : {}),
  }));
  // A failure the code did not catch surfaces as a SandboxError with the same message.
  return runInSandbox(code, {
    globals: { channels: JSON.stringify(channels) },
    functions: {
      "youtube.request": async (options) => {
        if (++sent > MAX_REQUESTS_PER_CALL) {
          throw new GoogleError(
            `This call already sent ${MAX_REQUESTS_PER_CALL} requests, the limit for one call. Return what you have and continue in another call.`,
          );
        }
        return deps.request(connections, (options ?? {}) as ApiRequest, access);
      },
    },
  });
}

export function buildServer(deps: ToolDeps): McpServer {
  const server = new McpServer({ name: "youtube-codemode-mcp", version: "1.0.0" });

  server.registerTool(
    "search",
    {
      title: "Search the YouTube API description",
      description: SEARCH_DESCRIPTION,
      inputSchema: z.object({
        code: z.string().min(1).describe("JavaScript function that reads `spec` and returns the result"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ code }) =>
      answer(async () => runInSandbox(code, { globals: { spec: await deps.loadSpec() } })),
  );

  server.registerTool(
    "execute",
    {
      title: "Read YouTube channels' data",
      description: EXECUTE_DESCRIPTION,
      inputSchema: z.object({
        code: z.string().min(1).describe("Async JavaScript function that calls youtube.request() and returns the result"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ code }) => answer(() => runRequests(deps, code, "read")),
  );

  server.registerTool(
    "change",
    {
      title: "Change YouTube channels",
      description: CHANGE_DESCRIPTION,
      inputSchema: z.object({
        code: z.string().min(1).describe("Async JavaScript function that calls youtube.request() and returns the result"),
      }),
      // Not read-only, so MCP clients can ask the user before each call.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ code }) => answer(() => runRequests(deps, code, "write")),
  );

  return server;
}
