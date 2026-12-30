// Compile a JMAP Email/query FilterCondition (or FilterOperator tree) to an
// imapflow SearchObject. Unsupported subtrees throw `unsupportedFilter`.

import { invalidArguments } from "../jmap/errors.js";
import { keywordToFlag } from "../mapping/flags.js";

export type Filter =
  | FilterOperator
  | FilterCondition;

export interface FilterOperator {
  operator: "AND" | "OR" | "NOT";
  conditions: Filter[];
}

export interface FilterCondition {
  inMailbox?: string;
  inMailboxOtherThan?: string[];
  before?: string;
  after?: string;
  minSize?: number;
  maxSize?: number;
  allInThreadHaveKeyword?: string;
  someInThreadHaveKeyword?: string;
  noneInThreadHaveKeyword?: string;
  hasKeyword?: string;
  notKeyword?: string;
  hasAttachment?: boolean;
  text?: string;
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  header?: [string] | [string, string];
}

export class UnsupportedFilter extends Error {}

export interface ImapSearch {
  // imapflow SearchObject is a recursive plain object; we type it loosely.
  [k: string]: unknown;
}

export interface CompileOpts {
  // When the backend is Gmail we have the X-GM-RAW extension, which lets us
  // push the whole text/from/to/subject query through Gmail's full-text
  // index in one server-side hop instead of stitching together several IMAP
  // SEARCH criteria that each hit the message store linearly.
  dialect?: "gmail" | "generic";
}

const DAY_MS = 86_400_000;
const DATE_PAD_MS = 2 * DAY_MS;
const MIN_IMAP_DATE_MS = Date.parse("1900-01-01T00:00:00Z");
const MAX_IMAP_DATE_MS = Date.parse("9999-12-31T23:59:59Z");

function checkedDate(value: unknown, property: string): number {
  if (typeof value !== "string") throw invalidArguments(`${property} must be a UTCDate string`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw invalidArguments(`${property} is not a valid date`);
  return ms;
}

function needsLocal(f: Filter, opts: CompileOpts): boolean {
  if ("operator" in f) return f.conditions.some((c) => needsLocal(c, opts));
  return (
    (opts.dialect !== "gmail" && f.hasAttachment != null) ||
    f.noneInThreadHaveKeyword != null ||
    f.inMailbox != null ||
    f.inMailboxOtherThan != null ||
    f.before != null ||
    f.after != null
  );
}

export function compileFilter(filter: Filter, opts: CompileOpts = {}): ImapSearch {
  if ("operator" in filter) {
    if (filter.operator !== "AND" && needsLocal(filter, opts)) {
      throw new UnsupportedFilter("Cannot apply attachment, mailbox, or thread conditions inside OR or NOT");
    }
    if (filter.operator === "AND") {
      return mergeAnd(filter.conditions.map((c) => compileFilter(c, opts)));
    }
    if (filter.operator === "OR") {
      return { or: filter.conditions.map((c) => compileFilter(c, opts)) };
    }
    if (filter.operator === "NOT") {
      return { not: { or: filter.conditions.map((c) => compileFilter(c, opts)) } };
    }
  }
  return compileLeaf(filter as FilterCondition, opts);
}

// ImapFlow ANDs distinct keys. Repeated keys need an explicit conjunction
// because a SearchObject can hold only one value per key.
function allOf(terms: ImapSearch[]): ImapSearch {
  return { not: { or: terms.map((term) => ({ not: term })) } };
}

function mergeAnd(parts: ImapSearch[]): ImapSearch {
  const out: ImapSearch = {};
  const values = new Map<string, unknown[]>();
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      if (key === "gmraw" && typeof value === "string") {
        appendGmRaw(out, value);
        continue;
      }
      const group = values.get(key);
      if (group) group.push(value);
      else values.set(key, [value]);
    }
  }
  const repeated: ImapSearch[] = [];
  for (const [key, group] of values) {
    if (group.length === 1) out[key] = group[0];
    else for (const value of group) repeated.push({ [key]: value });
  }
  if (!repeated.length) return out;
  // The conjunction itself occupies the NOT key.
  if (out.not) {
    repeated.push({ not: out.not });
    delete out.not;
  }
  return { ...out, ...allOf(repeated) };
}

function compileLeaf(c: FilterCondition, opts: CompileOpts): ImapSearch {
  if (c.allInThreadHaveKeyword != null || c.someInThreadHaveKeyword != null) {
    throw new UnsupportedFilter("allInThreadHaveKeyword and someInThreadHaveKeyword are not supported");
  }
  const out: ImapSearch = {};
  const gmail = opts.dialect === "gmail";
  // IMAP BEFORE/SINCE compare calendar dates without time-of-day or timezone.
  // Pad the IMAP pre-filter by two days so no timezone offset drops a match,
  // and let Email/query apply the exact UTCDate comparison on INTERNALDATE.
  if (c.before != null) {
    const ms = checkedDate(c.before, "before");
    if (ms + DATE_PAD_MS <= MAX_IMAP_DATE_MS) out.before = new Date(ms + DATE_PAD_MS);
  }
  if (c.after != null) {
    const ms = checkedDate(c.after, "after");
    if (ms - DATE_PAD_MS >= MIN_IMAP_DATE_MS) out.since = new Date(ms - DATE_PAD_MS);
  }
  if (c.minSize != null) {
    // LARGER 0 and below hold for every message, and imapflow leaves out a 0.
    const minSize = checkedSize(c.minSize, "minSize");
    if (minSize > 1) out.larger = minSize - 1;
    else out.all = true;
  }
  // SMALLER 1 is as empty as SMALLER 0, which imapflow leaves out.
  if (c.maxSize != null) out.smaller = Math.max(1, checkedSize(c.maxSize, "maxSize"));
  // System keywords ($seen/$flagged/$answered/$draft) map to dedicated IMAP
  // SEARCH criteria. Some servers (notably Dovecot) reject `KEYWORD \Seen`
  // because the special-use flags aren't keywords in their model. Custom
  // keywords still go through KEYWORD/UNKEYWORD.
  if (c.hasKeyword) applyKeywordSearch(out, c.hasKeyword, true);
  if (c.notKeyword) applyKeywordSearch(out, c.notKeyword, false);
  // Bulwark sends each quoted phrase and each `word*` as a condition of its
  // own, while bare words share one and may occur anywhere, in any order. The
  // address, subject and body fields follow the same rules as `text`.
  const conjunctions: ImapSearch[] = [];
  for (const field of ["text", "from", "to", "cc", "bcc", "subject", "body"] as const) {
    const value = c[field];
    if (!value) continue;
    const terms = searchTerms(value, gmail);
    // Leaving the condition out would match every message.
    if (terms.length === 0) throw new UnsupportedFilter(`${field} holds nothing to search for`);
    if (gmail) {
      const prefix = field === "text" || field === "body" ? "" : `${field}:`;
      for (const term of terms) appendGmRaw(out, prefix + quoteGmail(term));
    } else if (terms.length === 1) {
      out[field] = terms[0];
    } else {
      conjunctions.push(...terms.map((term) => ({ [field]: term })));
    }
  }
  if (conjunctions.length) Object.assign(out, allOf(conjunctions));
  if (c.header) {
    const [name, value] = c.header;
    out.header = { [name]: value ?? "" };
  }
  if (c.hasAttachment != null) {
    if (gmail) {
      // Gmail indexes attachment presence; flip it into the same X-GM-RAW
      // query so we still get one round trip on the server's index.
      appendGmRaw(out, c.hasAttachment ? "has:attachment" : "-has:attachment");
    }
    // Non-gmail backends: silently ignore here. emailQuery post-filters the
    // SEARCH results against bodyStructure to honor the filter without
    // server support.
  }
  return out;
}

/** A size as RFC 8621 §4.4.1 has it, an UnsignedInt, kept within the 32 bits of an IMAP number. */
function checkedSize(value: unknown, property: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalidArguments(`${property} must be an UnsignedInt`);
  }
  return Math.min(value as number, 0xfffffffe);
}

function appendGmRaw(out: ImapSearch, term: string): void {
  out.gmraw = out.gmraw ? `${out.gmraw} ${term}` : term;
}

const SYSTEM_KEYWORD_SEARCH: Record<string, [string, string]> = {
  $seen:     ["seen", "unseen"],
  $flagged:  ["flagged", "unflagged"],
  $answered: ["answered", "unanswered"],
  $draft:    ["draft", "undraft"],
};

function applyKeywordSearch(out: ImapSearch, keyword: string, has: boolean): void {
  const sys = SYSTEM_KEYWORD_SEARCH[keyword];
  if (sys) {
    const [pos, neg] = sys;
    out[has ? pos : neg] = true;
    return;
  }
  // Custom keywords route through the generic KEYWORD/UNKEYWORD criteria.
  if (has) out.keyword = keywordToFlag(keyword);
  else out.unKeyword = keywordToFlag(keyword);
}

// Strip only a matching pair around the whole condition.
function unquote(s: string): string | undefined {
  return /^"([^"]+)"$/.exec(s.trim())?.[1];
}

function searchTerms(s: string, gmail: boolean): string[] {
  const phrase = unquote(s);
  if (phrase) return [phrase];
  if (gmail) return s.split(/\s+/).filter(Boolean);
  // IMAP SEARCH matches substrings and would search for wildcards literally.
  return s.split(/\s+/).map((word) => word.replace(/[*?]/g, "")).filter(Boolean);
}

// Keep words from the input literal in Gmail's query language.
function quoteGmail(s: string): string {
  if (/[\s":(){}\\]|^[-+]|^(OR|AROUND)$/.test(s)) {
    return '"' + s.replace(/["\\]/g, "\\$&") + '"';
  }
  return s;
}
