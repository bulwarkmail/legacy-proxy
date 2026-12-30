// CalendarEvent/set with sendSchedulingMessages: who gets which mail when the
// calendar server doesn't send it, and that nobody gets one twice, from
// somebody else, or without the user knowing that it failed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { participantId } from "../../src/caldav/ical.js";
import { messagesToGuests } from "../../src/caldav/itip.js";
import { setPatience } from "../../src/smtp/submit.js";
import { remembered, wait, connections, ctx, deletes, files, filed, guest, idOf, keep, mails, ME, meeting, puts, read, said, servers, set, store, account, stored, useInvitationHarness, wereInvited, withGuests } from "./invitation-harness.js";

useInvitationHarness();

const BEN = "ben@corp.example";
const CARA = "cara@other.example";
const DORA = "dora@corp.example";
const create = (event: Record<string, unknown> = meeting([BEN, CARA])) => set({ create: { n: event } });
const update = (patch: Record<string, unknown>, asked = true) => set({ update: { [idOf("m1")]: patch } }, asked);
const refusal = { type: "forbidden", description: expect.any(String), reason: expect.any(Object) };

/** An invitation from Olga in ME's calendar. */
const invited = (more = "", partstat = "NEEDS-ACTION") =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:m1", "DTSTAMP:20261201T080000Z", "SEQUENCE:3", "DTSTART:20270104T090000Z", "DTEND:20270104T100000Z",
    "SUMMARY:Review", more, "ORGANIZER;CN=Olga:mailto:olga@other.example", `ATTENDEE;PARTSTAT=${partstat};RSVP=TRUE:mailto:${ME}`,
    `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${BEN}`, "END:VEVENT", "END:VCALENDAR"].filter(Boolean).join("\r\n");
const answer = (status: string, who = ME) => update({ [`participants/${participantId(who)}/participationStatus`]: status });

describe("a meeting the user organizes", () => {
  it("invites the guests once, from the user, and files the mail in Sent", async () => {
    expect((await create()).notCreated).toBeNull();
    expect(mails.map((m) => [m.from, m.to])).toEqual([[ME, [BEN, CARA]]]);
    const m = await read(mails[0]!);
    expect(m).toMatchObject({ subject: "Invitation: Planning", from: { address: ME }, to: [BEN, CARA] });
    expect(m.ics).toMatch(/^BEGIN:VCALENDAR\r\nPRODID:.*\r\nVERSION:2.0\r\nCALSCALE:GREGORIAN\r\nMETHOD:REQUEST\r\nBEGIN:VTIMEZONE/);
    expect(m.ics).toContain("DTSTART;TZID=Europe/Berlin:20270104T100000");
    expect(m.ics).toContain("SEQUENCE:0");
    expect(m.ics.match(/^ATTENDEE/gm)).toHaveLength(2);
    expect(m.ics).toContain(`\r\nORGANIZER:mailto:${ME}\r\n`);
    expect(m.text).toContain("Monday, 4 January 2027, 10:00 to 11:00 (Europe/Berlin)");
    expect(filed.map((f) => f.folder)).toEqual(["Sent"]);
  });

  it("stores that the server isn't the one who sends, and leaves that out of the mail", async () => {
    await create();
    expect(stored("m1")).toContain("SCHEDULE-AGENT=CLIENT");
    expect(stored("m1")).not.toContain("SCHEDULE-AGENT=SERVER");
    expect((await read(mails[0]!)).ics).not.toContain("SCHEDULE-AGENT");
  });

  it("sends nothing where the server says it schedules by itself", async () => {
    servers.dav = "1, 3, calendar-access, Calendar-Auto-Schedule";
    expect((await create()).created).toHaveProperty("n");
    await update({ start: "2027-01-05T10:00:00" });
    expect((await set({ destroy: [idOf("m1")] })).destroyed).toHaveLength(1);
    expect(mails).toEqual([]);
  });

  it("refuses to guess when the server doesn't say, and saves without messages", async () => {
    servers.dav = null;
    expect((await create()).notCreated).toEqual({ n: refusal });
    expect([mails.length, files.size]).toEqual([0, 0]);
    expect((await set({ create: { n: meeting([BEN]) } }, false)).created).toHaveProperty("n");
    expect(mails).toEqual([]);
  });

  it("tells all guests of a new time, and nobody of an alarm, a category or an answer", async () => {
    await create();
    await update({ alerts: { a: { trigger: { "@type": "OffsetTrigger", offset: "-PT15M" } } }, keywords: { private: true } });
    await update({ [`participants/${participantId(BEN)}/participationStatus`]: "accepted" });
    expect(mails).toHaveLength(1);
    await update({ start: "2027-01-04T14:00:00" });
    expect(mails.map((m) => m.to)).toEqual([[BEN, CARA], [BEN, CARA]]);
    const { ics, subject } = await read(mails[1]!);
    expect(subject).toBe("Updated invitation: Planning");
    expect(ics).toContain("DTSTART;TZID=Europe/Berlin:20270104T140000");
    expect(Number(/SEQUENCE:(\d+)/.exec(ics)![1])).toBeGreaterThan(0);
    expect(ics).not.toMatch(/VALARM|CATEGORIES/);
  });

  it("invites only an added guest and cancels only for a removed one", async () => {
    await create(meeting([BEN]));
    await update(withGuests([BEN, CARA]));
    await update(withGuests([CARA]));
    expect(mails.map((m) => m.to)).toEqual([[BEN], [CARA], [BEN]]);
    const { ics, subject } = await read(mails[2]!);
    expect(subject).toBe("Cancelled: Planning");
    expect(ics).toContain("METHOD:CANCEL");
    expect(ics).not.toContain(CARA);
    // The meeting goes on without them (RFC 5546 §3.2.5).
    expect(ics).not.toContain("STATUS:");
  });

  it("cancels a deleted meeting for everybody", async () => {
    await create();
    expect((await set({ destroy: [idOf("m1")] })).destroyed).toEqual([idOf("m1")]);
    const { ics } = await read(mails[1]!);
    expect(mails[1]!.to).toEqual([BEN, CARA]);
    expect(ics).toMatch(/METHOD:CANCEL[\s\S]*STATUS:CANCELLED/);
    expect(ics).toContain("SEQUENCE:1");
  });

  it("sends one changed day of a series as that day, and a deleted one as its cancellation", async () => {
    await create(meeting([BEN], { recurrenceRule: { frequency: "weekly", count: 5 } }));
    expect((await read(mails[0]!)).ics).toContain("RRULE:FREQ=WEEKLY;COUNT=5");
    await update({ "recurrenceOverrides/2027-01-11T10:00:00": { start: "2027-01-11T15:00:00", sequence: 0 } });
    const day = (await read(mails[1]!)).ics;
    expect(day.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(day).toContain("RECURRENCE-ID;TZID=Europe/Berlin:20270111T100000");
    expect(day).toContain("DTSTART;TZID=Europe/Berlin:20270111T150000");
    expect(day).toContain("SEQUENCE:1");
    expect(day).not.toContain("RRULE:FREQ=WEEKLY");
    await update({ "recurrenceOverrides/2027-01-18T10:00:00": { excluded: true } });
    const gone = (await read(mails[2]!)).ics;
    expect(gone).toMatch(/METHOD:CANCEL[\s\S]*RECURRENCE-ID;TZID=Europe\/Berlin:20270118T100000[\s\S]*STATUS:CANCELLED/);
  });

  it("sends a whole day as a date", async () => {
    await create(meeting([BEN], { start: "2027-01-04T00:00:00", timeZone: null, showWithoutTime: true, duration: "P2D" }));
    const { ics, text } = await read(mails[0]!);
    expect(ics).toContain("DTSTART;VALUE=DATE:20270104\r\nDTEND;VALUE=DATE:20270106");
    expect(text).toContain("Monday, 4 January 2027 to Tuesday, 5 January 2027");
  });
});

describe("only as the signed-in person", () => {
  it("invites nobody to a meeting somebody else organizes", async () => {
    const event = meeting([BEN]);
    event.participants.o = { ...event.participants.o!, email: "boss@corp.example" };
    expect((await create(event)).notCreated).toEqual({ n: refusal });
    keep("m1", invited());
    expect((await update({ [`participants/x`]: guest(CARA) })).notUpdated).toEqual({ [idOf("m1")]: refusal });
    expect(mails).toEqual([]);
  });

  it("doesn't take over a meeting by naming oneself its organizer", async () => {
    keep("m1", invited());
    expect((await update(withGuests([BEN]))).notUpdated).toEqual({ [idOf("m1")]: refusal });
    expect(mails).toEqual([]);
  });

  it("lets nothing in the event choose the sender, a header or another recipient", async () => {
    const event = meeting([BEN], { title: "Hi\r\nBcc: eve@evil.example\r\n\r\nbody" });
    Object.assign(event.participants.o!, { sentBy: "eve@evil.example", name: "Anna\r\nReply-To: eve@evil.example" });
    Object.assign(event.participants.g0!, { name: 'Ben"\r\nCc: eve@evil.example' });
    await create(event);
    expect(mails.map((m) => [m.from, m.to])).toEqual([[ME, [BEN]]]);
    const head = mails[0]!.raw.split("\r\n\r\n")[0]!;
    expect(head).not.toMatch(/^(Bcc|Cc|Reply-To|Sender):/im);
    const { ics } = await read(mails[0]!);
    expect(ics).not.toContain("SENT-BY");
    expect(ics.match(/^ATTENDEE/gm)).toHaveLength(1);

    for (const email of [`${BEN}\r\nRCPT TO:<eve@evil.example>`, `${BEN}, eve@evil.example`, `<eve@evil.example>`]) {
      expect((await create(meeting([], { uid: "m2", participants: { ...event.participants, g0: guest(email) } }))).notCreated).toEqual({ n: refusal });
    }
    expect(mails).toHaveLength(1);
  });

  it("answers the organizer for the user only", async () => {
    keep("m1", invited());
    expect((await answer("declined", BEN)).notUpdated).toEqual({ [idOf("m1")]: refusal });
    expect((await answer("accepted")).updated).toHaveProperty(idOf("m1"));
    expect(mails.map((m) => [m.from, m.to])).toEqual([[ME, ["olga@other.example"]]]);
    const { ics, subject } = await read(mails[0]!);
    expect(subject).toBe("Accepted: Review");
    expect(ics).toContain("METHOD:REPLY");
    expect(ics.match(/^ATTENDEE.*/gm)).toEqual([`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`]);
    expect(ics).toContain("SEQUENCE:3");
    expect(stored("m1")).toMatch(/ORGANIZER;[^\r]*SCHEDULE-AGENT=CLIENT/);
  });

  it("answers when a forwarded invitation is added with the user in it", async () => {
    const event = meeting([BEN], { sequence: 2 });
    event.participants.o = { ...event.participants.o!, email: "olga@other.example" };
    Object.assign(event.participants, { joined: guest(ME, { participationStatus: "tentative" }) });
    expect((await create(event)).created).toHaveProperty("n");
    expect(mails.map((m) => m.to)).toEqual([["olga@other.example"]]);
    expect((await read(mails[0]!)).ics).toMatch(/METHOD:REPLY[\s\S]*SEQUENCE:2[\s\S]*PARTSTAT=TENTATIVE/);
  });

  it("answers one day of a series, and declines when an accepted copy is deleted", async () => {
    keep("m1", invited("RRULE:FREQ=WEEKLY;COUNT=3", "ACCEPTED"));
    const people = { [participantId("olga@other.example")]: { ...guest("olga@other.example"), roles: { owner: true } }, [participantId(ME)]: guest(ME, { participationStatus: "declined" }), [participantId(BEN)]: guest(BEN, { participationStatus: "accepted" }) };
    await update({ "recurrenceOverrides/2027-01-11T09:00:00": { participants: people } });
    expect((await read(mails[0]!)).ics).toMatch(/METHOD:REPLY[\s\S]*RECURRENCE-ID:20270111T090000Z[\s\S]*PARTSTAT=DECLINED/);
    await set({ destroy: [idOf("m1")] });
    expect(mails).toHaveLength(2);
    const { ics } = await read(mails[1]!);
    expect(ics).toContain("PARTSTAT=DECLINED");
    expect(ics).not.toContain("RECURRENCE-ID");
  });

  it("leaves the organizer's version number alone when a guest changes their copy", async () => {
    keep("m1", invited());
    await update({ alerts: { a: { trigger: { "@type": "OffsetTrigger", offset: "-PT15M" } } } });
    expect(stored("m1")).toMatch(/DTSTAMP:20261201T080000Z[\s\S]*SEQUENCE:3/);
    expect(mails).toEqual([]);
  });
});

describe("a mail that can't be sent", () => {
  it("reaches nobody when one guest is refused, and says who", async () => {
    servers.refuse.set(CARA, "550 5.1.1 no such user");
    const { notCreated } = await create();
    expect(notCreated!.n).toMatchObject({ type: "forbidden", description: expect.stringContaining(`${CARA} (550 5.1.1 no such user)`) });
    expect([mails.length, files.size, filed.length]).toEqual([0, 0, 0]);
  });

  it("says that the mail server can't be reached, without its address", async () => {
    servers.down = true;
    expect((await create()).notCreated!.n).toEqual({ type: "forbidden", description: "the mail server for sending can't be reached", reason: { code: "unreachable", emails: expect.any(Array) } });
    // Nothing went out, so the next try sends.
    servers.down = false;
    expect((await create()).created).toHaveProperty("n");
    expect(mails).toHaveLength(1);
  });

  it("doesn't keep a meeting because a guest who doesn't exist can't be told", async () => {
    await create();
    servers.refuse.set(CARA, "550 5.1.1 no such user");
    expect((await set({ destroy: [idOf("m1")] })).destroyed).toHaveLength(1);
    expect(mails[1]!.to).toEqual([BEN]);
  });

  it.each<[string, () => void, string, number]>([
    ["refuses a guest for good, without a code", () => servers.refuse.set(CARA, "550 Unrouteable address"), "cara@other.example (550 Unrouteable address)", 1],
    ["refuses a guest for now", () => servers.refuse.set(CARA, "451 4.7.1 try later"), "try later", 1],
    ["refuses the only guest left", () => [BEN, CARA].forEach((who) => servers.refuse.set(who, "451 4.7.1 try later")), "try later", 0],
  ])("lets the organizer delete the meeting when it %s, and says who missed it", async (_what, breaks, why, sent) => {
    await create();
    mails.length = 0;
    breaks();
    const res = await set({ destroy: [idOf("m1")] });
    expect(res.destroyed).toHaveLength(1);
    expect(said(res.notTold?.[idOf("m1")])).toContain(why);
    expect(mails).toHaveLength(sent);
  });

  it("keeps the meeting while the mail server can't be reached, as nobody could cancel it afterwards", async () => {
    await create();
    servers.down = true;
    expect((await set({ destroy: [idOf("m1")] })).notDestroyed).toEqual({ [idOf("m1")]: { type: "forbidden", description: "the mail server for sending can't be reached", reason: { code: "unreachable", emails: expect.any(Array) } } });
    expect(files.size).toBe(1);
    expect((await set({ destroy: [idOf("m1")] }, false)).destroyed).toHaveLength(1);
  });

  it.each<[string, () => void]>([
    ["as it greets", () => (servers.greeting = "421 4.3.2 too busy")],
    ["at the sender", () => (servers.takesSender = "451 4.7.1 try later")],
    ["when it has the message", () => (servers.rejects = "452 4.3.1 no space")],
  ])("keeps the meeting too while the mail server puts it off (%s), and cancels it later", async (_what, breaks) => {
    await create();
    mails.length = 0;
    breaks();
    const { notDestroyed } = await set({ destroy: [idOf("m1")] });
    expect(notDestroyed![idOf("m1")]).toEqual({ type: "forbidden", description: expect.stringMatching(/takes no mail now \(4\d\d /), reason: { code: "unreachable", emails: [BEN, CARA] } });
    expect(files.size).toBe(1);
    Object.assign(servers, { greeting: "220 test ESMTP", takesSender: "250 ok", rejects: null });
    expect(await set({ destroy: [idOf("m1")] })).toMatchObject({ destroyed: [idOf("m1")] });
    expect(mails.map((m) => m.to)).toEqual([[BEN, CARA]]);
  });

  it("deletes the meeting when the mail server refuses the message for good", async () => {
    await create();
    servers.takesSender = "550 5.7.1 not you";
    const res = await set({ destroy: [idOf("m1")] });
    expect(res.destroyed).toHaveLength(1);
    expect(res.notTold![idOf("m1")]).toEqual([{ code: "messageRefused", emails: [BEN, CARA], description: expect.any(String) }]);
  });

  it("doesn't ask to send again what a deleted meeting can't", async () => {
    await create();
    servers.hangUp = true;
    const [reason] = (await set({ destroy: [idOf("m1")] })).notTold![idOf("m1")]!;
    expect(reason).toEqual({ code: "uncertain", emails: [BEN, CARA], description: `the mail server didn't confirm that it took the message to ${BEN}, ${CARA}, so they may not have got it` });
  });

  it("lets a guest be removed whom the server refuses for good, not one it refuses for now", async () => {
    await create();
    servers.refuse.set(CARA, "451 4.7.1 try later");
    expect((await update(withGuests([BEN]))).notUpdated).toEqual({ [idOf("m1")]: refusal });
    servers.refuse.set(CARA, "550 Unrouteable address");
    const res = await update(withGuests([BEN]));
    expect(res.updated).toHaveProperty(idOf("m1"));
    expect(said(res.notTold?.[idOf("m1")])).toContain(CARA);
  });

  it("doesn't claim that a message went out when the server took it for nobody", async () => {
    await create(meeting([BEN]));
    servers.refuse.set(BEN, "550 Unrouteable address");
    servers.putFails = 503;
    expect((await update(withGuests([]))).notUpdated![idOf("m1")]!.description).not.toContain("went out");
    servers.putFails = null;
    expect(said((await update(withGuests([]))).notTold![idOf("m1")])).toContain(BEN);
  });

  it("says so for an answer, which stays as it was", async () => {
    keep("m1", invited());
    servers.refuse.set("olga@other.example", "554 5.7.1 rejected");
    expect((await answer("accepted")).notUpdated).toEqual({ [idOf("m1")]: refusal });
    expect(stored("m1")).toContain("PARTSTAT=NEEDS-ACTION");
  });
});

describe("never twice", () => {
  it("only saves when an earlier try sent the mail but couldn't save", async () => {
    servers.putFails = 507;
    expect((await create()).notCreated!.n!.description).toContain("went out");
    servers.putFails = null;
    // The webmail gives the event another UID when it is saved again.
    const again = await create(meeting([BEN, CARA], { uid: "m2" }));
    expect(again.created).toEqual({ n: { id: idOf("m1"), uid: "m1" } });
    expect(mails).toHaveLength(1);

    servers.putFails = 507;
    await update({ start: "2027-01-04T14:00:00" });
    servers.putFails = null;
    await update({ start: "2027-01-04T14:00:00" });
    expect(mails).toHaveLength(2);
    expect(stored("m1")).toContain("20270104T140000");
  });

  it("only saves then too when the change adds a guest", async () => {
    await create(meeting([BEN]));
    const change = { title: "Another title", ...withGuests([BEN, CARA]) };
    servers.putFails = 507;
    await update(change);
    const sent = mails.length;
    servers.putFails = null;
    expect((await update(change)).updated).toHaveProperty(idOf("m1"));
    expect(mails).toHaveLength(sent);
  });

  it("doesn't invite again when the answer to a saved event was lost, and does for one made after it was deleted", async () => {
    await create();
    expect((await create(meeting([BEN, CARA], { uid: "m2" }))).created).toEqual({ n: { id: idOf("m1"), uid: "m1" } });
    expect([mails.length, files.size]).toEqual([1, 1]);
    await set({ destroy: [idOf("m1")] });
    expect((await create(meeting([BEN, CARA], { uid: "m3" }))).created).toHaveProperty("n.uid", "m3");
    expect(mails).toHaveLength(3);
  });

  it("forgets a message with the one that went to those it hadn't reached", () => {
    for (const key of ["k", "rest k", "other"]) store.claimInvitationMail(account.id, key, { uid: "m1", messageId: key, method: "REQUEST", sequence: 1, at: 1 }, 0);
    store.dropInvitationMail(account.id, "k");
    expect(["k", "rest k", "other"].map((key) => store.invitationMail(account.id, key)?.messageId)).toEqual([undefined, undefined, "other"]);
  });

  // Both guests come off the series and stay on one day: a cancellation, then an invitation to that day.
  it.each<[string, () => void, string[][]]>([
    ["reach one of them", () => Object.assign(servers, { refuse: new Map([[CARA, "550 5.1.1 no such user"]]), refusals: 1 }), [[DORA], [CARA, DORA], [CARA], [CARA, DORA]]],
    ["reach nobody for certain", () => Object.assign(servers, { oldClient: true, hangUp: true, hangUps: 1 }), [[CARA, DORA], [CARA, DORA], [CARA, DORA], [CARA, DORA]]],
  ])("sends the days somebody keeps behind the cancellation of the series, when that didn't %s at first", async (_what, breaks, to) => {
    const day = "2027-01-05T10:00:00";
    const recurrenceOverrides = { [day]: { title: "Review", start: day, ...withGuests([BEN, CARA, DORA]) } };
    const change = { ...withGuests([BEN]), recurrenceOverrides };
    await create(meeting([BEN, CARA, DORA], { recurrenceRule: { frequency: "daily", count: 3 }, recurrenceOverrides }));
    mails.length = 0;
    breaks();
    servers.putFails = 503;
    await update(change);
    // Tried again once it may be, and once more: then everybody has everything.
    for (let i = 0; i < 2; i++) {
      wait(16 * 60_000);
      await update(change);
    }
    servers.putFails = null;
    expect((await update(change)).updated).toHaveProperty(idOf("m1"));
    expect(mails.map((m) => m.to)).toEqual(to);
    expect(await Promise.all(mails.map(async (m) => /METHOD:(\w+)/.exec((await read(m)).ics)![1]))).toEqual(["CANCEL", "REQUEST", "CANCEL", "REQUEST"]);
  });

  it("tells of a change made in two tabs at once a single time", async () => {
    await create();
    await Promise.all([update({ title: "Budget" }), update({ title: "Budget" })]);
    expect(mails).toHaveLength(2);
  });

  it("doesn't send again while it isn't known whether the server took the mail", async () => {
    servers.hangUp = true;
    expect((await create()).notCreated!.n).toMatchObject({ type: "forbidden", description: expect.stringContaining("may have gone out") });
    servers.hangUp = false;
    expect((await create(meeting([BEN, CARA], { uid: "m2" }))).notCreated!.n).toEqual(refusal);
    expect(mails).toHaveLength(1);
    // Later the user may, and it is the same mail to the guests' programs.
    store.db.exec("UPDATE invitation_mail SET at = at - 1000000");
    expect((await create(meeting([BEN, CARA], { uid: "m2" }))).created).toHaveProperty("n.uid", "m1");
    const ids = mails.map((m) => /^Message-ID: (.*)$/im.exec(m.raw)![1]);
    expect(ids).toEqual([ids[0], ids[0]]);
  });

  it("sends an answer again after another one", async () => {
    keep("m1", invited());
    for (const s of ["accepted", "accepted", "declined", "accepted"]) await answer(s);
    expect(await Promise.all(mails.map(async (m) => (await read(m)).subject))).toEqual(["Accepted: Review", "Declined: Review", "Accepted: Review"]);
  });
});

it("sends nothing without being asked to", async () => {
  await set({ create: { n: meeting([BEN]) } }, false);
  await update({ start: "2027-01-05T10:00:00" }, false);
  await set({ destroy: [idOf("m1")] }, false);
  expect(mails).toEqual([]);
  expect(puts).toHaveLength(2);
});

describe("a guest who takes the meeting out of their calendar", () => {
  const remove = () => set({ destroy: [idOf("m1")] });
  const olga = "olga@other.example";

  it.each<[string, () => void]>([
    ["the organizer doesn't exist", () => servers.refuse.set(olga, "550 5.1.1 no such user")],
    ["the mail server refuses it for now", () => servers.refuse.set(olga, "451 4.7.1 try later")],
    ["the mail server can't be reached", () => (servers.down = true)],
    ["there is no mail server for sending", () => (servers.noSmtp = true)],
    ["the calendar server doesn't say who sends", () => (servers.dav = null)],
    ["the organizer has no email address", () => keep("m1", invited("", "ACCEPTED").replace(`mailto:${olga}`, "urn:uuid:4711"))],
  ])("can do so when %s, and is told", async (_why, set) => {
    keep("m1", invited("", "ACCEPTED"));
    set();
    const res = await remove();
    expect(res.destroyed).toEqual([idOf("m1")]);
    expect(res).toHaveProperty(["notTold", idOf("m1")], expect.any(Array));
    expect([mails.length, files.size]).toEqual([0, 0]);
  });

  it("can do so for one day", async () => {
    keep("m1", invited("RRULE:FREQ=WEEKLY;COUNT=3", "ACCEPTED"));
    servers.refuse.set(olga, "550 5.1.1 no such user");
    expect((await update({ "recurrenceOverrides/2027-01-11T09:00:00": { excluded: true } })).updated).toHaveProperty(idOf("m1"));
    expect(stored("m1")).toContain("EXDATE:20270111T090000Z");
  });

  it("declines nothing for a meeting that is over", async () => {
    const past = invited("RRULE:FREQ=DAILY;COUNT=3", "ACCEPTED").replaceAll("202701", "202001");
    keep("m1", past);
    expect(await remove()).not.toHaveProperty("notTold");
    expect(mails).toEqual([]);
    // Without an end it goes on.
    keep("m1", past.replace(";COUNT=3", ""));
    await remove();
    expect(mails).toHaveLength(1);
  });
});

describe("a calendar server that sends by itself", () => {
  it("leaves those to the proxy who are stored as its own, and only those", async () => {
    // Moved here from a server without scheduling; Cara was added since.
    await create();
    servers.dav = "1, calendar-access, calendar-auto-schedule";
    keep("m1", files.get("/cal/work/m1.ics")!.data.replace(/SCHEDULE-AGENT=CLIENT(?=[^:]*:mailto:cara)/, "SCHEDULE-AGENT=SERVER"));
    mails.length = 0;
    // The webmail writes "server" for everybody.
    await update({ start: "2027-01-04T14:00:00", ...withGuests([BEN, CARA]) });
    expect(mails.map((m) => m.to)).toEqual([[BEN]]);
    expect(stored("m1")).toMatch(/SCHEDULE-AGENT=CLIENT[^\r]*:mailto:ben/);
    expect(stored("m1")).not.toMatch(/SCHEDULE-AGENT=CLIENT[^\r]*:mailto:cara/);
    await set({ destroy: [idOf("m1")] });
    expect(mails.map((m) => m.to)).toEqual([[BEN], [BEN]]);

    keep("m1", invited().replace("ORGANIZER;", "ORGANIZER;SCHEDULE-AGENT=CLIENT;"));
    await answer("accepted");
    keep("m1", invited());
    await answer("accepted");
    expect(mails.slice(2).map((m) => m.to)).toEqual([["olga@other.example"]]);
  });

  it("isn't one that only speaks of a schedule", async () => {
    servers.dav = "1, calendar-access, calendar-schedule";
    await create();
    expect(mails).toHaveLength(1);
  });

  it("is left alone when the operator says so, though it doesn't announce it", async () => {
    servers.sender = "server";
    await create();
    await update({ start: "2027-01-04T14:00:00" });
    expect(mails).toEqual([]);
    expect(stored("m1")).not.toContain("SCHEDULE-AGENT=CLIENT");
  });

  it("is told to be silent for new guests when the operator wants the proxy to send", async () => {
    Object.assign(servers, { sender: "proxy", dav: "1, calendar-access, calendar-auto-schedule" });
    await create();
    expect(mails).toHaveLength(1);
    expect(stored("m1")!.match(/SCHEDULE-AGENT=CLIENT/g)).toHaveLength(2);
    // Stored by the server's own rules before: it cancels that guest itself when they are renamed to CLIENT.
    keep("m1", files.get("/cal/work/m1.ics")!.data.replaceAll("SCHEDULE-AGENT=CLIENT", "SCHEDULE-AGENT=SERVER"));
    await update({ start: "2027-01-04T14:00:00" });
    expect(mails).toHaveLength(1);
    // Nothing said is no obstacle then.
    servers.dav = null;
    expect((await create(meeting([BEN], { uid: "m2" }))).created).toHaveProperty("n");
    expect(mails).toHaveLength(2);
  });
});

describe("an invitation saved without sending", () => {
  it("keeps the meeting the guests may have, after a try that wasn't confirmed", async () => {
    servers.hangUp = true;
    await create();
    expect((await set({ create: { n: meeting([BEN, CARA], { uid: "m2" }) } }, false)).created).toHaveProperty("n.uid", "m1");
    expect(mails).toHaveLength(1);
    // That was it: the next one like it is another meeting.
    expect((await set({ create: { n: meeting([BEN, CARA], { uid: "m3" }) } }, false)).created).toHaveProperty("n.uid", "m3");
  });

  it("does so when only some were told, who are named", async () => {
    const event = meeting([BEN], { recurrenceRule: { frequency: "weekly", count: 5 } });
    const day = { "2027-01-11T10:00:00": { participants: { ...event.participants, x: guest(CARA) } } };
    servers.refuse.set(CARA, "550 5.7.1 rejected");
    const first = await create({ ...event, recurrenceOverrides: day });
    expect(first.notCreated!.n!.description).toMatch(/cara.*; ben@corp\.example already got the message$/);
    expect((await set({ create: { n: { ...event, uid: "m2", recurrenceOverrides: day } } }, false)).created).toHaveProperty("n.uid", "m1");
  });
});

describe("what guests hear of a change", () => {
  const DAY = "2027-01-11T10:00:00";
  const series = (more: Record<string, unknown> = {}) => meeting([BEN], { recurrenceRule: { frequency: "weekly", count: 5 }, ...more });
  const with_ = (...guests: string[]) => ({ participants: { o: meeting([]).participants.o, ...Object.fromEntries(guests.map((g) => [participantId(g), guest(g)])) } });

  it("nothing, when the length is written another way or an added day gets an alarm", async () => {
    await create(meeting([BEN]));
    keep("m1", files.get("/cal/work/m1.ics")!.data.replace(/DTEND.*\r\n/, "DURATION:PT60M\r\nRDATE;TZID=Europe/Berlin:20270120T100000\r\n"));
    await update({ duration: "PT1H" });
    await update({ "recurrenceOverrides/2027-01-20T10:00:00/alerts": { a: { trigger: { "@type": "OffsetTrigger", offset: "-PT5M" } } } });
    expect(stored("m1")).toContain("TRIGGER:-PT5M");
    expect(mails).toHaveLength(1);
    await update({ "recurrenceOverrides/2027-01-21T10:00:00": {} });
    expect(mails).toHaveLength(2);
  });

  it("each about the days they come on", async () => {
    await create(series({ recurrenceOverrides: { [DAY]: with_(CARA) } }));
    const [toBen, toCara] = await Promise.all(mails.map(read));
    expect(mails.map((m) => m.to)).toEqual([[BEN], [CARA]]);
    expect(toBen!.ics).toMatch(/RRULE[\s\S]*EXDATE;TZID=Europe\/Berlin:20270111T100000/);
    expect(toBen!.ics).not.toContain(CARA);
    expect(toCara!.ics).toContain("RECURRENCE-ID;TZID=Europe/Berlin:20270111T100000");
    expect(toCara!.ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
  });

  it("invitations before cancellations, but for somebody who stays on single days", async () => {
    await create(series());
    mails.length = 0;
    await update({ ...with_(CARA), [`recurrenceOverrides/${DAY}`]: with_(BEN, CARA) });
    const got = await Promise.all(mails.map(async (m) => [m.to[0], /METHOD:(\w+)/.exec((await read(m)).ics)![1]]));
    expect(got).toEqual([[CARA, "REQUEST"], [BEN, "CANCEL"], [BEN, "REQUEST"]]);
    // Still a guest on that day, who hears when it is off.
    mails.length = 0;
    expect(await set({ destroy: [idOf("m1")] })).not.toHaveProperty("notTold");
    expect(mails.flatMap((m) => m.to).sort()).toEqual([BEN, CARA]);
  });

  it("nothing at all, when there are too many guests or too many different messages", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `g${i}@corp.example`);
    expect((await create(meeting(many(1001)))).notCreated!.n!.description).toContain("more than 1000 guests");
    const guests = many(60);
    const days = Object.fromEntries(guests.map((g, i) => [new Date(Date.UTC(2027, 0, 5 + i, 10)).toISOString().slice(0, 19), with_(...guests.filter((x) => x !== g))]));
    const event = { ...meeting([]), ...with_(...guests), recurrenceRule: { frequency: "daily", count: 100 }, recurrenceOverrides: days };
    expect((await create(event)).notCreated!.n!.description).toContain("more than 50 different messages");
    expect(mails).toEqual([]);
  });

  it("nothing at all, when working it out or writing it would take too long", () => {
    const person = (email: string) => guest(email);
    const list = (n: number, from = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${from + i}`, person(`g${from + i}@corp.example`)]));
    const day = (i: number) => new Date(Date.UTC(2027, 0, 5 + i, 10)).toISOString().slice(0, 19);
    const plan = (guests: number, days: number, dayList: (i: number) => object, ics = "") => {
      const { o } = meeting([]).participants;
      const event = {
        ...meeting([]), participants: { o, ...list(guests) }, recurrenceRule: { frequency: "daily" },
        recurrenceOverrides: Object.fromEntries(Array.from({ length: days }, (_, i) => [day(i), { participants: { o, ...dayList(i) } }])),
      };
      return () => messagesToGuests(null, { event, ics }, ME, 0, { ours: () => true, invited: () => true });
    };
    // Guests times days, then guests of all days times messages, then the text times messages.
    expect(plan(1000, 1001, () => list(1))).toThrow("too many guests and changed days");
    const butOne = (i: number) => Object.fromEntries(Object.entries(list(90)).filter((_, k) => k % 45 !== i % 45));
    expect(plan(90, 45, butOne)).toThrow("too large");
    expect(plan(90, 10, butOne)().messages).toHaveLength(11);
    expect(plan(90, 10, butOne, "x".repeat(14_000_000))).toThrow("too large");
  });

  it("nothing of a meeting that is over, unless it is moved ahead", async () => {
    const over = [{ code: "over", description: "the meeting is over, so nobody was written to" }];
    expect(await create(meeting([BEN], { start: "2020-01-04T10:00:00" }))).toMatchObject({ created: { n: {} }, notTold: { n: over } });
    expect(await update({ title: "Notes" })).toMatchObject({ notTold: { [idOf("m1")]: over } });
    expect(await update({ alerts: null })).not.toHaveProperty("notTold");
    expect(mails).toEqual([]);
    await update({ start: "2027-01-04T10:00:00" });
    expect(mails).toHaveLength(1);
  });
});

describe("a cancellation", () => {
  it("goes to nobody who was never invited from here, whatever an imported file says", async () => {
    const event = meeting([BEN, CARA]);
    Object.assign(event.participants.g0!, { participationStatus: "accepted", scheduleAgent: "client" });
    await set({ create: { n: event } }, false);
    const res = await set({ destroy: [idOf("m1")] });
    expect(res.destroyed).toHaveLength(1);
    expect(said(res.notTold?.[idOf("m1")])).toContain(BEN);
    expect(mails).toEqual([]);
  });

  it("skips a room without an email address", async () => {
    keep("m1", invited().replaceAll("olga@other.example", ME).replace(/ATTENDEE[^\r]*anna[^\r]*/, "ATTENDEE;CUTYPE=ROOM:urn:uuid:room"));
    wereInvited("m1", BEN, "urn:uuid:room");
    expect((await set({ destroy: [idOf("m1")] })).destroyed).toHaveLength(1);
    expect(mails.map((m) => m.to)).toEqual([[BEN]]);
  });

  it("names the day when the calendar holds only that one", async () => {
    keep("m1", invited("RECURRENCE-ID:20270104T090000Z").replaceAll("olga@other.example", ME).replace(/ATTENDEE[^\r]*anna[^\r]*\r\n/, ""));
    wereInvited("m1", BEN);
    await set({ destroy: [idOf("m1")] });
    expect((await read(mails[0]!)).ics).toMatch(/BEGIN:VEVENT[\s\S]*RECURRENCE-ID:20270104T090000Z[\s\S]*STATUS:CANCELLED/);
  });

  it("is followed by a higher version when the event is made again under its UID", async () => {
    await create();
    await set({ destroy: [idOf("m1")] });
    await create();
    const sequences = await Promise.all(mails.map(async (m) => Number(/SEQUENCE:(\d+)/.exec((await read(m)).ics)![1])));
    expect(sequences).toEqual([0, 1, 2]);
  });
});

describe("before anybody is written to", () => {
  it("the calendar has to take the change", async () => {
    await create();
    servers.readOnly = true;
    const { resetCalDavCaches } = await import("../../src/caldav/client.js");
    resetCalDavCaches();
    for (const res of [await create(meeting([BEN], { uid: "m2", title: "x" })), await update({ title: "y" }), await set({ destroy: [idOf("m1")] })]) {
      expect(Object.values(res.notCreated ?? res.notUpdated ?? res.notDestroyed ?? {})).toEqual([expect.objectContaining({ description: "this calendar can only be read" })]);
    }
    expect(mails).toHaveLength(1);
  });

  it("the event must not be there already", async () => {
    keep("m1", invited());
    expect((await create()).notCreated!.n!.type).toBe("stateMismatch");
    expect(mails).toEqual([]);
  });

  describe("the account must have some of its hour's share left", () => {
    // Other tests write from the same account, so each has an hour of its own.
    let hours = 0;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ++hours * 2 * 3_600_000 });
      servers.perHour = 5;
    });
    afterEach(() => void vi.useRealTimers());
    const two = (uid: string) => create(meeting([`x${uid}@corp.example`, `y${uid}@corp.example`], { uid, title: uid }));

    it("which people use up who are invited for the first time", async () => {
      await two("a1");
      await two("a2");
      expect((await two("a3")).notCreated!.n!.description).toContain("at most 5 people in an hour");
      expect(mails).toHaveLength(2);
      // Those who are invited already may hear of a change.
      expect((await set({ update: { [idOf("a1")]: { title: "x" }, [idOf("a2")]: { title: "x" } } })).notUpdated).toBeNull();
      expect(mails).toHaveLength(4);
    });

    it("also when they come all at once", async () => {
      await two("b0");
      const res = await Promise.all(Array.from({ length: 6 }, (_, i) => {
        keep(`c${i}`, invited().replaceAll("UID:m1", `UID:c${i}`).replaceAll("olga@other.example", ME).replace(/ATTENDEE[^\r]*anna[^\r]*\r\n/, ""));
        return set({ update: { [idOf(`c${i}`)]: { title: "z" } } });
      }));
      expect(res.filter((r) => r.updated)).toHaveLength(3);
    });

    it("which a message that didn't go out leaves alone", async () => {
      servers.refuse.set("xd1@corp.example", "550 5.1.1 no such user");
      for (let i = 0; i < 4; i++) await two("d1");
      servers.refuse.clear();
      expect((await two("d1")).created).toHaveProperty("n");
    });
  });
});

it("doesn't hold up an event without people while the mail server doesn't answer", async () => {
  servers.silent = true;
  setPatience(400);
  let invitedAt = 0;
  const slow = create().then((r) => ((invitedAt = performance.now()), r));
  await vi.waitFor(() => expect(connections.n).toBe(1));
  await set({ create: { p: { uid: "p1", title: "Dentist", start: "2027-01-05T10:00:00", timeZone: "Etc/UTC", duration: "PT1H" } } });
  const privateAt = performance.now();
  expect((await slow).notCreated!.n!.description).toBe("the mail server for sending can't be reached");
  expect(privateAt).toBeLessThan(invitedAt);
});

it("sends once when two proxies on one data folder get the same change", async () => {
  await create();
  vi.resetModules();
  const other = await import("../../src/jmap/methods/calendars.js");
  const change = { accountId: String(account.id), sendSchedulingMessages: true, update: { [idOf("m1")]: { title: "Budget" } } };
  await Promise.all([set(change), other.calendarEventSet(change, ctx())]);
  expect(mails).toHaveLength(2);
});

it("sends both of two invitations that say the same but are different meetings", async () => {
  const forwarded = (uid: string) => {
    const event = meeting([BEN], { uid });
    event.participants.o = { ...event.participants.o!, email: "olga@other.example" };
    return { ...event, participants: { ...event.participants, joined: guest(ME, { participationStatus: "accepted" }) } };
  };
  await create(forwarded("a1"));
  expect((await create(forwarded("a2"))).created).toHaveProperty("n.uid", "a2");
  expect([mails.length, files.size]).toEqual([2, 2]);
});

describe("an event another program left incomplete", () => {
  it("can be answered and moved when it names no organizer, and its guests are invited once it has one", async () => {
    keep("m1", invited().replace(/ORGANIZER.*\r\n/, ""));
    expect((await answer("accepted")).updated).toHaveProperty(idOf("m1"));
    expect((await update({ start: "2027-01-05T09:00:00" })).updated).toHaveProperty(idOf("m1"));
    expect(mails).toEqual([]);
    await update(withGuests([BEN]));
    expect(await Promise.all(mails.map(async (m) => [m.to, (await read(m)).subject]))).toEqual([[[BEN], "Invitation: Review"]]);
  });

  it("can get its people back with the answer", async () => {
    keep("m1", invited().replace(/(ORGANIZER|ATTENDEE).*\r\n/g, ""));
    const participants = { o: { ...guest("olga@other.example"), roles: { owner: true } }, me: guest(ME, { participationStatus: "accepted" }), b: guest(BEN) };
    expect((await update({ participants })).updated).toHaveProperty(idOf("m1"));
    expect(mails.map((m) => m.to)).toEqual([["olga@other.example"]]);
  });
});

it("describes the zone from the start of the year on", async () => {
  await create();
  const zone = /BEGIN:VTIMEZONE[\s\S]*END:VTIMEZONE/.exec((await read(mails[0]!)).ics)![0];
  expect(zone).toMatch(/BEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:\+0100\r\nTZOFFSETTO:\+0100\r\nEND:STANDARD[\s\S]*BEGIN:DAYLIGHT/);
});

describe("who sends, when the operator chose the server", () => {
  it("is still the proxy for answers, which such a server doesn't send", async () => {
    servers.sender = "server";
    keep("m1", invited());
    await answer("accepted");
    expect(mails.map((m) => m.to)).toEqual([["olga@other.example"]]);
    expect(stored("m1")).toMatch(/ORGANIZER;[^\r]*SCHEDULE-AGENT=CLIENT/);
    // Also when a copy from before is deleted, which doesn't say whose the answer is.
    keep("m1", invited("", "ACCEPTED"));
    await set({ destroy: [idOf("m1")] });
    expect((await read(mails[1]!)).subject).toBe("Declined: Review");
    mails.length = 1;
    servers.dav = "1, calendar-access, calendar-auto-schedule";
    keep("m2", invited().replace("UID:m1", "UID:m2"));
    await set({ update: { [idOf("m2")]: { [`participants/${participantId(ME)}/participationStatus`]: "accepted" } } });
    expect(mails).toHaveLength(1);
  });

  it("is still the proxy for those stored as its own", async () => {
    await create();
    servers.sender = "server";
    await update({ start: "2027-01-04T14:00:00", ...withGuests([BEN, CARA, "dora@corp.example"]) });
    await set({ destroy: [idOf("m1")] });
    expect(mails.map((m) => m.to)).toEqual([[BEN, CARA], [BEN, CARA], [BEN, CARA]]);
  });
});

it("leaves stored guests alone when the server doesn't answer, also when the proxy is to send, and says so", async () => {
  Object.assign(servers, { sender: "proxy", dav: "1, calendar-access, calendar-auto-schedule" });
  await create();
  keep("m1", files.get("/cal/work/m1.ics")!.data.replace(/SCHEDULE-AGENT=CLIENT(?=[^:]*:mailto:cara)/, "SCHEDULE-AGENT=SERVER"));
  servers.dav = null;
  const res = await update({ start: "2027-01-04T14:00:00", ...withGuests([BEN, CARA]) });
  expect(mails.slice(1).map((m) => m.to)).toEqual([[BEN]]);
  expect(said(res.notTold?.[idOf("m1")])).toContain("didn't say");
  expect(stored("m1")).toMatch(/SCHEDULE-AGENT=SERVER[^\r]*:mailto:cara/);
});

it("invites to a meeting like one that was never saved, once that is long ago", async () => {
  servers.putFails = 507;
  await create();
  servers.putFails = null;
  wait(8 * 24 * 3_600_000);
  expect((await create(meeting([BEN, CARA], { uid: "m2" }))).created).toHaveProperty("n.uid", "m2");
  expect(mails).toHaveLength(2);
  expect((await read(mails[1]!)).ics).toContain("UID:m2");
});

describe("a guest whose address can't be used", () => {
  const BAD = ".a@corp.example";
  const reason = { code: "noAddress", emails: [BAD], description: expect.stringContaining(BAD) };

  it("keeps the invitation from everybody, as one the mail server refuses does, and is named", async () => {
    const { notCreated } = await create(meeting([BEN, BAD]));
    expect(notCreated!.n).toMatchObject({ type: "forbidden", description: expect.stringContaining(BAD), reason: { code: "noAddress", emails: [BAD] } });
    expect([connections.n, mails.length, files.size]).toEqual([0, 0, 0]);
  });

  it("is named, and the others get their mail, when the change is saved anyway", async () => {
    servers.oldClient = true;
    await create();
    expect((await update({ start: "2027-01-04T14:00:00", ...withGuests([BEN, CARA, BAD]) })).notTold).toEqual({ [idOf("m1")]: [reason] });
    expect(mails.map((m) => m.to)).toEqual([[BEN, CARA], [BEN, CARA]]);
  });

  it.each([BAD, "a@corp]example"])("is named, and the others get the cancellation, when the meeting is deleted: %s", async (bad) => {
    await set({ create: { n: meeting([BEN, bad]) } }, false);
    wereInvited("m1", BEN, bad);
    const res = await set({ destroy: [idOf("m1")] });
    expect(res.destroyed).toHaveLength(1);
    expect(res.notTold).toEqual({ [idOf("m1")]: [{ ...reason, emails: [bad], description: expect.stringContaining(bad) }] });
    expect(mails.map((m) => m.to)).toEqual([[BEN]]);
  });
});

describe("guests who are no people with a mailbox", () => {
  const ROOM = "urn:uuid:room";

  it("such as a room are left out of the message and named", async () => {
    const res = await create(meeting([BEN, ROOM]));
    expect(res).toMatchObject({ created: { n: {} }, notTold: { n: [{ code: "noAddress", emails: [ROOM], description: expect.stringContaining(ROOM) }] } });
    expect((await update({ start: "2027-01-04T14:00:00" })).updated).toHaveProperty(idOf("m1"));
    expect(mails.map((m) => m.to)).toEqual([[BEN], [BEN]]);
  });

  it("or who are to be left alone get nothing", async () => {
    const event = meeting([BEN, CARA]);
    Object.assign(event.participants.g1!, { scheduleAgent: "none" });
    await create(event);
    await set({ destroy: [idOf("m1")] });
    expect(mails.map((m) => m.to)).toEqual([[BEN], [BEN]]);
  });
});

describe("the guests that were invited", () => {
  it("get an invitation first, and updates from then on", async () => {
    await set({ create: { n: meeting([BEN]) } }, false);
    await update({ start: "2027-01-04T14:00:00" });
    await update({ start: "2027-01-04T15:00:00" });
    await update(withGuests([]));
    await update(withGuests([BEN]));
    expect(await Promise.all(mails.map(async (m) => (await read(m)).subject!.split(":")[0]))).toEqual(["Invitation", "Updated invitation", "Cancelled", "Invitation"]);
  });

  it("are forgotten with the event, however it is deleted, and some time after its last day", async () => {
    await create();
    expect(remembered()).toBe(2);
    await set({ destroy: [idOf("m1")] }, false);
    expect(remembered()).toBe(0);
    await create(meeting([BEN], { uid: "m2", title: "b" }));
    expect(remembered()).toBe(1);
    store.putInvitedGuests(account.id, "m3", [CARA], Date.parse("2027-01-04"), Date.parse("2027-03-01"));
    expect(remembered()).toBe(0);
  });
});

describe("what a change looks like in the mail", () => {
  it("gives a changed day the version of the event, whatever it was sent with", async () => {
    await create(meeting([BEN], { recurrenceRule: { frequency: "weekly", count: 5 } }));
    await update({ title: "Budget" });
    await update({ "recurrenceOverrides/2027-01-11T10:00:00": { start: "2027-01-11T15:00:00", sequence: 0 } });
    expect((await read(mails[2]!)).ics).toContain("SEQUENCE:2");
    expect(stored("m1")).not.toContain("SEQUENCE:0");
  });

  it("tells of a meeting whose last day was moved ahead of today, though its rule is over", async () => {
    await create(meeting([BEN], { start: "2020-01-06T10:00:00", recurrenceRule: { frequency: "weekly", count: 2 }, recurrenceOverrides: { "2020-01-13T10:00:00": { start: "2027-01-11T10:00:00" } } }));
    expect(mails).toHaveLength(1);
  });

  it("says that an address of the user's can't be written as", async () => {
    servers.aliases = ["team@corp.example"];
    keep("m1", invited().replaceAll("olga@other.example", "team@corp.example").replace(/ATTENDEE[^\r]*anna[^\r]*\r\n/, ""));
    expect((await update({ title: "x" })).notUpdated![idOf("m1")]!.description).toBe("team@corp.example isn't one of your sender addresses; add it as an identity first");
    expect((await update({ alerts: null })).updated).toHaveProperty(idOf("m1"));
  });
});

it.each([true, false])("keeps the first reply's version when the address lookup succeeds: %s", async (available) => {
  const { CalDavClient } = await import("../../src/caldav/client.js");
  const lookup = vi.spyOn(CalDavClient.prototype, "calendarUserAddresses");
  if (!available) lookup.mockRejectedValue(new Error("unavailable"));
  try {
    keep("m1", invited("RRULE:FREQ=WEEKLY;COUNT=3", "ACCEPTED"));
    const result = await update({ "recurrenceOverrides/2027-01-11T09:00:00": { [`participants/${participantId(ME)}/participationStatus`]: "declined" } }, false);
    expect(result.notUpdated).toBeNull();
    expect(stored("m1")!.match(/^SEQUENCE:.*/gm)).toEqual(["SEQUENCE:3", "SEQUENCE:3"]);
    expect(stored("m1")).toMatch(/RECURRENCE-ID:20270111T090000Z[\s\S]*PARTSTAT=DECLINED/);
  } finally {
    lookup.mockRestore();
  }
});

it("keeps the scheduling agent separate for the series and a changed day", async () => {
  servers.dav = "1, calendar-access, calendar-auto-schedule";
  const owner = "ORGANIZER:mailto:" + ME;
  keep("m1", [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:m1", "DTSTART:20270104T090000Z", "RRULE:FREQ=WEEKLY", owner,
    "ATTENDEE;SCHEDULE-AGENT=SERVER:mailto:" + BEN, "END:VEVENT",
    "BEGIN:VEVENT", "UID:m1", "DTSTART:20270111T100000Z", "RECURRENCE-ID:20270111T090000Z", owner,
    "ATTENDEE;SCHEDULE-AGENT=CLIENT:mailto:" + BEN, "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n"));
  expect((await update({ keywords: { work: true } })).notUpdated).toBeNull();
  const [, master, day] = stored("m1")!.split("BEGIN:VEVENT");
  expect(master).toMatch(/ATTENDEE;.*SCHEDULE-AGENT=SERVER/);
  expect(day).toMatch(/ATTENDEE;.*SCHEDULE-AGENT=CLIENT/);
  expect(mails).toEqual([]);
  await update({ "recurrenceOverrides/2027-01-11T09:00:00/start": "2027-01-11T11:00:00" });
  expect(mails.map((m) => m.to)).toEqual([[BEN]]);
  expect((await read(mails[0]!)).ics).toContain("RECURRENCE-ID:20270111T090000Z");
});

it("does not exclude a server-scheduled occurrence when sending a client-scheduled series update", async () => {
  servers.dav = "1, calendar-access, calendar-auto-schedule";
  const owner = "ORGANIZER:mailto:" + ME;
  keep("m1", [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:m1", "DTSTART:20270104T090000Z", "RRULE:FREQ=WEEKLY", owner,
    "ATTENDEE;SCHEDULE-AGENT=CLIENT:mailto:" + BEN, "END:VEVENT",
    "BEGIN:VEVENT", "UID:m1", "DTSTART:20270111T100000Z", "RECURRENCE-ID:20270111T090000Z", owner,
    "ATTENDEE;SCHEDULE-AGENT=SERVER:mailto:" + BEN, "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n"));
  await update({ title: "Renamed" });
  expect(mails.map((m) => m.to)).toEqual([[BEN]]);
  const { ics } = await read(mails[0]!);
  expect(ics).toContain("SUMMARY:Renamed");
  expect(ics).not.toContain("EXDATE");
});

it("tells a guest on one date when an inherited series field changes", async () => {
  const day = "2027-01-11T10:00:00";
  await create(meeting([BEN], {
    recurrenceRule: { frequency: "weekly", count: 5 },
    locations: { l: { name: "First" } },
    recurrenceOverrides: { [day]: withGuests([BEN, CARA]) },
  }));
  mails.length = 0;
  await update({ locations: { l: { name: "Second" } } });
  const forCara = mails.filter((m) => m.to.includes(CARA));
  expect(forCara).toHaveLength(1);
  const { ics } = await read(forCara[0]!);
  expect(ics).toContain("RECURRENCE-ID;TZID=Europe/Berlin:20270111T100000");
  expect(ics).toContain("LOCATION:Second");
});

it("cancels only the dates a one-day guest attended when the whole series is deleted", async () => {
  const day = "2027-01-11T10:00:00";
  await create(meeting([BEN], {
    recurrenceRule: { frequency: "weekly", count: 5 },
    recurrenceOverrides: { [day]: withGuests([BEN, CARA]) },
  }));
  mails.length = 0;
  await set({ destroy: [idOf("m1")] });
  const { ics } = await read(mails.find((m) => m.to.includes(CARA))!);
  expect(ics).toContain("METHOD:CANCEL");
  expect(ics).toContain("RECURRENCE-ID;TZID=Europe/Berlin:20270111T100000");
  expect(ics).toContain("mailto:" + CARA);
  expect(ics).not.toContain("mailto:" + BEN);
  expect((await read(mails.find((m) => m.to.includes(BEN))!)).ics).not.toContain("RECURRENCE-ID");
});

it("notifies only the affected guest when their role changes on a series or one date", async () => {
  await create(meeting([BEN, CARA], { recurrenceRule: { frequency: "weekly", count: 5 } }));
  mails.length = 0;
  await update({ [`participants/${participantId(BEN)}/role`]: "optional" });
  expect(mails.map((m) => m.to)).toEqual([[BEN]]);
  expect((await read(mails[0]!)).ics).toContain("ROLE=OPT-PARTICIPANT");
  await update({ "recurrenceOverrides/2027-01-11T10:00:00": { [`participants/${participantId(BEN)}/role`]: "chair" } });
  expect(mails.map((m) => m.to)).toEqual([[BEN], [BEN]]);
  const { ics } = await read(mails[1]!);
  expect(ics).toContain("RECURRENCE-ID;TZID=Europe/Berlin:20270111T100000");
  expect(ics).toContain("ROLE=CHAIR");
});

it("declines a guest's only invited date with its own sequence when excluded", async () => {
  const series = invited("RRULE:FREQ=WEEKLY;COUNT=3").split("\r\n").filter((line) => !line.endsWith("mailto:" + ME)).join("\r\n");
  const day = invited("RECURRENCE-ID:20270111T090000Z", "ACCEPTED")
    .replaceAll("20270104", "20270111")
    .replace("SEQUENCE:3", "SEQUENCE:5");
  keep("m1", series.replace("END:VCALENDAR", day.slice(day.indexOf("BEGIN:VEVENT"))));
  const result = await update({ "recurrenceOverrides/2027-01-11T09:00:00": { excluded: true } });
  expect(result.notUpdated).toBeNull();
  expect(mails).toHaveLength(1);
  const { ics } = await read(mails[0]!);
  expect(ics).toMatch(/METHOD:REPLY[\s\S]*RECURRENCE-ID:20270111T090000Z[\s\S]*SEQUENCE:5[\s\S]*PARTSTAT=DECLINED/);
  expect(ics).toContain("mailto:" + ME);
});

it("sends no answer or decline when the organizer disables scheduling", async () => {
  keep("m1", invited().replace("ORGANIZER;", "ORGANIZER;SCHEDULE-AGENT=NONE;"));
  expect((await answer("accepted")).notUpdated).toBeNull();
  expect((await set({ destroy: [idOf("m1")] })).notDestroyed).toBeNull();
  expect(mails).toEqual([]);
});

it("marks and invites a guest added to one date via a participants/<id> patch path", async () => {
  servers.dav = "1, calendar-access, calendar-auto-schedule";
  servers.sender = "proxy";
  await create(meeting([BEN], { recurrenceRule: { frequency: "weekly", count: 3 } }));
  mails.length = 0;
  await update({ "recurrenceOverrides/2027-01-11T10:00:00/participants~1extra": guest(CARA) });
  const [, , day] = stored("m1")!.split("BEGIN:VEVENT");
  expect(day).toMatch(/ATTENDEE;[^\r]*SCHEDULE-AGENT=CLIENT[^\r]*mailto:cara@other\.example/);
  expect(mails.map((m) => m.to)).toEqual([[CARA]]);
});

it("sends Schedule-Reply: F on silent saves and deletes of scheduled events", async () => {
  servers.dav = "1, calendar-access, calendar-auto-schedule";
  keep("m1", invited());
  await update({ [`participants/${participantId(ME)}/participationStatus`]: "accepted" }, false);
  expect(puts.at(-1)).toMatchObject({ "Schedule-Reply": "F" });
  await answer("tentative");
  expect(puts.at(-1)).not.toHaveProperty("Schedule-Reply");

  await set({ destroy: [idOf("m1")] }, false);
  expect(deletes.at(-1)).toMatchObject({ "Schedule-Reply": "F" });
  keep("m1", invited());
  await set({ destroy: [idOf("m1")] }, true);
  expect(deletes.at(-1)).not.toHaveProperty("Schedule-Reply");

  // Silent create of a scheduled event sends Schedule-Reply: F; a plain event without participants does not.
  await set({ create: { n: meeting([BEN], { uid: "m2" }) } }, false);
  expect(puts.at(-1)).toMatchObject({ "Schedule-Reply": "F" });
  await set({ create: { n: { uid: "plain", title: "Solo", start: "2027-01-04T10:00:00", timeZone: "Europe/Berlin", duration: "PT1H" } } }, false);
  expect(puts.at(-1)).not.toHaveProperty("Schedule-Reply");
});
