// Long conversions leave room for other requests, and short ones don't wait.

import { expect, it } from "vitest";
import { icalToEvents, icalToEventsInSlices, eventToIcalInSlices } from "../../src/caldav/ical.js";
import { finish, inSlices, inTurn, TookTooLong, type Steps } from "../../src/util/slices.js";

const busy = (ms: number) => {
  for (const until = performance.now() + ms; performance.now() < until; );
};
function* work(steps: number, ms: number, onStep = () => {}): Steps<number> {
  for (let i = 0; i < steps; i++) {
    busy(ms);
    onStep();
    yield;
  }
  return steps;
}

/** Turns of the event loop while `run` is under way. */
async function turnsDuring(run: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let on = true;
  const count = () => {
    turns++;
    if (on) setImmediate(count);
  };
  setImmediate(count);
  await run();
  on = false;
  return turns;
}

it("lets the event loop turn while a long conversion runs, and gives the same result", async () => {
  expect(await turnsDuring(async () => expect(await inSlices(work(100, 2))).toBe(100))).toBeGreaterThan(8);
  expect(finish(work(3, 0))).toBe(3);
});

it("finishes short conversions one after the other without waiting", async () => {
  await new Promise((r) => setImmediate(r));
  const turns = await turnsDuring(async () => {
    for (let i = 0; i < 20; i++) await inSlices(work(1, 0));
  });
  expect(turns).toBeLessThanOrEqual(1);
});

it("takes turns between conversions", async () => {
  const order: string[] = [];
  await Promise.all(["a", "b"].map((name) => inSlices(work(30, 4, () => order.push(name)))));
  // Neither is done before the other has begun.
  expect(order.indexOf("b")).toBeLessThan(order.lastIndexOf("a"));
  expect(order.indexOf("a")).toBeLessThan(order.lastIndexOf("b"));
});

it("reads a large calendar in slices, with the time zones of another file read meanwhile", async () => {
  const day = (i: number) => new Date(Date.UTC(1990, 0, 1, i)).toISOString().replace(/[-:]|\.\d+Z/g, "");
  const file = (lines: string[]) => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:1", "DTSTART;TZID=America/New_York:19900101T000000", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const large = file([`EXDATE;TZID=Europe/Berlin:${Array.from({ length: 20_000 }, (_, i) => day(i)).join(",")}`]);
  const unknown = file(Array.from({ length: 5000 }, (_, i) => `EXDATE;TZID=Nowhere/Zone${i}:${day(i)}`));
  const other = file(["SUMMARY:x"]).replace("America/New_York", "Pacific/Pitcairn");
  let read: unknown[] = [];
  const turns = await turnsDuring(async () => {
    read = await Promise.all([icalToEventsInSlices(unknown), icalToEventsInSlices(large), icalToEventsInSlices(other)]);
  });
  expect(turns).toBeGreaterThan(10);
  expect(read).toEqual([unknown, large, other].map(icalToEvents));
  expect((read[2] as { timeZone: string }[])[0]!.timeZone).toBe("Pacific/Pitcairn");
});

it("refuses to write an event that would grow past what can be read back", async () => {
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 19);
  const event = {
    uid: "1", title: "x", start: "2026-01-01T00:00:00", timeZone: "Etc/UTC", duration: "PT1H", description: "x".repeat(50_000),
    recurrenceRule: { "@type": "RecurrenceRule", frequency: "daily" },
    recurrenceOverrides: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [day(i), { title: `Day ${i}` }])),
  };
  await expect(eventToIcalInSlices(event)).rejects.toMatchObject({ type: "tooLarge" });
});

it("ends work that takes too long, counting only its own time", async () => {
  await expect(inSlices(work(Infinity, 1), 30)).rejects.toBeInstanceOf(TookTooLong);
  // Others work for longer than that in between.
  const [n] = await Promise.all([inSlices(work(50, 1), 150), ...Array.from({ length: 6 }, () => inSlices(work(50, 2)))]);
  expect(n).toBe(50);
});

it("gives each of several single pieces its own turn", async () => {
  const pieces = Array.from({ length: 5 }, () => () => inTurn(() => busy(20)));
  expect(await turnsDuring(() => Promise.all(pieces.map((p) => p())))).toBeGreaterThanOrEqual(4);
});
