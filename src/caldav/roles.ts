// What a participant is in an event, in the two forms clients know. RFC 8984
// has `roles`: { owner: true }, { attendee: true, optional: true }. Its revision
// (draft-ietf-calext-jscalendarbis), which Stalwart 1.4 speaks, has `isOwner`
// and one `role`. In here only `roles` counts; both go out, and either is taken.

import type { JsEvent } from "./ical.js";

type People = Record<string, Record<string, unknown> | null>;
type Roles = Record<string, boolean>;

const people = (ev: Record<string, unknown> | null | undefined) => (ev?.participants ?? {}) as People;
const overridesOf = (ev: JsEvent | null) => (ev?.recurrenceOverrides ?? {}) as Record<string, Record<string, unknown> | null>;

/** The one `role` of `roles`, in the order an ATTENDEE line's ROLE is chosen; undefined for a plain attendee. */
export function roleOf(roles: Roles | null | undefined): string | undefined {
  if (roles?.chair) return "chair";
  if (roles?.optional) return "optional";
  return roles?.informational && !roles.attendee ? "informational" : undefined;
}

function rolesFor(role: unknown, owner: boolean): Roles {
  const other = role === "chair" || role === "optional" ? role : null;
  return { ...(owner ? { owner: true } : {}), ...(role === "informational" ? { informational: true } : { attendee: true }), ...(other ? { [other]: true } : {}) };
}

/** `ev` as clients get it: `role` and `isOwner` behind the `roles` of everybody in it. */
export function withBothForms(ev: JsEvent): JsEvent {
  const both = (list: People) =>
    Object.fromEntries(
      Object.entries(list).map(([id, p]) => {
        const roles = p?.roles as Roles | undefined;
        const role = roleOf(roles);
        return [id, p && { ...p, ...(role ? { role } : {}), ...(roles?.owner ? { isOwner: true } : {}) }];
      }),
    );
  const overrides = Object.entries(overridesOf(ev));
  return {
    ...ev,
    ...(ev.participants ? { participants: both(people(ev)) } : {}),
    ...(overrides.some(([, o]) => o?.participants)
      ? { recurrenceOverrides: Object.fromEntries(overrides.map(([key, o]) => [key, o?.participants ? { ...o, participants: both(people(o)) } : o])) }
      : {}),
  };
}

/**
 * Puts what a client wrote as `role` and `isOwner` into the `roles` of the
 * event's people and takes the two out. `before` is the stored event. Where a
 * client wrote only one form the other still says what was stored, so the one
 * that changed counts.
 */
export function takeEitherForm(ev: JsEvent, before: JsEvent | null): void {
  const take = (list: People, was: People) => {
    for (const [id, p] of Object.entries(list)) {
      if (!p || typeof p !== "object") continue;
      const { role, isOwner } = p;
      delete p.role;
      delete p.isOwner;
      const roles = p.roles as Roles | null | undefined;
      const stored = roleOf(was[id]?.roles as Roles | undefined);
      if (!roles) {
        // An organizer who isn't named as a guest has no ATTENDEE line.
        if (role !== undefined || isOwner !== undefined) p.roles = isOwner && role == null ? { owner: true } : rolesFor(role, !!isOwner);
        continue;
      }
      const owner = typeof isOwner === "boolean" ? isOwner : !!roles.owner;
      if (typeof role === "string" && (role === "required" ? undefined : role) !== stored && roleOf(roles) === stored) p.roles = rolesFor(role, owner);
      else if (owner !== !!roles.owner) {
        const { owner: _owner, ...others } = roles;
        p.roles = { ...(owner ? { owner: true } : {}), ...others };
      }
    }
  };
  take(people(ev), people(before));
  for (const [key, o] of Object.entries(overridesOf(ev))) {
    if (!o) continue;
    const prior = { ...people(before), ...people(overridesOf(before)[key]) };
    if (o.participants) take(people(o), prior);
    // One person or their role on one day, in patch-key form.
    for (const path of Object.keys(o)) {
      const added = /^participants\/([^/]+)$/.exec(path)?.[1];
      if (added !== undefined) {
        if (o[path] && typeof o[path] === "object") take({ [added]: o[path] as Record<string, unknown> }, prior);
        continue;
      }
      const id = /^participants\/([^/]+)\/(?:role|isOwner)$/.exec(path)?.[1];
      if (id === undefined) continue;
      const owner = !!((people(o)[id] ?? people(ev)[id])?.roles as Roles | undefined)?.owner;
      if (path.endsWith("/role")) o[`participants/${id}/roles`] = rolesFor(o[path], owner);
      delete o[path];
    }
  }
}

const unescapeSegment = (s: string) => s.replaceAll("~1", "/").replaceAll("~0", "~");

function isRolePath(path: string): boolean {
  const parts = path.split("/").map(unescapeSegment);
  return (
    (parts.length >= 3 && parts[parts.length - 3] === "participants" && parts[parts.length - 1] === "role") ||
    (parts.length === 3 && parts[0] === "recurrenceOverrides" && /^participants\/[^/]+\/role$/.test(parts[2]!))
  );
}

/** A client that knows `role` only says "required again" by removing it. */
export function sayingRequired(patch: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(patch).map(([path, value]) => [path, value === null && isRolePath(path) ? "required" : value]));
}
