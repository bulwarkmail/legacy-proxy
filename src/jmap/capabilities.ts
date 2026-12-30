import type { AppConfig } from "../util/config.js";
import { MAX_SCRIPT_BYTES, MAX_SCRIPT_NAME_BYTES, type SieveServerCapabilities } from "../sieve/client.js";

export const CORE_CAPABILITY = "urn:ietf:params:jmap:core";
export const MAIL_CAPABILITY = "urn:ietf:params:jmap:mail";
export const SUBMISSION_CAPABILITY = "urn:ietf:params:jmap:submission";
export const VACATION_CAPABILITY = "urn:ietf:params:jmap:vacationresponse";
export const WS_CAPABILITY = "urn:ietf:params:jmap:websocket";
export const SIEVE_CAPABILITY = "urn:bulwark:params:jmap:sieve";
/** JMAP for Sieve Scripts, RFC 9661. */
export const SIEVE_SCRIPTS_CAPABILITY = "urn:ietf:params:jmap:sieve";
export const CONTACTS_CAPABILITY = "urn:ietf:params:jmap:contacts";
export const CALENDARS_CAPABILITY = "urn:ietf:params:jmap:calendars";
/** JMAP Sharing, RFC 9670. */
export const PRINCIPALS_CAPABILITY = "urn:ietf:params:jmap:principals";
/**
 * Keyword enumeration: `Keyword/get` lists every keyword in the account with
 * its counts, so a client need not walk the whole mailbox to find out which
 * tags exist. A backend whose folders are also tags - Gmail labels are both -
 * can name and colour them here too.
 */
export const KEYWORDS_CAPABILITY = "https://bulwarkmail.com/ns/jmap/keywords";
/**
 * Taking an organizer's newer version of a meeting over from a mail:
 * `CalendarEvent/takeOver`. A calendar server that gets no mail can't do that
 * by itself, so a client offers it where this is announced.
 */
export const INVITATION_UPDATES_CAPABILITY = "https://bulwarkmail.com/ns/jmap/invitation-updates";
/**
 * `{ id }`: a random id of the data folder the accounts are in. Account ids are
 * numbers, and a new data folder starts them over: with this a client can tell
 * that account 1 is another one now, and that what it kept of it is not its.
 */
export const INSTALLATION_CAPABILITY = "https://bulwarkmail.com/ns/jmap/installation";
/**
 * Delivery notifications that name the mail (draft-ietf-jmap-emailpush): a
 * subscriber registers a filter and a property list on its PushSubscription
 * and every delivery that passes arrives as an `EmailPush` object. Without it
 * a client is told only that *something* arrived and has to guess what.
 */
export const EMAIL_PUSH_CAPABILITY = "urn:ietf:params:jmap:emailpush";

// Every capability the /jmap endpoint of an IMAP account accepts in a request's `using` list
// (RFC 8620 §3.6.1). Must cover everything buildSession can advertise —
// contacts was once missing here, so clients that saw it on the session
// object got a 400 unknownCapability back on their first request (issue #3).
// Keywords and EmailPush are Gmail's (gmail/backend.ts has a list of its own).
// A session has Principals once a server said it shares; its methods answer a
// request that names it before that too.
export const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set([
  CORE_CAPABILITY,
  MAIL_CAPABILITY,
  SUBMISSION_CAPABILITY,
  VACATION_CAPABILITY,
  SIEVE_CAPABILITY,
  SIEVE_SCRIPTS_CAPABILITY,
  CONTACTS_CAPABILITY,
  CALENDARS_CAPABILITY,
  PRINCIPALS_CAPABILITY,
  INVITATION_UPDATES_CAPABILITY,
  INSTALLATION_CAPABILITY,
]);

export function coreCapabilityProps(cfg: AppConfig) {
  return {
    maxSizeUpload: cfg.limits.maxSizeUpload,
    maxConcurrentUpload: 4,
    maxSizeRequest: cfg.limits.maxSizeRequest,
    maxConcurrentRequests: cfg.limits.maxConcurrentRequests,
    maxCallsInRequest: cfg.limits.maxCallsInRequest,
    maxObjectsInGet: cfg.limits.maxObjectsInGet,
    maxObjectsInSet: cfg.limits.maxObjectsInSet,
    collationAlgorithms: ["i;ascii-numeric", "i;ascii-casemap", "i;unicode-casemap"],
  };
}

/** Announced as maxSizeAttachmentsPerEmail and enforced by Email/set create. */
export const MAX_SIZE_ATTACHMENTS_PER_EMAIL = 50_000_000;

export function mailCapabilityProps() {
  return {
    // IMAP messages live in exactly one mailbox; expose the cap as 1 so
    // clients don't try to pin a draft into Inbox + Drafts simultaneously.
    maxMailboxesPerEmail: 1,
    maxMailboxDepth: null,
    maxSizeMailboxName: 490,
    maxSizeAttachmentsPerEmail: MAX_SIZE_ATTACHMENTS_PER_EMAIL,
    // Without IMAP SORT, only UID-order (≈ receivedAt) is cheap. The other
    // properties would require fetching headers for every match before
    // sorting; refuse them up front so clients don't pick something we'll
    // bounce with `unsupportedSort`.
    emailQuerySortOptions: ["receivedAt"],
    mayCreateTopLevelMailbox: true,
  };
}

export function submissionCapabilityProps() {
  return {
    maxDelayedSend: 0,
    submissionExtensions: {},
  };
}

export function calendarsCapabilityProps() {
  // CalDAV resources live in exactly one collection. Calendars are created
  // with MKCALENDAR (Calendar/set).
  return { maxCalendarsPerEvent: 1, mayCreateCalendar: true };
}

/** RFC 9661 §1.2.1, session level. */
export function sieveScriptsCapabilityProps(server: SieveServerCapabilities) {
  return { implementation: server.implementation ?? "legacy-proxy" };
}

/**
 * RFC 9661 §1.2.1, account level, from what the ManageSieve server announced.
 * How many scripts it keeps is its own setting, which it does not announce:
 * a create over it is refused as overQuota.
 */
export function sieveScriptsAccountCapabilityProps(server: SieveServerCapabilities) {
  return {
    maxSizeScriptName: MAX_SCRIPT_NAME_BYTES,
    // The largest script the proxy reads back; the server may keep less.
    maxSizeScript: MAX_SCRIPT_BYTES,
    maxNumberScripts: null,
    maxNumberRedirects: server.maxRedirects,
    sieveExtensions: server.extensions,
    notificationMethods: server.notify.length ? server.notify : null,
    externalLists: null,
  };
}

export function contactsCapabilityProps() {
  return {};
}
