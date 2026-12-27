// A server can end a session on its own (Dovecot: "IMAP session state is
// inconsistent, please relogin"). A search over all folders then left out the
// folder it was reading, and the answer looked complete.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import type { ImapPool } from "../../src/imap/pool.js";
import { encodeEmailId } from "../../src/mapping/ids.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import { emailGet, emailQuery, resetFolderSearchCache } from "../../src/jmap/methods/email.js";
import { listMailboxes, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { buildThreadIndex } from "../../src/jmap/methods/threads.js";

let dir: string;
let store: Store;
let account: AccountRow;
let slug = 0;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "read-twice-"));
  store = new Store(dir);
  // Caches outlive a test, and account ids start at 1 in each.
  for (let i = 0; i <= slug; i++) account = store.upsertAccount({ slug: `r${i}`, kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  slug++;
  resetFolderSearchCache();
  resetMailboxListCache();
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * What a folder answers with: `ends` the session, asks to come back `later`,
 * doesn't `open`, is `broken` (as Dovecot says of files it can't read) or gets
 * a `bad`, refuses the `search` or the `fetch`.
 */
type Trouble = "ends" | "later" | "open" | "broken" | "bad" | "search" | "fetch";
const CODES: Partial<Record<Trouble, string>> = { later: "UNAVAILABLE", broken: "SERVERBUG" };
const MAILS = ["INBOX", "Archive", "Lists", "Work", "Bills"];

/** Folders of one mail each. `trouble` holds what happens the next times a folder is read. */
function server(trouble: Record<string, Trouble[]> = {}, folders = MAILS) {
  const log = { opened: 0, reads: [] as string[], returned: 0 };
  const connection = () => {
    let open = "";
    const client = {
      usable: true,
      mailbox: false as unknown,
      close: () => void (client.usable = false),
      list: async () =>
        folders.map((p) => ({ path: p, name: p, delimiter: "/", subscribed: true, status: { messages: 1, unseen: 0, uidNext: 2, uidValidity: 7n } })),
      noop: async () => {},
      getMailboxLock: async (p: string) => {
        if (!client.usable) throw new Error("Connection not available");
        log.reads.push(p);
        const what = /search|fetch/.test(trouble[p]?.[0] ?? "") ? undefined : trouble[p]?.shift();
        if (what === "ends") {
          client.usable = false;
          throw new Error("Connection closed");
        }
        if (what) throw Object.assign(new Error("Command failed"), { responseStatus: what === "bad" ? "BAD" : "NO", serverResponseCode: CODES[what] });
        open = p;
        client.mailbox = { path: p, exists: 1, uidNext: 2, uidValidity: 7n };
        return { release: () => {} };
      },
      search: async () => (trouble[open]?.[0] === "search" ? (trouble[open]!.shift(), false) : [1]),
      fetch: async function* (_range: string, query: { bodyParts?: unknown }) {
        if (query.bodyParts && trouble.body?.shift()) {
          client.usable = false;
          throw new Error("Connection closed");
        }
        if (trouble[open]?.[0] === "fetch") {
          trouble[open]!.shift();
          throw Object.assign(new Error("Command failed"), { responseStatus: "NO" });
        }
        yield {
          uid: 1,
          size: 10,
          flags: new Set(["\\Seen"]),
          internalDate: new Date(Date.UTC(2026, 11, 1, MAILS.indexOf(open))),
          envelope: { messageId: `<${open}@test>`, subject: open },
          headers: Buffer.from(`Message-ID: <${open}@test>\r\n\r\n`),
          bodyStructure: { part: "1", type: "text/plain", disposition: open === "Work" ? "attachment" : undefined, parameters: { name: "a.txt" }, size: 3 },
          bodyParts: new Map([["1", Buffer.from("abc")]]),
        };
      },
    };
    log.opened++;
    return client;
  };
  // One connection at a time, so the order is fixed; a new one when it ended.
  let spare = connection();
  let turn = Promise.resolve();
  const pool = {
    acquire: async () => {
      const before = turn;
      let free!: () => void;
      turn = new Promise<void>((r) => (free = r));
      await before;
      if (!spare.usable) spare = connection();
      return { client: spare, release: () => (log.returned++, free()) };
    },
  };
  const ctx = { account, store, client: connection() as unknown as ImapFlow, pool: pool as unknown as ImapPool };
  const query = async (args: object = {}) => {
    const { ids } = await emailQuery({ accountId: String(account.id), ...args } as never, ctx as never);
    return ids.length;
  };
  log.opened = 0;
  return { ctx, log, query };
}

const unavailable = { type: "serverUnavailable" };

describe("a search over all folders", () => {
  it.each<[Trouble, number]>([["ends", 1], ["bad", 1], ["later", 0], ["open", 0], ["broken", 0], ["search", 1], ["fetch", 0]])(
    "reads a folder once more, on a new connection unless the server answered with a NO (%s)",
    async (what, opened) => {
      const { query, log } = server({ Lists: [what] });
      expect(await query()).toBe(5);
      expect(log.reads.filter((p) => p === "Lists")).toHaveLength(2);
      expect(log.opened).toBe(opened);
    },
  );

  it.each<Trouble>(["ends", "later", "search", "fetch"])("fails when that fails too, and leaves the other folders alone (%s)", async (what) => {
    const { query, log } = server({ INBOX: [what, what, what] }, [...MAILS, ...Array.from({ length: 20 }, (_, i) => `More ${i}`)]);
    await expect(query()).rejects.toMatchObject({ ...unavailable, message: expect.stringContaining('"INBOX"') });
    await new Promise((r) => setTimeout(r, 20));
    // Only the few that were under way beside it.
    expect(log.reads.length).toBeLessThan(12);
  });

  it.each<Trouble>(["open", "broken", "bad"])("leaves out a folder the server never opens (%s)", async (what) => {
    const { query } = server({ Lists: [what, what, what, what] });
    expect(await query()).toBe(4);
    expect(await query({ filter: { subject: "x" } })).toBe(4);
  });

  it("fails when a folder is broken only after the session ended", async () => {
    const { query } = server({ Lists: ["ends", "broken"] });
    await expect(query()).rejects.toMatchObject(unavailable);
  });

  it("fails when the request itself can't be asked", async () => {
    const { ctx, query } = server();
    ctx.pool = { acquire: async () => ({ client: ctx.client, release: () => {} }) } as unknown as ImapPool;
    ctx.client.search = async () => { throw Object.assign(new Error("OR needs operands"), { code: "InvalidSearchQuery" }); };
    await expect(query()).rejects.toMatchObject({ type: "unsupportedFilter" });
    expect(ctx.client.usable).toBe(true);
  });

  it("does the same for the filter by attachments", async () => {
    const { ctx, query } = server();
    const work = (await listMailboxes(ctx.client, account, store)).find((m) => m.name === "Work")!.id;
    const lock = ctx.client.getMailboxLock.bind(ctx.client);
    let n = 0;
    // The first opening finds the mail, the second is for its structure.
    ctx.client.getMailboxLock = async (...args) => {
      if (++n === 2) throw new Error("Connection closed");
      return lock(...args);
    };
    expect(await query({ filter: { operator: "AND", conditions: [{ inMailbox: work }, { hasAttachment: true }] } })).toBe(1);
  });
});

describe("the thread index", () => {
  it("goes on with a new connection, and has every folder", async () => {
    const { ctx, log } = server({ Archive: ["ends"], Work: ["ends"] });
    expect((await buildThreadIndex(ctx)).byEmail.size).toBe(5);
    expect(log.opened).toBe(2);
    expect(log.returned).toBe(3);
  });

  it("does without a folder that fails twice, and reads it with the next build", async () => {
    const { ctx } = server({ Archive: ["ends", "ends"] });
    expect((await buildThreadIndex(ctx)).byEmail.size).toBe(4);
    store.bumpState(account.id, "email");
    expect((await buildThreadIndex(ctx)).byEmail.size).toBe(5);
  });

  it("does without several folders that fail apart from each other, and those the server never opens", async () => {
    const apart = server({ INBOX: ["ends", "ends"], Lists: ["ends", "ends"], Archive: ["ends", "ends"] });
    expect((await buildThreadIndex(apart.ctx)).byEmail.size).toBe(2);
    store.bumpState(account.id, "email");
    const broken = server({ INBOX: ["broken", "broken"], Archive: ["broken", "broken"], Lists: ["broken", "broken"], Work: ["broken", "broken"] });
    expect((await buildThreadIndex(broken.ctx, { withFlags: true })).flagsByEmail.size).toBe(1);
  });

  it("still does without them once the folders between are read and unchanged", async () => {
    const always = (): Trouble[] => Array<Trouble>(6).fill("ends");
    const { ctx } = server({ INBOX: always(), Lists: always(), Archive: always() });
    for (let i = 0; i < 3; i++) {
      expect((await buildThreadIndex(ctx)).byEmail.size).toBe(2);
      store.bumpState(account.id, "email");
    }
  });

  it("doesn't take a folder the server won't open for one that was read", async () => {
    const { ctx } = server({ INBOX: ["ends", "ends"], Bills: ["open", "open"], Lists: ["ends", "ends"], Work: ["open", "open"], Archive: ["ends", "ends"] });
    await expect(buildThreadIndex(ctx)).rejects.toMatchObject(unavailable);
  });

  it("fails when several folders in a row do, or when a filter needs the flags of all", async () => {
    const twice: Trouble[] = ["ends", "ends"];
    const several = server({ INBOX: [...twice], Bills: [...twice], Lists: [...twice] });
    await expect(buildThreadIndex(several.ctx)).rejects.toMatchObject(unavailable);
    expect(several.log.returned).toBe(6);
    const flags = server({ Archive: [...twice] });
    await expect(buildThreadIndex(flags.ctx, { withFlags: true })).rejects.toMatchObject(unavailable);
  });
});

it("fails Email/get when the connection ends before the text is read, instead of showing an empty mail", async () => {
  const { ctx } = server({ body: ["ends"] });
  await listMailboxes(ctx.client, account, store);
  const idx = (store.prep(`SELECT id FROM mailbox WHERE account_id = ? AND name = 'INBOX'`).get(account.id) as { id: number }).id;
  const id = encodeEmailId({ accountIdx: account.id, mailboxIdx: idx, uidvalidity: 7, uid: 1 });
  const get = () => emailGet({ accountId: String(account.id), ids: [id], fetchTextBodyValues: true, properties: ["bodyValues", "textBody"] }, ctx);
  await expect(get()).rejects.toThrow("Connection closed");
});
