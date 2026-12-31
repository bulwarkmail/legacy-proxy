// JMAP for Calendars handlers backed by CalDAV (RFC 4791): Calendar/get and
// CalendarEvent/get, /query, /set and /parse. Ids follow the
// contacts scheme - base64url of the collection href, and of
// "collectionHref\nresourceHref" for events.

import crypto from "node:crypto";
import { Buffer } from "node:buffer";
import { CalDavClient, normalizeHref, type CalendarInfo } from "../../caldav/client.js";
import { inSlices, inTurn, TookTooLong, type Steps } from "../../util/slices.js";
import { canWriteContent, CardDavConflict, davOptions, withoutTrailingSlashes } from "../../carddav/client.js";
import { componentsInSlices, eventToIcalInSlices, hasMoreEntriesThan, highestSequenceInSlices, icalToEventInSlices, icalToEventsInSlices, localToUtc, type Component, type JsEvent } from "../../caldav/ical.js";
import { sayingRequired, takeEitherForm, withBothForms } from "../../caldav/roles.js";
import { resolveQueryStart } from "./_shared.js";
import { applyPatch, errorFor, setError } from "./dav.js";
import type { CalendarProps } from "../../caldav/client.js";
import { mapWithConcurrency } from "../../util/concurrency.js";
import { log } from "../../util/log.js";
import type { Credentials } from "../../auth/credentials.js";
import type { DavConfig, InvitationSender, ProviderConfig } from "../../util/config.js";
import { mayShare, shareChangesIn, shareWith, sharesOf, writeShares, type ShareAccess } from "../../sharing/owncloud.js";
import type { AccountRow, Store } from "../../state/store.js";
import type { ImapPool } from "../../imap/pool.js";
import { everybody, organizerOf, peopleOf, type Person, type StoredEvent } from "../../caldav/itip.js";
import { accountTurns } from "../../sieve/turns.js";
import { deliver, earlierTry, fileInSent, listed, mergeReasons, planFor, reasonOf, senderTest, withoutAddresses, type Delivery, type Plan, type Reason, type SchedulingCtx } from "./scheduling.js";
import { mailboxKey, sameMailbox } from "./submission.js";
import { unescapeValue } from "../../carddav/vcard.js";
import { mailHeadersOf, readBlob } from "../blobs.js";
import { isPlainAddress, parseAddressList, readHeaderBlock } from "../../mapping/buildMime.js";
import { ANSWER_OUTCOMES, firstOf, readAnswer, takeAnswer, type AnswerOutcome, type DayAnswer, type Guest } from "../../caldav/answers.js";
import { isUsable, MAX_SEQUENCE, takeOver, takeOverLimits } from "../../caldav/takeOver.js";
import { accountNotFound, invalidArguments, JmapError, unsupportedFilter } from "../errors.js";

export interface CalendarCtx {
  account: AccountRow;
  provider: ProviderConfig;
  creds: Credentials;
  /** For the invitations the proxy sends itself; without them it sends none. */
  store?: Store;
  pool?: ImapPool;
  /** Recipients of invitations in an hour. */
  invitationsPerHour?: number;
  /** False for a client from before the proxy sent invitations, see isEditorCreate. */
  explainsRefusals?: boolean;
}

// Events and calendars can be created, changed and deleted, unless the server
// reports the calendar as read-only. CalDAV has no portable way to share one:
// `share` is for the user's own on a server that shares the way ownCloud and
// Nextcloud do (sharing/owncloud.ts).
const rights = (writable: boolean, share = false) => ({
  mayReadFreeBusy: true,
  mayReadItems: true,
  mayWriteAll: writable,
  mayWriteOwn: writable,
  mayUpdatePrivate: writable,
  mayRSVP: writable,
  mayAdmin: false,
  mayShare: share,
  mayDelete: writable,
});

/** What a sharee may do: ownCloud and Nextcloud know reading, and reading and writing. */
const shareeRights = (access: ShareAccess) => ({ ...rights(access === "read-write"), mayDelete: false });

/** The access the rights asked for a sharee amount to, or why the server has no such share. */
function shareAccess(asked: Record<string, unknown>): ShareAccess | string {
  if (asked.mayShare === true || asked.mayDelete === true || asked.mayAdmin === true) return "the server has no share that lets someone share or delete the calendar";
  if (asked.mayReadItems !== true) return "the server has no share for free and busy times alone";
  if (!["mayWriteAll", "mayWriteOwn", "mayUpdatePrivate", "mayRSVP"].some((k) => asked[k] === true)) return "read";
  return asked.mayWriteAll === true ? "read-write" : "the server shares a calendar for reading, or for reading and writing all of it";
}

export function calendarsAvailable(provider: ProviderConfig): boolean {
  return provider.caldav != null;
}

function makeClient(ctx: CalendarCtx): CalDavClient {
  if (!ctx.provider.caldav) throw new JmapError("forbidden", "Calendars are not configured for this provider");
  return new CalDavClient(davOptions(ctx.provider.caldav, ctx.creds));
}

const encodeId = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const decodeId = (id: string) => Buffer.from(id, "base64url").toString("utf8");

function splitEventId(id: string): { calHref: string; href: string } | null {
  const d = decodeId(id);
  const i = d.indexOf("\n");
  return i < 0 ? null : { calHref: d.slice(0, i), href: d.slice(i + 1) };
}

function state(cals: CalendarInfo[]): string {
  const h = crypto.createHash("sha1");
  // Who a calendar is shared with is not in its ctag. A calendar that is not shared counts as before.
  for (const c of cals) h.update(`${c.href}\u0000${c.ctag ?? ""}\u0000${c.sharing?.invite ? `${c.sharing.invite}\u0000` : ""}`);
  return h.digest("base64url").slice(0, 16);
}

// CalendarEvent state: per calendar its RFC 6578 sync token ("s:"), or for a
// calendar without one its ctag ("c:"). CalendarEvent/changes asks each
// calendar with a token what changed since, without keeping anything on our
// side; a calendar known only by ctag (mailbox.org's birthday calendar) can
// only say "nothing" or "can't tell". The client falls back to a digest of
// the members' etags for a calendar that has neither (see listCalendars); if
// even that failed, the state is one that never matches, so /changes says
// cannotCalculateChanges instead of "nothing changed".
const SYNC_STATE_PREFIX = "S";

function eventStateOf(entries: [string, string][]): string {
  return SYNC_STATE_PREFIX + Buffer.from(JSON.stringify(entries), "utf8").toString("base64url");
}

function versionOf(c: CalendarInfo): string | null {
  return c.syncToken ? `s:${c.syncToken}` : c.ctag ? `c:${c.ctag}` : null;
}

const UNKNOWN_STATE_PREFIX = "U";

function eventState(cals: CalendarInfo[]): string {
  const versions = cals.map(versionOf);
  if (versions.some((v) => v === null)) return UNKNOWN_STATE_PREFIX + crypto.randomUUID();
  return eventStateOf(cals.map((c, i) => [c.href, versions[i]!]));
}

/** False for a state minted when a calendar's version couldn't be read; it changes on every read. */
export function isKnownEventState(s: string): boolean {
  return !s.startsWith(UNKNOWN_STATE_PREFIX);
}

// The CalendarEvent state last handed to each account's client. The watcher
// compares against it, so a change between the client's load and the
// watcher's first look is still pushed.
const servedEventState = new Map<number, string>();

function served(account: AccountRow, s: string): string {
  if (isKnownEventState(s)) servedEventState.set(account.id, s);
  return s;
}

export function lastServedEventState(accountId: number): string | undefined {
  return servedEventState.get(accountId);
}

function decodeEventState(s: string): Map<string, string> | null {
  if (!s.startsWith(SYNC_STATE_PREFIX)) return null;
  try {
    const entries = JSON.parse(Buffer.from(s.slice(SYNC_STATE_PREFIX.length), "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(entries) || !entries.every((e) => Array.isArray(e) && e.length === 2 && e.every((x) => typeof x === "string"))) return null;
    return new Map(entries as [string, string][]);
  } catch {
    return null;
  }
}

/** The account's current CalendarEvent state, read from the server (no list cache). */
export async function calendarEventState(ctx: CalendarCtx): Promise<string> {
  return eventState(await makeClient(ctx).listCalendars(true));
}

/** The user's scheduling addresses on the calendar server (aliases included). */
export async function calendarUserAddresses(ctx: CalendarCtx): Promise<string[]> {
  return makeClient(ctx).calendarUserAddresses();
}

function checkAccount(accountId: string, ctx: CalendarCtx): void {
  if (accountId !== String(ctx.account.id)) throw accountNotFound();
}

// -- Calendar/get ------------------------------------------------------------------

/** The first calendar the server lists that can be written to, so that an event without a calendar has somewhere to go. */
function defaultCalendar(cals: CalendarInfo[]): CalendarInfo | undefined {
  return cals.find((c) => canWriteContent(c.privileges)) ?? cals[0];
}

function projectCalendar(c: CalendarInfo, i: number, cals: CalendarInfo[], dav: DavConfig | null | undefined) {
  return {
    id: encodeId(c.href),
    name: c.displayName,
    description: c.description,
    color: c.color,
    sortOrder: c.order ?? i,
    isSubscribed: true,
    isVisible: true,
    isDefault: c === defaultCalendar(cals),
    includeInAvailability: "all",
    defaultAlertsWithTime: null,
    defaultAlertsWithoutTime: null,
    timeZone: null,
    shareWith: shareWith(sharesOf("caldav", dav, c.sharing), shareeRights),
    myRights: rights(canWriteContent(c.privileges), mayShare("caldav", dav, c)),
  };
}

export async function calendarGet(args: { accountId: string; ids?: string[] | null }, ctx: CalendarCtx) {
  checkAccount(args.accountId, ctx);
  const cals = await makeClient(ctx).listCalendars();
  const all = cals.map((c, i) => projectCalendar(c, i, cals, ctx.provider.caldav));
  const ids = args.ids ?? null;
  return {
    accountId: args.accountId,
    state: state(cals),
    list: ids ? all.filter((c) => ids.includes(c.id)) : all,
    notFound: ids ? ids.filter((id) => !all.some((c) => c.id === id)) : [],
  };
}

// -- Calendar/set ----------------------------------------------------------------

// What a calendar collection stores over CalDAV: displayname, description,
// Apple's calendar-color and calendar-order.
const CALENDAR_WRITABLE = new Set(["name", "description", "color", "sortOrder"]);
// Properties Calendar/get reports with a fixed value. A client may send them
// back (Bulwark's settings form sends the whole calendar); a different value
// can't be kept and is refused. `shareWith` is so for a new calendar only.
const CALENDAR_FIXED: Record<string, unknown> = {
  isSubscribed: true,
  isVisible: true,
  includeInAvailability: "all",
  defaultAlertsWithTime: null,
  defaultAlertsWithoutTime: null,
  timeZone: null,
  shareWith: null,
};
const CALENDAR_SERVER_SET = new Set(["id", "isDefault", "myRights"]);

function calendarPropsFrom(patch: Record<string, unknown>, creating: boolean): CalendarProps {
  const bad = Object.keys(patch).filter((k) => {
    if (CALENDAR_WRITABLE.has(k)) return false;
    if (CALENDAR_SERVER_SET.has(k)) return creating;
    return !(k in CALENDAR_FIXED) || JSON.stringify(patch[k]) !== JSON.stringify(CALENDAR_FIXED[k]);
  });
  if (bad.length) throw new JmapError("invalidProperties", `can't be set on this server: ${bad.join(", ")}`, { properties: bad });
  const props: CalendarProps = {};
  if ("name" in patch || creating) {
    const name = typeof patch.name === "string" ? patch.name.trim() : "";
    if (!name) throw new JmapError("invalidProperties", "name must be a non-empty string", { properties: ["name"] });
    props.displayName = name;
  }
  if ("description" in patch) {
    const d = patch.description;
    if (d != null && typeof d !== "string") throw new JmapError("invalidProperties", "description must be a string or null", { properties: ["description"] });
    props.description = d ? d : null;
  }
  if ("color" in patch && patch.color != null) {
    if (typeof patch.color !== "string" || !/^#[0-9a-f]{6}$/i.test(patch.color)) {
      throw new JmapError("invalidProperties", "color must be #RRGGBB", { properties: ["color"] });
    }
    props.color = patch.color;
  }
  if ("sortOrder" in patch) {
    if (!Number.isInteger(patch.sortOrder) || (patch.sortOrder as number) < 0) {
      throw new JmapError("invalidProperties", "sortOrder must be an unsigned integer", { properties: ["sortOrder"] });
    }
    props.order = patch.sortOrder as number;
  }
  return props;
}

export async function calendarSet(
  args: {
    accountId: string;
    ifInState?: string | null;
    create?: Record<string, Record<string, unknown>> | null;
    update?: Record<string, Record<string, unknown>> | null;
    destroy?: string[] | null;
    onDestroyRemoveEvents?: boolean;
    onSuccessSetIsDefault?: string | null;
  },
  ctx: CalendarCtx,
) {
  checkAccount(args.accountId, ctx);
  const client = makeClient(ctx);
  let cals = await client.listCalendars(true);
  const oldState = state(cals);
  if (args.ifInState != null && args.ifInState !== oldState) throw new JmapError("stateMismatch");
  // CalDAV has no portable way to change which calendar is the default.
  const preferred = defaultCalendar(cals);
  const defaultId = preferred ? encodeId(preferred.href) : null;
  if (args.onSuccessSetIsDefault != null && args.onSuccessSetIsDefault !== defaultId) {
    throw new JmapError("invalidArguments", "the default calendar can't be changed on this server");
  }

  const out = {
    accountId: args.accountId,
    oldState,
    newState: oldState,
    created: null as Record<string, unknown> | null,
    updated: null as Record<string, Record<string, unknown> | null> | null,
    destroyed: null as string[] | null,
    notCreated: null as Record<string, unknown> | null,
    notUpdated: null as Record<string, unknown> | null,
    notDestroyed: null as Record<string, unknown> | null,
  };

  // What the client asked for, to compare with what the server kept.
  const requested = new Map<string, Record<string, unknown>>();
  const createdHref = new Map<string, string>();
  const known = new Set(cals.map((c) => c.href));
  for (const [tempId, raw] of Object.entries(args.create ?? {})) {
    try {
      const props = calendarPropsFrom(raw ?? {}, true);
      const asked = await client.newCalendarHref();
      // Some servers refuse a description in MKCALENDAR (Open-Xchange answers
      // 403); it is set right after instead.
      const { description, ...atCreate } = props;
      await client.makeCalendar(asked, atCreate);
      const href = await createdCalendarHref(client, asked, known, props.displayName!);
      known.add(href);
      if (description) {
        // The calendar is there by now, so a refusal here doesn't undo it: the
        // answer says below that the description wasn't kept.
        await client.updateCalendarProps(href, { description }).catch((e: unknown) => {
          log.warn({ err: (e as Error).message, tempId }, "Calendar/set could not set the description of the new calendar");
        });
      }
      requested.set(encodeId(href), raw ?? {});
      createdHref.set(tempId, href);
      (out.created ??= {})[tempId] = { id: encodeId(href), isDefault: false, myRights: rights(true), ...CALENDAR_FIXED };
    } catch (e) {
      log.warn({ err: (e as Error).message, tempId }, "Calendar/set create failed");
      (out.notCreated ??= {})[tempId] = errorFor(e);
    }
  }

  for (const [id, patch] of Object.entries(args.update ?? {})) {
    try {
      const cal = cals.find((c) => encodeId(c.href) === id);
      if (!cal) {
        (out.notUpdated ??= {})[id] = setError("notFound");
        continue;
      }
      const dav = ctx.provider.caldav;
      const { changes, rest } = shareChangesIn(patch ?? {}, sharesOf("caldav", dav, cal.sharing), shareAccess);
      const props = calendarPropsFrom(rest, false);
      // Before, so that no listing under way is kept, and after, also when it
      // failed: the server may have taken a part of it.
      client.forgetCalendars();
      await writeShares("caldav", dav, client, cal, changes).finally(() => client.forgetCalendars());
      await client.updateCalendarProps(cal.href, props);
      requested.set(id, patch ?? {});
      (out.updated ??= {})[id] = null;
    } catch (e) {
      log.warn({ err: (e as Error).message, id }, "Calendar/set update failed");
      (out.notUpdated ??= {})[id] = errorFor(e);
    }
  }

  for (const id of args.destroy ?? []) {
    try {
      const cal = cals.find((c) => encodeId(c.href) === id);
      if (!cal) {
        (out.notDestroyed ??= {})[id] = setError("notFound");
        continue;
      }
      const events = await client.queryEvents(cal.href);
      if (await client.hasOtherMembers(cal.href, events)) {
        (out.notDestroyed ??= {})[id] = setError("forbidden", "the calendar holds items other than events");
        continue;
      }
      if (!args.onDestroyRemoveEvents && events.length > 0) {
        (out.notDestroyed ??= {})[id] = setError("calendarHasEvent", "the calendar still has events");
        continue;
      }
      await client.deleteCalendar(cal.href);
      (out.destroyed ??= []).push(id);
    } catch (e) {
      log.warn({ err: (e as Error).message, id }, "Calendar/set destroy failed");
      (out.notDestroyed ??= {})[id] = errorFor(e);
    }
  }

  const attempted = Boolean(
    Object.keys(args.create ?? {}).length || Object.keys(args.update ?? {}).length || (args.destroy ?? []).length,
  );
  const succeeded = Boolean(out.created || out.updated || out.destroyed);
  if (attempted) {
    try {
      cals = await client.listCalendars(true);
      out.newState = state(cals);
    } catch (e) {
      if (succeeded) throw e;
    }
  }
  if (succeeded) {
    // A server may accept a property and not keep it (Open-Xchange takes a
    // description or calendar-order with 200 and drops it). RFC 8620 §5.3
    // has the server return such values, so the client shows what is stored.
    const kept = (id: string) => {
      const i = cals.findIndex((c) => encodeId(c.href) === id);
      if (i < 0) return {};
      const now = projectCalendar(cals[i]!, i, cals, ctx.provider.caldav) as Record<string, unknown>;
      const asked = requested.get(id) ?? {};
      return Object.fromEntries(
        [...CALENDAR_WRITABLE].filter((k) => k in asked && JSON.stringify(normalise(k, asked[k])) !== JSON.stringify(normalise(k, now[k]))).map((k) => [k, now[k]]),
      );
    };
    for (const [tempId, href] of createdHref) {
      Object.assign(out.created![tempId] as Record<string, unknown>, kept(encodeId(href)));
    }
    for (const id of Object.keys(out.updated ?? {})) {
      const diff = kept(id);
      if (Object.keys(diff).length) out.updated![id] = diff as never;
    }
  }
  return out;
}

// Where MKCALENDAR really put the calendar. RFC 4791 creates it at the
// request URI, but Open-Xchange files it under a folder id of its own
// (/caldav/Y2Fs.../) and sends no Location. So: the asked href if the server
// lists it, else the one new calendar of that name.
async function createdCalendarHref(client: CalDavClient, asked: string, known: Set<string>, name: string): Promise<string> {
  const now = await client.listCalendars(true);
  if (now.some((c) => c.href === asked)) return asked;
  const fresh = now.filter((c) => !known.has(c.href) && c.displayName === name);
  if (fresh.length === 1) return fresh[0]!.href;
  throw new JmapError("serverFail", "the calendar was created, but the server doesn't list it where it was asked to and it can't be told apart");
}

// Colours compare case-insensitively; an empty description is none.
function normalise(k: string, v: unknown): unknown {
  if (k === "color" && typeof v === "string") return v.toLowerCase();
  if (k === "description" && (v === "" || v === undefined)) return null;
  if (k === "name" && typeof v === "string") return v.trim();
  return v;
}

// -- CalendarEvent/query -----------------------------------------------------------

interface EventFilter {
  inCalendar?: string;
  inCalendars?: string[];
  after?: string;
  before?: string;
  uid?: string;
  text?: string;
  title?: string;
  description?: string;
  location?: string;
  owner?: string;
  attendee?: string;
  operator?: string;
  conditions?: EventFilter[];
}

// Text conditions of the JMAP Calendars filter: case-insensitive substring
// matches on the event (its overrides included); `text` looks in all of them.
const TEXT_KEYS = ["text", "title", "description", "location", "owner", "attendee"] as const;
type TextKey = (typeof TEXT_KEYS)[number];

const FILTER_KEYS = new Set<string>(["inCalendar", "inCalendars", "after", "before", "uid", "operator", "conditions", ...TEXT_KEYS]);

/** A filter reduced to what CalDAV can answer: calendars, a time range, a uid. */
interface EventQueryPlan {
  /** Calendar ids the event must be in; null = any. */
  calendars: Set<string> | null;
  after?: number;
  before?: number;
  uid?: string;
  /** Text conditions; all must match. */
  texts: { key: TextKey; value: string }[];
}

function boundToUtc(value: string, zone: string): number {
  const trimmed = value.trim();
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    return Date.parse(trimmed.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  }
  return localToUtc(trimmed.slice(0, 19), zone);
}

// Answering a filter we can't evaluate with every event is worse than failing:
// Bulwark looks up a series' master with { uid } and edits the first recurring
// event it gets back, which truncated an unrelated series before uid was
// supported here.
//
// What we can evaluate is an AND of calendar, range and uid conditions, in any
// nesting: a condition with several keys is an AND of its keys (RFC 8620
// §5.5), nested ANDs flatten, and an OR is fine as long as it only picks
// calendars - that is how a client sends "this range, in these calendars".
// Anything else (NOT, an OR over ranges or uids) is refused.
function planFilter(f: EventFilter | undefined, zone = "Etc/UTC"): EventQueryPlan {
  const plan: EventQueryPlan = { calendars: null, texts: [] };
  if (f) addToPlan(f, plan, zone);
  return plan;
}

function addToPlan(f: EventFilter, plan: EventQueryPlan, zone: string): void {
  const unknown = Object.keys(f).filter((k) => !FILTER_KEYS.has(k));
  if (unknown.length) throw unsupportedFilter(`unsupported CalendarEvent filter: ${unknown.join(", ")}`);

  if (f.operator !== undefined) {
    const conditions = f.conditions ?? [];
    if (f.operator === "AND") {
      for (const c of conditions) addToPlan(c, plan, zone);
    } else if (f.operator === "OR") {
      const ids = conditions.map(calendarIdsOnly);
      if (ids.some((x) => x === null)) throw unsupportedFilter("only calendar conditions are supported inside OR");
      restrictCalendars(plan, new Set((ids as string[][]).flat()));
    } else {
      throw unsupportedFilter(`unsupported CalendarEvent filter operator: ${String(f.operator)}`);
    }
    return;
  }

  if (f.inCalendar !== undefined) restrictCalendars(plan, new Set([f.inCalendar]));
  if (f.inCalendars !== undefined) restrictCalendars(plan, new Set(f.inCalendars));
  // Several bounds in one AND: the narrowest UTC instant wins.
  if (f.after) {
    const ms = boundToUtc(f.after, zone);
    if (!Number.isNaN(ms) && (plan.after === undefined || ms > plan.after)) plan.after = ms;
  }
  if (f.before) {
    const ms = boundToUtc(f.before, zone);
    if (!Number.isNaN(ms) && (plan.before === undefined || ms < plan.before)) plan.before = ms;
  }
  for (const key of TEXT_KEYS) {
    const value = f[key];
    if (typeof value === "string" && value.trim()) plan.texts.push({ key, value: value.trim().toLowerCase() });
  }
  if (f.uid !== undefined) {
    // Two different uids can't both match; an impossible uid keeps that true.
    plan.uid = plan.uid === undefined || plan.uid === f.uid ? f.uid : "\0no-such-uid";
  }
}

/** The calendar ids a condition names when it names nothing else, else null. */
function calendarIdsOnly(c: EventFilter): string[] | null {
  if (c.operator === "OR") {
    const nested = (c.conditions ?? []).map(calendarIdsOnly);
    return nested.some((x) => x === null) ? null : (nested as string[][]).flat();
  }
  const keys = Object.keys(c);
  if (keys.length === 1 && c.inCalendar !== undefined) return [c.inCalendar];
  if (keys.length === 1 && c.inCalendars !== undefined) return c.inCalendars;
  return null;
}

function restrictCalendars(plan: EventQueryPlan, ids: Set<string>): void {
  plan.calendars = plan.calendars ? new Set([...plan.calendars].filter((id) => ids.has(id))) : ids;
}

/**
 * A resource as an event, or null when it holds none or can't be converted:
 * one broken event must not take the others of its calendar with it.
 */
async function readEvent(data: string, id: string, calendarId: string): Promise<JsEvent | null> {
  try {
    return await icalToEventInSlices(data, id, calendarId);
  } catch (e) {
    log.warn({ err: (e as Error).message, id }, "calendar event can't be converted; left out");
    return null;
  }
}

async function queryAll(ctx: CalendarCtx, filter?: EventFilter, timeZone?: string): Promise<{ ids: string[]; state: string }> {
  const client = makeClient(ctx);
  const cals = await client.listCalendars();
  // Floating after/before are LocalDateTimes in the request's time zone (UTC by default);
  // UTCDate / offset bounds keep their exact instant.
  const zone = timeZone ?? "Etc/UTC";
  const plan = planFilter(filter, zone);
  const wanted = plan.calendars;
  const range = { after: plan.after, before: plan.before };
  const targets = cals.filter((c) => !wanted || wanted.has(encodeId(c.href)));
  const perCal = await mapWithConcurrency(targets, 4, async (c) => {
    let hrefs = await client.queryEvents(c.href, range);
    // CalDAV has a UID prop-filter, but servers are free to ignore text
    // matches (mailbox.org does), so match on the bodies instead; they mostly
    // come from the body cache.
    // Text is matched the same way, CalDAV text-match being optional too.
    if (plan.uid !== undefined || plan.texts.length) {
      const res = await client.multiGetEvents(c.href, hrefs);
      hrefs = [];
      for (const r of res) {
        if (!r.data) continue;
        const ev = await readEvent(r.data, encodeId(`${c.href}\n${r.href}`), encodeId(c.href));
        if (ev && (plan.uid === undefined || ev.uid === plan.uid) && plan.texts.every((t) => matchesText(ev, t.key, t.value))) hrefs.push(r.href);
      }
    }
    return hrefs.map((h) => encodeId(`${c.href}\n${h}`));
  });
  return { ids: perCal.flat(), state: eventState(cals) };
}

/** The strings a text condition looks at, from the event and its overrides. */
function textFields(ev: JsEvent, key: TextKey): string[] {
  const versions: Record<string, unknown>[] = [ev, ...Object.values((ev.recurrenceOverrides ?? {}) as Record<string, Record<string, unknown>>)];
  const out: string[] = [];
  for (const v of versions) {
    if (key === "owner" || key === "attendee" || key === "text") {
      for (const p of peopleOf(v.participants)) {
        if (key === "text" || p[key]) out.push(p.name, p.email);
      }
    }
    if (key === "title" || key === "text") out.push(String(v.title ?? ""));
    if (key === "description" || key === "text") out.push(String(v.description ?? ""));
    if (key === "location" || key === "text") {
      for (const l of Object.values((v.locations ?? {}) as Record<string, { name?: string }>)) out.push(l?.name ?? "");
    }
  }
  return out;
}

function matchesText(ev: JsEvent, key: TextKey, needle: string): boolean {
  return textFields(ev, key).some((s) => s.toLowerCase().includes(needle));
}

export async function calendarEventQuery(
  args: { accountId: string; filter?: EventFilter; position?: number; anchor?: string; anchorOffset?: number; limit?: number; timeZone?: string },
  ctx: CalendarCtx,
) {
  checkAccount(args.accountId, ctx);
  planFilter(args.filter); // refuse what we can't evaluate before any CalDAV call
  // We don't implement `sort`: ids come back in server order, and Bulwark
  // sorts the expanded occurrences itself anyway.
  const { ids, state: s } = await queryAll(ctx, args.filter, args.timeZone);
  const position = resolveQueryStart(ids, args);
  const limit = args.limit && args.limit > 0 ? args.limit : ids.length;
  return {
    accountId: args.accountId,
    queryState: s,
    canCalculateChanges: false,
    position,
    total: ids.length,
    ids: ids.slice(position, position + limit),
  };
}

// -- CalendarEvent/get -------------------------------------------------------------

export async function calendarEventGet(args: { accountId: string; ids?: string[] | null }, ctx: CalendarCtx) {
  checkAccount(args.accountId, ctx);
  const client = makeClient(ctx);
  const cals = await client.listCalendars();
  const ids = args.ids ?? (await queryAll(ctx)).ids;

  const byCal = new Map<string, Map<string, string>>(); // calHref -> href -> id
  const notFound: string[] = [];
  for (const id of ids) {
    const parts = splitEventId(id);
    if (!parts || !cals.some((c) => c.href === parts.calHref) || !isEventHref(client, parts)) {
      notFound.push(id);
      continue;
    }
    if (!byCal.has(parts.calHref)) byCal.set(parts.calHref, new Map());
    byCal.get(parts.calHref)!.set(parts.href, id);
  }

  const list: JsEvent[] = [];
  await mapWithConcurrency([...byCal], 4, async ([calHref, hrefs]) => {
    const found = new Set<string>();
    for (const r of await client.multiGetEvents(calHref, [...hrefs.keys()])) {
      const id = hrefs.get(r.href);
      if (!id) continue;
      if (!r.data) {
        found.add(r.href);
        continue;
      }
      const ev = await readEvent(r.data, id, encodeId(calHref));
      if (ev) {
        list.push(withBothForms(ev));
        found.add(r.href);
      }
    }
    for (const [href, id] of hrefs) if (!found.has(href)) notFound.push(id);
  });
  return { accountId: args.accountId, state: served(ctx.account, eventState(cals)), list, notFound };
}

// -- CalendarEvent/set -------------------------------------------------------------

type SetError = ReturnType<typeof setError>;

// Per-item failures go back in notCreated / notUpdated / notDestroyed inside a
// 200 response, so the request log never shows them. Log them here, with the
// property names the client sent, since the browser is the only other place
// they surface.
function itemFailed(op: string, id: string, e: unknown, props?: string[]): SetError {
  const err = errorFor(e);
  // Addresses are personal data, as in the log of what was sent.
  const said = err.description === undefined ? {} : { description: withoutAddresses(err.description) };
  const reason = err.reason && { reason: err.reason.code };
  log.warn({ op, id, ...err, ...said, ...reason, ...(props ? { props } : {}) }, "CalendarEvent/set item failed");
  return err;
}

// Server-set or derived properties; a client sending them back is ignored
// rather than rejected.
const EVENT_READ_ONLY = new Set(["id", "uid", "@type", "created", "updated", "utcStart", "utcEnd", "baseEventId", "isOrigin", "isDraft"]);

// An event id names a resource directly inside its calendar; anything else
// (the calendar itself, something below or beside it) is not an event.
export function isMember(parts: { calHref: string; href: string }): boolean {
  const cal = `${withoutTrailingSlashes(normalizeHref(parts.calHref))}/`;
  const href = normalizeHref(parts.href);
  if (!href.startsWith(cal)) return false;
  const rest = href.slice(cal.length);
  return rest.length > 0 && !rest.includes("/");
}

// isMember on a decoded path, plus the CardDAV rules for an href that leaves
// the server's origin or names `.` / `..` in any encoding: the URL parser
// resolves those before the request goes out, so `<calendar>/.` would reach
// the calendar itself and `<calendar>/..` the calendar home.
function isEventHref(client: CalDavClient, parts: { calHref: string; href: string }): boolean {
  return isMember(parts) && client.isInBook(parts.calHref, parts.href);
}

// What answering an invitation changes on a participant. An update that
// differs from the stored event in nothing else, wherever it says so (a patch
// path, a whole participants object, an occurrence's override), is a reply.
const REPLY_FIELDS = new Set(["participationStatus", "expectReply", "scheduleUpdated", "scheduleSequence"]);

function withoutReplyFields(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutReplyFields);
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v).sort()) if (!REPLY_FIELDS.has(k)) out[k] = withoutReplyFields((v as Record<string, unknown>)[k]);
  return out;
}

// A first answer adds an override. Compare it with the series at the
// occurrence's own start, even when the answer spells out all participants.
function expanded(base: JsEvent, key: string, patch: Record<string, unknown> | undefined): JsEvent {
  if (patch?.excluded) return patch;
  const day = { ...base, start: key };
  if (!patch) return day;
  const changed = structuredClone(day);
  applyPatch(changed, patch);
  return changed;
}

function isReply(before: JsEvent, after: JsEvent): boolean {
  const was = (before.recurrenceOverrides ?? {}) as Record<string, Record<string, unknown>>;
  const now = (after.recurrenceOverrides ?? {}) as Record<string, Record<string, unknown>>;
  const a = { ...before, recurrenceOverrides: null };
  const b = { ...after, recurrenceOverrides: null };
  const compare = (ev: JsEvent) => JSON.stringify(withoutReplyFields(ev));
  if (compare(a) !== compare(b)) return false;
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    const left = was[key], right = now[key];
    // The series is the same but for the answers, so a date that was changed
    // in the same way still is. Building each one would take seconds for an
    // event with many guests and dates, with everybody else waiting.
    if (left && right && JSON.stringify(left) === JSON.stringify(right)) continue;
    // An empty patch adds a date (RDATE). Answering it keeps the date,
    // but adding or removing the date itself changes the series.
    if ((!left || !right) && !Object.keys(left ?? right ?? {}).length) return false;
    if (compare(expanded(a, key, left)) !== compare(expanded(b, key, right))) return false;
  }
  return true;
}

// Writes of one event take turns, so that a change made in two tabs is told
// once: the second finds it saved. New events of an account do as well, as a
// client that gave up waiting may try again under another UID.
const eventTurn = accountTurns<string>();

/**
 * Invitations read from mails lately, by account and UID: SEQUENCE and time of
 * the organizer's version, which a client may leave out when it adds one.
 */
const readInvitations = new Map<string, { says: string; sequence: number; updated: string | null }[]>();
const MAX_READ_INVITATIONS = 1000;
/** Versions kept of one UID. */
const MAX_READ_VERSIONS = 10;

const hash = (...parts: unknown[]) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
/**
 * What tells the invitation a client adds from another one with its UID. The
 * user's own addresses are left out: one who was invited through a list, or
 * got it forwarded, is added as a guest on the way.
 */
const saysOf = (ev: JsEvent, ctx: { account: AccountRow; store: Store }): Promise<string> => inSlices(saysSteps(ev, ctx));

function* saysSteps(ev: JsEvent, ctx: { account: AccountRow; store: Store }): Steps<string> {
  const isMine = senderTest(ctx);
  const others: string[] = [];
  for (const [i, p] of everybody(ev).entries()) {
    if (i % 200 === 199) yield;
    if (!isMine(p.email)) others.push(p.email.toLowerCase());
  }
  yield;
  return hash(organizerOf(ev)?.email.toLowerCase(), String(ev.title ?? ""), String(ev.start ?? "").slice(0, 19), [...new Set(others)].sort());
}

async function rememberInvitation(ev: JsEvent, ctx: { account: AccountRow; store: Store }): Promise<void> {
  if (ev.method !== "request" || typeof ev.uid !== "string" || typeof ev.recurrenceId === "string" || !(await inTurn(() => organizerOf(ev)))) return;
  const sequence = Number(ev.sequence) || 0;
  if (sequence < 0 || sequence > MAX_SEQUENCE) return;
  const key = hash(ctx.account.id, ev.uid);
  const says = await saysOf(ev, ctx);
  const versions = readInvitations.get(key) ?? [];
  readInvitations.delete(key);
  readInvitations.set(key, [...versions, { says, sequence, updated: (ev.updated as string | null) ?? null }].slice(-MAX_READ_VERSIONS));
  for (const k of readInvitations.keys()) {
    if (readInvitations.size <= MAX_READ_INVITATIONS) break;
    readInvitations.delete(k);
  }
}

/**
 * The version of an invitation that is added: that of the mail it was read
 * from. When several mails say the same, the lowest, so that none of them can
 * make the organizer's next version look old.
 */
async function versionRead(ev: JsEvent, ctx: { account: AccountRow; store: Store }): Promise<{ sequence: number; updated: string | null } | null> {
  const says = await saysOf(ev, ctx);
  const versions = (readInvitations.get(hash(ctx.account.id, ev.uid)) ?? []).filter((v) => v.says === says);
  versions.sort((a, b) => a.sequence - b.sequence || (a.updated ?? "").localeCompare(b.updated ?? ""));
  const lowest = versions[0];
  return lowest ? { sequence: lowest.sequence, updated: lowest.updated } : null;
}

// Webmail releases up to 1.26.1, from before the proxy sent invitations, say
// why a change is refused and offer to save it without them in one place: the
// event editor, for a new event and for one that doesn't repeat. For a drag,
// an answer, a series or a deletion they show a general error and no way on,
// so there the change is saved whoever can't be told, as it was before.
//
// What tells the editor apart is what it sends: a new event as "new-event"
// (one that is added from a mail is "new-0"), and a change with all the fields
// it shows, where a drag sends only the times.
const isEditorCreate = (cid: string) => cid === "new-event";
const isEditorPatch = (patch: object) => ["title", "start", "duration", "calendarIds"].every((key) => key in patch);

const ruleOf = (ev: Record<string, unknown>) => (ev.recurrenceRule ?? null) as { until?: unknown } | null;

/**
 * "This and all following" is two requests: the series is ended, and the rest
 * created as a new event, which may no longer repeat. Refused, the second
 * would have the first undone. By account, until when the next new event is
 * taken for that rest.
 */
const endedSeries = new Map<number, number>();
const REST_FOLLOWS_MS = 60_000;

/** Sending for one CalendarEvent/set, against the calendar server's own scheduling. */
class Scheduling {
  private readonly servers = new Map<string, Promise<boolean | null>>();
  private aliases: Promise<string[] | null> | undefined;
  private readonly sender: InvitationSender;

  constructor(
    private readonly client: CalDavClient,
    private readonly ctx: CalendarCtx,
    /** sendSchedulingMessages */
    private readonly asked: boolean,
  ) {
    this.sender = ctx.provider.caldav?.invitations ?? "auto";
  }

  /** The user's addresses on the calendar server, null when it doesn't answer. */
  private addresses(): Promise<string[] | null> {
    return (this.aliases ??= this.client.calendarUserAddresses().catch(() => null));
  }

  private isSender(email: string): boolean {
    return !!this.ctx.store && senderTest({ account: this.ctx.account, store: this.ctx.store })(email);
  }

  /** Whether `email` is one of the user's, for sending or on the calendar server. */
  async isOwn(email: string): Promise<boolean> {
    return this.isSender(email) || this.isAlias(email);
  }

  /** Those of `people` who are the user, in lower case. */
  async ownAmong(people: Person[]): Promise<Set<string>> {
    const aliases = new Set(((await this.addresses()) ?? []).map(mailboxKey));
    const isSender = this.ctx.store ? senderTest({ account: this.ctx.account, store: this.ctx.store }) : () => false;
    return inSlices((function* () {
      const own = new Set<string>();
      for (const [i, p] of people.entries()) {
        if (i % 200 === 199) yield;
        if (isSender(p.email) || aliases.has(mailboxKey(p.email))) own.add(p.email.toLowerCase());
      }
      return own;
    })());
  }

  async isAlias(email: string): Promise<boolean> {
    return ((await this.addresses()) ?? []).some((a) => sameMailbox(a, email));
  }

  /**
   * Somebody else organizes `ev`, whose SEQUENCE and DTSTAMP it carries. The
   * user needn't be among its guests: they may be invited through a list.
   */
  async isGuestCopy(ev: JsEvent): Promise<boolean> {
    const organizer = organizerOf(ev);
    if (!organizer || !this.ctx.store || this.isSender(organizer.email)) return false;
    return (await this.addresses()) !== null && !(await this.isAlias(organizer.email));
  }

  /** Whether the server says that it sends the messages of this calendar's events itself (RFC 6638); null when it doesn't answer that. */
  private announces(calHref: string): Promise<boolean | null> {
    let answer = this.servers.get(calHref);
    if (!answer) {
      answer = this.client.schedulesItself(calHref).catch((e: unknown) => {
        log.warn({ err: (e as Error).message }, "the calendar server didn't say whether it sends invitations itself");
        return null;
      });
      this.servers.set(calHref, answer);
    }
    return answer;
  }

  /**
   * What the proxy has to send for a change, and whether others should have
   * heard of it but it isn't known who writes to them (`unknown`).
   *
   * People stored with SCHEDULE-AGENT=CLIENT are always the proxy's, as a
   * server leaves them out (RFC 6638 §7.1). For the others it depends on who
   * is to send (InvitationSender) and on what the server says:
   * - It sends itself: they are the server's.
   * - It doesn't: they are the proxy's. When the operator says that the server
   *   sends all the same, only the organizer is, since such servers send
   *   invitations but no answers.
   * - It doesn't answer: a change is refused, or with `proxy`, where new
   *   people are stored as CLIENT, or when it `mayNotRefuse`, goes on without
   *   them.
   */
  async plan(calHref: string, before: StoredEvent | null, after: StoredEvent | null, sequence: number, mayNotRefuse = false): Promise<Plan & { unknown: boolean }> {
    if ([before, after].every((e) => !e || everybody(e.event).length === 0)) return { ...NO_PLAN, unknown: false };
    const announced = await this.announces(calHref);
    const { store, account } = this.ctx;
    if (!store) throw new JmapError("forbidden", "invitations can't be sent for this account");
    const planOf = (ours: (p: Person) => boolean) => planFor(before, after, sequence, { store, account }, { ours, isAlias: (email) => this.isAlias(email) });
    const isStored = (p: Person) => p.agent === "client";
    if (announced === true) return { ...(await planOf(isStored)), unknown: false };
    const otherwise = await planOf((p) => isStored(p) || this.sender !== "server" || p.owner);
    if (announced === false) return { ...otherwise, unknown: false };
    const certain = await planOf(isStored);
    const people = (plan: Plan, all: boolean) => plan.messages.filter((m) => all || !m.courtesy).reduce((n, m) => n + m.to.length, 0);
    if (!mayNotRefuse && this.sender !== "proxy" && people(otherwise, false) > people(certain, false)) throw new JmapError("forbidden", UNKNOWN_SENDER.description, { reason: { code: UNKNOWN_SENDER.code } });
    return { ...certain, unknown: people(otherwise, true) > people(certain, true) };
  }

  /**
   * Whether the organizer's copy can be saved without the calendar server
   * writing to the guests: it does no scheduling, or leaves all of them to
   * the proxy. One that sends without saying so may do it at any change.
   */
  async savesQuietly(calHref: string, ev: JsEvent): Promise<boolean> {
    if (everybody(ev).every((p) => p.owner || p.agent === "client" || p.agent === "none")) return true;
    const announced = await this.announces(calHref);
    if (announced === null) throw new JmapError("serverFail", UNKNOWN_SENDER.description);
    return !announced && this.sender !== "server";
  }

  /**
   * RFC 6638 §7.1: SCHEDULE-AGENT says who sends the messages. It is on the
   * guests of the user's own meetings and on the organizer of others'. Where
   * the server does no scheduling, that is this proxy, so CLIENT is stored: a
   * server the calendar moves to must not send them once more. Anywhere else
   * people stay as they are stored (`before`), whatever the client writes, as
   * a server takes a change from SERVER to CLIENT for a cancellation; there
   * only new people can become the proxy's.
   */
  async nameAgent(calHref: string, ev: JsEvent, before: JsEvent | null, guestCopy: boolean): Promise<void> {
    if (everybody(ev).length === 0) return;
    const announced = await this.announces(calHref);
    // See plan for who sends answers.
    const allOurs = announced === false && (this.sender !== "server" || guestCopy);
    const wasDays = (before?.recurrenceOverrides ?? {}) as Record<string, JsEvent>;
    const keyOf = (p: { email?: unknown; calendarAddress?: unknown }) => String(p.email || p.calendarAddress || "").toLowerCase();
    const agents = (list: unknown) => new Map(peopleOf(list).map((p) => [keyOf(p), p.agent]));
    const main = agents(before?.participants);
    const days = (ev.recurrenceOverrides ?? {}) as Record<string, JsEvent>;
    const setAgent = (p: Record<string, unknown>, stored: Map<string, string | null>) => {
      const roles = (p.roles ?? {}) as Record<string, boolean>;
      const email = keyOf(p);
      if (stored.get(email) === "none") p.scheduleAgent = "none";
      if (p.scheduleAgent === "none") return;
      const isNew = !stored.has(email);
      if (guestCopy ? !roles.owner : roles.owner) {
        if (announced !== null) delete p.scheduleAgent;
      } else if (allOurs || (isNew ? this.sender === "proxy" : stored.get(email) === "client")) p.scheduleAgent = "client";
      else if (p.scheduleAgent === "client" && (!isNew || this.sender === "server")) delete p.scheduleAgent;
    };
    for (const [key, item] of [["", ev] as const, ...Object.entries(days)]) {
      if (!item || typeof item !== "object") continue;
      const prior = key ? wasDays[key] : undefined;
      const stored = prior && "participants" in prior ? agents(prior.participants) : main;
      for (const p of Object.values((item.participants ?? {}) as Record<string, Record<string, unknown> | null>)) {
        if (p && typeof p === "object") setAgent(p, stored);
      }
      if (!key) continue;
      for (const [path, val] of Object.entries(item)) {
        if (/^participants\/[^/]+$/.test(path) && val && typeof val === "object") {
          setAgent(val as Record<string, unknown>, stored);
        } else if (/^participants\/[^/]+\/scheduleAgent$/.test(path)) {
          const id = path.split("/")[1]!;
          const base = ((item.participants as Record<string, Record<string, unknown> | undefined> | undefined)?.[id] ??
            (ev.participants as Record<string, Record<string, unknown> | undefined> | undefined)?.[id]) as Record<string, unknown> | undefined;
          if (!base) continue;
          const copy = { ...base, scheduleAgent: val };
          setAgent(copy, stored);
          if (copy.scheduleAgent === undefined) delete item[path];
          else item[path] = copy.scheduleAgent;
        }
      }
    }
  }

  /**
   * Tells the people a change concerns, when the client asked for it, before
   * it is saved by `save`. `before` and `after` as for planFor. Taking an
   * event out of one's own calendar never fails for want of telling somebody,
   * and with `savesAnyway` nothing does. Returns who didn't hear of the change
   * and why, null when nobody missed out.
   */
  async tell(
    cal: CalendarInfo,
    uid: string,
    change: { before: StoredEvent | null; after: StoredEvent | null; sequence: number },
    save: () => Promise<void>,
    { seen = new Map<string, number>(), savesAnyway = false }: { seen?: Map<string, number>; savesAnyway?: boolean } = {},
  ): Promise<Reason[] | null> {
    const { before, after } = change;
    const { store, pool, account } = this.ctx;
    const delivery: Delivery = { create: before === null, seen, raws: [], told: [], notTold: [], savesAnyway };
    let plan: Plan & { unknown: boolean } = { ...NO_PLAN, unknown: false };
    try {
      if (this.asked) plan = await this.plan(cal.href, before, after, change.sequence, savesAnyway);
    } catch (e) {
      if ((after !== null && !savesAnyway) || !(e instanceof JmapError)) throw e;
      delivery.notTold.push(reasonOf(e));
      if (savesAnyway) log.warn({ err: withoutAddresses(e.message) }, "an event is changed without telling anybody");
    }
    if (plan.messages.length > 0 && !canWriteContent(cal.privileges)) {
      throw new JmapError("invalidProperties", "this calendar can only be read", { properties: ["calendarIds"] });
    }
    const ctx = { ...this.ctx, store, pool } as SchedulingCtx;
    try {
      await deliver(plan.messages, uid, ctx, delivery);
      try {
        await save();
      } catch (e) {
        if (delivery.told.length === 0) throw e;
        const err = errorFor(e);
        throw new JmapError(err.type, `the message about this change went out, but the change wasn't saved: ${err.description ?? err.type}`, { reason: { code: "notSaved", told: [...new Set(delivery.told)] } });
      }
      store?.invitationSaved(account.id, uid);
      if (after === null) store?.dropInvitedGuests(account.id, uid);
      else for (const m of plan.messages) if (m.off.length) store?.dropInvitedGuests(account.id, uid, m.off);
    } finally {
      if (delivery.raws.length) await fileInSent(delivery.raws, ctx);
    }
    const notes: Reason[] = [
      ...delivery.notTold,
      ...(plan.unknown ? [UNKNOWN_SENDER] : []),
      ...(plan.over ? [{ code: "over" as const, description: "the meeting is over, so nobody was written to" }] : []),
      ...(plan.untold.length ? [{ code: "notInvited" as const, emails: plan.untold, description: `no cancellation went to ${listed(plan.untold)}, who got no invitation from here` }] : []),
      ...(plan.unreachable.length ? [{ code: "noAddress" as const, emails: plan.unreachable, description: `${listed(plan.unreachable)} can't be written to without an email address` }] : []),
    ];
    return notes.length ? mergeReasons(notes) : null;
  }

  /**
   * As earlierTry. Without being asked to send, for the user who saves a
   * meeting without invitations after some may have gone out: the calendar has
   * to hold the meeting the guests have.
   */
  async earlierTry(calHref: string, after: StoredEvent): Promise<ReturnType<typeof earlierTry>> {
    const { store, account } = this.ctx;
    if (!store) return null;
    const { messages } = await this.plan(calHref, null, after, Number(after.event.sequence) || 0);
    return earlierTry(messages, { store, account });
  }
}

const UNKNOWN_SENDER: Reason = { code: "unknownSender", description: "the calendar server didn't say whether it sends invitations itself, so none were sent" };
const NO_PLAN: Plan = { messages: [], untold: [], unreachable: [], over: false };

// Kept nowhere: the organizer is the participant with the owner role.
const ORGANIZER_COPIES = new Set(["organizerCalendarAddress", "replyTo"]);

export async function calendarEventSet(
  args: {
    accountId: string;
    /** Tell the people of the events about the changes. */
    sendSchedulingMessages?: boolean;
    ifInState?: string | null;
    create?: Record<string, JsEvent> | null;
    update?: Record<string, Record<string, unknown>> | null;
    destroy?: string[] | null;
  },
  ctx: CalendarCtx,
) {
  checkAccount(args.accountId, ctx);
  const client = makeClient(ctx);
  const cals = await client.listCalendars(true);
  const oldState = eventState(cals);
  if (args.ifInState != null && args.ifInState !== oldState) throw new JmapError("stateMismatch", "ifInState does not match");

  const created: Record<string, { id: string; uid: string }> = {};
  const notCreated: Record<string, SetError> = {};
  const updated: Record<string, null> = {};
  const notUpdated: Record<string, SetError> = {};
  const destroyed: string[] = [];
  const notDestroyed: Record<string, SetError> = {};
  const calById = new Map(cals.map((c) => [encodeId(c.href), c]));
  const scheduling = new Scheduling(client, ctx, args.sendSchedulingMessages === true);
  // For the messages, both sides of a change are read from the files.
  const asStored = async (ics: string, ev: JsEvent, needed = args.sendSchedulingMessages) => (needed && (await icalToEventInSlices(ics, "", ""))) || ev;
  // What people who should have heard of a change didn't, and why.
  const notTold: Record<string, Reason[]> = {};
  const note = (id: string, why: Reason[] | null) => {
    if (why !== null) notTold[id] = why;
  };
  const isOldClient = ctx.explainsRefusals === false;
  const turn = <T>(event: string, run: () => Promise<T>) => eventTurn(`${ctx.account.id}\n${event}`, run);

  for (const [cid, ev] of Object.entries(args.create ?? {})) {
    try {
      const wanted = Object.keys((ev.calendarIds ?? {}) as Record<string, boolean>);
      const cal = wanted.length ? calById.get(wanted[0]!) : defaultCalendar(cals);
      if (!cal) throw new JmapError("invalidProperties", "unknown calendar in calendarIds");
      // An imported invitation keeps the organizer's SEQUENCE and its CREATED.
      const event: JsEvent = {
        ...structuredClone(ev),
        uid: typeof ev.uid === "string" && ev.uid ? ev.uid : crypto.randomUUID(),
        sequence: Number(ev.sequence) || 0,
        created: typeof ev.created === "string" && !Number.isNaN(Date.parse(ev.created)) ? ev.created : new Date().toISOString(),
      };
      takeEitherForm(event, null);
      let savesAnyway = isOldClient;
      if (isOldClient && isEditorCreate(cid)) {
        savesAnyway = (endedSeries.get(ctx.account.id) ?? 0) > Date.now();
        endedSeries.delete(ctx.account.id);
      }
      const guestCopy = await scheduling.isGuestCopy(event);
      if (guestCopy && ev.sequence === undefined && ctx.store) Object.assign(event, await versionRead(event, { account: ctx.account, store: ctx.store }));
      // Guests who were told that a meeting is off take an invitation with its UID only when it is newer.
      const off = guestCopy ? null : ctx.store?.cancelledSequence(ctx.account.id, String(event.uid)) ?? null;
      if (off !== null && off >= Number(event.sequence)) event.sequence = off + 1;
      await scheduling.nameAgent(cal.href, event, null, guestCopy);
      // An earlier try is looked for also when the user now saves without sending.
      const people = everybody(event).length > 0;
      const mayBeSent = people && (args.sendSchedulingMessages || !!ctx.store?.hasUnsavedInvitations(ctx.account.id));
      const write = async () => {
        const ics = await eventToIcalInSlices(event, undefined, { keepStamp: guestCopy });
        return { ics, event: await asStored(ics, event, mayBeSent) };
      };
      const add = async () => {
        let after = await write();
        // The resource name only has to be unique in the collection; the UID is,
        // and keeping to a safe character set spares us URL-encoding questions.
        const hrefOf = (uid: string) => `${withoutTrailingSlashes(cal.href)}/${uid.replace(/[^\w.@-]/g, "_")}.ics`;
        const isThere = async (uid: string) => (await client.fetchEvents(cal.href, [hrefOf(uid)])).length > 0;
        const earlier = !mayBeSent ? null
          : args.sendSchedulingMessages && !savesAnyway ? await scheduling.earlierTry(cal.href, after)
          : await scheduling.earlierTry(cal.href, after).catch(() => null);
        if (earlier?.uid && (args.sendSchedulingMessages || !earlier.saved) && (await isThere(earlier.uid))) {
          created[cid] = { id: encodeId(`${cal.href}\n${hrefOf(earlier.uid)}`), uid: earlier.uid };
          return;
        }
        // Saved and deleted since: this is a new event. Never saved: this is that one.
        if (earlier && !earlier.saved && earlier.uid !== event.uid) {
          event.uid = earlier.uid;
          after = await write();
        }
        const uid = String(event.uid);
        const href = hrefOf(uid);
        // Nobody is told of an event that can't be added.
        if (args.sendSchedulingMessages && (await isThere(uid))) throw new CardDavConflict(href);
        const change = { before: null, after, sequence: Number(event.sequence) };
        const missed = await scheduling.tell(cal, uid, change, async () => {
          await client.putEvent(href, after.ics, undefined, { noReply: !args.sendSchedulingMessages && people });
        }, { seen: earlier?.seen, savesAnyway });
        note(cid, missed);
        created[cid] = { id: encodeId(`${cal.href}\n${href}`), uid };
      };
      await (people ? turn("new", add) : add());
    } catch (e) {
      notCreated[cid] = itemFailed("create", cid, e, Object.keys(ev));
    }
  }

  for (const [id, patch] of Object.entries(args.update ?? {})) {
    const parts = splitEventId(id);
    // Ids we didn't mint include Bulwark's synthetic-id probe; answering
    // invalidProperties (not notFound) tells it we don't take synthetic
    // occurrence ids, so it keeps expanding series itself. Not logged: the
    // probe runs on every calendar load.
    if (!parts) {
      notUpdated[id] = setError("invalidProperties", "not an event id");
      continue;
    }
    try {
      const calId = encodeId(parts.calHref);
      if (!calById.has(calId) || !isEventHref(client, parts)) throw new JmapError("notFound", "no such event");
      await turn(parts.href, async () => {
        let [res] = await client.fetchEvents(parts.calHref, [parts.href]);
        if (res && !res.data) throw new JmapError("tooLarge", "the event is too large to be changed");
        if (res && !res.etag) res = (await client.currentEvent(parts.href)) ?? res;
        const current = res && (await icalToEventInSlices(res.data, id, calId));
        if (!res || !current) throw new JmapError("notFound", "no such event");
        if ((await componentsInSlices(res.data)).some((c) => c.children.some((v) =>
          v.type === "VEVENT" && v.props.some((p) => p.name === "RECURRENCE-ID" && /^THISAND(?:FUTURE|PRIOR)$/i.test(p.params.RANGE?.[0] ?? ""))))) {
          throw new JmapError("forbidden", "Edit this series in a calendar that supports this and future dates");
        }

        const p = Object.fromEntries(Object.entries(patch).filter(([k]) => !EVENT_READ_ONLY.has(k.split("/")[0]!) && !ORGANIZER_COPIES.has(k.split("/")[0]!)));
        // Compared after patching, so a path like "calendarIds/<id>" is caught too.
        const calendarIdsBefore = JSON.stringify(current.calendarIds);
        const before = structuredClone(current);
        applyPatch(current, sayingRequired(p));
        takeEitherForm(current, before);
        if (JSON.stringify(current.calendarIds) !== calendarIdsBefore) {
          throw new JmapError("invalidProperties", "moving events between calendars is not supported", { properties: ["calendarIds"] });
        }
        // A change of the event bumps SEQUENCE past the highest one stored
        // (writing an override back below its own is rejected with 412). A
        // reply alone does not: SEQUENCE belongs to the organizer (RFC 5546
        // §2.1.4), and an attendee's PARTSTAT change must leave it as it is, like
        // anything else a guest changes in their own copy.
        const guestCopy = await scheduling.isGuestCopy(before);
        const reply = current.sequence === before.sequence && (guestCopy || isReply(before, current));
        if (!("sequence" in p) && !reply) {
          current.sequence = Math.max(Number(current.sequence) || 0, await highestSequenceInSlices(res.data)) + 1;
        }
        // A changed day given with the SEQUENCE it had goes up with the event.
        if (!reply) {
          for (const o of Object.values((current.recurrenceOverrides ?? {}) as Record<string, Record<string, unknown>>)) {
            if ("sequence" in o) o.sequence = Math.max(Number(o.sequence) || 0, Number(current.sequence) || 0);
          }
        }
        await scheduling.nameAgent(parts.calHref, current, before, guestCopy);
        const ics = await eventToIcalInSlices(current, res.data, { keepSequence: reply, keepStamp: guestCopy });
        const change = {
          before: { ics: res.data, event: before },
          after: { ics, event: await asStored(ics, current) },
          sequence: Number(current.sequence) || 0,
        };
        const repeats = ruleOf(before) !== null || typeof before.recurrenceId === "string";
        const savesAnyway = isOldClient && (repeats || !isEditorPatch(patch));
        const hasPeople = everybody(before).length > 0 || everybody(current).length > 0;
        note(id, await scheduling.tell(calById.get(calId)!, String(before.uid), change, async () => {
          // Without an etag there is nothing to make the write conditional on;
          // If-None-Match: * would refuse it, since the resource exists.
          await client.putEvent(parts.href, ics, res.etag, { overwrite: true, noReply: !args.sendSchedulingMessages && hasPeople });
        }, { savesAnyway }));
        if (isOldClient && ruleOf(before) && ruleOf(patch)?.until) endedSeries.set(ctx.account.id, Date.now() + REST_FOLLOWS_MS);
        updated[id] = null;
      });
    } catch (e) {
      notUpdated[id] = itemFailed("update", id, e, Object.keys(patch));
    }
  }

  for (const id of args.destroy ?? []) {
    try {
      const parts = splitEventId(id);
      if (!parts || !calById.has(encodeId(parts.calHref)) || !isEventHref(client, parts)) throw new JmapError("notFound", "no such event");
      await turn(parts.href, async () => {
        const file = normalizeHref(parts.href).split("/").pop()!.replace(/\.ics$/, "");
        let [res] = await client.fetchEvents(parts.calHref, [parts.href]);
        if (!res) throw new JmapError("notFound", "no such event");
        if (!res.data) throw new JmapError("tooLarge", "the event is too large to be changed");
        if (!res.etag) res = (await client.currentEvent(parts.href)) ?? res;
        const rows = (await componentsInSlices(res.data)).flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
        if (rows.length === 0) throw new JmapError("notFound", "no such event");
        if (rows.length > 1 && rows.every((v) => v.props.some((p) => p.name === "RECURRENCE-ID"))) {
          throw new JmapError("forbidden", "This file contains several separate invitations. Remove the date in a calendar that shows them all.");
        }
        const event = args.sendSchedulingMessages && (await readEvent(res.data, id, encodeId(parts.calHref)));
        const hasPeople = /^(?:ORGANIZER|ATTENDEE)[;:]/im.test(res.data);
        const remove = () => client.deleteEvent(parts.href, res.etag, { noReply: !args.sendSchedulingMessages && hasPeople });
        if (event) {
          const sequence = (await highestSequenceInSlices(res.data)) + 1;
          note(id, await scheduling.tell(calById.get(encodeId(parts.calHref))!, String(event.uid), { before: { ics: res.data, event }, after: null, sequence }, remove, { savesAnyway: isOldClient }));
        } else await remove();
        ctx.store?.dropInvitedGuests(ctx.account.id, file);
      });
      destroyed.push(id);
    } catch (e) {
      notDestroyed[id] = itemFailed("destroy", id, e);
    }
  }

  const orNull = <T extends object>(o: T) => (Object.keys(o).length ? o : null);
  const attempted = Boolean(
    Object.keys(args.create ?? {}).length || Object.keys(args.update ?? {}).length || (args.destroy ?? []).length,
  );
  const succeeded = Boolean(Object.keys(created).length || Object.keys(updated).length || destroyed.length);
  let newState = oldState;
  if (attempted) {
    try {
      newState = served(ctx.account, eventState(await client.listCalendars(true)));
    } catch (e) {
      if (succeeded) throw e;
    }
  }
  return {
    accountId: args.accountId,
    oldState,
    newState,
    created: orNull(created),
    updated: orNull(updated),
    destroyed: destroyed.length ? destroyed : null,
    notCreated: orNull(notCreated),
    notUpdated: orNull(notUpdated),
    notDestroyed: orNull(notDestroyed),
    // Not in JMAP: changes that are saved although somebody couldn't be told,
    // with the reasons. A refused one has its reason in the SetError.
    ...(orNull(notTold) ? { notTold } : {}),
  };
}

// -- CalendarEventNotification/query, /get ----------------------------------------

// -- CalendarEvent/changes ---------------------------------------------------------

export async function calendarEventChanges(
  args: { accountId: string; sinceState: string; maxChanges?: number | null },
  ctx: CalendarCtx,
) {
  checkAccount(args.accountId, ctx);
  const client = makeClient(ctx);
  const cals = await client.listCalendars(true);
  const current = eventState(cals);
  const unchanged = { accountId: args.accountId, oldState: args.sinceState, newState: current, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
  served(ctx.account, current);
  if (args.sinceState === current) return unchanged;

  // A calendar added or removed since: its events can't be told apart as
  // created or destroyed from tokens alone, so the client lists again.
  const since = decodeEventState(args.sinceState);
  if (!since || since.size !== cals.length || cals.some((c) => !versionOf(c) || !since.has(c.href))) throw new JmapError("cannotCalculateChanges");

  const updated: string[] = [];
  const destroyed: string[] = [];
  const versions: [string, string][] = [];
  for (const c of cals) {
    const was = since.get(c.href)!;
    const now = versionOf(c)!;
    if (was === now) {
      versions.push([c.href, was]);
      continue;
    }
    // Only a sync token can say what changed.
    const delta = was.startsWith("s:") && c.syncToken ? await client.syncChanges(c.href, was.slice(2)) : null;
    if (!delta) throw new JmapError("cannotCalculateChanges");
    // sync-collection doesn't say whether a resource is new or changed, and
    // RFC 8620 lets an id the client doesn't know arrive as updated.
    updated.push(...delta.changed.map((h) => encodeId(`${c.href}\n${h}`)));
    destroyed.push(...delta.removed.map((h) => encodeId(`${c.href}\n${h}`)));
    versions.push([c.href, `s:${delta.token}`]);
  }
  // Rather than invent paging over tokens, a client that wants fewer changes
  // than there are lists again.
  if (args.maxChanges && updated.length + destroyed.length > args.maxChanges) throw new JmapError("cannotCalculateChanges");
  return { ...unchanged, newState: eventStateOf(versions), updated, destroyed };
}

// CalDAV has no notification inbox. Bulwark polls these on every login and
// logs an error when the methods are missing, so answer with an empty one.
export function calendarEventNotificationQuery(args: { accountId: string }, account: AccountRow) {
  if (args.accountId !== String(account.id)) throw accountNotFound();
  return { accountId: args.accountId, queryState: "0", canCalculateChanges: false, position: 0, total: 0, ids: [] };
}

export function calendarEventNotificationGet(args: { accountId: string; ids?: string[] | null }, account: AccountRow) {
  if (args.accountId !== String(account.id)) throw accountNotFound();
  return { accountId: args.accountId, state: "0", list: [], notFound: args.ids ?? [] };
}

// -- CalendarEvent/parse -----------------------------------------------------------

// An invitation is a few KB and a calendar export rarely more than a few MB;
// anything larger is not read whole.
const MAX_PARSE_BYTES = 10 * 1024 * 1024;

// An invitation in a mail holds one event or a few, each with its people and
// changed days, next to attachments of any size. Whole calendars are imported
// from a file.
const MAX_INVITATION_ENTRIES = 20_000;

// Bulwark parses .ics files here in two places: its calendar import uploads
// the file first, and the invitation banner passes the blobId of the mail's
// text/calendar part. Parsing needs no CalDAV, only the blob's bytes.
export async function calendarEventParse(
  args: { accountId: string; blobIds: string[] },
  ctx: { account: AccountRow; store: Store; pool: ImapPool },
) {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const parsed: Record<string, JsEvent[]> = {};
  const notFound: string[] = [];
  const notParsable: string[] = [];
  for (const blobId of args.blobIds ?? []) {
    const blob = await readBlob(blobId, ctx, MAX_PARSE_BYTES);
    if (!blob) {
      notFound.push(blobId);
      continue;
    }
    if (blob.body.length > MAX_PARSE_BYTES) {
      notParsable.push(blobId);
      continue;
    }
    const ics = blob.body.toString("utf8");
    if (!blobId.startsWith("U") && (await inTurn(() => hasMoreEntriesThan(ics, MAX_INVITATION_ENTRIES)))) {
      notParsable.push(blobId);
      continue;
    }
    let events: JsEvent[] = [];
    try {
      events = await icalToEventsInSlices(ics);
    } catch (e) {
      log.warn({ err: (e as Error).message, blobId }, "calendar file can't be converted");
    }
    if (!blobId.startsWith("U")) for (const ev of events.slice(0, 50)) await rememberInvitation(ev, ctx);
    if (events.length) parsed[blobId] = events.map(withBothForms);
    else notParsable.push(blobId);
  }
  return { accountId: args.accountId, parsed, notParsable, notFound };
}

// -- CalendarEvent/takeOver ----------------------------------------------------------

/**
 * - `updated`: the stored event has the organizer's version now; with
 *   `onlyCheck`, `newer`: it would.
 * - `current`: the calendar holds this version or a later one.
 * - `otherDays`: the calendar holds single days of the series only, and the
 *   mail is about the series or another day. The series can be added with
 *   `addDays`; another day can't, as an event of one file is one day here.
 * - `notFound`: no event with this UID in the calendars.
 * - `notFromOrganizer`: the mail isn't from the organizer of the stored event.
 * - `notAnUpdate`: the part is no invitation to one meeting, or can't be
 *   compared, or the meeting is the user's own.
 */
type TakeOverOutcome = "updated" | "newer" | "current" | "otherDays" | "notFound" | "notFromOrganizer" | "notAnUpdate";
// Of several copies with one UID, the answer that says most.
const OUTCOMES: TakeOverOutcome[] = ["updated", "newer", "otherDays", "current", "notAnUpdate", "notFromOrganizer", "notFound"];

interface TakeOverResponse {
  accountId: string;
  /** For a guest's answer AnswerOutcome, and `proposal` for a mail that proposes another time, which is only reported. */
  outcome: TakeOverOutcome | AnswerOutcome | "proposal";
  /** The events the outcome is about. */
  ids: string[];
  /** The sender the mail names, null when it doesn't name one address. */
  from: string | null;
  /**
   * The mail's From, Received and Authentication-Results fields in their
   * order, as they are in it: the client judges by them whether the mail
   * server vouches for `from`.
   */
  headers: { name: string; value: string }[];
  /** For an answer or a proposal: who it is from, null when the mail names nobody. */
  guest?: Guest | null;
  /** What an answer says, by day. */
  answers?: DayAnswer[];
}

/**
 * Puts the version of a meeting that a mail carries over the copies in the
 * calendars. `blobId` is the mail's calendar part, as for CalendarEvent/parse;
 * an upload is refused, as nobody sent it. Only the organizer of the *stored*
 * event can change it: the mail has to be from their address, or from the one
 * the stored event names as sending for them. The organizer named in the file
 * is the sender's own text.
 *
 * From is what the mail says. Whether the mail server vouches for it is for
 * the client to judge, which knows the servers to believe, and to call this
 * without `onlyCheck` on the user's word only.
 *
 * `addDays` puts a series in where the calendar holds single days of it, which
 * stay as the user has them (see addSeries).
 *
 * A guest's answer to a meeting of the user's (METHOD:REPLY) goes into the
 * user's copy the same way, see takeAnswerOver.
 */
export async function calendarEventTakeOver(
  args: { accountId: string; blobId: string; onlyCheck?: boolean; addDays?: boolean },
  ctx: CalendarCtx & { store: Store; pool: ImapPool },
): Promise<TakeOverResponse> {
  checkAccount(args.accountId, ctx);
  if (typeof args.blobId !== "string" || !args.blobId.startsWith("P")) throw invalidArguments("blobId must be a part of a mail");
  const blob = await readBlob(args.blobId, ctx, MAX_PARSE_BYTES);
  if (!blob) throw new JmapError("blobNotFound", "no such mail part");
  const raw = await mailHeadersOf(args.blobId, ["from", "received", "authentication-results"], ctx);
  // Deleted or moved since; its part can still be in the cache.
  if (!raw) throw new JmapError("blobNotFound", "this mail is no longer there");
  const headers = readHeaderBlock(raw) || [];
  const from = headers.filter((h) => h.name === "from").flatMap((h) => parseAddressList(h.value));
  const sender = from.length === 1 && from[0]!.address && isPlainAddress(from[0]!.address) ? from[0]!.address : null;
  const answer = (outcome: TakeOverOutcome, ids: string[] = []): TakeOverResponse => ({
    accountId: args.accountId, outcome, ids, from: sender, headers: headers.map(({ name, value }) => ({ name, value: value.trim() })),
  });

  const text = blob.body.toString("utf8");
  if (blob.body.length > MAX_PARSE_BYTES || (await inTurn(() => hasMoreEntriesThan(text, MAX_INVITATION_ENTRIES)))) return answer("notAnUpdate");
  const sentTree = await componentsInSlices(text);
  const method = sentTree.find((c) => c.type === "VCALENDAR")?.props.find((p) => p.name === "METHOD")?.value.trim().toUpperCase();
  if (method === "REPLY" || method === "COUNTER") {
    const { ids, ...said } = await takeAnswerOver(sentTree, method, sender, args.onlyCheck === true, ctx);
    return { ...answer("notFound", ids), ...said };
  }
  const sent = await icalToEventsInSlices(text);
  const uid = sent[0]?.uid;
  const named = sent[0] && (await inTurn(() => organizerOf(sent[0]!)));
  if (!uid || !named || !(await inTurn(() => isUsable(sentTree)))) return answer("notAnUpdate");
  if (await inTurn(() => sent.some((e) => e.method !== "request" || e.uid !== uid || !sameMailbox(organizerOf(e)?.email ?? "", named.email)))) {
    return answer("notAnUpdate");
  }
  if (!sender) return answer("notFromOrganizer");

  const client = makeClient(ctx);
  const scheduling = new Scheduling(client, ctx, false);
  const { ids } = await queryAll(ctx, { uid: String(uid) });
  const found = new Map<TakeOverOutcome, string[]>();
  let failed: { error: unknown } | null = null as { error: unknown } | null;
  for (const id of ids) {
    const parts = splitEventId(id)!;
    const run = async (): Promise<TakeOverOutcome> => {
      const [res] = await client.fetchEvents(parts.calHref, [parts.href]);
      const event = res && (await readEvent(res.data, id, encodeId(parts.calHref)));
      const organizer = event && (await inTurn(() => organizerOf(event)));
      if (!res || !event || !organizer) return "notFromOrganizer";
      const sentBy = Object.values((event.participants ?? {}) as Record<string, { roles?: { owner?: boolean }; sentBy?: string }>).find((p) => p.roles?.owner)?.sentBy;
      if (!sameMailbox(organizer.email, named.email) || ![organizer.email, ...(sentBy ? [sentBy] : [])].some((a) => sameMailbox(a, sender))) return "notFromOrganizer";
      if (await scheduling.isOwn(organizer.email)) return "notAnUpdate";
      const mine = await scheduling.ownAmong(await inTurn(() => everybody(event)));
      const tree = await componentsInSlices(res.data);
      const result = await inSlices(takeOver(tree, sentTree, mine, args.addDays === true), takeOverLimits.maxMs).catch((e: unknown) => {
        throw e instanceof TookTooLong ? new JmapError("serverFail", "the series has too many days and rules to be worked out") : e;
      });
      if (typeof result === "string") return result;
      if (args.onlyCheck) return "newer";
      await client.putEvent(parts.href, result.ics, res.etag, { overwrite: true, noReply: true });
      return "updated";
    };
    try {
      const outcome = await eventTurn(`${ctx.account.id}\n${parts.href}`, run);
      found.set(outcome, [...(found.get(outcome) ?? []), id]);
    } catch (e) {
      // A copy in a calendar that can only be read, say, is no reason to call off the others.
      log.warn({ err: (e as Error).message, id }, "a copy of the event couldn't get the organizer's version");
      failed ??= { error: e };
    }
  }
  if (failed && !found.has("updated") && !found.has("newer")) throw failed.error;
  const outcome = OUTCOMES.find((o) => found.has(o)) ?? "notFound";
  return answer(outcome, found.get(outcome));
}

/**
 * Puts a guest's answer into the user's own meeting, where the calendar server
 * doesn't do that: their status and comment, nothing else, see takeAnswer. No
 * mail goes out, and the meeting keeps its version.
 */
async function takeAnswerOver(
  sent: Component[], method: "REPLY" | "COUNTER", sender: string | null, onlyCheck: boolean, ctx: CalendarCtx & { store: Store; pool: ImapPool },
): Promise<Required<Pick<TakeOverResponse, "outcome" | "ids" | "guest" | "answers">>> {
  const uids = new Set(sent.flatMap((c) => c.children).filter((c) => c.type === "VEVENT").map((c) => c.props.find((p) => p.name === "UID")?.value.trim()));
  const [uid] = uids;
  const said = sender ? await inSlices(readAnswer(sent, sender, sameMailbox)) : null;
  if (method === "COUNTER") return { outcome: "proposal", ids: [], guest: said?.guest ?? null, answers: [] };
  if (!sender || !said || !uid || uids.size !== 1) return { outcome: "notAnUpdate", ids: [], guest: said?.guest ?? null, answers: [] };

  const client = makeClient(ctx);
  const scheduling = new Scheduling(client, ctx, false);
  const { ids } = await queryAll(ctx, { uid: unescapeValue(uid) });
  const nothing = (outcome: AnswerOutcome, oldStatus: string | null = null): Taken => ({
    outcome, guest: said.guest, answers: said.says.map((s) => ({ recurrenceId: null, status: s.status.toLowerCase(), oldStatus, comment: s.comment, outcome })),
  });
  type Taken = { outcome: AnswerOutcome; guest: Guest; answers: DayAnswer[] };
  const found: (Taken & { id: string })[] = [];
  let failed: { error: unknown } | null = null as { error: unknown } | null;
  for (const id of ids) {
    const parts = splitEventId(id)!;
    const run = async (): Promise<Taken> => {
      const [res] = await client.fetchEvents(parts.calHref, [parts.href]);
      const event = res && (await readEvent(res.data, id, encodeId(parts.calHref)));
      const organizer = event && (await inTurn(() => organizerOf(event)));
      if (!res || !event || !organizer || !(await scheduling.isOwn(organizer.email))) return nothing("notOrganizer");
      const tree = await componentsInSlices(res.data);
      const taken = await inSlices(takeAnswer(tree, said, sender, sameMailbox), takeOverLimits.maxMs).catch((e: unknown) => {
        throw e instanceof TookTooLong ? new JmapError("serverFail", "the series has too many days and rules to be worked out") : e;
      });
      const as = (from: AnswerOutcome, to: AnswerOutcome): Taken => {
        const answers = taken.answers.map((a) => (a.outcome === from ? { ...a, outcome: to } : a));
        return { outcome: firstOf(answers.map((a) => a.outcome)), guest: taken.guest, answers };
      };
      if (taken.ics === null) return as("newer", "newer");
      if (!(await scheduling.savesQuietly(parts.calHref, event))) return as("newer", "byServer");
      if (onlyCheck) return as("newer", "newer");
      await client.putEvent(parts.href, taken.ics, res.etag, { overwrite: true });
      return as("newer", "updated");
    };
    try {
      found.push({ id, ...(await eventTurn(`${ctx.account.id}\n${parts.href}`, run)) });
    } catch (e) {
      log.warn({ err: (e as Error).message, id }, "a copy of the event couldn't get a guest's answer");
      failed ??= { error: e };
    }
  }
  if (failed && !found.some((f) => f.outcome === "updated" || f.outcome === "newer")) throw failed.error;
  const outcome = ANSWER_OUTCOMES.find((o) => found.some((f) => f.outcome === o));
  if (!outcome) return { ids: [], ...nothing("notFound") };
  const those = found.filter((f) => f.outcome === outcome);
  return { outcome, ids: those.map((f) => f.id), guest: those[0]!.guest, answers: those[0]!.answers };
}
