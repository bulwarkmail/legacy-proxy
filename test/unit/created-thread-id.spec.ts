// Email/set create, Email/import and Email/copy return the same header-derived
// threadId that Email/get and Thread/get compute.

import { expect, it } from "vitest";
import { computeThreadIdFromHeaders, parseHeaderBlock } from "../../src/imap/headers.js";
import { emailCopy, emailImport, emailSet } from "../../src/jmap/methods/email.js";
import { fakeFolders } from "./fake-folders.js";

it("returns the header-derived threadId from create, import and copy", async () => {
  const f = fakeFolders(["INBOX", "Drafts", "Archive"]);
  const rootThread = computeThreadIdFromHeaders(parseHeaderBlock("Message-ID: <root@example.org>\r\n"));
  expect(rootThread).toBeTruthy();

  const created = await emailSet(
    {
      accountId: f.accountId,
      create: {
        d: {
          mailboxIds: f.in("Drafts"),
          from: [{ email: "alice@example.org" }],
          to: [{ email: "bob@example.org" }],
          subject: "Re: thread",
          messageId: ["reply@example.org"],
          inReplyTo: ["root@example.org"],
          references: ["root@example.org"],
          textBody: [{ partId: "t", type: "text/plain" }],
          bodyValues: { t: { value: "hi" } },
        },
      },
    },
    f.ctx,
  );
  expect((created.created?.d as { threadId?: string })?.threadId).toBe(rootThread);

  f.ctx.store.putUpload({
    id: "Ureply",
    accountId: f.ctx.account.id,
    ctype: "message/rfc822",
    body: Buffer.from(
      "From: alice@example.org\r\nMessage-ID: <imported@example.org>\r\nReferences: <root@example.org>\r\n\r\nHello\r\n",
    ),
  });
  const imported = await emailImport(
    { accountId: f.accountId, emails: { i: { blobId: "Ureply", mailboxIds: f.in("INBOX") } } },
    f.ctx,
  );
  expect(imported.created?.i?.threadId).toBe(rootThread);

  const copied = await emailCopy(
    {
      accountId: f.accountId,
      fromAccountId: f.accountId,
      create: { c: { id: imported.created!.i!.id, mailboxIds: f.in("Archive") } },
    },
    f.ctx,
  );
  expect(copied.created?.c?.threadId).toBe(rootThread);
});
