// imapflow decodes the encoded words (RFC 2047) of an ENVELOPE and of file
// names with libmime, and has no limit for them. For a character set nobody
// knows, libmime catches two errors per word, and most of the time goes into
// their stack traces. A header of 1 MB can hold 60,000 such words.
//
// libmime's default export is one object that its users share, so its
// decodeWords is given what is missing: no stack traces, and an end to the
// words of one mail.

import libmime from "libmime";

/**
 * How many encoded words are decoded in one go, which for imapflow is one
 * mail's envelope and structure. What comes after them stays as it is written.
 */
export const MAX_WORDS = 20_000;

const decodeWords = libmime.decodeWords.bind(libmime);
let words = 0;

function count(s: string): number {
  let n = 0;
  for (let at = s.indexOf("=?"); at >= 0 && n <= MAX_WORDS; at = s.indexOf("=?", at + 2)) n++;
  return n;
}

libmime.decodeWords = (value) => {
  // Read as libmime reads it: imapflow hands over `false` for a missing name.
  // libmime itself always gets the value it was given.
  const s = String(value || "");
  const n = count(s);
  if (n === 0) return decodeWords(value);
  if (words === 0) queueMicrotask(() => (words = 0));
  words += n;
  if (words > MAX_WORDS) return s;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  try {
    return decodeWords(value);
  } finally {
    Error.stackTraceLimit = limit;
  }
};
