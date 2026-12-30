import type { FetchMessageObject, ImapFlow } from "imapflow";
import { decode as decodeQuotedPrintable } from "libqp";
import { selectBodies, structureToBodyParts, type EmailBodyPart } from "../mapping/structure.js";
import { flagsToKeywords } from "../mapping/flags.js";
import { encodeBlobId, encodeEmailId, encodeMailboxId } from "../mapping/ids.js";
import { asAddresses, asDate, asRaw, asText, parseHeaderBlock, asMessageIds, computeThreadIdFromHeaders, type ParsedHeader } from "./headers.js";
import { imapErrorDetails } from "./client.js";
import { fetchByUid } from "./uids.js";
import type { AccountRow, MailboxRow, Store, EmailCacheUpsert } from "../state/store.js";
import { log } from "../util/log.js";

// The header fields threading and the default Email/get property set need:
// References for threadId + `references`, In-Reply-To / Message-ID as backup.
// Everything else in the header block (Received chains, ARC/DKIM signatures —
// often 5-20 KB per message) is dead weight unless the client asked for a
// `header:*` projection, so we only pull the full block on demand.
export const THREAD_HEADER_FIELDS = ["message-id", "in-reply-to", "references"];

function metaQuery(fullHeaders: boolean) {
  return {
    uid: true as const,
    flags: true as const,
    size: true as const,
    internalDate: true as const,
    envelope: true as const,
    bodyStructure: true as const,
    headers: fullHeaders ? (true as const) : THREAD_HEADER_FIELDS,
  };
}

export interface JmapEmail {
  id: string;
  blobId: string;
  threadId: string;
  mailboxIds: Record<string, true>;
  keywords: Record<string, true>;
  size: number;
  receivedAt: string;
  messageId: string[] | null;
  inReplyTo: string[] | null;
  references: string[] | null;
  sender: { name: string | null; email: string }[] | null;
  from: { name: string | null; email: string }[] | null;
  to: { name: string | null; email: string }[] | null;
  cc: { name: string | null; email: string }[] | null;
  bcc: { name: string | null; email: string }[] | null;
  replyTo: { name: string | null; email: string }[] | null;
  subject: string | null;
  sentAt: string | null;
  hasAttachment: boolean;
  preview: string;
  bodyStructure: ReturnType<typeof structureToBodyParts>;
  textBody: ReturnType<typeof selectBodies>["textBody"];
  htmlBody: ReturnType<typeof selectBodies>["htmlBody"];
  attachments: ReturnType<typeof selectBodies>["attachments"];
  bodyValues: Record<string, { value: string; isEncodingProblem: boolean; isTruncated: boolean }>;
  // The parsed RFC 5322 header block. Internal-only; Email/get strips this
  // before serialising and the JMAP client never sees it.
  _headers: ParsedHeader[];
}

export interface BodyFetchOpts {
  fetchTextBodyValues?: boolean;
  fetchHTMLBodyValues?: boolean;
  fetchAllBodyValues?: boolean;
  maxBodyValueBytes?: number;
  // When false, skip the per-batch preview FETCH. Email/get callers that
  // don't request `preview` in `properties` set this to avoid an extra IMAP
  // round trip on every page of a folder list. Defaults to true (legacy
  // behaviour) for callers that don't pass `properties`.
  wantsPreview?: boolean;
  // True when the client requested a `header:*` projection, which needs the
  // complete header block rather than the threading subset.
  needsFullHeaders?: boolean;
}

function truncateUtf8(text: string, maxBytes: number): { value: string; isTruncated: boolean } {
  if (!Number.isFinite(maxBytes)) return { value: text, isTruncated: false };
  const utf8 = Buffer.from(text, "utf8");
  if (utf8.length <= maxBytes) return { value: text, isTruncated: false };
  let end = Math.max(0, maxBytes);
  while (end > 0 && (utf8[end]! & 0xc0) === 0x80) end--;
  return { value: utf8.subarray(0, end).toString("utf8"), isTruncated: true };
}

function decodePartText(buf: Buffer, charset: string | null): string {
  const cs = (charset ?? "utf-8").toLowerCase();
  try {
    return new TextDecoder(cs, { fatal: false }).decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

// IMAP `BODY[partId]` returns the raw bytes - still in their Content-Transfer
// -Encoding (typically quoted-printable or base64 for text parts). imapflow's
// `download()` decodes that for us, but `fetch({bodyParts})` does not, so we
// must reverse the CTE ourselves before applying the charset.
function decodeTransferEncoding(buf: Buffer, encoding: string | null): Buffer {
  const enc = (encoding ?? "").toLowerCase();
  if (enc === "quoted-printable") {
    try {
      return decodeQuotedPrintable(buf.toString("binary"));
    } catch {
      return buf;
    }
  }
  if (enc === "base64") {
    try {
      // Strip CR/LF so partial-line base64 still decodes cleanly.
      return Buffer.from(buf.toString("binary").replace(/[\r\n]/g, ""), "base64");
    } catch {
      return buf;
    }
  }
  // 7bit, 8bit, binary, or unspecified: no transform.
  return buf;
}

/** Every tag replaced by a space. Looks no further than the last ">", so that unclosed tags take no time. */
function withoutTags(html: string): string {
  const end = html.lastIndexOf(">") + 1;
  return html.slice(0, end).replace(/<[^>]+>/g, " ") + html.slice(end);
}

function htmlToPlain(html: string): string {
  const marked = html
    .replace(/<style[\s\S]*?(?:<\/style>|$)/gi, " ")
    .replace(/<script[\s\S]*?(?:<\/script>|$)/gi, " ")
    .replace(/<\/(p|div|br|h[1-6]|li|tr)>/gi, "\n");
  return withoutTags(marked)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[\t ]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function addr(list: { name?: string | null; address?: string | null }[] | null | undefined) {
  if (!list || list.length === 0) return null;
  return list
    .filter((a) => a.address)
    .map((a) => ({ name: a.name?.trim() || null, email: a.address! }));
}

// Bytes of body text to fetch for the preview snippet. JMAP previews cap at
// 256 chars; pulling a few KB tolerates multi-byte charsets, quoted-printable
// expansion, and HTML markup overhead before the htmlToPlain step.
const PREVIEW_FETCH_BYTES = 4096;

export function buildPreview(text: string, isHtml: boolean): string {
  const plain = isHtml ? htmlToPlain(text) : text;
  return plain.replace(/\s+/g, " ").trim().slice(0, 256);
}

// Envelope as imapflow parses it. When rehydrated from the cache the Date
// fields come back as ISO strings — every consumer feeds them to `new Date()`,
// which accepts both.
interface EnvelopeLike {
  date?: Date | string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  sender?: { name?: string | null; address?: string | null }[];
  from?: { name?: string | null; address?: string | null }[];
  to?: { name?: string | null; address?: string | null }[];
  cc?: { name?: string | null; address?: string | null }[];
  bcc?: { name?: string | null; address?: string | null }[];
  replyTo?: { name?: string | null; address?: string | null }[];
}

// The immutable per-message facts, either fresh off a FETCH or rehydrated
// from the email_cache table. `flags` is null until fetched — it's the one
// mutable attribute and is never served from the cache.
interface RawMeta {
  uid: number;
  flags: Set<string> | null;
  size: number;
  internaldate: number;
  envelope: EnvelopeLike | null;
  bodystructure: unknown;
  headersRaw: Buffer;
  headersFull: boolean;
  preview: string | null;
  fromCache: boolean;
}

interface ProcessedMeta {
  raw: RawMeta;
  emailId: string;
  blobId: string;
  threadId: string;
  root: EmailBodyPart;
  sel: ReturnType<typeof selectBodies>;
  headers: ParsedHeader[];
}

// The instants a JMAP UTCDate (RFC 3339) can write: years 0000 to 9999.
const MIN_DATE_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_DATE_MS = Date.parse("9999-12-31T23:59:59.999Z");

/**
 * Milliseconds since the epoch of a date as imapflow, mailparser or the cache
 * hands it over: a Date, a string (imapflow passes an ENVELOPE date it cannot
 * parse through as the raw string) or a number. Null when it is not a date a
 * JMAP UTCDate can carry, so the caller never calls toISOString on it.
 */
export function dateMs(v: unknown): number | null {
  if (!(v instanceof Date) && typeof v !== "string" && typeof v !== "number") return null;
  if (v === "") return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) && ms >= MIN_DATE_MS && ms <= MAX_DATE_MS ? ms : null;
}

/** dateMs as a UTCDate string, or null. */
export function isoDate(v: unknown): string | null {
  const ms = dateMs(v);
  return ms === null ? null : new Date(ms).toISOString();
}

// A message that can't be mapped is left out of the batch, so the caller
// reports it as notFound and every other message is still returned. The log
// names the message, not its content.
function logUnmappable(mailbox: MailboxRow, uid: number, e: unknown): void {
  log.warn(
    { mailboxId: mailbox.id, uid, err: e instanceof Error ? e.name : typeof e },
    "message could not be mapped, reported as notFound",
  );
}

function headersToBuffer(headers: FetchMessageObject["headers"]): Buffer {
  if (Buffer.isBuffer(headers)) return headers;
  if (typeof headers === "string") return Buffer.from(headers, "utf8");
  return Buffer.alloc(0);
}

function rawFromFetch(msg: FetchMessageObject, headersFull: boolean): RawMeta {
  return {
    uid: msg.uid!,
    flags: new Set(msg.flags ?? []),
    size: msg.size ?? 0,
    // receivedAt can't be null in JMAP: an INTERNALDATE that is missing or
    // can't be read is taken as now.
    internaldate: dateMs(msg.internalDate) ?? Date.now(),
    envelope: (msg.envelope as EnvelopeLike | undefined) ?? null,
    bodystructure: msg.bodyStructure ?? null,
    headersRaw: headersToBuffer(msg.headers),
    headersFull,
    preview: null,
    fromCache: false,
  };
}

// What is read of a message whose envelope or structure could not be: these
// fields whole, and the people named in the first bytes of its header.
const PLAIN_FIELDS = [...THREAD_HEADER_FIELDS, "date", "subject", "content-type", "content-transfer-encoding"];
const PLAIN_HEADER_BYTES = 64 * 1024;

/**
 * The messages the server has but imapflow could not read whole: an envelope
 * with too many addresses, parts nested too deep, an answer that breaks the
 * grammar. They are listed with what their header says, as a message of one
 * part.
 */
async function fetchPlainly(client: ImapFlow, uids: number[], readWhole: (uids: number[]) => Promise<number[]>): Promise<RawMeta[]> {
  let found: FetchMessageObject[] = [];
  for await (const m of fetchByUid(client, uids, { uid: true, flags: true, size: true, internalDate: true, headers: PLAIN_FIELDS })) {
    if (m.uid != null && m.headers) found.push(m);
  }
  // The rest were deleted, or this connection doesn't know them yet. One it
  // learned of just now can be read like any other.
  if (!found.length) return [];
  const unread = new Set(await readWhole(found.map((m) => m.uid)));
  found = found.filter((m) => unread.has(m.uid));
  if (!found.length) return [];
  const people = new Map<number, ParsedHeader[]>();
  const start = { uid: true, bodyParts: [{ key: "HEADER", start: 0, maxLength: PLAIN_HEADER_BYTES }] };
  for await (const m of fetchByUid(client, found.map((m) => m.uid), start)) {
    // imapflow hands the start of the header on as the headers.
    const read = headersToBuffer(m.headers);
    const fields = parseHeaderBlock(read);
    // A field that was cut off says something else than the whole.
    if (read.length >= PLAIN_HEADER_BYTES) fields.pop();
    if (m.uid != null) people.set(m.uid, fields);
  }
  return found.map((m) => {
    const headers = parseHeaderBlock(headersToBuffer(m.headers));
    const named = (field: string) => asAddresses(people.get(m.uid) ?? [], field)?.map((a) => ({ name: a.name, address: a.email })) ?? [];
    const type = asRaw(headers, "Content-Type") ?? "";
    const charset = /;\s*charset="?([\w.:+-]+)/i.exec(type)?.[1];
    return {
      ...rawFromFetch(m, false),
      envelope: {
        date: asDate(headers, "Date") ?? undefined,
        subject: asText(headers, "Subject") ?? undefined,
        messageId: asMessageIds(headers, "Message-ID")?.[0],
        inReplyTo: asMessageIds(headers, "In-Reply-To")?.[0],
        from: named("From"),
        sender: named("Sender"),
        replyTo: named("Reply-To"),
        to: named("To"),
        cc: named("Cc"),
      },
      bodystructure: {
        part: "1",
        type: /^\s*(text\/[\w.+-]+)/i.exec(type)?.[1] ?? "text/plain",
        parameters: charset ? { charset } : {},
        encoding: asText(headers, "Content-Transfer-Encoding"),
        size: m.size ?? 0,
      },
    };
  });
}

function processMeta(account: AccountRow, mailbox: MailboxRow, raw: RawMeta): ProcessedMeta {
  const emailId = encodeEmailId({
    accountIdx: account.id,
    mailboxIdx: mailbox.id,
    uidvalidity: mailbox.uidvalidity,
    uid: raw.uid,
  });
  const blobId = encodeBlobId(emailId);
  const root = structureToBodyParts(raw.bodystructure as never, (partId) =>
    partId ? encodeBlobId(emailId, partId) : blobId,
  );
  const sel = selectBodies(root);
  const headers = parseHeaderBlock(raw.headersRaw);
  const threadId =
    computeThreadIdFromHeaders(headers, raw.envelope?.messageId ?? null) ?? emailId;
  return { raw, emailId, blobId, threadId, root, sel, headers };
}

function assembleEmail(
  account: AccountRow,
  mailbox: MailboxRow,
  p: ProcessedMeta,
  preview: string,
  bodyValues: JmapEmail["bodyValues"],
): JmapEmail {
  const env = p.raw.envelope;
  const referencesIds = asMessageIds(p.headers, "References");
  return {
    id: p.emailId,
    blobId: p.blobId,
    threadId: p.threadId,
    mailboxIds: {
      [encodeMailboxId({ accountIdx: account.id, mailboxIdx: mailbox.id })]: true,
    },
    keywords: flagsToKeywords(Array.from(p.raw.flags ?? [])),
    size: p.raw.size,
    receivedAt: isoDate(p.raw.internaldate) ?? new Date(0).toISOString(),
    messageId: env?.messageId ? [stripBrackets(env.messageId)] : null,
    inReplyTo: env?.inReplyTo ? [stripBrackets(env.inReplyTo)] : null,
    references: referencesIds,
    sender: addr(env?.sender),
    from: addr(env?.from),
    to: addr(env?.to),
    cc: addr(env?.cc),
    bcc: addr(env?.bcc),
    replyTo: addr(env?.replyTo),
    subject: env?.subject ?? null,
    sentAt: isoDate(env?.date),
    hasAttachment: p.sel.hasAttachment,
    preview,
    bodyStructure: p.root,
    textBody: p.sel.textBody,
    htmlBody: p.sel.htmlBody,
    attachments: p.sel.attachments,
    bodyValues,
    _headers: p.headers,
  };
}

// Which body parts a message needs fetched to satisfy the bodyValues options.
function wantedBodyParts(sel: ReturnType<typeof selectBodies>, opts: BodyFetchOpts): Map<string, EmailBodyPart> {
  const wanted = new Map<string, EmailBodyPart>();
  const includeAll = opts.fetchAllBodyValues === true;
  if (opts.fetchTextBodyValues || includeAll) {
    for (const part of sel.textBody) if (part.partId) wanted.set(part.partId, part);
  }
  if (opts.fetchHTMLBodyValues || includeAll) {
    for (const part of sel.htmlBody) if (part.partId) wanted.set(part.partId, part);
  }
  if (includeAll) {
    for (const part of sel.attachments) {
      if (part.partId && part.type.startsWith("text/")) wanted.set(part.partId, part);
    }
  }
  return wanted;
}

// The most parts of one message whose text is read; a digest has a few hundred.
const MAX_TEXT_PARTS = 1000;
// What the parts of one FETCH may take on the command line, beside the UIDs
// (see uids.ts). Dovecot refuses a line over 64 kB, and hangs up after 20
// refused commands, which would leave the other messages without their text.
const MAX_PARTS_BYTES = 4000;

/** Part ids in portions that fit into one command each. */
function partPortions(partIds: string[]): string[][] {
  const portions: string[][] = [];
  let left = 0;
  for (const id of partIds) {
    const bytes = `BODY.PEEK[${id}] `.length;
    if (bytes > left) {
      portions.push([]);
      left = MAX_PARTS_BYTES;
    }
    portions.at(-1)!.push(id);
    left -= bytes;
  }
  return portions;
}

// Fetch bodyValues for many messages, batching one FETCH per distinct
// part-id set instead of one FETCH per message. Sibling messages in a thread
// almost always share the same MIME shape ("1" or "1.1"+"1.2"), so an open
// thread of N messages collapses to one or two round trips.
async function fetchBodyValuesBatched(
  client: ImapFlow,
  items: { uid: number; wanted: Map<string, EmailBodyPart> }[],
  opts: BodyFetchOpts,
): Promise<Map<number, JmapEmail["bodyValues"]>> {
  // RFC 8621 §4.1.2: 0 means no truncation; default to 256 KB when omitted.
  const cap =
    opts.maxBodyValueBytes === 0
      ? Infinity
      : (opts.maxBodyValueBytes ?? 256_000);
  const out = new Map<number, JmapEmail["bodyValues"]>();
  const groups = new Map<string, { partIds: string[]; members: typeof items }>();
  for (const item of items) {
    if (item.wanted.size === 0) {
      out.set(item.uid, {});
      continue;
    }
    const partIds = [...item.wanted.keys()].slice(0, MAX_TEXT_PARTS).sort();
    const key = partIds.join(",");
    let g = groups.get(key);
    if (!g) {
      g = { partIds, members: [] };
      groups.set(key, g);
    }
    g.members.push(item);
  }

  for (const g of groups.values()) {
    const byUid = new Map(g.members.map((m) => [m.uid, m]));
    const rawByUid = new Map<number, Map<string, Buffer>>();
    try {
      for (const bodyParts of partPortions(g.partIds)) {
        for await (const msg of fetchByUid(
          client,
          g.members.map((m) => m.uid),
          { uid: true, bodyParts },
        )) {
          if (msg.uid == null || !msg.bodyParts) continue;
          const read = rawByUid.get(msg.uid);
          if (read) for (const [id, raw] of msg.bodyParts) read.set(id, raw);
          else rawByUid.set(msg.uid, msg.bodyParts);
        }
      }
    } catch (e) {
      // Without a connection the mails would all be shown empty.
      if (client.usable === false) throw e;
      // fall through: members without raw parts get isEncodingProblem below
      log.warn({ uids: g.members.map((m) => m.uid), partIds: g.partIds, ...imapErrorDetails(e) }, "body part FETCH failed");
    }
    const asked = new Set(g.partIds);
    for (const m of g.members) {
      const bodyParts = rawByUid.get(m.uid);
      const values: JmapEmail["bodyValues"] = {};
      for (const [partId, part] of byUid.get(m.uid)!.wanted) {
        const raw = bodyParts?.get(partId);
        if (!raw) {
          const left = !asked.has(partId);
          values[partId] = { value: "", isEncodingProblem: !left, isTruncated: left };
          continue;
        }
        const decoded = decodeTransferEncoding(raw, part.encoding);
        const { value, isTruncated } = truncateUtf8(decodePartText(decoded, part.charset), cap);
        values[partId] = {
          value,
          isEncodingProblem: false,
          isTruncated,
        };
      }
      out.set(m.uid, values);
    }
  }
  return out;
}

// Fetch preview snippets for the given messages, batching one FETCH per
// distinct first-text-part id (typically one or two groups per page).
async function fetchPreviewsBatched(
  client: ImapFlow,
  targets: ProcessedMeta[],
): Promise<Map<number, string>> {
  interface PreviewTask {
    uid: number;
    partId: string;
    encoding: string | null;
    charset: string | null;
    isHtml: boolean;
  }
  const out = new Map<number, string>();
  const tasks: PreviewTask[] = [];
  for (const p of targets) {
    const text = p.sel.textBody.find((b) => b.partId);
    const html = p.sel.htmlBody.find((b) => b.partId);
    const part = text ?? html;
    if (!part?.partId) {
      // No previewable part at all: the empty preview is final, cacheable.
      out.set(p.raw.uid, "");
      continue;
    }
    tasks.push({
      uid: p.raw.uid,
      partId: part.partId,
      encoding: part.encoding,
      charset: part.charset,
      isHtml: !text,
    });
  }
  const byPartId = new Map<string, PreviewTask[]>();
  for (const t of tasks) {
    let arr = byPartId.get(t.partId);
    if (!arr) {
      arr = [];
      byPartId.set(t.partId, arr);
    }
    arr.push(t);
  }
  for (const [partId, group] of byPartId) {
    const taskByUid = new Map(group.map((t) => [t.uid, t]));
    try {
      for await (const m of fetchByUid(
        client,
        group.map((t) => t.uid),
        { uid: true, bodyParts: [{ key: partId, start: 0, maxLength: PREVIEW_FETCH_BYTES }] },
      )) {
        if (m.uid == null) continue;
        const buf = m.bodyParts?.get(partId);
        if (!buf) continue;
        const t = taskByUid.get(m.uid);
        if (!t) continue;
        const decoded = decodeTransferEncoding(buf, t.encoding);
        out.set(m.uid, buildPreview(decodePartText(decoded, t.charset), t.isHtml));
      }
    } catch (e) {
      // best-effort: leave preview empty (and uncached) for this group
      log.warn({ partId, uids: group.map((t) => t.uid), ...imapErrorDetails(e) }, "preview FETCH failed");
    }
  }
  return out;
}

// Bulk fetch: serve immutable metadata from the SQLite cache when a Store is
// supplied, FETCH only the cache misses (plus one cheap flags-only FETCH for
// the hits, since flags are mutable), then batch previews and bodyValues
// across the whole page. Returns a Map keyed by uid so callers can match
// notFound by id.
export async function fetchEmailsBatch(
  client: ImapFlow,
  account: AccountRow,
  mailbox: MailboxRow,
  uids: number[],
  bodyOpts: BodyFetchOpts = {},
  store?: Store,
): Promise<Map<number, JmapEmail>> {
  const out = new Map<number, JmapEmail>();
  if (uids.length === 0) return out;
  const needsFull = bodyOpts.needsFullHeaders === true;

  const cachedRows = store
    ? store.getEmailCacheRows(account.id, mailbox.id, mailbox.uidvalidity, uids)
    : new Map<number, never>();
  const raws = new Map<number, RawMeta>();
  const missing: number[] = [];
  for (const uid of uids) {
    const row = cachedRows.get(uid);
    if (
      row &&
      row.envelope !== null &&
      row.bodystructure !== null &&
      row.headers_raw !== null &&
      (!needsFull || row.headers_full === 1)
    ) {
      try {
        const envelope = JSON.parse(row.envelope) as EnvelopeLike | null;
        const bodystructure = JSON.parse(row.bodystructure);
        // Rows written before the guards above can hold the string "null".
        if (!envelope || !bodystructure) throw new Error("incomplete cache row");
        raws.set(uid, {
          uid,
          flags: null,
          size: row.size ?? 0,
          internaldate: row.internaldate,
          envelope,
          bodystructure,
          headersRaw: Buffer.isBuffer(row.headers_raw) ? row.headers_raw : Buffer.from(row.headers_raw),
          headersFull: row.headers_full === 1,
          preview: row.preview,
          fromCache: true,
        });
        continue;
      } catch {
        // corrupt cache row: fall through to a live fetch
      }
    }
    missing.push(uid);
  }

  /** Reads the messages into `raws`; the ones that are still missing. */
  const readWhole = async (wanted: number[]): Promise<number[]> => {
    for await (const m of fetchByUid(client, wanted, metaQuery(needsFull))) {
      // imapflow hands back every untagged FETCH that arrives during the
      // command, including the FLAGS-only ones a server pushes when another
      // session changes flags. Those carry no structure; keep the real answer.
      if (m.uid == null || !m.bodyStructure || !m.envelope) continue;
      try {
        raws.set(m.uid, rawFromFetch(m, needsFull));
      } catch (e) {
        logUnmappable(mailbox, m.uid, e);
      }
    }
    return wanted.filter((uid) => !raws.has(uid));
  };
  const unread = missing.length > 0 ? await readWhole(missing) : [];
  if (unread.length > 0) {
    for (const raw of await fetchPlainly(client, unread, readWhole)) {
      log.warn({ mailboxId: mailbox.id, uid: raw.uid, size: raw.size }, "message could not be read whole; listed with the start of its header");
      raws.set(raw.uid, raw);
    }
  }

  // Flags for cache-served messages: one flags-only FETCH for the whole set.
  const flagUids = uids.filter((uid) => raws.get(uid)?.flags === null);
  if (flagUids.length > 0) {
    for await (const m of fetchByUid(client, flagUids, { uid: true, flags: true })) {
      if (m.uid == null) continue;
      const r = raws.get(m.uid);
      if (r) r.flags = new Set(m.flags ?? []);
    }
  }

  const processed: ProcessedMeta[] = [];
  for (const uid of uids) {
    const r = raws.get(uid);
    // A cache hit whose flags FETCH returned nothing means the message was
    // expunged; drop it (and the stale row) so the caller reports notFound.
    if (!r || (r.fromCache && r.flags === null)) {
      if (r && store) store.deleteEmailCacheUids(account.id, mailbox.id, [uid]);
      continue;
    }
    try {
      processed.push(processMeta(account, mailbox, r));
    } catch (e) {
      logUnmappable(mailbox, uid, e);
    }
  }

  const wantsBodies =
    bodyOpts.fetchTextBodyValues === true ||
    bodyOpts.fetchHTMLBodyValues === true ||
    bodyOpts.fetchAllBodyValues === true;
  const wantsPreview = bodyOpts.wantsPreview !== false;

  let bodyValuesByUid = new Map<number, JmapEmail["bodyValues"]>();
  if (wantsBodies) {
    bodyValuesByUid = await fetchBodyValuesBatched(
      client,
      processed.map((p) => ({ uid: p.raw.uid, wanted: wantedBodyParts(p.sel, bodyOpts) })),
      bodyOpts,
    );
  }

  const previewByUid = new Map<number, string>();
  for (const p of processed) {
    if (p.raw.preview !== null) previewByUid.set(p.raw.uid, p.raw.preview);
  }
  if (wantsPreview) {
    if (wantsBodies) {
      // Derive previews from the body values we already have in hand.
      for (const p of processed) {
        if (previewByUid.has(p.raw.uid)) continue;
        const values = bodyValuesByUid.get(p.raw.uid) ?? {};
        let preview = "";
        const firstText = p.sel.textBody[0]?.partId;
        const textVal = firstText ? values[firstText] : undefined;
        const textBlocked = !!textVal && (textVal.isTruncated || textVal.isEncodingProblem);
        if (textVal && !textBlocked) preview = buildPreview(textVal.value, false);
        if (!preview && !textBlocked) {
          const firstHtml = p.sel.htmlBody[0]?.partId;
          const htmlVal = firstHtml ? values[firstHtml] : undefined;
          if (htmlVal && !htmlVal.isTruncated && !htmlVal.isEncodingProblem) {
            preview = buildPreview(htmlVal.value, true);
          }
        }
        if (preview) previewByUid.set(p.raw.uid, preview);
      }
    }
    const needPreview = processed.filter((p) => !previewByUid.has(p.raw.uid));
    if (needPreview.length > 0) {
      const fetched = await fetchPreviewsBatched(client, needPreview);
      for (const [uid, preview] of fetched) previewByUid.set(uid, preview);
    }
    // Persist previews computed for rows that were served from cache without
    // one; fresh rows get theirs in the upsert below.
    if (store) {
      for (const p of processed) {
        if (!p.raw.fromCache || p.raw.preview !== null) continue;
        const preview = previewByUid.get(p.raw.uid);
        if (preview !== undefined) store.setEmailCachePreview(account.id, mailbox.id, p.raw.uid, preview);
      }
    }
  }

  if (store) {
    const upserts: EmailCacheUpsert[] = [];
    for (const p of processed) {
      if (p.raw.fromCache) continue;
      upserts.push({
        accountId: account.id,
        mailboxId: mailbox.id,
        uidvalidity: mailbox.uidvalidity,
        uid: p.raw.uid,
        threadId: p.threadId,
        internaldate: p.raw.internaldate,
        size: p.raw.size,
        envelope: JSON.stringify(p.raw.envelope),
        bodystructure: JSON.stringify(p.raw.bodystructure),
        headersRaw: p.raw.headersRaw,
        headersFull: p.raw.headersFull,
        preview: previewByUid.get(p.raw.uid) ?? null,
      });
    }
    store.upsertEmailCacheRows(upserts);
  }

  for (const p of processed) {
    try {
      out.set(
        p.raw.uid,
        assembleEmail(
          account,
          mailbox,
          p,
          previewByUid.get(p.raw.uid) ?? "",
          bodyValuesByUid.get(p.raw.uid) ?? {},
        ),
      );
    } catch (e) {
      logUnmappable(mailbox, p.raw.uid, e);
    }
  }
  return out;
}

function stripBrackets(s: string): string {
  return s.replace(/^<|>$/g, "");
}
