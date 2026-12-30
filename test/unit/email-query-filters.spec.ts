import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import { emailQuery, resetFolderSearchCache } from "../../src/jmap/methods/email.js";
import { listMailboxes, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { decodeMailboxId, encodeEmailId } from "../../src/mapping/ids.js";

interface FakeMsg {
  uid: number;
  messageId: string;
  inReplyTo?: string;
  references?: string;
  flags: string[];
  date: Date;
}

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "emailquery-filters-"));
  store = new Store(dir);
  resetFolderSearchCache();
  resetMailboxListCache();
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function matchSearch(msg: FakeMsg, q: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(q)) {
    if (k === "all") continue;
    if (k === "seen" && v === true && !msg.flags.includes("\\Seen")) return false;
    if (k === "unseen" && v === true && msg.flags.includes("\\Seen")) return false;
    if (k === "flagged" && v === true && !msg.flags.includes("\\Flagged")) return false;
    if (k === "unflagged" && v === true && msg.flags.includes("\\Flagged")) return false;
    if (k === "answered" && v === true && !msg.flags.includes("\\Answered")) return false;
    if (k === "or" && Array.isArray(v) && !v.some((sub) => matchSearch(msg, sub as Record<string, unknown>))) return false;
    if (k === "not" && v && typeof v === "object" && matchSearch(msg, v as Record<string, unknown>)) return false;
  }
  return true;
}

function fakeServer(folders: Record<string, FakeMsg[]>) {
  const searched: Array<{ folder: string; query: Record<string, unknown> }> = [];
  let held: Promise<void> = Promise.resolve();
  const client = {
    mailbox: false as unknown,
    list: async () =>
      Object.entries(folders).map(([p, msgs]) => ({
        path: p,
        name: p,
        delimiter: "/",
        subscribed: true,
        specialUse: p === "INBOX" ? "\\Inbox" : p === "Trash" ? "\\Trash" : undefined,
        status: {
          messages: msgs.length,
          unseen: msgs.filter((m) => !m.flags.includes("\\Seen")).length,
          uidNext: Math.max(0, ...msgs.map((m) => m.uid)) + 1,
          uidValidity: 7n,
        },
      })),
    getMailboxLock: async (p: string) => {
      const prev = held;
      let release!: () => void;
      held = new Promise<void>((r) => (release = r));
      await prev;
      const msgs = folders[p] ?? [];
      client.mailbox = {
        path: p,
        exists: msgs.length,
        uidValidity: 7n,
        uidNext: Math.max(0, ...msgs.map((m) => m.uid)) + 1,
      };
      let done = false;
      return { release: () => { if (!done) { done = true; release(); } } };
    },
    noop: async () => {},
    search: async (q: Record<string, unknown>) => {
      const p = (client.mailbox as { path: string }).path;
      searched.push({ folder: p, query: q });
      return (folders[p] ?? []).filter((m) => matchSearch(m, q)).map((m) => m.uid);
    },
    fetch: async function* (range: string) {
      const p = (client.mailbox as { path: string }).path;
      const msgs = folders[p] ?? [];
      const wanted = range.includes(":")
        ? msgs.filter((m) => m.uid >= Number(range.split(":")[0]))
        : new Set(range.split(",").map(Number));
      for (const m of msgs) {
        if (Array.isArray(wanted) ? !wanted.includes(m) : !wanted.has(m.uid)) continue;
        const headers =
          `Message-ID: ${m.messageId}\r\n` +
          (m.inReplyTo ? `In-Reply-To: ${m.inReplyTo}\r\n` : "") +
          (m.references ? `References: ${m.references}\r\n` : "") +
          `Subject: msg ${m.uid}\r\n\r\n`;
        yield {
          uid: m.uid,
          flags: new Set(m.flags),
          internalDate: m.date,
          envelope: { messageId: m.messageId, subject: `msg ${m.uid}` },
          headers: Buffer.from(headers),
        };
      }
    },
  };
  return { client: client as unknown as ImapFlow, searched };
}

it("filters Email/query by someInThreadHaveKeyword, allInThreadHaveKeyword and noneInThreadHaveKeyword", async () => {
  const account = store.upsertAccount({ slug: "t", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  store.bumpState(account.id, "email");
  const { client } = fakeServer({
    INBOX: [
      { uid: 1, messageId: "<t1-a@example.org>", flags: ["\\Seen"], date: new Date("2026-10-01T10:00:00Z") },
      { uid: 2, messageId: "<t1-b@example.org>", inReplyTo: "<t1-a@example.org>", flags: ["\\Seen", "\\Answered"], date: new Date("2026-10-01T11:00:00Z") },
      { uid: 3, messageId: "<t2-a@example.org>", flags: ["\\Seen", "\\Flagged"], date: new Date("2026-10-01T12:00:00Z") },
      { uid: 4, messageId: "<t3-a@example.org>", flags: [], date: new Date("2026-10-01T13:00:00Z") },
    ],
    Sent: [
      { uid: 10, messageId: "<t1-c@example.org>", inReplyTo: "<t1-b@example.org>", references: "<t1-a@example.org> <t1-b@example.org>", flags: ["\\Seen"], date: new Date("2026-10-01T11:30:00Z") },
    ],
  });
  const ctx = { account, client, store };
  const boxes = await listMailboxes(client, account, store);
  const inboxIdx = decodeMailboxId(boxes.find((m) => m.name === "INBOX")!.id).mailboxIdx;
  const sentIdx = decodeMailboxId(boxes.find((m) => m.name === "Sent")!.id).mailboxIdx;
  const eid = (mailboxIdx: number, uid: number) => encodeEmailId({ accountIdx: account.id, mailboxIdx, uidvalidity: 7, uid });

  const someAns = await emailQuery({ accountId: String(account.id), filter: { someInThreadHaveKeyword: "$answered" } } as never, ctx as never);
  expect(someAns.ids.sort()).toEqual([eid(inboxIdx, 1), eid(inboxIdx, 2), eid(sentIdx, 10)].sort());

  const allSeen = await emailQuery({ accountId: String(account.id), filter: { allInThreadHaveKeyword: "$seen" } } as never, ctx as never);
  expect(allSeen.ids.sort()).toEqual([eid(inboxIdx, 1), eid(inboxIdx, 2), eid(inboxIdx, 3), eid(sentIdx, 10)].sort());

  const allAns = await emailQuery({ accountId: String(account.id), filter: { allInThreadHaveKeyword: "$answered" } } as never, ctx as never);
  expect(allAns.ids).toEqual([]);

  const noneAns = await emailQuery({ accountId: String(account.id), filter: { noneInThreadHaveKeyword: "$answered" } } as never, ctx as never);
  expect(noneAns.ids.sort()).toEqual([eid(inboxIdx, 3), eid(inboxIdx, 4)].sort());

  await expect(
    emailQuery({ accountId: String(account.id), filter: { operator: "OR", conditions: [{ someInThreadHaveKeyword: "$answered" }, { hasKeyword: "$flagged" }] } } as never, ctx as never),
  ).rejects.toMatchObject({ type: "unsupportedFilter" });
});

it("evaluates inMailbox and inMailboxOtherThan inside OR and NOT per folder", async () => {
  const account = store.upsertAccount({ slug: "m", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  store.bumpState(account.id, "email");
  const { client, searched } = fakeServer({
    INBOX: [
      { uid: 1, messageId: "<i1@example.org>", flags: ["\\Seen"], date: new Date("2026-10-01T10:00:00Z") },
      { uid: 2, messageId: "<i2@example.org>", flags: [], date: new Date("2026-10-01T11:00:00Z") },
    ],
    Archive: [
      { uid: 10, messageId: "<a1@example.org>", flags: ["\\Seen"], date: new Date("2026-10-01T12:00:00Z") },
      { uid: 11, messageId: "<a2@example.org>", flags: ["\\Flagged"], date: new Date("2026-10-01T13:00:00Z") },
    ],
    Trash: [
      { uid: 20, messageId: "<tr1@example.org>", flags: ["\\Seen"], date: new Date("2026-10-01T14:00:00Z") },
    ],
  });
  const ctx = { account, client, store };
  const boxes = await listMailboxes(client, account, store);
  const idOf = (name: string) => boxes.find((m) => m.name === name)!.id;
  const idxOf = (name: string) => decodeMailboxId(idOf(name)).mailboxIdx;
  const eid = (name: string, uid: number) => encodeEmailId({ accountIdx: account.id, mailboxIdx: idxOf(name), uidvalidity: 7, uid });

  // (inMailbox=INBOX AND $seen) OR $flagged must include INBOX uid 1 and Archive uid 11,
  // and must NOT leak Archive uid 10 or Trash uid 20 (which are $seen outside INBOX).
  const nested = await emailQuery(
    {
      accountId: String(account.id),
      filter: {
        operator: "OR",
        conditions: [
          { operator: "AND", conditions: [{ inMailbox: idOf("INBOX") }, { hasKeyword: "$seen" }] },
          { hasKeyword: "$flagged" },
        ],
      },
    } as never,
    ctx as never,
  );
  expect(nested.ids.sort()).toEqual([eid("INBOX", 1), eid("Archive", 11)].sort());

  // NOT (inMailbox=Trash) skips Trash completely and returns INBOX + Archive.
  searched.length = 0;
  const notTrash = await emailQuery(
    { accountId: String(account.id), filter: { operator: "NOT", conditions: [{ inMailbox: idOf("Trash") }] } } as never,
    ctx as never,
  );
  expect(notTrash.ids.sort()).toEqual([eid("INBOX", 1), eid("INBOX", 2), eid("Archive", 10), eid("Archive", 11)].sort());
  expect(searched.map((s) => s.folder)).not.toContain("Trash");

  // NOT (inMailbox=INBOX AND $seen) keeps unseen INBOX (uid 2) plus everything outside INBOX.
  const notInboxSeen = await emailQuery(
    {
      accountId: String(account.id),
      filter: {
        operator: "NOT",
        conditions: [{ operator: "AND", conditions: [{ inMailbox: idOf("INBOX") }, { hasKeyword: "$seen" }] }],
      },
    } as never,
    ctx as never,
  );
  expect(notInboxSeen.ids.sort()).toEqual([eid("INBOX", 2), eid("Archive", 10), eid("Archive", 11), eid("Trash", 20)].sort());

  // Conflicting inMailbox conditions in AND match nothing.
  const conflict = await emailQuery(
    {
      accountId: String(account.id),
      filter: { operator: "AND", conditions: [{ inMailbox: idOf("INBOX") }, { inMailbox: idOf("Archive") }] },
    } as never,
    ctx as never,
  );
  expect(conflict.ids).toEqual([]);

  // Non-mailbox local predicates inside OR still throw unsupportedFilter even alongside inMailbox.
  await expect(
    emailQuery(
      {
        accountId: String(account.id),
        filter: { operator: "OR", conditions: [{ inMailbox: idOf("INBOX"), hasAttachment: true }, { hasKeyword: "$flagged" }] },
      } as never,
      ctx as never,
    ),
  ).rejects.toMatchObject({ type: "unsupportedFilter" });
});
