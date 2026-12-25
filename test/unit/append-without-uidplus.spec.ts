// A server without UIDPLUS doesn't say which UID a stored message got. The
// message is there all the same, so the create must not fail: the client
// would store it again.

import { expect, it } from "vitest";
import { emailCopy, emailImport, emailSet } from "../../src/jmap/methods/email.js";
import { fakeFolders } from "./fake-folders.js";

it("finds a saved draft by its Message-ID", async () => {
  const f = fakeFolders(["INBOX", "Drafts"], []);
  // The version this save replaces, and mail that arrived meanwhile.
  f.add("Drafts", "<draft@test>");
  const append = f.ctx.client.append.bind(f.ctx.client);
  f.ctx.client.append = async (...args) => {
    const res = await append(...args);
    f.add("Drafts", "<other@test>");
    return res;
  };
  const res = await emailSet(
    {
      accountId: f.accountId,
      create: { d: { mailboxIds: f.in("Drafts"), messageId: ["draft@test"], bodyValues: { "1": { value: "x" } }, textBody: [{ partId: "1" }] } },
    },
    f.ctx,
  );
  expect(res.created?.d).toMatchObject({ id: f.emailId("Drafts", 2) });
});

it("imports a message", async () => {
  const f = fakeFolders(["INBOX"], []);
  f.ctx.store.putUpload({
    id: "Umail",
    accountId: f.ctx.account.id,
    ctype: "message/rfc822",
    body: Buffer.from("From: a@test\r\nMessage-ID: <in@test>\r\n\r\nHello\r\n"),
  });
  const res = await emailImport({ accountId: f.accountId, emails: { i: { blobId: "Umail", mailboxIds: f.in("INBOX") } } }, f.ctx);
  expect(res.created?.i).toMatchObject({ id: f.emailId("INBOX", 1) });
});

it("copies a message, and answers notFound for one that is gone", async () => {
  const f = fakeFolders(["INBOX", "Archive"], []);
  const id = f.add("INBOX");
  const res = await emailCopy(
    {
      accountId: f.accountId,
      fromAccountId: f.accountId,
      create: { c: { id, mailboxIds: f.in("Archive") }, gone: { id: f.emailId("INBOX", 99), mailboxIds: f.in("Archive") } },
    },
    f.ctx,
  );
  expect(res.created?.c).toMatchObject({ id: f.emailId("Archive", 1) });
  expect(res.notCreated?.gone).toMatchObject({ type: "notFound" });
});
