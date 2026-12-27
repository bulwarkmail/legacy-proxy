// The Email state that the calls of one JMAP request report.
//
// A client asks for a list with Email/query and Email/get in one request and
// keeps the state of the second for both. When something else moves the state
// between the two (mail arrives, a folder's order turns out to be another
// one), the list from before would pass for the one after it, and the push
// for the change would name a state the client already has.
//
// So a request reports the state as it was when it began, moved on only by
// its own changes. An older state than the data makes a client ask once more
// (RFC 8620 §5.1), a newer one makes it miss a change.

import type { Store } from "../state/store.js";
import { encodeEmailState } from "../state/states.js";

export class EmailStateView {
  private seen: number;

  constructor(
    private readonly store: Store,
    private readonly accountId: number,
  ) {
    this.seen = this.current();
  }

  private current(): number {
    return this.store.getState(this.accountId, "email");
  }

  get state(): number {
    return this.seen;
  }

  /**
   * Notes a change this request makes. The state moves along, unless another
   * change came before it: it would hide that one, so the client asks again.
   */
  change(write: () => void): void {
    const known = this.seen === this.current();
    write();
    if (known) this.seen = this.current();
  }
}

/** JMAP requests whose answer hasn't left yet, by account. */
const underWay = new Map<number, Set<Promise<void>>>();

/** Notes a request that is being answered. Call what it returns once the answer has left. */
export function requestBegins(accountId: number): () => void {
  const requests = underWay.get(accountId) ?? new Set();
  underWay.set(accountId, requests);
  let ends!: () => void;
  const answer = new Promise<void>((resolve) => (ends = resolve));
  requests.add(answer);
  return () => {
    ends();
    requests.delete(answer);
    if (requests.size === 0 && underWay.get(accountId) === requests) underWay.delete(accountId);
  };
}

export const requestsUnderWay = (accountId: number): number => underWay.get(accountId)?.size ?? 0;

/** How long a change waits for the requests before it. One that takes longer isn't a list anybody waits for. */
const LONGEST_MS = 30_000;
/** For the way of the answer to the client: the push takes another connection. */
const ARRIVES_MS = 200;

/**
 * Resolves when the requests under way now are answered. What was given out in
 * order of UID has to be there before the push that it isn't the order: the
 * client's reload would otherwise be overtaken by the list it replaces.
 */
export async function requestsAnswered(accountId: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(underWay.get(accountId) ?? []), new Promise((resolve) => (timer = setTimeout(resolve, LONGEST_MS).unref()))]);
  clearTimeout(timer);
  await new Promise((resolve) => setTimeout(resolve, ARRIVES_MS).unref());
}

interface StateCtx {
  account: { id: number };
  store: Store;
  /** Left out where no request is answered: then it is the state of the moment. */
  emailState?: EmailStateView;
}

export function reportedEmailState(ctx: StateCtx): number {
  return ctx.emailState?.state ?? ctx.store.getState(ctx.account.id, "email");
}

export function reportedEmailStateString(ctx: StateCtx): string {
  return encodeEmailState({ uidvalidity: 0, modseq: reportedEmailState(ctx) });
}

export function changeEmailState(ctx: StateCtx, write: () => void): void {
  if (ctx.emailState) ctx.emailState.change(write);
  else write();
}
