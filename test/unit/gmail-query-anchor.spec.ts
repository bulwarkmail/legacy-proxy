import { it, expect, vi } from "vitest";
import { email, fakeGmail } from "./gmail-fake.js";

const inbox = { filter: { inMailbox: "l_INBOX" }, sort: [{ property: "receivedAt", isAscending: false }] };
type Answer = { ids: string[]; position: number; queryState: string; total?: number };

it("lists the page after an anchor from the folder's newest pages, not the whole folder #85", async () => {
  const g = await fakeGmail({ older: 3000 });
  const query = async (args: Record<string, unknown>) =>
    (await g.methods["Email/query"]!({ accountId: g.mail.accountId, ...inbox, limit: 100, ...args })) as Answer;
  const first = await query({});
  const second = await query({ position: 100, calculateTotal: true });
  g.get.mockClear();
  const anchored = await query({ anchor: first.ids[99], anchorOffset: 1, calculateTotal: true });
  expect(anchored.ids).toEqual(second.ids);
  expect(anchored.position).toBe(100);
  expect(anchored.total).toBe(3004);
  // The same query as the page asked by position: the client keeps its list.
  expect(anchored.queryState).toBe(second.queryState);
  const listings = g.calls("messages").filter((c) => c[0] === "messages");
  expect(listings.every((c) => (c[2] as Record<string, unknown>).labelIds === "INBOX")).toBe(true);
  expect(listings.length).toBeLessThanOrEqual(1);
});

it("takes a null anchor and limit for the defaults", async () => {
  const g = await fakeGmail({ older: 50 });
  for (const filter of [inbox.filter, { text: "x" }]) {
    const query = async (args: Record<string, unknown>) =>
      (await g.methods["Email/query"]!({ accountId: g.mail.accountId, ...inbox, filter, ...args })) as Answer;
    expect(await query({ anchor: null, limit: null })).toEqual(await query({}));
  }
});

it("answers anchorNotFound for an anchor outside a small folder without searching #85", async () => {
  const g = await fakeGmail({ older: 50 });
  g.get.mockClear();
  await expect(
    g.methods["Email/query"]!({ accountId: g.mail.accountId, ...inbox, limit: 10, anchor: "m_m2" }),
  ).rejects.toMatchObject({ type: "anchorNotFound" });
  expect(g.calls("messages").filter((c) => (c[2] as Record<string, unknown>)?.q !== undefined)).toEqual([]);
});

it("finds an anchor further down than the walk by listing the whole folder #85", async () => {
  const g = await fakeGmail({ older: 5300 });
  const query = async (args: Record<string, unknown>) =>
    (await g.methods["Email/query"]!({ accountId: g.mail.accountId, ...inbox, limit: 100, ...args })) as Answer;
  const before = await query({ position: 5100 });
  const after = await query({ position: 5200 });
  const anchored = await query({ anchor: before.ids[99], anchorOffset: 1 });
  expect(anchored.ids).toEqual(after.ids);
});

it("finds a sent draft by its first id and reads the draft ids once per query #85", async () => {
  const g = await fakeGmail({ older: 200 });
  // m4 was sent from a draft whose JMAP id was m_first.
  g.store.rememberDraft(email, "first", "draft1", "m4");
  const lookups = vi.spyOn(g.store, "originalId");
  const query = async (args: Record<string, unknown>) =>
    (await g.methods["Email/query"]!({ accountId: g.mail.accountId, ...inbox, ...args })) as Answer;
  expect((await query({ limit: 3 })).ids).toEqual(["m_m5", "m_first", "m_m3"]);
  expect((await query({ limit: 2, anchor: "m_first", anchorOffset: 1 })).ids).toEqual(["m_m3", "m_m1"]);
  // The search path, with the same mapping.
  expect((await query({ filter: { text: "x" }, limit: 3 })).ids).toEqual(["m_m5", "m_first", "m_m3"]);
  expect(lookups).not.toHaveBeenCalled();
});
