import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { GOOGLE_SCOPES, listConnections } from "../src/google";
import { handleSetup, type SetupDeps } from "../src/setup";
import {
  FakeGoogle,
  googleDeps,
  isolatedKv,
  ManualClock,
  ownerAccount,
  SECOND_CHANNEL,
  type FakeAccount,
} from "./fakes";

const ORIGIN = "https://example.com";
const PASSWORD = "test-owner-password-0123456789";

function setup(overrides: Partial<SetupDeps> = {}) {
  const google = new FakeGoogle();
  const clock = new ManualClock(1_800_000_000);
  const deps: SetupDeps = {
    google: googleDeps(isolatedKv(env.DATA_KV), google, clock),
    ownerPassword: PASSWORD,
    ...overrides,
  };
  const get = (path: string, cookie = "") =>
    handleSetup(new Request(ORIGIN + path, { headers: { cookie } }), deps);
  const submit = (password: string) =>
    handleSetup(
      new Request(`${ORIGIN}/setup`, { method: "POST", body: new URLSearchParams({ password }) }),
      deps,
    );
  /** Enters the password and returns what the browser holds on its way to Google. */
  const begin = async () => {
    const response = await submit(PASSWORD);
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
  const disconnect = (channelId: string, password = PASSWORD) =>
    handleSetup(
      new Request(`${ORIGIN}/setup`, {
        method: "POST",
        body: new URLSearchParams({ password, disconnect: channelId }),
      }),
      deps,
    );
  return { google, clock, deps, get, submit, begin, signIn, connected, disconnect };
}

describe("/setup", () => {
  it("says the channel is not connected yet", async () => {
    const { get } = setup();
    const response = await get("/setup");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("No channel is connected yet");
  });

  it("does not start a sign-in without the owner password", async () => {
    const { google, submit } = setup();
    const response = await submit("not-the-owner-password-0000000");
    expect(response.status).toBe(403);
    expect(response.headers.get("Location")).toBeNull();
    expect(google.requests).toEqual([]);
  });

  it("sends the owner to Google asking for read-only access that lasts", async () => {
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
    expect(GOOGLE_SCOPES.every((scope) => scope.endsWith("readonly"))).toBe(true);
  });

  it("connects the channel when its owner signs in", async () => {
    const { get, signIn, connected } = setup();
    const response = await signIn(ownerAccount());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("the channel Example Channel is connected");
    expect(await connected()).toEqual([
      {
        channelId: "UC-owner",
        channelTitle: "Example Channel",
        handle: "@examplechannel",
        connectedAt: 1_800_000_000,
      },
    ]);
    expect(await (await get("/setup")).text()).toContain("@examplechannel, since 2027-01-15");
  });

  it("does not store the refresh token readably", async () => {
    const { deps, signIn } = setup();
    const account = ownerAccount();
    await signIn(account);
    const { value, metadata } = await deps.google.kv.getWithMetadata("google:channel:UC-owner", "arrayBuffer");
    expect(new TextDecoder().decode(value!)).not.toContain(account.refreshToken);
    expect(JSON.stringify(metadata)).not.toContain(account.refreshToken);
  });

  it("connects another channel beside the first, which stays first", async () => {
    const { clock, get, signIn, connected } = setup();
    await signIn(ownerAccount());
    clock.advance(60);
    const response = await signIn(ownerAccount({ channels: [SECOND_CHANNEL] }));
    expect(await response.text()).toContain("the channel Second Channel is connected");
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

  it("keeps the channel a single-channel version stored", async () => {
    const { deps, signIn, connected } = setup();
    await signIn(ownerAccount());
    // How the earlier version stored its one channel: under google:connection.
    const kv = deps.google.kv;
    await kv.put("google:connection", (await kv.get("google:channel:UC-owner", "arrayBuffer"))!);
    await kv.delete("google:channel:UC-owner");
    expect((await connected()).map((c) => c.channelId)).toEqual(["UC-owner"]);
    expect(await kv.get("google:connection")).toBeNull();
    expect(await kv.get("google:channel:UC-owner")).not.toBeNull();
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
    expect(html).toContain("the channel Example Channel is disconnected");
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

  it("does not disconnect without the owner password", async () => {
    const { google, signIn, connected, disconnect } = setup();
    await signIn(ownerAccount());
    const response = await disconnect("UC-owner", "not-the-owner-password-0000000");
    expect(response.status).toBe(403);
    expect(google.revoked).toEqual([]);
    expect((await connected()).map((c) => c.channelId)).toEqual(["UC-owner"]);
  });

  it("says so when asked to disconnect a channel that is not connected", async () => {
    const { disconnect } = setup();
    const response = await disconnect("UC-unknown");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("This channel is not connected");
  });

  it("puts the sign-in button before the disconnect buttons, so Enter never disconnects", async () => {
    const { get, signIn } = setup();
    await signIn(ownerAccount());
    const html = await (await get("/setup")).text();
    const buttons = [...html.matchAll(/<button[^>]*>/g)].map((match) => match[0]);
    expect(buttons[0]).toBe("<button>");
    expect(buttons.slice(1).every((button) => button.includes('form="setup" name="disconnect"'))).toBe(true);
    expect(html).toContain('<form method="post" id="setup">');
  });

  it("refuses an account without a channel", async () => {
    const { signIn, connected } = setup();
    const response = await signIn(ownerAccount({ channels: [] }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("has no YouTube channel");
    expect(await connected()).toEqual([]);
  });

  it("with handles configured, accepts their owners and refuses any other", async () => {
    const { google, get, signIn, connected } = setup({ channelHandles: ["@ExampleChannel", "@secondchannel"] });
    expect(await (await get("/setup")).text()).toContain("only the owners of @ExampleChannel, @secondchannel");
    await signIn(ownerAccount());
    await signIn(ownerAccount({ channels: [SECOND_CHANNEL] }));
    const stranger = ownerAccount({ channels: [{ id: "UC-other", title: "Other", customUrl: "@other" }] });
    const response = await signIn(stranger);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("does not own any of the channels @ExampleChannel, @secondchannel");
    expect((await connected()).map((c) => c.channelId)).toEqual(["UC-owner", "UC-second"]);
    expect(google.revoked).toHaveLength(1);
  });

  it("refuses a sign-in where a permission was left unchecked", async () => {
    const { signIn, connected } = setup();
    const response = await signIn(ownerAccount({ scope: GOOGLE_SCOPES.slice(0, 2).join(" ") }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("All three permissions");
    expect(await connected()).toEqual([]);
  });

  it("rejects an answer that this browser did not ask for", async () => {
    const { google, get, begin, connected } = setup();
    const { state } = await begin();
    const code = google.signIn(ownerAccount());
    const withoutCookie = await get(`/setup/callback?state=${state}&code=${code}`);
    const madeUpState = await get(
      `/setup/callback?state=forged&code=${code}`,
      "__Host-setup-state=forged",
    );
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

  it("changes nothing when the owner cancels at Google", async () => {
    const { get, begin, connected } = setup();
    const { cookie, state } = await begin();
    const response = await get(`/setup/callback?state=${state}&error=access_denied`, cookie);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("the sign-in was cancelled");
    expect(await connected()).toEqual([]);
  });

  it("names the secrets that are missing", async () => {
    const { deps } = setup();
    const response = await handleSetup(new Request(`${ORIGIN}/setup`), {
      ...deps,
      google: { ...deps.google, clientSecret: "" },
      ownerPassword: "short",
    });
    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).toContain("GOOGLE_CLIENT_SECRET");
    expect(html).toContain("OWNER_PASSWORD");
  });
});
