// The order by date (`receivedAt`, INTERNALDATE) of one folder. UIDs are given
// out as messages come into a folder, so they are in order of date until old
// mail is moved in: by an Undo, by another program, by a label on Gmail.
//
// A server with SORT works the order out itself, for about the price of the
// SEARCH the list needs anyway. For the others the proxy keeps, per folder, up
// to which UID the dates were looked at and whether they were in order. While
// they are, only new messages are looked at and the UIDs are the order.
//
// Reading the dates of a large folder for the first time can take a server
// long. The list doesn't wait for that: it comes in order of UID as long as,
// and the account's Email state moves when that turns out not to be the order.

import type { ImapFlow } from "imapflow";
import { canSort, sortByArrival } from "../imap/arrivalSort.js";
import { withMailbox } from "../imap/client.js";
import { dateMs } from "../imap/fetcher.js";
import type { ImapPool } from "../imap/pool.js";
import type { ImapSearch } from "../imap/search.js";
import { fetchByUid } from "../imap/uids.js";
import type { AccountRow, EmailCacheUpsert, Store } from "../state/store.js";
import { log } from "../util/log.js";

export interface Folder {
  id: number;
  name: string;
  uidvalidity: number;
}

interface Ctx {
  account: AccountRow;
  store: Store;
  pool?: ImapPool;
}

/** Messages whose dates a list waits for. */
export const INLINE_DATES = 2000;
/** How long a server that refused SORT isn't asked again. */
const REFUSED_MS = 60 * 60_000;
/** How long a folder that was looked at in the background isn't looked at again. */
const LEARNED_MS = 10 * 60_000;

const refusedUntil = new Map<number, number>();
const learning = new Map<string, number>();

/** For tests. */
export function resetDateOrder(): void {
  refusedUntil.clear();
  learning.clear();
}

const sorts = (client: ImapFlow, account: AccountRow) => canSort(client) && (refusedUntil.get(account.id) ?? 0) < Date.now();

function refused(account: AccountRow): void {
  refusedUntil.set(account.id, Date.now() + REFUSED_MS);
}

const isAscending = (uids: number[]) => uids.every((uid, i) => i === 0 || uids[i - 1]! < uid);

/**
 * What `query` matches in the open folder, oldest first, messages of the same
 * date by UID. `search` is the plain SEARCH for it, UIDs ascending.
 */
export async function uidsByDate(
  client: ImapFlow,
  folder: Folder,
  query: ImapSearch,
  search: () => Promise<number[]>,
  ctx: Ctx,
): Promise<number[]> {
  // No condition is left for the server: these are all of the folder's messages.
  const isWhole = Object.keys(query).length === 0;
  const asksToSort = sorts(client, ctx.account);
  if (asksToSort) {
    const exists = (client.mailbox && client.mailbox.exists) || 0;
    const known = ctx.store.folderOrder(folder.id, folder.uidvalidity).sorted;
    if (!known && exists > INLINE_DATES && learnLater(folder, ctx)) return search();
    const sorted = await sortByArrival(client, query);
    if (sorted) {
      if (!known) ctx.store.putFolderSorted(folder.id, folder.uidvalidity);
      return sorted;
    }
  }
  // When the connection is what failed, this throws, and SORT wasn't refused.
  const uids = await search();
  if (asksToSort) refused(ctx.account);
  return byKeptDates(client, folder, uids, isWhole, ctx);
}

/** The order by the dates the proxy keeps; `uids` ascending, `isWhole` when they are all of the folder's. */
async function byKeptDates(client: ImapFlow, folder: Folder, uids: number[], isWhole: boolean, ctx: Ctx): Promise<number[]> {
  const order = ctx.store.folderOrder(folder.id, folder.uidvalidity);
  // Looked at before, up to `upTo`: only what came since is new.
  let first = uids.length;
  while (first > 0 && uids[first - 1]! > order.upTo) first--;
  const isNew = uids.slice(first);
  if (!order.mixed && isNew.length === 0) return uids;
  const upTo = uids[uids.length - 1] ?? 0;

  const wanted = order.mixed ? uids : isNew;
  const dates = await datesOf(client, folder, wanted, ctx);
  if (!dates) return uids;
  if (!order.mixed) {
    let last = order.lastDate;
    if (isNew.every((uid) => { const at = dates.get(uid) ?? last; const ok = at >= last; last = at; return ok; })) {
      if (isWhole) ctx.store.putFolderDates(folder.id, folder.uidvalidity, { upTo, lastDate: last, mixed: false });
      return uids;
    }
  }
  const all = order.mixed ? dates : await datesOf(client, folder, uids, ctx);
  if (!all) return uids;
  // One without a date stays behind the message before it.
  let last = 0;
  const sorted = uids.map((uid) => ({ uid, at: (last = all.get(uid) ?? last) })).sort((a, b) => a.at - b.at || a.uid - b.uid).map((m) => m.uid);
  if (isWhole) {
    // The mail that was out of order may be gone again.
    ctx.store.putFolderDates(folder.id, folder.uidvalidity, { upTo, lastDate: last, mixed: !isAscending(sorted) });
  }
  return sorted;
}

/** Dates by UID, read from the server where they aren't kept. Null when those are too many to wait for; they are read in the background. */
async function datesOf(client: ImapFlow, folder: Folder, uids: number[], ctx: Ctx): Promise<Map<number, number> | null> {
  const dates = ctx.store.emailDates(ctx.account.id, folder.id, folder.uidvalidity, uids);
  const missing = uids.filter((uid) => !dates.has(uid));
  if (missing.length > INLINE_DATES && learnLater(folder, ctx)) return null;
  for (const [uid, at] of await fetchDates(client, folder, missing, ctx)) dates.set(uid, at);
  return dates;
}

async function fetchDates(client: ImapFlow, folder: Folder, uids: number[], ctx: Ctx): Promise<Map<number, number>> {
  const dates = new Map<number, number>();
  let rows: EmailCacheUpsert[] = [];
  const keep = () => {
    ctx.store.upsertEmailCacheRows(rows);
    rows = [];
  };
  if (uids.length === 0) return dates;
  for await (const msg of fetchByUid(client, uids, { uid: true, internalDate: true })) {
    const at = dateMs(msg.internalDate);
    if (!msg.uid || !at) continue;
    dates.set(msg.uid, at);
    rows.push({ accountId: ctx.account.id, mailboxId: folder.id, uidvalidity: folder.uidvalidity, uid: msg.uid, internaldate: at });
    if (rows.length >= 500) {
      keep();
      // The answer comes in faster than it is read here, so other requests
      // would wait for all of it.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  keep();
  return dates;
}

/**
 * Looks at a large folder's dates on another connection. False when there is
 * none to do it on: the list then has to wait.
 */
function learnLater(folder: Folder, ctx: Ctx): boolean {
  const { pool, account, store } = ctx;
  if (!pool) return false;
  const key = `${folder.id}|${folder.uidvalidity}`;
  const now = Date.now();
  for (const [k, until] of learning) if (until < now) learning.delete(k);
  if (learning.has(key)) return true;
  learning.set(key, Infinity);
  void (async () => {
    const isOrder = await pool.withConnection(account, "bulk", (client) =>
      withMailbox(client, folder.name, async () => {
        const live = client.mailbox && Number(client.mailbox.uidValidity);
        if (live !== folder.uidvalidity) return true;
        if (sorts(client, account)) {
          const sorted = await sortByArrival(client, {});
          if (sorted) {
            store.putFolderSorted(folder.id, folder.uidvalidity);
            return isAscending(sorted);
          }
        }
        const found = await client.search({ all: true }, { uid: true });
        if (!Array.isArray(found)) return true;
        if (canSort(client)) refused(account);
        const kept = store.emailDates(account.id, folder.id, folder.uidvalidity, found);
        await fetchDates(client, folder, found.filter((uid) => !kept.has(uid)), ctx);
        return isAscending(await byKeptDates(client, folder, found, true, { account, store }));
      }),
    );
    // The lists given out so far weren't by date: clients have to ask again.
    if (!isOrder) store.bumpState(account.id, "email");
  })()
    .catch((e: unknown) => log.warn({ err: (e as Error).message }, "the dates of a folder couldn't be read"))
    .finally(() => learning.set(key, Date.now() + LEARNED_MS));
  return true;
}
