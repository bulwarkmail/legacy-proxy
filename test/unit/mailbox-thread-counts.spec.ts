// Mailbox/get reports distinct conversations in totalThreads and unreadThreads,
// not raw message counts, and keeps them in step after flag changes.

import { beforeEach, expect, it } from "vitest";
import type { ImapFlow } from "imapflow";
import { emailSet } from "../../src/jmap/methods/email.js";
import { mailboxGet, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { fakeFolders } from "./fake-folders.js";

beforeEach(() => resetMailboxListCache());

it("counts distinct threads and unread threads instead of messages", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const addWith = (folder: string, headers: string, flags: string[] = []) => {
    const mid = /^message-id:\s*(\S+)/im.exec(headers)?.[1] ?? "<m@example.org>";
    const id = f.add(folder, mid, new Date("2026-12-14T10:00:00Z"), flags);
    const m = f.folders[folder]!.messages.at(-1)!;
    m.source = Buffer.from(`${headers}\r\n\r\nhello\r\n`);
    m.size = m.source.length;
    return id;
  };

  // INBOX: 4 messages in 2 conversations.
  // Thread A: 2 unread. Thread B: 2 read.
  const a1 = addWith("INBOX", "Message-ID: <a1@example.org>");
  const a2 = addWith("INBOX", "Message-ID: <a2@example.org>\r\nReferences: <a1@example.org>");
  addWith("INBOX", "Message-ID: <b1@example.org>", ["\\Seen"]);
  addWith("INBOX", "Message-ID: <b2@example.org>\r\nIn-Reply-To: <b1@example.org>", ["\\Seen"]);

  // Archive: 3 messages in 1 conversation, 2 unread.
  addWith("Archive", "Message-ID: <c1@example.org>");
  addWith("Archive", "Message-ID: <c2@example.org>\r\nReferences: <c1@example.org>");
  addWith("Archive", "Message-ID: <c3@example.org>\r\nReferences: <c1@example.org>", ["\\Seen"]);

  // Report live unseen counts accurately on STATUS and LIST.
  const countUnseen = (name: string) => f.folders[name]!.messages.filter((m) => !m.flags.has("\\Seen")).length;
  const origList = f.ctx.client.list.bind(f.ctx.client);
  f.ctx.client.list = async () =>
    (await origList()).map((row) => ({
      ...row,
      status: row.status ? { ...row.status, unseen: countUnseen(row.path) } : row.status,
    }));
  const origStatus = f.ctx.client.status.bind(f.ctx.client);
  f.ctx.client.status = async (name, query) => {
    const st = await origStatus(name, query);
    return st ? { ...st, unseen: countUnseen(name) } : st;
  };

  const first = await mailboxGet({ accountId: f.accountId, ids: null }, f.ctx);
  expect(first.list.find((m) => m.name === "INBOX")).toMatchObject({
    totalEmails: 4,
    unreadEmails: 2,
    totalThreads: 2,
    unreadThreads: 1,
  });
  expect(first.list.find((m) => m.name === "Archive")).toMatchObject({
    totalEmails: 3,
    unreadEmails: 2,
    totalThreads: 1,
    unreadThreads: 1,
  });

  // Marking one message in Thread A read leaves Thread A still unread (1 unread thread).
  await emailSet({ accountId: f.accountId, update: { [a1]: { "keywords/$seen": true } } }, f.ctx);
  const afterOne = await mailboxGet({ accountId: f.accountId, ids: null }, f.ctx);
  expect(afterOne.list.find((m) => m.name === "INBOX")).toMatchObject({
    totalEmails: 4,
    unreadEmails: 1,
    totalThreads: 2,
    unreadThreads: 1,
  });

  // Marking the second message in Thread A read brings unreadThreads to 0.
  await emailSet({ accountId: f.accountId, update: { [a2]: { "keywords/$seen": true } } }, f.ctx);
  const afterBoth = await mailboxGet({ accountId: f.accountId, ids: null }, f.ctx);
  expect(afterBoth.list.find((m) => m.name === "INBOX")).toMatchObject({
    totalEmails: 4,
    unreadEmails: 0,
    totalThreads: 2,
    unreadThreads: 0,
  });
});

it("falls back to message counts on a minimal client without mailbox locks", async () => {
  const f = fakeFolders(["INBOX"]);
  const client = {
    list: async () => [{
      path: "INBOX", name: "INBOX", delimiter: "/", subscribed: true, flags: new Set<string>(),
      status: { path: "INBOX", messages: 3, unseen: 2, uidNext: 4, uidValidity: 100n },
    }],
  } as unknown as ImapFlow;
  const res = await mailboxGet({ accountId: f.accountId, ids: null }, { ...f.ctx, client });
  expect(res.list[0]).toMatchObject({ totalEmails: 3, unreadEmails: 2, totalThreads: 3, unreadThreads: 2 });
});
