// Whether a day belongs to a series: the examples of RFC 5545 §3.8.5.3, with
// days it has and days it doesn't have.

import { describe, expect, it } from "vitest";
import { icalToEvents } from "../../src/caldav/ical.js";
import { hasOccurrence, type Rule } from "../../src/caldav/recurrence.js";

const ruleOf = (rrule: string) =>
  icalToEvents(`BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTART:19970902T090000Z\r\nRRULE:${rrule}\r\nEND:VEVENT\r\nEND:VCALENDAR`)[0]!.recurrenceRule as Rule;

describe("hasOccurrence", () => {
  it.each<[string, string, string[], string[]]>([
    ["FREQ=DAILY;COUNT=10", "1997-09-02", ["1997-09-02", "1997-09-11"], ["1997-09-12", "1997-09-01"]],
    ["FREQ=DAILY;UNTIL=19971224T000000Z", "1997-09-02", ["1997-12-23"], ["1997-12-24"]],
    ["FREQ=DAILY;INTERVAL=10;COUNT=5", "1997-09-02", ["1997-09-12", "1997-10-12"], ["1997-09-13", "1997-10-22"]],
    ["FREQ=DAILY;BYMONTHDAY=15,-1", "1998-01-15", ["1998-01-31", "1998-02-15", "1998-02-28"], ["1998-01-30", "1998-02-27"]],
    ["FREQ=DAILY;BYMONTH=1", "1998-01-01", ["1998-01-31", "1999-01-01"], ["1998-02-01"]],
    ["FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=MO,WE,FR;UNTIL=19971224T000000Z", "1997-09-01", ["1997-09-03", "1997-09-05", "1997-09-15", "1997-12-22"], ["1997-09-08", "1997-09-02", "1997-12-24"]],
    ["FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO", "1997-08-05", ["1997-08-10", "1997-08-19", "1997-08-24"], ["1997-08-17", "1997-08-31"]],
    ["FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU", "1997-08-05", ["1997-08-17", "1997-08-19", "1997-08-31"], ["1997-08-10", "1997-08-24"]],
    ["FREQ=MONTHLY;COUNT=10;BYDAY=1FR", "1997-09-05", ["1997-10-03", "1998-06-05"], ["1997-10-10", "1998-07-03"]],
    ["FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYDAY=1SU,-1SU", "1997-09-07", ["1997-09-28", "1997-11-02", "1997-11-30", "1998-05-31"], ["1997-10-05", "1998-07-05"]],
    ["FREQ=MONTHLY;COUNT=6;BYDAY=-2MO", "1997-09-22", ["1997-10-20", "1998-02-16"], ["1997-10-27"]],
    ["FREQ=MONTHLY;BYMONTHDAY=-3", "1997-09-28", ["1997-10-29", "1998-02-26"], ["1997-10-28"]],
    ["FREQ=MONTHLY", "1997-01-31", ["1997-03-31"], ["1997-02-28", "1997-03-03"]],
    ["FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13", "1998-02-13", ["1998-03-13", "1998-11-13"], ["1998-04-13", "1998-03-20"]],
    ["FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3", "1997-09-04", ["1997-10-07", "1997-11-06"], ["1997-10-02", "1997-12-04"]],
    ["FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2", "1997-09-29", ["1997-10-30", "1997-11-27"], ["1997-10-31"]],
    ["FREQ=YEARLY;COUNT=10;BYMONTH=6,7", "1997-06-10", ["1997-07-10", "2001-07-10"], ["1997-08-10", "2002-06-10"]],
    ["FREQ=YEARLY;BYDAY=20MO", "1997-05-19", ["1998-05-18", "1999-05-17"], ["1998-05-25"]],
    ["FREQ=YEARLY;BYDAY=TH;BYMONTH=6,7,8", "1997-06-05", ["1997-08-28", "1998-06-04"], ["1997-09-04"]],
    ["FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8", "1996-11-05", ["2000-11-07", "2004-11-02"], ["1998-11-03", "2000-11-14"]],
    ["FREQ=YEARLY", "1996-02-29", ["2000-02-29"], ["1997-03-01", "1997-02-28"]],
  ])("%s", (rrule, start, has, hasnt) => {
    const at = (day: string) => hasOccurrence(ruleOf(rrule), `${start}T09:00:00`, `${day}T09:00:00`);
    expect(has.filter((d) => !at(d))).toEqual([]);
    expect(hasnt.filter(at)).toEqual([]);
  });

  it("wants the time of the series, and says no to rules it doesn't know", () => {
    expect(hasOccurrence(ruleOf("FREQ=DAILY"), "1997-09-02T09:00:00", "1997-09-03T10:00:00")).toBe(false);
    for (const rrule of ["FREQ=YEARLY;BYYEARDAY=100", "FREQ=HOURLY", "FREQ=DAILY;BYHOUR=9,10", "FREQ=YEARLY;BYWEEKNO=20"]) {
      expect(hasOccurrence(ruleOf(rrule), "1997-09-02T09:00:00", "1998-05-11T09:00:00")).toBe(false);
    }
  });

  it("answers at once for a rule made to take long", () => {
    const days = Array.from({ length: 62 }, (_, i) => `${(i % 31) + 1}MO`).join();
    const t = performance.now();
    for (const rrule of [`FREQ=YEARLY;COUNT=99999999;BYDAY=${days}`, "FREQ=DAILY;COUNT=99999999;BYMONTHDAY=31;BYMONTH=2", `FREQ=MONTHLY;BYMONTHDAY=${"31,".repeat(100_000)}1`]) {
      for (const end of ["2196-12-31", "9999-12-31"]) hasOccurrence(ruleOf(rrule), "1997-01-01T09:00:00", `${end}T09:00:00`);
    }
    expect(performance.now() - t).toBeLessThan(2000);
  });
});
