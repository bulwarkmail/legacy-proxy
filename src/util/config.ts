import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { validateProviders, type TransportEntry } from "../auth/providers.js";
import { parseLoginGrantSecret } from "../auth/loginGrant.js";
import { loadKeys, writeProblem } from "./keys.js";

export interface DavConfig {
  host: string;
  port: number;
  secure?: boolean;
  allowPlaintext?: boolean;
  /** Log in with the part of the mail login before the `@`, as on IMAP. */
  localPartLogin?: boolean;
  /** See TransportEntry in auth/providers.ts. */
  checked?: boolean;
  basePath?: string;
  principalPath?: string;
  /**
   * DAV login for the one mail login named in `forUser`, when it differs
   * from the mail login. Everyone else keeps their IMAP credentials.
   */
  username?: string;
  password?: string;
  forUser?: string;
  /** caldav only; missing means "auto". */
  invitations?: InvitationSender;
  /** Missing means "auto". */
  sharing?: Sharing;
}

/**
 * How calendars and address books are shared with other users of the server:
 * - `auto`: the way the server names in its DAV header, else not at all.
 * - `owncloud`: the way of ownCloud and Nextcloud, whatever the server says.
 * - `off`: not at all.
 */
export const SHARINGS = ["auto", "owncloud", "off"] as const;
export type Sharing = (typeof SHARINGS)[number];

/**
 * Who sends invitations and answers for the events of a calendar server:
 * - `auto`: the server when it says it does (RFC 6638), else the proxy.
 * - `proxy`: the proxy, whatever the server says.
 * - `server`: the server, for one that sends invitations without saying so,
 *   such as Radicale with its email hook. Such a server sends no answers, so
 *   those are the proxy's all the same, and so are people stored as such.
 */
export const INVITATION_SENDERS = ["auto", "proxy", "server"] as const;
export type InvitationSender = (typeof INVITATION_SENDERS)[number];

export interface ProviderConfig {
  /**
   * Email domains served by this provider. When a client authenticates with a
   * username in the form of an email address, the proxy maps the domain part to
   * this provider (RFC 8620 §2.2 uses the same domain-as-routing-key idea for
   * service autodiscovery). Lets one proxy front many IMAP backends without the
   * client having to name the provider explicitly.
   */
  domains?: string[];
  // `secure`: implicit TLS. `starttls`: plain connection that must be upgraded
  // before credentials are sent. A connection with neither is refused unless
  // the host is loopback or `allowPlaintext` is true (see auth/providers.ts).
  // `localPartLogin`: log in with the part of the user name before the `@`
  // (set by discovery or in providers.json, see auth/providers.ts loginName).
  imap: TransportEntry;
  smtp: TransportEntry;
  sieve: TransportEntry | null;
  carddav: DavConfig | null;
  /** Optional; omitted or null means no calendars. */
  caldav?: DavConfig | null;
  auth: { mech: string[] };
  /**
   * Set on a provider found by discovery (auth/discovery.ts), never in
   * providers.json. Its IMAP and SMTP hosts are resolved again at every
   * connect and the connection goes to the address that passed the check.
   */
  discovered?: { domain: string; source: DiscoverySource };
}

/** Where discovery looks for a domain's mail servers, always in this order. */
export const DISCOVERY_SOURCES = ["autoconfig", "srv"] as const;
export type DiscoverySource = (typeof DISCOVERY_SOURCES)[number];

export interface DiscoveryConfig {
  /** The sources turned on, in the order they are tried; empty means discovery is off. */
  sources: DiscoverySource[];
  /** Host suffixes a discovered IMAP or SMTP host must match; empty allows every public host. */
  allowedHosts: string[];
}

export interface AppConfig {
  port: number;
  publicUrl: string;
  /**
   * False when PUBLIC_URL is not set: clients then get the address they asked
   * at (util/publicUrl.ts), and `publicUrl` is only the fallback.
   */
  publicUrlSet?: boolean;
  /**
   * The reverse proxies (IP addresses and CIDR ranges) that may name the
   * client address in X-Forwarded-For; empty trusts no one. The login limits
   * count per client address, so behind a reverse proxy this must be set or
   * every caller shares the proxy's address.
   */
  trustProxy: string[];
  dataDir: string;
  vaultKey: Buffer;
  sessionHmacKey: Buffer;
  /**
   * `LOGIN_GRANT_SECRET`: when set, a login for an address without an
   * account needs a grant from the operator's webmail (auth/loginGrant.ts).
   */
  loginGrantSecret?: Buffer;
  defaultProvider: string;
  providers: Record<string, ProviderConfig>;
  /**
   * The file `providers` was read from, or null when there is none: the
   * mail servers are then the ones saved on the proxy's own page
   * (admin/servers.ts), which replaces `providers` and `defaultProvider`.
   */
  providersFile?: string | null;
  /** `DISCOVERY` and `DISCOVERY_ALLOWED_HOSTS`; missing means discovery is off. */
  discovery?: DiscoveryConfig;
  /**
   * Providers discovery found that the mail server then accepted a login
   * for, by email domain. resolveProvider answers their `discovered:<domain>`
   * key from here; the server fills it from the database at start.
   */
  discovered?: Map<string, ProviderConfig>;
  /** How often open event streams get a CalDAV change check, in seconds; 0 = never. */
  caldavPollSeconds: number;
  limits: {
    maxConcurrentRequests: number;
    maxObjectsInGet: number;
    maxObjectsInSet: number;
    maxSizeUpload: number;
    /** Bytes of pending uploads one account may have stored at a time. */
    maxUploadStoragePerAccount: number;
    maxSizeRequest: number;
    maxCallsInRequest: number;
    /** Recipients of invitations the proxy sends for one account in an hour. */
    maxInvitationsPerHour: number;
  };
  /** Bounds of the SQLite cache of mail parts (downloads, parts a new message is built from). */
  blobCache: { maxTotalBytes: number; maxPartBytes: number; ttlMs: number };
}

// Default two minutes: CalDAV has no push, so clients poll, and every check is
// one PROPFIND per account. Below 30 s would only add load on the DAV server.
function pollSeconds(v: string | undefined): number {
  if (v === undefined || v === "") return 120;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error("CALDAV_POLL_SECONDS must be a number of seconds, 0 to turn it off");
  return n === 0 ? 0 : Math.max(30, n);
}

const TRUST_PROXY_HINT =
  "Set it to the address or network of the reverse proxy in front of the proxy, for example " +
  "TRUST_PROXY=127.0.0.1 for a reverse proxy on the same host, TRUST_PROXY=172.18.0.0/16 for one " +
  "on a container network, or that proxy's own address for one on another host; leave it unset " +
  "when nothing is in front.";

/**
 * The widest range accepted per address family in public space. A reverse
 * proxy's network is never larger; a wider one would let a large part of the
 * internet name its own address. Private and link-local ranges (see
 * PRIVATE_RANGES) may be given whole.
 */
export const TRUST_PROXY_MIN_PREFIX = { 4: 8, 6: 32 } as const;

/** One accepted entry as an inclusive range of addresses. */
interface AddressRange {
  family: 4 | 6;
  start: bigint;
  end: bigint;
}

// Private, shared, loopback and link-local space: no client on the internet
// arrives from there, so a range inside it is accepted at any width.
const PRIVATE_RANGES: AddressRange[] = (
  [
    ["10.0.0.0", 8, 4],
    ["172.16.0.0", 12, 4],
    ["192.168.0.0", 16, 4],
    ["100.64.0.0", 10, 4],
    ["127.0.0.0", 8, 4],
    ["169.254.0.0", 16, 4],
    ["fc00::", 7, 6],
    ["fe80::", 10, 6],
    ["::1", 128, 6],
  ] as const
).map(([address, bits, family]) => rangeOf(address, bits, family));

// IPv6 addresses that stand for IPv4 clients (::ffff:0:0/96): the web
// framework matches every IPv4 client against them.
const MAPPED_START = 0xffffn << 32n;
const MAPPED_END = MAPPED_START + (1n << 32n) - 1n;

/**
 * `TRUST_PROXY`: the reverse proxies whose X-Forwarded-For entries name the
 * client, as a comma-separated list of IP addresses and CIDR ranges
 * (`127.0.0.1`, `::1`, `10.0.0.0/8`). Unset, empty, `false`, `0`, `no` or
 * `off` trusts no one: the socket's address is the client's. Any other value
 * stops the start with a message: a hop count can't tell the reverse proxy
 * from a client that reaches the port directly; `true`, a public range wider
 * than TRUST_PROXY_MIN_PREFIX, an IPv4-mapped IPv6 range, or entries that together
 * cover every address would trust everyone or a large part of the internet;
 * and host names are not looked up.
 */
export function parseTrustProxy(value: string | undefined): string[] {
  const raw = value ?? "";
  if (/^\s*(false|no|off|0)?\s*$/i.test(raw)) return [];
  const fail = (problem: string) => new Error(`TRUST_PROXY=${JSON.stringify(raw)}: ${problem}. ${TRUST_PROXY_HINT}`);
  const entries = raw.split(",").map((s) => s.trim());
  const ranges: AddressRange[] = [];
  for (const entry of entries) {
    const parsed = parseTrustProxyEntry(entry);
    if (typeof parsed === "string") throw fail(parsed);
    ranges.push(parsed);
  }
  for (const family of [4, 6] as const) {
    if (coversEverything(ranges.filter((r) => r.family === family), family)) {
      throw fail(`together the entries cover every IPv${family} address, which would trust everyone`);
    }
  }
  return entries;
}

function parseTrustProxyEntry(entry: string): AddressRange | string {
  if (entry === "") return "it has an empty entry";
  if (/^\d+$/.test(entry)) {
    return `"${entry}" is a hop count, which can't tell the reverse proxy from a client that reaches the port directly`;
  }
  if (/^(true|yes|on)$/i.test(entry)) return `"${entry}" would trust every address`;
  if (/^(false|no|off)$/i.test(entry)) return `"${entry}" is not an address (leave TRUST_PROXY unset to trust no reverse proxy)`;
  const slash = entry.indexOf("/");
  const address = slash < 0 ? entry : entry.slice(0, slash);
  const family = address.includes("%") ? 0 : net.isIP(address);
  if (family !== 4 && family !== 6) return `"${entry}" is not an IP address or CIDR range (host names are not accepted)`;
  const width = family === 4 ? 32 : 128;
  const widest = TRUST_PROXY_MIN_PREFIX[family];
  let bits = width;
  if (slash >= 0) {
    const text = entry.slice(slash + 1);
    if (!/^\d{1,3}$/.test(text) || Number(text) > width) return `"${entry}" needs a prefix length up to ${width}`;
    bits = Number(text);
  }
  const range = rangeOf(address, bits, family);
  const isPrivate = PRIVATE_RANGES.some((p) => p.family === family && p.start <= range.start && range.end <= p.end);
  if (bits < widest && !isPrivate) {
    return (
      `"${entry}" is wider than /${widest}, which is larger than any reverse proxy's network ` +
      `(only private and link-local ranges such as 10.0.0.0/8, fc00::/7 or fe80::/10 may be given whole)`
    );
  }
  if (family === 6 && range.start <= MAPPED_END && range.end >= MAPPED_START) {
    return `"${entry}" covers IPv4-mapped addresses (::ffff:0:0/96), which stand for IPv4 clients; write the IPv4 address or range itself`;
  }
  return range;
}

/** The range an address net.isIP accepted and a prefix length cover. */
function rangeOf(address: string, bits: number, family: 4 | 6): AddressRange {
  const size = 1n << BigInt((family === 4 ? 32 : 128) - bits);
  const start = (addressValue(address, family) / size) * size;
  return { family, start, end: start + size - 1n };
}

/** An address net.isIP accepted, as a number. */
function addressValue(address: string, family: 4 | 6): bigint {
  if (family === 4) return address.split(".").reduce((n, part) => (n << 8n) | BigInt(Number(part)), 0n);
  let text = address.toLowerCase();
  // A trailing dotted quad stands for the last two groups.
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (quad) {
    const v4 = addressValue(quad[1]!, 4);
    text = `${text.slice(0, quad.index)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const [head, tail] = text.includes("::") ? (text.split("::") as [string, string]) : [text, null];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = [...h, ...new Array(8 - h.length - t.length).fill("0"), ...t];
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16) || 0), 0n);
}

/** True when the ranges together cover every address of the family. */
function coversEverything(ranges: AddressRange[], family: 4 | 6): boolean {
  const last = (1n << BigInt(family === 4 ? 32 : 128)) - 1n;
  let covered = -1n;
  for (const r of [...ranges].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))) {
    if (r.start > covered + 1n) return false;
    if (r.end > covered) covered = r.end;
    if (covered >= last) return true;
  }
  return false;
}

/**
 * `DISCOVERY`: the sources the proxy may ask for the mail servers of an email
 * domain that providers.json does not list, as a comma-separated list of
 * `autoconfig` and `srv`. Unset, empty, `off`, `false`, `no`, `0` or `none`
 * turns discovery off. The sources are always tried autoconfig first, whatever
 * order the list has. Any other value stops the start.
 */
export function parseDiscovery(value: string | undefined): DiscoverySource[] {
  const raw = value ?? "";
  if (/^\s*(off|false|no|0|none)?\s*$/i.test(raw)) return [];
  const given = raw.split(",").map((s) => s.trim().toLowerCase());
  for (const entry of given) {
    if (!(DISCOVERY_SOURCES as readonly string[]).includes(entry)) {
      throw new Error(
        `DISCOVERY=${JSON.stringify(raw)}: ${entry === "" ? "it has an empty entry" : `"${entry}" is not a discovery source`}. ` +
          `Use a comma-separated list of ${DISCOVERY_SOURCES.join(" and ")} (for example DISCOVERY=autoconfig,srv), or leave it unset to turn discovery off.`,
      );
    }
  }
  return DISCOVERY_SOURCES.filter((s) => given.includes(s));
}

const HOST_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * `host` lower-cased and without a trailing dot when it is a plain DNS host
 * name with at least two labels, else null: no IP address, port, user,
 * placeholder or anything else.
 */
export function plainHostName(host: string): string | null {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  if (!HOST_NAME.test(h) || !h.includes(".") || net.isIP(h)) return null;
  return h;
}

/**
 * `DISCOVERY_ALLOWED_HOSTS`: host names a discovered IMAP or SMTP server must
 * be, or end in, as a comma-separated list (`example.net` allows
 * `example.net` and `imap.example.net`; a leading `.` or `*.` is the same).
 * Unset or empty allows every public host. An entry that is not a host name
 * stops the start.
 */
export function parseDiscoveryAllowedHosts(value: string | undefined): string[] {
  const raw = value ?? "";
  if (raw.trim() === "") return [];
  return raw.split(",").map((entry) => {
    const host = entry.trim().toLowerCase().replace(/^\*?\./, "").replace(/\.$/, "");
    if (!HOST_NAME.test(host) || net.isIP(host)) {
      throw new Error(
        `DISCOVERY_ALLOWED_HOSTS=${JSON.stringify(raw)}: ${JSON.stringify(entry.trim())} is not a host name. ` +
          `Use a comma-separated list of host names or domains, for example DISCOVERY_ALLOWED_HOSTS=example.net,mail.example.org.`,
      );
    }
    return host;
  });
}

/** The mail servers in the providers file, or null when there is no such file. */
function readProvidersFile(file: string): Record<string, ProviderConfig> | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "EISDIR") {
      throw new Error(
        `${file} is a folder. Docker makes one when the file to mount doesn't exist: create the file, or remove the mount and set up the mail server on the proxy's page.`,
      );
    }
    throw new Error(`${file} can't be read (${code ?? (e as Error).message})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} must hold one JSON object with a mail server per key`);
  }
  return parsed as Record<string, ProviderConfig>;
}

export function loadConfig(): AppConfig {
  const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch (e) {
    throw writeProblem(dataDir, e);
  }

  // Where the file is mounted in the Docker image comes second, so nothing but the mount is needed.
  const candidates = process.env.PROVIDERS_FILE
    ? [process.env.PROVIDERS_FILE]
    : [path.join(process.cwd(), "providers.json"), "/etc/legacy-proxy/providers.json"];
  const providersFile = candidates.find((file) => fs.existsSync(file)) ?? candidates[0]!;
  const fromFile = readProvidersFile(providersFile);
  const providers = fromFile ?? {};
  validateProviders(providers);
  const publicUrl = (process.env.PUBLIC_URL ?? "").trim().replace(/\/+$/, "");

  return {
    port: Number(process.env.PORT ?? 8080),
    publicUrl: publicUrl || `http://localhost:${process.env.PORT ?? 8080}`,
    publicUrlSet: publicUrl !== "",
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    dataDir,
    ...loadKeys(dataDir),
    loginGrantSecret: parseLoginGrantSecret(process.env.LOGIN_GRANT_SECRET),
    defaultProvider: process.env.DEFAULT_PROVIDER ?? "generic",
    providers,
    providersFile: fromFile ? providersFile : null,
    discovery: {
      sources: parseDiscovery(process.env.DISCOVERY),
      allowedHosts: parseDiscoveryAllowedHosts(process.env.DISCOVERY_ALLOWED_HOSTS),
    },
    discovered: new Map(),
    caldavPollSeconds: pollSeconds(process.env.CALDAV_POLL_SECONDS),
    limits: {
      maxConcurrentRequests: Number(process.env.MAX_CONCURRENT_REQUESTS ?? 10),
      maxObjectsInGet: Number(process.env.MAX_OBJECTS_IN_GET ?? 500),
      maxObjectsInSet: Number(process.env.MAX_OBJECTS_IN_SET ?? 500),
      maxSizeUpload: Number(process.env.MAX_SIZE_UPLOAD ?? 50_000_000),
      maxUploadStoragePerAccount: Number(process.env.MAX_UPLOAD_STORAGE_PER_ACCOUNT ?? 100_000_000),
      maxSizeRequest: Number(process.env.MAX_SIZE_REQUEST ?? 10_000_000),
      maxCallsInRequest: Number(process.env.MAX_CALLS_IN_REQUEST ?? 64),
      maxInvitationsPerHour: Number(process.env.MAX_INVITATIONS_PER_HOUR ?? 1000),
    },
    blobCache: {
      maxTotalBytes: Number(process.env.BLOB_CACHE_MAX_BYTES ?? 256 * 1024 * 1024),
      maxPartBytes: Number(process.env.BLOB_CACHE_MAX_PART_BYTES ?? 50_000_000),
      ttlMs: Number(process.env.BLOB_CACHE_TTL_HOURS ?? 168) * 60 * 60_000,
    },
  };
}
