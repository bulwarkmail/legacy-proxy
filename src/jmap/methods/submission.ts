import { randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import type { ImapFlow } from "imapflow";
import type { AccountRow, Store } from "../../state/store.js";
import type { AppConfig } from "../../util/config.js";
import { decodeEmailId } from "../../mapping/ids.js";
import { currentEmailId } from "../movedEmails.js";
import { hasImapCapability, isFolderOf, withMailbox } from "../../imap/client.js";
import { storedLogin } from "../../auth/storedLogin.js";
import type { ImapPool } from "../../imap/pool.js";
import { checkEnvelope, envelopeAddress, refuseMailFrom, refuseRecipients, submit, type SubmitResult } from "../../smtp/submit.js";
import { headerValues, isPlainAddress, parseAddressList, readHeaderBlock } from "../../mapping/buildMime.js";
import { JmapError, accountNotFound, cannotCalculateChanges, invalidArguments, notFound } from "../errors.js";
import { applyEmailUpdate, filesDraftInSent } from "./email.js";
import { recordFolderUpdates, refreshMailboxCounts } from "./mailbox.js";
import { allIdentities } from "./identity.js";
import { SIDE_RESPONSES, type MethodCall } from "../router.js";
import { changeEmailState, reportedEmailState, type EmailStateView } from "../emailState.js";
import { encodeEmailState } from "../../state/states.js";
import { log } from "../../util/log.js";
import { accountTurns } from "../../sieve/turns.js";

const submissionTurns = accountTurns();
const pendingCounters = new WeakMap<Store, Map<number, Set<string>>>();

function notePendingCounter(store: Store, accountId: number, kind: string): void {
  let byAccount = pendingCounters.get(store);
  if (!byAccount) pendingCounters.set(store, (byAccount = new Map()));
  let kinds = byAccount.get(accountId);
  if (!kinds) byAccount.set(accountId, (kinds = new Set()));
  kinds.add(kind);
}

function flushPendingCounters(store: Store, accountId: number): void {
  const byAccount = pendingCounters.get(store);
  const kinds = byAccount?.get(accountId);
  if (!kinds) return;
  for (const kind of [...kinds]) {
    try {
      store.bumpState(accountId, kind);
      kinds.delete(kind);
    } catch {
      // Still unavailable; try again on the next request.
    }
  }
  if (kinds.size === 0) byAccount!.delete(accountId);
}

interface SetError {
  type: string;
  description?: string;
  properties?: string[];
}

interface SubmissionCreate {
  identityId?: string;
  emailId?: string;
  envelope?: {
    mailFrom?: { email?: string; parameters?: Record<string, unknown> | null };
    rcptTo?: { email?: string; parameters?: Record<string, unknown> | null }[];
  } | null;
}

interface DeliveryStatus {
  smtpReply: string;
  delivered: "no" | "unknown";
  displayed: "unknown";
}

interface SubmissionResult {
  id: string;
  emailId: string;
  identityId: string;
  threadId: string | null;
  envelope: { mailFrom: { email: string }; rcptTo: { email: string }[] };
  sendAt: string;
  undoStatus: "final";
  deliveryStatus: Record<string, DeliveryStatus>;
  dsnBlobIds: string[];
  mdnBlobIds: string[];
}

// Per-account ring buffer of recent submissions so EmailSubmission/get can
// answer the common "I just sent something — show it back to me" pattern. We
// don't persist these (no SQLite table); the cache survives only as long as
// the process. Bounded to keep memory tame across long uptimes.
const MAX_PER_ACCOUNT = 256;
const submissionsByAccount = new Map<number, Map<string, SubmissionResult>>();

function rememberSubmission(accountId: number, sub: SubmissionResult): void {
  let bucket = submissionsByAccount.get(accountId);
  if (!bucket) {
    bucket = new Map();
    submissionsByAccount.set(accountId, bucket);
  }
  bucket.set(sub.id, sub);
  if (bucket.size > MAX_PER_ACCOUNT) {
    // Maps preserve insertion order; drop the oldest.
    const firstKey = bucket.keys().next().value;
    if (firstKey != null) bucket.delete(firstKey);
  }
}

function recallSubmission(accountId: number, id: string): SubmissionResult | undefined {
  return submissionsByAccount.get(accountId)?.get(id);
}

export interface EmailSubmissionSetArgs {
  accountId: string;
  ifInState?: string | null;
  create?: Record<string, SubmissionCreate> | null;
  update?: Record<string, Record<string, unknown>> | null;
  destroy?: string[] | null;
  onSuccessUpdateEmail?: Record<string, Record<string, unknown>> | null;
  onSuccessDestroyEmail?: string[] | null;
}

export interface EmailSubmissionSetResponse {
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, SubmissionResult> | null;
  notCreated: Record<string, SetError> | null;
  updated: Record<string, unknown | null> | null;
  notUpdated: Record<string, SetError> | null;
  destroyed: string[] | null;
  notDestroyed: Record<string, SetError> | null;
}

async function fetchRfc822(
  client: ImapFlow,
  emailId: string,
  store: Store,
  accountId: number,
): Promise<{ raw: Buffer; mailboxName: string }> {
  let parts;
  try {
    parts = decodeEmailId(currentEmailId(store, accountId, emailId));
  } catch {
    throw notFound();
  }
  if (parts.accountIdx !== accountId) throw notFound();
  const mbox = store
    .prep(`SELECT name FROM mailbox WHERE id = ? AND account_id = ?`)
    .get(parts.mailboxIdx, accountId) as { name: string } | undefined;
  if (!mbox) throw notFound();

  const raw = await withMailbox(client, mbox.name, async () => {
    if (!isFolderOf(client, parts.uidvalidity)) return null;
    const msg = await client.fetchOne(`${parts.uid}`, { uid: true, source: true }, { uid: true });
    if (!msg || !msg.source) return null;
    return msg.source;
  });
  if (!raw) throw notFound();
  return { raw, mailboxName: mbox.name };
}

// The Message-ID the recipients see. nodemailer's info.messageId is one it
// makes up itself; with a raw message it never reaches the wire.
export function messageIdOf(raw: Buffer): string | null {
  const text = raw.toString("binary");
  const end = text.search(/\r?\n\r?\n/);
  const head = end < 0 ? text : text.slice(0, end);
  const m = /^message-id:[ \t]*([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/im.exec(head);
  return m ? m[1]!.replace(/\s+/g, " ").trim() : null;
}

// RFC 8621 §7.5: the Bcc header must not reach the recipients. Drop every Bcc
// field (with its folded continuation lines) from the header block, read by
// the same reader that derives the envelope, leaving everything else
// byte-for-byte untouched. A message whose header block can't be read is
// refused before this (see emailSubmissionSet) and is returned unchanged.
export function stripBccHeader(raw: Buffer): Buffer {
  const fields = readHeaderBlock(raw);
  const bcc = (fields ?? []).filter((f) => f.name === "bcc");
  if (bcc.length === 0) return raw;
  const kept: Buffer[] = [];
  let pos = 0;
  for (const f of bcc) {
    kept.push(raw.subarray(pos, f.start));
    pos = f.end;
  }
  kept.push(raw.subarray(pos));
  return Buffer.concat(kept);
}

// Gmail keeps one message per Message-ID, and the copy its SMTP server files in
// Sent shares the draft's id, so it lands on the draft instead: one message
// that stays in Drafts, which Gmail will not let an IMAP client move out (#25).
// Sending under a fresh id, as Thunderbird does, gives Gmail a message of its
// own to file in Sent, and the draft can then simply be deleted.
export function withFreshMessageId(raw: Buffer): Buffer {
  const text = raw.toString("binary");
  const m = /\r?\n\r?\n/.exec(text);
  const headerEnd = m ? m.index : text.length;
  const head = text.slice(0, headerEnd);
  const old = /^message-id:[ \t]*([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/im.exec(head);
  if (!old) return raw;
  const domain = /@([^>\s]+)>?\s*$/.exec(old[1]!)?.[1] ?? "localhost";
  const replaced = `Message-ID: <${randomUUID()}@${domain}>`;
  return Buffer.from(
    head.slice(0, old.index) + replaced + head.slice(old.index + old[0].length) + text.slice(headerEnd),
    "binary",
  );
}

export { headerValues, isPlainAddress, parseAddressList };

/** Accept an envelope only when mail can go to and from all its addresses; each is trimmed, and named as given when refused. */
function checkedEnvelope(from: string, to: string[]): { from: string; to: string[] } {
  checkEnvelope(from, to);
  return { from: from.trim(), to: to.map((a) => a.trim()) };
}

async function resolveEnvelope(
  raw: Buffer,
  envelope: SubmissionCreate["envelope"],
): Promise<{ from: string; to: string[] }> {
  if (envelope != null) {
    // A client envelope is used whole (RFC 8621 §7.5): it needs both parts.
    const invalidEnvelope = (what: string) => new JmapError("invalidProperties", what, { properties: ["envelope"] });
    if (typeof envelope !== "object" || Array.isArray(envelope)) throw invalidEnvelope("envelope must be an object");
    const mailFrom = envelope.mailFrom;
    if (!mailFrom || typeof mailFrom !== "object" || typeof mailFrom.email !== "string") {
      throw invalidEnvelope("envelope.mailFrom must be an address with an email");
    }
    if (mailFrom.parameters != null && (typeof mailFrom.parameters !== "object" || Array.isArray(mailFrom.parameters))) {
      throw invalidEnvelope("envelope.mailFrom.parameters must be an object");
    }
    if (Object.keys(mailFrom.parameters ?? {}).some((k) => /^(holdfor|holduntil)$/i.test(k))) {
      throw invalidEnvelope("Delayed sending is unavailable on this account");
    }
    if (!Array.isArray(envelope.rcptTo)) throw invalidEnvelope("envelope.rcptTo must be a list of addresses");
    if (envelope.rcptTo.length === 0) throw new JmapError("noRecipients", "envelope.rcptTo is empty");
    return checkedEnvelope(
      mailFrom.email,
      envelope.rcptTo.map((r) => (typeof r?.email === "string" ? r.email : "")),
    );
  }
  // RFC 8621 §7.5: without an envelope, mailFrom is the address in the Sender
  // header field when there is one, otherwise the one in From; rcptTo is the
  // addresses in To, Cc and Bcc, each member of a group being a recipient.
  // More than one such field, or more than one address in it, is refused, as
  // the RFC advises. The headers are read here, not by a mail library, so
  // every address is taken as the message wrote it whatever library version
  // is installed.
  const entries = (name: string) => headerValues(raw, name).flatMap(parseAddressList);
  const source = headerValues(raw, "sender").some((v) => v.trim() !== "") ? "sender" : "from";
  const senders = entries(source);
  if (headerValues(raw, source).length > 1 || senders.length > 1) {
    throw new JmapError("invalidEmail", `the message names more than one ${source === "sender" ? "Sender" : "From"} address`);
  }
  const fromEntry = senders[0];
  if (fromEntry && fromEntry.address === null) refuseMailFrom(fromEntry.written);
  const fromAddr = fromEntry ? fromEntry.address : null;
  const recipients = ["to", "cc", "bcc"].flatMap(entries);
  // An entry that isn't one mailbox mail can go to is refused, named as the message wrote it.
  const invalid = recipients.filter((e) => e.address === null || envelopeAddress(e.address) === null);
  if (invalid.length > 0) refuseRecipients(invalid.map((e) => e.address ?? e.written));
  const to = recipients.map((e) => e.address!);
  if (!fromAddr) {
    throw new JmapError("invalidEmail", "could not derive envelope From");
  }
  if (to.length === 0) {
    throw new JmapError("noRecipients", "no recipients in envelope or headers");
  }
  return checkedEnvelope(fromAddr, to);
}

/** The same mailbox, matching local part and domain case-insensitively and across IDN forms. */
export function sameMailbox(a: string, b: string): boolean {
  return mailboxKey(a) === mailboxKey(b);
}

/** The same text for all ways to write one mailbox. */
export function mailboxKey(email: string): string {
  const lower = email.toLowerCase();
  const at = lower.lastIndexOf("@");
  const domain = lower.slice(at + 1);
  return `${lower.slice(0, at)}@${/^[a-z0-9.-]*$/.test(domain) ? domain : domainToASCII(domain) || domain}`;
}

/**
 * Bind identityId, MAIL FROM, and the message's From/Sender headers to the
 * authenticated account's identities. Returns the resolved identityId.
 */
export function verifySubmissionIdentity(
  raw: Buffer,
  mailFrom: string,
  requestedIdentityId: unknown,
  identities: { id: string; email: string }[],
): string {
  let selected: { id: string; email: string } | null = null;
  if (requestedIdentityId !== undefined && requestedIdentityId !== null) {
    if (typeof requestedIdentityId !== "string") {
      throw new JmapError("invalidProperties", "identityId must be a string", { properties: ["identityId"] });
    }
    selected = identities.find((i) => i.id === requestedIdentityId) ?? null;
    if (!selected) {
      throw new JmapError("invalidProperties", `unknown identityId: ${requestedIdentityId}`, {
        properties: ["identityId"],
      });
    }
  }

  const allowedMailboxes = selected ? [selected.email] : identities.map((i) => i.email);
  const accountMailboxes = identities.map((i) => i.email);
  const matchesAny = (addr: string, list: string[]) => list.some((m) => sameMailbox(addr, m));

  if (!matchesAny(mailFrom, allowedMailboxes)) {
    throw new JmapError(
      "forbiddenMailFrom",
      `the sender ${JSON.stringify(mailFrom)} is not permitted for this identity`,
      { mailFrom },
    );
  }

  const senderFields = headerValues(raw, "sender");
  const nonEmptySenderFields = senderFields.filter((v) => v.trim() !== "");
  const fromFields = headerValues(raw, "from");
  const fromEntries = fromFields.flatMap(parseAddressList);

  if (nonEmptySenderFields.length > 0) {
    const senderEntries = nonEmptySenderFields.flatMap(parseAddressList);
    if (senderFields.length > 1 || senderEntries.length !== 1) {
      throw new JmapError("invalidEmail", "the message must have one Sender address when Sender is set");
    }
    const senderAddr = senderEntries[0]!.address;
    if (!senderAddr || !isPlainAddress(senderAddr)) {
      throw new JmapError("forbiddenFrom", "the Sender header is not one plain email address");
    }
    if (!matchesAny(senderAddr, allowedMailboxes)) {
      throw new JmapError(
        "forbiddenFrom",
        `the Sender header ${JSON.stringify(senderAddr)} is not permitted for this identity`,
      );
    }
    if (fromFields.length !== 1 || fromEntries.length === 0 || fromEntries.some((e) => !e.address || !isPlainAddress(e.address))) {
      throw new JmapError("invalidEmail", "the message must have a valid From header");
    }
    if (!fromEntries.some((e) => matchesAny(e.address!, accountMailboxes))) {
      throw new JmapError("forbiddenFrom", "the From header does not match an identity of this account");
    }
  } else {
    if (fromFields.length !== 1 || fromEntries.length !== 1) {
      throw new JmapError("invalidEmail", "the message must have exactly one From address");
    }
    const fromAddr = fromEntries[0]!.address;
    if (!fromAddr || !isPlainAddress(fromAddr)) {
      throw new JmapError("forbiddenFrom", "the From header is not one plain email address");
    }
    if (!matchesAny(fromAddr, allowedMailboxes)) {
      throw new JmapError(
        "forbiddenFrom",
        `the From header ${JSON.stringify(fromAddr)} is not permitted for this identity`,
      );
    }
  }

  if (selected) return selected.id;
  return (identities.find((i) => sameMailbox(mailFrom, i.email)) ?? identities[0]!).id;
}

/**
 * RFC 8621 §7: what the SMTP server said to each recipient. A refused one was
 * not delivered, and no bounce tells the sender; for the others the server
 * has the message now, and what comes of it isn't known here.
 */
function deliveryStatusOf(rcptTo: string[], result: SubmitResult): Record<string, DeliveryStatus> {
  return Object.fromEntries(
    rcptTo.map((email): [string, DeliveryStatus] => {
      const refused = result.rejected.findIndex((r) => sameMailbox(r, email));
      return refused < 0
        ? [email, { smtpReply: result.response, delivered: "unknown", displayed: "unknown" }]
        : [email, { smtpReply: result.rejectedReplies[refused] ?? "", delivered: "no", displayed: "unknown" }];
    }),
  );
}

/** What the client wants done with a sent draft: the patch for Email/set, `{ mailboxIds: {} }` to delete it. Null for nothing. */
function afterSending(args: EmailSubmissionSetArgs, tempId: string): Record<string, unknown> | null {
  const isIt = (ref: string) => (ref.startsWith("#") ? ref.slice(1) : ref) === tempId;
  if ((args.onSuccessDestroyEmail ?? []).some(isIt)) return { mailboxIds: {} };
  return Object.entries(args.onSuccessUpdateEmail ?? {}).find(([ref]) => isIt(ref))?.[1] ?? null;
}

/** For a mail that went out: a fault of the database may not tell the client that it didn't. */
function quietly(write: () => void): void {
  try {
    write();
  } catch (e) {
    log.error({ err: (e as Error).message }, "submission: it couldn't be noted what is left to do for a mail");
  }
}

/** How long a sent draft is still looked for. */
const FINISH_MS = 7 * 24 * 60 * 60_000;
const FINISH_AGAIN_MS = 5_000;
const FINISH_AGAIN_MAX_MS = 60 * 60_000;

type Sending = ReturnType<Store["listSending"]>[number];

/**
 * Finishes what a proxy that was killed left half done: mail the server had
 * taken goes from Drafts to where the client wanted it. Whether the server took
 * one it hadn't confirmed can't be found out, so that stays where it is.
 * `notes` are from before this start. Answers with those to try again.
 */
async function finishSending(ctx: { store: Store; pool: ImapPool }, notes: Sending[]): Promise<Sending[]> {
  const { store, pool } = ctx;
  const left: Sending[] = [];
  for (const note of notes) {
    const { accountId, emailId, isTaken, after, at } = note;
    // Sent once more meanwhile: that send sees to it.
    if (!store.listSending().some((s) => s.accountId === accountId && s.emailId === emailId && s.at === at)) continue;
    const account = store.getAccountById(accountId);
    if (!account || !isTaken || Date.now() - at > FINISH_MS) {
      if (account && !isTaken) log.warn({ accountId, emailId }, "submission: the proxy ended while this mail was sent; it may have gone out, and its draft is where it was");
      store.dropSending(accountId, emailId);
      continue;
    }
    let mayCopy = false;
    const emailState = store.getState(accountId, "email");
    const mailboxState = store.getState(accountId, "mailbox");
    const filing: { folders?: number[]; move?: { from: string; to: string } } = {};
    try {
      await pool.withConnection(account, "interactive", async (client) => {
        // Without MOVE a move is a copy and then a delete: only once COPY has been attempted would another try add a copy.
        const touched = await applyEmailUpdate(emailId, after as Record<string, unknown>, { account, client, store }, {
          onMove: () => { if (!hasImapCapability(client, "MOVE")) mayCopy = true; },
          moved: (from, to) => { filing.move = { from, to }; },
        });
        filing.folders = touched;
        await refreshMailboxCounts(client, account, store, touched);
      });
      log.info({ accountId, emailId }, "submission: finished a mail that was sent before the proxy ended");
    } catch (e) {
      // For later, unless there is nothing left to do.
      if (!(e instanceof JmapError && e.type === "notFound")) {
        log.warn({ accountId, emailId, err: (e as Error).message }, "submission: a sent mail couldn't be moved from the drafts yet");
        if (mayCopy) store.dropSending(accountId, emailId);
        else left.push(note);
        continue;
      }
      log.info({ accountId, emailId, err: e.message }, "submission: a mail sent before the proxy ended is no longer in the drafts");
    }
    store.dropSending(accountId, emailId);
    // Do not reorder a move across concurrent edits or invent an id after a lost MOVE reply.
    if (filing.move && emailState === store.getState(accountId, "email")) {
      store.recordChanges(accountId, "email", { destroyed: [filing.move.from], created: [filing.move.to] });
    } else store.bumpState(accountId, "email");
    if (filing.folders && mailboxState === store.getState(accountId, "mailbox")) {
      recordFolderUpdates(store, accountId, filing.folders);
    } else store.bumpState(accountId, "mailbox");
  }
  return left;
}

/**
 * Does so now and again until all is done: after a restart of the whole
 * machine the mail server can be up later than the proxy. Answers with what
 * ends it.
 */
export function finishSendingInTime(ctx: { store: Store; pool: ImapPool }, notes: Sending[]): () => void {
  let timer: NodeJS.Timeout | undefined;
  let hasEnded = false;
  const run = async (pause: number): Promise<void> => {
    try {
      notes = await finishSending(ctx, notes);
    } catch (e) {
      log.error({ err: (e as Error).message }, "mail sent before the last stop couldn't be finished");
    }
    if (notes.length === 0 || hasEnded) return;
    timer = setTimeout(() => void run(Math.min(pause * 2, FINISH_AGAIN_MAX_MS)), pause);
    timer.unref?.();
  };
  void run(FINISH_AGAIN_MS);
  return () => {
    hasEnded = true;
    clearTimeout(timer);
  };
}

export async function emailSubmissionSet(
  args: EmailSubmissionSetArgs,
  ctx: { cfg: AppConfig; account: AccountRow; client: ImapFlow; store: Store; emailState?: EmailStateView },
): Promise<EmailSubmissionSetResponse & { [SIDE_RESPONSES]?: MethodCall[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  return submissionTurns(ctx.account.id, () => sendOnce(args, ctx));
}

async function sendOnce(
  args: EmailSubmissionSetArgs,
  ctx: Parameters<typeof emailSubmissionSet>[1],
): ReturnType<typeof emailSubmissionSet> {
  const login = storedLogin(ctx.cfg, ctx.account);
  const { provider } = login;
  if (!provider.smtp) {
    throw new JmapError("forbidden", "no SMTP submission configured for this account");
  }
  const { creds } = login;

  flushPendingCounters(ctx.store, ctx.account.id);
  const oldState = stateString(ctx.store.getState(ctx.account.id, "submission"));
  if (args.ifInState != null && args.ifInState !== oldState) {
    throw new JmapError("stateMismatch", "ifInState does not match current EmailSubmission state");
  }
  const oldEmailState = reportedEmailState(ctx);
  const gmail = ctx.account.kind === "gmail";
  const identities = allIdentities(ctx.account, ctx.store);

  const created: Record<string, SubmissionResult> = {};
  const notCreated: Record<string, SetError> = {};
  let uncertain = false;
  // Track which submission tempIds succeeded so we can apply
  // onSuccessUpdateEmail / onSuccessDestroyEmail keyed by `#tempId`.
  const successByTempId = new Map<string, { emailId: string; filing: boolean }>();

  for (const [tempId, payload] of Object.entries(args.create ?? {})) {
    try {
      if (!payload.emailId) throw invalidArguments("emailId is required");
      if (payload.identityId !== undefined && payload.identityId !== null) {
        if (typeof payload.identityId !== "string" || !identities.some((i) => i.id === payload.identityId)) {
          throw new JmapError(
            "invalidProperties",
            typeof payload.identityId !== "string" ? "identityId must be a string" : `unknown identityId: ${payload.identityId}`,
            { properties: ["identityId"] },
          );
        }
      }
      const { raw } = await fetchRfc822(ctx.client, payload.emailId, ctx.store, ctx.account.id);
      // Whatever envelope is used, the message goes out as stored: a header
      // block that readers could split differently (and so a Bcc that stays
      // in it) is refused.
      if (!readHeaderBlock(raw)) {
        throw new JmapError(
          "invalidEmail",
          "the message's header lines must all end in CRLF, or all in LF, with no other CR and no blank-looking line",
        );
      }
      const env = await resolveEnvelope(raw, payload.envelope ?? null);
      const identityId = verifySubmissionIdentity(raw, env.from, payload.identityId, identities);
      const outgoing = gmail ? withFreshMessageId(stripBccHeader(raw)) : stripBccHeader(raw);
      const patch = afterSending(args, tempId);
      const filing = gmail && patch !== null && filesDraftInSent(payload.emailId, patch, ctx);
      const after = filing ? { mailboxIds: {} } : patch;
      if (after) ctx.store.putSending(ctx.account.id, payload.emailId, false, after);
      const result = await submit({
        provider,
        creds,
        envelopeFrom: env.from,
        rcptTo: env.to,
        raw: outgoing,
      });
      if (after) quietly(() => ctx.store.putSending(ctx.account.id, String(payload.emailId), true, after));
      // The only record a send leaves on our side. Without it there is no way
      // to tell "never left the proxy" from "delivered, nobody answered".
      // Addresses are personal data, so they are only logged on request.
      const sendLog = {
        emailId: payload.emailId,
        accepted: result.accepted.length,
        rejected: result.rejected.length,
        smtpResponse: result.response,
        messageId: messageIdOf(outgoing),
        ...(process.env.LOG_SUBMISSION_ADDRESSES === "1"
          ? { mailFrom: env.from, rcptTo: env.to, rejectedAddresses: result.rejected }
          : {}),
      };
      if (result.rejected.length > 0) log.warn(sendLog, "submission: SMTP server rejected some recipients");
      else log.info(sendLog, "submission: accepted by SMTP server");
      // Made here, from nothing the client sent: JMAP ids are server-set.
      const id = `s-${randomUUID()}`;
      const sub: SubmissionResult = {
        id,
        emailId: payload.emailId,
        identityId,
        threadId: null,
        envelope: {
          mailFrom: { email: env.from },
          rcptTo: env.to.map((email) => ({ email })),
        },
        sendAt: new Date().toISOString(),
        undoStatus: "final",
        deliveryStatus: deliveryStatusOf(env.to, result),
        dsnBlobIds: [],
        mdnBlobIds: [],
      };
      created[tempId] = sub;
      rememberSubmission(ctx.account.id, sub);
      successByTempId.set(tempId, { emailId: payload.emailId, filing });
    } catch (e) {
      const smtp = e as { response?: string; responseCode?: number; command?: string; code?: string };
      log.warn(
        {
          emailId: payload.emailId,
          err: (e as Error).message,
          smtpResponse: smtp.response,
          smtpResponseCode: smtp.responseCode,
          smtpCommand: smtp.command,
          code: smtp.code,
        },
        "submission failed",
      );
      quietly(() => ctx.store.dropSending(ctx.account.id, String(payload.emailId)));
      if (e instanceof JmapError && e.type === "serverPartialFail") uncertain = true;
      notCreated[tempId] = toSetError(e);
    }
  }

  // updates / destroys on EmailSubmission objects don't make sense for our
  // synchronous SMTP path - accept and report no-op.
  const notUpdated: Record<string, SetError> = {};
  for (const id of Object.keys(args.update ?? {})) {
    notUpdated[id] = { type: "forbidden", description: "EmailSubmission/set update not supported" };
  }
  const notDestroyed: Record<string, SetError> = {};
  for (const id of args.destroy ?? []) {
    notDestroyed[id] = { type: "notFound" };
  }

  // onSuccessUpdateEmail / onSuccessDestroyEmail: apply post-send. Per
  // RFC 8621 §7.3 the server emits an implicit Email/set response so the
  // client doesn't have to issue a follow-up call. We collect updates here
  // and ride them out as a SIDE_RESPONSES entry.
  const implicitUpdated: Record<string, null> = {};
  const implicitDestroyed: string[] = [];
  const implicitNotUpdated: Record<string, SetError> = {};
  const implicitNotDestroyed: Record<string, SetError> = {};
  const skipDestroy = new Set<string>();
  const touched = new Set<number>();
  const apply = async (emailId: string, patch: Record<string, unknown>) => {
    for (const idx of await applyEmailUpdate(emailId, patch, ctx)) touched.add(idx);
  };
  for (const tempId of args.onSuccessDestroyEmail ?? []) {
    const key = tempId.startsWith("#") ? tempId.slice(1) : tempId;
    const ok = successByTempId.get(key);
    if (!ok) continue;
    try {
      await apply(ok.emailId, { mailboxIds: {} });
      skipDestroy.add(ok.emailId);
      implicitDestroyed.push(ok.emailId);
    } catch (e) {
      implicitNotDestroyed[ok.emailId] = toSetErrorLike(e);
    }
  }
  for (const [refKey, patch] of Object.entries(args.onSuccessUpdateEmail ?? {})) {
    const key = refKey.startsWith("#") ? refKey.slice(1) : refKey;
    const ok = successByTempId.get(key);
    if (!ok) continue;
    if (skipDestroy.has(ok.emailId)) continue;
    // Gmail's SMTP server has already filed the sent copy in Sent (see
    // withFreshMessageId), so the draft goes instead of being filed again.
    if (ok.filing) {
      try {
        await apply(ok.emailId, { mailboxIds: {} });
        implicitDestroyed.push(ok.emailId);
      } catch (e) {
        implicitNotDestroyed[ok.emailId] = toSetErrorLike(e);
      }
      continue;
    }
    try {
      await apply(ok.emailId, patch as Record<string, unknown>);
      implicitUpdated[ok.emailId] = null;
    } catch (e) {
      implicitNotUpdated[ok.emailId] = toSetErrorLike(e);
    }
  }

  // Also when it failed: the client is told.
  for (const { emailId } of successByTempId.values()) quietly(() => ctx.store.dropSending(ctx.account.id, emailId));

  if (Object.keys(created).length > 0 || uncertain) {
    const bump = (kind: string, write: () => unknown = () => ctx.store.bumpState(ctx.account.id, kind)) => {
      try {
        write();
      } catch (e) {
        notePendingCounter(ctx.store, ctx.account.id, kind);
        log.error({ err: (e as Error).message, kind }, "submission: state counter could not be updated after send");
      }
    };
    bump("submission");
    if (Object.keys(created).length > 0) {
      bump("email", () => changeEmailState(ctx, () => ctx.store.bumpState(ctx.account.id, "email")));
      // The onSuccessUpdateEmail / onSuccessDestroyEmail hooks move the draft
      // into Sent or destroy it, both of which shift folder counts. Bump
      // Mailbox too so caches drop the now-wrong unread/total numbers.
      bump("mailbox");
      if (touched.size > 0) {
        try {
          await refreshMailboxCounts(ctx.client, ctx.account, ctx.store, [...touched]);
        } catch (e) {
          log.warn({ err: (e as Error).message }, "submission: mailbox counts could not be refreshed after send");
        }
      }
    }
  }

  let newSubmissionState = oldState;
  try {
    newSubmissionState = stateString(ctx.store.getState(ctx.account.id, "submission"));
  } catch {
    // Keep oldState if SQLite cannot be read right after send.
  }

  const primary: EmailSubmissionSetResponse & { [SIDE_RESPONSES]?: MethodCall[] } = {
    accountId: args.accountId,
    oldState,
    newState: newSubmissionState,
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
    updated: null,
    notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
    destroyed: null,
    notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
  };

  const hasImplicit =
    Object.keys(implicitUpdated).length > 0 ||
    Object.keys(implicitNotUpdated).length > 0 ||
    implicitDestroyed.length > 0 ||
    Object.keys(implicitNotDestroyed).length > 0;
  if (hasImplicit) {
    let newEmailState = oldEmailState;
    try {
      newEmailState = reportedEmailState(ctx);
    } catch {
      // Keep oldEmailState if SQLite cannot be read right after send.
    }
    const implicitEmailSet: Record<string, unknown> = {
      accountId: args.accountId,
      oldState: encodeEmailState({ uidvalidity: 0, modseq: oldEmailState }),
      newState: encodeEmailState({ uidvalidity: 0, modseq: newEmailState }),
      created: null,
      notCreated: null,
      updated: Object.keys(implicitUpdated).length ? implicitUpdated : null,
      notUpdated: Object.keys(implicitNotUpdated).length ? implicitNotUpdated : null,
      destroyed: implicitDestroyed.length ? implicitDestroyed : null,
      notDestroyed: Object.keys(implicitNotDestroyed).length ? implicitNotDestroyed : null,
    };
    // Call id for the side response is filled in by the dispatch loop with
    // the parent EmailSubmission/set's call id (RFC 8621 §7.3); we pass an
    // empty placeholder here that the loop overwrites.
    primary[SIDE_RESPONSES] = [["Email/set", implicitEmailSet, ""] as MethodCall];
  }
  return primary;
}

function toSetErrorLike(e: unknown): SetError {
  if (e instanceof JmapError) return { type: e.type, description: e.message };
  return { type: "serverFail", description: (e as Error).message };
}

export async function emailSubmissionGet(
  args: { accountId: string; ids?: string[] | null },
  ctx: { account: AccountRow; store: Store },
): Promise<{ accountId: string; state: string; list: SubmissionResult[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  flushPendingCounters(ctx.store, ctx.account.id);
  const list: SubmissionResult[] = [];
  const notFound: string[] = [];
  if (args.ids == null) {
    // null = "return everything we know about." Drain the in-memory cache.
    const bucket = submissionsByAccount.get(ctx.account.id);
    if (bucket) for (const sub of bucket.values()) list.push(sub);
  } else {
    for (const id of args.ids) {
      const sub = recallSubmission(ctx.account.id, id);
      if (sub) list.push(sub);
      else notFound.push(id);
    }
  }
  return {
    accountId: args.accountId,
    state: stateString(ctx.store.getState(ctx.account.id, "submission")),
    list,
    notFound,
  };
}

export async function emailSubmissionQuery(
  args: { accountId: string; position?: number; limit?: number },
  ctx: { account: AccountRow; store: Store },
): Promise<{
  accountId: string;
  queryState: string;
  canCalculateChanges: boolean;
  position: number;
  total: number;
  ids: string[];
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  flushPendingCounters(ctx.store, ctx.account.id);
  return {
    accountId: args.accountId,
    queryState: stateString(ctx.store.getState(ctx.account.id, "submission")),
    canCalculateChanges: false,
    position: 0,
    total: 0,
    ids: [],
  };
}

export async function emailSubmissionChanges(
  args: { accountId: string; sinceState: string },
  ctx: { account: AccountRow; store: Store },
): Promise<{
  accountId: string;
  oldState: string;
  newState: string;
  hasMoreChanges: boolean;
  created: string[];
  updated: string[];
  destroyed: string[];
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  flushPendingCounters(ctx.store, ctx.account.id);
  const cur = stateString(ctx.store.getState(ctx.account.id, "submission"));
  // We don't persist submissions, so the only `sinceState` we can answer for
  // is the current one (no changes since). Anything else means the client
  // has a stale state from a prior session that we cannot reconstruct;
  // RFC 8620 §5.2 says reply with `cannotCalculateChanges` so the client
  // re-syncs from /query.
  if (args.sinceState !== cur) {
    throw cannotCalculateChanges();
  }
  return {
    accountId: args.accountId,
    oldState: args.sinceState,
    newState: cur,
    hasMoreChanges: false,
    created: [],
    updated: [],
    destroyed: [],
  };
}

function stateString(counter: number): string {
  return `sub-${counter}`;
}

function toSetError(e: unknown): SetError {
  if (e instanceof JmapError) return e.toMethodError() as SetError;
  return { type: "serverFail", description: (e as Error).message };
}
