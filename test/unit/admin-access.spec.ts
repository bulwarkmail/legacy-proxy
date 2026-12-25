// Who gets into the proxy's own page, with a clock the test moves.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Access, CONFIRM_MS, IDLE_MS, MAX_AGE_MS, secretSetting } from "../../src/admin/access.js";
import { hashPassword, verifyPassword } from "../../src/admin/password.js";
import { SettingsFile } from "../../src/admin/settings.js";

const PASSWORD = "correct horse battery";
let dir: string;
let now: number;
const access = (setupCode?: string) => new Access(new SettingsFile(dir), { setupCode, now: () => now });
/** With PASSWORD set, hashed at a fraction of the usual cost to keep the tests quick. */
async function withPassword(): Promise<Access> {
  const settings = new SettingsFile(dir);
  settings.update({ adminPassword: await hashPassword(PASSWORD, { N: 1024, r: 8, p: 1 }) });
  return new Access(settings, { now: () => now });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-access-"));
  now = 1_000_000;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("the setup code", () => {
  it("lets in who typed it, however it is written, and nobody else", async () => {
    const a = access();
    const code = a.printedCode!;
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/);
    expect(await a.enterCode("10.0.0.1", "0000-0000-0000")).toEqual({ ok: false, reason: "wrong" });
    expect(await a.enterCode("10.0.0.1", ` ${code.toLowerCase().replaceAll("-", " ")} `)).toMatchObject({ ok: true, session: { kind: "setup" } });
    expect(access().printedCode).not.toBe(code);
  });

  it("stops after ten wrong tries from one address, the right code included, and leaves others alone", async () => {
    const a = access();
    for (let i = 0; i < 10; i++) expect(await a.enterCode("10.0.0.1", `wrong-${i}`)).toEqual({ ok: false, reason: "wrong" });
    expect(await a.enterCode("10.0.0.1", a.printedCode!)).toMatchObject({ ok: false, status: 429 });
    expect(await a.enterCode("10.0.0.2", a.printedCode!)).toMatchObject({ ok: true });
    now += 15 * 60_000 + 1;
    expect(await a.enterCode("10.0.0.1", a.printedCode!)).toMatchObject({ ok: true });
  });

  it("ends when the password is set, with every other session it let in", async () => {
    const a = access();
    const code = a.printedCode!;
    const mine = await a.enterCode("10.0.0.1", code);
    const theirs = await a.enterCode("10.0.0.2", code);
    if (!mine.ok || !theirs.ok) throw new Error("not let in");
    const set = await a.setFirstPassword(PASSWORD);
    expect(set).toMatchObject({ ok: true, session: { kind: "admin" } });
    expect(a.session(theirs.token)).toBeNull();
    expect(a.session(mine.token)).toBeNull();
    expect(await a.enterCode("10.0.0.2", code)).toEqual({ ok: false, reason: "closed" });
    expect(await a.setFirstPassword("another long one")).toEqual({ ok: false, reason: "closed" });
    expect(access().printedCode).toBeNull();
  });

  it("lets only one of two people who both have it set the password", async () => {
    const a = access();
    const results = await Promise.all([a.setFirstPassword("the first password"), a.setFirstPassword("the second password")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("can be given, and is then not printed and compared as it is", async () => {
    const a = access("my-own-setup-code");
    expect(a.printedCode).toBeNull();
    expect(await a.enterCode("10.0.0.1", "MY-OWN-SETUP-CODE")).toMatchObject({ ok: false });
    expect(await a.enterCode("10.0.0.1", "my-own-setup-code")).toMatchObject({ ok: true });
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

  it("stops after ten wrong ones from one address", async () => {
    const a = await withPassword();
    for (let i = 0; i < 10; i++) expect(await a.signIn("10.0.0.1", "wrong")).toEqual({ ok: false, reason: "wrong" });
    expect(await a.signIn("10.0.0.1", PASSWORD)).toMatchObject({ ok: false, status: 429 });
    expect(await a.signIn("10.0.0.2", PASSWORD)).toMatchObject({ ok: true });
  });

  it("ends every other session when it changes, and needs the old one", async () => {
    const a = await withPassword();
    const thief = await a.signIn("10.0.0.9", PASSWORD);
    if (!thief.ok) throw new Error("not signed in");
    expect(await a.changePassword("10.0.0.1", "wrong", "a new password")).toEqual({ ok: false, reason: "wrong" });
    expect(a.session(thief.token)).not.toBeNull();
    const changed = await a.changePassword("10.0.0.1", PASSWORD, "a new password");
    if (!changed.ok) throw new Error("not changed");
    expect(a.session(thief.token)).toBeNull();
    expect(a.session(changed.token)).not.toBeNull();
    expect(await a.signIn("10.0.0.1", PASSWORD)).toEqual({ ok: false, reason: "wrong" });
  });
});

describe("a session", () => {
  const signedIn = async () => {
    const a = await withPassword();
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

  it("needs the password again for changes after a quarter of an hour", async () => {
    const { a, session } = await signedIn();
    expect(a.isConfirmed(session)).toBe(true);
    now += CONFIRM_MS;
    expect(a.isConfirmed(session)).toBe(false);
    expect(await a.confirm("10.0.0.1", session, "wrong")).toEqual({ ok: false, reason: "wrong" });
    expect(a.isConfirmed(session)).toBe(false);
    expect(await a.confirm("10.0.0.1", session, PASSWORD)).toEqual({ ok: true });
    expect(a.isConfirmed(session)).toBe(true);
  });
});
