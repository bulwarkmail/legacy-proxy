// Long conversions written as generators: they yield every few items, so that
// they can run in one go, or in short slices with everybody else's requests
// in between.

export type Steps<T> = Generator<undefined, T, undefined>;

/** Runs the steps in one go. */
export function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/** How long the conversions work in one turn of the event loop before others get theirs. */
const SLICE_MS = 15;

// When the present turn's slice ends, 0 before anything was converted in it.
let sliceEnd = 0;

function sliceUntil(): number {
  if (sliceEnd === 0) {
    sliceEnd = performance.now() + SLICE_MS;
    setImmediate(() => (sliceEnd = 0));
  }
  return sliceEnd;
}

// Conversions waiting for their next slice, one per turn of the event loop
// however many there are.
const waiting: Array<() => void> = [];
let scheduled = false;

function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    waiting.push(resolve);
    schedule();
  });
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  setImmediate(() => {
    scheduled = false;
    sliceEnd = 0;
    waiting.shift()?.();
    if (waiting.length) schedule();
  });
}

/**
 * Runs the steps in slices. Short conversions one after the other share a
 * slice, and none of them waits while it lasts. Throws TookTooLong after
 * `maxMs` of work.
 */
export async function inSlices<T>(steps: Steps<T>, maxMs = Infinity): Promise<T> {
  let spent = 0;
  for (;;) {
    const until = sliceUntil();
    const from = performance.now();
    let now = from;
    while (now < until) {
      const r = steps.next();
      if (r.done) return r.value;
      now = performance.now();
    }
    spent += now - from;
    if (spent > maxMs) throw new TookTooLong();
    await nextTurn();
  }
}

/**
 * One piece of work that isn't worth steps of its own, in a slice: of several
 * requests that come to it at the same moment each gets a turn.
 */
export const inTurn = <T>(work: () => T): Promise<T> =>
  // eslint-disable-next-line require-yield
  inSlices((function* () {
    return work();
  })());

/** The work itself, without the time others had in between, took longer than it may. */
export class TookTooLong extends Error {
  constructor() {
    super("took too long");
  }
}
