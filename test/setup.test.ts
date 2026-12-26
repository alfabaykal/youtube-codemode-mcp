import { describe, expect, it } from "vitest";
import { GOOGLE_SCOPES, listConnections } from "../src/google.ts";
import { handleSetup, type SetupDeps } from "../src/setup.ts";
import {
  FakeGoogle,
  googleDeps,
  ManualClock,
  memoryChannels,
  memoryOnce,
  ownerAccount,
  SECOND_CHANNEL,
  type FakeAccount,
} from "./fakes.ts";

const ORIGIN = "https://example.com";

function setup() {
  const google = new FakeGoogle();
  const clock = new ManualClock(1_800_000_000);
  const channels = memoryChannels();
  /** Whether the browser in the test is the owner's, signed in. */
  const signedIn = { owner: true };
  const deps: SetupDeps = {
    google: googleDeps(channels, google, clock),
    once: memoryOnce(clock),
    isOwner: async () => signedIn.owner,
    origin: ORIGIN,
  };
  const handle = async (request: Request) => (await handleSetup(request, deps))!;
  const get = (path: string, cookie = "") => handle(new Request(ORIGIN + path, { headers: { cookie } }));
  const post = (form: Record<string, string>, origin = ORIGIN) =>
    handle(
      new Request(`${ORIGIN}/setup`, { method: "POST", headers: { Origin: origin }, body: new URLSearchParams(form) }),
    );
  /** Presses the connect button and returns what the browser holds on its way to Google. */
  const begin = async () => {
    const response = await post({ connect: "1" });
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get("Location")!);
    const cookie = response.headers.get("Set-Cookie")!.split(";")[0]!;
    return { target, cookie, state: target.searchParams.get("state")! };
  };
  /** The whole sign-in as `account`. */
  const signIn = async (account: FakeAccount) => {
    const { cookie, state } = await begin();
    return get(`/setup/callback?state=${state}&code=${google.signIn(account)}`, cookie);
  };
  const connected = () => listConnections(deps.google);
  const disconnect = (channelId: string, origin = ORIGIN) => post({ disconnect: channelId }, origin);
  return { google, clock, channels, signedIn, deps, get, post, begin, signIn, connected, disconnect };
}

describe("/setup", () => {
  it("leaves other paths to the rest of the server", async () => {
    const { deps } = setup();
    expect(await handleSetup(new Request(`${ORIGIN}/elsewhere`), deps)).toBeNull();
  });

  it("asks a visitor who is not the signed-in owner to sign in, and shows no channel", async () => {
    const { signedIn, signIn, get } = setup();
    await signIn(ownerAccount());
    signedIn.owner = false;
    const response = await get("/setup");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Sign in as the server's owner");
    expect(html).toContain('action="/sign-in"');
    expect(html).not.toContain("Example Channel");
  });

  it("says the channel is not connected yet", async () => {
    const { get } = setup();
    const response = await get("/setup");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("No channel is connected yet");
  });

  it("does not start a sign-in for a visitor who is not the owner", async () => {
    const { google, signedIn, post } = setup();
    signedIn.owner = false;
    const response = await post({ connect: "1" });
    expect(response.status).toBe(403);
    expect(response.headers.get("Location")).toBeNull();
    expect(google.requests).toEqual([]);
  });

  it("refuses a form sent from another site", async () => {
    const { google, post } = setup();
    const response = await post({ connect: "1" }, "https://attacker.example");
    expect(response.status).toBe(403);
    expect(response.headers.get("Location")).toBeNull();
    expect(google.requests).toEqual([]);
  });

  it("sends the owner to Google asking for access that lasts, to read and to change the channel", async () => {
    const { begin } = setup();
    const { target, state } = await begin();
    expect(target.origin + target.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(target.searchParams)).toEqual({
      client_id: "test-client-id",
      redirect_uri: `${ORIGIN}/setup/callback`,
      response_type: "code",
      scope: GOOGLE_SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent",
      state,
    });
    expect(GOOGLE_SCOPES).toEqual([
      "https://www.googleapis.com/auth/youtube.readonly",
      "https://www.googleapis.com/auth/yt-analytics.readonly",
      "https://www.googleapis.com/auth/yt-analytics-monetary.readonly",
      "https://www.googleapis.com/auth/youtube.force-ssl",
      "https://www.googleapis.com/auth/youtube.channel-memberships.creator",
    ]);
  });

  it("connects the channel when its owner signs in", async () => {
    const { get, signIn, connected } = setup();
    const response = await signIn(ownerAccount());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("The channel Example Channel is connected");
    expect(await connected()).toEqual([
      {
        channelId: "UC-owner",
        channelTitle: "Example Channel",
        handle: "@examplechannel",
        connectedAt: 1_800_000_000,
      },
    ]);
    expect(await (await get("/setup")).text()).toContain("@examplechannel, connected 15 Jan 2027");
  });

  it("does not store the Google tokens readably", async () => {
    const { channels, signIn } = setup();
    const account = ownerAccount();
    await signIn(account);
    const stored = JSON.stringify(await channels.get("UC-owner"));
    expect(stored).not.toContain(account.refreshToken);
    expect(stored).not.toContain("access-");
  });

  it("connects another channel beside the first, which stays first", async () => {
    const { clock, get, signIn, connected } = setup();
    await signIn(ownerAccount());
    clock.advance(60);
    const response = await signIn(ownerAccount({ channels: [SECOND_CHANNEL] }));
    expect(await response.text()).toContain("The channel Second Channel is connected");
    expect((await connected()).map((c) => c.channelId)).toEqual(["UC-owner", "UC-second"]);
    const html = await (await get("/setup")).text();
    expect(html).toContain("Example Channel");
    expect(html).toContain("Second Channel");
  });

  it("renews a channel signed in again without listing it twice or moving it", async () => {
    const { clock, signIn, connected } = setup();
    await signIn(ownerAccount());
    clock.advance(60);
    await signIn(ownerAccount({ channels: [SECOND_CHANNEL] }));
    clock.advance(60);
    await signIn(ownerAccount());
    expect((await connected()).map((c) => [c.channelId, c.connectedAt])).toEqual([
      ["UC-owner", 1_800_000_000],
      ["UC-second", 1_800_000_060],
    ]);
  });

  it("disconnects a channel: withdraws its access at Google and keeps the others", async () => {
    const { google, clock, signIn, connected, disconnect } = setup();
    const owner = ownerAccount();
    await signIn(owner);
    clock.advance(60);
    await signIn(ownerAccount({ channels: [SECOND_CHANNEL] }));
    const response = await disconnect("UC-owner");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("The channel Example Channel is disconnected");
    expect(html).not.toContain('value="UC-owner"');
    expect(google.revoked).toEqual([owner.refreshToken]);
    expect((await connected()).map((c) => c.channelId)).toEqual(["UC-second"]);
  });

  it("forgets a channel whose owner already withdrew access at Google", async () => {
    const { google, signIn, connected, disconnect } = setup();
    const owner = ownerAccount();
    await signIn(owner);
    google.revokeAccess(owner);
    expect((await disconnect("UC-owner")).status).toBe(200);
    expect(await connected()).toEqual([]);
  });

  it("keeps the channel when Google cannot be reached to withdraw access", async () => {
    const { google, signIn, connected, disconnect } = setup();
    await signIn(ownerAccount());
    google.down = true;
    const response = await disconnect("UC-owner");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("the channel stays connected");
    expect((await connected()).map((c) => c.channelId)).toEqual(["UC-owner"]);
  });

  it("does not disconnect for a visitor who is not the owner, or from another site", async () => {
    const { google, signedIn, signIn, connected, disconnect } = setup();
    await signIn(ownerAccount());
    const fromElsewhere = await disconnect("UC-owner", "https://attacker.example");
    signedIn.owner = false;
    const stranger = await disconnect("UC-owner");
    expect([fromElsewhere.status, stranger.status]).toEqual([403, 403]);
    expect(google.revoked).toEqual([]);
    expect((await connected()).map((c) => c.channelId)).toEqual(["UC-owner"]);
  });

  it("says so when asked to disconnect a channel that is not connected", async () => {
    const { disconnect } = setup();
    const response = await disconnect("UC-unknown");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("This channel is not connected");
  });

  it("refuses an account without a channel", async () => {
    const { google, signIn, connected } = setup();
    const response = await signIn(ownerAccount({ channels: [] }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("has no YouTube channel");
    expect(await connected()).toEqual([]);
    expect(google.revoked).toHaveLength(1);
  });

  it("refuses a sign-in where a permission was left unchecked", async () => {
    const { signIn, connected } = setup();
    const response = await signIn(ownerAccount({ scope: GOOGLE_SCOPES.slice(0, 2).join(" ") }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("All 5 permissions");
    expect(await connected()).toEqual([]);
  });

  it("rejects an answer that this browser did not ask for", async () => {
    const { google, get, begin, connected } = setup();
    const { state } = await begin();
    const code = google.signIn(ownerAccount());
    const withoutCookie = await get(`/setup/callback?state=${state}&code=${code}`);
    const madeUpState = await get(`/setup/callback?state=forged&code=${code}`, "__Host-setup-state=forged");
    expect([withoutCookie.status, madeUpState.status]).toEqual([400, 400]);
    expect(google.tokenRequests).toEqual([]);
    expect(await connected()).toEqual([]);
  });

  it("accepts an answer once", async () => {
    const { google, get, begin } = setup();
    const { cookie, state } = await begin();
    const first = await get(`/setup/callback?state=${state}&code=${google.signIn(ownerAccount())}`, cookie);
    const again = await get(`/setup/callback?state=${state}&code=${google.signIn(ownerAccount())}`, cookie);
    expect([first.status, again.status]).toEqual([200, 400]);
  });

  it("rejects an answer that comes after the sign-in expired", async () => {
    const { google, clock, get, begin, connected } = setup();
    const { cookie, state } = await begin();
    clock.advance(601);
    const response = await get(`/setup/callback?state=${state}&code=${google.signIn(ownerAccount())}`, cookie);
    expect(response.status).toBe(400);
    expect(await connected()).toEqual([]);
  });

  it("accepts an answer only in the owner's signed-in browser", async () => {
    const { google, signedIn, get, begin, connected } = setup();
    const { cookie, state } = await begin();
    signedIn.owner = false;
    const response = await get(`/setup/callback?state=${state}&code=${google.signIn(ownerAccount())}`, cookie);
    expect(response.status).toBe(403);
    expect(google.tokenRequests).toEqual([]);
    expect(await connected()).toEqual([]);
  });

  it("changes nothing when the owner cancels at Google", async () => {
    const { get, begin, connected } = setup();
    const { cookie, state } = await begin();
    const response = await get(`/setup/callback?state=${state}&error=access_denied`, cookie);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("the sign-in was cancelled");
    expect(await connected()).toEqual([]);
  });
});
