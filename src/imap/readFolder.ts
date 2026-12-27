// Reading one folder of several: for a search over all of them, or the thread
// index. What such a read must not do is leave a folder out and answer as if
// it had read them all, unless that folder can't be read at all.

import type { ImapFlow } from "imapflow";
import { JmapError } from "../jmap/errors.js";
import type { AccountRow } from "../state/store.js";
import { log } from "../util/log.js";
import { imapErrorDetails, withMailbox } from "./client.js";
import type { ImapPool, Lease } from "./pool.js";

export function folderUnavailable(name: string, e: unknown): JmapError {
  log.warn({ mailbox: name, ...imapErrorDetails(e) }, "a folder couldn't be read");
  return new JmapError("serverUnavailable", `the mail server gave no answer for the folder "${name}"; try again later`);
}

/** Whether another try can't help: the request itself was wrong. */
const isFinal = (e: unknown) => e instanceof JmapError && e.type !== "serverUnavailable";

const answerOf = (e: unknown) => (e as { responseStatus?: string } | null)?.responseStatus;

// Response codes (RFC 5530) with which a server refuses to open a folder for now.
const NOT_NOW = new Set(["UNAVAILABLE", "INUSE", "LIMIT"]);
// Those of one that fails to: for now, or each time, as Dovecot does with a
// folder whose files it can't read or whose index is broken.
const FAILED = new Set(["SERVERBUG", "CONTACTADMIN"]);

/** Whether the server refused to open a folder for good. `times` is how often in a row it didn't open it. */
function wontOpen(e: unknown, times: number): boolean {
  const code = String((e as { serverResponseCode?: unknown }).serverResponseCode ?? "").toUpperCase();
  if (answerOf(e) === "NO" && !NOT_NOW.has(code) && !FAILED.has(code)) return times > 0;
  return !NOT_NOW.has(code) && times > 1;
}

/**
 * Reads folders one after the other, on `own` first when it is given, else on
 * one of the pool's connections for long reads. Call `release` at the end.
 */
export class FolderReader {
  private lease: Lease | null = null;

  constructor(
    private readonly ctx: { account: AccountRow; pool?: ImapPool },
    private own: ImapFlow | null = null,
  ) {}

  async client(): Promise<ImapFlow> {
    if (this.own) return this.own;
    this.lease ??= await this.ctx.pool!.acquire(this.ctx.account, "bulk");
    return this.lease.client;
  }

  release(): void {
    this.lease?.release();
    this.lease = null;
  }

  /** Lets go of the connection, so that the next read takes another. False when there is no other. */
  private leave(): boolean {
    if (!this.ctx.pool) return false;
    // Not lent again, also when it isn't seen yet that it ended.
    this.lease?.client.close();
    this.release();
    this.own = null;
    return true;
  }

  /**
   * Opens the folder and reads it, and once more when that fails: on the same
   * connection after a NO, else on a new one, as a server can end a session on
   * its own (Dovecot when another one changed the folder: "IMAP session state
   * is inconsistent, please relogin").
   *
   * Null when the server is there but won't open the folder: deleted
   * meanwhile, not for this user, or broken. It can't be opened on its own
   * either, so it is left out. Throws serverUnavailable when the session
   * ended, the server asks to try again later, or what it was asked in the
   * open folder failed. `wasOpen` tells whether the folder was open before.
   */
  async read<T>(name: string, read: (client: ImapFlow, wasOpen: boolean) => Promise<T>): Promise<T | null> {
    let notOpened = 0;
    let failure: unknown;
    for (let tries = 0; tries < 2; tries++) {
      let client: ImapFlow | undefined;
      let opened = false;
      try {
        const current = (client = await this.client());
        const wasOpen = typeof current.mailbox === "object" && current.mailbox !== null && current.mailbox.path === name;
        return await withMailbox(current, name, () => {
          opened = true;
          return read(current, wasOpen);
        });
      } catch (e) {
        if (isFinal(e)) throw e;
        failure = e;
        const answer = answerOf(e);
        notOpened = client && !opened && (answer === "NO" || answer === "BAD") ? notOpened + 1 : 0;
        if (answer === "NO" && client?.usable !== false) continue;
        if (!this.leave()) break;
      }
    }
    if (!wontOpen(failure, notOpened)) throw folderUnavailable(name, failure);
    log.warn({ mailbox: name, ...imapErrorDetails(failure) }, "the mail server won't open this folder; left out");
    return null;
  }
}

/** Reads a single folder, see FolderReader.read. */
export async function readFolder<T>(
  ctx: { account: AccountRow; pool?: ImapPool },
  name: string,
  read: (client: ImapFlow, wasOpen: boolean) => Promise<T>,
  first: ImapFlow | null = null,
): Promise<T | null> {
  const reader = new FolderReader(ctx, first);
  try {
    return await reader.read(name, read);
  } finally {
    reader.release();
  }
}
