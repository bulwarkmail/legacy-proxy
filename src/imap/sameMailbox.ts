// After a mail server's settings changed: is this still the mailbox the
// account's cache and the ids of its mails are from? A new port or name often
// leads to the same server, or to a copy that kept its UIDs. Then everything
// stays. On another server the same UIDVALIDITY and UID can name another mail
// (some servers start at 1), so what was handed out before must not be used.

import type { ImapFlow } from "imapflow";
import type { Store } from "../state/store.js";
import { log } from "../util/log.js";

const FOLDERS = 5;
const MAILS = 20;
const TIMEOUT_MS = 10_000;

/**
 * Compares a few known mails of the largest folders with the server's. Without
 * a match it says no. With no mail known at all, no id of one was handed out
 * either, and whatever the mailbox is, nothing about it is wrong.
 */
export async function isSameMailbox(client: ImapFlow, store: Store, accountId: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS);
  });
  try {
    return await Promise.race([compare(client, store, accountId), late]);
  } catch (e) {
    // The connection is in the middle of a command nobody waits for.
    log.warn({ accountId, err: (e as Error).message }, "could not compare the mailbox with the one from before; starting its cache over");
    client.close();
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function compare(client: ImapFlow, store: Store, accountId: number): Promise<boolean> {
  const folders = store.largestCachedFolders(accountId, FOLDERS);
  if (!folders.length) return true;
  let found = 0;
  for (const folder of folders) {
    const known = new Map(store.latestCachedMails(accountId, folder.id, folder.uidvalidity, MAILS).map((m) => [m.uid, m]));
    if (!known.size) continue;
    let lock;
    try {
      lock = await client.getMailboxLock(folder.name, { readOnly: true });
    } catch (e) {
      if (!client.usable) throw e;
      continue; // a folder that is gone says nothing
    }
    try {
      const open = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
      if (Number(open?.uidValidity ?? 0) !== folder.uidvalidity) return false;
      for await (const mail of client.fetch([...known.keys()].join(","), { uid: true, internalDate: true, size: true }, { uid: true })) {
        const before = known.get(mail.uid);
        if (!before) continue;
        const date = mail.internalDate ? new Date(mail.internalDate).getTime() : 0;
        if (date !== before.internaldate || (before.size !== null && mail.size !== undefined && mail.size !== before.size)) return false;
        found++;
      }
    } finally {
      lock.release();
    }
  }
  return found > 0;
}
