// Why somebody doesn't hear of a change, as codes a client can put into the
// user's language: in the SetError of a refused change, in `notTold` of one
// that is saved all the same.

import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "../../src/util/log.js";
import { connections, idOf, mails, meeting, servers, set, useInvitationHarness, withGuests } from "./invitation-harness.js";

useInvitationHarness();
afterEach(() => void vi.useRealTimers());

const BEN = "ben@corp.example";
const CARA = "cara@other.example";
const DORA = "dora@corp.example";
const OLGA = "olga@other.example";
const m1 = idOf("m1");
const create = (event: Record<string, unknown> = meeting([BEN, CARA])) => set({ create: { n: event } });
const update = (patch: Record<string, unknown>) => set({ update: { [m1]: patch } });
const by = (organizer: string, guests: string[]) => {
  const { participants } = meeting(guests);
  return { participants: { ...participants, o: { ...participants.o!, email: organizer, calendarAddress: `mailto:${organizer}` } } };
};
const daily = { recurrenceRule: { frequency: "daily", count: 3 } };

describe("a refused change", () => {
  it.each<[string, () => void, () => Record<string, unknown>, object]>([
    ["the mail server is down", () => (servers.down = true), () => meeting([BEN, CARA]), { code: "unreachable", emails: [BEN, CARA] }],
    ["it refuses a guest", () => servers.refuse.set(CARA, "550 no such user"), () => meeting([BEN, CARA]), { code: "refused", emails: [CARA] }],
    ["it refuses the message", () => (servers.rejects = "554 spam"), () => meeting([BEN]), { code: "messageRefused", emails: [BEN] }],
    ["it confirms nothing", () => (servers.hangUp = true), () => meeting([BEN]), { code: "uncertain", emails: [BEN] }],
    ["there is none", () => (servers.noSmtp = true), () => meeting([BEN]), { code: "notSetUp", emails: [BEN] }],
    ["the calendar server doesn't say what it does", () => (servers.dav = null), () => meeting([BEN]), { code: "unknownSender" }],
    ["too many are invited", () => (servers.perHour = 1), () => meeting([BEN, CARA]), { code: "tooMany", limit: 1, emails: [BEN, CARA], counted: 2 }],
    ["too many are invited when a part went out", () => {
      // An hour in which nobody was written to yet.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 3_600_000 });
      servers.perHour = 1;
    },
      () => meeting([BEN], { ...daily, recurrenceOverrides: { "2027-01-05T10:00:00": withGuests([BEN, CARA]) } }), { code: "tooMany", limit: 1, emails: [CARA], counted: 1, told: [BEN] }],
    ["an address is none", () => {}, () => meeting(['"x y"@corp.example']), { code: "noAddress", emails: ['"x y"@corp.example'] }],
    ["somebody else organizes it", () => {}, () => ({ ...meeting([]), ...by(OLGA, [BEN]) }), { code: "notYours", emails: [OLGA] }],
    ["only a part went out", () => servers.refuse.set(CARA, "550 no such user"),
      () => meeting([BEN], { ...daily, recurrenceOverrides: { "2027-01-05T10:00:00": withGuests([BEN, CARA]) } }), { code: "refused", emails: [CARA], told: [BEN] }],
    ["the calendar server doesn't save it", () => (servers.putFails = 503), () => meeting([BEN]), { code: "notSaved", told: [BEN] }],
  ])("says so when %s", async (_what, breaks, event, reason) => {
    breaks();
    const { notCreated } = await create(event());
    expect(notCreated!.n).toMatchObject({ type: expect.any(String), description: expect.any(String) });
    expect(notCreated!.n!.reason).toEqual(reason);
  });

  it("says so when the organizer is another one", async () => {
    await create();
    expect((await update(by(OLGA, [BEN, CARA]))).notUpdated![m1]!.reason).toEqual({ code: "organizerChanged" });
  });

  it("says how many of those the message didn't reach count towards the limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 3_600_000 });
    servers.perHour = 2;
    await create(meeting([BEN]));
    // The others came in on another way.
    await set({ update: { [m1]: withGuests([BEN, CARA, DORA]) } }, false);
    const change = () => update({ title: "Review" });
    // More people than the limit in all, but not too many for another hour.
    expect((await change()).notUpdated![m1]!.reason).toEqual({ code: "tooMany", limit: 2, emails: [BEN, CARA, DORA], counted: 2 });
    vi.advanceTimersByTime(3_600_000);
    expect((await change()).notUpdated).toBeFalsy();
    expect(mails.at(-1)!.to.sort()).toEqual([BEN, CARA, DORA]);
  });

  it("leaves no address in the log", async () => {
    servers.refuse.set(CARA, "550 no such user");
    const warn = vi.spyOn(log, "warn");
    await create();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ reason: "refused" }), expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(CARA);
    warn.mockRestore();
  });
});

describe("a change that is saved", () => {
  const why = (res: Awaited<ReturnType<typeof set>>) => res.notTold?.[m1]?.map(({ description, ...reason }) => (expect(description).toEqual(expect.any(String)), reason));

  it("names each reason with its people", async () => {
    await create();
    // Dora came in on another way, and Cara's server doesn't take the cancellation.
    await set({ update: { [m1]: withGuests([BEN, CARA, DORA]) } }, false);
    servers.refuse.set(CARA, "550 no such user");
    expect(why(await set({ destroy: [m1] }))).toEqual([{ code: "refused", emails: [CARA] }, { code: "notInvited", emails: [DORA] }]);
  });

  it("names somebody once who misses two messages for the same reason", async () => {
    const day = "2027-01-05T10:00:00";
    await create(meeting([BEN, CARA], { ...daily, recurrenceOverrides: { [day]: { title: "Review", ...withGuests([BEN, CARA]) } } }));
    servers.refuse.set(CARA, "550 no such user");
    // Off the series, and still on that day, which moves.
    servers.oldClient = true;
    const reasons = await update({ ...withGuests([BEN]), recurrenceOverrides: { [day]: { title: "Review", start: "2027-01-05T15:00:00", ...withGuests([BEN, CARA]) } } });
    expect(connections.n).toBeGreaterThan(2);
    expect(why(reasons)).toEqual([{ code: "refused", emails: [CARA] }]);
    expect(reasons.notTold![m1]![0]!.description.split(CARA)).toHaveLength(2);
  });

  it("says why nobody could be written to at all", async () => {
    await create();
    Object.assign(servers, { oldClient: true, dav: null });
    expect(why(await update({ start: "2027-01-04T15:00:00", ...withGuests([BEN, CARA, DORA]) }))).toEqual([{ code: "unknownSender" }]);
    servers.dav = "1, 2, 3, calendar-access";
    expect(why(await update(by(OLGA, [BEN, CARA])))).toEqual([{ code: "organizerChanged" }]);
  });

  it("names in one reason all whom the unreachable server kept from hearing of it", async () => {
    servers.oldClient = true;
    await create();
    servers.down = true;
    const reasons = why(await update({ start: "2027-01-04T15:00:00", ...withGuests([BEN, DORA]) }))!;
    expect(reasons).toEqual([{ code: "unreachable", emails: expect.any(Array) }]);
    expect(reasons[0]!.emails!.sort()).toEqual([BEN, CARA, DORA]);
  });

  it("names those who weren't tried", async () => {
    servers.oldClient = true;
    await create();
    vi.useFakeTimers({ toFake: ["Date"] });
    Object.assign(servers, { hangUp: true, late: 6000 });
    const [first, second] = why(await update({ start: "2027-01-04T15:00:00", ...withGuests([BEN, DORA]) }))!;
    expect(first).toEqual({ code: "uncertain", emails: mails.at(-1)!.to });
    expect(second).toMatchObject({ code: "notTried" });
    expect([...first!.emails!, ...second!.emails!].sort()).toEqual([BEN, CARA, DORA]);
  });
});
