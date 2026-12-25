// Who may use the proxy's own page.
//
// - Before an admin password is set, only someone with the setup code gets in:
//   the page makes the proxy open connections and decides where mail
//   passwords go. The code is new at every start and printed to the log, or
//   given by the operator (SETUP_CODE, SETUP_CODE_FILE). It ends when the
//   password is set.
// - After that, the admin password. Wrong codes and passwords are counted per
//   client address (LoginLimiter), and one password is checked at a time.
// - Signed-in browsers hold a random session token in an HttpOnly,
//   SameSite=Strict cookie, and send the session's second token in a header
//   with everything that changes something, which another site can't read.
//   Sessions live in memory: a restart ends them.
// - Saving or removing a mail server also needs the password to have been
//   typed in the last quarter of an hour. A stolen session alone can't point
//   the proxy at a server that collects passwords.

import crypto from "node:crypto";
import fs from "node:fs";
import { LoginLimiter, type LoginGate } from "../auth/loginLimit.js";
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, verifyPassword } from "./password.js";
import type { SettingsFile } from "./settings.js";

export const IDLE_MS = 30 * 60_000;
export const MAX_AGE_MS = 12 * 60 * 60_000;
export const CONFIRM_MS = 15 * 60_000;
const MAX_SESSIONS = 200;
/** The shortest code or token an operator may give. */
export const MIN_SETUP_CODE = 12;
export const MIN_API_TOKEN = 32;

// Without the characters people mix up (I, L, O, U).
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const digest = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest();
const same = (a: string, b: string) => crypto.timingSafeEqual(digest(a), digest(b));

/** A generated code as typed: any case, any grouping, O for 0 and I or L for 1. */
const plainCode = (s: string) =>
  s.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

export function generateSetupCode(): string {
  const chars = Array.from({ length: 12 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join("");
  return chars.match(/.{4}/g)!.join("-");
}

/** The value of `NAME`, or the content of the file `NAME_FILE` names; undefined when neither is set. */
export function secretSetting(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  if (env[name]?.trim()) return env[name]!.trim();
  const file = env[`${name}_FILE`];
  if (!file) return undefined;
  try {
    return fs.readFileSync(file, "utf8").trim() || undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${name}_FILE: ${file} can't be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
  }
}

export interface Session {
  /** `setup`: came in with the setup code and may only set the password. */
  kind: "setup" | "admin";
  csrf: string;
  createdAt: number;
  lastSeen: number;
  /** When the password was typed last. */
  confirmedAt: number;
}

export type Refused = Extract<LoginGate, { ok: false }>;
export type SignInResult = { ok: true; token: string; session: Session } | { ok: false; reason: "wrong" | "closed" } | Refused;

export class Access {
  private readonly sessions = new Map<string, Session>();
  private readonly limiter: LoginLimiter;
  private readonly now: () => number;
  private code: { value: string; given: boolean } | null;

  constructor(
    private readonly settings: SettingsFile,
    options: { setupCode?: string; now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.limiter = new LoginLimiter({ maxInFlight: 1, maxWaiting: 20, now: this.now });
    const given = options.setupCode;
    if (given !== undefined && given.length < MIN_SETUP_CODE) {
      throw new Error(`SETUP_CODE must have at least ${MIN_SETUP_CODE} characters`);
    }
    this.code = this.hasPassword ? null : given ? { value: given, given: true } : { value: generateSetupCode(), given: false };
  }

  get hasPassword(): boolean {
    return !!this.settings.get().adminPassword;
  }

  /** The generated code to print, or null when there is none to print. */
  get printedCode(): string | null {
    return this.code && !this.code.given ? this.code.value : null;
  }

  /** Trade the setup code for a session that may set the password. */
  async enterCode(address: string, typed: string): Promise<SignInResult> {
    const gate = await this.limiter.begin(address, "code");
    if (!gate.ok) return gate;
    if (!this.code) {
      gate.finish("error");
      return { ok: false, reason: "closed" };
    }
    const right = this.code.given ? same(typed.trim(), this.code.value) : same(plainCode(typed), plainCode(this.code.value));
    gate.finish(right ? "accepted" : "refused");
    return right ? { ok: true, ...this.open("setup") } : { ok: false, reason: "wrong" };
  }

  /** Set the first password. The code and every other session that came in with it end. */
  async setFirstPassword(password: string): Promise<SignInResult> {
    if (this.hasPassword) return { ok: false, reason: "closed" };
    const hash = await hashPassword(password);
    // Someone else with the code may have been faster.
    if (this.hasPassword) return { ok: false, reason: "closed" };
    this.settings.update({ adminPassword: hash });
    this.code = null;
    this.sessions.clear();
    return { ok: true, ...this.open("admin") };
  }

  async signIn(address: string, password: string): Promise<SignInResult> {
    const checked = await this.checkPassword(address, password);
    return checked.ok ? { ok: true, ...this.open("admin") } : checked;
  }

  /** The password typed again in a session that is already signed in. */
  async confirm(address: string, session: Session, password: string): Promise<{ ok: true } | Exclude<SignInResult, { ok: true }>> {
    const checked = await this.checkPassword(address, password);
    if (checked.ok) session.confirmedAt = this.now();
    return checked;
  }

  /** Replace the password. Every session ends; the caller gets a new one. */
  async changePassword(address: string, current: string, next: string): Promise<SignInResult> {
    const checked = await this.checkPassword(address, current);
    if (!checked.ok) return checked;
    this.settings.update({ adminPassword: await hashPassword(next) });
    this.sessions.clear();
    return { ok: true, ...this.open("admin") };
  }

  private async checkPassword(address: string, password: string): Promise<{ ok: true } | Exclude<SignInResult, { ok: true }>> {
    const gate = await this.limiter.begin(address, "password");
    if (!gate.ok) return gate;
    const stored = this.settings.get().adminPassword;
    if (!stored) {
      gate.finish("error");
      return { ok: false, reason: "closed" };
    }
    let right = false;
    try {
      right = password.length <= MAX_PASSWORD_LENGTH && (await verifyPassword(password, stored));
    } finally {
      gate.finish(right ? "accepted" : "refused");
    }
    return right ? { ok: true } : { ok: false, reason: "wrong" };
  }

  private open(kind: Session["kind"]): { token: string; session: Session } {
    const token = crypto.randomBytes(32).toString("base64url");
    const now = this.now();
    const session: Session = { kind, csrf: crypto.randomBytes(32).toString("base64url"), createdAt: now, lastSeen: now, confirmedAt: now };
    for (const [key, s] of this.sessions) if (this.expired(s)) this.sessions.delete(key);
    while (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    this.sessions.set(this.key(token), session);
    return { token, session };
  }

  /** The live session behind a cookie's token, or null. */
  session(token: string | undefined): Session | null {
    if (!token) return null;
    const key = this.key(token);
    const session = this.sessions.get(key);
    if (!session) return null;
    if (this.expired(session)) {
      this.sessions.delete(key);
      return null;
    }
    session.lastSeen = this.now();
    return session;
  }

  isConfirmed(session: Session): boolean {
    return this.now() - session.confirmedAt < CONFIRM_MS;
  }

  csrfMatches(session: Session, header: unknown): boolean {
    return typeof header === "string" && same(header, session.csrf);
  }

  close(token: string | undefined): void {
    if (token) this.sessions.delete(this.key(token));
  }

  private expired(s: Session): boolean {
    const now = this.now();
    return now - s.lastSeen >= IDLE_MS || now - s.createdAt >= MAX_AGE_MS;
  }

  private key(token: string): string {
    return digest(token).toString("base64url");
  }
}

/** Why a new password can't be used, or null. */
export function passwordProblem(password: unknown): "short" | "long" | null {
  if (typeof password !== "string" || [...password].length < MIN_PASSWORD_LENGTH) return "short";
  return password.length > MAX_PASSWORD_LENGTH ? "long" : null;
}

/** Compares a presented API token with the configured one in constant time. */
export const tokenMatches = (presented: string, token: string): boolean => same(presented, token);
