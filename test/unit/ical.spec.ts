import { describe, expect, it, vi } from "vitest";
import { parseVCards } from "../../src/carddav/vcard.js";
import { eventToIcal, icalToEvent, icalToEvents, localToUtc, utcToLocal } from "../../src/caldav/ical.js";

const series = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Berlin",
  "END:VTIMEZONE",
  "BEGIN:VEVENT",
  "UID:abc-123",
  "DTSTAMP:20261001T080000Z",
  "DTSTART;TZID=Europe/Berlin:20261005T100000",
  "DTEND;TZID=Europe/Berlin:20261005T113000",
  "SUMMARY:Team\\, weekly",
  "LOCATION:Raum 1",
  "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO;UNTIL=20261130T090000Z",
  "EXDATE:20261012T080000Z",
  "ORGANIZER;CN=Jane Doe:mailto:user@example.org",
  "ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.org",
  "BEGIN:VALARM",
  "ACTION:DISPLAY",
  "TRIGGER:-PT15M",
  "END:VALARM",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:abc-123",
  "RECURRENCE-ID;TZID=Europe/Berlin:20261019T100000",
  "DTSTART;TZID=Europe/Berlin:20261019T140000",
  "DTEND;TZID=Europe/Berlin:20261019T153000",
  "SUMMARY:Team\\, weekly",
  "LOCATION:Raum 1",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

describe("icalToEvent", () => {
  it("maps a recurring zoned event with exclusions, overrides and alerts", () => {
    const ev = icalToEvent(series, "e1", "c1")!;
    expect(ev).toMatchObject({
      id: "e1",
      "@type": "Event",
      uid: "abc-123",
      calendarIds: { c1: true },
      title: "Team, weekly",
      start: "2026-10-05T10:00:00",
      timeZone: "Europe/Berlin",
      duration: "PT1H30M",
      showWithoutTime: false,
      utcStart: "2026-10-05T08:00:00Z",
      utcEnd: "2026-10-05T09:30:00Z",
      locations: { "1": { name: "Raum 1" } },
      recurrenceRule: {
        frequency: "weekly",
        interval: 1,
        byDay: [{ day: "mo" }],
        until: "2026-11-30T10:00:00",
      },
      recurrenceOverrides: {
        "2026-10-12T10:00:00": { excluded: true },
        "2026-10-19T10:00:00": { start: "2026-10-19T14:00:00", utcStart: "2026-10-19T12:00:00Z", utcEnd: "2026-10-19T13:30:00Z" },
      },
      alerts: { a1: { trigger: { "@type": "OffsetTrigger", offset: "-PT15M", relativeTo: "start" } } },
    });
    const parts = Object.values(ev.participants as Record<string, { email: string; roles: object }>);
    expect(parts.map((p) => p.email)).toEqual(["user@example.org", "bob@example.org"]);
    // Override only carries what changed, plus its own UTC times once it moved.
    // It has no ATTENDEE and no VALARM of its own, so it has neither.
    expect((ev.recurrenceOverrides as Record<string, object>)["2026-10-19T10:00:00"]).toEqual({
      start: "2026-10-19T14:00:00", participants: null, alerts: null,
      utcStart: "2026-10-19T12:00:00Z", utcEnd: "2026-10-19T13:30:00Z",
    });
  });

  it("maps an all-day event and skips VTODO-only resources", () => {
    const allDay = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:x\nDTSTART;VALUE=DATE:20261224\nDTEND;VALUE=DATE:20261227\nSUMMARY:Xmas\nEND:VEVENT\nEND:VCALENDAR";
    expect(icalToEvent(allDay, "e", "c")).toMatchObject({
      start: "2026-12-24T00:00:00",
      showWithoutTime: true,
      timeZone: null,
      duration: "P3D",
    });
    expect(icalToEvent("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:t\nEND:VTODO\nEND:VCALENDAR", "t", "c")).toBeNull();
  });

  it("resolves Outlook's Windows zone names and keeps the zone when writing back", () => {
    const outlook = [
      "BEGIN:VCALENDAR", "METHOD:REQUEST", "BEGIN:VTIMEZONE", "TZID:W. Europe Standard Time", "END:VTIMEZONE",
      "BEGIN:VEVENT", "UID:o", "DTSTART;TZID=W. Europe Standard Time:20261030T110000",
      "DTEND;TZID=W. Europe Standard Time:20261030T120000", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    const ev = icalToEvent(outlook, "e", "c")!;
    expect(ev).toMatchObject({ start: "2026-10-30T11:00:00", timeZone: "Europe/Berlin", utcStart: "2026-10-30T10:00:00Z", duration: "PT1H" });
    expect(eventToIcal(ev, outlook)).toMatch(/^DTSTART;TZID=Europe\/Berlin:20261030T110000\r?$/m);
  });

  it("reads a TZID with a vendor prefix as its IANA zone and keeps it when writing back", () => {
    const tb = [
      "BEGIN:VCALENDAR", "BEGIN:VTIMEZONE", "TZID:/mozilla.org/20050126_1/Europe/Berlin", "END:VTIMEZONE",
      "BEGIN:VEVENT", "UID:t", "DTSTART;TZID=/mozilla.org/20050126_1/Europe/Berlin:20261030T110000",
      "DTEND;TZID=/mozilla.org/20050126_1/Europe/Berlin:20261030T120000", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    const ev = icalToEvent(tb, "e", "c")!;
    expect(ev).toMatchObject({ start: "2026-10-30T11:00:00", timeZone: "Europe/Berlin", utcStart: "2026-10-30T10:00:00Z" });
    const out = eventToIcal(ev, tb);
    expect(out).toMatch(/^DTSTART;TZID=Europe\/Berlin:20261030T110000\r?$/m);
    expect(out).toMatch(/^TZID:Europe\/Berlin\r?$/m);
    expect(icalToEvent("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nDTSTART;TZID=/vendor/Nowhere/Atlantis:20261030T110000\r\nEND:VEVENT\r\nEND:VCALENDAR", "e", "c")!.timeZone).toBeNull();
  });

  it("reads an event with an early or impossible date", () => {
    const event = (...lines: string[]) => icalToEvent(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:d", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n"), "e", "c");
    const start = "DTSTART:20261028T110000Z";
    expect(event(start, "CREATED:00001231T000000Z")).toMatchObject({ created: null, utcStart: "2026-10-28T11:00:00Z" });
    expect(event(start, "CREATED:00010101T000000Z")).toMatchObject({ created: "0001-01-01T00:00:00Z" });
    expect(event(start, "LAST-MODIFIED:20261301T000000Z")).toMatchObject({ updated: null });
    expect(event("DTSTART:20261301T110000Z")).toMatchObject({ start: null, utcStart: null });
    expect(event(start, "RECURRENCE-ID:20261301T110000Z")).toMatchObject({ uid: "d", recurrenceId: null, start: "2026-10-28T11:00:00" });
  });

  it("leaves floating time without a UTC instant", () => {
    const floating = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:f\nDTSTART:20261028T110000\nDTEND:20261028T120000\nEND:VEVENT\nEND:VCALENDAR";
    expect(icalToEvent(floating, "e", "c")).toMatchObject({
      start: "2026-10-28T11:00:00",
      timeZone: null,
      duration: "PT1H",
      utcStart: null,
      utcEnd: null,
    });
  });
});

describe("icalToEvents", () => {
  it("returns one event per UID, keeping a series and its overrides together", () => {
    const other = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:xyz\r\nDTSTART;VALUE=DATE:20261224\r\nSUMMARY:Heiligabend\r\nEND:VEVENT\r\nEND:VCALENDAR";
    const evs = icalToEvents(`${series}\r\n${other}`);
    expect(evs.map((e) => e.uid)).toEqual(["abc-123", "xyz"]);
    expect(evs[0]).toMatchObject({ id: null, calendarIds: null, title: "Team, weekly" });
    expect(Object.keys(evs[0]!.recurrenceOverrides as object)).toHaveLength(2);
    expect(evs[1]).toMatchObject({ title: "Heiligabend", showWithoutTime: true });
  });

  it("returns nothing for a file without events", () => {
    expect(icalToEvents("BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:t\r\nEND:VTODO\r\nEND:VCALENDAR")).toEqual([]);
    expect(icalToEvents("not a calendar")).toEqual([]);
  });
});

describe("time zone helpers", () => {
  it("round-trips across a DST switch", () => {
    // 2026-10-25 03:00 CEST -> 02:00 CET in Europe/Berlin.
    const t = localToUtc("2026-10-25T12:00:00", "Europe/Berlin");
    expect(new Date(t).toISOString()).toBe("2026-10-25T11:00:00.000Z");
    expect(utcToLocal(Date.parse("2026-07-01T08:00:00Z"), "Europe/Berlin")).toBe("2026-07-01T10:00:00");
  });

  it("reads the first and the last year a date can have", () => {
    for (const tz of ["Etc/UTC", "Europe/Berlin", "America/New_York", "Asia/Tokyo"]) {
      for (const local of ["0001-01-01T00:00:00", "0800-01-01T00:00:00", "9999-12-31T23:59:59"]) {
        expect(utcToLocal(localToUtc(local, tz), tz), tz).toBe(local);
      }
    }
  });
});

describe("eventToIcal", () => {
  it("round-trips an event and keeps what it doesn't model", () => {
    const withExtras = series.replace("SUMMARY:Team\\, weekly\r\n", "SUMMARY:Team\\, weekly\r\nX-OX-REMINDER:keep;me\r\n");
    const ev = icalToEvent(withExtras, "e1", "c1")!;
    const out = eventToIcal(ev, withExtras);
    expect(out).toContain("X-OX-REMINDER:keep;me");
    expect(out.match(/BEGIN:VTIMEZONE/g)).toHaveLength(1);
    const again = icalToEvent(out, "e1", "c1")!;
    for (const k of ["title", "start", "timeZone", "duration", "recurrenceRule", "recurrenceOverrides", "locations", "alerts"]) {
      expect(again[k], k).toEqual(ev[k]);
    }
  });

  it("keeps a meeting link and keywords through a create and an edit", () => {
    const created = eventToIcal({
      "@type": "Event", uid: "m1", title: "Sync", start: "2026-10-07T10:00:00", timeZone: "Europe/Berlin", duration: "PT30M",
      virtualLocations: { vl1: { "@type": "VirtualLocation", name: null, description: null, uri: "https://meet.example/abc", features: null } },
      keywords: { "bulwark-out-of-office": true },
    });
    expect(created).toMatch(/^CONFERENCE;VALUE=URI:https:\/\/meet\.example\/abc$/m);
    const ev = icalToEvent(created, "e", "c")!;
    expect(ev.virtualLocations).toEqual({ v1: { "@type": "VirtualLocation", name: null, uri: "https://meet.example/abc", features: null } });
    expect(ev.keywords).toEqual({ "bulwark-out-of-office": true });
    // An edit of something else writes both back once.
    const edited = eventToIcal({ ...ev, title: "Sync 2" }, created);
    expect(edited.match(/^CONFERENCE/gm)).toHaveLength(1);
    expect(edited.match(/^CATEGORIES/gm)).toHaveLength(1);
    expect(icalToEvent(edited, "e", "c")).toMatchObject({ virtualLocations: ev.virtualLocations, keywords: ev.keywords });
  });

  it("reads CONFERENCE labels and features and every CATEGORIES line", () => {
    const ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:c1\r\nDTSTART:20261007T120000Z\r\n" +
      "CONFERENCE;VALUE=URI;FEATURE=PHONE,MODERATOR;LABEL=\"Dial-in, moderator\":tel:+49-30-123\r\n" +
      "CATEGORIES:Work,Kunde\\, A\r\nCATEGORIES:Travel\r\nEND:VEVENT\r\nEND:VCALENDAR";
    const ev = icalToEvent(ics, "e", "c")!;
    expect(ev.virtualLocations).toEqual({ v1: { "@type": "VirtualLocation", name: "Dial-in, moderator", uri: "tel:+49-30-123", features: { phone: true, moderator: true } } });
    expect(ev.keywords).toEqual({ Work: true, "Kunde, A": true, Travel: true });
    const out = eventToIcal(ev, ics);
    expect(out.replace(/\r\n[ \t]/g, "")).toContain(`CONFERENCE;VALUE=URI;FEATURE=PHONE,MODERATOR;LABEL="Dial-in, moderator":tel:+49-30-123`);
    expect(icalToEvent(out, "e", "c")!.keywords).toEqual(ev.keywords);
  });

  it("keeps a line break in an invitation's UID inside the UID", () => {
    const invite = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:abc\\nATTENDEE:mailto:evil@example.org\r\nDTSTART:20261007T120000Z\r\nSUMMARY:Hi\r\nEND:VEVENT\r\nEND:VCALENDAR";
    const [ev] = icalToEvents(invite);
    const out = eventToIcal(ev!);
    expect(out).not.toMatch(/^ATTENDEE/m);
    expect(icalToEvent(out, "e", "c")!.uid).toBe(ev!.uid);
  });

  it("copies the stored VTIMEZONEs in linear time, also from a body full of unclosed ones", () => {
    const ev = icalToEvent(series, "e1", "c1")!;
    const hostile = series.replace("END:VCALENDAR", "BEGIN:VTIMEZONE\r\n".repeat(40_000) + "END:VCALENDAR");
    const t = Date.now();
    eventToIcal(ev, hostile);
    expect(Date.now() - t).toBeLessThan(2_000);
  });
});

describe("RDATE", () => {
  const withRdates = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:rd-1",
    "DTSTAMP:20261001T080000Z",
    "DTSTART;TZID=Europe/Berlin:20261005T100000",
    "DTEND;TZID=Europe/Berlin:20261005T110000",
    "RRULE:FREQ=WEEKLY;COUNT=3",
    "RDATE;TZID=Europe/Berlin:20261008T140000,20261009T090000",
    "RDATE;VALUE=PERIOD:20261010T080000Z/20261010T100000Z",
    "SUMMARY:Kurs",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("reads added occurrences as overrides with empty patches", () => {
    const ev = icalToEvent(withRdates, "e", "c")!;
    expect(ev.recurrenceOverrides).toEqual({
      "2026-10-08T14:00:00": {},
      "2026-10-09T09:00:00": {},
      // 08:00 UTC is 10:00 in Berlin.
      "2026-10-10T10:00:00": {},
    });
  });

  it("keeps them when the event is saved again", () => {
    const ev = icalToEvent(withRdates, "e", "c")!;
    ev.title = "Kurs (neu)";
    const again = icalToEvent(eventToIcal(ev, withRdates), "e", "c")!;
    expect(again.title).toBe("Kurs (neu)");
    expect(again.recurrenceOverrides).toEqual(ev.recurrenceOverrides);
  });

  it("writes an occurrence a client adds as RDATE, not as a RECURRENCE-ID copy", () => {
    const ev = icalToEvent(withRdates, "e", "c")!;
    (ev.recurrenceOverrides as Record<string, object>)["2026-10-20T10:00:00"] = {};
    const out = eventToIcal(ev, withRdates);
    expect(out).toContain("RDATE;TZID=Europe/Berlin:20261020T100000");
    expect(out).not.toContain("RECURRENCE-ID");
  });

  it("keeps the RDATE of an added occurrence that was then changed", () => {
    const ev = icalToEvent(withRdates, "e", "c")!;
    (ev.recurrenceOverrides as Record<string, object>)["2026-10-08T14:00:00"] = { title: "Sondertermin" };
    const out = eventToIcal(ev, withRdates);
    expect(out).toContain("RDATE;TZID=Europe/Berlin:20261008T140000");
    expect(out).toContain("RECURRENCE-ID;TZID=Europe/Berlin:20261008T140000");
    const again = icalToEvent(out, "e", "c")!;
    expect((again.recurrenceOverrides as Record<string, Record<string, unknown>>)["2026-10-08T14:00:00"]!.title).toBe("Sondertermin");
  });

  it("lets EXDATE remove an added occurrence", () => {
    const ics = withRdates.replace("SUMMARY:Kurs", "EXDATE;TZID=Europe/Berlin:20261009T090000\r\nSUMMARY:Kurs");
    const ev = icalToEvent(ics, "e", "c")!;
    expect((ev.recurrenceOverrides as Record<string, object>)["2026-10-09T09:00:00"]).toEqual({ excluded: true });
    const out = eventToIcal(ev, ics);
    expect(out.match(/^RDATE.*20261009T090000/m)).toBeNull();
  });
});

describe("participant details", () => {
  const invite = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:inv-1",
    "DTSTAMP:20261001T080000Z",
    "DTSTART:20261007T120000Z",
    "DTEND:20261007T130000Z",
    "SUMMARY:Planung",
    "ORGANIZER;CN=Chefin;SENT-BY=\"mailto:assist@example.org\":mailto:boss@example.org",
    "ATTENDEE;CN=Jane Doe;ROLE=REQ-PARTICIPANT;RSVP=TRUE;CUTYPE=INDIVIDUAL;PARTSTAT=NEEDS-ACTION;X-NUM-GUESTS=0:mailto:user@example.org",
    "ATTENDEE;CN=Bob;ROLE=OPT-PARTICIPANT;DELEGATED-TO=\"mailto:eve@example.org\";PARTSTAT=DELEGATED;SCHEDULE-STATUS=1.2:mailto:bob@example.org",
    "ATTENDEE;CN=Raum 3;CUTYPE=ROOM;ROLE=NON-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:room3@example.org",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const byEmail = (ev: Record<string, unknown>) =>
    Object.fromEntries(Object.values(ev.participants as Record<string, Record<string, unknown>>).map((p) => [p.email, p]));

  it("reads role, reply request, kind and sender", () => {
    const p = byEmail(icalToEvent(invite, "e", "c")!);
    expect(p["boss@example.org"]).toMatchObject({ roles: { owner: true }, sentBy: "assist@example.org" });
    expect(p["user@example.org"]).toMatchObject({ roles: { attendee: true }, expectReply: true, kind: "individual" });
    expect(p["bob@example.org"]).toMatchObject({ roles: { attendee: true, optional: true }, participationStatus: "delegated" });
    expect(p["room3@example.org"]).toMatchObject({ roles: { informational: true }, kind: "location" });
  });

  it("keeps them, and parameters it doesn't model, when the reply is saved", () => {
    const ev = icalToEvent(invite, "e", "c")!;
    const me = Object.values(ev.participants as Record<string, Record<string, unknown>>).find((p) => p.email === "user@example.org")!;
    me.participationStatus = "accepted";
    const out = eventToIcal(ev, invite).replace(/\r\n /g, "");
    expect(out).toContain("ORGANIZER;CN=Chefin;SENT-BY=\"mailto:assist@example.org\":mailto:boss@example.org");
    expect(out).toMatch(/^ATTENDEE;CN=Jane Doe;X-NUM-GUESTS=0;CUTYPE=INDIVIDUAL;RSVP=TRUE;PARTSTAT=ACCEPTED:mailto:user@example.org$/m);
    expect(out).toMatch(/^ATTENDEE;CN=Bob;DELEGATED-TO="mailto:eve@example.org";ROLE=OPT-PARTICIPANT;PARTSTAT=DELEGATED:mailto:bob@example.org$/m);
    expect(out).toMatch(/^ATTENDEE;CN=Raum 3;CUTYPE=ROOM;ROLE=NON-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:room3@example.org$/m);
    // The server's own scheduling result is not sent back.
    expect(out).not.toContain("SCHEDULE-STATUS");
    expect(byEmail(icalToEvent(out, "e", "c")!)).toEqual(byEmail(ev));
  });
});

describe("durations across a clock change", () => {
  // Summer time starts on 29 March 2026 in Europe/Berlin.
  const event = (...lines: string[]) =>
    icalToEvent(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:d", "DTSTART;TZID=Europe/Berlin:20260328T100000", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n"), "e", "c")!;

  it.each([
    ["P2D", "20260330T100000", "2026-03-30T08:00:00Z"],
    ["P1DT2H", "20260329T120000", "2026-03-29T10:00:00Z"],
    ["PT48H", "20260330T110000", "2026-03-30T09:00:00Z"],
  ])("keeps the time of day over days and counts hours exactly: %s", (duration, end, utcEnd) => {
    const ev = event(`DURATION:${duration}`);
    expect(ev).toMatchObject({ duration, utcEnd });
    expect(eventToIcal(ev)).toMatch(new RegExp(`^DTEND;TZID=Europe/Berlin:${end}\\r?$`, "m"));
  });

  it("gives the length between a start and an end in hours", () => {
    const ev = event("DTEND;TZID=Europe/Berlin:20260330T100000");
    expect(ev).toMatchObject({ duration: "PT47H", utcEnd: "2026-03-30T08:00:00Z" });
    expect(eventToIcal(ev)).toMatch(/^DTEND;TZID=Europe\/Berlin:20260330T100000\r?$/m);
    expect(event("DTEND;TZID=Europe/Berlin:20260328T113000")).toMatchObject({ duration: "PT1H30M" });
  });
});

describe("quote marks in names", () => {
  it.each([['Tom 5"', "Tom 5'"], ['Robert "Bob" Smith', "Robert 'Bob' Smith"], ['Smith, Robert "Bob"', "Smith, Robert 'Bob'"]])("keeps the participant %s", (name, read) => {
    const ics = eventToIcal({
      uid: "q", start: "2026-10-28T11:00:00", timeZone: "Etc/UTC", duration: "PT1H",
      participants: { a: { name, email: "tom@example.org", roles: { attendee: true } } },
      virtualLocations: { v: { uri: "https://meet.example/1", name } },
    });
    const ev = icalToEvent(ics, "e", "c")!;
    expect(Object.values(ev.participants as object)).toMatchObject([{ name: read, email: "tom@example.org" }]);
    expect(Object.values(ev.virtualLocations as object)).toMatchObject([{ name: read, uri: "https://meet.example/1" }]);
  });
});

describe("overrides that differ only in what the master also has", () => {
  const accepted = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:weekly-1",
    "DTSTART;TZID=Europe/Berlin:20261005T100000",
    "DTEND;TZID=Europe/Berlin:20261005T110000",
    "RRULE:FREQ=WEEKLY",
    "SUMMARY:Weekly",
    "SEQUENCE:2",
    "ORGANIZER:mailto:boss@example.org",
    "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:user@example.org",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:weekly-1",
    "RECURRENCE-ID;TZID=Europe/Berlin:20261012T100000",
    "DTSTART;TZID=Europe/Berlin:20261012T100000",
    "DTEND;TZID=Europe/Berlin:20261012T110000",
    "SUMMARY:Weekly",
    "SEQUENCE:4",
    "X-OWN:kept",
    "ORGANIZER:mailto:boss@example.org",
    "ATTENDEE;PARTSTAT=ACCEPTED;X-CLIENT=phone:mailto:user@example.org",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "TRIGGER:-PT5M",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("keeps an occurrence's own answer, alarm and properties when the series is edited", () => {
    const ev = icalToEvent(accepted, "e1", "c1")!;
    const o = (ev.recurrenceOverrides as Record<string, Record<string, unknown>>)["2026-10-12T10:00:00"]!;
    expect(Object.keys(o).sort()).toEqual(["alerts", "participants"]);

    ev.title = "Weekly sync";
    ev.sequence = 5;
    const out = eventToIcal(ev, accepted);
    expect(out.match(/^RECURRENCE-ID;TZID=Europe\/Berlin:20261012T100000$/m)).toBeTruthy();
    expect(out).not.toMatch(/^RDATE/m);
    const override = out.slice(out.lastIndexOf("BEGIN:VEVENT"));
    expect(override).toMatch(/^ATTENDEE;.*PARTSTAT=ACCEPTED.*:mailto:user@example.org$/m);
    expect(override).toMatch(/X-CLIENT=phone/);
    expect(override).toMatch(/^X-OWN:kept$/m);
    expect(override).toMatch(/^TRIGGER:-PT5M$/m);
    expect(override).toMatch(/^SUMMARY:Weekly sync$/m);
    expect(override).toMatch(/^SEQUENCE:5$/m);
  });
});

describe("a changed day of a series", () => {
  const stored = (start: string, end: string, day: string[]) =>
    [
      "BEGIN:VCALENDAR", "VERSION:2.0",
      "BEGIN:VEVENT", "UID:s", `DTSTART${start}`, `DTEND${end}`, "RRULE:FREQ=DAILY", "SUMMARY:Daily", "END:VEVENT",
      "BEGIN:VEVENT", "UID:s", ...day, "SUMMARY:Daily", "LOCATION:Room 2", "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  const berlin = [";TZID=Europe/Berlin:20270201T090000", ";TZID=Europe/Berlin:20270201T100000"] as const;
  const zoned = ["RECURRENCE-ID;TZID=Europe/Berlin:20270202T090000", "DTSTART;TZID=Europe/Berlin:20270202T090000", "DTEND;TZID=Europe/Berlin:20270202T100000"];
  const datesOf = (ics: string) => ics.slice(ics.lastIndexOf("BEGIN:VEVENT")).split("\r\n").filter((l) => /^(RECURRENCE-ID|DTSTART|DTEND)/.test(l));

  it.each([
    ["in a zone", ...berlin, zoned],
    ["with a length of its own", ...berlin, [zoned[0]!, zoned[1]!, "DTEND;TZID=Europe/Berlin:20270202T120000"]],
    ["at the same wall clock in another zone", ...berlin, [zoned[0]!, "DTSTART;TZID=America/New_York:20270202T090000", "DTEND;TZID=America/New_York:20270202T100000"]],
    ["at the same instant in another zone", ...berlin, [zoned[0]!, "DTSTART;TZID=America/New_York:20270202T030000", "DTEND;TZID=America/New_York:20270202T040000"]],
    ["across a clock change", ";TZID=Europe/Berlin:20270327T090000", ";TZID=Europe/Berlin:20270327T100000",
      ["RECURRENCE-ID;TZID=Europe/Berlin:20270328T090000", "DTSTART;TZID=Europe/Berlin:20270328T090000", "DTEND;TZID=Europe/Berlin:20270328T100000"]],
    ["without a zone", ":20270201T090000", ":20270201T100000", ["RECURRENCE-ID:20270202T090000", "DTSTART:20270202T090000", "DTEND:20270202T100000"]],
    ["in UTC", ":20270201T090000Z", ":20270201T100000Z", ["RECURRENCE-ID:20270202T090000Z", "DTSTART:20270202T090000Z", "DTEND:20270202T100000Z"]],
    ["moved to another time", ...berlin, [zoned[0]!, "DTSTART;TZID=Europe/Berlin:20270202T150000", "DTEND;TZID=Europe/Berlin:20270202T160000"]],
    ["moved to another date", ...berlin, [zoned[0]!, "DTSTART;TZID=Europe/Berlin:20270220T090000", "DTEND;TZID=Europe/Berlin:20270220T100000"]],
    ["in a whole-day series, moved by a day", ";VALUE=DATE:20270201", ";VALUE=DATE:20270202",
      ["RECURRENCE-ID;VALUE=DATE:20270203", "DTSTART;VALUE=DATE:20270204", "DTEND;VALUE=DATE:20270205"]],
    ["in a whole-day series", ";VALUE=DATE:20270201", ";VALUE=DATE:20270202",
      ["RECURRENCE-ID;VALUE=DATE:20270203", "DTSTART;VALUE=DATE:20270203", "DTEND;VALUE=DATE:20270204"]],
    ["in a whole-day series, two days long", ";VALUE=DATE:20270201", ";VALUE=DATE:20270202",
      ["RECURRENCE-ID;VALUE=DATE:20270203", "DTSTART;VALUE=DATE:20270203", "DTEND;VALUE=DATE:20270205"]],
  ])("keeps its date and time when the series is saved: %s", (_name, start, end, day) => {
    const ics = stored(start, end, day);
    expect(datesOf(eventToIcal({ ...icalToEvent(ics, "e", "c")!, title: "New title" }, ics))).toEqual(day);
  });

  it.each([
    ["in a zone", ...berlin, "2027-02-05T09:00:00", [";TZID=Europe/Berlin:20270205T090000", ";TZID=Europe/Berlin:20270205T100000"]],
    ["after a clock change", ...berlin, "2027-04-05T09:00:00", [";TZID=Europe/Berlin:20270405T090000", ";TZID=Europe/Berlin:20270405T100000"]],
    ["without a zone", ":20270201T090000", ":20270201T100000", "2027-02-05T09:00:00", [":20270205T090000", ":20270205T100000"]],
    ["in UTC", ":20270201T090000Z", ":20270201T100000Z", "2027-02-05T09:00:00", [":20270205T090000Z", ":20270205T100000Z"]],
    ["in a whole-day series", ";VALUE=DATE:20270201", ";VALUE=DATE:20270203", "2027-02-05T00:00:00", [";VALUE=DATE:20270205", ";VALUE=DATE:20270207"]],
  ])("is on its own day when it is changed for the first time, without a start: %s", (_name, start, end, key, [from, to]) => {
    const ics = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:s", `DTSTART${start}`, `DTEND${end}`, "RRULE:FREQ=DAILY", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const out = eventToIcal({ ...icalToEvent(ics, "e", "c")!, recurrenceOverrides: { [key]: { title: "Only here" } } }, ics);
    expect(datesOf(out)).toEqual([`RECURRENCE-ID${from}`, `DTSTART${from}`, `DTEND${to}`]);
  });

  it.each([
    [{ title: "Only here" }, "DTSTART;TZID=Europe/Berlin:20270205T090000", "DTEND;TZID=Europe/Berlin:20270205T100000"],
    [{ start: null, duration: "PT2H" }, "DTSTART;TZID=Europe/Berlin:20270205T090000", "DTEND;TZID=Europe/Berlin:20270205T110000"],
    [{ timeZone: "America/New_York" }, "DTSTART;TZID=America/New_York:20270205T090000", "DTEND;TZID=America/New_York:20270205T100000"],
    [{ start: "2027-02-06T08:00:00" }, "DTSTART;TZID=Europe/Berlin:20270206T080000", "DTEND;TZID=Europe/Berlin:20270206T090000"],
  ])("writes the patch %j of a client on the day it names", (patch, start, end) => {
    const out = eventToIcal({
      uid: "s", title: "Daily", start: "2027-02-01T09:00:00", timeZone: "Europe/Berlin", duration: "PT1H",
      recurrenceRule: { frequency: "daily" }, recurrenceOverrides: { "2027-02-05T09:00:00": patch },
    });
    expect(datesOf(out)).toEqual(["RECURRENCE-ID;TZID=Europe/Berlin:20270205T090000", start, end]);
  });
});

describe("generated VTIMEZONE", () => {
  it("places a transition that isn't on a UTC hour at the right minute", () => {
    const out = eventToIcal({ uid: "nf", title: "x", start: "2026-07-01T09:00:00", timeZone: "America/St_Johns", duration: "PT1H" } as never);
    expect(out).toMatch(/BEGIN:DAYLIGHT\r\nDTSTART:20260308T020000\r\nTZOFFSETFROM:-0330\r\nTZOFFSETTO:-0230/);
    expect(out).toMatch(/BEGIN:STANDARD\r\nDTSTART:20261101T020000\r\nTZOFFSETFROM:-0230\r\nTZOFFSETTO:-0330/);
  });
});

describe("review round two", () => {
  const instanceOnly = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:series-9",
    "RECURRENCE-ID;TZID=Europe/Berlin:20261012T100000",
    "DTSTART;TZID=Europe/Berlin:20261012T100000",
    "DTEND;TZID=Europe/Berlin:20261012T110000",
    "SUMMARY:One of many",
    "SEQUENCE:3",
    "ORGANIZER:mailto:boss@example.org",
    "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:user@example.org",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:series-9",
    "RECURRENCE-ID;TZID=Europe/Berlin:20261019T100000",
    "DTSTART;TZID=Europe/Berlin:20261019T100000",
    "DTEND;TZID=Europe/Berlin:20261019T110000",
    "SUMMARY:One of many",
    "SEQUENCE:3",
    "X-SECOND:yes",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("reads occurrences stored without their series as such, and writes them back that way", () => {
    const ev = icalToEvent(instanceOnly, "e1", "c1")!;
    expect(ev).toMatchObject({ recurrenceId: "2026-10-12T10:00:00", recurrenceIdTimeZone: "Europe/Berlin", recurrenceRule: null, start: "2026-10-12T10:00:00" });
    const me = Object.values(ev.participants as Record<string, Record<string, unknown>>).find((p) => p.email === "user@example.org")!;
    me.participationStatus = "accepted";
    const out = eventToIcal(ev, instanceOnly);
    expect(out).toMatch(/^RECURRENCE-ID;TZID=Europe\/Berlin:20261012T100000$/m);
    expect(out).toMatch(/^RECURRENCE-ID;TZID=Europe\/Berlin:20261019T100000$/m);
    expect(out).toMatch(/^X-SECOND:yes$/m);
    expect(out.slice(out.indexOf("BEGIN:VEVENT"))).not.toMatch(/^RRULE/m);
    expect(out.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(out).toMatch(/PARTSTAT=ACCEPTED/);

    // An invitation like this one parses to one event per occurrence.
    expect(icalToEvents(instanceOnly).map((e) => e.recurrenceId)).toEqual(["2026-10-12T10:00:00", "2026-10-19T10:00:00"]);
  });

  it("keeps every VEVENT without a UID in an import", () => {
    const noUid = (n: number) => ["BEGIN:VEVENT", `DTSTART:2026100${n}T100000Z`, "DTEND:20261009T110000Z", `SUMMARY:E${n}`, "END:VEVENT"];
    const ics = ["BEGIN:VCALENDAR", ...noUid(1), ...noUid(2), ...noUid(3), "END:VCALENDAR"].join("\r\n");
    expect(icalToEvents(ics).map((e) => e.title)).toEqual(["E1", "E2", "E3"]);
  });

  it("names participants by address, so ids survive someone being added before them", () => {
    const one = icalToEvent(instanceOnly.replace("SEQUENCE:3\r\nORGANIZER", "SEQUENCE:3\r\nATTENDEE:mailto:new@example.org\r\nORGANIZER"), "e", "c")!;
    const two = icalToEvent(instanceOnly, "e", "c")!;
    const idOf = (ev: Record<string, unknown>) => Object.entries(ev.participants as Record<string, { email: string }>).find(([, p]) => p.email === "user@example.org")![0];
    expect(idOf(one)).toBe(idOf(two));
  });

  it("makes one participant of an ORGANIZER that is also an ATTENDEE", () => {
    const ics = instanceOnly.replace("ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:user@example.org", "ATTENDEE;PARTSTAT=TENTATIVE:mailto:boss@example.org");
    const ev = icalToEvent(ics, "e", "c")!;
    const ps = Object.values(ev.participants as Record<string, Record<string, unknown>>);
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ email: "boss@example.org", roles: { owner: true, attendee: true }, participationStatus: "tentative" });
    const out = eventToIcal(ev, ics);
    expect(out).toMatch(/^ORGANIZER.*:mailto:boss@example.org$/m);
    expect(out).toMatch(/^ATTENDEE.*PARTSTAT=TENTATIVE.*:mailto:boss@example.org$/m);
  });

  it("writes a VTIMEZONE for an occurrence moved to another zone", () => {
    const out = eventToIcal({
      uid: "z", title: "x", start: "2026-10-05T10:00:00", timeZone: "Europe/Berlin", duration: "PT1H",
      recurrenceRule: { frequency: "weekly" },
      recurrenceOverrides: { "2026-10-12T10:00:00": { start: "2026-10-12T09:00:00", timeZone: "America/New_York" } },
    } as never);
    expect(out).toMatch(/^TZID:Europe\/Berlin$/m);
    expect(out).toMatch(/^TZID:America\/New_York$/m);
    expect(out).toMatch(/^DTSTART;TZID=America\/New_York:20261012T090000$/m);
  });
});

describe("what an edit keeps of the stored event", () => {
  const stored = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "X-WR-CALNAME:Work",
    "BEGIN:VEVENT",
    "UID:keep-1",
    "DTSTART:20261007T120000Z",
    "DTEND:20261007T130000Z",
    "SUMMARY;LANGUAGE=de:Abstimmung",
    "DESCRIPTION:Agenda: budget",
    "X-ALT-DESC;FMTTYPE=text/html:<p>Agenda: <b>budget</b></p>",
    "BEGIN:VALARM",
    "UID:alarm-sound",
    "ACTION:AUDIO",
    "ATTACH;FMTTYPE=audio/basic:https://example.org/ding.au",
    "TRIGGER:-PT10M",
    "END:VALARM",
    "BEGIN:VALARM",
    "ACTION:EMAIL",
    "SUMMARY:Reminder",
    "DESCRIPTION:Abstimmung soon",
    "ATTENDEE:mailto:user@example.org",
    "TRIGGER:-PT1H",
    "END:VALARM",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:Abstimmung",
    "TRIGGER:-PT5M",
    "ACKNOWLEDGED:20261007T115600Z",
    "END:VALARM",
    "BEGIN:VLOCATION",
    "UID:room-1",
    "NAME:Room 1",
    "END:VLOCATION",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const valarms = (out: string) => out.replace(/\r\n[ \t]/g, "").split("BEGIN:VALARM").slice(1).map((a) => a.slice(0, a.indexOf("END:VALARM")));

  it("reads when an alarm was acknowledged", () => {
    const ev = icalToEvent(stored, "e", "c")!;
    expect(ev.alerts).toMatchObject({
      a1: { action: "display", acknowledged: null },
      a2: { action: "email", acknowledged: null },
      a3: { action: "display", acknowledged: "2026-10-07T11:56:00Z" },
    });
  });

  it("keeps each alarm's action, sound, recipients and acknowledgement when the event is edited", () => {
    const ev = icalToEvent(stored, "e", "c")!;
    const out = eventToIcal({ ...ev, title: "Abstimmung 2" }, stored);
    const [sound, mail, shown] = valarms(out);
    expect(sound).toMatch(/^ACTION:AUDIO$/m);
    expect(sound).toMatch(/^ATTACH;FMTTYPE=audio\/basic:https:\/\/example.org\/ding.au$/m);
    expect(sound).toMatch(/^UID:alarm-sound$/m);
    expect(mail).toMatch(/^ACTION:EMAIL$/m);
    expect(mail).toMatch(/^ATTENDEE:mailto:user@example.org$/m);
    expect(shown).toMatch(/^ACKNOWLEDGED:20261007T115600Z$/m);
    expect(icalToEvent(out, "e", "c")!.alerts).toEqual(ev.alerts);
  });

  it("writes a changed trigger and acknowledgement over the stored alarm", () => {
    const ev = icalToEvent(stored, "e", "c")!;
    const alerts = structuredClone(ev.alerts) as Record<string, Record<string, unknown>>;
    alerts.a1!.trigger = { "@type": "OffsetTrigger", offset: "-PT30M", relativeTo: "start" };
    alerts.a2!.acknowledged = "2026-10-07T11:00:00Z";
    alerts.a3!.acknowledged = null;
    const [sound, mail, shown] = valarms(eventToIcal({ ...ev, alerts }, stored));
    expect(sound).toMatch(/^ACTION:AUDIO$/m);
    expect(sound).toMatch(/^TRIGGER:-PT30M$/m);
    expect(sound).not.toMatch(/-PT10M/);
    expect(mail).toMatch(/^ACKNOWLEDGED:20261007T110000Z$/m);
    expect(shown).not.toMatch(/ACKNOWLEDGED/);
  });

  it("drops a removed alarm and writes an alarm switched to display as a display alarm", () => {
    const ev = icalToEvent(stored, "e", "c")!;
    const { a1: _sound, ...rest } = structuredClone(ev.alerts) as Record<string, Record<string, unknown>>;
    rest.a2!.action = "display";
    const out = eventToIcal({ ...ev, alerts: rest }, stored);
    expect(out).not.toMatch(/AUDIO/);
    const [mail, shown] = valarms(out);
    expect(mail).toMatch(/^ACTION:DISPLAY$/m);
    expect(mail).not.toMatch(/ATTENDEE/);
    expect(shown).toMatch(/^ACKNOWLEDGED:20261007T115600Z$/m);
  });

  it("keeps the HTML description while the description is unchanged, and drops it once it changes", () => {
    const ev = icalToEvent(stored, "e", "c")!;
    const same = eventToIcal({ ...ev, title: "Abstimmung 2" }, stored);
    expect(same).toMatch(/^X-ALT-DESC;FMTTYPE=text\/html:/m);
    const changed = eventToIcal({ ...ev, description: "Agenda: travel" }, stored);
    expect(changed).toMatch(/^DESCRIPTION:Agenda: travel$/m);
    expect(changed).not.toMatch(/X-ALT-DESC/);
    const cleared = eventToIcal({ ...ev, description: "" }, stored);
    expect(cleared.slice(0, cleared.indexOf("BEGIN:VALARM"))).not.toMatch(/X-ALT-DESC|^DESCRIPTION/m);
  });

  it("keeps the language of an unchanged title, the calendar's X- lines and components it doesn't model", () => {
    const ev = icalToEvent(stored, "e", "c")!;
    const out = eventToIcal({ ...ev, description: "Agenda: travel" }, stored);
    expect(out).toMatch(/^SUMMARY;LANGUAGE=de:Abstimmung$/m);
    expect(out).toMatch(/^X-WR-CALNAME:Work$/m);
    expect(out).toMatch(/^BEGIN:VLOCATION\r\nUID:room-1\r\nNAME:Room 1\r\nEND:VLOCATION$/m);
    expect(eventToIcal({ ...ev, title: "Vote" }, stored)).toMatch(/^SUMMARY:Vote$/m);
  });

  it("writes an occurrence that keeps the series' alerts with the series' alarms", () => {
    const series = stored.replace("DTEND:20261007T130000Z", "DTEND:20261007T130000Z\r\nRRULE:FREQ=DAILY");
    const ev = icalToEvent(series, "e", "c")!;
    ev.recurrenceOverrides = { "2026-10-08T12:00:00": { title: "Moved title" } };
    const out = eventToIcal(ev, series);
    const occurrence = out.slice(out.lastIndexOf("BEGIN:VEVENT"));
    expect(occurrence).toMatch(/^RECURRENCE-ID:20261008T120000Z$/m);
    expect(occurrence).toMatch(/^ACTION:AUDIO$/m);
    expect(occurrence).toMatch(/^ACTION:EMAIL$/m);
  });
});

describe("long lines", () => {
  it("reads an invitation with 50,000 parameters on a line without a pause", () => {
    for (const param of [";A", ";A=b"]) {
      const ics = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:1", "DTSTART:20270105T100000Z", `ATTENDEE;PARTSTAT=ACCEPTED${param.repeat(50_000)}:mailto:bob@example.org`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
      const start = performance.now();
      const [ev] = icalToEvents(ics);
      expect(performance.now() - start).toBeLessThan(1000);
      expect(Object.values(ev!.participants as object)).toMatchObject([{ email: "bob@example.org", participationStatus: "accepted" }]);
    }
  });

  // One date an hour from 1990 on, in basic format.
  const hour = (i: number) => new Date(Date.UTC(1990, 0, 1, i)).toISOString().replace(/[-:]|\.\d+Z/g, "");
  const read = (lines: string[]) => {
    const start = performance.now();
    const events = icalToEvents(["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR"].join("\r\n"));
    return { events, ms: performance.now() - start };
  };

  it("reads a series with 30,000 days left out without a pause", () => {
    const dates = Array.from({ length: 30_000 }, (_, i) => hour(i));
    const { events, ms } = read(["BEGIN:VEVENT", "UID:1", "DTSTART;TZID=Europe/Berlin:19900101T000000", "RRULE:FREQ=HOURLY", `EXDATE;TZID=Europe/Berlin:${dates.join(",")}`, "END:VEVENT"]);
    expect(ms).toBeLessThan(1500);
    const overrides = events[0]!.recurrenceOverrides as Record<string, unknown>;
    expect(Object.keys(overrides)).toHaveLength(30_000);
    expect(overrides["1990-01-01T01:00:00"]).toEqual({ excluded: true });
  });

  it("reads a series with a long description and many changed days without a pause", () => {
    const days = Array.from({ length: 6000 }, (_, i) => ["BEGIN:VEVENT", "UID:1", `RECURRENCE-ID:${hour(i)}Z`, `DTSTART:${hour(i)}Z`, `SUMMARY:Day ${i}`, "END:VEVENT"]).flat();
    const { events, ms } = read(["BEGIN:VEVENT", "UID:1", "DTSTART:19900101T000000Z", "RRULE:FREQ=HOURLY", "SUMMARY:Day 0", `DESCRIPTION:${"x".repeat(1_000_000)}`, "END:VEVENT", ...days]);
    expect(ms).toBeLessThan(1500);
    const overrides = events[0]!.recurrenceOverrides as Record<string, Record<string, unknown>>;
    expect(overrides["1990-01-01T00:00:00"]).toEqual({ description: "" });
    expect(overrides["1990-01-01T01:00:00"]).toEqual({ title: "Day 1", description: "" });
  });

  // The n-th way to write the zone in capital and small letters.
  const spelling = (n: number) => [..."america/argentina/buenos_aires"].map((c, i) => ((n >> i) & 1 ? c.toUpperCase() : c)).join("");

  it("keeps one formatter for a zone however it is written", () => {
    const made = vi.spyOn(Intl, "DateTimeFormat");
    const { events } = read(["BEGIN:VEVENT", "UID:1", "DTSTART;TZID=Europe/Berlin:19900101T000000", "RRULE:FREQ=HOURLY",
      ...Array.from({ length: 5000 }, (_, i) => `EXDATE;TZID=${spelling(i)}:${hour(i)}`), "END:VEVENT"]);
    const count = made.mock.calls.length;
    made.mockRestore();
    expect(Object.keys(events[0]!.recurrenceOverrides as object)).toHaveLength(5000);
    expect(count).toBeLessThan(10);
  });

  it("takes only the ASCII spelling of a zone's name", () => {
    expect(utcToLocal(0, "ASIA/BANGKOK")).toBe("1970-01-01T07:00:00");
    // U+212A, the Kelvin sign, is a "k" in lower case.
    expect(() => utcToLocal(0, "Asia/Bang\u212Aok")).toThrow(RangeError);
  });

  it("knows a zone again after a file full of unknown ones", () => {
    const made = vi.spyOn(Intl, "DateTimeFormat");
    read(["BEGIN:VEVENT", "UID:1", "DTSTART:19900101T000000Z", "RRULE:FREQ=HOURLY",
      ...Array.from({ length: 5000 }, (_, i) => `EXDATE;TZID=Nowhere/Zone${i}:${hour(i)}`), "END:VEVENT"]);
    const count = made.mock.calls.length;
    made.mockRestore();
    expect(count).toBeLessThan(1100);
    expect(eventToIcal({ uid: "2", title: "x", start: "2026-06-01T09:00:00", duration: "PT1H", timeZone: "Pacific/Chatham" })).toContain("DTSTART;TZID=Pacific/Chatham:");
    expect(icalToEvent("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:3\r\nDTSTART;TZID=Pacific/Norfolk:20260601T090000\r\nEND:VEVENT\r\nEND:VCALENDAR", "3", "c")!.timeZone).toBe("Pacific/Norfolk");
  });
});

it.each(["constructor", "toString", "__proto__"])("reads an event and a contact that name %s as zone, kind and type", (name) => {
  const ics = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART;TZID=${name}:20260601T090000\r\nATTENDEE;CUTYPE=${name}:mailto:a@example.org\r\nEND:VEVENT\r\nEND:VCALENDAR`;
  const [ev] = icalToEvents(ics);
  expect(ev).toMatchObject({ start: "2026-06-01T09:00:00", timeZone: null });
  const participants = { p: { "@type": "Participant", email: "a@example.org", roles: { attendee: true }, kind: name } };
  expect(eventToIcal({ ...ev!, participants })).toContain("\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:a@example.org\r\n");
  const [card] = parseVCards(`BEGIN:VCARD\r\nVERSION:3.0\r\nFN:x\r\nKEY;ENCODING=b;TYPE=${name}:QUJD\r\nEND:VCARD`);
  expect(Object.values(card!.cryptoKeys!)[0]).toMatchObject({ mediaType: "application/octet-stream" });
});

it("keeps an attachment on a recurring date with no other differences", () => {
  const data = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART:20270104T090000Z", "RRULE:FREQ=WEEKLY", "END:VEVENT",
    "BEGIN:VEVENT", "UID:a", "RECURRENCE-ID:20270111T090000Z", "DTSTART:20270111T090000Z",
    "ATTACH:https://example.org/file", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const out = eventToIcal({ ...icalToEvent(data, "e", "c")!, title: "New" }, data);
  expect(out).toMatch(/RECURRENCE-ID:20270111T090000Z[\s\S]*ATTACH:https:\/\/example\.org\/file/);
  expect(out).not.toContain("RDATE:");
});

it("keeps a custom VTIMEZONE TZID on DTSTART, DTEND, EXDATE and overrides when editing", () => {
  const data = [
    "BEGIN:VCALENDAR", "BEGIN:VTIMEZONE", "TZID:OfficeClock", "END:VTIMEZONE", "BEGIN:VEVENT", "UID:a",
    "DTSTART;TZID=OfficeClock:20270104T090000", "DTEND;TZID=OfficeClock:20270104T100000",
    "RRULE:FREQ=WEEKLY", "EXDATE;TZID=OfficeClock:20270118T090000", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const ev = icalToEvent(data, "e", "c")!;
  const out = eventToIcal({
    ...ev,
    title: "New",
    duration: "PT2H",
    recurrenceOverrides: {
      ...(ev.recurrenceOverrides as Record<string, unknown>),
      "2027-01-11T09:00:00": { title: "Moved", start: "2027-01-11T10:00:00" },
    },
  }, data);
  expect(out).toContain("DTSTART;TZID=OfficeClock:20270104T090000\r\nDTEND;TZID=OfficeClock:20270104T110000");
  expect(out).toContain("EXDATE;TZID=OfficeClock:20270118T090000");
  expect(out).toContain("RECURRENCE-ID;TZID=OfficeClock:20270111T090000");
  expect(out).toContain("DTSTART;TZID=OfficeClock:20270111T100000\r\nDTEND;TZID=OfficeClock:20270111T120000");
});

it("keeps an occurrence's alarm recipient when the trigger matches the series", () => {
  const alarm = (name: string) => ["BEGIN:VALARM", "ACTION:EMAIL", "TRIGGER:-PT15M", `ATTENDEE:mailto:${name}@example.org`, "END:VALARM"];
  const data = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART:20270104T090000Z", "RRULE:FREQ=WEEKLY", ...alarm("team"), "END:VEVENT",
    "BEGIN:VEVENT", "UID:a", "RECURRENCE-ID:20270111T090000Z", "DTSTART:20270111T100000Z", ...alarm("ben"), "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const out = eventToIcal({ ...icalToEvent(data, "e", "c")!, title: "New" }, data);
  expect(out).toMatch(/RECURRENCE-ID:20270111T090000Z[\s\S]*ATTENDEE:mailto:ben@example\.org/);
});

it("imports an added RDATE with its own details without emitting RDATE for regular rule slots", () => {
  const data = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART:20270104T090000Z", "RRULE:FREQ=WEEKLY", "RDATE:20270108T090000Z", "END:VEVENT",
    "BEGIN:VEVENT", "UID:a", "RECURRENCE-ID:20270108T090000Z", "DTSTART:20270108T090000Z", "SUMMARY:Extra", "END:VEVENT",
    "BEGIN:VEVENT", "UID:a", "RECURRENCE-ID:20270111T090000Z", "DTSTART:20270111T100000Z", "SUMMARY:Moved", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const out = eventToIcal(icalToEvents(data)[0]!);
  expect(out).toContain("RDATE:20270108T090000Z");
  expect(out).not.toContain("RDATE:20270111T090000Z");
  expect(out).toMatch(/RECURRENCE-ID:20270108T090000Z[\s\S]*SUMMARY:Extra/);
  expect(out).toMatch(/RECURRENCE-ID:20270111T090000Z[\s\S]*SUMMARY:Moved/);
});

it("keeps non-mailto calendar URIs separate from scheduling email addresses", () => {
  const data = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART:20270104T090000Z",
    "ORGANIZER:https://example.org/user",
    "ATTENDEE;EMAIL=org@example.org:https://example.org/user",
    "ATTENDEE;EMAIL=ben@example.org:urn:uuid:123",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const ev = icalToEvent(data, "e", "c")!;
  expect(Object.values(ev.participants!)).toMatchObject([
    { email: "org@example.org", calendarAddress: "https://example.org/user" },
    { email: "ben@example.org", calendarAddress: "urn:uuid:123" },
  ]);
  const out = eventToIcal({ ...ev, title: "New" }, data).replace(/\r\n /g, "");
  expect(out).toContain("ORGANIZER;EMAIL=org@example.org:https://example.org/user");
  expect(out).toMatch(/ATTENDEE;.*EMAIL=ben@example\.org.*:urn:uuid:123/);

  const withEmptyCalAddr = eventToIcal({
    uid: "b", start: "2027-01-04T09:00:00", timeZone: "Etc/UTC", duration: "PT1H",
    participants: { p1: { "@type": "Participant", email: "alice@example.org", calendarAddress: "", roles: { attendee: true } } },
  });
  expect(withEmptyCalAddr).toContain("ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.org");
});

it("preserves separate organizer and attendee details for an organizer who also attends", () => {
  const data = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART:20270104T090000Z",
    "ORGANIZER;CN=Boss:mailto:b@example.org",
    'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=NON-PARTICIPANT;CN=Office;SENT-BY="mailto:pa@example.org":mailto:b@example.org',
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const ev = icalToEvent(data, "e", "c")!;
  expect(Object.values(ev.participants!)[0]).toMatchObject({ kind: "individual", roles: { owner: true, informational: true } });
  const out = eventToIcal({ ...ev, title: "New" }, data).replace(/\r\n /g, "");
  expect(out).toContain("ORGANIZER;CN=Boss:mailto:b@example.org");
  expect(out).not.toMatch(/^ORGANIZER;.*CUTYPE=/m);
  expect(out).toMatch(/ATTENDEE;CN=Office;.*SENT-BY="mailto:pa@example\.org".*ROLE=NON-PARTICIPANT.*:mailto:b@example\.org/);
});

it("distinguishes a recurring nominal day from an exact 24 hours", () => {
  const data = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART;TZID=Europe/Berlin:20260321T100000",
    "DURATION:P1D", "RRULE:FREQ=WEEKLY", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const out = eventToIcal({ ...icalToEvent(data, "e", "c")!, title: "New" }, data);
  expect(out).toContain("DURATION:P1D");
  expect(out).not.toContain("DTEND");
  expect(icalToEvent(data.replace("DURATION:P1D", "DTEND;TZID=Europe/Berlin:20260322T100000"), "e", "c")!.duration).toBe("PT24H");
});

it("uses the first repeated hour and the pre-transition offset for missing times", () => {
  expect(localToUtc("2026-10-25T02:30:00", "Europe/Berlin")).toBe(Date.parse("2026-10-25T00:30:00Z"));
  expect(localToUtc("2026-03-29T02:30:00", "Europe/Berlin")).toBe(Date.parse("2026-03-29T01:30:00Z"));
});

it("keeps a floating recurrence UNTIL in local time while keeping UTC UNTIL for custom zones", () => {
  const floating = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART:20270104T090000",
    "RRULE:FREQ=WEEKLY;UNTIL=20270125T090000", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  expect(eventToIcal(icalToEvent(floating, "e", "c")!, floating)).toMatch(/UNTIL=20270125T090000$/m);

  const custom = [
    "BEGIN:VCALENDAR", "BEGIN:VTIMEZONE", "TZID:OfficeClock", "END:VTIMEZONE", "BEGIN:VEVENT", "UID:a",
    "DTSTART;TZID=OfficeClock:20270104T090000", "RRULE:FREQ=WEEKLY;UNTIL=20270125T090000Z", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  expect(eventToIcal(icalToEvent(custom, "e", "c")!, custom)).toMatch(/UNTIL=20270125T090000Z$/m);
});

it("omits DTEND and DURATION for an instantaneous timed event", () => {
  const data = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTART:20270104T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR";
  const out = eventToIcal({ ...icalToEvent(data, "e", "c")!, title: "New" }, data);
  expect(out).not.toMatch(/^(DTEND|DURATION)/m);
});

it("keeps all-day events at least one day long even with a sub-day duration", () => {
  for (const [start, duration] of [["2027-01-04T09:00:00", "PT1H"], ["2027-01-04T23:30:00", "PT0S"], ["2027-01-04T00:00:00", "-PT1H"]]) {
    const out = eventToIcal({ uid: "a", start, showWithoutTime: true, duration });
    expect(out).toContain("DTSTART;VALUE=DATE:20270104");
    expect(out).toContain("DTEND;VALUE=DATE:20270105");
  }
  const storedTimed = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTART:20270104T090000Z\r\nDURATION:PT1H\r\nEND:VEVENT\r\nEND:VCALENDAR";
  const toggled = eventToIcal({ ...icalToEvent(storedTimed, "e", "c")!, showWithoutTime: true, timeZone: null }, storedTimed);
  expect(toggled).toContain("DTSTART;VALUE=DATE:20270104");
  expect(toggled).toContain("DTEND;VALUE=DATE:20270105");
  expect(toggled).not.toContain("DURATION:PT1H");
  const multi = eventToIcal({ uid: "b", start: "2027-01-04T23:30:00", showWithoutTime: true, duration: "P2DT2H" });
  expect(multi).toContain("DTEND;VALUE=DATE:20270106");
});
