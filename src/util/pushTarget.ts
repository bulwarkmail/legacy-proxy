import dns from "node:dns/promises";
import type { LookupFunction } from "node:net";
import http from "node:http";
import https from "node:https";
import net from "node:net";

// Push URLs come from the client, so without this check any signed-in user
// could make the proxy POST to loopback, the cluster network or a cloud
// metadata endpoint. A self-hosted relay on a private network opts back in
// with PUSH_ALLOW_PRIVATE_URLS=1, which also allows plain http.
const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) blocked.addSubnet(addr, prefix, "ipv4");
for (const [addr, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["100::", 64],
  // Translation prefixes of a network's own (RFC 8215), never public.
  ["64:ff9b:1::", 48],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) blocked.addSubnet(addr, prefix, "ipv6");

// IPv6 ranges that carry an IPv4 address the packets end up at:
// NAT64 (RFC 6052) in the last 32 bits, 6to4 (RFC 3056) in bits 16 to 47,
// Teredo (RFC 4380) as the server address in bits 32 to 63 and the client
// address, inverted, in the last 32 bits.
const nat64 = new net.BlockList();
nat64.addSubnet("64:ff9b::", 96, "ipv6");
const sixToFour = new net.BlockList();
sixToFour.addSubnet("2002::", 16, "ipv6");
// IPv4-compatible (RFC 4291 §2.5.5.1) and IPv4-translated (RFC 2765) addresses.
const tail = new net.BlockList();
tail.addSubnet("::", 96, "ipv6");
tail.addSubnet("::ffff:0:0:0", 96, "ipv6");
const localNat64 = new net.BlockList();
localNat64.addSubnet("64:ff9b:1::", 48, "ipv6");
const teredo = new net.BlockList();
teredo.addSubnet("2001::", 32, "ipv6");

/**
 * True for any address that is not a public unicast one, including an IPv6
 * address whose embedded IPv4 address (see embeddedIPv4) is not public.
 * BlockList also matches the IPv4 rules against IPv4-mapped IPv6 addresses
 * (::ffff:a00:5).
 */
export function isPrivateAddress(address: string): boolean {
  if (!net.isIP(address)) return true;
  if (net.isIPv6(address)) return embeddedIPv4(address).some(isPrivateAddress) || blocked.check(address, "ipv6");
  return blocked.check(address, "ipv4");
}

/** The IPv4 addresses the packets of a translated or tunnelled IPv6 address end up at. */
export function embeddedIPv4(address: string): string[] {
  const g = ipv6Groups(address);
  const v4 = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  const embedded: string[] = [];
  if (nat64.check(address, "ipv6")) embedded.push(v4(g[6]!, g[7]!));
  // Not "::1", which is loopback.
  const loopback = g[7] === 1 && g.slice(0, 7).every((x) => x === 0);
  if (tail.check(address, "ipv6") && !loopback) embedded.push(v4(g[6]!, g[7]!));
  // RFC 6052 §2.2: where the address sits depends on the length of the network's prefix, 96, 64, 56 or 48.
  if (localNat64.check(address, "ipv6")) {
    const places = [
      v4(g[6]!, g[7]!),
      v4(((g[4]! & 255) << 8) | (g[5]! >> 8), ((g[5]! & 255) << 8) | (g[6]! >> 8)),
      v4(((g[3]! & 255) << 8) | (g[4]! & 255), g[5]!),
      v4(g[3]!, ((g[4]! & 255) << 8) | (g[5]! >> 8)),
    ];
    // The places it isn't at are zeros. With nothing in between it is at the end.
    const atEnd = !g[3] && !g[4] && !g[5];
    embedded.push(...places.filter((a, i) => !a.startsWith("0.") || (atEnd && i === 0)));
  }
  if (sixToFour.check(address, "ipv6")) embedded.push(v4(g[1]!, g[2]!));
  if (teredo.check(address, "ipv6")) embedded.push(v4(g[2]!, g[3]!), v4(g[6]! ^ 0xffff, g[7]! ^ 0xffff));
  return embedded;
}

/** The eight 16-bit groups of an IPv6 address, `::` and a dotted IPv4 tail expanded. */
function ipv6Groups(address: string): number[] {
  const [head = "", tail = ""] = address.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const last = [h, t].find((part) => part.length > 0 && part[part.length - 1]!.includes("."));
  if (last) {
    const octets = last.pop()!.split(".").map(Number);
    last.push(((octets[0]! << 8) | octets[1]!).toString(16), ((octets[2]! << 8) | octets[3]!).toString(16));
  }
  return [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t].map((x) => parseInt(x || "0", 16));
}

/** Why a push URL was refused. The message is fixed text: it never carries the URL. */
export class PushTargetError extends Error {
  override name = "PushTargetError";
}

export interface PushTarget {
  url: URL;
  /** The host name without IPv6 brackets: what TLS checks the certificate against. */
  host: string;
  /** The checked address every connection for this push goes to. */
  address: string;
  family: 4 | 6;
}

/**
 * Resolve a push URL's host once and check it: https only (http too with
 * PUSH_ALLOW_PRIVATE_URLS=1), no user name in the URL, a name that resolves,
 * and every address it resolves to public (unless PUSH_ALLOW_PRIVATE_URLS=1).
 * The answer carries the address that passed, for postPush to connect to.
 */
export async function resolvePushTarget(raw: string): Promise<PushTarget> {
  const allowPrivate = process.env.PUSH_ALLOW_PRIVATE_URLS === "1";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PushTargetError("push URL is not a URL");
  }
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) {
    throw new PushTargetError("push URL must use https");
  }
  if (url.username || url.password) throw new PushTargetError("push URL must not carry credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let answers: { address: string; family: number }[];
  try {
    answers = await dns.lookup(host, { all: true });
  } catch {
    throw new PushTargetError("push URL host does not resolve");
  }
  const first = answers[0];
  if (!first) throw new PushTargetError("push URL host does not resolve");
  if (!allowPrivate && answers.some((a) => isPrivateAddress(a.address))) {
    throw new PushTargetError("push URL resolves to a non-public address");
  }
  return { url, host, address: first.address, family: first.family === 6 ? 6 : 4 };
}

/** Throws PushTargetError unless resolvePushTarget accepts the URL. */
export async function assertPublicPushTarget(url: string): Promise<void> {
  await resolvePushTarget(url);
}

/** The host of a push URL, for logs: the URL itself can carry a device token. */
export function pushHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "(invalid)";
  }
}

/** A lookup that answers every name with the one address that was checked. */
export function pinnedLookup(address: string, family: 4 | 6): LookupFunction {
  return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  }) as LookupFunction;
}

export interface PushInit {
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

/** A relay asking to slow down: not a sign the subscription is gone. */
export function isThrottled(status: number): boolean {
  return status === 429 || status === 503;
}

/**
 * Milliseconds to wait from a Retry-After header (seconds or an HTTP date),
 * or undefined when there is none or it can't be read.
 */
export function retryAfterMs(header: string | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * POST a push. The host is resolved and checked once (resolvePushTarget) and
 * the connection goes to exactly that address; TLS still verifies the
 * certificate against the host name. Redirects are not followed: a 3xx is
 * an answer like any other that isn't 2xx. The response body is discarded.
 */
export interface PushResult {
  status: number;
  ok: boolean;
  /** The Retry-After header of a 429 or 503, as sent. */
  retryAfter?: string;
}

export async function postPush(url: string, init: PushInit): Promise<PushResult> {
  const target = await resolvePushTarget(url);
  const request = target.url.protocol === "https:" ? https.request : http.request;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        protocol: target.url.protocol,
        hostname: target.host,
        port: target.url.port || undefined,
        path: target.url.pathname + target.url.search,
        method: "POST",
        headers: { ...init.headers, "content-length": String(Buffer.byteLength(init.body)) },
        lookup: pinnedLookup(target.address, target.family),
        // A connection of its own: a pooled socket could belong to another address.
        agent: false,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const retry = res.headers["retry-after"];
        res.destroy();
        resolve({
          status,
          ok: status >= 200 && status < 300,
          ...(typeof retry === "string" ? { retryAfter: retry } : {}),
        });
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}
