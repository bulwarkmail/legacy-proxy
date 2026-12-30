import { describe, expect, it } from "vitest";
import {
  changesOrCannotCalculate,
  queryChangesOrCannotCalculate,
  resolveQueryStart,
} from "../../src/jmap/methods/_shared.js";
import { JmapError } from "../../src/jmap/errors.js";
import { emailQueryChanges, emailSet } from "../../src/jmap/methods/email.js";
import { mailboxQueryChanges } from "../../src/jmap/methods/mailbox.js";
import { fakeFolders } from "./fake-folders.js";

describe("changesOrCannotCalculate", () => {
  it("returns an empty diff when state matches", () => {
    const r = changesOrCannotCalculate("1", "abc", "abc");
    expect(r.created).toEqual([]);
    expect(r.updated).toEqual([]);
    expect(r.destroyed).toEqual([]);
    expect(r.hasMoreChanges).toBe(false);
    expect(r.oldState).toBe("abc");
    expect(r.newState).toBe("abc");
  });
  it("throws cannotCalculateChanges when state has moved", () => {
    expect(() => changesOrCannotCalculate("1", "old", "new")).toThrow(JmapError);
    try {
      changesOrCannotCalculate("1", "old", "new");
    } catch (e) {
      expect((e as JmapError).type).toBe("cannotCalculateChanges");
    }
  });
});

describe("resolveQueryStart", () => {
  it("goes by the position when the anchor is null", () => {
    expect(resolveQueryStart(["a", "b", "c"], { anchor: null, position: 1 })).toBe(1);
    expect(resolveQueryStart(["a", "b", "c"], { anchor: "b", anchorOffset: 1 })).toBe(2);
  });
});

describe("queryChangesOrCannotCalculate", () => {
  it("returns empty added/removed when state matches", () => {
    const r = queryChangesOrCannotCalculate("1", "qs", "qs");
    expect(r.added).toEqual([]);
    expect(r.removed).toEqual([]);
  });
  it("throws cannotCalculateChanges when state has moved", () => {
    expect(() => queryChangesOrCannotCalculate("1", "old", "new")).toThrow(JmapError);
  });
});

describe("Email/queryChanges", () => {
  it("refuses a partial diff when an addition falls beyond the first page", async () => {
    const f = fakeFolders(["INBOX"]);
    const id = f.add("INBOX");
    const { newState } = await emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$seen": true } } }, f.ctx);
    for (let i = 0; i < 50; i++) f.add("INBOX");
    f.ctx.store.recordChanges(f.ctx.account.id, "email", { created: [f.add("INBOX", "<older@example.org>", new Date(0))] });
    const [inMailbox] = Object.keys(f.in("INBOX"));
    await expect(emailQueryChanges({ accountId: f.accountId, sinceQueryState: newState, filter: { inMailbox } }, f.ctx))
      .rejects.toMatchObject({ type: "cannotCalculateChanges" });
  });

  it("refuses queryChanges when collapseThreads is enabled and sorts added entries by index", async () => {
    const f = fakeFolders(["INBOX"]);
    const first = f.add("INBOX", "<1@example.org>", new Date("2026-12-01T10:00:00Z"));
    const { newState } = await emailSet({ accountId: f.accountId, update: { [first]: { "keywords/$seen": true } } }, f.ctx);
    const older = f.add("INBOX", "<2@example.org>", new Date("2026-12-01T09:00:00Z"));
    const newer = f.add("INBOX", "<3@example.org>", new Date("2026-12-01T11:00:00Z"));
    // Recorded older first, newer second — in descending receivedAt order, newer is index 0 and older is index 2.
    f.ctx.store.recordChanges(f.ctx.account.id, "email", { created: [older, newer] });
    const [inMailbox] = Object.keys(f.in("INBOX"));
    await expect(
      emailQueryChanges({ accountId: f.accountId, sinceQueryState: newState, filter: { inMailbox }, collapseThreads: true }, f.ctx),
    ).rejects.toMatchObject({ type: "cannotCalculateChanges" });
    const diff = await emailQueryChanges({ accountId: f.accountId, sinceQueryState: newState, filter: { inMailbox } }, f.ctx);
    expect(diff.added).toEqual([{ id: newer, index: 0 }, { id: older, index: 2 }]);
  });

  it("can't tell what an updated message did to the result", async () => {
    const f = fakeFolders(["INBOX"]);
    const id = f.add("INBOX");
    const flag = (value: boolean | null) =>
      emailSet({ accountId: f.accountId, update: { [id]: { "keywords/$seen": value } } }, f.ctx);
    const { newState } = await flag(null);
    await flag(true);
    const [inMailbox] = Object.keys(f.in("INBOX"));
    await expect(
      emailQueryChanges({ accountId: f.accountId, filter: { inMailbox, notKeyword: "$seen" }, sinceQueryState: newState }, f.ctx),
    ).rejects.toMatchObject({ type: "cannotCalculateChanges", message: "messages were updated since this state" });
  });
});

describe("Mailbox/queryChanges", () => {
  it("refuses updated mailboxes and partial slices", async () => {
    const f = fakeFolders(["INBOX", "Archive", "Trash"]);
    const sinceQueryState = (await mailboxQueryChanges({ accountId: f.accountId, sinceQueryState: "AA" }, f.ctx)).newQueryState;
    f.ctx.store.recordChanges(f.ctx.account.id, "mailbox", { updated: [Object.keys(f.in("Archive"))[0]!] });
    await expect(mailboxQueryChanges({ accountId: f.accountId, sinceQueryState }, f.ctx))
      .rejects.toMatchObject({ type: "cannotCalculateChanges" });

    const beforeCreate = (await mailboxQueryChanges({ accountId: f.accountId, sinceQueryState: "AQ" }, f.ctx)).newQueryState;
    f.ctx.store.recordChanges(f.ctx.account.id, "mailbox", { created: [Object.keys(f.in("Trash"))[0]!] });
    await expect(mailboxQueryChanges({ accountId: f.accountId, sinceQueryState: beforeCreate, limit: 1 }, f.ctx))
      .rejects.toMatchObject({ type: "cannotCalculateChanges" });
  });
});
