// What each contact and calendar server says it can do: the names in the DAV
// header (RFC 4918 §10.1) of its answers for the home collection, which every
// user of a server reads. They are kept by the server's address, so that one
// user's answer serves the others, and in the store, so that a session knows
// them after a restart. Each listing of a home collection says them anew.

import type { Store } from "../state/store.js";
import type { DavConfig } from "../util/config.js";

export type DavService = "caldav" | "carddav";

const seen = new Map<string, string[]>();
let store: Pick<Store, "meta" | "setMeta"> | null = null;

/** Where the names are kept across restarts; in memory alone without it. */
export function keepDavFeaturesIn(kept: Pick<Store, "meta" | "setMeta"> | null): void {
  store = kept;
  seen.clear();
}

export function davServerKey(service: DavService, dav: Pick<DavConfig, "host" | "port" | "basePath" | "principalPath">): string {
  return `${service} ${dav.host}:${dav.port}${dav.principalPath ?? dav.basePath ?? ""}`;
}

/** Called with the DAV header of an answer for a server's home collection; gives its names in small letters. */
export function davFeaturesSeen(key: string, header: string): string[] {
  const names = header.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (davFeaturesOf(key)?.join() !== names.join()) store?.setMeta(`dav ${key}`, names.join());
  seen.set(key, names);
  return names;
}

/** The names a server gave, or null when it gave none yet. */
export function davFeaturesOf(key: string): string[] | null {
  let names = seen.get(key);
  if (!names) {
    const stored = store?.meta(`dav ${key}`);
    if (stored) seen.set(key, (names = stored.split(",")));
  }
  return names ?? null;
}

/** For a server whose settings changed or that is gone: what it said is not the next one's. */
export function forgetDavFeatures(key: string): void {
  seen.delete(key);
  store?.setMeta(`dav ${key}`, "");
}

export function resetDavFeatures(): void {
  seen.clear();
}
