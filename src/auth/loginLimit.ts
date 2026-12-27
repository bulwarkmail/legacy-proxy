// Limits on logins that callers without a session make the proxy perform at
// the mail server.
//
// - Failed logins are counted per (client address, user name) and per client
//   address over a sliding window. Once a budget is used up, further logins
//   for that pair (or from that address) are answered before anything is sent
//   to the mail server, the right password included, until the oldest failure
//   leaves the window. A successful login clears its pair's count.
// - An IPv6 subscriber often has a /56 or a /48, so logins are counted for
//   those as well, with two and four times the budget.
// - Failed logins are also counted per user name over all networks. Past
//   `maxPerName`, a network (IPv6 /32, IPv4 /24) that has `maxPerNameThere`
//   of them itself has to wait. Any other network still gets that many tries,
//   so nobody can keep the owner of the account out by using the budget up.
// - A user name that signed in from an address in the last 30 days is known
//   there. Failures in the network around it or for its name elsewhere don't
//   hold it, and those on its address only once names known there have used
//   up a budget of their own, as large as the first.
// - A login the proxy validated a moment ago (auth/basicCache.ts) needs no
//   login at the mail server. The caller may answer it while only the address
//   is held, if that address signed in as this user in the window before
//   (noteValidated, validatedMayPass), and counts every other password offered
//   in that time against the pair (noteWhileHeld), so the tries stay bounded.
// - A client that repeats a password the mail server refused gets the refusal
//   from memory (`attempt`): nothing is asked and nothing counted for 30 s
//   after the first refusal, then for 1, 2 and 4 min after the next ones. So a
//   page left open with an old password uses up 6 tries in a window and leaves
//   the rest for the new one. Holds come first, and the caller waits as long
//   as the refusal took (`waitLikeRefusal`).
// - Attempts that are still running count against the budget too, so parallel
//   requests are counted when they start, not when they end.
// - At most `maxInFlight` such logins run at once; more wait briefly for a
//   slot and are then refused.
//
// Everything lives in memory, is bounded in size and is pruned by time. An
// IPv6 "address" here is a /64, the smallest block one subscriber usually gets.

import net from "node:net";

export interface LoginLimitOptions {
  windowMs?: number;
  maxPerUser?: number;
  maxPerAddress?: number;
  /** Failures for one user name over all networks before some of them wait. */
  maxPerName?: number;
  /** Failures one network may have for a user name past that. */
  maxPerNameThere?: number;
  maxInFlight?: number;
  /** Logins of the proxy's own (beginOwn) running at once. */
  maxOwnInFlight?: number;
  maxWaitMs?: number;
  maxWaiting?: number;
  maxKeys?: number;
  /** Repeats of a refused password waiting at once; more are answered without the wait. */
  maxRepeatsWaiting?: number;
  now?: () => number;
  /** Called when an address uses up its budget, once per hold and not for the logins it stops. */
  onAddressHeld?: (address: string) => void;
}

/**
 * How a login attempt ended. "refused" (wrong credentials) counts as a
 * failure, and so does "unasked": turned away before the mail server was
 * asked, which says nothing about the password.
 */
export type LoginOutcome = "accepted" | "refused" | "unasked" | "error";

export type LoginGate =
  | { ok: true; finish(outcome: LoginOutcome): void }
  | { ok: false; status: 429 | 503; retryAfterSec: number };

/** The mail server refused the same credentials a moment ago. `waitMs`: for waitLikeRefusal. */
export interface RefusedBefore {
  ok: false;
  status: 401;
  waitMs: number;
}

/** The part of a response that tells when its client goes away. */
export interface Client {
  readonly destroyed: boolean;
  once(event: "close", listener: () => void): unknown;
  off(event: "close", listener: () => void): unknown;
}

const DEFAULTS = {
  windowMs: 15 * 60_000,
  maxPerUser: 10,
  maxPerAddress: 50,
  maxPerName: 50,
  maxPerNameThere: 3,
  maxInFlight: 20,
  maxOwnInFlight: 5,
  maxWaitMs: 5_000,
  maxWaiting: 200,
  maxKeys: 50_000,
  maxRepeatsWaiting: 500,
};

const KNOWN_MS = 30 * 24 * 60 * 60_000;

/** How long a refusal is repeated from memory, after the first, second, ... one; the last repeats. */
const REPEAT_MS = [30_000, 60_000, 120_000, 240_000];
/** The longest a repeated refusal waits, however long the mail server took. */
const MAX_REFUSAL_WAIT_MS = 5_000;

/** What the budgets of an IPv6 /64, /56 and /48 are multiplied by. */
const STEPS = [1, 2, 4];

/** Timestamps per key (of failures, mostly), oldest first, at most `max` per key. */
class FailureLog {
  private entries = new Map<string, number[]>();
  private lastPrune = 0;

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys: number,
  ) {}

  private live(key: string, now: number): number[] {
    const list = this.entries.get(key);
    if (!list) return [];
    while (list.length && list[0]! <= now - this.windowMs) list.shift();
    if (!list.length) this.entries.delete(key);
    return list;
  }

  count(key: string, now: number): number {
    return this.live(key, now).length;
  }

  /** Seconds until the oldest failure leaves the window. */
  retryAfterSec(key: string, now: number): number {
    const list = this.live(key, now);
    if (!list.length) return 1;
    return Math.max(1, Math.ceil((list[0]! + this.windowMs - now) / 1000));
  }

  add(key: string, now: number): void {
    const list = this.live(key, now);
    list.push(now);
    while (list.length > this.max) list.shift();
    // Re-insert so the map's order is least recently failed first.
    this.entries.delete(key);
    if (this.entries.size >= this.maxKeys) this.prune(now, true);
    this.entries.set(key, list);
    if (now - this.lastPrune > this.windowMs / 4) this.prune(now, false);
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(now: number, force: boolean): void {
    this.lastPrune = now;
    // The map is in order of last failure, oldest first (add re-inserts), so
    // the expired entries are at its front: stop at the first live one. Each
    // entry is read here once before it goes, and a full log costs a few reads
    // per new key, not one per entry. (After the clock steps back an expired
    // entry can sit behind a live one; it goes when it reaches the front or is
    // looked up, and the size stays bounded either way.)
    for (const [key, list] of this.entries) {
      if (list.length && list[list.length - 1]! > now - this.windowMs) break;
      this.entries.delete(key);
    }
    if (!force) return;
    // Still full of live entries: drop the least recently failed.
    for (const key of this.entries.keys()) {
      if (this.entries.size < this.maxKeys) break;
      this.entries.delete(key);
    }
  }
}

/** Credentials the mail server refused, forgotten after `windowMs` without another refusal. */
class RefusedAttempts {
  // In order of the last refusal, oldest first: add() re-inserts.
  private readonly entries = new Map<string, { times: number; at: number; tookMs: number }>();

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys: number,
  ) {}

  /** How long the last refusal took while it is repeated from memory, else null: ask the mail server. */
  repeat(key: string, now: number): number | null {
    const e = this.entries.get(key);
    if (!e || now < e.at || now >= e.at + REPEAT_MS[Math.min(e.times, REPEAT_MS.length) - 1]!) return null;
    return e.tookMs;
  }

  add(key: string, now: number, tookMs: number): void {
    const before = this.entries.get(key);
    const times = before && now - before.at < this.windowMs ? before.times + 1 : 1;
    this.entries.delete(key);
    this.entries.set(key, { times, at: now, tookMs });
    for (const [k, e] of this.entries) {
      if (this.entries.size <= this.maxKeys && e.at > now - this.windowMs) break;
      this.entries.delete(k);
    }
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}

export class LoginLimiter {
  private readonly opts: typeof DEFAULTS;
  private readonly now: () => number;
  private readonly onAddressHeld: ((address: string) => void) | undefined;
  // One log per step of `networksOf`.
  private readonly byUser: FailureLog[];
  private readonly byAddress: FailureLog[];
  private readonly byName: FailureLog;
  private readonly byNameThere: FailureLog;
  // Failures of names known at an address, per address.
  private readonly byAddressKnown: FailureLog;
  // Pairs of user name and address whose login was accepted, by the time of the last one.
  private readonly known: FailureLog;
  // Passwords offered for a pair while its address was held. Apart from
  // byUser: they were never tried at the mail server, so they don't hold the
  // pair's logins there once the address is free again.
  private readonly whileHeld: FailureLog;
  // Pairs whose login was answered, by the time of the last one.
  private readonly validated: FailureLog;
  // Failed lookups of bridge secrets, per address: a budget of their own, so
  // made-up secrets never hold mail logins.
  private readonly lookupsByAddress: FailureLog;
  private readonly refused: RefusedAttempts;
  // Logins with an `attempt` in progress, each settled when it ends.
  private readonly running = new Map<string, Promise<void>>();
  private repeatsWaiting = 0;
  private readonly pending = new Map<string, number>();
  // First logins, and re-validations of credentials the proxy validated
  // before, each with slots of their own: callers nobody knows keeping their
  // slots busy cannot make signed-in clients wait or get 503.
  private readonly slots: Slots = { inFlight: 0, waiting: [] };
  private readonly knownSlots: Slots = { inFlight: 0, waiting: [] };
  // The proxy's own logins with a password it holds (see beginOwn).
  private readonly ownSlots: Slots = { inFlight: 0, waiting: [] };

  constructor(options: LoginLimitOptions = {}) {
    const { now, onAddressHeld, ...rest } = options;
    this.opts = { ...DEFAULTS, ...stripUndefined(rest) };
    this.now = now ?? Date.now;
    this.onAddressHeld = onAddressHeld;
    const { windowMs, maxKeys, maxPerUser, maxPerAddress, maxPerName, maxPerNameThere } = this.opts;
    this.byUser = STEPS.map((n) => new FailureLog(maxPerUser * n, windowMs, maxKeys));
    this.byAddress = STEPS.map((n) => new FailureLog(maxPerAddress * n, windowMs, maxKeys));
    this.byName = new FailureLog(maxPerName, windowMs, maxKeys);
    this.byNameThere = new FailureLog(maxPerNameThere, windowMs, maxKeys);
    this.byAddressKnown = new FailureLog(maxPerAddress, windowMs, maxKeys);
    this.known = new FailureLog(1, KNOWN_MS, maxKeys);
    this.whileHeld = new FailureLog(maxPerUser, windowMs, maxKeys);
    this.validated = new FailureLog(1, windowMs, maxKeys);
    this.lookupsByAddress = new FailureLog(this.opts.maxPerAddress, this.opts.windowMs, this.opts.maxKeys);
    this.refused = new RefusedAttempts(windowMs, maxKeys);
  }

  /**
   * Ask to make one login at the mail server for `username` on behalf of the
   * client at `address`. `known` marks a re-validation of credentials the
   * proxy validated before (a cached Basic login that lapsed): it waits for a
   * slot of its own. `attempt` is a keyed tag of the credentials and where
   * they go (auth/session.ts `attemptTag`): with it, a password refused a
   * moment ago is answered 401 from memory, and one that is being tried for
   * the same pair waits for that answer, until `client` goes away. When `ok`,
   * the caller must call `finish` exactly once with the outcome.
   */
  async begin(address: string, username: string, options?: { known?: boolean }): Promise<LoginGate>;
  async begin(address: string, username: string, options: { known?: boolean; attempt: string; client?: Client }): Promise<LoginGate | RefusedBefore>;
  async begin(address: string, username: string, options: { known?: boolean; attempt?: string; client?: Client } = {}): Promise<LoginGate | RefusedBefore> {
    const c = this.caller(address, username);
    const attempt = options.attempt === undefined ? undefined : `${c.users[0]}\n${options.attempt}`;
    // The hold comes first: a held pair learns nothing about a password.
    const answer = () => this.hold(c) ?? this.refusedBefore(attempt);
    const now = answer();
    if (now) return now;

    const same = attempt === undefined ? undefined : this.running.get(attempt);
    if (same && this.repeatsWaiting < this.opts.maxRepeatsWaiting) {
      const since = this.now();
      if (!(await this.waitWhileThere(same, options.client))) return { ok: false, status: 401, waitMs: 0 };
      const then = answer();
      // Part of the wait is over already.
      if (then && !then.ok && then.status === 401) return { ...then, waitMs: Math.max(0, then.waitMs - (this.now() - since)) };
      if (then) return then;
    }

    let ended = (): void => {};
    if (attempt !== undefined && !this.running.has(attempt)) {
      let settle!: () => void;
      this.running.set(attempt, new Promise<void>((resolve) => (settle = resolve)));
      ended = () => {
        this.running.delete(attempt);
        settle();
      };
    }

    const slots = options.known ? this.knownSlots : this.slots;
    if (!(await this.acquire(slots))) {
      ended();
      return { ok: false, status: 503, retryAfterSec: Math.max(1, Math.ceil(this.opts.maxWaitMs / 1000)) };
    }
    // The counts may have moved while this request waited for a slot.
    const meanwhile = answer();
    if (meanwhile) {
      this.release(slots);
      ended();
      return meanwhile;
    }

    this.bump(c, 1);
    const startedAt = this.now();
    let finished = false;
    return {
      ok: true,
      finish: (outcome) => {
        if (finished) return;
        finished = true;
        this.bump(c, -1);
        this.release(slots);
        const now = this.now();
        if (outcome === "refused" || outcome === "unasked") {
          const heldBefore = this.byAddress[0]!.count(c.addresses[0]!, now) >= this.opts.maxPerAddress;
          c.addresses.forEach((key, i) => this.byAddress[i]!.add(key, now));
          c.users.forEach((key, i) => this.byUser[i]!.add(key, now));
          if (this.isKnown(c, now)) this.byAddressKnown.add(c.addresses[0]!, now);
          this.byName.add(c.name, now);
          this.byNameThere.add(c.nameThere, now);
          if (!heldBefore && this.byAddress[0]!.count(c.addresses[0]!, now) >= this.opts.maxPerAddress) this.onAddressHeld?.(c.addresses[0]!);
          if (outcome === "refused" && attempt !== undefined) this.refused.add(attempt, now, Math.max(0, now - startedAt));
        } else if (outcome === "accepted") {
          c.users.forEach((key, i) => this.byUser[i]!.clear(key));
          this.byNameThere.clear(c.nameThere);
          this.known.add(c.users[0]!, now);
          this.whileHeld.clear(c.users[0]!);
          if (attempt !== undefined) this.refused.clear(attempt);
        }
        ended();
      },
    };
  }

  /**
   * Wait as long as the refusal took that is repeated now, or until `client`
   * goes away. It takes no login slot. Past `maxRepeatsWaiting` there is no
   * wait: the answer is the same, only faster.
   */
  async waitLikeRefusal(waitMs: number, client: Client): Promise<void> {
    if (waitMs <= 0 || this.repeatsWaiting >= this.opts.maxRepeatsWaiting) return;
    let timer: NodeJS.Timeout | undefined;
    const over = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    });
    await this.waitWhileThere(over, client);
    clearTimeout(timer);
  }

  /**
   * Ask to make a login of the proxy's own with credentials it already holds
   * (a check of a stored password). Nobody chose those credentials, so no
   * client address or user name is counted for it and no client's hold stops
   * it. It waits for one of `maxOwnInFlight` slots of its own: callers keeping
   * the other slots busy can't stall it, and it never adds more than that many
   * logins at once to theirs. When `ok`, the caller must call `finish` once.
   */
  async beginOwn(): Promise<LoginGate> {
    if (!(await this.acquire(this.ownSlots, this.opts.maxOwnInFlight))) {
      return { ok: false, status: 503, retryAfterSec: Math.max(1, Math.ceil(this.opts.maxWaitMs / 1000)) };
    }
    let finished = false;
    return {
      ok: true,
      finish: () => {
        if (finished) return;
        finished = true;
        this.release(this.ownSlots);
      },
    };
  }

  /**
   * The hold on this address and user name right now, or null. Checked before
   * anything answers a credential, a login already validated or one still
   * running included, so a held pair learns nothing from the answer. The one
   * exception is a validated login while `validatedMayPass`.
   */
  check(address: string, username: string): LoginGate | null {
    return this.hold(this.caller(address, username));
  }

  /** Note that a login for this pair was answered: the name is known at the address, and `validatedMayPass` can be true for it. */
  noteValidated(address: string, username: string): void {
    const user = userKey(address, username);
    const now = this.now();
    this.validated.add(user, now);
    this.known.add(user, now);
  }

  /**
   * True while the pair itself has tries left, so that a hold on it comes from
   * its address alone, and a login for it was answered within the window. A
   * login validated before may then be answered; every other password must be
   * counted with `noteWhileHeld`. A user known only from other addresses stays
   * held, so a held address can't try passwords for them.
   */
  validatedMayPass(address: string, username: string): boolean {
    const user = userKey(address, username);
    const now = this.now();
    if (this.validated.count(user, now) === 0) return false;
    const tries = this.byUser[0]!.count(user, now) + this.whileHeld.count(user, now) + (this.pending.get(user) ?? 0);
    return tries < this.opts.maxPerUser;
  }

  /** Count a password for this pair that was answered with its address's hold. */
  noteWhileHeld(address: string, username: string): void {
    this.whileHeld.add(userKey(address, username), this.now());
  }

  /**
   * Count a failed lookup of a secret the proxy checks itself (no login at the
   * mail server). These have a budget of their own per address, as large as
   * the one for mail logins and apart from it: they never hold mail logins.
   * Returns a 429 once the address used up that budget before this failure,
   * else null. It takes no slot, and a valid secret is never looked up
   * through here.
   */
  noteFailedLookup(address: string): LoginGate | null {
    const addr = addressKey(address);
    const now = this.now();
    const held = this.lookupsByAddress.count(addr, now) >= this.opts.maxPerAddress;
    this.lookupsByAddress.add(addr, now);
    return held ? { ok: false, status: 429, retryAfterSec: this.lookupsByAddress.retryAfterSec(addr, now) } : null;
  }

  /** Number of tracked keys, for tests and diagnostics. */
  get trackedKeys(): number {
    const logs = [...this.byUser, ...this.byAddress, this.byName, this.byNameThere, this.byAddressKnown, this.known, this.whileHeld, this.validated, this.lookupsByAddress, this.refused];
    return logs.reduce((n, l) => n + l.size, 0);
  }

  private caller(address: string, username: string): Caller {
    const { steps, wide } = networksOf(address);
    const name = nameKey(username);
    return { addresses: steps, users: steps.map((n) => `${n}\n${name}`), name: `name\n${name}`, nameThere: `name ${wide}\n${name}` };
  }

  private isKnown(c: Caller, now: number): boolean {
    return this.known.count(c.users[0]!, now) > 0;
  }

  private hold(c: Caller): LoginGate | null {
    const now = this.now();
    const { maxPerUser, maxPerAddress, maxPerName, maxPerNameThere } = this.opts;
    const budgets: Array<[FailureLog, string, number]> = [[this.byUser[0]!, c.users[0]!, maxPerUser]];
    if (this.isKnown(c, now)) budgets.push([this.byAddressKnown, c.addresses[0]!, maxPerAddress]);
    else {
      c.users.forEach((key, i) => i > 0 && budgets.push([this.byUser[i]!, key, maxPerUser * STEPS[i]!]));
      c.addresses.forEach((key, i) => budgets.push([this.byAddress[i]!, key, maxPerAddress * STEPS[i]!]));
      if (this.byName.count(c.name, now) >= maxPerName) budgets.push([this.byNameThere, c.nameThere, maxPerNameThere]);
    }
    let retryAfterSec = 0;
    for (const [failures, key, max] of budgets) {
      if (failures.count(key, now) >= max) retryAfterSec = Math.max(retryAfterSec, failures.retryAfterSec(key, now));
    }
    if (retryAfterSec > 0) return { ok: false, status: 429, retryAfterSec };
    // Not over a budget yet, but the attempts already running would take it there.
    if (budgets.some(([failures, key, max]) => failures.count(key, now) + (this.pending.get(key) ?? 0) >= max)) {
      return { ok: false, status: 429, retryAfterSec: 1 };
    }
    return null;
  }

  private refusedBefore(attempt: string | undefined): RefusedBefore | null {
    const tookMs = attempt === undefined ? null : this.refused.repeat(attempt, this.now());
    return tookMs === null ? null : { ok: false, status: 401, waitMs: Math.min(tookMs, MAX_REFUSAL_WAIT_MS) };
  }

  /** Wait for `until`, one of `maxRepeatsWaiting`; false when `client` went away before. */
  private async waitWhileThere(until: Promise<void>, client?: Client): Promise<boolean> {
    if (client?.destroyed) return false;
    this.repeatsWaiting++;
    let left = (): void => {};
    const gone = new Promise<false>((resolve) => {
      left = () => resolve(false);
      client?.once("close", left);
    });
    try {
      return await Promise.race([until.then(() => true), gone]);
    } finally {
      client?.off("close", left);
      this.repeatsWaiting--;
    }
  }

  private bump(c: Caller, by: number): void {
    for (const key of [...c.addresses, ...c.users, c.nameThere]) {
      const n = (this.pending.get(key) ?? 0) + by;
      if (n > 0) this.pending.set(key, n);
      else this.pending.delete(key);
    }
  }

  private acquire(slots: Slots, max = this.opts.maxInFlight): Promise<boolean> {
    if (slots.inFlight < max) {
      slots.inFlight++;
      return Promise.resolve(true);
    }
    if (slots.waiting.length >= this.opts.maxWaiting) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const i = slots.waiting.indexOf(wake);
        if (i >= 0) slots.waiting.splice(i, 1);
        resolve(false);
      }, this.opts.maxWaitMs);
      timer.unref?.();
      slots.waiting.push(wake);
    });
  }

  /** Hand the slot to the next waiter, or give it back. */
  private release(slots: Slots): void {
    const next = slots.waiting.shift();
    if (next) next();
    else slots.inFlight--;
  }
}

/** Logins at the mail server running at once, and callers waiting for one to end. */
interface Slots {
  inFlight: number;
  waiting: Array<() => void>;
}

/** User names count without regard to case or surrounding space. */
const nameKey = (username: string): string => username.trim().toLowerCase();
const userKey = (address: string, username: string): string => `${addressKey(address)}\n${nameKey(username)}`;

/** The keys one login is counted under. */
interface Caller {
  /** Its address and the networks around it, see networksOf. */
  addresses: string[];
  /** The user name at each of them. */
  users: string[];
  name: string;
  nameThere: string;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** The address a counter is kept for: IPv4 as it is, IPv6 by its /64. */
export function addressKey(ip: string): string {
  return networksOf(ip).steps[0]!;
}

/**
 * The networks a client is counted under: an IPv4 address alone, an IPv6 one
 * by its /64, /56 and /48. `wide` is what one provider's customers share, an
 * IPv4 /24 or an IPv6 /32.
 */
export function networksOf(ip: string): { steps: string[]; wide: string } {
  const raw = ip.trim().toLowerCase().replace(/%.*$/, "");
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw)?.[1] ?? raw;
  if (!net.isIPv6(v4)) return { steps: [v4], wide: net.isIPv4(v4) ? `${v4.slice(0, v4.lastIndexOf("."))}.0/24` : v4 };
  const g = expandIPv6(v4);
  const fourth = (parseInt(g[3]!, 16) & 0xff00).toString(16);
  return {
    steps: [`${g.slice(0, 4).join(":")}::/64`, `${g.slice(0, 3).join(":")}:${fourth}::/56`, `${g.slice(0, 3).join(":")}::/48`],
    wide: `${g[0]}:${g[1]}::/32`,
  };
}

function expandIPv6(ip: string): string[] {
  let s = ip;
  // A trailing dotted quad stands for the last two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    s = s.slice(0, v4.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.includes("::") ? (s.split("::") as [string, string]) : [s, null];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === null ? [] : new Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((g) => (parseInt(g, 16) || 0).toString(16));
}
