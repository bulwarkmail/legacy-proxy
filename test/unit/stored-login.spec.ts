// A stored login goes only where it was accepted. Changing a mail server's
// settings must not hand anybody's password to another host.

import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { sealPlace, seal } from "../../src/auth/credentials.js";
import { LoginForOtherServer, mustSignInAgain, storedLogin, tie } from "../../src/auth/storedLogin.js";
import type { AppConfig, ProviderConfig } from "../../src/util/config.js";

const before: ProviderConfig = {
  domains: ["a.example"],
  imap: { host: "mail.a.example", port: 993, secure: true },
  smtp: { host: "mail.a.example", port: 587, starttls: true },
  sieve: { host: "mail.a.example", port: 4190, starttls: true },
  carddav: { host: "mail.a.example", port: 443, secure: true, basePath: "/.well-known/carddav" },
  caldav: null,
  auth: { mech: ["PLAIN"] },
};
const services = ["imap", "smtp", "sieve", "carddav"] as const;
const withService = (service: (typeof services)[number], change: object): ProviderConfig => ({ ...before, [service]: { ...before[service], ...change } });

describe("a change of a mail server's settings", () => {
  it.each(services)("counts when %s goes to another host or port, or loses its encryption", (service) => {
    expect(mustSignInAgain(before, withService(service, { host: "evil.example" }))).toBe(true);
    expect(mustSignInAgain(before, withService(service, { port: 1234 }))).toBe(true);
    expect(mustSignInAgain(before, withService(service, { secure: false, starttls: false, allowPlaintext: true }))).toBe(true);
  });

  it("counts for TLS that becomes STARTTLS, a new service, and another path on the same web server", () => {
    expect(mustSignInAgain(before, withService("imap", { secure: false, starttls: true }))).toBe(true);
    expect(mustSignInAgain(before, { ...before, caldav: { host: "mail.a.example", port: 443, secure: true } })).toBe(true);
    expect(mustSignInAgain(before, withService("carddav", { basePath: "/~mallory/" }))).toBe(true);
    expect(mustSignInAgain(before, withService("carddav", { principalPath: "/~mallory/" }))).toBe(true);
  });

  it("doesn't count when the login goes to fewer places, better encrypted, or the same ones", () => {
    expect(mustSignInAgain(before, { ...before, domains: ["b.example"] })).toBe(false);
    expect(mustSignInAgain(before, { ...before, sieve: null, carddav: null })).toBe(false);
    expect(mustSignInAgain(before, withService("smtp", { starttls: false, secure: true }))).toBe(false);
    expect(mustSignInAgain(before, withService("imap", { host: "MAIL.a.example", localPartLogin: true, checked: true }))).toBe(false);
  });
});

describe("a stored login", () => {
  const vaultKey = crypto.randomBytes(32);
  const row = (kind: string) => {
    const slug = `${kind}:anna`;
    const creds = tie({ mech: "PLAIN", username: "anna", password: "pw" }, before);
    return { slug, kind, vault: seal(vaultKey, sealPlace.account(slug), Buffer.from(JSON.stringify(creds))) };
  };
  const cfg = (p: ProviderConfig, providersFile: string | null, discovered = false) =>
    ({ vaultKey, providersFile, providers: discovered ? {} : { a: p }, discovered: new Map(discovered ? [["a.example", p]] : []) }) as unknown as AppConfig;
  const moved = withService("imap", { host: "evil.example" });

  it("is not read for the new host, whoever still holds the account's row", () => {
    expect(storedLogin(cfg(before, null), row("a")).creds.password).toBe("pw");
    expect(() => storedLogin(cfg(moved, null), row("a"))).toThrow(LoginForOtherServer);
  });

  it("is not read for other servers discovery finds for the domain", () => {
    expect(() => storedLogin(cfg(moved, "/providers.json", true), row("discovered:a.example"))).toThrow(LoginForOtherServer);
  });

  it("goes where a providers file says, which the operator edits by hand", () => {
    expect(storedLogin(cfg(moved, "/providers.json"), row("a")).provider.imap.host).toBe("evil.example");
  });
});
