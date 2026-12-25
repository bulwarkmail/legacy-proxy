// What the ManageSieve server can do, for the Session resource. Extensions
// and limits are announced per server, so one probe per server is shared by
// every account behind it.
//
// The probe reads the greeting and logs out: it never authenticates, so a
// session fetch cannot add a failed login to the server's count, whatever
// the account's password has become. Dovecot Pigeonhole and Cyrus timsieved
// both announce IMPLEMENTATION, SIEVE, NOTIFY and VERSION before the login
// (RFC 5804 §1.7), and again after STARTTLS (§2.2).
//
// A session never waits for a server that does not answer: a probe runs in
// the background, its failure is kept and retried with a growing delay, and
// until one has succeeded there are no capabilities to give.

import type { ProviderConfig } from "../util/config.js";
import { SieveClient, type SieveServerCapabilities } from "./client.js";
import { log } from "../util/log.js";

type SieveEndpoint = NonNullable<ProviderConfig["sieve"]>;

interface Entry {
  /** What the last probe that succeeded read. */
  caps: SieveServerCapabilities | null;
  /** Probes that failed since. */
  failures: number;
  /** When the next probe is due. */
  nextAt: number;
  probing: Promise<void> | null;
}

const cache = new Map<string, Entry>();

/** How long an answer is kept before the server is asked again. */
export const REFRESH_MS = 60 * 60_000;
/** The delay after a first failure; it doubles with each one, up to REFRESH_MS. */
export const RETRY_MS = 60_000;
/** How long one probe may take. */
const PROBE_TIMEOUT_MS = 10_000;
/** How long the first session of a server waits for its first probe. */
const FIRST_WAIT_MS = 2_000;

function keyOf(endpoint: SieveEndpoint): string {
  return `${endpoint.host}:${endpoint.port}`;
}

async function probe(endpoint: SieveEndpoint, entry: Entry): Promise<void> {
  const c = new SieveClient({ ...endpoint, timeoutMs: PROBE_TIMEOUT_MS });
  try {
    await c.greet();
    entry.caps = c.serverCapabilities();
    entry.failures = 0;
    entry.nextAt = Date.now() + REFRESH_MS;
    await c.logout();
  } catch (e) {
    entry.failures++;
    const delay = Math.min(RETRY_MS * 2 ** (entry.failures - 1), REFRESH_MS);
    entry.nextAt = Date.now() + delay;
    log.warn({ err: (e as Error).message, server: keyOf(endpoint), retryInMs: delay }, "sieve capability probe failed");
  } finally {
    entry.probing = null;
  }
}

/** What is known of the server right now, without asking it. */
export function knownSieveCapabilities(provider: ProviderConfig | undefined): SieveServerCapabilities | null {
  if (!provider?.sieve) return null;
  return cache.get(keyOf(provider.sieve))?.caps ?? null;
}

/**
 * The server's capabilities, or null when no probe has succeeded yet. Starts
 * a probe when one is due; only the first one of a server is waited for, and
 * for `firstWaitMs` at most.
 */
export async function sieveCapabilities(
  provider: ProviderConfig | undefined,
  firstWaitMs = FIRST_WAIT_MS,
): Promise<SieveServerCapabilities | null> {
  if (!provider?.sieve) return null;
  const key = keyOf(provider.sieve);
  let entry = cache.get(key);
  const first = !entry;
  if (!entry) {
    entry = { caps: null, failures: 0, nextAt: 0, probing: null };
    cache.set(key, entry);
  }
  if (!entry.probing && Date.now() >= entry.nextAt) entry.probing = probe(provider.sieve, entry);
  if (first && entry.probing) {
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, firstWaitMs);
    });
    await Promise.race([entry.probing, waited]);
    clearTimeout(timer);
  }
  return entry.caps;
}

/** Ask a server again at the next session, after its settings changed. */
export function forgetSieveCapabilities(provider: ProviderConfig): void {
  if (provider.sieve) cache.delete(keyOf(provider.sieve));
}

export function resetSieveCapabilityCache(): void {
  cache.clear();
}
