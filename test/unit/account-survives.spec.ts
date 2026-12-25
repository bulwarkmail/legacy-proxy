// What people made at the proxy (identities, signatures, folder order) outlives
// every change of the mail server's settings, and push subscriptions do while
// it is the same mailbox. Only an admin who removes the server deletes it. The real server over HTTP, with a
// second handle on its database and settings file as another container has.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { AccountRow, Store } from "../../src/state/store.js";
import { startFakeImap, type FakeImap } from "./fake-imap.js";

const TOKEN = "t".repeat(43);
const imaps: FakeImap[] = [];
let app: FastifyInstance;
let dir: string;
let db: Store;
let id = "";
let token = "";
let accountId = "";

beforeAll(async () => {
  for (let i = 0; i < 3; i++) imaps.push(await startFakeImap({ "uma@test.local": "pw" }));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-survives-"));
  for (const name of ["VAULT_KEY", "SESSION_HMAC_KEY", "PUBLIC_URL", "DEFAULT_PROVIDER", "GMAIL_OAUTH_CLIENT_FILE", "TRUST_PROXY", "DISCOVERY"]) delete process.env[name];
  Object.assign(process.env, { PORT: "0", LISTEN_HOST: "127.0.0.1", DATA_DIR: dir, PROVIDERS_FILE: path.join(dir, "none.json"), ADMIN_API_TOKEN: TOKEN, LOG_LEVEL: "silent" });
  ({ app } = (await import("../../src/server.js")) as unknown as { app: FastifyInstance });
  await app.ready();
  const { Store } = await import("../../src/state/store.js");
  db = new Store(dir);
}, 60_000);
afterAll(async () => {
  db.close();
  await app.close();
  for (const imap of imaps) await imap.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
  app.inject({ method, url: `/api/admin/v1${url}`, ...(payload ? { payload } : {}), headers: { authorization: `Bearer ${TOKEN}` } });
const settings = (imap: FakeImap, smtp = 1) => ({
  domains: [],
  imap: { host: "127.0.0.1", port: imap.port, security: "none" },
  smtp: { host: "127.0.0.1", port: smtp, security: "none" },
});
const signIn = async () => {
  const res = await app.inject({ method: "POST", url: "/api/login", payload: { username: "uma@test.local", password: "pw" } });
  expect(res.statusCode).toBe(200);
  token = res.json().token;
  return res.json().accountId as string;
};
const session = async () => (await app.inject({ url: "/jmap/session", headers: { authorization: `Bearer ${token}` } })).statusCode;
const call = async (name: string, args: object) => {
  const using = ["core", "mail", "submission"].map((c) => `urn:ietf:params:jmap:${c}`);
  const res = await app.inject({ method: "POST", url: "/jmap", headers: { authorization: `Bearer ${token}` }, payload: { using, methodCalls: [[name, { accountId, ...args }, "0"]] } });
  return res.json().methodResponses[0][1];
};
const row = () => db.getAccountById(Number(accountId)) as AccountRow;
const until = async (what: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 100 && !(await what()); i++) await new Promise((r) => setTimeout(r, 50));
  expect(await what()).toBe(true);
};
/** Everything a person made, as it is served now. */
async function made() {
  const identities = (await call("Identity/get", { ids: null })).list as { email: string; textSignature: string }[];
  const boxes = (await call("Mailbox/get", { ids: null })).list as { name: string; sortOrder: number }[];
  return {
    identities: identities.map((i) => [i.email, i.textSignature]),
    order: boxes.map((b) => [b.name.toUpperCase(), b.sortOrder]),
    push: db.listPushSubscriptions(Number(accountId)).map((s) => s.url),
  };
}
let before: Awaited<ReturnType<typeof made>>;
let firstToken = "";

describe("what a person made", () => {
  beforeAll(async () => {
    id = (await api("POST", "/servers", settings(imaps[0]!))).json().id;
    accountId = await signIn();
    firstToken = token;
    const [own] = (await call("Identity/get", { ids: null })).list;
    await call("Identity/set", { update: { [own.id]: { textSignature: "Uma" } }, create: { a: { name: "Shop", email: "shop@test.local", textSignature: "The shop" } } });
    const [inbox] = (await call("Mailbox/get", { ids: null })).list;
    await call("Mailbox/set", { update: { [inbox.id]: { sortOrder: 7 } } });
    db.insertPushSubscription({ id: "p1", accountId: Number(accountId), deviceClientId: "d", url: "https://push.example/1", types: ["Email"], verificationCode: null, verified: true, createdAt: Date.now() } as never);
    before = await made();
    expect(before).toEqual({ identities: [["uma@test.local", "Uma"], ["shop@test.local", "The shop"]], order: [["INBOX", 7]], push: ["https://push.example/1"] });
  });

  it.each([
    ["another port for sending", () => settings(imaps[0]!, 2), ["https://push.example/1"]],
    // Not known to be the same mailbox: another person's device must not get its news.
    ["another mail server, but for the push subscriptions", () => settings(imaps[1]!, 2), []],
  ])("is still there after %s and signing in again, without a stored password in between", async (_what, next, push) => {
    expect((await api("PUT", `/servers/${id}`, next())).json().signedOut).toBe(1);
    expect(await session()).toBe(401);
    expect(row().vault).toHaveLength(0);
    expect((await api("GET", "/servers")).json().servers[0].accounts).toBe(1);
    expect(await signIn()).toBe(accountId);
    expect(await session()).toBe(200);
    expect(await made()).toEqual({ ...before, push });
    expect(db.accountsWithActivePushSubs()).toEqual(push.length ? [Number(accountId)] : []);
  });

  it("survives two sign-ins at the same moment", async () => {
    expect((await api("PUT", `/servers/${id}`, settings(imaps[0]!, 3))).json().signedOut).toBe(1);
    const state = db.getState(Number(accountId), "email");
    const { id: inbox } = db.db.prepare("SELECT id FROM mailbox").get() as { id: number };
    db.upsertEmailCacheRows([{ accountId: Number(accountId), mailboxId: inbox, uidvalidity: 1, uid: 1, internaldate: 1, threadId: "t" }]);
    expect(await Promise.all([signIn(), signIn(), signIn()])).toEqual([accountId, accountId, accountId]);
    // Another mailbox: its cache started over once, not under the feet of the first of them.
    expect(db.getState(Number(accountId), "email")).toBe(state + 1);
    expect(await made()).toEqual({ ...before, push: [] });
  });
});

describe("another container on the volume", () => {
  it("doesn't sign out someone who already signed in at the new server", async () => {
    const { SettingsFile } = await import("../../src/admin/settings.js");
    const { parseServer, toProvider } = await import("../../src/admin/servers.js");
    const { tie, loginTargets } = await import("../../src/auth/storedLogin.js");
    const { loadKeys } = await import("../../src/util/keys.js");
    const { sealCredentials, sealPlace } = await import("../../src/auth/credentials.js");
    const parsed = parseServer(settings(imaps[2]!, 4));
    if ("problems" in parsed) throw new Error("not valid");
    const provider = toProvider(parsed.server);
    // The other one changed the server, and she signed in there.
    const { vaultKey } = loadKeys(dir, {});
    const vault = await sealCredentials(vaultKey, sealPlace.account(row().slug), tie({ mech: "PLAIN", username: "uma@test.local", password: "pw" }, provider));
    db.forgetLogin(Number(accountId), true);
    db.upsertAccount({ slug: row().slug, kind: row().kind, host: "127.0.0.1", username: "uma@test.local", vault });
    new SettingsFile(dir).update(() => ({ servers: { [id]: provider } }));
    await until(async () => (await api("GET", "/servers")).json().servers[0].imap.port === imaps[2]!.port);
    expect(row().vault.equals(vault)).toBe(true);
    expect(row().cred_refused).toBe(0);
    expect(loginTargets(provider)).toHaveLength(22);
    // Her connections here went to the old server.
    await until(() => imaps[0]!.open === 0);
  });

  it("can remove a server without deleting anybody's account here", async () => {
    await signIn();
    const file = path.join(dir, "settings.json");
    const saved = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), servers: {} }));
    await until(async () => (await session()) === 401);
    expect(row().username).toBe("uma@test.local");
    fs.writeFileSync(file, saved);
    // Back again, and everything goes on.
    await until(async () => (await session()) === 200);
    expect((await made()).identities).toEqual(before.identities);
  });
});

describe("a settings file that can't be used while the proxy runs", () => {
  it.each([
    ["gone", "missing", (file: string) => fs.rmSync(file)],
    ["empty", "broken", (file: string) => fs.writeFileSync(file, "")],
    ["cut off", "broken", (file: string) => fs.writeFileSync(file, '{"version":1,"serv')],
  ])("%s, changes nothing for anyone, and the page and the API say so", async (_what, problem, damage) => {
    const file = path.join(dir, "settings.json");
    const saved = fs.readFileSync(file, "utf8");
    damage(file);
    await until(async () => (await api("GET", "/state")).json().servers.problem === problem);
    await new Promise((r) => setTimeout(r, 2_300)); // longer than it looks at the file
    expect(await session()).toBe(200);
    expect((await api("GET", "/state")).json()).toMatchObject({ configured: true, servers: { count: 1 } });
    fs.writeFileSync(file, saved);
    await until(async () => (await api("GET", "/state")).json().servers.problem === null);
  });
});

describe("an admin who removes the server", () => {
  it("deletes the account with everything", async () => {
    expect((await api("DELETE", `/servers/${id}`)).statusCode).toBe(204);
    expect(row()).toBeUndefined();
    expect(db.listPushSubscriptions(Number(accountId))).toEqual([]);
    expect(await session()).toBe(401);
  });

  it("ends its sessions for good, also when the account is made again under the same name", async () => {
    expect((await api("POST", "/servers", settings(imaps[0]!))).json().id).toBe(id);
    await signIn();
    expect(await session()).toBe(200);
    token = firstToken;
    expect(await session()).toBe(401);
  });
});
