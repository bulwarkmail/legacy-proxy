import {
  readHistory,
  classify,
  emailDelta,
  addedMessages,
  isDelivery,
  type HistoryRecord,
} from "./history.js";
import { GmailCompose, type SendAs } from "./compose.js";
import { GMAIL_MODIFY } from "./config.js";
import { emailPatch, labelInput, writableLabel } from "./write.js";
import crypto from "node:crypto";
import { GmailApi, MAX_BATCH, MAX_CONCURRENT } from "./api.js";
import { GmailStore, type GmailProfile, type GmailLabel } from "./store.js";
import { GmailSubscriptions } from "./subscriptions.js";
import {
  ALL_MAIL,
  HIDDEN_LABELS,
  labelKeyword,
  LABEL_KEYWORD,
  upstreamId,
  mapMessage,
  partTree,
  parseBlob,
  type GmailMessage,
  type GmailPart,
} from "./message.js";
import { gmailFilter, mailboxFilter, mailboxSort } from "./filter.js";
import {
  JmapError,
  accountNotFound,
  invalidArguments,
  unsupportedSort,
} from "../jmap/errors.js";
import type { MethodTable } from "../jmap/router.js";
import { log } from "../util/log.js";

const hash = (value: unknown) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 32);
export const gmailAccountId = (email: string) =>
  "g_" + hash(email.toLowerCase());
const ROLES: Record<string, string> = {
  INBOX: "inbox",
  SENT: "sent",
  DRAFT: "drafts",
  SPAM: "junk",
  TRASH: "trash",
};
const MAX_GET = 100;
/**
 * Mailboxes are the whole label set of the account, already materialised in
 * memory, and a client that asks for every folder (`ids: null`, which is what
 * Bulwark sends) has to get every folder. `maxObjectsInGet` bounds how many
 * ids a *caller* may name, not how big the folder list may be - capping the
 * full list at 100 left accounts with more labels (a Workspace mailbox with
 * 124) with no folders at all. Gmail's own ceiling is 10k labels.
 */
const MAX_MAILBOX_GET = 10_000;
const MAX_QUERY = 100;
const MAX_BLOB = 50_000_000;
/** Email properties Gmail's metadata format can answer (plus any `header:` projection). */
/** How long an idle account keeps its label counters; any change moves the cache key first. */
const LABELS_TTL = 10 * 60_000;
const SEND_AS_TTL = 60 * 60_000;
/** The smallest page worth starting early or reading ahead: below it the query is a count or a probe, not a list. */
const LIST_FROM = 5;
/**
 * How far a folder page given by anchor walks the folder's listing, newest
 * first, looking for the anchor: 10 listing calls. An anchor further down
 * falls back to enumerating the whole folder.
 */
const ANCHOR_WALK = 5000;
/** Threads re-read after a change, newest last in Gmail's history. */
const ARRIVALS_WARMED = 10;
/** New mail read whole as it arrives. */
const ARRIVALS_READ_WHOLE = 5;
/** A thread index older than this is listed again: cheap insurance against a history record that never came. */
const THREAD_INDEX_MAX_AGE = 7 * 24 * 60 * 60_000;
/** How long a failed index build waits before the next attempt. */
const THREAD_INDEX_RETRY_MS = 5 * 60_000;
/** Label changes sent to Gmail side by side in one `Email/set`. */
const WRITES_AT_ONCE = 6;
/** Quota units the minute must still hold for the page after the one listed to be read ahead. */
const READ_AHEAD_SPARE_UNITS = 3000;
/**
 * Distinct labels {@link GmailMail.labelDetail} reads one by one in an account
 * state before it reads them all at once through {@link GmailMail.labels}.
 * A folder page or a badge needs one or two; a client counting its tags asks
 * for one per tag, a hundred or more each round.
 */
const LABEL_DETAILS_BEFORE_BATCH = 8;
const METADATA_PROPERTIES: ReadonlySet<string> = new Set([
  "id",
  "threadId",
  "blobId",
  "mailboxIds",
  "keywords",
  "size",
  "receivedAt",
  "messageId",
  "inReplyTo",
  "references",
  "sender",
  "from",
  "to",
  "cc",
  "bcc",
  "replyTo",
  "subject",
  "sentAt",
  "preview",
  "headers",
]);

/**
 * How much of a message is read from Gmail, and at what price.
 *
 * - `metadata` (20 quota units): headers, labels and snippet.
 * - `full` (60): with the MIME tree and the bodies.
 *
 * A user gets 6,000 units a minute. A list row used to be read `full`, because
 * rows ask for `hasAttachment` and only the MIME tree answers that exactly: a
 * page of fifty cost 3,000 units, half the minute, before its conversation
 * sizes cost another 2,000. Rows are read as `metadata` now, and the flag is
 * told from the message's own Content-Type until the message is opened (see
 * `mapMessage`).
 */
type MessageFormat = "full" | "metadata";
const messageKey = (format: MessageFormat, id: string): string =>
  `${format === "full" ? "message" : "meta"}:v2:${id}`;
/** Cache keys that can answer a read of `format`, richest first: a full copy also serves a metadata read. */
const messageKeys = (format: MessageFormat, id: string): string[] =>
  format === "full"
    ? [messageKey("full", id)]
    : [messageKey("full", id), messageKey("metadata", id)];
/** What a list row can ask of a message read as `metadata`. */
const rowProperty = (p: string): boolean =>
  METADATA_PROPERTIES.has(p) || p === "hasAttachment" || p.startsWith("header:");

/**
 * How long a cached message may outlive its last read.
 *
 * Correctness does not rest on this number. Every change Gmail reports through
 * `history.list` evicts the messages it names (see `GmailStore.checkpoint`),
 * and a cursor too old to replay drops the account's cache wholesale, so an
 * entry that is still here is an entry Gmail has said nothing about. What the
 * expiry bounds is how long an untouched entry occupies the per-account
 * budget, which is what ordinarily reclaims space instead.
 *
 * At the previous thirty minutes, opening the client after lunch meant reading
 * the same page from Google again.
 */
const MESSAGE_TTL = 30 * 24 * 60 * 60_000;
/**
 * How long the result of a search is kept. Gmail's search index runs behind
 * its history, so a search made right after a change can miss it although the
 * account state already counts it.
 */
const SEARCH_TTL = 60_000;

/**
 * What `Thread/get` keeps of a thread: its message ids and dates. Caching the
 * full thread meant decrypting every body, and writing every message back to
 * the cache, on each folder page that asked for its conversation sizes.
 */
type ThreadMembers = { messages: { id: string; internalDate?: string }[] };
function threadMembers(thread: { messages?: GmailMessage[] }): ThreadMembers {
  return {
    messages: (thread.messages ?? []).map((m) => ({
      id: m.id,
      internalDate: m.internalDate,
    })),
  };
}

/**
 * `filter` with an `inMailboxOtherThan` that names only Trash and/or Spam
 * taken out of its top-level AND; `undefined` when there is none.
 */
function withoutSpamTrash(filter: unknown): unknown {
  if (!filter || typeof filter !== "object") return undefined;
  const f = filter as Record<string, unknown>;
  if (
    f.operator !== "AND" ||
    !Array.isArray(f.conditions) ||
    Object.keys(f).length !== 2
  )
    return undefined;
  const isBins = (c: unknown): boolean => {
    if (!c || typeof c !== "object" || Object.keys(c).length !== 1) return false;
    const ids = (c as Record<string, unknown>).inMailboxOtherThan;
    return (
      Array.isArray(ids) &&
      ids.length > 0 &&
      ids.every((id) => id === "l_TRASH" || id === "l_SPAM")
    );
  };
  const rest = (f.conditions as unknown[]).filter((c) => !isBins(c));
  if (rest.length === f.conditions.length || rest.length === 0) return undefined;
  return rest.length === 1 ? rest[0] : { operator: "AND", conditions: rest };
}

/**
 * Whether a search reaches into Trash and Spam. One confined to another folder
 * leaves them out, as that folder's own listing does: a draft moved to Trash
 * keeps its DRAFT label for 30 days and would otherwise turn up in Drafts.
 * A search for the $draft keyword is the Drafts folder too, unless it names
 * Trash or Spam itself.
 */
function searchesBins(filter: unknown): boolean {
  if (!filter || typeof filter !== "object") return true;
  const f = filter as Record<string, unknown>;
  const parts: Record<string, unknown>[] = (
    f.operator === undefined
      ? [f]
      : f.operator === "AND" && Array.isArray(f.conditions)
        ? f.conditions
        : []
  ).filter((c): c is Record<string, unknown> => !!c && typeof c === "object");
  if (parts.some((c) => c.inMailbox === "l_TRASH" || c.inMailbox === "l_SPAM"))
    return true;
  return !parts.some(
    (c) =>
      c.hasKeyword === "$draft" ||
      (typeof c.inMailbox === "string" && c.inMailbox !== ALL_MAIL),
  );
}

export class GmailMail {
  readonly accountId: string;
  private composer: GmailCompose;
  private writeTail: Promise<unknown> = Promise.resolve();
  private queuedWrites = 0;
  private syncFlight?: Promise<void>;
  /** The thread index build in flight, and the messages deleted since it began. */
  private indexing?: Promise<void>;
  private indexDeleted?: Set<string>;
  private indexRetryAt = 0;
  /** Times history could not be replayed and the cache started over. */
  private historyResets = 0;
  private flights = new Map<string, Promise<unknown>>();
  /**
   * Messages and threads being read right now, each with the (never failing)
   * end of that read. Whoever wants one of them waits for it, and only for
   * it: a read of other messages has nothing to wait for.
   */
  private reading = new Map<string, Promise<void>>();
  private readingThreads = new Map<string, Promise<void>>();
  /** Labels {@link labelDetail} was asked for in the current account state. */
  private labelsAsked?: { state: string; ids: Set<string> };
  /** Messages Gmail delivered during the last push sync, for push fan-out. */
  private lastDelivered: string[] = [];
  /**
   * Deliveries and the state no push has told subscribers about yet. Any
   * request can run the sync that moves the cursor, so a push compares with
   * what it last published rather than with what it saw before its own run.
   */
  private undelivered: string[] = [];
  private publishedState?: string;
  /** The state the last push sync collected, published once {@link pushPublished} says so. */
  private collectedState?: string;
  readonly subscriptions: GmailSubscriptions;
  constructor(
    private email: string,
    private api: Pick<GmailApi, "get"> &
      Partial<Pick<GmailApi, "mutate" | "batch" | "spare">>,
    private store: GmailStore,
    private writeEnabled = false,
    private composeEnabled = false,
    private aliasesEnabled = false,
    private schedule?: { maxDelayedSend: number; lateTolerance: number },
    private pushEnabled = false,
    private labelTags = true,
    /** Keep a message-to-thread index of the account (see `GmailStore.threadIndexBegin`). */
    private threadIndex = false,
  ) {
    this.accountId = gmailAccountId(email);
    this.subscriptions = new GmailSubscriptions(
      email,
      store,
      { warn: () => {} },
      this.accountId,
    );
    this.composer = new GmailCompose({
      email,
      accountId: this.accountId,
      api: api as Pick<GmailApi, "get" | "mutate">,
      store,
      enabled: () => this.canCompose(),
      state: () => this.state(),
      download: (id) => this.download(id),
      labels: () => this.labelList(),
      tags: () => this.tags(),
      exclusive: (work) => this.exclusive(work),
      ...(aliasesEnabled
        ? { sendAs: (fresh: boolean) => this.sendAs(fresh) }
        : {}),
      ...(schedule ? { schedule } : {}),
    });
  }
  /** New arrivals only: label changes, sends and drafts must never wake a device. */
  private async deliveries(records: HistoryRecord[]): Promise<string[]> {
    const out: string[] = [];
    const unknown: string[] = [];
    for (const [id, labels] of addedMessages(records)) {
      const verdict = isDelivery(labels);
      if (verdict) out.push(id);
      else if (verdict === undefined) unknown.push(id);
    }
    // Older history records omit labelIds; ask Gmail rather than guess, and never for a whole mailbox.
    for (const id of unknown.slice(0, 20)) {
      try {
        const m = await this.api.get<GmailMessage>(
          `messages/${encodeURIComponent(id)}`,
          5,
          { format: "minimal" },
        );
        if (isDelivery(m.labelIds ?? [])) out.push(id);
      } catch {
        // Deleted between the history record and this read: not a delivery.
      }
    }
    return out;
  }
  /**
   * Adds what a run of history delivered to what the next push announces.
   * `since` is where the run starts; what another run has moved the cursor
   * past already is left to that one. Returns the messages it added.
   */
  private async noteDeliveries(records: HistoryRecord[], since: string): Promise<string[]> {
    const fresh = () => {
      const cursor = this.store.cursor(this.email);
      if (cursor === since) return records;
      return cursor ? records.filter((h) => BigInt(h.id) > BigInt(cursor)) : [];
    };
    const found = await this.deliveries(fresh());
    // The cursor may have moved while Gmail was asked about a message.
    const still = addedMessages(fresh());
    const delivered = found.filter((id) => still.has(id));
    // Capped: without push nothing ever drains it.
    this.undelivered = [...new Set([...this.undelivered, ...delivered])].slice(-MAX_BATCH);
    return delivered;
  }
  /**
   * Push/recovery entry point: refresh the profile and run the incremental
   * engine. What it finds is offered again by the next run until the caller
   * has published it and called {@link pushPublished}.
   */
  async pushSync(): Promise<{ changed: boolean; delivered: number }> {
    const fresh = await this.api.get<GmailProfile>("profile", 1);
    this.store.cache(this.email, "profile", fresh, 30_000);
    await this.profile();
    const state =
      this.store.revision(this.email) +
      ":" +
      (this.store.cursor(this.email) ?? "");
    const changed = state !== this.publishedState;
    this.collectedState = state;
    this.lastDelivered = [...this.undelivered];
    return { changed, delivered: this.lastDelivered.length };
  }
  /** Subscribers were told what the last {@link pushSync} found. */
  pushPublished(): void {
    this.publishedState = this.collectedState;
    const told = new Set(this.lastDelivered);
    this.undelivered = this.undelivered.filter((id) => !told.has(id));
  }
  /**
   * The messages this account has just received, as a push subscriber asked
   * to see them (draft-ietf-jmap-emailpush).
   *
   * Reads through the same cache the arrival warm-up fills, so in the common
   * case answering costs no Gmail call at all. A message that has already
   * gone - moved to Trash, deleted from another client between the history
   * record and this read - is left out: a notification for it would open
   * onto nothing.
   */
  async deliveredEmails(
    properties: string[],
  ): Promise<Record<string, unknown>[]> {
    const ids = [...this.lastDelivered];
    if (ids.length === 0) return [];
    const format: MessageFormat = properties.every(rowProperty) ? "metadata" : "full";
    await this.prefetch(ids, format).catch(() => {});
    const tag = await this.tags();
    const out: Record<string, unknown>[] = [];
    for (const id of ids) {
      try {
        const message = await this.message(id, format);
        const record = await mapMessage(
          message,
          { properties },
          (part) => this.bytes(message.id, part),
          tag,
        );
        record.id = "m_" + this.store.originalId(this.email, message.id);
        out.push(record);
      } catch {
        // Gone, or never readable: not something to wake a device for.
      }
    }
    return out;
  }
  /** Current per-type states for a StateChange event. `EmailDelivery` only when mail actually arrived. */
  async states(delivered = false): Promise<Record<string, string>> {
    const email = await this.state();
    return {
      Email: email,
      Thread: email,
      Mailbox: await this.mailboxState(),
      ...(delivered ? { EmailDelivery: email } : {}),
    };
  }
  /** users.watch: Gmail publishes to the topic for at most 7 days; renew daily. */
  async watch(topic: string): Promise<{ expiration: number; history: string }> {
    if (!this.api.mutate) throw new JmapError("accountReadOnly");
    const r = await this.api.mutate<{
      historyId?: string;
      expiration?: string;
    }>("watch", 100, "POST", {
      topicName: topic,
      labelFilterBehavior: "INCLUDE",
    });
    const expiration = Number(r.expiration);
    const history = String(r.historyId ?? "");
    if (!Number.isFinite(expiration) || !/^\d+$/.test(history))
      throw new JmapError("serverFail", "Unexpected watch response");
    this.store.watchSave(this.email, expiration, history);
    return { expiration, history };
  }
  /** Worker entry point: sends due scheduled submissions under the account write lock. */
  runScheduled(now = Date.now()): Promise<void> {
    return this.exclusive(() => this.composer.runDue(now));
  }
  private async cached<T>(
    key: string,
    ttl: number,
    fetch: () => Promise<T>,
  ): Promise<T> {
    const cached = this.store.cached<T>(this.email, key);
    if (cached !== null) return cached;
    const revision = this.store.revision(this.email);
    const flightKey = `${revision}:${key}`;
    const pending = this.flights.get(flightKey);
    if (pending) return pending as Promise<T>;
    if (this.flights.size >= 100)
      throw new JmapError(
        "serverUnavailable",
        "Too many concurrent Gmail reads",
      );
    const task = fetch()
      .then((data) => {
        if (this.store.revision(this.email) === revision)
          this.store.cache(this.email, key, data, ttl);
        return data;
      })
      .finally(() => this.flights.delete(flightKey));
    this.flights.set(flightKey, task);
    return task;
  }
  async profile(): Promise<GmailProfile> {
    const profile = await this.cached("profile", 30_000, () =>
      this.api.get<GmailProfile>("profile", 1),
    );
    if (this.syncFlight) await this.syncFlight;
    const cursor = this.store.cursor(this.email);
    if (cursor === profile.historyId) return profile;
    if (!cursor) {
      this.store.checkpoint(this.email, profile.historyId, [], []);
      return profile;
    }
    // A stale concurrent profile response must not move a persisted cursor backwards.
    if (BigInt(profile.historyId) < BigInt(cursor)) {
      const fresh = await this.api.get<GmailProfile>("profile", 1);
      this.store.cache(this.email, "profile", fresh, 30_000);
      if (BigInt(fresh.historyId) > BigInt(cursor)) return this.profile();
      return { ...fresh, historyId: cursor };
    }
    const revision = this.store.revision(this.email);
    this.syncFlight = (async () => {
      try {
        const history = await readHistory(this.api, cursor);
        const delivered = await this.noteDeliveries(history.records, cursor);
        if (this.store.revision(this.email) === revision) {
          const changed = classify(history.records);
          this.applyHistory(history.historyId, changed);
          // What just arrived is what the user opens next. Reading it here
          // is the difference between a notification that opens at once and
          // one that waits on Google. Detached on purpose: nothing about
          // this request depends on it. Only a few: a burst of mail must
          // not spend the minute on messages nobody may open.
          if (this.threadIndexReady()) {
            // Whole: the body is what a tap on the notification shows, and
            // a whole message answers its list row too.
            const arrived = delivered.slice(-ARRIVALS_READ_WHOLE);
            void (arrived.length === 1
              ? this.message(arrived[0]!, "full")
              : this.prefetch(arrived, "full")
            ).catch(() => {});
          } else
            void this.prefetchThreadRows(
              changed.threads.slice(-ARRIVALS_WARMED),
            ).catch(() => {});
        }
      } catch (e) {
        if (!(e instanceof JmapError) || e.type !== "cannotCalculateChanges")
          throw e;
        if (this.store.revision(this.email) === revision) {
          this.historyResets++;
          this.store.checkpoint(this.email, profile.historyId, [], [], true);
        }
      }
    })().finally(() => {
      this.syncFlight = undefined;
    });
    await this.syncFlight;
    return {
      ...profile,
      historyId: this.store.cursor(this.email) ?? profile.historyId,
    };
  }
  /** Brings the cache and the thread index up to `historyId`. */
  private applyHistory(historyId: string, change: ReturnType<typeof classify>): void {
    // A message deleted while the index is being listed must not be put back
    // by a page that was read before it went.
    if (this.indexDeleted)
      for (const step of change.membership)
        if ("remove" in step) this.indexDeleted.add(step.remove);
    this.store.applyHistory(this.email, historyId, change, this.indexDeleted !== undefined);
  }
  /**
   * Whether conversations can be answered from the thread index. Starts
   * listing the account, in the background, when it is missing or old.
   */
  private threadIndexReady(): boolean {
    if (!this.threadIndex) return false;
    const built = this.store.threadIndexBuiltAt(this.email);
    if (built !== null && Date.now() - built < THREAD_INDEX_MAX_AGE) return true;
    // An index that is only old keeps answering while it is listed again.
    if (!this.indexing && Date.now() >= this.indexRetryAt)
      this.indexing = this.buildThreadIndex()
        .catch((error: unknown) => {
          this.indexRetryAt = Date.now() + THREAD_INDEX_RETRY_MS;
          log.warn(
            { err: error instanceof Error ? error.message : String(error) },
            "gmail thread index build failed",
          );
        })
        .finally(() => {
          this.indexing = undefined;
          this.indexDeleted = undefined;
        });
    return built !== null;
  }
  /**
   * A conversation's messages by date, when every one of them is cached.
   *
   * The index knows the order Gmail listed them in, and puts what history
   * adds later at the end. That is the date order except for a message that
   * arrives carrying an older date - an import. A conversation the client is
   * looking at has its rows cached, so their dates settle it; otherwise the
   * index's order stands.
   */
  private byDate(members: string[]): string[] {
    if (members.length < 2) return members;
    const dated: { id: string; at: number }[] = [];
    for (const id of members) {
      const message =
        this.store.cached<GmailMessage>(this.email, messageKey("metadata", id)) ??
        this.store.cached<GmailMessage>(this.email, messageKey("full", id));
      const at = Number(message?.internalDate);
      if (!message || !Number.isFinite(at)) return members;
      dated.push({ id, at });
    }
    // Stable: equal dates keep the index's order.
    return dated.sort((a, b) => a.at - b.at).map((d) => d.id);
  }
  /** Lists every message of the account with its thread: 5 quota units per 500 messages. */
  private async buildThreadIndex(): Promise<void> {
    const began = Date.now();
    // The cursor must exist before the listing starts, so that everything
    // that happens from here on reaches the index through history.
    await this.state();
    const resets = this.historyResets;
    this.indexDeleted = new Set();
    this.store.threadIndexBegin(this.email);
    let token = "";
    let listed = 0;
    const tokens = new Set<string>();
    do {
      const page = await this.api.get<{
        messages?: { id: string; threadId: string }[];
        nextPageToken?: string;
      }>("messages", 5, {
        includeSpamTrash: "true",
        maxResults: "500",
        ...(token ? { pageToken: token } : {}),
      });
      const rows = (page.messages ?? []).filter(
        (m) => m.threadId && !this.indexDeleted!.has(m.id),
      );
      this.store.threadIndexInsert(this.email, rows, -listed);
      listed += (page.messages ?? []).length;
      token = page.nextPageToken ?? "";
      if (token && tokens.has(token))
        throw new JmapError("serverUnavailable", "Gmail repeated a pagination cursor");
      if (token) tokens.add(token);
      if (tokens.size > 10_000)
        throw new JmapError("serverUnavailable", "Mailbox too large to index");
      // History that could not be replayed while this listing ran left a
      // hole in what it has already listed: arrivals at the newest end and
      // deletions on pages behind it went unheard. Start again later.
      if (this.historyResets !== resets)
        throw new JmapError("serverUnavailable", "Gmail history was reset during the thread index listing");
    } while (token);
    this.store.threadIndexComplete(this.email);
    log.info(
      { messages: listed, calls: tokens.size + 1, ms: Date.now() - began },
      "gmail thread index built",
    );
  }
  async writable(): Promise<boolean> {
    return (
      this.writeEnabled &&
      !!(await this.store.load(this.email))?.credentials.scopes?.includes(
        GMAIL_MODIFY,
      )
    );
  }
  async canCompose(): Promise<boolean> {
    return this.composeEnabled && (await this.writable());
  }
  /** Gmail "Send mail as" settings; readable with gmail.modify. A fresh read bypasses the cache before sending. */
  private async sendAs(fresh: boolean): Promise<SendAs[]> {
    const read = async () =>
      (await this.api.get<{ sendAs?: SendAs[] }>("settings/sendAs", 5))
        .sendAs ?? [];
    // Aliases change a few times a year, and a send reads them fresh anyway.
    if (!fresh) return this.cached("sendAs", SEND_AS_TTL, read);
    const list = await read();
    this.store.cache(this.email, "sendAs", list, SEND_AS_TTL);
    return list;
  }
  async upload(body: Buffer, type: string): Promise<string> {
    if (!(await this.canCompose())) throw new JmapError("accountReadOnly");
    try {
      return this.store.upload(this.email, body, type);
    } catch {
      throw new JmapError("tooLarge", "Upload quota exceeded");
    }
  }
  async state(): Promise<string> {
    const history = (await this.profile()).historyId;
    const revision = this.store.revision(this.email);
    return "g" + history + (revision ? "r" + revision : "");
  }
  async mailboxState(): Promise<string> {
    return this.stateOf(await this.mailboxes());
  }
  /** The mailbox state these records are, remembered for `Mailbox/changes`. */
  private stateOf(records: Record<string, unknown>[]): string {
    const state = hash(records);
    this.store.mailboxSnapshot(
      this.email,
      state,
      Object.fromEntries(records.map((r) => [r.id as string, hash(r)])),
    );
    return state;
  }
  /**
   * The label set without counters: one Gmail call, whatever the account size.
   * Enough to know which labels exist, what they are called and which role
   * they carry - everything but `messages*`/`threads*`, which only
   * `labels.get` reports.
   */
  async labelList(): Promise<GmailLabel[]> {
    const state = await this.state();
    const data = await this.cached<{ labels?: GmailLabel[] }>(
      "labellist:" + state,
      60_000,
      () => this.api.get<{ labels?: GmailLabel[] }>("labels", 1),
    );
    return data.labels ?? [];
  }
  /**
   * Counters for one label. A folder page and an unread badge each need a
   * single label's numbers; reaching them through {@link labels} costs one
   * Gmail call per label in the account (124 of them on a real Workspace
   * mailbox, ~7.5 s), which is what used to time out a push preview.
   *
   * A client counting its tags asks for many labels at once, though: one
   * `labels.get` per tag, each its own round trip through the account's
   * twelve slots, every time the state moves. Past
   * {@link LABEL_DETAILS_BEFORE_BATCH} distinct labels in one state, the
   * whole set is read through the batch endpoint instead - a hundred labels
   * to a request - and every further label in that state is served from it.
   * Concurrent reads of the same label share one request either way.
   */
  async labelDetail(id: string): Promise<GmailLabel | undefined> {
    const state = await this.state();
    const all = this.store.cached<GmailLabel[]>(this.email, "labels:" + state);
    if (all) {
      const label = all.find((l) => l.id === id);
      if (label) return label;
    }
    if (this.labelsAsked?.state !== state)
      this.labelsAsked = { state, ids: new Set() };
    this.labelsAsked.ids.add(id);
    if (this.api.batch && this.labelsAsked.ids.size > LABEL_DETAILS_BEFORE_BATCH) {
      const label = (await this.labels()).find((l) => l.id === id);
      if (label) return label;
      // Not in the listing the batch was built from: ask for it on its own.
    }
    try {
      return await this.cached<GmailLabel>(
        `label:${id}:${state}`,
        60_000,
        () => this.api.get<GmailLabel>(`labels/${encodeURIComponent(id)}`, 1),
      );
    } catch (error) {
      if (error instanceof JmapError && error.type === "notFound")
        return undefined;
      throw error;
    }
  }
  /**
   * Every label with its counters. Gmail reports counters only per label, so
   * this is one read per label; through the batch endpoint they travel 100 to
   * a request instead of 12 at a time - on a Workspace mailbox with 124 labels
   * that is 2 round trips instead of 11, ~3.5 s down to a fraction. Still keep
   * it off the paths that need one label or no counter at all.
   *
   * The cache key carries the account state, which moves with every history
   * record, so counters are never older than the last change Gmail reported;
   * the time limit only bounds how long an idle account keeps the entry.
   * A label renamed, added or deleted in Gmail leaves no history record: the
   * entry also goes when the label listing no longer has the same names.
   */
  async labels(): Promise<GmailLabel[]> {
    const state = await this.state();
    const key = "labels:" + state;
    const held = this.store.cached<GmailLabel[]>(this.email, key);
    if (held) {
      const names = (list: GmailLabel[]) => JSON.stringify(list.map((l) => [l.id, l.name]).sort());
      // A listing Google doesn't give right now is no reason to drop the counters.
      const listed = await this.labelList().catch(() => held);
      if (names(listed) === names(held)) return held;
      // The listing too: it can be the older of the two.
      this.store.uncache(this.email, key, "labellist:" + state);
    }
    return this.cached(key, LABELS_TTL, async () => {
      const listed = await this.labelList();
      const one = (label: GmailLabel) =>
        this.api.get<GmailLabel>(`labels/${encodeURIComponent(label.id)}`, 1);
      if (this.api.batch && listed.length > 1) {
        try {
          const labels: GmailLabel[] = [];
          for (let offset = 0; offset < listed.length; offset += MAX_BATCH) {
            const page = listed.slice(offset, offset + MAX_BATCH);
            const answers = await this.api.batch<GmailLabel>(
              page.map((label) => ({ resource: `labels/${encodeURIComponent(label.id)}` })),
              1,
            );
            // A part that failed on its own is read on its own.
            labels.push(
              ...(await Promise.all(
                page.map((label, index) => answers[index]?.data ?? one(label)),
              )),
            );
          }
          return labels;
        } catch (error) {
          // A batch Google throttled must not fall back to one read per
          // label: that would spend the same exhausted budget again.
          if (error instanceof JmapError && error.type === "serverUnavailable")
            throw error;
        }
      }
      // One in-flight batch per concurrency slot; label detail supplies exact message/thread counts.
      const labels: GmailLabel[] = [];
      for (let offset = 0; offset < listed.length; offset += MAX_CONCURRENT) {
        labels.push(
          ...(await Promise.all(
            listed
              .slice(offset, offset + MAX_CONCURRENT)
              .map((label) =>
                this.api.get<GmailLabel>(
                  `labels/${encodeURIComponent(label.id)}`,
                  1,
                ),
              ),
          )),
        );
      }
      return labels;
    });
  }
  /**
   * Resolves a Gmail label id to the keyword that carries it, for user labels
   * only: system labels are folders and states, which `mapMessage` already
   * reads. Built from the cheap label listing, which is cached per account
   * state, so this costs nothing per message.
   */
  private async tags(): Promise<(labelId: string) => string | null> {
    if (!this.labelTags) return () => null;
    const keywords = new Map<string, string>();
    for (const label of await this.labelList()) {
      const keyword = label.type === "user" ? labelKeyword(label.name) : null;
      if (keyword) keywords.set(label.id, keyword);
    }
    return (id) => keywords.get(id) ?? null;
  }
  /**
   * `{hasKeyword: "$label:x"}`, alone or ANDed with `{notKeyword: "$seen"}`,
   * rewritten as the same query on the label's mailbox; `null` when the account
   * has no label with that keyword; `undefined` for any other filter.
   */
  private async labelKeywordFilter(
    filter: unknown,
  ): Promise<Record<string, unknown> | null | undefined> {
    if (!this.labelTags || !filter || typeof filter !== "object") return undefined;
    const f = filter as Record<string, unknown>;
    const isTag = (c: unknown): c is { hasKeyword: string } =>
      !!c &&
      typeof c === "object" &&
      Object.keys(c).length === 1 &&
      typeof (c as Record<string, unknown>).hasKeyword === "string" &&
      ((c as Record<string, unknown>).hasKeyword as string).toLowerCase().startsWith(LABEL_KEYWORD);
    let tag: string | undefined;
    let unread = false;
    if (isTag(f)) tag = f.hasKeyword;
    else if (
      f.operator === "AND" &&
      Array.isArray(f.conditions) &&
      f.conditions.length === 2 &&
      Object.keys(f).length === 2
    ) {
      const parts = f.conditions as unknown[];
      const tagged = parts.find(isTag);
      const unseen = parts.find(
        (c) =>
          !!c &&
          typeof c === "object" &&
          Object.keys(c).length === 1 &&
          (c as Record<string, unknown>).notKeyword === "$seen",
      );
      if (tagged && unseen) {
        tag = tagged.hasKeyword;
        unread = true;
      }
    }
    if (tag === undefined) return undefined;
    const wanted = tag.toLowerCase();
    const label = (await this.labelList()).find(
      (l) => l.type === "user" && labelKeyword(l.name) === wanted,
    );
    if (!label) return null;
    const box = { inMailbox: "l_" + label.id };
    return unread
      ? { operator: "AND", conditions: [box, { notKeyword: "$seen" }] }
      : box;
  }
  private account(args: Record<string, unknown>): void {
    if (args.accountId !== this.accountId) throw accountNotFound();
  }
  private ids(
    args: Record<string, unknown>,
    max: number = MAX_GET,
  ): string[] | null {
    if (args.ids == null) return null;
    if (
      !Array.isArray(args.ids) ||
      args.ids.some((id) => typeof id !== "string")
    )
      throw invalidArguments("ids must be an array of strings or null");
    if (args.ids.length > max) throw new JmapError("requestTooLarge");
    return args.ids as string[];
  }
  private properties(args: Record<string, unknown>): string[] | null {
    if (args.properties == null) return null;
    if (
      !Array.isArray(args.properties) ||
      args.properties.some((p) => typeof p !== "string")
    )
      throw invalidArguments("properties must be strings");
    return args.properties as string[];
  }
  private project(
    record: Record<string, unknown>,
    properties: string[] | null,
  ): Record<string, unknown> {
    if (!properties) return record;
    const result: Record<string, unknown> = { id: record.id };
    for (const key of properties) {
      if (!(key in record))
        throw invalidArguments(`Unsupported property: ${key}`);
      result[key] = record[key];
    }
    return result;
  }
  /**
   * The account's folders. `counts: false` builds them from the cheap label
   * listing, leaving every `*Emails`/`*Threads` figure at zero: that is all a
   * `Mailbox/query` needs (it answers with ids), and it spares an account with
   * many labels one Gmail call per label.
   */
  async mailboxes(
    opts: { counts?: boolean } = {},
  ): Promise<Record<string, unknown>[]> {
    const counts = opts.counts !== false;
    const [labels, profile] = await Promise.all([
      counts ? this.labels() : this.labelList(),
      this.profile(),
    ]);
    return this.mailboxesOf(labels, profile);
  }
  private async mailboxesOf(
    labels: GmailLabel[],
    profile: GmailProfile,
  ): Promise<Record<string, unknown>[]> {
    const writable = await this.writable();
    const unread = labels.find((label) => label.id === "UNREAD");
    const all: GmailLabel = {
      id: ALL_MAIL,
      name: "All mail",
      type: "system",
      messagesTotal: profile.messagesTotal,
      messagesUnread: unread?.messagesTotal ?? 0,
      threadsTotal: profile.threadsTotal,
      threadsUnread: unread?.threadsTotal ?? 0,
    };
    // Gmail names system labels after their ids ("INBOX", "CATEGORY_SOCIAL").
    const names: Record<string, string> = {
      INBOX: "Inbox",
      SENT: "Sent",
      DRAFT: "Drafts",
      SPAM: "Spam",
      TRASH: "Trash",
      CATEGORY_PERSONAL: "Personal",
      CATEGORY_SOCIAL: "Social",
      CATEGORY_PROMOTIONS: "Promotions",
      CATEGORY_UPDATES: "Updates",
      CATEGORY_FORUMS: "Forums",
    };
    const visible = labels.filter((label) => !HIDDEN_LABELS.has(label.id));
    return [all, ...visible].map((label) => ({
      id: label.id === ALL_MAIL ? ALL_MAIL : "l_" + label.id,
      name:
        label.type === "system" && label.name === label.id
          ? (names[label.id] ?? label.name)
          : label.name,
      parentId: null,
      role:
        label.id === ALL_MAIL
          ? writable
            ? "archive"
            : "all"
          : (ROLES[label.id] ?? null),
      sortOrder: label.id === "INBOX" ? 0 : 10,
      totalEmails: label.messagesTotal ?? 0,
      unreadEmails: label.messagesUnread ?? 0,
      totalThreads: label.threadsTotal ?? 0,
      unreadThreads: label.threadsUnread ?? 0,
      isSubscribed:
        (label as { labelListVisibility?: string }).labelListVisibility !==
        "labelHide",
      myRights: {
        mayReadItems: true,
        mayAddItems:
          writable &&
          (label.id === ALL_MAIL ||
            writableLabel(label) ||
            (this.composeEnabled && label.id === "DRAFT")),
        mayRemoveItems:
          writable &&
          label.id !== ALL_MAIL &&
          (writableLabel(label) ||
            (this.composeEnabled && label.id === "DRAFT")),
        maySetSeen: writable,
        maySetKeywords: writable,
        mayCreateChild: false,
        mayRename: writable && label.type === "user",
        mayDelete: writable && label.type === "user",
        maySubmit: writable && this.composeEnabled && label.id === "DRAFT",
      },
    }));
  }
  /**
   * Starts reading the rows and the conversation sizes of a page a query has
   * just listed, and returns the page.
   *
   * A client that lists a folder page asks for its messages next and for their
   * threads after that, each waiting on the one before - two round trips to
   * Google in a row, a second apiece on a cold page. The listing already names
   * both, so they are read together, while the answer to the query is still on
   * its way to the client; the `Email/get` and `Thread/get` that follow wait
   * for this instead of asking again. A count (`limit: 1`) warms nothing.
   *
   * Rows not read before are read through their threads (see
   * {@link prefetchThreadRows}): one batch answers both calls.
   */
  private warm<R extends { id: string; threadId: string }>(
    page: R[],
    /** The rows after this page, when the listing happened to return them. */
    next: R[] = [],
  ): R[] {
    if (!this.api.batch || page.length < LIST_FROM) return page;
    const indexed = this.threadIndexReady();
    const rows = page.map((r) => this.store.upstreamId(this.email, r.id));
    // Without the index the conversations are read along with the rows.
    const threads = indexed ? [] : [...new Set(page.map((r) => r.threadId))];
    // The same page may have been listed a moment ago, by another tab.
    const before = new Set([
      ...rows.flatMap((id) => this.reading.get(id) ?? []),
      ...threads.flatMap((id) => this.readingThreads.get(id) ?? []),
    ]);
    const flight: Promise<void> = (async () => {
      await Promise.all(before);
      // With the index the conversations are already known: only the rows
      // are read, at 20 units each instead of 40 a thread.
      if (indexed) return this.prefetch(page.map((r) => r.id), "metadata", true);
      const cold = page.filter(
        (r) =>
          !messageKeys("metadata", this.store.upstreamId(this.email, r.id)).some((key) =>
            this.store.has(this.email, key),
          ),
      );
      // A row of a conversation not read yet comes with it; one of a known
      // conversation is read on its own, at half the price.
      await this.prefetchThreadRows(
        cold
          .filter((r) => !this.store.has(this.email, `thread:v3:t_${r.threadId}`))
          .map((r) => r.threadId),
      );
      await Promise.all([
        this.prefetch(page.map((r) => r.id), "metadata", true),
        this.prefetchThreads(threads.map((id) => "t_" + id), true),
      ]);
    })()
      // Best effort: whoever needs the data asks again and reports the failure.
      .catch(() => {});
    // The calls that ask for these rows and conversations wait for this read
    // - and nothing else does: new mail read as it arrives, or another page,
    // is not held up behind a page it has nothing to do with.
    for (const id of rows) this.reading.set(id, flight);
    for (const id of threads) this.readingThreads.set(id, flight);
    void flight.finally(() => {
      for (const id of rows) if (this.reading.get(id) === flight) this.reading.delete(id);
      for (const id of threads)
        if (this.readingThreads.get(id) === flight) this.readingThreads.delete(id);
    });
    // The page after this one is where a scroll goes next. Its rows are read
    // once this page's are in, so scrolling finds them there instead of
    // waiting a second for Google - but only out of a minute that has plenty
    // left, and only with the index, when rows are all a page costs.
    if (indexed && next.length >= LIST_FROM)
      void flight
        .then(() =>
          (this.api.spare?.() ?? 0) >= READ_AHEAD_SPARE_UNITS
            ? this.prefetch(next.map((r) => r.id), "metadata")
            : undefined,
        )
        .catch(() => {});
    return page;
  }
  /**
   * Fills the cache for `ids` with one batch read per hundred messages.
   *
   * `Email/get` asks for a page at a time - fifty messages for a folder view -
   * and reading them one by one is what made opening a folder slow: each
   * message was its own round trip to Google. Here they travel together, and
   * the per-message path that follows finds every one of them cached.
   *
   * Best effort throughout: anything that fails, whole batch or single
   * sub-request, is simply left uncached for {@link message} to fetch and
   * report on in the usual way.
   */
  private async prefetch(
    ids: string[],
    format: MessageFormat,
    /** Set by {@link warm} for its own reads, which must not wait on themselves. */
    own = false,
  ): Promise<void> {
    if (!this.api.batch || ids.length < 2) return;
    const native = [
      ...new Set(
        ids
          .map((id) => this.store.upstreamId(this.email, id))
          .filter((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id)),
      ),
    ];
    // Some of these may be on their way already - read ahead of a scroll, or
    // asked for by another tab: wait for that answer rather than buy it twice.
    const underway = new Set(
      own ? [] : native.flatMap((id) => this.reading.get(id) ?? []),
    );
    if (underway.size) await Promise.all(underway);
    const wanted = native.filter(
      (id) =>
        // Asked without decrypting: on a warm page that was fifty
        // messages opened here only to be opened again below.
        !messageKeys(format, id).some((key) => this.store.has(this.email, key)),
    );
    for (let offset = 0; offset < wanted.length; offset += MAX_BATCH) {
      const page = wanted.slice(offset, offset + MAX_BATCH);
      const read = this.readRows(page, format);
      const settled = read.then(
        () => {},
        () => {},
      );
      for (const id of page) this.reading.set(id, settled);
      try {
        if (!(await read)) return;
      } finally {
        for (const id of page)
          if (this.reading.get(id) === settled) this.reading.delete(id);
      }
    }
  }
  /** One batch of {@link prefetch}. False when the rest should be left to per-message reads. */
  private async readRows(page: string[], format: MessageFormat): Promise<boolean> {
    const revision = this.store.revision(this.email);
    let answers: { status: number; data?: GmailMessage }[];
    try {
      answers = await this.api.batch!<GmailMessage>(
        page.map((id) => ({
          resource: `messages/${encodeURIComponent(id)}`,
          params: { format },
        })),
        5,
      );
    } catch (error) {
      // A batch Google throttled is the one failure that must not fall back
      // to per-message reads: they would spend the same exhausted budget.
      if (error instanceof JmapError && error.type === "serverUnavailable")
        throw error;
      return false;
    }
    if (this.store.revision(this.email) !== revision) return false;
    for (const [index, id] of page.entries()) {
      const answer = answers[index];
      if (answer?.data)
        this.store.cache(this.email, messageKey(format, id), answer.data, MESSAGE_TTL);
    }
    return true;
  }
  /**
   * Reads whole threads with their messages' metadata: who is in each
   * conversation and every member's list row, in one batch.
   *
   * Google prices a thread read at 40 units whether it returns bare ids or
   * every message's headers, and a message read at 20. A page of fifty rows
   * read as messages and then as threads is 3,000 units and two round trips;
   * read as threads that carry their messages it is at most 2,000 and one.
   * With 6,000 units to the minute, that is the difference between two cold
   * pages and three.
   *
   * Best effort like {@link prefetch}. `ids` are Gmail's own thread ids.
   */
  private async prefetchThreadRows(ids: string[]): Promise<void> {
    if (!this.api.batch) return;
    const wanted = [...new Set(ids)].filter((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id));
    if (wanted.length < 2) return;
    for (let offset = 0; offset < wanted.length; offset += MAX_BATCH) {
      const page = wanted.slice(offset, offset + MAX_BATCH);
      const revision = this.store.revision(this.email);
      let answers: { status: number; data?: { messages?: GmailMessage[] } }[];
      try {
        answers = await this.api.batch<{ messages?: GmailMessage[] }>(
          page.map((id) => ({
            resource: `threads/${encodeURIComponent(id)}`,
            params: { format: "metadata" },
          })),
          40,
        );
      } catch (error) {
        if (error instanceof JmapError && error.type === "serverUnavailable")
          throw error;
        return;
      }
      if (this.store.revision(this.email) !== revision) return;
      for (const [index, id] of page.entries()) {
        const thread = answers[index]?.data;
        if (!thread) continue;
        this.store.cache(this.email, `thread:v3:t_${id}`, threadMembers(thread), MESSAGE_TTL);
        for (const message of thread.messages ?? [])
          if (!this.store.has(this.email, messageKey("full", message.id)))
            this.store.cache(this.email, messageKey("metadata", message.id), message, MESSAGE_TTL);
      }
    }
  }
  /**
   * Fills the thread cache for `ids` with one batch read per hundred threads,
   * so a folder page's conversation sizes cost one round trip to Google
   * instead of fifty, four at a time. Best effort like {@link prefetch}.
   */
  private async prefetchThreads(ids: string[], own = false): Promise<void> {
    if (!this.api.batch || ids.length < 2) return;
    // A page's warm-up may be reading these very conversations.
    const underway = new Set(
      own ? [] : ids.flatMap((id) => this.readingThreads.get(id.slice(2)) ?? []),
    );
    if (underway.size) await Promise.all(underway);
    const wanted = [
      ...new Set(
        ids.filter(
          (id) =>
            /^t_[A-Za-z0-9_-]{1,128}$/.test(id) &&
            this.store.cached(this.email, `thread:v3:${id}`) === null,
        ),
      ),
    ];
    for (let offset = 0; offset < wanted.length; offset += MAX_BATCH) {
      const page = wanted.slice(offset, offset + MAX_BATCH);
      const revision = this.store.revision(this.email);
      let answers: { status: number; data?: { messages?: GmailMessage[] } }[];
      try {
        answers = await this.api.batch<{ messages?: GmailMessage[] }>(
          page.map((id) => ({
            resource: `threads/${encodeURIComponent(id.slice(2))}`,
            params: { format: "minimal" },
          })),
          10,
        );
      } catch (error) {
        if (error instanceof JmapError && error.type === "serverUnavailable")
          throw error;
        return;
      }
      if (this.store.revision(this.email) !== revision) return;
      for (const [index, id] of page.entries()) {
        const answer = answers[index];
        if (answer?.data)
          this.store.cache(
            this.email,
            `thread:v3:${id}`,
            threadMembers(answer.data),
            MESSAGE_TTL,
          );
      }
    }
  }
  /** See {@link MessageFormat}: ask for the leanest one that answers the read. */
  async message(
    id: string,
    format: MessageFormat = "full",
  ): Promise<GmailMessage> {
    id = this.store.upstreamId(this.email, id);
    await this.state();
    if (format === "metadata") {
      // A cached full message also answers metadata-only reads.
      const full = this.store.cached<GmailMessage>(this.email, messageKey("full", id));
      if (full) return full;
    }
    return this.cached(messageKey(format, id), MESSAGE_TTL, () =>
      this.api.get<GmailMessage>(`messages/${encodeURIComponent(id)}`, 5, {
        format,
      }),
    );
  }
  private async bytes(messageId: string, part: GmailPart): Promise<Buffer> {
    if ((part.body?.size ?? 0) > MAX_BLOB)
      throw new JmapError("tooLarge", "Gmail part exceeds the download limit");
    if (part.body?.data !== undefined)
      return Buffer.from(part.body.data, "base64url");
    if (!part.body?.attachmentId) return Buffer.alloc(0);
    const result = await this.cached(
      `part:${messageId}:${part.body.attachmentId}`,
      60 * 60_000,
      () =>
        this.api.get<{ data: string }>(
          `messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(part.body!.attachmentId!)}`,
          5,
        ),
    );
    const bytes = Buffer.from(result.data, "base64url");
    if (bytes.length > MAX_BLOB) throw new JmapError("tooLarge");
    return bytes;
  }
  async download(blob: string): Promise<{ body: Buffer; type: string }> {
    if (blob.startsWith("gu_")) {
      const upload = this.store.uploaded(this.email, blob);
      if (!upload) throw new JmapError("notFound");
      return upload;
    }
    const [id, part] = parseBlob(blob);
    let message: GmailMessage;
    try {
      message = await this.message(id); // proves account ownership / existence even for cached parts.
    } catch (e) {
      // A draft that was replaced: its parts were kept when the replacement was built (see GmailStore.keepPart).
      const kept =
        e instanceof JmapError && e.type === "notFound" ? this.store.uploaded(this.email, blob) : null;
      if (kept) return kept;
      throw e;
    }
    if (part === null) {
      if ((message.sizeEstimate ?? 0) > MAX_BLOB)
        throw new JmapError("tooLarge");
      const raw = await this.cached(`raw:${id}`, 60 * 60_000, () =>
        this.api.get<{ raw: string }>(
          `messages/${encodeURIComponent(id)}`,
          5,
          { format: "raw" },
        ),
      );
      const body = Buffer.from(raw.raw, "base64url");
      if (body.length > MAX_BLOB) throw new JmapError("tooLarge");
      return { body, type: "message/rfc822" };
    }
    const p = partTree(message).parts.get(part);
    if (!p) throw new JmapError("notFound");
    return {
      body: await this.bytes(id, p),
      type: p.mimeType ?? "application/octet-stream",
    };
  }
  private async query(
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.account(args);
    // Translating an arbitrary filter into a Gmail search needs every label's
    // name. The folder and unread paths below need one label's counters or
    // none at all, so the full listing - one Gmail call per label - is built
    // only if something really asks for it.
    let search: string | undefined;
    const q = async () =>
      // Names only: the counters `labels()` adds cost a call per label, and
      // a push preview asks "what arrived in this folder since then" on
      // every notification.
      (search ??= gmailFilter(args.filter, await this.labelList()));
    const sort = args.sort ?? [{ property: "receivedAt", isAscending: false }];
    if (
      !Array.isArray(sort) ||
      sort.length > 1 ||
      sort.some((s) => !s || s.property !== "receivedAt" || s.collation != null)
    )
      throw unsupportedSort();
    if (
      sort.some(
        (s) =>
          s.isAscending !== undefined && typeof s.isAscending !== "boolean",
      )
    )
      throw invalidArguments("Invalid sort direction");
    const ascending = sort.length > 0 && sort[0].isAscending !== false;
    const limit = args.limit === undefined ? MAX_GET : args.limit;
    if (!Number.isSafeInteger(limit) || (limit as number) < 0)
      throw invalidArguments("Invalid limit");
    if (
      args.collapseThreads !== undefined &&
      typeof args.collapseThreads !== "boolean"
    )
      throw invalidArguments("Invalid collapseThreads");
    const state = await this.state();
    // A tag is a Gmail label, so "messages with this tag" (and "unread ones")
    // is a folder query on that label: exact counters, no search. Clients
    // count every tag this way, often for tags another account defines; one
    // the account does not have matches nothing and needs no call at all.
    // Tag views and their badges leave Trash and Spam out (#1156 upstream).
    // Gmail lists without them when asked, so that condition is a listing
    // flag on the label path, not a reason to enumerate every tagged message.
    const binless = withoutSpamTrash(args.filter);
    const asLabel = await this.labelKeywordFilter(binless ?? args.filter);
    const skipSpamTrash = binless !== undefined && asLabel != null;
    if (asLabel === null)
      return {
        accountId: this.accountId,
        queryState: hash([state, "no-label"]),
        canCalculateChanges: false,
        position: 0,
        ids: [],
        ...(args.calculateTotal === true ? { total: 0 } : {}),
      };
    // Common folder view: use exact label/profile counts and fetch only the
    // requested pages. A large Inbox must not require a full account scan.
    const f = (asLabel ?? args.filter) as Record<string, unknown> | undefined;
    // "Unread in a folder" is the shape a notification preview and every unread
    // badge use. Gmail keeps UNREAD as a label, so it lists exactly like a folder
    // and its count is the label's own messagesUnread - no search, no full scan.
    const unreadIn = ((): string | undefined => {
      if (
        !f ||
        f.operator !== "AND" ||
        !Array.isArray(f.conditions) ||
        f.conditions.length !== 2
      )
        return undefined;
      const parts = f.conditions as Record<string, unknown>[];
      const box = parts.find(
        (c) =>
          c && Object.keys(c).length === 1 && typeof c.inMailbox === "string",
      );
      const unread = parts.find(
        (c) => c && Object.keys(c).length === 1 && c.notKeyword === "$seen",
      );
      return box && unread ? (box.inMailbox as string) : undefined;
    })();
    // "Read in a folder" is the other half of an unread-first folder view: the
    // client lists the unread mail on top and pages through the read mail
    // below. Gmail has no label for read mail, but the folder's counters give
    // the exact total and `is:read` narrows the label listing, so a page costs
    // one listing instead of an enumeration of every read message (68k ids,
    // ~30 s, on a large Inbox - again on every change of the account).
    const readIn = ((): string | undefined => {
      if (
        !f ||
        f.operator !== "AND" ||
        !Array.isArray(f.conditions) ||
        f.conditions.length !== 2
      )
        return undefined;
      const parts = f.conditions as Record<string, unknown>[];
      const box = parts.find(
        (c) =>
          c && Object.keys(c).length === 1 && typeof c.inMailbox === "string",
      );
      const read = parts.find(
        (c) => c && Object.keys(c).length === 1 && c.hasKeyword === "$seen",
      );
      const id = box && read ? (box.inMailbox as string) : undefined;
      // Only a real label has the counters the total comes from.
      return id && id !== ALL_MAIL && /^l_[A-Za-z0-9_-]+$/.test(id)
        ? id
        : undefined;
    })();
    const simple =
      !f ||
      Object.keys(f).length === 0 ||
      (Object.keys(f).length === 1 && typeof f.inMailbox === "string") ||
      unreadIn !== undefined ||
      readIn !== undefined;
    const pos = args.position ?? 0;
    const anchored = args.anchor !== undefined;
    const anchorOffset = args.anchorOffset ?? 0;
    if (anchored && !Number.isSafeInteger(anchorOffset))
      throw invalidArguments("Invalid anchorOffset");
    if (
      simple &&
      !ascending &&
      !args.collapseThreads &&
      (anchored || (Number.isSafeInteger(pos) && (pos as number) >= 0))
    ) {
      const box =
        unreadIn ??
        readIn ??
        (typeof f?.inMailbox === "string" ? f.inMailbox : undefined);
      // A mailbox id carries the Gmail label id, so one `labels.get` answers
      // "how many (unread) messages are in this folder" without listing the
      // account's other labels.
      const labelId =
        box && box !== ALL_MAIL && /^l_[A-Za-z0-9_-]+$/.test(box)
          ? box.slice(2)
          : undefined;
      const count = Math.min(limit as number, MAX_QUERY);
      // Ask Gmail for no more than the page needs: a count asks for one id,
      // and listing 500 of a large label to return one takes seconds.
      // A page that will be shown asks for the ids of the one after it in
      // the same call: they cost nothing more and let {@link warm} read
      // ahead of a scroll.
      const ahead = count >= LIST_FROM ? count : 0;
      // A page by anchor doesn't know where it starts: it lists whole pages
      // until the anchor turns up.
      const pageSize = String(
        anchored
          ? 500
          : Math.min(500, Math.max(1, (pos as number) + count + ahead)),
      );
      type Listing = Record<string, string | string[]>;
      // A folder other than Trash and Spam lists without them, as Gmail
      // does and as the label's own counters count. A draft moved to Trash
      // keeps its DRAFT label for 30 days, so Drafts would otherwise show it.
      const labelListing = (id: string): Listing => ({
        labelIds: unreadIn ? [id, "UNREAD"] : id,
        ...(readIn ? { q: "is:read" } : {}),
        ...(skipSpamTrash || (id !== "TRASH" && id !== "SPAM")
          ? { includeSpamTrash: "false" }
          : {}),
      });
      const listPage = (listing: Listing, cursor: string) =>
        this.cached<{
          messages?: { id: string; threadId: string }[];
          nextPageToken?: string;
        }>(
          // Keyed by account state: a listing by label that survives here is
          // one no history record has touched, so it cannot go stale.
          `page:${state}:${hash(listing)}:${pageSize}:${hash(cursor)}`,
          listing.q ? SEARCH_TTL : MESSAGE_TTL,
          () =>
            this.api.get("messages", 5, {
              includeSpamTrash: "true",
              ...listing,
              maxResults: pageSize,
              ...(cursor ? { pageToken: cursor } : {}),
            }),
        );
      // The folder's counters and its first page do not depend on each
      // other: asked together, a refreshed folder waits for one answer from
      // Google instead of two in a row. The loop below picks this read up.
      // Not for a count (`limit: 1`): an empty folder needs no listing at all.
      if (labelId && count >= LIST_FROM)
        void listPage(labelListing(labelId), "").catch(() => {});
      const label = labelId ? await this.labelDetail(labelId) : undefined;
      const total = readIn
        ? label &&
          label.messagesTotal !== undefined &&
          label.messagesUnread !== undefined
          ? Math.max(0, label.messagesTotal - label.messagesUnread)
          : undefined
        : unreadIn
        ? label
          ? label.messagesUnread
          : (await this.labelDetail("UNREAD"))?.messagesTotal
        : label
          ? label.messagesTotal
          : (await this.profile()).messagesTotal;
      if (total !== undefined) {
        // A folder page lists by label id: exact membership that matches the label's counts, with no
        // dependence on search syntax, label names or search-index lag. The
        // one exception is the read half of a folder: Gmail has no label for
        // read mail, so that listing is the label narrowed by `is:read`, and
        // its total (counters) can run a moment ahead of its rows (search).
        const listing: Listing = label
          ? labelListing(label.id)
          : { q: await q() };
        const original = this.store.originalIds(this.email);
        // Where the page starts: the position, or for a page by anchor the
        // anchor's place in the listing once a listed page has shown it.
        let start: number | undefined = anchored ? undefined : (pos as number);
        const refs = new Map<string, { id: string; threadId: string }>();
        let token = "";
        const tokens = new Set<string>();
        if (anchored || (count && (pos as number) < total))
          do {
            const cursor = token;
            const page = await listPage(listing, cursor);
            for (const reference of page.messages ?? []) {
              if (refs.has(reference.id)) continue;
              refs.set(reference.id, reference);
              if (start === undefined && "m_" + original(reference.id) === args.anchor)
                start = Math.max(0, refs.size - 1 + (anchorOffset as number));
            }
            token = page.nextPageToken ?? "";
            if (start === undefined && refs.size >= ANCHOR_WALK) break;
            if (token && tokens.has(token))
              throw new JmapError(
                "serverUnavailable",
                "Gmail repeated a pagination cursor",
              );
            tokens.add(token);
            if (tokens.size > 2000)
              throw new JmapError(
                "serverUnavailable",
                "Query exceeds the experimental index limit",
              );
          } while (
            token &&
            (start === undefined || refs.size < Math.min(total, start + count))
          );
        // The whole folder is listed and the anchor isn't in it.
        if (start === undefined && !token) throw new JmapError("anchorNotFound");
        // An anchor further down than the walk goes: enumerate the folder below.
        if (start !== undefined)
          return {
            accountId: this.accountId,
            // The filter identity, without paying for the search translation on
            // the label path: a folder page and an unread page of the same
            // folder are different queries.
            queryState: hash([
              state,
              label
                ? [
                    "label",
                    label.id,
                    unreadIn ? "unread" : readIn ? "read" : "all",
                    skipSpamTrash,
                  ]
                : search,
            ]),
            canCalculateChanges: false,
            position: start,
            ids: this.warm(
              [...refs.values()].slice(start, start + count),
              [...refs.values()].slice(start + count, start + count + ahead),
            ).map((r) => "m_" + original(r.id)),
            ...(args.calculateTotal === true ? { total } : {}),
            ...((limit as number) > MAX_QUERY ? { limit: MAX_QUERY } : {}),
          };
      }
    }
    // Enumerate IDs only: exact totals and reverse/anchor pagination without
    // fetching metadata for the entire mailbox. Never expose resultSizeEstimate as total.
    const gmailQuery = await q();
    const bins = searchesBins(args.filter);
    const references = await this.cached<{ id: string; threadId: string }[]>(
      `query:${state}:${hash(gmailQuery)}${bins ? "" : ":nobins"}`,
      gmailQuery ? SEARCH_TTL : MESSAGE_TTL,
      async () => {
        const result = new Map<string, { id: string; threadId: string }>();
        let pageToken = "";
        const tokens = new Set<string>();
        do {
          const page = await this.api.get<{
            messages?: { id: string; threadId: string }[];
            nextPageToken?: string;
          }>("messages", 5, {
            q: gmailQuery,
            includeSpamTrash: bins ? "true" : "false",
            maxResults: "500",
            ...(pageToken ? { pageToken } : {}),
          });
          for (const message of page.messages ?? [])
            result.set(message.id, message);
          pageToken = page.nextPageToken ?? "";
          if (pageToken && tokens.has(pageToken))
            throw new JmapError(
              "serverUnavailable",
              "Gmail repeated a pagination cursor",
            );
          if (pageToken) tokens.add(pageToken);
          if (tokens.size > 2000)
            throw new JmapError(
              "serverUnavailable",
              "Query exceeds the experimental index limit",
            );
        } while (pageToken);
        return [...result.values()];
      },
    );
    const ordered = ascending ? [...references].reverse() : references;
    const seenThreads = new Set<string>();
    const original = this.store.originalIds(this.email);
    const ids = ordered
      .filter((r) => {
        if (!args.collapseThreads) return true;
        if (seenThreads.has(r.threadId)) return false;
        seenThreads.add(r.threadId);
        return true;
      })
      .map((r) => "m_" + original(r.id));
    let position = args.position ?? 0;
    if (!Number.isSafeInteger(position))
      throw invalidArguments("Invalid position");
    if (args.anchor !== undefined) {
      const anchor = ids.indexOf(String(args.anchor));
      if (anchor < 0) throw new JmapError("anchorNotFound");
      const offset = args.anchorOffset ?? 0;
      if (!Number.isSafeInteger(offset))
        throw invalidArguments("Invalid anchorOffset");
      position = Math.max(0, anchor + (offset as number));
    } else if ((position as number) < 0)
      position = Math.max(0, ids.length + (position as number));
    const actualLimit = Math.min(limit as number, MAX_QUERY);
    return {
      accountId: this.accountId,
      queryState: hash(ids),
      canCalculateChanges: false,
      position,
      ids: ids.slice(position as number, (position as number) + actualLimit),
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
      ...((limit as number) > MAX_QUERY ? { limit: MAX_QUERY } : {}),
    };
  }
  private set(
    kind: "Email" | "Mailbox",
    args: Record<string, unknown>,
  ): Promise<unknown> {
    this.account(args);
    return this.exclusive(() => this.applySet(kind, args));
  }
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    // Reject rather than throw: callers such as the schedule worker chain .catch() onto the result.
    if (this.queuedWrites >= 10)
      return Promise.reject(
        new JmapError("serverUnavailable", "Too many pending updates"),
      );
    this.queuedWrites++;
    const task = this.writeTail.then(work);
    this.writeTail = task.catch(() => {});
    return task.finally(() => {
      this.queuedWrites--;
    });
  }
  private async applySet(
    kind: "Email" | "Mailbox",
    a: Record<string, unknown>,
  ): Promise<unknown> {
    if (!(await this.writable()) || !this.api.mutate)
      throw new JmapError("accountReadOnly");
    const records = (v: unknown): Record<string, unknown> => {
      if (v == null) return {};
      if (typeof v !== "object" || Array.isArray(v))
        throw invalidArguments("Invalid set object");
      return v as Record<string, unknown>;
    };
    const create = records(a.create),
      update = records(a.update),
      destroy = a.destroy ?? [];
    if (!Array.isArray(destroy) || destroy.some((id) => typeof id !== "string"))
      throw invalidArguments("Invalid destroy IDs");
    if (
      Object.keys(create).length + Object.keys(update).length + destroy.length >
      20
    )
      throw new JmapError("requestTooLarge");
    const oldState =
      kind === "Email" ? await this.state() : await this.mailboxState();
    if (a.ifInState != null && a.ifInState !== oldState)
      throw new JmapError("stateMismatch");
    if (
      a.onDestroyRemoveEmails !== undefined &&
      typeof a.onDestroyRemoveEmails !== "boolean"
    )
      throw invalidArguments("Invalid onDestroyRemoveEmails");
    const created: Record<string, unknown> = Object.create(null),
      updated: Record<string, unknown> = Object.create(null);
    const notCreated: Record<string, unknown> = Object.create(null),
      notUpdated: Record<string, unknown> = Object.create(null),
      notDestroyed: Record<string, unknown> = Object.create(null);
    const destroyed: string[] = [];
    const error = (e: unknown) =>
      e instanceof JmapError
        ? e.toMethodError()
        : { type: "serverFail", description: "Gmail update failed" };
    // Before and after: a read that starts while the write is in flight must
    // not cache what it saw. A message write forgets that message and the
    // listings; a label write can rename or empty a label on any message, so
    // it still empties the account.
    const mutate = async <T>(
      resource: string,
      cost: number,
      method: "POST" | "PATCH" | "DELETE",
      data?: unknown,
      message?: { id: string; threadId?: string },
    ): Promise<T> => {
      const forget = () =>
        message
          ? this.store.forget(
              this.email,
              [message.id],
              message.threadId ? [message.threadId] : [],
            )
          : this.store.invalidate(this.email);
      forget();
      try {
        return await this.api.mutate!<T>(resource, cost, method, data);
      } finally {
        forget();
      }
    };
    // A label change on one message. Its cached copy is not forgotten but
    // given the labels Gmail answers with: the next list of the folder then
    // finds the row where it left it instead of reading it again. Before and
    // after, the listings and the profile are dropped, as for any write.
    const relabel = async (
      message: GmailMessage,
      delta: { addLabelIds: string[]; removeLabelIds: string[] },
    ): Promise<GmailMessage> => {
      this.store.forget(this.email, [], []);
      let result: GmailMessage;
      try {
        result = await this.api.mutate!<GmailMessage>(
          `messages/${encodeURIComponent(message.id)}/modify`,
          5,
          "POST",
          delta,
        );
      } catch (error) {
        // Unknown outcome: read it again next time.
        this.store.forget(
          this.email,
          [message.id],
          message.threadId ? [message.threadId] : [],
        );
        throw error;
      }
      this.store.forget(this.email, [], []);
      if (Array.isArray(result.labelIds))
        this.store.setLabels(this.email, message.id, result.labelIds);
      else this.store.forget(this.email, [message.id], []);
      return result;
    };
    // Label metadata of the current state validates membership and prevents
    // editing system labels. Names and types are all a write needs: the
    // counters `labels()` adds cost one read per label, again after every
    // write, since each write moves the state.
    let labels =
      kind === "Mailbox" || Object.keys(update).length
        ? await this.labelList()
        : [];
    const tag = await this.tags();
    for (const [id, input] of Object.entries(create)) {
      try {
        if (kind === "Email") {
          if (!(await this.canCompose()))
            throw new JmapError("forbidden", "Creating mail is not supported");
          created[id] = await this.composer.create(
            input as Record<string, unknown>,
          );
          continue;
        }
        const label = await mutate<GmailLabel>(
          "labels",
          5,
          "POST",
          labelInput(input, true),
        );
        labels = [...labels, label];
        created[id] = {
          id: "l_" + label.id,
          parentId: null,
          role: null,
          isSubscribed: true,
        };
      } catch (e) {
        notCreated[id] = error(e);
      }
    }
    const applyUpdate = async (id: string, patch: unknown): Promise<void> => {
      try {
        if (kind === "Mailbox") {
          const label = labels.find((l) => "l_" + l.id === id);
          if (!label) throw new JmapError("notFound");
          if (label.type !== "user")
            throw new JmapError("forbidden", "System labels are read-only");
          const result = await mutate<GmailLabel>(
            `labels/${encodeURIComponent(label.id)}`,
            5,
            "PATCH",
            labelInput(patch, false),
          );
          labels = labels.map((l) =>
            l.id === label.id ? { ...l, ...result } : l,
          );
          updated[id] = null;
        } else {
          if (!/^m_[A-Za-z0-9_-]{1,128}$/.test(id))
            throw new JmapError("notFound");
          // The labels the message has now, to tell what the patch changes.
          // A patch that names single keywords or mailboxes ("keywords/$seen",
          // how a client marks mail read or starred) says what each label
          // should become, so the cached copy will do: it follows Gmail's
          // history label by label (see `classify`). It can be a sync behind,
          // so every label the patch names is sent, not only the ones the
          // cached copy says differ: a mail read elsewhere a moment ago and
          // marked unread here must still become unread. That spares 20
          // units and a round trip for every mail marked read.
          // A patch that replaces `mailboxIds` or `keywords` whole - how a
          // client moves, archives or bins mail - is different: every label
          // it does not name is to go, so a label put on the message since
          // the last sync (up to thirty seconds ago without push) would be
          // left behind. Those read the labels from Gmail, as before.
          const native = this.store.upstreamId(this.email, upstreamId(id, "m_"));
          const whole =
            !!patch &&
            typeof patch === "object" &&
            ("mailboxIds" in patch || "keywords" in patch);
          const held = whole
            ? null
            : (this.store.cached<GmailMessage>(this.email, messageKey("metadata", native)) ??
              this.store.cached<GmailMessage>(this.email, messageKey("full", native)));
          const message: GmailMessage = held
            ? { id: held.id, threadId: held.threadId, labelIds: held.labelIds, internalDate: held.internalDate }
            : await this.api.get<GmailMessage>(
                `messages/${encodeURIComponent(native)}`,
                5,
                { format: "minimal" },
              );
          const delta = emailPatch(message, patch, labels, held !== null, this.labelTags);
          const result =
            delta.addLabelIds.length || delta.removeLabelIds.length
              ? await relabel(message, delta)
              : message;
          const mapped = await mapMessage(
            { ...result, internalDate: result.internalDate ?? "0" },
            { properties: ["mailboxIds", "keywords"] },
            async () => Buffer.alloc(0),
            tag,
          );
          updated[id] = {
            mailboxIds: mapped.mailboxIds,
            keywords: mapped.keywords,
          };
        }
      } catch (e) {
        notUpdated[id] = error(e);
      }
    };
    // Label changes on different messages do not depend on each other: sent a
    // few at a time, marking twenty mails read takes one round trip's time
    // instead of twenty. Mailbox updates stay in order.
    const updates = Object.entries(update);
    if (kind === "Email")
      for (let i = 0; i < updates.length; i += WRITES_AT_ONCE)
        await Promise.all(
          updates.slice(i, i + WRITES_AT_ONCE).map(([id, patch]) => applyUpdate(id, patch)),
        );
    else for (const [id, patch] of updates) await applyUpdate(id, patch);
    for (const id of destroy) {
      try {
        if (kind === "Email") {
          if (!(await this.canCompose()))
            throw new JmapError(
              "forbidden",
              "Permanent deletion is disabled; move to Trash instead",
            );
          await this.composer.destroy(id);
          destroyed.push(id);
          continue;
        }
        const label = labels.find((l) => "l_" + l.id === id);
        if (!label) throw new JmapError("notFound");
        if (label.type !== "user")
          throw new JmapError("forbidden", "System labels are read-only");
        const detail = await this.api.get<GmailLabel>(
          `labels/${encodeURIComponent(label.id)}`,
          1,
        );
        if ((detail.messagesTotal ?? 0) > 0 && a.onDestroyRemoveEmails !== true)
          throw new JmapError("mailboxHasEmail");
        await mutate(`labels/${encodeURIComponent(label.id)}`, 5, "DELETE");
        destroyed.push(id);
        labels = labels.filter((l) => l.id !== label.id);
      } catch (e) {
        notDestroyed[id] = error(e);
      }
    }
    // Never hide successful writes if the follow-up profile read is temporarily unavailable.
    let newState: string;
    try {
      newState =
        kind === "Email" ? await this.state() : await this.mailboxState();
    } catch {
      newState = "w" + this.store.revision(this.email);
    }
    return {
      accountId: this.accountId,
      oldState,
      newState,
      created: Object.keys(created).length ? created : null,
      updated: Object.keys(updated).length ? updated : null,
      destroyed: destroyed.length ? destroyed : null,
      notCreated: Object.keys(notCreated).length ? notCreated : null,
      notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
      notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
    };
  }
  private async emailChanges(a: Record<string, unknown>): Promise<unknown> {
    this.account(a);
    const oldState = a.sinceState;
    if (typeof oldState !== "string" || !/^g[0-9]+(?:r[0-9]+)?$/.test(oldState))
      throw new JmapError("cannotCalculateChanges");
    const max = a.maxChanges ?? 10000;
    if (!Number.isSafeInteger(max) || (max as number) < 1)
      throw invalidArguments("Invalid maxChanges");
    const current = await this.state();
    if (oldState === current)
      return {
        accountId: this.accountId,
        oldState,
        newState: current,
        hasMoreChanges: false,
        created: [],
        updated: [],
        destroyed: [],
      };
    const start = /^g([0-9]+)/.exec(oldState)![1]!;
    if (start === /^g([0-9]+)/.exec(current)![1])
      throw new JmapError("cannotCalculateChanges");
    const history = await readHistory(this.api, start);
    const delta = emailDelta(history.records, (id) =>
      this.store.originalId(this.email, id),
    );
    if (
      delta.created.length + delta.updated.length + delta.destroyed.length >
      (max as number)
    )
      throw new JmapError(
        "cannotCalculateChanges",
        "Too many changes; reload the current mailbox",
      );
    await this.noteDeliveries(history.records, start);
    // Do not claim that a later history cursor is already reflected in local cached reads.
    this.applyHistory(history.historyId, classify(history.records));
    return {
      accountId: this.accountId,
      oldState,
      newState:
        "g" +
        history.historyId +
        (this.store.revision(this.email)
          ? "r" + this.store.revision(this.email)
          : ""),
      hasMoreChanges: false,
      ...delta,
    };
  }
  private async mailboxChanges(a: Record<string, unknown>): Promise<unknown> {
    this.account(a);
    const oldState = a.sinceState;
    if (typeof oldState !== "string")
      throw invalidArguments("Missing sinceState");
    const max = a.maxChanges ?? 10000;
    if (!Number.isSafeInteger(max) || (max as number) < 1)
      throw invalidArguments("Invalid maxChanges");
    const before = this.store.mailboxSnapshot(this.email, oldState);
    const newState = await this.mailboxState();
    if (!before) throw new JmapError("cannotCalculateChanges");
    const after = this.store.mailboxSnapshot(this.email, newState)!;
    const created = Object.keys(after).filter((id) => !(id in before)),
      destroyed = Object.keys(before).filter((id) => !(id in after)),
      updated = Object.keys(after).filter(
        (id) => id in before && after[id] !== before[id],
      );
    if (created.length + destroyed.length + updated.length > (max as number))
      throw new JmapError("cannotCalculateChanges");
    return {
      accountId: this.accountId,
      oldState,
      newState,
      hasMoreChanges: false,
      created,
      updated,
      destroyed,
      updatedProperties: null,
    };
  }
  methods(): MethodTable {
    const changes = async (a: Record<string, unknown>) => {
      this.account(a);
      const state = await this.state();
      if (a.sinceState !== state) throw new JmapError("cannotCalculateChanges");
      return {
        accountId: this.accountId,
        oldState: state,
        newState: state,
        hasMoreChanges: false,
        created: [],
        updated: [],
        destroyed: [],
      };
    };
    const readOnly = async (a: Record<string, unknown>) => {
      this.account(a);
      throw new JmapError("accountReadOnly");
    };
    return {
      ...this.composer.methods(),
      ...this.subscriptions.methods(() => this.pushEnabled),
      "Core/echo": async (a) => a,
      "Mailbox/get": async (a) => {
        this.account(a);
        const ids = this.ids(a, MAX_MAILBOX_GET);
        const properties = this.properties(a);
        const records = await this.mailboxes();
        const selected = ids
          ? records.filter((r) => ids.includes(r.id as string))
          : records;
        if (selected.length > MAX_MAILBOX_GET)
          throw new JmapError("requestTooLarge");
        return {
          accountId: this.accountId,
          state: this.stateOf(records),
          list: selected.map((r) => this.project(r, properties)),
          notFound: (ids ?? []).filter(
            (id) => !records.some((r) => r.id === id),
          ),
        };
      },
      "Mailbox/query": async (a) => {
        this.account(a);
        // Filtering, sorting and the id list read names, roles and visibility -
        // never a counter - so this takes the listing that costs one Gmail call.
        const records = mailboxSort(
          mailboxFilter(await this.mailboxes({ counts: false }), a.filter),
          a.sort,
        );
        const position = a.position ?? 0;
        // No caller limit means "every mailbox that matches"; a default of 100
        // silently hid the tail of a large label set from paginating clients.
        const limit = a.limit ?? MAX_MAILBOX_GET;
        if (
          !Number.isSafeInteger(position) ||
          !Number.isSafeInteger(limit) ||
          (position as number) < 0 ||
          (limit as number) < 0
        )
          throw invalidArguments("Invalid mailbox pagination");
        return {
          accountId: this.accountId,
          // A query state tracks the result - the set of matching mailboxes -
          // not their contents, so it is the ids that have to hash here.
          queryState: hash(records.map((r) => r.id)),
          canCalculateChanges: false,
          position,
          ids: records
            .slice(
              position as number,
              (position as number) + Math.min(limit as number, MAX_MAILBOX_GET),
            )
            .map((r) => r.id),
          ...(a.calculateTotal ? { total: records.length } : {}),
        };
      },
      "Email/query": (a) => this.query(a),
      "Email/get": async (a) => {
        this.account(a);
        const properties = this.properties(a);
        // Before the messages: a change that lands while they are read must
        // still show up in the client's next `Email/changes`.
        const state = await this.state();
        // List rows ask only for what the headers hold (and `hasAttachment`,
        // which they answer closely enough): Gmail's metadata format serves
        // them at a third of the price of the whole message.
        const format: MessageFormat =
          properties && properties.every(rowProperty) ? "metadata" : "full";
        let ids = this.ids(a);
        if (ids === null) {
          if ((await this.profile()).messagesTotal > MAX_GET)
            throw new JmapError("requestTooLarge");
          ids = (await this.query({ accountId: this.accountId }))
            .ids as string[];
        }
        const list: Record<string, unknown>[] = [];
        const notFound: string[] = [];
        const tag = await this.tags();
        // An id Gmail can't have is left to the loop below, which answers `notFound` for it alone.
        await this.prefetch(
          ids.filter((id) => /^m_[A-Za-z0-9_-]{1,128}$/.test(id)).map((id) => upstreamId(id, "m_")),
          format,
        );
        // Keep the outstanding work bounded even for a large caller-supplied batch.
        for (let i = 0; i < ids.length; i += MAX_CONCURRENT) {
          const batch = await Promise.all(
            ids.slice(i, i + MAX_CONCURRENT).map(async (id) => {
              try {
                const message = await this.message(
                  upstreamId(id, "m_"),
                  format,
                );
                const result = await mapMessage(
                  message,
                  a,
                  (part) => this.bytes(message.id, part),
                  tag,
                );
                result.id =
                  "m_" + this.store.originalId(this.email, message.id);
                return result;
              } catch (error) {
                if (
                  error instanceof JmapError &&
                  (error.type === "notFound" ||
                    (error.type === "invalidArguments" &&
                      !/^m_[A-Za-z0-9_-]{1,128}$/.test(id)))
                ) {
                  notFound.push(id);
                  return null;
                }
                throw error;
              }
            }),
          );
          for (const record of batch) if (record) list.push(record);
        }
        return {
          accountId: this.accountId,
          state,
          list,
          notFound,
        };
      },
      /**
       * Every keyword in the account, with its counts: what a client would
       * otherwise have to walk the whole mailbox to learn.
       *
       * Gmail keeps exactly this - a label knows its own totals - so the walk
       * is one label listing instead of thousands of messages, and the answer
       * covers labels no recent message carries, which a walk would miss
       * entirely. Tags come back named and coloured as Gmail has them, so a
       * client can adopt them as they are rather than guess from an id.
       */
      "Keyword/get": async (a) => {
        this.account(a);
        if (a.ids != null && !Array.isArray(a.ids))
          throw invalidArguments("ids must be an array of strings or null");
        const wanted =
          a.ids == null ? null : new Set((a.ids as unknown[]).map(String));
        const [labels, profile] = await Promise.all([
          this.labels(),
          this.profile(),
        ]);
        const list: Record<string, unknown>[] = [];
        const add = (
          id: string,
          name: string,
          color: string | null,
          total: number,
          unread: number,
          provider: boolean,
        ) => {
          if (wanted && !wanted.has(id)) return;
          list.push({
            id,
            name,
            color,
            total,
            unread,
            isProviderLabel: provider,
            source: "provider",
          });
        };
        for (const label of labels) {
          const keyword = this.labelTags && label.type === "user" ? labelKeyword(label.name) : null;
          if (keyword)
            add(
              keyword,
              label.name,
              label.color?.backgroundColor ?? null,
              label.messagesTotal ?? 0,
              label.messagesUnread ?? 0,
              true,
            );
        }
        // The states Gmail keeps as labels of its own are keywords here, and
        // it knows their counts as exactly as it knows a label's.
        const state = (id: string) => labels.find((l) => l.id === id);
        const unread = state("UNREAD");
        const starred = state("STARRED");
        const important = state("IMPORTANT");
        const drafts = state("DRAFT");
        if (unread)
          add(
            "$seen",
            "$seen",
            null,
            Math.max(0, profile.messagesTotal - (unread.messagesTotal ?? 0)),
            0,
            false,
          );
        if (starred)
          add("$flagged", "$flagged", null, starred.messagesTotal ?? 0, starred.messagesUnread ?? 0, false);
        if (important)
          add("$important", "$important", null, important.messagesTotal ?? 0, important.messagesUnread ?? 0, false);
        if (drafts)
          add("$draft", "$draft", null, drafts.messagesTotal ?? 0, drafts.messagesUnread ?? 0, false);
        return {
          accountId: this.accountId,
          state: this.stateOf(await this.mailboxesOf(labels, profile)),
          totalEmails: profile.messagesTotal,
          list,
          notFound: wanted
            ? [...wanted].filter((id) => !list.some((k) => k.id === id))
            : [],
        };
      },
      "Thread/get": async (a) => {
        this.account(a);
        const ids = this.ids(a);
        const properties = this.properties(a);
        if (ids === null) throw new JmapError("requestTooLarge");
        const list: Record<string, unknown>[] = [];
        const notFound: string[] = [];
        const state = await this.state();
        // From the index when there is one: no call to Gmail at all. A
        // conversation it does not know is asked of Gmail as before, which
        // also covers a thread that does not exist.
        const known = new Map<string, string[]>();
        if (this.threadIndexReady())
          for (const id of ids) {
            if (!/^t_[A-Za-z0-9_-]{1,128}$/.test(id)) continue;
            const members = this.store.threadIndexMembers(this.email, id.slice(2));
            if (members.length) known.set(id, this.byDate(members));
          }
        await this.prefetchThreads(ids.filter((id) => !known.has(id)));
        const read = async (
          id: string,
        ): Promise<Record<string, unknown> | null> => {
          const members = known.get(id);
          if (members)
            return this.project(
              {
                id,
                emailIds: members.map(
                  (m) => "m_" + this.store.originalId(this.email, m),
                ),
              },
              properties,
            );
          try {
            const thread = await this.cached<ThreadMembers>(
              `thread:v3:${id}`,
              MESSAGE_TTL,
              async () =>
                threadMembers(
                  await this.api.get<{ messages?: GmailMessage[] }>(
                    `threads/${encodeURIComponent(upstreamId(id, "t_"))}`,
                    10,
                    { format: "minimal" },
                  ),
                ),
            );
            const messages = [...thread.messages].sort(
              (a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0),
            );
            return this.project(
              {
                id,
                emailIds: messages.map(
                  (m) => "m_" + this.store.originalId(this.email, m.id),
                ),
              },
              properties,
            );
          } catch (error) {
            if (
              error instanceof JmapError &&
              (error.type === "notFound" ||
                (error.type === "invalidArguments" &&
                  !/^t_[A-Za-z0-9_-]{1,128}$/.test(id)))
            ) {
              notFound.push(id);
              return null;
            }
            throw error;
          }
        };
        // Threads are independent reads: fetch a few at a time and keep the list in request order.
        for (let i = 0; i < ids.length; i += 4)
          for (const record of await Promise.all(ids.slice(i, i + 4).map(read)))
            if (record) list.push(record);
        return { accountId: this.accountId, state, list, notFound };
      },
      "Email/changes": (a) => this.emailChanges(a),
      "Mailbox/changes": (a) => this.mailboxChanges(a),
      "Thread/changes": changes,
      "Email/queryChanges": async (a) => {
        this.account(a);
        throw new JmapError("cannotCalculateChanges");
      },
      "Mailbox/set": (a) => this.set("Mailbox", a),
      "Email/set": (a) => this.set("Email", a),
      "Email/copy": readOnly,
      "SearchSnippet/get": async (a) => {
        this.account(a);
        return {
          accountId: this.accountId,
          list: [],
          notFound: a.emailIds ?? [],
        };
      },
    };
  }
}
