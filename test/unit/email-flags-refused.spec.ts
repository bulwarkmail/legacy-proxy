// A flag the mail server didn't store must not be reported as set: it looks
// saved in the list and is gone after a reload.

import { expect, it } from "vitest";
import { emailSet } from "../../src/jmap/methods/email.js";
import { fakeFolders } from "./fake-folders.js";

it("reports a flag change the server refused", async () => {
  const f = fakeFolders(["Shared"]);
  f.folders.Shared!.readOnly = true;
  const id = f.add("Shared");
  for (const value of [true, null]) {
    const res = await emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$seen": value } } }, f.ctx);
    expect(res.updated).toBeNull();
    expect(res.notUpdated?.[id]).toMatchObject({ type: "forbidden" });
  }
});

it("reports a label the folder doesn't keep, also next to a flag it does", async () => {
  const f = fakeFolders(["INBOX"]);
  f.folders.INBOX!.permanentFlags = new Set(["\\Seen", "\\Flagged"]);
  const id = f.add("INBOX");
  const res = await emailSet(
    { accountId: f.accountId, update: { [id]: { "keywords/$seen": true, "keywords/$label:red": true } } },
    f.ctx,
  );
  expect(res.updated).toBeNull();
  expect(res.notUpdated?.[id]).toMatchObject({ type: "invalidProperties", properties: ["keywords"] });
});

it("still moves a message to Junk where the folder can't keep $junk", async () => {
  const f = fakeFolders(["INBOX", "Junk"]);
  f.folders.INBOX!.permanentFlags = new Set(["\\Seen"]);
  const id = f.add("INBOX");
  const res = await emailSet(
    { accountId: f.accountId, update: { [id]: { mailboxIds: f.in("Junk"), "keywords/$junk": true, "keywords/$seen": true } } },
    f.ctx,
  );
  expect(res.updated).toEqual({ [id]: null });
  expect([...f.folders.Junk!.messages[0]!.flags]).toEqual(["\\Seen"]);
});

it("moves a message with the flags spelled as the folder spells them, and clears the others", async () => {
  const f = fakeFolders(["INBOX", "Junk"]);
  f.folders.INBOX!.permanentFlags = new Set(["\\Seen", "$junk"]);
  const spelled = f.add("INBOX");
  const cleared = f.add("INBOX");
  await emailSet({ accountId: f.accountId, update: { [cleared]: { "keywords/$seen": true } } }, f.ctx);
  const res = await emailSet(
    {
      accountId: f.accountId,
      update: {
        [spelled]: { mailboxIds: f.in("Junk"), "keywords/$junk": true },
        [cleared]: { mailboxIds: f.in("Junk"), keywords: { "$label:red": true } },
      },
    },
    f.ctx,
  );
  expect(res.notUpdated).toBeNull();
  expect(f.folders.Junk!.messages.map((m) => [...m.flags])).toEqual([["$junk"], []]);
});
