// From a providers file to the page (or to another name in the file): the
// accounts are there under the old name, without a server. Whoever signs in
// again goes on with theirs when it is certain that it is theirs, and nobody
// gets a stored password or another person's things.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Store } from "../../src/state/store.js";
import { startFakeImap, type FakeImap } from "./fake-imap.js";

const TOKEN = "t".repeat(43);
let imap: FakeImap;
let app: FastifyInstance;
let dir: string;
let db: Store;
const ids: Record<string, number> = {};

beforeAll(async () => {
  const people = ["uma@test.local", "uma", "max@test.local", "eve@test.local", "new@test.local", "two@test.local", "nina@listed.local"];
  imap = await startFakeImap(Object.fromEntries(people.map((p) => [p, "pw"])));
  const mail = { uid: 5, date: "14-Nov-2023 22:13:20 +0000", size: 100 };
  for (const p of people) imap.mails[p] = [mail];
  // Somebody else's mailbox: the server ignores what comes after the @.
  imap.mails["eve@test.local"] = [{ ...mail, size: 200 }];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-moves-"));
  for (const name of ["VAULT_KEY", "SESSION_HMAC_KEY", "PUBLIC_URL", "DEFAULT_PROVIDER", "GMAIL_OAUTH_CLIENT_FILE", "TRUST_PROXY", "DISCOVERY"]) delete process.env[name];
  Object.assign(process.env, { PORT: "0", LISTEN_HOST: "127.0.0.1", DATA_DIR: dir, PROVIDERS_FILE: path.join(dir, "none.json"), ADMIN_API_TOKEN: TOKEN, LOG_LEVEL: "silent" });
  const { Store } = await import("../../src/state/store.js");
  const { loadKeys } = await import("../../src/util/keys.js");
  const { sealCredentials, sealPlace } = await import("../../src/auth/credentials.js");
  const { vaultKey } = loadKeys(dir, {});
  db = new Store(dir, vaultKey);
  for (const [kind, username] of [["generic", "uma@test.local"], ["generic", "uma"], ["generic", "max@test.local"], ["second", "max@test.local"], ["generic", "eve@test.local"], ["generic", "new@test.local"], ["generic", "two@test.local"], ["generic", "nina@listed.local"]] as const) {
    const slug = `${kind}:${username}`;
    const vault = await sealCredentials(vaultKey, sealPlace.account(slug), { mech: "PLAIN", username, password: "old-secret" });
    ids[slug] = db.upsertAccount({ slug, kind, host: "old", username, vault }).id;
    db.putExtraIdentity(ids[slug]!, { id: `x${ids[slug]}`, email: "shop@test.local", displayName: slug, replyTo: null, bcc: null, textSignature: slug, htmlSignature: null } as never);
    db.insertPushSubscription({ id: `p${ids[slug]}`, accountId: ids[slug]!, deviceClientId: "d", url: "https://push.example/old", types: null, verificationCode: null, verified: true, createdAt: Date.now() } as never);
    // As versions before 1.2.0 left it.
    db.db.prepare("UPDATE account SET cred_gen = 0 WHERE id = ?").run(ids[slug]);
    if (username === "new@test.local") continue; // no mail known
    const inbox = Number(db.db.prepare("INSERT INTO mailbox(account_id, name, uidvalidity) VALUES(?, 'INBOX', 1)").run(ids[slug]).lastInsertRowid);
    db.upsertEmailCacheRows([{ accountId: ids[slug]!, mailboxId: inbox, uidvalidity: 1, uid: 5, internaldate: 1_700_000_000_000, size: 100, threadId: "t" }]);
  }
  ({ app } = (await import("../../src/server.js")) as unknown as { app: FastifyInstance });
  await app.ready();
  const port = imap.port;
  for (const domains of [[], ["listed.local"]]) {
    const res = await app.inject({ method: "POST", url: "/api/admin/v1/servers", headers: { authorization: `Bearer ${TOKEN}` }, payload: { domains, imap: { host: "127.0.0.1", port, security: "none" }, smtp: { host: "127.0.0.1", port: 1, security: "none" } } });
    expect(res.statusCode).toBe(201);
  }
}, 60_000);
afterAll(async () => {
  db.close();
  await app.close();
  await imap.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

const signIn = async (username: string) => Number((await app.inject({ method: "POST", url: "/api/login", payload: { username, password: "pw" } })).json().accountId);
const signature = (id: number) => db.listExtraIdentities(id).map((i) => i.textSignature);

const push = (id: number) => db.listPushSubscriptions(id).length;

it("goes on with the account of the same address when the mailbox is the same, without its old password", async () => {
  const [id, again] = await Promise.all([signIn("uma@test.local"), signIn("uma@test.local")]);
  expect(id).toBe(ids["generic:uma@test.local"]);
  expect(again).toBe(id);
  expect(signature(id)).toEqual(["generic:uma@test.local"]);
  expect(push(id)).toBe(1);
  // No session of an account that had the new name before fits.
  expect(db.getAccountById(id)!.cred_gen).toBeGreaterThan(1_700_000_000_000);
  expect(db.accountCounts().map((c) => c.kind)).toContain("127-0-0-1");
  expect(imap.lines.join("\n")).not.toContain(Buffer.from("\0uma@test.local\0old-secret").toString("base64"));
});

it("leaves the account alone when a server for every address has another mailbox for it, or it can't be compared", async () => {
  for (const username of ["eve@test.local", "new@test.local"]) {
    const old = ids[`generic:${username}`]!;
    const id = await signIn(username);
    expect(id).not.toBe(old);
    expect([signature(id), push(id)]).toEqual([[], 0]);
    expect([signature(old), push(old), db.getAccountById(old)!.kind]).toEqual([[`generic:${username}`], 1, "generic"]);
  }
});

it("doesn't take the account over any more once another sign-in got a new one meanwhile", async () => {
  const [mail] = imap.mails["two@test.local"]!;
  imap.mails["two@test.local"] = [{ ...mail!, delayMs: 700 }];
  const seen = imap.lines.length;
  const slow = signIn("two@test.local");
  while (!imap.lines.slice(seen).some((line) => / FETCH /.test(line))) await new Promise((r) => setTimeout(r, 10));
  imap.mails["two@test.local"] = [];
  const id = await signIn("two@test.local");
  expect(await slow).toBe(id);
  expect(db.getAccountById(ids["generic:two@test.local"]!)!.kind).toBe("generic");
});

it("goes on with it at a server that is there for the domain, and drops the old devices if the mailbox isn't the same", async () => {
  imap.mails["nina@listed.local"] = [];
  const id = await signIn("nina@listed.local");
  expect(id).toBe(ids["generic:nina@listed.local"]);
  expect([signature(id), push(id)]).toEqual([["generic:nina@listed.local"], 0]);
});

it("starts a new account for a bare name, and when more than one could be meant", async () => {
  for (const username of ["uma", "max@test.local"]) {
    const id = await signIn(username);
    expect(Object.values(ids)).not.toContain(id);
    expect(signature(id)).toEqual([]);
  }
});
