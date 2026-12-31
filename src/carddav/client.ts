// Minimal CardDAV client (RFC 6352). Implements just what we need to back
// JMAP for Contacts (RFC 9610): discover the user's address books, list the
// vCards in each, fetch them in batches, and write them back (PUT / DELETE
// on resources, extended MKCOL / PROPPATCH / DELETE on collections). We do
// not implement the change feed (sync-collection) yet; address-book state is
// computed from a content hash of each book's resources.
//
// We avoid a heavyweight WebDAV/XML library; the protocol surface we touch
// is small enough to hand-parse with a regex-based extractor that only looks
// at element local-names. CardDAV servers (Stalwart, Radicale, SOGo, Baikal,
// Apple Contacts Server, …) all emit predictable XML for these requests.

import crypto from "node:crypto";
import { Buffer } from "node:buffer";
import { getHeapStatistics } from "node:v8";
import type { Credentials } from "../auth/credentials.js";
import { JmapError } from "../jmap/errors.js";
import { loginName } from "../auth/providers.js";
import type { DavConfig } from "../util/config.js";
import { checkedFetch } from "../util/checkedFetch.js";
import { davFeaturesSeen, davServerKey } from "./features.js";
import { mapWithConcurrency } from "../util/concurrency.js";
import { log } from "../util/log.js";
import { elements, firstElement, replaceSections } from "../util/xml.js";

export interface CardDavOpts {
  host: string;
  port: number;
  secure?: boolean;
  basePath?: string;        // e.g. "/dav" - root of the DAV namespace
  principalPath?: string;   // override discovery, e.g. "/dav/addressbook/user@x.io/"
  creds: Credentials;
  /** Check the address of every connection (see TransportEntry). */
  checked?: boolean;
  /** Discover calendar-home-set (RFC 4791) instead of addressbook-home-set. */
  caldav?: boolean;
}

/**
 * Client options for a provider's DAV entry. Provider settings apply to
 * everyone who logs in through that provider, so a separate DAV login is
 * only used for the mail login it names in `forUser`; everyone else, and
 * every provider without one, gets the mail credentials.
 */
export function davOptions(cfg: DavConfig, mailCreds: Credentials): CardDavOpts {
  const { username, password, forUser, localPartLogin, ...rest } = cfg;
  const ownCreds = localPartLogin
    ? { ...mailCreds, username: loginName({ localPartLogin }, mailCreds.username) }
    : mailCreds;
  if (!username && !password && !forUser) return { ...rest, creds: ownCreds };
  // Also catches an unset $DAV_PASSWORD, which interpolates to "".
  if (!username || !password || !forUser) throw new Error("DAV username, password and forUser must be set together");
  const mine = forUser.toLowerCase() === mailCreds.username.toLowerCase();
  return { ...rest, creds: mine ? { mech: "PLAIN", username, password } : ownCreds };
}

export interface AddressBookInfo {
  /** Server-side path, slash-terminated. Stable per address book. */
  href: string;
  displayName: string;
  description: string | null;
  /** ctag or sync-token, when offered, else a digest of the cards' etags. Used to derive a JMAP state string. */
  ctag: string | null;
  /** The current user's privileges on the book, null when not reported. */
  privileges: string[] | null;
  /** vCard versions advertised in CARDDAV:supported-address-data, null when unreported. */
  supportedVersions?: string[] | null;
  /** Whether the server names it as the default book. */
  isDefault?: boolean;
  /** Who the book is shared with and whose it is, as ownCloud and Nextcloud say it. */
  sharing?: DavSharing;
}

/** What a collection says of its sharing (sharing/owncloud.ts reads it). */
export interface DavSharing {
  /** What the {http://owncloud.org/ns}invite property holds; null when the server has none for the collection. */
  invite: string | null;
  /** Whether DAV:owner (RFC 3744 §5.1) names the user. */
  owned: boolean;
}

/** The properties `davSharing` reads. */
export const SHARING_PROPS = ["http://owncloud.org/ns invite", "DAV:owner"];

/** `chunk` is one response of a PROPFIND that asked for SHARING_PROPS; `principal` the user's own. */
export function davSharing(chunk: string, principal: string): DavSharing {
  const path = (href: string | null) => {
    try {
      return href === null ? null : withoutTrailingSlashes(decodeURIComponent(new URL(href, "http://x").pathname));
    } catch {
      return null;
    }
  };
  const owner = path(pickHref(chunk, "owner"));
  // A property the server doesn't have comes back empty in a 404 propstat.
  const invite = [...elements(chunk, "invite")].find((e) => e.content.trim())?.content ?? null;
  return { invite, owned: owner !== null && owner === path(principal) };
}

export interface VCardResource {
  /** Server path of the .vcf resource. */
  href: string;
  etag: string | null;
  /** The card; "" for one that is there but too large to be read. */
  data: string;
}

// A JMAP client constructs a fresh CardDavClient per method call, and every
// contacts method starts by walking the discovery chain: .well-known redirects
// -> DAV root -> current-user-principal -> addressbook-home-set. That is up to
// four sequential PROPFINDs before any useful work, repeated on AddressBook/get,
// ContactCard/query and ContactCard/get alike.
//
// Both hops are stable for the lifetime of an account, so memoise them per
// (origin, username) across client instances. The long TTL is a safety valve
// for a server that gets reconfigured under us, not a correctness mechanism.
interface DiscoveryEntry {
  principal?: string;
  home?: string;
  at: number;
}
const discoveryCache = new Map<string, DiscoveryEntry>();
const DISCOVERY_TTL_MS = 60 * 60_000;

// The address-book list is a single Depth:1 PROPFIND, but the same JMAP
// envelope typically asks for it three or four times over. Cache it briefly.
// Correctness comes from invalidation, not the TTL: every write this client
// issues drops the entry and the listings below (a PUT changes the book's
// ctag, which feeds the JMAP state string), so the re-read the mutating paths
// do after a change still sees the server's new truth.
interface BookListEntry {
  books: AddressBookInfo[];
  /** The ctag the server names for each; null when it has none. */
  versions: Map<string, string | null>;
  at: number;
}
const bookListCache = new Map<string, BookListEntry>();
const BOOK_LIST_TTL_MS = 15_000;

// Per-collection resource listing (href + etag). Two callers want it:
// ContactCard/query, which turns it straight into ids, and multiGet, which uses
// the etags to decide which cards it already holds.
//
// Listing a large book costs its server seconds, and loading one takes a client
// longer than the book list above is kept. So a listing holds as long as the
// server names the same version (ctag) of the book, which is asked for again
// with each book list. Without a version it is good for one book list only.
// The upper limit is for a server whose ctag doesn't move when it should.
interface ResourceListEntry {
  resources: Array<{ href: string; etag: string | null }>;
  etags: Map<string, string | null>;
  /** The book's version when the listing was asked for; null when the server names none. */
  version: string | null;
  at: number;
}
const resourceListCache = new Map<string, ResourceListEntry>();
const RESOURCE_LIST_TTL_MS = 2 * 60_000;

// Counts the writes sent and answered. A listing that was under way meanwhile
// may lack one of them and is not cached.
let writes = 0;

/**
 * What is being asked for right now, by what and for whom: a client that opens
 * its contacts twice at the same moment has the server read them once. A write
 * in between makes it another question (`writes` is part of the key).
 */
const underWay = new Map<string, Promise<unknown>>();

function askOnce<T>(key: string, ask: () => Promise<T>): Promise<T> {
  const running = underWay.get(key);
  if (running) return running as Promise<T>;
  const asked = ask().finally(() => {
    if (underWay.get(key) === asked) underWay.delete(key);
  });
  underWay.set(key, asked);
  return asked;
}

/** Store an entry and let go of the ones past their time, which nobody reads again. */
export function rememberEntry<T extends { at: number }>(cache: Map<string, T>, key: string, entry: T, ttl: number): void {
  for (const [k, e] of cache) if (entry.at - e.at >= ttl) cache.delete(k);
  cache.set(key, entry);
}

// vCard bodies keyed by (identity, href, etag). An etag names an exact byte
// sequence, so an entry can never be wrong for its key -- the only staleness
// is in the etag we matched it against, which comes from resourceListCache. A
// contacts app re-reads the whole book on every load, so this drops nearly all
// the REPORT traffic in steady state. "" stands for one that is too large.
//
// Insertion-ordered Map as a crude LRU: the bound exists to stop enormous
// address books from pinning memory, not to manage a working set. It counts
// characters, as a card with a photo is a hundred times one without: a number
// of cards would either pin gigabytes or lose a large book each time it is read.
const vcardCache = new Map<string, string>();
/**
 * 256 million, or an eighth of the bytes the process has when that is less:
 * a card with one letter outside Latin-1 takes two bytes a character. Tests
 * lower it.
 */
export const vcardCacheLimits = { maxChars: Math.min(256 * 1024 * 1024, getHeapStatistics().heap_size_limit / 8) };
/** What an entry takes beside its text. */
const ENTRY_CHARS = 200;
let vcardChars = 0;
const charsOf = (key: string, data: string) => key.length + data.length + ENTRY_CHARS;

// Also holds CalDAV iCalendar bodies (their keys carry the "|cal" identity).
export function cachedBody(key: string): string | undefined {
  return vcardCache.get(key);
}

export function rememberVCard(key: string, data: string): void {
  // Re-insert so a re-read moves the entry to the young end.
  forgetVCard(key);
  vcardCache.set(key, data);
  vcardChars += charsOf(key, data);
  for (const k of vcardCache.keys()) {
    if (vcardChars <= vcardCacheLimits.maxChars) break;
    forgetVCard(k);
  }
}

function forgetVCard(key: string): void {
  const data = vcardCache.get(key);
  if (data === undefined) return;
  vcardCache.delete(key);
  vcardChars -= charsOf(key, data);
}

// HTTP methods that only read. Anything else invalidates the cached book list.
const READ_METHODS = new Set(["PROPFIND", "REPORT", "GET", "HEAD", "OPTIONS"]);

// Redirects are followed by hand, at most this many hops, and only to the
// configured origin (see absolutise).
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 4;

/**
 * Bounds on one exchange with the address book server: the deadline covers
 * the request, its redirects and reading the answer; the size is that of the
 * answer's body. Hitting either answers the JMAP call with serverUnavailable.
 * Tests lower them.
 */
export const cardDavLimits = { timeoutMs: 30_000, maxResponseBytes: 20 * 1024 * 1024 };

const isAbort = (e: unknown) =>
  (e as { name?: unknown } | null)?.name === "TimeoutError" || (e as { name?: unknown } | null)?.name === "AbortError";
const tooSlow = () => new JmapError("serverUnavailable", "the contacts server did not answer in time");
export class TooLarge extends JmapError {}
const tooLarge = () => new TooLarge("serverUnavailable", "the contacts server's answer is too large");

async function fetchInTime(url: string, init: RequestInit, checked = false): Promise<Response> {
  try {
    return await (checked ? checkedFetch : fetch)(url, init);
  } catch (e) {
    throw isAbort(e) ? tooSlow() : e;
  }
}

/** The answer's body as text, refused once it passes cardDavLimits.maxResponseBytes. */
export async function readText(res: Response): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (declared > cardDavLimits.maxResponseBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cardDavLimits.maxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof JmapError) throw e;
    throw isAbort(e) ? tooSlow() : e;
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Drop every memoised discovery result and book list. Production code never
 * needs this — a given account keeps talking to the same server — but tests
 * stand up a fresh fake DAV server per case behind the same (origin, user)
 * identity, so they must clear what the previous case cached.
 */
export function resetCardDavCaches(): void {
  discoveryCache.clear();
  bookListCache.clear();
  resourceListCache.clear();
  vcardCache.clear();
  vcardChars = 0;
  underWay.clear();
}

export function freshEntry<T extends { at: number }>(entry: T | undefined, ttl: number): T | null {
  if (!entry) return null;
  if (Date.now() - entry.at >= ttl) return null;
  return entry;
}

export class CardDavClient {
  private readonly opts: CardDavOpts;
  private readonly origin: string;
  private readonly authHeader: string;
  /** Cache identity: same server, same user => same discovery + book list. */
  protected readonly cacheKey: string;
  /** The server's name in features.ts and in the log. */
  readonly serverKey: string;
  /** The version (ctag) the server names for each book, as of the last list of them. */
  private readonly versions = new Map<string, string | null>();
  /** The vCard versions each book advertises, as of the last list of them. */
  private readonly supported = new Map<string, string[] | null>();

  constructor(opts: CardDavOpts) {
    this.opts = opts;
    const proto = opts.secure ? "https" : "http";
    this.origin = `${proto}://${opts.host}:${opts.port}`;
    this.authHeader = buildAuth(opts.creds);
    this.cacheKey = `${this.origin}|${opts.creds.username}|${opts.basePath ?? ""}|${opts.principalPath ?? ""}${opts.caldav ? "|cal" : ""}`;
    this.serverKey = davServerKey(opts.caldav ? "caldav" : "carddav", opts);
  }

  /** Find the principal URL via /.well-known/carddav (RFC 6764 §6). */
  async discoverPrincipal(): Promise<string> {
    if (this.opts.principalPath) return this.opts.principalPath;

    const cached = freshEntry(discoveryCache.get(this.cacheKey), DISCOVERY_TTL_MS);
    if (cached?.principal) return cached.principal;

    const start = this.opts.basePath ?? (this.opts.caldav ? "/.well-known/caldav" : "/.well-known/carddav");
    // 1. follow redirects from .well-known to the DAV root.
    const root = await this.followToCollection(start);

    // 2. PROPFIND on the DAV root for current-user-principal.
    const xml = await this.propfind(root, 0, [
      "DAV:current-user-principal",
    ]);
    const principal = pickHref(xml, "current-user-principal") ?? root;
    this.rememberDiscovery({ principal });
    return principal;
  }

  /**
   * Signs in and looks for the user's address book or calendar home, for the
   * connection test. False when the server answers but has none. Asks the
   * server each time and leaves nothing in the caches: they are kept per user
   * name, and a test must not succeed on the answer to another password.
   */
  async testSignIn(): Promise<boolean> {
    discoveryCache.delete(this.cacheKey);
    try {
      const principal = await this.discoverPrincipal();
      const name = this.opts.caldav ? "calendar-home-set" : "addressbook-home-set";
      const xml = await this.propfind(principal, 0, [
        `${this.opts.caldav ? "urn:ietf:params:xml:ns:caldav" : "urn:ietf:params:xml:ns:carddav"} ${name}`,
        "DAV:resourcetype",
      ]);
      // A path set by hand may lead straight to the home or to a collection in it.
      return pickHref(xml, name) !== null || hasResourceType(xml, this.opts.caldav ? "calendar" : "addressbook");
    } finally {
      discoveryCache.delete(this.cacheKey);
    }
  }

  /** From the principal URL, locate the addressbook-home-set (slash-terminated). */
  async addressBookHome(): Promise<string> {
    const cached = freshEntry(discoveryCache.get(this.cacheKey), DISCOVERY_TTL_MS);
    if (cached?.home) return cached.home;

    const principal = await this.discoverPrincipal();
    const homeSet = this.opts.caldav
      ? "urn:ietf:params:xml:ns:caldav calendar-home-set"
      : "urn:ietf:params:xml:ns:carddav addressbook-home-set";
    const homeXml = await this.propfind(principal, 0, [homeSet]);
    const found = pickHref(homeXml, splitProp(homeSet)[1]) ?? principal;
    const home = found.endsWith("/") ? found : found + "/";
    this.rememberDiscovery({ home });
    return home;
  }

  private rememberDiscovery(patch: { principal?: string; home?: string }): void {
    const existing = freshEntry(discoveryCache.get(this.cacheKey), DISCOVERY_TTL_MS);
    const now = Date.now();
    for (const [k, e] of discoveryCache) if (now - e.at >= DISCOVERY_TTL_MS) discoveryCache.delete(k);
    discoveryCache.set(this.cacheKey, {
      principal: patch.principal ?? existing?.principal,
      home: patch.home ?? existing?.home,
      at: existing?.at ?? now,
    });
  }

  /**
   * From a principal URL, locate the addressbook-home-set, then enumerate
   * every addressbook collection beneath it. `fresh` bypasses the short-lived
   * list cache for change detection and writes.
   */
  async listAddressBooks(fresh = false): Promise<AddressBookInfo[]> {
    const cached = fresh ? null : freshEntry(bookListCache.get(this.cacheKey), BOOK_LIST_TTL_MS);
    const { books, versions } = cached ?? (await askOnce(this.question(fresh ? "books:fresh" : "books"), () => this.readAddressBooks()));
    this.versions.clear();
    for (const [href, version] of versions) this.versions.set(href, version);
    this.supported.clear();
    for (const b of books) this.supported.set(b.href, b.supportedVersions ?? null);
    return books;
  }

  /** The key for askOnce. With the credentials: an answer to other ones is nobody else's. */
  private question(what: string): string {
    return [writes, this.cacheKey, this.authHeader, what].join("|");
  }

  private async readAddressBooks(): Promise<BookListEntry> {
    const home = await this.addressBookHome();

    const before = writes;
    const xml = await this.propfind(home, 1, [
      "DAV:resourcetype",
      "DAV:displayname",
      "urn:ietf:params:xml:ns:carddav addressbook-description",
      // On the home itself, by servers that have a default book.
      "urn:ietf:params:xml:ns:carddav default-addressbook-URL",
      "urn:ietf:params:xml:ns:carddav supported-address-data",
      "http://calendarserver.org/ns/ getctag",
      "DAV:sync-token",
      "DAV:current-user-privilege-set",
      ...SHARING_PROPS,
    ]);
    const principal = await this.discoverPrincipal();

    const responses = splitResponses(xml);
    const named = responses.map((r) => pickHref(r, "default-addressbook-URL")).find(Boolean)?.replace(/\/*$/, "/");
    const books: AddressBookInfo[] = [];
    for (const r of responses) {
      if (!hasResourceType(r, "addressbook")) continue;
      const href = extractHref(r);
      if (!href) continue;
      books.push({
        href,
        // A property the server doesn't have comes back empty in a 404 propstat.
        displayName: textOf(r, "displayname") || leafName(href),
        description: textOf(r, "addressbook-description") || null,
        ctag: textOf(r, "getctag") || textOf(r, "sync-token") || null,
        privileges: currentUserPrivileges(r),
        supportedVersions: supportedVCardVersions(r),
        sharing: davSharing(r, principal),
        ...(named && href.replace(/\/*$/, "/") === named ? { isDefault: true } : {}),
      });
    }
    // The state comes from these books, so no listing older than them may be
    // answered under it.
    this.versions.clear();
    for (const b of books) this.versions.set(b.href, b.ctag);
    const versions = new Map(this.versions);
    for (const [k, listing] of resourceListCache) {
      if (k.startsWith(`${this.cacheKey}|`) && !this.isCurrent(k.slice(this.cacheKey.length + 1), listing)) resourceListCache.delete(k);
    }
    // Neither getctag nor sync-token is required by RFC 6352. For a book with
    // neither, the etags of its cards tell whether something changed. Left
    // null if that fails too.
    await mapWithConcurrency(books.filter((b) => !b.ctag), 4, async (b) => {
      b.ctag = await this.listResources(b.href).then(etagDigest, () => null);
    });
    const entry = { books, versions, at: Date.now() };
    if (writes === before) rememberEntry(bookListCache, this.cacheKey, entry, BOOK_LIST_TTL_MS);
    return entry;
  }

  /**
   * Whether a listing is still what the server has. Without a version it is as
   * good as the list of books it was read under: readAddressBooks drops it.
   */
  private isCurrent(bookHref: string, listing: ResourceListEntry): boolean {
    return listing.version !== null && listing.version === this.versions.get(bookHref);
  }

  /** The kept listing of a book's cards, null when there is none that holds. */
  private keptListing(bookHref: string): ResourceListEntry | null {
    const kept = freshEntry(resourceListCache.get(`${this.cacheKey}|${bookHref}`), RESOURCE_LIST_TTL_MS);
    return kept && (kept.version === null || this.isCurrent(bookHref, kept)) ? kept : null;
  }

  /** List the .vcf resources in a single address-book collection. `fresh` bypasses the listing cache. */
  async listResources(bookHref: string, fresh = false): Promise<Array<{ href: string; etag: string | null }>> {
    const kept = fresh ? null : this.keptListing(bookHref);
    if (kept) return kept.resources;
    // The version from before the listing: one that is newer than the listing
    // would have it pass for what the book holds.
    const version = this.versions.get(bookHref) ?? null;
    return askOnce(this.question(`cards ${fresh ? "fresh " : ""}${version} ${bookHref}`), () => this.readResources(bookHref, version));
  }

  private async readResources(bookHref: string, version: string | null): Promise<Array<{ href: string; etag: string | null }>> {
    const before = writes;
    const xml = await this.propfind(bookHref, 1, ["DAV:getetag", "DAV:resourcetype"]);
    const responses = splitResponses(xml);
    const out: Array<{ href: string; etag: string | null }> = [];
    const norm = (href: string) => {
      const path = href.replace(/^https?:\/\/[^/]+/i, "");
      try {
        return withoutTrailingSlashes(decodeURIComponent(path));
      } catch {
        return withoutTrailingSlashes(path);
      }
    };
    const self = norm(bookHref);
    for (const r of responses) {
      if (hasResourceType(r, "collection")) continue; // skip the book itself
      const href = extractHref(r);
      if (!href || norm(href) === self) continue;
      out.push({ href, etag: textOf(r, "getetag") });
    }
    const listing = { resources: out, etags: new Map(out.map((r) => [r.href, r.etag])), version, at: Date.now() };
    if (writes === before) rememberEntry(resourceListCache, `${this.cacheKey}|${bookHref}`, listing, RESOURCE_LIST_TTL_MS);
    return out;
  }

  /** Drop the account's cached list of books and the listings of their cards. */
  private forgetLists(): void {
    bookListCache.delete(this.cacheKey);
    for (const k of resourceListCache.keys()) if (k.startsWith(`${this.cacheKey}|`)) resourceListCache.delete(k);
  }

  /**
   * Whether `resourceHref` names a resource inside the address book at
   * `bookHref`. A ContactCard id carries both, so this keeps an id to a card
   * of that book. The resource must be a path, or an absolute URL on the DAV
   * origin, whose segments begin with the book's and add at least one more.
   * Empty segments (`//`, a trailing slash), a backslash, a query, a fragment,
   * control characters, and any segment a server could take as `.` or `..`
   * (see isDotSegment), also percent-encoded at any depth or in an overlong
   * UTF-8 form, are refused.
   */
  isInBook(bookHref: string, resourceHref: string): boolean {
    const book = this.localPath(bookHref);
    const resource = this.localPath(resourceHref);
    if (book === null || resource === null) return false;
    if (/[\\?#\u0000-\u001f\u007f]/.test(resource)) return false;
    const bookSegs = book.split("/").filter((s) => s !== "");
    const segs = resource.split("/").slice(1);
    if (segs.length <= bookSegs.length || segs.some((s) => s === "")) return false;
    for (let i = 0; i < bookSegs.length; i++) {
      if (decodeSegment(segs[i]!) !== decodeSegment(bookSegs[i]!)) return false;
    }
    return segs.every((s) => {
      if (OVERLONG_UTF8.test(s)) return false;
      const plain = unescapePathChars(s);
      return plain !== null && plain.split(/[/\\]/).every((p) => !isDotSegment(p));
    });
  }

  /** The path part of an href on this server; null for anything else. */
  private localPath(href: string): string | null {
    let path = href;
    const abs = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#\\]*)([\s\S]*)$/i.exec(href);
    if (abs) {
      let base: URL;
      try {
        base = new URL(`${abs[1]}//${abs[2]}/`);
      } catch {
        return null;
      }
      if (base.origin !== new URL(this.origin).origin || base.username || base.password) return null;
      path = abs[3]!;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      return null;
    }
    return path.startsWith("/") && !path.startsWith("//") ? path : null;
  }

  private vcardKey(href: string, etag: string): string {
    return `${this.cacheKey}|${href}|${etag}`;
  }

  /**
   * Fetch a batch of vCards by href via `addressbook-multiget` (RFC 6352
   * §8.7). One round trip per chunk, for the cards nobody holds or is asking
   * for already.
   */
  async multiGet(bookHref: string, hrefs: string[]): Promise<VCardResource[]> {
    const etags = this.keptListing(bookHref)?.etags;
    const out: VCardResource[] = [];
    const awaited = new Map<Promise<VCardResource[]>, Set<string>>();
    const hrefsToFetch: string[] = [];
    const version = this.versions.get(bookHref) ?? null;
    const cardKey = (href: string) => this.question(`card ${version} ${href}`);
    for (const href of hrefs) {
      const etag = etags?.get(href);
      const hit = etag ? cachedBody(this.vcardKey(href, etag)) : undefined;
      const running = underWay.get(cardKey(href)) as Promise<VCardResource[]> | undefined;
      if (etag && hit !== undefined) out.push({ href, etag, data: hit });
      else if (running) awaited.set(running, (awaited.get(running) ?? new Set()).add(href));
      else hrefsToFetch.push(href);
    }
    if (hrefsToFetch.length > 0) {
      const asked = this.readCards(bookHref, hrefsToFetch, etags);
      const keys = hrefsToFetch.map(cardKey);
      for (const key of keys) underWay.set(key, asked);
      try {
        out.push(...(await asked));
      } finally {
        for (const key of keys) if (underWay.get(key) === asked) underWay.delete(key);
      }
    }
    for (const [running, wanted] of awaited) out.push(...(await running).filter((r) => wanted.has(r.href)));
    return out;
  }

  private wantsV4(bookHref: string): boolean {
    return this.supported.get(bookHref)?.includes("4.0") === true;
  }

  /** Asks for the cards, for fewer at a time while the answer is too large. One that is too large by itself is left out. */
  private async readCards(
    bookHref: string,
    hrefsToFetch: string[],
    etags?: Map<string, string | null>,
    opts: { raw?: boolean } = {},
  ): Promise<VCardResource[]> {
    const out: VCardResource[] = [];
    const addrData = !opts.raw && this.wantsV4(bookHref)
      ? `<C:address-data content-type="text/vcard" version="4.0"/>`
      : `<C:address-data/>`;
    const body =
      `<?xml version="1.0" encoding="utf-8" ?>\n` +
      `<C:addressbook-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">\n` +
      `  <D:prop><D:getetag/>${addrData}</D:prop>\n` +
      hrefsToFetch.map((h) => `  <D:href>${escapeXml(h)}</D:href>`).join("\n") +
      `\n</C:addressbook-multiget>`;

    let xml: string;
    try {
      xml = await this.request("REPORT", bookHref, body, { Depth: "1" });
    } catch (e) {
      if (!(e instanceof TooLarge)) throw e;
      if (hrefsToFetch.length < 2) {
        const [href] = hrefsToFetch as [string];
        log.warn({ href, maxBytes: cardDavLimits.maxResponseBytes }, "a contact is too large to be read; left out");
        // Not asked for again until it changes: finding it takes several large answers.
        const etag = etags?.get(href);
        if (etag && !opts.raw) rememberVCard(this.vcardKey(href, etag), "");
        return [{ href, etag: etag ?? null, data: "" }];
      }
      const half = hrefsToFetch.length >> 1;
      return [...(await this.readCards(bookHref, hrefsToFetch.slice(0, half), etags, opts)), ...(await this.readCards(bookHref, hrefsToFetch.slice(half), etags, opts))];
    }
    // A server can encode a segment differently or answer with an absolute
    // URL. The cache and readers waiting on this batch use the requested href.
    const key = (path: string) => JSON.stringify(path.split("/").map(decodeSegment));
    const requested = new Map<string, Set<string>>();
    for (const href of hrefsToFetch) {
      const path = this.localPath(href);
      if (!path) continue;
      const id = key(path);
      requested.set(id, (requested.get(id) ?? new Set()).add(href));
    }
    for (const r of splitResponses(xml)) {
      const raw = extractHref(r);
      const path = raw && this.localPath(raw);
      if (!path) continue;
      const id = key(path);
      const hrefs = requested.get(id);
      const data = textOf(r, "address-data");
      if (!hrefs || !data) continue;
      requested.delete(id);
      const etag = textOf(r, "getetag");
      for (const href of hrefs) {
        if (etag && !opts.raw) rememberVCard(this.vcardKey(href, etag), data);
        out.push({ href, etag, data });
      }
    }
    return out;
  }

  /** Fetch vCard bodies from the server, bypassing the cache (writes need the live body and ETag). */
  async fetchCards(bookHref: string, hrefs: string[], opts?: { raw?: boolean }): Promise<VCardResource[]> {
    return this.readCards(bookHref, hrefs, undefined, opts);
  }

  /** Fetch a vCard body and its ETag directly via GET. */
  async currentCard(href: string, version?: "3.0" | "4.0"): Promise<VCardResource> {
    const res = await this.raw("GET", href, null, version ? { Accept: `text/vcard; version=${version}` } : {});
    if (res.status === 404) throw new JmapError("notFound", "no such resource");
    if (!res.ok) throw await httpError("GET", href, res);
    return { href, etag: res.headers.get("etag"), data: await readText(res) };
  }

  // -- writes ---------------------------------------------------------------

  /**
   * Store a vCard. `ifMatch` guards an update against concurrent edits
   * (RFC 7232 §3.1); without it we send `If-None-Match: *` so a create can
   * never clobber an existing resource. Returns the new ETag when the server
   * offers one.
   */
  async putResource(
    href: string,
    vcard: string,
    opts: { ifMatch?: string | null; contentType?: string; overwrite?: boolean; headers?: Record<string, string> } = {},
  ): Promise<{ etag: string | null }> {
    const headers: Record<string, string> = { "Content-Type": opts.contentType ?? "text/vcard; charset=utf-8", ...opts.headers };
    if (opts.ifMatch) headers["If-Match"] = opts.ifMatch;
    else if (!opts.overwrite) headers["If-None-Match"] = "*";
    const res = await this.raw("PUT", href, vcard, headers);
    if (res.status === 412) throw new CardDavConflict(href);
    if (!res.ok) throw await httpError("PUT", href, res);
    return { etag: res.headers.get("etag") };
  }

  /** Delete a vCard resource (or an address-book collection). Missing is fine unless `mustExist`. */
  async deleteResource(href: string, opts: { ifMatch?: string | null; mustExist?: boolean; headers?: Record<string, string> } = {}): Promise<void> {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.ifMatch) headers["If-Match"] = opts.ifMatch;
    const res = await this.raw("DELETE", href, null, headers);
    if (res.status === 412) throw new CardDavConflict(href);
    if (res.status === 404 && opts.mustExist) throw new JmapError("notFound", "no such resource");
    if (!res.ok && res.status !== 404) throw await httpError("DELETE", href, res);
  }

  /**
   * Create an address-book collection via extended MKCOL (RFC 5689), which
   * lets us set the resourcetype and display name in one round trip. Radicale,
   * Stalwart, Baikal, SOGo and Apple's server all accept this form.
   */
  async makeAddressBook(
    href: string,
    props: { displayName: string; description?: string | null },
  ): Promise<void> {
    const body =
      `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">\n` +
      `  <D:set><D:prop>\n` +
      `    <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>\n` +
      `    <D:displayname>${escapeXml(props.displayName)}</D:displayname>\n` +
      (props.description ? `    <C:addressbook-description>${escapeXml(props.description)}</C:addressbook-description>\n` : "") +
      `  </D:prop></D:set>\n` +
      `</D:mkcol>`;
    const res = await this.raw("MKCOL", href, body, { "Content-Type": "application/xml; charset=utf-8" });
    if (res.status === 405) throw new CardDavConflict(href); // already exists
    if (!res.ok) throw await httpError("MKCOL", href, res);
    // 207 from an extended MKCOL means some property failed to set.
    if (res.status === 207) {
      const text = await readText(res);
      if (/HTTP\/1\.[01] (4\d\d|5\d\d)/.test(text)) {
        throw new JmapError("invalidProperties", "CardDAV MKCOL: the server refused a property");
      }
    }
  }

  /** PROPPATCH displayname / addressbook-description on a collection. */
  async updateAddressBookProps(
    href: string,
    props: { displayName?: string; description?: string | null },
  ): Promise<void> {
    const set: string[] = [];
    const remove: string[] = [];
    if (props.displayName !== undefined) set.push(`<D:displayname>${escapeXml(props.displayName)}</D:displayname>`);
    if (props.description !== undefined) {
      if (props.description) set.push(`<C:addressbook-description>${escapeXml(props.description)}</C:addressbook-description>`);
      else remove.push(`<C:addressbook-description/>`);
    }
    if (set.length === 0 && remove.length === 0) return;
    const body =
      `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<D:propertyupdate xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">\n` +
      (set.length ? `  <D:set><D:prop>${set.join("")}</D:prop></D:set>\n` : "") +
      (remove.length ? `  <D:remove><D:prop>${remove.join("")}</D:prop></D:remove>\n` : "") +
      `</D:propertyupdate>`;
    const res = await this.raw("PROPPATCH", href, body, { "Content-Type": "application/xml; charset=utf-8" });
    if (!res.ok && res.status !== 207) throw await httpError("PROPPATCH", href, res);
    const text = await readText(res);
    if (/HTTP\/1\.[01] (4\d\d|5\d\d)/.test(text)) {
      throw new JmapError("invalidProperties", "CardDAV PROPPATCH: the server refused a property");
    }
  }

  // -- low-level ----------------------------------------------------------

  /** Whether `url` is the home collection, as far as it is known. */
  private isHome(url: string): boolean {
    const home = discoveryCache.get(this.cacheKey)?.home;
    try {
      return home !== undefined && url === absolutise(this.origin, home);
    } catch {
      return false;
    }
  }

  /**
   * Asks the server what it can do, for when no answer of its has said so yet
   * for its home collection (features.ts): the names in the DAV header of an
   * OPTIONS answer on it, in small letters. Throws when the server doesn't
   * answer or sends no such header.
   */
  async davFeatures(): Promise<string[]> {
    const res = await this.raw("OPTIONS", await this.addressBookHome(), null);
    await res.body?.cancel().catch(() => {});
    const dav = res.headers.get("dav");
    if (!res.ok || !dav) throw new Error(`DAV OPTIONS ${res.status}: ${dav ? "refused" : "no DAV header"}`);
    return davFeaturesSeen(this.serverKey, dav);
  }

  /**
   * A request no other method makes, to any address of the server, with the
   * user's login. Like every request it stays on the configured origin, and
   * the answer is read within the same bounds. `link` is its Link header.
   */
  async onOrigin(method: string, path: string, body: string | null, headers: Record<string, string> = {}): Promise<{ status: number; text: string; link: string | null }> {
    const res = await this.raw(method, path, body, headers);
    return { status: res.status, link: res.headers.get("link"), text: await readText(res) };
  }

  protected async raw(
    method: string,
    path: string,
    body: string | null,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    if (READ_METHODS.has(method.toUpperCase())) return this.send(method, path, body, headers);
    // Any write invalidates the cached lists: a PUT or DELETE moves the
    // collection's ctag (and so its JMAP state) and the resource's etag, and
    // MKCOL / PROPPATCH change the set itself. They are dropped before the
    // request, and again once it is over (also when it failed midway) for what
    // was read while it was under way.
    this.wrote();
    try {
      return await this.send(method, path, body, headers);
    } finally {
      this.wrote();
    }
  }

  private wrote(): void {
    writes++;
    this.forgetLists();
  }

  private async send(
    method: string,
    path: string,
    body: string | null,
    headers: Record<string, string>,
  ): Promise<Response> {
    let url = absolutise(this.origin, path);
    const asked = url;
    // Redirects are followed here rather than by fetch, so every hop goes
    // through absolutise: the request and its Authorization header stay on
    // the configured origin, which also rules out a switch from https to http.
    // The signal stays on the returned response, so the deadline also covers
    // the caller reading its body.
    const signal = AbortSignal.timeout(cardDavLimits.timeoutMs);
    for (let hop = 0; ; hop++) {
      const res = await fetchInTime(url, {
        method,
        headers: { Authorization: this.authHeader, ...headers },
        ...(body === null ? {} : { body }),
        redirect: "manual",
        signal,
      }, this.opts.checked);
      log.debug({ method, url, status: res.status }, "carddav request");
      const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get("location") : null;
      if (!location) {
        const dav = res.ok ? res.headers.get("dav") : null;
        if (dav && this.isHome(asked)) davFeaturesSeen(this.serverKey, dav);
        return res;
      }
      await res.body?.cancel().catch(() => {});
      if (hop >= MAX_REDIRECTS) throw new Error("CardDAV: too many redirects");
      url = this.redirectTarget(url, location);
      // As fetch does: 303 turns the request into a GET without a body.
      if (res.status === 303 && method !== "HEAD") {
        method = "GET";
        body = null;
      }
    }
  }

  /** Where a redirect from `current` leads; throws when it leaves the origin. */
  private redirectTarget(current: string, location: string): string {
    let target: string;
    try {
      target = new URL(location, current).href;
    } catch {
      throw new Error("CardDAV: invalid redirect");
    }
    return absolutise(this.origin, target);
  }

  private async followToCollection(path: string): Promise<string> {
    let url = absolutise(this.origin, path);
    const signal = AbortSignal.timeout(cardDavLimits.timeoutMs);
    for (let i = 0; i < 4; i++) {
      const res = await fetchInTime(url, {
        method: "PROPFIND",
        headers: { Authorization: this.authHeader, Depth: "0", "Content-Type": "application/xml" },
        body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
        redirect: "manual",
        signal,
      }, this.opts.checked);
      log.debug({ url, status: res.status }, "carddav discovery probe");
      // Only the status and Location are used.
      await res.body?.cancel().catch(() => {});
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) break;
        url = this.redirectTarget(url, loc);
        continue;
      }
      // surface auth/server errors here so callers see a useful message
      if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error(`CardDAV ${res.status}: auth required`), { status: res.status });
      }
      const u = new URL(url);
      return u.pathname.endsWith("/") ? u.pathname : u.pathname + "/";
    }
    throw new Error("CardDAV: too many redirects in discovery");
  }

  protected async propfind(path: string, depth: 0 | 1, props: string[]): Promise<string> {
    const ns = collectNamespaces(props);
    const propXml = props.map((p) => {
      const [nsUri, name] = splitProp(p);
      const prefix = ns.prefix(nsUri);
      return `<${prefix}:${name}/>`;
    }).join("");

    const body =
      `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<D:propfind ${ns.declarations()}>\n` +
      `  <D:prop>${propXml}</D:prop>\n` +
      `</D:propfind>`;
    return this.request("PROPFIND", path, body, { Depth: String(depth) });
  }

  protected async request(
    method: string,
    path: string,
    body: string,
    extra: Record<string, string> = {},
  ): Promise<string> {
    const res = await this.raw(method, path, body, {
      "Content-Type": "application/xml; charset=utf-8",
      ...extra,
    });
    if (!res.ok && res.status !== 207) throw await httpError(method, path, res);
    return await readText(res);
  }
}

/** Thrown on 412 (If-Match / If-None-Match failed) or 405 on MKCOL (exists). */
export class CardDavConflict extends Error {
  constructor(readonly href: string) {
    super(`CardDAV conflict on ${href}`);
  }
}

// The message reaches JMAP clients as an error description, so it carries the
// status code only: nothing of the server's answer, not even its reason phrase.
export async function httpError(method: string, path: string, res: Response): Promise<Error> {
  await res.body?.cancel().catch(() => {});
  log.warn({ method, path, status: res.status }, "carddav request failed");
  return Object.assign(new Error(`CardDAV ${method} failed with status ${res.status}`), { status: res.status });
}

// -----------------------------------------------------------------------
// XML helpers (deliberately small, namespace-aware on local name only).
// -----------------------------------------------------------------------

function buildAuth(c: Credentials): string {
  if (c.mech === "PLAIN" && c.password) {
    const b64 = Buffer.from(`${c.username}:${c.password}`).toString("base64");
    return `Basic ${b64}`;
  }
  if (c.mech === "XOAUTH2" && c.accessToken) {
    return `Bearer ${c.accessToken}`;
  }
  if (c.password) {
    const b64 = Buffer.from(`${c.username}:${c.password}`).toString("base64");
    return `Basic ${b64}`;
  }
  throw new Error(`unsupported carddav auth mech: ${c.mech}`);
}

/**
 * The URL a request for `pathOrUrl` goes to. A path is taken relative to the
 * configured origin. An absolute URL, whether it came from the server (a
 * multistatus href, a Location header) or anywhere else, is accepted only
 * when it has the same scheme, host and port and no user name; anything else
 * throws, so no request is sent.
 */
function absolutise(origin: string, pathOrUrl: string): string {
  const raw = /^[a-z][a-z0-9+.-]*:/i.test(pathOrUrl)
    ? pathOrUrl
    : origin + (pathOrUrl.startsWith("/") ? "" : "/") + pathOrUrl;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("CardDAV: invalid address");
  }
  if (url.origin !== new URL(origin).origin || url.username || url.password) {
    throw Object.assign(new Error("CardDAV: refused an address outside the configured server"), { outside: url.host });
  }
  return url.href;
}

/** One path segment, percent-decoded once; as it is when it doesn't decode. */
function decodeSegment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Undo percent-encoding of `.`, `/`, `\`, `%`, `;`, NUL, space and tab until
 * nothing changes, so a dot segment shows however often it was encoded. Null
 * when it is still changing after more rounds than any server decodes.
 */
function unescapePathChars(s: string): string | null {
  let cur = s;
  for (let i = 0; i < 5; i++) {
    const next = cur.replace(/%(2e|2f|5c|25|3b|00|20|09)/gi, (m) => String.fromCharCode(parseInt(m.slice(1), 16)));
    if (next === cur) return cur;
    cur = next;
  }
  return null;
}

/**
 * A segment a server could take as `.` or `..`: nothing but dots, optionally
 * followed by what some servers cut off before resolving the path (a path
 * parameter after `;` in servlet containers, everything after a NUL, trailing
 * whitespace). `.hidden.vcf` or `..vcf` are names, not references.
 */
function isDotSegment(p: string): boolean {
  return /^\.+(?:[;\u0000\s][\s\S]*)?$/.test(p);
}

// Overlong UTF-8 forms (a "." written as %c0%ae and the like), which no
// encoder writes and some servers decode to a dot or a slash.
const OVERLONG_UTF8 = /%(?:c0|c1)|%e0%[89][0-9a-f]|%f0%8[0-9a-f]/i;

/** A path without the slashes at its end. */
export function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  return path.slice(0, end);
}

/** The last segment of a collection's path, its name when it has no other. */
export function leafName(href: string): string {
  const trimmed = withoutTrailingSlashes(href);
  return decodeSegment(trimmed.slice(trimmed.lastIndexOf("/") + 1));
}

/** Stands in for the ctag of a collection without one; null when a member has no etag. */
export function etagDigest(members: Array<{ href: string; etag: string | null }>): string | null {
  if (members.some((m) => !m.etag)) return null;
  const lines = members.map((m) => `${m.href}\u0000${m.etag}`).sort();
  return "etags:" + crypto.createHash("sha1").update(lines.join("\u0000")).digest("base64url");
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Property spec → [namespace URI, local name]. Accepts `"<uri> <name>"`,
 * the shorthand `"DAV:<name>"`, or a bare name (DAV: namespace).
 *
 * The shorthand used to be emitted verbatim as `<D:DAV:resourcetype/>` —
 * malformed XML that lenient servers (Stalwart) ignore by answering allprop,
 * but strict ones (Radicale) reject outright.
 */
export function splitProp(p: string): [string, string] {
  if (p.includes(" ")) {
    const idx = p.indexOf(" ");
    return [p.slice(0, idx), p.slice(idx + 1).trim()];
  }
  if (p.startsWith("DAV:")) return ["DAV:", p.slice(4)];
  return ["DAV:", p];
}

function collectNamespaces(props: string[]): { prefix(uri: string): string; declarations(): string } {
  const map = new Map<string, string>([
    ["DAV:", "D"],
    ["urn:ietf:params:xml:ns:carddav", "C"],
    ["urn:ietf:params:xml:ns:caldav", "CAL"],
    ["http://calendarserver.org/ns/", "CS"],
  ]);
  for (const p of props) {
    const [uri] = splitProp(p);
    if (!map.has(uri)) map.set(uri, `n${map.size}`);
  }
  return {
    prefix: (uri: string) => map.get(uri) ?? "D",
    declarations: () =>
      Array.from(map.entries())
        .map(([uri, prefix]) => `xmlns:${prefix}="${uri}"`)
        .join(" "),
  };
}

/** Split a multistatus body into one chunk per <response>. */
export function splitResponses(xml: string): string[] {
  return [...elements(xml, "response", "")].map((e) => e.content);
}

/** Pull the first <href> child, decoded. */
export function extractHref(chunk: string): string | null {
  const href = firstElement(chunk, "href");
  return href && decodeXmlText(href.content).trim();
}

/** Read the text content of the first element with the given local name. */
export function textOf(chunk: string, localName: string): string | null {
  const el = firstElement(chunk, localName);
  return el && decodeXmlText(el.content).trim();
}

/** Detect a resourcetype that includes a given local name (e.g. "addressbook"). */
export function hasResourceType(chunk: string, localName: string): boolean {
  const block = textOf(chunk, "resourcetype");
  if (block !== null) {
    return new RegExp(`<(?:[A-Za-z][\\w-]*:)?${localName}(?![\\w-])`, "i").test(block);
  }
  // Some servers return resourcetype as a self-closing wrapper; fall back to a
  // raw scan of the chunk.
  const open = /<(?:[A-Za-z][\w-]*:)?resourcetype\b[^>]*>/i.exec(chunk.slice(0, chunk.lastIndexOf(">") + 1));
  return open !== null && new RegExp(`<(?:[A-Za-z][\\w-]*:)?${localName}(?![\\w-])`, "i").test(chunk.slice(open.index + open[0].length));
}

/**
 * The current user's privileges on a collection (RFC 3744 §5.4), as local
 * names: "read", "write-content", "all"… Null when the server did not report
 * the property, or reported it empty in a 404 propstat.
 */
export function currentUserPrivileges(chunk: string): string[] | null {
  const block = textOf(chunk, "current-user-privilege-set");
  if (!block) return null;
  const names = [...elements(block, "privilege")].flatMap(({ content }) => {
    const name = /^\s*<(?:[A-Za-z][\w-]*:)?([\w-]+)/.exec(content)?.[1];
    return name ? [name.toLowerCase()] : [];
  });
  return names.length > 0 ? names : null;
}

/**
 * Whether resources can be written into a collection. `write-content` is the
 * one that matters: Radicale reports it without `bind`, and a read-only
 * Nextcloud collection (birthdays, a read-only share) may still carry
 * `write-properties`. Unknown privileges withhold nothing.
 */
export function canWriteContent(privileges: string[] | null): boolean {
  return privileges === null || privileges.some((p) => p === "all" || p === "write" || p === "write-content");
}

/** vCard versions a book advertises in CARDDAV:supported-address-data (e.g. ["3.0", "4.0"]), null when unreported. */
function supportedVCardVersions(chunk: string): string[] | null {
  const versions = new Set<string>();
  let reported = false;
  for (const { content } of elements(chunk, "propstat")) {
    const status = textOf(content, "status");
    if (status && !/\s2\d\d(?:\s|$)/.test(status)) continue;
    const set = firstElement(content, "supported-address-data");
    if (!set) continue;
    for (const { attributes } of elements(set.content, "address-data-type")) {
      const ct = /(?:^|\s)content-type\s*=\s*["']([^"']*)["']/i.exec(attributes)?.[1]?.split(";")[0]?.trim().toLowerCase();
      if (ct && ct !== "text/vcard" && ct !== "text/x-vcard") continue;
      reported = true;
      const ver = /(?:^|\s)version\s*=\s*["']([^"']*)["']/i.exec(attributes)?.[1]?.trim();
      versions.add(ver || "3.0");
    }
  }
  return reported ? [...versions] : null;
}

/** Pick the first href inside the named element, e.g. <addressbook-home-set><href>…</href></addressbook-home-set>. */
export function pickHref(xml: string, parentLocalName: string): string | null {
  // A server that lacks the property in one place answers with an empty element there.
  for (const { content } of elements(xml, parentLocalName)) if (content.trim()) return extractHref(content);
  return null;
}

const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/**
 * Element text as XML defines it, in one pass: a CDATA section is taken as it
 * is, and each entity or character reference outside one is decoded once. A
 * character reference that names no XML character (beyond U+10FFFF, a
 * surrogate, U+0000) stays as written.
 */
function decodeXmlText(s: string): string {
  return replaceSections(s, "<![CDATA[", "]]>", (inner) => inner, decodeReferences);
}

function decodeReferences(s: string): string {
  // Some servers write the CR at the end of each line like this, and a photo has thousands.
  s = s.replaceAll("&#13;", "\r");
  if (!s.includes("&")) return s;
  return s.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#[0-9]+);/g, (m, ref: string) => {
    const named = NAMED_ENTITIES[ref];
    if (named !== undefined) return named;
    const cp = ref[1] === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    const valid = cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
    return valid ? String.fromCodePoint(cp) : m;
  });
}
