import { ACCESS, GOOGLE_PERMISSIONS_URL, PRIVACY_PATH, page } from "./html";

/**
 * The home page and the privacy policy of this server. Google asks for both
 * before an OAuth app can be published, and wants them on the domain the app
 * redirects to, so the Worker serves them itself. They describe whichever
 * deployment serves them and name no person or account.
 */

export const HOME_PATH = "/";

const GOOGLE_PRIVACY_URL = "https://policies.google.com/privacy";
const YOUTUBE_TERMS_URL = "https://www.youtube.com/t/terms";

function home(): Response {
  return page(
    "YouTube channels for your AI assistant",
    `<p class="lead">A remote MCP server that lets an AI assistant such as Claude read the YouTube channels connected to it and change them when you ask.</p>
${ACCESS}
<h2>Tools</h2>
<dl class="facts">
<dt><code>search</code></dt><dd>Finds methods in the description of the YouTube Data, Analytics and Reporting APIs.</dd>
<dt><code>execute</code></dt><dd>Calls those methods on behalf of the channel's owner, to read or to change the channel. It is marked as a tool that changes data, so the assistant can ask you before each call.</dd>
</dl>
<h2>Who can use it</h2>
<p>The person who deployed this server, for their own channels. They sign in with Google and connect channels, or send another channel's owner a one-time invite link to connect theirs. Nobody else can sign in.</p>
<p class="actions"><a class="button secondary" href="/setup">Manage channels</a></p>`,
  );
}

function privacy(): Response {
  return page(
    "Privacy policy",
    `<p>This policy covers this deployment of youtube-codemode-mcp, a server run by the person who deployed it on their own Cloudflare account. It uses YouTube API Services. By connecting a channel you agree to the <a href="${YOUTUBE_TERMS_URL}">YouTube Terms of Service</a>, and Google handles your data under the <a href="${GOOGLE_PRIVACY_URL}">Google Privacy Policy</a>.</p>

<h2>What the server accesses</h2>
<p>With the permission of each connected channel's owner, the server reads that channel's data from the YouTube Data, YouTube Analytics and YouTube Reporting APIs: channel and video details, analytics reports, revenue reports, bulk reports and the channel's members. With the same permission it can change the channel in every way those APIs allow: upload, edit and delete videos, thumbnails and captions, edit playlists and channel details, reply to and moderate comments, run live streams, create bulk report jobs.</p>

<h2>When it reads or changes data</h2>
<p>Only when an AI assistant asks for it, and only an assistant the deployer allowed after signing in with their Google account. Each answer goes to that assistant and is not kept on the server. To upload a file, the server downloads it from the link the assistant gives, passes it on to YouTube and keeps no copy.</p>

<h2>What the server stores</h2>
<p>Everything below is kept in the deployer's Cloudflare D1 database.</p>
<ul>
  <li>The deployer's Google account: email address, name and profile picture, their sign-in sessions, and the tokens of their Google sign-in, encrypted. The server uses them only to let the deployer in.</li>
  <li>The Google authorization of each connected channel's owner (a refresh token and a short-lived access token), encrypted.</li>
  <li>Each connected channel's ID, title and handle and the date it was connected.</li>
  <li>The registrations and tokens of the AI assistants the deployer allowed.</li>
  <li>For one minute, how many sign-in requests came from each IP address, to limit abuse.</li>
  <li>A copy of Google's public API description, refreshed daily.</li>
</ul>
<p>It stores no channel analytics, video data or other YouTube data.</p>

<h2>Sharing</h2>
<p>The server sends the channel's data only to the AI assistant that requested it, and that assistant's own privacy policy applies to it. The server shares nothing with anyone else and does not use the data for advertising.</p>

<h2>Withdrawing access and deleting data</h2>
<p>The channel owner can withdraw the server's access at any time in their Google account's <a href="${GOOGLE_PERMISSIONS_URL}">third-party connections</a>. The server then can no longer read that channel's private data, such as analytics and revenue. The stored authorization stops working at once. The deployer can disconnect a channel on the <a href="/setup">channels page</a>, which withdraws the access at Google and deletes that channel's stored authorization. Deleting the Worker and its D1 database in Cloudflare deletes everything listed above.</p>`,
  );
}

/** The response for a public page, or null when `request` is not for one. */
export function handlePage(request: Request): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const { pathname } = new URL(request.url);
  if (pathname === HOME_PATH) return home();
  if (pathname === PRIVACY_PATH) return privacy();
  return null;
}
