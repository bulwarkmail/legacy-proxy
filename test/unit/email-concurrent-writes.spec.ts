// Concurrent Email/set, Email/import and Email/copy calls carrying the same
// ifInState must execute in turn so a retried create, import or copy cannot
// pass the state check twice and store duplicate mail.

import { expect, it } from "vitest";
import { emailCopy, emailImport, emailSet } from "../../src/jmap/methods/email.js";
import { encodeEmailState } from "../../src/state/states.js";
import { fakeFolders } from "./fake-folders.js";

const delay = () => new Promise<void>((r) => setTimeout(r, 20));

it("does not duplicate a conditional Email/set create when retries overlap", async () => {
  const f = fakeFolders(["Drafts"]);
  const origAppend = f.ctx.client.append.bind(f.ctx.client);
  f.ctx.client.append = async (...args) => {
    await delay();
    return origAppend(...args);
  };
  const ifInState = encodeEmailState({ uidvalidity: 0, modseq: f.ctx.store.getState(f.ctx.account.id, "email") });
  const req = {
    accountId: f.accountId,
    ifInState,
    create: {
      d: {
        mailboxIds: f.in("Drafts"),
        subject: "draft",
        textBody: [{ partId: "t", type: "text/plain" }],
        bodyValues: { t: { value: "hi" } },
      },
    },
  };
  const [first, second] = await Promise.allSettled([emailSet(req, f.ctx), emailSet(req, f.ctx)]);
  expect(first).toMatchObject({ status: "fulfilled", value: { notCreated: null } });
  expect(second).toMatchObject({ status: "rejected", reason: { type: "stateMismatch" } });
  expect(f.folders.Drafts!.messages).toHaveLength(1);
});

it("does not duplicate a conditional Email/import or Email/copy when retries overlap", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  f.ctx.store.putUpload({
    id: "U1",
    accountId: f.ctx.account.id,
    ctype: "message/rfc822",
    body: Buffer.from("From: a@example.org\r\nMessage-ID: <1@example.org>\r\n\r\nhi\r\n"),
  });
  const origAppend = f.ctx.client.append.bind(f.ctx.client);
  f.ctx.client.append = async (...args) => {
    await delay();
    return origAppend(...args);
  };
  const origCopy = f.ctx.client.messageCopy.bind(f.ctx.client);
  f.ctx.client.messageCopy = async (...args) => {
    await delay();
    return origCopy(...args);
  };

  const state1 = encodeEmailState({ uidvalidity: 0, modseq: f.ctx.store.getState(f.ctx.account.id, "email") });
  const imp = { accountId: f.accountId, ifInState: state1, emails: { i: { blobId: "U1", mailboxIds: f.in("Archive") } } };
  const [i1, i2] = await Promise.allSettled([emailImport(imp, f.ctx), emailImport(imp, f.ctx)]);
  expect(i1).toMatchObject({ status: "fulfilled", value: { notCreated: null } });
  expect(i2).toMatchObject({ status: "rejected", reason: { type: "stateMismatch" } });
  expect(f.folders.Archive!.messages).toHaveLength(1);

  const state2 = encodeEmailState({ uidvalidity: 0, modseq: f.ctx.store.getState(f.ctx.account.id, "email") });
  const cp = { accountId: f.accountId, fromAccountId: f.accountId, ifInState: state2, create: { c: { id, mailboxIds: f.in("Archive") } } };
  const [c1, c2] = await Promise.allSettled([emailCopy(cp, f.ctx), emailCopy(cp, f.ctx)]);
  expect(c1).toMatchObject({ status: "fulfilled", value: { notCreated: null } });
  expect(c2).toMatchObject({ status: "rejected", reason: { type: "stateMismatch" } });
  expect(f.folders.Archive!.messages).toHaveLength(2);
});
