// Sends the invitations, cancellations and answers a change of an event calls
// for, when the calendar server doesn't do that by itself (RFC 6638): as
// ordinary mail from the user's own account, with the calendar data in it
// (iMIP, RFC 6047). What is sent to whom is worked out in caldav/itip.ts.
//
// The mail goes out before the event is saved, so that a change nobody could
// be told of can be refused. Each message is written down before it is sent
// (Store.claimInvitationMail): a try that ended in between finds it there and
// only saves.

import { randomUUID } from "node:crypto";
import type { Credentials } from "../../auth/credentials.js";
import {
  everybody, lastEnd, messagesToGuests, messagesToOrganizer, namesNewPeople, organizerOf, peopleOf,
  type ItipData, type ItipMessage, type ItipPlan, type Reach, type StoredEvent,
} from "../../caldav/itip.js";
import type { JsEvent } from "../../caldav/ical.js";
import type { ImapPool } from "../../imap/pool.js";
import { buildRfc822, isPlainAddress, parseAddressList } from "../../mapping/buildMime.js";
import { envelopeAddress, NotSentError, submitToAll } from "../../smtp/submit.js";
import type { AccountRow, Store } from "../../state/store.js";
import type { ProviderConfig } from "../../util/config.js";
import { log } from "../../util/log.js";
import { JmapError } from "../errors.js";
import { allIdentities } from "./identity.js";
import { listMailboxes, noteOwnChange, refreshMailboxCounts } from "./mailbox.js";
import { mailboxKey, sameMailbox, verifySubmissionIdentity } from "./submission.js";

export interface SchedulingCtx {
  account: AccountRow;
  provider: ProviderConfig;
  creds: Credentials;
  store: Store;
  pool: ImapPool;
  /** Recipients in an hour, see MAX_PER_HOUR. */
  invitationsPerHour?: number;
}

/**
 * How long a message the mail server may have taken isn't sent again, and how
 * long the same new event counts as another try at the one just saved.
 */
export const UNCERTAIN_MS = 15 * 60_000;
/** How long the message of a new event is taken for that event's when it is saved another time. */
const UNSAVED_MS = 7 * 24 * 60 * 60_000;
/** How long a message is remembered. An event made again under its UID has to go on from its cancellation. */
const REMEMBER_MS = 365 * 24 * 60 * 60_000;
/** Recipients of invitations for one account in an hour, unless the operator sets another number. */
export const MAX_PER_HOUR = 1000;
/** After a message the mail server took this long not to confirm, no other is tried for a change that is saved anyway: clients give up after 30 s. */
const MAX_WAIT_MS = 5000;
/** The same after refusals, which come from a server that answers. */
const MAX_REFUSALS_MS = 15_000;
/** Copies for Sent that are held until the event is saved; more are filed at once. */
const MAX_HELD_BYTES = 10 * 1024 * 1024;

// The webmail asks whether to save without sending, with this as the reason in
// the middle of a sentence: no capital, no full stop.
const refuse = (description: string, code: ReasonCode = "other", more: Omit<Reason, "code" | "description"> = {}) =>
  new JmapError("forbidden", description, { reason: { code, ...more } });

/** Why somebody doesn't hear of a change, for a client that says it in the user's language. */
export type ReasonCode =
  /** The mail server for sending can't be reached; nothing was sent to `emails`. */
  | "unreachable"
  /** It refused these people. */
  | "refused"
  /** It refused the message itself. */
  | "messageRefused"
  /** It didn't confirm the message, which may have gone out: not again for 15 minutes. */
  | "uncertain"
  /** Not tried any more, as it took too long over the others. */
  | "notTried"
  /** The account has none. */
  | "notSetUp"
  /** It isn't known whether the calendar server sends invitations itself. */
  | "unknownSender"
  /** No cancellation for people who got no invitation from here. */
  | "notInvited"
  /** People without an email address, or with one that is none. */
  | "noAddress"
  /** The meeting is over. */
  | "over"
  /** More than `limit` people in an hour. */
  | "tooMany"
  /** Not one of the user's sender addresses. */
  | "notYours"
  | "organizerChanged"
  /** The message went out to `told`, but the change wasn't saved. */
  | "notSaved"
  | "other";

export interface Reason {
  code: ReasonCode;
  emails?: string[];
  limit?: number;
  /** How many of `emails` count towards `limit`: those who never got an invitation to the event. */
  counted?: number;
  /** Who has the message already. */
  told?: string[];
  /** For a client that doesn't know the code. In the middle of a sentence, as above. */
  description: string;
}

/** One reason per code: several messages can fail for the same one, and somebody can be in more than one of them. */
export function mergeReasons(reasons: Reason[]): Reason[] {
  const out = new Map<ReasonCode, Reason>();
  for (const r of reasons) {
    const same = out.get(r.code);
    if (!same) {
      out.set(r.code, { ...r, ...(r.emails ? { emails: [...new Set(r.emails)] } : {}) });
      continue;
    }
    const more = (r.emails ?? []).filter((e) => !same.emails?.includes(e));
    // Somebody can count in both.
    delete same.counted;
    if (more.length) same.emails = [...(same.emails ?? []), ...new Set(more)];
    if ((more.length || !r.emails) && !same.description.includes(r.description)) same.description += `; ${r.description}`;
  }
  return [...out.values()];
}

/** The reason an error carries; any other error is one of its own. */
export const reasonOf = (e: Error): Reason => ({
  code: "other",
  ...(e instanceof JmapError ? (e.properties?.reason as Partial<Reason> | undefined) : {}),
  description: e.message,
});

/** Tells the user's sender addresses from others. For any number of addresses: the identities are read once. */
export function senderTest(ctx: Pick<SchedulingCtx, "account" | "store">): (email: string) => boolean {
  const own = new Set(allIdentities(ctx.account, ctx.store).map((i) => mailboxKey(i.email)));
  return (email) => own.has(mailboxKey(email));
}

export interface Plan extends ItipPlan {
  /** Messages would be due, but the meeting is over. */
  over: boolean;
}

/**
 * What a change calls for. `before` is null for a new event, `after` for a
 * deleted one. Refused when the event isn't the user's to invite to.
 */
export async function planFor(
  before: StoredEvent | null,
  after: StoredEvent | null,
  sequence: number,
  ctx: Pick<SchedulingCtx, "account" | "store">,
  opts: { ours: Reach["ours"]; isAlias: (email: string) => Promise<boolean> },
): Promise<Plan> {
  const nothing: Plan = { messages: [], untold: [], unreachable: [], over: false };
  const mine = senderTest(ctx);
  const src = (after ?? before)!.event;
  const people = everybody(src).length;
  const had = before ? everybody(before.event).length : 0;
  if (people + had === 0) return nothing;
  // Nobody needs to hear of a meeting that is over, before and after the change.
  const now = Date.now();
  const past = [before, after].every((e) => !e || (lastEnd(e.event) ?? Infinity) < now);
  const due = (plan: ItipPlan): Plan => (past ? { ...nothing, over: plan.messages.some((m) => !m.courtesy || m.method === "CANCEL") } : { ...plan, over: false });
  const was = before ? organizerOf(before.event) : null;
  // An event that lost all its people is still cancelled by its organizer.
  const organizer = organizerOf(src) ?? was;
  if (!organizer) {
    // Stored that way, by whatever program: there is nobody to write as or to.
    if (before) return nothing;
    throw refuse("the event doesn't name one organizer");
  }
  if (was && !sameMailbox(was.email, organizer.email)) throw refuse("the organizer of an event can't be changed", "organizerChanged");
  const reach: Reach = { ours: opts.ours, invited: (email) => ctx.store.isInvitedGuest(ctx.account.id, String(src.uid), email) };
  // Without an organizer until now, nobody has been invited yet.
  if (mine(organizer.email)) return due(messagesToGuests(was ? before : null, after, organizer.email, sequence, reach));
  // A new copy of an invitation, or one that had lost its people, names everybody at once.
  const joins = had === 0 && everybody(src).some((p) => p.attendee && mine(p.email));
  if (after && !joins && namesNewPeople(before?.event ?? null, after.event)) {
    throw refuse(`the event is organized by ${organizer.email}, which isn't one of your sender addresses`, "notYours", { emails: [organizer.email] });
  }
  const other = before && after ? answeredFor(before.event, after.event, mine) : null;
  if (other !== null) throw refuse(`${other} isn't one of your sender addresses, so you can't answer for it`, "notYours", { emails: [other] });
  const messages = messagesToOrganizer(before, after, mine, reach);
  // Organized under an address of the user's that they can't send mail as.
  if (messages.length === 0 && (await opts.isAlias(organizer.email)) && messagesToGuests(before, after, organizer.email, sequence, reach).messages.length > 0) {
    throw refuse(`${organizer.email} isn't one of your sender addresses; add it as an identity first`, "notYours", { emails: [organizer.email] });
  }
  return due({ messages, untold: [], unreachable: [] });
}

/** The address of a guest who isn't the user and whose answer differs in `after`. */
function answeredFor(before: JsEvent, after: JsEvent, mine: (email: string) => boolean): string | null {
  const answers = (ev: JsEvent, key?: string) => {
    const own = key === undefined ? undefined : ((ev.recurrenceOverrides ?? {}) as Record<string, JsEvent>)[key]?.participants;
    return new Map(peopleOf(own ?? ev.participants).filter((p) => p.attendee).map((p) => [p.email.toLowerCase(), p]));
  };
  const days = Object.entries((after.recurrenceOverrides ?? {}) as Record<string, JsEvent>).filter(([, o]) => o.participants).map(([k]) => k);
  for (const key of [undefined, ...days]) {
    const was = answers(before, key);
    for (const [email, p] of answers(after, key)) {
      const old = was.get(email);
      if (old && old.status !== p.status && !mine(p.email)) return p.email;
    }
  }
  return null;
}

/** The mail server will not take mail for them, now or later. */
const isFinal = (reply: string) => reply.startsWith("5");

export interface Delivery {
  /** A new event, see keyOf. */
  create: boolean;
  /** When a message of an earlier try, whose event is gone, was last touched, by its key: it may be sent again. */
  seen: Map<string, number>;
  /** Messages sent now; their copies still have to go into Sent. */
  raws: Buffer[];
  /** Who has a message about this change, from now or from an earlier try. */
  told: string[];
  /** Who didn't hear of a change that is saved all the same, and why. */
  notTold: Reason[];
  /** The change is saved whoever can't be told: nothing is refused. */
  savesAnyway?: boolean;
}

/**
 * What a message is remembered by. The invitation to a new meeting is known
 * by what it says: a client that tries again may give the event another UID.
 * Anything else belongs to one version of one event.
 */
const keyOf = (m: ItipMessage, create: boolean) => (create && m.method === "REQUEST" ? m.content : m.fingerprint);

/** How many people were written to for the first time, and when, by store and account. */
const lately = new WeakMap<object, Map<number, { at: number; n: number }[]>>();
const HOUR_MS = 60 * 60_000;

/** Counts `emails` as more people towards this hour, or refuses the message to `to`. Returns what takes that back when nothing went out. */
function takeShare(ctx: SchedulingCtx, emails: string[], to = emails): () => void {
  const n = emails.length;
  if (n === 0) return () => {};
  let accounts = lately.get(ctx.store);
  if (!accounts) lately.set(ctx.store, (accounts = new Map()));
  const now = Date.now();
  for (const [id, times] of accounts) if (!times.some((t) => now - t.at < HOUR_MS)) accounts.delete(id);
  const recent = (accounts.get(ctx.account.id) ?? []).filter((t) => now - t.at < HOUR_MS);
  const limit = ctx.invitationsPerHour ?? MAX_PER_HOUR;
  if (recent.reduce((sum, t) => sum + t.n, n) > limit) throw refuse(`invitations go to at most ${limit} people in an hour; try again later`, "tooMany", { limit, emails: to, counted: n });
  const share = { at: now, n };
  accounts.set(ctx.account.id, [...recent, share]);
  return () => void accounts.set(ctx.account.id, (accounts.get(ctx.account.id) ?? []).filter((t) => t !== share));
}

/**
 * Sends the messages, each at most once: one that went out already, for the
 * same change, is skipped. Throws `forbidden` with the reason when one can't
 * be sent; what `delivery` holds then went out all the same.
 */
export async function deliver(messages: ItipMessage[], uid: string, ctx: SchedulingCtx, delivery: Delivery): Promise<void> {
  if (messages.length === 0) return;
  messages = withoutUnusable(messages, delivery);
  const { store, account } = ctx;
  const now = Date.now();
  store.pruneInvitationMail(now - REMEMBER_MS);
  const keys = messages.map((m) => keyOf(m, delivery.create));
  // Earlier tries at something else no longer count: what is sent now is newer.
  store.invitationsPast(account.id, uid, keys);
  sendInOrder(messages, keys, ctx, now);
  for (const [i, m] of messages.entries()) {
    try {
      await sendOnce(m, keys[i]!, uid, ctx, delivery, now);
    } catch (e) {
      // Later it can be sent, and once the meeting is gone nobody can cancel it any more.
      const canWait = m.method === "CANCEL" && delivery.told.length === 0 && e instanceof Unreachable;
      if (delivery.savesAnyway || (m.courtesy && !canWait)) {
        const reason = reasonOf(e as Error);
        // The change is saved, and with a deleted meeting there is nothing left to send again.
        if (e instanceof Unconfirmed) reason.description = `the mail server didn't confirm that it took the message to ${listed(reason.emails ?? [])}, so they may not have got it`;
        delivery.notTold.push(reason);
        log.warn({ method: m.method, err: withoutAddresses(reason.description) }, "an event is changed without telling everybody");
        // The other messages would wait for the same server, and the client for the change.
        const patience = e instanceof Unreachable ? -1 : e instanceof Unconfirmed ? MAX_WAIT_MS : MAX_REFUSALS_MS;
        if (delivery.savesAnyway && Date.now() - now > patience) {
          const others = [...new Set(messages.slice(i + 1).flatMap((x) => x.to.map((p) => p.email)))];
          if (others.length === 0) return;
          if (reason.code === "unreachable") {
            reason.emails = [...new Set([...(reason.emails ?? []), ...others])];
            reason.description += `, so nothing was sent to ${listed(reason.emails)}`;
          } else delivery.notTold.push({ code: "notTried", emails: others, description: `nothing was sent to ${listed(others)}, as the mail server took too long` });
          return;
        }
        continue;
      }
      const { told } = delivery;
      if (told.length === 0 || !(e instanceof JmapError)) throw e;
      const { code, emails, limit, counted } = reasonOf(e);
      throw refuse(`${e.message}; ${listed([...new Set(told)])} already got the message`, code, { ...(emails ? { emails } : {}), ...(limit ? { limit, counted } : {}), told: [...new Set(told)] });
    }
    if (delivery.raws.reduce((sum, r) => sum + r.length, 0) > MAX_HELD_BYTES) await fileInSent(delivery.raws.splice(0), ctx);
  }
}

/** Mail can go to and from it, and buildRfc822 can write it into a header: that takes none in quotes, and none it can't read back. */
const isUsable = (email: string) => {
  const address = envelopeAddress(email);
  return address !== null && isPlainAddress(address) && parseAddressList(address)[0]?.address === address;
};

/**
 * The messages without the people whose address can't be used. That is the
 * same as a mail server that refuses them for good: an invitation goes to
 * nobody then, and a cancellation to the others.
 */
function withoutUnusable(messages: ItipMessage[], delivery: Delivery): ItipMessage[] {
  return messages.flatMap((m) => {
    const emails = m.to.map((p) => p.email).filter((email) => !isUsable(email));
    if (emails.length === 0) return [m];
    const description = `${listed(emails.map((e) => JSON.stringify(e)))} ${emails.length > 1 ? "aren't email addresses" : "isn't an email address"} mail can be sent to`;
    if (!delivery.savesAnyway && !m.courtesy && m.method !== "CANCEL") throw refuse(description, "noAddress", { emails });
    delivery.notTold.push({ code: "noAddress", emails, description });
    log.warn({ method: m.method, unusable: emails.length }, "invitation mail not sent to addresses that can't be used");
    return emails.length < m.to.length ? [{ ...m, to: m.to.filter((p) => !emails.includes(p.email)) }] : [];
  });
}

/**
 * Somebody taken off a series who still comes on some days gets its
 * cancellation first and an invitation to the days after it. When an earlier
 * try got only the second through, the first would now follow it and take the
 * days away again: then the second goes out once more behind it.
 */
function sendInOrder(messages: ItipMessage[], keys: string[], { store, account }: SchedulingCtx, now: number): void {
  /** Whom of `emails` this try sends the message to. */
  const goesTo = (key: string, emails: string[]): string[] => {
    const row = store.invitationMail(account.id, key);
    if (row?.state === "sent") {
      const missed = store.missedInvitation(account.id, key, emails);
      return missed.length ? goesTo(keyOfRest(key), missed) : [];
    }
    return !row || (row.state === "sending" && row.at < now - UNCERTAIN_MS) ? emails : [];
  };
  const due = new Set<string>();
  for (const [i, m] of messages.entries()) {
    const key = keys[i]!;
    const emails = m.to.map((p) => p.email);
    if (store.invitationMail(account.id, key)?.state === "sent" && emails.some((e) => due.has(e))) store.dropInvitationMail(account.id, key);
    for (const e of goesTo(key, emails)) due.add(e);
  }
}

/** Nothing went out, and the same try can succeed later. */
class Unreachable extends JmapError {
  constructor(emails: string[], reply?: string) {
    super("forbidden", reply ? `the mail server for sending takes no mail now (${oneLine(reply)})` : "the mail server for sending can't be reached", { reason: { code: "unreachable", emails } });
  }
}
/** It isn't known whether it went out. */
class Unconfirmed extends JmapError {
  constructor(emails: string[]) {
    super("forbidden", "the mail server didn't confirm that it took the message, so it may have gone out; wait 15 minutes before you send it again", { reason: { code: "uncertain", emails } });
  }
}

const refusedList = (refused: { email: string; reply: string }[]) =>
  refused.slice(0, 3).map((r) => `${r.email} (${oneLine(r.reply)})`).join(", ") + (refused.length > 3 ? ` and ${refused.length - 3} more` : "");

export const listed = (emails: string[]) => (emails.length > 3 ? `${emails.slice(0, 3).join(", ")} and ${emails.length - 3} more` : emails.join(", "));

/** Addresses are personal data, so they stay out of the log unless the operator asks for them. */
export const withoutAddresses = (s: string) => (process.env.LOG_SUBMISSION_ADDRESSES === "1" ? s : s.replace(/[^\s"(,]+@[^\s"),]+/g, "<address>"));

/** What the message is remembered by that goes to those the server didn't take the first one for. */
const keyOfRest = (key: string) => `rest ${key}`;

/** Sends the message, unless it went out in an earlier try, and notes in `delivery` who has it. */
async function sendOnce(m: ItipMessage, key: string, uid: string, ctx: SchedulingCtx, delivery: Delivery, now: number): Promise<void> {
  const { store, account } = ctx;
  const emails = m.to.map((p) => p.email);
  if (!ctx.provider.smtp) throw refuse("no mail server for sending is set up for this account", "notSetUp", { emails });
  const identities = allIdentities(account, store);
  const identity = identities.find((i) => sameMailbox(i.email, m.from));
  if (!identity) throw refuse(`${m.from} isn't one of your sender addresses`, "notYours", { emails: [m.from] });
  if (!isUsable(identity.email)) throw refuse(`${JSON.stringify(identity.email)}, your sender address, isn't one mail can be sent from`);
  const domain = identity.email.slice(identity.email.lastIndexOf("@") + 1);

  const before = store.invitationMail(account.id, key);
  // The same Message-ID when it may have gone out, so that a mail server can drop the second.
  const id = before?.state === "sending" ? before.messageId : `${randomUUID()}@${domain}`;
  const taken = store.claimInvitationMail(
    account.id, key, { uid, messageId: id, method: m.method, sequence: m.sequence, at: Date.now() }, now - UNCERTAIN_MS, delivery.seen.get(key),
  );
  if (taken) {
    if (taken.state === "sending") throw new Unconfirmed(emails);
    if (delivery.create && taken.state === "saved") throw refuse("the same event was just added by another request");
    const missed = new Set(taken.state === "sent" ? store.missedInvitation(account.id, key, emails) : []);
    delivery.told.push(...emails.filter((e) => !missed.has(e)));
    if (missed.size) {
      // The earlier try went on without them. So does this one, whatever comes of it.
      try {
        await sendOnce({ ...m, to: m.to.filter((p) => missed.has(p.email)) }, keyOfRest(key), uid, ctx, delivery, now);
      } catch (e) {
        if (delivery.savesAnyway || !(e instanceof JmapError)) throw e;
        delivery.notTold.push(reasonOf(e));
      }
    }
    return;
  }

  let takeBack = () => {};
  const invited = (without = new Set<string>()) => {
    if (m.method === "REQUEST") store.putInvitedGuests(account.id, uid, emails.filter((email) => !without.has(email)), m.ends);
  };
  try {
    const raw = await mailOf(m, await m.build(), { name: identity.name === identity.email ? "" : identity.name, email: identity.email }, id, domain);
    // The same check a mail written by hand goes through.
    verifySubmissionIdentity(raw, identity.email, undefined, identities);
    // Whoever was invited may hear of every change.
    const unknown = emails.filter((email) => !store.isInvitedGuest(account.id, uid, email));
    takeBack = takeShare(ctx, unknown, emails);
    const { sentTo, missed } = await submitToAll({
      provider: ctx.provider,
      creds: ctx.creds,
      envelopeFrom: identity.email,
      rcptTo: emails,
      raw,
      // Somebody who can't get mail is no reason to keep a guest in a meeting,
      // nor to leave the others without word when it is deleted.
      // And when the change is saved anyway, one mistyped address isn't one to
      // leave out all the others.
      ...(delivery.savesAnyway && m.to.length > 1 ? { mayMiss: () => true } : m.method === "CANCEL" ? { mayMiss: m.courtesy ? () => true : isFinal } : {}),
    });
    if (missed.length) delivery.notTold.push({ code: "refused", emails: missed.map((p) => p.email), description: `the mail server refused ${refusedList(missed)}` });
    if (sentTo === 0) {
      takeBack();
      store.dropInvitationMail(account.id, key);
      log.warn({ method: m.method, refused: missed.length }, "invitation mail not sent");
      return;
    }
    const without = new Set(missed.map((p) => p.email));
    if (without.size) {
      // Those who were refused count when a message reaches them.
      takeBack();
      takeBack = takeShare(ctx, unknown.filter((email) => !without.has(email)));
    }
    store.invitationSent(account.id, key, [...without]);
    invited(without);
    log.info({ method: m.method, accepted: sentTo, messageId: `<${id}>` }, "invitation mail sent");
    delivery.raws.push(raw);
    delivery.told.push(...emails.filter((e) => !without.has(e)));
  } catch (e) {
    const failed = e instanceof NotSentError ? e : new NotSentError((e as Error).message, false);
    if (failed.uncertain) invited();
    else {
      takeBack();
      store.dropInvitationMail(account.id, key);
    }
    if (e instanceof JmapError) throw e;
    log.warn({ method: m.method, recipients: m.to.length, err: withoutAddresses(failed.message), uncertain: failed.uncertain }, "invitation mail failed");
    if (failed.uncertain) throw new Unconfirmed(emails);
    if (failed.refused.length) {
      throw refuse(`the mail server refused ${refusedList(failed.refused)}, so nobody got the message`, "refused", { emails: failed.refused.map((p) => p.email) });
    }
    // A 4xx to the greeting, the sign-in, the sender or the message (RFC 5321 §4.2.1): it asks to try again later.
    if (!failed.reply || failed.reply.startsWith("4")) throw new Unreachable(emails, failed.reply ?? undefined);
    throw refuse(`the mail server refused the message (${oneLine(failed.reply)})`, "messageRefused", { emails });
  }
}

/**
 * What an earlier try at the same new event left behind: the UID its messages
 * went out under, and whether it was saved. A client that never got the answer
 * tries again. `seen` is for Delivery.
 */
export function earlierTry(messages: ItipMessage[], ctx: Pick<SchedulingCtx, "account" | "store">): { uid: string; saved: boolean; seen: Map<string, number> } | null {
  let found: { uid: string; saved: boolean } | null = null;
  const seen = new Map<string, number>();
  const now = Date.now();
  for (const m of messages) {
    const key = keyOf(m, true);
    const row = ctx.store.invitationMail(ctx.account.id, key);
    if (!row || row.state === "past") continue;
    const isThatOne = now - row.at < (row.state === "saved" ? UNCERTAIN_MS : UNSAVED_MS);
    if (isThatOne) found ??= { uid: row.uid, saved: row.state === "saved" };
    // Sent for the event that is saved now: not once more. Any other row may be taken over.
    if (!isThatOne || row.state === "saved") seen.set(key, row.at);
  }
  return found || seen.size ? { uid: found?.uid ?? "", saved: found?.saved ?? true, seen } : null;
}

/** Puts a copy of each message into Sent, as the webmail does with mail it sends. Failing that is only logged. */
export async function fileInSent(raws: Buffer[], ctx: SchedulingCtx): Promise<void> {
  // Gmail's SMTP server files what it sends itself.
  if (raws.length === 0 || ctx.account.kind === "gmail") return;
  const find = () =>
    ctx.store
      .prep(`SELECT id, name FROM mailbox WHERE account_id = ? AND role = 'sent' ORDER BY id LIMIT 1`)
      .get(ctx.account.id) as { id: number; name: string } | undefined;
  try {
    await ctx.pool.withConnection(ctx.account, "interactive", async (client) => {
      let sent = find();
      if (!sent) {
        // A client that never asked for the folders.
        await listMailboxes(client, ctx.account, ctx.store);
        sent = find();
      }
      if (!sent) throw new Error("the account has no Sent folder");
      for (const raw of raws) if (!(await client.append(sent.name, raw, ["\\Seen"]))) throw new Error("APPEND refused");
      noteOwnChange(ctx.account.id, sent.name, raws.length);
      ctx.store.bumpState(ctx.account.id, "email");
      ctx.store.bumpState(ctx.account.id, "mailbox");
      await refreshMailboxCounts(client, ctx.account, ctx.store, [sent.id]);
    });
  } catch (e) {
    log.warn({ err: (e as Error).message }, "invitation mail not filed in Sent");
  }
}

// -- the mail ----------------------------------------------------------------------

/** Text from an event on one line, for a header or a line of the mail. */
const oneLine = (s: unknown) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();

const SUBJECT: Record<ItipMessage["kind"], string> = {
  invitation: "Invitation",
  update: "Updated invitation",
  cancellation: "Cancelled",
  accepted: "Accepted",
  tentative: "Tentatively accepted",
  declined: "Declined",
};

function mailOf(m: ItipMessage, { ics, about, repeats }: ItipData, from: { name: string; email: string }, messageId: string, domain: string): Promise<Buffer> {
  const title = oneLine(about.title).slice(0, 200) || "(no title)";
  const who = oneLine(from.name) || from.email;
  const first: Record<ItipMessage["kind"], string> = {
    invitation: `${who} invites you to:`,
    update: `${who} changed this event:`,
    cancellation: `${who} cancelled this event for you:`,
    accepted: `${who} accepted:`,
    tentative: `${who} accepted tentatively:`,
    declined: `${who} declined:`,
  };
  const places = [
    ...Object.values((about.locations ?? {}) as Record<string, { name?: string }>).map((l) => l.name),
    ...Object.values((about.virtualLocations ?? {}) as Record<string, { uri?: string }>).map((l) => l.uri),
  ].map(oneLine).filter(Boolean);
  const description = m.method === "REQUEST" ? String(about.description ?? "").trim() : "";
  const text = [
    first[m.kind],
    "",
    title,
    whenText(about),
    ...(repeats ? ["This event repeats."] : []),
    ...places,
    ...(description ? ["", description] : []),
    "",
  ].join("\n");
  return buildRfc822(
    {
      from: [{ name: oneLine(from.name), email: from.email }],
      to: m.to.map((p) => ({ name: oneLine(p.name), email: p.email })),
      subject: `${SUBJECT[m.kind]}: ${title}`,
      messageId: [messageId],
      bodyStructure: {
        type: "multipart/alternative",
        subParts: [
          { type: "text/plain", partId: "text" },
          { type: `text/calendar; method=${m.method}`, partId: "calendar" },
        ],
      },
      bodyValues: { text: { value: text }, calendar: { value: ics } },
    },
    domain,
  );
}

/** "Monday, 4 January 2027, 10:00 to 11:00 (Europe/Berlin)" */
function whenText(ev: JsEvent): string {
  const start = new Date(`${String(ev.start ?? "").slice(0, 19)}Z`);
  if (Number.isNaN(start.getTime())) return "";
  const day = (d: Date) => d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const time = (d: Date) => d.toISOString().slice(11, 16);
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(ev.duration ?? ""));
  const [w, d, h, min, s] = (m ?? []).slice(1).map((x) => Number(x ?? 0));
  const ms = ((((w ?? 0) * 7 + (d ?? 0)) * 24 + (h ?? 0)) * 60 + (min ?? 0)) * 60_000 + (s ?? 0) * 1000;
  if (ev.showWithoutTime) {
    const last = new Date(start.getTime() + Math.max(0, ms - 86_400_000));
    return last > start ? `${day(start)} to ${day(last)}` : day(start);
  }
  // On the clock of the event's zone; a change of that clock in between is left out.
  const end = new Date(start.getTime() + ms);
  const zone = ev.timeZone ? ` (${String(ev.timeZone) === "Etc/UTC" ? "UTC" : oneLine(ev.timeZone)})` : "";
  const until = ms === 0 ? "" : day(start) === day(end) ? ` to ${time(end)}` : ` to ${day(end)}, ${time(end)}`;
  return `${day(start)}, ${time(start)}${until}${zone}`;
}
