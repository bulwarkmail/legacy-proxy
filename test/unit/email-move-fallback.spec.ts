// Without the MOVE extension a move is a COPY and then a delete. When the
// server refuses the delete the copies are made, so the move must not be
// tried again.

import { expect, it } from "vitest";
import { emailSet } from "../../src/jmap/methods/email.js";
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
  expect(f.folders.Archive!.messages).toHaveLength(count);
  expect(res.newState).not.toBe(res.oldState);
});
