// Minimal CalDAV client (RFC 4791). Discovery, auth and transport are
// the CardDAV client's (same WebDAV underneath); this adds the calendar
// collection listing, the two REPORTs JMAP for Calendars needs, and event
// PUT / DELETE.

import crypto from "node:crypto";
import {
  CardDavClient, SHARING_PROPS, TooLarge, cachedBody, cardDavLimits, currentUserPrivileges, davSharing, escapeXml, etagDigest, extractHref, freshEntry, hasResourceType, httpError, leafName, readText, rememberEntry, rememberVCard, splitResponses, textOf, type CardDavOpts, type DavSharing, withoutTrailingSlashes,
} from "../carddav/client.js";
import { JmapError } from "../jmap/errors.js";
import { mapWithConcurrency } from "../util/concurrency.js";
import { log } from "../util/log.js";
import { elements, firstElement } from "../util/xml.js";

export interface CalendarInfo {
  href: string;
  displayName: string;
  description: string | null;
  color: string | null;
  ctag: string | null;
  /** RFC 6578 sync token, when the server offers one. */
  syncToken: string | null;
  /** Apple's calendar-order, the user's sort position. */
  order: number | null;
  /** The current user's privileges on the calendar, null when not reported. */
  privileges: string[] | null;
  /** Who the calendar is shared with and whose it is, as ownCloud and Nextcloud say it. */
  sharing?: DavSharing;
}

export interface ICalResource {
  href: string;
  etag: string | null;
  data: string;
}

const CAL_NS = `xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"`;

/** Collection properties Calendar/set writes; undefined = leave, description null = remove. */
export interface CalendarProps {
  displayName?: string;
  description?: string | null;
  /** #RRGGBB */
  color?: string;
  order?: number;
}

function calendarPropsXml(p: CalendarProps): string[] {
  const out: string[] = [];
  if (p.displayName !== undefined) out.push(`<D:displayname>${escapeXml(p.displayName)}</D:displayname>`);
  if (p.description) out.push(`<C:calendar-description>${escapeXml(p.description)}</C:calendar-description>`);
  if (p.color !== undefined) out.push(`<A:calendar-color>${escapeXml(p.color)}</A:calendar-color>`);
  if (p.order !== undefined) out.push(`<A:calendar-order>${Math.trunc(p.order)}</A:calendar-order>`);
  return out;
}

// Same caching scheme as the CardDAV client. A calendar load is one
// Calendar/get plus a query and several CalendarEvent/get batches, each of
// which needs the calendar list - cache it briefly. Event bodies are keyed by
// etag in the shared body cache; the etags come from the most recent query,
// so a body is never older than that query (bounded by ETAG_TTL_MS).
const calListCache = new Map<string, { cals: CalendarInfo[]; at: number }>();
const calVersionCache = new Map<string, string | null>();
const etagCache = new Map<string, { etag: string; at: number }>();
let calWrites = 0;
const CAL_LIST_TTL_MS = 15_000;
const ETAG_TTL_MS = 60_000;
const MULTIGET_CHUNK = 100;
const MULTIGET_CONCURRENCY = 4;

// Entries past their time are of no use: each new one lets the oldest of them go.
function rememberEtag(key: string, etag: string, now: number): void {
  // Re-inserted, so the map stays in the order of age.
  etagCache.delete(key);
  etagCache.set(key, { etag, at: now });
  for (const [k, e] of etagCache) {
    if (now - e.at < ETAG_TTL_MS) break;
    etagCache.delete(k);
  }
}

// The addresses a principal schedules as change rarely (an alias added).
const addressCache = new Map<string, { addrs: string[]; at: number }>();
const ADDRESS_TTL_MS = 10 * 60_000;

export function resetCalDavCaches(): void {
  addressCache.clear();
  calListCache.clear();
  calVersionCache.clear();
  etagCache.clear();
}

/** The address of a mailto: URI; one that isn't percent-encoded properly is taken as written. */
function decodeAddress(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export class CalDavClient extends CardDavClient {
  constructor(opts: Omit<CardDavOpts, "caldav">) {
    super({ ...opts, caldav: true });
  }

  /**
   * The user's scheduling addresses (RFC 6638 calendar-user-address-set) as
   * plain e-mail addresses, the preferred one first. mailbox.org lists every
   * alias of the mailbox here.
   */
  async calendarUserAddresses(): Promise<string[]> {
    const cached = freshEntry(addressCache.get(this.cacheKey), ADDRESS_TTL_MS);
    if (cached) return cached.addrs;
    const principal = await this.discoverPrincipal();
    const xml = await this.propfind(principal, 0, ["urn:ietf:params:xml:ns:caldav calendar-user-address-set"]);
    const set = [...elements(xml, "calendar-user-address-set")].find((e) => e.content.trim())?.content ?? "";
    const entries = [...elements(set, "href")]
      .map((e) => ({ preferred: /preferred\s*=\s*"1"/.test(e.attributes), value: e.content.trim() }))
      .filter((e) => /^mailto:/i.test(e.value));
    entries.sort((a, b) => Number(b.preferred) - Number(a.preferred));
    const addrs = [...new Set(entries.map((e) => decodeAddress(e.value.replace(/^mailto:/i, ""))))];
    rememberEntry(addressCache, this.cacheKey, { addrs, at: Date.now() }, ADDRESS_TTL_MS);
    return addrs;
  }

  /**
   * Whether the server sends invitations and answers by itself: RFC 6638 §2
   * has it say `calendar-auto-schedule` in the DAV header of an OPTIONS
   * answer. Asked anew each time, as sending depends on it. Throws when the
   * server doesn't answer or sends no such header.
   */
  async schedulesItself(calHref: string): Promise<boolean> {
    const res = await this.raw("OPTIONS", calHref, null);
    await res.body?.cancel().catch(() => {});
    const dav = res.headers.get("dav");
    if (!res.ok || !dav) throw new Error(`CalDAV OPTIONS ${res.status}: ${dav ? "refused" : "no DAV header"}`);
    return dav.split(",").some((t) => t.trim().toLowerCase() === "calendar-auto-schedule");
  }

  // -- calendar collections (RFC 4791 MKCALENDAR, PROPPATCH, DELETE) ----------

  /** Where a new calendar goes: a fresh UUID under the calendar home. */
  async newCalendarHref(): Promise<string> {
    return `${await this.addressBookHome()}${crypto.randomUUID()}/`;
  }

  async makeCalendar(href: string, props: CalendarProps): Promise<void> {
    this.wroteCal();
    try {
      const body =
        `<?xml version="1.0" encoding="utf-8"?>\n` +
        `<C:mkcalendar ${CAL_NS} xmlns:A="http://apple.com/ns/ical/"><D:set><D:prop>${calendarPropsXml(props).join("")}</D:prop></D:set></C:mkcalendar>`;
      const res = await this.raw("MKCALENDAR", href, body, { "Content-Type": "application/xml; charset=utf-8" });
      if (!res.ok) throw await httpError("MKCALENDAR", href, res);
    } finally {
      this.wroteCal();
    }
  }

  /** Around a change the list holds and no ctag tells: who a calendar is shared with. */
  forgetCalendars(): void {
    this.wroteCal();
  }

  async updateCalendarProps(href: string, props: CalendarProps): Promise<void> {
    const set = calendarPropsXml(props);
    const remove = props.description === null ? [`<C:calendar-description/>`] : [];
    if (set.length === 0 && remove.length === 0) return;
    this.wroteCal();
    try {
      const body =
        `<?xml version="1.0" encoding="utf-8"?>\n` +
        `<D:propertyupdate ${CAL_NS} xmlns:A="http://apple.com/ns/ical/">` +
        (set.length ? `<D:set><D:prop>${set.join("")}</D:prop></D:set>` : "") +
        (remove.length ? `<D:remove><D:prop>${remove.join("")}</D:prop></D:remove>` : "") +
        `</D:propertyupdate>`;
      // request() bounds the answer's size and time; like httpError, the error
      // carries nothing of the answer, since its message reaches the client.
      const text = await this.request("PROPPATCH", href, body);
      if (/HTTP\/1\.[01] (4\d\d|5\d\d)/.test(text)) throw new JmapError("invalidProperties", "CalDAV PROPPATCH: the server refused a property");
    } finally {
      this.wroteCal();
    }
  }

  async deleteCalendar(href: string): Promise<void> {
    this.wroteCal();
    try {
      await this.deleteResource(href);
    } finally {
      this.wroteCal();
    }
  }

  /** `fresh` skips the short-lived list cache: change detection must see the server's current tokens. */
  async listCalendars(fresh = false): Promise<CalendarInfo[]> {
    const cached = fresh ? undefined : freshEntry(calListCache.get(this.cacheKey), CAL_LIST_TTL_MS);
    if (cached) {
      for (const c of cached.cals) if (!c.syncToken && !c.ctag) this.evictCalEtags(c.href);
      return cached.cals;
    }
    const before = calWrites;
    const home = await this.addressBookHome(); // calendar-home-set in caldav mode
    const xml = await this.propfind(home, 1, [
      "DAV:resourcetype",
      "DAV:displayname",
      "urn:ietf:params:xml:ns:caldav calendar-description",
      "http://apple.com/ns/ical/ calendar-color",
      "http://calendarserver.org/ns/ getctag",
      "DAV:sync-token",
      "http://apple.com/ns/ical/ calendar-order",
      "urn:ietf:params:xml:ns:caldav supported-calendar-component-set",
      "DAV:current-user-privilege-set",
      ...SHARING_PROPS,
    ]);
    const principal = await this.discoverPrincipal();
    const out: CalendarInfo[] = [];
    for (const r of splitResponses(xml)) {
      const href = extractHref(r);
      if (!href || !hasResourceType(r, "calendar") || !holdsEvents(r)) continue;
      const color = textOf(r, "calendar-color");
      out.push({
        href,
        displayName: textOf(r, "displayname") || leafName(href),
        description: textOf(r, "calendar-description") || null,
        // Apple's #RRGGBBAA -> #RRGGBB
        color: color ? color.slice(0, 7) : null,
        // A property the server doesn't have comes back empty in a 404 propstat.
        ctag: textOf(r, "getctag") || textOf(r, "sync-token") || null,
        syncToken: textOf(r, "sync-token") || null,
        order: Number.isFinite(Number.parseInt(textOf(r, "calendar-order") ?? "", 10)) ? Number.parseInt(textOf(r, "calendar-order")!, 10) : null,
        privileges: currentUserPrivileges(r),
        sharing: davSharing(r, principal),
      });
    }
    // Neither getctag nor sync-token is required by RFC 4791. For a calendar
    // with neither, a digest of its members' etags stands in for the ctag,
    // so a change still moves the state. Left null if that fails too.
    await mapWithConcurrency(out.filter((c) => !c.ctag), 4, async (c) => {
      c.ctag = await this.memberDigest(c.href).catch(() => null);
    });
    // Evict cached event etags for any calendar whose version moved, vanished, or cannot be read.
    const prefix = `${this.cacheKey}|`;
    const seen = new Set<string>();
    for (const c of out) {
      const vKey = `${prefix}${c.href}`;
      seen.add(vKey);
      const ver = c.syncToken ? `s:${c.syncToken}` : c.ctag ? `c:${c.ctag}` : null;
      const prev = calVersionCache.get(vKey);
      if (ver === null || (prev !== undefined && prev !== ver)) this.evictCalEtags(c.href);
      if (calWrites === before) calVersionCache.set(vKey, ver);
    }
    for (const k of [...calVersionCache.keys()]) {
      if (k.startsWith(prefix) && !seen.has(k)) {
        this.evictCalEtags(k.slice(prefix.length));
        calVersionCache.delete(k);
      }
    }
    if (calWrites === before) rememberEntry(calListCache, this.cacheKey, { cals: out, at: Date.now() }, CAL_LIST_TTL_MS);
    return out;
  }

  private async memberDigest(calHref: string): Promise<string | null> {
    const xml = await this.propfind(calHref, 1, ["DAV:getetag"]);
    const members: { href: string; etag: string | null }[] = [];
    const self = withoutTrailingSlashes(normalizeHref(calHref));
    for (const r of splitResponses(xml)) {
      const href = extractHref(r);
      // The collection answers for itself too, possibly written differently.
      if (!href || withoutTrailingSlashes(normalizeHref(href)) === self || hasResourceType(r, "collection")) continue;
      members.push({ href, etag: textOf(r, "getetag") });
    }
    return etagDigest(members);
  }

  /**
   * Whether the calendar holds resources that aren't in `eventHrefs` (e.g.
   * VTODOs or VJOURNALs in a mixed collection). Also true when the server
   * reports a truncated listing (507), so deleting a calendar can't wipe items
   * the proxy couldn't see.
   */
  async hasOtherMembers(calHref: string, eventHrefs: string[]): Promise<boolean> {
    const xml = await this.propfind(calHref, 1, ["DAV:getetag"]);
    const self = withoutTrailingSlashes(normalizeHref(calHref));
    const events = new Set(eventHrefs.map((h) => withoutTrailingSlashes(normalizeHref(h))));
    for (const r of splitResponses(xml)) {
      if ([...elements(r, "status")].some((s) => /\s507(?:\s|$)/.test(s.content))) return true;
      const href = extractHref(r);
      if (!href) continue;
      const norm = withoutTrailingSlashes(normalizeHref(href));
      if (norm === self) continue;
      if (!events.has(norm)) return true;
    }
    return false;
  }

  /** Hrefs of the VEVENT resources in a calendar, optionally overlapping [after, before) (UTC ms). */
  async queryEvents(calHref: string, range?: { after?: number; before?: number }): Promise<string[]> {
    if (range?.after !== undefined && range?.before !== undefined && range.after >= range.before) return [];
    const before = calWrites;
    const tr = range && (range.after !== undefined || range.before !== undefined)
      ? `<C:time-range${range.after !== undefined ? ` start="${caldavTime(range.after)}"` : ""}${range.before !== undefined ? ` end="${caldavTime(range.before)}"` : ""}/>`
      : "";
    const body =
      `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<C:calendar-query ${CAL_NS}><D:prop><D:getetag/></D:prop>` +
      `<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">${tr}</C:comp-filter></C:comp-filter></C:filter>` +
      `</C:calendar-query>`;
    const xml = await this.request("REPORT", calHref, body, { Depth: "1" });
    const out: string[] = [];
    const now = Date.now();
    const self = withoutTrailingSlashes(normalizeHref(calHref));
    for (const r of splitResponses(xml)) {
      const href = extractHref(r);
      if (!href || withoutTrailingSlashes(normalizeHref(href)) === self || hasResourceType(r, "collection")) continue;
      const etag = textOf(r, "getetag");
      if (etag && calWrites === before) rememberEtag(`${this.cacheKey}|${href}`, etag, now);
      out.push(href);
    }
    return out;
  }

  async multiGetEvents(calHref: string, hrefs: string[]): Promise<ICalResource[]> {
    const out: ICalResource[] = [];
    const missing: string[] = [];
    for (const href of hrefs) {
      const etag = freshEntry(etagCache.get(`${this.cacheKey}|${href}`), ETAG_TTL_MS)?.etag;
      const data = etag ? cachedBody(`${this.cacheKey}|${href}|${etag}`) : undefined;
      if (etag && data !== undefined) out.push({ href, etag, data });
      else missing.push(href);
    }
    const chunks: string[][] = [];
    for (let i = 0; i < missing.length; i += MULTIGET_CHUNK) chunks.push(missing.slice(i, i + MULTIGET_CHUNK));
    const fetched = await mapWithConcurrency(chunks, MULTIGET_CONCURRENCY, (c) => this.fetchEvents(calHref, c));
    return out.concat(fetched.flat());
  }

  /**
   * What changed in a calendar since `token` (RFC 6578 sync-collection):
   * resources added or changed, resources removed, and the token to ask with
   * next. Null when the server can't say - the token expired or is unknown,
   * or the answer was truncated - so the caller starts over.
   */
  async syncChanges(calHref: string, token: string): Promise<{ token: string; changed: string[]; removed: string[] } | null> {
    const before = calWrites;
    const body =
      `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${escapeXml(token)}</D:sync-token>` +
      `<D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`;
    let xml: string;
    try {
      // RFC 6578 §3.2: the depth is in sync-level; the Depth header is 0.
      xml = await this.request("REPORT", calHref, body, { Depth: "0" });
    } catch {
      return null;
    }
    const changed: string[] = [];
    const removed: string[] = [];
    const now = Date.now();
    const self = withoutTrailingSlashes(normalizeHref(calHref));
    for (const r of splitResponses(xml)) {
      const href = extractHref(r);
      if (!href) continue;
      // A member's own status (no propstat) is how removal is reported; 507
      // on the collection itself means the server cut the list short.
      const status = /<(?:[A-Za-z][\w-]*:)?propstat\b/i.test(r) ? null : /\s(\d{3})(?:\s|$)/.exec(textOf(r, "status") ?? "")?.[1] ?? null;
      if (status === "507") return null;
      if (withoutTrailingSlashes(normalizeHref(href)) === self || hasResourceType(r, "collection")) continue;
      if (status === "404") {
        removed.push(href);
        etagCache.delete(`${this.cacheKey}|${href}`);
        continue;
      }
      const etag = textOf(r, "getetag");
      if (etag && calWrites === before) rememberEtag(`${this.cacheKey}|${href}`, etag, now);
      changed.push(href);
    }
    // The new token follows the responses at the top level.
    const next = [...elements(xml, "sync-token")].filter((e) => e.content.trim()).at(-1)?.content.trim();
    return next ? { token: next, changed, removed } : null;
  }

  /**
   * PUT an iCalendar resource. `ifMatch` makes the write conditional on the stored version. Without it a
   * create sends `If-None-Match: *`; `overwrite` is for an update whose
   * resource came without an etag, which can only be written unconditionally.
   * `noReply` asks a server that schedules by itself to send no answer for this write (RFC 6638 §8.1).
   */
  async putEvent(href: string, ics: string, ifMatch?: string | null, opts: { overwrite?: boolean; noReply?: boolean } = {}): Promise<{ etag: string | null }> {
    this.wroteCal(href);
    try {
      return await this.putResource(href, ics, {
        ifMatch, contentType: "text/calendar; charset=utf-8", overwrite: opts.overwrite,
        ...(opts.noReply ? { headers: { "Schedule-Reply": "F" } } : {}),
      });
    } finally {
      this.wroteCal(href);
    }
  }

  /** Throws notFound when the server has no such resource. */
  async deleteEvent(href: string, ifMatch?: string | null, opts: { noReply?: boolean } = {}): Promise<void> {
    this.wroteCal(href);
    try {
      await this.deleteResource(href, {
        mustExist: true, ifMatch,
        ...(opts.noReply ? { headers: { "Schedule-Reply": "F" } } : {}),
      });
    } finally {
      this.wroteCal(href);
    }
  }

  // A write changes the calendar's ctag (and so the JMAP state) and the
  // resource's etag, so neither cached value may be served afterwards.
  private wroteCal(href?: string): void {
    calWrites++;
    calListCache.delete(this.cacheKey);
    if (href) etagCache.delete(`${this.cacheKey}|${href}`);
  }

  private evictCalEtags(calHref: string): void {
    const prefix = `${this.cacheKey}|`;
    const calPrefix = `${withoutTrailingSlashes(normalizeHref(calHref))}/`;
    for (const k of [...etagCache.keys()]) {
      if (!k.startsWith(prefix)) continue;
      if (normalizeHref(k.slice(prefix.length)).startsWith(calPrefix)) etagCache.delete(k);
    }
  }

  /** Fetch bodies from the server, bypassing the cache (writes need the current etag). */
  async fetchEvents(calHref: string, hrefs: string[]): Promise<ICalResource[]> {
    if (hrefs.length === 0) return [];
    const body =
      `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<C:calendar-multiget ${CAL_NS}><D:prop><D:getetag/><C:calendar-data/></D:prop>` +
      hrefs.map((h) => `<D:href>${escapeXml(h)}</D:href>`).join("") +
      `</C:calendar-multiget>`;
    let xml: string;
    try {
      xml = await this.request("REPORT", calHref, body, { Depth: "1" });
    } catch (e) {
      if (!(e instanceof TooLarge)) throw e;
      if (hrefs.length < 2) {
        const [href] = hrefs as [string];
        log.warn({ href, maxBytes: cardDavLimits.maxResponseBytes }, "a calendar event is too large to be read; left out");
        const etag = freshEntry(etagCache.get(`${this.cacheKey}|${href}`), ETAG_TTL_MS)?.etag ?? null;
        if (etag) rememberVCard(`${this.cacheKey}|${href}|${etag}`, "");
        return [{ href, etag, data: "" }];
      }
      const half = hrefs.length >> 1;
      return [...(await this.fetchEvents(calHref, hrefs.slice(0, half))), ...(await this.fetchEvents(calHref, hrefs.slice(half)))];
    }
    // Servers may answer with a differently encoded href than we asked for
    // (`%40` for the `@` most invitation UIDs carry, or an absolute URL), and
    // callers look results up by the href they passed in, so hand that back.
    const asked = new Map(hrefs.map((h) => [normalizeHref(h), h]));
    const out: ICalResource[] = [];
    for (const r of splitResponses(xml)) {
      const raw = extractHref(r);
      const href = raw && (asked.get(normalizeHref(raw)) ?? raw);
      const data = textOf(r, "calendar-data");
      if (!href || !data) continue;
      const etag = textOf(r, "getetag");
      if (etag) rememberVCard(`${this.cacheKey}|${href}|${etag}`, data);
      out.push({ href, etag, data });
    }
    return out;
  }

  /** Fetch an event body and its ETag directly via GET; returns null if GET is unsupported. */
  async currentEvent(href: string): Promise<ICalResource | null> {
    const res = await this.raw("GET", href, null);
    if (res.status === 404) throw new JmapError("notFound", "no such event");
    if (res.status === 405 || res.status === 501) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) throw await httpError("GET", href, res);
    return { href, etag: res.headers.get("etag"), data: await readText(res) };
  }
}

/** An href as a decoded path: servers may answer with absolute URLs or encode differently. */
export function normalizeHref(href: string): string {
  const path = href.replace(/^https?:\/\/[^/]+/i, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function caldavTime(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * Whether a collection can hold events (RFC 4791 §5.2.3). A task list says it
 * takes VTODO only; a collection that doesn't say takes every component.
 */
function holdsEvents(chunk: string): boolean {
  let reported = false;
  for (const { content } of elements(chunk, "propstat")) {
    const status = textOf(content, "status");
    if (status && !/\s2\d\d(?:\s|$)/.test(status)) continue;
    const set = firstElement(content, "supported-calendar-component-set");
    if (!set) continue;
    for (const { attributes } of elements(set.content, "comp")) {
      const name = /(?:^|\s)name\s*=\s*["']([^"']*)["']/i.exec(attributes)?.[1]?.trim();
      // An incomplete list isn't enough to hide a calendar and all its events.
      if (!name || name.toUpperCase() === "VEVENT") return true;
      reported = true;
    }
  }
  return !reported;
}
