// A folder's list by receivedAt has to be by date, not by UID: a message that
// is moved in gets the highest UID, however old it is. Checked for a server
// that sorts, with and without ESORT, and for one that doesn't.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImapPool } from "../../src/imap/pool.js";
import { INLINE_DATES, resetDateOrder } from "../../src/jmap/dateOrder.js";
import { emailQuery, emailSet, resetFolderSearchCache } from "../../src/jmap/methods/email.js";
import { resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { fakeFolders } from "./fake-folders.js";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-01T08:00:00Z");
const at = (i: number) => new Date(START + i * HOUR);

beforeEach(() => {
  resetDateOrder();
  resetFolderSearchCache();
  resetMailboxListCache();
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
    await vi.waitFor(async () => expect((await f.query({ limit: 0 }, f.pooled)).queryState).not.toBe(first.queryState));
    expect(await f.list({ limit: 2 }, f.pooled)).toEqual([INLINE_DATES, INLINE_DATES - 1]);
    expect(await f.list({ position: -1 }, f.pooled)).toEqual([9999]);
  });

  it("the state stays when a large folder is in order", async () => {
    const f = inbox(INLINE_DATES + 1, capabilities);
    const { queryState } = await f.query({ limit: 3 }, f.pooled);
    const asked = () => f.calls.filter((c) => /SORT|DATES/.test(c)).length;
    await vi.waitFor(() => expect(asked()).toBeGreaterThan(0));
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

  it("isn't believed when it names more messages than the folder has", async () => {
    const f = inbox(5, SERVERS[0]![1]);
    const client = Object.assign(Object.create(Object.getPrototypeOf(f.ctx.client)) as object, f.ctx.client, {
      mailbox: undefined,
      exec: async (_c: string, _a: unknown, o: { untagged: { ESEARCH: (x: unknown) => Promise<void> } }) => {
        await o.untagged.ESEARCH({ attributes: [{ type: "ATOM", value: "ALL" }, { type: "ATOM", value: "1:4294967295" }] });
        return { next: () => {} };
      },
    });
    Object.defineProperty(client, "mailbox", { get: () => f.ctx.client.mailbox });
    expect(await f.list({}, { ...f.ctx, client })).toEqual(down(5));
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
});
