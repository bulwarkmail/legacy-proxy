// CalendarEvent/takeOver with a guest's answer (METHOD:REPLY): it goes into the
// organizer's copy, where the calendar server doesn't do that. Only the guest
// can answer for themselves, and only their status and comment change.

import { afterEach, describe, expect, it } from "vitest";
import { takeOverLimits } from "../../src/caldav/takeOver.js";
import { icalToEvents } from "../../src/caldav/ical.js";
import { calendarEventTakeOver } from "../../src/jmap/methods/calendars.js";
import { account, ctx, idOf, inbox, keep, mailPart, mails, ME, puts, read, servers, set, stored, useInvitationHarness } from "./invitation-harness.js";

useInvitationHarness();

const BEN = "ben@other.example", CARL = "carl@other.example";
const calendar = (method: string | null, ...events: string[][]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "X-WR-CALNAME:Work", ...(method ? [`METHOD:${method}`] : []), ...events.flatMap((e) => ["BEGIN:VEVENT", "UID:m1", ...e, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");
const TIME = ["DTSTART;TZID=Europe/Berlin:20270104T100000", "DTEND;TZID=Europe/Berlin:20270104T110000"];
const line = (email: string, partstat: string, more = "") => `ATTENDEE;CN=${email.split("@")[0]};PARTSTAT=${partstat};RSVP=TRUE;SCHEDULE-AGENT=CLIENT${more}:mailto:${email}`;
const people = (ben = "NEEDS-ACTION", more = "") => [`ORGANIZER;CN=Anna:mailto:${ME}`, line(BEN, ben, more), line(CARL, "NEEDS-ACTION")];
/** Anna's own meeting, at its third version. */
const meeting = (...more: string[]) => ["SEQUENCE:2", "DTSTAMP:20261201T080000Z", ...TIME, "SUMMARY:Planning", "LOCATION:Room 1", ...more, ...people(), "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM"];
const WEEKLY = "RRULE:FREQ=WEEKLY;COUNT=4";
const MON = "2027-01-11T10:00:00";
const id = (day: string) => `RECURRENCE-ID;TZID=Europe/Berlin:202701${day}T100000`;
const day = (d: string, hour: string, ben: string, more = "") => [id(d), "SEQUENCE:2", "DTSTAMP:20261201T080000Z", `DTSTART;TZID=Europe/Berlin:202701${d}T${hour}0000`, "DURATION:PT1H", "SUMMARY:Planning", ...people(ben, more)];

interface Said { status?: string; seq?: number; stamp?: string; when?: string[]; guest?: string; more?: string[] }
const says = ({ status = "ACCEPTED", seq = 2, stamp = "20261202T080000Z", when = TIME, guest = BEN, more = [] }: Said = {}) =>
  [`SEQUENCE:${seq}`, `DTSTAMP:${stamp}`, ...when, "SUMMARY:Another title", "LOCATION:Elsewhere", `ORGANIZER:mailto:${ME}`, `ATTENDEE;PARTSTAT=${status}:mailto:${guest}`, ...more];
const open = (ics: string, { from = BEN, onlyCheck = false } = {}) => {
  Object.assign(inbox, { ics, from: `Somebody <${from}>` });
  return calendarEventTakeOver({ accountId: String(account.id), blobId: mailPart(), onlyCheck }, ctx());
};
const answer = (said: Said = {}, how: Parameters<typeof open>[1] = {}) => open(calendar("REPLY", says(said)), how);
const outcome = async (...args: Parameters<typeof answer>) => (await answer(...args)).outcome;
type People = Record<string, { email: string; participationStatus: string; participationComment?: string }>;
const event = () => icalToEvents(stored("m1")!)[0]! as unknown as { participants: People; recurrenceOverrides: Record<string, { participants?: People; start?: string }> | null };
const guestIn = (p: People | undefined, email = BEN) => Object.values(p ?? {}).find((x) => x.email === email);
const statuses = () => [guestIn(event().participants)?.participationStatus, guestIn(event().participants, CARL)?.participationStatus];

describe("a guest's answer to the user's meeting", () => {
  it("is shown first, and written on request: status and comment, nothing else, and no mail", async () => {
    keep("m1", calendar(null, meeting()));
    const before = stored("m1")!;
    const said = calendar("REPLY", says({ more: ["COMMENT:I'm\u0007late\\, \"10 min\"\\nBen^n"] }));
    const about = { guest: { email: BEN, name: "ben" }, ids: [idOf("m1")], from: BEN, headers: [{ name: "from", value: `Somebody <${BEN}>` }] };
    const entry = { recurrenceId: null, status: "accepted", oldStatus: "needs-action", comment: 'I\'m late, "10 min"\nBen^n' };
    expect(await open(said, { onlyCheck: true })).toMatchObject({ outcome: "newer", ...about, answers: [{ ...entry, outcome: "newer" }] });
    expect(puts).toHaveLength(0);
    expect(await open(said)).toMatchObject({ outcome: "updated", ...about, answers: [{ ...entry, outcome: "updated" }] });
    expect(statuses()).toEqual(["accepted", "needs-action"]);
    expect(guestIn(event().participants)!.participationComment).toBe(entry.comment);
    expect(stored("m1")).not.toContain("\u0007");
    const lines = (ics: string) => ics.replace(/\r\n /g, "").split("\r\n").filter((l) => !l.startsWith("LAST-MODIFIED"));
    const [was, is] = [lines(before), lines(stored("m1")!)];
    expect(is.filter((l) => !was.includes(l))).toHaveLength(1);
    expect(was.filter((l) => !is.includes(l))).toEqual([line(BEN, "NEEDS-ACTION")]);
    expect(mails).toHaveLength(0);
    expect(await open(said, { onlyCheck: true })).toMatchObject({ outcome: "current" });
    expect(await outcome({ stamp: "20261202T090000Z", more: ["COMMENT:On time after all"] })).toBe("updated");
    // Without a comment the old one goes.
    expect(await outcome({ status: "TENTATIVE", stamp: "20261203T080000Z" })).toBe("updated");
    expect(guestIn(event().participants)).not.toHaveProperty("participationComment");
  });

  it("stays when the user changes the meeting, and its comment isn't sent to the others", async () => {
    keep("m1", calendar(null, meeting()));
    await answer({ more: ["COMMENT:between us"] });
    await set({ sendSchedulingMessages: true, update: { [idOf("m1")]: { title: "Planning again", start: "2027-01-04T12:00:00" } } });
    expect(guestIn(event().participants)).toMatchObject({ participationStatus: "accepted", participationComment: "between us" });
    expect(mails.length).toBeGreaterThan(0);
    for (const m of mails) expect((await read(m)).ics).not.toMatch(/between us|X-BULWARK/);
  });

  it("goes with its comment when the guests are asked again, and isn't taken for the answer to that", async () => {
    keep("m1", calendar(null, meeting()));
    const first = { more: ["COMMENT:10 minutes late"] };
    await answer(first);
    // The webmail sends the status alone, or the guest with the comment they had.
    const move = (start: string, comment = {}) => set({ update: { [idOf("m1")]: { start, participants: Object.fromEntries(Object.entries(event().participants).map(([k, p]) => {
      const { participationComment: _c, ...rest } = p;
      return [k, p.email === ME ? p : { ...rest, ...comment, participationStatus: "needs-action" }];
    })) } } });
    await move("2027-01-04T12:00:00", { participationComment: "10 minutes late" });
    expect(guestIn(event().participants)).toMatchObject({ participationStatus: "needs-action" });
    expect(stored("m1")).not.toContain("10 minutes late");
    expect(await outcome(first)).toBe("olderVersion");
    // Back at the time it was to.
    await move("2027-01-04T10:00:00");
    expect(await outcome(first)).toBe("olderVersion");
    expect(statuses()[0]).toBe("needs-action");
    // The next one counts, also from a program with a slow clock, or one that names no version.
    const now = new Date(Date.now() + 60_000).toISOString().replace(/[-:]|\.\d{3}/g, "");
    expect(await outcome({ seq: 0, stamp: now }, { onlyCheck: true })).toBe("newer");
    expect(await outcome({ seq: 4, status: "TENTATIVE", stamp: "20261202T080001Z" })).toBe("updated");
    expect(statuses()[0]).toBe("tentative");
  });

  describe("that is taken back while SEQUENCE stays", () => {
    const reset = () => Object.fromEntries(Object.entries(event().participants).map(([k, p]) => [k, p.email === ME ? p : { ...p, participationStatus: "needs-action" }]));
    const change = (patch: Record<string, unknown>) => set({ update: { [idOf("m1")]: patch } });
    it.each<[string, boolean, () => Promise<unknown>]>([
      ["by a client that sends the status alone", false, () => change(Object.fromEntries(Object.keys(event().participants).map((k) => [`participants/${k}/participationStatus`, "needs-action"])))],
      ["by a client that sends the SEQUENCE it had, and moves the meeting back later", false, async () => {
        await change({ start: "2027-01-04T12:00:00", sequence: 2, participants: reset() });
        await change({ start: "2027-01-04T10:00:00", sequence: 2 });
      }],
      ["by another program that leaves the note", true, async () => void keep("m1", stored("m1")!.replace("PARTSTAT=DECLINED", "PARTSTAT=NEEDS-ACTION"))],
    ])("%s, doesn't let an older one count as new", async (_how, keepsComment, takeBack) => {
      keep("m1", calendar(null, meeting()));
      const held = { status: "DECLINED", stamp: "20261205T080000Z", more: ["COMMENT:On holiday"] };
      await answer(held);
      await takeBack();
      expect(statuses()[0]).toBe("needs-action");
      expect(stored("m1")).toContain("SEQUENCE:2");
      expect(stored("m1")!.includes("On holiday")).toBe(keepsComment);
      expect(await outcome({ stamp: "20261203T080000Z" })).toBe("olderAnswer");
      expect(await outcome(held, { onlyCheck: true })).toBe("newer");
      expect(await outcome({ stamp: "20261206T080000Z" })).toBe("updated");
    });

    it("for one day of a series, neither", async () => {
      keep("m1", calendar(null, meeting("RRULE:FREQ=WEEKLY;COUNT=4")));
      const on11 = (stamp: string, status = "ACCEPTED") => calendar("REPLY", says({ status, stamp, when: ["DTSTART;TZID=Europe/Berlin:20270111T100000"], more: [id("11")] }));
      await open(on11("20261205T080000Z", "DECLINED"));
      await change({ [`recurrenceOverrides/${MON}`]: { participants: reset() } });
      expect(stored("m1")).not.toContain("PARTSTAT=DECLINED");
      expect(await open(on11("20261203T080000Z"))).toMatchObject({ outcome: "olderAnswer" });
      expect(await open(on11("20261206T080000Z"))).toMatchObject({ outcome: "updated" });
    });
  });

  it("counts when the guest's clock is five minutes slow and the meeting was just moved", async () => {
    keep("m1", calendar(null, meeting()));
    await answer();
    await set({ update: { [idOf("m1")]: { start: "2027-01-04T12:00:00", participants: Object.fromEntries(Object.entries(event().participants).map(([k, p]) => [k, p.email === ME ? p : { ...p, participationStatus: "needs-action" }])) } } });
    expect(statuses()[0]).toBe("needs-action");
    const stamp = new Date(Date.now() - 5 * 60_000).toISOString().replace(/[-:]|\.\d{3}/g, "");
    expect(await outcome({ seq: 3, stamp, when: ["DTSTART;TZID=Europe/Berlin:20270104T120000"] })).toBe("updated");
    // A last one from before the move, opened after it, changes nothing.
    expect(await outcome({ status: "DECLINED", stamp: "20261204T080000Z" })).toBe("olderAnswer");
  });

  it("doesn't replace a newer one, whichever mail is opened last", async () => {
    keep("m1", calendar(null, meeting()));
    await answer({ status: "DECLINED", stamp: "20261205T080000Z" });
    for (const older of [{ stamp: "20261204T080000Z" }, { seq: 1, stamp: "20261206T080000Z" }]) expect(await answer(older)).toMatchObject({ outcome: "olderAnswer", answers: [{ oldStatus: "declined" }] });
    expect(statuses()[0]).toBe("declined");
    expect(await outcome({ stamp: "20261205T080000Z" })).toBe("updated");
    const undated = says({ status: "TENTATIVE" }).filter((l) => !l.startsWith("DTSTAMP"));
    expect(await open(calendar("REPLY", undated))).toMatchObject({ outcome: "updated" });
  });

  it("counts for an earlier version only while the time is the same", async () => {
    keep("m1", calendar(null, meeting()));
    const at = (start: string, end?: string) => [`DTSTART:20270104T${start}Z`, ...(end ? [`DTEND:20270104T${end}Z`] : [])];
    // SEQUENCE went up for another room.
    for (const when of [TIME, at("090000"), at("090000", "100000")]) expect(await outcome({ seq: 0, when }, { onlyCheck: true })).toBe("newer");
    for (const when of [[], at("080000", "090000"), at("090000", "093000"), [...TIME, WEEKLY]]) expect(await outcome({ seq: 0, when })).toBe("olderVersion");
    expect(await outcome({ seq: 2, when: [] })).toBe("updated");
  });

  it("is only the guest's own, or of who the calendar names as sending for them", async () => {
    keep("m1", calendar(null, meeting()));
    const forged = [says(), says().map((l) => l.replace("ATTENDEE;", `ATTENDEE;SENT-BY="mailto:mallory@x.example";`))];
    for (const e of forged) expect(await open(calendar("REPLY", e), { from: "mallory@x.example" })).toMatchObject({ outcome: "notFromGuest", guest: { email: BEN } });
    expect(await outcome({}, { from: CARL })).toBe("notFromGuest");
    expect(await outcome({ guest: "mallory@x.example" }, { from: "mallory@x.example" })).toBe("notInvited");
    expect(puts).toHaveLength(0);
    keep("m1", calendar(null, meeting().map((l) => l.replace("CN=ben;", `CN=ben;SENT-BY="mailto:office@other.example";`))));
    expect(await outcome({}, { from: "office@other.example" })).toBe("updated");
    // Capitals are the same person, and a program may list all the guests.
    expect(await open(calendar("REPLY", [line(CARL, "ACCEPTED"), ...says({ status: "DECLINED", stamp: "20261209T080000Z", guest: "Ben@Other.example" })]))).toMatchObject({ outcome: "updated" });
    expect(statuses()).toEqual(["declined", "needs-action"]);
  });

  it("isn't stuck with one that was written by a clock ahead of time", async () => {
    const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString().replace(/[-:]|\.\d{3}/g, "");
    // A little ahead, the two mails still tell which is the newer one, also when they are opened the other way round.
    keep("m1", calendar(null, meeting()));
    expect(await outcome({ status: "DECLINED", stamp: minutes(6) })).toBe("updated");
    expect(await outcome({ stamp: minutes(4) })).toBe("olderAnswer");
    expect(await outcome({ status: "TENTATIVE", stamp: minutes(8) })).toBe("updated");
    keep("m1", calendar(null, meeting()));
    expect(await outcome({ stamp: "20990101T080000Z" })).toBe("updated");
    expect(await outcome({ status: "DECLINED", stamp: minutes(0) })).toBe("updated");
  });

  it("can be tried again when the mail server doesn't say who sent the mail, but not once the mail is gone", async () => {
    keep("m1", calendar(null, meeting()));
    servers.noHeaders = true;
    await expect(answer()).rejects.toMatchObject({ type: "serverUnavailable" });
    servers.noHeaders = false;
    servers.mailGone = true;
    await expect(answer()).rejects.toMatchObject({ type: "blobNotFound" });
    servers.mailGone = false;
    expect(await outcome()).toBe("updated");
  });

  it("is on every line of a guest the event has twice", async () => {
    keep("m1", calendar(null, [...meeting(), line("Ben@Other.example", "NEEDS-ACTION")]));
    expect(await outcome()).toBe("updated");
    expect(stored("m1")!.match(/PARTSTAT=[A-Z-]+(?=[^\r]*ben@)/gi)).toEqual(["PARTSTAT=ACCEPTED", "PARTSTAT=ACCEPTED"]);
    expect(statuses()).toEqual(["accepted", "needs-action"]);
  });

  it("changes no meeting of somebody else's, and none that isn't there", async () => {
    keep("m1", calendar(null, meeting().map((l) => l.replace(ME, "olga@other.example"))));
    expect(await outcome()).toBe("notOrganizer");
    keep("m1", calendar(null, meeting()).replace("UID:m1", "UID:m2"));
    expect(await answer()).toMatchObject({ outcome: "notFound", ids: [], guest: { email: BEN }, answers: [{ status: "accepted", oldStatus: null }] });
    expect(puts).toHaveLength(0);
  });

  it("is only reported when the guest sends somebody else or proposes another time", async () => {
    keep("m1", calendar(null, meeting()));
    expect(await answer({ status: "DELEGATED" })).toMatchObject({ outcome: "delegated", answers: [{ status: "delegated" }] });
    expect(await open(calendar("COUNTER", says()))).toMatchObject({ outcome: "proposal", guest: { email: BEN }, answers: [] });
    expect(puts).toHaveLength(0);
  });

  it.each([
    ["names nobody", says().filter((l) => !l.startsWith("ATTENDEE"))],
    ["says neither yes nor no", says({ status: "NEEDS-ACTION" })],
    ["is about all following days", says({ more: [id("11").replace(";", ";RANGE=THISANDFUTURE;")] })],
    ["has a SEQUENCE that is no number", says().map((l) => l.replace("SEQUENCE:2", "SEQUENCE:x"))],
    ["has a day that is no date", says({ more: ["RECURRENCE-ID:soon"] })],
  ])("is none when the mail %s", async (_what, e) => {
    keep("m1", calendar(null, meeting()));
    expect(await open(calendar("REPLY", e))).toMatchObject({ outcome: "notAnUpdate" });
  });

  it("is none when the mail is about two guests or two meetings", async () => {
    keep("m1", calendar(null, meeting(WEEKLY)));
    expect(await open(calendar("REPLY", says(), says({ guest: CARL, more: [id("11")] })))).toMatchObject({ outcome: "notAnUpdate" });
    expect(await open(calendar("REPLY", says(), says({ more: [id("11")] })).replace(/UID:m1(?![\s\S]*UID:m1)/, "UID:m2"))).toMatchObject({ outcome: "notAnUpdate" });
    expect(puts).toHaveLength(0);
  });
});

describe("where the calendar server writes to guests itself", () => {
  const server = (...l: string[]) => meeting(...l).map((x) => x.replace(";SCHEDULE-AGENT=CLIENT", ""));
  it("nothing is written, as it could tell all of them", async () => {
    keep("m1", calendar(null, server()));
    servers.dav = "1, calendar-access, calendar-auto-schedule";
    for (const onlyCheck of [true, false]) expect(await answer({}, { onlyCheck })).toMatchObject({ outcome: "byServer", answers: [{ outcome: "byServer", oldStatus: "needs-action" }] });
    // It has put the answer in already.
    keep("m1", calendar(null, server().map((l) => l.replace("PARTSTAT=NEEDS-ACTION", "PARTSTAT=ACCEPTED"))));
    expect(await outcome()).toBe("current");
    servers.dav = null;
    await expect(answer({ status: "DECLINED" })).rejects.toMatchObject({ type: "serverFail" });
    servers.dav = "1, calendar-access";
    servers.sender = "server";
    expect(await outcome({ status: "DECLINED" })).toBe("byServer");
    expect(puts).toHaveLength(0);
    servers.sender = undefined;
    expect(await outcome({ status: "DECLINED" })).toBe("updated");
  });

  it("an answer goes in when all guests are the proxy's to write to", async () => {
    servers.dav = "1, calendar-access, calendar-auto-schedule";
    keep("m1", calendar(null, meeting()));
    expect(await outcome()).toBe("updated");
  });
});

describe("a series", () => {
  const own = `;X-BULWARK-ANSWERED=2/20261203T080000Z`;
  const about = (d: string, said: Said = {}) => says({ when: [`DTSTART;TZID=Europe/Berlin:202701${d}T100000`], ...said, more: [id(d), ...(said.more ?? [])] });
  const benOn = (key: string) => guestIn(event().recurrenceOverrides?.[key]?.participants)?.participationStatus;

  it("gets an answer to one day for that day alone, at its time", async () => {
    keep("m1", calendar(null, meeting(WEEKLY), day("18", "15", "NEEDS-ACTION")));
    expect(await open(calendar("REPLY", about("11", { status: "DECLINED", more: ["COMMENT:On holiday"] })))).toMatchObject({
      outcome: "updated", answers: [{ recurrenceId: MON, status: "declined", oldStatus: "needs-action", comment: "On holiday" }],
    });
    expect(statuses()).toEqual(["needs-action", "needs-action"]);
    expect([benOn(MON), benOn("2027-01-18T10:00:00")]).toEqual(["declined", undefined]);
    expect(event().recurrenceOverrides![MON]).not.toHaveProperty("start");
    expect(stored("m1")!.match(/BEGIN:VALARM/g)).toHaveLength(2);
    // The first day is one like the others.
    expect(await open(calendar("REPLY", about("04")))).toMatchObject({ outcome: "updated", answers: [{ recurrenceId: "2027-01-04T10:00:00" }] });
    expect(statuses()[0]).toBe("needs-action");
    // Answered for the time before the organizer moved that day.
    expect(await open(calendar("REPLY", about("18", { seq: 1 })))).toMatchObject({ outcome: "olderVersion" });
    // It keeps its new one; named in UTC it is the same day.
    expect(await open(calendar("REPLY", about("18", { when: ["DTSTART:20270118T140000Z"] }).map((l) => l.replace(id("18"), "RECURRENCE-ID:20270118T090000Z"))))).toMatchObject({ outcome: "updated" });
    expect(event().recurrenceOverrides!["2027-01-18T10:00:00"]).toMatchObject({ start: "2027-01-18T15:00:00" });
    expect(benOn("2027-01-18T10:00:00")).toBe("accepted");
  });

  it("leaves days with an answer of their own when the whole of it is answered", async () => {
    keep("m1", calendar(null, meeting(WEEKLY), day("11", "10", "DECLINED", own), day("18", "15", "NEEDS-ACTION"), day("25", "15", "TENTATIVE")));
    expect(await outcome()).toBe("updated");
    expect(statuses()[0]).toBe("accepted");
    const written = stored("m1")!.replace(/\r\n /g, "").split("BEGIN:VEVENT").slice(2).map((v) => /PARTSTAT=([A-Z-]+)[^\r]*ben@/.exec(v)![1]);
    expect(written).toEqual(["DECLINED", "ACCEPTED", "TENTATIVE"]);
    // Also one that says the same as the series did.
    await open(calendar("REPLY", about("11", { stamp: "20261204T080000Z" })));
    expect(await outcome({ status: "TENTATIVE", stamp: "20261205T080000Z" })).toBe("updated");
    expect(benOn(MON)).toBe("accepted");
    // The answer to a day from before the one to the series says nothing any more.
    expect(await open(calendar("REPLY", about("18", { status: "DECLINED", stamp: "20261201T090000Z", when: [] })))).toMatchObject({ outcome: "olderAnswer" });
  });

  it("goes with its comment for the one day the guests are asked again for", async () => {
    keep("m1", calendar(null, meeting(WEEKLY)));
    const late = { more: ["COMMENT:10 minutes late"] };
    await answer(late);
    const askAgain = (start: string) => set({ update: { [idOf("m1")]: { [`recurrenceOverrides/${MON}`]: { start, participants: Object.fromEntries(Object.entries(event().participants).map(([k, p]) => [k, p.email === ME ? p : { ...p, participationStatus: "needs-action" }])) } } } });
    await askAgain("2027-01-11T15:00:00");
    const lineOn = (n: number) => stored("m1")!.replace(/\r\n /g, "").split("BEGIN:VEVENT")[n]!.match(/ATTENDEE[^\r]*ben@[^\r]*/)![0];
    expect(lineOn(1)).toContain("10 minutes late");
    expect(lineOn(2)).toContain("PARTSTAT=NEEDS-ACTION");
    expect(lineOn(2)).not.toContain("10 minutes late");
    // Back at its time: neither the old answer to the series nor one to that day counts for it.
    await askAgain(MON);
    expect(await open(calendar("REPLY", about("11")))).toMatchObject({ outcome: "olderVersion" });
    keep("m1", stored("m1")!.replace(/PARTSTAT=ACCEPTED/, "PARTSTAT=NEEDS-ACTION"));
    expect(await outcome({ stamp: "20261202T090000Z" })).toBe("updated");
    expect([lineOn(1), lineOn(2)].map((l) => /PARTSTAT=([A-Z-]+)/.exec(l)![1])).toEqual(["ACCEPTED", "NEEDS-ACTION"]);
  });

  it("goes in for the changed days as well when the guests were asked again for all of it", async () => {
    const accepted = (l: string) => l.replace(/PARTSTAT=NEEDS-ACTION/, "PARTSTAT=ACCEPTED");
    keep("m1", calendar(null, meeting(WEEKLY).map(accepted), day("18", "10", "ACCEPTED", own).map(accepted)));
    const ask = (p: People) => Object.fromEntries(Object.entries(p).map(([k, x]) => [k, x.email === ME ? x : { ...x, participationStatus: "needs-action" }]));
    const key = "2027-01-18T10:00:00";
    await set({ update: { [idOf("m1")]: { title: "Planning again", participants: ask(event().participants), [`recurrenceOverrides/${key}`]: { title: "Review", participants: ask(event().participants) } } } });
    expect([statuses()[0], benOn(key) ?? "as the series"]).toEqual(["needs-action", "as the series"]);
    expect(await outcome({ seq: 3, stamp: "20261210T080000Z" })).toBe("updated");
    expect([statuses()[0], benOn(key) ?? "as the series"]).toEqual(["accepted", "as the series"]);
  });

  it("leaves a day that was moved after the version the answer is to", async () => {
    keep("m1", calendar(null, meeting(WEEKLY), day("11", "10", "NEEDS-ACTION"), day("18", "15", "NEEDS-ACTION")));
    expect(await outcome({ seq: 1 })).toBe("updated");
    const written = stored("m1")!.split("BEGIN:VEVENT").slice(2).map((v) => /PARTSTAT=([A-Z-]+)[^\r]*ben@/.exec(v)![1]);
    expect(written).toEqual(["ACCEPTED", "NEEDS-ACTION"]);
  });

  it("takes an answer to an earlier version for a day that is still at its time", async () => {
    keep("m1", calendar(null, meeting(WEEKLY)));
    expect(await open(calendar("REPLY", about("11", { seq: 1 })))).toMatchObject({ outcome: "updated" });
    expect(await open(calendar("REPLY", about("18", { seq: 1, when: ["DTSTART;TZID=Europe/Berlin:20270118T120000"] })))).toMatchObject({ outcome: "olderVersion" });
  });

  it("gets several answers from one mail, each on the guest's own line", async () => {
    keep("m1", calendar(null, ["LAST-MODIFIED:20261201T080000Z", ...meeting(WEEKLY)], ["LAST-MODIFIED:20261201T080000Z", ...day("11", "10", "NEEDS-ACTION")]));
    expect(await open(calendar("REPLY", says(), about("11", { status: "DECLINED", stamp: "20261203T080000Z" })))).toMatchObject({ outcome: "updated" });
    expect(statuses()).toEqual(["accepted", "needs-action"]);
    expect(benOn(MON)).toBe("declined");
    expect(guestIn(event().recurrenceOverrides?.[MON]?.participants, CARL)?.participationStatus).toBe("needs-action");
    expect(stored("m1")!.match(/LAST-MODIFIED/g)).toHaveLength(2);
    // The day has gone along with the first answer; the next one to the series leaves it.
    expect(await outcome({ status: "TENTATIVE", stamp: "20261204T080000Z" })).toBe("updated");
    expect(benOn(MON)).toBe("declined");
  });

  it("knows which days it doesn't have, and takes the others of the same mail", async () => {
    const cancelled = [...day("25", "10", "NEEDS-ACTION"), "STATUS:CANCELLED"];
    keep("m1", calendar(null, meeting(WEEKLY, "EXDATE;TZID=Europe/Berlin:20270118T100000"), cancelled));
    const res = await open(calendar("REPLY", about("18"), about("12"), about("25"), about("11")));
    expect(res.outcome).toBe("updated");
    expect(res.answers!.map((a) => a.outcome)).toEqual(["dayGone", "dayGone", "dayGone", "updated"]);
    expect(Object.keys(event().recurrenceOverrides!).sort()).toEqual([MON, "2027-01-18T10:00:00", "2027-01-25T10:00:00"]);
  });

  it("asks whether the guest is invited to that day", async () => {
    keep("m1", calendar(null, meeting(WEEKLY), day("11", "10", "NEEDS-ACTION").filter((l) => !l.includes(BEN))));
    expect(await open(calendar("REPLY", about("11")))).toMatchObject({ outcome: "notInvited" });
    for (const d of ["18", "19"]) expect(await open(calendar("REPLY", about(d, { guest: "dora@x.example" })), { from: "dora@x.example" })).toMatchObject({ outcome: "notInvited" });
  });

  it("isn't needed for an answer that names the only day of a meeting", async () => {
    keep("m1", calendar(null, meeting()));
    expect(await open(calendar("REPLY", about("11")))).toMatchObject({ outcome: "dayGone" });
    expect(await open(calendar("REPLY", says({ more: [id("04")] })))).toMatchObject({ outcome: "updated", answers: [{ recurrenceId: null }] });
    expect(event().recurrenceOverrides ?? null).toBeNull();
  });

  describe("with too many guests and days", () => {
    const limits = { ...takeOverLimits };
    afterEach(() => void Object.assign(takeOverLimits, limits));
    it("stays as it was", async () => {
      keep("m1", calendar(null, meeting(WEEKLY)));
      takeOverLimits.maxLines = 20;
      const before = stored("m1");
      await expect(open(calendar("REPLY", about("11"), about("18")))).rejects.toMatchObject({ type: "serverFail", message: expect.stringContaining("too many days and people") });
      expect(stored("m1")).toBe(before);
    });
  });
});

it("uses the time of a repeated acceptance to reject a delayed decline", async () => {
  keep("m1", calendar(null, meeting()));
  await answer({ stamp: "20261202T090000Z" });
  const first = stored("m1");
  const latest = { stamp: "20261202T110000Z" };
  await answer(latest, { onlyCheck: true });
  expect(stored("m1")).toBe(first);
  await answer(latest);
  expect(await outcome({ status: "DECLINED", stamp: "20261202T100000Z" })).toBe("olderAnswer");
  expect(statuses()[0]).toBe("accepted");
});
