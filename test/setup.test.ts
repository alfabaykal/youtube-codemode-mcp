import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { GOOGLE_SCOPES, getConnection } from "../src/google";
import { handleSetup, type SetupDeps } from "../src/setup";
import { FakeGoogle, googleDeps, isolatedKv, ManualClock, ownerAccount, type FakeAccount } from "./fakes";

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
  return { google, deps, get, submit, begin, signIn };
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
    const { deps, get, signIn } = setup();
    const response = await signIn(ownerAccount());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("the channel Example Channel is connected");
    expect(await getConnection(deps.google)).toEqual({
      channelId: "UC-owner",
      channelTitle: "Example Channel",
      connectedAt: 1_800_000_000,
    });
    expect(await (await get("/setup")).text()).toContain("connected since 2027-01-15");
  });

  it("does not store the refresh token readably", async () => {
    const { deps, signIn } = setup();
    const account = ownerAccount();
    await signIn(account);
    const stored = new TextDecoder().decode(
      (await deps.google.kv.get("google:connection", "arrayBuffer"))!,
    );
    expect(stored).not.toContain(account.refreshToken);
  });

  it("connects whichever channel signs in when no handle is configured", async () => {
    const { deps, signIn } = setup();
    const other = ownerAccount({ channels: [{ id: "UC-other", title: "Other", customUrl: "@other" }] });
    expect((await signIn(other)).status).toBe(200);
    expect(await getConnection(deps.google)).toMatchObject({ channelId: "UC-other" });
  });

  it("refuses an account without a channel", async () => {
    const { deps, signIn } = setup();
    const response = await signIn(ownerAccount({ channels: [] }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("has no YouTube channel");
    expect(await getConnection(deps.google)).toBeNull();
  });

  it("with a handle configured, refuses another channel's owner and keeps the connected one", async () => {
    const { google, deps, get, signIn } = setup({ channelHandle: "@ExampleChannel" });
    expect(await (await get("/setup")).text()).toContain("only the owner of @ExampleChannel");
    await signIn(ownerAccount());
    const stranger = ownerAccount({ channels: [{ id: "UC-other", title: "Other", customUrl: "@other" }] });
    const response = await signIn(stranger);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("does not own the channel @ExampleChannel");
    expect(await getConnection(deps.google)).toMatchObject({ channelId: "UC-owner" });
    expect(google.revoked).toHaveLength(1);
  });

  it("refuses a sign-in where a permission was left unchecked", async () => {
    const { deps, signIn } = setup();
    const response = await signIn(ownerAccount({ scope: GOOGLE_SCOPES.slice(0, 2).join(" ") }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("All three permissions");
    expect(await getConnection(deps.google)).toBeNull();
  });

  it("rejects an answer that this browser did not ask for", async () => {
    const { google, deps, get, begin } = setup();
    const { state } = await begin();
    const code = google.signIn(ownerAccount());
    const withoutCookie = await get(`/setup/callback?state=${state}&code=${code}`);
    const madeUpState = await get(
      `/setup/callback?state=forged&code=${code}`,
      "__Host-setup-state=forged",
    );
    expect([withoutCookie.status, madeUpState.status]).toEqual([400, 400]);
    expect(google.tokenRequests).toEqual([]);
    expect(await getConnection(deps.google)).toBeNull();
  });

  it("accepts an answer once", async () => {
    const { google, get, begin } = setup();
    const { cookie, state } = await begin();
    const first = await get(`/setup/callback?state=${state}&code=${google.signIn(ownerAccount())}`, cookie);
    const again = await get(`/setup/callback?state=${state}&code=${google.signIn(ownerAccount())}`, cookie);
    expect([first.status, again.status]).toEqual([200, 400]);
  });

  it("changes nothing when the owner cancels at Google", async () => {
    const { deps, get, begin } = setup();
    const { cookie, state } = await begin();
    const response = await get(`/setup/callback?state=${state}&error=access_denied`, cookie);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("the sign-in was cancelled");
    expect(await getConnection(deps.google)).toBeNull();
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
