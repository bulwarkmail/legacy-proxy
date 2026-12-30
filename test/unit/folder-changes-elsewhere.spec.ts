// Mail that comes into another folder than the inbox, and folders made or
// deleted by another program, show in the LIST alone. The LIST that finds them
// has to move the states, or no client asks. What the proxy did is no news.

import { beforeEach, describe, expect, it } from "vitest";
import { emailCopy, emailQuery, emailSet } from "../../src/jmap/methods/email.js";
import { listMailboxes, mailboxGet, mailboxSet, resetMailboxListCache, setInboxWatched } from "../../src/jmap/methods/mailbox.js";
import { buildThreadIndex } from "../../src/jmap/methods/threads.js";
import { fileInSent } from "../../src/jmap/methods/scheduling.js";
import { fakeFolders } from "./fake-folders.js";

beforeEach(() => resetMailboxListCache());

function setup(kind = "generic") {
  const f = fakeFolders(["INBOX", "Lists", "Trash"]);
  const id = f.add("Lists");
  const { store, client } = f.ctx;
  const account = { ...f.ctx.account, kind };
  const ctx = { ...f.ctx, account };
  const states = () => [store.getState(account.id, "email"), store.getState(account.id, "mailbox")] as const;
  /** Which states the next LIST moves. */
  const list = async () => {
    const [email, mailbox] = states();
    await listMailboxes(client, account, store, { force: true });
    const [e, m] = states();
    return [...(e > email ? ["email"] : []), ...(m > mailbox ? ["mailbox"] : [])];
  };
  const set = (args: object) => emailSet({ accountId: f.accountId, ...args } as never, ctx as never);
  return { ...f, ctx, account, id, list, set };
}
const BOTH = ["email", "mailbox"];

describe("a LIST", () => {
  it("moves the states for mail that came into another folder or left it, once", async () => {
    const f = setup();
    expect(await f.list()).toEqual([]);
    f.add("Lists");
    expect(await f.list()).toEqual(BOTH);
    expect(await f.list()).toEqual([]);
    f.deleteElsewhere("Lists", 1);
    expect(await f.list()).toEqual(BOTH);
    expect(await f.list()).toEqual([]);
  });

  it("moves them for a flag that was set elsewhere, but not for one the proxy set", async () => {
    const f = setup();
    f.folders.Lists!.modseq = 5n;
    await f.list();
    f.folders.Lists!.modseq = 6n;
    expect(await f.list()).toEqual(BOTH);
    await f.set({ update: { [f.id]: { "keywords/$flagged": true } } });
    f.folders.Lists!.modseq = 7n;
    expect(await f.list()).toEqual([]);
  });

  it("moves them for mail that was read elsewhere, and for a folder that was made anew with as many mails", async () => {
    const f = setup();
    f.folders.Lists!.unseen = 1;
    await f.list();
    f.folders.Lists!.unseen = 0;
    expect(await f.list()).toEqual(BOTH);
    f.folders.Lists!.uidValidity = 999;
    expect(await f.list()).toEqual(BOTH);
    expect(await f.list()).toEqual([]);
  });

  it("answers with the state the new counts belong to, so that no client asks twice", async () => {
    const f = setup();
    const lists = f.ctx.client.list;
    await f.list();
    f.add("Lists");
    let n = 0;
    f.ctx.client.list = (async (...a: never[]) => (n++, (lists as (...x: never[]) => unknown)(...a))) as never;
    f.ctx.store.bumpState(f.account.id, "mailbox");
    const first = await mailboxGet({ accountId: f.accountId, ids: null }, f.ctx);
    expect(first.list.find((m) => m.name === "Lists")!.totalEmails).toBe(2);
    expect((await mailboxGet({ accountId: f.accountId, ids: null }, f.ctx)).state).toBe(first.state);
    expect(n).toBe(1);
  });

  it("moves both states when a populated folder appears or disappears", async () => {
    const f = setup();
    await f.list();
    f.folders.New = { uidValidity: 500, next: 2, messages: [...f.folders.Lists!.messages] };
    expect(await f.list()).toEqual(BOTH);
    delete f.folders.New;
    expect(await f.list()).toEqual(BOTH);
    expect(await f.list()).toEqual([]);
  });

  it("moves Email when Mailbox/set removes mail with the folder", async () => {
    const f = setup();
    await f.list();
    const before = f.ctx.store.getState(f.account.id, "email");
    const id = Object.keys(f.in("Lists"))[0]!;
    Object.assign(f.ctx.client, { mailboxDelete: async () => delete f.folders.Lists, mailboxUnsubscribe: async () => true });
    const res = await mailboxSet({ accountId: f.accountId, destroy: [id], onDestroyRemoveEmails: true }, f.ctx);
    expect(res.destroyed).toEqual([id]);
    expect(f.ctx.store.getState(f.account.id, "email")).toBeGreaterThan(before);
  });

  it("searches and scans selectable folders without STATUS and notices when counts return", async () => {
    const f = setup();
    const list = f.ctx.client.list;
    f.ctx.client.list = async () => (await list()).map((row) => (row.path === "Lists" ? { ...row, status: undefined } : row));
    await f.list();
    expect((await emailQuery({ accountId: f.accountId }, f.ctx)).ids).toEqual([f.id]);
    expect((await buildThreadIndex(f.ctx)).byEmail.has(f.id)).toBe(true);
    f.ctx.client.list = list;
    expect(await f.list()).toEqual(BOTH);
    expect(await f.list()).toEqual([]);
  });

  it("moves the Mailbox state alone for a folder that came or went", async () => {
    const f = setup();
    await f.list();
    f.folders.New = { uidValidity: 500, next: 1, messages: [] };
    expect(await f.list()).toEqual(["mailbox"]);
    delete f.folders.New;
    expect(await f.list()).toEqual(["mailbox"]);
    expect(await f.list()).toEqual([]);
  });

  it("leaves the inbox to the connection that watches it", async () => {
    const f = setup();
    await f.list();
    setInboxWatched(f.account.id, true);
    f.add("INBOX");
    expect(await f.list()).toEqual([]);
    setInboxWatched(f.account.id, false);
    f.add("INBOX");
    expect(await f.list()).toEqual(BOTH);
  });

  it("doesn't take what the proxy did for news, but sees the mail that came beside it", async () => {
    const f = setup();
    const others = [f.add("Lists"), f.add("Lists")];
    await f.list();
    await f.set({ update: { [f.id]: { "keywords/$flagged": true } } });
    expect(await f.list()).toEqual([]);
    await f.set({ update: { [others[0]!]: { mailboxIds: f.in("Trash") } } });
    expect(await f.list()).toEqual([]);
    await f.set({ create: { a: { mailboxIds: f.in("Trash"), subject: "x", from: [{ email: "a@b.test" }], textBody: [{ partId: "t", type: "text/plain" }], bodyValues: { t: { value: "x" } } } } });
    expect(await f.list()).toEqual([]);
    // One was moved into Trash, and one came there from elsewhere.
    await f.set({ update: { [others[1]!]: { mailboxIds: f.in("Trash") } } });
    f.add("Trash");
    expect(await f.list()).toEqual(BOTH);
  });

  it("doesn't take a copy, or an invitation filed in Sent, for news", async () => {
    const f = setup();
    f.folders.Sent = { uidValidity: 500, next: 1, messages: [] };
    await f.list();
    for (const onSuccessDestroyOriginal of [false, true]) {
      await emailCopy({ fromAccountId: f.accountId, accountId: f.accountId, create: { c: { id: f.id, mailboxIds: f.in("Trash") } }, onSuccessDestroyOriginal }, f.ctx);
      expect(await f.list()).toEqual([]);
    }
    f.ctx.store.prep(`UPDATE mailbox SET role = 'sent' WHERE name = 'Sent'`).run();
    const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => fn(f.ctx.client) };
    await fileInSent([Buffer.from("a"), Buffer.from("b")], { ...f.ctx, pool } as never);
    expect(f.folders.Sent.messages).toHaveLength(2);
    expect(await f.list()).toEqual([]);
    f.add("Trash");
    expect(await f.list()).toEqual(BOTH);
  });

  it("sees what others do in a folder the proxy keeps changing", async () => {
    const f = setup();
    const other = f.add("Lists");
    f.add("Lists");
    f.add("Lists");
    const mark = (id: string) => f.set({ update: { [id]: { "keywords/$flagged": true } } });
    await f.list();
    await mark(f.id);
    f.deleteElsewhere("Lists", 3);
    expect(await f.list()).toEqual(BOTH);
    // The counts read after the own change have it already.
    f.deleteElsewhere("Lists", 4);
    await mark(f.id);
    expect(await f.list()).toEqual(BOTH);
    expect(await f.list()).toEqual([]);
    // Mail the proxy deleted or moved away itself is none of it.
    await f.set({ destroy: [other] });
    await f.set({ update: { [f.id]: { mailboxIds: f.in("Trash") } } });
    expect(await f.list()).toEqual([]);
  });

  it("misses no mail after an own move that came while it was under way", async () => {
    const f = setup();
    await f.list();
    const { list } = f.ctx.client;
    f.ctx.client.list = (async (...a: never[]) => {
      await f.set({ update: { [f.id]: { mailboxIds: f.in("Trash") } } });
      return (list as (...x: never[]) => unknown)(...a);
    }) as never;
    await f.list();
    f.ctx.client.list = list;
    f.add("Trash");
    expect(await f.list()).toEqual(BOTH);
  });

  it("still knows what the proxy did when the LIST before failed", async () => {
    const f = setup();
    await f.list();
    await f.set({ update: { [f.id]: { mailboxIds: f.in("Trash") } } });
    const { list } = f.ctx.client;
    f.ctx.client.list = async () => { throw new Error("Connection closed"); };
    await expect(f.list()).rejects.toThrow();
    f.ctx.client.list = list;
    expect(await f.list()).toEqual([]);
  });

  it("knows that on Gmail a change shows in several folders", async () => {
    for (const [kind, moved] of [["gmail", []], ["generic", BOTH]] as const) {
      resetMailboxListCache();
      const f = setup(kind);
      f.add("Trash");
      await f.list();
      await f.set({ update: { [f.id]: { "keywords/$flagged": true } } });
      f.deleteElsewhere("Trash", 1);
      expect(await f.list()).toEqual(moved);
    }
  });

  it("syncs the currently selected folder with NOOP before listing statuses", async () => {
    const f = setup();
    f.add("INBOX");
    f.folders.INBOX!.unseen = 1;
    // Open INBOX so the connection holds it selected, as Dovecot keeps it across pooled requests.
    const lock = await f.ctx.client.getMailboxLock("INBOX");
    lock.release();
    await f.list();

    // Like Dovecot, LIST-STATUS on the selected folder returns the pre-NOOP snapshot until NOOP runs.
    let synced = false;
    const origNoop = f.ctx.client.noop.bind(f.ctx.client);
    f.ctx.client.noop = async () => {
      synced = true;
      return origNoop();
    };
    const origList = f.ctx.client.list.bind(f.ctx.client);
    f.ctx.client.list = async () =>
      (await origList()).map((row) =>
        row.path === "INBOX" && row.status && !synced ? { ...row, status: { ...row.status, unseen: 1 } } : row,
      );

    f.folders.INBOX!.unseen = 0;
    expect(await f.list()).toEqual(BOTH);
  });
});
