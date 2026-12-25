import { describe, expect, it } from "vitest";
import {
  changesOrCannotCalculate,
  queryChangesOrCannotCalculate,
  resolveQueryStart,
} from "../../src/jmap/methods/_shared.js";
import { JmapError } from "../../src/jmap/errors.js";
import { emailQueryChanges, emailSet } from "../../src/jmap/methods/email.js";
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
