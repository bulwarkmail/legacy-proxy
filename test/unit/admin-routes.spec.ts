// The real server with no configuration at all, asked over HTTP the way a
// browser, an attacker's page and Bulwark's server would.

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { startFakeImap, type FakeImap } from "./fake-imap.js";

const CODE = "a-setup-code-for-this-test";
const PASSWORD = "correct horse battery";
const TOKEN = "t".repeat(43);
const API = "/api/admin/v1";

let imap: FakeImap;
let app: FastifyInstance;
let dir: string;

beforeAll(async () => {
  imap = await startFakeImap({ "uma@test.local": "pw", "max@other.test": "pw2" });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-admin-"));
  for (const name of ["VAULT_KEY", "SESSION_HMAC_KEY", "PUBLIC_URL", "DEFAULT_PROVIDER", "GMAIL_OAUTH_CLIENT_FILE", "TRUST_PROXY", "DISCOVERY"]) delete process.env[name];
  Object.assign(process.env, {
    PORT: "0",
    LISTEN_HOST: "127.0.0.1",
    DATA_DIR: dir,
    PROVIDERS_FILE: path.join(dir, "none.json"),
    SETUP_CODE: CODE,
    ADMIN_API_TOKEN: TOKEN,
    LOG_LEVEL: "silent",
  });
  ({ app } = (await import("../../src/server.js")) as unknown as { app: FastifyInstance });
  await app.ready();
}, 60_000);
afterAll(async () => {
  await app.close();
  await imap.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

interface Browser {
  cookie?: string;
  csrf?: string;
  from?: string;
}
async function page(b: Browser, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method,
    url: `/proxy/api/${url}`,
    remoteAddress: b.from ?? "10.1.0.1",
    ...(payload ? { payload } : {}),
    headers: { ...(b.cookie ? { cookie: b.cookie } : {}), ...(b.csrf ? { "x-csrf-token": b.csrf } : {}), ...headers },
  });
  const set = [res.headers["set-cookie"] ?? []].flat().map((c) => c.split(";")[0]!);
  if (set.length) b.cookie = set.join("; ");
  const body = res.body ? res.json() : null;
  if (body?.csrf) b.csrf = body.csrf;
  return { status: res.statusCode, body, headers: res.headers };
}
/** The page's way to change a server: the password typed again, then the change with the proof of it. */
async function change(b: Browser, method: "POST" | "PUT" | "DELETE", url: string, payload?: object) {
  const { body } = await page(b, "POST", "confirm", { password: PASSWORD });
  return page(b, method, url, payload, { "x-confirmation": body.confirmation });
}
const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, headers: Record<string, string> = {}) =>
  app.inject({ method, url: API + url, ...(payload ? { payload } : {}), headers: { authorization: `Bearer ${TOKEN}`, ...headers } });

const server = (domains: string[] = []) => ({
  domains,
  imap: { host: "127.0.0.1", port: imap.port, security: "none" },
  smtp: { host: "127.0.0.1", port: 1, security: "none" },
  sieve: null,
  carddav: null,
  caldav: null,
});
const signIn = (username: string, password: string, headers = {}) => app.inject({ method: "POST", url: "/api/login", payload: { username, password }, headers });

describe("before the setup", () => {
  it("starts with its own keys and says that nothing is set up", async () => {
    expect(fs.readdirSync(dir)).toEqual(expect.arrayContaining(["vault.key", "session.key", "proxy.db"]));
    expect((await api("GET", "/state")).json()).toMatchObject({ api: 1, configured: false, adminPassword: false, servers: { source: "app", editable: true, count: 0 } });
    expect((await signIn("uma@test.local", "pw")).statusCode).toBe(401);
  });

  it("shows a stranger the code screen and nothing else", async () => {
    const stranger: Browser = {};
    expect((await page(stranger, "GET", "session")).body).toEqual({ state: "code" });
    expect((await page(stranger, "GET", "overview")).status).toBe(401);
    for (const [method, url] of [["POST", "test"], ["POST", "suggest"], ["POST", "check"], ["POST", "servers"], ["PUT", "servers/x"], ["DELETE", "servers/x"], ["POST", "password"], ["POST", "confirm"], ["POST", "change-password"]] as const) {
      const res = await page(stranger, method, url, { query: "example.com", password: PASSWORD, server: server(), username: "a" });
      expect(res.status, url).toBe(401);
    }
    expect(imap.lines).toEqual([]);
  });

  it("takes no code from another site", async () => {
    const res = await page({}, "POST", "code", { code: CODE }, { "sec-fetch-site": "cross-site" });
    expect(res.status).toBe(403);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("lets the code set a password, and do nothing else before that", async () => {
    const b: Browser = {};
    expect((await page(b, "POST", "code", { code: "wrong" })).status).toBe(401);
    expect((await page(b, "POST", "code", { code: CODE })).body.state).toBe("password");
    expect((await page(b, "POST", "test", { server: server(), username: "uma@test.local", password: "pw" })).status).toBe(401);
    expect(imap.lines).toEqual([]);
    expect((await page(b, "POST", "password", { password: "short" })).body.error.code).toBe("password_short");
  });
});

describe("the page", () => {
  const b: Browser = {};
  let id = "";
  beforeAll(async () => {
    await page(b, "POST", "code", { code: CODE });
    expect((await page(b, "POST", "password", { password: PASSWORD })).body.state).toBe("ready");
  });

  it("keeps its session in a cookie scripts and other sites don't get", async () => {
    const c: Browser = {};
    const plain = await page(c, "POST", "sign-in", { password: PASSWORD });
    const [session, known] = plain.headers["set-cookie"] as unknown as string[];
    expect(session).toMatch(/^bulwark_proxy=[\w-]{43}; Path=\/proxy; HttpOnly; SameSite=Strict$/);
    expect(known).toMatch(/^bulwark_proxy_known=[\w-]+\.[\w-]+; Path=\/proxy; HttpOnly; SameSite=Strict; Max-Age=31536000$/);
    const https = await page({}, "POST", "sign-in", { password: PASSWORD }, { "x-forwarded-proto": "https" });
    for (const cookie of https.headers["set-cookie"] as unknown as string[]) expect(cookie).toMatch(/; Secure/);
    expect((await page(c, "POST", "sign-out", {})).status).toBe(204);
    c.cookie = session!.split(";")[0]!;
    expect((await page(c, "GET", "overview")).status).toBe(401);
  });

  it("answers no other origin, and changes nothing without the session's second token", async () => {
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/proxy/api/servers",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "x-csrf-token,content-type" },
    });
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    const read = await page(b, "GET", "session", undefined, { origin: "https://evil.example" });
    expect(read.headers["access-control-allow-origin"]).toBeUndefined();
    const forged = { cookie: b.cookie! };
    expect((await page({ ...forged }, "POST", "servers", server())).status).toBe(403);
    expect((await page({ ...forged, csrf: "x".repeat(43) }, "POST", "servers", server())).status).toBe(403);
    expect((await page({ ...b }, "POST", "servers", server(), { "sec-fetch-site": "same-site" })).status).toBe(403);
    // A form can send text, not JSON.
    const { confirmation } = (await page(b, "POST", "confirm", { password: PASSWORD })).body;
    const form = await app.inject({ method: "POST", url: "/proxy/api/servers", payload: JSON.stringify(server()), headers: { cookie: b.cookie!, "x-csrf-token": b.csrf!, "x-confirmation": confirmation, "content-type": "text/plain" } });
    expect(form.statusCode).toBe(415);
    expect((await api("GET", "/state")).json().servers.count).toBe(0);
  });

  it("is served under a policy that allows only its own files", async () => {
    const html = await app.inject({ method: "GET", url: "/proxy/", headers: { "accept-language": "de-DE,de;q=0.9,en;q=0.5" } });
    expect(html.body).toContain('lang="de"');
    const csp = String(html.headers["content-security-policy"]);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/unsafe|https?:|\*/);
    expect(html.body).not.toMatch(/https?:\/\/|<script>|style=/);
    for (const file of ["app.js", "style.css", "logo.svg"]) expect((await app.inject({ url: `/proxy/${file}` })).statusCode, file).toBe(200);
    for (const file of ["messages/en.json", "..%2fpackage.json", "%2e%2e/package.json"]) expect((await app.inject({ url: `/proxy/${file}` })).statusCode, file).toBe(404);
    expect((await app.inject({ url: "/" })).headers.location).toBe("/proxy/");
  });

  it("tests with a login it neither keeps nor offers twice when it is wrong", async () => {
    const wrong = await page(b, "POST", "test", { server: { ...server(), sieve: { host: "127.0.0.1", port: 1, security: "none" } }, username: "uma@test.local", password: "nope-nope" });
    expect(wrong.body.ok).toBe(false);
    expect(wrong.body.results.map((r: { service: string; status: string; code?: string }) => [r.service, r.status, r.code])).toEqual([
      ["imap", "failed", "wrong_password"],
      ["smtp", "skipped", "sign_in_first"],
      ["sieve", "skipped", "sign_in_first"],
    ]);
    expect(imap.failedLogins).toBe(1);
    const right = await page(b, "POST", "test", { server: server(), username: "uma@test.local", password: "pw" });
    expect(right.body.results).toMatchObject([
      { service: "imap", status: "ok" },
      { service: "smtp", status: "failed", code: "refused", params: { host: "127.0.0.1", port: 1 } },
    ]);
    for (const file of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, file)).includes("uma@test.local"), file).toBe(false);
  });

  it("never connects to link-local addresses", async () => {
    const at = { host: "169.254.169.254", port: 80, security: "none" };
    const res = await page(b, "POST", "test", { server: { ...server(), imap: at, smtp: { ...at, host: "::ffff:169.254.169.254" } }, username: "a", password: "b" });
    expect(res.body.results.map((r: { code: string }) => r.code)).toEqual(["address_blocked", "address_blocked"]);
  });

  // Bulwark is at the same address (the token is set): a script of the webmail
  // could use the cookie and read the second token, but has no password.
  it("changes nothing without the password typed for that very change", async () => {
    const session = { cookie: b.cookie!, csrf: (await page({ ...b }, "GET", "session")).body.csrf };
    for (const [method, url] of [["POST", "servers"], ["PUT", "servers/x"], ["DELETE", "servers/x"]] as const) {
      expect((await page({ ...session }, method, url, server())).body.error.code, url).toBe("confirm_password");
    }
    const { body } = await page({ ...session }, "POST", "confirm", { password: PASSWORD });
    expect((await page({ ...session }, "PUT", "servers/x", server(), { "x-confirmation": body.confirmation })).status).toBe(404);
    expect((await page({ ...session }, "PUT", "servers/x", server(), { "x-confirmation": body.confirmation })).status).toBe(403);
    expect((await page({ ...session }, "POST", "confirm", { password: "wrong" })).status).toBe(401);
  });

  it("tells when a reverse proxy it doesn't know makes everyone one address", async () => {
    expect((await page({}, "GET", "session")).body.sharedAddress).toBeUndefined();
    expect((await page({}, "GET", "session", undefined, { "x-forwarded-for": "203.0.113.9" })).body.sharedAddress).toBe(true);
  });

  it("puts a saved server in use at once, and signs people in through it", async () => {
    const saved = await change(b, "POST", "servers", server());
    expect(saved.status).toBe(201);
    id = saved.body.id;
    const login = await signIn("uma@test.local", "pw", { host: "mail.example.com", "x-forwarded-proto": "https" });
    expect(login.statusCode).toBe(200);
    expect(login.json().apiUrl).toBe("https://mail.example.com/jmap");
    const session = await app.inject({ url: "/jmap/session", headers: { authorization: `Bearer ${login.json().token}`, host: "mail.example.com", "x-forwarded-proto": "https" } });
    expect(session.json().downloadUrl).toMatch(/^https:\/\/mail\.example\.com\/jmap\/download\//);
    expect((await app.inject({ url: "/.well-known/jmap" })).headers.location).toBe("/jmap/session");
    expect((await page(b, "GET", "overview")).body.list).toMatchObject([{ id, domains: [], imap: { host: "127.0.0.1", security: "none" } }]);
  });

  it("keeps two servers apart by domain", async () => {
    expect((await change(b, "POST", "servers", server())).body.error).toMatchObject({ code: "everyone_taken", serverId: id });
    const second = await change(b, "POST", "servers", server(["other.test"]));
    expect(second.status).toBe(201);
    expect((await change(b, "PUT", `servers/${id}`, server(["other.test"]))).body.error.code).toBe("domain_taken");
    expect((await signIn("max@other.test", "pw2")).statusCode).toBe(200);
    expect((await change(b, "DELETE", `servers/${second.body.id}`)).status).toBe(204);
  });

  it("signs people out of a server that is removed, and forgets their logins", async () => {
    const token = (await signIn("uma@test.local", "pw")).json().token as string;
    const session = () => app.inject({ url: "/jmap/session", headers: { authorization: `Bearer ${token}` } });
    expect((await session()).statusCode).toBe(200);
    expect((await change(b, "DELETE", `servers/${id}`)).status).toBe(204);
    expect((await session()).statusCode).toBe(401);
    const { Store } = await import("../../src/state/store.js");
    const store = new Store(dir);
    expect(store.db.prepare("SELECT count(*) AS n FROM account").get()).toEqual({ n: 0 });
    store.close();
  });

  it("limits how often it opens connections, whoever asks", async () => {
    let refused;
    for (let i = 0; i < 60 && !refused; i++) {
      const res = await page(b, "POST", "test", { server: { ...server(), imap: { host: "127.0.0.1", port: 1, security: "none" } }, username: "a", password: "b" });
      if (res.status === 429) refused = res;
    }
    expect(refused?.headers["retry-after"]).toMatch(/^\d+$/);
    expect((await api("POST", "/test", { server: server(), username: "a", password: "b" })).statusCode).toBe(429);
  });
});

describe("the admin API", () => {
  it("needs its token, and gives no cookie session a way in", async () => {
    for (const authorization of ["", "Bearer ", "Bearer wrong", `Basic ${TOKEN}`, `Bearer ${TOKEN}x`]) {
      const res = await app.inject({ url: `${API}/state`, headers: { authorization } });
      expect(res.statusCode, authorization).toBe(401);
      expect(res.json().error.code).toBe("unauthorized");
    }
  });

  it("answers every mistake in the contract's shape, in the caller's language", async () => {
    const german = { "accept-language": "de" };
    const invalid = await api("POST", "/servers", { ...server(), imap: null }, german);
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error).toMatchObject({ code: "invalid", fields: [{ field: "imap.host", code: "required", message: "Diese Angabe fehlt." }] });
    expect((await api("PUT", "/servers/nope", server())).json().error.code).toBe("not_found");
    expect((await api("DELETE", "/servers/__proto__")).statusCode).toBe(404);
    expect((await api("GET", "/nothing")).json().error.code).toBe("not_found");
    expect((await api("POST", "/suggest", { query: "not a name" })).json().error).toMatchObject({ code: "invalid", fields: [{ field: "query" }] });
    const raw = (payload: string, type = "application/json") => app.inject({ method: "POST", url: `${API}/servers`, payload, headers: { authorization: `Bearer ${TOKEN}`, "content-type": type } });
    expect((await raw("{")).json().error.code).toBe("bad_request");
    expect((await raw("[]")).json().error.code).toBe("bad_request");
    expect((await raw("x", "application/octet-stream")).statusCode).toBe(415);
    expect((await raw(JSON.stringify({ domains: ["x".repeat(70_000)] }))).json().error.code).toBe("too_large");
  });

  it("keeps who sends invitations when a program that doesn't know the setting saves the server", async () => {
    const caldav = { host: "127.0.0.1", port: 5232, security: "none" };
    const saved = async (id: string, cal: object) => (await api("PUT", `/servers/${id}`, { ...server(["invitations.test"]), caldav: cal })).json().caldav.invitations;
    const { id } = (await api("POST", "/servers", { ...server(["invitations.test"]), caldav: { ...caldav, invitations: "server" } })).json();
    expect(await saved(id, { ...caldav, port: 5233 })).toBe("server");
    const listed = (await api("GET", "/servers")).json().servers as { id: string; caldav: { invitations?: string } }[];
    expect(listed.find((s) => s.id === id)?.caldav.invitations).toBe("server");
    expect(await saved(id, { ...caldav, host: "127.0.0.2" })).toBeUndefined();
    expect(await saved(id, { ...caldav, invitations: "proxy" })).toBe("proxy");
    // Automatic is a choice too, and no server says so by itself.
    expect(await saved(id, { ...caldav, invitations: "auto" })).toBeUndefined();
    expect(await saved(id, caldav)).toBeUndefined();
    expect((await api("GET", "/state")).json().invitationSenders).toEqual(["auto", "proxy", "server"]);
    expect((await api("DELETE", `/servers/${id}`)).statusCode).toBe(204);
  });

  it("keeps how collections are shared when a program that doesn't know the setting saves the server", async () => {
    const dav = { host: "127.0.0.1", port: 5232, security: "none" };
    const saved = async (id: string, card: object, cal: object) => {
      const s = (await api("PUT", `/servers/${id}`, { ...server(["sharing.test"]), carddav: card, caldav: cal })).json();
      return [s.carddav.sharing, s.caldav.sharing];
    };
    const { id } = (await api("POST", "/servers", { ...server(["sharing.test"]), carddav: { ...dav, sharing: "owncloud" }, caldav: { ...dav, sharing: "off" } })).json();
    expect(await saved(id, { ...dav, port: 5233 }, dav)).toEqual(["owncloud", "off"]);
    expect(await saved(id, { ...dav, host: "127.0.0.2" }, { ...dav, sharing: "owncloud" })).toEqual([undefined, "owncloud"]);
    // Automatic is a choice too.
    expect(await saved(id, dav, { ...dav, sharing: "auto" })).toEqual([undefined, undefined]);
    expect((await api("GET", "/state")).json().sharings).toEqual(["auto", "owncloud", "off"]);
    expect((await api("DELETE", `/servers/${id}`)).statusCode).toBe(204);
  });

  it("finds people to share with where the contact server says it shares, until the setting says no", async () => {
    const multistatus = (props: string) =>
      `<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/dav/</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
    const dav = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (req.method === "OPTIONS") return res.writeHead(200, { DAV: "1, 3, addressbook, oc-resource-sharing" }).end();
        if (req.url!.startsWith("/ocs/")) return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ocs: { data: { users: [{ label: "Bob", value: { shareWith: "bob" } }], groups: [] } } }));
        const props = body.includes("current-user-principal")
          ? `<d:current-user-principal><d:href>/dav/principals/users/max/</d:href></d:current-user-principal>`
          : `<card:addressbook-home-set><d:href>/dav/addressbooks/users/max/</d:href></card:addressbook-home-set>`;
        res.writeHead(207, { "Content-Type": "application/xml" }).end(multistatus(props));
      });
    });
    await new Promise<void>((resolve) => dav.listen(0, "127.0.0.1", resolve));
    try {
      const carddav = { host: "127.0.0.1", port: (dav.address() as AddressInfo).port, security: "none", path: "/dav/" };
      const { id } = (await api("POST", "/servers", { ...server(["other.test"]), carddav })).json();
      const token = (await signIn("max@other.test", "pw2")).json().token as string;
      const headers = { authorization: `Bearer ${token}` };
      const session = async () => (await app.inject({ url: "/jmap/session", headers })).json();
      const jmap = async () =>
        (await app.inject({
          method: "POST",
          url: "/jmap",
          headers,
          payload: {
            using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:principals"],
            methodCalls: [
              ["Principal/query", { accountId, filter: { text: "bo" } }, "0"],
              ["Principal/get", { accountId, "#ids": { resultOf: "0", name: "Principal/query", path: "/ids" }, properties: ["name", "type"] }, "1"],
              ["ShareNotification/query", { accountId }, "2"],
              ["ShareNotification/set", { accountId, destroy: ["n"] }, "3"],
              ["Principal/changes", { accountId, sinceState: "0" }, "4"],
              ["Principal/queryChanges", { accountId, sinceQueryState: "0" }, "5"],
              ["Principal/set", { accountId, update: { [accountId]: { name: "Me" } } }, "6"],
              ["ShareNotification/get", { accountId, ids: null }, "7"],
              ["ShareNotification/changes", { accountId, sinceState: "0" }, "8"],
              ["ShareNotification/queryChanges", { accountId, sinceQueryState: "0" }, "9"],
            ],
          },
        })).json();
      const first = await session();
      const accountId = Object.keys(first.accounts)[0]!;
      // Not named in a session before shares can be read and changed.
      expect(JSON.stringify(first)).not.toContain("urn:ietf:params:jmap:principals");
      const answers = await jmap();
      expect(answers.methodResponses.map((r: [string, { type?: string }]) => (r[0] === "error" ? r[1].type : r[0]))).toEqual([
        "Principal/query", "Principal/get", "ShareNotification/query", "ShareNotification/set", "cannotCalculateChanges", "cannotCalculateChanges", "Principal/set", "ShareNotification/get",
        "ShareNotification/changes", "ShareNotification/queryChanges",
      ]);
      expect(answers.methodResponses[1][1].list).toEqual([{ id: expect.any(String), name: "Bob", type: "individual" }]);
      expect(answers.methodResponses[6][1].notUpdated).toEqual({ [accountId]: { type: "forbidden" } });

      expect((await api("PUT", `/servers/${id}`, { ...server(["other.test"]), carddav: { ...carddav, sharing: "off" } })).statusCode).toBe(200);
      const refused = (await jmap()).methodResponses as [string, { type?: string }][];
      expect(refused.map((r) => r[1].type)).toEqual(Array.from({ length: 10 }, (_, i) => (i === 1 ? "invalidResultReference" : "accountNotSupportedByMethod")));
      expect((await api("DELETE", `/servers/${id}`)).statusCode).toBe(204);
    } finally {
      dav.close();
    }
  });

  it("saves without an admin password in between, and can't touch that password", async () => {
    const saved = await api("POST", "/servers", server(["test.local"]));
    expect(saved.statusCode).toBe(201);
    expect((await signIn("uma@test.local", "pw")).statusCode).toBe(200);
    expect((await signIn("max@other.test", "pw2")).statusCode).toBe(401);
    expect(Object.keys((await api("GET", "/state")).json())).toEqual(["api", "version", "configured", "adminPassword", "servers", "publicUrl", "invitationSenders", "sharings"]);
    expect((await api("POST", "/change-password", { current: PASSWORD, next: "x".repeat(20) })).statusCode).toBe(404);
  });
});

describe("other places", () => {
  it("still answer the JMAP routes for any origin", async () => {
    const res = await app.inject({ url: "/jmap/session", headers: { origin: "https://webmail.example" } });
    expect(res.headers["access-control-allow-origin"]).toBe("https://webmail.example");
  });
});
