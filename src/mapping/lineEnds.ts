// The line ends of a whole email: one that is attached to another
// (message/rfc822) or imported. RFC 5322 has CRLF only, and Cyrus refuses to
// store a message that holds an LF without a CR. A mail saved on Linux or a
// Mac has LF, and some servers hand it out like that.
//
// Only the line ends may change. Where another change can't be ruled out, the
// message is left as it is, and an attached one goes out as a file.

const NUL = 0x00;
const LF = 0x0a;
const CR = 0x0d;

/** The longest line a message may have, without its line end (RFC 5322 §2.1.1). Mail servers cut longer ones. */
const MAX_LINE = 998;

/** Whether the message holds bytes above 127. */
export function has8bit(message: Buffer): boolean {
  for (let i = 0; i < message.length; i++) if (message[i]! > 0x7f) return true;
  return false;
}

interface Lines {
  /** LF without a CR before it. */
  lf: number;
  /** CR without an LF after it. */
  cr: number;
  crlf: number;
  hasNul: boolean;
  has8bit: boolean;
  longest: number;
}

function linesOf(body: Buffer): Lines {
  const out: Lines = { lf: 0, cr: 0, crlf: 0, hasNul: false, has8bit: false, longest: 0 };
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === LF || c === CR) {
      out.longest = Math.max(out.longest, i - start);
      if (c === LF) out.lf++;
      else if (body[i + 1] === LF) {
        out.crlf++;
        i++;
      } else out.cr++;
      start = i + 1;
    } else if (c === NUL) out.hasNul = true;
    else if (c > 0x7f) out.has8bit = true;
  }
  out.longest = Math.max(out.longest, body.length - start);
  return out;
}

// Anywhere in the message, as any part of it can say so. In a text that only
// quotes the line it costs nothing: the message then keeps its bytes.
const BINARY_PART = /^content-transfer-encoding:[^\n]*(?:\n[ \t][^\n]*){0,3}?\bbinary\b/im;

/**
 * A CR on its own beside other line ends is part of a line. As a line end it
 * would make a header field of its own out of the rest, or an empty line.
 */
const hasCrInLine = (lines: Lines) => lines.cr > 0 && lines.lf + lines.crlf > 0;

/**
 * The message with CRLF line ends, a CR in a line left as it is. Null when an
 * LF may be a byte of a file, in a part sent as `binary`.
 */
function withCrlfLines(body: Buffer, lines: Lines): Buffer | null {
  const crIsEnd = !hasCrInLine(lines);
  if (lines.lf === 0 && (lines.cr === 0 || !crIsEnd)) return body;
  const out = Buffer.allocUnsafe(body.length + lines.lf + (crIsEnd ? lines.cr : 0));
  let n = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === CR && body[i + 1] === LF) i++;
    else if (c !== LF && !(c === CR && crIsEnd)) {
      out[n++] = c;
      continue;
    }
    out[n++] = CR;
    out[n++] = LF;
  }
  return BINARY_PART.test(out.toString("latin1")) ? null : out;
}

/** A message to store, with CRLF line ends where they can be had without changing anything else. */
export function withMailLineEnds(message: Buffer): Buffer {
  return withCrlfLines(message, linesOf(message)) ?? message;
}

/**
 * An email as the content of a message/* part, which can't be base64 (RFC 2046
 * §5.2.1), so it has to be lines of text itself. Null when it isn't: with a
 * NUL, a line too long, a CR in a line (sending makes a line end of it) or
 * line ends that can't be set. As a file in base64 it arrives byte for byte.
 */
export function asMessagePart(email: Buffer): { body: Buffer; has8bit: boolean } | null {
  const lines = linesOf(email);
  if (lines.hasNul || lines.longest > MAX_LINE || hasCrInLine(lines)) return null;
  const body = withCrlfLines(email, lines);
  return body && { body, has8bit: lines.has8bit };
}
