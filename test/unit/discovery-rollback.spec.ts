// 1.2.0 ran, then 1.1.0 again, then 1.2.0: a login 1.1.0 stored doesn't say
// for which server it is, and by now the domain may name another one. It is
// not used, the account stays, and signing in again is all it takes.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const logins: string[] = [];
vi.mock("imapflow", () => ({
  ImapFlow: class {
    usable = true;
    constructor(private opts: { auth: { user: string } }) {}
    on() {}
    async connect() {
      logins.push(this.opts.auth.user);
    }
    async logout() {}
    close() {}
  },
}));
vi.mock("node:dns/promises", () => {
  const lookup = async () => [{ address: "203.0.114.10", family: 4 }];
  class Resolver {
    async resolveSrv(): Promise<never> {
      throw new Error("none");
    }
  }
  return { default: { lookup, Resolver }, lookup, Resolver };
});

const SLUG = "discovered:kept.example:carol@kept.example";
let app: FastifyInstance;
let dir: string;
let token: string;
let vaultKey: Buffer;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-rollback-"));
  vaultKey = crypto.randomBytes(32);
  const sessionKey = crypto.randomBytes(32);
  Object.assign(process.env, { PORT: "0", LISTEN_HOST: "127.0.0.1", PUBLIC_URL: "http://127.0.0.1", DATA_DIR: dir, PROVIDERS_FILE: path.join(dir, "none.json"), DISCOVERY: "srv", VAULT_KEY: vaultKey.toString("base64"), SESSION_HMAC_KEY: sessionKey.toString("base64"), LOG_LEVEL: "silent" });
  const { Store } = await import("../../src/state/store.js");
  const { sealCredentials, sealPlace } = await import("../../src/auth/credentials.js");
  const { makeSession, signSession } = await import("../../src/auth/session.js");
  const before = new Store(dir, vaultKey);
  before.setMeta("discovered_logins_tied", "1");
  const entry = (host: string, port: number) => ({ host, port, secure: true, starttls: false });
  before.saveDiscoveredProvider("kept.example", JSON.stringify({ imap: entry("imap.hoster.net", 993), smtp: entry("smtp.hoster.net", 465), sieve: null, carddav: null, auth: { mech: ["PLAIN"] }, discovered: { domain: "kept.example", source: "srv" } }));
  const vault = await sealCredentials(vaultKey, sealPlace.account(SLUG), { mech: "PLAIN", username: "carol@kept.example", password: "pw" });
  const { id, cred_gen: gen } = before.upsertAccount({ slug: SLUG, kind: "discovered:kept.example", host: "imap.hoster.net", username: "carol@kept.example", vault });
  before.putIdentitySettings(id, { displayName: null, replyTo: null, bcc: null, textSignature: "Carol", htmlSignature: null } as never);
  before.close();
  token = signSession(sessionKey, makeSession({ accountSlug: SLUG, username: "carol@kept.example", gen }));
  ({ app } = (await import("../../src/server.js")) as unknown as { app: FastifyInstance });
  await app.ready();
}, 60_000);
afterAll(async () => {
  await app.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

it("asks for the password again and keeps the account", async () => {
  expect((await app.inject({ url: "/jmap/session", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
  expect(logins).toEqual([]);
  const res = await app.inject({ method: "POST", url: "/api/login", payload: { username: "carol@kept.example", password: "pw" } });
  expect(res.statusCode).toBe(200);
  const { Store } = await import("../../src/state/store.js");
  const db = new Store(dir, vaultKey);
  const row = db.getAccount(SLUG)!;
  expect(String(row.id)).toBe(res.json().accountId);
  expect(db.getIdentitySettings(row.id).textSignature).toBe("Carol");
  const { openAccountCredentials } = await import("../../src/auth/credentials.js");
  expect(openAccountCredentials(vaultKey, row).server).toHaveLength(22);
  db.close();
});
