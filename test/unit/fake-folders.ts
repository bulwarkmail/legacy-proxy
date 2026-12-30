// Test helper: an ImapFlow stand-in that keeps folders and messages in memory
// and answers the calls Email/set, Email/copy and Email/import make, with a
// Store whose mailbox rows match. Not a spec; vitest does not pick it up.

import { afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { encodeEmailId, encodeMailboxId } from "../../src/mapping/ids.js";
import { Store } from "../../src/state/store.js";

export interface FakeMessage {
  uid: number;
  flags: Set<string>;
  messageId: string;
  source: Buffer;
  size: number;
  internalDate: Date;
}

export interface FakeFolder {
  uidValidity: number;
  next: number;
  messages: FakeMessage[];
  /** Messages another client deleted, which a session with the folder open lists until it syncs. */
  unsynced?: number[];
  /** Flags the folder keeps; every flag when left out. */
  permanentFlags?: Set<string>;
  readOnly?: boolean;
  /** Unread messages, none when left out. */
  unseen?: number;
  /** HIGHESTMODSEQ, for a server that has it. */
  modseq?: bigint;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function uidsOf(range: string | number[]): number[] {
  if (Array.isArray(range)) return range;
  return range.split(",").flatMap((part) => {
    const [from, to = from] = part.split(":").map(Number);
    return Array.from({ length: to! - from! + 1 }, (_, i) => from! + i);
  });
}

export function fakeFolders(names: string[], capabilities: string[] = ["UIDPLUS", "MOVE"]) {
  const dir = mkdtempSync(path.join(tmpdir(), "fake-folders-"));
  const store = new Store(dir);
  const stores = [store];
  cleanups.push(() => {
    for (const s of stores) s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const account = store.upsertAccount({ slug: "a", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  const folders: Record<string, FakeFolder> = {};
  const idx: Record<string, number> = {};
  for (const [i, name] of names.entries()) {
    folders[name] = { uidValidity: 100 + i, next: 1, messages: [] };
    idx[name] = Number(
      store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES(?, ?, ?)`).run(account.id, name, 100 + i).lastInsertRowid,
    );
  }

  /** The commands that change something, in order. */
  const calls: string[] = [];
  /** Makes the server refuse to delete, or to sort. */
  const server = { refuseDelete: false, refuseSort: false };
  const caps = new Map<string, boolean>(capabilities.map((c) => [c, true]));
  let mailbox: { path: string; exists: number; uidNext?: number; uidValidity: bigint; permanentFlags?: Set<string>; readOnly?: boolean } = {
    path: "",
    exists: 0,
    uidValidity: 0n,
  };
  const open = () => folders[mailbox.path]!;
  const pick = (range: string | number[]) => open().messages.filter((m) => uidsOf(range).includes(m.uid));
  const put = (name: string, m: Omit<FakeMessage, "uid">): number => {
    const uid = folders[name]!.next++;
    folders[name]!.messages.push({ ...m, uid, flags: new Set(m.flags) });
    return uid;
  };
  const drop = (gone: FakeMessage[]) => {
    open().messages = open().messages.filter((m) => !gone.includes(m));
  };
  const setFlags = (range: string | number[], flags: string[], change: (m: FakeMessage, kept: string[]) => void, any = false) => {
    const f = open();
    const kept = any || !f.permanentFlags ? flags : flags.filter((x) => f.permanentFlags!.has(x));
    if (f.readOnly || (kept.length === 0 && flags.length > 0)) return false;
    for (const m of pick(range)) change(m, kept);
    return true;
  };
  // Like imapflow, a move without the MOVE extension copies first and then deletes.
  const copy = (range: string | number[], dest: string) => {
    const uidMap = new Map<number, number>();
    for (const m of pick(range)) uidMap.set(m.uid, put(dest, m));
    const told = caps.has("UIDPLUS") && uidMap.size > 0;
    return { path: mailbox.path, destination: dest, ...(told ? { uidValidity: BigInt(folders[dest]!.uidValidity), uidMap } : {}) };
  };
  const remove = (range: string | number[]) => {
    if (server.refuseDelete) return false;
    drop(pick(range));
    return true;
  };

  const client = {
    capabilities: caps,
    enabled: new Set<string>(),
    get mailbox() {
      return mailbox;
    },
    getMailboxLock: async (name: string) => {
      const f = folders[name]!;
      if (mailbox.path !== name) f.unsynced = [];
      mailbox = {
        path: name,
        exists: f.messages.length,
        uidNext: f.next,
        uidValidity: BigInt(f.uidValidity),
        permanentFlags: f.permanentFlags,
        readOnly: f.readOnly,
      };
      return { release: () => {} };
    },
    noop: async () => {
      open().unsynced = [];
    },
    status: async (name: string) => ({
      messages: folders[name]!.messages.length,
      unseen: folders[name]!.unseen ?? 0,
      uidNext: folders[name]!.next,
      uidValidity: BigInt(folders[name]!.uidValidity),
    }),
    search: async (q: { uid?: string; header?: Record<string, string>; seen?: boolean; unseen?: boolean }) => [
      ...open()
        .messages.filter((m) => (q.uid ? uidsOf(q.uid).includes(m.uid) : true))
        .filter((m) => (q.seen === undefined ? true : q.seen ? m.flags.has("\\Seen") : !m.flags.has("\\Seen")))
        .filter((m) => !(q.unseen && m.flags.has("\\Seen")))
        .filter((m) => (q.header ? m.messageId.toLowerCase().includes(q.header["message-id"]!.toLowerCase()) : true))
        .map((m) => m.uid),
      ...(open().unsynced ?? []).filter((uid) => q.uid && uidsOf(q.uid).includes(uid)),
    ],
    // UID SORT (ARRIVAL), with RETURN (ALL) answered as a sequence set in that order.
    exec: async (command: string, attributes: unknown[], options: { untagged: Record<string, (a: { attributes: unknown[] }) => Promise<void>> }) => {
      const said = JSON.stringify(attributes);
      calls.push(`${command}${said.includes("RETURN") ? " RETURN" : ""}`);
      if (server.refuseSort) throw new Error("Command failed");
      const found = open().messages.filter((m) => !(said.includes("UNSEEN") && m.flags.has("\\Seen")));
      const uids = found.sort((a, b) => a.internalDate.getTime() - b.internalDate.getTime() || a.uid - b.uid).map((m) => m.uid);
      const atom = (value: string) => ({ type: "ATOM", value });
      if (said.includes("RETURN")) {
        const sets: string[] = [];
        for (let i = 0; i < uids.length; i++) {
          const from = uids[i]!;
          while (uids[i + 1] === uids[i]! + 1) i++;
          sets.push(from === uids[i] ? `${from}` : `${from}:${uids[i]}`);
        }
        await options.untagged.ESEARCH!({ attributes: [[atom("TAG"), atom("a")], atom("UID"), ...(sets.length ? [atom("ALL"), atom(sets.join(","))] : [])] });
      } else await options.untagged.SORT!({ attributes: uids.map((u) => atom(String(u))) });
      return { next: () => {} };
    },
    list: async () =>
      Object.entries(folders).map(([path, f]) => ({
        path, name: path, delimiter: "/", flags: new Set<string>(), subscribed: true, listed: true,
        ...(path === "Trash" ? { specialUse: "\\Trash" } : {}),
        status: { path, messages: f.messages.length, unseen: f.unseen ?? 0, uidNext: f.next, uidValidity: BigInt(f.uidValidity), ...(f.modseq ? { highestModseq: f.modseq } : {}) },
      })),
    fetch: async function* (range: string, query: { internalDate?: boolean; envelope?: boolean; source?: unknown; headers?: unknown } = {}) {
      if (query.internalDate && !query.envelope) calls.push(`DATES ${range}`);
      const last = Math.max(0, ...open().messages.map((m) => m.uid));
      for (const m of pick(range.replace("*", String(last)))) {
        const end = m.source.indexOf("\r\n\r\n");
        const headers = query.headers ? (end >= 0 ? m.source.subarray(0, end + 2) : m.source) : undefined;
        yield { uid: m.uid, source: m.source, headers, envelope: { messageId: m.messageId }, size: m.size, internalDate: m.internalDate, flags: m.flags };
      }
    },
    fetchOne: async (range: string) => {
      const m = pick(range)[0];
      return m ? { uid: m.uid, source: m.source, envelope: { messageId: m.messageId } } : false;
    },
    messageFlagsSet: async (range: number[], flags: string[]) => setFlags(range, flags, (m, kept) => (m.flags = new Set(kept))),
    messageFlagsAdd: async (range: number[], flags: string[]) => setFlags(range, flags, (m, kept) => kept.forEach((f) => m.flags.add(f))),
    messageFlagsRemove: async (range: number[], flags: string[]) =>
      setFlags(range, flags, (m, kept) => kept.forEach((f) => m.flags.delete(f)), true),
    messageCopy: async (range: string | number[], dest: string) => {
      calls.push(`COPY ${dest}`);
      return copy(range, dest);
    },
    messageMove: async (range: number[], dest: string) => {
      calls.push(`MOVE ${dest}`);
      const map = copy(range, dest);
      return remove(range) ? map : false;
    },
    messageDelete: async (range: number[]) => {
      calls.push(`DELETE ${mailbox.path}`);
      return remove(range);
    },
    append: async (dest: string, raw: Buffer, flags: string[] = []) => {
      calls.push(`APPEND ${dest}`);
      const messageId = /^message-id:\s*(\S+)/im.exec(raw.toString("latin1"))?.[1] ?? "";
      const uid = put(dest, { flags: new Set(flags), messageId, source: raw, size: raw.length, internalDate: new Date() });
      return { destination: dest, ...(caps.has("UIDPLUS") ? { uid, uidValidity: BigInt(folders[dest]!.uidValidity) } : {}) };
    },
  };

  const mailboxId = (name: string) => encodeMailboxId({ accountIdx: account.id, mailboxIdx: idx[name]! });
  return {
    ctx: { account, store, client: client as unknown as ImapFlow },
    accountId: String(account.id),
    folders,
    calls,
    server,
    /** The context after a restart of the proxy: the same database, opened again. */
    restarted: () => {
      const again = new Store(dir);
      stores.push(again);
      return { account, store: again, client: client as unknown as ImapFlow };
    },
    /** Another client deletes a message. */
    deleteElsewhere: (name: string, uid: number) => {
      const f = folders[name]!;
      f.messages = f.messages.filter((m) => m.uid !== uid);
      (f.unsynced ??= []).push(uid);
    },
    /** Puts a message into a folder and returns its email id. */
    add: (name: string, messageId = `<m${folders[name]!.next}@test>`, internalDate = new Date("2026-12-14T10:00:00Z"), flags: string[] = []) => {
      const source = Buffer.from(`Message-ID: ${messageId}\r\n\r\n`.padEnd(100));
      const uid = put(name, { flags: new Set(flags), messageId, source, size: source.length, internalDate });
      return encodeEmailId({ accountIdx: account.id, mailboxIdx: idx[name]!, uidvalidity: folders[name]!.uidValidity, uid });
    },
    emailId: (name: string, uid: number, uidvalidity = folders[name]!.uidValidity) =>
      encodeEmailId({ accountIdx: account.id, mailboxIdx: idx[name]!, uidvalidity, uid }),
    in: (name: string) => ({ [mailboxId(name)]: true as const }),
  };
}
