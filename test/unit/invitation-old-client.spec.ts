// The proxy and the webmail are updated on different days. Webmail releases
// up to 1.26.1 don't know that a change of an event can be refused because
// nobody can be told of it: apart from the event editor they show a general
// error and offer no way on. What they could save before the proxy sent
// invitations, they can still save.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { participantId } from "../../src/caldav/ical.js";
import { setPatience } from "../../src/smtp/submit.js";
import { connections, files, guest, idOf, keep, mails, ME, meeting, read, servers, set, stored, useInvitationHarness, withGuests } from "./invitation-harness.js";

useInvitationHarness();
beforeEach(() => {
  servers.oldClient = true;
});
afterEach(() => void vi.useRealTimers());

const BEN = "ben@corp.example";
const CARA = "cara@other.example";
const OLGA = "olga@other.example";
const calendarIds = { [Buffer.from("/cal/work/").toString("base64url")]: true };
const weekly = { recurrenceRule: { frequency: "weekly", count: 5 } };

// What webmail 1.26.1 sends.
/** The editor saves a new event. A series split in two sends its second half the same way. */
const create = (event: Record<string, unknown> = meeting([BEN, CARA]), asked = true) => set({ create: { "new-event": { ...event, calendarIds } } }, asked);
/** "Accept" for an invitation the user isn't named in. */
const addFromMail = (event: Record<string, unknown>) => set({ create: { "new-0": { ...event, calendarIds } } });
const update = (patch: Record<string, unknown>, asked = true) => set({ update: { [idOf("m1")]: patch } }, asked);
/** The editor saves an event that is there already. */
const edit = (more: Record<string, unknown>, asked = true) =>
  update({ title: "Planning", start: "2027-01-04T10:00:00", duration: "PT1H", timeZone: "Europe/Berlin", showWithoutTime: false, calendarIds, ...withGuests([BEN, CARA]), ...more }, asked);
const drag = (start = "2027-01-04T15:00:00") => update({ start, ...withGuests([BEN, CARA]) });
const remove = () => set({ destroy: [idOf("m1")] });

const invitation = (more = "") =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:m1", "DTSTAMP:20261201T080000Z", "SEQUENCE:3", "DTSTART:20270104T090000Z", "DTEND:20270104T100000Z", "SUMMARY:Review", more,
    `ORGANIZER:mailto:${OLGA}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`, "END:VEVENT", "END:VCALENDAR"].filter(Boolean).join("\r\n");
const answer = () => update({ [`participants/${participantId(ME)}/participationStatus`]: "accepted" });
const joined = () => {
  const event = meeting([BEN]);
  event.participants.o = { ...event.participants.o!, email: OLGA };
  return { ...event, participants: { ...event.participants, joined: guest(ME, { participationStatus: "accepted" }) } };
};

const UNREACHABLE = "the mail server for sending can't be reached";

describe("while the mail server can't be reached, an old webmail", () => {
  it("can choose in the editor to save a new event without invitations", async () => {
    servers.down = true;
    expect((await create()).notCreated).toEqual({ "new-event": { type: "forbidden", description: UNREACHABLE } });
    expect(files.size).toBe(0);
    servers.down = false;
    expect((await create(undefined, false)).created).toHaveProperty("new-event");
    expect(mails).toEqual([]);
  });

  it("can choose the same for an event that doesn't repeat", async () => {
    await create();
    servers.down = true;
    expect((await edit({ title: "Budget" })).notUpdated![idOf("m1")]).toEqual({ type: "forbidden", description: UNREACHABLE });
    expect(stored("m1")).toContain("SUMMARY:Planning");
    expect((await edit({ title: "Budget" }, false)).updated).toHaveProperty(idOf("m1"));
  });

  it("can move an event, and the guests hear of the next change", async () => {
    await create();
    servers.down = true;
    const { updated, notUpdated, notTold } = await drag();
    expect(updated).toHaveProperty(idOf("m1"));
    expect(notUpdated).toBeNull();
    expect(notTold).toEqual({ [idOf("m1")]: UNREACHABLE });
    expect(stored("m1")).toContain("T150000");
    servers.down = false;
    await drag("2027-01-04T16:00:00");
    expect(mails.map((m) => m.to)).toEqual([[BEN, CARA], [BEN, CARA]]);
    const { ics } = await read(mails[1]!);
    expect(ics).toContain("SEQUENCE:2");
    expect(ics).toContain("T160000");
  });

  it("can delete a meeting", async () => {
    await create();
    servers.down = true;
    expect(await remove()).toMatchObject({ destroyed: [idOf("m1")], notDestroyed: null });
    expect(files.size).toBe(0);
  });

  it("can answer an invitation, stored or still in its mail", async () => {
    servers.down = true;
    keep("m1", invitation());
    expect((await answer()).updated).toHaveProperty(idOf("m1"));
    expect(stored("m1")).toMatch(/PARTSTAT=ACCEPTED[^\r]*anna/);
    files.clear();
    expect((await addFromMail(joined())).created).toHaveProperty("new-0");
  });

  it("can change a series: all of it, one day, or from one day on", async () => {
    await create(meeting([BEN, CARA], weekly));
    servers.down = true;
    expect((await edit({ title: "Budget" })).updated).toHaveProperty(idOf("m1"));
    expect((await update({ "recurrenceOverrides/2027-01-11T10:00:00": { start: "2027-01-11T15:00:00" } })).updated).toHaveProperty(idOf("m1"));
    // The first of the two requests ends the series, the second creates the rest.
    expect((await update({ recurrenceRule: { frequency: "weekly", until: "2027-01-17T23:59:59" } })).updated).toHaveProperty(idOf("m1"));
    expect((await create(meeting([BEN, CARA], { ...weekly, uid: "m2", start: "2027-01-18T10:00:00" }))).created).toHaveProperty("new-event");
    // A minute later a new series is the editor's again.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    expect((await create(meeting([BEN, CARA], { ...weekly, uid: "m3", title: "Lunch" }))).notCreated).toHaveProperty("new-event");
  });

  it("isn't kept waiting for each of several messages", async () => {
    await create();
    servers.silent = true;
    setPatience(300);
    const before = connections.n;
    // An invitation for a new guest, an update and a cancellation.
    expect((await update({ start: "2027-01-04T15:00:00", ...withGuests([BEN, "dora@corp.example"]) })).updated).toHaveProperty(idOf("m1"));
    expect(connections.n).toBe(before + 1);
  });
});

it("a moved event reaches the guests whose address is right, and the others are named", async () => {
  await create();
  servers.refuse.set(BEN, "550 no such user");
  expect((await drag()).notTold![idOf("m1")]).toContain(BEN);
  expect(mails.map((m) => m.to)).toEqual([[BEN, CARA], [CARA]]);
  // Who never got an invitation gets no cancellation.
  servers.refuse.clear();
  servers.refuse.set("typo@corp.example", "550 no such user");
  await update(withGuests([BEN, CARA, "typo@corp.example", "dora@corp.example"]));
  servers.refuse.clear();
  await remove();
  expect(mails.at(-1)!.to).toEqual([BEN, CARA, "dora@corp.example"]);
});

it("a change nobody can be told of for another reason is saved too", async () => {
  // The calendar server doesn't say whether it sends invitations.
  await create();
  servers.dav = null;
  expect((await addFromMail({ ...joined(), uid: "m2" })).created).toHaveProperty("new-0");
  expect((await update({ start: "2027-01-04T15:00:00", ...withGuests([BEN, CARA, "dora@corp.example"]) })).updated).toHaveProperty(idOf("m1"));
  // Those the proxy invited are the proxy's to write to all the same.
  expect(mails.map((m) => m.to)).toEqual([[BEN, CARA], [BEN, CARA]]);
  // Somebody else's meeting, moved in one's own copy.
  servers.dav = "1, 2, 3, calendar-access";
  keep("m1", invitation());
  expect((await update({ start: "2027-01-04T15:00:00", participants: { ...meeting([BEN]).participants, x: guest(CARA) } })).updated).toHaveProperty(idOf("m1"));
});

it("sends a moved event once, when the answer to it was lost", async () => {
  await create();
  servers.putFails = 503;
  expect((await drag()).notUpdated).toHaveProperty(idOf("m1"));
  servers.putFails = null;
  expect((await drag()).updated).toHaveProperty(idOf("m1"));
  expect(mails).toHaveLength(2);
});

it("leaves the messages to a calendar server that sends them itself, whatever the mail server does", async () => {
  servers.dav = "1, 2, 3, calendar-access, calendar-auto-schedule";
  servers.down = true;
  expect((await create()).created).toHaveProperty("new-event");
  expect((await drag()).notTold).toBeUndefined();
  expect((await remove()).destroyed).toEqual([idOf("m1")]);
  expect(connections.n).toBe(0);
});
