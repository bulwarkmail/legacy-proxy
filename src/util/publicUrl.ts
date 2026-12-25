// The address clients see, which goes into the Session resource.

import type { AppConfig } from "./config.js";

type Headers = Record<string, string | string[] | undefined>;

const HOST = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/**
 * PUBLIC_URL when it is set. Otherwise the address of this request: its Host
 * header, with https when a reverse proxy in front says so. The caller names
 * both itself and gets the answer back itself, so there is nothing to trust.
 */
export function publicUrlFor(cfg: Pick<AppConfig, "publicUrl" | "publicUrlSet">, req: { headers: Headers }): string {
  if (cfg.publicUrlSet !== false) return cfg.publicUrl;
  const host = req.headers["host"];
  if (typeof host !== "string" || !HOST.test(host)) return cfg.publicUrl;
  return `${forwardedHttps(req.headers) ? "https" : "http"}://${host.toLowerCase()}`;
}

/** True when the reverse proxy in front says the client came over https. The proxy itself speaks plain http only. */
export function forwardedHttps(headers: Headers): boolean {
  const proto = headers["x-forwarded-proto"];
  const first = (Array.isArray(proto) ? proto[0] : proto)?.split(",")[0]?.trim().toLowerCase();
  return first === "https";
}
