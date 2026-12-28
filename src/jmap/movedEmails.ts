// An IMAP move gives the message a new UID in another folder, and with it a
// new email id. Clients keep using the id they know until they have read the
// changes (Undo right after a move does), so the ids of recent moves are kept
// in the database for a while and followed to the message.

import type { ImapFlow } from "imapflow";
import { withMailbox } from "../imap/client.js";
import { fetchByUid } from "../imap/uids.js";
import type { Store } from "../state/store.js";

/**
 * Keeps what the messages' ids are after a move, by the id before it. Null
 * says the message was moved and its new id isn't known: the old one is
 * answered with notFound then.
 */
export function rememberMoves(store: Store, accountId: number, moves: Map<string, string | null>): void {
  store.putMovedEmails(accountId, [...moves].filter(([oldId, newId]) => oldId !== newId));
}

/**
 * The id the message has now: `id` itself, or the one its moves led to. Empty,
 * which is no email id, when nobody knows where the last move put it.
 */
export function currentEmailId(store: Store, accountId: number, id: string): string {
  const seen = new Set<string>([id]);
  let current = id;
  for (;;) {
    const next = store.movedEmail(accountId, current);
    if (next === undefined || seen.has(next ?? "")) return current;
    if (next === null) return "";
    seen.add(next);
    current = next;
  }
}

/** What finds moved messages again in the target folder on a server that doesn't tell their new UIDs. */
export interface MoveTrace {
  uidNext: number;
  uidValidity: number;
  /** The key of each message (see keyOf) by its UID in the source folder. */
  keys: Map<number, string>;
}

const IDENTITY = { uid: true, envelope: true, size: true, internalDate: true } as const;

function keyOf(m: { envelope?: { messageId?: string }; size?: number; internalDate?: Date | string }): string | null {
  if (!m.envelope?.messageId || !m.size || !m.internalDate) return null;
  return JSON.stringify([m.envelope.messageId, m.size, new Date(m.internalDate).getTime()]);
}

/** Before a move, with the source folder open. */
export async function traceBeforeMove(client: ImapFlow, uids: number[], target: string): Promise<MoveTrace | null> {
  const status = await client.status(target, { uidNext: true, uidValidity: true });
  if (!status || !status.uidNext || !status.uidValidity) return null;
  const keys = new Map<number, string>();
  for await (const m of fetchByUid(client, uids, IDENTITY)) {
    const key = keyOf(m);
    if (key) keys.set(m.uid, key);
  }
  return { uidNext: status.uidNext, uidValidity: Number(status.uidValidity), keys };
}

/**
 * After the move: the new UIDs by the old ones. Only messages that came into
 * the target folder since the trace count, and only where one of them and one
 * of the moved messages have the same Message-ID, size and date.
 */
export async function findMoved(client: ImapFlow, target: string, trace: MoveTrace): Promise<Map<number, number>> {
  const only = (entries: Iterable<[number, string]>): Map<string, number | null> => {
    const byKey = new Map<string, number | null>();
    for (const [uid, key] of entries) byKey.set(key, byKey.has(key) ? null : uid);
    return byKey;
  };
  const arrived = await withMailbox(client, target, async () => {
    const open = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
    const found: [number, string][] = [];
    if (Number(open?.uidValidity ?? 0) !== trace.uidValidity) return found;
    // "*" is the newest message, also when its UID is lower than the start.
    for await (const m of client.fetch(`${trace.uidNext}:*`, IDENTITY, { uid: true })) {
      const key = m.uid >= trace.uidNext ? keyOf(m) : null;
      if (key) found.push([m.uid, key]);
    }
    return found;
  });
  const now = only(arrived);
  const out = new Map<number, number>();
  for (const [key, uid] of only(trace.keys)) {
    const newUid = now.get(key);
    if (uid !== null && newUid != null) out.set(uid, newUid);
  }
  return out;
}
