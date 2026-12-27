// An organizer's newer version of a meeting, put over the copy in a guest's
// calendar (RFC 5546 §3.2.2.3). The calendar data is the organizer's, its text
// included; the guest's own answer, alarms and categories stay.
//
// Works on the lines of both files rather than on converted events, so that
// SEQUENCE, DTSTAMP and everything the conversion doesn't know arrive as sent.

import { fold, type ParsedLine } from "../carddav/vcard.js";
import { occurrenceKey, prop, rawComponent, versionOf, whenOf, whenOfSlot, zoneOfStart, type Component } from "./ical.js";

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
 * the series or another day. `mine` holds the guest's addresses in lower case.
 */
export function takeOver(stored: Component[], sent: Component[], mine: Set<string>): { ics: string } | "current" | "otherDays" {
  const have = eventsOf(stored);
  const master = have.find((v) => !prop(v, "RECURRENCE-ID"));
  const zone = master ? zoneOfStart(master) : have[0] ? zoneOfStart(have[0], "RECURRENCE-ID") : null;
  const keyOf = (v: Component) => occurrenceKey(v, zone);
  const byKey = new Map(have.map((v) => [keyOf(v), v]));
  const came = eventsOf(sent);
  const newMaster = came.find((v) => !prop(v, "RECURRENCE-ID"));
  if (!master && (newMaster || !came.some((v) => byKey.has(keyOf(v))))) return "otherDays";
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
      const day = ["RECURRENCE-ID", "DTSTART", "DTEND", "DURATION"];
      const texts = newMaster!.props.filter((p) => !day.includes(p.name) && !["RRULE", "RDATE", "EXDATE"].includes(p.name));
      out.set(key, merge({ type: "VEVENT", props: [...v.props.filter((p) => day.includes(p.name)), ...texts], children: newMaster!.children }, v, mine, false));
    } else out.set(key, v);
  }

  const children = (tree: Component[], type: string) => tree.flatMap((c) => c.children).filter((c) => c.type === type);
  const nameOf = (z: Component) => prop(z, "TZID")?.value.trim();
  const zones = new Map([...children(stored, "VTIMEZONE"), ...children(sent, "VTIMEZONE")].map((z) => [nameOf(z), z]));
  const calendarLines = (stored.find((c) => c.type === "VCALENDAR")?.props ?? []).filter((p) => p.name.startsWith("X-"));
  const ics = rawComponent({
    type: "VCALENDAR",
    props: [
      { name: "VERSION", params: {}, value: "2.0" },
      { name: "PRODID", params: {}, value: "-//Bulwark//legacy-proxy//EN" },
      { name: "CALSCALE", params: {}, value: "GREGORIAN" },
      ...calendarLines,
    ],
    children: [...zones.values(), ...out.values()],
  }).map((l) => fold(l.replace(/[\r\n]+/g, " "))).join("\r\n") + "\r\n";
  return { ics };
}
