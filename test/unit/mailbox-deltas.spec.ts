import { beforeEach, expect, it } from "vitest";
import { emailChanges, emailSet } from "../../src/jmap/methods/email.js";
import { mailboxChanges, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { finishSendingInTime } from "../../src/jmap/methods/submission.js";
import { encodeCounterState, encodeEmailState } from "../../src/state/states.js";
import type { ImapPool } from "../../src/imap/pool.js";
import { fakeFolders } from "./fake-folders.js";

beforeEach(() => resetMailboxListCache());

function setup() {
  const f = fakeFolders(["Drafts", "Sent", "Archive"]);
  const { ctx, accountId } = f;
  const id = f.add("Drafts");
  const sinceState = encodeCounterState(ctx.store.getState(ctx.account.id, "mailbox"));
  const emailBefore = encodeEmailState({ uidvalidity: 0, modseq: ctx.store.getState(ctx.account.id, "email") });
  return {
    ...f, id,
    delta: () => mailboxChanges({ accountId, sinceState }, ctx),
    mail: () => emailChanges({ accountId, sinceState: emailBefore }, ctx),
    move: () => emailSet({ accountId, update: { [id]: { mailboxIds: f.in("Sent") } } }, ctx),
  };
}

it("returns both affected folders after a move, excluding unrelated folders", async () => {
  const f = setup();
  expect((await f.move()).notUpdated).toBeNull();
  expect((await f.delta()).updated.sort()).toEqual(Object.keys({ ...f.in("Drafts"), ...f.in("Sent") }).sort());
});

it("reports the folder when deleting a draft", async () => {
  const f = setup();
  await emailSet({ accountId: f.accountId, destroy: [f.id] }, f.ctx);
  expect((await f.delta()).updated).toEqual(Object.keys(f.in("Drafts")));
});

it("falls back when an external change preceded a known move", async () => {
  const f = setup();
  f.ctx.store.bumpState(f.ctx.account.id, "mailbox");
  await f.move();
  await expect(f.delta()).rejects.toMatchObject({ type: "cannotCalculateChanges" });
});

it("replays a completed SMTP filing with both the old and new IMAP ids", async () => {
  const f = setup();
  const { account, store, client } = f.ctx;
  store.putSending(account.id, f.id, true, { mailboxIds: f.in("Sent"), "keywords/$draft": null });
  const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => fn(client) } as unknown as ImapPool;
  const stop = finishSendingInTime({ pool, store }, store.listSending());
  try {
    for (let n = 0; n < 30 && store.listSending().length; n++) await new Promise(r => setImmediate(r));
    expect(store.listSending()).toEqual([]);
    expect((await f.delta()).updated.sort()).toEqual(Object.keys({ ...f.in("Drafts"), ...f.in("Sent") }).sort());
    expect(await f.mail()).toMatchObject({ created: [f.emailId("Sent", 1)], destroyed: [f.id] });
  } finally { stop(); }
});
