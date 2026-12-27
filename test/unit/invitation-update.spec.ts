// CalendarEvent/takeOver: an organizer's newer version of a meeting, from a
// mail, over the copy in a guest's calendar. Only the organizer of the stored
// event can change it, and what is the guest's own stays.

import { describe, expect, it } from "vitest";
import { calendarEventParse, calendarEventSet, calendarEventTakeOver } from "../../src/jmap/methods/calendars.js";
import { account, ctx, guest, idOf, inbox, keep, mailPart, mails, ME, puts, read, servers, set, store, stored, useInvitationHarness } from "./invitation-harness.js";

useInvitationHarness();

const OLGA = "olga@other.example";
const file = (method: string | null, ...events: string[][]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...(method ? [`METHOD:${method}`] : []), ...events.flatMap((e) => ["BEGIN:VEVENT", "UID:m1", ...e, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
const people = (partstat: string, organizer = OLGA) => [`ORGANIZER;CN=Olga:mailto:${organizer}`, `ATTENDEE;PARTSTAT=${partstat};RSVP=TRUE:mailto:${ME}`, "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:ben@corp.example"];
const at = (hour: string) => [`DTSTART:20270104T${hour}0000Z`, `DTEND:20270104T${hour}3000Z`];
const version = (sequence: number, stamp = "20261201T080000Z") => [`SEQUENCE:${sequence}`, `DTSTAMP:${stamp}`];
/** The copy in the calendar: accepted, with an alarm and a category of the guest's own. */
const copy = (more: string[] = []) => file(null, [
  ...version(1), ...at("09"), "SUMMARY:Review", "DESCRIPTION:Agenda\\nDial in: 555-0100", ...people("ACCEPTED"), "CATEGORIES:blue", ...more,
  "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM",
]);

const result = (ics: string, from = `Olga <${OLGA}>`, onlyCheck = false) => {
  Object.assign(inbox, { ics, from });
  return calendarEventTakeOver({ accountId: String(account.id), blobId: mailPart(), onlyCheck }, ctx());
};
const open = async (...args: Parameters<typeof result>) => (await result(...args)).outcome;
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
    for (const own of ["TRIGGER:-PT10M", "CATEGORIES:blue"]) expect(ics).toContain(own);
    // The organizer's text, also when they took something out of it.
    expect(ics).toMatch(/DESCRIPTION:Agenda\r\n/);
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

  it("keeps what the other guests answered when the mail doesn't know, and asks them again for another time", async () => {
    const others = (partstat: string) => ["ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:ben@corp.example", `ATTENDEE;PARTSTAT=${partstat}:mailto:ben@corp.example`] as const;
    keep("m1", copy().replace(...others("DECLINED")));
    await open(file("REQUEST", [...version(2), ...at("09"), "SUMMARY:Review", ...people("NEEDS-ACTION")]));
    expect(stored("m1")).toContain("PARTSTAT=DECLINED:mailto:ben");
    await open(file("REQUEST", [...version(3), ...at("09"), "SUMMARY:Review", ...people("NEEDS-ACTION")]).replace(...others("TENTATIVE")));
    expect(stored("m1")).toContain("PARTSTAT=TENTATIVE:mailto:ben");
    await open(moved(4));
    expect(stored("m1")).toContain("PARTSTAT=NEEDS-ACTION:mailto:ben");
  });

  it("keeps the user in it when they joined and the organizer doesn't name them", async () => {
    keep("m1", copy());
    await open(moved().replace(/ATTENDEE[^\r]*anna[^\r]*\r\n/, ""));
    expect(stored("m1")).toMatch(new RegExp(`PARTSTAT=NEEDS-ACTION[^\\r]*:mailto:${ME}`));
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

describe("what the calendar holds", () => {
  const day = (d: string, hour: string, sequence = 2) => [...version(sequence), `RECURRENCE-ID:202701${d}T090000Z`, `DTSTART:202701${d}T${hour}0000Z`, `DTEND:202701${d}T${hour}3000Z`, "SUMMARY:Review", ...people("ACCEPTED")];

  it("may be single days: another day, or the series, isn't there", async () => {
    keep("m1", file(null, day("11", "09", 1)));
    expect(await open(file("REQUEST", day("18", "09")))).toBe("otherDays");
    expect(await open(moved())).toBe("otherDays");
    expect(await open(file("REQUEST", day("11", "09", 1)))).toBe("current");
    expect(puts).toHaveLength(0);
    expect(await open(file("REQUEST", day("11", "15").map((l) => l.replace("RECURRENCE-ID:20270111T090000Z", "RECURRENCE-ID;TZID=Europe/Berlin:20270111T100000"))))).toBe("updated");
    expect(stored("m1")).toContain("DTSTART:20270111T150000Z");
  });

  it("may be several copies, which all get the new version", async () => {
    keep("m1", copy().replace("SEQUENCE:1", "SEQUENCE:2"));
    keep("m1-copy", copy());
    expect(await result(moved())).toMatchObject({ outcome: "updated", ids: [idOf("m1-copy")] });
    expect(await result(moved(3))).toMatchObject({ outcome: "updated", ids: [idOf("m1"), idOf("m1-copy")] });
  });

  it("may be a copy that can't be changed, which doesn't keep the others from it", async () => {
    keep("m1", copy());
    keep("m1-copy", copy());
    Object.assign(servers, { putFails: 403, putFailsFor: "m1.ics" });
    expect(await result(moved())).toMatchObject({ outcome: "updated", ids: [idOf("m1-copy")] });
    servers.putFailsFor = null;
    await expect(result(moved(3))).rejects.toThrow("403");
  });

  it("stays comparable when a guest who was invited through a list changes it", async () => {
    keep("m1", copy().replace(`mailto:${ME}`, "mailto:team@corp.example"));
    await set({ update: { [idOf("m1")]: { alerts: null, title: "My review" } } });
    expect(stored("m1")).toMatch(/DTSTAMP:20261201T080000Z[\s\S]*SEQUENCE:1/);
    expect(await open(moved())).toBe("updated");
  });

  it("loses the days changed before when the series moves", async () => {
    keep("m1", copy(["RRULE:FREQ=WEEKLY;COUNT=4"]).replace("END:VCALENDAR", [...[["11", "15"], ["18", "09"]].flatMap(([d, hour]) => ["BEGIN:VEVENT", "UID:m1", ...day(d!, hour!, 1), "DESCRIPTION:Agenda\\nDial in: 555-0100", "END:VEVENT"]), "END:VCALENDAR"].join("\r\n")));
    expect(await open(file("REQUEST", [...version(2), ...at("10"), "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Review", ...people("NEEDS-ACTION")]))).toBe("updated");
    expect(stored("m1")!.match(/BEGIN:VEVENT/g)).toHaveLength(1);
  });
});

it("hands back what the mail says of its sender, without judging it", async () => {
  keep("m1", copy());
  inbox.more = "Received: from a by b\r\nAuthentication-Results: mx.corp.example;\r\n dmarc=fail\r\n";
  expect(await result(moved(), undefined, true)).toMatchObject({
    outcome: "newer",
    from: OLGA,
    headers: [
      { name: "received", value: "from a by b" },
      { name: "authentication-results", value: "mx.corp.example; dmarc=fail" },
      { name: "from", value: `Olga <${OLGA}>` },
    ],
  });
  inbox.more = "";
});

describe("a file that can't be compared", () => {
  it.each([
    ["has no start", moved().replace(/DTSTART.*\r\n/, "")],
    ["has a SEQUENCE no program can go past", moved(2 ** 31)],
    ["has more lines than an invitation", moved().replace("END:VEVENT", `${"COMMENT:x\r\n".repeat(20_001)}END:VEVENT`)],
    ["is larger than an invitation", moved().replace("END:VEVENT", `COMMENT:${"x".repeat(10 * 1024 * 1024)}\r\nEND:VEVENT`)],
  ])("changes nothing when it %s", async (_what, ics) => {
    keep("m1", copy());
    expect(await open(ics)).toBe("notAnUpdate");
    expect(puts).toHaveLength(0);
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

describe("an invitation added without its version", () => {
  const parse = async (ics: string) => {
    inbox.ics = ics;
    const blobId = mailPart();
    return (await calendarEventParse({ accountId: String(account.id), blobIds: [blobId] }, { account, store, pool: ctx().pool })).parsed[blobId]![0]!;
  };
  // What the webmail adds: the invitation without its SEQUENCE and time.
  const add = ({ uid, title, start, duration, timeZone, participants }: Record<string, unknown>) =>
    calendarEventSet({ accountId: String(account.id), create: { n: { uid, title, start, duration, timeZone, participants } } }, ctx());

  it("gets the organizer's", async () => {
    const invitation = await parse(moved(4, "20261205T080000Z"));
    expect(invitation).toMatchObject({ method: "request", sequence: 4, updated: "2026-12-05T08:00:00Z" });
    await add(invitation);
    expect(stored("m1")).toMatch(/DTSTAMP:20261205T080000Z[\s\S]*SEQUENCE:4/);
    expect(await open(moved(4, "20261205T080000Z"))).toBe("current");
  });

  it("gets it also when the user joins an invitation that doesn't name them", async () => {
    const invitation = await parse(moved(7).replace("SUMMARY:Review", "SUMMARY:For the list").replace(/ATTENDEE[^\r]*anna[^\r]*\r\n/, ""));
    const participants = { ...(invitation.participants as object), joined: guest(ME, { participationStatus: "accepted" }) };
    const { uid, title, start, duration, timeZone } = invitation;
    await set({ create: { n: { uid, title, start, duration, timeZone, participants } } });
    expect(stored("m1")).toContain("SEQUENCE:7");
    expect((await read(mails[0]!)).ics).toMatch(/METHOD:REPLY[\s\S]*SEQUENCE:7/);
  });

  it("isn't given one by another file with its UID", async () => {
    const invitation = await parse(moved(1));
    await parse(moved(0).replace("SUMMARY:Review", "SUMMARY:Other"));
    await parse(moved(800));
    await add(invitation);
    expect(stored("m1")).toContain("SEQUENCE:1\r\n");
  });
});
