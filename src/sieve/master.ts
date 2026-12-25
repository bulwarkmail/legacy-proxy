// The text of a master script: an active script that holds no rule and
// includes the scripts that are to run, so that a server running one script
// per user (RFC 5804) runs two where it offers `include` (RFC 6609).
//
//   include :personal :optional "vacation";    <- the responder's script, while the responder is on
//   include :personal "filters";               <- the script SieveScript/set made the active one
//
// The responder's line is the `:optional` one. It is added and removed on its
// own, and switching the other line leaves it as it is. A line that is not a
// personal include is kept as it is found.
//
// ./scripts.ts reads and writes the master on the server.

/** The name a master is written under when no other script holds it. */
export const MASTER_NAME = "main";

/** The first line of a master; the rest of the header is for whoever opens the file. */
const SIGNATURE = "# legacy-proxy master script: it holds no rule and includes the scripts that run (RFC 6609),";
const HEADER = [SIGNATURE, "# the one chosen as active and, while it is on, the vacation responder's. Do not put rules here."];

/** One `include :personal` line of a master. `:global` includes are the administrator's and are not read. */
export interface MasterLine {
  name: string;
  /** `:optional`, which the responder's line is and no other. */
  optional: boolean;
}

const INCLUDE = /^include\b([^"]*)"((?:[^"\\]|\\.)*)"[ \t]*;[ \t]*(#.*)?$/;

function parseLine(raw: string): MasterLine | null {
  const m = INCLUDE.exec(raw.trim());
  if (!m || /:global\b/.test(m[1]!)) return null;
  return { name: m[2]!.replace(/\\(.)/g, "$1"), optional: /:optional\b/.test(m[1]!) };
}

function linesOf(body: string): MasterLine[] {
  return body
    .split(/\r?\n/)
    .map(parseLine)
    .filter((line): line is MasterLine => line !== null);
}

function emit(line: MasterLine): string {
  const name = line.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `include :personal${line.optional ? " :optional" : ""} "${name}";`;
}

/** Whether a script was written as a master, by its first line. */
export function isMaster(body: string): boolean {
  return body.startsWith(SIGNATURE);
}

/** The script a master runs as the active one, the responder's aside. */
export function activeScript(body: string): string | null {
  return linesOf(body).find((line) => !line.optional)?.name ?? null;
}

/** Whether a master runs the script `name`. */
export function includes(body: string, name: string): boolean {
  return linesOf(body).some((line) => line.name === name);
}

/**
 * A master with each of its lines replaced by what `change` answers for it,
 * or dropped for null. `first` goes before the first include line and `last`
 * after everything, both at the end of a body without one. Every other line
 * is kept as it is, with the line endings of the body.
 */
function rewrite(
  body: string,
  change: (line: MasterLine) => MasterLine | null,
  added: { first?: MasterLine; last?: MasterLine } = {},
): string {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
  let first = added.first;
  const out: string[] = [];
  for (const raw of lines) {
    const line = parseLine(raw);
    if (line && first) {
      out.push(emit(first));
      first = undefined;
    }
    if (!line) {
      out.push(raw);
      continue;
    }
    const next = change(line);
    if (next) out.push(emit(next));
  }
  if (first) out.push(emit(first));
  if (added.last) out.push(emit(added.last));
  const text = out.join(eol) + eol;
  return requiresInclude(text) ? text : `require ["include"];${eol}${text}`;
}

/** A new master. `carried` is the script that was active before it, which it runs as the active one. */
export function build(carried: string | null): string {
  const lines = [...HEADER, 'require ["include"];'];
  if (carried !== null) lines.push(emit({ name: carried, optional: false }));
  return lines.join("\r\n") + "\r\n";
}

/**
 * The master running `name` as the active script, or none for null. The
 * line goes where the previous one stood. The responder's line stays as it
 * is.
 */
export function activate(body: string, name: string | null): string {
  let placed = name === null;
  const next = rewrite(body, (line) => {
    if (line.optional) return line;
    if (placed) return null;
    placed = true;
    return { name: name!, optional: false };
  });
  return placed ? next : rewrite(next, (line) => line, { last: { name: name!, optional: false } });
}

/** The master with the lines that name `from` naming `to`. */
export function rename(body: string, from: string, to: string): string {
  if (!includes(body, from)) return body;
  return rewrite(body, (line) => (line.name === from ? { ...line, name: to } : line));
}

/**
 * The master running the responder's script `name` beside the active one. It
 * goes first, so that it answers whatever the script after it does with the
 * message. A master that includes it already is left as it is.
 */
export function includeResponder(body: string, name: string): string {
  if (includes(body, name)) return body;
  return rewrite(body, (line) => line, { first: { name, optional: true } });
}

/** The master without the responder's line for `name`. Every other line is kept as it is. */
export function excludeResponder(body: string, name: string): string {
  if (!linesOf(body).some((line) => line.optional && line.name === name)) return body;
  return rewrite(body, (line) => (line.optional && line.name === name ? null : line));
}

const LINE_BREAK = /[ \t]*(?:#[^\n]*|\r?)\n/y;
const SPACE = /\s+/y;
const WORD = /:?[A-Za-z_][A-Za-z0-9_]*/y;

/** Where the lines of a multi-line string that starts at `from` end: past the line holding a dot alone. */
function textEnd(body: string, from: number): number {
  for (let at = from; ; ) {
    const next = body.indexOf("\n", at);
    const end = next < 0 ? body.length : next;
    if (body[at] === "." && (end === at + 1 || (end === at + 2 && body[at + 1] === "\r"))) return end;
    if (next < 0) return end;
    at = next + 1;
  }
}

/** The position past the quote that closes the string opened at `from`, or -1. */
function quoteEnd(body: string, from: number): number {
  for (let at = from + 1; at < body.length; at++) {
    if (body[at] === "\\") at++;
    else if (body[at] === '"') return at + 1;
  }
  return -1;
}

/**
 * What a Sieve script is made of, as far as finding its commands goes:
 * quoted strings, words and tags, and anything else one character at a time
 * (RFC 5228 §2). White space, comments and multi-line strings are left out.
 * A comment or a string that is not closed takes the rest of the script.
 */
function tokensOf(body: string): string[] {
  const tokens: string[] = [];
  const match = (re: RegExp, at: number): number => {
    re.lastIndex = at;
    return re.test(body) ? re.lastIndex : -1;
  };
  for (let at = 0; at < body.length; ) {
    const space = match(SPACE, at);
    if (space >= 0) {
      at = space;
      continue;
    }
    const char = body[at]!;
    if (char === "#") {
      const end = body.indexOf("\n", at);
      if (end < 0) break;
      at = end;
      continue;
    }
    if (char === "/" && body[at + 1] === "*") {
      const end = body.indexOf("*/", at + 2);
      if (end < 0) break;
      at = end + 2;
      continue;
    }
    if (char === '"') {
      const end = quoteEnd(body, at);
      if (end < 0) break;
      tokens.push(body.slice(at, end));
      at = end;
      continue;
    }
    const end = match(WORD, at);
    if (end < 0) {
      tokens.push(char);
      at++;
      continue;
    }
    const word = body.slice(at, end);
    const lines = word.toLowerCase() === "text" && body[end] === ":" ? match(LINE_BREAK, end + 1) : -1;
    if (lines >= 0) {
      at = textEnd(body, lines);
      continue;
    }
    tokens.push(word);
    at = end;
  }
  return tokens;
}

/** Whether the Sieve script `body` requires the `include` extension. */
function requiresInclude(body: string): boolean {
  let required = false;
  for (const token of tokensOf(body)) {
    if (token === ";") required = false;
    else if (token.toLowerCase() === "require") required = true;
    else if (required && token === '"include"') return true;
  }
  return false;
}

/**
 * Whether the Sieve script `body` includes the personal script `name`
 * itself, at its top level or under a test. An include in a comment or a
 * string is not one, and neither is what a script it includes includes.
 */
export function scriptIncludes(body: string, name: string): boolean {
  const tokens = tokensOf(body);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.toLowerCase() !== "include") continue;
    let personal = true;
    let j = i + 1;
    for (; j < tokens.length && tokens[j]!.startsWith(":"); j++) {
      if (tokens[j]!.toLowerCase() === ":global") personal = false;
    }
    const value = tokens[j];
    if (personal && value?.startsWith('"') && value.slice(1, -1).replace(/\\([\s\S])/g, "$1") === name) return true;
  }
  return false;
}
