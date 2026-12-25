// A folder deleted and created again under its name counts its UIDs from 1
// again. An id from before then names no message in it.

import { expect, it } from "vitest";
import { emailCopy, emailSet } from "../../src/jmap/methods/email.js";
import { readBlob } from "../../src/jmap/blobs.js";
import { encodeBlobId } from "../../src/mapping/ids.js";
import { fakeFolders } from "./fake-folders.js";
import { jsonDraft, send, smtpData, useSubmitHarness } from "./submit-harness.js";
import type { ImapFlow } from "imapflow";

useSubmitHarness();

function recreated() {
  const f = fakeFolders(["INBOX", "Trash"]);
  const old = f.add("INBOX");
  f.folders.INBOX = { uidValidity: 900, next: 1, messages: [] };
  f.add("INBOX", "<other@test>");
  return { f, old };
}

it.each<[string, (f: ReturnType<typeof fakeFolders>, id: string) => Promise<{ type: string } | undefined>]>([
  ["delete", async (f, id) => (await emailSet({ accountId: f.accountId, destroy: [id] }, f.ctx)).notDestroyed?.[id]],
  [
    "move",
    async (f, id) =>
      (await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Trash") } } }, f.ctx)).notUpdated?.[id],
  ],
  [
    "copy",
    async (f, id) =>
      (await emailCopy({ accountId: f.accountId, fromAccountId: f.accountId, create: { c: { id, mailboxIds: f.in("Trash") } } }, f.ctx))
        .notCreated?.c,
  ],
])("doesn't %s the message that has the UID now", async (_what, run) => {
  const { f, old } = recreated();
  expect(await run(f, old)).toMatchObject({ type: "notFound" });
  expect(f.calls).toEqual([]);
  expect(f.folders.INBOX!.messages).toHaveLength(1);
});

it("doesn't read it as a blob", async () => {
  const { f, old } = recreated();
  expect(await readBlob(encodeBlobId(old), f.ctx)).toBeNull();
});

it("doesn't send it", async () => {
  const source = await jsonDraft([{ email: "bob@corp.example" }]);
  const client = {
    mailbox: { path: "Drafts", uidValidity: 2n },
    getMailboxLock: async () => ({ release: () => {} }),
    fetchOne: async () => ({ source }),
  } as unknown as ImapFlow;
  expect((await send(undefined, client)).notCreated?.s).toMatchObject({ type: "notFound" });
  expect(smtpData).toEqual([]);
});

it("takes an id made without a UIDVALIDITY as it is", async () => {
  const { f } = recreated();
  const id = f.emailId("INBOX", 1, 0);
  expect((await emailSet({ accountId: f.accountId, destroy: [id] }, f.ctx)).destroyed).toEqual([id]);
});
