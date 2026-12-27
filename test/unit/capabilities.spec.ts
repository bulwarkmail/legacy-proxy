import { describe, expect, it } from "vitest";
import { Buffer } from "node:buffer";
import { EMAIL_PUSH_CAPABILITY, KEYWORDS_CAPABILITY, KNOWN_CAPABILITIES } from "../../src/jmap/capabilities.js";
import { buildSession } from "../../src/jmap/session.js";
import type { AppConfig, ProviderConfig } from "../../src/util/config.js";
import type { AccountRow } from "../../src/state/store.js";

const cfg: AppConfig = {
  port: 8080,
  publicUrl: "http://localhost:8080",
  dataDir: "/tmp",
  vaultKey: Buffer.alloc(32),
  sessionHmacKey: Buffer.alloc(32),
  defaultProvider: "generic",
  providers: {},
  limits: {
    maxConcurrentRequests: 10,
    maxObjectsInGet: 500,
    maxObjectsInSet: 500,
    maxSizeUpload: 50_000_000,
    maxSizeRequest: 10_000_000,
    maxCallsInRequest: 64,
  },
};

const account = { id: 1, username: "bob@x.io" } as AccountRow;

const providerWithContacts: ProviderConfig = {
  imap: { host: "imap.x.io", port: 993 },
  smtp: { host: "smtp.x.io", port: 465 },
  sieve: null,
  carddav: { host: "radicale.x.io", port: 443, secure: true, basePath: "/" },
  auth: { mech: ["PLAIN"] },
};

describe("capability allowlist", () => {
  // Regression for issue #3: the session advertised jmap:contacts when a
  // carddav backend was configured, but /jmap rejected any request `using`
  // it with 400 unknownCapability, so nothing ever reached the DAV server.
  it("accepts every capability the session can advertise", () => {
    const session = buildSession(cfg, "id", account, providerWithContacts);
    for (const cap of Object.keys(session.capabilities)) {
      expect(KNOWN_CAPABILITIES.has(cap), `KNOWN_CAPABILITIES is missing ${cap}`).toBe(true);
    }
  });

  it("doesn't accept what only a Gmail account offers", () => {
    expect(KNOWN_CAPABILITIES.has(KEYWORDS_CAPABILITY)).toBe(false);
    expect(KNOWN_CAPABILITIES.has(EMAIL_PUSH_CAPABILITY)).toBe(false);
  });

  it("advertises contacts only when carddav is configured", () => {
    const withoutContacts = buildSession(cfg, "id", account, { ...providerWithContacts, carddav: null });
    expect(Object.keys(withoutContacts.capabilities)).not.toContain("urn:ietf:params:jmap:contacts");
    const withContacts = buildSession(cfg, "id", account, providerWithContacts);
    expect(Object.keys(withContacts.capabilities)).toContain("urn:ietf:params:jmap:contacts");
  });
});
