import { beforeEach, expect, it } from "vitest";
import { emailSet } from "../../src/jmap/methods/email.js";
import { mailboxChanges, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { encodeCounterState } from "../../src/state/states.js";
import { fakeFolders } from "./fake-folders.js";

beforeEach(() => resetMailboxListCache());

function setup() {
  const f = fakeFolders(["Drafts", "Sent", "Archive"]);
  const { ctx, accountId } = f;
  const id = f.add("Drafts");
  const sinceState = encodeCounterState(ctx.store.getState(ctx.account.id, "mailbox"));
  return {
    ...f, id,
    delta: () => mailboxChanges({ accountId, sinceState }, ctx),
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
