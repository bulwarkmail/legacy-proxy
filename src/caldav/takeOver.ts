// An organizer's newer version of a meeting, put over the copy in a guest's
// calendar (RFC 5546 §3.2.2.3). The calendar data is the organizer's, its text
// included; the guest's own answer, alarms and categories stay.
//
// Works on the lines of both files rather than on converted events, so that
// SEQUENCE, DTSTAMP and everything the conversion doesn't know arrive as sent.

import { fold, unescapeValue, type ParsedLine } from "../carddav/vcard.js";
import { JmapError } from "../jmap/errors.js";
import type { Steps } from "../util/slices.js";
import { dateKeys, daysOfSeries, lineOfSlot, occurrenceKey, prop, rawComponent, schedulingEmail, slotLines, startKey, versionOf, whenOf, whenOfSlot, zoneOfStart, type Component } from "./ical.js";

export const eventsOf = (tree: Component[]) => tree.flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
export const addressOf = (p: ParsedLine) => (schedulingEmail(p) ?? p.value.replace(/^mailto:/i, "")).toLowerCase();

/** RFC 5545 §3.3.8: an INTEGER goes no higher. */
export const MAX_SEQUENCE = 2 ** 31 - 1;

/** Whether every VEVENT says when it is and which version it is, in numbers that can be compared. */
export function isUsable(tree: Component[]): boolean {
  const events = eventsOf(tree);
  return events.length > 0 && events.every((v) => {
    const sequence = prop(v, "SEQUENCE")?.value.trim() ?? "0";
    return /^\d{1,10}$/.test(sequence) && Number(sequence) <= MAX_SEQUENCE && whenOf(v) !== "" && (!prop(v, "RECURRENCE-ID") || occurrenceKey(v, null) !== null);
  });
}

/** RFC 5546 §2.1.5: a higher SEQUENCE, or the same one written later. */
function isNewer(a: Component, b: Component): boolean {
  const x = versionOf(a);
  const y = versionOf(b);
  return x.sequence > y.sequence || (x.sequence === y.sequence && x.stamp > y.stamp);
}

// The guest's own lines of an event.
const OWN = new Set(["CATEGORIES", "TRANSP", "CLASS", "COLOR"]);
// X- lines that belong to the organizer's version, so an old one goes with it.
const ORGANIZERS_X = /^X-(ALT-DESC|GOOGLE-|MICROSOFT-|MS-)/;

// What the proxy writes down for itself. None of it is taken from a mail.
const OURS = "X-BULWARK-";
/** The RECURRENCE-ID of a day that is stored as an event of its own, once a mail told it. */
const DAY = `${OURS}RECURRENCE-ID`;
/** In a series: the days that were in the calendar before it, which stay with each new version (see keptDays). */
const KEPT = `${OURS}KEPT`;
/** Those of them that the organizer had taken out of the series already then. */
const KEPT_EXCLUDED = `${OURS}KEPT-EXCLUDED`;

const mineIn = (c: Component | undefined, mine: Set<string>) => c?.props.find((p) => p.name === "ATTENDEE" && mine.has(addressOf(p)));
const withoutScheduling = (params: ParsedLine["params"]) => Object.fromEntries(Object.entries(params).filter(([k]) => !k.startsWith("SCHEDULE-")));

/**
 * `sent` with the guest's own parts of `kept`, their copy of the same event or
 * day (for a day without one, the series). `asked`: it takes place at another
 * time than they answered for, so the answer is open again.
 */
function merge(sent: Component, kept: Component, mine: Set<string>, asked: boolean): Component {
  const me = mineIn(kept, mine);
  const answer = asked ? "NEEDS-ACTION" : me?.params.PARTSTAT?.[0] ?? "NEEDS-ACTION";
  const names = new Set(sent.props.map((p) => p.name));
  const agent = prop(kept, "ORGANIZER")?.params["SCHEDULE-AGENT"];
  const answers = new Map(kept.props.filter((p) => p.name === "ATTENDEE").map((p) => [addressOf(p), p.params.PARTSTAT?.[0]]));
  const props = sent.props.filter((p) => !OWN.has(p.name) && !p.name.startsWith(OURS) && p.name !== "LAST-MODIFIED").map((p) => {
    if (p.name === "ORGANIZER") return { ...p, params: { ...withoutScheduling(p.params), ...(agent ? { "SCHEDULE-AGENT": agent } : {}) } };
    if (p.name !== "ATTENDEE") return p;
    const params = withoutScheduling(p.params);
    if (mine.has(addressOf(p))) return { ...p, params: { ...params, PARTSTAT: [answer] } };
    // Many programs leave out what the other guests answered. In a calendar
    // several people share, their answers are stored here.
    const told = params.PARTSTAT?.[0]?.toUpperCase() ?? "NEEDS-ACTION";
    const stored = asked || told !== "NEEDS-ACTION" ? undefined : answers.get(addressOf(p));
    return { ...p, params: stored ? { ...params, PARTSTAT: [stored] } : params };
  });
  // Invited through a list, or forwarded: the organizer doesn't name them.
  if (me && !mineIn(sent, mine)) props.push({ ...me, params: { ...me.params, PARTSTAT: [answer] } });

  props.push(...kept.props.filter((p) => OWN.has(p.name) || (p.name.startsWith("X-") && !names.has(p.name) && !ORGANIZERS_X.test(p.name))));
  props.push({ name: "LAST-MODIFIED", params: {}, value: new Date().toISOString().replace(/[-:]|\.\d{3}/g, "") });
  return {
    type: "VEVENT",
    props,
    children: [...sent.children.filter((c) => c.type !== "VALARM"), ...kept.children.filter((c) => c.type === "VALARM")],
  };
}

/**
 * `maxLines`: what a file may have, as a day only the guest changed has all
 * the people of the series. `maxMs`: how long working out one copy may take,
 * without what others had of that time. Past either, nothing is stored. Tests
 * lower them.
 */
export const takeOverLimits = { maxLines: 200_000, maxMs: 5000 };

/** The days of a new file by their key. Throws once they and the series have more lines than a file may have. */
class Days extends Map<string, Component> {
  private lines = 0;

  count(v: Component): Component {
    this.lines += v.props.length;
    if (this.lines > takeOverLimits.maxLines) throw new JmapError("serverFail", "the series has too many days and people to be stored");
    return v;
  }

  override set(key: string, v: Component): this {
    return super.set(key, this.count(v));
  }
}

type Result = { ics: string } | "current" | "otherDays";

/** The events with their keys; those without one are left out. */
function* keyed(events: Component[], keyOf: (v: Component) => string | null): Steps<[string, Component][]> {
  const out: [string, Component][] = [];
  for (const [i, v] of events.entries()) {
    if (i % 100 === 99) yield;
    const key = keyOf(v);
    if (key !== null) out.push([key, v]);
  }
  return out;
}

const WHEN = ["RECURRENCE-ID", "DTSTART", "DTEND", "DURATION"];
const whenLines = (v: Component) => v.props.filter((p) => WHEN.includes(p.name));
export const repeats = (v: Component) => v.props.some((p) => p.name === "RRULE" || p.name === "RDATE");
export const isCancelled = (v: Component) => prop(v, "STATUS")?.value.trim().toUpperCase() === "CANCELLED";

/** A day of the series `master` with everything the series says, at the time `when`. */
export const dayOf = (master: Component, when: ParsedLine[]): Component => ({
  type: "VEVENT",
  props: [...when, ...master.props.filter((p) => !WHEN.includes(p.name) && !["RRULE", "RDATE", "EXDATE"].includes(p.name))],
  children: master.children,
});

// What a kept day can have of its own, each with the other forms of it that go
// along. The loose ones are left out by programs that don't know them, so a
// day without them has nothing of its own there.
const FIELDS = [["SUMMARY"], ["LOCATION", "GEO", "X-APPLE-STRUCTURED-LOCATION"], ["DESCRIPTION", "X-ALT-DESC", "STYLED-DESCRIPTION"], ["CONFERENCE"], ["STATUS"], ["ATTENDEE"]];
const LOOSE_FIELDS = [["URL"], ["X-GOOGLE-CONFERENCE"], ["ATTACH"], ["PRIORITY"]];

/** What `v` says in the field `name`, written the same way for the same content. */
function sayingOf(v: Component, name: string, mine: Set<string>): string {
  const lines = v.props.filter((p) => p.name === name);
  if (name === "ATTENDEE") return lines.map(addressOf).filter((a) => !mine.has(a)).sort().join("\n");
  if (name === "STATUS") return lines[0]?.value.trim().toUpperCase() || "CONFIRMED";
  return lines.map((p) => unescapeValue(p.value).replace(/\r\n?/g, "\n").trim()).sort().join("\n");
}

/** From when to when a whenOf is, in milliseconds, and whether in whole days; the rest of it says how it repeats. */
export const spanOf = (when: string) => JSON.parse(when) as [from: number, to: number, date: boolean, ...rest: unknown[]];
/** A whenOf without how long it takes. */
const startIn = (when: string) => JSON.stringify(spanOf(when).filter((_, i) => i !== 1));

/**
 * How the guest's days follow a new version of their series: what a day had in
 * common with the series as it was, `was`, is the new version's, its length
 * included, and what it had of its own stays. When it starts never changes.
 */
function dayFollowing(was: Component, now: Component, mine: Set<string>): (key: string, day: Component) => Component {
  const said = new Map([...FIELDS, ...LOOSE_FIELDS].map(([name]) => [name!, sayingOf(was, name!, mine)]));
  return (key, day) => {
    const own = (names: string[], loose: boolean) => {
      const saying = sayingOf(day, names[0]!, mine);
      return saying !== said.get(names[0]!) && !(loose && saying === "");
    };
    const kept = new Set([...FIELDS.filter((f) => own(f, false)), ...LOOSE_FIELDS.filter((f) => own(f, true))].flat());
    if (isNewer(day, now)) for (const name of ["SEQUENCE", "DTSTAMP"]) kept.add(name);
    const [from, to, date] = spanOf(whenOf(day));
    const usual = spanOf(whenOfSlot(was, key));
    const sameLength = to - from === usual[1] - usual[0] && date === usual[2];
    const when = whenLines(day).filter((p) => !sameLength || (p.name !== "DTEND" && p.name !== "DURATION"));
    if (sameLength) when.push(slotLines(now, key).find((p) => p.name === "DURATION")!);
    const base = dayOf(now, when);
    const merged = { ...base, props: [...base.props.filter((p) => !kept.has(p.name)), ...day.props.filter((p) => kept.has(p.name))] };
    return merge(merged, day, mine, whenOf(merged) !== whenOf(day));
  };
}

/**
 * The stored file `stored` with what is newer in `sent`, a REQUEST from its
 * organizer for the same UID; `current` when nothing in it is, `otherDays`
 * when the calendar holds single days of a series and what was sent is about
 * the series or another day. With `addDays` a series goes in beside such days.
 * `mine` holds the guest's addresses in lower case.
 */
export function* takeOver(stored: Component[], sent: Component[], mine: Set<string>, addDays = false): Steps<Result> {
  const have = eventsOf(stored);
  const master = have.find((v) => !prop(v, "RECURRENCE-ID"));
  const plain = master && have.length === 1 && !repeats(master) ? master : undefined;
  const came = eventsOf(sent);
  const newMaster = came.find((v) => !prop(v, "RECURRENCE-ID"));
  if (newMaster && (!master || (plain && repeats(newMaster)))) return yield* addSeries(stored, sent, newMaster, plain, mine, addDays);
  if (!newMaster && plain) return yield* takeDay(stored, sent, plain, mine);
  const zone = master ? zoneOfStart(master) : have[0] ? zoneOfStart(have[0], "RECURRENCE-ID") : null;
  const keyOf = (v: Component) => occurrenceKey(v, zone);
  const byKey = new Map(yield* keyed(have, keyOf));
  const cameDays = yield* keyed(came, keyOf);
  if (!master && !cameDays.some(([key]) => byKey.has(key))) return "otherDays";
  const takesMaster = !!newMaster && !!master && isNewer(newMaster, master);
  const sameTimes = !takesMaster || whenOf(newMaster) === whenOf(master!);
  /** Also when only its length changed. */
  const sameStarts = !takesMaster || startIn(whenOf(newMaster)) === startIn(whenOf(master!));

  // Days the guest took out of their calendar stay out, unless the series moved.
  const takenOut = new Set(master ? yield* dateKeys(master, "EXDATE", zone) : []);
  const removed = sameTimes ? takenOut : new Set<string>();
  const gone = new Set(takesMaster ? yield* dateKeys(newMaster, "EXDATE", zone) : []);

  const out = new Days();
  let series = master;
  let changed = takesMaster;
  if (takesMaster) {
    series = out.count(merge(newMaster, master!, mine, !sameTimes));
    if (sameTimes && [...removed].some((k) => !gone.has(k))) series.props.push(...master!.props.filter((p) => p.name === "EXDATE"));
  }
  for (const [key, v] of cameDays) {
    if (removed.has(key)) continue;
    const before = byKey.get(key);
    const base = before ?? master;
    if (!base) continue;
    // A series update can be newer than the master but older than a stored day.
    if (takesMaster && before && isNewer(before, v)) {
      out.set(key, before);
      continue;
    }
    if (!takesMaster && !isNewer(v, base)) continue;
    yield;
    const usual = before ? whenOf(before) : whenOfSlot(master!, key);
    out.set(key, merge(v, base, mine, whenOf(v) !== usual));
    changed = true;
  }
  if (!changed) return "current";

  if (takesMaster) {
    const days = sameStarts ? yield* keptDays(master!, zone) : new Map<string, boolean>();
    const following = dayFollowing(master!, newMaster, mine);
    for (const [key, wasExcluded] of days) {
      // Taken out by the guest, or by the organizer since, with this version or one before it.
      const day = out.get(key) ?? byKey.get(key);
      const isOff = takenOut.has(key) || (gone.has(key) && !wasExcluded) || (!!day && isCancelled(day));
      if (isOff) days.delete(key);
    }
    for (const [key, v] of byKey) {
      if (out.has(key)) continue;
      yield;
      if (days.has(key)) {
        out.set(key, following(key, v));
        continue;
      }
      if (!takenOut.has(key) && isNewer(v, newMaster)) {
        out.set(key, v);
        continue;
      }
      // The new version has no such day. One the organizer had changed is a
      // plain day again; one only the guest did something to (their answer, an
      // alarm) keeps that, with the new texts.
      const same = (name: string) => prop(v, name)?.value === prop(master!, name)?.value;
      if (!sameTimes || whenOf(v) !== whenOfSlot(master!, key) || gone.has(key) || !["SUMMARY", "DESCRIPTION", "LOCATION", "STATUS"].every(same)) continue;
      out.set(key, merge(dayOf(newMaster, whenLines(v)), v, mine, false));
    }
    series = yield* withDays(series!, newMaster, days, zone, out);
  } else for (const [key, v] of byKey) if (!out.has(key)) out.set(key, v);
  return { ics: yield* fileOf(stored, sent, [...(series ? [series] : []), ...out.values()]) };
}

/** Who the guest is in `v`, and who writes to its organizer, for a merge that keeps nothing else of it. */
const onlyPeople = (v: Component, mine: Set<string>): Component => ({
  type: "VEVENT",
  props: v.props.filter((p) => p.name === "ORGANIZER" || (p.name === "ATTENDEE" && mine.has(addressOf(p)))),
  children: [],
});

const withDay = (v: Component, day: ParsedLine | undefined): Component => ({ ...v, props: [...v.props.filter((p) => p.name !== DAY), ...(day ? [day] : [])] });

/** Which day of the series an event of its own is by its DAY, null when it has none. */
const keptKey = (plain: Component, zone: string | null) => {
  const line = prop(plain, DAY);
  return line ? occurrenceKey({ ...plain, props: [{ ...line, name: "RECURRENCE-ID" }] }, zone) : null;
};

/** The one of the days `came` that an event without RECURRENCE-ID is: known from before, at the same time, or in the same place of the series. */
function* dayLike(plain: Component, came: Component[], zone: string | null): Steps<Component | undefined> {
  const inPlace = yield* keyed(came, (v) => occurrenceKey(v, zone));
  const known = keptKey(plain, zone);
  const start = startKey(plain, zone);
  const atTime = known === null ? (yield* keyed(came, (v) => startKey(v, zone))).find(([key]) => key === start) : undefined;
  return (atTime ?? inPlace.find(([key]) => key === (known ?? start)))?.[1];
}

/**
 * What was sent is about single days, and the calendar holds an event that
 * doesn't repeat: a day of the series as webmails up to 1.26.1 stored it,
 * without its RECURRENCE-ID. It stays one: some servers (Radicale) store no
 * day without its series.
 */
function* takeDay(stored: Component[], sent: Component[], plain: Component, mine: Set<string>): Steps<Result> {
  const day = yield* dayLike(plain, eventsOf(sent), zoneOfStart(plain));
  if (!day) return "otherDays";
  if (!isNewer(day, plain)) return "current";
  const merged = merge(day, plain, mine, whenOf(day) !== whenOf(plain));
  const id = prop(merged, "RECURRENCE-ID")!;
  return { ics: yield* fileOf(stored, sent, [withDay({ ...merged, props: merged.props.filter((p) => p !== id) }, { ...id, name: DAY })]) };
}

/**
 * The series `newMaster`, of which the calendar holds single days only, or as
 * `plain` an event that doesn't repeat: one of its days (see takeDay), or the
 * meeting before it became a series. The guest hasn't answered for the
 * series. What they have stays theirs: a day the mail changes too gets the
 * newer version with their answer, any other stays as it is, also one the
 * series doesn't have.
 */
function* addSeries(stored: Component[], sent: Component[], newMaster: Component, plain: Component | undefined, mine: Set<string>, addDays: boolean): Steps<Result> {
  const zone = zoneOfStart(newMaster);
  const have = eventsOf(stored);
  const came = eventsOf(sent).filter((v) => v !== newMaster);
  let days = new Map<string, Component>();
  let isDay = false;
  /** Taken for a day by its time only: then the mail says what the day is. */
  let isGuess = false;
  if (plain) {
    const known = keptKey(plain, zone);
    // The meeting was a series once and isn't any more: the mail is an old one.
    const [is, was] = [versionOf(plain), versionOf(newMaster)];
    if (known === null && is.sequence > was.sequence && is.stamp > was.stamp) return "current";
    const like = yield* dayLike(plain, came, zone);
    const key = (like && occurrenceKey(like, zone)) ?? known ?? startKey(plain, zone);
    if (key === null) return "otherDays";
    isDay = known !== null || !!like || (yield* daysOfSeries(newMaster, new Set([key]))).slots.has(key);
    isGuess = isDay && known === null;
    days.set(key, withDay({ ...plain, props: [lineOfSlot("RECURRENCE-ID", newMaster, key), ...plain.props] }, undefined));
  } else days = new Map(yield* keyed(have, (v) => occurrenceKey(v, zone)));
  if (!isDay && !addDays) return "otherDays";

  const nobody = onlyPeople(have[0]!, mine);
  const out = new Days();
  const series = out.count(merge(newMaster, nobody, mine, true));
  for (const [key, v] of yield* keyed(came, (v) => occurrenceKey(v, zone))) {
    yield;
    const kept = days.get(key);
    if (!kept) out.set(key, merge(v, nobody, mine, true));
    else if (isGuess || isNewer(v, kept)) out.set(key, merge(v, kept, mine, whenOf(v) !== whenOf(kept)));
  }
  const answerIn = (v: Component) => mineIn(v, mine)?.params.PARTSTAT?.[0]?.toUpperCase();
  const isOwn = (p: ParsedLine) => (OWN.has(p.name) || p.name.startsWith("X-")) && !["OPAQUE", "PUBLIC"].includes(p.value.toUpperCase());
  for (const [key, kept] of days) {
    if (out.has(key)) continue;
    yield;
    if (!isGuess) {
      out.set(key, { ...kept, props: [lineOfSlot("RECURRENCE-ID", newMaster, key), ...kept.props.filter((p) => p.name !== "RECURRENCE-ID")] });
      continue;
    }
    const day = dayOf(newMaster, slotLines(newMaster, key));
    const merged = merge(day, kept, mine, whenOf(day) !== whenOf(kept));
    if (answerIn(merged) !== answerIn(series) || kept.children.some((c) => c.type === "VALARM") || kept.props.some(isOwn)) out.set(key, merged);
  }
  const excluded = new Set(yield* dateKeys(newMaster, "EXDATE", zone));
  const kept = new Map([...days.keys()].filter((key) => out.has(key)).map((key) => [key, excluded.has(key)]));
  return { ics: yield* fileOf(stored, sent, [yield* withDays(series, newMaster, kept, zone, out), ...out.values()]) };
}

/** The days of a stored series that were in the calendar before it (KEPT), and whether the series excluded them then. */
function* keptDays(master: Component, zone: string | null): Steps<Map<string, boolean>> {
  const excluded = new Set(yield* dateKeys(master, KEPT_EXCLUDED, zone));
  return new Map((yield* dateKeys(master, KEPT, zone)).map((key) => [key, excluded.has(key)]));
}

/**
 * The series with the guest's `days`: written down as KEPT, and as a date of
 * its own where `newMaster` doesn't have the day. Days in `out` that are
 * neither, as the organizer cancelled one of those dates, go.
 */
function* withDays(series: Component, newMaster: Component, days: Map<string, boolean>, zone: string | null, out: Map<string, Component>): Steps<Component> {
  const { slots } = yield* daysOfSeries(newMaster, new Set([...days.keys(), ...out.keys()]));
  for (const [key, v] of out) if (!days.has(key) && !slots.has(key) && isCancelled(v)) out.delete(key);
  const extra = new Set([...days.keys()].filter((key) => !slots.has(key)));
  for (const [key, v] of out) {
    if (!slots.has(key) && !isCancelled(v) && isNewer(v, newMaster)) extra.add(key);
  }
  const props: ParsedLine[] = [];
  for (const p of series.props) {
    if (p.name === KEPT || p.name === KEPT_EXCLUDED) continue;
    if (p.name !== "EXDATE" || extra.size === 0) props.push(p);
    else {
      const dates = p.value.split(",");
      const left: string[] = [];
      for (const [i, value] of dates.entries()) {
        if (i % 100 === 99) yield;
        const [key] = yield* dateKeys({ type: "VEVENT", props: [{ ...p, value }], children: [] }, "EXDATE", zone);
        if (key === undefined || !extra.has(key)) left.push(value);
      }
      if (left.length) props.push({ ...p, value: left.join(",") });
    }
  }
  const datesLine = (name: string, keys: string[]) => {
    const [first, ...more] = keys.map((key) => lineOfSlot(name, newMaster, key));
    if (first) props.push({ ...first, value: [first, ...more].map((l) => l.value).join(",") });
  };
  for (const key of extra) props.push(lineOfSlot("RDATE", newMaster, key));
  datesLine(KEPT, [...days.keys()]);
  datesLine(KEPT_EXCLUDED, [...days].filter(([, wasExcluded]) => wasExcluded).map(([key]) => key));
  return { ...series, props };
}


/** The calendar file with these events, and the zones and calendar lines of both. */
function* fileOf(stored: Component[], sent: Component[], events: Component[]): Steps<string> {
  const children = (tree: Component[], type: string) => tree.flatMap((c) => c.children).filter((c) => c.type === type);
  const nameOf = (z: Component) => prop(z, "TZID")?.value.trim();
  const zones = new Map([...children(stored, "VTIMEZONE"), ...children(sent, "VTIMEZONE")].map((z) => [nameOf(z), z]));
  const calendarLines = (stored.find((c) => c.type === "VCALENDAR")?.props ?? []).filter((p) => p.name.startsWith("X-"));
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Bulwark//legacy-proxy//EN", "CALSCALE:GREGORIAN"];
  for (const c of [{ type: "", props: calendarLines, children: [] }, ...zones.values(), ...events]) {
    yield;
    const own = c.type ? rawComponent(c) : rawComponent(c).slice(1, -1);
    for (const l of own) lines.push(fold(l.replace(/[\r\n]+/g, " ")));
  }
  return [...lines, "END:VCALENDAR", ""].join("\r\n");
}
