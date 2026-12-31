import type { ImapFlow } from "imapflow";
import type { AccountRow, Store } from "../../state/store.js";
import type { ImapPool } from "../../imap/pool.js";
import { assignRoles } from "../../mapping/mailboxRoles.js";
import { decodeMailboxId, encodeMailboxId } from "../../mapping/ids.js";
import { decodeCounterState, encodeCounterState } from "../../state/states.js";
import { JmapError, accountNotFound, invalidArguments, notFound } from "../errors.js";
import { changesFromLog } from "./_shared.js";
import { folderThreadCounts } from "./threads.js";
import { accountTurns } from "../../sieve/turns.js";
import { log } from "../../util/log.js";
import {
  changesOrCannotCalculate,
  queryChangesOrCannotCalculate,
  type ChangesResponse,
  type QueryChangesResponse,
} from "./_shared.js";

export interface MailboxJson {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number;
  totalEmails: number;
  unreadEmails: number;
  totalThreads: number;
  unreadThreads: number;
  myRights: {
    mayReadItems: boolean;
    mayAddItems: boolean;
    mayRemoveItems: boolean;
    maySetSeen: boolean;
    maySetKeywords: boolean;
    mayCreateChild: boolean;
    mayRename: boolean;
    mayDelete: boolean;
    maySubmit: boolean;
  };
  isSubscribed: boolean;
}

// In-memory mailbox-list cache. The slow part of "click a folder" is the
// IMAP LIST + per-mailbox STATUS, which the client triggers on every JMAP
// envelope (Mailbox/get is conventional before Email/query). We cache the
// projected JSON keyed by account + mailbox-state counter:
//   - mutations bump the `mailbox` state, so the next call misses naturally.
//   - a hard TTL guards against any state drift from outside the proxy
//     (NEW MAIL arriving server-side, another client moving a message). The
//     LIST after it moves the states when it finds such a change, and while a
//     client has an event stream open, push/idle.ts asks for it in time.
// Memory cost is tiny (one MailboxJson array per account); reset on logout
// is implicit because `cache` is process-local.
interface ListCacheEntry {
  list: MailboxJson[];
  state: number;
  /** The account's Email state when the LIST went out (see `opts.matchEmailState`). */
  emailState: number;
  refreshedAt: number;
}
const listCache = new Map<number, ListCacheEntry>();
const countedMailboxes = new WeakSet<MailboxJson>();
const LIST_CACHE_HARD_TTL_MS = 30_000;
const LIST_CACHE_STALE_MS = 30 * 60_000;
const listRefresh = new Map<number, Promise<void>>();

// What the last LIST reported for each folder, by account and path. With
// LIST-STATUS this costs nothing extra, and it lets the thread index tell a
// folder that has not changed without SELECTing it.
export interface LiveMailboxStatus {
  uidValidity: number;
  uidNext: number;
  messages: number;
  /**
   * HIGHESTMODSEQ (RFC 7162), when the server has CONDSTORE. It moves with
   * every change in the folder, flags and keywords included, so a search
   * result for the folder holds as long as it doesn't.
   */
  highestModseq?: number;
}
const liveStatus = new Map<number, Map<string, LiveMailboxStatus>>();

export function liveMailboxStatus(accountId: number, path: string): LiveMailboxStatus | undefined {
  return liveStatus.get(accountId)?.get(path);
}

// What the proxy itself changed in a folder since the last LIST, by account and
// path: how many messages it put there, 0 when it only changed or removed some.
// Clients know of that already, so a LIST that shows it is no news.
interface OwnChange {
  added: number;
  consumed: number;
  consumedRevision: number;
  revision: number;
}
const ownChanges = new Map<number, Map<string, OwnChange>>();

export function noteOwnChange(accountId: number, path: string, added = 0): void {
  let own = ownChanges.get(accountId);
  if (!own) ownChanges.set(accountId, (own = new Map()));
  const change = own.get(path) ?? { added: 0, consumed: 0, consumedRevision: 0, revision: 0 };
  change.added += added;
  change.revision++;
  own.set(path, change);
}

// Two connections may list the same account in parallel. The first *answer*
// needs the moves since the previous snapshot, even if its LIST started last.
// Keep the high-water mark from before I/O so a later write (including a
// flags-only change) remains for the next LIST. Failed reads consume nothing.
function ownChangesBeforeList(accountId: number) {
  const pending = ownChanges.get(accountId);
  const snapshot = Array.from(pending ?? [], ([path, change]) =>
    ({ path, change, added: change.added, revision: change.revision }));
  return () => {
    const own = new Map<string, number>();
    if (!pending || pending !== ownChanges.get(accountId)) return own;
    for (const { path, change, added, revision } of snapshot) {
      if (pending.get(path) !== change || revision <= change.consumedRevision) continue;
      own.set(path, added - change.consumed);
      change.consumed = added;
      change.consumedRevision = revision;
      if (change.revision === revision) pending.delete(path);
    }
    if (!pending.size) ownChanges.delete(accountId);
    return own;
  };
}

/** Folders the proxy took mail out of since their counts were read, as `account|path`. */
const ownRemovals = new Set<string>();
/** Accounts where another program took mail out of a folder and only the counts after an own change showed it: the next LIST tells. */
const removedElsewhere = new Set<number>();

export function noteOwnRemoval(accountId: number, path: string): void {
  ownRemovals.add(`${accountId}|${path}`);
}

/** Accounts whose INBOX an IDLE connection watches. It tells of every change there itself. */
const watchedInbox = new Set<number>();

export function setInboxWatched(accountId: number, isWatched: boolean): void {
  if (isWatched) watchedInbox.add(accountId);
  else watchedInbox.delete(accountId);
}

/** When the list listMailboxes keeps for the account was read, 0 without one. */
export function mailboxesListedAt(accountId: number): number {
  return listCache.get(accountId)?.refreshedAt ?? 0;
}

function scheduleListRefresh(pool: ImapPool, account: AccountRow, store: Store): void {
  if (listRefresh.has(account.id)) return;
  const job = (async () => {
    let lease: { client: ImapFlow; release: () => void } | null = null;
    try {
      lease = await pool.acquire(account, "bulk");
      await listMailboxes(lease.client, account, store, { force: true });
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "mailbox list refresh failed",
      );
    } finally {
      lease?.release();
    }
  })();
  listRefresh.set(account.id, job);
  void job.finally(() => {
    if (listRefresh.get(account.id) === job) listRefresh.delete(account.id);
  });
}

// Folders being created, renamed or deleted, by account. A LIST that ran beside
// such a write may hold the tree from before it, or already the one after it
// while the renamed row still has its old path. Either way its rows would
// replace a folder the write keeps, id and order included, so it writes none.
const folderWrites = new Map<number, { running: number; ended: number }>();

function writesOf(accountId: number): { running: number; ended: number } {
  let w = folderWrites.get(accountId);
  if (!w) folderWrites.set(accountId, (w = { running: 0, ended: 0 }));
  return w;
}

/** Runs `write`: the IMAP command and what follows from it for the rows, but not the LIST after it. */
async function folderWrite<T>(accountId: number, write: () => Promise<T>): Promise<T> {
  const w = writesOf(accountId);
  w.running++;
  try {
    return await write();
  } finally {
    w.running--;
    w.ended++;
  }
}

/** A folder the server lists but won't SELECT (RFC 3501 \Noselect, RFC 5258 \NonExistent). */
function isNoselect(flags: Iterable<string> | undefined): boolean {
  for (const f of flags ?? []) {
    const l = f.toLowerCase();
    if (l === "\\noselect" || l === "\\nonexistent") return true;
  }
  return false;
}

/**
 * The folders that are there. A server may also list a deleted one as
 * \\NonExistent as long as it is subscribed (RFC 5258, Cyrus does). One that
 * has folders below it stays, as they are shown under it.
 */
function withoutDeleted<T extends { path: string; delimiter?: string; flags?: Iterable<string> }>(list: T[]): T[] {
  const isMissing = (it: T) => [...(it.flags ?? [])].some((f) => f.toLowerCase() === "\\nonexistent");
  if (!list.some(isMissing)) return list;
  const parents = new Set<string>();
  for (const it of list) {
    if (isMissing(it) || !it.delimiter) continue;
    for (let i = it.path.indexOf(it.delimiter); i > 0; i = it.path.indexOf(it.delimiter, i + 1)) parents.add(it.path.slice(0, i));
  }
  return list.filter((it) => !isMissing(it) || parents.has(it.path));
}

/**
 * `matchEmailState` also refreshes when the Email state moved since the last
 * LIST: a caller that relies on the folders' HIGHESTMODSEQ (the
 * account-wide Email/query) must not judge by statuses from before the change.
 *
 * A list past the short TTL but younger than 30 minutes, whose mailbox and
 * email states still match, is returned immediately. The recount runs on the
 * bulk connection. A state mismatch, including an IDLE bump, still waits for
 * a new LIST.
 */
export async function listMailboxes(
  client: ImapFlow,
  account: AccountRow,
  store: Store,
  opts: { force?: boolean; matchEmailState?: boolean; pool?: ImapPool } = {},
): Promise<MailboxJson[]> {
  if (!opts.force) {
    const cached = listCache.get(account.id);
    if (cached) {
      const age = Date.now() - cached.refreshedAt;
      const fresh = age < LIST_CACHE_HARD_TTL_MS;
      const stateMatch = cached.state === store.getState(account.id, "mailbox");
      const emailMatch = !opts.matchEmailState || cached.emailState === store.getState(account.id, "email");
      if (fresh && stateMatch && emailMatch) return cached.list;
      if (opts.pool && stateMatch && emailMatch && age < LIST_CACHE_STALE_MS) {
        scheduleListRefresh(opts.pool, account, store);
        return cached.list;
      }
    }
  }
  // Taken before the LIST, so a change that lands while it runs leaves the
  // entry looking older than it is, never newer.
  const mailboxState = store.getState(account.id, "mailbox");
  const emailState = store.getState(account.id, "email");
  const writes = writesOf(account.id);
  const endedBefore = writes.ended;
  const takeOwnChanges = ownChangesBeforeList(account.id);
  const list = withoutDeleted(
    await (async () => {
      // Servers such as Dovecot answer LIST-STATUS for the currently selected
      // mailbox from the session's cached view until NOOP syncs external changes.
      const selectedPath = client.mailbox && typeof client.mailbox === "object" ? client.mailbox.path : "";
      if (selectedPath && typeof client.noop === "function") await client.noop();
      return client.list({
        statusQuery: { messages: true, unseen: true, uidNext: true, uidValidity: true, highestModseq: true },
      });
    })(),
  );
  const own = takeOwnChanges();
  const statusByPath = new Map<string, LiveMailboxStatus>();
  for (const it of list) {
    const st = it.status;
    if (st?.uidNext == null || st.uidValidity == null || st.messages == null) continue;
    statusByPath.set(it.path, {
      uidValidity: Number(st.uidValidity),
      uidNext: Number(st.uidNext),
      messages: st.messages,
      ...(st.highestModseq != null ? { highestModseq: Number(st.highestModseq) } : {}),
    });
  }
  // The statuses stand also beside a folder write: they hold UIDVALIDITY, and
  // the ones from before would pass a changed folder off as unchanged.
  const statusBefore = liveStatus.get(account.id);
  liveStatus.set(account.id, statusByPath);
  if (writes.running > 0 || writes.ended !== endedBefore) return projectMailboxes(account, store);
  const idByPath = new Map<string, number>();
  const noselect = new Set(list.filter((it) => isNoselect(it.flags)).map((it) => it.path));
  const roles = assignRoles(list.filter((it) => !noselect.has(it.path)));

  const upsert = store.prep(
    `INSERT INTO mailbox(account_id, name, delim, role, special_use,
                         uidvalidity, highest_modseq, total, unread, subscribed, last_seen, noselect)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(account_id, name) DO UPDATE SET
       delim=excluded.delim, role=excluded.role, special_use=excluded.special_use,
       total=excluded.total, unread=excluded.unread, subscribed=excluded.subscribed,
       last_seen=excluded.last_seen, noselect=excluded.noselect
     RETURNING id`,
  );
  // A server that couldn't count a folder this time says nothing about its mail: the last counts stay.
  const known = new Map(
    (store.prep(`SELECT name, total, unread, noselect FROM mailbox WHERE account_id = ?`).all(account.id) as {
      name: string;
      total: number;
      unread: number;
      noselect: number;
    }[]).map((r) => [r.name, r]),
  );
  const setParent = store.prep(`UPDATE mailbox SET parent_id = ? WHERE id = ?`);
  // Another program's doing, which no client heard of yet.
  const livePaths = new Set(list.map((it) => it.path));
  const hasInbox = list.some((it) => it.path.toUpperCase() === "INBOX");
  const lostMail =
    hasInbox &&
    [...known].some(
      ([name, row]) =>
        !livePaths.has(name) && (row.total > 0 || (row.noselect !== 1 && !!statusBefore && !statusBefore.has(name))),
    );
  const mailMoved = removedElsewhere.delete(account.id) || lostMail || (!!statusBefore && list.some((it) => {
    const [was, now, row] = [statusBefore.get(it.path), statusByPath.get(it.path), known.get(it.path)];
    if (!was) {
      // A folder without STATUS may be populated even when we had no count to display.
      const total = it.status?.messages;
      const unseen = it.status?.unseen;
      return (
        ((total !== undefined && total !== (row?.total ?? 0)) ||
          (unseen !== undefined && unseen !== (row?.unread ?? 0))) &&
        !own.has(it.path)
      );
    }
    if (!now || (it.path.toUpperCase() === "INBOX" && watchedInbox.has(account.id))) return false;
    if (now.uidValidity !== was.uidValidity || now.uidNext - was.uidNext > (own.get(it.path) ?? 0)) return true;
    // On Gmail a change in one label shows in the others that have the message.
    if (account.kind === "gmail" && own.size > 0) return false;
    // After an own change the counts were read again (refreshMailboxCounts): others are somebody else's doing.
    if (now.messages !== row?.total || (it.status?.unseen ?? row.unread) !== row.unread) return true;
    return !own.has(it.path) && now.highestModseq !== was.highestModseq;
  }));
  const listBefore = listCache.get(account.id)?.list;

  const txn = store.db.transaction((items: typeof list) => {
    for (const it of items) {
      const last = noselect.has(it.path) ? undefined : known.get(it.path);
      const row = upsert.get(
        account.id,
        it.path,
        it.delimiter ?? "/",
        roles.get(it.path) ?? null,
        it.specialUse ?? null,
        0,
        0,
        it.status?.messages ?? last?.total ?? 0,
        it.status?.unseen ?? last?.unread ?? 0,
        it.subscribed ? 1 : 0,
        Date.now(),
        noselect.has(it.path) ? 1 : 0,
      ) as { id: number };
      idByPath.set(it.path, row.id);
    }
    // In a second pass, as the list names system folders before their parents.
    // A system folder whose parent only holds folders (Gmail's "[Gmail]")
    // shows at the top level.
    for (const it of items) {
      const hoisted = roles.has(it.path) && noselect.has(it.parentPath ?? "");
      const parentId = it.parentPath && !hoisted ? idByPath.get(it.parentPath) ?? null : null;
      setParent.run(parentId, idByPath.get(it.path)!);
    }
  });
  txn(list);

  // Reconcile: drop rows the server no longer reports. The upsert above
  // refreshes existing rows but doesn't delete them, so without this step
  // the DB accumulates ghosts from external deletes (or our own mailboxDelete
  // calls) — and the duplicate-name guard would then reject legitimate
  // recreations of a name.
  const stale = store
    .prep(`SELECT id, name FROM mailbox WHERE account_id = ?`)
    .all(account.id) as Array<{ id: number; name: string }>;
  const delMbox = store.prep(`DELETE FROM mailbox WHERE id = ? AND account_id = ?`);
  const delTxn = store.db.transaction((victims: typeof stale) => {
    for (const v of victims) if (!livePaths.has(v.name)) delMbox.run(v.id, account.id);
  });
  // Every mailbox has an INBOX (RFC 3501 §5.1). A list without one is a server
  // that had a bad moment, and says nothing about folders being gone: their
  // rows carry the order the user gave them.
  if (hasInbox) delTxn(stale);
  else log.warn({ accountId: account.id, folders: list.length }, "the mail server listed no INBOX; keeping the folders known before");

  const projected = projectMailboxes(account, store);
  const foldersMoved = !!listBefore && foldersOf(listBefore) !== foldersOf(projected);
  const entry = { list: projected, state: mailboxState, emailState, refreshedAt: Date.now() };
  // The state from before a bump is the list's when nothing else moved it meanwhile.
  const bump = (kind: "mailbox" | "email", before: number) => {
    const isOurs = store.getState(account.id, kind) === before;
    const state = store.bumpState(account.id, kind);
    return isOurs ? state : before;
  };
  if (mailMoved) entry.emailState = bump("email", emailState);
  if (mailMoved || foldersMoved) entry.state = bump("mailbox", mailboxState);
  listCache.set(account.id, entry);
  return projected;
}

/** The folders without their counts, to tell whether one came, went or changed. */
const foldersOf = (list: MailboxJson[]): string =>
  JSON.stringify(list.map((m) => [m.id, m.name, m.parentId, m.role, m.isSubscribed, m.myRights.mayReadItems]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)));

/** The account's folders as the database has them. */
function projectMailboxes(account: AccountRow, store: Store): MailboxJson[] {
  const rows = store
    .prep(`SELECT * FROM mailbox WHERE account_id = ?`)
    .all(account.id) as Array<{
    id: number;
    name: string;
    parent_id: number | null;
    delim: string | null;
    role: string | null;
    total: number;
    unread: number;
    subscribed: number;
    noselect: number;
  }>;

  const sortOrders = store.getMailboxSortOrders(account.id);
  return rows.map((r) => ({
    id: encodeMailboxId({ accountIdx: account.id, mailboxIdx: r.id }),
    name: leafName(r.name, r.delim),
    parentId: r.parent_id ? encodeMailboxId({ accountIdx: account.id, mailboxIdx: r.parent_id }) : null,
    role: r.role,
    sortOrder: sortOrders.get(r.id) ?? 0,
    totalEmails: r.total,
    unreadEmails: r.unread,
    totalThreads: r.total,
    unreadThreads: r.unread,
    // A \Noselect folder (Gmail's "[Gmail]") only holds other folders: it
    // can't be opened, so it holds no mail and takes none.
    myRights: {
      mayReadItems: r.noselect !== 1,
      mayAddItems: r.noselect !== 1,
      mayRemoveItems: r.noselect !== 1,
      maySetSeen: r.noselect !== 1,
      maySetKeywords: r.noselect !== 1,
      mayCreateChild: r.delim !== "",
      mayRename: r.role == null,
      mayDelete: r.role == null,
      maySubmit: r.noselect !== 1,
    },
    isSubscribed: r.subscribed === 1,
  }));
}

/** Forget what is known of an account's folders, after its mail server changed. */
export function forgetMailboxLists(accountId: number): void {
  listCache.delete(accountId);
  liveStatus.delete(accountId);
  ownChanges.delete(accountId);
  removedElsewhere.delete(accountId);
}

/** Forget every account's cached folder list and statuses (tests start each from scratch). */
export function resetMailboxListCache(): void {
  listCache.clear();
  liveStatus.clear();
  ownChanges.clear();
  ownRemovals.clear();
  removedElsewhere.clear();
  watchedInbox.clear();
}

// Force the next listMailboxes() call to re-run LIST (used after Mailbox/set).
function invalidateListCache(accountId: number): void {
  listCache.delete(accountId);
}

// Targeted alternative to a full LIST+STATUS sweep: after an Email mutation we
// know exactly which folders changed counts, so STATUS just those, update the
// DB rows, and re-stamp the cached list with the (already bumped) mailbox
// state so the next Mailbox/get is served from memory with fresh counts.
// On any failure the cache entry is dropped — the next Mailbox/get falls back
// to the full refresh.
export async function refreshMailboxCounts(
  client: ImapFlow,
  account: AccountRow,
  store: Store,
  mailboxIdxs: number[],
): Promise<void> {
  const entry = listCache.get(account.id);
  if (mailboxIdxs.length === 0) {
    // We know something mutated but not where; be conservative.
    invalidateListCache(account.id);
    return;
  }
  try {
    const updateCounts = store.prep(
      `UPDATE mailbox SET total = ?, unread = ? WHERE id = ? AND account_id = ?`,
    );
    for (const idx of mailboxIdxs) {
      const row = store
        .prep(`SELECT id, name, total FROM mailbox WHERE id = ? AND account_id = ?`)
        .get(idx, account.id) as { id: number; name: string; total: number } | undefined;
      if (!row) continue;
      noteOwnChange(account.id, row.name);
      const isOurs = ownRemovals.delete(`${account.id}|${row.name}`);
      const selectedPath = client.mailbox && typeof client.mailbox === "object" ? client.mailbox.path : "";
      if (selectedPath === row.name && typeof client.noop === "function") await client.noop();
      const st = await client.status(row.name, { messages: true, unseen: true });
      if (st === false) {
        invalidateListCache(account.id);
        return;
      }
      const total = st.messages ?? 0;
      const unread = st.unseen ?? 0;
      if (total < row.total && !isOurs && !(row.name.toUpperCase() === "INBOX" && watchedInbox.has(account.id))) removedElsewhere.add(account.id);
      updateCounts.run(total, unread, idx, account.id);
      if (entry) {
        const encId = encodeMailboxId({ accountIdx: account.id, mailboxIdx: idx });
        const mb = entry.list.find((m) => m.id === encId);
        if (mb) {
          mb.totalEmails = total;
          mb.unreadEmails = unread;
          mb.totalThreads = total;
          mb.unreadThreads = unread;
          countedMailboxes.delete(mb);
        }
      }
    }
    if (entry) entry.state = store.getState(account.id, "mailbox");
  } catch {
    invalidateListCache(account.id);
  }
}

/** The last level of a folder path, cut only at the server's own delimiter: a "." or "/" in a name is part of it. */
function leafName(path: string, delim: string | null): string {
  const idx = delim ? path.lastIndexOf(delim) : -1;
  return idx >= 0 ? path.slice(idx + delim!.length) : path;
}

export async function mailboxGet(
  args: { accountId: string; ids: string[] | null; properties?: string[] | null },
  ctx: { account: AccountRow; client: ImapFlow; store: Store; pool?: ImapPool },
): Promise<{ accountId: string; state: string; list: Partial<MailboxJson>[]; notFound: string[] }> {
  if (typeof args.accountId !== "string") throw invalidArguments("accountId is required");
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  if (args.ids !== null && args.ids !== undefined && !Array.isArray(args.ids)) {
    throw invalidArguments("ids must be an array or null");
  }
  if (args.properties != null && !Array.isArray(args.properties)) {
    throw invalidArguments("properties must be an array or null");
  }
  const all = await listMailboxes(ctx.client, ctx.account, ctx.store, { pool: ctx.pool });
  const list = args.ids ? all.filter((m) => args.ids!.includes(m.id)) : all;
  const notFound = args.ids ? args.ids.filter((id) => !all.some((m) => m.id === id)) : [];
  const wantsThreads =
    args.properties == null ||
    args.properties.includes("totalThreads") ||
    args.properties.includes("unreadThreads");
  if (wantsThreads) {
    for (const mb of list) {
      if (!mb.myRights.mayReadItems || mb.totalEmails <= 1 || countedMailboxes.has(mb)) continue;
      const idx = decodeMailboxId(mb.id).mailboxIdx;
      const row = ctx.store
        .prep(`SELECT name FROM mailbox WHERE id = ? AND account_id = ?`)
        .get(idx, ctx.account.id) as { name: string } | undefined;
      if (!row) continue;
      const counts = await folderThreadCounts(ctx, idx, row.name, mb.totalEmails, mb.unreadEmails);
      mb.totalThreads = counts.totalThreads;
      mb.unreadThreads = counts.unreadThreads;
      countedMailboxes.add(mb);
    }
  }
  // RFC 8620 §5.1: if `properties` is given, return only those properties (id
  // is always returned). null/undefined means all properties.
  const projected = args.properties
    ? list.map((m) => projectProperties(m, args.properties!))
    : list;
  return {
    accountId: args.accountId,
    state: mailboxState(ctx.store, ctx.account.id),
    list: projected,
    notFound,
  };
}

function projectProperties(mb: MailboxJson, props: string[]): Partial<MailboxJson> {
  const out: Record<string, unknown> = { id: mb.id };
  const want = new Set(props);
  for (const k of Object.keys(mb)) {
    if (k === "id" || want.has(k)) out[k] = (mb as unknown as Record<string, unknown>)[k];
  }
  return out as Partial<MailboxJson>;
}

function mailboxState(store: Store, accountId: number): string {
  return encodeCounterState(store.getState(accountId, "mailbox"));
}

// --- Mailbox/query --------------------------------------------------------

export interface MailboxQueryArgs {
  accountId: string;
  filter?: { hasAnyRole?: boolean; isSubscribed?: boolean; parentId?: string | null; role?: string | null };
  sort?: { property: string; isAscending?: boolean }[];
  position?: number;
  limit?: number;
}

// Mailbox/query is cheap: we already cache the full list in SQLite. Filters
// supported are the ones a UI actually uses (hasAnyRole, isSubscribed,
// parentId, role). Sort is best-effort: we order by sortOrder then name.
export async function mailboxQuery(
  args: MailboxQueryArgs,
  ctx: { account: AccountRow; client: ImapFlow; store: Store; pool?: ImapPool },
): Promise<{
  accountId: string;
  queryState: string;
  canCalculateChanges: boolean;
  position: number;
  total: number;
  ids: string[];
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const all = await listMailboxes(ctx.client, ctx.account, ctx.store, { pool: ctx.pool });
  let result = all;
  const f = args.filter;
  if (f) {
    if (f.hasAnyRole === true) result = result.filter((m) => m.role !== null);
    else if (f.hasAnyRole === false) result = result.filter((m) => m.role === null);
    if (f.isSubscribed === true) result = result.filter((m) => m.isSubscribed);
    else if (f.isSubscribed === false) result = result.filter((m) => !m.isSubscribed);
    if (f.parentId !== undefined) {
      result = result.filter((m) => (m.parentId ?? null) === (f.parentId ?? null));
    }
    if (f.role !== undefined) result = result.filter((m) => m.role === f.role);
  }
  const sort = args.sort ?? [{ property: "sortOrder" }];
  result = [...result].sort((a, b) => {
    for (const s of sort) {
      const asc = s.isAscending !== false;
      const av = (a as unknown as Record<string, unknown>)[s.property];
      const bv = (b as unknown as Record<string, unknown>)[s.property];
      if (av === bv) continue;
      const cmp = (av as number | string) < (bv as number | string) ? -1 : 1;
      return asc ? cmp : -cmp;
    }
    return 0;
  });
  const position = Math.max(0, args.position ?? 0);
  const limit = args.limit && args.limit > 0 ? args.limit : result.length;
  const slice = result.slice(position, position + limit);
  return {
    accountId: args.accountId,
    queryState: mailboxState(ctx.store, ctx.account.id),
    canCalculateChanges: false,
    position,
    total: result.length,
    ids: slice.map((m) => m.id),
  };
}

/** Count changes affect the folders themselves. Never bridge a gap in IMAP history. */
export function recordFolderUpdates(store: Store, accountId: number, indexes: Iterable<number>): number {
  const updated = Array.from(new Set(indexes), mailboxIdx => encodeMailboxId({ accountIdx: accountId, mailboxIdx }));
  if (!updated.length) return store.bumpState(accountId, "mailbox");
  return store.recordChanges(accountId, "mailbox", { updated });
}

export async function mailboxChanges(
  args: { accountId: string; sinceState: string },
  ctx: { account: AccountRow; store: Store },
): Promise<ChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const currentNumeric = ctx.store.getState(ctx.account.id, "mailbox");
  const currentRaw = mailboxState(ctx.store, ctx.account.id);
  let sinceNumeric: number;
  try {
    sinceNumeric = decodeCounterState(args.sinceState);
  } catch {
    return changesOrCannotCalculate(args.accountId, args.sinceState, currentRaw);
  }
  return changesFromLog({
    accountId: args.accountId,
    store: ctx.store,
    numericAccountId: ctx.account.id,
    kind: "mailbox",
    sinceStateRaw: args.sinceState,
    sinceStateNumeric: sinceNumeric,
    currentStateRaw: currentRaw,
    currentStateNumeric: currentNumeric,
  });
}

export async function mailboxQueryChanges(
  args: MailboxQueryArgs & { sinceQueryState: string },
  ctx: { account: AccountRow; client: ImapFlow; store: Store },
): Promise<QueryChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const currentNumeric = ctx.store.getState(ctx.account.id, "mailbox");
  const currentRaw = mailboxState(ctx.store, ctx.account.id);
  if (args.sinceQueryState === currentRaw) {
    return queryChangesOrCannotCalculate(args.accountId, args.sinceQueryState, currentRaw);
  }
  let sinceNumeric: number;
  try {
    sinceNumeric = decodeCounterState(args.sinceQueryState);
  } catch {
    throw new JmapError("cannotCalculateChanges", "unparseable sinceQueryState");
  }
  const entries = ctx.store.entriesSince(ctx.account.id, "mailbox", sinceNumeric, currentNumeric);
  if (!entries) throw new JmapError("cannotCalculateChanges", "out-of-window");
  if (entries.some((e) => e.action === "updated")) {
    throw new JmapError("cannotCalculateChanges", "mailboxes were updated since this state");
  }

  const fresh = await mailboxQuery(args, ctx);
  if (fresh.position !== 0 || fresh.ids.length !== fresh.total) {
    throw new JmapError("cannotCalculateChanges", "Only part of the query result is available");
  }
  const liveSet = new Set(fresh.ids);
  const removed: string[] = [];
  const added: { id: string; index: number }[] = [];
  const seenRemoved = new Set<string>();
  const seenAdded = new Set<string>();
  for (const e of entries) {
    if (e.action === "destroyed" && !seenRemoved.has(e.id) && !liveSet.has(e.id)) {
      seenRemoved.add(e.id);
      removed.push(e.id);
    } else if (e.action === "created" && liveSet.has(e.id) && !seenAdded.has(e.id)) {
      seenAdded.add(e.id);
      const index = fresh.ids.indexOf(e.id);
      added.push({ id: e.id, index });
    }
  }
  added.sort((a, b) => a.index - b.index);
  return {
    accountId: args.accountId,
    oldQueryState: args.sinceQueryState,
    newQueryState: currentRaw,
    total: fresh.total,
    removed,
    added,
  };
}


// --- Mailbox/set ----------------------------------------------------------

interface SetError {
  type: string;
  description?: string;
  properties?: string[];
}

export interface MailboxSetArgs {
  accountId: string;
  ifInState?: string | null;
  create?: Record<string, Record<string, unknown>> | null;
  update?: Record<string, Record<string, unknown>> | null;
  destroy?: string[] | null;
  onDestroyRemoveEmails?: boolean;
}

export interface MailboxSetResponse {
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, MailboxJson> | null;
  notCreated: Record<string, SetError> | null;
  updated: Record<string, null> | null;
  notUpdated: Record<string, SetError> | null;
  destroyed: string[] | null;
  notDestroyed: Record<string, SetError> | null;
}

// One call after the other per account, so none lists the folders while another changes them.
const inTurn = accountTurns();

export async function mailboxSet(
  args: MailboxSetArgs,
  ctx: { account: AccountRow; client: ImapFlow; store: Store },
): Promise<MailboxSetResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  return inTurn(ctx.account.id, () => setInTurn(args, ctx));
}

async function setInTurn(
  args: MailboxSetArgs,
  ctx: { account: AccountRow; client: ImapFlow; store: Store },
): Promise<MailboxSetResponse> {
  const oldState = mailboxState(ctx.store, ctx.account.id);
  if (args.ifInState != null && args.ifInState !== oldState) {
    throw new JmapError("stateMismatch", "ifInState does not match current Mailbox state");
  }

  // Refresh the local cache so we know the right delimiter and parent paths.
  // Bypass the in-memory list cache: even if the state counter looks fresh,
  // a Mailbox/set request implies the client expects a fresh tree.
  invalidateListCache(ctx.account.id);
  await listMailboxes(ctx.client, ctx.account, ctx.store, { force: true });

  const created: Record<string, MailboxJson> = {};
  const notCreated: Record<string, SetError> = {};
  const updated: Record<string, null> = {};
  const notUpdated: Record<string, SetError> = {};
  const destroyed: string[] = [];
  const notDestroyed: Record<string, SetError> = {};

  for (const [cid, payload] of Object.entries(args.create ?? {})) {
    try {
      created[cid] = await applyMailboxCreate(payload, ctx);
    } catch (e) {
      notCreated[cid] = toSetError(e);
    }
  }

  for (const [id, patch] of Object.entries(args.update ?? {})) {
    try {
      await applyMailboxUpdate(id, patch, ctx);
      updated[id] = null;
    } catch (e) {
      notUpdated[id] = toSetError(e);
    }
  }

  for (const id of args.destroy ?? []) {
    try {
      await applyMailboxDestroy(id, args.onDestroyRemoveEmails === true, ctx);
      destroyed.push(id);
    } catch (e) {
      notDestroyed[id] = toSetError(e);
    }
  }

  const mutated =
    Object.keys(created).length > 0 ||
    Object.keys(updated).length > 0 ||
    destroyed.length > 0;
  if (mutated) {
    ctx.store.recordChanges(ctx.account.id, "mailbox", {
      created: Object.values(created).map((m) => m.id),
      updated: Object.keys(updated),
      destroyed: [...destroyed],
    });
  }

  return {
    accountId: args.accountId,
    oldState,
    newState: mailboxState(ctx.store, ctx.account.id),
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
    updated: Object.keys(updated).length ? updated : null,
    notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
    destroyed: destroyed.length ? destroyed : null,
    notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
  };
}

interface MailboxRowLite {
  id: number;
  name: string;
  parent_id: number | null;
  delim: string;
  role: string | null;
  subscribed: number;
  noselect: number;
}

function lookupMailboxRow(store: Store, accountId: number, mailboxIdx: number): MailboxRowLite | null {
  const row = store
    .prep(`SELECT id, name, parent_id, delim, role, subscribed, noselect FROM mailbox WHERE id = ? AND account_id = ?`)
    .get(mailboxIdx, accountId) as MailboxRowLite | undefined;
  return row ?? null;
}

function joinPath(parent: string, leaf: string, delim: string): string {
  if (!parent) return leaf;
  return parent.endsWith(delim) ? parent + leaf : parent + delim + leaf;
}

/** A folder's name as a client gives it: one level of the hierarchy, so never holding its separator. */
function checkedLeaf(value: unknown, delim: string): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) {
    throw new JmapError("invalidProperties", "name is required", { properties: ["name"] });
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new JmapError("invalidProperties", "a folder name cannot contain control characters", {
      properties: ["name"],
    });
  }
  if (delim && name.includes(delim)) {
    throw new JmapError("invalidProperties", `a folder name can't contain "${delim}" on this mail server`, {
      properties: ["name"],
    });
  }
  return name;
}

/** Subscribes or unsubscribes a folder; false when the server didn't. */
async function subscribe(client: ImapFlow, path: string, want: boolean): Promise<boolean> {
  try {
    return (await (want ? client.mailboxSubscribe(path) : client.mailboxUnsubscribe(path))) === true;
  } catch {
    return false;
  }
}

/** The folder at `path` and the ones below it that are subscribed. */
function subscribedFrom(store: Store, accountId: number, path: string, delim: string): string[] {
  if (!delim) {
    const rows = store
      .prep(`SELECT name FROM mailbox WHERE account_id = ? AND subscribed = 1 AND name = ?`)
      .all(accountId, path) as { name: string }[];
    return rows.map((r) => r.name);
  }
  const below = path + delim;
  const rows = store
    .prep(`SELECT name FROM mailbox WHERE account_id = ? AND subscribed = 1 AND (name = ? OR substr(name, 1, length(?)) = ?)`)
    .all(accountId, path, below, below) as { name: string }[];
  return rows.map((r) => r.name);
}

/**
 * Brings the subscriptions of a renamed folder and the ones below it along:
 * most servers keep them under the old names, and programs that show only
 * subscribed folders then hide the new ones. `before` are the paths that were
 * subscribed. The folders are listed after the rename, so a name is only
 * subscribed when it is there, and unsubscribed when it is gone. That a server
 * refuses is no error: the folder has its new name.
 */
async function moveSubscriptions(
  ctx: { account: AccountRow; client: ImapFlow; store: Store },
  before: string[],
  from: string,
  to: string,
): Promise<void> {
  const known = new Map(
    (ctx.store.prep(`SELECT id, name, subscribed FROM mailbox WHERE account_id = ?`).all(ctx.account.id) as {
      id: number;
      name: string;
      subscribed: number;
    }[]).map((r) => [r.name, r]),
  );
  const mark = ctx.store.prep(`UPDATE mailbox SET subscribed = 1 WHERE id = ?`);
  for (const old of before) {
    if (!known.has(old)) await subscribe(ctx.client, old, false);
    const now = known.get(to + old.slice(from.length));
    if (!now) continue;
    // To a server that ignores case the old name can be the new one.
    if (now.subscribed === 1 && now.name.toLowerCase() !== old.toLowerCase()) continue;
    if (await subscribe(ctx.client, now.name, true)) mark.run(now.id);
  }
}

async function applyMailboxCreate(
  payload: Record<string, unknown>,
  ctx: { account: AccountRow; client: ImapFlow; store: Store },
): Promise<MailboxJson> {
  const parentId = payload.parentId as string | null | undefined;
  let delim = "/";
  let parentPath = "";
  if (parentId) {
    const parts = decodeMailboxIdSafe(parentId);
    const parent = lookupMailboxRow(ctx.store, ctx.account.id, parts.mailboxIdx);
    if (!parent) {
      throw new JmapError("invalidProperties", "unknown parentId", { properties: ["parentId"] });
    }
    if (parent.delim === "") {
      throw new JmapError("invalidProperties", "this mail server does not support nested folders", {
        properties: ["parentId"],
      });
    }
    delim = parent.delim ?? "/";
    parentPath = parent.name;
  } else {
    // Use any existing mailbox's delimiter as the personal-namespace separator.
    const any = ctx.store
      .prep(`SELECT delim FROM mailbox WHERE account_id = ? LIMIT 1`)
      .get(ctx.account.id) as { delim: string | null } | undefined;
    if (any && any.delim !== null) delim = any.delim;
  }
  let fullPath = joinPath(parentPath, checkedLeaf(payload.name, delim), delim);

  // RFC 8621 §2.5: reject duplicate (parent, name). The proxy's cache was
  // refreshed at the top of mailboxSet, so a hit here means the name really
  // does exist on the server (no race with an external client).
  const refuseExisting = (): void => {
    const existing = ctx.store
      .prep(`SELECT id FROM mailbox WHERE account_id = ? AND name = ?`)
      .get(ctx.account.id, fullPath) as { id: number } | undefined;
    if (!existing) return;
    throw new JmapError("alreadyExists", `mailbox "${fullPath}" already exists`, {
      existingId: encodeMailboxId({ accountIdx: ctx.account.id, mailboxIdx: existing.id }),
    });
  };
  refuseExisting();

  let made;
  try {
    made = await folderWrite(ctx.account.id, () => ctx.client.mailboxCreate(fullPath));
  } catch (e) {
    throw new JmapError("serverFail", `IMAP CREATE "${fullPath}" failed: ${(e as Error).message}`);
  }
  // On a server that keeps every folder under a prefix ("INBOX."), imapflow
  // puts it in front and answers with the path the folder has there.
  fullPath = made?.path ?? fullPath;
  if (made?.created === false) refuseExisting();
  // That a server refuses is no error: the folder exists either way.
  if (payload.isSubscribed !== false) await subscribe(ctx.client, fullPath, true);
  // Repopulate the cache so the new row gets an id we can return.
  invalidateListCache(ctx.account.id);
  const all = await listMailboxes(ctx.client, ctx.account, ctx.store, { force: true });
  const newRow = ctx.store
    .prep(`SELECT id FROM mailbox WHERE account_id = ? AND name = ?`)
    .get(ctx.account.id, fullPath) as { id: number } | undefined;
  if (!newRow) {
    throw new JmapError("serverFail", "mailbox created but not visible in LIST");
  }
  // sortOrder is opaque to IMAP, so we persist it on our side as a per-mailbox
  // override; absent override, projection falls back to 0.
  const sortOrderRaw = (payload as Record<string, unknown>).sortOrder;
  if (typeof sortOrderRaw === "number" && Number.isFinite(sortOrderRaw)) {
    ctx.store.putMailboxSortOrder(ctx.account.id, newRow.id, Math.trunc(sortOrderRaw));
  }
  const encoded = encodeMailboxId({ accountIdx: ctx.account.id, mailboxIdx: newRow.id });
  const projected = all.find((m) => m.id === encoded);
  if (!projected) {
    throw new JmapError("serverFail", "mailbox created but not visible in LIST");
  }
  if (typeof sortOrderRaw === "number" && Number.isFinite(sortOrderRaw)) {
    projected.sortOrder = Math.trunc(sortOrderRaw);
  }
  return projected;
}

async function applyMailboxUpdate(
  id: string,
  patch: Record<string, unknown>,
  ctx: { account: AccountRow; client: ImapFlow; store: Store },
): Promise<void> {
  let parts;
  try {
    parts = decodeMailboxId(id);
  } catch {
    throw notFound();
  }
  const row = lookupMailboxRow(ctx.store, ctx.account.id, parts.mailboxIdx);
  if (!row) throw notFound();

  // Where a name or parentId change takes the folder.
  const delim = row.delim ?? "/";
  const renameName = patch.name == null ? undefined : checkedLeaf(patch.name, delim);
  // The parent it is shown under is no move, also where that isn't its place on the server (listMailboxes).
  const shownParent = row.parent_id ? encodeMailboxId({ accountIdx: ctx.account.id, mailboxIdx: row.parent_id }) : null;
  const renameParent = "parentId" in patch && (patch.parentId ?? null) !== shownParent ? (patch.parentId as string | null | undefined) : undefined;
  let nextPath = row.name;
  if (renameName !== undefined || renameParent !== undefined) {
    const nextLeaf = renameName ?? leafName(row.name, delim);
    let nextParentPath = "";
    if (renameParent !== undefined) {
      if (renameParent) {
        const parentParts = decodeMailboxIdSafe(renameParent);
        const parent = lookupMailboxRow(ctx.store, ctx.account.id, parentParts.mailboxIdx);
        if (!parent) {
          throw new JmapError("invalidProperties", "unknown parentId", { properties: ["parentId"] });
        }
        if (parent.delim === "") {
          throw new JmapError("invalidProperties", "this mail server does not support nested folders", {
            properties: ["parentId"],
          });
        }
        if (parent.id === row.id || (delim && parent.name.startsWith(row.name + delim))) {
          throw new JmapError("invalidProperties", "a folder cannot be moved into itself or one of its subfolders", {
            properties: ["parentId"],
          });
        }
        nextParentPath = parent.name;
      }
    } else {
      // keep current parent
      const cut = delim ? row.name.lastIndexOf(delim) : -1;
      nextParentPath = cut >= 0 ? row.name.slice(0, cut) : "";
    }
    nextPath = joinPath(nextParentPath, nextLeaf, delim);
  }
  // As myRights.mayRename says.
  if (nextPath !== row.name && row.role !== null) {
    throw new JmapError("forbidden", `the ${row.role} folder can't be renamed or moved`);
  }
  if (nextPath !== row.name) {
    const existing = ctx.store
      .prep(`SELECT id FROM mailbox WHERE account_id = ? AND name = ? AND id <> ?`)
      .get(ctx.account.id, nextPath, row.id) as { id: number } | undefined;
    if (existing) {
      throw new JmapError("alreadyExists", `mailbox "${nextPath}" already exists`, {
        existingId: encodeMailboxId({ accountIdx: ctx.account.id, mailboxIdx: existing.id }),
      });
    }
  }

  // Subscription change (cheap, do it first so a later RENAME can fail without
  // rolling this back — the alternative would be to track and revert).
  if ("isSubscribed" in patch) {
    const want = patch.isSubscribed === true;
    // Refused, but as it was already: nothing is missing, and a rename in the same call goes on.
    if (!(await subscribe(ctx.client, row.name, want)) && (row.subscribed === 1) !== want) {
      throw new JmapError("serverFail", `the mail server refused to ${want ? "subscribe" : "unsubscribe"} the folder`);
    }
    // A rename in the same call takes it along as it is now.
    ctx.store.prep(`UPDATE mailbox SET subscribed = ? WHERE id = ?`).run(want ? 1 : 0, row.id);
  }

  if (nextPath !== row.name) {
    // Update the cached path/parent in place. listMailboxes' upsert keeps
    // (name, parent_id) on conflict, so without this the next Mailbox/get
    // for our id would still see the old path.
    let nextParentId: number | null = null;
    if (renameParent) {
      const parentParts = decodeMailboxIdSafe(renameParent);
      nextParentId = parentParts.mailboxIdx;
    } else if (renameParent === undefined) {
      nextParentId = row.parent_id;
    }
    const subscribed = subscribedFrom(ctx.store, ctx.account.id, row.name, delim);
    await folderWrite(ctx.account.id, async () => {
      try {
        const renamed = await ctx.client.mailboxRename(row.name, nextPath);
        // With the server's prefix, as in applyMailboxCreate.
        nextPath = renamed?.newPath ?? nextPath;
      } catch (e) {
        throw new JmapError("serverFail", `IMAP RENAME "${row.name}" -> "${nextPath}" failed: ${(e as Error).message}`);
      }
      ctx.store.updateMailboxPath(ctx.account.id, row.id, nextPath, nextParentId);
    });
    invalidateListCache(ctx.account.id);
    await listMailboxes(ctx.client, ctx.account, ctx.store, { force: true });
    await moveSubscriptions(ctx, subscribed, row.name, nextPath);
  }

  if ("sortOrder" in patch) {
    const v = patch.sortOrder;
    if (typeof v === "number" && Number.isFinite(v)) {
      ctx.store.putMailboxSortOrder(ctx.account.id, row.id, Math.trunc(v));
      invalidateListCache(ctx.account.id);
    }
  }
  // `role` is derived from IMAP \\Special-Use; we silently ignore client-set
  // role so they can patch other properties without us bouncing the request.
}

async function applyMailboxDestroy(
  id: string,
  removeEmails: boolean,
  ctx: { account: AccountRow; client: ImapFlow; store: Store },
): Promise<void> {
  // RFC 8621 §2.5: a destroy targeting a non-existent mailbox returns the
  // standard `notFound` SetError, regardless of whether the id is structurally
  // bogus or simply unknown.
  let parts;
  try {
    parts = decodeMailboxId(id);
  } catch {
    throw notFound();
  }
  const row = lookupMailboxRow(ctx.store, ctx.account.id, parts.mailboxIdx);
  if (!row) throw notFound();
  // As myRights.mayDelete says.
  if (row.role !== null) throw new JmapError("forbidden", `the ${row.role} folder can't be deleted`);
  // §2.5: refuse if the mailbox has child mailboxes — `onDestroyRemoveEmails`
  // covers messages, not the descendant tree. By path, as a system folder can
  // show elsewhere than below its parent.
  const delim = row.delim ?? "/";
  if (delim) {
    const below = row.name + delim;
    const child = ctx.store
      .prep(`SELECT id FROM mailbox WHERE account_id = ? AND substr(name, 1, length(?)) = ? LIMIT 1`)
      .get(ctx.account.id, below, below) as { id: number } | undefined;
    if (child) {
      throw new JmapError("mailboxHasChild", "mailbox has descendant mailboxes");
    }
  }
  // Counted now, not taken from the list, which may not know. A folder that
  // only holds others has no mail and can't be asked.
  let messages: number | undefined;
  if (row.noselect !== 1) {
    try {
      const st = await ctx.client.status(row.name, { messages: true });
      if (st) messages = st.messages;
    } catch {
      // Unknown, as when STATUS answers no.
    }
    if (!removeEmails && messages === undefined) {
      throw new JmapError("serverFail", "the mail server didn't say whether the folder is empty, so it was not deleted; try again");
    }
    if (!removeEmails && (messages ?? 0) > 0) throw new JmapError("mailboxHasEmail", "mailbox is not empty");
  }
  await folderWrite(ctx.account.id, async () => {
    try {
      await ctx.client.mailboxDelete(row.name);
    } catch (e) {
      throw new JmapError("serverFail", `IMAP DELETE "${row.name}" failed: ${(e as Error).message}`);
    }
    if (removeEmails && row.noselect !== 1 && messages !== 0) ctx.store.bumpState(ctx.account.id, "email");
    if (row.subscribed === 1) await subscribe(ctx.client, row.name, false);
    // Its parent can be deleted by the same call.
    ctx.store.prep(`DELETE FROM mailbox WHERE id = ? AND account_id = ?`).run(row.id, ctx.account.id);
  });
}

function decodeMailboxIdSafe(id: string): ReturnType<typeof decodeMailboxId> {
  try {
    return decodeMailboxId(id);
  } catch {
    throw new JmapError("invalidProperties", `bad mailboxId: ${id}`, { properties: ["id"] });
  }
}

function toSetError(e: unknown): SetError {
  if (e instanceof JmapError) return e.toMethodError() as SetError;
  return { type: "serverFail", description: (e as Error).message };
}
