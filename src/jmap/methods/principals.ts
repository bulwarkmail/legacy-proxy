// JMAP Sharing (RFC 9670) for a provider whose calendar or contact server
// shares (src/sharing/owncloud.ts): the users and groups a collection can be
// shared with. The directory is the server's, so nothing says what moved in
// it and nothing in it can be changed here. Such a server keeps no record of
// a share for the one it was made for, so there are no ShareNotifications.

import type { Credentials } from "../../auth/credentials.js";
import type { AccountRow } from "../../state/store.js";
import type { ProviderConfig } from "../../util/config.js";
import {
  ShareRequestError,
  ownPrincipal,
  principalId,
  principalTransport,
  principalUriFromHref,
  principalUriOf,
  searchPrincipals,
  type DavPrincipal,
  type DavTransport,
} from "../../sharing/owncloud.js";
import { log } from "../../util/log.js";
import { JmapError, accountNotFound, cannotCalculateChanges, invalidArguments, unsupportedFilter, unsupportedSort } from "../errors.js";
import { changesOrCannotCalculate } from "./_shared.js";

export interface PrincipalCtx {
  account: AccountRow;
  provider: ProviderConfig;
  creds: Credentials;
  /** The most objects one /get answers with. */
  maxObjectsInGet?: number;
}

interface PrincipalJson {
  id: string;
  type: string;
  name: string;
  description: string | null;
  email: string | null;
  timeZone: string | null;
  capabilities: Record<string, unknown>;
  accounts: null;
}

/** The state of ShareNotifications, of which there are never any. */
const NONE = "0";
const DIRECTORY_TTL_MS = 5 * 60_000;
/**
 * Requests one account may have a server sent for its principals while its
 * directory is kept: a search and an id are easily made up. Twice as many
 * pass around the moment one directory follows another.
 */
const MAX_REQUESTS = 500;

/**
 * What a server said of its principals to one account, kept for five minutes
 * so that a list read page by page is one list and the server is asked once.
 * A page asked for after that is of a new list, and two calls that want the
 * same id at the same moment each ask for it.
 */
interface Directory {
  /** Principals the server named, by id; null for an id it has nobody for. */
  byId: Map<string, PrincipalJson | null>;
  /** The ids each search found, by its text in small letters. */
  searches: Map<string, Promise<string[]>>;
  requests: number;
  at: number;
  /** Counts what was learned since, for the state. */
  version: number;
}

const directories = new Map<string, Directory>();

export function resetPrincipalCache(): void {
  directories.clear();
}

function directoryOf(ctx: PrincipalCtx, dav: DavTransport): Directory {
  const now = Date.now();
  const key = `${ctx.account.id} ${dav.serverKey}`;
  const kept = directories.get(key);
  if (kept && now - kept.at < DIRECTORY_TTL_MS) return kept;
  for (const [k, d] of directories) if (now - d.at >= DIRECTORY_TTL_MS) directories.delete(k);
  const directory: Directory = { byId: new Map(), searches: new Map(), requests: 0, at: now, version: 0 };
  directories.set(key, directory);
  return directory;
}

/**
 * What the client is told when the server could not be asked: in words a user
 * can act on, the server's own left to the log. A refusal is `forbidden`,
 * which Bulwark takes as a directory it may not list rather than a failure.
 */
function explained(e: unknown, server: string): JmapError {
  if (e instanceof JmapError) return e;
  const { status = 0, server: named = server, message } = e as { status?: number; server?: string; message?: string };
  log.warn({ err: message, server: named }, "the server could not be asked who to share with");
  if (status === 401 || status === 403) return new JmapError("forbidden", "the calendar or contact server doesn't let this account look for people to share with");
  // Of the sharee search: the address of a principal that is not there is no answer about the search.
  if (e instanceof ShareRequestError && status === 404) return new JmapError("serverFail", "the server has no search for people to share with; on ownCloud and Nextcloud it comes with the Files sharing app");
  if (e instanceof ShareRequestError && status >= 200 && status < 300) return new JmapError("serverFail", "the server's answer about people to share with could not be read");
  return new JmapError("serverUnavailable", "the calendar or contact server didn't answer; try again later");
}

/** The account is the caller's, and one of its servers shares: the client to ask through, and what it said so far. */
async function sharing(accountId: unknown, ctx: PrincipalCtx): Promise<{ dav: DavTransport; directory: Directory; ownUri: string | null; state: string }> {
  if (accountId !== String(ctx.account.id)) throw accountNotFound();
  const client = await principalTransport(ctx.provider, ctx.creds).catch((e: unknown) => {
    throw explained(e, "");
  });
  if (!client) throw new JmapError("accountNotSupportedByMethod", "this account's servers don't share calendars or address books");
  const directory = directoryOf(ctx, client);
  const dav: DavTransport = {
    serverKey: client.serverKey,
    discoverPrincipal: () => client.discoverPrincipal(),
    onOrigin: (...args) => {
      if (directory.requests >= MAX_REQUESTS) throw new JmapError("serverUnavailable", "too many people looked for; try again in a few minutes");
      directory.requests++;
      return client.onOrigin(...args);
    },
  };
  // RFC 8620 §5.1 and §5.5: changes when the data may have, which is with whatever the server is asked.
  const own = await client.discoverPrincipal().catch((e: unknown) => {
    throw explained(e, client.serverKey);
  });
  return { dav, directory, ownUri: principalUriFromHref(own), state: `${directory.at}.${directory.version}` };
}

function toJson(p: DavPrincipal, id: string): PrincipalJson {
  return { id, type: p.type, name: p.name, description: null, email: p.email, timeZone: null, capabilities: {}, accounts: null };
}

/** What the server's search finds for `text`: every page of it, or the first, which is where the one of that name is. */
async function find(directory: Directory, dav: DavTransport, text: string, pages?: number): Promise<string[]> {
  const found = await searchPrincipals(dav, text, pages).catch((e: unknown) => {
    throw explained(e, dav.serverKey);
  });
  directory.version++;
  return found.map((p) => {
    const id = principalId(p.uri);
    // The first answer for a principal stands, so that a list doesn't change under its reader.
    if (!directory.byId.get(id)) directory.byId.set(id, toJson(p, id));
    return id;
  });
}

/** The whole of a search for `text` in small letters, run once for a directory. */
function searched(directory: Directory, dav: DavTransport, text: string): Promise<string[]> {
  let search = directory.searches.get(text);
  if (!search) {
    directory.searches.set(text, (search = find(directory, dav, text)));
    // One that failed is asked again.
    search.catch(() => directory.searches.delete(text));
  }
  return search;
}

function pick(p: PrincipalJson, properties: string[] | null | undefined): Record<string, unknown> {
  if (!properties) return { ...p };
  const out: Record<string, unknown> = { id: p.id };
  for (const k of properties) if (k in p) out[k] = p[k as keyof PrincipalJson];
  return out;
}

export async function principalGet(
  args: { accountId: string; ids?: string[] | null; properties?: string[] | null },
  ctx: PrincipalCtx,
): Promise<{ accountId: string; state: string; list: Record<string, unknown>[]; notFound: string[] }> {
  if (args.ids != null && (!Array.isArray(args.ids) || args.ids.some((id) => typeof id !== "string"))) throw invalidArguments("ids must be a list of ids");
  const { dav, directory, ownUri } = await sharing(args.accountId, ctx);
  const list: PrincipalJson[] = [];
  const notFound: string[] = [];

  if (args.ids == null) {
    const all = await searched(directory, dav, "");
    if (all.length > (ctx.maxObjectsInGet ?? Infinity)) throw new JmapError("requestTooLarge", `${all.length} principals; maxObjectsInGet is ${ctx.maxObjectsInGet}`);
    list.push(...all.map((id) => directory.byId.get(id)!));
  } else {
    for (const id of args.ids) {
      if (directory.byId.get(id) === undefined) {
        if (id === args.accountId) {
          // The user's own principal has the account's id, and is the one read at its address.
          const own = await ownPrincipal(dav).catch((e: unknown) => {
            throw explained(e, dav.serverKey);
          });
          directory.byId.set(id, own && toJson(own, id));
          directory.version++;
        } else {
          // Anyone else is who the search finds under the name in the id: what a server shows at the
          // address of a principal is not bound by the settings for who may be found, and Nextcloud
          // answers there for other spellings of a name. So one the search doesn't find is not found
          // here either: on ownCloud, by default, a name of a single letter.
          const uri = principalUriOf(id);
          if (uri && uri !== ownUri) {
            await find(directory, dav, uri.slice(uri.lastIndexOf("/") + 1), 1);
            // Kept only for an id the server was asked for, which the allowance bounds.
            if (!directory.byId.has(id)) directory.byId.set(id, null);
          }
        }
      }
      const found = directory.byId.get(id);
      if (found) list.push(found);
      else notFound.push(id);
    }
  }
  return { accountId: args.accountId, state: `${directory.at}.${directory.version}`, list: list.map((p) => pick(p, args.properties)), notFound };
}

interface QueryArgs {
  accountId: string;
  filter?: unknown;
  sort?: unknown[] | null;
  position?: number;
  anchor?: string | null;
  anchorOffset?: number;
  limit?: number | null;
  calculateTotal?: boolean;
}

export async function principalQuery(
  args: QueryArgs,
  ctx: PrincipalCtx,
): Promise<{ accountId: string; queryState: string; canCalculateChanges: boolean; position: number; ids: string[]; total?: number }> {
  const filter = readFilter(args.filter);
  // RFC 9670 names no property to sort Principals by.
  if (args.sort?.length) throw unsupportedSort();
  for (const k of ["position", "anchorOffset", "limit"] as const) if (args[k] != null && !Number.isInteger(args[k])) throw invalidArguments(`${k} must be a whole number`);
  if ((args.limit ?? 0) < 0) throw invalidArguments("limit must not be negative");
  const { dav, directory } = await sharing(args.accountId, ctx);

  // The server's search matches the login, the name and the email address;
  // each condition is then checked on what it returns.
  const found = await searched(directory, dav, (filter.text ?? filter.name ?? filter.email ?? "").toLowerCase());
  const contains = (v: string | null, part: string | undefined) => part === undefined || (v ?? "").toLowerCase().includes(part.toLowerCase());
  const matching = found
    .map((id) => directory.byId.get(id)!)
    .filter((p) => filter.type === undefined || p.type === filter.type)
    .filter((p) => contains(p.name, filter.name) && contains(p.email, filter.email))
    .filter((p) => filter.text === undefined || contains(p.name, filter.text) || contains(p.email, filter.text))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  // RFC 8620 §5.5: from the anchor when one is given, else from the position, counted from the end when negative.
  const at = args.anchor == null ? (args.position ?? 0) : matching.findIndex((p) => p.id === args.anchor);
  if (args.anchor != null && at < 0) throw new JmapError("anchorNotFound");
  const position = Math.max(0, args.anchor == null ? (at < 0 ? matching.length + at : at) : at + (args.anchorOffset ?? 0));
  return {
    accountId: args.accountId,
    queryState: `${directory.at}.${directory.version}`,
    canCalculateChanges: false,
    position,
    ids: matching.slice(position, args.limit == null ? undefined : position + args.limit).map((p) => p.id),
    ...(args.calculateTotal ? { total: matching.length } : {}),
  };
}

function readFilter(raw: unknown): { name?: string; email?: string; text?: string; type?: string } {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalidArguments("filter must be an object");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    // A FilterOperator and the conditions on accounts and time zone, which this directory has not.
    if (k !== "name" && k !== "email" && k !== "text" && k !== "type") throw unsupportedFilter(`unsupported condition: ${k}`);
    if (typeof v !== "string") throw invalidArguments(`${k} must be a string`);
    out[k] = v;
  }
  return out;
}

/** RFC 9670 §2.2 and §2.5: a server behind someone else's directory always answers so. */
export async function principalChanges(args: { accountId: string }, ctx: PrincipalCtx): Promise<never> {
  await sharing(args.accountId, ctx);
  throw cannotCalculateChanges();
}

interface SetArgs {
  accountId: string;
  ifInState?: string | null;
  create?: Record<string, unknown> | null;
  update?: Record<string, unknown> | null;
  destroy?: string[] | null;
}

/** A /set that changes nothing: each change is refused with what `refusal` gives for it. */
function nothingSet(args: SetArgs, state: string, refusal: (change: "create" | "update" | "destroy") => string) {
  if (args.ifInState != null && args.ifInState !== state) throw new JmapError("stateMismatch");
  const refused = (ids: string[], change: "create" | "update" | "destroy") => (ids.length ? Object.fromEntries(ids.map((id) => [id, { type: refusal(change) }])) : null);
  return {
    accountId: args.accountId,
    oldState: state,
    newState: state,
    created: null,
    updated: null,
    destroyed: null,
    notCreated: refused(Object.keys(args.create ?? {}), "create"),
    notUpdated: refused(Object.keys(args.update ?? {}), "update"),
    notDestroyed: refused(Array.isArray(args.destroy) ? args.destroy : [], "destroy"),
  };
}

/** RFC 9670 §2.3: a change the server doesn't allow is refused as forbidden, and it allows none. */
export async function principalSet(args: SetArgs, ctx: PrincipalCtx) {
  const { state } = await sharing(args.accountId, ctx);
  return nothingSet(args, state, () => "forbidden");
}

export async function shareNotificationGet(args: { accountId: string; ids?: string[] | null }, ctx: PrincipalCtx) {
  await sharing(args.accountId, ctx);
  return { accountId: args.accountId, state: NONE, list: [], notFound: args.ids ?? [] };
}

export async function shareNotificationQuery(args: { accountId: string; calculateTotal?: boolean }, ctx: PrincipalCtx) {
  await sharing(args.accountId, ctx);
  return { accountId: args.accountId, queryState: NONE, canCalculateChanges: true, position: 0, ids: [], ...(args.calculateTotal ? { total: 0 } : {}) };
}

export async function shareNotificationChanges(args: { accountId: string; sinceState: string }, ctx: PrincipalCtx) {
  await sharing(args.accountId, ctx);
  return changesOrCannotCalculate(args.accountId, args.sinceState, NONE);
}

export async function shareNotificationQueryChanges(args: { accountId: string; sinceQueryState: string; calculateTotal?: boolean }, ctx: PrincipalCtx) {
  await sharing(args.accountId, ctx);
  if (args.sinceQueryState !== NONE) throw cannotCalculateChanges();
  return { accountId: args.accountId, oldQueryState: NONE, newQueryState: NONE, removed: [], added: [], ...(args.calculateTotal ? { total: 0 } : {}) };
}

/** RFC 9670 §3.3: creating and updating are forbidden, and there is nothing to destroy. */
export async function shareNotificationSet(args: SetArgs, ctx: PrincipalCtx) {
  await sharing(args.accountId, ctx);
  return nothingSet(args, NONE, (change) => (change === "destroy" ? "notFound" : "forbidden"));
}
