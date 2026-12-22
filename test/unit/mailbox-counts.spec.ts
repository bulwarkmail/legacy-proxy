import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import { listMailboxes, refreshMailboxCounts, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";

it("keeps stored counts and forces a fresh LIST when STATUS returns false", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mbox-counts-"));
  const store = new Store(dir);
  resetMailboxListCache();
  try {
    const account = store.upsertAccount({ slug: "g", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
    const list = vi.fn(async () => [{
      path: "INBOX", name: "INBOX", flags: new Set(), delimiter: "/",
      status: { messages: 5, unseen: 2, uidNext: 6, uidValidity: 1n },
    }]);
    const client = { list, status: async () => false } as unknown as ImapFlow;
    await listMailboxes(client, account, store);
    const row = store.prep("SELECT id FROM mailbox WHERE name = 'INBOX'").get() as { id: number };

    await refreshMailboxCounts(client, account, store, [row.id]);

    expect(store.prep("SELECT total, unread FROM mailbox WHERE id = ?").get(row.id)).toEqual({ total: 5, unread: 2 });
    await listMailboxes(client, account, store);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    resetMailboxListCache();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
