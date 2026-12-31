import crypto from "node:crypto";
import type { AppConfig, ProviderConfig } from "../util/config.js";
import {
  PRINCIPALS_CAPABILITY,
  CALENDARS_CAPABILITY,
  INVITATION_UPDATES_CAPABILITY,
  INSTALLATION_CAPABILITY,
  CONTACTS_CAPABILITY,
  CORE_CAPABILITY,
  MAIL_CAPABILITY,
  SIEVE_CAPABILITY,
  SIEVE_SCRIPTS_CAPABILITY,
  SUBMISSION_CAPABILITY,
  VACATION_CAPABILITY,
  calendarsCapabilityProps,
  contactsCapabilityProps,
  coreCapabilityProps,
  mailCapabilityProps,
  sieveScriptsAccountCapabilityProps,
  sieveScriptsCapabilityProps,
  submissionCapabilityProps,
} from "./capabilities.js";
import type { AccountRow } from "../state/store.js";
import type { SieveServerCapabilities } from "../sieve/client.js";
import { sharesKnown } from "../sharing/owncloud.js";

/**
 * Whether calendars or address books can be shared: a server of the account
 * is set to, or has said it shares the way ownCloud and Nextcloud do. It says
 * so to the first user who lists their calendars or books, and the sessions
 * opened after that have RFC 9670.
 */
function sharesSomething(provider?: ProviderConfig): boolean {
  return sharesKnown("caldav", provider?.caldav) === true || sharesKnown("carddav", provider?.carddav) === true;
}

/**
 * The Session's `state`, which changes when anything else in the object
 * does (RFC 8620 §2): the RFC 9661 capability comes and goes with what is
 * known of the ManageSieve server, and carries what it announced.
 */
export function sessionState(
  installation: string,
  account: AccountRow,
  provider?: ProviderConfig,
  sieve: SieveServerCapabilities | null = null,
): string {
  // Contacts and calendars come and go when the server's settings change.
  const services = `${provider?.carddav ? "c" : ""}${provider?.caldav ? "k" : ""}${provider?.sieve ? "v" : ""}${sharesSomething(provider) ? "p" : ""}-${installation.slice(0, 8)}`;
  if (!provider?.sieve || !sieve) return `s${account.id}${services}`;
  const digest = crypto.createHash("sha256").update(JSON.stringify(sieve)).digest("base64url").slice(0, 8);
  return `s${account.id}${services}.${digest}`;
}

/**
 * `sieve` is what the provider's ManageSieve server announced, null while
 * that is not known. It fills the RFC 9661 capability, which is advertised
 * only with it: sieveExtensions lists what the server's Sieve engine
 * supports (§1.2.1), and nothing stands in for an answer it has not given.
 * `publicUrl` is the address the caller reaches the proxy at, `installation`
 * the id of the data folder (Store.installationId).
 */
export function buildSession(
  cfg: AppConfig,
  installation: string,
  account: AccountRow,
  provider?: ProviderConfig,
  sieve: SieveServerCapabilities | null = null,
  publicUrl: string = cfg.publicUrl,
) {
  const accountId = String(account.id);
  const scripts = provider?.sieve ? sieve : null;
  const vacation = !!provider?.sieve && (!scripts || scripts.extensions.some((x) => x.toLowerCase() === "vacation"));
  const hasContacts = provider?.carddav != null;
  const hasCalendars = provider?.caldav != null;
  const shares = sharesSomething(provider);

  const accountCaps: Record<string, unknown> = {
    [MAIL_CAPABILITY]: mailCapabilityProps(),
    [SUBMISSION_CAPABILITY]: submissionCapabilityProps(),
    ...(vacation ? { [VACATION_CAPABILITY]: {} } : {}),
    [SIEVE_CAPABILITY]: {},
  };
  if (hasContacts) accountCaps[CONTACTS_CAPABILITY] = contactsCapabilityProps();
  if (hasCalendars) accountCaps[CALENDARS_CAPABILITY] = calendarsCapabilityProps();
  if (hasCalendars) accountCaps[INVITATION_UPDATES_CAPABILITY] = {};
  if (scripts) accountCaps[SIEVE_SCRIPTS_CAPABILITY] = sieveScriptsAccountCapabilityProps(scripts);
  // The user's own Principal has the account's id (Principal/get).
  if (shares) accountCaps[PRINCIPALS_CAPABILITY] = { currentUserPrincipalId: accountId };

  const primaryAccounts: Record<string, string> = {
    [MAIL_CAPABILITY]: accountId,
    [SUBMISSION_CAPABILITY]: accountId,
    ...(vacation ? { [VACATION_CAPABILITY]: accountId } : {}),
    [SIEVE_CAPABILITY]: accountId,
  };
  if (hasContacts) primaryAccounts[CONTACTS_CAPABILITY] = accountId;
  if (hasCalendars) primaryAccounts[CALENDARS_CAPABILITY] = accountId;
  if (scripts) primaryAccounts[SIEVE_SCRIPTS_CAPABILITY] = accountId;
  if (shares) primaryAccounts[PRINCIPALS_CAPABILITY] = accountId;

  // WebSocket capability is held back until we register a /jmap/ws handler.
  // EventSource is fully wired (RFC 8620 §7.3): clients open the
  // `eventSourceUrl` and receive `state` events whenever any account-level
  // counter bumps. PushSubscription/* (§7.2) covers the offline path.
  const capabilities: Record<string, unknown> = {
    [CORE_CAPABILITY]: coreCapabilityProps(cfg),
    [MAIL_CAPABILITY]: mailCapabilityProps(),
    [SUBMISSION_CAPABILITY]: submissionCapabilityProps(),
    ...(vacation ? { [VACATION_CAPABILITY]: {} } : {}),
    [SIEVE_CAPABILITY]: {},
    [INSTALLATION_CAPABILITY]: { id: installation },
  };
  if (hasContacts) capabilities[CONTACTS_CAPABILITY] = contactsCapabilityProps();
  if (hasCalendars) capabilities[CALENDARS_CAPABILITY] = capabilities[INVITATION_UPDATES_CAPABILITY] = {};
  if (scripts) capabilities[SIEVE_SCRIPTS_CAPABILITY] = sieveScriptsCapabilityProps(scripts);
  if (shares) capabilities[PRINCIPALS_CAPABILITY] = {};

  return {
    capabilities,
    accounts: {
      [accountId]: {
        name: account.username,
        isPersonal: true,
        isReadOnly: false,
        accountCapabilities: accountCaps,
      },
    },
    primaryAccounts,
    username: account.username,
    apiUrl: `${publicUrl}/jmap`,
    downloadUrl: `${publicUrl}/jmap/download/{accountId}/{blobId}/{type}/{name}`,
    uploadUrl: `${publicUrl}/jmap/upload/{accountId}`,
    eventSourceUrl: `${publicUrl}/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
    state: sessionState(installation, account, provider, sieve),
  };
}
