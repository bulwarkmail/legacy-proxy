// An IMAP move gives the message a new UID in another folder, and with it a
// new email id. Clients keep using the id they know until they have read the
// changes (Undo right after a move does), so the ids of recent moves are kept
// in the database for a while and followed to the message.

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
