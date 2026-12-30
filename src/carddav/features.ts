// What each contact and calendar server says it can do: the names in the DAV
// header (RFC 4918 §10.1) of its answers for the home collection, which every
// user of a server reads. They are kept by the server's address, so that one
// user's answer serves the others, until the proxy restarts or the server's
// settings change. A server that sends the header with OPTIONS only is thus
// taken at its first word.

import type { DavConfig } from "../util/config.js";

export type DavService = "caldav" | "carddav";

const seen = new Map<string, string[]>();

export function davServerKey(service: DavService, dav: Pick<DavConfig, "host" | "port" | "basePath" | "principalPath">): string {
  return `${service} ${dav.host}:${dav.port}${dav.principalPath ?? dav.basePath ?? ""}`;
}

/** Called with the DAV header of an answer for a server's home collection; gives its names in small letters. */
export function davFeaturesSeen(key: string, header: string): string[] {
  const names = header.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
  seen.set(key, names);
  return names;
}

/** The names a server gave, or null when it gave none yet. */
export function davFeaturesOf(key: string): string[] | null {
  return seen.get(key) ?? null;
}

/** For a server whose settings changed or that is gone: what it said is not the next one's. */
export function forgetDavFeatures(key: string): void {
  seen.delete(key);
}

export function resetDavFeatures(): void {
  seen.clear();
}
