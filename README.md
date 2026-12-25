# youtube-codemode-mcp

The whole YouTube API in two MCP tools. Claude writes code against your channel's data instead of picking from a fixed menu of tools: it finds the methods it needs, then calls, pages, joins and sums them in one go.

A remote MCP server for Cloudflare Workers in the Code Mode style. You deploy it to your own Cloudflare account and connect it to your own channels: one or several. It reads channel and video details, analytics, revenue and bulk reports, and changes the channel when asked: uploads and edits videos, thumbnails and captions, edits playlists and channel details, replies to and moderates comments, runs live streams.

The server has the two tools of Cloudflare's own MCP server:

- `search`: Claude writes JavaScript that finds methods in the YouTube API description;
- `execute`: Claude writes JavaScript that calls those methods, to read or to change a channel, and returns the result.

The API description comes from Google's Discovery documents (YouTube Data v3, YouTube Analytics v2, YouTube Reporting v1) and is refreshed once a day. When YouTube adds a method or a parameter, `search` shows it without a new release of this server.

Everything runs in one Cloudflare Worker with one D1 database: the MCP endpoint at `/mcp`, the OAuth server Claude gets its token from, and the `/setup` page where the owner connects channels. Sign-in and the OAuth server are [Better Auth](https://www.better-auth.com/) with its MCP plugin.

## How access works

- **`execute` can change a channel.** One tool reads and writes, so it is marked as a tool that changes data and Claude can ask you before each call. If you choose "Always allow" for it in Claude, Claude changes the channel without asking. The server asks Google for five scopes: `youtube.readonly`, `yt-analytics.readonly`, `yt-analytics-monetary.readonly`, `youtube.force-ssl` (upload and edit videos, edit playlists, reply to and moderate comments) and `youtube.channel-memberships.creator` (list the channel's members). It sends requests only to the three YouTube APIs, and downloads a file to upload from the link Claude gives.
- **One owner.** The server belongs to the Google account in `OWNER_EMAIL`. Only that account can sign in, connect Claude and manage channels, and only once Google has verified its address. Anyone else is turned away before an account is created for them.
- **Each channel is connected by its owner.** YouTube gives analytics to the channel's owner only; manager permissions from YouTube Studio do not apply to the API. On `/setup` the server's owner starts a connection and the channel's owner picks their Google account at Google, or the server's owner sends them an invite link to do it in their own browser. Every channel connected there stays connected; Claude picks one per request and reads the first connected when it names none. Public details of any channel (channels, videos, playlists, comments) can be read without connecting it.
- **Claude connects through OAuth.** Adding the connector opens this server's sign-in page. The owner signs in with Google and allows the client on a page that names it. Claude gets a token for this server's `/mcp` only and renews it with a refresh token. A client registers itself (dynamic client registration) or is known by its metadata document (Client ID Metadata Document).
- **Claude's code runs in a sandbox.** It is a QuickJS interpreter with no network access. The Google token never enters the sandbox: the Worker sends the request itself.
- **Tokens are stored encrypted.** The Google tokens of connected channels are sealed with a key derived from `AUTH_SECRET`; Better Auth encrypts the owner's own sign-in tokens with the same secret.

To switch everything off, remove the app under [third-party access](https://myaccount.google.com/connections) in the owner's Google account. You can also remove the connector in Claude's settings.

## Uploading files

Claude passes a file to YouTube by link: a video, a thumbnail, captions, a channel banner, a watermark or a playlist image. The link has to download the file itself over https, without a sign-in or a confirmation page, and its server has to say how large the file is. Captions can also be sent as text that Claude wrote, such as a translation.

The file streams from its link to YouTube without being stored on the way. When the connection breaks, the server asks YouTube how much arrived and sends the rest, if the file's server can continue from the middle.

## What the API does not offer

YouTube has no API for some things in YouTube Studio, so this server can't do them: end screens and cards, community posts, the channel's name and profile picture, monetization settings.

## Limits

- One `execute` call sends at most 10 requests to YouTube.
- One YouTube response may be up to 2 MB, and a tool result is cut after 24,000 characters. In both cases Claude is told to ask for less.
- The YouTube Data API quota is 10,000 units a day by default. Most reads cost 1 unit, most writes 50, uploading captions 400. Searches and video uploads are counted apart, 100 of each a day ([quota costs](https://developers.google.com/youtube/v3/determine_quota_cost)).

### CPU limit on the free Workers plan

The server runs on the free Workers plan, which documents 10 ms of CPU time per request. Measured on a deployed prototype, `search` takes about 23 ms (up to 47 ms in 90% of calls), and `execute` with five requests about 10 ms. That `search` read a description of the GET methods only, about 400 KB; the description now holds every method and is about 540 KB, so `search` takes longer than measured. The requests pass because Cloudflare tolerates short overruns. That tolerance is not documented: after a burst of heavy requests the Worker gets error 1102 at 10–20 ms for a while.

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
npx wrangler deploy   # first time only: creates the D1 database
npm run deploy        # creates the tables, then deploys
```

Wrangler prints the Worker's address, like `https://youtube-codemode-mcp.<your-subdomain>.workers.dev`. The steps below call it `<worker>`. For every later update run `npm run deploy`: it applies new migrations first, then deploys the code. Wrangler finds the database by its name, so the database id it writes into `wrangler.jsonc` does not need to be committed.

### 2. Google Cloud project

1. Open [console.cloud.google.com](https://console.cloud.google.com/) and create a project.
2. Under APIs & Services > Library, enable three APIs: YouTube Data API v3, YouTube Analytics API, YouTube Reporting API.
3. Open Google Auth Platform and click Get started. Set an app name and your email, and choose the External audience.
4. In Clients, create a client of type Web application. Add two Authorized redirect URIs, not JavaScript origins: `<worker>/api/auth/callback/google` for the owner's sign-in and `<worker>/setup/callback` for connecting channels. Copy the Client ID and Client secret right away: Google shows the secret only once.
5. In Branding, set Application home page to `<worker>/` and Application privacy policy link to `<worker>/privacy`. The Worker serves both pages. Check that Authorized domains lists your `workers.dev` subdomain; Google adds it from the redirect URI. Save.
6. In Audience, click Publish app so the status becomes In production. In Testing status a channel connection stops working after 7 days. You do not need verification for an app that only you use. If Publish app stays disabled, add your account and each channel owner under Test users for now: sign-in then works, but channels have to be connected again every 7 days.

### 3. Secrets

```sh
npx wrangler secret put OWNER_EMAIL            # the Google account that owns this server
openssl rand -base64 32 | npx wrangler secret put AUTH_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID       # Client ID from step 2
npx wrangler secret put GOOGLE_CLIENT_SECRET   # Client secret from step 2
```

`AUTH_SECRET` signs sessions and tokens and seals the stored Google tokens. It must be at least 32 characters long. Changing it signs everyone out and disconnects every channel.

If you deployed with the button, set the same four secrets in the Cloudflare dashboard: your Worker > Settings > Variables and Secrets.

Upgrading from a version that asked for a password: delete the `OWNER_PASSWORD` and `CHANNEL_HANDLE` secrets and the two KV namespaces, then connect the channels and the Claude connector again.

### 4. Connect the channels

1. Open `<worker>/setup`, click "Sign in with Google" and choose the `OWNER_EMAIL` account.
2. Click "Connect a channel".
3. Choose the account that owns the channel. If the channel belongs to a Brand Account, Google offers to choose it.
4. Google warns that the app is not verified. Click Advanced and continue to the app.
5. Tick every permission. Without any one of them the server does not keep the connection.
6. The page says "The channel … is connected".

To add another channel, repeat steps 2–6 with its owner's account. If its owner is somewhere else, click "Create an invite link" and send them the link: they open it, sign in with their Google account and connect the channel, without signing in to the server. A link connects one channel and works for 24 hours; anyone who has it can use it. Connecting a channel again renews its access and keeps it in its place. To remove a channel, click Disconnect next to it on `/setup`: the server withdraws its access at Google and deletes the stored authorization.

A channel needs connecting again only if its owner removed the app's access or the server was not used for six months. In those cases `execute` says so.

### 5. Connector in Claude

In Claude: Settings > Connectors > Add custom connector. URL: `<worker>/mcp`. Click Connect; this server's sign-in page opens. Sign in with Google as the owner, check the client's name and the address it hands access to, and click Allow.

Then ask Claude: "how many views did my channel get in the last 28 days".

## Development

```sh
npm test            # tests in the Workers runtime, with Google replaced by a fake
npm run typecheck
npm run deploy
```

For `wrangler dev`, copy `.dev.vars.example` to `.dev.vars`, fill it in, and create the local tables with `npx wrangler d1 migrations apply DB --local`.

The pages share one frame in `src/html.ts`. The Worker serves their font and icon itself (`src/static.ts`), so the pages look the same wherever the server runs.

The tables come from Better Auth's schema and the plugin in `src/store.ts`. After changing either, write the next migration with `npm run db:generate -- --output migrations/0002_<what-changed>.sql`: it compares the schema with the migrations already in `migrations/` and writes only what is missing.

## License

MIT, see [LICENSE](LICENSE). The font in `src/fonts/` is Fira Sans Condensed under the SIL Open Font License, see [OFL.txt](src/fonts/OFL.txt).
