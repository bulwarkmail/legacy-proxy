// Push fan-out: every state bump (Email/set, IDLE arrival, EmailSubmission/set,
// ...) lands here, gets debounced per-account, then mirrored to two channels:
//
//   1. The in-process EventSource hub (RFC 8620 §7.3) so any open browser tab
//      gets a `state` SSE event right away.
//   2. Every verified PushSubscription URL (RFC 8620 §7.2) — typically the
//      Bulwark relay, which forwards to FCM / Web Push for offline clients.
//
// Verification (PushVerification) is also handled here so the create-time POST
// runs on the same retrying HTTP path as StateChange forwards.

import { encodeCounterState, encodeEmailState } from "../state/states.js";
import type { Store, AccountRow, PushSubscriptionRow } from "../state/store.js";
import type { EventSourceHub } from "../jmap/eventsource.js";
import { log } from "../util/log.js";
import { isThrottled, postPush, pushHost, retryAfterMs } from "../util/pushTarget.js";

// Internal store kinds → JMAP type names that share that counter.
// `Email` and `Thread` both ride on the email counter because the IMAP
// notion of "a new message arrived" maps to both. `EmailDelivery` is its
// own counter that only bumps on actual new arrivals (filtered IDLE EXISTS),
// so subscriptions that ask only for EmailDelivery don't fire for flag/move
// mutations.
const KIND_TO_JMAP_TYPES: Record<string, readonly string[]> = {
  email: ["Email", "Thread"],
  email_delivery: ["EmailDelivery"],
  mailbox: ["Mailbox"],
  identity: ["Identity"],
  submission: ["EmailSubmission"],
  vacation: ["VacationResponse"],
  sieve: ["SieveScript"],
};

// Encode the counter the same way the corresponding /get response would, so a
// client receiving a StateChange and then issuing /get sees a matching state
// string. Mismatches don't break correctness (the client just refetches) but
// they cause noisy redundant Email/changes round-trips.
export function stateForKind(store: Store, accountId: number, kind: string): string {
  const counter = store.getState(accountId, kind);
  if (kind === "email") {
    return encodeEmailState({ uidvalidity: 0, modseq: counter });
  }
  if (kind === "submission") {
    return `sub-${counter}`;
  }
  return encodeCounterState(counter);
}

// Resolve the StateChange payload {jmapType: stateString} for a set of bumped
// kinds. If `kinds` is empty we pull every known kind so a manual sweep (e.g.
// a verification POST) carries the full account snapshot.
function buildStateChange(
  store: Store,
  accountId: number,
  kinds: Iterable<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kind of kinds) {
    const types = KIND_TO_JMAP_TYPES[kind];
    if (!types) continue;
    const state = stateForKind(store, accountId, kind);
    for (const t of types) out[t] = state;
  }
  return out;
}

// We coalesce bumps inside this window so a typical Email/set that bumps
// `email` and `mailbox` back-to-back becomes one push, not two. A short window
// keeps notifications snappy; too long and a slow client thinks the change
// got lost. 150ms is the upper bound a human eye can't perceive as latency.
const COALESCE_MS = 150;

// HTTP timeout for relay POSTs. The relay typically replies in <100ms; we
// wait a bit longer for transient slowness, but never long enough to back up
// the dispatcher queue. Failed pushes drop on the floor — JMAP push has no
// retry contract, the next state bump will deliver fresh state anyway.
const RELAY_TIMEOUT_MS = 5_000;

// PushSubscription URLs that fail repeatedly likely belong to a relay that's
// gone away. After this many consecutive failures we destroy the record so
// the IDLE worker can stop holding a connection on its behalf. 410 / 404
// trigger immediate destruction (matches the relay's own behaviour).
const MAX_CONSECUTIVE_FAILURES = 8;

// A relay answering 429 or 503 still has the subscription; it wants fewer
// pushes. Those answers never count toward MAX_CONSECUTIVE_FAILURES. The
// subscription waits for the relay's Retry-After, or doubles its wait from
// THROTTLE_MIN_MS when there is none, and gets one StateChange with the state
// of everything that changed in the meantime once the wait is over.
const THROTTLE_MIN_MS = 5_000;
const THROTTLE_MAX_MS = 10 * 60_000;

interface Throttle {
  until: number;
  /** 429/503 answers in a row, for the doubling wait. */
  strikes: number;
  /** Store kinds bumped while waiting. */
  kinds: Set<string>;
  verification: boolean;
  timer?: NodeJS.Timeout;
}

interface PendingChange {
  kinds: Set<string>;
  timer: NodeJS.Timeout;
}

export class PushDispatcher {
  private pending = new Map<number, PendingChange>();
  private failureCount = new Map<string, number>();
  private throttles = new Map<string, Throttle>();
  private accountById: (id: number) => AccountRow | undefined;
  private hooks: { onSubscriberChange?: (accountId: number) => void } = {};

  constructor(
    private store: Store,
    private hub: EventSourceHub,
    accountById: (id: number) => AccountRow | undefined,
  ) {
    this.accountById = accountById;
  }

  // The IDLE manager registers here so we can tell it whose connection list
  // changed when a subscription is created/verified/destroyed.
  setHooks(hooks: { onSubscriberChange?: (accountId: number) => void }): void {
    this.hooks = hooks;
  }

  notifySubscriberChange(accountId: number): void {
    this.hooks.onSubscriberChange?.(accountId);
  }

  // Main entry point used by `Store.setStateListener` and any code path that
  // bumps a counter directly. Schedules a flush; multiple calls inside the
  // coalesce window collapse into one outgoing push.
  onBump(accountId: number, kind: string, _state: number): void {
    const existing = this.pending.get(accountId);
    if (existing) {
      existing.kinds.add(kind);
      return;
    }
    const pending: PendingChange = {
      kinds: new Set([kind]),
      timer: setTimeout(() => {
        this.pending.delete(accountId);
        this.flush(accountId, pending.kinds).catch((err) => {
          log.warn({ err: (err as Error).message, accountId }, "push: flush failed");
        });
      }, COALESCE_MS),
    };
    this.pending.set(accountId, pending);
  }

  // Force-flush an account's pending bumps. Used during shutdown so the last
  // burst of changes still gets a push. Resolves once the relays answered.
  async flushAll(): Promise<void> {
    const pending = [...this.pending];
    this.pending.clear();
    await Promise.all(
      pending.map(([accountId, p]) => {
        clearTimeout(p.timer);
        return this.flush(accountId, p.kinds);
      }),
    );
  }

  private async flush(accountId: number, kinds: Set<string>): Promise<void> {
    const account = this.accountById(accountId);
    if (!account) return;

    const changed = buildStateChange(this.store, accountId, kinds);
    if (Object.keys(changed).length === 0) return;

    const accountIdStr = String(accountId);
    const stateChange = {
      "@type": "StateChange" as const,
      changed: { [accountIdStr]: changed },
    };

    // SSE: send everything that changed. The session-level eventsource URL
    // doesn't filter by type, which matches Stalwart's behaviour and the
    // existing webmail polling fallback.
    this.hub.publish(account, stateChange);

    // Push relay fan-out: filter by each subscription's `types`.
    const subs = this.store.activePushSubscriptions(accountId);
    const deliveries: Promise<void>[] = [];
    for (const sub of subs) {
      const throttle = this.throttles.get(sub.id);
      if (throttle?.timer) {
        for (const k of kinds) throttle.kinds.add(k);
        continue;
      }
      const filtered = filterChanged(changed, sub.types);
      if (Object.keys(filtered).length === 0) continue;
      const body = {
        "@type": "StateChange",
        changed: { [accountIdStr]: filtered },
      };
      deliveries.push(this.deliver(sub, body, "StateChange"));
    }
    await Promise.all(deliveries);
  }

  // Send the one-shot PushVerification on subscription create. Kept on the
  // dispatcher so the same retry/error-handling path covers verification and
  // ongoing state change forwards.
  async sendVerification(sub: PushSubscriptionRow): Promise<void> {
    if (!sub.verificationCode) return;
    const throttle = this.throttles.get(sub.id);
    if (throttle?.timer) {
      throttle.verification = true;
      return;
    }
    const body = {
      "@type": "PushVerification",
      pushSubscriptionId: sub.id,
      verificationCode: sub.verificationCode,
    };
    await this.deliver(sub, body, "PushVerification");
  }

  /** Stop the retry timers, for shutdown and tests. */
  close(): void {
    for (const t of this.throttles.values()) clearTimeout(t.timer);
    this.throttles.clear();
  }

  private throttle(sub: PushSubscriptionRow, kind: "StateChange" | "PushVerification", body: unknown, retryAfter?: string): void {
    const t: Throttle = this.throttles.get(sub.id) ?? { until: 0, strikes: 0, kinds: new Set(), verification: false };
    t.strikes += 1;
    const asked = retryAfterMs(retryAfter);
    const wait = Math.min(THROTTLE_MAX_MS, Math.max(THROTTLE_MIN_MS, asked ?? THROTTLE_MIN_MS * 2 ** (t.strikes - 1)));
    t.until = Date.now() + wait;
    if (kind === "PushVerification") t.verification = true;
    else {
      // The push that was refused is owed too: every type it carried.
      const changed = (body as { changed?: Record<string, Record<string, string>> }).changed ?? {};
      for (const types of Object.values(changed)) {
        for (const type of Object.keys(types)) {
          for (const [k, jmapTypes] of Object.entries(KIND_TO_JMAP_TYPES)) {
            if (jmapTypes.includes(type)) t.kinds.add(k);
          }
        }
      }
    }
    clearTimeout(t.timer);
    t.timer = setTimeout(() => {
      t.timer = undefined;
      this.retry(sub.id, sub.accountId).catch((err) => {
        log.warn({ err: (err as Error).message, subId: sub.id }, "push: retry after throttle failed");
      });
    }, wait);
    t.timer.unref?.();
    this.throttles.set(sub.id, t);
    log.warn({ subId: sub.id, kind, strikes: t.strikes, waitMs: wait }, "push: relay asked to slow down, waiting");
  }

  private dropThrottle(subId: string): void {
    clearTimeout(this.throttles.get(subId)?.timer);
    this.throttles.delete(subId);
  }

  private async retry(subId: string, accountId: number): Promise<void> {
    const t = this.throttles.get(subId);
    if (!t) return;
    const sub = this.store.getPushSubscription(subId, accountId);
    if (!sub) {
      this.throttles.delete(subId);
      return;
    }
    const verification = t.verification;
    const kinds = [...t.kinds];
    t.verification = false;
    t.kinds.clear();
    if (verification) {
      await this.sendVerification(sub);
      if (this.throttles.get(subId)?.timer) {
        // Throttled again: what's owed waits for the next turn.
        for (const k of kinds) t.kinds.add(k);
        return;
      }
    }
    if (!kinds.length || !sub.verified) return;
    const filtered = filterChanged(buildStateChange(this.store, accountId, kinds), sub.types);
    if (Object.keys(filtered).length === 0) return;
    await this.deliver(sub, { "@type": "StateChange", changed: { [String(accountId)]: filtered } }, "StateChange");
  }

  private async deliver(
    sub: PushSubscriptionRow,
    body: unknown,
    kind: "StateChange" | "PushVerification",
  ): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), RELAY_TIMEOUT_MS);
    let status = 0;
    let ok = false;
    let retryAfter: string | undefined;
    try {
      // postPush checks the URL, connects to the address it checked and
      // follows no redirect.
      const res = await postPush(sub.url, {
        headers: {
          "content-type": "application/json",
          // Spec-mandated header so push services / proxies can identify the
          // payload kind without parsing the body.
          "x-push-type": kind,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      status = res.status;
      ok = res.ok;
      retryAfter = res.retryAfter;
    } catch (err) {
      // The host only: the URL can carry the relay's device token.
      log.warn(
        { err: (err as Error).message, host: pushHost(sub.url), kind, subId: sub.id },
        "push: delivery network error",
      );
    } finally {
      clearTimeout(timeout);
    }

    if (ok) {
      this.failureCount.delete(sub.id);
      if (!this.throttles.get(sub.id)?.timer) this.throttles.delete(sub.id);
      this.store.updatePushSubscription(sub.id, sub.accountId, { lastPushAt: Date.now() });
      return;
    }

    // 404 / 410: the receiver disowned the subscription (relay teardown,
    // browser unsubscribed). Drop it now — keeping it would just keep IDLE
    // pinned open for nothing.
    if (status === 404 || status === 410) {
      log.info({ subId: sub.id, status, kind }, "push: subscription gone, destroying");
      this.store.destroyPushSubscription(sub.id, sub.accountId);
      this.failureCount.delete(sub.id);
      this.dropThrottle(sub.id);
      this.notifySubscriberChange(sub.accountId);
      return;
    }

    if (isThrottled(status)) {
      this.throttle(sub, kind, body, retryAfter);
      return;
    }

    const fails = (this.failureCount.get(sub.id) ?? 0) + 1;
    this.failureCount.set(sub.id, fails);
    if (fails >= MAX_CONSECUTIVE_FAILURES) {
      log.warn({ subId: sub.id, status, fails }, "push: too many consecutive failures, destroying");
      this.store.destroyPushSubscription(sub.id, sub.accountId);
      this.failureCount.delete(sub.id);
      this.dropThrottle(sub.id);
      this.notifySubscriberChange(sub.accountId);
    } else {
      log.warn({ subId: sub.id, status, fails, kind }, "push: delivery failed");
    }
  }
}

function filterChanged(
  changed: Record<string, string>,
  types: string[] | null,
): Record<string, string> {
  if (!types || types.length === 0) return changed;
  const out: Record<string, string> = {};
  for (const t of types) {
    if (changed[t] !== undefined) out[t] = changed[t];
  }
  return out;
}
