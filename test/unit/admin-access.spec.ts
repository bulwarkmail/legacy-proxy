// Who gets into the proxy's own page, with a clock the test moves.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Access, CONFIRM_MS, CONFIRMATION_MS, IDLE_MS, MAX_AGE_MS, secretSetting } from "../../src/admin/access.js";
import { hashPassword, verifyPassword } from "../../src/admin/password.js";
import { SettingsFile } from "../../src/admin/settings.js";

const PASSWORD = "correct horse battery";
let dir: string;
let now: number;
/** What went to the log: the use and the code. */
let announced: { code: string; use: string }[];
const announce = (code: string, use: string) => void announced.push({ code, use });
const access = (setupCode?: string) => {
  const a = new Access(new SettingsFile(dir), { setupCode, now: () => now, announce });
  a.announceSetup();
  return a;
};
/** With PASSWORD set, hashed at a fraction of the usual cost to keep the tests quick. */
async function withPassword(strict = false): Promise<Access> {
  const hash = await hashPassword(PASSWORD, { N: 1024, r: 8, p: 1 });
  const settings = new SettingsFile(dir);
  settings.update(() => ({ adminPassword: hash }));
  return new Access(settings, { now: () => now, strict, announce });
}
const lastCode = () => announced.at(-1)!.code;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-access-"));
  now = 1_000_000;
  announced = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("the setup code", () => {
  it("lets in who typed it, however it is written, and nobody else", async () => {
    const a = access();
    const code = lastCode();
    expect(announced).toHaveLength(1);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/);
    expect(await a.enterCode("10.0.0.1", "0000-0000-0000")).toEqual({ ok: false, reason: "wrong" });
    expect(await a.enterCode("10.0.0.1", ` ${code.toLowerCase().replaceAll("-", " ")} `)).toMatchObject({ ok: true, session: { kind: "setup" } });
    access();
    expect(lastCode()).not.toBe(code);
  });

  it("stops wrong tries after ten from one address, but never the owner with the right one", async () => {
    const a = access();
    for (let i = 0; i < 10; i++) expect(await a.enterCode("10.0.0.1", `wrong-${i}`)).toEqual({ ok: false, reason: "wrong" });
    expect(await a.enterCode("10.0.0.1", "wrong-10")).toMatchObject({ ok: false, status: 429 });
    expect(await a.enterCode("10.0.0.1", lastCode())).toMatchObject({ ok: true });
  });

  it("ends when the password is set, with every other session it let in", async () => {
    const a = access();
    const code = lastCode();
    const mine = await a.enterCode("10.0.0.1", code);
    const theirs = await a.enterCode("10.0.0.2", code);
    if (!mine.ok || !theirs.ok) throw new Error("not let in");
    const set = await a.setFirstPassword(PASSWORD);
    expect(set).toMatchObject({ ok: true, session: { kind: "admin" } });
    expect(a.session(theirs.token)).toBeNull();
    expect(a.session(mine.token)).toBeNull();
    expect(await a.enterCode("10.0.0.2", code)).toEqual({ ok: false, reason: "closed" });
    expect(await a.setFirstPassword("another long one")).toEqual({ ok: false, reason: "closed" });
    announced = [];
    access();
    expect(announced).toEqual([]);
  });

  it("ends in every container on the volume once one of them set a password", async () => {
    const a = access("my-own-setup-code");
    const session = await a.enterCode("10.0.0.1", "my-own-setup-code");
    if (!session.ok) throw new Error("not let in");
    const code = generated(a);
    const other = access();
    await other.setFirstPassword(PASSWORD);
    expect(await a.enterCode("10.0.0.1", "my-own-setup-code")).toEqual({ ok: false, reason: "closed" });
    expect(await a.enterCode("10.0.0.1", code)).toEqual({ ok: false, reason: "closed" });
    expect(a.session(session.token)).toBeNull();
    expect(await a.setFirstPassword("a password of mine")).toEqual({ ok: false, reason: "closed" });
    expect(await a.signIn("10.0.0.1", PASSWORD)).toMatchObject({ ok: true });
  });

  it("lets only one of two people who both have it set the password", async () => {
    const a = access();
    const results = await Promise.all([a.setFirstPassword("the first password"), a.setFirstPassword("the second password")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("can be given, and is then compared as it is; the log gets one only when wrong tries hold the page", async () => {
    const a = access("my-own-setup-code");
    expect(announced).toEqual([]);
    expect(await a.enterCode("10.0.0.1", "MY-OWN-SETUP-CODE")).toMatchObject({ ok: false });
    expect(await a.enterCode("10.0.0.1", "my-own-setup-code")).toMatchObject({ ok: true });
    for (let i = 0; i < 11; i++) await a.enterCode("10.0.0.1", `wrong-${i}`);
    expect(await a.enterCode("10.0.0.1", "my-own-setup-code")).toMatchObject({ ok: false, status: 429 });
    expect(announced).toHaveLength(1);
    expect(await a.enterCode("10.0.0.1", lastCode())).toMatchObject({ ok: true });
    expect(() => access("short")).toThrow(/at least 12/);
  });

  it("is read from the variable or the file it names", () => {
    const file = path.join(dir, "code");
    fs.writeFileSync(file, "from-the-file\n");
    expect(secretSetting("SETUP_CODE", { SETUP_CODE_FILE: file })).toBe("from-the-file");
    expect(secretSetting("SETUP_CODE", { SETUP_CODE: "x", SETUP_CODE_FILE: file })).toBe("x");
    expect(secretSetting("SETUP_CODE", { SETUP_CODE_FILE: path.join(dir, "none") })).toBeUndefined();
  });
});

const generated = (a: Access) => (a as unknown as { logCode: string }).logCode;

describe("the admin password", () => {
  it("is kept as a salted hash, never as it is", async () => {
    const a = access();
    await a.setFirstPassword(PASSWORD);
    const saved = fs.readFileSync(path.join(dir, "settings.json"), "utf8");
    expect(saved).not.toContain(PASSWORD);
    expect(saved).toContain("scrypt$32768$8$3$");
    if (process.platform !== "win32") expect(fs.statSync(path.join(dir, "settings.json")).mode & 0o777).toBe(0o600);
    expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD));
    expect(await verifyPassword(PASSWORD, "plain$1$1$1$a$b")).toBe(false);
  });

  // Behind a reverse proxy without TRUST_PROXY the stranger and the owner have one address.
  it("can't be guessed more than ten times in a quarter of an hour, and that keeps nobody out who has the log", async () => {
    const a = await withPassword();
    for (let i = 0; i < 10; i++) expect(await a.signIn("10.0.0.1", "wrong")).toEqual({ ok: false, reason: "wrong" });
    // Held, the right password included: an answer would tell a stranger that it is right.
    expect(await a.signIn("10.0.0.1", PASSWORD)).toMatchObject({ ok: false, status: 429 });
    expect(announced).toEqual([{ code: expect.any(String), use: "held" }]);
    const code = lastCode();
    expect(await a.signIn("10.0.0.1", PASSWORD, { code: "0000-0000-0000" })).toMatchObject({ ok: false, status: 429 });
    expect(await a.signIn("10.0.0.1", "wrong", { code })).toEqual({ ok: false, reason: "wrong" });
    expect(await a.signIn("10.0.0.1", PASSWORD, { code })).toMatchObject({ ok: true });
    // Used up.
    expect(await a.signIn("10.0.0.1", PASSWORD, { code })).toMatchObject({ ok: false, status: 429 });
  });

  it("can be typed in a browser that signed in before, whatever strangers at the same address do", async () => {
    const a = await withPassword();
    const before = await a.signIn("10.0.0.1", PASSWORD);
    if (!before.ok) throw new Error("not signed in");
    for (let i = 0; i < 12; i++) await a.signIn("10.0.0.1", "wrong", { device: `forged${i}.${"x".repeat(43)}` });
    expect(await a.signIn("10.0.0.1", PASSWORD)).toMatchObject({ ok: false, status: 429 });
    expect(await a.signIn("10.0.0.1", PASSWORD, { device: before.device })).toMatchObject({ ok: true });
    // The cookie buys tries, not endless ones.
    for (let i = 0; i < 10; i++) await a.signIn("10.0.0.1", "wrong", { device: before.device });
    expect(await a.signIn("10.0.0.1", PASSWORD, { device: before.device })).toMatchObject({ ok: false, status: 429 });
  });

  it("ends every other session when it changes, needs the old one, and forgets the browsers", async () => {
    const a = await withPassword();
    const thief = await a.signIn("10.0.0.9", PASSWORD);
    const owner = await a.signIn("10.0.0.1", PASSWORD);
    if (!thief.ok || !owner.ok) throw new Error("not signed in");
    expect(await a.changePassword(owner.session, "wrong", "a new password")).toEqual({ ok: false, reason: "wrong" });
    expect(a.session(thief.token)).not.toBeNull();
    const changed = await a.changePassword(owner.session, PASSWORD, "a new password");
    if (!changed.ok) throw new Error("not changed");
    expect(a.session(thief.token)).toBeNull();
    expect(a.session(changed.token)).not.toBeNull();
    for (let i = 0; i < 10; i++) await a.signIn("10.0.0.1", "wrong");
    expect(await a.signIn("10.0.0.1", "a new password", { device: thief.device })).toMatchObject({ ok: false, status: 429 });
  });

  it("is really forgotten by the command, also under a running proxy that saves something after", async () => {
    const a = await withPassword();
    const s = await a.signIn("10.0.0.1", PASSWORD);
    if (!s.ok) throw new Error("not signed in");
    new SettingsFile(dir).update(() => ({ adminPassword: undefined })); // admin/reset-password.ts
    expect(a.session(s.token)).toBeNull();
    expect(a.hasPassword).toBe(false);
    expect(await a.signIn("10.0.0.1", PASSWORD)).toEqual({ ok: false, reason: "closed" });
    expect(await a.changePassword(s.session, PASSWORD, "a new password")).toEqual({ ok: false, reason: "closed" });
    expect(new SettingsFile(dir).get().adminPassword).toBeUndefined();
  });
});

describe("a session", () => {
  const signedIn = async (strict = false) => {
    const a = await withPassword(strict);
    const s = await a.signIn("10.0.0.1", PASSWORD);
    if (!s.ok) throw new Error("not signed in");
    return { a, ...s };
  };

  it("ends after half an hour without use and after twelve hours in any case", async () => {
    const { a, token } = await signedIn();
    now += IDLE_MS - 1;
    expect(a.session(token)).not.toBeNull();
    now += IDLE_MS;
    expect(a.session(token)).toBeNull();
    const again = await a.signIn("10.0.0.1", PASSWORD);
    if (!again.ok) throw new Error("not signed in");
    for (const end = now + MAX_AGE_MS; now + IDLE_MS / 2 < end; ) {
      now += IDLE_MS / 2;
      if (now < end) expect(a.session(again.token)).not.toBeNull();
    }
    now += IDLE_MS / 2;
    expect(a.session(again.token)).toBeNull();
  });

  it("needs the password again for changes and tests after a quarter of an hour", async () => {
    const { a, session } = await signedIn();
    expect(a.mayChange(session, undefined)).toBe(true);
    now += CONFIRM_MS;
    expect(a.mayChange(session, undefined)).toBe(false);
    expect(a.mayTest(session, undefined)).toBe(false);
    expect(await a.confirm(session, "wrong")).toEqual({ ok: false, reason: "wrong" });
    expect(a.mayChange(session, undefined)).toBe(false);
    expect(await a.confirm(session, PASSWORD)).toMatchObject({ ok: true });
    expect(a.mayChange(session, undefined)).toBe(true);
  });

  it("next to Bulwark needs it for every single change, and the proof works once, for that session", async () => {
    const { a, session } = await signedIn(true);
    expect(a.mayChange(session, undefined)).toBe(false);
    const other = await a.signIn("10.0.0.1", PASSWORD);
    const proof = async () => {
      const c = await a.confirm(session, PASSWORD);
      if (!c.ok) throw new Error("refused");
      return c.confirmation;
    };
    expect(a.mayChange(session, await proof())).toBe(true);
    expect(a.mayChange(session, undefined)).toBe(false);
    const used = await proof();
    expect(a.mayChange(session, used)).toBe(true);
    expect(a.mayChange(session, used)).toBe(false);
    if (!other.ok) throw new Error("not signed in");
    expect(a.mayChange(other.session, await proof())).toBe(false);
    const late = await proof();
    now += CONFIRMATION_MS;
    expect(a.mayChange(session, late)).toBe(false);
  });
});
