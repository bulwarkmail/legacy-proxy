// What the page and the admin API can do: read and change the mail servers,
// suggest and test settings. Both go through here, so both have the same
// checks and limits.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveProvider, type ProviderService } from "../auth/providers.js";
import type { AppConfig, ProviderConfig } from "../util/config.js";
import { log } from "../util/log.js";
import { text, type Params } from "./messages.js";
import { connectionProblem, type Problem } from "./problems.js";
import { probe } from "./probe.js";
import { fromProvider, newServerId, parseServer, SERVICES, toProvider, type FieldProblem, type MailServer, type NewMailServer } from "./servers.js";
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
  /** The settings of a saved server changed. */
  changed(id: string, before: ProviderConfig): void;
  /** A saved server is gone. */
  removed(id: string, before: ProviderConfig): void;
}

const SERVICE_LIST: readonly string[] = SERVICES;
const MAX_LOGIN = 512;
const MAX_SECRET = 16_384;

export class AdminService {
  private readonly tests = new Budget(100);
  private readonly suggestions = new Budget(30);

  constructor(
    private readonly cfg: AppConfig,
    private readonly settings: SettingsFile,
    private readonly options: { gmail: boolean; hooks: ServerHooks },
  ) {
    this.apply();
  }

  /** Put the saved servers in use, unless they come from a file. */
  private apply(): void {
    if (this.cfg.providersFile) return;
    const servers = this.settings.get().servers;
    this.cfg.providers = { ...servers };
    const named = process.env.DEFAULT_PROVIDER;
    this.cfg.defaultProvider = named && Object.hasOwn(servers, named) ? named : (this.everyoneServer() ?? "");
  }

  private everyoneServer(except?: string): string | undefined {
    return Object.entries(this.settings.get().servers).find(([id, p]) => id !== except && !p.domains?.length)?.[0];
  }

  get configured(): boolean {
    return Object.keys(this.cfg.providers).length > 0 || !!this.cfg.discovery?.sources.length || this.options.gmail;
  }

  source() {
    const file = this.cfg.providersFile ?? null;
    return { source: file ? "file" : "app", path: file, editable: !file } as const;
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
    };
  }

  /** Settings that come from the environment and that the page can only show. */
  environment(): { name: string; value: string }[] {
    const shown = ["PUBLIC_URL", "TRUST_PROXY", "DISCOVERY", "DISCOVERY_ALLOWED_HOSTS", ...(this.cfg.providersFile ? ["DEFAULT_PROVIDER"] : [])];
    return shown.flatMap((name) => (process.env[name]?.trim() ? [{ name, value: process.env[name]!.trim() }] : []));
  }

  servers(): MailServer[] {
    return Object.entries(this.cfg.providers).flatMap(([id, raw]) => {
      if (!raw?.imap || !raw.smtp) return [];
      return [fromProvider(id, resolveProvider(this.cfg, id), raw.domains ?? [])];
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

  create(raw: unknown): MailServer {
    const server = this.checked(raw);
    const { servers } = this.settings.get();
    // An id an earlier file used still belongs to that file's accounts.
    const id = newServerId(server, (name) => Object.hasOwn(servers, name));
    this.save({ ...servers, [id]: toProvider(server) });
    log.info({ server: id }, "mail server added");
    return { id, ...server };
  }

  replace(id: string, raw: unknown): MailServer {
    this.assertEditable();
    const before = this.saved(id);
    const server = this.checked(raw, id);
    this.save({ ...this.settings.get().servers, [id]: toProvider(server) });
    log.info({ server: id }, "mail server changed");
    this.options.hooks.changed(id, before);
    return { id, ...server };
  }

  remove(id: string): void {
    this.assertEditable();
    const before = this.saved(id);
    const { [id]: _gone, ...rest } = this.settings.get().servers;
    this.save(rest);
    log.info({ server: id }, "mail server removed");
    this.options.hooks.removed(id, before);
  }

  async check() {
    const servers = this.servers();
    const count = (s: MailServer) => SERVICES.filter((name) => s[name]).length;
    this.tests.take(servers.reduce((n, s) => n + count(s), 0));
    return Promise.all(
      servers.map(async (server) => ({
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
      })),
    );
  }

  private saved(id: string): ProviderConfig {
    const { servers } = this.settings.get();
    if (!Object.hasOwn(servers, id)) throw new ApiError(404, "not_found");
    return servers[id]!;
  }

  private assertEditable(): void {
    const source = this.source();
    if (!source.editable) throw new ApiError(409, "read_only", { source: source.source, path: source.path, params: { path: source.path ?? "" } });
  }

  private checked(raw: unknown, id?: string): NewMailServer {
    this.assertEditable();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ApiError(400, "bad_request");
    const parsed = parseServer(raw);
    if ("problems" in parsed) throw new ApiError(422, "invalid", { fields: parsed.problems });
    const { server } = parsed;
    if (!server.domains.length) {
      const other = this.everyoneServer(id);
      if (other) throw new ApiError(409, "everyone_taken", { serverId: other, fields: [{ field: "domains", code: "required" }] });
    }
    for (const [other, p] of Object.entries(this.settings.get().servers)) {
      const taken = other === id ? undefined : server.domains.find((d) => p.domains?.includes(d));
      if (taken) throw new ApiError(409, "domain_taken", { params: { domain: taken }, fields: [{ field: "domains", code: "domain" }] });
    }
    return server;
  }

  private save(servers: Record<string, ProviderConfig>): void {
    try {
      this.settings.update({ servers });
    } catch (e) {
      log.error({ err: (e as Error).message }, "the mail servers could not be saved");
      throw new ApiError(500, "failed");
    }
    this.apply();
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
