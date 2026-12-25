// Who may use the proxy's own page.
//
// - Before an admin password is set, only someone with the setup code gets in:
//   the page makes the proxy open connections and decides where mail
//   passwords go. The code is new at every start and printed to the log, or
//   given by the operator (SETUP_CODE, SETUP_CODE_FILE). It ends when a
//   password exists.
// - After that, the admin password. Wrong codes and passwords are counted per
//   client address (LoginLimiter), and one password is checked at a time.
// - Behind a reverse proxy that TRUST_PROXY doesn't name, everyone shares one
//   address, so a stranger's wrong tries must not lock the owner out. A code
//   from the log (60 random bits, nothing to guess) is never held: before
//   there is a password it is the setup code, after that it opens a held
//   sign-in together with the password. And a browser that signed in before
//   has a count of its own.
// - Signed-in browsers hold a random session token in an HttpOnly,
//   SameSite=Strict cookie, and send the session's second token in a header
//   with everything that changes something, which another site can't read.
//   Sessions live in memory and end when the password changes, in any way.
// - Changing a mail server needs the password again: a stolen session alone
//   can't point the proxy at a server that collects passwords. `strict` is for
//   a page that shares its address with Bulwark, where a script of the webmail
//   would have the session: then every single change needs it. The proof is a
//   token only the page that typed the password gets to see. Finding and
//   testing servers change nothing and only need a password typed in the last
//   quarter of an hour (mayTest).

import crypto from "node:crypto";
import fs from "node:fs";
import { LoginLimiter, type LoginGate } from "../auth/loginLimit.js";
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, verifyPassword } from "./password.js";
import type { SettingsFile } from "./settings.js";

export const IDLE_MS = 30 * 60_000;
export const MAX_AGE_MS = 12 * 60 * 60_000;
export const CONFIRM_MS = 15 * 60_000;
/** How long the proof of a typed password is good for, once. */
export const CONFIRMATION_MS = 2 * 60_000;
const ANNOUNCE_MS = 15 * 60_000;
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

export function generateCode(): string {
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
  /** The password's hash the session was opened under. */
  password: string | undefined;
}

export type Refused = Extract<LoginGate, { ok: false }>;
export type Failed = { ok: false; reason: "wrong" | "closed" } | Refused;
/** `device`: for the cookie that lets this browser have a count of its own from now on. */
export type SignInResult = { ok: true; token: string; session: Session; device?: string } | Failed;

/** Why a code goes to the log: to set the first password, or to open a held sign-in. */
export type CodeUse = "setup" | "held";

export class Access {
  private readonly sessions = new Map<string, Session>();
  private readonly confirmations = new Map<string, { session: Session; until: number }>();
  private readonly limiter: LoginLimiter;
  private readonly now: () => number;
  private readonly given: string | undefined;
  private readonly strict: boolean;
  private readonly announceCode: (code: string, use: CodeUse) => void;
  private logCode = generateCode();
  private announcedAt = -Infinity;

  constructor(
    private readonly settings: SettingsFile,
    options: { setupCode?: string; strict?: boolean; now?: () => number; announce?: (code: string, use: CodeUse) => void } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.strict = options.strict ?? false;
    this.announceCode = options.announce ?? (() => {});
    this.limiter = new LoginLimiter({ maxInFlight: 1, maxWaiting: 20, now: this.now });
    this.given = options.setupCode;
    if (this.given !== undefined && this.given.length < MIN_SETUP_CODE) {
      throw new Error(`SETUP_CODE must have at least ${MIN_SETUP_CODE} characters`);
    }
  }

  get hasPassword(): boolean {
    return !!this.settings.get().adminPassword;
  }

  /** At the start: the setup code goes to the log, unless the operator gave one or a password is set. */
  announceSetup(): void {
    if (!this.hasPassword && this.given === undefined) this.announce("setup");
  }

  private announce(use: CodeUse): void {
    const now = this.now();
    if (now - this.announcedAt < ANNOUNCE_MS) return;
    this.announcedAt = now;
    this.announceCode(this.logCode, use);
  }

  private fromLog(typed: unknown): boolean {
    return typeof typed === "string" && same(plainCode(typed), plainCode(this.logCode));
  }

  /** Trade the setup code for a session that may set the password. */
  async enterCode(address: string, typed: string): Promise<SignInResult> {
    if (this.hasPassword) return { ok: false, reason: "closed" };
    if (this.fromLog(typed)) return { ok: true, ...this.open("setup") };
    const gate = await this.limiter.begin(address, "code");
    if (!gate.ok) {
      this.announce("setup");
      return gate;
    }
    const right = this.given !== undefined && same(typed.trim(), this.given) && !this.hasPassword;
    gate.finish(right ? "accepted" : "refused");
    return right ? { ok: true, ...this.open("setup") } : { ok: false, reason: "wrong" };
  }

  /** Set the first password. The code and every session that came in with it end. */
  async setFirstPassword(password: string): Promise<SignInResult> {
    if (this.hasPassword) return { ok: false, reason: "closed" };
    const hash = await hashPassword(password);
    // Someone else may have been faster, here or in another container.
    if (!this.settings.update((current) => (current.adminPassword ? null : { adminPassword: hash }))) return { ok: false, reason: "closed" };
    this.renewCode();
    return { ok: true, ...this.open("admin"), device: this.newDevice() };
  }

  /**
   * Sign in with the password. `device` is the cookie of a browser that signed
   * in before, `code` the one from the log: either has a count apart from the
   * address's, so tries of others at the same address don't hold it.
   */
  async signIn(address: string, password: string, with_: { device?: string; code?: unknown } = {}): Promise<SignInResult> {
    const code = this.fromLog(with_.code);
    const device = code ? "log" : this.deviceId(with_.device);
    const checked = await this.checkPassword(device ? `device ${device}` : address, password, !!device);
    if (!checked.ok) {
      if ("status" in checked) this.announce("held");
      return checked;
    }
    if (code) this.renewCode();
    return { ok: true, ...this.open("admin"), device: this.newDevice() };
  }

  /** The password typed again in a session that is already signed in: a proof for one change. */
  async confirm(session: Session, password: string): Promise<{ ok: true; confirmation: string } | Failed> {
    const checked = await this.checkPassword(`session ${session.csrf}`, password, true);
    if (!checked.ok) return checked;
    const now = this.now();
    session.confirmedAt = now;
    for (const [key, c] of this.confirmations) if (c.until <= now) this.confirmations.delete(key);
    const confirmation = crypto.randomBytes(32).toString("base64url");
    this.confirmations.set(this.key(confirmation), { session, until: now + CONFIRMATION_MS });
    return { ok: true, confirmation };
  }

  /** Whether this session may change a mail server now. A proof is used up by asking. */
  mayChange(session: Session, confirmation: unknown): boolean {
    return this.proven(session, confirmation) || (!this.strict && this.typedLately(session));
  }

  /**
   * Whether this session may make the proxy connect to servers of its choice
   * (finding and testing). For a quarter of an hour after the password was
   * typed the session alone is enough, also next to Bulwark: a script of the
   * webmail could then probe for mail servers, within the limits on tests, but
   * changes nothing and gets nobody's password.
   */
  mayTest(session: Session, confirmation: unknown): boolean {
    return this.typedLately(session) || this.proven(session, confirmation);
  }

  private proven(session: Session, confirmation: unknown): boolean {
    if (typeof confirmation !== "string") return false;
    const key = this.key(confirmation);
    const found = this.confirmations.get(key);
    this.confirmations.delete(key);
    return !!found && found.session === session && found.until > this.now();
  }

  private typedLately(session: Session): boolean {
    return this.now() - session.confirmedAt < CONFIRM_MS;
  }

  /** Replace the password. Every session ends; the caller gets a new one. */
  async changePassword(session: Session, current: string, next: string): Promise<SignInResult> {
    const before = this.settings.get().adminPassword;
    const checked = await this.checkPassword(`session ${session.csrf}`, current, true);
    if (!checked.ok) return checked;
    const hash = await hashPassword(next);
    if (!this.settings.update((now) => (now.adminPassword === before ? { adminPassword: hash } : null))) return { ok: false, reason: "closed" };
    return { ok: true, ...this.open("admin"), device: this.newDevice() };
  }

  private async checkPassword(who: string, password: string, known: boolean): Promise<{ ok: true } | Failed> {
    const gate = await this.limiter.begin(who, "password", { known });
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

  private renewCode(): void {
    this.logCode = generateCode();
    this.announcedAt = -Infinity;
  }

  // A browser that signed in before is known by an id with a MAC under the
  // password's hash, so changing the password forgets them all.
  private deviceMac(id: string): string {
    return crypto.createHmac("sha256", this.settings.get().adminPassword ?? crypto.randomBytes(32)).update(`known browser ${id}`).digest("base64url");
  }

  private newDevice(): string {
    const id = crypto.randomBytes(16).toString("base64url");
    return `${id}.${this.deviceMac(id)}`;
  }

  private deviceId(cookie: string | undefined): string | null {
    const [id, mac, ...more] = (cookie ?? "").split(".");
    return id && mac && !more.length && same(mac, this.deviceMac(id)) ? id : null;
  }

  private open(kind: Session["kind"]): { token: string; session: Session } {
    const token = crypto.randomBytes(32).toString("base64url");
    const now = this.now();
    const password = this.settings.get().adminPassword;
    const session: Session = { kind, csrf: crypto.randomBytes(32).toString("base64url"), createdAt: now, lastSeen: now, confirmedAt: now, password };
    for (const [key, s] of this.sessions) if (this.ended(s)) this.sessions.delete(key);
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
    if (this.ended(session)) {
      this.sessions.delete(key);
      return null;
    }
    session.lastSeen = this.now();
    return session;
  }

  csrfMatches(session: Session, header: unknown): boolean {
    return typeof header === "string" && same(header, session.csrf);
  }

  close(token: string | undefined): void {
    if (token) this.sessions.delete(this.key(token));
  }

  private ended(s: Session): boolean {
    const now = this.now();
    return now - s.lastSeen >= IDLE_MS || now - s.createdAt >= MAX_AGE_MS || s.password !== this.settings.get().adminPassword;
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
