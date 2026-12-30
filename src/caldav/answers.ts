// A guest's answer to the user's own meeting, from a mail (METHOD:REPLY, RFC
// 5546 §3.2.3), put into the organizer's copy where no calendar server does
// that. Only what the guest can say for themselves is taken from the mail:
// their status and a comment. Works on the stored lines, as takeOver.ts.

import { fold, unescapeValue, type ParsedLine } from "../carddav/vcard.js";
import { JmapError } from "../jmap/errors.js";
import type { Steps } from "../util/slices.js";
import { ANSWERED, ASKED, COMMENT, commentOn, daysOfSeries, occurrenceKey, prop, rawComponent, schedulingEmail, slotLines, startKey, versionOf, whenOf, whenOfSlot, zoneOfStart, type Component } from "./ical.js";
import { addressOf, dayOf, eventsOf, isCancelled, MAX_SEQUENCE, spanOf, takeOverLimits, repeats } from "./takeOver.js";

const MAX_COMMENT = 2000;
/**
 * An answer dated further ahead than this was written by a clock that is
 * wrong: later ones are taken all the same. One that is a little ahead still
 * tells which of the guest's answers came first.
 */
const MAX_AHEAD_MS = 60 * 60_000;

/** In the order that counts when a mail or several copies have more than one. */
export const ANSWER_OUTCOMES = [
  "updated", "newer", "current", "olderAnswer", "olderVersion", "dayGone", "delegated", "byServer", "notInvited", "notFromGuest", "notOrganizer", "notFound", "notAnUpdate",
] as const;
export type AnswerOutcome = (typeof ANSWER_OUTCOMES)[number];
export const firstOf = (outcomes: AnswerOutcome[]): AnswerOutcome => ANSWER_OUTCOMES.find((o) => outcomes.includes(o)) ?? "notAnUpdate";

export interface Guest {
  email: string;
  name: string | null;
}

/** What the mail says of one day, or of the event as a whole. */
export interface DayAnswer {
  /** The day as a key of recurrenceOverrides, null for the event or the whole series. */
  recurrenceId: string | null;
  status: string;
  /** What the calendar holds, null when the guest or the day isn't there. */
  oldStatus: string | null;
  comment: string | null;
  outcome: AnswerOutcome;
}

const STATUSES = new Set(["ACCEPTED", "TENTATIVE", "DECLINED", "DELEGATED"]);

interface Said {
  event: Component;
  status: string;
  comment: string | null;
  sequence: number;
  /** DTSTAMP, 0 without one. */
  stamp: number;
}

/** RFC 6868: what a parameter can't hold, a double quote and line breaks. */
const toParam = (s: string) => s.replace(/\^/g, "^^").replace(/\n/g, "^n").replace(/"/g, "^'");

function commentIn(event: Component, guest: ParsedLine): string | null {
  const text = event.props.filter((p) => p.name === "COMMENT").map((p) => unescapeValue(p.value.slice(0, 8 * MAX_COMMENT)).trim()).filter(Boolean).join("\n") || commentOn(guest)?.trim() || "";
  // As it can be stored, and without half of a character at the end.
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").slice(0, MAX_COMMENT).replace(/[\ud800-\udbff]$/, "") || null;
}

/**
 * The guest a REPLY is from and what it says, null when it can't be read as
 * one. Some programs list all guests: then it is the one the mail comes from.
 */
export function* readAnswer(sent: Component[], sender: string, same: (a: string, b: string) => boolean): Steps<{ guest: Guest; says: Said[] } | null> {
  const says: Said[] = [];
  let guest: Guest | null = null;
  for (const [i, event] of eventsOf(sent).entries()) {
    if (i % 100 === 99) yield;
    const lines = event.props.filter((p) => p.name === "ATTENDEE");
    const line = lines.length === 1 ? lines[0]! : lines.find((p) => same(addressOf(p), sender));
    const status = line?.params.PARTSTAT?.[0]?.toUpperCase() ?? "";
    const sequence = prop(event, "SEQUENCE")?.value.trim() ?? "0";
    const id = prop(event, "RECURRENCE-ID");
    if (!line || !STATUSES.has(status) || !/^\d{1,10}$/.test(sequence) || Number(sequence) > MAX_SEQUENCE || (id && (id.params.RANGE || occurrenceKey(event, null) === null))) return null;
    if (guest && !same(guest.email, addressOf(line))) return null;
    guest ??= { email: schedulingEmail(line) ?? line.value.replace(/^mailto:/i, ""), name: line.params.CN?.[0] || null };
    says.push({ event, status, comment: commentIn(event, line), ...versionOf(event) });
  }
  return guest && { guest, says };
}

const stampText = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");

interface Note {
  sequence: number;
  stamp: number;
  /** Of the version the guest was asked again with, not of an answer. */
  asked: boolean;
}

/** The note on a guest's line (ANSWERED), null without one. */
function noteOn(p: ParsedLine): Note | null {
  const note = p.params[ANSWERED]?.[0] ?? "";
  const asked = note.endsWith(ASKED);
  const m = /^(\d{1,10})\/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(asked ? note.slice(0, -ASKED.length) : note);
  return m && { asked, sequence: Number(m[1]), stamp: Date.parse(`${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:${m[7]}Z`) || 0 };
}

/** Whether the answer is from before the guest was asked again. At the same SEQUENCE it isn't, however slow the guest's clock is. */
const isFromBefore = (said: Said, note: Note) => note.asked && said.sequence < note.sequence && said.stamp <= note.stamp;

/**
 * Whether the answer is to the event at the time it has now, `when` (as
 * whenOf). SEQUENCE goes up with any change of the organizer's, a new room
 * too, so a lower one alone doesn't make it an answer to another meeting.
 */
function isToThisTime(said: Said, now: Component, when: string): boolean {
  if (said.sequence >= versionOf(now).sequence) return true;
  const sent = whenOf(said.event);
  if (sent === "") return false;
  const [a, b] = [spanOf(sent), spanOf(when)];
  const names = (...lines: string[]) => said.event.props.some((p) => lines.includes(p.name));
  return a[0] === b[0] && a[2] === b[2] && (!names("DTEND", "DURATION") || a[1] === b[1]) && (!names("RRULE") || JSON.stringify(a[4]) === JSON.stringify(b[4]));
}

const statusOn = (p: ParsedLine) => p.params.PARTSTAT?.[0]?.toUpperCase() || "NEEDS-ACTION";

/**
 * The stored file `stored`, a meeting the user organizes, with the answer of
 * `guest`: `ics` is null when nothing of it is to be written. `sender` is the
 * mail's From. It has to be the guest's, or the one the stored event names as
 * sending for them; what the mail itself says of that is the sender's word.
 */
export function* takeAnswer(
  stored: Component[], { guest, says }: { guest: Guest; says: Said[] }, sender: string, same: (a: string, b: string) => boolean,
): Steps<{ guest: Guest; answers: DayAnswer[]; ics: string | null }> {
  const events = eventsOf(stored);
  const master = events.find((v) => !prop(v, "RECURRENCE-ID"));
  const zone = master ? zoneOfStart(master) : events[0] ? zoneOfStart(events[0], "RECURRENCE-ID") : null;
  const days = new Map<string, Component>();
  const isGuest = (p: ParsedLine) => p.name === "ATTENDEE" && same(addressOf(p), guest.email);
  /** Where the guest stands in each event; the last one when it has them twice, as clients are shown that. */
  const lines = new Map<Component, number>();
  let size = 0;
  for (const v of events) {
    yield;
    size += v.props.length;
    const key = occurrenceKey(v, zone);
    if (key !== null) days.set(key, v);
    const at = v.props.map(isGuest).lastIndexOf(true);
    if (at >= 0) lines.set(v, at);
  }
  const known = [...lines][0];
  const found = known ? known[0].props[known[1]]! : null;
  const who = found ? { email: schedulingEmail(found) ?? found.value.replace(/^mailto:/i, ""), name: found.params.CN?.[0] || guest.name } : guest;

  // Each day the mail names, as the calendar knows it.
  const keyOf = (v: Component) => {
    const key = occurrenceKey(v, zone);
    // A meeting that doesn't repeat is its own only day.
    return key !== null && master && !repeats(master) && key === startKey(master, zone) ? null : key;
  };
  const wanted = new Set(says.map((s) => keyOf(s.event)).filter((k): k is string => k !== null && !days.has(k)));
  const slots = master && repeats(master) && wanted.size ? (yield* daysOfSeries(master, wanted)).slots : new Set<string>();

  /** Events with the answer in them, by the one they replace, and new days. */
  const changed = new Map<Component, Component>();
  const added = new Map<string, Component>();
  const now = (v: Component) => changed.get(v) ?? v;
  const lineIn = (v: Component): ParsedLine | null => (lines.has(v) ? now(v).props[lines.get(v)!]! : null);
  const answered = (v: Component, { status, comment }: Said, note: string | null): Component => ({
    ...v,
    props: [
      ...v.props.filter((p) => p.name !== "LAST-MODIFIED").map((p) => {
        if (!isGuest(p)) return p;
        const { [ANSWERED]: _a, [COMMENT]: _c, ...params } = p.params;
        return { ...p, params: { ...params, PARTSTAT: [status], ...(comment ? { [COMMENT]: [toParam(comment)] } : {}), ...(note ? { [ANSWERED]: [note] } : {}) } };
      }),
      { name: "LAST-MODIFIED", params: {}, value: stampText(Date.now()) },
    ],
  });
  const put = (v: Component, said: Said, note: string | null) => {
    const next = answered(now(v), said, note);
    changed.set(v, next);
    // LAST-MODIFIED went to the end, and stood before the guest perhaps.
    lines.set(v, next.props.map(isGuest).lastIndexOf(true));
  };

  const answers: DayAnswer[] = [];
  for (const said of says) {
    yield;
    const key = keyOf(said.event);
    const day = key === null ? undefined : days.get(key);
    const target = key === null ? master : day ?? (slots.has(key) ? master : undefined);
    const line = target ? lineIn(target) : null;
    const note = `${said.sequence}/${stampText(said.stamp)}`;
    const sameAnswer = line && statusOn(line) === said.status && commentOn(line) === said.comment;
    const outcome = ((): AnswerOutcome => {
      const isTheirs = same(sender, guest.email) || [line, found].some((p) => p?.params["SENT-BY"]?.some((a) => same(a.replace(/^mailto:/i, ""), sender)));
      if (!isTheirs) return "notFromGuest";
      if (!found) return "notInvited";
      if (!target || isCancelled(target)) return "dayGone";
      if (!line) return "notInvited";
      if (said.status === "DELEGATED") return "delegated";
      // A day without an answer of its own has the one to the series.
      const last = noteOn(line) ?? (day && master && lineIn(master) ? noteOn(lineIn(master)!) : null);
      // Also when the meeting is back at the time this answer is to.
      if (last && isFromBefore(said, last)) return "olderVersion";
      if (last && !last.asked && said.stamp > 0 && last.stamp <= Date.now() + MAX_AHEAD_MS && (said.sequence < last.sequence || (said.sequence === last.sequence && said.stamp < last.stamp))) return "olderAnswer";
      if (sameAnswer && (!last || !said.stamp || said.stamp > Date.now() + MAX_AHEAD_MS || (said.sequence === last.sequence && said.stamp === last.stamp))) return "current";
      return isToThisTime(said, target, key !== null && !day ? whenOfSlot(target, key) : whenOf(target)) ? "newer" : "olderVersion";
    })();
    answers.push({ recurrenceId: key, status: said.status.toLowerCase(), oldStatus: line ? statusOn(line).toLowerCase() : null, comment: said.comment, outcome });
    if (outcome !== "newer") continue;
    if (key !== null && !day) {
      const own = dayOf(now(master!), slotLines(master!, key));
      size += own.props.length;
      if (size > takeOverLimits.maxLines) throw new JmapError("serverFail", "the series has too many days and people to be stored");
      added.set(key, answered(own, said, note));
      continue;
    }
    if (key === null && !sameAnswer) {
      // Changed days where the guest answered as for the series go along, unless they were moved after the version the answer is to.
      const before = statusOn(line!);
      /** The day has an answer of its own, or the guest was asked again for it after this one. */
      const isOwn = (p: ParsedLine) => {
        const last = noteOn(p);
        return !!last && (!last.asked || isFromBefore(said, last));
      };
      for (const [k, v] of days) {
        const other = lineIn(v);
        const isMoved = said.sequence < versionOf(v).sequence && whenOf(v) !== whenOfSlot(target!, k);
        if (other && !isOwn(other) && statusOn(other) === before && !isMoved) put(v, said, null);
      }
    }
    put(target!, said, note);
  }
  if (changed.size === 0 && added.size === 0) return { guest: who, answers, ics: null };

  const out: string[] = [];
  for (const calendar of stored) {
    const own = calendar.children.filter((c) => c.type === "VEVENT");
    const [begin, ...rest] = rawComponent({ ...calendar, children: [] });
    out.push(begin!, ...rest.slice(0, -1).map(fold));
    for (const c of calendar.children) {
      yield;
      for (const l of rawComponent(now(c))) out.push(fold(l));
    }
    if (master && own.includes(master)) {
      for (const v of added.values()) {
        yield;
        for (const l of rawComponent(v)) out.push(fold(l));
      }
    }
    out.push(rest.at(-1)!);
  }
  return { guest: who, answers, ics: [...out, ""].join("\r\n") };
}
