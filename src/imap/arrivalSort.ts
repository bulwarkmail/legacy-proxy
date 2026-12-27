// The messages of the open folder by INTERNALDATE, worked out by the server
// (SORT, RFC 5256). imapflow has no command for it.

import type { ImapFlow } from "imapflow";
import { searchCompiler } from "imapflow/lib/search-compiler.js";
import { log } from "../util/log.js";
import type { ImapSearch } from "./search.js";

/** What this needs of imapflow's connection; its types leave some of it out. */
interface Connection {
  capabilities: Map<string, unknown>;
  mailbox: { exists?: number } | false;
  /** Ends IDLE. imapflow calls it before its own commands, but not in exec. */
  preCheck?: false | (() => Promise<void>);
  close(): void;
  exec(
    command: string,
    attributes: unknown[],
    options: { untagged: Record<string, (answer: { attributes?: Token[] }) => Promise<void>> },
  ): Promise<{ next: () => void }>;
}
type Token = { type?: string; value?: unknown } | Token[] | null;

/** How many messages more than the folder held an answer may name while it is read: mail can arrive at that moment. */
const ARRIVING = 1000;

const isAtom = (t: Token | undefined, value: string) => !!t && !Array.isArray(t) && typeof t.value === "string" && t.value.toUpperCase() === value;
const isUid = (n: number) => Number.isInteger(n) && n > 0 && n <= 0xffffffff;

export function canSort(client: ImapFlow): boolean {
  return (client as unknown as Connection).capabilities?.has("SORT") === true;
}

/** Whether no UID is in the list twice. */
export function areDifferent(uids: number[]): boolean {
  let min = Infinity;
  let max = 0;
  for (const uid of uids) {
    if (uid < min) min = uid;
    if (uid > max) max = uid;
  }
  // A bit per UID, unless few messages are spread over a wide range.
  if (uids.length === 0 || max - min > 64 * uids.length + 1_000_000) return new Set(uids).size === uids.length;
  const seen = new Uint8Array(((max - min) >> 3) + 1);
  for (const uid of uids) {
    const at = uid - min;
    const bit = 1 << (at & 7);
    if (seen[at >> 3]! & bit) return false;
    seen[at >> 3]! |= bit;
  }
  return true;
}

/**
 * UIDs of what `query` matches, oldest first, those with the same date by
 * UID. Null when the server refuses, for whatever reason, or its answer can't
 * be right. An answer that takes longer than `waitMs` ends the connection, as
 * nothing else can be asked on it meanwhile, and `onHang` is told.
 *
 * With ESORT (RFC 5267) the answer is a sequence set in that order: a folder
 * whose UIDs are in order of date is a few ranges, not a number per message.
 */
export async function sortByArrival(
  client: ImapFlow,
  query: ImapSearch,
  { waitMs = 20_000, onHang = () => {} }: { waitMs?: number; onHang?: () => void } = {},
): Promise<number[] | null> {
  const connection = client as unknown as Connection;
  const returns = connection.capabilities.has("ESORT") ? [{ type: "ATOM", value: "RETURN" }, [{ type: "ATOM", value: "ALL" }]] : [];
  const uids: number[] = [];
  const exists = () => (connection.mailbox && connection.mailbox.exists) || 0;
  const before = exists();
  const wantsAll = Object.keys(query).every((k) => k === "all");
  let sound = true;
  /** False from the first part on that can't be right: a server can't match more than the folder holds. */
  const add = (from: number, to: number): boolean => {
    if (!isUid(from) || !isUid(to) || to < from || uids.length + (to - from) >= before + ARRIVING) sound = false;
    else for (let uid = from; uid <= to; uid++) uids.push(uid);
    return sound;
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const compiled = wantsAll ? [{ type: "ATOM", value: "ALL" }] : (searchCompiler(client, query) as Token[]);
    // SORT always names the charset, and before the criteria.
    const criteria = isAtom(compiled[0], "CHARSET") ? compiled.slice(2) : compiled;
    if (typeof connection.preCheck === "function") await connection.preCheck();
    timer = setTimeout(() => {
      onHang();
      connection.close();
    }, waitMs);
    const answer = await connection.exec("UID SORT", [...returns, [{ type: "ATOM", value: "ARRIVAL" }], { type: "ATOM", value: "UTF-8" }, ...criteria], {
      untagged: {
        SORT: async ({ attributes }) => {
          for (const t of attributes ?? []) {
            const uid = t && !Array.isArray(t) ? Number(t.value) : NaN;
            if (!sound || !add(uid, uid)) return;
          }
        },
        ESEARCH: async ({ attributes = [] }) => {
          const at = attributes.findIndex((t) => isAtom(t, "ALL"));
          const set = at < 0 ? undefined : attributes[at + 1];
          if (!set || Array.isArray(set)) return;
          const text = String(set.value);
          for (let start = 0; sound && start < text.length; ) {
            const comma = text.indexOf(",", start);
            const end = comma < 0 ? text.length : comma;
            // No number is longer; "4294967295:4294967295" is 21 characters.
            const [from, to = from] = end - start > 21 ? [NaN] : text.slice(start, end).split(":").map(Number);
            add(from!, to!);
            start = end + 1;
          }
        },
      },
    });
    answer.next();
  } catch (e) {
    log.warn({ err: (e as Error).message }, "the mail server refused to sort by date");
    return null;
  } finally {
    clearTimeout(timer);
  }
  // Mail can arrive or go while the server sorts, and it may tell so before
  // the answer or after it.
  const [least, most] = [Math.min(before, exists()), Math.max(before, exists())];
  if (sound && uids.length <= most && (!wantsAll || uids.length >= least) && areDifferent(uids)) return uids;
  log.warn({ messages: uids.length, exists: most }, "the mail server's order by date can't be used");
  return null;
}
