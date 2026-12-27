// Most servers keep a subscription under the name it was made for. A renamed
// or moved folder then vanishes from programs that show subscribed folders
// only, and the old names stay in the list.

import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store, type AccountRow } from "../../src/state/store.js";
import { listMailboxes, mailboxSet, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";

let dir: string;
let store: Store;
let account: AccountRow;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mbox-subs-"));
  store = new Store(dir);
  account = store.upsertAccount({ slug: "a", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  resetMailboxListCache();
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Kind {
  /** Lists what is subscribed but not there as \NonExistent, as Cyrus does. */
  listsMissing?: boolean;
  /** Renames the subscriptions itself. */
  carries?: boolean;
  /** Names that differ in case only are one folder. */
  ignoresCase?: boolean;
  /** Answers NO to SUBSCRIBE and UNSUBSCRIBE, which imapflow answers with false. */
  refuses?: boolean;
}

function fakeServer(folders: string[], subscribed: string[], kind: Kind = {}) {
  const subs = new Set(subscribed);
  const commands: string[] = [];
  const entry = (p: string, missing = false) => {
    const cut = p.lastIndexOf("/");
    return {
      path: p,
      name: p.slice(cut + 1),
      parentPath: cut >= 0 ? p.slice(0, cut) : "",
      delimiter: "/",
      flags: new Set(missing ? ["\\NonExistent", "\\Noselect"] : []),
      subscribed: subs.has(p),
      specialUse: p === "INBOX" ? "\\Inbox" : undefined,
      status: missing ? undefined : { messages: 0, unseen: 0, uidNext: 1, uidValidity: 1n },
    };
  };
  const renamed = (p: string, from: string, to: string) => (p === from || p.startsWith(from + "/") ? to + p.slice(from.length) : p);
  const change = (command: string, p: string) => {
    commands.push(`${command} ${p}`);
    if (kind.refuses) return false;
    if (command === "SUBSCRIBE") subs.add(p);
    else for (const s of [...subs]) if (s === p || (kind.ignoresCase && s.toLowerCase() === p.toLowerCase())) subs.delete(s);
    return true;
  };
  const client = {
    list: async () => [
      ...folders.map((p) => entry(p)),
      ...(kind.listsMissing ? [...subs].filter((p) => !folders.includes(p)).map((p) => entry(p, true)) : []),
    ],
    status: async () => ({ messages: 0 }),
    mailboxCreate: async (p: string) => {
      folders.push(p);
      return { path: p, created: true };
    },
    mailboxRename: async (from: string, to: string) => {
      folders.forEach((p, i) => (folders[i] = renamed(p, from, to)));
      if (kind.carries) for (const p of [...subs]) if (subs.delete(p)) subs.add(renamed(p, from, to));
      return { path: from, newPath: to };
    },
    mailboxDelete: async (p: string) => {
      folders.splice(folders.indexOf(p), 1);
      return { path: p };
    },
    mailboxSubscribe: async (p: string) => change("SUBSCRIBE", p),
    mailboxUnsubscribe: async (p: string) => change("UNSUBSCRIBE", p),
  };
  const ctx = { account, client: client as unknown as ImapFlow, store };
  const list = () => listMailboxes(ctx.client, account, store);
  const id = async (name: string) => (await list()).find((m) => m.name === name)!.id;
  const set = async (args: object) => mailboxSet({ accountId: String(account.id), ...args } as never, ctx);
  return { subs, commands, list, id, set };
}

it.each<[string, Kind]>([
  ["keeps the subscriptions under the old names", {}],
  ["lists the old names as long as they are subscribed", { listsMissing: true }],
  ["renames the subscriptions itself", { carries: true }],
])("takes the subscriptions along to the new names on a server that %s", async (_what, kind) => {
  const f = fakeServer(["INBOX", "Work", "Work/2025", "Work/2026", "Work/2026/May", "Works"], ["INBOX", "Work", "Work/2026", "Work/2026/May", "Works"], kind);
  const result = await f.set({ update: { [await f.id("Work")]: { name: "Projects" } } });
  expect(result.notUpdated).toBeNull();
  expect([...f.subs].sort()).toEqual(["INBOX", "Projects", "Projects/2026", "Projects/2026/May", "Works"]);
  // As the client gets them, without a folder of the old name.
  expect((await f.list()).map((m) => `${m.name} ${m.isSubscribed}`).sort()).toEqual(["2025 false", "2026 true", "INBOX true", "May true", "Projects true", "Works true"]);
});

it("takes them along to another parent, twice in one call too", async () => {
  const f = fakeServer(["INBOX", "Old", "A", "A/x"], ["A/x"]);
  const [a, x, old] = [await f.id("A"), await f.id("x"), await f.id("Old")];
  await f.set({ update: { [a]: { parentId: old }, [x]: { name: "y" } } });
  expect([...f.subs]).toEqual(["Old/A/y"]);
});

it("keeps the subscription when only the case of a name changes on a server that ignores it", async () => {
  const f = fakeServer(["INBOX", "work"], ["work"], { ignoresCase: true, carries: true });
  await f.set({ update: { [await f.id("work")]: { name: "Work" } } });
  expect([...f.subs]).toEqual(["Work"]);
});

it("counts a rename, a delete and a new folder whose subscription the server refuses", async () => {
  const f = fakeServer(["INBOX", "Work", "Gone"], ["Work", "Gone"], { refuses: true });
  const work = await f.id("Work");
  const result = await f.set({ create: { n: { name: "New" } }, update: { [work]: { name: "Projects" } }, destroy: [await f.id("Gone")] });
  expect(result).toMatchObject({ notCreated: null, notUpdated: null, notDestroyed: null });
  expect(f.commands).toEqual(["SUBSCRIBE New", "UNSUBSCRIBE Work", "SUBSCRIBE Projects", "UNSUBSCRIBE Gone"]);
  expect((await f.list()).map((m) => m.name).sort()).toEqual(["INBOX", "New", "Projects"]);
});

it("says so when the server refuses the subscription itself", async () => {
  const f = fakeServer(["INBOX", "Work"], [], { refuses: true });
  const work = await f.id("Work");
  expect((await f.set({ update: { [work]: { isSubscribed: true } } })).notUpdated?.[work]).toMatchObject({ type: "serverFail" });
});

it("renames a folder in the same call when the subscription it asks for is there and the server refuses to repeat it", async () => {
  const f = fakeServer(["INBOX", "Work"], ["Work"], { refuses: true });
  const work = await f.id("Work");
  expect((await f.set({ update: { [work]: { isSubscribed: true, name: "Projects" } } })).notUpdated).toBeNull();
  expect((await f.list()).map((m) => m.name).sort()).toEqual(["INBOX", "Projects"]);
});

it("unsubscribes a deleted folder", async () => {
  const f = fakeServer(["INBOX", "Gone", "Other"], ["INBOX", "Gone"], { listsMissing: true });
  await f.set({ destroy: [await f.id("Gone"), await f.id("Other")] });
  expect([...f.subs]).toEqual(["INBOX"]);
  expect(f.commands).toEqual(["UNSUBSCRIBE Gone"]);
});

it("doesn't list a folder that another program deleted, but one that others are below", async () => {
  const f = fakeServer(["INBOX", "Top/Sub"], ["INBOX", "Gone", "Gone/x", "Top"], { listsMissing: true });
  expect((await f.list()).map((m) => m.name).sort()).toEqual(["INBOX", "Sub", "Top"]);
});
