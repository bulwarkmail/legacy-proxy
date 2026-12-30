// iCalendar (RFC 5545) <-> JSCalendar (RFC 8984) for JMAP for Calendars.
// One CalDAV resource (a master VEVENT plus any RECURRENCE-ID
// overrides) becomes one JSCalendar Event. Recurrences are passed through as
// rules, not expanded - the client expands them itself.

import { escapeValue, fold, parseLine, sortedJson, unescapeValue, unfold, type ParsedLine } from "../carddav/vcard.js";
import { JmapError } from "../jmap/errors.js";
import { applyPatch } from "../jmap/methods/dav.js";
import { occurrencesAmong } from "./recurrence.js";
import { WINDOWS_ZONES } from "./windows-zones.js";
import { finish, inSlices, type Steps } from "../util/slices.js";
import crypto from "node:crypto";

export interface Component {
  type: string;
  props: ParsedLine[];
  children: Component[];
}

export type JsEvent = Record<string, unknown>;

// The conversions below work through files of any size, so their loops yield
// every so many items (util/slices.ts).
const EVERY = 64;

/** The parts of `s` between commas, one at a time. */
function* pieces(s: string, comma = /,/g): Generator<string> {
  const re = new RegExp(comma);
  let at = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    yield s.slice(at, m.index);
    at = re.lastIndex;
  }
  yield s.slice(at);
}

const CHUNK = 64 * 1024;

/** unescapeValue for a text of any length. */
function* unescaped(v: string): Steps<string> {
  let out = "";
  for (let at = 0; at < v.length; ) {
    let end = Math.min(at + CHUNK, v.length);
    // Not between a backslash and what it escapes.
    let slashes = 0;
    while (end - slashes > at && v[end - slashes - 1] === "\\") slashes++;
    if (end < v.length && slashes % 2 === 1) end = end - 1 > at ? end - 1 : end + 1;
    out += unescapeValue(v.slice(at, end));
    at = end;
    if (at < v.length) yield;
  }
  return out;
}

/** Parse an iCalendar body into its component tree (top level: VCALENDARs). */
function* parseComponents(text: string): Steps<Component[]> {
  const root: Component = { type: "", props: [], children: [] };
  const stack = [root];
  let n = 0;
  for (let at = 0; at <= text.length; ) {
    // One content line: up to a line break that no space or tab follows (RFC 5545 §3.1).
    let raw = "";
    for (;;) {
      if (++n % EVERY === 0) yield;
      const nl = text.indexOf("\n", at);
      const end = nl < 0 ? text.length : nl;
      raw += text.slice(at, nl > at && text[nl - 1] === "\r" ? end - 1 : end);
      at = end + 1;
      if (nl < 0 || (text[at] !== " " && text[at] !== "\t")) break;
      at++;
    }
    const line = raw.trim();
    if (!line) continue;
    const p = parseLine(line, true);
    if (!p) continue;
    const top = stack[stack.length - 1]!;
    if (p.name === "BEGIN") {
      const c: Component = { type: p.value.toUpperCase(), props: [], children: [] };
      top.children.push(c);
      stack.push(c);
    } else if (p.name === "END") {
      if (stack.length > 1) stack.pop();
    } else {
      top.props.push(p);
    }
  }
  return root.children;
}

/** An iCalendar body as its component tree. */
export const componentsInSlices = (text: string): Promise<Component[]> => inSlices(parseComponents(text));

/**
 * Convert one CalDAV resource to a JSCalendar Event, or null when it holds
 * no VEVENT (e.g. a VTODO).
 */
export const icalToEvent = (text: string, id: string, calendarId: string): JsEvent | null => finish(eventSteps(text, id, calendarId));

/** icalToEvent with other requests served in between. */
export const icalToEventInSlices = (text: string, id: string, calendarId: string): Promise<JsEvent | null> =>
  inSlices(eventSteps(text, id, calendarId));

function eventSteps(text: string, id: string, calendarId: string): Steps<JsEvent | null> {
  return withOwnZones((function* () {
    return yield* veventsToEvent(yield* vevents(text), id, calendarId);
  })());
}

/**
 * Convert a whole iCalendar file - an .ics import or an invitation - to one
 * JSCalendar Event per UID, for CalendarEvent/parse. Unlike a CalDAV resource
 * such a file may carry any number of unrelated events.
 */
export const icalToEvents = (ics: string): JsEvent[] => finish(withOwnZones(eventsSteps(ics)));

/** icalToEvents with other requests served in between. */
export const icalToEventsInSlices = (ics: string): Promise<JsEvent[]> => inSlices(withOwnZones(eventsSteps(ics)));

function* eventsSteps(ics: string): Steps<JsEvent[]> {
  // A VEVENT without UID is an event of its own; grouping them under "" would
  // keep only the first.
  const byUid = new Map<string | symbol, Component[]>();
  const calendars = yield* parseComponents(ics);
  const method = calendars.flatMap((c) => prop(c, "METHOD") ?? [])[0]?.value.trim().toLowerCase();
  let n = 0;
  for (const v of calendars.flatMap((c) => c.children).filter((c) => c.type === "VEVENT")) {
    if (++n % EVERY === 0) yield;
    const uid = (yield* text(v, "UID")) || Symbol("no uid");
    if (!byUid.has(uid)) byUid.set(uid, []);
    byUid.get(uid)!.push(v);
  }
  const out: JsEvent[] = [];
  for (const group of byUid.values()) {
    // Without a master (an invitation to single occurrences), each instance
    // is an event of its own, with its recurrenceId.
    if (group.some((v) => !prop(v, "RECURRENCE-ID"))) out.push((yield* veventsToEvent(group, null, null))!);
    else for (const v of group) out.push((yield* veventsToEvent([v], null, null))!);
    // An invitation says what it is, and its DTSTAMP is when that version was
    // sent (RFC 5545 §3.8.7.2), which tells an old one from a new one.
    if (method) {
      const main = group.find((v) => !prop(v, "RECURRENCE-ID"));
      for (const [i, v] of (main ? [main] : group).entries()) {
        const event = out[out.length - (main ? 1 : group.length) + i]!;
        event.method = method;
        event.updated = utcStamp(prop(v, "DTSTAMP")) ?? event.updated;
      }
    }
  }
  return out;
}

/** Whether a calendar file has more than `limit` lines and listed dates. Counts no further than that. */
export function hasMoreEntriesThan(ics: string, limit: number): boolean {
  let n = 0;
  for (const _ of unfold(ics).matchAll(/\n|,\s*\d{8}/g)) if (++n > limit) return true;
  return false;
}

/**
 * Highest SEQUENCE across a resource's VEVENTs. Overrides can be ahead of the
 * master - mailbox.org bumps an edited override's SEQUENCE but leaves the
 * master's alone - so a rewrite has to start above all of them.
 */
export const highestSequenceInSlices = (ics: string): Promise<number> => inSlices(sequenceSteps(ics));

function* sequenceSteps(ics: string): Steps<number> {
  let highest = 0;
  for (const v of yield* vevents(ics)) highest = Math.max(highest, Number(prop(v, "SEQUENCE")?.value ?? 0) || 0);
  return highest;
}

function* vevents(ics: string): Steps<Component[]> {
  return (yield* parseComponents(ics)).flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
}

// What an override VEVENT can change for its occurrence. Even an empty patch
// may have a stored component with its own attachments. SEQUENCE is left out: every
// VEVENT of a resource is written with the master's, which an update raises
// to at least the highest stored.
const OVERRIDE_KEYS = [
  "start", "duration", "timeZone", "showWithoutTime", "title", "description", "locations", "status",
  "freeBusyStatus", "privacy", "participants", "alerts", "virtualLocations", "keywords",
] as const;

function* veventsToEvent(vevents: Component[], id: string | null, calendarId: string | null): Steps<JsEvent | null> {
  yield;
  const master = vevents.find((v) => !prop(v, "RECURRENCE-ID"));
  if (!master) {
    const instance = vevents.find((v) => parseDate(prop(v, "RECURRENCE-ID"))) ?? vevents[0];
    return instance ? yield* instanceToEvent(instance, id, calendarId) : null;
  }

  const ev = yield* eventProps(master);
  const tz = (ev.timeZone as string | null) ?? null;
  const overrides: Record<string, unknown> = {};

  // RDATE adds occurrences outside the rule; JSCalendar has them as overrides
  // whose key the rule doesn't produce (RFC 8984 §4.3.5), here empty patches.
  // EXDATE and RECURRENCE-ID below take precedence for the same key.
  for (const key of yield* rdateKeys(master, tz)) overrides[key] = {};
  let n = 0;
  for (const ex of master.props.filter((p) => p.name === "EXDATE")) {
    for (const v of pieces(ex.value)) {
      if (++n % EVERY === 0) yield;
      const d = parseDate({ ...ex, value: v });
      if (d) overrides[inZone(d, tz)] = { excluded: true };
    }
  }
  const usual = Object.fromEntries(OVERRIDE_KEYS.map((k) => [k, JSON.stringify(ev[k])]));
  for (const o of vevents) {
    const rid = o === master ? undefined : prop(o, "RECURRENCE-ID");
    const d = rid && parseDate(rid);
    if (!d) continue;
    yield;
    const full = yield* eventProps(o);
    const key = inZone(d, tz);
    const patch: Record<string, unknown> = {};
    for (const k of OVERRIDE_KEYS) {
      // An occurrence starts at its own slot unless it was moved.
      const unchanged = k === "start" ? full.start === key : JSON.stringify(full[k]) === usual[k];
      if (!unchanged) patch[k] = full[k];
    }
    // Bulwark derives an occurrence's utcStart / utcEnd from its original slot
    // and prefers them over `start` for display, so a moved occurrence has to
    // carry its own or it keeps showing at the old time.
    if ("start" in patch || "duration" in patch || "timeZone" in patch) {
      patch.utcStart = full.utcStart;
      patch.utcEnd = full.utcEnd;
    }
    overrides[key] = patch;
  }

  const rrule = prop(master, "RRULE");
  return {
    id,
    "@type": "Event",
    calendarIds: calendarId === null ? null : { [calendarId]: true },
    ...ev,
    recurrenceRule: rrule ? yield* rruleSteps(rrule.value, tz) : null,
    recurrenceOverrides: Object.keys(overrides).length ? overrides : null,
    excludedRecurrenceRule: null,
    useDefaultAlerts: false,
    isDraft: false,
  };
}

// A resource can hold single occurrences of a series without its master
// (RFC 6638 §3.2.6: an attendee invited to only some instances). The first is
// the event, with its recurrenceId (RFC 8984 §4.3.1); eventToIcal keeps the
// others as they are. One whose RECURRENCE-ID can't be read is an event of
// its own.
function* instanceToEvent(v: Component, id: string | null, calendarId: string | null): Steps<JsEvent> {
  const rid = parseDate(prop(v, "RECURRENCE-ID"));
  return {
    id,
    "@type": "Event",
    calendarIds: calendarId === null ? null : { [calendarId]: true },
    ...(yield* eventProps(v)),
    recurrenceId: rid?.local ?? null,
    recurrenceIdTimeZone: rid?.tz ?? null,
    recurrenceRule: null,
    recurrenceOverrides: null,
    excludedRecurrenceRule: null,
    useDefaultAlerts: false,
    isDraft: false,
  };
}

function* eventProps(v: Component): Steps<JsEvent> {
  const start = parseDate(prop(v, "DTSTART"));
  const end = parseDate(prop(v, "DTEND"));
  const allDay = start?.date ?? false;
  const tz = start && !allDay ? start.tz : null;

  let duration = prop(v, "DURATION")?.value ?? null;
  if (!duration) {
    duration = start && end ? durationBetween(start, end, allDay) : allDay ? "P1D" : "PT0S";
  }
  // Floating time has no instant: reading it as UTC shifted Open-Xchange
  // replies (no TZID) by the viewer's offset. Without utcStart the client
  // shows the wall clock.
  const utcStart = start && !allDay && start.tz ? utcMs(start) : null;

  const location = yield* text(v, "LOCATION");
  const cls = prop(v, "CLASS")?.value.toUpperCase();
  return {
    uid: (yield* text(v, "UID")) ?? "",
    title: (yield* text(v, "SUMMARY")) ?? "",
    description: (yield* text(v, "DESCRIPTION")) ?? "",
    descriptionContentType: "text/plain",
    created: utcStamp(prop(v, "CREATED")),
    updated: utcStamp(prop(v, "LAST-MODIFIED") ?? prop(v, "DTSTAMP")),
    sequence: Number(prop(v, "SEQUENCE")?.value ?? 0) || 0,
    start: start?.local ?? null,
    timeZone: tz,
    showWithoutTime: allDay,
    duration,
    utcStart: utcStart === null ? null : isoUtc(utcStart),
    utcEnd: utcStart === null ? null : isoUtc(endMs(start!.local, start!.tz!, duration)),
    status: (prop(v, "STATUS")?.value.toLowerCase() as string | undefined) ?? "confirmed",
    freeBusyStatus: prop(v, "TRANSP")?.value.toUpperCase() === "TRANSPARENT" ? "free" : "busy",
    privacy: cls === "PRIVATE" ? "private" : cls === "CONFIDENTIAL" ? "secret" : "public",
    locations: location ? { "1": { "@type": "Location", name: location } } : null,
    virtualLocations: yield* virtualLocations(v),
    keywords: yield* keywords(v),
    participants: yield* participants(v),
    alerts: yield* alerts(v),
  };
}

// RFC 7986 CONFERENCE <-> virtualLocations: a meeting link with its label and features.
function* virtualLocations(v: Component): Steps<Record<string, unknown> | null> {
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const p of v.props) {
    if (n % EVERY === EVERY - 1) yield;
    if (p.name !== "CONFERENCE" || !p.value.trim()) continue;
    const features = p.params.FEATURE?.map((f) => f.toLowerCase()).filter(Boolean) ?? [];
    out[`v${++n}`] = {
      "@type": "VirtualLocation",
      name: p.params.LABEL?.[0] ?? null,
      uri: p.value.trim(),
      features: features.length ? Object.fromEntries(features.map((f) => [f, true])) : null,
    };
  }
  return n ? out : null;
}

function* conferenceLines(e: JsEvent): Steps<string[]> {
  const out: string[] = [];
  let n = 0;
  for (const l of Object.values((e.virtualLocations ?? {}) as Record<string, { uri?: unknown; name?: unknown; features?: unknown }>)) {
    if (++n % EVERY === 0) yield;
    if (typeof l?.uri !== "string" || !l.uri.trim()) continue;
    const params = [";VALUE=URI"];
    const features = Object.keys((l.features ?? {}) as Record<string, unknown>).filter((f) => /^[\w-]+$/.test(f));
    if (features.length) params.push(`;FEATURE=${features.map((f) => f.toUpperCase()).join(",")}`);
    if (typeof l.name === "string" && l.name) params.push(`;LABEL=${quoteParam(l.name)}`);
    out.push(`CONFERENCE${params.join("")}:${l.uri.trim()}`);
  }
  return out;
}

// CATEGORIES <-> keywords. One property may list several, split at unescaped commas.
function* keywords(v: Component): Steps<Record<string, boolean> | null> {
  const out: Record<string, boolean> = {};
  let n = 0;
  for (const p of v.props) {
    if (p.name !== "CATEGORIES") continue;
    for (const k of pieces(p.value, /(?<!\\),/g)) {
      if (++n % EVERY === 0) yield;
      const word = unescapeValue(k).trim();
      if (word) out[word] = true;
    }
  }
  return Object.keys(out).length ? out : null;
}

function* categoriesLine(e: JsEvent): Steps<string[]> {
  const words: string[] = [];
  let n = 0;
  for (const [k, on] of Object.entries((e.keywords ?? {}) as Record<string, unknown>)) {
    if (++n % EVERY === 0) yield;
    if (on === true && k) words.push(escapeValue(k));
  }
  return words.length ? [`CATEGORIES:${words.join(",")}`] : [];
}

// iCalendar CUTYPE / ROLE <-> JSCalendar kind / roles (RFC 8984 §4.4.6,
// RFC 9253 for the mapping).
const CUTYPE_TO_KIND: Record<string, string> = { INDIVIDUAL: "individual", GROUP: "group", RESOURCE: "resource", ROOM: "location" };
const KIND_TO_CUTYPE: Record<string, string> = { individual: "INDIVIDUAL", group: "GROUP", resource: "RESOURCE", location: "ROOM" };

// A participant's id comes from its address, so a patch written against one
// version of the event still names the same person after the organizer added
// or removed someone. ORGANIZER and ATTENDEE lines for one address are one
// participant.
export function participantId(email: string): string {
  return "p" + crypto.createHash("sha1").update(email.toLowerCase()).digest("base64url").slice(0, 10);
}

/** What a guest wrote with their answer, on their ATTENDEE line as Google and Apple write it, in the notation of RFC 6868. */
export const COMMENT = "X-RESPONSE-COMMENT";
/**
 * On the line of a guest this proxy writes to: SEQUENCE and DTSTAMP of the
 * answer it holds, so that an older mail opened later doesn't replace it. With
 * ASKED behind them those of the version the guest was asked again with: its
 * time is from the clock here, an answer's from the guest's.
 */
export const ANSWERED = "X-BULWARK-ANSWERED";
export const ASKED = "/asked";
const CARETS: Record<string, string> = { n: "\n", "'": '"', "^": "^" };

export function commentOn(p: ParsedLine): string | null {
  return p.params[COMMENT]?.join(",").replace(/\^([n'^])/g, (_, c: string) => CARETS[c]!) || null;
}

/** A calendar address can be a URI without a mailbox (RFC 7986 §6.2). */
export function schedulingEmail(line: ParsedLine): string | null {
  return /^mailto:/i.test(line.value) ? line.value.slice(7) : line.params.EMAIL?.[0] ?? null;
}

function* participants(v: Component): Steps<Record<string, unknown> | null> {
  const out: Record<string, Record<string, unknown>> = {};
  let n = 0;
  for (const p of v.props) {
    if (p.name !== "ORGANIZER" && p.name !== "ATTENDEE") continue;
    if (n % EVERY === EVERY - 1) yield;
    const address = p.value.replace(/^mailto:/i, "");
    const email = schedulingEmail(p);
    const roles: Record<string, boolean> = {};
    if (p.name === "ORGANIZER") roles.owner = true;
    else {
      const role = p.params.ROLE?.[0]?.toUpperCase();
      if (role === "NON-PARTICIPANT") roles.informational = true;
      else roles.attendee = true;
      if (role === "CHAIR") roles.chair = true;
      if (role === "OPT-PARTICIPANT") roles.optional = true;
    }
    const kind = CUTYPE_TO_KIND[p.params.CUTYPE?.[0]?.toUpperCase() ?? ""];
    const sentBy = p.params["SENT-BY"]?.[0]?.replace(/^mailto:/i, "");
    const agent = p.params["SCHEDULE-AGENT"]?.[0]?.toLowerCase();
    n++;
    const pid = participantId(address);
    const seen = out[pid];
    if (seen) {
      // The ATTENDEE line carries the answer; the ORGANIZER line only says who owns it.
      Object.assign(seen.roles as Record<string, boolean>, roles);
      if (!seen.email && email) seen.email = email;
      if (p.name === "ATTENDEE") {
        seen.participationStatus = p.params.PARTSTAT?.[0]?.toLowerCase() ?? "needs-action";
        if (p.params.RSVP?.[0]?.toUpperCase() === "TRUE") seen.expectReply = true;
        if (kind) seen.kind = kind;
        const comment = commentOn(p);
        if (comment) seen.participationComment = comment;
        if (agent && !seen.scheduleAgent) seen.scheduleAgent = agent;
      }
      continue;
    }
    out[pid] = {
      "@type": "Participant",
      name: p.params.CN?.[0] ?? null,
      email,
      calendarAddress: p.value,
      roles,
      participationStatus: p.params.PARTSTAT?.[0]?.toLowerCase() ?? (p.name === "ORGANIZER" ? "accepted" : "needs-action"),
      ...(kind ? { kind } : {}),
      ...(p.params.RSVP?.[0]?.toUpperCase() === "TRUE" ? { expectReply: true } : {}),
      ...(sentBy ? { sentBy } : {}),
      ...(commentOn(p) ? { participationComment: commentOn(p) } : {}),
      ...(agent ? { scheduleAgent: agent } : {}),
    };
  }
  return n ? out : null;
}

// Parameters the participant mapping writes itself; everything else on an
// ORGANIZER / ATTENDEE line (DELEGATED-TO, LANGUAGE, X-...) is carried over
// from the original. SCHEDULE-STATUS and SCHEDULE-FORCE-SEND belong to the
// server and to one request respectively, so they are dropped.
const MANAGED_PARTICIPANT_PARAMS = new Set([
  "CN", "PARTSTAT", "ROLE", "RSVP", "CUTYPE", "SENT-BY", "SCHEDULE-AGENT", "SCHEDULE-STATUS", "SCHEDULE-FORCE-SEND",
]);

/** The original's ORGANIZER / ATTENDEE lines by "NAME address". */
function participantLines(c: Component | undefined): Map<string, ParsedLine> {
  const out = new Map<string, ParsedLine>();
  for (const p of c?.props ?? []) {
    if (p.name !== "ORGANIZER" && p.name !== "ATTENDEE") continue;
    out.set(`${p.name} ${p.value.replace(/^mailto:/i, "").toLowerCase()}`, p);
  }
  return out;
}

/** `newVersion` is the event's SEQUENCE when it went up, null when it stays. */
function participantLine(name: "ORGANIZER" | "ATTENDEE", addr: string, p: Record<string, unknown>, original: ParsedLine | undefined, newVersion: number | null): string {
  // [name, value, already in wire form]
  const params: [string, string, boolean?][] = [];
  const stat = typeof p.participationStatus === "string" ? p.participationStatus.toUpperCase() : "NEEDS-ACTION";
  // What the guest wrote with the answer goes with it. At the same SEQUENCE
  // the note stays: nothing else tells an older answer from the next one.
  const isReset = name === "ATTENDEE" && stat === "NEEDS-ACTION" && (original?.params.PARTSTAT?.[0]?.toUpperCase() ?? stat) !== stat;
  const uri = p.calendarAddress === addr && /^[a-z][a-z0-9+.-]*:/i.test(addr);
  if (p.name) params.push(["CN", String(p.name)]);
  if (uri && typeof p.email === "string" && p.email) params.push(["EMAIL", p.email]);
  for (const [k, vs] of Object.entries(original?.params ?? {})) {
    if (uri && k === "EMAIL") continue;
    if (!MANAGED_PARTICIPANT_PARAMS.has(k) && !(isReset && (k === COMMENT || (k === ANSWERED && newVersion !== null)))) params.push([k, vs.map(quoteParam).join(","), true]);
  }
  if (isReset && newVersion !== null && p.scheduleAgent === "client") params.push([ANSWERED, `${newVersion}/${compactUtc(Date.now())}${ASKED}`]);
  const kind = name === "ATTENDEE" && typeof p.kind === "string" && Object.hasOwn(KIND_TO_CUTYPE, p.kind) ? KIND_TO_CUTYPE[p.kind] : undefined;
  if (kind) params.push(["CUTYPE", kind]);
  if (typeof p.sentBy === "string" && p.sentBy) params.push(["SENT-BY", `mailto:${p.sentBy.replace(/^mailto:/i, "")}`]);
  if (typeof p.scheduleAgent === "string" && p.scheduleAgent) params.push(["SCHEDULE-AGENT", p.scheduleAgent.toUpperCase()]);
  if (name === "ATTENDEE") {
    const roles = (p.roles ?? {}) as Record<string, boolean>;
    const role = roles.chair ? "CHAIR" : roles.optional ? "OPT-PARTICIPANT" : roles.informational && !roles.attendee ? "NON-PARTICIPANT" : null;
    if (role) params.push(["ROLE", role]);
    if (p.expectReply === true) params.push(["RSVP", "TRUE"]);
    params.push(["PARTSTAT", stat]);
  }
  return `${name}${params.map(([k, v, wire]) => `;${k}=${wire ? v : quoteParam(v)}`).join("")}:${original?.value ?? (uri ? addr : "mailto:" + addr)}`;
}

/** A VEVENT's VALARMs that have a TRIGGER; alert "aN" is the Nth of them. */
function triggeredAlarms(v: Component | undefined): Component[] {
  return (v?.children ?? []).filter((a) => a.type === "VALARM" && prop(a, "TRIGGER"));
}

function* alerts(v: Component): Steps<Record<string, unknown> | null> {
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const a of triggeredAlarms(v)) {
    if (n % EVERY === EVERY - 1) yield;
    const t = prop(a, "TRIGGER")!;
    const abs = t.params.VALUE?.[0]?.toUpperCase() === "DATE-TIME";
    out[`a${++n}`] = {
      "@type": "Alert",
      trigger: abs
        ? { "@type": "AbsoluteTrigger", when: utcStamp(t) }
        : { "@type": "OffsetTrigger", offset: t.value, relativeTo: t.params.RELATED?.[0]?.toUpperCase() === "END" ? "end" : "start" },
      // AUDIO and other actions read as display; the stored VALARM keeps its own when written back.
      action: prop(a, "ACTION")?.value.toUpperCase() === "EMAIL" ? "email" : "display",
      // RFC 9074 §6
      acknowledged: utcStamp(prop(a, "ACKNOWLEDGED")),
      relatedTo: null,
    };
  }
  return n ? out : null;
}

// What alarmLines writes itself on a stored VALARM; the rest of it is kept.
const MANAGED_ALARM = new Set(["TRIGGER", "ACKNOWLEDGED"]);

/**
 * One alert as a VALARM. An alert read from a stored VALARM ("aN") is written
 * over that VALARM: its ACTION, DESCRIPTION, ATTENDEE, ATTACH, REPEAT, UID and
 * X- lines stay, so an AUDIO or EMAIL alarm stays one. A new alert, or one
 * switched between email and display, is a DISPLAY alarm: EMAIL alarms need
 * ATTENDEE and SUMMARY lines of their own (RFC 5545 §3.6.6).
 */
function alarmLines(id: string, a: Record<string, unknown>, title: unknown, stored: Component[]): string[] {
  const t = a.trigger as Record<string, string> | undefined;
  if (!t) return [];
  const trigger = t["@type"] === "AbsoluteTrigger" && t.when
    ? `TRIGGER;VALUE=DATE-TIME:${compactUtc(Date.parse(t.when))}`
    : `TRIGGER${t.relativeTo === "end" ? ";RELATED=END" : ""}:${t.offset ?? "PT0S"}`;
  const ackMs = typeof a.acknowledged === "string" ? Date.parse(a.acknowledged) : NaN;
  const ack = Number.isFinite(ackMs) ? [`ACKNOWLEDGED:${compactUtc(ackMs)}`] : [];
  const n = /^a([1-9]\d{0,5})$/.exec(id);
  const orig = n ? stored[Number(n[1]) - 1] : undefined;
  const origEmail = orig ? prop(orig, "ACTION")?.value.toUpperCase() === "EMAIL" : false;
  if (orig && origEmail === (a.action === "email")) {
    return [
      "BEGIN:VALARM",
      ...orig.props.filter((p) => !MANAGED_ALARM.has(p.name)).map(rawLine),
      trigger,
      ...ack,
      ...orig.children.flatMap(rawComponent),
      "END:VALARM",
    ];
  }
  return ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeValue(String(title || "Reminder"))}`, trigger, ...ack, "END:VALARM"];
}

// -- RRULE ---------------------------------------------------------------------

function* rruleSteps(value: string, tz: string | null): Steps<Record<string, unknown>> {
  const parts = Object.fromEntries(
    value.split(";").map((kv) => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i).toUpperCase(), kv.slice(i + 1)];
    }),
  );
  const nums = (k: string) => (parts[k] ? String(parts[k]).split(",").map(Number) : null);
  const byDay: unknown[] = [];
  for (const d of parts.BYDAY ? pieces(String(parts.BYDAY)) : []) {
    if (byDay.length % EVERY === EVERY - 1) yield;
    const m = /^([+-]?\d+)?([A-Z]{2})$/i.exec(d.trim());
    const day = (m?.[2] ?? d).toLowerCase();
    byDay.push(m?.[1] ? { "@type": "NDay", day, nthOfPeriod: Number(m[1]) } : { "@type": "NDay", day });
  }
  const until = parts.UNTIL ? parseDate({ name: "UNTIL", params: {}, value: parts.UNTIL }) : null;
  return {
    "@type": "RecurrenceRule",
    frequency: String(parts.FREQ ?? "DAILY").toLowerCase(),
    interval: Number(parts.INTERVAL ?? 1),
    firstDayOfWeek: String(parts.WKST ?? "MO").toLowerCase(),
    byDay: parts.BYDAY ? byDay : null,
    byMonthDay: nums("BYMONTHDAY"),
    byMonth: parts.BYMONTH ? String(parts.BYMONTH).split(",") : null,
    byYearDay: nums("BYYEARDAY"),
    byWeekNo: nums("BYWEEKNO"),
    byHour: nums("BYHOUR"),
    byMinute: nums("BYMINUTE"),
    bySecond: nums("BYSECOND"),
    bySetPosition: nums("BYSETPOS"),
    count: parts.COUNT ? Number(parts.COUNT) : null,
    // A date-only UNTIL is inclusive of that whole day.
    until: until ? (until.date ? until.local.slice(0, 10) + "T23:59:59" : inZone(until, tz)) : null,
  };
}

// -- dates & time zones ----------------------------------------------------------

interface IcalDate {
  /** Wall-clock LocalDateTime, "YYYY-MM-DDTHH:MM:SS". */
  local: string;
  /** IANA zone, "Etc/UTC" for a Z value, null for floating or date-only. */
  tz: string | null;
  date: boolean;
}

/** The occurrences a VEVENT's RDATEs add. */
const rdateKeys = (master: Component, tz: string | null) => dateKeys(master, "RDATE", tz);

/** The dates of all lines called `name` of a VEVENT, such as EXDATE, as LocalDateTimes in `tz`. */
export function* dateKeys(master: Component, name: string, tz: string | null): Steps<string[]> {
  const keys: string[] = [];
  let n = 0;
  for (const rd of master.props.filter((p) => p.name === name)) {
    for (const v of pieces(rd.value)) {
      if (++n % EVERY === 0) yield;
      // VALUE=PERIOD is start/end or start/duration: the start is the slot.
      // Its own length is not kept; the occurrence gets the event's duration.
      const d = parseDate({ ...rd, value: v.split("/")[0]! });
      if (d) keys.push(inZone(d, tz));
    }
  }
  return keys;
}

/** The date a property holds, or null when there is none: no property, a month 13, a year 0. */
function parseDate(p: ParsedLine | undefined): IcalDate | null {
  const m = p && /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(p.value.trim());
  if (!p || !m || m[1] === "0000") return null;
  // RFC 5545 §3.3.12 allows a leap second, which JavaScript has no time for.
  const local = `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] === "60" ? "59" : m[6] ?? "00"}`;
  if (Number.isNaN(Date.parse(local + "Z"))) return null;
  if (!m[4]) return { local, tz: null, date: true };
  if (m[7]) return { local, tz: "Etc/UTC", date: false };
  return { local, tz: zoneOf(p.params), date: false };
}

const lineZones = new WeakMap<ParsedLine["params"], string | null>();

/** The IANA zone a line's TZID names, null for none. A line can hold any number of dates, all in this zone. */
function zoneOf(params: ParsedLine["params"]): string | null {
  let zone = lineZones.get(params);
  if (zone === undefined) {
    const tzid = params.TZID?.[0];
    // Outlook and Exchange write Windows zone names ("W. Europe Standard
    // Time"). Read as floating time, an accepted invitation was written back
    // without a zone and the server's reply put it an hour off. Any other
    // unknown TZID is still floating: resolving it would mean evaluating the
    // resource's VTIMEZONE, which we don't do.
    zone = (tzid && (validZone(tzid) ? tzid : WINDOWS_ZONES.get(tzid) ?? prefixedZone(tzid))) || null;
    lineZones.set(params, zone);
  }
  return zone;
}

// Older Thunderbird, Evolution and Citadel write an IANA name behind a
// prefix of their own ("/mozilla.org/20050126_1/Europe/Berlin").
function prefixedZone(tzid: string): string | undefined {
  const m = /\/((?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[\w+-]+(?:\/[\w+-]+)?)$/.exec(tzid);
  return m && validZone(m[1]!) ? m[1] : undefined;
}

/** Which occurrence of a series in `tz` a VEVENT is, as recurrenceOverrides names it; null for the series itself. */
export function occurrenceKey(v: Component, tz: string | null): string | null {
  const d = parseDate(prop(v, "RECURRENCE-ID"));
  return d ? inZone(d, tz) : null;
}

/** When a VEVENT starts, as occurrenceKey. */
export function startKey(v: Component, tz: string | null): string | null {
  const d = parseDate(prop(v, "DTSTART"));
  return d ? inZone(d, tz) : null;
}

/** Those of `wanted` that are days of the series `master`, and the days that are taken out of it (EXDATE). */
export function* daysOfSeries(master: Component, wanted: Set<string>): Steps<{ slots: Set<string>; excluded: Set<string> }> {
  const start = parseDate(prop(master, "DTSTART"));
  if (!start) return { slots: new Set(), excluded: new Set() };
  const excluded = new Set(yield* dateKeys(master, "EXDATE", start.tz));
  const rrule = prop(master, "RRULE");
  const slots = rrule ? yield* occurrencesAmong(yield* rruleSteps(rrule.value, start.tz), start.local, wanted) : new Set<string>();
  for (const key of [start.local, ...(yield* dateKeys(master, "RDATE", start.tz))]) if (wanted.has(key)) slots.add(key);
  for (const key of excluded) slots.delete(key);
  return { slots, excluded };
}

/** DTSTART, RECURRENCE-ID or RDATE for the occurrence `key`, written as the series `master` writes its start. */
export function lineOfSlot(name: string, master: Component, key: string): ParsedLine {
  const start = prop(master, "DTSTART")!;
  const compact = key.replace(/[-:]/g, "");
  return { name, params: start.params, value: start.value.includes("T") ? `${compact}${/z\s*$/i.test(start.value) ? "Z" : ""}` : compact.slice(0, 8) };
}

/** When the occurrence `key` of the series `master` takes place, as lines of a VEVENT of its own. */
export function slotLines(master: Component, key: string): ParsedLine[] {
  const start = parseDate(prop(master, "DTSTART"));
  const end = parseDate(prop(master, "DTEND"));
  const duration = prop(master, "DURATION")?.value ?? (start && end ? durationBetween(start, end, start.date) : start?.date ? "P1D" : "PT0S");
  return [lineOfSlot("RECURRENCE-ID", master, key), lineOfSlot("DTSTART", master, key), { name: "DURATION", params: {}, value: duration }];
}

/** The zone of a VEVENT's start, or of another of its dates; null for a whole day or floating time. */
export function zoneOfStart(v: Component, name = "DTSTART"): string | null {
  return parseDate(prop(v, name))?.tz ?? null;
}

/** The year a VEVENT starts in, this year when it doesn't say. */
export function yearOfStart(v: Component): number {
  return Number(parseDate(prop(v, "DTSTART"))?.local.slice(0, 4)) || new Date().getUTCFullYear();
}

/** The VTIMEZONE of an IANA zone for an event of that year, null for any other name. */
export function generatedZone(tz: string, year: number): string[] | null {
  return validZone(tz) ? vtimezone(tz, year) : null;
}

/** When a VEVENT takes place, written the same way for the same times, whatever zone they are given in. */
export function whenOf(v: Component): string {
  const start = parseDate(prop(v, "DTSTART"));
  if (!start) return "";
  const end = parseDate(prop(v, "DTEND"));
  const duration = prop(v, "DURATION")?.value ?? (start.date ? "P1D" : "PT0S");
  const from = utcMs(start);
  const to = end ? utcMs(end) : endMs(start.local, start.tz ?? "Etc/UTC", duration);
  const rule = (prop(v, "RRULE")?.value ?? "").toUpperCase().split(";").filter((p) => p && p !== "INTERVAL=1").sort();
  // A series follows its zone's clock changes, so the zone counts there.
  return JSON.stringify([from, to, start.date, start.date || start.tz !== null, rule, rule.length ? start.tz : null]);
}

/** As whenOf, for a day of the series `master` that wasn't changed. */
export function whenOfSlot(master: Component, key: string): string {
  const start = parseDate(prop(master, "DTSTART"));
  if (!start) return "";
  const end = parseDate(prop(master, "DTEND"));
  const duration = prop(master, "DURATION")?.value ?? (end ? durationBetween(start, end, start.date) : start.date ? "P1D" : "PT0S");
  const zone = start.tz ?? "Etc/UTC";
  return JSON.stringify([localToUtc(key, zone), endMs(key, zone, duration), start.date, start.date || start.tz !== null, [], null]);
}

/** SEQUENCE and DTSTAMP of a VEVENT: which version of the organizer's it is. */
export function versionOf(v: Component): { sequence: number; stamp: number } {
  const stamp = utcStamp(prop(v, "DTSTAMP"));
  return { sequence: Number(prop(v, "SEQUENCE")?.value ?? 0) || 0, stamp: stamp ? Date.parse(stamp) : 0 };
}

/** The date's wall clock in `tz` (unchanged when either side is floating). */
function inZone(d: IcalDate, tz: string | null): string {
  if (!tz || !d.tz || d.tz === tz || d.date) return d.local;
  return utcToLocal(utcMs(d), tz);
}

function utcMs(d: IcalDate): number {
  return localToUtc(d.local, d.tz ?? "Etc/UTC");
}

// The zones Intl has accepted, in lower case: it ignores case, so there are
// never more of them than the zone database has names.
const knownZones = new Set<string>();
// The names Intl refused while the present file or event is worked on, as each
// costs time. A file names a handful of zones; past the limit a zone not seen
// before counts as unknown.
let unknownZones = new Set<string>();
const MAX_UNKNOWN_ZONES = 1000;

/** The steps with a list of refused names of their own, as several files may be worked on in turn. */
function* withOwnZones<T>(steps: Steps<T>): Steps<T> {
  const own = new Set<string>();
  for (;;) {
    const others = unknownZones;
    unknownZones = own;
    let r: IteratorResult<undefined, T>;
    try {
      r = steps.next();
    } finally {
      unknownZones = others;
    }
    if (r.done) return r.value;
    yield;
  }
}

function validZone(tz: string): boolean {
  // Every zone name is short and ASCII.
  if (!/^[!-~]{1,100}$/.test(tz)) return false;
  const name = tz.toLowerCase();
  if (knownZones.has(name)) return true;
  if (unknownZones.has(name) || unknownZones.size >= MAX_UNKNOWN_ZONES) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    knownZones.add(name);
    return true;
  } catch {
    unknownZones.add(name);
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall clock in `zone` at an instant, as the time at which UTC reads the same. */
function wallClock(ms: number, zone: string): number {
  // One formatter per zone, not per spelling: Intl ignores the case of a name,
  // and refuses one that isn't ASCII.
  const tz = /^[!-~]+$/.test(zone) ? zone.toLowerCase() : zone;
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, hourCycle: "h23",
      era: "short", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formatters.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  const wall = new Date(0);
  // The year before 1 AD is 1 BC, year 0 in ISO 8601.
  wall.setUTCFullYear(p.era?.startsWith("B") ? 1 - Number(p.year) : Number(p.year), Number(p.month) - 1, Number(p.day));
  return wall.setUTCHours(Number(p.hour), Number(p.minute), Number(p.second));
}

export function utcToLocal(ms: number, tz: string): string {
  return isoUtc(wallClock(ms, tz)).slice(0, -1);
}

/** Instant at which the wall clock in `tz` reads `local`. */
export function localToUtc(local: string, tz: string): number {
  const naive = Date.parse(local + "Z");
  if (Number.isNaN(naive)) return NaN;
  const offsetAt = (t: number) => wallClock(t, tz) - t;
  // RFC 5545 §3.3.5 uses the earlier offset in both a fold and a gap.
  const early = naive - offsetAt(naive - 86_400_000);
  if (wallClock(early, tz) === naive) return early;
  const late = naive - offsetAt(naive + 86_400_000);
  return wallClock(late, tz) === naive ? late : early;
}

function isoUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function utcStamp(p: ParsedLine | undefined): string | null {
  const d = parseDate(p);
  return d ? isoUtc(utcMs(d)) : null;
}

function durationBetween(start: IcalDate, end: IcalDate, allDay: boolean): string {
  // DTEND specifies the same elapsed time for every timed occurrence, even across DST.
  const s = Math.max(0, Math.round((utcMs(end) - utcMs(start)) / 1000));
  if (allDay) return `P${Math.max(1, Math.round(s / 86400))}D`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const time = `${h ? `${h}H` : ""}${m ? `${m}M` : ""}${r ? `${r}S` : ""}`;
  return `PT${time || "0S"}`;
}

/**
 * The instant `duration` after the wall clock in `tz` reads `local`. Weeks and
 * days move the date and keep the time of day; hours, minutes and seconds are
 * exact (RFC 5545 §3.3.6, RFC 8984 §1.4.6).
 */
function endMs(local: string, tz: string, duration: string): number {
  const { days, seconds } = parseDuration(duration);
  const day = days ? utcToLocal(Date.parse(local + "Z") + days * 86_400_000, "Etc/UTC") : local;
  return localToUtc(day, tz) + seconds * 1000;
}

/** The instant an event that starts at `local` in `tz` is over. */
export const endOf = (local: string, tz: string, duration: string): number => endMs(local, tz, duration);

function parseDuration(d: string): { days: number; seconds: number } {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d);
  if (!m) return { days: 0, seconds: 0 };
  const [, sign, w, dd, h, mi, s] = m.map((x) => x ?? "0");
  const f = sign === "-" ? -1 : 1;
  return { days: f * (Number(w) * 7 + Number(dd)), seconds: f * (Number(h) * 3600 + Number(mi) * 60 + Number(s)) };
}

export function prop(c: Component, name: string): ParsedLine | undefined {
  return c.props.find((p) => p.name === name);
}

function* text(c: Component, name: string): Steps<string | undefined> {
  const p = prop(c, name);
  return p ? yield* unescaped(p.value) : undefined;
}

// -- JSCalendar -> iCalendar -------------------------------------------------------

// VEVENT properties eventToIcal writes itself; anything else on an existing
// master event (X-*, URL, ATTACH, CATEGORIES, ...) is carried over verbatim.
const MANAGED = new Set([
  "UID", "DTSTAMP", "DTSTART", "DTEND", "DURATION", "SUMMARY", "DESCRIPTION", "LOCATION", "RRULE",
  "EXDATE", "RDATE", "RECURRENCE-ID", "STATUS", "TRANSP", "CLASS", "CREATED", "LAST-MODIFIED",
  "SEQUENCE", "ORGANIZER", "ATTENDEE", "CONFERENCE", "CATEGORIES",
]);

// Other versions of DESCRIPTION (HTML from Outlook and Exchange, RFC 9073
// styled text). Kept while the description is unchanged; once it changes
// they are stale, and other clients would go on showing the old text.
const DESCRIPTION_VERSIONS = new Set(["X-ALT-DESC", "STYLED-DESCRIPTION"]);

/** The stored VEVENT's lines eventToIcal doesn't write itself, for `e` written over it. */
function* keptLines(c: Component, e: JsEvent): Steps<string[]> {
  const descChanged = (yield* sameText(c, "DESCRIPTION", e.description)) === null;
  return c.props.filter((p) => !MANAGED.has(p.name) && !(descChanged && DESCRIPTION_VERSIONS.has(p.name))).map(rawLine);
}

/**
 * The stored line for a text property when `value` is still what it says,
 * so its LANGUAGE and ALTREP stay; null when it changed or there is none.
 */
function* sameText(c: Component | undefined, name: string, value: unknown): Steps<string | null> {
  const p = c && prop(c, name);
  if (!p) return value ? null : "";
  const norm = (s: string) => s.replace(/\r\n?/g, "\n");
  return norm(yield* unescaped(p.value)) === norm(String(value ?? "")) ? rawLine(p) : null;
}

interface WriteOptions {
  /** Every VEVENT stays at the SEQUENCE it had. */
  keepSequence?: boolean;
  /**
   * Every VEVENT keeps its DTSTAMP, a new one gets the event's `updated`: in
   * the copy of somebody else's meeting it says which version of the
   * organizer's that is.
   */
  keepStamp?: boolean;
}

/**
 * Serialise a JSCalendar Event as a CalDAV resource. `original` is the stored
 * iCalendar body on update: its VTIMEZONEs and unmodelled master properties
 * are kept.
 */
export const eventToIcal = (ev: JsEvent, original?: string, opts: WriteOptions = {}): string =>
  finish(withOwnZones(icalSteps(ev, original, opts)));

/** eventToIcal with other requests served in between. */
export const eventToIcalInSlices = (ev: JsEvent, original?: string, opts: WriteOptions = {}): Promise<string> =>
  inSlices(withOwnZones(icalSteps(ev, original, opts)));

// As much as the proxy reads back from a calendar server. Every changed day is
// written with all of the event's people and texts, so a small event can grow far.
const MAX_WRITTEN_CHARS = 20 * 1024 * 1024;

/** The lines of a resource, refused once they are more than can be read back. */
class Lines {
  readonly all: string[] = [];
  private chars = 0;

  push(...lines: string[]): void {
    this.add(lines);
  }

  add(lines: Iterable<string>): void {
    for (const l of lines) {
      this.chars += l.length;
      if (this.chars > MAX_WRITTEN_CHARS) throw new JmapError("tooLarge", "the event is too large to be saved");
      this.all.push(l);
    }
  }
}

/** A copy of an event; its texts are shared. */
function copyOf<T>(v: T): T {
  if (Array.isArray(v)) return v.map(copyOf) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copyOf(x)])) as T;
  return v;
}

function* icalSteps(ev: JsEvent, original: string | undefined, opts: WriteOptions): Steps<string> {
  const tz = typeof ev.timeZone === "string" && validZone(ev.timeZone) ? ev.timeZone : null;
  const allDay = ev.showWithoutTime === true;
  const lines = new Lines();
  lines.push("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Bulwark//legacy-proxy//EN", "CALSCALE:GREGORIAN");
  let n = 0;
  const overrides = (ev.recurrenceOverrides ?? {}) as Record<string, Record<string, unknown>>;

  // Every zone a DTSTART or DTEND is written in needs its VTIMEZONE (RFC 5545
  // §3.2.19), an occurrence moved to another zone included.
  // From the parsed tree, line by line: a regex over the raw text takes
  // quadratic time on a body full of unclosed VTIMEZONEs.
  const stored = original ? yield* parseComponents(original) : [];
  const origCalendar = stored.find((c) => c.type === "VCALENDAR");
  // The calendar's own X- lines (X-WR-CALNAME, X-MICROSOFT-CDO-..., ...).
  for (const p of origCalendar?.props ?? []) if (p.name.startsWith("X-")) lines.push(rawLine(p));
  const keptZones = stored.flatMap((c) => c.children).filter((c) => c.type === "VTIMEZONE");
  const keptNames = new Set(keptZones.map((k) => prop(k, "TZID")?.value.trim()));
  for (const z of keptZones) {
    lines.add(rawComponent(z));
    yield;
  }
  const year = Number(String(ev.start ?? "").slice(0, 4)) || new Date().getUTCFullYear();
  const zones = new Set<string>();
  if (tz && !allDay) zones.add(tz);
  if (typeof ev.recurrenceIdTimeZone === "string" && validZone(ev.recurrenceIdTimeZone)) zones.add(ev.recurrenceIdTimeZone);
  for (const o of Object.values(overrides)) {
    if (++n % EVERY === 0) yield;
    if (typeof o.timeZone === "string" && validZone(o.timeZone) && !(o.showWithoutTime ?? allDay)) zones.add(o.timeZone);
  }
  for (const z of zones) {
    if (isUtc(z) || keptNames.has(z)) continue;
    lines.add(vtimezone(z, year));
    yield;
  }

  // A single occurrence stored without its series (see instanceToEvent) is
  // written back with its RECURRENCE-ID; other such occurrences in the same
  // resource stay as they were.
  const instance = typeof ev.recurrenceId === "string" ? ev.recurrenceId : null;
  const instanceTz = typeof ev.recurrenceIdTimeZone === "string" && validZone(ev.recurrenceIdTimeZone) ? ev.recurrenceIdTimeZone : tz;
  const origVevents = stored.flatMap((c) => c.children).filter((c) => c.type === "VEVENT");
  const ridOf = (c: Component) => {
    const d = parseDate(prop(c, "RECURRENCE-ID"));
    return d ? d.local : null;
  };
  const masterOrig = instance === null
    ? origVevents.find((c) => !prop(c, "RECURRENCE-ID"))
    : origVevents.find((c) => ridOf(c) === instance) ?? origVevents[0];
  const extra = masterOrig ? yield* keptLines(masterOrig, ev) : [];

  // The stored override VEVENTs by occurrence key, for what the mapping
  // doesn't model (X- properties, attachments, parameters on its attendees).
  const origOverrides = new Map<string, Component>();
  for (const c of instance === null ? origVevents : []) {
    if (++n % EVERY === 0) yield;
    const d = parseDate(prop(c, "RECURRENCE-ID"));
    if (d) origOverrides.set(inZone(d, tz), c);
  }

  // An added occurrence comes back as an override with an empty patch, or as a
  // changed override whose key the recurrence rule doesn't produce (e.g. an
  // imported RDATE with its own details). Both need their RDATE, or the
  // occurrence (and any RECURRENCE-ID written for it) is gone.
  const originalRdates = new Set(masterOrig && instance === null ? yield* rdateKeys(masterOrig, tz) : []);
  const startStr = typeof ev.start === "string" ? ev.start.slice(0, 19) : null;
  const ruleObj = ev.recurrenceRule && typeof ev.recurrenceRule === "object" ? (ev.recurrenceRule as Record<string, unknown>) : null;
  const nonExcluded = Object.entries(overrides).filter(([, o]) => !o.excluded).map(([k]) => k);
  const unexpandedRule = !!ruleObj && ["byHour", "byMinute", "bySecond", "byWeekNo", "byYearDay"].some((k) => ruleObj[k] != null);
  const ruleSlots =
    !unexpandedRule && ruleObj && startStr && nonExcluded.length
      ? yield* occurrencesAmong(ruleObj, startStr, nonExcluded)
      : new Set<string>(startStr && nonExcluded.includes(startStr) ? [startStr] : []);
  const isRdate = (k: string, o: Record<string, unknown>) =>
    !o.excluded &&
    (originalRdates.has(k) ||
      (!origOverrides.has(k) &&
        (!Object.keys(o).length || (!unexpandedRule ? !ruleSlots.has(k) : !original && !ruleSlots.has(k)))));
  // An unknown VTIMEZONE TZID reads as floating; keep it on dates that stay floating.
  const masterCustomTz = !tz && !allDay ? customZone(masterOrig) : null;
  const rdates: string[] = [];
  const exdates: string[] = [];
  for (const [k, o] of Object.entries(overrides)) {
    if (++n % EVERY === 0) yield;
    if (o.excluded) exdates.push(dateLine("EXDATE", k, tz, allDay, masterCustomTz));
    if (isRdate(k, o)) rdates.push(dateLine("RDATE", k, tz, allDay, masterCustomTz));
  }
  const origParts = participantLines(masterOrig);
  // An unknown VTIMEZONE TZID still takes a UTC UNTIL, read without conversion.
  const ruleZone = tz ?? (masterCustomTz ? "Etc/UTC" : null);
  const rule = ev.recurrenceRule ? [`RRULE:${rruleString(ev.recurrenceRule as Record<string, unknown>, ruleZone, allDay)}`] : [];
  const instanceCustomTz = !instanceTz && !allDay ? customZone(masterOrig, "RECURRENCE-ID") ?? masterCustomTz : null;
  const instanceLine = instance === null ? undefined : dateLine("RECURRENCE-ID", instance, instanceTz, allDay, instanceCustomTz);
  const stampOf = (c: Component | undefined) => (c && opts.keepStamp ? utcStamp(prop(c, "DTSTAMP")) : null);
  const masterStamp = stampOf(masterOrig) ?? (opts.keepStamp && typeof ev.updated === "string" ? ev.updated : null);
  yield* vevent(lines, ev, tz, allDay, [...rule, ...rdates, ...exdates, ...extra], instanceLine, origParts, masterOrig, masterOrig, masterStamp, masterOrig, masterCustomTz);
  if (instance !== null) {
    for (const c of origVevents) {
      if (c !== masterOrig && prop(c, "RECURRENCE-ID")) lines.add(rawComponent(c));
      yield;
    }
  }

  const base: JsEvent = { ...ev, start: null, recurrenceRule: null, recurrenceOverrides: null };
  for (const [key, patch] of Object.entries(overrides)) {
    if (++n % EVERY === 0) yield;
    if (patch.excluded || (!Object.keys(patch).length && !origOverrides.has(key))) continue;
    yield;
    const o = copyOf(base);
    applyPatch(o, patch);
    // An occurrence starts at its own slot unless it was moved (RFC 8984 §4.3.5),
    // on the same wall clock when it is in another zone.
    o.start ??= key;
    const oTz = typeof o.timeZone === "string" && validZone(o.timeZone) ? o.timeZone : null;
    const own = origOverrides.get(key);
    // A reply leaves every VEVENT at the SEQUENCE it had: it is the organizer's.
    const ownSeq = own && prop(own, "SEQUENCE");
    if (opts.keepSequence && ownSeq) o.sequence = Number(ownSeq.value) || 0;
    const ownExtra = own ? yield* keptLines(own, o) : [];
    const ownParts = own ? new Map([...origParts, ...participantLines(own)]) : origParts;
    // Equal triggers can still have different recipients or sounds on this day.
    const alarmSource = own && ("alerts" in patch || sortedJson(yield* alerts(own)) === sortedJson(o.alerts)) ? own : masterOrig;
    const ownCustomTz = !oTz && o.showWithoutTime !== true ? customZone(own) ?? (own ? null : masterCustomTz) : null;
    const ridCustomTz = !tz && !allDay ? customZone(own, "RECURRENCE-ID") ?? masterCustomTz : null;
    yield* vevent(lines, o, oTz, o.showWithoutTime === true, ownExtra, dateLine("RECURRENCE-ID", key, tz, allDay, ridCustomTz), ownParts, own, alarmSource, stampOf(own) ?? masterStamp, own ?? masterOrig, ownCustomTz);
  }
  lines.push("END:VCALENDAR");
  // Each entry is one content line. A line break in a value that skipped
  // escaping would start a property of its own, so none gets through.
  const folded: string[] = [];
  for (const l of lines.all) {
    if (folded.length % EVERY === EVERY - 1) yield;
    folded.push(fold(l.replace(/[\r\n]+/g, " ")));
  }
  return folded.join("\r\n") + "\r\n";
}

/** Adds the VEVENT for `e` to `out`. */
function* vevent(
  out: Lines,
  e: JsEvent,
  tz: string | null,
  allDay: boolean,
  extra: string[],
  recurrenceId?: string,
  originalParticipants?: Map<string, ParsedLine>,
  stored?: Component,
  alarmSource: Component | undefined = stored,
  stamp: string | null = null,
  /** What `e` was until now: `stored`, for a new day the series. */
  was: Component | undefined = stored,
  customTz: string | null = null,
): Steps<void> {
  const start = String(e.start ?? "");
  // UID is TEXT (RFC 5545 §3.8.4.7) and read back unescaped, so it is written escaped.
  out.push("BEGIN:VEVENT", `UID:${escapeValue(String(e.uid ?? ""))}`, `DTSTAMP:${compactUtc((stamp && Date.parse(stamp)) || Date.now())}`);
  let n = 0;
  if (recurrenceId) out.push(recurrenceId);
  const endCustomTz = !tz && !allDay ? customZone(stored, "DTEND") ?? customTz : null;
  out.push(dateLine("DTSTART", start, tz, allDay, customTz));
  const duration = stored && prop(stored, "DURATION");
  const span = String(e.duration ?? (allDay ? "P1D" : "PT0S"));
  const { days, seconds } = parseDuration(span);
  if (allDay) {
    const wholeDays = Math.max(1, days + Math.floor(seconds / 86400));
    if (duration && duration.value === span && days > 0 && seconds === 0) out.push(rawLine(duration));
    else out.push(dateLine("DTEND", addDuration(`${start.slice(0, 10)}T00:00:00`, `P${wholeDays}D`, null, true), null, true));
  } else if (days > 0 || (days === 0 && seconds > 0)) {
    if (duration && duration.value === span) out.push(rawLine(duration));
    else if (e.recurrenceRule && days) out.push(`DURATION:${span}`);
    else out.push(dateLine("DTEND", addDuration(start, span, tz, false), tz, false, endCustomTz));
  }
  // A text the event still has is written as stored, with its LANGUAGE and ALTREP.
  const location = Object.values((e.locations ?? {}) as Record<string, { name?: string }>).find((l) => l?.name)?.name;
  for (const [name, value] of [["SUMMARY", e.title], ["DESCRIPTION", e.description], ["LOCATION", location]] as const) {
    const same = yield* sameText(stored, name, value);
    if (same) out.push(same);
    else if (same === null && value) out.push(`${name}:${escapeValue(String(value))}`);
  }
  out.add(yield* conferenceLines(e));
  out.add(yield* categoriesLine(e));
  if (typeof e.status === "string") out.push(`STATUS:${e.status.toUpperCase()}`);
  out.push(`TRANSP:${e.freeBusyStatus === "free" ? "TRANSPARENT" : "OPAQUE"}`);
  out.push(`CLASS:${e.privacy === "private" ? "PRIVATE" : e.privacy === "secret" ? "CONFIDENTIAL" : "PUBLIC"}`);
  const sequence = Number(e.sequence ?? 0) || 0;
  out.push(`SEQUENCE:${sequence}`);
  const newVersion = was && sequence > versionOf(was).sequence ? sequence : null;
  if (typeof e.created === "string") out.push(`CREATED:${compactUtc(Date.parse(e.created))}`);
  out.push(`LAST-MODIFIED:${compactUtc(Date.now())}`);
  out.add(extra);

  for (const p of Object.values((e.participants ?? {}) as Record<string, Record<string, unknown>>)) {
    if (++n % EVERY === 0) yield;
    const send = (p.sendTo as Record<string, string> | undefined)?.imip;
    const uri = typeof p.calendarAddress === "string" && /^[a-z][a-z0-9+.-]*:/i.test(p.calendarAddress) && !/^mailto:/i.test(p.calendarAddress)
      ? p.calendarAddress : null;
    const addr = uri ?? String(p.email ?? send ?? p.calendarAddress ?? "").replace(/^mailto:/i, "");
    if (!addr) continue;
    const roles = (p.roles ?? {}) as Record<string, boolean>;
    const orig = (n: string) => originalParticipants?.get(`${n} ${addr.toLowerCase()}`);
    const organizer = orig("ORGANIZER");
    const attendee = orig("ATTENDEE");
    // Both lines share one JSCalendar participant, but can have separate names and delegates.
    const old = organizer && attendee && was
      ? (yield* participants(was))?.[participantId(addr)] as Record<string, unknown> | undefined : undefined;
    const person = (line?: ParsedLine) => !line || !old ? p : {
      ...p,
      name: old.name === p.name ? line.params.CN?.[0] : p.name,
      sentBy: old.sentBy === p.sentBy ? line.params["SENT-BY"]?.[0]?.replace(/^mailto:/i, "") : p.sentBy,
    };
    if (roles.owner) out.push(participantLine("ORGANIZER", addr, person(organizer), organizer, newVersion));
    if (!roles.owner || roles.attendee || roles.chair || roles.optional || roles.informational) {
      out.push(participantLine("ATTENDEE", addr, person(attendee), attendee, newVersion));
    }
  }

  const storedAlarms = triggeredAlarms(alarmSource);
  for (const [id, a] of Object.entries((e.alerts ?? {}) as Record<string, Record<string, unknown> | null>)) {
    if (++n % EVERY === 0) yield;
    if (a) out.add(alarmLines(id, a, e.title, storedAlarms));
  }
  // Components the mapping doesn't model (RFC 9073 VLOCATION, PARTICIPANT) stay.
  for (const c of stored?.children ?? []) if (c.type !== "VALARM") out.add(rawComponent(c));
  out.push("END:VEVENT");
}

function rruleString(r: Record<string, unknown>, tz: string | null, allDay: boolean): string {
  const parts = [`FREQ=${String(r.frequency ?? "daily").toUpperCase()}`];
  if (r.interval && r.interval !== 1) parts.push(`INTERVAL=${r.interval}`);
  if (r.count) parts.push(`COUNT=${r.count}`);
  if (typeof r.until === "string") {
    const until = r.until.slice(0, 19);
    parts.push(`UNTIL=${allDay ? until.slice(0, 10).replace(/-/g, "") : tz ? compactUtc(localToUtc(until, tz)) : until.replace(/[-:]/g, "")}`);
  }
  const days = r.byDay as Array<{ day: string; nthOfPeriod?: number }> | null | undefined;
  if (days?.length) parts.push(`BYDAY=${days.map((d) => `${d.nthOfPeriod ?? ""}${d.day.toUpperCase()}`).join(",")}`);
  const lists: Array<[string, string]> = [
    ["byMonthDay", "BYMONTHDAY"], ["byMonth", "BYMONTH"], ["byYearDay", "BYYEARDAY"], ["byWeekNo", "BYWEEKNO"],
    ["byHour", "BYHOUR"], ["byMinute", "BYMINUTE"], ["bySecond", "BYSECOND"], ["bySetPosition", "BYSETPOS"],
  ];
  for (const [k, name] of lists) {
    const v = r[k] as unknown[] | null | undefined;
    if (v?.length) parts.push(`${name}=${v.join(",")}`);
  }
  if (typeof r.firstDayOfWeek === "string" && r.firstDayOfWeek !== "mo") parts.push(`WKST=${r.firstDayOfWeek.toUpperCase()}`);
  return parts.join(";");
}

/** An unknown TZID stored on `c`'s `propName`, null when it is a known zone, UTC or floating. */
function customZone(c: Component | undefined, propName = "DTSTART"): string | null {
  const line = c && prop(c, propName);
  const tzid = line?.params.TZID?.[0];
  return tzid && !zoneOf(line.params) ? tzid : null;
}

function dateLine(name: string, local: string, tz: string | null, allDay: boolean, customTz?: string | null): string {
  const compact = local.slice(0, 19).replace(/[-:]/g, "");
  if (allDay) return `${name};VALUE=DATE:${compact.slice(0, 8)}`;
  if (tz && isUtc(tz)) return `${name}:${compact}Z`;
  const zone = tz ?? customTz;
  return zone ? `${name};TZID=${quoteParam(zone)}:${compact}` : `${name}:${compact}`;
}

function addDuration(local: string, duration: string, tz: string | null, allDay: boolean): string {
  const zone = allDay || !tz ? "Etc/UTC" : tz;
  return utcToLocal(endMs(local.slice(0, 19), zone, duration), zone);
}

/**
 * Build a VTIMEZONE for `tz` from the platform's zone data, describing the
 * given year's transitions as yearly "nth / last weekday of the month" rules.
 * That holds for the EU and US zones; for anything more irregular the block
 * is only approximate, but it still carries the IANA TZID, which CalDAV
 * servers resolve on their own.
 */
function vtimezone(tz: string, year: number): string[] {
  const off = (ms: number) => Math.round((wallClock(ms, tz) - ms) / 60_000);
  const fmtOff = (m: number) => `${m < 0 ? "-" : "+"}${String(Math.floor(Math.abs(m) / 60)).padStart(2, "0")}${String(Math.abs(m) % 60).padStart(2, "0")}`;
  const out = ["BEGIN:VTIMEZONE", `TZID:${tz}`];
  const from = Date.UTC(year, 0, 1), to = Date.UTC(year + 1, 0, 1);
  const DAY = 86_400_000, MINUTE = 60_000;
  let prev = off(from);
  let found = false;
  // Day by day, then narrowed to the minute: zones don't all switch on a UTC
  // hour (America/St_Johns switches at 05:30 UTC).
  for (let next = from + DAY; next <= to; next += DAY) {
    if (off(next) === prev) continue;
    let lo = next - DAY, hi = next;
    while (hi - lo > MINUTE) {
      const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE;
      if (off(mid) === prev) lo = mid;
      else hi = mid;
    }
    const t = hi;
    const o = off(t);
    const wall = new Date(t + prev * 60_000);
    const day = wall.getUTCDate();
    const dim = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() + 1, 0)).getUTCDate();
    const nth = day + 7 > dim ? -1 : Math.ceil(day / 7);
    const wd = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"][wall.getUTCDay()];
    const kind = o > prev ? "DAYLIGHT" : "STANDARD";
    // What holds from January until then: before its first entry a VTIMEZONE says nothing.
    if (!found) {
      const now = kind === "DAYLIGHT" ? "STANDARD" : "DAYLIGHT";
      out.push(`BEGIN:${now}`, "DTSTART:19700101T000000", `TZOFFSETFROM:${fmtOff(prev)}`, `TZOFFSETTO:${fmtOff(prev)}`, `END:${now}`);
    }
    out.push(`BEGIN:${kind}`, `DTSTART:${wall.toISOString().slice(0, 19).replace(/[-:]/g, "")}`,
      `TZOFFSETFROM:${fmtOff(prev)}`, `TZOFFSETTO:${fmtOff(o)}`,
      `RRULE:FREQ=YEARLY;BYMONTH=${wall.getUTCMonth() + 1};BYDAY=${nth}${wd}`, `END:${kind}`);
    prev = o;
    found = true;
  }
  if (!found) {
    out.push("BEGIN:STANDARD", "DTSTART:19700101T000000", `TZOFFSETFROM:${fmtOff(prev)}`, `TZOFFSETTO:${fmtOff(prev)}`, "END:STANDARD");
  }
  out.push("END:VTIMEZONE");
  return out;
}

function isUtc(tz: string): boolean {
  return tz === "UTC" || tz === "Etc/UTC";
}

function compactUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

// Without recursion: an unclosed BEGIN nests everything after it, so a
// hostile body can be nested as deep as it has lines.
export function rawComponent(c: Component): string[] {
  const out: string[] = [];
  const todo: (Component | string)[] = [c];
  while (todo.length) {
    const next = todo.pop()!;
    if (typeof next === "string") {
      out.push(next);
      continue;
    }
    out.push(`BEGIN:${next.type}`, ...next.props.map(rawLine));
    todo.push(`END:${next.type}`, ...[...next.children].reverse());
  }
  return out;
}

export function rawLine(p: ParsedLine): string {
  const params = Object.entries(p.params).map(([k, vs]) => `;${k}=${vs.map(quoteParam).join(",")}`).join("");
  return `${p.name}${params}:${p.value}`;
}

/** A parameter value as written. RFC 5545 §3.2 has no way to put a double quote in one. */
function quoteParam(v: string): string {
  const s = v.replace(/"/g, "'");
  return /[:;,]/.test(s) ? `"${s}"` : s;
}
