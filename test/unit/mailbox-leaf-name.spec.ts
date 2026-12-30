// A folder's name is the last level of its path, cut at the delimiter the
// server reports for it. A "." or "/" that isn't that delimiter is part of the
// name: a folder called "webmaster@example.de" on a server that separates
// levels with "/" is shown, and moved, under that name, not as "de".

import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import { listMailboxes, mailboxSet, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mbox-leaf-"));
  store = new Store(dir);
  resetMailboxListCache();
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function fakeServer(delimiter: string, paths: string[], specialUse: Record<string, string> = {}, prefix = "") {
  // What imapflow does to the paths it is given.
  const prefixed = (p: string) => (p === "INBOX" || p.startsWith(prefix) ? p : prefix + p);
  const renames: [string, string][] = [];
  const deletes: string[] = [];
  const folders = [...paths];
  const client = {
    list: async () =>
      folders.map((p) => {
        const cut = delimiter ? p.lastIndexOf(delimiter) : -1;
        return {
          path: p,
          name: cut >= 0 ? p.slice(cut + delimiter.length) : p,
          parentPath: cut >= 0 ? p.slice(0, cut) : undefined,
          delimiter,
          subscribed: true,
          specialUse: p === "INBOX" ? "\\Inbox" : specialUse[p],
          status: { messages: 0, unseen: 0, uidNext: 1, uidValidity: 1n },
        };
      }),
    mailboxCreate: async (p: string) => {
      const full = prefixed(p);
      if (folders.includes(full)) return { path: full, created: false };
      folders.push(full);
      return { path: full, created: true };
    },
    mailboxSubscribe: async () => true,
    mailboxUnsubscribe: async () => true,
    mailboxRename: async (from: string, asked: string) => {
      const to = prefixed(asked);
      renames.push([from, to]);
      folders.forEach((p, i) => {
        if (p === from || (delimiter && p.startsWith(from + delimiter))) folders[i] = to + p.slice(from.length);
      });
      return { path: from, newPath: to };
    },
    mailboxDelete: async (p: string) => {
      deletes.push(p);
      folders.splice(folders.indexOf(p), 1);
      return { path: p };
    },
  };
  return { client: client as unknown as ImapFlow, renames, deletes };
}

const account = () => store.upsertAccount({ slug: "a", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });

it("names folders by the last level of the server's own hierarchy", async () => {
  const { client } = fakeServer("/", ["INBOX", "webmaster@example.de", "Projects", "Projects/v1.2"]);
  const names = (await listMailboxes(client, account(), store)).map((m) => m.name).sort();
  expect(names).toEqual(["INBOX", "Projects", "v1.2", "webmaster@example.de"]);
});

it("cuts at a dot only where the server separates levels with one", async () => {
  const { client } = fakeServer(".", ["INBOX", "INBOX.Archiv/2025", "INBOX.Kunden"]);
  const names = (await listMailboxes(client, account(), store)).map((m) => m.name).sort();
  expect(names).toEqual(["Archiv/2025", "INBOX", "Kunden"]);
});

it("keeps the whole name when a folder moves to another parent", async () => {
  const acc = account();
  const { client, renames } = fakeServer("/", ["INBOX", "webmaster@example.de", "Projects"]);
  const boxes = await listMailboxes(client, acc, store);
  const id = (name: string) => boxes.find((m) => m.name === name)!.id;
  const result = await mailboxSet(
    { accountId: String(acc.id), update: { [id("webmaster@example.de")]: { parentId: id("Projects") } } } as never,
    { account: acc, client, store },
  );
  expect(result.notUpdated ?? {}).toEqual({});
  expect(renames).toEqual([["webmaster@example.de", "Projects/webmaster@example.de"]]);
});

it("keeps the ids and the order of the folders below a renamed one", async () => {
  const acc = account();
  const { client } = fakeServer("/", ["INBOX", "a_c", "a_c/x", "a_c/x/y", "abc", "abc/x"]);
  const boxes = await listMailboxes(client, acc, store);
  const [, top, x, y, , other] = boxes.map((m) => m.id);
  const ctx = { account: acc, client, store };
  await mailboxSet({ accountId: String(acc.id), update: { [x!]: { sortOrder: 3 }, [y!]: { sortOrder: 7 } } }, ctx);
  await mailboxSet({ accountId: String(acc.id), update: { [top!]: { name: "Projects" } } }, ctx);
  const after = await listMailboxes(client, acc, store);
  expect(after.find((m) => m.id === top)).toMatchObject({ name: "Projects", parentId: null });
  expect(after.find((m) => m.id === x)).toMatchObject({ name: "x", parentId: top, sortOrder: 3 });
  expect(after.find((m) => m.id === y)).toMatchObject({ name: "y", parentId: x, sortOrder: 7 });
  expect(after.find((m) => m.id === other)).toMatchObject({ name: "x", parentId: boxes[4]!.id });
  expect(after).toHaveLength(6);
});

it("refuses a name that holds the server's separator, and leaves the folders as they are", async () => {
  const acc = account();
  const { client, renames } = fakeServer("/", ["INBOX", "2026", "Bills"]);
  const bills = (await listMailboxes(client, acc, store)).find((m) => m.name === "Bills")!.id;
  const result = await mailboxSet(
    { accountId: String(acc.id), create: { c1: { name: "2026/Invoices" } }, update: { [bills]: { name: "2026/Bills" } } },
    { account: acc, client, store },
  );
  const refused = { type: "invalidProperties", properties: ["name"] };
  expect(result.notCreated?.c1).toMatchObject(refused);
  expect(result.notUpdated?.[bills]).toMatchObject(refused);
  expect(renames).toEqual([]);
});

it("leaves a folder with a role where it is, as its rights say", async () => {
  const acc = account();
  const { client, renames, deletes } = fakeServer("/", ["INBOX", "Sent", "Projects"]);
  const boxes = await listMailboxes(client, acc, store);
  const id = (name: string) => boxes.find((m) => m.name === name)!.id;
  const ctx = { account: acc, client, store };
  const accountId = String(acc.id);
  const moved = await mailboxSet(
    { accountId, update: { [id("Sent")]: { name: "Outgoing" }, [id("INBOX")]: { parentId: id("Projects") } } },
    ctx,
  );
  expect(moved.notUpdated).toMatchObject({ [id("Sent")]: { type: "forbidden" }, [id("INBOX")]: { type: "forbidden" } });
  const same = await mailboxSet({ accountId, update: { [id("Sent")]: { name: "Sent", parentId: null, sortOrder: 2 } } }, ctx);
  expect(same.notUpdated).toBeNull();
  const gone = await mailboxSet({ accountId, destroy: [id("Sent"), id("Projects")], onDestroyRemoveEmails: true }, ctx);
  expect(gone.notDestroyed).toMatchObject({ [id("Sent")]: { type: "forbidden" } });
  expect(gone.destroyed).toEqual([id("Projects")]);
  expect(renames).toEqual([]);
  expect(deletes).toEqual(["Projects"]);
});

it("keeps a system folder below its parent when the server lists it first", async () => {
  const acc = account();
  const { client, deletes } = fakeServer("/", ["INBOX", "Mail/Sent", "Mail"], { "Mail/Sent": "\\Sent" });
  const boxes = await listMailboxes(client, acc, store);
  const mail = boxes.find((m) => m.name === "Mail")!.id;
  expect(boxes.find((m) => m.name === "Sent")).toMatchObject({ role: "sent", parentId: mail });
  const result = await mailboxSet({ accountId: String(acc.id), destroy: [mail], onDestroyRemoveEmails: true }, { account: acc, client, store });
  expect(result.notDestroyed?.[mail]).toMatchObject({ type: "mailboxHasChild" });
  expect(deletes).toEqual([]);
});

it("creates and moves folders to the top level of a server that keeps them all under INBOX", async () => {
  const acc = account();
  const { client } = fakeServer(".", ["INBOX", "INBOX.Projects", "INBOX.Projects.Bills"], {}, "INBOX.");
  const ctx = { account: acc, client, store };
  const accountId = String(acc.id);
  const bills = (await listMailboxes(client, acc, store)).find((m) => m.name === "Bills")!.id;

  const first = await mailboxSet({ accountId, create: { c1: { name: "Travel" } } }, ctx);
  expect(first.created?.c1).toMatchObject({ name: "Travel" });
  const again = await mailboxSet({ accountId, create: { c1: { name: "Travel" } } }, ctx);
  expect(again.notCreated?.c1).toMatchObject({ type: "alreadyExists", existingId: first.created!.c1!.id });

  const moved = await mailboxSet({ accountId, update: { [bills]: { parentId: null, sortOrder: 4 } } }, ctx);
  expect(moved.notUpdated).toBeNull();
  const after = await listMailboxes(client, acc, store);
  const inbox = after.find((m) => m.name === "INBOX")!.id;
  expect(after.find((m) => m.id === bills)).toMatchObject({ name: "Bills", parentId: inbox, sortOrder: 4 });
});

it("deletes a folder and the one it was in with one call", async () => {
  const acc = account();
  const { client } = fakeServer("/", ["INBOX", "Projects", "Projects/Bills"]);
  const boxes = await listMailboxes(client, acc, store);
  const ids = ["Bills", "Projects"].map((name) => boxes.find((m) => m.name === name)!.id);
  const result = await mailboxSet({ accountId: String(acc.id), destroy: ids, onDestroyRemoveEmails: true }, { account: acc, client, store });
  expect(result.notDestroyed).toBeNull();
  expect(result.destroyed).toEqual(ids);
});

it("refuses moving a folder into itself or a descendant, duplicate renames, and control characters", async () => {
  const acc = account();
  const { client, renames } = fakeServer("/", ["INBOX", "Projects", "Projects/Sub", "Bills"]);
  const boxes = await listMailboxes(client, acc, store);
  const id = (name: string) => boxes.find((m) => m.name === name)!.id;
  const ctx = { account: acc, client, store };
  const accountId = String(acc.id);

  const bad = await mailboxSet(
    {
      accountId,
      create: { c1: { name: "Bad\r\nName" } },
      update: {
        [id("Projects")]: { parentId: id("Sub") },
        [id("Sub")]: { parentId: id("Sub") },
        [id("Bills")]: { name: "Projects" },
      },
    },
    ctx,
  );
  expect(bad.notCreated?.c1).toMatchObject({ type: "invalidProperties", properties: ["name"] });
  expect(bad.notUpdated?.[id("Projects")]).toMatchObject({ type: "invalidProperties", properties: ["parentId"] });
  expect(bad.notUpdated?.[id("Sub")]).toMatchObject({ type: "invalidProperties", properties: ["parentId"] });
  expect(bad.notUpdated?.[id("Bills")]).toMatchObject({ type: "alreadyExists", existingId: id("Projects") });
  expect(renames).toEqual([]);
});

it("handles flat-namespace servers with an empty hierarchy delimiter", async () => {
  const acc = account();
  const { client, renames, deletes } = fakeServer("", ["INBOX", "Work", "Work2", "Work/Notes"]);
  const unsubscribed: string[] = [];
  client.mailboxUnsubscribe = (async (p: string) => {
    unsubscribed.push(p);
    return true;
  }) as typeof client.mailboxUnsubscribe;
  const boxes = await listMailboxes(client, acc, store);
  const id = (name: string) => boxes.find((m) => m.name === name)!.id;
  expect(boxes.find((m) => m.name === "Work")!.myRights.mayCreateChild).toBe(false);
  const ctx = { account: acc, client, store };
  const accountId = String(acc.id);

  const created = await mailboxSet(
    {
      accountId,
      create: {
        flat: { name: "Büro/Steuer 2026" },
        nested: { name: "Child", parentId: id("Work") },
      },
    },
    ctx,
  );
  expect(created.created?.flat).toMatchObject({ name: "Büro/Steuer 2026", parentId: null });
  expect(created.notCreated?.nested).toMatchObject({ type: "invalidProperties", properties: ["parentId"] });

  const renamed = await mailboxSet({ accountId, update: { [id("Work")]: { name: "Archiv/2026" } } }, ctx);
  expect(renamed.notUpdated).toBeNull();
  expect(renames).toEqual([["Work", "Archiv/2026"]]);
  expect(unsubscribed).toEqual(["Work"]);

  const destroyed = await mailboxSet({ accountId, destroy: [id("Work")], onDestroyRemoveEmails: true }, ctx);
  expect(destroyed.notDestroyed).toBeNull();
  expect(deletes).toEqual(["Archiv/2026"]);
});
