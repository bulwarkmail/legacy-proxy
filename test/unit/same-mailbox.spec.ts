// After the mail server changed: ids and cached mail stay when it is the same
// mailbox under another address, and never name a mail of another one.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ImapFlow } from "imapflow";
import { isSameMailbox } from "../../src/imap/sameMailbox.js";
import { listMailboxes, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { Store, type AccountRow } from "../../src/state/store.js";

let dir: string;
let store: Store;
let account: AccountRow;
const DATE = 1_700_000_000_000;
beforeEach(() => {
  resetMailboxListCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-mailbox-"));
  store = new Store(dir);
  account = store.upsertAccount({ slug: "a:uma", kind: "a", host: "h", username: "uma", vault: Buffer.from("x") });
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Mail {
  uid: number;
  date: number;
  size: number;
}
/** What the code uses of a connection: folders by path, with their UIDVALIDITY and mails. */
function server(folders: Record<string, { uidValidity: number; mails: Mail[] }>): ImapFlow {
  const client = {
    usable: true,
    mailbox: false as unknown,
    async getMailboxLock(name: string) {
      if (!folders[name]) throw new Error("no such folder");
      client.mailbox = { path: name, uidValidity: BigInt(folders[name].uidValidity) };
      return { release() {} };
    },
    async *fetch(uids: string) {
      const { path: name } = client.mailbox as { path: string };
      const wanted = new Set(uids.split(",").map(Number));
      for (const m of folders[name]!.mails) if (wanted.has(m.uid)) yield { uid: m.uid, internalDate: new Date(m.date), size: m.size };
    },
    async list() {
      return Object.entries(folders).map(([p, f]) => ({
        path: p,
        name: p.split("/").pop(),
        parentPath: p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "",
        delimiter: "/",
        flags: new Set(),
        subscribed: true,
        status: { messages: f.mails.length, unseen: 0, uidNext: 99, uidValidity: BigInt(f.uidValidity) },
      }));
    },
    close() {
      client.usable = false;
    },
  };
  return client as unknown as ImapFlow;
}
const mails: Mail[] = [1, 2, 3].map((uid) => ({ uid, date: DATE + uid, size: 100 + uid }));
const others: Mail[] = mails.map((m) => ({ ...m, date: m.date + 5_000 }));
const start = { INBOX: { uidValidity: 1, mails }, Work: { uidValidity: 2, mails: [] }, "Work/Old": { uidValidity: 3, mails: [] } };

/** Lists the folders, caches the inbox and puts the folders in an order. */
async function used() {
  const list = await listMailboxes(server(start), account, store);
  const rows = store.db.prepare("SELECT id, name FROM mailbox ORDER BY id").all() as { id: number; name: string }[];
  const inbox = rows.find((r) => r.name === "INBOX")!.id;
  store.upsertEmailCacheRows(mails.map((m) => ({ accountId: account.id, mailboxId: inbox, uidvalidity: 1, uid: m.uid, internaldate: m.date, size: m.size, threadId: "t" })));
  store.putMailboxSortOrder(account.id, rows.find((r) => r.name === "Work/Old")!.id, 4);
  return { list, rows, inbox };
}

describe("the mailbox at a new address", () => {
  it("is the same when known mails are there, also with some deleted and new ones", async () => {
    await used();
    expect(await isSameMailbox(server(start), store, account.id)).toBe(true);
    expect(await isSameMailbox(server({ INBOX: { uidValidity: 1, mails: [mails[2]!, { uid: 9, date: 1, size: 1 }] } }), store, account.id)).toBe(true);
  });

  it("is the same when its mails have no date after 1970", async () => {
    const { inbox } = await used();
    const old: Mail[] = [-86_400_000, 0].map((date, i) => ({ uid: 11 + i, date, size: 5 }));
    // As fetchDates keeps them.
    store.upsertEmailCacheRows(old.map((m) => ({ accountId: account.id, mailboxId: inbox, uidvalidity: 1, uid: m.uid, internaldate: 1, size: m.size })));
    expect(await isSameMailbox(server({ INBOX: { uidValidity: 1, mails: [...mails, ...old] } }), store, account.id)).toBe(true);
  });

  it("is another one when the numbering is, or when the same numbers are other mails, or nothing can be compared", async () => {
    await used();
    expect(await isSameMailbox(server({ INBOX: { uidValidity: 7, mails } }), store, account.id)).toBe(false);
    expect(await isSameMailbox(server({ INBOX: { uidValidity: 1, mails: others } }), store, account.id)).toBe(false);
    expect(await isSameMailbox(server({ INBOX: { uidValidity: 1, mails: [] } }), store, account.id)).toBe(false);
    expect(await isSameMailbox(server({}), store, account.id)).toBe(false);
  });

  it("isn't proven to be the same while no mail was ever read from it", async () => {
    await listMailboxes(server(start), account, store);
    expect(await isSameMailbox(server(start), store, account.id)).toBe(false);
  });

  // What a device registered or uploaded, and a part of a mail kept for a download.
  const things = () => [
    store.listPushSubscriptions(account.id).length,
    store.getUpload("up", account.id) ? 1 : 0,
    store.getCachedBlob("part", account.id) ? 1 : 0,
  ];
  it.each([
    ["stay when only sending moved", false, false, [1, 1, 1]],
    ["lose the cached mail parts when reading moved, even to the same mailbox", true, false, [1, 1, 0]],
    ["all go with another mailbox", true, true, [0, 0, 0]],
  ])("push subscriptions, uploads and mail parts %s", (_what, moved, another, left) => {
    store.insertPushSubscription({ id: "p", accountId: account.id, deviceClientId: "d", url: "https://push.example/1", types: null, verificationCode: null, verified: true, createdAt: Date.now() } as never);
    store.putUpload({ id: "up", accountId: account.id, ctype: "text/plain", body: Buffer.from("x") });
    store.putCachedBlob({ id: "part", accountId: account.id, ctype: null, body: Buffer.from("x"), ttlMs: 60_000 } as never);
    expect(things()).toEqual([1, 1, 1]);
    store.forgetLogin(account.id, moved);
    store.settleAccount(account.id, another);
    expect(things()).toEqual(left);
  });

  it("keeps its folder ids and cache when it is the same", async () => {
    const { list } = await used();
    store.settleAccount(account.id, false);
    expect((await listMailboxes(server(start), account, store)).map((m) => m.id)).toEqual(list.map((m) => m.id));
    expect(store.largestCachedFolders(account.id, 5)).toHaveLength(1);
  });

  it("gets new folder ids, an empty cache and a new state when it is another one, and keeps the order and the tree", async () => {
    const { list, inbox } = await used();
    const state = store.getState(account.id, "email");
    store.settleAccount(account.id, true);
    expect(store.largestCachedFolders(account.id, 5)).toEqual([]);
    expect(store.getState(account.id, "email")).toBeGreaterThan(state);
    const now = await listMailboxes(server({ ...start, INBOX: { uidValidity: 1, mails: others } }), account, store);
    expect(now.map((m) => m.id).filter((x) => list.some((m) => m.id === x))).toEqual([]);
    const work = now.find((m) => m.name === "Work")!;
    expect(now.find((m) => m.name === "Old")).toMatchObject({ parentId: work.id, sortOrder: 4 });
    expect(store.db.prepare("SELECT 1 FROM mailbox WHERE id = ?").get(inbox)).toBeUndefined();
  });
});

describe("a folder list without an inbox", () => {
  it("doesn't make the proxy forget the folders and their order", async () => {
    await used();
    await listMailboxes(server({}), account, store, { force: true });
    expect(store.getMailboxSortOrders(account.id).size).toBe(1);
    await listMailboxes(server({ INBOX: start.INBOX }), account, store, { force: true });
    expect(store.getMailboxSortOrders(account.id).size).toBe(0);
  });
});
