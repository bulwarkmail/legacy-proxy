// Every new push subscription sends a PushVerification to a URL the client
// chose (RFC 8620 §7.2.2). An account can hold 50 subscriptions, and
// creating and deleting them in turn must not send any more than that.

const MAX_VERIFICATIONS = 50;
const WINDOW_MS = 10 * 60_000;

const sent = new WeakMap<object, Map<string | number, number[]>>();

/** Takes one verification from the account's share of the last ten minutes; false when it is used up. */
export function takeVerification(store: object, account: string | number, now = Date.now()): boolean {
  let accounts = sent.get(store);
  if (!accounts) sent.set(store, (accounts = new Map()));
  for (const [key, times] of accounts) if (now - times[times.length - 1]! >= WINDOW_MS) accounts.delete(key);
  const recent = (accounts.get(account) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_VERIFICATIONS) return false;
  accounts.set(account, [...recent, now]);
  return true;
}
