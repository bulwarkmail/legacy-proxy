// imapflow gives up on a connection when one answer holds more than a million
// tokens, and with it on every other message the command asked for. A FETCH
// answer gets there with a few hundred kB of addresses in one message, so such
// an answer is cut down to its short items before imapflow reads it: the UID,
// flags, size and date stay, an ENVELOPE or BODYSTRUCTURE goes.
// fetchEmailsBatch reads the message in another way then.

/** One answer as imapflow's stream hands it on: its text, with `{n}` where a literal was, and the literals. */
export interface Answer {
  payload: Buffer;
  literals: Buffer[];
}

/** Below imapflow's own limit, as its count may differ by a few. */
const MAX_TOKENS = 900_000;
/** The longest item kept. A literal counts as its `{n}`. */
const MAX_KEPT = 4096;

const CR = 13, LF = 10, SPACE = 32, QUOTE = 34, OPEN = 40, CLOSE = 41, OPEN_SECTION = 91, BACKSLASH = 92, CLOSE_SECTION = 93, CLOSE_BRACE = 125;

export function trimAnswer<T extends Answer>(answer: T): T {
  const { payload } = answer;
  // Every token takes a byte at least.
  if (payload.length <= MAX_TOKENS) return answer;
  const start = /^\* \d+ FETCH \(/i.exec(payload.toString("latin1", 0, 64))?.[0];
  if (!start) return answer;

  const kept: Buffer[] = [];
  const literals: Buffer[] = [];
  let tokens = 0;
  let literal = 0;
  let depth = 0;
  let section = false;
  // The item being read: where its name begins, whether its value has begun, its first literal.
  let item = -1;
  let inValue = false;
  let itemLiteral = 0;
  const endItem = (end: number) => {
    if (end - item <= MAX_KEPT) {
      kept.push(payload.subarray(item, end));
      literals.push(...answer.literals.slice(itemLiteral, literal));
    }
    item = -1;
    inValue = false;
  };

  let i = start.length;
  for (; i < payload.length; i++) {
    const c = payload[i]!;
    if (depth === 0 && !section && (c === SPACE || c === CLOSE)) {
      if (item >= 0 && (inValue || c === CLOSE)) endItem(i);
      else if (item >= 0) inValue = true;
      if (c === CLOSE) break;
      continue;
    }
    if (item < 0) {
      item = i;
      itemLiteral = literal;
    }
    if (c === QUOTE) {
      tokens++;
      for (i++; i < payload.length && payload[i] !== QUOTE; i++) if (payload[i] === BACKSLASH) i++;
    } else if (c === LF && payload[payload[i - 1] === CR ? i - 2 : i - 1] === CLOSE_BRACE) {
      literal++;
    } else if (c === OPEN) {
      tokens++;
      depth++;
    } else if (c === CLOSE) depth--;
    else if (c === OPEN_SECTION && depth === 0) section = true;
    else if (c === CLOSE_SECTION && depth === 0) section = false;
    else {
      const before = payload[i - 1];
      if (before === SPACE || before === OPEN || before === CLOSE) tokens++;
    }
  }
  if (tokens <= MAX_TOKENS || i >= payload.length) return answer;
  const items = kept.flatMap((k, n) => (n ? [Buffer.from(" "), k] : [k]));
  return { ...answer, payload: Buffer.concat([Buffer.from(start), ...items, Buffer.from(")")]), literals };
}
