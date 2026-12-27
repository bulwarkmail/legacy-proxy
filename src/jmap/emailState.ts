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
