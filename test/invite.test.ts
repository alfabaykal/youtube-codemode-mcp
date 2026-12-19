import { describe, expect, it } from "vitest";
import { listConnections } from "../src/google";
import { handleInvite } from "../src/invite";
import { handleSetup, type SetupDeps } from "../src/setup";
import type { OnceStore } from "../src/store";
import {
  FakeGoogle,
  googleDeps,
  ManualClock,
  memoryChannels,
  memoryOnce,
  ownerAccount,
  SECOND_CHANNEL,
  type FakeAccount,
} from "./fakes";

const ORIGIN = "https://example.com";
const DAY = 24 * 60 * 60;

function setup() {
  const google = new FakeGoogle();
  const clock = new ManualClock(1_800_000_000);
  const once = memoryOnce(clock);
  /** Every id the server stored a one-time record under. */
  const storedIds: string[] = [];
  const recordingOnce: OnceStore = {
    ...once,
    create: (id, value, expiresAt) => {
      storedIds.push(id);
      return once.create(id, value, expiresAt);
    },
  };
  /** Whether the browser in the test is the owner's, signed in. */
  const signedIn = { owner: true };
  const deps: SetupDeps = {
    google: googleDeps(memoryChannels(), google, clock),
    once: recordingOnce,
    isOwner: async () => signedIn.owner,
    origin: ORIGIN,
  };
  const handle = async (request: Request) =>
    (await handleSetup(request, deps)) ?? (await handleInvite(request, deps, ORIGIN))!;
  const get = (url: string, cookie = "") => handle(new Request(new URL(url, ORIGIN), { headers: { cookie } }));
  const post = (url: string, form: Record<string, string> = {}, origin = ORIGIN) =>
    handle(
      new Request(new URL(url, ORIGIN), { method: "POST", headers: { Origin: origin }, body: new URLSearchParams(form) }),
    );

  /** The owner presses "Create an invite link" and copies it from the page. */
  const createLink = async () => {
    signedIn.owner = true;
    const response = await post("/setup", { invite: "1" });
    expect(response.status).toBe(200);
    const url = /value="(https:\/\/example\.com\/invite\/[^"]+)"/.exec(await response.text())?.[1];
    expect(url).toBeTruthy();
    signedIn.owner = false;
    return url!;
  };
  /** The invited author presses the button on the link's page; returns what their browser holds on its way to Google. */
  const startConnecting = async (link: string) => {
    const response = await post(link);
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get("Location")!);
    expect(target.origin).toBe("https://accounts.google.com");
    return { cookie: response.headers.get("Set-Cookie")!.split(";")[0]!, state: target.searchParams.get("state")! };
  };
  const comeBack = ({ cookie, state }: { cookie: string; state: string }, account: FakeAccount | null) =>
    get(`/setup/callback?state=${state}&${account ? `code=${google.signIn(account)}` : "error=access_denied"}`, cookie);
  const connectWith = async (link: string, account: FakeAccount) => comeBack(await startConnecting(link), account);
  const connected = async () => (await listConnections(deps.google)).map((connection) => connection.channelTitle);
  const author = (overrides: Partial<FakeAccount> = {}) =>
    ownerAccount({ email: "author@example.com", channels: [SECOND_CHANNEL], ...overrides });

  return { google, clock, signedIn, storedIds, get, post, createLink, startConnecting, comeBack, connectWith, connected, author };
}

describe("invite links", () => {
  it("leaves other paths to the rest of the server", async () => {
    const { google } = setup();
    expect(await handleInvite(new Request(`${ORIGIN}/elsewhere`), { google: {} as never, once: {} as never }, ORIGIN)).toBeNull();
    expect(google.requests).toEqual([]);
  });

  it("lets the owner create a link that names how long it works", async () => {
    const { post } = setup();
    const html = await (await post("/setup", { invite: "1" })).text();
    expect(html).toMatch(/value="https:\/\/example\.com\/invite\/[A-Za-z0-9_-]{43}"/);
    expect(html).toContain("works until 2027-01-16 08:00 UTC");
  });

  it("creates no link for a visitor who is not the owner", async () => {
    const { signedIn, post } = setup();
    signedIn.owner = false;
    const response = await post("/setup", { invite: "1" });
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("/invite/");
  });

  it("shows the invited author what connecting means, and keeps the link out of the Referer", async () => {
    const { get, createLink } = setup();
    const response = await get(await createLink());
    expect(response.status).toBe(200);
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    const html = await response.text();
    expect(html).toContain("change the channel through an AI assistant");
    expect(html).toContain("Sign in with Google and connect your channel");
  });

  it("connects the author's channel from their own browser, without signing in to the server", async () => {
    const { createLink, connectWith, connected, author } = setup();
    const response = await connectWith(await createLink(), author());
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Done: the channel Second Channel is connected");
    expect(await connected()).toEqual(["Second Channel"]);
  });

  it("does not show the author the other connected channels", async () => {
    const { signedIn, post, createLink, connectWith, author, comeBack } = setup();
    const owner = await post("/setup", { connect: "1" });
    await comeBack(
      { cookie: owner.headers.get("Set-Cookie")!.split(";")[0]!, state: new URL(owner.headers.get("Location")!).searchParams.get("state")! },
      ownerAccount(),
    );
    signedIn.owner = false;
    const html = await (await connectWith(await createLink(), author())).text();
    expect(html).not.toContain("Example Channel");
  });

  it("works once", async () => {
    const { get, post, createLink, connectWith, connected, author } = setup();
    const link = await createLink();
    await connectWith(link, author());
    expect((await get(link)).status).toBe(410);
    const again = await post(link);
    expect(again.status).toBe(410);
    expect(again.headers.get("Location")).toBeNull();
    expect(await connected()).toEqual(["Second Channel"]);
  });

  it("works for 24 hours", async () => {
    const { clock, get, createLink } = setup();
    const link = await createLink();
    clock.advance(DAY - 1);
    expect((await get(link)).status).toBe(200);
    clock.advance(1);
    const expired = await get(link);
    expect(expired.status).toBe(410);
    expect(await expired.text()).toContain("already used or has expired");
  });

  it("connects one channel when two sign-ins start from one link", async () => {
    const { createLink, startConnecting, comeBack, connected, author } = setup();
    const link = await createLink();
    const first = await startConnecting(link);
    const second = await startConnecting(link);
    const answers = await Promise.all([
      comeBack(first, author()),
      comeBack(second, author({ channels: [{ id: "UC-third", title: "Third Channel" }] })),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 410]);
    expect(await connected()).toHaveLength(1);
  });

  it("keeps working after the author cancels at Google", async () => {
    const { get, createLink, startConnecting, comeBack, connected } = setup();
    const link = await createLink();
    const cancelled = await comeBack(await startConnecting(link), null);
    expect(cancelled.status).toBe(400);
    expect(await cancelled.text()).toContain("the sign-in was cancelled");
    expect(await connected()).toEqual([]);
    expect((await get(link)).status).toBe(200);
  });

  it("keeps working after a sign-in the server could not keep", async () => {
    const { get, createLink, connectWith, connected, author } = setup();
    const link = await createLink();
    const refused = await connectWith(link, author({ scope: "https://www.googleapis.com/auth/youtube.readonly" }));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("Open the invite link again");
    expect((await get(link)).status).toBe(200);
    await connectWith(link, author());
    expect(await connected()).toEqual(["Second Channel"]);
  });

  it("refuses a link that was never created", async () => {
    const { google, get, post } = setup();
    expect((await get("/invite/made-up")).status).toBe(410);
    expect((await post("/invite/made-up")).status).toBe(410);
    expect(google.requests).toEqual([]);
  });

  it("refuses a form sent from another site", async () => {
    const { google, post, createLink } = setup();
    const response = await post(await createLink(), {}, "https://attacker.example");
    expect(response.status).toBe(403);
    expect(response.headers.get("Location")).toBeNull();
    expect(google.requests).toEqual([]);
  });

  it("does not store the link itself", async () => {
    const { storedIds, createLink } = setup();
    const token = new URL(await createLink()).pathname.split("/").pop()!;
    expect(storedIds).toHaveLength(1);
    expect(storedIds[0]).not.toContain(token);
  });
});
