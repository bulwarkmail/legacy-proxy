import { afterEach, describe, expect, it } from "vitest";
import { resolveProvider, validateProviders } from "../../src/auth/providers.js";
import { fromProvider, newServerId, parseServer, toProvider, type NewMailServer } from "../../src/admin/servers.js";
import { readQuery } from "../../src/admin/suggest.js";
import { AdminService } from "../../src/admin/service.js";
import type { SettingsFile } from "../../src/admin/settings.js";
import type { AppConfig } from "../../src/util/config.js";

const typed = () => ({
  domains: ["Example.com", "@example.com", "müller.example"],
  imap: { host: " Mail.Example.com. ", port: 993, security: "tls" },
  smtp: { host: "10.0.0.5", port: 587, security: "starttls", login: "name" },
  sieve: null,
  carddav: { host: "mail.example.com", port: 443, security: "tls" },
  caldav: { host: "fd00::5", port: 80, security: "none", path: "/dav/cal/" },
});
const parsed = (raw: unknown): NewMailServer => {
  const r = parseServer(raw);
  if ("problems" in r) throw new Error(JSON.stringify(r.problems));
  return r.server;
};
const fields = (raw: unknown) => {
  const r = parseServer(raw);
  return "problems" in r ? r.problems.map((p) => `${p.field} ${p.code}`) : [];
};

afterEach(() => {
  delete process.env.SECRET_THING;
});

describe("a mail server typed on the page", () => {
  it("is cleaned up, and survives the way into the configuration and back", () => {
    const server = parsed(typed());
    expect(server.domains).toEqual(["example.com", "xn--mller-kva.example"]);
    expect(server.imap).toEqual({ host: "mail.example.com", port: 993, security: "tls", login: "address" });
    expect(server.carddav?.path).toBe("/.well-known/carddav");
    const provider = toProvider(server);
    validateProviders({ x: provider });
    expect(provider.caldav).toMatchObject({ host: "[fd00::5]", secure: false, allowPlaintext: true, basePath: "/dav/cal/" });
    expect(fromProvider("x", provider, server.domains)).toEqual({ id: "x", ...server });
  });

  it("keeps who sends invitations, which only a calendar server has", () => {
    const raw = { ...typed(), caldav: { ...typed().caldav, invitations: "server" }, carddav: { ...typed().carddav, invitations: "server" } };
    const server = parsed(raw);
    expect([server.caldav?.invitations, server.carddav?.invitations]).toEqual(["server", undefined]);
    const cfg = { providers: { x: toProvider(server) }, defaultProvider: "x" } as unknown as AppConfig;
    expect(resolveProvider(cfg, "x").caldav?.invitations).toBe("server");
    expect(fromProvider("x", cfg.providers.x!, server.domains)).toEqual({ id: "x", ...server });
    expect(parsed({ ...raw, caldav: { ...raw.caldav, invitations: "auto" } }).caldav).not.toHaveProperty("invitations");
    expect(fields({ ...raw, caldav: { ...raw.caldav, invitations: "radicale" } })).toEqual(["caldav.invitations invitations"]);
    const wrong = { ...cfg.providers.x!, caldav: { ...cfg.providers.x!.caldav!, invitations: "none" as never } };
    expect(() => validateProviders({ x: wrong })).toThrow(/caldav: "invitations" must be one of/);
  });

  it("keeps how calendars and address books are shared", () => {
    const raw = { ...typed(), caldav: { ...typed().caldav, sharing: "owncloud" }, carddav: { ...typed().carddav, sharing: "off" } };
    const server = parsed(raw);
    expect([server.caldav?.sharing, server.carddav?.sharing]).toEqual(["owncloud", "off"]);
    const provider = toProvider(server);
    expect([provider.caldav?.sharing, provider.carddav?.sharing]).toEqual(["owncloud", "off"]);
    expect(fromProvider("x", provider, server.domains)).toEqual({ id: "x", ...server });
    expect(parsed({ ...raw, caldav: { ...raw.caldav, sharing: "auto" } }).caldav).not.toHaveProperty("sharing");
    expect(fields({ ...raw, carddav: { ...raw.carddav, sharing: "nextcloud" } })).toEqual(["carddav.sharing sharing"]);
    const wrong = { ...provider, carddav: { ...provider.carddav!, sharing: "on" as never } };
    expect(() => validateProviders({ x: wrong })).toThrow(/carddav: "sharing" must be one of/);
  });

  it("is refused with the field that is wrong", () => {
    expect(fields({})).toEqual(["imap.host required", "smtp.host required"]);
    expect(fields({ ...typed(), imap: { host: "mail example", port: 70000, security: "ssl", login: "x" } })).toEqual([
      "imap.host host",
      "imap.port port",
      "imap.security security",
      "imap.login login",
    ]);
    expect(fields({ ...typed(), domains: ["localhost"] })).toEqual(["domains domain"]);
    expect(fields({ ...typed(), carddav: { host: "a.example", port: 443, security: "starttls", path: "dav" } })).toEqual(["carddav.security security", "carddav.path path"]);
    for (const host of ["http://a.example", "a.example/x", "a.example:993", "a@b.example", "999.1.1.1", "$HOME", "a\r\nb"]) {
      expect(fields({ ...typed(), imap: { host, port: 993, security: "tls" } }), host).toEqual(["imap.host host"]);
    }
  });

  // $NAMES in providers.json are filled in from the environment. Typed on the
  // page they would hand a key to whatever server the path is sent to.
  it("can't pull a value out of the environment", () => {
    process.env.SECRET_THING = "leaked";
    for (const path of ["/$SECRET_THING", "/a?b=$SECRET_THING", "/${SECRET_THING}"]) {
      expect(fields({ ...typed(), carddav: { host: "a.example", port: 443, security: "tls", path } }), path).toEqual(["carddav.path path"]);
    }
    const cfg = { providers: { x: toProvider(parsed(typed())) }, defaultProvider: "x" } as unknown as AppConfig;
    expect(JSON.stringify(resolveProvider(cfg, "x"))).not.toContain("leaked");
  });

  it("gets an id of its own", () => {
    const server = parsed({ ...typed(), domains: [] });
    expect(newServerId(server, () => false)).toBe("mail-example-com");
    expect(newServerId(server, (id) => id === "mail-example-com")).toBe("mail-example-com-2");
  });
});

describe("what someone types to find their mail server", () => {
  it.each([
    ["Anna@Example.com ", { domain: "example.com", host: null }],
    ["example.com", { domain: "example.com", host: "example.com" }],
    ["mail.example.com", { domain: null, host: "mail.example.com" }],
    ["https://mail.example.com:8443/webmail?x", { domain: null, host: "mail.example.com" }],
    ["mail.example.com:993", { domain: null, host: "mail.example.com" }],
    ["192.168.1.10", { domain: null, host: "192.168.1.10" }],
    ["[fd00::1]:993", { domain: null, host: "fd00::1" }],
    ["fd00::1", { domain: null, host: "fd00::1" }],
    ["dovecot", { domain: null, host: "dovecot" }],
    ["anna@", null],
    ["not a name", null],
    ["", null],
  ])("%s", (query, expected) => {
    expect(readQuery(query)).toEqual(expected);
  });
});

describe("the check of all mail servers", () => {
  it("runs with more services than the tests of ten minutes, once", async () => {
    // Nothing listens on port 1.
    const closed = { host: "127.0.0.1", port: 1, security: "none" };
    const provider = toProvider(parsed({ domains: [], imap: closed, smtp: closed, sieve: null, carddav: null, caldav: null }));
    const cfg = {
      providersFile: "providers.json",
      providers: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`s${i}`, provider])),
    } as unknown as AppConfig;
    const hooks = { changed: () => 0, removed: () => {}, gone: () => {} };
    const service = new AdminService(cfg, {} as SettingsFile, { gmail: false, hooks, accounts: () => [] });
    const checked = await service.check();
    expect(checked.map((s) => s.id)).toEqual(Object.keys(cfg.providers));
    expect(checked.flatMap((s) => s.services).filter((s) => s.problem)).toHaveLength(102);
    await expect(service.check()).rejects.toMatchObject({ status: 429 });
  }, 30_000);
});
