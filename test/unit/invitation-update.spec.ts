// CalendarEvent/takeOver: an organizer's newer version of a meeting, from a
// mail, over the copy in a guest's calendar. Only the organizer of the stored
// event can change it, and what is the guest's own stays.

import { describe, expect, it } from "vitest";
import { calendarEventParse, calendarEventSet, calendarEventTakeOver } from "../../src/jmap/methods/calendars.js";
import { account, ctx, inbox, keep, mailPart, mails, ME, puts, store, stored, useInvitationHarness } from "./invitation-harness.js";

useInvitationHarness();

const OLGA = "olga@other.example";
const file = (method: string | null, ...events: string[][]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...(method ? [`METHOD:${method}`] : []), ...events.flatMap((e) => ["BEGIN:VEVENT", "UID:m1", ...e, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
const people = (partstat: string, organizer = OLGA) => [`ORGANIZER;CN=Olga:mailto:${organizer}`, `ATTENDEE;PARTSTAT=${partstat};RSVP=TRUE:mailto:${ME}`, "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:ben@corp.example"];
const at = (hour: string) => [`DTSTART:20270104T${hour}0000Z`, `DTEND:20270104T${hour}3000Z`];
const version = (sequence: number, stamp = "20261201T080000Z") => [`SEQUENCE:${sequence}`, `DTSTAMP:${stamp}`];
/** The copy in the calendar: accepted, with an alarm, a category and a note of the guest's own. */
const copy = (more: string[] = []) => file(null, [
  ...version(1), ...at("09"), "SUMMARY:Review", "DESCRIPTION:Agenda\\n\\nMy note: bring the plan", ...people("ACCEPTED"), "CATEGORIES:blue", ...more,
  "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM",
]);

const open = async (ics: string, from = `Olga <${OLGA}>`, onlyCheck = false) => {
  Object.assign(inbox, { ics, from });
  return (await calendarEventTakeOver({ accountId: String(account.id), blobId: mailPart(), onlyCheck }, ctx())).outcome;
};
const moved = (sequence = 2, stamp?: string, organizer?: string) => file("REQUEST", [...version(sequence, stamp), ...at("14"), "SUMMARY:Review", "DESCRIPTION:Agenda", ...people("NEEDS-ACTION", organizer)]);

describe("from the organizer", () => {
  it("takes a new time over, opens the answer again and keeps what is the guest's own", async () => {
    keep("m1", copy());
    expect(await open(moved(), undefined, true)).toBe("newer");
    expect(puts).toHaveLength(0);
    expect(await open(moved())).toBe("updated");
    const ics = stored("m1")!;
    expect(ics).toContain("DTSTART:20270104T140000Z");
    expect(ics).toMatch(new RegExp(`ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${ME}`));
    for (const own of ["TRIGGER:-PT10M", "CATEGORIES:blue", "My note: bring the plan"]) expect(ics).toContain(own);
    expect(ics).toMatch(/SEQUENCE:2[\s\S]*DTSTAMP:20261201T080000Z/);
    expect(ics).not.toContain("METHOD");
    // The server is asked not to answer the organizer by itself.
    expect(puts[0]).toMatchObject({ "Schedule-Reply": "F" });
    expect(mails).toEqual([]);
    expect(await open(moved())).toBe("current");
  });

  it("keeps the answer when the time stays, whatever the organizer's copy says", async () => {
    keep("m1", copy());
    expect(await open(file("REQUEST", [...version(1, "20261202T080000Z"), "DTSTART;TZID=Europe/Berlin:20270104T100000", "DURATION:PT30M", "SUMMARY:Review", "LOCATION:Room 2", ...people("NEEDS-ACTION")]))).toBe("updated");
    expect(stored("m1")).toContain("LOCATION:Room 2");
    expect(stored("m1")).toMatch(new RegExp(`PARTSTAT=ACCEPTED[^\\r]*:mailto:${ME}`));
  });

  it("takes only a higher SEQUENCE, or the same one written later", async () => {
    keep("m1", copy());
    const before = stored("m1");
    for (const old of [moved(0, "20261230T080000Z"), moved(1), moved(1, "20261130T080000Z")]) expect(await open(old)).toBe("current");
    expect(stored("m1")).toBe(before);
  });

  it("knows the organizer in capitals, and the one who sends for them once the stored event says so", async () => {
    keep("m1", copy());
    expect(await open(moved(), "OLGA@Other.Example")).toBe("updated");
    keep("m1", copy().replace("ORGANIZER;CN=Olga", 'ORGANIZER;SENT-BY="mailto:pa@other.example"'));
    expect(await open(moved(), "pa@other.example")).toBe("updated");
  });

  it("takes one changed day over and leaves the others, with a day the guest took out", async () => {
    keep("m1", copy(["RRULE:FREQ=WEEKLY;COUNT=4", "EXDATE:20270118T090000Z"]));
    const day = (d: string, hour: string) => [...version(2), `RECURRENCE-ID:202701${d}T090000Z`, `DTSTART:202701${d}T${hour}0000Z`, `DTEND:202701${d}T${hour}3000Z`, "SUMMARY:Review", ...people("NEEDS-ACTION")];
    expect(await open(file("REQUEST", day("11", "15"), day("18", "15")))).toBe("updated");
    const [, master, other, ...rest] = stored("m1")!.split("BEGIN:VEVENT");
    expect(master).toMatch(/DTSTART:20270104T090000Z[\s\S]*PARTSTAT=ACCEPTED/);
    expect(other).toMatch(/RECURRENCE-ID:20270111T090000Z[\s\S]*DTSTART:20270111T150000Z[\s\S]*PARTSTAT=NEEDS-ACTION[\s\S]*TRIGGER:-PT10M/);
    expect(rest).toEqual([]);
  });
});

describe("from anybody else", () => {
  it.each([
    ["another sender", `Olga <eve@evil.example>`, moved()],
    ["another sender who writes the organizer's address as a name", `"${OLGA}" <eve@evil.example>`, moved()],
    ["two senders", `${OLGA}, eve@evil.example`, moved()],
    ["another sender who names themselves the organizer", "eve@evil.example", moved(9, undefined, "eve@evil.example")],
    ["a sender whom only the mail lets send for the organizer", "eve@evil.example", moved().replace("ORGANIZER;CN=Olga", 'ORGANIZER;SENT-BY="mailto:eve@evil.example"')],
    ["the organizer's real address, for a file that names another organizer", OLGA, moved(9, undefined, "eve@evil.example")],
  ])("changes nothing: %s", async (_what, from, ics) => {
    keep("m1", copy());
    expect(await open(ics, from)).toBe("notFromOrganizer");
    expect(puts).toHaveLength(0);
  });

  it("changes nothing for a cancellation, an uploaded file, or a meeting the user organizes", async () => {
    keep("m1", copy());
    expect(await open(moved().replace("METHOD:REQUEST", "METHOD:CANCEL"))).toBe("notAnUpdate");
    await expect(calendarEventTakeOver({ accountId: String(account.id), blobId: "Uabc" }, ctx())).rejects.toMatchObject({ type: "invalidArguments" });
    keep("m1", copy().replaceAll(OLGA, ME));
    expect(await open(moved(9, undefined, ME), ME)).toBe("notAnUpdate");
    expect(puts).toHaveLength(0);
  });
});

it("keeps the organizer's version when an invitation is added without it", async () => {
  Object.assign(inbox, { ics: moved(4, "20261205T080000Z") });
  const blobId = mailPart();
  const { parsed } = await calendarEventParse({ accountId: String(account.id), blobIds: [blobId] }, { account, store, pool: ctx().pool });
  const [invitation] = parsed[blobId]!;
  expect(invitation).toMatchObject({ method: "request", sequence: 4, updated: "2026-12-05T08:00:00Z" });
  // What the webmail adds: the invitation without its SEQUENCE and time.
  const { uid, title, start, duration, timeZone, participants } = invitation!;
  await calendarEventSet({ accountId: String(account.id), create: { n: { uid, title, start, duration, timeZone, participants } } }, ctx());
  expect(stored("m1")).toMatch(/DTSTAMP:20261205T080000Z[\s\S]*SEQUENCE:4/);
  expect(await open(moved(4, "20261205T080000Z"))).toBe("current");
});
