// What the page and the admin API can do: read and change the mail servers,
// suggest and test settings. Both go through here, so both have the same
// checks and limits.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveProvider, type ProviderService } from "../auth/providers.js";
import { mustSignInAgain } from "../auth/storedLogin.js";
import { INVITATION_SENDERS, SHARINGS, type AppConfig, type ProviderConfig } from "../util/config.js";
import { mapWithConcurrency } from "../util/concurrency.js";
import { log } from "../util/log.js";
import { text, type Params } from "./messages.js";
import { connectionProblem, Problem } from "./problems.js";
import { addressesOf, probe } from "./probe.js";
import { fromProvider, newServerId, parseServer, SERVICES, toProvider, withChecks, type FieldProblem, type MailServer, type NewMailServer } from "./servers.js";
import type { SettingsFile } from "./settings.js";
import { readQuery, suggest } from "./suggest.js";
import { testServer, type TestResult } from "./test.js";

const packageFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../package.json");
export const VERSION = (JSON.parse(fs.readFileSync(packageFile, "utf8")) as { version: string }).version;

/** An answer other than success, as the API contract words it. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: { fields?: FieldProblem[]; retryAfterSec?: number; params?: Params } & Record<string, unknown> = {},
  ) {
    super(code);
  }
}

/** At most `max` units within `windowMs`. */
export class Budget {
  private used: { at: number; units: number }[] = [];
  constructor(
    private readonly max: number,
    private readonly windowMs = 10 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  take(units: number): void {
    const now = this.now();
    this.used = this.used.filter((u) => u.at > now - this.windowMs);
    const total = this.used.reduce((n, u) => n + u.units, 0);
    if (total + units > this.max) {
      const oldest = this.used[0]?.at ?? now;
      throw new ApiError(429, "too_many_requests", { retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)) });
    }
    this.used.push({ at: now, units });
  }
}

export interface ServerHooks {
  /**
   * The settings of a saved server changed: stored logins that would now go
   * somewhere else are erased (auth/storedLogin.ts). Returns how many.
   */
  changed(id: string, before: ProviderConfig): number;
  /** An admin removed a server here, and its accounts with it. */
  removed(id: string, before: ProviderConfig): void;
  /** A server is no longer in the settings, and not because of this process: its accounts stay. */
  gone(id: string, before: ProviderConfig): void;
}

const SERVICE_LIST: readonly string[] = SERVICES;
/** Connections the tests and checks may open in ten minutes, and how many servers a check asks at once. */
const MAX_TESTS = 100;
const CHECKED_AT_ONCE = 20;
const MAX_LOGIN = 512;
const MAX_SECRET = 16_384;

export class AdminService {
  private readonly tests = new Budget(MAX_TESTS);
  private readonly suggestions = new Budget(30);

  constructor(
    private readonly cfg: AppConfig,
    private readonly settings: SettingsFile,
    private readonly options: { gmail: boolean; hooks: ServerHooks; accounts: () => { kind: string; accounts: number; logins: number }[] },
  ) {
    this.use();
  }

  /**
   * Put the servers of the settings file in use, unless they come from a
   * providers file. Also called now and then, for what another container
   * saved. `removed` is the server this process just took out: only its
   * accounts are deleted, never those of one that is missing for another
   * reason. Returns how many accounts were signed out per changed server.
   */
  use(removed?: string): Map<string, number> {
    const signedOut = new Map<string, number>();
    if (this.cfg.providersFile) return signedOut;
    const before = this.cfg.providers;
    const { servers } = this.settings.get();
    const after = Object.fromEntries(Object.entries(servers).map(([id, p]) => [id, withChecks(p)]));
    this.cfg.providers = after;
    const named = process.env.DEFAULT_PROVIDER;
    this.cfg.defaultProvider = named && Object.hasOwn(servers, named) ? named : (this.everyoneServer() ?? "");
    for (const [id, was] of Object.entries(before)) {
      if (!Object.hasOwn(after, id)) this.options.hooks[id === removed ? "removed" : "gone"](id, was);
      else if (JSON.stringify(after[id]) !== JSON.stringify(was)) signedOut.set(id, this.options.hooks.changed(id, was));
    }
    return signedOut;
  }

  private accountsOf(id: string): { accounts: number; logins: number } {
    return this.options.accounts().find((a) => a.kind === id) ?? { accounts: 0, logins: 0 };
  }

  private everyoneServer(except?: string): string | undefined {
    return Object.entries(this.settings.get().servers).find(([id, p]) => id !== except && !p.domains?.length)?.[0];
  }

  get configured(): boolean {
    return Object.keys(this.cfg.providers).length > 0 || !!this.cfg.discovery?.sources.length || this.options.gmail;
  }

  source() {
    const file = this.cfg.providersFile ?? null;
    // Why settings.json can't be used right now, while the settings from before are.
    const problem = file ? null : this.settings.problem();
    return { source: file ? "file" : "app", path: file, editable: !file, problem } as const;
  }

  state(adminPassword: boolean) {
    return {
      api: 1,
      version: VERSION,
      configured: this.configured,
      adminPassword,
      servers: { ...this.source(), count: Object.keys(this.cfg.providers).length },
      publicUrl:
        this.cfg.publicUrlSet === false ? { value: null, source: "request" } : { value: this.cfg.publicUrl, source: "environment" },
      // A server on "auto" comes without the setting, so this is how a program knows that there is one.
      invitationSenders: INVITATION_SENDERS,
      sharings: SHARINGS,
    };
  }

  /** Settings that come from the environment and that the page can only show. */
  environment(): { name: string; value: string }[] {
    const shown = ["PUBLIC_URL", "TRUST_PROXY", "DISCOVERY", "DISCOVERY_ALLOWED_HOSTS", ...(this.cfg.providersFile ? ["DEFAULT_PROVIDER"] : [])];
    return shown.flatMap((name) => (process.env[name]?.trim() ? [{ name, value: process.env[name]!.trim() }] : []));
  }

  servers(): (MailServer & { accounts: number })[] {
    return Object.entries(this.cfg.providers).flatMap(([id, raw]) => {
      if (!raw?.imap || !raw.smtp) return [];
      return [{ ...fromProvider(id, resolveProvider(this.cfg, id), raw.domains ?? []), accounts: this.accountsOf(id).accounts }];
    });
  }

  async suggest(query: unknown) {
    if (typeof query !== "string") throw new ApiError(400, "bad_request");
    const read = readQuery(query);
    if (!read) throw new ApiError(422, "invalid", { fields: [{ field: "query", code: query.trim() ? "host" : "required" }] });
    this.suggestions.take(1);
    const found = await suggest(read);
    // A server for every address is the simple case; a second one needs its domains.
    if (!this.everyoneServer()) found.server.domains = [];
    return found;
  }

  async test(body: Record<string, unknown>): Promise<TestResult[]> {
    const { username, password, services } = body;
    if (typeof username !== "string" || typeof password !== "string") throw new ApiError(400, "bad_request");
    const wanted = services === undefined ? undefined : services;
    if (wanted !== undefined && !(Array.isArray(wanted) && wanted.length > 0 && wanted.every((s) => SERVICE_LIST.includes(s as string)))) {
      throw new ApiError(400, "bad_request");
    }
    const parsed = parseServer(body.server);
    const problems = "problems" in parsed ? parsed.problems : [];
    if (!username.trim() || username.length > MAX_LOGIN) problems.push({ field: "username", code: "required" });
    if (!password || password.length > MAX_SECRET) problems.push({ field: "password", code: "required" });
    if (problems.length || !("server" in parsed)) throw new ApiError(422, "invalid", { fields: problems });
    const { server } = parsed;
    this.tests.take(SERVICES.filter((s) => server[s] && (!wanted || (wanted as string[]).includes(s))).length);
    return testServer({ server, username: username.trim(), password, services: wanted as ProviderService[] | undefined });
  }

  async create(raw: unknown): Promise<MailServer> {
    const server = await this.checked(raw);
    let id = "";
    this.save((servers) => {
      this.assertFree(server, servers);
      // Not the name of accounts that lost their server either: their logins
      // are for another one.
      const taken = new Set([...Object.keys(servers), ...this.options.accounts().map((a) => a.kind)]);
      id = newServerId(server, (name) => taken.has(name));
      return { ...servers, [id]: toProvider(server) };
    });
    log.info({ server: id }, "mail server added");
    return { id, ...server };
  }

  /** `signedOut`: the accounts whose stored logins were erased, because they would have gone somewhere else. */
  async replace(id: string, raw: unknown): Promise<MailServer & { signedOut: number }> {
    this.saved(id);
    const server = await this.checked(raw);
    // A program that doesn't know the setting leaves it out, and mustn't reset it that way.
    const saysWho = !server.caldav || "invitations" in (raw as { caldav: object }).caldav;
    const signedOut = this.save((servers) => {
      if (!Object.hasOwn(servers, id)) throw new ApiError(404, "not_found");
      this.assertFree(server, servers, id);
      const before = fromProvider(id, servers[id]!, []);
      if (!saysWho && before.caldav?.invitations && before.caldav.host === server.caldav!.host) server.caldav!.invitations = before.caldav.invitations;
      for (const service of ["carddav", "caldav"] as const) {
        const [now, was] = [server[service], before[service]];
        const saysHow = !now || "sharing" in (raw as Record<string, object>)[service]!;
        if (!saysHow && was?.sharing && was.host === now!.host) now!.sharing = was.sharing;
      }
      return { ...servers, [id]: toProvider(server) };
    }).get(id);
    log.info({ server: id, signedOut: signedOut ?? 0 }, "mail server changed");
    return { id, ...server, signedOut: signedOut ?? 0 };
  }

  /** What saving `raw` for the server would do to its accounts. */
  async preview(id: string, raw: unknown): Promise<{ signedOut: number }> {
    const before = this.saved(id);
    const after = toProvider(await this.checked(raw));
    return { signedOut: mustSignInAgain(before, after) ? this.accountsOf(id).logins : 0 };
  }

  remove(id: string): void {
    this.saved(id);
    this.save(({ [id]: _gone, ...rest }) => rest, id);
    log.info({ server: id }, "mail server removed");
  }

  async check() {
    const servers = this.servers();
    const count = (s: MailServer) => SERVICES.filter((name) => s[name]).length;
    // A check of more services than that is one the setup needs: it takes all there is.
    this.tests.take(Math.min(MAX_TESTS, servers.reduce((n, s) => n + count(s), 0)));
    return mapWithConcurrency(servers, CHECKED_AT_ONCE, async (server) => ({
      id: server.id,
      services: await Promise.all(
        SERVICES.filter((name) => server[name]).map(async (service) => {
          const s = server[service]!;
          try {
            await probe(service, s);
            return { service, problem: null };
          } catch (e) {
            return { service, problem: connectionProblem(e, s.host, s.port) };
          }
        }),
      ),
    }));
  }

  private saved(id: string): ProviderConfig {
    this.assertEditable();
    const { servers } = this.settings.get();
    if (!Object.hasOwn(servers, id)) throw new ApiError(404, "not_found");
    return servers[id]!;
  }

  private assertEditable(): void {
    const source = this.source();
    if (!source.editable) throw new ApiError(409, "read_only", { source: source.source, path: source.path, params: { path: source.path ?? "" } });
  }

  /** The server in `raw`, with hosts the proxy would connect to. */
  private async checked(raw: unknown): Promise<NewMailServer> {
    this.assertEditable();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ApiError(400, "bad_request");
    const parsed = parseServer(raw);
    if ("problems" in parsed) throw new ApiError(422, "invalid", { fields: parsed.problems });
    const { server } = parsed;
    const blocked = await Promise.all(
      SERVICES.map(async (service): Promise<FieldProblem[]> => {
        const host = server[service]?.host;
        if (!host) return [];
        // A name that can't be looked up now may be saved; the connection checks again.
        const e = await addressesOf(host).then(() => null, (e: unknown) => e);
        return e instanceof Problem && e.code === "address_blocked" ? [{ field: `${service}.host`, code: "address_blocked" }] : [];
      }),
    );
    if (blocked.flat().length) throw new ApiError(422, "invalid", { fields: blocked.flat() });
    return server;
  }

  /** Throws when another server than `id` already serves what `server` would. */
  private assertFree(server: NewMailServer, servers: Record<string, ProviderConfig>, id?: string): void {
    const others = Object.entries(servers).filter(([other]) => other !== id);
    if (!server.domains.length) {
      const other = others.find(([, p]) => !p.domains?.length)?.[0];
      if (other) throw new ApiError(409, "everyone_taken", { serverId: other, fields: [{ field: "domains", code: "required" }] });
    }
    for (const [, p] of others) {
      const taken = server.domains.find((d) => p.domains?.includes(d));
      if (taken) throw new ApiError(409, "domain_taken", { params: { domain: taken }, fields: [{ field: "domains", code: "domain" }] });
    }
  }

  private save(change: (servers: Record<string, ProviderConfig>) => Record<string, ProviderConfig>, removed?: string): Map<string, number> {
    try {
      this.settings.update((current) => ({ servers: change(current.servers) }));
    } catch (e) {
      if (e instanceof ApiError) throw e;
      log.error({ err: (e as Error).message }, "the mail servers could not be saved");
      throw new ApiError(500, "failed");
    }
    return this.use(removed);
  }
}

// -- answers in the caller's language ----------------------------------------

export function problemAnswer(language: string, service: ProviderService, problem: Problem) {
  const params = { ...problem.params, service: text(language, `service.${service}`) ?? service };
  const { code } = problem;
  const say = (kind: "problem" | "fix") => text(language, `${kind}.${code}.${service}`, params) ?? text(language, `${kind}.${code}`, params) ?? null;
  return { code, params: problem.params, message: say("problem") ?? code, fix: say("fix"), serverText: problem.serverText };
}

export function testAnswer(language: string, results: TestResult[]) {
  return {
    ok: results.every((r) => r.status === "ok"),
    results: results.map(({ service, status, software, problem }) => ({
      service,
      status,
      ...(problem ? problemAnswer(language, service, problem) : { software: software ?? null }),
    })),
  };
}

export function errorAnswer(language: string, e: ApiError) {
  const { fields, retryAfterSec: _wait, params, ...rest } = e.extra;
  return {
    error: {
      code: e.code,
      message: text(language, `error.${e.code}`, params) ?? e.code,
      ...rest,
      ...(fields
        ? { fields: fields.map((f) => ({ ...f, message: text(language, `field.${f.code}`) ?? f.code })) }
        : {}),
    },
  };
}
