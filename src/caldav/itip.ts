// The messages people get about a meeting (iTIP, RFC 5546): what a change of an
// event has to tell whom, and the calendar data each message carries. Nothing
// is sent here (see jmap/methods/scheduling.ts).
//
// Events come in as the JSCalendar objects icalToEvent makes of the stored
// files, before and after the change, so both sides are written the same way
// and comparing them finds real differences only.

import crypto from "node:crypto";
import { fold, type ParsedLine } from "../carddav/vcard.js";
import { JmapError } from "../jmap/errors.js";
import { applyPatch } from "../jmap/methods/dav.js";
import { componentsInSlices, eventToIcalInSlices, occurrenceKey, prop, rawComponent, rawLine, type Component, type JsEvent } from "./ical.js";

/** An event as it is stored: read, and the file itself. */
export interface StoredEvent {
  event: JsEvent;
  ics: string;
}

export interface Person {
  name: string;
  email: string;
  owner: boolean;
  attendee: boolean;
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
  /** The calendar data, METHOD included. */
  ics: string;
  /** What it says, whom it goes to, without the times of writing: the same for the same message made again. */
  fingerprint: string;
  /** As `fingerprint`, without the event's UID. */
  content: string;
  /** The event, or the one day, it is about. */
  about: JsEvent;
  repeats: boolean;
}

type Overrides = Record<string, Record<string, unknown>>;

const overridesOf = (ev: JsEvent) => (ev.recurrenceOverrides ?? {}) as Overrides;
const lower = (s: string) => s.toLowerCase();

/** The people of an event, or of one of its days. */
export function peopleOf(participants: unknown): Person[] {
  return Object.values((participants ?? {}) as Record<string, Record<string, unknown>>).map((p) => {
    const roles = (p.roles ?? {}) as Record<string, boolean>;
    return {
      name: typeof p.name === "string" ? p.name : "",
      email: String(p.email ?? ""),
      owner: roles.owner === true,
      attendee: !roles.owner || !!(roles.attendee || roles.chair || roles.optional || roles.informational),
      status: String(p.participationStatus ?? "needs-action"),
      agent: typeof p.scheduleAgent === "string" ? p.scheduleAgent : null,
    };
  });
}

/** The people of the event and of all its days. */
export function everybody(ev: JsEvent): Person[] {
  const out = peopleOf(ev.participants);
  for (const o of Object.values(overridesOf(ev))) if (o.participants) out.push(...peopleOf(o.participants));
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

function told(ev: Record<string, unknown>, k: string): string {
  if (k === "locations") return JSON.stringify(Object.values((ev.locations ?? {}) as Record<string, { name?: string }>).map((l) => l.name));
  if (k === "virtualLocations") {
    return JSON.stringify(Object.values((ev.virtualLocations ?? {}) as Record<string, { name?: string; uri?: string }>).map((l) => [l.name, l.uri]));
  }
  return JSON.stringify(ev[k] ?? null);
}

const ALL_TOLD = [...TOLD, "locations", "virtualLocations"];

/** What guests need to know of the event itself, its rule and added days included. */
function seriesTold(ev: JsEvent): string {
  const added = Object.entries(overridesOf(ev)).filter(([, o]) => Object.keys(o).length === 0).map(([k]) => k).sort();
  return [...ALL_TOLD.map((k) => told(ev, k)), JSON.stringify(ev.recurrenceRule ?? null), added.join()].join("\n");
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
/** Guests times days with guests of their own that are looked at for one change. */
const MAX_PAIRS = 1_000_000;

interface Draft {
  method: "REQUEST" | "CANCEL";
  /** The days it is about; null for the whole event. */
  keys: string[] | null;
  /** Days the recipients aren't invited to, left out of the whole event. */
  without: string[];
  fresh: boolean;
  to: Person[];
}

/** What `before` becoming `after` has to tell the guests of a meeting the user organizes. */
function draftsForGuests(before: JsEvent | null, after: JsEvent | null, organizer: string): Draft[] {
  const live = (ev: JsEvent | null) => (ev && ev.status !== "cancelled" ? ev : null);
  const was = live(before);
  const is = live(after);
  const guests = (participants: unknown): Map<string, Person> =>
    new Map(
      peopleOf(participants)
        .filter((p) => p.attendee && p.agent !== "none" && lower(p.email) !== lower(organizer))
        .map((p) => [lower(p.email), p]),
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
  for (const key of new Set([...Object.keys(wasDays), ...Object.keys(isDays)])) {
    const a = wasDays[key];
    const b = isDays[key];
    if (was && is) {
      const patched = ALL_TOLD.filter((k) => (a && k in a) || (b && k in b));
      const read = (ev: JsEvent, o: Record<string, unknown> | undefined, k: string) =>
        o && k in o ? told(o, k) : k === "start" ? JSON.stringify(key) : told(ev, k);
      if (!isGone(a) && !isGone(b) && patched.some((k) => read(was, a, k) !== read(is, b, k))) changedDays.add(key);
    }
    if ((a && a.participants) || (b && b.participants)) {
      const sets = {
        was: !was || isGone(a) ? new Map<string, Person>() : a?.participants ? guests(a.participants) : wasGuests,
        is: !is || isGone(b) ? new Map<string, Person>() : b?.participants ? guests(b.participants) : isGuests,
      };
      own.set(key, sets);
      for (const [email, p] of [...sets.was, ...sets.is]) if (!everyone.has(email)) everyone.set(email, p);
    } else if (isGone(b) && !isGone(a)) cancelled.push(key);
    else if ((isGone(a) && !isGone(b)) || changedDays.has(key)) asked.push(key);
  }
  if (everyone.size > MAX_GUESTS) throw new JmapError("forbidden", `the event has more than ${MAX_GUESTS} guests`);
  if (everyone.size * own.size > MAX_PAIRS) throw new JmapError("forbidden", "the event has too many guests and changed days");

  const changed = !!was && !!is && seriesTold(was) !== seriesTold(is);
  const drafts = new Map<string, Draft>();
  const add = (p: Person, d: Omit<Draft, "to">) => {
    const id = JSON.stringify([d.method, d.keys, d.without, d.fresh]);
    const draft = drafts.get(id);
    if (draft) draft.to.push(p);
    else drafts.set(id, { ...d, to: [p] });
  };
  for (const [email, person] of everyone) {
    const p = isGuests.get(email) ?? person;
    const wasIn = wasGuests.has(email);
    const isIn = isGuests.has(email);
    if (isIn && (!wasIn || changed)) {
      const without = [...own].filter(([key, s]) => !s.is.has(email) && !isGone(isDays[key])).map(([key]) => key).sort();
      add(p, { method: "REQUEST", keys: null, without, fresh: !wasIn });
      continue;
    }
    if (wasIn && !isIn) add(p, { method: "CANCEL", keys: null, without: [], fresh: false });
    // Taken off the series, the days kept are new to them.
    const ask = wasIn && isIn ? [...asked] : [];
    const cancel = wasIn && isIn ? [...cancelled] : [];
    for (const [key, s] of own) {
      const a = s.was.has(email) && !(wasIn && !isIn);
      const b = s.is.has(email);
      if (b && (!a || changedDays.has(key))) ask.push(key);
      else if (a && !b) cancel.push(key);
    }
    if (ask.length) add(p, { method: "REQUEST", keys: ask.sort(), without: [], fresh: !wasIn && ![...own.values()].some((s) => s.was.has(email)) });
    if (cancel.length) add(p, { method: "CANCEL", keys: cancel.sort(), without: [], fresh: false });
  }
  // Those who are to come hear of it first: when that can't be sent, nobody has
  // been told anything yet.
  return [...drafts.values()].sort((a, b) => Number(a.method === "CANCEL") - Number(b.method === "CANCEL"));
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

const addressOf = (p: ParsedLine) => lower(p.value.replace(/^mailto:/i, ""));

/** Turns VEVENTs into a message: only the lines in `lines`, and of the attendees only `attendees`. */
function calendarData(
  method: ItipMessage["method"],
  tree: Component[],
  events: Component[],
  lines: Set<string>,
  opts: { attendees?: Set<string>; drop?: string[]; add?: string[] } = {},
): { ics: string; fingerprint: string; content: string } {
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
  const zoneLines = tree
    .flatMap((c) => c.children)
    .filter((c) => c.type === "VTIMEZONE" && zones.has(prop(c, "TZID")?.value.trim() ?? ""))
    .flatMap(rawComponent);
  const all = ["BEGIN:VCALENDAR", "PRODID:-//Bulwark//legacy-proxy//EN", "VERSION:2.0", "CALSCALE:GREGORIAN", `METHOD:${method}`, ...zoneLines, ...out.flat(), "END:VCALENDAR"];
  const said = out.flat().filter((l) => !/^(DTSTAMP|LAST-MODIFIED|CREATED)[;:]/.test(l));
  const hash = (xs: string[]) => crypto.createHash("sha256").update([method, ...xs].join("\n")).digest("base64url");
  return {
    ics: all.map((l) => fold(l.replace(/[\r\n]+/g, " "))).join("\r\n") + "\r\n",
    fingerprint: hash(said),
    content: hash(said.filter((l) => !/^UID[;:]/.test(l))),
  };
}

/** The VEVENTs of a written event for these days, or the event itself. */
function pick(tree: Component[], ev: JsEvent, keys: string[] | null): Component[] {
  const events = tree.flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
  if (keys === null) return events.filter((v) => !prop(v, "RECURRENCE-ID"));
  const wanted = new Set(keys);
  return events.filter((v) => wanted.has(occurrenceKey(v, (ev.timeZone as string | null) ?? null) ?? ""));
}

function message(
  m: Pick<ItipMessage, "method" | "from" | "to" | "kind" | "about" | "repeats">,
  data: { ics: string; fingerprint: string; content: string },
): ItipMessage {
  const whom = [m.from, ...m.to.map((p) => p.email)].map(lower).sort().join();
  const hash = (s: string) => crypto.createHash("sha256").update(`${s}\n${whom}`).digest("base64url");
  return { ...m, ics: data.ics, fingerprint: hash(data.fingerprint), content: hash(data.content) };
}

/**
 * The invitations and cancellations a change of a meeting the user organizes
 * calls for: `before` null for a new one, `after` null for a deleted one,
 * which goes out with `sequence`.
 */
export async function messagesToGuests(
  before: StoredEvent | null,
  after: StoredEvent | null,
  organizer: string,
  sequence: number,
): Promise<ItipMessage[]> {
  const out: ItipMessage[] = [];
  const over = after === null || after.event.status === "cancelled";
  for (const d of draftsForGuests(before?.event ?? null, after?.event ?? null, organizer)) {
    const src = d.method === "REQUEST" ? after! : before!;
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
    const to = d.to.map(({ name, email }) => ({ name, email }));
    const about = d.keys ? occurrence(ev, d.keys[0]!) : ev;
    const repeats = !d.keys && !!ev.recurrenceRule;
    if (d.method === "REQUEST") {
      const events = d.keys ? pick(tree, ev, d.keys) : tree.flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
      out.push(message({ method: "REQUEST", from: organizer, to, kind: d.fresh ? "invitation" : "update", about, repeats }, calendarData("REQUEST", tree, events, GUEST_LINES)));
      continue;
    }
    // STATUS:CANCELLED is for what takes place for nobody any more; a guest
    // taken off a meeting that goes on gets none (RFC 5546 §3.2.5).
    const nobody = over || (d.keys?.every((k) => isGone(overridesOf(after!.event)[k])) ?? false);
    out.push(message(
      { method: "CANCEL", from: organizer, to, kind: "cancellation", about, repeats },
      calendarData("CANCEL", tree, pick(tree, ev, d.keys), GUEST_LINES, {
        drop: ["STATUS"],
        ...(nobody ? { add: ["STATUS:CANCELLED"] } : {}),
        attendees: new Set(to.map((p) => lower(p.email))),
      }),
    ));
  }
  return out;
}

const isAnswer = (s: string): s is Answer => s === "accepted" || s === "tentative" || s === "declined";
/** The organizer counts on somebody who gave this answer. */
const isComing = (s: string) => s === "accepted" || s === "tentative";

/**
 * The answers a change of somebody else's meeting calls for, for each of the
 * user's addresses (`mine`) that is invited. Deleting the copy (`after` null),
 * or one day of it, declines what was accepted.
 */
export async function messagesToOrganizer(before: StoredEvent | null, after: StoredEvent | null, mine: (email: string) => boolean): Promise<ItipMessage[]> {
  const src = after ?? before!;
  const organizer = organizerOf(src.event);
  if (!organizer || src.event.status === "cancelled") return [];
  const out: ItipMessage[] = [];
  const own = new Map(everybody(src.event).filter((p) => p.attendee && mine(p.email)).map((p) => [lower(p.email), p]));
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
    const days = new Map<string, Answer>();
    for (const key of new Set([...Object.keys(before ? overridesOf(before.event) : {}), ...Object.keys(after ? overridesOf(after.event) : {})])) {
      const a = before ? dayStatus(before.event, key) : "needs-action";
      const b = after ? dayStatus(after.event, key) : "gone";
      // Left out by the organizer before the copy was stored: nothing to answer.
      const answer = b === "gone" ? (isComing(a) ? "declined" : null) : isAnswer(b) ? b : null;
      if (answer && answer !== a && answer !== all) days.set(key, answer);
    }
    const answers: [Answer, string[] | null][] = all ? [[all, null]] : [];
    for (const answer of new Set(days.values())) answers.push([answer, [...days].filter(([, x]) => x === answer).map(([k]) => k).sort()]);
    for (const [answer, keys] of answers) {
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
      const tree = await componentsInSlices(await eventToIcalInSlices(ev, src.ics, { keepSequence: true }));
      // A copy that holds single days only (no series) names its day itself.
      const single = typeof ev.recurrenceId === "string" ? [ev.recurrenceId] : null;
      const zone = (ev.recurrenceIdTimeZone as string | null) ?? (ev.timeZone as string | null) ?? null;
      const events = single && !keys
        ? tree.flatMap((c) => c.children).filter((c) => c.type === "VEVENT" && occurrenceKey(c, zone) === single[0])
        : pick(tree, ev, keys);
      out.push(message(
        {
          method: "REPLY", from: me.email, to: [{ name: organizer.name, email: organizer.email }], kind: answer,
          about: keys ? occurrence(ev, keys[0]!) : ev, repeats: !keys && !!ev.recurrenceRule,
        },
        calendarData("REPLY", tree, events, ANSWER_LINES, { attendees: new Set([email]), add: ["REQUEST-STATUS:2.0;Success"] }),
      ));
    }
  }
  return out;
}

/** Whether `after` names people `before` doesn't. */
export function namesNewPeople(before: JsEvent | null, after: JsEvent): boolean {
  const had = new Set(before ? everybody(before).map((p) => lower(p.email)) : []);
  return everybody(after).some((p) => !had.has(lower(p.email)));
}
