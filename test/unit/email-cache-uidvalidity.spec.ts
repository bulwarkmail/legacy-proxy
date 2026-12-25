// email_cache holds one row per folder and UID. A row stored under one
// UIDVALIDITY says nothing about the message another one gives that UID.

import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Store, type EmailCacheUpsert } from "../../src/state/store.js";

let dir: string;
let store: Store;
let key: { accountId: number; mailboxId: number; uid: number };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "email-cache-"));
  store = new Store(dir);
  const account = store.upsertAccount({ slug: "a", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  const mailbox = store
    .prep(`INSERT INTO mailbox(account_id, name) VALUES(?, 'INBOX') RETURNING id`)
    .get(account.id) as { id: number };
  key = { accountId: account.id, mailboxId: mailbox.id, uid: 4 };
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const full: Omit<EmailCacheUpsert, "accountId" | "mailboxId" | "uid" | "uidvalidity"> = {
  threadId: "Told",
  internaldate: 5_000,
  size: 10,
  envelope: '{"subject":"first"}',
  bodystructure: '{"type":"text/plain"}',
  headersRaw: Buffer.from("Subject: first\r\n"),
  headersFull: true,
  preview: "first",
};
const row = (uidvalidity: number) => store.getEmailCacheRows(key.accountId, key.mailboxId, uidvalidity, [key.uid]).get(key.uid);

it("keeps what is known of a message when only its date is stored again", () => {
  store.upsertEmailCacheRows([{ ...key, uidvalidity: 1, ...full }]);
  store.upsertEmailCacheRows([{ ...key, uidvalidity: 1, internaldate: 5_000 }]);
  expect(row(1)).toMatchObject({ envelope: full.envelope, thread_id: "Told", headers_full: 1, preview: "first" });
});

it("starts a message over when its UID comes under another UIDVALIDITY", () => {
  store.upsertEmailCacheRows([{ ...key, uidvalidity: 1, ...full }]);
  store.upsertEmailCacheRows([{ ...key, uidvalidity: 2, internaldate: 3_000 }]);
  expect(row(1)).toBeUndefined();
  expect(row(2)).toMatchObject({
    internaldate: 3_000,
    thread_id: null,
    size: null,
    envelope: null,
    bodystructure: null,
    headers_raw: null,
    headers_full: 0,
    preview: null,
  });
});
