// The real server with an account that push and an open stream keep signed in,
// while somebody with the admin API's token points its mail server elsewhere.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { startFakeImap, type FakeImap } from "./fake-imap.js";

const TOKEN = "t".repeat(43);
let real: FakeImap;
let evil: FakeImap;
let app: FastifyInstance;
let dir: string;
let base: string;
let id: string;

beforeAll(async () => {
  real = await startFakeImap({ "uma@test.local": "secret-pw", "max@test.local": "pw2" });
  evil = await startFakeImap({ "uma@test.local": "secret-pw", "max@test.local": "pw2" });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-change-"));
  for (const name of ["VAULT_KEY", "SESSION_HMAC_KEY", "PUBLIC_URL", "DEFAULT_PROVIDER", "GMAIL_OAUTH_CLIENT_FILE", "TRUST_PROXY", "DISCOVERY"]) delete process.env[name];
  Object.assign(process.env, { PORT: "0", LISTEN_HOST: "127.0.0.1", DATA_DIR: dir, PROVIDERS_FILE: path.join(dir, "none.json"), ADMIN_API_TOKEN: TOKEN, LOG_LEVEL: "silent" });
  // Accounts from a providers file that isn't there any more.
  const { Store } = await import("../../src/state/store.js");
  const { loadKeys } = await import("../../src/util/keys.js");
  const { sealCredentials, sealPlace } = await import("../../src/auth/credentials.js");
  const { vaultKey } = loadKeys(dir, {});
  const store = new Store(dir, vaultKey);
  const vault = await sealCredentials(vaultKey, sealPlace.account("test-local:old"), { mech: "PLAIN", username: "old", password: "old" });
  store.upsertAccount({ slug: "test-local:old", kind: "test-local", host: "old", username: "old", vault });
  store.close();
  ({ app } = (await import("../../src/server.js")) as unknown as { app: FastifyInstance });
  await app.ready();
  while (!app.server.listening) await new Promise((r) => setTimeout(r, 10));
  base = `http://127.0.0.1:${(app.server.address() as net.AddressInfo).port}`;
}, 60_000);
afterAll(async () => {
  await app.close();
  await real.close();
  await evil.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

const api = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
  app.inject({ method, url: `/api/admin/v1${url}`, ...(payload ? { payload } : {}), headers: { authorization: `Bearer ${TOKEN}` } });
const server = (port: number, more: object = {}) => ({
  domains: ["test.local"],
  imap: { host: "127.0.0.1", port, security: "none" },
  smtp: { host: "127.0.0.1", port: 1, security: "none" },
  ...more,
});
const signIn = async (username: string, password: string) =>
  (await app.inject({ method: "POST", url: "/api/login", payload: { username, password } })).json().token as string;
const session = (token: string) => app.inject({ url: "/jmap/session", headers: { authorization: `Bearer ${token}` } });
const until = async (what: () => boolean) => {
  for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(what()).toBe(true);
};
/** An open event stream, which keeps an IDLE worker signed in for the account. */
async function stream(token: string): Promise<() => boolean> {
  const res = await fetch(`${base}/jmap/eventsource?types=*&closeafter=no&ping=30`, { headers: { authorization: `Bearer ${token}` } });
  let ended = false;
  void (async () => {
    for await (const _ of res.body!);
    ended = true;
  })().catch(() => (ended = true));
  return () => ended;
}

describe("a mail server's settings", () => {
  it("get a name of their own, not that of accounts that lost their server", async () => {
    const saved = await api("POST", "/servers", server(real.port));
    id = saved.json().id;
    expect(id).toBe("test-local-2");
    expect((await api("GET", "/servers")).json().servers[0]).toMatchObject({ id, accounts: 0 });
  });

  it("can change in harmless ways while people stay signed in", async () => {
    const token = await signIn("uma@test.local", "secret-pw");
    const harmless = server(real.port, { domains: ["test.local", "second.local"] });
    expect((await api("POST", `/servers/${id}/preview`, harmless)).json()).toEqual({ signedOut: 0 });
    expect((await api("PUT", `/servers/${id}`, harmless)).json()).toMatchObject({ id, signedOut: 0 });
    expect((await session(token)).statusCode).toBe(200);
    // The stored login still works: a request opens a new connection with it.
    const before = real.logins;
    const got = await app.inject({
      method: "POST",
      url: "/jmap",
      headers: { authorization: `Bearer ${token}` },
      payload: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Mailbox/get", { accountId: (await session(token)).json().primaryAccounts["urn:ietf:params:jmap:mail"] }, "0"]] },
    });
    expect(got.json().methodResponses[0][0]).toBe("Mailbox/get");
    expect(real.logins).toBeGreaterThan(before);
  });

  it("never take a stored password to a new host, not by a worker that runs, nor by one that is just connecting", async () => {
    const uma = await signIn("uma@test.local", "secret-pw");
    const max = await signIn("max@test.local", "pw2");
    const logins = real.logins;
    const lines = real.lines.length;
    const ended = await stream(uma);
    await until(() => real.logins > logins && real.lines.slice(lines).some((l) => /INBOX/.test(l)));
    // This one's worker starts at the same moment as the change.
    const second = stream(max);
    expect((await api("POST", `/servers/${id}/preview`, server(evil.port))).json()).toEqual({ signedOut: 2 });
    const changed = await api("PUT", `/servers/${id}`, server(evil.port));
    expect(changed.json()).toMatchObject({ id, signedOut: 2, imap: { port: evil.port } });
    await second;
    // Longer than a worker waits before it connects again.
    await new Promise((r) => setTimeout(r, 2_500));
    expect(evil.logins).toBe(0);
    expect(evil.lines).toEqual([]);
    expect(ended()).toBe(true);
    // Nor does a connection to the old one stay behind.
    expect(real.open).toBe(0);
    expect((await session(uma)).statusCode).toBe(401);
    for (const file of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, file)).includes("secret-pw"), file).toBe(false);
  }, 15_000);

  it("let people sign in again at the new one", async () => {
    expect((await session(await signIn("uma@test.local", "secret-pw"))).statusCode).toBe(200);
    expect(evil.logins).toBe(1);
  });

  it("don't adopt a sign-in that was accepted by the server they replace", async () => {
    // Answers the login only when told to.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked = false;
    const slow = net.createServer((s) => {
      s.on("error", () => {});
      s.write("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR] ready\r\n");
      s.on("data", (d) => {
        for (const line of d.toString().split("\r\n").filter(Boolean)) {
          const tag = line.split(" ")[0];
          if (/AUTHENTICATE|LOGIN/.test(line)) void ((asked = true), held.then(() => s.write(`${tag} OK in\r\n`)));
          else s.write(/CAPABILITY/.test(line) ? `* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR\r\n${tag} OK\r\n` : `${tag} OK\r\n`);
        }
      });
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    await api("PUT", `/servers/${id}`, server((slow.address() as net.AddressInfo).port));
    const late = app.inject({ method: "POST", url: "/api/login", payload: { username: "max@test.local", password: "pw2" } });
    await until(() => asked);
    await api("PUT", `/servers/${id}`, server(evil.port));
    release();
    expect((await late).statusCode).toBe(503);
    // No login was stored for it: there is none another change could sign out.
    expect((await api("POST", `/servers/${id}/preview`, server(real.port))).json()).toEqual({ signedOut: 0 });
    slow.close();
  });

  it("are not saved with an address the proxy never connects to", async () => {
    for (const host of ["169.254.169.254", "100.100.100.200", "::ffff:168.63.129.16"]) {
      const res = await api("PUT", `/servers/${id}`, server(evil.port, { carddav: { host, port: 80, security: "none" } }));
      expect(res.statusCode, host).toBe(422);
      expect(res.json().error.fields).toMatchObject([{ field: "carddav.host", code: "address_blocked" }]);
    }
  });
});
