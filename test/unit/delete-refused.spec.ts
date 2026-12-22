// A delete the mail server refuses must not be reported as done: the webmail
// would drop the message from the list, and it would be back after a reload.

import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { emailSet } from "../../src/jmap/methods/email.js";
import { encodeEmailId } from "../../src/mapping/ids.js";
import { Store } from "../../src/state/store.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "delete-refused-"));
  store = new Store(dir);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function destroy(exists: number) {
  const account = store.upsertAccount({ slug: "g", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
  store.prep("INSERT INTO mailbox(account_id, name, uidvalidity) VALUES(?, 'INBOX', 1)").run(account.id);
  const { id: mailboxIdx } = store.prep("SELECT id FROM mailbox").get() as { id: number };
  const id = encodeEmailId({ accountIdx: account.id, mailboxIdx, uidvalidity: 1, uid: 7 });
  const client = {
    mailbox: { path: "INBOX", exists },
    getMailboxLock: async () => ({ release: () => {} }),
    messageDelete: async () => false,
    status: async () => ({ messages: exists, unseen: 0 }),
  } as unknown as ImapFlow;
  const res = await emailSet({ accountId: String(account.id), destroy: [id] } as never, { account, client, store } as never);
  return { id, res: res as { destroyed?: string[] | null; notDestroyed?: Record<string, { type: string }> | null } };
}

it("reports a refused delete as notDestroyed", async () => {
  const { id, res } = await destroy(3);
  expect(res.destroyed ?? []).toEqual([]);
  expect(res.notDestroyed?.[id]).toMatchObject({ type: "serverFail" });
});

it("counts a message as destroyed when its folder is empty by now", async () => {
  const { id, res } = await destroy(0);
  expect(res.destroyed).toEqual([id]);
});
