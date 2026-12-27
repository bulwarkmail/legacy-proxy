// An organizer's newer version of a meeting, put over the copy in a guest's
// calendar (RFC 5546 §3.2.2.3). The calendar data is the organizer's, its text
// included; the guest's own answer, alarms and categories stay.
//
// Works on the lines of both files rather than on converted events, so that
// SEQUENCE, DTSTAMP and everything the conversion doesn't know arrive as sent.

import { fold, type ParsedLine } from "../carddav/vcard.js";
import { isSlot, lineOfSlot, occurrenceKey, prop, rawComponent, slotLines, startKey, versionOf, whenOf, whenOfSlot, zoneOfStart, type Component } from "./ical.js";

const eventsOf = (tree: Component[]) => tree.flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
const addressOf = (p: ParsedLine) => p.value.replace(/^mailto:/i, "").toLowerCase();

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
  const props = sent.props.filter((p) => !OWN.has(p.name) && p.name !== "LAST-MODIFIED").map((p) => {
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
 * The stored file `stored` with what is newer in `sent`, a REQUEST from its
 * organizer for the same UID; `current` when nothing in it is, `otherDays`
 * when the calendar holds single days of a series and what was sent is about
 * the series or another day. With `addDays` a series goes in beside such days.
 * `mine` holds the guest's addresses in lower case.
 */
export function takeOver(stored: Component[], sent: Component[], mine: Set<string>, addDays = false): { ics: string } | "current" | "otherDays" {
  const have = eventsOf(stored);
  const master = have.find((v) => !prop(v, "RECURRENCE-ID"));
  const plain = master && have.length === 1 && !repeats(master) ? master : undefined;
  const came = eventsOf(sent);
  const newMaster = came.find((v) => !prop(v, "RECURRENCE-ID"));
  if (newMaster && (!master || (plain && repeats(newMaster)))) return addSeries(stored, sent, newMaster, plain, mine, addDays);
  if (!newMaster && plain) return takeDay(stored, sent, plain, mine);
  const zone = master ? zoneOfStart(master) : have[0] ? zoneOfStart(have[0], "RECURRENCE-ID") : null;
  const keyOf = (v: Component) => occurrenceKey(v, zone);
  const byKey = new Map(have.map((v) => [keyOf(v), v]));
  if (!master && !came.some((v) => byKey.has(keyOf(v)))) return "otherDays";
  const takesMaster = !!newMaster && !!master && isNewer(newMaster, master);
  const sameTimes = !takesMaster || whenOf(newMaster) === whenOf(master!);

  // Days the guest took out of their calendar stay out, unless the series moved.
  const datesOut = (v: Component | undefined) =>
    (v?.props ?? []).filter((p) => p.name === "EXDATE").flatMap((p) =>
      p.value.split(",").map((value) => keyOf({ type: "VEVENT", props: [{ ...p, name: "RECURRENCE-ID", value }], children: [] })));
  const removed = new Set(sameTimes ? datesOut(master) : []);

  const out = new Map<string | null, Component>();
  let changed = false;
  if (master) {
    let kept = master;
    if (takesMaster) {
      kept = merge(newMaster, master, mine, !sameTimes);
      if (sameTimes) {
        const gone = new Set(datesOut(newMaster));
        if ([...removed].some((k) => !gone.has(k))) kept.props.push(...master.props.filter((p) => p.name === "EXDATE"));
      }
      changed = true;
    }
    out.set(null, kept);
  }
  for (const v of came) {
    if (v === newMaster) continue;
    const key = keyOf(v);
    if (key === null || removed.has(key)) continue;
    const before = byKey.get(key);
    const base = before ?? master;
    if (!base || !(takesMaster || isNewer(v, base))) continue;
    const usual = before ? whenOf(before) : whenOfSlot(master!, key);
    out.set(key, merge(v, base, mine, whenOf(v) !== usual));
    changed = true;
  }
  if (!changed) return "current";

  for (const [key, v] of byKey) {
    if (key === null || out.has(key)) continue;
    if (takesMaster) {
      // The new version has no such day. One the organizer had changed is a
      // plain day again; one only the guest did something to (their answer, an
      // alarm) keeps that, with the new texts.
      const same = (name: string) => prop(v, name)?.value === prop(master!, name)?.value;
      if (!sameTimes || whenOf(v) !== whenOfSlot(master!, key) || !["SUMMARY", "DESCRIPTION", "LOCATION", "STATUS"].every(same)) continue;
      if (new Set(datesOut(newMaster)).has(key)) continue;
      out.set(key, merge(dayOf(newMaster!, v.props.filter((p) => WHEN.includes(p.name))), v, mine, false));
    } else out.set(key, v);
  }

  return { ics: fileOf(stored, sent, [...out.values()]) };
}

const WHEN = ["RECURRENCE-ID", "DTSTART", "DTEND", "DURATION"];
const repeats = (v: Component) => v.props.some((p) => p.name === "RRULE" || p.name === "RDATE");

/** A day of the series `master` with everything the series says, at the time `when`. */
const dayOf = (master: Component, when: ParsedLine[]): Component => ({
  type: "VEVENT",
  props: [...when, ...master.props.filter((p) => !WHEN.includes(p.name) && !["RRULE", "RDATE", "EXDATE"].includes(p.name))],
  children: master.children,
});

/** Who the guest is in `v`, and who writes to its organizer, for a merge that keeps nothing else of it. */
const onlyPeople = (v: Component, mine: Set<string>): Component => ({
  type: "VEVENT",
  props: v.props.filter((p) => p.name === "ORGANIZER" || (p.name === "ATTENDEE" && mine.has(addressOf(p)))),
  children: [],
});

/** The RECURRENCE-ID of a day that is stored as an event of its own, once a mail told it. */
const DAY = "X-BULWARK-RECURRENCE-ID";
const withDay = (v: Component, day: ParsedLine | undefined): Component => ({ ...v, props: [...v.props.filter((p) => p.name !== DAY), ...(day ? [day] : [])] });

/** Which day of the series an event of its own is by its DAY, null when it has none. */
const keptKey = (plain: Component, zone: string | null) => {
  const line = prop(plain, DAY);
  return line ? occurrenceKey({ ...plain, props: [{ ...line, name: "RECURRENCE-ID" }] }, zone) : null;
};

/** The one of the days `came` that an event without RECURRENCE-ID is: known from before, at the same time, or in the same place of the series. */
const dayLike = (plain: Component, came: Component[], zone: string | null) => {
  const kept = keptKey(plain, zone);
  if (kept !== null) return came.find((v) => occurrenceKey(v, zone) === kept);
  const start = startKey(plain, zone);
  return came.find((v) => startKey(v, zone) === start) ?? came.find((v) => occurrenceKey(v, zone) === start);
};

/**
 * What was sent is about single days, and the calendar holds an event that
 * doesn't repeat: a day of the series as webmails up to 1.26.1 stored it,
 * without its RECURRENCE-ID. It stays one: some servers (Radicale) store no
 * day without its series.
 */
function takeDay(stored: Component[], sent: Component[], plain: Component, mine: Set<string>): { ics: string } | "current" | "otherDays" {
  const day = dayLike(plain, eventsOf(sent), zoneOfStart(plain));
  if (!day) return "otherDays";
  if (!isNewer(day, plain)) return "current";
  const merged = merge(day, plain, mine, whenOf(day) !== whenOf(plain));
  const id = prop(merged, "RECURRENCE-ID")!;
  return { ics: fileOf(stored, sent, [withDay({ ...merged, props: merged.props.filter((p) => p !== id) }, { ...id, name: DAY })]) };
}

/**
 * The series `newMaster`, of which the calendar holds single days only, or as
 * `plain` an event that doesn't repeat: one of its days (see takeDay), or the
 * meeting before it became a series. The guest hasn't answered for the
 * series. What they have stays theirs: a day the mail changes too gets the
 * newer version with their answer, any other stays as it is, also one the
 * series doesn't have.
 */
function addSeries(stored: Component[], sent: Component[], newMaster: Component, plain: Component | undefined, mine: Set<string>, addDays: boolean): { ics: string } | "current" | "otherDays" {
  const zone = zoneOfStart(newMaster);
  const keyOf = (v: Component) => occurrenceKey(v, zone);
  const have = eventsOf(stored);
  const came = eventsOf(sent).filter((v) => v !== newMaster);
  const days = new Map<string, Component>();
  let isDay = false;
  /** Taken for a day by its time only: then the mail says what the day is. */
  let isGuess = false;
  if (plain) {
    const known = keptKey(plain, zone);
    // The meeting was a series once and isn't any more: the mail is an old one.
    const [is, was] = [versionOf(plain), versionOf(newMaster)];
    if (known === null && is.sequence > was.sequence && is.stamp > was.stamp) return "current";
    const like = dayLike(plain, came, zone);
    const key = (like && keyOf(like)) ?? known ?? startKey(plain, zone);
    if (key === null) return "otherDays";
    isDay = known !== null || !!like || isSlot(newMaster, key);
    isGuess = isDay && known === null;
    days.set(key, withDay({ ...plain, props: [lineOfSlot("RECURRENCE-ID", newMaster, key), ...plain.props] }, undefined));
  } else for (const v of have) if (keyOf(v) !== null) days.set(keyOf(v)!, v);
  if (!isDay && !addDays) return "otherDays";

  const series = merge(newMaster, onlyPeople(have[0]!, mine), mine, true);
  const out = new Map<string, Component>();
  for (const v of came) {
    const key = keyOf(v);
    if (key === null) continue;
    const kept = days.get(key);
    if (!kept) out.set(key, merge(v, onlyPeople(have[0]!, mine), mine, true));
    else if (isGuess || isNewer(v, kept)) out.set(key, merge(v, kept, mine, whenOf(v) !== whenOf(kept)));
  }
  const answerIn = (v: Component) => mineIn(v, mine)?.params.PARTSTAT?.[0]?.toUpperCase();
  const isOwn = (p: ParsedLine) => (OWN.has(p.name) || p.name.startsWith("X-")) && !["OPAQUE", "PUBLIC"].includes(p.value.toUpperCase());
  for (const [key, kept] of days) {
    if (out.has(key)) continue;
    if (!isGuess) {
      out.set(key, { ...kept, props: [lineOfSlot("RECURRENCE-ID", newMaster, key), ...kept.props.filter((p) => p.name !== "RECURRENCE-ID")] });
      continue;
    }
    const day = dayOf(newMaster, slotLines(newMaster, key));
    const merged = merge(day, kept, mine, whenOf(day) !== whenOf(kept));
    if (answerIn(merged) !== answerIn(series) || kept.children.some((c) => c.type === "VALARM") || kept.props.some(isOwn)) out.set(key, merged);
  }
  // A day the series doesn't have is only there as a date of its own.
  for (const key of days.keys()) {
    if (isSlot(newMaster, key)) continue;
    series.props = series.props.flatMap((p) => (p.name === "EXDATE" ? without(p, key, zone) : [p]));
    series.props.push(lineOfSlot("RDATE", newMaster, key));
  }
  return { ics: fileOf(stored, sent, [series, ...out.values()]) };
}

/** An EXDATE line without the date `key`, none when it had no other. */
function without(line: ParsedLine, key: string, zone: string | null): ParsedLine[] {
  const dates = line.value.split(",").filter((value) => occurrenceKey({ type: "VEVENT", props: [{ ...line, name: "RECURRENCE-ID", value }], children: [] }, zone) !== key);
  return dates.length ? [{ ...line, value: dates.join(",") }] : [];
}

/** The calendar file with these events, and the zones and calendar lines of both. */
function fileOf(stored: Component[], sent: Component[], events: Component[]): string {
  const children = (tree: Component[], type: string) => tree.flatMap((c) => c.children).filter((c) => c.type === type);
  const nameOf = (z: Component) => prop(z, "TZID")?.value.trim();
  const zones = new Map([...children(stored, "VTIMEZONE"), ...children(sent, "VTIMEZONE")].map((z) => [nameOf(z), z]));
  const calendarLines = (stored.find((c) => c.type === "VCALENDAR")?.props ?? []).filter((p) => p.name.startsWith("X-"));
  return rawComponent({
    type: "VCALENDAR",
    props: [
      { name: "VERSION", params: {}, value: "2.0" },
      { name: "PRODID", params: {}, value: "-//Bulwark//legacy-proxy//EN" },
      { name: "CALSCALE", params: {}, value: "GREGORIAN" },
      ...calendarLines,
    ],
    children: [...zones.values(), ...events],
  }).map((l) => fold(l.replace(/[\r\n]+/g, " "))).join("\r\n") + "\r\n";
}
