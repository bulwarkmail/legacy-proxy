// Without the MOVE extension a move is a COPY and then a delete. When the
// server refuses the delete the copies are made, so the move must not be
// tried again.

import { expect, it } from "vitest";
import { applyEmailUpdate, emailChanges, emailSet } from "../../src/jmap/methods/email.js";
import { fakeFolders } from "./fake-folders.js";

it.each([1, 2])("copies %i messages once when the delete is refused, and lets clients see the copies", async (count) => {
  const f = fakeFolders(["Shared", "Archive"], ["UIDPLUS"]);
  f.server.refuseDelete = true;
  const ids = Array.from({ length: count }, () => f.add("Shared"));
  const res = await emailSet(
    { accountId: f.accountId, update: Object.fromEntries(ids.map((id) => [id, { mailboxIds: f.in("Archive") }])) },
    f.ctx,
  );
  expect(Object.keys(res.notUpdated ?? {}).sort()).toEqual([...ids].sort());
  expect(res.notUpdated?.[ids[0]!]?.type).toBe("serverPartialFail");
  expect(f.folders.Archive!.messages).toHaveLength(count);
  expect(res.newState).not.toBe(res.oldState);
});

it("lets clients look again when the connection was lost during a move, and doesn't try twice", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const ids = [f.add("INBOX"), f.add("INBOX")];
  let moves = 0;
  f.ctx.client.messageMove = async () => {
    moves++;
    Object.assign(f.ctx.client, { usable: false });
    return false;
  };
  const res = await emailSet(
    { accountId: f.accountId, update: Object.fromEntries(ids.map((id) => [id, { mailboxIds: f.in("Archive") }])) },
    f.ctx,
  );
  expect(res.notUpdated?.[ids[0]!]).toMatchObject({ type: "serverPartialFail", description: expect.stringContaining("connection") });
  expect(res.newState).not.toBe(res.oldState);
  expect(moves).toBe(1);
});

it("lets clients see what a failed MOVE did move", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const [first, second] = [f.add("INBOX"), f.add("INBOX")];
  const { newState } = await emailSet({ accountId: f.accountId, update: { [second]: { "keywords/$seen": true } } }, f.ctx);
  const move = f.ctx.client.messageMove.bind(f.ctx.client);
  f.ctx.client.messageMove = async (range, dest, options) => {
    const uids = range as number[];
    if (uids.length === 1) return move(range, dest, options);
    await move(uids.slice(0, 1), dest, options);
    return false;
  };
  const res = await emailSet(
    { accountId: f.accountId, update: { [first]: { mailboxIds: f.in("Archive") }, [second]: { mailboxIds: f.in("Archive") } } },
    f.ctx,
  );
  expect(res.updated).toEqual({ [second]: null });
  expect(f.folders.Archive!.messages).toHaveLength(2);
  await expect(emailChanges({ accountId: f.accountId, sinceState: newState }, f.ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });
});

it("reports serverPartialFail and advances state when flags change before a refused move", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  const { newState } = await emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$flagged": true } } }, f.ctx);
  f.ctx.client.messageMove = async () => false;

  const res = await emailSet(
    { accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Archive"), "keywords/$seen": true } } },
    f.ctx,
  );
  expect(res.notUpdated?.[id]?.type).toBe("serverPartialFail");
  expect(res.newState).not.toBe(res.oldState);
  expect(f.folders.INBOX!.messages[0]!.flags.has("\\Seen")).toBe(true);
  await expect(emailChanges({ accountId: f.accountId, sinceState: newState }, f.ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });

  await expect(
    applyEmailUpdate(id, { mailboxIds: f.in("Archive"), "keywords/$seen": false }, f.ctx),
  ).rejects.toMatchObject({ type: "serverPartialFail" });
});

it("keeps the connection-lost warning when flags changed before a dropped move", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  f.ctx.client.messageMove = async () => {
    Object.assign(f.ctx.client, { usable: false });
    return false;
  };
  const res = await emailSet(
    { accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Archive"), "keywords/$seen": true } } },
    f.ctx,
  );
  expect(res.notUpdated?.[id]).toMatchObject({
    type: "serverPartialFail",
    description: expect.stringContaining("connection"),
  });
});

it("treats MOVE and UIDPLUS as present on an IMAP4rev2 session", async () => {
  const f = fakeFolders(["INBOX", "Archive"], ["IMAP4rev2"]);
  Object.assign(f.ctx.client, { enabled: new Set(["IMAP4REV2"]) });
  const [first, second] = [f.add("INBOX"), f.add("INBOX")];
  const move = f.ctx.client.messageMove.bind(f.ctx.client);
  let statusCalls = 0;
  const origStatus = f.ctx.client.status.bind(f.ctx.client);
  f.ctx.client.status = (async (...args: Parameters<typeof origStatus>) => {
    statusCalls++;
    return origStatus(...args);
  }) as typeof origStatus;
  f.ctx.client.messageMove = async (range, dest, options) => {
    const uids = range as number[];
    // Fail the batch atomically, succeed per-message: only attempted when MOVE is recognized.
    if (uids.length > 1) return false;
    return move(range, dest, options);
  };

  const res = await emailSet(
    {
      accountId: f.accountId,
      update: {
        [first]: { mailboxIds: f.in("Archive") },
        [second]: { mailboxIds: f.in("Archive") },
      },
    },
    f.ctx,
  );
  expect(res.updated).toEqual({ [first]: null, [second]: null });
  expect(res.notUpdated).toBeNull();
  // UIDPLUS is folded into IMAP4rev2, so runUpdate does not run traceBeforeMove STATUS.
  // refreshMailboxCounts still calls STATUS on INBOX and Archive (2 calls), not a 3rd pre-move STATUS.
  expect(statusCalls).toBe(2);
});

it("reports serverPartialFail once and advances state when the connection drops during delete", async () => {
  const f = fakeFolders(["INBOX"]);
  const [first, second] = [f.add("INBOX"), f.add("INBOX")];
  const mboxId = f.ctx.store.prep("SELECT id FROM mailbox WHERE name = 'INBOX'").get() as { id: number };
  f.ctx.store.upsertEmailCacheRows([
    { accountId: f.ctx.account.id, mailboxId: mboxId.id, uidvalidity: 100, uid: 1, internaldate: 1000, size: 10 },
    { accountId: f.ctx.account.id, mailboxId: mboxId.id, uidvalidity: 100, uid: 2, internaldate: 2000, size: 10 },
  ]);
  const { newState } = await emailSet({ accountId: f.accountId, update: { [first]: { "keywords/$seen": true } } }, f.ctx);
  let deletes = 0;
  f.ctx.client.messageDelete = async () => {
    deletes++;
    Object.assign(f.ctx.client, { usable: false });
    return false;
  };

  const res = await emailSet({ accountId: f.accountId, destroy: [first, second] }, f.ctx);
  expect(deletes).toBe(1);
  expect(res.notDestroyed?.[first]).toMatchObject({ type: "serverPartialFail", description: expect.stringContaining("connection") });
  expect(res.notDestroyed?.[second]).toMatchObject({ type: "serverPartialFail", description: expect.stringContaining("connection") });
  expect(res.newState).not.toBe(res.oldState);
  expect(f.ctx.store.getEmailCacheRows(f.ctx.account.id, mboxId.id, 100, [1, 2]).size).toBe(0);
  await expect(emailChanges({ accountId: f.accountId, sinceState: newState }, f.ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });
});

it("reports forbidden without retrying per message when deleting in a read-only folder", async () => {
  const f = fakeFolders(["Shared"]);
  const [first, second] = [f.add("Shared"), f.add("Shared")];
  const origLock = f.ctx.client.getMailboxLock.bind(f.ctx.client);
  f.ctx.client.getMailboxLock = (async (path: string) => {
    const lock = await origLock(path);
    Object.assign(f.ctx.client.mailbox as object, { readOnly: true });
    return lock;
  }) as typeof origLock;
  let deletes = 0;
  f.ctx.client.messageDelete = async () => {
    deletes++;
    return false;
  };

  const res = await emailSet({ accountId: f.accountId, destroy: [first, second] }, f.ctx);
  expect(deletes).toBe(1);
  expect(res.notDestroyed?.[first]).toMatchObject({ type: "forbidden" });
  expect(res.notDestroyed?.[second]).toMatchObject({ type: "forbidden" });
});

it("splits oversized non-contiguous delete batches into bounded IMAP UID sets", async () => {
  const f = fakeFolders(["INBOX"]);
  const ids: string[] = [];
  // 700 non-contiguous 6-digit UIDs produce ~4900 bytes if sent uncompressed.
  for (let i = 0; i < 700; i++) {
    const uid = 100_000 + i * 2;
    f.folders.INBOX!.messages.push({ uid, flags: new Set(), messageId: `<${uid}@test>`, headers: `Message-ID: <${uid}@test>\r\n\r\n` });
    ids.push(f.emailId("INBOX", uid));
  }
  const seenRanges: (number[] | string)[] = [];
  f.ctx.client.messageDelete = async (range) => {
    seenRanges.push(range as number[] | string);
    return true;
  };

  const res = await emailSet({ accountId: f.accountId, destroy: ids }, f.ctx);
  expect(res.destroyed).toHaveLength(700);
  expect(seenRanges.length).toBeGreaterThan(1);
  for (const r of seenRanges) {
    expect(typeof r).toBe("string");
    expect((r as string).length).toBeLessThanOrEqual(4000);
  }
});

it("reports serverPartialFail and advances state when the connection drops during a flag edit or empty-mailbox delete", async () => {
  // Flag edit drops mid-STORE after the server may have applied the change.
  const f1 = fakeFolders(["INBOX"]);
  const id1 = f1.add("INBOX");
  const before1 = (await emailSet({ accountId: f1.accountId, update: {} }, f1.ctx)).newState;
  f1.ctx.client.messageFlagsAdd = async () => {
    f1.folders.INBOX!.messages[0]!.flags.add("\\Seen");
    Object.assign(f1.ctx.client, { usable: false });
    return false;
  };
  const res1 = await emailSet({ accountId: f1.accountId, update: { [id1]: { "keywords/$seen": true } } }, f1.ctx);
  expect(res1.notUpdated?.[id1]).toMatchObject({ type: "serverPartialFail", description: expect.stringContaining("connection") });
  expect(res1.newState).not.toBe(before1);
  await expect(emailChanges({ accountId: f1.accountId, sinceState: before1 }, f1.ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });

  // Delete via mailboxIds: {} drops mid-EXPUNGE: must advance state and clear cache.
  const f2 = fakeFolders(["INBOX"]);
  const id2 = f2.add("INBOX");
  const mboxId = (f2.ctx.store.prep("SELECT id FROM mailbox WHERE name = 'INBOX'").get() as { id: number }).id;
  f2.ctx.store.upsertEmailCacheRows([
    { accountId: f2.ctx.account.id, mailboxId: mboxId, uidvalidity: 100, uid: 1, internaldate: 1000, size: 10 },
  ]);
  const before2 = (await emailSet({ accountId: f2.accountId, update: {} }, f2.ctx)).newState;
  f2.ctx.client.messageDelete = async () => {
    Object.assign(f2.ctx.client, { usable: false });
    return false;
  };
  const res2 = await emailSet({ accountId: f2.accountId, update: { [id2]: { mailboxIds: {} } } }, f2.ctx);
  expect(res2.notUpdated?.[id2]).toMatchObject({ type: "serverPartialFail", description: expect.stringContaining("connection") });
  expect(res2.newState).not.toBe(before2);
  expect(f2.ctx.store.getEmailCacheRows(f2.ctx.account.id, mboxId, 100, [1]).size).toBe(0);
  await expect(emailChanges({ accountId: f2.accountId, sinceState: before2 }, f2.ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });
});
