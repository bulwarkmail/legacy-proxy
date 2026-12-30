// The messages people get about a meeting (iTIP, RFC 5546): what a change of an
// event has to tell whom, and the calendar data each message carries. Nothing
// is sent here (see jmap/methods/scheduling.ts).
//
// Events come in as the JSCalendar objects icalToEvent makes of the stored
// files, before and after the change, so both sides are written the same way
// and comparing them finds real differences only.

import crypto from "node:crypto";
import { roleOf } from "./roles.js";
import { fold, type ParsedLine } from "../carddav/vcard.js";
import { JmapError } from "../jmap/errors.js";
import { isPlainAddress } from "../mapping/buildMime.js";
import { applyPatch } from "../jmap/methods/dav.js";
import { componentsInSlices, endOf, eventToIcalInSlices, generatedZone, occurrenceKey, prop, rawComponent, rawLine, schedulingEmail, yearOfStart, type Component, type JsEvent } from "./ical.js";

/** An event as it is stored: read, and the file itself. */
export interface StoredEvent {
  event: JsEvent;
  ics: string;
}

export interface Person {
  name: string;
  email: string;
  calendarAddress?: string;
  owner: boolean;
  attendee: boolean;
  role?: string;
  /** participationStatus */
  status: string;
  /** scheduleAgent, "none" when nobody is to write to them. */
  agent: string | null;
}

export type Answer = "accepted" | "tentative" | "declined";

export interface ItipMessage {
  method: "REQUEST" | "CANCEL" | "REPLY";
  /** The one of the user's addresses it is from. */
  from: string;
  to: { name: string; email: string }[];
  kind: "invitation" | "update" | "cancellation" | Answer;
  sequence: number;
  /** When the event's last day is over, see lastEnd. */
  ends: number | null;
  /** About the user taking the event out of their calendar, which goes ahead without it. */
  courtesy: boolean;
  /** A cancellation of the whole event for its recipients. */
  off: string[];
  /** The same for the same message about the same change of the same stored event. */
  fingerprint: string;
  /** For a new event: what it says and whom it goes to, without the event's UID. */
  content: string;
  /** Made when it is sent, as each holds the whole event. */
  build(): Promise<ItipData>;
}

export interface ItipData {
  /** The calendar data, METHOD included. */
  ics: string;
  /** The event, or the one day, it is about. */
  about: JsEvent;
  repeats: boolean;
}

/** What a change calls for. */
export interface ItipPlan {
  messages: ItipMessage[];
  /** Guests a cancellation is due to who were never invited from here. */
  untold: string[];
  /** Guests with something else than an email address, such as rooms, who should have heard. */
  unreachable: string[];
}

/** Whom a plan may reach. */
export interface Reach {
  /** False for somebody the calendar server writes to. */
  ours(p: Person): boolean;
  /** True for a guest who got an invitation from here. */
  invited(email: string): boolean;
}

type Overrides = Record<string, Record<string, unknown>>;

const overridesOf = (ev: JsEvent) => (ev.recurrenceOverrides ?? {}) as Overrides;
const lower = (s: string) => s.toLowerCase();

/** The people of an event, or of one of its days. */
export function peopleOf(participants: unknown): Person[] {
  return Object.values((participants ?? {}) as Record<string, Record<string, unknown> | null>)
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
    .map((p) => {
      const roles = (p.roles ?? {}) as Record<string, boolean>;
      return {
        name: typeof p.name === "string" ? p.name : "",
        email: String(p.email ?? ""),
        calendarAddress: typeof p.calendarAddress === "string" ? p.calendarAddress : "",
        owner: roles.owner === true,
        attendee: !roles.owner || !!(roles.attendee || roles.chair || roles.optional || roles.informational),
        role: roleOf(roles),
        status: String(p.participationStatus ?? "needs-action"),
        agent: typeof p.scheduleAgent === "string" ? p.scheduleAgent : null,
      };
    });
}

/** The people of the event and of all its days. */
export function everybody(ev: JsEvent): Person[] {
  const out = peopleOf(ev.participants);
  for (const o of Object.values(overridesOf(ev))) {
    if (!o || typeof o !== "object") continue;
    if (o.participants) out.push(...peopleOf(o.participants));
    for (const [path, val] of Object.entries(o)) {
      if (/^participants\/[^/]+$/.test(path) && val && typeof val === "object") out.push(...peopleOf({ _: val }));
    }
  }
  return out;
}

/** The event's one organizer; null when it names none, or more than one. */
export function organizerOf(ev: JsEvent): Person | null {
  const owners = peopleOf(ev.participants).filter((p) => p.owner);
  return owners.length === 1 ? owners[0]! : null;
}

// What guests need to know of an event. Alerts, colours, the organizer's own
// free/busy and privacy, and who else comes are not among it.
const TOLD = ["start", "duration", "timeZone", "showWithoutTime", "title", "description", "status"] as const;

const floating = (ev: Record<string, unknown>) => ev.showWithoutTime === true || typeof ev.timeZone !== "string";

/** How long `ev` takes when it starts at `start`: PT60M, PT1H and an end time are the same. */
function length(ev: Record<string, unknown>, start: unknown): number {
  const from = String(start ?? "").slice(0, 19);
  const zone = floating(ev) ? "Etc/UTC" : String(ev.timeZone);
  return endOf(from, zone, String(ev.duration ?? "")) - endOf(from, zone, "PT0S");
}

function told(ev: Record<string, unknown>, k: string): string {
  if (k === "duration") return String(length(ev, ev.start));
  if (k === "locations") return JSON.stringify(Object.values((ev.locations ?? {}) as Record<string, { name?: string }>).map((l) => l.name));
  if (k === "virtualLocations") {
    return JSON.stringify(Object.values((ev.virtualLocations ?? {}) as Record<string, { name?: string; uri?: string }>).map((l) => [l.name, l.uri]));
  }
  return JSON.stringify(ev[k] ?? null);
}

const ALL_TOLD = [...TOLD, "locations", "virtualLocations"];

/** What guests need to know of the event itself and its rule. */
function seriesTold(ev: JsEvent): string {
  return [...ALL_TOLD.map((k) => told(ev, k)), JSON.stringify(ev.recurrenceRule ?? null)].join("\n");
}

/** Whether a day outside the rule was added or taken back. One that only got something of its own (an alarm) is the same day. */
function addedDaysDiffer(was: Overrides, is: Overrides): boolean {
  const added = (days: Overrides, others: Overrides) => Object.entries(days).some(([k, o]) => Object.keys(o).length === 0 && !(k in others));
  return added(was, is) || added(is, was);
}

const isGone = (o: Record<string, unknown> | undefined) => !!o && (o.excluded === true || o.status === "cancelled");

/** One day of an event as it reads. */
export function occurrence(ev: JsEvent, key: string): JsEvent {
  const o: JsEvent = { ...ev, start: null, recurrenceRule: null, recurrenceOverrides: null };
  applyPatch(o, structuredClone(overridesOf(ev)[key] ?? {}));
  o.start ??= key;
  return o;
}

/** Guests a message can go to in one go; as many as mail servers take per message. */
export const MAX_GUESTS = 1000;
/** Different messages one change may call for: guests who come on different days get one each. */
export const MAX_MESSAGES = 50;
/** Guests times days with guests of their own that are looked at for one change. */
export const MAX_PAIRS = 1_000_000;
/**
 * What is written for one change, all messages together: guests of all days,
 * and characters. That much takes some seconds, and the webmail waits 30 for
 * its answer.
 */
export const MAX_LINES = 150_000;
const MAX_CHARS = 150_000_000;

interface Draft {
  method: "REQUEST" | "CANCEL";
  /** The days it is about; null for the whole event. */
  keys: string[] | null;
  /** Days the recipients aren't invited to, left out of the whole event. */
  without: string[];
  fresh: boolean;
  /** For somebody taken off the series who still comes on these days: after its cancellation. */
  last: boolean;
  to: Person[];
}

/** What `before` becoming `after` has to tell the guests of a meeting the user organizes. */
function draftsForGuests(before: JsEvent | null, after: JsEvent | null, organizer: string, reach: Reach): Omit<ItipPlan, "messages"> & { drafts: Draft[] } {
  const live = (ev: JsEvent | null) => (ev && ev.status !== "cancelled" ? ev : null);
  const was = live(before);
  const is = live(after);
  const personKey = (p: Person) => lower(p.email || p.calendarAddress || "");
  const guests = (participants: unknown): Map<string, Person> =>
    new Map(
      peopleOf(participants)
        .filter((p) => p.attendee && p.agent !== "none" && (!p.email || lower(p.email) !== lower(organizer)))
        .map((p) => [personKey(p), p]),
    );
  const wasGuests = guests(was?.participants);
  const isGuests = guests(is?.participants);
  const wasDays = was ? overridesOf(was) : {};
  const isDays = is ? overridesOf(is) : {};

  // Days with a guest list of their own are looked at guest by guest, all
  // others once for everybody.
  const own = new Map<string, { was: Map<string, Person>; is: Map<string, Person> }>();
  const everyone = new Map([...wasGuests, ...isGuests]);
  const asked: string[] = [];
  const cancelled: string[] = [];
  const changedDays = new Set<string>();
  // A guest on one day only also needs changes to details inherited from the series.
  const inherited = new Set(was && is ? ALL_TOLD.filter((k) => k !== "start" && k !== "duration" && told(was, k) !== told(is, k)) : []);
  for (const key of new Set([...Object.keys(wasDays), ...Object.keys(isDays)])) {
    const a = wasDays[key];
    const b = isDays[key];
    if (was && is) {
      const ownGuests = a?.participants || b?.participants;
      const patched = ALL_TOLD.filter((k) => (a && k in a) || (b && k in b) || (ownGuests && k === "duration"));
      const read = (ev: JsEvent, o: Record<string, unknown> | undefined, k: string) =>
        k === "duration"
          ? String(length({ ...ev, ...o }, o?.start ?? key))
          : o && k in o ? told(o, k) : k === "start" ? JSON.stringify(key) : told(ev, k);
      const follows = ownGuests && [...inherited].some((k) => !(a && k in a) && !(b && k in b));
      if (!isGone(a) && !isGone(b) && (follows || patched.some((k) => read(was, a, k) !== read(is, b, k)))) changedDays.add(key);
    }
    if ((a && a.participants) || (b && b.participants)) {
      const sets = {
        was: !was || isGone(a) ? new Map<string, Person>() : a?.participants ? guests(a.participants) : wasGuests,
        is: !is || isGone(b) ? new Map<string, Person>() : b?.participants ? guests(b.participants) : isGuests,
      };
      own.set(key, sets);
      // The event's own lists are in there already.
      for (const list of [sets.was, sets.is]) {
        if (list === wasGuests || list === isGuests) continue;
        for (const [email, p] of list) if (!everyone.has(email)) everyone.set(email, p);
      }
    } else if (isGone(b) && !isGone(a)) cancelled.push(key);
    else if ((isGone(a) && !isGone(b)) || changedDays.has(key)) asked.push(key);
  }
  // A cancellation goes only to those who were invited from here. A file can
  // name anybody as a guest of the user's.
  const untold = new Set<string>();
  const unreachable = new Set<string>();
  // Without an @ it is no mistyped address but another kind of name, as
  // calendar servers give rooms. Mistyped ones are refused when sending.
  const hasAddress = (p: Person) => p.email.includes("@") || (unreachable.add(p.email || p.calendarAddress || ""), false);
  const cancels = (p: Person) => {
    if (!hasAddress(p)) return false;
    if (reach.invited(p.email)) return true;
    untold.add(p.email);
    return false;
  };
  const oursIn = (list: Map<string, Person>, email: string) => {
    const p = list.get(email);
    return !!p && reach.ours(p);
  };
  const coming = new Set<string>();
  for (const [email, p] of isGuests) if (reach.ours(p)) coming.add(email);
  for (const s of own.values()) if (s.is !== isGuests) for (const [email, p] of s.is) if (reach.ours(p)) coming.add(email);
  for (const [email, p] of everyone) {
    const wasOurs = oursIn(wasGuests, email) || [...own.values()].some((s) => oursIn(s.was, email));
    if (!coming.has(email) && (!wasOurs || !cancels(p))) everyone.delete(email);
  }
  if (everyone.size > MAX_GUESTS) throw new JmapError("forbidden", `the event has more than ${MAX_GUESTS} guests`);
  if (everyone.size * own.size > MAX_PAIRS) throw new JmapError("forbidden", "the event has too many guests and changed days");

  const changed = !!was && !!is && (seriesTold(was) !== seriesTold(is) || addedDaysDiffer(wasDays, isDays));
  const drafts = new Map<string, Draft>();
  const add = (p: Person, d: Omit<Draft, "to">) => {
    if (d.method === "CANCEL" ? !cancels(p) : !hasAddress(p)) return;
    const id = JSON.stringify([d.method, d.keys, d.without, d.fresh, d.last]);
    const draft = drafts.get(id);
    if (draft) draft.to.push(p);
    else if (drafts.size < MAX_MESSAGES) drafts.set(id, { ...d, to: [p] });
    else throw new JmapError("forbidden", `the guests come on different days, and the change needs more than ${MAX_MESSAGES} different messages`);
  };
  for (const [email, person] of everyone) {
    const p = isGuests.get(email) ?? person;
    const wasIn = oursIn(wasGuests, email);
    const isIn = oursIn(isGuests, email);
    if (!is) {
      // Off altogether, also for those who came on some days only.
      const keys = wasIn ? null : [...own].filter(([, day]) => oursIn(day.was, email)).map(([key]) => key).sort();
      if (!keys || keys.length) add(p, { method: "CANCEL", keys, without: [], fresh: false, last: false });
      continue;
    }
    if (isIn && (!wasIn || changed || wasGuests.get(email)?.role !== p.role)) {
      const without = [...own].filter(([key, s]) => !s.is.has(email) && !isGone(isDays[key])).map(([key]) => key).sort();
      add(p, { method: "REQUEST", keys: null, without, fresh: !wasIn, last: false });
      continue;
    }
    if (wasIn && !isIn) add(p, { method: "CANCEL", keys: null, without: [], fresh: false, last: false });
    // Taken off the series, the days kept are new to them.
    const ask = wasIn && isIn ? [...asked] : [];
    const cancel = wasIn && isIn ? [...cancelled] : [];
    for (const [key, s] of own) {
      const a = oursIn(s.was, email) && !(wasIn && !isIn);
      const b = oursIn(s.is, email);
      if (b && (!a || changedDays.has(key) || s.was.get(email)?.role !== s.is.get(email)?.role)) ask.push(key);
      else if (a && !b) cancel.push(key);
    }
    if (ask.length) add(p, { method: "REQUEST", keys: ask.sort(), without: [], fresh: !wasIn && ![...own.values()].some((s) => oursIn(s.was, email)), last: wasIn && !isIn });
    if (cancel.length) add(p, { method: "CANCEL", keys: cancel.sort(), without: [], fresh: false, last: false });
  }
  // Those who are to come hear of it first: when that can't be sent, nobody has
  // been told anything yet.
  const rank = (d: Draft) => (d.last ? 2 : d.method === "CANCEL" ? 1 : 0);
  return { drafts: [...drafts.values()].sort((a, b) => rank(a) - rank(b)), untold: [...untold], unreachable: [...unreachable] };
}

const GUEST_LINES = new Set([
  "UID", "DTSTAMP", "SEQUENCE", "RECURRENCE-ID", "DTSTART", "DTEND", "DURATION", "RRULE", "RDATE", "EXDATE",
  "SUMMARY", "DESCRIPTION", "X-ALT-DESC", "STYLED-DESCRIPTION", "LOCATION", "GEO", "CONFERENCE", "URL", "ATTACH", "PRIORITY",
  "STATUS", "TRANSP", "CLASS", "CREATED", "LAST-MODIFIED", "ORGANIZER", "ATTENDEE",
]);
const ANSWER_LINES = new Set(["UID", "DTSTAMP", "SEQUENCE", "RECURRENCE-ID", "DTSTART", "DTEND", "SUMMARY", "ORGANIZER", "ATTENDEE"]);
// Parameters for the calendar server and programs of the one who stores the
// event, and SENT-BY, which would name another sender.
const NOT_TOLD = (name: string) => name.startsWith("SCHEDULE-") || name.startsWith("X-") || name === "SENT-BY";

const addressOf = (p: ParsedLine) => lower(schedulingEmail(p) ?? p.value.replace(/^mailto:/i, ""));

/** Turns VEVENTs into a message: only the lines in `lines`, and of the attendees only `attendees`. */
function calendarData(
  method: ItipMessage["method"],
  tree: Component[],
  events: Component[],
  lines: Set<string>,
  opts: { attendees?: Set<string>; drop?: string[]; add?: string[] } = {},
): string {
  const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const zones = new Set<string>();
  const out = events.map((v) => {
    const props = v.props
      .filter((p) => lines.has(p.name) && !opts.drop?.includes(p.name) && (p.name !== "ATTENDEE" || !opts.attendees || opts.attendees.has(addressOf(p))))
      .map((p) => {
        if (p.name === "DTSTAMP") return { ...p, params: {}, value: now };
        if (p.params.TZID?.[0]) zones.add(p.params.TZID[0]);
        if (p.name !== "ORGANIZER" && p.name !== "ATTENDEE") return p;
        // Those an ORGANIZER line can't have (RFC 5545 §3.8.4.3), and the question an answer needn't repeat.
        const others = p.name === "ORGANIZER" ? ["CUTYPE", "ROLE", "RSVP", "PARTSTAT"] : method === "REPLY" ? ["RSVP"] : [];
        return { ...p, params: Object.fromEntries(Object.entries(p.params).filter(([k]) => !NOT_TOLD(k) && !others.includes(k))) };
      });
    return ["BEGIN:VEVENT", ...props.map(rawLine), ...(opts.add ?? []), "END:VEVENT"];
  });
  // A zone every program knows by its name is written anew: the one in the
  // file may have been made for other days.
  const stored = tree.flatMap((c) => c.children).filter((c) => c.type === "VTIMEZONE");
  const year = Math.min(...events.map(yearOfStart));
  const zoneLines = [...zones].flatMap((z) => generatedZone(z, year) ?? stored.filter((c) => prop(c, "TZID")?.value.trim() === z).flatMap(rawComponent));
  const all = ["BEGIN:VCALENDAR", "PRODID:-//Bulwark//legacy-proxy//EN", "VERSION:2.0", "CALSCALE:GREGORIAN", `METHOD:${method}`, ...zoneLines, ...out.flat(), "END:VCALENDAR"];
  return all.map((l) => fold(l.replace(/[\r\n]+/g, " "))).join("\r\n") + "\r\n";
}

/** The VEVENTs of a written event for these days, or the event itself. */
function pick(tree: Component[], ev: JsEvent, keys: string[] | null): Component[] {
  const events = tree.flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
  // A copy that holds single days only (no series) names its day itself.
  if (keys === null && typeof ev.recurrenceId === "string") {
    const zone = (ev.recurrenceIdTimeZone as string | null) ?? (ev.timeZone as string | null) ?? null;
    return events.filter((v) => occurrenceKey(v, zone) === ev.recurrenceId);
  }
  if (keys === null) return events.filter((v) => !prop(v, "RECURRENCE-ID"));
  const wanted = new Set(keys);
  return events.filter((v) => wanted.has(occurrenceKey(v, (ev.timeZone as string | null) ?? null) ?? ""));
}

const sha = (...parts: unknown[]) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("base64url");

/** Everything an event tells its people, written the same way each time. */
function digest(ev: JsEvent): string {
  const people = (list: unknown) => peopleOf(list).map((p) => [lower(p.email), p.name, p.owner, p.attendee, p.role, p.status]).sort();
  const days = Object.entries(overridesOf(ev)).sort(([a], [b]) => (a < b ? -1 : 1));
  return sha(
    seriesTold(ev), ev.recurrenceId ?? null, people(ev.participants),
    days.map(([k, o]) => [k, o.excluded ?? false, ALL_TOLD.filter((x) => x in o).map((x) => [x, told({ ...ev, ...o, start: o.start ?? k }, x)]), o.participants ? people(o.participants) : null]),
  );
}

/** Makes the messages of one change; `before` is what it is a change of. */
function messageMaker(uid: unknown, before: StoredEvent | null) {
  const base = before ? sha(before.ics) : null;
  return (m: Omit<ItipMessage, "fingerprint" | "content">, says: unknown): ItipMessage => {
    const content = sha(m.method, lower(m.from), m.to.map((p) => lower(p.email)).sort(), m.method === "REPLY" ? m.kind : null, m.sequence, says);
    return { ...m, content, fingerprint: sha(content, uid, base) };
  };
}

/**
 * The invitations and cancellations a change of a meeting the user organizes
 * calls for: `before` null for a new one, `after` null for a deleted one,
 * which goes out with `sequence`.
 */
export function messagesToGuests(before: StoredEvent | null, after: StoredEvent | null, organizer: string, sequence: number, reach: Reach): ItipPlan {
  const over = after === null || after.event.status === "cancelled";
  const make = messageMaker((after ?? before)!.event.uid, before);
  const ends = lastEnd((after ?? before)!.event);
  const { drafts, ...others } = draftsForGuests(before?.event ?? null, after?.event ?? null, organizer, reach);
  if (after && (drafts.length * everybody(after.event).length > MAX_LINES || drafts.length * after.ics.length > MAX_CHARS)) {
    throw new JmapError("forbidden", "the event is too large for that many different messages");
  }
  // Off the series, but still coming on some days.
  const staying = new Set(drafts.filter((d) => d.last).flatMap((d) => d.to.map((p) => lower(p.email))));
  const digests = new Map<StoredEvent, string>();
  const messages = drafts.map((d) => {
    const src = d.method === "REQUEST" ? after! : before!;
    if (!digests.has(src)) digests.set(src, digest(src.event));
    const to = d.to.map(({ name, email }) => ({ name, email }));
    const build = async (): Promise<ItipData> => {
      const ev: JsEvent = { ...src.event, sequence };
      const days = overridesOf(src.event);
      if (d.keys) {
        // A day without changes of its own is written out all the same.
        ev.recurrenceOverrides = Object.fromEntries(d.keys.map((k) => {
          const o = isGone(days[k]) ? {} : days[k] ?? {};
          return [k, { ...o, start: o.start ?? k }];
        }));
      } else if (d.method === "CANCEL") {
        ev.recurrenceOverrides = null;
      } else {
        const gone = Object.keys(days).filter((k) => isGone(days[k]));
        ev.recurrenceOverrides = { ...days, ...Object.fromEntries([...gone, ...d.without].map((k) => [k, { excluded: true }])) };
      }
      const tree = await componentsInSlices(await eventToIcalInSlices(ev, src.ics));
      const about = d.keys ? occurrence(ev, d.keys[0]!) : ev;
      const repeats = !d.keys && !!ev.recurrenceRule;
      if (d.method === "REQUEST") {
        const events = d.keys || ev.recurrenceId ? pick(tree, ev, d.keys) : tree.flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
        return { ics: calendarData("REQUEST", tree, events, GUEST_LINES), about, repeats };
      }
      // STATUS:CANCELLED is for what takes place for nobody any more; a guest
      // taken off a meeting that goes on gets none (RFC 5546 §3.2.5).
      const nobody = over || (d.keys?.every((k) => isGone(overridesOf(after!.event)[k])) ?? false);
      const ics = calendarData("CANCEL", tree, pick(tree, ev, d.keys), GUEST_LINES, {
        drop: ["STATUS"],
        ...(nobody ? { add: ["STATUS:CANCELLED"] } : {}),
        attendees: new Set(to.map((p) => lower(p.email))),
      });
      return { ics, about, repeats };
    };
    // Who was invited from here only decides on the wording: a try repeated
    // after some of them were told has to make the same messages.
    const isNews = d.fresh || !to.some((p) => reach.invited(p.email));
    const kind = d.method === "CANCEL" ? "cancellation" : isNews ? "invitation" : "update";
    const off = d.method === "CANCEL" && (over || !d.keys) ? to.map((p) => p.email).filter((email) => !staying.has(lower(email))) : [];
    return make({ method: d.method, from: organizer, to, kind, sequence, ends, courtesy: after === null, off, build }, [digests.get(src), d.keys, d.without]);
  });
  return { messages, ...others };
}

const isAnswer = (s: string): s is Answer => s === "accepted" || s === "tentative" || s === "declined";
/** The organizer counts on somebody who gave this answer. */
const isComing = (s: string) => s === "accepted" || s === "tentative";

/**
 * The answers a change of somebody else's meeting calls for, for each of the
 * user's addresses (`mine`) that is invited. Deleting the copy (`after` null),
 * or one day of it, declines what was accepted.
 */
export function messagesToOrganizer(before: StoredEvent | null, after: StoredEvent | null, mine: (email: string) => boolean, reach: Reach): ItipMessage[] {
  const src = after ?? before!;
  const organizer = organizerOf(src.event);
  if (!organizer || organizer.agent === "none" || src.event.status === "cancelled" || !reach.ours(organizer)) return [];
  const out: ItipMessage[] = [];
  const make = messageMaker(src.event.uid, before);
  const says = digest(src.event);
  // A removed date may be the only one with the user's address.
  const people = [before, after].flatMap((copy) => (copy ? everybody(copy.event) : []));
  const own = new Map(people.filter((p) => p.attendee && mine(p.email)).map((p) => [lower(p.email), p]));
  for (const [email, me] of own) {
    const statusIn = (participants: unknown) => peopleOf(participants).find((p) => p.attendee && lower(p.email) === email)?.status ?? "needs-action";
    const dayStatus = (ev: JsEvent, key: string): string => {
      const o = overridesOf(ev)[key];
      if (o?.excluded) return "gone";
      return statusIn(o?.participants ?? ev.participants);
    };
    const wasAll = before ? statusIn(before.event.participants) : "needs-action";
    const isAll = after ? statusIn(after.event.participants) : isComing(wasAll) ? "declined" : wasAll;
    const all = isAnswer(isAll) && isAll !== wasAll ? isAll : null;
    const days = new Map<string, { answer: Answer; gone: boolean }>();
    for (const key of new Set([...Object.keys(before ? overridesOf(before.event) : {}), ...Object.keys(after ? overridesOf(after.event) : {})])) {
      const dayOrg = organizerOf(overridesOf(src.event)[key] ?? {}) ?? (before ? organizerOf(overridesOf(before.event)[key] ?? {}) : null);
      if (dayOrg && (dayOrg.agent === "none" || !reach.ours(dayOrg))) continue;
      const a = before ? dayStatus(before.event, key) : "needs-action";
      const b = after ? dayStatus(after.event, key) : "gone";
      // Left out by the organizer before the copy was stored: nothing to answer.
      const answer = b === "gone" ? (isComing(a) ? "declined" : null) : isAnswer(b) ? b : null;
      if (answer && answer !== a && answer !== all) days.set(key, { answer, gone: b === "gone" });
    }
    const answers: { answer: Answer; keys: string[] | null; courtesy: boolean }[] = all ? [{ answer: all, keys: null, courtesy: after === null }] : [];
    for (const id of new Set([...days.values()].map((d) => `${d.answer} ${d.gone}`))) {
      const same = [...days].filter(([, d]) => `${d.answer} ${d.gone}` === id);
      answers.push({ answer: same[0]![1].answer, keys: same.map(([k]) => k).sort(), courtesy: same[0]![1].gone });
    }
    for (const { answer, keys, courtesy } of answers) {
      const build = async (): Promise<ItipData> => {
        const saying = (participants: unknown) => Object.fromEntries(
          Object.entries((participants ?? {}) as Record<string, Record<string, unknown>>).map(([id, p]) => [
            id,
            lower(String(p.email ?? "")) === email ? { ...p, participationStatus: answer } : p,
          ]),
        );
        const ev: JsEvent = { ...src.event, participants: saying(src.event.participants), recurrenceOverrides: null };
        if (keys) {
          ev.recurrenceOverrides = Object.fromEntries(keys.map((k) => {
            const o = overridesOf(src.event)[k];
            const kept = !o || o.excluded ? (before && !overridesOf(before.event)[k]?.excluded ? overridesOf(before.event)[k] : undefined) ?? {} : o;
            return [k, { ...kept, start: kept.start ?? k, participants: saying(kept.participants ?? src.event.participants) }];
          }));
        }
        const tree = await componentsInSlices(await eventToIcalInSlices(ev, courtesy && before ? before.ics : src.ics, { keepSequence: true }));
        return {
          ics: calendarData("REPLY", tree, pick(tree, ev, keys), ANSWER_LINES, { attendees: new Set([email]), add: ["REQUEST-STATUS:2.0;Success"] }),
          about: keys ? occurrence(ev, keys[0]!) : ev,
          repeats: !keys && !!ev.recurrenceRule,
        };
      };
      out.push(make(
        { method: "REPLY", from: me.email, to: [{ name: organizer.name, email: organizer.email }], kind: answer, sequence: Number(src.event.sequence) || 0, ends: null, courtesy, off: [], build },
        [says, keys],
      ));
    }
  }
  return out;
}

const DAY_MS = 86_400_000;

/** The latest a rule's last day can start, null when that takes working out its days, or it has none. */
function lastStart(rule: Record<string, unknown>, start: string, zone: string): number | null {
  if (typeof rule.until === "string") return endOf(rule.until.slice(0, 19), zone, "PT0S");
  const has = (k: string) => Array.isArray(rule[k]) && (rule[k] as unknown[]).length > 0;
  const count = Number(rule.count) || 0;
  const period = ({ daily: 1, weekly: 7, monthly: 31, yearly: 366 } as Record<string, number>)[String(rule.frequency)];
  // Rules that can leave out a whole period: the 31st, every second Friday.
  if (!count || !period || ["byMonthDay", "byMonth", "byYearDay", "byWeekNo", "byHour", "byMinute", "bySecond", "bySetPosition"].some(has)) return null;
  if (period !== 7 && (has("byDay") || (period > 7 && Number(start.slice(8, 10)) > 28))) return null;
  return endOf(start, zone, "PT0S") + count * (Number(rule.interval) || 1) * period * DAY_MS;
}

/** When the last day of an event is over, null when that isn't certain. */
export function lastEnd(ev: JsEvent): number | null {
  const start = String(ev.start ?? "").slice(0, 19);
  const zone = floating(ev) ? "Etc/UTC" : String(ev.timeZone);
  // Whole days and times without a zone end latest twelve hours behind UTC.
  const slack = (e: Record<string, unknown>) => (floating(e) ? DAY_MS / 2 : 0);
  const from = ev.recurrenceRule ? lastStart(ev.recurrenceRule as Record<string, unknown>, start, zone) : endOf(start, zone, "PT0S");
  if (from === null) return null;
  let last = from + length(ev, start) + slack(ev);
  // Days that were moved behind the others.
  for (const [key, o] of Object.entries(overridesOf(ev))) {
    if (o.excluded) continue;
    const day = { ...ev, ...o };
    const at = String(o.start ?? key).slice(0, 19);
    last = Math.max(last, endOf(at, floating(day) ? "Etc/UTC" : String(day.timeZone), String(day.duration ?? "")) + slack(day));
  }
  return Number.isFinite(last) ? last : null;
}

/** Whether `after` names people `before` doesn't. */
export function namesNewPeople(before: JsEvent | null, after: JsEvent): boolean {
  const had = new Set(before ? everybody(before).map((p) => lower(p.email)) : []);
  return everybody(after).some((p) => !had.has(lower(p.email)));
}
