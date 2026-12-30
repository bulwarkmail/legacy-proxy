import { log } from "../util/log.js";
import type { ImapPool } from "../imap/pool.js";
import type { Store, AccountRow } from "../state/store.js";
import type { AppConfig } from "../util/config.js";
import type { PushDispatcher } from "../push/dispatcher.js";
import { JmapError, invalidArguments } from "../jmap/errors.js";
import {
  mailboxGet,
  mailboxQuery,
  mailboxQueryChanges,
  mailboxChanges,
  mailboxSet,
} from "../jmap/methods/mailbox.js";
import {
  emailGet,
  emailQuery,
  emailSet,
  emailChanges,
  emailQueryChanges,
  emailCopy,
  emailParse,
  emailImport,
  searchSnippetGet,
} from "../jmap/methods/email.js";
import { identityGet, identitySet, identityChanges, participantIdentityGet, participantIdentitySet } from "../jmap/methods/identity.js";
import {
  emailSubmissionChanges,
  emailSubmissionGet,
  emailSubmissionQuery,
  emailSubmissionSet,
} from "../jmap/methods/submission.js";
import { vacationGet, vacationSet, vacationChanges } from "../jmap/methods/vacation.js";
import {
  sieveScriptChanges,
  sieveScriptGet,
  sieveScriptQuery,
  sieveScriptSet,
  sieveScriptValidate,
  type SieveCtx,
} from "../jmap/methods/sieve.js";
import {
  addressBookGet,
  addressBookSet,
  addressBookChanges,
  contactCardGet,
  contactCardQuery,
  contactCardSet,
  contactCardChanges,
  contactCardQueryChanges,
  contactsAvailable,
} from "../jmap/methods/contacts.js";
import {
  calendarGet,
  calendarEventGet,
  calendarEventNotificationGet,
  calendarEventNotificationQuery,
  calendarEventParse,
  calendarEventQuery,
  calendarEventSet,
  calendarEventTakeOver,
  calendarsAvailable,
  calendarEventChanges,
  calendarUserAddresses,
  type CalendarCtx,
  calendarSet,
} from "../jmap/methods/calendars.js";
import { threadGet, threadChanges } from "../jmap/methods/threads.js";
import { pushSubscriptionGet, pushSubscriptionSet } from "../jmap/methods/push.js";
import {
  type PrincipalCtx,
  principalChanges,
  principalGet,
  principalQuery,
  principalSet,
  shareNotificationChanges,
  shareNotificationGet,
  shareNotificationQuery,
  shareNotificationQueryChanges,
  shareNotificationSet,
} from "../jmap/methods/principals.js";
import { resolveProvider } from "../auth/providers.js";
import { storedLogin } from "../auth/storedLogin.js";
import { EmailStateView } from "../jmap/emailState.js";
import { INVITATION_UPDATES_CAPABILITY } from "../jmap/capabilities.js";
import type { MethodTable } from "../jmap/router.js";

export interface LegacyContext {
  cfg: AppConfig;
  pool: ImapPool;
  store: Store;
  account: AccountRow;
  dispatcher: PushDispatcher;
  /** The capabilities the client names in the request. */
  using?: ReadonlySet<string>;
}

/** With what holds for one request. */
type RequestContext = LegacyContext & { emailState: EmailStateView };

type Handler = (args: Record<string, unknown>, ctx: RequestContext) => Promise<unknown>;

// What the CalDAV-backed handlers need: the account, its provider and the
// mail credentials (davOptions picks a separate DAV login from them).
async function calendarCtx(c: LegacyContext): Promise<CalendarCtx> {
  return { account: c.account, ...storedLogin(c.cfg, c.account), store: c.store, pool: c.pool, invitationsPerHour: c.cfg.limits?.maxInvitationsPerHour };
}

// What the handlers of sharing need.
function principalCtx(c: LegacyContext): PrincipalCtx {
  return { account: c.account, ...storedLogin(c.cfg, c.account), maxObjectsInGet: c.cfg.limits?.maxObjectsInGet };
}

// What the ManageSieve-backed handlers need.
async function sieveCtx(c: LegacyContext): Promise<SieveCtx> {
  const { provider, creds } = storedLogin(c.cfg, c.account);
  return { account: c.account, provider, creds, store: c.store };
}

// Aliases come from the calendar server; without one, or when it can't be
// reached, the login's identity alone is still a valid answer.
async function schedulingAddresses(c: LegacyContext): Promise<string[]> {
  const provider = resolveProvider(c.cfg, c.account.kind);
  if (!calendarsAvailable(provider)) return [];
  try {
    return await calendarUserAddresses(await calendarCtx(c));
  } catch (e) {
    log.warn({ err: (e as Error).message }, "ParticipantIdentity: could not read scheduling addresses");
    return [];
  }
}

function makeMethodTable(): Record<string, Handler> {
  return {
    "Core/echo": async (a) => a,
    // RFC 8620 §6.3: Blob/copy. The proxy doesn't (yet) cross account
    // boundaries — IMAP namespaces don't share — so we surface that limitation
    // as the spec-defined error. Same-account copies are also forbidden by
    // §6.3 and must return invalidArguments.
    "Blob/copy": async (a) => {
      const args = a as { fromAccountId?: string; accountId?: string };
      if (!args.fromAccountId || !args.accountId) {
        throw invalidArguments("fromAccountId and accountId are required");
      }
      if (args.fromAccountId === args.accountId) {
        throw invalidArguments("fromAccountId must differ from accountId");
      }
      throw new JmapError(
        "fromAccountNotFound",
        "cross-account Blob/copy is not supported by the IMAP backend",
      );
    },
    // Stubs for capabilities we don't advertise but the UI may probe anyway.
    // Returning an empty result is more graceful than `unknownMethod`, which
    // some clients treat as a fatal protocol error.
    "Quota/get": async (a) => ({
      accountId: (a as { accountId?: string }).accountId ?? "",
      state: "0",
      list: [],
      notFound: ((a as { ids?: string[] | null }).ids ?? []) as string[],
    }),
    "AddressBook/get": async (a, c) => {
      const provider = resolveProvider(c.cfg, c.account.kind);
      if (!contactsAvailable(provider)) {
        return {
          accountId: (a as { accountId?: string }).accountId ?? String(c.account.id),
          state: "0",
          list: [],
          notFound: ((a as { ids?: string[] | null }).ids ?? []) as string[],
        };
      }
      return addressBookGet(a as never, { account: c.account, ...storedLogin(c.cfg, c.account) });
    },
    "AddressBook/set": async (a, c) => {
      const { provider, creds } = storedLogin(c.cfg, c.account);
      return addressBookSet(a as never, { account: c.account, provider, creds });
    },
    "AddressBook/changes": async (a, c) => {
      const { provider, creds } = storedLogin(c.cfg, c.account);
      return addressBookChanges(a as never, { account: c.account, provider, creds });
    },
    "ContactCard/get": async (a, c) => {
      const provider = resolveProvider(c.cfg, c.account.kind);
      if (!contactsAvailable(provider)) {
        return {
          accountId: (a as { accountId?: string }).accountId ?? String(c.account.id),
          state: "0",
          list: [],
          notFound: ((a as { ids?: string[] | null }).ids ?? []) as string[],
        };
      }
      return contactCardGet(a as never, { account: c.account, ...storedLogin(c.cfg, c.account) });
    },
    "ContactCard/query": async (a, c) => {
      const provider = resolveProvider(c.cfg, c.account.kind);
      if (!contactsAvailable(provider)) {
        return {
          accountId: (a as { accountId?: string }).accountId ?? String(c.account.id),
          queryState: "0",
          canCalculateChanges: false,
          position: 0,
          total: 0,
          ids: [],
        };
      }
      return contactCardQuery(a as never, { account: c.account, ...storedLogin(c.cfg, c.account) });
    },
    "ContactCard/set": async (a, c) => {
      const { provider, creds } = storedLogin(c.cfg, c.account);
      return contactCardSet(a as never, { account: c.account, provider, creds });
    },
    "ContactCard/changes": async (a, c) => {
      const { provider, creds } = storedLogin(c.cfg, c.account);
      return contactCardChanges(a as never, { account: c.account, provider, creds });
    },
    "ContactCard/queryChanges": async (a, c) => {
      const { provider, creds } = storedLogin(c.cfg, c.account);
      return contactCardQueryChanges(a as never, { account: c.account, provider, creds });
    },
    "Calendar/get": async (a, c) => {
      const provider = resolveProvider(c.cfg, c.account.kind);
      if (!calendarsAvailable(provider)) {
        return {
          accountId: (a as { accountId?: string }).accountId ?? String(c.account.id),
          state: "0",
          list: [],
          notFound: ((a as { ids?: string[] | null }).ids ?? []) as string[],
        };
      }
      return calendarGet(a as never, await calendarCtx(c));
    },
    "CalendarEvent/query": async (a, c) => calendarEventQuery(a as never, await calendarCtx(c)),
    "CalendarEvent/get": async (a, c) => calendarEventGet(a as never, await calendarCtx(c)),
    "Calendar/set": async (a, c) => calendarSet(a as never, await calendarCtx(c)),
    "CalendarEvent/changes": async (a, c) => calendarEventChanges(a as never, await calendarCtx(c)),
    "CalendarEvent/set": async (a, c) =>
      calendarEventSet(a as never, { ...(await calendarCtx(c)), explainsRefusals: c.using?.has(INVITATION_UPDATES_CAPABILITY) }),
    "CalendarEvent/parse": async (a, c) =>
      calendarEventParse(a as never, { account: c.account, store: c.store, pool: c.pool }),
    "CalendarEvent/takeOver": async (a, c) => calendarEventTakeOver(a as never, { ...(await calendarCtx(c)), store: c.store, pool: c.pool }),
    "CalendarEventNotification/query": async (a, c) => calendarEventNotificationQuery(a as never, c.account),
    "CalendarEventNotification/get": async (a, c) => calendarEventNotificationGet(a as never, c.account),
    "Principal/get": async (a, c) => principalGet(a as never, principalCtx(c)),
    "Principal/query": async (a, c) => principalQuery(a as never, principalCtx(c)),
    "Principal/changes": async (a, c) => principalChanges(a as never, principalCtx(c)),
    "Principal/queryChanges": async (a, c) => principalChanges(a as never, principalCtx(c)),
    "Principal/set": async (a, c) => principalSet(a as never, principalCtx(c)),
    "ShareNotification/get": async (a, c) => shareNotificationGet(a as never, principalCtx(c)),
    "ShareNotification/query": async (a, c) => shareNotificationQuery(a as never, principalCtx(c)),
    "ShareNotification/changes": async (a, c) => shareNotificationChanges(a as never, principalCtx(c)),
    "ShareNotification/queryChanges": async (a, c) => shareNotificationQueryChanges(a as never, principalCtx(c)),
    "ShareNotification/set": async (a, c) => shareNotificationSet(a as never, principalCtx(c)),
    "ParticipantIdentity/get": async (a, c) =>
      participantIdentityGet(a as never, { account: c.account, store: c.store }, await schedulingAddresses(c)),
    "ParticipantIdentity/set": async (a, c) =>
      participantIdentitySet(a as never, { account: c.account, store: c.store }, await schedulingAddresses(c)),
    "Mailbox/get": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        mailboxGet(a as never, { account: c.account, client, store: c.store, pool: c.pool }),
      ),
    "Mailbox/query": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        mailboxQuery(a as never, { account: c.account, client, store: c.store, pool: c.pool }),
      ),
    "Mailbox/queryChanges": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        mailboxQueryChanges(a as never, { account: c.account, client, store: c.store }),
      ),
    "Mailbox/changes": async (a, c) =>
      mailboxChanges(a as never, { account: c.account, store: c.store }),
    "Mailbox/set": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        mailboxSet(a as never, { account: c.account, client, store: c.store }),
      ),
    "Email/query": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        emailQuery(a as never, { account: c.account, client, store: c.store, pool: c.pool, emailState: c.emailState }),
      ),
    "Email/get": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        emailGet(a as never, { account: c.account, client, store: c.store, pool: c.pool, emailState: c.emailState }),
      ),
    "Email/set": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        emailSet(a as never, { account: c.account, client, store: c.store, pool: c.pool, emailState: c.emailState }),
      ),
    "Email/changes": async (a, c) =>
      emailChanges(a as never, { account: c.account, store: c.store }),
    "Email/queryChanges": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        emailQueryChanges(a as never, { account: c.account, client, store: c.store, pool: c.pool, emailState: c.emailState }),
      ),
    "Email/copy": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        emailCopy(a as never, { account: c.account, client, store: c.store, emailState: c.emailState }),
      ),
    "Email/import": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        emailImport(a as never, { account: c.account, client, store: c.store, emailState: c.emailState }),
      ),
    "Email/parse": async (a, c) =>
      emailParse(a as never, {
        account: c.account,
        store: c.store,
        maxUploadStorage: c.cfg.limits.maxUploadStoragePerAccount,
      }),
    "SearchSnippet/get": async (a, c) =>
      searchSnippetGet(a as never, { account: c.account }),
    "Thread/get": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        threadGet(a as never, { account: c.account, client, store: c.store, pool: c.pool, emailState: c.emailState }),
      ),
    "Thread/changes": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        threadChanges(a as never, { account: c.account, client, store: c.store, pool: c.pool }),
      ),
    "PushSubscription/get": async (a, c) =>
      pushSubscriptionGet(a as never, { account: c.account, store: c.store, dispatcher: c.dispatcher }),
    "PushSubscription/set": async (a, c) =>
      pushSubscriptionSet(a as never, { account: c.account, store: c.store, dispatcher: c.dispatcher }),
    "EmailSubmission/get": async (a, c) =>
      emailSubmissionGet(a as never, { account: c.account, store: c.store }),
    "EmailSubmission/query": async (a, c) =>
      emailSubmissionQuery(a as never, { account: c.account, store: c.store }),
    "EmailSubmission/changes": async (a, c) =>
      emailSubmissionChanges(a as never, { account: c.account, store: c.store }),
    "EmailSubmission/set": async (a, c) =>
      c.pool.withConnection(c.account, "interactive", (client) =>
        emailSubmissionSet(a as never, {
          cfg: c.cfg,
          account: c.account,
          client,
          store: c.store,
          emailState: c.emailState,
        }),
      ),
    "Identity/get": async (a, c) =>
      identityGet(a as never, { account: c.account, store: c.store }),
    "Identity/set": async (a, c) =>
      identitySet(a as never, { account: c.account, store: c.store }),
    "Identity/changes": async (a, c) =>
      identityChanges(a as never, { account: c.account, store: c.store }),
    "VacationResponse/get": async (a, c) => {
      const { provider, creds } = storedLogin(c.cfg, c.account);
      return vacationGet(a as never, { account: c.account, provider, creds, store: c.store });
    },
    "VacationResponse/set": async (a, c) => {
      const { provider, creds } = storedLogin(c.cfg, c.account);
      return vacationSet(a as never, { account: c.account, provider, creds, store: c.store });
    },
    "VacationResponse/changes": async (a, c) =>
      vacationChanges(a as never, { account: c.account, store: c.store }),
    "SieveScript/get": async (a, c) => sieveScriptGet(a as never, await sieveCtx(c)),
    "SieveScript/query": async (a, c) => sieveScriptQuery(a as never, await sieveCtx(c)),
    "SieveScript/set": async (a, c) => sieveScriptSet(a as never, await sieveCtx(c)),
    "SieveScript/validate": async (a, c) => sieveScriptValidate(a as never, await sieveCtx(c)),
    "SieveScript/changes": async (a, c) =>
      sieveScriptChanges(a as never, { account: c.account, store: c.store }),
  };
}

const TABLE = makeMethodTable();

/** Bind the legacy transports to the authenticated account for one request. */
export function makeLegacyMethods(context: LegacyContext): MethodTable {
  const ctx = { ...context, emailState: new EmailStateView(context.store, context.account.id) };
  return Object.fromEntries(
    Object.entries(TABLE).map(([name, handler]) => [name, (args: Record<string, unknown>, using?: ReadonlySet<string>) => handler(args, { ...ctx, using })]),
  );
}
