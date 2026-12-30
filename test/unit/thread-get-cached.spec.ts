// Thread/get of a thread already in email_cache opens no folder while none
// has changed, and needs no LIST while the last one is current.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import { listMailboxes, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { threadChanges, threadGet } from "../../src/jmap/methods/threads.js";
import { encodeEmailState } from "../../src/state/states.js";
import { encodeEmailId } from "../../src/mapping/ids.js";

let dir: string;
let store: Store;
// Each test runs a few minutes after the one before, so none finds the
// other's thread index, which is kept by account id.
let clock = Date.now();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: (clock += 5 * 60_000) });
  resetMailboxListCache();
  dir = mkdtempSync(path.join(tmpdir(), "thread-get-"));
  store = new Store(dir);
});

afterEach(() => {
  vi.useRealTimers();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const folder = (name: string, specialUse: string, status: { messages: number; uidNext: number }) => ({
  path: name,
  name,
  delimiter: "/",
  subscribed: true,
  specialUse,
  status: { ...status, unseen: 0, uidValidity: 1n },
});

it("requests a fresh thread list when the deleted message has no known thread", async () => {
  const account = store.upsertAccount({ slug: "a", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  const sinceState = encodeEmailState({ uidvalidity: 0, modseq: store.getState(account.id, "email") });
  store.recordChanges(account.id, "email", { destroyed: ["removed"] });
  const client = { list: async () => [folder("INBOX", "\\Inbox", { messages: 0, uidNext: 2 })] } as unknown as ImapFlow;
  await expect(threadChanges({ accountId: String(account.id), sinceState }, { account, client, store }))
    .rejects.toMatchObject({ type: "cannotCalculateChanges" });
});

it("answers a stored thread without listing folders", async () => {
  const account = store.upsertAccount({
    slug: "a",
    kind: "generic",
    host: "imap.example",
    username: "u",
    vault: Buffer.from("v"),
  });
  const mailbox = store
    .prep(
      `INSERT INTO mailbox(account_id, name, delim, role, total, unread, subscribed, last_seen)
       VALUES(?, 'INBOX', '/', 'inbox', 1, 0, 1, 0) RETURNING id`,
    )
    .get(account.id) as { id: number };
  store.upsertEmailCacheRows([
    {
      accountId: account.id,
      mailboxId: mailbox.id,
      uidvalidity: 1,
      uid: 4,
      threadId: "Tknown",
      internaldate: 1_000,
    },
  ]);
  store.putMailboxScan({
    account_id: account.id,
    mailbox_id: mailbox.id,
    uidvalidity: 1,
    uidnext: 5,
    messages: 1,
    scanned_at: Date.now(),
  });
  let listed = false;
  const client = {
    list: async () => {
      listed = true;
      return [folder("INBOX", "\\Inbox", { messages: 1, uidNext: 5 })];
    },
  };
  await listMailboxes(client as unknown as ImapFlow, account, store);
  listed = false;
  const res = await threadGet(
    { accountId: String(account.id), ids: ["Tknown"] },
    { account, client: client as unknown as ImapFlow, store },
  );
  expect(listed).toBe(false);
  expect(res.notFound).toEqual([]);
  expect(res.list).toHaveLength(1);
  expect(res.list[0]!.emailIds).toHaveLength(1);
});

it("answers a stored Gmail thread with one copy of each message", async () => {
  const account = store.upsertAccount({
    slug: "g",
    kind: "gmail",
    host: "imap.gmail.com",
    username: "u",
    vault: Buffer.from("v"),
  });
  const insertFolder = (name: string, role: string) =>
    (
      store
        .prep(
          `INSERT INTO mailbox(account_id, name, delim, role, total, unread, subscribed, last_seen)
           VALUES(?, ?, '/', ?, 1, 0, 1, 0) RETURNING id`,
        )
        .get(account.id, name, role) as { id: number }
    ).id;
  const inbox = insertFolder("INBOX", "inbox");
  const all = insertFolder("[Gmail]/All Mail", "all");
  for (const [mailboxId, uid] of [
    [inbox, 4],
    [all, 90],
  ] as const) {
    store.upsertEmailCacheRows([
      { accountId: account.id, mailboxId, uidvalidity: 1, uid, threadId: "Tgmail", internaldate: 1_000 },
    ]);
    store.putMailboxScan({
      account_id: account.id,
      mailbox_id: mailboxId,
      uidvalidity: 1,
      uidnext: uid + 1,
      messages: 1,
      scanned_at: Date.now(),
    });
  }
  const client = {
    list: async () => [
      folder("INBOX", "\\Inbox", { messages: 1, uidNext: 5 }),
      { path: "[Gmail]", name: "[Gmail]", delimiter: "/", subscribed: true, flags: new Set(["\\Noselect"]) },
      folder("[Gmail]/All Mail", "\\All", { messages: 1, uidNext: 91 }),
    ],
  };
  const res = await threadGet(
    { accountId: String(account.id), ids: ["Tgmail"] },
    { account, client: client as unknown as ImapFlow, store },
  );
  expect(res.list).toEqual([
    { id: "Tgmail", emailIds: [encodeEmailId({ accountIdx: account.id, mailboxIdx: inbox, uidvalidity: 1, uid: 4 })] },
  ]);
});

it("scans the account when a cached row is not from a completed scan", async () => {
  const account = store.upsertAccount({
    slug: "b",
    kind: "generic",
    host: "imap.example",
    username: "u",
    vault: Buffer.from("v"),
  });
  const mailbox = store
    .prep(
      `INSERT INTO mailbox(account_id, name, delim, role, total, unread, subscribed, last_seen)
       VALUES(?, 'INBOX', '/', 'inbox', 1, 0, 1, 0) RETURNING id`,
    )
    .get(account.id) as { id: number };
  store.upsertEmailCacheRows([
    {
      accountId: account.id,
      mailboxId: mailbox.id,
      uidvalidity: 1,
      uid: 4,
      threadId: "Tknown",
      internaldate: 1_000,
    },
  ]);
  let listed = false;
  const client = {
    mailbox: null as unknown,
    list: async () => {
      listed = true;
      return [
        {
          path: "INBOX",
          name: "INBOX",
          delimiter: "/",
          subscribed: true,
          specialUse: "\\Inbox",
          status: { messages: 1, unseen: 0, uidNext: 5, uidValidity: 1n },
        },
      ];
    },
    getMailboxLock: async (p: string) => {
      client.mailbox = { path: p, exists: 1, uidNext: 5, uidValidity: 1n };
      return { release: () => {} };
    },
    fetch: async function* () {},
    search: async () => [4],
  };
  await threadGet(
    { accountId: String(account.id), ids: ["Tknown"] },
    { account, client: client as unknown as ImapFlow, store },
  );
  expect(listed).toBe(true);
});

it.each([
  ["the account's mail changed", (accountId: number) => void store.bumpState(accountId, "email")],
  ["the last folder list is older than 30 seconds", () => void vi.setSystemTime(Date.now() + 31_000)],
])("adds a reply that landed in another folder once %s", async (_label, pass) => {
  const account = store.upsertAccount({
    slug: "c",
    kind: "generic",
    host: "imap.example",
    username: "u",
    vault: Buffer.from("v"),
  });
  const mail: Record<string, { uid: number; headers: string }[]> = {
    INBOX: [{ uid: 1, headers: "Message-ID: <a@example.org>\r\n\r\n" }],
    Sent: [],
  };
  const uidNext = (name: string) => (mail[name]!.at(-1)?.uid ?? 0) + 1;
  const opened: string[] = [];
  const client = {
    mailbox: null as unknown,
    list: async () => [
      folder("INBOX", "\\Inbox", { messages: mail.INBOX!.length, uidNext: uidNext("INBOX") }),
      folder("Sent", "\\Sent", { messages: mail.Sent!.length, uidNext: uidNext("Sent") }),
    ],
    getMailboxLock: async (name: string) => {
      opened.push(name);
      client.mailbox = { path: name, exists: mail[name]!.length, uidNext: uidNext(name), uidValidity: 1n };
      return { release: () => {} };
    },
    fetch: async function* () {
      for (const m of mail[opened.at(-1)!]!) {
        yield { uid: m.uid, envelope: {}, internalDate: new Date(m.uid * 1_000), headers: Buffer.from(m.headers) };
      }
    },
    search: async () => mail[opened.at(-1)!]!.map((m) => m.uid),
  };
  const ctx = { account, client: client as unknown as ImapFlow, store };
  const accountId = String(account.id);
  await threadGet({ accountId, ids: ["Tnone"] }, ctx);
  const { thread_id: id } = store.prep(`SELECT thread_id FROM email_cache WHERE account_id = ?`).get(account.id) as { thread_id: string };
  expect((await threadGet({ accountId, ids: [id] }, ctx)).list[0]!.emailIds).toHaveLength(1);

  mail.Sent!.push({ uid: 7, headers: "Message-ID: <b@example.org>\r\nReferences: <a@example.org>\r\n\r\n" });
  pass(account.id);
  opened.length = 0;
  expect((await threadGet({ accountId, ids: [id] }, ctx)).list[0]!.emailIds).toHaveLength(2);
  expect(opened).toEqual(["Sent"]);
});

it("drops stale cached members from an emptied folder and from a rolled uidvalidity before first scan", async () => {
  const account = store.upsertAccount({ slug: "d", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  const inbox = (store.prep(`INSERT INTO mailbox(account_id, name, total) VALUES(?, 'INBOX', 1) RETURNING id`).get(account.id) as { id: number }).id;
  const archive = (store.prep(`INSERT INTO mailbox(account_id, name, total) VALUES(?, 'Archive', 0) RETURNING id`).get(account.id) as { id: number }).id;
  const kept = encodeEmailId({ accountIdx: account.id, mailboxIdx: inbox, uidvalidity: 1, uid: 1 });
  store.upsertEmailCacheRows([
    { accountId: account.id, mailboxId: inbox, uidvalidity: 1, uid: 1, threadId: "T1", internaldate: 1_000 },
    { accountId: account.id, mailboxId: archive, uidvalidity: 1, uid: 2, threadId: "T1", internaldate: 2_000 },
  ]);
  store.putMailboxScan({ account_id: account.id, mailbox_id: inbox, uidvalidity: 1, uidnext: 2, messages: 1, scanned_at: Date.now() });
  const client = {
    list: async () => [
      folder("INBOX", "\\Inbox", { messages: 1, uidNext: 2 }),
      folder("Archive", "\\Archive", { messages: 0, uidNext: 3 }),
    ],
  } as unknown as ImapFlow;
  const res = await threadGet({ accountId: String(account.id), ids: ["T1"] }, { account, client, store });
  expect(res.list).toEqual([{ id: "T1", emailIds: [kept] }]);
});

it("drops pre-scan cached rows under an old uidvalidity when a large folder is scanned", async () => {
  const account = store.upsertAccount({ slug: "e", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  const inbox = (store.prep(`INSERT INTO mailbox(account_id, name, total) VALUES(?, 'INBOX', 25000) RETURNING id`).get(account.id) as { id: number }).id;
  // Stale row cached by Email/get under old uidvalidity 1 before the first scan.
  store.upsertEmailCacheRows([
    { accountId: account.id, mailboxId: inbox, uidvalidity: 1, uid: 9, threadId: "Told", internaldate: 1_000 },
  ]);
  const client = {
    mailbox: null as unknown,
    list: async () => [{
      path: "INBOX", name: "INBOX", delimiter: "/", subscribed: true, specialUse: "\\Inbox",
      status: { messages: 25_000, unseen: 0, uidNext: 25_001, uidValidity: 2n },
    }],
    getMailboxLock: async (name: string) => {
      client.mailbox = { path: name, exists: 25_000, uidNext: 25_001, uidValidity: 2n };
      return { release: () => {} };
    },
    fetch: async function* () {
      yield { uid: 1, envelope: {}, internalDate: new Date(2_000), headers: Buffer.from("Message-ID: <new@example.org>\r\n\r\n") };
    },
  } as unknown as ImapFlow;
  const res = await threadGet({ accountId: String(account.id), ids: ["Told"] }, { account, client, store });
  expect(res.list).toEqual([]);
  expect(res.notFound).toEqual(["Told"]);
});
