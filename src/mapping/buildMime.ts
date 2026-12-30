// Build an RFC 5322 / MIME message from a JMAP Email/set create payload.
// Used by Email/set create (drafts) which APPENDs the result via IMAP, and by
// the Gmail backend for its drafts.
//
// We use nodemailer's MimeNode (already a transitive dep) to handle
// quoted-printable encoding, header folding, and message id generation.
//
// The address headers are written from checked parts and read back with the
// strict address-list parser below (also used to derive a submission's
// envelope), so the message names exactly the mailboxes the client gave.

import { isUtf8 } from "node:buffer";
import { domainToASCII } from "node:url";
import MimeNode from "nodemailer/lib/mime-node/index.js";
import * as mimeFuncs from "nodemailer/lib/mime-funcs/index.js";
import { JmapError } from "../jmap/errors.js";
import { asMessagePart } from "./lineEnds.js";

// Whitespace, control characters and everything an address parser reads as
// syntax: list separators, angle brackets, quotes, escapes, comments and the
// colon of a group. U+FFFD stands for header bytes that weren't UTF-8.
const NOT_PLAIN = /[\s,;:<>"\\()\u0000-\u001f\u007f-\u009f\ufffd]/u;

/**
 * A plain address: one "@" between a non-empty local part and a non-empty
 * domain, and none of the characters in NOT_PLAIN. nodemailer parses every
 * envelope string again before it writes MAIL FROM and RCPT TO; for a plain
 * address every parser agrees on the mailbox, so what reaches the SMTP server
 * is the address the user was shown, one entry being one recipient.
 */
export function isPlainAddress(s: string): boolean {
  const at = s.indexOf("@");
  return at > 0 && at === s.lastIndexOf("@") && at < s.length - 1 && !NOT_PLAIN.test(s);
}

/** One header field: its name in lower case, its value unfolded, and the bytes its lines take in the message. */
export interface HeaderField {
  name: string;
  value: string;
  start: number;
  end: number;
}

/**
 * The header block of a raw message, read one way for everything that looks
 * at it (deriving a submission's envelope, stripping Bcc, checking a built
 * message). Lines end in CRLF, or all of them in LF (a message saved on a
 * Unix system). Null when readers could disagree about where a line or the
 * block ends: a bare CR, CRLF and LF mixed, a line of only whitespace, or a
 * line that is neither a field nor the continuation of one.
 */
export function readHeaderBlock(raw: Buffer): HeaderField[] | null {
  // latin1 keeps one character per byte, so string offsets are byte offsets.
  const text = raw.toString("latin1");
  const fields: HeaderField[] = [];
  let current: { name: string; parts: string[]; start: number; end: number } | null = null;
  let crlf = false;
  let lf = false;
  const close = () => {
    if (current) fields.push({ name: current.name, value: Buffer.from(current.parts.join(""), "latin1").toString("utf8"), start: current.start, end: current.end });
    current = null;
  };
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const next = nl < 0 ? text.length : nl + 1;
    let line = text.slice(pos, nl < 0 ? text.length : nl);
    if (nl >= 0) {
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
        crlf = true;
      } else lf = true;
    }
    if (line.includes("\r")) return null;
    if (line === "") break; // the empty line before the body
    if (line[0] === " " || line[0] === "\t") {
      if (!current || line.trim() === "") return null;
      current.parts.push(line);
      current.end = next;
    } else {
      const m = /^([!-9;-~]+)[ \t]*:/.exec(line);
      if (!m) return null;
      close();
      current = { name: m[1]!.toLowerCase(), parts: [line.slice(m[0].length)], start: pos, end: next };
    }
    pos = next;
  }
  close();
  return crlf && lf ? null : fields;
}

/** Every value of a header field (name in lower case), unfolded; none when the header block can't be read. */
export function headerValues(raw: Buffer, name: string): string[] {
  return (readHeaderBlock(raw) ?? []).filter((f) => f.name === name).map((f) => f.value);
}

/** One entry of an address list: the mailbox's address as written, or null when the entry isn't one mailbox. */
export interface AddressEntry {
  address: string | null;
  /** The entry as the header wrote it, trimmed: what an error names when there is no address. */
  written: string;
}

type Token = { kind: "word" | "quoted" | "literal" | "space" | "bad" | "<" | ">" | "," | ";" | ":"; start: number; end: number };

function tokenize(s: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  // Skips a quoted string, comment or domain literal; returns the index after it, or -1 if it never closes.
  const skip = (open: number, close: string, nests: boolean): number => {
    let depth = 0;
    for (let j = open; j < s.length; j++) {
      const c = s[j]!;
      if (c === "\\") j++;
      else if (j > open && c === close && depth === 0) return j + 1;
      else if (nests && j > open && c === "(") depth++;
      else if (nests && c === ")") depth--;
    }
    return -1;
  };
  while (i < s.length) {
    const c = s[i]!;
    const start = i;
    if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "(") {
      // Whitespace and comments separate words; neither is part of an address.
      while (i < s.length) {
        const d = s[i]!;
        if (d === " " || d === "\t" || d === "\r" || d === "\n") i++;
        else if (d === "(") {
          const end = skip(i, ")", true);
          if (end < 0) {
            out.push({ kind: "bad", start, end: s.length });
            return out;
          }
          i = end;
        } else break;
      }
      out.push({ kind: "space", start, end: i });
    } else if (c === '"' || c === "[") {
      const end = skip(i, c === '"' ? '"' : "]", false);
      if (end < 0) {
        out.push({ kind: "bad", start, end: s.length });
        return out;
      }
      out.push({ kind: c === '"' ? "quoted" : "literal", start, end });
      i = end;
    } else if (c === "<" || c === ">" || c === "," || c === ";" || c === ":") {
      out.push({ kind: c, start, end: i + 1 });
      i++;
    } else {
      while (i < s.length && !/[ \t\r\n("[<>,;:]/.test(s[i]!)) i++;
      out.push({ kind: "word", start, end: i });
    }
  }
  return out;
}

/**
 * An RFC 5322 address list (To, Cc, Bcc, From), read strictly. An entry is
 * an address, or a display name followed by an address in angle brackets,
 * with comments and whitespace only around them; a group's members are
 * entries of their own. The address is kept as written. Anything else (two
 * addresses without a comma, text after the angle brackets, an unquoted "@"
 * or ";" in the wrong place, an unclosed quote, bracket or group) is an entry
 * without an address, named as written, so the envelope check refuses it
 * instead of guessing a mailbox.
 */
export function parseAddressList(value: string): AddressEntry[] {
  const tokens = tokenize(value);
  const entries: AddressEntry[] = [];
  const text = (ts: Token[]) => (ts.length ? value.slice(ts[0]!.start, ts[ts.length - 1]!.end) : "");
  // A display name (of a mailbox or a group): words and quoted strings, no unquoted "@".
  const isName = (ts: Token[]) =>
    ts.every((t) => t.kind === "space" || t.kind === "quoted" || (t.kind === "word" && !value.slice(t.start, t.end).includes("@")));

  let current: Token[] = [];
  let valid = true;
  let depth = 0;
  let group: { start: number } | null = null;
  const finish = () => {
    const ts = trimSpace(current);
    if (ts.length > 0) entries.push({ address: valid ? mailboxOf(ts, value, isName) : null, written: text(ts).trim() });
    current = [];
    valid = true;
    depth = 0;
  };

  for (const t of tokens) {
    if (t.kind === "bad") valid = false;
    if (t.kind === "<") depth++;
    if (t.kind === ">") depth--;
    if (t.kind === "," && depth === 0) {
      finish();
    } else if (t.kind === ":" && depth === 0 && !group && isName(current)) {
      // The display name of a group; its members follow, up to the ";".
      const name = trimSpace(current);
      group = { start: name.length ? name[0]!.start : t.start };
      current = [];
      valid = true;
    } else if (t.kind === ";" && depth === 0 && group) {
      finish();
      group = null;
    } else {
      // A ":" or ";" anywhere else makes the entry something other than a mailbox.
      if (t.kind === ":" || t.kind === ";") valid = false;
      current.push(t);
    }
  }
  if (group) {
    // A group that never closes: none of it counts as an address.
    entries.push({ address: null, written: value.slice(group.start).trim() });
    current = [];
  }
  finish();
  return entries;
}

function trimSpace(ts: Token[]): Token[] {
  let a = 0;
  let b = ts.length;
  while (a < b && ts[a]!.kind === "space") a++;
  while (b > a && ts[b - 1]!.kind === "space") b--;
  return ts.slice(a, b);
}

/**
 * The address of one entry (tokens without leading or trailing space): a bare
 * address, or a display name and one address in angle brackets with nothing
 * after them. Null for anything else. The address is one run of words, quoted
 * strings and a domain literal, with no space inside and brackets only around
 * the domain.
 */
function mailboxOf(ts: Token[], value: string, isName: (ts: Token[]) => boolean): string | null {
  let parts = ts;
  const open = ts.findIndex((t) => t.kind === "<");
  if (open >= 0) {
    const close = ts.findIndex((t) => t.kind === ">");
    const angles = ts.filter((t) => t.kind === "<" || t.kind === ">").length;
    if (close !== ts.length - 1 || angles !== 2 || !isName(ts.slice(0, open))) return null;
    parts = trimSpace(ts.slice(open + 1, close));
  }
  if (parts.length === 0 || parts.some((t) => t.kind !== "word" && t.kind !== "quoted" && t.kind !== "literal")) return null;
  const address = parts.map((t) => value.slice(t.start, t.end)).join("");
  if (/[[\]]/.test(address) && !/^[^[\]]+@\[[^[\]]*\]$/.test(address)) return null;
  return address;
}

interface JmapAddress {
  name?: string | null;
  email?: string;
}

interface BodyValue {
  value?: string;
}

// JMAP `bodyStructure` (RFC 8621 §4.1.4): a recursive tree describing the
// MIME hierarchy. Leaves carry either a partId (resolved through bodyValues)
// or a blobId (an upload, or a part of existing mail such as a forwarded
// attachment).
export interface BodyStructurePart {
  type?: string;
  partId?: string;
  blobId?: string;
  name?: string | null;
  disposition?: string | null;
  cid?: string | null;
  charset?: string | null;
  subParts?: BodyStructurePart[];
}

export interface JmapEmailCreate {
  bodyStructure?: BodyStructurePart | null;
  from?: JmapAddress[] | null;
  sender?: JmapAddress[] | null;
  to?: JmapAddress[] | null;
  cc?: JmapAddress[] | null;
  bcc?: JmapAddress[] | null;
  replyTo?: JmapAddress[] | null;
  subject?: string | null;
  inReplyTo?: string[] | null;
  references?: string[] | null;
  messageId?: string[] | null;
  sentAt?: string | null;
  textBody?: BodyStructurePart[] | null;
  htmlBody?: BodyStructurePart[] | null;
  // RFC 8621 §4.6: with textBody / htmlBody, attachments (inline images with
  // a cid, and files) are listed here instead of in a bodyStructure.
  attachments?: BodyStructurePart[] | null;
  bodyValues?: Record<string, BodyValue> | null;
  // Headers passed through verbatim (asRaw form). We don't attempt to
  // re-parse these; clients that send us structured forms should map them
  // before submission.
  headers?: { name: string; value: string }[] | null;
}

// Headers buildRfc822 writes itself from the JMAP properties, or that belong
// to the MIME structure. A verbatim header with one of these names is
// dropped.
const RESERVED_HEADERS = new Set([
  "from",
  "sender",
  "to",
  "cc",
  "bcc",
  "reply-to",
  "subject",
  "date",
  "message-id",
  "in-reply-to",
  "references",
  "mime-version",
]);
// RFC 5322 §3.6.8 field-name: printable US-ASCII except colon.
const HEADER_NAME = /^[!-9;-~]+$/;

export function isReservedHeader(name: string): boolean {
  const lower = name.replace(/[\s\x00-\x20\x7f:]/g, "").toLowerCase();
  return RESERVED_HEADERS.has(lower) || lower.startsWith("content-");
}

/**
 * The header fields a create names as `header:<Name>` properties (RFC 8621
 * §4.1.3), as asText or asRaw and one or `:all`, for headers buildRfc822
 * doesn't write itself. Any other form, a header it does write and a value
 * that isn't one line of text refuse the create, naming the property.
 */
export function headerProperties(create: Record<string, unknown>): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  const seen = new Set<string>();
  for (const [property, given] of Object.entries(create)) {
    if (!property.startsWith("header:")) continue;
    const [, name, form = "Raw", all] = /^header:([!-9;-~]+)(?::as(Text|Raw))?(:all)?$/.exec(property) ?? [];
    if (!name) throw invalid(property, "is not a supported header property");
    if (isReservedHeader(name)) throw invalid(property, "is a header with a property of its own");
    if (seen.has(name.toLowerCase())) throw invalid(property, "names a header that is given twice");
    seen.add(name.toLowerCase());
    if (given == null) continue;
    if (all && !Array.isArray(given)) throw invalid(property, "must be a list of strings");
    for (const v of all ? (given as unknown[]) : [given]) {
      if (typeof v !== "string") throw invalid(property, "must be a string");
      const value = form === "Raw" ? v.replace(/\r?\n(?=[ \t])/g, "").trim() : v;
      if (/[\r\n\0]/.test(value)) throw invalid(property, "must be one line of text");
      if (name.toLowerCase() === "disposition-notification-to") {
        const entries = parseAddressList(value);
        if (entries.length === 0 || entries.some((e) => !e.address || !isPlainAddress(e.address))) {
          throw invalid(property, "must be an email address");
        }
      }
      out.push({ name, value });
    }
  }
  return out;
}

// A header line may not be longer than 998 characters (RFC 5322 §2.1.1),
// and MimeNode folds only at whitespace. A run without whitespace that long,
// such as Autocrypt keydata, gets a space every 76 characters so the line can
// fold there; Autocrypt readers drop whitespace in keydata.
function foldLongRuns(value: string): string {
  return value.replace(/\S{900,}/g, (run) => run.match(/.{1,76}/g)!.join(" "));
}

// The JMAP address properties and the header each one is written to.
const ADDRESS_FIELDS = [
  ["from", "From"],
  ["sender", "Sender"],
  ["to", "To"],
  ["cc", "Cc"],
  ["bcc", "Bcc"],
  ["replyTo", "Reply-To"],
] as const;

interface CheckedAddress {
  name: string;
  address: string;
  /** False for a recipient still being typed (see isDraftText), which names no mailbox. */
  mailbox: boolean;
}

/**
 * A recipient still being typed into a draft: text without an "@" (`bob`,
 * `Bob Smith`), or text whose only "@" is its first or last character and
 * that holds no white space (`jane@`, `@corp.example`). Neither has both a
 * local part and a domain, so it names no mailbox.
 */
export function isDraftText(address: string): boolean {
  const at = address.indexOf("@");
  if (at < 0) return true;
  return at === address.lastIndexOf("@") && (at === 0 || at === address.length - 1) && !/\s/u.test(address);
}

// What draft text may not contain to stay text: everything address syntax
// gives meaning to (angle brackets, quotes, escapes, the colon and semicolon
// of a group, the comma of a list, comments, domain literals) and line breaks.
const NOT_DRAFT_TEXT = /[<>"\\:;,()[\]\u0000-\u001f\u007f-\u009f\u2028\u2029\ufffd]/u;

function refusedAddress(property: string, address: string): JmapError {
  return new JmapError("invalidProperties", `${property}: ${JSON.stringify(address)} is not one plain email address`, {
    properties: [property],
  });
}

/**
 * One address property, checked before anything reaches MimeNode. A
 * recipient still being typed (isDraftText) is written as text, provided it
 * holds nothing in NOT_DRAFT_TEXT, and a submission refuses it later. Any
 * other entry must be one plain address (isPlainAddress). An entry without an
 * email is left out. Anything else refuses the create with invalidProperties
 * naming the property and the address as given.
 */
function checkedAddresses(property: string, list: unknown): CheckedAddress[] {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new JmapError("invalidProperties", `${property} must be a list of addresses`, { properties: [property] });
  const out: CheckedAddress[] = [];
  for (const entry of list as (JmapAddress | null)[]) {
    const email = entry?.email;
    if (email == null || email === "") continue;
    if (typeof email !== "string") throw refusedAddress(property, String(email));
    const address = email.trim();
    if (!address) continue;
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    if (isDraftText(address)) {
      if (NOT_DRAFT_TEXT.test(address)) throw refusedAddress(property, email);
      out.push({ name, address, mailbox: false });
      continue;
    }
    if (!isPlainAddress(address)) throw refusedAddress(property, email);
    out.push({ name, address, mailbox: true });
  }
  return out;
}

/** A recipient still being typed (`bob`, `Bob Smith`, `jane@`): see draftAddressHeader. */
function isDraftEntry(a: CheckedAddress): boolean {
  return !a.mailbox;
}

/** The MimeNode internals draftAddressHeader formats mailboxes and names with. */
interface AddressFormatter {
  _convertAddresses(addresses: { name: string; address: string }[]): string;
  _encodeAddressName(name: string): string;
}

/**
 * One folded address header line ("To: ...\r\n") for a list that holds draft
 * text. nodemailer 7 and later rewrite a local part that is neither a dot-atom
 * nor a quoted-string as a quoted-string: `@corp.example` goes out as
 * `<""@corp.example>`, a mailbox, which verifyAddressHeaders rightly refuses,
 * and `Bob Smith` as `<"Bob Smith">`. They also drop a prepared value for an
 * address header. So the line is written here and put in front of the built
 * header block. Each mailbox is still formatted by MimeNode itself (domain
 * lower-cased and punycoded, name encoded); draft text is written as given (in
 * angle brackets when it holds a space), which NOT_DRAFT_TEXT has already
 * limited to characters with no address syntax, and the read-back checks the
 * result like any other address header.
 */
function draftAddressHeader(node: unknown, header: string, list: CheckedAddress[]): string {
  const fmt = node as AddressFormatter;
  const value = list
    .map((a) => {
      if (!isDraftEntry(a)) return fmt._convertAddresses([{ name: a.name, address: a.address }]);
      if (a.name) return `${fmt._encodeAddressName(a.name)} <${a.address}>`;
      return /\s/u.test(a.address) ? `<${a.address}>` : a.address;
    })
    .join(", ");
  return `${mimeFuncs.foldLines(`${header}: ${value}`)}\r\n`;
}

/** The same mailbox: the local part exactly, the domain without regard to case, IDN form or the dot of the DNS root. */
export function sameMailbox(a: string, b: string): boolean {
  const split = (s: string): [string, string] => {
    const at = s.lastIndexOf("@");
    return [s.slice(0, at), s.slice(at + 1)];
  };
  const domain = (d: string) => (domainToASCII(d.toLowerCase()) || d.toLowerCase()).replace(/\.$/, "");
  const [la, da] = split(a);
  const [lb, db] = split(b);
  return la === lb && domain(da) === domain(db);
}

/**
 * Reads each address header of the built message back with the strict parser
 * and refuses the create unless it has one entry per entry given, in order:
 * each address read back as exactly that mailbox, each recipient still being
 * typed read back as no mailbox at all (text with an "@" exactly as given,
 * text without one as no address or one without an "@"). MimeNode lower-cases
 * and punycodes the domain, and wraps text with a space in angle brackets;
 * any other difference, whatever the nodemailer version does, is refused.
 */
function verifyAddressHeaders(message: Buffer, given: Map<string, CheckedAddress[]>): void {
  const block = readHeaderBlock(message);
  if (!block) throw new JmapError("invalidProperties", "the message built from these properties has an unreadable header block");
  for (const [property, header] of ADDRESS_FIELDS) {
    const expected = given.get(property) ?? [];
    const read = block.filter((f) => f.name === header.toLowerCase()).flatMap((f) => parseAddressList(f.value));
    for (let i = 0; i < Math.max(expected.length, read.length); i++) {
      const want = expected[i];
      const got = read[i];
      const ok =
        want && got
          ? want.mailbox
            ? got.address !== null && sameMailbox(got.address, want.address)
            : want.address.includes("@")
              ? got.address === want.address && !isPlainAddress(got.address)
              : got.address === null || !got.address.includes("@")
          : false;
      if (!ok) throw refusedAddress(property, want?.address ?? got?.written ?? "");
    }
  }
}

/**
 * A MimeNode that never reads a file or fetches a URL. nodemailer fills a part
 * whose content is an object with `path` or `href` from that file or URL; the
 * flags are per node, so every node built here gets them.
 */
function newNode(contentType: string, hostname: string): MimeNode {
  return new MimeNode(contentType, { hostname, disableFileAccess: true, disableUrlAccess: true });
}

const invalid = (property: string, what: string) =>
  new JmapError("invalidProperties", `${property} ${what}`, { properties: [property] });

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

function checkOptionalString(property: string, x: unknown): void {
  if (x != null && typeof x !== "string") throw invalid(property, "must be a string");
}

function checkStringList(property: string, x: unknown): void {
  if (x == null) return;
  if (!Array.isArray(x) || x.some((v) => typeof v !== "string")) throw invalid(property, "must be a list of strings");
}

function checkPart(property: string, part: unknown): void {
  if (!isObject(part)) throw invalid(property, "must hold body part objects");
  for (const key of ["type", "partId", "blobId", "name", "disposition", "cid", "charset"]) {
    if (part[key] != null && typeof part[key] !== "string") throw invalid(property, `has a part whose ${key} is not a string`);
  }
  if (part.subParts == null) return;
  if (!Array.isArray(part.subParts)) throw invalid(property, "has a part whose subParts is not a list");
  for (const child of part.subParts) checkPart(property, child);
}

function checkPartList(property: string, x: unknown): void {
  if (x == null) return;
  if (!Array.isArray(x)) throw invalid(property, "must be a list of body parts");
  for (const part of x) checkPart(property, part);
}

/**
 * Checks the type of every property buildRfc822 reads, before any of it
 * reaches MimeNode. nodemailer takes objects in places where JMAP has
 * strings: an object as a part's content is read from a file or URL, and an
 * object as a header value can write raw header lines. The address
 * properties are checked by checkedAddresses.
 */
export function checkEmailCreate(create: unknown): asserts create is JmapEmailCreate {
  if (!isObject(create)) throw new JmapError("invalidProperties", "an Email create must be an object");
  if (create.bodyStructure != null) checkPart("bodyStructure", create.bodyStructure);
  checkPartList("textBody", create.textBody);
  checkPartList("htmlBody", create.htmlBody);
  checkPartList("attachments", create.attachments);
  if (create.bodyValues != null) {
    if (!isObject(create.bodyValues)) throw invalid("bodyValues", "must be an object");
    for (const value of Object.values(create.bodyValues)) {
      if (!isObject(value) || typeof value.value !== "string") throw invalid("bodyValues", "must map each partId to a value that is a string");
    }
  }
  checkOptionalString("subject", create.subject);
  checkOptionalString("sentAt", create.sentAt);
  if (typeof create.sentAt === "string" && Number.isNaN(Date.parse(create.sentAt))) {
    throw invalid("sentAt", "is not a valid date");
  }
  checkStringList("messageId", create.messageId);
  checkStringList("inReplyTo", create.inReplyTo);
  checkStringList("references", create.references);
  if (create.headers != null) {
    if (!Array.isArray(create.headers) || create.headers.some((h) => !isObject(h) || typeof h.name !== "string" || typeof h.value !== "string")) {
      throw invalid("headers", "must be a list of name and value strings");
    }
    for (const h of create.headers as { name: string; value: string }[]) {
      const name = h.name.trim();
      if (name && !HEADER_NAME.test(name)) {
        throw invalid("headers", "must use valid header field names");
      }
    }
  }
}

/** Body text with CRLF line endings: RFC 5322 has no others, and some IMAP servers refuse an APPEND with a bare LF. */
function withCrlf(text: string): string {
  return text.replace(/\r\n|\r|\n/g, "\r\n");
}

const ENCODING = "Content-Transfer-Encoding";

/** Adds a part to a multipart. One with 8bit content has to say so itself (RFC 2045 §6.4). */
function addPart(multipart: MimeNode, part: MimeNode): void {
  multipart.appendChild(part);
  if (part.getHeader(ENCODING) === "8bit") multipart.setHeader(ENCODING, "8bit");
}

// Walk a bodyStructure tree into a nodemailer MimeNode. Multipart parts
// (type starting with "multipart/") get child nodes; leaves are filled from
// either bodyValues[partId] (text/* parts) or getBlob(blobId) (attachments).
function nodeFromBodyStructure(
  part: BodyStructurePart,
  bodyValues: Record<string, BodyValue> | null,
  getBlob: BlobLookup,
  hostname: string,
): MimeNode {
  const type = part.type ?? "text/plain";
  if (type.toLowerCase().startsWith("multipart/")) {
    const node = newNode(type, hostname);
    for (const child of part.subParts ?? []) {
      addPart(node, nodeFromBodyStructure(child, bodyValues, getBlob, hostname));
    }
    return node;
  }
  // Leaf part: either text content via bodyValues, or a blob attachment.
  if (part.partId && part.blobId) {
    throw invalid("bodyStructure", "a body part cannot specify both partId and blobId");
  }
  const value = part.partId ? bodyValues?.[part.partId]?.value : undefined;
  const blob = value === undefined && part.blobId ? getBlob(part.blobId) : null;
  // An attached email. One that can't go out as lines of text is a file, with
  // a name that still says what it is.
  const isEmail = type.toLowerCase().startsWith("message/");
  const email = blob && isEmail ? asMessagePart(blob.body) : null;
  const isEmailFile = blob !== null && isEmail && !email;
  let name = part.name;
  if (isEmailFile && !/\.eml$/i.test(name ?? "")) name = `${name || "message"}.eml`;
  const headers: Record<string, string> = {};
  if (part.disposition || name) {
    const disp = part.disposition ?? (isEmailFile ? "attachment" : "inline");
    // nodemailer reads the header again and writes the name as it has to be.
    const filename = name ? `; filename="${name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/[\\"]/g, "\\$&")}"` : "";
    headers["Content-Disposition"] = `${disp}${filename}`;
  }
  if (part.cid) headers["Content-ID"] = `<${part.cid}>`;
  let contentType = isEmailFile ? "application/octet-stream" : type;
  if (type.toLowerCase().startsWith("text/")) {
    // A file is labelled UTF-8 only when it is: the label of a file in another
    // charset would turn its umlauts into broken characters.
    const charset = part.charset ?? (blob && !isUtf8(blob.body) ? null : "utf-8");
    if (charset) contentType = `${type}; charset=${charset}`;
  }
  const node = newNode(contentType, hostname);
  for (const [k, v] of Object.entries(headers)) node.setHeader(k, v);

  if (value !== undefined) {
    // Only text: nodemailer reads an object with a path or href from that file or URL.
    if (typeof value !== "string") throw invalid("bodyValues", "must map each partId to a value that is a string");
    node.setContent(withCrlf(value));
  } else if (part.blobId) {
    // An empty part would go out as a blank file or a broken inline image;
    // refuse the message instead.
    if (!blob) throw new MissingBlobError(part.blobId);
    // Base64 keeps every byte of a file; nodemailer writes a text file as
    // quoted-printable, which leaves its line endings to the mail servers.
    if (!email) node.setHeader(ENCODING, "base64");
    else if (email.has8bit) node.setHeader(ENCODING, "8bit");
    node.setContent(email?.body ?? blob.body);
  } else {
    throw invalid("bodyValues", part.partId ? `missing value for ${part.partId}` : "a body part needs a partId or blobId");
  }
  return node;
}

export class MissingBlobError extends Error {
  constructor(readonly blobId: string) {
    super(`blob ${blobId} not found`);
  }
}

// RFC 8621 §4.6: inline parts with a cid sit next to the HTML they are
// referenced from in a multipart/related; everything else, and inline parts
// without HTML to show them, goes into a multipart/mixed around that.
function wrapAttachments(
  body: MimeNode,
  attachments: BodyStructurePart[],
  hasHtml: boolean,
  getBlob: BlobLookup,
  hostname: string,
  values: Record<string, BodyValue> | null,
): MimeNode {
  const related = hasHtml ? attachments.filter((a) => a.cid && a.disposition === "inline") : [];
  const mixed = attachments.filter((a) => !related.includes(a));
  let root = body;
  for (const [type, parts] of [["multipart/related", related], ["multipart/mixed", mixed]] as const) {
    if (!parts.length) continue;
    const wrapper = newNode(type, hostname);
    addPart(wrapper, root);
    for (const p of parts) {
      addPart(wrapper, nodeFromBodyStructure({ ...p, disposition: p.disposition ?? "attachment" }, values, getBlob, hostname));
    }
    root = wrapper;
  }
  return root;
}

export interface BlobLookup {
  // Returns the bytes for a blobId, or null if missing. The lookup is
  // synchronous for buildRfc822's MimeNode walk; callers load the referenced
  // blobs up front (some need an IMAP fetch) and answer from those.
  (blobId: string): { body: Buffer; ctype: string } | null;
}

export async function buildRfc822(
  create: JmapEmailCreate,
  hostname: string,
  getBlob: BlobLookup = () => null,
  keepBcc = false,
): Promise<Buffer> {
  // Every property is checked before MimeNode sees any of it.
  checkEmailCreate(create);
  const addresses = new Map<string, CheckedAddress[]>();
  for (const [property] of ADDRESS_FIELDS) addresses.set(property, checkedAddresses(property, create[property]));

  // Choose a root structure based on the inputs we got. Prefer `bodyStructure`
  // (RFC 8621 §4.5.1 form 1) when present — it's the canonical source of
  // truth and drives multipart/alternative + attachments. Otherwise fall back
  // to the simpler textBody/htmlBody form.
  let root: MimeNode;
  if (create.bodyStructure) {
    root = nodeFromBodyStructure(create.bodyStructure, create.bodyValues ?? null, getBlob, hostname);
  } else {
    const values = create.bodyValues ?? null;
    const body = (parts: BodyStructurePart[], fallbackType: string, property: string) => {
      const nodes = parts.map((p) => {
        const type = p.type || fallbackType;
        if (type.toLowerCase().startsWith("multipart/")) {
          throw invalid(property, "cannot contain a multipart part");
        }
        return nodeFromBodyStructure({ ...p, type }, values, getBlob, hostname);
      });
      if (nodes.length <= 1) return nodes[0];
      const mixed = newNode("multipart/mixed", hostname);
      for (const n of nodes) addPart(mixed, n);
      return mixed;
    };
    const text = body(create.textBody ?? [], "text/plain", "textBody");
    const html = body(create.htmlBody ?? [], "text/html", "htmlBody");
    if (text && html) {
      root = newNode("multipart/alternative", hostname);
      addPart(root, text);
      addPart(root, html);
    } else {
      root = html ?? text ?? newNode("text/plain; charset=utf-8", hostname);
      if (!html && !text) root.setContent("");
    }
    root = wrapAttachments(root, create.attachments ?? [], !!html, getBlob, hostname, values);
  }

  root.keepBcc = keepBcc;

  // Address objects, not "name <address>" strings: MimeNode then writes the
  // checked address (domain lower-cased and punycoded), or the text of a
  // recipient still being typed as it is (in angle brackets when it holds a
  // space), and encodes the name, without parsing anything again. (The type
  // package declares strings only; MimeNode takes {name, address} objects for
  // address headers.)
  // A list holding draft text is written after the build instead (see
  // draftAddressHeader): nodemailer 7 and later rewrite such text as a
  // mailbox or a quoted string, and refuse a prepared value for an address
  // header.
  const draftHeaders: string[] = [];
  for (const [property, header] of ADDRESS_FIELDS) {
    const list = addresses.get(property)!;
    if (!list.length) continue;
    if (list.some(isDraftEntry)) draftHeaders.push(draftAddressHeader(root, header, list));
    else root.setHeader(header, list.map((a) => ({ name: a.name, address: a.address })) as unknown as string[]);
  }
  if (create.subject) root.setHeader("Subject", create.subject);

  const date = create.sentAt ? new Date(create.sentAt) : new Date();
  root.setHeader("Date", date.toUTCString().replace(/GMT/, "+0000"));

  if (create.messageId && create.messageId[0]) {
    root.setHeader("Message-ID", `<${create.messageId[0]}>`);
  }
  if (create.inReplyTo && create.inReplyTo.length) {
    root.setHeader("In-Reply-To", create.inReplyTo.map((id) => `<${id}>`).join(" "));
  }
  if (create.references && create.references.length) {
    root.setHeader("References", create.references.map((id) => `<${id}>`).join(" "));
  }

  // Verbatim headers (e.g. List-* additions). Skip headers we already set
  // so the explicit JMAP fields win. A name given twice is written twice.
  for (const h of create.headers ?? []) {
    const name = h?.name?.trim() ?? "";
    if (!name || isReservedHeader(name)) continue;
    const value = foldLongRuns(h.value ?? "");
    // MimeNode also encodes ASCII text that holds a quote. Plain ASCII on one
    // line goes out as it is; anything else is left to MimeNode's encoding.
    // (The type package declares strings only.)
    root.addHeader(name, (/^[\t\x20-\x7e]+$/.test(value) ? { prepared: true, foldLines: true, value } : value) as string);
  }

  // MimeNode drops Bcc from the output by default. Keep it: the stored draft
  // is what EmailSubmission/set derives the envelope from when the client
  // sends none, and without the header Bcc recipients were silently never
  // sent to. Submission strips it again before handing the message to SMTP.
  root.keepBcc = true;

  const message = await new Promise<Buffer>((resolve, reject) => {
    root.build((err: Error | null, message: Buffer) => {
      if (err) reject(err);
      else resolve(message);
    });
  });
  const full = draftHeaders.length ? Buffer.concat([Buffer.from(draftHeaders.join("")), message]) : message;
  verifyAddressHeaders(full, addresses);
  return full;
}
