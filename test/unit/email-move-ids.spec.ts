// A move gives a message a new id. A client goes on with the id it knows
// until it has read the changes: Undo sends the old one right after the move.

import { expect, it } from "vitest";
import { emailChanges, emailSet } from "../../src/jmap/methods/email.js";
import { currentEmailId } from "../../src/jmap/movedEmails.js";
import { fakeFolders } from "./fake-folders.js";

it("moves a message back by the id it had before the move", async () => {
  const f = fakeFolders(["INBOX", "Trash"]);
  const id = f.add("INBOX");
  await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Trash") } } }, f.ctx);
  expect(f.folders.Trash!.messages).toHaveLength(1);

  const undo = await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("INBOX") } } }, f.ctx);
  expect(undo.updated).toEqual({ [id]: null });
  expect(f.folders.INBOX!.messages).toHaveLength(1);
  expect(f.folders.Trash!.messages).toHaveLength(0);

  await emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$seen": true } } }, f.ctx);
  expect([...f.folders.INBOX!.messages[0]!.flags]).toEqual(["\\Seen"]);
});

it("moves a message back after a restart of the proxy", async () => {
  const f = fakeFolders(["INBOX", "Trash"]);
  const id = f.add("INBOX");
  await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Trash") } } }, f.ctx);
  const undo = await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("INBOX") } } }, f.restarted());
  expect(undo.updated).toEqual({ [id]: null });
  expect(f.folders.INBOX!.messages).toHaveLength(1);
});

it("follows the ids of moves of the last week, up to a number per account", () => {
  const { account, store } = fakeFolders([]).ctx;
  const day = 24 * 60 * 60_000;
  store.putMovedEmails(account.id, [["a", "b"]], Date.now() - 8 * day);
  store.putMovedEmails(account.id, [["c", "d"], ["d", "e"]]);
  expect(["a", "c"].map((id) => currentEmailId(store, account.id, id))).toEqual(["a", "e"]);
  store.putMovedEmails(account.id, [["f", "g"], ["h", "i"]], Date.now(), 2);
  expect(["c", "f", "h"].map((id) => currentEmailId(store, account.id, id))).toEqual(["c", "g", "i"]);
});

it("follows a message back to an id it had before", () => {
  const { account, store } = fakeFolders([]).ctx;
  // Gmail: archive, Undo, archive again. All Mail has the message under one id all the time.
  store.putMovedEmails(account.id, [["inbox-1", "all-1"]]);
  store.putMovedEmails(account.id, [["all-1", "inbox-2"]]);
  store.putMovedEmails(account.id, [["inbox-2", "all-1"]]);
  expect(["inbox-1", "inbox-2", "all-1"].map((id) => currentEmailId(store, account.id, id))).toEqual(["all-1", "all-1", "all-1"]);
});

it.each([[["MOVE"]], [[]]])("finds a moved message on a server that doesn't tell its new UID (%j)", async (capabilities) => {
  const f = fakeFolders(["INBOX", "Trash"], capabilities);
  f.add("Trash", "<same@test>");
  const id = f.add("INBOX", "<same@test>");
  const other = f.add("INBOX");
  await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Trash") }, [other]: { mailboxIds: f.in("Trash") } } }, f.ctx);
  const undo = await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("INBOX") } } }, f.ctx);
  expect(undo.updated).toEqual({ [id]: null });
  expect(f.folders.INBOX!.messages.map((m) => m.messageId)).toEqual(["<same@test>"]);
  expect(f.folders.Trash!.messages.map((m) => m.uid)).toEqual([1, 3]);
});

it("takes none of two moved messages that look the same, and doesn't say it deleted one", async () => {
  const f = fakeFolders(["INBOX", "Trash"], []);
  const ids = [f.add("INBOX", "<twin@test>"), f.add("INBOX", "<twin@test>")];
  await emailSet({ accountId: f.accountId, update: Object.fromEntries(ids.map((id) => [id, { mailboxIds: f.in("Trash") }])) }, f.ctx);
  const undo = await emailSet({ accountId: f.accountId, update: { [ids[0]!]: { mailboxIds: f.in("INBOX") } }, destroy: [ids[1]!] }, f.ctx);
  expect(undo.notUpdated?.[ids[0]!]).toMatchObject({ type: "notFound" });
  expect(undo.notDestroyed?.[ids[1]!]).toMatchObject({ type: "notFound" });
  expect(f.folders.Trash!.messages).toHaveLength(2);
});

it("answers notFound for a message another client deleted while the folder was open", async () => {
  const f = fakeFolders(["INBOX", "Trash"]);
  const id = f.add("INBOX");
  await emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$seen": true } } }, f.ctx);
  f.deleteElsewhere("INBOX", 1);
  const res = await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Trash") } } }, f.ctx);
  expect(res.updated).toBeNull();
  expect(res.notUpdated?.[id]).toMatchObject({ type: "notFound" });
});

it("doesn't call a message gone whose new UID the server leaves out", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const [told, untold] = [f.add("INBOX"), f.add("INBOX")];
  const { newState } = await emailSet({ accountId: f.accountId, update: { [told]: { "keywords/$seen": true } } }, f.ctx);
  const move = f.ctx.client.messageMove.bind(f.ctx.client);
  f.ctx.client.messageMove = async (range, dest, options) => {
    const moved = await move(range, dest, options);
    if (moved) moved.uidMap?.delete(2);
    return moved;
  };
  const res = await emailSet(
    { accountId: f.accountId, update: { [told]: { mailboxIds: f.in("Archive") }, [untold]: { mailboxIds: f.in("Archive") } } },
    f.ctx,
  );
  expect(res.updated).toEqual({ [told]: null, [untold]: null });
  // Clients read the folder again, which is how they learn its id.
  await expect(emailChanges({ accountId: f.accountId, sinceState: newState }, f.ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });
});

it("tells other clients the old id is gone and names the new one", async () => {
  const f = fakeFolders(["INBOX", "Archive"]);
  const id = f.add("INBOX");
  const other = f.add("INBOX");
  // Fills the change log, so there is a state to ask from.
  const { newState } = await emailSet({ accountId: f.accountId, update: { [other]: { "keywords/$seen": true } } }, f.ctx);
  await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Archive") } } }, f.ctx);

  const changes = await emailChanges({ accountId: f.accountId, sinceState: newState }, f.ctx);
  expect(changes).toMatchObject({ created: [f.emailId("Archive", 1)], updated: [], destroyed: [id] });
});

it("answers notFound for a message that is gone, and still changes the others", async () => {
  const f = fakeFolders(["INBOX"]);
  const id = f.add("INBOX");
  const gone = f.emailId("INBOX", 99);
  const res = await emailSet(
    { accountId: f.accountId, update: { [id]: { "keywords/$seen": true }, [gone]: { "keywords/$seen": true } } },
    f.ctx,
  );
  expect(res.updated).toEqual({ [id]: null });
  expect(res.notUpdated?.[gone]).toMatchObject({ type: "notFound" });
});
