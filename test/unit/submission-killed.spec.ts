// A proxy that is killed while it sends a mail: one the server had taken is
// filed at the next start, as the webmail tells people to look in Sent before
// they send it again. One the server hadn't confirmed stays a draft.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/smtp/submit.js", async (importOriginal) => ({ ...(await importOriginal<object>()), submit: vi.fn() }));
vi.mock("../../src/auth/storedLogin.js", async (importOriginal) => ({ ...(await importOriginal<object>()), storedLogin: () => ({ provider: { smtp: {} }, creds: {} }) }));

import type { ImapPool } from "../../src/imap/pool.js";
import { emailSubmissionSet, finishSendingInTime } from "../../src/jmap/methods/submission.js";
import { SIDE_RESPONSES } from "../../src/jmap/router.js";
import { listMailboxes, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { submit } from "../../src/smtp/submit.js";
import { fakeFolders } from "./fake-folders.js";

beforeEach(() => {
  resetMailboxListCache();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => vi.useRealTimers());

function setup(kind = "generic", ...capabilities: [string[]?]) {
  const f = fakeFolders(["Drafts", "Sent"], ...capabilities);
  const account = { ...f.ctx.account, kind, username: "u@x.test" };
  const ctx = { ...f.ctx, account };
  const draft = f.add("Drafts");
  const source = Buffer.from("From: u@x.test\r\nTo: b@x.test\r\nMessage-ID: <1@x.test>\r\nSubject: x\r\n\r\nx\r\n");
  Object.assign(ctx.client, { fetchOne: async () => ({ uid: 1, source }) });
  let isDown = false;
  const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => {
    if (isDown) throw new Error("connect ECONNREFUSED");
    return fn(ctx.client);
  } } as unknown as ImapPool;
  const sending = () => ctx.store.listSending().map((s) => [s.isTaken, s.after]);
  const where = () => ["Drafts", "Sent"].filter((name) => f.folders[name]!.messages.length > 0);
  /** A start of the proxy, and what ends it. */
  const start = async () => {
    const end = finishSendingInTime({ store: ctx.store, pool }, ctx.store.listSending());
    await later(0);
    return end;
  };
  const send = (more: object) => emailSubmissionSet({ accountId: String(account.id), create: { s: { emailId: draft } }, ...more } as never, { ...ctx, cfg: {} } as never);
  return { ...f, ctx, account, draft, pool, sending, where, start, send, setDown: (down: boolean) => (isDown = down) };
}
/** Lets `ms` pass, and what is waiting for the database and the fake server get done. */
const later = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const accepted = { accepted: ["b@x.test"], rejected: [], rejectedReplies: [], response: "250 ok" };

describe("a proxy that ends while it sends", () => {
  it("sends a conditional submission only once on overlapping and later retries", async () => {
    const f = setup();
    vi.mocked(submit).mockReset().mockResolvedValue(accepted as never);
    const ifInState = "sub-" + f.ctx.store.getState(f.account.id, "submission");
    const [first, retry] = await Promise.allSettled([f.send({ ifInState }), f.send({ ifInState })]);
    expect(first).toMatchObject({ status: "fulfilled", value: { notCreated: null } });
    expect(retry).toMatchObject({ status: "rejected", reason: { type: "stateMismatch" } });
    await expect(f.send({ ifInState })).rejects.toMatchObject({ type: "stateMismatch" });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("has written down what is left to do at each moment, and nothing afterwards", async () => {
    const f = setup();
    const patch = { mailboxIds: f.in("Sent"), "keywords/$draft": null };
    const seen: unknown[] = [];
    vi.mocked(submit).mockImplementation(async () => (seen.push(f.sending()), accepted as never));
    const { messageMove } = f.ctx.client;
    f.ctx.client.messageMove = (async (...a: Parameters<typeof messageMove>) => (seen.push(f.sending()), messageMove(...a))) as typeof messageMove;
    const res = await f.send({ onSuccessUpdateEmail: { "#s": patch } });
    expect(res.notCreated).toBeNull();
    expect(seen).toEqual([[[false, patch]], [[true, patch]]]);
    expect(f.sending()).toEqual([]);
    expect(f.where()).toEqual(["Sent"]);
    vi.mocked(submit).mockRejectedValue(new Error("550 no"));
    await f.send({ onSuccessDestroyEmail: ["#s"] });
    expect(f.sending()).toEqual([]);
  });

  it("files a mail the server had taken at the next start, or as soon as the mail server is up", async () => {
    const f = setup();
    const { store } = f.ctx;
    store.putSending(f.account.id, f.draft, true, { mailboxIds: f.in("Sent") });
    f.setDown(true);
    await f.start();
    await later(5_000);
    expect([f.where(), f.sending().length]).toEqual([["Drafts"], 1]);
    f.setDown(false);
    const state = store.getState(f.account.id, "email");
    await later(9_000);
    expect(f.where()).toEqual(["Drafts"]);
    await later(1_000);
    expect([f.where(), f.sending().length]).toEqual([["Sent"], 0]);
    expect(store.getState(f.account.id, "email")).toBeGreaterThan(state);
    // Filed before the proxy ended: nothing is left to do.
    store.putSending(f.account.id, f.emailId("Drafts", 99), true, { mailboxIds: f.in("Sent") });
    await f.start();
    expect([f.where(), f.sending().length]).toEqual([["Sent"], 0]);
  });

  it("copies a mail once at most on a server without MOVE that refuses to delete the draft", async () => {
    const f = setup("generic", ["UIDPLUS"]);
    f.ctx.store.putSending(f.account.id, f.draft, true, { mailboxIds: f.in("Sent") });
    f.setDown(true);
    f.server.refuseDelete = true;
    await f.start();
    // Not reached yet: that counts for nothing.
    expect(f.sending()).toHaveLength(1);
    f.setDown(false);
    for (let i = 0; i < 6; i++) await later(60_000);
    expect(f.folders.Sent!.messages).toHaveLength(1);
    expect(f.sending()).toEqual([]);
  });

  it("leaves a mail alone that is being sent now, and everything once the proxy stops", async () => {
    const f = setup();
    const { store } = f.ctx;
    const note = (at: number) => store.putSending(f.account.id, f.draft, true, { mailboxIds: f.in("Sent") }, at);
    note(Date.now() - 60_000);
    f.setDown(true);
    await f.start();
    // The person sends it again before the mail server lets the proxy in.
    note(Date.now());
    f.setDown(false);
    await later(60_000);
    expect([f.where(), f.sending().length]).toEqual([["Drafts"], 1]);
    f.setDown(true);
    finishSendingInTime({ store, pool: f.pool }, store.listSending())();
    await later(0);
    f.setDown(false);
    await later(60_000);
    expect([f.where(), f.sending().length]).toEqual([["Drafts"], 1]);
  });

  it("says that a mail is out also when the database fails then, but sends none it couldn't note", async () => {
    for (const [failing, isSent] of [[1, false], [2, true], [3, true]] as const) {
      const f = setup();
      vi.mocked(submit).mockReset().mockResolvedValue(accepted as never);
      let writes = 0;
      for (const name of ["putSending", "dropSending"] as const) {
        const write = f.ctx.store[name].bind(f.ctx.store) as (...a: unknown[]) => void;
        f.ctx.store[name] = ((...a: unknown[]) => {
          if (++writes === failing) throw new Error("database is locked");
          write(...a);
        }) as never;
      }
      const res = await f.send({ onSuccessUpdateEmail: { "#s": { mailboxIds: f.in("Sent") } } });
      expect([!!res.created, !!res.notCreated, vi.mocked(submit).mock.calls.length, f.where()], `write ${failing}`)
        .toEqual(isSent ? [true, false, 1, ["Sent"]] : [false, true, 0, ["Drafts"]]);
    }
    // A mail that wasn't sent, and whose note couldn't be taken back either.
    const f = setup();
    vi.mocked(submit).mockReset().mockRejectedValue(new Error("550 no"));
    f.ctx.store.dropSending = () => { throw new Error("database is locked"); };
    expect((await f.send({ onSuccessDestroyEmail: ["#s"] })).notCreated).toHaveProperty("s");
  });

  it("still reports an accepted mail when state bumps or folder count refreshes fail", async () => {
    const f = setup();
    vi.mocked(submit).mockReset().mockResolvedValue(accepted as never);
    const realBump = f.ctx.store.bumpState.bind(f.ctx.store);
    const ifInState = "sub-" + f.ctx.store.getState(f.account.id, "submission");
    let failDb = true;
    f.ctx.store.bumpState = ((...a: Parameters<typeof realBump>) => {
      if (failDb) throw new Error("database is locked");
      return realBump(...a);
    }) as typeof realBump;
    f.ctx.client.status = async () => {
      throw new Error("connection closed");
    };

    const res = await f.send({ ifInState, onSuccessUpdateEmail: { "#s": { mailboxIds: f.in("Sent") } } });
    expect(res.created?.s?.emailId).toBe(f.draft);
    expect(res.notCreated).toBeNull();
    expect(f.where()).toEqual(["Sent"]);

    // Once the database recovers, the deferred submission state bump runs so a stale retry is refused.
    failDb = false;
    await expect(f.send({ ifInState })).rejects.toMatchObject({ type: "stateMismatch" });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("stars a Gmail draft after sending and records the same action for recovery", async () => {
    const f = setup("gmail");
    await listMailboxes(f.ctx.client, f.account, f.ctx.store);
    const patch = { "keywords/$flagged": true };
    let noted: unknown;
    vi.mocked(submit).mockReset().mockImplementation(async () => {
      noted = f.sending();
      return accepted as never;
    });
    const res = await f.send({ onSuccessUpdateEmail: { "#s": patch } });
    expect(res.notCreated).toBeNull();
    expect(noted).toEqual([[false, patch]]);
    expect(f.folders.Drafts!.messages[0]?.flags.has("\\Flagged")).toBe(true);
  });

  it("refuses a change Gmail cannot make to the automatically filed copy before sending", async () => {
    const f = setup("gmail");
    await listMailboxes(f.ctx.client, f.account, f.ctx.store);
    vi.mocked(submit).mockReset().mockResolvedValue(accepted as never);
    const res = await f.send({ onSuccessUpdateEmail: { "#s": { mailboxIds: f.in("Sent"), "keywords/$flagged": true } } });
    expect(res.notCreated?.s).toBeDefined();
    expect(submit).not.toHaveBeenCalled();
    expect(f.where()).toEqual(["Drafts"]);
  });

  it.each(["HOLDFOR", "holdUntil"])("does not send a delayed message immediately (%s)", async (parameter) => {
    const f = setup();
    vi.mocked(submit).mockReset().mockResolvedValue(accepted as never);
    const envelope = { mailFrom: { email: "u@x.test", parameters: { [parameter]: "3600" } }, rcptTo: [{ email: "b@x.test" }] };
    const res = await f.send({ create: { s: { emailId: f.draft, envelope } } });
    expect(res.notCreated?.s).toMatchObject({ type: "invalidProperties", properties: ["envelope"] });
    expect(submit).not.toHaveBeenCalled();
  });

  it("deletes the draft on Gmail, which files the sent mail itself", async () => {
    const f = setup("gmail");
    await listMailboxes(f.ctx.client, f.account, f.ctx.store);
    let noted: unknown;
    vi.mocked(submit).mockReset().mockImplementation(async () => {
      noted = f.sending();
      throw new Error("killed");
    });
    await f.send({ onSuccessUpdateEmail: { "#s": { mailboxIds: f.in("Sent") } } });
    expect(noted).toEqual([[false, { mailboxIds: {} }]]);
    f.ctx.store.putSending(f.account.id, f.draft, true, { mailboxIds: {} });
    await f.start();
    expect([f.where(), f.sending().length]).toEqual([[], 0]);
  });

  it("is no news for the clients that were told of the send", async () => {
    const f = setup();
    const { store, client } = f.ctx;
    const list = () => listMailboxes(client, f.account, store, { force: true });
    await list();
    vi.mocked(submit).mockReset().mockResolvedValue(accepted as never);
    await f.send({ onSuccessUpdateEmail: { "#s": { mailboxIds: f.in("Sent") } } });
    const states = () => [store.getState(f.account.id, "email"), store.getState(f.account.id, "mailbox")];
    const before = states();
    const listed = await list();
    expect(states()).toEqual(before);
    expect(listed.map((m) => [m.name, m.totalEmails])).toEqual([["Drafts", 0], ["Sent", 1]]);
  });

  it("leaves one the server hadn't confirmed, and an old one, in the drafts", async () => {
    const f = setup();
    const { store } = f.ctx;
    store.putSending(f.account.id, f.draft, false, { mailboxIds: f.in("Sent") });
    await f.start();
    store.putSending(f.account.id, f.draft, true, { mailboxIds: f.in("Sent") }, Date.now() - 8 * 24 * 3_600_000);
    await f.start();
    expect([f.where(), f.sending().length]).toEqual([["Drafts"], 0]);
  });

  it("reports serverPartialFail when filing to Sent fails after copying without MOVE or losing the connection", async () => {
    // Without MOVE: COPY to Sent succeeded and DELETE of Drafts was refused.
    const f1 = setup("generic", ["UIDPLUS"]);
    f1.server.refuseDelete = true;
    vi.mocked(submit).mockReset().mockResolvedValue(accepted as never);
    const res1 = await f1.send({ onSuccessUpdateEmail: { "#s": { mailboxIds: f1.in("Sent") } } });
    expect(res1.created?.s?.emailId).toBe(f1.draft);
    expect(f1.folders.Sent!.messages).toHaveLength(1);
    const side1 = (res1 as unknown as { [SIDE_RESPONSES]?: [string, Record<string, unknown>, string][] })[SIDE_RESPONSES];
    expect(side1?.[0]?.[1]?.notUpdated).toMatchObject({ [f1.draft]: { type: "serverPartialFail" } });

    // With MOVE: connection drops mid-MOVE.
    const f2 = setup("generic", ["MOVE", "UIDPLUS"]);
    vi.mocked(submit).mockReset().mockResolvedValue(accepted as never);
    f2.ctx.client.messageMove = async () => {
      Object.assign(f2.ctx.client, { usable: false });
      return false;
    };
    const res2 = await f2.send({ onSuccessUpdateEmail: { "#s": { mailboxIds: f2.in("Sent") } } });
    expect(res2.created?.s?.emailId).toBe(f2.draft);
    const side2 = (res2 as unknown as { [SIDE_RESPONSES]?: [string, Record<string, unknown>, string][] })[SIDE_RESPONSES];
    expect(side2?.[0]?.[1]?.notUpdated).toMatchObject({
      [f2.draft]: { type: "serverPartialFail", description: expect.stringContaining("connection") },
    });
  });

  it("retries recovery on a server without MOVE when filing fails before copying or only deletes", async () => {
    // Case 1: transient SELECT error before COPY runs on a move to Sent.
    const f1 = setup("generic", ["UIDPLUS"]);
    f1.ctx.store.putSending(f1.account.id, f1.draft, true, { mailboxIds: f1.in("Sent") });
    const origLock = f1.ctx.client.getMailboxLock.bind(f1.ctx.client);
    let failLock = true;
    f1.ctx.client.getMailboxLock = (async (...args: Parameters<typeof origLock>) => {
      if (failLock) {
        failLock = false;
        throw new Error("temporary mailbox lock failure");
      }
      return origLock(...args);
    }) as typeof origLock;
    await f1.start();
    expect(f1.sending()).toHaveLength(1);
    await later(10_000);
    expect([f1.where(), f1.sending().length]).toEqual([["Sent"], 0]);

    // Case 2: onSuccessDestroyEmail ({ mailboxIds: {} }) never copies, so a refused delete retries.
    const f2 = setup("generic", ["UIDPLUS"]);
    f2.ctx.store.putSending(f2.account.id, f2.draft, true, { mailboxIds: {} });
    f2.server.refuseDelete = true;
    await f2.start();
    expect(f2.sending()).toHaveLength(1);
    f2.server.refuseDelete = false;
    await later(10_000);
    expect([f2.where(), f2.sending().length]).toEqual([[], 0]);
  });
});
