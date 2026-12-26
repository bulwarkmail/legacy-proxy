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

it("answers notFound for a message another client deleted while the folder was open", async () => {
  const f = fakeFolders(["INBOX", "Trash"]);
  const id = f.add("INBOX");
  await emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$seen": true } } }, f.ctx);
  f.deleteElsewhere("INBOX", 1);
  const res = await emailSet({ accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Trash") } } }, f.ctx);
  expect(res.updated).toBeNull();
  expect(res.notUpdated?.[id]).toMatchObject({ type: "notFound" });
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
