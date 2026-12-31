import type { ImapFlow } from "imapflow";
import type { AccountRow, Store, EmailCacheUpsert } from "../../state/store.js";
import type { ImapPool } from "../../imap/pool.js";
import { decodeEmailId, decodeMailboxId, encodeBlobId, encodeEmailId, encodeMailboxId, type EmailIdParts } from "../../mapping/ids.js";
import { encodeEmailState } from "../../state/states.js";
import { buildPreview, dateMs, fetchEmailsBatch, isoDate, THREAD_HEADER_FIELDS, type JmapEmail } from "../../imap/fetcher.js";
import { hasImapCapability, isFolderOf, withMailbox } from "../../imap/client.js";
import { fetchByUid, uidSets } from "../../imap/uids.js";
import { JmapError, accountNotFound, invalidArguments, notFound, unsupportedFilter, unsupportedSort } from "../errors.js";
import { compileFilter, UnsupportedFilter, type CompileOpts, type Filter, type FilterCondition } from "../../imap/search.js";
import { listMailboxes, liveMailboxStatus, noteOwnChange, noteOwnRemoval, recordFolderUpdates, refreshMailboxCounts, type LiveMailboxStatus } from "./mailbox.js";
import { log } from "../../util/log.js";
import { uidsByDate } from "../dateOrder.js";
import { changeEmailState, reportedEmailStateString, type EmailStateView } from "../emailState.js";
import { withMailLineEnds } from "../../mapping/lineEnds.js";
import { readFolder } from "../../imap/readFolder.js";
import { mapWithConcurrency } from "../../util/concurrency.js";
import { asMessageIds, computeThreadIdFromHeaders, headersToEmailHeaders, parseHeaderBlock, projectHeaderProp } from "../../imap/headers.js";
import { buildThreadIndex } from "./threads.js";
import { keywordToFlag } from "../../mapping/flags.js";
import { selectBodies, structureToBodyParts } from "../../mapping/structure.js";
import { isGmailAccountWideContentSearch } from "../gmailSearch.js";
import { unescapePointerToken } from "../refs.js";
import { buildRfc822, checkEmailCreate, headerProperties, MissingBlobError, type BodyStructurePart, type JmapEmailCreate } from "../../mapping/buildMime.js";
import { readBlob } from "../blobs.js";
import { currentEmailId, findMoved, rememberMoves, traceBeforeMove, type MoveTrace } from "../movedEmails.js";
import { SIDE_RESPONSES, type MethodCall } from "../router.js";
import { MAX_SIZE_ATTACHMENTS_PER_EMAIL } from "../capabilities.js";
import {
  changesFromLog,
  changesOrCannotCalculate,
  queryChangesOrCannotCalculate,
  type ChangesResponse,
  type QueryChangesResponse,
  resolveQueryStart,
} from "./_shared.js";
import { decodeCounterState, decodeEmailState } from "../../state/states.js";
import { accountTurns } from "../../sieve/turns.js";

// Serialize email mutations per account so concurrent calls carrying ifInState
// cannot both pass the state check and store duplicate messages.
const emailWriteTurns = accountTurns();

// Shared handler context. `pool` is optional (unit tests construct contexts
// without one); when present, long-running scans ride the bulk connection.
interface MailCtx {
  account: AccountRow;
  client: ImapFlow;
  store: Store;
  pool?: ImapPool;
  emailState?: EmailStateView;
}

export interface EmailQueryArgs {
  accountId: string;
  filter?: Filter;
  sort?: { property: string; isAscending?: boolean }[];
  position?: number;
  limit?: number;
  collapseThreads?: boolean;
  // Anchor-based paging (RFC 8620 §5.5). When `anchor` is set, `position` is
  // ignored — paging starts at the anchor's offset (plus anchorOffset).
  anchor?: string;
  anchorOffset?: number;
  calculateTotal?: boolean;
}

// We honor any of the JMAP-defined sort properties: receivedAt (the fast
// path, see jmap/dateOrder.ts) plus size, from,
// to, subject, sentAt, hasKeyword. Anything else falls through to
// unsupportedSort. Non-receivedAt sorts trigger a per-match FETCH; that's
// fine for the v0.1 scale but a server-side SORT extension would be the
// long-term win on huge mailboxes.
const SUPPORTED_SORT_PROPS = new Set([
  "receivedAt",
  "size",
  "from",
  "to",
  "subject",
  "sentAt",
  "hasKeyword",
]);

const FETCH_SORT_PROPS = new Set(["size", "from", "to", "subject", "sentAt", "hasKeyword"]);

// Per-mailbox SEARCH-result cache. The same client typically issues
// `Email/query { position: 0, limit: 50 }`, then `position: 50`, then
// `position: 100`, etc., scrolling through a folder. Each one used to
// re-issue an IMAP SEARCH; with this cache they reuse one round trip until
// either the mailbox state moves or the TTL expires.
//
// Cache key includes a stable filter hash + uidvalidity so a new mailbox
// (UIDVALIDITY rolled, e.g. recreate) automatically invalidates entries.
interface SearchCacheEntry {
  uids: number[];
  modseq: number;
  /** The account's Email state when cached: IDLE moves it on new mail. */
  emailState: number;
  expiresAt: number;
}
const searchCache = new Map<string, SearchCacheEntry>();
const SEARCH_CACHE_TTL_MS = 30_000;
const SEARCH_CACHE_MAX = 256;

function searchCacheKey(
  accountId: number,
  mailboxIdx: number,
  uidvalidity: number,
  filter: Filter,
): string {
  return `${accountId}|${mailboxIdx}|${uidvalidity}|${stableHash(filter)}`;
}

// Deterministic JSON: keys sorted at every level so logically-equal filters
// hash identically regardless of the property order the client used.
function stableHash(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[key] = (v as Record<string, unknown>)[key];
      }
      return sorted;
    }
    return v;
  });
}

function pruneSearchCache(): void {
  if (searchCache.size <= SEARCH_CACHE_MAX) return;
  // Map preserves insertion order; drop the oldest entries first.
  const drop = searchCache.size - SEARCH_CACHE_MAX;
  let i = 0;
  for (const k of searchCache.keys()) {
    if (i++ >= drop) break;
    searchCache.delete(k);
  }
}

// Whether `path` is already selected on the connection, so taking its lock
// sends no SELECT and the connection keeps the view it had.
function isOpen(client: ImapFlow, path: string): boolean {
  return typeof client.mailbox === "object" && client.mailbox !== null && client.mailbox.path === path;
}

// The open folder's HIGHESTMODSEQ as imapflow last heard it, 0 without CONDSTORE.
function openModseq(client: ImapFlow): number {
  const status = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
  return Number((status as { highestModseq?: bigint } | null)?.highestModseq ?? 0n);
}

async function searchUids(client: ImapFlow, imapFilter: ReturnType<typeof compileFilter>): Promise<number[]> {
  let searchResult;
  try {
    searchResult = await client.search(imapFilter, { uid: true });
  } catch (e) {
    // An OR or NOT over a condition IMAP can't express (hasAttachment)
    // leaves the operator without an operand.
    if ((e as { code?: unknown }).code === "InvalidSearchQuery") throw unsupportedFilter((e as Error).message);
    throw e;
  }
  // imapflow answers false when the server refused the SEARCH, which says
  // nothing about what the folder holds.
  if (!Array.isArray(searchResult)) {
    throw new JmapError("serverUnavailable", "the mail server refused the search; try again later");
  }
  return searchResult as number[];
}

// `search` through the search cache. A pooled connection that already had
// the folder selected learns about new mail, and the new HIGHESTMODSEQ, only
// with its next command, so the modseq guard alone kept serving the old list.
// A hit therefore also needs the Email state unchanged (IDLE bumps it when
// mail arrives), and a miss on such a connection NOOPs before searching.
async function cachedSearch(
  client: ImapFlow,
  store: Store,
  accountId: number,
  cacheKey: string,
  search: () => Promise<number[]>,
  wasOpen: boolean,
  onSearched?: (uids: number[]) => void,
): Promise<number[]> {
  const emailState = store.getState(accountId, "email");
  const cached = searchCache.get(cacheKey);
  if (cached && cached.modseq === openModseq(client) && cached.emailState === emailState && cached.expiresAt > Date.now()) {
    return cached.uids;
  }
  if (wasOpen) await client.noop();
  const uids = await search();
  onSearched?.(uids);
  searchCache.set(cacheKey, {
    uids,
    modseq: openModseq(client),
    emailState,
    expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
  });
  pruneSearchCache();
  return uids;
}

// Search results of the account-wide Email/query, per folder, kept for as
// long as the folder's HIGHESTMODSEQ in the last LIST-STATUS hasn't moved.
// Unlike searchCache this needs no SELECT to tell a hit, and a change in one
// folder leaves the others' entries alone: a client that counts a keyword
// across the account after every change (label counters) then searches only
// the folders that changed. Servers without CONDSTORE report no modseq and
// never get an entry. The message count and UIDNEXT must match as well: only
// a QRESYNC server has to move HIGHESTMODSEQ on an expunge (RFC 7162 §3.2),
// so on a CONDSTORE-only server a message moved out of the folder would
// otherwise stay in the result.
interface FolderSearchEntry {
  uids: number[];
  modseq: number;
  messages: number;
  uidNext: number;
  at: number;
}
const folderSearchCache = new Map<string, FolderSearchEntry>();
const FOLDER_SEARCH_CACHE_MAX = 2048;
// A query with no condition but inMailboxOtherThan returns every UID of every
// folder, so the entry count alone doesn't bound the memory: the UIDs of all
// entries together are kept under this many (about 8 MB).
export const FOLDER_SEARCH_CACHE_MAX_UIDS = 1_000_000;
const FOLDER_SEARCH_CACHE_TTL_MS = 10 * 60_000;
let folderSearchCacheUids = 0;

function dropFolderSearch(key: string): void {
  const e = folderSearchCache.get(key);
  if (!e) return;
  folderSearchCacheUids -= e.uids.length;
  folderSearchCache.delete(key);
}

/** Exported for tests. */
export function folderSearchHit(key: string, live: LiveMailboxStatus): number[] | null {
  if (!live.highestModseq) return null;
  const e = folderSearchCache.get(key);
  if (
    !e ||
    e.modseq !== live.highestModseq ||
    e.messages !== live.messages ||
    e.uidNext !== live.uidNext ||
    Date.now() - e.at > FOLDER_SEARCH_CACHE_TTL_MS
  ) {
    return null;
  }
  return e.uids;
}

/** Exported for tests. */
export function rememberFolderSearch(key: string, live: LiveMailboxStatus, uids: number[]): void {
  dropFolderSearch(key);
  if (!live.highestModseq || uids.length > FOLDER_SEARCH_CACHE_MAX_UIDS) return;
  folderSearchCache.set(key, { uids, modseq: live.highestModseq, messages: live.messages, uidNext: live.uidNext, at: Date.now() });
  folderSearchCacheUids += uids.length;
  // Map preserves insertion order and a stored key is re-inserted: drop the oldest first.
  while (folderSearchCache.size > FOLDER_SEARCH_CACHE_MAX || folderSearchCacheUids > FOLDER_SEARCH_CACHE_MAX_UIDS) {
    dropFolderSearch(folderSearchCache.keys().next().value!);
  }
}

/** Forget every folder search result (tests start each from scratch). */
export function resetFolderSearchCache(): void {
  searchCache.clear();
  folderSearchCache.clear();
  folderSearchCacheUids = 0;
}

// Drop every cache entry for an account. Called after we mutate emails
// (Email/set, Email/import, Email/copy) — the next Email/query needs to see
// the new state, and imapflow's cached mailbox.highestModseq isn't always
// advanced on the same connection that did the APPEND, so the modseq guard
// alone can serve a stale answer.
function invalidateSearchCacheForAccount(accountId: number): void {
  const prefix = `${accountId}|`;
  for (const k of [...searchCache.keys()]) {
    if (k.startsWith(prefix)) searchCache.delete(k);
  }
}

function findInMailbox(filter: Filter): string | null {
  if ("operator" in filter) {
    if (filter.operator !== "AND") return null;
    for (const c of filter.conditions) {
      const m = findInMailbox(c);
      if (m) return m;
    }
    return null;
  }
  return filter.inMailbox ?? null;
}

// Top-level hasAttachment (RFC 8621 §4.4.4). On non-gmail backends IMAP can't
// answer this directly, so we extract it here and apply it as a post-filter
// against per-message BODYSTRUCTURE.
function findHasAttachment(filter: Filter): boolean | null {
  if ("operator" in filter) {
    if (filter.operator !== "AND") return null;
    for (const c of filter.conditions) {
      const m = findHasAttachment(c);
      if (m !== null) return m;
    }
    return null;
  }
  return (filter as { hasAttachment?: boolean }).hasAttachment ?? null;
}

interface ThreadKeywordFilters {
  some: string[];
  all: string[];
  none: string[];
}

// Top-level *InThreadHaveKeyword (RFC 8621 §4.4.1). Honored as a post-filter
// against the thread index so the IMAP search side can ignore them.
function findThreadKeywordFilters(filter: Filter): ThreadKeywordFilters {
  const out: ThreadKeywordFilters = { some: [], all: [], none: [] };
  const walk = (f: Filter): void => {
    if ("operator" in f) {
      if (f.operator === "AND") for (const c of f.conditions) walk(c);
      return;
    }
    if (f.someInThreadHaveKeyword != null) out.some.push(f.someInThreadHaveKeyword);
    if (f.allInThreadHaveKeyword != null) out.all.push(f.allInThreadHaveKeyword);
    if (f.noneInThreadHaveKeyword != null) out.none.push(f.noneInThreadHaveKeyword);
  };
  walk(filter);
  return out;
}

function findDateBounds(filter: Filter): { after: number | null; before: number | null } {
  let after: number | null = null;
  let before: number | null = null;
  const walk = (f: Filter): void => {
    if ("operator" in f) {
      if (f.operator === "AND") for (const c of f.conditions) walk(c);
      return;
    }
    if (f.after != null) {
      const ms = Date.parse(f.after);
      if (Number.isFinite(ms)) after = after === null ? ms : Math.max(after, ms);
    }
    if (f.before != null) {
      const ms = Date.parse(f.before);
      if (Number.isFinite(ms)) before = before === null ? ms : Math.min(before, ms);
    }
  };
  walk(filter);
  return { after, before };
}

function validateMailboxFilters(filter: Filter): void {
  if ("operator" in filter) {
    for (const c of filter.conditions) validateMailboxFilters(c);
    return;
  }
  const c = filter as FilterCondition;
  if (c.inMailbox != null) {
    try {
      decodeMailboxId(c.inMailbox);
    } catch {
      throw invalidArguments(`invalid inMailbox id: ${c.inMailbox}`);
    }
  }
  if (c.inMailboxOtherThan != null) {
    if (!Array.isArray(c.inMailboxOtherThan)) {
      throw invalidArguments("inMailboxOtherThan must be an array");
    }
    for (const enc of c.inMailboxOtherThan) {
      try {
        decodeMailboxId(enc);
      } catch {
        throw invalidArguments(`invalid inMailboxOtherThan id: ${enc}`);
      }
    }
  }
}

function hasNestedMailboxFilter(filter: Filter, inOrOrNot = false): boolean {
  if ("operator" in filter) {
    const nested = inOrOrNot || filter.operator !== "AND";
    return filter.conditions.some((c) => hasNestedMailboxFilter(c, nested));
  }
  const c = filter as FilterCondition;
  return inOrOrNot && (c.inMailbox != null || c.inMailboxOtherThan != null);
}

// Remove mailbox membership predicates so compileFilter can validate the rest
// of the tree (non-mailbox local predicates inside OR/NOT, dates, sizes, terms).
function stripMailboxConditions(filter: Filter): Filter {
  if ("operator" in filter) {
    return { operator: filter.operator, conditions: filter.conditions.map(stripMailboxConditions) };
  }
  const { inMailbox: _a, inMailboxOtherThan: _b, ...rest } = filter as FilterCondition;
  return rest;
}

// Evaluate inMailbox and inMailboxOtherThan against one folder, folding the
// boolean tree so IMAP SEARCH never has to express folder membership.
function specializeFilterForMailbox(filter: Filter, mailboxId: string): Filter | boolean {
  if ("operator" in filter) {
    if (filter.operator === "AND") {
      const rest: Filter[] = [];
      for (const c of filter.conditions) {
        const r = specializeFilterForMailbox(c, mailboxId);
        if (r === false) return false;
        if (r !== true) rest.push(r);
      }
      if (rest.length === 0) return true;
      return rest.length === 1 ? rest[0]! : { operator: "AND", conditions: rest };
    }
    if (filter.operator === "OR") {
      const rest: Filter[] = [];
      for (const c of filter.conditions) {
        const r = specializeFilterForMailbox(c, mailboxId);
        if (r === true) return true;
        if (r !== false) rest.push(r);
      }
      if (rest.length === 0) return false;
      return rest.length === 1 ? rest[0]! : { operator: "OR", conditions: rest };
    }
    if (filter.operator === "NOT") {
      const rest: Filter[] = [];
      for (const c of filter.conditions) {
        const r = specializeFilterForMailbox(c, mailboxId);
        if (r === true) return false;
        if (r !== false) rest.push(r);
      }
      if (rest.length === 0) return true;
      return { operator: "NOT", conditions: rest };
    }
  }
  const c = filter as FilterCondition;
  if (c.inMailbox != null && c.inMailbox !== mailboxId) return false;
  if (c.inMailboxOtherThan != null && c.inMailboxOtherThan.includes(mailboxId)) return false;
  if (c.inMailbox == null && c.inMailboxOtherThan == null) {
    return Object.keys(c).length === 0 ? true : c;
  }
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c)) {
    if (k !== "inMailbox" && k !== "inMailboxOtherThan" && v !== undefined) copy[k] = v;
  }
  return Object.keys(copy).length === 0 ? true : (copy as FilterCondition);
}

export async function emailQuery(
  args: EmailQueryArgs,
  ctx: MailCtx,
): Promise<{
  accountId: string;
  queryState: string;
  canCalculateChanges: boolean;
  position: number;
  total: number;
  ids: string[];
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const filter = args.filter ?? ({} as Filter);
  const compileOpts: CompileOpts = {
    dialect: ctx.account.kind === "gmail" ? "gmail" : "generic",
  };

  let imapFilter;
  try {
    imapFilter = compileFilter(stripMailboxConditions(filter), compileOpts);
  } catch (e) {
    if (e instanceof UnsupportedFilter) throw unsupportedFilter(e.message);
    throw e;
  }

  for (const s of args.sort ?? []) {
    if (!SUPPORTED_SORT_PROPS.has(s.property)) throw unsupportedSort();
  }
  // Default JMAP order is unspecified; clients usually want newest-first.
  const sort = (args.sort ?? []) as SortSpec[];
  const needsFetch = sort.some((s) => FETCH_SORT_PROPS.has(s.property));
  const ascending = sort[0]?.isAscending === true;
  const lim = Math.min(args.limit ?? 50, 500);

  const inMailbox = !hasNestedMailboxFilter(filter) ? findInMailbox(filter) : null;
  // Every Gmail message is in All Mail except those in Trash and Spam, so an
  // account-wide search only needs those three folders, minus any the filter
  // excludes.
  let searchScope: Set<number> | null = null;
  const searchPlan =
    !inMailbox && ctx.account.kind === "gmail" ? isGmailAccountWideContentSearch(filter) : null;
  if (searchPlan) {
    const excludedAreTrashOrJunk = searchPlan.excludedIds.every((id) => {
      try {
        const mailboxIdx = decodeMailboxId(id).mailboxIdx;
        const excluded = ctx.store
          .prep(`SELECT role FROM mailbox WHERE id = ? AND account_id = ?`)
          .get(mailboxIdx, ctx.account.id) as { role: string | null } | undefined;
        return excluded?.role === "trash" || excluded?.role === "junk";
      } catch {
        return false;
      }
    });
    if (excludedAreTrashOrJunk) {
      const scoped = ctx.store
        .prep(`SELECT id, role FROM mailbox WHERE account_id = ? AND role IN ('all', 'trash', 'junk')`)
        .all(ctx.account.id) as { id: number; role: string }[];
      if (scoped.some((m) => m.role === "all")) searchScope = new Set(scoped.map((m) => m.id));
    }
  }
  const singleSpecialized = inMailbox ? specializeFilterForMailbox(filter, inMailbox) : null;
  const full = inMailbox
    ? singleSpecialized === false
      ? (validateMailboxFilters(filter), { ids: [] as IdList, queryState: reportedEmailStateString(ctx) })
      : await emailQuerySingleMailboxFull(ctx, filter, imapFilter, inMailbox, sort, ascending, needsFetch)
    : await emailQueryAccountWideFull(ctx, filter, compileOpts, sort, ascending, needsFetch, searchScope);

  let orderedIds: IdList = full.ids;

  const { after, before } = findDateBounds(filter);
  if (after !== null || before !== null) {
    orderedIds = await postFilterByReceivedAt(ctx, orderedIds.slice(), after, before);
  }

  const wantsHasAttachment = findHasAttachment(filter);
  // Gmail text search already compiles hasAttachment into X-GM-RAW. Fetching
  // BODYSTRUCTURE for every hit walks All Mail a second time.
  if (wantsHasAttachment !== null && ctx.account.kind !== "gmail") {
    orderedIds = await postFilterByHasAttachment(ctx, orderedIds.slice(), wantsHasAttachment);
  }

  const threadKw = findThreadKeywordFilters(filter);
  if (threadKw.some.length || threadKw.all.length || threadKw.none.length) {
    // Flags are mutable, so the index only carries them on request — thread
    // keyword filters are the consumer that needs them.
    const indexed = await buildThreadIndex(ctx, { withFlags: true });
    const toFlag = (kw: string): string => {
      try {
        return keywordToFlag(kw);
      } catch {
        return kw;
      }
    };
    const someFlags = threadKw.some.map(toFlag);
    const allFlags = threadKw.all.map(toFlag);
    const noneFlags = threadKw.none.map(toFlag);
    const threadMatches = new Map<string, boolean>();
    for (const [tid, members] of indexed.members) {
      let ok = true;
      for (const flag of someFlags) {
        if (!members.some((eid) => indexed.flagsByEmail.get(eid)?.has(flag))) { ok = false; break; }
      }
      if (ok) {
        for (const flag of allFlags) {
          if (members.length === 0 || !members.every((eid) => indexed.flagsByEmail.get(eid)?.has(flag))) { ok = false; break; }
        }
      }
      if (ok) {
        for (const flag of noneFlags) {
          if (members.some((eid) => indexed.flagsByEmail.get(eid)?.has(flag))) { ok = false; break; }
        }
      }
      threadMatches.set(tid, ok);
    }
    orderedIds = orderedIds.slice().filter((id) => {
      const tid = indexed.byEmail.get(id);
      if (!tid) return someFlags.length === 0 && allFlags.length === 0;
      return threadMatches.get(tid) ?? false;
    });
  }

  if (args.collapseThreads === true) {
    const indexed = await buildThreadIndex(ctx);
    const seen = new Set<string>();
    const dedup: string[] = [];
    for (const id of orderedIds.slice()) {
      const tid = indexed.byEmail.get(id) ?? id;
      if (seen.has(tid)) continue;
      seen.add(tid);
      dedup.push(id);
    }
    orderedIds = dedup;
  }

  // A client anchors on the copy it was shown, which may not be the All Mail id.
  const anchor =
    searchScope && args.anchor != null && orderedIds.indexOf(args.anchor) < 0
      ? orderedIds.slice().find((id) => preferVisibleCopy(ctx, id) === args.anchor) ?? args.anchor
      : args.anchor;
  const start = resolveQueryStart(orderedIds, { ...args, anchor });
  const page = orderedIds.slice(start, start + lim);
  return {
    accountId: args.accountId,
    queryState: full.queryState,
    canCalculateChanges: false,
    position: start,
    total: orderedIds.length,
    ids: searchScope ? page.map((id) => preferVisibleCopy(ctx, id)) : page,
  };
}

function messageIdOf(headersRaw: Buffer | string | null | undefined): string | null {
  if (headersRaw == null) return null;
  const ids = asMessageIds(parseHeaderBlock(headersRaw), "Message-ID");
  return ids && ids.length > 0 ? ids[0]!.toLowerCase() : null;
}

function copyScore(role: string | null): number {
  if (role === "all" || role === "important") return 100;
  if (role === "inbox") return 0;
  if (role === "sent" || role === "drafts") return 1;
  return 10;
}

/** Point an All Mail hit at the same message in a smaller folder, when we know it. */
function preferVisibleCopy(ctx: MailCtx, emailId: string): string {
  let parts: { accountIdx: number; mailboxIdx: number; uidvalidity: number; uid: number };
  try {
    parts = decodeEmailId(emailId);
  } catch {
    return emailId;
  }
  const row = ctx.store
    .prep(
      `SELECT e.thread_id, e.uidvalidity, e.headers_raw FROM email_cache e
       INNER JOIN mailbox m ON m.id = e.mailbox_id AND m.account_id = e.account_id
       WHERE e.account_id = ? AND e.mailbox_id = ? AND e.uid = ? AND e.uidvalidity = ? AND m.role = 'all'`,
    )
    .get(ctx.account.id, parts.mailboxIdx, parts.uid, parts.uidvalidity) as
    | { thread_id: string | null; uidvalidity: number; headers_raw: Buffer | null }
    | undefined;
  const messageId = row ? messageIdOf(row.headers_raw) : null;
  if (!row?.thread_id || !messageId) return emailId;
  const mates = ctx.store
    .prep(
      `SELECT e.mailbox_id, e.uidvalidity, e.uid, e.headers_raw, m.role, m.total
       FROM email_cache e
       INNER JOIN mailbox m ON m.id = e.mailbox_id AND m.account_id = e.account_id
       WHERE e.account_id = ? AND e.thread_id = ?`,
    )
    .all(ctx.account.id, row.thread_id) as {
      mailbox_id: number;
      uidvalidity: number;
      uid: number;
      headers_raw: Buffer | null;
      role: string | null;
      total: number;
    }[];
  const same = mates.filter((mate) => messageIdOf(mate.headers_raw) === messageId);
  if (same.length === 0) return emailId;
  let best = same[0]!;
  for (const mate of same.slice(1)) {
    const better =
      copyScore(mate.role) < copyScore(best.role) ||
      (copyScore(mate.role) === copyScore(best.role) && mate.total < best.total);
    if (better) best = mate;
  }
  return encodeEmailId({
    accountIdx: ctx.account.id,
    mailboxIdx: best.mailbox_id,
    uidvalidity: best.uidvalidity,
    uid: best.uid,
  });
}

interface SortSpec { property: string; isAscending?: boolean; keyword?: string }
interface SortableHit {
  mailboxIdx: number;
  uidvalidity: number;
  uid: number;
  receivedAt?: number;
  size?: number;
  from?: string;
  to?: string;
  subject?: string;
  sentAt?: number;
  flags?: Set<string>;
}

function sortValue(h: SortableHit, prop: string, kw: string | undefined): number | string | boolean {
  switch (prop) {
    case "receivedAt": return h.receivedAt ?? 0;
    case "size": return h.size ?? 0;
    case "from": return (h.from ?? "").toLowerCase();
    case "to": return (h.to ?? "").toLowerCase();
    case "subject": return (h.subject ?? "").toLowerCase();
    case "sentAt": return h.sentAt ?? 0;
    case "hasKeyword":
      // The hit holds raw IMAP flags. Map the JMAP keyword the client picked
      // through keywordToFlag so $flagged/$seen/etc. compare against \\Flagged
      // / \\Seen rather than missing every time.
      if (!kw || !h.flags) return false;
      try {
        return h.flags.has(keywordToFlag(kw));
      } catch {
        return false;
      }
    default: return 0;
  }
}

function compareHits(a: SortableHit, b: SortableHit, sort: SortSpec[]): number {
  for (const s of sort) {
    const asc = s.isAscending !== false;
    const av = sortValue(a, s.property, s.keyword);
    const bv = sortValue(b, s.property, s.keyword);
    if (av === bv) continue;
    const cmp = av < bv ? -1 : 1;
    return asc ? cmp : -cmp;
  }
  return 0;
}

// Enrich UIDs with whatever metadata the requested sort needs. Non-receivedAt
// sorts FETCH envelope/size/flags from IMAP — batched per mailbox, split into
// bounded UID sets so huge folders don't overflow the server's line limit.
async function fetchSortMetadata(
  client: ImapFlow,
  uids: number[],
  needsFetch: boolean,
): Promise<Map<number, { size?: number; from?: string; to?: string; subject?: string; sentAt?: number; receivedAt?: number; flags?: Set<string> }>> {
  const out = new Map<number, { size?: number; from?: string; to?: string; subject?: string; sentAt?: number; receivedAt?: number; flags?: Set<string> }>();
  if (uids.length === 0) return out;
  const query = needsFetch
    ? { uid: true, internalDate: true, size: true, envelope: true, flags: true }
    : { uid: true, internalDate: true };
  for await (const msg of fetchByUid(client, uids, query)) {
    const uid = Number(msg.uid);
    out.set(uid, {
      receivedAt: dateMs(msg.internalDate) ?? 0,
      size: typeof msg.size === "number" ? msg.size : undefined,
      from: pickFirstAddr((msg.envelope as { from?: { address?: string }[] } | undefined)?.from),
      to: pickFirstAddr((msg.envelope as { to?: { address?: string }[] } | undefined)?.to),
      subject: (msg.envelope as { subject?: string } | undefined)?.subject,
      sentAt: dateMs((msg.envelope as { date?: Date | string } | undefined)?.date) ?? 0,
      flags: msg.flags ? new Set(msg.flags) : undefined,
    });
  }
  return out;
}

function pickFirstAddr(addrs: { address?: string }[] | undefined): string | undefined {
  return addrs?.[0]?.address ?? undefined;
}

// Post-filter emailIds by exact INTERNALDATE (RFC 8621 §4.4.1: `after` is
// inclusive, `before` is exclusive). Uses cached timestamps when exact (> 1;
// 0 is unknown and 1 is dateOrder's pre-1970 clamp) and fetches only the rest.
async function postFilterByReceivedAt(
  ctx: MailCtx,
  ids: string[],
  after: number | null,
  before: number | null,
): Promise<string[]> {
  if (ids.length === 0) return ids;
  if (after !== null && before !== null && after >= before) return [];
  const matches = (ms: number) => (after === null || ms >= after) && (before === null || ms < before);
  const groups = new Map<string, { mailboxIdx: number; uidvalidity: number; ids: string[] }>();
  for (const id of ids) {
    let parts;
    try { parts = decodeEmailId(id); } catch { continue; }
    if (parts.accountIdx !== ctx.account.id) continue;
    const key = `${parts.mailboxIdx}|${parts.uidvalidity}`;
    let g = groups.get(key);
    if (!g) {
      g = { mailboxIdx: parts.mailboxIdx, uidvalidity: parts.uidvalidity, ids: [] };
      groups.set(key, g);
    }
    g.ids.push(id);
  }
  const keep = new Set<string>();
  for (const { mailboxIdx, uidvalidity, ids: gids } of groups.values()) {
    const row = ctx.store
      .prep(`SELECT id, name FROM mailbox WHERE id = ? AND account_id = ?`)
      .get(mailboxIdx, ctx.account.id) as { id: number; name: string } | undefined;
    if (!row) continue;
    const uidByEid = new Map<number, string>();
    for (const id of gids) {
      try {
        const parts = decodeEmailId(id);
        uidByEid.set(parts.uid, id);
      } catch { /* skip */ }
    }
    if (uidByEid.size === 0) continue;

    const cachedRows = ctx.store.getEmailCacheRows(
      ctx.account.id, mailboxIdx, uidvalidity, [...uidByEid.keys()],
    );
    const missingUids: number[] = [];
    for (const [uid, eid] of uidByEid) {
      const cached = cachedRows.get(uid);
      if (cached && cached.internaldate > 1) {
        if (matches(cached.internaldate)) keep.add(eid);
        continue;
      }
      missingUids.push(uid);
    }
    if (missingUids.length === 0) continue;
    await readFolder(
      ctx,
      row.name,
      async (client) => {
        if (!isFolderOf(client, uidvalidity)) return;
        const upserts: EmailCacheUpsert[] = [];
        for await (const msg of fetchByUid(client, missingUids, { uid: true, internalDate: true })) {
          const uid = Number(msg.uid);
          const eid = uidByEid.get(uid);
          const ms = dateMs(msg.internalDate);
          if (!eid || ms === null) continue;
          if (matches(ms)) keep.add(eid);
          upserts.push({
            accountId: ctx.account.id,
            mailboxId: mailboxIdx,
            uidvalidity,
            uid,
            internaldate: Math.max(1, ms),
          });
        }
        ctx.store.upsertEmailCacheRows(upserts);
      },
      ctx.client,
    );
  }
  return ids.filter((id) => keep.has(id));
}

// Post-filter emailIds by their bodyStructure-derived hasAttachment flag.
// IMAP doesn't expose attachment presence as a SEARCH criterion (without an
// extension), so this runs an extra FETCH per mailbox group. Performance is
// fine for v1 — clients that page narrowly stay snappy; the slow path is
// only triggered when the filter explicitly asks for hasAttachment.
async function postFilterByHasAttachment(
  ctx: MailCtx,
  ids: string[],
  want: boolean,
): Promise<string[]> {
  if (ids.length === 0) return ids;
  const groups = new Map<string, { mailboxIdx: number; uidvalidity: number; ids: string[] }>();
  for (const id of ids) {
    let parts;
    try { parts = decodeEmailId(id); } catch { continue; }
    if (parts.accountIdx !== ctx.account.id) continue;
    const key = `${parts.mailboxIdx}|${parts.uidvalidity}`;
    let g = groups.get(key);
    if (!g) {
      g = { mailboxIdx: parts.mailboxIdx, uidvalidity: parts.uidvalidity, ids: [] };
      groups.set(key, g);
    }
    g.ids.push(id);
  }
  const keep = new Set<string>();
  for (const { mailboxIdx, uidvalidity, ids: gids } of groups.values()) {
    const row = ctx.store
      .prep(`SELECT id, name FROM mailbox WHERE id = ? AND account_id = ?`)
      .get(mailboxIdx, ctx.account.id) as { id: number; name: string } | undefined;
    if (!row) continue;
    const uidByEid = new Map<number, string>();
    for (const id of gids) {
      try {
        const parts = decodeEmailId(id);
        uidByEid.set(parts.uid, id);
      } catch { /* skip */ }
    }
    if (uidByEid.size === 0) continue;

    // BODYSTRUCTURE is immutable — serve from the cache and only FETCH the
    // gaps (persisting them, so repeat hasAttachment filters are IMAP-free).
    const cachedRows = ctx.store.getEmailCacheRows(
      ctx.account.id, mailboxIdx, uidvalidity, [...uidByEid.keys()],
    );
    const missingUids: number[] = [];
    for (const [uid, eid] of uidByEid) {
      const cached = cachedRows.get(uid);
      if (cached?.bodystructure != null && cached.bodystructure !== "null") {
        try {
          const has = bodyStructureHasAttachment(JSON.parse(cached.bodystructure));
          if (has === want) keep.add(eid);
          continue;
        } catch { /* corrupt row: refetch */ }
      }
      missingUids.push(uid);
    }
    if (missingUids.length === 0) continue;
    // The candidates of a folder the server won't open fall out of the filter.
    await readFolder(
      ctx,
      row.name,
      async (client) => {
        if (!isFolderOf(client, uidvalidity)) return;
        const upserts: EmailCacheUpsert[] = [];
        const judged = new Set<number>();
        for await (const msg of fetchByUid(client, missingUids, { uid: true, bodyStructure: true })) {
          const uid = Number(msg.uid);
          const eid = uidByEid.get(uid);
          // A FLAGS-only FETCH pushed mid-command has no structure to judge by.
          if (!eid || !msg.bodyStructure) continue;
          const has = bodyStructureHasAttachment(msg.bodyStructure);
          if (has === want) keep.add(eid);
          judged.add(uid);
          upserts.push({
            accountId: ctx.account.id,
            mailboxId: mailboxIdx,
            uidvalidity,
            uid,
            bodystructure: JSON.stringify(msg.bodyStructure),
          });
        }
        ctx.store.upsertEmailCacheRows(upserts);
        // Email/get lists one whose structure can't be read as a message without attachments.
        if (!want) for (const uid of missingUids) if (!judged.has(uid)) keep.add(uidByEid.get(uid)!);
      },
      ctx.client,
    );
  }
  return ids.filter((id) => keep.has(id));
}

// Whether the message has attachments, by the same rule as Email/get.
function bodyStructureHasAttachment(bs: unknown): boolean {
  if (!bs || typeof bs !== "object") return false;
  return selectBodies(structureToBodyParts(bs, () => null)).hasAttachment;
}

/** The ids of a result in its order. */
interface IdList {
  readonly length: number;
  indexOf(id: string): number;
  slice(start?: number, end?: number): string[];
}

/** The ids of one folder's messages. Only those asked for are made: a list needs 50 of them, whatever the folder holds. */
class FolderIds implements IdList {
  constructor(
    /** Oldest first. */
    private readonly uids: number[],
    private readonly oldestFirst: boolean,
    private readonly folder: { accountIdx: number; mailboxIdx: number; uidvalidity: number },
  ) {}

  get length(): number {
    return this.uids.length;
  }

  indexOf(id: string): number {
    let at: ReturnType<typeof decodeEmailId>;
    try {
      at = decodeEmailId(id);
    } catch {
      return -1;
    }
    const { accountIdx, mailboxIdx, uidvalidity } = this.folder;
    if (at.accountIdx !== accountIdx || at.mailboxIdx !== mailboxIdx || at.uidvalidity !== uidvalidity) return -1;
    const i = this.uids.indexOf(at.uid);
    return i < 0 || this.oldestFirst ? i : this.uids.length - 1 - i;
  }

  slice(start = 0, end = this.uids.length): string[] {
    const n = this.uids.length;
    const page = this.oldestFirst ? this.uids.slice(start, end) : this.uids.slice(Math.max(0, n - end), Math.max(0, n - start)).reverse();
    return page.map((uid) => encodeEmailId({ ...this.folder, uid }));
  }
}

async function emailQuerySingleMailboxFull(
  ctx: MailCtx,
  filter: Filter,
  imapFilter: ReturnType<typeof compileFilter>,
  inMailbox: string,
  sort: SortSpec[],
  ascending: boolean,
  needsFetch: boolean,
): Promise<{ ids: IdList; queryState: string }> {
  const m = decodeMailboxId(inMailbox);
  const mboxRow = ctx.store
    .prep(`SELECT * FROM mailbox WHERE id = ? AND account_id = ?`)
    .get(m.mailboxIdx, ctx.account.id) as { name: string; uidvalidity: number; noselect: number } | undefined;
  if (!mboxRow) throw invalidArguments("unknown mailbox");
  // A folder that only holds folders can't be SELECTed and holds no mail.
  if (mboxRow.noselect === 1) {
    return {
      ids: [],
      queryState: reportedEmailStateString(ctx),
    };
  }

  const wasOpen = isOpen(ctx.client, mboxRow.name);
  return await withMailbox(ctx.client, mboxRow.name, async () => {
    const status = ctx.client.mailbox && typeof ctx.client.mailbox === "object" ? ctx.client.mailbox : null;
    const uidvalidity = Number(
      (status as { uidValidity?: number | bigint } | null)?.uidValidity ?? mboxRow.uidvalidity,
    );

    const cacheKey = searchCacheKey(ctx.account.id, m.mailboxIdx, uidvalidity, filter);
    const search = () => searchUids(ctx.client, imapFilter);
    let ids: IdList;
    // Fast path: a pure receivedAt sort (or no sort) needs no FETCH, the
    // server or the UIDs give the order. Virtually every client sends
    // `[{property:"receivedAt",isAscending:false}]`, so this is the path
    // folder listing takes.
    const pureReceivedAt =
      sort.length === 0 || (sort.length === 1 && sort[0]!.property === "receivedAt");
    if (pureReceivedAt) {
      // Explicit comparator: RFC 8620 defaults isAscending to true. No
      // comparator at all: keep the legacy newest-first default.
      const oldestFirst = sort.length > 0 ? sort[0]!.isAscending !== false : ascending;
      const folder = { id: m.mailboxIdx, name: mboxRow.name, uidvalidity };
      const byDate = () => uidsByDate(ctx.client, folder, imapFilter, search, ctx);
      const uids = await cachedSearch(ctx.client, ctx.store, ctx.account.id, `${cacheKey}|by date`, byDate, wasOpen);
      ids = new FolderIds(uids, oldestFirst, { accountIdx: ctx.account.id, mailboxIdx: m.mailboxIdx, uidvalidity });
    } else {
      const uids = await cachedSearch(ctx.client, ctx.store, ctx.account.id, cacheKey, search, wasOpen);
      const meta = await fetchSortMetadata(ctx.client, uids, needsFetch);
      const hits: SortableHit[] = uids.map((uid) => ({
        mailboxIdx: m.mailboxIdx,
        uidvalidity,
        uid,
        ...meta.get(uid),
      }));
      hits.sort((a, b) => compareHits(a, b, sort));
      ids = hits.map((h) => encodeEmailId({ accountIdx: ctx.account.id, mailboxIdx: m.mailboxIdx, uidvalidity, uid: h.uid }));
    }
    return {
      ids,
      // queryState is intentionally the account-wide counter rather than the
      // per-mailbox (uidvalidity, modseq) tuple. Email/queryChanges has only
      // the account state to compare against — tying them together lets the
      // "no-change" fast path return an empty diff without recomputing the
      // search server-side. Mailbox-specific staleness still surfaces via
      // the search cache.
      queryState: reportedEmailStateString(ctx),
    };
  });
}

// Account-wide Email/query. Spec-compliant fallback for clients that don't pin
// a mailbox; the IMAP SEARCH happens once per folder. Slow on large accounts,
// but the fast path remains pinned-mailbox queries that share the cache.
//
// Sort is by INTERNALDATE across folders. We FETCH internaldate for every
// matching UID (one batched FETCH per folder), then merge; this is the only
// way to honor `receivedAt` ordering without a server-side index. For unfiltered
// scans on huge accounts a future optimisation would be to do a coarse sort by
// per-folder UID descending and only fetch the slice.
// How many folders an account-wide query scans at once. The bulk pool is the
// real ceiling; going one above it keeps a worker queued so a freed
// connection is picked up immediately rather than sitting idle.
const ACCOUNT_SCAN_CONCURRENCY = 3;

async function emailQueryAccountWideFull(
  ctx: MailCtx,
  filter: Filter,
  compileOpts: CompileOpts,
  sort: SortSpec[],
  ascending: boolean,
  needsFetch: boolean,
  scope: Set<number> | null = null,
): Promise<{ ids: IdList; queryState: string }> {
  validateMailboxFilters(filter);

  // Statuses from after the last change, so their HIGHESTMODSEQ can vouch
  // for the folder search cache.
  const all = await listMailboxes(ctx.client, ctx.account, ctx.store, { matchEmailState: true });
  type MboxRow = { id: number; name: string; uidvalidity: number };
  const rows = ctx.store
    .prep(`SELECT id, name, uidvalidity FROM mailbox WHERE account_id = ?`)
    .all(ctx.account.id) as MboxRow[];
  const rowById = new Map(rows.map((r) => [r.id, r] as const));

  // Each folder is an independent SELECT + SEARCH (+ maybe FETCH). Walking
  // them one at a time made an account-wide query cost the sum of every
  // folder's round trips; imapflow serialises commands per socket, so the
  // only way to overlap them is to give each folder its own connection.
  // They ride the bulk role -- this is the long scan that role exists for --
  // and the pool bounds how many actually go out at once.
  //
  // Each folder's hits are collected separately and concatenated in
  // listMailboxes order, so the merge below sees exactly the input it saw
  // when this ran serially. The result is identical, only sooner.
  type ScanTarget = { idx: number; row: MboxRow; filter: Filter; imapFilter: ReturnType<typeof compileFilter> };
  const targets: ScanTarget[] = [];
  for (const m of all) {
    const idx = decodeMailboxId(m.id).mailboxIdx;
    if (scope && !scope.has(idx)) continue;
    const specialized = specializeFilterForMailbox(filter, m.id);
    if (specialized === false) continue;
    // An empty folder can't contribute matches; skip the SELECT + SEARCH
    // round trips. The count comes from the cached LIST STATUS (<=30s stale,
    // the same window the search cache already tolerates).
    if (!m.myRights.mayReadItems) continue;
    const row = rowById.get(idx);
    if (!row || (m.totalEmails === 0 && liveMailboxStatus(ctx.account.id, row.name)?.messages === 0)) continue;
    const folderFilter: Filter = specialized === true ? {} : specialized;
    const folderImap = specialized === true ? {} : compileFilter(folderFilter, compileOpts);
    targets.push({ idx, row, filter: folderFilter, imapFilter: folderImap });
  }

  // A folder whose HIGHESTMODSEQ hasn't moved since its last search, with
  // every hit's date in the SQLite cache, is answered without a connection.
  const fromCache = (t: ScanTarget): SortableHit[] | null => {
    // The key carries the UIDVALIDITY the LIST reported, so a recreated
    // folder never matches an entry of the old one.
    if (needsFetch) return null;
    const live = liveMailboxStatus(ctx.account.id, t.row.name);
    if (!live) return null;
    const uids = folderSearchHit(searchCacheKey(ctx.account.id, t.idx, live.uidValidity, t.filter), live);
    if (!uids) return null;
    const cachedRows = ctx.store.getEmailCacheRows(ctx.account.id, t.idx, live.uidValidity, uids);
    const found: SortableHit[] = [];
    for (const uid of uids) {
      const r = cachedRows.get(uid);
      if (!r || !(r.internaldate > 0)) return null;
      found.push({ mailboxIdx: t.idx, uidvalidity: live.uidValidity, uid, receivedAt: r.internaldate });
    }
    return found;
  };

  const scanFolder = async (t: ScanTarget): Promise<SortableHit[]> => {
    const { idx, row, filter: folderFilter, imapFilter } = t;
    // Taken before the SEARCH: a change that lands meanwhile makes the entry
    // look older than its result, so it's searched again, never served stale.
    const liveBefore = liveMailboxStatus(ctx.account.id, row.name);
    const scan = async (client: ImapFlow, wasOpen: boolean): Promise<SortableHit[]> => {
      const status =
        client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
      const uidvalidity = Number(
        (status as { uidValidity?: number | bigint } | null)?.uidValidity ?? row.uidvalidity,
      );

      const cacheKey = searchCacheKey(ctx.account.id, idx, uidvalidity, folderFilter);
      // Only a SEARCH that just ran vouches for the modseq read before it; a
      // searchCache hit may be older than that.
      const uids = await cachedSearch(client, ctx.store, ctx.account.id, cacheKey, () => searchUids(client, imapFilter), wasOpen, (found) => {
        if (liveBefore && liveBefore.uidValidity === uidvalidity) rememberFolderSearch(cacheKey, liveBefore, found);
      });
      if (uids.length === 0) return [];

      // Cross-folder merge needs receivedAt for every hit. Prefer the
      // cached internaldate (populated by the thread scan and Email/get) —
      // for warm accounts this drops the FETCH entirely. Sorts on other
      // properties still need the live envelope/size/flags FETCH.
      const meta = new Map<
        number,
        { size?: number; from?: string; to?: string; subject?: string; sentAt?: number; receivedAt?: number; flags?: Set<string> }
      >();
      let toFetch = uids;
      if (!needsFetch) {
        const cachedRows = ctx.store.getEmailCacheRows(ctx.account.id, idx, uidvalidity, uids);
        toFetch = [];
        for (const uid of uids) {
          const row = cachedRows.get(uid);
          if (row && row.internaldate > 0) meta.set(uid, { receivedAt: row.internaldate });
          else toFetch.push(uid);
        }
      }
      if (toFetch.length > 0) {
        const fetched = await fetchSortMetadata(client, toFetch, needsFetch);
        for (const [uid, m2] of fetched) meta.set(uid, m2);
        if (!needsFetch) {
          // Remember the dates so the next account-wide query is FETCH-free.
          const upserts: EmailCacheUpsert[] = [];
          for (const [uid, m2] of fetched) {
            if (m2.receivedAt) {
              upserts.push({
                accountId: ctx.account.id,
                mailboxId: idx,
                uidvalidity,
                uid,
                internaldate: m2.receivedAt,
              });
            }
          }
          ctx.store.upsertEmailCacheRows(upserts);
        }
      }
      return uids.map((uid) => ({ mailboxIdx: idx, uidvalidity, uid, ...meta.get(uid) }));
    };
    // Unit-test contexts are built without a pool; fall back to the
    // request's own connection, which reproduces the old serial walk.
    return (await readFolder(ctx, row.name, scan, ctx.pool ? null : ctx.client)) ?? [];
  };

  // A folder that can't be read fails the query: without it the answer would
  // look complete. Only one the server won't open is left out, such as one
  // deleted since the LIST or one whose files are broken.
  let failed = false;
  const perFolder = await mapWithConcurrency(targets, ACCOUNT_SCAN_CONCURRENCY, async (t) => {
    if (failed) return [];
    const cached = fromCache(t);
    if (cached) return cached;
    try {
      return await scanFolder(t);
    } catch (e) {
      failed = true;
      throw e;
    }
  });
  const hits: SortableHit[] = perFolder.flat();

  const effectiveSort: SortSpec[] = sort.length
    ? sort
    : [{ property: "receivedAt", isAscending: ascending }];
  hits.sort((a, b) => compareHits(a, b, effectiveSort));
  const orderedIds = hits.map((h) =>
    encodeEmailId({
      accountIdx: ctx.account.id,
      mailboxIdx: h.mailboxIdx,
      uidvalidity: h.uidvalidity,
      uid: h.uid,
    }),
  );
  return {
    ids: orderedIds,
    queryState: reportedEmailStateString(ctx),
  };
}

export async function emailGet(
  args: {
    accountId: string;
    ids: string[];
    properties?: string[] | null;
    fetchTextBodyValues?: boolean;
    fetchHTMLBodyValues?: boolean;
    fetchAllBodyValues?: boolean;
    maxBodyValueBytes?: number;
  },
  ctx: MailCtx,
): Promise<{ accountId: string; state: string; list: Record<string, unknown>[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  if (args.properties != null && !Array.isArray(args.properties)) {
    throw invalidArguments("properties must be an array or null");
  }
  const list: JmapEmail[] = [];
  const notFound: string[] = [];
  // If the client picked an explicit property set, skip the preview FETCH
  // unless `preview` was requested. This is the common path for header-only
  // list views and saves one IMAP round trip per Email/get page.
  const wantsPreview =
    args.properties == null || args.properties.includes("preview");
  // Only `headers` and `header:*` projections need the complete header block;
  // everything else (references, threading) is covered by the threading-field
  // subset, which is a fraction of the bytes on modern messages.
  const needsFullHeaders =
    args.properties?.some((p) => p === "headers" || p.startsWith("header:")) ?? false;
  const bodyOpts = {
    fetchTextBodyValues: args.fetchTextBodyValues,
    fetchHTMLBodyValues: args.fetchHTMLBodyValues,
    fetchAllBodyValues: args.fetchAllBodyValues,
    maxBodyValueBytes: args.maxBodyValueBytes,
    wantsPreview,
    needsFullHeaders,
  };

  // Group ids by mailbox so we can do one SELECT + one batched FETCH per
  // mailbox, instead of one per id. UI flows (open thread, open folder)
  // typically request many ids in the same mailbox.
  type Group = { mailboxIdx: number; entries: { id: string; uidvalidity: number; uid: number }[] };
  const groups = new Map<number, Group>();
  for (const id of args.ids) {
    let parts;
    try {
      parts = decodeEmailId(currentEmailId(ctx.store, ctx.account.id, id));
    } catch {
      notFound.push(id);
      continue;
    }
    let g = groups.get(parts.mailboxIdx);
    if (!g) {
      g = { mailboxIdx: parts.mailboxIdx, entries: [] };
      groups.set(parts.mailboxIdx, g);
    }
    g.entries.push({ id, uidvalidity: parts.uidvalidity, uid: parts.uid });
  }

  for (const group of groups.values()) {
    const mboxRow = ctx.store
      .prep(`SELECT * FROM mailbox WHERE id = ? AND account_id = ?`)
      .get(group.mailboxIdx, ctx.account.id) as
      | { id: number; name: string; uidvalidity: number; highest_modseq: number }
      | undefined;
    if (!mboxRow) {
      for (const e of group.entries) notFound.push(e.id);
      continue;
    }
    let entries = group.entries;
    const fetched = await withMailbox(ctx.client, mboxRow.name, async () => {
      entries = group.entries.filter((e) => {
        const same = isFolderOf(ctx.client, e.uidvalidity);
        if (!same) notFound.push(e.id);
        return same;
      });
      const uids = entries.map((e) => e.uid);
      // Use the live uidvalidity from the SELECTed mailbox so the response
      // ids round-trip with what Email/query returned. The cached value in
      // the mailbox row starts at 0 and is never refreshed by listMailboxes.
      const status = ctx.client.mailbox && typeof ctx.client.mailbox === "object" ? ctx.client.mailbox : null;
      const liveUv = Number(
        (status as { uidValidity?: number | bigint } | null)?.uidValidity ?? mboxRow.uidvalidity,
      );
      const mailboxArg = {
        ...mboxRow,
        uidvalidity: liveUv,
        account_id: ctx.account.id,
        parent_id: null,
        delim: "/",
        role: null,
        special_use: null,
        total: 0,
        unread: 0,
        subscribed: 0,
        last_seen: 0,
      } as never;
      const got = await fetchEmailsBatch(ctx.client, ctx.account, mailboxArg, uids, bodyOpts, ctx.store);
      const missing = uids.filter((uid) => !got.has(uid));
      if (missing.length === 0) return got;
      // A message appended moments ago, or through another connection, is
      // outside this session's view until the server syncs it.
      await ctx.client.noop();
      const retried = await fetchEmailsBatch(ctx.client, ctx.account, mailboxArg, missing, bodyOpts, ctx.store);
      for (const [uid, meta] of retried) got.set(uid, meta);
      return got;
    });
    for (const e of entries) {
      const meta = fetched.get(e.uid);
      if (meta) list.push({ ...meta, id: e.id });
      else notFound.push(e.id);
    }
  }
  const projected = list.map((e) => projectEmailForGet(e, args.properties ?? undefined));
  return {
    accountId: args.accountId,
    state: reportedEmailStateString(ctx),
    list: projected,
    notFound,
  };
}

// Build the response object for one Email/get hit. Honors the `properties`
// filter (RFC 8620 §5.1) and resolves `header:Foo[:asForm]` projections from
// the parsed header block we attached during fetch. Strips the internal
// `_headers` field unconditionally.
function projectEmailForGet(
  email: JmapEmail,
  properties: string[] | undefined,
): Record<string, unknown> {
  const headers = email._headers;
  // Default property set per RFC 8621 §4.2 Email/get if the client doesn't
  // pick one. We mirror the upstream test suite's expectations here — id is
  // always present; everything else is included by default.
  const defaultProps = [
    "id", "blobId", "threadId", "mailboxIds", "keywords", "size", "receivedAt",
    "messageId", "inReplyTo", "references", "sender", "from", "to", "cc",
    "bcc", "replyTo", "subject", "sentAt", "hasAttachment", "preview",
    "bodyStructure", "textBody", "htmlBody", "attachments", "bodyValues",
  ];
  const props = properties ?? defaultProps;
  const out: Record<string, unknown> = { id: email.id };
  for (const p of props) {
    if (p === "id") continue;
    if (p.startsWith("header:")) {
      out[p] = projectHeaderProp(headers, p);
      continue;
    }
    if (p === "headers") {
      out.headers = headersToEmailHeaders(headers);
      continue;
    }
    // Plain top-level property; copy through if we have it.
    if (Object.prototype.hasOwnProperty.call(email, p)) {
      out[p] = (email as unknown as Record<string, unknown>)[p];
    }
  }
  return out;
}

// Account-wide email state used by Email/get and Email/set. Bumped by Email/set
// (and by submission). Email/query's `queryState` is intentionally a different
// shape: it encodes (uidvalidity, modseq) of the queried mailbox so refresh
// can be cheaper than a full counter compare.
function accountEmailState(store: Store, accountId: number): string {
  return encodeEmailState({ uidvalidity: 0, modseq: store.getState(accountId, "email") });
}

// --- Email/set ------------------------------------------------------------

interface MailboxLookup {
  id: number;
  name: string;
  uidvalidity: number;
}

export interface EmailSetArgs {
  accountId: string;
  ifInState?: string | null;
  create?: Record<string, Record<string, unknown>> | null;
  update?: Record<string, Record<string, unknown>> | null;
  destroy?: string[] | null;
}

interface SetError {
  type: string;
  description?: string;
  properties?: string[];
}

export interface EmailSetResponse {
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, unknown> | null;
  notCreated: Record<string, SetError> | null;
  updated: Record<string, unknown | null> | null;
  notUpdated: Record<string, SetError> | null;
  destroyed: string[] | null;
  notDestroyed: Record<string, SetError> | null;
}

export async function emailSet(
  args: EmailSetArgs,
  ctx: MailCtx,
): Promise<EmailSetResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  return emailWriteTurns(ctx.account.id, () => emailSetInTurn(args, ctx));
}

async function emailSetInTurn(
  args: EmailSetArgs,
  ctx: MailCtx,
): Promise<EmailSetResponse> {
  const oldState = reportedEmailStateString(ctx);
  if (args.ifInState != null && args.ifInState !== accountEmailState(ctx.store, ctx.account.id)) {
    throw new JmapError("stateMismatch", "ifInState does not match current Email state");
  }

  const created: Record<string, unknown> = {};
  const notCreated: Record<string, SetError> = {};
  const updated: Record<string, unknown | null> = {};
  const notUpdated: Record<string, SetError> = {};
  const destroyed: string[] = [];
  const notDestroyed: Record<string, SetError> = {};

  const touchedMailboxes = new Set<number>();
  let foldersKnown = true;
  const changes: EmailChanges = { created: [], updated: [], destroyed: [], incomplete: false };

  for (const [cid, payload] of Object.entries(args.create ?? {})) {
    try {
      const res = await applyEmailCreate(payload as Record<string, unknown>, ctx);
      created[cid] = res;
      changes.created.push(res.id);
      try { touchedMailboxes.add(decodeEmailId(res.id).mailboxIdx); } catch { foldersKnown = false; }
    } catch (e) {
      notCreated[cid] = toSetError(e);
    }
  }

  await applyEmailUpdatesBatched(args.update ?? {}, ctx, { updated, notUpdated, touchedMailboxes, changes });
  await applyEmailDestroysBatched(args.destroy ?? [], ctx, { destroyed, notDestroyed, touchedMailboxes, changes });

  const mutated =
    Object.keys(created).length > 0 ||
    Object.keys(updated).length > 0 ||
    destroyed.length > 0 ||
    changes.incomplete;
  if (mutated) {
    invalidateSearchCacheForAccount(ctx.account.id);
    changeEmailState(ctx, () => {
      ctx.store.recordChanges(ctx.account.id, "email", changes);
      if (changes.incomplete) ctx.store.bumpState(ctx.account.id, "email");
    });
    // Adding, moving, deleting or changing Seen can affect folder counts
    // (totalEmails / unreadEmails). Record the affected folders so clients
    // can refresh their counts through Mailbox/changes. Fall back to a
    // state bump when the set of affected folders is incomplete.
    if (!foldersKnown || changes.incomplete) ctx.store.bumpState(ctx.account.id, "mailbox");
    else recordFolderUpdates(ctx.store, ctx.account.id, touchedMailboxes);
    // Refresh counts for just the folders this mutation touched (one STATUS
    // each) so the next Mailbox/get doesn't pay a full LIST+STATUS sweep.
    await refreshMailboxCounts(ctx.client, ctx.account, ctx.store, [...touchedMailboxes]).catch(() => {});
  }

  return {
    accountId: args.accountId,
    oldState,
    newState: reportedEmailStateString(ctx),
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
    updated: Object.keys(updated).length ? updated : null,
    notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
    destroyed: destroyed.length ? destroyed : null,
    notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
  };
}

function toSetError(e: unknown): SetError {
  if (e instanceof JmapError) return e.toMethodError() as SetError;
  return { type: "serverFail", description: (e as Error).message };
}

function lookupMailboxByIdx(
  store: Store,
  accountId: number,
  mailboxIdx: number,
): MailboxLookup | null {
  const row = store
    .prep(`SELECT id, name, uidvalidity FROM mailbox WHERE id = ? AND account_id = ?`)
    .get(mailboxIdx, accountId) as MailboxLookup | undefined;
  return row ?? null;
}

function lookupMailboxByEncodedId(
  store: Store,
  accountId: number,
  encodedId: string,
): MailboxLookup {
  let parts;
  try {
    parts = decodeMailboxId(encodedId);
  } catch {
    throw new JmapError("invalidProperties", `unknown mailboxId: ${encodedId}`, {
      properties: ["mailboxIds"],
    });
  }
  if (parts.accountIdx !== accountId) {
    throw new JmapError("invalidProperties", "mailboxId belongs to a different account", {
      properties: ["mailboxIds"],
    });
  }
  const row = lookupMailboxByIdx(store, accountId, parts.mailboxIdx);
  if (!row) {
    throw new JmapError("invalidProperties", `unknown mailboxId: ${encodedId}`, {
      properties: ["mailboxIds"],
    });
  }
  return row;
}

interface ResolvedPatch {
  // Full replacement for mailboxIds (the `mailboxIds: {...}` form). null = no change.
  mailboxFull: string[] | null;
  // Partial patch entries (`mailboxIds/X = true | null | false`).
  mailboxAdd: Set<string>;
  mailboxRemove: Set<string>;
  keywordSet: Record<string, true> | null; // full replacement; null = no change
  keywordAdd: Set<string>;
  keywordRemove: Set<string>;
  // Properties the client tried to write that the IMAP backend can't change
  // in place. We return these in the SetError if they were the *only* fields
  // in the patch — otherwise we ignore them silently and let the writable
  // parts succeed (clients often resubmit the whole Email object).
  rejectedProperties: string[];
}

// IMAP-mutable JMAP Email properties (RFC 8621 §4.1). Anything else in a
// patch is server-derived (id, blobId, size, …) or part of the RFC822
// envelope, which we can't rewrite without re-APPENDing.
const WRITABLE_KEYS = new Set(["mailboxIds", "keywords"]);

function resolvePatch(patch: Record<string, unknown>): ResolvedPatch {
  const out: ResolvedPatch = {
    mailboxFull: null,
    mailboxAdd: new Set(),
    mailboxRemove: new Set(),
    keywordSet: null,
    keywordAdd: new Set(),
    keywordRemove: new Set(),
    rejectedProperties: [],
  };
  for (const [k, v] of Object.entries(patch)) {
    if (k === "mailboxIds") {
      if (v === null || typeof v !== "object") {
        throw invalidArguments("mailboxIds must be an object");
      }
      out.mailboxFull = Object.keys(v as Record<string, unknown>).filter(
        (id) => (v as Record<string, unknown>)[id] === true,
      );
    } else if (k.startsWith("mailboxIds/")) {
      // A patch key is a JSON Pointer (RFC 8620 §5.3): a "/" inside the
      // member name arrives as "~1", a "~" as "~0".
      const id = unescapePointerToken(k.slice("mailboxIds/".length));
      if (v === true) out.mailboxAdd.add(id);
      else if (v === null || v === false) out.mailboxRemove.add(id);
    } else if (k === "keywords") {
      if (v === null || typeof v !== "object") {
        throw invalidArguments("keywords must be an object");
      }
      const set: Record<string, true> = {};
      for (const [kw, val] of Object.entries(v as Record<string, unknown>)) {
        if (val === true) set[kw] = true;
      }
      out.keywordSet = set;
    } else if (k.startsWith("keywords/")) {
      const kw = unescapePointerToken(k.slice("keywords/".length));
      if (v === true) out.keywordAdd.add(kw);
      else if (v === null || v === false) out.keywordRemove.add(kw);
    } else {
      const root = k.split("/")[0]!;
      if (!WRITABLE_KEYS.has(root)) out.rejectedProperties.push(k);
    }
  }
  return out;
}

// Compute the final set of mailbox ids the client wants the message to live in,
// given the patch and the current single-mailbox membership. Returns null if
// the patch did not touch mailboxIds.
function computeNewMailboxIds(
  resolved: ResolvedPatch,
  currentEncodedId: string,
): string[] | null {
  if (resolved.mailboxFull !== null) return resolved.mailboxFull;
  if (resolved.mailboxAdd.size === 0 && resolved.mailboxRemove.size === 0) return null;
  const next = new Set<string>([currentEncodedId]);
  for (const id of resolved.mailboxAdd) next.add(id);
  for (const id of resolved.mailboxRemove) next.delete(id);
  return [...next];
}

// Gmail files its own Sent copy. Only a draft being filed there can be
// discarded, and the proxy cannot edit the flags of that automatic copy.
export function filesDraftInSent(id: string, patch: Record<string, unknown>, ctx: MailCtx): boolean {
  const { mailboxIdx } = locateEmail(id, ctx);
  const accountIdx = ctx.account.id;
  const resolved = resolvePatch(patch);
  const target = computeNewMailboxIds(resolved, encodeMailboxId({ accountIdx, mailboxIdx }));
  if (target?.length !== 1) return false;
  let dest: { id: number };
  try {
    dest = lookupMailboxByEncodedId(ctx.store, accountIdx, target[0]!);
  } catch {
    return false;
  }
  const hasRole = ctx.store.prep("SELECT 1 FROM mailbox WHERE account_id=? AND id=? AND role=?");
  if (!hasRole.get(accountIdx, mailboxIdx, "drafts") || !hasRole.get(accountIdx, dest.id, "sent")) return false;
  if (
    (resolved.keywordSet && (!resolved.keywordSet.$seen || Object.keys(resolved.keywordSet).length !== 1)) ||
    [...resolved.keywordAdd].some((kw) => kw !== "$seen") ||
    [...resolved.keywordRemove].some((kw) => kw !== "$draft") ||
    resolved.rejectedProperties.length
  ) {
    throw invalidArguments("Cannot change properties on Gmail's automatic Sent copy");
  }
  return true;
}

// What an Email/set did, by the ids the messages have now.
interface EmailChanges {
  created: string[];
  updated: string[];
  destroyed: string[];
  /** There are messages whose id the server didn't tell, so clients must read the folder again. */
  incomplete: boolean;
}

interface UpdateOp {
  /** The id the client used. */
  id: string;
  /** The id the message has now (see movedEmails.ts). */
  currentId: string;
  uidvalidity: number;
  uid: number;
  srcMbox: MailboxLookup;
  resolved: ResolvedPatch;
  destMbox: MailboxLookup | null;
}

// Identical flag/move operations against the same source mailbox share one
// IMAP command: "mark 200 as read" is a single UID STORE instead of 200.
function updateOpSignature(op: UpdateOp): string {
  return JSON.stringify({
    set: op.resolved.keywordSet ? Object.keys(op.resolved.keywordSet).sort() : null,
    add: [...op.resolved.keywordAdd].sort(),
    rem: [...op.resolved.keywordRemove].sort(),
    dest: op.destMbox?.id ?? null,
  });
}

async function applyEmailUpdatesBatched(
  updates: Record<string, Record<string, unknown>>,
  ctx: MailCtx,
  out: {
    updated: Record<string, unknown | null>;
    notUpdated: Record<string, SetError>;
    touchedMailboxes: Set<number>;
    changes: EmailChanges;
  },
): Promise<void> {
  const groups = new Map<string, UpdateOp[]>();
  for (const [id, patch] of Object.entries(updates)) {
    // Per-id validation mirrors applyEmailUpdate; anything invalid fails just
    // that id, exactly as the sequential path did.
    try {
      const { currentId, ...parts } = locateEmail(id, ctx);
      const srcMbox = lookupMailboxByIdx(ctx.store, ctx.account.id, parts.mailboxIdx);
      if (!srcMbox) throw notFound();
      const resolved = resolvePatch(patch as Record<string, unknown>);
      const writableTouched =
        resolved.mailboxFull !== null ||
        resolved.mailboxAdd.size > 0 ||
        resolved.mailboxRemove.size > 0 ||
        resolved.keywordSet !== null ||
        resolved.keywordAdd.size > 0 ||
        resolved.keywordRemove.size > 0;
      if (!writableTouched && resolved.rejectedProperties.length > 0) {
        throw new JmapError(
          "invalidProperties",
          "the IMAP backend cannot edit these fields in place; only mailboxIds and keywords are mutable",
          { properties: resolved.rejectedProperties },
        );
      }
      const currentEncodedId = encodeMailboxId({
        accountIdx: ctx.account.id,
        mailboxIdx: srcMbox.id,
      });
      const newMailboxIds = computeNewMailboxIds(resolved, currentEncodedId);
      let destMbox: MailboxLookup | null = null;
      if (newMailboxIds !== null) {
        if (newMailboxIds.length === 0) {
          // Empty mailboxIds = removed from all mailboxes ⇒ destroy. Rare;
          // apply individually.
          try {
            await applyEmailDestroy(id, ctx);
          } catch (e) {
            if (e instanceof JmapError && e.type === "serverPartialFail") {
              out.touchedMailboxes.add(srcMbox.id);
              out.changes.incomplete = true;
            }
            throw e;
          }
          out.updated[id] = null;
          out.changes.destroyed.push(currentId);
          out.touchedMailboxes.add(srcMbox.id);
          continue;
        }
        if (newMailboxIds.length > 1) {
          throw new JmapError(
            "invalidProperties",
            "multi-mailbox membership is not supported by the IMAP backend",
            { properties: ["mailboxIds"] },
          );
        }
        const [first] = newMailboxIds;
        if (!first) throw invalidArguments("mailboxIds entry missing");
        const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, first);
        if (target.id !== srcMbox.id) destMbox = target;
      }
      const op: UpdateOp = { id, currentId, uidvalidity: parts.uidvalidity, uid: parts.uid, srcMbox, resolved, destMbox };
      const key = `${srcMbox.id}|${parts.uidvalidity}|${updateOpSignature(op)}`;
      const arr = groups.get(key) ?? [];
      arr.push(op);
      groups.set(key, arr);
    } catch (e) {
      out.notUpdated[id] = toSetError(e);
    }
  }

  const done = (op: UpdateOp, result: UpdateResult): void => {
    if (result.gone.has(op.uid)) {
      out.notUpdated[op.id] = toSetError(notFound());
      return;
    }
    out.updated[op.id] = null;
    out.touchedMailboxes.add(op.srcMbox.id);
    if (!op.destMbox) {
      out.changes.updated.push(op.currentId);
      return;
    }
    out.touchedMailboxes.add(op.destMbox.id);
    out.changes.destroyed.push(op.currentId);
    const newId = result.newIds.get(op.uid);
    if (newId) out.changes.created.push(newId);
    else out.changes.incomplete = true;
  };

  for (const ops of groups.values()) {
    let flagsWritten = false;
    let moveAttempted = false;
    const hooks = {
      wrote: () => { flagsWritten = true; },
      onMove: () => { moveAttempted = true; },
    };
    const failed = (op: UpdateOp, err: unknown, copied = false) => {
      if (flagsWritten || copied) {
        out.touchedMailboxes.add(op.srcMbox.id);
        if (op.destMbox) out.touchedMailboxes.add(op.destMbox.id);
        out.changes.incomplete = true;
        out.notUpdated[op.id] = {
          type: "serverPartialFail",
          description:
            copied && err instanceof Error
              ? err.message
              : "Flags changed before the operation failed. Refresh the folder.",
        };
      } else {
        out.notUpdated[op.id] = toSetError(err);
      }
    };
    try {
      const result = await runUpdate(ops, ctx, hooks);
      for (const op of ops) done(op, result);
    } catch (err) {
      const { srcMbox, destMbox } = ops[0]!;
      // Said of the folder, so it holds for every message, and nothing moved yet.
      const forAll = err instanceof JmapError && err.type !== "serverFail";
      // Without the MOVE extension a move is a copy and then a delete. When
      // the delete was refused the copies are there, and a retry would add more.
      // A connection lost during a move leaves open whether it was done.
      const lost = ctx.client.usable === false;
      const partial = err instanceof JmapError && err.type === "serverPartialFail";
      const copied = destMbox !== null && moveAttempted && !forAll && (lost || !hasImapCapability(ctx.client, "MOVE"));
      if (forAll || copied || flagsWritten || lost || ops.length === 1) {
        for (const op of ops) failed(op, err, copied);
        if (copied || partial) {
          out.touchedMailboxes.add(srcMbox.id);
          if (destMbox) out.touchedMailboxes.add(destMbox.id);
          out.changes.incomplete = true;
        }
        continue;
      }
      // The batched command failed as a unit — retry each id individually so
      // per-id success/error reporting stays exact.
      let connectionLost: JmapError | null = null;
      for (const op of ops) {
        if (connectionLost !== null) {
          out.notUpdated[op.id] = toSetError(connectionLost);
          continue;
        }
        flagsWritten = false;
        moveAttempted = false;
        try {
          const result = await runUpdate([op], ctx, hooks);
          if (destMbox && result.gone.has(op.uid)) {
            // A MOVE that failed may have moved some of its messages.
            out.touchedMailboxes.add(srcMbox.id).add(destMbox.id);
            out.changes.incomplete = true;
          }
          done(op, result);
        } catch (e) {
          const opPartial = e instanceof JmapError && e.type === "serverPartialFail";
          const opCopied = destMbox !== null && moveAttempted && ctx.client.usable === false;
          failed(op, e, opCopied);
          if (opPartial) {
            out.touchedMailboxes.add(srcMbox.id);
            if (destMbox) out.touchedMailboxes.add(destMbox.id);
            out.changes.incomplete = true;
          }
          if (ctx.client.usable === false) {
            connectionLost = new JmapError("serverFail", "the connection to the mail server was lost");
          }
        }
      }
    }
  }
}

interface UpdateResult {
  /** UIDs the source folder no longer holds. */
  gone: Set<number>;
  /** After a move: the new email id by old UID, where the server told it (UIDPLUS) or the message was found. */
  newIds: Map<number, string>;
}

/**
 * The UIDs of `uids` the open folder doesn't hold. A STORE or MOVE on them is
 * answered with OK. `synced` says the folder was opened just now: in one that
 * was open before, the server still lists what another client has deleted.
 */
async function missingUids(client: ImapFlow, uids: number[], synced: boolean): Promise<Set<number>> {
  if (!synced) await client.noop();
  const missing = new Set(uids);
  const look = async () => {
    for (const set of uidSets(missing)) {
      const found = await client.search({ uid: set }, { uid: true });
      if (!Array.isArray(found)) throw new JmapError("serverFail", "the mail server could not look the message up");
      for (const uid of found) missing.delete(uid);
    }
  };
  await look();
  if (missing.size > 0) {
    // A message that arrived moments ago is outside this session's view until
    // the server syncs it.
    await client.noop();
    await look();
  }
  return missing;
}

function boundedUidRanges(uids: number[]): (number[] | string)[] {
  return uids.join(",").length > 4000 ? uidSets(uids) : [uids];
}

/**
 * Changes keywords in the open folder and fails when they aren't stored.
 * imapflow answers false when the server refused the STORE, and leaves out
 * flags the folder doesn't keep (PERMANENTFLAGS) without a word. With a move
 * those are left out here too: "mark as spam" files the message in Junk also
 * where the folder can't keep $junk. imapflow compares flags with their case,
 * so each goes out as the folder spells it.
 */
async function storeFlags(
  client: ImapFlow,
  action: "set" | "add" | "remove",
  uids: number[],
  keywords: string[],
  moving: boolean,
  wrote?: () => void,
): Promise<void> {
  let flags = keywords.map(keywordToFlag);
  const folder = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
  if ((action !== "remove" || moving) && folder?.permanentFlags && !folder.permanentFlags.has("\\*")) {
    const kept = new Map([...folder.permanentFlags].map((f) => [f.toLowerCase(), f]));
    flags = flags.map((f) => kept.get(f.toLowerCase()) ?? f);
    const refused = flags.filter((f) => !kept.has(f.toLowerCase()));
    if (refused.length > 0) {
      if (!moving) {
        throw new JmapError("invalidProperties", `this folder doesn't keep these flags: ${refused.join(", ")}`, {
          properties: ["keywords"],
        });
      }
      flags = flags.filter((f) => !refused.includes(f));
      // Setting none still clears the flags the message has.
      if (flags.length === 0 && action !== "set") return;
    }
  }
  for (const range of boundedUidRanges(uids)) {
    const stored =
      action === "set"
        ? await client.messageFlagsSet(range, flags, { uid: true })
        : action === "add"
          ? await client.messageFlagsAdd(range, flags, { uid: true })
          : await client.messageFlagsRemove(range, flags, { uid: true });
    if (stored) {
      wrote?.();
      continue;
    }
    if (folder?.readOnly) throw new JmapError("forbidden", "this folder is read-only");
    if (client.usable === false) {
      throw new JmapError(
        "serverPartialFail",
        "the connection to the mail server was lost while changing flags; refresh the folder",
      );
    }
    throw new JmapError("serverFail", "the mail server refused to change the message's flags");
  }
}

/** Runs one flag change and move, the same for all `ops`, which are in the same folder and of one UIDVALIDITY. */
async function runUpdate(
  ops: Omit<UpdateOp, "id">[],
  ctx: MailCtx,
  hooks?: { wrote?: () => void; onMove?: () => void },
): Promise<UpdateResult> {
  const { srcMbox, uidvalidity, resolved, destMbox } = ops[0]!;
  const idIn = (folder: MailboxLookup, validity: number, uid: number) =>
    encodeEmailId({ accountIdx: ctx.account.id, mailboxIdx: folder.id, uidvalidity: validity, uid });
  const newIds = new Map<number, string>();
  let trace: MoveTrace | null = null;
  const wasOpen = isOpen(ctx.client, srcMbox.name);
  const gone = await withMailbox(ctx.client, srcMbox.name, async () => {
    if (!isFolderOf(ctx.client, uidvalidity)) throw notFound();
    const gone = await missingUids(ctx.client, ops.map((o) => o.uid), !wasOpen);
    const uids = ops.map((o) => o.uid).filter((uid) => !gone.has(uid));
    if (uids.length === 0) return gone;
    // Flag changes precede the move: after MOVE the source UIDs are gone.
    const moving = destMbox !== null;
    if (resolved.keywordSet !== null) {
      await storeFlags(ctx.client, "set", uids, Object.keys(resolved.keywordSet), moving, hooks?.wrote);
    } else {
      if (resolved.keywordAdd.size > 0) await storeFlags(ctx.client, "add", uids, [...resolved.keywordAdd], moving, hooks?.wrote);
      if (resolved.keywordRemove.size > 0) await storeFlags(ctx.client, "remove", uids, [...resolved.keywordRemove], moving, hooks?.wrote);
    }
    if (destMbox) {
      if (!hasImapCapability(ctx.client, "UIDPLUS")) {
        trace = await traceBeforeMove(ctx.client, uids, destMbox.name).catch(() => null);
      }
      let movedAny = false;
      for (const range of boundedUidRanges(uids)) {
        hooks?.onMove?.();
        const moved = await ctx.client.messageMove(range, destMbox.name, { uid: true });
        if (!moved) {
          if (movedAny) {
            throw new JmapError(
              "serverPartialFail",
              `Some messages were moved to "${destMbox.name}" before the operation failed. Refresh the folder.`,
            );
          }
          throw new JmapError(
            "serverFail",
            ctx.client.usable === false
              ? `the connection to the mail server was lost during the move to "${destMbox.name}"; the message may have been moved`
              : !hasImapCapability(ctx.client, "MOVE")
                ? `Move to "${destMbox.name}" could not be finished; a copy may already be in "${destMbox.name}". Refresh the folder before retrying.`
                : `MOVE to "${destMbox.name}" failed`,
          );
        }
        movedAny = true;
        const movedValidity = moved.uidValidity != null ? Number(moved.uidValidity) : 0;
        if (movedValidity > 0) {
          for (const [uid, newUid] of moved.uidMap ?? []) {
            if (newUid > 0) newIds.set(uid, idIn(destMbox, movedValidity, newUid));
          }
        }
      }
      noteOwnChange(ctx.account.id, destMbox.name, uids.length);
      noteOwnRemoval(ctx.account.id, srcMbox.name);
    }
    return gone;
  });
  if (destMbox) {
    if (trace && newIds.size === 0) {
      // The move is done, so what fails here only leaves the new ids unknown.
      const found = await findMoved(ctx.client, destMbox.name, trace).catch(() => new Map<number, number>());
      for (const [uid, newUid] of found) newIds.set(uid, idIn(destMbox, (trace as MoveTrace).uidValidity, newUid));
    }
    // Source rows are gone; the copies in destMbox have new UIDs that the
    // next scan / Email/get will cache under their own ids.
    ctx.store.deleteEmailCacheUids(ctx.account.id, srcMbox.id, ops.map((o) => o.uid));
    const moved = ops.filter((o) => !gone.has(o.uid));
    rememberMoves(ctx.store, ctx.account.id, new Map(moved.map((o) => [o.currentId, newIds.get(o.uid) ?? null])));
  }
  return { gone, newIds };
}

async function applyEmailDestroysBatched(
  ids: string[],
  ctx: MailCtx,
  out: {
    destroyed: string[];
    notDestroyed: Record<string, SetError>;
    touchedMailboxes: Set<number>;
    changes: EmailChanges;
  },
): Promise<void> {
  const groups = new Map<string, { mbox: MailboxLookup; uidvalidity: number; entries: { id: string; currentId: string; uid: number }[] }>();
  for (const id of ids) {
    try {
      const { currentId, ...parts } = locateEmail(id, ctx);
      const mbox = lookupMailboxByIdx(ctx.store, ctx.account.id, parts.mailboxIdx);
      if (!mbox) throw notFound();
      const key = `${mbox.id}|${parts.uidvalidity}`;
      let g = groups.get(key);
      if (!g) {
        g = { mbox, uidvalidity: parts.uidvalidity, entries: [] };
        groups.set(key, g);
      }
      g.entries.push({ id, currentId, uid: parts.uid });
    } catch (e) {
      out.notDestroyed[id] = toSetError(e);
    }
  }
  for (const g of groups.values()) {
    const uids = g.entries.map((e) => e.uid);
    try {
      await withMailbox(ctx.client, g.mbox.name, async () => {
        if (!isFolderOf(ctx.client, g.uidvalidity)) throw notFound();
        await deleteMessages(ctx.client, uids);
        noteOwnRemoval(ctx.account.id, g.mbox.name);
      });
      ctx.store.deleteEmailCacheUids(ctx.account.id, g.mbox.id, uids);
      for (const e of g.entries) {
        out.destroyed.push(e.id);
        out.changes.destroyed.push(e.currentId);
      }
      out.touchedMailboxes.add(g.mbox.id);
    } catch (err) {
      const forAll = err instanceof JmapError && err.type !== "serverFail";
      const lost = ctx.client.usable === false;
      const partial = lost || (err instanceof JmapError && err.type === "serverPartialFail");
      if (forAll || lost || g.entries.length === 1) {
        if (partial) {
          ctx.store.deleteEmailCacheUids(ctx.account.id, g.mbox.id, uids);
          out.touchedMailboxes.add(g.mbox.id);
          out.changes.incomplete = true;
        }
        for (const e of g.entries) {
          out.notDestroyed[e.id] =
            lost && !(err instanceof JmapError && err.type === "serverPartialFail")
              ? {
                  type: "serverPartialFail",
                  description:
                    err instanceof Error
                      ? err.message
                      : "the connection to the mail server was lost while deleting the message; refresh the folder",
                }
              : toSetError(err);
        }
        continue;
      }
      let connectionLost: JmapError | null = null;
      for (const e of g.entries) {
        if (connectionLost !== null) {
          out.notDestroyed[e.id] = toSetError(connectionLost);
          continue;
        }
        try {
          await applyEmailDestroy(e.id, ctx);
          out.destroyed.push(e.id);
          out.changes.destroyed.push(e.currentId);
          out.touchedMailboxes.add(g.mbox.id);
        } catch (inner) {
          if (ctx.client.usable === false) {
            connectionLost =
              inner instanceof JmapError && inner.type === "serverPartialFail"
                ? inner
                : new JmapError(
                    "serverPartialFail",
                    inner instanceof Error
                      ? inner.message
                      : "the connection to the mail server was lost while deleting the message; refresh the folder",
                  );
            ctx.store.deleteEmailCacheUids(ctx.account.id, g.mbox.id, uids);
            out.touchedMailboxes.add(g.mbox.id);
            out.changes.incomplete = true;
            out.notDestroyed[e.id] = toSetError(connectionLost);
          } else {
            out.notDestroyed[e.id] = toSetError(inner);
          }
        }
      }
    }
  }
}

/** Answers with the folders it changed, for refreshMailboxCounts. */
export async function applyEmailUpdate(
  id: string,
  patch: Record<string, unknown>,
  ctx: MailCtx,
  hooks?: { onMove?: () => void; moved?: (from: string, to: string) => void },
): Promise<number[]> {
  const { currentId, ...parts } = locateEmail(id, ctx);

  const srcMbox = lookupMailboxByIdx(ctx.store, ctx.account.id, parts.mailboxIdx);
  if (!srcMbox) throw notFound();

  const resolved = resolvePatch(patch);
  // If every key in the patch was a non-writable JMAP Email property (subject,
  // from, headers/*, ...), there's nothing for us to do — but silently
  // succeeding would lie to the client. Surface invalidProperties.
  const writableTouched =
    resolved.mailboxFull !== null ||
    resolved.mailboxAdd.size > 0 ||
    resolved.mailboxRemove.size > 0 ||
    resolved.keywordSet !== null ||
    resolved.keywordAdd.size > 0 ||
    resolved.keywordRemove.size > 0;
  if (!writableTouched && resolved.rejectedProperties.length > 0) {
    throw new JmapError(
      "invalidProperties",
      "the IMAP backend cannot edit these fields in place; only mailboxIds and keywords are mutable",
      { properties: resolved.rejectedProperties },
    );
  }

  const currentEncodedId = encodeMailboxId({
    accountIdx: ctx.account.id,
    mailboxIdx: srcMbox.id,
  });
  const newMailboxIds = computeNewMailboxIds(resolved, currentEncodedId);

  // Resolve mailbox move target (we only support single-mailbox membership).
  let destMbox: MailboxLookup | null = null;
  if (newMailboxIds !== null) {
    if (newMailboxIds.length === 0) {
      // Empty mailboxIds = email removed from all mailboxes ⇒ destroy.
      return [await applyEmailDestroy(id, ctx)];
    }
    if (newMailboxIds.length > 1) {
      throw new JmapError(
        "invalidProperties",
        "multi-mailbox membership is not supported by the IMAP backend",
        { properties: ["mailboxIds"] },
      );
    }
    const [first] = newMailboxIds;
    if (!first) throw invalidArguments("mailboxIds entry missing");
    const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, first);
    if (target.id !== srcMbox.id) destMbox = target;
  }

  let flagsWritten = false;
  let moveAttempted = false;
  let gone: Set<number>;
  let newIds: Map<number, string>;
  try {
    ({ gone, newIds } = await runUpdate(
      [{ currentId, uidvalidity: parts.uidvalidity, uid: parts.uid, srcMbox, resolved, destMbox }],
      ctx,
      {
        wrote: () => { flagsWritten = true; },
        onMove: () => {
          moveAttempted = true;
          hooks?.onMove?.();
        },
      },
    ));
  } catch (err) {
    const forAll = err instanceof JmapError && err.type !== "serverFail";
    const lost = moveAttempted && ctx.client.usable === false;
    const copied = destMbox !== null && moveAttempted && !forAll && (lost || !hasImapCapability(ctx.client, "MOVE"));
    if (flagsWritten || copied) {
      throw new JmapError(
        "serverPartialFail",
        copied && err instanceof Error
          ? err.message
          : "Flags changed before the operation failed. Refresh the folder.",
      );
    }
    throw err;
  }
  if (gone.has(parts.uid)) throw notFound();
  const movedTo = newIds.get(parts.uid);
  if (destMbox && movedTo) hooks?.moved?.(currentId, movedTo);
  return [srcMbox.id, ...(destMbox ? [destMbox.id] : [])];
}

/**
 * Each blob buildRfc822 writes for a create, with the number of parts that
 * carry it. Like buildRfc822, `attachments` is read only without a
 * `bodyStructure`.
 */
function referencedBlobIds(create: JmapEmailCreate): Map<string, number> {
  const out = new Map<string, number>();
  const walk = (p: BodyStructurePart): void => {
    if (p.blobId) out.set(p.blobId, (out.get(p.blobId) ?? 0) + 1);
    p.subParts?.forEach(walk);
  };
  if (create.bodyStructure) walk(create.bodyStructure);
  else for (const list of [create.textBody, create.htmlBody, create.attachments]) list?.forEach(walk);
  return out;
}

function threadIdFromRaw(raw: Buffer, fallbackEmailId: string): string {
  return computeThreadIdFromHeaders(parseHeaderBlock(headerBlockOf(raw))) ?? fallbackEmailId;
}

interface CreatedEmailResult {
  id: string;
  blobId: string;
  threadId: string;
  size: number;
}

/**
 * Captures UIDNEXT and UIDVALIDITY before an APPEND or COPY on servers without
 * UIDPLUS, so only messages arriving after this fence are inspected.
 */
async function beforeStore(ctx: MailCtx, folder: MailboxLookup) {
  if (hasImapCapability(ctx.client, "UIDPLUS") || typeof ctx.client.status !== "function") return null;
  if (isOpen(ctx.client, folder.name) && typeof ctx.client.noop === "function") {
    await ctx.client.noop().catch(() => {});
  }
  const s = await ctx.client.status(folder.name, { uidNext: true, uidValidity: true }).catch(() => null);
  if (!s || !s.uidNext || !s.uidValidity) return null;
  return { first: s.uidNext, validity: Number(s.uidValidity) };
}

function reconcileStore(ctx: MailCtx): never {
  invalidateSearchCacheForAccount(ctx.account.id);
  changeEmailState(ctx, () => ctx.store.bumpState(ctx.account.id, "email"));
  ctx.store.bumpState(ctx.account.id, "mailbox");
  throw new JmapError("serverPartialFail", "Mail may have been stored. Refresh the folder before retrying.");
}

// Only a unique byte-for-byte match among UIDs at or after the pre-store fence
// identifies the stored mail. Sizes are checked first so unrelated large
// messages arriving concurrently are never downloaded.
async function identifyStore(
  ctx: MailCtx,
  folder: MailboxLookup,
  fence: Awaited<ReturnType<typeof beforeStore>>,
  raw: Buffer,
): Promise<{ uid: number; uidvalidity: number }> {
  if (!fence) return reconcileStore(ctx);
  const uid = await withMailbox(ctx.client, folder.name, async () => {
    await ctx.client.noop();
    const box = ctx.client.mailbox;
    if (!box || Number(box.uidValidity) !== fence.validity) return null;
    const candidates: number[] = [];
    for await (const m of ctx.client.fetch(`${fence.first}:*`, { uid: true, size: true }, { uid: true })) {
      if (m.uid >= fence.first && m.size === raw.length) candidates.push(m.uid);
    }
    if (candidates.length === 0) return null;
    let match: number | null = null;
    let ambiguous = false;
    for await (const m of fetchByUid(ctx.client, candidates, {
      uid: true,
      source: { start: 0, maxLength: raw.length + 1 },
    })) {
      if (!m.source) {
        ambiguous = true;
        continue;
      }
      if (!m.source.equals(raw)) continue;
      if (match !== null) ambiguous = true;
      match = m.uid;
    }
    return ambiguous ? null : match;
  }).catch(() => null);
  if (!uid) return reconcileStore(ctx);
  return { uid, uidvalidity: fence.validity };
}

/** Stores a message in a folder and returns the email id it got. */
async function appendMessage(
  ctx: MailCtx,
  folder: MailboxLookup,
  raw: Buffer,
  flags: string[],
  idate: Date | undefined,
): Promise<string> {
  const fence = await beforeStore(ctx, folder);
  let res;
  try {
    res = await ctx.client.append(folder.name, raw, flags.length ? flags : undefined, idate);
  } catch (e) {
    if (ctx.client.usable === false) reconcileStore(ctx);
    // Why it was refused says what to do about it: a quota, a size, a mail with NUL bytes.
    const { responseStatus, responseText } = e as { responseStatus?: string; responseText?: string };
    if (responseStatus !== "NO" || !responseText) throw e;
    throw new JmapError("serverFail", `the mail server refused to store the message: ${responseText}`);
  }
  if (!res) {
    if (ctx.client.usable === false) reconcileStore(ctx);
    throw new JmapError("serverFail", `APPEND to "${folder.name}" failed`);
  }
  noteOwnChange(ctx.account.id, folder.name, 1);
  // With a UID but no UIDVALIDITY the server didn't name it: imapflow took
  // the last message of the folder, which another delivery can be.
  const stored =
    res.uid != null && res.uid > 0 && res.uidValidity != null && Number(res.uidValidity) > 0
      ? { uid: res.uid, uidvalidity: Number(res.uidValidity) }
      : await identifyStore(ctx, folder, fence, raw);
  return encodeEmailId({ accountIdx: ctx.account.id, mailboxIdx: folder.id, ...stored });
}

function parseOptionalDate(value: unknown, property: string): Date | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new JmapError("invalidProperties", `${property} must be a string`, { properties: [property] });
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new JmapError("invalidProperties", `${property} is not a valid date`, { properties: [property] });
  }
  return date;
}

async function applyEmailCreate(
  payload: Record<string, unknown>,
  ctx: MailCtx,
): Promise<CreatedEmailResult> {
  // Resolve target mailbox (single-membership only).
  const mailboxIds = payload.mailboxIds;
  if (!mailboxIds || typeof mailboxIds !== "object") {
    throw new JmapError("invalidProperties", "mailboxIds is required", {
      properties: ["mailboxIds"],
    });
  }
  const ids = Object.entries(mailboxIds as Record<string, unknown>)
    .filter(([, v]) => v === true)
    .map(([k]) => k);
  if (ids.length === 0) {
    throw new JmapError("invalidProperties", "mailboxIds must contain at least one entry", {
      properties: ["mailboxIds"],
    });
  }
  if (ids.length > 1) {
    throw new JmapError("invalidProperties", "multi-mailbox membership is not supported", {
      properties: ["mailboxIds"],
    });
  }
  const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, ids[0]!);

  const keywords = (payload.keywords ?? {}) as Record<string, unknown>;
  const flags: string[] = [];
  for (const [kw, v] of Object.entries(keywords)) {
    if (v === true) {
      try {
        flags.push(keywordToFlag(kw));
      } catch (e) {
        throw new JmapError("invalidProperties", (e as Error).message, {
          properties: ["keywords"],
        });
      }
    }
  }

  // Before any blob is read: blobIds, bodyValues and dates must be valid.
  checkEmailCreate(payload);
  const idate = parseOptionalDate(payload.receivedAt, "receivedAt");
  const headers = [...((payload as JmapEmailCreate).headers ?? []), ...headerProperties(payload as Record<string, unknown>)];

  // buildRfc822 looks blobs up synchronously, so load them first. Besides
  // uploads these can be parts of existing mail: a re-opened draft or a
  // forward references its attachments by their part blobIds.
  const blobs = new Map<string, { body: Buffer; ctype: string }>();
  let total = 0;
  for (const [blobId, parts] of referencedBlobIds(payload as JmapEmailCreate)) {
    // No more of a mail part is fetched than still fits, plus the one byte
    // that shows it does not.
    const blob = await readBlob(blobId, ctx, MAX_SIZE_ATTACHMENTS_PER_EMAIL - total);
    if (!blob) continue;
    // A blob named by several parts is written into the message once per part.
    total += blob.body.length * parts;
    if (total > MAX_SIZE_ATTACHMENTS_PER_EMAIL) {
      throw new JmapError("tooLarge", `attachments exceed ${MAX_SIZE_ATTACHMENTS_PER_EMAIL} octets`);
    }
    blobs.set(blobId, blob);
  }

  let mime: Buffer;
  try {
    mime = await buildRfc822(
      { ...payload, headers },
      ctx.account.host || "localhost",
      (blobId) => blobs.get(blobId) ?? null,
    );
  } catch (e) {
    // RFC 8621 §4.6: a part referencing an unknown blob fails the create.
    if (e instanceof MissingBlobError) {
      throw new JmapError("blobNotFound", e.message, { notFound: [e.blobId] });
    }
    throw e;
  }

  const emailId = await appendMessage(ctx, target, mime, flags, idate);
  return {
    id: emailId,
    blobId: encodeBlobId(emailId),
    threadId: threadIdFromRaw(mime, emailId),
    size: mime.length,
  };
}

// imapflow answers false both when the server refused the STORE or EXPUNGE and
// when the folder is empty, where the messages are gone already.
async function deleteMessages(client: ImapFlow, uids: number[]): Promise<void> {
  let deletedAny = false;
  for (const range of boundedUidRanges(uids)) {
    const deleted = await client.messageDelete(range, { uid: true });
    const folder = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
    const exists = folder ? folder.exists : null;
    if (deleted === false && exists !== 0) {
      if (folder?.readOnly) throw new JmapError("forbidden", "this folder is read-only");
      if (client.usable === false) {
        throw new JmapError(
          "serverPartialFail",
          "the connection to the mail server was lost while deleting the message; refresh the folder",
        );
      }
      if (deletedAny) {
        throw new JmapError(
          "serverPartialFail",
          "Some messages were deleted before the mail server refused the rest. Refresh the folder.",
        );
      }
      throw new JmapError("serverFail", "the mail server refused to delete the message");
    }
    deletedAny = true;
  }
}

/** Answers with the folder it was in. */
async function applyEmailDestroy(
  id: string,
  ctx: MailCtx,
): Promise<number> {
  const parts = locateEmail(id, ctx);
  const mbox = lookupMailboxByIdx(ctx.store, ctx.account.id, parts.mailboxIdx);
  if (!mbox) throw notFound();
  try {
    await withMailbox(ctx.client, mbox.name, async () => {
      if (!isFolderOf(ctx.client, parts.uidvalidity)) throw notFound();
      await deleteMessages(ctx.client, [parts.uid]);
      noteOwnRemoval(ctx.account.id, mbox.name);
    });
  } catch (e) {
    if (ctx.client.usable === false || (e instanceof JmapError && e.type === "serverPartialFail")) {
      ctx.store.deleteEmailCacheUids(ctx.account.id, mbox.id, [parts.uid]);
    }
    throw e;
  }
  ctx.store.deleteEmailCacheUids(ctx.account.id, mbox.id, [parts.uid]);
  return mbox.id;
}

/** Where the message with this id is now, also when it was moved since the client learned the id. */
function locateEmail(id: string, ctx: MailCtx): EmailIdParts & { currentId: string } {
  const currentId = currentEmailId(ctx.store, ctx.account.id, id);
  let parts;
  try {
    parts = decodeEmailId(currentId);
  } catch {
    throw notFound();
  }
  if (parts.accountIdx !== ctx.account.id) throw notFound();
  return { ...parts, currentId };
}

// Distinct mailbox indexes referenced by a set of email ids; undecodable ids
// are skipped (they can't correspond to a folder we track anyway).
function mailboxIdxsOf(emailIds: string[]): number[] {
  const out = new Set<number>();
  for (const id of emailIds) {
    try {
      out.add(decodeEmailId(id).mailboxIdx);
    } catch { /* opaque id */ }
  }
  return [...out];
}

// --- Email/parse, Email/import --------------------------------------------

interface ParsedEmail {
  // RFC 8621 §4.10 mandates these as null for not-stored emails.
  id: null;
  threadId: null;
  mailboxIds: null;
  keywords: null;
  blobId: string;
  size: number;
  receivedAt: string | null;
  messageId: string[] | null;
  inReplyTo: string[] | null;
  references: string[] | null;
  from: { name: string | null; email: string }[] | null;
  to: { name: string | null; email: string }[] | null;
  cc: { name: string | null; email: string }[] | null;
  bcc: { name: string | null; email: string }[] | null;
  replyTo: { name: string | null; email: string }[] | null;
  subject: string | null;
  sentAt: string | null;
  textBody: { partId: string; type: string }[] | null;
  htmlBody: { partId: string; type: string }[] | null;
  bodyValues: Record<string, { value: string; isEncodingProblem: false; isTruncated: false }> | null;
  hasAttachment: boolean;
  attachments?: ParsedAttachment[];
  preview?: string;
  headers?: { name: string; value: string }[];
}

interface ParsedAttachment {
  partId: string;
  /** Null when the account's upload storage has no room for the part. */
  blobId: string | null;
  size: number;
  name: string | null;
  type: string;
  charset: null;
  disposition: string | null;
  cid: string | null;
  language: null;
  location: null;
}

// As much of a body as a preview is made from.
const PREVIEW_SOURCE_CHARS = 20_000;

/**
 * Stores part `partId` of the upload `blobId` as an upload of its own, so it
 * can be downloaded and attached like one, and answers its blobId; null when
 * that would exceed the account's upload storage. Its id follows from the
 * two, so a message parsed again takes no more room.
 */
function storeUploadPart(
  ctx: { account: AccountRow; store: Store; maxUploadStorage: number },
  blobId: string,
  partId: string,
  part: { type: string; body: Buffer },
): string | null {
  const id = `${blobId}-${partId}`;
  if (ctx.store.getUpload(id, ctx.account.id)) return id;
  if (ctx.store.uploadBytes(ctx.account.id) + part.body.length > ctx.maxUploadStorage) return null;
  ctx.store.putUpload({ id, accountId: ctx.account.id, ctype: part.type, body: part.body });
  return id;
}

/** The header block at the start of a raw message. */
function headerBlockOf(raw: Buffer): Buffer {
  const ends = [raw.indexOf("\r\n\r\n"), raw.indexOf("\n\n")].filter((i) => i >= 0);
  return ends.length ? raw.subarray(0, Math.min(...ends)) : raw;
}

// Email/parse: turn a previously-uploaded RFC822 blob into a JMAP Email
// projection. Useful for the "preview a forwarded message" flow before
// importing it into a mailbox. We use mailparser (already a dep), which also
// handles QP/base64 transfer encoding for body parts internally.
export async function emailParse(
  args: { accountId: string; blobIds: string[]; properties?: string[] | null },
  ctx: { account: AccountRow; store: Store; maxUploadStorage: number },
): Promise<{ accountId: string; parsed: Record<string, ParsedEmail>; notParsable: string[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const { simpleParser } = await import("mailparser");
  const parsed: Record<string, ParsedEmail> = {};
  const notFound: string[] = [];
  const notParsable: string[] = [];
  const wants = (property: string) => args.properties == null || args.properties.includes(property);
  for (const blobId of args.blobIds ?? []) {
    if (!blobId.startsWith("U")) {
      notFound.push(blobId);
      continue;
    }
    const upload = ctx.store.getUpload(blobId, ctx.account.id);
    if (!upload) {
      notFound.push(blobId);
      continue;
    }
    try {
      // Without the text-to-HTML step (it linkifies the text, which costs far
      // more than the size of the text). Email/parse returns `text` and
      // `html`, not mailparser's `textAsHtml`. The `cid:` links stay as they
      // are: they name parts listed in `attachments`.
      const m = await simpleParser(upload.body, { skipTextToHtml: true, keepCidLinks: true });
      const collect = (
        f: { value?: { name?: string; address?: string }[] }
          | { value?: { name?: string; address?: string }[] }[]
          | undefined,
      ) => {
        if (!f) return null;
        const arr = Array.isArray(f) ? f : [f];
        const out: { name: string | null; email: string }[] = [];
        for (const v of arr) for (const a of v.value ?? []) {
          if (a.address) out.push({ name: a.name?.trim() || null, email: a.address });
        }
        return out.length ? out : null;
      };
      // mailparser surfaces the decoded plain-text and HTML bodies as `text`
      // and `html`. We project these into JMAP's textBody/htmlBody/bodyValues
      // shape so the conformance suite can read them. Multi-part bodies in
      // RFC 8621 ride on partId — we synthesize a single root part per kind
      // (1, 2) which is what most clients expect for a parsed preview.
      const textBody: { partId: string; type: string }[] = [];
      const htmlBody: { partId: string; type: string }[] = [];
      const bodyValues: Record<string, { value: string; isEncodingProblem: false; isTruncated: false }> = {};
      if (typeof m.text === "string" && m.text.length > 0) {
        textBody.push({ partId: "1", type: "text/plain" });
        bodyValues["1"] = { value: m.text, isEncodingProblem: false, isTruncated: false };
      }
      if (typeof m.html === "string" && m.html.length > 0) {
        htmlBody.push({ partId: "2", type: "text/html" });
        bodyValues["2"] = { value: m.html, isEncodingProblem: false, isTruncated: false };
      }
      const attachments = wants("attachments")
        ? m.attachments.map((a, i): ParsedAttachment => {
            const partId = String(i + 3);
            const type = (a.contentType || "application/octet-stream").toLowerCase();
            return {
              partId,
              blobId: storeUploadPart(ctx, blobId, partId, { type, body: a.content }),
              size: a.content.length,
              name: a.filename ?? null,
              type,
              charset: null,
              // mailparser calls a part that doesn't say an attachment.
              disposition: a.headers.has("content-disposition") ? a.contentDisposition?.toLowerCase() || null : null,
              cid: a.cid || null,
              language: null,
              location: null,
            };
          })
        : null;
      parsed[blobId] = {
        id: null,
        threadId: null,
        mailboxIds: null,
        keywords: null,
        blobId,
        size: upload.body.length,
        receivedAt: isoDate(m.date),
        messageId: m.messageId ? [m.messageId.replace(/^<|>$/g, "")] : null,
        inReplyTo: m.inReplyTo ? [m.inReplyTo.replace(/^<|>$/g, "")] : null,
        references: Array.isArray(m.references)
          ? m.references.map((r) => r.replace(/^<|>$/g, ""))
          : m.references
            ? [m.references.replace(/^<|>$/g, "")]
            : null,
        from: collect(m.from),
        to: collect(m.to),
        cc: collect(m.cc),
        bcc: collect(m.bcc),
        replyTo: collect(m.replyTo),
        subject: m.subject ?? null,
        sentAt: isoDate(m.date),
        textBody: textBody.length ? textBody : null,
        htmlBody: htmlBody.length ? htmlBody : null,
        bodyValues: Object.keys(bodyValues).length ? bodyValues : null,
        hasAttachment: m.attachments.length > 0,
        ...(attachments ? { attachments } : {}),
        ...(wants("preview")
          ? { preview: buildPreview((m.text || m.html || "").slice(0, PREVIEW_SOURCE_CHARS), !m.text) }
          : {}),
        ...(args.properties?.includes("headers")
          ? { headers: headersToEmailHeaders(parseHeaderBlock(headerBlockOf(upload.body))) }
          : {}),
      };
    } catch {
      notParsable.push(blobId);
    }
  }
  return { accountId: args.accountId, parsed, notParsable, notFound };
}

export interface EmailImportArgs {
  accountId: string;
  ifInState?: string | null;
  emails: Record<
    string,
    { blobId: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean>; receivedAt?: string }
  >;
}

// Email/import: APPEND an uploaded RFC822 blob into a mailbox.
export async function emailImport(
  args: EmailImportArgs,
  ctx: MailCtx,
): Promise<{
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, { id: string; blobId: string; threadId: string; size: number }> | null;
  notCreated: Record<string, SetError> | null;
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  return emailWriteTurns(ctx.account.id, () => emailImportInTurn(args, ctx));
}

async function emailImportInTurn(
  args: EmailImportArgs,
  ctx: MailCtx,
): Promise<{
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, { id: string; blobId: string; threadId: string; size: number }> | null;
  notCreated: Record<string, SetError> | null;
}> {
  const oldState = reportedEmailStateString(ctx);
  if (args.ifInState != null && args.ifInState !== accountEmailState(ctx.store, ctx.account.id)) {
    throw new JmapError("stateMismatch", "ifInState does not match current Email state");
  }
  const created: Record<string, { id: string; blobId: string; threadId: string; size: number }> = {};
  const notCreated: Record<string, SetError> = {};
  for (const [cid, payload] of Object.entries(args.emails ?? {})) {
    try {
      created[cid] = await applyEmailImport(payload, ctx);
    } catch (e) {
      notCreated[cid] = toSetError(e);
    }
  }
  if (Object.keys(created).length > 0) {
    invalidateSearchCacheForAccount(ctx.account.id);
    const ids = Object.values(created).map((c) => c.id);
    changeEmailState(ctx, () => ctx.store.recordChanges(ctx.account.id, "email", { created: ids }));
    ctx.store.bumpState(ctx.account.id, "mailbox");
    await refreshMailboxCounts(ctx.client, ctx.account, ctx.store, mailboxIdxsOf(Object.values(created).map((c) => c.id))).catch(() => {});
  }
  return {
    accountId: args.accountId,
    oldState,
    newState: reportedEmailStateString(ctx),
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
  };
}

async function applyEmailImport(
  payload: {
    blobId: string;
    mailboxIds: Record<string, boolean>;
    keywords?: Record<string, boolean>;
    receivedAt?: string;
  },
  ctx: MailCtx,
): Promise<{ id: string; blobId: string; threadId: string; size: number }> {
  if (typeof payload.blobId !== "string" || !payload.blobId.startsWith("U")) {
    // RFC-wise this could be either invalidProperties (malformed reference) or
    // blobNotFound (the resource isn't there). The conformance suite expects
    // invalidProperties when the blobId can't possibly resolve in this
    // accountId — which matches our scheme: only "U…" ids exist. Reserve
    // blobNotFound for the structurally-valid-but-expired case below.
    throw new JmapError("invalidProperties", "blobId must reference a prior upload", {
      properties: ["blobId"],
    });
  }
  const upload = ctx.store.getUpload(payload.blobId, ctx.account.id);
  if (!upload) throw new JmapError("blobNotFound", "uploaded blob has expired or does not exist");

  const targetIds = Object.entries(payload.mailboxIds ?? {})
    .filter(([, v]) => v === true)
    .map(([k]) => k);
  if (targetIds.length === 0) {
    throw new JmapError("invalidProperties", "mailboxIds must contain at least one entry", {
      properties: ["mailboxIds"],
    });
  }
  if (targetIds.length > 1) {
    throw new JmapError("invalidProperties", "multi-mailbox membership is not supported", {
      properties: ["mailboxIds"],
    });
  }
  const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, targetIds[0]!);
  const flags: string[] = [];
  for (const [kw, v] of Object.entries(payload.keywords ?? {})) {
    if (v === true) {
      try {
        flags.push(keywordToFlag(kw));
      } catch (e) {
        throw new JmapError("invalidProperties", (e as Error).message, { properties: ["keywords"] });
      }
    }
  }
  const idate = parseOptionalDate(payload.receivedAt, "receivedAt");
  const raw = withMailLineEnds(upload.body);
  const emailId = await appendMessage(ctx, target, raw, flags, idate);
  return {
    id: emailId,
    blobId: encodeBlobId(emailId),
    threadId: threadIdFromRaw(raw, emailId),
    size: raw.length,
  };
}

// --- SearchSnippet/get ----------------------------------------------------

// SearchSnippet/get returns the matching text fragments for a Filter, used
// by webmail UIs to highlight hits in result rows. IMAP SEARCH does not give
// us back the matching offsets, so the only conforming response is `null`
// snippets per RFC 8621 §3.4 — clients fall back to their own highlighter.
//
// Note: RFC 8621 §5 makes notFound an Id[]|null (null when every id resolved),
// not the standard String[] used elsewhere. We don't actually look the email
// up in IMAP here — the client just passed us ids — so we use a structural
// check on the id format to decide "found vs notFound".
export async function searchSnippetGet(
  args: { accountId: string; filter?: unknown; emailIds: string[] },
  ctx: { account: AccountRow },
): Promise<{
  accountId: string;
  list: { emailId: string; subject: null; preview: null }[];
  notFound: string[] | null;
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const list: { emailId: string; subject: null; preview: null }[] = [];
  const notFound: string[] = [];
  for (const emailId of args.emailIds ?? []) {
    let valid = false;
    try {
      const parts = decodeEmailId(emailId);
      valid = parts.accountIdx === ctx.account.id;
    } catch {
      valid = false;
    }
    if (valid) list.push({ emailId, subject: null, preview: null });
    else notFound.push(emailId);
  }
  return {
    accountId: args.accountId,
    list,
    notFound: notFound.length ? notFound : null,
  };
}

// --- Email/changes, Email/queryChanges, Email/copy ------------------------

// Email/changes is answered from the in-memory change log when sinceState
// falls inside the retained window. Outside that window (or after a restart)
// we degrade to `cannotCalculateChanges` honestly — we never fabricate a diff.
export async function emailChanges(
  args: { accountId: string; sinceState: string },
  ctx: { account: AccountRow; store: Store },
): Promise<ChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const currentNumeric = ctx.store.getState(ctx.account.id, "email");
  const currentRaw = accountEmailState(ctx.store, ctx.account.id);
  let sinceNumeric: number;
  try {
    sinceNumeric = decodeEmailState(args.sinceState).modseq;
  } catch {
    return changesOrCannotCalculate(args.accountId, args.sinceState, currentRaw);
  }
  return changesFromLog({
    accountId: args.accountId,
    store: ctx.store,
    numericAccountId: ctx.account.id,
    kind: "email",
    sinceStateRaw: args.sinceState,
    sinceStateNumeric: sinceNumeric,
    currentStateRaw: currentRaw,
    currentStateNumeric: currentNumeric,
  });
}

export async function emailQueryChanges(
  args: EmailQueryArgs & { sinceQueryState: string; upToId?: string | null },
  ctx: MailCtx,
): Promise<QueryChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const currentNumeric = ctx.store.getState(ctx.account.id, "email");
  const currentRaw = accountEmailState(ctx.store, ctx.account.id);
  if (args.sinceQueryState === currentRaw) {
    return queryChangesOrCannotCalculate(args.accountId, args.sinceQueryState, currentRaw);
  }

  let sinceNumeric: number;
  try {
    sinceNumeric = decodeEmailState(args.sinceQueryState).modseq;
  } catch {
    throw new JmapError("cannotCalculateChanges", "unparseable sinceQueryState");
  }
  const entries = ctx.store.entriesSince(ctx.account.id, "email", sinceNumeric, currentNumeric);
  if (!entries) throw new JmapError("cannotCalculateChanges", "out-of-window");
  // Whether an updated message matched the query before isn't known, so
  // neither is whether it left the result or came into it.
  if (entries.some((e) => e.action === "updated")) {
    throw new JmapError("cannotCalculateChanges", "messages were updated since this state");
  }
  if (args.collapseThreads === true) {
    throw new JmapError("cannotCalculateChanges", "cannot calculate query changes with collapseThreads");
  }

  // Re-run the query to know which ids the client should currently see.
  // The diff is then the destroyed ids and the created ones that match.
  const fresh = await emailQuery(args, ctx);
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

export interface EmailCopyArgs {
  fromAccountId: string;
  accountId: string;
  ifFromInState?: string | null;
  ifInState?: string | null;
  create: Record<string, { id: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean> | null }>;
  onSuccessDestroyOriginal?: boolean;
  destroyFromIfInState?: string | null;
}

export interface EmailCopyResponse {
  fromAccountId: string;
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, { id: string; blobId: string; threadId: string; size: number }> | null;
  notCreated: Record<string, SetError> | null;
}

// Cross-account copy is not supported: providers don't share IMAP namespaces.
// Within the same account we copy with IMAP COPY.
export async function emailCopy(
  args: EmailCopyArgs,
  ctx: MailCtx,
): Promise<EmailCopyResponse & { [SIDE_RESPONSES]?: MethodCall[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  if (args.fromAccountId !== args.accountId) {
    throw new JmapError(
      "fromAccountNotFound",
      "cross-account Email/copy is not supported by the IMAP backend",
    );
  }
  return emailWriteTurns(ctx.account.id, () => emailCopyInTurn(args, ctx));
}

async function emailCopyInTurn(
  args: EmailCopyArgs,
  ctx: MailCtx,
): Promise<EmailCopyResponse & { [SIDE_RESPONSES]?: MethodCall[] }> {
  const oldState = reportedEmailStateString(ctx);
  const startEmailState = accountEmailState(ctx.store, ctx.account.id);
  if (args.ifInState != null && args.ifInState !== startEmailState) {
    throw new JmapError("stateMismatch", "ifInState does not match current Email state");
  }
  if (args.ifFromInState != null && args.ifFromInState !== startEmailState) {
    throw new JmapError("stateMismatch", "ifFromInState does not match current Email state");
  }

  const created: Record<string, { id: string; blobId: string; threadId: string; size: number }> = {};
  const notCreated: Record<string, SetError> = {};
  const successfulOriginals: string[] = [];

  for (const [cid, payload] of Object.entries(args.create ?? {})) {
    try {
      const result = await applyEmailCopy(payload, ctx, args.onSuccessDestroyOriginal === true);
      created[cid] = result;
      successfulOriginals.push(payload.id);
    } catch (e) {
      notCreated[cid] = toSetError(e);
    }
  }

  // The ids as the client gave them, and as the messages have them now.
  const destroyed: string[] = [];
  const destroyedNow: string[] = [];
  const notDestroyed: Record<string, SetError> = {};
  const notDestroyedNow: string[] = [];
  let incompleteDestroy = false;
  const staleDelete =
    args.onSuccessDestroyOriginal === true &&
    args.destroyFromIfInState != null &&
    args.destroyFromIfInState !== startEmailState;
  if (args.onSuccessDestroyOriginal === true && !staleDelete) {
    for (const id of new Set(successfulOriginals)) {
      let currentId: string | null = null;
      try {
        ({ currentId } = locateEmail(id, ctx));
        await applyEmailDestroy(id, ctx);
        destroyed.push(id);
        destroyedNow.push(currentId);
      } catch (e) {
        const err =
          ctx.client.usable === false && !(e instanceof JmapError && e.type === "serverPartialFail")
            ? new JmapError(
                "serverPartialFail",
                e instanceof Error
                  ? e.message
                  : "the connection to the mail server was lost while deleting the original; refresh the folder",
              )
            : e;
        notDestroyed[id] = toSetError(err);
        if (currentId) notDestroyedNow.push(currentId);
        if (err instanceof JmapError && err.type === "serverPartialFail") incompleteDestroy = true;
      }
    }
  }

  if (Object.keys(created).length > 0) {
    invalidateSearchCacheForAccount(ctx.account.id);
    const ids = Object.values(created).map((c) => c.id);
    changeEmailState(ctx, () =>
      incompleteDestroy
        ? ctx.store.bumpState(ctx.account.id, "email")
        : ctx.store.recordChanges(ctx.account.id, "email", { created: ids, destroyed: destroyedNow }),
    );
    ctx.store.bumpState(ctx.account.id, "mailbox");
    const touched = mailboxIdxsOf([
      ...Object.values(created).map((c) => c.id),
      ...destroyedNow,
      ...notDestroyedNow,
    ]);
    await refreshMailboxCounts(ctx.client, ctx.account, ctx.store, touched).catch(() => {});
  }

  const newState = reportedEmailStateString(ctx);
  const response: EmailCopyResponse & { [SIDE_RESPONSES]?: MethodCall[] } = {
    fromAccountId: args.fromAccountId,
    accountId: args.accountId,
    oldState,
    newState,
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
  };
  if (staleDelete && successfulOriginals.length > 0) {
    response[SIDE_RESPONSES] = [["error", { type: "stateMismatch", description: "destroyFromIfInState does not match current Email state" }, ""]];
  } else if (args.onSuccessDestroyOriginal === true && successfulOriginals.length > 0) {
    // RFC 8620 §5.4: the implicit Email/set gets a response of its own. The
    // dispatch loop fills in the call id.
    const implicitSet: EmailSetResponse = {
      accountId: args.fromAccountId,
      oldState,
      newState,
      created: null,
      notCreated: null,
      updated: null,
      notUpdated: null,
      destroyed: destroyed.length ? destroyed : null,
      notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
    };
    response[SIDE_RESPONSES] = [["Email/set", implicitSet, ""] as unknown as MethodCall];
  }
  return response;
}

async function applyEmailCopy(
  payload: { id: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean> | null },
  ctx: MailCtx,
  verifyDest = false,
): Promise<{ id: string; blobId: string; threadId: string; size: number }> {
  const srcParts = locateEmail(payload.id, ctx);
  const srcMbox = lookupMailboxByIdx(ctx.store, ctx.account.id, srcParts.mailboxIdx);
  if (!srcMbox) throw notFound();

  const targetIds = Object.entries(payload.mailboxIds ?? {})
    .filter(([, v]) => v === true)
    .map(([k]) => k);
  if (targetIds.length === 0) {
    throw new JmapError("invalidProperties", "mailboxIds must contain at least one entry", {
      properties: ["mailboxIds"],
    });
  }
  if (targetIds.length > 1) {
    throw new JmapError("invalidProperties", "multi-mailbox membership is not supported", {
      properties: ["mailboxIds"],
    });
  }
  const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, targetIds[0]!);

  const keywords = payload.keywords ?? {};
  const activeKeywords: string[] = [];
  for (const kw of Object.keys(keywords)) {
    if (keywords[kw] !== true) continue;
    try {
      keywordToFlag(kw);
      activeKeywords.push(kw);
    } catch (e) {
      throw new JmapError("invalidProperties", (e as Error).message, { properties: ["keywords"] });
    }
  }

  const cached = ctx.store
    .getEmailCacheRows(ctx.account.id, srcMbox.id, srcParts.uidvalidity, [srcParts.uid])
    .get(srcParts.uid);
  let threadId: string | null = cached?.thread_id ?? null;

  const fence = await beforeStore(ctx, target);
  const needsSource = !hasImapCapability(ctx.client, "UIDPLUS");
  let preRaw: Buffer | null = null;
  const copied = await withMailbox<{ uid: number; uidvalidity: number } | { raw: Buffer }>(ctx.client, srcMbox.name, async () => {
    if (!isFolderOf(ctx.client, srcParts.uidvalidity)) throw notFound();
    if (needsSource && typeof ctx.client.fetchOne === "function") {
      const src = await ctx.client.fetchOne(String(srcParts.uid), { uid: true, source: true }, { uid: true });
      if (!src) throw notFound();
      if (src.source) {
        preRaw = src.source;
        if (!threadId) threadId = computeThreadIdFromHeaders(parseHeaderBlock(headerBlockOf(src.source)));
      }
    } else if (!threadId && typeof ctx.client.fetchOne === "function") {
      const meta = await ctx.client.fetchOne(
        String(srcParts.uid),
        { uid: true, headers: THREAD_HEADER_FIELDS, envelope: true },
        { uid: true },
      );
      if (!meta) throw notFound();
      const rawHeaders =
        typeof meta.headers === "string" || Buffer.isBuffer(meta.headers)
          ? meta.headers
          : meta.source
            ? headerBlockOf(meta.source)
            : "";
      const env = meta.envelope as { messageId?: string } | undefined;
      threadId = computeThreadIdFromHeaders(parseHeaderBlock(rawHeaders), env?.messageId ?? null);
    }
    let res;
    try {
      res = await ctx.client.messageCopy(`${srcParts.uid}`, target.name, { uid: true });
    } catch (e) {
      if (ctx.client.usable === false) return reconcileStore(ctx);
      throw e;
    }
    if (!res) {
      if (ctx.client.usable === false) return reconcileStore(ctx);
      throw new JmapError("serverFail", `COPY to "${target.name}" failed`);
    }
    noteOwnChange(ctx.account.id, target.name, 1);
    // imapflow returns `uidMap` (src UID → dst UID) when the server tells it (UIDPLUS).
    const uid = res.uidMap?.get(srcParts.uid);
    if (uid !== undefined && uid > 0 && res.uidValidity != null && Number(res.uidValidity) > 0) {
      return { uid, uidvalidity: Number(res.uidValidity) };
    }
    if (preRaw) return { raw: preRaw };
    // A COPY of a UID the folder doesn't hold is answered with OK.
    const src = await ctx.client.fetchOne(String(srcParts.uid), { uid: true, source: true }, { uid: true })
      .catch(() => reconcileStore(ctx));
    if (!src) throw notFound();
    if (!src.source) return reconcileStore(ctx);
    return { raw: src.source };
  });
  const { uid: newUid, uidvalidity } = "uid" in copied ? copied : await identifyStore(ctx, target, fence, copied.raw);

  // Apply keyword changes on the new copy if requested, or verify the
  // destination folder still has the same UIDVALIDITY before deleting the
  // original. As with a create or an import, a flag the folder doesn't keep is
  // left out: the copy is made, and a client told that it failed would make another.
  if (payload.keywords != null || verifyDest) {
    await withMailbox(ctx.client, target.name, async () => {
      const box = ctx.client.mailbox;
      if (!box || !uidvalidity || Number(box.uidValidity) !== uidvalidity) {
        throw new Error("Copy destination changed");
      }
      if (payload.keywords != null) await storeFlags(ctx.client, "set", [newUid], activeKeywords, true);
    }).catch(() => reconcileStore(ctx));
  }

  const newId = encodeEmailId({
    accountIdx: ctx.account.id,
    mailboxIdx: target.id,
    uidvalidity,
    uid: newUid,
  });
  if (!threadId && "raw" in copied) {
    threadId = computeThreadIdFromHeaders(parseHeaderBlock(headerBlockOf(copied.raw)));
  }

  // Without fetching the MIME we don't know the size; report 0 rather than
  // the source size (which may differ if server adds trailing markers).
  // Clients that need size will issue Email/get on the new id.
  return { id: newId, blobId: encodeBlobId(newId), threadId: threadId ?? newId, size: 0 };
}

// Test surface — kept private from production code paths but exposed under a
// reserved name so unit specs can exercise patch resolution without spinning
// up an IMAP connection.
export const __test = { resolvePatch, computeNewMailboxIds };
