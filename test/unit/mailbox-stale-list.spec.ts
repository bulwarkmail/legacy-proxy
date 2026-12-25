// A folder list that is past its short TTL is still usable. The recount must
// not block the request, and a failed dial must not crash the process.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import { listMailboxes, liveMailboxStatus, mailboxSet } from "../../src/jmap/methods/mailbox.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mbox-stale-"));
  store = new Store(dir);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function client(lists: { n: number }) {
  return {
    list: async () => {
      lists.n += 1;
      return [
        {
          path: "INBOX",
          name: "INBOX",
          delimiter: "/",
          subscribed: true,
          specialUse: "\\Inbox",
          status: { messages: 1, unseen: 0, uidNext: 2, uidValidity: 1n },
        },
      ];
    },
  } as unknown as ImapFlow;
}

it("returns a stale list and swallows a failed background dial", async () => {
  const lists = { n: 0 };
  const account = store.upsertAccount({
    slug: "a",
    kind: "generic",
    host: "imap.example",
    username: "u",
    vault: Buffer.from("v"),
  });
  const imap = client(lists);
  const first = await listMailboxes(imap, account, store);
  expect(lists.n).toBe(1);
  vi.advanceTimersByTime(31_000);
  const pool = {
    acquire: async () => {
      throw new Error("dial failed");
    },
  };
  const again = await listMailboxes(imap, account, store, { pool: pool as never });
  expect(again.map((m) => m.name)).toEqual(first.map((m) => m.name));
  expect(lists.n).toBe(1);
  await Promise.resolve();
  await vi.runAllTimersAsync();
  expect(lists.n).toBe(1);
});

it("lists again when the mailbox state has moved", async () => {
  const lists = { n: 0 };
  const account = store.upsertAccount({
    slug: "b",
    kind: "generic",
    host: "imap.example",
    username: "u",
    vault: Buffer.from("v"),
  });
  const imap = client(lists);
  await listMailboxes(imap, account, store, { force: true });
  expect(lists.n).toBe(1);
  store.bumpState(account.id, "mailbox");
  vi.advanceTimersByTime(31_000);
  const pool = { acquire: async () => { throw new Error("should not dial"); } };
  await listMailboxes(imap, account, store, { pool: pool as never });
  expect(lists.n).toBe(2);
});

it("keeps a renamed folder's id when a list from before the rename arrives after it", async () => {
  const account = store.upsertAccount({ slug: "c", kind: "generic", host: "imap.example", username: "u", vault: Buffer.from("v") });
  const folders = ["INBOX", "Bills"];
  const answer = () =>
    folders.map((p) => ({ path: p, name: p, delimiter: "/", subscribed: true, status: { messages: 0, unseen: 0, uidNext: 1, uidValidity: 1n } }));
  const imap = {
    list: async () => answer(),
    mailboxRename: async (from: string, to: string) => {
      folders[folders.indexOf(from)] = to;
      return { path: from, newPath: to };
    },
  } as unknown as ImapFlow;
  const id = (await listMailboxes(imap, account, store, { force: true })).find((m) => m.name === "Bills")!.id;

  const old = answer();
  old[0]!.status.uidNext = 5;
  let arrive!: () => void;
  const slow = { list: () => new Promise((resolve) => (arrive = () => resolve(old))) } as unknown as ImapFlow;
  const refresh = listMailboxes(slow, account, store, { force: true });
  await mailboxSet({ accountId: String(account.id), update: { [id]: { name: "Invoices" } } }, { account, client: imap, store });
  arrive();
  await refresh;
  // What it says about new mail still counts.
  expect(liveMailboxStatus(account.id, "INBOX")?.uidNext).toBe(5);

  const after = await listMailboxes(imap, account, store, { force: true });
  expect(after.find((m) => m.name === "Invoices")?.id).toBe(id);
  expect(after).toHaveLength(2);
});
