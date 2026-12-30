// A folder deleted and created again under its name counts its UIDs from 1
// again. An id from before then names no message in it.

import { expect, it } from "vitest";
import { applyEmailUpdate, emailChanges, emailCopy, emailQuery, emailSet } from "../../src/jmap/methods/email.js";
import { readBlob } from "../../src/jmap/blobs.js";
import { currentEmailId } from "../../src/jmap/movedEmails.js";
import { decodeEmailId, encodeBlobId } from "../../src/mapping/ids.js";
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

it("drops cached email rows when destroying via Email/copy or empty mailboxIds", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const first = f.add("INBOX", "<a@example.org>");
  const second = f.add("INBOX", "<b@example.org>");
  const mboxId = decodeEmailId(first).mailboxIdx;
  f.ctx.store.upsertEmailCacheRows([
    { accountId: f.ctx.account.id, mailboxId: mboxId, uidvalidity: 100, uid: 1, internaldate: 1000, size: 10 },
    { accountId: f.ctx.account.id, mailboxId: mboxId, uidvalidity: 100, uid: 2, internaldate: 2000, size: 10 },
  ]);

  await emailCopy(
    {
      accountId: f.accountId,
      fromAccountId: f.accountId,
      create: { c: { id: first, mailboxIds: f.in("Archive") } },
      onSuccessDestroyOriginal: true,
    },
    f.ctx,
  );
  await applyEmailUpdate(second, { mailboxIds: {} }, f.ctx);

  expect(f.ctx.store.getEmailCacheRows(f.ctx.account.id, mboxId, 100, [1, 2]).size).toBe(0);
});

it("skips folders whose UIDVALIDITY rolled before attachment or date post-filters", async () => {
  for (const filter of [
    { hasAttachment: false },
    { after: "2026-01-01T00:00:00Z" },
  ] as const) {
    const f = fakeFolders(["INBOX"]);
    const oldId = f.add("INBOX", "<old@example.org>");
    const mboxId = decodeEmailId(oldId).mailboxIdx;
    const inboxId = Object.keys(f.in("INBOX"))[0]!;
    const origSearch = f.ctx.client.search.bind(f.ctx.client);
    f.ctx.client.search = (async (...args: Parameters<typeof origSearch>) => {
      const uids = await origSearch(...args);
      // Simulate folder recreation between SEARCH and the post-filter FETCH.
      f.folders.INBOX!.uidValidity = 900;
      return uids;
    }) as typeof origSearch;
    f.ctx.client.fetch = (async function* () {
      yield {
        uid: 1,
        internalDate: new Date("2026-06-01T12:00:00Z"),
        bodyStructure: { type: "text/plain", part: "1", size: 5 },
      };
    }) as never;

    const res = await emailQuery({ accountId: f.accountId, filter: { inMailbox: inboxId, ...filter } }, f.ctx);
    expect(res.ids, JSON.stringify(filter)).toEqual([]);
    expect(f.ctx.store.getEmailCacheRows(f.ctx.account.id, mboxId, 100, [1]).size, JSON.stringify(filter)).toBe(0);
  }
});

it("ignores a zero UIDVALIDITY in COPYUID instead of minting a wildcard email id", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  const { newState } = await emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$seen": true } } }, f.ctx);
  f.ctx.client.messageMove = async () => ({ path: "INBOX", destination: "Archive", uidValidity: 0n, uidMap: new Map([[1, 7]]) });

  const res = await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Archive") } } }, f.ctx);
  expect(res.updated).toEqual({ [id]: null });
  expect(currentEmailId(f.ctx.store, f.ctx.account.id, id)).toBe("");
  await expect(emailChanges({ accountId: f.accountId, sinceState: newState }, f.ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });
});
