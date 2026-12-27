// SieveScript/* and VacationResponse/set take turns per account. Both read the
// master, change it and write it back whole, so one that starts from what the
// other is about to replace would undo it. And a listing taken between another
// call's RENAMESCRIPT and the id following the script to its new name would
// give that name a second id, and the id of a SieveScript never changes
// (RFC 9661 §2.1).

export const inTurn = accountTurns();

/** A queue per account (or another key): runs `run` once every earlier call for the account has ended. Not to be nested. */
export function accountTurns<K = number>(): <T>(accountId: K, run: () => Promise<T>) => Promise<T> {
  const turns = new Map<K, Promise<void>>();
  return (accountId, run) => {
    const result = (turns.get(accountId) ?? Promise.resolve()).then(run);
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    turns.set(accountId, done);
    void done.then(() => {
      if (turns.get(accountId) === done) turns.delete(accountId);
    });
    return result;
  };
}
