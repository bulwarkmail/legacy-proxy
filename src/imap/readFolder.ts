// Reading one folder of several: for a search over all of them, or the thread
// index. What such a read must not do is leave a folder out and answer as if
// it had read them all.

import type { ImapFlow } from "imapflow";
import { JmapError } from "../jmap/errors.js";
import type { AccountRow } from "../state/store.js";
import { log } from "../util/log.js";
import { imapErrorDetails, isTemporaryRefusal, withMailbox } from "./client.js";
import type { ImapPool } from "./pool.js";

/**
 * Opens the folder and reads it. Null when the server is there but won't open
 * it: a folder deleted meanwhile, or not for this user. It can't be opened on
 * its own either, so it is left out. Anything else throws: the session ended,
 * the server asks to try again later, or what it was asked in the folder
 * failed.
 */
export async function readFolder<T>(client: ImapFlow, name: string, read: () => Promise<T>): Promise<T | null> {
  let opened = false;
  try {
    return await withMailbox(client, name, () => {
      opened = true;
      return read();
    });
  } catch (e) {
    const { responseStatus } = e as { responseStatus?: string };
    if (opened || responseStatus !== "NO" || isTemporaryRefusal(e)) throw e;
    log.warn({ mailbox: name, ...imapErrorDetails(e) }, "the mail server won't open this folder; left out");
    return null;
  }
}

export function folderUnavailable(name: string, e: unknown): JmapError {
  log.warn({ mailbox: name, ...imapErrorDetails(e) }, "a folder couldn't be read");
  return new JmapError("serverUnavailable", `the mail server gave no answer for the folder "${name}"; try again later`);
}

/** Whether another try can't help: the request itself was wrong. */
const isFinal = (e: unknown) => e instanceof JmapError && e.type !== "serverUnavailable";

/**
 * Runs `attempt`, which reads the folder `name`, and once more on a new
 * connection when it fails: a server can end a session on its own, as Dovecot
 * does when another one changed the folder ("IMAP session state is
 * inconsistent, please relogin"). When that fails too it throws
 * serverUnavailable. `first` is a connection to begin with, else both tries
 * take one of the pool's for long reads.
 */
export async function withSecondTry<T>(
  ctx: { account: AccountRow; pool?: ImapPool },
  name: string,
  attempt: (client: ImapFlow) => Promise<T>,
  first?: ImapFlow,
): Promise<T> {
  const tries: (() => Promise<T>)[] = first ? [() => attempt(first)] : [];
  const { pool } = ctx;
  while (pool && tries.length < 2) {
    tries.push(() =>
      pool.withConnection(ctx.account, "bulk", async (client) => {
        try {
          return await attempt(client);
        } catch (e) {
          // Not lent again, also when it isn't seen yet that it ended.
          if (!isFinal(e)) client.close();
          throw e;
        }
      }),
    );
  }
  let failure: unknown;
  for (const run of tries) {
    try {
      return await run();
    } catch (e) {
      if (isFinal(e)) throw e;
      failure = e;
    }
  }
  throw folderUnavailable(name, failure);
}
