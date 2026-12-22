import { expect, it } from "vitest";
import { ImapFlow } from "imapflow";
import { jsonDraft, send, smtpData, useSubmitHarness } from "./submit-harness.js";

useSubmitHarness();

// Exercise ImapFlow's fetchOne selection with the rows returned by UID FETCH.
function drafts(list: unknown[]) {
  return Object.assign(new ImapFlow({ host: "imap.test", port: 993, secure: true, logger: false }), {
    getMailboxLock: async () => ({ release: () => {} }),
    mailbox: { path: "Drafts", exists: 2 },
    run: async () => ({ list }),
  });
}

it("submits the draft when an unsolicited flag update precedes its FETCH row", async () => {
  const client = drafts([
    { seq: 2, uid: 2, flags: new Set(["\\Seen"]) },
    { seq: 1, uid: 1, source: await jsonDraft([{ email: "bob@corp.example" }]) },
  ]);
  const result = await send(undefined, client);
  expect(result.created?.s).toBeDefined();
  expect(smtpData).toHaveLength(1);
});

it("reports notFound without submitting when the draft is missing", async () => {
  const result = await send(undefined, drafts([]));
  expect(result.notCreated?.s).toMatchObject({ type: "notFound", description: "notFound" });
  expect(smtpData).toHaveLength(0);
});
