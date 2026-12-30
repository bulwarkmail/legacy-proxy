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

it("keeps destroyFromIfInState valid when a sibling copy reconciles state", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const a = f.add("INBOX", "<a@example.org>");
  const b = f.add("INBOX", "<b@example.org>");
  const { newState } = await emailSet({ accountId: f.accountId, update: { [a]: { "keywords/$seen": true } } }, f.ctx);

  const origCopy = f.ctx.client.messageCopy.bind(f.ctx.client);
  let calls = 0;
  f.ctx.client.messageCopy = async (...args) => {
    calls++;
    if (calls === 2) {
      // Simulate UIDVALIDITY change on Archive during the second copy so c2 triggers reconcileStore.
      const res = await origCopy(...args);
      f.folders.Archive = { uidValidity: 200, next: 1, messages: [] };
      f.add("Archive", "<other@example.org>");
      return res;
    }
    return origCopy(...args);
  };

  const res = await emailCopy(
    {
      accountId: f.accountId,
      fromAccountId: f.accountId,
      onSuccessDestroyOriginal: true,
      destroyFromIfInState: newState,
      create: {
        c1: { id: a, mailboxIds: f.in("Archive") },
        c2: { id: b, mailboxIds: f.in("Archive") },
      },
    },
    f.ctx,
  );
  expect(res.created?.c1?.id).toBe(f.emailId("Archive", 1, 101));
  expect(res.notCreated?.c2?.type).toBe("serverPartialFail");
  expect(res[SIDE_RESPONSES]?.[0]?.[0]).toBe("Email/set");
  expect(res[SIDE_RESPONSES]?.[0]?.[1]).toMatchObject({ destroyed: [a], notDestroyed: null });
  expect(f.folders.INBOX!.messages.map((m) => m.messageId)).toEqual(["<b@example.org>"]);
});

it("protects the original and advances state when setting copy keywords fails", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX", "<m@example.org>", new Date("2026-12-14T10:00:00Z"), ["\\Flagged"]);
  f.ctx.client.messageFlagsSet = async () => false;

  const res = await emailCopy(
    {
      accountId: f.accountId,
      fromAccountId: f.accountId,
      onSuccessDestroyOriginal: true,
      create: { c: { id, mailboxIds: f.in("Archive"), keywords: { $seen: true } } },
    },
    f.ctx,
  );
  expect(res.created).toBeNull();
  expect(res.notCreated?.c?.type).toBe("serverPartialFail");
  expect(res.newState).not.toBe(res.oldState);
  expect(f.folders.INBOX!.messages).toHaveLength(1);
});

it("invalidates Email/changes when connection drops while destroying the original", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX", "<m@example.org>");
  const other = f.add("INBOX", "<other@example.org>");
  const { newState } = await emailSet({ accountId: f.accountId, update: { [other]: { "keywords/$seen": true } } }, f.ctx);

  f.ctx.client.messageDelete = async () => {
    Object.assign(f.ctx.client, { usable: false });
    return false;
  };

  const res = await emailCopy(
    {
      accountId: f.accountId,
      fromAccountId: f.accountId,
      onSuccessDestroyOriginal: true,
      create: { c: { id, mailboxIds: f.in("Archive") } },
    },
    f.ctx,
  );
  expect(res.created?.c?.id).toBe(f.emailId("Archive", 1));
  expect(res[SIDE_RESPONSES]?.[0]).toMatchObject([
    "Email/set",
    { destroyed: null, notDestroyed: { [id]: { type: "serverPartialFail" } } },
    "",
  ]);
  await expect(emailChanges({ accountId: f.accountId, sinceState: newState }, f.ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });
});
