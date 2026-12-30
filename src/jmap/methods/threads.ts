// Thread/get and Thread/changes.
//
// Threading metadata (Message-ID / In-Reply-To / References → threadId) is
// immutable per (mailbox, uidvalidity, uid), so it lives in the email_cache
// table and is maintained incrementally: each build LISTs the folders with
// their STATUS, SELECTs only those whose (uidvalidity, uidNext, messages) moved
// since the last scan, and only FETCHes headers for UIDs that arrived since.
// The steady state — nothing changed — costs one LIST and zero SELECTs; the
// full-account header scan happens exactly once per account lifetime.

import type { ImapFlow } from "imapflow";
import type { AccountRow, Store, EmailCacheUpsert } from "../../state/store.js";
import type { ImapPool } from "../../imap/pool.js";
import { decodeEmailId, decodeMailboxId, encodeEmailId } from "../../mapping/ids.js";
import { decodeEmailState, encodeEmailState } from "../../state/states.js";
import { accountNotFound, cannotCalculateChanges } from "../errors.js";
import { withMailbox } from "../../imap/client.js";
import { FolderReader } from "../../imap/readFolder.js";
import { fetchByUid } from "../../imap/uids.js";
import { listMailboxes, liveMailboxStatus, mailboxesListedAt, type LiveMailboxStatus } from "./mailbox.js";
import { parseHeaderBlock, computeThreadIdFromHeaders } from "../../imap/headers.js";
import { THREAD_HEADER_FIELDS, dateMs } from "../../imap/fetcher.js";
import { log } from "../../util/log.js";
import { collapseGmailCopies, type GmailCopy } from "../gmailCopies.js";
import { type ChangesResponse } from "./_shared.js";
import { reportedEmailStateString, type EmailStateView } from "../emailState.js";

export interface ThreadGetArgs {
  accountId: string;
  ids: string[] | null;
}

export interface ThreadJson {
  id: string;
  emailIds: string[];
}

export interface ThreadIndex {
  // threadId -> emailIds in that thread, ordered by receivedAt ascending.
  members: Map<string, string[]>;
  // emailId -> threadId for reverse lookup.
  byEmail: Map<string, string>;
  // emailId -> set of raw IMAP flags (e.g. "\\Seen", "\\Flagged"). Only
  // populated when the caller asked for flags (they're mutable, so they cost
  // a FETCH per folder) — see buildThreadIndex opts.withFlags.
  flagsByEmail: Map<string, Set<string>>;
}

export interface ThreadCtx {
  account: AccountRow;
  client: ImapFlow;
  store: Store;
  // When present, the scan runs on the account's bulk connection so a
  // first-time full scan doesn't block interactive JMAP calls.
  pool?: ImapPool;
  emailState?: EmailStateView;
}

interface CachedIndex {
  expiresAt: number;
  builtAt: number;
  emailState: number;
  hasFlags: boolean;
  index: ThreadIndex;
}

const indexCache = new Map<number, CachedIndex>();
const INDEX_TTL_MS = 5_000;
/** How many folders in a row may fail before a build does. */
const MAX_UNREAD_FOLDERS = 3;
// A build that follows another caller's LIST this closely takes its answer.
const LIST_REUSE_MS = 2_000;
const inflight = new Map<number, Promise<ThreadIndex>>();

// A folder this large makes `SEARCH ALL` return hundreds of thousands of UIDs.
// The thread index can catch up from new UIDs; it must not list every UID to
// notice a small count drift.
export const LARGE_MAILBOX_MESSAGES = 20_000;

/** Whether a count mismatch should be repaired with `SEARCH ALL`. An empty folder still reconciles, without a search. */
export function shouldReconcileUidsBySearch(exists: number, cachedCount: number): boolean {
  if (cachedCount === exists) return false;
  if (exists > LARGE_MAILBOX_MESSAGES) return false;
  return true;
}

export interface IncrementalScanPlan {
  ranges: Array<{ start: number; end: number | null }>;
  uidnext: number;
}

/**
 * How to catch a folder up. A large folder that already has a scan, and is
 * more than 2,000 UIDs behind, fetches the newest 500 and the next 500 of the
 * backlog. The saved uidnext moves only through the backlog, so a later scan
 * continues into the hole. Expunged UIDs can still linger, because `SEARCH ALL`
 * stays skipped on these folders.
 */
export function incrementalScan(
  exists: number,
  startUid: number,
  uidNext: number,
  hasPriorScan: boolean,
): IncrementalScanPlan {
  const capped = hasPriorScan && exists > LARGE_MAILBOX_MESSAGES && uidNext - startUid > 2_000;
  if (!capped) return { ranges: [{ start: startUid, end: null }], uidnext: uidNext };
  const tail = Math.max(startUid, uidNext - 500);
  const uidnext = Math.min(uidNext, startUid + 500);
  const ranges: IncrementalScanPlan["ranges"] = [{ start: startUid, end: uidnext - 1 }];
  if (tail > uidnext - 1) ranges.push({ start: tail, end: null });
  return { ranges, uidnext };
}

// Nothing arrived and nothing was expunged since the folder was last scanned.
export function sameAsLastScan(
  live: LiveMailboxStatus,
  scan: { uidvalidity: number; uidnext: number; messages: number },
): boolean {
  return live.uidValidity === scan.uidvalidity && live.uidNext === scan.uidnext && live.messages === scan.messages;
}

// Bring the email_cache rows for one folder up to date with the live mailbox.
// Assumes the mailbox is already SELECTed on `client`.
async function syncMailboxScan(
  client: ImapFlow,
  account: AccountRow,
  mailboxId: number,
  store: Store,
  opts: { knownUidNext?: number; alreadyOpen?: boolean } = {},
): Promise<void> {
  const mb = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
  if (!mb) return;
  const uidvalidity = Number((mb as { uidValidity?: number | bigint }).uidValidity ?? 0);
  const uidNext = Math.max(
    Number((mb as { uidNext?: number | bigint }).uidNext ?? 0),
    opts.knownUidNext ?? 0,
  );
  const exists = Number((mb as { exists?: number }).exists ?? 0);

  const scan = store.getMailboxScan(account.id, mailboxId);
  // Email/get may have cached messages before the first scan of this folder.
  if (!scan && uidvalidity) {
    store
      .prep(`DELETE FROM email_cache WHERE account_id = ? AND mailbox_id = ? AND uidvalidity <> ?`)
      .run(account.id, mailboxId, uidvalidity);
  }
  const preCachedUids = store.getEmailCacheUids(account.id, mailboxId);
  if (
    scan &&
    scan.uidvalidity === uidvalidity &&
    scan.uidnext === uidNext &&
    scan.messages === exists &&
    !shouldReconcileUidsBySearch(exists, preCachedUids.length)
  ) {
    return; // nothing arrived, nothing expunged
  }

  let startUid = 1;
  if (scan && scan.uidvalidity === uidvalidity) {
    startUid = Math.max(1, scan.uidnext);
  } else if (scan) {
    // uidvalidity rolled: every cached row for this folder is garbage.
    store.purgeEmailCacheMailbox(account.id, mailboxId);
  }

  const hasPriorScan = scan != null && scan.uidvalidity === uidvalidity;
  const plan = incrementalScan(exists, startUid, uidNext, hasPriorScan);
  let maxLiveUid = 0;
  if (exists > 0) {
    for (const range of plan.ranges) {
      if (range.end != null && range.end < range.start) continue;
      if (range.end == null && uidNext <= range.start && !opts.alreadyOpen) continue;
      const spec = range.end == null ? `${range.start}:*` : `${range.start}:${range.end}`;
      const upserts: EmailCacheUpsert[] = [];
      for await (const msg of client.fetch(
        spec,
        { uid: true, envelope: true, internalDate: true, headers: THREAD_HEADER_FIELDS },
        { uid: true },
      )) {
        // `${x}:*` returns the highest-UID message even when x exceeds it. A
        // FLAGS-only FETCH pushed mid-command has no envelope: not ours.
        if (
          msg.uid == null ||
          msg.uid < range.start ||
          (range.end != null && msg.uid > range.end) ||
          // An envelope can be missing where the headers are there (fetchPlainly).
          !(msg.envelope || msg.headers)
        ) {
          continue;
        }
        if (msg.uid > maxLiveUid) maxLiveUid = msg.uid;
        const hb =
          typeof msg.headers === "string" || Buffer.isBuffer(msg.headers) ? msg.headers : "";
        const headers = parseHeaderBlock(hb);
        const env = msg.envelope as { messageId?: string } | undefined;
        const tid =
          computeThreadIdFromHeaders(headers, env?.messageId ?? null) ??
          encodeEmailId({ accountIdx: account.id, mailboxIdx: mailboxId, uidvalidity, uid: msg.uid });
        upserts.push({
          accountId: account.id,
          mailboxId,
          uidvalidity,
          uid: msg.uid,
          threadId: tid,
          internaldate: dateMs(msg.internalDate) ?? 0,
          headersRaw: Buffer.isBuffer(hb) ? hb : Buffer.from(hb),
          headersFull: false,
        });
      }
      store.upsertEmailCacheRows(upserts);
    }
  }

  // Reconcile expunges (and self-heal any cache gaps): only when the row
  // count disagrees with EXISTS, ask the server for the live UID set.
  const cachedUids = store.getEmailCacheUids(account.id, mailboxId);
  let messages = exists;
  if (cachedUids.length !== exists && !shouldReconcileUidsBySearch(exists, cachedUids.length)) {
    log.info(
      { mailboxId, exists, cached: cachedUids.length },
      "thread scan: skip full UID search on large mailbox",
    );
  } else if (cachedUids.length !== exists) {
    const searchResult = exists > 0 ? await client.search({ all: true }, { uid: true }) : [];
    // Refused by the server (false), the search says nothing about the rows:
    // they stay, and the count they have makes the next build look again.
    const answered = Array.isArray(searchResult);
    if (!answered) messages = cachedUids.length;
    const live = new Set(answered ? (searchResult as number[]) : cachedUids);
    if (answered) {
      for (const uid of live) if (uid > maxLiveUid) maxLiveUid = uid;
    }
    const stale = answered ? store.getEmailCacheUids(account.id, mailboxId, true).filter((uid) => !live.has(uid)) : [];
    store.deleteEmailCacheUids(account.id, mailboxId, stale);
    const cachedSet = new Set(cachedUids);
    const gaps = [...live].filter((uid) => !cachedSet.has(uid));
    if (gaps.length > 0) {
      const upserts: EmailCacheUpsert[] = [];
      for await (const msg of fetchByUid(
        client,
        gaps,
        { uid: true, envelope: true, internalDate: true, headers: THREAD_HEADER_FIELDS },
      )) {
        if (msg.uid == null || !(msg.envelope || msg.headers)) continue;
        const hb =
          typeof msg.headers === "string" || Buffer.isBuffer(msg.headers) ? msg.headers : "";
        const headers = parseHeaderBlock(hb);
        const env = msg.envelope as { messageId?: string } | undefined;
        const tid =
          computeThreadIdFromHeaders(headers, env?.messageId ?? null) ??
          encodeEmailId({ accountIdx: account.id, mailboxIdx: mailboxId, uidvalidity, uid: msg.uid });
        upserts.push({
          accountId: account.id,
          mailboxId,
          uidvalidity,
          uid: msg.uid,
          threadId: tid,
          internaldate: dateMs(msg.internalDate) ?? 0,
          headersRaw: Buffer.isBuffer(hb) ? hb : Buffer.from(hb),
          headersFull: false,
        });
      }
      store.upsertEmailCacheRows(upserts);
    }
  }

  store.putMailboxScan({
    account_id: account.id,
    mailbox_id: mailboxId,
    uidvalidity,
    uidnext: plan.uidnext < uidNext ? plan.uidnext : Math.max(plan.uidnext, maxLiveUid > 0 ? maxLiveUid + 1 : 0),
    messages,
    scanned_at: Date.now(),
  });
}

// The index rows as copies; on a Gmail account the All Mail and Important
// copies of a message fold into the one in its own folder.
function threadCopies(
  ctx: ThreadCtx,
  rows: { thread_id: string; internaldate: number; mailbox_id: number; uidvalidity: number; uid: number }[],
): { members: GmailCopy[]; aliases: GmailCopy[] } {
  const mailboxMeta = new Map(
    (
      ctx.store.prep(`SELECT id, role, total FROM mailbox WHERE account_id = ?`).all(ctx.account.id) as {
        id: number;
        role: string | null;
        total: number;
      }[]
    ).map((row) => [row.id, row] as const),
  );
  const copies: GmailCopy[] = rows.map((row) => {
    const meta = mailboxMeta.get(row.mailbox_id);
    return {
      threadId: row.thread_id,
      internaldate: row.internaldate,
      mailboxId: row.mailbox_id,
      uidvalidity: row.uidvalidity,
      uid: row.uid,
      role: meta?.role ?? null,
      total: meta?.total ?? 0,
    };
  });
  return ctx.account.kind === "gmail" ? collapseGmailCopies(copies) : { members: copies, aliases: [] };
}

function copyEmailId(ctx: ThreadCtx, row: GmailCopy): string {
  return encodeEmailId({
    accountIdx: ctx.account.id,
    mailboxIdx: row.mailboxId,
    uidvalidity: row.uidvalidity,
    uid: row.uid,
  });
}

/**
 * `sinceList` is for a caller that found a folder changed in the list
 * listMailboxes keeps: an index from before that list doesn't do, and the
 * list, just read, is not read again.
 */
export async function buildThreadIndex(
  ctx: ThreadCtx,
  opts: { withFlags?: boolean; sinceList?: boolean } = {},
): Promise<ThreadIndex> {
  const wantFlags = opts.withFlags === true;
  const cached = indexCache.get(ctx.account.id);
  const now = Date.now();
  const curState = ctx.store.getState(ctx.account.id, "email");
  if (
    cached &&
    cached.expiresAt > now &&
    cached.emailState === curState &&
    (!opts.sinceList || cached.builtAt >= mailboxesListedAt(ctx.account.id)) &&
    (!wantFlags || cached.hasFlags)
  ) {
    return cached.index;
  }

  // One build per account at a time: a request that arrives mid-build waits
  // for it rather than walking the same folders again on another connection.
  const running = inflight.get(ctx.account.id);
  if (running) {
    await running.catch(() => {});
    return buildThreadIndex(ctx, opts);
  }
  const build = rebuildThreadIndex(ctx, wantFlags, opts.sinceList === true, curState, now);
  inflight.set(ctx.account.id, build);
  try {
    return await build;
  } finally {
    inflight.delete(ctx.account.id);
  }
}

async function rebuildThreadIndex(
  ctx: ThreadCtx,
  wantFlags: boolean,
  sinceList: boolean,
  curState: number,
  now: number,
): Promise<ThreadIndex> {
  // Long scans ride the bulk connection so they don't queue behind (or hold
  // up) interactive method calls sharing the request-path connection. The
  // lease is held for the whole scan and returned however this exits.
  const reader = new FolderReader(ctx, ctx.pool ? null : ctx.client);
  let unread = 0;
  try {

    // A fresh LIST reports every folder's UIDVALIDITY, UIDNEXT and count in one
    // round trip (LIST-STATUS); only folders where those moved get SELECTed.
    // Before, each build SELECTed every non-empty folder, and on Gmail, where
    // every label is a folder, that alone took tens of seconds.
    const reuse = sinceList && Date.now() - mailboxesListedAt(ctx.account.id) < LIST_REUSE_MS;
    const all = await listMailboxes(await reader.client(), ctx.account, ctx.store, reuse ? { matchEmailState: true } : { force: true });
    const builtAt = Date.now();
    const rows = ctx.store
      .prep(`SELECT id, name, uidvalidity FROM mailbox WHERE account_id = ?`)
      .all(ctx.account.id) as { id: number; name: string; uidvalidity: number }[];
    const rowById = new Map(rows.map((r) => [r.id, r] as const));

    const flagsByEmail = new Map<string, Set<string>>();
    for (const m of all) {
      const mailboxIdx = decodeMailboxId(m.id).mailboxIdx;
      const row = rowById.get(mailboxIdx);
      if (!row) continue;
      const scan = ctx.store.getMailboxScan(ctx.account.id, mailboxIdx);
      if (!m.myRights.mayReadItems) continue;
      const live = liveMailboxStatus(ctx.account.id, row.name);
      if (m.totalEmails === 0 && live?.messages === 0) {
        ctx.store.purgeEmailCacheMailbox(ctx.account.id, mailboxIdx);
        continue;
      }
      // Flags are mutable and not in the scan, so a flags build still reads them.
      if (!wantFlags && live && scan && sameAsLastScan(live, scan)) {
        // The server has just told its status, so it's there.
        unread = 0;
        continue;
      }
      const scanFolder = async (client: ImapFlow): Promise<true> => {
        await syncMailboxScan(client, ctx.account, mailboxIdx, ctx.store, {
          knownUidNext: live?.uidNext,
        });
        if (wantFlags) {
          const mb = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
          const uidvalidity = Number(
            (mb as { uidValidity?: number | bigint } | null)?.uidValidity ?? row.uidvalidity,
          );
          const exists = Number((mb as { exists?: number } | null)?.exists ?? 0);
          if (exists > 0) {
            for await (const msg of client.fetch("1:*", { uid: true, flags: true }, { uid: true })) {
              if (msg.uid == null) continue;
              const eid = encodeEmailId({
                accountIdx: ctx.account.id,
                mailboxIdx,
                uidvalidity,
                uid: msg.uid,
              });
              flagsByEmail.set(eid, msg.flags ? new Set(msg.flags) : new Set());
            }
          }
        }
        return true;
      };
      try {
        // Not done for a folder the server won't open, which is left out.
        if (await reader.read(row.name, scanFolder)) unread = 0;
      } catch (e) {
        // A filter by the flags of a conversation would take the missing ones
        // for unset. The index does without this folder's new mail: it has
        // what was read before, and as the scan isn't noted as done, the next
        // build reads the folder again. Several folders in a row are the
        // server's trouble, not theirs.
        if (wantFlags || ++unread >= MAX_UNREAD_FOLDERS) throw e;
        log.warn({ mailbox: row.name }, "thread scan: a folder couldn't be read; its new mail is missing");
      }
    }

    const index: ThreadIndex = {
      members: new Map(),
      byEmail: new Map(),
      flagsByEmail,
    };
    // Rows come back ordered by internaldate ascending (RFC 8621 §3 order).
    const collapsed = threadCopies(ctx, ctx.store.getThreadIndexRows(ctx.account.id));
    const publish = (row: GmailCopy, asMember: boolean) => {
      const eid = copyEmailId(ctx, row);
      index.byEmail.set(eid, row.threadId);
      if (!asMember) return;
      let arr = index.members.get(row.threadId);
      if (!arr) {
        arr = [];
        index.members.set(row.threadId, arr);
      }
      arr.push(eid);
    };
    for (const row of collapsed.members) publish(row, true);
    for (const row of collapsed.aliases) publish(row, false);

    indexCache.set(ctx.account.id, {
      expiresAt: now + INDEX_TTL_MS,
      builtAt,
      emailState: curState,
      hasFlags: wantFlags,
      index,
    });
    return index;
  } finally {
    reader.release();
  }
}

function accountHasBeenScanned(ctx: ThreadCtx): boolean {
  const missing = ctx.store
    .prep(
      `SELECT COUNT(*) AS n FROM mailbox m
       LEFT JOIN mailbox_scan s ON s.account_id = m.account_id AND s.mailbox_id = m.id
       WHERE m.account_id = ? AND m.total > 0 AND s.mailbox_id IS NULL`,
    )
    .get(ctx.account.id) as { n: number };
  const scans = ctx.store
    .prep(`SELECT COUNT(*) AS n FROM mailbox_scan WHERE account_id = ?`)
    .get(ctx.account.id) as { n: number };
  return scans.n > 0 && missing.n === 0;
}

/**
 * Whether every folder still is as its last scan left it, by a LIST that is
 * at most 30 seconds old and not older than the Email state. IDLE watches
 * only INBOX, so mail filed elsewhere shows in the LIST alone.
 */
async function foldersAsScanned(ctx: ThreadCtx): Promise<boolean> {
  await listMailboxes(ctx.client, ctx.account, ctx.store, { matchEmailState: true });
  const rows = ctx.store
    .prep(`SELECT id, name, total, noselect FROM mailbox WHERE account_id = ?`)
    .all(ctx.account.id) as { id: number; name: string; total: number; noselect: number }[];
  return rows.every((row) => {
    if (row.noselect === 1) return true;
    const scan = ctx.store.getMailboxScan(ctx.account.id, row.id);
    const live = liveMailboxStatus(ctx.account.id, row.name);
    if (live?.messages === 0 && row.total === 0) {
      return !ctx.store
        .prep(`SELECT 1 FROM email_cache WHERE account_id = ? AND mailbox_id = ? LIMIT 1`)
        .get(ctx.account.id, row.id);
    }
    return live !== undefined && scan !== undefined && sameAsLastScan(live, scan);
  });
}

function cachedThreadMembers(ctx: ThreadCtx, threadId: string): string[] | null {
  const rows = ctx.store
    .prep(
      `SELECT mailbox_id, uidvalidity, uid, thread_id, internaldate
       FROM email_cache JOIN mailbox_scan USING (account_id, mailbox_id, uidvalidity)
       WHERE account_id = ? AND thread_id = ?
       ORDER BY internaldate ASC, uid ASC`,
    )
    .all(ctx.account.id, threadId) as {
    mailbox_id: number;
    uidvalidity: number;
    uid: number;
    thread_id: string;
    internaldate: number;
  }[];
  if (rows.length === 0) return null;
  return threadCopies(ctx, rows).members.map((row) => copyEmailId(ctx, row));
}

export async function threadGet(
  args: ThreadGetArgs,
  ctx: ThreadCtx,
): Promise<{ accountId: string; state: string; list: ThreadJson[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const list: ThreadJson[] = [];
  const notFound: string[] = [];
  const ids = args.ids ?? [];
  // Rows written by Email/get are not a full account scan. Use them only
  // after every non-empty folder has a scan row, and while no folder has
  // changed since: a reply may have landed in one nobody has opened.
  const known = accountHasBeenScanned(ctx);
  const scanned = known && ids.length > 0 && (await foldersAsScanned(ctx));
  const unresolved: string[] = [];
  for (const id of ids) {
    const cached = scanned ? cachedThreadMembers(ctx, id) : null;
    if (cached) {
      list.push({ id, emailIds: cached });
      continue;
    }
    unresolved.push(id);
  }
  if (unresolved.length === 0) {
    return {
      accountId: args.accountId,
      state: reportedEmailStateString(ctx),
      list,
      notFound,
    };
  }
  const idx = await buildThreadIndex(ctx, { sinceList: known });
  for (const id of unresolved) {
    const members = idx.members.get(id);
    if (members && members.length > 0) {
      list.push({ id, emailIds: members });
      continue;
    }
    // Backwards-compat: an emailId-shaped id from the old "thread of one"
    // fallback still resolves to a degenerate thread containing that email.
    try {
      const parts = decodeEmailId(id);
      if (parts.accountIdx === ctx.account.id) {
        list.push({ id, emailIds: [id] });
        continue;
      }
    } catch { /* not a valid email id */ }
    notFound.push(id);
  }
  return {
    accountId: args.accountId,
    state: reportedEmailStateString(ctx),
    list,
    notFound,
  };
}

// Surface for Email/query collapseThreads.
export function getCachedThreadIndex(accountId: number): ThreadIndex | null {
  const c = indexCache.get(accountId);
  return c ? c.index : null;
}

const MAX_INLINE_THREAD_COUNT_MESSAGES = 500;

/**
 * Distinct conversation counts for one selectable folder. Reuses email_cache
 * when the folder's scan is current, syncs small/incremental folders cheaply,
 * and only runs UID SEARCH UNSEEN when unreadThreads cannot be deduced from
 * (total, unread, totalThreads). Falls back to (total, unread) when the folder
 * is a large unscanned mailbox or the client cannot open it.
 */
export async function folderThreadCounts(
  ctx: { account: AccountRow; client: ImapFlow; store: Store },
  mailboxId: number,
  name: string,
  total: number,
  unread: number,
): Promise<{ totalThreads: number; unreadThreads: number }> {
  if (total <= 0) return { totalThreads: 0, unreadThreads: 0 };
  if (total === 1) return { totalThreads: 1, unreadThreads: Math.min(1, Math.max(0, unread)) };
  const live = liveMailboxStatus(ctx.account.id, name);
  let scan = ctx.store.getMailboxScan(ctx.account.id, mailboxId);
  const canOpen =
    typeof ctx.client.getMailboxLock === "function" && typeof ctx.client.fetch === "function";

  const readDistinct = (uidvalidity: number): { totalThreads: number; cachedRows: number } => {
    const row = ctx.store
      .prep(
        `SELECT COUNT(DISTINCT thread_id) AS threads, COUNT(*) AS rows FROM email_cache
         WHERE account_id = ? AND mailbox_id = ? AND uidvalidity = ? AND thread_id IS NOT NULL`,
      )
      .get(ctx.account.id, mailboxId, uidvalidity) as { threads: number; rows: number };
    return { totalThreads: row.threads, cachedRows: row.rows };
  };

  const preCached = scan ? readDistinct(scan.uidvalidity).cachedRows : 0;
  const current =
    live !== undefined &&
    scan !== undefined &&
    sameAsLastScan(live, scan) &&
    scan.messages === total &&
    !shouldReconcileUidsBySearch(total, preCached);
  const syncBudgetOk =
    scan && live && scan.uidvalidity === live.uidValidity
      ? Math.max(0, live.uidNext - scan.uidnext) <= MAX_INLINE_THREAD_COUNT_MESSAGES
      : total <= MAX_INLINE_THREAD_COUNT_MESSAGES;

  const countUnreadFromUids = (uidvalidity: number, uids: number[], totalThreads: number): number => {
    if (uids.length === 0) return 0;
    const rows = ctx.store.getEmailCacheRows(ctx.account.id, mailboxId, uidvalidity, uids);
    const seen = new Set<string>();
    let unknown = 0;
    for (const uid of uids) {
      const tid = rows.get(uid)?.thread_id;
      if (tid) seen.add(tid);
      else unknown++;
    }
    return Math.min(totalThreads, seen.size + unknown);
  };

  const deduceUnread = (totalThreads: number): number | null => {
    if (unread <= 0) return 0;
    if (unread === 1) return 1;
    if (unread >= total) return totalThreads;
    if (totalThreads <= 1) return 1;
    if (totalThreads >= total) return unread;
    return null;
  };

  let unseenUids: number[] | null = null;
  if (!current && canOpen && syncBudgetOk) {
    try {
      const wasOpen =
        ctx.client.mailbox &&
        typeof ctx.client.mailbox === "object" &&
        ctx.client.mailbox.path === name;
      await withMailbox(ctx.client, name, async () => {
        if (wasOpen && typeof ctx.client.noop === "function") await ctx.client.noop();
        await syncMailboxScan(ctx.client, ctx.account, mailboxId, ctx.store, {
          knownUidNext: live?.uidNext,
          alreadyOpen: Boolean(wasOpen),
        });
        scan = ctx.store.getMailboxScan(ctx.account.id, mailboxId);
        if (!scan) return;
        const { totalThreads, cachedRows } = readDistinct(scan.uidvalidity);
        if (cachedRows === 0 || totalThreads === 0) return;
        if (deduceUnread(Math.min(total, totalThreads)) === null && typeof ctx.client.search === "function") {
          const found = await ctx.client.search({ seen: false }, { uid: true });
          if (Array.isArray(found)) unseenUids = found as number[];
        }
      });
    } catch {
      return { totalThreads: total, unreadThreads: unread };
    }
  }

  scan = ctx.store.getMailboxScan(ctx.account.id, mailboxId);
  if (!scan || (live && scan.uidvalidity !== live.uidValidity)) {
    return { totalThreads: total, unreadThreads: unread };
  }
  const { totalThreads: distinct, cachedRows } = readDistinct(scan.uidvalidity);
  if (cachedRows === 0 || distinct === 0) {
    return { totalThreads: total, unreadThreads: unread };
  }
  const totalThreads = Math.min(total, distinct);
  const deduced = deduceUnread(totalThreads);
  if (deduced !== null) return { totalThreads, unreadThreads: deduced };

  if (unseenUids === null && canOpen && typeof ctx.client.search === "function") {
    try {
      const wasOpen =
        ctx.client.mailbox &&
        typeof ctx.client.mailbox === "object" &&
        ctx.client.mailbox.path === name;
      await withMailbox(ctx.client, name, async () => {
        if (wasOpen && typeof ctx.client.noop === "function") await ctx.client.noop();
        const found = await ctx.client.search({ seen: false }, { uid: true });
        if (Array.isArray(found)) unseenUids = found as number[];
      });
    } catch {
      return { totalThreads, unreadThreads: Math.min(unread, totalThreads) };
    }
  }
  if (unseenUids !== null) {
    return { totalThreads, unreadThreads: countUnreadFromUids(scan.uidvalidity, unseenUids, totalThreads) };
  }
  return { totalThreads, unreadThreads: Math.min(unread, totalThreads) };
}

// Thread/changes is derived from the email-level change log: any email-level
// mutation lifts to a thread-level event for the affected thread. We resolve
// each email id to its threadId via the thread index — built on demand and
// cached for a few seconds. When the log can't reach back to sinceState, we
// fall back to `cannotCalculateChanges` rather than guessing.
export async function threadChanges(
  args: { accountId: string; sinceState: string },
  ctx: ThreadCtx,
): Promise<ChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const currentNumeric = ctx.store.getState(ctx.account.id, "email");
  const currentRaw = encodeEmailState({ uidvalidity: 0, modseq: currentNumeric });
  if (args.sinceState === currentRaw) {
    return {
      accountId: args.accountId,
      oldState: currentRaw,
      newState: currentRaw,
      hasMoreChanges: false,
      created: [], updated: [], destroyed: [],
    };
  }
  const decoded = (() => {
    try { return decodeEmailState(args.sinceState).modseq; } catch { return null; }
  })();
  if (decoded === null) throw cannotCalculateChanges();
  const entries = ctx.store.entriesSince(ctx.account.id, "email", decoded, currentNumeric);
  if (!entries) throw cannotCalculateChanges();

  const idx = await buildThreadIndex(ctx);
  const created = new Set<string>();
  const updated = new Set<string>();
  const destroyed = new Set<string>();
  // Track whether each affected thread had members BEFORE the window — for
  // the simple "thread didn't exist before" → "created" classification.
  // Without snapshotting the index pre-window we approximate: a thread is
  // created if its CURRENT membership equals the set of created emails seen
  // in this window; otherwise it's updated.
  const threadsTouched = new Map<string, { hadCreate: boolean; hadDestroy: boolean }>();
  for (const e of entries) {
    const tid = idx.byEmail.get(e.id);
    if (!tid) throw cannotCalculateChanges();
    const t = threadsTouched.get(tid) ?? { hadCreate: false, hadDestroy: false };
    if (e.action === "created") t.hadCreate = true;
    if (e.action === "destroyed") t.hadDestroy = true;
    threadsTouched.set(tid, t);
  }
  for (const [tid, t] of threadsTouched) {
    const liveCount = idx.members.get(tid)?.length ?? 0;
    if (liveCount === 0 && t.hadDestroy) destroyed.add(tid);
    else if (t.hadCreate && liveCount > 0) {
      // If we logged a `created` and the thread now exists, treat it as a
      // newly-visible thread from the client's perspective. This is the
      // correct call when `liveCount === 1` (the new email IS the thread)
      // and a defensible approximation when we appended to an existing
      // thread (the spec lets `created` imply "newly visible").
      if (liveCount === 1) created.add(tid);
      else updated.add(tid);
    } else {
      updated.add(tid);
    }
  }
  return {
    accountId: args.accountId,
    oldState: args.sinceState,
    newState: currentRaw,
    hasMoreChanges: false,
    created: [...created],
    updated: [...updated],
    destroyed: [...destroyed],
  };
}
