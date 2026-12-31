// JMAP for Contacts (RFC 9610) handlers backed by CardDAV (RFC 6352).
// We translate JSContact (RFC 9553) - which is JMAP's native shape - from
// vCards on the server. Reads are live: we hit the CardDAV server on each
// /get and rely on its own caches. Writes go straight through as PUT /
// DELETE on .vcf resources and MKCOL / PROPPATCH / DELETE on collections;
// updates re-serialise the card while carrying over any vCard properties we
// don't model.
//
// IDs are derived from the resource path:
//   - addressBookId  = base64url(href)
//   - contactCardId  = base64url(bookHref + "\n" + resourceHref)
// This keeps them stable across requests as long as the server doesn't
// rename collections.

import crypto from "node:crypto";
import { mapWithConcurrency } from "../../util/concurrency.js";
import { Buffer } from "node:buffer";
import { CardDavClient, davOptions, CardDavConflict, canWriteContent, withoutTrailingSlashes, type AddressBookInfo, type VCardResource } from "../../carddav/client.js";
import { normalizeHref } from "../../caldav/client.js";
import { parseVCards, settleAddresses, settleDates, serializeVCard, unstoredProps, type JsContact } from "../../carddav/vcard.js";
import type { Credentials } from "../../auth/credentials.js";
import type { ProviderConfig } from "../../util/config.js";
import type { AccountRow, Store } from "../../state/store.js";
import { accountNotFound, invalidArguments, JmapError, unsupportedFilter } from "../errors.js";
import { resolveQueryStart } from "./_shared.js";
import { applyPatch, errorFor, setError, type SetError } from "./dav.js";

export { applyPatch };
import { log } from "../../util/log.js";

export interface ContactCtx {
  account: AccountRow;
  provider: ProviderConfig;
  creds: Credentials;
  /** Holds the default address book the account chose. */
  store?: Store;
}

interface AddressBookJson {
  id: string;
  name: string;
  description: string | null;
  sortOrder: number;
  isDefault: boolean;
  isSubscribed: boolean;
  myRights: {
    mayRead: boolean;
    mayWrite: boolean;
    mayShare: boolean;
    mayDelete: boolean;
  };
}

interface ContactCardJson extends Omit<JsContact, "uid"> {
  id: string;
  uid: string;
  addressBookIds: Record<string, boolean>;
}

interface Job {
  book: AddressBookInfo;
  hrefs: string[];
  idByHref: Map<string, string>;
}

// How many addressbook-multiget REPORTs to keep in flight. Enough to hide the
// round-trip latency of a large book, low enough that we are not hammering a
// shared DAV server on behalf of one user.
const MULTIGET_CONCURRENCY = 4;

function ensureCardDav(provider: ProviderConfig): NonNullable<ProviderConfig["carddav"]> {
  if (!provider.carddav) {
    throw new JmapError("forbidden", "Contacts are not configured for this provider");
  }
  return provider.carddav;
}

function makeClient(ctx: ContactCtx): CardDavClient {
  return new CardDavClient(davOptions(ensureCardDav(ctx.provider), ctx.creds));
}

function encodeId(s: string): string {
  return Buffer.from(s, "utf8").toString("base64url");
}

function decodeId(id: string): string {
  return Buffer.from(id, "base64url").toString("utf8");
}

function bookId(href: string): string {
  return encodeId(href);
}

function cardId(bookHref: string, resourceHref: string): string {
  return encodeId(bookHref + "\n" + resourceHref);
}

function splitCardId(id: string): { bookHref: string; resourceHref: string } | null {
  try {
    const decoded = decodeId(id);
    const idx = decoded.indexOf("\n");
    if (idx < 0) return null;
    return { bookHref: decoded.slice(0, idx), resourceHref: decoded.slice(idx + 1) };
  } catch {
    return null;
  }
}

/**
 * The book in which the webmail keeps the senders whose images it loads. It
 * goes by this name in every language, and its contact list leaves the book out.
 */
function isTrustedSendersBook(b: AddressBookInfo): boolean {
  return b.displayName === "Trusted Senders";
}

/** Whether a new contact can go into the book and be seen there. */
function takesContacts(b: AddressBookInfo): boolean {
  return canWriteContent(b.privileges) && !isTrustedSendersBook(b);
}

const DEFAULT_BOOK = "addressbook:default";

/**
 * The default book, so that a card created without addressBookIds has
 * somewhere to go: of those that can be written to the one the account chose,
 * else the one the server names, else the first that a contact shows up in.
 */
function defaultBook(ctx: ContactCtx, books: AddressBookInfo[]): AddressBookInfo | undefined {
  const writable = books.filter((b) => canWriteContent(b.privileges));
  const chosen = ctx.store?.getPref<string>(ctx.account.id, DEFAULT_BOOK);
  return writable.find((b) => bookId(b.href) === chosen) ?? writable.find((b) => b.isDefault) ?? writable.find(takesContacts) ?? writable[0] ?? books[0];
}

function projectAddressBook(b: AddressBookInfo, isDefault: boolean): AddressBookJson {
  return {
    id: bookId(b.href),
    name: b.displayName,
    description: b.description,
    sortOrder: 0,
    isDefault,
    isSubscribed: true,
    myRights: { mayRead: true, mayWrite: canWriteContent(b.privileges), mayShare: false, mayDelete: canWriteContent(b.privileges) },
  };
}

function bookState(b: AddressBookInfo): string {
  // Prefer the server's own ctag/sync-token; otherwise fall back to a hash
  // of the href so the state at least changes when the book identity changes.
  const seed = b.ctag ?? b.href;
  return crypto.createHash("sha1").update(seed).digest("base64url").slice(0, 12);
}

/** Goes up when cards are handed out in another form, so that clients that keep them ask again. 2: dates and types (#157). */
const CARD_FORM = 2;

function combinedState(books: AddressBookInfo[]): string {
  if (books.some((b) => b.ctag === null)) return `U${crypto.randomUUID()}`;
  const h = crypto.createHash("sha1").update(`${CARD_FORM}\0`);
  for (const b of books) h.update(b.href + "\0" + b.ctag + "\0");
  return h.digest("base64url").slice(0, 16);
}

/** AddressBook state: that of the cards and the default book, which no ctag moves with. */
function addressBookState(ctx: ContactCtx, books: AddressBookInfo[]): string {
  return crypto.createHash("sha1").update(`${combinedState(books)}\0${defaultBook(ctx, books)?.href ?? ""}`).digest("base64url").slice(0, 16);
}

// -- AddressBook/get --------------------------------------------------------

export async function addressBookGet(
  args: { accountId: string; ids: string[] | null },
  ctx: ContactCtx,
): Promise<{ accountId: string; state: string; list: AddressBookJson[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();

  const client = makeClient(ctx);
  const books = await withContactsBook(client, ctx, await client.listAddressBooks());
  const preferred = defaultBook(ctx, books);
  const projected = books.map((b) => projectAddressBook(b, b === preferred));
  const list = args.ids ? projected.filter((b) => args.ids!.includes(b.id)) : projected;
  const notFound = args.ids ? args.ids.filter((id) => !projected.some((b) => b.id === id)) : [];
  return { accountId: args.accountId, state: addressBookState(ctx, books), list, notFound };
}

// -- ContactCard/query ------------------------------------------------------

/** A FilterCondition, or a FilterOperator with `operator` and `conditions`. */
type CardFilter = Record<string, unknown>;

const entries = <T>(map: Record<string, T> | undefined): T[] => Object.values(map ?? {}).filter((v) => v != null);
const namePart = (c: JsContact, ...kinds: string[]) => (c.name?.components ?? []).filter((x) => kinds.includes(x.kind)).map((x) => x.value);

// RFC 9610 §3.3.1: conditions that look for text, and where in the card.
const CARD_TEXT: Record<string, (c: JsContact) => Array<string | undefined>> = {
  name: (c) => [c.name?.full, ...(c.name?.components ?? []).map((x) => x.value)],
  "name/given": (c) => namePart(c, "given"),
  "name/surname": (c) => namePart(c, "surname"),
  "name/surname2": (c) => namePart(c, "surname2"),
  nickname: (c) => entries(c.nicknames).map((n) => n.name),
  organization: (c) => entries(c.organizations).flatMap((o) => [o.name, ...(o.units ?? []).map((u) => u.name)]),
  email: (c) => entries(c.emails).map((e) => e.address),
  // Also without the spaces and dashes, as a number is often typed.
  phone: (c) => entries(c.phones).flatMap((p) => [p.number, p.number.replace(/[^\d+]/g, "")]),
  onlineService: (c) => entries(c.onlineServices).flatMap((s) => [s.service, s.uri, s.user]),
  address: (c) => entries(c.addresses).flatMap((a) => [a.full, ...(a.components ?? []).map((x) => x.value)]),
  note: (c) => entries(c.notes).map((n) => n.note),
};
const CARD_FIELDS: Record<string, (c: JsContact) => Array<string | undefined>> = {
  ...CARD_TEXT,
  text: (c) => [
    ...Object.values(CARD_TEXT).flatMap((read) => read(c)),
    ...entries(c.titles).map((t) => t.name),
    ...Object.keys(c.keywords ?? {}),
  ],
};
const BOOK_CONDITIONS = ["inAddressBook", "addressBookId"];
const CARD_CONDITIONS = ["uid", "kind", "hasMember", ...Object.keys(CARD_FIELDS)];

/**
 * Whether the filter looks into the cards. Refuses what it can't be answered
 * for: a client that gets every card for a condition nobody evaluated takes
 * the first one for its match.
 */
function readsCards(f: CardFilter): boolean {
  if (f.operator !== undefined) {
    if (!["AND", "OR", "NOT"].includes(String(f.operator)) || !Array.isArray(f.conditions)) throw unsupportedFilter("unsupported ContactCard filter operator");
    return f.conditions.map((c) => readsCards((c ?? {}) as CardFilter)).some(Boolean);
  }
  const set = Object.keys(f).filter((k) => f[k] != null);
  const unknown = set.filter((k) => !BOOK_CONDITIONS.includes(k) && !CARD_CONDITIONS.includes(k));
  if (unknown.length) throw unsupportedFilter(`unsupported ContactCard filter: ${unknown.join(", ")}`);
  if (set.some((k) => typeof f[k] !== "string")) throw invalidArguments("a ContactCard filter condition must be a string");
  return set.some((k) => CARD_CONDITIONS.includes(k));
}

/** Whether a card in the book matches. Without a card: whether one could, by its book alone. */
function matchesCard(f: CardFilter, book: string, card: JsContact | null): boolean {
  if (f.operator !== undefined) {
    const conditions = (f.conditions as CardFilter[]).map((c) => c ?? {});
    if (f.operator === "AND") return conditions.every((c) => matchesCard(c, book, card));
    if (f.operator === "OR") return conditions.some((c) => matchesCard(c, book, card));
    if (!card && conditions.some(readsCards)) return true;
    return !conditions.some((c) => matchesCard(c, book, card));
  }
  return Object.entries(f).every(([key, value]) => {
    if (value == null) return true;
    if (BOOK_CONDITIONS.includes(key)) return value === book;
    if (!card) return true;
    if (key === "uid") return card.uid === value;
    if (key === "kind") return card.kind === value;
    if (key === "hasMember") return card.members?.[value as string] === true;
    const needle = (value as string).trim().toLowerCase();
    return !needle || CARD_FIELDS[key]!(card).some((s) => s?.toLowerCase().includes(needle));
  });
}

export async function contactCardQuery(
  args: {
    accountId: string;
    filter?: CardFilter | null;
    position?: number;
    anchor?: string;
    anchorOffset?: number;
    limit?: number;
  },
  ctx: ContactCtx,
): Promise<{
  accountId: string;
  queryState: string;
  canCalculateChanges: boolean;
  position: number;
  total: number;
  ids: string[];
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();

  const filter = args.filter ?? {};
  const cardsNeeded = readsCards(filter);
  const client = makeClient(ctx);
  const books = await client.listAddressBooks();
  const target = books.filter((b) => matchesCard(filter, bookId(b.href), null));

  const jobs: Array<{ book: AddressBookInfo; hrefs: string[] }> = [];
  for (const b of target) jobs.push({ book: b, hrefs: (await client.listResources(b.href)).map((r) => r.href) });
  if (cardsNeeded) {
    // The ids stay in the order of the listing, so that pages fit together.
    const matching = new Map(jobs.map((job) => [job, new Set<string>()]));
    for (const { job, resources } of await fetchCards(client, jobs)) {
      for (const r of resources) {
        const [card] = parseVCards(r.data);
        if (card && matchesCard(filter, bookId(job.book.href), card)) matching.get(job)!.add(normalizeHref(r.href));
      }
    }
    for (const [job, hrefs] of matching) job.hrefs = job.hrefs.filter((h) => hrefs.has(normalizeHref(h)));
  }
  const ids = jobs.flatMap((job) => job.hrefs.map((h) => cardId(job.book.href, h)));

  const position = resolveQueryStart(ids, args);
  const limit = args.limit && args.limit > 0 ? args.limit : ids.length;
  const slice = ids.slice(position, position + limit);
  return {
    accountId: args.accountId,
    queryState: combinedState(books),
    canCalculateChanges: false,
    position,
    total: ids.length,
    ids: slice,
  };
}

// -- ContactCard/get --------------------------------------------------------

/**
 * The vCards of each job, multiget in chunks to keep request bodies bounded.
 * The chunks are independent, so several are issued at once instead of walking
 * them serially -- a 400-card address book is 8 sequential round trips
 * otherwise. They come back in the original order, so that a response stays
 * deterministic.
 */
async function fetchCards<J extends { book: AddressBookInfo; hrefs: string[] }>(
  client: CardDavClient,
  jobs: Iterable<J>,
): Promise<Array<{ job: J; resources: VCardResource[] }>> {
  const CHUNK = 50;
  const tasks: Array<{ job: J; chunk: string[] }> = [];
  for (const job of jobs) {
    for (let i = 0; i < job.hrefs.length; i += CHUNK) {
      tasks.push({ job, chunk: job.hrefs.slice(i, i + CHUNK) });
    }
  }
  return mapWithConcurrency(tasks, MULTIGET_CONCURRENCY, async (t) => ({
    job: t.job,
    resources: await client.multiGet(t.job.book.href, t.chunk),
  }));
}

export async function contactCardGet(
  args: { accountId: string; ids: string[] | null },
  ctx: ContactCtx,
): Promise<{ accountId: string; state: string; list: ContactCardJson[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();

  const client = makeClient(ctx);
  const books = await client.listAddressBooks();

  // null/undefined ids → all cards across all books.
  const requestedAll = !args.ids;
  const requested = args.ids ?? [];

  // Group requested ids by their owning book; or, when fetching all, walk
  // each book's resource list.
  const jobs = new Map<string, Job>();

  if (requestedAll) {
    for (const b of books) {
      const resources = await client.listResources(b.href);
      const idByHref = new Map<string, string>();
      const hrefs: string[] = [];
      for (const r of resources) {
        idByHref.set(r.href, cardId(b.href, r.href));
        hrefs.push(r.href);
      }
      jobs.set(b.href, { book: b, hrefs, idByHref });
    }
  } else {
    for (const id of requested) {
      const parts = splitCardId(id);
      if (!parts) continue;
      const book = books.find((b) => b.href === parts.bookHref);
      // An id names one card of its own book; anything else is notFound.
      if (!book || !client.isInBook(book.href, parts.resourceHref)) continue;
      let job = jobs.get(book.href);
      if (!job) {
        job = { book, hrefs: [], idByHref: new Map() };
        jobs.set(book.href, job);
      }
      job.hrefs.push(parts.resourceHref);
      job.idByHref.set(parts.resourceHref, id);
    }
  }

  const list: ContactCardJson[] = [];
  const seenIds = new Set<string>();
  // They are there: a client that keeps contacts deletes what is notFound.
  const tooLarge = new Set<string>();
  for (const { job, resources } of await fetchCards(client, jobs.values())) {
    // Cards with photos take a while to convert: other requests get their turn in between.
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const r of resources) {
      const cards = parseVCards(r.data);
      const id = job.idByHref.get(r.href) ?? cardId(job.book.href, r.href);
      if (!r.data) tooLarge.add(id);
      for (const card of cards) {
        // One vCard resource = one ContactCard. If a server packs more than
        // one VCARD per resource, only the first is exposed under the id.
        const projected: ContactCardJson = {
          ...card,
          id,
          uid: card.uid,
          addressBookIds: { [bookId(job.book.href)]: true },
        };
        if (!seenIds.has(id)) {
          list.push(projected);
          seenIds.add(id);
        }
        break;
      }
    }
  }

  const notFound = requestedAll
    ? []
    : requested.filter((id) => !seenIds.has(id) && !tooLarge.has(id));
  return { accountId: args.accountId, state: combinedState(books), list, notFound };
}

// -- AddressBook/set, ContactCard/set --------------------------------------

interface SetArgs {
  accountId: string;
  ifInState?: string | null;
  create?: Record<string, Record<string, unknown>> | null;
  update?: Record<string, Record<string, unknown>> | null;
  destroy?: string[] | null;
}

interface SetResponse<Created> {
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, Created> | null;
  updated: Record<string, Record<string, unknown> | null> | null;
  destroyed: string[] | null;
  notCreated: Record<string, SetError> | null;
  notUpdated: Record<string, SetError> | null;
  notDestroyed: Record<string, SetError> | null;
}

/**
 * Cards in a book the server reports read-only are refused before any
 * request: the server's own refusal reaches the client as serverFail.
 */
function readOnlyBook(book: AddressBookInfo): SetError | null {
  if (canWriteContent(book.privileges)) return null;
  return setError("forbidden", `the address book "${book.displayName}" is read-only`);
}

/** Refuses what a vCard has no place for, so that nothing is reported saved and then missing. */
function unstored(card: Record<string, unknown>): SetError | null {
  const props = unstoredProps(card);
  return props.length ? setError("invalidProperties", `the address book can't store: ${props.join(", ")}`, props) : null;
}

/** Properties whose entry keys are numbered from the vCard's lines and shift when an earlier entry is removed. */
const REKEYED_PROPS = new Set([
  "nicknames", "emails", "phones", "organizations", "titles", "addresses", "notes", "links", "anniversaries",
  "media", "cryptoKeys", "calendars", "schedulingAddresses", "directories", "onlineServices", "preferredLanguages", "personalInfo", "speakToAs",
]);

/** Properties whose keys changed on re-read after serialising, to return in ContactCard/set `updated`. */
function rekeyedProps(
  cleaned: Record<string, unknown>,
  draft: Record<string, unknown>,
  saved: JsContact | undefined,
): Record<string, unknown> | null {
  const touched = [...new Set(Object.keys(cleaned).map((k) => k.split("/")[0]!).filter((k) => REKEYED_PROPS.has(k)))];
  if (!touched.length || !saved) return null;
  const savedRec = saved as unknown as Record<string, unknown>;
  const keysOf = (v: unknown, prop: string): string[] => {
    const map = prop === "speakToAs" ? (v as { pronouns?: unknown } | null)?.pronouns : v;
    if (!map || typeof map !== "object") return [];
    return Object.entries(map as Record<string, unknown>).filter(([, x]) => x != null).map(([k]) => k);
  };
  const diff: Record<string, unknown> = {};
  for (const prop of touched) {
    const a = keysOf(draft[prop], prop);
    const b = keysOf(savedRec[prop], prop);
    if (a.length !== b.length || a.some((k, i) => k !== b[i])) diff[prop] = savedRec[prop] ?? null;
  }
  return Object.keys(diff).length ? diff : null;
}

/** Fields the server owns or that this backend cannot change post-creation. */
const CARD_IMMUTABLE = new Set(["id", "addressBookIds", "uid"]);

function stripAtType(o: unknown): void {
  // JSContact objects may carry "@type" markers (RFC 9553 §1.3.3); they carry
  // no information for us and would otherwise leak into the patch machinery.
  if (!o || typeof o !== "object") return;
  if (Array.isArray(o)) {
    for (const x of o) stripAtType(x);
    return;
  }
  const r = o as Record<string, unknown>;
  delete r["@type"];
  for (const v of Object.values(r)) stripAtType(v);
}

/** Hex MD5 digest when an ETag is a 32-hex hash (as SabreDAV / Nextcloud / Baikal emit). */
function etagMd5Hex(etag: string | null): string | null {
  if (!etag) return null;
  const bare = etag.trim().replace(/^W\//i, "").replace(/^"|"$/g, "");
  return /^[0-9a-f]{32}$/i.test(bare) ? bare.toLowerCase() : null;
}

function matchesEtagMd5(data: string, etag: string | null): boolean {
  const hex = etagMd5Hex(etag);
  if (!hex) return false;
  const md5 = (s: string) => crypto.createHash("md5").update(s, "utf8").digest("hex");
  return md5(data) === hex || md5(`${data}\r\n`) === hex || md5(`${data}\n`) === hex;
}

/** Pick the (single) address book a card should live in. */
function resolveBook(
  ctx: ContactCtx,
  books: AddressBookInfo[],
  addressBookIds: unknown,
): { book: AddressBookInfo } | { error: SetError } {
  if (books.length === 0) {
    return { error: setError("invalidProperties", "no address book exists on the CardDAV server", ["addressBookIds"]) };
  }
  if (addressBookIds == null) return { book: defaultBook(ctx, books)! };
  if (typeof addressBookIds !== "object") {
    return { error: setError("invalidProperties", "addressBookIds must be an object", ["addressBookIds"]) };
  }
  const ids = Object.entries(addressBookIds as Record<string, unknown>)
    .filter(([, on]) => on === true)
    .map(([id]) => id);
  if (ids.length === 0) return { book: defaultBook(ctx, books)! };
  if (ids.length > 1) {
    return { error: setError("invalidProperties", "a CardDAV card can only live in one address book", ["addressBookIds"]) };
  }
  const book = books.find((b) => bookId(b.href) === ids[0]);
  if (!book) return { error: setError("invalidProperties", "unknown addressBookId", ["addressBookIds"]) };
  return { book };
}

export async function contactCardSet(
  args: SetArgs,
  ctx: ContactCtx,
): Promise<SetResponse<{ id: string; uid?: string }>> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const client = makeClient(ctx);
  let books = await client.listAddressBooks(true);
  const oldState = combinedState(books);
  if (args.ifInState != null && args.ifInState !== oldState) throw new JmapError("stateMismatch");

  const out: SetResponse<{ id: string; uid?: string }> = {
    accountId: args.accountId,
    oldState,
    newState: oldState,
    created: null,
    updated: null,
    destroyed: null,
    notCreated: null,
    notUpdated: null,
    notDestroyed: null,
  };

  // -- create
  for (const [tempId, raw] of Object.entries(args.create ?? {})) {
    try {
      if (!raw || typeof raw !== "object") throw new JmapError("invalidProperties", "create entry must be an object");
      const input = structuredClone(raw) as Record<string, unknown>;
      stripAtType(input);
      if (books.length === 0 && !hasExplicitBook(input["addressBookIds"])) {
        // A fresh CardDAV account (Radicale in particular) has no
        // collections at all. Clients expect a default book to exist, so
        // materialise one rather than bounce the very first contact.
        books = [await ensureDefaultBook(client, ctx, books)];
      } else if (!hasExplicitBook(input["addressBookIds"])) {
        books = await withContactsBook(client, ctx, books);
      }
      const picked = resolveBook(ctx, books, input["addressBookIds"]);
      if ("error" in picked) {
        (out.notCreated ??= {})[tempId] = picked.error;
        continue;
      }
      const createDenied = readOnlyBook(picked.book);
      if (createDenied) {
        (out.notCreated ??= {})[tempId] = createDenied;
        continue;
      }
      delete input["addressBookIds"];
      delete input["id"];
      const createUnstored = unstored(input);
      if (createUnstored) {
        (out.notCreated ??= {})[tempId] = createUnstored;
        continue;
      }
      settleAddresses(input, null);
      const uid = typeof input["uid"] === "string" && input["uid"] ? (input["uid"] as string) : `urn:uuid:${crypto.randomUUID()}`;
      const card: JsContact = { ...(input as Partial<JsContact>), uid };
      const v3Only = picked.book.supportedVersions?.includes("3.0") && !picked.book.supportedVersions.includes("4.0");
      const vcard = serializeVCard(card, v3Only ? { version: "3.0" } : {});
      // Only unreserved characters in the file name so the href the server
      // echoes back in PROPFIND matches what we stored in the id.
      const resourceHref = `${withoutTrailingSlashes(picked.book.href)}/${crypto.randomUUID()}.vcf`;
      await client.putResource(resourceHref, vcard);
      const id = cardId(picked.book.href, resourceHref);
      (out.created ??= {})[tempId] = { id, ...(input["uid"] === uid ? {} : { uid }) };
    } catch (e) {
      log.warn({ err: (e as Error).message, tempId }, "ContactCard/set create failed");
      (out.notCreated ??= {})[tempId] = errorFor(e);
    }
  }

  // -- update
  for (const [id, patch] of Object.entries(args.update ?? {})) {
    try {
      const parts = splitCardId(id);
      const book = parts ? books.find((b) => b.href === parts.bookHref) : undefined;
      if (!parts || !book || !client.isInBook(book.href, parts.resourceHref)) {
        (out.notUpdated ??= {})[id] = setError("notFound");
        continue;
      }
      if (!patch || typeof patch !== "object") throw new JmapError("invalidPatch", "update entry must be an object");
      const updateDenied = readOnlyBook(book);
      if (updateDenied) {
        (out.notUpdated ??= {})[id] = updateDenied;
        continue;
      }
      const supportsV4 = book.supportedVersions?.includes("4.0") === true;
      const supportsV3 = book.supportedVersions?.includes("3.0") === true;
      let [existing] = await client.fetchCards(book.href, [parts.resourceHref]);
      if (existing?.data && !existing.etag) existing = await client.currentCard(parts.resourceHref, supportsV4 ? "4.0" : undefined);
      if (
        existing?.data &&
        supportsV4 &&
        supportsV3 &&
        !matchesEtagMd5(existing.data, existing.etag) &&
        (/^PRODID:[^\r\n]*Sabre VObject/im.test(existing.data) || etagMd5Hex(existing.etag) !== null)
      ) {
        const [raw] = await client.fetchCards(book.href, [parts.resourceHref], { raw: true });
        const rawEtag = raw?.etag ?? existing.etag;
        if (
          raw?.data &&
          /^VERSION:[ \t]*3\.0\b/im.test(raw.data) &&
          (matchesEtagMd5(raw.data, rawEtag) || !/^PRODID:[^\r\n]*Sabre VObject/im.test(raw.data))
        ) {
          existing = raw.etag ? raw : { ...raw, etag: existing.etag };
        }
      }
      if (!existing) {
        (out.notUpdated ??= {})[id] = setError("notFound");
        continue;
      }
      if (!existing.data) {
        (out.notUpdated ??= {})[id] = setError("tooLarge", "the contact is too large to be changed");
        continue;
      }
      const [current] = parseVCards(existing.data);
      if (!current) {
        (out.notUpdated ??= {})[id] = setError("serverFail", "resource is not a vCard");
        continue;
      }
      const cleaned = structuredClone(patch) as Record<string, unknown>;
      stripAtType(cleaned);
      // Tolerate the client echoing immutable fields back unchanged (the
      // webmail form sends the whole card); reject actual changes to them.
      const bad: string[] = [];
      for (const key of Object.keys(cleaned)) {
        const top = key.split("/")[0]!;
        if (!CARD_IMMUTABLE.has(top)) continue;
        const v = cleaned[key];
        const same =
          (top === "id" && v === id) ||
          (top === "uid" && v === current.uid) ||
          (top === "addressBookIds" && key === top && sameBook(v, bookId(book.href)));
        if (!same) bad.push(top);
        delete cleaned[key];
      }
      if (bad.length > 0) {
        (out.notUpdated ??= {})[id] = setError("invalidProperties", `immutable: ${bad.join(", ")}`, bad);
        continue;
      }
      const before = structuredClone(current);
      const draft = current as unknown as Record<string, unknown>;
      applyPatch(draft, cleaned);
      settleAddresses(draft, before, cleaned);
      settleDates(draft, existing.data);
      const updateUnstored = unstored(draft);
      if (updateUnstored) {
        (out.notUpdated ??= {})[id] = updateUnstored;
        continue;
      }
      const vcard = serializeVCard(draft as unknown as JsContact, { preserveFrom: existing.data });
      await client.putResource(parts.resourceHref, vcard, { ifMatch: existing.etag, overwrite: true });
      (out.updated ??= {})[id] = rekeyedProps(cleaned, draft, parseVCards(vcard)[0]);
    } catch (e) {
      log.warn({ err: (e as Error).message, id }, "ContactCard/set update failed");
      (out.notUpdated ??= {})[id] = errorFor(e);
    }
  }

  // -- destroy
  for (const id of args.destroy ?? []) {
    try {
      const parts = splitCardId(id);
      const book = parts ? books.find((b) => b.href === parts.bookHref) : undefined;
      if (!parts || !book || !client.isInBook(book.href, parts.resourceHref)) {
        (out.notDestroyed ??= {})[id] = setError("notFound");
        continue;
      }
      const destroyDenied = readOnlyBook(book);
      if (destroyDenied) {
        (out.notDestroyed ??= {})[id] = destroyDenied;
        continue;
      }
      await client.deleteResource(parts.resourceHref);
      (out.destroyed ??= []).push(id);
    } catch (e) {
      log.warn({ err: (e as Error).message, id }, "ContactCard/set destroy failed");
      (out.notDestroyed ??= {})[id] = errorFor(e);
    }
  }

  const attempted = Boolean(
    Object.keys(args.create ?? {}).length || Object.keys(args.update ?? {}).length || (args.destroy ?? []).length,
  );
  const succeeded = Boolean(out.created || out.updated || out.destroyed);
  if (attempted) {
    try {
      books = await client.listAddressBooks(true);
      out.newState = combinedState(books);
    } catch (e) {
      if (succeeded) throw e;
    }
  }
  return out;
}

function hasExplicitBook(addressBookIds: unknown): boolean {
  if (!addressBookIds || typeof addressBookIds !== "object") return false;
  return Object.values(addressBookIds as Record<string, unknown>).some((on) => on === true);
}

// More than one for a home where something else has the first, such as a calendar.
const DEFAULT_BOOK_SLUGS = ["contacts", "contacts-2", "contacts-3"];
const DEFAULT_BOOK_NAME = "Contacts";

/** MKCOL a default address book in the home set, beside the ones there are, and return its info. */
async function ensureDefaultBook(client: CardDavClient, ctx: ContactCtx, existing: AddressBookInfo[]): Promise<AddressBookInfo> {
  const home = await client.addressBookHome();
  const taken = new Set(existing.map((b) => leaf(b.href)));
  for (const slug of DEFAULT_BOOK_SLUGS.filter((s) => !taken.has(s))) {
    const href = `${home}${slug}/`;
    let made = true;
    try {
      await client.makeAddressBook(href, { displayName: DEFAULT_BOOK_NAME });
      log.info({ href }, "created default address book");
    } catch (e) {
      if (!(e instanceof CardDavConflict)) throw e;
      made = false;
    }
    const books = await client.listAddressBooks();
    // Lost a race with another request creating it: fine, use that one.
    const created = made ? books.find((b) => b.href === href) ?? defaultBook(ctx, books) : books.find(takesContacts);
    if (created) return created;
  }
  throw new JmapError("serverFail", "address book creation did not take effect");
}

// The books being made, by account: requests that come in at once share one.
const booksInTheMaking = new Map<number, Promise<AddressBookInfo>>();
// The accounts for which none came of it, and when to try again.
const noBookUntil = new Map<number, number>();
const NO_BOOK_MS = 60 * 60 * 1000;
const UNREACHED_MS = 60 * 1000;

/**
 * The books of an account, with one for its contacts made when the only ones
 * that can be written to are the webmail's trusted senders. Where none comes of
 * it, they stay as they are, and the server isn't asked again for an hour, or
 * for a minute when it gave no answer or an error of its own.
 */
async function withContactsBook(client: CardDavClient, ctx: ContactCtx, books: AddressBookInfo[]): Promise<AddressBookInfo[]> {
  const id = ctx.account.id;
  if (books.some(takesContacts) || !books.some((b) => canWriteContent(b.privileges))) return books;
  if ((noBookUntil.get(id) ?? 0) > Date.now()) return books;
  let making = booksInTheMaking.get(id);
  if (!making) {
    making = ensureDefaultBook(client, ctx, books).finally(() => booksInTheMaking.delete(id));
    booksInTheMaking.set(id, making);
  }
  let wait = NO_BOOK_MS;
  try {
    if (takesContacts(await making)) return await client.listAddressBooks();
  } catch (e) {
    const status = (e as { status?: number }).status ?? 0;
    const refused = e instanceof JmapError || (status >= 400 && status < 500 && status !== 429);
    if (!refused) wait = UNREACHED_MS;
    log.warn({ err: (e as Error).message }, "could not create an address book for contacts");
  }
  noBookUntil.set(id, Date.now() + wait);
  return books;
}

function sameBook(v: unknown, wanted: string): boolean {
  if (!v || typeof v !== "object") return false;
  const on = Object.entries(v as Record<string, unknown>).filter(([, x]) => x === true).map(([k]) => k);
  return on.length === 1 && on[0] === wanted;
}

/** Properties AddressBook/set accepts on create / update. */
const BOOK_WRITABLE = new Set(["name", "description"]);
// Client-side preferences with no CardDAV equivalent; accepted and ignored so
// a rename that happens to carry them along doesn't fail.
const BOOK_IGNORED = new Set(["isSubscribed", "sortOrder", "isDefault", "color"]);

export async function addressBookSet(
  args: SetArgs & { onDestroyRemoveContents?: boolean; onSuccessSetIsDefault?: string | null },
  ctx: ContactCtx,
): Promise<SetResponse<Omit<AddressBookJson, "name">>> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const client = makeClient(ctx);
  if (args.onSuccessSetIsDefault != null && typeof args.onSuccessSetIsDefault !== "string") throw invalidArguments("onSuccessSetIsDefault must be an id");
  let books = await client.listAddressBooks(true);
  const oldState = addressBookState(ctx, books);
  if (args.ifInState != null && args.ifInState !== oldState) throw new JmapError("stateMismatch");
  const previousDefault = defaultBook(ctx, books);

  const out: SetResponse<Omit<AddressBookJson, "name">> = {
    accountId: args.accountId,
    oldState,
    newState: oldState,
    created: null,
    updated: null,
    destroyed: null,
    notCreated: null,
    notUpdated: null,
    notDestroyed: null,
  };

  // -- create
  for (const [tempId, raw] of Object.entries(args.create ?? {})) {
    try {
      if (!raw || typeof raw !== "object") throw new JmapError("invalidProperties", "create entry must be an object");
      const name = typeof raw["name"] === "string" ? raw["name"].trim() : "";
      if (!name) {
        (out.notCreated ??= {})[tempId] = setError("invalidProperties", "name is required", ["name"]);
        continue;
      }
      const unknown = Object.keys(raw).filter((k) => !BOOK_WRITABLE.has(k) && !BOOK_IGNORED.has(k));
      if (unknown.length > 0) {
        (out.notCreated ??= {})[tempId] = setError("invalidProperties", `unsupported: ${unknown.join(", ")}`, unknown);
        continue;
      }
      const description = typeof raw["description"] === "string" ? raw["description"] : null;
      const home = await client.addressBookHome();
      const href = `${home}${collectionSlug(name, books)}/`;
      await client.makeAddressBook(href, { displayName: name, description });
      const info: AddressBookInfo = { href, displayName: name, description, ctag: null, privileges: null };
      const projected = projectAddressBook(info, defaultBook(ctx, [...books, info]) === info);
      const { name: _n, ...serverSet } = projected;
      (out.created ??= {})[tempId] = serverSet;
      books = [...books, info];
    } catch (e) {
      log.warn({ err: (e as Error).message, tempId }, "AddressBook/set create failed");
      (out.notCreated ??= {})[tempId] = errorFor(e);
    }
  }

  // -- update
  for (const [id, patch] of Object.entries(args.update ?? {})) {
    try {
      const book = books.find((b) => bookId(b.href) === id);
      if (!book) {
        (out.notUpdated ??= {})[id] = setError("notFound");
        continue;
      }
      if (!patch || typeof patch !== "object") throw new JmapError("invalidPatch", "update entry must be an object");
      const unknown = Object.keys(patch).filter((k) => !BOOK_WRITABLE.has(k) && !BOOK_IGNORED.has(k));
      if (unknown.length > 0) {
        (out.notUpdated ??= {})[id] = setError("invalidProperties", `unsupported: ${unknown.join(", ")}`, unknown);
        continue;
      }
      const props: { displayName?: string; description?: string | null } = {};
      if ("name" in patch) {
        const name = typeof patch["name"] === "string" ? patch["name"].trim() : "";
        if (!name) {
          (out.notUpdated ??= {})[id] = setError("invalidProperties", "name must be a non-empty string", ["name"]);
          continue;
        }
        props.displayName = name;
      }
      if ("description" in patch) {
        const d = patch["description"];
        props.description = typeof d === "string" && d ? d : null;
      }
      await client.updateAddressBookProps(book.href, props);
      (out.updated ??= {})[id] = null;
    } catch (e) {
      log.warn({ err: (e as Error).message, id }, "AddressBook/set update failed");
      (out.notUpdated ??= {})[id] = errorFor(e);
    }
  }

  // -- destroy
  for (const id of args.destroy ?? []) {
    try {
      const book = books.find((b) => bookId(b.href) === id);
      if (!book) {
        (out.notDestroyed ??= {})[id] = setError("notFound");
        continue;
      }
      if (!args.onDestroyRemoveContents) {
        const contents = await client.listResources(book.href, true);
        if (contents.length > 0) {
          (out.notDestroyed ??= {})[id] = setError("addressBookHasContents");
          continue;
        }
      }
      await client.deleteResource(book.href);
      (out.destroyed ??= []).push(id);
    } catch (e) {
      log.warn({ err: (e as Error).message, id }, "AddressBook/set destroy failed");
      (out.notDestroyed ??= {})[id] = errorFor(e);
    }
  }

  const attempted = Boolean(
    Object.keys(args.create ?? {}).length || Object.keys(args.update ?? {}).length || (args.destroy ?? []).length,
  );
  const succeeded = Boolean(out.created || out.updated || out.destroyed);
  if (attempted) {
    try {
      books = await client.listAddressBooks(true);
      out.newState = addressBookState(ctx, books);
    } catch (e) {
      if (succeeded) throw e;
    }
  }

  // RFC 9610 §2.3: once every other change went through. An id that names no
  // book, or one that can't be written to, is ignored.
  if (args.onSuccessSetIsDefault != null && ctx.store && !out.notCreated && !out.notUpdated && !out.notDestroyed) {
    const tempId = args.onSuccessSetIsDefault.startsWith("#") ? args.onSuccessSetIsDefault.slice(1) : null;
    const id = tempId === null ? args.onSuccessSetIsDefault : out.created?.[tempId]?.id;
    const chosen = books.find((b) => bookId(b.href) === id && canWriteContent(b.privileges));
    if (id && chosen) {
      ctx.store.setPref(ctx.account.id, DEFAULT_BOOK, id);
      if (tempId !== null) out.created![tempId]!.isDefault = true;
      if (chosen.href !== previousDefault?.href) {
        if (tempId === null) (out.updated ??= {})[id] = { isDefault: true };
        if (previousDefault && books.some((b) => b.href === previousDefault.href)) (out.updated ??= {})[bookId(previousDefault.href)] = { isDefault: false };
        out.newState = addressBookState(ctx, books);
      }
    }
  }
  return out;
}

/**
 * Collection name for a new address book: a readable slug when the display
 * name is plain ASCII, otherwise a UUID. Unreserved characters only, so the
 * href the server reports later is byte-identical to the one we built the id
 * from (servers differ in how they percent-encode anything else).
 */
function collectionSlug(name: string, existing: AddressBookInfo[]): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const taken = new Set(existing.map((b) => leaf(b.href)));
  if (slug && !taken.has(slug)) return slug;
  return crypto.randomUUID();
}

function leaf(href: string): string {
  const t = withoutTrailingSlashes(href);
  return t.slice(t.lastIndexOf("/") + 1);
}

// -- *changes / queryChanges -----------------------------------------------

// CardDAV exposes per-collection ctags; we already fold them into the JMAP
// state. Without persistent indexing we can't compute a real diff, so we
// follow the same `cannotCalculateChanges` policy as Email/changes when the
// state has shifted.
export async function addressBookChanges(
  args: { accountId: string; sinceState: string },
  ctx: ContactCtx,
) {
  return noChangesSince(args, ctx, (books) => addressBookState(ctx, books));
}

/** Nothing changed since `sinceState`, when it is the state `stateOf` gives now. */
async function noChangesSince(args: { accountId: string; sinceState: string }, ctx: ContactCtx, stateOf: (books: AddressBookInfo[]) => string) {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const client = makeClient(ctx);
  const books = await client.listAddressBooks(true);
  const cur = stateOf(books);
  if (args.sinceState !== cur) throw new JmapError("cannotCalculateChanges");
  return {
    accountId: args.accountId,
    oldState: cur,
    newState: cur,
    hasMoreChanges: false,
    created: [] as string[],
    updated: [] as string[],
    destroyed: [] as string[],
  };
}

export async function contactCardChanges(
  args: { accountId: string; sinceState: string },
  ctx: ContactCtx,
) {
  // The state of the cards, which the default book is no part of.
  return noChangesSince(args, ctx, combinedState);
}

export async function contactCardQueryChanges(
  args: { accountId: string; sinceQueryState: string },
  ctx: ContactCtx,
) {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const client = makeClient(ctx);
  const books = await client.listAddressBooks(true);
  const cur = combinedState(books);
  if (args.sinceQueryState !== cur) throw new JmapError("cannotCalculateChanges");
  return {
    accountId: args.accountId,
    oldQueryState: cur,
    newQueryState: cur,
    removed: [] as string[],
    added: [] as { id: string; index: number }[],
  };
}

// Used by the session builder to decide whether to advertise the capability.
export function contactsAvailable(provider: ProviderConfig): boolean {
  return provider.carddav != null;
}

// Re-exports for tests.
export const __test = { bookId, cardId, splitCardId, combinedState, bookState };
