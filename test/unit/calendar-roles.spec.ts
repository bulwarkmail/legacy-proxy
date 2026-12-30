import { describe, expect, it } from "vitest";
import { eventToIcal, icalToEvent, type JsEvent } from "../../src/caldav/ical.js";
import { applyPatch } from "../../src/jmap/methods/dav.js";
import { sayingRequired, takeEitherForm, withBothForms } from "../../src/caldav/roles.js";

type People = Record<string, { email: string; role?: string; isOwner?: boolean; roles?: Record<string, boolean> }>;

const ICS = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:u1", "DTSTART:20261007T120000Z", "DTEND:20261007T130000Z", "RRULE:FREQ=DAILY;COUNT=3", "SUMMARY:Lunch",
  "ORGANIZER:mailto:boss@example.org", "ATTENDEE;ROLE=CHAIR:mailto:boss@example.org", "ATTENDEE:mailto:plain@example.org",
  "ATTENDEE;ROLE=OPT-PARTICIPANT:mailto:opt@example.org", "ATTENDEE;ROLE=NON-PARTICIPANT:mailto:info@example.org", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");
const stored = () => icalToEvent(ICS, "e", "c")!;
const idOf = (name: string) => Object.entries(stored().participants as People).find(([, p]) => p.email.startsWith(name))![0];
/** ROLE by guest in what is stored after a client's `patch`. */
const roles = (patch: Record<string, unknown>) => {
  const before = stored();
  const after = structuredClone(before);
  applyPatch(after, sayingRequired(patch));
  takeEitherForm(after, before);
  const lines = eventToIcal(after, ICS).replace(/\r\n[ \t]/g, "").split("\r\n");
  return Object.fromEntries(lines.filter((l) => /^(ATTENDEE|ORGANIZER)/.test(l)).map((l) => [`${l.startsWith("O") ? "by " : ""}${/mailto:(\w+)@/.exec(l)![1]}`, /ROLE=([\w-]+)/.exec(l)?.[1] ?? "-"]));
};
const SAME = { "by boss": "-", boss: "CHAIR", plain: "-", opt: "OPT-PARTICIPANT", info: "NON-PARTICIPANT" };

describe("roles in both forms", () => {
  it("answers with roles first, then role and isOwner", () => {
    const p = withBothForms(stored()).participants as People;
    expect(p[idOf("boss")]).toMatchObject({ roles: { owner: true, attendee: true, chair: true }, role: "chair", isOwner: true });
    expect(p[idOf("opt")]).toMatchObject({ roles: { attendee: true, optional: true }, role: "optional" });
    expect(p[idOf("info")]).toMatchObject({ roles: { informational: true }, role: "informational" });
    expect(p[idOf("plain")]).not.toHaveProperty("role");
    // A client tells by the order that `roles` is what this server goes by.
    const names = Object.keys(p[idOf("boss")]!);
    expect(names.indexOf("roles")).toBeLessThan(names.indexOf("isOwner"));
  });

  it("stores the same when a client sends back what it got", () => {
    expect(roles({ participants: withBothForms(stored()).participants })).toEqual(SAME);
  });

  it("takes a change from a client that knows either form", () => {
    const at = (name: string, member: string) => `participants/${idOf(name)}/${member}`;
    expect(roles({ [at("plain", "role")]: "optional" })).toEqual({ ...SAME, plain: "OPT-PARTICIPANT" });
    expect(roles({ [at("opt", "role")]: null })).toEqual({ ...SAME, opt: "-" });
    expect(roles({ [at("opt", "role")]: "required" })).toEqual({ ...SAME, opt: "-" });
    expect(roles({ [at("plain", "roles/optional")]: true })).toEqual({ ...SAME, plain: "OPT-PARTICIPANT" });
    expect(roles({ [at("opt", "roles")]: { attendee: true } })).toEqual({ ...SAME, opt: "-" });
  });

  it("takes people written in the new form only, and in both", () => {
    const of = (name: string, more: object) => ({ "@type": "Participant", email: `${name}@example.org`, ...more });
    expect(roles({ participants: { a: of("boss", { isOwner: true }), b: of("plain", {}), c: of("opt", { role: "optional" }), d: of("info", { role: "optional", roles: { attendee: true } }) } }))
      .toEqual({ "by boss": "-", plain: "-", opt: "OPT-PARTICIPANT", info: "OPT-PARTICIPANT" });
    expect(roles({ participants: { a: of("boss", { roles: { owner: true }, isOwner: true }), c: of("opt", { role: "optional", roles: { attendee: true, optional: true } }) } }))
      .toEqual({ "by boss": "-", opt: "OPT-PARTICIPANT" });
  });

  it("takes a role on one day of a series", () => {
    const before = stored();
    const after = structuredClone(before) as JsEvent;
    after.recurrenceOverrides = { "2026-10-08T12:00:00": { [`participants/${idOf("plain")}/role`]: "optional", [`participants/${idOf("opt")}/role`]: null } };
    takeEitherForm(after, before);
    const [series, day] = eventToIcal(after, ICS).replace(/\r\n[ \t]/g, "").split("BEGIN:VEVENT").slice(1);
    expect(series).toMatch(/ROLE=OPT-PARTICIPANT[^\r]*opt@/);
    expect(day).toMatch(/ROLE=OPT-PARTICIPANT[^\r]*plain@/);
    expect(day).not.toMatch(/ROLE=OPT-PARTICIPANT[^\r]*opt@/);
  });

  it("handles escaped ~1 role resets and patch-form participant additions on one day", () => {
    const before = stored();
    const after = structuredClone(before) as JsEvent;
    applyPatch(after, sayingRequired({
      [`recurrenceOverrides/2026-10-08T12:00:00/participants~1${idOf("opt")}~1role`]: null,
      "recurrenceOverrides/2026-10-08T12:00:00/participants~1extra": { "@type": "Participant", email: "extra@example.org", role: "optional" },
    }));
    takeEitherForm(after, before);
    const [, day] = eventToIcal(after, ICS).replace(/\r\n[ \t]/g, "").split("BEGIN:VEVENT").slice(1);
    expect(day).not.toMatch(/ROLE=OPT-PARTICIPANT[^\r]*opt@/);
    expect(day).toMatch(/ROLE=OPT-PARTICIPANT[^\r]*extra@/);
  });
});
