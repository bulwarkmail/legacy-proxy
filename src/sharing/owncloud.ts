// Sharing calendars and address books the way ownCloud and Nextcloud do
// (apps/dav, DAV/Sharing): the server names `oc-resource-sharing` in its DAV
// header, and the sharee search of its own share dialog finds who to share
// with.
//
// A sharee is named by principal URI ("principals/users/bob"), the form the
// server writes them in.

import type { Credentials } from "../auth/credentials.js";
import { CalDavClient } from "../caldav/client.js";
import { CardDavClient, davOptions, escapeXml, extractHref, splitResponses, textOf, type DavSharing } from "../carddav/client.js";
import { davFeaturesOf, davServerKey, forgetDavFeatures, type DavService } from "../carddav/features.js";
import { JmapError } from "../jmap/errors.js";
import { b64uDecode, b64uEncode } from "../util/base64url.js";
import type { DavConfig, ProviderConfig } from "../util/config.js";
import { log } from "../util/log.js";
import { elements, firstElement } from "../util/xml.js";

/** The name ownCloud and Nextcloud put in the DAV header of a server that shares. */
export const SHARING_FEATURE = "oc-resource-sharing";

export interface DavPrincipal {
  uri: string;
  type: "individual" | "group";
  name: string;
  email: string | null;
}

/** What the sharing calls need from a CalDAV or CardDAV client. */
export interface DavTransport {
  /** The server's name, in the log and for what is kept of it. */
  readonly serverKey: string;
  discoverPrincipal(): Promise<string>;
  onOrigin(method: string, path: string, body: string | null, headers?: Record<string, string>): Promise<{ status: number; text: string; link: string | null }>;
}

/** The server's answer to a request for principals was not one to go on with; `status` is its own. */
export class ShareRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// -- whether a server shares --------------------------------------------------

function clientFor(service: DavService, dav: DavConfig, creds: Credentials): CardDavClient {
  return service === "caldav" ? new CalDavClient(davOptions(dav, creds)) : new CardDavClient(davOptions(dav, creds));
}

/**
 * Whether the calendars or address books of a server can be shared, from the
 * setting and from what the server said for its home collection
 * (features.ts). Null when it is on `auto` and has said nothing yet.
 */
export function sharesKnown(service: DavService, dav: DavConfig | null | undefined): boolean | null {
  if (!dav || dav.sharing === "off") return false;
  if (dav.sharing === "owncloud") return true;
  return davFeaturesOf(davServerKey(service, dav))?.includes(SHARING_FEATURE) ?? null;
}

/**
 * The client the principals are asked through: the calendar server's when it
 * shares, else the contact server's; null when neither shares. A server that
 * has said nothing yet is asked, and throws when it can't be. Where both
 * share and are not the same server, the people are the calendar server's.
 */
export async function principalTransport(provider: ProviderConfig, creds: Credentials): Promise<DavTransport | null> {
  for (const service of ["caldav", "carddav"] as const) {
    const dav = provider[service];
    const does =
      sharesKnown(service, dav) ??
      (await clientFor(service, dav!, creds)
        .davFeatures()
        .then((names) => names.includes(SHARING_FEATURE))
        // Which server it was, for the log.
        .catch((e: Error) => Promise.reject(Object.assign(e, { server: davServerKey(service, dav!) }))));
    if (does) return clientFor(service, dav!, creds);
  }
  return null;
}

/** For a server whose settings changed or that is gone: what it said is not the next one's. */
export function forgetSharing(provider: ProviderConfig): void {
  for (const service of ["caldav", "carddav"] as const) {
    const dav = provider[service];
    if (dav) forgetDavFeatures(davServerKey(service, dav));
  }
}

// -- who a collection is shared with ------------------------------------------

export type ShareAccess = "read" | "read-write";

const OC_NS = "http://owncloud.org/ns";
const GROUPS = "principals/groups/";

export interface DavShare {
  /** The sharee as the server names them, "principal:principals/groups/Staff%20Team": the name a change of the share takes. */
  href: string;
  /** The same as a principal URI, "principals/groups/Staff Team". */
  principal: string;
  access: ShareAccess;
}

/**
 * Whether the server writes the name of a group as PHP's urlencode gives it,
 * which Nextcloud does and ownCloud doesn't: "a+b" is "a%2Bb" on the first
 * and "a+b" on the second, where "Staff+Team" of the first would be another
 * group. Nextcloud is known by the `nc-…` names in its DAV header.
 */
function encodesGroups(service: DavService, dav: DavConfig): boolean {
  return davFeaturesOf(davServerKey(service, dav))?.some((name) => name.startsWith("nc-")) ?? false;
}

/**
 * Who one of the user's own collections is shared with, on a server that
 * shares; null for a collection of someone else's, which ownCloud lists the
 * sharees of as well, and on any other server. Only users and groups of the
 * server are told: a share with a team or with someone on another server is
 * not shown, and so never changed from here, whatever `shareWith` is set to.
 */
export function sharesOf(service: DavService, dav: DavConfig | null | undefined, sharing: DavSharing | undefined): DavShare[] | null {
  if (!dav || !sharing?.owned || !sharesKnown(service, dav)) return null;
  const encoded = encodesGroups(service, dav);
  const out: DavShare[] = [];
  for (const user of elements(sharing.invite ?? "", "user")) {
    const href = extractHref(user.content) ?? "";
    const m = /^principal:principals\/(users|groups)\/(.+)$/.exec(href);
    if (!m) continue;
    let name = m[2]!;
    try {
      if (m[1] === "groups" && encoded) name = decodeURIComponent(name.replace(/\+/g, " "));
    } catch {
      continue;
    }
    const principal = `principals/${m[1]}/${name}`;
    if (principalUriOf(principalId(principal)) === null) continue;
    out.push({ href, principal, access: firstElement(user.content, "read-write") ? "read-write" : "read" });
  }
  return out;
}

/** Whether the user may change who a collection is shared with: it is theirs, and they may change its ACL. */
export function mayShare(service: DavService, dav: DavConfig | null | undefined, collection: { sharing?: DavSharing; privileges: string[] | null }): boolean {
  return sharesOf(service, dav, collection.sharing) !== null && (collection.privileges?.some((p) => p === "all" || p === "write-acl") ?? false);
}

/** One sharee to add or change (`access`) or to take away (null). */
export interface ShareChange {
  principal: string;
  access: ShareAccess | null;
}

/**
 * What a /set patch asks of who a collection is shared with, as `shareWith`
 * whole or as `shareWith/<Principal id>` (RFC 8620 §5.3), and the patch
 * without it. `current` is who it is shared with now; what is so already is
 * no change, so a client may send `shareWith` back as it got it. `accessOf`
 * gives the access the rights of the collection's kind amount to, or says
 * why the server has none for them.
 */
export function shareChangesIn(
  patch: Record<string, unknown>,
  current: DavShare[] | null,
  accessOf: (rights: Record<string, unknown>) => ShareAccess | string,
): { changes: ShareChange[]; rest: Record<string, unknown> } {
  const has = new Map((current ?? []).map((s) => [s.principal, s.access]));
  const wanted = new Map<string, ShareAccess | null>();
  const rest: Record<string, unknown> = {};
  const want = (key: string, id: string, rights: unknown) => {
    const principal = principalUriOf(id);
    if (rights === null) {
      if (principal) wanted.set(principal, null);
      return;
    }
    const access = !principal ? "no such user or group" : typeof rights !== "object" || Array.isArray(rights) ? "the rights must be an object" : accessOf(rights as Record<string, unknown>);
    if (access !== "read" && access !== "read-write") throw new JmapError("invalidProperties", access, { properties: [key] });
    wanted.set(principal!, access);
  };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "shareWith") {
      if (value !== null && (typeof value !== "object" || Array.isArray(value))) throw new JmapError("invalidProperties", "shareWith must be an object or null", { properties: [key] });
      for (const principal of has.keys()) wanted.set(principal, null);
      for (const [id, rights] of Object.entries(value ?? {})) want(key, id, rights);
    } else if (key.startsWith("shareWith/")) {
      want(key, key.slice("shareWith/".length), value);
    } else {
      rest[key] = value;
    }
  }
  const changes = [...wanted].filter(([principal, access]) => (has.get(principal) ?? null) !== access).map(([principal, access]) => ({ principal, access }));
  return { changes, rest };
}

/** Nextcloud takes no more set and remove elements in one request. */
const MAX_SHARE_ELEMENTS = 10;

/**
 * Has the server change who a collection is shared with, and reads it back:
 * both servers answer 200 for a sharee they don't know or don't share with
 * (the user themselves), and share with the others.
 */
export async function writeShares(
  service: DavService,
  dav: DavConfig | null | undefined,
  client: Pick<DavTransport, "onOrigin">,
  collection: { href: string; sharing?: DavSharing; privileges: string[] | null },
  changes: ShareChange[],
): Promise<void> {
  if (changes.length === 0) return;
  if (!dav || !mayShare(service, dav, collection)) throw new JmapError("forbidden", "this account can't share it: that takes its owner, on a server that shares the way ownCloud and Nextcloud do");
  const current = sharesOf(service, dav, collection.sharing) ?? [];
  const encoded = encodesGroups(service, dav);
  // A sharee is named as the server names them; a new one the way the server writes names.
  const hrefOf = (principal: string) =>
    current.find((s) => s.principal === principal)?.href ??
    `principal:${encoded && principal.startsWith(GROUPS) ? GROUPS + encodeURIComponent(principal.slice(GROUPS.length)) : principal}`;
  const elementsOf = changes.map((c) => {
    const href = `<D:href>${escapeXml(hrefOf(c.principal))}</D:href>`;
    return c.access === null ? `<O:remove>${href}</O:remove>` : `<O:set>${href}${c.access === "read-write" ? "<O:read-write/>" : ""}</O:set>`;
  });
  const xml = { "Content-Type": "application/xml; charset=utf-8" };
  const ask = (method: string, body: string, headers: Record<string, string>) =>
    client.onOrigin(method, collection.href, body, headers).catch((e: Error) => {
      log.warn({ err: e.message, href: collection.href }, "the server could not be asked to share");
      throw new JmapError("serverFail", "the calendar or contact server didn't answer; try again later");
    });
  const refused = (what: string, status: number) =>
    status === 401 || status === 403
      ? new JmapError("forbidden", `the server doesn't let this account ${what}`)
      : new JmapError("serverFail", `the server didn't ${what} (status ${status})`);
  for (let i = 0; i < elementsOf.length; i += MAX_SHARE_ELEMENTS) {
    const body = `<?xml version="1.0" encoding="utf-8"?>\n<O:share xmlns:D="DAV:" xmlns:O="${OC_NS}">${elementsOf.slice(i, i + MAX_SHARE_ELEMENTS).join("")}</O:share>`;
    const res = await ask("POST", body, xml);
    if (res.status < 200 || res.status >= 300) throw refused("change who it is shared with", res.status);
  }
  const read = await ask("PROPFIND", `<?xml version="1.0" encoding="utf-8"?>\n<D:propfind xmlns:D="DAV:" xmlns:O="${OC_NS}"><D:prop><O:invite/></D:prop></D:propfind>`, { ...xml, Depth: "0" });
  if (read.status < 200 || read.status >= 300) throw refused("say who it is shared with now", read.status);
  const invite = [...elements(read.text, "invite")].find((e) => e.content.trim())?.content ?? null;
  const now = new Map((sharesOf(service, dav, { invite, owned: true }) ?? []).map((s) => [s.principal, s.access]));
  const left = changes.filter((c) => (now.get(c.principal) ?? null) !== c.access);
  if (left.length > 0) {
    const names = left.map((c) => c.principal.slice(c.principal.lastIndexOf("/") + 1)).join(", ");
    throw new JmapError("invalidProperties", `the server didn't take the change for ${names}: it knows no such user or group, or doesn't share with them`, {
      properties: left.map((c) => `shareWith/${principalId(c.principal)}`),
    });
  }
}

/** JMAP's `shareWith`: the rights of each sharee by Principal id, null when there is none. */
export function shareWith<R>(shares: DavShare[] | null, rights: (access: ShareAccess) => R): Record<string, R> | null {
  return shares?.length ? Object.fromEntries(shares.map((s) => [principalId(s.principal), rights(s.access)])) : null;
}

// -- ids ----------------------------------------------------------------------

export function principalId(uri: string): string {
  return b64uEncode(Buffer.from(uri, "utf8"));
}

/** The principal URI a JMAP Principal id stands for, or null if it is not one. */
export function principalUriOf(id: string): string | null {
  // RFC 8620 §1.2: an id has 255 octets at most.
  if (id.length > 255 || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const uri = b64uDecode(id).toString("utf8");
  // One id for a principal: base64url has more than one spelling for the same bytes.
  return isPrincipalUri(uri) && principalId(uri) === id ? uri : null;
}

/** "principals/users/<name>" or "principals/groups/<name>", the name not a step in a path. */
function isPrincipalUri(uri: string): boolean {
  const name = /^principals\/(?:users|groups)\/([^/]+)$/.exec(uri)?.[1];
  return name !== undefined && name !== "." && name !== "..";
}

/** "principals/users/bob" from the URL of a principal ("/remote.php/dav/principals/users/bob/"). */
export function principalUriFromHref(href: string): string | null {
  const m = /(?:^|\/)(principals\/(?:users|groups)\/[^/]+)\/?$/.exec(href);
  if (!m) return null;
  try {
    const uri = decodeURIComponent(m[1]!);
    return isPrincipalUri(uri) ? uri : null;
  } catch {
    return null;
  }
}

// -- principals ---------------------------------------------------------------

/** Asked for in one page; Nextcloud gives 25 unless its `sharing.maxAutocompleteResults` says otherwise. */
const SHAREE_PAGE = 200;
/** The pages read for one search. */
const MAX_SHAREE_PAGES = 100;

/**
 * Users and groups this user may share with, matching a search that may be
 * empty. DAV cannot list them: principal-property-search refuses an empty
 * match and the principal collections refuse listing. The sharee search of
 * the server's own share dialog can, and it applies the administrator's
 * settings for who may be found: ownCloud finds nobody for fewer than two
 * letters unless its `user.search_min_length` says otherwise, and Nextcloud
 * lists nobody where users may not be listed in the share dialog. Nextcloud
 * says when there is another page, and those are read too, `maxPages` of
 * them; who has exactly the name searched for is on the first. The user
 * themselves, whom ownCloud finds too, is left out.
 */
export async function searchPrincipals(dav: DavTransport, search: string, maxPages = MAX_SHAREE_PAGES): Promise<DavPrincipal[]> {
  const own = await dav.discoverPrincipal();
  const idx = own.indexOf("remote.php/");
  const root = idx >= 0 ? own.slice(0, idx) : "/";
  const self = principalUriFromHref(own);
  const found = new Map<string, DavPrincipal>();
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ search, itemType: "calendar", page: String(page), perPage: String(SHAREE_PAGE), format: "json" });
    query.append("shareType[]", "0");
    query.append("shareType[]", "1");
    const res = await dav.onOrigin("GET", `${root}ocs/v2.php/apps/files_sharing/api/v1/sharees?${query}`, null, {
      "OCS-APIRequest": "true",
      Accept: "application/json",
    });
    if (res.status < 200 || res.status >= 300) throw new ShareRequestError(res.status, `sharee search failed with status ${res.status}`);
    let body: unknown;
    try {
      body = JSON.parse(res.text);
    } catch {
      throw new ShareRequestError(res.status, "sharee search: the answer is not JSON");
    }
    const before = found.size;
    for (const p of parseSharees(body)) if (!found.get(p.uri)?.email) found.set(p.uri, p);
    // A page that names nobody new is the last, whatever the server says: also one of people
    // named before only, should a server ever give such a page before others.
    if (found.size === before || !/rel\s*=\s*"?next"?/i.test(res.link ?? "")) break;
    if (page >= maxPages) {
      if (page >= MAX_SHAREE_PAGES) log.warn({ server: dav.serverKey, kept: found.size }, "the server has more users and groups to share with than the proxy reads");
      break;
    }
  }
  if (self) found.delete(self);
  if (search === "" && found.size === 0) {
    log.info({ server: dav.serverKey }, "the server lists nobody to share with; ownCloud needs user.search_min_length at 0 for that, Nextcloud its setting that lets users be listed in the share dialog");
  }
  return [...found.values()];
}

interface Sharee {
  label?: unknown;
  value?: { shareWith?: unknown };
  shareWithDisplayNameUnique?: unknown;
}

/** What may be given as an email address: something on both sides of one @, without spaces. */
const ADDRESS = /^[^\s@]+@[^\s@]+$/;

export function parseSharees(body: unknown): DavPrincipal[] {
  const data = (body as { ocs?: { data?: Record<string, unknown> } } | null)?.ocs?.data ?? {};
  const exact = (data.exact ?? {}) as Record<string, unknown>;
  const list = (v: unknown): Sharee[] => (Array.isArray(v) ? (v as Sharee[]) : []);
  const out = new Map<string, DavPrincipal>();
  for (const [kind, type] of [["users", "individual"], ["groups", "group"]] as const) {
    for (const s of [...list(exact[kind]), ...list(data[kind])]) {
      const id = s?.value?.shareWith;
      const uri = `principals/${kind}/${String(id)}`;
      // One whose id would not be one (principalUriOf) has none.
      if (typeof id !== "string" || principalUriOf(principalId(uri)) === null || out.get(uri)?.email) continue;
      // Nextcloud's, for a user with an email address: that address, else the login. ownCloud has none.
      const unique = typeof s.shareWithDisplayNameUnique === "string" ? s.shareWithDisplayNameUnique : "";
      out.set(uri, {
        uri,
        type,
        name: typeof s.label === "string" && s.label !== "" ? s.label : id,
        email: type === "individual" && ADDRESS.test(unique) ? unique : null,
      });
    }
  }
  return [...out.values()];
}

const PRINCIPAL_PROPFIND =
  `<?xml version="1.0" encoding="utf-8"?>\n` +
  `<D:propfind xmlns:D="DAV:" xmlns:S="http://sabredav.org/ns" xmlns:C="urn:ietf:params:xml:ns:caldav">` +
  `<D:prop><D:displayname/><S:email-address/><C:calendar-user-address-set/></D:prop></D:propfind>`;

/** The user's own principal, the one a server shows them; null when it shows none. */
export async function ownPrincipal(dav: DavTransport): Promise<DavPrincipal | null> {
  const url = await dav.discoverPrincipal();
  const uri = principalUriFromHref(url);
  if (!uri) return null;
  const res = await dav.onOrigin("PROPFIND", url, PRINCIPAL_PROPFIND, { "Content-Type": "application/xml; charset=utf-8", Depth: "0" });
  if (res.status === 404) return null;
  if (res.status < 200 || res.status >= 300) throw new ShareRequestError(res.status, `PROPFIND of the principal failed with status ${res.status}`);
  return parsePrincipals(res.text).find((p) => p.uri === uri) ?? null;
}

export function parsePrincipals(xml: string): DavPrincipal[] {
  const out: DavPrincipal[] = [];
  for (const chunk of splitResponses(xml)) {
    const href = extractHref(chunk);
    const uri = href ? principalUriFromHref(href) : null;
    if (!uri) continue;
    out.push({
      uri,
      type: uri.startsWith("principals/groups/") ? "group" : "individual",
      name: textOf(chunk, "displayname") || uri.slice(uri.lastIndexOf("/") + 1),
      email: principalEmail(chunk),
    });
  }
  return out;
}

function principalEmail(chunk: string): string | null {
  const set = firstElement(chunk, "calendar-user-address-set")?.content ?? "";
  const given = [textOf(chunk, "email-address") ?? "", ...[...elements(set, "href")].map((e) => e.content.trim().replace(/^mailto:/i, ""))];
  return given.find((v) => ADDRESS.test(v)) ?? null;
}
