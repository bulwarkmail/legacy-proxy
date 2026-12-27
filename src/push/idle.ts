// Holds one dedicated IMAP connection per account that has at least one
// verified PushSubscription or an open event stream (/jmap/eventsource). After
// an account's last stream closes the connection stays for STREAM_GRACE_MS, so
// a client that reconnects (closeafter=state ends the stream after every event)
// doesn't cost a new IMAP login each time. The connection sits in INBOX with IDLE running,
// so EXISTS/EXPUNGE/FETCH-FLAGS untaggeds wake us as soon as the server emits
// them — no client polling, no cron, no second JMAP request. New arrivals
// bump `email_delivery` (the type the webmail subscribes to for system
// notifications); structural changes also bump `email` and `mailbox` so SSE
// clients refresh.
//
// The connection here is separate from the request-path ImapPool: imapflow
// only allows one mailbox-lock at a time, and we can't have a long-running
// IDLE blocking every Email/get the user issues. The dedicated socket also
// means a request-path connection drop never costs us push uptime.

import { ImapFlow } from "imapflow";
import { LoginForOtherServer, storedLogin } from "../auth/storedLogin.js";
import { isCredentialRefusal, openImap } from "../imap/client.js";
import { listMailboxes, mailboxesListedAt, setInboxWatched } from "../jmap/methods/mailbox.js";
import { nextStoredAttemptAt, type Store, type AccountRow } from "../state/store.js";
import type { AppConfig } from "../util/config.js";
import { log } from "../util/log.js";

// Reconnect backoff. Most disconnects are transient (mid-air NAT timeout,
// server restart), so start aggressive; cap so we don't hammer a server
// that's actually down. The cap is also the worst-case latency a user sees
// for the first push after extended downtime.
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;

// Most servers force-terminate IDLE after ~29 minutes (RFC 2177). We restart
// IDLE before that to keep the channel alive.
const IDLE_REFRESH_MS = 25 * 60_000;

/**
 * How often the folders are listed while a client has an event stream open:
 * IDLE watches INBOX only, and mail filed elsewhere or a new folder shows in
 * the LIST alone. A server that takes long over it is asked less often.
 */
export const FOLDERS_MS = 30_000;
const FOLDERS_PAUSE_FACTOR = 20;

/** How long the worker of an account stays after its last event stream closed. */
export const STREAM_GRACE_MS = 2 * 60_000;

/** The accounts with open event streams, as the EventSourceHub knows them. */
export interface StreamAccounts {
  accountsWithStreams(): number[];
}

// imapflow's IDLE helper is fire-and-await: it returns when IDLE ends. We
// kick it off in the background and rotate before the server times us out.
interface Worker {
  client: ImapFlow | null;
  closing: boolean;
  reconnectTimer: NodeJS.Timeout | null;
  refreshTimer: NodeJS.Timeout | null;
  foldersTimer: NodeJS.Timeout | null;
  backoffMs: number;
}

export class PushIdleManager {
  private workers = new Map<number, Worker>();
  // Accounts whose last event stream closed less than STREAM_GRACE_MS ago.
  private lingering = new Map<number, NodeJS.Timeout>();
  // INBOX as the last connection of each account opened it. Mail that lands
  // while no worker watches moves nothing here, so a connection that finds
  // INBOX otherwise than its predecessor left it bumps the states itself.
  private inboxSeen = new Map<number, string>();

  constructor(
    private cfg: AppConfig,
    private store: Store,
    private streams: StreamAccounts | null = null,
    private streamGraceMs = STREAM_GRACE_MS,
  ) {}

  // Compute the desired set from the DB and the open streams, and converge
  // `workers` onto it. Idempotent — safe to call any time either set changes.
  async sync(): Promise<void> {
    const desired = new Set(this.store.accountsWithActivePushSubs());
    for (const accountId of [...(this.streams?.accountsWithStreams() ?? []), ...this.lingering.keys()]) {
      if (desired.has(accountId)) continue;
      // Same rule as for push subscriptions: no worker on refused credentials.
      const row = this.store.getAccountById(accountId);
      if (row && !row.cred_refused) desired.add(accountId);
    }

    // Drop workers for accounts that no longer need one. Their logouts are
    // waited for at the end: `desired` holds only until something else runs.
    const stops: Promise<void>[] = [];
    for (const [accountId, worker] of this.workers) {
      if (!desired.has(accountId)) stops.push(this.stop(accountId, worker));
    }

    // Spin up workers for newly active accounts.
    for (const accountId of desired) {
      if (this.workers.has(accountId)) continue;
      this.start(accountId);
    }
    await Promise.all(stops);
  }

  // Hook the dispatcher fires whenever a PushSubscription/set mutation lands.
  // We lazy-sync rather than tracking every transition by hand so the truth
  // always lives in SQLite.
  onSubscriberChange = (_accountId: number): void => {
    void this.sync();
  };

  // Hook the EventSourceHub fires when an account's first stream opens or its
  // last one closes.
  onStreamsChange = (accountId: number, open: boolean): void => {
    const timer = this.lingering.get(accountId);
    if (timer) clearTimeout(timer);
    if (open) {
      this.lingering.delete(accountId);
    } else {
      const t = setTimeout(() => {
        if (this.lingering.get(accountId) !== t) return;
        this.lingering.delete(accountId);
        void this.sync();
      }, this.streamGraceMs);
      t.unref?.();
      this.lingering.set(accountId, t);
    }
    void this.sync();
  };

  // The account's stored credentials changed, or a login cleared their refused
  // mark: a worker logged in with the old ones starts over with the new ones,
  // and an account whose worker had stopped gets one again.
  onCredentialsChanged = (accountId: number): void => {
    const worker = this.workers.get(accountId);
    if (worker) void this.stop(accountId, worker);
    void this.sync();
  };

  async closeAll(): Promise<void> {
    for (const timer of this.lingering.values()) clearTimeout(timer);
    this.lingering.clear();
    for (const [accountId, worker] of this.workers) {
      await this.stop(accountId, worker);
    }
  }

  private start(accountId: number): void {
    const account = this.store.getAccountById(accountId);
    if (!account) return;
    const worker: Worker = {
      client: null,
      closing: false,
      reconnectTimer: null,
      refreshTimer: null,
      foldersTimer: null,
      backoffMs: RECONNECT_MIN_MS,
    };
    this.workers.set(accountId, worker);
    this.connect(account, worker).catch((err) => {
      log.warn({ accountId, err: (err as Error).message }, "idle: initial connect failed");
      this.afterFailure(account, worker, err);
    });
  }

  // A refusal of the stored credentials counts towards the account's refused
  // mark; once it is set the worker stops for good, and only a successful
  // login (which clears the mark) brings it back. Anything else is retried
  // with backoff.
  private afterFailure(account: AccountRow, worker: Worker, err: unknown): void {
    if (err instanceof StoredCredentialsRefused || err instanceof LoginForOtherServer) {
      log.warn({ accountId: account.id, err: err.message }, "idle: stopped until the next successful login");
      void this.stop(account.id, worker);
      return;
    }
    this.scheduleReconnect(account, worker);
  }

  private async stop(accountId: number, worker: Worker): Promise<void> {
    worker.closing = true;
    if (worker.reconnectTimer) clearTimeout(worker.reconnectTimer);
    if (worker.refreshTimer) clearTimeout(worker.refreshTimer);
    if (worker.foldersTimer) clearTimeout(worker.foldersTimer);
    // Gone before the logout, which can take long on a dead connection: a sync
    // meanwhile starts a new worker. If one has replaced it already, that stays.
    if (this.workers.get(accountId) === worker) {
      this.workers.delete(accountId);
      setInboxWatched(accountId, false);
    }
    if (worker.client) {
      try {
        await worker.client.logout();
      } catch {
        // best effort
      }
      worker.client = null;
    }
  }

  private async connect(account: AccountRow, worker: Worker): Promise<void> {
    if (worker.closing) return;
    // The row as it is now: the credentials may have changed, or been refused,
    // since the worker started.
    const current = this.store.getAccountById(account.id);
    if (!current || current.cred_refused) throw new StoredCredentialsRefused();
    // After a refusal the next try waits its turn; scheduleReconnect waits for it.
    if (Date.now() < nextStoredAttemptAt(current)) throw new Error("stored credentials refused; trying again later");
    const login = storedLogin(this.cfg, current);
    let client: ImapFlow;
    try {
      client = await openImap(login);
    } catch (err) {
      if (isCredentialRefusal(err) && this.store.noteCredentialRefusal(current.id, current.cred_gen)) {
        throw new StoredCredentialsRefused();
      }
      throw err;
    }
    // Stopped while it was connecting: the login or the server was replaced.
    if (worker.closing) {
      client.logout().catch(() => {});
      return;
    }
    if (current.cred_refusals > 0) this.store.noteCredentialSuccess(current.id);

    // imapflow's `'exists'` event tells us the post-mutation count + the
    // previous count. A higher count is a true new arrival; equal/lower
    // happens on EXPUNGE-driven renumbering and is covered by the expunge
    // handler instead.
    client.on("exists", (ev: { count: number; prevCount: number }) => {
      if (ev.count > ev.prevCount) {
        // New mail arrived. Bump the dedicated counter that the webmail's
        // PushSubscription only opts in to, plus the broader Email/Mailbox
        // counters so SSE-listening tabs refresh right away.
        this.store.inboxArrivals(account.id, ev.count - ev.prevCount);
        this.store.bumpState(account.id, "email_delivery");
        this.store.bumpState(account.id, "email");
        this.store.bumpState(account.id, "mailbox");
      } else {
        // EXISTS that didn't grow shouldn't drive a notification, but it
        // does mean the count moved — bump mailbox so cached counts refresh.
        this.store.bumpState(account.id, "mailbox");
      }
    });

    client.on("expunge", () => {
      // Deletes don't deserve a system notification but they do invalidate
      // any in-memory Email/Mailbox state on connected clients.
      this.store.bumpState(account.id, "email");
      this.store.bumpState(account.id, "mailbox");
    });

    client.on("flags", () => {
      // Read/Flagged toggles from another device land here. No EmailDelivery
      // bump (no new mail), but Email state moved.
      this.store.bumpState(account.id, "email");
    });

    client.on("close", () => {
      log.info({ accountId: account.id }, "idle: connection closed");
      // One that never became the worker's connection has its reconnect from
      // the failed connect, and may close after the next one is up.
      if (worker.client !== client) return;
      if (worker.refreshTimer) clearTimeout(worker.refreshTimer);
      if (worker.foldersTimer) clearTimeout(worker.foldersTimer);
      worker.client = null;
      setInboxWatched(account.id, false);
      this.scheduleReconnect(account, worker);
    });

    client.on("error", (err: Error) => {
      log.warn({ accountId: account.id, err: err.message }, "idle: connection error");
    });

    // Open INBOX. imapflow returns a lock that other ops would normally need;
    // we hold it for the lifetime of the connection so IDLE never gets
    // interrupted by a mid-flight FETCH on this socket.
    try {
      const inbox = await client.mailboxOpen("INBOX");
      if (worker.closing) {
        client.logout().catch(() => {});
        return;
      }
      this.noteInbox(account.id, inbox);
    } catch (err) {
      // The server can refuse INBOX and keep the connection.
      client.logout().catch(() => {});
      throw err;
    }

    worker.client = client;
    worker.backoffMs = RECONNECT_MIN_MS;
    log.info({ accountId: account.id, host: login.provider.imap.host }, "idle: connected");

    setInboxWatched(account.id, true);
    watch(client);
    // We cycle IDLE before the RFC 2177 30-minute server-side timeout would
    // kill us.
    this.scheduleIdleRefresh(account, worker);
    this.scheduleFolders(account, worker, FOLDERS_MS / 2);
  }

  private scheduleFolders(account: AccountRow, worker: Worker, ms: number): void {
    if (worker.foldersTimer) clearTimeout(worker.foldersTimer);
    worker.foldersTimer = setTimeout(async () => {
      const { client } = worker;
      if (!client || worker.closing) return;
      let next = FOLDERS_MS;
      if (this.streams?.accountsWithStreams().includes(account.id)) {
        const from = Date.now();
        // Another LIST told what there was to tell of the folders. Of the inbox
        // some servers tell at a command only, or during IDLE once a minute
        // (Cyrus without idled), so they get one either way.
        const age = from - mailboxesListedAt(account.id);
        const isRecent = age < FOLDERS_MS;
        try {
          if (isRecent) await client.noop();
          else await listMailboxes(client, account, this.store, { force: true });
        } catch (err) {
          log.warn({ accountId: account.id, err: (err as Error).message }, "idle: the folders couldn't be listed");
        }
        next = isRecent ? FOLDERS_MS - age : Math.max(FOLDERS_MS, (Date.now() - from) * FOLDERS_PAUSE_FACTOR);
        watch(client);
      }
      if (worker.client === client && !worker.closing) this.scheduleFolders(account, worker, next);
    }, ms);
    worker.foldersTimer.unref?.();
  }

  // Nobody watched INBOX before this connection (first since start-up) or it
  // moved since the last one: whatever happened in between never reached the
  // change log. Bumping drops the log, so `Email/changes` from an older state
  // answers `cannotCalculateChanges` and the client reloads its lists, instead
  // of an empty diff that would keep a stale list forever. Mail that arrived in
  // between is a delivery like any other.
  private noteInbox(accountId: number, inbox: unknown): void {
    const m = (inbox ?? {}) as { uidValidity?: unknown; uidNext?: unknown; highestModseq?: unknown; exists?: unknown };
    const [uidValidity, uidNext] = [Number(m.uidValidity), Number(m.uidNext)];
    if (uidValidity > 0 && uidNext > 0 && this.store.inboxOpened(accountId, uidValidity, uidNext)) {
      this.store.bumpState(accountId, "email_delivery");
    }
    const seen = [m.uidValidity, m.uidNext, m.highestModseq, m.exists].map((v) => String(v ?? "")).join(":");
    const before = this.inboxSeen.get(accountId);
    this.inboxSeen.set(accountId, seen);
    if (before === seen) return;
    log.info({ accountId, first: before === undefined }, "idle: INBOX moved while unwatched; bumping states");
    this.store.bumpState(accountId, "email");
    this.store.bumpState(accountId, "mailbox");
  }

  private scheduleIdleRefresh(account: AccountRow, worker: Worker): void {
    if (worker.refreshTimer) clearTimeout(worker.refreshTimer);
    worker.refreshTimer = setTimeout(() => {
      const c = worker.client;
      if (!c || worker.closing) return;
      // A NOOP both bumps the inactivity counter on the server side and
      // forces imapflow to drop+resume IDLE. Any failure here cascades to
      // the close handler, which will reconnect.
      c.noop().then(() => watch(c), (err: Error) => {
        log.warn({ accountId: account.id, err: err.message }, "idle: refresh noop failed");
      });
      this.scheduleIdleRefresh(account, worker);
    }, IDLE_REFRESH_MS);
  }

  private scheduleReconnect(account: AccountRow, worker: Worker): void {
    if (worker.closing) return;
    if (worker.reconnectTimer) clearTimeout(worker.reconnectTimer);
    // Not before the stored credentials may be tried again after a refusal.
    const row = this.store.getAccountById(account.id);
    const resting = row ? nextStoredAttemptAt(row) - Date.now() : 0;
    const delay = Math.max(worker.backoffMs, resting);
    worker.backoffMs = Math.min(worker.backoffMs * 2, RECONNECT_MAX_MS);
    log.info({ accountId: account.id, delayMs: delay }, "idle: scheduling reconnect");
    worker.reconnectTimer = setTimeout(() => {
      worker.reconnectTimer = null;
      this.connect(account, worker).catch((err) => {
        log.warn({ accountId: account.id, err: (err as Error).message }, "idle: reconnect failed");
        this.afterFailure(account, worker, err);
      });
    }, delay);
  }
}

/** Starts IDLE now. By itself imapflow does when the connection was quiet for 15 seconds, and tells of new mail only then. */
function watch(client: ImapFlow): void {
  // A connection that ended says so with its close event.
  client.idle().catch(() => {});
}

/** The account's stored credentials are marked refused: no further login with them. */
class StoredCredentialsRefused extends Error {
  constructor() {
    super("stored credentials refused by the mail server");
  }
}
