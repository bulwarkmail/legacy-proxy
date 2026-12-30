// CalendarEvent/takeOver: an organizer's newer version of a meeting, from a
// mail, over the copy in a guest's calendar. Only the organizer of the stored
// event can change it, and what is the guest's own stays.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeOverLimits } from "../../src/caldav/takeOver.js";
import { icalToEvents } from "../../src/caldav/ical.js";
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

const result = (ics: string, from = `Olga <${OLGA}>`, onlyCheck = false, addDays?: boolean) => {
  Object.assign(inbox, { ics, from });
  return calendarEventTakeOver({ accountId: String(account.id), blobId: mailPart(), onlyCheck, addDays }, ctx());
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

  it("keeps the answer of a guest the calendar server knows as the user", async () => {
    servers.aliases = ["anna@bücher.example"];
    const alias = (text: string) => text.replace(`mailto:${ME}`, "mailto:Anna@XN--BCHER-KVA.example");
    keep("m1", alias(copy()));
    expect(await open(alias(file("REQUEST", [...version(2), ...at("09"), "SUMMARY:Review", ...people("DECLINED")])))).toBe("updated");
    expect(stored("m1")).toMatch(/PARTSTAT=ACCEPTED[^\r]*:mailto:Anna/);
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

describe("a series, where the calendar holds days of it", () => {
  const day = (d: string, hour: string, ...more: string[]) => [...version(3), `DTSTART:202701${d}T${hour}0000Z`, `DTEND:202701${d}T${hour}3000Z`, "SUMMARY:Review", ...more];
  const id = (d: string) => `RECURRENCE-ID:202701${d}T090000Z`;
  const alarm = ["BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM"];
  /** Mondays from 4 January on, in four weeks. */
  const series = (more: string[] = [], ...days: string[][]) =>
    file("REQUEST", [...version(1, "20261202T080000Z"), "DTSTART;TZID=Europe/Berlin:20270104T100000", "DURATION:PT30M", "RRULE:FREQ=WEEKLY;COUNT=4", ...more, "SUMMARY:Series", ...people("NEEDS-ACTION")], ...days);
  const add = (ics: string, onlyCheck = false) => result(ics, undefined, onlyCheck, true).then((r) => r.outcome);
  /** The stored event as clients get it. */
  const event = () => icalToEvents(stored("m1")!)[0]! as Record<string, unknown> & { title: string; recurrenceRule: object | null; participants: Record<string, { email: string; participationStatus: string }>; recurrenceOverrides: Record<string, Record<string, unknown>> | null };
  const answer = (e: Record<string, unknown>) => Object.values((e.participants ?? {}) as Record<string, { email: string; participationStatus: string }>).find((p) => p.email === ME)?.participationStatus;

  it("goes in when asked, and the days stay with the answers to them", async () => {
    keep("m1", file(null, [id("11"), ...day("11", "15", ...people("ACCEPTED"), ...alarm)], [id("18"), ...day("18", "09", ...people("DECLINED"))]));
    expect(await open(series())).toBe("otherDays");
    expect(await add(series(), true)).toBe("newer");
    expect(puts).toHaveLength(0);
    expect(await add(series())).toBe("updated");
    const e = event();
    expect(e).toMatchObject({ title: "Series", recurrenceRule: { count: 4 } });
    expect(answer(e)).toBe("needs-action");
    expect(Object.keys(e.recurrenceOverrides!).sort()).toEqual(["2027-01-11T10:00:00", "2027-01-18T10:00:00"]);
    expect(e.recurrenceOverrides!["2027-01-11T10:00:00"]).toMatchObject({ start: "2027-01-11T15:00:00", title: "Review", alerts: expect.any(Object) });
    expect(Object.values(e.recurrenceOverrides!).map(answer)).toEqual(["accepted", "declined"]);
    expect(await add(series())).toBe("current");
  });

  it("gets the days the mail changes too in their newer version", async () => {
    keep("m1", file(null, [id("11"), ...day("11", "09", ...people("ACCEPTED"))], [id("18"), ...day("18", "09", ...people("ACCEPTED"))]));
    const changed = (d: string, sequence: number) => [...version(sequence, "20261203T080000Z"), id(d), `DTSTART:202701${d}T090000Z`, `DTEND:202701${d}T093000Z`, "SUMMARY:With slides", ...people("NEEDS-ACTION")];
    await add(series([], changed("11", 4), changed("18", 2), changed("25", 1)));
    expect(event().recurrenceOverrides).toMatchObject({ "2027-01-11T10:00:00": { title: "With slides" }, "2027-01-18T10:00:00": { title: "Review" }, "2027-01-25T10:00:00": { title: "With slides" } });
    expect(answer(event().recurrenceOverrides!["2027-01-11T10:00:00"]!)).toBe("accepted");
  });

  it("keeps a day the series doesn't have, or has no more, as a date of its own", async () => {
    keep("m1", file(null, [id("12"), ...day("12", "09", ...people("ACCEPTED"))], [id("18"), ...day("18", "09", ...people("ACCEPTED"))]));
    await add(series(["EXDATE;TZID=Europe/Berlin:20270118T100000,20270125T100000"]));
    expect(stored("m1")).toContain("EXDATE;TZID=Europe/Berlin:20270125T100000\r\n");
    expect(stored("m1")!.match(/RDATE;TZID=Europe\/Berlin:\S+/g)).toEqual(["RDATE;TZID=Europe/Berlin:20270112T100000", "RDATE;TZID=Europe/Berlin:20270118T100000"]);
    expect(event().recurrenceOverrides).toMatchObject({ "2027-01-12T10:00:00": { title: "Review" }, "2027-01-18T10:00:00": { title: "Review" }, "2027-01-25T10:00:00": { excluded: true } });
  });

  it("asks for an answer to a day only the mail changes, whatever the mail says", async () => {
    keep("m1", file(null, [id("11"), ...day("11", "09", ...people("ACCEPTED"))]));
    await add(series([], [id("25"), ...day("25", "15", ...people("ACCEPTED"))]));
    expect(answer(event().recurrenceOverrides!["2027-01-25T10:00:00"]!)).toBeUndefined();
    expect(answer(event())).toBe("needs-action");
  });

  it("names its days as the series does: in its zone, in UTC, or as whole days", async () => {
    const days = () => stored("m1")!.match(/^(RECURRENCE-ID|RDATE).*/gm);
    const both = file(null, [id("11"), ...day("11", "09", ...people("ACCEPTED"))], [id("13"), ...day("13", "09", ...people("ACCEPTED"))]);
    keep("m1", both);
    await add(series());
    expect(days()).toEqual(["RDATE;TZID=Europe/Berlin:20270113T100000", "RECURRENCE-ID;TZID=Europe/Berlin:20270111T100000", "RECURRENCE-ID;TZID=Europe/Berlin:20270113T100000"]);
    keep("m1", both);
    await add(series().replace("DTSTART;TZID=Europe/Berlin:20270104T100000", "DTSTART:20270104T090000Z"));
    expect(days()).toEqual(["RDATE:20270113T090000Z", "RECURRENCE-ID:20270111T090000Z", "RECURRENCE-ID:20270113T090000Z"]);
    const whole = (d: string) => [...version(1), `RECURRENCE-ID;VALUE=DATE:202701${d}`, `DTSTART;VALUE=DATE:202701${d}`, "SUMMARY:Fair", ...people("ACCEPTED")];
    keep("m1", file(null, whole("11"), whole("13")));
    await add(series().replace("DTSTART;TZID=Europe/Berlin:20270104T100000", "DTSTART;VALUE=DATE:20270104").replace("DURATION:PT30M", "DURATION:P1D"));
    expect(days()).toEqual(["RDATE;VALUE=DATE:20270113", "RECURRENCE-ID;VALUE=DATE:20270111", "RECURRENCE-ID;VALUE=DATE:20270113"]);
    expect(event()).toMatchObject({ showWithoutTime: true, recurrenceOverrides: { "2027-01-13T00:00:00": { title: "Fair" } } });
  });

  describe("and what comes from the organizer after it", () => {
    const MON = "2027-01-11T10:00:00", WED = "2027-01-13T10:00:00", EXCLUDED = "2027-01-18T10:00:00";
    const next = (sequence: number, more: string[] = [], ...days: string[][]) =>
      series([...more, `LOCATION:Room ${sequence}`], ...days).replace("SEQUENCE:1", `SEQUENCE:${sequence}`).replace("20261202", `202612${10 + sequence}`);
    const exdate = "EXDATE;TZID=Europe/Berlin:20270118T100000";
    const days = () => event().recurrenceOverrides ?? {};
    beforeEach(async () => {
      // A day of the series, one beside it with the texts of the series, and one the series has excluded.
      const like = (d: string) => [id(d), ...day(d, "09", ...people("ACCEPTED"), ...alarm)].map((l) => l.replace("SUMMARY:Review", "SUMMARY:Series").replace("SEQUENCE:3", "SEQUENCE:1"));
      keep("m1", file(null, like("11"), like("13"), like("18")));
      expect(await add(series([exdate]))).toBe("updated");
    });
    const kept = () => Object.entries(days()).filter(([, o]) => answer(o) === "accepted" && o.alerts).map(([k]) => k).sort();

    it("they stay with another room, twice, and take the new texts", async () => {
      for (const n of [2, 3]) {
        expect(await open(next(n, [exdate]))).toBe("updated");
        expect(kept()).toEqual([MON, WED, EXCLUDED]);
        expect(stored("m1")!.match(/^LOCATION.*/gm)).toEqual(Array(4).fill(`LOCATION:Room ${n}`));
        expect(stored("m1")!.match(/^RDATE/gm)).toHaveLength(2);
      }
    });

    describe("a day with something of its own", () => {
      const TUE = "2027-01-19T10:00:00";
      const link = (n: number) => `CONFERENCE;VALUE=URI:https://meet.example/${n}`;
      const texts = (n: number) => [`LOCATION:Room ${n}`, `DESCRIPTION:Agenda ${n}\\, all`, link(n), `URL:https://docs.example/${n}`];
      const version = (n: number, more: string[] = []) => next(n, [...texts(n), ...more]).replace(`LOCATION:Room ${n}\r\nSUMMARY`, "SUMMARY");
      /** The Monday at 15:00, and a day beside the series with a title, a room and a length of its own. */
      const start = async (own: string[]) => {
        const at15 = [id("11"), ...day("11", "15", ...people("ACCEPTED"), ...texts(1), ...alarm)].map((l) => l.replace("SUMMARY:Review", "SUMMARY:Series").replace("SEQUENCE:3", "SEQUENCE:1"));
        const other = [id("19"), ...day("19", "09", ...people("ACCEPTED"), ...own, ...alarm)].map((l) => l.replace("20270119T093000Z", "20270119T100000Z"));
        keep("m1", file(null, at15, other));
        expect(await add(version(1))).toBe("updated");
      };
      const [oneOff, twoOff] = [["LOCATION:Cafe", "DESCRIPTION:Agenda 1, all", link(1), "URL:https://docs.example/1"], ["LOCATION:Room 1", "DESCRIPTION:Bring cake", link(7), "URL:https://docs.example/7"]];
      const linkOf = (o: Record<string, unknown>) => Object.values((o.virtualLocations ?? event().virtualLocations) as Record<string, { uri: string }>)[0]!.uri.at(-1);
      const roomOf = (o: Record<string, unknown>) => Object.values((o.locations ?? event().locations) as Record<string, { name: string }>)[0]!.name;

      it("at another time takes what it has in common with the series, and keeps its time and its answer", async () => {
        await start(oneOff);
        for (const n of [2, 3]) {
          expect(await open(version(n))).toBe("updated");
          const mon = days()[MON]!;
          expect(mon).toMatchObject({ start: "2027-01-11T15:00:00", alerts: expect.any(Object) });
          expect([roomOf(mon), mon.description ?? event().description, linkOf(mon), answer(mon)]).toEqual([`Room ${n}`, `Agenda ${n}, all`, String(n), "accepted"]);
        }
        expect(stored("m1")!.match(/^URL.*3$/gm)).toHaveLength(3);
      });

      it("keeps that and takes the rest", async () => {
        await start(oneOff);
        await open(version(2));
        const first = days()[TUE]!;
        expect([first.title, roomOf(first), first.description ?? event().description, linkOf(first), answer(first)]).toEqual(["Review", "Cafe", "Agenda 2, all", "2", "accepted"]);
        await start(twoOff);
        await open(version(2));
        const second = days()[TUE]!;
        expect([second.title, roomOf(second), second.description, linkOf(second), answer(second)]).toEqual(["Review", "Room 2", "Bring cake", "7", "accepted"]);
        expect(stored("m1")!.match(/^URL.*/gm)).toContain("URL:https://docs.example/7");
        // The higher version of the day stays its version, or an older mail about it would count as newer.
        expect(stored("m1")!.split("RECURRENCE-ID").at(-1)).toContain("SEQUENCE:3");
      });

      it("counts neither what the calendar left out nor how it writes things as its own, but guests it does", async () => {
        const guests = (...names: string[]) => (l: string) => l.replace("ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:ben@corp.example", names.map((n) => `ATTENDEE:mailto:${n}@corp.example`).join("\r\n"));
        const stripped = [id("11"), ...day("11", "15", `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`, "ATTENDEE:mailto:ben@corp.example", `ORGANIZER:mailto:${OLGA}`), "STATUS:CONFIRMED"];
        const withDora = [id("19"), ...day("19", "09", ...people("ACCEPTED"))].map(guests("ben", "dora"));
        keep("m1", file(null, stripped, withDora));
        await add(version(1).replace(new RegExp(`ATTENDEE\\S*${ME}\r\n`), ""));
        await open(guests("ben", "carl")(version(2, ["STATUS:TENTATIVE"])));
        const [, , mon, tue] = stored("m1")!.split("BEGIN:VEVENT");
        const names = (v: string) => [...v.replace(/\r\n /g, "").matchAll(/ATTENDEE\S*mailto:(\w+)@corp/g)].map((m) => m[1]).filter((n) => !ME.startsWith(n!)).sort();
        expect([names(mon!), names(tue!)]).toEqual([["ben", "carl"], ["ben", "dora"]]);
        expect(mon).toContain("STATUS:TENTATIVE");
        expect(mon).toContain("URL:https://docs.example/2");
      });

      it("follows a new length unless it has one of its own, and is asked again then", async () => {
        await start(oneOff);
        await open(version(2).replace("PT30M", "PT45M"));
        expect([event().duration, days()[MON]!.duration ?? event().duration, days()[TUE]!.duration]).toEqual(["PT45M", "PT45M", "PT1H"]);
        expect(days()[MON]!.start).toBe("2027-01-11T15:00:00");
        expect([answer(days()[MON]!) ?? "needs-action", answer(days()[TUE]!)]).toEqual(["needs-action", "accepted"]);
      });

      it("that the user took out stays out also with a new length", async () => {
        await start(oneOff);
        await set({ update: { [idOf("m1")]: { [`recurrenceOverrides/${TUE}`]: { excluded: true } } } });
        await open(version(2).replace("PT30M", "PT45M"));
        expect(Object.keys(days())).toEqual([MON]);
      });
    });

    it("they stay after the user changed the event in the webmail", async () => {
      await set({ update: { [idOf("m1")]: { alerts: { a: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT5M" } } } } } });
      await open(next(2, [exdate]));
      expect(kept()).toEqual([MON, WED, EXCLUDED]);
      // One the user takes out stays out.
      await set({ update: { [idOf("m1")]: { [`recurrenceOverrides/${WED}`]: { excluded: true } } } });
      await open(next(3, [exdate]));
      expect(kept()).toEqual([MON, EXCLUDED]);
      expect(days()[WED]).toEqual({ excluded: true });
    });

    it("one goes when the organizer excludes or cancels it", async () => {
      expect(await open(next(2, [exdate, "EXDATE;TZID=Europe/Berlin:20270111T100000"]))).toBe("updated");
      expect(kept()).toEqual([WED, EXCLUDED]);
      const cancelled = [id("13"), ...day("13", "09", ...people("NEEDS-ACTION"), "STATUS:CANCELLED")];
      expect(await open(next(4, [exdate], cancelled))).toBe("updated");
      expect(kept()).toEqual([EXCLUDED]);
      expect(days()).not.toHaveProperty([WED]);
    });

    it("one the organizer cancelled before doesn't come back with the next version", async () => {
      const cancelled = [id("13"), ...day("13", "09", ...people("NEEDS-ACTION"), "STATUS:CANCELLED")];
      expect(await open(file("REQUEST", cancelled))).toBe("updated");
      expect(await open(next(4, [exdate]))).toBe("updated");
      expect(kept()).toEqual([MON, EXCLUDED]);
      expect(days()).not.toHaveProperty([WED]);
      expect(stored("m1")!.match(/^RDATE.*/gm)).toHaveLength(1);
    });

    it("they go when the series moves", async () => {
      expect(await open(next(2).replace("20270104T100000", "20270104T110000"))).toBe("updated");
      expect(days()).toEqual({});
      expect(stored("m1")).not.toMatch(/^(RDATE|X-BULWARK)/m);
    });
  });

  it("takes none of the proxy's own lines from a mail", async () => {
    keep("m1", file(null, day("11", "09", ...people("ACCEPTED"))));
    const single = file("REQUEST", [...version(4), id("11"), ...day("11", "15", ...people("NEEDS-ACTION")).slice(2), "X-BULWARK-RECURRENCE-ID:20300101T090000Z"]);
    expect(await open(single)).toBe("updated");
    expect(stored("m1")!.match(/X-BULWARK.*/g)).toEqual(["X-BULWARK-RECURRENCE-ID:20270111T090000Z"]);
    // Nor is it in what the webmail gets of the mail, to store it itself.
    const [parsed] = Object.values((await calendarEventParse({ accountId: String(account.id), blobIds: [mailPart()] }, { account, store, pool: ctx().pool })).parsed)[0]!;
    expect(JSON.stringify(parsed)).not.toContain("20300101");
    keep("m1", copy());
    await open(series(["X-BULWARK-KEPT:20270113T100000"]).replace("SEQUENCE:1", "SEQUENCE:2"));
    expect(stored("m1")).toContain("SUMMARY:Series");
    expect(stored("m1")).not.toContain("20270113T100000");
  });

  // Webmails up to 1.26.1 stored a day without its RECURRENCE-ID.
  describe("stored as an event of its own", () => {
    it("goes in, with the user's answer to that day and the mail's details", async () => {
      keep("m1", file(null, day("11", "09", ...people("ACCEPTED"), ...alarm)));
      expect(await open(series(), undefined, true)).toBe("newer");
      expect(await open(series())).toBe("updated");
      const { recurrenceOverrides: days, ...e } = event();
      expect(answer(e)).toBe("needs-action");
      expect(stored("m1")!.match(/SUMMARY:.*/g)).toEqual(["SUMMARY:Series", "SUMMARY:Series"]);
      expect(Object.keys(days!)).toEqual(["2027-01-11T10:00:00"]);
      expect(answer(days!["2027-01-11T10:00:00"]!)).toBe("accepted");
      expect(days!["2027-01-11T10:00:00"]).toHaveProperty("alerts");
    });

    it("keeps the answer to that day also without a reminder, and has no day of its own when nothing in it is the user's", async () => {
      keep("m1", file(null, day("11", "09", ...people("DECLINED"))));
      await open(series());
      expect(answer(event().recurrenceOverrides!["2027-01-11T10:00:00"]!)).toBe("declined");
      keep("m1", file(null, day("11", "09", ...people("NEEDS-ACTION"), "TRANSP:OPAQUE", "CLASS:PUBLIC")));
      expect(await open(series())).toBe("updated");
      expect(event().recurrenceOverrides).toBeNull();
      // A category or a reminder is the user's.
      for (const own of [["CATEGORIES:blue"], alarm]) {
        keep("m1", file(null, day("11", "09", ...people("NEEDS-ACTION"), ...own)));
        await open(series());
        expect(stored("m1")!.split("RECURRENCE-ID")[1]).toContain(own.at(0) === "CATEGORIES:blue" ? "CATEGORIES:blue" : "TRIGGER:-PT10M");
      }
    });

    it("is a day of the series also as one of its extra dates", async () => {
      keep("m1", file(null, day("13", "09", ...people("ACCEPTED"))));
      expect(await open(series(["RDATE;TZID=Europe/Berlin:20270113T100000"]))).toBe("updated");
      expect(answer(event().recurrenceOverrides!["2027-01-13T10:00:00"]!)).toBe("accepted");
    });

    it("is known by the time the mail moved the day to", async () => {
      keep("m1", file(null, day("13", "15", ...people("ACCEPTED"))));
      expect(await open(series([], [id("11"), ...day("13", "15", ...people("NEEDS-ACTION"))]))).toBe("updated");
      expect(event().recurrenceOverrides).toMatchObject({ "2027-01-11T10:00:00": { start: "2027-01-13T15:00:00" } });
      expect(answer(event().recurrenceOverrides!["2027-01-11T10:00:00"]!)).toBe("accepted");
    });

    it("stays beside the series when it isn't one of its days, if asked", async () => {
      keep("m1", file(null, day("13", "09", ...people("ACCEPTED"))));
      expect(await open(series())).toBe("otherDays");
      expect(await add(series())).toBe("updated");
      expect(event().recurrenceOverrides).toMatchObject({ "2027-01-13T10:00:00": { title: "Review" } });
    });

    it("isn't made a series again by an old mail", async () => {
      keep("m1", file(null, day("04", "09", ...people("ACCEPTED")).map((l) => l.replace("20261201", "20261205"))));
      expect(await open(series())).toBe("current");
    });

    it("gets the newer version of that day, and no other day", async () => {
      const single = (d: string, hour: string) => file("REQUEST", [id(d), ...day(d, hour, ...people("NEEDS-ACTION"))].map((l) => l.replace("SEQUENCE:3", "SEQUENCE:4")));
      keep("m1", file(null, day("11", "09", ...people("ACCEPTED"))));
      expect(await open(single("18", "09"))).toBe("otherDays");
      expect(await open(single("11", "09").replace("SEQUENCE:4", "SEQUENCE:3"))).toBe("current");
      expect(await add(single("18", "09"))).toBe("otherDays");
      expect(await open(single("11", "15"))).toBe("updated");
      expect(stored("m1")!.match(/BEGIN:VEVENT/g)).toHaveLength(1);
      // Not as a day without its series, which Radicale doesn't store.
      expect(stored("m1")).toContain("DTSTART:20270111T150000Z");
      expect(stored("m1")).not.toMatch(/^RECURRENCE-ID/m);
      // Moved once more, it is still known, and so it is when the series comes.
      expect(await open(single("11", "16").replace("SEQUENCE:4", "SEQUENCE:5"))).toBe("updated");
      expect(await open(single("18", "16").replace("SEQUENCE:4", "SEQUENCE:6"))).toBe("otherDays");
      const before = stored("m1")!;
      expect(await open(series())).toBe("updated");
      expect(event().recurrenceOverrides).toMatchObject({ "2027-01-11T10:00:00": { start: "2027-01-11T16:00:00", title: "Review" } });
      keep("m1", before);
      expect(await open(series([], [id("11"), ...day("11", "17", ...people("NEEDS-ACTION")).map((l) => l.replace("SEQUENCE:3", "SEQUENCE:6"))]))).toBe("updated");
      expect(event().recurrenceOverrides).toMatchObject({ "2027-01-11T10:00:00": { start: "2027-01-11T17:00:00" } });
      expect(stored("m1")).not.toContain("X-BULWARK-RECURRENCE-ID");
    });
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

describe("a copy that is too much to work out", () => {
  const limits = { ...takeOverLimits };
  afterEach(() => void Object.assign(takeOverLimits, limits));
  const weekly = "RRULE:FREQ=WEEKLY;COUNT=400";
  const next = (sequence = 2) => moved(sequence).replace("20270104T140000Z", "20270104T090000Z").replace("20270104T143000Z", "20270104T093000Z").replace("SUMMARY", `${weekly}\r\nSUMMARY`);
  const mondays = (n: number) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2027, 0, 11 + 7 * i, 9)).toISOString().replace(/[-:]|\.000/g, ""));
  /** With an answer of its own on that many days. */
  const answered = (n: number) => copy([weekly]).replace("END:VCALENDAR", [
    ...mondays(n).flatMap((d) => ["BEGIN:VEVENT", "UID:m1", ...version(1), `RECURRENCE-ID:${d}`, `DTSTART:${d}`, "DURATION:PT30M", "SUMMARY:Review", "DESCRIPTION:Agenda\\nDial in: 555-0100", ...people("DECLINED"), "END:VEVENT"]), "END:VCALENDAR"].join("\r\n"));

  it.each<[string, () => void, string, string]>([
    ["has too many days and people", () => (takeOverLimits.maxLines = 60), answered(20), "too many days and people"],
    ["takes too long", () => (takeOverLimits.maxMs = 30), copy([weekly, `EXDATE;TZID=America/New_York:${mondays(6000).map((d) => d.slice(0, 15)).join()}`]), "too many days and rules"],
  ])("stays as it was when it %s, and the others get the new version", async (_what, lower, large, why) => {
    keep("m1", large);
    lower();
    const before = stored("m1");
    for (const onlyCheck of [true, false]) await expect(result(next(), undefined, onlyCheck)).rejects.toMatchObject({ type: "serverFail", message: expect.stringContaining(why) });
    keep("m1-copy", copy([weekly]));
    expect(await result(next(), undefined, true)).toMatchObject({ outcome: "newer", ids: [idOf("m1-copy")] });
    expect(puts).toHaveLength(0);
    expect(await result(next())).toMatchObject({ outcome: "updated", ids: [idOf("m1-copy")] });
    expect(stored("m1")).toBe(before);
    expect(stored("m1-copy")).toContain("SEQUENCE:2");
    Object.assign(takeOverLimits, limits);
    expect(await open(next())).toBe("updated");
  }, 20_000);

  it("stays as it was when the mail itself is what makes it too large", async () => {
    keep("m1", copy([weekly]));
    takeOverLimits.maxLines = 10;
    const before = stored("m1");
    await expect(result(next())).rejects.toMatchObject({ type: "serverFail" });
    expect(stored("m1")).toBe(before);
  });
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

it.each([true, false])("keeps a newer day when an older series update includes it: %s", async (included) => {
  const weekly = (seq: number) => [...version(seq), ...at("09"), "RRULE:FREQ=WEEKLY;COUNT=4", ...people("ACCEPTED")];
  const day = (seq: number, hour: string) => [...version(seq), "RECURRENCE-ID:20270111T090000Z",
    "DTSTART:20270111T" + hour + "0000Z", "DTEND:20270111T" + hour + "3000Z", ...people("ACCEPTED")];
  keep("m1", file(null, weekly(1)));
  expect(await open(file("REQUEST", day(3, "15")))).toBe("updated");
  expect(await open(file("REQUEST", weekly(2), ...(included ? [day(2, "12")] : [])))).toBe("updated");
  expect(stored("m1")).toContain("SEQUENCE:2");
  expect(stored("m1")).toContain("DTSTART:20270111T150000Z");
});

it("applies a series update's same-sequence day when the stored day is not newer", async () => {
  const weekly = (seq: number, title: string) => [...version(seq), `SUMMARY:${title}`, ...at("09"), "RRULE:FREQ=WEEKLY;COUNT=4", ...people("ACCEPTED")];
  const day = (seq: number, title: string) => [...version(seq), `SUMMARY:${title}`, "RECURRENCE-ID:20270111T090000Z",
    "DTSTART:20270111T120000Z", "DTEND:20270111T123000Z", ...people("ACCEPTED")];
  keep("m1", file(null, weekly(1, "Old"), day(1, "Old day")));
  expect(await open(file("REQUEST", weekly(2, "New"), day(1, "New day")))).toBe("updated");
  expect(stored("m1")).toContain("SUMMARY:New day");
});
