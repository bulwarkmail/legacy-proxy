// A folder's list by receivedAt has to be by date, not by UID: a message that
// is moved in gets the highest UID, however old it is. Checked for a server
// that sorts, with and without ESORT, and for one that doesn't.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImapPool } from "../../src/imap/pool.js";
import { sortByArrival } from "../../src/imap/arrivalSort.js";
import { INLINE_DATES, resetDateOrder } from "../../src/jmap/dateOrder.js";
import { requestBegins } from "../../src/jmap/emailState.js";
import { emailQuery, emailSet, resetFolderSearchCache } from "../../src/jmap/methods/email.js";
import { resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { encodeMailboxId } from "../../src/mapping/ids.js";
import { fakeFolders } from "./fake-folders.js";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-01T08:00:00Z");
const at = (i: number) => new Date(START + i * HOUR);

beforeEach(() => {
  resetDateOrder();
  resetFolderSearchCache();
  resetMailboxListCache();
});
// The work in the background starts a moment later, and later still on a busy machine.
const soon = (check: () => unknown) => vi.waitFor(check, { timeout: 4000 });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SERVERS: [string, string[]][] = [
  ["sorts and returns ranges", ["UIDPLUS", "MOVE", "SORT", "ESORT"]],
  ["sorts", ["UIDPLUS", "MOVE", "SORT"]],
  ["doesn't sort", ["UIDPLUS", "MOVE"]],
];

/** INBOX with `n` messages, an hour apart, the older two of three read. */
function inbox(n: number, capabilities: string[]) {
  const f = fakeFolders(["INBOX", "Trash"], capabilities);
  const put = (i: number) => f.add("INBOX", `<${i}@test>`, at(i), i % 3 ? ["\\Seen"] : []);
  const ids = Array.from({ length: n }, (_, i) => put(i));
  const box = Object.keys(f.in("INBOX"))[0]!;
  const query = async (more: Record<string, unknown> = {}, ctx: object = f.ctx) =>
    emailQuery({ accountId: f.accountId, filter: { inMailbox: box }, sort: [{ property: "receivedAt", isAscending: false }], limit: 500, ...more } as never, ctx as never);
  /** The messages of a result by the number they were made with. */
  const numbers = (found: string[]) => found.map((id) => {
    const m = f.folders.INBOX!.messages.find((x) => f.emailId("INBOX", x.uid) === id)!;
    return Number(/\d+/.exec(m.messageId)![0]);
  });
  const list = async (more?: Record<string, unknown>, ctx?: object) => numbers((await query(more, ctx)).ids);
  const move = (which: string[], to: string) => emailSet({ accountId: f.accountId, update: Object.fromEntries(which.map((id) => [id, { mailboxIds: f.in(to) }])) } as never, f.ctx as never);
  const bump = () => f.ctx.store.bumpState(f.ctx.account.id, "email");
  /** The context with connections for work in the background, and a wait for its end. */
  const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => fn(f.ctx.client) } as unknown as ImapPool;
  return { ...f, ids, box, query, list, move, bump, numbers, pooled: { ...f.ctx, pool } };
}
const down = (n: number) => Array.from({ length: n }, (_, i) => n - 1 - i);

describe.each(SERVERS)("on a server that %s", (_what, capabilities) => {
  it("uses exact received times before counting and paging in a folder and across folders", async () => {
    const f = inbox(8, capabilities);
    const bounds = { after: at(2).toISOString(), before: at(5).toISOString() };
    for (const filter of [{ inMailbox: f.box, ...bounds }, bounds]) {
      const result = await f.query({ filter, position: 1, limit: 1 });
      expect([result.total, f.numbers(result.ids)]).toEqual([3, [3]]);
      expect(await f.list({ filter })).toEqual([4, 3, 2]);
    }
  });

  it.each([5, 30, 60])("the list is by date after the %i oldest of 120 were moved away and back", async (n) => {
    const f = inbox(120, capabilities);
    expect(await f.list()).toEqual(down(120));
    const away = await f.move(f.ids.slice(0, n), "Trash");
    expect(await f.list()).toHaveLength(120 - n);
    // The ids from before still work, as Undo uses them.
    expect(Object.keys(away.updated ?? {})).toHaveLength(n);
    await f.move(f.ids.slice(0, n), "INBOX");
    expect(await f.list()).toEqual(down(120));
    expect(await f.list({ sort: [{ property: "receivedAt", isAscending: true }] })).toEqual(down(120).reverse());
  });

  it("the list is by date after another program moved old mail in", async () => {
    const f = inbox(20, capabilities);
    await f.list();
    for (const i of [-3, -1, -2]) f.add("INBOX", `<${100 - i}@test>`, at(i));
    f.bump();
    expect(await f.list()).toEqual([...down(20), 101, 102, 103]);
    // Mail that comes after that is new again.
    f.add("INBOX", "<20@test>", at(20));
    f.bump();
    expect((await f.list())[0]).toBe(20);
  });

  it("messages of one date have a fixed order, so pages neither repeat nor leave out one", async () => {
    const f = inbox(0, capabilities);
    for (let i = 0; i < 30; i++) f.add("INBOX", `<${i}@test>`, at(i < 10 ? 5 : 1));
    const pages: number[] = [];
    for (let position = 0; position < 30; position += 7) {
      f.bump();
      pages.push(...(await f.list({ position, limit: 7 })));
    }
    // The last that came is first among its like.
    expect(pages).toEqual([...down(10), ...down(20).map((i) => i + 10)]);
  });

  it("a page after a message is the same when mail arrives in between", async () => {
    const f = inbox(30, capabilities);
    for (const i of [-1, -2]) f.add("INBOX", `<${100 - i}@test>`, at(i));
    const first = await f.query({ limit: 10 });
    f.add("INBOX", "<30@test>", at(30));
    f.add("INBOX", "<103@test>", at(-3));
    f.bump();
    const next = await f.query({ limit: 100, anchor: first.ids[9], anchorOffset: 1 });
    expect([...f.numbers(first.ids), ...f.numbers(next.ids)]).toEqual([...down(30), 101, 102, 103]);
    expect(next).toMatchObject({ position: 11, total: 34 });
    await expect(f.query({ anchor: f.emailId("Trash", 1) })).rejects.toMatchObject({ type: "anchorNotFound" });
  });

  it("a filter, unread first and conversations keep that order", async () => {
    const f = inbox(12, capabilities);
    f.add("INBOX", "<101@test>", at(-1));
    f.add("INBOX", "<102@test>", at(-2), ["\\Seen"]);
    expect(await f.list({ filter: { inMailbox: f.box, notKeyword: "$seen" } })).toEqual([9, 6, 3, 0, 101]);
    const unreadFirst = [{ property: "hasKeyword", keyword: "$seen", isAscending: true }, { property: "receivedAt", isAscending: false }];
    expect(await f.list({ sort: unreadFirst })).toEqual([9, 6, 3, 0, 101, 11, 10, 8, 7, 5, 4, 2, 1, 102]);
    expect(await f.list({ collapseThreads: true })).toEqual([...down(12), 101, 102]);
    expect(await f.list({ position: -2 })).toEqual([101, 102]);
  });

  it("a large folder's first list doesn't wait for its dates, and the state moves when they give another order", async () => {
    const f = inbox(INLINE_DATES + 1, capabilities);
    f.add("INBOX", "<9999@test>", at(-1));
    const first = await f.query({ limit: 3 }, f.pooled);
    expect(f.numbers(first.ids)).toEqual([9999, INLINE_DATES, INLINE_DATES - 1]);
    await soon(async () => expect((await f.query({ limit: 0 }, f.pooled)).queryState).not.toBe(first.queryState));
    expect(await f.list({ limit: 2 }, f.pooled)).toEqual([INLINE_DATES, INLINE_DATES - 1]);
    expect(await f.list({ position: -1 }, f.pooled)).toEqual([9999]);
  });

  it("the state stays when a large folder is in order", async () => {
    const f = inbox(INLINE_DATES + 1, capabilities);
    const { queryState } = await f.query({ limit: 3 }, f.pooled);
    const asked = () => f.calls.filter((c) => /SORT|DATES/.test(c)).length;
    await soon(() => expect(asked()).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 20));
    expect((await f.query({ limit: 3 }, f.pooled)).queryState).toBe(queryState);
  });
});

describe("a server that sorts", () => {
  it("is asked once per list, and for no dates", async () => {
    const f = inbox(50, SERVERS[0]![1]);
    await f.list({ limit: 10 });
    await f.list({ limit: 10, position: 10 });
    expect(f.calls).toEqual(["UID SORT RETURN"]);
  });

  it.each(SERVERS.slice(0, 2))("isn't asked again for a while when it refuses, and the list is by date all the same (%s)", async (_what, capabilities) => {
    const f = inbox(20, capabilities);
    f.server.refuseSort = true;
    f.add("INBOX", "<101@test>", at(-1));
    expect(await f.list()).toEqual([...down(20), 101]);
    f.bump();
    expect(await f.list()).toEqual([...down(20), 101]);
    expect(f.calls.filter((c) => c.startsWith("UID SORT"))).toHaveLength(1);
  });

  it("is asked again when it was the connection that failed", async () => {
    const f = inbox(5, SERVERS[0]![1]);
    f.add("INBOX", "<101@test>", at(-1));
    f.server.refuseSort = true;
    const { search } = f.ctx.client;
    f.ctx.client.search = async () => { throw new Error("Connection not available"); };
    await expect(f.list()).rejects.toThrow();
    f.ctx.client.search = search;
    f.server.refuseSort = false;
    expect(await f.list()).toEqual([...down(5), 101]);
    expect(f.calls).toEqual(["UID SORT RETURN", "UID SORT RETURN"]);
  });

  it("is asked when it can sort again, and the folder keeps its order in between", async () => {
    const f = inbox(INLINE_DATES + 1, SERVERS[0]![1]);
    f.add("INBOX", "<9999@test>", at(-1));
    const top = () => f.list({ limit: 2 }, f.pooled);
    const sorts = () => f.calls.filter((c) => c.startsWith("UID SORT")).length;
    await top();
    await soon(async () => expect(await top()).toEqual([INLINE_DATES, INLINE_DATES - 1]));
    vi.useFakeTimers({ toFake: ["Date"] });
    f.server.refuseSort = true;
    f.add("INBOX", "<3000@test>", at(3000));
    f.bump();
    const before = sorts();
    expect(await top()).toEqual([3000, INLINE_DATES]);
    expect(await f.list({ position: -1 }, f.pooled)).toEqual([9999]);
    expect(f.calls.filter((c) => c.startsWith("DATES"))).toEqual([]);
    f.server.refuseSort = false;
    f.bump();
    await top();
    expect(sorts()).toBe(before + 1);
    vi.advanceTimersByTime(31_000);
    f.bump();
    await top();
    expect(sorts()).toBe(before + 2);
  });

  it("is asked again by itself when it refused right after old mail was moved back, and the state moves then", async () => {
    vi.useFakeTimers();
    const f = inbox(20, SERVERS[0]![1]);
    expect(await f.list({}, f.pooled)).toEqual(down(20));
    f.server.refuseSort = true;
    f.add("INBOX", "<101@test>", at(-1));
    f.bump();
    const { ids, queryState } = await f.query({}, f.pooled);
    expect(f.numbers(ids)).toEqual([101, ...down(20)]);
    f.server.refuseSort = false;
    await vi.advanceTimersByTimeAsync(29_000);
    expect((await f.query({}, f.pooled)).queryState).toBe(queryState);
    await vi.advanceTimersByTimeAsync(2_000);
    const again = await f.query({}, f.pooled);
    expect(again.queryState).not.toBe(queryState);
    expect(f.numbers(again.ids)).toEqual([...down(20), 101]);
  });

  it("doesn't move the state again and again when it refuses to sort only what a filter matches", async () => {
    vi.useFakeTimers();
    const f = inbox(20, SERVERS[0]![1]);
    f.add("INBOX", "<101@test>", at(-1));
    await f.list({}, f.pooled);
    const { exec } = f.ctx.client as unknown as { exec: (...a: unknown[]) => Promise<unknown> };
    (f.ctx.client as unknown as { exec: unknown }).exec = async (...a: unknown[]) => {
      if (JSON.stringify(a[1]).includes("UNSEEN")) throw new Error("Command failed");
      return exec(...a);
    };
    const unread = () => f.query({ filter: { inMailbox: f.box, notKeyword: "$seen" } }, f.pooled);
    f.bump();
    const { queryState } = await unread();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(40_000);
      expect((await unread()).queryState).toBe(queryState);
    }
  });

  it("is asked for the dates when it refuses after a restart and the folder was out of order", async () => {
    const f = inbox(INLINE_DATES + 1, SERVERS[0]![1]);
    f.add("INBOX", "<9999@test>", at(-1));
    await f.list({ limit: 2 }, f.pooled);
    await soon(async () => expect(await f.list({ limit: 1 }, f.pooled)).toEqual([INLINE_DATES]));
    resetDateOrder();
    resetFolderSearchCache();
    f.server.refuseSort = true;
    expect(await f.list({ limit: 2 }, f.pooled)).toEqual([INLINE_DATES, INLINE_DATES - 1]);
    // It still counts as one that sorts.
    resetDateOrder();
    f.server.refuseSort = false;
    f.bump();
    expect(await f.list({ limit: 1 }, f.pooled)).toEqual([INLINE_DATES]);
  });

  const atom = (value: string) => ({ type: "ATOM", value });
  /** Has the server answer SORT with `set`, or with nothing. */
  const answers = (f: ReturnType<typeof inbox>, set: string | null) => {
    (f.ctx.client as unknown as { exec: unknown }).exec = async (_c: string, _a: unknown, o: { untagged: { ESEARCH: (x: unknown) => Promise<void> } }) => {
      if (set !== null) await o.untagged.ESEARCH({ attributes: [atom("ALL"), atom(set)] });
      return { next: () => {} };
    };
  };

  it.each([
    ["more messages than the folder has", "1:4294967295"],
    ["a few messages too many", "1:7"],
    ["a message twice", "1:3,3:4"],
    ["fewer messages than the folder has", "1:4"],
    ["a range the wrong way round", "5:1"],
    ["something that is no UID", "1:4,*"],
    ["nothing", null],
  ])("isn't believed when it names %s", async (_what, set) => {
    const f = inbox(5, SERVERS[0]![1]);
    answers(f, set);
    expect(await f.list()).toEqual(down(5));
  });

  it("is asked with a SEARCH whether nothing matches", async () => {
    const f = inbox(5, SERVERS[0]![1]);
    answers(f, null);
    expect(await f.list({ filter: { inMailbox: f.box, notKeyword: "$seen" } })).toEqual([3, 0]);
  });

  it("counts as one that sorts when nothing matches", async () => {
    const f = inbox(5, SERVERS[0]![1]);
    f.folders.INBOX!.messages.forEach((m) => m.flags.add("\\Seen"));
    for (let i = 0; i < 2; i++) {
      f.bump();
      expect(await f.list({ filter: { inMailbox: f.box, notKeyword: "$seen" } })).toEqual([]);
    }
    expect(f.calls).toEqual(["UID SORT RETURN", "UID SORT RETURN"]);
  });

  it("stops reading an answer at the first part that can't be right", async () => {
    const f = inbox(5, SERVERS[0]![1]);
    answers(f, `7:1${",1".repeat(5000)}`);
    const reads = vi.spyOn(String.prototype, "indexOf");
    await sortByArrival(f.ctx.client, {});
    expect(reads.mock.calls.filter(([what]) => what === ",").length).toBeLessThan(5);
  });

  it("may answer with mail that arrives while it sorts", async () => {
    const f = inbox(5, SERVERS[0]![1]);
    const mailbox = { path: "INBOX", exists: 5, uidValidity: 100n };
    Object.defineProperty(f.ctx.client, "mailbox", { get: () => mailbox });
    answers(f, "1:6");
    const { exec } = f.ctx.client as unknown as { exec: (...a: unknown[]) => Promise<unknown> };
    (f.ctx.client as unknown as { exec: unknown }).exec = async (...a: unknown[]) => {
      const done = await exec(...a);
      mailbox.exists = 6;
      return done;
    };
    expect(await sortByArrival(f.ctx.client, {})).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("gets the charset once, and before the conditions", async () => {
    const f = inbox(5, SERVERS[0]![1]);
    let said: unknown[] = [];
    Object.assign(f.ctx.client, { enabled: new Set(), exec: async (_c: string, attributes: unknown[]) => ((said = attributes), { next: () => {} }) });
    await sortByArrival(f.ctx.client, { subject: "Grüße" });
    expect(said.map((a) => (Array.isArray(a) ? "()" : (a as { value: unknown }).value)).slice(0, 5)).toEqual(["RETURN", "()", "()", "UTF-8", "SUBJECT"]);
  });

  it("is brought out of IDLE first, and a sort that hangs ends the connection", async () => {
    vi.useFakeTimers();
    const f = inbox(5, SERVERS[0]![1]);
    const did: string[] = [];
    let fail = (_e: Error) => {};
    Object.assign(f.ctx.client, {
      preCheck: async () => void did.push("DONE"),
      exec: () => (did.push("SORT"), new Promise((_r, reject) => (fail = reject))),
      close: () => (did.push("closed"), fail(new Error("Connection closed"))),
    });
    const sorted = sortByArrival(f.ctx.client, {}, { waitMs: 1000, onHang: () => did.push("hangs") });
    await vi.advanceTimersByTimeAsync(999);
    expect(did).toEqual(["DONE", "SORT"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await sorted).toBeNull();
    expect(did).toEqual(["DONE", "SORT", "hangs", "closed"]);
  });
});

describe("reading a large folder in the background", () => {
  const [, capabilities] = SERVERS[0]!;
  const large = () => {
    const f = inbox(INLINE_DATES + 1, capabilities);
    f.add("INBOX", "<9999@test>", at(-1));
    return f;
  };

  it("is tried again by itself after half a minute, and the state moves then", async () => {
    vi.useFakeTimers();
    const f = large();
    let fails = true;
    const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => {
      if (fails) throw new Error("Connection closed");
      return fn(f.ctx.client);
    } };
    const { queryState } = await f.query({ limit: 1 }, { ...f.ctx, pool });
    await vi.advanceTimersByTimeAsync(29_000);
    fails = false;
    expect((await f.query({ limit: 1 }, { ...f.ctx, pool })).queryState).toBe(queryState);
    await vi.advanceTimersByTimeAsync(2_000);
    const again = await f.query({ limit: 1 }, { ...f.ctx, pool });
    expect(again.queryState).not.toBe(queryState);
    expect(f.numbers(again.ids)).toEqual([INLINE_DATES]);
  });

  it("moves the state when the requests from before are answered, or after half a minute", async () => {
    vi.useFakeTimers();
    for (const [ends, held] of [[true, 5000], [false, 29_000]] as const) {
      resetDateOrder();
      resetFolderSearchCache();
      const f = large();
      const answered = requestBegins(f.ctx.account.id);
      const other = requestBegins(f.ctx.account.id + 1);
      const state = () => f.ctx.store.getState(f.ctx.account.id, "email");
      const before = state();
      await f.query({ limit: 1 }, f.pooled);
      await vi.advanceTimersByTimeAsync(held);
      expect(f.calls).toContain("UID SORT RETURN");
      expect(state()).toBe(before);
      if (ends) answered();
      // One that begins now isn't waited for.
      const later = requestBegins(f.ctx.account.id);
      await vi.advanceTimersByTimeAsync(ends ? 500 : 2000);
      expect(state()).toBe(before + 1);
      for (const done of [answered, other, later]) done();
    }
  });

  it("looks at a session that had the folder open before as it is now", async () => {
    const f = large();
    // Opened before the old mail came in, and told of it with the NOOP only.
    const old = f.folders.INBOX!.messages.pop()!;
    await f.ctx.client.getMailboxLock("INBOX");
    const client = Object.create(f.ctx.client, { noop: { value: async () => void f.folders.INBOX!.messages.push(old) } });
    const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => fn(client) };
    const { queryState } = await f.query({ limit: 1 }, { ...f.ctx, pool });
    await soon(async () => expect((await f.query({ limit: 0 }, f.ctx)).queryState).not.toBe(queryState));
  });

  it("takes four folders at a time, whatever accounts they are of", async () => {
    const f = large();
    const { store, client } = f.ctx;
    const next: (() => void)[] = [];
    const seen: number[] = [];
    const pool = { withConnection: async (a: { id: number }, _r: unknown, fn: (c: unknown) => unknown) => {
      seen.push(a.id);
      await new Promise<void>((resolve) => next.push(resolve));
      return fn(client);
    } };
    for (let i = 0; i < 6; i++) {
      const account = store.upsertAccount({ slug: `a${i}`, kind: "generic", host: "h", username: `u${i}`, vault: Buffer.from("v") });
      const { id } = store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES(?, 'INBOX', 100) RETURNING id`).get(account.id) as { id: number };
      await emailQuery({ accountId: String(account.id), filter: { inMailbox: encodeMailboxId({ accountIdx: account.id, mailboxIdx: id }) }, limit: 1 } as never, { account, store, client, pool } as never);
    }
    await soon(() => expect(seen).toHaveLength(4));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).toHaveLength(4);
    next[0]!();
    await soon(() => expect(seen).toHaveLength(5));
    next[1]!();
    await soon(() => expect(seen).toHaveLength(6));
    next.slice(2).forEach((go) => go());
  });

  it("takes one folder of an account at a time, the one asked for last first", async () => {
    const f = fakeFolders(["A", "B", "C", "D"], capabilities);
    const names = Object.keys(f.folders);
    for (const name of names) for (let i = 0; i <= INLINE_DATES; i++) f.add(name, `<${i}@test>`, at(i));
    const took: string[] = [];
    let busy = 0;
    const next: (() => void)[] = [];
    const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => {
      expect(++busy).toBe(1);
      await new Promise<void>((resolve) => next.push(resolve));
      await fn(f.ctx.client);
      took.push(f.ctx.client.mailbox ? f.ctx.client.mailbox.path : "");
      busy--;
    } };
    for (const name of names) await emailQuery({ accountId: f.accountId, filter: { inMailbox: Object.keys(f.in(name))[0] }, limit: 1 } as never, { ...f.ctx, pool } as never);
    for (let i = 0; i < names.length; i++) {
      await soon(() => expect(next).toHaveLength(i + 1));
      next[i]!();
    }
    await soon(() => expect(took).toEqual(["D", "C", "B", "A"]));
  });

  it("has nothing to say of a folder that was made anew meanwhile", async () => {
    const f = large();
    let go: (() => void) | undefined;
    const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => (await new Promise<void>((resolve) => (go = resolve)), fn(f.ctx.client)) };
    const { queryState } = await f.query({ limit: 1 }, { ...f.ctx, pool });
    f.folders.INBOX!.uidValidity = 777;
    await soon(() => expect(go).toBeDefined());
    go!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.calls).toEqual([]);
    expect((await f.query({ limit: 1 }, f.ctx)).queryState).toBe(queryState);
  });
});

describe("a server that doesn't sort", () => {
  const plain = SERVERS[2]![1];
  const dates = (f: { calls: string[] }) => f.calls.filter((c) => c.startsWith("DATES"));

  it("is asked for dates once, and then only for those of new mail", async () => {
    const f = inbox(50, plain);
    await f.list();
    expect(dates(f)).toEqual(["DATES 1:50"]);
    f.bump();
    await f.list();
    f.add("INBOX", "<50@test>", at(50));
    f.bump();
    await f.list();
    await f.list({}, f.restarted());
    expect(dates(f)).toEqual(["DATES 1:50", "DATES 51"]);
  });

  it("has its UIDs as the order again when the old mail is gone", async () => {
    const f = inbox(10, plain);
    f.add("INBOX", "<101@test>", at(-1));
    expect(await f.list()).toEqual([...down(10), 101]);
    const order = () => f.ctx.store.folderOrder((f.ctx.store.prep("SELECT id FROM mailbox WHERE name = 'INBOX'").get() as { id: number }).id, 100);
    expect(order().mixed).toBe(true);
    f.deleteElsewhere("INBOX", 11);
    f.bump();
    expect(await f.list()).toEqual(down(10));
    expect(order().mixed).toBe(false);
  });

  it("has nothing remembered of a folder that was made anew under the name", async () => {
    const f = inbox(10, plain);
    await f.list();
    const { INBOX } = f.folders;
    Object.assign(INBOX!, { uidValidity: 777, next: 1, messages: [] });
    f.add("INBOX", "<3@test>", at(3));
    f.add("INBOX", "<1@test>", at(1));
    f.bump();
    expect(await f.list()).toEqual([3, 1]);
  });

  it("isn't asked again, nor the database, for what is known of a folder out of order", async () => {
    const f = inbox(INLINE_DATES + 500, plain);
    f.add("INBOX", "<9999@test>", at(-1));
    await f.list({ limit: 1 });
    const all = vi.spyOn(f.ctx.store, "emailDatesAfter");
    f.add("INBOX", "<8888@test>", at(-2));
    f.add("INBOX", "<3000@test>", at(3000));
    f.deleteElsewhere("INBOX", 1);
    f.bump();
    expect(await f.list({ limit: 2 })).toEqual([3000, INLINE_DATES + 499]);
    expect(await f.list({ position: -3 })).toEqual([1, 9999, 8888]);
    expect(dates(f)).toHaveLength(2);
    expect(await f.list({ filter: { inMailbox: f.box, notKeyword: "$seen" }, position: -2 })).toEqual([9999, 8888]);
    expect(all).not.toHaveBeenCalled();
  });

  it("orders a small result by its own dates", async () => {
    const f = inbox(INLINE_DATES + 1, plain);
    f.add("INBOX", "<9999@test>", at(-1));
    f.folders.INBOX!.messages.slice(3, -1).forEach((m) => m.flags.add("\\Seen"));
    const all = vi.spyOn(f.ctx.store, "emailDatesAfter");
    expect(await f.list({ filter: { inMailbox: f.box, notKeyword: "$seen" } }, f.pooled)).toEqual([0, 9999]);
    expect(dates(f)).toEqual([`DATES 1,${INLINE_DATES + 2}`]);
    expect(all).not.toHaveBeenCalled();
  });

  it("may give a date before 1970, once", async () => {
    const f = inbox(3, plain);
    f.add("INBOX", "<101@test>", new Date(-86_400_000));
    f.add("INBOX", "<102@test>", new Date(0));
    expect(await f.list()).toEqual([2, 1, 0, 102, 101]);
    await soon(() => expect(f.ctx.store.emailDatesAfter(f.ctx.account.id, 1, 100, 0, 9)).toHaveLength(5));
    resetDateOrder();
    f.bump();
    expect(await f.list()).toEqual([2, 1, 0, 102, 101]);
    expect(dates(f)).toHaveLength(1);
  });

  it("isn't asked again and again for dates it leaves out", async () => {
    const f = inbox(INLINE_DATES + 1, plain);
    f.folders.INBOX!.messages.forEach((m) => ((m as { internalDate: unknown }).internalDate = undefined));
    const asked = vi.fn();
    const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => (asked(), fn(f.ctx.client)) };
    for (let i = 0; i < 3; i++) {
      f.bump();
      await f.query({ limit: 1 }, { ...f.ctx, pool });
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("leaves no dates of deleted mail behind in a large folder", async () => {
    const f = inbox(INLINE_DATES + 50, plain);
    await f.list({ limit: 1 });
    const kept = () => (f.ctx.store.prep("SELECT count(*) AS n FROM email_cache").get() as { n: number }).n;
    await soon(() => expect(kept()).toBe(INLINE_DATES + 50));
    for (let uid = 1; uid <= 30; uid++) f.deleteElsewhere("INBOX", uid);
    resetDateOrder();
    f.bump();
    await f.list({ limit: 1 });
    await soon(() => expect(kept()).toBe(INLINE_DATES + 20));
  });
});
