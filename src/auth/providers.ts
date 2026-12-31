import net from "node:net";
import { INVITATION_SENDERS, SHARINGS, type AppConfig, type DavConfig, type ProviderConfig } from "../util/config.js";

export type ProviderService = "imap" | "smtp" | "sieve" | "carddav" | "caldav";

/** The transport fields every service entry of a provider may carry. */
export interface TransportEntry {
  host: string;
  port: number;
  secure?: boolean;
  starttls?: boolean;
  allowPlaintext?: boolean;
  /**
   * Log in with the part of the user name before the last `@` instead of the
   * whole name. Set in providers.json, or by discovery for an autoconfig file
   * that asks for `%EMAILLOCALPART%`.
   */
  localPartLogin?: boolean;
  /**
   * Typed on the proxy's page or sent to the admin API: every connection
   * checks the address it goes to (util/allowedAddress.ts). Not set for a
   * providers file.
   */
  checked?: boolean;
}

/** The user name to log in with at a server whose entry is `entry`. */
export function loginName(entry: { localPartLogin?: boolean }, username: string): string {
  if (!entry.localPartLogin) return username;
  const at = username.lastIndexOf("@");
  return at > 0 ? username.slice(0, at) : username;
}

/**
 * How a connection to one service is made. `secure` is implicit TLS from the
 * first byte; `starttls` is a plain connection that must be upgraded with
 * STARTTLS before any credential is sent. When `secure` is left out it
 * defaults to false if `starttls` is set, and otherwise to what the service
 * did before the flag existed: implicit TLS for IMAP, implicit TLS on port 465
 * for SMTP, plain for ManageSieve and CardDAV (http).
 */
export function transportOf(service: ProviderService, entry: TransportEntry): { secure: boolean; starttls: boolean } {
  const starttls = service !== "carddav" && service !== "caldav" && entry.starttls === true;
  if (typeof entry.secure === "boolean") return { secure: entry.secure, starttls };
  if (starttls) return { secure: false, starttls };
  switch (service) {
    case "imap":
      return { secure: true, starttls };
    case "smtp":
      return { secure: entry.port === 465, starttls };
    default:
      return { secure: false, starttls };
  }
}

/** True for `localhost`, 127.0.0.0/8 and ::1, with or without a port or brackets. */
export function isLoopbackHost(host: string): boolean {
  let h = host.trim().toLowerCase();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(h);
  if (bracketed) h = bracketed[1]!;
  else if (/^[^:]+:\d+$/.test(h)) h = h.slice(0, h.lastIndexOf(":"));
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h === "localhost") return true;
  if (net.isIPv4(h)) return h.startsWith("127.");
  if (net.isIPv6(h)) {
    if (h === "::1" || /^(0{1,4}:){7}0{0,3}1$/.test(h)) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    return !!mapped && mapped[1]!.startsWith("127.");
  }
  return false;
}

/**
 * Why the entry must not be used, or null when it is fine. The password
 * travels in clear unless the connection is implicit TLS or STARTTLS; that is
 * accepted only on loopback or when the entry says `"allowPlaintext": true`.
 */
export function transportProblem(service: ProviderService, entry: TransportEntry): string | null {
  if (entry.secure === true && entry.starttls === true) {
    return `"secure": true and "starttls": true contradict each other: use "secure": true for implicit TLS or "starttls": true (with "secure": false) for STARTTLS`;
  }
  const { secure, starttls } = transportOf(service, entry);
  if (secure || starttls) return null;
  if (entry.allowPlaintext === true || isLoopbackHost(entry.host)) return null;
  if (service === "carddav" || service === "caldav") {
    return `the connection is plain http, so the password would be sent in clear: set "secure": true (https), or "allowPlaintext": true to accept an unencrypted connection`;
  }
  return `the connection is not encrypted, so the password would be sent in clear: set "secure": true (implicit TLS), "starttls": true (STARTTLS required), or "allowPlaintext": true to accept an unencrypted connection`;
}

/** Throws when the entry would send credentials over a connection that is not allowed. */
export function assertTransport(service: ProviderService, entry: TransportEntry, providerName?: string): void {
  const problem = transportProblem(service, entry);
  if (!problem) return;
  const where = `${service} (${entry.host}:${entry.port})`;
  throw new Error(providerName ? `provider "${providerName}", ${where}: ${problem}` : `${where}: ${problem}`);
}

/**
 * Check every provider's IMAP, SMTP, ManageSieve and CardDAV entry when the
 * providers file is loaded, so a wrong entry stops the start instead of
 * failing (or sending a password in clear) at the first login.
 */
export function validateProviders(providers: Record<string, ProviderConfig>): void {
  const problems: string[] = [];
  for (const [name, raw] of Object.entries(providers)) {
    if (name.startsWith(DISCOVERED_PREFIX)) {
      problems.push(`provider "${name}": names starting with "${DISCOVERED_PREFIX}" are kept for discovered providers`);
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const p = interpolate(raw);
    const entries: [ProviderService, TransportEntry | null | undefined][] = [
      ["imap", p.imap],
      ["smtp", p.smtp],
      ["sieve", p.sieve],
      ["carddav", p.carddav],
      ["caldav", p.caldav],
    ];
    for (const [service, entry] of entries) {
      if (!entry) continue;
      try {
        assertTransport(service, entry, name);
      } catch (e) {
        problems.push((e as Error).message);
      }
    }
    for (const [service, dav] of [["carddav", p.carddav], ["caldav", p.caldav]] as const) {
      if (dav && (dav.username || dav.password || dav.forUser) && !(dav.username && dav.password && dav.forUser)) {
        // An unset $DAV_PASSWORD interpolates to "" and lands here too.
        problems.push(`provider "${name}", ${service}: username, password and forUser must be set together`);
      }
    }
  }
  for (const [name, p] of Object.entries(providers)) {
    const who = p?.caldav?.invitations;
    if (who !== undefined && !INVITATION_SENDERS.includes(who)) {
      problems.push(`provider "${name}", caldav: "invitations" must be one of ${INVITATION_SENDERS.map((s) => `"${s}"`).join(", ")}`);
    }
  }
  for (const [name, p] of Object.entries(providers)) {
    for (const service of ["carddav", "caldav"] as const) {
      const how = p?.[service]?.sharing;
      if (how !== undefined && !SHARINGS.includes(how)) {
        problems.push(`provider "${name}", ${service}: "sharing" must be one of ${SHARINGS.map((s) => `"${s}"`).join(", ")}`);
      }
    }
  }
  if (problems.length) throw new Error(`providers file: ${problems.join("; ")}`);
}

/** Account kinds of discovered providers start with this, followed by the email domain. */
export const DISCOVERED_PREFIX = "discovered:";

/** The provider key of the provider discovered for `domain`. */
export function discoveredKind(domain: string): string {
  return `${DISCOVERED_PREFIX}${domain}`;
}

export function resolveProvider(cfg: AppConfig, name?: string): ProviderConfig {
  const key = name ?? cfg.defaultProvider;
  const p = Object.hasOwn(cfg.providers, key) ? cfg.providers[key] : undefined;
  if (p) return interpolate(p);
  // A discovered provider a login proved: its hosts are plain host names
  // checked at discovery, so nothing is interpolated.
  const found = key.startsWith(DISCOVERED_PREFIX) ? cfg.discovered?.get(key.slice(DISCOVERED_PREFIX.length)) : undefined;
  if (found) return structuredClone(found);
  throw new Error(`Unknown provider: ${key}`);
}

/** The lower-cased domain of an email address, or undefined when `email` has none. */
export function emailDomain(email?: string): string | undefined {
  if (!email) return undefined;
  const at = email.lastIndexOf("@");
  if (at < 0) return undefined;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain || undefined;
}

/**
 * Find the provider key whose `domains` list contains the email's domain.
 * Returns undefined when the username is not an email address or no provider
 * claims the domain. Matching is case-insensitive.
 */
export function providerForEmail(cfg: AppConfig, email?: string): string | undefined {
  const domain = emailDomain(email);
  if (!domain) return undefined;
  for (const [name, p] of Object.entries(cfg.providers)) {
    if (p.domains?.some((d) => d.trim().toLowerCase() === domain)) return name;
  }
  return undefined;
}

/**
 * Decide which provider key a login should use. Resolution order:
 *   1. an explicit provider supplied by the client (e.g. `/api/login` body),
 *   2. the provider claiming the email domain of the username,
 *   3. the configured default provider.
 */
export function resolveProviderName(
  cfg: AppConfig,
  opts: { explicit?: string; username?: string },
): string {
  if (opts.explicit) return opts.explicit;
  return providerForEmail(cfg, opts.username) ?? cfg.defaultProvider;
}

export interface LoginProvider {
  /** The provider key, stored as the account's kind. */
  name: string;
  provider: ProviderConfig;
}

/**
 * The provider a login uses, or null when there is none. Resolution order:
 *   1. an explicit provider supplied by the client (`/api/login` body),
 *   2. the provider in providers.json claiming the email domain,
 *   3. with discovery on (`discover` given): the servers discovery finds for
 *      the domain, else the ones it found before and a login proved
 *      (`cfg.discovered`),
 *   4. the configured default provider, when providers.json has it.
 * Discovery runs before the default: DEFAULT_PROVIDER is "generic" unless
 * set, so a default nearly always exists and discovery after it would never
 * run. Domains the default's server hosts belong in its `domains` list.
 */
export async function resolveLoginProvider(
  cfg: AppConfig,
  opts: { explicit?: string; username?: string },
  discover?: (domain: string) => Promise<ProviderConfig | null>,
): Promise<LoginProvider | null> {
  const configured = (name: string): LoginProvider | null =>
    Object.hasOwn(cfg.providers, name) ? { name, provider: resolveProvider(cfg, name) } : null;
  if (opts.explicit) return configured(opts.explicit);
  const byDomain = providerForEmail(cfg, opts.username);
  if (byDomain) return configured(byDomain);
  const domain = emailDomain(opts.username);
  if (discover && domain) {
    const found = await discover(domain);
    if (found) return { name: discoveredKind(domain), provider: found };
    const proven = cfg.discovered?.get(domain);
    if (proven) return { name: discoveredKind(domain), provider: structuredClone(proven) };
  }
  return configured(cfg.defaultProvider);
}

function interpolate(p: ProviderConfig): ProviderConfig {
  return {
    imap: p.imap ? { ...p.imap, host: env(p.imap.host) } : p.imap,
    smtp: p.smtp ? { ...p.smtp, host: env(p.smtp.host) } : p.smtp,
    sieve: p.sieve ? { ...p.sieve, host: env(p.sieve.host) } : null,
    carddav: dav(p.carddav),
    caldav: dav(p.caldav),
    auth: p.auth,
  };
}

function dav(d: DavConfig | null | undefined): DavConfig | null {
  if (!d) return null;
  const opt = (s?: string) => (s ? env(s) : undefined);
  return {
    ...d,
    host: env(d.host),
    basePath: opt(d.basePath),
    principalPath: opt(d.principalPath),
    username: opt(d.username),
    password: opt(d.password),
    forUser: opt(d.forUser),
  };
}

function env(s: string): string {
  return s.replace(/\$([A-Z_][A-Z0-9_]*)/g, (_m, k: string) => process.env[k] ?? "");
}
