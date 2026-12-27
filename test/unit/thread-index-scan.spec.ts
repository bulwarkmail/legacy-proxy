// The thread index used to SELECT every non-empty folder on each build; on
// Gmail, where every label is a folder, that took tens of seconds. Now one
// LIST-STATUS tells which folders moved, and only those are opened.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import { resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { buildThreadIndex } from "../../src/jmap/methods/threads.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "threadscan-"));
  store = new Store(dir);
  resetMailboxListCache();
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Status = { messages: number; uidNext: number; uidValidity: bigint };

function fakeServer(folders: Record<string, Status>) {
  const log = { lists: 0, selects: [] as string[] };
  const client = {
    mailbox: null as unknown,
    list: async () => {
      log.lists++;
      await new Promise((r) => setTimeout(r, 5));
      return Object.entries(folders).map(([p, status]) => ({ path: p, name: p, delimiter: "/", subscribed: true, status: { ...status, unseen: 0 } }));
    },
    getMailboxLock: async (p: string) => {
      log.selects.push(p);
      const st = folders[p]!;
      client.mailbox = { path: p, exists: st.messages, uidNext: st.uidNext, uidValidity: st.uidValidity };
      return { release: () => {} };
    },
    fetch: async function* () {},
    search: async () => [],
  };
  return { client: client as unknown as ImapFlow, log };
}

describe("thread index scan", () => {
  it("opens only the folders whose STATUS moved since the last scan", async () => {
    const folders: Record<string, Status> = {
      INBOX: { messages: 3, uidNext: 10, uidValidity: 1n },
      "[Gmail]/All Mail": { messages: 9, uidNext: 50, uidValidity: 1n },
      Work: { messages: 2, uidNext: 7, uidValidity: 1n },
      Empty: { messages: 0, uidNext: 1, uidValidity: 1n },
    };
    const { client, log } = fakeServer(folders);
    const account = store.upsertAccount({ slug: "a", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") });
    const ctx = { account, client, store };

    await buildThreadIndex(ctx);
    expect(log.selects.sort()).toEqual(["INBOX", "Work", "[Gmail]/All Mail"]);

    log.selects = [];
    store.bumpState(account.id, "email");
    await buildThreadIndex(ctx);
    expect(log.selects).toEqual([]);

    folders.INBOX = { messages: 4, uidNext: 11, uidValidity: 1n };
    folders["[Gmail]/All Mail"] = { messages: 10, uidNext: 51, uidValidity: 1n };
    store.bumpState(account.id, "email");
    await buildThreadIndex(ctx);
    expect(log.selects.sort()).toEqual(["INBOX", "[Gmail]/All Mail"]);
  });

  it("keeps a folder's messages when the server refuses the search, and looks again", async () => {
    const folders: Record<string, Status> = { INBOX: { messages: 1, uidNext: 2, uidValidity: 1n } };
    const { client } = fakeServer(folders);
    const account = store.upsertAccount({ slug: "c", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
    const ctx = { account, client, store };
    await buildThreadIndex(ctx);
    const { id } = store.prep(`SELECT id FROM mailbox WHERE account_id = ?`).get(account.id) as { id: number };
    store.upsertEmailCacheRows([1, 2, 3].map((uid) => ({ accountId: account.id, mailboxId: id, uidvalidity: 1, uid, threadId: `T${uid}` })));
    const uids = () => store.getEmailCacheUids(account.id, id).sort((a, b) => a - b);

    folders.INBOX = { messages: 2, uidNext: 4, uidValidity: 1n };
    const answer = (found: number[] | false) => ((client as unknown as { search: unknown }).search = async () => found);
    answer(false);
    store.bumpState(account.id, "email");
    await buildThreadIndex(ctx);
    expect(uids()).toEqual([1, 2, 3]);

    answer([1, 3]);
    store.bumpState(account.id, "email");
    await buildThreadIndex(ctx);
    expect(uids()).toEqual([1, 3]);
  });

  it("indexes a message of which only the date is kept, and drops the date of one that is gone", async () => {
    const folders: Record<string, Status> = { INBOX: { messages: 3, uidNext: 4, uidValidity: 1n } };
    const { client } = fakeServer(folders);
    const account = store.upsertAccount({ slug: "d", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
    const ctx = { account, client, store };
    await buildThreadIndex(ctx);
    const { id } = store.prep(`SELECT id FROM mailbox WHERE account_id = ?`).get(account.id) as { id: number };
    const row = (uid: number) => ({ accountId: account.id, mailboxId: id, uidvalidity: 1, uid, internaldate: 1000 * uid });
    store.upsertEmailCacheRows([{ ...row(1), threadId: "T1" }, row(2), row(3)]);

    folders.INBOX = { messages: 2, uidNext: 4, uidValidity: 1n };
    const fetched: string[] = [];
    Object.assign(client, {
      search: async () => [1, 2],
      fetch: async function* (range: string) {
        fetched.push(range);
        if (range === "2") yield { uid: 2, envelope: { messageId: "<two@test>" }, internalDate: new Date(2000) };
      },
    });
    store.bumpState(account.id, "email");
    const index = await buildThreadIndex(ctx);
    expect(fetched).toContain("2");
    expect(index.byEmail.size).toBe(2);
    expect(store.emailDates(account.id, id, 1, [1, 2, 3]).map(([uid]) => uid)).toEqual([1, 2]);
  });

  it("shares one build between requests that arrive together", async () => {
    const { client, log } = fakeServer({ INBOX: { messages: 1, uidNext: 2, uidValidity: 1n } });
    const account = store.upsertAccount({ slug: "b", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
    const ctx = { account, client, store };
    await Promise.all([buildThreadIndex(ctx), buildThreadIndex(ctx), buildThreadIndex(ctx)]);
    expect(log.lists).toBe(1);
    expect(log.selects).toEqual(["INBOX"]);
  });
});
