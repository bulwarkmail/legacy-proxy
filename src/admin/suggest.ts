// Suggests a mail server's settings for an email address, a domain or a host
// name: what the domain publishes (Mozilla autoconfig, SRV records), then what
// answers on the usual ports of the usual names. No login is sent.
//
// Only someone who may change the settings can ask, so a server on a private
// network is fine here, unlike in auth/discovery.ts. The autoconfig file still
// comes from public addresses with a valid certificate only.

import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import { autoconfigUrls, DISCOVERY_DEFAULTS, fetchPinned, orderSrv, parseAutoconfig, srvOffer, type Candidate, type SrvRecord } from "../auth/discovery.js";
import type { Params } from "./messages.js";
import { Problem } from "./problems.js";
import { checkedConnection, resolveHost, type Resolve } from "../util/allowedAddress.js";
import { addressesOf, inTime, probe } from "./probe.js";
import { cleanDomain, cleanHost, defaultPath, type NewMailServer, type Security, type ServiceSettings } from "./servers.js";

export type Source = "autoconfig" | "srv" | "probe" | "guess";
export interface Note {
  code: "gmail_app_password" | "microsoft_no_password" | "certificate_name" | "certificate_untrusted" | "sieve_not_found" | "sieve_no_encryption";
  params: Params;
}
export interface Suggestion {
  found: boolean;
  domain: string | null;
  server: NewMailServer;
  sources: Record<"imap" | "smtp" | "sieve" | "carddav" | "caldav", Source | null>;
  software: string | null;
  notes: Note[];
}

export interface SuggestDeps {
  resolve: Resolve;
  resolveSrv: (name: string) => Promise<SrvRecord[]>;
  resolveMx: (domain: string) => Promise<{ exchange: string; priority: number }[]>;
  fetchText: (url: string) => Promise<string>;
  probe: typeof probe;
  davAt: (host: string, port: number, service: "carddav" | "caldav") => Promise<{ host: string; port: number; path: string } | null>;
}

const PROBE_MS = 4_000;
const TOTAL_MS = 35_000;
const MAX_HOSTS = 6;

const defaults = (): SuggestDeps => {
  const resolver = new dns.Resolver({ timeout: 3_000, tries: 2 });
  return {
    resolve: resolveHost,
    resolveSrv: (name) => resolver.resolveSrv(name),
    resolveMx: (domain) => resolver.resolveMx(domain),
    fetchText: (url) => fetchPinned(url, { timeoutMs: DISCOVERY_DEFAULTS.fetchTimeoutMs, maxBytes: DISCOVERY_DEFAULTS.maxBytes }),
    probe,
    davAt,
  };
};

/** The domain and the host names a query stands for; null when it is neither an address nor a host name. */
export function readQuery(query: string): { domain: string | null; host: string | null } | null {
  let q = query.trim();
  if (q.length > 320) return null;
  const at = q.lastIndexOf("@");
  if (at >= 0) {
    const domain = cleanDomain(q.slice(at + 1));
    return domain ? { domain, host: null } : null;
  }
  // Pasted from a browser or with a port.
  q = q.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[/?#].*$/, "");
  if (!net.isIPv6(q)) q = q.replace(/^(\[[^\]]+\]|[^:]+):\d+$/, "$1");
  const host = cleanHost(q);
  if (!host) return null;
  // `example.com` can be the domain or the server, `mail.example.com` is the server.
  return { host, domain: !net.isIP(host) && host.split(".").length === 2 ? host : null };
}

const quiet = <T>(p: Promise<T>, otherwise: T): Promise<T> => p.catch(() => otherwise);
const unique = <T>(list: T[]): T[] => [...new Set(list)];

export async function suggest(query: { domain: string | null; host: string | null }, injected: Partial<SuggestDeps> = {}): Promise<Suggestion> {
  const search = new Search({ ...defaults(), ...injected }, query.domain, query.host);
  // Out of time, what was found so far is still useful.
  await inTime(search.run(), TOTAL_MS, () => new Error("late")).catch(() => {});
  return search.result();
}

class Search {
  private readonly found: Partial<Record<keyof Suggestion["sources"], { settings: ServiceSettings; source: Source }>> = {};
  private readonly notes = new Map<string, Note>();
  private software: string | null = null;

  constructor(
    private readonly deps: SuggestDeps,
    private readonly domain: string | null,
    private readonly host: string | null,
  ) {}

  result(): Suggestion {
    const base = this.found.imap?.settings.host ?? this.host ?? (this.domain ? `mail.${this.domain}` : "");
    const usual = (port: number, security: Security): ServiceSettings => ({ host: base, port, security, login: "address" });
    const source = (s: keyof Suggestion["sources"]) => this.found[s]?.source ?? null;
    return {
      found: !!this.found.imap,
      domain: this.domain,
      server: {
        domains: this.domain ? [this.domain] : [],
        imap: this.found.imap?.settings ?? usual(993, "tls"),
        smtp: this.found.smtp?.settings ?? usual(465, "tls"),
        sieve: this.found.sieve?.settings ?? null,
        carddav: this.found.carddav?.settings ?? null,
        caldav: this.found.caldav?.settings ?? null,
      },
      sources: { imap: source("imap") ?? "guess", smtp: source("smtp") ?? "guess", sieve: source("sieve"), carddav: source("carddav"), caldav: source("caldav") },
      software: this.software,
      notes: [...this.notes.values()],
    };
  }

  async run(): Promise<void> {
    const mx = this.domain ? await quiet(this.deps.resolveMx(this.domain), []) : [];
    const exchanges = mx.sort((a, b) => a.priority - b.priority).map((m) => cleanHost(m.exchange)).filter((h): h is string => !!h);
    if (this.knownProvider(exchanges)) return;
    if (this.domain) await this.published(this.domain);
    if (!this.found.imap || !this.found.smtp) await this.usualPorts(exchanges);
    const imap = this.found.imap?.settings.host;
    if (imap) await Promise.all([this.sieve(imap), this.dav("carddav", imap), this.dav("caldav", imap)]);
  }

  /** Gmail and Microsoft, whose answer isn't in their mail servers but in their rules. */
  private knownProvider(exchanges: string[]): boolean {
    const any = (re: RegExp) => [this.domain, this.host, ...exchanges].some((h) => h && re.test(h));
    if (any(/(^|\.)(outlook|hotmail|live|msn|office365)\.com$/) || any(/\.mail\.protection\.outlook\.com$/)) {
      this.note("microsoft_no_password");
      this.set("imap", "outlook.office365.com", 993, "tls", "probe");
      this.set("smtp", "smtp.office365.com", 587, "starttls", "probe");
      return true;
    }
    if (any(/(^|\.)(gmail|googlemail)\.com$/) || any(/(^|\.)aspmx[\w-]*\.l\.google\.com$/) || any(/^smtp\.google\.com$/)) {
      this.note("gmail_app_password");
      this.set("imap", "imap.gmail.com", 993, "tls", "probe");
      this.set("smtp", "smtp.gmail.com", 465, "tls", "probe");
      this.software = "Gmail";
      return true;
    }
    return false;
  }

  private note(code: Note["code"], params: Params = {}): void {
    this.notes.set(`${code} ${params.host ?? ""}`, { code, params });
  }

  private set(service: keyof Suggestion["sources"], host: string, port: number, security: Security, source: Source, more: Partial<ServiceSettings> = {}): void {
    this.found[service] = { settings: { host, port, security, login: "address", ...more }, source };
  }

  /** What the domain itself says: autoconfig first, as mail programs do. */
  private async published(domain: string): Promise<void> {
    const srv = srvOffer(domain, this.deps.resolveSrv);
    const files = autoconfigUrls(domain).map((url) => quiet(this.deps.fetchText(url).then((xml) => parseAutoconfig(xml, domain)), null));
    for (const [source, offer] of [["autoconfig", files[0]!], ["autoconfig", files[1]!], ["srv", srv]] as const) {
      const o = await offer;
      if (!o) continue;
      const imap = await this.firstAnswering("imap", o.imap);
      const smtp = await this.firstAnswering("smtp", o.smtp);
      if (!this.found.imap && imap) this.found.imap = { settings: imap, source };
      if (!this.found.smtp && smtp) this.found.smtp = { settings: smtp, source };
      if (this.found.imap && this.found.smtp) return;
    }
  }

  private async firstAnswering(service: "imap" | "smtp", offers: Candidate[]): Promise<ServiceSettings | null> {
    for (const c of offers.slice(0, 4)) {
      const s: ServiceSettings = { host: c.host, port: c.port, security: c.secure ? "tls" : "starttls", login: c.localPartLogin ? "name" : "address" };
      const answered = await this.answers(service, s);
      if (answered) return answered;
    }
    return null;
  }

  /** The settings when the service answers there, on another name of the same server if only that is in its certificate. */
  private async answers(service: "imap" | "smtp" | "sieve", s: ServiceSettings): Promise<ServiceSettings | null> {
    const problems: Problem[] = [];
    try {
      const r = await this.deps.probe(service, s, { resolve: this.deps.resolve, timeoutMs: PROBE_MS, onCertificate: (p) => problems.push(p) });
      this.software ??= r.software;
    } catch {
      return null;
    }
    const wrong = problems[0];
    if (!wrong) return s;
    if (wrong.code === "tls_name") {
      const names = Array.isArray(wrong.params.names) ? wrong.params.names : [];
      const other = await this.sameServer(s.host, names);
      if (other) return { ...s, host: other };
      this.note("certificate_name", { host: s.host, names });
    } else this.note("certificate_untrusted", { host: s.host });
    return s;
  }

  private async sameServer(host: string, names: string[]): Promise<string | null> {
    const mine = await quiet(addressesOf(host, this.deps.resolve), []);
    for (const name of names.slice(0, 5)) {
      const clean = name.includes("*") ? null : cleanHost(name);
      if (!clean || net.isIP(clean)) continue;
      const theirs = await quiet(addressesOf(clean, this.deps.resolve), []);
      if (theirs.some((a) => mine.includes(a))) return clean;
    }
    return null;
  }

  /** The usual ports of the usual names, all at once, taken in the order listed. */
  private async usualPorts(exchanges: string[]): Promise<void> {
    const d = this.domain;
    const names = (first: string[]) =>
      unique([...(this.host ? [this.host] : []), ...first, ...exchanges.slice(0, 2), ...(d ? [d] : [])]).slice(0, MAX_HOSTS);
    const firstOf = async (service: "imap" | "smtp", hosts: string[], ports: [number, Security][]) => {
      const tries = hosts.map(async (host) => {
        for (const [port, security] of ports) {
          const s = await this.answers(service, { host, port, security, login: "address" });
          if (s) return s;
        }
        return null;
      });
      for (const t of tries) {
        const s = await t;
        if (s) return s;
      }
      return null;
    };
    if (!this.found.imap) {
      const s = await firstOf("imap", names(d ? [`mail.${d}`, `imap.${d}`] : []), [[993, "tls"], [143, "starttls"]]);
      if (!s) return;
      this.found.imap = { settings: s, source: "probe" };
    }
    if (!this.found.smtp) {
      const hosts = unique([this.found.imap.settings.host, ...names(d ? [`smtp.${d}`, `mail.${d}`] : [])]).slice(0, MAX_HOSTS);
      const s = await firstOf("smtp", hosts, [[465, "tls"], [587, "starttls"]]);
      if (s) this.found.smtp = { settings: s, source: "probe" };
    }
  }

  private async srv(name: string): Promise<{ host: string; port: number }[]> {
    if (!this.domain) return [];
    const records = orderSrv(await quiet(this.deps.resolveSrv(`${name}.${this.domain}`), []));
    return records.flatMap((r) => {
      const host = cleanHost(r.name);
      return host ? [{ host, port: r.port }] : [];
    });
  }

  private async sieve(imapHost: string): Promise<void> {
    for (const [at, source] of [
      ...(await this.srv("_sieve._tcp")).map((r) => [r, "srv"] as const),
      [{ host: imapHost, port: 4190 }, "probe"] as const,
    ]) {
      const s = await this.answers("sieve", { ...at, security: "starttls", login: this.found.imap!.settings.login });
      if (s) return void (this.found.sieve = { settings: s, source });
    }
    // One without encryption is only for the same machine or network, so that is the owner's to choose.
    const plain = await this.answers("sieve", { host: imapHost, port: 4190, security: "none", login: "address" });
    this.note(plain ? "sieve_no_encryption" : "sieve_not_found", { host: imapHost });
  }

  private async dav(service: "carddav" | "caldav", imapHost: string): Promise<void> {
    const published = await this.srv(`_${service}s._tcp`);
    const hosts = unique([imapHost, ...(this.host ? [this.host] : []), ...(this.domain ? [this.domain, `dav.${this.domain}`] : [])]);
    for (const [at, source] of [
      ...published.map((r) => [r, "srv"] as const),
      ...hosts.map((host) => [{ host, port: 443 }, "probe"] as const),
    ]) {
      const r = await quiet(this.deps.davAt(at.host, at.port, service), null);
      if (r) return this.set(service, r.host, r.port, "tls", source, { path: r.path, login: this.found.imap!.settings.login });
    }
  }
}

/** Where a web server offers contacts or calendars, asked without a login; null when it doesn't. */
export async function davAt(
  host: string,
  port: number,
  service: "carddav" | "caldav",
  opts: { resolve?: Resolve; ca?: string } = {},
): Promise<{ host: string; port: number; path: string } | null> {
  let url = new URL(`https://${net.isIPv6(host) ? `[${host}]` : host}:${port}${defaultPath(service)}`);
  for (let hop = 0; hop < 4; hop++) {
    const name = url.hostname.replace(/^\[|\]$/g, "");
    const res = await askDav(url, opts);
    if (res.status >= 300 && res.status < 400 && res.location) {
      const next = new URL(res.location, url);
      if (next.protocol !== "https:" || next.username || next.password) return null;
      url = next;
      continue;
    }
    const asksForLogin = res.status === 401 && /\b(basic|digest)\b/i.test(res.authenticate);
    if (!asksForLogin && res.status !== 207) return null;
    const samePlace = name === host && Number(url.port || 443) === port;
    return { host: name, port: Number(url.port || 443), path: samePlace ? defaultPath(service) : url.pathname };
  }
  return null;
}

function askDav(url: URL, { resolve: find, ca }: { resolve?: Resolve; ca?: string }): Promise<{ status: number; location?: string; authenticate: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || 443,
        path: url.pathname + url.search,
        method: "PROPFIND",
        headers: { depth: "0", "content-type": "application/xml; charset=utf-8" },
        ...checkedConnection(url.hostname, find),
        agent: false,
        timeout: PROBE_MS,
        ...(ca ? { ca } : {}),
      },
      (res) => {
        res.on("error", () => {}).destroy();
        const { location } = res.headers;
        resolve({ status: res.statusCode ?? 0, ...(location ? { location } : {}), authenticate: String(res.headers["www-authenticate"] ?? "") });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end('<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/></D:prop></D:propfind>');
  });
}
