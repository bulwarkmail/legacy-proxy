// The order by date (`receivedAt`, INTERNALDATE) of one folder. UIDs are given
// out as messages come into a folder, so they are in order of date until old
// mail is moved in: by an Undo, by another program, by a label on Gmail.
//
// A server with SORT works the order out itself, for about the price of the
// SEARCH the list needs anyway. For the others the proxy keeps, per folder, up
// to which UID the dates were looked at and whether they were in order. While
// they are, only new messages are looked at and the UIDs are the order. Once
// they aren't, the finished order stays in memory (folderOrders.ts).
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
import { requestsAnswered } from "./emailState.js";
import { FolderOrders, isAscending, merge, sortByDate, split, type Dated } from "./folderOrders.js";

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

/** A folder this size is sorted by the server while its list waits, also for the first time. */
export const INLINE_DATES = 2000;
/** Dates a list waits for: reading them costs a server without SORT more. */
const INLINE_FETCH = 500;
/** Rows read and written at once: other requests get their turn in between. */
const SLICE = 2000;
const ROWS = 500;
/** How long the server may sort while a list waits, and in the background. */
const SORT_MS = 20_000;
const LEARN_SORT_MS = 120_000;
/** How long the work in the background waits for the list that asked for it. */
const START_MS = 300;
/** The first pause after a failure; each one after it is longer. */
const PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 60 * 60_000;
/** From this many refusals in a row on, the server counts as one that doesn't sort. */
const REFUSES = 3;
/** How often reading a folder's dates in the background is tried. */
const TRIES = 5;
/** Folders looked at in the background at the same time, of all accounts. */
const AT_ONCE = 4;

const orders = new FolderOrders();
/** Refusals of SORT in a row, by account. */
const refusals = new Map<number, { count: number; until: number }>();

const later = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms).unref());
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const pause = (failures: number) => Math.min(MAX_PAUSE_MS, PAUSE_MS * 4 ** (failures - 1));

function sorts(client: ImapFlow, account: AccountRow): boolean {
  return canSort(client) && (refusals.get(account.id)?.until ?? 0) < Date.now();
}

/** A sort that hangs counts for two: the next try would cost as much time again. */
function refused(account: AccountRow, times = 1): void {
  const count = (refusals.get(account.id)?.count ?? 0) + times;
  refusals.set(account.id, { count, until: Date.now() + pause(count) });
}

/** The server sorted the whole folder. */
function noteSorted(folder: Folder, uids: number[], ctx: Ctx): void {
  const known = ctx.store.folderOrder(folder.id, folder.uidvalidity);
  const mixed = !isAscending(uids);
  if (!known.sorted || known.mixed !== mixed) ctx.store.putFolderSorted(folder.id, folder.uidvalidity, mixed);
  // For when it refuses once.
  if (mixed) orders.set(folder, { uids: Uint32Array.from(uids), dates: null });
  else orders.delete(folder);
}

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
  const isWhole = Object.keys(query).every((k) => k === "all");
  const known = ctx.store.folderOrder(folder.id, folder.uidvalidity);
  const asksToSort = sorts(client, ctx.account);
  let found: number[] | undefined;
  if (asksToSort) {
    const exists = (client.mailbox && client.mailbox.exists) || 0;
    const isKnown = known.sorted || known.upTo > 0;
    if (!isKnown && exists > INLINE_DATES && learnLater(folder, ctx)) return search();
    const sorted = await sortByArrival(client, query, { waitMs: SORT_MS, onHang: () => refused(ctx.account, 2) });
    // An answer that names no message may be one that says nothing.
    if (sorted && (sorted.length > 0 || isWhole || (found = await search()).length === 0)) {
      refusals.delete(ctx.account.id);
      if (isWhole) noteSorted(folder, sorted, ctx);
      return sorted;
    }
  }
  // When the connection is what failed, this throws, and SORT wasn't refused.
  const uids = found ?? (await search());
  if (asksToSort) refused(ctx.account);
  // The server sorted this folder before and will again: what it said then holds.
  const isOnce = canSort(client) && known.sorted && (refusals.get(ctx.account.id)?.count ?? 0) < REFUSES;
  if (isOnce) {
    const last = orders.get(folder);
    if (!known.mixed || last) {
      // What came since may be old mail that was moved in: that shows when the server sorts again.
      // Not after a filtered list: when only its sort is refused, the state would move again and again.
      if (isWhole) learnLater(folder, ctx, Math.max(0, (refusals.get(ctx.account.id)?.until ?? 0) - Date.now()));
      return known.mixed && last ? lastOrder(last, uids) : uids;
    }
  }
  return byKeptDates(client, folder, uids, { isWhole, waits: isOnce }, ctx);
}

/** `uids` in the order from before, what came since as the newest. */
function lastOrder(last: Dated, uids: number[]): number[] {
  const { known, unknown } = split(last, uids);
  return [...Array.from(known.uids), ...unknown];
}

function joined(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/**
 * The order by the dates the proxy keeps; `uids` ascending. It is noted for
 * the next time when they are all of the folder's (`isWhole`). With `waits` it
 * reads as many dates as it needs, else a large number of them in the
 * background.
 */
async function byKeptDates(
  client: ImapFlow,
  folder: Folder,
  uids: number[],
  { isWhole = false, waits = false }: { isWhole?: boolean; waits?: boolean },
  ctx: Ctx,
): Promise<number[]> {
  const known = ctx.store.folderOrder(folder.id, folder.uidvalidity);
  const note = (order: { lastDate: number; mixed: boolean }) => {
    if (isWhole) ctx.store.putFolderDates(folder.id, folder.uidvalidity, { upTo: uids[uids.length - 1] ?? 0, ...order });
  };
  let order: Dated;
  const last = orders.get(folder);
  if (!known.mixed) {
    if (isWhole) sweepLater(folder, uids, ctx);
    // Looked at before, up to `known.upTo`: only what came since is new.
    let first = uids.length;
    while (first > 0 && uids[first - 1]! > known.upTo) first--;
    if (first === uids.length) return uids;
    const dates = await datesOf(client, folder, uids.slice(first), ctx, waits);
    if (!dates) return uids;
    if (dates.every((at, i) => at >= (i === 0 ? known.lastDate : dates[i - 1]!))) {
      note({ lastDate: dates[dates.length - 1]!, mixed: false });
      return uids;
    }
    const before = await datesOf(client, folder, uids.slice(0, first), ctx, waits);
    if (!before) return uids;
    order = sortByDate(uids, joined(before, dates));
  } else if (last?.dates) {
    // What came since is added to the order there is.
    const { known: kept, unknown } = split(last, uids);
    const dates = unknown.length > 0 ? await datesOf(client, folder, unknown, ctx, waits) : new Float64Array(0);
    if (!dates) return lastOrder(last, uids);
    order = unknown.length > 0 ? merge(kept, sortByDate(unknown, dates)) : kept;
  } else {
    const dates = await datesOf(client, folder, uids, ctx, waits, isWhole);
    if (!dates) return uids;
    order = sortByDate(uids, dates);
  }
  // The mail that was out of order may be gone again.
  const mixed = !isAscending(order.uids);
  note({ lastDate: order.dates![order.dates!.length - 1] ?? 0, mixed });
  if (isWhole && mixed) orders.set(folder, order);
  else if (isWhole) orders.delete(folder);
  return Array.from(order.uids);
}

/**
 * The dates of `uids` (ascending), aligned with them, read from the server
 * where they aren't kept. Null when those are too many to wait for; they are
 * read in the background then. With `isWhole`, `uids` are all of the folder's,
 * and dates kept of other messages go.
 */
async function datesOf(
  client: ImapFlow,
  folder: Folder,
  uids: number[],
  ctx: Ctx,
  waits: boolean,
  isWhole = false,
): Promise<Float64Array | null> {
  const dates = new Float64Array(uids.length);
  if (uids.length === 0) return dates;
  const missing = await readKept(folder, uids, dates, ctx, isWhole);
  if (missing.length > INLINE_FETCH && !waits && learnLater(folder, ctx)) return null;
  if (missing.length > 0) {
    const read = await fetchDates(client, folder, missing, ctx);
    uids.forEach((uid, i) => {
      if (dates[i] === 0) dates[i] = read.get(uid) ?? 0;
    });
  }
  // One without a date stays behind the message before it.
  for (let i = 1; i < dates.length; i++) if (dates[i] === 0) dates[i] = dates[i - 1]!;
  return dates;
}

/** Fills in the dates that are kept; the UIDs without one. */
async function readKept(folder: Folder, uids: number[], dates: Float64Array, ctx: Ctx, isWhole: boolean): Promise<number[]> {
  const { store, account } = ctx;
  if (uids.length <= SLICE && !isWhole) {
    const kept = new Map(store.emailDates(account.id, folder.id, folder.uidvalidity, uids));
    uids.forEach((uid, i) => (dates[i] = kept.get(uid) ?? 0));
  } else {
    let i = 0;
    let gone: number[] = [];
    for (let after = isWhole ? 0 : uids[0]! - 1; ; await turn()) {
      const rows = store.emailDatesAfter(account.id, folder.id, folder.uidvalidity, after, SLICE);
      for (const [uid, at, isOnlyDate] of rows) {
        while (i < uids.length && uids[i]! < uid) i++;
        if (uids[i] === uid) dates[i] = at > 0 ? at : 0;
        else if (isWhole && isOnlyDate) gone.push(uid);
      }
      if (gone.length > 0) store.deleteEmailCacheUids(account.id, folder.id, gone);
      gone = [];
      if (rows.length < SLICE || (!isWhole && i >= uids.length)) break;
      after = rows[rows.length - 1]![0];
    }
  }
  return uids.filter((_, i) => dates[i] === 0);
}

/** How many messages a folder had when its kept dates were last looked through. */
const swept = new Map<string, number>();

/**
 * Drops the dates of messages that are gone from a large folder. The thread
 * index does it for the others, but doesn't ask for all UIDs of one this size.
 */
function sweepLater(folder: Folder, uids: number[], ctx: Ctx): void {
  const before = swept.get(keyOf(folder)) ?? Infinity;
  if (uids.length <= INLINE_DATES || uids.length > before - SLICE) return;
  swept.set(keyOf(folder), uids.length);
  readKept(folder, uids, new Float64Array(uids.length), ctx, true).catch((e: unknown) => {
    log.warn({ err: (e as Error).message }, "the dates of deleted mail couldn't be dropped");
  });
}

async function fetchDates(client: ImapFlow, folder: Folder, uids: number[], ctx: Ctx): Promise<Map<number, number>> {
  const dates = new Map<number, number>();
  if (uids.length === 0) return dates;
  const rows: EmailCacheUpsert[] = [];
  for await (const msg of fetchByUid(client, uids, { uid: true, internalDate: true })) {
    const ms = dateMs(msg.internalDate);
    if (!msg.uid || ms == null) continue;
    // 0 stands for an unknown date: all of 1970 and before are the first ms after it.
    const at = Math.max(1, ms);
    dates.set(msg.uid, at);
    rows.push({ accountId: ctx.account.id, mailboxId: folder.id, uidvalidity: folder.uidvalidity, uid: msg.uid, internaldate: at });
    // The answer comes in faster than it is read here, so other requests
    // would wait for all of it.
    if (rows.length % ROWS === 0) await turn();
  }
  // Nor do the list and its mails wait for the dates to be written.
  void (async () => {
    await later(START_MS);
    for (let i = 0; i < rows.length; i += ROWS) {
      await turn();
      ctx.store.upsertEmailCacheRows(rows.slice(i, i + ROWS));
    }
  })().catch((e: unknown) => log.warn({ err: (e as Error).message }, "the dates of a folder couldn't be kept"));
  return dates;
}

interface Job {
  folder: Folder;
  ctx: Ctx & { pool: ImapPool };
  failures: number;
}
/** Folders whose dates are being read, wait for their turn or for the next try. */
const learning = new Map<string, Job>();
/** What waits for its turn, by account: one folder at a time, the one asked for last first. */
const waiting = new Map<number, Job[]>();
const running = new Set<number>();
let atWork = 0;
/** Who waits until fewer than AT_ONCE folders are looked at. */
const turns: (() => void)[] = [];
const retries = new Set<NodeJS.Timeout>();

const keyOf = (folder: Folder) => `${folder.id}|${folder.uidvalidity}`;

/** For tests. */
export function resetDateOrder(): void {
  orders.clear();
  refusals.clear();
  learning.clear();
  waiting.clear();
  running.clear();
  swept.clear();
  atWork = turns.length = 0;
  for (const timer of retries) clearTimeout(timer);
  retries.clear();
}

/**
 * Has a large folder's dates looked at on another connection, `ms` from now at
 * the earliest. False when there is none to do it on: the list then has to wait.
 */
function learnLater(folder: Folder, ctx: Ctx, ms = 0): boolean {
  const { pool } = ctx;
  if (!pool) return false;
  const key = keyOf(folder);
  if (learning.has(key)) return true;
  const job: Job = { folder, ctx: { account: ctx.account, store: ctx.store, pool }, failures: 0 };
  learning.set(key, job);
  if (ms > 0) enqueueIn(ms, job);
  else enqueue(job);
  return true;
}

function enqueueIn(ms: number, job: Job): void {
  const timer = setTimeout(() => {
    retries.delete(timer);
    enqueue(job);
  }, ms);
  timer.unref();
  retries.add(timer);
}

function enqueue(job: Job): void {
  const { id } = job.ctx.account;
  const queue = waiting.get(id) ?? [];
  waiting.set(id, queue);
  queue.push(job);
  if (running.has(id)) return;
  running.add(id);
  void (async () => {
    // The request that asked for the list has its mails still to read.
    await later(START_MS);
    // Between two folders the connection goes back to who waits for one.
    while (queue.length > 0) {
      if (atWork >= AT_ONCE) await new Promise<void>((resolve) => turns.push(resolve));
      else atWork++;
      try {
        await work(queue.pop()!);
      } finally {
        const next = turns.shift();
        if (next) next();
        else atWork--;
      }
    }
    waiting.delete(id);
    running.delete(id);
  })();
}

async function work(job: Job): Promise<void> {
  const { folder, ctx } = job;
  const key = keyOf(folder);
  try {
    const isOrder = await learn(folder, ctx);
    learning.delete(key);
    // The lists given out so far weren't by date: clients have to ask again.
    if (!isOrder) void moveState(ctx);
  } catch (e) {
    job.failures++;
    const again = job.failures < TRIES;
    log.warn({ err: (e as Error).message, again }, "the dates of a folder couldn't be read");
    if (!again) return void learning.delete(key);
    // No client asks again by itself for a list whose state hasn't moved.
    enqueueIn(PAUSE_MS * 2 ** (job.failures - 1), job);
  }
}

async function moveState({ account, store }: Ctx): Promise<void> {
  await requestsAnswered(account.id);
  try {
    store.bumpState(account.id, "email");
  } catch (e) {
    log.warn({ err: (e as Error).message }, "the state of an account couldn't be moved");
  }
}

/** Works out the order of a folder and notes it. Whether it is the order of the UIDs. */
async function learn(folder: Folder, ctx: Ctx & { pool: ImapPool }): Promise<boolean> {
  const { pool, account, store } = ctx;
  return pool.withConnection(account, "bulk", (client) => {
    const wasOpen = !!client.mailbox && client.mailbox.path === folder.name;
    return withMailbox(client, folder.name, async () => {
      // One that was open shows the folder as it was then.
      if (wasOpen) await client.noop();
      const live = client.mailbox && Number(client.mailbox.uidValidity);
      if (live !== folder.uidvalidity) return true;
      const asksToSort = sorts(client, account);
      if (asksToSort) {
        const sorted = await sortByArrival(client, {}, { waitMs: LEARN_SORT_MS, onHang: () => refused(account, 2) });
        if (sorted) {
          refusals.delete(account.id);
          noteSorted(folder, sorted, ctx);
          return isAscending(sorted);
        }
      }
      const found = await client.search({ all: true }, { uid: true });
      if (!Array.isArray(found)) throw new Error("the mail server refused the search");
      if (asksToSort) refused(account);
      return isAscending(await byKeptDates(client, folder, found, { isWhole: true, waits: true }, ctx));
    });
  });
}
