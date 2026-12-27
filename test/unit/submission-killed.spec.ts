// A proxy that is killed while it sends a mail: one the server had taken is
// filed at the next start, as the webmail tells people to look in Sent before
// they send it again. One the server hadn't confirmed stays a draft.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/smtp/submit.js", async (importOriginal) => ({ ...(await importOriginal<object>()), submit: vi.fn() }));
vi.mock("../../src/auth/storedLogin.js", async (importOriginal) => ({ ...(await importOriginal<object>()), storedLogin: () => ({ provider: { smtp: {} }, creds: {} }) }));

import type { ImapPool } from "../../src/imap/pool.js";
import { emailSubmissionSet, finishSending } from "../../src/jmap/methods/submission.js";
import { resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { submit } from "../../src/smtp/submit.js";
import { fakeFolders } from "./fake-folders.js";

beforeEach(() => resetMailboxListCache());

function setup() {
  const f = fakeFolders(["Drafts", "Sent"]);
  const account = { ...f.ctx.account, username: "u@x.test" };
  const ctx = { ...f.ctx, account };
  const draft = f.add("Drafts");
  const source = Buffer.from("From: u@x.test\r\nTo: b@x.test\r\nMessage-ID: <1@x.test>\r\nSubject: x\r\n\r\nx\r\n");
  Object.assign(ctx.client, { fetchOne: async () => ({ uid: 1, source }) });
  let isDown = false;
  const pool = { withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => {
    if (isDown) throw new Error("connect ECONNREFUSED");
    return fn(ctx.client);
  } } as unknown as ImapPool;
  const sending = () => ctx.store.listSending().map((s) => [s.isTaken, s.after]);
  const where = () => ["Drafts", "Sent"].filter((name) => f.folders[name]!.messages.length > 0);
  return { ...f, ctx, account, draft, pool, sending, where, setDown: (down: boolean) => (isDown = down) };
}
const accepted = { accepted: ["b@x.test"], rejected: [], rejectedReplies: [], response: "250 ok" };

describe("a proxy that ends while it sends", () => {
  it("has written down what is left to do at each moment, and nothing afterwards", async () => {
    const f = setup();
    const id = f.draft;
    const patch = { mailboxIds: f.in("Sent"), "keywords/$draft": null };
    const seen: unknown[] = [];
    vi.mocked(submit).mockImplementation(async () => (seen.push(f.sending()), accepted as never));
    const { messageMove } = f.ctx.client;
    f.ctx.client.messageMove = (async (...a: Parameters<typeof messageMove>) => (seen.push(f.sending()), messageMove(...a))) as typeof messageMove;
    const res = await emailSubmissionSet({ accountId: String(f.account.id), create: { s: { emailId: id } }, onSuccessUpdateEmail: { "#s": patch } } as never, { ...f.ctx, cfg: {} } as never);
    expect(res.notCreated).toBeNull();
    expect(seen).toEqual([[[false, patch]], [[true, patch]]]);
    expect(f.sending()).toEqual([]);
    expect(f.where()).toEqual(["Sent"]);
    vi.mocked(submit).mockRejectedValue(new Error("550 no"));
    await emailSubmissionSet({ accountId: String(f.account.id), create: { s: { emailId: id } }, onSuccessDestroyEmail: ["#s"] } as never, { ...f.ctx, cfg: {} } as never);
    expect(f.sending()).toEqual([]);
  });

  it("files a mail the server had taken at the next start, also when the mail server isn't up yet", async () => {
    const f = setup();
    const { store } = f.ctx;
    store.putSending(f.account.id, f.draft, true, { mailboxIds: f.in("Sent") });
    f.setDown(true);
    await finishSending({ store, pool: f.pool });
    expect([f.where(), f.sending().length]).toEqual([["Drafts"], 1]);
    f.setDown(false);
    const state = store.getState(f.account.id, "email");
    await finishSending({ store, pool: f.pool });
    expect([f.where(), f.sending().length]).toEqual([["Sent"], 0]);
    expect(store.getState(f.account.id, "email")).toBeGreaterThan(state);
    // Filed before the proxy ended: nothing is left to do.
    store.putSending(f.account.id, f.emailId("Drafts", 99), true, { mailboxIds: f.in("Sent") });
    await finishSending({ store, pool: f.pool });
    expect([f.where(), f.sending().length]).toEqual([["Sent"], 0]);
  });

  it("leaves one the server hadn't confirmed, and an old one, in the drafts", async () => {
    const f = setup();
    const { store } = f.ctx;
    store.putSending(f.account.id, f.draft, false, { mailboxIds: f.in("Sent") });
    await finishSending({ store, pool: f.pool });
    store.putSending(f.account.id, f.draft, true, { mailboxIds: f.in("Sent") }, Date.now() - 8 * 24 * 3_600_000);
    await finishSending({ store, pool: f.pool });
    expect([f.where(), f.sending().length]).toEqual([["Drafts"], 0]);
  });
});
