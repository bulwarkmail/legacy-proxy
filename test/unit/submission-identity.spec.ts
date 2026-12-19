// EmailSubmission/set binds identityId, MAIL FROM, and the message's From and
// Sender headers to the authenticated account's identities before opening SMTP.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ImapFlow } from "imapflow";
import { Store, type AccountRow } from "../../src/state/store.js";
import { sealCredentials, sealPlace } from "../../src/auth/credentials.js";
import { emailSubmissionSet } from "../../src/jmap/methods/submission.js";
import { identitySet } from "../../src/jmap/methods/identity.js";
import { encodeEmailId } from "../../src/mapping/ids.js";
import type { AppConfig } from "../../src/util/config.js";

const smtpLines: string[] = [];
let smtp: net.Server;
let dir: string;
let store: Store;
let account: AccountRow;
let otherAccount: AccountRow;
let cfg: AppConfig;
let emailId: string;
let draft = Buffer.alloc(0);

beforeAll(async () => {
  smtp = net.createServer((sock) => {
    let buf = "";
    let data = false;
    sock.on("error", () => {});
    sock.write("220 test ESMTP\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      for (;;) {
        if (data) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          buf = buf.slice(end + 5);
          data = false;
          sock.write("250 queued\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        smtpLines.push(line);
        const cmd = line.split(" ")[0]!.toUpperCase();
        if (cmd === "EHLO") sock.write("250-test\r\n250-SMTPUTF8\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (cmd === "AUTH") sock.write("235 ok\r\n");
        else if (cmd === "DATA") {
          data = true;
          sock.write("354 go\r\n");
        } else if (cmd === "QUIT") {
          sock.write("221 bye\r\n");
          sock.end();
        } else sock.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const port = (smtp.address() as net.AddressInfo).port;

  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lproxy-ident-sub-"));
  store = new Store(dir);
  const vaultKey = crypto.randomBytes(32);
  cfg = {
    vaultKey,
    defaultProvider: "generic",
    providers: {
      generic: {
        imap: { host: "imap.test", port: 993 },
        smtp: { host: "127.0.0.1", port, secure: false },
        sieve: null,
        carddav: null,
        auth: { mech: ["PLAIN"] },
      },
    },
  } as unknown as AppConfig;

  account = store.upsertAccount({
    slug: "generic:alice@corp.example",
    kind: "generic",
    host: "imap.test",
    username: "alice@corp.example",
    vault: await sealCredentials(vaultKey, sealPlace.account("generic:alice@corp.example"), {
      mech: "PLAIN",
      username: "alice@corp.example",
      password: "fake-password",
    }),
  });
  otherAccount = store.upsertAccount({
    slug: "generic:ceo@corp.example",
    kind: "generic",
    host: "imap.test",
    username: "ceo@corp.example",
    vault: await sealCredentials(vaultKey, sealPlace.account("generic:ceo@corp.example"), {
      mech: "PLAIN",
      username: "ceo@corp.example",
      password: "fake-password",
    }),
  });

  const row = store.db
    .prepare(`INSERT INTO mailbox(account_id, name) VALUES(?, 'Drafts') RETURNING id`)
    .get(account.id) as { id: number };
  emailId = encodeEmailId({ accountIdx: account.id, mailboxIdx: row.id, uidvalidity: 1, uid: 1 });
});

beforeEach(() => {
  smtpLines.length = 0;
  for (const extra of store.listExtraIdentities(account.id)) {
    store.deleteExtraIdentity(account.id, extra.id);
  }
});

afterAll(async () => {
  await new Promise<void>((r) => smtp.close(() => r()));
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const client = {
  getMailboxLock: async () => ({ release: () => {} }),
  fetchOne: async () => ({ source: draft }),
} as unknown as ImapFlow;

const mail = (headers: string) => Buffer.from(`${headers}\r\nSubject: test\r\n\r\nhi\r\n`);
const mailFroms = () => smtpLines.filter((l) => /^MAIL FROM:/i.test(l));

const submit = (payload: Record<string, unknown> = {}) =>
  emailSubmissionSet(
    { accountId: String(account.id), create: { s: { emailId, ...payload } } },
    { cfg, account, client, store },
  );

describe("submission identity binding", () => {
  it("refuses an unknown, foreign, or non-string identityId without touching SMTP", async () => {
    draft = mail("From: alice@corp.example\r\nTo: bob@corp.example");

    for (const badId of [`i-${otherAccount.id}`, "i-nonexistent", 42, { id: `i-${account.id}` }]) {
      const res = await submit({ identityId: badId });
      expect(res.created).toBeNull();
      expect(res.notCreated?.s).toMatchObject({ type: "invalidProperties", properties: ["identityId"] });
    }
    expect(smtpLines).toEqual([]);
  });

  it("refuses an envelope MAIL FROM outside the account's identities", async () => {
    draft = mail("From: alice@corp.example\r\nTo: bob@corp.example");
    const res = await submit({
      identityId: `i-${account.id}`,
      envelope: { mailFrom: { email: "ceo@corp.example" }, rcptTo: [{ email: "bob@corp.example" }] },
    });
    expect(res.created).toBeNull();
    expect(res.notCreated?.s).toMatchObject({ type: "forbiddenMailFrom", mailFrom: "ceo@corp.example" });
    expect(smtpLines).toEqual([]);
  });

  it("refuses a From header outside the account's identities even with a valid client envelope", async () => {
    draft = mail("From: ceo@corp.example\r\nTo: bob@corp.example");

    const derived = await submit();
    expect(derived.created).toBeNull();
    expect(derived.notCreated?.s?.type).toBe("forbiddenMailFrom");

    const explicit = await submit({
      identityId: `i-${account.id}`,
      envelope: { mailFrom: { email: "alice@corp.example" }, rcptTo: [{ email: "bob@corp.example" }] },
    });
    expect(explicit.created).toBeNull();
    expect(explicit.notCreated?.s?.type).toBe("forbiddenFrom");
    expect(smtpLines).toEqual([]);
  });

  it("refuses a Sender header outside the account's identities", async () => {
    draft = mail("From: alice@corp.example\r\nSender: ceo@corp.example\r\nTo: bob@corp.example");

    const derived = await submit();
    expect(derived.created).toBeNull();
    expect(derived.notCreated?.s?.type).toBe("forbiddenMailFrom");

    const explicit = await submit({
      identityId: `i-${account.id}`,
      envelope: { mailFrom: { email: "alice@corp.example" }, rcptTo: [{ email: "bob@corp.example" }] },
    });
    expect(explicit.created).toBeNull();
    expect(explicit.notCreated?.s?.type).toBe("forbiddenFrom");
    expect(smtpLines).toEqual([]);
  });

  it("refuses an unauthorized From header even when Sender matches the account", async () => {
    draft = mail("From: ceo@corp.example\r\nSender: alice@corp.example\r\nTo: bob@corp.example");
    const res = await submit({ identityId: `i-${account.id}` });
    expect(res.created).toBeNull();
    expect(res.notCreated?.s?.type).toBe("forbiddenFrom");
    expect(smtpLines).toEqual([]);
  });

  it("refuses missing or duplicate From headers even with a client envelope", async () => {
    const env = { mailFrom: { email: "alice@corp.example" }, rcptTo: [{ email: "bob@corp.example" }] };

    draft = mail("To: bob@corp.example");
    expect((await submit({ envelope: env })).notCreated?.s?.type).toBe("invalidEmail");

    draft = mail("From: alice@corp.example\r\nFrom: ceo@corp.example\r\nTo: bob@corp.example");
    expect((await submit({ envelope: env })).notCreated?.s?.type).toBe("invalidEmail");

    expect(smtpLines).toEqual([]);
  });

  it("binds the submission to the selected identity when an account has multiple identities", async () => {
    const created = await identitySet(
      { accountId: String(account.id), create: { a: { email: "alias@corp.example" } } },
      { account, store },
    );
    const aliasId = created.created!.a!.id;

    // Using login identityId with the alias From header is refused.
    draft = mail("From: alias@corp.example\r\nTo: bob@corp.example");
    const mismatch = await submit({ identityId: `i-${account.id}` });
    expect(mismatch.created).toBeNull();
    expect(mismatch.notCreated?.s?.type).toBe("forbiddenMailFrom");
    expect(smtpLines).toEqual([]);

    // Using the alias identityId succeeds.
    const ok = await submit({ identityId: aliasId });
    expect(ok.notCreated).toBeNull();
    expect(ok.created?.s?.identityId).toBe(aliasId);
    expect(mailFroms()).toEqual(["MAIL FROM:<alias@corp.example>"]);

    // Omitting identityId matches the account's alias identity and records its id.
    smtpLines.length = 0;
    const inferred = await submit();
    expect(inferred.notCreated).toBeNull();
    expect(inferred.created?.s?.identityId).toBe(aliasId);
    expect(mailFroms()).toEqual(["MAIL FROM:<alias@corp.example>"]);
  });

  it("matches identity addresses case-insensitively", async () => {
    draft = mail("From: Alice <Alice@CORP.EXAMPLE>\r\nTo: bob@corp.example");
    const res = await submit({ identityId: `i-${account.id}` });
    expect(res.notCreated).toBeNull();
    expect(res.created?.s?.identityId).toBe(`i-${account.id}`);
    expect(mailFroms()).toEqual(["MAIL FROM:<Alice@corp.example>"]);
  });
});
