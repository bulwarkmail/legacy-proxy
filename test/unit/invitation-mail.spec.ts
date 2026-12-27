// CalendarEvent/set with sendSchedulingMessages: who gets which mail when the
// calendar server doesn't send it, and that nobody gets one twice, from
// somebody else, or without the user knowing that it failed.

import { describe, expect, it } from "vitest";
import { participantId } from "../../src/caldav/ical.js";
import { files, filed, guest, idOf, keep, mails, ME, meeting, puts, read, servers, set, store, account, stored, useInvitationHarness, withGuests } from "./invitation-harness.js";

useInvitationHarness();

const BEN = "ben@corp.example";
const CARA = "cara@other.example";
const create = (event: Record<string, unknown> = meeting([BEN, CARA])) => set({ create: { n: event } });
const update = (patch: Record<string, unknown>, asked = true) => set({ update: { [idOf("m1")]: patch } }, asked);
const refusal = { type: "forbidden", description: expect.any(String) };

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
    expect((await create()).notCreated!.n).toEqual({ type: "forbidden", description: "the mail server for sending can't be reached" });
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

  it("keeps the meeting when the cancellation is refused for another reason", async () => {
    await create();
    servers.refuse.set(CARA, "451 4.7.1 try later");
    expect((await set({ destroy: [idOf("m1")] })).notDestroyed).toEqual({ [idOf("m1")]: refusal });
    expect(mails).toHaveLength(1);
    expect(files.size).toBe(1);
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

  it("doesn't invite again when the answer to a saved event was lost, and does for one made after it was deleted", async () => {
    await create();
    expect((await create(meeting([BEN, CARA], { uid: "m2" }))).created).toEqual({ n: { id: idOf("m1"), uid: "m1" } });
    expect([mails.length, files.size]).toEqual([1, 1]);
    await set({ destroy: [idOf("m1")] });
    expect((await create(meeting([BEN, CARA], { uid: "m3" }))).created).toHaveProperty("n.uid", "m3");
    expect(mails).toHaveLength(3);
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
    expect(store.invitationMail(account.id, "x")).toBeUndefined();
  });
});

it("sends nothing without being asked to", async () => {
  await set({ create: { n: meeting([BEN]) } }, false);
  await update({ start: "2027-01-05T10:00:00" }, false);
  await set({ destroy: [idOf("m1")] }, false);
  expect(mails).toEqual([]);
  expect(puts).toHaveLength(2);
});
