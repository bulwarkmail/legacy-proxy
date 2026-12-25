// From a providers file to the page (or to another name in the file): the
// accounts are there under the old name, without a server. Whoever signs in
// again goes on with theirs, and nobody gets a stored password or another
// person's things.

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
  imap = await startFakeImap({ "uma@test.local": "pw", uma: "pw", "max@test.local": "pw" });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-moves-"));
  for (const name of ["VAULT_KEY", "SESSION_HMAC_KEY", "PUBLIC_URL", "DEFAULT_PROVIDER", "GMAIL_OAUTH_CLIENT_FILE", "TRUST_PROXY", "DISCOVERY"]) delete process.env[name];
  Object.assign(process.env, { PORT: "0", LISTEN_HOST: "127.0.0.1", DATA_DIR: dir, PROVIDERS_FILE: path.join(dir, "none.json"), ADMIN_API_TOKEN: TOKEN, LOG_LEVEL: "silent" });
  const { Store } = await import("../../src/state/store.js");
  const { loadKeys } = await import("../../src/util/keys.js");
  const { sealCredentials, sealPlace } = await import("../../src/auth/credentials.js");
  const { vaultKey } = loadKeys(dir, {});
  db = new Store(dir, vaultKey);
  for (const [kind, username] of [["generic", "uma@test.local"], ["generic", "uma"], ["generic", "max@test.local"], ["second", "max@test.local"]] as const) {
    const slug = `${kind}:${username}`;
    const vault = await sealCredentials(vaultKey, sealPlace.account(slug), { mech: "PLAIN", username, password: "old-secret" });
    ids[slug] = db.upsertAccount({ slug, kind, host: "old", username, vault }).id;
    db.putExtraIdentity(ids[slug]!, { id: `x${ids[slug]}`, email: "shop@test.local", displayName: slug, replyTo: null, bcc: null, textSignature: slug, htmlSignature: null } as never);
  }
  ({ app } = (await import("../../src/server.js")) as unknown as { app: FastifyInstance });
  await app.ready();
  const port = imap.port;
  const res = await app.inject({ method: "POST", url: "/api/admin/v1/servers", headers: { authorization: `Bearer ${TOKEN}` }, payload: { domains: [], imap: { host: "127.0.0.1", port, security: "none" }, smtp: { host: "127.0.0.1", port: 1, security: "none" } } });
  expect(res.statusCode).toBe(201);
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

it("goes on with the account of the same address, without its old password", async () => {
  const id = await signIn("uma@test.local");
  expect(id).toBe(ids["generic:uma@test.local"]);
  expect(signature(id)).toEqual(["generic:uma@test.local"]);
  expect(db.accountCounts().map((c) => c.kind)).toContain("127-0-0-1");
  expect(imap.lines.join("\n")).not.toContain(Buffer.from("\0uma@test.local\0old-secret").toString("base64"));
});

it("starts a new account for a bare name, and when more than one could be meant", async () => {
  for (const username of ["uma", "max@test.local"]) {
    const id = await signIn(username);
    expect(Object.values(ids)).not.toContain(id);
    expect(signature(id)).toEqual([]);
  }
});
