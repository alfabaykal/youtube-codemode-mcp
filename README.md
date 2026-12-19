# youtube-codemode-mcp

The whole YouTube API in two MCP tools. Claude writes code against your channel's data instead of picking from a fixed menu of tools: it finds the methods it needs, then calls, pages, joins and sums them in one go.

A remote MCP server for Cloudflare Workers in the Code Mode style. You deploy it to your own Cloudflare account and connect it to your own channels: one or several. It reads channel and video details, analytics, revenue and bulk reports, and cannot change anything on a channel.

The server has two tools, like Cloudflare's own MCP server:

- `search`: Claude writes JavaScript that finds methods in the YouTube API description;
- `execute`: Claude writes JavaScript that calls those methods and returns the result.

The API description comes from Google's Discovery documents (YouTube Data v3, YouTube Analytics v2, YouTube Reporting v1) and is refreshed once a day. When YouTube adds a method or a parameter, `search` shows it without a new release of this server.

Everything runs in one Cloudflare Worker: the MCP endpoint at `/mcp`, the OAuth server Claude gets its token from, and the `/setup` page where each channel's owner signs in.

## How access works

- **Read-only.** The server asks Google for three scopes, all read-only: `youtube.readonly`, `yt-analytics.readonly`, `yt-analytics-monetary.readonly`. It sends only GET requests, and only to the three YouTube APIs. It cannot upload, edit or delete anything.
- **The channel owner signs in.** YouTube gives analytics to the channel's owner only; manager permissions from YouTube Studio do not apply to the API. Each channel's owner signs in with Google once, on `/setup`. Every channel signed in there stays connected; Claude picks one per request and reads the first connected when it names none. Public details of any channel (channels, videos, playlists, comments) can be read without connecting it.
- **Claude connects with a password.** Connecting the connector opens a page that asks for `OWNER_PASSWORD`. The same password protects `/setup`.
- **Claude's code runs in a sandbox.** It is a QuickJS interpreter with no network access. The Google token never enters the sandbox: the Worker sends the request itself.
- **The Google token is stored encrypted** in KV, with a key derived from `GOOGLE_CLIENT_SECRET`.

To switch everything off, remove the app under [third-party access](https://myaccount.google.com/connections) in the owner's Google account. You can also remove the connector in Claude's settings.

## Limits

- One `execute` call sends at most 10 requests to YouTube.
- One YouTube response may be up to 2 MB, and a tool result is cut after 24,000 characters. In both cases Claude is told to ask for less.
- The YouTube Data API quota is 10,000 units a day by default; a read request costs 1 unit.

### CPU limit on the free Workers plan

The server runs on the free Workers plan, which documents 10 ms of CPU time per request. Measured on a deployed prototype, `search` takes about 23 ms (up to 47 ms in 90% of calls), and `execute` with five requests about 10 ms. The requests pass because Cloudflare tolerates short overruns. That tolerance is not documented: after a burst of heavy requests the Worker gets error 1102 at 10–20 ms for a while.

If error 1102 gets in the way, the Workers Paid plan removes the problem (30 seconds of CPU). On that plan the sandbox is better replaced with Dynamic Workers, which Cloudflare's own server uses. All sandbox code is in `src/sandbox.ts`; the rest of the server does not depend on QuickJS.

## Setup

You need a Cloudflare account, a Google account, and Node.js 22+ for the command-line path.

### 1. Deploy the Worker

Either click the button:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/alfabaykal/youtube-codemode-mcp)

or use the command line:

```sh
git clone https://github.com/alfabaykal/youtube-codemode-mcp
cd youtube-codemode-mcp
npm install
npx wrangler login
npx wrangler deploy
```

Wrangler creates the two KV namespaces in your account and prints the Worker's address, like `https://youtube-codemode-mcp.<your-subdomain>.workers.dev`. The steps below call it `<worker>`.

### 2. Google Cloud project

1. Open [console.cloud.google.com](https://console.cloud.google.com/) and create a project.
2. Under APIs & Services > Library, enable three APIs: YouTube Data API v3, YouTube Analytics API, YouTube Reporting API.
3. Open Google Auth Platform and click Get started. Set an app name and your email, and choose the External audience.
4. In Clients, create a client of type Web application. Add `<worker>/setup/callback` to Authorized redirect URIs, not to JavaScript origins. Copy the Client ID and Client secret right away: Google shows the secret only once.
5. In Branding, set Application home page to `<worker>/` and Application privacy policy link to `<worker>/privacy`. The Worker serves both pages. Check that Authorized domains lists your `workers.dev` subdomain; Google adds it from the redirect URI. Save.
6. In Audience, click Publish app so the status becomes In production. In Testing status the sign-in stops working after 7 days. You do not need verification for an app that only you use. If Publish app stays disabled, add the channel owner under Test users for now: the sign-in then works, but has to be repeated every 7 days.

### 3. Secrets

```sh
npx wrangler secret put GOOGLE_CLIENT_ID       # Client ID from step 2
npx wrangler secret put GOOGLE_CLIENT_SECRET   # Client secret from step 2
openssl rand -base64 33                        # prints a new password
npx wrangler secret put OWNER_PASSWORD         # paste that password
```

Keep the password in a password manager: `/setup` and the Claude connector both ask for it. It must be at least 24 characters long.

If you deployed with the button, set the same three secrets in the Cloudflare dashboard: your Worker > Settings > Variables and Secrets.

Optional: `npx wrangler secret put CHANNEL_HANDLE` with a value like `@mychannel`, or several handles separated by commas (`@one, @two`), makes the server accept only those channels' owners. Without it, the server connects the channel of whoever signs in on `/setup` with the owner password.

### 4. Sign in as each channel's owner

1. Open `<worker>/setup`, enter the owner password and click "Sign in with Google".
2. Choose the account that owns the channel. If the channel belongs to a Brand Account, Google offers to choose it.
3. Google warns that the app is not verified. Click Advanced and continue to the app.
4. Tick all three permissions. Without any one of them the server does not keep the sign-in.
5. The page says "Done: the channel … is connected".

To add another channel, its owner repeats these steps. Signing in again with a connected channel renews its access and keeps it in its place. To remove a channel, enter the owner password on `/setup` and click Disconnect next to it: the server withdraws its access at Google and deletes the stored authorization.

You sign in again only if you removed the app's access or the server was not used for six months. In those cases `execute` says that a new sign-in is needed.

### 5. Connector in Claude

In Claude: Settings > Connectors > Add custom connector. URL: `<worker>/mcp`. Click Connect; a page titled "Connect to YouTube" opens. Enter the owner password and click Allow.

Then ask Claude: "how many views did my channel get in the last 28 days".

## Development

```sh
npm test            # tests in the Workers runtime, with Google replaced by a fake
npm run typecheck
npm run deploy
```

For `wrangler dev`, copy `.dev.vars.example` to `.dev.vars` and fill it in.

## License

MIT, see [LICENSE](LICENSE).
