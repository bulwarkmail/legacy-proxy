// The finished orders by date of folders whose UIDs aren't in that order, so
// that a list doesn't sort 200,000 messages again when one arrives. Plain
// numbers in typed arrays: 12 bytes a message.

/** Messages from the oldest to the newest, with their dates (epoch ms) where the proxy knows them. */
export interface Dated {
  uids: Uint32Array;
  dates: Float64Array | null;
}

/** Messages kept in all, 24 MB; the folder used longest ago goes first. */
const MAX_KEPT = 2_000_000;

export class FolderOrders {
  private readonly byFolder = new Map<number, Dated & { uidvalidity: number }>();
  private total = 0;

  constructor(private readonly max = MAX_KEPT) {}

  get(folder: { id: number; uidvalidity: number }): Dated | undefined {
    const order = this.byFolder.get(folder.id);
    if (!order || order.uidvalidity !== folder.uidvalidity) return undefined;
    this.byFolder.delete(folder.id);
    this.byFolder.set(folder.id, order);
    return order;
  }

  set(folder: { id: number; uidvalidity: number }, order: Dated): void {
    this.delete(folder);
    if (order.uids.length > this.max) return;
    this.byFolder.set(folder.id, { ...order, uidvalidity: folder.uidvalidity });
    this.total += order.uids.length;
    for (const [id, { uids }] of this.byFolder) {
      if (this.total <= this.max) break;
      this.byFolder.delete(id);
      this.total -= uids.length;
    }
  }

  delete(folder: { id: number }): void {
    this.total -= this.byFolder.get(folder.id)?.uids.length ?? 0;
    this.byFolder.delete(folder.id);
  }

  clear(): void {
    this.byFolder.clear();
    this.total = 0;
  }
}

export function isAscending(uids: ArrayLike<number>): boolean {
  for (let i = 1; i < uids.length; i++) if (uids[i - 1]! >= uids[i]!) return false;
  return true;
}

/** Whether a UID is in the list. */
function has(uids: ArrayLike<number>): (uid: number) => boolean {
  let min = Infinity;
  let max = 0;
  for (let i = 0; i < uids.length; i++) {
    if (uids[i]! < min) min = uids[i]!;
    if (uids[i]! > max) max = uids[i]!;
  }
  // A bit per UID, unless few messages are spread over a wide range.
  if (uids.length === 0 || max - min > 64 * uids.length + 1_000_000) {
    const set = new Set(Array.from(uids));
    return (uid) => set.has(uid);
  }
  const bits = new Uint8Array(((max - min) >> 3) + 1);
  for (let i = 0; i < uids.length; i++) bits[(uids[i]! - min) >> 3]! |= 1 << ((uids[i]! - min) & 7);
  return (uid) => uid >= min && uid <= max && (bits[(uid - min) >> 3]! & (1 << ((uid - min) & 7))) !== 0;
}

// INTERNALDATE counts seconds.
const second = (dates: Float64Array, i: number) => Math.floor(dates[i]! / 1000);

/** `uids` (ascending) by date, those of the same second by UID. */
export function sortByDate(uids: number[], dates: Float64Array): Dated {
  const n = uids.length;
  let first = Infinity;
  let last = 0;
  for (let i = 0; i < n; i++) {
    const at = second(dates, i);
    if (at < first) first = at;
    if (at > last) last = at;
  }
  let places: ArrayLike<number>;
  if ((last - first + 1) * n <= Number.MAX_SAFE_INTEGER) {
    // The second with the place in the list behind it is one number, and a
    // typed array sorts those by itself: ten times as fast as with a
    // comparison, during which nothing else is answered.
    const keys = new Float64Array(n);
    for (let i = 0; i < n; i++) keys[i] = (second(dates, i) - first) * n + i;
    keys.sort();
    places = keys.map((key) => key % n);
  } else {
    places = Array.from({ length: n }, (_, i) => i).sort((a, b) => second(dates, a) - second(dates, b) || a - b);
  }
  const out = { uids: new Uint32Array(n), dates: new Float64Array(n) };
  for (let i = 0; i < n; i++) {
    out.uids[i] = uids[places[i]!]!;
    out.dates[i] = dates[places[i]!]!;
  }
  return out;
}

/** The messages of `order` that are in `uids`, in its order, and the ones of `uids` it doesn't know. */
export function split(order: Dated, uids: number[]): { known: Dated; unknown: number[] } {
  const wanted = has(uids);
  const out = new Uint32Array(Math.min(uids.length, order.uids.length));
  const dates = order.dates && new Float64Array(out.length);
  let n = 0;
  for (let i = 0; i < order.uids.length && n < out.length; i++) {
    if (!wanted(order.uids[i]!)) continue;
    out[n] = order.uids[i]!;
    if (dates) dates[n] = order.dates![i]!;
    n++;
  }
  const known = { uids: out.subarray(0, n), dates: dates && dates.subarray(0, n) };
  if (n === uids.length) return { known, unknown: [] };
  const isKnown = has(known.uids);
  return { known, unknown: uids.filter((uid) => !isKnown(uid)) };
}

/** Two orders with dates as one. */
export function merge(a: Dated, b: Dated): Dated {
  const length = a.uids.length + b.uids.length;
  const out = { uids: new Uint32Array(length), dates: new Float64Array(length) };
  for (let i = 0, j = 0, n = 0; n < length; n++) {
    const takeB =
      i >= a.uids.length ||
      (j < b.uids.length && (second(b.dates!, j) - second(a.dates!, i) || b.uids[j]! - a.uids[i]!) < 0);
    const [from, at] = takeB ? [b, j++] : [a, i++];
    out.uids[n] = from.uids[at]!;
    out.dates[n] = from.dates![at]!;
  }
  return out;
}
