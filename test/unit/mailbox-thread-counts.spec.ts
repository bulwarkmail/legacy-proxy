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

it("updates totalThreads and unreadThreads after a same-count draft replacement", async () => {
  const f = fakeFolders(["INBOX", "Drafts"]);
  const addWith = (folder: string, headers: string, flags: string[] = []) => {
    const mid = /^message-id:\s*(\S+)/im.exec(headers)?.[1] ?? "<m@example.org>";
    const id = f.add(folder, mid, new Date("2026-12-14T10:00:00Z"), flags);
    const m = f.folders[folder]!.messages.at(-1)!;
    m.source = Buffer.from(`${headers}\r\n\r\nhello\r\n`);
    m.size = m.source.length;
    return id;
  };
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
  // Simulate real IMAP: keeping a folder selected does NOT refresh mailbox.uidNext on APPEND/EXPUNGE.
  const origLock = f.ctx.client.getMailboxLock.bind(f.ctx.client);
  let stickyBox: { path: string; exists: number; uidNext?: number; uidValidity: bigint } | null = null;
  f.ctx.client.getMailboxLock = async (name: string) => {
    if (stickyBox && stickyBox.path === name) {
      stickyBox.exists = f.folders[name]!.messages.length;
      return { release: () => {} };
    }
    const lock = await origLock(name);
    stickyBox = f.ctx.client.mailbox as unknown as typeof stickyBox;
    return lock;
  };

  // Drafts starts with 3 messages in 2 threads (2 in thread A, 1 in thread B), all unread.
  addWith("Drafts", "Message-ID: <da1@example.org>");
  addWith("Drafts", "Message-ID: <da2@example.org>\r\nReferences: <da1@example.org>");
  const oldDraft = addWith("Drafts", "Message-ID: <db1@example.org>");

  const before = await mailboxGet({ accountId: f.accountId, ids: null }, f.ctx);
  expect(before.list.find((m) => m.name === "Drafts")).toMatchObject({
    totalEmails: 3,
    unreadEmails: 3,
    totalThreads: 2,
    unreadThreads: 2,
  });

  // Replace oldDraft (thread B) with a brand-new draft in its own thread C in one Email/set.
  // Total messages stays 3, distinct threads stays 2 (not 1!).
  // Drafts is ALREADY selected on ctx.client with stale mailbox.uidNext = 4!
  await emailSet(
    {
      accountId: f.accountId,
      create: {
        d: {
          mailboxIds: f.in("Drafts"),
          messageId: ["dc1@example.org"],
          keywords: { $draft: true },
          bodyValues: { "1": { value: "updated draft" } },
          textBody: [{ partId: "1" }],
        },
      },
      destroy: [oldDraft],
    },
    f.ctx,
  );

  const after = await mailboxGet({ accountId: f.accountId, ids: null }, f.ctx);
  expect(after.list.find((m) => m.name === "Drafts")).toMatchObject({
    totalEmails: 3,
    unreadEmails: 3,
    totalThreads: 2,
    unreadThreads: 2,
  });

  // Now replace one message from thread A with a new standalone thread D -> totalThreads rises 2 -> 3!
  const draftA1 = f.emailId("Drafts", 1);
  await emailSet(
    {
      accountId: f.accountId,
      create: {
        d2: {
          mailboxIds: f.in("Drafts"),
          messageId: ["dd1@example.org"],
          keywords: { $draft: true },
          bodyValues: { "1": { value: "another draft" } },
          textBody: [{ partId: "1" }],
        },
      },
      destroy: [draftA1],
    },
    f.ctx,
  );

  const afterSecond = await mailboxGet({ accountId: f.accountId, ids: null }, f.ctx);
  expect(afterSecond.list.find((m) => m.name === "Drafts")).toMatchObject({
    totalEmails: 3,
    unreadEmails: 3,
    totalThreads: 3,
    unreadThreads: 3,
  });
});
