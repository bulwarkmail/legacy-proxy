// The arithmetic behind the order by date of a folder: checked against a
// plain sort, with random messages.

import { describe, expect, it } from "vitest";
import { areDifferent } from "../../src/imap/arrivalSort.js";
import { FolderOrders, isAscending, merge, sortByDate, split } from "../../src/jmap/folderOrders.js";

let seed = 7;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const plain = (uids: number[], dates: Map<number, number>) =>
  [...uids].sort((a, b) => Math.floor(dates.get(a)! / 1000) - Math.floor(dates.get(b)! / 1000) || a - b);

describe.each([
  ["close UIDs", 3, 1_700_000_000_000],
  ["UIDs far apart", 9_000_000, 1_700_000_000_000],
  ["dates over thousands of years", 3, 8_000_000_000_000_000],
])("%s", (_what, step, latest) => {
  const uids: number[] = [];
  for (let uid = 1 + random(step); uids.length < 400; uid += 1 + random(step)) uids.push(uid);
  // Few different dates, so that many are the same.
  const dates = new Map(uids.map((uid) => [uid, 1 + random(50) * Math.floor(latest / 50) + random(900)]));
  const datesOf = (some: number[]) => Float64Array.from(some, (uid) => dates.get(uid)!);

  it("are sorted by date and then by UID", () => {
    const { uids: sorted, dates: at } = sortByDate(uids, datesOf(uids));
    expect(Array.from(sorted)).toEqual(plain(uids, dates));
    expect(Array.from(at!)).toEqual(Array.from(sorted, (uid) => dates.get(uid)));
  });

  it("keep their order when some go and others come", () => {
    const old = uids.filter((_, i) => i % 5 !== 0);
    const now = uids.filter((_, i) => i % 7 !== 0);
    const { known, unknown } = split(sortByDate(old, datesOf(old)), now);
    expect(unknown).toEqual(now.filter((uid) => !old.includes(uid)));
    const merged = merge(known, sortByDate(unknown, datesOf(unknown)));
    expect(Array.from(merged.uids)).toEqual(plain(now, dates));
    expect(Array.from(merged.dates!)).toEqual(Array.from(merged.uids, (uid) => dates.get(uid)));
  });

  it("are told apart", () => {
    expect(areDifferent(plain(uids, dates))).toBe(true);
    expect(areDifferent([...uids, uids[13]!])).toBe(false);
  });
});

it("tells whether UIDs are in order", () => {
  expect([[], [4], [1, 5, 9]].every(isAscending)).toBe(true);
  expect(isAscending([1, 9, 5])).toBe(false);
});

it("keeps the orders used last, up to a number of messages, and none of a folder made anew", () => {
  const orders = new FolderOrders(10);
  const order = (n: number) => ({ uids: new Uint32Array(n), dates: null });
  const folder = (id: number, uidvalidity = 1) => ({ id, uidvalidity });
  orders.set(folder(1), order(4));
  orders.set(folder(2), order(4));
  orders.get(folder(1));
  orders.set(folder(3), order(4));
  expect([1, 2, 3].map((id) => orders.get(folder(id)) !== undefined)).toEqual([true, false, true]);
  orders.set(folder(3), order(6));
  expect([1, 3].map((id) => orders.get(folder(id))?.uids.length)).toEqual([4, 6]);
  orders.set(folder(4), order(11));
  expect(orders.get(folder(4))).toBeUndefined();
  expect(orders.get(folder(1))).toBeDefined();
  expect(orders.get(folder(1, 2))).toBeUndefined();
});
