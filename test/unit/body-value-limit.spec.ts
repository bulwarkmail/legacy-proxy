// maxBodyValueBytes counts decoded UTF-8 octets on character boundaries,
// treats 0 as unbounded (RFC 8621 §4.1.2), and never caches a truncated
// body value as the message's stored preview.

import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { fetchEmailsBatch } from "../../src/imap/fetcher.js";
import { Store, type AccountRow, type MailboxRow } from "../../src/state/store.js";

let dir: string;
let store: Store;
let account: AccountRow;
let mailbox: MailboxRow;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "body-limit-"));
  store = new Store(dir);
  account = store.upsertAccount({ slug: "a", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  const id = (
    store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES(?, 'INBOX', 1) RETURNING id`).get(account.id) as { id: number }
  ).id;
  mailbox = { id, account_id: account.id, name: "INBOX", parent_id: null, delim: "/", role: "inbox", special_use: null, uidvalidity: 1, highest_modseq: 0, total: 1, unread: 0, subscribed: 1, last_seen: 0 };
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function mockClient(body: Buffer, charset: string) {
  return {
    usable: true,
    fetch: async function* (_set: string, query: { envelope?: boolean; flags?: boolean; bodyParts?: unknown[] }) {
      if (query.envelope) {
        yield {
          uid: 1,
          flags: new Set<string>(),
          size: body.length,
          internalDate: new Date("2026-12-20T10:00:00Z"),
          envelope: { subject: "s", messageId: "<1@example.org>" },
          bodyStructure: { part: "1", type: "text/plain", parameters: { charset }, encoding: "8bit", size: body.length },
          headers: Buffer.from("Message-ID: <1@example.org>\r\n\r\n"),
        };
      } else if (query.bodyParts) {
        yield { uid: 1, bodyParts: new Map([["1", body]]) };
      } else if (query.flags) {
        yield { uid: 1, flags: new Set<string>() };
      }
    },
  } as unknown as ImapFlow;
}

it("truncates UTF-8 on code-point boundaries and counts decoded UTF-8 bytes for non-UTF-8 charsets", async () => {
  const utf8Client = mockClient(Buffer.from("a😀b", "utf8"), "utf-8");
  const r1 = (await fetchEmailsBatch(utf8Client, account, mailbox, [1], { fetchTextBodyValues: true, maxBodyValueBytes: 3, wantsPreview: false })).get(1)!;
  expect(r1.bodyValues["1"]).toEqual({ value: "a", isEncodingProblem: false, isTruncated: true });

  // ISO-8859-1 "äöü" is 3 raw bytes but 6 UTF-8 bytes; limit 4 keeps "äö".
  const latin1Client = mockClient(Buffer.from([0xe4, 0xf6, 0xfc]), "iso-8859-1");
  const r2 = (await fetchEmailsBatch(latin1Client, account, mailbox, [1], { fetchTextBodyValues: true, maxBodyValueBytes: 4, wantsPreview: false })).get(1)!;
  expect(r2.bodyValues["1"]).toEqual({ value: "äö", isEncodingProblem: false, isTruncated: true });
  expect(Buffer.byteLength(r2.bodyValues["1"]!.value, "utf8")).toBeLessThanOrEqual(4);

  // maxBodyValueBytes: 0 means unbounded (RFC 8621 §4.1.2).
  const r0 = (await fetchEmailsBatch(utf8Client, account, mailbox, [1], { fetchTextBodyValues: true, maxBodyValueBytes: 0, wantsPreview: false })).get(1)!;
  expect(r0.bodyValues["1"]).toEqual({ value: "a😀b", isEncodingProblem: false, isTruncated: false });
});

it("does not cache a truncated bodyValue as the stored preview", async () => {
  const client = mockClient(Buffer.from("Hello world, this is a full message preview.", "utf8"), "utf-8");
  const first = (await fetchEmailsBatch(client, account, mailbox, [1], { fetchTextBodyValues: true, maxBodyValueBytes: 5, wantsPreview: true }, store)).get(1)!;
  expect(first.bodyValues["1"]).toEqual({ value: "Hello", isEncodingProblem: false, isTruncated: true });
  expect(first.preview).toBe("Hello world, this is a full message preview.");

  // Subsequent cache-backed Email/get sees the full stored preview, not "Hello".
  const second = (await fetchEmailsBatch(client, account, mailbox, [1], { wantsPreview: true }, store)).get(1)!;
  expect(second.preview).toBe("Hello world, this is a full message preview.");
});
