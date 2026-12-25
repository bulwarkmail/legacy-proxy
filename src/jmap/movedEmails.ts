// An IMAP move gives the message a new UID in another folder, and with it a
// new email id. Clients keep using the id they know until they have read the
// changes (Undo right after a move does), so the ids of recent moves are kept
// here and followed to the message. In memory only: after a restart an old id
// is answered with notFound.

import type { Store } from "../state/store.js";

const MAX_PER_ACCOUNT = 10_000;
const movesByStore = new WeakMap<Store, Map<number, Map<string, string>>>();

export function rememberMove(store: Store, accountId: number, oldId: string, newId: string): void {
  if (oldId === newId) return;
  let accounts = movesByStore.get(store);
  if (!accounts) movesByStore.set(store, (accounts = new Map()));
  let moves = accounts.get(accountId);
  if (!moves) accounts.set(accountId, (moves = new Map()));
  moves.set(oldId, newId);
  // Maps preserve insertion order; drop the oldest.
  if (moves.size > MAX_PER_ACCOUNT) moves.delete(moves.keys().next().value!);
}

/** The id the message has now: `id` itself, or the one its moves led to. */
export function currentEmailId(store: Store, accountId: number, id: string): string {
  const moves = movesByStore.get(store)?.get(accountId);
  if (!moves) return id;
  const seen = new Set<string>();
  let current = id;
  for (let next = moves.get(current); next !== undefined && !seen.has(next); next = moves.get(current)) {
    seen.add(next);
    current = next;
  }
  return current;
}
