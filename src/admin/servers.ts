// A mail server as the setup page and the admin API show and take it, and its
// form in the configuration (ProviderConfig). Everything typed on the page
// passes through parseServer before it is tested or saved.

import net from "node:net";
import { domainToASCII } from "node:url";
import { INVITATION_SENDERS, SHARINGS, type DavConfig, type InvitationSender, type ProviderConfig, type Sharing } from "../util/config.js";
import { isLoopbackHost, transportOf, type ProviderService, type TransportEntry } from "../auth/providers.js";

export const SERVICES = ["imap", "smtp", "sieve", "carddav", "caldav"] as const satisfies readonly ProviderService[];
export type Security = "tls" | "starttls" | "none";

export interface ServiceSettings {
  host: string;
  port: number;
  security: Security;
  /** Sign in with the whole address, or with the part before the `@`. */
  login: "address" | "name";
  /** carddav and caldav only. */
  path?: string;
  /** caldav only: who sends invitations; missing means "auto". */
  invitations?: InvitationSender;
  /** carddav and caldav only: how collections are shared; missing means "auto". */
  sharing?: Sharing;
}

export interface MailServer {
  id: string;
  /** Empty: every address no other server is for. */
  domains: string[];
  imap: ServiceSettings;
  smtp: ServiceSettings;
  sieve: ServiceSettings | null;
  carddav: ServiceSettings | null;
  caldav: ServiceSettings | null;
}
export type NewMailServer = Omit<MailServer, "id">;

export interface FieldProblem {
  field: string;
  code: "required" | "host" | "port" | "security" | "path" | "login" | "domain" | "address_blocked" | "invitations" | "sharing";
}

const isDav = (service: ProviderService): service is "carddav" | "caldav" => service === "carddav" || service === "caldav";
export const defaultPath = (service: "carddav" | "caldav"): string => `/.well-known/${service}`;

const LABEL = "[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?";
const HOST_NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`);
const DOMAIN = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`);
// No `$`: it would be filled in from the environment (auth/providers.ts), and
// with it a key could be sent to the server.
const PATH = /^\/[A-Za-z0-9._~%!&'()*+,;=:@/-]{0,512}$/;

/** A name in the form DNS uses. Characters a URL gives a meaning are refused first: domainToASCII would cut them off. */
const asciiName = (name: string): string => (/[\s/\\?#@:%]/.test(name) ? "" : domainToASCII(name.replace(/\.$/, "")).toLowerCase());

/** A host name or an IP address as typed, in the form it is used in; null when it is neither. */
export function cleanHost(value: string): string | null {
  const raw = value.trim().replace(/^\[(.*)\]$/, "$1");
  if (net.isIP(raw)) return raw.toLowerCase();
  const ascii = asciiName(raw);
  // Digits and dots only is a mistyped address.
  return HOST_NAME.test(ascii) && !/^[\d.]+$/.test(ascii) ? ascii : null;
}

export function cleanDomain(value: string): string | null {
  const ascii = asciiName(value.trim().replace(/^@/, ""));
  return DOMAIN.test(ascii) && !net.isIP(ascii) ? ascii : null;
}

/** An IPv6 address in the brackets a URL needs; anything else as it is. */
const urlHost = (host: string): string => (net.isIPv6(host) ? `[${host}]` : host);

function parseService(service: ProviderService, raw: unknown, problems: FieldProblem[]): ServiceSettings | null {
  if (raw === null || raw === undefined) {
    if (service === "imap" || service === "smtp") problems.push({ field: `${service}.host`, code: "required" });
    return null;
  }
  const at = (field: string, code: FieldProblem["code"]) => void problems.push({ field: `${service}.${field}`, code });
  if (typeof raw !== "object" || Array.isArray(raw)) return at("host", "host"), null;
  const v = raw as Record<string, unknown>;
  const typed = typeof v.host === "string" ? v.host.trim() : "";
  const host = typed ? cleanHost(typed) : null;
  if (!host) at("host", typed || (v.host !== undefined && typeof v.host !== "string") ? "host" : "required");
  const port = v.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) at("port", "port");
  const security = v.security;
  if (security !== "tls" && security !== "none" && !(security === "starttls" && !isDav(service))) at("security", "security");
  const login = v.login ?? "address";
  if (login !== "address" && login !== "name") at("login", "login");
  const settings: ServiceSettings = { host: host ?? "", port: port as number, security: security as Security, login: login as "address" | "name" };
  if (isDav(service)) {
    const path = typeof v.path === "string" && v.path.trim() !== "" ? v.path.trim() : v.path === undefined || v.path === "" ? defaultPath(service) : null;
    if (path === null || !PATH.test(path)) at("path", "path");
    settings.path = path ?? "";
  }
  if (service === "caldav" && v.invitations !== undefined) {
    const who = INVITATION_SENDERS.find((s) => s === v.invitations);
    if (!who) at("invitations", "invitations");
    else if (who !== "auto") settings.invitations = who;
  }
  if (isDav(service) && v.sharing !== undefined) {
    const how = SHARINGS.find((s) => s === v.sharing);
    if (!how) at("sharing", "sharing");
    else if (how !== "auto") settings.sharing = how;
  }
  return settings;
}

/** The server in `raw`, or everything that is wrong with it. */
export function parseServer(raw: unknown): { server: NewMailServer } | { problems: FieldProblem[] } {
  const v = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const problems: FieldProblem[] = [];
  const domains: string[] = [];
  const typed = v.domains ?? [];
  if (!Array.isArray(typed) || typed.length > 1000) problems.push({ field: "domains", code: "domain" });
  else {
    for (const d of typed) {
      const domain = typeof d === "string" ? cleanDomain(d) : null;
      if (!domain) {
        problems.push({ field: "domains", code: "domain" });
        break;
      }
      if (!domains.includes(domain)) domains.push(domain);
    }
  }
  const services = Object.fromEntries(SERVICES.map((s) => [s, parseService(s, v[s], problems)]));
  if (problems.length) return { problems };
  return { server: { domains, ...services } as unknown as NewMailServer };
}

/** The configuration a saved or tested server is used with. */
export function toProvider(server: NewMailServer): ProviderConfig {
  const entry = (s: ServiceSettings): TransportEntry => ({
    host: s.host,
    port: s.port,
    secure: s.security === "tls",
    ...(s.security === "starttls" ? { starttls: true } : {}),
    // Chosen on the page, where it is said what it means.
    ...(s.security === "none" && !isLoopbackHost(s.host) ? { allowPlaintext: true } : {}),
    ...(s.login === "name" ? { localPartLogin: true } : {}),
    checked: true,
  });
  const dav = (s: ServiceSettings | null): DavConfig | null => (s ? { ...entry(s), host: urlHost(s.host), basePath: s.path, ...(s.invitations ? { invitations: s.invitations } : {}), ...(s.sharing ? { sharing: s.sharing } : {}) } : null);
  return {
    domains: server.domains,
    imap: entry(server.imap),
    smtp: entry(server.smtp),
    sieve: server.sieve ? entry(server.sieve) : null,
    carddav: dav(server.carddav),
    caldav: dav(server.caldav),
    auth: { mech: ["PLAIN", "LOGIN"] },
  };
}

/** A saved server with every connection checked, whatever the settings file says about it. */
export function withChecks(p: ProviderConfig): ProviderConfig {
  const check = <T extends TransportEntry | DavConfig>(e: T): T => ({ ...e, checked: true });
  return {
    ...p,
    imap: check(p.imap),
    smtp: check(p.smtp),
    sieve: p.sieve ? check(p.sieve) : null,
    carddav: p.carddav ? check(p.carddav) : null,
    caldav: p.caldav ? check(p.caldav) : null,
  };
}

/** A configured server as the page shows it. `p` has its $VARIABLES filled in; DAV logins stay out. */
export function fromProvider(id: string, p: ProviderConfig, domains: string[]): MailServer {
  const entry = (service: ProviderService, e: TransportEntry): ServiceSettings => {
    const { secure, starttls } = transportOf(service, e);
    return {
      host: e.host.replace(/^\[(.*)\]$/, "$1"),
      port: e.port,
      security: secure ? "tls" : starttls ? "starttls" : "none",
      login: e.localPartLogin ? "name" : "address",
    };
  };
  const dav = (service: "carddav" | "caldav", d: DavConfig | null | undefined): ServiceSettings | null =>
    d ? { ...entry(service, d), path: d.principalPath ?? d.basePath ?? defaultPath(service), ...(d.invitations && d.invitations !== "auto" ? { invitations: d.invitations } : {}), ...(d.sharing && d.sharing !== "auto" ? { sharing: d.sharing } : {}) } : null;
  return {
    id,
    domains,
    imap: entry("imap", p.imap),
    smtp: entry("smtp", p.smtp),
    sieve: p.sieve ? entry("sieve", p.sieve) : null,
    carddav: dav("carddav", p.carddav),
    caldav: dav("caldav", p.caldav),
  };
}

/** A new server's id: its first domain or its IMAP host in letters, digits and dashes, unlike every id in `taken`. */
export function newServerId(server: NewMailServer, taken: (id: string) => boolean): string {
  const base =
    (server.domains[0] ?? server.imap.host)
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "server";
  if (!taken(base)) return base;
  for (let n = 2; ; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`;
}
