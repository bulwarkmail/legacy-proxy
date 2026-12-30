// Email/copy with onSuccessDestroyOriginal deletes the originals after the
// copy. One the server refuses to delete is still there, so neither the
// response nor Email/changes may call it destroyed.

import { expect, it } from "vitest";
import { emailChanges, emailCopy, emailSet } from "../../src/jmap/methods/email.js";
import { SIDE_RESPONSES } from "../../src/jmap/router.js";
import { fakeFolders } from "./fake-folders.js";

it.each([true, false])("reports what became of the original (delete refused: %s)", async (refused) => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  const other = f.add("INBOX");
  // Fills the change log, so there is a state to ask from.
  const { newState } = await emailSet({ accountId: f.accountId, update: { [other]: { "keywords/$seen": true } } }, f.ctx);
  f.server.refuseDelete = refused;

  const res = await emailCopy(
    {
      accountId: f.accountId,
      fromAccountId: f.accountId,
      create: { c: { id, mailboxIds: f.in("Archive") } },
      onSuccessDestroyOriginal: true,
    },
    f.ctx,
  );
  expect(Object.keys(res.created ?? {})).toEqual(["c"]);
  const [name, implicit] = res[SIDE_RESPONSES]![0]!;
  expect(name).toBe("Email/set");
  expect(implicit).toMatchObject(
    refused ? { destroyed: null, notDestroyed: { [id]: { type: "serverFail" } } } : { destroyed: [id], notDestroyed: null },
  );
  const changes = await emailChanges({ accountId: f.accountId, sinceState: newState }, f.ctx);
  expect(changes).toMatchObject({ created: [f.emailId("Archive", 1)], destroyed: refused ? [] : [id] });
});

it("keeps the copy when its folder can't keep a label", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  f.folders.Archive!.permanentFlags = new Set(["\\Seen"]);
  const id = f.add("INBOX");
  const res = await emailCopy(
    {
      accountId: f.accountId,
      fromAccountId: f.accountId,
      create: { c: { id, mailboxIds: f.in("Archive"), keywords: { "$label:red": true } } },
    },
    f.ctx,
  );
  expect(res.created?.c).toMatchObject({ id: f.emailId("Archive", 1) });
  expect(f.calls).toEqual(["COPY Archive"]);
});

it("refuses a keyword IMAP can't hold before it copies", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  const res = await emailCopy(
    { accountId: f.accountId, fromAccountId: f.accountId, create: { c: { id, mailboxIds: f.in("Archive"), keywords: { "a b": true } } } },
    f.ctx,
  );
  expect(res.notCreated?.c).toMatchObject({ type: "invalidProperties" });
  expect(f.calls).toEqual([]);
});

it("preserves the original when only the delete condition is stale", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  const { oldState } = await emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$seen": true } } }, f.ctx);
  const res = await emailCopy({
    accountId: f.accountId,
    fromAccountId: f.accountId,
    create: { c: { id, mailboxIds: f.in("Archive") } },
    onSuccessDestroyOriginal: true,
    destroyFromIfInState: oldState,
  }, f.ctx);
  expect(res.created?.c?.id).toBe(f.emailId("Archive", 1));
  expect(res[SIDE_RESPONSES]?.[0]).toMatchObject(["error", { type: "stateMismatch" }, ""]);
  expect(f.folders.INBOX!.messages).toHaveLength(1);
});

it.each([{}, { keywords: { $seen: true } }])("protects the original and a replacement folder after COPY %j", async (changes) => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  const copy = f.ctx.client.messageCopy.bind(f.ctx.client);
  f.ctx.client.messageCopy = async (...args) => {
    const res = await copy(...args);
    f.folders.Archive = { uidValidity: 200, next: 1, messages: [] };
    f.add("Archive");
    return res;
  };
  const res = await emailCopy({
    accountId: f.accountId,
    fromAccountId: f.accountId,
    onSuccessDestroyOriginal: true,
    create: { c: { id, mailboxIds: f.in("Archive"), ...changes } },
  }, f.ctx);
  expect(res.notCreated?.c?.type).toBe("serverPartialFail");
  expect(res.newState).not.toBe(res.oldState);
  expect(f.folders.INBOX!.messages).toHaveLength(1);
  expect(f.folders.Archive!.messages[0]!.flags.size).toBe(0);
});

it("clears inherited flags when copying with empty keywords", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX", "<m1@example.org>", new Date("2026-12-14T10:00:00Z"), ["\\Seen", "\\Flagged"]);
  const res = await emailCopy({
    accountId: f.accountId,
    fromAccountId: f.accountId,
    create: {
      cleared: { id, mailboxIds: f.in("Archive"), keywords: {} },
      kept: { id, mailboxIds: f.in("Archive") },
    },
  }, f.ctx);
  expect(res.created?.cleared?.id).toBe(f.emailId("Archive", 1));
  expect([...f.folders.Archive!.messages[0]!.flags]).toEqual([]);
  expect([...f.folders.Archive!.messages[1]!.flags].sort()).toEqual(["\\Flagged", "\\Seen"]);
});
