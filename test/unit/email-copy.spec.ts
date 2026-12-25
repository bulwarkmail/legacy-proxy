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
