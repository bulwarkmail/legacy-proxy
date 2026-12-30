// A client keeps the state Email/get reports for the list Email/query gave it
// in the same request. A change between the two that the list doesn't have
// must leave it with an older state, or it never asks for the change.

import { describe, expect, it } from "vitest";
import { makeLegacyMethods, type LegacyContext } from "../../src/backends/legacy.js";
import { EmailStateView } from "../../src/jmap/emailState.js";
import { fakeFolders } from "./fake-folders.js";

function setup() {
  const f = fakeFolders(["INBOX", "Trash"]);
  const id = f.add("INBOX");
  const pool = {
    acquire: async () => ({ client: f.ctx.client, release: () => {} }),
    withConnection: async (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => fn(f.ctx.client),
  };
  const { account, store } = f.ctx;
  /** The calls of one request, one after the other. */
  const request = () => {
    const methods = makeLegacyMethods({ account, store, pool } as unknown as LegacyContext);
    return async (name: string, args: object) => (await methods[name]!({ accountId: f.accountId, ...args })) as Record<string, any>;
  };
  const query = { filter: { inMailbox: Object.keys(f.in("INBOX"))[0] } };
  const elsewhere = () => store.bumpState(account.id, "email");
  return { ...f, id, request, query, elsewhere };
}
const none = { ids: [], properties: ["id"] };

describe("the Email state in one request", () => {
  it("returns the default fields when Email/get properties is null", async () => {
    const { request, id, ctx } = setup();
    const fetch = ctx.client.fetch.bind(ctx.client);
    ctx.client.fetch = async function* (...args) {
      for await (const msg of fetch(...args)) yield { ...msg, bodyStructure: { type: "text/plain", size: 0 } };
    };
    const call = request();
    const result = await call("Email/get", { ids: [id], properties: null });
    expect(result.list).toMatchObject([{ id, preview: "" }]);
    expect(result).toEqual(await call("Email/get", { ids: [id] }));
  });

  it("is the one from its beginning when something else moves it meanwhile", async () => {
    const { request, query, elsewhere } = setup();
    const call = request();
    const { queryState } = await call("Email/query", query);
    elsewhere();
    expect((await call("Email/get", none)).state).toBe(queryState);
    expect((await call("Thread/get", { ids: ["T"] })).state).toBe(queryState);
    // The change is newer, so the client asks again and gets its state.
    const later = (await request()("Email/get", none)).state;
    expect(later).not.toBe(queryState);
    expect((await request()("Email/query", query)).queryState).toBe(later);
  });

  it("moves on with the request's own changes", async () => {
    const { request, id } = setup();
    const call = request();
    const before = (await call("Email/get", none)).state;
    const set = await call("Email/set", { update: { [id]: { "keywords/$seen": true } } });
    expect(set).toMatchObject({ oldState: before, updated: { [id]: null } });
    expect(set.newState).not.toBe(before);
    expect((await call("Email/get", none)).state).toBe(set.newState);
    expect((await request()("Email/get", none)).state).toBe(set.newState);
  });

  it("doesn't pass over a change that came before its own", async () => {
    const { request, id, elsewhere } = setup();
    const call = request();
    const before = (await call("Email/get", none)).state;
    elsewhere();
    const set = await call("Email/set", { update: { [id]: { "keywords/$seen": true } } });
    expect(set).toMatchObject({ oldState: before, newState: before, updated: { [id]: null } });
    expect((await call("Email/get", none)).state).toBe(before);
  });

  it("isn't what ifInState is compared with", async () => {
    const { request, id, elsewhere } = setup();
    const call = request();
    const ifInState = (await call("Email/get", none)).state;
    elsewhere();
    await expect(call("Email/set", { ifInState, update: { [id]: { "keywords/$seen": true } } })).rejects.toMatchObject({ type: "stateMismatch" });
  });

  it("moves on with an import and a copy", async () => {
    const f = setup();
    f.ctx.store.putUpload({ id: "U1", accountId: f.ctx.account.id, ctype: "message/rfc822", body: Buffer.from("Subject: x\r\n\r\nx\r\n") });
    const mailboxIds = f.in("Trash");
    for (const [name, args] of [
      ["Email/import", { emails: { a: { blobId: "U1", mailboxIds } } }],
      ["Email/copy", { fromAccountId: f.accountId, create: { a: { id: f.id, mailboxIds } } }],
    ] as const) {
      const { oldState, newState, created } = await f.request()(name, args);
      expect(created).not.toBeNull();
      expect(newState).not.toBe(oldState);
      expect((await f.request()("Email/get", none)).state).toBe(newState);
    }
  });

  it("counts a change made of two steps as one", () => {
    const { ctx } = setup();
    const view = new EmailStateView(ctx.store, ctx.account.id);
    view.change(() => {
      ctx.store.bumpState(ctx.account.id, "email");
      ctx.store.bumpState(ctx.account.id, "email");
    });
    expect(view.state).toBe(ctx.store.getState(ctx.account.id, "email"));
  });
});

it("a database from before the order by date has its state moved, once", () => {
  const f = fakeFolders(["INBOX"]);
  const { store, account } = f.ctx;
  store.bumpState(account.id, "email");
  store.bumpState(account.id, "mailbox");
  const states = (s = store) => [s.getState(account.id, "email"), s.getState(account.id, "mailbox")];
  const [email, mailbox] = states();
  store.prep("DELETE FROM meta WHERE key = 'list_order'").run();
  expect(states(f.restarted().store)).toEqual([email! + 1, mailbox]);
  expect(states(f.restarted().store)).toEqual([email! + 1, mailbox]);
});
