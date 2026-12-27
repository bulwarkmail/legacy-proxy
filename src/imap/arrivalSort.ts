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
  exec(
    command: string,
    attributes: unknown[],
    options: { untagged: Record<string, (answer: { attributes?: Token[] }) => Promise<void>> },
  ): Promise<{ next: () => void }>;
}
type Token = { type?: string; value?: unknown } | Token[] | null;

const isAtom = (t: Token | undefined, value: string) => !!t && !Array.isArray(t) && typeof t.value === "string" && t.value.toUpperCase() === value;
const isUid = (n: number) => Number.isInteger(n) && n > 0 && n <= 0xffffffff;

export function canSort(client: ImapFlow): boolean {
  return (client as unknown as Connection).capabilities?.has("SORT") === true;
}

/**
 * UIDs of what `query` matches, oldest first, those with the same date by
 * UID. Null when the server refuses, for whatever reason.
 *
 * With ESORT (RFC 5267) the answer is a sequence set in that order: a folder
 * whose UIDs are in order of date is a few ranges, not a number per message.
 */
export async function sortByArrival(client: ImapFlow, query: ImapSearch): Promise<number[] | null> {
  const connection = client as unknown as Connection;
  const returns = connection.capabilities.has("ESORT") ? [{ type: "ATOM", value: "RETURN" }, [{ type: "ATOM", value: "ALL" }]] : [];
  const uids: number[] = [];
  // A server can't match more than the folder holds, so no range runs away.
  const most = (connection.mailbox && connection.mailbox.exists) || 0;
  let sound = true;
  const add = (from: number, to: number) => {
    if (!isUid(from) || !isUid(to) || to < from || uids.length + (to - from) >= most) return void (sound = false);
    for (let uid = from; uid <= to; uid++) uids.push(uid);
  };
  try {
    const everything = Object.keys(query).every((k) => k === "all");
    const compiled = everything ? [{ type: "ATOM", value: "ALL" }] : (searchCompiler(client, query) as Token[]);
    // SORT always names the charset, and before the criteria.
    const criteria = isAtom(compiled[0], "CHARSET") ? compiled.slice(2) : compiled;
    const answer = await connection.exec("UID SORT", [...returns, [{ type: "ATOM", value: "ARRIVAL" }], { type: "ATOM", value: "UTF-8" }, ...criteria], {
      untagged: {
        SORT: async ({ attributes }) => {
          for (const t of attributes ?? []) {
            const uid = t && !Array.isArray(t) ? Number(t.value) : NaN;
            add(uid, uid);
          }
        },
        ESEARCH: async ({ attributes = [] }) => {
          const at = attributes.findIndex((t) => isAtom(t, "ALL"));
          const set = at < 0 ? undefined : attributes[at + 1];
          if (!set || Array.isArray(set)) return;
          for (const part of String(set.value).split(",")) {
            const [from, to = from] = part.split(":").map(Number);
            add(from!, to!);
          }
        },
      },
    });
    answer.next();
  } catch (e) {
    log.warn({ err: (e as Error).message }, "the mail server refused to sort by date");
    return null;
  }
  if (sound) return uids;
  log.warn({}, "the mail server's order by date can't be used");
  return null;
}
