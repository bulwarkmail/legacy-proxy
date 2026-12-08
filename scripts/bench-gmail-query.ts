// Times Email/query on a synthetic large Gmail Inbox: the first page, the
// page after it by anchor (what Sterna asks on every refresh), the same
// anchor query again from the cache, and the anchor query after new mail
// changed the account state. Gmail is a local fake: the numbers are the
// proxy's own time plus how many Gmail calls it made.
//
//   npx tsx scripts/bench-gmail-query.ts [messages] [mapped drafts]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { GmailStore } from "../src/gmail/store.js";
import { GmailMail } from "../src/gmail/mail.js";
import { GMAIL_MODIFY } from "../src/gmail/config.js";

const total = Number(process.argv[2] ?? 69_000);
const drafts = Number(process.argv[3] ?? 200);
const email = "bench@gmail.com";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmail-bench-"));
const store = new GmailStore(dir, crypto.randomBytes(32));
const labels = ["INBOX", "UNREAD", "SENT", "TRASH", "SPAM", "DRAFT"].map((id) => ({
  id,
  name: id,
  type: "system",
  messagesTotal: 0,
  messagesUnread: 0,
}));
let historyId = 100;
await store.save(
  email,
  { mech: "XOAUTH2", username: email, refreshToken: "refresh", scopes: [GMAIL_MODIFY] },
  { profile: { emailAddress: email, historyId: String(historyId), messagesTotal: total, threadsTotal: total }, labels },
);
// Newest first, as Gmail lists them.
let ids = Array.from({ length: total }, (_, i) => "m" + (total - i).toString(16).padStart(12, "0"));
// Sent drafts keep their first id: these rows map a current id to it.
for (let i = 0; i < drafts; i++) store.rememberDraft(email, "orig" + i, "draft" + i, ids[i * 7]!);
let calls = 0;
const get = async (resource: string, _cost: number, params: Record<string, string> = {}) => {
  calls++;
  if (resource === "profile")
    return { emailAddress: email, historyId: String(historyId), messagesTotal: ids.length, threadsTotal: ids.length };
  if (resource === "labels") return { labels };
  if (resource.startsWith("labels/")) {
    const id = resource.slice(7);
    return { ...labels.find((l) => l.id === id)!, messagesTotal: id === "INBOX" ? ids.length : 0, messagesUnread: 0 };
  }
  if (resource === "messages") {
    const size = Number(params.maxResults ?? 100);
    const start = Number(params.pageToken ?? 0);
    return {
      messages: ids.slice(start, start + size).map((id) => ({ id, threadId: "t" + id })),
      ...(start + size < ids.length ? { nextPageToken: String(start + size) } : {}),
    };
  }
  if (resource === "history") return { historyId: String(historyId), history: [] };
  throw Error("Unexpected resource " + resource);
};
const mail = new GmailMail(email, { get } as never, store);
const query = mail.methods()["Email/query"]!;
const base = { accountId: mail.accountId, filter: { inMailbox: "l_INBOX" }, sort: [{ property: "receivedAt", isAscending: false }], limit: 100 };
async function run(label: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  calls = 0;
  const began = performance.now();
  const r = (await query({ ...base, ...args })) as Record<string, unknown>;
  const ms = performance.now() - began;
  console.log(`${label.padEnd(36)} ${ms.toFixed(0).padStart(6)} ms  ${String(calls).padStart(4)} Gmail calls  position ${r.position}`);
  return r;
}
console.log(`${total} messages in the Inbox, ${drafts} draft id mappings`);
const first = await run("first page", {});
const anchor = (first.ids as string[]).at(-1)!;
await run("next page by anchor, cold", { anchor, anchorOffset: 1 });
await run("next page by anchor, cached", { anchor, anchorOffset: 1 });
await run("next page by anchor, cached again", { anchor, anchorOffset: 1 });
// New mail: Gmail's history moves and the account state with it.
ids = ["mnew", ...ids];
historyId++;
store.forget(email, [], []);
await run("next page by anchor, after new mail", { anchor, anchorOffset: 1 });
const deep = (await run("page at position 5000", { position: 5000 })).ids as string[];
await run("anchor deep in the folder (5100)", { anchor: deep.at(-1)!, anchorOffset: 1 });
await run("anchor deep in the folder, cached", { anchor: deep.at(-1)!, anchorOffset: 1 });
store.close();
fs.rmSync(dir, { recursive: true, force: true });
