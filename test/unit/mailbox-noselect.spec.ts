// Gmail lists "[Gmail]" as a parent of its system folders with \Noselect: it
// holds folders, not mail, and SELECT "[Gmail]" answers NO. A client that
// queries every folder it was given (an Unread view) must get an empty list
// for it, not a failed Email/query.

import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import { emailQuery, resetFolderSearchCache } from "../../src/jmap/methods/email.js";
import { listMailboxes, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "noselect-"));
  store = new Store(dir);
  resetFolderSearchCache();
  resetMailboxListCache();
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function gmail() {
  const selected: string[] = [];
  const folders = [
    { path: "INBOX", name: "INBOX", flags: new Set(["\\HasNoChildren"]), uids: [1, 2] },
    { path: "[Gmail]", name: "[Gmail]", flags: new Set(["\\HasChildren", "\\Noselect"]), uids: [] },
    { path: "[Gmail]/Sent Mail", name: "Sent Mail", parentPath: "[Gmail]", flags: new Set(["\\Sent"]), uids: [3] },
  ];
  const client = {
    mailbox: false as unknown,
    list: async () =>
      folders.map((f) => ({
        path: f.path,
        name: f.name,
        parentPath: f.parentPath,
        delimiter: "/",
        flags: f.flags,
        subscribed: true,
        specialUse: f.path === "INBOX" ? "\\Inbox" : f.flags.has("\\Sent") ? "\\Sent" : undefined,
        // Gmail sends no STATUS for a \Noselect folder.
        status: f.flags.has("\\Noselect")
          ? undefined
          : { messages: f.uids.length, unseen: 0, uidNext: 10, uidValidity: 7n, highestModseq: 5n },
      })),
    getMailboxLock: async (p: string) => {
      selected.push(p);
      if (p === "[Gmail]") throw Object.assign(new Error("Command failed"), { responseText: "Unknown Mailbox: [Gmail] (Failure)" });
      client.mailbox = { path: p, uidValidity: 7n, highestModseq: 5n, flags: new Set() };
      return { release: () => {} };
    },
    noop: async () => {},
    search: async () => {
      const p = (client.mailbox as { path: string }).path;
      return [...folders.find((f) => f.path === p)!.uids];
    },
    fetch: async function* () {},
  };
  return { client: client as unknown as ImapFlow, selected };
}

it("answers an empty Email/query for a \\Noselect folder without selecting it", async () => {
  const account = store.upsertAccount({ slug: "g", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  const { client, selected } = gmail();
  const boxes = await listMailboxes(client, account, store);
  const parent = boxes.find((m) => m.name === "[Gmail]")!;
  const sent = boxes.find((m) => m.name === "Sent Mail")!;

  expect(parent.myRights.mayReadItems).toBe(false);
  expect(parent.myRights.mayAddItems).toBe(false);
  // A system folder below a folder that only holds others shows at the top level.
  expect(sent.parentId).toBeNull();
  expect(sent.myRights.mayReadItems).toBe(true);

  const result = await emailQuery(
    {
      accountId: String(account.id),
      filter: { inMailbox: parent.id },
      sort: [{ property: "receivedAt", isAscending: false }],
      limit: 200,
    } as never,
    { account, client, store } as never,
  );
  expect(result.ids).toEqual([]);
  expect(selected).not.toContain("[Gmail]");

  const inbox = await emailQuery(
    {
      accountId: String(account.id),
      filter: { inMailbox: boxes.find((m) => m.name === "INBOX")!.id },
      sort: [{ property: "receivedAt", isAscending: false }],
    } as never,
    { account, client, store } as never,
  );
  expect(inbox.ids).toHaveLength(2);
});
