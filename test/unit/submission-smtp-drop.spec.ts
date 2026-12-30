// When the SMTP connection drops after DATA has begun (354), the server may
// already have accepted the message for delivery. EmailSubmission/set must
// report serverPartialFail and advance the submission state so an ifInState
// retry cannot send the mail a second time.

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { ImapFlow } from "imapflow";
import { sealCredentials, sealPlace } from "../../src/auth/credentials.js";
import { emailSubmissionSet } from "../../src/jmap/methods/submission.js";
import { encodeEmailId } from "../../src/mapping/ids.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import type { AppConfig } from "../../src/util/config.js";

type SmtpMode = "ok" | "drop_after_dot" | "drop_before_data" | "temp_fail_data";

let mode: SmtpMode = "ok";
let accepted: string[] = [];
let smtp: net.Server;
let dir: string;
let store: Store;
let account: AccountRow;
let cfg: AppConfig;
let emailId: string;

const draft = Buffer.from(
  "From: alice@example.org\r\nTo: bob@example.org\r\nSubject: Drop test\r\nMessage-ID: <drop@example.org>\r\n\r\nHello\r\n",
);

const imap = {
  getMailboxLock: async () => ({ release: () => {} }),
  fetchOne: async () => ({ source: draft }),
} as unknown as ImapFlow;

beforeAll(async () => {
  smtp = net.createServer((sock) => {
    const connMode = mode;
    let buf = Buffer.alloc(0);
    let inData = false;
    sock.on("error", () => {});
    sock.write("220 test.example.org ESMTP\r\n");
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (inData) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          const body = buf.subarray(0, end).toString("utf8");
          buf = buf.subarray(end + 5);
          inData = false;
          if (connMode === "temp_fail_data") {
            sock.write("451 4.3.0 Try again later\r\n");
          } else {
            accepted.push(body);
            if (connMode === "drop_after_dot") {
              sock.destroy();
              return;
            }
            sock.write("250 2.0.0 Ok\r\n");
          }
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString("utf8");
        buf = buf.subarray(nl + 2);
        const cmd = line.split(" ")[0]!.toUpperCase();
        if (cmd === "EHLO") sock.write("250-test.example.org\r\n250 AUTH PLAIN\r\n");
        else if (cmd === "AUTH") sock.write("235 ok\r\n");
        else if (cmd === "MAIL" && connMode === "drop_before_data") {
          sock.destroy();
          return;
        } else if (cmd === "DATA") {
          inData = true;
          sock.write("354 go ahead\r\n");
        } else if (cmd === "QUIT") {
          sock.write("221 bye\r\n");
          sock.end();
        } else sock.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const port = (smtp.address() as net.AddressInfo).port;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lproxy-smtp-drop-"));
  store = new Store(dir);
  const vaultKey = crypto.randomBytes(32);
  cfg = {
    vaultKey,
    defaultProvider: "generic",
    providers: {
      generic: {
        imap: { host: "imap.example.org", port: 993 },
        smtp: { host: "127.0.0.1", port, secure: false },
        sieve: null,
        carddav: null,
        auth: { mech: ["PLAIN"] },
      },
    },
  } as unknown as AppConfig;
  account = store.upsertAccount({
    slug: "generic:alice@example.org",
    kind: "generic",
    host: "imap.example.org",
    username: "alice@example.org",
    vault: await sealCredentials(vaultKey, sealPlace.account("generic:alice@example.org"), {
      mech: "PLAIN",
      username: "alice@example.org",
      password: "pass",
    }),
  });
  const row = store.db
    .prepare(`INSERT INTO mailbox(account_id, name) VALUES(?, 'Drafts') RETURNING id`)
    .get(account.id) as { id: number };
  emailId = encodeEmailId({ accountIdx: account.id, mailboxIdx: row.id, uidvalidity: 1, uid: 1 });
});

beforeEach(() => {
  mode = "ok";
  accepted = [];
});

afterAll(async () => {
  await new Promise<void>((r) => smtp.close(() => r()));
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const send = (ifInState: string) =>
  emailSubmissionSet(
    { accountId: String(account.id), ifInState, create: { s: { emailId } } },
    { cfg, account, client: imap, store },
  );

it("reports serverPartialFail and advances state when SMTP drops after DATA so ifInState retries do not double-send", async () => {
  const state0 = `sub-${store.getState(account.id, "submission")}`;
  mode = "drop_after_dot";
  const res = await send(state0);
  expect(res.notCreated?.s?.type).toBe("serverPartialFail");
  expect(res.newState).not.toBe(state0);
  expect(accepted).toHaveLength(1);

  mode = "ok";
  await expect(send(state0)).rejects.toMatchObject({ type: "stateMismatch" });
  expect(accepted).toHaveLength(1);
});

it("keeps serverFail and unchanged state when SMTP drops before DATA or refuses with 451", async () => {
  for (const m of ["drop_before_data", "temp_fail_data"] as const) {
    const state0 = `sub-${store.getState(account.id, "submission")}`;
    mode = m;
    const res = await send(state0);
    expect(res.notCreated?.s?.type).toBe("serverFail");
    expect(res.newState).toBe(state0);
    expect(accepted).toHaveLength(0);
  }
});
