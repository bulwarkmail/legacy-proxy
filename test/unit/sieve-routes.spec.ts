// SieveScript through the HTTP routes: the session advertises RFC 9661 with
// what the ManageSieve server announced, and only once it has; a script goes
// up through the upload route and comes back through the download route. imapflow is replaced by a
// stub that accepts one password; ManageSieve is fake-sieve.ts.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { FakeSieve } from "./fake-sieve.js";
import { RETRY_MS, knownSieveCapabilities, resetSieveCapabilityCache } from "../../src/sieve/capabilities.js";
import type { ProviderConfig } from "../../src/util/config.js";

vi.mock("imapflow", () => ({
  ImapFlow: class {
    constructor(private opts: { auth: { user: string; pass?: string } }) {}
    on() {}
    async connect() {
      if (this.opts.auth.pass !== "pw") {
        throw Object.assign(new Error("Authentication failed"), { authenticationFailed: true });
      }
    }
    async logout() {}
    close() {}
  },
}));

const FILTERS = 'require ["fileinto"]; if header :contains "subject" "invoice" { fileinto "Invoices"; }';
const fake = new FakeSieve();
let app: FastifyInstance;
let dir: string;
const auth = { authorization: "Basic " + Buffer.from("bob@x.test:pw").toString("base64") };

beforeAll(async () => {
  fake.login = { user: "bob@x.test", pass: "pw" };
  await fake.listen();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-sieve-routes-"));
  const providers = {
    x: {
      domains: ["x.test"],
      imap: { host: "imap.x.test", port: 993, secure: true },
      smtp: { host: "smtp.x.test", port: 465, secure: true },
      sieve: { host: "127.0.0.1", port: fake.port, allowPlaintext: true },
      carddav: null,
      auth: { mech: ["PLAIN"] },
    },
  };
  fs.writeFileSync(path.join(dir, "providers.json"), JSON.stringify(providers));
  Object.assign(process.env, {
    PORT: "0",
    LISTEN_HOST: "127.0.0.1",
    PUBLIC_URL: "https://proxy.example.org",
    DATA_DIR: dir,
    PROVIDERS_FILE: path.join(dir, "providers.json"),
    DEFAULT_PROVIDER: "x",
    VAULT_KEY: crypto.randomBytes(32).toString("base64"),
    SESSION_HMAC_KEY: crypto.randomBytes(32).toString("base64"),
    LOG_LEVEL: "silent",
  });
  delete process.env.DISCOVERY;
  delete process.env.GMAIL_OAUTH_CLIENT_FILE;
  delete process.env.LOGIN_GRANT_SECRET;
  ({ app } = (await import("../../src/server.js")) as unknown as { app: FastifyInstance });
  await app.ready();
}, 240_000);

afterAll(async () => {
  await app?.close();
  fake.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  fake.up = true;
});

const SIEVE = "urn:ietf:params:jmap:sieve";

describe("the session while ManageSieve is down", () => {
  it("goes out without RFC 9661 and without a login attempt, and gains it once the server answers", async () => {
    resetSieveCapabilityCache();
    fake.up = false;
    fake.login = { user: "bob@x.test", pass: "changed-since" };
    fake.logins = 0;

    const down = await app.inject({ method: "GET", url: "/jmap/session", headers: auth });
    expect(down.statusCode).toBe(200);
    expect(down.json().capabilities).not.toHaveProperty(SIEVE);
    expect(down.json().capabilities).toHaveProperty("urn:ietf:params:jmap:vacationresponse");
    const again = await app.inject({ method: "GET", url: "/jmap/session", headers: auth });
    expect(again.json().state).toBe(down.json().state);

    fake.up = true;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + RETRY_MS + 1);
    await app.inject({ method: "GET", url: "/jmap/session", headers: auth });
    const server = { sieve: { host: "127.0.0.1", port: fake.port } } as unknown as ProviderConfig;
    await vi.waitFor(() => expect(knownSieveCapabilities(server)).not.toBeNull());

    const back = await app.inject({ method: "GET", url: "/jmap/session", headers: auth });
    expect(back.json().capabilities[SIEVE]).toEqual({ implementation: "FakeSieve 1.0" });
    expect(back.json().state).not.toBe(down.json().state);
    const api = await app.inject({
      method: "POST",
      url: "/jmap",
      headers: { ...auth, "content-type": "application/json" },
      payload: { using: ["urn:ietf:params:jmap:core"], methodCalls: [["Core/echo", {}, "0"]] },
    });
    expect(api.json().sessionState).toBe(back.json().state);
    expect(fake.logins).toBe(0);
    fake.login = { user: "bob@x.test", pass: "pw" };
  });
});

describe("SieveScript over the routes", () => {
  it("advertises, stores, activates and serves a script", async () => {
    const session = await app.inject({ method: "GET", url: "/jmap/session", headers: auth });
    expect(session.statusCode).toBe(200);
    const s = session.json();
    expect(s.capabilities["urn:ietf:params:jmap:sieve"]).toEqual({ implementation: "FakeSieve 1.0" });
    const accountId: string = s.primaryAccounts["urn:ietf:params:jmap:sieve"];
    expect(s.accounts[accountId].accountCapabilities["urn:ietf:params:jmap:sieve"].sieveExtensions).toContain("include");

    const up = await app.inject({
      method: "POST",
      url: `/jmap/upload/${accountId}`,
      headers: { ...auth, "content-type": "application/sieve" },
      payload: FILTERS,
    });
    expect(up.statusCode).toBe(200);

    const call = async (calls: unknown[]) => {
      const res = await app.inject({
        method: "POST",
        url: "/jmap",
        headers: { ...auth, "content-type": "application/json" },
        payload: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:sieve"], methodCalls: calls },
      });
      expect(res.statusCode).toBe(200);
      return res.json().methodResponses as [string, Record<string, unknown>, string][];
    };
    const [[name, created]] = (await call([
      ["SieveScript/set", { accountId, create: { c1: { name: "filters", blobId: up.json().blobId } }, onSuccessActivateScript: "#c1" }, "0"],
    ])) as [[string, { created: Record<string, { isActive: boolean }> }, string]];
    expect(name).toBe("SieveScript/set");
    expect(created.created.c1!.isActive).toBe(true);
    expect(fake.active).toBe("filters");

    const [[, got]] = (await call([["SieveScript/get", { accountId, ids: null }, "0"]])) as [
      [string, { list: { blobId: string }[] }, string],
    ];
    const blobId = got.list[0]!.blobId;
    const download = await app.inject({
      method: "GET",
      url: `/jmap/download/${accountId}/${blobId}/application%2Fsieve/script.sieve`,
      headers: auth,
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-type"]).toMatch(/^application\/sieve/);
    expect(download.body).toBe(FILTERS);

    const missing = await app.inject({
      method: "GET",
      url: `/jmap/download/${accountId}/Snobody.x/application%2Fsieve/script.sieve`,
      headers: auth,
    });
    expect(missing.statusCode).toBe(404);

    // Another account reaches the script neither through its own account id nor through the owner's.
    const other = { authorization: "Basic " + Buffer.from("amy@x.test:pw").toString("base64") };
    const otherId: string = (await app.inject({ method: "GET", url: "/jmap/session", headers: other })).json().primaryAccounts[
      "urn:ietf:params:jmap:mail"
    ];
    expect(otherId).not.toBe(accountId);
    for (const id of [otherId, accountId]) {
      const res = await app.inject({
        method: "GET",
        url: `/jmap/download/${id}/${blobId}/application%2Fsieve/script.sieve`,
        headers: other,
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.body).not.toContain("invoice");
    }

    // The blobId stands for the body it was given for, not for the script.
    fake.scripts.set("filters", "keep;");
    const stale = await app.inject({
      method: "GET",
      url: `/jmap/download/${accountId}/${blobId}/application%2Fsieve/script.sieve`,
      headers: auth,
    });
    expect(stale.statusCode).toBe(404);
  });
});
